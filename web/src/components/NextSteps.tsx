// "What now?": once the reviewer has read the change, where every thread stands and the one thing to do next.
// The states come from the same rules the server uses to fill the session's inbox (handoff.ts), so this card and
// what the session receives agree.

import { useMemo } from "react";
import { THREAD_STATES, classifyThread, unansweredOnGithub, type ThreadState } from "../../../server/handoff";
import { usePendingCount } from "./GithubReview";
import {
  deliveredToTarget,
  getState,
  gotoRevision,
  prStatusOf,
  refreshNow,
  savePref,
  setState,
  setThreadStatus,
  targetSession,
  toast,
  useStore,
  type State,
} from "../store";
import { tildify } from "../paths";
import { gotoThread } from "../nav";
import { copyText } from "../clipboard";
import { draftStale } from "./Thread";
import type { Thread } from "../types";

const HANDOVER_PROMPT = "Work through the review feedback; read it with get_review_feedback.";
const PUSH_PROMPT = "I've reviewed your commits: push them to the pull request.";
const MERGE_PROMPT = "The pull request has commits on GitHub that your branch doesn't: merge them into your branch, but don't push yet.";

/** What to tell the session when it is time for GitHub. */
function pushPrompt(o: { noPr: boolean; dirty: boolean; merge: boolean; id: number | null }): string {
  if (o.merge) return MERGE_PROMPT;
  if (o.noPr)
    return `I've reviewed this branch: ${o.dirty ? "commit the changes, " : ""}push it and open a draft pull request with the title and description of review #${o.id} in preview, unchanged (get_pr_description, review_id ${o.id}).`;
  return o.dirty ? "I've reviewed your changes: commit them and push them to the pull request." : PUSH_PROMPT;
}

type StepsInput = Pick<State, "threads" | "agents" | "sessions" | "revisions" | "review" | "rev" | "compare" | "progress">;

export function useNextSteps() {
  const threads = useStore((s) => s.threads);
  const agents = useStore((s) => s.agents);
  const sessions = useStore((s) => s.sessions);
  const revisions = useStore((s) => s.revisions);
  const review = useStore((s) => s.review);
  const rev = useStore((s) => s.rev);
  const compare = useStore((s) => s.compare);
  const progress = useStore((s) => s.progress);
  return useMemo(
    () => nextSteps({ threads, agents, sessions, revisions, review, rev, compare, progress }),
    [threads, agents, sessions, revisions, review, rev, compare, progress],
  );
}

function nextSteps({ threads, agents, sessions, revisions, review, rev, compare, progress }: StepsInput) {
  const target = targetSession(sessions);
  const delivered = deliveredToTarget(sessions);
  const ids = agents.map((a) => a.id);
  const by = Object.fromEntries(THREAD_STATES.map((k) => [k, [] as Thread[]])) as Record<ThreadState, Thread[]>;
  let queuedItems = 0;
  // the current round: the earliest item still in play (handed over, or answered and not yet checked)
  let firstItem = Infinity;
  for (const t of threads) {
    const c = classifyThread(t, ids, delivered, sessions?.prefs.ghLogin);
    by[c.state].push(t);
    if (c.state === "queued") queuedItems += c.undelivered.length; // not resolved threads' leftovers
    if (c.state !== "check" && c.state !== "delivered" && c.state !== "queued") continue;
    for (const id of c.items) {
      const at = t.comments.find((x) => x.id === id)?.created_at;
      if (at) firstItem = Math.min(firstItem, at);
    }
  }
  // the revision this round's requests were written against, and whether the session's changes have come in since
  const handoffRev = firstItem < Infinity ? ([...revisions].reverse().find((r) => r.created_at <= firstItem)?.seq ?? null) : null;
  const latest = revisions[revisions.length - 1]?.seq ?? null;
  const newRev = handoffRev !== null && latest !== null && latest > handoffRev ? { from: handoffRev, to: latest } : null;
  // changed lines not marked reviewed yet: known for the latest revision when it is on screen (whole change set)
  const unreviewed = latest !== null && rev === latest && compare === null ? progress.fresh : null;
  const decide = [...by.github, ...by.answered];
  // GitHub: what is not pushed yet, and colleagues' comments without a reply there (once their thread is resolved)
  const pr = prStatusOf(review);
  const prOpen = !!pr && pr.state !== "MERGED" && pr.state !== "CLOSED";
  // a local review of a branch with no PR yet (stage 1): pushing and opening one is the last step
  const noPr = !!review && review.source === "local" && !!review.gh_slug && !review.pr_number && !!pr;
  const unpushed = prOpen ? pr!.ahead : 0;
  const dirty = prOpen && !!pr!.dirty && (noPr || unpushed > 0 || !!review?.pr_number);
  // GitHub has commits the review doesn't: a PR review just syncs (g p); a local branch must merge them first
  const ghNewer = prOpen && pr!.behind !== 0 && review?.source === "github" && pr!.ahead === 0;
  const merge = prOpen && pr!.behind !== 0 && !ghNewer;
  const diverged = merge;
  const noReply = new Set(sessions?.prefs.ghNoReply ?? []);
  const ghLogin = sessions?.prefs.ghLogin;
  // resolved here without a reply on GitHub yet, or with the session's draft of one waiting to be posted
  const drafted = (t: Thread) => !!t.github_draft && !draftStale(t, ghLogin);
  const toAnswer = threads.filter((t) => !noReply.has(t.id) && (drafted(t) || (t.status === "resolved" && unansweredOnGithub(t, ghLogin))));
  const drafts = toAnswer.filter(drafted).length;
  const step: "decide" | "check" | "handover" | "wait" | "sync" | "push" | "answer" | "merged" | "done" = decide.length
    ? "decide"
    : by.check.length
      ? "check"
      : queuedItems && target
        ? "handover"
        : by.delivered.length
          ? "wait"
          : ghNewer
            ? "sync"
            : noPr || unpushed || dirty || merge
              ? "push"
              : toAnswer.length
                ? "answer"
                : pr?.state === "MERGED"
                  ? "merged"
                  : "done";
  const label =
    step === "decide"
      ? `Next: decide ${decide.length}`
      : step === "check"
        ? `Next: check ${by.check.length}`
        : step === "handover"
          ? `Next: hand over ${queuedItems}`
          : step === "wait"
            ? "Waiting for your session"
            : step === "sync"
              ? "Next: sync (g p)"
              : step === "push"
                ? merge
                  ? "Next: merge GitHub's commits"
                  : noPr
                    ? "Next: open a PR"
                    : "Next: push"
                : step === "answer"
                  ? `Next: answer ${toAnswer.length} on GitHub`
                  : step === "merged"
                    ? "Merged ✓"
                    : null;
  const prompt = pushPrompt({ noPr, dirty, merge, id: review?.id ?? null });
  const noDescription = noPr && (!review?.description?.trim() || (!review?.title_by && !!review?.description_by));
  return {
    by,
    decide,
    queuedItems,
    target,
    step,
    label,
    newRev,
    latest,
    unreviewed,
    pr,
    unpushed,
    diverged,
    dirty,
    noPr,
    noDescription,
    ghNewer,
    prompt,
    toAnswer,
    drafts,
    github: !!review?.pr_number,
  };
}

/** The threads that need the reviewer, in Next steps' order: to decide, to check, to answer on GitHub. */
function threadsForMe(s: StepsInput): { list: Thread[]; kind: Map<number, string> } {
  const n = nextSteps(s);
  const kind = new Map<number, string>();
  for (const t of n.decide) kind.set(t.id, "to decide");
  for (const t of n.by.check) kind.set(t.id, "to check");
  for (const t of n.toAnswer) if (!kind.has(t.id)) kind.set(t.id, t.github_draft ? "drafted for GitHub" : "to answer on GitHub");
  return { list: [...n.decide, ...n.by.check, ...n.toAnswer.filter((t) => !n.decide.includes(t) && !n.by.check.includes(t))], kind };
}

/** `m` / `M`: the next / previous thread that needs the reviewer (after the one last gone to), with where it stands. */
export function jumpToMine(dir: 1 | -1) {
  const s = getState();
  const { list, kind } = threadsForMe(s);
  if (!list.length) {
    toast("No threads need you right now", "info");
    return;
  }
  const at = list.findIndex((t) => t.id === s.focusThread?.id);
  const i = at < 0 ? (dir > 0 ? 0 : list.length - 1) : (at + dir + list.length) % list.length;
  const t = list[i];
  const same = list.filter((x) => kind.get(x.id) === kind.get(t.id));
  toast(`${kind.get(t.id)} ${same.indexOf(t) + 1}/${same.length}${list.length > same.length ? ` (${list.length} in all)` : ""}`, "info");
  gotoThread(t);
}

export function openNextSteps() {
  savePref("panel", "overview");
  setState({ panel: "overview" });
  setTimeout(() => document.querySelector(".next-steps")?.scrollIntoView({ block: "start", behavior: "smooth" }), 50);
}

/**
 * "Go to first / next" over a list of threads: the one after the thread last gone to (kept in the store, so it
 * survives the Threads tab replacing this card, and follows the list as threads leave it).
 */
function GoTo({ list }: { list: Thread[] }) {
  const last = useStore((s) => s.focusThread?.id);
  const at = list.findIndex((t) => t.id === last);
  return (
    <button
      className="mini primary"
      title="m / Shift+M: next / previous thread that needs you, from anywhere"
      onClick={() => gotoThread(list[(at + 1) % list.length])}
    >
      Go to {at >= 0 && list.length > 1 ? "next" : "first"}
    </button>
  );
}

async function copy(text: string, button: HTMLElement) {
  if (await copyText(text)) {
    toast("Copied", "ok");
    return;
  }
  // the browser refused both ways: select it for a manual copy
  const el = button.parentElement?.querySelector<HTMLInputElement>("input");
  el?.select();
  toast("Selected: press Ctrl/⌘+C", "info");
}

/** The reviewer's comments waiting in their GitHub review: nothing is on GitHub until they submit it. */
function PendingReview() {
  const pending = usePendingCount();
  if (!pending) return null;
  return (
    <div className="ns cur">
      <div className="ns-head">
        <b>
          {pending} comment{pending === 1 ? "" : "s"} pending in your GitHub review
        </b>
        <span className="spacer" />
        <button className="mini primary" onClick={() => setState({ ghReview: true })}>
          Finish your review
        </button>
      </div>
      <div className="small muted">Not on GitHub yet: they go out together when you submit the review, with your summary and verdict.</div>
    </div>
  );
}

export function NextSteps() {
  const n = useNextSteps();
  // the pending review is the next step then (see PendingReview)
  const pending = usePendingCount();
  const threads = useStore((s) => s.threads);
  if (!threads.length) return null;
  const cur = (s: typeof n.step) => (n.step === s ? "cur" : "");
  const where = (t: Thread) => (t.path ? `${t.path.split("/").pop()}${t.line_start ? `:${t.anchor?.lineStart ?? t.line_start}` : ""}` : "change set");
  const plural = (k: number, one: string, many = one + "s") => `${k} ${k === 1 ? one : many}`;
  const delta = n.newRev && (
    <button className="mini" title="What changed since this round's requests" onClick={() => void gotoRevision(n.newRev!.to, n.newRev!.from)}>
      Δ r{n.newRev.from} → r{n.newRev.to}
    </button>
  );
  return (
    <section className="next-steps">
      <h4>Next steps</h4>
      <PendingReview />
      {n.decide.length > 0 && (
        <div className={`ns ${cur("decide")}`}>
          <div className="ns-head">
            <b>
              {n.decide.length} thread{n.decide.length === 1 ? "" : "s"} need{n.decide.length === 1 ? "s" : ""} your decision
            </b>
            <span className="spacer" />
            <GoTo list={n.decide} />
          </div>
          <div className="small muted">
            {n.by.github.length > 0 &&
              `${n.by.github.length} GitHub comment${n.by.github.length === 1 ? "" : "s"} without an answer (${n.by.github.map(where).join(", ")}). `}
            {n.by.answered.length > 0 &&
              `${n.by.answered.length} agent answer${n.by.answered.length === 1 ? "" : "s"} without a decision (${n.by.answered.map(where).join(", ")}). `}
            For each: send it to your session, reply (also on GitHub if you like), or resolve.
          </div>
        </div>
      )}
      {n.by.check.length > 0 && (
        <div className={`ns ${cur("check")}`}>
          <div className="ns-head">
            <b>{plural(n.by.check.length, "answer")} from your session to check</b>
            <span className="spacer" />
            {delta}
            <GoTo list={n.by.check} />
          </div>
          <div className="small muted">
            {n.by.check.map(where).join(", ")}. For each: check the change, then resolve the thread, or reply to send it back to your session.
            {n.unreviewed ? ` ${plural(n.unreviewed, "changed line")} in r${n.latest} not marked reviewed yet.` : ""}
          </div>
        </div>
      )}
      {n.target && (n.queuedItems > 0 || n.by.delivered.length > 0) && (
        <div className={`ns ${cur("handover")} ${cur("wait")}`}>
          <div className="ns-head">
            {n.queuedItems > 0 ? (
              <b>
                {n.queuedItems} item{n.queuedItems === 1 ? "" : "s"} waiting for your session «{n.target.title}»
              </b>
            ) : (
              <b>Your session «{n.target.title}» has everything ✓</b>
            )}
            <span className="spacer" />
            {n.queuedItems === 0 && delta}
            {n.target.busy && (
              <span className="small muted">
                <span className="spinner" /> working
              </span>
            )}
          </div>
          {n.queuedItems > 0 ? (
            <>
              <div className="small muted">
                It receives them with your next message to it{n.target.cwd ? ` (in ${tildify(n.target.cwd)})` : ""}. Send it, for example:
              </div>
              <div className="prompt">
                <input readOnly value={HANDOVER_PROMPT} onFocus={(e) => e.currentTarget.select()} />
                <button className="mini" onClick={(e) => void copy(HANDOVER_PROMPT, e.currentTarget)}>
                  Copy
                </button>
              </div>
            </>
          ) : (
            <div className="small muted">
              {n.by.delivered.length === 1 ? "1 thread waits" : `${n.by.delivered.length} threads wait`} for its answer; you resolve them once you've checked
              it.{" "}
              {n.github ? (
                <>
                  When it has pushed, sync with <kbd>g p</kbd>.
                </>
              ) : (
                "Its edits arrive here as new revisions."
              )}
            </div>
          )}
        </div>
      )}
      {n.ghNewer && (
        <div className={`ns ${cur("sync")}`}>
          <div className="ns-head">
            <b>New commits on GitHub</b>
            <span className="spacer" />
            <button className="mini primary" onClick={() => void refreshNow(true)}>
              Sync (g p)
            </button>
          </div>
          <div className="small muted">
            Someone pushed {n.pr!.behind > 0 ? plural(n.pr!.behind, "commit") : "commits"} to the pull request; syncing brings them in as a new revision to
            review.
          </div>
        </div>
      )}
      {(n.unpushed > 0 || n.diverged || ((n.dirty || n.noPr) && n.step === "push")) && (
        <div className={`ns ${cur("push")}`}>
          <div className="ns-head">
            <b>
              {n.diverged
                ? n.pr!.ahead > 0
                  ? "Your branch and the pull request have diverged"
                  : "GitHub has commits your branch doesn't"
                : n.noPr
                  ? "No pull request yet"
                  : n.unpushed > 0
                    ? `${plural(n.unpushed, "commit")} not on GitHub yet${n.dirty ? ", and uncommitted changes" : ""}`
                    : "Uncommitted changes"}
            </b>
            <span className="spacer" />
            {n.pr?.url && (
              <a className="small" href={n.pr.url} target="_blank" rel="noreferrer">
                PR ↗
              </a>
            )}
          </div>
          <div className="small muted">
            {n.diverged
              ? `GitHub has ${n.pr!.behind > 0 ? plural(n.pr!.behind, "commit") : "commits"} that your branch doesn't${n.pr!.ahead > 0 ? `, and your branch has ${plural(n.pr!.ahead, "commit")} that GitHub doesn't` : ""}. Have your session merge them (then review the merge here) before it pushes:`
              : n.noPr
                ? `${n.pr!.ahead > 0 ? `${plural(n.pr!.ahead, "commit")} on no remote yet. ` : ""}${n.noDescription ? "The pull request's title and description aren't written yet: ask your session for them (they show up above, for you to edit). " : ""}When you're happy enough for colleagues to see it, your session pushes and opens the pull request with the title and description above; this review carries on with it (comments and all)${n.target ? `. Tell «${n.target.title}»` : ""}:`
                : `${n.step === "push" ? "Everything is checked." : "When you're happy with what's here,"} Your session pushes when you tell it to${n.target ? ` («${n.target.title}»)` : ""}:`}
          </div>
          <div className="prompt">
            <input readOnly value={n.prompt} onFocus={(e) => e.currentTarget.select()} />
            <button className="mini" onClick={(e) => void copy(n.prompt, e.currentTarget)}>
              Copy
            </button>
          </div>
          {n.toAnswer.length > 0 && (
            <div className="small muted">
              Then answer {plural(n.toAnswer.length, "GitHub comment")} ({n.toAnswer.map(where).join(", ")}), so your replies can point at pushed commits.
            </div>
          )}
        </div>
      )}
      {n.unpushed === 0 && !n.diverged && !n.ghNewer && n.toAnswer.length > 0 && (
        <div className={`ns ${cur("answer")}`}>
          <div className="ns-head">
            <b>{plural(n.toAnswer.length, "GitHub comment")} without your reply there</b>
            <span className="spacer" />
            <GoTo list={n.toAnswer} />
          </div>
          <div className="small muted">
            {n.toAnswer.map(where).join(", ")}.{" "}
            {n.drafts > 0 && (
              <>
                {n.drafts === n.toAnswer.length ? (n.drafts === 1 ? "It has" : "Each has") : `${n.drafts} of them have`} a reply drafted by your session, shown
                exactly as it would be posted: <b>Post on GitHub</b>, edit it, or discard it.{" "}
              </>
            )}
            {n.drafts < n.toAnswer.length && (
              <>
                {n.drafts > 0 ? "For the others, tell" : "You resolved these here; tell"} the commenter what changed with <b>Answer on GitHub</b>, or mark it as
                needing no reply.
              </>
            )}
          </div>
        </div>
      )}
      {n.by.waiting.length > 0 && (
        <div className="ns">
          <div className="small muted">
            {n.by.waiting.length} question{n.by.waiting.length === 1 ? "" : "s"} to an agent without an answer yet ({n.by.waiting.map(where).join(", ")}).
          </div>
        </div>
      )}
      {n.by.info.length > 0 && (
        <div className="ns">
          <div className="ns-head small">
            <span className="muted">
              {n.by.info.length} thread{n.by.info.length === 1 ? " is" : "s are"} only information (review summaries, your own notes on GitHub)
            </span>
            <span className="spacer" />
            <button className="mini" onClick={() => void Promise.all(n.by.info.map((t) => setThreadStatus(t.id, "resolved")))}>
              Resolve {n.by.info.length === 1 ? "it" : "them"}
            </button>
          </div>
        </div>
      )}
      {n.step === "merged" && (
        <div className="ns cur">
          <b>Merged ✓</b> <span className="small muted">The pull request is merged: this review is finished.</span>
        </div>
      )}
      {n.step === "done" && !pending && (
        <div className="ns cur">
          <b>{n.pr?.state === "CLOSED" ? "The pull request was closed." : "Nothing waiting."}</b>{" "}
          <span className="small muted">
            {n.by.open.length ? `${n.by.open.length} open thread${n.by.open.length === 1 ? "" : "s"} of your own. ` : "All threads are resolved. "}
            {n.pr && n.pr.state === "OPEN" ? (
              <>
                Everything is on GitHub{n.pr.draft ? " (draft PR)" : ""}. New comments there come in by themselves while this page is open (or <kbd>g p</kbd>).
              </>
            ) : null}
          </span>
        </div>
      )}
      {!n.target && n.queuedItems === 0 && n.decide.length === 0 && n.by.open.length > 0 && (
        <div className="small muted">No Claude Code session is linked to this review, so comments stay here (see the Session tab).</div>
      )}
    </section>
  );
}
