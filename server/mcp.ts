// MCP bridge (stdio): lets an *interactive* Claude Code / Codex / any MCP client session — running on the
// user's own subscription — pull review feedback, answer threads, and hand its edits back for review.
//
//   claude mcp add preview -- preview mcp
//   codex mcp add preview -- preview mcp      (`preview setup` does both)
//
// The bridge talks to the running preview server over HTTP (PREVIEW_URL, default http://localhost:4317).

import { authorLabel, forSession, sessionAnsweredLast, toGithub, unansweredOnGithub } from "./handoff.ts";
import { createInterface } from "node:readline";
import { realpathSync } from "node:fs";
import path from "node:path";
import { env } from "./env.ts";

const BASE = (env("URL") || `http://localhost:${env("PORT") || 4317}`).replace(/\/$/, "");
const AGENT = env("AGENT_NAME") || (process.env.CLAUDECODE ? "session" : "agent");
const SESSION_ID = process.env.CLAUDE_CODE_SESSION_ID ?? process.env.CLAUDE_SESSION_ID ?? null;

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

/**
 * Default review for this session: a review of this checkout, one that linked this Claude Code session, or one of
 * the same repository on the branch checked out here (e.g. a PR review whose worktree is elsewhere).
 */
async function resolveReview(id?: number, opts: { strict?: boolean } = {}): Promise<number> {
  if (id) return id;
  const cwd = cwdReal();
  const hits = await api<{ id: number; title: string }[]>("POST", "/api/resolve", { cwd, session: SESSION_ID });
  // what goes to GitHub must not come from a guess between reviews
  if (opts.strict && hits.length > 1) throw new Error(`Several reviews match: ${hits.map((h) => `#${h.id} «${h.title}»`).join(", ")}. Pass review_id.`);
  if (hits.length) return hits[0].id;
  const reviews = await api<any[]>("GET", "/api/reviews");
  if (reviews.length === 1) return reviews[0].id;
  throw new Error(`No review matches ${cwd}. Pass review_id (see list_reviews).`);
}

const TOOLS = [
  {
    name: "start_review",
    description:
      "Ask the user to review your work in preview (the review tool): when they ask for a review or a preview, or when you have finished what you agreed to build. Commit first, and don't push. One review per branch: the first call starts it; later calls add your new commits to the same review as a new revision and return the same link. Give the user the link, then stop and wait: their comments reach you with their next message (or call get_review_feedback). Nothing goes to GitHub: when the user is happy, they ask you to push and open the pull request, and the review carries on with it.",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string", description: "Absolute path of the checkout you edited (your worktree, if you work in one)" },
        title: { type: "string", description: "The pull request's title (one line), as for set_pr_description" },
        description: {
          type: "string",
          description:
            "The pull request's description (Markdown), as for set_pr_description: the overview of the change set your colleagues will read. Notes for the reviewer alone go in add_review_note (without a path), not here.",
        },
        base: {
          type: "string",
          description:
            "What to compare against. Default: the repository's default branch. For a branch stacked on another branch: that branch, by name (not its commit), so the review follows it. Passing it again moves an existing review (after the stack was reordered). Once the pull request is open, its base on GitHub decides; when the pull request below is merged, the review stays against that branch's last commit until main is merged in.",
        },
        summary: { type: "string", description: "On later calls: what changed since the last revision" },
      },
      required: ["path"],
    },
  },
  {
    name: "set_pr_description",
    description:
      "Write the title and description of this branch's pull request, before it exists. Colleagues read it first, so make it an overview of the change set: what changes and why, how the change is structured, what is left for later. The reviewer reads exactly this in preview, next to the diff, and may edit it there. Calling again replaces what you pass (title, description, or both). Keep it here, not in a file of your own. When the reviewer asks you to open the pull request, post it unchanged (get_pr_description). Notes for the reviewer alone go in add_review_note.",
    inputSchema: {
      type: "object",
      properties: {
        review_id: { type: "number" },
        title: { type: "string", description: "One line, at most 256 characters" },
        body: { type: "string", description: "GitHub-flavoured Markdown; GitHub shows each newline as a line break" },
        replace_reviewer_edit: {
          type: "boolean",
          description: "Set only when the reviewer edited it and your text starts from their version (see get_pr_description)",
        },
      },
    },
  },
  {
    name: "get_pr_description",
    description:
      "The pull request's title and description as they are now in preview (the reviewer may have edited them), verbatim, and how to open the pull request with them. Use it when the reviewer asks you to open the pull request, and before changing a description they edited.",
    inputSchema: { type: "object", properties: { review_id: { type: "number" } } },
  },
  {
    name: "list_reviews",
    description: "List code reviews in the local review tool (id, title, source, size).",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "get_review_feedback",
    description:
      "Get the human reviewer's open comment threads for the review of the current repository (or review_id): file, line, the code excerpt, and the conversation. Use this to find out what the reviewer wants changed. After addressing a thread, commit, say what you changed with reply_to_thread, and call snapshot. Don't push: the reviewer reviews your commits first and asks you to push. Threads stay open until the reviewer has checked your answer and resolves them; threads you answered last are listed briefly at the end.",
    inputSchema: {
      type: "object",
      properties: {
        review_id: { type: "number" },
        include_resolved: { type: "boolean", description: "Also return resolved threads" },
        include_answered: { type: "boolean", description: "Also return in full the threads you answered last (waiting for the reviewer to check)" },
      },
    },
  },
  {
    name: "reply_to_thread",
    description:
      "Post a reply in a review thread (shown to the reviewer as coming from you): what you changed (with the commit), or your answer. The thread stays open: the reviewer checks your change and resolves it, or replies.",
    inputSchema: {
      type: "object",
      properties: {
        thread_id: { type: "number" },
        body: { type: "string", description: "GitHub-flavoured Markdown; reference code as `path:line`; ```mermaid for diagrams" },
      },
      required: ["thread_id", "body"],
    },
  },
  {
    name: "draft_github_reply",
    description:
      "Propose the reply to a colleague's comment on the pull request on GitHub (a thread that came from GitHub). Nothing is posted: the reviewer sees exactly this text on the thread in the review tool, and posts it as themselves, edits it, or discards it. Use this, not a file, for every reply you draft for GitHub. One draft per thread: calling it again replaces the draft. Write to the colleague, in the reviewer's voice, and say what changed (with the commit). GitHub shows each newline as a line break. Never mention review agents or @session (on GitHub that notifies an account of that name). A reply to a conversation comment (not on a line) is posted as a new comment that starts with a quote of the comment it answers; the result shows the full text.",
    inputSchema: {
      type: "object",
      properties: {
        thread_id: { type: "number", description: "The review thread (from get_review_feedback)" },
        github_comment: { type: "string", description: "Instead of thread_id: the GitHub comment's id or URL (…#discussion_r123, …#issuecomment-123)" },
        review_id: { type: "number" },
        body: { type: "string", description: "The reply, GitHub-flavoured Markdown" },
      },
      required: ["body"],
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
    description:
      "Record your edits as a new revision of the review, so they are shown to the reviewer as their own reviewable step. Call after finishing a batch of edits. Commit first, but do not push: the reviewer reviews your commits before anything goes to GitHub, and asks you to push when they are happy. For a pull request review this picks up the new commits on your local branch of the pull request.",
    inputSchema: {
      type: "object",
      properties: { review_id: { type: "number" }, summary: { type: "string", description: "Short description of what you changed" } },
    },
  },
  {
    name: "get_review_changes",
    description:
      "Edits that the review tool's own agents made (in the review's checkout, e.g. a PR worktree) and that are not in your checkout yet, as patches with the request that prompted each. Apply them in order from the repository root with `git apply --3way` (resolve conflicts if any), review the result, then call mark_review_changes_applied.",
    inputSchema: { type: "object", properties: { review_id: { type: "number" } } },
  },
  {
    name: "mark_review_changes_applied",
    description:
      "Record that the agent edits up to and including job `through_job` have been applied (or deliberately skipped) in your checkout, so they are not offered again.",
    inputSchema: { type: "object", properties: { review_id: { type: "number" }, through_job: { type: "number" } }, required: ["through_job"] },
  },
  {
    name: "get_review_status",
    description: "How far the human review has progressed: per-file reviewed / unreviewed / new-since-review line counts and the revision history.",
    inputSchema: { type: "object", properties: { review_id: { type: "number" } } },
  },
];

/** A review's pull request title and description, verbatim, and who wrote them. */
function describePr(review: {
  id: number;
  title: string;
  description: string | null;
  description_by: string | null;
  description_at: number | null;
  title_by?: string | null;
  head_branch?: string | null;
  source: string;
}): string {
  const by = review.description_by;
  const header = `Review #${review.id}${review.head_branch ? ` (branch ${review.head_branch})` : ""}`;
  // a title nobody wrote is the review's generated name, not a pull request title (rows written before title_by: kept)
  const titled = !!review.title_by || review.source === "github" || (!by && !!review.description);
  const who =
    by === "me"
      ? "edited by the reviewer"
      : by === "github" || review.source === "github"
        ? "from GitHub"
        : by
          ? `written by ${by === AGENT ? "you" : `@${by}`}`
          : review.description
            ? "written earlier"
            : null;
  const when = review.description_at ? `, ${new Date(review.description_at).toISOString().slice(0, 16).replace("T", " ")} UTC` : "";
  const title = review.source === "github" || by === "github" ? review.title.replace(/^#\d+ /, "") : review.title;
  return [
    header,
    titled ? `Title: ${title}` : "Title: none written yet (write one with set_pr_description)",
    review.description
      ? `Description${who ? ` (${who}${when})` : ""}, verbatim between the lines:\n-----\n${review.description}\n-----`
      : "No description yet.",
  ].join("\n");
}

async function call(name: string, a: Record<string, any>): Promise<string> {
  switch (name) {
    case "start_review": {
      const r = await api<any>("POST", "/api/reviews/start", {
        path: path.resolve(cwdReal(), String(a.path ?? ".")),
        title: a.title,
        description: a.description,
        base: a.base,
        cause: `@${AGENT}${a.summary ? ": " + String(a.summary).slice(0, 120) : ""}`,
        session: SESSION_ID,
      });
      const size = `${r.files} file${r.files === 1 ? "" : "s"}, +${r.added}/-${r.deleted} against ${r.base}`;
      const lines = [
        r.created
          ? `Started review #${r.id} «${r.title}»${r.branch ? ` of ${r.branch}` : ""}: ${size}.`
          : `Review #${r.id} «${r.title}»: ${r.revision_created ? `recorded revision r${r.seq}` : `no changes since r${r.seq}`} (${size}).`,
        `Link for the user: ${r.url}`,
      ];
      if (!r.files) lines.push("There is nothing to review yet: no changes against the base. Did you pass the checkout you edited as `path`?");
      if (r.pr_url)
        lines.push(
          `It follows the pull request ${r.pr_url}${r.base_why === "github" || r.base_why === "merged" ? " and its base on GitHub (not `base`)" : ""}.`,
        );
      if (r.base_why === "below") lines.push(`It is against ${r.base}: the branch below this one, which has its own review.`);
      if (r.base_why === "merged")
        lines.push(`The pull request below (${r.base}) was merged: until main is merged into this branch, the review is against that branch's last commit.`);
      if (r.pr?.ahead) lines.push(`${r.pr.ahead} commit${r.pr.ahead > 1 ? "s are" : " is"} not on GitHub yet: don't push until the user asks.`);
      if (r.description_ignored) lines.push(`Your title and description were not used: ${r.description_ignored}`);
      else if (!r.has_description && !r.pr_url)
        lines.push("There is no pull request description yet: write one with set_pr_description (an overview of the change set).");
      lines.push(`Use review_id ${r.id} with the other tools. Now give the user the link and wait for their review.`);
      return lines.join("\n");
    }
    case "set_pr_description": {
      if (a.title === undefined && a.body === undefined) return "Pass a title, a body, or both.";
      const id = await resolveReview(a.review_id, { strict: true });
      try {
        const { review } = await api<any>("PUT", `/api/reviews/${id}/description`, {
          title: a.title,
          body: a.body,
          author: AGENT,
          force: a.replace_reviewer_edit === true,
        });
        return `Saved. The reviewer sees it in preview:\n\n${describePr(review)}`;
      } catch (e) {
        if (!/: 409 /.test((e as Error).message)) throw e;
        const { review } = await api<any>("GET", `/api/reviews/${id}`);
        let why = (e as Error).message;
        try {
          why = JSON.parse(why.replace(/^[^{]*/, "")).error ?? why;
        } catch {
          /* not JSON */
        }
        return `Not saved: ${why}\n\n${describePr(review)}`;
      }
    }
    case "get_pr_description": {
      const id = await resolveReview(a.review_id, { strict: true });
      const { review } = await api<any>("GET", `/api/reviews/${id}`);
      const titled = !!review.title_by || (!review.description_by && !!review.description);
      const open = review.pr_url
        ? `The pull request is open (${review.pr_url}); this is its title and description on GitHub as of the last sync, and they are edited there.`
        : !titled || !review.description?.trim()
          ? "Nothing to open a pull request with yet: write the title and description first (set_pr_description), so the reviewer can read them."
          : "To open the pull request with exactly this: push, then write the description to a file unchanged and run `gh pr create --draft --title '<the title>' --body-file <that file>` (with `--base <branch>` for a branch stacked on another). If it needs changing, change it here first (set_pr_description), so the reviewer sees it.";
      return `${describePr(review)}\n\n${open}`;
    }
    case "list_reviews": {
      const rs = await api<any[]>("GET", "/api/reviews");
      return (
        rs.map((r) => `#${r.id} ${r.title} [${r.source}] ${r.last_files} files +${r.last_added}/-${r.last_deleted} · ${r.workdir}`).join("\n") || "No reviews."
      );
    }
    case "get_review_feedback": {
      const id = await resolveReview(a.review_id);
      const [threads, agents] = await Promise.all([api<any[]>("GET", `/api/reviews/${id}/threads`), api<any[]>("GET", "/api/agents")]);
      const agentIds = agents.map((x) => x.id);
      // threads the session answered last wait for the reviewer to check them: listed briefly, not as feedback again
      const answered = (t: any) => t.status === "open" && sessionAnsweredLast(t, agentIds);
      const list = threads.filter((t) => (a.include_resolved || t.status === "open") && (a.include_answered || !answered(t)));
      const waiting = a.include_answered ? [] : threads.filter(answered);
      // what was read here counts as delivered (the hook will not announce it again)
      await api("POST", "/api/inbox", { cwd: cwdReal(), session: process.env.CLAUDE_CODE_SESSION_ID ?? null, ack: true }).catch(() => {});
      const where = (t: any) =>
        t.anchor
          ? `${t.anchor.path}:${t.anchor.lineStart}${t.anchor.line !== t.anchor.lineStart ? "-" + t.anchor.line : ""}${t.anchor.side === "base" ? " (deleted lines, old version)" : ""}`
          : t.path
            ? `${t.path}${t.line_start ? `:${t.line_start} (outdated)` : ""}`
            : "whole change set";
      // colleagues' GitHub comments that have no reply from the reviewer on GitHub yet (open or resolved here)
      const prefs = await api<any>("GET", `/api/reviews/${id}`).then(
        (r) => (typeof r.review.prefs === "string" ? JSON.parse(r.review.prefs || "{}") : (r.review.prefs ?? {})),
        () => ({}),
      );
      const noReply = new Set<number>(prefs.ghNoReply ?? []);
      const owed = threads.filter((t) => !noReply.has(t.id) && unansweredOnGithub(t, prefs.ghLogin));
      const drafted = threads.filter((t) => t.github_draft);
      const tail =
        (waiting.length
          ? `\n\n${waiting.length} thread${waiting.length > 1 ? "s" : ""} you answered last, waiting for the reviewer to check (include_answered=true for the full text): ${waiting.map((t) => `${t.id} (${where(t)})`).join(", ")}.`
          : "") +
        (owed.length
          ? `\n\nGitHub comments without the reviewer's reply on GitHub yet: thread${owed.length > 1 ? "s" : ""} ${owed.map((t) => `${t.id}${t.github_draft ? " (drafted)" : ""}`).join(", ")}. When asked to draft replies for GitHub, propose each with draft_github_reply (the reviewer posts them).`
          : "") +
        (drafted.length ? `\nYour drafts for GitHub, not posted yet: thread${drafted.length > 1 ? "s" : ""} ${drafted.map((t) => t.id).join(", ")}.` : "");
      if (!list.length) return `No open review threads that need you.${tail}`;
      const forYou = list.filter((t) => t.comments.some((c: any) => forSession(c.author, c.body, agentIds, toGithub(c))));
      const header = `${list.length} open thread${list.length > 1 ? "s" : ""}; ${forYou.length} for you (marked FOR YOU: requests from the reviewer, or hand-offs from review agents answering the reviewer). The others are conversations between the reviewer and review agents, for context.\n\n`;
      return (
        header +
        list
          .map((t) => {
            const convo = t.comments
              .map((c: any) => `  - ${authorLabel(c.author)}${c.author.startsWith("github:") && c.url ? ` ${c.url}` : ""}: ${c.body.replace(/\n/g, "\n    ")}`)
              .join("\n");
            const draft = t.github_draft
              ? `\n  Your draft reply for GitHub (not posted; the reviewer posts it):\n    ${t.github_draft.text.replace(/\n/g, "\n    ")}`
              : "";
            const toYou = t.comments.some((c: any) => forSession(c.author, c.body, agentIds, toGithub(c))) ? ", FOR YOU" : "";
            const state = answered(t) ? ", answered by you, waiting for the reviewer to check" : "";
            return `### Thread ${t.id} — ${where(t)} [${t.status}${t.outdated ? ", code changed since" : ""}${toYou}${state}]\n${t.excerpt ? "```\n" + t.excerpt + "\n```\n" : ""}${convo}${draft}`;
          })
          .join("\n\n") +
        tail
      );
    }
    case "reply_to_thread": {
      // no resolving: the reviewer resolves a thread once they have checked the answer
      await api("POST", `/api/threads/${a.thread_id}/comments`, { body: a.body, author: AGENT });
      return `Replied to thread ${a.thread_id}. It stays open until the reviewer has checked it.`;
    }
    case "draft_github_reply": {
      const review_id = a.thread_id ? a.review_id : await resolveReview(a.review_id);
      const r = await api<{ thread_id: number; text: string; inline: boolean }>("PUT", "/api/github-drafts", {
        thread_id: a.thread_id ?? null,
        github_comment: a.github_comment ?? null,
        review_id: review_id ?? null,
        body: a.body,
        author: AGENT,
      });
      return `Draft saved on thread ${r.thread_id}; nothing is posted. The reviewer sees it there and posts it ${r.inline ? "as a reply in the comment's thread on GitHub" : "as a new comment on the pull request's conversation"}, edits it, or discards it. Exactly as it would be posted:\n\n${r.text}`;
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
      const { review } = await api<any>("GET", `/api/reviews/${id}`);
      const github = !!review.gh_slug; // also a local review: links its branch's PR once there is one
      const r = await api<any>("POST", `/api/reviews/${id}/refresh`, { github, cause: `@${AGENT}${a.summary ? ": " + String(a.summary).slice(0, 120) : ""}` });
      const pr = r.pr as { ahead: number; diverged: boolean; local: boolean } | null;
      const pushed = pr
        ? (pr.ahead ? ` ${pr.ahead} commit${pr.ahead > 1 ? "s are" : " is"} not on GitHub yet: don't push until the reviewer asks.` : "") +
          (pr.diverged ? " Your branch and the pull request have diverged." : "")
        : "";
      if (r.created) return `Recorded revision r${r.seq}.${pushed}`;
      if (review.source === "github" && pr && !pr.local)
        return `No new commits since r${r.seq}, and the review could not find your local branch of the pull request (it looks in the repositories of the sessions linked to the review). Commit on the PR's branch, then call snapshot again.`;
      return review.source === "github"
        ? `No new commits since r${r.seq}: commit your changes (don't push), then call snapshot again.${pushed}`
        : `No changes since r${r.seq}.${pushed}`;
    }
    case "get_review_changes": {
      const id = await resolveReview(a.review_id);
      const ps = await api<any[]>("GET", `/api/reviews/${id}/agent-patches`);
      if (!ps.length) return "No pending agent edits.";
      return (
        ps
          .map(
            (p) =>
              `### Job ${p.job} — @${p.agent} (review revisions r${p.revBefore} → r${p.revAfter})\nRequest: ${p.request || "(none)"}\nFiles: ${p.files.join(", ")}\n\n\`\`\`diff\n${p.patch.length > 60000 ? p.patch.slice(0, 60000) + "\n… (truncated; fetch the rest with review_id and job)" : p.patch}\`\`\``,
          )
          .join("\n\n") + `\n\nApply in order (git apply --3way), then call mark_review_changes_applied with through_job=${ps[ps.length - 1].job}.`
      );
    }
    case "mark_review_changes_applied": {
      const id = await resolveReview(a.review_id);
      await api("POST", `/api/reviews/${id}/agent-patches/applied`, { through: a.through_job });
      return `Marked agent edits through job ${a.through_job} as applied.`;
    }
    case "get_review_status": {
      const id = await resolveReview(a.review_id);
      const [{ revisions }, files] = await Promise.all([api<any>("GET", `/api/reviews/${id}`), api<any>("GET", `/api/reviews/${id}/files`)]);
      const lines = files.files.map(
        (f: any) =>
          `${f.reviewed === f.total && f.total ? "✓" : f.fresh ? "★" : "·"} ${f.path}  ${f.reviewed}/${f.total} reviewed${f.fresh ? `, ${f.fresh} new since review` : ""}${f.openThreads ? `, ${f.openThreads} open threads` : ""}`,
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
            serverInfo: { name: "preview", version: "0.1.0" },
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
