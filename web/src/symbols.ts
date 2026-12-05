// Go to definition and find usages (g d, g r, Ctrl/⌘-click): a name (the selection, the word clicked, or one of the
// names on the cursor line) looked up in the revision on screen (server/symbols.ts), and gone to; g b goes back.

import { api } from "./api";
import { getState, setState, toast } from "./store";
import { currentFile, gotoFile, isLine, nav, openFile, setCursor } from "./nav";
import type { SymbolHit } from "../../server/symbols";

/** Words that are never what you mean to look up (keywords of the usual languages, and a few builtins). */
const KEYWORDS = new Set(
  (
    "if else elif for while do return break continue switch case default try catch except finally raise throw throws " +
    "def class struct union enum interface type typedef typename template namespace using import from as export module " +
    "package public private protected static const constexpr consteval constinit final override virtual inline extern " +
    "async await yield lambda function fn func let var mut val new delete this self super cls true false True False " +
    "None null nullptr nil undefined void int float double char bool long short unsigned signed auto in is not and or " +
    "with pass global nonlocal del assert sizeof typeof instanceof keyof readonly declare abstract implements extends " +
    "impl trait pub crate mod use where match loop go defer chan select range struct goto volatile register " +
    "noexcept explicit friend operator mutable decltype static_assert alignas alignof co_await co_return co_yield " +
    "define include pragma ifdef ifndef endif undef " +
    // Haskell
    "of then data newtype deriving qualified hiding instance infix infixl infixr forall family mdo proc " +
    // Lean
    "theorem lemma abbrev structure inductive section end open variable universe fun by have show at calc mutual " +
    "attribute noncomputable partial unsafe sorry axiom opaque Type Prop Sort"
  ).split(" "),
);

/** How names are written in a file's language: Haskell and Lean have primes (foldl'); Lean's end in ! or ? too. */
type Syntax = "hs" | "lean" | "other";
function syntaxOf(path: string | null | undefined): Syntax {
  const ext = (path ?? "").split(".").pop()?.toLowerCase();
  return ext === "hs" ? "hs" : ext === "lean" ? "lean" : "other";
}
const NAME: Record<Syntax, RegExp> = {
  hs: /[\p{L}_][\p{L}\p{N}_']*/gu,
  lean: /[\p{L}_][\p{L}\p{N}_']*[!?]?/gu,
  other: /[\p{L}_$][\p{L}\p{N}_$]*/gu,
};
const NAME_CHAR: Record<Syntax, RegExp> = { hs: /[\p{L}\p{N}_']/u, lean: /[\p{L}\p{N}_'!?]/u, other: /[\p{L}\p{N}_$]/u };

/** A name that can be looked up (server/symbols.ts takes the same). */
export function isName(s: string): boolean {
  return /^[\p{L}_$][\p{L}\p{N}_$']{0,99}[!?]?$/u.test(s) && !KEYWORDS.has(s);
}

/** The names on a line of code, in order: not in its strings or comments, not keywords, each once. */
export function namesOn(text: string, path?: string | null): string[] {
  const syntax = syntaxOf(path);
  let code: string;
  if (syntax === "other") {
    code = text.replace(/(["'`])(?:\\.|(?!\1).)*\1/g, " ").replace(/\/\/.*$|\/\*.*?\*\//g, " ");
    // a # comment (Python, shell, Ruby), not a C preprocessor line
    if (!/^\s*#\s*(define|include|if|ifdef|ifndef|elif|else|endif|pragma|undef|error)\b/.test(code)) code = code.replace(/#.*$/, " ");
  } else {
    // strings (with Lean's s! / m! / f! before them), Haskell's character literals (a quote after a name is a prime),
    // -- and {- -} or /- -/ comments
    code = text
      .replace(/(?:\b[smf]!)?"(?:\\.|[^"\\])*"/g, " ")
      .replace(/(?<![\p{L}\p{N}_'])'(?:\\.|[^'\\])'/gu, " ")
      .replace(/\{-.*?-\}|\/-.*?-\//g, " ")
      .replace(/--.*$/, " ");
  }
  const out: string[] = [];
  for (const m of code.matchAll(NAME[syntax])) if (!KEYWORDS.has(m[0]) && !out.includes(m[0])) out.push(m[0]);
  return out;
}

/** The line under the cursor (either side of the diff): its text, and its file. */
function cursorLine(): { text: string; path: string } | null {
  const s = getState();
  const i = s.cursor ? nav.index.get(s.cursor) : undefined;
  const r = i !== undefined ? nav.rows[i] : undefined;
  if (!isLine(r)) return null;
  const d = s.details.get(r.path);
  const sha = r.kind === "del" ? d?.oldBlob : d?.newBlob;
  const text = sha && s.blobs.get(sha)?.[(r.kind === "del" ? r.o : r.n) - 1];
  return text != null ? { text, path: r.path } : null;
}

/** The word at a point on the page (a Ctrl/⌘-click on a line of `path`), if it is a name. */
export function nameAt(x: number, y: number, path?: string | null): string | null {
  const char = NAME_CHAR[syntaxOf(path)];
  const doc = document as Document & { caretPositionFromPoint?: (x: number, y: number) => { offsetNode: Node; offset: number } | null };
  let node: Node | null = null;
  let offset = 0;
  const pos = doc.caretPositionFromPoint?.(x, y);
  if (pos) [node, offset] = [pos.offsetNode, pos.offset];
  else {
    const range = document.caretRangeFromPoint?.(x, y);
    if (range) [node, offset] = [range.startContainer, range.startOffset];
  }
  if (!node || node.nodeType !== Node.TEXT_NODE) return null;
  const text = node.textContent ?? "";
  // (by code point: a name can be in any script)
  const chars = [...text];
  let end = [...text.slice(0, offset)].length;
  let start = end;
  while (start > 0 && char.test(chars[start - 1])) start--;
  while (end < chars.length && char.test(chars[end])) end++;
  const w = chars.slice(start, end).join("");
  return isName(w) ? w : null;
}

/** g d / g r: the selected name, the only name on the cursor line, or a choice of the line's names. */
export function startSymbol(want: "def" | "uses") {
  const picked = window.getSelection()?.toString().trim() ?? "";
  if (isName(picked)) return void lookup(picked, want, true);
  const line = cursorLine();
  const names = line ? namesOn(line.text, line.path) : [];
  if (names.length === 1) return void lookup(names[0], want, true);
  setState({ palette: { open: true, mode: "symbol", query: "", symbol: { want, names } } });
}

/**
 * Look a name up. Going to its definition when there is exactly one (and `direct`; a declaration of it besides, such
 * as a C++ prototype or a Haskell type signature, doesn't count), else listing what was found in the palette: the
 * definitions, and the usages (for g r, or when no definition was found).
 */
export async function lookup(name: string, want: "def" | "uses", direct: boolean) {
  const s = getState();
  if (!s.reviewId) return;
  const from = currentFile() ?? undefined;
  const token = ++lookups;
  // the palette shows it is looking only if that takes a moment (a jump straight to the definition doesn't flash it)
  let shown = s.palette.open;
  const showing = window.setTimeout(() => {
    if (token !== lookups) return;
    shown = true;
    setState({ palette: { open: true, mode: "symbol", query: "", symbol: { want, name } } });
  }, 150);
  try {
    const result = await api.symbol(s.reviewId, s.rev, name, from);
    clearTimeout(showing);
    // (superseded by another lookup, or the palette was closed meanwhile: Esc means never mind)
    if (token !== lookups || (shown && !getState().palette.open)) return;
    const defs = result.definitions.filter((h) => h.kind === "definition");
    const only = defs.length === 1 ? defs[0] : !defs.length && result.definitions.length === 1 ? result.definitions[0] : null;
    if (direct && want === "def" && only) {
      setState({ palette: { ...getState().palette, open: false } });
      return goToHit(only);
    }
    setState({ palette: { open: true, mode: "symbol", query: "", symbol: { want, name, result } } });
  } catch (e) {
    clearTimeout(showing);
    if (token !== lookups || (shown && !getState().palette.open)) return;
    setState({ palette: { ...getState().palette, open: false } });
    toast(`Looking up ${name} failed: ${(e as Error).message}`, "error");
  }
}
let lookups = 0;

// Where g b goes back to: the cursor before each jump to a definition or a usage.
const jumps: string[] = [];

export function goToHit(h: Pick<SymbolHit, "path" | "line">) {
  const c = getState().cursor;
  if (c && jumps[jumps.length - 1] !== c) {
    jumps.push(c);
    if (jumps.length > 100) jumps.shift();
  }
  // (one outside the change set opens its file to read)
  openFile(h.path);
  gotoFile(h.path, h.line);
}

export function jumpBack() {
  const k = jumps.pop();
  if (!k) return toast("Nothing to go back to: g b returns from a definition or a usage you went to.", "info");
  const i = nav.index.get(k);
  if (i !== undefined) return setCursor(i, { align: "center" });
  // (the file was put away since: open it again) — a line's key is <path>|<a, c or d>|<line>
  const m = /^(.*)\|([acd])\|(\d+)$/.exec(k);
  const path = m ? m[1] : k.slice(0, k.lastIndexOf("|"));
  openFile(path);
  gotoFile(path, m ? Number(m[3]) : undefined, m?.[2] === "d" ? "base" : "head");
}
