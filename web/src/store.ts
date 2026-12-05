// Global client state + actions. Immutable updates so components can subscribe to slices cheaply.

import { useSyncExternalStore } from "react";
import { api, fetchBlob } from "./api";
import type { SymbolResult } from "../../server/symbols";
import type { Agent, Attr, FileDetail, FileEntry, Job, ProvRange, Review, Revision, SessionsInfo, Template, Thread } from "./types";
import type { PrStatus } from "../../server/reviews";
import { githubReviewMode } from "../../server/handoff";

/** Go to definition / find usages in the palette: a choice of names (from the cursor line), then what was found. */
interface SymbolPalette {
  want: "def" | "uses";
  names?: string[];
  name?: string;
  result?: SymbolResult;
}

export interface ComposerTarget {
  path: string | null;
  side: "head" | "base" | null;
  lineStart: number | null;
  lineEnd: number | null;
  /** prefilled text */
  initial?: string;
}

export interface Toast {
  id: number;
  text: string;
  kind: "info" | "error" | "ok";
}

export interface State {
  reviewId: number | null;
  review: Review | null;
  revisions: Revision[];
  agents: Agent[];
  templates: Template[];
  rev: number;
  compare: number | null;
  ws: boolean;
  hideReviewed: boolean;
  fullContext: Set<string>;
  expandedGaps: Set<string>;
  collapsed: Set<string>;
  expandedForced: Set<string>;
  files: FileEntry[];
  filesLoading: boolean;
  progress: { total: number; reviewed: number; fresh: number };
  moveBlocks: number;
  dropped: { path: string }[];
  details: Map<string, FileDetail>;
  /** files of the revision outside the change set the reviewer opened (shown after it, read-only), in that order */
  opened: string[];
  blobs: Map<string, string[]>;
  threads: Thread[];
  jobs: Map<number, Job>;
  cursor: string | null;
  anchor: string | null;
  composer: ComposerTarget | null;
  newRevision: number | null;
  sidebar: boolean;
  sidebarWidth: number;
  panelWidth: number;
  panel: "overview" | "threads" | "activity" | "session" | null;
  palette: { open: boolean; mode: "all" | "files" | "explain" | "compare" | "agent" | "search" | "symbol"; query: string; symbol?: SymbolPalette };
  help: boolean;
  /** the "Finish your review" dialog (the reviewer's review on GitHub) is open */
  ghReview: boolean;
  toasts: Toast[];
  defaultAgent: string;
  scrollTo: { key: string; nonce: number; align?: "center" | "start" } | null;
  /** a thread to bring into view and highlight (Next steps' "Go to"), wherever it is shown */
  focusThread: { id: number; nonce: number; where: "diff" | "threads" } | null;
  wrap: boolean;
  /** Markdown files shown rendered (with their changes marked) instead of as source */
  mdRendered: boolean;
  error: string | null;
  /** Claude Code sessions that wrote this change, and their turns on the branch */
  sessions: SessionsInfo | null;
  /** provenance per file at the current revision: which turn / job / revision / commit introduced each line */
  prov: Map<string, ProvRange[]>;
  provAttrs: Record<string, Attr>;
  showProv: boolean;
  /** the attribution chips at the right of the diff lines: full labels, short ("T26") or hidden (the stripe stays) */
  provChips: "full" | "short" | "off";
  /** the turn shown (scrolled to, expanded) in the Session tab */
  turnSelected: string | null;
  /** highlight mode: only this attribution's lines stay bright in the diff (explicit, cleared with Esc) */
  turnFocus: string | null;
}

const initial: State = {
  reviewId: null,
  review: null,
  revisions: [],
  agents: [],
  templates: [],
  rev: 0,
  compare: null,
  ws: loadPref("ws", false),
  hideReviewed: false,
  fullContext: new Set(),
  expandedGaps: new Set(),
  collapsed: new Set(),
  expandedForced: new Set(),
  files: [],
  filesLoading: false,
  progress: { total: 0, reviewed: 0, fresh: 0 },
  moveBlocks: 0,
  dropped: [],
  details: new Map(),
  opened: [],
  blobs: new Map(),
  threads: [],
  jobs: new Map(),
  cursor: null,
  anchor: null,
  composer: null,
  newRevision: null,
  sidebar: loadPref("sidebar", true),
  sidebarWidth: loadPref("sidebarWidth", 290),
  panelWidth: loadPref("panelWidth", 400),
  panel: loadPref<State["panel"]>("panel", "overview"),
  palette: { open: false, mode: "all", query: "" },
  help: false,
  ghReview: false,
  toasts: [],
  defaultAgent: loadPref("agent", "claude"),
  scrollTo: null,
  focusThread: null,
  wrap: loadPref("wrap", true),
  mdRendered: loadPref("mdRendered", false),
  error: null,
  sessions: null,
  prov: new Map(),
  provAttrs: {},
  showProv: loadPref("showProv", true),
  provChips: loadPref<"full" | "short" | "off">("provChips", "full"),
  turnSelected: null,
  turnFocus: null,
};

export function loadPref<T>(k: string, d: T): T {
  try {
    const v = localStorage.getItem("review." + k);
    return v === null ? d : (JSON.parse(v) as T);
  } catch {
    return d;
  }
}
export function savePref(k: string, v: unknown) {
  try {
    localStorage.setItem("review." + k, JSON.stringify(v));
  } catch {
    /* private mode */
  }
}

let state: State = initial;
const listeners = new Set<() => void>();

export function getState() {
  return state;
}
export function setState(p: Partial<State> | ((s: State) => Partial<State>)) {
  const patch = typeof p === "function" ? p(state) : p;
  state = { ...state, ...patch };
  for (const l of listeners) l();
}
function subscribe(l: () => void) {
  listeners.add(l);
  return () => listeners.delete(l);
}
export function useStore<T>(sel: (s: State) => T): T {
  return useSyncExternalStore(subscribe, () => sel(state));
}

let toastId = 0;
export function toast(text: string, kind: Toast["kind"] = "info") {
  const id = ++toastId;
  setState((s) => ({ toasts: [...s.toasts, { id, text, kind }] }));
  setTimeout(() => setState((s) => ({ toasts: s.toasts.filter((t) => t.id !== id) })), kind === "error" ? 7000 : 3500);
}

// ---------------------------------------------------------------------------------------------------------
// Loading

let loadToken = 0;
let events: EventSource | null = null;

export async function openReview(id: number) {
  const token = ++loadToken;
  events?.close();
  setState({
    ...initial,
    ws: state.ws,
    sidebar: state.sidebar,
    sidebarWidth: state.sidebarWidth,
    panelWidth: state.panelWidth,
    panel: state.panel,
    wrap: state.wrap,
    mdRendered: state.mdRendered,
    defaultAgent: state.defaultAgent,
    showProv: state.showProv,
    provChips: state.provChips,
    reviewId: id,
  });
  provQueue.length = 0;
  try {
    const [{ review, revisions }, agents] = await Promise.all([api.review(id), api.agents()]);
    // what the agents are asked: about a change, or about a codebase being explored
    const templates = await api.templates(review.kind);
    if (token !== loadToken) return;
    const rev = revisions[revisions.length - 1]?.seq ?? 1;
    const def = agents.find((a) => a.id === state.defaultAgent && a.available) ?? agents.find((a) => a.available) ?? agents[0];
    setState({ review, revisions, agents, templates, rev, defaultAgent: def?.id ?? "claude" });
    document.title = `${review.title} · preview`;
    void loadSessions();
    await Promise.all([loadFiles(), loadThreads(), loadJobs()]);
    connectEvents(id);
  } catch (e) {
    setState({ error: (e as Error).message });
  }
}

async function loadFiles(opts: { keepDetails?: boolean } = {}) {
  const s = state;
  if (!s.reviewId) return;
  const token = loadToken;
  setState({ filesLoading: true });
  const res = await api.files(s.reviewId, { rev: s.rev, ws: s.ws, compare: s.compare });
  if (token !== loadToken) return;
  setState({
    files: res.files,
    progress: res.progress,
    moveBlocks: res.moveBlocks,
    dropped: res.dropped,
    filesLoading: false,
    ...(opts.keepDetails ? {} : { details: new Map() }),
  });
  detailQueue.length = 0;
  inflight.clear();
  startPrefetch();
}

export async function loadThreads() {
  const s = state;
  if (!s.reviewId) return;
  const threads = await api.threads(s.reviewId, s.rev);
  setState({ threads });
}

async function loadJobs() {
  const s = state;
  if (!s.reviewId) return;
  const jobs = await api.jobs(s.reviewId);
  setState({ jobs: new Map(jobs.map((j) => [j.id, j])) });
}

function connectEvents(id: number) {
  events?.close();
  const es = new EventSource(`/api/reviews/${id}/events`);
  events = es;
  es.onmessage = (m) => {
    const e = JSON.parse(m.data);
    if (e.reviewId !== state.reviewId) return;
    switch (e.type) {
      case "revision":
        void api.review(id).then(({ review, revisions }) => {
          setState({ review, revisions });
          if (e.seq > state.rev) setState({ newRevision: e.seq });
        });
        break;
      case "job": {
        const jobs = new Map(state.jobs);
        const prev = jobs.get(e.job.id);
        jobs.set(e.job.id, { ...e.job, activity: e.job.activity?.length ? e.job.activity : (prev?.activity ?? []) });
        setState({ jobs });
        if (e.job.status === "done" || e.job.status === "error") void loadThreads();
        break;
      }
      case "job-activity": {
        const j = state.jobs.get(e.jobId);
        if (!j) break;
        const jobs = new Map(state.jobs);
        jobs.set(e.jobId, { ...j, activity: [...j.activity, e.line].slice(-200) });
        setState({ jobs });
        break;
      }
      case "thread":
        void loadThreads();
        break;
      case "marks":
        // Another tab (or the MCP bridge) changed marks.
        if (Date.now() - lastLocalMark > 1500) void refreshProgress(e.paths);
        break;
      case "sessions":
        // a linked session started/finished a turn, or links changed: refresh the timeline and provenance
        scheduleSessionsReload(!!e.turn?.ended);
        break;
      case "review":
        // e.g. where the pull request stands after a sync
        void api.review(id).then(({ review }) => state.reviewId === id && setState({ review }));
        break;
    }
  };
}

export async function gotoRevision(seq: number, compare: number | null = state.compare) {
  provQueue.length = 0;
  setState({
    rev: seq,
    compare: compare !== null && compare >= seq ? null : compare,
    newRevision: null,
    details: new Map(),
    prov: new Map(),
    cursor: null,
    anchor: null,
  });
  await Promise.all([loadFiles(), loadThreads()]);
}

export async function setCompare(c: number | null) {
  setState({ compare: c, details: new Map() });
  await loadFiles();
}

export async function setWs(ws: boolean) {
  savePref("ws", ws);
  setState({ ws, details: new Map() });
  await loadFiles();
}

export async function refreshNow(github = false) {
  const s = state;
  if (!s.reviewId) return;
  const what = github ? "Sync from GitHub" : "Snapshot";
  try {
    const r = await api.refresh(s.reviewId, github);
    const parts = [r.created ? `new revision r${r.seq}` : github ? "no new commits" : "no changes"];
    const c = r.comments;
    if (c?.added) parts.push(`${c.added} comment${c.added === 1 ? "" : "s"} imported`);
    if (c?.updated) parts.push(`${c.updated} updated`);
    if (github && c && !c.added && !c.updated && !c.error) parts.push("no new comments");
    toast(`${what}: ${parts.join(", ")}`, r.created || c?.added ? "ok" : "info");
    if (c?.error) toast(`GitHub comments could not be fetched: ${c.error}`, "error");
  } catch (e) {
    // a rejected fetch (network, proxy, the page lost its connection) says little; the server may have finished
    const msg = (e as Error).message;
    toast(`${what} failed: ${e instanceof TypeError ? `the request did not complete (${msg}); reloading` : msg}`, "error");
    if (e instanceof TypeError) void reloadAfterFailure();
  }
}

async function reloadAfterFailure() {
  const id = state.reviewId;
  if (!id) return;
  try {
    const { review, revisions } = await api.review(id);
    if (state.reviewId !== id) return;
    const latest = revisions[revisions.length - 1]?.seq ?? state.rev;
    setState({ review, revisions, newRevision: latest > state.rev ? latest : state.newRevision });
    await loadThreads();
  } catch {
    /* still unreachable: the next action will say so */
  }
}

// ---------------------------------------------------------------------------------------------------------
// File details: lazy, batched, prioritised

const detailQueue: string[] = [];
const inflight = new Set<string>();
let pumping = false;

export function ensureDetails(paths: string[], front = true) {
  const s = state;
  const missing = paths.filter((p) => !s.details.has(p) && !inflight.has(p));
  if (!missing.length) return;
  for (const p of missing) {
    const i = detailQueue.indexOf(p);
    if (i >= 0) detailQueue.splice(i, 1);
  }
  if (front) detailQueue.unshift(...missing);
  else detailQueue.push(...missing);
  void pump();
}

async function pump() {
  if (pumping) return;
  pumping = true;
  try {
    while (detailQueue.length) {
      const batch = detailQueue.splice(0, 25).filter((p) => !state.details.has(p) && !inflight.has(p));
      if (!batch.length) continue;
      for (const p of batch) inflight.add(p);
      const s = state;
      const token = loadToken;
      const key = `${s.rev}|${s.ws}|${s.compare}`;
      try {
        // a file outside the change set (opened to read) comes from the revision's tree, not from the change set
        const inChange = new Set(s.files.map((f) => f.path));
        const [changed, other] = [batch.filter((p) => inChange.has(p)), batch.filter((p) => !inChange.has(p))];
        const ds = (
          await Promise.all([
            changed.length ? api.details(s.reviewId!, { rev: s.rev, ws: s.ws, compare: s.compare, paths: changed }) : [],
            other.length ? api.open(s.reviewId!, { rev: s.rev, paths: other }) : [],
          ])
        ).flat();
        // Fetch file contents (immutable, cached by blob sha) before publishing so rows render in one go.
        // (not binary ones: they have no text, and images are shown from their own URLs)
        await Promise.all(ds.flatMap((d) => (d.binary ? [] : [d.oldBlob, d.newBlob]).filter(Boolean).map((sha) => loadBlob(sha!))));
        if (token !== loadToken || key !== `${state.rev}|${state.ws}|${state.compare}`) continue;
        const details = new Map(state.details);
        for (const d of ds) details.set(d.path, d);
        setState({ details });
      } finally {
        for (const p of batch) inflight.delete(p);
      }
    }
  } finally {
    pumping = false;
  }
}

async function loadBlob(sha: string) {
  if (state.blobs.has(sha)) return;
  const lines = await fetchBlob(state.reviewId!, sha);
  pendingBlobs.set(sha, lines);
  flushBlobs();
}
const pendingBlobs = new Map<string, string[]>();
function flushBlobs() {
  if (!pendingBlobs.size) return;
  const blobs = new Map(state.blobs);
  for (const [k, v] of pendingBlobs) blobs.set(k, v);
  pendingBlobs.clear();
  state = { ...state, blobs }; // no notify: details publish follows immediately
}

let prefetchTimer: number | null = null;
function startPrefetch() {
  if (prefetchTimer) clearTimeout(prefetchTimer);
  // After the first screen is up, quietly load the rest so navigation across files is instant.
  const step = () => {
    const s = state;
    const next = s.files.filter((f) => !f.binary && !s.details.has(f.path) && !inflight.has(f.path) && !detailQueue.includes(f.path)).slice(0, 40);
    if (!next.length) return;
    ensureDetails(
      next.map((f) => f.path),
      false,
    );
    prefetchTimer = window.setTimeout(step, 250);
  };
  prefetchTimer = window.setTimeout(step, 600);
}

async function refreshDetails(paths: string[]) {
  const s = state;
  if (!paths.length || !s.reviewId) return;
  const ds = await api.details(s.reviewId, { rev: s.rev, ws: s.ws, compare: s.compare, paths });
  await Promise.all(ds.flatMap((d) => (d.binary ? [] : [d.oldBlob, d.newBlob]).filter(Boolean).map((sha) => loadBlob(sha!))));
  const details = new Map(state.details);
  for (const d of ds) details.set(d.path, d);
  setState({ details });
}

async function refreshProgress(paths: string[]) {
  await Promise.all([loadFiles({ keepDetails: true }), refreshDetails(paths.filter((p) => state.details.has(p)))]);
}

// ---------------------------------------------------------------------------------------------------------
// Marks

let lastLocalMark = 0;

export interface MarkTarget {
  path: string;
  head: number[];
  base: number[];
}

function ranges(lines: number[]): [number, number][] {
  const sorted = [...new Set(lines)].sort((a, b) => a - b);
  const out: [number, number][] = [];
  for (const l of sorted) {
    const last = out[out.length - 1];
    if (last && last[1] === l - 1) last[1] = l;
    else out.push([l, l]);
  }
  return out;
}

/** Toggle reviewed on a set of lines (marks if any are unreviewed, else unmarks). Returns the new value. */
export async function toggleReviewed(targets: MarkTarget[], force?: boolean): Promise<boolean> {
  const s = state;
  if (!s.reviewId || s.compare !== null) {
    if (s.compare !== null) toast("Switch back to the base diff to mark lines as reviewed (compare views are read-only)", "info");
    return false;
  }
  let allReviewed = true;
  for (const t of targets) {
    const d = s.details.get(t.path);
    if (!d) continue;
    for (const l of t.head) if (d.add[l]?.s !== "r") allReviewed = false;
    for (const l of t.base) if (d.del[l]?.s !== "r") allReviewed = false;
  }
  const value = force ?? !allReviewed;
  // optimistic
  const details = new Map(s.details);
  for (const t of targets) {
    const d = details.get(t.path);
    if (!d) continue;
    const add = { ...d.add };
    const del = { ...d.del };
    for (const l of t.head) if (add[l]) add[l] = { ...add[l], s: value ? "r" : "u" };
    for (const l of t.base) if (del[l]) del[l] = { ...del[l], s: value ? "r" : "u" };
    details.set(t.path, { ...d, add, del });
  }
  setState({ details });
  lastLocalMark = Date.now();
  const marks = targets.flatMap((t) => [
    ...(t.head.length ? [{ path: t.path, side: "head" as const, ranges: ranges(t.head), value }] : []),
    ...(t.base.length ? [{ path: t.path, side: "base" as const, ranges: ranges(t.base), value }] : []),
  ]);
  try {
    const res = await api.marks(s.reviewId, { rev: s.rev, ws: s.ws, marks });
    applyProgress(res.progress);
    void refreshDetails(targets.map((t) => t.path));
  } catch (e) {
    toast((e as Error).message, "error");
  }
  return value;
}

export async function markFile(path: string, value?: boolean) {
  const s = state;
  if (!s.reviewId) return;
  if (s.compare !== null) {
    toast("Switch back to the base diff to mark files as reviewed (compare views are read-only)", "info");
    return;
  }
  const f = s.files.find((x) => x.path === path);
  if (!f && s.files.length) {
    // a file opened to read, outside the change set
    toast("This file is not part of the change: there is nothing in it to review.", "info");
    return;
  }
  const v = value ?? !(f && f.total > 0 && f.reviewed === f.total);
  lastLocalMark = Date.now();
  const d = s.details.get(path);
  if (d) {
    const details = new Map(s.details);
    const add = Object.fromEntries(Object.entries(d.add).map(([k, m]) => [k, { ...m, s: v ? ("r" as const) : ("u" as const) }]));
    const del = Object.fromEntries(Object.entries(d.del).map(([k, m]) => [k, { ...m, s: v ? ("r" as const) : ("u" as const) }]));
    details.set(path, { ...d, add, del });
    setState({ details });
  }
  const res = await api.marks(s.reviewId, {
    rev: s.rev,
    ws: s.ws,
    marks: [
      { path, side: "head", all: true, value: v },
      { path, side: "base", all: true, value: v },
    ],
  });
  applyProgress(res.progress);
  void refreshDetails([path]);
  if (v) setState((st) => ({ collapsed: new Set(st.collapsed).add(path) }));
  return v;
}

export async function markSeen(targets: MarkTarget[]) {
  const s = state;
  if (!s.reviewId || s.compare !== null || !targets.length) return;
  const details = new Map(s.details);
  for (const t of targets) {
    const d = details.get(t.path);
    if (!d) continue;
    const add = { ...d.add };
    const del = { ...d.del };
    for (const l of t.head) if (add[l]) add[l] = { ...add[l], seen: 1 };
    for (const l of t.base) if (del[l]) del[l] = { ...del[l], seen: 1 };
    details.set(t.path, { ...d, add, del });
  }
  setState({ details });
  lastLocalMark = Date.now();
  const marks = targets.flatMap((t) => [
    ...(t.head.length ? [{ path: t.path, side: "head" as const, ranges: ranges(t.head), kind: "seen" as const, value: true }] : []),
    ...(t.base.length ? [{ path: t.path, side: "base" as const, ranges: ranges(t.base), kind: "seen" as const, value: true }] : []),
  ]);
  try {
    const res = await api.marks(s.reviewId, { rev: s.rev, ws: s.ws, marks });
    applyProgress(res.progress);
  } catch {
    /* non-critical */
  }
}

function applyProgress(p: Record<string, { total: number; reviewed: number; fresh: number; seen: number }>) {
  const files = state.files.map((f) => (p[f.path] ? { ...f, ...p[f.path] } : f));
  let total = 0;
  let reviewed = 0;
  let fresh = 0;
  for (const f of files) {
    if (f.generated) continue;
    total += f.total;
    reviewed += f.reviewed;
    fresh += f.fresh;
  }
  setState({ files, progress: { total, reviewed, fresh } });
}

// ---------------------------------------------------------------------------------------------------------
// Threads, agents, explanations

export async function submitComment(target: ComposerTarget, body: string, mode?: string, githubReview = false) {
  const s = state;
  if (!s.reviewId || !body.trim()) return;
  try {
    await api.createThread(s.reviewId, {
      rev: s.rev,
      path: target.path,
      side: target.side,
      lineStart: target.lineStart,
      lineEnd: target.lineEnd,
      body,
      mode,
      github_review: githubReview || undefined,
    });
    setState({ composer: null });
    await Promise.all([loadThreads(), loadJobs()]);
  } catch (e) {
    toast((e as Error).message, "error");
  }
}

/** The session that review decisions go to: the one working on this branch now, else the first linked one. */
export function targetSession(info: SessionsInfo | null) {
  const linked = info?.sessions ?? [];
  return linked.find((x) => x.current) ?? linked[0] ?? null;
}

/** Comments up to this id have reached the target session (delivery is tracked per session). */
export function deliveredToTarget(info: SessionsInfo | null): number {
  const t = targetSession(info);
  return t ? (info?.deliveredBy?.[t.sid] ?? 0) : 0;
}

export async function reply(
  threadId: number,
  body: string,
  mode?: string,
  github = false,
  opts: { verbatim?: boolean; replacesDraft?: string; github_review?: boolean } = {},
) {
  try {
    await api.reply(threadId, body, mode, github, opts);
    if (github) toast("Posted on GitHub", "ok");
    await Promise.all([loadThreads(), loadJobs()]);
  } catch (e) {
    toast((e as Error).message, "error");
  }
}

/** Post the session's draft for GitHub exactly as shown (`text`: what the reviewer saw; refused if it changed since). */
export async function postDraft(threadId: number, text: string) {
  try {
    await api.postDraft(threadId, text);
    toast("Posted on GitHub", "ok");
  } catch (e) {
    toast((e as Error).message, "error");
  }
  await loadThreads();
}

export async function discardDraft(threadId: number) {
  try {
    await api.discardDraft(threadId);
  } catch (e) {
    toast((e as Error).message, "error");
  }
  await loadThreads();
}

/** Save your edit of the pull request's title and description (before the PR exists). */
export async function setPrDescription(b: { title?: string; body?: string }): Promise<boolean> {
  const id = state.reviewId;
  if (id == null) return false;
  if (b.title === undefined && b.body === undefined) return true;
  try {
    const { review } = await api.setPrDescription(id, b);
    if (state.reviewId === id) setState({ review });
    return true;
  } catch (e) {
    toast((e as Error).message, "error");
    return false;
  }
}

/** Where the review's pull request stands on GitHub (from the last sync), or null. */
export function prStatusOf(review: Review | null): PrStatus | null {
  try {
    return review?.pr_status ? (JSON.parse(review.pr_status) as PrStatus) : null;
  } catch {
    return null;
  }
}

/** Whether the reviewer's new comments go into their GitHub review (see githubReviewMode). */
function reviewModeOf(s: Pick<State, "review" | "sessions">): boolean {
  const pr = prStatusOf(s.review);
  return githubReviewMode({
    hasPr: !!s.review?.gh_slug && !!s.review?.pr_number,
    prAuthor: pr?.author,
    ghLogin: s.sessions?.prefs.ghLogin,
    prState: pr?.state,
    pref: s.sessions?.prefs.ghReviewMode,
  });
}
export const useReviewMode = () => useStore((s) => reviewModeOf(s));

/** Put a comment of the reviewer's into their GitHub review, or take it out (it stays here). */
export async function setCommentPending(commentId: number, on: boolean) {
  try {
    await api.setCommentPending(commentId, on);
  } catch (e) {
    toast((e as Error).message, "error");
  }
  await loadThreads();
}

/** Change a comment that is still pending in the reviewer's GitHub review. */
export async function editComment(commentId: number, body: string): Promise<boolean> {
  try {
    await api.editComment(commentId, body);
    await loadThreads();
    return true;
  } catch (e) {
    toast((e as Error).message, "error");
    return false;
  }
}

/** An agent's draft as (the end of) the summary of the reviewer's GitHub review; opens the review to check it. */
export async function draftAsReviewSummary(text: string) {
  if (!state.reviewId) return;
  try {
    const cur = state.sessions?.prefs.ghReviewDraft;
    const body = cur?.body?.trim() ? `${cur.body.trim()}\n\n${text}` : text;
    await api.setPrefs(state.reviewId, { ghReviewDraft: { body, event: cur?.event ?? "COMMENT" } });
    setState({ sessions: await api.sessions(state.reviewId), ghReview: true });
  } catch (e) {
    toast((e as Error).message, "error");
  }
}

/** The reviewer's choice for this review: comments go into their GitHub review (true), not (false), or by default (null). */
export async function setGithubReviewMode(on: boolean | null) {
  if (!state.reviewId) return;
  try {
    await api.setPrefs(state.reviewId, { ghReviewMode: on });
    setState({ sessions: await api.sessions(state.reviewId) });
  } catch (e) {
    toast(`Could not save that: ${(e as Error).message}`, "error");
  }
}

/** The reviewer decided a thread's GitHub comments need no reply there (or takes that back). */
export async function setGhNoReply(threadId: number, on: boolean) {
  if (!state.reviewId) return;
  try {
    await api.setPrefs(state.reviewId, { ghNoReply: { thread: threadId, on } });
    setState({ sessions: await api.sessions(state.reviewId) });
  } catch (e) {
    toast(`Could not save that: ${(e as Error).message}`, "error");
  }
}

export async function setThreadStatus(threadId: number, status: "open" | "resolved") {
  await api.setThread(threadId, status);
  await loadThreads();
}

export async function explain(template: string, agent: string, target: ComposerTarget, question?: string) {
  const s = state;
  if (!s.reviewId) return;
  try {
    await api.explain(s.reviewId, {
      rev: s.rev,
      template,
      agent,
      path: target.path,
      side: target.side,
      lineStart: target.lineStart,
      lineEnd: target.lineEnd,
      question,
    });
    const tpl = s.templates.find((t) => t.id === template);
    toast(`Asked @${agent}: ${tpl?.label ?? template}`, "ok");
    if (!target.path) setState({ panel: "overview", sidebar: state.sidebar });
    await Promise.all([loadThreads(), loadJobs()]);
  } catch (e) {
    toast((e as Error).message, "error");
  }
}

export function setDefaultAgent(id: string) {
  savePref("agent", id);
  setState({ defaultAgent: id });
}

// ---------------------------------------------------------------------------------------------------------
// Authoring sessions & provenance

async function loadSessions() {
  const id = state.reviewId;
  if (!id) return;
  try {
    const sessions = await api.sessions(id);
    if (id === state.reviewId) setState({ sessions });
  } catch {
    /* sessions are optional */
  }
}

let sessionsTimer: number | null = null;
let provTimer: number | null = null;
function scheduleSessionsReload(turnEnded: boolean) {
  if (sessionsTimer) clearTimeout(sessionsTimer);
  sessionsTimer = window.setTimeout(() => void loadSessions(), 800);
  if (provTimer) clearTimeout(provTimer);
  provTimer = window.setTimeout(() => reloadProv(), turnEnded ? 1500 : 6000);
}

const provQueue: string[] = [];
const provInflight = new Set<string>();
let provPumping = false;

function ensureProv(paths: string[]) {
  if (!state.showProv) return;
  const missing = paths.filter((p) => !state.prov.has(p) && !provInflight.has(p) && !provQueue.includes(p));
  if (!missing.length) return;
  provQueue.push(...missing);
  void pumpProv();
}

async function pumpProv() {
  if (provPumping) return;
  provPumping = true;
  try {
    while (provQueue.length) {
      const batch = provQueue.splice(0, 25);
      const s = state;
      if (!s.reviewId) break;
      const token = loadToken;
      const rev = s.rev;
      for (const p of batch) provInflight.add(p);
      try {
        const res = await api.provenance(s.reviewId, { rev, paths: batch });
        if (token !== loadToken || rev !== state.rev) continue;
        const prov = new Map(state.prov);
        for (const p of batch) prov.set(p, res.files[p]?.ranges ?? []);
        setState({ prov, provAttrs: { ...state.provAttrs, ...res.attrs } });
      } catch {
        /* provenance is a nice-to-have */
      } finally {
        for (const p of batch) provInflight.delete(p);
      }
    }
  } finally {
    provPumping = false;
  }
}

// Provenance is fetched for files on screen (and for the Session tab's counts), never for the whole prefetch.
let visibleFiles: string[] = [];
export function noteVisibleFiles(paths: string[]) {
  visibleFiles = paths;
  ensureProv(paths);
}

/** Provenance for the first files of the change, so the Session tab can count lines per turn (bounded). */
export function ensureProvForSessionTab() {
  ensureProv(
    state.files
      .filter((f) => !f.generated && !f.binary && !f.large)
      .slice(0, 200)
      .map((f) => f.path),
  );
}

/** Recompute provenance for every file that has it (after a session's turn ended). */
function reloadProv() {
  const paths = [...new Set([...state.prov.keys(), ...visibleFiles])];
  provQueue.length = 0;
  setState({ prov: new Map() });
  ensureProv(paths);
}

/** Cycle the chips: full labels → short → hidden (provenance stays on: the gutter stripe keeps showing it). */
export function cycleProvChips() {
  const order = ["full", "short", "off"] as const;
  const provChips = order[(order.indexOf(state.provChips) + 1) % order.length];
  savePref("provChips", provChips);
  setState({ provChips });
  if (!state.showProv) toggleProv();
  toast(
    provChips === "full" ? "Turn chips: full labels" : provChips === "short" ? "Turn chips: short (T26)" : "Turn chips hidden (the gutter stripe stays)",
    "info",
  );
}

export function toggleProv() {
  const showProv = !state.showProv;
  savePref("showProv", showProv);
  setState({ showProv });
  if (showProv) ensureProv(visibleFiles);
  toast(showProv ? "Showing where each change came from" : "Provenance hidden", "info");
}

const provIndexCache = new WeakMap<ProvRange[], Map<number, [string, ProvRange[3]]>>();
/** attribution of a new-side line: [attr key, via] */
export function provAt(ranges: ProvRange[] | undefined, line: number): [string, ProvRange[3]] | undefined {
  if (!ranges?.length) return undefined;
  let m = provIndexCache.get(ranges);
  if (!m) {
    m = new Map();
    for (const [a, b, k, v] of ranges) for (let l = a; l <= b; l++) m.set(l, [k, v]);
    provIndexCache.set(ranges, m);
  }
  return m.get(line);
}

/** Show what is known about an attribution: a turn opens the Session tab, a job its thread. */
export function openAttr(key: string) {
  const a = state.provAttrs[key];
  if (!a) return;
  if (a.kind === "turn") {
    savePref("panel", "session");
    // just show the turn; dimming the rest of the diff is a separate, explicit choice
    setState({ panel: "session", turnSelected: key });
  } else if (a.kind === "job") {
    const job = a.job ? state.jobs.get(a.job) : undefined;
    setState({ panel: "threads" });
    if (job?.thread_id) setState({ scrollTo: { key: `thread:${job.thread_id}`, nonce: Date.now() } });
  } else if (a.kind === "rev" && a.rev && a.rev > 1) {
    void gotoRevision(state.rev, a.rev - 1);
    toast(`Showing what changed in r${a.rev} (r${a.rev - 1} → r${state.rev})`, "info");
  } else if (a.kind === "commit") {
    toast(`Commit ${a.commit?.slice(0, 10)}: ${a.label}`, "info");
  }
}

/** Toggle highlight mode for an attribution (also selects it in the Session tab). */
export function setTurnFocus(key: string | null) {
  const on = key !== null && state.turnFocus !== key;
  setState({ turnFocus: on ? key : null, ...(on ? { turnSelected: key } : {}) });
}

export async function setSessionLink(sid: string, link: "pinned" | "hidden" | null) {
  if (!state.reviewId) return;
  await api.setSession(state.reviewId, sid, link);
  await loadSessions();
  reloadProv();
}

export async function setAuthorPref(author: "auto" | "fork" | "digest" | "off") {
  if (!state.reviewId) return;
  await api.setPrefs(state.reviewId, { author });
  await loadSessions();
}
