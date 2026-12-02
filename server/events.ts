// In-process pub/sub for server-sent events, scoped per review.

export type ReviewEvent =
  | { type: "revision"; reviewId: number; seq: number; cause: string }
  | { type: "job"; reviewId: number; job: unknown }
  | { type: "job-activity"; reviewId: number; jobId: number; line: string }
  | { type: "thread"; reviewId: number; threadId: number }
  | { type: "marks"; reviewId: number; paths: string[] }
  | { type: "review"; reviewId: number }
  /** a linked session wrote to its transcript (new turn, turn ended), or links/prefs changed */
  | { type: "sessions"; reviewId: number; turn?: { key: string; ended: boolean } };

type Listener = (e: ReviewEvent) => void;
const listeners = new Map<number, Set<Listener>>();

export function subscribe(reviewId: number, fn: Listener): () => void {
  let s = listeners.get(reviewId);
  if (!s) listeners.set(reviewId, (s = new Set()));
  s.add(fn);
  return () => {
    s!.delete(fn);
    if (!s!.size) listeners.delete(reviewId);
  };
}

export function publish(e: ReviewEvent) {
  for (const fn of listeners.get(e.reviewId) ?? []) {
    try {
      fn(e);
    } catch {
      /* ignore broken listeners */
    }
  }
}

export function hasSubscribers(reviewId: number): boolean {
  return (listeners.get(reviewId)?.size ?? 0) > 0;
}
