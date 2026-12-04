// What a review agent may do: it hands work to the developer's session through the review tool, never around it.

import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { AGENT_DENIED_TOOLS, runAgent, type AgentMode } from "../server/agents.ts";

test("review agents can't message the developer's sessions, schedule or trigger anything (any mode)", async () => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), "review-agents-test-"));
  // a stand-in for the claude CLI that answers with the arguments it was given
  const fake = path.join(tmp, "claude");
  writeFileSync(
    fake,
    `#!/usr/bin/env node\nprocess.stdout.write(JSON.stringify({ type: "result", result: JSON.stringify(process.argv.slice(2)) }) + "\\n");\n`,
  );
  chmodSync(fake, 0o755);
  const argsFor = async (mode: AgentMode) => {
    const r = await runAgent({
      agent: { id: "claude", label: "Claude", type: "claude-cli", command: fake },
      mode,
      cwd: tmp,
      prompt: "hi",
      onActivity: () => {},
      signal: new AbortController().signal,
    });
    return JSON.parse(r.text) as string[];
  };
  for (const mode of ["edit", "exec"] as const) {
    const args = await argsFor(mode);
    const denied = args[args.indexOf("--disallowedTools") + 1]?.split(",") ?? [];
    for (const t of ["ListAgents", "SendMessage", "RemoteTrigger", "CronCreate", "ScheduleWakeup", "PushNotification"])
      assert.ok(denied.includes(t), `${mode}: ${t}`);
  }
  // read-only agents get an explicit tool list without them
  const read = await argsFor("read");
  const tools = read[read.indexOf("--tools") + 1].split(",");
  assert.ok(AGENT_DENIED_TOOLS.every((t) => !tools.includes(t)));
});

test("in someone else's checkout, cloned from GitHub, claude runs without the project's own configuration", async () => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), "review-agents-untrusted-"));
  const fake = path.join(tmp, "claude");
  writeFileSync(
    fake,
    `#!/usr/bin/env node\nprocess.stdout.write(JSON.stringify({ type: "result", result: JSON.stringify(process.argv.slice(2)) }) + "\\n");\n`,
  );
  chmodSync(fake, 0o755);
  const argsFor = async (untrusted: boolean) =>
    JSON.parse(
      (
        await runAgent({
          agent: { id: "claude", label: "Claude", type: "claude-cli", command: fake },
          mode: "read",
          cwd: tmp,
          prompt: "hi",
          untrusted,
          onActivity: () => {},
          signal: new AbortController().signal,
        })
      ).text,
    ) as string[];
  const args = await argsFor(true);
  // only the user's settings (no project hooks, env, permissions), no MCP servers, no hooks
  assert.equal(args[args.indexOf("--setting-sources") + 1], "user");
  assert.ok(args.includes("--strict-mcp-config"));
  assert.equal(args[args.indexOf("--mcp-config") + 1], '{"mcpServers":{}}');
  assert.deepEqual(JSON.parse(args[args.indexOf("--settings") + 1]), { disableAllHooks: true });
  assert.ok(!(await argsFor(false)).includes("--setting-sources"), "the user's own checkout: their configuration applies");
});
