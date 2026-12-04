// Rendering a Markdown file's blocks for the rendered view: HTML for a block's tokens, word-level changes between an
// old and a new block (on the rendered text, so Markdown syntax can't be broken by them), and the document's images
// served from the revision. File content is untrusted: everything is sanitised, last of all after the highlighting.

import { marked, type Token } from "marked";
import DOMPurify from "dompurify";
import { diffArrays } from "diff";

const purify = (html: string) => DOMPurify.sanitize(html, { ADD_ATTR: ["target"] });

/** Sanitised HTML of a run of top-level tokens. */
export function tokensHtml(toks: Token[]): string {
  try {
    return purify(marked.parser(toks as never, { async: false }) as string);
  } catch {
    return purify(
      `<pre>${toks
        .map((t) => t.raw)
        .join("")
        .replace(/[&<>]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" })[c]!)}</pre>`,
    );
  }
}

const STRUCTURAL = new Set(["TABLE", "THEAD", "TBODY", "TFOOT", "TR", "UL", "OL", "DL"]);

/** Text nodes in document order, minus diagrams' (their source is drawn, not shown). */
function textNodes(root: Node): Text[] {
  const out: Text[] = [];
  const walk = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
    acceptNode: (n) => (n.parentElement?.closest("code.language-mermaid") ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT),
  });
  for (let n = walk.nextNode(); n; n = walk.nextNode()) out.push(n as Text);
  return out;
}

/** Whitespace between table rows / cells or list items: it separates words, but a highlight can't go there. */
const structural = (n: Text) => !!n.parentElement && STRUCTURAL.has(n.parentElement.tagName) && !n.data.trim();

const TOKEN = /\s+|[\p{L}\p{N}_]+|[^\s\p{L}\p{N}_]/gu;
const isSpace = (s: string) => /^\s+$/.test(s);
const MAX_TOKENS = 4000;

function parse(html: string): HTMLElement {
  return new DOMParser().parseFromString(`<div>${html}</div>`, "text/html").body.firstElementChild as HTMLElement;
}

/** Removed text, shown where it was: before the text that replaced it, or after the text it followed. */
interface Removal {
  at: number;
  text: string;
  before: boolean;
}

/**
 * The new block's HTML with the words that changed since the old block marked: inserted ones as <ins>, removed ones
 * as <del> where they were (a replaced phrase reads "<del>old</del> <ins>new</ins>"). Whitespace changes (re-wrapped
 * lines) don't count. Null when the blocks are too large to compare word by word.
 */
export function wordDiffHtml(oldHtml: string, newHtml: string): string | null {
  const oldRoot = parse(oldHtml);
  const newRoot = parse(newHtml);
  const oldText = textNodes(oldRoot)
    .map((n) => n.data)
    .join("");
  const nodes = textNodes(newRoot);
  const newText = nodes.map((n) => n.data).join("");
  const a = oldText.match(TOKEN) ?? [];
  const b = newText.match(TOKEN) ?? [];
  if (a.length > MAX_TOKENS || b.length > MAX_TOKENS) return null;
  const parts = diffArrays(a, b, { comparator: (x: string, y: string) => x === y || (isSpace(x) && isSpace(y)) });
  // where each node's text is
  const spans: { node: Text; start: number; end: number; skip: boolean }[] = [];
  let off = 0;
  for (const node of nodes) {
    spans.push({ node, start: off, end: off + node.data.length, skip: structural(node) });
    off += node.data.length;
  }
  const between = (p: number) => spans.some((x) => x.skip && p >= x.start && p < x.end);

  // changes as runs: removed and inserted tokens with nothing but whitespace between them form one change
  const ins: [number, number][] = [];
  const dels: Removal[] = [];
  let pos = 0;
  let bi = 0;
  let run: { removed: string[]; insFrom: number; insTo: number; at: number } | null = null;
  const flush = () => {
    if (!run) return;
    const text = run.removed.join("").replace(/\s+/g, " ").trim();
    const hasIns = run.insTo > run.insFrom && newText.slice(run.insFrom, run.insTo).trim();
    if (hasIns) {
      const chunk = newText.slice(run.insFrom, run.insTo);
      const lead = chunk.length - chunk.trimStart().length;
      const trail = chunk.length - chunk.trimEnd().length;
      ins.push([run.insFrom + lead, run.insTo - trail]);
      if (text) dels.push({ at: run.insFrom + lead, text, before: true });
    } else if (text) dels.push({ at: run.at, text, before: false });
    run = null;
  };
  for (let i = 0; i < parts.length; i++) {
    const p = parts[i];
    const n = p.count ?? p.value.length;
    if (p.removed) {
      if (!run) run = { removed: [], insFrom: pos, insTo: pos, at: pos };
      run.removed.push((p.value as string[]).join(""), " ");
      continue;
    }
    const len = b.slice(bi, bi + n).join("").length;
    if (p.added) {
      if (!run) run = { removed: [], insFrom: pos, insTo: pos, at: pos };
      if (run.insTo === run.insFrom) run.insFrom = pos;
      run.insTo = pos + len;
    } else {
      // whitespace between two changes keeps them one change (not between two cells or items)
      const ws = b.slice(bi, bi + n).every(isSpace) && !between(pos);
      const next = parts[i + 1];
      if (!(run && ws && next && (next.added || next.removed))) flush();
    }
    pos += len;
    bi += n;
  }
  flush();
  if (!ins.length && !dels.length) return newRoot.innerHTML;

  const mkDel = (text: string) => {
    const el = document.createElement("del");
    el.className = "mdx";
    el.textContent = text;
    return el;
  };
  // removals that fall in structural whitespace move to the text next to it
  for (const d of dels) {
    for (let guard = 0; guard < spans.length; guard++) {
      const k = spans.findIndex((x) => (d.before ? d.at >= x.start && d.at < x.end : d.at > x.start && d.at <= x.end));
      if (k < 0 || !spans[k].skip) break;
      if (d.before) d.at = spans[k].end;
      else d.at = spans[k].start;
      if (d.at === 0) break;
    }
  }
  const done = new Set<Removal>();
  spans.forEach(({ node, start, end, skip }, idx) => {
    if (skip) return;
    const first = idx === 0;
    const mine = dels.filter((d) => !done.has(d) && (d.before ? d.at >= start && d.at < end : (d.at > start && d.at <= end) || (first && d.at === 0)));
    const cuts = new Set<number>([start, end]);
    for (const [s, e] of ins) if (e > start && s < end) (cuts.add(Math.max(s, start)), cuts.add(Math.min(e, end)));
    for (const d of mine) cuts.add(Math.min(Math.max(d.at, start), end));
    const covered = ins.some(([s, e]) => s <= start && e >= end && end > start);
    if (cuts.size === 2 && !mine.length && !covered) return;
    const sorted = [...cuts].sort((x, y) => x - y);
    const frag = document.createDocumentFragment();
    const put = (at: number, before: boolean) => {
      for (const d of mine)
        if (!done.has(d) && d.at === at && (d.before === before || (first && at === 0 && before))) {
          done.add(d);
          if (before) frag.append(mkDel(d.text), " ");
          else frag.append(" ", mkDel(d.text));
        }
    };
    for (let i = 0; i < sorted.length - 1; i++) {
      const s0 = sorted[i];
      const e0 = sorted[i + 1];
      put(s0, true);
      if (e0 > s0) {
        const text = node.data.slice(s0 - start, e0 - start);
        if (ins.some(([x, y]) => s0 >= x && e0 <= y)) {
          const el = document.createElement("ins");
          el.className = "mdx";
          el.textContent = text;
          frag.append(el);
        } else frag.append(text);
      }
      put(e0, false);
    }
    node.replaceWith(frag);
  });
  // removals no text node could take (e.g. a removed last word): at the end
  const left = dels.filter((d) => !done.has(d));
  if (left.length) {
    const last = nodes[nodes.length - 1]?.parentElement ?? newRoot;
    for (const d of left) last.append(" ", mkDel(d.text));
  }
  return newRoot.innerHTML;
}

export interface DocContext {
  /** the Markdown file's path in the repository */
  path: string;
  /** an image's URL from its path in the repository (null: leave it) */
  image: (repoPath: string) => string;
}

/** `%`-decoding that leaves a malformed escape (`50%.png`) as it is. */
function safeDecode(s: string): string {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}

/** Resolve a link in a document to a path in the repository, or null for external links and anchors. */
export function repoPath(doc: string, href: string): string | null {
  if (!href || href.startsWith("#") || /^[a-z][a-z0-9+.-]*:/i.test(href) || href.startsWith("//")) return null;
  const clean = href.split(/[?#]/)[0];
  if (!clean) return null;
  const parts = (clean.startsWith("/") ? clean.slice(1) : [...doc.split("/").slice(0, -1), clean].join("/")).split("/");
  const out: string[] = [];
  for (const p of parts) {
    if (!p || p === ".") continue;
    if (p === "..") {
      if (!out.length) return null;
      out.pop();
    } else out.push(safeDecode(p));
  }
  return out.join("/") || null;
}

/** The final HTML of a block: images from the repository, then sanitised again. */
export function finishHtml(html: string, ctx: DocContext): string {
  const root = parse(html);
  root.querySelectorAll("img[src]").forEach((img) => {
    const p = repoPath(ctx.path, img.getAttribute("src") ?? "");
    if (p) img.setAttribute("src", ctx.image(p));
    img.setAttribute("loading", "lazy");
  });
  return purify(root.innerHTML);
}

/** GitHub's anchor for a heading. */
export function slug(text: string): string {
  return text
    .trim()
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s_-]/gu, "")
    .replace(/\s/g, "-");
}
