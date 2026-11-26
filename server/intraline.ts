// Intra-line ("word") diffs: within each hunk, pair removed lines with the added lines they most likely
// became, then diff the token sequences so only the changed tokens are emphasised.

import { diffArrays } from "diff";
import { Hunk, hunkNewFrom, hunkOldFrom } from "./diff.ts";

export type Ranges = [number, number][];

export interface IntraResult {
  /** new line -> char ranges changed */
  added: Map<number, Ranges>;
  /** old line -> char ranges changed */
  deleted: Map<number, Ranges>;
  /** old line -> paired new line */
  pairs: Map<number, number>;
}

const TOKEN = /[A-Za-z0-9_]+|\s+|./gu;

function tokenize(s: string): string[] {
  return s.match(TOKEN) ?? [];
}

function similarity(a: string, b: string): number {
  const ta = a.trim();
  const tb = b.trim();
  if (!ta && !tb) return 1;
  if (!ta || !tb) return 0;
  if (ta === tb) return 1;
  // Dice coefficient on character bigrams: cheap and robust for "same line, small edit".
  const grams = new Map<string, number>();
  for (let i = 0; i < ta.length - 1; i++) {
    const g = ta.slice(i, i + 2);
    grams.set(g, (grams.get(g) ?? 0) + 1);
  }
  let hits = 0;
  for (let i = 0; i < tb.length - 1; i++) {
    const g = tb.slice(i, i + 2);
    const c = grams.get(g);
    if (c) {
      hits++;
      grams.set(g, c - 1);
    }
  }
  return (2 * hits) / Math.max(1, ta.length - 1 + tb.length - 1);
}

const MIN_SIM = 0.45;

/** Order-preserving alignment of removed vs added lines maximising total similarity (small DP). */
function align(dels: string[], adds: string[]): [number, number][] {
  const n = dels.length;
  const m = adds.length;
  if (n === 0 || m === 0) return [];
  if (n * m > 2500) {
    // Too big for DP: positional pairing where similar enough.
    const out: [number, number][] = [];
    for (let i = 0; i < Math.min(n, m); i++) if (similarity(dels[i], adds[i]) >= MIN_SIM) out.push([i, i]);
    return out;
  }
  const sim: number[][] = dels.map((d) => adds.map((a) => similarity(d, a)));
  const dp: number[][] = Array.from({ length: n + 1 }, () => new Array(m + 1).fill(0));
  for (let i = n - 1; i >= 0; i--)
    for (let j = m - 1; j >= 0; j--) {
      const s = sim[i][j] >= MIN_SIM ? sim[i][j] + dp[i + 1][j + 1] : -1;
      dp[i][j] = Math.max(dp[i + 1][j], dp[i][j + 1], s);
    }
  const out: [number, number][] = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (sim[i][j] >= MIN_SIM && dp[i][j] === sim[i][j] + dp[i + 1][j + 1]) {
      out.push([i, j]);
      i++;
      j++;
    } else if (dp[i][j] === dp[i + 1][j]) i++;
    else j++;
  }
  return out;
}

function tokenDiff(a: string, b: string): { a: Ranges; b: Ranges } {
  const ta = tokenize(a);
  const tb = tokenize(b);
  const parts = diffArrays(ta, tb);
  const ra: Ranges = [];
  const rb: Ranges = [];
  let pa = 0;
  let pb = 0;
  for (const p of parts) {
    const len = (p.value as string[]).reduce((s, t) => s + t.length, 0);
    if (p.added) {
      push(rb, pb, pb + len);
      pb += len;
    } else if (p.removed) {
      push(ra, pa, pa + len);
      pa += len;
    } else {
      pa += len;
      pb += len;
    }
  }
  return { a: ra, b: rb };
}

function push(r: Ranges, s: number, e: number) {
  if (s === e) return;
  const last = r[r.length - 1];
  if (last && last[1] === s) last[1] = e;
  else r.push([s, e]);
}

export function intraline(hunks: Hunk[], oldLines: string[], newLines: string[]): IntraResult {
  const res: IntraResult = { added: new Map(), deleted: new Map(), pairs: new Map() };
  for (const h of hunks) {
    if (!h.oldCount || !h.newCount) continue;
    const of = hunkOldFrom(h);
    const nf = hunkNewFrom(h);
    const dels = oldLines.slice(of - 1, of - 1 + h.oldCount);
    const adds = newLines.slice(nf - 1, nf - 1 + h.newCount);
    for (const [i, j] of align(dels, adds)) {
      const d = tokenDiff(dels[i], adds[j]);
      const o = of + i;
      const n = nf + j;
      res.pairs.set(o, n);
      // Only emphasise when part of the line is unchanged; a fully rewritten line needs no emphasis.
      const covA = d.a.reduce((s, [x, y]) => s + y - x, 0);
      const covB = d.b.reduce((s, [x, y]) => s + y - x, 0);
      if (covA < dels[i].length || covB < adds[j].length) {
        res.deleted.set(o, d.a);
        res.added.set(n, d.b);
      }
    }
  }
  return res;
}
