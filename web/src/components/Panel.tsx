import { useState } from "react";
import { explain, gotoRevision, reply, savePref, setCompare, setDefaultAgent, setState, useStore } from "../store";
import { tildify } from "../paths";
import { Composer, ThreadView, AgentChip, githubHandoff, isReviewSummary, pendingGithub } from "./Thread";
import { gotoFile } from "../nav";
import { formatKey } from "../commands";
import { SessionPanel } from "./Session";
import { RepoMap } from "./RepoMap";
import { NextSteps } from "./NextSteps";
import { PrDescription } from "./PrDescription";
import type { BaseWhy, Review, Revision } from "../types";

export function Panel() {
  const panel = useStore((s) => s.panel);
  const width = useStore((s) => s.panelWidth);
  const sess = useStore((s) => s.sessions);
  if (!panel) return null;
  const live = sess?.sessions.some((x) => x.busy);
  return (
    <aside className="panel" style={{ width }}>
      <div className="tabs">
        {(["overview", "threads", "session", "activity"] as const).map((p) => (
          <button
            key={p}
            className={`tab ${panel === p ? "on" : ""}`}
            onClick={() => {
              savePref("panel", p);
              setState({ panel: p });
            }}
          >
            {p === "overview" ? "Overview" : p === "threads" ? "Threads" : p === "session" ? "Session" : "Agents"}
            {p === "session" && sess && sess.sessions.length > 0 && (
              <span className={`live-dot ${live ? "busy" : ""}`} title={live ? "the authoring session is working" : "linked"} />
            )}
          </button>
        ))}
        <span className="spacer" />
        <button className="mini ghost" title={`Close (${formatKey("i")})`} onClick={() => (savePref("panel", null), setState({ panel: null }))}>
          ✕
        </button>
      </div>
      {/* keyed by tab: each tab opens at its top (Next steps stays in reach after a "Go to" in the Threads tab) */}
      <div className="panel-body" key={panel}>
        {panel === "overview" ? <Overview /> : panel === "threads" ? <Threads /> : panel === "session" ? <SessionPanel /> : <Activity />}
      </div>
    </aside>
  );
}

const short = (ref: string) => (/^[0-9a-f]{40}$/.test(ref) ? ref.slice(0, 10) : ref);

const BASE_WHY: Record<BaseWhy, string> = {
  given: "",
  github: "the pull request's base",
  below: "the branch below, which has its own review",
  merged: "the pull request below was merged: its last commit, until main is merged in",
};

/** What the revision shown is against, and why that (a stack's base moves; see server/base.ts). */
function BaseOf({ review, revision }: { review: Review; revision: Revision | undefined }) {
  const ref = revision?.base_ref ?? review.base_ref;
  const why = revision?.base_why ? BASE_WHY[revision.base_why] : "";
  return (
    <span>
      <code title={revision ? `merge base ${revision.base_commit.slice(0, 10)}` : undefined}>{short(ref)}</code>
      {why && <span className="muted"> ({why})</span>}
    </span>
  );
}

function Overview() {
  const review = useStore((s) => s.review);
  const revisions = useStore((s) => s.revisions);
  const rev = useStore((s) => s.rev);
  const compare = useStore((s) => s.compare);
  const templates = useStore((s) => s.templates);
  const agents = useStore((s) => s.agents);
  const agent = useStore((s) => s.defaultAgent);
  const threads = useStore((s) => s.threads);
  const progress = useStore((s) => s.progress);
  const moveBlocks = useStore((s) => s.moveBlocks);
  const files = useStore((s) => s.files);
  const [asking, setAsking] = useState(false);
  if (!review) return null;
  const csThreads = threads.filter((t) => !t.path);
  const pct = progress.total ? Math.round((100 * progress.reviewed) / progress.total) : 100;
  // a codebase being explored, not a change: what it is, how much of it you have read, and what to ask
  const explore = review.kind === "explore";
  const head = revisions.find((r) => r.seq === rev)?.head_commit;
  return (
    <div className="overview">
      <section>
        {explore && (
          <div className="small">
            <a href={`https://github.com/${review.gh_slug}`} target="_blank" rel="noreferrer">
              {review.gh_slug}
            </a>
            <span className="muted">
              {" "}
              · {review.head_branch}
              {head ? ` at ${head.slice(0, 10)}` : ""}
            </span>
          </div>
        )}
        {explore && review.description && <p className="muted small">{review.description}</p>}
        {!explore && (
          <div className="muted small">
            {review.source === "local" && tildify(review.repo_path)}
            {review.source === "local" && review.pr_url && " · "}
            {review.pr_url && (
              <a href={review.pr_url} target="_blank" rel="noreferrer">
                {review.gh_slug}#{review.pr_number}
              </a>
            )}
          </div>
        )}
        {!explore && (
          <div className="kv small">
            <span className="muted">base</span> <BaseOf review={review} revision={revisions.find((r) => r.seq === rev)} />
            <span className="muted">head</span> <code>{review.head_ref === "WORKTREE" ? "working tree" : review.head_ref}</code>
          </div>
        )}
        {compare !== null ? (
          <div className="bigprog">
            <span className="small">
              Interdiff r{compare} → r{rev}: {files.length} file{files.length === 1 ? "" : "s"} changed.{" "}
              <a onClick={() => void setCompare(null)}>Back to the full change</a>
            </span>
          </div>
        ) : (
          <div className="bigprog">
            <div className="bar">
              <div className="fill" style={{ width: `${pct}%` }} />
            </div>
            <span className="small">
              {progress.reviewed}/{progress.total} lines {explore ? "read" : "reviewed"} ({pct}%)
              {progress.fresh ? ` · ${progress.fresh} new since ${explore ? "you read them" : "your review"}` : ""}
            </span>
          </div>
        )}
        <div className="small muted">
          {files.length} files{moveBlocks ? ` · ${moveBlocks} moved blocks detected` : ""} · generated files excluded from progress
        </div>
      </section>

      {!explore && <PrDescription />}

      {!explore && <NextSteps />}

      <section>
        <h4>{explore ? "Map" : "Where it lands"}</h4>
        <RepoMap />
      </section>

      <section>
        <h4>
          {explore ? "Understand this codebase" : "Understand this change"}
          <span className="spacer" />
          <select className="mini" value={agent} onChange={(e) => setDefaultAgent(e.target.value)} title="Default agent (Shift+A)">
            {agents.map((a) => (
              <option key={a.id} value={a.id} disabled={!a.available}>
                @{a.id}
                {a.available ? "" : " (n/a)"}
              </option>
            ))}
          </select>
        </h4>
        <div className="tpl-grid">
          {templates
            .filter((t) => t.scopes.includes("changeset"))
            .map((t) => (
              <button
                key={t.id}
                className="tpl"
                title={t.hint}
                onClick={() => void explain(t.id, agent, { path: null, side: null, lineStart: null, lineEnd: null })}
              >
                <b>{t.label}</b>
                <span className="muted small">{t.hint}</span>
              </button>
            ))}
        </div>
        {asking ? (
          <Composer target={{ path: null, side: null, lineStart: null, lineEnd: null }} initial={`@${agent} `} onCancel={() => setAsking(false)} />
        ) : (
          <button className="reply-btn" onClick={() => setAsking(true)}>
            {explore ? "Ask about the whole codebase…" : "Ask or comment on the whole change set…"}
          </button>
        )}
        <p className="muted small">
          {explore ? (
            <>
              Tip: select lines and press <kbd>E</kbd> to explain just those; <kbd>/</kbd> searches the code.
            </>
          ) : (
            <>
              Tip: select lines and press <kbd>E</kbd> to explain just those, or <kbd>A</kbd> to ask an agent to change them.
            </>
          )}
        </p>
      </section>

      {csThreads.length > 0 && (
        <section>
          <h4>{explore ? "About the whole codebase" : "Change-set threads"}</h4>
          {[...csThreads].reverse().map((t) => (
            <ThreadView key={t.id} thread={t} />
          ))}
        </section>
      )}

      <section>
        <h4>Revisions</h4>
        <div className="revs">
          {[...revisions].reverse().map((r, i, all) => (
            <div key={r.seq} className={`rev ${r.seq === rev ? "current" : ""} ${compare === r.seq ? "cmp" : ""}`}>
              <button className="mini ghost" onClick={() => void gotoRevision(r.seq)} title="View this revision">
                r{r.seq}
              </button>
              <span className="small ellipsis" title={r.cause}>
                {/* against another base than the revision before it (a stack moved): said first */}
                {r.base_ref && all[i + 1]?.base_ref && r.base_ref !== all[i + 1].base_ref && <span className="muted">base → {short(r.base_ref)} · </span>}
                {r.cause}
              </span>
              <span className="spacer" />
              <span className="small muted">{explore ? `${r.added} lines` : `+${r.added} −${r.deleted}`}</span>
              {r.seq < rev && (
                <button className="mini" title={`Interdiff r${r.seq} → r${rev}`} onClick={() => void setCompare(compare === r.seq ? null : r.seq)}>
                  {compare === r.seq ? "✕ Δ" : "Δ"}
                </button>
              )}
            </div>
          ))}
        </div>
      </section>
    </div>
  );
}

function Threads() {
  const threads = useStore((s) => s.threads);
  const sessions = useStore((s) => s.sessions);
  const [show, setShow] = useState<"open" | "all">("open");
  const [sending, setSending] = useState(false);
  // the thread last gone to stays listed even when resolved (e.g. a GitHub comment still to answer there)
  const focused = useStore((s) => (s.focusThread?.where === "threads" ? s.focusThread.id : null));
  const list = threads.filter((t) => show === "all" || t.status === "open" || t.id === focused);
  // review summaries ("Review done") keep their own button but are not part of "send all"
  const gh = threads.map((t) => [t, pendingGithub(t, sessions?.prefs.ghLogin).filter((c) => !isReviewSummary(c))] as const).filter(([, cs]) => cs.length > 0);
  const session = sessions?.sessions.find((x) => x.current) ?? sessions?.sessions[0];
  const sendAll = async () => {
    setSending(true);
    try {
      for (const [t, cs] of gh) await reply(t.id, githubHandoff(cs));
    } finally {
      setSending(false);
    }
  };
  return (
    <div>
      <div className="row-flex">
        <button className={`mini ${show === "open" ? "on" : ""}`} onClick={() => setShow("open")}>
          Open ({threads.filter((t) => t.status === "open").length})
        </button>
        <button className={`mini ${show === "all" ? "on" : ""}`} onClick={() => setShow("all")}>
          All ({threads.length})
        </button>
      </div>
      {gh.length > 0 && session && (
        <button
          className="mini bulk-send"
          disabled={sending}
          title="Quote each GitHub comment you have not answered yet to your session, one hand-off per thread"
          onClick={() => void sendAll()}
        >
          {sending ? "Sending…" : `Send ${gh.length} GitHub comment thread${gh.length === 1 ? "" : "s"} to your session «${session.title}»`}
        </button>
      )}
      {list.length === 0 && (
        <p className="muted small">
          No threads. Press <kbd>C</kbd> on a line to comment, <kbd>A</kbd> to ask an agent.
        </p>
      )}
      {[...list].reverse().map((t) => (
        <ThreadView key={t.id} thread={t} compact where="threads" />
      ))}
    </div>
  );
}

function Activity() {
  const jobs = useStore((s) => s.jobs);
  const agents = useStore((s) => s.agents);
  const threads = useStore((s) => s.threads);
  const list = [...jobs.values()].sort((a, b) => b.id - a.id);
  return (
    <div>
      <div className="agents">
        {agents.map((a) => (
          <div key={a.id} className="small">
            <AgentChip id={a.id} agents={agents} /> {a.label}{" "}
            <span className="muted">
              · {a.type}
              {a.model ? ` · ${a.model}` : ""}
              {a.available ? "" : " · not available"}
            </span>
          </div>
        ))}
      </div>
      {list.length === 0 && <p className="muted small">No agent runs yet.</p>}
      {list.map((j) => {
        const t = threads.find((x) => x.id === j.thread_id);
        return (
          <div key={j.id} className={`jobcard ${j.status}`}>
            <div className="row-flex">
              <AgentChip id={j.agent} agents={agents} />
              <span className="small">{j.kind}</span>
              <span className={`tag ${j.status}`}>{j.status}</span>
              <span className="spacer" />
              {t && (
                <a
                  className="small"
                  onClick={() =>
                    t.anchor ? gotoFile(t.anchor.path, t.anchor.line, t.anchor.side) : t.path ? gotoFile(t.path) : setState({ panel: "overview" })
                  }
                >
                  {t.path ?? "change set"}
                  {t.line_start ? `:${t.line_start}` : ""}
                </a>
              )}
            </div>
            {j.rev_after && (
              <button className="mini" onClick={() => void gotoRevision(j.rev_after!, j.rev_before ?? null)}>
                ✎ edit → r{j.rev_after} (view interdiff)
              </button>
            )}
            {j.activity.length > 0 && (
              <ul className="activity">
                {j.activity.slice(-6).map((a, i) => (
                  <li key={i}>{a}</li>
                ))}
              </ul>
            )}
            {j.error && <div className="err small">{j.error.slice(0, 300)}</div>}
          </div>
        );
      })}
    </div>
  );
}
