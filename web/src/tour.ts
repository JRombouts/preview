// Following a guided tour: an agent's stops (`path:line` and what to look at there), one at a time. Each stop's lines
// are selected, so a comment or an explanation (c, E) is about exactly them. F goes on, Shift+F back, Esc ends.

import { getState, setState, toast } from "./store";
import { gotoLines } from "./nav";
import type { Comment } from "./types";
import type { TourStop } from "../../server/handoff";

/** The file a stop means: its path as written, or the one file in the change set it is the end of. */
export function resolveStop(path: string, files: string[]): string | null {
  if (files.includes(path)) return path;
  const ends = files.filter((f) => f.endsWith("/" + path));
  return ends.length === 1 ? ends[0] : null;
}

export function startTour(threadId: number, comment: Comment, stops: TourStop[]) {
  const s = getState();
  const files = s.files.map((f) => f.path);
  const resolved = stops.map((st) => {
    const p = resolveStop(st.path, files);
    return { ...st, path: p ?? st.path, inView: !!p };
  });
  const first = resolved.findIndex((st) => st.inView);
  if (first < 0) return toast("None of this tour's files are in the change set.", "info");
  const writtenFor = [...s.revisions].reverse().find((r) => r.created_at <= comment.created_at)?.seq ?? null;
  setState({ tour: { threadId, commentId: comment.id, stops: resolved, index: first, writtenFor } });
  show();
}

/** The next (1) or previous (-1) stop. */
export function tourStep(d: 1 | -1) {
  const t = getState().tour;
  if (!t) return;
  const index = Math.min(t.stops.length - 1, Math.max(0, t.index + d));
  if (index === t.index) return;
  setState({ tour: { ...t, index } });
  show();
}

export function endTour() {
  setState({ tour: null, anchor: null });
}

/**
 * Whether the selection is still the one the tour made (the current stop's lines) rather than lines the reviewer chose
 * since: Esc then ends the tour at once instead of first clearing a selection the reviewer didn't make.
 */
export function tourSelection(): boolean {
  const { tour: t, anchor } = getState();
  const st = t?.stops[t.index];
  return !!st && (anchor === `${st.path}|a|${st.end}` || anchor === `${st.path}|c|${st.end}`);
}

/** Go to the current stop (when its file is in view). */
export function show() {
  const t = getState().tour;
  const st = t?.stops[t.index];
  if (st?.inView) gotoLines(st.path, st.line, st.end);
}
