// "Where it lands": a small treemap of the whole repository (area = file size) with the changed files lit up
// by how much changed in them, or by how much is left to review. Click a file to open it, a directory to zoom.

import { memo, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { api } from "../api";
import { savePref, loadPref, useStore } from "../store";
import { gotoFile } from "../nav";
import type { FileEntry, RepoMapInfo } from "../types";

type Mode = "changes" | "todo";

interface MNode {
  kind: "dir" | "file" | "other";
  name: string;
  /** dir path, file path; for "other" the directory it sits in */
  path: string;
  weight: number;
  heat: number;
  added: number;
  deleted: number;
  /** changed files under it */
  changed: number;
  /** files in the repository under it */
  count: number;
  /** a compacted chain a/b/c starts at a */
  from: string;
  bytes?: number;
  file?: FileEntry;
  children: MNode[];
}

function blank(kind: MNode["kind"], name: string, path: string): MNode {
  return { kind, name, path, from: path, weight: 0, heat: 0, added: 0, deleted: 0, changed: 0, count: 0, children: [] };
}

function build(info: RepoMapInfo, files: FileEntry[], mode: Mode, inter: boolean): { root: MNode; max: number } {
  const root = blank("dir", "", "");
  const dirs = new Map<string, MNode>([["", root]]);
  const dirOf = (p: string): MNode => {
    let d = dirs.get(p);
    if (!d) {
      const slash = p.lastIndexOf("/");
      d = blank("dir", p.slice(slash + 1), p);
      dirOf(slash < 0 ? "" : p.slice(0, slash)).children.push(d);
      dirs.set(p, d);
    }
    return d;
  };
  let total = 0;
  for (const [d, w, c] of info.dirs) {
    if (!c) continue;
    const o = blank("other", `${c} unchanged file${c === 1 ? "" : "s"}`, d);
    o.weight = Math.max(w, 1);
    o.count = c;
    total += o.weight;
    dirOf(d).children.push(o);
  }
  // the server weighs files (capped, binary assets count little); unknown: estimate from the line count
  const sizeOf = (f: FileEntry) => info.sizes[f.path]?.[1] ?? Math.max(1, Math.min((f.added + f.deleted) * 40, 256 * 1024));
  for (const f of files) total += sizeOf(f);
  // a one-line change in a small file must still be visible: floor the area of changed files
  const floor = files.length ? Math.min(total * 0.003, (total * 0.3) / files.length) : 0;
  let max = 0;
  for (const f of files) {
    const slash = f.path.lastIndexOf("/");
    const n = blank("file", f.path.slice(slash + 1), f.path);
    n.file = f;
    n.bytes = info.sizes[f.path]?.[0];
    n.weight = Math.max(sizeOf(f), floor);
    n.added = inter ? (f.interAdded ?? 0) : f.added;
    n.deleted = inter ? (f.interDeleted ?? 0) : f.deleted;
    n.heat = mode === "changes" ? n.added + n.deleted : f.generated ? 0 : Math.max(0, f.total - f.reviewed);
    n.changed = 1;
    n.count = 1;
    if (!f.generated) max = Math.max(max, n.heat); // a lockfile must not wash out the scale
    dirOf(slash < 0 ? "" : f.path.slice(0, slash)).children.push(n);
  }
  const agg = (n: MNode) => {
    if (n.kind !== "dir") return;
    for (const c of n.children) {
      agg(c);
      n.weight += c.weight;
      n.heat += c.heat;
      n.added += c.added;
      n.deleted += c.deleted;
      n.changed += c.changed;
      n.count += c.count;
    }
    n.children.sort((a, b) => b.weight - a.weight);
    // compact single-directory chains: a/b/c
    while (n !== root && n.children.length === 1 && n.children[0].kind === "dir") {
      const c = n.children[0];
      n.name += "/" + c.name;
      n.path = c.path;
      n.children = c.children;
    }
  };
  agg(root);
  return { root, max };
}

interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
}

/** Squarified treemap (Bruls, Huizing, van Wijk). `items` sorted by weight, descending. */
function squarify<T extends { weight: number }>(items: T[], r: Rect): (Rect & { n: T })[] {
  const out: (Rect & { n: T })[] = [];
  const sum = items.reduce((a, b) => a + b.weight, 0);
  if (sum <= 0 || r.w <= 0 || r.h <= 0) return out;
  const scale = (r.w * r.h) / sum;
  let { x, y, w, h } = r;
  let i = 0;
  const worst = (s: number, hi: number, lo: number, side: number) => Math.max((side * side * hi) / (s * s), (s * s) / (side * side * lo));
  while (i < items.length) {
    const side = Math.min(w, h);
    let j = i + 1;
    let s = items[i].weight * scale;
    while (j < items.length) {
      const a = items[j].weight * scale;
      if (worst(s + a, items[i].weight * scale, a, side) > worst(s, items[i].weight * scale, items[j - 1].weight * scale, side)) break;
      s += a;
      j++;
    }
    if (w >= h) {
      const cw = s / h;
      let yy = y;
      for (let k = i; k < j; k++) {
        const ih = (items[k].weight * scale) / cw;
        out.push({ x, y: yy, w: cw, h: ih, n: items[k] });
        yy += ih;
      }
      x += cw;
      w -= cw;
    } else {
      const rh = s / w;
      let xx = x;
      for (let k = i; k < j; k++) {
        const iw = (items[k].weight * scale) / rh;
        out.push({ x: xx, y, w: iw, h: rh, n: items[k] });
        xx += iw;
      }
      y += rh;
      h -= rh;
    }
    i = j;
  }
  return out;
}

interface Cell extends Rect {
  n: MNode;
  /** a directory drawn as a frame around its children (else a filled block) */
  frame: boolean;
  label: boolean;
}

function layout(root: MNode, W: number, H: number): Cell[] {
  const out: Cell[] = [];
  const place = (n: MNode, r: Rect, depth: number) => {
    for (const c of squarify(
      n.children.filter((k) => k.weight > 0),
      r,
    )) {
      if (c.w < 0.6 || c.h < 0.6) continue;
      const open = c.n.kind === "dir" && c.w >= 16 && c.h >= 16 && depth < 8;
      if (!open) {
        out.push({ ...c, frame: false, label: false });
        continue;
      }
      const head = c.w >= 44 && c.h >= 36 ? 13 : 1;
      out.push({ ...c, frame: true, label: head > 1 });
      place(c.n, { x: c.x + 1, y: c.y + head, w: c.w - 2, h: c.h - head - 1 }, depth + 1);
    }
  };
  place(root, { x: 0, y: 0, w: W, h: H }, 0);
  return out;
}

/** The directory shown when zoomed to `path` (a compacted chain a/b/c is found by any of its prefixes). */
function find(n: MNode, path: string): MNode | null {
  for (const c of n.children) {
    if (c.kind !== "dir") continue;
    if (path === c.path || ((path.startsWith(c.from + "/") || path === c.from) && c.path.startsWith(path))) return c;
    if (path.startsWith(c.path + "/")) return find(c, path);
  }
  return null;
}

function heatFill(heat: number, max: number): string {
  if (heat <= 0) return "var(--map-cold)";
  const t = max > 0 ? Math.min(1, Math.log1p(heat) / Math.log1p(max)) : 1;
  return `color-mix(in oklab, var(--heat-hi) ${Math.round(12 + 88 * t)}%, var(--heat-lo))`;
}

const kb = (n: number) => (n < 1024 ? `${n} B` : n < 1024 * 1024 ? `${Math.round(n / 1024)} KB` : `${(n / 1024 / 1024).toFixed(1)} MB`);
const fmt = (n: number) => n.toLocaleString("en-US");

export function RepoMap() {
  const explore = useStore((s) => s.review?.kind === "explore");
  const reviewId = useStore((s) => s.reviewId);
  const rev = useStore((s) => s.rev);
  const compare = useStore((s) => s.compare);
  const files = useStore((s) => s.files);
  // the current file only (not the cursor line: moving through a file must not re-render the map)
  const curPath = useStore((s) => (s.cursor ? s.cursor.slice(0, s.cursor.indexOf("|") >>> 0) : null));
  const [info, setInfo] = useState<RepoMapInfo | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [mode, setMode] = useState<Mode>(() => loadPref<Mode>("mapMode", "changes"));
  const [zoom, setZoom] = useState("");
  const [hover, setHover] = useState<{ i: number; x: number; y: number } | null>(null);
  const box = useRef<HTMLDivElement>(null);
  const [W, setW] = useState(0);

  const paths = useMemo(() => files.map((f) => f.path), [files]);
  const pathsKey = useMemo(() => paths.join("\n"), [paths]);
  useEffect(() => {
    if (!reviewId || !rev) return;
    let live = true;
    api
      .repoMap(reviewId, { rev, paths })
      .then((i) => live && (setInfo(i), setErr(null)))
      .catch((e) => live && setErr(String(e.message ?? e)));
    return () => {
      live = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [reviewId, rev, pathsKey]);
  useEffect(() => setZoom(""), [reviewId]);

  // the box appears once the map is loaded: measure it from then on
  const loaded = info !== null;
  useLayoutEffect(() => {
    const el = box.current;
    if (!el) return;
    const ro = new ResizeObserver(() => setW(Math.floor(el.clientWidth)));
    ro.observe(el);
    setW(Math.floor(el.clientWidth));
    return () => ro.disconnect();
  }, [loaded]);

  // marking lines replaces `files`: rebuild the map only when what it shows changed
  const filesRef = useRef(files);
  filesRef.current = files;
  const shapeKey = useMemo(
    () =>
      files
        .map(
          (f) =>
            `${f.added},${f.deleted},${f.interAdded ?? ""},${f.interDeleted ?? ""}${mode === "todo" ? "," + (f.generated ? 0 : f.total - f.reviewed) : ""}`,
        )
        .join(";"),
    [files, mode],
  );
  const tree = useMemo(
    () => (info ? build(info, filesRef.current, mode, compare !== null) : null),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [info, pathsKey, shapeKey, mode, compare],
  );
  const byPath = useMemo(() => new Map(files.map((f) => [f.path, f])), [files]);
  const top = tree ? (find(tree.root, zoom) ?? tree.root) : null;
  const H = Math.round(Math.min(240, Math.max(130, W * 0.5)));
  const cells = useMemo(() => (top && W > 0 ? layout(top, W, H) : []), [top, W, H]);

  if (err) return <p className="muted small">Repository map unavailable: {err}</p>;
  if (!info || !tree || !top) return <div className="repomap-wait muted small">Mapping the repository…</div>;
  if (!tree.root.weight) return null;

  const h = hover ? cells[hover.i] : null;
  const crumbs = zoom ? zoom.split("/") : [];
  const select = (c: Cell) => {
    if (c.n.kind === "file") gotoFile(c.n.path);
    else if (c.n.kind === "dir") setZoom(c.n.path);
    else if (c.n.path !== top.path) setZoom(c.n.path);
    setHover(null);
  };
  const setM = (m: Mode) => (setMode(m), savePref("mapMode", m));
  // exploring a codebase: the map shows its size, and what you have not read yet
  const unit = mode === "changes" ? (explore ? "lines" : "lines changed") : explore ? "lines to read" : "lines to review";

  return (
    <div className="repomap">
      <div className="map-bar small">
        <span className="crumbs">
          <a onClick={() => setZoom("")} className={zoom ? "" : "here"}>
            repository
          </a>
          {crumbs.map((c, i) => (
            <span key={i}>
              {" / "}
              <a className={i === crumbs.length - 1 ? "here" : ""} onClick={() => setZoom(crumbs.slice(0, i + 1).join("/"))}>
                {c}
              </a>
            </span>
          ))}
        </span>
        <span className="spacer" />
        <span className="seg">
          <button
            className={`mini ${mode === "changes" ? "on" : ""}`}
            onClick={() => setM("changes")}
            title={explore ? "Colour by size (lines)" : "Colour by lines added + deleted"}
          >
            {explore ? "Size" : "Changes"}
          </button>
          <button
            className={`mini ${mode === "todo" ? "on" : ""}`}
            onClick={() => setM("todo")}
            title={explore ? "Colour by lines you have not read yet" : "Colour by lines you have not reviewed yet"}
          >
            {explore ? "To read" : "To review"}
          </button>
        </span>
      </div>
      <div className="map-box" ref={box} onMouseLeave={() => setHover(null)}>
        {W > 0 && (
          <svg
            width={W}
            height={H}
            role="img"
            aria-label={`Repository map: ${tree.root.changed} changed files in ${fmt(tree.root.count)}`}
            onMouseMove={(e) => {
              const i = cellAt(e.target);
              const b = box.current!.getBoundingClientRect();
              setHover(i === null ? null : { i, x: e.clientX - b.left, y: e.clientY - b.top });
            }}
            onClick={(e) => {
              const i = cellAt(e.target);
              if (i !== null && cells[i]) select(cells[i]);
            }}
          >
            <CellLayer cells={cells} max={tree.max} />
            {cells.map((c, i) =>
              (c.n.path === curPath && c.n.kind === "file") || i === hover?.i ? (
                <rect
                  key={"o" + i}
                  className={c.n.path === curPath && c.n.kind === "file" ? "mcur" : "mhover"}
                  x={c.x + 0.75}
                  y={c.y + 0.75}
                  width={Math.max(0, c.w - 1.5)}
                  height={Math.max(0, c.h - 1.5)}
                  rx={1}
                />
              ) : null,
            )}
          </svg>
        )}
        {h && hover && <MapTip c={h} file={h.n.kind === "file" ? byPath.get(h.n.path) : undefined} x={hover.x} y={hover.y} W={W} mode={mode} />}
      </div>
      <div className="map-legend small muted">
        <span className="sw" style={{ background: "var(--map-cold)" }} /> {explore ? "empty" : "unchanged"}
        {tree.max > 0 ? (
          <>
            <span className="sw ramp" />1 → {fmt(tree.max)} {unit} (log)
          </>
        ) : (
          <span>{mode === "todo" ? (explore ? "· nothing left to read" : "· nothing left to review") : ""}</span>
        )}
        <span className="spacer" />
        <span title={info.estimated ? `sizes of ${info.estimated} files are not available locally and were estimated` : undefined}>
          {tree.root.changed} of {fmt(tree.root.count)} files{info.estimated ? " · sizes estimated" : ""}
        </span>
      </div>
    </div>
  );
}

function cellAt(t: EventTarget): number | null {
  const g = (t as Element).closest?.("g[data-i]");
  return g ? Number(g.getAttribute("data-i")) : null;
}

/** The cells, memoised: hover, the current-file outline and line marks do not re-render them. */
const CellLayer = memo(function CellLayer({ cells, max }: { cells: Cell[]; max: number }) {
  return (
    <>
      {cells.map((c, i) => {
        const fill = c.frame ? "var(--map-dir)" : heatFill(c.n.heat, max);
        const name = c.label ? (c.n.name.length * 6 > c.w - 6 ? c.n.name.slice(0, Math.max(1, Math.floor((c.w - 12) / 6))) + "…" : c.n.name) : "";
        return (
          <g key={i} data-i={i} className={`mcell ${c.n.kind} ${c.frame ? "frame" : ""}`}>
            <rect x={c.x + 0.5} y={c.y + 0.5} width={Math.max(0, c.w - 1)} height={Math.max(0, c.h - 1)} rx={c.frame ? 2 : 1} style={{ fill }} />
            {name && (
              <text x={c.x + 4} y={c.y + 10} className="mlabel">
                {name}
                {c.n.changed > 0 && <tspan className="mlabel-n">{` ${c.n.changed}`}</tspan>}
              </text>
            )}
          </g>
        );
      })}
    </>
  );
});

function MapTip({ c, file, x, y, W, mode }: { c: Cell; file?: FileEntry; x: number; y: number; W: number; mode: Mode }) {
  const n = c.n;
  const f = file ?? n.file;
  const left = Math.min(Math.max(4, x + 12), Math.max(4, W - 250));
  return (
    <div className="map-tip small" style={{ left, top: y + 14 }}>
      {n.kind === "other" ? (
        <>
          <div className="mono">{n.path ? n.path + "/" : "(top level)"}</div>
          <div className="muted">
            {fmt(n.count)} unchanged file{n.count === 1 ? "" : "s"}
          </div>
        </>
      ) : f ? (
        <>
          <div className="mono">{f.path}</div>
          <div>
            <span className="add">+{fmt(n.added)}</span> <span className="del">−{fmt(n.deleted)}</span>
            {f.status === "A" ? " · new file" : f.status === "D" ? " · deleted" : f.status === "R" ? " · renamed" : ""}
            {f.generated ? " · generated" : ""}
          </div>
          <div className="muted">
            {f.reviewed}/{f.total} lines reviewed{n.bytes !== undefined ? ` · ${kb(n.bytes)}` : ""}
          </div>
        </>
      ) : (
        <>
          <div className="mono">{n.path}/</div>
          <div>
            {n.changed ? (
              <>
                {n.changed} changed file{n.changed === 1 ? "" : "s"} · <span className="add">+{fmt(n.added)}</span>{" "}
                <span className="del">−{fmt(n.deleted)}</span>
                {mode === "todo" ? ` · ${fmt(n.heat)} to review` : ""}
              </>
            ) : (
              "no changes"
            )}
          </div>
          <div className="muted">{fmt(n.count)} files · click to zoom in</div>
        </>
      )}
    </div>
  );
}
