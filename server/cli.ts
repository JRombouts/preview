// `review` command line.
//
//   review [path] [--base <ref>] [--head <ref>]   review a local repo (default: working tree vs default branch)
//   review --pr <url | owner/repo#N | N> [path]    review a GitHub pull request
//   review serve                                   just run the server
//   review mcp                                     MCP bridge for Claude Code / Codex sessions (stdio)
//
// If a server is already running it is reused; otherwise one is started in this process.

import { spawn } from "node:child_process";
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

async function main() {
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
