// The reviewer's own review on GitHub, as there: comments collect as "pending" here, then go out together when they
// submit the review (Comment, Approve or Request changes). Nothing reaches GitHub before that.
//
// What each pending comment becomes on GitHub:
//  * line: a comment on lines of the pull request's diff, inside the review (GitHub's own "review comment");
//  * file: a comment on the file, when its lines are not part of GitHub's diff (GitHub takes comments only on changed
//    lines and the 3 lines around them) or the code has changed since; it starts with the lines it was about;
//  * reply: in a review comment thread on GitHub (a colleague's, a bot's, or one just posted with the review);
//  * conversation: a comment on the pull request's conversation (change-set comments; replies to conversation
//    comments, which start with a quote of what they answer, as GitHub has no threads there).
// The review itself is one request (line comments, summary, verdict: all or nothing); the others follow it, and any
// that fail stay pending, with the reason.

import { exec, now, q, q1, tx } from "./db.ts";
import { gh, prView, remoteForSlug } from "./github.ts";
import { gitFor, splitLines } from "./git.ts";
import { computeChangeSet, type FileChange } from "./changeset.ts";
import { hunkNewFrom, hunkOldFrom, mapNewToOld } from "./diff.ts";
import {
  HttpError,
  addComment,
  createThread,
  getThread,
  githubBaseTip,
  hasPr,
  prStatus,
  revision,
  threadsFor,
  type CommentRow,
  type ReviewRow,
  type ThreadRow,
} from "./reviews.ts";
import { checkReply, doImport, fetchGithubComments, locked, remember, replyTarget } from "./ghcomments.ts";
import { githubReviewMode } from "./handoff.ts";
import { reviewPrefs, setReviewPrefs } from "./authoring.ts";
import { publish } from "./events.ts";

export type ReviewEvent = "COMMENT" | "APPROVE" | "REQUEST_CHANGES";
export const REVIEW_EVENTS: ReviewEvent[] = ["COMMENT", "APPROVE", "REQUEST_CHANGES"];
const MAX_BODY = 65536;

/** Whether the reviewer's new comments on this review go into their GitHub review by default. */
export function reviewMode(review: ReviewRow): boolean {
  const p = reviewPrefs(review);
  const pr = prStatus(review);
  return githubReviewMode({ hasPr: hasPr(review), prAuthor: pr?.author, ghLogin: p.ghLogin, prState: pr?.state, pref: p.ghReviewMode });
}

/** Why this comment can't go into the reviewer's GitHub review, or null. */
export function pendingProblem(review: ReviewRow, c: CommentRow, t: ThreadRow): string | null {
  if (!hasPr(review)) return "This review has no pull request on GitHub.";
  if (c.author !== "me") return "Only your own comments go into your review.";
  if (c.url || q1("select 1 as x from github_comments where comment_id = ?", c.id)) return "This comment is on GitHub already.";
  if (t.kind === "explain") return "A request for an explanation stays here.";
  try {
    checkReply(c.body);
  } catch (e) {
    return (e as Error).message;
  }
  return null;
}

function comment(id: number): CommentRow {
  const c = q1<CommentRow>("select * from comments where id = ?", id);
  if (!c) throw new HttpError(404, `comment ${id} not found`);
  return c;
}

/** Put the reviewer's comment into their GitHub review (posted when they submit it), or take it out (it stays here). */
export function setPending(review: ReviewRow, commentId: number, on: boolean) {
  const c = comment(commentId);
  const t = getThread(c.thread_id);
  if (t.review_id !== review.id) throw new HttpError(400, `comment ${commentId} is not in review ${review.id}`);
  if (on) {
    const problem = pendingProblem(review, c, t);
    if (problem) throw new HttpError(400, problem);
    exec("insert or ignore into github_pending (comment_id, review_id, state, created_at) values (?, ?, 'pending', ?)", c.id, review.id, now());
  } else exec("delete from github_pending where comment_id = ? and state = 'pending'", c.id);
  publish({ type: "thread", reviewId: review.id, threadId: t.id });
}

/** Change a comment that is still pending (it is not on GitHub yet, so it can be edited, as on GitHub). */
export function editPending(review: ReviewRow, commentId: number, body: string) {
  const c = comment(commentId);
  if (!q1("select 1 as x from github_pending where comment_id = ? and review_id = ? and state = 'pending'", c.id, review.id))
    throw new HttpError(409, "Only comments still pending in your GitHub review can be edited.");
  const text = body.trim();
  checkReply(text);
  exec("update comments set body = ? where id = ?", text, c.id);
  exec("update github_pending set error = null where comment_id = ?", c.id);
  publish({ type: "thread", reviewId: review.id, threadId: c.thread_id });
}

export interface PlanItem {
  comment_id: number;
  thread_id: number;
  kind: "line" | "file" | "reply" | "conversation";
  /** where it goes, for people: "src/a.ts:80", "reply on src/a.ts:80", "conversation" */
  where: string;
  /** exactly what is posted */
  text: string;
  /** why it is not what one might expect (a file comment instead of a line comment, …) */
  note: string | null;
  /** why it could not be posted the last time */
  error: string | null;
  /** a line comment: where, in GitHub's terms */
  path?: string;
  side?: "LEFT" | "RIGHT";
  line?: number;
  start_line?: number;
}

export interface Plan {
  /** comments go into the GitHub review by default (the reviewer's choice, or by whose PR it is) */
  mode: boolean;
  items: PlanItem[];
  /** the commit the review comments are on (the PR's head on GitHub) */
  prHead: string | null;
  author: string | null;
  login: string | null;
  /** the reviewer wrote the pull request: GitHub doesn't let them approve it or request changes */
  own: boolean;
  draft: { body: string; event: ReviewEvent };
  /** why nothing can be submitted now */
  problem: string | null;
}

interface PendingRow {
  comment_id: number;
  error: string | null;
}

/** GitHub's diff of the pull request: the merge base against the PR head (as GitHub shows it). */
async function githubDiff(review: ReviewRow, prHead: string) {
  const git = gitFor(review.workdir);
  if ((await git.tryRun(["cat-file", "-e", `${prHead}^{commit}`])) === null) return null;
  const tip = await githubBaseTip(review);
  const mb = (tip && (await git.mergeBase(tip, prHead))) || revision(review.id).base_commit;
  const cs = await computeChangeSet(git, await git.treeOf(mb), await git.treeOf(prHead));
  return { git, cs };
}

/** The lines GitHub shows for a file (each change with 3 lines around it; overlapping hunks merge), per side. */
function hunkRanges(f: FileChange, side: "LEFT" | "RIGHT"): [number, number][] {
  const r = f.hunks
    .map((h) => {
      const from = side === "RIGHT" ? hunkNewFrom(h) : hunkOldFrom(h);
      const n = side === "RIGHT" ? h.newCount : h.oldCount;
      return [Math.max(1, from - 3), from + n - 1 + 3] as [number, number];
    })
    .sort((a, b) => a[0] - b[0]);
  const out: [number, number][] = [];
  for (const x of r) {
    const last = out[out.length - 1];
    if (last && x[0] <= last[1] + 1) last[1] = Math.max(last[1], x[1]);
    else out.push([...x]);
  }
  return out;
}

const fenced = (code: string) => {
  const fence = code.includes("```") ? "~~~~" : "```";
  return `${fence}\n${code}\n${fence}`;
};
const linesLabel = (a: number, b: number) => (a === b ? `Line ${a}` : `Lines ${a}–${b}`);

/** What the pending comments become on GitHub against the PR head `prHead` (see the top of this file). */
async function planItems(review: ReviewRow, prHead: string | null): Promise<{ items: PlanItem[]; problem: string | null }> {
  const rows = q<PendingRow & { thread_id: number; body: string }>(
    `select p.comment_id, p.error, c.thread_id, c.body from github_pending p join comments c on c.id = p.comment_id
      where p.review_id = ? and p.state = 'pending' order by c.created_at, c.id`,
    review.id,
  );
  if (!rows.length) return { items: [], problem: null };
  const diff = prHead ? await githubDiff(review, prHead) : null;
  const anchors = new Map((await threadsFor(review, null)).map((t) => [t.id, t]));
  const items: PlanItem[] = [];
  // threads whose first GitHub comment goes out in this submission: what kind it is
  const roots = new Map<number, PlanItem["kind"]>();
  for (const row of rows) {
    const t = getThread(row.thread_id);
    const at = anchors.get(t.id);
    const where = t.path
      ? `${at?.anchor?.path ?? t.path}${t.line_end ? `:${at?.anchor?.lineStart ?? t.line_start}${(at?.anchor?.line ?? t.line_end) !== (at?.anchor?.lineStart ?? t.line_start) ? "-" + (at?.anchor?.line ?? t.line_end) : ""}` : ""}`
      : "change set";
    const base = { comment_id: row.comment_id, thread_id: t.id, error: row.error, note: null as string | null };
    row.body = row.body.trim(); // as posted (GitHub keeps no surrounding blank lines either)
    const rootKind = roots.get(t.id);
    if (rootKind) {
      // after the first one of this thread, posted with it
      items.push(
        rootKind === "conversation"
          ? { ...base, kind: "conversation", where: "conversation", text: row.body }
          : { ...base, kind: "reply", where: `reply on ${where}`, text: row.body },
      );
      continue;
    }
    if (q1("select 1 as x from github_comments where thread_id = ? limit 1", t.id)) {
      const target = replyTarget(review, t.id);
      items.push(
        target.inline
          ? { ...base, kind: "reply", where: `reply on ${where}`, text: row.body }
          : { ...base, kind: "conversation", where: "conversation", text: target.quote + row.body },
      );
      continue;
    }
    let item: PlanItem;
    if (!t.path) item = { ...base, kind: "conversation", where: "conversation", text: row.body };
    else if (!diff) {
      // the PR head is not known or not here: nothing can be placed (submitting fetches it first)
      item = { ...base, kind: "file", where, text: row.body, note: "Not placed yet: the pull request's latest commit is not here (sync with g p)." };
    } else item = await placeOnDiff(diff, t, at?.anchor?.path ?? t.path, base, row.body, where);
    roots.set(t.id, item.kind);
    items.push(item);
  }
  return { items, problem: null };
}

async function placeOnDiff(
  diff: NonNullable<Awaited<ReturnType<typeof githubDiff>>>,
  t: ThreadRow,
  path: string,
  base: { comment_id: number; thread_id: number; error: string | null; note: string | null },
  body: string,
  where: string,
): Promise<PlanItem> {
  const f = diff.cs.byPath.get(path);
  const side = t.side === "base" ? "LEFT" : "RIGHT";
  if (!f) {
    const lines = t.line_end ? `:${t.line_start}${t.line_end !== t.line_start ? "-" + t.line_end : ""}` : "";
    return {
      ...base,
      kind: "conversation",
      where: "conversation",
      text: `\`${t.path}${lines}\`${t.excerpt ? `\n${fenced(t.excerpt)}` : ""}\n\n${body}`,
      note: `${t.path} is not part of the pull request on GitHub: posted on the conversation, naming the file${t.excerpt ? " and quoting the code" : ""}.`,
    };
  }
  if (!t.line_end || !t.blob) return { ...base, kind: "file", where, text: body, path: f.path };
  const target = side === "RIGHT" ? f.newBlob : f.oldBlob;
  let start = 0;
  let end = 0;
  let current: string[] = [];
  if (target && !f.binary) {
    const map = await mapNewToOld(diff.git, t.blob, target);
    for (let i = 1; i < map.length; i++) {
      if (map[i] === t.line_end) end = i;
      if (map[i] === t.line_start) start = i;
    }
    current = splitLines(await diff.git.blobText(target));
  }
  if (end) {
    start = Math.min(start || end, end);
    const r = hunkRanges(f, side).find(([a, b]) => end >= a && end <= b);
    if (r) {
      const s = Math.max(start, r[0]);
      return {
        ...base,
        kind: "line",
        where,
        text: body,
        path: f.path,
        side,
        line: end,
        ...(s < end ? { start_line: s } : {}),
        note: s > start ? `GitHub's diff starts at line ${s} there: the comment covers ${linesLabel(s, end).toLowerCase()}.` : null,
      };
    }
    const code = current.slice(start - 1, end).join("\n");
    return {
      ...base,
      kind: "file",
      where,
      path: f.path,
      text: `${linesLabel(start, end)}${side === "LEFT" ? " (before the change)" : ""}:\n${fenced(code)}\n\n${body}`,
      note: `${linesLabel(start, end)} ${start === end ? "is" : "are"} not part of GitHub's diff (it takes comments on changed lines and the 3 lines around them): posted on the file, quoting the code.`,
    };
  }
  return {
    ...base,
    kind: "file",
    where,
    path: f.path,
    text: `On code that has changed since${t.excerpt ? `:\n${fenced(t.excerpt)}` : ""}\n\n${body}`,
    note: "The code it is about has changed since: posted on the file, quoting the code as it was.",
  };
}

export async function githubReviewPlan(review: ReviewRow): Promise<Plan> {
  const prefs = reviewPrefs(review);
  const pr = prStatus(review);
  const prHead = pr?.prHead || null;
  const author = pr?.author ?? null;
  const login = prefs.ghLogin ?? null;
  let problem: string | null = null;
  if (!hasPr(review)) problem = "This review has no pull request on GitHub.";
  let items: PlanItem[] = [];
  if (!problem) ({ items, problem } = await planItems(review, prHead));
  return {
    mode: reviewMode(review),
    items,
    prHead,
    author,
    login,
    own: !!author && !!login && author.toLowerCase() === login.toLowerCase(),
    draft: { body: prefs.ghReviewDraft?.body ?? "", event: prefs.ghReviewDraft?.event ?? "COMMENT" },
    problem,
  };
}

export interface SubmitResult {
  /** the review on GitHub (null when only comments outside it were posted) */
  review_url: string | null;
  state: string | null;
  posted: number;
  failed: { comment_id: number; error: string }[];
}

const verdictText: Record<string, string> = { APPROVED: "**Approved.**", CHANGES_REQUESTED: "**Requested changes.**" };

/** GitHub's reason for refusing a request, from `gh`'s error ("gh: Unprocessable Entity (HTTP 422)") and its response. */
export function ghError(e: unknown): string {
  const m = (e as Error).message ?? String(e);
  let msg = (/gh: ([^\n]+)/.exec(m)?.[1] ?? m.split("\n").pop() ?? m).trim();
  try {
    const res = JSON.parse((e as { stdout?: string }).stdout ?? "") as {
      message?: string;
      errors?: (string | { message?: string; field?: string; code?: string })[];
    };
    const why = (res.errors ?? []).map((x) => (typeof x === "string" ? x : (x.message ?? [x.field, x.code].filter(Boolean).join(" ")))).filter(Boolean);
    if (res.message || why.length) msg = [res.message, ...why].filter(Boolean).join(": ");
  } catch {
    /* no JSON response */
  }
  msg = msg.slice(0, 400);
  if (/one pending review/i.test(msg)) return `You have a review in progress on github.com for this pull request: submit or discard it there first. (${msg})`;
  return msg;
}

/** What the reviewer saw of an item: anything else going out is refused. */
export type SeenItem = Pick<PlanItem, "comment_id" | "kind" | "text" | "path" | "side" | "line" | "start_line">;
const seen = (i: SeenItem) => JSON.stringify([i.comment_id, i.kind, i.text, i.path ?? null, i.side ?? null, i.line ?? null, i.start_line ?? null]);

/**
 * Submit the reviewer's GitHub review: their summary and verdict with every pending comment. `expected` is the plan
 * they saw (each comment, where it goes and its exact text) against the PR head `prHead`: if anything would go out
 * differently (a comment added, removed or edited since, or new commits on the PR), nothing is posted.
 */
export function submitGithubReview(
  review: ReviewRow,
  input: { event: ReviewEvent; body: string; prHead: string | null; expected: SeenItem[] },
): Promise<SubmitResult> {
  if (!REVIEW_EVENTS.includes(input.event)) throw new HttpError(400, "event: COMMENT, APPROVE or REQUEST_CHANGES");
  const body = (input.body ?? "").trim();
  if (body.length > MAX_BODY) throw new HttpError(400, `The summary is ${body.length} characters; GitHub takes ${MAX_BODY} at most.`);
  if (body) checkReply(body);
  if (!hasPr(review)) throw new HttpError(400, "This review has no pull request on GitHub.");
  return locked(review.id, async () => {
    const pending = q<{ comment_id: number }>("select comment_id from github_pending where review_id = ? and state = 'pending'", review.id).map(
      (r) => r.comment_id,
    );
    const want = [...new Set(input.expected.map((i) => Number(i.comment_id)))].sort((a, b) => a - b);
    if (pending.sort((a, b) => a - b).join(",") !== want.join(","))
      throw new HttpError(409, "Your pending comments have changed since you looked: check the list again, then submit.");
    if (!pending.length && !body && input.event === "COMMENT") throw new HttpError(400, "Nothing to submit: write a summary, or add comments to your review.");
    const slug = review.gh_slug!;
    const n = review.pr_number!;
    // the PR as it is now: its head is what the comments go on
    const info = await prView({ slug, number: n });
    if (info.headRefOid !== input.prHead)
      throw new HttpError(
        409,
        "The pull request has new commits since you looked: sync (g p) and look at them, check where your comments go now, then submit.",
      );
    if (review.source === "github") {
      const git = gitFor(review.repo_path);
      const remote = (await remoteForSlug(git, slug)) ?? `https://github.com/${slug}.git`;
      await git.run(["fetch", "--no-tags", remote, `+refs/pull/${n}/head:refs/review/pr/${n}/head`]); // the tool's own clone only
    }
    const { items } = await planItems(review, info.headRefOid);
    if (items.some((i) => i.note?.startsWith("Not placed yet")))
      throw new HttpError(409, "The pull request's latest commit is not in this repository: fetch it (or push your branch), then submit again.");
    if (items.map(seen).sort().join("\n") !== input.expected.map(seen).sort().join("\n"))
      throw new HttpError(409, "Your comments would not go out as shown any more (one was edited, or the code moved): check the list again, then submit.");
    const lines = items.filter((i) => i.kind === "line");
    let ghReview: { id: number; html_url: string; state: string; body: string | null; submitted_at: string | null } | null = null;
    if (lines.length || body || input.event !== "COMMENT") {
      if (input.event === "REQUEST_CHANGES" && !body && !lines.length) throw new HttpError(400, "Say what to change: write a summary to request changes.");
      const payload = {
        commit_id: info.headRefOid,
        event: input.event,
        ...(body ? { body } : {}),
        comments: lines.map((i) => ({
          path: i.path,
          body: i.text,
          line: i.line,
          side: i.side,
          ...(i.start_line ? { start_line: i.start_line, start_side: i.side } : {}),
        })),
      };
      try {
        ghReview = JSON.parse(await gh(["api", "-X", "POST", `repos/${slug}/pulls/${n}/reviews`, "--input", "-"], JSON.stringify(payload)));
      } catch (e) {
        throw new HttpError(502, `GitHub did not take the review (nothing was posted): ${ghError(e)}`);
      }
      const r = ghReview!;
      tx(() => {
        for (const i of lines) {
          exec("update github_pending set state = 'posted', text = ?, gh_review = ?, error = null where comment_id = ?", i.text, r.id, i.comment_id);
          exec("update comments set url = ? where id = ?", r.html_url, i.comment_id);
        }
      });
      // the summary and verdict, as the reviewer's (the comment sync knows it by its id)
      const summary = [verdictText[r.state], r.body?.trim()].filter(Boolean).join(" ");
      if (summary) {
        const t = await createThread(review, null, {});
        const c = addComment(t.id, "me", summary);
        exec("update comments set url = ? where id = ?", r.html_url, c.id);
        remember(review.id, "review", r.id, t.id, c.id, r.submitted_at ?? "", null);
      }
    }
    setReviewPrefs(review, { ghReviewDraft: null });
    // the review's comments get their GitHub ids (replies to them need those)
    if (lines.length) {
      try {
        await doImport(review, await fetchGithubComments(slug, n));
      } catch {
        /* the next comment sync matches them */
      }
    }
    const failed: SubmitResult["failed"] = [];
    let posted = lines.length;
    for (const i of items) {
      if (i.kind === "line") continue;
      try {
        await postItem(review, i, info.headRefOid);
        posted++;
      } catch (e) {
        const error = e instanceof HttpError ? e.message : ghError(e);
        exec("update github_pending set error = ? where comment_id = ?", error, i.comment_id);
        failed.push({ comment_id: i.comment_id, error });
      }
    }
    publish({ type: "thread", reviewId: review.id, threadId: 0 });
    return { review_url: ghReview?.html_url ?? null, state: ghReview?.state ?? null, posted, failed };
  });
}

/** Post one comment that is not part of the review request itself, and record it as the one on GitHub. */
async function postItem(review: ReviewRow, i: PlanItem, commitId: string) {
  const base = `repos/${review.gh_slug}`;
  const n = review.pr_number!;
  const mapped = !!q1("select 1 as x from github_comments where thread_id = ? limit 1", i.thread_id);
  let path: string;
  let payload: Record<string, unknown>;
  let kind: "review_comment" | "issue_comment";
  if (i.kind === "reply") {
    const target = mapped ? replyTarget(review, i.thread_id) : null;
    if (!target?.inline) throw new HttpError(409, "The comment this replies to has not come back from GitHub yet: submit again in a moment.");
    [path, payload, kind] = [target.path, { body: i.text }, "review_comment"];
  } else if (i.kind === "file")
    [path, payload, kind] = [`${base}/pulls/${n}/comments`, { body: i.text, commit_id: commitId, path: i.path, subject_type: "file" }, "review_comment"];
  else [path, payload, kind] = [`${base}/issues/${n}/comments`, { body: i.text }, "issue_comment"];
  const res = JSON.parse(await gh(["api", "-X", "POST", path, "--input", "-"], JSON.stringify(payload))) as {
    id: number;
    html_url: string;
    updated_at: string;
  };
  tx(() => {
    exec("update comments set url = ? where id = ?", res.html_url, i.comment_id);
    remember(review.id, kind, res.id, i.thread_id, i.comment_id, res.updated_at, null);
    exec("delete from github_pending where comment_id = ?", i.comment_id);
  });
}
