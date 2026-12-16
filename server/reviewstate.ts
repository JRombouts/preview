// Review state: what has this reviewer already looked at, and what changed since?
//
// Model
// -----
// * A revision is an immutable snapshot (base commit, head tree). Every agent edit / refresh makes a new one.
// * A mark is an immutable event "lines L of blob B were reviewed (or seen) = true/false", recorded against the
//   blob the reviewer actually looked at. The state of a line in *any* revision is the latest mark whose lines
//   map onto it via the line-mapping primitive (diff between the mark's blob and the current blob). Content that
//   changed after review therefore loses its mark automatically, and content that is reverted to exactly what
//   was reviewed regains it.
// * A file's review *baseline* is the latest revision at which the file was 100% reviewed (a checkpoint), or
//   failing that the first revision at which the reviewer marked anything in it. Lines in the current change
//   that were not part of the change at the baseline are "new since your review".
// * Ghosts are lines you reviewed at the baseline that no longer exist: "removed since your review".
// * Only lines inside the current base..head change ever get a state, so upstream churn from a rebase never shows
//   up as "changed since review".

import { Git, splitLines } from "./git.ts";
import { Hunk, addedLines, blobHunks, deletedLines, hunkNewFrom, hunkOldFrom, mapNewToOld, primeTreePairs } from "./diff.ts";
import { ChangeSet, FileChange, computeChangeSet, renamesBetween } from "./changeset.ts";
import type { BaseWhy } from "./base.ts";

export interface RevisionRow {
  id: number;
  review_id: number;
  seq: number;
  base_commit: string;
  base_tree: string;
  head_commit: string | null;
  head_tree: string;
  snapshot_commit: string;
  cause: string;
  files: number;
  added: number;
  deleted: number;
  created_at: number;
  /** what it is against (see base.ts; null in revisions recorded before this was) */
  base_ref?: string | null;
  base_branch?: string | null;
  base_why?: BaseWhy | null;
}

export interface MarkRow {
  id: number;
  rev_seq: number;
  path: string;
  side: "head" | "base";
  blob: string;
  lines: string; // JSON ranges
  kind: "reviewed" | "seen";
  value: number;
  created_at: number;
}

interface LineState {
  reviewed: boolean;
  seen: boolean;
  /** true when the line was not part of the change at the reviewer's baseline */
  fresh: boolean;
}

interface Ghost {
  /** insert after this new-side line (0 = before first line) */
  after: number;
  lines: { line: number; text: string }[];
  fromRev: number;
}

export interface FileReviewState {
  head: Map<number, LineState>;
  base: Map<number, LineState>;
  baseline: number | null;
  checkpoint: number | null;
  ghosts: Ghost[];
}

export interface StateCtx {
  git: Git;
  revs: RevisionRow[];
  bySeq: Map<number, RevisionRow>;
  marks: MarkRow[];
  marksByPath: Map<string, MarkRow[]>;
  /** path -> sorted checkpoint revisions */
  checkpoints: Map<string, number[]>;
}

export function makeCtx(git: Git, revs: RevisionRow[], marks: MarkRow[], checkpoints: { path: string; rev_seq: number }[]): StateCtx {
  const marksByPath = new Map<string, MarkRow[]>();
  for (const m of marks) {
    let a = marksByPath.get(m.path);
    if (!a) marksByPath.set(m.path, (a = []));
    a.push(m);
  }
  const cps = new Map<string, number[]>();
  for (const c of checkpoints) {
    let a = cps.get(c.path);
    if (!a) cps.set(c.path, (a = []));
    a.push(c.rev_seq);
  }
  for (const a of cps.values()) a.sort((x, y) => x - y);
  return { git, revs, bySeq: new Map(revs.map((r) => [r.seq, r])), marks, marksByPath, checkpoints: cps };
}

function parseRanges(json: string): [number, number][] {
  try {
    return JSON.parse(json);
  } catch {
    return [];
  }
}

export function toRanges(lines: Iterable<number>): [number, number][] {
  const sorted = [...new Set(lines)].sort((a, b) => a - b);
  const out: [number, number][] = [];
  for (const l of sorted) {
    const last = out[out.length - 1];
    if (last && last[1] === l - 1) last[1] = l;
    else out.push([l, l]);
  }
  return out;
}

function inRanges(r: [number, number][], l: number): boolean {
  for (const [a, b] of r) if (l >= a && l <= b) return true;
  return false;
}

/** Path of the file (identified by its head path at `rev`) at revision `k`, following renames. */
export async function pathAt(ctx: StateCtx, rev: RevisionRow, k: RevisionRow, path: string): Promise<string> {
  if (k.seq === rev.seq) return path;
  if (k.seq < rev.seq) {
    const ren = await renamesBetween(ctx.git, k.head_tree, rev.head_tree);
    return ren.get(path) ?? path;
  }
  // k is later: find the new path whose old path is `path`
  const ren = await renamesBetween(ctx.git, rev.head_tree, k.head_tree);
  for (const [np, op] of ren) if (op === path) return np;
  return path;
}

/** All marks that concern this file, across revisions (following renames), in chronological order. */
async function marksForFile(ctx: StateCtx, rev: RevisionRow, path: string): Promise<MarkRow[]> {
  const seqs = new Set(ctx.marks.map((m) => m.rev_seq));
  const out: MarkRow[] = [];
  for (const s of seqs) {
    const k = ctx.bySeq.get(s);
    if (!k) continue;
    const pk = await pathAt(ctx, rev, k, path);
    for (const m of ctx.marksByPath.get(pk) ?? []) if (m.rev_seq === s) out.push(m);
  }
  out.sort((a, b) => a.created_at - b.created_at || a.id - b.id);
  return out;
}

/** Apply marks (chronologically) onto `lines` of `blob`. */
async function applyMarks(
  git: Git,
  marks: MarkRow[],
  side: "head" | "base",
  blob: string | null,
  lines: Iterable<number>,
): Promise<Map<number, { reviewed: boolean; seen: boolean }>> {
  const st = new Map<number, { reviewed: boolean; seen: boolean }>();
  const lineArr = [...lines];
  for (const l of lineArr) st.set(l, { reviewed: false, seen: false });
  if (!blob || !lineArr.length) return st;
  const relevant = marks.filter((m) => m.side === side);
  if (!relevant.length) return st;
  const maps = new Map<string, Int32Array>();
  for (const m of relevant) {
    let map = maps.get(m.blob);
    if (!map) maps.set(m.blob, (map = await mapNewToOld(git, m.blob, blob)));
    const ranges = parseRanges(m.lines);
    for (const l of lineArr) {
      const ml = map[l];
      if (ml && inRanges(ranges, ml)) {
        const s = st.get(l)!;
        if (m.kind === "reviewed") s.reviewed = !!m.value;
        else s.seen = !!m.value;
      }
    }
  }
  return st;
}

export function displayHunks(f: FileChange, ws: boolean): Hunk[] {
  return ws ? f.wsHunks : f.hunks;
}

/**
 * Full review state for one file of a revision.
 * `ws` selects which change lines count (whitespace-insensitive mode hides whitespace-only lines).
 */
export async function fileReviewState(ctx: StateCtx, rev: RevisionRow, f: FileChange, opts: { ws: boolean; ghosts?: boolean }): Promise<FileReviewState> {
  const hunks = displayHunks(f, opts.ws);
  const add = addedLines(hunks);
  const del = deletedLines(hunks);
  const marks = await marksForFile(ctx, rev, f.path);
  const head = await applyMarks(ctx.git, marks, "head", f.newBlob, add);
  const base = await applyMarks(ctx.git, marks, "base", f.oldBlob, del);

  const cps = ctx.checkpoints.get(f.path) ?? [];
  const checkpoint = [...cps].reverse().find((s) => s <= rev.seq) ?? null;
  let baseline: number | null = checkpoint;
  if (baseline === null) {
    const firstReviewed = marks.find((m) => m.kind === "reviewed" && m.value);
    if (firstReviewed) baseline = Math.min(firstReviewed.rev_seq, rev.seq);
  }

  const result: FileReviewState = { head: new Map(), base: new Map(), baseline, checkpoint, ghosts: [] };
  const fill = (target: Map<number, LineState>, src: Map<number, { reviewed: boolean; seen: boolean }>) => {
    for (const [l, s] of src) target.set(l, { ...s, fresh: false });
  };
  fill(result.head, head);
  fill(result.base, base);
  if (baseline === null || baseline === rev.seq) return result;

  const revK = ctx.bySeq.get(baseline);
  if (!revK) return result;
  const pk = await pathAt(ctx, rev, revK, f.path);
  const csK: ChangeSet = await computeChangeSet(ctx.git, revK.base_tree, revK.head_tree);
  const fK = csK.byPath.get(pk);
  const hunksK = fK ? displayHunks(fK, opts.ws) : [];
  const addK = addedLines(hunksK);
  const delK = deletedLines(hunksK);

  const headMap = await mapNewToOld(ctx.git, fK?.newBlob ?? null, f.newBlob);
  for (const [l, s] of result.head) {
    if (s.reviewed) continue;
    const ml = headMap[l];
    s.fresh = !(ml && addK.has(ml));
  }
  const baseMap = await mapNewToOld(ctx.git, fK?.oldBlob ?? null, f.oldBlob);
  for (const [l, s] of result.base) {
    if (s.reviewed) continue;
    const ml = baseMap[l];
    s.fresh = !(ml && delK.has(ml));
  }

  if (opts.ghosts && fK?.newBlob && fK.newBlob !== f.newBlob) {
    // Lines you reviewed at the baseline that have since been removed or rewritten.
    const reviewedAtK = await applyMarks(ctx.git, marks, "head", fK.newBlob, addK);
    const inter = await blobHunks(ctx.git, fK.newBlob, f.newBlob, opts.ws);
    const kLines = splitLines(await ctx.git.blobText(fK.newBlob));
    for (const h of inter) {
      if (!h.oldCount) continue;
      const of = hunkOldFrom(h);
      const lines: Ghost["lines"] = [];
      for (let i = 0; i < h.oldCount; i++) {
        const ol = of + i;
        if (reviewedAtK.get(ol)?.reviewed) lines.push({ line: ol, text: kLines[ol - 1] ?? "" });
      }
      if (lines.length) result.ghosts.push({ after: hunkNewFrom(h) - 1, lines, fromRev: baseline });
    }
  }
  return result;
}

/**
 * Interdiff between two revisions of a file (head_a -> head_b), keeping only hunks that touch the change
 * (lines that differ from base at either revision). This filters out upstream churn after a rebase.
 */
export async function interdiffHunks(ctx: StateCtx, fa: FileChange | undefined, fb: FileChange | undefined, ws: boolean): Promise<Hunk[]> {
  const oldBlob = fa?.newBlob ?? null;
  const newBlob = fb?.newBlob ?? null;
  const all = await blobHunks(ctx.git, oldBlob, newBlob, ws);
  const addA = fa ? addedLines(displayHunks(fa, ws)) : new Set<number>();
  const addB = fb ? addedLines(displayHunks(fb, ws)) : new Set<number>();
  if (!fa || !fb) return all;
  return all.filter((h) => {
    const of = hunkOldFrom(h);
    const nf = hunkNewFrom(h);
    for (let i = 0; i < h.oldCount; i++) if (addA.has(of + i)) return true;
    for (let i = 0; i < h.newCount; i++) if (addB.has(nf + i)) return true;
    return false;
  });
}

export interface FileSummary {
  total: number;
  reviewed: number;
  fresh: number;
  seen: number;
}

export function summarize(s: FileReviewState): FileSummary {
  const out: FileSummary = { total: 0, reviewed: 0, fresh: 0, seen: 0 };
  for (const m of [s.head, s.base])
    for (const v of m.values()) {
      out.total++;
      if (v.reviewed) out.reviewed++;
      else if (v.fresh) out.fresh++;
      if (v.seen && !v.reviewed) out.seen++;
    }
  return out;
}

/** Seed line-map caches for every revision that holds marks or checkpoints, relative to `rev` (bulk, one git call each). */
export async function primeForRevision(ctx: StateCtx, rev: RevisionRow): Promise<void> {
  const seqs = new Set<number>(ctx.marks.map((m) => m.rev_seq));
  for (const cps of ctx.checkpoints.values()) for (const c of cps) seqs.add(c);
  const jobs: Promise<void>[] = [];
  for (const s of seqs) {
    const k = ctx.bySeq.get(s);
    if (!k || k.seq === rev.seq) continue;
    jobs.push(primeTreePairs(ctx.git, k.head_tree, rev.head_tree), primeTreePairs(ctx.git, k.base_tree, rev.base_tree));
  }
  await Promise.all(jobs);
}
