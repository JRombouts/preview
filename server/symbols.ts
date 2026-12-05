// Go to definition and find usages, by name. `git grep -w` finds where a name occurs in the revision on screen (its
// tree, like search); tree-sitter (grammars compiled to WebAssembly, so nothing native to build) tells what each
// occurrence is: a definition, a declaration, a call, an import, another use, or a mention in a comment or a string.
//
// It goes by name, not by type: for `item->price(…)` it can't know which of the classes defining `price` is meant, so it
// lists them all (the file you are in first). A language without a grammar here (Lean, Ruby, …), and code its
// grammar can't make sense of (C and C++ macros, mostly), fall back to patterns that recognise definition lines.
// The grammars come with @vscode/tree-sitter-wasm, except Haskell's: see server/grammars/README.md.

import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { Language, Node as SyntaxNode, Parser } from "@vscode/tree-sitter-wasm";
import { blobAt } from "./changeset.ts";
import { gitFor, LRU } from "./git.ts";
import { HttpError, changeSetFor, revision, type ReviewRow } from "./reviews.ts";
import { grep } from "./search.ts";

/** Lines of `git grep` kept: a name that common is listed in part (and says so). */
const MAX_LINES = 3000;
/** Bigger files are not parsed (generated code, mostly): their occurrences are classified by patterns. */
const MAX_PARSE_BYTES = 1_000_000;
/** Parsing stops after this long; the remaining files are classified by patterns. */
const PARSE_BUDGET_MS = 4000;

/** What an occurrence of the name is ("same": a further equation of a Haskell function already listed). */
type OccKind = "definition" | "declaration" | "call" | "use" | "import" | "text" | "same";

export interface SymbolHit {
  path: string;
  line: number;
  text: string;
  kind: OccKind;
  /** for a definition or declaration: function, method, class, type, variable, field, constant, macro, … */
  what?: string;
  /** the file is part of the change set */
  inChange: boolean;
  /** recognised by a pattern, not by parsing (no grammar for the language, or one that couldn't parse it) */
  approx?: boolean;
}

export interface SymbolResult {
  name: string;
  /** definitions, then declarations: the type-like ones first, then by nearness to where you are */
  definitions: SymbolHit[];
  /** calls, other uses and imports, by file (where you are first, then the change set, then the rest) */
  usages: SymbolHit[];
  /** occurrences only in comments and strings (not listed) */
  mentions: number;
  /** more occurrences than looked at */
  truncated: boolean;
}

// ---- languages ----------------------------------------------------------------------------------------------

interface Lang {
  grammar: string;
  /** the grammar is kept in server/grammars (not in @vscode/tree-sitter-wasm) */
  vendored?: boolean;
  /** node type → what it defines; its name is its `name` field, else the end of its declarator chain */
  defs: Record<string, string>;
  /** node types that only declare (a prototype, an interface or abstract method) */
  decls?: Record<string, string>;
  /** definitions that count only outside functions (elsewhere they are locals) */
  topOnly?: string[];
  /** a field other than `name` / `declarator` that holds the name */
  nameField?: Record<string, string>;
  /** a node type whose definitions inside are methods */
  classes: string[];
  /** call node type → the field holding what is called */
  calls: Record<string, string>;
  imports: string[];
  /** comments and strings (a mention there is not a use) … */
  text: string[];
  /** … unless inside one of these (an f-string's or a template's code) */
  code?: string[];
  /** the bodies of functions (a definition inside one is local) */
  local: string[];
  /** patterns for definition lines */
  family: Family;
}

type Family = "c" | "py" | "js" | "go" | "rust" | "java" | "hs" | "lean" | "ruby" | "other";

const JS: Omit<Lang, "grammar"> = {
  defs: {
    function_declaration: "function",
    generator_function_declaration: "function",
    class_declaration: "class",
    abstract_class_declaration: "class",
    class: "class",
    method_definition: "method",
    variable_declarator: "variable",
    public_field_definition: "field",
    field_definition: "field",
    interface_declaration: "type",
    type_alias_declaration: "type",
    enum_declaration: "type",
    internal_module: "namespace",
  },
  decls: { method_signature: "method", abstract_method_signature: "method", function_signature: "function", property_signature: "field" },
  topOnly: ["variable_declarator"],
  nameField: { field_definition: "property" },
  classes: ["class_body", "interface_body", "object_type"],
  calls: { call_expression: "function", new_expression: "constructor" },
  imports: ["import_statement"],
  text: ["comment", "string", "template_string", "regex"],
  code: ["template_substitution"],
  local: ["statement_block", "arrow_function", "class_static_block"],
  family: "js",
};

const LANGS: Record<string, Lang> = {
  python: {
    grammar: "tree-sitter-python.wasm",
    defs: { function_definition: "function", class_definition: "class", assignment: "variable" },
    topOnly: ["assignment"],
    nameField: { assignment: "left" },
    classes: ["class_definition"],
    calls: { call: "function" },
    imports: ["import_statement", "import_from_statement", "future_import_statement"],
    text: ["comment", "string"],
    code: ["interpolation"],
    local: ["function_definition", "lambda"],
    family: "py",
  },
  cpp: {
    grammar: "tree-sitter-cpp.wasm",
    defs: {
      function_definition: "function",
      class_specifier: "class",
      struct_specifier: "struct",
      union_specifier: "type",
      enum_specifier: "type",
      alias_declaration: "type",
      type_definition: "type",
      concept_definition: "type",
      preproc_def: "macro",
      preproc_function_def: "macro",
      namespace_definition: "namespace",
      enumerator: "constant",
      field_declaration: "field",
      declaration: "variable",
    },
    topOnly: ["declaration"],
    classes: ["field_declaration_list"],
    calls: { call_expression: "function" },
    imports: ["using_declaration"],
    text: ["comment", "string_literal", "raw_string_literal", "char_literal", "system_lib_string"],
    local: ["compound_statement", "lambda_expression"],
    family: "c",
  },
  javascript: { grammar: "tree-sitter-javascript.wasm", ...JS },
  typescript: { grammar: "tree-sitter-typescript.wasm", ...JS },
  tsx: { grammar: "tree-sitter-tsx.wasm", ...JS },
  go: {
    grammar: "tree-sitter-go.wasm",
    defs: {
      function_declaration: "function",
      method_declaration: "method",
      type_spec: "type",
      type_alias: "type",
      const_spec: "constant",
      var_spec: "variable",
      field_declaration: "field",
    },
    decls: { method_elem: "method", method_spec: "method" },
    topOnly: ["const_spec", "var_spec"],
    classes: [],
    calls: { call_expression: "function" },
    imports: ["import_declaration"],
    text: ["comment", "interpreted_string_literal", "raw_string_literal"],
    local: ["block"],
    family: "go",
  },
  rust: {
    grammar: "tree-sitter-rust.wasm",
    defs: {
      function_item: "function",
      struct_item: "type",
      enum_item: "type",
      union_item: "type",
      trait_item: "type",
      type_item: "type",
      const_item: "constant",
      static_item: "constant",
      mod_item: "module",
      macro_definition: "macro",
      enum_variant: "constant",
      field_declaration: "field",
    },
    decls: { function_signature_item: "function" },
    classes: ["impl_item", "trait_item"],
    calls: { call_expression: "function", macro_invocation: "macro" },
    imports: ["use_declaration"],
    text: ["line_comment", "block_comment", "string_literal", "raw_string_literal", "char_literal"],
    local: ["block"],
    family: "rust",
  },
  haskell: {
    grammar: "tree-sitter-haskell.wasm",
    vendored: true,
    defs: {
      function: "function",
      bind: "function",
      data_type: "type",
      newtype: "type",
      type_synomym: "type",
      type_family: "type",
      data_family: "type",
      class: "class",
      data_constructor: "constructor",
      gadt_constructor: "constructor",
      field: "field",
      pattern_synonym: "constructor",
    },
    // a type signature (in a class: a method's)
    decls: { signature: "function" },
    nameField: { data_constructor: "constructor" },
    classes: ["class_declarations", "instance_declarations"],
    calls: { apply: "function" },
    imports: ["import"],
    text: ["comment", "haddock", "string", "char", "pragma"],
    local: [],
    family: "hs",
  },
  java: {
    grammar: "tree-sitter-java.wasm",
    defs: {
      class_declaration: "class",
      interface_declaration: "type",
      enum_declaration: "type",
      record_declaration: "class",
      annotation_type_declaration: "type",
      method_declaration: "method",
      constructor_declaration: "method",
      field_declaration: "field",
      enum_constant: "constant",
    },
    classes: ["class_body", "interface_body", "enum_body"],
    calls: { method_invocation: "name", object_creation_expression: "type" },
    imports: ["import_declaration", "package_declaration"],
    text: ["line_comment", "block_comment", "string_literal", "text_block"],
    local: ["block", "constructor_body"],
    family: "java",
  },
};

const BY_EXT: Record<string, string> = {
  py: "python",
  pyi: "python",
  c: "cpp",
  h: "cpp",
  cc: "cpp",
  cpp: "cpp",
  cxx: "cpp",
  hh: "cpp",
  hpp: "cpp",
  hxx: "cpp",
  inl: "cpp",
  ipp: "cpp",
  cu: "cpp",
  cuh: "cpp",
  ino: "cpp",
  js: "javascript",
  mjs: "javascript",
  cjs: "javascript",
  jsx: "javascript",
  ts: "typescript",
  mts: "typescript",
  cts: "typescript",
  tsx: "tsx",
  go: "go",
  rs: "rust",
  java: "java",
  hs: "haskell",
};

/** Families for patterns, for languages without a grammar here too. */
const FAMILY_BY_EXT: Record<string, Family> = { lean: "lean", rb: "ruby", cs: "java", kt: "java", kts: "java", scala: "java", swift: "c", m: "c", mm: "c" };

function langOf(p: string): { lang: Lang | null; family: Family } {
  // a template of a source file (global_config.py.j2, version.h.in): the language it makes. Its template tags parse
  // as errors, where patterns take over.
  const name = (p.split("/").pop() ?? "").replace(/\.(j2|jinja2?|in|tmpl|tpl|template|mako|erb)$/i, "");
  const ext = (name.includes(".") ? (name.split(".").pop() ?? "") : "").toLowerCase();
  const lang = LANGS[BY_EXT[ext] ?? ""] ?? null;
  return { lang, family: lang?.family ?? FAMILY_BY_EXT[ext] ?? "other" };
}

// ---- parsing --------------------------------------------------------------------------------------------------

type TS = typeof import("@vscode/tree-sitter-wasm");
let runtime: Promise<TS> | null = null;
const parsers = new Map<string, Promise<Parser>>();

function treeSitter(): Promise<TS> {
  if (!runtime) {
    const require = createRequire(import.meta.url);
    const ts = require("@vscode/tree-sitter-wasm") as TS;
    const dir = path.dirname(require.resolve("@vscode/tree-sitter-wasm"));
    runtime = ts.Parser.init({ locateFile: (f: string) => path.join(dir, f) }).then(() => ts);
  }
  return runtime;
}

function parserFor(lang: Lang): Promise<Parser> {
  let p = parsers.get(lang.grammar);
  if (!p) {
    p = (async () => {
      const ts = await treeSitter();
      const dir = lang.vendored
        ? path.join(path.dirname(fileURLToPath(import.meta.url)), "grammars")
        : path.dirname(createRequire(import.meta.url).resolve("@vscode/tree-sitter-wasm"));
      const language: Language = await ts.Language.load(path.join(dir, lang.grammar));
      const parser = new ts.Parser();
      parser.setLanguage(language);
      return parser;
    })();
    parsers.set(lang.grammar, p);
  }
  return p;
}

/**
 * C and C++ attribute-like macros (`class SHOP_EXPORT Cart`, `SHOP_VARIANT int Cart<…>::total()`, a lone
 * `NAMESPACE_BEGIN(x)`) make the grammar give up on whole declarations. Blank them out (same length, so every
 * position stays where it was) before parsing.
 */
export function blankMacros(src: string, keep = ""): string {
  // (not the name being looked up: its own occurrences must stay)
  const blank = (m: string) => (keep && new RegExp(`\\b${keep}\\b`).test(m) ? m : m.replace(/[^\n]/g, " "));
  return (
    src
      // a line that is only a macro call: NAMESPACE_BEGIN(shop), SHOP_DECLARE_CLASS(), DECLARE_TYPE
      .replace(/^[ \t]*[A-Z][A-Z0-9_]{2,}[ \t]*(\([^()\n]*\))?[ \t]*;?[ \t]*$/gm, blank)
      // between class / struct and the name: class SHOP_EXPORT Cart
      .replace(/\b(class|struct|union)(\s+)((?:[A-Z][A-Z0-9_]{2,}\s+)+)(?=[A-Za-z_])/g, (_, kw: string, sp: string, macros: string) => kw + sp + blank(macros))
      // leading a declaration: SHOP_VARIANT int Cart<Float>::total(), SHOP_INLINE void f()
      .replace(/^([ \t]*)((?:[A-Z][A-Z0-9_]{2,}[ \t]+)+)(?=[A-Za-z_~])/gm, (_, ind: string, macros: string) => ind + blank(macros))
  );
}

// ---- classification ---------------------------------------------------------------------------------------------

interface Occ {
  line: number;
  kind: OccKind;
  what?: string;
  approx?: boolean;
}

const RANK: Record<OccKind, number> = { definition: 0, declaration: 1, call: 2, use: 3, import: 4, text: 5, same: 6 };

/** The node a definition names: its `name` field, else the end of its declarator chain (C, C++, Java). */
function nameOf(a: SyntaxNode, lang: Lang): { node: SyntaxNode | null; fn: boolean; qualified: boolean } {
  let cur: SyntaxNode | null = a;
  let fn = false;
  let qualified = false;
  for (let i = 0; cur && i < 10; i++) {
    const own = i === 0 ? lang.nameField?.[a.type] : undefined;
    const next: SyntaxNode | null = own ? cur.childForFieldName(own) : (cur.childForFieldName("name") ?? cur.childForFieldName("declarator"));
    if (!next) break;
    if (cur.type === "function_declarator") fn = true;
    if (cur.type === "qualified_identifier") qualified = true;
    cur = next;
  }
  return { node: cur === a ? null : cur, fn, qualified };
}

/** What a call calls: its callee, followed down to the last name (`a.b.c(…)` → `c`). */
function calleeOf(c: SyntaxNode | null): SyntaxNode | null {
  for (let i = 0; c && i < 8; i++) {
    const next =
      c.childForFieldName("property") ??
      c.childForFieldName("field") ??
      c.childForFieldName("attribute") ??
      c.childForFieldName("name") ??
      c.childForFieldName("id") ??
      c.childForFieldName("function");
    if (!next) return c;
    c = next;
  }
  return c;
}

function isLocal(a: SyntaxNode, lang: Lang): boolean {
  for (let p = a.parent; p; p = p.parent) if (lang.local.includes(p.type)) return true;
  return false;
}

function inClass(a: SyntaxNode, lang: Lang): boolean {
  for (let p = a.parent; p; p = p.parent) {
    if (lang.classes.includes(p.type)) return true;
    if (lang.local.includes(p.type)) return false;
  }
  return false;
}

/** What the occurrence at this node is; null when the tree can't tell (an error around it): patterns decide. */
function classifyNode(n: SyntaxNode, lang: Lang): Omit<Occ, "line"> | null {
  let code = false;
  let error = false;
  for (let a: SyntaxNode | null = n, depth = 0; a && depth < 40; a = a.parent, depth++) {
    const t = a.type;
    if (t === "ERROR") error = true;
    if (!code && lang.code?.includes(t)) code = true;
    if (!code && lang.text.includes(t)) return { kind: "text" };
    if (lang.imports.includes(t)) return { kind: "import" };
    if (lang.calls[t]) {
      const callee = calleeOf(a.childForFieldName(lang.calls[t]));
      if (callee && callee.startIndex === n.startIndex) return { kind: "call" };
    }
    const def = lang.defs[t];
    const decl = lang.decls?.[t];
    if (def || decl) {
      const { node, fn, qualified } = nameOf(a, lang);
      if (node && node.startIndex === n.startIndex) {
        // (a class, struct or enum without a body is a forward declaration or a use, not its definition)
        if (/_specifier$/.test(t) && !a.childForFieldName("body")) return { kind: "use" };
        if (lang.topOnly?.includes(t) && isLocal(a, lang)) return { kind: "use" };
        // a Haskell function defined by several equations: the first one is its definition
        const prev = t === "function" ? a.previousNamedSibling : null;
        if (prev?.type === "function" && nameOf(prev, lang).node?.text === n.text) return { kind: "same" };
        let what = decl ?? def;
        let kind: OccKind = decl ? "declaration" : "definition";
        // a function prototype (C, C++), a method without a body (Java)
        if ((t === "declaration" || t === "field_declaration") && fn) [kind, what] = ["declaration", "function"];
        if (t === "method_declaration" && lang.family === "java" && !a.childForFieldName("body")) kind = "declaration";
        if (what === "function" && (qualified || inClass(a, lang))) what = "method";
        if (t === "variable_declarator") {
          const v = a.childForFieldName("value")?.type ?? "";
          if (/arrow_function|function/.test(v)) what = "function";
        }
        return { kind, what };
      }
    }
  }
  return error ? null : { kind: "use" };
}

const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** The characters of names, beyond \w: Haskell and Lean names can have primes (foldl'); Lean's end in ! or ? too. */
const NAME_CHARS = { hs: "\\p{L}\\p{N}_'", lean: "\\p{L}\\p{N}_'!?", other: "\\p{L}\\p{N}_$" };

/** Lean's declaration keywords, and what each defines. */
const LEAN_WHAT: Record<string, string> = {
  def: "function",
  abbrev: "function",
  theorem: "theorem",
  lemma: "theorem",
  instance: "instance",
  structure: "class",
  class: "class",
  inductive: "type",
  axiom: "axiom",
  opaque: "constant",
  macro: "macro",
  syntax: "macro",
  elab: "macro",
  notation: "macro",
  namespace: "namespace",
};

/** Definition lines by pattern: for languages without a grammar here, and code the grammar couldn't parse. */
export function patternDef(text: string, name: string, family: Family): { kind: "definition" | "declaration"; what: string } | null {
  const N = esc(name);
  const t = text.trim();
  const test = (re: string) => new RegExp(re).test(text);
  if (family === "c" || family === "java") {
    if (test(`^\\s*#\\s*define\\s+${N}\\b`)) return { kind: "definition", what: "macro" };
    if (test(`^\\s*(template\\s*<.*>\\s*)?(typedef\\s+)?(class|struct|union|enum(\\s+class)?|interface|record)\\s+(\\w+\\s+)*${N}\\b`) && !t.endsWith(";"))
      return { kind: "definition", what: "class" };
    // a function: a type (or a qualifier) before the name, an opening parenthesis after it
    const m = new RegExp(`^(\\s*)(.*?)(~?\\b${N})\\s*\\(`).exec(text);
    if (m) {
      const before = m[2];
      const typed = /^([\w:<>,*&\s[\]]+?\s+[*&]*|[\w:<>,*&\s[\]]*::)$/.test(before);
      const statement = /^(return|else|if|while|for|switch|case|throw|new|delete|co_return|co_await|sizeof|typeof|goto)\b/.test(before.trim());
      if (typed && !statement && !/[=.(]|->/.test(before)) {
        const what = before.includes("::") ? "method" : "function";
        return { kind: t.endsWith(";") ? "declaration" : "definition", what };
      }
    }
    return null;
  }
  if (family === "py") {
    if (test(`^\\s*(async\\s+)?def\\s+${N}\\b`)) return { kind: "definition", what: /^\s/.test(text) ? "method" : "function" };
    if (test(`^\\s*class\\s+${N}\\b`)) return { kind: "definition", what: "class" };
    if (test(`^${N}\\s*(:[^=]+)?=(?!=)`)) return { kind: "definition", what: "variable" };
    return null;
  }
  if (family === "js") {
    if (test(`\\b(function\\*?|class|interface|type|enum|namespace)\\s+${N}\\b`))
      return { kind: "definition", what: /function/.test(text) ? "function" : "class" };
    if (test(`^\\s*(export\\s+)?(const|let|var)\\s+${N}\\b`)) return { kind: "definition", what: "variable" };
    if (test(`^\\s*((public|private|protected|static|async|readonly|abstract|override|get|set)\\s+)*${N}\\s*(<[^>]*>)?\\s*\\(.*\\)\\s*(:[^=]*)?\\{\\s*$`))
      return { kind: "definition", what: "method" };
    return null;
  }
  if (family === "go") {
    if (test(`^func\\s+(\\([^)]*\\)\\s*)?${N}\\b`)) return { kind: "definition", what: text.startsWith("func (") ? "method" : "function" };
    if (test(`^\\s*type\\s+${N}\\b`)) return { kind: "definition", what: "type" };
    if (test(`^\\s*(const|var)\\s+${N}\\b`)) return { kind: "definition", what: "variable" };
    return null;
  }
  if (family === "rust") {
    const m = new RegExp(`\\b(fn|struct|enum|union|trait|type|const|static|mod|macro_rules!)\\s+${N}\\b`).exec(text);
    return m ? { kind: t.endsWith(";") && m[1] === "fn" ? "declaration" : "definition", what: m[1] === "fn" ? "function" : m[1] } : null;
  }
  if (family === "hs") {
    const end = `(?![${NAME_CHARS.hs}])`;
    const testU = (re: string) => new RegExp(re, "u").test(text);
    if (testU(`^(data|newtype|type(\\s+family|\\s+instance)?|class)\\s+([^=]*=>\\s*)?${N}${end}`))
      return { kind: "definition", what: text.startsWith("class") ? "class" : "type" };
    if (testU(`^\\s*${N}\\s*::`)) return { kind: "declaration", what: /^\s/.test(text) ? "method" : "function" };
    if (testU(`^${N}${end}[^=]*?(?<![=<>/:!|\\\\])=(?![=>])`)) return { kind: "definition", what: "function" };
    if (testU(`^(data|newtype)\\b.*[=|]\\s*${N}${end}`)) return { kind: "definition", what: "constructor" };
    return null;
  }
  if (family === "lean") {
    const C = NAME_CHARS.lean;
    // attributes and modifiers, then the keyword, then the name (possibly qualified: def List.sum)
    const mods = "(?:@\\[[^\\]]*\\]\\s*)*(?:(?:private|protected|public|noncomputable|partial|unsafe|nonrec|scoped|local)\\s+)*";
    const m = new RegExp(`^\\s*${mods}(${Object.keys(LEAN_WHAT).join("|")})\\s+(?:[${C}]+\\.)*${N}(?![${C}.])`, "u").exec(text);
    if (m) return { kind: "definition", what: LEAN_WHAT[m[1]] };
    // a constructor of an inductive type (a match arm has => on its line), a structure's field
    if (new RegExp(`^\\s*\\|\\s*${N}(?![${C}])`, "u").test(text) && !text.includes("=>")) return { kind: "definition", what: "constructor" };
    if (new RegExp(`^\\s+${N}\\s*:(?!=)`, "u").test(text)) return { kind: "definition", what: "field" };
    return null;
  }
  if (family === "ruby") {
    if (test(`^\\s*def\\s+(self\\.)?${N}\\b`)) return { kind: "definition", what: "method" };
    if (test(`^\\s*(class|module)\\s+${N}\\b`)) return { kind: "definition", what: "class" };
    return null;
  }
  const m = new RegExp(`\\b(def|class|function|func|fn|sub|proc|struct|interface|trait|type|module)\\s+${N}\\b`).exec(text);
  return m ? { kind: "definition", what: m[1] === "class" || m[1] === "struct" ? "class" : "function" } : null;
}

/**
 * An occurrence by pattern alone: a mention after a comment marker, a definition line, a call, or a use. (`def`: the
 * line's definition by pattern, worked out once per line.)
 */
function classifyByPattern(
  text: string,
  col: number,
  name: string,
  family: Family,
  def: () => ReturnType<typeof patternDef>,
  startsInComment = false,
): Omit<Occ, "line"> {
  const before = text.slice(0, col);
  if (family === "hs" || family === "lean") {
    if (inCommentOrString(before, family, startsInComment)) return { kind: "text", approx: true };
  } else {
    const comment = family === "py" || family === "ruby" || family === "other" ? /#|\/\/|^\s*(\*|\/\*)/ : /\/\/|^\s*(\*|\/\*)/;
    if (comment.test(before)) return { kind: "text", approx: true };
  }
  const d = def();
  if (d) return { ...d, approx: true };
  return { kind: /^\s*\(/.test(text.slice(col + name.length, col + name.length + 20)) ? "call" : "use", approx: true };
}

const BLOCK: Record<"hs" | "lean", [string, string]> = { hs: ["{-", "-}"], lean: ["/-", "-/"] };

/**
 * Whether the end of `before` is inside a comment (`--`, or a block comment: they nest) or a string (but not in the
 * {…} of a Lean s!"…" string: that is code).
 */
function inCommentOrString(before: string, family: "hs" | "lean", startsInComment: boolean): boolean {
  const [open, close] = BLOCK[family];
  let depth = startsInComment ? 1 : 0;
  let quoted = false;
  let interpolated = false;
  let braces = 0;
  for (let k = 0; k < before.length; k++) {
    const c = before[k];
    if (quoted && braces) {
      if (c === "{") braces++;
      else if (c === "}") braces--;
    } else if (quoted) {
      if (c === "\\") k++;
      else if (c === '"') quoted = false;
      else if (interpolated && c === "{") braces = 1;
    } else if (depth === 0 && before.startsWith("--", k)) return true;
    else if (before.startsWith(open, k)) [depth, k] = [depth + 1, k + 1];
    else if (depth > 0 && before.startsWith(close, k)) [depth, k] = [depth - 1, k + 1];
    else if (depth === 0 && c === '"') [quoted, interpolated] = [true, family === "lean" && /[smf]!$/.test(before.slice(0, k))];
  }
  return depth > 0 || (quoted && !braces);
}

/** For each line (1-based) of a Haskell or Lean file: whether it starts inside a block comment. */
function blockCommentStarts(src: string, family: "hs" | "lean"): Uint8Array {
  const [open, close] = BLOCK[family];
  const lines = src.split("\n");
  const inside = new Uint8Array(lines.length + 2);
  let depth = 0;
  lines.forEach((l, i) => {
    inside[i + 1] = depth > 0 ? 1 : 0;
    for (let k = 0; k < l.length - 1; k++) {
      if (depth === 0 && l.startsWith("--", k)) break;
      if (l.startsWith(open, k)) [depth, k] = [depth + 1, k + 1];
      else if (depth > 0 && l.startsWith(close, k)) [depth, k] = [depth - 1, k + 1];
    }
  });
  return inside;
}

/** Longer lines (minified code, data) are not looked into: an occurrence there is a use. */
const MAX_LINE = 2000;
/** Occurrences looked at on one line (the strongest of them counts). */
const MAX_PER_LINE = 20;

const occCache = new LRU<string, Occ[]>(20000);

/** Every occurrence of the name in one file (the strongest per line), from its blob at the revision. */
async function occurrencesIn(review: ReviewRow, revTree: string, p: string, name: string, lines: Map<number, string>, parse: boolean): Promise<Occ[]> {
  const git = gitFor(review.workdir);
  const sha = await blobAt(git, revTree, p);
  const key = `${sha}|${name}|${parse}`;
  const hit = sha ? occCache.get(key) : undefined;
  if (hit) return hit;
  const { lang, family } = langOf(p);
  // whole names only: not part of a longer one (Haskell and Lean names have primes; a Lean name can end in ! or ?)
  const layout = family === "hs" || family === "lean" ? family : null;
  const before = layout ? NAME_CHARS.hs : NAME_CHARS.other;
  const after = layout ? NAME_CHARS[layout] : NAME_CHARS.other;
  const re = new RegExp(`(?<![${before}])${esc(name)}(?![${after}])`, "gu");
  // (no tree for a file whose lines with the name are all too long to look into: minified code; Lean and Haskell
  // without a tree still need the text, for their block comments)
  let src = ((parse && lang) || layout) && sha && [...lines.values()].some((t) => t.length <= MAX_LINE) ? await git.blobText(sha) : null;
  if (src && src.length > MAX_PARSE_BYTES) src = null;
  const parser = src && lang && parse ? await parserFor(lang) : null;
  const tree = parser && src ? parser.parse(lang!.family === "c" ? blankMacros(src, name) : src) : null;
  const commentStarts = layout && src && !tree ? blockCommentStarts(src, layout) : null;
  const out: Occ[] = [];
  try {
    for (const [line, text] of lines) {
      if (text.length > MAX_LINE) {
        out.push({ line, kind: "use", approx: true });
        continue;
      }
      let best: Occ | null = null;
      let def: ReturnType<typeof patternDef> | undefined;
      const lineDef = () => (def === undefined ? (def = patternDef(text, name, family)) : def);
      let seen = 0;
      for (const m of text.matchAll(re)) {
        if (++seen > MAX_PER_LINE) break;
        let o: Omit<Occ, "line"> | null = null;
        if (tree && lang) {
          // (tree-sitter's columns are bytes; the whole name, so a name starting a node isn't taken for its parent)
          const column = Buffer.byteLength(text.slice(0, m.index));
          const node = tree.rootNode.descendantForPosition({ row: line - 1, column }, { row: line - 1, column: column + Buffer.byteLength(name) });
          if (node && node.startPosition.row === line - 1 && node.text === name) o = classifyNode(node, lang);
          else if (node) o = classifyNode(node, lang)?.kind === "text" ? { kind: "text" } : null;
          // the tree can't tell (an error around it): patterns decide
          if (!o) o = classifyByPattern(text, m.index, name, family, lineDef);
        } else o = classifyByPattern(text, m.index, name, family, lineDef, !!commentStarts?.[line]);
        // `class SHOP_EXPORT Cart`: a word after the "class name" means that one was a macro, not the class
        if (
          family === "c" &&
          o.kind === "definition" &&
          (o.what === "class" || o.what === "struct") &&
          /^\s+(?!final\b)[A-Za-z_]/.test(text.slice(m.index + name.length))
        )
          o = { kind: "use", approx: o.approx };
        if (!best || RANK[o.kind] < RANK[best.kind]) best = { line, ...o };
      }
      if (best) out.push(best);
    }
  } finally {
    tree?.delete();
  }
  if (sha) occCache.set(key, out);
  return out;
}

// ---- the lookup ---------------------------------------------------------------------------------------------------

/** Definitions of a type come first (a class before an alias of it), then functions and methods, then the rest. */
const ORDER: Record<string, number> = { class: 0, struct: 0, trait: 0, type: 1, namespace: 1, module: 1, function: 2, method: 2, theorem: 2 };
const order = (h: SymbolHit) => ORDER[h.what ?? ""] ?? 3;

export async function findSymbol(review: ReviewRow, seq: number | null, name: string, opts: { from?: string } = {}): Promise<SymbolResult> {
  const n = name.trim();
  // (letters in any script, digits, _ and $; Haskell and Lean primes; a Lean name's final ! or ?)
  if (!/^[\p{L}_$][\p{L}\p{N}_$']{0,99}[!?]?$/u.test(n)) throw new HttpError(400, "Not a name: letters, digits and underscores, not starting with a digit.");
  const rev = revision(review.id, seq);
  const inChange = new Set((await changeSetFor(review, rev)).files.map((f) => f.path));
  // case-sensitive, whole words, text files only
  const { lines, truncated, error } = await grep(review.workdir, ["grep", "-z", "-n", "-I", "-w", "-F", "--no-color", "-e", n, rev.head_tree], MAX_LINES);
  if (error) throw new HttpError(400, error);
  const byFile = new Map<string, Map<number, string>>();
  for (const l of lines) {
    const [where, ln, ...rest] = l.split("\0");
    const p = where.slice(where.indexOf(":") + 1);
    let m = byFile.get(p);
    if (!m) byFile.set(p, (m = new Map()));
    m.set(Number(ln), rest.join("\0"));
  }
  const started = Date.now();
  const hits: SymbolHit[] = [];
  let mentions = 0;
  for (const [p, ls] of byFile) {
    const parse = Date.now() - started < PARSE_BUDGET_MS;
    for (const o of await occurrencesIn(review, rev.head_tree, p, n, ls, parse)) {
      if (o.kind === "text") {
        mentions++;
        continue;
      }
      if (o.kind === "same") continue;
      const text = ls.get(o.line) ?? "";
      hits.push({
        path: p,
        line: o.line,
        text: text.length > 300 ? text.slice(0, 300) + "…" : text,
        kind: o.kind,
        what: o.what,
        inChange: inChange.has(p),
        approx: o.approx,
      });
    }
    // let the server answer other requests between files
    await new Promise((r) => setImmediate(r));
  }
  // Nearest first: the file you are in; in a review, the change set; then the closest in the tree (the most leading
  // directories in common with your file). Exploring, everything is "the change set": that says nothing.
  const from = opts.from ?? null;
  const fromDirs = from ? from.split("/").slice(0, -1) : [];
  const shared = (p: string) => {
    const dirs = p.split("/").slice(0, -1);
    let k = 0;
    while (k < dirs.length && k < fromDirs.length && dirs[k] === fromDirs[k]) k++;
    return k;
  };
  const changeCounts = review.kind !== "explore";
  const byPlace = (a: SymbolHit, b: SymbolHit) =>
    Number(a.path !== from) - Number(b.path !== from) ||
    (changeCounts ? Number(!a.inChange) - Number(!b.inChange) : 0) ||
    shared(b.path) - shared(a.path) ||
    a.path.localeCompare(b.path) ||
    a.line - b.line;
  const defs = hits.filter((h) => h.kind === "definition" || h.kind === "declaration");
  defs.sort((a, b) => RANK[a.kind] - RANK[b.kind] || order(a) - order(b) || Number(!!a.approx) - Number(!!b.approx) || byPlace(a, b));
  const usages = hits.filter((h) => h.kind === "call" || h.kind === "use" || h.kind === "import").sort(byPlace);
  return { name: n, definitions: defs, usages, mentions, truncated };
}
