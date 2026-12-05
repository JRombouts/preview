// The virtualised change-set view. Only rows near the viewport exist in the DOM, file details are fetched
// as they approach the viewport, and syntax highlighting arrives asynchronously from a worker.

import { Fragment, memo, useEffect, useLayoutEffect, useMemo, useReducer, useRef, useState } from "react";
import { useVirtualizer } from "@tanstack/react-virtual";
import { Row, estimateRow, fileRows } from "../rows";
import { ensureDetails, getState, markFile, markSeen, setCompare, setState, useStore, explain, MarkTarget, provAt, openAttr, noteVisibleFiles } from "../store";
import { attrColor, attrShort, viaText } from "./Session";
import { getTokens, onHighlight, requestHighlight } from "../highlight";
import { nav, isLine, isMd, setCursor, gotoFile, toggleMarkdown, closeFile } from "../nav";
import { MdRowView } from "./MdView";
import { lookup, nameAt } from "../symbols";
import { isMarkdown } from "../mdblocks";
import { Composer, ThreadView } from "./Thread";
import { imageUrl } from "../api";
import type { FileDetail, FileEntry, LineMeta } from "../types";

const MAX_RENDER = 2000;

function renderCode(text: string, toks: number[] | undefined, ir: [number, number][] | undefined) {
  if (text.length > MAX_RENDER) text = text.slice(0, MAX_RENDER);
  if (!text) return null;
  // Merge token boundaries and intra-line change ranges into one segment list.
  const cuts = new Set<number>([0, text.length]);
  const tokCls: { s: number; e: number; c: number }[] = [];
  if (toks) {
    let p = 0;
    for (let i = 0; i < toks.length; i += 2) {
      const e = Math.min(text.length, p + toks[i]);
      tokCls.push({ s: p, e, c: toks[i + 1] });
      cuts.add(p);
      cuts.add(e);
      p = e;
    }
  }
  if (ir) for (const [a, b] of ir) (cuts.add(Math.min(a, text.length)), cuts.add(Math.min(b, text.length)));
  const sorted = [...cuts].sort((a, b) => a - b);
  const out: React.ReactNode[] = [];
  let ti = 0;
  for (let i = 0; i < sorted.length - 1; i++) {
    const s = sorted[i];
    const e = sorted[i + 1];
    if (e <= s) continue;
    while (ti < tokCls.length && tokCls[ti].e <= s) ti++;
    const c = ti < tokCls.length && tokCls[ti].s <= s ? `k${tokCls[ti].c}` : "";
    const hot = ir?.some(([a, b]) => s >= a && e <= b);
    out.push(
      <span key={s} className={hot ? `${c} ir` : c || undefined}>
        {text.slice(s, e)}
      </span>,
    );
  }
  return out;
}

/** Token runs ([length, class, …]) of a line with its first `skip` characters cut off. */
function dropTokens(toks: number[] | undefined, skip: number): number[] | undefined {
  if (!toks || !skip) return toks;
  const out: number[] = [];
  for (let i = 0; i < toks.length; i += 2) {
    let len = toks[i];
    const cut = Math.min(skip, len);
    len -= cut;
    skip -= cut;
    if (len > 0) out.push(len, toks[i + 1]);
  }
  return out;
}

/** The enclosing class / function / section of what follows a collapsed run, as highlighted code. */
function Scope({ scope, lines, toks }: { scope: number[]; lines: string[]; toks: number[][] | null | undefined }) {
  const shown = scope.slice(-3);
  return (
    <span className="scope" title={`Inside:\n${scope.map((l) => `${l}  ${lines[l - 1]?.trim() ?? ""}`).join("\n")}`}>
      {shown.length < scope.length && <span className="sep">… › </span>}
      {shown.map((l, i) => {
        const raw = lines[l - 1] ?? "";
        const lead = raw.length - raw.trimStart().length;
        return (
          <Fragment key={l}>
            {i > 0 && <span className="sep"> › </span>}
            {renderCode(raw.trim(), dropTokens(toks?.[l - 1], lead), undefined)}
          </Fragment>
        );
      })}
    </span>
  );
}

/** Before / after previews of an image in the change. */
function ImagePreview({ r, d }: { r: Extract<Row, { t: "image" }>; d: FileDetail }) {
  const reviewId = useStore((s) => s.reviewId)!;
  const same = !!r.old && !!r.new && r.old.sha === r.new.sha;
  const sides: { side: { sha: string; ext: string }; label: string; kind: string }[] = [];
  if (r.old && !same) sides.push({ side: r.old, label: `${d.oldLabel}${!r.new ? (d.newBlob ? " (no longer an image)" : " (deleted)") : ""}`, kind: "del" });
  if (r.new)
    sides.push({ side: r.new, label: `${d.newLabel}${same ? " (unchanged)" : !r.old ? (d.oldBlob ? "" : " (added)") : ""}`, kind: same ? "ctx" : "add" });
  return (
    <div className="img-preview">
      {sides.map((x) => (
        <ImagePane key={x.kind} src={imageUrl(reviewId, x.side.sha, x.side.ext)} label={x.label} kind={x.kind} />
      ))}
    </div>
  );
}

function ImagePane({ src, label, kind }: { src: string; label: string; kind: string }) {
  const [size, setSize] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);
  return (
    <figure className={`img-pane ${kind}`}>
      <a className="img-box" href={src} target="_blank" rel="noopener noreferrer" title="Open at full size">
        {failed ? (
          <span className="muted small">No preview</span>
        ) : (
          <img
            src={src}
            alt={label}
            onLoad={(e) => setSize(`${e.currentTarget.naturalWidth} × ${e.currentTarget.naturalHeight}`)}
            onError={() => setFailed(true)}
          />
        )}
      </a>
      <figcaption>
        {label}
        {size && <span className="muted"> · {size}</span>}
      </figcaption>
    </figure>
  );
}

const StateBar = ({ m, kind }: { m?: LineMeta; kind: string }) => {
  if (kind === "ctx" || !m) return <span className="st" />;
  const s = m.s === "r" ? "r" : m.s === "n" ? "n" : m.seen ? "seen" : "u";
  const title = s === "r" ? "Reviewed" : s === "n" ? "New since your review" : s === "seen" ? "Seen (scrolled past) — not marked reviewed" : "Not reviewed yet";
  return <span className={`st st-${s}`} title={title} />;
};

interface LineProps {
  row: Extract<Row, { t: "line" }>;
  d: FileDetail;
  text: string;
  toks: number[] | undefined;
  cursor: boolean;
  selected: boolean;
}

const LineRow = memo(function LineRow({ row, d, text, toks, cursor, selected }: LineProps) {
  const m = row.kind === "add" ? d.add[row.n] : row.kind === "del" ? d.del[row.o] : undefined;
  // Provenance: which session turn / agent job / revision / commit introduced this line.
  const ranges = useStore((s) => (s.showProv && row.kind === "add" ? s.prov.get(row.path) : undefined));
  const focus = useStore((s) => s.turnFocus);
  const pv = row.kind === "add" ? provAt(ranges, row.n) : undefined;
  const attr = useStore((s) => (pv ? s.provAttrs[pv[0]] : undefined));
  const chips = useStore((s) => s.provChips);
  const chip = chips !== "off" && pv && attr && provAt(ranges, row.n - 1)?.[0] !== pv[0];
  const dim = !!focus && row.kind !== "ctx" && pv?.[0] !== focus;
  const cls = [
    "line",
    row.kind,
    m?.s === "r" ? "is-r" : m?.s === "n" ? "is-n" : "",
    m?.ws ? "is-ws" : "",
    m?.mv ? "is-mv" : "",
    cursor ? "cursor" : "",
    selected ? "sel" : "",
    dim ? "pdim" : "",
  ]
    .filter(Boolean)
    .join(" ");
  return (
    <div className={cls}>
      <StateBar m={m} kind={row.kind} />
      <span className="ln lo">{row.kind !== "add" ? row.o : ""}</span>
      <span className="ln">{row.kind !== "del" ? row.n : ""}</span>
      <span className={`pv ${pv ? "on v-" + pv[1] : ""}`} style={pv ? ({ "--pc": attrColor(pv[0]) } as React.CSSProperties) : undefined} />
      <button
        className="add-comment"
        title="Comment (c)"
        onClick={(e) => {
          e.stopPropagation();
          setState({
            composer: {
              path: row.path,
              side: row.kind === "del" ? "base" : "head",
              lineStart: row.kind === "del" ? row.o : row.n,
              lineEnd: row.kind === "del" ? row.o : row.n,
            },
          });
        }}
      >
        +
      </button>
      <span className="sign">{row.kind === "add" ? "+" : row.kind === "del" ? "−" : " "}</span>
      <span className="code">
        {renderCode(text, toks, m?.ir)}
        {"​"}
      </span>
      {m?.mv && (
        <span
          className="badge mv"
          title={`Moved ${row.kind === "add" ? "from" : "to"} ${m.mv[0]}:${m.mv[1]}${m.mv[2] ? " (re-indented)" : ""}`}
          onClick={(e) => {
            e.stopPropagation();
            gotoFile(m.mv![0], m.mv![1], row.kind === "add" ? "base" : "head");
          }}
        >
          {row.kind === "add" ? "↤" : "↦"} moved{m.mv[2] ? " ⇥" : ""}
        </span>
      )}
      {m?.ws && (
        <span className="badge ws" title="Whitespace-only change">
          ␣
        </span>
      )}
      {chip && (
        <span
          className={`badge prov ${chips}`}
          style={{ "--pc": attrColor(pv![0]) } as React.CSSProperties}
          title={`${attr!.kind === "turn" ? `${attr!.session} · T${attr!.turn}: ` : ""}${attr!.label}${attr!.summary && !attr!.label.includes(attr!.summary) ? `\n→ ${attr!.summary}` : ""}\n(${viaText(pv![1])}; click for details, or press s)`}
          onClick={(e) => {
            e.stopPropagation();
            openAttr(pv![0]);
          }}
        >
          <span className="k">{attrShort(attr!, true)}</span>
          {chips === "full" && <span className="l">{attrShort(attr!).slice(attrShort(attr!, true).length)}</span>}
        </span>
      )}
    </div>
  );
});

function Progress({ f }: { f: FileEntry }) {
  const pct = f.total ? Math.round((100 * f.reviewed) / f.total) : 100;
  return (
    <span className="fprog" title={`${f.reviewed}/${f.total} changed lines reviewed${f.fresh ? `, ${f.fresh} new since your review` : ""}`}>
      <span className="bar">
        <span className="fill" style={{ width: `${pct}%` }} />
      </span>
      {f.fresh > 0 && <span className="badge new">{f.fresh} new</span>}
    </span>
  );
}

const FileHeader = memo(function FileHeader({
  f,
  d,
  collapsed,
  cursor,
  sticky,
}: {
  f: FileEntry;
  d?: FileDetail;
  collapsed: boolean;
  cursor: boolean;
  sticky?: boolean;
}) {
  const compare = useStore((s) => s.compare);
  const agent = useStore((s) => s.defaultAgent);
  const rev = useStore((s) => s.rev);
  const explore = useStore((s) => s.review?.kind === "explore");
  const lines = useStore((s) => (f.opened && d?.newBlob ? s.blobs.get(d.newBlob)?.length : undefined));
  const done = f.total > 0 && f.reviewed === f.total;
  const toggleCollapse = () => {
    const s = getState();
    const c = new Set(s.collapsed);
    if (c.has(f.path)) c.delete(f.path);
    else c.add(f.path);
    setState({ collapsed: c });
  };
  return (
    <div className={`file-head ${cursor ? "cursor" : ""} ${done ? "done" : ""} ${sticky ? "sticky" : ""}`} onClick={toggleCollapse}>
      <span className="chev">{collapsed ? "▸" : "▾"}</span>
      {f.opened ? (
        <span className="tag" title="Not part of the change set: opened to read">
          not in this change
        </span>
      ) : (
        <span className={`status s-${f.status}`}>{f.status}</span>
      )}
      <span className="fpath" title={f.path}>
        {f.status === "R" && f.oldPath !== f.path ? (
          <>
            <span className="muted">{f.oldPath} → </span>
            {f.path}
          </>
        ) : (
          f.path
        )}
      </span>
      {f.opened ? (
        <span className="counts muted">{lines !== undefined ? `${lines} lines` : ""}</span>
      ) : explore && compare === null ? (
        <span className="counts muted">{f.submodule ? "submodule" : f.binary ? "" : `${f.added} lines`}</span>
      ) : (
        <span className="counts">
          <span className="plus">+{compare !== null ? (f.interAdded ?? 0) : f.added}</span>{" "}
          <span className="minus">−{compare !== null ? (f.interDeleted ?? 0) : f.deleted}</span>
        </span>
      )}
      {f.generated && <span className="tag">generated</span>}
      {f.wsOnly > 0 && (
        <span className="tag" title="lines that only changed whitespace">
          {f.wsOnly} ws
        </span>
      )}
      {f.moved > 0 && (
        <span className="tag mv" title="lines moved from/to elsewhere">
          {f.moved} moved
        </span>
      )}
      {f.openThreads > 0 && <span className="tag">💬 {f.openThreads}</span>}
      <span className="spacer" />
      {d?.baseline && d.baseline < rev && compare === null && (
        <button
          className="mini"
          title="Interdiff: what changed in this change set since you reviewed this file"
          onClick={(e) => {
            e.stopPropagation();
            void setCompare(d.baseline);
          }}
        >
          Δ since r{d.baseline}
        </button>
      )}
      {isMarkdown(f.path) && !f.binary && <MdToggle />}
      <button
        className="mini"
        title={explore ? "Ask the default agent to explain this file (e)" : "Ask the default agent to explain this file's changes (e)"}
        onClick={(e) => {
          e.stopPropagation();
          void explain("explain", agent, { path: f.path, side: null, lineStart: null, lineEnd: null });
        }}
      >
        Explain
      </button>
      {compare === null && !f.opened && <Progress f={f} />}
      {f.opened && (
        <button
          className="mini"
          title="Close this file (it is not part of the change set)"
          onClick={(e) => {
            e.stopPropagation();
            closeFile(f.path);
          }}
        >
          Close
        </button>
      )}
      {compare === null && !f.opened && (
        <button
          className={`mini check ${done ? "on" : ""}`}
          title={explore ? "Mark the whole file read (Shift+R)" : "Mark whole file reviewed (Shift+R)"}
          onClick={(e) => {
            e.stopPropagation();
            void markFile(f.path);
          }}
        >
          {done ? (explore ? "✓ Read" : "✓ Reviewed") : explore ? "Mark read" : "Mark reviewed"}
        </button>
      )}
    </div>
  );
});

/** Rendered / source view of Markdown files (all of them; remembered). */
function MdToggle() {
  const on = useStore((s) => s.mdRendered);
  return (
    <span className="seg" onClick={(e) => e.stopPropagation()} title="Show Markdown files rendered, with their changes marked, or as source (d)">
      <button className={`mini ${on ? "" : "on"}`} onClick={() => on && toggleMarkdown()}>
        Source
      </button>
      <button className={`mini ${on ? "on" : ""}`} onClick={() => !on && toggleMarkdown()}>
        Rendered
      </button>
    </span>
  );
}

/** A file opened outside the change set, as an entry of the list (one object per path, so its rows stay cached). */
const openedEntries = new Map<string, FileEntry>();
function openedEntry(path: string): FileEntry {
  let f = openedEntries.get(path);
  if (!f)
    openedEntries.set(
      path,
      (f = {
        path,
        oldPath: path,
        status: "",
        similarity: null,
        binary: false,
        generated: false,
        large: false,
        added: 0,
        deleted: 0,
        wsOnly: 0,
        moved: 0,
        total: 0,
        reviewed: 0,
        fresh: 0,
        seen: 0,
        baseline: null,
        threads: 0,
        openThreads: 0,
        opened: true,
      }),
    );
  return f;
}

export function DiffView() {
  const changed = useStore((s) => s.files);
  const opened = useStore((s) => s.opened);
  // the change set, then the files opened to read (unless a later revision brought one into the change set)
  const files = useMemo(() => {
    if (!opened.length) return changed;
    const inChange = new Set(changed.map((f) => f.path));
    return [...changed, ...opened.filter((p) => !inChange.has(p)).map(openedEntry)];
  }, [changed, opened]);
  const details = useStore((s) => s.details);
  const blobs = useStore((s) => s.blobs);
  const threads = useStore((s) => s.threads);
  const composer = useStore((s) => s.composer);
  const collapsed = useStore((s) => s.collapsed);
  const fullContext = useStore((s) => s.fullContext);
  const expandedGaps = useStore((s) => s.expandedGaps);
  const expandedForced = useStore((s) => s.expandedForced);
  const hideReviewed = useStore((s) => s.hideReviewed);
  const cursor = useStore((s) => s.cursor);
  const anchor = useStore((s) => s.anchor);
  const wrap = useStore((s) => s.wrap);
  const compare = useStore((s) => s.compare);
  const filesLoading = useStore((s) => s.filesLoading);
  const mdRendered = useStore((s) => s.mdRendered);
  const explore = useStore((s) => s.review?.kind === "explore");
  const [hv, bump] = useReducer((x: number) => x + 1, 0);
  useEffect(() => onHighlight(bump), []);

  const flat = useMemo(() => {
    const rows: Row[] = [];
    const blockStarts: number[] = [];
    const fileStarts: number[] = [];
    for (const f of files) {
      const d = details.get(f.path);
      const fr = fileRows(f, d, d?.oldBlob ? blobs.get(d.oldBlob) : undefined, d?.newBlob ? blobs.get(d.newBlob) : undefined, {
        context: 3,
        fullContext: fullContext.has(f.path),
        expandedGaps,
        hideReviewed,
        collapsed: collapsed.has(f.path),
        forced: expandedForced.has(f.path),
        threads,
        composer,
        md: mdRendered,
        explore,
      });
      fileStarts.push(rows.length);
      for (const b of fr.blocks) blockStarts.push(rows.length + b);
      for (const r of fr.rows) rows.push(r);
    }
    // change-set level threads go at the end of the overview panel, not here
    const index = new Map<string, number>();
    rows.forEach((r, i) => index.set(r.key, i));
    return { rows, blockStarts, fileStarts, index };
  }, [files, details, blobs, threads, composer, collapsed, fullContext, expandedGaps, expandedForced, hideReviewed, mdRendered, explore]);

  const fileByPath = useMemo(() => new Map(files.map((f) => [f.path, f])), [files]);
  const scrollRef = useRef<HTMLDivElement>(null);
  const virt = useVirtualizer({
    count: flat.rows.length,
    getScrollElement: () => scrollRef.current,
    estimateSize: (i) => estimateRow(flat.rows[i]),
    getItemKey: (i) => flat.rows[i].key,
    overscan: 30,
  });

  nav.rows = flat.rows;
  nav.index = flat.index;
  nav.blockStarts = flat.blockStarts;
  nav.fileStarts = flat.fileStarts;
  nav.scrollToIndex = (i, align = "auto") => {
    const key = flat.rows[i]?.key;
    nav.pin = key ? { key, align, until: Date.now() + 8000 } : null;
    virt.scrollToIndex(i, { align: align === "auto" ? "auto" : align });
  };
  // after a jump, keep the row in view while the rows around it load and change height
  const total = virt.getTotalSize();
  useLayoutEffect(() => {
    const pin = nav.pin;
    if (!pin) return;
    if (Date.now() > pin.until) return void (nav.pin = null);
    const i = flat.index.get(pin.key);
    if (i !== undefined) virt.scrollToIndex(i, { align: pin.align });
  }, [flat, total, virt]);
  useEffect(() => {
    // The reader scrolls, clicks or presses a key: the jump is over (a key that jumps again pins its own target
    // after this). On the document, in the capture phase: when this runs, the diff itself may not be there yet (it
    // shows an empty state while the files load), and listeners on it would then never be attached.
    const mine = () => (nav.pin = null);
    const events = ["wheel", "touchstart", "mousedown", "keydown"] as const;
    for (const t of events) document.addEventListener(t, mine, { passive: true, capture: true });
    return () => {
      for (const t of events) document.removeEventListener(t, mine, { capture: true });
    };
  }, []);
  const items = virt.getVirtualItems();
  nav.visibleRange = () => {
    const el = scrollRef.current;
    if (!el || !items.length) return [0, 0];
    const top = el.scrollTop;
    const bottom = top + el.clientHeight;
    const vis = items.filter((it) => it.end > top && it.start < bottom);
    return vis.length ? [vis[0].index, vis[vis.length - 1].index] : [items[0].index, items[0].index];
  };

  // Lazy-load details for what's on (or about to be on) screen; highlight visible blobs.
  const first = items[0]?.index ?? 0;
  const last = items[items.length - 1]?.index ?? 0;
  useEffect(() => {
    const want = new Set<string>();
    const hl = new Set<string>();
    for (let i = first; i <= last; i++) {
      const r = flat.rows[i];
      if (!r) continue;
      if (r.t === "placeholder") want.add(r.path);
      if (r.t === "line" && r.path) hl.add(r.path);
    }
    // prefetch the next few files below the viewport
    const lastPath = flat.rows[last]?.path;
    const fi = files.findIndex((f) => f.path === lastPath);
    for (let k = fi + 1; k < Math.min(files.length, fi + 6); k++) want.add(files[k].path);
    if (want.size) ensureDetails([...want]);
    noteVisibleFiles([...hl]);
    const s = getState();
    for (const p of hl) {
      const d = s.details.get(p);
      if (!d) continue;
      if (d.newBlob && s.blobs.get(d.newBlob)) requestHighlight(d.newBlob, p, s.blobs.get(d.newBlob)!);
      if (d.oldBlob && s.blobs.get(d.oldBlob)) requestHighlight(d.oldBlob, d.oldPath || p, s.blobs.get(d.oldBlob)!);
    }
  }, [first, last, flat, files]);

  // "Seen" tracking: changed lines that stayed on screen for a while are recorded as seen (weaker than reviewed).
  useEffect(() => {
    if (compare !== null) return;
    const t = setTimeout(() => {
      if (document.visibilityState !== "visible") return;
      const [a, b] = nav.visibleRange();
      const s = getState();
      const targets = new Map<string, MarkTarget>();
      for (let i = a; i <= b; i++) {
        const r = nav.rows[i];
        if (isMd(r) && r.block >= 0) {
          const d = s.details.get(r.path);
          const head = r.md.add.filter((n) => d?.add[n] && d.add[n].s !== "r" && !d.add[n].seen);
          const base = r.md.del.filter((o) => d?.del[o] && d.del[o].s !== "r" && !d.del[o].seen);
          if (!head.length && !base.length) continue;
          let t = targets.get(r.path);
          if (!t) targets.set(r.path, (t = { path: r.path, head: [], base: [] }));
          t.head.push(...head);
          t.base.push(...base);
          continue;
        }
        if (!isLine(r) || r.kind === "ctx") continue;
        const d = s.details.get(r.path);
        const m = r.kind === "add" ? d?.add[r.n] : d?.del[r.o];
        if (!m || m.s === "r" || m.seen) continue;
        let t = targets.get(r.path);
        if (!t) targets.set(r.path, (t = { path: r.path, head: [], base: [] }));
        if (r.kind === "add") t.head.push(r.n);
        else t.base.push(r.o);
      }
      if (targets.size) void markSeen([...targets.values()]);
    }, 2500);
    return () => clearTimeout(t);
  }, [first, last, compare]);

  // Scroll requests from elsewhere (e.g. links in agent answers).
  const scrollTo = useStore((s) => s.scrollTo);
  useEffect(() => {
    if (!scrollTo) return;
    const i = flat.index.get(scrollTo.key);
    if (i !== undefined) nav.scrollToIndex(i, scrollTo.align ?? "center");
    // once per request: rows changing afterwards must not scroll again
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [scrollTo]);

  const sel = useMemo(() => {
    if (!cursor) return null;
    const c = flat.index.get(cursor);
    if (c === undefined) return null;
    const a = anchor ? (flat.index.get(anchor) ?? c) : c;
    return [Math.min(a, c), Math.max(a, c)] as const;
  }, [cursor, anchor, flat]);

  // Sticky header: the file that owns the first visible row.
  const el = scrollRef.current;
  const topIdx = el ? (items.find((it) => it.end > el.scrollTop + 1)?.index ?? first) : first;
  const topRow = flat.rows[topIdx];
  const stickyPath = topRow && topRow.t !== "file" ? topRow.path : null;
  const stickyFile = stickyPath ? fileByPath.get(stickyPath) : undefined;

  const onRowClick = (i: number, e: React.MouseEvent) => {
    const r = flat.rows[i];
    if (!r) return;
    if ((e.target as HTMLElement).closest("button, a, textarea, input, .thread, .composer")) return;
    if (r.t === "gap") {
      setState({ expandedGaps: new Set(getState().expandedGaps).add(r.gapId) });
      return;
    }
    if (r.t === "note" && r.action === "expand") {
      setState({ expandedForced: new Set(getState().expandedForced).add(r.path) });
      return;
    }
    if (r.t === "reviewedBlock") {
      setState({ hideReviewed: false });
      return;
    }
    // Ctrl/⌘-click on a name: its definition
    const name = r.t === "line" && (e.metaKey || e.ctrlKey) ? nameAt(e.clientX, e.clientY, r.path) : null;
    if (name) {
      e.preventDefault();
      setCursor(i, { scroll: false });
      void lookup(name, "def", true);
      return;
    }
    if (r.t === "line" || r.t === "ghost") setCursor(i, { extend: e.shiftKey, scroll: false });
  };

  const dropped = useStore((s) => s.dropped);
  if (!files.length && !(compare !== null && dropped.length)) {
    return (
      <div className="diff empty-state">
        {filesLoading ? (
          <div className="spinner big" />
        ) : compare !== null ? (
          <p>No differences between these revisions.</p>
        ) : (
          <p>No changes between base and head.</p>
        )}
      </div>
    );
  }

  return (
    <div className={`diff ${wrap ? "wrap" : "nowrap"}`} ref={scrollRef} tabIndex={-1} data-hv={hv}>
      {stickyFile && (
        <div className="sticky-wrap">
          <FileHeader f={stickyFile} d={details.get(stickyFile.path)} collapsed={false} cursor={false} sticky />
        </div>
      )}
      {compare !== null && dropped.length > 0 && (
        <div className="dropped">
          <b>No longer part of the change</b> (reverted to base since r{compare}):{" "}
          {dropped.map((d) => (
            <code key={d.path}>{d.path}</code>
          ))}
        </div>
      )}
      <div style={{ height: virt.getTotalSize(), position: "relative" }}>
        {items.map((it) => {
          const r = flat.rows[it.index];
          const isCursor = r.key === cursor;
          const inSel = !!sel && it.index >= sel[0] && it.index <= sel[1] && (anchor !== null || (isLine(r) && false));
          let content: React.ReactNode = null;
          switch (r.t) {
            case "file": {
              const f = fileByPath.get(r.path)!;
              content = <FileHeader f={f} d={details.get(r.path)} collapsed={collapsed.has(r.path)} cursor={isCursor} />;
              break;
            }
            case "placeholder":
              content = (
                <div className="placeholder" style={{ height: r.est }}>
                  <div className="shimmer" />
                </div>
              );
              break;
            case "image":
              content = details.get(r.path) ? <ImagePreview r={r} d={details.get(r.path)!} /> : null;
              break;
            case "note":
              content = (
                <div className={`note ${isCursor ? "cursor" : ""} ${r.action ? "clickable" : ""}`}>
                  {r.text}
                  {r.action === "expand" && <span className="muted"> — click or Enter to show</span>}
                </div>
              );
              break;
            case "gap": {
              const blob = r.scope ? details.get(r.path)?.newBlob : null;
              const lines = blob ? blobs.get(blob) : undefined;
              content = (
                <div className={`gap ${isCursor ? "cursor" : ""}`}>
                  <span className="gap-n">
                    ⋯ {r.count} unchanged line{r.count === 1 ? "" : "s"} (lines {r.from}–{r.to})
                  </span>
                  {r.scope && lines && <Scope scope={r.scope} lines={lines} toks={getTokens(blob)} />}
                </div>
              );
              break;
            }
            case "reviewedBlock":
              content = (
                <div className={`gap reviewed ${isCursor ? "cursor" : ""}`}>
                  ✓ {r.count} reviewed line{r.count === 1 ? "" : "s"} hidden
                </div>
              );
              break;
            case "ghost":
              content = (
                <div
                  className={`line ghost ${isCursor ? "cursor" : ""}`}
                  title={`You reviewed this line at r${r.fromRev}; it has since been removed or rewritten`}
                >
                  <span className="st st-ghost" />
                  <span className="ln">{r.first ? `r${r.fromRev}` : ""}</span>
                  <span className="ln" />
                  <span className="add-comment" />
                  <span className="sign">×</span>
                  <span className="code">{r.text || "​"}</span>
                  {r.first && <span className="badge ghost">removed since your review</span>}
                </div>
              );
              break;
            case "line": {
              const d = details.get(r.path)!;
              const blob = r.kind === "del" ? d.oldBlob : d.newBlob;
              const lines = blob ? blobs.get(blob) : undefined;
              const ln = r.kind === "del" ? r.o : r.n;
              const tk = getTokens(blob)?.[ln - 1];
              content = (
                <LineRow
                  row={r}
                  d={d}
                  text={lines?.[ln - 1] ?? ""}
                  toks={tk ?? undefined}
                  cursor={isCursor}
                  selected={!!sel && anchor !== null && it.index >= sel[0] && it.index <= sel[1]}
                />
              );
              break;
            }
            case "md":
              content = details.get(r.path) ? (
                <MdRowView r={r} d={details.get(r.path)!} cursor={isCursor} selected={!!sel && anchor !== null && it.index >= sel[0] && it.index <= sel[1]} />
              ) : null;
              break;
            case "thread": {
              const t = threads.find((x) => x.id === r.threadId);
              content = t ? (
                <div className={`thread-row ${isCursor ? "cursor" : ""}`}>
                  <ThreadView thread={t} where="diff" />
                </div>
              ) : null;
              break;
            }
            case "composer":
              content = composer ? (
                <div className="thread-row">
                  <Composer target={composer} initial={composer.initial} />
                </div>
              ) : null;
              break;
            case "end":
              content = <div className="file-end" />;
              break;
          }
          void inSel;
          return (
            <div
              key={it.key}
              data-index={it.index}
              ref={virt.measureElement}
              className="vrow"
              style={{ position: "absolute", top: 0, left: 0, width: "100%", transform: `translateY(${it.start}px)` }}
              onMouseDown={(e) => {
                if (e.shiftKey) e.preventDefault();
              }}
              onClick={(e) => onRowClick(it.index, e)}
            >
              {content}
            </div>
          );
        })}
      </div>
      <SelectionBar />
    </div>
  );
}

/** Floating actions for a multi-line selection. */
function SelectionBar() {
  const anchor = useStore((s) => s.anchor);
  const agent = useStore((s) => s.defaultAgent);
  if (!anchor) return null;
  return (
    <div className="selbar" onClick={(e) => e.stopPropagation()}>
      <span className="muted small">Selection:</span>
      <button className="mini" onClick={() => void import("../commands").then((m) => m.markAndAdvance())}>
        ✓ Reviewed <kbd>r</kbd>
      </button>
      <button className="mini" onClick={() => void import("../commands").then((m) => m.openComposer(false))}>
        Comment <kbd>c</kbd>
      </button>
      <button className="mini" onClick={() => void import("../commands").then((m) => m.openComposer(true))}>
        Ask @{agent} <kbd>a</kbd>
      </button>
      <button className="mini" onClick={() => setState({ palette: { open: true, mode: "explain", query: "" } })}>
        Explain… <kbd>e</kbd>
      </button>
      <button className="mini ghost" onClick={() => setState({ anchor: null })}>
        ✕
      </button>
    </div>
  );
}
