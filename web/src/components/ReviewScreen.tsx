import { useEffect } from "react";
import { cycleProvChips, getState, gotoRevision, openReview, setCompare, setState, setWs, useStore } from "../store";
import { DiffView } from "./DiffView";
import { FileTree } from "./FileTree";
import { Panel } from "./Panel";
import { Resizer, clampWidth } from "./Resizer";
import { attrShort } from "./Session";
import { formatKey } from "../commands";
import { openNextSteps, useNextSteps } from "./NextSteps";
import { GithubReviewButton, GithubReviewDialog } from "./GithubReview";

export function ReviewScreen({ id }: { id: number }) {
  useEffect(() => {
    void openReview(id);
  }, [id]);
  const review = useStore((s) => s.review);
  const compare = useStore((s) => s.compare);
  const error = useStore((s) => s.error);
  const sidebar = useStore((s) => s.sidebar);
  const panel = useStore((s) => s.panel);
  // Keep stored widths valid when the window shrinks (the diff always keeps a usable width).
  useEffect(() => {
    const fit = () => {
      // Sequentially, so the second clamp sees the first one's result (panel gives way first).
      const pw = clampWidth("panelWidth", getState().panelWidth);
      if (pw !== getState().panelWidth) setState({ panelWidth: pw });
      const sw = clampWidth("sidebarWidth", getState().sidebarWidth);
      if (sw !== getState().sidebarWidth) setState({ sidebarWidth: sw });
    };
    fit();
    window.addEventListener("resize", fit);
    return () => window.removeEventListener("resize", fit);
  }, []);
  if (error)
    return (
      <div className="center">
        <p className="err">{error}</p>
        <a href="#/">← all reviews</a>
      </div>
    );
  if (!review)
    return (
      <div className="center">
        <div className="spinner big" />
      </div>
    );
  return (
    // plain code on the whole codebase; "Δ since rN" (after a sync) is a diff and looks like one
    <div className={`screen ${review.kind === "explore" && compare === null ? "explore" : ""}`}>
      <TopBar />
      <NewRevisionBanner />
      <HighlightBanner />
      <div className="main">
        {sidebar && <FileTree />}
        {sidebar && <Resizer which="sidebar" />}
        <DiffView />
        {panel && <Resizer which="panel" />}
        <Panel />
      </div>
      <GithubReviewDialog />
    </div>
  );
}

function TopBar() {
  const review = useStore((s) => s.review)!;
  const revisions = useStore((s) => s.revisions);
  const rev = useStore((s) => s.rev);
  const compare = useStore((s) => s.compare);
  const ws = useStore((s) => s.ws);
  const hide = useStore((s) => s.hideReviewed);
  const next = useNextSteps();
  const showProv = useStore((s) => s.showProv);
  const chips = useStore((s) => s.provChips);
  const hasProv = useStore((s) => (s.sessions?.sessions.length ?? 0) > 0 || Object.keys(s.provAttrs).length > 0);
  const progress = useStore((s) => s.progress);
  const jobs = useStore((s) => s.jobs);
  const running = [...jobs.values()].filter((j) => j.status === "running" || j.status === "queued").length;
  const pct = progress.total ? Math.round((100 * progress.reviewed) / progress.total) : 100;
  const latest = revisions[revisions.length - 1]?.seq ?? rev;
  return (
    <header className="topbar">
      <a href="#/" className="logo" title="All reviews (g h)">
        ◧
      </a>
      <span className="title ellipsis" title={review.title}>
        {review.title}
      </span>
      <select className="mini" value={rev} onChange={(e) => void gotoRevision(Number(e.target.value))} title="Revision">
        {[...revisions].reverse().map((r) => (
          <option key={r.seq} value={r.seq}>
            r{r.seq}
            {r.seq === latest ? " (latest)" : ""} · {r.cause}
          </option>
        ))}
      </select>
      <select
        className={`mini ${compare !== null ? "on" : ""}`}
        value={compare ?? ""}
        onChange={(e) => void setCompare(e.target.value === "" ? null : Number(e.target.value))}
        title="Compare against (V)"
      >
        <option value="">{review.kind === "explore" ? "the whole codebase" : "vs base (full change)"}</option>
        {revisions
          .filter((r) => r.seq < rev)
          .reverse()
          .map((r) => (
            <option key={r.seq} value={r.seq}>
              Δ since r{r.seq}
            </option>
          ))}
      </select>
      <button className={`mini ${ws ? "on" : ""}`} onClick={() => void setWs(!ws)} title="Hide whitespace-only changes (W)">
        ␣ {ws ? "ignoring ws" : "ws"}
      </button>
      <button className={`mini ${hide ? "on" : ""}`} onClick={() => setState({ hideReviewed: !hide })} title="Show only what still needs review (H)">
        {hide ? "◉ to-do only" : "○ to-do only"}
      </button>
      {hasProv && (
        <button
          className={`mini ${showProv && chips !== "off" ? "on" : ""}`}
          onClick={cycleProvChips}
          title={`Turn chips on the lines (which session turn wrote them): full labels → short → hidden. The gutter stripe stays. (${formatKey("Shift+O")})`}
        >
          {!showProv || chips === "off" ? "T off" : chips === "short" ? "T26" : "T26 · …"}
        </button>
      )}
      <span className="spacer" />
      {next.label && review.kind !== "explore" && (
        <button
          className={`mini next-btn ${next.step === "wait" ? "" : "primary"}`}
          onClick={openNextSteps}
          title="What to do now that you have reviewed (Overview → Next steps)"
        >
          {next.step === "wait" && next.target?.busy ? <span className="spinner" /> : null} {next.label} ▸
        </button>
      )}
      <GithubReviewButton />
      {running > 0 && (
        <button className="mini" onClick={() => setState({ panel: "activity" })} title="Agent activity">
          <span className="spinner" /> {running} agent{running > 1 ? "s" : ""} working
        </button>
      )}
      {compare === null && (
        <span
          className="topprog"
          title={
            review.kind === "explore" ? `${progress.reviewed}/${progress.total} lines read` : `${progress.reviewed}/${progress.total} changed lines reviewed`
          }
        >
          <span className="bar">
            <span className="fill" style={{ width: `${pct}%` }} />
          </span>
          {pct}%{progress.fresh ? <span className="badge new">{progress.fresh} new</span> : null}
        </span>
      )}
      {compare !== null && (
        <span className="tag cmp">
          interdiff r{compare} → r{rev} (read-only)
        </span>
      )}
      <button className="mini" onClick={() => setState({ palette: { open: true, mode: "all", query: "" } })} title="Command palette">
        <kbd>{formatKey("Mod+k")}</kbd>
      </button>
      <button className="mini ghost" onClick={() => setState({ help: true })} title="Keyboard shortcuts (?)">
        ?
      </button>
    </header>
  );
}

function NewRevisionBanner() {
  const nr = useStore((s) => s.newRevision);
  const revisions = useStore((s) => s.revisions);
  const rev = useStore((s) => s.rev);
  if (!nr) return null;
  const r = revisions.find((x) => x.seq === nr);
  return (
    <div className="banner">
      <b>New revision r{nr}</b>
      <span className="muted">{r?.cause}</span>
      <button className="mini primary" onClick={() => void gotoRevision(nr, null)}>
        Load <kbd>.</kbd>
      </button>
      <button className="mini" onClick={() => void gotoRevision(nr, rev)}>
        Show only what changed (r{rev}→r{nr})
      </button>
      <button className="mini ghost" onClick={() => setState({ newRevision: null })}>
        ✕
      </button>
    </div>
  );
}

/** Highlight mode dims every line not written by one turn: say so, and make it obvious how to leave it. */
function HighlightBanner() {
  const key = useStore((s) => s.turnFocus);
  const attr = useStore((s) => (s.turnFocus ? s.provAttrs[s.turnFocus] : undefined));
  if (!key) return null;
  return (
    <div className="banner hl-banner">
      <b>Highlighting the lines from {attr ? attrShort(attr) : "one turn"}</b>
      <span className="muted">everything else is dimmed</span>
      <button className="mini primary" onClick={() => setState({ turnFocus: null })}>
        Show all <kbd>Esc</kbd>
      </button>
    </div>
  );
}
