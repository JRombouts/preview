// Agents: @claude / @codex via their local CLIs, plus any OpenAI-compatible chat endpoint.
//
// Each agent runs in one of three modes:
//   edit  - may change files in the review workdir (comment threads asking for changes)
//   read  - read-only investigation (explanations, diagrams, risk analysis)
//   exec  - may run commands, e.g. to write and run a benchmark in a scratch directory
// Edits show up as a new revision of the change set, so they are reviewed like everything else.

import { spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { dataDir } from "./db.ts";
import { env } from "./env.ts";

export type AgentMode = "edit" | "read" | "exec";

export interface AgentConfig {
  id: string;
  label: string;
  type: "claude-cli" | "codex-cli" | "openai";
  command?: string;
  /** extra CLI args (claude/codex) */
  args?: string[];
  model?: string;
  /** openai: base URL including /v1 */
  baseUrl?: string;
  apiKeyEnv?: string;
  /** openai: extra request body fields */
  extraBody?: Record<string, unknown>;
  color?: string;
}

export interface AgentInfo {
  id: string;
  label: string;
  type: AgentConfig["type"];
  canEdit: boolean;
  canExec: boolean;
  model?: string;
  color?: string;
  available: boolean;
}

function which(cmd: string): boolean {
  if (cmd.includes("/")) return existsSync(cmd);
  const r = spawnSync("sh", ["-c", `command -v ${JSON.stringify(cmd)}`], { encoding: "utf8" });
  return r.status === 0 && !!r.stdout.trim();
}

let cached: AgentConfig[] | null = null;

export function configPath(): string {
  return env("CONFIG") || path.join(dataDir(), "config.json");
}

export function loadAgents(): AgentConfig[] {
  if (cached) return cached;
  let fromFile: AgentConfig[] | null = null;
  const file = configPath();
  if (existsSync(file)) {
    try {
      const raw = JSON.parse(readFileSync(file, "utf8"));
      if (Array.isArray(raw.agents)) fromFile = raw.agents;
    } catch (e) {
      console.warn(`[preview] could not parse ${file}: ${(e as Error).message}`);
    }
  }
  const agents: AgentConfig[] = fromFile ?? [
    { id: "claude", label: "Claude", type: "claude-cli", color: "#d97757" },
    { id: "codex", label: "Codex", type: "codex-cli", color: "#10a37f" },
  ];
  const model = env("OPENAI_MODEL");
  if (!fromFile && model) {
    agents.push({
      id: env("OPENAI_ID") || "gpt",
      label: env("OPENAI_LABEL") || model,
      type: "openai",
      baseUrl: process.env.OPENAI_BASE_URL || "https://api.openai.com/v1",
      apiKeyEnv: "OPENAI_API_KEY",
      model,
    });
  }
  cached = agents;
  return agents;
}

export function agentInfos(): AgentInfo[] {
  return loadAgents().map((a) => ({
    id: a.id,
    label: a.label,
    type: a.type,
    canEdit: a.type !== "openai",
    canExec: a.type !== "openai",
    model: a.model,
    color: a.color,
    available: a.type === "claude-cli" ? which(a.command || "claude") : a.type === "codex-cli" ? which(a.command || "codex") : !!a.baseUrl,
  }));
}

export function getAgent(id: string): AgentConfig | undefined {
  return loadAgents().find((a) => a.id.toLowerCase() === id.toLowerCase());
}

/** @mentions of known agents in a comment body. */
/** The body without its block-quoted lines. */
export function unquoted(body: string): string {
  return body
    .split("\n")
    .filter((l) => !/^\s*>/.test(l))
    .join("\n");
}

export function mentionedAgents(body: string): AgentConfig[] {
  const ids = new Set<string>();
  // ids may contain dots/dashes, but not trailing ones ("ask @claude." mentions "claude"). Quoted lines are
  // someone else's words (e.g. a GitHub comment handed to the session): they address no one here.
  for (const m of unquoted(body).matchAll(/(^|[^\w`])@([A-Za-z][\w-]*(?:\.[\w-]+)*)/g)) ids.add(m[2].toLowerCase());
  return loadAgents().filter((a) => ids.has(a.id.toLowerCase()));
}

export interface RunRequest {
  agent: AgentConfig;
  mode: AgentMode;
  cwd: string;
  prompt: string;
  /** previous session id for follow-ups (claude/codex) */
  session?: string | null;
  /** claude: id for a new session (so it can be recorded before it starts) */
  newSession?: string | null;
  /** claude: start by forking this existing session (--resume <id> --fork-session), keeping its context */
  forkFrom?: string | null;
  /** claude: extra directories the agent may read (e.g. the authoring session's transcripts) */
  addDirs?: string[];
  /** OpenAI-style conversation for stateless agents */
  messages?: { role: "system" | "user" | "assistant"; content: string }[];
  scratchDir?: string;
  /**
   * the working directory is a checkout of someone else's code, cloned from GitHub: its own agent configuration
   * must not run (in `claude -p` a project's hooks run and its MCP servers start unasked)
   */
  untrusted?: boolean;
  onActivity: (line: string) => void;
  signal: AbortSignal;
}

/**
 * claude flags for a checkout of someone else's code: only the user's own settings (no project or local settings,
 * so no project hooks, env or permissions), no MCP servers, no hooks at all.
 */
const UNTRUSTED_CLAUDE_ARGS = [
  "--setting-sources",
  "user",
  "--strict-mcp-config",
  "--mcp-config",
  '{"mcpServers":{}}',
  "--settings",
  '{"disableAllHooks":true}',
];

export interface RunResult {
  text: string;
  session?: string | null;
  costUsd?: number;
}

export async function runAgent(req: RunRequest): Promise<RunResult> {
  switch (req.agent.type) {
    case "claude-cli":
      return runClaude(req);
    case "codex-cli":
      return runCodex(req);
    case "openai":
      return runOpenAI(req);
  }
}

function spawnLines(
  cmd: string,
  args: string[],
  opts: { cwd: string; input: string; signal: AbortSignal; onLine: (l: string) => void },
): Promise<{ code: number | null; stderr: string }> {
  return new Promise((resolve, reject) => {
    const p = spawn(cmd, args, { cwd: opts.cwd, env: { ...process.env }, stdio: ["pipe", "pipe", "pipe"] });
    let buf = "";
    let err = "";
    const kill = () => p.kill("SIGTERM");
    opts.signal.addEventListener("abort", kill, { once: true });
    p.stdout.on("data", (d) => {
      buf += d;
      let i;
      while ((i = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, i);
        buf = buf.slice(i + 1);
        if (line.trim()) opts.onLine(line);
      }
    });
    p.stderr.on("data", (d) => {
      err += d;
      if (err.length > 20000) err = err.slice(-20000);
    });
    p.on("error", reject);
    p.on("close", (code) => {
      opts.signal.removeEventListener("abort", kill);
      if (buf.trim()) opts.onLine(buf);
      resolve({ code, stderr: err });
    });
    p.stdin.on("error", () => {});
    p.stdin.end(opts.input);
  });
}

function summarizeToolUse(name: string, input: Record<string, unknown>): string {
  const pick = (k: string) => (typeof input[k] === "string" ? (input[k] as string) : "");
  const short = (s: string, n = 90) => (s.length > n ? s.slice(0, n - 1) + "…" : s);
  switch (name) {
    case "Read":
    case "Edit":
    case "Write":
    case "MultiEdit":
    case "NotebookEdit":
      return `${name} ${pick("file_path")}`;
    case "Bash":
      return `$ ${short(pick("command"))}`;
    case "Grep":
      return `Grep ${short(pick("pattern"))}${pick("path") ? " in " + pick("path") : ""}`;
    case "Glob":
      return `Glob ${pick("pattern")}`;
    default:
      return name;
  }
}

/**
 * Claude Code tools that reach past the review: messaging the developer's sessions directly, scheduling, remote
 * triggers, notifications. A review agent hands work to the session through the review tool (an `@session`
 * hand-off the reviewer sees and the tool tracks), never around it.
 */
export const AGENT_DENIED_TOOLS = [
  "ListAgents",
  "SendMessage",
  "SendToProject",
  "SendToProjectContext",
  "RemoteTrigger",
  "CronCreate",
  "CronDelete",
  "CronList",
  "ScheduleWakeup",
  "PushNotification",
];

const READ_ONLY_BASH = [
  "git log",
  "git show",
  "git diff",
  "git blame",
  "git grep",
  "git ls-files",
  "git status",
  "ls",
  "wc",
  "head",
  "tail",
  "cat",
  "rg",
  "grep",
];

async function runClaude(req: RunRequest): Promise<RunResult> {
  const a = req.agent;
  const session = req.session || req.newSession || randomUUID();
  const args = ["-p", "--output-format", "stream-json", "--verbose"];
  if (req.session) args.push("--resume", req.session);
  else if (req.forkFrom) args.push("--resume", req.forkFrom, "--fork-session", "--session-id", session);
  else args.push("--session-id", session);
  if (a.model) args.push("--model", a.model);
  if (req.mode === "edit") args.push("--permission-mode", "acceptEdits", "--disallowedTools", AGENT_DENIED_TOOLS.join(","));
  else if (req.mode === "read") {
    // Read-only: no editing tools at all, and Bash limited to read-only inspection commands. `dontAsk` denies
    // anything else instead of prompting. (A post-job snapshot still records any change, as a safety net.)
    args.push(
      "--permission-mode",
      "dontAsk",
      "--tools",
      "Read,Grep,Glob,Bash",
      "--disallowedTools",
      "Edit,Write,NotebookEdit,MultiEdit",
      "--allowedTools",
      READ_ONLY_BASH.map((c) => `Bash(${c}:*)`).join(","),
    );
  } else args.push("--permission-mode", "acceptEdits", "--allowedTools", "Bash", "--disallowedTools", AGENT_DENIED_TOOLS.join(","));
  if (req.untrusted) args.push(...UNTRUSTED_CLAUDE_ARGS);
  if (req.scratchDir) args.push("--add-dir", req.scratchDir);
  for (const d of req.addDirs ?? []) args.push("--add-dir", d);
  args.push(...(a.args ?? []));

  let final = "";
  let lastText = "";
  let cost: number | undefined;
  let isError = false;
  const { code, stderr } = await spawnLines(a.command || "claude", args, {
    cwd: req.cwd,
    input: req.prompt,
    signal: req.signal,
    onLine: (line) => {
      let ev: any;
      try {
        ev = JSON.parse(line);
      } catch {
        return;
      }
      if (ev.type === "assistant" && Array.isArray(ev.message?.content)) {
        for (const c of ev.message.content) {
          if (c.type === "tool_use") req.onActivity(summarizeToolUse(c.name, c.input ?? {}));
          else if (c.type === "text" && c.text?.trim()) {
            lastText = c.text;
            const first = c.text.trim().split("\n")[0];
            req.onActivity(`💬 ${first.length > 120 ? first.slice(0, 119) + "…" : first}`);
          }
        }
      } else if (ev.type === "result") {
        final = typeof ev.result === "string" ? ev.result : lastText;
        cost = ev.total_cost_usd;
        isError = !!ev.is_error;
      }
    },
  });
  if (req.signal.aborted) throw new Error("cancelled");
  if (!final && (code !== 0 || isError)) throw new Error(`claude exited with ${code}: ${stderr.trim().slice(-2000) || "no output"}`);
  return { text: final || lastText || "(no response)", session, costUsd: cost };
}

async function runCodex(req: RunRequest): Promise<RunResult> {
  const a = req.agent;
  const tmp = mkdtempSync(path.join(os.tmpdir(), "review-codex-"));
  const outFile = path.join(tmp, "last.md");
  const sandbox = req.mode === "read" ? "read-only" : "workspace-write";
  const common = ["--json", "--skip-git-repo-check", "-o", outFile, "-c", `sandbox_mode="${sandbox}"`];
  if (a.model) common.push("-m", a.model);
  if (req.scratchDir) common.push("-c", `sandbox_workspace_write.writable_roots=[${JSON.stringify(req.scratchDir)}]`);
  common.push(...(a.args ?? []));
  const args = req.session ? ["exec", "resume", ...common, req.session, "-"] : ["exec", ...common, "-C", req.cwd, "-"];
  let session = req.session ?? null;
  let lastMsg = "";
  try {
    const { code, stderr } = await spawnLines(a.command || "codex", args, {
      cwd: req.cwd,
      input: req.prompt,
      signal: req.signal,
      onLine: (line) => {
        let ev: any;
        try {
          ev = JSON.parse(line);
        } catch {
          return;
        }
        if (ev.type === "thread.started" && ev.thread_id) session = ev.thread_id;
        const item = ev.item;
        if (!item) return;
        if (ev.type === "item.started" && item.type === "command_execution") req.onActivity(`$ ${String(item.command ?? "").slice(0, 100)}`);
        else if (ev.type === "item.completed" && item.type === "file_change") req.onActivity(`Edit ${(item.changes ?? []).map((c: any) => c.path).join(", ")}`);
        else if (ev.type === "item.completed" && item.type === "agent_message") {
          lastMsg = item.text ?? lastMsg;
          const first = String(item.text ?? "")
            .trim()
            .split("\n")[0];
          if (first) req.onActivity(`💬 ${first.slice(0, 120)}`);
        } else if (ev.type === "item.completed" && item.type === "reasoning" && item.text) {
          req.onActivity(`· ${String(item.text).trim().split("\n")[0].slice(0, 120)}`);
        }
      },
    });
    if (req.signal.aborted) throw new Error("cancelled");
    let text = existsSync(outFile) ? readFileSync(outFile, "utf8") : lastMsg;
    if (!text.trim()) text = lastMsg;
    if (!text.trim() && code !== 0) throw new Error(`codex exited with ${code}: ${stderr.trim().slice(-2000)}`);
    return { text: text || "(no response)", session };
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

async function runOpenAI(req: RunRequest): Promise<RunResult> {
  const a = req.agent;
  const key = a.apiKeyEnv ? process.env[a.apiKeyEnv] : undefined;
  const url = (a.baseUrl || "https://api.openai.com/v1").replace(/\/$/, "") + "/chat/completions";
  const messages = req.messages ?? [{ role: "user", content: req.prompt }];
  req.onActivity(`→ ${a.model ?? "model"} @ ${new URL(url).host}`);
  const res = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json", ...(key ? { authorization: `Bearer ${key}` } : {}) },
    body: JSON.stringify({ model: a.model, messages, stream: true, ...(a.extraBody ?? {}) }),
    signal: req.signal,
  });
  if (!res.ok || !res.body) throw new Error(`${url}: HTTP ${res.status} ${(await res.text()).slice(0, 500)}`);
  const reader = res.body.getReader();
  const dec = new TextDecoder();
  let buf = "";
  let text = "";
  let lastReport = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buf += dec.decode(value, { stream: true });
    let i;
    while ((i = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, i).trim();
      buf = buf.slice(i + 1);
      if (!line.startsWith("data:")) continue;
      const data = line.slice(5).trim();
      if (data === "[DONE]") continue;
      try {
        const ev = JSON.parse(data);
        const d = ev.choices?.[0]?.delta?.content;
        if (d) text += d;
      } catch {
        /* ignore keepalives */
      }
    }
    if (text.length - lastReport > 400) {
      lastReport = text.length;
      req.onActivity(`… ${text.length} chars`);
    }
  }
  return { text: text || "(no response)" };
}
