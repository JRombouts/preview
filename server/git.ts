// Thin, fast wrappers around the git CLI.
//
// Everything review-related is expressed in git objects (trees, blobs, commits) so that snapshots are
// immutable and content-addressed. A long-lived `git cat-file --batch` process serves blob reads, which keeps
// large change sets fast (no process spawn per file).

import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdtempSync, rmSync, statSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

export class GitError extends Error {
  constructor(
    message: string,
    public args: string[],
    public code: number | null,
    public stderr: string,
  ) {
    super(message);
  }
}

export interface RunOpts {
  env?: Record<string, string>;
  input?: string | Buffer;
  allowFail?: boolean;
  cwd?: string;
}

const BOT_IDENTITY = {
  GIT_AUTHOR_NAME: "review",
  GIT_AUTHOR_EMAIL: "review@localhost",
  GIT_COMMITTER_NAME: "review",
  GIT_COMMITTER_EMAIL: "review@localhost",
};

export function runRaw(cwd: string, args: string[], opts: RunOpts = {}): Promise<{ code: number | null; stdout: Buffer; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn("git", args, {
      cwd: opts.cwd ?? cwd,
      env: { ...process.env, GIT_TERMINAL_PROMPT: "0", LC_ALL: "C", ...opts.env },
      stdio: ["pipe", "pipe", "pipe"],
    });
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    child.stdout.on("data", (d) => out.push(d));
    child.stderr.on("data", (d) => err.push(d));
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, stdout: Buffer.concat(out), stderr: Buffer.concat(err).toString("utf8") }));
    if (opts.input !== undefined) child.stdin.end(opts.input);
    else child.stdin.end();
  });
}

interface BatchReq {
  sha: string;
  resolve: (b: Buffer | null) => void;
  reject: (e: Error) => void;
}

/** Persistent `git cat-file --batch` reader. Requests are pipelined; responses come back in order. */
class CatFile {
  private proc: ReturnType<typeof spawn> | null = null;
  private queue: BatchReq[] = [];
  private buf: Buffer = Buffer.alloc(0);

  constructor(private cwd: string) {}

  private ensure() {
    if (this.proc) return this.proc;
    const p = spawn("git", ["cat-file", "--batch"], { cwd: this.cwd, stdio: ["pipe", "pipe", "pipe"], env: { ...process.env, LC_ALL: "C" } });
    p.stdout!.on("data", (d: Buffer) => {
      this.buf = this.buf.length ? Buffer.concat([this.buf, d]) : d;
      this.drain();
    });
    p.on("close", () => {
      this.proc = null;
      const pending = this.queue.splice(0);
      for (const r of pending) r.reject(new Error("cat-file exited"));
      this.buf = Buffer.alloc(0);
    });
    p.on("error", () => {});
    p.stdin!.on("error", () => {});
    this.proc = p;
    return p;
  }

  private drain() {
    while (this.queue.length) {
      const nl = this.buf.indexOf(10);
      if (nl < 0) return;
      const header = this.buf.subarray(0, nl).toString("utf8");
      if (header.endsWith(" missing") || header.endsWith(" ambiguous")) {
        this.buf = this.buf.subarray(nl + 1);
        this.queue.shift()!.resolve(null);
        continue;
      }
      const parts = header.split(" ");
      const size = Number(parts[2]);
      if (this.buf.length < nl + 1 + size + 1) return;
      const body = Buffer.from(this.buf.subarray(nl + 1, nl + 1 + size));
      this.buf = this.buf.subarray(nl + 1 + size + 1);
      this.queue.shift()!.resolve(body);
    }
  }

  read(sha: string): Promise<Buffer | null> {
    return new Promise((resolve, reject) => {
      const p = this.ensure();
      this.queue.push({ sha, resolve, reject });
      p.stdin!.write(sha + "\n");
    });
  }

  close() {
    this.proc?.kill();
  }
}

/** Small LRU used for blobs and derived data. */
export class LRU<K, V> {
  private map = new Map<K, V>();
  constructor(private max: number) {}
  get(k: K): V | undefined {
    const v = this.map.get(k);
    if (v !== undefined) {
      this.map.delete(k);
      this.map.set(k, v);
    }
    return v;
  }
  set(k: K, v: V) {
    if (this.map.has(k)) this.map.delete(k);
    this.map.set(k, v);
    if (this.map.size > this.max) this.map.delete(this.map.keys().next().value as K);
  }
}

export const EMPTY_TREE = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";
export const NULL_SHA = "0000000000000000000000000000000000000000";

export class Git {
  private cat: CatFile;
  private blobCache = new LRU<string, string | null>(2000);

  constructor(public dir: string) {
    this.cat = new CatFile(dir);
  }

  async run(args: string[], opts: RunOpts = {}): Promise<string> {
    const r = await runRaw(this.dir, args, opts);
    if (r.code !== 0 && !opts.allowFail) {
      throw new GitError(`git ${args.join(" ")} failed (${r.code}): ${r.stderr.trim()}`, args, r.code, r.stderr);
    }
    return r.stdout.toString("utf8");
  }

  async tryRun(args: string[], opts: RunOpts = {}): Promise<string | null> {
    const r = await runRaw(this.dir, args, opts);
    return r.code === 0 ? r.stdout.toString("utf8") : null;
  }

  async revParse(ref: string): Promise<string | null> {
    const out = await this.tryRun(["rev-parse", "--verify", "--quiet", ref + "^{commit}"]);
    return out ? out.trim() : null;
  }

  async treeOf(commit: string): Promise<string> {
    return (await this.run(["rev-parse", commit + "^{tree}"])).trim();
  }

  async mergeBase(a: string, b: string): Promise<string | null> {
    const out = await this.tryRun(["merge-base", a, b]);
    return out ? out.trim() : null;
  }

  async gitDir(): Promise<string> {
    return path.resolve(this.dir, (await this.run(["rev-parse", "--git-dir"])).trim());
  }

  async commonDir(): Promise<string> {
    return path.resolve(this.dir, (await this.run(["rev-parse", "--git-common-dir"])).trim());
  }

  /** Blob contents as UTF-8 text, or null for missing/binary blobs. Cached (blobs are immutable). */
  async blobText(sha: string | null): Promise<string | null> {
    if (!sha || sha === NULL_SHA) return null;
    const hit = this.blobCache.get(sha);
    if (hit !== undefined) return hit;
    const buf = await this.cat.read(sha);
    let text: string | null = null;
    if (buf && !isBinary(buf)) text = buf.toString("utf8");
    this.blobCache.set(sha, text);
    return text;
  }

  async blobRaw(sha: string): Promise<Buffer | null> {
    return this.cat.read(sha);
  }

  /**
   * Capture the working tree (HEAD + staged + unstaged + untracked, honouring .gitignore) as a tree object,
   * without touching the user's real index.
   */
  async worktreeTree(): Promise<{ head: string | null; tree: string }> {
    const head = await this.revParse("HEAD");
    const gitDir = await this.gitDir();
    const tmp = mkdtempSync(path.join(tmpdir(), "review-idx-"));
    const idx = path.join(tmp, "index");
    try {
      const realIdx = path.join(gitDir, "index");
      // Copying the real index keeps stat info, so `add -A` only rehashes files that actually changed. The copy keeps
      // the index's mtime too: git rechecks "racily clean" entries (as new as the index) by content, which catches a
      // same-size edit made in the same second as the last commit.
      if (existsSync(realIdx)) {
        copyFileSync(realIdx, idx);
        const st = statSync(realIdx);
        utimesSync(idx, st.atime, st.mtime);
      }
      else if (head) await this.run(["read-tree", head], { env: { GIT_INDEX_FILE: idx } });
      await this.run(["add", "-A", "--ignore-errors", "."], { env: { GIT_INDEX_FILE: idx }, allowFail: true });
      const tree = (await this.run(["write-tree"], { env: { GIT_INDEX_FILE: idx } })).trim();
      return { head, tree };
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  }

  /** Create a commit object for a tree and pin it under a ref so it can never be garbage-collected. */
  async pin(ref: string, tree: string, parents: string[], message: string): Promise<string> {
    const args = ["commit-tree", tree, ...parents.flatMap((p) => ["-p", p]), "-m", message];
    const sha = (await this.run(args, { env: BOT_IDENTITY })).trim();
    await this.run(["update-ref", ref, sha]);
    return sha;
  }

  async updateRef(ref: string, sha: string) {
    await this.run(["update-ref", ref, sha]);
  }

  async isClean(): Promise<boolean> {
    const out = await this.run(["status", "--porcelain"]);
    return out.trim() === "";
  }

  close() {
    this.cat.close();
  }
}

export function isBinary(buf: Buffer): boolean {
  const n = Math.min(buf.length, 8000);
  for (let i = 0; i < n; i++) if (buf[i] === 0) return true;
  return false;
}

export function shortHash(s: string): string {
  return createHash("sha1").update(s).digest("hex").slice(0, 12);
}

const gitCache = new Map<string, Git>();
export function closeAllGit() {
  for (const g of gitCache.values()) g.close();
  gitCache.clear();
}
export function gitFor(dir: string): Git {
  let g = gitCache.get(dir);
  if (!g) {
    g = new Git(dir);
    gitCache.set(dir, g);
  }
  return g;
}

export function splitLines(text: string | null): string[] {
  if (text == null || text === "") return [];
  const lines = text.split("\n");
  if (lines[lines.length - 1] === "") lines.pop();
  return lines;
}
