// Comments from the pull request on GitHub, mirrored into the review. Nothing is posted back by itself: only the
// reviewer's own replies, when they choose to post one (or a draft of their session's), and their review when they
// submit it (ghreview.ts).
//
//  * inline review comments become threads on their lines (replies join the thread of the comment they answer);
//    a comment on an older commit is anchored in that commit's version of the file, so it follows the code (or
//    shows as outdated); a comment on a file outside the review's change set becomes a change-set thread that names
//    path:line;
//  * conversation comments and review summaries ("Approved", a review's body) become change-set threads;
//  * bots' inline comments (code review bots such as Codex) are imported; their conversation comments and review
//    summaries (CI, coverage, receipts) are skipped.
// Authors are recorded as "github:<login>", never "me": they are not the reviewer using this tool, so they are not
// routed to the developer's session automatically, and they never start an agent (even if they say @claude).
// Re-importing is idempotent (keyed by GitHub id); edited comments are updated, and GitHub's resolved state of a
// thread is applied when it changes there.

import { exec, q, q1 } from "./db.ts";
import { gh } from "./github.ts";
import { HttpError, changeSetFor, createThread, githubBaseTip, revision, revisions, type CommentRow, type ReviewRow } from "./reviews.ts";
import { gitFor, splitLines } from "./git.ts";
import { loadAgents, mentionedAgents, unquoted } from "./agents.ts";
import { mentionsSession, sessionAnsweredLast } from "./handoff.ts";
import { publish } from "./events.ts";
import { reviewPrefs, setReviewPrefs } from "./authoring.ts";

let viewer: Promise<string | null> | null = null;
/** The GitHub login `gh` is authenticated as: the reviewer. */
export function ghViewer(): Promise<string | null> {
  viewer ??= gh(["api", "user", "--jq", ".login"]).then(
    (s) => s.trim() || null,
    () => ((viewer = null), null),
  );
  return viewer;
}

interface GhUser {
  login: string;
  type?: string;
}

export interface GhReviewComment {
  id: number;
  in_reply_to_id?: number | null;
  pull_request_review_id?: number | null;
  user: GhUser | null;
  body: string;
  path: string;
  line: number | null;
  original_line: number | null;
  start_line?: number | null;
  original_start_line?: number | null;
  side?: "LEFT" | "RIGHT" | null;
  commit_id: string;
  original_commit_id: string;
  subject_type?: "line" | "file";
  html_url: string;
  created_at: string;
  updated_at: string;
}

export interface GhIssueComment {
  id: number;
  user: GhUser | null;
  body: string;
  html_url: string;
  created_at: string;
  updated_at: string;
}

export interface GhReview {
  id: number;
  user: GhUser | null;
  body: string | null;
  state: string;
  html_url: string;
  submitted_at: string | null;
}

export interface GhComments {
  reviewComments: GhReviewComment[];
  issueComments: GhIssueComment[];
  reviews: GhReview[];
  /** root review comment id -> resolved on GitHub (absent when unknown) */
  resolved: Record<number, boolean>;
}

async function paged<T>(path: string): Promise<T[]> {
  // --slurp wraps the pages in one array (plain --paginate prints the arrays back to back)
  const out = await gh(["api", "--paginate", "--slurp", path]);
  return (JSON.parse(out) as T[][]).flat();
}

async function resolvedThreads(slug: string, number: number): Promise<Record<number, boolean>> {
  const [owner, name] = slug.split("/");
  const query = `query($owner: String!, $name: String!, $n: Int!, $endCursor: String) {
    repository(owner: $owner, name: $name) { pullRequest(number: $n) { reviewThreads(first: 100, after: $endCursor) {
      nodes { isResolved comments(first: 1) { nodes { databaseId } } }
      pageInfo { hasNextPage endCursor } } } } }`;
  const out = await gh(["api", "graphql", "--paginate", "--slurp", "-f", `query=${query}`, "-F", `owner=${owner}`, "-F", `name=${name}`, "-F", `n=${number}`]);
  const res: Record<number, boolean> = {};
  for (const page of JSON.parse(out) as any[])
    for (const t of page?.data?.repository?.pullRequest?.reviewThreads?.nodes ?? []) {
      const id = t?.comments?.nodes?.[0]?.databaseId;
      if (typeof id === "number") res[id] = !!t.isResolved;
    }
  return res;
}

export async function fetchGithubComments(slug: string, number: number): Promise<GhComments> {
  const base = `repos/${slug}`;
  const [reviewComments, issueComments, reviews, resolved] = await Promise.all([
    paged<GhReviewComment>(`${base}/pulls/${number}/comments?per_page=100`),
    paged<GhIssueComment>(`${base}/issues/${number}/comments?per_page=100`),
    paged<GhReview>(`${base}/pulls/${number}/reviews?per_page=100`),
    resolvedThreads(slug, number).catch(() => ({})), // resolved state is a nicety
  ]);
  return { reviewComments, issueComments, reviews, resolved };
}

const isBot = (u: GhUser | null) => !u || u.type === "Bot" || /\[bot\]$/.test(u.login);
/** "github:<login>"; a bot's login always ends in [bot] (GitHub's own, like Copilot, don't). */
const author = (u: GhUser | null) => `github:${u?.login ?? "ghost"}${u?.type === "Bot" && !/\[bot\]$/.test(u.login) ? "[bot]" : ""}`;
const ms = (t: string | null | undefined) => (t ? Date.parse(t) || Date.now() : Date.now());

function mapped(reviewId: number, kind: string, id: number) {
  return q1<{ thread_id: number; comment_id: number; gh_updated: string | null; gh_resolved: number | null }>(
    "select thread_id, comment_id, gh_updated, gh_resolved from github_comments where review_id = ? and gh_kind = ? and gh_id = ?",
    reviewId,
    kind,
    id,
  );
}

export function insertComment(threadId: number, who: string, body: string, url: string, at: number): number {
  const { lastInsertRowid } = exec(
    "insert into comments (thread_id, author, body, job_id, created_at, url) values (?, ?, ?, null, ?, ?)",
    threadId,
    who,
    body,
    at,
    url,
  );
  exec("update threads set updated_at = max(updated_at, ?) where id = ?", at, threadId);
  return Number(lastInsertRowid);
}

export function remember(reviewId: number, kind: string, id: number, threadId: number, commentId: number, updated: string, resolved: boolean | null) {
  exec(
    "insert into github_comments (review_id, gh_kind, gh_id, thread_id, comment_id, gh_updated, gh_resolved) values (?, ?, ?, ?, ?, ?, ?)",
    reviewId,
    kind,
    id,
    threadId,
    commentId,
    updated,
    resolved === null ? null : Number(resolved),
  );
}

async function newThread(review: ReviewRow, seq: number, at: number, input: Parameters<typeof createThread>[2]): Promise<number> {
  const t = await createThread(review, seq, input);
  exec("update threads set created_at = ?, updated_at = ? where id = ?", at, at, t.id);
  return t.id;
}

/**
 * A thread on lines of the file as it was at `commit` (not one of the review's revisions): the thread keeps that
 * version's blob, so it is carried onto the revision shown like any other thread (on the same code, or outdated with
 * the code it was about). Null when the commit or the file is not here, or the file is not in the change set.
 */
async function threadAtCommit(
  review: ReviewRow,
  seq: number,
  at: number,
  commit: string,
  path: string,
  side: "head" | "base",
  lines: [number, number],
): Promise<number | null> {
  const git = gitFor(review.workdir);
  let at0: string | null = commit;
  if (side === "base") {
    const tip = await githubBaseTip(review);
    at0 = tip ? await git.mergeBase(tip, commit) : null;
    if (!at0) return null;
  }
  const blob = (await git.tryRun(["rev-parse", "--verify", "--quiet", `${at0}:${path}`]))?.trim();
  if (!blob) return null;
  const cs = await changeSetFor(review, revision(review.id, seq));
  if (!cs.byPath.has(path)) return null;
  const text = splitLines(await git.blobText(blob));
  const { lastInsertRowid } = exec(
    `insert into threads (review_id, rev_seq, path, side, blob, line_start, line_end, excerpt, kind, created_at, updated_at)
     values (?, ?, ?, ?, ?, ?, ?, ?, 'comment', ?, ?)`,
    review.id,
    seq,
    path,
    side,
    blob,
    lines[0],
    lines[1],
    text.slice(lines[0] - 1, lines[1]).join("\n"),
    at,
    at,
  );
  return Number(lastInsertRowid);
}

/**
 * A comment of the reviewer's that went out in a review submitted from here (ghreview.ts): match it to the comment
 * here by its review and exact text, and record its GitHub id and link. True when it was one.
 */
function adoptPosted(review: ReviewRow, c: GhReviewComment): boolean {
  if (!c.pull_request_review_id) return false;
  const cands = q<{ comment_id: number; thread_id: number; text: string; path: string | null }>(
    `select p.comment_id, cm.thread_id, p.text, t.path from github_pending p join comments cm on cm.id = p.comment_id join threads t on t.id = cm.thread_id
      where p.review_id = ? and p.state = 'posted' and p.gh_review = ? order by cm.created_at, cm.id`,
    review.id,
    c.pull_request_review_id,
  );
  // by its text (as GitHub may store it: other line endings, no trailing blank lines); else the only one on that file
  const norm = (s: string) => s.replace(/\r\n?/g, "\n").trim();
  const onFile = cands.filter((x) => x.path === c.path);
  const p = cands.find((x) => norm(x.text) === norm(c.body)) ?? (onFile.length === 1 ? onFile[0] : null);
  if (!p) return false;
  exec("update comments set url = ? where id = ?", c.html_url, p.comment_id);
  remember(review.id, "review_comment", c.id, p.thread_id, p.comment_id, c.updated_at, null);
  exec("delete from github_pending where comment_id = ?", p.comment_id);
  return true;
}

const locks = new Map<number, Promise<unknown>>();

/** Mirror the fetched comments into the review. Serialised per review (sync runs from several places). */
export function importGithubComments(review: ReviewRow, data: GhComments): Promise<{ added: number; updated: number }> {
  return locked(review.id, () => doImport(review, data));
}

export async function doImport(review: ReviewRow, data: GhComments): Promise<{ added: number; updated: number }> {
  const revs = revisions(review.id);
  if (!revs.length) return { added: 0, updated: 0 };
  const latest = revs[revs.length - 1].seq;
  // the earliest revision of a commit is the one without local (agent) edits: GitHub's line numbers refer to it
  const revOf = (commit: string) => revs.find((r) => r.head_commit === commit)?.seq ?? null;
  let added = 0;
  let updated = 0;

  const refresh = (kind: string, id: number, body: string, updatedAt: string) => {
    const m = mapped(review.id, kind, id);
    if (!m) return false;
    if (m.gh_updated !== updatedAt) {
      exec("update comments set body = ? where id = ?", body, m.comment_id);
      exec("update github_comments set gh_updated = ? where review_id = ? and gh_kind = ? and gh_id = ?", updatedAt, review.id, kind, id);
      updated++;
    }
    return true;
  };

  // inline review comments (bots' too: a code review bot's comment is what a colleague's reply answers): roots first
  // (oldest first), then replies
  const rc = [...data.reviewComments].sort((a, b) => ms(a.created_at) - ms(b.created_at) || a.id - b.id);
  const ids = new Set(rc.map((c) => c.id));
  const isRoot = (c: GhReviewComment) => !c.in_reply_to_id || !ids.has(c.in_reply_to_id);
  for (const c of [...rc.filter(isRoot), ...rc.filter((c) => !isRoot(c))]) {
    const resolved = isRoot(c) && c.id in data.resolved ? data.resolved[c.id] : null;
    if (refresh("review_comment", c.id, c.body, c.updated_at)) {
      const m = mapped(review.id, "review_comment", c.id)!;
      if (resolved !== null && m.gh_resolved !== Number(resolved)) {
        // resolved on GitHub: also here, unless the session's answer is still waiting for the reviewer to check it
        const comments = q<{ id: number; author: string; body: string; url: string | null }>(
          "select id, author, body, url from comments where thread_id = ? order by id",
          m.thread_id,
        );
        const unchecked =
          resolved &&
          sessionAnsweredLast(
            { id: m.thread_id, status: "open", comments },
            loadAgents().map((a) => a.id),
          );
        if (!unchecked) exec("update threads set status = ? where id = ?", resolved ? "resolved" : "open", m.thread_id);
        exec(
          "update github_comments set gh_resolved = ? where review_id = ? and gh_kind = ? and gh_id = ?",
          Number(resolved),
          review.id,
          "review_comment",
          c.id,
        );
        updated++;
      }
      continue;
    }
    // the reviewer's own comment from a review submitted here: it is already here, now it has its GitHub id
    if (adoptPosted(review, c)) {
      updated++;
      continue;
    }
    const at = ms(c.created_at);
    let threadId: number | null = null;
    if (!isRoot(c)) threadId = mapped(review.id, "review_comment", c.in_reply_to_id!)?.thread_id ?? null;
    else {
      // its replies came in before it (bots' comments used to be skipped): it joins their thread, at the top
      for (const r of rc) {
        if (r.in_reply_to_id !== c.id) continue;
        threadId = mapped(review.id, "review_comment", r.id)?.thread_id ?? null;
        if (threadId !== null) break;
      }
      if (threadId !== null && resolved !== null) exec("update threads set status = ? where id = ?", resolved ? "resolved" : "open", threadId);
    }
    let body = c.body;
    if (threadId === null) {
      const outdated = c.line == null;
      const line = c.line ?? c.original_line;
      const start = (outdated ? c.original_start_line : c.start_line) ?? line;
      const commit = outdated ? c.original_commit_id : c.commit_id;
      const seq = revOf(commit);
      const side = c.side === "LEFT" ? "base" : "head";
      const lines = c.subject_type === "file" || !line ? null : ([Math.min(start!, line), line] as [number, number]);
      try {
        // a commit the review has no revision of (an earlier push): anchored in that commit's version of the file
        threadId =
          (seq === null && lines ? await threadAtCommit(review, latest, at, commit, c.path, side, lines) : null) ??
          (await newThread(review, seq ?? latest, at, lines ? { path: c.path, side, lineStart: lines[0], lineEnd: lines[1] } : { path: c.path, side }));
      } catch {
        // not in this review's change set (e.g. a stacked PR's base moved): keep it, naming where it was
        threadId = await newThread(review, latest, at, {});
        body = `\`${c.path}${line ? `:${line}` : ""}\`\n\n${c.body}`;
      }
      if (resolved) exec("update threads set status = 'resolved' where id = ?", threadId);
    }
    remember(review.id, "review_comment", c.id, threadId, insertComment(threadId, author(c.user), body, c.html_url, at), c.updated_at, resolved);
    added++;
  }

  // conversation comments
  for (const c of data.issueComments) {
    if (isBot(c.user) || !c.body.trim() || refresh("issue_comment", c.id, c.body, c.updated_at)) continue;
    const at = ms(c.created_at);
    const threadId = await newThread(review, latest, at, {});
    remember(review.id, "issue_comment", c.id, threadId, insertComment(threadId, author(c.user), c.body, c.html_url, at), c.updated_at, null);
    added++;
  }

  // review summaries: a body, or a verdict
  const verdict: Record<string, string> = { APPROVED: "**Approved.**", CHANGES_REQUESTED: "**Requested changes.**" };
  for (const r of data.reviews) {
    if (isBot(r.user) || r.state === "PENDING") continue;
    const body = [verdict[r.state], r.body?.trim()].filter(Boolean).join(" ");
    const stamp = r.submitted_at ?? "";
    if (!body || refresh("review", r.id, body, stamp)) continue;
    const at = ms(r.submitted_at);
    const threadId = await newThread(review, latest, at, {});
    remember(review.id, "review", r.id, threadId, insertComment(threadId, author(r.user), body, r.html_url, at), stamp, null);
    added++;
  }

  if (added || updated) publish({ type: "thread", reviewId: review.id, threadId: 0 });
  return { added, updated };
}

/** Run `fn` after the review's earlier imports and posts (so a sync cannot import a reply being posted twice). */
export function locked<T>(reviewId: number, fn: () => Promise<T> | T): Promise<T> {
  const prev = locks.get(reviewId) ?? Promise.resolve();
  const next = prev.catch(() => {}).then(fn);
  locks.set(reviewId, next);
  return next;
}

/**
 * Where a reply to this thread goes on GitHub: inline threads get a reply in the GitHub thread; conversation threads
 * (GitHub has no threading there) get a PR comment, which starts with a quote of the comment it answers.
 */
export function replyTarget(review: ReviewRow, threadId: number): { path: string; inline: boolean; quote: string } {
  if (!review.gh_slug || !review.pr_number) throw new HttpError(400, "This review has no pull request on GitHub");
  // oldest first: an inline thread's first comment is the one GitHub takes replies to (not a reply to it)
  const rows = q<{ gh_kind: string; gh_id: number; comment_id: number }>(
    "select g.gh_kind, g.gh_id, g.comment_id from github_comments g join comments c on c.id = g.comment_id where g.review_id = ? and g.thread_id = ? order by c.created_at, c.id",
    review.id,
    threadId,
  );
  if (!rows.length) throw new HttpError(400, "This thread did not come from GitHub");
  const root = rows.find((r) => r.gh_kind === "review_comment");
  const base = `repos/${review.gh_slug}`;
  if (root) return { path: `${base}/pulls/${review.pr_number}/comments/${root.gh_id}/replies`, inline: true, quote: "" };
  // what it answers: the latest comment there that is not the reviewer's own
  const login = reviewPrefs(review).ghLogin;
  const theirs = rows
    .map((r) => q1<{ author: string; body: string }>("select author, body from comments where id = ?", r.comment_id))
    .filter((c): c is { author: string; body: string } => !!c && c.author !== "me" && c.author !== `github:${login}`);
  const last = theirs[theirs.length - 1]?.body ?? "";
  const line =
    last
      .split("\n")
      .find((l) => l.trim() && !/^\s*>/.test(l))
      ?.trim() ?? "";
  return {
    path: `${base}/issues/${review.pr_number}/comments`,
    inline: false,
    quote: line ? `> ${line.length > 200 ? line.slice(0, 199) + "…" : line}\n\n` : "",
  };
}

/** GitHub's limit on a comment's length. */
const MAX_BODY = 65536;

export function checkReply(text: string) {
  if (!text.trim()) throw new HttpError(400, "empty reply");
  if (text.length > MAX_BODY) throw new HttpError(400, `The reply is ${text.length} characters; GitHub takes ${MAX_BODY} at most.`);
  if (mentionedAgents(text).length || mentionsSession(unquoted(text)))
    throw new HttpError(
      400,
      "This reply mentions an agent or @session, which on GitHub would notify an account of that name. Remove the mention, or reply without posting on GitHub.",
    );
}

/** Post exactly `text`, then record it here as the reviewer's (call inside the review's lock). */
async function post(review: ReviewRow, threadId: number, target: { path: string; inline: boolean }, text: string): Promise<CommentRow> {
  checkReply(text);
  const res = JSON.parse(await gh(["api", "-X", "POST", target.path, "--input", "-"], JSON.stringify({ body: text }))) as {
    id: number;
    html_url: string;
    updated_at: string;
  };
  const commentId = insertComment(threadId, "me", text, res.html_url, Date.now());
  remember(review.id, target.inline ? "review_comment" : "issue_comment", res.id, threadId, commentId, res.updated_at, null);
  // answering on GitHub leaves the thread as it is: resolved stays resolved (as on GitHub)
  publish({ type: "thread", reviewId: review.id, threadId });
  return q1<CommentRow>("select * from comments where id = ?", commentId)!;
}

/**
 * Post the reviewer's reply on GitHub, then record it here as theirs. A conversation reply gets a quote of what it
 * answers in front, unless `verbatim` (the text already is exactly what to post, e.g. an edited draft, quote
 * included). `replacesDraft`: the draft text this reply was edited from, which it then replaces.
 */
export async function postGithubReply(
  review: ReviewRow,
  threadId: number,
  body: string,
  opts: { verbatim?: boolean; replacesDraft?: string } = {},
): Promise<CommentRow> {
  checkReply(body);
  return locked(review.id, async () => {
    const target = replyTarget(review, threadId);
    const c = await post(review, threadId, target, opts.verbatim ? body.trim() : target.quote + body.trim());
    if (opts.replacesDraft !== undefined) exec("delete from github_drafts where thread_id = ? and text = ?", threadId, opts.replacesDraft);
    return c;
  });
}

export interface GithubDraft {
  author: string;
  body: string;
  /** exactly what would be posted */
  text: string;
  created_at: number;
  updated_at: number;
}

/**
 * The developer's session proposes the reply to post on GitHub for a thread. Nothing is posted: the reviewer sees
 * the exact text on the thread and posts it, edits it or discards it. One draft per thread; a new one replaces it.
 */
export function proposeGithubReply(review: ReviewRow, threadId: number, author: string, body: string): { text: string; inline: boolean } {
  const target = replyTarget(review, threadId);
  const text = target.quote + body.trim();
  checkReply(text);
  const at = Date.now();
  exec(
    "insert into github_drafts (thread_id, author, body, text, created_at, updated_at) values (?, ?, ?, ?, ?, ?) on conflict(thread_id) do update set author = excluded.author, body = excluded.body, text = excluded.text, updated_at = excluded.updated_at",
    threadId,
    author,
    body,
    text,
    at,
    at,
  );
  publish({ type: "thread", reviewId: review.id, threadId });
  return { text, inline: target.inline };
}

/** Post a draft as it stands, if it is still the text the reviewer saw (`expected`). */
export function postGithubDraft(review: ReviewRow, threadId: number, expected: string): Promise<CommentRow> {
  return locked(review.id, async () => {
    const d = q1<{ text: string }>("select text from github_drafts where thread_id = ?", threadId);
    if (!d) throw new HttpError(409, "There is no draft to post any more (it was posted or discarded).");
    if (d.text !== expected) throw new HttpError(409, "The draft has changed since you read it: check the new text, then post it.");
    const c = await post(review, threadId, replyTarget(review, threadId), d.text);
    exec("delete from github_drafts where thread_id = ? and text = ?", threadId, d.text);
    return c;
  });
}

export function discardGithubDraft(review: ReviewRow, threadId: number) {
  exec("delete from github_drafts where thread_id = ?", threadId);
  publish({ type: "thread", reviewId: review.id, threadId });
}

/** The thread of a GitHub comment, by its id or its URL (`#discussion_r…`, `#issuecomment-…`, `#pullrequestreview-…`). */
export function threadOfGithubComment(reviewId: number, ref: string | number): number | null {
  const s = String(ref).trim();
  const m = /#discussion_r(\d+)$|#issuecomment-(\d+)$|#pullrequestreview-(\d+)$|^(\d+)$/.exec(s);
  if (!m) return null;
  const [kind, id] = m[1] ? ["review_comment", m[1]] : m[2] ? ["issue_comment", m[2]] : m[3] ? ["review", m[3]] : [null, m[4]];
  const row = kind
    ? q1<{ thread_id: number }>("select thread_id from github_comments where review_id = ? and gh_kind = ? and gh_id = ?", reviewId, kind, Number(id))
    : q1<{ thread_id: number }>("select thread_id from github_comments where review_id = ? and gh_id = ?", reviewId, Number(id));
  return row?.thread_id ?? null;
}

/** Fetch and mirror; never throws (a failed comment sync must not fail the code sync). */
export async function syncGithubComments(review: ReviewRow): Promise<{ added: number; updated: number; error?: string }> {
  if (!review.gh_slug || !review.pr_number) return { added: 0, updated: 0 };
  try {
    const login = await ghViewer();
    if (login && reviewPrefs(review).ghLogin !== login) setReviewPrefs(review, { ghLogin: login });
    return await importGithubComments(review, await fetchGithubComments(review.gh_slug, review.pr_number));
  } catch (e) {
    return { added: 0, updated: 0, error: (e as Error).message.slice(0, 300) };
  }
}

export function githubCommentCount(reviewId: number): number {
  return q<{ n: number }>("select count(*) as n from github_comments where review_id = ?", reviewId)[0]?.n ?? 0;
}
