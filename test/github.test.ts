// Mirroring a pull request's GitHub comments into a review (fixture JSON, no network).

import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

const tmp = mkdtempSync(path.join(os.tmpdir(), "review-gh-test-"));
process.env.PREVIEW_DATA_DIR = path.join(tmp, "data");
process.env.PREVIEW_DB = path.join(tmp, "test.db");
process.env.PREVIEW_CLAUDE_PROJECTS = path.join(tmp, "claude-projects");

let R: typeof import("../server/reviews.ts");
let G: typeof import("../server/ghcomments.ts");
let I: typeof import("../server/inbox.ts");
let DB: typeof import("../server/db.ts");
let A: typeof import("../server/agents.ts");
let H: typeof import("../server/handoff.ts");

before(async () => {
  R = await import("../server/reviews.ts");
  G = await import("../server/ghcomments.ts");
  I = await import("../server/inbox.ts");
  DB = await import("../server/db.ts");
  A = await import("../server/agents.ts");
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
const T = (min: number) => new Date(Date.UTC(2026, 10, 26, 12, min)).toISOString();

function rc(o: Partial<import("../server/ghcomments.ts").GhReviewComment> & { id: number; path: string }, head: string) {
  return {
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
  } as import("../server/ghcomments.ts").GhReviewComment;
}

test("GitHub comments: threads on their lines, replies joined, bots' inline comments in and the rest of theirs skipped, idempotent, edits and resolved state follow GitHub; nothing reaches the session or starts an agent", async () => {
  const dir = path.join(tmp, "repo");
  mkdirSync(path.join(dir, "src"), { recursive: true });
  sh(dir, "init", "-q", "-b", "main");
  writeFileSync(path.join(dir, "src/a.ts"), lines(20));
  sh(dir, "add", "-A");
  sh(dir, "commit", "-q", "-m", "init");
  sh(dir, "checkout", "-q", "-b", "feature");
  writeFileSync(path.join(dir, "src/a.ts"), lines(20).replace("const v5 = 5;", "const v5 = 50;"));
  writeFileSync(path.join(dir, "src/b.ts"), lines(8));
  sh(dir, "add", "-A");
  sh(dir, "commit", "-q", "-m", "change");
  const head = sh(dir, "rev-parse", "HEAD").trim();
  const review = await R.createReview({ repoPath: dir, base: "main" });

  const data: import("../server/ghcomments.ts").GhComments = {
    reviewComments: [
      rc({ id: 11, path: "src/a.ts", line: 5, body: "why 50? @claude should not run" }, head),
      rc({ id: 12, path: "src/a.ts", line: 5, in_reply_to_id: 11, body: "same in b.ts" }, head),
      rc({ id: 13, path: "src/b.ts", line: 4, start_line: 2, body: "range" }, head),
      rc({ id: 14, path: "src/elsewhere.ts", line: 7, body: "not in this change" }, head),
      rc({ id: 15, path: "src/b.ts", line: null, original_line: 3, original_commit_id: "f".repeat(40), body: "outdated" }, head),
      rc({ id: 16, path: "src/b.ts", subject_type: "file", body: "whole file" }, head),
      rc({ id: 17, path: "src/a.ts", line: 6, user: user("ci[bot]", "Bot"), body: "lint" }, head),
    ],
    issueComments: [
      { id: 21, user: user("github-actions[bot]", "Bot"), body: "coverage 49%", html_url: "u", created_at: T(30), updated_at: T(30) },
      { id: 22, user: user("JRombouts"), body: "@teammate main changes: …", html_url: "u", created_at: T(31), updated_at: T(31) },
    ],
    reviews: [
      { id: 31, user: user("teammate"), body: "Review done", state: "COMMENTED", html_url: "u", submitted_at: T(40) },
      { id: 32, user: user("teammate"), body: "", state: "COMMENTED", html_url: "u", submitted_at: T(41) },
      { id: 33, user: user("teammate"), body: "", state: "APPROVED", html_url: "u", submitted_at: T(42) },
      { id: 34, user: user("JRombouts"), body: "draft", state: "PENDING", html_url: "u", submitted_at: null },
    ],
    resolved: { 13: true },
  };

  const first = await G.importGithubComments(review, data);
  assert.deepEqual(first, { added: 10, updated: 0 });
  const threads = await R.threadsFor(review, null);
  const byBody = (s: string) => threads.find((t) => t.comments.some((c) => c.body.includes(s)))!;

  const t11 = byBody("why 50?");
  assert.equal(t11.path, "src/a.ts");
  assert.equal(t11.line_start, 5);
  assert.deepEqual(
    t11.comments.map((c) => [c.author, c.body.slice(0, 12)]),
    [
      ["github:teammate", "why 50? @cla"],
      ["github:teammate", "same in b.ts"],
    ],
    "the reply joins its thread",
  );
  assert.match(t11.comments[0].url!, /discussion_r11$/);
  assert.equal(byBody("range").line_start, 2);
  assert.equal(byBody("range").line_end, 4);
  assert.equal(byBody("range").status, "resolved", "resolved on GitHub");
  const elsewhere = byBody("not in this change");
  assert.equal(elsewhere.path, null, "outside the change set: a change-set thread");
  assert.match(elsewhere.comments[0].body, /^`src\/elsewhere\.ts:7`/);
  assert.equal(byBody("outdated").line_start, 3);
  assert.equal(byBody("whole file").path, "src/b.ts");
  assert.equal(byBody("whole file").line_start, null);
  assert.ok(!threads.some((t) => t.comments.some((c) => /coverage|draft/.test(c.body))), "bots' conversation comments and pending reviews are skipped");
  assert.equal(byBody("lint").comments[0].author, "github:ci[bot]", "a bot's comment on a line is review feedback: it comes in");
  assert.ok(byBody("Review done") && byBody("**Approved.**") && byBody("main changes"));
  assert.ok(!threads.some((t) => t.comments.some((c) => c.author === "me")), "never imported as the reviewer");

  // nothing for the session, no agent runs
  const box = await I.inbox(dir, null);
  assert.equal(box.reviews.length, 0, box.text);
  assert.equal(DB.q<{ n: number }>("select count(*) as n from jobs")[0].n, 0);

  // re-import: nothing new; an edit on GitHub updates the comment; resolving there resolves here
  assert.deepEqual(await G.importGithubComments(review, data), { added: 0, updated: 0 });
  data.reviewComments[0] = { ...data.reviewComments[0], body: "why 50? (edited)", updated_at: T(59) };
  data.resolved = { 13: true, 11: true };
  assert.deepEqual(await G.importGithubComments(review, data), { added: 0, updated: 2 });
  const again = await R.threadsFor(review, null);
  const t11b = again.find((t) => t.id === t11.id)!;
  assert.equal(t11b.comments[0].body, "why 50? (edited)");
  assert.equal(t11b.status, "resolved");
  assert.equal(again.length, threads.length);

  // unresolved on GitHub: open here. Then the session answers, and the colleague resolves on GitHub: the answer still
  // waits for the reviewer's check, so the thread stays open here
  data.resolved = { 13: true, 11: false };
  await G.importGithubComments(review, data);
  assert.equal(R.getThread(t11.id).status, "open");
  R.replyInThread(R.getThread(t11.id), "session", "Done in abc123.");
  data.resolved = { 13: true, 11: true };
  await G.importGithubComments(review, data);
  assert.equal(R.getThread(t11.id).status, "open", "the session's answer is not checked yet");

  // the reviewer forwarding a quoted GitHub comment: for the session, and a quoted @claude starts nothing
  const fwd = "@session Please address this review comment from @teammate (GitHub):\n\n> why 50? @claude should not run";
  assert.deepEqual(A.mentionedAgents(fwd), []);
  assert.ok(H.forSession("me", fwd, ["claude"]));
  assert.equal(H.authorLabel("github:teammate"), "@teammate (on GitHub)");
});

test("replying on GitHub: inline replies go to the GitHub thread, conversation replies quote; recorded as mine, not re-imported, not for the session; agent mentions refused", async () => {
  const dir = path.join(tmp, "repo2");
  mkdirSync(path.join(dir, "src"), { recursive: true });
  sh(dir, "init", "-q", "-b", "main");
  writeFileSync(path.join(dir, "src/a.ts"), lines(20));
  sh(dir, "add", "-A");
  sh(dir, "commit", "-q", "-m", "init");
  sh(dir, "checkout", "-q", "-b", "feature");
  writeFileSync(path.join(dir, "src/a.ts"), lines(20).replace("const v5 = 5;", "const v5 = 50;"));
  sh(dir, "commit", "-qam", "change");
  const head = sh(dir, "rev-parse", "HEAD").trim();
  let review = await R.createReview({ repoPath: dir, base: "main" });
  DB.exec("update reviews set source = 'github', gh_slug = 'o/r', pr_number = 7 where id = ?", review.id);
  review = R.getReview(review.id);

  // a stand-in for `gh`: records its arguments and input, answers like the GitHub API
  const log = path.join(tmp, "gh.log");
  const fake = path.join(tmp, "fake-gh.mjs");
  writeFileSync(
    fake,
    `#!/usr/bin/env node
import { appendFileSync, readFileSync } from "node:fs";
const input = readFileSync(0, "utf8");
const n = (readFileSync(${JSON.stringify(log)}, { encoding: "utf8", flag: "a+" }).match(/\\n/g) ?? []).length + 900;
appendFileSync(${JSON.stringify(log)}, JSON.stringify({ args: process.argv.slice(2), input }) + "\\n");
process.stdout.write(JSON.stringify({ id: n, html_url: "https://github.com/o/r/pull/7#c" + n, updated_at: "2026-11-27T10:00:00Z" }));
`,
    { mode: 0o755 },
  );
  process.env.PREVIEW_GH = fake;
  const calls = () =>
    readFileSync(log, "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l));

  const data: import("../server/ghcomments.ts").GhComments = {
    reviewComments: [rc({ id: 41, path: "src/a.ts", line: 5, body: "kw args?" }, head)],
    issueComments: [{ id: 42, user: user("teammate"), body: "Overall fine.\nOne nit below.", html_url: "u", created_at: T(1), updated_at: T(1) }],
    reviews: [],
    resolved: {},
  };
  await G.importGithubComments(review, data);
  const threads = await R.threadsFor(review, null);
  const inline = threads.find((t) => t.path === "src/a.ts")!;
  const convo = threads.find((t) => t.path === null)!;

  const c1 = await G.postGithubReply(review, inline.id, "Good point, done.");
  assert.equal(c1.author, "me");
  assert.match(c1.url!, /^https:\/\/github\.com\/o\/r\/pull\/7#c\d+$/);
  const c2 = await G.postGithubReply(review, convo.id, "Thanks!");
  const [call1, call2] = calls();
  assert.deepEqual(call1.args.slice(0, 4), ["api", "-X", "POST", "repos/o/r/pulls/7/comments/41/replies"]);
  assert.deepEqual(JSON.parse(call1.input), { body: "Good point, done." });
  assert.equal(call2.args[3], "repos/o/r/issues/7/comments");
  assert.deepEqual(JSON.parse(call2.input), { body: "> Overall fine.\n\nThanks!" }, "conversation replies quote what they answer");

  // not for the session; refused when it would ping @claude / @session on GitHub
  assert.equal((await I.inbox(dir, null)).reviews.length, 0);
  await assert.rejects(G.postGithubReply(review, inline.id, "@claude please fix"), /mentions an agent or @session/);
  await assert.rejects(G.postGithubReply(review, inline.id, "@session do it"), /mentions an agent or @session/);
  assert.equal(calls().length, 2);

  // answering on GitHub after resolving (checked) leaves the thread resolved, as on GitHub
  R.setThreadStatus(inline.id, "resolved");
  await G.postGithubReply(review, inline.id, "Fixed in abc123.");
  assert.equal(R.getThread(inline.id).status, "resolved");

  // the next sync sees my replies on GitHub: nothing is imported twice
  const mine = (id: number, body: string) =>
    rc({ id, path: "src/a.ts", line: 5, in_reply_to_id: 41, user: user("JRombouts"), body, updated_at: "2026-11-27T10:00:00Z" }, head);
  data.reviewComments.push(mine(Number(/#c(\d+)$/.exec(c1.url!)![1]), c1.body));
  data.issueComments.push({
    id: Number(/#c(\d+)$/.exec(c2.url!)![1]),
    user: user("JRombouts"),
    body: c2.body,
    html_url: c2.url!,
    created_at: T(2),
    updated_at: "2026-11-27T10:00:00Z",
  });
  assert.deepEqual(await G.importGithubComments(review, data), { added: 0, updated: 0 });
  delete process.env.PREVIEW_GH;
});

test("the session's drafts for GitHub: stored, never posted by themselves, shown and posted exactly; refused when the draft changed; thread states untouched", async () => {
  const dir = path.join(tmp, "repo-drafts");
  mkdirSync(path.join(dir, "src"), { recursive: true });
  sh(dir, "init", "-q", "-b", "main");
  writeFileSync(path.join(dir, "src/a.ts"), lines(20));
  sh(dir, "add", "-A");
  sh(dir, "commit", "-q", "-m", "init");
  sh(dir, "checkout", "-q", "-b", "feature");
  writeFileSync(path.join(dir, "src/a.ts"), lines(20).replace("const v5 = 5;", "const v5 = 50;"));
  sh(dir, "commit", "-qam", "change");
  const head = sh(dir, "rev-parse", "HEAD").trim();
  let review = await R.createReview({ repoPath: dir, base: "main" });
  DB.exec("update reviews set source = 'github', gh_slug = 'o/r', pr_number = 8 where id = ?", review.id);
  review = R.getReview(review.id);

  const log = path.join(tmp, "gh-drafts.log");
  const fake = path.join(tmp, "fake-gh-drafts.mjs");
  writeFileSync(
    fake,
    `#!/usr/bin/env node
import { appendFileSync, readFileSync } from "node:fs";
const input = readFileSync(0, "utf8");
const n = (readFileSync(${JSON.stringify(log)}, { encoding: "utf8", flag: "a+" }).match(/\\n/g) ?? []).length + 700;
appendFileSync(${JSON.stringify(log)}, JSON.stringify({ args: process.argv.slice(2), input }) + "\\n");
process.stdout.write(JSON.stringify({ id: n, html_url: "https://github.com/o/r/pull/8#c" + n, updated_at: "2026-12-02T10:00:00Z" }));
`,
    { mode: 0o755 },
  );
  process.env.PREVIEW_GH = fake;
  // the posts (anything else running in the background may call gh too)
  const calls = () =>
    ((readFileSync(log, { encoding: "utf8", flag: "a+" }).trim() || null)?.split("\n").map((l) => JSON.parse(l)) ?? []).filter(
      (c: { args: string[] }) => c.args.slice(0, 3).join(" ") === "api -X POST",
    );

  await G.importGithubComments(review, {
    reviewComments: [rc({ id: 51, path: "src/a.ts", line: 5, body: "why 50?", html_url: "https://github.com/o/r/pull/8#discussion_r51" }, head)],
    issueComments: [
      {
        id: 52,
        user: user("teammate"),
        body: "Where was the sync bug?",
        html_url: "https://github.com/o/r/pull/8#issuecomment-52",
        created_at: T(1),
        updated_at: T(1),
      },
    ],
    reviews: [],
    resolved: {},
  });
  let threads = await R.threadsFor(review, null);
  const inline = threads.find((t) => t.path === "src/a.ts")!;
  const convo = threads.find((t) => t.path === null)!;
  const stateOf = (t: (typeof threads)[number]) => H.classifyThread(t, ["claude"], 0, "JRombouts").state;
  const before = threads.map(stateOf);

  // the session proposes, by thread or by the GitHub comment's URL / id; nothing goes to GitHub
  const app = (await import("../server/app.ts")).createApp();
  const put = (b: object) =>
    app.request("/api/github-drafts", {
      method: "PUT",
      headers: { host: "localhost:4317", "content-type": "application/json", "x-review": "1" },
      body: JSON.stringify(b),
    });
  const r1 = await put({
    review_id: review.id,
    github_comment: "https://github.com/o/r/pull/8#discussion_r51",
    body: "  It was 5 frames off.\nFixed in abc123.  \n",
    author: "session",
  });
  assert.equal(r1.status, 200);
  assert.deepEqual(await r1.json(), { thread_id: inline.id, text: "It was 5 frames off.\nFixed in abc123.", inline: true });
  const r2 = await put({ review_id: review.id, github_comment: "52", body: "In the frame counter.", author: "session" });
  assert.equal(
    ((await r2.json()) as { text: string }).text,
    "> Where was the sync bug?\n\nIn the frame counter.",
    "a conversation reply shows the quote it will start with",
  );
  assert.equal((await put({ review_id: review.id, github_comment: "#discussion_r999", body: "x" })).status, 404);
  assert.equal((await put({ thread_id: inline.id, body: "@claude look" })).status, 400, "an agent mention is refused when drafting, not when posting");
  assert.equal((await put({ thread_id: inline.id, body: "x", author: "me" })).status, 400);
  assert.equal(calls().length, 0, "drafting posts nothing");

  threads = await R.threadsFor(review, null);
  const d1 = threads.find((t) => t.id === inline.id)!.github_draft!;
  const d2 = threads.find((t) => t.id === convo.id)!.github_draft!;
  assert.equal(d1.text, "It was 5 frames off.\nFixed in abc123.");
  assert.equal(d1.inline, true);
  assert.equal(d2.inline, false);
  assert.deepEqual(threads.map(stateOf), before, "a draft is not a comment: thread states do not move");
  assert.equal((await I.inbox(dir, null)).reviews.length, 0);

  // posting needs the text the reviewer saw; a newer draft is refused until read
  G.proposeGithubReply(review, inline.id, "session", "It was 5 frames off.\nFixed in abc124.");
  await assert.rejects(G.postGithubDraft(review, inline.id, d1.text), /changed since you read it/);
  assert.equal(calls().length, 0);
  const now1 = (await R.threadsFor(review, null)).find((t) => t.id === inline.id)!.github_draft!.text;
  const c1 = await G.postGithubDraft(review, inline.id, now1);
  const c2 = await G.postGithubDraft(review, convo.id, d2.text);
  const [p1, p2] = calls();
  assert.equal(p1.args[3], "repos/o/r/pulls/8/comments/51/replies");
  assert.equal(JSON.parse(p1.input).body, now1, "exactly the text shown");
  assert.equal(p2.args[3], "repos/o/r/issues/8/comments");
  assert.equal(JSON.parse(p2.input).body, d2.text, "exactly the text shown, quote included, not quoted twice");
  assert.equal(c1.body, now1);
  assert.equal(c2.body, d2.text);
  threads = await R.threadsFor(review, null);
  assert.ok(
    threads.every((t) => !t.github_draft),
    "a posted draft is gone",
  );
  await assert.rejects(G.postGithubDraft(review, inline.id, now1), /no draft to post/);

  // an edited draft is posted verbatim and replaces the draft; discarding drops it
  G.proposeGithubReply(review, convo.id, "session", "Second thoughts.");
  const d3 = (await R.threadsFor(review, null)).find((t) => t.id === convo.id)!.github_draft!;
  await G.postGithubReply(review, convo.id, d3.text.replace("Second", "Third"), { verbatim: true, replacesDraft: d3.text });
  assert.equal(d3.text, "> Where was the sync bug?\n\nSecond thoughts.", "it quotes the colleague, not the reviewer's own earlier reply");
  assert.equal(JSON.parse(calls()[2].input).body, "> Where was the sync bug?\n\nThird thoughts.");
  assert.ok(!(await R.threadsFor(review, null)).find((t) => t.id === convo.id)!.github_draft);
  G.proposeGithubReply(review, inline.id, "session", "One more.");
  G.discardGithubDraft(review, inline.id);
  assert.ok(!(await R.threadsFor(review, null)).find((t) => t.id === inline.id)!.github_draft);
  assert.equal(calls().length, 3);
  delete process.env.PREVIEW_GH;
});

test("only the reviewer resolves: the session's reply leaves a thread open (resolve is ignored) and reopens a resolved one", async () => {
  const dir = path.join(tmp, "repo3");
  mkdirSync(path.join(dir, "src"), { recursive: true });
  sh(dir, "init", "-q", "-b", "main");
  writeFileSync(path.join(dir, "src/a.ts"), lines(20));
  sh(dir, "add", "-A");
  sh(dir, "commit", "-q", "-m", "init");
  sh(dir, "checkout", "-q", "-b", "feature");
  writeFileSync(path.join(dir, "src/a.ts"), lines(20).replace("const v5 = 5;", "const v5 = 50;"));
  sh(dir, "commit", "-qam", "change");
  const review = await R.createReview({ repoPath: dir, base: "main" });
  const app = (await import("../server/app.ts")).createApp();
  const post = (p: string, body: unknown) =>
    app.request(p, { method: "POST", headers: { host: "localhost:4317", "x-review": "1", "content-type": "application/json" }, body: JSON.stringify(body) });
  const status = (id: number) => R.getThread(id).status;

  const res = await post(`/api/reviews/${review.id}/threads`, { path: "src/a.ts", side: "head", lineStart: 5, lineEnd: 5, body: "Why 50?" });
  assert.equal(res.status, 200);
  const tid = ((await res.json()) as any).thread.id as number;
  // an older MCP server still sends resolve: true
  assert.equal((await post(`/api/threads/${tid}/comments`, { author: "session", body: "Done in abc123.", resolve: true })).status, 200);
  assert.equal(status(tid), "open");
  // the reviewer, having checked it
  R.setThreadStatus(tid, "resolved");
  // a later correction from the session must not stay hidden in a resolved thread
  await post(`/api/threads/${tid}/comments`, { author: "session", body: "Correction: I ran the check on the dev machine." });
  assert.equal(status(tid), "open");
  await post(`/api/threads/${tid}/comments`, { author: "me", body: "Thanks.", resolve: true });
  assert.equal(status(tid), "resolved");
});
