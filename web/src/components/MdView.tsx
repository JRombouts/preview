// A rendered Markdown block in the diff: the new version's text with what changed marked (inserted words, removed
// words where they were, new and removed blocks), its review state, and comments on its lines.

import { memo, useCallback, useMemo, useState } from "react";
import { getState, setState, useStore } from "../store";
import { gotoFile, isMd, nav, setCursor } from "../nav";
import { finishHtml, repoPath, slug, tokensHtml, wordDiffHtml } from "../mdrender";
import { MarkdownHtml } from "./Markdown";
import type { Row } from "../rows";
import type { FileDetail } from "../types";

type MdRowT = Extract<Row, { t: "md" }>;

/** Scroll to the heading an in-document link (#anchor) points at. */
function gotoAnchor(path: string, anchor: string) {
  const want = decodeURIComponent(anchor).toLowerCase();
  for (let i = 0; i < nav.rows.length; i++) {
    const r = nav.rows[i];
    if (!isMd(r) || r.path !== path || !r.md.neu) continue;
    const h = r.md.neu.toks.find((t) => t.type === "heading") as { text?: string } | undefined;
    if (h?.text && slug(h.text.replace(/<[^>]+>/g, "").replace(/[*_`~]/g, "")) === want) {
      setCursor(i, { align: "start" });
      return;
    }
  }
}

export const MdRowView = memo(function MdRowView({ r, d, cursor, selected }: { r: MdRowT; d: FileDetail; cursor: boolean; selected: boolean }) {
  const reviewId = useStore((s) => s.reviewId);
  const rev = useStore((s) => s.rev);
  const compare = useStore((s) => s.compare);
  const [before, setBefore] = useState(false);
  const m = r.md;

  // images come from the revision being shown: the new side's tree, or the old side's (the compared revision's)
  const ctx = useCallback(
    (side: "head" | "base") => ({
      path: r.path,
      image: (p: string) => {
        const q = side === "base" && compare !== null ? { rev: compare, side: "head" } : { rev, side };
        return `/api/reviews/${reviewId}/doc-image?rev=${q.rev}&side=${q.side}&path=${encodeURIComponent(p)}`;
      },
    }),
    [r.path, reviewId, rev, compare],
  );

  const diagram = !!m.neu?.toks.some((t) => t.type === "code" && /^mermaid\b/.test((t as { lang?: string }).lang ?? ""));
  const html = useMemo(() => {
    try {
      if (m.kind === "del") return finishHtml(tokensHtml(m.old!.toks), ctx("base"));
      const neu = tokensHtml(m.neu!.toks);
      if (m.kind === "mod" && m.old) {
        const merged = diagram ? null : wordDiffHtml(tokensHtml(m.old.toks), neu);
        return finishHtml(merged ?? neu, ctx("head"));
      }
      return finishHtml(neu, ctx("head"));
    } catch {
      // never let one block take the page down: its source instead
      const src = (m.kind === "del" ? m.old : m.neu)?.toks.map((t) => t.raw).join("") ?? "";
      return `<pre>${src.replace(/[&<>]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" })[c]!)}</pre>`;
    }
  }, [m, ctx, diagram]);
  const oldHtml = useMemo(() => {
    if (!before || m.kind !== "mod" || !m.old) return null;
    try {
      return finishHtml(tokensHtml(m.old.toks), ctx("base"));
    } catch {
      return null;
    }
  }, [before, m, ctx]);
  // a change the rendered text doesn't show (a link target, an image, formatting, a diagram's source)
  const unseen = m.kind === "mod" && !/<(ins|del)\b/.test(html);
  const squash = (b: typeof m.neu) =>
    b?.toks
      .map((t) => t.raw)
      .join("")
      .replace(/\s+/g, " ")
      .trim();
  const rewrapped = unseen && squash(m.neu) === squash(m.old);

  const onLink = useCallback(
    (a: HTMLAnchorElement) => {
      const href = a.getAttribute("href") ?? "";
      if (href.startsWith("#")) {
        a.onclick = (e) => {
          e.preventDefault();
          e.stopPropagation();
          gotoAnchor(r.path, href.slice(1));
        };
        return;
      }
      let p: string | null = null;
      try {
        p = repoPath(r.path, href);
      } catch {
        /* leave it */
      }
      if (p) {
        // a file of the repository: go to it when it is part of this change
        const inChange = getState().files.some((f) => f.path === p);
        a.title = inChange ? `Go to ${p}` : `${p} (not part of this change)`;
        a.onclick = (e) => {
          e.preventDefault();
          e.stopPropagation();
          if (inChange) gotoFile(p);
        };
        if (!inChange) a.classList.add("off");
        return;
      }
      a.target = "_blank";
      a.rel = "noreferrer noopener";
    },
    [r.path],
  );

  // review state of the block's changed lines
  const metas = [...m.add.map((n) => d.add[n]), ...m.del.map((o) => d.del[o])].filter(Boolean);
  const st = !metas.length
    ? null
    : metas.every((x) => x.s === "r")
      ? "r"
      : metas.some((x) => x.s === "n")
        ? "n"
        : metas.every((x) => x.s === "r" || x.seen)
          ? "seen"
          : "u";
  const stTitle = st === "r" ? "Reviewed" : st === "n" ? "New since your review" : st === "seen" ? "Seen — not marked reviewed" : "Not reviewed yet";
  const allNew = m.kind === "add" && !d.oldBlob;
  const lines = r.from === r.to ? `line ${r.from}` : `lines ${r.from}–${r.to}`;
  const cls = ["mdrow", `md-${m.kind}`, allNew ? "md-allnew" : "", st === "r" ? "is-r" : "", cursor ? "cursor" : "", selected ? "sel" : ""]
    .filter(Boolean)
    .join(" ");
  return (
    <div className={cls}>
      {st ? <span className={`st st-${st}`} title={stTitle} /> : <span className="st" />}
      <button
        className="add-comment"
        title={`Comment on this block (c) — ${m.kind === "del" ? "old " : ""}${lines}`}
        onClick={(e) => {
          e.stopPropagation();
          setState({ composer: { path: r.path, side: r.side, lineStart: r.from, lineEnd: r.to } });
        }}
      >
        +
      </button>
      <div className="md-body">
        {m.kind === "del" && <span className="md-tag">removed</span>}
        <MarkdownHtml html={html} className="md md-doc" onLink={onLink} />
        {unseen && !before && (
          <div className="md-note">
            {rewrapped
              ? "Only the line breaks in the source moved."
              : diagram
                ? "The diagram changed: before shows the old one."
                : "Changed where the text doesn't show it (a link, an image, formatting): before shows the old version, d the source."}
          </div>
        )}
        {oldHtml && (
          <div className="md-before">
            <span className="md-tag">before</span>
            <MarkdownHtml html={oldHtml} className="md md-doc" onLink={onLink} />
          </div>
        )}
      </div>
      <span className="md-side">
        <span className="md-lines" title={`${m.kind === "del" ? "Old " : ""}${lines}`}>
          {r.from === r.to ? r.from : `${r.from}–${r.to}`}
        </span>
        {m.kind === "mod" && (
          <button
            className="mini ghost"
            title="Show this block as it was"
            onClick={(e) => {
              e.stopPropagation();
              setBefore((b) => !b);
            }}
          >
            {before ? "hide before" : "before"}
          </button>
        )}
      </span>
    </div>
  );
});
