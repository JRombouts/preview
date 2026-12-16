# preview — design

> When LLMs write most of the code, the bottleneck is the human: reading change sets, understanding how they
> fit the bigger picture, and steering the agents. This tool is built around that bottleneck.

## Goals

1. **Never make the reviewer re-read what they already reviewed — and never let a change slip past them.**
   Review state is tracked per line, survives agent edits, rebases, amends and renames, and every line that changed
   after you looked at it is highlighted as *new since your review*.
2. **Stay fluid on huge change sets.** 50k changed lines across 1,600 files must scroll at 60 fps
   (GitHub's PR UI does not).
3. **Show changes semantically, not textually.** Whitespace-only edits, moved code, and generated files must not
   compete for attention with real logic changes.
4. **Agents on tap, in context.** Comment on any line with `@claude`, `@codex` or any OpenAI-compatible model. Ask
   for explanations, diagrams, guided tours, risk analyses or benchmarks of exactly the code you're looking at. Agent
   edits come back as a new revision that you review like everything else.
5. **Keyboard first.** Every action is a command with a shortcut and lives in a ⌘K palette.
6. **Local first.** Runs against local git repositories (including uncommitted work) and GitHub PRs, on the
   user's own Claude Code / Codex subscriptions. Nothing leaves the machine except what the agents send.

## Architecture

```
┌──────────────── browser (React SPA) ────────────────┐      ┌──────────── local server (Node, Hono) ────────────┐
│ command registry ─ keybindings ─ ⌘K palette         │      │ reviews.ts   reviews, revisions, views, threads   │
│ virtualised diff (tanstack-virtual, ~80 DOM rows)   │ HTTP │ reviewstate  per-line review state engine         │
│ lazy per-file details  + immutable blob cache       │◀────▶│ changeset    hunks, ws-insensitive, moves, gen.   │
│ highlight worker (shiki, off main thread)           │ SSE  │ diff.ts      -U0 hunks + line-mapping primitive   │
│ markdown + mermaid (sanitised)                      │      │ git.ts       git CLI + persistent cat-file        │
└─────────────────────────────────────────────────────┘      │ jobs/agents  claude -p · codex exec · OpenAI API  │
                                                             │ github.ts    PR fetch + worktree                  │
   interactive Claude Code / Codex ── MCP (stdio) ──────────▶│ mcp.ts       bridge: feedback, replies, snapshots │
                                                             │ SQLite (node:sqlite)  marks, threads, jobs        │
                                                             └───────────────────────────────────────────────────┘
```

Everything that is *content* is a git object (immutable, content-addressed); everything that is *review state*
is a row in SQLite that points at git objects.

### Revisions (snapshots)

A review is `(repo, base ref, head)`. Head is either a ref or `WORKTREE` (HEAD + staged + unstaged + untracked,
honouring `.gitignore`). A **revision** is an immutable snapshot `(base commit, head tree)`:

* The working tree is captured with a *temporary index* (`GIT_INDEX_FILE` = copy of the real index,
  `git add -A`, `git write-tree`), so the user's real index is never touched and only changed files are rehashed.
* Every snapshot is pinned as a commit under `refs/review/<id>/r<n>` (and its base under `…-base`), so amends,
  rebases, resets and `git gc` can never make reviewed content disappear.
* Base is `merge-base(base ref, head)` — the same three-dot semantics as GitHub — so upstream churn never appears as
  part of the change. If the base is `HEAD` (reviewing uncommitted work), it is pinned to a SHA at creation so
  commits made during the review stay in the change.
* In a stack of branches the base ref goes stale, so each snapshot chooses it again (`server/base.ts`). The
  candidates are:
  * **with an open pull request**: GitHub's base, as the local branch and as each remote's branch (in a fork's
    checkout GitHub's main is `upstream/main`, and a local main is often behind);
  * **without one**: the given base, and the branches of the repository's other open reviews that the head contains
    (after a reorder, the branch below; a sibling sharing more history is not below);
  * **after a squash merge**: the commits a merged pull request's review recorded (GitHub's last head, each
    revision's head) that the head still contains, and what it was merged into. Until main is merged in, the merged
    branch's last commit is what this branch adds to. It is merged by GitHub's word, so a pull request below that was
    closed unmerged leaves its changes to this one. Taken from the merged review rather than from this review's last
    revision, it survives a snapshot taken before the merge was known, and the branch's deletion.

  Among the candidates, the one leaving the fewest changed files wins: the branch's own change. A branch that
  contains the head is never its base. Merged and closed reviews keep their base. Each revision records the ref,
  that ref's branch and the reason (`base_ref`, `base_branch`, `base_why`). One case still shows more than the
  branch's own change, as GitHub does: a branch that merged main while the branch below hasn't yet (no single commit
  is below both).
* New revisions are created by: the server's watcher (polls workdirs of reviews that are open in a browser),
  every agent job (before and after it runs, so an agent's edit is always its own revision), explicit refresh,
  the MCP `snapshot` tool, and GitHub sync. Unchanged state never creates a revision.
* The UI never moves content under the reviewer: a new revision shows a banner (`.` to load, or "show only what
  changed").

### The line-mapping primitive

`diff.ts` computes zero-context hunks between any two blobs (`git diff -U0 --histogram <blobA> <blobB>`, cached
forever because blobs are immutable) and derives `newToOld[line]`. This single primitive is used for:

* carrying review marks across revisions,
* re-anchoring comment threads,
* "new since your review",
* interdiffs between revisions.

### Review state model

* **Marks are immutable events**: `(revision, path, side, blob, line ranges, kind = reviewed|seen, value)`, where
  `side` is `head` (added lines, new blob) or `base` (deleted lines, old blob). They record exactly what the
  reviewer saw.
* **The state of a line** in any revision is the latest mark whose lines map onto it through
  `mapNewToOld(mark.blob → current blob)`. Consequences:
  * an unrelated edit elsewhere in the file keeps your marks (lines shift, the mapping follows),
  * a line an agent rewrote loses its mark,
  * a line reverted to exactly the content you reviewed gets its mark back,
  * renames are followed via tree-level rename detection between revisions.
* **Only lines inside the current base→head change carry state.** A rebase that pulls in upstream changes therefore
  never produces false "changed since review" noise (tested).
* **Checkpoints**: when a file reaches 100% reviewed at revision *k*, *k* is recorded. A file's **baseline** is
  its latest checkpoint, or else the first revision where you marked anything.
* Each changed line is therefore one of:
  * **reviewed** (green bar, text receded),
  * **new since your review** (orange): it was not part of the change at your baseline,
  * **unreviewed** (grey): it was already there and you skipped it,
  * **seen** (dashed): it was on screen for a while, but you never marked it. This is a weaker, automatic tier;
    only explicit marks count as reviewed.
* **Ghost lines**: lines you reviewed at the baseline that have since been removed or rewritten are shown inline
  and struck through ("removed since your review"), so an agent can never silently delete code you approved.
* **Interdiffs**: "Δ since rK" shows `head_k → head_n`, filtered to hunks that touch the change at either revision
  (again: rebase churn is invisible). "Show only this edit" on an agent reply is the interdiff of exactly that job.

`test/reviewstate.test.ts` exercises all of this against real scratch repositories. It covers uncommitted and
untracked work, partial review, edit after review, revert, rebase onto a moved base, amend combined with a rename,
moves across files, whitespace-only edits, and comment re-anchoring.

### Semantic diff presentation

| Layer | How |
|---|---|
| Whitespace-only lines | A second `-w --ignore-blank-lines` diff. Lines changed in the normal diff but not the ws diff are dimmed with a `␣` badge; `w` hides them completely. Review progress follows the mode you're in. |
| Moved code | Blocks of ≥3 non-trivial lines deleted in one place and added in another (same file or across files, optionally re-indented) are tinted as moves, with a link to the other end. |
| Intra-line | Removed/added lines are paired by an order-preserving similarity alignment (bigram Dice, small DP), then token-diffed; only changed tokens are emphasised. |
| Generated / vendored | lockfiles, `dist/`, `*.min.js`, protobuf outputs, plus `.gitattributes` `linguist-generated` / `linguist-vendored`: collapsed and excluded from progress. |
| Large files | >4k changed lines: collapsed until asked for. |
| Focus mode | `h` hides fully reviewed hunks and files, leaving only what still needs you. |

Planned next: a structural (tree-sitter) diff (difftastic-style) for moved-and-edited functions, and for argument
lists reflowed across lines.

### Performance strategy

* **Server**: one `git diff-tree` process per revision computes hunks for *all* files (plus one for the ws view);
  blobs are read through one persistent `git cat-file --batch`; change sets, line maps and blob texts are LRU-cached.
  A 1,600-file / 49k-line change set snapshots in about 1.3 s, and the file list then returns in about 10 ms.
* **Client**: the change set is flattened into rows; only ~80 rows exist in the DOM (tanstack-virtual with measured
  heights). Per-file rows are memoised, so marking one hunk rebuilds one file. File details load lazily as they
  near the viewport, then the rest prefetch in the background so `u` / `j` / `n` navigation is instant.
  File contents are fetched once per *blob SHA* with immutable HTTP caching, so new revisions re-download only
  changed files. Syntax highlighting runs in a Web Worker (Shiki, JS regex engine), visible files first;
  tokens are colour-indexed into a palette of generated CSS classes (light and dark).
* Line maps for carrying marks across revisions are computed in bulk: one `diff-tree` per (marked revision, current
  revision) pair seeds the blob-pair cache, instead of one `git diff` per file.
* Measured on the synthetic 1,619-file / 49k-line change set (headless Chromium, `test`-style scratch repo):

  | Scenario | Result |
  |---|---|
  | No marks: first diff line visible | 171 ms |
  | Scrolling (240 frames × 250 px through a 2.2M px document) | median 16.6 ms/frame, p95 22 ms |
  | DOM rows at any time | ~75–110 |
  | JS heap | ~100 MB |
  | 1,200 files marked reviewed, then an agent rewrites 1,000 of them: new revision | 0.79 s |
  | …file list with full review state (cold / warm) | 0.55 s / 0.44 s |
  | …first diff line visible | 0.85 s; scrolling unchanged (median 16.8 ms) |
  | Mark one hunk (round-trip) | ~4 ms |
  | 25 file details | ~20 ms |

  Known cost: every request rebuilds the review state from *all* marks (including automatic "seen" marks), and
  bulk-marking 1,200 files in one call takes ~2.3 s (checkpoint evaluation per file). Both are fine at this scale,
  but a materialised per-revision state table is the next step if reviews grow much larger.

### Agents

Two complementary integration styles, both on the user's existing subscriptions:

1. **Push: headless CLI per request.** `claude -p --output-format stream-json` and `codex exec --json` are spawned in
   the review workdir. These use whatever auth the CLIs have: a Claude Code / ChatGPT subscription via OAuth, or an
   API key. No API keys are needed in this tool.
   * Comment threads run in **edit** mode (`acceptEdits` / `workspace-write`).
   * Explanations run in **read** mode. Claude gets only `Read, Grep, Glob, Bash` (`--tools`), edit tools are
     explicitly denied, Bash is limited to read-only inspection commands, and `dontAsk` refuses anything else.
     Codex runs in its `read-only` sandbox. Verified: an Explain whose question demanded a deletion refused, and
     the tree was unchanged.
   * Benchmarks run in **exec** mode with a scratch directory. Claude gets `acceptEdits` plus *unrestricted Bash*
     in the review workdir and is told to work only in the scratch directory; this is a trust decision (see the
     roadmap for sandboxing).
   * Every job, including read-only ones, snapshots afterwards. An agent can therefore never change files unnoticed:
     any change becomes a labelled revision.
   * Follow-ups in a thread resume the agent's session (`--resume` / `codex exec resume`), so the agent keeps its
     context.
   * Live activity (tool calls, commands) streams to the thread over SSE; jobs can be cancelled.
   * Editing jobs on the same workdir are serialised; read-only jobs run in parallel.
   * Each job snapshots before and after, so an agent's edit always lands as its own revision, linked from its reply
     ("✎ Edited files → r7 · View the edit").
   * **OpenAI-compatible** endpoints (`/chat/completions`, streamed) work as answer-only agents. They get the relevant
     diff in their prompt, and propose code changes as diff blocks.
2. **Pull: MCP bridge.** `preview mcp` is a stdio MCP server that lets an *interactive* Claude Code or Codex session
   act on the review:
   * `get_review_feedback`: open threads with anchors, excerpts and the conversation,
   * `reply_to_thread`, optionally resolving it,
   * `add_review_note`: the agent annotates its own change for the reviewer,
   * `snapshot`: record its edits as a new revision with a summary,
   * `get_review_status` and `list_reviews`.

   The review is inferred from the client's working directory. Agent-authored comments never trigger @mentions,
   which prevents agent-to-agent loops.

Prompts give the agent the change set (base SHA, file list, PR description), the exact anchor with numbered
context, the thread, and response rules: answer questions without editing, make minimal edits when asked, never
commit, use `path:line` references, and use Mermaid for diagrams.

### Understanding tools ("Explain")

Templates can be scoped to the change set, a file, or a selection (`e` / `⇧E`, the palette, or the overview panel):
Explain, Diagram (Mermaid), Guided tour (reading order with `path:line` steps), Big picture (architecture and
callers), Risks, Tests, and Benchmark. Benchmark writes and runs a base-vs-head micro-benchmark in a scratch
directory and reports a table. Any free-form question typed into the palette goes to the default agent.

Explanations are threads, so you can follow up on them. `path:line` references in answers jump into the diff, and
Mermaid diagrams render inline (`securityLevel: strict` and DOMPurify-sanitised).

### Session integration (`server/sessions.ts`, `provenance.ts`, `authoring.ts`, `inbox.ts`)

The reviewer's hardest question is usually *why*. For agent-written code, the answer is in the Claude Code session
that wrote it, so the review links those sessions.

* **Index.** Claude Code transcripts (`~/.claude/projects/<launch dir>/<session>.jsonl`, with subagents under
  `<session>/subagents/`) are read incrementally (appended bytes only), asynchronously, and serialised per file.
  A substring pre-filter skips the API-request and tool-result records that make up most of the bytes, so a
  200 MB transcript parses in about 0.7 s once. Each turn keeps:
  * its prompt and the assistant's text;
  * Edit/Write/MultiEdit calls with the lines they introduced. Writes are diffed against the file content the
    session last wrote, and failed edits are dropped;
  * the files named in shell commands, marked separately when the command writes;
  * its branch(es) and start/end times.

  The format is internal to Claude Code, so parsing is defensive.
* **Linking.** A session is linked when its launch directory is in the same repository (same common dir, any
  shared GitHub remote, or a shared root commit, so a fork's checkout counts) and it has turns on the review's
  branch. The branch is the PR head branch, or the checked-out branch for local reviews. Sessions the tool
  spawned itself are excluded (agent jobs, forks, anything started in its own PR worktrees). The reviewer can hide
  or pin sessions. A cheap substring scan for the branch name avoids fully parsing unrelated sessions, and the
  index is warmed at server start.
* **Provenance.** For every added line:
  1. the revision that introduced it (walking the line back through revisions with the line-mapping primitive).
     A revision belongs to the agent job that made it, or, when the session works in the review's own checkout,
     to the turn whose running time overlaps the revision's window. The watcher snapshots at turn boundaries
     (`before T<n>` / `T<n>: <request>`);
  2. an Edit/Write that introduced the exact (normalised) text into that file, the latest one not after the
     line's first commit;
  3. the line's first appearance in any version of the file reachable from any ref or the reflog of a full local
     checkout (the authoring session's, typically). This sees through squashes and rebases. It credits the last
     turn between the previous version and that commit that wrote the file (Edit/Write > shell write > mention).
     History older than the linked sessions is ignored.

  Trivial lines take their neighbours' attribution. Computed lazily per file through a separate endpoint, so the
  diff never waits for it. On PR #2041 (2,163 added lines over 7 files) it attributes 2,153 lines to 20 sources in
  0.6 s.
* **Asking the author.** `authorBrief` builds the context for a thread: the branch's requests, plus the
  request and final summary of the turn(s) that wrote the anchored lines. When the linked session's latest turn is
  on this branch (its current context *is* this change), the first `@claude` message forks the session
  (`--resume <id> --fork-session --session-id <new>`) in the review's checkout. Follow-ups resume the fork. A fork
  always runs read-only. Its edits would land in the review's checkout rather than the developer's, so code
  changes go to the developer's own session (`@session`). The transcript directory is readable (`--add-dir`, read
  mode only) so the agent can grep for details. Claude-only: session content never goes to other agents.
* **Back-channel.** `@session` comments start no agent; they wait in an inbox. Agent edits made in a review
  checkout other than the session's become patches, one per job, applied by the session with
  `git apply --3way`. The MCP bridge exposes both; it resolves the review from the session's directory and
  `CLAUDE_CODE_SESSION_ID`, which Claude Code passes to MCP servers. The optional UserPromptSubmit hook
  (`bin/preview-hook.js`, plain Node, 1.5 s budget, fails open) prints a note that Claude Code adds to the prompt's
  context, then acknowledges what it printed. A timeout re-delivers rather than loses. Delivery is tracked per
  (review, session). The hook's lookup never waits for a cold session scan.
* **Cost control.** Provenance is fetched for the files on screen, plus at most 200 files when the Session tab is
  open. History evidence runs only when sessions are linked, and is bounded by `--since` to their lifetime.
  Re-measured on the 1,808-file worst case: first paint and scrolling are unchanged (0.85 s, median 16.7 ms per
  frame).

### Repository map ("Where it lands", `server/repomap.ts`, `web/src/components/RepoMap.tsx`)

The Overview shows a squarified treemap of the whole repository at the revision's head tree. Area is the blob size,
capped at 256 KB, and at 8 KB for binary assets (images, SVG figures, archives, model weights), so that one dataset
cannot flatten the map. Colour is a single-hue sequential ramp, on a log scale, of lines changed (or left to review).
Unchanged files are neutral grey.
- **Payload.** The server sends per-directory totals of the files that are *not* changed, plus the size of each
  changed file. The client lays the changed files out individually and each directory's rest as one block. With
  80k files this is 24 KB, about 0.25 s cold and 10 ms cached, keyed by tree sha.
- **Partial clones.** Sizes are read locally with `GIT_NO_LAZY_FETCH=1`. In a blob-less PR clone, `cat-file` dies on
  an absent blob instead of reporting it, so `rev-list --objects --missing=print` finds absent blobs first; their
  sizes are estimated and counted.
- **Visibility.** Changed files get a minimum area (0.3% of the map) so a one-line change is visible.
- **Rendering.** Directories subdivide only while their rectangle is at least 16 px; smaller ones become a block
  coloured by their total. The cell layer is memoised: cursor moves, hover and line marks don't re-render it, and in
  "Changes" mode marks don't rebuild the layout.

### Keyboard & commands

A single registry (`web/src/commands.ts`) defines every command: id, title, section, keybindings (including
sequences like `g g`) and an availability predicate. The global key handler, the ⌘K palette, and the `?` help
overlay are all generated from it, so nothing can be "only reachable by mouse". The palette also searches files,
threads, revisions, agents and explanation templates, and takes free-form questions for the default agent.

Core loop: `j/k` change · `r` mark reviewed and jump to the next unreviewed change · `u` next unreviewed ·
`c` comment · `a` ask agent · `e` explain · `h` focus mode · `w` whitespace · `v` interdiff · `.` latest revision.

### Security

* The server binds to 127.0.0.1 and checks the `Host` header (against DNS rebinding).
* Every mutating API call requires an `x-review: 1` header, which a cross-origin page cannot send without a CORS
  preflight that is never granted. Without this, any website could drive `claude --permission-mode acceptEdits`
  through your browser.
* Agent output is untrusted: Markdown is sanitised with DOMPurify, and Mermaid runs in strict mode with sanitised
  SVG output.
* Agents run with the least permission mode that fits the request (read-only for explanations). Edit mode never
  commits.

### Data model (SQLite)

`reviews`, `revisions(seq, base_commit, head_tree, snapshot_commit, cause)`,
`marks(rev_seq, path, side, blob, lines, kind, value)`, `checkpoints(path, rev_seq)`,
`threads(rev_seq, path, side, blob, line_start/end, excerpt, kind, status, agent_sessions)`,
`comments(author, body, job_id)`, `jobs(agent, status, activity, result, rev_before, rev_after)`,
`review_sessions(session_id, state)` (pinned/hidden overrides), `spawned_sessions`, `session_inbox(session_key,
last_comment_id)`; `reviews.head_branch` and `reviews.prefs` (author-context mode, applied agent edits).
The data lives in `~/.local/share/preview` (`PREVIEW_DATA_DIR`); PR clones and worktrees live under it too.

## Roadmap

Ordered by expected value to the reviewer:

1. **Split (side-by-side) view.** It uses the same row model with paired rows.
2. **Structural diff** (tree-sitter) to recognise "moved + edited" functions and reflowed arguments, and to collapse
   pure renames of identifiers into a single "renamed X→Y (14 sites)" item.
3. **Agent-produced review plans.** A structured guided tour (JSON steps) drives the cursor, reorders files by
   dependency, and pre-marks trivial hunks as "low-risk" (never as "reviewed").
4. **GitHub round-trip.** Import PR review comments as threads; publish local threads as a pending PR review.
5. **Code intelligence in the diff.** Hover / go-to-definition via LSP, and a "who calls this" panel to answer
   big-picture questions without an agent.
6. **Multi-user.** The `user` column already exists. Per-user marks, and a "what has my colleague not reviewed"
   view.
7. **Risk heat-map.** Combine agent risk analysis, test coverage and churn into a per-hunk priority, and review the
   riskiest first.
8. **Sandboxed benchmarks.** Run exec-mode jobs in a container or worktree so they can never touch the review
   workdir.
