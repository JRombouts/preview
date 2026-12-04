// The "Session" tab: the Claude Code session(s) that wrote this change — what was asked, what the agent said,
// and which lines each turn produced (provenance). Clicking a line's provenance chip lands here.

import { useEffect, useMemo, useRef, useState } from "react";
import { api } from "../api";
import { ensureProvForSessionTab, setAuthorPref, setSessionLink, setTurnFocus, toggleProv, useStore } from "../store";
import { tildify } from "../paths";
import type { Attr, TurnDetailInfo, TurnInfo, Via } from "../types";
import { gotoFile } from "../nav";
import { Markdown } from "./Markdown";
import { Composer } from "./Thread";

// ---- helpers shared with the diff -----------------------------------------------------------------------

function hash(s: string): number {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 16777619);
  return h >>> 0;
}

export function attrColor(key: string): string {
  if (key.startsWith("r:")) return "var(--muted)";
  if (key.startsWith("c:")) return "hsl(30 15% 55%)";
  return `hsl(${hash(key) % 360} 62% 55%)`;
}

export function attrShort(a: Attr, short = false): string {
  const cut = (s: string, n: number) => (s.length > n ? s.slice(0, n - 1) + "…" : s);
  if (short)
    switch (a.kind) {
      case "turn":
        return `T${a.turn}`;
      case "job":
        return a.session?.split(" ")[0] ?? "agent";
      case "rev":
        return `r${a.rev}`;
      case "commit":
        return a.commit?.slice(0, 7) ?? "commit";
    }
  switch (a.kind) {
    case "turn":
      return `T${a.turn} · ${cut(a.label, 42)}`;
    case "job":
      return `${a.session?.split(" ")[0] ?? "agent"} · ${cut(a.label, 36)}`;
    case "rev":
      return `r${a.rev} · ${cut(a.label, 30)}`;
    case "commit":
      return `${a.commit?.slice(0, 7)} · ${cut(a.label, 34)}`;
  }
}

export function viaText(v: Via): string {
  return v === "r"
    ? "from the review's revision history"
    : v === "e"
      ? "matches an edit the session made"
      : v === "c"
        ? "first appeared in a commit; credited to the last turn before it that wrote this file"
        : "same as the surrounding lines";
}

function ago(ts: number | null): string {
  if (!ts) return "";
  const d = Date.now() - ts;
  if (d < 60_000) return "just now";
  if (d < 3600_000) return `${Math.round(d / 60_000)} min ago`;
  if (d < 86400_000) return `${Math.round(d / 3600_000)} h ago`;
  return new Date(ts).toLocaleDateString(undefined, { month: "short", day: "numeric" });
}

function when(ts: number): string {
  return new Date(ts).toLocaleString(undefined, { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });
}

function dur(t: TurnInfo): string {
  if (!t.end) return "running";
  const m = Math.round((t.end - t.start) / 60_000);
  return m < 1 ? "<1 min" : m < 90 ? `${m} min` : `${Math.round(m / 60)} h`;
}

// ---- panel ------------------------------------------------------------------------------------------------

export function SessionPanel() {
  const info = useStore((s) => s.sessions);
  const prov = useStore((s) => s.prov);
  const attrs = useStore((s) => s.provAttrs);
  const focus = useStore((s) => s.turnFocus);
  const selected = useStore((s) => s.turnSelected);
  const showProv = useStore((s) => s.showProv);
  const files = useStore((s) => s.files);
  const [showOther, setShowOther] = useState(false);
  const [onlyHere, setOnlyHere] = useState(false);
  const linked = !!info?.sessions.length;
  // per-turn line counts need provenance beyond the files on screen (bounded to the first 200 files)
  useEffect(() => {
    if (linked && showProv) ensureProvForSessionTab();
  }, [linked, showProv, files]);

  // changed lines per attribution, over the files whose provenance is loaded
  const counts = useMemo(() => {
    const m = new Map<string, number>();
    for (const r of prov.values()) for (const [a, b, k] of r) m.set(k, (m.get(k) ?? 0) + b - a + 1);
    return m;
  }, [prov]);
  const totalAdded = useMemo(() => files.filter((f) => prov.has(f.path)).reduce((n, f) => n + f.added, 0), [files, prov]);
  const attributed = [...counts.values()].reduce((a, b) => a + b, 0);

  if (!info) return <div className="muted small pad">Looking for Claude Code sessions…</div>;
  // Turns on this branch, plus turns that ran while the session was on another branch (stacked PRs, temporary
  // worktrees) but wrote lines that are in this change — one chronological story.
  const known = new Set(info.turns.map((t) => t.key));
  const offBranch: TurnInfo[] = Object.values(attrs)
    .filter((a) => a.kind === "turn" && !known.has(a.key) && counts.get(a.key))
    .map(
      (a) =>
        ({
          key: a.key,
          sid: a.sid!,
          idx: a.turn!,
          session: a.session ?? "",
          start: a.ts ?? 0,
          end: null,
          prompt: a.label.split(" → ")[0],
          label: a.label,
          final: "",
          files: [],
          tools: {},
          bash: 0,
          interrupted: false,
          onBranch: false,
          branch: null,
          model: null,
          stub: true,
        }) as TurnInfo,
    );
  const turns = [...info.turns, ...offBranch].filter((t) => !onlyHere || counts.get(t.key)).sort((a, b) => a.start - b.start);
  const jobs = Object.values(attrs).filter((a) => (a.kind === "job" || a.kind === "commit" || a.kind === "rev") && counts.get(a.key));

  return (
    <div className="session-panel">
      {!info.sessions.length ? (
        <section>
          <p className="muted">No Claude Code session found that worked on {info.branch ? <code>{info.branch}</code> : "this change"} in this repository.</p>
          <p className="small muted">
            Sessions are discovered from <code>~/.claude/projects</code> by repository and branch. You can link one by hand below.
          </p>
        </section>
      ) : (
        <section>
          <div className="row between">
            <h4>
              Written in {info.sessions.length === 1 ? "this session" : `${info.sessions.length} sessions`}
              {info.branch && (
                <>
                  {" "}
                  on <code>{info.branch}</code>
                </>
              )}
            </h4>
          </div>
          {info.sessions.map((s) => (
            <div key={s.sid} className="sess-card">
              <div className="row">
                <span
                  className={`live-dot ${s.busy ? "busy" : s.live ? "live" : ""}`}
                  title={s.busy ? "working on a turn now" : s.live ? "active in the last 15 minutes" : "idle"}
                />
                <b className="ellipsis">{s.title}</b>
                <span className="spacer" />
                <button
                  className="mini ghost"
                  title={s.state === "pinned" ? "Unlink" : "Not related: hide"}
                  onClick={() => void setSessionLink(s.sid, s.state === "pinned" ? null : "hidden")}
                >
                  ✕
                </button>
              </div>
              <div className="small muted">
                {s.cwd ? tildify(s.cwd) : null} · {s.branchTurns} of {s.turns} turns on this branch · last active {ago(s.lastTs)}
                {/* spaces between the tags: a line may break there */}
                {s.current && (
                  <>
                    {" "}
                    <span className="tag ok">current context is this branch</span>
                  </>
                )}
                {s.sameCheckout && (
                  <>
                    {" "}
                    <span className="tag">same checkout: one revision per turn</span>
                  </>
                )}
              </div>
            </div>
          ))}
          <label className="small row wraprow">
            <span className="muted">@claude answers</span>
            <select className="mini" value={info.prefs.author ?? "auto"} onChange={(e) => void setAuthorPref(e.target.value as "auto")}>
              <option value="auto">as a fork of the session when its current work is this branch, else with its transcript</option>
              <option value="fork">always as a fork of the session (its full memory)</option>
              <option value="digest">with the session's requests and replies (fresh agent)</option>
              <option value="off">without session context</option>
            </select>
          </label>
          <div className="small muted row wraprow">
            {showProv ? (
              <span>
                {attributed} of {totalAdded} added lines attributed{prov.size < files.length ? ` (in the ${prov.size} files analysed)` : ""}
              </span>
            ) : (
              <span>Provenance hidden</span>
            )}
            <button className="mini ghost" onClick={toggleProv} title="Show or hide provenance in the diff (stripe and chips)">
              {showProv ? "hide in diff" : "show in diff"}
            </button>
            <label>
              <input type="checkbox" checked={onlyHere} onChange={(e) => setOnlyHere(e.target.checked)} /> only turns that wrote lines here
            </label>
          </div>
        </section>
      )}

      {turns.length > 0 && (
        <section>
          <h4>Turns{offBranch.length ? ` (${info.turns.length} on this branch, ${offBranch.length} elsewhere that wrote lines here)` : " on this branch"}</h4>
          <div className="turns">
            {turns.map((t) => (
              <TurnCard key={t.key} t={t} lines={counts.get(t.key) ?? 0} selected={selected === t.key} highlighted={focus === t.key} />
            ))}
          </div>
        </section>
      )}
      {jobs.length > 0 && (
        <section>
          <h4>Also wrote lines here</h4>
          {jobs.map((a) => (
            <div
              key={a.key}
              className={`turn mini-turn ${focus === a.key ? "focused" : ""}`}
              title="Highlight these lines in the diff"
              onClick={() => setTurnFocus(a.key)}
            >
              <span className="pv-dot" style={{ background: attrColor(a.key) }} />
              <span className="ellipsis">{attrShort(a)}</span>
              <span className="spacer" />
              <span className="small muted">{counts.get(a.key)} lines</span>
            </div>
          ))}
        </section>
      )}

      {info.candidates.length > 0 && (
        <section>
          <button className="mini ghost" onClick={() => setShowOther(!showOther)}>
            {showOther ? "▾" : "▸"} Other sessions in this repository ({info.candidates.length})
          </button>
          {showOther &&
            info.candidates.map((c) => (
              <div key={c.sid} className="row small cand">
                <span className="ellipsis muted" title={c.sid}>
                  {c.cwd ? tildify(c.cwd) : null} · {ago(c.mtimeMs)}
                  {c.state === "hidden" ? " · hidden" : ""}
                </span>
                <span className="spacer" />
                <button className="mini" onClick={() => void setSessionLink(c.sid, "pinned")}>
                  Link
                </button>
              </div>
            ))}
        </section>
      )}
    </div>
  );
}

function TurnCard({ t: t0, lines, selected, highlighted }: { t: TurnInfo; lines: number; selected: boolean; highlighted: boolean }) {
  const reviewId = useStore((s) => s.reviewId);
  const changed = useStore((s) => s.files);
  const [open, setOpen] = useState(false);
  const [detail, setDetail] = useState<TurnDetailInfo | null>(null);
  const t: TurnInfo = detail ?? t0;
  useEffect(() => {
    if (open && (t0 as TurnInfo & { stub?: boolean }).stub && !detail && reviewId) void api.turn(reviewId, t0.sid, t0.idx).then(setDetail, () => {});
  }, [open, t0, detail, reviewId]);
  const [asking, setAsking] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (selected) {
      setOpen(true);
      ref.current?.scrollIntoView({ block: "nearest", behavior: "smooth" });
    }
  }, [selected]);
  const changedSet = useMemo(() => new Set(changed.map((f) => f.path)), [changed]);
  const first = t.prompt.split("\n").find((l) => l.trim()) ?? "";
  const loadDetail = async () => {
    if (!reviewId) return;
    setDetail(await api.turn(reviewId, t.sid, t.idx));
  };
  const nTools = Object.entries(t.tools)
    .filter(([k]) => k !== "Read")
    .map(([k, v]) => `${v} ${k === "Bash" ? "shell" : k}`)
    .join(", ");
  return (
    <div ref={ref} className={`turn ${selected || highlighted ? "focused" : ""} ${t.onBranch ? "" : "off-branch"}`}>
      <div className="turn-head" onClick={() => setOpen(!open)}>
        <span className="pv-dot" style={{ background: attrColor(t.key) }} />
        <b>T{t.idx}</b>
        <span className="muted small">
          {when(t.start)}
          {(t0 as TurnInfo & { stub?: boolean }).stub && !detail ? "" : ` · ${dur(t)}`}
          {t.interrupted ? " · interrupted" : ""}
          {!t.onBranch && <span title={`on branch ${t.branch ?? "?"}`}> · other branch</span>}
        </span>
        <span className="spacer" />
        {lines > 0 && (
          <button
            className={`mini ${highlighted ? "on" : ""}`}
            title={highlighted ? "Stop highlighting (Esc)" : "Highlight this turn's lines in the diff (dims everything else)"}
            onClick={(e) => {
              e.stopPropagation();
              setTurnFocus(t.key);
            }}
          >
            {highlighted ? "✕ highlighting" : `${lines} lines here`}
          </button>
        )}
      </div>
      <div className={`turn-prompt ${open ? "" : "clamp"}`} onClick={() => setOpen(true)}>
        {open ? t.prompt : first}
      </div>
      {!open && t.label && !t.label.startsWith(first.slice(0, 30)) && (
        <div className="turn-label small muted">{t.label.includes(" → ") ? t.label.split(" → ").slice(1).join(" → ") : t.label}</div>
      )}
      {open && (
        <div className="turn-body">
          {t.final && (
            <div className="turn-final">
              <div className="small muted">Claude, at the end of the turn:</div>
              <Markdown text={t.final} />
            </div>
          )}
          {t.files.length > 0 && (
            <div className="turn-files">
              {t.files.map((f) => (
                <button
                  key={f}
                  className={`mini ${changedSet.has(f) ? "" : "ghost"}`}
                  title={changedSet.has(f) ? "Open in the diff" : "Not part of this change set"}
                  onClick={() => changedSet.has(f) && gotoFile(f)}
                >
                  {f.split("/").pop()}
                </button>
              ))}
            </div>
          )}
          <div className="small muted">{nTools || "no tool calls"}</div>
          <div className="row wraprow">
            <button className="mini" onClick={() => setAsking(!asking)}>
              Ask about this turn
            </button>
            {!detail && (
              <button className="mini ghost" onClick={() => void loadDetail()}>
                Full record
              </button>
            )}
          </div>
          {asking && (
            <Composer
              target={{ path: null, side: null, lineStart: null, lineEnd: null }}
              initial={`@claude About T${t.idx} ("${first.slice(0, 80)}"): `}
              onCancel={() => setAsking(false)}
            />
          )}
          {detail && (
            <div className="turn-detail">
              {detail.texts.length > 1 && (
                <details>
                  <summary className="small">Everything Claude wrote in this turn ({detail.texts.length} messages)</summary>
                  {detail.texts.map((x, i) => (
                    <Markdown key={i} text={x} />
                  ))}
                </details>
              )}
              {detail.bashCommands.length > 0 && (
                <details>
                  <summary className="small">Shell commands ({detail.bash})</summary>
                  <pre className="small">{detail.bashCommands.join("\n")}</pre>
                </details>
              )}
              {detail.edits.length > 0 && (
                <details>
                  <summary className="small">File edits ({detail.edits.length})</summary>
                  <ul className="small">
                    {detail.edits.map((e, i) => (
                      <li key={i}>
                        {e.tool} {e.file} (+{e.lines})
                      </li>
                    ))}
                  </ul>
                </details>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
