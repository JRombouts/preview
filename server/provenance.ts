// Provenance: why does this line exist? Every added line of the change is attributed to the Claude Code session
// turn (or agent job, revision, commit) that produced it, so a reviewer can see the request behind the code and
// what the agent said about it at the time.
//
// Evidence, strongest first:
//  1. Revision history. The review snapshots the work tree over time; walking a line back through the revisions
//     finds the revision that introduced it. A revision made by an agent job belongs to that job; in a local
//     review, one taken while a linked session's turn was running in the same checkout belongs to that turn.
//  2. The session's own edits: Edit/Write/MultiEdit tool calls on the same file whose new text contains the
//     line (bounded by the time of the commit that introduced it, when known).
//  3. History, in a checkout that has it locally (the authoring session's own clone, typically): the first
//     commit, over every version of the file in any ref or the reflog, that contained the line — this sees
//     through squashes and rebases — and the session turn that was running when that commit was authored and
//     that demonstrably worked on the file. This covers edits the agent made through shell commands.
// Lines without evidence stay unattributed. Provenance is a reading aid, not a claim of authorship.

import { spawn } from "node:child_process";
import path from "node:path";
import { dataDir, exec, q, q1 } from "./db.ts";
import { gitFor, splitLines } from "./git.ts";
import { blobAt, renamesBetween, type FileChange } from "./changeset.ts";
import { mapNewToOld } from "./diff.ts";
import type { RevisionRow } from "./reviewstate.ts";
import { prView } from "./github.ts";
import {
  CandidateSession,
  LinkedSession,
  RepoId,
  SessionIndex,
  Turn,
  branchTurns,
  discoverSessions,
  normLine,
  repoIdentity,
  sessionTitle,
  turnKey,
} from "./sessions.ts";
import type { ReviewRow } from "./reviews.ts";

// ---------------------------------------------------------------------------------------------------------
// Which branch / sessions belong to a review

const branchCache = new Map<number, { at: number; branch: string | null }>();

export async function reviewBranch(review: ReviewRow): Promise<string | null> {
  if (review.source === "github") {
    if (review.head_branch) return review.head_branch;
    const hit = branchCache.get(review.id);
    if (hit && Date.now() - hit.at < 5 * 60_000) return hit.branch;
    let branch: string | null = null;
    try {
      if (review.gh_slug && review.pr_number) branch = (await prView({ slug: review.gh_slug, number: review.pr_number })).headRefName || null;
    } catch {
      /* offline */
    }
    if (branch) exec("update reviews set head_branch = ? where id = ?", branch, review.id);
    branchCache.set(review.id, { at: Date.now(), branch });
    return branch;
  }
  if (review.head_ref !== "WORKTREE") return review.head_ref.replace(/^refs\/heads\//, "");
  const hit = branchCache.get(review.id);
  if (hit && Date.now() - hit.at < 3000) return hit.branch;
  const b = (await gitFor(review.workdir).tryRun(["rev-parse", "--abbrev-ref", "HEAD"]))?.trim() || null;
  const branch = b && b !== "HEAD" ? b : null;
  branchCache.set(review.id, { at: Date.now(), branch });
  return branch;
}

export interface ReviewSessions {
  branch: string | null;
  repo: RepoId | null;
  linked: LinkedSession[];
  candidates: CandidateSession[];
}

const sessCache = new Map<number, { at: number; p: Promise<ReviewSessions>; value?: ReviewSessions }>();

export function invalidateReviewSessions(reviewId: number) {
  sessCache.delete(reviewId);
}

/** Sessions linked to the review (cached briefly; transcripts are re-read incrementally). */
export function reviewSessions(review: ReviewRow): Promise<ReviewSessions> {
  const hit = sessCache.get(review.id);
  if (hit && Date.now() - hit.at < 2500) return hit.p;
  const p = (async () => {
    // a codebase being explored: no session wrote it (none is linked, none gets its comments)
    if (review.kind === "explore") return { branch: null, repo: null, linked: [], candidates: [] };
    const branch = await reviewBranch(review);
    const repo = await repoIdentity(review.repo_path);
    // PR worktrees are this tool's own checkouts: sessions started there are its agent jobs
    const own = [path.join(dataDir(), "worktrees"), ...q<{ workdir: string }>("select workdir from reviews where source = 'github'").map((r) => r.workdir)];
    const { linked, candidates } = await discoverSessions({ reviewId: review.id, repo, branch, ownDirs: own });
    return { branch, repo, linked, candidates };
  })();
  const entry: { at: number; p: Promise<ReviewSessions>; value?: ReviewSessions } = { at: Date.now(), p };
  sessCache.set(review.id, entry);
  p.then((v) => (entry.value = v)).catch(() => sessCache.delete(review.id));
  return p;
}

/** The last computed sessions of a review without waiting (refreshes in the background); null if never computed. */
export function peekReviewSessions(review: ReviewRow): ReviewSessions | null {
  const hit = sessCache.get(review.id);
  const p = reviewSessions(review);
  p.catch(() => {});
  return hit?.value ?? sessCache.get(review.id)?.value ?? null;
}

// ---------------------------------------------------------------------------------------------------------
// Attribution DTOs

export interface AttrDTO {
  key: string;
  kind: "turn" | "job" | "rev" | "commit";
  label: string;
  summary?: string;
  ts: number | null;
  sid?: string;
  turn?: number;
  session?: string;
  onBranch?: boolean;
  job?: number;
  rev?: number;
  commit?: string;
}

/** via: r = revision history, e = matched the session's edit, c = commit authored during the turn, s = filled from neighbours */
export type Via = "r" | "e" | "c" | "s";
export type ProvRange = [from: number, to: number, key: string, via: Via];

const TERSE = /^(yes|yep|ok|okay|sure|go ahead|do it|do that|lgtm|great|thanks|continue|proceed|please|let'?s|sounds good|perfect|agreed|right)\b/i;

/** A one-line label for a turn: the request, or — when the request is terse ("Yes, go ahead") — Claude's own summary. */
export function turnLabel(t: Turn): string {
  const first = (t.prompt.split("\n").find((l) => l.trim()) ?? t.prompt).trim();
  let label = first;
  if (first.length < 40 || (TERSE.test(first) && first.length < 70)) {
    const fin = (t.texts[t.texts.length - 1] ?? "")
      .replace(/[*_`#>]/g, "")
      .replace(/\s+/g, " ")
      .trim();
    const sentence = /^(.{20,160}?[.!?])(\s|$)/.exec(fin)?.[1] ?? fin.slice(0, 160);
    if (sentence) label = `${first.length < 40 ? first + " → " : ""}${sentence}`;
  }
  return label.length > 160 ? label.slice(0, 159) + "…" : label;
}

/** first sentence of what Claude said at the end of the turn */
export function turnSummary(t: Turn): string {
  const fin = (t.texts[t.texts.length - 1] ?? "")
    .replace(/[*_`#>]/g, "")
    .replace(/\s+/g, " ")
    .trim();
  return /^(.{20,200}?[.!?])(\s|$)/.exec(fin)?.[1] ?? fin.slice(0, 200);
}

export function turnAttr(s: SessionIndex, t: Turn, branch: string | null): AttrDTO {
  return {
    key: turnKey(s.sid, t.idx),
    kind: "turn",
    label: turnLabel(t),
    summary: turnSummary(t),
    ts: t.start,
    sid: s.sid,
    turn: t.idx,
    session: sessionTitle(s),
    onBranch: !branch || t.branches.includes(branch),
  };
}

// ---------------------------------------------------------------------------------------------------------
// Context shared by all files of one request

interface Cand {
  s: SessionIndex;
  t: Turn;
  ts: number;
  onBranch: boolean;
}

export interface ProvCtx {
  review: ReviewRow;
  rev: RevisionRow;
  revs: RevisionRow[];
  sessions: ReviewSessions;
  /** repo-relative path -> normalised line -> candidate edits */
  edits: Map<string, Map<string, Cand[]>>;
  /** all turns of linked sessions, sorted by start */
  turns: { s: SessionIndex; t: Turn; onBranch: boolean }[];
  /** linked sessions working in the review's own checkout (local reviews) */
  sameCheckout: { s: SessionIndex; t: Turn }[];
  blameDir: string | null;
  /** history older than this is not evidence (a line re-added from long ago did not come from these sessions) */
  historyFrom: number;
  revAttrs: Map<number, AttrDTO | null>;
}

const editIndexCache = new Map<number, { sig: string; edits: ProvCtx["edits"] }>();

function relPath(file: string, top: string): string | null {
  const t = top.replace(/\/$/, "") + "/";
  return file.startsWith(t) ? file.slice(t.length) : null;
}

export async function makeProvCtx(review: ReviewRow, rev: RevisionRow, revs: RevisionRow[]): Promise<ProvCtx> {
  const sessions = await reviewSessions(review);
  const sig = sessions.linked.map((l) => `${l.index.sid}@${l.index.reader.offset}/${l.index.turns.length}`).join(",");
  let edits = editIndexCache.get(review.id)?.sig === sig ? editIndexCache.get(review.id)!.edits : null;
  const turns: ProvCtx["turns"] = [];
  const sameCheckout: ProvCtx["sameCheckout"] = [];
  const workdir = review.workdir.replace(/\/$/, "");
  for (const l of sessions.linked) {
    for (const t of l.index.turns) {
      const onBranch = !sessions.branch || t.branches.includes(sessions.branch);
      turns.push({ s: l.index, t, onBranch });
      if (l.repo && l.repo.top === workdir) sameCheckout.push({ s: l.index, t });
    }
  }
  turns.sort((a, b) => a.t.start - b.t.start);
  if (!edits) {
    edits = new Map();
    for (const l of sessions.linked) {
      if (!l.repo) continue;
      for (const t of l.index.turns) {
        const onBranch = !sessions.branch || t.branches.includes(sessions.branch);
        for (const e of t.edits) {
          const rel = relPath(e.file, l.repo.top);
          if (!rel) continue;
          let m = edits.get(rel);
          if (!m) edits.set(rel, (m = new Map()));
          for (const line of e.added) {
            let a = m.get(line);
            if (!a) m.set(line, (a = []));
            a.push({ s: l.index, t, ts: e.ts, onBranch });
          }
        }
      }
    }
    editIndexCache.set(review.id, { sig, edits });
  }
  // History evidence only matters when there are sessions to credit (and costs a git log per file).
  const blameDir = sessions.linked.length ? await blameRepo(review, rev, sessions) : null;
  // Lower bound for history evidence: the first activity of the linked sessions, else the branch's oldest commit.
  let historyFrom = Math.min(...sessions.linked.map((l) => l.index.firstTs ?? Infinity));
  if (!Number.isFinite(historyFrom) && blameDir && rev.head_commit) {
    const out = await gitOut(blameDir, ["log", "--format=%at", `${rev.base_commit}..${rev.head_commit}`]);
    const times = (out ?? "")
      .split("\n")
      .filter(Boolean)
      .map((x) => Number(x) * 1000);
    historyFrom = times.length ? Math.min(...times) : 0;
  }
  if (!Number.isFinite(historyFrom)) historyFrom = 0;
  return { review, rev, revs, sessions, edits, turns, sameCheckout, blameDir, historyFrom: historyFrom - 3600_000, revAttrs: new Map() };
}

// ---------------------------------------------------------------------------------------------------------
// git helpers

function gitOut(cwd: string, args: string[], timeoutMs = 15000): Promise<string | null> {
  return new Promise((resolve) => {
    const p = spawn("git", args, { cwd, stdio: ["ignore", "pipe", "ignore"], env: { ...process.env, GIT_NO_LAZY_FETCH: "1", GIT_TERMINAL_PROMPT: "0" } });
    let out = "";
    const timer = setTimeout(() => p.kill("SIGKILL"), timeoutMs);
    p.stdout.on("data", (d) => (out += d));
    p.on("error", () => (clearTimeout(timer), resolve(null)));
    p.on("close", (code) => (clearTimeout(timer), resolve(code === 0 ? out : null)));
  });
}

const blameRepoCache = new Map<string, string | null>();

/** A checkout that has the head commit and full history locally (blame in a blob-less clone would hit the network). */
async function blameRepo(review: ReviewRow, rev: RevisionRow, sessions: ReviewSessions): Promise<string | null> {
  if (!rev.head_commit) return null;
  const key = `${review.id}|${rev.head_commit}|${sessions.linked.map((l) => l.index.sid).join(",")}`;
  if (blameRepoCache.has(key)) return blameRepoCache.get(key)!;
  const dirs = [review.repo_path, ...sessions.linked.map((l) => l.repo?.top).filter((d): d is string => !!d)];
  let found: string | null = null;
  for (const d of [...new Set(dirs)]) {
    const partial =
      (await gitOut(d, ["config", "--get", "remote.origin.promisor"]))?.trim() === "true" ||
      !!(await gitOut(d, ["config", "--get", "extensions.partialclone"]))?.trim();
    if (partial) continue;
    if ((await gitOut(d, ["cat-file", "-e", `${rev.head_commit}^{commit}`])) !== null) {
      found = d;
      break;
    }
  }
  blameRepoCache.set(key, found);
  return found;
}

interface FirstSeen {
  time: number;
  /** time of the previous version of the file: the line was written after this */
  prevTime: number;
  sha: string;
  summary: string;
}

const historyCache = new Map<string, { at: number; p: Promise<Map<string, FirstSeen> | null> }>();

/**
 * For every (normalised, non-trivial) line text: the earliest commit, over every version of the file reachable
 * from any ref or the reflog, that contained it. Unlike blame this sees through squashes and rebases: the
 * pre-squash commits are still in the authoring checkout's reflog, and rebases keep author times.
 */
function firstSeen(dir: string, file: string, since: number): Promise<Map<string, FirstSeen> | null> {
  const key = `${dir}|${file}|${since}`;
  const hit = historyCache.get(key);
  if (hit && Date.now() - hit.at < 60_000) return hit.p;
  const p = (async () => {
    const out = await gitOut(dir, [
      "log",
      "--all",
      "--reflog",
      `--since=@${Math.floor(since / 1000) - 86400}`,
      "--no-abbrev",
      "--format=C%x09%H%x09%at%x09%s",
      "--raw",
      "--no-renames",
      "-n",
      "400",
      "--",
      file,
    ]);
    if (out === null) return null;
    const versions = new Map<string, FirstSeen>();
    let cur: FirstSeen | null = null;
    for (const l of out.split("\n")) {
      if (l.startsWith("C\t")) {
        const [, sha, at, ...subj] = l.split("\t");
        cur = { sha, time: Number(at) * 1000, prevTime: 0, summary: subj.join("\t") };
      } else if (l.startsWith(":") && cur) {
        const blob = l.split(/\s+/)[3];
        if (!blob || /^0+$/.test(blob)) continue;
        const prev = versions.get(blob);
        if (!prev || cur.time < prev.time) versions.set(blob, cur);
      }
    }
    const git = gitFor(dir);
    const seen = new Map<string, FirstSeen>();
    const ordered = [...versions.entries()].sort((x, y) => x[1].time - y[1].time);
    for (let i = 0; i < ordered.length; i++) {
      const [blob, c0] = ordered[i];
      const c = { ...c0, prevTime: i ? ordered[i - 1][1].time : 0 };
      const text = await git.blobText(blob);
      if (text == null) continue;
      for (const raw of text.split("\n")) {
        const n = normLine(raw);
        if (n && !seen.has(n) && !isTrivial(n)) seen.set(n, c);
      }
    }
    return seen;
  })();
  historyCache.set(key, { at: Date.now(), p });
  if (historyCache.size > 2000) historyCache.delete(historyCache.keys().next().value!);
  return p;
}

// ---------------------------------------------------------------------------------------------------------
// Per-revision attribution (evidence 1)

const JOB_RE = /@([\w.-]+) \(job (\d+)/;

function revAttr(pc: ProvCtx, seq: number): AttrDTO | null {
  if (pc.revAttrs.has(seq)) return pc.revAttrs.get(seq)!;
  let a: AttrDTO | null = null;
  const r = pc.revs.find((x) => x.seq === seq);
  const prev = pc.revs.filter((x) => x.seq < seq).pop();
  if (r && prev) {
    const m = JOB_RE.exec(r.cause);
    if (m) {
      const job = q1<{ thread_id: number | null }>("select thread_id from jobs where id = ?", Number(m[2]));
      const ask = job?.thread_id
        ? q1<{ body: string }>(
            "select body from comments where thread_id = ? and author = 'me' and created_at <= ? order by id desc limit 1",
            job.thread_id,
            r.created_at,
          )?.body
        : null;
      a = {
        key: `j:${m[2]}`,
        kind: "job",
        label: ask ? ask.split("\n")[0].slice(0, 140) : `@${m[1]} job ${m[2]}`,
        ts: r.created_at,
        job: Number(m[2]),
        rev: seq,
        session: `@${m[1]} (job ${m[2]})`,
      };
    } else if (/^before T\d+/.test(r.cause)) {
      a = { key: `r:${seq}`, kind: "rev", label: "edits made between agent turns", ts: r.created_at, rev: seq };
    } else if (pc.sameCheckout.length) {
      // the turn whose running time overlaps most with the interval in which this revision's change happened
      const lo = prev.created_at;
      const hi = r.created_at;
      let best: { s: SessionIndex; t: Turn } | null = null;
      let bestOverlap = 0;
      for (const x of pc.sameCheckout) {
        const ov = Math.min(hi, (x.t.end ?? x.t.last) + 10_000) - Math.max(lo, x.t.start - 2000);
        if (ov > bestOverlap) {
          bestOverlap = ov;
          best = x;
        }
      }
      if (best) a = turnAttr(best.s, best.t, pc.sessions.branch);
    }
    if (!a && pc.sessions.linked.length && !/github|created/.test(r.cause)) a = { key: `r:${seq}`, kind: "rev", label: r.cause, ts: r.created_at, rev: seq };
  }
  pc.revAttrs.set(seq, a);
  return a;
}

/** For each line (at revision pc.rev), the revision that introduced its current text. */
async function introducedAt(pc: ProvCtx, f: FileChange, lines: number[]): Promise<Map<number, number>> {
  const git = gitFor(pc.review.workdir);
  const out = new Map<number, number>();
  const cur = new Map<number, number>(lines.map((l) => [l, l]));
  const ordered = pc.revs.filter((r) => r.seq <= pc.rev.seq).sort((a, b) => b.seq - a.seq);
  let blobK: string | null = f.newBlob;
  let pathK = f.path;
  for (let i = 0; i < ordered.length - 1 && cur.size; i++) {
    const k = ordered[i];
    const prev = ordered[i + 1];
    const ren = await renamesBetween(git, prev.head_tree, k.head_tree);
    const prevPath = ren.get(pathK) ?? pathK;
    const prevBlob = await blobAt(git, prev.head_tree, prevPath);
    if (prevBlob !== blobK) {
      const map = await mapNewToOld(git, prevBlob, blobK);
      for (const [orig, lk] of cur) {
        const o = map[lk] ?? 0;
        if (!o) {
          out.set(orig, k.seq);
          cur.delete(orig);
        } else cur.set(orig, o);
      }
    }
    blobK = prevBlob;
    pathK = prevPath;
  }
  for (const orig of cur.keys()) out.set(orig, ordered[ordered.length - 1]?.seq ?? pc.rev.seq);
  return out;
}

// ---------------------------------------------------------------------------------------------------------

const TRIVIAL = /^[\s{}()[\];,.:'"`<>/\\|=+\-*#!?&^%$@~]*$/;

export function isTrivial(norm: string): boolean {
  return norm.length < 6 || TRIVIAL.test(norm) || /^(else:?|try:|finally:|pass|return|break|continue|end|fi|done|\}\s*else\s*\{|"""|''')$/.test(norm);
}

/**
 * The turn that wrote a line first seen in a commit: among the turns between the file's previous version and that
 * commit, the latest one that demonstrably wrote the file (Edit/Write, else a writing shell command, else at least
 * named it). A squash or rebase in some later turn cannot claim lines this way, and a commit bundling several
 * turns' work goes to the last turn that edited the file.
 */
function turnFor(pc: ProvCtx, fs: { time: number; prevTime: number }, file: string): { s: SessionIndex; t: Turn; onBranch: boolean } | null {
  const base = file.split("/").pop()!;
  const lo = Math.max(fs.prevTime, pc.historyFrom);
  const hi = fs.time + 120_000;
  let best: { x: { s: SessionIndex; t: Turn; onBranch: boolean }; rank: number } | null = null;
  for (const x of pc.turns) {
    if (x.t.start > hi) break;
    if ((x.t.end ?? x.t.last) + 60_000 < lo) continue;
    const top = pc.sessions.linked.find((l) => l.index === x.s)?.repo?.top;
    const rank = x.t.edits.some((e) => (top ? e.file === `${top}/${file}` : e.file.endsWith("/" + file)))
      ? 3
      : x.t.writes.has(base)
        ? 2
        : x.t.mentions.has(base)
          ? 1
          : 0;
    if (!rank) continue;
    if (!best || rank > best.rank || (rank === best.rank && x.t.start >= best.x.t.start)) best = { x, rank };
  }
  return best?.x ?? null;
}

export async function fileProvenance(pc: ProvCtx, f: FileChange, lines: number[]): Promise<{ ranges: ProvRange[]; attrs: Record<string, AttrDTO> }> {
  const attrs: Record<string, AttrDTO> = {};
  const assigned = new Map<number, [string, Via]>();
  if (!lines.length || f.binary) return { ranges: [], attrs };
  const put = (l: number, a: AttrDTO, via: Via) => {
    attrs[a.key] ??= a;
    assigned.set(l, [a.key, via]);
  };

  // 1. revision history
  const intro = await introducedAt(pc, f, lines);
  for (const l of lines) {
    const k = intro.get(l);
    if (k === undefined) continue;
    const a = revAttr(pc, k);
    if (a) put(l, a, "r");
  }

  const rest = lines.filter((l) => !assigned.has(l));
  if (rest.length && (pc.edits.size || pc.blameDir)) {
    const git = gitFor(pc.review.workdir);
    const text = splitLines(await git.blobText(f.newBlob));
    // 3. history (in a full local checkout): when did this exact line first appear in any version of the file?
    const hist = pc.blameDir ? await firstSeen(pc.blameDir, f.path, pc.historyFrom) : null;
    const byLine = pc.edits.get(f.path);
    for (const l of rest) {
      const norm = normLine(text[l - 1] ?? "");
      if (isTrivial(norm)) continue;
      const seen = hist?.get(norm);
      const fs = seen && seen.time >= pc.historyFrom ? seen : undefined;
      const tA = fs ? fs.time : null;
      // 2. the session's own edits (the one that wrote it must precede its first commit)
      const cands = byLine?.get(norm);
      if (cands?.length) {
        let best: Cand | null = null;
        for (const c of cands) {
          if (tA !== null && c.ts > tA + 120_000) continue;
          if (!best) best = c;
          else if (tA !== null ? c.ts > best.ts : (c.onBranch && !best.onBranch) || (c.onBranch === best.onBranch && c.ts > best.ts)) best = c;
        }
        if (best) {
          put(l, turnAttr(best.s, best.t, pc.sessions.branch), "e");
          continue;
        }
      }
      if (fs) {
        const t = turnFor(pc, fs, f.path);
        if (t) put(l, turnAttr(t.s, t.t, pc.sessions.branch), "c");
        else put(l, { key: `c:${fs.sha}`, kind: "commit", label: fs.summary || fs.sha.slice(0, 8), ts: fs.time, commit: fs.sha }, "c");
      }
    }
    // trivial lines ({, }, blank, return) take the attribution of the surrounding lines of the same block
    const sorted = [...lines].sort((a, b) => a - b);
    for (let i = 0; i < sorted.length; i++) {
      const l = sorted[i];
      if (assigned.has(l) || !isTrivial(normLine(text[l - 1] ?? ""))) continue;
      let prev: [string, Via] | undefined;
      let next: [string, Via] | undefined;
      for (let j = i - 1; j >= 0 && sorted[j] === l - (i - j); j--) if ((prev = assigned.get(sorted[j]))) break;
      for (let j = i + 1; j < sorted.length && sorted[j] === l + (j - i); j++) if ((next = assigned.get(sorted[j]))) break;
      const pick = prev && next ? (prev[0] === next[0] ? prev : prev) : (prev ?? next);
      if (pick) assigned.set(l, [pick[0], "s"]);
    }
  }

  const ranges: ProvRange[] = [];
  for (const l of [...assigned.keys()].sort((a, b) => a - b)) {
    const [key, via] = assigned.get(l)!;
    const last = ranges[ranges.length - 1];
    if (last && last[1] === l - 1 && last[2] === key && last[3] === via) last[1] = l;
    else ranges.push([l, l, key, via]);
  }
  return { ranges, attrs };
}

export { branchTurns };
