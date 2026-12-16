// HTTP API (Hono). Bound to localhost; mutating requests require a custom header so that no other website
// can drive the agents through the user's browser (CSRF), and the Host header is checked (DNS rebinding).

import { Hono, type Context } from "hono";
import { streamSSE } from "hono/streaming";
import { existsSync, readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { gitFor } from "./git.ts";
import { agentInfos, getAgent } from "./agents.ts";
import { publish, subscribe } from "./events.ts";
import { cancelJob, dispatchMentions, enqueue, listJobs, templateById, templatesFor } from "./jobs.ts";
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
  hasPr,
  listReviews,
  overallProgress,
  refreshPrStates,
  revision,
  revisions,
  setThreadStatus,
  replyInThread,
  setPrDescription,
  snapshot,
  startReview,
  syncGithub,
  threadsFor,
} from "./reviews.ts";
import { reviewUrl } from "./links.ts";
import { exec, q1, tx } from "./db.ts";
import { checkReply } from "./ghcomments.ts";
import { REVIEW_EVENTS, editPending, githubReviewPlan, setPending, submitGithubReview, type ReviewEvent } from "./ghreview.ts";
import { githubUsers } from "./ghusers.ts";
import { searchCode } from "./search.ts";
import { findSymbol } from "./symbols.ts";
import { openFiles, revisionFiles } from "./tree.ts";
import { provenanceFor, reviewPrefs, sessionsDTO, setReviewPrefs, setSessionState, turnDetail } from "./authoring.ts";
import { invalidateReviewSessions } from "./provenance.ts";
import { repoMap } from "./repomap.ts";
import { discardGithubDraft, postGithubDraft, postGithubReply, proposeGithubReply, threadOfGithubComment } from "./ghcomments.ts";
import { ackInbox, deliveredBy, inbox, markPatchesApplied, pendingPatches, reviewsFor } from "./inbox.ts";
import { getConnInfo } from "@hono/node-server/conninfo";
import { whoisLogin } from "./tailscale.ts";
import { env } from "./env.ts";

/**
 * A request's JSON body, as an object whose fields each route checks itself (hono types it as unknown). Anything
 * else (null, an array, a number) is an empty object: the route then answers that a field is missing.
 */
async function bodyOf(c: Context): Promise<Record<string, any>> {
  const b: unknown = await c.req.json();
  return b !== null && typeof b === "object" && !Array.isArray(b) ? (b as Record<string, any>) : {};
}

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
// PREVIEW_WEB_DIR: serve the UI from another build (e.g. testing a UI change while the live server keeps dist/)
const DIST = env("WEB_DIR") ? path.resolve(env("WEB_DIR")!) : path.join(ROOT, "dist");

const num = (v: string | undefined | null) => (v == null || v === "" ? null : Number(v));
/** File extensions the diff previews as images (web/src/rows.ts IMAGE_EXT), and the type they are served as. */
const IMAGE_TYPES: Record<string, string> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  avif: "image/avif",
  bmp: "image/bmp",
  ico: "image/x-icon",
  svg: "image/svg+xml",
};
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
        return c.text(
          login
            ? `Tailscale user ${login} is not allowed to use this review server.`
            : "Tailscale identity required (tagged and unknown devices are not allowed).",
          403,
        );
      }
    }
    const host = (c.req.header("host") ?? "").replace(/:\d+$/, "");
    if (!allowed.has(host)) return c.text("forbidden host", 403);
    if (c.req.method !== "GET" && c.req.method !== "HEAD" && c.req.path.startsWith("/api/")) {
      if (c.req.header("x-review") !== "1") return c.text("missing x-review header", 403);
    }
    await next();
    // failed actions are worth a line in the server log (diagnosing "it said failed" after the fact)
    if (c.req.path.startsWith("/api/") && (c.res.status >= 500 || (c.res.status >= 400 && c.req.method !== "GET")))
      console.error(`[preview] ${new Date().toISOString()} ${c.req.method} ${c.req.path} → ${c.res.status}${opts.remote ? " (tailnet)" : ""}`);
  });

  app.onError((err, c) => {
    const status = err instanceof HttpError ? err.status : 500;
    if (status === 500) console.error(err);
    return c.json({ error: err.message }, status as 400);
  });

  // ---- reviews ---------------------------------------------------------------------------------------
  app.get("/api/reviews", (c) => c.json(listReviews()));
  // the overview: the open pull requests' states and reviews read again from GitHub, then the list
  app.post("/api/reviews/github", async (c) => {
    await refreshPrStates();
    return c.json(listReviews());
  });
  app.post("/api/reviews", async (c) => c.json(await createReview(await bodyOf(c))));
  // a session asks for a review of its checkout (MCP start_review): the branch's review, or a new one
  app.post("/api/reviews/start", async (c) => {
    const b = await bodyOf(c);
    const str = (v: unknown, max: number) => (typeof v === "string" && v.trim() ? v.slice(0, max) : undefined);
    const session = typeof b.session === "string" && /^[0-9a-f-]{36}$/.test(b.session) ? b.session : null;
    const author = typeof b.author === "string" && /^[a-z][\w-]{0,39}$/i.test(b.author) && b.author !== "me" ? b.author : "session";
    const text = (v: unknown) => (typeof v === "string" && v.trim() ? v : undefined); // checked (not cut) by setPrDescription
    const r = await startReview({
      path: str(b.path, 4096),
      base: str(b.base, 200),
      title: text(b.title),
      description: text(b.description),
      author,
      cause: str(b.cause, 200),
      session,
    });
    const v = r.revision;
    return c.json({
      id: r.review.id,
      title: r.review.title,
      url: reviewUrl(r.review.id),
      source: r.review.source,
      branch: r.branch,
      base: ((b) => (/^[0-9a-f]{40}$/.test(b) ? b.slice(0, 8) : b))(v.base_ref ?? r.review.base_ref),
      base_why: v.base_why ?? null,
      pr_url: r.review.pr_url,
      created: r.created,
      seq: v.seq,
      revision_created: r.revisionCreated,
      files: v.files,
      added: v.added,
      deleted: v.deleted,
      pr: r.pr,
      description_ignored: r.descriptionIgnored,
      has_description: !!r.review.description?.trim(),
    });
  });
  // the pull request's title and description before there is one: the session writes them, the reviewer edits them
  app.put("/api/reviews/:id/description", async (c) => {
    const r = getReview(Number(c.req.param("id")));
    const b = await bodyOf(c);
    if (b.author !== undefined && !(typeof b.author === "string" && /^[a-z][\w-]{0,39}$/i.test(b.author)))
      throw new HttpError(400, "author: a name like session (letters, digits, - and _)");
    const author: string = b.author ?? "me";
    const opt = (v: unknown) => (typeof v === "string" ? v : undefined);
    return c.json({ review: setPrDescription(r, { title: opt(b.title), body: opt(b.body), author, force: b.force === true }) });
  });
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
    const body = await bodyOf(c).catch((): Record<string, any> => ({})); // no body: a plain refresh
    const cause = typeof body.cause === "string" ? body.cause.slice(0, 200) : undefined;
    const t0 = Date.now();
    const via = opts.remote ? "(tailnet)" : "(local)";
    let gone = false;
    c.req.raw.signal?.addEventListener("abort", () => {
      gone = true;
      console.error(
        `[preview] ${new Date().toISOString()} refresh #${r.id}${body.github ? " (github)" : ""}: client went away after ${Date.now() - t0} ms ${via}`,
      );
    });
    try {
      const res = body.github ? await syncGithub(r, cause) : { ...(await snapshot(r, cause ?? "refresh")), comments: undefined, pr: undefined };
      const pr = res.pr
        ? `, ${res.pr.ahead} ahead/${res.pr.behind} behind GitHub${res.pr.diverged ? " (diverged)" : ""}${res.pr.local ? "" : " (no local branch)"}`
        : "";
      if (body.github || Date.now() - t0 > 3000)
        console.error(
          `[preview] ${new Date().toISOString()} refresh #${r.id}${body.github ? " (github)" : ""}: r${res.revision.seq}${res.created ? " new" : ""}${pr}, comments ${JSON.stringify(res.comments ?? null)}, ${Date.now() - t0} ms ${via}${gone ? " (client gone)" : ""}`,
        );
      return c.json({ seq: res.revision.seq, created: res.created, comments: res.comments ?? null, pr: res.pr ?? null });
    } catch (e) {
      console.error(
        `[preview] ${new Date().toISOString()} refresh #${r.id}${body.github ? " (github)" : ""} failed after ${Date.now() - t0} ms ${via}: ${(e as Error).message}`,
      );
      throw e;
    }
  });

  // ---- change set ------------------------------------------------------------------------------------
  // the code of a revision (git grep on its tree): ?q=…&rev=…&re=1 for a regular expression
  app.get("/api/reviews/:id/search", async (c) => {
    const r = getReview(Number(c.req.param("id")));
    return c.json(await searchCode(r, num(c.req.query("rev")), c.req.query("q") ?? "", { regex: bool(c.req.query("re")) }));
  });
  // go to definition / find usages: where a name is defined and used in the revision (?name=…&rev=…&from=<path>)
  app.get("/api/reviews/:id/symbol", async (c) => {
    const r = getReview(Number(c.req.param("id")));
    return c.json(await findSymbol(r, num(c.req.query("rev")), c.req.query("name") ?? "", { from: c.req.query("from") || undefined }));
  });
  // the rest of the revision's code: every file in it (for the file finder), and any of them to read
  app.get("/api/reviews/:id/tree", async (c) => c.json(await revisionFiles(getReview(Number(c.req.param("id"))), num(c.req.query("rev")))));
  app.post("/api/reviews/:id/open", async (c) => {
    const r = getReview(Number(c.req.param("id")));
    const b = await bodyOf(c);
    return c.json(await openFiles(r, b.rev ?? null, Array.isArray(b.paths) ? b.paths : []));
  });
  app.get("/api/reviews/:id/files", async (c) => {
    const r = getReview(Number(c.req.param("id")));
    const res = await fileList(r, num(c.req.query("rev")), { ws: bool(c.req.query("ws")), compare: num(c.req.query("compare")) });
    return c.json({ ...res, progress: overallProgress(res.files) });
  });
  app.post("/api/reviews/:id/details", async (c) => {
    const r = getReview(Number(c.req.param("id")));
    const b = await bodyOf(c);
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
  // Image previews. Only image types are ever served from here, and the CSP sandbox keeps an SVG from a change
  // set (scripts, external loads) inert even when someone opens its URL directly as a page.
  // an image a Markdown file in the change refers to (`![](diagram.png)`), from the revision's tree
  app.get("/api/reviews/:id/doc-image", async (c) => {
    const r = getReview(Number(c.req.param("id")));
    const v = revision(r.id, num(c.req.query("rev")));
    const p = path.posix.normalize(String(c.req.query("path") ?? "")).replace(/^\.\//, "");
    if (!p || p === "." || p === ".." || p.startsWith("../") || p.startsWith("/")) throw new HttpError(400, "bad path");
    const type = IMAGE_TYPES[(p.split(".").pop() ?? "").toLowerCase()];
    if (!type) throw new HttpError(400, "not an image type");
    const tree = c.req.query("side") === "base" ? v.base_tree : v.head_tree;
    const git = gitFor(r.workdir);
    const sha = (await git.tryRun(["rev-parse", "--verify", "-q", `${tree}:${p}`]))?.trim();
    const buf = sha && /^[0-9a-f]{40,64}$/.test(sha) ? await git.blobRaw(sha) : null;
    if (!buf) return c.text("missing", 404);
    if (buf.length > 32 * 1024 * 1024) return c.text("too large to preview", 413);
    return c.body(new Uint8Array(buf), 200, {
      "content-type": type,
      "cache-control": "private, max-age=3600",
      "x-content-type-options": "nosniff",
      "content-security-policy": "default-src 'none'; img-src data:; style-src 'unsafe-inline'; font-src data:; sandbox",
    });
  });
  app.get("/api/reviews/:id/image/:sha", async (c) => {
    const r = getReview(Number(c.req.param("id")));
    const sha = c.req.param("sha");
    const type = IMAGE_TYPES[(c.req.query("type") ?? "").toLowerCase()];
    if (!/^[0-9a-f]{40,64}$/.test(sha)) throw new HttpError(400, "bad sha");
    if (!type) throw new HttpError(400, "not an image type");
    const buf = await gitFor(r.workdir).blobRaw(sha);
    if (!buf) return c.text("missing", 404);
    if (buf.length > 32 * 1024 * 1024) return c.text("too large to preview", 413);
    return c.body(new Uint8Array(buf), 200, {
      "content-type": type,
      "cache-control": "private, max-age=31536000, immutable",
      "x-content-type-options": "nosniff",
      "content-security-policy": "default-src 'none'; img-src data:; style-src 'unsafe-inline'; font-src data:; sandbox",
    });
  });

  // ---- authoring sessions & provenance -----------------------------------------------------------------
  app.get("/api/reviews/:id/sessions", async (c) => {
    const r = getReview(Number(c.req.param("id")));
    return c.json({ ...(await sessionsDTO(r)), deliveredBy: deliveredBy(r.id) });
  });
  app.post("/api/reviews/:id/sessions/:sid", async (c) => {
    const r = getReview(Number(c.req.param("id")));
    const b = await bodyOf(c);
    setSessionState(r, c.req.param("sid"), b.state === "pinned" || b.state === "hidden" ? b.state : null);
    publish({ type: "sessions", reviewId: r.id });
    return c.json({ ok: true });
  });
  app.post("/api/reviews/:id/prefs", async (c) => {
    const r = getReview(Number(c.req.param("id")));
    const b = await bodyOf(c);
    const author = ["auto", "fork", "digest", "off"].includes(b.author) ? b.author : undefined;
    const patch: Parameters<typeof setReviewPrefs>[1] = author ? { author } : {};
    if (b.ghNoReply && Number.isInteger(b.ghNoReply.thread)) {
      const ids = new Set(reviewPrefs(r).ghNoReply ?? []);
      if (b.ghNoReply.on) ids.add(b.ghNoReply.thread);
      else ids.delete(b.ghNoReply.thread);
      patch.ghNoReply = [...ids];
    }
    if (typeof b.ghReviewMode === "boolean" || b.ghReviewMode === null) patch.ghReviewMode = b.ghReviewMode ?? undefined;
    if (b.ghReviewDraft && typeof b.ghReviewDraft === "object") {
      const event = REVIEW_EVENTS.includes(b.ghReviewDraft.event) ? b.ghReviewDraft.event : "COMMENT";
      patch.ghReviewDraft = { body: String(b.ghReviewDraft.body ?? "").slice(0, 65536), event };
    }
    const prefs = setReviewPrefs(r, patch);
    invalidateReviewSessions(r.id);
    publish({ type: "sessions", reviewId: r.id });
    return c.json(prefs);
  });
  app.get("/api/reviews/:id/turns/:sid/:idx", async (c) => {
    const r = getReview(Number(c.req.param("id")));
    return c.json(await turnDetail(r, c.req.param("sid"), Number(c.req.param("idx"))));
  });
  app.post("/api/reviews/:id/provenance", async (c) => {
    const r = getReview(Number(c.req.param("id")));
    const b = await bodyOf(c);
    return c.json(await provenanceFor(r, b.rev ?? null, Array.isArray(b.paths) ? b.paths.map(String) : []));
  });

  app.post("/api/reviews/:id/repomap", async (c) => {
    const r = getReview(Number(c.req.param("id")));
    const b = await bodyOf(c);
    return c.json(await repoMap(r, b.rev ?? null, Array.isArray(b.paths) ? b.paths.map(String).slice(0, 20000) : []));
  });

  // ---- back-channel to the developer's main Claude Code session ----------------------------------------
  // Two prompt hooks of one session (a repository's own and the one `review setup` installs for all) run at the same
  // time: the first is offered the items, the second nothing. Unacknowledged items are offered again later.
  const offered = new Map<string, { cursor: string; at: number }>();
  app.post("/api/inbox", async (c) => {
    const b = await bodyOf(c);
    if (typeof b.cwd !== "string" || !b.cwd.startsWith("/")) throw new HttpError(400, "cwd (absolute path) required");
    const session = typeof b.session === "string" && /^[0-9a-f-]{36}$/.test(b.session) ? b.session : null;
    const res = await inbox(b.cwd, session);
    if (!b.ack && res.text) {
      const key = `${session ?? "-"}|${b.cwd}`;
      const cursor = JSON.stringify(res.cursor);
      const prev = offered.get(key);
      if (prev && prev.cursor === cursor && Date.now() - prev.at < 10_000) return c.json({ ...res, reviews: [], text: "" });
      offered.set(key, { cursor, at: Date.now() });
    }
    if (b.ack) ackInbox(b.cwd, session, res.cursor);
    // the back-channel is worth watching: what each session was offered
    const items = res.reviews.map((x) => `#${x.id}:${x.threads.length}t/${x.patches.length}p`).join(" ");
    if (items || b.ack)
      console.error(`[preview] ${new Date().toISOString()} inbox ${session ?? "-"} ${b.cwd}: ${items || "nothing"}${b.ack ? " (acked)" : ""}`);
    return c.json(res);
  });
  app.post("/api/inbox/ack", async (c) => {
    const b = await bodyOf(c);
    if (typeof b.cwd !== "string" || !b.cwd.startsWith("/") || typeof b.cursor !== "object" || !b.cursor) throw new HttpError(400, "cwd and cursor required");
    const session = typeof b.session === "string" && /^[0-9a-f-]{36}$/.test(b.session) ? b.session : null;
    for (const rid of Object.keys(b.cursor)) getReview(Number(rid));
    ackInbox(b.cwd, session, b.cursor);
    console.error(`[preview] ${new Date().toISOString()} inbox ack ${session ?? "-"} ${b.cwd}: ${JSON.stringify(b.cursor)}`);
    return c.json({ ok: true });
  });
  app.post("/api/resolve", async (c) => {
    const b = await bodyOf(c);
    if (typeof b.cwd !== "string" || !b.cwd.startsWith("/")) throw new HttpError(400, "cwd (absolute path) required");
    const session = typeof b.session === "string" && /^[0-9a-f-]{36}$/.test(b.session) ? b.session : null;
    return c.json((await reviewsFor(b.cwd, session, { wait: true })).map((r) => ({ id: r.id, title: r.title, workdir: r.workdir })));
  });
  app.get("/api/reviews/:id/agent-patches", async (c) => c.json(await pendingPatches(getReview(Number(c.req.param("id"))))));
  app.post("/api/reviews/:id/agent-patches/applied", async (c) => {
    const r = getReview(Number(c.req.param("id")));
    const b = await bodyOf(c);
    markPatchesApplied(r, Number(b.through));
    return c.json({ ok: true });
  });

  // ---- marks -----------------------------------------------------------------------------------------
  app.post("/api/reviews/:id/marks", async (c) => {
    const r = getReview(Number(c.req.param("id")));
    const b = await bodyOf(c);
    return c.json(await addMarks(r, b.rev ?? null, b.marks ?? [], { ws: !!b.ws }));
  });

  // ---- threads ---------------------------------------------------------------------------------------
  app.get("/api/reviews/:id/threads", async (c) => {
    const r = getReview(Number(c.req.param("id")));
    return c.json(await threadsFor(r, num(c.req.query("rev"))));
  });
  app.post("/api/reviews/:id/threads", async (c) => {
    const r = getReview(Number(c.req.param("id")));
    const b = await bodyOf(c);
    const author = typeof b.author === "string" && b.author.trim() ? b.author.trim().slice(0, 40) : "me";
    // the reviewer's comment for their GitHub review: checked before anything is stored; never seen by an agent
    const toReview = !!b.github_review && author === "me";
    if (toReview && !hasPr(r)) throw new HttpError(400, "This review has no pull request on GitHub.");
    if (toReview) checkReply(String(b.body ?? ""));
    const t = await createThread(r, b.rev ?? null, b);
    const comment = tx(() => {
      const cm = addComment(t.id, author, String(b.body ?? ""));
      if (toReview) setPending(r, cm.id, true);
      return cm;
    });
    // Only human comments dispatch @mentions (agents talking to agents could loop).
    const jobs = author === "me" && !toReview ? dispatchMentions(r, t, comment, b.mode) : [];
    publish({ type: "thread", reviewId: r.id, threadId: t.id });
    return c.json({ thread: t, comment, jobs });
  });
  app.post("/api/threads/:tid/comments", async (c) => {
    const t = getThread(Number(c.req.param("tid")));
    const r = getReview(t.review_id);
    const b = await bodyOf(c);
    const author = typeof b.author === "string" && b.author.trim() ? b.author.trim().slice(0, 40) : "me";
    if (b.github && author === "me") {
      // the reviewer's reply, posted on GitHub (their choice, per reply); starts no agent
      const replacesDraft = typeof b.replacesDraft === "string" ? b.replacesDraft : undefined;
      const comment = await postGithubReply(r, t.id, String(b.body ?? ""), { verbatim: !!b.verbatim, replacesDraft });
      return c.json({ comment, jobs: [] });
    }
    const toReview = !!b.github_review && author === "me";
    if (toReview) checkReply(String(b.body ?? ""));
    // `resolve` from anyone but the reviewer is ignored (older MCP servers still send it)
    const comment = tx(() => {
      const cm = replyInThread(t, author, String(b.body ?? ""), !!b.resolve);
      if (toReview) setPending(r, cm.id, true);
      return cm;
    });
    const jobs = author === "me" && !toReview ? dispatchMentions(r, t, comment, b.mode) : [];
    publish({ type: "thread", reviewId: r.id, threadId: t.id });
    return c.json({ comment, jobs });
  });
  // The developer's session proposes a reply for GitHub (by thread, or by the GitHub comment's id or URL). Only stored:
  // the reviewer sees exactly what would be posted, and posts it themselves.
  app.put("/api/github-drafts", async (c) => {
    const b = await bodyOf(c);
    let threadId = Number(b.thread_id) || null;
    if (!threadId && b.github_comment != null) {
      if (!b.review_id) throw new HttpError(400, "review_id is needed with github_comment");
      threadId = threadOfGithubComment(Number(b.review_id), b.github_comment);
      if (!threadId) throw new HttpError(404, `No thread of review ${b.review_id} has GitHub comment ${b.github_comment}`);
    }
    if (!threadId) throw new HttpError(400, "thread_id or github_comment is needed");
    const t = getThread(threadId);
    if (b.review_id && Number(b.review_id) !== t.review_id) throw new HttpError(400, `Thread ${threadId} belongs to review ${t.review_id}`);
    const author = typeof b.author === "string" && b.author.trim() ? b.author.trim().slice(0, 40) : "session";
    if (author === "me") throw new HttpError(400, "drafts are proposals for the reviewer, not the reviewer's own");
    const res = proposeGithubReply(getReview(t.review_id), t.id, author, String(b.body ?? ""));
    return c.json({ thread_id: t.id, ...res });
  });
  app.post("/api/threads/:tid/github-draft/post", async (c) => {
    const t = getThread(Number(c.req.param("tid")));
    const b = await bodyOf(c);
    const comment = await postGithubDraft(getReview(t.review_id), t.id, String(b.text ?? ""));
    return c.json({ comment });
  });
  app.delete("/api/threads/:tid/github-draft", async (c) => {
    const t = getThread(Number(c.req.param("tid")));
    discardGithubDraft(getReview(t.review_id), t.id);
    return c.json({ ok: true });
  });
  // ---- the reviewer's GitHub review: pending comments, then one submission ---------------------------
  // @mention suggestions: the people on the PR, then GitHub's for the repository
  app.get("/api/reviews/:id/github-users", async (c) =>
    c.json({ users: await githubUsers(getReview(Number(c.req.param("id"))), (c.req.query("q") ?? "").replace(/^@/, "").slice(0, 39)) }),
  );
  app.get("/api/reviews/:id/github-review", async (c) => c.json(await githubReviewPlan(getReview(Number(c.req.param("id"))))));
  app.post("/api/reviews/:id/github-review", async (c) => {
    const r = getReview(Number(c.req.param("id")));
    const b = await bodyOf(c);
    // the plan the reviewer saw (GET …/github-review: prHead and each item): only exactly that goes out
    if (
      !Array.isArray(b.expected) ||
      !b.expected.every((i: unknown) => i && typeof i === "object" && Number.isInteger((i as { comment_id?: unknown }).comment_id))
    )
      throw new HttpError(400, "expected: the plan's items as you saw them");
    const prHead = typeof b.prHead === "string" ? b.prHead : null;
    return c.json(await submitGithubReview(r, { event: b.event as ReviewEvent, body: String(b.body ?? ""), prHead, expected: b.expected }));
  });
  app.put("/api/comments/:cid/github-review", async (c) => {
    const id = Number(c.req.param("cid"));
    const t = getThread(Number(q1<{ thread_id: number }>("select thread_id from comments where id = ?", id)?.thread_id));
    const b = await bodyOf(c);
    setPending(getReview(t.review_id), id, !!b.on);
    return c.json({ ok: true });
  });
  app.patch("/api/comments/:cid", async (c) => {
    const id = Number(c.req.param("cid"));
    const t = getThread(Number(q1<{ thread_id: number }>("select thread_id from comments where id = ?", id)?.thread_id));
    const b = await bodyOf(c);
    editPending(getReview(t.review_id), id, String(b.body ?? ""));
    return c.json({ ok: true });
  });

  app.patch("/api/threads/:tid", async (c) => {
    const t = getThread(Number(c.req.param("tid")));
    const b = await bodyOf(c);
    if (b.status) setThreadStatus(t.id, b.status);
    publish({ type: "thread", reviewId: t.review_id, threadId: t.id });
    return c.json({ ok: true });
  });
  app.delete("/api/threads/:tid", (c) => {
    exec("delete from threads where id = ?", Number(c.req.param("tid")));
    return c.json({ ok: true });
  });

  // ---- explain ---------------------------------------------------------------------------------------
  app.get("/api/templates", (c) => c.json(templatesFor(c.req.query("kind") === "explore" ? "explore" : "review").map(({ ask: _ask, ...t }) => t)));
  app.post("/api/reviews/:id/explain", async (c) => {
    const r = getReview(Number(c.req.param("id")));
    const b = await bodyOf(c);
    const tpl = templateById(b.template ?? "explain", r.kind);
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
  // the home directory, so the UI can show paths under it as ~/…
  app.get("/api/info", (c) => c.json({ home: os.homedir() }));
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
