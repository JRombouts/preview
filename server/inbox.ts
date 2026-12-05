// Back-channel to the developer's own Claude Code session ("the main session").
//
// The review can produce two things the main session should act on:
//  * comments for it (see handoff.ts: reviewer comments that address no other agent, `@session`, and hand-offs
//    in agent replies — they start no agent here; they wait for the main session), and
//  * edits that review agents made in a checkout other than the main session's (a PR review's worktree): these
//    are offered as patches to apply with `git apply --3way`.
// The main session picks them up through the MCP bridge, or — if the user installs the hook — gets a short note
// with each prompt it receives (UserPromptSubmit), so nothing is missed.

import { realpathSync } from "node:fs";
import { exec, q, q1 } from "./db.ts";
import { gitFor } from "./git.ts";
import { HttpError, getReview, isExplore, listReviews, prStatus, type ReviewRow } from "./reviews.ts";
import { peekReviewSessions, reviewBranch, reviewSessions } from "./provenance.ts";
import { repoIdentity, sameRepo } from "./sessions.ts";
import { reviewPrefs, setReviewPrefs } from "./authoring.ts";

import { authorLabel, forSession } from "./handoff.ts";
import { publish } from "./events.ts";
import { loadAgents } from "./agents.ts";

export { mentionsSession } from "./handoff.ts";

/** The latest comment id delivered, per session key, for a review (for "✓ delivered" in the UI). */
export function deliveredBy(reviewId: number): Record<string, number> {
  return Object.fromEntries(
    q<{ session_key: string; last_comment_id: number }>("select session_key, last_comment_id from session_inbox where review_id = ?", reviewId).map((r) => [
      r.session_key,
      r.last_comment_id,
    ]),
  );
}

function real(p: string): string {
  try {
    return realpathSync(p);
  } catch {
    return p;
  }
}

/**
 * Reviews relevant to a Claude Code session working in `cwd`: reviews of that checkout, reviews that linked the
 * session, and reviews of the same repository whose branch is the one checked out in `cwd`.
 */
export async function reviewsFor(cwd: string, session?: string | null, opts: { wait?: boolean } = {}): Promise<ReviewRow[]> {
  const dir = real(cwd);
  const out: ReviewRow[] = [];
  const repo = await repoIdentity(dir).catch(() => null);
  const branch = repo ? (await gitFor(repo.top).tryRun(["rev-parse", "--abbrev-ref", "HEAD"]))?.trim() : null;
  for (const r0 of listReviews()) {
    const r = getReview(r0.id);
    // a codebase being explored is no session's work
    if (isExplore(r)) continue;
    const wd = real(r.workdir);
    if (dir === wd || dir.startsWith(wd + "/")) {
      out.push(r);
      continue;
    }
    // a merged or closed PR's review is finished: the session moves on to the next one on its branch stack
    const state = prStatus(r)?.state;
    if (state === "MERGED" || state === "CLOSED") continue;
    // a session that started the review (or that the reviewer pinned), wherever its checkout is
    if (session && q1("select 1 as x from review_sessions where review_id = ? and session_id = ? and state = 'pinned'", r.id, session)) {
      out.push(r);
      continue;
    }
    // the hook has a tight time budget: it never waits for a cold session scan (MCP calls do)
    const rs = session ? (opts.wait ? await reviewSessions(r).catch(() => null) : peekReviewSessions(r)) : null;
    if (session && rs?.linked.some((l) => l.index.sid === session)) {
      out.push(r);
      continue;
    }
    if (repo && branch && branch !== "HEAD") {
      if (r.source === "github" && !r.head_branch) {
        void reviewBranch(r).catch(() => null); // backfill for next time
        continue;
      }
      const rb = await reviewBranch(r).catch(() => null);
      const rr = await repoIdentity(r.repo_path).catch(() => null);
      if (rb === branch && rr && sameRepo(rr, repo)) out.push(r);
    }
  }
  return out;
}

// ---------------------------------------------------------------------------------------------------------
// Agent edits as patches

export interface AgentPatch {
  job: number;
  agent: string;
  request: string;
  revBefore: number;
  revAfter: number;
  files: string[];
  patch: string;
}

/** Edits made by review agents that the main session has not applied yet (oldest first). */
export async function pendingPatches(review: ReviewRow): Promise<AgentPatch[]> {
  const through = reviewPrefs(review).appliedThrough ?? 0;
  const jobs = q<{ id: number; agent: string; thread_id: number | null; rev_before: number; rev_after: number }>(
    "select id, agent, thread_id, rev_before, rev_after from jobs where review_id = ? and rev_after is not null and rev_before is not null and status = 'done' and id > ? order by id",
    review.id,
    through,
  );
  const git = gitFor(review.workdir);
  const out: AgentPatch[] = [];
  for (const j of jobs) {
    const a = q1<{ head_tree: string }>("select head_tree from revisions where review_id = ? and seq = ?", review.id, j.rev_before);
    const b = q1<{ head_tree: string }>("select head_tree from revisions where review_id = ? and seq = ?", review.id, j.rev_after);
    if (!a || !b || a.head_tree === b.head_tree) continue;
    const patch = await git.run(["diff", "--binary", "--no-color", "--no-ext-diff", a.head_tree, b.head_tree], { allowFail: true });
    const files = (await git.run(["diff", "--name-only", a.head_tree, b.head_tree], { allowFail: true })).split("\n").filter(Boolean);
    const request = j.thread_id
      ? (q1<{ body: string }>(
          "select body from comments where thread_id = ? and author = 'me' and created_at <= (select created_at from jobs where id = ?) order by id desc limit 1",
          j.thread_id,
          j.id,
        )?.body ?? "")
      : "";
    out.push({ job: j.id, agent: j.agent, request: request.slice(0, 500), revBefore: j.rev_before, revAfter: j.rev_after, files, patch });
  }
  return out;
}

export function markPatchesApplied(review: ReviewRow, through: number) {
  if (!Number.isInteger(through) || through < 0) throw new HttpError(400, "through must be a job id");
  setReviewPrefs(review, { appliedThrough: through });
}

// ---------------------------------------------------------------------------------------------------------
// Inbox: what is waiting for the main session

export interface InboxThread {
  id: number;
  where: string;
  comment: string;
  commentId: number;
}

export interface InboxReview {
  id: number;
  title: string;
  threads: InboxThread[];
  patches: { job: number; agent: string; files: string[] }[];
  sameCheckout: boolean;
}

export type InboxCursor = Record<number, { comment: number; job: number }>;

/**
 * What is waiting for the session. Read-only: the caller acknowledges what it actually delivered with `ackInbox`
 * and the returned cursor (a hook that times out must not lose items).
 */
export async function inbox(cwd: string, session: string | null): Promise<{ reviews: InboxReview[]; text: string; cursor: InboxCursor }> {
  const reviews = await reviewsFor(cwd, session);
  const out: InboxReview[] = [];
  const cursorOut: InboxCursor = {};
  const dir = real(cwd);
  // what was read in this checkout without a session id (MCP clients that don't pass one, e.g. Codex) counts too
  const keys = session ? [session, `cwd:${dir}`] : [`cwd:${dir}`];
  for (const r of reviews) {
    const cur = q1<{ last_comment_id: number; last_job_id: number }>(
      `select max(last_comment_id) as last_comment_id, max(last_job_id) as last_job_id from session_inbox where review_id = ? and session_key in (${keys.map(() => "?").join(", ")}) having count(*) > 0`,
      r.id,
      ...keys,
    );
    const rows = q<{
      id: number;
      thread_id: number;
      author: string;
      body: string;
      url: string | null;
      gh_pending: number;
      path: string | null;
      line_start: number | null;
      line_end: number | null;
    }>(
      `select c.id, c.thread_id, c.author, c.body, c.url, exists (select 1 from github_pending p where p.comment_id = c.id) as gh_pending, t.path, t.line_start, t.line_end
         from comments c join threads t on t.id = c.thread_id
        where t.review_id = ? and t.status = 'open' and c.id > ? order by c.id`,
      r.id,
      cur?.last_comment_id ?? 0,
    );
    const agentIds = loadAgents().map((a) => a.id);
    const threads: InboxThread[] = [];
    for (const c of rows) {
      const text = forSession(c.author, c.body, agentIds, !!c.url || !!c.gh_pending);
      if (!text) continue;
      threads.push({
        id: c.thread_id,
        commentId: c.id,
        where: c.path
          ? `${c.path}${c.line_start ? `:${c.line_start}${c.line_end && c.line_end !== c.line_start ? "-" + c.line_end : ""}` : ""}`
          : "whole change",
        comment: (c.author === "me" ? "" : `(hand-off from ${authorLabel(c.author)}, answering the reviewer) `) + text.slice(0, 400),
      });
    }
    const wd = real(r.workdir);
    const sameCheckout = dir === wd || dir.startsWith(wd + "/");
    // each pending agent edit is announced once; get_review_changes lists all that are not applied yet
    const patches = sameCheckout
      ? []
      : (await pendingPatches(r)).filter((p) => p.job > (cur?.last_job_id ?? 0)).map((p) => ({ job: p.job, agent: p.agent, files: p.files }));
    cursorOut[r.id] = {
      comment: rows.length ? rows[rows.length - 1].id : (cur?.last_comment_id ?? 0),
      job: patches.length ? patches[patches.length - 1].job : (cur?.last_job_id ?? 0),
    };
    if (threads.length || patches.length) out.push({ id: r.id, title: r.title, threads, patches, sameCheckout });
  }
  const lines: string[] = [];
  for (const r of out) {
    lines.push(`[Code review tool] Review #${r.id} "${r.title}" has items for you:`);
    for (const t of r.threads) lines.push(`- Thread ${t.id} (${t.where}): ${t.comment.replace(/\s+/g, " ").slice(0, 300)}`);
    if (r.patches.length)
      lines.push(
        `- ${r.patches.length} edit${r.patches.length > 1 ? "s" : ""} made by review agents in the review's own checkout (${[...new Set(r.patches.flatMap((p) => p.files))].slice(0, 6).join(", ")}): not in your checkout yet.`,
      );
  }
  if (lines.length)
    lines.push(
      "Use the `preview` MCP tools: get_review_feedback (threads), reply_to_thread (say what you changed; the reviewer resolves the thread after checking it), get_review_changes + mark_review_changes_applied (apply the agents' edits with `git apply --3way`), snapshot (commit first, but don't push: the reviewer reviews your commits before they go to GitHub and asks for the push). If the developer's current request is unrelated, mention these briefly and carry on with the request.",
    );
  return { reviews: out, text: lines.join("\n"), cursor: cursorOut };
}

/** Record what was delivered to a session (only ever moves forward). */
export function ackInbox(cwd: string, session: string | null, cursor: InboxCursor) {
  const key = session ?? `cwd:${real(cwd)}`;
  for (const [rid, c] of Object.entries(cursor)) {
    const comment = Number(c?.comment) || 0;
    const job = Number(c?.job) || 0;
    exec(
      `insert into session_inbox (review_id, session_key, last_comment_id, last_job_id) values (?, ?, ?, ?)
       on conflict (review_id, session_key) do update set last_comment_id = max(last_comment_id, excluded.last_comment_id), last_job_id = max(last_job_id, excluded.last_job_id)`,
      Number(rid),
      key,
      comment,
      job,
    );
    publish({ type: "sessions", reviewId: Number(rid) }); // the UI shows "✓ delivered"
  }
}
