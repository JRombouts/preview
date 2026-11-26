# review

A local web app for reviewing (mostly agent-written) change sets. It is optimised for one thing: human
understanding of what changed, and of what changed **since you last looked**.

* **Per-line review tracking that survives agent edits.** Lines are reviewed, unreviewed, *new since your review*,
  or *seen*. Agent rewrites, rebases, amends and renames are handled; code removed after you reviewed it shows up
  struck through.
* **Fluid on huge diffs.** The diff is virtualised, files load lazily, and syntax highlighting runs in a worker.
  50k changed lines across 1,600 files scroll at 60 fps.
* **Semantic formatting.** Whitespace-only changes are dimmed or hidden, moved blocks are detected (across files,
  even re-indented), changed tokens are highlighted within lines, and generated or lock files are collapsed.
* **Agents in every thread.** `@claude` / `@codex` (via your local CLIs and subscriptions) or any OpenAI-compatible
  model. Their edits arrive as a new revision you can interdiff.
* **Explain anything.** Explanations, Mermaid diagrams, guided tours, big picture, risks, tests and benchmarks for
  a selection, a file, or the whole change.
* **Keyboard-first.** Every action has a shortcut, and there is a Linear-style ⌘K / Ctrl+K command palette.
* **Sources.** Local repos (including uncommitted work) and GitHub PRs.
* **MCP bridge.** An interactive Claude Code / Codex session can read your review comments, reply, and hand its
  edits back.

See [DESIGN.md](DESIGN.md) for the model and architecture.

## Quick start

Requires Node ≥ 22.13 and git; optionally the `claude`, `codex` and `gh` CLIs.

```bash
npm install
npm run build             # build the web UI once
npm link                  # optional: puts `review` on your PATH

review .                  # review the working tree of the current repo vs its default branch
review . --base main      # explicit base
review . --head feature   # a branch instead of the working tree
review --pr https://github.com/owner/repo/pull/123    # a GitHub PR (cloned under the data dir if needed)
review --pr 123 .         # a PR of the repo in .
review serve              # just run the server (http://localhost:4317)
```

Without `npm link`: `node bin/review.js .`

Development: `npm run dev` runs the API (port 4317) plus Vite with hot reload (port 5173).
Tests: `npm test`. Typecheck: `npm run typecheck`.

## Reviewing

| Key | Action |
|---|---|
| `j` / `k` | next / previous change |
| `↑` `↓`, `⇧↑` `⇧↓` | move the cursor / extend the selection |
| `r` or `Space` | toggle reviewed on the change (or selection), then jump to the next unreviewed change |
| `⇧R` | toggle the whole file reviewed |
| `u` / `⇧U` | next / previous change that still needs review |
| `h` | focus mode: hide everything you've already reviewed |
| `n` / `p` | next / previous file · `t` or `⌘P` go to file · `z` center the cursor line |
| `c` | comment · `a` ask the default agent · `e` explain / diagram / benchmark · `⇧E` explain the whole change |
| `w` | hide whitespace-only changes · `x` collapse file · `⇧X` full file context · `Enter` expand gap |
| `v` | compare revisions (interdiff) · `⇧V` what changed in the last revision · `.` load latest revision |
| `⌘K` / `Ctrl+K` | command palette (commands, files, threads, revisions; or type a question for the agent) |
| `?` | all shortcuts |

The bar to the left of each changed line shows its state: grey = not reviewed, **orange = new since your review**,
dashed = scrolled past but not marked, green = reviewed. Reviewed lines fade so your attention goes to what's left.

## Agents

By default `@claude` runs `claude -p` and `@codex` runs `codex exec` in the review's working directory, so they use
whatever those CLIs are logged in with (your Claude Code / ChatGPT subscription, or API keys). Edits are only
made when a comment asks for them (untick "agents may edit files" to forbid it); they are never committed, and they
appear as a new revision.

Configure agents in `~/.local/share/review/config.json` (or `$REVIEW_CONFIG`):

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

```bash
claude mcp add review -- review mcp       # Claude Code
codex mcp add review -- review mcp        # Codex
```

Then, in that session: *"address my review comments"*. The agent calls `get_review_feedback`, edits the code,
replies to and resolves threads (`reply_to_thread`), leaves notes for you (`add_review_note`), and calls
`snapshot` so its work shows up as a new revision to review. Set `REVIEW_AGENT_NAME` to change how its comments
are labelled.

## Remote access over Tailscale

The normal server only listens on `127.0.0.1`. To use it from your other devices, add a listener on this
machine's Tailscale IP. This needs no root and no `tailscale serve`:

```bash
REVIEW_TAILSCALE=1 REVIEW_ALLOWED_USERS=you@example.com review serve --no-open
# → http://<machine>.<tailnet>.ts.net:4318   (port: REVIEW_REMOTE_PORT)
```

Access fails closed: every connection's tailnet source IP is resolved with `tailscale whois`. A WireGuard-authenticated
IP can't be spoofed, and the owning login must be in `REVIEW_ALLOWED_USERS`. Other people's devices, tagged devices,
and anything unknown get a 403. This matters because the agents can edit files and run commands as you. Traffic is
plain HTTP inside the WireGuard tunnel, so it is encrypted on the wire; clipboard copy (`y`) needs HTTPS and won't
work there.

Alternative: put `tailscale serve` in front (HTTPS, needs root once). Set `REVIEW_REMOTE_PORT=4318` *without*
`REVIEW_TAILSCALE` to get a loopback listener that trusts the `Tailscale-User-Login` header tailscaled injects, then
run `sudo tailscale serve --bg --https=8444 http://127.0.0.1:4318`.

## Data

Everything lives in `~/.local/share/review` (override with `REVIEW_DATA_DIR`): the SQLite database, PR clones and
worktrees, and benchmark scratch directories. Review snapshots are pinned in your repository under
`refs/review/*`; delete them with `git for-each-ref --format='%(refname)' refs/review | xargs -n1 git update-ref -d`.
