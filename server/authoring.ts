// The review side of session integration: which Claude Code sessions wrote this change, what they were asked,
// what they said, and the context handed to agents that answer questions about the change.

import path from "node:path";
import { exec, q1 } from "./db.ts";
import { HttpError, changeSetFor, revision, revisions, type ReviewRow, type ThreadRow } from "./reviews.ts";
import { addedLines } from "./diff.ts";
import { AttrDTO, ProvRange, fileProvenance, invalidateReviewSessions, makeProvCtx, reviewSessions, turnAttr, turnLabel } from "./provenance.ts";
import { SESSION_ID_RE, SessionIndex, Turn, branchTurns, finalText, liveness, sessionTitle, turnKey } from "./sessions.ts";

export interface ReviewPrefs {
  /** how agents get the authoring session's context: auto = fork the session when its current work is this branch */
  author?: "auto" | "fork" | "digest" | "off";
  /** agent edits up to this job id have been applied in the main session's checkout */
  appliedThrough?: number;
  /** the reviewer's own GitHub login (their comments there are not feedback for their session) */
  ghLogin?: string;
  /** threads whose GitHub comments need no reply there (the reviewer said so) */
  ghNoReply?: number[];
  /** the reviewer's comments go into their GitHub review (unset: yes on a colleague's PR; see githubReviewMode) */
  ghReviewMode?: boolean;
  /** the GitHub review's summary and verdict, as far as written */
  ghReviewDraft?: { body: string; event: "COMMENT" | "APPROVE" | "REQUEST_CHANGES" } | null;
}

export function reviewPrefs(review: ReviewRow): ReviewPrefs {
  try {
    return JSON.parse(review.prefs || "{}");
  } catch {
    return {};
  }
}

export function setReviewPrefs(review: ReviewRow, patch: ReviewPrefs) {
  const next = { ...reviewPrefs(review), ...patch };
  exec("update reviews set prefs = ? where id = ?", JSON.stringify(next), review.id);
  return next;
}

export function setSessionState(review: ReviewRow, sid: string, state: "pinned" | "hidden" | null) {
  if (!SESSION_ID_RE.test(sid)) throw new HttpError(400, "bad session id");
  if (state)
    exec(
      "insert into review_sessions (review_id, session_id, state) values (?, ?, ?) on conflict (review_id, session_id) do update set state = excluded.state",
      review.id,
      sid,
      state,
    );
  else exec("delete from review_sessions where review_id = ? and session_id = ?", review.id, sid);
  invalidateReviewSessions(review.id);
}

// ---------------------------------------------------------------------------------------------------------
// DTOs

export interface TurnDTO {
  key: string;
  sid: string;
  idx: number;
  session: string;
  start: number;
  end: number | null;
  prompt: string;
  /** one line: the request, or Claude's summary when the request is terse */
  label: string;
  final: string;
  files: string[];
  tools: Record<string, number>;
  bash: number;
  interrupted: boolean;
  onBranch: boolean;
  branch: string | null;
  model: string | null;
}

function shorten(s: string, n: number) {
  return s.length > n ? s.slice(0, n - 1) + "…" : s;
}

/** repo-relative files the turn edited (edits outside the checkout, e.g. memory notes, are left out) */
function turnFiles(t: Turn, top: string | null): string[] {
  const out = new Set<string>();
  const root = top?.replace(/\/$/, "") + "/";
  for (const e of t.edits) if (top && e.file.startsWith(root)) out.add(e.file.slice(root.length));
  return [...out];
}

function turnDTO(s: SessionIndex, t: Turn, top: string | null, branch: string | null, full = false): TurnDTO {
  return {
    key: turnKey(s.sid, t.idx),
    sid: s.sid,
    idx: t.idx,
    session: sessionTitle(s),
    start: t.start,
    end: t.end,
    prompt: full ? t.prompt : shorten(t.prompt, 700),
    label: turnLabel(t),
    final: full ? finalText(t) : shorten(finalText(t), 1500),
    files: turnFiles(t, top),
    tools: t.tools,
    bash: t.tools.Bash ?? 0,
    interrupted: t.interrupted,
    onBranch: !branch || t.branches.includes(branch),
    branch: t.branch,
    model: t.model,
  };
}

export async function sessionsDTO(review: ReviewRow) {
  const rs = await reviewSessions(review);
  const sessions = rs.linked.map((l) => {
    const s = l.index;
    const bt = branchTurns(s, rs.branch);
    const lv = liveness(s);
    const last = s.turns[s.turns.length - 1];
    return {
      sid: s.sid,
      title: sessionTitle(s),
      state: l.state,
      cwd: s.launchCwd,
      checkout: l.repo?.top ?? null,
      sameCheckout: !!l.repo && l.repo.top === review.workdir.replace(/\/$/, ""),
      firstTs: s.firstTs,
      lastTs: s.lastTs,
      turns: s.turns.length,
      branchTurns: bt.length,
      live: lv.live,
      busy: lv.busy,
      /** the session's latest turn is on this branch: its current context is about this change */
      current: !!last && (!rs.branch || last.branches.includes(rs.branch)),
      version: s.version,
    };
  });
  const turns: TurnDTO[] = [];
  for (const l of rs.linked) for (const t of branchTurns(l.index, rs.branch)) turns.push(turnDTO(l.index, t, l.repo?.top ?? null, rs.branch));
  turns.sort((a, b) => a.start - b.start);
  return {
    branch: rs.branch,
    prefs: reviewPrefs(review),
    sessions,
    turns,
    candidates: rs.candidates
      .filter((c) => c.state === "none" || c.state === "hidden")
      .slice(0, 30)
      .map((c) => ({ sid: c.sid, cwd: c.launchCwd, mtimeMs: c.mtimeMs, size: c.size, state: c.state })),
  };
}

export async function turnDetail(review: ReviewRow, sid: string, idx: number) {
  if (!SESSION_ID_RE.test(sid)) throw new HttpError(400, "bad session id");
  const rs = await reviewSessions(review);
  const l = rs.linked.find((x) => x.index.sid === sid);
  const t = l?.index.turns.find((x) => x.idx === idx);
  if (!l || !t) throw new HttpError(404, "turn not found in the sessions linked to this review");
  return {
    ...turnDTO(l.index, t, l.repo?.top ?? null, rs.branch, true),
    texts: t.texts,
    bashCommands: t.bash,
    edits: t.edits.map((e) => ({ file: e.file, tool: e.tool, ts: e.ts, lines: e.added.length })),
  };
}

export async function provenanceFor(review: ReviewRow, seq: number | null, paths: string[]) {
  const rev = revision(review.id, seq);
  const cs = await changeSetFor(review, rev);
  const pc = await makeProvCtx(review, rev, revisions(review.id));
  const files: Record<string, { ranges: ProvRange[] }> = {};
  const attrs: Record<string, AttrDTO> = {};
  for (const p of paths.slice(0, 200)) {
    const f = cs.byPath.get(p);
    if (!f || f.binary || f.large) continue;
    const r = await fileProvenance(pc, f, [...addedLines(f.hunks)]);
    files[p] = { ranges: r.ranges };
    Object.assign(attrs, r.attrs);
  }
  return { rev: rev.seq, files, attrs };
}

// ---------------------------------------------------------------------------------------------------------
// Context for agents answering in a thread

export interface AuthorBrief {
  text: string;
  /** fork this session (claude --resume <sid> --fork-session) instead of starting a fresh agent */
  fork: { sid: string; title: string; cwd: string | null } | null;
  transcriptDirs: string[];
  label: string;
}

export async function authorBrief(review: ReviewRow, thread: ThreadRow, seq: number): Promise<AuthorBrief | null> {
  const prefs = reviewPrefs(review);
  if (prefs.author === "off") return null;
  const rs = await reviewSessions(review);
  if (!rs.linked.length) return null;

  // Which turns wrote the code this thread is about?
  const anchorKeys = new Set<string>();
  if (thread.path && thread.side !== "base") {
    try {
      const rev = revision(review.id, seq);
      const cs = await changeSetFor(review, rev);
      const f = cs.byPath.get(thread.path);
      if (f) {
        const pc = await makeProvCtx(review, rev, revisions(review.id));
        const added = [...addedLines(f.hunks)];
        const want = thread.line_start ? added.filter((l) => l >= thread.line_start! - 3 && l <= (thread.line_end ?? thread.line_start!) + 3) : added;
        const r = await fileProvenance(pc, f, want);
        for (const [, , key] of r.ranges) if (r.attrs[key]?.kind === "turn") anchorKeys.add(key);
      }
    } catch {
      /* best effort */
    }
  }

  const all: { s: SessionIndex; t: Turn; top: string | null }[] = [];
  for (const l of rs.linked) for (const t of branchTurns(l.index, rs.branch)) all.push({ s: l.index, t, top: l.repo?.top ?? null });
  all.sort((a, b) => a.t.start - b.t.start);
  const anchors = all.filter((x) => anchorKeys.has(turnKey(x.s.sid, x.t.idx)));
  // anchor turns may be on another branch of the same session (stacked branches): include them too
  for (const l of rs.linked)
    for (const t of l.index.turns)
      if (anchorKeys.has(turnKey(l.index.sid, t.idx)) && !anchors.some((a) => a.s === l.index && a.t === t))
        anchors.push({ s: l.index, t, top: l.repo?.top ?? null });

  const lines: string[] = [];
  const main = anchors[anchors.length - 1]?.s ?? [...rs.linked].sort((a, b) => (b.index.lastTs ?? 0) - (a.index.lastTs ?? 0))[0].index;
  const titles = [...new Set(rs.linked.map((l) => `«${sessionTitle(l.index)}» (started in ${l.index.launchCwd ?? "?"})`))];
  lines.push(
    "## The authoring session",
    `This change was written with Claude Code, in ${titles.length > 1 ? "the sessions" : "the session"} ${titles.join(", ")}${rs.branch ? ` on branch \`${rs.branch}\`` : ""}. Use this to answer *why* questions from what was actually requested and decided — say so when the record does not cover something, rather than guessing.`,
  );
  if (all.length) {
    lines.push("", `### What the developer asked for on this branch (oldest first${all.length > 40 ? `, last 40 of ${all.length}` : ""})`);
    for (const x of all.slice(-40))
      lines.push(`- T${x.t.idx} (${new Date(x.t.start).toISOString().slice(0, 16).replace("T", " ")}): ${shorten(x.t.prompt.replace(/\s+/g, " "), 300)}`);
  }
  if (anchors.length) {
    lines.push("", "### The turn(s) that wrote the code in this thread");
    for (const x of anchors.slice(-3)) {
      lines.push(
        "",
        `**T${x.t.idx} — the developer's request:**`,
        shorten(x.t.prompt, 2500),
        "",
        "**What the agent reported when it finished:**",
        shorten(finalText(x.t) || "(no text)", 3500),
      );
    }
  }
  const dirs = [...new Set(rs.linked.map((l) => path.dirname(l.index.file)))];
  lines.push(
    "",
    `Full transcripts (JSON lines, very large — search them with Grep for specific terms, never read them whole): ${rs.linked.map((l) => l.index.file).join(", ")}`,
  );
  let text = lines.join("\n");
  if (text.length > 16000) text = text.slice(0, 16000) + "\n…";

  // Fork only when the session's *current* context is about this change (its latest turn is on the branch).
  const last = main.turns[main.turns.length - 1];
  const current = !!last && (!rs.branch || last.branches.includes(rs.branch));
  const fork =
    prefs.author === "digest"
      ? null
      : prefs.author === "fork" || current
        ? { sid: main.sid, title: sessionTitle(main), cwd: rs.linked.find((l) => l.index === main)?.repo?.top ?? main.launchCwd }
        : null;
  const label = fork ? `forked session «${fork.title}»` : `context from session «${sessionTitle(main)}»`;
  return { text, fork, transcriptDirs: dirs, label };
}

/** Directories of the linked sessions' transcripts (read access for read-only agents), unless session context is off. */
export async function linkedTranscriptDirs(review: ReviewRow): Promise<string[]> {
  if (reviewPrefs(review).author === "off") return [];
  const rs = await reviewSessions(review);
  return [...new Set(rs.linked.map((l) => path.dirname(l.index.file)))];
}

export function isSpawned(sid: string): boolean {
  return !!q1("select 1 from spawned_sessions where session_id = ?", sid);
}

export { turnAttr };
