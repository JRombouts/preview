// Agent output is untrusted: Markdown is rendered with marked, sanitised with DOMPurify, and Mermaid diagrams
// are rendered with securityLevel "strict". `path:line` references become links into the diff.

import { useEffect, useMemo, useRef } from "react";
import { marked } from "marked";
import DOMPurify from "dompurify";
import { gotoFile } from "../nav";
import { getState } from "../store";

marked.setOptions({ gfm: true, breaks: false });

let mermaidP: Promise<typeof import("mermaid").default> | null = null;
let mermaidTheme: string | null = null;
function getMermaid() {
  const dark =
    document.documentElement.dataset.theme === "dark" || (!document.documentElement.dataset.theme && matchMedia("(prefers-color-scheme: dark)").matches);
  const theme = dark ? "dark" : "default";
  if (!mermaidP) mermaidP = import("mermaid").then((m) => m.default);
  return mermaidP.then((m) => {
    if (mermaidTheme !== theme) {
      m.initialize({ startOnLoad: false, securityLevel: "strict", theme, fontFamily: "inherit" });
      mermaidTheme = theme;
    }
    return m;
  });
}

let mid = 0;
const REF = /^([\w@.\-/]+\.[\w]+|[\w@.\-]+\/[\w@.\-/]+):(\d+)(?:-(\d+))?$/;

/** `breaks`: a newline is a line break, as in GitHub comments (not in Markdown files). */
export function Markdown({ text, breaks = false }: { text: string; breaks?: boolean }) {
  const html = useMemo(() => {
    const raw = marked.parse(text, { async: false, breaks }) as string;
    return DOMPurify.sanitize(raw, { ADD_ATTR: ["target"] });
  }, [text, breaks]);
  return <MarkdownHtml html={html} />;
}

/**
 * Sanitised HTML rendered from Markdown, with `path:line` references made links and Mermaid diagrams drawn.
 * `onLink` handles links (default: open in a new tab).
 */
export function MarkdownHtml({ html, className = "md", onLink }: { html: string; className?: string; onLink?: (a: HTMLAnchorElement) => void }) {
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    // path:line references inside inline code
    const files = new Set(getState().files.map((f) => f.path));
    el.querySelectorAll("code").forEach((c) => {
      if (c.parentElement?.tagName === "PRE") return;
      const m = REF.exec(c.textContent?.trim() ?? "");
      if (!m) return;
      let path = m[1].replace(/^\.\//, "");
      if (!files.has(path)) {
        const hit = [...files].find((f) => f.endsWith("/" + path));
        if (hit) path = hit;
      }
      c.classList.add("ref");
      c.setAttribute("title", files.has(path) ? `Go to ${path}:${m[2]}` : `${path} is not part of this change`);
      c.addEventListener("click", () => gotoFile(path, Number(m[2])));
    });
    el.querySelectorAll<HTMLAnchorElement>("a[href]").forEach((a) => {
      if (onLink) return onLink(a);
      a.setAttribute("target", "_blank");
      a.setAttribute("rel", "noreferrer noopener");
    });
    // mermaid
    const blocks = el.querySelectorAll("pre > code.language-mermaid");
    if (!blocks.length) return;
    let cancelled = false;
    void getMermaid().then(async (mermaid) => {
      for (const b of Array.from(blocks)) {
        if (cancelled) return;
        const src = b.textContent ?? "";
        const pre = b.parentElement!;
        try {
          const { svg } = await mermaid.render(`mmd-${++mid}`, src);
          const div = document.createElement("div");
          div.className = "mermaid";
          div.innerHTML = String(
            DOMPurify.sanitize(svg, {
              USE_PROFILES: { svg: true, svgFilters: true, html: true },
              ADD_TAGS: ["foreignObject"],
              HTML_INTEGRATION_POINTS: { foreignobject: true },
            } as never),
          );
          const toggle = document.createElement("button");
          toggle.className = "mini";
          toggle.textContent = "source";
          toggle.onclick = () => pre.classList.toggle("show");
          div.appendChild(toggle);
          pre.classList.add("mermaid-src");
          pre.before(div);
        } catch (err) {
          pre.classList.add("mermaid-error");
          pre.setAttribute("title", String(err));
        }
      }
    });
    return () => {
      cancelled = true;
    };
  }, [html, onLink]);

  return <div ref={ref} className={className} dangerouslySetInnerHTML={{ __html: html }} />;
}
