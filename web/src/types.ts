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
  revs?: number;
  last_added?: number;
  last_deleted?: number;
  last_files?: number;
}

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
}

export interface FileEntry {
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
  total: number;
  reviewed: number;
  fresh: number;
  seen: number;
  baseline: number | null;
  threads: number;
  openThreads: number;
  interAdded?: number;
  interDeleted?: number;
}

export interface LineMeta {
  s?: "r" | "n" | "u";
  seen?: 1;
  ws?: 1;
  mv?: [string, number, 0 | 1];
  ir?: [number, number][];
}

export interface Ghost {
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
}

export interface Comment {
  id: number;
  thread_id: number;
  author: string;
  body: string;
  job_id: number | null;
  created_at: number;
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
