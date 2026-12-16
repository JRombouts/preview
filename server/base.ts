// What a revision is compared against.
//
// A review is given its base once, when it starts: a branch, a tag or a commit. In a stack of branches that goes
// stale. The pull request below is merged, and squash-merged its commits never reach main: a new commit with the same
// content does, so the branch above still carries the old ones until main is merged into it. A stack is reordered,
// and a pull request is retargeted on GitHub. So the base is chosen again at every snapshot, from:
//
// - GitHub's base, once the branch has an open pull request: the branch as it is here (the developer's, maybe ahead
//   of GitHub) and as each remote has it (maybe newer than a local main nobody pulls). In a fork's checkout GitHub's
//   main is `upstream`'s, not `origin`'s.
// - Before there is a pull request: the base it was given, and the branches of the repository's other open reviews
//   that the head is on top of (the branch below, after the stack was reordered). Only branches the head contains: a
//   sibling that happens to share more history is not below it.
// - A merged pull request's last commit, as its review saw it, while the head still carries it: until main is merged
//   in, that is what this branch adds to; after, what it was merged into. Merged by GitHub's word, not by ancestry: a
//   pull request below that was closed unmerged leaves its changes to this one. Taken from the merged review, not
//   from this one's last revision, so that a snapshot taken before the merge was known (against main: the whole
//   stack) is put right by the next one, and a branch deleted after its merge doesn't matter.
//
// Of these, the one that leaves the least to review (fewest files): the branch's own change, not the stack's. A
// branch that the head is part of (one above it, or the head's own) is never the base of something below it.

import { realpathSync } from "node:fs";
import type { Git } from "./git.ts";

/**
 * Why a revision is against its base: the one it was `given`, the pull request's base on `github`, the branch of
 * the open review `below` it, or the last commit of the pull request below that was `merged` (main not merged in yet).
 */
export type BaseWhy = "given" | "github" | "below" | "merged";

export interface BaseChoice {
  /** the commit the revision is diffed against (the merge base of the ref and the head) */
  commit: string;
  /** what it was found as: a branch ("main", "upstream/main"), the ref it was given, or a commit */
  ref: string;
  /** that branch's name, without a remote, to tell which review is below; null for a tag or a commit */
  branch: string | null;
  why: BaseWhy;
}

export interface BaseInput {
  /** the base the review was given (any ref, or a commit) */
  given: string;
  /** an open pull request's base: its branch, and the refs it is read from (null: as here and on each remote) */
  github: { branch: string | null; refs: string[] | null } | null;
  /** the head commit, and the tree being reviewed (the working tree's, for a review of uncommitted work) */
  head: string;
  tree: string;
  /** the branches of the repository's other open reviews (looked at only without a pull request) */
  below: string[];
  /** the repository's reviews whose pull request was merged: their branch, what into (when known), the heads they saw */
  merged: { branch: string; into: string | null; heads: string[] }[];
}

interface Candidate extends BaseChoice {
  tip: string;
}

// merge bases and file counts never change for the same commits: remembered (per repository) for the watcher's polls
const memo = new Map<string, Promise<unknown>>();
function once<T>(git: Git, key: string, f: () => Promise<T>): Promise<T> {
  const k = `${git.dir}\0${key}`;
  let p = memo.get(k) as Promise<T> | undefined;
  if (!p) {
    if (memo.size > 20_000) memo.clear();
    memo.set(k, (p = f()));
    p.catch(() => memo.delete(k));
  }
  return p;
}

/** The head's recent history: a merged review's heads are looked up in it (one call, however many heads). */
const history = (git: Git, head: string) =>
  once(git, `log ${head}`, async () => new Set(((await git.tryRun(["rev-list", "--max-count=20000", head])) ?? "").split("\n").filter(Boolean)));
const isAncestor = (git: Git, a: string, b: string) =>
  a === b ? Promise.resolve(true) : once(git, `anc ${a} ${b}`, async () => (await git.tryRun(["merge-base", "--is-ancestor", a, b])) !== null);
const mergeBase = (git: Git, a: string, b: string) => once(git, `mb ${a} ${b}`, () => git.mergeBase(a, b));
/** files that differ between a commit and the tree being reviewed (trees only: nothing fetched in a blob-less clone) */
const filesBetween = (git: Git, commit: string, tree: string) =>
  once(
    git,
    `n ${commit} ${tree}`,
    async () => (await git.run(["diff-tree", "-r", "--name-only", "--no-renames", commit, tree])).split("\n").filter(Boolean).length,
  );

/** A branch as it is here and on each remote: [ref as shown, tip]. */
async function branchRefs(git: Git, branch: string): Promise<[string, string][]> {
  const out = await git.tryRun(["for-each-ref", "--format=%(objectname) %(refname)", `refs/heads/${branch}`, `refs/remotes/*/${branch}`]);
  const found: [string, string][] = [];
  for (const l of (out ?? "").split("\n").filter(Boolean)) {
    const sha = l.slice(0, l.indexOf(" "));
    const ref = l.slice(l.indexOf(" ") + 1);
    // the patterns also match longer names (refs/heads/main/x, refs/remotes/a/b/main): exactly the branch only
    if (ref === `refs/heads/${branch}`) found.push([branch, sha]);
    else if (ref.startsWith("refs/remotes/") && ref.endsWith("/" + branch) && !ref.slice(13, -branch.length - 1).includes("/"))
      found.push([ref.slice(13), sha]);
  }
  return found;
}

/** The branch a ref names ("main", "origin/main" → "main"); null for a tag or a commit. */
async function branchOf(git: Git, ref: string): Promise<string | null> {
  const r = ref.replace(/^refs\/(heads|remotes)\//, "");
  if ((await git.tryRun(["show-ref", "--verify", "-q", `refs/heads/${r}`])) !== null) return r;
  if ((await git.tryRun(["show-ref", "--verify", "-q", `refs/remotes/${r}`])) !== null) return r.slice(r.indexOf("/") + 1);
  return null;
}

/** The repository's default branch: origin's HEAD, else main or master. */
async function trunk(git: Git): Promise<string | null> {
  const sym = (await git.tryRun(["symbolic-ref", "--quiet", "--short", "refs/remotes/origin/HEAD"]))?.trim();
  for (const b of [sym?.slice(sym.indexOf("/") + 1), "main", "master"]) if (b && (await branchRefs(git, b)).length) return b;
  return null;
}

export async function chooseBase(git: Git, input: BaseInput): Promise<BaseChoice | null> {
  const H = input.head;
  const below = (tip: string) => (tip === H ? Promise.resolve(false) : isAncestor(git, H, tip).then((above) => !above));
  const add = async (to: Candidate[], ref: string, tip: string | null, branch: string | null, why: BaseWhy) => {
    if (!tip || !(await below(tip))) return;
    const commit = await mergeBase(git, tip, H);
    if (commit && !to.some((c) => c.commit === commit)) to.push({ commit, ref, branch, why, tip });
  };
  const merged = new Set(input.merged.map((m) => m.branch));
  const addBranch = async (to: Candidate[], branch: string, why: BaseWhy) => {
    for (const [ref, tip] of await branchRefs(git, branch)) await add(to, ref, tip, branch, merged.has(branch) ? "merged" : why);
  };

  // what the review is against: GitHub's base, else the one it was given
  const primary: Candidate[] = [];
  if (input.github) {
    const b = input.github.branch;
    if (input.github.refs) for (const ref of input.github.refs) await add(primary, ref, await git.revParse(ref), b, b && merged.has(b) ? "merged" : "github");
    else if (b) await addBranch(primary, b, "github");
  }
  const givenTip = await git.revParse(input.given);
  const givenBranch = await branchOf(git, input.given);
  if (!primary.length) {
    // the given base, unless it is a branch that has moved above the head (the stack was reordered); a commit stays
    // what it is (a review of uncommitted work started at the head)
    if (givenTip && givenBranch && givenTip !== H && (await isAncestor(git, H, givenTip))) {
      /* above the head: not its base any more */
    } else if (givenTip) {
      const commit = givenTip === H ? H : await mergeBase(git, givenTip, H);
      if (commit)
        primary.push({ commit, ref: input.given, branch: givenBranch, why: givenBranch && merged.has(givenBranch) ? "merged" : "given", tip: givenTip });
    }
  }

  const more: Candidate[] = [];
  // a merged pull request below: the newest of its commits the head carries (main not merged in yet), and what it
  // was merged into (main merged in)
  const carries = await history(git, H);
  for (const m of input.merged) {
    const carried = m.heads.filter((h) => h !== H && carries.has(h));
    for (const h of carried) await add(more, m.branch, h, m.branch, "merged");
    if (carried.length && m.into) await addBranch(more, m.into, "github");
  }
  // no pull request yet: the branch below, as the repository's other open reviews have it, if the head is on top of
  // it (not the default branch: a review of work on main says nothing about what a branch is stacked on)
  const t = await trunk(git);
  if (!input.github)
    for (const b of input.below)
      if (b !== t) for (const [ref, tip] of await branchRefs(git, b)) if (tip !== H && (await isAncestor(git, tip, H))) await add(more, ref, tip, b, "below");

  const all = [...primary, ...more];
  // nothing left below the head (the given branch is above it now: the top of a reordered stack): the default branch
  if (!all.length && t) await addBranch(all, t, "given");
  if (!all.length) return null;
  let best = all[0];
  let fewest = await filesBetween(git, best.commit, input.tree);
  for (const c of all.slice(1)) {
    const n = await filesBetween(git, c.commit, input.tree);
    if (n < fewest) [best, fewest] = [c, n];
  }
  return { commit: best.commit, ref: best.ref, branch: best.branch, why: best.why };
}

const commonDirs = new Map<string, Promise<string | null>>();
/** The repository a checkout belongs to (worktrees of one repository share it). */
export function repositoryOf(git: Git): Promise<string | null> {
  let p = commonDirs.get(git.dir);
  if (!p)
    commonDirs.set(
      git.dir,
      (p = git.commonDir().then(
        (d) => realpathSync(d),
        () => null,
      )),
    );
  return p;
}
