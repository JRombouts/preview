// Main-thread side of the highlighter: request tokens per blob, cache them, and maintain palette CSS.

type Listener = () => void;

const tokens = new Map<string, number[][] | null>();
const requested = new Set<string>();
const listeners = new Set<Listener>();
let worker: Worker | null = null;
let styleEl: HTMLStyleElement | null = null;
let version = 0;

function ensureWorker() {
  if (worker) return worker;
  worker = new Worker(new URL("./highlight.worker.ts", import.meta.url), { type: "module" });
  styleEl = document.createElement("style");
  document.head.appendChild(styleEl);
  worker.onmessage = (e: MessageEvent<{ sha: string; lines: number[][] | null; palette?: [string, string, number][]; paletteStart?: number }>) => {
    const { sha, lines, palette, paletteStart } = e.data;
    if (palette?.length && styleEl) {
      let css = "";
      palette.forEach(([l, d, style], i) => {
        const idx = (paletteStart ?? 0) + i;
        const fs = style & 1 ? "font-style:italic;" : "";
        const fw = style & 2 ? "font-weight:600;" : "";
        css += `.k${idx}{color:${l || "inherit"};${fs}${fw}}\n:root[data-theme="dark"] .k${idx}{color:${d || "inherit"}}\n@media (prefers-color-scheme: dark){:root:not([data-theme="light"]) .k${idx}{color:${d || "inherit"}}}\n`;
      });
      styleEl.appendChild(document.createTextNode(css));
    }
    tokens.set(sha, lines);
    version++;
    schedule();
  };
  return worker;
}

let scheduled = false;
function schedule() {
  if (scheduled) return;
  scheduled = true;
  requestAnimationFrame(() => {
    scheduled = false;
    for (const l of listeners) l();
  });
}

export function requestHighlight(sha: string, path: string, lines: string[]) {
  if (requested.has(sha)) return;
  requested.add(sha);
  ensureWorker().postMessage({ sha, path, text: lines.join("\n") });
}

export function getTokens(sha: string | null | undefined): number[][] | null | undefined {
  return sha ? tokens.get(sha) : undefined;
}

export function onHighlight(l: Listener): () => void {
  listeners.add(l);
  return () => listeners.delete(l);
}

export function highlightVersion() {
  return version;
}
