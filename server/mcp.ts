// MCP bridge (stdio): lets an *interactive* Claude Code / Codex / any MCP client session — running on the
// user's own subscription — pull review feedback, answer threads, and hand its edits back for review.
//
//   claude mcp add review -- review mcp
//   codex mcp add review -- review mcp
//
// The bridge talks to the running review server over HTTP (REVIEW_URL, default http://localhost:4317).

import { createInterface } from "node:readline";
import { realpathSync } from "node:fs";

const BASE = (process.env.REVIEW_URL || `http://localhost:${process.env.REVIEW_PORT || 4317}`).replace(/\/$/, "");
const AGENT = process.env.REVIEW_AGENT_NAME || "agent";

async function api<T = any>(method: string, path: string, body?: unknown): Promise<T> {
  const res = await fetch(BASE + path, {
    method,
    headers: { "x-review": "1", ...(body !== undefined ? { "content-type": "application/json" } : {}) },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`${method} ${path}: ${res.status} ${text.slice(0, 300)}`);
  return text ? JSON.parse(text) : (undefined as T);
}

function cwdReal(): string {
  try {
    return realpathSync(process.cwd());
  } catch {
    return process.cwd();
  }
}

/** Default review: the most recently updated one whose workdir/repo contains the client's cwd. */
async function resolveReview(id?: number): Promise<number> {
  if (id) return id;
  const reviews = await api<any[]>("GET", "/api/reviews");
  const cwd = cwdReal();
  const hit = reviews.find((r) => cwd === r.workdir || cwd.startsWith(r.workdir + "/") || cwd === r.repo_path || cwd.startsWith(r.repo_path + "/"));
  if (hit) return hit.id;
  if (reviews.length === 1) return reviews[0].id;
  throw new Error(`No review matches ${cwd}. Pass review_id (see list_reviews).`);
}

const TOOLS = [
  {
    name: "list_reviews",
    description: "List code reviews in the local review tool (id, title, source, size).",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "get_review_feedback",
    description:
      "Get the human reviewer's open comment threads for the review of the current repository (or review_id): file, line, the code excerpt, and the conversation. Use this to find out what the reviewer wants changed. After addressing a thread, call reply_to_thread (optionally resolve=true) and then snapshot.",
    inputSchema: {
      type: "object",
      properties: {
        review_id: { type: "number" },
        include_resolved: { type: "boolean", description: "Also return resolved threads" },
      },
    },
  },
  {
    name: "reply_to_thread",
    description: "Post a reply in a review thread (shown to the reviewer as coming from you). Set resolve=true when you have fully addressed it.",
    inputSchema: {
      type: "object",
      properties: { thread_id: { type: "number" }, body: { type: "string", description: "GitHub-flavoured Markdown; reference code as `path:line`; ```mermaid for diagrams" }, resolve: { type: "boolean" } },
      required: ["thread_id", "body"],
    },
  },
  {
    name: "add_review_note",
    description:
      "Leave a note for the reviewer anchored to a line (or a file, or the whole change if path is omitted) — e.g. to explain a non-obvious decision, flag a risk, or point out what deserves careful review. Line numbers refer to the current version of the file.",
    inputSchema: {
      type: "object",
      properties: {
        review_id: { type: "number" },
        path: { type: "string" },
        line: { type: "number" },
        end_line: { type: "number" },
        body: { type: "string" },
      },
      required: ["body"],
    },
  },
  {
    name: "snapshot",
    description: "Record the current working tree as a new revision of the review, so your edits are shown to the reviewer as their own reviewable step. Call after finishing a batch of edits.",
    inputSchema: { type: "object", properties: { review_id: { type: "number" }, summary: { type: "string", description: "Short description of what you changed" } } },
  },
  {
    name: "get_review_status",
    description: "How far the human review has progressed: per-file reviewed / unreviewed / new-since-review line counts and the revision history.",
    inputSchema: { type: "object", properties: { review_id: { type: "number" } } },
  },
];

async function call(name: string, a: Record<string, any>): Promise<string> {
  switch (name) {
    case "list_reviews": {
      const rs = await api<any[]>("GET", "/api/reviews");
      return rs.map((r) => `#${r.id} ${r.title} [${r.source}] ${r.last_files} files +${r.last_added}/-${r.last_deleted} · ${r.workdir}`).join("\n") || "No reviews.";
    }
    case "get_review_feedback": {
      const id = await resolveReview(a.review_id);
      const threads = await api<any[]>("GET", `/api/reviews/${id}/threads`);
      const list = threads.filter((t) => a.include_resolved || t.status === "open");
      if (!list.length) return "No open review threads.";
      return list
        .map((t) => {
          const where = t.anchor
            ? `${t.anchor.path}:${t.anchor.lineStart}${t.anchor.line !== t.anchor.lineStart ? "-" + t.anchor.line : ""}${t.anchor.side === "base" ? " (deleted lines, old version)" : ""}`
            : t.path
              ? `${t.path}${t.line_start ? `:${t.line_start} (outdated)` : ""}`
              : "whole change set";
          const convo = t.comments.map((c: any) => `  - ${c.author === "me" ? "reviewer" : "@" + c.author}: ${c.body.replace(/\n/g, "\n    ")}`).join("\n");
          return `### Thread ${t.id} — ${where} [${t.status}${t.outdated ? ", code changed since" : ""}]\n${t.excerpt ? "```\n" + t.excerpt + "\n```\n" : ""}${convo}`;
        })
        .join("\n\n");
    }
    case "reply_to_thread": {
      await api("POST", `/api/threads/${a.thread_id}/comments`, { body: a.body, author: AGENT, resolve: !!a.resolve });
      return `Replied to thread ${a.thread_id}${a.resolve ? " and resolved it" : ""}.`;
    }
    case "add_review_note": {
      const id = await resolveReview(a.review_id);
      const r = await api<any>("POST", `/api/reviews/${id}/threads`, {
        path: a.path ?? null,
        side: a.path ? "head" : null,
        lineStart: a.line ?? null,
        lineEnd: a.end_line ?? a.line ?? null,
        body: a.body,
        author: AGENT,
      });
      return `Added note (thread ${r.thread.id}).`;
    }
    case "snapshot": {
      const id = await resolveReview(a.review_id);
      const r = await api<any>("POST", `/api/reviews/${id}/refresh`, { cause: `@${AGENT}${a.summary ? ": " + String(a.summary).slice(0, 120) : ""}` });
      return r.created ? `Recorded revision r${r.seq}.` : `No changes since r${r.seq}.`;
    }
    case "get_review_status": {
      const id = await resolveReview(a.review_id);
      const [{ revisions }, files] = await Promise.all([api<any>("GET", `/api/reviews/${id}`), api<any>("GET", `/api/reviews/${id}/files`)]);
      const lines = files.files.map(
        (f: any) => `${f.reviewed === f.total && f.total ? "✓" : f.fresh ? "★" : "·"} ${f.path}  ${f.reviewed}/${f.total} reviewed${f.fresh ? `, ${f.fresh} new since review` : ""}${f.openThreads ? `, ${f.openThreads} open threads` : ""}`,
      );
      return `Progress: ${files.progress.reviewed}/${files.progress.total} changed lines reviewed.\nRevisions: ${revisions.map((r: any) => `r${r.seq} (${r.cause})`).join(", ")}\n\n${lines.join("\n")}`;
    }
  }
  throw new Error(`unknown tool ${name}`);
}

export function runMcp() {
  const rl = createInterface({ input: process.stdin });
  const send = (msg: unknown) => process.stdout.write(JSON.stringify(msg) + "\n");
  rl.on("line", async (line) => {
    if (!line.trim()) return;
    let msg: any;
    try {
      msg = JSON.parse(line);
    } catch {
      return send({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "parse error" } });
    }
    const { id, method, params } = msg;
    if (id === undefined || id === null) return; // notification
    try {
      if (method === "initialize") {
        return send({
          jsonrpc: "2.0",
          id,
          result: {
            protocolVersion: params?.protocolVersion ?? "2025-06-18",
            capabilities: { tools: {} },
            serverInfo: { name: "review", version: "0.1.0" },
            instructions:
              "Bridge to the human's local code review tool. Use get_review_feedback to see what the reviewer asked for, reply_to_thread to answer, add_review_note to explain your changes, and snapshot after edits so they show up as a reviewable revision.",
          },
        });
      }
      if (method === "ping") return send({ jsonrpc: "2.0", id, result: {} });
      if (method === "tools/list") return send({ jsonrpc: "2.0", id, result: { tools: TOOLS } });
      if (method === "tools/call") {
        try {
          const text = await call(params.name, params.arguments ?? {});
          return send({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text }] } });
        } catch (e) {
          return send({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text: String((e as Error).message) }], isError: true } });
        }
      }
      send({ jsonrpc: "2.0", id, error: { code: -32601, message: `method not found: ${method}` } });
    } catch (e) {
      send({ jsonrpc: "2.0", id, error: { code: -32603, message: String((e as Error).message) } });
    }
  });
}
