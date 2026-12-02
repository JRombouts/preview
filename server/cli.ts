// `review` command line.
//
//   review [path] [--base <ref>] [--head <ref>]   review a local repo (default: working tree vs default branch)
//   review --pr <url | owner/repo#N | N> [path]    review a GitHub pull request
//   review serve                                   just run the server
//   review mcp                                     MCP bridge for Claude Code / Codex sessions (stdio)
//   review hooks install|uninstall [--project <dir> | --user] [--dry-run]
//                                                  Claude Code hook that tells a session about review items for it
//
// If a server is already running it is reused; otherwise one is started in this process.

import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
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

const HOOK_SCRIPT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "bin", "review-hook.js");

/** Add/remove the UserPromptSubmit hook in a Claude Code settings file, leaving everything else untouched. */
function hooks(args: string[]) {
  const action = args[0];
  const dry = args.includes("--dry-run");
  const pi = args.indexOf("--project");
  const user = args.includes("--user");
  if ((action !== "install" && action !== "uninstall") || (pi < 0 && !user)) {
    console.log(`review hooks install|uninstall (--project <repo dir> | --user) [--dry-run]

Adds a UserPromptSubmit hook to Claude Code: on each prompt, if the review tool has items for that session
(comments addressed to @session, or edits made by review agents that are not in its checkout yet), a short note is
added to the prompt's context. It never blocks a prompt and prints nothing when the review server is not running.

  --project <dir>   <dir>/.claude/settings.local.json (just you, just this repository)
  --user            ~/.claude/settings.json (all your sessions)`);
    return;
  }
  const file = user ? path.join(process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), ".claude"), "settings.json") : path.join(path.resolve(args[pi + 1] ?? "."), ".claude", "settings.local.json");
  let settings: any = {};
  if (existsSync(file)) {
    try {
      settings = JSON.parse(readFileSync(file, "utf8"));
    } catch (e) {
      console.error(`review: ${file} is not valid JSON (${(e as Error).message}); not touching it.`);
      process.exit(1);
    }
  }
  settings.hooks ??= {};
  const list: any[] = (settings.hooks.UserPromptSubmit ??= []);
  const ours = (h: any) => Array.isArray(h?.hooks) && h.hooks.some((x: any) => typeof x?.command === "string" && x.command.includes("review-hook.js"));
  const had = list.some(ours);
  if (action === "install") {
    if (!had) list.push({ hooks: [{ type: "command", command: `node ${JSON.stringify(HOOK_SCRIPT)}`, timeout: 5 }] });
  } else {
    settings.hooks.UserPromptSubmit = list.filter((h) => !ours(h));
    if (!settings.hooks.UserPromptSubmit.length) delete settings.hooks.UserPromptSubmit;
    if (!Object.keys(settings.hooks).length) delete settings.hooks;
  }
  const out = JSON.stringify(settings, null, 2) + "\n";
  if (dry) {
    console.log(`# ${file}\n${out}`);
    return;
  }
  if ((action === "install" && had) || (action === "uninstall" && !had)) {
    console.log(`review: nothing to do (${file})`);
    return;
  }
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, out);
  console.log(`review: ${action === "install" ? "installed" : "removed"} the UserPromptSubmit hook in ${file}`);
}

async function main() {
  if (argv[0] === "hooks") {
    hooks(argv.slice(1));
    return;
  }
  if (argv[0] === "mcp") {
    process.env.REVIEW_PORT ??= String(port);
    (await import("./mcp.ts")).runMcp();
    return;
  }
  if (argv[0] === "help" || bool("--help") || bool("-h")) {
    console.log(`review — local-first code review for agent-written change sets

  review [path] [--base <ref>] [--head <ref>]   review a local repository (default: working tree vs default branch)
  review --pr <url | owner/repo#N | N> [path]    review a GitHub pull request (clones if no path is given)
  review serve                                   run the server only
  review mcp                                     MCP bridge (stdio) for Claude Code / Codex sessions
  review hooks install (--project <dir> | --user) Claude Code hook: tell a session about review items for it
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
    process.env.REVIEW_PORT = String(port);
    const { startServer } = await import("./main.ts");
    startServer(port);
    ownServer = true;
  }
  if (serveOnly) {
    if (!ownServer) console.log(`[review] already running at ${base}`);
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
    console.error(`review: ${body.error ?? res.statusText}`);
    process.exit(1);
  }
  const url = `${base}/#/r/${body.id}`;
  console.log(`[review] ${body.title}\n         ${url}`);
  if (!noOpen) openBrowser(url);
  if (!ownServer) process.exit(0);
}

void main();
