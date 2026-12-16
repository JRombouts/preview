// SQLite persistence (node:sqlite, no native deps). All review state that is not a git object lives here.

import { existsSync, mkdirSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { env } from "./env.ts";

// node:sqlite prints an ExperimentalWarning on import; silence just that one.
const origEmit = process.emitWarning;
process.emitWarning = function (warning: string | Error, ...rest: unknown[]) {
  const msg = typeof warning === "string" ? warning : warning?.message;
  if (msg && msg.includes("SQLite")) return;
  return (origEmit as (...a: unknown[]) => void).call(process, warning, ...rest);
} as typeof process.emitWarning;
const { DatabaseSync } = await import("node:sqlite");

export function dataDir(): string {
  const share = process.env.XDG_DATA_HOME || path.join(os.homedir(), ".local", "share");
  // the data of an install from before the rename to preview stays where it is (it holds absolute paths into it)
  const legacy = path.join(share, "review");
  const dir =
    env("DATA_DIR") || (existsSync(path.join(legacy, "review.db")) && !existsSync(path.join(share, "preview")) ? legacy : path.join(share, "preview"));
  mkdirSync(dir, { recursive: true });
  return dir;
}

type DB = InstanceType<typeof DatabaseSync>;
let db: DB | null = null;

const SCHEMA = `
pragma journal_mode = wal;
pragma foreign_keys = on;

create table if not exists reviews (
  id integer primary key,
  title text not null,
  repo_path text not null,
  workdir text not null,
  source text not null,            -- 'local' | 'github'
  base_ref text not null,
  head_ref text not null,          -- 'WORKTREE' or a ref
  pr_number integer,
  pr_url text,
  gh_slug text,
  description text,
  created_at integer not null,
  updated_at integer not null,
  archived integer not null default 0
);

create table if not exists revisions (
  id integer primary key,
  review_id integer not null references reviews(id) on delete cascade,
  seq integer not null,
  base_commit text not null,
  base_tree text not null,
  head_commit text,
  head_tree text not null,
  snapshot_commit text not null,
  cause text not null,
  files integer not null default 0,
  added integer not null default 0,
  deleted integer not null default 0,
  created_at integer not null,
  unique (review_id, seq)
);

-- A mark says: "on revision rev_seq, in this blob, these lines were <kind> = value".
-- Marks are immutable events; the current state of a line is the latest mark that maps onto it.
create table if not exists marks (
  id integer primary key,
  review_id integer not null references reviews(id) on delete cascade,
  rev_seq integer not null,
  path text not null,
  side text not null,              -- 'head' (added lines) | 'base' (deleted lines)
  blob text not null,
  lines text not null,             -- JSON [[from,to],...] inclusive ranges
  kind text not null,              -- 'reviewed' | 'seen'
  value integer not null,
  user text not null default 'me',
  created_at integer not null
);
create index if not exists marks_by_path on marks(review_id, path);

-- File checkpoint: the latest revision at which the user had reviewed 100% of the file.
create table if not exists checkpoints (
  review_id integer not null references reviews(id) on delete cascade,
  path text not null,
  rev_seq integer not null,
  user text not null default 'me',
  created_at integer not null,
  primary key (review_id, path, rev_seq, user)
);

create table if not exists threads (
  id integer primary key,
  review_id integer not null references reviews(id) on delete cascade,
  rev_seq integer not null,
  path text,                       -- null = change-set level
  side text,                       -- 'head' | 'base'
  blob text,
  line_start integer,
  line_end integer,
  excerpt text,                    -- code at creation time (for outdated threads)
  kind text not null default 'comment',  -- 'comment' | 'explain'
  status text not null default 'open',   -- 'open' | 'resolved'
  agent_sessions text not null default '{}', -- JSON agentId -> session id (for follow-ups)
  created_at integer not null,
  updated_at integer not null
);
create index if not exists threads_by_review on threads(review_id);

create table if not exists comments (
  id integer primary key,
  thread_id integer not null references threads(id) on delete cascade,
  author text not null,            -- 'me' or an agent id
  body text not null,
  job_id integer,
  created_at integer not null
);

create table if not exists jobs (
  id integer primary key,
  review_id integer not null references reviews(id) on delete cascade,
  thread_id integer references threads(id) on delete set null,
  agent text not null,
  kind text not null,              -- 'comment' | 'explain'
  status text not null,            -- 'queued' | 'running' | 'done' | 'error' | 'cancelled'
  activity text not null default '[]',
  result text,
  error text,
  rev_before integer,
  rev_after integer,
  created_at integer not null,
  finished_at integer
);

-- Claude Code sessions linked to a review. Discovery is automatic (same repository + branch); this table only
-- holds the reviewer's overrides.
create table if not exists review_sessions (
  review_id integer not null references reviews(id) on delete cascade,
  session_id text not null,
  state text not null,             -- 'pinned' | 'hidden'
  primary key (review_id, session_id)
);

-- What the developer's main session has already been told about (UserPromptSubmit hook / MCP), per review.
create table if not exists session_inbox (
  review_id integer not null references reviews(id) on delete cascade,
  session_key text not null,       -- Claude Code session id, or 'cwd:<dir>'
  last_comment_id integer not null default 0,
  primary key (review_id, session_key)
);

-- Comments imported from the pull request on GitHub (read-only mirror; nothing is posted back).
create table if not exists github_comments (
  review_id integer not null references reviews(id) on delete cascade,
  gh_kind text not null,           -- 'review_comment' | 'issue_comment' | 'review'
  gh_id integer not null,
  thread_id integer not null references threads(id) on delete cascade,
  comment_id integer not null references comments(id) on delete cascade,
  gh_updated text,
  gh_resolved integer,             -- GitHub's resolved state of the thread, as last seen (root comments)
  primary key (review_id, gh_kind, gh_id)
);

-- The developer's session's proposed reply to a GitHub comment thread (one per thread). Never posted by itself:
-- the reviewer sees its text, exactly what would be posted, and posts it, edits it or discards it.
create table if not exists github_drafts (
  thread_id integer primary key references threads(id) on delete cascade,
  author text not null,
  body text not null,              -- as the session wrote it
  text text not null,              -- exactly what would be posted (a conversation reply starts with a quote)
  created_at integer not null,
  updated_at integer not null
);

-- The reviewer's comments waiting to go to GitHub with their next review ("pending", as on GitHub), and those in a
-- review just submitted whose GitHub comment is not matched yet ("posted": the next comment sync matches it by text).
create table if not exists github_pending (
  comment_id integer primary key references comments(id) on delete cascade,
  review_id integer not null references reviews(id) on delete cascade,
  state text not null default 'pending',  -- 'pending' | 'posted'
  text text,                               -- posted: exactly what was posted
  gh_review integer,                       -- posted: the GitHub review it went out with
  error text,                              -- pending: why it could not be posted last time
  created_at integer not null
);

-- Sessions this tool started itself (agent jobs, forks): never mistaken for an authoring session.
create table if not exists spawned_sessions (
  session_id text primary key,
  review_id integer,
  created_at integer not null
);
`;

/** Columns added after the first release (create table if not exists does not alter existing tables). */
const COLUMNS: [table: string, column: string, def: string][] = [
  ["reviews", "head_branch", "text"],
  ["reviews", "prefs", "text not null default '{}'"],
  ["session_inbox", "last_job_id", "integer not null default 0"],
  ["comments", "url", "text"],
  // the developer's repository for a PR review (its local branch is reviewed before it is pushed)
  ["reviews", "dev_repo", "text"],
  // JSON: where the PR stands on GitHub against the review (see PrStatus in reviews.ts)
  ["reviews", "pr_status", "text"],
  // the pull request's title and description: who wrote the current text ("me", the session's name, or "github" once
  // the PR is open and its description is mirrored here), when, and the draft if GitHub's differs from it
  ["reviews", "description_by", "text"],
  ["reviews", "description_at", "integer"],
  ["reviews", "description_draft", "text"],
  // who wrote the title as the pull request's title (null: the review's generated name)
  ["reviews", "title_by", "text"],
  // 'review' (a change: base → head) or 'explore' (a whole codebase, to understand it; see explore.ts)
  ["reviews", "kind", "text not null default 'review'"],
  // what a revision is against (see base.ts): the ref it was found as, that branch's name, and why that one
  ["revisions", "base_ref", "text"],
  ["revisions", "base_branch", "text"],
  ["revisions", "base_why", "text"],
];

export function getDb(): DB {
  if (db) return db;
  const file = env("DB") || path.join(dataDir(), "review.db");
  db = new DatabaseSync(file);
  db.exec(SCHEMA);
  for (const [table, column, def] of COLUMNS) {
    const cols = db.prepare(`pragma table_info(${table})`).all() as { name: string }[];
    if (!cols.some((c) => c.name === column)) db.exec(`alter table ${table} add column ${column} ${def}`);
  }
  // Sessions started by agent jobs before spawned_sessions existed.
  for (const r of db.prepare("select review_id, agent_sessions from threads where agent_sessions != '{}'").all() as {
    review_id: number;
    agent_sessions: string;
  }[]) {
    try {
      for (const sid of Object.values(JSON.parse(r.agent_sessions) as Record<string, string>))
        if (/^[0-9a-f-]{36}$/.test(sid))
          db.prepare("insert or ignore into spawned_sessions (session_id, review_id, created_at) values (?, ?, ?)").run(sid, r.review_id, Date.now());
    } catch {
      /* ignore malformed */
    }
  }
  return db;
}

export function now(): number {
  return Date.now();
}

export function q<T = Record<string, unknown>>(sql: string, ...params: unknown[]): T[] {
  return getDb()
    .prepare(sql)
    .all(...(params as never[])) as T[];
}
export function q1<T = Record<string, unknown>>(sql: string, ...params: unknown[]): T | undefined {
  return getDb()
    .prepare(sql)
    .get(...(params as never[])) as T | undefined;
}
export function exec(sql: string, ...params: unknown[]): { lastInsertRowid: number; changes: number } {
  const r = getDb()
    .prepare(sql)
    .run(...(params as never[]));
  return { lastInsertRowid: Number(r.lastInsertRowid), changes: Number(r.changes) };
}
export function tx<T>(fn: () => T): T {
  const d = getDb();
  d.exec("begin");
  try {
    const r = fn();
    d.exec("commit");
    return r;
  } catch (e) {
    d.exec("rollback");
    throw e;
  }
}
