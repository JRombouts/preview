// HTTP API (Hono). Bound to localhost; mutating requests require a custom header so that no other website
// can drive the agents through the user's browser (CSRF), and the Host header is checked (DNS rebinding).

import { Hono } from "hono";
import { streamSSE } from "hono/streaming";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { gitFor } from "./git.ts";
import { agentInfos, getAgent } from "./agents.ts";
import { publish, subscribe } from "./events.ts";
import { TEMPLATES, cancelJob, dispatchMentions, enqueue, listJobs, templateById } from "./jobs.ts";
import {
  HttpError,
  addComment,
  addMarks,
  createReview,
  createThread,
  fileDetails,
  fileList,
  getReview,
  getThread,
  listReviews,
  overallProgress,
  revisions,
  setThreadStatus,
  snapshot,
  syncGithub,
  threadsFor,
} from "./reviews.ts";
import { exec } from "./db.ts";
import { getConnInfo } from "@hono/node-server/conninfo";
import { whoisLogin } from "./tailscale.ts";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const DIST = path.join(ROOT, "dist");

const num = (v: string | undefined | null) => (v == null || v === "" ? null : Number(v));
const bool = (v: string | undefined | null) => v === "1" || v === "true";

export interface AppOptions {
  allowedHosts?: string[];
  /**
   * Remote mode (the listener that `tailscale serve` proxies to). Fails closed: every request must carry a
   * Tailscale identity header (set by tailscaled, stripped from client input) for an allow-listed login.
   */
  remote?: { allowedUsers: string[]; identity: "header" | "whois" };
}

export function createApp(opts: AppOptions = {}) {
  const app = new Hono();
  const allowed = new Set(["localhost", "127.0.0.1", "[::1]", ...(opts.allowedHosts ?? [])]);
  const remoteUsers = opts.remote ? new Set(opts.remote.allowedUsers.map((u) => u.trim().toLowerCase()).filter(Boolean)) : null;

  app.use("*", async (c, next) => {
    if (remoteUsers) {
      // header: behind `tailscale serve` (tailscaled injects the identity). whois: listening directly on the
      // tailnet interface; the WireGuard-authenticated source IP is resolved to its owner by tailscaled.
      const login =
        opts.remote!.identity === "whois"
          ? ((await whoisLogin(String(getConnInfo(c).remote.address ?? "").replace(/^::ffff:/, ""))) ?? "")
          : (c.req.header("tailscale-user-login") ?? "").toLowerCase();
      if (!login || !remoteUsers.has(login)) {
        return c.text(login ? `Tailscale user ${login} is not allowed to use this review server.` : "Tailscale identity required (tagged and unknown devices are not allowed).", 403);
      }
    }
    const host = (c.req.header("host") ?? "").replace(/:\d+$/, "");
    if (!allowed.has(host)) return c.text("forbidden host", 403);
    if (c.req.method !== "GET" && c.req.method !== "HEAD" && c.req.path.startsWith("/api/")) {
      if (c.req.header("x-review") !== "1") return c.text("missing x-review header", 403);
    }
    await next();
  });

  app.onError((err, c) => {
    const status = err instanceof HttpError ? err.status : 500;
    if (status === 500) console.error(err);
    return c.json({ error: err.message }, status as 400);
  });

  // ---- reviews ---------------------------------------------------------------------------------------
  app.get("/api/reviews", (c) => c.json(listReviews()));
  app.post("/api/reviews", async (c) => c.json(await createReview(await c.req.json())));
  app.get("/api/reviews/:id", (c) => {
    const r = getReview(Number(c.req.param("id")));
    return c.json({ review: r, revisions: revisions(r.id) });
  });
  app.delete("/api/reviews/:id", (c) => {
    exec("update reviews set archived = 1 where id = ?", Number(c.req.param("id")));
    return c.json({ ok: true });
  });
  app.post("/api/reviews/:id/refresh", async (c) => {
    const r = getReview(Number(c.req.param("id")));
    const body = await c.req.json().catch(() => ({}));
    const res = body.github ? await syncGithub(r) : await snapshot(r, body.cause ?? "refresh");
    return c.json({ seq: res.revision.seq, created: res.created });
  });

  // ---- change set ------------------------------------------------------------------------------------
  app.get("/api/reviews/:id/files", async (c) => {
    const r = getReview(Number(c.req.param("id")));
    const res = await fileList(r, num(c.req.query("rev")), { ws: bool(c.req.query("ws")), compare: num(c.req.query("compare")) });
    return c.json({ ...res, progress: overallProgress(res.files) });
  });
  app.post("/api/reviews/:id/details", async (c) => {
    const r = getReview(Number(c.req.param("id")));
    const b = await c.req.json();
    return c.json(await fileDetails(r, b.rev ?? null, b.paths ?? [], { ws: !!b.ws, compare: b.compare ?? null }));
  });
  app.get("/api/reviews/:id/blob/:sha", async (c) => {
    const r = getReview(Number(c.req.param("id")));
    const sha = c.req.param("sha");
    if (!/^[0-9a-f]{40,64}$/.test(sha)) throw new HttpError(400, "bad sha");
    const text = await gitFor(r.workdir).blobText(sha);
    if (text == null) return c.text("binary or missing", 404);
    return c.body(text, 200, { "content-type": "text/plain; charset=utf-8", "cache-control": "private, max-age=31536000, immutable" });
  });

  // ---- marks -----------------------------------------------------------------------------------------
  app.post("/api/reviews/:id/marks", async (c) => {
    const r = getReview(Number(c.req.param("id")));
    const b = await c.req.json();
    return c.json(await addMarks(r, b.rev ?? null, b.marks ?? [], { ws: !!b.ws }));
  });

  // ---- threads ---------------------------------------------------------------------------------------
  app.get("/api/reviews/:id/threads", async (c) => {
    const r = getReview(Number(c.req.param("id")));
    return c.json(await threadsFor(r, num(c.req.query("rev"))));
  });
  app.post("/api/reviews/:id/threads", async (c) => {
    const r = getReview(Number(c.req.param("id")));
    const b = await c.req.json();
    const author = typeof b.author === "string" && b.author.trim() ? b.author.trim().slice(0, 40) : "me";
    const t = await createThread(r, b.rev ?? null, b);
    const comment = addComment(t.id, author, String(b.body ?? ""));
    // Only human comments dispatch @mentions (agents talking to agents could loop).
    const jobs = author === "me" ? dispatchMentions(r, t, comment, b.mode) : [];
    publish({ type: "thread", reviewId: r.id, threadId: t.id });
    return c.json({ thread: t, comment, jobs });
  });
  app.post("/api/threads/:tid/comments", async (c) => {
    const t = getThread(Number(c.req.param("tid")));
    const r = getReview(t.review_id);
    const b = await c.req.json();
    const author = typeof b.author === "string" && b.author.trim() ? b.author.trim().slice(0, 40) : "me";
    const comment = addComment(t.id, author, String(b.body ?? ""));
    if (b.resolve) setThreadStatus(t.id, "resolved");
    else if (t.status === "resolved" && author === "me") setThreadStatus(t.id, "open");
    const jobs = author === "me" ? dispatchMentions(r, t, comment, b.mode) : [];
    publish({ type: "thread", reviewId: r.id, threadId: t.id });
    return c.json({ comment, jobs });
  });
  app.patch("/api/threads/:tid", async (c) => {
    const t = getThread(Number(c.req.param("tid")));
    const b = await c.req.json();
    if (b.status) setThreadStatus(t.id, b.status);
    publish({ type: "thread", reviewId: t.review_id, threadId: t.id });
    return c.json({ ok: true });
  });
  app.delete("/api/threads/:tid", (c) => {
    exec("delete from threads where id = ?", Number(c.req.param("tid")));
    return c.json({ ok: true });
  });

  // ---- explain ---------------------------------------------------------------------------------------
  app.get("/api/templates", (c) => c.json(TEMPLATES.map(({ ask: _ask, ...t }) => t)));
  app.post("/api/reviews/:id/explain", async (c) => {
    const r = getReview(Number(c.req.param("id")));
    const b = await c.req.json();
    const tpl = templateById(b.template ?? "explain");
    if (!tpl) throw new HttpError(400, "unknown template");
    const agent = getAgent(b.agent ?? "claude");
    if (!agent) throw new HttpError(400, "unknown agent");
    const t = await createThread(r, b.rev ?? null, { ...b, kind: "explain" });
    const extra = b.question ? `\n\n${b.question}` : "";
    const comment = addComment(t.id, "me", `@${agent.id} **${tpl.label}:** ${tpl.ask}${extra}`);
    const job = enqueue(r, t, agent, "explain", tpl.mode);
    return c.json({ thread: t, comment, jobs: [job] });
  });

  // ---- agents & jobs ---------------------------------------------------------------------------------
  app.get("/api/agents", (c) => c.json(agentInfos()));
  app.get("/api/reviews/:id/jobs", (c) => c.json(listJobs(Number(c.req.param("id")))));
  app.post("/api/jobs/:jid/cancel", (c) => {
    cancelJob(Number(c.req.param("jid")));
    return c.json({ ok: true });
  });

  // ---- live events -----------------------------------------------------------------------------------
  app.get("/api/reviews/:id/events", (c) => {
    const id = Number(c.req.param("id"));
    getReview(id);
    return streamSSE(c, async (stream) => {
      const queue: string[] = [];
      let wake: (() => void) | null = null;
      const unsub = subscribe(id, (e) => {
        queue.push(JSON.stringify(e));
        wake?.();
      });
      stream.onAbort(() => {
        unsub();
        wake?.();
      });
      await stream.writeSSE({ event: "hello", data: "{}" });
      while (!stream.aborted) {
        while (queue.length) await stream.writeSSE({ event: "message", data: queue.shift()! });
        await new Promise<void>((r) => {
          wake = r;
          setTimeout(r, 15000);
        });
        wake = null;
        if (!queue.length && !stream.aborted) await stream.writeSSE({ event: "ping", data: "{}" });
      }
      unsub();
    });
  });

  // ---- static frontend (production build) ------------------------------------------------------------
  app.get("*", (c) => {
    if (c.req.path.startsWith("/api/")) return c.json({ error: "not found" }, 404);
    const rel = c.req.path === "/" ? "index.html" : c.req.path.slice(1);
    const file = path.join(DIST, path.normalize(rel));
    if (file.startsWith(DIST) && existsSync(file) && !file.endsWith("/")) {
      const type = contentType(file);
      const cache = rel.startsWith("assets/") ? "public, max-age=31536000, immutable" : "no-cache";
      return c.body(readFileSync(file), 200, { "content-type": type, "cache-control": cache });
    }
    const index = path.join(DIST, "index.html");
    if (existsSync(index)) return c.html(readFileSync(index, "utf8"));
    return c.text("Frontend not built. Run `npm run build` (or use `npm run dev` and open the Vite URL).", 404);
  });

  return app;
}

function contentType(f: string): string {
  const ext = path.extname(f);
  return (
    {
      ".html": "text/html; charset=utf-8",
      ".js": "text/javascript; charset=utf-8",
      ".css": "text/css; charset=utf-8",
      ".svg": "image/svg+xml",
      ".json": "application/json",
      ".wasm": "application/wasm",
      ".png": "image/png",
      ".woff2": "font/woff2",
    }[ext] ?? "application/octet-stream"
  );
}
