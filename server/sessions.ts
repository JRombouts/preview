// Claude Code sessions as review context.
//
// Claude Code saves every session as JSON lines under ~/.claude/projects/<encoded launch dir>/<session id>.jsonl
// (subagents under <session id>/subagents/*.jsonl). We index transcripts incrementally — only appended bytes are
// read — and link a session to a review when it worked in the same repository on the review's branch. A session
// often spans many branches over days, so what we link is the *slice* of turns on that branch.
//
// The transcript format is internal to Claude Code and changes between versions: everything here is defensive
// and best-effort; unknown entries are ignored. Sessions are only ever addressed by their UUID, resolved against
// the transcripts found under the projects directory (never by a client-supplied path).

import { closeSync, existsSync, openSync, readdirSync, readSync, realpathSync, statSync } from "node:fs";
import { open } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { q } from "./db.ts";
import { env } from "./env.ts";

export function claudeProjectsDir(): string {
  return env("CLAUDE_PROJECTS") || path.join(process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), ".claude"), "projects");
}

export const SESSION_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export interface EditRec {
  id: string;
  tool: string;
  /** absolute path as the session saw it */
  file: string;
  ts: number;
  /** normalised (trimmed, whitespace-collapsed) non-empty lines this edit introduced */
  added: string[];
}

export interface Turn {
  /** 1-based index within the session */
  idx: number;
  uuid: string;
  promptId: string | null;
  start: number;
  end: number | null;
  last: number;
  prompt: string;
  branch: string | null;
  branches: string[];
  cwd: string | null;
  /** assistant text blocks (the last one is the final answer) */
  texts: string[];
  edits: EditRec[];
  tools: Record<string, number>;
  bash: string[];
  /** basenames of files named in this turn's shell commands (evidence that the turn worked on them) */
  mentions: Set<string>;
  /** …in shell commands that write files (sed -i, heredoc scripts with write_text, redirections, patches) */
  writes: Set<string>;
  interrupted: boolean;
  model: string | null;
}

interface Reader {
  offset: number;
  size: number;
  mtimeMs: number;
}

export interface SessionIndex {
  sid: string;
  file: string;
  title: string | null;
  launchCwd: string | null;
  entrypoint: string | null;
  version: string | null;
  firstTs: number | null;
  lastTs: number | null;
  turns: Turn[];
  branchCounts: Map<string, number>;
  reader: Reader;
  subReaders: Map<string, Reader>;
  // parse state carried across incremental reads
  known: Map<string, string | null>;
  pending: Map<string, { turn: Turn; rec: EditRec }>;
  aiTitle: string | null;
}

// ---------------------------------------------------------------------------------------------------------
// Incremental JSONL reading

const CHUNK = 8 << 20;

const fileLocks = new Map<string, Promise<unknown>>();

/** Serialise work per file: incremental readers must never interleave. */
function withFileLock<T>(file: string, fn: () => Promise<T>): Promise<T> {
  const prev = fileLocks.get(file) ?? Promise.resolve();
  const next = prev.catch(() => {}).then(fn);
  fileLocks.set(file, next);
  void next.finally(() => fileLocks.get(file) === next && fileLocks.delete(file)).catch(() => {});
  return next;
}

/**
 * Feed complete lines appended since the last call; returns true when anything was read. Asynchronous and
 * chunked, so scanning hundreds of megabytes of transcripts never stalls the server.
 */
async function readAppended(file: string, r: Reader, onLine: (line: string) => void): Promise<boolean> {
  let st;
  try {
    st = statSync(file);
  } catch {
    return false;
  }
  if (st.size === r.size && st.mtimeMs === r.mtimeMs) return false;
  if (st.size < r.offset) r.offset = 0; // rewritten: start over (caller resets parsed state)
  const fh = await open(file, "r");
  try {
    let pos = r.offset;
    let carry: Buffer | null = null;
    const buf = Buffer.allocUnsafe(CHUNK);
    while (pos < st.size) {
      const { bytesRead: n } = await fh.read(buf, 0, Math.min(CHUNK, st.size - pos), pos);
      if (n <= 0) break;
      pos += n;
      const data: Buffer = carry ? Buffer.concat([carry, buf.subarray(0, n)]) : buf.subarray(0, n);
      const lastNl = data.lastIndexOf(10);
      if (lastNl < 0) {
        carry = Buffer.from(data);
        continue;
      }
      const complete = data.subarray(0, lastNl);
      carry = lastNl + 1 < data.length ? Buffer.from(data.subarray(lastNl + 1)) : null;
      for (const line of complete.toString("utf8").split("\n")) if (line) onLine(line);
      r.offset = pos - (carry?.length ?? 0);
    }
  } finally {
    await fh.close();
  }
  r.size = st.size;
  r.mtimeMs = st.mtimeMs;
  return true;
}

// ---------------------------------------------------------------------------------------------------------
// Transcript parsing

const MAX_PROMPT = 4000;
const MAX_TEXT = 6000;
const MAX_TEXTS = 8;
const MAX_BASH = 40;

/** shell commands that (probably) write files */
const WRITE_CMD = /write_text|\.write\(|open\([^)]*["'][wa]|sed\s+-[a-z]*i|perl\s+-[a-z]*i|cat\s*>|\btee\b|>\s*[\w./]+\.\w|apply_patch|git apply|\bpatch\b|\.replace\(|\bmv\b|\bcp\b/;

/** path-like tokens with an extension, e.g. src/gav/calibration/intrinsics.py */
const FILE_TOKEN = /([\w./-]+\.[A-Za-z][\w]{0,7})\b/g;

export function normLine(s: string): string {
  return s.trim().replace(/\s+/g, " ");
}

function addedLines(oldText: string | null, newText: string): string[] {
  const counts = new Map<string, number>();
  if (oldText) for (const l of oldText.split("\n")) counts.set(l, (counts.get(l) ?? 0) + 1);
  const out = new Set<string>();
  for (const l of newText.split("\n")) {
    const c = counts.get(l) ?? 0;
    if (c > 0) counts.set(l, c - 1);
    else {
      const n = normLine(l);
      if (n) out.add(n);
    }
  }
  return [...out];
}

function promptText(content: unknown): string | null {
  let text: string;
  if (typeof content === "string") text = content;
  else if (Array.isArray(content)) {
    if (content.some((c) => c?.type === "tool_result")) return null;
    const parts = content.filter((c) => c?.type === "text" && typeof c.text === "string").map((c) => c.text as string);
    if (!parts.length) return content.some((c) => c?.type === "image") ? "[image]" : null;
    text = parts.join("\n");
  } else return null;
  const t = text.trim();
  if (!t) return null;
  if (/^<(local-command-stdout|local-command-stderr|local-command-caveat|task-notification|system-reminder)\b/.test(t)) return null;
  const cmd = /<command-name>([^<]*)<\/command-name>/.exec(t);
  if (cmd) {
    const args = /<command-args>([\s\S]*?)<\/command-args>/.exec(t)?.[1]?.trim();
    return `${cmd[1].trim()}${args ? " " + args : ""}`;
  }
  return t;
}

function newTurn(s: SessionIndex, e: any, prompt: string, ts: number): Turn {
  const t: Turn = {
    idx: s.turns.length + 1,
    uuid: String(e?.uuid ?? `${s.sid}:${s.turns.length + 1}`),
    promptId: typeof e?.promptId === "string" ? e.promptId : null,
    start: ts,
    end: null,
    last: ts,
    prompt: prompt.length > MAX_PROMPT ? prompt.slice(0, MAX_PROMPT) + "…" : prompt,
    branch: typeof e?.gitBranch === "string" ? e.gitBranch : null,
    branches: typeof e?.gitBranch === "string" ? [e.gitBranch] : [],
    cwd: typeof e?.cwd === "string" ? e.cwd : null,
    texts: [],
    edits: [],
    tools: {},
    bash: [],
    mentions: new Set(),
    writes: new Set(),
    interrupted: false,
    model: null,
  };
  // the previous turn ended no later than this prompt
  const prev = s.turns[s.turns.length - 1];
  if (prev && prev.end === null) prev.end = prev.last;
  s.pending.clear();
  s.turns.push(t);
  return t;
}

function currentTurn(s: SessionIndex, e: any, ts: number): Turn {
  return s.turns[s.turns.length - 1] ?? newTurn(s, e, "(session start)", ts);
}

function recordEdit(s: SessionIndex, turn: Turn, id: string, tool: string, input: any, ts: number) {
  const file = typeof input?.file_path === "string" ? input.file_path : null;
  if (!file) return;
  let added: string[] = [];
  const known = s.known.get(file);
  if (tool === "Write" && typeof input.content === "string") {
    added = addedLines(known ?? null, input.content);
    s.known.set(file, input.content.length < 2_000_000 ? input.content : null);
  } else if (tool === "Edit" && typeof input.new_string === "string") {
    const old = typeof input.old_string === "string" ? input.old_string : "";
    added = addedLines(old, input.new_string);
    if (typeof known === "string" && old && known.includes(old)) s.known.set(file, input.replace_all ? known.split(old).join(input.new_string) : known.replace(old, () => input.new_string));
    else s.known.set(file, null);
  } else if (tool === "MultiEdit" && Array.isArray(input.edits)) {
    const set = new Set<string>();
    let k = typeof known === "string" ? known : null;
    for (const ed of input.edits) {
      if (typeof ed?.new_string !== "string") continue;
      const old = typeof ed.old_string === "string" ? ed.old_string : "";
      for (const l of addedLines(old, ed.new_string)) set.add(l);
      if (k !== null && old && k.includes(old)) k = ed.replace_all ? k.split(old).join(ed.new_string) : k.replace(old, () => ed.new_string);
      else k = null;
    }
    added = [...set];
    s.known.set(file, k);
  } else return;
  const rec: EditRec = { id, tool, file, ts, added };
  turn.edits.push(rec);
  if (id) s.pending.set(id, { turn, rec });
}

function parseLine(s: SessionIndex, line: string) {
  // Cheap pre-filter: most bytes are API request records and tool results we do not need.
  if (line.startsWith('{"type":"api-request') || line.startsWith('{"type":"data-flow')) return;
  if (line.startsWith('{"type":"custom-title"') || line.startsWith('{"type":"ai-title"') || line.startsWith('{"type":"agent-name"')) {
    try {
      const e = JSON.parse(line);
      if (e.type === "custom-title" && e.customTitle) s.title = String(e.customTitle);
      else if (e.type === "agent-name" && e.agentName && !s.title) s.title = String(e.agentName);
      else if (e.type === "ai-title" && e.aiTitle) s.aiTitle = String(e.aiTitle);
    } catch {
      /* ignore */
    }
    return;
  }
  const isUser = line.includes('"type":"user"');
  const isAsst = !isUser && line.includes('"type":"assistant"');
  const isTurnEnd = line.includes('"subtype":"turn_duration"');
  const isToolResult = isUser && (line.includes('"toolUseResult"') || line.includes('"tool_result"'));
  if (isToolResult && !line.includes('"is_error":true')) {
    // Successful tool result: only bookkeeping (timestamps) matters, and the edit stays.
    return;
  }
  if (!isUser && !isAsst && !isTurnEnd) return;
  let e: any;
  try {
    e = JSON.parse(line);
  } catch {
    return;
  }
  const ts = Date.parse(e.timestamp ?? "") || s.lastTs || 0;
  if (ts) {
    s.firstTs ??= ts;
    s.lastTs = Math.max(s.lastTs ?? 0, ts);
  }
  if (typeof e.cwd === "string" && !s.launchCwd) s.launchCwd = e.cwd;
  if (typeof e.entrypoint === "string" && !s.entrypoint) s.entrypoint = e.entrypoint;
  if (typeof e.version === "string") s.version = e.version;
  const branch = typeof e.gitBranch === "string" ? e.gitBranch : null;
  if (branch) s.branchCounts.set(branch, (s.branchCounts.get(branch) ?? 0) + 1);

  if (e.type === "system" && e.subtype === "turn_duration") {
    const t = s.turns[s.turns.length - 1];
    if (t) t.end = ts || t.last;
    return;
  }
  if (e.type === "user") {
    const content = e.message?.content;
    if (Array.isArray(content) && content.some((c: any) => c?.type === "tool_result")) {
      for (const c of content) {
        if (c?.type === "tool_result" && c.is_error) {
          const p = s.pending.get(c.tool_use_id);
          if (p) {
            p.turn.edits = p.turn.edits.filter((x) => x !== p.rec);
            s.known.set(p.rec.file, null);
            s.pending.delete(c.tool_use_id);
          }
        }
      }
      const t = s.turns[s.turns.length - 1];
      if (t && ts) t.last = Math.max(t.last, ts);
      return;
    }
    if (e.isMeta || e.isCompactSummary || e.isSidechain || e.isVisibleInTranscriptOnly) return;
    const text = promptText(content);
    if (text === null) return;
    if (text.startsWith("[Request interrupted")) {
      const t = s.turns[s.turns.length - 1];
      if (t) t.interrupted = true;
      return;
    }
    const cur = s.turns[s.turns.length - 1];
    if (cur && cur.promptId && e.promptId === cur.promptId) {
      // same prompt (e.g. a message queued while the turn was running): part of the same turn
      cur.prompt = (cur.prompt + "\n\n" + text).slice(0, MAX_PROMPT);
      return;
    }
    newTurn(s, e, text, ts);
    return;
  }
  if (e.type === "assistant") {
    const t = currentTurn(s, e, ts);
    if (ts) t.last = Math.max(t.last, ts);
    if (branch && !t.branches.includes(branch)) t.branches.push(branch);
    if (typeof e.message?.model === "string" && !e.message.model.startsWith("<")) t.model = e.message.model;
    const content = Array.isArray(e.message?.content) ? e.message.content : [];
    for (const c of content) {
      if (c?.type === "text" && typeof c.text === "string" && c.text.trim() && !e.isSidechain) {
        t.texts.push(c.text.length > MAX_TEXT ? c.text.slice(0, MAX_TEXT) + "…" : c.text);
        if (t.texts.length > MAX_TEXTS) t.texts.splice(0, t.texts.length - MAX_TEXTS);
      } else if (c?.type === "tool_use" && typeof c.name === "string") {
        t.tools[c.name] = (t.tools[c.name] ?? 0) + 1;
        if (c.name === "Edit" || c.name === "Write" || c.name === "MultiEdit") recordEdit(s, t, String(c.id ?? ""), c.name, c.input, ts);
        else if (c.name === "Bash" && typeof c.input?.command === "string") {
          const cmd: string = c.input.command;
          if (t.bash.length < MAX_BASH) t.bash.push(cmd.slice(0, 200));
          if (t.mentions.size < 500) {
            const writes = WRITE_CMD.test(cmd);
            for (const m of cmd.matchAll(FILE_TOKEN)) {
              const b = m[1].split("/").pop()!;
              t.mentions.add(b);
              if (writes) t.writes.add(b);
            }
          }
        }
      }
    }
  }
}

/** Subagent transcripts: only their edits matter, attributed to the parent turn running at that time. */
function parseSubagentLine(s: SessionIndex, known: Map<string, string | null>, line: string) {
  if (!line.includes('"type":"assistant"') || !(line.includes('"Edit"') || line.includes('"Write"') || line.includes('"MultiEdit"'))) return;
  let e: any;
  try {
    e = JSON.parse(line);
  } catch {
    return;
  }
  const ts = Date.parse(e.timestamp ?? "") || 0;
  let turn: Turn | undefined;
  for (let i = s.turns.length - 1; i >= 0; i--)
    if (s.turns[i].start <= ts) {
      turn = s.turns[i];
      break;
    }
  if (!turn) return;
  const saved = s.known;
  s.known = known;
  try {
    for (const c of Array.isArray(e.message?.content) ? e.message.content : [])
      if (c?.type === "tool_use" && (c.name === "Edit" || c.name === "Write" || c.name === "MultiEdit")) recordEdit(s, turn, "", `${c.name} (subagent)`.replace(" (subagent)", ""), c.input, ts);
  } finally {
    s.known = saved;
  }
}

// ---------------------------------------------------------------------------------------------------------
// Index of all transcripts

interface FileHead {
  sid: string;
  file: string;
  launchCwd: string | null;
  size: number;
  mtimeMs: number;
}

const indexes = new Map<string, SessionIndex>();
const subKnown = new Map<string, Map<string, string | null>>();

function emptyIndex(sid: string, file: string): SessionIndex {
  return {
    sid,
    file,
    title: null,
    aiTitle: null,
    launchCwd: null,
    entrypoint: null,
    version: null,
    firstTs: null,
    lastTs: null,
    turns: [],
    branchCounts: new Map(),
    reader: { offset: 0, size: 0, mtimeMs: 0 },
    subReaders: new Map(),
    known: new Map(),
    pending: new Map(),
  };
}

/** Bring a session's index up to date with its transcript (cheap when nothing was appended). */
export function refreshIndex(sid: string, file: string): Promise<SessionIndex> {
  return withFileLock(file, () => refreshIndexNow(sid, file));
}

async function refreshIndexNow(sid: string, file: string): Promise<SessionIndex> {
  let s = indexes.get(sid);
  if (!s || s.file !== file) indexes.set(sid, (s = emptyIndex(sid, file)));
  const before = s.reader.offset;
  try {
    if (statSync(file).size < before) indexes.set(sid, (s = emptyIndex(sid, file)));
  } catch {
    return s;
  }
  const idx = s;
  await readAppended(file, idx.reader, (l) => parseLine(idx, l));
  // Subagents
  const subDir = path.join(path.dirname(file), sid, "subagents");
  let subs: string[] = [];
  try {
    subs = readdirSync(subDir).filter((f) => f.endsWith(".jsonl"));
  } catch {
    /* none */
  }
  for (const f of subs) {
    const p = path.join(subDir, f);
    let r = idx.subReaders.get(p);
    if (!r) idx.subReaders.set(p, (r = { offset: 0, size: 0, mtimeMs: 0 }));
    let k = subKnown.get(p);
    if (!k) subKnown.set(p, (k = new Map()));
    const kk = k;
    await readAppended(p, r, (l) => parseSubagentLine(idx, kk, l));
  }
  return idx;
}

const heads = new Map<string, FileHead>();

/** First cwd recorded in a transcript (the directory the session was started in). */
function readHead(sid: string, file: string, size: number, mtimeMs: number): FileHead {
  const cached = heads.get(file);
  if (cached && (cached.launchCwd || cached.size === size)) return { ...cached, size, mtimeMs };
  let launchCwd: string | null = null;
  try {
    const fd = openSync(file, "r");
    try {
      const buf = Buffer.allocUnsafe(Math.min(size, 1 << 20));
      const n = readSync(fd, buf, 0, buf.length, 0);
      const m = /"cwd":"((?:[^"\\]|\\.)*)"/.exec(buf.subarray(0, n).toString("utf8"));
      if (m) launchCwd = JSON.parse(`"${m[1]}"`);
    } finally {
      closeSync(fd);
    }
  } catch {
    /* unreadable */
  }
  const h = { sid, file, launchCwd, size, mtimeMs };
  heads.set(file, h);
  return h;
}

let listCache: { at: number; files: FileHead[] } | null = null;

/** All top-level session transcripts (cached for a few seconds). */
export function listTranscripts(): FileHead[] {
  if (listCache && Date.now() - listCache.at < 4000) return listCache.files;
  const root = claudeProjectsDir();
  const out: FileHead[] = [];
  let dirs: string[] = [];
  try {
    dirs = readdirSync(root);
  } catch {
    /* no Claude Code */
  }
  for (const d of dirs) {
    const dir = path.join(root, d);
    let names: string[];
    try {
      names = readdirSync(dir);
    } catch {
      continue;
    }
    for (const n of names) {
      if (!n.endsWith(".jsonl")) continue;
      const sid = n.slice(0, -6);
      if (!SESSION_ID_RE.test(sid)) continue;
      const file = path.join(dir, n);
      let st;
      try {
        st = statSync(file);
      } catch {
        continue;
      }
      out.push(readHead(sid, file, st.size, st.mtimeMs));
    }
  }
  listCache = { at: Date.now(), files: out };
  return out;
}

export function transcriptFor(sid: string): FileHead | null {
  if (!SESSION_ID_RE.test(sid)) return null;
  return listTranscripts().find((f) => f.sid === sid) ?? null;
}

// ---------------------------------------------------------------------------------------------------------
// Repository identity

export interface RepoId {
  top: string;
  common: string;
  /** GitHub slugs of all remotes (a fork's checkout usually has the upstream as a second remote) */
  slugs: string[];
  /** root commits: identifies the project across clones and forks */
  roots: string[];
}

const repoCache = new Map<string, { at: number; id: RepoId | null }>();

function git(cwd: string, args: string[]): Promise<string | null> {
  return new Promise((resolve) => {
    if (!existsSync(cwd)) return resolve(null);
    const p = spawn("git", args, { cwd, stdio: ["ignore", "pipe", "ignore"] });
    let out = "";
    p.stdout.on("data", (d) => (out += d));
    p.on("error", () => resolve(null));
    p.on("close", (code) => resolve(code === 0 ? out.trim() : null));
  });
}

export function slugOf(url: string | null): string | null {
  if (!url) return null;
  const m = /github\.com[:/]([^/\s]+\/[^/\s]+?)(?:\.git)?\/?$/.exec(url.trim());
  return m ? m[1].toLowerCase() : null;
}

export async function repoIdentity(cwd: string): Promise<RepoId | null> {
  const hit = repoCache.get(cwd);
  if (hit && Date.now() - hit.at < 10 * 60_000) return hit.id;
  let id: RepoId | null = null;
  const out = await git(cwd, ["rev-parse", "--show-toplevel", "--git-common-dir"]);
  if (out) {
    const [top, commonRel] = out.split("\n");
    let common = path.resolve(cwd, commonRel);
    try {
      common = realpathSync(common);
    } catch {
      /* keep */
    }
    const remotes = (await git(cwd, ["config", "--get-regexp", "^remote\\..*\\.url$"])) ?? "";
    const slugs = [...new Set(remotes.split("\n").map((l) => slugOf(l.split(/\s+/)[1] ?? "")).filter((x): x is string => !!x))];
    const roots = ((await git(cwd, ["rev-list", "--max-parents=0", "HEAD"])) ?? "").split("\n").filter(Boolean);
    id = { top, common, slugs, roots };
  }
  repoCache.set(cwd, { at: Date.now(), id });
  return id;
}

export function sameRepo(a: RepoId, b: RepoId): boolean {
  return a.common === b.common || a.slugs.some((s) => b.slugs.includes(s)) || a.roots.some((r) => b.roots.includes(r));
}

// ---------------------------------------------------------------------------------------------------------
// Quick "does this transcript mention branch X" scan (incremental), to avoid fully parsing unrelated sessions.

const branchScan = new Map<string, { reader: Reader; found: boolean }>();

function mentionsBranch(file: string, branch: string): Promise<boolean> {
  return withFileLock(file + "\0scan", () => mentionsBranchNow(file, branch));
}

async function mentionsBranchNow(file: string, branch: string): Promise<boolean> {
  const key = file + "\0" + branch;
  let s = branchScan.get(key);
  if (!s) branchScan.set(key, (s = { reader: { offset: 0, size: 0, mtimeMs: 0 }, found: false }));
  if (s.found) return true;
  const needle = `"gitBranch":${JSON.stringify(branch)}`;
  const st = s;
  await readAppended(file, st.reader, (l) => {
    if (!st.found && l.includes(needle)) st.found = true;
  });
  return st.found;
}

// ---------------------------------------------------------------------------------------------------------
// Linking sessions to a review

export interface SessionLinkInput {
  reviewId: number;
  repo: RepoId | null;
  branch: string | null;
  /** sessions started in these directories are this tool's own (agent jobs in review worktrees) */
  ownDirs?: string[];
}

export interface LinkedSession {
  index: SessionIndex;
  repo: RepoId | null;
  state: "auto" | "pinned";
}

export interface CandidateSession {
  sid: string;
  launchCwd: string | null;
  mtimeMs: number;
  size: number;
  state: "pinned" | "hidden" | "auto" | "none";
}

function spawnedIds(): Set<string> {
  return new Set(q<{ session_id: string }>("select session_id from spawned_sessions").map((r) => r.session_id));
}

function overrides(reviewId: number): Map<string, "pinned" | "hidden"> {
  return new Map(q<{ session_id: string; state: "pinned" | "hidden" }>("select session_id, state from review_sessions where review_id = ?", reviewId).map((r) => [r.session_id, r.state]));
}

export async function discoverSessions(input: SessionLinkInput): Promise<{ linked: LinkedSession[]; candidates: CandidateSession[] }> {
  const spawned = spawnedIds();
  const ov = overrides(input.reviewId);
  const candidates: CandidateSession[] = [];
  const linked: LinkedSession[] = [];
  for (const h of listTranscripts()) {
    if (spawned.has(h.sid) || !h.launchCwd) continue;
    if (input.ownDirs?.some((d) => (h.launchCwd + "/").startsWith(d.replace(/\/?$/, "/")))) continue;
    const pinned = ov.get(h.sid) === "pinned";
    const repo = await repoIdentity(h.launchCwd);
    const same = !!repo && !!input.repo && sameRepo(repo, input.repo);
    if (!same && !pinned) continue;
    const hidden = ov.get(h.sid) === "hidden";
    const onBranch = !!input.branch && (await mentionsBranch(h.file, input.branch));
    const state: CandidateSession["state"] = pinned ? "pinned" : hidden ? "hidden" : onBranch ? "auto" : "none";
    candidates.push({ sid: h.sid, launchCwd: h.launchCwd, mtimeMs: h.mtimeMs, size: h.size, state });
    if (state === "pinned" || state === "auto") linked.push({ index: await refreshIndex(h.sid, h.file), repo, state });
  }
  candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return { linked, candidates };
}

/** Turns of a linked session that are relevant to the review: on its branch (all turns if the branch is unknown). */
export function branchTurns(s: SessionIndex, branch: string | null): Turn[] {
  if (!branch) return s.turns;
  return s.turns.filter((t) => t.branches.includes(branch) || t.branch === branch);
}

export function turnKey(sid: string, idx: number): string {
  return `${sid}:${idx}`;
}

export function parseTurnKey(key: string): { sid: string; idx: number } | null {
  const m = /^([0-9a-f-]{36}):(\d+)$/.exec(key);
  return m && SESSION_ID_RE.test(m[1]) ? { sid: m[1], idx: Number(m[2]) } : null;
}

export function sessionTitle(s: SessionIndex): string {
  return s.title || s.aiTitle || (s.launchCwd ? path.basename(s.launchCwd) : s.sid.slice(0, 8));
}

/** A session counts as live when its transcript was written to recently; busy when its last turn has not ended. */
export function liveness(s: SessionIndex): { live: boolean; busy: boolean } {
  const recent = Date.now() - s.reader.mtimeMs < 15 * 60_000;
  const last = s.turns[s.turns.length - 1];
  return { live: recent, busy: recent && !!last && last.end === null && Date.now() - last.last < 15 * 60_000 };
}

export function finalText(t: Turn): string {
  return t.texts[t.texts.length - 1] ?? "";
}
