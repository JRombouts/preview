// Global client state + actions. Immutable updates so components can subscribe to slices cheaply.

import { useSyncExternalStore } from "react";
import { api, fetchBlob } from "./api";
import type { Agent, FileDetail, FileEntry, Job, Review, Revision, Template, Thread } from "./types";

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
  panel: "overview" | "threads" | "activity" | null;
  palette: { open: boolean; mode: "all" | "files" | "explain" | "compare" | "agent"; query: string };
  help: boolean;
  toasts: Toast[];
  defaultAgent: string;
  scrollTo: { key: string; nonce: number; align?: "center" | "start" } | null;
  wrap: boolean;
  error: string | null;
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
  toasts: [],
  defaultAgent: loadPref("agent", "claude"),
  scrollTo: null,
  wrap: loadPref("wrap", true),
  error: null,
};

function loadPref<T>(k: string, d: T): T {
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
export function subscribe(l: () => void) {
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
  setState({ ...initial, ws: state.ws, sidebar: state.sidebar, sidebarWidth: state.sidebarWidth, panelWidth: state.panelWidth, panel: state.panel, wrap: state.wrap, defaultAgent: state.defaultAgent, reviewId: id });
  try {
    const [{ review, revisions }, agents, templates] = await Promise.all([api.review(id), api.agents(), api.templates()]);
    if (token !== loadToken) return;
    const rev = revisions[revisions.length - 1]?.seq ?? 1;
    const def = agents.find((a) => a.id === state.defaultAgent && a.available) ?? agents.find((a) => a.available) ?? agents[0];
    setState({ review, revisions, agents, templates, rev, defaultAgent: def?.id ?? "claude" });
    document.title = `${review.title} · review`;
    await Promise.all([loadFiles(), loadThreads(), loadJobs()]);
    connectEvents(id);
  } catch (e) {
    setState({ error: (e as Error).message });
  }
}

export async function loadFiles(opts: { keepDetails?: boolean } = {}) {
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

export async function loadJobs() {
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
        void api.review(id).then(({ revisions }) => {
          setState({ revisions });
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
    }
  };
}

export async function gotoRevision(seq: number, compare: number | null = state.compare) {
  setState({ rev: seq, compare: compare !== null && compare >= seq ? null : compare, newRevision: null, details: new Map(), cursor: null, anchor: null });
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
  try {
    const r = await api.refresh(s.reviewId, github);
    if (r.created) toast(`New revision r${r.seq}`, "ok");
    else toast("No changes", "info");
  } catch (e) {
    toast((e as Error).message, "error");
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
        const ds = await api.details(s.reviewId!, { rev: s.rev, ws: s.ws, compare: s.compare, paths: batch });
        // Fetch file contents (immutable, cached by blob sha) before publishing so rows render in one go.
        await Promise.all(ds.flatMap((d) => [d.oldBlob, d.newBlob].filter(Boolean).map((sha) => loadBlob(sha!))));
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

export async function refreshDetails(paths: string[]) {
  const s = state;
  if (!paths.length || !s.reviewId) return;
  const ds = await api.details(s.reviewId, { rev: s.rev, ws: s.ws, compare: s.compare, paths });
  await Promise.all(ds.flatMap((d) => [d.oldBlob, d.newBlob].filter(Boolean).map((sha) => loadBlob(sha!))));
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

export async function submitComment(target: ComposerTarget, body: string, mode?: string) {
  const s = state;
  if (!s.reviewId || !body.trim()) return;
  try {
    await api.createThread(s.reviewId, { rev: s.rev, path: target.path, side: target.side, lineStart: target.lineStart, lineEnd: target.lineEnd, body, mode });
    setState({ composer: null });
    await Promise.all([loadThreads(), loadJobs()]);
  } catch (e) {
    toast((e as Error).message, "error");
  }
}

export async function reply(threadId: number, body: string, mode?: string) {
  try {
    await api.reply(threadId, body, mode);
    await Promise.all([loadThreads(), loadJobs()]);
  } catch (e) {
    toast((e as Error).message, "error");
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
    await api.explain(s.reviewId, { rev: s.rev, template, agent, path: target.path, side: target.side, lineStart: target.lineStart, lineEnd: target.lineEnd, question });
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
