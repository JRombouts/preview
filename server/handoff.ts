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
  // a reply the reviewer posted on GitHub (or put in their GitHub review) answers someone there: for the session
  // only when it says @session
  if (author === "me" && postedToGithub) return null;
  if (author === "me") {
    if (mentionsSession(body)) return body.replace(SESSION_MENTION, "$1").trim();
    const ids = new Set(agentIds.map((a) => a.toLowerCase()));
    return mentioned(body).some((m) => ids.has(m)) ? null : body.trim();
  }
  if (isSessionAuthor(author)) return null; // the session's own replies
  return handoffText(body);
}

const TOUR_START = /^\s*<!--\s*tour\s*-->\s*$/i;
const TOUR_END = /^\s*<!--\s*\/\s*tour\s*-->\s*$/i;
// "3. `path:line` — what to look at" (or path:from-to; numbered or bulleted; any dash or a colon before the note)
const TOUR_STOP = /^\s*(?:\d+[.)]|[-*])\s+`([^`\s]+?):(\d+)(?:[-–](\d+))?`\s*(?:[—–:-]\s*)?(.*)$/;

export interface TourStop {
  path: string;
  line: number;
  /** last line of the stop (the same as `line` for one line) */
  end: number;
  /** what to look at there (Markdown) */
  note: string;
}

/**
 * A guided tour in an agent's reply: the stops listed between `<!-- tour -->` and `<!-- /tour -->` (or the end), one
 * per line as "1. `path:line` — note" (a note may go on over the next lines). Null when there is none.
 */
export function tourOf(body: string): { before: string; stops: TourStop[]; after: string } | null {
  const lines = body.split("\n");
  const i = lines.findIndex((l) => TOUR_START.test(l));
  if (i < 0) return null;
  const j = lines.findIndex((l, k) => k > i && TOUR_END.test(l));
  const stops: TourStop[] = [];
  for (const l of lines.slice(i + 1, j < 0 ? undefined : j)) {
    const m = TOUR_STOP.exec(l);
    if (m) {
      const line = Number(m[2]);
      stops.push({ path: m[1].replace(/^\.\//, ""), line, end: Math.max(line, Number(m[3] ?? line)), note: m[4].trim() });
    } else if (l.trim() && stops.length) stops[stops.length - 1].note += (stops[stops.length - 1].note ? " " : "") + l.trim();
  }
  if (!stops.length) return null;
  return {
    before: lines.slice(0, i).join("\n").trim(),
    stops,
    after:
      j < 0
        ? ""
        : lines
            .slice(j + 1)
            .join("\n")
            .trim(),
  };
}

const DRAFT_START = /^\s*<!--\s*github[- ]draft\s*-->\s*$/i;
const DRAFT_END = /^\s*<!--\s*\/\s*github[- ]draft\s*-->\s*$/i;

/**
 * A review agent's draft of a comment for GitHub (agents can't post there): the text after a line
 * `<!-- github-draft -->` (to `<!-- /github-draft -->` or the end). `before`: the rest of the reply, for the reviewer.
 */
export function githubDraftOf(body: string): { before: string; draft: string; after: string } | null {
  const lines = body.split("\n");
  const i = lines.findIndex((l) => DRAFT_START.test(l));
  if (i < 0) return null;
  const j = lines.findIndex((l, k) => k > i && DRAFT_END.test(l));
  const draft = lines
    .slice(i + 1, j < 0 ? undefined : j)
    .join("\n")
    .trim();
  if (!draft) return null;
  return {
    before: lines.slice(0, i).join("\n").trim(),
    draft,
    after:
      j < 0
        ? ""
        : lines
            .slice(j + 1)
            .join("\n")
            .trim(),
  };
}

/**
 * The part of an agent's reply meant for GitHub when it wrote no draft marker: what follows its first horizontal
 * rule ("copy everything below the line"), else all of it. Only ever a starting point the reviewer edits.
 */
export function githubTextGuess(body: string): string {
  const lines = body.split("\n");
  let fence = false;
  for (let i = 0; i < lines.length; i++) {
    if (/^\s*(```|~~~)/.test(lines[i])) fence = !fence;
    if (!fence && /^\s*([-*_])(\s*\1){2,}\s*$/.test(lines[i]) && (i === 0 || !lines[i - 1].trim())) {
      const rest = lines
        .slice(i + 1)
        .join("\n")
        .trim();
      if (rest) return rest;
    }
  }
  return body.trim();
}

/** A GitHub review's summary ("Review done", "Approved"): context, not an item to act on by default. */
export const isReviewSummary = (url: string | null | undefined) => /#pullrequestreview-\d+$/.test(url ?? "");

/** A bot on GitHub (a code review bot such as Codex): its comments are context, not a colleague waiting for a reply. */
export const isBotAuthor = (author: string) => author.startsWith("github:") && /\[bot\]$/.test(author);

/**
 * Whether the reviewer's comments go into their GitHub review (posted when they submit it) rather than to the
 * developer's session: their choice for the review, else yes on a colleague's open pull request (someone else is its
 * author), no on their own (their session wrote it). Not known whose it is yet (until the next sync): no, so a
 * comment for the session never waits unseen in a review.
 */
export function githubReviewMode(o: { hasPr: boolean; prAuthor?: string | null; ghLogin?: string | null; prState?: string | null; pref?: boolean }): boolean {
  if (!o.hasPr) return false;
  if (typeof o.pref === "boolean") return o.pref;
  if (o.prState === "MERGED" || o.prState === "CLOSED") return false;
  return !!o.prAuthor && !!o.ghLogin && o.prAuthor.toLowerCase() !== o.ghLogin.toLowerCase();
}

/** The reviewer's comment goes (or went) to GitHub: posted there, or waiting in their GitHub review. */
export const toGithub = (c: { url?: string | null; gh_pending?: string | null }) => !!c.url || !!c.gh_pending;

/**
 * A colleague's comment on GitHub that has no reply there from the reviewer yet (posted from here, or written on
 * github.com, or by their session through `gh` under their login).
 */
export function unansweredOnGithub(t: ThreadLike, ghLogin?: string | null): boolean {
  const own = (c: ThreadLike["comments"][number]) => (c.author === "me" && !!c.url) || (!!ghLogin && c.author === `github:${ghLogin}`);
  const theirs = t.comments.filter((c) => c.author.startsWith("github:") && !own(c) && !isReviewSummary(c.url) && !isBotAuthor(c.author));
  if (!theirs.length) return false;
  const last = Math.max(...theirs.map((c) => c.id));
  return !t.comments.some((c) => c.id > last && own(c));
}

export interface ThreadLike {
  id: number;
  status: string;
  /** gh_pending: the reviewer's comment is in their GitHub review, not submitted yet ("pending"), or just submitted */
  comments: { id: number; author: string; body: string; url?: string | null; gh_pending?: string | null }[];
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
  const lastItem = Math.max(0, ...t.comments.filter((c) => forSession(c.author, c.body, agentIds, toGithub(c))).map((c) => c.id));
  return lastSession > lastItem;
}

export function classifyThread(
  t: ThreadLike,
  agentIds: string[],
  delivered: number,
  ghLogin?: string | null,
): { state: ThreadState; items: number[]; undelivered: number[] } {
  const items = t.comments.filter((c) => forSession(c.author, c.body, agentIds, toGithub(c))).map((c) => c.id);
  const undelivered = items.filter((id) => id > delivered);
  const res = (state: ThreadState) => ({ state, items, undelivered });
  if (t.status !== "open") return res("resolved");
  if (undelivered.length) return res("queued");
  const own = (a: string) => a === "me" || (!!ghLogin && a === `github:${ghLogin}`);
  const lastOwn = Math.max(0, ...t.comments.filter((c) => own(c.author)).map((c) => c.id));
  const after = t.comments.filter((c) => c.id > lastOwn);
  if (after.some((c) => c.author.startsWith("github:") && !own(c.author) && !isReviewSummary(c.url) && !isBotAuthor(c.author))) return res("github");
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
  // (the reviewer's comments still pending in their GitHub review are not "information": they are open work)
  if (t.comments.every((c) => isReviewSummary(c.url) || (own(c.author) && !c.gh_pending) || isBotAuthor(c.author))) return res("info");
  return res("open");
}
