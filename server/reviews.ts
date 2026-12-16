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
import { chooseBase, repositoryOf, type BaseChoice } from "./base.ts";
import {
  approvalOf,
  checkoutPr,
  gh,
  parsePrRef,
  prView,
  remoteForSlug,
  remoteSlugs,
  repoSlug,
  syncPr,
  ensureClone,
  type LocalBranch,
  type PrApproval,
  type PrInfo,
} from "./github.ts";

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
  /** branch name of the change (PR head branch, or the local head ref) */
  head_branch: string | null;
  prefs: string;
  /** the developer's repository (a path git can fetch from) whose branch `head_branch` is reviewed before pushing */
  dev_repo: string | null;
  /** JSON PrStatus, from the last sync with GitHub */
  pr_status: string | null;
  /** who wrote the description: "me", the session's name, or "github" (mirrored from the open PR) */
  description_by: string | null;
  description_at: number | null;
  /** JSON {title, body}: the draft, when the PR was opened with a different title or description */
  description_draft: string | null;
  /** who wrote the title as the PR's title (null: generated, or a review made before this was recorded) */
  title_by: string | null;
  /** "review": a change (base → head); "explore": a whole codebase, read to understand it (see explore.ts) */
  kind: "review" | "explore";
}

/** A codebase being explored, not a change being reviewed: no sessions, no pull request, read-only agents. */
export const isExplore = (r: Pick<ReviewRow, "kind">) => r.kind === "explore";

/** Where the pull request stands against the review's latest revision. */
export interface PrStatus {
  state: "OPEN" | "CLOSED" | "MERGED" | null;
  draft: boolean;
  url: string | null;
  /** the PR's head on GitHub, and the commit the review is at */
  prHead: string;
  head: string;
  /** commits in the review that are not on GitHub yet, and the reverse */
  ahead: number;
  behind: number;
  diverged: boolean;
  /** whether the developer's local branch was found (else the review follows GitHub only) */
  local: boolean;
  /** the latest revision has uncommitted changes (a local review of a working tree) */
  dirty?: boolean;
  /** the pull request's author on GitHub (a colleague's PR: the reviewer's comments go into their GitHub review) */
  author?: string | null;
  /** its reviewers' verdicts (absent: not read yet) */
  approval?: PrApproval | null;
  /** the branch it is based on, on GitHub (a stacked PR's is the branch below; absent: not read yet) */
  base?: string | null;
  at: number;
}

/**
 * What the pull request itself says, as stored in its status: its state, whose it is, its reviewers' verdicts (as
 * `old` had them when GitHub didn't answer for the reviews this time).
 */
function fromPr(info: PrInfo | null, old?: PrStatus | null) {
  return {
    state: info?.state ?? null,
    draft: !!info?.isDraft,
    url: info?.url ?? null,
    author: info?.author?.login ?? null,
    approval: (info && approvalOf(info)) ?? old?.approval ?? null,
    base: info?.baseRefName || old?.base || null,
  };
}

/** What the pull request says changed since `old` (its state, its reviewers' verdicts, its base…). */
const prChanged = (old: PrStatus, pr: ReturnType<typeof fromPr>) =>
  old.state !== pr.state ||
  old.draft !== pr.draft ||
  (old.author ?? null) !== pr.author ||
  !sameApproval(old.approval, pr.approval) ||
  (old.base ?? null) !== pr.base;

const sameApproval = (a: PrApproval | null | undefined, b: PrApproval | null | undefined) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);

export const hasPr = (r: ReviewRow) => !!(r.gh_slug && r.pr_number);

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
  return q<
    ReviewRow & {
      revs: number;
      last_added: number;
      last_deleted: number;
      last_files: number;
      last_base_ref: string | null;
      last_base_branch: string | null;
      last_base_why: string | null;
    }
  >(
    `select r.*, (select count(*) from revisions v where v.review_id = r.id) as revs,
            (select added from revisions v where v.review_id = r.id order by seq desc limit 1) as last_added,
            (select deleted from revisions v where v.review_id = r.id order by seq desc limit 1) as last_deleted,
            (select files from revisions v where v.review_id = r.id order by seq desc limit 1) as last_files,
            (select base_ref from revisions v where v.review_id = r.id order by seq desc limit 1) as last_base_ref,
            (select base_branch from revisions v where v.review_id = r.id order by seq desc limit 1) as last_base_branch,
            (select base_why from revisions v where v.review_id = r.id order by seq desc limit 1) as last_base_why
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
  /** a GitHub repository to explore: owner/repo, owner/repo@ref, or its URL */
  explore?: string;
  /** with explore: the branch, tag or commit (default: the repository's default branch) */
  ref?: string;
}

export async function createReview(input: CreateReviewInput): Promise<ReviewRow> {
  if (typeof input.explore === "string" && input.explore.trim()) {
    const { createExplore } = await import("./explore.ts");
    return createExplore({ explore: input.explore, ref: input.ref, repoPath: input.repoPath, title: input.title });
  }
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
      `insert into reviews (title, repo_path, workdir, source, base_ref, head_ref, pr_number, pr_url, gh_slug, description, head_branch, created_at, updated_at)
       values (?, ?, ?, 'github', ?, 'WORKTREE', ?, ?, ?, ?, ?, ?, ?)`,
      input.title || `#${ref.number} ${co.info.title}`,
      repoPath,
      co.workdir,
      co.baseRef,
      ref.number,
      co.info.url,
      ref.slug,
      co.info.body ?? "",
      co.info.headRefName || null,
      t,
      t,
    );
    // where the PR stands, and whose it is from the start (a colleague's: comments go into the GitHub review)
    const status: PrStatus = {
      ...fromPr(co.info),
      prHead: co.headSha,
      head: co.headSha,
      ahead: 0,
      behind: 0,
      diverged: false,
      local: false,
      at: t,
    };
    exec("update reviews set pr_status = ? where id = ?", JSON.stringify(status), id);
    await snapshot(getReview(id), "created");
    const { syncGithubComments } = await import("./ghcomments.ts");
    await syncGithubComments(getReview(id));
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
  base = await namedBase(git, base, baseSha, branch);
  const label = head === "WORKTREE" ? `${branch && branch !== "HEAD" ? branch : "HEAD"} (working tree)` : head;
  const baseLabel = /^[0-9a-f]{40}$/.test(base) ? base.slice(0, 8) : base;
  const t = now();
  const { lastInsertRowid: id } = exec(
    `insert into reviews (title, repo_path, workdir, source, base_ref, head_ref, gh_slug, head_branch, created_at, updated_at)
     values (?, ?, ?, 'local', ?, ?, ?, ?, ?, ?)`,
    input.title || `${path.basename(top)}: ${label} vs ${baseLabel}`,
    top,
    top,
    base,
    head,
    await repoSlug(git),
    // the branch a working-tree review was started on (the checkout may move to another branch later)
    head === "WORKTREE" && branch && branch !== "HEAD" ? branch : null,
    t,
    t,
  );
  await snapshot(getReview(id), "created");
  return getReview(id);
}

const snapshotLocks = new Map<number, Promise<unknown>>();

interface SnapshotOpts {
  /** the pull request's base on GitHub, just read (else the one stored with its status) */
  githubBase?: string;
}

/** Take a snapshot of the review's workdir; creates a new revision only if base or head changed. */
export function snapshot(review: ReviewRow, cause: string, opts: SnapshotOpts = {}): Promise<{ revision: RevisionRow; created: boolean }> {
  const prev = snapshotLocks.get(review.id) ?? Promise.resolve();
  const next = prev.catch(() => {}).then(() => doSnapshot(review, cause, opts));
  snapshotLocks.set(review.id, next);
  return next;
}

async function doSnapshot(review: ReviewRow, cause: string, opts: SnapshotOpts): Promise<{ revision: RevisionRow; created: boolean }> {
  review = getReview(review.id); // as it is now: a sync may have stored its pull request's base meanwhile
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
  const latest = q1<RevisionRow>("select * from revisions where review_id = ? order by seq desc limit 1", review.id);
  const base = await baseFor(review, git, headCommit, tree, latest ?? null, opts.githubBase);
  const baseCommit = base.commit;
  const baseTree = await git.treeOf(baseCommit);

  if (latest && latest.base_commit === baseCommit && latest.head_tree === tree) {
    // the same change, found another way (main merged in, with nothing else new on it): said as it is now
    if (latest.base_ref !== base.ref || latest.base_branch !== base.branch || latest.base_why !== base.why) {
      exec("update revisions set base_ref = ?, base_branch = ?, base_why = ? where id = ?", base.ref, base.branch, base.why, latest.id);
      return { revision: revision(review.id, latest.seq), created: false };
    }
    return { revision: latest, created: false };
  }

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
    `insert into revisions (review_id, seq, base_commit, base_tree, head_commit, head_tree, snapshot_commit, cause, files, added, deleted, created_at, base_ref, base_branch, base_why)
     values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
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
    base.ref,
    base.branch,
    base.why,
  );
  exec("update reviews set updated_at = ? where id = ?", t, review.id);
  publish({ type: "revision", reviewId: review.id, seq, cause });
  return { revision: revision(review.id, seq), created: true };
}

/**
 * What a new revision is against (see base.ts). A finished review (merged or closed) keeps the base it was given: it
 * was reviewed against that.
 */
async function baseFor(review: ReviewRow, git: Git, head: string | null, tree: string, latest: RevisionRow | null, githubBase?: string): Promise<BaseChoice> {
  const status = prStatus(review);
  const finished = status?.state === "MERGED" || status?.state === "CLOSED";
  if (head && !finished && !isExplore(review)) {
    const github = hasPr(review) ? (githubBase ?? status?.base ?? null) : null;
    const { below, merged } = await stackOf(review, git);
    const choice = await chooseBase(git, {
      given: review.base_ref,
      // a review of a pull request has GitHub's base fetched (and kept up to date) as its own ref
      github: review.source === "github" ? { branch: github, refs: [review.base_ref] } : github ? { branch: github, refs: null } : null,
      head,
      tree,
      below,
      merged,
    });
    if (choice) return choice.ref === review.base_ref && review.source === "github" ? { ...choice, ref: choice.branch ?? "the pull request's base" } : choice;
  }
  const tip = await git.revParse(review.base_ref);
  if (tip) return { commit: (head && (await git.mergeBase(tip, head))) || tip, ref: review.base_ref, branch: null, why: "given" };
  // the base it was given is gone (the branch below, deleted after its merge): what the last revision was against
  if (latest)
    return {
      commit: latest.base_commit,
      ref: latest.base_ref ?? shortHash(latest.base_commit),
      branch: latest.base_branch ?? null,
      why: latest.base_why ?? "given",
    };
  throw new HttpError(400, `base ref ${review.base_ref} no longer exists`);
}

/**
 * The branches of the repository's other reviews: open ones (one may be below this one), and merged ones with what
 * they were merged into and the heads they were seen at (GitHub's last, and each revision's).
 */
async function stackOf(review: ReviewRow, git: Git) {
  const repo = await repositoryOf(git);
  const slug = review.gh_slug?.toLowerCase();
  const below: string[] = [];
  const merged: { branch: string; into: string | null; heads: string[] }[] = [];
  const others = q<ReviewRow>(
    "select * from reviews where id != ? and kind = 'review' and head_branch is not null and head_branch != ?",
    review.id,
    review.head_branch ?? "",
  );
  for (const r of others) {
    const same = (slug && r.gh_slug?.toLowerCase() === slug) || (repo && existsSync(r.workdir) && (await repositoryOf(gitFor(r.workdir))) === repo);
    if (!same) continue;
    const st = prStatus(r);
    if (st?.state === "MERGED") {
      const seen = q<{ head_commit: string }>("select distinct head_commit from revisions where review_id = ? and head_commit is not null", r.id);
      const heads = [st.prHead, st.head, ...seen.map((h) => h.head_commit)].filter((h): h is string => !!h);
      merged.push({ branch: r.head_branch!, into: st.base ?? null, heads: [...new Set(heads)] });
    } else if (st?.state !== "CLOSED" && !r.archived) below.push(r.head_branch!);
  }
  return { below, merged };
}

/**
 * The base as the review keeps it: a moving symbolic one (HEAD) pinned, so commits made during the review stay in it;
 * the commit of a branch that has its own open review (a session passing the branch below by its commit) named by
 * that branch, so the review follows it when it moves.
 */
async function namedBase(git: Git, base: string, sha: string, ownBranch: string | null | undefined): Promise<string> {
  if (/^(HEAD|@)([~^].*)?$/.test(base)) return sha;
  if (!/^[0-9a-f]{7,40}$/i.test(base)) return base;
  const repo = await repositoryOf(git);
  if (!repo) return base;
  for (const r of listReviews()) {
    const state = prStatus(r)?.state;
    if (!r.head_branch || r.head_branch === ownBranch || isExplore(r) || state === "MERGED" || state === "CLOSED" || !existsSync(r.workdir)) continue;
    if ((await repositoryOf(gitFor(r.workdir))) !== repo) continue;
    if ((await git.revParse(`refs/heads/${r.head_branch}`)) === sha) return r.head_branch;
  }
  return base;
}

/**
 * The tip of the pull request's base branch as GitHub has it, to reproduce GitHub's diff. For a local review that is
 * the remote's branch: the developer's own may be ahead, and the review itself may be against something else for now
 * (the merged branch below). A review of a pull request has it fetched as its base.
 */
export async function githubBaseTip(review: ReviewRow): Promise<string | null> {
  const git = gitFor(review.workdir);
  const branch = prStatus(review)?.base;
  if (review.source === "local" && branch && review.gh_slug) {
    const remote = await remoteForSlug(git, review.gh_slug);
    for (const ref of [remote && `refs/remotes/${remote}/${branch}`, `refs/heads/${branch}`]) {
      const tip = ref ? await git.revParse(ref) : null;
      if (tip) return tip;
    }
  }
  return git.revParse(review.base_ref);
}

/**
 * The pull request was retargeted (GitHub's base is not the one stored): the one whose branch it was based on is
 * likely merged. Its state is read now, not at the overview's next check, so that the new revision can stay against
 * that branch's last commit until main is merged in.
 */
async function baseMoved(review: ReviewRow, info: PrInfo) {
  const was = prStatus(review)?.base;
  if (!was || was === info.baseRefName) return;
  const below = q1<ReviewRow>(
    "select * from reviews where gh_slug = ? and head_branch = ? and pr_number is not null and id != ?",
    review.gh_slug,
    was,
    review.id,
  );
  if (below) await refreshPrState(below);
}

/**
 * The developer's local branch for a PR review: in the repository recorded earlier, or else in the repository of a
 * session linked to the review (sessions that worked on the branch). Found server-side; never taken from a request.
 */
async function developerBranch(review: ReviewRow): Promise<LocalBranch | null> {
  const branch = review.head_branch;
  if (!branch) return null;
  const has = async (repo: string) => existsSync(repo) && (await gitFor(repo).tryRun(["rev-parse", "--verify", "-q", `refs/heads/${branch}`])) !== null;
  if (review.dev_repo && (await has(review.dev_repo))) return { repo: review.dev_repo, branch };
  const { reviewSessions } = await import("./provenance.ts");
  const rs = await reviewSessions(review).catch(() => null);
  for (const l of rs?.linked ?? []) {
    if (!l.repo || real(l.repo.common) === real(review.repo_path)) continue;
    if (await has(l.repo.common)) {
      exec("update reviews set dev_repo = ? where id = ?", l.repo.common, review.id);
      return { repo: l.repo.common, branch };
    }
  }
  return null;
}

function real(p: string): string {
  try {
    return realpathSync(p);
  } catch {
    return p;
  }
}

export function prStatus(review: ReviewRow): PrStatus | null {
  try {
    return review.pr_status ? (JSON.parse(review.pr_status) as PrStatus) : null;
  } catch {
    return null;
  }
}

/**
 * A local review gets its branch's pull request once there is one (the developer pushed and opened it): the same
 * review carries on, with GitHub's comments and status. Only an open PR, and not one another review already has.
 */
async function linkPr(review: ReviewRow): Promise<ReviewRow> {
  if (review.source !== "local" || review.pr_number || !review.gh_slug) return review;
  const { reviewBranch } = await import("./provenance.ts");
  const branch = await reviewBranch(review);
  if (!branch) return review;
  // every GitHub remote: in a fork's checkout `origin` is the fork and the PR lives in `upstream`
  const slugs = await remoteSlugs(gitFor(review.workdir));
  for (const slug of [review.gh_slug, ...slugs.filter((s) => s !== review.gh_slug)]) {
    const out = await gh(["pr", "list", "-R", slug, "--head", branch, "--state", "open", "--json", "number,url,headRefName", "--limit", "5"]).catch(() => "[]");
    const pr = (JSON.parse(out) as { number: number; url: string; headRefName: string }[]).find((p) => p.headRefName === branch);
    if (!pr) continue;
    if (q1("select id from reviews where gh_slug = ? and pr_number = ? and archived = 0 and id != ?", slug, pr.number, review.id)) return review;
    exec("update reviews set gh_slug = ?, pr_number = ?, pr_url = ?, head_branch = ? where id = ?", slug, pr.number, pr.url, branch, review.id);
    return getReview(review.id);
  }
  return review;
}

/** Where the PR stands against a local review's latest revision, from the objects already in the checkout. */
async function localPrStatus(review: ReviewRow, rev: RevisionRow, info: PrInfo | null): Promise<PrStatus> {
  const git = gitFor(review.workdir);
  let head = rev.head_commit;
  if (review.head_ref === "WORKTREE") {
    // committing exactly what the latest revision shows makes no new revision: the commit is its head now
    const w = await git.worktreeTree().catch(() => null);
    if (w?.head && w.tree === rev.head_tree) head = w.head;
  }
  const dirty = !head || rev.head_tree !== (await git.treeOf(head));
  const count = async (...args: string[]) => Number((await git.tryRun(["rev-list", "--count", ...args]))?.trim() || 0);
  let ahead = 0;
  let behind = 0;
  if (head && info) {
    const known = (await git.tryRun(["cat-file", "-e", `${info.headRefOid}^{commit}`])) !== null;
    if (known) {
      // not on GitHub yet: neither in the PR nor on any remote-tracking branch (e.g. main's commits merged in)
      ahead = await count(head, `^${info.headRefOid}`, "--not", "--remotes");
      behind = await count(`${head}..${info.headRefOid}`);
    } else {
      // GitHub has commits that are not here (pushed from elsewhere): not fetched into the developer's repository
      ahead = await count(head, "--not", "--remotes");
      behind = -1;
    }
  } else if (head) ahead = await count(head, "--not", "--remotes"); // no PR yet: commits that are on no remote
  return {
    ...fromPr(info, prStatus(review)),
    prHead: info?.headRefOid ?? "",
    head: head ?? "",
    ahead,
    behind,
    diverged: ahead > 0 && behind !== 0,
    local: true,
    dirty,
    at: now(),
  };
}

/** A local review and GitHub: snapshot the checkout, link the branch's PR once there is one, its state and comments. */
async function syncLocalReview(review: ReviewRow, cause?: string) {
  review = await linkPr(review).catch(() => review);
  // GitHub first: the pull request's base decides what the new revision is against (it changes when the pull request
  // below is merged, or the stack is reordered)
  const info = hasPr(review) ? await prView({ slug: review.gh_slug!, number: review.pr_number! }).catch((e: Error) => e) : null;
  const known = info instanceof Error ? null : info;
  if (known) await baseMoved(review, known);
  const res = await snapshot(review, cause ?? "refresh", known ? { githubBase: known.baseRefName } : {});
  if (info instanceof Error) throw info;
  if (!review.gh_slug) return { ...res, pr: null, comments: undefined };
  const status = await localPrStatus(review, res.revision, info);
  exec("update reviews set pr_status = ? where id = ?", JSON.stringify(status), review.id);
  publish({ type: "review", reviewId: review.id });
  if (!info) return { ...res, pr: status, comments: undefined };
  mirrorPrDescription(review, info);
  const { syncGithubComments } = await import("./ghcomments.ts");
  return { ...res, pr: status, comments: await syncGithubComments(review) };
}

/**
 * The background check while a review is open: the PR's state and new comments. Never moves a checkout and never
 * records a revision (new commits on GitHub show up as "behind"; `g p` or the session's turn brings them in).
 */
export async function refreshFromGithub(review: ReviewRow, known?: PrInfo) {
  if (!hasPr(review)) return;
  const info = known ?? (await prView({ slug: review.gh_slug!, number: review.pr_number! }));
  const old = prStatus(review);
  const pr = fromPr(info, old);
  if (!old || old.prHead !== info.headRefOid || prChanged(old, pr)) {
    const latest = revision(review.id);
    let status: PrStatus;
    if (review.source === "local") status = await localPrStatus(review, latest, info);
    else {
      const git = gitFor(review.repo_path);
      const prefix = `refs/review/pr/${review.pr_number}`;
      const { remoteForSlug } = await import("./github.ts");
      const remote = (await remoteForSlug(git, review.gh_slug!)) ?? `https://github.com/${review.gh_slug}.git`;
      await git.run(["fetch", "--no-tags", remote, `+refs/pull/${review.pr_number}/head:${prefix}/head`]); // the tool's own clone only
      const head = latest.head_commit ?? info.headRefOid;
      const count = async (...revs: string[]) => Number((await git.run(["rev-list", "--count", ...revs])).trim());
      const base = (await git.revParse(`${prefix}/base`)) ? [`^${prefix}/base`] : [];
      const ahead = head === info.headRefOid ? 0 : await count(head, `^${info.headRefOid}`, ...base);
      const behind = head === info.headRefOid ? 0 : await count(`${head}..${info.headRefOid}`);
      status = {
        ...(old ?? { local: false }),
        ...pr,
        prHead: info.headRefOid,
        head,
        ahead,
        behind,
        diverged: ahead > 0 && behind > 0,
        at: now(),
      };
    }
    exec("update reviews set pr_status = ? where id = ?", JSON.stringify(status), review.id);
    publish({ type: "review", reviewId: review.id });
  }
  const { syncGithubComments } = await import("./ghcomments.ts");
  await syncGithubComments(review);
}

export async function syncGithub(review: ReviewRow, cause?: string) {
  if (isExplore(review)) return (await import("./explore.ts")).syncExplore(review);
  if (review.source === "local") return syncLocalReview(review, cause);
  if (!hasPr(review)) throw new HttpError(400, "not a GitHub review");
  const local = await developerBranch(review);
  const r = await syncPr(review.repo_path, review.workdir, { slug: review.gh_slug!, number: review.pr_number! }, local);
  if (r.info.title) exec("update reviews set description = ? where id = ?", r.info.body ?? "", review.id);
  // commits from the developer's branch that are not on GitHub yet, or what was pushed to the PR
  const label = !r.moved ? "github sync" : r.headSha !== r.prHead ? (cause ?? "local commits") : cause ? `github push: ${cause}` : "github push";
  await baseMoved(review, r.info);
  const res = await snapshot(review, label, { githubBase: r.info.baseRefName });
  const status: PrStatus = {
    ...fromPr(r.info, prStatus(review)),
    url: r.info.url ?? review.pr_url,
    prHead: r.prHead,
    head: r.headSha,
    ahead: r.ahead,
    behind: r.behind,
    diverged: r.diverged,
    local: !!r.localHead,
    at: now(),
  };
  exec("update reviews set pr_status = ? where id = ?", JSON.stringify(status), review.id);
  publish({ type: "review", reviewId: review.id });
  // the PR's comments too (after the snapshot, so new commits' line numbers resolve); failures are reported, not thrown
  const { syncGithubComments } = await import("./ghcomments.ts");
  return { ...res, pr: status, comments: await syncGithubComments(review) };
}

const prChecked = new Map<number, number>();

/**
 * For the overview: each open pull request's state and its reviewers' verdicts, read again at most once per
 * `minAge` ms. Only what the pull request says is stored; the checkout, the revisions and ahead/behind are left to
 * the review's own sync, which notices a new head by comparing it with the one it saw last (kept as it was here).
 */
export async function refreshPrStates(minAge = 60_000): Promise<void> {
  const due = listReviews().filter((r) => {
    const state = prStatus(r)?.state;
    return hasPr(r) && !isExplore(r) && state !== "MERGED" && state !== "CLOSED" && Date.now() - (prChecked.get(r.id) ?? 0) >= minAge;
  });
  for (const r of due) prChecked.set(r.id, Date.now());
  // a few at a time: one `gh` call each
  const queue = [...due];
  await Promise.all(
    Array.from({ length: Math.min(4, queue.length) }, async () => {
      for (let r = queue.shift(); r; r = queue.shift()) await refreshPrState(r);
    }),
  );
}

/** Read one pull request's state again, and store what it says (see refreshPrStates). */
async function refreshPrState(r: ReviewRow) {
  prChecked.set(r.id, Date.now());
  const info = await prView({ slug: r.gh_slug!, number: r.pr_number! }).catch(() => null); // unreachable: the stored state stays
  if (!info) return;
  // merged or closed since it was last seen: the check a review gets while open, once (its last comments come in;
  // it is not checked again). Should that fail, the state is still stored below.
  if (
    (info.state === "MERGED" || info.state === "CLOSED") &&
    (await refreshFromGithub(getReview(r.id), info).then(
      () => true,
      () => false,
    ))
  )
    return;
  const old = prStatus(getReview(r.id)); // as it is now: a sync may have written it meanwhile
  const pr = fromPr(info, old);
  if (old && !prChanged(old, pr)) return;
  const status: PrStatus = old
    ? { ...old, ...pr, url: pr.url ?? old.url }
    : { ...pr, prHead: "", head: "", ahead: 0, behind: 0, diverged: false, local: r.source === "local", at: now() };
  exec("update reviews set pr_status = ? where id = ?", JSON.stringify(status), r.id);
  publish({ type: "review", reviewId: r.id });
}

// ---------------------------------------------------------------------------------------------------------
// A session asks for a review of its work

export interface StartReviewInput {
  /** the checkout the session edited (absolute) */
  path?: string;
  base?: string;
  /** the pull request's title and description (see setPrDescription) */
  title?: string;
  description?: string;
  /** who writes them: the session's name */
  author?: string;
  /** label of the revision this records, e.g. "@session: what changed" */
  cause?: string;
  /** the calling Claude Code session: linked to the review, so the reviewer's comments reach it */
  session?: string | null;
}

export interface StartReviewResult {
  review: ReviewRow;
  /** a new review (else a new revision of the branch's review, if anything changed) */
  created: boolean;
  revision: RevisionRow;
  revisionCreated: boolean;
  pr: PrStatus | null;
  branch: string | null;
  /** why the title/description passed were not used (the PR is open, or the reviewer edited them), else null */
  descriptionIgnored: string | null;
}

const starting = new Map<string, Promise<StartReviewResult>>();

/**
 * One review per branch, from the first edit to the merge: the branch's review if there is one (recording a new
 * revision), else a new review of the checkout's working tree against `base` (default: the default branch).
 */
export async function startReview(input: StartReviewInput): Promise<StartReviewResult> {
  if (!input.path || !path.isAbsolute(input.path)) throw new HttpError(400, "path (absolute) required");
  const title = input.title?.trim();
  if (title && (title.length > MAX_PR_TITLE || /[\r\n]/.test(title))) throw new HttpError(400, `The title must be one line of 1–${MAX_PR_TITLE} characters.`);
  if ((input.description?.length ?? 0) > MAX_PR_BODY)
    throw new HttpError(400, `The description is ${input.description!.length} characters; GitHub takes at most ${MAX_PR_BODY}.`);
  const top = await toplevel(input.path);
  // one at a time per checkout: two calls must not start two reviews
  const run = (starting.get(top) ?? Promise.resolve(null)).catch(() => null).then(() => startReviewNow(top, input));
  starting.set(top, run);
  try {
    return await run;
  } finally {
    if (starting.get(top) === run) starting.delete(top);
  }
}

async function startReviewNow(top: string, input: StartReviewInput): Promise<StartReviewResult> {
  const b = (await gitFor(top).tryRun(["rev-parse", "--abbrev-ref", "HEAD"]))?.trim();
  const branch = b && b !== "HEAD" ? b : null;
  const found = branch ? await branchReview(top, branch) : null;
  const link = async (r: ReviewRow) => {
    if (!input.session) return;
    const { setSessionState } = await import("./authoring.ts");
    setSessionState(r, input.session, "pinned");
    publish({ type: "sessions", reviewId: r.id });
  };
  const describe = (r: ReviewRow): string | null => {
    if (!input.title?.trim() && !input.description?.trim()) return null;
    try {
      setPrDescription(r, { title: input.title, body: input.description, author: input.author || "session" });
      return null;
    } catch (e) {
      if (e instanceof HttpError && e.status === 409) return e.message;
      throw e;
    }
  };
  if (!found) {
    const review = await createReview({ repoPath: top, base: input.base, title: input.title?.trim() });
    const descriptionIgnored = describe(review);
    await link(review);
    return { review: getReview(review.id), created: true, revision: revision(review.id), revisionCreated: true, pr: null, branch, descriptionIgnored };
  }
  const descriptionIgnored = describe(found);
  // linked first: a PR review finds the developer's local branch through its linked sessions
  await link(found);
  // named again (the stack was reordered): against that from now on. With a pull request, GitHub's base decides.
  if (input.base?.trim() && found.source === "local") {
    const git = gitFor(found.workdir);
    const sha = await git.revParse(input.base.trim());
    if (!sha) throw new HttpError(400, `unknown base ref: ${input.base.trim()}`);
    const base = await namedBase(git, input.base.trim(), sha, found.head_branch);
    if (base !== found.base_ref) exec("update reviews set base_ref = ? where id = ?", base, found.id);
  }
  const review = getReview(found.id);
  const cause = input.cause ?? "refresh";
  let res: { revision: RevisionRow; created: boolean; pr?: PrStatus | null };
  if (!review.gh_slug) res = await snapshot(review, cause);
  else if (review.source === "github") res = await syncGithub(review, cause);
  else res = await syncGithub(review, cause).catch(() => snapshot(review, cause)); // GitHub unreachable: the checkout still counts
  publish({ type: "review", reviewId: review.id });
  return { review: getReview(review.id), created: false, revision: res.revision, revisionCreated: res.created, pr: res.pr ?? null, branch, descriptionIgnored };
}

/**
 * The open review of `branch` for the checkout at `top`: a working-tree review of this checkout started on that branch,
 * else a review of the same repository's branch (a PR review, whose worktree is the tool's own).
 */
async function branchReview(top: string, branch: string): Promise<ReviewRow | null> {
  const { reviewBranch } = await import("./provenance.ts");
  const { repoIdentity, sameRepo } = await import("./sessions.ts");
  const repo = await repoIdentity(top).catch(() => null);
  let other: ReviewRow | null = null;
  for (const r0 of listReviews()) {
    const r = getReview(r0.id);
    const state = prStatus(r)?.state;
    if (state === "MERGED" || state === "CLOSED" || isExplore(r)) continue;
    if (r.source === "local" && r.head_ref === "WORKTREE") {
      if (real(r.workdir) !== top) continue;
      if ((r.head_branch ?? (await reviewBranch(r).catch(() => null))) === branch) return r;
      continue;
    }
    if (other || (await reviewBranch(r).catch(() => null)) !== branch) continue;
    const rr = await repoIdentity(r.repo_path).catch(() => null);
    if (repo && rr && sameRepo(rr, repo)) other = r;
  }
  return other;
}

// ---------------------------------------------------------------------------------------------------------
// The pull request's title and description, before there is a pull request

export const MAX_PR_TITLE = 256;
export const MAX_PR_BODY = 65536; // GitHub's limit

/**
 * Set the title and/or description the pull request will be opened with: written by the session, read and edited by
 * the reviewer, and posted as they are when the session opens the PR. Only while there is no PR (then GitHub's are
 * shown). A session never replaces the reviewer's edit unless it says it built on it (`force`).
 */
export function setPrDescription(review: ReviewRow, input: { title?: string; body?: string; author: string; force?: boolean }): ReviewRow {
  if (review.source !== "local") throw new HttpError(409, "This is a review of a pull request on GitHub: its description is edited there.");
  if (hasPr(review)) throw new HttpError(409, `The pull request is open (${review.pr_url}): its description is edited on GitHub.`);
  const title = input.title?.trim();
  if (title !== undefined && (!title || title.length > MAX_PR_TITLE || /[\r\n]/.test(title)))
    throw new HttpError(400, `The title must be one line of 1–${MAX_PR_TITLE} characters.`);
  const body = input.body === undefined ? undefined : input.body.replace(/\r\n/g, "\n").replace(/\s+$/, "");
  if (body !== undefined && body.length > MAX_PR_BODY)
    throw new HttpError(400, `The description is ${body.length} characters; GitHub takes at most ${MAX_PR_BODY}.`);
  // nothing changes: not an edit (saving unchanged text in preview must not lock the session out)
  const sameTitle = title === undefined || (title === review.title && !!review.title_by);
  const sameBody = body === undefined || body === (review.description ?? "");
  if (sameTitle && sameBody) return review;
  if (input.author !== "me" && review.description_by === "me" && !input.force)
    throw new HttpError(
      409,
      "The reviewer edited the pull request's title or description: start from their version (get_pr_description), and say you did (replace_reviewer_edit).",
    );
  const t = now();
  exec(
    "update reviews set title = coalesce(?, title), title_by = case when ? then ? else title_by end, description = case when ? then ? else description end, description_by = ?, description_at = ?, updated_at = ? where id = ?",
    title ?? null,
    title === undefined ? 0 : 1,
    input.author,
    body === undefined ? 0 : 1,
    body || null,
    input.author,
    t,
    t,
    review.id,
  );
  publish({ type: "review", reviewId: review.id });
  return getReview(review.id);
}

/**
 * Once the branch's PR is open, its title and description on GitHub are what the review shows. The first time, the
 * draft is compared with what was posted, and kept if they differ, so the reviewer sees that it changed.
 */
export function mirrorPrDescription(review: ReviewRow, info: PrInfo) {
  const norm = (s: string | null | undefined) => (s ?? "").replace(/\r\n/g, "\n").trim();
  const title = `#${info.number} ${info.title}`;
  if (review.description_by === "github" && review.title === title && norm(review.description) === norm(info.body)) return;
  let draft = review.description_draft;
  if (review.description_by !== "github") {
    const hadDraft = review.description_by !== null || review.title_by !== null || !!norm(review.description);
    const differs = norm(review.description) !== norm(info.body) || (review.title_by !== null && norm(review.title) !== norm(info.title));
    draft = hadDraft && differs ? JSON.stringify({ title: review.title, body: review.description ?? "" }) : null;
  }
  exec(
    "update reviews set title = ?, title_by = 'github', description = ?, description_by = 'github', description_at = ?, description_draft = ? where id = ?",
    title,
    info.body || null,
    now(),
    draft,
    review.id,
  );
  publish({ type: "review", reviewId: review.id });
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
  /** a submodule: the commit of the other repository it points at */
  submodule?: string;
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
        ...(f.submodule ? { submodule: f.newBlob ?? f.oldBlob ?? "" } : {}),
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
    if (f.submodule) {
      // a pointer to another repository's commit: nothing to read here (git has no blob for it)
      out.push({
        path: f.path,
        oldPath: f.oldPath,
        status: f.status,
        oldBlob: null,
        newBlob: null,
        oldLabel: "",
        newLabel: "",
        hunks: [],
        add: {},
        del: {},
        ghosts: [],
        baseline: null,
        checkpoint: null,
        compare: opts.compare,
        binary: true,
      });
      continue;
    }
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
  /** imported from GitHub: the comment there */
  url?: string | null;
  /** the reviewer's comment in their GitHub review: "pending" (not submitted yet) or "posted" (submitted, not matched yet) */
  gh_pending?: "pending" | "posted" | null;
  /** why it could not be posted the last time the review was submitted */
  gh_error?: string | null;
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
    if (f) blob = (input.side === "base" ? f.oldBlob : f.newBlob) ?? null;
    else {
      // a file outside the change set, opened to read: its version at this revision
      blob = input.side === "base" ? null : await blobAt(gitFor(review.workdir), rev.head_tree, input.path);
      if (!blob) throw new HttpError(400, `file ${input.path} is not part of r${rev.seq}`);
    }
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
  const { lastInsertRowid } = exec(
    "insert into comments (thread_id, author, body, job_id, created_at) values (?, ?, ?, ?, ?)",
    threadId,
    author,
    body,
    jobId,
    t,
  );
  exec("update threads set updated_at = ? where id = ?", t, threadId);
  return q1<CommentRow>("select * from comments where id = ?", lastInsertRowid)!;
}

export interface ThreadDTO extends ThreadRow {
  comments: CommentRow[];
  /** where the thread sits in the requested revision; null when outdated */
  anchor: { path: string; side: "head" | "base"; line: number; lineStart: number; approx?: boolean } | null;
  outdated: boolean;
  jobs: { id: number; agent: string; status: string }[];
  /** the developer's session's proposed reply on GitHub (see proposeGithubReply): `text` is exactly what would be posted */
  github_draft: { author: string; body: string; text: string; inline: boolean; created_at: number; updated_at: number } | null;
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
  // inline: the reply goes into the review comment's thread on GitHub (else it is a new conversation comment)
  type Draft = NonNullable<ThreadDTO["github_draft"]>;
  const drafts = new Map<number, Draft>();
  for (const d of q<Omit<Draft, "inline"> & { thread_id: number; inline: number }>(
    `select d.thread_id, d.author, d.body, d.text, d.created_at, d.updated_at,
            exists (select 1 from github_comments g where g.thread_id = d.thread_id and g.gh_kind = 'review_comment') as inline
       from github_drafts d join threads t on t.id = d.thread_id where t.review_id = ?`,
    review.id,
  ))
    drafts.set(d.thread_id, { author: d.author, body: d.body, text: d.text, inline: !!d.inline, created_at: d.created_at, updated_at: d.updated_at });
  const pending = new Map(
    q<{ comment_id: number; state: "pending" | "posted"; error: string | null }>(
      "select comment_id, state, error from github_pending where review_id = ?",
      review.id,
    ).map((p) => [p.comment_id, p]),
  );
  const byThread = new Map<number, CommentRow[]>();
  for (const c of comments) {
    const p = pending.get(c.id);
    if (p) ((c.gh_pending = p.state), (c.gh_error = p.error));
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
      // (a thread on a file outside the change set: that file as it is in this revision)
      const curBlob = f ? (t.side === "base" ? f.oldBlob : f.newBlob) : t.side === "base" ? null : await blobAt(ctx.git, rev.head_tree, p);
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
    out.push({
      ...t,
      comments: byThread.get(t.id) ?? [],
      anchor,
      outdated,
      jobs: jobs.filter((j) => j.thread_id === t.id),
      github_draft: drafts.get(t.id) ?? null,
    });
  }
  return out;
}

export function setThreadStatus(id: number, status: "open" | "resolved") {
  exec("update threads set status = ?, updated_at = ? where id = ?", status, now(), id);
}

/**
 * A reply in a thread. Only the reviewer resolves threads, after checking the answer: the session's (or any other
 * author's) reply leaves it open for that, and reopens a resolved thread (a correction must not stay hidden).
 */
export function replyInThread(t: ThreadRow, author: string, body: string, resolve = false): CommentRow {
  const comment = addComment(t.id, author, body);
  if (resolve && author === "me") setThreadStatus(t.id, "resolved");
  else if (t.status === "resolved") setThreadStatus(t.id, "open");
  return comment;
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
