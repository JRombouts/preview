// A PR review follows the developer's local branch: their commits are reviewed before they are pushed, the PR head
// only says what is on GitHub, and a sync never moves the review backwards. Fixture repositories and a stand-in for
// `gh`; nothing reaches GitHub.

import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

const tmp = mkdtempSync(path.join(os.tmpdir(), "review-prflow-test-"));
process.env.PREVIEW_DATA_DIR = path.join(tmp, "data");
process.env.PREVIEW_DB = path.join(tmp, "test.db");
process.env.PREVIEW_CLAUDE_PROJECTS = path.join(tmp, "claude-projects");

let R: typeof import("../server/reviews.ts");
let DB: typeof import("../server/db.ts");

before(async () => {
  R = await import("../server/reviews.ts");
  DB = await import("../server/db.ts");
});

after(async () => {
  delete process.env.PREVIEW_GH;
  (await import("../server/git.ts")).closeAllGit();
});

const env = { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" };
const sh = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8", env }).trim();
const lines = (n: number, tag = "") => Array.from({ length: n }, (_, i) => `const v${i + 1} = ${i + 1};${tag}`).join("\n") + "\n";

test("PR review: unpushed local commits become revisions; a push changes nothing but the status; never backwards; divergence keeps the local branch", async () => {
  // "GitHub": a bare repository with refs/pull/7/head, and a stand-in `gh` that answers `pr view` from a file
  const bare = path.join(tmp, "github.git");
  const dev = path.join(tmp, "dev");
  const clone = path.join(tmp, "clone");
  sh(tmp, "init", "-q", "--bare", "-b", "main", bare);
  sh(tmp, "clone", "-q", bare, dev);
  mkdirSync(path.join(dev, "src"), { recursive: true });
  writeFileSync(path.join(dev, "src/a.ts"), lines(20));
  sh(dev, "add", "-A");
  sh(dev, "commit", "-q", "-m", "init");
  sh(dev, "push", "-q", "origin", "main");
  sh(dev, "checkout", "-q", "-b", "feature");
  writeFileSync(path.join(dev, "src/a.ts"), lines(20).replace("const v5 = 5;", "const v5 = 50;"));
  sh(dev, "commit", "-qam", "A");
  sh(dev, "push", "-q", "origin", "feature");
  const prFile = path.join(tmp, "pr.json");
  const setPr = (head: string) => {
    sh(bare, "update-ref", "refs/pull/7/head", head);
    const pr = {
      number: 7,
      title: "Feature",
      body: "",
      url: "https://github.com/o/r/pull/7",
      baseRefName: "main",
      headRefName: "feature",
      headRefOid: head,
      baseRefOid: sh(bare, "rev-parse", "main"),
      state: "OPEN",
      isDraft: false,
    };
    writeFileSync(prFile, JSON.stringify(pr));
  };
  const A = sh(dev, "rev-parse", "HEAD");
  setPr(A);
  const fake = path.join(tmp, "fake-gh.mjs");
  writeFileSync(
    fake,
    `#!/usr/bin/env node
import { readFileSync } from "node:fs";
const a = process.argv.slice(2);
if (a[0] === "pr" && a[1] === "view") process.stdout.write(readFileSync(${JSON.stringify(prFile)}, "utf8"));
else { process.stderr.write("not available in tests: gh " + a.join(" ")); process.exit(1); }
`,
    { mode: 0o755 },
  );
  process.env.PREVIEW_GH = fake;
  // the review's own clone talks to "GitHub" through the bare repository; blob-less, as the tool clones PRs
  sh(bare, "config", "uploadpack.allowFilter", "true");
  sh(tmp, "clone", "-q", "--no-checkout", "--filter=blob:none", `file://${bare}`, clone);
  assert.equal(sh(clone, "config", "remote.origin.promisor"), "true");
  sh(clone, "remote", "set-url", "origin", "https://github.com/o/r.git");
  sh(clone, "config", `url.file://${bare}.insteadOf`, "https://github.com/o/r.git");

  let review = await R.createReview({ pr: "o/r#7", repoPath: clone });
  assert.equal(review.head_branch, "feature");
  assert.equal(R.revisions(review.id).length, 1);
  DB.exec("update reviews set dev_repo = ? where id = ?", dev, review.id);
  review = R.getReview(review.id);

  // the session commits (does not push): the review gets the commit
  writeFileSync(path.join(dev, "src/a.ts"), lines(20).replace("const v5 = 5;", "const v5 = 51;"));
  sh(dev, "commit", "-qam", "B");
  const B = sh(dev, "rev-parse", "HEAD");
  let s = await R.syncGithub(review, "@session: B");
  assert.equal(s.created, true);
  assert.equal(s.revision.head_commit, B);
  assert.equal(s.revision.cause, "@session: B");
  assert.deepEqual([s.pr!.ahead, s.pr!.behind, s.pr!.diverged, s.pr!.local, s.pr!.state], [1, 0, false, true, "OPEN"]);

  // a sync while it is unpushed does not go back to the PR head
  s = await R.syncGithub(review);
  assert.equal(s.created, false);
  assert.equal(R.revisions(review.id).length, 2);

  // pushed: same commit, no new revision, and nothing left to push
  sh(dev, "push", "-q", "origin", "feature");
  setPr(B);
  s = await R.syncGithub(review);
  assert.equal(s.created, false);
  assert.equal(s.pr!.ahead, 0);
  assert.equal(R.prStatus(R.getReview(review.id))!.ahead, 0);

  // a colleague pushes to the PR: the review follows GitHub (the local branch is behind)
  const other = path.join(tmp, "other");
  sh(tmp, "clone", "-q", "-b", "feature", bare, other);
  writeFileSync(path.join(other, "src/b.ts"), lines(3));
  sh(other, "add", "-A");
  sh(other, "commit", "-qm", "C (colleague)");
  sh(other, "push", "-q", "origin", "feature");
  const C = sh(other, "rev-parse", "HEAD");
  setPr(C);
  s = await R.syncGithub(review);
  assert.equal(s.created, true);
  assert.equal(s.revision.head_commit, C);
  assert.match(s.revision.cause, /^github push/);

  // the developer rewrote their branch locally (not pulled, not pushed): diverged, and the local branch is reviewed
  writeFileSync(path.join(dev, "src/a.ts"), lines(20).replace("const v5 = 5;", "const v5 = 52;"));
  sh(dev, "commit", "-q", "--amend", "-am", "B'");
  const B2 = sh(dev, "rev-parse", "HEAD");
  s = await R.syncGithub(review);
  assert.equal(s.created, true);
  assert.equal(s.revision.head_commit, B2);
  assert.deepEqual([s.pr!.ahead, s.pr!.behind, s.pr!.diverged], [1, 2, true]);

  // the developer's checkout finds this review (its branch); once the PR is merged, no longer
  const I = await import("../server/inbox.ts");
  assert.deepEqual(
    (await I.reviewsFor(dev, null)).map((r) => r.id),
    [review.id],
  );
  const merged = { ...R.prStatus(R.getReview(review.id))!, state: "MERGED" };
  DB.exec("update reviews set pr_status = ? where id = ?", JSON.stringify(merged), review.id);
  assert.deepEqual(await I.reviewsFor(dev, null), []);
  DB.exec("update reviews set pr_status = ? where id = ?", JSON.stringify({ ...merged, state: "OPEN" }), review.id);

  // the session asks for a review of its branch (start_review): this PR review, not a second one; the PR's description stays
  const sid = "0b6f1f9e-4c1a-4d55-9a0e-2f8a3c7d9e10";
  const started = await R.startReview({ path: dev, description: "my plan", session: sid });
  assert.equal(started.review.id, review.id);
  assert.equal(started.created, false);
  assert.equal(started.revisionCreated, false, "nothing new since B'");
  assert.match(started.descriptionIgnored ?? "", /edited there/);
  assert.notEqual(R.getReview(review.id).description, "my plan");
  assert.throws(() => R.setPrDescription(R.getReview(review.id), { body: "x", author: "me" }), /edited there/);
  assert.deepEqual(
    (await I.reviewsFor(tmp, sid)).map((r) => r.id),
    [review.id],
    "linked to the session that asked",
  );

  // without a known local branch, the review follows GitHub as before
  DB.exec("update reviews set dev_repo = null where id = ?", review.id);
  s = await R.syncGithub(R.getReview(review.id));
  assert.equal(s.revision.head_commit, C);
  assert.equal(s.pr!.local, false);
});

test("local review to PR: stage 1 knows what is on no remote and uncommitted; the branch's PR is linked when it opens; the background check never records a revision", async () => {
  // a fork's checkout: `origin` is the developer's fork (where they push), the PR lives in `upstream`
  const bare = path.join(tmp, "github2-fork.git");
  const upstream = path.join(tmp, "github2-upstream.git");
  const dev = path.join(tmp, "dev2");
  sh(tmp, "init", "-q", "--bare", "-b", "main", bare);
  sh(tmp, "init", "-q", "--bare", "-b", "main", upstream);
  sh(tmp, "clone", "-q", bare, dev);
  sh(dev, "remote", "set-url", "origin", "https://github.com/me/r2.git");
  sh(dev, "config", `url.${bare}.insteadOf`, "https://github.com/me/r2.git");
  sh(dev, "remote", "add", "upstream", "https://github.com/o/r2.git");
  sh(dev, "config", `url.${upstream}.insteadOf`, "https://github.com/o/r2.git");
  mkdirSync(path.join(dev, "src"), { recursive: true });
  writeFileSync(path.join(dev, "src/a.ts"), lines(20));
  sh(dev, "add", "-A");
  sh(dev, "commit", "-q", "-m", "init");
  sh(dev, "push", "-q", "origin", "main");
  sh(dev, "checkout", "-q", "-b", "feature2");
  writeFileSync(path.join(dev, "src/a.ts"), lines(20).replace("const v5 = 5;", "const v5 = 50;"));
  sh(dev, "commit", "-qam", "A");

  const prs = path.join(tmp, "prs2.json");
  const pr = path.join(tmp, "pr2.json");
  writeFileSync(prs, "[]");
  const fake = path.join(tmp, "fake-gh2.mjs");
  const ghLog = path.join(tmp, "gh2.log");
  writeFileSync(
    fake,
    `#!/usr/bin/env node
import { appendFileSync, readFileSync } from "node:fs";
const a = process.argv.slice(2);
appendFileSync(${JSON.stringify(ghLog)}, a.join(" ") + "\\n");
if (a[0] === "pr" && a[1] === "list") process.stdout.write(a.includes("o/r2") ? readFileSync(${JSON.stringify(prs)}, "utf8") : "[]");
else if (a[0] === "pr" && a[1] === "view") process.stdout.write(readFileSync(${JSON.stringify(pr)}, "utf8"));
else if (a[0] === "api" && a[1] === "graphql" && a.some((x) => x.includes("reviewRequests"))) {
  // the reviews, from the same file; GitHub says which reviewers are bots
  const p = JSON.parse(readFileSync(${JSON.stringify(pr)}, "utf8"));
  const actor = (u) => ({ __typename: u.bot ? "Bot" : "User", login: u.login });
  const nodes = (p.reviews ?? []).map((r) => ({ state: r.state, submittedAt: r.submittedAt, author: actor(r.author) }));
  const requested = (p.requested ?? []).map((u) => ({ requestedReviewer: actor(u) }));
  process.stdout.write(JSON.stringify({ data: { repository: { pullRequest: { reviewDecision: null, reviews: { nodes }, reviewRequests: { nodes: requested } } } } }));
} else { process.stderr.write("not available in tests: gh " + a.join(" ")); process.exit(1); }
`,
    { mode: 0o755 },
  );
  process.env.PREVIEW_GH = fake;

  // stage 1: a local review of the working tree, nothing pushed, a change not committed yet
  let review = await R.createReview({ repoPath: dev, base: "main" });
  assert.equal(review.gh_slug, "me/r2");
  // the session writes the pull request's title and description
  review = R.setPrDescription(review, { title: "Feature two", body: "Sets v5.\nNothing else.", author: "session" });
  writeFileSync(path.join(dev, "src/a.ts"), lines(20).replace("const v5 = 5;", "const v5 = 51;"));
  let s = await R.syncGithub(review);
  review = R.getReview(review.id);
  assert.equal(review.pr_number, null);
  assert.deepEqual([s.pr!.state, s.pr!.ahead, s.pr!.dirty], [null, 1, true]);

  // the session commits, pushes and opens a draft PR: the same review carries on with it
  sh(dev, "commit", "-qam", "B");
  sh(dev, "push", "-q", "origin", "feature2");
  const head = sh(dev, "rev-parse", "HEAD");
  writeFileSync(prs, JSON.stringify([{ number: 8, url: "https://github.com/o/r2/pull/8", headRefName: "feature2" }]));
  const prJson = (h: string, more: object = {}) =>
    JSON.stringify({
      number: 8,
      title: "F2",
      body: "",
      url: "https://github.com/o/r2/pull/8",
      baseRefName: "main",
      headRefName: "feature2",
      headRefOid: h,
      baseRefOid: "",
      state: "OPEN",
      isDraft: true,
      ...more,
    });
  writeFileSync(pr, prJson(head));
  s = await R.syncGithub(review);
  review = R.getReview(review.id);
  assert.equal(review.pr_number, 8);
  assert.equal(review.gh_slug, "o/r2", "found in upstream");
  assert.equal(review.head_branch, "feature2");
  assert.deepEqual([s.pr!.state, s.pr!.draft, s.pr!.ahead, s.pr!.behind, s.pr!.dirty], ["OPEN", true, 0, 0, false]);
  // opening the PR in the tool finds this review instead of making a second one
  assert.equal((await R.createReview({ pr: "o/r2#8" })).id, review.id);
  // and so does the session asking for a review of its branch; the description is GitHub's now
  const started = await R.startReview({ path: dev, description: "plan, revised" });
  assert.deepEqual([started.review.id, started.created, started.revisionCreated], [review.id, false, false]);
  assert.match(started.descriptionIgnored ?? "", /pull request is open/);
  // the PR was opened with another title and no description: shown as GitHub has it, with the draft kept to compare
  review = R.getReview(review.id);
  assert.deepEqual([review.title, review.description, review.description_by], ["#8 F2", null, "github"]);
  assert.deepEqual(JSON.parse(review.description_draft!), { title: "Feature two", body: "Sets v5.\nNothing else." });
  assert.throws(() => R.setPrDescription(review, { body: "x", author: "me" }), /pull request is open/);

  // a colleague pushes to the PR: the background check reports it (behind, not fetched into the developer's repo)
  // and records no revision
  const revs = R.revisions(review.id).length;
  const other = path.join(tmp, "other2");
  sh(tmp, "clone", "-q", "-b", "feature2", bare, other);
  writeFileSync(path.join(other, "src/b.ts"), lines(3));
  sh(other, "add", "-A");
  sh(other, "commit", "-qm", "C (colleague)");
  sh(other, "push", "-q", "origin", "feature2");
  writeFileSync(pr, prJson(sh(other, "rev-parse", "HEAD")));
  await R.refreshFromGithub(review);
  const st = R.prStatus(R.getReview(review.id))!;
  assert.deepEqual([st.ahead, st.behind], [0, -1]);
  assert.equal(R.revisions(review.id).length, revs);
  assert.equal(sh(dev, "rev-parse", "HEAD"), head, "the developer's checkout is untouched");

  // ready for review, and a colleague approves without pushing anything: the background check stores it. A code
  // review bot's comments and the review asked of it don't count
  const colleague = sh(other, "rev-parse", "HEAD");
  const approved = [
    { author: { login: "review-bot", bot: true }, state: "COMMENTED", submittedAt: "2026-11-30T10:00:00Z" },
    { author: { login: "teammate" }, state: "APPROVED", submittedAt: "2026-12-01T10:00:00Z" },
  ];
  writeFileSync(pr, prJson(colleague, { isDraft: false, reviews: approved, requested: [{ login: "review-bot", bot: true }] }));
  await R.refreshFromGithub(R.getReview(review.id));
  let now = R.prStatus(R.getReview(review.id))!;
  assert.deepEqual([now.draft, now.approval], [false, { decision: "approved", approved: ["teammate"], changes: [], commented: [], requested: [] }]);
  assert.equal(R.revisions(review.id).length, revs);

  // the overview asks GitHub again: another reviewer wants changes, and the PR has moved on. Only the PR's own
  // state is stored: its head stays the one the review's sync saw, so that sync still notices the push
  DB.exec("update reviews set archived = 1 where id != ?", review.id);
  const changes = [...approved, { author: { login: "sam" }, state: "CHANGES_REQUESTED", submittedAt: "2026-12-02T10:00:00Z" }];
  writeFileSync(pr, prJson("f".repeat(40), { isDraft: false, reviews: changes }));
  await R.refreshPrStates(0);
  now = R.prStatus(R.getReview(review.id))!;
  assert.deepEqual([now.approval?.decision, now.approval?.changes], ["changes_requested", ["sam"]]);
  assert.deepEqual([now.prHead, now.ahead, now.behind], [colleague, 0, -1]);
  assert.equal(R.revisions(review.id).length, revs);
  // at most once a minute
  writeFileSync(pr, prJson(colleague, { isDraft: false, reviews: approved }));
  await R.refreshPrStates();
  assert.equal(R.prStatus(R.getReview(review.id))!.approval?.decision, "changes_requested");
  // merged: the review's last check (its last comments are asked for), and not asked about again
  writeFileSync(pr, prJson(colleague, { isDraft: false, reviews: approved, state: "MERGED" }));
  writeFileSync(ghLog, "");
  await R.refreshPrStates(0);
  assert.equal(R.prStatus(R.getReview(review.id))!.state, "MERGED");
  assert.ok(
    readFileSync(ghLog, "utf8")
      .split("\n")
      .some((l) => l.startsWith("api ") && l.includes("o/r2")),
    "the comments were asked for",
  );
  writeFileSync(pr, prJson(colleague, { isDraft: false, reviews: approved, state: "OPEN" }));
  await R.refreshPrStates(0);
  assert.equal(R.prStatus(R.getReview(review.id))!.state, "MERGED");
  DB.exec("update reviews set archived = 0 where id != ?", review.id);
});

test("a pull request's reviewers' verdicts: the latest approval or change request counts, a comment after it changes nothing", async () => {
  const { approvalOf } = await import("../server/github.ts");
  const base = { number: 1, title: "", body: "", url: "", baseRefName: "main", headRefName: "f", headRefOid: "", baseRefOid: "", author: { login: "dana" } };
  const at = (d: number) => `2026-12-0${d}T10:00:00Z`;
  const review = (login: string, state: string, d: number) => ({ author: { login }, state, submittedAt: at(d) });
  assert.equal(approvalOf(base), null, "no reviews in the answer: unknown");
  assert.deepEqual(approvalOf({ ...base, reviews: [] }), { decision: null, approved: [], changes: [], commented: [], requested: [] });
  const a = approvalOf({
    ...base,
    reviews: [
      review("teammate", "COMMENTED", 3), // out of order: sorted by time
      review("teammate", "APPROVED", 2),
      review("sam", "APPROVED", 1),
      review("sam", "CHANGES_REQUESTED", 4),
      review("kim", "DISMISSED", 1), // a change request dismissed
      review("dana", "COMMENTED", 5), // the author answering
      { author: { login: "you" }, state: "PENDING", submittedAt: null },
      { author: { login: "codex-reviewer", bot: true }, state: "APPROVED", submittedAt: at(6) }, // a bot: not a review
    ],
    reviewRequests: [{ login: "lee" }, { name: "core" }, { login: "copilot-reviewer", bot: true }],
  })!;
  assert.deepEqual(a, { decision: "changes_requested", approved: ["teammate"], changes: ["sam"], commented: ["kim"], requested: ["core", "lee"] });
  // the base branch requires reviews: GitHub's decision stands
  assert.equal(approvalOf({ ...base, reviewDecision: "REVIEW_REQUIRED", reviews: [review("teammate", "APPROVED", 1)] })!.decision, "review_required");
  assert.equal(approvalOf({ ...base, reviewDecision: "", reviews: [review("teammate", "APPROVED", 1)] })!.decision, "approved");
  const onlyBots = approvalOf({ ...base, reviews: [{ author: { login: "codex-reviewer", bot: true }, state: "APPROVED", submittedAt: at(1) }] })!;
  assert.deepEqual(onlyBots, { decision: null, approved: [], changes: [], commented: [], requested: [] }, "reviewed by a bot only: not reviewed");
});

test("squash-merged stack: after merging main into the branch locally, only the merge commit is not on GitHub, and the change set is the PR's own", async () => {
  const bare = path.join(tmp, "github3.git");
  const dev = path.join(tmp, "dev3");
  const clone = path.join(tmp, "clone3");
  sh(tmp, "init", "-q", "--bare", "-b", "main", bare);
  sh(tmp, "clone", "-q", bare, dev);
  mkdirSync(path.join(dev, "src"), { recursive: true });
  writeFileSync(path.join(dev, "src/a.ts"), lines(20));
  sh(dev, "add", "-A");
  sh(dev, "commit", "-q", "-m", "init");
  sh(dev, "push", "-q", "origin", "main");
  // the PR below (lower) and this PR (upper) stacked on it
  sh(dev, "checkout", "-q", "-b", "lower");
  writeFileSync(path.join(dev, "src/a.ts"), lines(20).replace("const v5 = 5;", "const v5 = 50;"));
  sh(dev, "commit", "-qam", "lower 1");
  writeFileSync(path.join(dev, "src/a.ts"), lines(20).replace("const v5 = 5;", "const v5 = 500;"));
  sh(dev, "commit", "-qam", "lower 2 (review round)");
  sh(dev, "checkout", "-q", "-b", "upper");
  writeFileSync(path.join(dev, "src/up.ts"), lines(5));
  sh(dev, "add", "-A");
  sh(dev, "commit", "-qm", "upper");
  sh(dev, "push", "-q", "origin", "lower", "upper");
  const upper = sh(dev, "rev-parse", "HEAD");
  // the lower PR is squash-merged into main on GitHub (one new commit with the same content)
  const gh = path.join(tmp, "gh3-work");
  sh(tmp, "clone", "-q", "-b", "main", bare, gh);
  writeFileSync(path.join(gh, "src/a.ts"), lines(20).replace("const v5 = 5;", "const v5 = 500;"));
  sh(gh, "commit", "-qam", "Lower (#1)");
  sh(gh, "push", "-q", "origin", "main");
  sh(bare, "update-ref", "refs/pull/2/head", upper);
  const prFile = path.join(tmp, "pr3.json");
  writeFileSync(
    prFile,
    JSON.stringify({
      number: 2,
      title: "Upper",
      body: "",
      url: "https://github.com/o/r3/pull/2",
      baseRefName: "main",
      headRefName: "upper",
      headRefOid: upper,
      baseRefOid: sh(bare, "rev-parse", "main"),
      state: "OPEN",
      isDraft: false,
    }),
  );
  const fake = path.join(tmp, "fake-gh3.mjs");
  writeFileSync(
    fake,
    `#!/usr/bin/env node
import { readFileSync } from "node:fs";
const a = process.argv.slice(2);
if (a[0] === "pr" && a[1] === "view") process.stdout.write(readFileSync(${JSON.stringify(prFile)}, "utf8"));
else process.exit(1);
`,
    { mode: 0o755 },
  );
  process.env.PREVIEW_GH = fake;
  sh(bare, "config", "uploadpack.allowFilter", "true");
  sh(tmp, "clone", "-q", "--no-checkout", "--filter=blob:none", `file://${bare}`, clone);
  sh(clone, "remote", "set-url", "origin", "https://github.com/o/r3.git");
  sh(clone, "config", `url.file://${bare}.insteadOf`, "https://github.com/o/r3.git");

  let review = await R.createReview({ pr: "o/r3#2", repoPath: clone });
  // r1 carries the lower PR's original commits again: src/a.ts is in the change set
  assert.deepEqual(R.revisions(review.id)[0].files, 2);
  DB.exec("update reviews set dev_repo = ? where id = ?", dev, review.id);
  review = R.getReview(review.id);

  // the session merges main into the branch (not pushed)
  sh(dev, "fetch", "-q", "origin");
  sh(dev, "merge", "-q", "--no-edit", "-X", "theirs", "origin/main");
  const s = await R.syncGithub(review, "merge main");
  assert.equal(s.created, true);
  assert.equal(s.pr!.ahead, 1, "only the merge commit is not on GitHub");
  assert.equal(s.revision.files, 1, "the change set is the PR's own file");
  // the background check agrees
  await R.refreshFromGithub(R.getReview(review.id));
  assert.equal(R.prStatus(R.getReview(review.id))!.ahead, 1);
});
