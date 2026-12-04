// Session integration: transcript indexing, linking sessions to a review, provenance, and the back-channel inbox.
// Transcripts are synthetic (built here), in a scratch "~/.claude/projects".

import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";

const tmp = mkdtempSync(path.join(os.tmpdir(), "review-sess-test-"));
process.env.PREVIEW_DATA_DIR = path.join(tmp, "data");
process.env.PREVIEW_DB = path.join(tmp, "test.db");
process.env.PREVIEW_CLAUDE_PROJECTS = path.join(tmp, "claude-projects");

let R: typeof import("../server/reviews.ts");
let A: typeof import("../server/authoring.ts");
let P: typeof import("../server/provenance.ts");
let I: typeof import("../server/inbox.ts");
let DB: typeof import("../server/db.ts");

before(async () => {
  R = await import("../server/reviews.ts");
  A = await import("../server/authoring.ts");
  P = await import("../server/provenance.ts");
  I = await import("../server/inbox.ts");
  DB = await import("../server/db.ts");
});

after(async () => {
  (await import("../server/git.ts")).closeAllGit();
});

function sh(cwd: string, args: string[], date?: number) {
  const d = date ? new Date(date).toISOString() : undefined;
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "t",
      GIT_AUTHOR_EMAIL: "t@t",
      GIT_COMMITTER_NAME: "t",
      GIT_COMMITTER_EMAIL: "t@t",
      ...(d ? { GIT_AUTHOR_DATE: d, GIT_COMMITTER_DATE: d } : {}),
    },
  });
}

const H = 3600_000;
const T0 = Date.now() - 3 * H;
const at = (min: number) => T0 + min * 60_000;

// ---- synthetic transcript ---------------------------------------------------------------------------------

class Transcript {
  file: string;
  sid = randomUUID();
  n = 0;
  constructor(public cwd: string) {
    const dir = path.join(process.env.PREVIEW_CLAUDE_PROJECTS!, cwd.replace(/[/.]/g, "-"));
    mkdirSync(dir, { recursive: true });
    this.file = path.join(dir, `${this.sid}.jsonl`);
    writeFileSync(this.file, "");
  }
  private put(o: object) {
    appendFileSync(this.file, JSON.stringify(o) + "\n");
  }
  private base(ts: number, branch: string) {
    return {
      uuid: randomUUID(),
      sessionId: this.sid,
      timestamp: new Date(ts).toISOString(),
      cwd: this.cwd,
      gitBranch: branch,
      entrypoint: "cli",
      version: "2.1.0",
    };
  }
  turn(o: { ts: number; branch: string; prompt: string; tools?: { name: string; input: object; error?: boolean }[]; reply: string; end?: number }) {
    const promptId = randomUUID();
    this.put({ ...this.base(o.ts, o.branch), type: "user", promptId, message: { role: "user", content: o.prompt } });
    let t = o.ts + 1000;
    for (const tool of o.tools ?? []) {
      const id = `toolu_${++this.n}`;
      this.put({
        ...this.base(t, o.branch),
        type: "assistant",
        message: { role: "assistant", model: "claude-test", content: [{ type: "tool_use", id, name: tool.name, input: tool.input }] },
      });
      this.put({
        ...this.base(t + 500, o.branch),
        type: "user",
        promptId,
        toolUseResult: {},
        message: {
          role: "user",
          content: [
            { type: "tool_result", tool_use_id: id, content: tool.error ? "String to replace not found" : "ok", ...(tool.error ? { is_error: true } : {}) },
          ],
        },
      });
      t += 1000;
    }
    this.put({
      ...this.base(t, o.branch),
      type: "assistant",
      message: { role: "assistant", model: "claude-test", content: [{ type: "text", text: o.reply }] },
    });
    this.put({ ...this.base(o.end ?? t + 1000, o.branch), type: "system", subtype: "turn_duration", durationMs: (o.end ?? t + 1000) - o.ts });
  }
}

// ---- fixture: a repository developed in one Claude Code session ------------------------------------------

const GEO_V1 = "export function area(r: number) {\n  return 3.14159 * r * r;\n}\n\nexport function perimeter(r: number) {\n  return 2 * 3.14 * r;\n}\n";
const GEO_V2 = GEO_V1.replace("  return 2 * 3.14 * r;", "  return 2 * Math.PI * r;");

let repo: string;
let session: Transcript;
let reviewId: number;

test("setup: repository, sessions, review", async () => {
  repo = path.join(tmp, "repo");
  mkdirSync(path.join(repo, "src"), { recursive: true });
  sh(repo, ["init", "-q", "-b", "main"]);
  writeFileSync(path.join(repo, "src/a.ts"), Array.from({ length: 10 }, (_, i) => `const v${i + 1} = compute(${i + 1});`).join("\n") + "\n");
  sh(repo, ["add", "-A"]);
  sh(repo, ["commit", "-q", "-m", "init"], T0 - 24 * H);
  sh(repo, ["checkout", "-q", "-b", "feature"]);

  session = new Transcript(repo);
  session.turn({
    ts: at(0),
    branch: "feature",
    prompt: "Add a geometry module with area and perimeter for circles",
    tools: [{ name: "Write", input: { file_path: `${repo}/src/geo.ts`, content: GEO_V1 } }],
    reply: "I've added src/geo.ts with area() and perimeter().",
  });
  session.turn({
    ts: at(10),
    branch: "feature",
    prompt: "Yes, go ahead",
    tools: [
      { name: "Edit", input: { file_path: `${repo}/src/geo.ts`, old_string: "  return 2 * 3.14 * r;", new_string: "  return 2 * Math.PI * r;" } },
      { name: "Edit", input: { file_path: `${repo}/src/geo.ts`, old_string: "nope", new_string: "  // THIS EDIT FAILED AND MUST NOT COUNT" }, error: true },
    ],
    reply: "Switched perimeter to Math.PI. Nothing else changed.",
  });
  // a shell edit (no Edit/Write record), committed during the turn
  session.turn({
    ts: at(20),
    branch: "feature",
    prompt: "Use computeFast for v5 and commit everything",
    tools: [{ name: "Bash", input: { command: "sed -i 's/compute(5)/computeFast(5)/' src/a.ts && git commit -am wip" } }],
    reply: "Committed.",
  });
  session.turn({
    ts: at(30),
    branch: "elsewhere",
    prompt: "Unrelated work on another branch",
    tools: [{ name: "Write", input: { file_path: `${repo}/src/zzz.ts`, content: "export const unrelated = 1;\n" } }],
    reply: "Done.",
  });

  // what the session did, in the repository
  writeFileSync(path.join(repo, "src/geo.ts"), GEO_V2);
  writeFileSync(path.join(repo, "src/a.ts"), readFileSync(path.join(repo, "src/a.ts"), "utf8").replace("compute(5)", "computeFast(5)"));
  sh(repo, ["add", "-A"]);
  sh(repo, ["commit", "-q", "-m", "wip"], at(21));

  // an unrelated repository's session on a branch with the same name: must not be linked
  const other = path.join(tmp, "other");
  mkdirSync(other, { recursive: true });
  sh(other, ["init", "-q", "-b", "feature"]);
  writeFileSync(path.join(other, "x.txt"), "other\n");
  sh(other, ["add", "-A"]);
  sh(other, ["commit", "-q", "-m", "other root"], T0 - 48 * H);
  new Transcript(other).turn({ ts: at(5), branch: "feature", prompt: "Other repo work", reply: "ok" });

  // a session the review tool spawned itself: must not be linked
  const spawned = new Transcript(repo);
  spawned.turn({ ts: at(40), branch: "feature", prompt: "[review tool] explain", reply: "explanation" });
  DB.exec("insert into spawned_sessions (session_id, review_id, created_at) values (?, null, ?)", spawned.sid, Date.now());

  const review = await R.createReview({ repoPath: repo, base: "main" });
  reviewId = review.id;
});

test("transcript indexing: turns, branch slice, failed edits dropped, labels", async () => {
  const dto = await A.sessionsDTO(R.getReview(reviewId));
  assert.equal(dto.branch, "feature");
  assert.deepEqual(
    dto.sessions.map((s) => s.sid),
    [session.sid],
    "only the authoring session is linked (not the other repository's, not the spawned one)",
  );
  assert.equal(dto.sessions[0].sameCheckout, true);
  assert.deepEqual(
    dto.turns.map((t) => t.idx),
    [1, 2, 3],
    "turns on the review's branch only",
  );
  const t2 = dto.turns[1];
  assert.equal(t2.label, "Yes, go ahead → Switched perimeter to Math.PI.", "terse prompts are labelled with Claude's summary");
  assert.deepEqual(t2.files, ["src/geo.ts"]);
  const detail = await A.turnDetail(R.getReview(reviewId), session.sid, 2);
  assert.equal(detail.edits.length, 1, "the failed Edit is not counted");
  assert.equal(dto.candidates.length, 0);
});

test("provenance: session edits, shell edits via history, nothing from other branches", async () => {
  const res = await A.provenanceFor(R.getReview(reviewId), null, ["src/geo.ts", "src/a.ts"]);
  const at = (p: string, line: number) => {
    const r = res.files[p].ranges.find(([a, b]) => line >= a && line <= b);
    return r ? { key: r[2], via: r[3], attr: res.attrs[r[2]] } : null;
  };
  const geo = GEO_V2.split("\n");
  const areaLine = geo.indexOf("  return 3.14159 * r * r;") + 1;
  const perimLine = geo.indexOf("  return 2 * Math.PI * r;") + 1;
  assert.equal(at("src/geo.ts", areaLine)?.attr.turn, 1, "written by T1's Write");
  assert.equal(at("src/geo.ts", areaLine)?.via, "e");
  assert.equal(at("src/geo.ts", perimLine)?.attr.turn, 2, "rewritten by T2's Edit");
  const fast = at("src/a.ts", 5);
  assert.equal(fast?.attr.turn, 3, "a shell edit is attributed through the commit made during the turn");
  assert.equal(fast?.via, "c");
  for (const a of Object.values(res.attrs)) assert.notEqual(a.turn, 4, "the other branch's turn wrote nothing here");
  // trivial lines ("}") take their block's attribution
  assert.equal(at("src/geo.ts", areaLine + 1)?.attr.turn, 1);
});

test("revision history: a turn in the same checkout owns the revision it produced", async () => {
  const review = R.getReview(reviewId);
  // a new turn edits the working tree; the snapshot taken after it is attributed to it
  const start = Date.now();
  session.turn({
    ts: start,
    branch: "feature",
    prompt: "Add a diameter helper",
    tools: [{ name: "Bash", input: { command: "printf ... >> src/geo.ts" } }],
    reply: "Added diameter().",
    end: start + 200,
  });
  appendFileSync(path.join(repo, "src/geo.ts"), "\nexport const diameter = (r: number) => 2 * r;\n");
  await new Promise((r) => setTimeout(r, 300));
  const snap = await R.snapshot(review, "T5: Add a diameter helper");
  assert.equal(snap.created, true);
  P.invalidateReviewSessions(reviewId);
  const res = await A.provenanceFor(review, null, ["src/geo.ts"]);
  const lines = readFileSync(path.join(repo, "src/geo.ts"), "utf8").split("\n");
  const dl = lines.indexOf("export const diameter = (r: number) => 2 * r;") + 1;
  const r = res.files["src/geo.ts"].ranges.find(([a, b]) => dl >= a && dl <= b)!;
  assert.equal(res.attrs[r[2]].turn, 5);
  assert.equal(r[3], "r", "from the review's own revision history");
});

test("authoring context for agents: the turn that wrote the anchored code", async () => {
  const review = R.getReview(reviewId);
  const t = await R.createThread(review, null, { path: "src/geo.ts", side: "head", lineStart: 6, lineEnd: 6 });
  const brief = await A.authorBrief(review, t, R.revision(reviewId).seq);
  assert.ok(brief);
  assert.match(brief!.text, /T2 — the developer's request/);
  assert.match(brief!.text, /Switched perimeter to Math\.PI/);
  assert.equal(brief!.fork?.sid, session.sid, "the session's latest turn is on this branch: fork it");
  A.setReviewPrefs(review, { author: "digest" });
  assert.equal((await A.authorBrief(R.getReview(reviewId), t, R.revision(reviewId).seq))!.fork, null);
  A.setReviewPrefs(R.getReview(reviewId), { author: "off" });
  assert.equal(await A.authorBrief(R.getReview(reviewId), t, R.revision(reviewId).seq), null);
  A.setReviewPrefs(R.getReview(reviewId), { author: "auto" });
});

test("inbox: @session comments reach the main session once; agent edits become patches", async () => {
  const review = R.getReview(reviewId);
  const t = await R.createThread(review, null, { path: "src/geo.ts", side: "head", lineStart: 2, lineEnd: 2 });
  R.addComment(t.id, "me", "@session please use Math.PI here as well");
  R.addComment(t.id, "me", "@claude what does 3.14159 stand for?"); // a question for an agent: not for the session
  R.addComment(t.id, "claude", "It is pi. Using Math.PI would be clearer."); // a suggestion, no hand-off
  R.addComment(t.id, "me", "@claude OK, go ahead");
  R.addComment(
    t.id,
    "claude",
    "Here is the change.\n\n> @session In src/geo.ts, replace `3.14159` with `Math.PI` in area().\n>\n> ```diff\n> -  return 3.14159 * r * r;\n> +  return Math.PI * r * r;\n> ```\n\nThat's all.",
  );
  const t2 = await R.createThread(review, null, { path: "src/geo.ts", side: "head", lineStart: 5, lineEnd: 5 });
  R.addComment(t2.id, "me", "Please add a doc comment to perimeter()."); // plain comment: for the author, i.e. the session
  const first = await I.inbox(repo, session.sid);
  assert.equal(first.reviews.length, 1);
  const items = first.reviews[0].threads.map((x) => x.comment);
  assert.equal(items.length, 3, JSON.stringify(items, null, 1));
  assert.match(items[0], /please use Math\.PI here as well/);
  assert.match(items[1], /^\(hand-off from @claude.*replace `3\.14159` with `Math\.PI`[\s\S]*\+  return Math\.PI \* r \* r;/);
  assert.doesNotMatch(items[1], /That's all/, "only the hand-off block is delivered");
  assert.match(items[2], /add a doc comment to perimeter/);
  assert.equal((await I.inbox(repo, session.sid)).reviews.length, 1, "not acknowledged: offered again");
  I.ackInbox(repo, session.sid, first.cursor);
  const again = await I.inbox(repo, session.sid);
  assert.equal(again.reviews.length, 0, "already delivered");
  // an MCP client that doesn't pass its session id (Codex) acknowledges by checkout: the session's hook honours it
  R.addComment(t2.id, "me", "And to area().");
  const codexSession = "01a22c53-32c3-7130-abf6-5dd6d8b136c4";
  const viaMcp = await I.inbox(repo, null);
  assert.equal(viaMcp.reviews[0]?.threads.length, 4, "nothing was acknowledged for the checkout yet");
  I.ackInbox(repo, null, viaMcp.cursor);
  assert.equal((await I.inbox(repo, codexSession)).reviews.length, 0, "read through MCP in this checkout: not announced again");

  // a review agent edits the review's checkout: offered as a patch to sessions working elsewhere
  const before = R.revision(reviewId).seq;
  writeFileSync(path.join(repo, "src/b.ts"), "export const fromAgent = true;\n");
  const after = await R.snapshot(review, "@claude (job 1)");
  DB.exec(
    "insert into jobs (id, review_id, thread_id, agent, kind, status, rev_before, rev_after, created_at) values (1, ?, ?, 'claude', 'comment', 'done', ?, ?, ?)",
    reviewId,
    t.id,
    before,
    after.revision.seq,
    Date.now(),
  );
  const patches = await I.pendingPatches(R.getReview(reviewId));
  assert.equal(patches.length, 1);
  assert.match(patches[0].patch, /\+export const fromAgent = true;/);
  I.markPatchesApplied(R.getReview(reviewId), 1);
  assert.equal((await I.pendingPatches(R.getReview(reviewId))).length, 0);
});

test("turn boundaries: the watcher snapshots before and after a turn in the session's own checkout", async () => {
  const { watchSessions } = await import("../server/main.ts");
  const review = R.getReview(reviewId);
  P.invalidateReviewSessions(reviewId);
  await watchSessions(review); // first sight: remembers the state, no snapshot
  const n0 = R.revisions(reviewId).length;

  // the developer edits by hand, then starts a turn (still running at the next poll)
  appendFileSync(path.join(repo, "src/geo.ts"), "// note by hand\n");
  const start = Date.now();
  appendFileSync(
    session.file,
    JSON.stringify({
      uuid: randomUUID(),
      sessionId: session.sid,
      timestamp: new Date(start).toISOString(),
      cwd: repo,
      gitBranch: "feature",
      type: "user",
      promptId: randomUUID(),
      message: { role: "user", content: "Add a radius check to area()" },
    }) + "\n",
  );
  await new Promise((r) => setTimeout(r, 2600)); // past the sessions cache
  await watchSessions(R.getReview(reviewId));
  const revs1 = R.revisions(reviewId);
  assert.equal(revs1.length, n0 + 1);
  assert.match(revs1[revs1.length - 1].cause, /^before T\d+/, "hand edits before the turn get their own revision");

  // the turn edits and ends
  appendFileSync(path.join(repo, "src/geo.ts"), "export const check = (r: number) => r >= 0;\n");
  appendFileSync(
    session.file,
    JSON.stringify({
      uuid: randomUUID(),
      sessionId: session.sid,
      timestamp: new Date(Date.now()).toISOString(),
      cwd: repo,
      gitBranch: "feature",
      type: "assistant",
      message: { role: "assistant", content: [{ type: "text", text: "Added check()." }] },
    }) +
      "\n" +
      JSON.stringify({
        uuid: randomUUID(),
        sessionId: session.sid,
        timestamp: new Date(Date.now() + 10).toISOString(),
        cwd: repo,
        gitBranch: "feature",
        type: "system",
        subtype: "turn_duration",
        durationMs: 10,
      }) +
      "\n",
  );
  await new Promise((r) => setTimeout(r, 2600));
  await watchSessions(R.getReview(reviewId));
  const revs2 = R.revisions(reviewId);
  assert.equal(revs2.length, n0 + 2);
  assert.match(revs2[revs2.length - 1].cause, /^T\d+: Add a radius check/);

  // provenance: the hand edit is not the turn's, the turn's line is
  P.invalidateReviewSessions(reviewId);
  const res = await A.provenanceFor(R.getReview(reviewId), null, ["src/geo.ts"]);
  const lines = readFileSync(path.join(repo, "src/geo.ts"), "utf8").split("\n");
  const keyAt = (text: string) => {
    const l = lines.indexOf(text) + 1;
    const r = res.files["src/geo.ts"].ranges.find(([a, b]) => l >= a && l <= b);
    return r ? res.attrs[r[2]] : undefined;
  };
  assert.equal(keyAt("export const check = (r: number) => r >= 0;")?.kind, "turn");
  assert.equal(keyAt("// note by hand")?.kind, "rev", "edits between turns are not credited to a turn");
});
