/// <reference lib="webworker" />
// Syntax highlighting off the main thread. Tokens are sent back as compact [length, classIndex, ...] arrays per
// line; colours live in a shared palette that the main thread turns into CSS classes (light + dark).

import { bundledLanguagesInfo, createHighlighter, createJavaScriptRegexEngine, type Highlighter } from "shiki";

let hl: Promise<Highlighter> | null = null;
function highlighter() {
  if (!hl) hl = createHighlighter({ themes: ["github-light", "github-dark"], langs: [], engine: createJavaScriptRegexEngine({ forgiving: true }) });
  return hl;
}

const byExt = new Map<string, string>();
for (const l of bundledLanguagesInfo) {
  byExt.set(l.id, l.id);
  for (const a of l.aliases ?? []) if (!byExt.has(a)) byExt.set(a, l.id);
}
const EXTRA: Record<string, string> = {
  mjs: "javascript",
  cjs: "javascript",
  mts: "typescript",
  cts: "typescript",
  h: "c",
  hh: "cpp",
  hpp: "cpp",
  cc: "cpp",
  cxx: "cpp",
  yml: "yaml",
  md: "markdown",
  mdx: "mdx",
  sh: "bash",
  zsh: "bash",
  bash: "bash",
  rs: "rust",
  kt: "kotlin",
  kts: "kotlin",
  py: "python",
  pyi: "python",
  rb: "ruby",
  ex: "elixir",
  exs: "elixir",
  tf: "hcl",
  hcl: "hcl",
  proto: "proto",
  gql: "graphql",
  graphql: "graphql",
  vue: "vue",
  svelte: "svelte",
  astro: "astro",
  sql: "sql",
  toml: "toml",
  ini: "ini",
  lock: "json",
  jsonc: "jsonc",
  json5: "json5",
  zig: "zig",
  nix: "nix",
  lua: "lua",
  dart: "dart",
  scala: "scala",
  sc: "scala",
  cs: "csharp",
  fs: "fsharp",
  ml: "ocaml",
  hs: "haskell",
  erl: "erlang",
  clj: "clojure",
  jl: "julia",
  r: "r",
  m: "objective-c",
  mm: "objective-cpp",
  swift: "swift",
  php: "php",
  pl: "perl",
  ps1: "powershell",
  css: "css",
  scss: "scss",
  less: "less",
  html: "html",
  htm: "html",
  xml: "xml",
  svg: "xml",
  cu: "cuda",
  cuh: "cuda",
};

export function langFor(path: string): string | null {
  const name = path.split("/").pop() ?? "";
  if (/^Dockerfile/i.test(name)) return "docker";
  if (/^Makefile$|\.mk$/.test(name)) return "make";
  if (/^CMakeLists\.txt$/.test(name)) return "cmake";
  const ext = name.includes(".") ? name.split(".").pop()!.toLowerCase() : "";
  return EXTRA[ext] ?? byExt.get(ext) ?? null;
}

const palette = new Map<string, number>();
let sentPalette = 0;
const paletteList: [string, string, number][] = [];

function cls(light: string | undefined, dark: string | undefined, style: number): number {
  const k = `${light}|${dark}|${style}`;
  let i = palette.get(k);
  if (i === undefined) {
    i = paletteList.length;
    palette.set(k, i);
    paletteList.push([light ?? "", dark ?? "", style]);
  }
  return i;
}

interface Req {
  sha: string;
  path: string;
  text: string;
}
const queue: Req[] = [];
let busy = false;

self.onmessage = (e: MessageEvent<Req>) => {
  // Newest requests first: they are what is on screen right now.
  queue.push(e.data);
  if (!busy) void pump();
};

async function pump() {
  busy = true;
  while (queue.length) {
    const r = queue.pop()!;
    try {
      const lines = await tokenize(r);
      const newPalette = paletteList.slice(sentPalette);
      sentPalette = paletteList.length;
      (self as unknown as Worker).postMessage({ sha: r.sha, lines, palette: newPalette, paletteStart: sentPalette - newPalette.length });
    } catch (err) {
      (self as unknown as Worker).postMessage({ sha: r.sha, lines: null, error: String(err) });
    }
  }
  busy = false;
}

async function tokenize(r: Req): Promise<number[][] | null> {
  const lang = langFor(r.path);
  if (!lang || r.text.length > 1_500_000) return null;
  const h = await highlighter();
  if (!h.getLoadedLanguages().includes(lang)) {
    try {
      await h.loadLanguage(lang as never);
    } catch {
      return null;
    }
  }
  const toks = h.codeToTokensWithThemes(r.text, { lang: lang as never, themes: { light: "github-light", dark: "github-dark" } });
  return toks.map((line) => {
    const out: number[] = [];
    for (const t of line) {
      const l = t.variants.light;
      const d = t.variants.dark;
      out.push(t.content.length, cls(l?.color, d?.color, l?.fontStyle ?? 0));
    }
    return out;
  });
}
