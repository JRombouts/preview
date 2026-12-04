// Markdown files shown rendered: the top-level blocks (paragraphs, headings, lists, tables, code…) of the old and the
// new version, which lines each block covers, and how each changed. "Changed" comes from the line diff that review
// progress is counted on, so every added or deleted line belongs to exactly one block row: marking the rows reviewed
// marks exactly the file's changed lines. Pure: no DOM, no store (tested under node).

import { Lexer, type Token } from "marked";
import type { Hunk } from "./types";

export function isMarkdown(path: string | null | undefined): boolean {
  return !!path && /\.(md|markdown|mdown|mkd)$/i.test(path);
}

/** A run of top-level tokens shown as one block, and the lines (1-based, inclusive) they cover. */
export interface SrcBlock {
  toks: Token[];
  from: number;
  to: number;
  /** lowercased words, for pairing old and new blocks */
  words: string[];
}

export interface MdRow {
  kind: "ctx" | "add" | "mod" | "del";
  /** the new version's block (ctx, add, mod) and the old version's (mod, del) */
  neu: SrcBlock | null;
  old: SrcBlock | null;
  /** changed lines this row stands for: added (new side) and deleted (old side) */
  add: number[];
  del: number[];
}

const INVISIBLE = new Set(["space", "def"]);
const isComment = (t: Token) => t.type === "html" && /^\s*<!--[\s\S]*-->\s*$/.test(t.raw);
const OPENERS = /<(details|div|section|table|blockquote|figure|picture|center|p|ul|ol|dl)\b[^>]*>/gi;
const CLOSERS = /<\/(details|div|section|table|blockquote|figure|picture|center|p|ul|ol|dl)\s*>/gi;

function htmlBalance(raw: string): number {
  return (raw.match(OPENERS)?.length ?? 0) - (raw.match(CLOSERS)?.length ?? 0);
}

/**
 * The blocks of a Markdown text given as lines. Null when the tokens don't reproduce the text exactly (then line
 * numbers can't be trusted, and the file is shown as source).
 */
export function lexBlocks(raw: string[]): SrcBlock[] | null {
  // Windows line endings: the lexer drops the \r, so drop it here too (the line count stays the same)
  const lines = raw.map((l) => (l.endsWith("\r") ? l.slice(0, -1) : l));
  const text = lines.join("\n");
  let toks: Token[];
  try {
    toks = new Lexer({ gfm: true }).lex(text) as unknown as Token[];
  } catch {
    return null;
  }
  if (toks.map((t) => t.raw).join("") !== text) return null;
  // line of each character offset where a line starts
  const starts: number[] = [];
  let off = 0;
  for (const l of lines) {
    starts.push(off);
    off += l.length + 1;
  }
  // each line belongs to the token holding its first character
  const lineTok: number[] = new Array(lines.length);
  let ti = 0;
  let tEnd = toks.length ? toks[0].raw.length : 0;
  let tStart = 0;
  for (let k = 0; k < lines.length; k++) {
    const s = starts[k];
    while (ti < toks.length - 1 && s >= tEnd) {
      ti++;
      tStart = tEnd;
      tEnd += toks[ti].raw.length;
    }
    void tStart;
    lineTok[k] = ti;
  }
  // group: visible tokens start blocks; raw HTML that opens a tag runs until it is closed; invisible tokens (blank
  // lines, link definitions, comments) join the block before them (or the first block)
  const groupOf: number[] = new Array(toks.length);
  const groups: { toks: number[] }[] = [];
  let open = 0;
  for (let i = 0; i < toks.length; i++) {
    const t = toks[i];
    const invisible = INVISIBLE.has(t.type) || isComment(t);
    if (open > 0 || (invisible && groups.length)) {
      groups[groups.length - 1].toks.push(i);
    } else {
      groups.push({ toks: [i] });
    }
    groupOf[i] = groups.length - 1;
    if (t.type === "html") open = Math.max(0, open + htmlBalance(t.raw));
  }
  // a text that starts with blank lines: they joined a group of their own; fold it into the next one
  if (groups.length > 1 && groups[0].toks.every((i) => INVISIBLE.has(toks[i].type) || isComment(toks[i]))) {
    groups[1].toks.unshift(...groups[0].toks);
    for (const i of groups[0].toks) groupOf[i] = 1;
    groups.shift();
    for (let i = 0; i < groupOf.length; i++) groupOf[i] = Math.max(0, groupOf[i] - 1);
  }
  const out: SrcBlock[] = groups.map((g) => ({ toks: g.toks.map((i) => toks[i]), from: 0, to: 0, words: [] }));
  for (let k = 0; k < lines.length; k++) {
    const b = out[groupOf[lineTok[k]]];
    if (!b) continue;
    if (!b.from) b.from = k + 1;
    b.to = k + 1;
  }
  for (const b of out)
    b.words =
      b.toks
        .map((t) => t.raw)
        .join(" ")
        .toLowerCase()
        .match(/[\p{L}\p{N}_]+/gu) ?? [];
  return out.filter((b) => b.from > 0);
}

const newFrom = (h: Hunk) => (h.newCount === 0 ? h.newStart + 1 : h.newStart);
const oldFrom = (h: Hunk) => (h.oldCount === 0 ? h.oldStart + 1 : h.oldStart);

/** Similarity of two blocks' words (0..1): shared words over all words. */
function similarity(a: string[], b: string[]): number {
  if (!a.length && !b.length) return 1;
  const count = new Map<string, number>();
  for (const w of a) count.set(w, (count.get(w) ?? 0) + 1);
  let common = 0;
  for (const w of b) {
    const c = count.get(w);
    if (c) {
      common++;
      count.set(w, c - 1);
    }
  }
  return (2 * common) / (a.length + b.length);
}

const typeOf = (b: SrcBlock) => b.toks.find((t) => !INVISIBLE.has(t.type))?.type ?? "space";

/**
 * The rows of a rendered Markdown file: its new version's blocks in order, changed ones paired with the old blocks
 * they replace (shown with word-level changes), and old blocks that are gone placed where they were.
 */
export function mdRows(oldLines: string[], newLines: string[], hunks: Hunk[]): MdRow[] | null {
  const nb = lexBlocks(newLines);
  const ob = oldLines.length ? lexBlocks(oldLines) : [];
  if (!nb || !ob) return null;

  const added = new Set<number>();
  const deleted = new Set<number>();
  for (const h of hunks) {
    for (let i = 0; i < h.newCount; i++) added.add(newFrom(h) + i);
    for (let i = 0; i < h.oldCount; i++) deleted.add(oldFrom(h) + i);
  }
  const sorted = [...hunks].sort((a, b) => a.newStart - b.newStart);
  /** an unchanged new line's old line number, or (for a changed line) where it would be */
  const oldOf = (n: number) => {
    let delta = 0;
    for (const h of sorted) {
      const end = h.newCount === 0 ? h.newStart : newFrom(h) + h.newCount - 1;
      if (end < n) delta += h.oldCount - h.newCount;
    }
    return n + delta;
  };
  const newOf = (o: number) => {
    let delta = 0;
    for (const h of sorted) {
      const end = h.oldCount === 0 ? h.oldStart : oldFrom(h) + h.oldCount - 1;
      if (end < o) delta += h.newCount - h.oldCount;
    }
    return o + delta;
  };
  const blockAt = (blocks: SrcBlock[], line: number) => {
    let lo = 0;
    let hi = blocks.length - 1;
    while (lo <= hi) {
      const m = (lo + hi) >> 1;
      if (blocks[m].to < line) lo = m + 1;
      else if (blocks[m].from > line) hi = m - 1;
      else return m;
    }
    return -1;
  };

  // which blocks change together: the blocks a hunk touches on either side, and the blocks a changed block's
  // unchanged lines come from (an item added to a list changes the old list, not a new one)
  const N = nb.length;
  const parent = Array.from({ length: N + ob.length }, (_, i) => i);
  const find = (x: number): number => (parent[x] === x ? x : (parent[x] = find(parent[x])));
  const union = (a: number, b: number) => {
    const ra = find(a);
    const rb = find(b);
    if (ra !== rb) parent[ra] = rb;
  };
  const touched = new Set<number>(); // node ids (new: i, old: N + j)
  for (const h of hunks) {
    const nodes: number[] = [];
    for (let i = 0; i < h.newCount; i++) {
      const b = blockAt(nb, newFrom(h) + i);
      if (b >= 0) nodes.push(b);
    }
    for (let i = 0; i < h.oldCount; i++) {
      const b = blockAt(ob, oldFrom(h) + i);
      if (b >= 0) nodes.push(N + b);
    }
    for (const x of nodes) {
      touched.add(x);
      union(x, nodes[0]);
    }
  }
  for (const x of [...touched]) {
    if (x < N) {
      for (let n = nb[x].from; n <= nb[x].to; n++)
        if (!added.has(n)) {
          const o = blockAt(ob, oldOf(n));
          if (o >= 0) union(x, N + o);
        }
    } else {
      const b = ob[x - N];
      for (let o = b.from; o <= b.to; o++)
        if (!deleted.has(o)) {
          const n = blockAt(nb, newOf(o));
          if (n >= 0) union(x, n);
        }
    }
  }
  const linesIn = (set: Set<number>, b: SrcBlock | null) => {
    const out: number[] = [];
    if (b) for (let k = b.from; k <= b.to; k++) if (set.has(k)) out.push(k);
    return out;
  };

  // pair each group's new blocks with its old blocks, in order, by similarity
  const groups = new Map<number, { news: number[]; olds: number[] }>();
  const touchedRoots = new Set([...touched].map(find));
  for (let i = 0; i < N + ob.length; i++) {
    const r = find(i);
    if (!touchedRoots.has(r)) continue;
    let g = groups.get(r);
    if (!g) groups.set(r, (g = { news: [], olds: [] }));
    if (i < N) g.news.push(i);
    else g.olds.push(i - N);
  }
  const pairOfNew = new Map<number, number>();
  const groupOfNew = new Map<number, number>();
  for (const [key, g] of groups) {
    let j = 0;
    for (const [q, n] of g.news.entries()) {
      groupOfNew.set(n, key);
      let best = -1;
      let bestSim = 0;
      for (let k = j; k < g.olds.length; k++) {
        const o = g.olds[k];
        if (typeOf(ob[o]) !== typeOf(nb[n])) continue;
        const s = similarity(ob[o].words, nb[n].words);
        if (s > bestSim) {
          bestSim = s;
          best = k;
        }
      }
      const alone = g.news.length === 1 && g.olds.length === 1 && best === 0;
      if (best >= 0 && (bestSim >= 0.3 || alone)) {
        pairOfNew.set(n, g.olds[best]);
        j = best + 1;
      } else if (j < g.olds.length && typeOf(ob[g.olds[j]]) === typeOf(nb[n])) {
        // nothing alike: a heading still replaces the next heading of the same level, and when as many blocks
        // replace as many, each replaces the one in its place ("# review" -> "# preview" is a reworded title)
        const headingLevel = (b: SrcBlock) => (b.toks.find((t) => t.type === "heading") as { depth?: number } | undefined)?.depth;
        const o = g.olds[j];
        const sameHeading = typeOf(nb[n]) === "heading" && headingLevel(ob[o]) === headingLevel(nb[n]);
        const inPlace = g.news.length === g.olds.length && q === j;
        if (sameHeading || inPlace) {
          pairOfNew.set(n, o);
          j++;
        }
      }
    }
  }
  const paired = new Set(pairOfNew.values());

  // old blocks that are gone (not paired, with deleted lines), placed before the new block that follows them
  const goneBefore = new Map<number, number[]>(); // new block index (N = at the end) -> old blocks
  const emitted = new Set<number>();
  for (const [, g] of groups)
    for (const o of g.olds) {
      if (paired.has(o) || !linesIn(deleted, ob[o]).length) continue;
      // before the first new block of the group that comes after it in old order, else by position
      const later = g.news.find((n) => {
        const p = pairOfNew.get(n);
        return p !== undefined && p > o;
      });
      let at = later;
      if (at === undefined) {
        const pos = newOf(ob[o].from);
        at = nb.findIndex((b) => b.from >= pos);
        if (at < 0) at = N;
        // keep it after the group's new blocks that come before it
        const lastNewBefore = g.news.filter((n) => {
          const p = pairOfNew.get(n);
          return p !== undefined && p < o;
        });
        if (lastNewBefore.length) at = Math.max(at, lastNewBefore[lastNewBefore.length - 1] + 1);
      }
      let a = goneBefore.get(at);
      if (!a) goneBefore.set(at, (a = []));
      a.push(o);
    }

  const rows: MdRow[] = [];
  const pushGone = (at: number) => {
    for (const o of (goneBefore.get(at) ?? []).sort((a, b) => a - b)) {
      if (emitted.has(o)) continue;
      emitted.add(o);
      rows.push({ kind: "del", neu: null, old: ob[o], add: [], del: linesIn(deleted, ob[o]) });
    }
  };
  for (let i = 0; i < N; i++) {
    pushGone(i);
    const b = nb[i];
    const add = linesIn(added, b);
    const p = pairOfNew.get(i);
    const old = p !== undefined ? ob[p] : null;
    const del = linesIn(deleted, old);
    const kind: MdRow["kind"] = !groupOfNew.has(i) ? "ctx" : old ? (add.length || del.length ? "mod" : "ctx") : add.length ? "add" : "ctx";
    rows.push({ kind, neu: b, old: kind === "mod" || kind === "ctx" ? old : null, add, del });
  }
  pushGone(N);
  return rows;
}
