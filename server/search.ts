// Searching the code of a revision: `git grep` on the tree the review shows (so it finds exactly that version, not
// whatever the checkout holds now). Fixed strings by default, smart case (case-insensitive unless the query has a
// capital), a regular expression when asked. Results are capped and the search is time-limited: a query that
// matches everything still answers fast.

import { spawn } from "node:child_process";
import { HttpError, changeSetFor, revision, type ReviewRow } from "./reviews.ts";

export interface SearchHit {
  path: string;
  line: number;
  /** the matching line (trimmed to a sensible length) */
  text: string;
  /** the file is part of the change set: the diff can show it */
  inChange: boolean;
}

export interface SearchResult {
  hits: SearchHit[];
  /** more matches than shown */
  truncated: boolean;
  /** a regular expression git could not use */
  error?: string;
}

const MAX_HITS = 300;
const MAX_TEXT = 300;
const TIMEOUT_MS = 5000;

export async function searchCode(review: ReviewRow, seq: number | null, query: string, opts: { regex?: boolean } = {}): Promise<SearchResult> {
  const q = query.trim();
  if (!q) return { hits: [], truncated: false };
  if (q.length > 200) throw new HttpError(400, "The search is too long (200 characters at most).");
  const rev = revision(review.id, seq);
  const inChange = new Set((await changeSetFor(review, rev)).files.map((f) => f.path));
  const args = ["grep", "-z", "-n", "-I", "--no-color", opts.regex ? "-E" : "-F", ...(q === q.toLowerCase() ? ["-i"] : []), "-e", q, rev.head_tree];
  const { lines, truncated, error } = await grep(review.workdir, args);
  if (error) return { hits: [], truncated: false, error };
  const hits: SearchHit[] = [];
  for (const l of lines) {
    // <tree>:<path>\0<line>\0<text>
    const [where, n, ...rest] = l.split("\0");
    const path = where.slice(where.indexOf(":") + 1);
    const text = rest.join("\0");
    hits.push({ path, line: Number(n), text: text.length > MAX_TEXT ? text.slice(0, MAX_TEXT) + "…" : text, inChange: inChange.has(path) });
  }
  // what the diff can show first (in the order git found them), the rest after
  hits.sort((a, b) => Number(b.inChange) - Number(a.inChange));
  return { hits, truncated };
}

/** Run git grep, keeping at most `max` lines; stops it early once there are enough, or when it takes too long. */
export function grep(cwd: string, args: string[], max = MAX_HITS): Promise<{ lines: string[]; truncated: boolean; error?: string }> {
  return new Promise((resolve) => {
    const p = spawn("git", args, { cwd, stdio: ["ignore", "pipe", "pipe"] });
    const lines: string[] = [];
    let buf = "";
    let err = "";
    let truncated = false;
    const stop = () => {
      truncated = true;
      p.kill();
    };
    const timer = setTimeout(stop, TIMEOUT_MS);
    p.stdout.setEncoding("utf8");
    p.stdout.on("data", (d: string) => {
      buf += d;
      let i: number;
      while ((i = buf.indexOf("\n")) >= 0) {
        if (lines.length >= max) return stop();
        lines.push(buf.slice(0, i));
        buf = buf.slice(i + 1);
      }
    });
    p.stderr.on("data", (d) => (err += d));
    p.on("close", (code) => {
      clearTimeout(timer);
      // 1: no match; 128 (fatal): e.g. an invalid regular expression
      if (!truncated && code !== 0 && code !== 1)
        resolve({
          lines: [],
          truncated: false,
          error:
            err
              .replace(/^fatal:\s*/, "")
              .trim()
              .slice(0, 300) || `git grep failed (${code})`,
        });
      else resolve({ lines, truncated });
    });
  });
}
