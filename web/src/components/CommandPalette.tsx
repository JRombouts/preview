import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { commands, formatKey } from "../commands";
import { explain, getState, gotoRevision, setCompare, setDefaultAgent, setState, useStore } from "../store";
import { actionTarget, gotoFile } from "../nav";

interface Item {
  id: string;
  title: string;
  subtitle?: string;
  section: string;
  keys?: string[];
  run: () => void | Promise<unknown>;
}

/** Subsequence fuzzy match with bonuses for word starts and runs. Returns -1 when no match. */
function fuzzy(q: string, s: string): number {
  if (!q) return 0;
  const ql = q.toLowerCase();
  const sl = s.toLowerCase();
  let score = 0;
  let qi = 0;
  let run = 0;
  for (let i = 0; i < sl.length && qi < ql.length; i++) {
    if (sl[i] === ql[qi]) {
      const start = i === 0 || /[\s/._\-]/.test(sl[i - 1]);
      run++;
      score += 1 + (start ? 3 : 0) + run * 0.5;
      qi++;
    } else run = 0;
  }
  if (qi < ql.length) return -1;
  const idx = sl.indexOf(ql);
  if (idx >= 0) score += 10 + (idx === 0 ? 5 : 0);
  return score - s.length * 0.01;
}

export function CommandPalette() {
  const palette = useStore((s) => s.palette);
  const files = useStore((s) => s.files);
  const threads = useStore((s) => s.threads);
  const templates = useStore((s) => s.templates);
  const agents = useStore((s) => s.agents);
  const revisions = useStore((s) => s.revisions);
  const rev = useStore((s) => s.rev);
  const defaultAgent = useStore((s) => s.defaultAgent);
  const [q, setQ] = useState(palette.query);
  const [sel, setSel] = useState(0);
  const input = useRef<HTMLInputElement>(null);
  const list = useRef<HTMLDivElement>(null);
  // Focus synchronously on open so keys typed right after the shortcut (fast typists) are not lost.
  useLayoutEffect(() => {
    if (palette.open) {
      setQ(palette.query);
      setSel(0);
      input.current?.focus();
    }
    // the query is taken once, on opening: typing afterwards must not reset it
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [palette.open, palette.mode]);

  const target = useMemo(() => (palette.open && palette.mode === "explain" ? actionTarget().comment : null), [palette.open, palette.mode]);
  const targetLabel = target?.path
    ? `${target.path}${target.lineStart ? `:${target.lineStart}${target.lineEnd !== target.lineStart ? "-" + target.lineEnd : ""}` : ""}`
    : "the whole change set";

  const items = useMemo((): Item[] => {
    if (!palette.open) return [];
    const close = () => setState({ palette: { ...getState().palette, open: false } });
    const out: Item[] = [];
    const fileItems = () =>
      files.map((f) => ({
        id: "file:" + f.path,
        title: f.path,
        subtitle: `${f.status} +${f.added} −${f.deleted}${f.total ? ` · ${Math.round((100 * f.reviewed) / f.total)}% reviewed` : ""}${f.fresh ? ` · ${f.fresh} new` : ""}`,
        section: "Files",
        run: () => (close(), gotoFile(f.path)),
      }));
    if (palette.mode === "files") return fileItems();
    if (palette.mode === "agent")
      return agents.map((a) => ({
        id: "agent:" + a.id,
        title: `@${a.id} — ${a.label}`,
        subtitle: `${a.type}${a.model ? " · " + a.model : ""}${a.available ? "" : " · not available"}${a.id === defaultAgent ? " · current default" : ""}`,
        section: "Default agent",
        run: () => (close(), setDefaultAgent(a.id)),
      }));
    if (palette.mode === "compare") {
      out.push({ id: "cmp:base", title: "Full diff against base", subtitle: "the whole change", section: "Compare", run: () => (close(), setCompare(null)) });
      for (const r of [...revisions].reverse()) {
        if (r.seq < rev)
          out.push({
            id: "cmp:" + r.seq,
            title: `What changed since r${r.seq}`,
            subtitle: `r${r.seq} → r${rev} · r${r.seq} was “${r.cause}” · ${new Date(r.created_at).toLocaleString()}`,
            section: "Compare",
            run: () => (close(), setCompare(r.seq)),
          });
        if (r.seq !== rev)
          out.push({
            id: "goto:" + r.seq,
            title: `View revision r${r.seq}`,
            subtitle: `${r.cause} · ${r.files} files +${r.added} −${r.deleted}`,
            section: "Revisions",
            run: () => (close(), gotoRevision(r.seq)),
          });
      }
      return out;
    }
    if (palette.mode === "explain") {
      const scope = !target?.path ? "changeset" : target.lineStart ? "lines" : "file";
      const ordered = [...agents].sort((a, b) => (a.id === defaultAgent ? -1 : b.id === defaultAgent ? 1 : 0));
      for (const a of ordered)
        for (const t of templates) {
          if (!t.scopes.includes(scope as never)) continue;
          if (t.mode === "exec" && !a.canExec) continue;
          out.push({
            id: `x:${a.id}:${t.id}`,
            title: `${t.label}${a.id === defaultAgent ? "" : ` with @${a.id}`}`,
            subtitle: t.hint,
            section: a.id === defaultAgent ? `Ask @${a.id}` : `Other agents`,
            run: () => (close(), explain(t.id, a.id, target ?? { path: null, side: null, lineStart: null, lineEnd: null })),
          });
        }
      return out;
    }
    for (const c of commands) {
      if (c.hidden || (c.when && !c.when())) continue;
      out.push({ id: "cmd:" + c.id, title: c.title, section: c.section, keys: c.keys, run: () => (close(), c.run()) });
    }
    if (q) {
      out.push(...fileItems());
      for (const t of threads) {
        const first = t.comments[0]?.body ?? "";
        out.push({
          id: "thread:" + t.id,
          title: first.replace(/\s+/g, " ").slice(0, 100),
          subtitle: `${t.path ?? "change set"}${t.line_start ? ":" + t.line_start : ""} · ${t.status} · ${t.comments.length} comments`,
          section: "Threads",
          run: () => (close(), t.anchor ? gotoFile(t.anchor.path, t.anchor.line, t.anchor.side) : t.path ? gotoFile(t.path) : setState({ panel: "overview" })),
        });
      }
    }
    return out;
  }, [palette.open, palette.mode, files, threads, templates, agents, revisions, rev, defaultAgent, q, target]);

  const ranked = useMemo(() => {
    if (!q) return items.slice(0, 400);
    const scored = items
      .map((it) => ({ it, s: Math.max(fuzzy(q, it.title), fuzzy(q, it.subtitle ?? "") - 4, fuzzy(q, it.section) - 6) }))
      .filter((x) => x.s >= 0)
      .sort((a, b) => b.s - a.s)
      .slice(0, 200)
      .map((x) => x.it);
    if (palette.mode === "explain" || palette.mode === "all") {
      // Free-form question to the default agent.
      ranked_push(scored, {
        id: "ask",
        title: `Ask @${defaultAgent}: “${q}”`,
        subtitle: `about ${palette.mode === "explain" ? targetLabel : "the current selection"}`,
        section: "Ask",
        run: () => {
          setState({ palette: { ...getState().palette, open: false } });
          const t = palette.mode === "explain" ? target : actionTarget().comment;
          void explain("explain", defaultAgent, t ?? { path: null, side: null, lineStart: null, lineEnd: null }, q);
        },
      });
    }
    return scored;
  }, [items, q, defaultAgent, palette.mode, target, targetLabel]);

  useEffect(() => {
    list.current?.querySelector(".pitem.sel")?.scrollIntoView({ block: "nearest" });
  }, [sel]);

  if (!palette.open) return null;
  const placeholder =
    palette.mode === "files"
      ? "Go to file…"
      : palette.mode === "explain"
        ? `Explain ${targetLabel}… (or type a question)`
        : palette.mode === "compare"
          ? "Compare with revision…"
          : palette.mode === "agent"
            ? "Default agent…"
            : "Type a command, file, or thread…";

  let lastSection = "";
  return (
    <div className="overlay" onMouseDown={() => setState({ palette: { ...palette, open: false } })}>
      <div className="palette" onMouseDown={(e) => e.stopPropagation()}>
        <input
          ref={input}
          autoFocus
          value={q}
          placeholder={placeholder}
          onChange={(e) => {
            setQ(e.target.value);
            setSel(0);
          }}
          onKeyDown={(e) => {
            if (e.key === "ArrowDown" || (e.ctrlKey && e.key === "n")) {
              e.preventDefault();
              setSel((s) => Math.min(ranked.length - 1, s + 1));
            } else if (e.key === "ArrowUp" || (e.ctrlKey && e.key === "p")) {
              e.preventDefault();
              setSel((s) => Math.max(0, s - 1));
            } else if (e.key === "Enter") {
              e.preventDefault();
              void ranked[sel]?.run();
            } else if (e.key === "Escape") {
              e.preventDefault();
              e.stopPropagation();
              setState({ palette: { ...palette, open: false } });
            }
          }}
        />
        <div className="plist" ref={list}>
          {ranked.length === 0 && <div className="pempty muted">No matches</div>}
          {ranked.map((it, i) => {
            const head = it.section !== lastSection ? ((lastSection = it.section), (<div className="psection">{it.section}</div>)) : null;
            return (
              <div key={it.id}>
                {head}
                <div className={`pitem ${i === sel ? "sel" : ""}`} onMouseMove={() => setSel(i)} onClick={() => void it.run()}>
                  <span className="ptitle">{it.title}</span>
                  {it.subtitle && <span className="psub muted">{it.subtitle}</span>}
                  <span className="spacer" />
                  {it.keys?.slice(0, 2).map((k) => (
                    <kbd key={k}>{formatKey(k)}</kbd>
                  ))}
                </div>
              </div>
            );
          })}
        </div>
        <div className="pfoot muted small">
          ↑↓ navigate · Enter run · Esc close · <kbd>{formatKey("Mod+k")}</kbd> commands · <kbd>T</kbd> files · <kbd>E</kbd> explain · <kbd>V</kbd> compare
        </div>
      </div>
    </div>
  );
}

function ranked_push(arr: Item[], it: Item) {
  arr.push(it);
}

export function HelpOverlay() {
  const help = useStore((s) => s.help);
  if (!help) return null;
  const sections = new Map<string, typeof commands>();
  for (const c of commands) {
    if (!c.keys?.length) continue;
    let a = sections.get(c.section);
    if (!a) sections.set(c.section, (a = []));
    a.push(c);
  }
  return (
    <div className="overlay" onMouseDown={() => setState({ help: false })}>
      <div className="help" onMouseDown={(e) => e.stopPropagation()}>
        <h2>Keyboard shortcuts</h2>
        <div className="help-grid">
          {[...sections].map(([name, cs]) => (
            <div key={name}>
              <h3>{name}</h3>
              {cs.map((c) => (
                <div key={c.id} className="hrow">
                  <span>{c.title}</span>
                  <span className="spacer" />
                  {c.keys!.slice(0, 2).map((k) => (
                    <kbd key={k}>{formatKey(k)}</kbd>
                  ))}
                </div>
              ))}
            </div>
          ))}
        </div>
        <p className="muted small">
          Everything is also in the command palette (<kbd>{formatKey("Mod+k")}</kbd>). Lines get a coloured bar: <span className="legend st-u" /> not reviewed,{" "}
          <span className="legend st-n" /> new since your review, <span className="legend st-seen" /> seen but not marked, <span className="legend st-r" />{" "}
          reviewed.
        </p>
      </div>
    </div>
  );
}
