// Server entry point: HTTP API + static UI + background workdir watcher.

import { serve } from "@hono/node-server";
import { createApp } from "./app.ts";
import { hasSubscribers } from "./events.ts";
import { isWorkdirBusy } from "./jobs.ts";
import { getReview, listReviews, snapshot } from "./reviews.ts";
import { getDb } from "./db.ts";
import { gitFor } from "./git.ts";
import { tailscaleSelf } from "./tailscale.ts";

export const DEFAULT_PORT = Number(process.env.REVIEW_PORT || 4317);

export function startServer(port = DEFAULT_PORT, host = "127.0.0.1") {
  getDb();
  const app = createApp();
  const server = serve({ fetch: app.fetch, port, hostname: host });
  console.log(`[review] listening on http://localhost:${port}`);
  startRemoteListener();

  // Watch workdirs of reviews someone is looking at; new edits (human or agent) become new revisions.
  const POLL_MS = Number(process.env.REVIEW_POLL_MS || 3000);
  let polling = false;
  const lastSeen = new Map<number, string | null>();
  setInterval(async () => {
    if (polling) return;
    polling = true;
    try {
      for (const r of listReviews()) {
        if (!hasSubscribers(r.id) || isWorkdirBusy(r.workdir)) continue;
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

if (process.argv[1]?.endsWith("server/main.ts")) {
  startServer();
}

/**
 * Optional second listener for access from other devices on the tailnet. Fails closed: requires
 * REVIEW_ALLOWED_USERS (Tailscale logins).
 *
 *   REVIEW_TAILSCALE=1            listen directly on this machine's Tailscale IP (port REVIEW_REMOTE_PORT, default
 *                                 4318); callers are identified with `tailscale whois`. No root needed.
 *   REVIEW_REMOTE_PORT=<port>     (without REVIEW_TAILSCALE) listen on loopback for `tailscale serve`, which injects
 *                                 the Tailscale-User-Login header.
 */
function startRemoteListener() {
  const direct = process.env.REVIEW_TAILSCALE === "1" || process.env.REVIEW_TAILSCALE === "true";
  const port = Number(process.env.REVIEW_REMOTE_PORT || (direct ? 4318 : 0));
  if (!port) return;
  const users = (process.env.REVIEW_ALLOWED_USERS || "").split(",").map((u) => u.trim()).filter(Boolean);
  if (!users.length) {
    console.error("[review] remote access requested but REVIEW_ALLOWED_USERS is empty: remote listener NOT started");
    return;
  }
  const extraHosts = (process.env.REVIEW_ALLOWED_HOSTS || "").split(",").map((h) => h.trim().replace(/\.$/, "")).filter(Boolean);
  if (!direct) {
    const app = createApp({ allowedHosts: extraHosts, remote: { allowedUsers: users, identity: "header" } });
    serve({ fetch: app.fetch, port, hostname: "127.0.0.1" });
    console.log(`[review] remote listener (for tailscale serve) on 127.0.0.1:${port} for ${users.join(", ")}`);
    return;
  }
  void tailscaleSelf()
    .then((self) => {
      const hosts = [self.ipv4, self.dnsName, self.hostName, ...extraHosts].filter(Boolean);
      const app = createApp({ allowedHosts: hosts, remote: { allowedUsers: users, identity: "whois" } });
      serve({ fetch: app.fetch, port, hostname: self.ipv4 });
      console.log(`[review] tailnet listener on http://${self.dnsName || self.ipv4}:${port} for ${users.join(", ")}`);
    })
    .catch((e) => console.error(`[review] could not start tailnet listener: ${(e as Error).message}`));
}
