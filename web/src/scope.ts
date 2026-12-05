// Where a line of code lives: the enclosing class / function / section, shown on a collapsed "unchanged lines"
// row so a change still reads in context (what git puts after `@@ … @@`, but nested: `class A › def fit`).
//
// Heuristic, per language family, and deliberately conservative: no label beats a wrong one.
//   * code (Python, brace languages, Haskell, Lean), YAML and JSON: walk up from the line; every line indented less
//     than everything seen so far is an enclosing block, and the ones that look like definitions are the scope
//     (in Lean, inside the namespaces and sections still open, which are not indented);
//   * Markdown: the heading chain (outside code fences);
//   * TOML / INI / systemd units: the nearest [section].

export type Family = "py" | "brace" | "hs" | "lean" | "css" | "yaml" | "json" | "md" | "ini";

const FAMILY: Record<string, Family> = {};
const fam = (f: Family, exts: string) => exts.split(" ").forEach((e) => (FAMILY[e] = f));
fam("py", "py pyi pyx");
fam(
  "brace",
  "ts tsx js jsx mjs cjs mts cts c h cc cpp cxx hh hpp hxx cu cuh m mm java kt kts scala sc swift go rs cs dart php zig proto groovy gradle sh bash zsh",
);
fam("hs", "hs");
fam("lean", "lean");
fam("css", "css scss less");
fam("yaml", "yml yaml");
fam("json", "json jsonc json5");
fam("md", "md mdx markdown");
fam("ini", "toml ini cfg service socket timer");

export function familyOf(path: string): Family | null {
  const name = path.split("/").pop() ?? "";
  const ext = name.includes(".") ? name.split(".").pop()!.toLowerCase() : "";
  return FAMILY[ext] ?? null;
}

function indentOf(s: string): number {
  let n = 0;
  for (const ch of s) {
    if (ch === " ") n++;
    else if (ch === "\t") n += 4;
    else break;
  }
  return n;
}

/** Lines that say nothing about nesting: comments, preprocessor lines, C++ access labels. */
function isNoise(f: Family, t: string): boolean {
  // comments: -- and {- -} (Haskell, with its {-# pragmas #-}), /- -/ (Lean)
  if (f === "hs" || f === "lean") return /^(--|\{-|-\}|\/-|-\/|#)/.test(t);
  if (t.startsWith("#")) return f !== "md"; // comments (py, sh, yaml, toml) and the C preprocessor
  if (f === "yaml" || f === "py" || f === "ini") return false;
  if (t.startsWith("//") || t.startsWith("/*") || t.startsWith("*") || t.startsWith("<!--")) return true;
  return f === "brace" && /^(public|private|protected|signals|slots|Q_SLOTS|Q_SIGNALS)\s*:/.test(t);
}

/** Lines that close (or only open) a bracket: `) -> int:`, `} else {`, a lone `{` — they don't start a scope. */
const isCloser = (t: string) => /^[)\]}]/.test(t) || t === "{" || t === "[";

const CONTROL = new Set(
  "if else elif for foreach while do switch case default catch try finally with using lock synchronized return throw await yield unless until loop select defer go match when guard".split(
    " ",
  ),
);
const KEYWORD_DEF =
  /^(?:(?:export|default|declare|abstract|public|private|protected|internal|static|final|open|override|sealed|data|inline|async|unsafe|virtual|pub(?:\([^)]*\))?|extern(?:\s+"[^"]*")?)\s+)*(?:function\*?|class|interface|enum|namespace|module|struct|union|trait|impl|mod|fn|func|fun|object|record|protocol|extension)\b/;
const TYPE_DEF = /^(?:export\s+)?(?:declare\s+)?type\s+\w+(?:<[^>]*>)?\s*=|^type\s+\w+\s+(?:struct|interface)\b/;
/** What may follow a parameter list before the `{`: C++ qualifiers, `-> T`, `: T` (TS), `throws …` (Java). */
const AFTER_PARAMS = /(?:\)|=>)\s*(?:(?:const|noexcept|override|final|mutable)\s*)*(?:(?:->|:)\s*[^{]+?|throws\s+[\w., ]+)?\s*$/;

function stripTrailingComment(t: string): string {
  const i = t.lastIndexOf("//");
  return i > 0 && !/["'`]/.test(t.slice(i)) ? t.slice(0, i).trimEnd() : t;
}

/** The statement starting at line i (1-based), joined while its parentheses are open (multi-line signatures). */
function statementAt(lines: string[], i: number): { text: string; end: number } {
  let text = lines[i - 1].trim();
  let end = i;
  const open = (s: string) => (s.match(/\(/g)?.length ?? 0) - (s.match(/\)/g)?.length ?? 0);
  let depth = text.endsWith("{") ? 0 : open(text); // `foo(() => {` opens a body, not a signature
  while (depth > 0 && end < lines.length && end - i < 12) {
    const next = lines[end].trim();
    end++;
    text += " " + next;
    depth += open(next);
  }
  return { text: stripTrailingComment(text), end };
}

function isDefinition(f: Family, lines: string[], i: number): boolean {
  const raw = lines[i - 1].trim();
  switch (f) {
    case "py":
      return /^(?:async\s+)?def\s+\w|^class\s+\w/.test(raw);
    case "yaml":
      return /^(?:-\s+)?[^\s#:'"][^:#]*:(?:\s|$)|^(?:-\s+)?(["'])[^"']+\1\s*:(?:\s|$)/.test(raw);
    case "json":
      return /^"[^"]*"\s*:\s*[[{]/.test(raw);
    case "css":
      return /\{\s*$/.test(raw);
    case "hs": {
      // declarations; a function's equation: at the left margin always, indented (a where-bound helper, a method in
      // an instance) when it has its = on the line; never a type signature (it stands above its equations)
      if (/^(data|newtype|type|class|instance|pattern)\b/.test(raw)) return true;
      if (!/^[a-z_][\w']*/.test(raw) || HS_KEYWORD.test(raw) || /^[a-z_][\w']*(\s*,\s*[a-z_][\w']*)*\s*::/.test(raw)) return false;
      return indentOf(lines[i - 1]) === 0 || /[^=<>/:!|\\]=(?![=>])/.test(raw);
    }
    case "lean":
      return LEAN_DEF.test(raw);
    case "brace": {
      const { text, end } = statementAt(lines, i);
      if (text.endsWith(";")) return false;
      if (KEYWORD_DEF.test(text) || TYPE_DEF.test(text)) return true;
      let body = text;
      if (body.endsWith("{")) body = body.slice(0, -1).trimEnd();
      else {
        // Allman style: the brace on a line of its own
        let k = end;
        while (k < lines.length && !lines[k].trim()) k++;
        if (lines[k]?.trim() !== "{") return false;
      }
      const first = /^[A-Za-z_$][\w$]*/.exec(body)?.[0];
      if (!first || CONTROL.has(first) || !body.includes("(")) return false;
      return AFTER_PARAMS.test(body);
    }
    default:
      return false;
  }
}

const HS_KEYWORD = /^(let|in|where|if|then|else|case|of|do|module|import|deriving|infixl?|infixr|default|foreign)\b/;
const LEAN_DEF =
  /^(@\[.*?\]\s*)*((private|protected|public|noncomputable|partial|unsafe|nonrec|scoped|local)\s+)*(def|theorem|lemma|abbrev|instance|structure|class|inductive|axiom|opaque|example|macro_rules|macro|syntax|elab_rules|elab|notation|mutual)\b/;

const leanCache = new WeakMap<string[], { open: Int32Array; parent: Map<number, number> }>();
/**
 * Lean's namespaces and sections, which are not indented: for each line, the innermost one still open after it
 * (0: none), and for each of those the one around it.
 */
function leanBlocks(lines: string[]) {
  let b = leanCache.get(lines);
  if (b) return b;
  b = { open: new Int32Array(lines.length + 1), parent: new Map() };
  const stack: number[] = [];
  for (let i = 1; i <= lines.length; i++) {
    const t = lines[i - 1].trim();
    if (/^((noncomputable|private|public)\s+)*(namespace|section)\b/.test(t)) {
      b.parent.set(i, stack[stack.length - 1] ?? 0);
      stack.push(i);
    } else if (/^end\b/.test(t) && stack.length) stack.pop();
    b.open[i] = stack[stack.length - 1] ?? 0;
  }
  leanCache.set(lines, b);
  return b;
}

const headingCache = new WeakMap<string[], Int8Array>();
/** Markdown heading level per line (0 = not a heading), ignoring `#` lines inside fenced code. */
function headings(lines: string[]): Int8Array {
  let h = headingCache.get(lines);
  if (h) return h;
  h = new Int8Array(lines.length + 1);
  let fence: string | null = null;
  for (let i = 0; i < lines.length; i++) {
    const t = lines[i];
    const m = /^ {0,3}(`{3,}|~{3,})/.exec(t);
    if (m) {
      if (!fence) fence = m[1][0].repeat(m[1].length);
      else if (m[1].startsWith(fence)) fence = null;
      continue;
    }
    if (fence) continue;
    const hm = /^ {0,3}(#{1,6})\s+\S/.exec(t);
    if (hm) h[i + 1] = hm[1].length;
  }
  headingCache.set(lines, h);
  return h;
}

/**
 * Enclosing scopes of line `target` (1-based), outermost first, as line numbers in `lines`. `gone` are lines
 * that stood right before `target` and no longer exist (a deletion): their indentation, when they have any to
 * go by, stands for the target's.
 */
export function scopeAt(lines: string[], f: Family, target: number, gone: string[] = []): number[] {
  if (f === "lean") {
    // the namespaces and sections open there, then the definitions by indentation
    const { open, parent } = leanBlocks(lines);
    const blocks: number[] = [];
    for (let b = open[Math.min(target - 1, lines.length)] ?? 0; b; b = parent.get(b) ?? 0) blocks.unshift(b);
    return [...blocks, ...nested(lines, f, target, gone)];
  }
  return nested(lines, f, target, gone);
}

function nested(lines: string[], f: Family, target: number, gone: string[]): number[] {
  if (f === "md") {
    const h = headings(lines);
    let level = !gone.length && h[target] ? h[target] : 7;
    const out: number[] = [];
    for (let i = Math.min(target - 1, lines.length); i >= 1 && level > 1; i--)
      if (h[i] && h[i] < level) {
        out.push(i);
        level = h[i];
      }
    return out.reverse();
  }
  if (f === "ini") {
    for (let i = Math.min(target - 1, lines.length); i >= 1; i--) if (/^\s*\[\[?[^\]]+\]\]?\s*$/.test(lines[i - 1])) return [i];
    return [];
  }

  // The indentation the target sits at: that of the first line from there that is code. Blank lines, comments
  // and closers say nothing: a change that starts with `}` usually ends one function and starts the next.
  const ix = indexOf(lines, f);
  let cur = -1;
  const g = gone.find((s) => isCode(f, s));
  if (g !== undefined) cur = indentOf(g);
  for (let k = target; cur < 0 && k <= lines.length && k < target + 20; k++) if (ix.code[k]) cur = ix.indent[k];
  if (cur < 0) return [];

  // The nearest code line above, then up the chain of less-indented lines.
  let i = Math.min(target - 1, lines.length);
  while (i >= 1 && !ix.code[i]) i--;
  while (i >= 1 && ix.indent[i] >= cur) i = ix.up[i];
  const out: number[] = [];
  for (; i >= 1; i = ix.up[i]) {
    if (ix.def[i] === 0) ix.def[i] = isDefinition(f, lines, i) ? 1 : 2;
    if (ix.def[i] === 1) out.push(i);
  }
  return out.reverse();
}

function isCode(f: Family, s: string): boolean {
  const t = s.trim();
  return !!t && !isNoise(f, t) && !isCloser(t);
}

interface Index {
  code: Uint8Array;
  indent: Int32Array;
  /** the nearest code line above with less indentation (0: none) */
  up: Int32Array;
  /** 0 unknown, 1 a definition, 2 not */
  def: Uint8Array;
}
const indexCache = new WeakMap<string[], Map<Family, Index>>();

/** Per version of a file, once: a gap's scope is then a walk up its nesting, not up the file. */
function indexOf(lines: string[], f: Family): Index {
  let byFam = indexCache.get(lines);
  if (!byFam) indexCache.set(lines, (byFam = new Map()));
  let ix = byFam.get(f);
  if (ix) return ix;
  const n = lines.length;
  ix = { code: new Uint8Array(n + 1), indent: new Int32Array(n + 1), up: new Int32Array(n + 1), def: new Uint8Array(n + 1) };
  const stack: number[] = [];
  for (let i = 1; i <= n; i++) {
    if (!isCode(f, lines[i - 1])) continue;
    const d = indentOf(lines[i - 1]);
    ix.code[i] = 1;
    ix.indent[i] = d;
    while (stack.length && ix.indent[stack[stack.length - 1]] >= d) stack.pop();
    ix.up[i] = stack.length ? stack[stack.length - 1] : 0;
    stack.push(i);
  }
  byFam.set(f, ix);
  return ix;
}
