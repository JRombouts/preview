// End-to-end tests of the review-state engine against real scratch git repositories.

import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync, readFileSync, mkdirSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";

const tmp = mkdtempSync(path.join(os.tmpdir(), "review-test-"));
process.env.PREVIEW_DATA_DIR = path.join(tmp, "data");
process.env.PREVIEW_DB = path.join(tmp, "test.db");

type R = typeof import("../server/reviews.ts");
let R: R;

before(async () => {
  R = await import("../server/reviews.ts");
});

function sh(cwd: string, ...args: string[]) {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" },
  });
}

function lines(n: number, prefix = "line"): string {
  return Array.from({ length: n }, (_, i) => `const ${prefix}${i + 1} = compute(${i + 1}); // ${prefix}`).join("\n") + "\n";
}

function setFile(dir: string, rel: string, content: string) {
  mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
  writeFileSync(path.join(dir, rel), content);
}

function editLine(dir: string, rel: string, lineNo: number, text: string) {
  const p = path.join(dir, rel);
  const ls = readFileSync(p, "utf8").split("\n");
  ls[lineNo - 1] = text;
  writeFileSync(p, ls.join("\n"));
}

function insertLine(dir: string, rel: string, afterLine: number, text: string) {
  const p = path.join(dir, rel);
  const ls = readFileSync(p, "utf8").split("\n");
  ls.splice(afterLine, 0, text);
  writeFileSync(p, ls.join("\n"));
}

let repoN = 0;
function makeRepo(): string {
  const dir = path.join(tmp, `repo${++repoN}`);
  mkdirSync(dir, { recursive: true });
  sh(dir, "init", "-q", "-b", "main");
  setFile(dir, "src/a.ts", lines(30));
  setFile(dir, "src/b.ts", lines(10, "b"));
  sh(dir, "add", "-A");
  sh(dir, "commit", "-q", "-m", "init");
  sh(dir, "checkout", "-q", "-b", "feature");
  return dir;
}

async function details(review: R["getReview"] extends (...a: never[]) => infer T ? T : never, p: string, opts: { ws?: boolean; compare?: number | null } = {}) {
  const [d] = await R.fileDetails(review, null, [p], { ws: !!opts.ws, compare: opts.compare ?? null });
  return d;
}

const states = (m: Record<number, { s?: string }>) => Object.fromEntries(Object.entries(m).map(([k, v]) => [k, v.s ?? "?"]));

test("working tree snapshot includes uncommitted and untracked work; no-op refresh makes no revision", async () => {
  const dir = makeRepo();
  editLine(dir, "src/a.ts", 5, "const line5 = changed(5);");
  setFile(dir, "src/new.ts", "export const x = 1;\n");
  const review = await R.createReview({ repoPath: dir, base: "main" });
  const list = await R.fileList(review, null, { ws: false, compare: null });
  assert.deepEqual(list.files.map((f) => f.path).sort(), ["src/a.ts", "src/new.ts"]);
  const again = await R.snapshot(review, "refresh");
  assert.equal(again.created, false);
  assert.equal(R.revisions(review.id).length, 1);
});

test("reviewed lines stay reviewed across unrelated edits; edited lines become 'new since review'; ghosts show what was removed", async () => {
  const dir = makeRepo();
  for (const l of [3, 4, 5, 6]) editLine(dir, "src/a.ts", l, `const line${l} = v2(${l});`);
  const review = await R.createReview({ repoPath: dir, base: "main" });
  let d = await details(review, "src/a.ts");
  assert.deepEqual(Object.keys(d.add).map(Number), [3, 4, 5, 6]);
  assert.ok(Object.values(d.add).every((m) => m.s === "u"));

  await R.addMarks(
    review,
    null,
    [
      { path: "src/a.ts", side: "head", all: true, value: true },
      { path: "src/a.ts", side: "base", all: true, value: true },
    ],
    { ws: false },
  );
  d = await details(review, "src/a.ts");
  assert.ok(
    Object.values(d.add).every((m) => m.s === "r"),
    "all reviewed",
  );
  assert.equal(d.checkpoint, 1);

  // "Agent" edits line 5 again and inserts a line after 6.
  editLine(dir, "src/a.ts", 5, "const line5 = v3(5);");
  insertLine(dir, "src/a.ts", 6, "const inserted = true;");
  const s = await R.snapshot(review, "agent");
  assert.equal(s.created, true);
  d = await details(review, "src/a.ts");
  assert.deepEqual(states(d.add), { 3: "r", 4: "r", 5: "n", 6: "r", 7: "n" });
  assert.equal(d.baseline, 1);
  assert.equal(d.ghosts.length, 1);
  assert.equal(d.ghosts[0].lines[0].text, "const line5 = v2(5);");

  // Interdiff r1 -> r2 shows exactly the agent's edit.
  const inter = await details(review, "src/a.ts", { compare: 1 });
  assert.deepEqual(
    Object.keys(inter.add)
      .map(Number)
      .sort((a, b) => a - b),
    [5, 7],
  );
  assert.deepEqual(Object.keys(inter.del).map(Number), [5]);

  // Reverting to exactly the reviewed content restores the reviewed state.
  editLine(dir, "src/a.ts", 5, "const line5 = v2(5);");
  const p = path.join(dir, "src/a.ts");
  writeFileSync(p, readFileSync(p, "utf8").replace("const inserted = true;\n", ""));
  await R.snapshot(review, "revert");
  d = await details(review, "src/a.ts");
  assert.deepEqual(states(d.add), { 3: "r", 4: "r", 5: "r", 6: "r" });
  assert.equal(d.ghosts.length, 0);
});

test("partial review: lines you skipped stay 'unreviewed'; lines that appear later are 'new since review'", async () => {
  const dir = makeRepo();
  for (const l of [2, 3, 20, 21]) editLine(dir, "src/a.ts", l, `const line${l} = v2(${l});`);
  const review = await R.createReview({ repoPath: dir, base: "main" });
  await R.addMarks(review, null, [{ path: "src/a.ts", side: "head", ranges: [[2, 3]], value: true }], { ws: false });
  editLine(dir, "src/a.ts", 25, "const line25 = v2(25);");
  await R.snapshot(review, "agent");
  const d = await details(review, "src/a.ts");
  assert.deepEqual(states(d.add), { 2: "r", 3: "r", 20: "u", 21: "u", 25: "n" });
  assert.equal(d.checkpoint, null);
  assert.equal(d.baseline, 1);
});

test("rebase onto a moved base: upstream churn is not flagged and review state survives", async () => {
  const dir = makeRepo();
  editLine(dir, "src/a.ts", 10, "const line10 = feature(10);");
  sh(dir, "commit", "-qam", "feature");
  const review = await R.createReview({ repoPath: dir, base: "main" });
  await R.addMarks(
    review,
    null,
    [
      { path: "src/a.ts", side: "head", all: true, value: true },
      { path: "src/a.ts", side: "base", all: true, value: true },
    ],
    { ws: false },
  );

  // Upstream changes another part of a.ts and b.ts; then the feature branch is rebased.
  sh(dir, "checkout", "-q", "main");
  editLine(dir, "src/a.ts", 25, "const line25 = upstream(25);");
  insertLine(dir, "src/a.ts", 1, "// upstream header");
  editLine(dir, "src/b.ts", 2, "const b2 = upstream();");
  sh(dir, "commit", "-qam", "upstream");
  sh(dir, "checkout", "-q", "feature");
  sh(dir, "rebase", "-q", "main");

  const s = await R.snapshot(review, "rebase");
  assert.equal(s.created, true);
  const list = await R.fileList(review, null, { ws: false, compare: null });
  assert.deepEqual(
    list.files.map((f) => f.path),
    ["src/a.ts"],
    "b.ts upstream change is not part of the change",
  );
  const d = await details(review, "src/a.ts");
  assert.deepEqual(states(d.add), { 11: "r" }, "line shifted by the upstream header, still reviewed");
  assert.deepEqual(states(d.del), { 11: "r" });
  assert.equal(list.files[0].fresh, 0);
  // Compare r1 -> r2 hides upstream churn entirely.
  const inter = await details(review, "src/a.ts", { compare: 1 });
  assert.equal(inter.hunks.length, 0);
});

test("amend and rename: marks follow the file", async () => {
  const dir = makeRepo();
  editLine(dir, "src/a.ts", 7, "const line7 = feature(7);");
  sh(dir, "commit", "-qam", "feature");
  const review = await R.createReview({ repoPath: dir, base: "main" });
  await R.addMarks(review, null, [{ path: "src/a.ts", side: "head", all: true, value: true }], { ws: false });
  sh(dir, "mv", "src/a.ts", "src/renamed.ts");
  sh(dir, "commit", "-q", "--amend", "-m", "feature + rename");
  await R.snapshot(review, "amend");
  const list = await R.fileList(review, null, { ws: false, compare: null });
  const f = list.files.find((x) => x.path === "src/renamed.ts");
  assert.ok(f, "renamed file present");
  assert.equal(f!.status, "R");
  const d = await details(review, "src/renamed.ts");
  assert.deepEqual(states(d.add), { 7: "r" });
});

test("moved blocks are detected across files; whitespace-only changes are flagged and can be hidden", async () => {
  const dir = makeRepo();
  const p = path.join(dir, "src/a.ts");
  const all = readFileSync(p, "utf8").split("\n");
  const block = all.slice(9, 15); // lines 10-15
  writeFileSync(p, [...all.slice(0, 9), ...all.slice(15)].join("\n"));
  setFile(dir, "src/b.ts", readFileSync(path.join(dir, "src/b.ts"), "utf8") + block.map((l) => "  " + l).join("\n") + "\n");
  // whitespace-only edit
  editLine(dir, "src/a.ts", 2, "const   line2 = compute(2); // line");
  const review = await R.createReview({ repoPath: dir, base: "main" });
  const a = await details(review, "src/a.ts");
  const b = await details(review, "src/b.ts");
  const movedDel = Object.entries(a.del).filter(([, m]) => m.mv);
  const movedAdd = Object.entries(b.add).filter(([, m]) => m.mv);
  assert.equal(movedDel.length, 6);
  assert.equal(movedAdd.length, 6);
  assert.equal(movedAdd[0][1].mv![0], "src/a.ts");
  assert.equal(movedAdd[0][1].mv![2], 1, "re-indented move is flagged");
  assert.equal(a.add[2].ws, 1, "whitespace-only line flagged");
  const aws = await details(review, "src/a.ts", { ws: true });
  assert.equal(aws.add[2], undefined, "hidden in whitespace-insensitive mode");
});

test("comment threads re-anchor when code is inserted above, and become outdated when their line changes", async () => {
  const dir = makeRepo();
  editLine(dir, "src/a.ts", 15, "const line15 = feature(15);");
  editLine(dir, "src/a.ts", 20, "const line20 = feature(20);");
  const review = await R.createReview({ repoPath: dir, base: "main" });
  const t1 = await R.createThread(review, null, { path: "src/a.ts", side: "head", lineStart: 15, lineEnd: 15 });
  const t2 = await R.createThread(review, null, { path: "src/a.ts", side: "head", lineStart: 20, lineEnd: 20 });
  insertLine(dir, "src/a.ts", 2, "// a\n// b\n// c");
  editLine(dir, "src/a.ts", 22 + 1, "const line20 = feature(20) + changed;");
  await R.snapshot(review, "edit");
  const ts = await R.threadsFor(review, null);
  const a1 = ts.find((t) => t.id === t1.id)!;
  const a2 = ts.find((t) => t.id === t2.id)!;
  assert.equal(a1.anchor?.line, 18);
  assert.equal(a2.outdated, true);
  assert.equal(a2.anchor?.line, 23, "outdated thread stays next to the rewritten line");
});

after(async () => {
  (await import("../server/git.ts")).closeAllGit();
  rmSync(tmp, { recursive: true, force: true });
});

test("repository map: directory sizes exclude the asked-about files; deleted files are sized from the base tree; assets weigh little", async () => {
  const dir = makeRepo();
  setFile(dir, "docs/fig.png", "x".repeat(50_000));
  setFile(dir, "docs/readme.md", "hello\n");
  sh(dir, "add", "-A");
  sh(dir, "commit", "-q", "-m", "docs");
  sh(dir, "branch", "-f", "main");
  editLine(dir, "src/a.ts", 5, "const line5 = changed(5);");
  rmSync(path.join(dir, "src/b.ts"));
  const review = await R.createReview({ repoPath: dir, base: "main" });
  const { repoMap } = await import("../server/repomap.ts");
  const m = await repoMap(review, null, ["src/a.ts", "src/b.ts"]);
  const dirs = Object.fromEntries(m.dirs.map(([d, w, c]) => [d, { w, c }]));
  assert.equal(dirs["src"], undefined, "src only holds asked-about files");
  assert.equal(dirs["docs"].c, 2);
  assert.equal(dirs["docs"].w, 8 * 1024 + 6, "the image is capped at 8 KB");
  assert.equal(m.sizes["src/a.ts"][0], readFileSync(path.join(dir, "src/a.ts")).length);
  assert.equal(m.sizes["src/b.ts"][0], lines(10, "b").length, "deleted: sized from the base tree");
  assert.equal(m.estimated, 0);
  assert.equal(m.files, 3);
});

test("repository map in a blob-less clone: absent blobs are reported unknown, never fetched", async () => {
  const src = makeRepo();
  sh(src, "config", "uploadpack.allowFilter", "true");
  const clone = path.join(tmp, "partial");
  execFileSync("git", ["clone", "-q", "--filter=blob:none", "--no-checkout", "file://" + src, clone]);
  sh(clone, "-c", "advice.detachedHead=false", "checkout", "-q", "origin/main", "--", "src/a.ts"); // fetches this one blob
  const tree = sh(clone, "rev-parse", "origin/main^{tree}").trim();
  const objects = () => sh(clone, "count-objects", "-v");
  const before = objects();
  const { listTree } = await import("../server/repomap.ts");
  const l = await listTree(clone, tree);
  assert.equal(l.sizes.get("src/a.ts"), lines(30).length);
  assert.equal(l.sizes.get("src/b.ts"), null, "absent: unknown, estimated by the map");
  assert.equal(objects(), before, "nothing was fetched");
});
