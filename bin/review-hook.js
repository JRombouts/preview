#!/usr/bin/env node
// Claude Code hook (UserPromptSubmit): if the review tool has something for this session — comments addressed to
// it with @session, or edits made by review agents that are not in this checkout yet — print a short note, which
// Claude Code adds to the context of the prompt. Fails open: never blocks a prompt, prints nothing on any error.
//
// Install with `review hooks install --project <repo>` (or --user); see `review hooks --help`.

const PORT = process.env.REVIEW_PORT || "4317";
const BASE = (process.env.REVIEW_URL || `http://localhost:${PORT}`).replace(/\/$/, "");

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
