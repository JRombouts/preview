// The rest of a revision's code: every file of its tree (not submodules), and any of them opened to read, from the
// revision (not the checkout), with a reason instead of text when there is nothing to show. Shown as context in
// definitions, nothing to mark.

import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

const tmp = mkdtempSync(path.join(os.tmpdir(), "preview-tree-test-"));
process.env.PREVIEW_DATA_DIR = path.join(tmp, "data");
process.env.PREVIEW_DB = path.join(tmp, "test.db");
process.env.PREVIEW_CLAUDE_PROJECTS = path.join(tmp, "claude-projects");

let R: typeof import("../server/reviews.ts");
let T: typeof import("../server/tree.ts");
let W: typeof import("../web/src/rows.ts");

before(async () => {
  R = await import("../server/reviews.ts");
  T = await import("../server/tree.ts");
  W = await import("../web/src/rows.ts");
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

const PRICES = [
  "# Prices of the shop's items.",
  "PRICES = {'apple': 0.5}",
  "",
  "",
  "def unit_price(sku):",
  '    """The price of one item."""',
  "    return PRICES[sku]",
  "",
];

test("the revision's other files: listed, opened from the revision, with a reason when there is nothing to show", async () => {
  const dir = path.join(tmp, "repo");
  mkdirSync(path.join(dir, "src"), { recursive: true });
  git(dir, "init", "-q", "-b", "main");
  writeFileSync(path.join(dir, "src/cart.py"), "def total(items):\n    return sum(items)\n");
  writeFileSync(path.join(dir, "src/prices.py"), PRICES.join("\n"));
  writeFileSync(path.join(dir, "logo.bin"), Buffer.from([0, 1, 2, 3]));
  writeFileSync(path.join(dir, "dump.txt"), "x".repeat(2_100_000));
  git(dir, "add", "-A");
  git(dir, "update-index", "--add", "--cacheinfo", `160000,${"a".repeat(40)},ext/lib`);
  git(dir, "commit", "-q", "-m", "tree: init");
  git(dir, "checkout", "-q", "-b", "feature");
  writeFileSync(path.join(dir, "src/cart.py"), "def total(items, discount=0.0):\n    return sum(items) * (1 - discount)\n");
  git(dir, "commit", "-qam", "discounts");
  const review = await R.createReview({ repoPath: dir, base: "main" });
  // the checkout moves on: what is opened is the revision's version
  writeFileSync(path.join(dir, "src/prices.py"), "PRICES = {}\n");

  // every file, not the submodule
  const { paths, truncated } = await T.revisionFiles(review, null);
  assert.deepEqual([...paths].sort(), ["dump.txt", "logo.bin", "src/cart.py", "src/prices.py"]);
  assert.equal(truncated, false);

  const [prices, missing, binary, big, sub, dotted] = await T.openFiles(review, null, [
    "src/prices.py",
    "src/nope.py",
    "logo.bin",
    "dump.txt",
    "ext/lib",
    "./src/../src/prices.py",
  ]);
  assert.equal(prices.path, "src/prices.py");
  assert.ok(prices.newBlob && !prices.opened.note);
  assert.deepEqual([prices.hunks, prices.add, prices.del], [[], {}, {}], "nothing in it is part of the change");
  assert.equal(git(dir, "cat-file", "-p", prices.newBlob).split("\n")[1], "PRICES = {'apple': 0.5}");
  assert.match(missing.opened.note ?? "", /no file src\/nope\.py in r1/);
  assert.deepEqual([binary.binary, binary.opened.note], [true, "Binary file"]);
  assert.match(big.opened.note ?? "", /Too big to show here \(2\.1 MB\)/);
  assert.match(sub.opened.note ?? "", /no file ext\/lib/);
  assert.equal(dotted.path, "src/prices.py");
  // a comment on it (or a question to an agent): on its lines at this revision, and still there on the next one
  const t = await R.createThread(review, null, { path: "src/prices.py", side: "head", lineStart: 5, lineEnd: 6 });
  assert.equal(t.excerpt, PRICES.slice(4, 6).join("\n"));
  await assert.rejects(R.createThread(review, null, { path: "src/nope.py", side: "head", lineStart: 1, lineEnd: 1 }), /not part of r1/);
  git(dir, "checkout", "--", "src/prices.py");
  writeFileSync(path.join(dir, "src/cart.py"), "def total(items):\n    return round(sum(items), 2)\n");
  assert.equal((await R.snapshot(review, "test")).revision.seq, 2);
  const anchored = (await R.threadsFor(review, null)).find((x) => x.id === t.id)!;
  assert.deepEqual(anchored.anchor && [anchored.anchor.path, anchored.anchor.lineStart, anchored.anchor.line], ["src/prices.py", 5, 6]);
  assert.equal(anchored.outdated, false);

  for (const bad of ["../etc/passwd", "/etc/passwd", "", "a\nb", 7])
    await assert.rejects(T.openFiles(review, null, [bad]), /bad path/, `rejects ${JSON.stringify(bad)}`);

  // shown: all of it, as context, in its definitions (j / k), with nothing to mark; a reason when it can't be shown
  const entry = { path: "src/prices.py", opened: true } as Parameters<typeof W.fileRows>[0];
  const opts = {
    context: 3,
    fullContext: false,
    expandedGaps: new Set<string>(),
    hideReviewed: false,
    collapsed: false,
    forced: false,
    threads: [],
    composer: null,
  };
  const fr = W.fileRows(entry, prices, undefined, PRICES.slice(0, -1), opts);
  const lines = fr.rows.filter((r) => r.t === "line");
  assert.deepEqual(
    lines.map((r) => r.t === "line" && [r.kind, r.n]),
    PRICES.slice(0, -1).map((_, i) => ["ctx", i + 1]),
  );
  assert.deepEqual(
    fr.blocks.map((i) => fr.rows[i].t === "line" && fr.rows[i].n),
    [1, 5],
    "the comment with its constant, then the function",
  );
  const gone = W.fileRows({ ...entry, path: "src/nope.py" }, missing, undefined, undefined, opts);
  assert.deepEqual(
    gone.rows.map((r) => r.t),
    ["file", "note", "end"],
  );
});
