// Change-set computation: base tree vs head tree, computed once per (base, head) pair and cached.
//
// Beyond plain hunks we derive the "semantic" layers that make big diffs readable:
//   * whitespace-insensitive hunks (lines that only changed in whitespace are flagged, or hidden),
//   * moved blocks (deleted somewhere, added elsewhere -- possibly re-indented, possibly another file),
//   * generated / vendored / lock files (collapsed and excluded from review progress by default),
//   * intra-line token diffs (computed lazily per file, see intraline.ts).

import { Git, LRU, NULL_SHA, splitLines } from "./git.ts";
import { Hunk, addedLines, deletedLines, hunkNewFrom, hunkOldFrom, parsePatch } from "./diff.ts";

type FileStatus = "A" | "M" | "D" | "R" | "C" | "T";

export interface FileChange {
  path: string;
  oldPath: string;
  status: FileStatus;
  similarity: number | null;
  oldBlob: string | null;
  newBlob: string | null;
  oldMode: string;
  newMode: string;
  binary: boolean;
  /** a submodule: a pointer to a commit of another repository (oldBlob/newBlob are those commits), no lines */
  submodule: boolean;
  hunks: Hunk[];
  wsHunks: Hunk[];
  added: number;
  deleted: number;
  /** Lines changed only in whitespace (normal mode); both sides. */
  wsOnlyAdded: number;
  wsOnlyDeleted: number;
  generated: boolean;
  large: boolean;
}

interface MovedRef {
  path: string;
  line: number;
  /** true when the moved text also changed whitespace/indentation */
  ws: boolean;
  /** id of the moved block (pairs both sides) */
  block: number;
}

export interface ChangeSet {
  key: string;
  baseTree: string;
  headTree: string;
  files: FileChange[];
  byPath: Map<string, FileChange>;
  /** moved lines, keyed by the file's (new) path: line -> ref. Added side uses new line numbers, deleted side old ones. */
  movedAdded: Map<string, Map<number, MovedRef>>;
  movedDeleted: Map<string, Map<number, MovedRef>>;
  moveBlocks: number;
}

const LARGE_LINES = 4000;

const GENERATED_PATTERNS: RegExp[] = [
  /(^|\/)(package-lock\.json|npm-shrinkwrap\.json|yarn\.lock|pnpm-lock\.yaml|bun\.lockb?|Cargo\.lock|Gemfile\.lock|poetry\.lock|uv\.lock|Pipfile\.lock|composer\.lock|go\.sum|flake\.lock|mix\.lock|pubspec\.lock|Podfile\.lock|packages\.lock\.json)$/,
  /\.min\.(js|css)$/,
  /\.(map|snap)$/,
  /(^|\/)(dist|build|vendor|node_modules|third_party|__generated__|generated)\//,
  /\.(pb|pb\.gw)\.go$/,
  /_pb2(_grpc)?\.py$/,
  /\.generated\.\w+$/,
  /\.g\.dart$/,
];

function looksGenerated(path: string): boolean {
  return GENERATED_PATTERNS.some((re) => re.test(path));
}

const cache = new LRU<string, Promise<ChangeSet>>(64);

export function computeChangeSet(git: Git, baseTree: string, headTree: string, headCommitForAttrs?: string): Promise<ChangeSet> {
  const key = `${git.dir}|${baseTree}..${headTree}`;
  let p = cache.get(key);
  if (!p) {
    p = build(git, baseTree, headTree, headCommitForAttrs).catch((e) => {
      cache.set(key, undefined as never);
      throw e;
    });
    cache.set(key, p);
  }
  return p;
}

async function build(git: Git, baseTree: string, headTree: string, attrSource?: string): Promise<ChangeSet> {
  const common = ["diff-tree", "-r", "--no-color", "--no-ext-diff", "-M", "--histogram"];
  const [raw, patch, wsPatch] = await Promise.all([
    git.run([...common, "-z", "--raw", "--no-abbrev", baseTree, headTree]),
    git.run([...common, "-p", "-U0", "--full-index", baseTree, headTree]),
    git.run([...common, "-p", "-U0", "--full-index", "-w", "--ignore-blank-lines", baseTree, headTree]),
  ]);
  const patches = parsePatch(patch);
  const wsPatches = parsePatch(wsPatch);

  const files: FileChange[] = [];
  const parts = raw.split("\0");
  for (let i = 0; i < parts.length;) {
    const meta = parts[i];
    if (!meta || !meta.startsWith(":")) {
      i++;
      continue;
    }
    const [oldMode, newMode, oldSha, newSha, statusRaw] = meta.slice(1).split(" ");
    const status = statusRaw[0] as FileStatus;
    const similarity = statusRaw.length > 1 ? Number(statusRaw.slice(1)) : null;
    let oldPath = parts[i + 1];
    let newPath = oldPath;
    i += 2;
    if (status === "R" || status === "C") {
      newPath = parts[i];
      i++;
    }
    const oldBlob = oldSha === NULL_SHA ? null : oldSha;
    const newBlob = newSha === NULL_SHA ? null : newSha;
    const short = (s: string | null, n: number) => (s ? s : "0".repeat(n));
    const pkey = `${short(oldBlob, 40)}..${short(newBlob, 40)}`;
    const pf = patches.get(pkey) ?? findLoose(patches, oldBlob, newBlob);
    const wf = wsPatches.get(pkey) ?? findLoose(wsPatches, oldBlob, newBlob);
    const isSubmodule = oldMode === "160000" || newMode === "160000";
    // a submodule's "Subproject commit <id>" line is not code to review or read
    const hunks = isSubmodule ? [] : (pf?.hunks ?? []);
    const wsHunks = isSubmodule ? [] : (wf?.hunks ?? (pf ? [] : hunks));
    const add = addedLines(hunks);
    const del = deletedLines(hunks);
    const wsAdd = addedLines(wsHunks);
    const wsDel = deletedLines(wsHunks);
    let wsOnlyAdded = 0;
    let wsOnlyDeleted = 0;
    for (const l of add) if (!wsAdd.has(l)) wsOnlyAdded++;
    for (const l of del) if (!wsDel.has(l)) wsOnlyDeleted++;
    files.push({
      path: newPath,
      oldPath,
      status,
      similarity,
      oldBlob: status === "A" ? null : oldBlob,
      newBlob: status === "D" ? null : newBlob,
      oldMode,
      newMode,
      binary: !!pf?.binary || isSubmodule,
      submodule: isSubmodule,
      hunks,
      wsHunks,
      added: add.size,
      deleted: del.size,
      wsOnlyAdded,
      wsOnlyDeleted,
      generated: looksGenerated(newPath),
      large: add.size + del.size > LARGE_LINES,
    });
  }

  await markGeneratedByAttributes(git, files, attrSource);
  files.sort((a, b) => comparePaths(a.path, b.path));

  const cs: ChangeSet = {
    key: `${baseTree}..${headTree}`,
    baseTree,
    headTree,
    files,
    byPath: new Map(files.map((f) => [f.path, f])),
    movedAdded: new Map(),
    movedDeleted: new Map(),
    moveBlocks: 0,
  };
  await detectMoves(git, cs);
  return cs;
}

function findLoose(patches: Map<string, { oldBlob: string; newBlob: string; hunks: Hunk[]; binary: boolean }>, a: string | null, b: string | null) {
  // New/deleted files print a 40-zero sha on one side; handle any formatting differences defensively.
  for (const p of patches.values()) {
    const oa = /^0+$/.test(p.oldBlob) ? null : p.oldBlob;
    const nb = /^0+$/.test(p.newBlob) ? null : p.newBlob;
    if (oa === a && nb === b) return p;
  }
  return undefined;
}

const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });

/** Directory-first, then natural name order (file2 < file10): matches how people read a tree. */
function comparePaths(a: string, b: string): number {
  const as = a.split("/");
  const bs = b.split("/");
  const n = Math.min(as.length, bs.length);
  for (let i = 0; i < n; i++) {
    const aDir = i < as.length - 1;
    const bDir = i < bs.length - 1;
    if (as[i] !== bs[i]) {
      if (aDir !== bDir) return aDir ? -1 : 1;
      return collator.compare(as[i], bs[i]);
    }
  }
  return as.length - bs.length;
}

async function markGeneratedByAttributes(git: Git, files: FileChange[], source?: string) {
  if (!files.length || !source) return;
  const input = files.map((f) => f.path).join("\0") + "\0";
  const out = await git.tryRun(["check-attr", "-z", `--source=${source}`, "--stdin", "linguist-generated", "linguist-vendored"], { input });
  if (!out) return;
  const parts = out.split("\0");
  const flagged = new Map<string, boolean>();
  for (let i = 0; i + 2 < parts.length; i += 3) {
    const [p, , val] = [parts[i], parts[i + 1], parts[i + 2]];
    if (val === "set" || val === "true") flagged.set(p, true);
    else if ((val === "unset" || val === "false") && !flagged.has(p)) flagged.set(p, false);
  }
  for (const f of files) {
    const v = flagged.get(f.path);
    if (v !== undefined) f.generated = v;
  }
}

// ---------------------------------------------------------------------------------------------------------
// Move detection

const TRIVIAL = /^[\s{}()[\];,]*$|^(else|end|fi|done|return;?|break;?|continue;?|pass|\*\/|\/\*\*?|#|\/\/)$/;

function norm(line: string): string {
  return line.trim().replace(/\s+/g, " ");
}

function isTrivial(n: string): boolean {
  return n.length < 4 || TRIVIAL.test(n);
}

const MAX_MOVE_LINES = 200_000;
const MIN_MOVE_NONTRIVIAL = 3;

async function detectMoves(git: Git, cs: ChangeSet) {
  const eligible = cs.files.filter((f) => !f.binary && !f.generated && !f.large);
  let total = 0;
  for (const f of eligible) total += f.added + f.deleted;
  if (total > MAX_MOVE_LINES) return;

  interface Side {
    f: FileChange;
    lines: string[];
    norms: string[];
    changed: Set<number>;
    hunkOf: Map<number, number>;
  }
  const delSides: Side[] = [];
  const addSides: Side[] = [];
  await Promise.all(
    eligible.map(async (f) => {
      if (f.deleted) {
        const lines = splitLines(await git.blobText(f.oldBlob));
        const hunkOf = new Map<number, number>();
        f.hunks.forEach((h, hi) => {
          for (let i = 0; i < h.oldCount; i++) hunkOf.set(hunkOldFrom(h) + i, hi);
        });
        delSides.push({ f, lines, norms: lines.map(norm), changed: deletedLines(f.hunks), hunkOf });
      }
      if (f.added) {
        const lines = splitLines(await git.blobText(f.newBlob));
        const hunkOf = new Map<number, number>();
        f.hunks.forEach((h, hi) => {
          for (let i = 0; i < h.newCount; i++) hunkOf.set(hunkNewFrom(h) + i, hi);
        });
        addSides.push({ f, lines, norms: lines.map(norm), changed: addedLines(f.hunks), hunkOf });
      }
    }),
  );

  const index = new Map<string, { s: Side; line: number }[]>();
  for (const s of delSides) {
    for (const l of s.changed) {
      const n = s.norms[l - 1];
      if (n === undefined || isTrivial(n)) continue;
      let arr = index.get(n);
      if (!arr) index.set(n, (arr = []));
      if (arr.length < 16) arr.push({ s, line: l });
    }
  }
  if (!index.size) return;

  const usedDel = new Map<Side, Set<number>>();
  let block = 0;
  for (const a of addSides) {
    const sorted = [...a.changed].sort((x, y) => x - y);
    for (let idx = 0; idx < sorted.length; idx++) {
      const start = sorted[idx];
      const n0 = a.norms[start - 1];
      if (n0 === undefined || isTrivial(n0)) continue;
      const cands = index.get(n0);
      if (!cands) continue;
      let best: { s: Side; line: number; len: number; nontrivial: number } | null = null;
      for (const c of cands) {
        const used = usedDel.get(c.s);
        if (used?.has(c.line)) continue;
        // Same file and same hunk position = an in-place edit (e.g. re-indent), not a move.
        if (c.s.f === a.f && c.s.hunkOf.get(c.line) === a.hunkOf.get(start)) continue;
        let len = 0;
        let nontrivial = 0;
        while (
          a.changed.has(start + len) &&
          c.s.changed.has(c.line + len) &&
          !used?.has(c.line + len) &&
          a.norms[start + len - 1] === c.s.norms[c.line + len - 1]
        ) {
          if (!isTrivial(a.norms[start + len - 1])) nontrivial++;
          len++;
        }
        if (!best || nontrivial > best.nontrivial) best = { s: c.s, line: c.line, len, nontrivial };
      }
      if (!best || best.nontrivial < MIN_MOVE_NONTRIVIAL) continue;
      block++;
      let used = usedDel.get(best.s);
      if (!used) usedDel.set(best.s, (used = new Set()));
      let am = cs.movedAdded.get(a.f.path);
      if (!am) cs.movedAdded.set(a.f.path, (am = new Map()));
      let dm = cs.movedDeleted.get(best.s.f.path);
      if (!dm) cs.movedDeleted.set(best.s.f.path, (dm = new Map()));
      for (let k = 0; k < best.len; k++) {
        const ws = a.lines[start + k - 1] !== best.s.lines[best.line + k - 1];
        am.set(start + k, { path: best.s.f.path, line: best.line + k, ws, block });
        dm.set(best.line + k, { path: a.f.path, line: start + k, ws, block });
        used.add(best.line + k);
      }
      // skip over the consumed run
      while (idx + 1 < sorted.length && sorted[idx + 1] < start + best.len) idx++;
    }
  }
  cs.moveBlocks = block;
}

/** Tree-level rename map between two trees: newPath -> oldPath (only for renamed files). Cached. */
const renameCache = new LRU<string, Promise<Map<string, string>>>(256);
export function renamesBetween(git: Git, oldTree: string, newTree: string): Promise<Map<string, string>> {
  const key = `${git.dir}|${oldTree}..${newTree}`;
  let p = renameCache.get(key);
  if (!p) {
    p = (async () => {
      const m = new Map<string, string>();
      if (oldTree === newTree) return m;
      const out = await git.run(["diff-tree", "-r", "-z", "-M", "--name-status", oldTree, newTree]);
      const parts = out.split("\0");
      for (let i = 0; i < parts.length;) {
        const st = parts[i];
        if (!st) {
          i++;
          continue;
        }
        if (st[0] === "R") {
          m.set(parts[i + 2], parts[i + 1]);
          i += 3;
        } else if (st[0] === "C") i += 3;
        else i += 2;
      }
      return m;
    })();
    renameCache.set(key, p);
  }
  return p;
}

/** Blob of `path` in `tree`, or null. */
const lsCache = new LRU<string, Promise<Map<string, string>>>(128);
export async function blobAt(git: Git, tree: string, path: string): Promise<string | null> {
  return (await treeIndex(git, tree)).get(path) ?? null;
}
/** Every file (blob) path of a tree, in git's order. */
export async function treeFiles(git: Git, tree: string): Promise<string[]> {
  return [...(await treeIndex(git, tree)).keys()];
}
function treeIndex(git: Git, tree: string): Promise<Map<string, string>> {
  const key = `${git.dir}|${tree}`;
  let p = lsCache.get(key);
  if (!p) {
    p = (async () => {
      const out = await git.run(["ls-tree", "-r", "-z", "--full-tree", tree]);
      const m = new Map<string, string>();
      for (const ent of out.split("\0")) {
        if (!ent) continue;
        const tab = ent.indexOf("\t");
        const [, type, sha] = ent.slice(0, tab).split(" ");
        if (type === "blob") m.set(ent.slice(tab + 1), sha);
      }
      return m;
    })();
    lsCache.set(key, p);
  }
  return p;
}
