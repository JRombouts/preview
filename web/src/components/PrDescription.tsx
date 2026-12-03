import { useState } from "react";
import { setPrDescription, useStore } from "../store";
import { Markdown } from "./Markdown";

const MAX_TITLE = 256;

function when(t: number | null | undefined): string {
  if (!t) return "";
  const d = new Date(t);
  const today = new Date().toDateString() === d.toDateString();
  return today ? d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }) : d.toLocaleDateString([], { month: "short", day: "numeric" });
}

/**
 * The pull request's title and description. Before the PR exists it is a draft: the session writes it
 * (set_pr_description), you edit it here, and the session opens the PR with it unchanged. Once the PR is open, this
 * is GitHub's (rendered as GitHub does, newlines as line breaks), with the draft if what was posted differs.
 */
export function PrDescription() {
  const review = useStore((s) => s.review)!;
  const [edit, setEdit] = useState<{ title: string; body: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const draft = review.source === "local" && !review.pr_number;
  const body = review.description?.trim() ? review.description : null;
  const by = review.description_by;

  if (!draft) {
    let posted: { title: string; body: string } | null = null;
    try {
      posted = review.description_draft ? JSON.parse(review.description_draft) : null;
    } catch {
      /* ignore */
    }
    if (!body && !posted) return null;
    return (
      <section>
        <h4>Description</h4>
        {body ? (
          <div className="desc">
            <Markdown text={body} breaks />
          </div>
        ) : (
          <div className="small muted">The pull request has no description on GitHub.</div>
        )}
        {posted && (
          <details className="pr-draft-diff small">
            <summary>
              <span className="tag warn">changed</span> On GitHub this differs from the draft you reviewed
            </summary>
            <div className="desc">
              <p>
                <b>{posted.title}</b>
              </p>
              <Markdown text={posted.body} breaks />
            </div>
          </details>
        )}
      </section>
    );
  }

  // a title nobody wrote is the review's generated name, not a pull request title (rows from before title_by: kept)
  const titled = !!review.title_by || (!by && !!body);
  const original = { title: titled ? review.title : "", body: review.description ?? "" };
  const start = () => setEdit(original);
  const save = async () => {
    if (!edit) return;
    // only what changed: saving untouched text is not an edit
    const title = edit.title.trim();
    setBusy(true);
    const ok = await setPrDescription({
      title: title && title !== original.title ? title : undefined,
      body: edit.body.replace(/\s+$/, "") !== original.body.replace(/\s+$/, "") ? edit.body : undefined,
    });
    setBusy(false);
    if (ok) setEdit(null);
  };
  const titleBad = !!edit && (edit.title.trim().length > MAX_TITLE || /\n/.test(edit.title));

  return (
    <section className="pr-desc">
      <h4>
        Pull request
        <span className="tag" title="Your session opens the pull request with exactly this title and description">
          draft · not on GitHub yet
        </span>
        <span className="spacer" />
        {!edit && (
          <button className="mini" onClick={start} title="Edit the title and description">
            {body ? "Edit" : "Write"}
          </button>
        )}
      </h4>
      {edit ? (
        <div
          className="pr-desc-edit"
          onKeyDown={(e) => {
            if (e.key === "Escape") {
              e.preventDefault();
              setEdit(null);
            } else if (e.key === "Enter" && (e.metaKey || e.ctrlKey) && !titleBad) {
              e.preventDefault();
              void save();
            }
          }}
        >
          <input
            className="pr-desc-title"
            value={edit.title}
            maxLength={MAX_TITLE}
            placeholder="Title"
            autoFocus
            onChange={(e) => setEdit({ ...edit, title: e.target.value.replace(/\n/g, " ") })}
          />
          <textarea
            className="pr-desc-body"
            value={edit.body}
            rows={14}
            placeholder="What changes and why, how the change is structured, what is left for later (Markdown; GitHub shows each newline as a line break)"
            onChange={(e) => setEdit({ ...edit, body: e.target.value })}
          />
          <div className="row">
            <button className="primary mini" disabled={busy || titleBad} onClick={() => void save()}>
              Save
            </button>
            <button className="mini ghost" disabled={busy} onClick={() => setEdit(null)}>
              Cancel
            </button>
            <span className="small muted">Ctrl+Enter saves, Esc cancels</span>
          </div>
        </div>
      ) : (
        <>
          {titled ? (
            <div className="pr-desc-title-view">{review.title}</div>
          ) : (
            <div className="pr-desc-title-view muted">No title yet</div>
          )}
          {body ? (
            <div className="desc">
              <Markdown text={body} breaks />
            </div>
          ) : (
            <div className="small muted">No description yet. Ask your session to write one (it uses set_pr_description), or write it here.</div>
          )}
          {by && (
            <div className="small muted pr-desc-by">
              {by === "me" ? "Edited by you" : `Written by @${by}`}
              {review.description_at ? ` · ${when(review.description_at)}` : ""}
            </div>
          )}
        </>
      )}
    </section>
  );
}
