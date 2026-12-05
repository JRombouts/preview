// Exploring a codebase on GitHub (to understand it, rather than to review a change): the repository at a branch,
// tag or commit, shown as a review of everything against an empty base. Every file is "new", so the diff view, the
// reading progress, search, threads and the agents all work on the whole codebase; the UI shows it as plain code.
//
//  * the repository is cloned into the data directory (blobless; the worktree's checkout fetches the files once)
//    and the ref fetched into refs/review/explore/<key>/head; the base is an orphan commit of the empty tree;
//  * the worktree is for the agents to read (they are read-only here);
//  * no session is linked to it and none gets its comments; there is no pull request;
//  * syncing fetches the ref again: new commits become a new revision ("what changed since I read it").

import { existsSync, mkdirSync } from "node:fs";
import path from "node:path";
import { dataDir, exec, now, q1 } from "./db.ts";
import { type Git, gitFor, shortHash } from "./git.ts";
import { ensureClone, parseRepoRef, remoteForSlug, repoView } from "./github.ts";
import { HttpError, getReview, snapshot, type ReviewRow } from "./reviews.ts";

/** git's empty tree: the base everything is compared with. */
const EMPTY_TREE = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";

export async function createExplore(input: { explore: string; ref?: string; repoPath?: string; title?: string }): Promise<ReviewRow> {
  const parsed = parseRepoRef(input.explore);
  if (!parsed) throw new HttpError(400, "Name a GitHub repository: owner/repo, owner/repo@branch, or its URL.");
  const slug = parsed.slug;
  const info = await repoView(slug).catch((e) => {
    throw new HttpError(404, `GitHub has no repository ${slug} that you can see (${(e as Error).message.split("\n").pop()?.slice(0, 200)}).`);
  });
  const ref = (input.ref ?? parsed.ref ?? "").trim() || info.defaultBranch;
  if (!/^[\w.\/@+-]+$/.test(ref) || ref.includes("..") || ref.startsWith("-")) throw new HttpError(400, `Not a branch, tag or commit: ${ref}`);
  const existing = q1<ReviewRow>("select * from reviews where kind = 'explore' and gh_slug = ? and head_branch = ? and archived = 0", slug, ref);
  if (existing) return existing;

  const repoPath = await ensureClone(slug, input.repoPath ?? null);
  const git = gitFor(repoPath);
  const key = `${slug.replace("/", "__")}__explore-${shortHash(ref)}`;
  const prefix = `refs/review/explore/${key}`;
  await fetchRef(git, await remote(git, slug), ref, `${prefix}/head`);
  await git.pin(`${prefix}/base`, EMPTY_TREE, [], `preview: the empty base for exploring ${slug}`);
  const workdir = path.join(dataDir(), "worktrees", key);
  if (!existsSync(workdir)) {
    mkdirSync(path.dirname(workdir), { recursive: true });
    await git.run(["worktree", "add", "--detach", workdir, `${prefix}/head`]);
  } else await gitFor(workdir).run(["checkout", "-q", "--detach", "--force", `${prefix}/head`]); // left from an earlier, archived exploration
  const t = now();
  const { lastInsertRowid: id } = exec(
    `insert into reviews (title, repo_path, workdir, source, kind, base_ref, head_ref, pr_number, pr_url, gh_slug, description, head_branch, created_at, updated_at)
     values (?, ?, ?, 'github', 'explore', ?, ?, null, null, ?, ?, ?, ?, ?)`,
    input.title?.trim() || (ref === info.defaultBranch ? slug : `${slug}@${ref}`),
    repoPath,
    workdir,
    `${prefix}/base`,
    `${prefix}/head`,
    slug,
    info.description,
    ref,
    t,
    t,
  );
  await snapshot(getReview(id), "created");
  return getReview(id);
}

/** Fetch the ref again: new commits become a new revision, and the agents' worktree follows. */
export async function syncExplore(review: ReviewRow) {
  const git = gitFor(review.repo_path);
  const before = await git.revParse(review.head_ref);
  await fetchRef(git, await remote(git, review.gh_slug!), review.head_branch!, review.head_ref);
  const after = await git.revParse(review.head_ref);
  if (after && after !== before) await gitFor(review.workdir).run(["checkout", "-q", "--detach", after]);
  const res = await snapshot(review, after !== before ? "github: new commits" : "github sync");
  return { ...res, pr: undefined, comments: undefined };
}

async function remote(git: Git, slug: string): Promise<string> {
  return (await remoteForSlug(git, slug)) ?? `https://github.com/${slug}.git`;
}

/** A branch, else a tag, else a commit id, into `into`. */
async function fetchRef(git: Git, from: string, ref: string, into: string) {
  for (const src of [`refs/heads/${ref}`, `refs/tags/${ref}`]) if ((await git.tryRun(["fetch", "--no-tags", from, `+${src}:${into}`])) !== null) return;
  if (/^[0-9a-f]{7,40}$/i.test(ref) && (await git.tryRun(["fetch", "--no-tags", from, ref])) !== null) {
    const sha = await git.revParse("FETCH_HEAD");
    if (sha) return git.updateRef(into, sha);
  }
  throw new HttpError(404, `${ref} is not a branch, tag or commit of the repository.`);
}
