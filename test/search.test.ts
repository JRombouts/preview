// Code search: git grep on the revision's tree, fixed strings with smart case, regular expressions on request,
// matches in files outside the change set marked (and listed last), binary files skipped, and capped.

import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

const tmp = mkdtempSync(path.join(os.tmpdir(), "preview-search-test-"));
process.env.PREVIEW_DATA_DIR = path.join(tmp, "data");
process.env.PREVIEW_DB = path.join(tmp, "test.db");
process.env.PREVIEW_CLAUDE_PROJECTS = path.join(tmp, "claude-projects");

let R: typeof import("../server/reviews.ts");
let S: typeof import("../server/search.ts");

before(async () => {
  R = await import("../server/reviews.ts");
  S = await import("../server/search.ts");
});

after(async () => {
  (await import("../server/git.ts")).closeAllGit();
});

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" },
  });

test("search: the revision's code, smart case, regular expressions, outside the change marked, binaries skipped, capped", async () => {
  const dir = path.join(tmp, "repo");
  mkdirSync(path.join(dir, "src"), { recursive: true });
  git(dir, "init", "-q", "-b", "main");
  writeFileSync(path.join(dir, "src/cart.py"), "def total(items):\n    return sum(items)\n");
  writeFileSync(path.join(dir, "src/util.py"), "# helpers\ndef Total_helper():\n    pass\n");
  writeFileSync(path.join(dir, "logo.bin"), Buffer.from([0, 1, 2, 116, 111, 116, 97, 108, 0])); // "total" inside a binary
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "-m", "search: init");
  git(dir, "checkout", "-q", "-b", "feature");
  writeFileSync(path.join(dir, "src/cart.py"), "def total(items, discount=0.0):\n    gross = sum(items)\n    return gross * (1 - discount)\n");
  writeFileSync(path.join(dir, "src/many.py"), Array.from({ length: 400 }, (_, i) => `x${i} = "needle"`).join("\n") + "\n");
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "-m", "discounts");
  const review = await R.createReview({ repoPath: dir, base: "main" });
  // the working tree moves on; the search is of the revision the review shows
  writeFileSync(path.join(dir, "src/cart.py"), "def total_after(): pass\n");

  const where = (r: Awaited<ReturnType<typeof S.searchCode>>) => r.hits.map((h) => `${h.path}:${h.line}${h.inChange ? "" : " (outside)"}`);

  // lowercase: case-insensitive; in the change set first, then the rest; the binary file is skipped
  let r = await S.searchCode(review, null, "total");
  assert.deepEqual(where(r), ["src/cart.py:1", "src/util.py:2 (outside)"]);
  assert.equal(r.hits[0].text, "def total(items, discount=0.0):");
  // a capital: case-sensitive
  r = await S.searchCode(review, null, "Total");
  assert.deepEqual(where(r), ["src/util.py:2 (outside)"]);
  // fixed strings by default: regex characters are literal
  assert.deepEqual(where(await S.searchCode(review, null, "(1 - discount)")), ["src/cart.py:3"]);
  // a regular expression when asked; an invalid one says why instead of failing
  assert.deepEqual(where(await S.searchCode(review, null, "^def \\w+\\(items,", { regex: true })), ["src/cart.py:1"]);
  r = await S.searchCode(review, null, "(", { regex: true });
  assert.equal(r.hits.length, 0);
  assert.match(r.error ?? "", /unmatched|parenthes/i);
  // capped: the first 300, and it says there are more
  r = await S.searchCode(review, null, "needle");
  assert.equal(r.hits.length, 300);
  assert.equal(r.truncated, true);
  // nothing to search for
  assert.deepEqual(await S.searchCode(review, null, "   "), { hits: [], truncated: false });
});
