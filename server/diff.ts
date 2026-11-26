// Hunk parsing and the single line-mapping primitive everything else builds on.
//
// A "hunk" here is always a zero-context hunk (`-U0`): it says exactly which old lines were replaced by
// which new lines. From a list of such hunks we derive:
//   * which lines are part of the change (added / deleted sets), and
//   * a mapping between the two versions of a file (newLine -> oldLine, 0 when the line is new).
// The same mapping is used to carry review marks and comment anchors forward across revisions.

import { Git, LRU, NULL_SHA } from "./git.ts";

export interface Hunk {
  /** First old line touched (1-based). For pure insertions: the old line *after* which text was inserted. */
  oldStart: number;
  oldCount: number;
  newStart: number;
  newCount: number;
}

/** Normalised half-open ranges, 1-based: lines [oldFrom, oldFrom+oldCount) replaced by [newFrom, newFrom+newCount). */
export function hunkOldFrom(h: Hunk): number {
  return h.oldCount === 0 ? h.oldStart + 1 : h.oldStart;
}
export function hunkNewFrom(h: Hunk): number {
  return h.newCount === 0 ? h.newStart + 1 : h.newStart;
}

const HUNK_RE = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;

export function parseHunkHeader(line: string): Hunk | null {
  const m = HUNK_RE.exec(line);
  if (!m) return null;
  return {
    oldStart: Number(m[1]),
    oldCount: m[2] === undefined ? 1 : Number(m[2]),
    newStart: Number(m[3]),
    newCount: m[4] === undefined ? 1 : Number(m[4]),
  };
}

export interface PatchFile {
  oldBlob: string;
  newBlob: string;
  hunks: Hunk[];
  binary: boolean;
}

/**
 * Parse a multi-file `-U0 --full-index` patch. Files are keyed by "oldBlob..newBlob", which is unambiguous
 * and sidesteps path quoting entirely.
 */
export function parsePatch(text: string): Map<string, PatchFile> {
  const out = new Map<string, PatchFile>();
  let cur: PatchFile | null = null;
  for (const line of text.split("\n")) {
    if (line.startsWith("diff --git ")) {
      cur = null;
      continue;
    }
    if (line.startsWith("index ")) {
      const m = /^index ([0-9a-f]+)\.\.([0-9a-f]+)/.exec(line);
      if (m) {
        cur = { oldBlob: m[1], newBlob: m[2], hunks: [], binary: false };
        out.set(`${m[1]}..${m[2]}`, cur);
      }
      continue;
    }
    if (!cur) continue;
    if (line.startsWith("@@")) {
      const h = parseHunkHeader(line);
      if (h) cur.hunks.push(h);
    } else if (line.startsWith("Binary files ")) {
      cur.binary = true;
    }
  }
  return out;
}

export function countLines(text: string | null): number {
  if (!text) return 0;
  let n = 0;
  for (let i = 0; i < text.length; i++) if (text.charCodeAt(i) === 10) n++;
  if (text.charCodeAt(text.length - 1) !== 10) n++;
  return n;
}

/** newToOld[n] = old line for new line n (1-based), or 0 if the new line has no counterpart. */
export function newToOldMap(hunks: Hunk[], newCount: number): Int32Array {
  const map = new Int32Array(newCount + 1);
  let o = 1;
  let n = 1;
  for (const h of hunks) {
    const nf = hunkNewFrom(h);
    while (n < nf && n <= newCount) map[n++] = o++;
    n += h.newCount;
    o += h.oldCount;
  }
  while (n <= newCount) map[n++] = o++;
  return map;
}

/** oldToNew[o] = new line for old line o, or 0 if it was removed/replaced. */
export function oldToNewMap(hunks: Hunk[], oldCount: number): Int32Array {
  const map = new Int32Array(oldCount + 1);
  let o = 1;
  let n = 1;
  for (const h of hunks) {
    const of = hunkOldFrom(h);
    while (o < of && o <= oldCount) map[o++] = n++;
    n += h.newCount;
    o += h.oldCount;
  }
  while (o <= oldCount) map[o++] = n++;
  return map;
}

export function addedLines(hunks: Hunk[]): Set<number> {
  const s = new Set<number>();
  for (const h of hunks) {
    const f = hunkNewFrom(h);
    for (let i = 0; i < h.newCount; i++) s.add(f + i);
  }
  return s;
}

export function deletedLines(hunks: Hunk[]): Set<number> {
  const s = new Set<number>();
  for (const h of hunks) {
    const f = hunkOldFrom(h);
    for (let i = 0; i < h.oldCount; i++) s.add(f + i);
  }
  return s;
}

const pairCache = new LRU<string, Hunk[]>(50000);

/**
 * Zero-context hunks between two blobs (either may be null = file absent). Cached: blobs are immutable.
 * `ws` ignores whitespace-only changes (used for the semantic "hide whitespace" view).
 */
export async function blobHunks(git: Git, a: string | null, b: string | null, ws = false): Promise<Hunk[]> {
  const A = a && a !== NULL_SHA ? a : null;
  const B = b && b !== NULL_SHA ? b : null;
  if (A === B) return [];
  const key = `${git.dir}|${A}|${B}|${ws ? 1 : 0}`;
  const hit = pairCache.get(key);
  if (hit) return hit;
  let hunks: Hunk[];
  if (!A || !B) {
    const n = countLines(await git.blobText(A ?? B));
    hunks = n === 0 ? [] : [!A ? { oldStart: 0, oldCount: 0, newStart: 1, newCount: n } : { oldStart: 1, oldCount: n, newStart: 0, newCount: 0 }];
  } else {
    const args = ["diff", "--no-color", "--no-ext-diff", "-U0", "--histogram", "--full-index"];
    if (ws) args.push("-w", "--ignore-blank-lines");
    args.push(A, B);
    const out = await git.run(args, { allowFail: true });
    hunks = [];
    for (const line of out.split("\n")) {
      if (line.startsWith("@@")) {
        const h = parseHunkHeader(line);
        if (h) hunks.push(h);
      }
    }
  }
  pairCache.set(key, hunks);
  return hunks;
}

/** Map lines of blob `b` back to blob `a`. Identity when the blobs are equal. */
export async function mapNewToOld(git: Git, a: string | null, b: string | null): Promise<Int32Array> {
  const bText = await git.blobText(b);
  const nb = countLines(bText);
  if (a && a === b) {
    const id = new Int32Array(nb + 1);
    for (let i = 1; i <= nb; i++) id[i] = i;
    return id;
  }
  if (!a) return new Int32Array(nb + 1);
  return newToOldMap(await blobHunks(git, a, b), nb);
}

const primed = new LRU<string, Promise<void>>(512);

/**
 * Compute hunks for every blob pair that differs between two trees with ONE git process and seed the pair
 * cache. Carrying marks across a revision where an agent rewrote 1,000 files then costs one diff-tree instead
 * of 1,000 `git diff` spawns.
 */
export function primeTreePairs(git: Git, treeA: string, treeB: string): Promise<void> {
  if (treeA === treeB) return Promise.resolve();
  const key = `${git.dir}|${treeA}..${treeB}`;
  let p = primed.get(key);
  if (!p) {
    p = (async () => {
      const out = await git.run(["diff-tree", "-r", "-p", "-U0", "-M", "--full-index", "--histogram", "--no-color", "--no-ext-diff", treeA, treeB], { allowFail: true });
      for (const pf of parsePatch(out).values()) {
        if (/^0+$/.test(pf.oldBlob) || /^0+$/.test(pf.newBlob) || pf.binary) continue;
        const k = `${git.dir}|${pf.oldBlob}|${pf.newBlob}|0`;
        if (!pairCache.get(k)) pairCache.set(k, pf.hunks);
      }
    })();
    primed.set(key, p);
  }
  return p;
}
