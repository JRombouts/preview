import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { commands, formatKey } from "../commands";
import { api } from "../api";
import type { SearchResult } from "../../../server/search";
import { explain, getState, gotoRevision, setCompare, setDefaultAgent, setState, useStore } from "../store";
import { actionTarget, gotoFile, openFile } from "../nav";
import { goToHit, isName, lookup } from "../symbols";
import type { SymbolHit } from "../../../server/symbols";

interface Item {
  id: string;
  title: string;
  /** the title as shown, when it is more than text (a search hit with its match marked) */
  titleNode?: ReactNode;
  subtitle?: string;
  section: string;
  keys?: string[];
  /** shown, but not something to go to (a match in a file outside the change) */
  muted?: boolean;
  run: () => void | Promise<unknown>;
}

/** A search query as typed: `/…/` is a regular expression; smart case (capitals make it case-sensitive). */
function parseSearch(typed: string): { query: string; regex: boolean } {
  const t = typed.trim();
  const m = /^\/(.+)\/$/.exec(t);
  return m ? { query: m[1], regex: true } : { query: t, regex: false };
}

/** The text with what the search matched marked. */
function marked(text: string, query: string, regex: boolean): ReactNode {
  let re: RegExp;
  try {
    re = new RegExp(regex ? query : query.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), query === query.toLowerCase() ? "gi" : "g");
  } catch {
    return text;
  }
  const out: ReactNode[] = [];
  let at = 0;
  for (const m of text.matchAll(re)) {
    if (!m[0]) break;
    out.push(text.slice(at, m.index), <mark key={m.index}>{m[0]}</mark>);
    at = m.index! + m[0].length;
  }
  out.push(text.slice(at));
  return out;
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
  const reviewId = useStore((s) => s.reviewId);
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
    // the query is taken once, on opening (or when a looked-up name's results replace the choice of names): typing
    // afterwards must not reset it
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [palette.open, palette.mode, palette.symbol?.name]);

  // code search: the server's matches for what is typed (after a short pause)
  const searching = palette.open && palette.mode === "search";
  const [found, setFound] = useState<SearchResult | null>(null);
  useEffect(() => {
    if (!searching || !reviewId) return;
    const { query, regex } = parseSearch(q);
    if (query.length < 2) return setFound(null);
    let live = true;
    const t = window.setTimeout(() => {
      api
        .search(reviewId, rev, query, regex)
        .then((r) => live && (setFound(r), setSel(0)))
        .catch((e) => live && setFound({ hits: [], truncated: false, error: (e as Error).message }));
    }, 150);
    return () => {
      live = false;
      clearTimeout(t);
    };
  }, [searching, reviewId, rev, q]);

  // the file finder also offers the revision's other files (to read), once something is typed
  const finding = palette.open && (palette.mode === "files" || palette.mode === "all") && !!q;
  const [tree, setTree] = useState<{ key: string; paths: string[] } | null>(null);
  const treeKey = `${reviewId}|${rev}`;
  useEffect(() => {
    if (!finding || !reviewId || tree?.key === treeKey) return;
    let live = true;
    api
      .tree(reviewId, rev)
      .then((r) => live && setTree({ key: treeKey, paths: r.paths }))
      .catch(() => {});
    return () => {
      live = false;
    };
  }, [finding, reviewId, rev, treeKey, tree?.key]);

  const target = useMemo(() => (palette.open && palette.mode === "explain" ? actionTarget().comment : null), [palette.open, palette.mode]);
  const targetLabel = target?.path
    ? `${target.path}${target.lineStart ? `:${target.lineStart}${target.lineEnd !== target.lineStart ? "-" + target.lineEnd : ""}` : ""}`
    : "the whole change set";

  const items = useMemo((): Item[] => {
    if (!palette.open) return [];
    const close = () => setState({ palette: { ...getState().palette, open: false } });
    const out: Item[] = [];
    const fileItems = () => {
      const out: Item[] = files.map((f) => ({
        id: "file:" + f.path,
        title: f.path,
        subtitle: `${f.status} +${f.added} −${f.deleted}${f.total ? ` · ${Math.round((100 * f.reviewed) / f.total)}% reviewed` : ""}${f.fresh ? ` · ${f.fresh} new` : ""}`,
        section: "Files",
        run: () => (close(), gotoFile(f.path)),
      }));
      if (q && tree?.key === `${reviewId}|${rev}`) {
        const inChange = new Set(files.map((f) => f.path));
        for (const p of tree.paths)
          if (!inChange.has(p))
            out.push({ id: "other:" + p, title: p, subtitle: "opens to read", section: "Not in this change", run: () => (close(), openFile(p), gotoFile(p)) });
      }
      return out;
    };
    if (palette.mode === "files") return fileItems();
    if (palette.mode === "symbol") {
      const sp = palette.symbol;
      if (!sp) return [];
      const verb = sp.want === "def" ? "Go to the definition of" : "Find the usages of";
      if (!sp.name) {
        // a choice of the names on the cursor line, or any name typed
        // (any other name typed is offered after these: see `ranked`)
        return (sp.names ?? []).map((n) => ({ id: "name:" + n, title: n, section: verb, run: () => void lookup(n, sp.want, true) }));
      }
      const r = sp.result;
      if (!r) return [];
      const outside = (h: SymbolHit) => (h.inChange ? "" : " · not in this change");
      const hit = (h: SymbolHit, section: string, subtitle: string): Item => ({
        id: `${h.kind}:${h.path}:${h.line}`,
        title: h.text.trim() || "(blank line)",
        titleNode: marked(h.text.trim(), r.name, false),
        subtitle,
        section,
        muted: !h.inChange,
        run: () => (close(), goToHit(h)),
      });
      const out = r.definitions.map((h) =>
        hit(
          h,
          h.kind === "definition" ? `Definitions of ${r.name}` : `Declarations of ${r.name}`,
          `${h.what ?? h.kind} · ${h.path}:${h.line}${outside(h)}${h.approx ? " · recognised by its pattern" : ""}`,
        ),
      );
      // the usages for g r, and for g d when there is no definition to go to
      if (sp.want === "uses" || !r.definitions.length)
        for (const h of r.usages)
          out.push(hit(h, `${h.path}${outside(h)}`, `line ${h.line} · ${h.kind === "call" ? "called" : h.kind === "import" ? "imported" : "used"}`));
      return out;
    }
    if (palette.mode === "search") {
      const { query, regex } = parseSearch(q);
      return (found?.hits ?? []).map((h) => ({
        id: `hit:${h.path}:${h.line}`,
        title: h.text.trim() || "(blank line)",
        titleNode: marked(h.text.trim(), query, regex),
        subtitle: `line ${h.line}`,
        // grouped by file (the hits come file by file)
        section: h.inChange ? h.path : `${h.path} · not in this change`,
        muted: !h.inChange,
        // (one outside the change set opens its file to read, after the change set)
        run: () => {
          close();
          if (!h.inChange) openFile(h.path);
          gotoFile(h.path, h.line);
        },
      }));
    }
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
  }, [palette.open, palette.mode, palette.symbol, files, threads, templates, agents, revisions, rev, defaultAgent, q, target, found, tree, reviewId]);

  const ranked = useMemo(() => {
    if (palette.mode === "search") return items; // already the matches, in file order
    if (!q) return palette.mode === "symbol" ? items : items.slice(0, 400);
    const scored = items
      .map((it) => ({ it, s: Math.max(fuzzy(q, it.title), fuzzy(q, it.subtitle ?? "") - 4, fuzzy(q, it.section) - 6) }))
      .filter((x) => x.s >= 0)
      .sort((a, b) => b.s - a.s)
      .slice(0, 200)
      .map((x) => x.it);
    const sp = palette.mode === "symbol" ? palette.symbol : undefined;
    const typed = q.trim();
    if (sp && !sp.name && isName(typed) && !sp.names?.includes(typed))
      // a name typed that isn't on the line: last, so Enter still takes the line's name it matches
      scored.push({
        id: "name:?",
        title: typed,
        subtitle: "look this name up",
        section: sp.want === "def" ? "Go to the definition of" : "Find the usages of",
        run: () => void lookup(typed, sp.want, true),
      });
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
  }, [items, q, defaultAgent, palette.mode, palette.symbol, target, targetLabel]);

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
            : palette.mode === "search"
              ? "Search the code… (capitals make it case-sensitive; /…/ for a regular expression)"
              : palette.mode === "symbol"
                ? palette.symbol?.name
                  ? `Filter what was found for ${palette.symbol.name}…`
                  : "Pick a name, or type one…"
                : "Type a command, file, or thread…";
  const searchNote = !searching
    ? null
    : parseSearch(q).query.length < 2
      ? "Type at least two characters"
      : found?.error
        ? found.error
        : found && !found.hits.length
          ? "No matches"
          : found?.truncated
            ? `The first ${found.hits.length} matches: narrow the search to see the rest`
            : null;

  const sp = palette.mode === "symbol" ? palette.symbol : undefined;
  const sr = sp?.result;
  const symbolNote = !sp
    ? null
    : !sp.name
      ? sp.names?.length || q
        ? null
        : "No names on this line: type one"
      : !sr
        ? `Looking up ${sp.name}…`
        : [
            sp.want === "def" && !sr.definitions.length
              ? sr.usages.length
                ? `No definition of ${sr.name} found here (it may come from a library): where it is used`
                : `${sr.name} is not defined or used in this revision`
              : `${sr.definitions.length} definition${sr.definitions.length === 1 ? "" : "s"}${sp.want === "uses" ? ` · ${sr.usages.length} use${sr.usages.length === 1 ? "" : "s"}` : ""}`,
            sr.mentions ? `${sr.mentions} more in comments and strings` : "",
            sr.truncated ? "only the first 3000 lines it is on were looked at" : "",
          ]
            .filter(Boolean)
            .join(" · ");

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
          {searching
            ? searchNote && <div className={`pempty ${found?.error ? "err" : "muted"}`}>{searchNote}</div>
            : sp
              ? symbolNote && <div className="pempty muted">{symbolNote}</div>
              : ranked.length === 0 && <div className="pempty muted">No matches</div>}
          {ranked.map((it, i) => {
            const head = it.section !== lastSection ? ((lastSection = it.section), (<div className="psection">{it.section}</div>)) : null;
            return (
              <div key={it.id}>
                {head}
                <div className={`pitem ${i === sel ? "sel" : ""} ${it.muted ? "muted" : ""}`} onMouseMove={() => setSel(i)} onClick={() => void it.run()}>
                  <span className={`ptitle ${it.titleNode ? "code" : ""}`}>{it.titleNode ?? it.title}</span>
                  {it.subtitle && <span className="psub muted">{it.subtitle}</span>}
                  <span className="spacer" />
                  {it.keys && <Keys keys={it.keys} />}
                </div>
              </div>
            );
          })}
        </div>
        <div className="pfoot muted small">
          ↑↓ navigate · Enter run · Esc close · <kbd>{formatKey("Mod+k")}</kbd> commands · <kbd>T</kbd> files · <kbd>/</kbd> search · <kbd>E</kbd> explain ·{" "}
          <kbd>V</kbd> compare
        </div>
      </div>
    </div>
  );
}

function ranked_push(arr: Item[], it: Item) {
  arr.push(it);
}

/** A command's keys: up to two alternatives (`N` / `]`), a sequence key by key (`G` then `D`); never wrapped. */
function Keys({ keys }: { keys: string[] }) {
  return (
    <span className="keys">
      {keys.slice(0, 2).map((k, i) => (
        <span key={k} className="keyalt">
          {i > 0 && <span className="keysep">/</span>}
          {k.split(" ").map((chord, j) => (
            <span key={j} className="keyalt">
              {j > 0 && <span className="keysep">then</span>}
              <kbd>{formatKey(chord)}</kbd>
            </span>
          ))}
        </span>
      ))}
    </span>
  );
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
  const row = (c: (typeof commands)[number]) => (
    <div key={c.id} className="hrow">
      <span className="htitle">{c.title}</span>
      <Keys keys={c.keys!} />
    </div>
  );
  return (
    <div className="overlay help-overlay" onMouseDown={() => setState({ help: false })}>
      <div className="help" onMouseDown={(e) => e.stopPropagation()}>
        <h2>Keyboard shortcuts</h2>
        {/* sections flow down and across columns, like a newspaper: no column waits for the longest section */}
        <div className="help-grid">
          {[...sections].map(([name, [first, ...rest]]) => (
            <div key={name} className="hsection">
              {/* (a heading never ends a column on its own: it stays with its first row) */}
              <div className="hhead">
                <h3>{name}</h3>
                {row(first)}
              </div>
              {rest.map(row)}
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
