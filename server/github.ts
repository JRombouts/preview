// GitHub pull requests as a change-set source.
//
// A PR is reviewed exactly like a local branch: its head is fetched into the local object database, a
// dedicated worktree is checked out at the PR head (so agents can read and edit real files), and snapshots
// are taken from that worktree. Nothing is pushed back automatically.
//
// The developer's own (unpushed) commits come first: when their local branch is ahead of the PR, the worktree
// follows it, so the reviewer reviews those commits before they go to GitHub. The PR head then only says what has
// been pushed.

import { spawn } from "node:child_process";
import { existsSync, mkdirSync } from "node:fs";
import path from "node:path";
import { Git, gitFor } from "./git.ts";
import { dataDir } from "./db.ts";
import { env } from "./env.ts";

export interface PrRef {
  slug: string; // owner/name
  number: number;
}

export function parsePrRef(input: string | number, fallbackSlug?: string | null): PrRef | null {
  if (typeof input === "number") return fallbackSlug ? { slug: fallbackSlug, number: input } : null;
  const s = input.trim();
  let m = /github\.com\/([^/\s]+\/[^/\s]+)\/pull\/(\d+)/.exec(s);
  if (m) return { slug: m[1].replace(/\.git$/, ""), number: Number(m[2]) };
  m = /^([\w.-]+\/[\w.-]+)#(\d+)$/.exec(s);
  if (m) return { slug: m[1], number: Number(m[2]) };
  m = /^#?(\d+)$/.exec(s);
  if (m && fallbackSlug) return { slug: fallbackSlug, number: Number(m[1]) };
  return null;
}

function run(cmd: string, args: string[], cwd?: string, input?: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const p = spawn(cmd, args, { cwd, env: { ...process.env, GIT_TERMINAL_PROMPT: "0" } });
    if (input !== undefined) p.stdin.end(input);
    else p.stdin.end();
    let out = "";
    let err = "";
    p.stdout.on("data", (d) => (out += d));
    p.stderr.on("data", (d) => (err += d));
    p.on("error", reject);
    // stdout too on failure: `gh api` prints GitHub's error response there (what was wrong, e.g. which field)
    p.on("close", (code) =>
      code === 0 ? resolve(out) : reject(Object.assign(new Error(`${cmd} ${args.join(" ")}: ${err.trim() || "exit " + code}`), { stdout: out })),
    );
  });
}

/** Run the GitHub CLI (stdout; rejects with its stderr). */
export function gh(args: string[], input?: string): Promise<string> {
  return run(env("GH") || "gh", args, undefined, input); // PREVIEW_GH: tests use a stand-in
}

export interface PrInfo {
  number: number;
  title: string;
  body: string;
  url: string;
  baseRefName: string;
  headRefName: string;
  headRefOid: string;
  baseRefOid: string;
  author?: { login: string };
  state?: "OPEN" | "CLOSED" | "MERGED";
  isDraft?: boolean;
  /** GitHub's verdict, only when the base branch requires reviews (else empty) */
  reviewDecision?: "APPROVED" | "CHANGES_REQUESTED" | "REVIEW_REQUIRED" | "" | null;
  /** every review submitted, and whether its author is a bot (absent: not known) */
  reviews?: { author?: { login: string; bot?: boolean } | null; state: string; submittedAt?: string | null }[];
  /** reviewers asked who have not reviewed since: people by login, teams by name */
  reviewRequests?: { login?: string; name?: string; bot?: boolean }[];
}

/** Where a pull request stands with its reviewers. */
export interface PrApproval {
  /** approved, changes requested, or (when the base branch requires an approval) not approved yet; null: no verdict */
  decision: "approved" | "changes_requested" | "review_required" | null;
  /** reviewers (logins) by their verdict: the latest approval or change request counts, a comment after it changes nothing */
  approved: string[];
  changes: string[];
  /** reviewed without a verdict (comments only, or an approval dismissed), and asked but not reviewed yet */
  commented: string[];
  requested: string[];
}

/**
 * The people's verdicts, as GitHub's pull request page shows them; null when the reviews are not known. A bot's
 * review (Codex, Copilot) is not a review here: neither an approval nor "commented", nor waited for.
 */
export function approvalOf(info: PrInfo): PrApproval | null {
  if (!info.reviews) return null;
  const author = info.author?.login.toLowerCase();
  const verdict = new Map<string, string>();
  const reviews = info.reviews.filter((r) => r.author?.login && !r.author.bot && r.state !== "PENDING");
  for (const r of reviews.toSorted((a, b) => (a.submittedAt ?? "").localeCompare(b.submittedAt ?? ""))) {
    const who = r.author!.login;
    if (who.toLowerCase() === author) continue; // the author answering in a review of their own
    if (r.state !== "COMMENTED") verdict.set(who, r.state);
    else if (!verdict.has(who)) verdict.set(who, r.state);
  }
  const by = (...states: string[]) =>
    [...verdict]
      .filter(([, s]) => states.includes(s))
      .map(([who]) => who)
      .sort();
  const approved = by("APPROVED");
  const changes = by("CHANGES_REQUESTED");
  const d = info.reviewDecision;
  return {
    decision:
      d === "APPROVED"
        ? "approved"
        : d === "CHANGES_REQUESTED"
          ? "changes_requested"
          : d === "REVIEW_REQUIRED"
            ? "review_required"
            : changes.length
              ? "changes_requested"
              : approved.length
                ? "approved"
                : null,
    approved,
    changes,
    commented: by("COMMENTED", "DISMISSED"),
    requested: (info.reviewRequests ?? [])
      .filter((r) => !r.bot)
      .map((r) => r.login ?? r.name ?? "")
      .filter(Boolean)
      .sort(),
  };
}

export interface RepoInfo {
  defaultBranch: string;
  description: string;
  url: string;
}

/** A repository on GitHub: its default branch and description (and whether you can see it at all). */
export async function repoView(slug: string): Promise<RepoInfo> {
  const j = JSON.parse(await gh(["repo", "view", slug, "--json", "defaultBranchRef,description,url"]));
  return { defaultBranch: j.defaultBranchRef?.name || "main", description: j.description ?? "", url: j.url || `https://github.com/${slug}` };
}

/** owner/repo and an optional ref, from "owner/repo", "owner/repo@ref" or a GitHub URL (…/tree/<ref>). */
export function parseRepoRef(input: string): { slug: string; ref: string | null } | null {
  const s = input.trim();
  let m = /github\.com[/:]([\w.-]+)\/([\w.-]+?)(?:\.git)?(?:\/tree\/([^?#\s]+))?\/?(?:[?#].*)?$/.exec(s);
  if (m) return { slug: `${m[1]}/${m[2]}`, ref: m[3] ? decodeURIComponent(m[3]) : null };
  m = /^([\w.-]+)\/([\w.-]+?)(?:\.git)?(?:@([^\s]+))?$/.exec(s);
  if (m) return { slug: `${m[1]}/${m[2]}`, ref: m[3] ?? null };
  return null;
}

/** A pull request, with its reviews when GitHub answers for them (else they are left unknown). */
export async function prView(ref: PrRef): Promise<PrInfo> {
  const [out, reviews] = await Promise.all([
    gh([
      "pr",
      "view",
      String(ref.number),
      "-R",
      ref.slug,
      "--json",
      "number,title,body,url,baseRefName,headRefName,headRefOid,baseRefOid,author,state,isDraft",
    ]),
    prReviews(ref).catch(() => null),
  ]);
  const info: PrInfo = JSON.parse(out);
  return { ...info, reviewDecision: reviews?.reviewDecision, reviews: reviews?.reviews, reviewRequests: reviews?.reviewRequests };
}

// `gh pr view` gives reviewers' logins only, and a code review bot's login doesn't say it is one (Codex reviews as
// chatgpt-codex-connector): GraphQL says which accounts are bots. The newest 100 reviews are plenty for a verdict.
const REVIEWS_QUERY = `query($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: $number) {
      reviewDecision
      reviews(last: 100) { nodes { state submittedAt author { __typename login } } }
      reviewRequests(first: 50) {
        nodes { requestedReviewer { __typename ... on User { login } ... on Bot { login } ... on Mannequin { login } ... on Team { name } } }
      }
    }
  }
}`;

interface GqlActor {
  __typename: string;
  login?: string;
  name?: string;
}
interface GqlReviews {
  reviewDecision: PrInfo["reviewDecision"];
  reviews: { nodes: { state: string; submittedAt: string | null; author: GqlActor | null }[] };
  reviewRequests: { nodes: { requestedReviewer: GqlActor | null }[] };
}

async function prReviews(ref: PrRef): Promise<Pick<PrInfo, "reviewDecision" | "reviews" | "reviewRequests">> {
  const [owner, name] = ref.slug.split("/");
  const out = await gh(["api", "graphql", "-f", `query=${REVIEWS_QUERY}`, "-f", `owner=${owner}`, "-f", `name=${name}`, "-F", `number=${ref.number}`]);
  const pr: GqlReviews = JSON.parse(out).data.repository.pullRequest;
  const bot = (a: GqlActor) => a.__typename === "Bot" || /\[bot\]$/.test(a.login ?? "");
  return {
    reviewDecision: pr.reviewDecision ?? "",
    reviews: pr.reviews.nodes.map((r) => ({
      author: r.author?.login ? { login: r.author.login, bot: bot(r.author) } : null,
      state: r.state,
      submittedAt: r.submittedAt,
    })),
    reviewRequests: pr.reviewRequests.nodes
      .map((n) => n.requestedReviewer)
      .filter((a): a is GqlActor => !!a)
      .map((a) => ({ login: a.login, name: a.name, bot: bot(a) })),
  };
}

/** GitHub slug for a remote URL, if it points at github.com. */
function slugFromUrl(url: string): string | null {
  const m = /github\.com[:/]([^/\s]+\/[^/\s]+?)(?:\.git)?\/?$/.exec(url.trim());
  return m ? m[1] : null;
}

/** The repository's remotes as configured (`git remote -v` would show URLs after `insteadOf` rewriting). */
async function remotes(git: Git): Promise<[name: string, url: string][]> {
  const out = (await git.tryRun(["config", "--get-regexp", "^remote\\..*\\.url$"])) ?? "";
  return out
    .split("\n")
    .map((l) => l.split(/\s+/))
    .filter(([k, url]) => k && url)
    .map(([k, url]) => [k.slice("remote.".length, -".url".length), url]);
}

/** The GitHub repositories (owner/name) of all remotes: a fork's checkout has its PRs' repository as `upstream`. */
export async function remoteSlugs(git: Git): Promise<string[]> {
  return [...new Set((await remotes(git)).map(([, url]) => slugFromUrl(url)).filter((s): s is string => !!s))];
}

export async function remoteForSlug(git: Git, slug: string): Promise<string | null> {
  for (const [name, url] of await remotes(git)) if (slugFromUrl(url)?.toLowerCase() === slug.toLowerCase()) return name;
  return null;
}

export async function repoSlug(git: Git): Promise<string | null> {
  let first: string | null = null;
  for (const [name, url] of await remotes(git)) {
    const s = slugFromUrl(url);
    if (s && name === "origin") return s;
    if (s && !first) first = s;
  }
  return first;
}

/** Ensure a local clone exists for `slug` (reusing `repoPath` if given) and return its path. */
export async function ensureClone(slug: string, repoPath?: string | null): Promise<string> {
  if (repoPath) return repoPath;
  const dir = path.join(dataDir(), "clones", slug);
  if (existsSync(path.join(dir, ".git")) || existsSync(path.join(dir, "HEAD"))) return dir;
  mkdirSync(path.dirname(dir), { recursive: true });
  await gh(["repo", "clone", slug, dir, "--", "--filter=blob:none", "--no-checkout"]);
  return dir;
}

export interface PrCheckout {
  workdir: string;
  baseRef: string;
  headSha: string;
  info: PrInfo;
}

/** Fetch PR head/base into refs/review/pr/<n>/* and (re)create a worktree at the PR head. */
export async function checkoutPr(repoPath: string, ref: PrRef, reviewKey: string): Promise<PrCheckout> {
  const git = gitFor(repoPath);
  const info = await prView(ref);
  const remote = (await remoteForSlug(git, ref.slug)) ?? `https://github.com/${ref.slug}.git`;
  const prefix = `refs/review/pr/${ref.number}`;
  await git.run(["fetch", "--no-tags", remote, `+refs/pull/${ref.number}/head:${prefix}/head`, `+refs/heads/${info.baseRefName}:${prefix}/base`]);
  const headSha = (await git.run(["rev-parse", `${prefix}/head`])).trim();
  const workdir = path.join(dataDir(), "worktrees", reviewKey);
  if (!existsSync(workdir)) {
    mkdirSync(path.dirname(workdir), { recursive: true });
    await git.run(["worktree", "add", "--detach", workdir, headSha]);
  }
  return { workdir, baseRef: `${prefix}/base`, headSha, info };
}

/** The developer's own branch for a PR: a repository (path) where `refs/heads/<branch>` has their commits. */
export interface LocalBranch {
  repo: string;
  branch: string;
}

export interface PrSync {
  moved: boolean;
  /** what the review worktree is at now */
  headSha: string;
  /** the PR's head on GitHub */
  prHead: string;
  /** the developer's local branch, when known */
  localHead: string | null;
  /** commits in headSha that are not on GitHub yet / on GitHub but not in headSha */
  ahead: number;
  behind: number;
  /** the local branch and the PR have both moved on (headSha is the local branch) */
  diverged: boolean;
  info: PrInfo;
}

/**
 * Bring the review worktree to the newest version of the PR branch: the developer's local branch when it has
 * commits that are not on GitHub yet, else the PR head. Never moves backwards: a local branch ahead of the PR stays
 * the head until it is pushed. The developer's repository is only read (its branch is fetched into this clone).
 * Refuses to clobber local (agent) edits in the worktree.
 */
export async function syncPr(repoPath: string, workdir: string, ref: PrRef, local?: LocalBranch | null): Promise<PrSync> {
  const git = gitFor(repoPath);
  const info = await prView(ref);
  const remote = (await remoteForSlug(git, ref.slug)) ?? `https://github.com/${ref.slug}.git`;
  const prefix = `refs/review/pr/${ref.number}`;
  await git.run(["fetch", "--no-tags", remote, `+refs/pull/${ref.number}/head:${prefix}/head`, `+refs/heads/${info.baseRefName}:${prefix}/base`]);
  const prHead = (await git.run(["rev-parse", `${prefix}/head`])).trim();
  let localHead: string | null = null;
  if (local && (await git.tryRun(["fetch", "--no-tags", local.repo, `+refs/heads/${local.branch}:${prefix}/local`])) !== null) {
    localHead = await git.revParse(`${prefix}/local`);
  }
  const isAncestor = async (a: string, b: string) => (await git.tryRun(["merge-base", "--is-ancestor", a, b])) !== null;
  let headSha = prHead;
  let diverged = false;
  if (localHead && localHead !== prHead && !(await isAncestor(localHead, prHead))) {
    // ahead of the PR (unpushed commits), or diverged from it (e.g. rebased locally): the local branch is what
    // will be pushed, so it is what to review
    headSha = localHead;
    diverged = !(await isAncestor(prHead, localHead));
  }
  const count = async (...revs: string[]) => Number((await git.run(["rev-list", "--count", ...revs])).trim());
  // not on GitHub yet: neither in the PR nor in its base (merging main in brings main's commits, which are there)
  const ahead = headSha === prHead ? 0 : await count(headSha, `^${prHead}`, `^${prefix}/base`);
  const behind = headSha === prHead ? 0 : await count(`${headSha}..${prHead}`);
  const res = { headSha, prHead, localHead, ahead, behind, diverged, info };
  const wt = gitFor(workdir);
  const cur = await wt.revParse("HEAD");
  if (cur === headSha) return { moved: false, ...res };
  if (!(await wt.isClean())) {
    throw new Error("The PR branch has new commits, but the review worktree has local (agent) edits. Commit or discard them first.");
  }
  await wt.run(["checkout", "--detach", headSha]);
  return { moved: true, ...res };
}
