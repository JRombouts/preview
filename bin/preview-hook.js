#!/usr/bin/env node
// Prompt hook (UserPromptSubmit) for Claude Code and Codex: if the review tool has something for this session —
// comments addressed to it, or edits made by review agents that are not in this checkout yet — print a short note,
// which the agent adds to the context of the prompt (both read the same input: session_id and cwd as JSON on stdin,
// and take plain stdout as context). Fails open: never blocks a prompt, prints nothing on any error.
//
// Installed by `preview setup` (all your sessions), or `preview hooks install --project <repo>` for one repository.

const PORT = process.env.PREVIEW_PORT || process.env.REVIEW_PORT || "4317";
const BASE = (process.env.PREVIEW_URL || process.env.REVIEW_URL || `http://localhost:${PORT}`).replace(/\/$/, "");

async function main() {
  let raw = "";
  for await (const chunk of process.stdin) raw += chunk;
  let input = {};
  try {
    input = JSON.parse(raw || "{}");
  } catch {
    return;
  }
  const cwd = typeof input.cwd === "string" ? input.cwd : process.cwd();
  const session = input.session_id ?? null;
  const headers = { "content-type": "application/json", "x-review": "1" };
  const res = await fetch(`${BASE}/api/inbox`, { method: "POST", headers, body: JSON.stringify({ cwd, session }), signal: AbortSignal.timeout(1500) });
  if (!res.ok) return;
  const { text, cursor } = await res.json();
  if (!text) return;
  // Print first, acknowledge after: if anything fails from here on, the items are simply delivered again.
  await new Promise((resolve) => process.stdout.write(text + "\n", resolve));
  await fetch(`${BASE}/api/inbox/ack`, { method: "POST", headers, body: JSON.stringify({ cwd, session, cursor }), signal: AbortSignal.timeout(1000) });
}

main()
  .catch(() => {})
  .finally(() => process.exit(0));
