// Exploring a codebase: a GitHub repository (here a local "upstream" that github.com/acme/shop is redirected to, and
// a stand-in gh) at a branch, tag or commit, as everything against an empty base. Its files read in definitions; its
// submodules are pointers; no session sees it; its agents only read; syncing brings new commits as a new revision.

import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

const tmp = mkdtempSync(path.join(os.tmpdir(), "preview-explore-test-"));
process.env.PREVIEW_DATA_DIR = path.join(tmp, "data");
process.env.PREVIEW_DB = path.join(tmp, "test.db");
process.env.PREVIEW_CLAUDE_PROJECTS = path.join(tmp, "claude-projects");

let R: typeof import("../server/reviews.ts");
let J: typeof import("../server/jobs.ts");
let I: typeof import("../server/inbox.ts");
let B: typeof import("../web/src/readblocks.ts");

before(async () => {
  R = await import("../server/reviews.ts");
  J = await import("../server/jobs.ts");
  I = await import("../server/inbox.ts");
  B = await import("../web/src/readblocks.ts");
});

after(async () => {
  (await import("../server/git.ts")).closeAllGit();
});

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" },
  }).trim();

const CPP = [
  "#include <vector>",
  "",
  '#include "shop.h"',
  "",
  "/// A cart of items.",
  "class Cart {",
  "public:",
  "    /// Adds an item.",
  "    void add(int sku) {",
  "        items.push_back(sku);",
  "    }",
  "",
  "    /// The number of items.",
  "    int size() const { return items.size(); }",
  "",
  "private:",
  "    std::vector<int> items;",
  "};",
  "",
  "int total(const Cart &c) {",
  "    int t = 0;",
  "",
  "    t += c.size();",
  "    return t;",
  "}",
];

test("reading blocks: definitions with their comments; a long class at its members; closers and lone lines join; every line once", () => {
  const cover = (b: [number, number][], n: number) => {
    let next = 1;
    for (const [a, z] of b) {
      assert.equal(a, next);
      assert.ok(z >= a);
      next = z + 1;
    }
    assert.equal(next, n + 1);
  };
  let b = B.readingBlocks(CPP, "src/cart.cpp");
  cover(b, CPP.length);
  // the includes (a lone one joins the one before), the class, the function with its blank line inside
  assert.deepEqual(b, [
    [1, 4],
    [5, 19],
    [20, 25],
  ]);
  // with a small limit the class splits at its members (comment continuation lines don't count)
  b = B.readingBlocks(CPP, "src/cart.cpp", 8);
  cover(b, CPP.length);
  assert.deepEqual(
    b.map(([a]) => CPP[a - 1].trim()),
    ["#include <vector>", "/// A cart of items.", "/// The number of items.", "int total(const Cart &c) {"],
  );
  // Python: defs at the top level; Markdown: a section per heading (not inside code fences)
  const py = ["import os", "", "def a():", "    return 1", "", "", "class B:", "    def c(self):", "        pass", ""];
  cover(B.readingBlocks(py, "x.py"), py.length);
  assert.deepEqual(B.readingBlocks(py, "x.py"), [
    [1, 6],
    [7, 10],
  ]);
  const md = ["# Shop", "", "Intro.", "", "```sh", "# not a heading", "```", "", "## Codes", "", "Text."];
  assert.deepEqual(B.readingBlocks(md, "README.md"), [
    [1, 8],
    [9, 11],
  ]);
  assert.deepEqual(B.readingBlocks([], "empty.ts"), []);
});

test("exploring a GitHub repository: everything against an empty base, submodules as pointers, no session, read-only agents, synced", async () => {
  // the "GitHub" repository: a bare upstream that github.com/acme/shop is redirected to
  const upstream = path.join(tmp, "upstream.git");
  const seed = path.join(tmp, "seed");
  git(tmp, "init", "-q", "--bare", "-b", "main", upstream);
  mkdirSync(path.join(seed, "src"), { recursive: true });
  git(seed, "init", "-q", "-b", "main");
  writeFileSync(path.join(seed, "src/cart.cpp"), CPP.join("\n") + "\n");
  writeFileSync(path.join(seed, "README.md"), "# Shop\n\nA small shop.\n");
  git(seed, "add", "-A");
  // a submodule entry (a gitlink to another repository's commit)
  git(seed, "update-index", "--add", "--cacheinfo", `160000,${"a".repeat(40)},ext/lib`);
  git(seed, "commit", "-q", "-m", "explore: shop");
  git(seed, "tag", "v1");
  git(seed, "remote", "add", "origin", upstream);
  git(seed, "push", "-q", "origin", "main", "v1");
  // the clone preview works in (passed in, so nothing is cloned from GitHub), with github.com redirected
  const clone = path.join(tmp, "clone");
  git(tmp, "clone", "-q", "--no-checkout", upstream, clone);
  git(clone, "remote", "set-url", "origin", "https://github.com/acme/shop.git");
  git(clone, "config", `url.${upstream}.insteadOf`, "https://github.com/acme/shop.git");

  const log = path.join(tmp, "gh.log");
  const fake = path.join(tmp, "gh.mjs");
  writeFileSync(
    fake,
    `#!/usr/bin/env node
import { appendFileSync } from "node:fs";
const args = process.argv.slice(2);
appendFileSync(${JSON.stringify(log)}, JSON.stringify(args) + "\\n");
if (args[0] === "repo" && args[1] === "view" && args[2] === "acme/shop")
  process.stdout.write(JSON.stringify({ defaultBranchRef: { name: "main" }, description: "A small shop.", url: "https://github.com/acme/shop" }));
else { process.stderr.write("not found"); process.exit(1); }
`,
    { mode: 0o755 },
  );
  process.env.PREVIEW_GH = fake;

  const review = await R.createReview({ explore: "https://github.com/acme/shop", repoPath: clone });
  assert.equal(review.kind, "explore");
  assert.equal(review.title, "acme/shop");
  assert.equal(review.head_branch, "main");
  assert.equal(review.description, "A small shop.");
  assert.equal(review.pr_number, null);
  assert.deepEqual(
    await R.createReview({ explore: "acme/shop", repoPath: clone }).then((r) => r.id),
    review.id,
    "the same repository and ref: the same exploration",
  );

  // everything is "new"; the submodule is a pointer without lines; its details don't fail
  const files = (await R.fileList(review, null, { ws: false, compare: null })).files;
  assert.deepEqual(files.map((f) => [f.path, f.status, f.added, f.submodule ?? null]).sort(), [
    ["README.md", "A", 3, null],
    ["ext/lib", "A", 0, "a".repeat(40)],
    ["src/cart.cpp", "A", CPP.length, null],
  ]);
  const [sub] = await R.fileDetails(review, null, ["ext/lib"], { ws: false, compare: null });
  assert.equal(sub.binary, true);
  assert.deepEqual(sub.hunks, []);

  // a tag, and refs that aren't there
  const tagged = await R.createReview({ explore: "acme/shop@v1", repoPath: clone });
  assert.equal(tagged.title, "acme/shop@v1");
  await assert.rejects(R.createReview({ explore: "acme/shop@nope", repoPath: clone }), /not a branch, tag or commit/);
  await assert.rejects(R.createReview({ explore: "acme/other", repoPath: clone }), /no repository acme\/other/);
  await assert.rejects(R.createReview({ explore: "not a repo" }), /Name a GitHub repository/);

  // no session sees it: not from its checkout, not from the clone
  assert.deepEqual(
    (await I.reviewsFor(review.workdir, null)).map((r) => r.id),
    [],
  );
  assert.deepEqual(
    (await I.reviewsFor(clone, null)).map((r) => r.id),
    [],
  );
  const { reviewSessions } = await import("../server/provenance.ts");
  const rs = await reviewSessions(review);
  assert.deepEqual([rs.linked.length, rs.candidates.length], [0, 0]);

  // agents: read-only, told about a codebase (not a change), with its own templates
  assert.equal(J.jobMode(review, "edit"), "read");
  assert.equal(J.jobMode(review, "exec"), "read");
  assert.equal(J.jobMode({ ...review, kind: "review" }, "edit"), "edit");
  assert.deepEqual(
    J.templatesFor("explore").map((t) => t.id),
    ["overview", "concepts", "explain", "trace", "diagram"],
  );
  const t = await R.createThread(review, null, {});
  R.addComment(t.id, "me", "@claude how is this built?");
  const prompt = (await J.buildPrompt(review, 1, t, { id: "claude", type: "claude" } as never, "read", { followUp: false })).prompt;
  assert.match(prompt, /exploring a codebase/);
  assert.match(prompt, /Repository: acme\/shop \(https:\/\/github\.com\/acme\/shop\), main at commit [0-9a-f]{40}/);
  assert.match(prompt, /- src\/ 1 file, 25 lines/);
  assert.match(prompt, /Read-only/);
  assert.doesNotMatch(prompt, /git diff|@session|hand-off/);

  // syncing: new commits on GitHub become a new revision, and the agents' checkout follows
  writeFileSync(path.join(seed, "README.md"), "# Shop\n\nA small shop, now with codes.\n");
  git(seed, "commit", "-qam", "codes");
  git(seed, "push", "-q", "origin", "main");
  const res = await R.syncGithub(review);
  assert.equal(res.revision.seq, 2);
  assert.equal(res.created, true);
  assert.match(readFileSync(path.join(review.workdir, "README.md"), "utf8"), /now with codes/);
  assert.equal((await R.syncGithub(review)).created, false, "nothing new: no new revision");
  delete process.env.PREVIEW_GH;
});
