import { useEffect, useRef, useState } from "react";
import { api } from "../api";
import { stackRows } from "../stacks";
import { prStatusOf } from "../store";
import type { Review } from "../types";

const names = (who: string[]) => (who.length > 1 ? `${who.slice(0, -1).join(", ")} and ${who[who.length - 1]}` : who[0]);

/** Where a pull request stands on GitHub: merged or closed, a draft, or its reviewers' verdict (who, on hover). */
function PrState({ review }: { review: Review }) {
  const pr = prStatusOf(review);
  if (!review.pr_number || !pr) return null;
  const a = pr.approval;
  const who = a
    ? [
        a.approved.length && `Approved by ${names(a.approved)}`,
        a.changes.length && `Changes requested by ${names(a.changes)}`,
        a.commented.length && `Commented: ${names(a.commented)}`,
        a.requested.length && `Waiting for ${names(a.requested)}`,
      ]
        .filter(Boolean)
        .join("\n")
    : "";
  const [cls, label] =
    pr.state === "MERGED"
      ? ["merged", "merged"]
      : pr.state === "CLOSED"
        ? ["", "closed"]
        : pr.draft
          ? ["", "draft"]
          : a?.decision === "approved"
            ? ["ok", "✓ approved"]
            : a?.decision === "changes_requested"
              ? ["error", "changes requested"]
              : a?.decision === "review_required"
                ? ["warn", "review required"]
                : a?.requested.length
                  ? ["", "review requested"]
                  : a?.commented.length
                    ? ["", "commented"]
                    : ["", ""];
  if (!label) return null;
  return (
    <span className={`tag prstate ${cls}`} title={who || undefined}>
      {label}
    </span>
  );
}

export function Home() {
  const [reviews, setReviews] = useState<Review[] | null>(null);
  const [repoPath, setRepoPath] = useState(() => localStorage.getItem("review.lastRepo") ?? "");
  const [base, setBase] = useState("");
  const [head, setHead] = useState("");
  const [pr, setPr] = useState("");
  const [repo, setRepo] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  // archived while GitHub was being asked: not brought back by its answer
  const archived = useRef(new Set<number>());
  useEffect(() => {
    document.title = "preview";
    let live = true;
    const show = (rs: Review[]) => live && setReviews(rs.filter((r) => !archived.current.has(r.id)));
    // then where the pull requests stand now (approved, merged, …); GitHub unreachable: the states last seen stay
    const fromGithub = () => api.reviewsFromGithub().then(show, () => {});
    api
      .reviews()
      .then((rs) => {
        show(rs);
        void fromGithub();
      })
      .catch((e) => live && setErr(e.message));
    const onShow = () => document.visibilityState === "visible" && void fromGithub();
    document.addEventListener("visibilitychange", onShow);
    return () => {
      live = false;
      document.removeEventListener("visibilitychange", onShow);
    };
  }, []);

  const create = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setErr(null);
    try {
      if (repoPath) localStorage.setItem("review.lastRepo", repoPath);
      const r = await api.createReview({ repoPath: repoPath || undefined, base: base || undefined, head: head || undefined, pr: pr || undefined });
      location.hash = `#/r/${r.id}`;
    } catch (e2) {
      setErr((e2 as Error).message);
    } finally {
      setBusy(false);
    }
  };

  // a GitHub repository to explore (understand), rather than a change to review
  const exploreRepo = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setErr(null);
    try {
      const r = await api.createReview({ explore: repo });
      location.hash = `#/r/${r.id}`;
    } catch (e2) {
      setErr((e2 as Error).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="home">
      <h1>
        <span className="logo">◧</span> preview
      </h1>
      <p className="muted">
        Review change sets — local branches, working trees with uncommitted agent edits, or GitHub pull requests — with per-line review tracking and agents on
        tap.
      </p>
      <form className="newform" onSubmit={create}>
        <h3>New review</h3>
        <label>
          Repository path
          <input value={repoPath} onChange={(e) => setRepoPath(e.target.value)} placeholder="/path/to/repo (optional for a PR URL)" autoFocus />
        </label>
        <div className="two">
          <label>
            Base <span className="muted small">(default: origin/HEAD, main or master)</span>
            <input value={base} onChange={(e) => setBase(e.target.value)} placeholder="main" />
          </label>
          <label>
            Head <span className="muted small">(default: working tree, incl. uncommitted)</span>
            <input value={head} onChange={(e) => setHead(e.target.value)} placeholder="working tree" />
          </label>
        </div>
        <label>
          …or a GitHub pull request
          <input
            value={pr}
            onChange={(e) => setPr(e.target.value)}
            placeholder="https://github.com/owner/repo/pull/123, owner/repo#123, or #123 with a repo path"
          />
        </label>
        {err && <p className="err">{err}</p>}
        <button className="primary" disabled={busy || (!repoPath && !pr)}>
          {busy ? "Creating…" : "Start review"}
        </button>
        <p className="muted small">
          From a terminal: <code>review .</code> · <code>review . --base main</code> · <code>review --pr owner/repo#123</code>
        </p>
      </form>
      <form className="newform" onSubmit={exploreRepo}>
        <h3>Explore a codebase</h3>
        <label>
          A GitHub repository, to read and understand
          <input value={repo} onChange={(e) => setRepo(e.target.value)} placeholder="owner/repo, owner/repo@branch, or https://github.com/owner/repo" />
        </label>
        <button className="primary" disabled={busy || !repo.trim()}>
          {busy ? "Cloning…" : "Explore"}
        </button>
        <p className="muted small">
          Cloned once into preview's data folder. Ask for an architecture overview or its key concepts, search with <kbd>/</kbd>, and keep track of what you've
          read.
        </p>
      </form>
      <h3>Reviews</h3>
      {!reviews && !err && <div className="spinner" />}
      {reviews?.length === 0 && <p className="muted">No reviews yet.</p>}
      <div className="rlist">
        {stackRows(reviews ?? []).map(({ review: r, on, depth }) => (
          <a
            key={r.id}
            className={`ritem${depth ? " stacked" : ""}`}
            style={depth ? { ["--depth" as string]: Math.min(depth, 4) } : undefined}
            href={`#/r/${r.id}`}
          >
            <span className={`tag ${r.source}`}>{r.kind === "explore" ? "explore" : r.pr_number ? `PR #${r.pr_number}` : "local"}</span>
            <PrState review={r} />
            {on && (
              <span className="stackon muted" title={`Stacked on ${on.title} (${on.head_branch}): shows only its own changes`}>
                on {on.pr_number ? `#${on.pr_number}` : on.head_branch}
              </span>
            )}
            {r.last_base_why === "merged" && (
              <span
                className="tag prstate warn"
                title={`The pull request below (${r.last_base_branch}) was merged. Until main is merged into this branch, the review shows its changes against that branch's last commit.`}
              >
                below merged
              </span>
            )}
            <span className="rtitle ellipsis">{r.title}</span>
            <span className="spacer" />
            <span className="small muted">
              {r.last_files} files +{r.last_added} −{r.last_deleted} · r{r.revs} · {new Date(r.updated_at).toLocaleString()}
            </span>
            <button
              className="mini ghost"
              title="Archive"
              onClick={(e) => {
                e.preventDefault();
                archived.current.add(r.id);
                void api.archiveReview(r.id).then(() => setReviews((rs) => rs?.filter((x) => x.id !== r.id) ?? null));
              }}
            >
              ✕
            </button>
          </a>
        ))}
      </div>
    </div>
  );
}
