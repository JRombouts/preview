// Navigation model shared by the diff view and keyboard commands: the flattened rows, the cursor, and
// selection-aware targets for marks, comments and explanations.

import { ComposerTarget, MarkTarget, ensureDetails, getState, savePref, setState, toast } from "./store";
import type { Row } from "./rows";
import type { Thread } from "./types";

interface NavModel {
  rows: Row[];
  index: Map<string, number>;
  /** row indexes of the first line of every visible change block, in order */
  blockStarts: number[];
  fileStarts: number[];
  scrollToIndex: (i: number, align?: "auto" | "center" | "start") => void;
  visibleRange: () => [number, number];
  /**
   * The row just jumped to, kept in view: files loading around it change heights, which would carry it off screen
   * (the diff view scrolls to it again as they do, until you scroll or click yourself, or for 8 s). Set by every
   * scroll to a row; anything that scrolls the diff another way clears it first.
   */
  pin: { key: string; align: "auto" | "center" | "start"; until: number } | null;
}

export const nav: NavModel = {
  rows: [],
  index: new Map(),
  blockStarts: [],
  fileStarts: [],
  scrollToIndex: () => {},
  visibleRange: () => [0, 0],
  pin: null,
};

export function isLine(r: Row | undefined): r is Extract<Row, { t: "line" }> {
  return !!r && r.t === "line";
}

export function isMd(r: Row | undefined): r is Extract<Row, { t: "md" }> {
  return !!r && r.t === "md";
}

/** The rendered Markdown block holding a line (new side, or the old side of a changed / removed block). */
function mdRowAt(path: string, line: number, side: "head" | "base"): number | undefined {
  for (let i = 0; i < nav.rows.length; i++) {
    const r = nav.rows[i];
    if (!isMd(r) || r.path !== path) continue;
    const b = side === "base" ? (r.md.kind !== "ctx" ? r.md.old : null) : r.md.neu;
    if (b && line >= b.from && line <= b.to) return i;
  }
  return undefined;
}

/** Show Markdown files rendered or as source, staying at the same place. */
export function toggleMarkdown() {
  const s = getState();
  const i = s.cursor ? nav.index.get(s.cursor) : nav.visibleRange()[0];
  const r = i !== undefined ? nav.rows[i] : undefined;
  const place = !r
    ? null
    : r.t === "line"
      ? { path: r.path, line: r.kind === "del" ? r.o : r.n, side: (r.kind === "del" ? "base" : "head") as "head" | "base" }
      : r.t === "md"
        ? { path: r.path, line: r.from, side: r.side }
        : r.path
          ? { path: r.path, line: undefined, side: "head" as const }
          : null;
  const v = !s.mdRendered;
  savePref("mdRendered", v);
  setState({ mdRendered: v, anchor: null });
  if (place) setTimeout(() => gotoFile(place.path, place.line, place.side), 0);
}

function cursorIndex(): number {
  const c = getState().cursor;
  if (c) {
    const i = nav.index.get(c);
    if (i !== undefined) return i;
  }
  const [a] = nav.visibleRange();
  return a;
}

export function setCursor(i: number, opts: { extend?: boolean; scroll?: boolean; align?: "auto" | "center" | "start" } = {}) {
  const r = nav.rows[i];
  if (!r) return;
  const cur = getState().cursor;
  setState({ cursor: r.key, anchor: opts.extend ? (getState().anchor ?? cur ?? r.key) : null });
  if (opts.scroll !== false) nav.scrollToIndex(i, opts.align ?? "auto");
}

function focusable(r: Row | undefined) {
  return !!r && (r.t === "line" || r.t === "md" || r.t === "ghost" || r.t === "gap" || r.t === "note" || r.t === "reviewedBlock" || r.t === "file");
}

export function moveCursor(delta: number, extend = false) {
  let i = cursorIndex();
  const dir = delta > 0 ? 1 : -1;
  let steps = Math.abs(delta);
  while (steps > 0) {
    let j = i + dir;
    while (j >= 0 && j < nav.rows.length && !(extend ? isLine(nav.rows[j]) || isMd(nav.rows[j]) : focusable(nav.rows[j]))) j += dir;
    if (j < 0 || j >= nav.rows.length) break;
    i = j;
    steps--;
  }
  setCursor(i, { extend });
}

export function nextBlock(dir: 1 | -1) {
  const i = cursorIndex();
  const bs = nav.blockStarts;
  let target: number | undefined;
  if (dir > 0) target = bs.find((b) => b > i);
  else {
    // jump to the start of the current block if we're inside it, else to the previous one
    const cur = currentBlockStart(i);
    target = cur !== null && cur < i ? cur : [...bs].reverse().find((b) => b < i);
  }
  if (target !== undefined) setCursor(target, { align: "center" });
}

function currentBlockStart(i: number): number | null {
  const r = nav.rows[i];
  if (isMd(r)) return r.block >= 0 ? i : null;
  if (!isLine(r) || r.block < 0) return null;
  let j = i;
  while (j > 0 && isLine(nav.rows[j - 1]) && (nav.rows[j - 1] as Extract<Row, { t: "line" }>).block === r.block && nav.rows[j - 1].path === r.path) j--;
  return j;
}

export function nextFile(dir: 1 | -1) {
  const i = cursorIndex();
  const fs = nav.fileStarts;
  const target = dir > 0 ? fs.find((f) => f > i) : [...fs].reverse().find((f) => f < i);
  if (target !== undefined) setCursor(target, { align: "start" });
}

/** Whether a file is part of the diff on screen (while the file list is still loading, assume it is). */
function inDiff(path: string): boolean {
  const { files, opened } = getState();
  return !files.length || files.some((f) => f.path === path) || opened.includes(path);
}

/** Show a file of the revision that is not in the change set (read-only, after it), so it can be gone to. */
export function openFile(path: string) {
  const { files, opened } = getState();
  if (!files.some((f) => f.path === path) && !opened.includes(path)) setState({ opened: [...opened, path] });
}

export function closeFile(path: string) {
  const s = getState();
  const onIt = s.cursor?.startsWith(path + "|");
  setState({ opened: s.opened.filter((p) => p !== path), ...(onIt ? { cursor: null, anchor: null } : {}) });
}

export function gotoFile(path: string, line?: number, side: "head" | "base" = "head") {
  if (!inDiff(path)) {
    toast(`${path} is not in this diff`, "info");
    return;
  }
  const s = getState();
  if (s.collapsed.has(path)) {
    const collapsed = new Set(s.collapsed);
    collapsed.delete(path);
    setState({ collapsed });
  }
  ensureDetails([path]);
  const go = (attempt = 0) => {
    let i = nav.index.get(`${path}|file`);
    if (line) {
      const k = side === "base" ? `${path}|d|${line}` : nav.index.has(`${path}|a|${line}`) ? `${path}|a|${line}` : `${path}|c|${line}`;
      const li = nav.index.get(k) ?? mdRowAt(path, line, side);
      if (li !== undefined) i = li;
      else if (attempt < 20) {
        // details may still be loading, or the line is hidden in a collapsed gap
        const gap = nav.rows.find((r) => r.t === "gap" && r.path === path && line >= r.from && line <= r.to) as Extract<Row, { t: "gap" }> | undefined;
        if (gap) setState((st) => ({ expandedGaps: new Set(st.expandedGaps).add(gap.gapId) }));
        setTimeout(() => go(attempt + 1), 80);
        if (i !== undefined && attempt === 0) nav.scrollToIndex(i, "start");
        return;
      }
    }
    if (i === undefined) {
      if (attempt < 20) setTimeout(() => go(attempt + 1), 80);
      return;
    }
    setCursor(i, { align: line ? "center" : "start" });
  };
  go();
}

/**
 * Bring a thread itself into view and highlight it: its row in the diff, or, for a thread on the whole change set or
 * on a file that is not in this diff (e.g. a GitHub comment on a file a later commit removed), its place in the
 * Threads tab.
 */
export function gotoThread(t: Pick<Thread, "id" | "path" | "anchor">) {
  const path = t.anchor?.path ?? t.path;
  // on a file outside the change set that is still there: open it
  if (t.anchor) openFile(t.anchor.path);
  const shown = !!path && inDiff(path);
  const focus = () => setState({ focusThread: { id: t.id, nonce: Date.now(), where: shown ? "diff" : "threads" } });
  if (!shown) {
    setState({ panel: "threads" });
    focus();
    return;
  }
  const s = getState();
  if (s.collapsed.has(path)) {
    const collapsed = new Set(s.collapsed);
    collapsed.delete(path);
    setState({ collapsed });
  }
  ensureDetails([path]);
  const go = (attempt = 0) => {
    const i = nav.index.get(`${path}|thread|${t.id}`);
    if (i !== undefined) {
      nav.scrollToIndex(i, "center");
      focus(); // the thread then scrolls itself fully into view once it is on screen
    } else if (attempt < 25) setTimeout(() => go(attempt + 1), 80);
    else if (t.anchor)
      gotoFile(t.anchor.path, t.anchor.line, t.anchor.side); // not shown (e.g. to-do mode): its line
    else gotoFile(path);
  };
  go();
}

/** Next change block that still needs review (unreviewed or new since review), across files. */
export function nextUnreviewed(dir: 1 | -1 = 1): boolean {
  const s = getState();
  const start = cursorIndex();
  const n = nav.rows.length;
  for (let step = 1; step <= n; step++) {
    const i = (start + dir * step + n) % n;
    const r = nav.rows[i];
    if (isMd(r)) {
      if (r.block >= 0 && blockNeedsReview(i)) {
        setCursor(i, { align: "center" });
        return true;
      }
      continue;
    }
    if (!isLine(r) || r.kind === "ctx") continue;
    const prev = nav.rows[i - 1];
    const isStart = !(isLine(prev) && prev.path === r.path && prev.block === r.block);
    if (!isStart) continue;
    const d = s.details.get(r.path);
    if (!d) continue;
    if (blockNeedsReview(i)) {
      setCursor(i, { align: "center" });
      return true;
    }
  }
  // Maybe files that are not loaded yet have unreviewed changes.
  const pending = s.files.filter((f) => !s.details.has(f.path) && f.reviewed < f.total && !f.binary);
  if (pending.length) {
    ensureDetails(pending.slice(0, 10).map((f) => f.path));
    gotoFile(pending[0].path);
    return true;
  }
  return false;
}

function blockNeedsReview(i: number): boolean {
  const s = getState();
  const r = nav.rows[i];
  if (isMd(r)) {
    const d = s.details.get(r.path);
    return !!d && (r.md.add.some((n) => d.add[n] && d.add[n].s !== "r") || r.md.del.some((o) => d.del[o] && d.del[o].s !== "r"));
  }
  if (!isLine(r)) return false;
  const d = s.details.get(r.path);
  if (!d) return false;
  for (let j = i; j < nav.rows.length; j++) {
    const x = nav.rows[j];
    if (!isLine(x) || x.path !== r.path || x.block !== r.block) {
      if (x?.t === "thread" || x?.t === "composer") continue;
      break;
    }
    const m = x.kind === "add" ? d.add[x.n] : x.kind === "del" ? d.del[x.o] : null;
    if (m && m.s !== "r") return true;
  }
  return false;
}

/** Rows covered by the current selection (anchor..cursor), or null. */
function selectionRange(): [number, number] | null {
  const s = getState();
  if (!s.cursor) return null;
  const c = nav.index.get(s.cursor);
  if (c === undefined) return null;
  const a = s.anchor ? (nav.index.get(s.anchor) ?? c) : c;
  return [Math.min(a, c), Math.max(a, c)];
}

/** The lines the next action applies to: the selection if any, else the change block under the cursor. */
export function actionTarget(): { mark: MarkTarget | null; comment: ComposerTarget | null; endIndex: number } {
  const s = getState();
  const sel = selectionRange();
  if (!sel) return { mark: null, comment: null, endIndex: -1 };
  let [a, b] = sel;
  const r0 = nav.rows[a];
  if (!s.anchor && isLine(r0) && r0.block >= 0) {
    // whole block
    while (a > 0 && isLine(nav.rows[a - 1]) && (nav.rows[a - 1] as Extract<Row, { t: "line" }>).block === r0.block && nav.rows[a - 1].path === r0.path) a--;
    b = a;
    while (b + 1 < nav.rows.length) {
      const x = nav.rows[b + 1];
      if (isLine(x) && x.block === r0.block && x.path === r0.path) b++;
      else if (
        (x.t === "thread" || x.t === "composer") &&
        nav.rows[b + 2] &&
        isLine(nav.rows[b + 2]) &&
        (nav.rows[b + 2] as Extract<Row, { t: "line" }>).block === r0.block
      )
        b++;
      else break;
    }
  }
  const path = nav.rows[a]?.path;
  if (!path) return { mark: null, comment: null, endIndex: b };
  const head: number[] = [];
  const base: number[] = [];
  let firstHead = 0;
  let lastHead = 0;
  let firstBase = 0;
  let lastBase = 0;
  for (let i = a; i <= b; i++) {
    const r = nav.rows[i];
    if (isMd(r) && r.path === path) {
      // a rendered block: its changed lines; comments anchor on its lines (a removed block's on the old side)
      head.push(...r.md.add);
      base.push(...r.md.del);
      if (r.side === "head") {
        if (!firstHead) firstHead = r.from;
        lastHead = r.to;
      } else {
        if (!firstBase) firstBase = r.from;
        lastBase = r.to;
      }
      continue;
    }
    if (!isLine(r) || r.path !== path) continue;
    if (r.kind === "add") head.push(r.n);
    if (r.kind === "del") base.push(r.o);
    if (r.kind !== "del") {
      if (!firstHead) firstHead = r.n;
      lastHead = r.n;
    } else {
      if (!firstBase) firstBase = r.o;
      lastBase = r.o;
    }
  }
  // Comments anchor on the new side when the selection touches it, else on the old side (deleted lines).
  const comment: ComposerTarget | null = lastHead
    ? { path, side: "head", lineStart: firstHead, lineEnd: lastHead }
    : lastBase
      ? { path, side: "base", lineStart: firstBase, lineEnd: lastBase }
      : r0?.t === "file"
        ? { path, side: null, lineStart: null, lineEnd: null }
        : null;
  return { mark: head.length || base.length ? { path, head, base } : null, comment, endIndex: b };
}

export function currentFile(): string | null {
  const s = getState();
  const i = s.cursor ? nav.index.get(s.cursor) : undefined;
  if (i !== undefined) return nav.rows[i]?.path ?? null;
  const [a] = nav.visibleRange();
  return nav.rows[a]?.path ?? null;
}

/** Enter on the cursor row: expand gaps / collapsed files, toggle file collapse. */
export function activateRow() {
  const s = getState();
  const i = s.cursor ? nav.index.get(s.cursor) : undefined;
  if (i === undefined) return;
  const r = nav.rows[i];
  if (r.t === "gap") setState({ expandedGaps: new Set(s.expandedGaps).add(r.gapId) });
  else if (r.t === "note" && r.action === "expand") setState({ expandedForced: new Set(s.expandedForced).add(r.path) });
  else if (r.t === "reviewedBlock") setState({ hideReviewed: false });
  else if (r.t === "file") {
    const c = new Set(s.collapsed);
    if (c.has(r.path)) c.delete(r.path);
    else c.add(r.path);
    setState({ collapsed: c });
  }
}
