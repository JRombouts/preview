# preview

[![CI](https://github.com/JRombouts/preview/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/JRombouts/preview/actions/workflows/ci.yml?query=branch%3Amain)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
[![Node ≥ 22.13](https://img.shields.io/badge/node-%E2%89%A5%2022.13-339933.svg)](package.json)

A local web app for reviewing (mostly agent-written) change sets. It is optimised for one thing: human
understanding of what changed, and of what changed **since you last looked**.

![A review in preview: the file tree with review progress, the diff with a colleague's GitHub comment and your session's draft reply, and Next steps](docs/screenshots/overview.png)

* **Per-line review tracking that survives agent edits.** Lines are reviewed, unreviewed, *new since your review*,
  or *seen*. Agent rewrites, rebases, amends and renames are handled; code removed after you reviewed it shows up
  struck through.
* **Fluid on huge diffs.** The diff is virtualised, files load lazily, and syntax highlighting runs in a worker.
  50k changed lines across 1,600 files scroll at 60 fps.
* **Semantic formatting.** Whitespace-only changes are dimmed or hidden, moved blocks are detected (across files,
  even re-indented), changed tokens are highlighted within lines, and generated or lock files are collapsed.
  A collapsed run of unchanged lines names what the change below it is inside (`class BoardCalibrator › def fit`,
  a Markdown section, a YAML key). Changed images (PNG, JPEG, GIF, WebP, AVIF, SVG, …) show before and after
  previews; an SVG's source diff follows its preview.
* **Agents in every thread.** `@claude` / `@codex` (via your local CLIs and subscriptions) or any OpenAI-compatible
  model. Their edits arrive as a new revision you can interdiff.
* **Explain anything.** Explanations, Mermaid diagrams, guided tours, big picture, risks, tests and benchmarks for
  a selection, a file, or the whole change.
* **Keyboard-first.** Every action has a shortcut, and there is a Linear-style ⌘K / Ctrl+K command palette.
* **Sources.** Local repos (including uncommitted work) and GitHub PRs.
* **Knows the session that wrote the code.** The Claude Code session(s) behind the change are found
  automatically, by repository and branch. Every added line shows the request (turn) that produced it. `@claude`
  answers as a fork of that session, with its memory of the work.
* **Talks back to your session.** Your comments and edits made by review agents reach your own Claude Code or Codex
  session through the MCP bridge, and a hook notes them on your next prompt. The session replies in the threads,
  and drafts replies to GitHub comments for you to post.

See [DESIGN.md](DESIGN.md) for the model and architecture.

## Quick start

Requires Node ≥ 22.13 and git. Optional: Claude Code and/or Codex (agents in threads, and your own coding session),
and the GitHub CLI `gh`, signed in, for pull requests.

```bash
git clone https://github.com/JRombouts/preview.git && cd preview
npm install               # also builds the web UI
npm link                  # puts `preview` on your PATH
preview setup             # connects Claude Code and Codex: MCP server + prompt hook, for all your sessions
preview serve             # http://localhost:4317 (keep it running)
```

`preview setup` sets up whichever of Claude Code and Codex is installed. It is safe to run again, `--dry-run` shows what
it would change, and `--uninstall` removes it. Codex runs a new hook only once you trust it: run `/hooks` in Codex
once. Sessions that were already running need a restart (in Claude Code, `/mcp` and reconnect).

The everyday loop, from your coding session (Claude Code or Codex):

1. Agree on a plan with the session, and let it write the code.
2. Say *"start a preview"*. The session commits (it doesn't push) and calls `start_review` with the pull request's
   title and description: the overview of the change set your colleagues will read. You get a link to the review,
   with that description at the top of the Overview.
3. Comment in the review. Your comments reach the session with your next message; it changes the code, answers in
   your threads, and each round becomes a new revision of the same review (one review per branch). Edit the
   description there, or ask the session to revise it; it never silently replaces your edit.
4. When you're happy, Next steps says so: tell the session to push and open a draft pull request. It opens it with
   the title and description exactly as they are in preview. The same review carries on with the pull request, and
   your colleagues' comments show up in it.

Or start a review yourself, in a repository:

```bash
preview .                 # review the working tree of the current repo vs its default branch
preview . --base main     # explicit base
preview . --head feature  # a branch instead of the working tree
preview --pr https://github.com/owner/repo/pull/123    # a GitHub PR (cloned under the data dir if needed)
preview --pr 123 .        # a PR of the repo in .
```

Without `npm link`: `node bin/preview.js .` Any other MCP client: a stdio server that runs `node bin/preview.js mcp`.

Development: `npm run dev` runs the API (port 4317) plus Vite with hot reload (port 5173).
Tests: `npm test`. Typecheck: `npm run typecheck`.

## A tour

The screenshots show a made-up project: a shop backend where a Claude Code session added rate limiting to checkout.

**1. Open a review.** `preview .` in a repository opens its working tree against the default branch: the file tree
with each file's progress on the left, the diff in the middle, and the Overview on the right. Read a change and press
`r` (or Space): it is marked reviewed and the cursor moves to the next unreviewed change. When the code changes later,
only the lines that are new since you reviewed them light up again. Collapsed unchanged lines say which function or section the next
change is in, and changed images show before and after:

<img src="docs/screenshots/image-preview.png" width="560" alt="An SVG's preview before and after the change">

**2. Ask an agent.** Select lines and press `a`, or write `@claude` / `@codex` in a comment. The agent answers in the
thread, and **Explain** gives explanations, diagrams, tours and risks for a selection, a file or the whole change:

<img src="docs/screenshots/explain.png" width="560" alt="@claude explains the token bucket's refill logic with a flowchart">

**3. Hand changes to your own session.** A comment without an agent mention is for the session that wrote the code
(Claude Code or Codex): it reads it through the MCP tools, and the prompt hook tells it on its next prompt. When an
agent proposes a change, its `@session` block is the hand-off. The session makes the change, commits, and replies
with what it did; the new revision shows up for review, and you resolve the thread once you've checked it:

<img src="docs/screenshots/handoff.png" width="560" alt="A question to @claude, its hand-off to the session, delivered, and the session's answer with its commit">

**4. Follow Next steps.** The Overview says what needs you, in order: threads to decide, your session's answers to
check, what to hand over, when to push, and GitHub comments to answer. `m` jumps to the next thread that needs you.

<img src="docs/screenshots/next-steps.png" width="380" alt="Next steps: threads to decide, an answer to check, an item waiting for the session, a GitHub reply">

**5. Pull requests.** `preview --pr <url>` reviews a pull request, and a local review picks up its PR once it exists.
Colleagues' comments come in as threads. Your session can draft the reply; you see exactly what would be posted, and
nothing goes to GitHub until you click **Post on GitHub**:

<img src="docs/screenshots/github-draft.png" width="560" alt="A colleague's GitHub comment with the session's draft reply, shown exactly as it would be posted">

**6. Know where the code came from.** The Session tab lists the session's turns on this branch: what was asked, how
long it took, and how many of the change's lines each turn wrote. The chips in the diff (`T1 · Add rate limiting…`)
say which request produced each line.

<img src="docs/screenshots/session.png" width="380" alt="The Session tab: the session's three turns on this branch">

**7. Keyboard first.** Every action has a key; `?` lists them and Ctrl/⌘+K searches commands, files and threads:

<img src="docs/screenshots/palette.png" width="720" alt="The command palette">


## Reviewing

| Key | Action |
|---|---|
| `j` / `k` | next / previous change |
| `↑` `↓`, `⇧↑` `⇧↓` | move the cursor / extend the selection |
| `r` or `Space` | toggle reviewed on the change (or selection), then jump to the next unreviewed change |
| `⇧R` | toggle the whole file reviewed |
| `u` / `⇧U` | next / previous change that still needs review |
| `h` | focus mode: hide everything you've already reviewed |
| `n` / `p` | next / previous file · `t` or `⌘P` go to file (any file of the revision) · `z` center the cursor line |
| `/` | search the code (smart case; `/…/` for a regular expression) |
| `g d` / `g r` | go to the definition / find the usages of a name (the selection, or one on the line; or Ctrl/⌘-click it) · `g b` back |
| `m` / `⇧M` | next / previous thread that needs you: to decide, your session's answers to check, GitHub replies to post (`⇧N` / `⇧P`: every thread) |
| `c` | comment · `a` ask the default agent · `e` explain / diagram / benchmark · `⇧E` explain the whole change |
| `w` | hide whitespace-only changes · `x` collapse file · `⇧X` full file context · `Enter` expand gap |
| `d` | Markdown files rendered (their changes marked) or as source |
| `v` | compare revisions (interdiff) · `⇧V` what changed in the last revision · `.` load latest revision |
| `s` | why is this line here? Opens the session turn that wrote it and highlights that turn's lines (`Esc` clears) |
| `⇧O` | turn chips on the lines: full labels → short (`T26`) → hidden; the gutter stripe stays (also the `T26 · …` button in the top bar) |
| `g s` / `g p` | Session tab / sync with GitHub (new commits, the PR's state, comments) |
| `⌘K` / `Ctrl+K` | command palette (commands, files, threads, revisions; or type a question for the agent) |
| `?` | all shortcuts |

The bar to the left of each changed line shows its state: grey = not reviewed, **orange = new since your review**,
dashed = scrolled past but not marked, green = reviewed. Reviewed lines fade so your attention goes to what's left.

**When you're done reading,** the top bar's **Next: …** button and the Overview's **Next steps** card say what is
left, in order:
1. Threads that need your decision: unanswered GitHub comments, and agent answers without a hand-off.
2. Your session's answers to check. It replies with what it changed and leaves the thread open: check the change
   (`Δ` shows only what changed since this round's requests), then **Checked: resolve**, or reply to send it back.
3. Items waiting for your session, with a prompt to copy into it.
4. While it works on them: its commits come in as new revisions (at the end of its turn, or `g p`).
5. Pushing: when you're happy, a prompt for your session to push (or, before there is a PR, to push and open a
   draft one). Unpushed commits are always shown, so you can push before every thread is closed.
6. Answering on GitHub: colleagues' comments whose threads you resolved, but that have no reply from you there yet
   (**Answer on GitHub** in the thread, or **No reply needed**), and replies your session drafted for you to post.
7. **Merged ✓** once the pull request is merged.

Only you resolve threads. The session can't, and when it writes in a resolved thread (a correction, say) the thread
opens again. A colleague resolving their comment on GitHub doesn't close a thread whose answer you haven't checked.

**From your first edit to the merge, one review.** Review the branch locally while it's being written (`preview` on
its checkout or worktree). When you push and open a pull request, the review picks it up by itself (at the end of
your session's turn, or `g p`): marks, threads and history carry on, and GitHub's comments come in. For a review that
started from a PR (`preview --pr`), the developer's local branch is found through the session that works on it, and
its unpushed commits are what you review; the PR head only says what's on GitHub. Nothing goes to GitHub until you
say so: the session commits but doesn't push until you ask, and replies go to GitHub only when you post them. While
the review is open, the PR's state and new comments are checked every 2 minutes (`PREVIEW_GH_POLL_MS`). The start
page's list of reviews shows where each pull request stands on GitHub (approved, changes requested, draft, merged or
closed; who reviewed it on hover), read again each time you come back to it. Only people's reviews count: a code
review bot's comments or approval don't make a pull request reviewed.

**Stacked branches.** Each review in a stack shows its own branch's change, not the stack's, and keeps doing so when
the stack changes. Before there is a pull request, a branch is reviewed against the branch below it, by name, so the
review follows it through review rounds and rebases. If the stack is reordered, it switches to the branch of
whichever open review is now below it. Once the pull request is open, its base on GitHub decides. When the pull
request below is squash-merged and this one retargeted to main, the branch still carries the lower branch's commits
until main is merged into it. Until then the review stays against that branch's last commit, and the start page says
*below merged*. If the pull request below was closed without merging, its changes become this one's. The start page
lists a stack together, bottom up ("on #12"); each revision says what it is against.

Informational threads can be resolved in one click.

**GitHub comments.** Once there is a PR, `g p` (and every sync) also imports the PR's comments from GitHub, read-only:
inline comments go on their lines, and conversation comments and review summaries become change-set threads. A
comment on an earlier push is placed on the same code in the current version, or shown as outdated with the code it
was about. Code review bots' inline comments (Codex, Copilot) come in; other bot comments (CI, coverage) are skipped.
Edits and resolved state follow GitHub (except that an answer you haven't checked stays open). They are not sent to your session by themselves: use **Send
to your session** on a thread, or **Send N GitHub comment threads…** in the Threads tab, which quotes them. A reply
stays here unless you tick **also post on GitHub**. Then it goes into the GitHub thread, or for conversation
comments becomes a PR comment quoting what it answers. Replies posted to GitHub aren't sent to your session, and
they can't mention `@claude` or `@session` (on GitHub that would notify whoever has that account name).

**Reviewing a colleague's PR.** On someone else's pull request, your comments collect in your GitHub review, as on
GitHub: each one is marked **pending** and stays here until you submit. **Finish your review** (top right, or in Next
steps) lists every pending comment exactly as it will be posted. Add a summary, pick **Comment**, **Approve** or
**Request changes**, and submit: it all goes out at once, as you on GitHub. Comments on lines in GitHub's diff go
into the review. GitHub only takes line comments on changed lines and the 3 lines around them, so a comment on other
lines, or on code that has changed since, goes on the file and quotes the code. Replies go into their GitHub thread,
and change-set comments go to the PR's conversation. Before you submit, you can edit a pending comment or take it
out of the review (it stays here). A comment that mentions `@claude` or `@session` stays here, so it never pings
anyone on GitHub. Untick **into your GitHub review** to keep a comment here, or use **Add to your GitHub review**
on one you wrote earlier. Type `@` to mention someone: the PR's author and the people who commented on it come
first, then GitHub's own suggestions for the repository (in comments and in the review's summary). On your own PRs, comments go to your session as before; the review dialog can switch
that for a review.

**Comments written by an agent.** Agents never post on GitHub. Ask `@claude` for a comment for GitHub and its
reply ends with a draft: **Add to your GitHub review** makes it your pending comment, **Edit first…** opens it in
the editor, and **Use as summary** makes it the review's summary. Any other agent reply on a PR has
**Add to your GitHub review…**, which opens it in the editor (the part below its divider line, if it has one).

**Drafts for GitHub.** Your session can propose the reply to a colleague's comment (`draft_github_reply`, one per
thread). The draft shows in the thread exactly as it would be posted: the quote a conversation reply starts with is
included, **Source** shows the raw text, and newlines are line breaks, as on GitHub. **Post on GitHub** posts that
text as you; it is refused if the session changed the draft after you read it. **Edit…** posts your edited text as
you leave it, and **Discard** drops the draft. Nothing is posted until you click. A draft written before you replied
on GitHub is marked, so it doesn't go out as a second reply.

**Search.** `/` searches the code of the revision on screen (`git grep` on its tree, not whatever your checkout holds
now). It finds fixed strings, case-insensitively unless you type a capital; wrap the query in slashes (`/^def \w+/`)
for a regular expression. Matches are grouped by file, and Enter goes to the line, opening collapsed unchanged lines
if it is in one. Matches in files outside the change set are listed last; Enter opens that file. Text selected on the
page is the starting query.

**Definitions and usages.** `g d` goes to where a name is defined, `g r` lists where it is used: the name selected on
the page, or one of the names on the cursor line (pick it, or type another); Ctrl/⌘-click on a name goes to its
definition too, and `g b` (or Ctrl+O) goes back. Names are looked up in the revision on screen: `git grep` finds where
the name occurs, and [tree-sitter](https://tree-sitter.github.io/) tells definitions, declarations, calls, imports and
other uses apart, and skips mentions in comments and strings (Python, C and C++, JavaScript and TypeScript, Go, Rust,
Java and Haskell; Lean 4 and other languages by patterns for definition lines: `def`, `theorem`, `structure`, …). It
goes by name, not by type: a call to `item.price()` can't say which of the classes defining `price` it means, so it
lists them, the file you are in first, then the change set. A Haskell function is listed once, at its first equation,
with its type signature as a declaration.

**Files outside the change.** A definition, a search match, a thread or a file from the file finder (`t`: once you
type, it also lists the revision's other files) can be in a file the change doesn't touch. That file opens after the
change set, read-only and at the revision on screen: all of it, as plain context, read in its definitions like an
explored codebase (`j` / `k`), with `c` and `E` working as anywhere. Nothing in it counts toward your progress or can
be marked reviewed. **Close** in its header puts it away. A comment on it in a GitHub review goes on the conversation,
naming the file and quoting the lines, since GitHub only takes line comments on the pull request's own files.

**Markdown, rendered.** Press `d` (or **Rendered** in a Markdown file's header) to read `.md` files as formatted
documents instead of source; the choice is remembered. Each paragraph, heading, list, table or code block is one
block. A changed block has a bar, with inserted words highlighted and removed words struck through where they were;
**before** shows it as it was. New blocks are green, and removed ones are shown where they were. Diagrams are
drawn, and images come from the revision you're looking at (images with a full URL, such as badges, load from
their site). Links to other files in the change go to them, and
`#anchor` links scroll to their heading. Review works per block: `j`/`k` and `u` stop at changed blocks, `r` marks a
block's changed lines reviewed, `c` comments on its lines, and the threads on a block's lines show under it. The
interdiff (`Δ since rN`, `v`) works the same way. Line-level details stay in the source view: which session turn
wrote each line, lines removed since your review, and selecting single lines. Focus mode (`h`) doesn't hide
reviewed blocks, so the document stays readable.

**Where it lands** (Overview tab) maps the whole repository as a treemap, with area = file size (capped; images and
other binary assets count little). The changed files are coloured by lines changed, or by lines you still have to
review ("To review"). Hover for details, click a file to open it, click a directory to zoom in. The current file is
outlined. Sizes come from the local git objects; nothing is fetched.

## Exploring a codebase

preview also helps you understand a codebase you don't know yet. Under **Explore a codebase** on the start page,
enter a GitHub repository (`owner/repo`, `owner/repo@branch` or its URL). It is cloned once into preview's data
folder and shown as plain code, with every file there to read rather than as a diff.

* **Ask** in the Overview: **Architecture overview** (what it is, its parts, how they fit, where to start) and
  **Key concepts** (the core abstractions and how they relate). On a file or lines: **Explain**, **How it's used** (callers and data flow) and **Diagram**. Or ask anything
  with `@claude` in a comment. The agents read the code; they never change it or run it.
* **Read** in units of top-level definitions (a function or class with the comment above it; a long class at its
  members): `j` / `k` move between them, `r` marks one read, and the progress shows how much you have read.
* **Search** with `/`, and comment anywhere: comments without an `@agent` are your notes.
* **Keep up**: `g p` fetches the branch again. New commits become a new revision, so you see what changed since you
  read it.

Exploring is separate from your work: your sessions never see these threads or get these comments.

## Agents

By default `@claude` runs `claude -p` and `@codex` runs `codex exec` in the review's working directory, so they use
whatever those CLIs are logged in with (your Claude Code / ChatGPT subscription, or API keys). Edits are only
made when a comment asks for them (untick "agents may edit files" to forbid it); they are never committed, and they
appear as a new revision.

Configure agents in `~/.local/share/preview/config.json` (or `$PREVIEW_CONFIG`):

```json
{
  "agents": [
    { "id": "claude", "label": "Claude", "type": "claude-cli", "model": "opus" },
    { "id": "codex", "label": "Codex", "type": "codex-cli" },
    { "id": "qwen", "label": "Qwen (local)", "type": "openai", "baseUrl": "http://localhost:11434/v1", "model": "qwen2.5-coder:32b" },
    { "id": "gpt", "label": "GPT", "type": "openai", "baseUrl": "https://api.openai.com/v1", "apiKeyEnv": "OPENAI_API_KEY", "model": "<model id>" }
  ]
}
```

OpenAI-compatible agents answer questions (they get the relevant diff in the prompt) and propose changes as diff
blocks; they do not edit files.

What agents may do, per request type:

| Request | Claude (`claude -p`) | Codex (`codex exec`) |
|---|---|---|
| Comment / reply (default) | `acceptEdits`: may edit files in the workdir (never commits) | `workspace-write` sandbox |
| Comment with "agents may edit files" unticked, Explain / Diagram / Tour / Risks / Tests | read-only: `Read, Grep, Glob` plus read-only `git` / `ls` / `cat` style Bash, edits denied | `read-only` sandbox |
| Benchmark | `acceptEdits` **plus unrestricted Bash** in the workdir; told to use a scratch dir | `workspace-write` + scratch dir |

Whatever happens, every job ends with a snapshot, so any file change shows up as a new, labelled revision.

### MCP: let your interactive agent session pick up review comments

`preview setup` registers the MCP server with Claude Code and Codex. *"Start a preview"*: the session calls
`start_review` with the checkout it edited (a worktree too) and the pull request's title and description. It gets the
branch's review, or starts one against the default branch (or the branch below, for a stacked branch), links itself
to it, and gives you the link. It revises the title and description with `set_pr_description`, and reads them back
verbatim with `get_pr_description` when it opens the pull request. You edit them in the Overview; a session that
wants to change your edit has to start from it. Once the pull request is open, the Overview shows its description
on GitHub, and flags it when that differs from the draft you reviewed. Notes meant only for you go in
`add_review_note`. *"Address my review
comments"*: the agent calls `get_review_feedback`, edits the code,
replies in threads with what it changed (`reply_to_thread`; resolving is yours, once you've checked it), drafts replies for GitHub for you to post (`draft_github_reply`), leaves notes for you (`add_review_note`), applies edits made
by review agents (`get_review_changes`, `mark_review_changes_applied`), and calls `snapshot` so its work shows up
as a new revision to review. The review is found from the session's directory: a review of that checkout, one
that linked the session, or a PR review of the branch checked out there. Inside Claude Code its comments are
labelled `@session` (set `PREVIEW_AGENT_NAME` to change that).

## The session that wrote the code

Claude Code stores every session as a transcript under `~/.claude/projects`. The review tool reads these
transcripts, read-only and incrementally. It links a session to a review when the session worked in the same
repository (matched by any remote, or the root commit, so a fork's checkout counts) on the review's branch. A
session often spans many branches over days, so a review links the *slice* of turns on its branch.

* **Session tab** (`g s`): the turns that shaped the change, oldest first. Each turn shows the request, how long it
  took, what Claude said when it finished, the files it edited, and how many of the change's lines it wrote.
  "Highlight" dims every line from other turns, and "Ask about this turn" starts a thread.
* **Provenance** (the coloured bar and chip on added lines): which turn wrote each line. Evidence, strongest first:
  1. the review's own revision history. In a local review of the session's own checkout, the tool snapshots at
     every turn boundary, so each turn is its own revision;
  2. the session's Edit/Write calls;
  3. the line's first appearance in any version of the file in the authoring checkout. This uses all refs and
     the reflog, so it sees through squashes and rebases. The line goes to the last turn before that commit that
     wrote the file, which covers edits made through shell commands.

  Lines without evidence stay unattributed.
* **`@claude` with the author's memory.** When a linked session's current work is this branch, `@claude` forks it
  (`claude --resume <id> --fork-session`) in the review's checkout. Your session is not touched. The fork is
  always **read-only**: it answers and proposes changes. Code changes belong in your own session, so send them
  there with `@session`. When the session has moved on, a fresh agent gets the branch's requests and the
  anchored turn's request and summary. Read-only agents may also grep the transcripts. You can change this in the
  Session tab (fork / transcript digest / off). Each new forked thread loads the session's context (about 90k
  tokens for a long session). Session content only ever goes to Claude, never to `@codex` or OpenAI-compatible
  agents.

### Getting review feedback back into your own session

* A comment is for your own session (Claude Code or Codex) unless it asks an agent here (`@claude`, `@codex`);
  `@session` makes it explicit. Nothing runs here; the comment waits for it.
* Edits that review agents make in a PR review's worktree are not in your checkout. They are offered to your
  session as patches (`get_review_changes`, applied with `git apply --3way`).
* Your session picks both up through the MCP bridge (`get_review_feedback`, `get_review_changes`,
  `reply_to_thread`, …), and the prompt hook that `preview setup` installs tells it when something is waiting.
  For one repository only (Claude Code): `preview hooks install --project ~/projects/my-repo`.

For a PR review, your session's edits reach the review when they are pushed. The MCP `snapshot` tool fetches the
PR's new head, the review also syncs whenever a linked session finishes a turn (while the review is open), and
`g p` syncs by hand. The new revision then shows up with "new since your review" highlighting and an interdiff.

The hook (`bin/preview-hook.js`, UserPromptSubmit, the same script for Claude Code and Codex) adds a short note to the
next prompt when something is waiting: the comments for the session and the pending agent edits. Each item is
announced once, and marked delivered only after the note was printed; what the session already read through MCP
isn't announced again. The hook never blocks a prompt, and it is silent when the server is not running. Remove it
with `preview setup --uninstall`.

## Remote access over Tailscale

The normal server only listens on `127.0.0.1`. To use it from your other devices, add a listener on this
machine's Tailscale IP. This needs no root and no `tailscale serve`:

```bash
PREVIEW_TAILSCALE=1 PREVIEW_ALLOWED_USERS=you@example.com preview serve --no-open
# → http://<machine>.<tailnet>.ts.net:4318   (port: PREVIEW_REMOTE_PORT)
```

Access fails closed: every connection's tailnet source IP is resolved with `tailscale whois`. A WireGuard-authenticated
IP can't be spoofed, and the owning login must be in `PREVIEW_ALLOWED_USERS`. Other people's devices, tagged devices,
and anything unknown get a 403. This matters because the agents can edit files and run commands as you. Traffic is
plain HTTP inside the WireGuard tunnel, so it is encrypted on the wire.

Alternative: put `tailscale serve` in front (HTTPS, needs root once). Set `PREVIEW_REMOTE_PORT=4318` *without*
`PREVIEW_TAILSCALE` to get a loopback listener that trusts the `Tailscale-User-Login` header tailscaled injects, then
run `sudo tailscale serve --bg --https=8444 http://127.0.0.1:4318`.
Set `PREVIEW_PUBLIC_URL` to the address you open (e.g. `https://<machine>.<tailnet>.ts.net:8444`), so the links your
session gives you point there. With `PREVIEW_TAILSCALE=1` they already do.

## Data

Everything lives in `~/.local/share/preview` (override with `PREVIEW_DATA_DIR`; an existing `~/.local/share/review` from before the rename keeps being used): the SQLite database, PR clones and
worktrees, and benchmark scratch directories. Review snapshots are pinned in your repository under
`refs/review/*`; delete them with `git for-each-ref --format='%(refname)' refs/review | xargs -n1 git update-ref -d`.

## License

MIT, see [LICENSE](LICENSE).
