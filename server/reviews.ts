// Review service: reviews, revisions (snapshots), change-set views with review state, marks, threads.

import { existsSync, realpathSync } from "node:fs";
import path from "node:path";
import { Git, gitFor, shortHash, splitLines } from "./git.ts";
import { exec, now, q, q1, tx } from "./db.ts";
import { ChangeSet, FileChange, blobAt, computeChangeSet } from "./changeset.ts";
import { Hunk, addedLines, deletedLines, mapNewToOld } from "./diff.ts";
import { intraline } from "./intraline.ts";
import {
  FileReviewState,
  MarkRow,
  RevisionRow,
  StateCtx,
  displayHunks,
  fileReviewState,
  interdiffHunks,
  makeCtx,
  pathAt,
  primeForRevision,
  summarize,
  toRanges,
} from "./reviewstate.ts";
import { publish } from "./events.ts";
import { checkoutPr, parsePrRef, repoSlug, syncPr, ensureClone } from "./github.ts";

export interface ReviewRow {
  id: number;
  title: string;
  repo_path: string;
  workdir: string;
  source: "local" | "github";
  base_ref: string;
  head_ref: string;
  pr_number: number | null;
  pr_url: string | null;
  gh_slug: string | null;
  description: string | null;
  created_at: number;
  updated_at: number;
  archived: number;
}

export class HttpError extends Error {
  constructor(
    public status: number,
    message: string,
  ) {
    super(message);
  }
}

export function getReview(id: number): ReviewRow {
  const r = q1<ReviewRow>("select * from reviews where id = ?", id);
  if (!r) throw new HttpError(404, `review ${id} not found`);
  return r;
}

export function listReviews() {
  return q<ReviewRow & { revs: number; last_added: number; last_deleted: number; last_files: number }>(
    `select r.*, (select count(*) from revisions v where v.review_id = r.id) as revs,
            (select added from revisions v where v.review_id = r.id order by seq desc limit 1) as last_added,
            (select deleted from revisions v where v.review_id = r.id order by seq desc limit 1) as last_deleted,
            (select files from revisions v where v.review_id = r.id order by seq desc limit 1) as last_files
       from reviews r where archived = 0 order by updated_at desc`,
  );
}

export function revisions(reviewId: number): RevisionRow[] {
  return q<RevisionRow>("select * from revisions where review_id = ? order by seq", reviewId);
}

export function revision(reviewId: number, seq?: number | null): RevisionRow {
  const r = seq
    ? q1<RevisionRow>("select * from revisions where review_id = ? and seq = ?", reviewId, seq)
    : q1<RevisionRow>("select * from revisions where review_id = ? order by seq desc limit 1", reviewId);
  if (!r) throw new HttpError(404, `revision ${seq ?? "latest"} not found`);
  return r;
}

async function toplevel(p: string): Promise<string> {
  const abs = path.resolve(p);
  if (!existsSync(abs)) throw new HttpError(400, `path does not exist: ${abs}`);
  const g = new Git(abs);
  const top = await g.tryRun(["rev-parse", "--show-toplevel"]);
  if (!top) throw new HttpError(400, `not a git repository: ${abs}`);
  return realpathSync(top.trim());
}

async function defaultBase(git: Git): Promise<string> {
  const sym = await git.tryRun(["symbolic-ref", "--quiet", "--short", "refs/remotes/origin/HEAD"]);
  const cands = [sym?.trim(), "origin/main", "origin/master", "main", "master"].filter(Boolean) as string[];
  const head = await git.revParse("HEAD");
  for (const c of cands) {
    const sha = await git.revParse(c);
    if (!sha) continue;
    // If HEAD has nothing on top of the default branch, review the uncommitted work instead.
    if (head && (await git.mergeBase(sha, head)) === head) return head;
    return c;
  }
  if (!head) throw new HttpError(400, "repository has no commits yet");
  return head;
}

export interface CreateReviewInput {
  repoPath?: string;
  base?: string;
  head?: string;
  pr?: string | number;
  title?: string;
}

export async function createReview(input: CreateReviewInput): Promise<ReviewRow> {
  if (input.pr !== undefined && input.pr !== "") {
    let repoPath = input.repoPath ? await toplevel(input.repoPath) : null;
    const fallbackSlug = repoPath ? await repoSlug(gitFor(repoPath)) : null;
    const ref = parsePrRef(input.pr, fallbackSlug);
    if (!ref) throw new HttpError(400, "could not parse PR reference (use a URL, owner/repo#123, or a number with a repo path)");
    const existing = q1<ReviewRow>("select * from reviews where gh_slug = ? and pr_number = ? and archived = 0", ref.slug, ref.number);
    if (existing) return existing;
    repoPath = await ensureClone(ref.slug, repoPath);
    const key = `${ref.slug.replace("/", "__")}__pr-${ref.number}`;
    const co = await checkoutPr(repoPath, ref, key);
    const t = now();
    const { lastInsertRowid: id } = exec(
      `insert into reviews (title, repo_path, workdir, source, base_ref, head_ref, pr_number, pr_url, gh_slug, description, created_at, updated_at)
       values (?, ?, ?, 'github', ?, 'WORKTREE', ?, ?, ?, ?, ?, ?)`,
      input.title || `#${ref.number} ${co.info.title}`,
      repoPath,
      co.workdir,
      co.baseRef,
      ref.number,
      co.info.url,
      ref.slug,
      co.info.body ?? "",
      t,
      t,
    );
    await snapshot(getReview(id), "created");
    return getReview(id);
  }

  if (!input.repoPath) throw new HttpError(400, "repoPath is required");
  const top = await toplevel(input.repoPath);
  const git = gitFor(top);
  const head = input.head?.trim() || "WORKTREE";
  if (head !== "WORKTREE" && !(await git.revParse(head))) throw new HttpError(400, `unknown head ref: ${head}`);
  let base = input.base?.trim() || (await defaultBase(git));
  const baseSha = await git.revParse(base);
  if (!baseSha) throw new HttpError(400, `unknown base ref: ${base}`);
  // A moving symbolic base like HEAD would swallow commits made during the review: pin it.
  if (/^(HEAD|@)([~^].*)?$/.test(base)) base = baseSha;
  const branch = (await git.tryRun(["rev-parse", "--abbrev-ref", "HEAD"]))?.trim();
  const label = head === "WORKTREE" ? `${branch && branch !== "HEAD" ? branch : "HEAD"} (working tree)` : head;
  const baseLabel = /^[0-9a-f]{40}$/.test(base) ? base.slice(0, 8) : base;
  const t = now();
  const { lastInsertRowid: id } = exec(
    `insert into reviews (title, repo_path, workdir, source, base_ref, head_ref, gh_slug, created_at, updated_at)
     values (?, ?, ?, 'local', ?, ?, ?, ?, ?)`,
    input.title || `${path.basename(top)}: ${label} vs ${baseLabel}`,
    top,
    top,
    base,
    head,
    await repoSlug(git),
    t,
    t,
  );
  await snapshot(getReview(id), "created");
  return getReview(id);
}

const snapshotLocks = new Map<number, Promise<unknown>>();

/** Take a snapshot of the review's workdir; creates a new revision only if base or head changed. */
export function snapshot(review: ReviewRow, cause: string): Promise<{ revision: RevisionRow; created: boolean }> {
  const prev = snapshotLocks.get(review.id) ?? Promise.resolve();
  const next = prev.catch(() => {}).then(() => doSnapshot(review, cause));
  snapshotLocks.set(review.id, next);
  return next;
}

async function doSnapshot(review: ReviewRow, cause: string): Promise<{ revision: RevisionRow; created: boolean }> {
  const git = gitFor(review.workdir);
  let headCommit: string | null;
  let tree: string;
  if (review.head_ref === "WORKTREE") {
    const w = await git.worktreeTree();
    headCommit = w.head;
    tree = w.tree;
  } else {
    headCommit = await git.revParse(review.head_ref);
    if (!headCommit) throw new HttpError(400, `head ref ${review.head_ref} no longer exists`);
    tree = await git.treeOf(headCommit);
  }
  const baseTip = await git.revParse(review.base_ref);
  if (!baseTip) throw new HttpError(400, `base ref ${review.base_ref} no longer exists`);
  const baseCommit = (headCommit && (await git.mergeBase(baseTip, headCommit))) || baseTip;
  const baseTree = await git.treeOf(baseCommit);

  const latest = q1<RevisionRow>("select * from revisions where review_id = ? order by seq desc limit 1", review.id);
  if (latest && latest.base_commit === baseCommit && latest.head_tree === tree) return { revision: latest, created: false };

  const seq = (latest?.seq ?? 0) + 1;
  const parents = [headCommit ?? baseCommit];
  const snap = await git.pin(`refs/review/${review.id}/r${seq}`, tree, parents, `review ${review.id} r${seq} (${cause})`);
  await git.updateRef(`refs/review/${review.id}/r${seq}-base`, baseCommit);
  const cs = await computeChangeSet(git, baseTree, tree, snap);
  let added = 0;
  let deleted = 0;
  for (const f of cs.files) {
    added += f.added;
    deleted += f.deleted;
  }
  const t = now();
  exec(
    `insert into revisions (review_id, seq, base_commit, base_tree, head_commit, head_tree, snapshot_commit, cause, files, added, deleted, created_at)
     values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    review.id,
    seq,
    baseCommit,
    baseTree,
    headCommit,
    tree,
    snap,
    cause,
    cs.files.length,
    added,
    deleted,
    t,
  );
  exec("update reviews set updated_at = ? where id = ?", t, review.id);
  publish({ type: "revision", reviewId: review.id, seq, cause });
  return { revision: revision(review.id, seq), created: true };
}

export async function syncGithub(review: ReviewRow) {
  if (review.source !== "github" || !review.gh_slug || !review.pr_number) throw new HttpError(400, "not a GitHub review");
  const r = await syncPr(review.repo_path, review.workdir, { slug: review.gh_slug, number: review.pr_number });
  if (r.info.title) exec("update reviews set description = ? where id = ?", r.info.body ?? "", review.id);
  return snapshot(review, r.moved ? "github push" : "github sync");
}

// ---------------------------------------------------------------------------------------------------------
// State context and views

export function stateCtx(review: ReviewRow): StateCtx {
  const git = gitFor(review.workdir);
  const revs = revisions(review.id);
  const marks = q<MarkRow>("select * from marks where review_id = ? and user = 'me' order by created_at, id", review.id);
  const cps = q<{ path: string; rev_seq: number }>("select path, rev_seq from checkpoints where review_id = ? and user = 'me'", review.id);
  return makeCtx(git, revs, marks, cps);
}

export function changeSetFor(review: ReviewRow, rev: RevisionRow): Promise<ChangeSet> {
  return computeChangeSet(gitFor(review.workdir), rev.base_tree, rev.head_tree, rev.snapshot_commit);
}

export interface FileListEntry {
  path: string;
  oldPath: string;
  status: string;
  similarity: number | null;
  binary: boolean;
  generated: boolean;
  large: boolean;
  added: number;
  deleted: number;
  wsOnly: number;
  moved: number;
  /** review progress for the current view */
  total: number;
  reviewed: number;
  fresh: number;
  seen: number;
  baseline: number | null;
  threads: number;
  openThreads: number;
  /** For compare views: number of changed lines between the two revisions */
  interAdded?: number;
  interDeleted?: number;
}

export async function fileList(review: ReviewRow, seq: number | null, opts: { ws: boolean; compare: number | null }) {
  const rev = revision(review.id, seq);
  const cs = await changeSetFor(review, rev);
  const ctx = stateCtx(review);
  const threads = q<{ path: string | null; status: string }>("select path, status from threads where review_id = ?", review.id);
  const tcount = new Map<string, { n: number; open: number }>();
  for (const t of threads) {
    if (!t.path) continue;
    const c = tcount.get(t.path) ?? { n: 0, open: 0 };
    c.n++;
    if (t.status === "open") c.open++;
    tcount.set(t.path, c);
  }
  const anyMarks = ctx.marks.length > 0 || ctx.checkpoints.size > 0;
  if (anyMarks) await primeForRevision(ctx, rev);
  let csA: ChangeSet | null = null;
  let revA: RevisionRow | null = null;
  if (opts.compare) {
    revA = revision(review.id, opts.compare);
    csA = await changeSetFor(review, revA);
  }

  const entries: FileListEntry[] = await Promise.all(
    cs.files.map(async (f): Promise<FileListEntry> => {
      const hunks = displayHunks(f, opts.ws);
      const base: FileListEntry = {
        path: f.path,
        oldPath: f.oldPath,
        status: f.status,
        similarity: f.similarity,
        binary: f.binary,
        generated: f.generated,
        large: f.large,
        added: addedLines(hunks).size,
        deleted: deletedLines(hunks).size,
        wsOnly: f.wsOnlyAdded + f.wsOnlyDeleted,
        moved: (cs.movedAdded.get(f.path)?.size ?? 0) + (cs.movedDeleted.get(f.path)?.size ?? 0),
        total: 0,
        reviewed: 0,
        fresh: 0,
        seen: 0,
        baseline: null,
        threads: tcount.get(f.path)?.n ?? 0,
        openThreads: tcount.get(f.path)?.open ?? 0,
      };
      if (anyMarks) {
        const st = await fileReviewState(ctx, rev, f, { ws: opts.ws });
        Object.assign(base, summarize(st), { baseline: st.baseline });
      } else {
        base.total = base.added + base.deleted;
      }
      if (csA && revA) {
        const pa = await pathAt(ctx, rev, revA, f.path);
        const fa = csA.byPath.get(pa);
        const inter = await interdiffHunks(ctx, fa, f, opts.ws);
        base.interAdded = addedLines(inter).size;
        base.interDeleted = deletedLines(inter).size;
      }
      return base;
    }),
  );

  // Files that were in the compared revision's change but are no longer (e.g. agent reverted them).
  const dropped: { path: string }[] = [];
  if (csA && revA) {
    for (const fa of csA.files) {
      const p = await pathAt(ctx, revA, rev, fa.path);
      if (!cs.byPath.has(p)) dropped.push({ path: fa.path });
    }
  }

  // In an interdiff, only files that actually changed between the two revisions are interesting.
  const files = csA ? entries.filter((e) => (e.interAdded ?? 0) + (e.interDeleted ?? 0) > 0) : entries;
  return { revision: rev, files, moveBlocks: cs.moveBlocks, dropped };
}

export interface LineMetaDTO {
  /** review state: r = reviewed, n = new since your review, u = unreviewed */
  s?: "r" | "n" | "u";
  seen?: 1;
  ws?: 1;
  /** moved: [otherPath, otherLine, wsChanged] */
  mv?: [string, number, 0 | 1];
  /** intra-line changed char ranges */
  ir?: [number, number][];
}

export interface FileDetailDTO {
  path: string;
  oldPath: string;
  status: string;
  oldBlob: string | null;
  newBlob: string | null;
  oldLabel: string;
  newLabel: string;
  hunks: Hunk[];
  add: Record<number, LineMetaDTO>;
  del: Record<number, LineMetaDTO>;
  ghosts: FileReviewState["ghosts"];
  baseline: number | null;
  checkpoint: number | null;
  compare: number | null;
  binary: boolean;
}

export async function fileDetails(review: ReviewRow, seq: number | null, paths: string[], opts: { ws: boolean; compare: number | null }) {
  const rev = revision(review.id, seq);
  const cs = await changeSetFor(review, rev);
  const ctx = stateCtx(review);
  const git = ctx.git;
  let csA: ChangeSet | null = null;
  let revA: RevisionRow | null = null;
  if (opts.compare) {
    revA = revision(review.id, opts.compare);
    csA = await changeSetFor(review, revA);
  }

  if (ctx.marks.length) await primeForRevision(ctx, rev);
  const out: FileDetailDTO[] = [];
  for (const p of paths) {
    const f = cs.byPath.get(p);
    if (!f) continue;
    const st = await fileReviewState(ctx, rev, f, { ws: opts.ws, ghosts: !opts.compare });
    let oldBlob = f.oldBlob;
    let hunks = displayHunks(f, opts.ws);
    let oldLabel = `base ${rev.base_commit.slice(0, 8)}`;
    if (csA && revA) {
      const pa = await pathAt(ctx, rev, revA, f.path);
      const fa = csA.byPath.get(pa);
      oldBlob = fa?.newBlob ?? (await blobAt(git, revA.head_tree, pa));
      hunks = await interdiffHunks(ctx, fa, f, opts.ws);
      oldLabel = `r${revA.seq}`;
    }
    const [oldText, newText] = await Promise.all([git.blobText(oldBlob), git.blobText(f.newBlob)]);
    const intra = !f.binary && !f.large ? intraline(hunks, splitLines(oldText), splitLines(newText)) : null;

    const add: Record<number, LineMetaDTO> = {};
    const del: Record<number, LineMetaDTO> = {};
    const fullAdd = addedLines(f.hunks);
    const fullDel = deletedLines(f.hunks);
    const wsAdd = addedLines(f.wsHunks);
    const wsDel = deletedLines(f.wsHunks);
    const mvA = cs.movedAdded.get(f.path);
    const mvD = cs.movedDeleted.get(f.path);

    for (const l of addedLines(hunks)) {
      const m: LineMetaDTO = {};
      const s = st.head.get(l);
      if (s) {
        m.s = s.reviewed ? "r" : s.fresh ? "n" : "u";
        if (s.seen) m.seen = 1;
      }
      if (fullAdd.has(l) && !wsAdd.has(l)) m.ws = 1;
      const mv = !opts.compare ? mvA?.get(l) : undefined;
      if (mv) m.mv = [mv.path, mv.line, mv.ws ? 1 : 0];
      const ir = intra?.added.get(l);
      if (ir) m.ir = ir;
      add[l] = m;
    }
    for (const l of deletedLines(hunks)) {
      const m: LineMetaDTO = {};
      if (!opts.compare) {
        const s = st.base.get(l);
        if (s) {
          m.s = s.reviewed ? "r" : s.fresh ? "n" : "u";
          if (s.seen) m.seen = 1;
        }
        if (fullDel.has(l) && !wsDel.has(l)) m.ws = 1;
        const mv = mvD?.get(l);
        if (mv) m.mv = [mv.path, mv.line, mv.ws ? 1 : 0];
      }
      const ir = intra?.deleted.get(l);
      if (ir) m.ir = ir;
      del[l] = m;
    }
    out.push({
      path: f.path,
      oldPath: f.oldPath,
      status: f.status,
      oldBlob,
      newBlob: f.newBlob,
      oldLabel,
      newLabel: `r${rev.seq}`,
      hunks,
      add,
      del,
      ghosts: st.ghosts,
      baseline: st.baseline,
      checkpoint: st.checkpoint,
      compare: opts.compare,
      binary: f.binary,
    });
  }
  return out;
}

// ---------------------------------------------------------------------------------------------------------
// Marks

export interface MarkInput {
  path: string;
  side: "head" | "base";
  /** inclusive line ranges, or omit with all=true to mark every changed line on that side */
  ranges?: [number, number][];
  all?: boolean;
  kind?: "reviewed" | "seen";
  value: boolean;
}

export async function addMarks(review: ReviewRow, seq: number | null, marks: MarkInput[], opts: { ws: boolean }) {
  const rev = revision(review.id, seq);
  const cs = await changeSetFor(review, rev);
  const t = now();
  const touched = new Set<string>();
  tx(() => {
    for (const m of marks) {
      const f = cs.byPath.get(m.path);
      if (!f) continue;
      const blob = m.side === "head" ? f.newBlob : f.oldBlob;
      if (!blob) continue;
      let ranges = m.ranges ?? [];
      if (m.all) {
        // "whole file" marks cover every changed line in both modes, so whitespace-only lines count too.
        ranges = toRanges(m.side === "head" ? addedLines(f.hunks) : deletedLines(f.hunks));
      }
      if (!ranges.length) continue;
      exec(
        "insert into marks (review_id, rev_seq, path, side, blob, lines, kind, value, created_at) values (?, ?, ?, ?, ?, ?, ?, ?, ?)",
        review.id,
        rev.seq,
        f.path,
        m.side,
        blob,
        JSON.stringify(ranges),
        m.kind ?? "reviewed",
        m.value ? 1 : 0,
        t,
      );
      touched.add(f.path);
    }
  });

  // Checkpoints: a file that is now fully reviewed at this revision becomes the new baseline.
  const ctx = stateCtx(review);
  const progress: Record<string, ReturnType<typeof summarize>> = {};
  for (const p of touched) {
    const f = cs.byPath.get(p)!;
    const st = await fileReviewState(ctx, rev, f, { ws: opts.ws });
    const sum = summarize(st);
    progress[p] = sum;
    if (sum.total > 0 && sum.reviewed === sum.total) {
      exec(
        "insert into checkpoints (review_id, path, rev_seq, created_at) values (?, ?, ?, ?) on conflict(review_id, path, rev_seq, user) do update set created_at = excluded.created_at",
        review.id,
        p,
        rev.seq,
        now(),
      );
    } else {
      exec("delete from checkpoints where review_id = ? and path = ? and rev_seq = ?", review.id, p, rev.seq);
    }
  }
  publish({ type: "marks", reviewId: review.id, paths: [...touched] });
  return { progress };
}

// ---------------------------------------------------------------------------------------------------------
// Threads

export interface ThreadRow {
  id: number;
  review_id: number;
  rev_seq: number;
  path: string | null;
  side: "head" | "base" | null;
  blob: string | null;
  line_start: number | null;
  line_end: number | null;
  excerpt: string | null;
  kind: string;
  status: string;
  agent_sessions: string;
  created_at: number;
  updated_at: number;
}

export interface CommentRow {
  id: number;
  thread_id: number;
  author: string;
  body: string;
  job_id: number | null;
  created_at: number;
}

export async function createThread(
  review: ReviewRow,
  seq: number | null,
  input: { path?: string | null; side?: "head" | "base" | null; lineStart?: number | null; lineEnd?: number | null; kind?: string },
): Promise<ThreadRow> {
  const rev = revision(review.id, seq);
  let blob: string | null = null;
  let excerpt: string | null = null;
  if (input.path) {
    const cs = await changeSetFor(review, rev);
    const f = cs.byPath.get(input.path);
    if (!f) throw new HttpError(400, `file ${input.path} is not part of r${rev.seq}`);
    blob = (input.side === "base" ? f.oldBlob : f.newBlob) ?? null;
    if (blob && input.lineStart) {
      const lines = splitLines(await gitFor(review.workdir).blobText(blob));
      excerpt = lines.slice(input.lineStart - 1, input.lineEnd ?? input.lineStart).join("\n");
    }
  }
  const t = now();
  const { lastInsertRowid } = exec(
    `insert into threads (review_id, rev_seq, path, side, blob, line_start, line_end, excerpt, kind, created_at, updated_at)
     values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    review.id,
    rev.seq,
    input.path ?? null,
    input.path ? (input.side ?? "head") : null,
    blob,
    input.lineStart ?? null,
    input.lineEnd ?? input.lineStart ?? null,
    excerpt,
    input.kind ?? "comment",
    t,
    t,
  );
  return q1<ThreadRow>("select * from threads where id = ?", lastInsertRowid)!;
}

export function getThread(id: number): ThreadRow {
  const t = q1<ThreadRow>("select * from threads where id = ?", id);
  if (!t) throw new HttpError(404, `thread ${id} not found`);
  return t;
}

export function threadComments(threadId: number): CommentRow[] {
  return q<CommentRow>("select * from comments where thread_id = ? order by created_at, id", threadId);
}

export function addComment(threadId: number, author: string, body: string, jobId: number | null = null): CommentRow {
  const t = now();
  const { lastInsertRowid } = exec("insert into comments (thread_id, author, body, job_id, created_at) values (?, ?, ?, ?, ?)", threadId, author, body, jobId, t);
  exec("update threads set updated_at = ? where id = ?", t, threadId);
  return q1<CommentRow>("select * from comments where id = ?", lastInsertRowid)!;
}

export interface ThreadDTO extends ThreadRow {
  comments: CommentRow[];
  /** where the thread sits in the requested revision; null when outdated */
  anchor: { path: string; side: "head" | "base"; line: number; lineStart: number; approx?: boolean } | null;
  outdated: boolean;
  jobs: { id: number; agent: string; status: string }[];
}

/** All threads of a review, re-anchored onto the given revision. */
export async function threadsFor(review: ReviewRow, seq: number | null): Promise<ThreadDTO[]> {
  const rev = revision(review.id, seq);
  const cs = await changeSetFor(review, rev);
  const ctx = stateCtx(review);
  const rows = q<ThreadRow>("select * from threads where review_id = ? order by created_at", review.id);
  const comments = q<CommentRow>(
    "select c.* from comments c join threads t on t.id = c.thread_id where t.review_id = ? order by c.created_at, c.id",
    review.id,
  );
  const jobs = q<{ id: number; agent: string; status: string; thread_id: number }>(
    "select id, agent, status, thread_id from jobs where review_id = ? order by id",
    review.id,
  );
  const byThread = new Map<number, CommentRow[]>();
  for (const c of comments) {
    let a = byThread.get(c.thread_id);
    if (!a) byThread.set(c.thread_id, (a = []));
    a.push(c);
  }
  const out: ThreadDTO[] = [];
  for (const t of rows) {
    let anchor: ThreadDTO["anchor"] = null;
    let outdated = false;
    if (t.path && t.blob && t.line_end) {
      const tRev = ctx.bySeq.get(t.rev_seq);
      const p = tRev ? await pathAt(ctx, tRev, rev, t.path) : t.path;
      const f = cs.byPath.get(p);
      const curBlob = f ? (t.side === "base" ? f.oldBlob : f.newBlob) : null;
      if (curBlob) {
        const map = await mapNewToOld(ctx.git, t.blob, curBlob);
        let end = 0;
        let start = 0;
        for (let i = 1; i < map.length; i++) {
          if (map[i] === t.line_end) end = i;
          if (map[i] === t.line_start) start = i;
        }
        if (end) anchor = { path: p, side: (t.side as "head" | "base") ?? "head", line: end, lineStart: start || end };
        else {
          // The line itself changed (often: an agent did what the comment asked). Keep the thread next to the
          // code that replaced it: the first line after the last surviving line above the original anchor.
          let prev = 0;
          for (let i = 1; i < map.length; i++) if (map[i] && map[i] < t.line_end) prev = i;
          const line = Math.min(prev + 1, map.length - 1);
          if (line >= 1) anchor = { path: p, side: (t.side as "head" | "base") ?? "head", line, lineStart: line, approx: true };
        }
      }
      outdated = !anchor || !!anchor.approx;
    }
    out.push({ ...t, comments: byThread.get(t.id) ?? [], anchor, outdated, jobs: jobs.filter((j) => j.thread_id === t.id) });
  }
  return out;
}

export function setThreadStatus(id: number, status: "open" | "resolved") {
  exec("update threads set status = ?, updated_at = ? where id = ?", status, now(), id);
}

export function reviewKey(review: ReviewRow): string {
  return shortHash(`${review.repo_path}|${review.id}`);
}

export function overallProgress(files: FileListEntry[]) {
  let total = 0;
  let reviewed = 0;
  let fresh = 0;
  for (const f of files) {
    if (f.generated) continue;
    total += f.total;
    reviewed += f.reviewed;
    fresh += f.fresh;
  }
  return { total, reviewed, fresh };
}

export type { FileChange };
