// `preview` command line.
//
//   preview [path] [--base <ref>] [--head <ref>]   review a local repo (default: working tree vs default branch)
//   preview --pr <url | owner/repo#N | N> [path]    review a GitHub pull request
//   preview serve                                   just run the server
//   preview mcp                                     MCP bridge for Claude Code / Codex sessions (stdio)
//   preview setup [--uninstall] [--dry-run]         connect Claude Code and Codex: MCP server + prompt hook
//   preview hooks install|uninstall [--project <dir> | --user] [--dry-run]
//                                                  Claude Code hook that tells a session about review items for it
//
// If a server is already running it is reused; otherwise one is started in this process.

import { spawn } from "node:child_process";
import os from "node:os";
import path from "node:path";
import { DEFAULT_PORT } from "./main.ts";

const argv = process.argv.slice(2);
const flag = (name: string) => {
  const i = argv.indexOf(name);
  if (i < 0) return undefined;
  const v = argv[i + 1];
  argv.splice(i, 2);
  return v;
};
const bool = (name: string) => {
  const i = argv.indexOf(name);
  if (i < 0) return false;
  argv.splice(i, 1);
  return true;
};

const port = Number(flag("--port") ?? DEFAULT_PORT);
const base = `http://localhost:${port}`;

async function alive(): Promise<boolean> {
  try {
    const r = await fetch(`${base}/api/reviews`, { signal: AbortSignal.timeout(800) });
    return r.ok;
  } catch {
    return false;
  }
}

function openBrowser(url: string) {
  const cmd = process.platform === "darwin" ? "open" : process.platform === "win32" ? "cmd" : "xdg-open";
  const args = process.platform === "win32" ? ["/c", "start", url] : [url];
  try {
    spawn(cmd, args, { stdio: "ignore", detached: true }).unref();
  } catch {
    /* no browser */
  }
}

/** Add/remove the UserPromptSubmit hook in one repository's Claude Code settings (`preview setup` does it for all). */
async function hooks(args: string[]) {
  const action = args[0];
  const dry = args.includes("--dry-run");
  const pi = args.indexOf("--project");
  const user = args.includes("--user");
  if ((action !== "install" && action !== "uninstall") || (pi < 0 && !user)) {
    console.log(`preview hooks install|uninstall (--project <repo dir> | --user) [--dry-run]

Adds a UserPromptSubmit hook to Claude Code: on each prompt, if the review tool has items for that session
(comments addressed to @session, or edits made by review agents that are not in its checkout yet), a short note is
added to the prompt's context. It never blocks a prompt and prints nothing when the preview server is not running.
\`preview setup\` installs it (and the MCP server) for all your Claude Code and Codex sessions at once.

  --project <dir>   <dir>/.claude/settings.local.json (just you, just this repository)
  --user            ~/.claude/settings.json (all your sessions)`);
    return;
  }
  const { editHookFile, hookCommand } = await import("./setup.ts");
  const file = user
    ? path.join(process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), ".claude"), "settings.json")
    : path.join(path.resolve(args[pi + 1] ?? "."), ".claude", "settings.local.json");
  const r = editHookFile(file, action === "install" ? hookCommand(port, DEFAULT_PORT) : null, dry);
  if (r === null) {
    console.error(`preview: ${file} is not valid JSON; not touching it.`);
    process.exit(1);
  }
  console.log(`preview: ${r === "unchanged" ? "nothing to do" : `${dry ? "would have " : ""}${r} the UserPromptSubmit hook`} (${file})`);
}

async function main() {
  if (argv[0] === "hooks") {
    await hooks(argv.slice(1));
    return;
  }
  if (argv[0] === "setup") {
    const { setup } = await import("./setup.ts");
    await setup({ uninstall: bool("--uninstall"), dry: bool("--dry-run"), port, defaultPort: DEFAULT_PORT });
    return;
  }
  if (argv[0] === "mcp") {
    process.env.PREVIEW_PORT ??= String(port);
    (await import("./mcp.ts")).runMcp();
    return;
  }
  if (argv[0] === "help" || bool("--help") || bool("-h")) {
    console.log(`preview — local-first code review for agent-written change sets

  preview [path] [--base <ref>] [--head <ref>]   review a local repository (default: working tree vs default branch)
  preview --pr <url | owner/repo#N | N> [path]    review a GitHub pull request (clones if no path is given)
  preview serve                                   run the server only
  preview setup [--uninstall] [--dry-run]         connect Claude Code and Codex (MCP server + prompt hook)
  preview mcp                                     MCP bridge (stdio) for Claude Code / Codex sessions
  preview hooks install (--project <dir> | --user) the prompt hook for one repository only (Claude Code)
Options: --port <n> (default ${DEFAULT_PORT}), --no-open`);
    return;
  }
  const noOpen = bool("--no-open");
  const serveOnly = argv[0] === "serve";
  if (serveOnly) argv.shift();
  const pr = flag("--pr");
  const baseRef = flag("--base");
  const headRef = flag("--head");
  const repo = argv[0] ? path.resolve(argv[0]) : pr ? undefined : process.cwd();

  let ownServer = false;
  if (!(await alive())) {
    process.env.PREVIEW_PORT = String(port);
    const { startServer } = await import("./main.ts");
    startServer(port);
    ownServer = true;
  }
  if (serveOnly) {
    if (!ownServer) console.log(`[preview] already running at ${base}`);
    if (!noOpen) openBrowser(base);
    if (!ownServer) process.exit(0);
    return;
  }
  const res = await fetch(`${base}/api/reviews`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-review": "1" },
    body: JSON.stringify({ repoPath: repo, base: baseRef, head: headRef, pr }),
  });
  const body = await res.json();
  if (!res.ok) {
    console.error(`preview: ${body.error ?? res.statusText}`);
    process.exit(1);
  }
  const url = `${base}/#/r/${body.id}`;
  console.log(`[preview] ${body.title}\n         ${url}`);
  if (!noOpen) openBrowser(url);
  if (!ownServer) process.exit(0);
}

void main();
