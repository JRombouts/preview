import type {
  Agent,
  Attr,
  RepoMapInfo,
  FileDetail,
  FileEntry,
  Job,
  ProvRange,
  Review,
  Revision,
  SessionsInfo,
  Template,
  Thread,
  TurnDetailInfo,
} from "./types";
import type { Plan as GithubReviewPlan, ReviewEvent, SeenItem, SubmitResult as GithubReviewResult } from "../../server/ghreview";
import type { GhUserHit } from "../../server/ghusers";
import type { SearchResult } from "../../server/search";
import type { SymbolResult } from "../../server/symbols";

async function req<T>(method: string, url: string, body?: unknown): Promise<T> {
  const res = await fetch(url, {
    method,
    headers: { "x-review": "1", ...(body !== undefined ? { "content-type": "application/json" } : {}) },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  if (!res.ok) {
    let msg = `${res.status} ${res.statusText}`;
    try {
      msg = (await res.json()).error ?? msg;
    } catch {
      /* not json */
    }
    throw new Error(msg);
  }
  return res.json();
}

const qs = (o: Record<string, unknown>) =>
  Object.entries(o)
    .filter(([, v]) => v !== null && v !== undefined && v !== false)
    .map(([k, v]) => `${k}=${encodeURIComponent(String(v === true ? 1 : v))}`)
    .join("&");

export const api = {
  reviews: () => req<Review[]>("GET", "/api/reviews"),
  /** the reviews, after reading the open pull requests' states and reviews again (at most once a minute each) */
  reviewsFromGithub: () => req<Review[]>("POST", "/api/reviews/github"),
  createReview: (b: { repoPath?: string; base?: string; head?: string; pr?: string; title?: string; explore?: string }) =>
    req<Review>("POST", "/api/reviews", b),
  archiveReview: (id: number) => req("DELETE", `/api/reviews/${id}`),
  review: (id: number) => req<{ review: Review; revisions: Revision[] }>("GET", `/api/reviews/${id}`),
  refresh: (id: number, github = false) =>
    req<{ seq: number; created: boolean; comments: { added: number; updated: number; error?: string } | null }>("POST", `/api/reviews/${id}/refresh`, {
      github,
    }),
  files: (id: number, o: { rev: number; ws: boolean; compare: number | null }) =>
    req<{
      revision: Revision;
      files: FileEntry[];
      moveBlocks: number;
      dropped: { path: string }[];
      progress: { total: number; reviewed: number; fresh: number };
    }>("GET", `/api/reviews/${id}/files?${qs(o)}`),
  details: (id: number, o: { rev: number; ws: boolean; compare: number | null; paths: string[] }) => req<FileDetail[]>("POST", `/api/reviews/${id}/details`, o),
  /** files of the revision outside the change set, to read */
  open: (id: number, o: { rev: number; paths: string[] }) => req<FileDetail[]>("POST", `/api/reviews/${id}/open`, o),
  /** every file of the revision (for the file finder) */
  tree: (id: number, rev: number) => req<{ paths: string[]; truncated: boolean }>("GET", `/api/reviews/${id}/tree?rev=${rev}`),
  marks: (
    id: number,
    o: {
      rev: number;
      ws: boolean;
      marks: { path: string; side: "head" | "base"; ranges?: [number, number][]; all?: boolean; kind?: "reviewed" | "seen"; value: boolean }[];
    },
  ) => req<{ progress: Record<string, { total: number; reviewed: number; fresh: number; seen: number }> }>("POST", `/api/reviews/${id}/marks`, o),
  threads: (id: number, rev: number) => req<Thread[]>("GET", `/api/reviews/${id}/threads?rev=${rev}`),
  createThread: (
    id: number,
    b: {
      rev: number;
      path?: string | null;
      side?: "head" | "base" | null;
      lineStart?: number | null;
      lineEnd?: number | null;
      body: string;
      mode?: string;
      github_review?: boolean;
    },
  ) => req<{ thread: Thread; jobs: number[] }>("POST", `/api/reviews/${id}/threads`, b),
  reply: (tid: number, body: string, mode?: string, github = false, opts: { verbatim?: boolean; replacesDraft?: string; github_review?: boolean } = {}) =>
    req<{ jobs: number[] }>("POST", `/api/threads/${tid}/comments`, { body, mode, github, ...opts }),
  setPrDescription: (id: number, b: { title?: string; body?: string }) =>
    req<{ review: Review }>("PUT", `/api/reviews/${id}/description`, { ...b, author: "me" }),
  postDraft: (tid: number, text: string) => req("POST", `/api/threads/${tid}/github-draft/post`, { text }),
  discardDraft: (tid: number) => req("DELETE", `/api/threads/${tid}/github-draft`),
  setThread: (tid: number, status: "open" | "resolved") => req("PATCH", `/api/threads/${tid}`, { status }),
  deleteThread: (tid: number) => req("DELETE", `/api/threads/${tid}`),
  explain: (
    id: number,
    b: {
      rev: number;
      template: string;
      agent: string;
      path?: string | null;
      side?: "head" | "base" | null;
      lineStart?: number | null;
      lineEnd?: number | null;
      question?: string;
    },
  ) => req<{ thread: Thread; jobs: number[] }>("POST", `/api/reviews/${id}/explain`, b),
  agents: () => req<Agent[]>("GET", "/api/agents"),
  templates: (kind?: Review["kind"]) => req<Template[]>("GET", `/api/templates${kind === "explore" ? "?kind=explore" : ""}`),
  jobs: (id: number) => req<Job[]>("GET", `/api/reviews/${id}/jobs`),
  cancelJob: (jid: number) => req("POST", `/api/jobs/${jid}/cancel`),
  sessions: (id: number) => req<SessionsInfo>("GET", `/api/reviews/${id}/sessions`),
  setSession: (id: number, sid: string, state: "pinned" | "hidden" | null) => req("POST", `/api/reviews/${id}/sessions/${sid}`, { state }),
  setPrefs: (
    id: number,
    prefs: {
      author?: string;
      ghNoReply?: { thread: number; on: boolean };
      ghReviewMode?: boolean | null;
      ghReviewDraft?: { body: string; event: ReviewEvent };
    },
  ) => req("POST", `/api/reviews/${id}/prefs`, prefs),
  githubReview: (id: number) => req<GithubReviewPlan>("GET", `/api/reviews/${id}/github-review`),
  symbol: (id: number, rev: number, name: string, from?: string) =>
    req<SymbolResult>("GET", `/api/reviews/${id}/symbol?rev=${rev}&name=${encodeURIComponent(name)}${from ? `&from=${encodeURIComponent(from)}` : ""}`),
  search: (id: number, rev: number, q: string, regex: boolean) =>
    req<SearchResult>("GET", `/api/reviews/${id}/search?rev=${rev}&q=${encodeURIComponent(q)}${regex ? "&re=1" : ""}`),
  githubUsers: (id: number, q: string) => req<{ users: GhUserHit[] }>("GET", `/api/reviews/${id}/github-users?q=${encodeURIComponent(q)}`),
  submitGithubReview: (id: number, b: { event: ReviewEvent; body: string; prHead: string | null; expected: SeenItem[] }) =>
    req<GithubReviewResult>("POST", `/api/reviews/${id}/github-review`, b),
  setCommentPending: (cid: number, on: boolean) => req("PUT", `/api/comments/${cid}/github-review`, { on }),
  editComment: (cid: number, body: string) => req("PATCH", `/api/comments/${cid}`, { body }),
  turn: (id: number, sid: string, idx: number) => req<TurnDetailInfo>("GET", `/api/reviews/${id}/turns/${sid}/${idx}`),
  provenance: (id: number, o: { rev: number; paths: string[] }) =>
    req<{ rev: number; files: Record<string, { ranges: ProvRange[] }>; attrs: Record<string, Attr> }>("POST", `/api/reviews/${id}/provenance`, o),
  repoMap: (id: number, o: { rev: number; paths: string[] }) => req<RepoMapInfo>("POST", `/api/reviews/${id}/repomap`, o),
};

/** A blob served as an image (only image types; see the route in server/app.ts). */
export const imageUrl = (reviewId: number, sha: string, ext: string) => `/api/reviews/${reviewId}/image/${sha}?type=${ext}`;

const blobCache = new Map<string, Promise<string[]>>();
export function fetchBlob(reviewId: number, sha: string): Promise<string[]> {
  let p = blobCache.get(sha);
  if (!p) {
    p = fetch(`/api/reviews/${reviewId}/blob/${sha}`).then(async (r) => {
      if (!r.ok) return [];
      const t = await r.text();
      const ls = t.split("\n");
      if (ls[ls.length - 1] === "") ls.pop();
      return ls;
    });
    blobCache.set(sha, p);
  }
  return p;
}
