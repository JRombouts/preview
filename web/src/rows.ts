// Flatten the change set into virtual rows. Built per file and memoised, so a change in one file only
// rebuilds that file's rows even in a change set with tens of thousands of lines.

import type { FileDetail, FileEntry, Hunk, Thread } from "./types";
import type { ComposerTarget } from "./store";
import { familyOf, scopeAt } from "./scope";
import { isMarkdown, mdRows, type MdRow } from "./mdblocks";
import { readingBlocks } from "./readblocks";

export type Row =
  | { t: "file"; key: string; path: string }
  | { t: "placeholder"; key: string; path: string; est: number }
  | { t: "note"; key: string; path: string; text: string; action?: "expand" | "load" }
  | {
      t: "gap";
      key: string;
      path: string;
      gapId: string;
      count: number;
      from: number;
      to: number;
      oldFrom: number;
      /** enclosing class / function / section of the code below the gap (new-side line numbers, outermost first) */
      scope?: number[];
    }
  | { t: "hunk"; key: string; path: string; block: number; text: string }
  /** before / after previews of an image (either side null when the file was added / deleted / not an image) */
  | { t: "image"; key: string; path: string; old: { sha: string; ext: string } | null; new: { sha: string; ext: string } | null }
  | { t: "line"; key: string; path: string; kind: "ctx" | "add" | "del"; o: number; n: number; block: number }
  /** a rendered Markdown block: lines from..to of the new version (of the old one for a removed block) */
  | { t: "md"; key: string; path: string; md: MdRow; block: number; side: "head" | "base"; from: number; to: number }
  | { t: "ghost"; key: string; path: string; text: string; line: number; fromRev: number; first: boolean }
  | { t: "reviewedBlock"; key: string; path: string; block: number; count: number }
  | { t: "thread"; key: string; path: string | null; threadId: number }
  | { t: "composer"; key: string; path: string }
  | { t: "end"; key: string; path: string };

const LINE_H = 20;
const IMAGE_ROW_H = 300;

/** Extensions previewed as images; the server serves exactly these (IMAGE_TYPES in server/app.ts). */
function imageExt(path: string | null | undefined): string | null {
  const m = path ? /\.(png|jpe?g|gif|webp|avif|bmp|ico|svg)$/i.exec(path) : null;
  return m ? m[1].toLowerCase() : null;
}

function lineKey(path: string, kind: "ctx" | "add" | "del", o: number, n: number) {
  return kind === "del" ? `${path}|d|${o}` : kind === "add" ? `${path}|a|${n}` : `${path}|c|${n}`;
}

function hunkOldFrom(h: Hunk) {
  return h.oldCount === 0 ? h.oldStart + 1 : h.oldStart;
}
function hunkNewFrom(h: Hunk) {
  return h.newCount === 0 ? h.newStart + 1 : h.newStart;
}

export interface FileRowOpts {
  context: number;
  fullContext: boolean;
  expandedGaps: Set<string>;
  hideReviewed: boolean;
  collapsed: boolean;
  forced: boolean;
  threads: Thread[];
  composer: ComposerTarget | null;
  /** show Markdown files rendered */
  md?: boolean;
  /** a codebase being explored: a file is read in its definitions, not as one change (see readblocks.ts) */
  explore?: boolean;
}

export interface FileRows {
  rows: Row[];
  /** index (within rows) of the first line of each change block */
  blocks: number[];
}

const cache = new Map<string, { deps: unknown[]; out: FileRows }>();

export function fileRows(f: FileEntry, d: FileDetail | undefined, oldLines: string[] | undefined, newLines: string[] | undefined, o: FileRowOpts): FileRows {
  const deps = [
    d,
    oldLines,
    newLines,
    o.context,
    o.fullContext,
    o.expandedGaps,
    o.hideReviewed,
    o.collapsed,
    o.forced,
    o.threads,
    o.composer,
    f,
    o.md,
    o.explore,
  ];
  const hit = cache.get(f.path);
  if (hit && hit.deps.length === deps.length && hit.deps.every((x, i) => x === deps[i])) return hit.out;
  const out = build(f, d, oldLines, newLines, o);
  cache.set(f.path, { deps, out });
  return out;
}

function build(f: FileEntry, d: FileDetail | undefined, oldLines: string[] | undefined, newLines: string[] | undefined, o: FileRowOpts): FileRows {
  const p = f.path;
  const rows: Row[] = [{ t: "file", key: `${p}|file`, path: p }];
  const blocks: number[] = [];
  const fileThreads = o.threads.filter((t) => t.anchor?.path === p || (t.path === p && (!t.anchor || !t.line_start)));

  const pushFileLevelThreads = () => {
    for (const t of fileThreads) if (!t.anchor) rows.push({ t: "thread", key: `${p}|thread|${t.id}`, path: p, threadId: t.id });
    if (o.composer && o.composer.path === p && !o.composer.lineStart) rows.push({ t: "composer", key: `${p}|composer`, path: p });
  };

  if (o.collapsed || (o.hideReviewed && f.total > 0 && f.reviewed === f.total && !d?.ghosts.length)) {
    pushFileLevelThreads();
    return { rows, blocks };
  }
  // Images: a preview first (for an SVG the source diff follows it).
  if (imageExt(p) || (d && imageExt(d.oldPath))) {
    if (!d) {
      rows.push({ t: "placeholder", key: `${p}|ph`, path: p, est: IMAGE_ROW_H });
      return { rows, blocks };
    }
    const oe = imageExt(d.oldPath || p);
    const ne = imageExt(p);
    const old = d.oldBlob && oe ? { sha: d.oldBlob, ext: oe } : null;
    const nw = d.newBlob && ne ? { sha: d.newBlob, ext: ne } : null;
    if (old || nw) rows.push({ t: "image", key: `${p}|image`, path: p, old, new: nw });
    if (f.binary) {
      pushFileLevelThreads();
      rows.push({ t: "end", key: `${p}|end`, path: p });
      return { rows, blocks };
    }
  }
  if (f.binary) {
    const text = f.submodule ? `Submodule: another repository, at commit ${f.submodule.slice(0, 10)}. Its code is not part of this one.` : "Binary file";
    rows.push({ t: "note", key: `${p}|note`, path: p, text });
    pushFileLevelThreads();
    return { rows, blocks };
  }
  if ((f.generated || (f.large && !o.explore)) && !o.forced) {
    rows.push({
      t: "note",
      key: `${p}|note`,
      path: p,
      text: `${f.generated ? "Generated file" : "Large diff"} (+${f.added} −${f.deleted}) — collapsed`,
      action: "expand",
    });
    pushFileLevelThreads();
    return { rows, blocks };
  }
  if (!d || (d.oldBlob && !oldLines) || (d.newBlob && !newLines)) {
    // as tall as it will be (roughly): a low guess makes everything below jump when it loads
    rows.push({ t: "placeholder", key: `${p}|ph`, path: p, est: (f.added + f.deleted + 8) * LINE_H });
    return { rows, blocks };
  }
  const OL = oldLines ?? [];
  const NL = newLines ?? [];
  pushFileLevelThreads();
  if (f.opened && d.opened?.note) {
    rows.push({ t: "note", key: `${p}|note`, path: p, text: d.opened.note });
    rows.push({ t: "end", key: `${p}|end`, path: p });
    return { rows, blocks };
  }
  if (!f.opened && !d.hunks.length && !d.ghosts.length) {
    rows.push({
      t: "note",
      key: `${p}|note`,
      path: p,
      text: d.compare
        ? `No changes between ${d.oldLabel} and ${d.newLabel}`
        : f.wsOnly
          ? "Only whitespace changes (hidden)"
          : f.status === "R"
            ? "Renamed without changes"
            : "No content changes",
    });
    rows.push({ t: "end", key: `${p}|end`, path: p });
    return { rows, blocks };
  }

  if (o.md && isMarkdown(p) && !f.opened) {
    const md = cachedMdRows(p, OL, NL, d.hunks);
    if (md) return buildMd(p, md, fileThreads, o, rows, blocks);
    rows.push({ t: "note", key: `${p}|mdnote`, path: p, text: "This file can't be shown rendered block by block, so it is shown as source." });
  }

  // Threads anchored on specific lines.
  const threadsAt = new Map<string, Thread[]>();
  for (const t of fileThreads) {
    if (!t.anchor) continue;
    const k = t.anchor.side === "base" ? `d|${t.anchor.line}` : `n|${t.anchor.line}`;
    let a = threadsAt.get(k);
    if (!a) threadsAt.set(k, (a = []));
    a.push(t);
  }
  const composerKey =
    o.composer && o.composer.path === p && o.composer.lineEnd ? (o.composer.side === "base" ? `d|${o.composer.lineEnd}` : `n|${o.composer.lineEnd}`) : null;
  const ghostsAfter = new Map<number, FileDetail["ghosts"]>();
  for (const g of d.ghosts) {
    let a = ghostsAfter.get(g.after);
    if (!a) ghostsAfter.set(g.after, (a = []));
    a.push(g);
  }

  if (f.opened) {
    // a file outside the change set, opened to read: all of it, in its definitions like an explored file (j / k, c and E
    // work on one), as context: nothing in it is part of the change, so nothing to mark
    readingBlocks(NL, p).forEach(([a, b], bi) => {
      blocks.push(rows.length);
      for (let n = a; n <= b; n++) {
        rows.push({ t: "line", key: lineKey(p, "ctx", n, n), path: p, kind: "ctx", o: n, n, block: bi });
        for (const t of threadsAt.get(`n|${n}`) ?? []) rows.push({ t: "thread", key: `${p}|thread|${t.id}`, path: p, threadId: t.id });
        if (composerKey === `n|${n}`) rows.push({ t: "composer", key: `${p}|composer`, path: p });
      }
    });
    rows.push({ t: "end", key: `${p}|end`, path: p });
    return { rows, blocks };
  }

  // Which hunks are fully reviewed (for the "unreviewed only" focus mode)? Exploring, a new file is read in its
  // definitions: each is a block of its own (what j / k, c, E and r work on)
  const allNew = d.hunks.length === 1 && d.hunks[0].oldCount === 0 && hunkNewFrom(d.hunks[0]) === 1 && d.hunks[0].newCount === NL.length;
  const hunks = o.explore && allNew ? readingBlocks(NL, p).map(([a, b]) => ({ oldStart: 0, oldCount: 0, newStart: a, newCount: b - a + 1 })) : d.hunks;
  const reviewedHunk = hunks.map((h) => {
    if (!o.hideReviewed) return false;
    const of = hunkOldFrom(h);
    const nf = hunkNewFrom(h);
    for (let i = 0; i < h.oldCount; i++) if (d.del[of + i]?.s !== "r") return false;
    for (let i = 0; i < h.newCount; i++) if (d.add[nf + i]?.s !== "r") return false;
    return true;
  });

  // Visible context windows (new-side line numbers) around hunks, ghosts and anchored threads.
  const C = o.context;
  const visible: [number, number][] = [];
  hunks.forEach((h, i) => {
    if (reviewedHunk[i]) return;
    const nf = hunkNewFrom(h);
    visible.push([nf - C, nf + h.newCount - 1 + C]);
  });
  for (const g of d.ghosts) visible.push([g.after - C + 1, g.after + C]);
  for (const t of fileThreads) if (t.anchor && t.anchor.side === "head") visible.push([t.anchor.line - 1, t.anchor.line + 1]);
  if (composerKey?.startsWith("n|")) visible.push([o.composer!.lineEnd! - 1, o.composer!.lineEnd! + 1]);
  const isVisible = (n: number) => {
    if (o.fullContext) return true;
    for (const [a, b] of visible) if (n >= a && n <= b) return true;
    return false;
  };

  const after = (k: string) => {
    for (const t of threadsAt.get(k) ?? []) rows.push({ t: "thread", key: `${p}|thread|${t.id}`, path: p, threadId: t.id });
    if (composerKey === k) rows.push({ t: "composer", key: `${p}|composer`, path: p });
  };
  const emitGhosts = (n: number) => {
    for (const g of ghostsAfter.get(n) ?? [])
      g.lines.forEach((l, i) =>
        rows.push({ t: "ghost", key: `${p}|g|${g.after}|${l.line}`, path: p, text: l.text, line: l.line, fromRev: g.fromRev, first: i === 0 }),
      );
  };

  // What the reader is about to see below a collapsed run: the scope of the next change (or of the first
  // visible line, when what follows is a thread or a ghost), minus the parts still visible as context.
  const family = familyOf(p);
  const scopeBelow = (gapEnd: number, target: number, gone?: string[]) => {
    if (!family || target > NL.length + 1) return undefined;
    const s = scopeAt(NL, family, target, gone).filter((l) => l <= gapEnd);
    return s.length ? s : undefined;
  };

  let gapCounter = 0;
  const emitContext = (nFrom: number, nTo: number, oFrom: number, next?: { line: number; gone?: string[] }) => {
    // context lines [nFrom, nTo] (new side) with old numbers starting at oFrom; collapse invisible runs
    let n = nFrom;
    while (n <= nTo) {
      if (isVisible(n)) {
        const oo = oFrom + (n - nFrom);
        rows.push({ t: "line", key: lineKey(p, "ctx", oo, n), path: p, kind: "ctx", o: oo, n, block: -1 });
        after(`n|${n}`);
        emitGhosts(n);
        n++;
        continue;
      }
      let e = n;
      while (e + 1 <= nTo && !isVisible(e + 1)) e++;
      const gapId = `${p}|gap|${n}`;
      gapCounter++;
      if (o.expandedGaps.has(gapId)) {
        for (let k = n; k <= e; k++) {
          const oo = oFrom + (k - nFrom);
          rows.push({ t: "line", key: lineKey(p, "ctx", oo, k), path: p, kind: "ctx", o: oo, n: k, block: -1 });
          after(`n|${k}`);
          emitGhosts(k);
        }
      } else {
        let k = e + 1;
        while (k <= nTo && isVisible(k)) k++;
        const scope = k > nTo && next ? scopeBelow(e, next.line, next.gone) : e < nTo ? scopeBelow(e, e + 1) : undefined;
        rows.push({ t: "gap", key: gapId, path: p, gapId, count: e - n + 1, from: n, to: e, oldFrom: oFrom + (n - nFrom), scope });
      }
      n = e + 1;
    }
  };

  emitGhosts(0);
  let n = 1;
  let ol = 1;
  hunks.forEach((h, bi) => {
    const of = hunkOldFrom(h);
    const nf = hunkNewFrom(h);
    // a pure deletion has no line of its own on the new side: its indentation comes from the deleted text
    const gone = h.newCount === 0 ? OL.slice(of - 1, of - 1 + h.oldCount) : undefined;
    emitContext(n, nf - 1, ol, { line: nf, gone });
    if (reviewedHunk[bi]) {
      rows.push({ t: "reviewedBlock", key: `${p}|rb|${bi}`, path: p, block: bi, count: h.oldCount + h.newCount });
    } else {
      blocks.push(rows.length);
      for (let i = 0; i < h.oldCount; i++) {
        const oo = of + i;
        rows.push({ t: "line", key: lineKey(p, "del", oo, 0), path: p, kind: "del", o: oo, n: 0, block: bi });
        after(`d|${oo}`);
      }
      for (let i = 0; i < h.newCount; i++) {
        const nn = nf + i;
        rows.push({ t: "line", key: lineKey(p, "add", 0, nn), path: p, kind: "add", o: 0, n: nn, block: bi });
        after(`n|${nn}`);
        emitGhosts(nn);
      }
    }
    n = nf + h.newCount;
    ol = of + h.oldCount;
  });
  emitContext(n, NL.length, ol);
  rows.push({ t: "end", key: `${p}|end`, path: p });
  return { rows, blocks };
}

const mdCache = new Map<string, { deps: unknown[]; rows: MdRow[] | null }>();

/** The block computation, again only when the file's text or diff changed (not on every thread event). */
function cachedMdRows(p: string, oldLines: string[], newLines: string[], hunks: Hunk[]): MdRow[] | null {
  const deps = [oldLines, newLines, hunks];
  const hit = mdCache.get(p);
  if (hit && hit.deps.every((x, i) => x === deps[i])) return hit.rows;
  const rows = mdRows(oldLines, newLines, hunks);
  mdCache.set(p, { deps, rows });
  return rows;
}

/** A Markdown file as rendered blocks, each followed by the threads on its lines. */
function buildMd(p: string, md: MdRow[], fileThreads: Thread[], o: FileRowOpts, rows: Row[], blocks: number[]): FileRows {
  const placed = new Set<number>();
  const comp = o.composer && o.composer.path === p && o.composer.lineEnd ? o.composer : null;
  let compPlaced = false;
  md.forEach((m, i) => {
    const gone = m.kind === "del";
    const src = gone ? m.old! : m.neu!;
    const changed = m.kind !== "ctx";
    if (changed) blocks.push(rows.length);
    rows.push({
      t: "md",
      key: `${p}|m|${gone ? "o" : "n"}${src.from}`,
      path: p,
      md: m,
      block: changed ? i : -1,
      side: gone ? "base" : "head",
      from: src.from,
      to: src.to,
    });
    // threads on this block's lines, or on the lines of the old block it replaces
    const at = (side: "head" | "base" | null | undefined, line: number) =>
      side === "base" ? !!m.old && m.kind !== "ctx" && line >= m.old.from && line <= m.old.to : !!m.neu && line >= m.neu.from && line <= m.neu.to;
    for (const t of fileThreads) {
      if (!t.anchor || placed.has(t.id) || !at(t.anchor.side, t.anchor.line)) continue;
      placed.add(t.id);
      rows.push({ t: "thread", key: `${p}|thread|${t.id}`, path: p, threadId: t.id });
    }
    if (comp && !compPlaced && at(comp.side, comp.lineEnd!)) {
      compPlaced = true;
      rows.push({ t: "composer", key: `${p}|composer`, path: p });
    }
  });
  // threads on old lines that are unchanged now: at the end of the file
  for (const t of fileThreads) if (t.anchor && !placed.has(t.id)) rows.push({ t: "thread", key: `${p}|thread|${t.id}`, path: p, threadId: t.id });
  if (comp && !compPlaced) rows.push({ t: "composer", key: `${p}|composer`, path: p });
  rows.push({ t: "end", key: `${p}|end`, path: p });
  return { rows, blocks };
}

function estimateMd(r: Extract<Row, { t: "md" }>): number {
  const src = r.side === "base" ? r.md.old : r.md.neu;
  if (!src) return 28;
  const raw = src.toks.map((t) => t.raw).join("");
  const lines = raw.split("\n").filter((l) => l.trim());
  const wrapped = lines.reduce((n, l) => n + Math.max(1, Math.ceil(l.length / 110)), 0);
  return 18 + wrapped * 22 + (src.toks.some((t) => t.type === "heading") ? 14 : 0);
}

export function estimateRow(r: Row): number {
  switch (r.t) {
    case "file":
      return 38;
    case "placeholder":
      return r.est;
    case "image":
      return IMAGE_ROW_H;
    case "md":
      return estimateMd(r);
    case "thread":
      return 140;
    case "composer":
      return 150;
    case "end":
      return 14;
    case "note":
    case "gap":
    case "reviewedBlock":
      return 26;
    default:
      return LINE_H;
  }
}
