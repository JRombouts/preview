export interface Hunk {
  oldStart: number;
  oldCount: number;
  newStart: number;
  newCount: number;
}

export interface Review {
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
  head_branch?: string | null;
  dev_repo?: string | null;
  /** JSON PrStatus (server/reviews.ts), from the last sync with GitHub */
  pr_status?: string | null;
  /** who wrote the description: "me", the session's name, or "github" (mirrored from the open PR) */
  description_by?: string | null;
  description_at?: number | null;
  /** JSON {title, body}: the draft, when the PR was opened with a different title or description */
  description_draft?: string | null;
  /** who wrote the title as the pull request's title (null: the review's generated name) */
  title_by?: string | null;
  /** "review" (a change) or "explore" (a whole codebase, read to understand it) */
  kind?: "review" | "explore";
  revs?: number;
  last_added?: number;
  last_deleted?: number;
  last_files?: number;
  /** what the latest revision is against (see Revision) */
  last_base_ref?: string | null;
  last_base_branch?: string | null;
  last_base_why?: BaseWhy | null;
}

/**
 * Why a revision is against its base (server/base.ts): the one it was `given`, the pull request's base on `github`,
 * the branch of the open review `below` it, or the last commit of the pull request below that was `merged`.
 */
export type BaseWhy = "given" | "github" | "below" | "merged";

export interface Revision {
  id: number;
  seq: number;
  base_commit: string;
  head_commit: string | null;
  head_tree: string;
  cause: string;
  files: number;
  added: number;
  deleted: number;
  created_at: number;
  /** what it is against: the ref it was found as, that branch, and why (null: recorded before this was) */
  base_ref?: string | null;
  base_branch?: string | null;
  base_why?: BaseWhy | null;
}

export interface FileEntry {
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
  total: number;
  reviewed: number;
  fresh: number;
  seen: number;
  baseline: number | null;
  threads: number;
  openThreads: number;
  interAdded?: number;
  interDeleted?: number;
  /** not in the change set: a file of the revision opened to read (a search match, a thread on it) */
  opened?: boolean;
}

export interface LineMeta {
  s?: "r" | "n" | "u";
  seen?: 1;
  ws?: 1;
  mv?: [string, number, 0 | 1];
  ir?: [number, number][];
}

interface Ghost {
  after: number;
  lines: { line: number; text: string }[];
  fromRev: number;
}

export interface FileDetail {
  path: string;
  oldPath: string;
  status: string;
  oldBlob: string | null;
  newBlob: string | null;
  oldLabel: string;
  newLabel: string;
  hunks: Hunk[];
  add: Record<number, LineMeta>;
  del: Record<number, LineMeta>;
  ghosts: Ghost[];
  baseline: number | null;
  checkpoint: number | null;
  compare: number | null;
  binary: boolean;
  /** a file opened outside the change set; note: why it can't be shown (not in this revision, too big, binary) */
  opened?: { note?: string };
}

export interface Comment {
  id: number;
  thread_id: number;
  author: string;
  body: string;
  job_id: number | null;
  created_at: number;
  /** imported from GitHub: the comment there */
  url?: string | null;
  /** the reviewer's comment in their GitHub review: "pending" (not submitted yet) or "posted" (submitted, being matched) */
  gh_pending?: "pending" | "posted" | null;
  /** why it could not be posted the last time the review was submitted */
  gh_error?: string | null;
}

export interface Thread {
  id: number;
  rev_seq: number;
  path: string | null;
  side: "head" | "base" | null;
  line_start: number | null;
  line_end: number | null;
  excerpt: string | null;
  kind: string;
  status: "open" | "resolved";
  created_at: number;
  updated_at: number;
  comments: Comment[];
  anchor: { path: string; side: "head" | "base"; line: number; lineStart: number; approx?: boolean } | null;
  outdated: boolean;
  jobs: { id: number; agent: string; status: string }[];
  /** the developer's session's proposed reply on GitHub: `text` is exactly what would be posted; `inline`: into the
   * review comment's thread there (else a new comment on the PR's conversation) */
  github_draft: { author: string; body: string; text: string; inline: boolean; created_at: number; updated_at: number } | null;
}

export interface Job {
  id: number;
  thread_id: number | null;
  agent: string;
  kind: string;
  status: "queued" | "running" | "done" | "error" | "cancelled";
  activity: string[];
  result: string | null;
  error: string | null;
  rev_before: number | null;
  rev_after: number | null;
  created_at: number;
  finished_at: number | null;
}

export interface Agent {
  id: string;
  label: string;
  type: string;
  canEdit: boolean;
  canExec: boolean;
  model?: string;
  color?: string;
  available: boolean;
}

export interface Template {
  id: string;
  label: string;
  mode: "read" | "edit" | "exec";
  scopes: ("changeset" | "file" | "lines")[];
  hint: string;
}

// ---- authoring sessions & provenance ----

interface SessionInfo {
  sid: string;
  title: string;
  state: "auto" | "pinned";
  cwd: string | null;
  checkout: string | null;
  sameCheckout: boolean;
  firstTs: number | null;
  lastTs: number | null;
  turns: number;
  branchTurns: number;
  live: boolean;
  busy: boolean;
  current: boolean;
  version: string | null;
}

export interface TurnInfo {
  key: string;
  sid: string;
  idx: number;
  session: string;
  start: number;
  end: number | null;
  prompt: string;
  label?: string;
  final: string;
  files: string[];
  tools: Record<string, number>;
  bash: number;
  interrupted: boolean;
  onBranch: boolean;
  branch: string | null;
  model: string | null;
}

export interface TurnDetailInfo extends TurnInfo {
  texts: string[];
  bashCommands: string[];
  edits: { file: string; tool: string; ts: number; lines: number }[];
}

export interface SessionsInfo {
  branch: string | null;
  prefs: {
    author?: "auto" | "fork" | "digest" | "off";
    ghLogin?: string;
    ghNoReply?: number[];
    /** the reviewer's comments go into their GitHub review (unset: by whose PR it is) */
    ghReviewMode?: boolean;
    ghReviewDraft?: { body: string; event: "COMMENT" | "APPROVE" | "REQUEST_CHANGES" } | null;
  };
  sessions: SessionInfo[];
  turns: TurnInfo[];
  candidates: { sid: string; cwd: string | null; mtimeMs: number; size: number; state: string }[];
  /** per session id (or "cwd:<dir>"): comments up to this id have been delivered to it */
  deliveredBy?: Record<string, number>;
}

export interface Attr {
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

export type Via = "r" | "e" | "c" | "s";
export type ProvRange = [number, number, string, Via];

export interface RepoMapInfo {
  rev: number;
  /** [dir ("" = root), weight of its direct files that were not asked about, their count] */
  dirs: [string, number, number][];
  /** [bytes, map weight] per asked-about path */
  sizes: Record<string, [number, number]>;
  estimated: number;
  files: number;
}
