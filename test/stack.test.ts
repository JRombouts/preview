// Stacked branches: each one's review shows its own change, not the stack's. Before there are pull requests the
// review is against the branch below by name (also when a session passes its commit), and a reordered stack is
// followed. Once there are, GitHub's base decides; when the pull request below is squash-merged the review stays
// against that branch's last commit until main is merged in, and when it is closed unmerged its changes become this
// one's.

import { test, after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

const tmp = mkdtempSync(path.join(os.tmpdir(), "preview-stack-test-"));
process.env.PREVIEW_DATA_DIR = path.join(tmp, "data");
process.env.PREVIEW_DB = path.join(tmp, "test.db");
process.env.PREVIEW_CLAUDE_PROJECTS = path.join(tmp, "claude-projects");
process.env.PREVIEW_GH = "/bin/false"; // never GitHub

const R = await import("../server/reviews.ts");
const DB = await import("../server/db.ts");

after(async () => {
  (await import("../server/git.ts")).closeAllGit();
});

function sh(cwd: string, ...args: string[]) {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" },
  }).trim();
}

function commit(dir: string, file: string, text: string, msg: string) {
  mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
  writeFileSync(path.join(dir, file), text);
  sh(dir, "add", "-A");
  sh(dir, "commit", "-qm", msg);
}

const lines = (n: number, tag: string) => Array.from({ length: n }, (_, i) => `export const ${tag}${i} = ${i};`).join("\n") + "\n";

type Review = ReturnType<typeof R.getReview>;
const files = async (review: Review) => (await R.fileList(R.getReview(review.id), null, { ws: false, compare: null })).files.map((f) => f.path).sort();
const latest = (review: Review) => R.revisions(review.id).at(-1)!;
const against = (review: Review) => [latest(review).base_ref, latest(review).base_why];

/** A shop on main, with a branch `cart` and a branch on top of it (`coupons`), each in its own worktree. */
function shop(name: string, upper = "coupons") {
  const repo = path.join(tmp, name);
  mkdirSync(repo);
  sh(repo, "init", "-q", "-b", "main");
  writeFileSync(path.join(repo, ".gitignore"), "wt/\n");
  commit(repo, "src/core.ts", lines(5, "core"), `start ${name}`); // each test's repository is a different one
  const low = path.join(repo, "wt", "cart");
  const up = path.join(repo, "wt", upper);
  sh(repo, "worktree", "add", "-q", "-b", "cart", low);
  commit(low, "src/cart.ts", lines(5, "cart"), "cart");
  sh(repo, "worktree", "add", "-q", "-b", upper, up, "cart");
  commit(up, "src/coupons.ts", lines(5, "coupon"), "coupons");
  return { repo, low, up };
}

test("a stack before its pull requests: the branch below by name, also when given its commit; a reordered stack is followed; marks survive", async () => {
  const { low, up } = shop("shop1");
  const lower = (await R.startReview({ path: low })).review;
  // the session passes the commit of the branch below: kept as the branch, which has its own review
  const upper = (await R.startReview({ path: up, base: sh(low, "rev-parse", "HEAD") })).review;
  assert.equal(upper.base_ref, "cart");
  assert.deepEqual(await files(upper), ["src/coupons.ts"]);
  assert.deepEqual(await files(lower), ["src/cart.ts"]);
  await R.addMarks(upper, null, [{ path: "src/coupons.ts", side: "head", all: true, value: true }], { ws: false });

  // a review round below, merged into the branch above: still only coupons
  commit(low, "src/cart.ts", lines(6, "cart"), "cart: round 2");
  sh(up, "merge", "-q", "--no-edit", "cart");
  await R.snapshot(upper, "merge cart");
  assert.deepEqual(await files(upper), ["src/coupons.ts"]);

  // the stack is reordered: coupons first, cart on top of it
  sh(up, "rebase", "-q", "--onto", "main", "cart");
  sh(low, "rebase", "-q", "coupons");
  await R.snapshot(upper, "reordered");
  await R.snapshot(lower, "reordered");
  assert.deepEqual(await files(upper), ["src/coupons.ts"], "its base, cart, is above it now: against main");
  assert.deepEqual(against(upper), ["main", "given"]);
  assert.deepEqual(await files(lower), ["src/cart.ts"], "coupons is below it now, with its own review");
  assert.deepEqual(against(lower), ["coupons", "below"]);
  // the reviewed lines are still reviewed: the same lines, against another base
  const [d] = await R.fileDetails(R.getReview(upper.id), null, ["src/coupons.ts"], { ws: false, compare: null });
  assert.ok(Object.values(d.add).length && Object.values(d.add).every((m) => m.s === "r"));

  // the session names the new base: kept, the same change
  const named = await R.startReview({ path: low, base: "coupons" });
  assert.deepEqual([named.review.id, named.review.base_ref, named.revisionCreated], [lower.id, "coupons", false]);
  assert.deepEqual(against(lower), ["coupons", "given"]);
});

/**
 * The shop on GitHub, seen from a fork's checkout: GitHub's repository is `upstream` (both branches pushed, a pull
 * request each: #1 cart → main, #2 team/coupons → cart), `origin` is the developer's fork, whose main nobody updates.
 */
function shopOnGithub(name: string) {
  const upper = "team/coupons";
  const s = shop(name, upper);
  const bare = path.join(tmp, `${name}.git`);
  const fork = path.join(tmp, `${name}-fork.git`);
  for (const [remote, dir, url] of [
    ["upstream", bare, `https://github.com/acme/${name}.git`],
    ["origin", fork, `https://github.com/me/${name}.git`],
  ]) {
    sh(tmp, "init", "-q", "--bare", "-b", "main", dir);
    sh(s.repo, "remote", "add", remote, url);
    sh(s.repo, "config", `url.${dir}.insteadOf`, url);
  }
  sh(s.repo, "push", "-q", "upstream", "main", "cart", upper);
  sh(s.repo, "push", "-q", "origin", "main");
  sh(s.repo, "fetch", "-q", "--all");
  const prs: Record<number, object> = {};
  const file = (n: number) => path.join(tmp, `${name}-pr${n}.json`);
  const pr = (n: number, branch: string, base: string, state = "OPEN") => {
    prs[n] = { number: n, title: branch, body: "", url: `https://github.com/acme/${name}/pull/${n}`, baseRefName: base, headRefName: branch, state };
    writeFileSync(file(n), JSON.stringify({ ...prs[n], headRefOid: sh(bare, "rev-parse", branch), baseRefOid: "", isDraft: false }));
    writeFileSync(path.join(tmp, `${name}-prs.json`), JSON.stringify(prs));
  };
  pr(1, "cart", "main");
  pr(2, upper, "cart");
  const fake = path.join(tmp, `${name}-gh.mjs`);
  writeFileSync(
    fake,
    `#!/usr/bin/env node
import { readFileSync } from "node:fs";
const a = process.argv.slice(2);
// the fork, or another test's repository: not this GitHub
if (a.includes("-R") ? a[a.indexOf("-R") + 1] !== ${JSON.stringify(`acme/${name}`)} : !a.includes(${JSON.stringify(`name=${name}`)})) process.exit(1);
const prs = JSON.parse(readFileSync(${JSON.stringify(path.join(tmp, `${name}-prs.json`))}, "utf8"));
if (a[0] === "pr" && a[1] === "list") {
  const head = a[a.indexOf("--head") + 1];
  process.stdout.write(JSON.stringify(Object.values(prs).filter((p) => p.headRefName === head && p.state === "OPEN")));
} else if (a[0] === "pr" && a[1] === "view") process.stdout.write(readFileSync(${JSON.stringify(path.join(tmp, `${name}-pr`))} + a[2] + ".json", "utf8"));
else if (a[0] === "api" && a[1] === "graphql" && a.some((x) => x.includes("reviewRequests")))
  process.stdout.write(JSON.stringify({ data: { repository: { pullRequest: { reviewDecision: null, reviews: { nodes: [] }, reviewRequests: { nodes: [] } } } } }));
else { process.stderr.write("not available in tests: gh " + a.join(" ")); process.exit(1); }
`,
    { mode: 0o755 },
  );
  /**
   * On GitHub: a teammate's change lands on main, then cart is squash-merged (or closed) and the branch above
   * retargeted to main; fetched by the developer. `lower` is what GitHub says of cart's pull request.
   */
  const onGithub = (merge: boolean, lower: "MERGED" | "CLOSED" | "OPEN") => {
    const work = path.join(tmp, `${name}-gh-work`);
    sh(tmp, "clone", "-q", "-b", "main", bare, work);
    commit(work, "src/teammate.ts", lines(3, "teammate"), "A teammate's change");
    if (merge) commit(work, "src/cart.ts", lines(5, "cart"), "Cart (#1)");
    sh(work, "push", "-q", "origin", "main");
    sh(s.repo, "fetch", "-q", "upstream");
    pr(1, "cart", "main", lower);
    pr(2, upper, "main");
  };
  process.env.PREVIEW_GH = fake;
  return { ...s, upper, pr, onGithub };
}

/** Both reviews, linked to their pull requests: the branch above shows its own file. */
async function reviewed(g: ReturnType<typeof shopOnGithub>) {
  const lower = await R.createReview({ repoPath: g.low, base: "main" });
  const upper = await R.createReview({ repoPath: g.up, base: "cart" });
  await R.syncGithub(lower);
  await R.syncGithub(upper);
  assert.deepEqual([R.getReview(upper.id).gh_slug, R.getReview(upper.id).pr_number], [`acme/${path.basename(g.repo)}`, 2], "found in upstream");
  assert.deepEqual(await files(upper), ["src/coupons.ts"]);
  return { lower, upper };
}

test("stacked pull requests: GitHub's base; the one below squash-merged: its last commit until main is merged in, then main", async () => {
  const g = shopOnGithub("shop2");
  const { lower, upper } = await reviewed(g);
  assert.equal(R.prStatus(R.getReview(upper.id))!.base, "cart");
  assert.deepEqual(against(upper), ["cart", "github"]);
  const marked = latest(upper).seq;
  await R.addMarks(R.getReview(upper.id), null, [{ path: "src/coupons.ts", side: "head", all: true, value: true }], { ws: false });

  // cart is squash-merged, and its branch deleted (here too). The branch above still carries cart's own commit; main
  // has a new one with the same content. Against main it would show cart again: it stays against cart's last commit
  g.onGithub(true, "MERGED");
  sh(g.repo, "worktree", "remove", "--force", g.low);
  sh(g.repo, "branch", "-q", "-D", "cart");
  sh(g.repo, "update-ref", "-d", "refs/remotes/upstream/cart");
  await R.syncGithub(R.getReview(upper.id), "after the merge");
  assert.equal(R.prStatus(R.getReview(lower.id))!.state, "MERGED", "the PR below was asked about when this one was retargeted");
  assert.deepEqual(await files(upper), ["src/coupons.ts"]);
  assert.deepEqual(against(upper), ["cart", "merged"]);
  assert.equal(R.listReviews().find((r) => r.id === upper.id)!.last_base_why, "merged", "the start page can say so");

  // the session merges main in: against main as GitHub has it (upstream's: the local main and the fork's are behind)
  sh(g.up, "merge", "-q", "--no-edit", "upstream/main");
  await R.syncGithub(R.getReview(upper.id), "merge main");
  assert.deepEqual(await files(upper), ["src/coupons.ts"]);
  assert.deepEqual(against(upper), ["upstream/main", "github"]);
  assert.ok(latest(upper).seq > marked);
  const [d] = await R.fileDetails(R.getReview(upper.id), null, ["src/coupons.ts"], { ws: false, compare: null });
  assert.ok(
    Object.values(d.add).every((m) => m.s === "r"),
    "still reviewed",
  );
});

test("stacked pull requests: the merge below known late (after a snapshot against main): the next snapshot puts it right", async () => {
  const g = shopOnGithub("shop4");
  const { lower, upper } = await reviewed(g);
  // GitHub has merged cart and retargeted the branch above, but cart's pull request still reads as open here
  g.onGithub(true, "OPEN");
  await R.refreshPrStates(0);
  await R.snapshot(R.getReview(upper.id), "working tree changed");
  assert.deepEqual(await files(upper), ["src/cart.ts", "src/coupons.ts"], "against main: cart's changes again");
  g.pr(1, "cart", "main", "MERGED");
  await R.refreshPrStates(0);
  assert.equal(R.prStatus(R.getReview(lower.id))!.state, "MERGED");
  await R.snapshot(R.getReview(upper.id), "working tree changed");
  assert.deepEqual(await files(upper), ["src/coupons.ts"]);
  assert.deepEqual(against(upper), ["cart", "merged"]);
});

test("stacked pull requests: the one below closed unmerged, this one retargeted: its changes are this one's", async () => {
  const g = shopOnGithub("shop3");
  const { lower, upper } = await reviewed(g);
  g.onGithub(false, "CLOSED");
  // the overview's check stores the new base, and records no revision
  const revs = R.revisions(upper.id).length;
  await R.refreshPrStates(0);
  assert.deepEqual([R.prStatus(R.getReview(upper.id))!.base, R.prStatus(R.getReview(lower.id))!.state], ["main", "CLOSED"]);
  assert.equal(R.revisions(upper.id).length, revs);
  await R.syncGithub(R.getReview(upper.id), "retargeted");
  assert.deepEqual(await files(upper), ["src/cart.ts", "src/coupons.ts"]);
  assert.equal(latest(upper).base_why, "github");
  // the finished review below keeps what it was reviewed against
  const before = R.revisions(lower.id).length;
  await R.snapshot(R.getReview(lower.id), "after it was closed");
  assert.deepEqual([R.revisions(lower.id).length, await files(lower)], [before, ["src/cart.ts"]]);
});

test("not below: a sibling branch that shares more history (both merged a newer main than the local one)", async () => {
  const repo = path.join(tmp, "shop5");
  mkdirSync(repo);
  sh(repo, "init", "-q", "-b", "main");
  commit(repo, "src/core.ts", lines(5, "core"), "start shop5");
  sh(repo, "branch", "newer-main");
  sh(repo, "checkout", "-q", "newer-main");
  commit(repo, "src/teammate.ts", lines(3, "teammate"), "a teammate's change, not pulled into the local main");
  const branch = (b: string, file: string) => {
    sh(repo, "checkout", "-q", "-b", b, "main");
    commit(repo, file, lines(4, b), b);
    sh(repo, "merge", "-q", "--no-edit", "newer-main");
    return R.createReview({ repoPath: repo, base: "main", head: b });
  };
  const x = await branch("x", "src/x.ts");
  const y = await branch("y", "src/y.ts");
  // reviews of committed branches need their head_branch to count as another review's branch
  for (const r of [x, y]) DB.exec("update reviews set head_branch = ? where id = ?", r.head_ref, r.id);
  await R.snapshot(R.getReview(x.id), "again");
  assert.deepEqual(against(x), ["main", "given"], "y is no branch below x");
  assert.deepEqual(await files(x), ["src/teammate.ts", "src/x.ts"]);
  void y;
});

test("the start page: a stack listed together, bottom up, where its latest review would be; other repositories and cycles apart", async () => {
  const { stackRows } = await import("../web/src/stacks.ts");
  const r = (id: number, branch: string, base: string | null, slug = "acme/shop") => ({
    id,
    repo_path: "/x",
    gh_slug: slug,
    head_branch: branch,
    last_base_branch: base,
  });
  const list = [
    r(1, "coupons", "cart"), // the latest update first
    r(2, "fix-typo", "main"),
    r(3, "cart", "main"),
    r(4, "receipts", "coupons"),
    r(5, "cart", "main", "acme/other"), // another repository's cart
    r(6, "a", "b"),
    r(7, "b", "a"),
  ];
  assert.deepEqual(
    stackRows(list).map((x) => [x.review.id, x.on?.id ?? null, x.depth]),
    [
      [3, null, 0],
      [1, 3, 1],
      [4, 1, 2],
      [2, null, 0],
      [5, null, 0],
      [7, null, 0],
      [6, 7, 1],
    ],
  );
});
