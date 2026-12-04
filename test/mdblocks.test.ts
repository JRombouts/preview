// Rendered Markdown: which blocks changed, and the invariant review depends on — every added and deleted line belongs
// to exactly one row, so marking the rows reviewed marks exactly the file's changed lines. Hunks come from git, as
// on the server.

import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { mdRows, lexBlocks, type MdRow } from "../web/src/mdblocks.ts";
import { parseHunkHeader } from "../server/diff.ts";
import type { Hunk } from "../web/src/types.ts";

const tmp = mkdtempSync(path.join(os.tmpdir(), "preview-md-test-"));

function hunks(a: string, b: string): Hunk[] {
  const fa = path.join(tmp, "a.md");
  const fb = path.join(tmp, "b.md");
  writeFileSync(fa, a);
  writeFileSync(fb, b);
  let out = "";
  try {
    out = execFileSync("git", ["diff", "--no-index", "--no-color", "-U0", "--histogram", fa, fb], { encoding: "utf8" });
  } catch (e) {
    out = (e as { stdout: string }).stdout; // exit code 1: they differ
  }
  return out
    .split("\n")
    .filter((l) => l.startsWith("@@"))
    .map((l) => parseHunkHeader(l)!);
}

const lines = (s: string) => s.replace(/\n$/, "").split("\n");

function rows(a: string, b: string) {
  const h = hunks(a, b);
  const r = mdRows(a ? lines(a) : [], lines(b), h);
  assert.ok(r, "renders");
  // the invariant: rows' changed lines are exactly the diff's, each once
  const add: number[] = [];
  const del: number[] = [];
  for (const x of r!) (add.push(...x.add), del.push(...x.del));
  const wantAdd: number[] = [];
  const wantDel: number[] = [];
  for (const k of h) {
    for (let i = 0; i < k.newCount; i++) wantAdd.push((k.newCount === 0 ? k.newStart + 1 : k.newStart) + i);
    for (let i = 0; i < k.oldCount; i++) wantDel.push((k.oldCount === 0 ? k.oldStart + 1 : k.oldStart) + i);
  }
  assert.deepEqual(
    [...add].sort((x, y) => x - y),
    wantAdd.sort((x, y) => x - y),
    "added lines, each in one row",
  );
  assert.deepEqual(
    [...del].sort((x, y) => x - y),
    wantDel.sort((x, y) => x - y),
    "deleted lines, each in one row",
  );
  return r!;
}

const kinds = (r: MdRow[]) => r.map((x) => x.kind).join(" ");

const DOC = `# Calibration

The rig has four cameras.
Each one is calibrated on its own.

- intrinsics first
- then extrinsics

## Steps

Run the fit.
`;

test("lexBlocks: tokens reproduce the text; every line is in one block; blank lines join the block before", () => {
  const b = lexBlocks(lines(DOC))!;
  assert.deepEqual(
    b.map((x) => [x.toks.find((t) => t.type !== "space")!.type, x.from, x.to]),
    [
      ["heading", 1, 2],
      ["paragraph", 3, 5],
      ["list", 6, 8],
      ["heading", 9, 10],
      ["paragraph", 11, 11],
    ],
  );
});

test("an item added to a list changes the list (one changed block, not a new one)", () => {
  const r = rows(DOC, DOC.replace("- then extrinsics\n", "- then extrinsics\n- then the world frame\n"));
  assert.equal(kinds(r), "ctx ctx mod ctx ctx");
  assert.deepEqual(r[2].add, [8]);
  assert.equal(r[2].old!.from, 6);
});

test("a reworded sentence: the paragraph changed; a new paragraph is new; a removed one is shown where it was", () => {
  const b = DOC.replace("Each one is calibrated on its own.", "Each one is calibrated separately.").replace(
    "## Steps\n\n",
    "## Steps\n\nFirst, mount the board.\n\n",
  );
  let r = rows(DOC, b);
  assert.equal(kinds(r), "ctx mod ctx ctx add ctx");
  assert.deepEqual(r[1].add, [4]);
  assert.deepEqual(r[1].del, [4]);

  r = rows(DOC, DOC.replace("The rig has four cameras.\nEach one is calibrated on its own.\n\n", ""));
  assert.equal(kinds(r), "ctx del ctx ctx ctx");
  assert.deepEqual(r[1].del, [3, 4, 5]);
});

test("changes to blank lines and link definitions are still in a row (so they can be marked reviewed)", () => {
  // a blank line removed between two blocks
  let r = rows(DOC, DOC.replace("Run the fit.\n", "\nRun the fit.\n"));
  assert.ok(
    r.some((x) => x.add.length),
    "the added blank line has a row",
  );
  // a link definition changed
  const a = DOC + "\nSee [the guide][g].\n\n[g]: https://example.com/old\n";
  const b = DOC + "\nSee [the guide][g].\n\n[g]: https://example.com/new\n";
  r = rows(a, b);
  const changed = r.filter((x) => x.kind !== "ctx");
  assert.equal(changed.length, 1);
  assert.equal(
    changed[0].neu!.toks.some((t) => t.type === "def"),
    true,
  );
});

test("an added file is all new; a deleted file is all gone; raw HTML that spans blocks stays one block", () => {
  let r = rows("", DOC);
  assert.equal(kinds(r), "add add add add add");
  r = rows(DOC, "");
  assert.ok(r.every((x) => x.kind === "del"));
  const html = "Intro.\n\n<details>\n<summary>More</summary>\n\nHidden text.\n\n</details>\n\nOutro.\n";
  const b = lexBlocks(lines(html))!;
  assert.equal(b.length, 3);
  assert.deepEqual([b[1].from, b[1].to], [3, 9]);
  r = rows(html, html.replace("Hidden text.", "Hidden, longer text."));
  assert.equal(kinds(r), "ctx mod ctx");
});

test("a pure deletion inside a paragraph changes that paragraph", () => {
  const r = rows(DOC, DOC.replace("Each one is calibrated on its own.\n", ""));
  assert.equal(kinds(r), "ctx mod ctx ctx ctx");
  assert.deepEqual(r[1].del, [4]);
  assert.deepEqual(r[1].add, []);
});

test("this repository's README against its previous version keeps the invariant", () => {
  const git = (...a: string[]) => execFileSync("git", a, { cwd: path.resolve("."), encoding: "utf8", maxBuffer: 1 << 26 });
  let revs: string[] = [];
  try {
    revs = git("log", "--format=%H", "-n", "6", "--", "README.md").trim().split("\n").filter(Boolean);
  } catch {
    /* not a git checkout (e.g. a release tarball): nothing to compare */
  }
  for (let i = 0; i + 1 < revs.length; i++) {
    const a = git("show", `${revs[i + 1]}:README.md`);
    const b = git("show", `${revs[i]}:README.md`);
    rows(a, b);
  }
});

test("rendered rows: a thread on a line inside a block comes right after that block; changed blocks are the stops", async () => {
  const { fileRows } = await import("../web/src/rows.ts");
  const a = DOC;
  const b = DOC.replace("- then extrinsics\n", "- then extrinsics\n- then the world frame\n");
  const h = hunks(a, b);
  const add: Record<number, unknown> = {};
  for (const k of h) for (let i = 0; i < k.newCount; i++) add[k.newStart + i] = { s: "u" };
  const f = { path: "docs/cal.md", oldPath: "docs/cal.md", status: "M", added: 1, deleted: 0, total: 1, reviewed: 0, fresh: 0, binary: false } as never;
  const d = {
    path: "docs/cal.md",
    oldPath: "docs/cal.md",
    status: "M",
    oldBlob: "a",
    newBlob: "b",
    hunks: h,
    add,
    del: {},
    ghosts: [],
    baseline: null,
    checkpoint: null,
    compare: null,
    binary: false,
  } as never;
  const thread = { id: 7, path: "docs/cal.md", anchor: { path: "docs/cal.md", side: "head", line: 4, lineStart: 3 } } as never; // inside the paragraph (lines 3-5)
  const opts = {
    context: 3,
    fullContext: false,
    expandedGaps: new Set<string>(),
    hideReviewed: false,
    collapsed: false,
    forced: false,
    threads: [thread],
    composer: null,
    md: true,
  };
  const out = fileRows(f, d, lines(a), lines(b), opts);
  const kinds = out.rows.map((r) => (r.t === "md" ? `md:${r.md.kind}:${r.from}` : r.t));
  assert.deepEqual(kinds, ["file", "md:ctx:1", "md:ctx:3", "thread", "md:mod:6", "md:ctx:10", "md:ctx:12", "end"]);
  assert.deepEqual(out.blocks, [4], "the changed list is the one stop for next / previous change");
  // source view as before
  const src = fileRows(f, d, lines(a), lines(b), { ...opts, md: false });
  assert.ok(src.rows.some((r) => r.t === "line"));
});

test("a reworded heading is a changed heading, even with no word in common", () => {
  const r = rows(DOC, DOC.replace("# Calibration\n", "# Rig setup\n").replace("Run the fit.", "Run the fit, then check the residuals."));
  assert.equal(kinds(r), "mod ctx ctx ctx mod");
});

test("Windows line endings render; links with a stray % resolve without throwing", async () => {
  const crlf = lines(DOC).map((l) => l + "\r");
  const b = lexBlocks(crlf);
  assert.ok(b, "CRLF lines are not a reason to fall back to source");
  assert.equal(b!.length, 5);
  const { repoPath } = await import("../web/src/mdrender.ts");
  assert.equal(repoPath("docs/guide.md", "50%.png"), "docs/50%.png");
  assert.equal(repoPath("docs/guide.md", "a%zz.md#x"), "docs/a%zz.md");
  assert.equal(repoPath("docs/guide.md", "../img/My%20diagram.svg"), "img/My diagram.svg");
  assert.equal(repoPath("docs/guide.md", "https://example.com/x.png"), null);
  assert.equal(repoPath("docs/guide.md", "#limits"), null);
  assert.equal(repoPath("docs/guide.md", "../../x.md"), null);
});
