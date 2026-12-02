// Which review comments are for the developer's own Claude Code session (the "main session" that wrote the code).
// Pure functions, shared by the server (inbox, MCP) and the web UI (so the UI shows exactly what will be sent).
//
//  * A reviewer comment is for the session unless it addresses another agent: comments are for the author by
//    default, as on a pull request. `@session` makes it explicit (also next to an agent mention).
//  * An agent reply is for the session when it contains a hand-off: a paragraph (usually a block quote) starting
//    with `@session`. Read-only agents write one when the reviewer asks for (or approves) a change.

const SESSION_MENTION = /(^|[^\w`])@session\b/i;
const MENTION = /(^|[^\w`])@([A-Za-z][\w-]*(?:\.[\w-]+)*)/g;
const HANDOFF_START = /^\s*(?:>\s*)?(?:\*\*)?@session\b(?:\*\*)?:?/i;

/** The developer's own session (through the MCP tools: `session` inside Claude Code, `agent` elsewhere). */
export const isSessionAuthor = (author: string) => author === "session" || author === "agent";

/** How a comment's author is named to an agent or the session: the reviewer, an agent, or someone on GitHub. */
export function authorLabel(author: string): string {
  if (author === "me") return "reviewer";
  if (author.startsWith("github:")) return `@${author.slice(7)} (on GitHub)`;
  return "@" + author;
}

export function mentionsSession(body: string): boolean {
  return SESSION_MENTION.test(body);
}

/** Who a comment addresses; quoted lines (someone else's words) address no one. */
function mentioned(body: string): string[] {
  const own = body
    .split("\n")
    .filter((l) => !/^\s*>/.test(l))
    .join("\n");
  return [...own.matchAll(MENTION)].map((m) => m[2].toLowerCase());
}

/** The hand-off block of an agent reply (without the leading `@session`), or null. */
export function handoffText(body: string): string | null {
  const lines = body.split("\n");
  const i = lines.findIndex((l) => HANDOFF_START.test(l));
  if (i < 0) return null;
  const quoted = /^\s*>/.test(lines[i]);
  const out: string[] = [];
  for (let j = i; j < lines.length; j++) {
    const l = lines[j];
    if (!quoted) out.push(l);
    else if (/^\s*>/.test(l)) out.push(l.replace(/^\s*> ?/, ""));
    else if (!l.trim() && /^\s*>/.test(lines[j + 1] ?? "")) out.push("");
    else break;
  }
  out[0] = out[0].replace(HANDOFF_START, "").trimStart();
  const text = out.join("\n").trim();
  return text || null;
}

/**
 * What to deliver to the session for this comment, or null if it is not for the session.
 * `agentIds`: the review tool's agents (comments addressed to them are questions for them, not for the session).
 */
export function forSession(author: string, body: string, agentIds: string[], postedToGithub = false): string | null {
  // a reply the reviewer posted on GitHub answers someone there: for the session only when it says @session
  if (author === "me" && postedToGithub) return null;
  if (author === "me") {
    if (mentionsSession(body)) return body.replace(SESSION_MENTION, "$1").trim();
    const ids = new Set(agentIds.map((a) => a.toLowerCase()));
    return mentioned(body).some((m) => ids.has(m)) ? null : body.trim();
  }
  if (isSessionAuthor(author)) return null; // the session's own replies
  return handoffText(body);
}

/** A GitHub review's summary ("Review done", "Approved"): context, not an item to act on by default. */
export const isReviewSummary = (url: string | null | undefined) => /#pullrequestreview-\d+$/.test(url ?? "");

/**
 * A colleague's comment on GitHub that has no reply there from the reviewer yet (posted from here, or written on
 * github.com, or by their session through `gh` under their login).
 */
export function unansweredOnGithub(t: ThreadLike, ghLogin?: string | null): boolean {
  const own = (c: ThreadLike["comments"][number]) => (c.author === "me" && !!c.url) || (!!ghLogin && c.author === `github:${ghLogin}`);
  const theirs = t.comments.filter((c) => c.author.startsWith("github:") && !own(c) && !isReviewSummary(c.url));
  if (!theirs.length) return false;
  const last = Math.max(...theirs.map((c) => c.id));
  return !t.comments.some((c) => c.id > last && own(c));
}

export interface ThreadLike {
  id: number;
  status: string;
  comments: { id: number; author: string; body: string; url?: string | null }[];
}

/**
 * Where a thread stands once the reviewer is done reading:
 *  * queued: it has items for the session that have not been delivered yet;
 *  * github: a GitHub reviewer's comment that the reviewer has not answered or handed over;
 *  * answered: an agent answered without a hand-off and the reviewer has not decided (send, reply or resolve);
 *  * waiting: the reviewer's question to an agent has no answer yet;
 *  * check: the session answered (says what it changed) or left a note: the reviewer checks it, then resolves the
 *    thread or replies to send it back. Only the reviewer resolves threads;
 *  * delivered: everything in it reached the session, which has not answered yet;
 *  * info: nothing to act on (review summaries, the reviewer's own notes on GitHub);
 *  * open: anything else that is still open (e.g. a note to self);
 *  * resolved.
 */
export type ThreadState = "queued" | "github" | "answered" | "waiting" | "check" | "delivered" | "info" | "open" | "resolved";
export const THREAD_STATES: ThreadState[] = ["queued", "github", "answered", "waiting", "check", "delivered", "info", "open", "resolved"];

/**
 * The session has answered the latest request for it (or left a note): its last comment comes after the last item
 * for it. Replies the reviewer posts on GitHub and other comments that are not for the session don't change that.
 */
export function sessionAnsweredLast(t: ThreadLike, agentIds: string[]): boolean {
  const lastSession = Math.max(0, ...t.comments.filter((c) => isSessionAuthor(c.author)).map((c) => c.id));
  const lastItem = Math.max(0, ...t.comments.filter((c) => forSession(c.author, c.body, agentIds, !!c.url)).map((c) => c.id));
  return lastSession > lastItem;
}

export function classifyThread(t: ThreadLike, agentIds: string[], delivered: number, ghLogin?: string | null): { state: ThreadState; items: number[]; undelivered: number[] } {
  const items = t.comments.filter((c) => forSession(c.author, c.body, agentIds, !!c.url)).map((c) => c.id);
  const undelivered = items.filter((id) => id > delivered);
  const res = (state: ThreadState) => ({ state, items, undelivered });
  if (t.status !== "open") return res("resolved");
  if (undelivered.length) return res("queued");
  const own = (a: string) => a === "me" || (!!ghLogin && a === `github:${ghLogin}`);
  const lastOwn = Math.max(0, ...t.comments.filter((c) => own(c.author)).map((c) => c.id));
  const after = t.comments.filter((c) => c.id > lastOwn);
  if (after.some((c) => c.author.startsWith("github:") && !own(c.author) && !isReviewSummary(c.url))) return res("github");
  const isAgent = (a: string) => a !== "me" && !isSessionAuthor(a) && !a.startsWith("github:");
  const ids = new Set(agentIds.map((a) => a.toLowerCase()));
  const answeredBySession = sessionAnsweredLast(t, agentIds);
  if (answeredBySession) {
    // unless the reviewer has since taken it up with a review agent (then it is that conversation's turn)
    const lastSession = Math.max(...t.comments.filter((c) => isSessionAuthor(c.author)).map((c) => c.id));
    const agentTalk = t.comments.some((c) => c.id > lastSession && (isAgent(c.author) || (c.author === "me" && mentioned(c.body).some((m) => ids.has(m)))));
    if (!agentTalk) return res("check");
  } else if (items.length) return res("delivered");
  const last = t.comments[t.comments.length - 1];
  if (!last) return res("open");
  if (isAgent(last.author)) return res("answered");
  if (last.author === "me" && mentioned(last.body).some((m) => ids.has(m))) return res("waiting");
  if (t.comments.every((c) => isReviewSummary(c.url) || own(c.author))) return res("info");
  return res("open");
}
