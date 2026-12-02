// Working-tree snapshots must not miss an edit git would call "racily clean".

import { test, after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { closeAllGit, gitFor } from "../server/git.ts";

after(() => closeAllGit());

const env = { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" };
const sh = (cwd: string, ...a: string[]) => execFileSync("git", a, { cwd, env, encoding: "utf8" }).trim();

test("working tree snapshot sees a same-size edit made in the same second as the commit, taken a second later", async () => {
  const d = mkdtempSync(path.join(os.tmpdir(), "review-racy-"));
  sh(d, "init", "-q");
  writeFileSync(path.join(d, "a.txt"), "value 50\n");
  sh(d, "add", "-A");
  sh(d, "commit", "-qm", "a");
  writeFileSync(path.join(d, "a.txt"), "value 51\n"); // same size, (almost always) the same second as the commit
  await new Promise((r) => setTimeout(r, 1100));
  const { tree } = await gitFor(d).worktreeTree();
  assert.equal(sh(d, "rev-parse", `${tree}:a.txt`), sh(d, "hash-object", "a.txt"));
});
