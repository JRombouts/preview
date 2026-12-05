// Server entry point: HTTP API + static UI + background workdir watcher.

import { realpathSync } from "node:fs";
import { serve } from "@hono/node-server";
import { createApp } from "./app.ts";
import { hasSubscribers, publish } from "./events.ts";
import { reviewSessions } from "./provenance.ts";
import { turnKey } from "./sessions.ts";
import type { ReviewRow } from "./reviews.ts";
import { isWorkdirBusy } from "./jobs.ts";
import { getReview, hasPr, isExplore, listReviews, prStatus, refreshFromGithub, snapshot, syncGithub } from "./reviews.ts";
import { getDb } from "./db.ts";
import { gitFor } from "./git.ts";
import { tailscaleSelf } from "./tailscale.ts";
import { env } from "./env.ts";
import { setLocalUrl, setTailnetUrl } from "./links.ts";

export const DEFAULT_PORT = Number(env("PORT") || 4317);

export function startServer(port = DEFAULT_PORT, host = "127.0.0.1") {
  getDb();
  const app = createApp();
  const server = serve({ fetch: app.fetch, port, hostname: host });
  console.log(`[preview] listening on http://localhost:${port}`);
  setLocalUrl(`http://localhost:${port}`);
  startRemoteListener();
  // Warm the session index (the first scan of ~/.claude/projects can take seconds) so hooks and the UI are fast.
  setTimeout(async () => {
    for (const r of listReviews()) await reviewSessions(getReview(r.id)).catch(() => {});
  }, 500).unref();

  // Watch workdirs of reviews someone is looking at; new edits (human or agent) become new revisions.
  const POLL_MS = Number(env("POLL_MS") || 3000);
  let polling = false;
  const lastSeen = new Map<number, string | null>();
  // While a review with a pull request is open, colleagues' new comments (and the PR's state) come in by themselves.
  const GH_MS = Number(env("GH_POLL_MS") || 120_000);
  const ghChecked = new Map<number, number>();
  setInterval(async () => {
    if (polling) return;
    polling = true;
    try {
      for (const r of listReviews()) {
        await watchSessions(r).catch(() => {});
        const full = getReview(r.id);
        const state = prStatus(full)?.state;
        if (hasSubscribers(r.id) && hasPr(full) && state !== "MERGED" && state !== "CLOSED" && Date.now() - (ghChecked.get(r.id) ?? 0) > GH_MS) {
          ghChecked.set(r.id, Date.now());
          void refreshFromGithub(full).catch((e) => console.error(`[preview] background GitHub check of #${r.id} failed: ${(e as Error).message}`));
        }
        // a codebase being explored changes only when synced with GitHub
        if (!hasSubscribers(r.id) || isWorkdirBusy(r.workdir) || isExplore(full)) continue;
        // Only record a revision once the working tree has been stable for one poll interval, so an editor or an
        // interactive agent saving many files in a burst produces one revision instead of dozens.
        try {
          const tree = r.head_ref === "WORKTREE" ? (await gitFor(r.workdir).worktreeTree()).tree : null;
          const prev = lastSeen.get(r.id);
          lastSeen.set(r.id, tree);
          if (tree !== null && prev !== tree) continue;
          await snapshot(getReview(r.id), "working tree changed");
        } catch {
          /* repo temporarily unavailable */
        }
      }
    } finally {
      polling = false;
    }
  }, POLL_MS).unref();
  return server;
}

// Linked Claude Code sessions: tell viewers when a turn starts or ends, and in a local review whose checkout is
// the session's own, snapshot at turn boundaries so every turn becomes its own revision (labelled with the
// request). The 3 s watcher may still snapshot mid-turn; provenance attributes revisions by time, not by label.
const sessionSeen = new Map<number, Map<string, { turns: number; ended: boolean }>>();

const commonDirs = new Map<string, string | null>();
async function commonDirOf(dir: string): Promise<string | null> {
  if (!commonDirs.has(dir))
    commonDirs.set(
      dir,
      await gitFor(dir)
        .commonDir()
        .then(
          (d) => realpathSync(d),
          () => null,
        ),
    );
  return commonDirs.get(dir)!;
}

export async function watchSessions(r: ReviewRow) {
  const local = r.source === "local" && r.head_ref === "WORKTREE";
  if (!local && !hasSubscribers(r.id)) return;
  const rs = await reviewSessions(r);
  let seen = sessionSeen.get(r.id);
  const first = !seen;
  if (!seen) sessionSeen.set(r.id, (seen = new Map()));
  for (const l of rs.linked) {
    const s = l.index;
    const last = s.turns[s.turns.length - 1];
    const cur = { turns: s.turns.length, ended: !!last && last.end !== null };
    const prev = seen.get(s.sid);
    seen.set(s.sid, cur);
    if (first || !prev || !last || (prev.turns === cur.turns && prev.ended === cur.ended)) continue;
    // the session's own checkout, or another worktree of the same repository (sessions often edit in worktrees)
    const sameCheckout = local && !!l.repo && (l.repo.top === r.workdir.replace(/\/$/, "") || l.repo.common === (await commonDirOf(r.workdir)));
    const short = last.prompt.replace(/\s+/g, " ").slice(0, 90);
    if (sameCheckout && !isWorkdirBusy(r.workdir)) {
      try {
        // A turn that started and ended within one poll already has its edits in the tree: no "before" snapshot,
        // or they would be labelled as edits made between turns.
        if (cur.turns > prev.turns && !cur.ended) await snapshot(getReview(r.id), `before T${last.idx} (edits between turns)`);
        if (cur.ended) await snapshot(getReview(r.id), `T${last.idx}: ${short}`);
      } catch {
        /* repo busy */
      }
    }
    // At the end of a turn: a PR review takes the session's new commits (from its local branch) and anything pushed;
    // a local review links its branch's PR once the session has opened one, and gets GitHub's state and comments.
    if (cur.ended && (r.source === "github" || (local && r.gh_slug)) && !isWorkdirBusy(r.workdir))
      await syncGithub(getReview(r.id), `T${last.idx}: ${short}`).catch(() => {});
    publish({ type: "sessions", reviewId: r.id, turn: { key: turnKey(s.sid, last.idx), ended: cur.ended } });
  }
}

if (process.argv[1]?.endsWith("server/main.ts")) {
  startServer();
}

/**
 * Optional second listener for access from other devices on the tailnet. Fails closed: requires
 * PREVIEW_ALLOWED_USERS (Tailscale logins).
 *
 *   PREVIEW_TAILSCALE=1            listen directly on this machine's Tailscale IP (port PREVIEW_REMOTE_PORT, default
 *                                 4318); callers are identified with `tailscale whois`. No root needed.
 *   PREVIEW_REMOTE_PORT=<port>     (without PREVIEW_TAILSCALE) listen on loopback for `tailscale serve`, which injects
 *                                 the Tailscale-User-Login header.
 */
function startRemoteListener() {
  const direct = env("TAILSCALE") === "1" || env("TAILSCALE") === "true";
  const port = Number(env("REMOTE_PORT") || (direct ? 4318 : 0));
  if (!port) return;
  const users = (env("ALLOWED_USERS") || "")
    .split(",")
    .map((u) => u.trim())
    .filter(Boolean);
  if (!users.length) {
    console.error("[preview] remote access requested but PREVIEW_ALLOWED_USERS is empty: remote listener NOT started");
    return;
  }
  const extraHosts = (env("ALLOWED_HOSTS") || "")
    .split(",")
    .map((h) => h.trim().replace(/\.$/, ""))
    .filter(Boolean);
  if (!direct) {
    const app = createApp({ allowedHosts: extraHosts, remote: { allowedUsers: users, identity: "header" } });
    serve({ fetch: app.fetch, port, hostname: "127.0.0.1" });
    console.log(`[preview] remote listener (for tailscale serve) on 127.0.0.1:${port} for ${users.join(", ")}`);
    return;
  }
  void tailscaleSelf()
    .then((self) => {
      const hosts = [self.ipv4, self.dnsName, self.hostName, ...extraHosts].filter(Boolean);
      const app = createApp({ allowedHosts: hosts, remote: { allowedUsers: users, identity: "whois" } });
      serve({ fetch: app.fetch, port, hostname: self.ipv4 });
      setTailnetUrl(`http://${self.dnsName || self.ipv4}:${port}`);
      console.log(`[preview] tailnet listener on http://${self.dnsName || self.ipv4}:${port} for ${users.join(", ")}`);
    })
    .catch((e) => console.error(`[preview] could not start tailnet listener: ${(e as Error).message}`));
}
