// Agent jobs: a comment that @mentions an agent (or an Explain request) becomes a job. The job snapshots the
// workdir first (so any pending human edits are isolated), runs the agent, snapshots again, and posts the
// agent's answer back into the thread. Edits therefore always arrive as their own revision.

import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import path from "node:path";
import { AuthorBrief, authorBrief, linkedTranscriptDirs, reviewPrefs } from "./authoring.ts";
import { authorLabel } from "./handoff.ts";
import { exec, now, q, q1, dataDir } from "./db.ts";
import { AgentConfig, AgentMode, getAgent, mentionedAgents, runAgent } from "./agents.ts";
import { publish } from "./events.ts";
import { gitFor, splitLines } from "./git.ts";
import {
  CommentRow,
  ReviewRow,
  ThreadRow,
  addComment,
  changeSetFor,
  getReview,
  getThread,
  isExplore,
  prStatus,
  revision,
  snapshot,
  threadComments,
  threadsFor,
} from "./reviews.ts";

interface Template {
  id: string;
  label: string;
  mode: AgentMode;
  scopes: ("changeset" | "file" | "lines")[];
  ask: string;
  hint: string;
}

const TEMPLATES: Template[] = [
  {
    id: "explain",
    label: "Explain",
    mode: "read",
    scopes: ["changeset", "file", "lines"],
    hint: "What does this do and why?",
    ask: "Explain this change to a reviewer who has not seen the code before: the intent, how it works step by step, the important invariants, and anything surprising. Prefer concrete references (`path:line`) over generalities.",
  },
  {
    id: "diagram",
    label: "Diagram",
    mode: "read",
    scopes: ["changeset", "file", "lines"],
    hint: "Mermaid diagrams of control/data flow",
    ask: "Explain this change visually. Produce one to three Mermaid diagrams (flowchart, sequenceDiagram, stateDiagram or classDiagram, whichever fits best) that show the control flow / data flow / structure, ideally contrasting before vs after. Keep node labels short. Follow each diagram with 2-4 sentences of explanation.",
  },
  {
    id: "walkthrough",
    label: "Guided tour",
    mode: "read",
    scopes: ["changeset", "file"],
    hint: "Suggested reading order with notes",
    ask: "Give the reviewer a guided tour of this change. Start with a 2-3 sentence summary of intent. Then give a numbered reading order: for each step, a `path:line` reference to where to look and one short paragraph about what to look for and how it connects to the previous step. Finish with what is NOT covered by the change (e.g. callers that might need updates).",
  },
  {
    id: "bigpicture",
    label: "Big picture",
    mode: "read",
    scopes: ["changeset", "file", "lines"],
    hint: "How it fits into the architecture",
    ask: "Explain how this change fits into the bigger picture of the codebase. Which modules, callers and callees are affected? What assumptions elsewhere does it rely on or change? Include a Mermaid diagram of the affected components and their relationships, highlighting what changed.",
  },
  {
    id: "risks",
    label: "Risks",
    mode: "read",
    scopes: ["changeset", "file", "lines"],
    hint: "What could break? Edge cases, perf, security",
    ask: "Act as a skeptical senior reviewer. List the concrete risks in this change, most severe first: correctness bugs, edge cases, concurrency, performance, security, API/compat. For each: `path:line`, what could go wrong, and how to verify. Do not pad the list; say so if it looks solid.",
  },
  {
    id: "tests",
    label: "Tests",
    mode: "read",
    scopes: ["changeset", "file", "lines"],
    hint: "Coverage and missing tests",
    ask: "Which existing tests exercise this change, and what is not covered? Propose the most valuable missing test cases (name + what it asserts), most important first.",
  },
  {
    id: "benchmark",
    label: "Benchmark",
    mode: "exec",
    scopes: ["file", "lines"],
    hint: "Write & run a micro-benchmark (base vs head)",
    ask: "Measure the performance impact of this code. Write a small, self-contained micro-benchmark in the scratch directory given below (NOT in the repository), comparing the base implementation with the head implementation where possible (use `git show <base>:<path>` to obtain the old version). Run it, then report: methodology, a Markdown table of results (with units and variance), and a one-paragraph interpretation. If a fair benchmark is not possible, explain why and do a complexity analysis instead. Do not modify files in the repository.",
  },
];

/** Asking about a codebase being explored (no change to review): what it is, how it is built, how it works. */
const EXPLORE_TEMPLATES: Template[] = [
  {
    id: "overview",
    label: "Architecture overview",
    mode: "read",
    scopes: ["changeset"],
    hint: "What it is, its parts, how they fit",
    ask: "Give an overview of this codebase for a developer who is new to it. 1) What it is for, in 2-3 sentences. 2) Its main components (modules, layers or packages): for each, what it is responsible for and where it lives (`path`). 3) How they fit together: one Mermaid diagram of the main components and the main data or control flow between them. 4) The key abstractions to know first, each with the `path:line` of its definition. 5) Where to start reading: 3-5 files, in order, and why. Read the code (start from the README, the build files and the entry points) rather than guessing.",
  },
  {
    id: "concepts",
    label: "Key concepts",
    mode: "read",
    scopes: ["changeset", "file"],
    hint: "The core abstractions and how they relate",
    ask: "Explain the key concepts of this codebase (or of the part anchored above): the core types, classes, interfaces or modules a reader must understand, the important ones first (5-12). For each: what it represents, its main responsibilities, where it is defined (`path:line`), and what uses it. Then one Mermaid classDiagram (or flowchart) of how they relate. Finish with a short glossary of the domain terms used in the code.",
  },
  {
    id: "explain",
    label: "Explain",
    mode: "read",
    scopes: ["changeset", "file", "lines"],
    hint: "What this does and how it fits",
    ask: "Explain this code to a developer who is new to the codebase: what it does, how it works step by step, how it fits into the rest (who calls it, what it relies on), and anything surprising. Prefer concrete references (`path:line`) over generalities.",
  },
  {
    id: "trace",
    label: "How it's used",
    mode: "read",
    scopes: ["file", "lines"],
    hint: "Callers, data flow, where it fits",
    ask: "Trace how this code is used: who calls it (`path:line`; search the code, don't guess), what it calls, the data flowing in and out, and the typical path through the program that reaches it. End with a Mermaid sequenceDiagram of the most common path.",
  },
  {
    id: "diagram",
    label: "Diagram",
    mode: "read",
    scopes: ["changeset", "file", "lines"],
    hint: "Mermaid diagrams of structure and flow",
    ask: "Explain this code visually: one to three Mermaid diagrams (flowchart, sequenceDiagram, stateDiagram or classDiagram, whichever fits) of its structure and its control or data flow, with short labels. Follow each diagram with 2-4 sentences.",
  },
];

/** The templates for a review, or for a codebase being explored. */
export const templatesFor = (kind: ReviewRow["kind"]) => (kind === "explore" ? EXPLORE_TEMPLATES : TEMPLATES);

// ---------------------------------------------------------------------------------------------------------

interface Lock {
  busy: boolean;
  waiters: (() => void)[];
}
const editLocks = new Map<string, Lock>();
async function withEditLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
  let l = editLocks.get(key);
  if (!l) editLocks.set(key, (l = { busy: false, waiters: [] }));
  if (l.busy) await new Promise<void>((r) => l!.waiters.push(r));
  l.busy = true;
  try {
    return await fn();
  } finally {
    l.busy = false;
    l.waiters.shift()?.();
  }
}

const controllers = new Map<number, AbortController>();

/** True while an editing agent is working in this directory (don't snapshot half-finished edits). */
export function isWorkdirBusy(dir: string): boolean {
  return !!editLocks.get(dir)?.busy;
}

export interface JobRow {
  id: number;
  review_id: number;
  thread_id: number | null;
  agent: string;
  kind: string;
  status: string;
  activity: string;
  result: string | null;
  error: string | null;
  rev_before: number | null;
  rev_after: number | null;
  created_at: number;
  finished_at: number | null;
}

function jobDTO(j: JobRow) {
  return { ...j, activity: JSON.parse(j.activity || "[]") as string[] };
}

export function listJobs(reviewId: number) {
  return q<JobRow>("select * from jobs where review_id = ? order by id desc limit 200", reviewId).map(jobDTO);
}

function emitJob(id: number) {
  const j = q1<JobRow>("select * from jobs where id = ?", id);
  if (j) publish({ type: "job", reviewId: j.review_id, job: jobDTO(j) });
}

export function cancelJob(id: number) {
  controllers.get(id)?.abort();
  exec("update jobs set status = 'cancelled', finished_at = ? where id = ? and status in ('queued')", now(), id);
  emitJob(id);
}

/** Called after a human comment is added: dispatch every @mentioned agent. */
export function dispatchMentions(review: ReviewRow, thread: ThreadRow, comment: CommentRow, mode?: AgentMode): number[] {
  const agents = mentionedAgents(comment.body);
  return agents.map((a) => enqueue(review, thread, a, "comment", mode ?? "edit"));
}

/** What an agent may do in a review: exploring a codebase, it reads, never edits or runs things there. */
export const jobMode = (review: ReviewRow, mode: AgentMode): AgentMode => (isExplore(review) ? "read" : mode);

export function enqueue(review: ReviewRow, thread: ThreadRow, agent: AgentConfig, kind: string, mode: AgentMode): number {
  mode = jobMode(review, mode);
  const t = now();
  const { lastInsertRowid: id } = exec(
    "insert into jobs (review_id, thread_id, agent, kind, status, created_at) values (?, ?, ?, ?, 'queued', ?)",
    review.id,
    thread.id,
    agent.id,
    kind,
    t,
  );
  emitJob(id);
  void runJob(id, mode).catch((e) => console.error("[preview] job", id, e));
  return id;
}

async function runJob(id: number, mode: AgentMode) {
  const job = q1<JobRow>("select * from jobs where id = ?", id)!;
  const review = getReview(job.review_id);
  const agent = getAgent(job.agent);
  if (!agent) return fail(id, `unknown agent ${job.agent}`);
  const ctrl = new AbortController();
  controllers.set(id, ctrl);
  const activity: string[] = [];
  let flushTimer: NodeJS.Timeout | null = null;
  const flush = () => {
    flushTimer = null;
    exec("update jobs set activity = ? where id = ?", JSON.stringify(activity.slice(-300)), id);
  };
  const onActivity = (line: string) => {
    activity.push(line);
    publish({ type: "job-activity", reviewId: review.id, jobId: id, line });
    if (!flushTimer) flushTimer = setTimeout(flush, 800);
  };

  // Authoring-session context is decided up front, because it can change the mode: a fork of the developer's
  // session is always read-only (its edits would land in the review's checkout, not the developer's; code changes
  // go to the developer's own session with @session). Session content goes to Claude only.
  const thread0 = getThread(job.thread_id!);
  const sessions0 = JSON.parse(thread0.agent_sessions || "{}") as Record<string, string>;
  const forkedThread = sessions0[`${agent.id}#fork`] === "1";
  let brief: AuthorBrief | null = null;
  if (agent.type === "claude-cli" && !sessions0[agent.id]) brief = await authorBrief(review, thread0, revision(review.id, null).seq).catch(() => null);
  if (brief?.fork && mode === "exec") brief.fork = null; // benchmarks need to run things: fresh agent + digest
  if (brief?.fork || forkedThread) mode = "read";
  // the transcripts are readable (for grepping details) only by read-only agents
  const transcriptDirs = agent.type === "claude-cli" && mode === "read" ? (brief?.transcriptDirs ?? (await linkedTranscriptDirs(review).catch(() => []))) : [];

  const body = async () => {
    if (ctrl.signal.aborted) return;
    exec("update jobs set status = 'running' where id = ?", id);
    emitJob(id);
    // Read-only jobs run in parallel with editing ones: never snapshot someone else's half-finished edit.
    const busy = () => mode === "read" && isWorkdirBusy(review.workdir);
    const before = busy() ? { revision: revision(review.id, null), created: false } : await snapshot(review, "before agent");
    exec("update jobs set rev_before = ? where id = ?", before.revision.seq, id);
    const thread = getThread(job.thread_id!);
    const sessions = JSON.parse(thread.agent_sessions || "{}") as Record<string, string>;
    const prior = sessions[agent.id] ?? null;
    const scratchDir = mode === "exec" ? path.join(dataDir(), "scratch", `job-${id}`) : undefined;
    if (scratchDir) mkdirSync(scratchDir, { recursive: true });
    const newSession = agent.type === "claude-cli" && !prior ? randomUUID() : null;
    if (newSession) exec("insert or ignore into spawned_sessions (session_id, review_id, created_at) values (?, ?, ?)", newSession, review.id, now());
    if (brief)
      onActivity(
        `↳ ${brief.fork ? "forking (read-only)" : "with context from"} the authoring session «${brief.fork?.title ?? brief.label.replace(/^context from session /, "")}»`,
      );
    const ctx = await buildPrompt(review, before.revision.seq, thread, agent, mode, { followUp: !!prior, scratchDir, brief });
    try {
      const res = await runAgent({
        agent,
        mode,
        cwd: review.workdir,
        prompt: ctx.prompt,
        messages: ctx.messages,
        session: prior,
        newSession,
        forkFrom: brief?.fork?.sid ?? null,
        addDirs: transcriptDirs,
        scratchDir,
        // preview's own clones of GitHub code: not the user's configuration
        untrusted: review.source === "github",
        onActivity,
        signal: ctrl.signal,
      });
      if (res.session && res.session !== prior) {
        sessions[agent.id] = res.session;
        if (brief?.fork) sessions[`${agent.id}#fork`] = "1";
        exec("update threads set agent_sessions = ? where id = ?", JSON.stringify(sessions), thread.id);
      }
      // Snapshot after every job — including read-only ones, so an agent can never change files unnoticed.
      let after: number | null = null;
      if (!busy()) {
        const s = await snapshot(review, mode === "read" ? `⚠ @${agent.id} changed files during read-only job ${id}` : `@${agent.id} (job ${id})`);
        if (s.created) after = s.revision.seq;
      }
      flush();
      exec("update jobs set status = 'done', result = ?, rev_after = ?, finished_at = ? where id = ?", res.text, after, now(), id);
      addComment(thread.id, agent.id, res.text, id);
      publish({ type: "thread", reviewId: review.id, threadId: thread.id });
      emitJob(id);
    } catch (e) {
      flush();
      // Even a failed/cancelled agent may have edited files: capture them.
      if (!busy()) {
        const s = await snapshot(review, `@${agent.id} (job ${id}, ${ctrl.signal.aborted ? "cancelled" : "failed"})`).catch(() => null);
        if (s?.created) exec("update jobs set rev_after = ? where id = ?", s.revision.seq, id);
      }
      if (ctrl.signal.aborted) {
        exec("update jobs set status = 'cancelled', finished_at = ? where id = ?", now(), id);
        emitJob(id);
      } else fail(id, (e as Error).message);
    } finally {
      controllers.delete(id);
    }
  };

  try {
    if (mode === "read") await body();
    else await withEditLock(review.workdir, body);
  } catch (e) {
    fail(id, (e as Error).message);
  }
}

function fail(id: number, msg: string) {
  exec("update jobs set status = 'error', error = ?, finished_at = ? where id = ?", msg, now(), id);
  const j = q1<JobRow>("select * from jobs where id = ?", id);
  if (j?.thread_id) {
    addComment(j.thread_id, j.agent, `⚠️ **${j.agent} failed:** ${msg.slice(0, 2000)}`, id);
    publish({ type: "thread", reviewId: j.review_id, threadId: j.thread_id });
  }
  emitJob(id);
}

// ---------------------------------------------------------------------------------------------------------
// Prompt construction

const LANG_BY_EXT: Record<string, string> = {
  ts: "ts",
  tsx: "tsx",
  js: "js",
  py: "python",
  rs: "rust",
  go: "go",
  java: "java",
  rb: "ruby",
  c: "c",
  h: "c",
  cc: "cpp",
  cpp: "cpp",
  hpp: "cpp",
  cs: "csharp",
  kt: "kotlin",
  swift: "swift",
  sh: "bash",
  md: "markdown",
  json: "json",
  yaml: "yaml",
  yml: "yaml",
  sql: "sql",
};

export async function buildPrompt(
  review: ReviewRow,
  seq: number,
  thread: ThreadRow,
  agent: AgentConfig,
  mode: AgentMode,
  opts: { followUp: boolean; scratchDir?: string; brief?: AuthorBrief | null },
): Promise<{ prompt: string; messages?: { role: "system" | "user" | "assistant"; content: string }[] }> {
  const rev = revision(review.id, seq);
  const cs = await changeSetFor(review, rev);
  const git = gitFor(review.workdir);
  const comments = threadComments(thread.id);
  const threads = await threadsFor(review, seq);
  const anchor = threads.find((t) => t.id === thread.id)?.anchor ?? null;
  const stateless = agent.type === "openai";
  const latest = [...comments].reverse().find((c) => c.author === "me");

  const lines: string[] = [];
  const headDesc = review.head_ref === "WORKTREE" ? "the current working tree (including uncommitted changes)" : review.head_ref;
  if (opts.brief?.fork) {
    lines.push(
      "[This message comes from the developer's code review tool, not from their terminal.]",
      "You are a *fork* of the Claude Code session that wrote this change: you keep its memory, but the developer's own session continues separately and will not see this conversation. Answer from what you remember of the work (the requests, the decisions, what was tried and dropped), and check the code where needed.",
      `The code under review is checked out at ${review.workdir}, which is now your working directory.${opts.brief.fork.cwd && opts.brief.fork.cwd !== review.workdir ? ` Your earlier checkout (${opts.brief.fork.cwd}) may be on another branch by now: do not read or change files there.` : ""}`,
      "",
    );
  }
  const explore = isExplore(review);
  if (explore && !opts.followUp) {
    // a whole codebase, not a change: say what it is and how it is laid out (a list of hundreds of files says little)
    lines.push(
      `You are @${agent.id}, an AI agent in a code-reading tool. A developer is exploring a codebase they want to understand, and is talking to you in a thread. Your final message is posted verbatim as your reply in that thread.`,
      "",
      "## The codebase",
      `- Repository: ${review.gh_slug} (https://github.com/${review.gh_slug}), ${review.head_branch} at commit ${rev.head_commit}`,
      `- Checked out at ${review.workdir}, your working directory: the version the developer is reading. Read anything there.`,
    );
    if (review.description?.trim()) lines.push(`- Description: ${review.description.trim().slice(0, 1000)}`);
    lines.push("", `### Layout (${cs.files.length} files)`, ...layout(cs.files.map((f) => ({ path: f.path, lines: f.added }))));
  } else if (explore) {
    lines.push(`(Follow-up in the same thread. The codebase is at revision r${rev.seq}.)`);
  } else if (!opts.followUp) {
    lines.push(
      `You are @${agent.id}, an AI agent embedded in a code review tool. A human is reviewing a change set and is talking to you in a review thread. Your final message is posted verbatim as your reply in that thread.`,
      "",
      "## Change under review",
      `- Title: ${review.title}`,
      `- Working directory: ${review.workdir}`,
      `- Base: ${rev.base_commit} (${rev.base_ref ?? review.base_ref})`,
      `- Head: ${headDesc} — review revision r${rev.seq}`,
      `- The full change is \`git diff ${rev.base_commit}\` in the working directory${review.pr_url ? ` (GitHub PR ${review.pr_url})` : ""}.`,
    );
    const pr = prStatus(review);
    const login = reviewPrefs(review).ghLogin;
    if (review.pr_number && (pr?.author || login))
      lines.push(
        `- On GitHub: ${pr?.author ? `the pull request is by @${pr.author}` : ""}${pr?.author && login ? "; " : ""}${login ? `the reviewer is @${login}` : ""}.`,
      );
    if (review.description?.trim()) lines.push("", "### Description", review.description.trim().slice(0, 4000));
    lines.push("", `### Files (${cs.files.length})`);
    for (const f of cs.files.slice(0, 300)) {
      const tag = f.status === "R" ? `${f.oldPath} → ${f.path}` : f.path;
      lines.push(`- ${f.status} ${tag} (+${f.added} −${f.deleted})${f.generated ? " [generated]" : ""}`);
    }
    if (cs.files.length > 300) lines.push(`- … and ${cs.files.length - 300} more`);
    if (opts.brief) lines.push("", opts.brief.text);
  } else {
    lines.push(`(Follow-up in the same review thread. The change is now at review revision r${rev.seq}; base ${rev.base_commit}.)`);
  }

  lines.push("", "## Thread anchor");
  if (!thread.path) lines.push(explore ? "The whole codebase." : "The whole change set.");
  else if (!thread.line_start) lines.push(`The whole file \`${thread.path}\`.`);
  else {
    const where = anchor ?? { path: thread.path, side: thread.side ?? "head", line: thread.line_end!, lineStart: thread.line_start };
    const f = cs.byPath.get(where.path);
    const blob = f ? (where.side === "base" ? f.oldBlob : f.newBlob) : null;
    const text = splitLines(await git.blobText(blob));
    const from = Math.max(1, where.lineStart - 8);
    const to = Math.min(text.length, where.line + 8);
    const ext = where.path.split(".").pop() ?? "";
    lines.push(
      `\`${where.path}\` lines ${where.lineStart}-${where.line} (${where.side === "base" ? "the OLD/base version — these lines were deleted or changed" : "the new version"})${anchor ? "" : " — note: the code has changed since this comment was written; the original excerpt follows"}:`,
      "```" + (LANG_BY_EXT[ext] ?? ""),
    );
    if (anchor && text.length) {
      for (let i = from; i <= to; i++) lines.push(`${i >= where.lineStart && i <= where.line ? ">" : " "}${String(i).padStart(5)} ${text[i - 1]}`);
    } else lines.push(thread.excerpt ?? "");
    lines.push("```");
  }

  if (!opts.followUp && comments.length > 1) {
    lines.push("", "## Thread so far");
    for (const c of comments.slice(0, -1)) lines.push(`**${authorLabel(c.author)}:** ${c.body}`, "");
  }

  lines.push("", explore ? "## The developer's message" : "## Reviewer's message", latest?.body ?? "(none)", "", "## How to respond");
  if (explore) {
    lines.push("- Read-only: investigate as needed (read files, search the code), but do not modify any files or run the project.");
  } else if (mode === "edit" && !stateless) {
    lines.push(
      "- If the reviewer asks a question, answer it; do not change files.",
      "- If the reviewer asks for a change, make it directly in the working tree files. Keep it minimal and focused on the request. Do NOT commit, stage, stash, switch branches or reset. Your edits will be shown to the reviewer as a new revision of the change set.",
      "- After editing, summarise what you changed and why in a few bullet points with `path:line` references.",
      "- The developer's own Claude Code session reaches only through this thread. When the reviewer wants that session to do something (investigate, measure, run tests, decide), end your reply with a hand-off for it: a block quote whose first line starts with `@session`, containing everything it needs without reading this thread. The review tool delivers it and the session answers in this thread. Do not try to message the session any other way.",
    );
  } else if (mode === "exec") {
    lines.push(`- You may run commands. Use the scratch directory ${opts.scratchDir} for any files you create; do not modify the repository.`);
  } else {
    lines.push("- This is a read-only request: investigate as needed, but do not modify any files.");
    lines.push(
      '- You cannot change the code. The developer\'s own Claude Code session owns it. When the reviewer asks for a code change, or approves one you proposed (e.g. "OK, go ahead"), end your reply with a hand-off for that session: a block quote whose first line starts with `@session`, containing everything needed to make the change without reading this thread (the files, the exact edits — a ```diff block when small — and how to verify). The review tool delivers it automatically: never ask the reviewer to copy, paste or post it. When you merely suggest a change the reviewer has not asked for, describe it (a ```diff block when small) but do not write a hand-off.',
    );
  }
  if (review.pr_number)
    lines.push(
      "- You never post on GitHub yourself (no `gh`, no API calls): the reviewer posts, as part of their own review. When the reviewer asks you to write a comment or reply for GitHub (for the pull request, its author, a colleague), end your reply with the exact text to post after a line that is only `<!-- github-draft -->`: everything after that line is the draft, in GitHub Markdown (```mermaid diagrams render there too). Write it as the reviewer's own words, addressed to its reader, with people's GitHub logins as @mentions; never @mention an agent or @session in it. The review tool shows the draft with a button that adds it to the reviewer's pending GitHub review (they can edit it, and it goes out when they submit the review): do not ask them to copy or paste it, and do not say it could not be posted.",
    );
  lines.push(
    "- Format: GitHub-flavoured Markdown. Use ```mermaid fenced blocks for diagrams. Refer to code as `path:line` (repo-relative) so the reviewer can click through.",
    "- Be direct and concrete; the reviewer's time is the bottleneck.",
  );

  if (stateless) {
    // Stateless chat models cannot read the repo: include the relevant diff text (exploring: the code itself, of the
    // file asked about, or the README for the whole codebase; every line of it is "added" against the empty base)
    const ctxLines: string[] = [];
    const readme = cs.files.find((f) => /^readme(\.\w+)?$/i.test(f.path));
    const files = thread.path
      ? cs.files.filter((f) => f.path === thread.path)
      : explore
        ? readme
          ? [readme]
          : []
        : cs.files.filter((f) => !f.generated && !f.binary).slice(0, 40);
    let budget = 120_000;
    for (const f of files) {
      const patch = await git.run(["diff", "--no-color", "-U5", rev.base_tree, rev.head_tree, "--", f.path], { allowFail: true });
      if (patch.length > budget) break;
      budget -= patch.length;
      ctxLines.push(patch);
    }
    const system = lines.join("\n");
    const history: { role: "system" | "user" | "assistant"; content: string }[] = [
      { role: "system", content: system },
      {
        role: "user",
        content:
          (explore ? "Here is the code (as a diff against nothing):" : "Here is the relevant part of the diff:") +
          "\n\n```diff\n" +
          ctxLines.join("\n") +
          "\n```",
      },
    ];
    for (const c of comments.slice(0, -1)) history.push({ role: c.author === agent.id ? "assistant" : "user", content: c.body });
    history.push({ role: "user", content: latest?.body ?? "" });
    return { prompt: system, messages: history };
  }
  return { prompt: lines.join("\n") };
}

/**
 * A codebase's layout for an agent: its directories two levels deep with their file and line counts, the biggest
 * first (at most 40), so it knows where the code is without a list of every file.
 */
function layout(files: { path: string; lines: number }[]): string[] {
  const dirs = new Map<string, { files: number; lines: number }>();
  for (const f of files) {
    const parts = f.path.split("/");
    const key = parts.length === 1 ? "(top level)" : parts.slice(0, Math.min(2, parts.length - 1)).join("/") + "/";
    const d = dirs.get(key) ?? { files: 0, lines: 0 };
    d.files++;
    d.lines += f.lines;
    dirs.set(key, d);
  }
  const rows = [...dirs].sort((a, b) => b[1].lines - a[1].lines);
  const out = rows.slice(0, 40).map(([k, d]) => `- ${k} ${d.files} file${d.files === 1 ? "" : "s"}, ${d.lines} lines`);
  if (rows.length > 40) out.push(`- … and ${rows.length - 40} more directories`);
  return out;
}

export function templateById(id: string, kind: ReviewRow["kind"] = "review") {
  return templatesFor(kind).find((t) => t.id === id);
}
