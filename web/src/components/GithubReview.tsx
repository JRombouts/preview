// The reviewer's own review on GitHub: what is pending in it, exactly as it will be posted, and submitting it (a
// summary and Comment / Approve / Request changes), all in one go, as on GitHub.

import { useEffect, useRef, useState } from "react";
import { api } from "../api";
import { getState, loadThreads, setCommentPending, setGithubReviewMode, setState, toast, useReviewMode, useStore } from "../store";
import { gotoFile } from "../nav";
import { Markdown } from "./Markdown";
import { useMentions } from "./Mentions";
import type { Plan, PlanItem, ReviewEvent, SubmitResult } from "../../../server/ghreview";

/** How many of the reviewer's comments wait in their GitHub review. */
export function usePendingCount() {
  return useStore((s) => s.threads.reduce((n, t) => n + t.comments.filter((c) => c.gh_pending === "pending").length, 0));
}

/** Top bar: the way into the review (GitHub's "Review changes" / "Finish your review"). */
export function GithubReviewButton() {
  const review = useStore((s) => s.review);
  const mode = useReviewMode();
  const pending = usePendingCount();
  if (!review?.pr_number || (!mode && !pending)) return null;
  return (
    <button
      className={`mini ${pending ? "primary" : ""}`}
      onClick={() => setState({ ghReview: true })}
      title={
        pending ? `${pending} comment${pending > 1 ? "s" : ""} pending in your review: submit them to GitHub` : "Your review of this pull request on GitHub"
      }
    >
      {pending ? `Finish your review (${pending})` : "Review on GitHub"} ▸
    </button>
  );
}

const KIND: Record<PlanItem["kind"], string> = { line: "on the line", file: "on the file", reply: "reply", conversation: "conversation" };
const EVENTS: { id: ReviewEvent; label: string; hint: string }[] = [
  { id: "COMMENT", label: "Comment", hint: "Feedback without approving" },
  { id: "APPROVE", label: "Approve", hint: "Give your approval to merge" },
  { id: "REQUEST_CHANGES", label: "Request changes", hint: "Feedback that must be addressed before merging" },
];

export function GithubReviewDialog() {
  const open = useStore((s) => s.ghReview);
  const reviewId = useStore((s) => s.reviewId);
  const review = useStore((s) => s.review);
  const threads = useStore((s) => s.threads);
  const mode = useReviewMode();
  const pref = useStore((s) => s.sessions?.prefs.ghReviewMode);
  const [plan, setPlan] = useState<Plan | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [body, setBody] = useState<string | null>(null);
  const [event, setEvent] = useState<ReviewEvent>("COMMENT");
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState<SubmitResult | null>(null);
  const saveTimer = useRef<number | null>(null);
  const loaded = useRef(false);
  const summary = useRef<HTMLTextAreaElement>(null);
  const [reload, setReload] = useState(0);

  // the plan follows the pending comments (added, removed, edited)
  const pendingKey = threads
    .flatMap((t) => t.comments.filter((c) => c.gh_pending).map((c) => `${c.id}:${c.gh_pending}:${c.body.length}:${c.gh_error ?? ""}`))
    .join(",");
  useEffect(() => {
    if (!open || !reviewId) return;
    let live = true;
    api
      .githubReview(reviewId)
      .then((p) => {
        if (!live) return;
        setPlan(p);
        // the summary as far as written (once per opening)
        if (!loaded.current) {
          loaded.current = true;
          setBody(p.draft.body);
          setEvent(p.own && p.draft.event !== "COMMENT" ? "COMMENT" : p.draft.event);
        }
      })
      .catch((e) => live && setError((e as Error).message));
    return () => {
      live = false;
    };
  }, [open, reviewId, pendingKey, reload]);
  useEffect(() => {
    if (!open) {
      loaded.current = false;
      setBody(null);
      setDone(null);
      setPlan(null);
      setError(null);
    }
  }, [open]);

  const saveDraft = (b: string, e: ReviewEvent) => {
    if (saveTimer.current) clearTimeout(saveTimer.current);
    saveTimer.current = window.setTimeout(() => reviewId && void api.setPrefs(reviewId, { ghReviewDraft: { body: b, event: e } }).catch(() => null), 500);
  };

  // @mentions in the summary: people on GitHub (no agents: it goes to GitHub only)
  const mentions = useMentions({
    text: body ?? "",
    setText: (v) => {
      setBody(v);
      saveDraft(v, event);
    },
    ta: summary,
    agents: [],
  });

  if (!open || !review) return null;
  const close = () => setState({ ghReview: false });
  const items = plan?.items ?? [];
  const text = body ?? "";
  const own = !!plan?.own;
  const nothing = !items.length && !text.trim() && event === "COMMENT";
  const needsSummary = event === "REQUEST_CHANGES" && !text.trim() && !items.some((i) => i.kind === "line");

  const submit = async () => {
    if (!reviewId || !plan || busy || nothing || needsSummary) return;
    setBusy(true);
    setError(null);
    try {
      // exactly what is shown: refused if anything would go out differently
      const res = await api.submitGithubReview(reviewId, { event, body: text, prHead: plan.prHead, expected: items });
      setDone(res);
      setBody("");
      if (!res.failed.length) toast(event === "APPROVE" ? "Approved on GitHub" : "Your review is on GitHub", "ok");
      await loadThreads();
    } catch (e) {
      setError((e as Error).message);
      setReload((n) => n + 1); // show what would go out now
      await loadThreads();
    } finally {
      setBusy(false);
    }
  };

  const goto = (i: PlanItem) => {
    const t = getState().threads.find((x) => x.id === i.thread_id);
    close();
    if (t?.anchor) gotoFile(t.anchor.path, t.anchor.line, t.anchor.side);
    else setState({ panel: "threads", focusThread: { id: i.thread_id, nonce: Date.now(), where: "threads" } });
  };

  return (
    <div className="overlay" onMouseDown={close}>
      <div className="gh-review" onMouseDown={(e) => e.stopPropagation()}>
        <div className="gh-review-head">
          <b>Your review</b>
          <span className="muted">
            of #{review.pr_number}
            {plan?.author ? ` by @${plan.author}` : ""} on GitHub{plan?.login ? `, as @${plan.login}` : ""}
          </span>
          <span className="spacer" />
          <label className="small" title={pref === undefined ? "Set by whose pull request this is; tick or untick to choose" : "Your choice for this review"}>
            <input type="checkbox" checked={mode} onChange={(e) => void setGithubReviewMode(e.target.checked)} /> new comments go into this review
          </label>
          <button className="mini ghost" onClick={close} title="Close (Esc)">
            ✕
          </button>
        </div>
        {done ? (
          <div className="gh-review-body">
            <p>
              {done.review_url ? (
                <>
                  Submitted{done.state === "APPROVED" ? " (approved)" : done.state === "CHANGES_REQUESTED" ? " (changes requested)" : ""}:{" "}
                  <a href={done.review_url} target="_blank" rel="noreferrer">
                    your review on GitHub ↗
                  </a>
                </>
              ) : (
                "Posted on GitHub."
              )}{" "}
              {done.posted} comment{done.posted === 1 ? "" : "s"}.
            </p>
            {done.failed.length > 0 && (
              <div className="err small">
                {done.failed.length} could not be posted and {done.failed.length > 1 ? "are" : "is"} still pending (see why on each):{" "}
                {done.failed.map((f) => f.error).join("; ")}
              </div>
            )}
            <div className="gh-review-foot">
              <span className="spacer" />
              <button className="primary" onClick={close}>
                Done
              </button>
            </div>
          </div>
        ) : (
          <div className="gh-review-body">
            {plan?.problem && <div className="err small">{plan.problem}</div>}
            {!plan && !error && <div className="spinner" />}
            {plan && (
              <>
                <div className="psection">
                  {items.length ? `${items.length} pending comment${items.length > 1 ? "s" : ""}: exactly what will be posted` : "No pending comments"}
                </div>
                {!items.length && (
                  <p className="muted small">
                    {mode
                      ? "Comments you write on the code go here (untick “into your GitHub review” to keep one here). You can also just approve, or write a summary."
                      : "Comments you write go to your session. Tick “new comments go into this review” to collect them here for GitHub instead, or add one with “Add to your GitHub review” under it."}
                  </p>
                )}
                <div className="gh-items">
                  {items.map((i) => (
                    <div key={i.comment_id} className={`gh-item ${i.error ? "failed" : ""}`}>
                      <div className="gh-item-head">
                        <span className={`tag k-${i.kind}`}>{KIND[i.kind]}</span>
                        <a className="where" onClick={() => goto(i)} title="Go to it">
                          {i.where}
                        </a>
                        <span className="spacer" />
                        <button
                          className="mini ghost"
                          title="Take it out of the review (it stays here)"
                          onClick={() => void setCommentPending(i.comment_id, false)}
                        >
                          Remove
                        </button>
                      </div>
                      {i.note && <div className="muted small">{i.note}</div>}
                      {i.error && <div className="err small">Not posted last time: {i.error}</div>}
                      <div className="gh-item-text">
                        <Markdown text={i.text} breaks />
                      </div>
                    </div>
                  ))}
                </div>
                <div className="gh-summary-box">
                  <textarea
                    ref={summary}
                    className="gh-summary"
                    rows={4}
                    value={text}
                    placeholder="Leave a comment (the review's summary; optional; @ to mention someone)"
                    onChange={(e) => {
                      setBody(e.target.value);
                      saveDraft(e.target.value, event);
                      mentions.reset();
                    }}
                    onKeyDown={(e) => {
                      if (mentions.onKeyDown(e)) return;
                      if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
                        e.preventDefault();
                        void submit();
                      }
                    }}
                  />
                  {mentions.menu}
                </div>
                <div className="gh-events">
                  {EVENTS.map((x) => {
                    const off = own && x.id !== "COMMENT";
                    return (
                      <label
                        key={x.id}
                        className={off ? "muted" : ""}
                        title={off ? "GitHub doesn't let you approve or request changes on your own pull request" : x.hint}
                      >
                        <input
                          type="radio"
                          name="gh-event"
                          disabled={off}
                          checked={event === x.id}
                          onChange={() => {
                            setEvent(x.id);
                            saveDraft(text, x.id);
                          }}
                        />{" "}
                        <b>{x.label}</b> <span className="muted small">{x.hint}</span>
                      </label>
                    );
                  })}
                </div>
              </>
            )}
            {error && <div className="err small">{error}</div>}
            <div className="gh-review-foot">
              {needsSummary && <span className="muted small">Say what to change in the summary.</span>}
              <span className="spacer" />
              <button onClick={close}>Later</button>
              <button className="primary" disabled={!plan || !!plan.problem || busy || nothing || needsSummary} onClick={() => void submit()}>
                {busy ? "Submitting…" : "Submit review"}
              </button>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
