import { useEffect, useMemo, useRef, useState } from "react";
import { Markdown } from "./Markdown";
import { useMentions } from "./Mentions";
import {
  ComposerTarget,
  deliveredToTarget,
  discardDraft,
  editComment,
  gotoRevision,
  postDraft,
  reply,
  setCommentPending,
  setCompare,
  setGhNoReply,
  setState,
  setThreadStatus,
  submitComment,
  draftAsReviewSummary,
  useReviewMode,
  useStore,
} from "../store";
import { api } from "../api";
import type { Agent, Comment, Job, Thread } from "../types";
import { gotoFile } from "../nav";
import { startTour } from "../tour";
import {
  forSession,
  githubDraftOf,
  githubTextGuess,
  tourOf,
  isSessionAuthor,
  sessionAnsweredLast,
  toGithub as goesToGithub,
  unansweredOnGithub,
} from "../../../server/handoff";

function ago(t: number) {
  const s = Math.round((Date.now() - t) / 1000);
  if (s < 60) return `${s}s ago`;
  if (s < 3600) return `${Math.round(s / 60)}m ago`;
  if (s < 86400) return `${Math.round(s / 3600)}h ago`;
  return new Date(t).toLocaleDateString();
}

export function AgentChip({ id, agents, url }: { id: string; agents: Agent[]; url?: string | null }) {
  if (id === "me")
    return url ? (
      <span className="author me">
        you{" "}
        <a className="gh-tag" href={url} target="_blank" rel="noreferrer" title="Posted on GitHub: open it there">
          on GitHub ↗
        </a>
      </span>
    ) : (
      <span className="author me">you</span>
    );
  if (id.startsWith("github:"))
    return (
      <span className="author gh">
        {id.slice(7)}{" "}
        {url ? (
          <a className="gh-tag" href={url} target="_blank" rel="noreferrer" title="Open on GitHub">
            GitHub ↗
          </a>
        ) : (
          <span className="gh-tag">GitHub</span>
        )}
      </span>
    );
  const a = agents.find((x) => x.id === id);
  return (
    <span className="author agent" style={{ ["--agent" as string]: a?.color ?? "var(--accent)" }}>
      @{id}
    </span>
  );
}

function JobStatus({ job }: { job: Job }) {
  const rev = useStore((s) => s.rev);
  const [open, setOpen] = useState(false);
  if (job.status === "done" && !job.rev_after) return null;
  if (job.status === "done" && job.rev_after) {
    return (
      <div className="job done">
        <span>✎ Edited files → r{job.rev_after}</span>
        {rev !== job.rev_after ? (
          <button className="mini" onClick={() => void gotoRevision(job.rev_after!, job.rev_before ?? job.rev_after! - 1)}>
            View the edit (r{job.rev_before}→r{job.rev_after})
          </button>
        ) : (
          <button className="mini" onClick={() => void setCompare(job.rev_before ?? job.rev_after! - 1)}>
            Show only this edit
          </button>
        )}
      </div>
    );
  }
  const live = job.status === "queued" || job.status === "running";
  return (
    <div className={`job ${job.status}`}>
      <div className="job-head">
        {live && <span className="spinner" />}
        <span>
          @{job.agent} {job.status === "queued" ? "queued" : job.status === "running" ? "working…" : job.status}
        </span>
        {job.activity.length > 0 && (
          <button className="mini" onClick={() => setOpen(!open)}>
            {open ? "hide" : `${job.activity.length} steps`}
          </button>
        )}
        {live && (
          <button className="mini danger" onClick={() => void api.cancelJob(job.id)}>
            cancel
          </button>
        )}
      </div>
      {(open || live) && job.activity.length > 0 && (
        <ul className="activity">
          {(open ? job.activity : job.activity.slice(-3)).map((a, i) => (
            <li key={i}>{a}</li>
          ))}
        </ul>
      )}
      {job.status === "error" && job.error && <div className="err">{job.error.slice(0, 400)}</div>}
    </div>
  );
}

/** A review agent (not the reviewer, GitHub, or the developer's session). */
const isAgentAuthor = (a: string) => a !== "me" && !a.startsWith("github:") && !isSessionAuthor(a);

/**
 * An agent's reply. Agents never post on GitHub: when asked for a comment there, they end their reply with a draft
 * (after `<!-- github-draft -->`), which the reviewer adds to their own GitHub review, edits first, or makes the
 * review's summary. Any other reply on a PR can be the starting point of one ("Add to your GitHub review…" opens it
 * in the editor first).
 */
function AgentBody({ thread, c, onEditForGithub }: { thread: Thread; c: Comment; onEditForGithub: (text: string) => void }) {
  const hasPr = useStore((s) => !!s.review?.pr_number);
  const following = useStore((s) => (s.tour?.commentId === c.id ? s.tour : null));
  const tour = tourOf(c.body);
  if (tour) {
    const list = tour.stops.map((st, i) => `${i + 1}. \`${st.path}:${st.line}${st.end > st.line ? `-${st.end}` : ""}\` — ${st.note}`).join("\n");
    return (
      <>
        {tour.before && <Markdown text={tour.before} />}
        <div className="tour-card">
          <div className="tour-card-head">
            <span className="tag">guided tour · {tour.stops.length} stops</span>
            <span className="spacer" />
            {following ? (
              <span className="muted small">
                following: stop {following.index + 1} of {following.stops.length}
              </span>
            ) : (
              <button
                className="mini primary"
                title="Go through the stops one by one: F next, Shift+F back, Esc to end"
                onClick={() => startTour(thread.id, c, tour.stops)}
              >
                Start tour ▸
              </button>
            )}
          </div>
          <Markdown text={list} />
        </div>
        {tour.after && <Markdown text={tour.after} />}
      </>
    );
  }
  const d = githubDraftOf(c.body);
  if (!d)
    return (
      <>
        <Markdown text={c.body} />
        {hasPr && (
          <div className="in-review small">
            <button
              className="mini"
              title="Opens this reply in the editor as your comment (only the part below its divider line, if it has one): check and edit it, then add it to your review. It goes to GitHub when you submit the review."
              onClick={() => onEditForGithub(githubTextGuess(c.body))}
            >
              Add to your GitHub review…
            </button>
          </div>
        )}
      </>
    );
  // already taken: the reviewer's comment with this text, after this reply
  const taken = thread.comments.find((x) => x.author === "me" && x.id > c.id && x.body.trim() === d.draft);
  return (
    <>
      {d.before && <Markdown text={d.before} />}
      <div className="gh-draft agent-draft">
        <div className="gh-draft-head">
          <span className="tag">draft for your GitHub review</span>
          <span className="spacer" />
          {taken && <span className="muted small">{taken.url ? "posted on GitHub ✓" : "added to your review ✓"}</span>}
        </div>
        <div className="gh-draft-body">
          <Markdown text={d.draft} />
        </div>
        {!taken && hasPr && (
          <div className="gh-draft-foot">
            <span className="spacer" />
            <button className="mini ghost" title="Make it the summary of your review (next to the verdict)" onClick={() => void draftAsReviewSummary(d.draft)}>
              Use as summary
            </button>
            <button className="mini ghost" onClick={() => onEditForGithub(d.draft)}>
              Edit first…
            </button>
            <button
              className="mini primary"
              title="Pending in your review as your comment: it goes to GitHub when you submit the review"
              onClick={() => void reply(thread.id, d.draft, undefined, false, { github_review: true })}
            >
              Add to your GitHub review
            </button>
          </div>
        )}
      </div>
      {d.after && <Markdown text={d.after} />}
    </>
  );
}

/**
 * The reviewer's comment and their GitHub review: pending in it (edit it, or take it out: it stays here), just
 * submitted, or (in review mode) one click to add it.
 */
function InReview({ thread, c, reviewMode, onEdit, editing }: { thread: Thread; c: Comment; reviewMode: boolean; onEdit: () => void; editing: boolean }) {
  const agents = useStore((s) => s.agents);
  if (c.author !== "me" || editing) return null;
  if (c.gh_pending === "pending")
    return (
      <div className="in-review small">
        <span className="tag pending" title="It goes to GitHub when you submit your review (Finish your review, top right)">
          pending · your GitHub review
        </span>
        {c.gh_error && (
          <span className="err ellipsis" title={c.gh_error}>
            not posted last time: {c.gh_error}
          </span>
        )}
        <span className="spacer" />
        <button className="mini ghost" onClick={onEdit}>
          Edit
        </button>
        <button className="mini ghost" title="Keep it here only" onClick={() => void setCommentPending(c.id, false)}>
          Remove from review
        </button>
      </div>
    );
  if (c.gh_pending === "posted")
    return (
      <div className="in-review small">
        <span className="tag">submitted · finding it on GitHub…</span>
      </div>
    );
  if (!reviewMode || c.url || thread.kind === "explain") return null;
  // a question for an agent or the session stays here
  const own = c.body
    .split("\n")
    .filter((l) => !/^\s*>/.test(l))
    .join("\n");
  if ([...agents.map((a) => a.id), "session"].some((id) => new RegExp(`(^|[^\\w])@${id}\\b`, "i").test(own))) return null;
  return (
    <div className="in-review small">
      <button className="mini ghost" title="It goes to GitHub with your review when you submit it" onClick={() => void setCommentPending(c.id, true)}>
        Add to your GitHub review
      </button>
    </div>
  );
}

/** Whether a comment goes to the developer's own session, and whether it has been delivered. */
function SessionRoute({ thread, c }: { thread: Thread; c: Thread["comments"][number] }) {
  const agents = useStore((s) => s.agents);
  const sessions = useStore((s) => s.sessions);
  const linked = sessions?.sessions ?? [];
  if (!linked.length || thread.status !== "open") return null;
  const target = linked.find((x) => x.current) ?? linked[0];
  const text = forSession(
    c.author,
    c.body,
    agents.map((a) => a.id),
    goesToGithub(c),
  );
  if (text) {
    const delivered = deliveredToTarget(sessions) >= c.id;
    return (
      <div
        className={`route small ${delivered ? "done" : ""}`}
        title={delivered ? "Your session has received this" : "Your session gets this with its next prompt (hook) or when it reads the review (MCP)"}
      >
        {delivered ? "✓ delivered to" : "→ queued for"} your session «{target.title}»{c.author !== "me" ? " (hand-off)" : ""}
      </div>
    );
  }
  const later = thread.comments.filter((x) => x.id > c.id);
  // a GitHub reviewer's comment: one click to hand it to the session, quoted (it does not go there by itself)
  if (c.author.startsWith("github:")) {
    const pending = pendingGithub(thread, sessions?.prefs.ghLogin);
    if (!pending.length || pending[pending.length - 1].id !== c.id) return null; // once, under the last one
    return (
      <button
        className="mini route-btn"
        title="Ask your session to address this comment (quoted)"
        onClick={() => void reply(thread.id, githubHandoff(pending))}
      >
        Send to your session «{target.title}»
      </button>
    );
  }
  // an agent's answer without a hand-off: one click to send what it proposed
  if (c.author !== "me" && !isSessionAuthor(c.author) && !later.some((x) => x.author === "me" || isSessionAuthor(x.author))) {
    return (
      <button
        className="mini route-btn"
        title="Ask your session to make the change proposed here"
        onClick={() => void reply(thread.id, "@session Please make the change proposed above.")}
      >
        Send to your session «{target.title}»
      </button>
    );
  }
  return null;
}

/** A review's summary on GitHub ("Review done", "Approved"): context, not an item to act on by default. */
export const isReviewSummary = (c: Comment) => /#pullrequestreview-\d+$/.test(c.url ?? "");

/**
 * GitHub comments in an open thread that the reviewer has not acted on yet (none after the reviewer's last word),
 * leaving out the reviewer's own comments there (`me`: their GitHub login).
 */
export function pendingGithub(thread: Thread, me?: string): Comment[] {
  if (thread.status !== "open") return [];
  const lastMine = Math.max(0, ...thread.comments.filter((c) => c.author === "me" || (me && c.author === `github:${me}`)).map((c) => c.id));
  return thread.comments.filter((c) => c.id > lastMine && c.author.startsWith("github:") && c.author !== `github:${me}`);
}

/** The reviewer's hand-off of GitHub comments to the session: self-contained (the comments are quoted). */
export function githubHandoff(cs: Comment[]): string {
  const who = [...new Set(cs.map((c) => "@" + c.author.slice(7)))].join(", ");
  const quote = (b: string) =>
    b
      .trim()
      .split("\n")
      .map((l) => "> " + l)
      .join("\n");
  return `@session Please address ${cs.length === 1 ? "this review comment" : "these review comments"} from ${who} (GitHub):\n\n${cs.map((c) => quote(c.body)).join("\n>\n")}\n\nThen propose your reply to ${who} with draft_github_reply (I post it).`;
}

/** The reviewer has replied on GitHub since the session's draft was written: posting it would be a second reply. */
export function draftStale(thread: Thread, ghLogin?: string | null): boolean {
  const d = thread.github_draft;
  if (!d) return false;
  return thread.comments.some((c) => ((c.author === "me" && !!c.url) || (!!ghLogin && c.author === `github:${ghLogin}`)) && c.created_at > d.updated_at);
}

/** The session's proposed reply for GitHub, exactly as it would be posted: post it, edit it, or discard it. */
function GithubDraft({ thread, onEdit }: { thread: Thread; onEdit: () => void }) {
  const d = thread.github_draft!;
  const login = useStore((s) => s.sessions?.prefs.ghLogin) ?? null;
  const [source, setSource] = useState(false);
  const [busy, setBusy] = useState(false);
  const stale = draftStale(thread, login);
  const run = async (f: () => Promise<void>) => {
    setBusy(true);
    try {
      await f();
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className={`gh-draft ${stale ? "stale" : ""}`}>
      <div className="gh-draft-head">
        <span className="tag">draft for GitHub</span>
        <span className="muted small">
          by {d.author === "session" || d.author === "agent" ? "your session" : "@" + d.author} · {ago(d.updated_at)} · not posted
        </span>
        <span className="spacer" />
        <button
          className="mini ghost"
          title={source ? "Show it as GitHub renders it" : "Show the exact text that would be posted"}
          onClick={() => setSource(!source)}
        >
          {source ? "Preview" : "Source"}
        </button>
      </div>
      <div className="muted small">
        {d.inline
          ? "A reply in this comment's thread on GitHub"
          : "A new comment on the pull request's conversation (GitHub has no replies there), quoting what it answers"}
        {login ? `, as @${login}` : ""}, exactly this:
      </div>
      {stale && <div className="err small">You have replied on GitHub since your session wrote this: posting it would be a second reply.</div>}
      <div className="gh-draft-body">{source ? <pre className="gh-draft-src">{d.text}</pre> : <Markdown text={d.text} breaks />}</div>
      <div className="gh-draft-foot">
        <span className="spacer" />
        <button
          className="mini ghost"
          disabled={busy}
          title="Drop the draft (your session can propose another)"
          onClick={() => void run(() => discardDraft(thread.id))}
        >
          Discard
        </button>
        <button className="mini" disabled={busy} title="Change it before posting (posted exactly as you leave it)" onClick={onEdit}>
          Edit…
        </button>
        <button
          className={`mini ${stale ? "" : "primary"}`}
          disabled={busy}
          title="Post exactly the text shown, as yourself"
          onClick={() => void run(() => postDraft(thread.id, d.text))}
        >
          {busy ? "Posting…" : stale ? "Post anyway" : `Post on GitHub${login ? ` as @${login}` : ""}`}
        </button>
      </div>
    </div>
  );
}

/** The last "Go to" request handled: each scrolls one view, once (not again when a thread remounts). */
let focusHandled = 0;

/** `where`: the view this copy of the thread is in, for "Go to" requests aimed at it. */
export function ThreadView({ thread, compact = false, where: place }: { thread: Thread; compact?: boolean; where?: "diff" | "threads" }) {
  const agents = useStore((s) => s.agents);
  const jobs = useStore((s) => s.jobs);
  const [replying, setReplying] = useState(false);
  // resolved threads fold, unless the session has drafted a reply for GitHub in them
  const drafted = !!thread.github_draft;
  const [collapsed, setCollapsed] = useState(thread.status === "resolved" && !drafted);
  useEffect(() => setCollapsed(thread.status === "resolved" && !drafted), [thread.status, drafted]);
  const [editingDraft, setEditingDraft] = useState(false);
  const [editing, setEditing] = useState<number | null>(null);
  // an agent's text, being turned into the reviewer's comment for their GitHub review
  const [forGithub, setForGithub] = useState<string | null>(null);
  // "Go to" from Next steps: scroll this thread fully into view and flash it
  const box = useRef<HTMLDivElement>(null);
  const focus = useStore((s) => (s.focusThread?.id === thread.id && s.focusThread.where === place ? s.focusThread : null));
  const [flash, setFlash] = useState(false);
  useEffect(() => {
    if (!focus || focus.nonce === focusHandled || Date.now() - focus.nonce > 3000) return;
    setCollapsed(false);
    setFlash(true);
    let settle = 0;
    const raf = requestAnimationFrame(() => {
      focusHandled = focus.nonce;
      box.current?.scrollIntoView({ block: "start" });
      // once more after the rows around it have been measured (a file that just loaded shifts it)
      settle = window.setTimeout(() => box.current?.isConnected && box.current.scrollIntoView({ block: "start" }), 250);
    });
    return () => {
      cancelAnimationFrame(raf);
      clearTimeout(settle);
    };
    // once per "Go to" (its nonce), not again when the thread re-renders
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [focus?.nonce]);
  useEffect(() => {
    if (!flash) return;
    const t = setTimeout(() => setFlash(false), 1800);
    return () => clearTimeout(t);
  }, [flash]);
  const threadJobs = thread.jobs.map((j) => jobs.get(j.id)).filter(Boolean) as Job[];
  // the session answered last: the reviewer checks it, then resolves, or replies to the session (not to an agent)
  const sessionAnswered =
    thread.status === "open" &&
    sessionAnsweredLast(
      thread,
      agents.map((a) => a.id),
    );
  const lastAgent = sessionAnswered
    ? undefined
    : [...thread.comments].reverse().find((c) => c.author !== "me" && !isSessionAuthor(c.author) && !c.author.startsWith("github:"))?.author;
  const sessions = useStore((s) => s.sessions);
  const fromGithub = thread.comments.some((c) => c.author.startsWith("github:"));
  // comments go into the reviewer's GitHub review (posted when they submit it) instead of straight to GitHub
  const reviewMode = useReviewMode();
  // resolved here, but the colleague on GitHub has had no reply there yet
  const answerOnGithub =
    thread.status === "resolved" && !(sessions?.prefs.ghNoReply ?? []).includes(thread.id) && unansweredOnGithub(thread, sessions?.prefs.ghLogin);
  const [githubFirst, setGithubFirst] = useState(false);

  const where = thread.path ? `${thread.path}${thread.line_start ? `:${thread.anchor?.lineStart ?? thread.line_start}` : ""}` : "change set";
  return (
    <div ref={box} className={`thread ${thread.status} ${thread.kind} ${flash ? "flash" : ""}`} onClick={(e) => e.stopPropagation()}>
      <div className="thread-head">
        <button className="mini ghost" onClick={() => setCollapsed(!collapsed)} title={collapsed ? "Expand" : "Collapse"}>
          {collapsed ? "▸" : "▾"}
        </button>
        {compact && thread.path && (
          <a className="where" title={where} onClick={() => gotoFile(thread.anchor?.path ?? thread.path!, thread.anchor?.line, thread.anchor?.side)}>
            {/* the file and line always show; a long directory gives way */}
            <span className="wd">{where.slice(0, where.lastIndexOf("/", where.indexOf(":") >>> 0) + 1)}</span>
            <span className="wf">{where.slice(where.lastIndexOf("/", where.indexOf(":") >>> 0) + 1)}</span>
          </a>
        )}
        {thread.kind === "explain" && <span className="tag">explain</span>}
        {thread.outdated && (
          <span className="tag warn" title="The code this comment refers to has changed">
            outdated
          </span>
        )}
        <span className="muted">r{thread.rev_seq}</span>
        {collapsed && <span className="muted ellipsis">{thread.comments[thread.comments.length - 1]?.body.slice(0, 80)}</span>}
        <span className="spacer" />
        {drafted && collapsed && (
          <span className="tag" title="Your session has drafted a reply for GitHub: expand to see it">
            draft for GitHub
          </span>
        )}
        {answerOnGithub && !drafted && (
          <>
            <button className="mini ghost" title="The GitHub comment needs no reply there" onClick={() => void setGhNoReply(thread.id, true)}>
              No reply needed
            </button>
            <button
              className="mini primary"
              title="Reply to the comment on GitHub (as yourself)"
              onClick={() => {
                setCollapsed(false);
                setGithubFirst(true);
                setReplying(true);
              }}
            >
              Answer on GitHub
            </button>
          </>
        )}
        {thread.status === "open" ? (
          <button
            className={`mini ${sessionAnswered ? "primary" : ""}`}
            title={sessionAnswered ? "Your session says this is done: resolve it once you've checked the change" : undefined}
            onClick={() => void setThreadStatus(thread.id, "resolved")}
          >
            {sessionAnswered ? "Checked: resolve" : "Resolve"}
          </button>
        ) : (
          <button className="mini" onClick={() => void setThreadStatus(thread.id, "open")}>
            Reopen
          </button>
        )}
      </div>
      {!collapsed && (
        <>
          {thread.outdated && thread.excerpt && <pre className="excerpt">{thread.excerpt}</pre>}
          {thread.comments.map((c) => (
            <div key={c.id} className={`comment ${c.author === "me" ? "mine" : c.author.startsWith("github:") ? "gh" : "bot"}`}>
              <div className="comment-head">
                <AgentChip id={c.author} agents={agents} url={c.url} />
                <span className="muted">{ago(c.created_at)}</span>
              </div>
              {c.author === "me" && thread.kind === "explain" ? (
                <div className="muted small">{c.body.replace(/^@\S+\s+/, "").slice(0, 160)}…</div>
              ) : editing === c.id ? (
                <Composer
                  target={null}
                  initial={c.body}
                  review={false}
                  submitLabel="Save"
                  hint="Still pending: change it before your review goes to GitHub"
                  onCancel={() => setEditing(null)}
                  onSubmit={async (body) => {
                    if (await editComment(c.id, body)) setEditing(null);
                  }}
                />
              ) : isAgentAuthor(c.author) ? (
                <AgentBody thread={thread} c={c} onEditForGithub={(text) => (setReplying(false), setForGithub(text))} />
              ) : (
                <Markdown text={c.body} breaks={!!c.url} />
              )}
              <InReview thread={thread} c={c} reviewMode={reviewMode} onEdit={() => setEditing(c.id)} editing={editing === c.id} />
              <SessionRoute thread={thread} c={c} />
            </div>
          ))}
          {threadJobs.map((j) => (
            <JobStatus key={j.id} job={j} />
          ))}
          {thread.github_draft &&
            (editingDraft ? (
              <Composer
                target={null}
                hint="Your session's draft for GitHub: posted exactly as you leave it (untick to send it to your session as a comment instead)"
                initial={thread.github_draft.text}
                review={false}
                github={{ login: sessions?.prefs.ghLogin ?? null, checked: true }}
                onCancel={() => setEditingDraft(false)}
                onSubmit={async (body, mode, github) => {
                  await reply(thread.id, body, mode, github, github ? { verbatim: true, replacesDraft: thread.github_draft!.text } : {});
                  setEditingDraft(false);
                }}
              />
            ) : (
              <GithubDraft thread={thread} onEdit={() => setEditingDraft(true)} />
            ))}
          {forGithub !== null ? (
            <Composer
              target={null}
              initial={forGithub}
              review={true}
              hint="Your comment, from the agent's reply: check and edit it, then Add to review. Nothing goes to GitHub until you submit your review (Finish your review, top right)."
              onCancel={() => setForGithub(null)}
              onSubmit={async (body, mode, github, inReview) => {
                await reply(thread.id, body, mode, github, inReview ? { github_review: true } : {});
                setForGithub(null);
              }}
            />
          ) : replying ? (
            <Composer
              target={null}
              initial={lastAgent ? `@${lastAgent} ` : ""}
              // in review mode a reply goes into the GitHub review (posted with it), not straight to GitHub; a
              // conversation with an agent here stays here unless the reviewer ticks the box
              github={fromGithub && !reviewMode ? { login: sessions?.prefs.ghLogin ?? null, checked: githubFirst } : undefined}
              reviewDefault={fromGithub || !thread.comments.some((c) => c.author !== "me" && !c.author.startsWith("github:"))}
              onCancel={() => {
                setReplying(false);
                setGithubFirst(false);
              }}
              onSubmit={async (body, mode, github, inReview) => {
                await reply(thread.id, body, mode, github, inReview ? { github_review: true } : {});
                setReplying(false);
                setGithubFirst(false);
              }}
            />
          ) : (
            <button className="reply-btn" onClick={() => setReplying(true)}>
              Reply{lastAgent ? ` (@${lastAgent} to follow up)` : sessionAnswered ? " (back to your session)" : ""}…
              {reviewMode && (fromGithub || !lastAgent) ? " (into your GitHub review)" : fromGithub ? " (here, or also on GitHub)" : ""}
            </button>
          )}
        </>
      )}
    </div>
  );
}

export function Composer({
  target,
  initial = "",
  onSubmit,
  onCancel,
  github,
  hint,
  review,
  reviewDefault = true,
  submitLabel,
}: {
  target: ComposerTarget | null;
  initial?: string;
  /** a line above the text box, saying what this is */
  hint?: string;
  /** inReview: the comment goes into the reviewer's GitHub review (pending until they submit it) */
  onSubmit?: (body: string, mode?: string, github?: boolean, inReview?: boolean) => Promise<void>;
  onCancel?: () => void;
  /** the thread came from GitHub: the reply may also be posted there (as `login`; `checked`: ticked to start with) */
  github?: { login: string | null; checked?: boolean };
  /** offer "into your GitHub review" (default: when the review is in review mode); false: never */
  review?: boolean;
  /** the box starts ticked */
  reviewDefault?: boolean;
  submitLabel?: string;
}) {
  const realAgents = useStore((s) => s.agents);
  const sessions = useStore((s) => s.sessions);
  const linked = sessions?.sessions ?? [];
  const author = linked.find((x) => x.current) ?? linked[0];
  // "@session" addresses the developer's own Claude Code session: delivered to it, not run here.
  const agents = useMemo(
    () =>
      author
        ? [
            ...realAgents,
            {
              id: "session",
              label: `your session «${author.title}» (gets it on its next prompt / via MCP)`,
              type: "session",
              canEdit: false,
              canExec: false,
              available: true,
            },
          ]
        : realAgents,
    [realAgents, author],
  );
  const [text, setText] = useState(initial);
  const [readOnly, setReadOnly] = useState(false);
  const [toGithub, setToGithub] = useState(!!github?.checked);
  const reviewMode = useReviewMode();
  const offerReview = (review ?? reviewMode) && !github;
  const [intoReview, setIntoReview] = useState(reviewDefault);
  const [busy, setBusy] = useState(false);
  const ta = useRef<HTMLTextAreaElement>(null);
  useEffect(() => {
    const el = ta.current;
    if (!el) return;
    el.focus();
    el.setSelectionRange(el.value.length, el.value.length);
  }, []);

  // @agents, @session, and on a PR the people on GitHub
  const mentions = useMentions({ text, setText, ta, agents, chip: (a) => <AgentChip id={a.id} agents={agents} /> });

  // quoted lines are someone else's words: they mention no one (as on the server)
  const own = text
    .split("\n")
    .filter((l) => !/^\s*>/.test(l))
    .join("\n");
  const mentioned = agents.filter((a) => new RegExp(`(^|[^\\w])@${a.id}\\b`, "i").test(own));
  const posting = !!github && toGithub;
  const blocked = posting && mentioned.length > 0;
  // a comment for an agent (or the session) is not for GitHub: it stays here, whatever the box says
  const reviewing = offerReview && intoReview && mentioned.length === 0;

  const submit = async () => {
    if (!text.trim() || busy || blocked) return;
    setBusy(true);
    try {
      if (onSubmit) await onSubmit(text, readOnly ? "read" : undefined, posting, reviewing);
      else if (target) await submitComment(target, text, readOnly ? "read" : undefined, reviewing);
      setText("");
    } finally {
      setBusy(false);
    }
  };

  const label = target?.path
    ? `${target.path}${target.lineStart ? `:${target.lineStart}${target.lineEnd !== target.lineStart ? "-" + target.lineEnd : ""}` : ""}${target.side === "base" ? " (old)" : ""}`
    : null;

  return (
    <div className="composer" onClick={(e) => e.stopPropagation()}>
      {label && <div className="muted small">Comment on {label}</div>}
      {hint && <div className="muted small">{hint}</div>}
      <textarea
        ref={ta}
        value={text}
        rows={Math.min(12, Math.max(3, text.split("\n").length + 1))}
        placeholder={`Comment… mention ${agents.map((a) => "@" + a.id).join(", ")} to ask an agent to answer or change the code`}
        onChange={(e) => {
          setText(e.target.value);
          mentions.reset();
        }}
        onKeyDown={(e) => {
          if (mentions.onKeyDown(e)) return;
          if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
            e.preventDefault();
            void submit();
          }
          if (e.key === "Escape") {
            e.preventDefault();
            e.stopPropagation();
            if (onCancel) onCancel();
            else setState({ composer: null });
          }
        }}
      />
      {mentions.menu}
      <div className="composer-foot">
        {mentioned.length > 0 && mentioned.some((a) => a.canEdit) && (
          <label className="small" title="When unchecked, agents only answer and never touch files">
            <input type="checkbox" checked={!readOnly} onChange={(e) => setReadOnly(!e.target.checked)} /> agents may edit files
          </label>
        )}
        {github && (
          <label className="small" title="Post this reply on the pull request on GitHub too (it is not sent to your session)">
            <input type="checkbox" checked={toGithub} onChange={(e) => setToGithub(e.target.checked)} /> also post on GitHub
            {github.login ? ` as @${github.login}` : ""}
          </label>
        )}
        {offerReview && (
          <label className="small" title="Pending until you submit your review (Finish your review, top right): then it goes to GitHub with the others">
            <input
              type="checkbox"
              checked={intoReview && mentioned.length === 0}
              disabled={mentioned.length > 0}
              onChange={(e) => setIntoReview(e.target.checked)}
            />{" "}
            into your GitHub review
          </label>
        )}
        {blocked && <span className="err small">remove {mentioned.map((a) => "@" + a.id).join(", ")} to post on GitHub</span>}
        {posting && !blocked && text.trim() && <span className="muted small">→ GitHub (not your session)</span>}
        {reviewing && text.trim() && <span className="muted small">→ pending in your GitHub review (not your session)</span>}
        {!posting && !reviewing && mentioned.length === 0 && author && text.trim() && (
          <span className="muted small">→ your session «{author.title}» (queued; @claude to ask here instead)</span>
        )}
        {!posting && mentioned.length > 0 && (
          <span
            className="muted small"
            title={
              author && sessions?.prefs.author !== "off" && mentioned.some((a) => a.id === "claude")
                ? "@claude answers with the authoring session's context (see the Session tab)"
                : undefined
            }
          >
            →{" "}
            {mentioned
              .map((a) =>
                a.id === "session"
                  ? "your session (queued)"
                  : a.id === "claude" && author && sessions?.prefs.author !== "off"
                    ? "@claude ↳ session context"
                    : "@" + a.id,
              )
              .join(", ")}
          </span>
        )}
        <span className="spacer" />
        <span className="muted small">⌘/Ctrl+Enter to send · Esc to cancel</span>
        <button onClick={() => (onCancel ? onCancel() : setState({ composer: null }))}>Cancel</button>
        <button className="primary" disabled={!text.trim() || busy || blocked} onClick={() => void submit()}>
          {submitLabel ?? (posting ? "Post on GitHub" : reviewing ? "Add to review" : mentioned.length ? "Send" : "Comment")}
        </button>
      </div>
    </div>
  );
}
