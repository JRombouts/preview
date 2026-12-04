// `preview setup`: connects the coding agents installed here (Claude Code and Codex) to the review tool, for all
// your sessions:
//  * the MCP server, through which a session reads the review's feedback, replies in threads, records its commits
//    as revisions and drafts replies for GitHub;
//  * a prompt hook, which tells a session when the review has something for it. It prints nothing otherwise, never
//    blocks a prompt, and stays silent when the preview server isn't running.
// Both run this checkout's scripts with this Node binary, by absolute path (no PATH or version manager involved).
// Running it again only fixes what is missing or stale; --uninstall removes what it added; --dry-run changes nothing.

import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const BIN = path.join(ROOT, "bin", "preview.js");
const HOOK_SCRIPT = path.join(ROOT, "bin", "preview-hook.js");

export interface SetupOptions {
  uninstall: boolean;
  dry: boolean;
  port: number;
  defaultPort: number;
}

/** A shell word (hook commands run through a shell). */
const shq = (s: string) => (/^[\w@%+=:,./-]+$/.test(s) ? s : `'${s.replace(/'/g, `'\\''`)}'`);

function nodeBinary(): string {
  try {
    return realpathSync(process.execPath);
  } catch {
    return process.execPath;
  }
}

function which(cmd: string): string | null {
  for (const dir of (process.env.PATH ?? "").split(path.delimiter)) {
    const f = path.join(dir, cmd);
    if (dir && existsSync(f)) return f;
  }
  return null;
}

function run(cmd: string, args: string[]): { code: number; out: string } {
  const r = spawnSync(cmd, args, { encoding: "utf8", timeout: 60_000, stdio: ["ignore", "pipe", "pipe"] });
  return { code: r.status ?? 1, out: `${r.stdout ?? ""}${r.stderr ?? ""}` };
}

const ok = (s: string) => console.log(`  ✓ ${s}`);
const note = (s: string) => console.log(`  – ${s}`);
const warn = (s: string) => console.log(`  ! ${s}`);

/**
 * Add, update or remove our UserPromptSubmit hook in a hooks file. Claude Code's settings.json and Codex's
 * hooks.json share the shape { hooks: { UserPromptSubmit: [ { hooks: [ { type, command, timeout } ] } ] } }.
 * Everything else in the file is left as it was. Returns what happened, or null when the file is unreadable.
 */
export function editHookFile(file: string, command: string | null, dry: boolean): "added" | "updated" | "removed" | "unchanged" | null {
  let settings: any = {};
  if (existsSync(file)) {
    try {
      settings = JSON.parse(readFileSync(file, "utf8"));
    } catch {
      return null;
    }
  }
  const ours = (h: any) => Array.isArray(h?.hooks) && h.hooks.some((x: any) => typeof x?.command === "string" && x.command.includes("review-hook.js"));
  const list: any[] = settings.hooks?.UserPromptSubmit ?? [];
  const had = list.filter(ours);
  const entry = command ? { hooks: [{ type: "command", command, timeout: 5 }] } : null;
  const same = entry && had.length === 1 && JSON.stringify(had[0]) === JSON.stringify(entry);
  if (same || (!entry && !had.length)) return "unchanged";
  const next = list.filter((h) => !ours(h));
  if (entry) next.push(entry);
  settings.hooks ??= {};
  if (next.length) settings.hooks.UserPromptSubmit = next;
  else delete settings.hooks.UserPromptSubmit;
  if (!Object.keys(settings.hooks).length) delete settings.hooks;
  if (!dry) {
    mkdirSync(path.dirname(file), { recursive: true });
    // nothing else was in it: don't leave an empty file behind
    if (!entry && !Object.keys(settings).length) rmSync(file, { force: true });
    else writeFileSync(file, JSON.stringify(settings, null, 2) + "\n");
  }
  return !entry ? "removed" : had.length ? "updated" : "added";
}

function hookStep(label: string, file: string, command: string | null, dry: boolean) {
  const r = editHookFile(file, command, dry);
  const would = dry ? "would be " : "";
  if (r === null) warn(`${file} is not valid JSON: left alone. Fix it, then run this again.`);
  else if (r === "unchanged") ok(`${label}: ${command ? "already set up" : "not installed"} (${file})`);
  else ok(`${label}: ${would}${r} (${file})`);
}

function claudeCode(o: SetupOptions, node: string, hookCommand: string) {
  const claude = which("claude");
  if (!claude) {
    note("Claude Code: not found (no `claude` on PATH), skipped");
    return;
  }
  console.log("Claude Code");
  const env = o.port !== o.defaultPort ? ["-e", `PREVIEW_PORT=${o.port}`] : [];
  const cur = run(claude, ["mcp", "get", "preview"]);
  const exists = cur.code === 0 && /Scope:\s*User/i.test(cur.out);
  const current = exists && cur.out.includes(BIN) && cur.out.includes(node) && (o.port === o.defaultPort || cur.out.includes(`PREVIEW_PORT=${o.port}`));
  if (o.uninstall) {
    if (!exists) ok("MCP server: not installed");
    else if (o.dry) ok("MCP server: would be removed");
    else {
      const r = run(claude, ["mcp", "remove", "--scope", "user", "preview"]);
      r.code === 0 ? ok("MCP server: removed") : warn(`MCP server: \`claude mcp remove --scope user preview\` failed: ${r.out.trim()}`);
    }
  } else if (current) ok("MCP server: already set up");
  else if (o.dry) ok(`MCP server: would be ${exists ? "updated" : "added"} (claude mcp add --scope user preview -- ${node} ${BIN} mcp)`);
  else {
    if (exists) run(claude, ["mcp", "remove", "--scope", "user", "preview"]);
    const r = run(claude, ["mcp", "add", "--scope", "user", ...env, "preview", "--", node, BIN, "mcp"]);
    r.code === 0
      ? ok(`MCP server: ${exists ? "updated" : "added"} (user scope: every project)`)
      : warn(`MCP server: \`claude mcp add\` failed: ${r.out.trim()}`);
  }
  const dir = process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), ".claude");
  hookStep("prompt hook", path.join(dir, "settings.json"), o.uninstall ? null : hookCommand, o.dry);
}

function codex(o: SetupOptions, node: string, hookCommand: string): boolean {
  const codexBin = which("codex");
  if (!codexBin) {
    note("Codex: not found (no `codex` on PATH), skipped");
    return false;
  }
  console.log("Codex");
  const env = ["PREVIEW_AGENT_NAME=session", ...(o.port !== o.defaultPort ? [`PREVIEW_PORT=${o.port}`] : [])];
  const cur = run(codexBin, ["mcp", "get", "preview", "--json"]);
  let exists = false;
  let current = false;
  if (cur.code === 0) {
    try {
      const t = JSON.parse(cur.out.slice(cur.out.indexOf("{"))).transport ?? {};
      exists = true;
      const want = Object.fromEntries(env.map((e) => e.split("=") as [string, string]));
      current = t.command === node && JSON.stringify(t.args) === JSON.stringify([BIN, "mcp"]) && JSON.stringify(t.env ?? {}) === JSON.stringify(want);
    } catch {
      exists = true;
    }
  }
  if (o.uninstall) {
    if (!exists) ok("MCP server: not installed");
    else if (o.dry) ok("MCP server: would be removed");
    else {
      const r = run(codexBin, ["mcp", "remove", "preview"]);
      r.code === 0 ? ok("MCP server: removed") : warn(`MCP server: \`codex mcp remove preview\` failed: ${r.out.trim()}`);
    }
  } else if (current) ok("MCP server: already set up");
  else if (o.dry) ok(`MCP server: would be ${exists ? "updated" : "added"} (codex mcp add preview -- ${node} ${BIN} mcp)`);
  else {
    if (exists) run(codexBin, ["mcp", "remove", "preview"]);
    const r = run(codexBin, ["mcp", "add", "preview", ...env.flatMap((e) => ["--env", e]), "--", node, BIN, "mcp"]);
    r.code === 0 ? ok(`MCP server: ${exists ? "updated" : "added"}`) : warn(`MCP server: \`codex mcp add\` failed: ${r.out.trim()}`);
  }
  const home = process.env.CODEX_HOME || path.join(os.homedir(), ".codex");
  const before = editHookFile(path.join(home, "hooks.json"), o.uninstall ? null : hookCommand, true);
  hookStep("prompt hook", path.join(home, "hooks.json"), o.uninstall ? null : hookCommand, o.dry);
  try {
    // Codex warns when one layer has hooks in both files
    if (!o.uninstall && /^\s*\[\[?hooks[.\]]/m.test(readFileSync(path.join(home, "config.toml"), "utf8")))
      warn(`${path.join(home, "config.toml")} also defines hooks: Codex prefers one format per directory. Consider moving them into hooks.json.`);
  } catch {
    // no config.toml
  }
  return !o.uninstall && (before === "added" || before === "updated");
}

function checks() {
  console.log("Also needed");
  which("git") ? ok("git") : warn("git: not found. Install git: reviews are of git repositories.");
  const gh = which("gh");
  if (!gh) note("GitHub CLI (`gh`): not found. Only needed to review pull requests: https://cli.github.com");
  else if (run(gh, ["auth", "status"]).code !== 0) warn("GitHub CLI: not signed in. For pull requests, run `gh auth login`.");
  else ok("GitHub CLI, signed in");
  if (!which("claude") && !which("codex")) note(`Another MCP client? Add a stdio server named "preview" that runs: ${nodeBinary()} ${BIN} mcp`);
}

/** The command that runs the prompt hook (absolute paths; the port only when it isn't the default). */
export function hookCommand(port: number, defaultPort: number): string {
  return `${port !== defaultPort ? `PREVIEW_PORT=${port} ` : ""}${shq(nodeBinary())} ${shq(HOOK_SCRIPT)}`;
}

export async function setup(o: SetupOptions) {
  const node = nodeBinary();
  const hookCommand_ = hookCommand(o.port, o.defaultPort);
  console.log(`preview ${o.uninstall ? "setup --uninstall" : "setup"}${o.dry ? " (dry run: nothing is changed)" : ""}\n`);
  claudeCode(o, node, hookCommand_);
  const trust = codex(o, node, hookCommand_);
  if (!o.uninstall) checks();
  console.log("");
  if (o.uninstall) {
    console.log("Done. Sessions that are already running keep the preview tools until they restart.");
    return;
  }
  const running = await fetch(`http://localhost:${o.port}/api/reviews`, { signal: AbortSignal.timeout(800) }).then(
    (r) => r.ok,
    () => false,
  );
  console.log("Next:");
  if (trust) console.log("  • In Codex, run /hooks once and trust the preview hook (Codex skips new hooks until you do).");
  console.log("  • Sessions that are already running pick up the preview tools after a restart (Claude Code: /mcp → reconnect).");
  console.log(
    running
      ? `  • The preview server is running: http://localhost:${o.port}`
      : `  • Start the server and keep it running: \`preview serve\`. Then \`preview\` in a repository, or \`preview --pr <url>\`.`,
  );
}
