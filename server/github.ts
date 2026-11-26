// GitHub pull requests as a change-set source.
//
// A PR is reviewed exactly like a local branch: its head is fetched into the local object database, a
// dedicated worktree is checked out at the PR head (so agents can read and edit real files), and snapshots
// are taken from that worktree. Nothing is pushed back automatically.

import { spawn } from "node:child_process";
import { existsSync, mkdirSync } from "node:fs";
import path from "node:path";
import { Git, gitFor } from "./git.ts";
import { dataDir } from "./db.ts";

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

function run(cmd: string, args: string[], cwd?: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const p = spawn(cmd, args, { cwd, env: { ...process.env, GIT_TERMINAL_PROMPT: "0" } });
    let out = "";
    let err = "";
    p.stdout.on("data", (d) => (out += d));
    p.stderr.on("data", (d) => (err += d));
    p.on("error", reject);
    p.on("close", (code) => (code === 0 ? resolve(out) : reject(new Error(`${cmd} ${args.join(" ")}: ${err.trim() || "exit " + code}`))));
  });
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
}

export async function prView(ref: PrRef): Promise<PrInfo> {
  const out = await run("gh", ["pr", "view", String(ref.number), "-R", ref.slug, "--json", "number,title,body,url,baseRefName,headRefName,headRefOid,baseRefOid,author"]);
  return JSON.parse(out);
}

/** GitHub slug for a remote URL, if it points at github.com. */
export function slugFromUrl(url: string): string | null {
  const m = /github\.com[:/]([^/\s]+\/[^/\s]+?)(?:\.git)?\/?$/.exec(url.trim());
  return m ? m[1] : null;
}

export async function remoteForSlug(git: Git, slug: string): Promise<string | null> {
  const out = await git.run(["remote", "-v"]);
  for (const line of out.split("\n")) {
    const [name, url] = line.split(/\s+/);
    if (url && slugFromUrl(url)?.toLowerCase() === slug.toLowerCase()) return name;
  }
  return null;
}

export async function repoSlug(git: Git): Promise<string | null> {
  const out = await git.tryRun(["remote", "-v"]);
  if (!out) return null;
  let first: string | null = null;
  for (const line of out.split("\n")) {
    const [name, url] = line.split(/\s+/);
    const s = url ? slugFromUrl(url) : null;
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
  await run("gh", ["repo", "clone", slug, dir, "--", "--filter=blob:none", "--no-checkout"]);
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

/** Pull new commits pushed to the PR. Refuses to clobber local (agent) edits in the worktree. */
export async function syncPr(repoPath: string, workdir: string, ref: PrRef): Promise<{ moved: boolean; headSha: string; info: PrInfo }> {
  const git = gitFor(repoPath);
  const info = await prView(ref);
  const remote = (await remoteForSlug(git, ref.slug)) ?? `https://github.com/${ref.slug}.git`;
  const prefix = `refs/review/pr/${ref.number}`;
  await git.run(["fetch", "--no-tags", remote, `+refs/pull/${ref.number}/head:${prefix}/head`, `+refs/heads/${info.baseRefName}:${prefix}/base`]);
  const headSha = (await git.run(["rev-parse", `${prefix}/head`])).trim();
  const wt = gitFor(workdir);
  const cur = await wt.revParse("HEAD");
  if (cur === headSha) return { moved: false, headSha, info };
  if (!(await wt.isClean())) {
    throw new Error("The PR has new commits, but the review worktree has local (agent) edits. Commit or discard them first.");
  }
  await wt.run(["checkout", "--detach", headSha]);
  return { moved: true, headSha, info };
}
