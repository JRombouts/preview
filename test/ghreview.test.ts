// The reviewer's GitHub review (pending comments, one submission) and the comment sync it relies on: bots' inline
// comments, replies that came in before what they answer, comments on older commits. `gh` is a stand-in: nothing
// reaches GitHub.

import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

const tmp = mkdtempSync(path.join(os.tmpdir(), "preview-ghreview-test-"));
process.env.PREVIEW_DATA_DIR = path.join(tmp, "data");
process.env.PREVIEW_DB = path.join(tmp, "test.db");
process.env.PREVIEW_CLAUDE_PROJECTS = path.join(tmp, "claude-projects");

let R: typeof import("../server/reviews.ts");
let G: typeof import("../server/ghcomments.ts");
let GR: typeof import("../server/ghreview.ts");
let I: typeof import("../server/inbox.ts");
let DB: typeof import("../server/db.ts");
let H: typeof import("../server/handoff.ts");

before(async () => {
  R = await import("../server/reviews.ts");
  G = await import("../server/ghcomments.ts");
  GR = await import("../server/ghreview.ts");
  I = await import("../server/inbox.ts");
  DB = await import("../server/db.ts");
  H = await import("../server/handoff.ts");
});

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

const lines = (n: number) => Array.from({ length: n }, (_, i) => `const v${i + 1} = ${i + 1};`).join("\n") + "\n";
const user = (login: string, type = "User") => ({ login, type });
const T = (min: number) => new Date(Date.UTC(2026, 11, 1, 12, min)).toISOString();
type RC = import("../server/ghcomments.ts").GhReviewComment;
const rc = (o: Partial<RC> & { id: number; path: string }, head: string): RC =>
  ({
    in_reply_to_id: null,
    user: user("teammate"),
    body: "b",
    line: null,
    original_line: null,
    side: "RIGHT",
    commit_id: head,
    original_commit_id: head,
    subject_type: "line",
    html_url: `https://github.com/o/r/pull/1#discussion_r${o.id}`,
    created_at: T(o.id % 50),
    updated_at: T(o.id % 50),
    ...o,
  }) as RC;

function repo(name: string) {
  const dir = path.join(tmp, name);
  mkdirSync(path.join(dir, "src"), { recursive: true });
  sh(dir, "init", "-q", "-b", "main");
  writeFileSync(path.join(dir, "src/a.ts"), lines(20));
  sh(dir, "add", "-A");
  sh(dir, "commit", "-q", "-m", `init ${name}`);
  sh(dir, "checkout", "-q", "-b", "feature");
  return dir;
}

test("sync: a bot's inline comments come in, a reply imported before them joins their thread (first), comments on an older commit follow the code", async () => {
  const dir = repo("sync");
  const v1 = lines(20).replace("const v5 = 5;", "const v5 = 50;");
  writeFileSync(path.join(dir, "src/a.ts"), v1);
  sh(dir, "commit", "-qam", "first push");
  const c1 = sh(dir, "rev-parse", "HEAD").trim();
  // the second push: two lines on top (everything moves down 2), and line 5 rewritten
  writeFileSync(path.join(dir, "src/a.ts"), "// header\n// more\n" + v1.replace("const v5 = 50;", "const v5 = 500;"));
  sh(dir, "commit", "-qam", "second push");
  const c2 = sh(dir, "rev-parse", "HEAD").trim();
  let review = await R.createReview({ repoPath: dir, base: "main" });
  DB.exec("update reviews set source = 'github', gh_slug = 'o/r', pr_number = 3 where id = ?", review.id);
  review = R.getReview(review.id);

  const bot = user("chatgpt-codex-connector[bot]", "Bot");
  const root = rc({ id: 101, path: "src/a.ts", line: 12, user: bot, body: "P2: check the bound" }, c2);
  const reply = rc({ id: 102, path: "src/a.ts", line: 12, in_reply_to_id: 101, body: "interesting point" }, c2);
  // before: bots were skipped, so the colleague's reply came in on its own
  await G.importGithubComments(review, { reviewComments: [reply], issueComments: [], reviews: [], resolved: {} });
  const before = (await R.threadsFor(review, null)).filter((t) => t.path);
  assert.equal(before.length, 1);

  const outdatedSame = rc({ id: 103, path: "src/a.ts", line: null, original_line: 10, user: bot, body: "v10?", commit_id: c2, original_commit_id: c1 }, c1);
  const outdatedChanged = rc({ id: 104, path: "src/a.ts", line: null, original_line: 5, user: bot, body: "v5?", commit_id: c2, original_commit_id: c1 }, c1);
  const res = await G.importGithubComments(review, {
    reviewComments: [root, reply, outdatedSame, outdatedChanged],
    issueComments: [{ id: 105, user: bot, body: "<!-- codex receipt -->", html_url: "u", created_at: T(1), updated_at: T(1) }],
    reviews: [
      { id: 106, user: bot, body: "Codex Review: here are some suggestions", state: "COMMENTED", html_url: "u#pullrequestreview-106", submitted_at: T(1) },
    ],
    resolved: { 101: false },
  });
  assert.equal(res.added, 3, "the bot's three inline comments; its conversation comment and review summary stay out");
  const threads = (await R.threadsFor(review, null)).filter((t) => t.path);
  assert.equal(threads.length, 3);
  const joined = threads.find((t) => t.id === before[0].id)!;
  assert.deepEqual(
    joined.comments.map((c) => [c.author, c.body]),
    [
      ["github:chatgpt-codex-connector[bot]", "P2: check the bound"],
      ["github:teammate", "interesting point"],
    ],
    "the bot's comment is the thread's first",
  );
  // on c1's line 10, which is line 12 now: on the same code, not outdated
  const same = threads.find((t) => t.comments[0].body === "v10?")!;
  assert.deepEqual([same.anchor?.line, same.outdated], [12, false]);
  // on c1's line 5, rewritten since: outdated, showing the code it was about
  const changed = threads.find((t) => t.comments[0].body === "v5?")!;
  assert.equal(changed.outdated, true);
  assert.equal(changed.excerpt, "const v5 = 50;");

  // a bot's comment is context: no "answer on GitHub" for it; the colleague's reply still is one
  assert.equal(H.unansweredOnGithub(same, "me-login"), false);
  assert.notEqual(H.classifyThread(same, [], 0, "me-login").state, "github");
  assert.equal(H.classifyThread(joined, [], 0, "me-login").state, "github");

  // a reply on GitHub goes to the thread's first comment (GitHub takes no replies to replies)
  const log = path.join(tmp, "sync-gh.log");
  const fake = path.join(tmp, "sync-gh.mjs");
  writeFileSync(
    fake,
    `#!/usr/bin/env node
import { appendFileSync, readFileSync } from "node:fs";
appendFileSync(${JSON.stringify(log)}, JSON.stringify({ args: process.argv.slice(2), input: readFileSync(0, "utf8") }) + "\\n");
process.stdout.write(JSON.stringify({ id: 999, html_url: "https://github.com/o/r/pull/3#discussion_r999", updated_at: "2026-12-02T10:00:00Z" }));
`,
    { mode: 0o755 },
  );
  process.env.PREVIEW_GH = fake;
  await G.postGithubReply(review, joined.id, "Agreed.");
  assert.equal(JSON.parse(readFileSync(log, "utf8").trim()).args[3], "repos/o/r/pulls/3/comments/101/replies");
  delete process.env.PREVIEW_GH;
});

/** A stand-in for `gh` that keeps the pull request's comments in a state file, like GitHub would. */
function fakeGithub(name: string, head: string) {
  const state = path.join(tmp, `${name}-state.json`);
  const log = path.join(tmp, `${name}.log`);
  writeFileSync(state, JSON.stringify({ next: 5000, reviewComments: [], issueComments: [], reviews: [], fail: null }));
  const fake = path.join(tmp, `${name}.mjs`);
  writeFileSync(
    fake,
    `#!/usr/bin/env node
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
const args = process.argv.slice(2);
const input = readFileSync(0, "utf8");
appendFileSync(${JSON.stringify(log)}, JSON.stringify({ args, input }) + "\\n");
const S = JSON.parse(readFileSync(${JSON.stringify(state)}, "utf8"));
const save = () => writeFileSync(${JSON.stringify(state)}, JSON.stringify(S));
const out = (x) => process.stdout.write(JSON.stringify(x));
const at = "2026-12-04T10:00:00Z";
const me = { login: "me-login", type: "User" };
if (args[0] === "pr") out({ number: 9, title: "t", body: "", url: "https://github.com/o/r/pull/9", baseRefName: "main", headRefName: "feature", headRefOid: ${JSON.stringify(head)}, baseRefOid: "x", author: { login: "teammate" }, state: "OPEN", isDraft: false });
else if (args[0] === "api" && args[1] === "user") out("me-login");
else if (args[0] === "api" && args[1] === "graphql") out([{}]);
else if (args[0] === "api" && args[1] === "--paginate") {
  const p = args[3];
  out([p.includes("/issues/") ? S.issueComments : p.includes("/reviews") ? S.reviews : S.reviewComments]);
} else if (args[0] === "api" && args[1] === "-X" && args[2] === "POST") {
  const p = args[3];
  const b = JSON.parse(input);
  if (S.fail) {
    process.stdout.write(JSON.stringify({ message: "Unprocessable Entity", errors: [S.fail] }));
    process.stderr.write("gh: Unprocessable Entity (HTTP 422)");
    process.exit(1);
  }
  const id = S.next++;
  if (p.endsWith("/reviews")) {
    const state = { APPROVE: "APPROVED", REQUEST_CHANGES: "CHANGES_REQUESTED", COMMENT: "COMMENTED" }[b.event];
    const r = { id, user: me, body: b.body ?? "", state, html_url: "https://github.com/o/r/pull/9#pullrequestreview-" + id, submitted_at: at };
    S.reviews.push(r);
    for (const c of b.comments ?? []) {
      const cid = S.next++;
      S.reviewComments.push({ id: cid, pull_request_review_id: id, in_reply_to_id: null, user: me, body: c.body, path: c.path, line: c.line, original_line: c.line, start_line: c.start_line ?? null, side: c.side, commit_id: b.commit_id, original_commit_id: b.commit_id, subject_type: "line", html_url: "https://github.com/o/r/pull/9#discussion_r" + cid, created_at: at, updated_at: at });
    }
    out(r);
  } else if (p.endsWith("/replies")) {
    const to = Number(p.split("/").slice(-2)[0]);
    const parent = S.reviewComments.find((c) => c.id === to);
    const c = { ...parent, id, pull_request_review_id: id + 100000, in_reply_to_id: to, user: me, body: b.body, html_url: "https://github.com/o/r/pull/9#discussion_r" + id, created_at: at, updated_at: at };
    S.reviewComments.push(c);
    out(c);
  } else if (p.includes("/pulls/")) {
    const c = { id, pull_request_review_id: id + 100000, in_reply_to_id: null, user: me, body: b.body, path: b.path, line: null, original_line: null, side: "RIGHT", commit_id: b.commit_id, original_commit_id: b.commit_id, subject_type: b.subject_type, html_url: "https://github.com/o/r/pull/9#discussion_r" + id, created_at: at, updated_at: at };
    S.reviewComments.push(c);
    out(c);
  } else {
    const c = { id, user: me, body: b.body, html_url: "https://github.com/o/r/pull/9#issuecomment-" + id, created_at: at, updated_at: at };
    S.issueComments.push(c);
    out(c);
  }
  save();
} else {
  process.stderr.write("unexpected: " + args.join(" "));
  process.exit(1);
}
`,
    { mode: 0o755 },
  );
  const S = () => JSON.parse(readFileSync(state, "utf8"));
  return {
    fake,
    state: S,
    set: (patch: object) => writeFileSync(state, JSON.stringify({ ...S(), ...patch })),
    posts: () =>
      (readFileSync(log, { encoding: "utf8", flag: "a+" }).trim() || null)
        ?.split("\n")
        .map((l) => JSON.parse(l) as { args: string[]; input: string })
        .filter((c) => c.args.slice(0, 3).join(" ") === "api -X POST") ?? [],
  };
}

test("the GitHub review: comments wait as pending (not for the session, not for agents), then go out together; line comments in the review, the rest after it; nothing twice", async () => {
  const dir = repo("review");
  writeFileSync(path.join(dir, "src/a.ts"), lines(20).replace("const v5 = 5;", "const v5 = 50;"));
  writeFileSync(path.join(dir, "src/b.ts"), lines(8));
  sh(dir, "add", "-A");
  sh(dir, "commit", "-qm", "change");
  const head = sh(dir, "rev-parse", "HEAD").trim();
  let review = await R.createReview({ repoPath: dir, base: "main" });
  // a colleague's PR, reviewed from a checkout of it (no fetching in this test)
  DB.exec(
    "update reviews set gh_slug = 'o/r', pr_number = 9, prefs = ?, pr_status = ? where id = ?",
    JSON.stringify({ ghLogin: "me-login" }),
    JSON.stringify({ state: "OPEN", prHead: head, author: "teammate" }),
    review.id,
  );
  review = R.getReview(review.id);
  const gh = fakeGithub("review", head);
  process.env.PREVIEW_GH = gh.fake;
  assert.equal(GR.reviewMode(review), true, "a colleague's PR: comments go into the GitHub review");

  // a colleague's comment on GitHub, to reply to
  const theirs = rc({ id: 77, path: "src/b.ts", line: 3, body: "why 3?", html_url: "https://github.com/o/r/pull/9#discussion_r77" }, head);
  gh.set({ reviewComments: [theirs] });
  await G.importGithubComments(review, { reviewComments: [theirs], issueComments: [], reviews: [], resolved: {} });

  const app = (await import("../server/app.ts")).createApp();
  const call = (method: string, url: string, b?: object) =>
    app.request(url, {
      method,
      headers: { host: "localhost:4317", "content-type": "application/json", "x-review": "1" },
      body: b ? JSON.stringify(b) : undefined,
    });
  const json = async (r: Response) => {
    const t = await r.text();
    assert.ok(r.ok, `${r.status} ${t}`);
    return JSON.parse(t);
  };
  const thread = async (b: object) =>
    (await json(await call("POST", `/api/reviews/${review.id}/threads`, b))) as { thread: { id: number }; comment: { id: number } };
  const line5 = await thread({ path: "src/a.ts", side: "head", lineStart: 5, lineEnd: 5, body: "Why 50?", github_review: true });
  const line18 = await thread({ path: "src/a.ts", side: "head", lineStart: 18, lineEnd: 18, body: "Unrelated, but: rename?", github_review: true });
  const followUp = (await json(await call("POST", `/api/threads/${line5.thread.id}/comments`, { body: "Or 49?", github_review: true }))).comment as {
    id: number;
  };
  const general = await thread({ body: "Looks good overall.", github_review: true });
  const gThread = (await R.threadsFor(review, null)).find((t) => t.comments[0]?.body === "why 3?")!;
  const toTheirs = (await json(await call("POST", `/api/threads/${gThread.id}/comments`, { body: "It is the frame count.", github_review: true }))).comment as {
    id: number;
  };
  const note = await thread({ path: "src/b.ts", side: "head", lineStart: 1, lineEnd: 1, body: "note to self" });
  // an agent mention can't go to GitHub (it would ping an account of that name)
  assert.equal((await call("POST", `/api/reviews/${review.id}/threads`, { body: "@claude explain", github_review: true })).status, 400);
  assert.equal((await call("PUT", `/api/comments/${note.comment.id}/github-review`, { on: true })).status, 200);
  assert.equal((await call("PUT", `/api/comments/${note.comment.id}/github-review`, { on: false })).status, 200, "and back out: it stays here");

  // pending: not for the session (only the note is)
  const inbox = (await I.inbox(dir, null)).reviews[0]?.threads.map((t) => t.comment) ?? [];
  assert.deepEqual(inbox, ["note to self"]);
  // and edited while pending
  assert.equal((await call("PATCH", `/api/comments/${general.comment.id}`, { body: "Looks good overall!" })).status, 200);
  assert.equal((await call("PATCH", `/api/comments/${note.comment.id}`, { body: "x" })).status, 409, "only pending comments are edited");

  const plan = (await json(await call("GET", `/api/reviews/${review.id}/github-review`))) as import("../server/ghreview.ts").Plan;
  assert.equal(plan.mode, true);
  assert.equal(plan.own, false);
  const kinds = Object.fromEntries(plan.items.map((i) => [i.comment_id, i]));
  assert.deepEqual([kinds[line5.comment.id].kind, kinds[line5.comment.id].line, kinds[line5.comment.id].side], ["line", 5, "RIGHT"]);
  assert.equal(kinds[line18.comment.id].kind, "file", "line 18 is not in GitHub's diff (line 5 ± 3)");
  assert.equal(kinds[line18.comment.id].text, "Line 18:\n```\nconst v18 = 18;\n```\n\nUnrelated, but: rename?");
  assert.match(kinds[line18.comment.id].note!, /not part of GitHub's diff/);
  assert.deepEqual([kinds[followUp.id].kind, kinds[followUp.id].text], ["reply", "Or 49?"]);
  assert.deepEqual([kinds[general.comment.id].kind, kinds[general.comment.id].text], ["conversation", "Looks good overall!"]);
  assert.equal(kinds[toTheirs.id].kind, "reply");
  assert.equal(plan.items.length, 5);
  assert.equal(gh.posts().length, 0, "nothing posted while pending");

  // what was seen must be what goes out: the same comments, texts and places, on the same PR head
  const submit = (b: object) =>
    call("POST", `/api/reviews/${review.id}/github-review`, { event: "APPROVE", body: "Ship it.", prHead: plan.prHead, expected: plan.items, ...b });
  assert.equal((await submit({ expected: plan.items.slice(1) })).status, 409, "a comment added since");
  assert.equal(
    (await submit({ expected: plan.items.map((i) => (i.comment_id === general.comment.id ? { ...i, text: "Looks good overall." } : i)) })).status,
    409,
    "edited since",
  );
  assert.equal((await submit({ prHead: "0".repeat(40) })).status, 409, "new commits on the PR since");
  assert.equal(gh.posts().length, 0);
  // GitHub refuses the review: nothing changes here
  gh.set({ fail: "Line could not be resolved" });
  const refused = await submit({});
  assert.equal(refused.status, 502);
  assert.match(await refused.text(), /nothing was posted.*Line could not be resolved/);
  assert.equal(DB.q("select * from github_pending where state = 'pending'").length, 5);
  gh.set({ fail: null });

  const res = (await json(await submit({}))) as import("../server/ghreview.ts").SubmitResult;
  assert.deepEqual(res.failed, []);
  assert.equal(res.posted, 5);
  assert.equal(res.state, "APPROVED");
  const posts = gh.posts().slice(1); // after the refused one
  assert.equal(posts[0].args[3], "repos/o/r/pulls/9/reviews");
  assert.deepEqual(JSON.parse(posts[0].input), {
    commit_id: head,
    event: "APPROVE",
    body: "Ship it.",
    comments: [{ path: "src/a.ts", body: "Why 50?", line: 5, side: "RIGHT" }],
  });
  const rest = posts.slice(1).map((p) => [p.args[3], JSON.parse(p.input)]);
  const lineCommentId = gh.state().reviewComments.find((c: { body: string }) => c.body === "Why 50?").id;
  assert.deepEqual(rest, [
    [
      "repos/o/r/pulls/9/comments",
      { body: "Line 18:\n```\nconst v18 = 18;\n```\n\nUnrelated, but: rename?", commit_id: head, path: "src/a.ts", subject_type: "file" },
    ],
    [`repos/o/r/pulls/9/comments/${lineCommentId}/replies`, { body: "Or 49?" }],
    ["repos/o/r/issues/9/comments", { body: "Looks good overall!" }],
    ["repos/o/r/pulls/9/comments/77/replies", { body: "It is the frame count." }],
  ]);

  // here: each comment is the one on GitHub now, the summary is the reviewer's, nothing is pending
  assert.equal(DB.q("select * from github_pending").length, 0);
  let threads = await R.threadsFor(review, null);
  const mine = threads.flatMap((t) => t.comments).filter((c) => c.author === "me");
  assert.ok(mine.filter((c) => c.body !== "note to self").every((c) => c.url?.startsWith("https://github.com/o/r/pull/9#")));
  assert.ok(mine.find((c) => c.body === "Why 50?")!.url!.endsWith(`#discussion_r${lineCommentId}`), "matched to its comment on GitHub");
  const summary = threads.find((t) => t.comments[0]?.body === "**Approved.** Ship it.")!;
  assert.equal(summary.comments[0].author, "me");
  // the next sync finds them all on GitHub: nothing new
  const before = threads.reduce((n, t) => n + t.comments.length, 0);
  const s = gh.state();
  await G.importGithubComments(review, { reviewComments: s.reviewComments, issueComments: s.issueComments, reviews: s.reviews, resolved: {} });
  threads = await R.threadsFor(review, null);
  assert.equal(
    threads.reduce((n, t) => n + t.comments.length, 0),
    before,
    "nothing imported twice",
  );
  assert.equal(DB.q("select * from github_pending").length, 0);

  // a comment that went out with a review is found on GitHub even when GitHub stores its text differently (line endings)
  const odd = await thread({ path: "src/b.ts", side: "head", lineStart: 6, lineEnd: 6, body: "Two\nlines" });
  DB.exec(
    "insert into github_pending (comment_id, review_id, state, text, gh_review, created_at) values (?, ?, 'posted', ?, 4242, 0)",
    odd.comment.id,
    review.id,
    "Two\nlines",
  );
  const back = rc(
    {
      id: 4243,
      path: "src/b.ts",
      line: 6,
      user: user("me-login"),
      body: "Two\r\nlines\n",
      pull_request_review_id: 4242,
      html_url: "https://github.com/o/r/pull/9#discussion_r4243",
    },
    head,
  );
  await G.importGithubComments(review, { reviewComments: [back], issueComments: [], reviews: [], resolved: {} });
  assert.equal(DB.q("select * from github_pending").length, 0);
  assert.equal((await R.threadsFor(review, null)).find((t) => t.id === odd.thread.id)!.comments[0].url, back.html_url);
  assert.ok(!(await R.threadsFor(review, null)).some((t) => t.comments.some((c) => c.author === "github:me-login")), "not imported a second time");

  // nothing pending and no summary: nothing to submit
  assert.equal((await submit({ event: "COMMENT", body: "", expected: [] })).status, 400);
  delete process.env.PREVIEW_GH;
});

test("the GitHub review: a comment on a file outside the pull request (opened to read) goes on the conversation, naming the file and quoting the code", async () => {
  const dir = path.join(tmp, "outside");
  mkdirSync(path.join(dir, "src"), { recursive: true });
  sh(dir, "init", "-q", "-b", "main");
  writeFileSync(path.join(dir, "src/a.ts"), lines(6));
  writeFileSync(path.join(dir, "src/c.ts"), lines(4));
  sh(dir, "add", "-A");
  sh(dir, "commit", "-q", "-m", "init outside");
  sh(dir, "checkout", "-q", "-b", "feature");
  writeFileSync(path.join(dir, "src/a.ts"), lines(6).replace("const v2 = 2;", "const v2 = 20;"));
  sh(dir, "commit", "-qam", "change");
  const head = sh(dir, "rev-parse", "HEAD").trim();
  let review = await R.createReview({ repoPath: dir, base: "main" });
  DB.exec(
    "update reviews set gh_slug = 'o/r', pr_number = 10, prefs = ?, pr_status = ? where id = ?",
    JSON.stringify({ ghLogin: "me-login" }),
    JSON.stringify({ state: "OPEN", prHead: head, author: "teammate" }),
    review.id,
  );
  review = R.getReview(review.id);
  process.env.PREVIEW_GH = fakeGithub("outside", head).fake;
  const app = (await import("../server/app.ts")).createApp();
  const call = (method: string, url: string, b?: object) =>
    app.request(url, {
      method,
      headers: { host: "localhost:4317", "content-type": "application/json", "x-review": "1" },
      body: b ? JSON.stringify(b) : undefined,
    });
  const made = await call("POST", `/api/reviews/${review.id}/threads`, {
    path: "src/c.ts",
    side: "head",
    lineStart: 2,
    lineEnd: 3,
    body: "Same here?",
    github_review: true,
  });
  assert.equal(made.status, 200, await made.clone().text());
  const plan = (await (await call("GET", `/api/reviews/${review.id}/github-review`)).json()) as import("../server/ghreview.ts").Plan;
  assert.equal(plan.items.length, 1);
  const [item] = plan.items;
  assert.equal(item.kind, "conversation");
  assert.match(item.text, /^`src\/c\.ts:2-3`\n[\s\S]*const v2 = 2;\nconst v3 = 3;[\s\S]*\n\nSame here\?$/);
  assert.match(item.note ?? "", /src\/c\.ts is not part of the pull request on GitHub/);
});

test("review mode: on for a colleague's open PR, off for your own (or not known yet); the reviewer's choice wins", () => {
  const m = (o: Partial<Parameters<typeof H.githubReviewMode>[0]>) => H.githubReviewMode({ hasPr: true, ...o });
  assert.equal(m({ prAuthor: "teammate", ghLogin: "Me" }), true);
  assert.equal(m({ prAuthor: "me", ghLogin: "Me" }), false);
  assert.equal(m({ prAuthor: "teammate", ghLogin: "Me", prState: "MERGED" }), false, "a merged PR has no review to write");
  assert.equal(m({}), false, "not known whose it is (no sync yet): comments are not held back from the session");
  assert.equal(m({ prState: "MERGED", pref: true }), true);
  assert.equal(m({ prAuthor: "teammate", ghLogin: "me", pref: false }), false);
  assert.equal(m({ hasPr: false, pref: true }), false);
});

test("an agent's draft for GitHub: the text after its marker; without one, what follows its divider line", () => {
  const reply = "Here it is.\n\n<!-- github-draft -->\n@teammate, one question:\n\n```mermaid\ngraph TD; A-->B\n```\n";
  assert.deepEqual(H.githubDraftOf(reply), { before: "Here it is.", draft: "@teammate, one question:\n\n```mermaid\ngraph TD; A-->B\n```", after: "" });
  assert.deepEqual(H.githubDraftOf("x\n<!-- /github-draft -->\n<!--GitHub draft-->\nbody\n<!-- /github-draft -->\nP.S."), {
    before: "x\n<!-- /github-draft -->",
    draft: "body",
    after: "P.S.",
  });
  assert.equal(H.githubDraftOf("no draft here"), null);
  assert.equal(H.githubDraftOf("<!-- github-draft -->\n\n"), null, "an empty draft is none");
  const copyBelow = "I couldn't post it. Copy everything below the line.\n\n---\n\nteammate, here are the diagrams:\n\n```\n---\n```\n";
  assert.equal(H.githubTextGuess(copyBelow), "teammate, here are the diagrams:\n\n```\n---\n```");
  assert.equal(H.githubTextGuess("```\nx\n\n---\ny\n```"), "```\nx\n\n---\ny\n```", "a rule inside a code block is code");
  assert.equal(H.githubTextGuess("Just an answer."), "Just an answer.");
});

test("agents on a PR are told to write a draft for the reviewer's GitHub review, never to post, with the PR author's login", async () => {
  const dir = repo("prompt");
  writeFileSync(path.join(dir, "src/a.ts"), lines(20).replace("const v5 = 5;", "const v5 = 50;"));
  sh(dir, "commit", "-qam", "change");
  let review = await R.createReview({ repoPath: dir, base: "main" });
  const J = await import("../server/jobs.ts");
  const t = await R.createThread(review, null, {});
  R.addComment(t.id, "me", "@claude write a comment for the author about this");
  const agent = { id: "claude", type: "claude" } as never;
  let p = (await J.buildPrompt(review, 1, t, agent, "read" as never, { followUp: false })).prompt;
  assert.doesNotMatch(p, /github-draft/, "no PR: nothing to post to");
  DB.exec(
    "update reviews set gh_slug = 'o/r', pr_number = 9, prefs = ?, pr_status = ? where id = ?",
    JSON.stringify({ ghLogin: "me-login" }),
    JSON.stringify({ state: "OPEN", prHead: "x", author: "teammate" }),
    review.id,
  );
  review = R.getReview(review.id);
  p = (await J.buildPrompt(review, 1, t, agent, "read" as never, { followUp: false })).prompt;
  assert.match(p, /never post on GitHub yourself/);
  assert.match(p, /<!-- github-draft -->/);
  assert.match(p, /the pull request is by @teammate; the reviewer is @me-login/);
  p = (await J.buildPrompt(review, 1, t, agent, "read" as never, { followUp: true })).prompt;
  assert.match(p, /<!-- github-draft -->/, "follow-ups too");
});

test("@mention suggestions: the PR's author, then its commenters, then GitHub's mentionable users; no bots, not the reviewer", async () => {
  const dir = repo("mentions");
  writeFileSync(path.join(dir, "src/a.ts"), lines(20).replace("const v5 = 5;", "const v5 = 50;"));
  sh(dir, "commit", "-qam", "change");
  let review = await R.createReview({ repoPath: dir, base: "main" });
  DB.exec(
    "update reviews set gh_slug = 'o/mentions', pr_number = 4, prefs = ?, pr_status = ? where id = ?",
    JSON.stringify({ ghLogin: "me-login" }),
    JSON.stringify({ state: "OPEN", prHead: "x", author: "teammate" }),
    review.id,
  );
  review = R.getReview(review.id);
  const t = await R.createThread(review, null, {});
  for (const a of ["github:carol", "github:ci[bot]", "github:me-login"]) R.addComment(t.id, a, "hi");
  const U = await import("../server/ghusers.ts");
  const names = (us: { login: string; why: string | null }[]) => us.map((u) => `${u.login}${u.why ? ` (${u.why})` : ""}`);

  // gh unavailable: the people on the PR still come up
  process.env.PREVIEW_GH = "/bin/false";
  assert.deepEqual(names(await U.githubUsers(review, "")), ["teammate (author)", "carol (commented)"]);

  const log = path.join(tmp, "mentions-gh.log");
  const fake = path.join(tmp, "mentions-gh.mjs");
  writeFileSync(
    fake,
    `#!/usr/bin/env node
import { appendFileSync } from "node:fs";
const args = process.argv.slice(2);
appendFileSync(${JSON.stringify(log)}, JSON.stringify(args) + "\\n");
const q = (args.find((a) => a.startsWith("q=")) ?? "q=").slice(2);
const all = [{ login: "teammate", name: "Tea Mate" }, { login: "tedd", name: "Ted Dee" }, { login: "me-login", name: "Me" }, { login: "dependabot[bot]", name: null }, { login: "zed", name: "Teo Zed" }];
const nodes = all.filter((u) => u.login.startsWith(q) || (u.name ?? "").toLowerCase().split(" ").some((w) => w.startsWith(q)));
process.stdout.write(JSON.stringify({ data: { repository: { mentionableUsers: { nodes } } } }));
`,
    { mode: 0o755 },
  );
  process.env.PREVIEW_GH = fake;
  assert.deepEqual(names(await U.githubUsers(review, "te")), ["teammate (author)", "tedd", "zed"], "by login or by a word of the name");
  assert.equal((await U.githubUsers(review, "te"))[0].name, "Tea Mate", "GitHub's name for someone on the PR");
  assert.deepEqual(names(await U.githubUsers(review, "c")), ["carol (commented)"]);
  const calls = readFileSync(log, "utf8").trim().split("\n").length;
  await U.githubUsers(review, "te");
  assert.equal(readFileSync(log, "utf8").trim().split("\n").length, calls, "asked GitHub once per prefix (cached)");

  const app = (await import("../server/app.ts")).createApp();
  const res = await app.request(`/api/reviews/${review.id}/github-users?q=%40ted`, { headers: { host: "localhost:4317" } });
  assert.deepEqual(names(((await res.json()) as { users: { login: string; why: string | null }[] }).users), ["tedd"]);
  delete process.env.PREVIEW_GH;
});
