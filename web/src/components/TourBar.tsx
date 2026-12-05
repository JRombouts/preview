// The guided tour being followed: where you are, what to look at, and the way on.

import { formatKey } from "../commands";
import { endTour, show, tourStep } from "../tour";
import { useStore } from "../store";
import { Markdown } from "./Markdown";

export function TourBar() {
  const tour = useStore((s) => s.tour);
  const rev = useStore((s) => s.rev);
  if (!tour) return null;
  const st = tour.stops[tour.index];
  const n = tour.stops.length;
  const where = `${st.path}:${st.line}${st.end > st.line ? `-${st.end}` : ""}`;
  return (
    <div className="tour-bar" onClick={(e) => e.stopPropagation()}>
      <div className="tour-head">
        <b>Guided tour</b>
        <span className="muted">
          stop {tour.index + 1} of {n}
        </span>
        <a className="where" title={st.inView ? "Go there again" : undefined} onClick={show}>
          {where}
        </a>
        {!st.inView && (
          <span className="tag warn" title="This file is not part of the change set: there is nothing to show">
            not in this change
          </span>
        )}
        {tour.writtenFor !== null && tour.writtenFor !== rev && (
          <span className="tag" title="Its line numbers are from that revision: the code may have moved since">
            written for r{tour.writtenFor}
          </span>
        )}
        <span className="spacer" />
        <button className="mini" disabled={tour.index === 0} onClick={() => tourStep(-1)} title={`Previous stop (${formatKey("Shift+F")})`}>
          ◂ Back
        </button>
        <button className="mini primary" disabled={tour.index === n - 1} onClick={() => tourStep(1)} title="Next stop (F)">
          Next ▸
        </button>
        <button className="mini ghost" onClick={endTour} title="End the tour (Esc)">
          ✕
        </button>
      </div>
      {st.note && (
        <div className="tour-note">
          <Markdown text={st.note} />
        </div>
      )}
    </div>
  );
}
