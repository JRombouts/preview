// `review setup`'s hook-file editing: the same for Claude Code's settings.json and Codex's hooks.json.

import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { editHookFile } from "../server/setup.ts";

test("setup's prompt hook: added next to other settings and hooks, updated when stale, idempotent, removed cleanly", () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "review-setup-test-"));
  const file = path.join(dir, "settings.json");
  const other = { hooks: [{ type: "command", command: "echo hi" }] };
  writeFileSync(file, JSON.stringify({ model: "x", permissions: { allow: ["Bash(ls)"] }, hooks: { UserPromptSubmit: [other], Stop: [other] } }));
  const read = () => JSON.parse(readFileSync(file, "utf8"));

  assert.equal(editHookFile(file, "node /old/bin/review-hook.js", false), "added");
  assert.equal(editHookFile(file, "'/n o/node' /new/bin/review-hook.js", false), "updated", "an older command of ours is replaced");
  assert.equal(editHookFile(file, "'/n o/node' /new/bin/review-hook.js", false), "unchanged");
  let s = read();
  assert.equal(s.model, "x");
  assert.deepEqual(s.permissions, { allow: ["Bash(ls)"] });
  assert.deepEqual(s.hooks.Stop, [other]);
  assert.deepEqual(s.hooks.UserPromptSubmit, [other, { hooks: [{ type: "command", command: "'/n o/node' /new/bin/review-hook.js", timeout: 5 }] }]);

  assert.equal(editHookFile(file, null, true), "removed");
  assert.equal(read().hooks.UserPromptSubmit.length, 2, "a dry run writes nothing");
  assert.equal(editHookFile(file, null, false), "removed");
  s = read();
  assert.deepEqual(s.hooks.UserPromptSubmit, [other]);
  assert.equal(editHookFile(file, null, false), "unchanged");

  // a file that only held our hook goes away; one that isn't JSON is left alone
  const codex = path.join(dir, "codex", "hooks.json");
  assert.equal(editHookFile(codex, "node /x/bin/review-hook.js", false), "added");
  assert.equal(editHookFile(codex, null, false), "removed");
  assert.ok(!existsSync(codex));
  writeFileSync(file, "{ not json");
  assert.equal(editHookFile(file, "node /x/bin/review-hook.js", false), null);
  assert.equal(readFileSync(file, "utf8"), "{ not json");
});
