# review — design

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
2. **Pull: MCP bridge.** `review mcp` is a stdio MCP server that lets an *interactive* Claude Code or Codex session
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
`comments(author, body, job_id)`, `jobs(agent, status, activity, result, rev_before, rev_after)`.
The data lives in `~/.local/share/review` (`REVIEW_DATA_DIR`); PR clones and worktrees live under it too.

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
