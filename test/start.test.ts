// A session starts a review of its work (MCP start_review → POST /api/reviews/start): one review per branch, the
// checkout it names (a worktree, not where the session was launched), and the reviewer's comments reach the session.

import { test, after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";

const tmp = mkdtempSync(path.join(os.tmpdir(), "preview-start-test-"));
process.env.PREVIEW_DATA_DIR = path.join(tmp, "data");
process.env.PREVIEW_DB = path.join(tmp, "test.db");
process.env.PREVIEW_CLAUDE_PROJECTS = path.join(tmp, "claude-projects");
process.env.PREVIEW_GH = "/bin/false"; // never GitHub
delete process.env.PREVIEW_PUBLIC_URL;
delete process.env.REVIEW_PUBLIC_URL;

after(async () => {
  (await import("../server/git.ts")).closeAllGit();
});

function sh(cwd: string, ...args: string[]) {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" },
  });
}

function commit(dir: string, file: string, text: string, msg: string) {
  mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
  writeFileSync(path.join(dir, file), text);
  sh(dir, "add", "-A");
  sh(dir, "commit", "-qm", msg);
}

/** A repository on main, with a worktree on a new branch under .claude/worktrees (where Claude Code puts them). */
function setup(name: string, branch: string) {
  const repo = path.join(tmp, name);
  mkdirSync(repo, { recursive: true });
  sh(repo, "init", "-q", "-b", "main");
  writeFileSync(path.join(repo, ".gitignore"), ".claude/\n");
  commit(repo, "src/a.ts", "export const a = 1;\n", `init ${name}`); // each test's repository is a different one
  const wt = path.join(repo, ".claude", "worktrees", branch);
  sh(repo, "worktree", "add", "-q", "-b", branch, wt);
  return { repo, wt };
}

test("start_review: one review per branch, in the worktree the session names", async () => {
  const R = await import("../server/reviews.ts");
  const { repo, wt } = setup("one", "feat");
  commit(wt, "src/a.ts", "export const a = 2;\n", "change a");
  const session = randomUUID();

  const first = await R.startReview({ path: wt, title: "Change a", description: "## Plan\nSet a to 2.", session });
  assert.equal(first.created, true);
  assert.equal(first.branch, "feat");
  assert.equal(first.review.workdir, wt);
  assert.equal(first.review.head_branch, "feat");
  assert.equal(first.review.base_ref, "main");
  assert.equal(first.review.description, "## Plan\nSet a to 2.");
  assert.equal(first.revision.files, 1);

  // nothing new: same review, no new revision
  const again = await R.startReview({ path: wt, session });
  assert.equal(again.review.id, first.review.id);
  assert.equal(again.created, false);
  assert.equal(again.revisionCreated, false);
  assert.equal(again.review.description, "## Plan\nSet a to 2.", "kept when not passed again");

  // a new commit, from a subdirectory of the worktree: a new revision of the same review
  commit(wt, "src/b.ts", "export const b = 1;\n", "add b");
  const third = await R.startReview({ path: path.join(wt, "src"), description: "## Plan\nSet a to 2, add b.", cause: "@session: add b", session });
  assert.equal(third.review.id, first.review.id);
  assert.equal(third.revisionCreated, true);
  assert.equal(third.revision.seq, 2);
  assert.equal(third.revision.files, 2);
  assert.equal(third.review.description, "## Plan\nSet a to 2, add b.");

  // the main checkout is a different checkout (and branch): its own review
  commit(repo, "src/c.ts", "export const c = 1;\n", "c on main");
  const other = await R.startReview({ path: repo, session });
  assert.notEqual(other.review.id, first.review.id);
});

test("start_review: the reviewer's comments reach the session that started it, wherever it was launched", async () => {
  const R = await import("../server/reviews.ts");
  const I = await import("../server/inbox.ts");
  const { repo, wt } = setup("hook", "fix");
  commit(wt, "src/a.ts", "export const a = 3;\n", "fix a");
  const session = randomUUID();
  const { review } = await R.startReview({ path: wt, title: "Fix a", session });

  // the session was launched in the main checkout (on main): only the link connects it to the worktree's review
  assert.deepEqual(
    (await I.reviewsFor(repo, session)).map((r) => r.id),
    [review.id],
  );
  assert.deepEqual(
    (await I.reviewsFor(repo, randomUUID())).map((r) => r.id),
    [],
    "another session in the same directory: not this review",
  );

  const t = await R.createThread(review, null, { path: "src/a.ts", side: "head", lineStart: 1, lineEnd: 1 });
  R.addComment(t.id, "me", "Why 3?");
  const box = await I.inbox(repo, session);
  assert.equal(box.reviews.length, 1);
  assert.equal(box.reviews[0].id, review.id);
  assert.match(box.text, /Why 3\?|1 (comment|thread)/);
});

test("start_review: concurrent calls start one review; a new branch in the same checkout starts another", async () => {
  const R = await import("../server/reviews.ts");
  const { wt } = setup("race", "one");
  commit(wt, "src/a.ts", "export const a = 4;\n", "a = 4");
  const [x, y] = await Promise.all([R.startReview({ path: wt }), R.startReview({ path: wt })]);
  assert.equal(x.review.id, y.review.id);
  assert.equal([x.created, y.created].filter(Boolean).length, 1);

  // the worktree moves on to a stacked branch: a review of its own, against the branch below
  sh(wt, "checkout", "-q", "-b", "two");
  commit(wt, "src/d.ts", "export const d = 1;\n", "d");
  const stacked = await R.startReview({ path: wt, base: "one" });
  assert.notEqual(stacked.review.id, x.review.id);
  assert.equal(stacked.created, true);
  assert.equal(stacked.review.base_ref, "one");
  assert.equal(stacked.revision.files, 1, "only the stacked branch's own change");
});

test("POST /api/reviews/start: the link, and errors", async () => {
  const { createApp } = await import("../server/app.ts");
  const app = createApp();
  const post = (body: object) =>
    app.request("/api/reviews/start", {
      method: "POST",
      headers: { host: "localhost:4317", "x-review": "1", "content-type": "application/json" },
      body: JSON.stringify(body),
    });
  const { wt } = setup("http", "web");
  commit(wt, "src/a.ts", "export const a = 5;\n", "a = 5");
  const res = await post({ path: wt, title: "Five", session: "not-a-session-id" });
  assert.equal(res.status, 200);
  const j = await res.json();
  assert.equal(j.created, true);
  assert.equal(j.title, "Five");
  assert.equal(j.branch, "web");
  assert.equal(j.base, "main");
  assert.equal(j.files, 1);
  assert.match(j.url, new RegExp(`^http://localhost:\\d+/#/r/${j.id}$`));

  process.env.PREVIEW_PUBLIC_URL = "https://box.example.ts.net/";
  const j2 = await (await post({ path: wt })).json();
  assert.equal(j2.id, j.id);
  assert.equal(j2.url, `https://box.example.ts.net/#/r/${j.id}`);
  delete process.env.PREVIEW_PUBLIC_URL;

  assert.equal((await post({ path: "relative/dir" })).status, 400);
  assert.equal((await post({ path: path.join(tmp, "nope") })).status, 400);
});

test("the pull request's description: the session writes it, the reviewer's edit is never silently replaced, read back verbatim", async () => {
  const R = await import("../server/reviews.ts");
  const { createApp } = await import("../server/app.ts");
  const app = createApp();
  const req = (method: string, p: string, body?: object) =>
    app.request(p, {
      method,
      headers: { host: "localhost:4317", "x-review": "1", "content-type": "application/json" },
      body: body ? JSON.stringify(body) : undefined,
    });
  const { wt } = setup("desc", "world");
  commit(wt, "src/a.ts", "export const a = 6;\n", "a = 6");

  const body =
    "An upload keeps the world frame.\nThe origin stays on the ball spot.\n\n- `fit_rig` fits the rig\n\n🤖 Generated with [Claude Code](https://claude.com/claude-code)";
  const s1 = await R.startReview({ path: wt, title: "Upload: keep the world", description: body + "\r\n\n", author: "session" });
  assert.equal(s1.descriptionIgnored, null);
  let r = R.getReview(s1.review.id);
  assert.deepEqual([r.title, r.description, r.description_by], ["Upload: keep the world", body, "session"], "stored as written (trailing whitespace aside)");
  const got = await (await req("GET", `/api/reviews/${r.id}`)).json();
  assert.equal(got.review.description, body, "read back verbatim");

  // the session revises it: fine, it wrote the current one
  r = R.setPrDescription(r, { body: body + "\nA world id per calibration follows.", author: "session" });
  assert.match(r.description!, /follows\.$/);

  // the reviewer edits it in preview
  let res = await req("PUT", `/api/reviews/${r.id}/description`, { title: "Upload: keep the booth's world", body: "Reviewer's version." });
  assert.equal(res.status, 200);
  r = R.getReview(r.id);
  assert.deepEqual([r.title, r.description, r.description_by], ["Upload: keep the booth's world", "Reviewer's version.", "me"]);

  // a later start_review with the session's old text does not replace it, and says why
  const s2 = await R.startReview({ path: wt, title: "Upload: keep the world", description: body, author: "session" });
  assert.match(s2.descriptionIgnored ?? "", /reviewer edited/);
  assert.equal(R.getReview(r.id).description, "Reviewer's version.");
  // neither does set_pr_description, unless the session says it built on the reviewer's version
  res = await req("PUT", `/api/reviews/${r.id}/description`, { body: "Session's version.", author: "session" });
  assert.equal(res.status, 409);
  assert.equal(R.getReview(r.id).description, "Reviewer's version.");
  res = await req("PUT", `/api/reviews/${r.id}/description`, { body: "Reviewer's version, tidied.", author: "session", force: true });
  assert.equal(res.status, 200);
  assert.deepEqual([R.getReview(r.id).description, R.getReview(r.id).description_by], ["Reviewer's version, tidied.", "session"]);

  // GitHub's limits are checked, not cut
  assert.equal((await req("PUT", `/api/reviews/${r.id}/description`, { title: "two\nlines" })).status, 400);
  assert.equal((await req("PUT", `/api/reviews/${r.id}/description`, { title: "x".repeat(257) })).status, 400);
  assert.equal((await req("PUT", `/api/reviews/${r.id}/description`, { body: "x".repeat(65537) })).status, 400);
  assert.equal(R.getReview(r.id).description, "Reviewer's version, tidied.");
  // and a start_review that would fail on them starts no review
  const { wt: wt2 } = setup("desc2", "long");
  commit(wt2, "src/a.ts", "export const a = 7;\n", "a = 7");
  const before = R.listReviews().length;
  assert.equal((await req("POST", "/api/reviews/start", { path: wt2, title: "y".repeat(300) })).status, 400);
  assert.equal(R.listReviews().length, before);
});

test("the pull request's description: generated titles, unchanged saves, authors, and what GitHub got", async () => {
  const R = await import("../server/reviews.ts");
  const DB = await import("../server/db.ts");
  const I = await import("../server/inbox.ts");
  const { createApp } = await import("../server/app.ts");
  const app = createApp();
  const put = (id: number, body: object) =>
    app.request(`/api/reviews/${id}/description`, {
      method: "PUT",
      headers: { host: "localhost:4317", "x-review": "1", "content-type": "application/json" },
      body: JSON.stringify(body),
    });
  const { repo, wt } = setup("more", "gen");
  commit(wt, "src/a.ts", "export const a = 8;\n", "a = 8");
  const session = randomUUID();

  // no title passed: the review's generated name is not a pull request title
  let r = (await R.startReview({ path: wt, description: "Body only.", session })).review;
  assert.equal(r.title_by, null);
  assert.match(r.title, /vs main$/);
  r = R.setPrDescription(r, { title: "Eight", author: "session" });
  assert.deepEqual([r.title, r.title_by], ["Eight", "session"]);

  // saving unchanged text in preview is not an edit: the session can still revise it
  assert.equal((await put(r.id, { body: "Body only.", title: "Eight" })).status, 200);
  assert.equal(R.getReview(r.id).description_by, "session");
  assert.equal((await put(r.id, { body: "Body, revised.", author: "session" })).status, 200);

  // an author that isn't a name is refused, not taken for the reviewer
  assert.equal((await put(r.id, { body: "x", author: "not a name!" })).status, 400);
  assert.equal(R.getReview(r.id).description, "Body, revised.");

  // a session linked to two reviews finds both (the MCP description tools then ask which)
  commit(repo, "src/m.ts", "export const m = 1;\n", "m");
  const r2 = (await R.startReview({ path: repo, session })).review;
  assert.deepEqual((await I.reviewsFor(path.join(tmp), session)).map((x) => x.id).sort(), [r.id, r2.id].sort());

  // the pull request opens: posted as drafted leaves no flag; posted otherwise keeps the draft to compare
  const link = (n: number) =>
    DB.exec("update reviews set gh_slug = 'o/more', pr_number = ?, pr_url = ? where id = ?", n, `https://github.com/o/more/pull/${n}`, r.id);
  const info = (title: string, body: string) => ({ number: 9, title, body, url: "u", baseRefName: "main", headRefName: "gen", headRefOid: "", baseRefOid: "" });
  link(9);
  R.mirrorPrDescription(R.getReview(r.id), info("Eight", "Body, revised.\r\n"));
  let m = R.getReview(r.id);
  assert.deepEqual([m.title, m.description, m.description_by, m.description_draft], ["#9 Eight", "Body, revised.\r\n", "github", null]);
  // later edits on GitHub are mirrored; there was no draft difference to keep
  R.mirrorPrDescription(m, info("Eight!", "Edited on GitHub."));
  m = R.getReview(r.id);
  assert.deepEqual([m.title, m.description, m.description_draft], ["#9 Eight!", "Edited on GitHub.", null]);

  const { wt: wt3 } = setup("more2", "other");
  commit(wt3, "src/a.ts", "export const a = 9;\n", "a = 9");
  const r3 = (await R.startReview({ path: wt3, title: "Nine", description: "Draft body." })).review;
  DB.exec("update reviews set gh_slug = 'o/more2', pr_number = 3, pr_url = 'u' where id = ?", r3.id);
  R.mirrorPrDescription(R.getReview(r3.id), info("Nine", ""));
  const m3 = R.getReview(r3.id);
  assert.equal(m3.description, null);
  assert.deepEqual(JSON.parse(m3.description_draft!), { title: "Nine", body: "Draft body." });
});
