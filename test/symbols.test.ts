// Go to definition and find usages: where a name is defined, declared, called, used and imported in a revision, by
// language (tree-sitter), with C++ macros blanked out and patterns where there is no grammar or no sense to be made;
// mentions in comments and strings counted, not listed; the file you are in first; outside the change marked.

import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

const tmp = mkdtempSync(path.join(os.tmpdir(), "preview-symbols-test-"));
process.env.PREVIEW_DATA_DIR = path.join(tmp, "data");
process.env.PREVIEW_DB = path.join(tmp, "test.db");
process.env.PREVIEW_CLAUDE_PROJECTS = path.join(tmp, "claude-projects");

let R: typeof import("../server/reviews.ts");
let S: typeof import("../server/symbols.ts");
let W: typeof import("../web/src/symbols.ts");

before(async () => {
  R = await import("../server/reviews.ts");
  S = await import("../server/symbols.ts");
  W = await import("../web/src/symbols.ts");
});

after(async () => {
  (await import("../server/git.ts")).closeAllGit();
});

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" },
  });

const FILES: Record<string, string[]> = {
  "shop/cart.py": [
    '"""The cart: Cart and its total."""',
    "from shop.prices import unit_price",
    "",
    "TAX = 0.2",
    "",
    "",
    "class Cart:",
    '    """Items and how many of each."""',
    "",
    "    def __init__(self):",
    "        self.items = []",
    "",
    "    def total(self):",
    "        # the total of the cart",
    "        subtotal = sum(unit_price(s) * q for s, q in self.items)",
    '        label = f"total: {subtotal}"',
    "        return subtotal * (1 + TAX)",
    "",
    "",
    "def checkout(cart):",
    "    return cart.total()",
  ],
  "shop/prices.py": ['PRICES = {"apple": 0.5}', "", "", "def unit_price(sku):", "    return PRICES[sku]"],
  "engine/cart.h": [
    "#pragma once",
    "#include <vector>",
    "",
    '#define SHOP_EXPORT __attribute__((visibility("default")))',
    "#define SHOP_VARIANT template <typename Float>",
    "",
    "NAMESPACE_BEGIN(shop)",
    "",
    "/// A cart.",
    "class SHOP_EXPORT Cart : public Base<Cart> {",
    "public:",
    "    Cart();",
    "    virtual int size() const = 0;",
    "    int total() const;",
    "private:",
    "    std::vector<int> items; // the items (size() of them)",
    "};",
    "",
    "enum class Kind { Small, Large };",
    "using CartRef = Cart *;",
    "",
    "NAMESPACE_END(shop)",
  ],
  "engine/cart.cpp": [
    '#include "cart.h"',
    "",
    "NAMESPACE_BEGIN(shop)",
    "",
    "SHOP_VARIANT int Cart<Float>::total() const {",
    "    int t = 0;",
    "    for (int i = 0; i < size(); i++) t += items[i];",
    "    return t;",
    "}",
    "",
    "Cart::Cart() {}",
    "",
    "int report(const Cart &c) {",
    '    const char *s = "size";',
    "    return c.total() + c.size();",
    "}",
    "",
    "NAMESPACE_END(shop)",
  ],
  "web/cart.ts": [
    'import { unitPrice } from "./prices";',
    "",
    "export interface Line {",
    "  sku: string;",
    "  qty: number;",
    "}",
    "",
    "export class Cart {",
    "  lines: Line[] = [];",
    "",
    "  total(): number {",
    "    return this.lines.reduce((t, l) => t + unitPrice(l.sku) * l.qty, 0);",
    "  }",
    "}",
    "",
    "export const describe = (c: Cart) => `total: ${c.total()}`;",
    "",
    "export function checkout(c: Cart) {",
    "  return new Cart().total() + c.total();",
    "}",
  ],
  "go/shop.go": [
    "package shop",
    "",
    'import "fmt"',
    "",
    "type Cart struct {",
    "\tItems []int",
    "}",
    "",
    "func (c *Cart) Total() int {",
    "\treturn len(c.Items)",
    "}",
    "",
    "func Report(c *Cart) string {",
    "\treturn fmt.Sprint(c.Total())",
    "}",
  ],
  "rust/shop.rs": [
    "use std::fmt;",
    "",
    "pub struct Cart {",
    "    items: Vec<i32>,",
    "}",
    "",
    "impl Cart {",
    "    pub fn total(&self) -> i32 {",
    "        self.items.iter().sum()",
    "    }",
    "}",
    "",
    "macro_rules! total_of {",
    "    ($c:expr) => { $c.total() };",
    "}",
    "",
    "fn report(c: &Cart) -> i32 {",
    "    c.total()",
    "}",
  ],
  "java/Shop.java": [
    "package shop;",
    "",
    "import java.util.List;",
    "",
    "interface Priced {",
    "    int total();",
    "}",
    "",
    "public class Shop implements Priced {",
    "    private List<Integer> items;",
    "",
    "    public int total() {",
    "        return items.size();",
    "    }",
    "",
    "    static int report(Shop s) {",
    "        return new Shop().total() + s.total();",
    "    }",
    "}",
  ],
  "ruby/shop.rb": ["class Shop", "  def total", "    42", "  end", "end"],
  // a template that makes a Python module (the module itself is generated, so not in the repository)
  "templates/settings.py.j2": ["{% if debug %}", "DEBUG_LEVEL = 2", "{% else %}", "DEBUG_LEVEL = 0", "{% endif %}", "print(DEBUG_LEVEL)"],
};

/** "path:line kind what" for each, to compare at a glance. */
const show = (hits: { path: string; line: number; kind: string; what?: string; approx?: boolean }[]) =>
  hits.map((h) => `${h.path}:${h.line} ${h.kind}${h.what ? " " + h.what : ""}${h.approx ? " ~" : ""}`);

test("definitions and usages by language, nearest first, with comments and strings only counted", async () => {
  const dir = path.join(tmp, "repo");
  git(tmp, "init", "-q", "-b", "main", dir);
  for (const [p, lines] of Object.entries(FILES)) {
    mkdirSync(path.join(dir, path.dirname(p)), { recursive: true });
    writeFileSync(path.join(dir, p), lines.join("\n") + "\n");
  }
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "-m", "symbols: a shop in many languages");
  git(dir, "checkout", "-q", "-b", "feature");
  writeFileSync(path.join(dir, "shop/cart.py"), FILES["shop/cart.py"].join("\n") + "\n\n\ndef empty():\n    return Cart()\n");
  git(dir, "commit", "-qam", "empty carts");
  const review = await R.createReview({ repoPath: dir, base: "main" });
  const find = (name: string, from?: string) => S.findSymbol(review, null, name, { from });

  // Python: a method (from the file you are in), its call; its mentions in a comment, an f-string's text and a docstring
  let r = await find("total", "shop/cart.py");
  const py = (h: { path: string }) => h.path.endsWith(".py");
  assert.deepEqual(show(r.definitions.filter(py)), ["shop/cart.py:13 definition method"]);
  assert.deepEqual(show(r.usages.filter(py)), ["shop/cart.py:21 call"]);
  // (cart.py: the docstring, the comment, the f-string; cart.h: a comment; cart.ts: the template's text is a string
  // but its ${…} is code, so that line is a call)
  assert.equal(r.mentions, 3);
  // … the file you are in first, then the rest of the change set, then the others
  assert.equal(r.definitions[0].path, "shop/cart.py");
  assert.equal(r.definitions[0].inChange, true);

  // a function outside the change: imported and called in it
  r = await find("unit_price", "shop/cart.py");
  assert.deepEqual(show(r.definitions), ["shop/prices.py:4 definition function"]);
  assert.equal(r.definitions[0].inChange, false);
  assert.deepEqual(
    show(r.usages),
    ["shop/cart.py:15 call", "shop/cart.py:2 import"].sort((a, b) => Number(a.split(":")[1].split(" ")[0]) - Number(b.split(":")[1].split(" ")[0])),
  );
  // a module constant is a definition; a local variable is not
  assert.deepEqual(show((await find("TAX")).definitions), ["shop/cart.py:4 definition variable"]);
  assert.deepEqual(show((await find("subtotal")).definitions), []);

  // C++: the class (its export macro blanked out), its constructor declared and defined, a pure virtual method's
  // declaration and its calls, a definition behind a leading macro; a mention in a string or a comment is not a use
  r = await find("Cart", "engine/cart.cpp");
  const cpp = (h: { path: string }) => h.path.startsWith("engine/");
  assert.deepEqual(show(r.definitions.filter(cpp)), [
    "engine/cart.h:10 definition class",
    "engine/cart.cpp:11 definition method",
    "engine/cart.h:12 declaration method",
  ]);
  r = await find("size", "engine/cart.cpp");
  assert.deepEqual(show(r.definitions.filter(cpp)), ["engine/cart.h:13 declaration method"]);
  assert.deepEqual(show(r.usages.filter(cpp)), ["engine/cart.cpp:7 call", "engine/cart.cpp:15 call"]);
  r = await find("total", "engine/cart.cpp");
  assert.deepEqual(show(r.definitions.filter(cpp)), ["engine/cart.cpp:5 definition method", "engine/cart.h:14 declaration method"]);
  assert.deepEqual(show((await find("Kind")).definitions), ["engine/cart.h:19 definition type"]);
  // a macro: its #define; the class it decorates is not a class called SHOP_EXPORT
  r = await find("SHOP_EXPORT");
  assert.deepEqual(show(r.definitions), ["engine/cart.h:4 definition macro"]);
  assert.deepEqual(
    r.usages.map((u) => u.line),
    [10],
  );

  // TypeScript: an interface, a class, its method, calls (inside a template's ${…} too), an arrow function
  r = await find("total", "web/cart.ts");
  assert.deepEqual(show(r.definitions.filter((h) => h.path === "web/cart.ts")), ["web/cart.ts:11 definition method"]);
  assert.deepEqual(show(r.usages.filter((h) => h.path === "web/cart.ts")), ["web/cart.ts:16 call", "web/cart.ts:19 call"]);
  assert.deepEqual(show((await find("Line")).definitions), ["web/cart.ts:3 definition type"]);
  assert.deepEqual(show((await find("describe")).definitions), ["web/cart.ts:16 definition function"]);

  // Go, Rust, Java: methods, types, a macro, an interface method (declared only)
  r = await find("Total");
  assert.deepEqual(show(r.definitions), ["go/shop.go:9 definition method"]);
  assert.deepEqual(show(r.usages), ["go/shop.go:14 call"]);
  r = await find("total", "rust/shop.rs");
  assert.deepEqual(show(r.definitions.filter((h) => h.path.startsWith("rust/"))), ["rust/shop.rs:8 definition method"]);
  assert.deepEqual(
    show(r.usages.filter((h) => h.path.startsWith("rust/"))),
    ["rust/shop.rs:14 use", "rust/shop.rs:18 call"],
    "inside macro_rules! the tokens are not parsed as code",
  );
  assert.deepEqual(show((await find("total_of")).definitions), ["rust/shop.rs:13 definition macro"]);
  r = await find("total", "java/Shop.java");
  assert.deepEqual(show(r.definitions.filter((h) => h.path.startsWith("java/"))), [
    "java/Shop.java:12 definition method",
    "java/Shop.java:6 declaration method",
  ]);
  assert.deepEqual(show(r.usages.filter((h) => h.path.startsWith("java/"))), ["java/Shop.java:17 call"]);

  // a template of a Python file: read as Python (its {% %} tags as errors, where patterns decide)
  r = await find("DEBUG_LEVEL");
  assert.deepEqual(
    r.definitions.map((h) => `${h.path}:${h.line} ${h.what}`),
    ["templates/settings.py.j2:2 variable", "templates/settings.py.j2:4 variable"],
  );
  assert.deepEqual(
    show(r.usages).map((u) => u.split(" ")[0]),
    ["templates/settings.py.j2:6"],
  );

  // Ruby (no grammar here): by pattern
  r = await find("total", "ruby/shop.rb");
  assert.deepEqual(show(r.definitions.filter((h) => h.path.startsWith("ruby/"))), ["ruby/shop.rb:2 definition method ~"]);

  // classes before functions; a name that isn't one
  r = await find("Cart", "shop/cart.py");
  assert.deepEqual(
    r.definitions.slice(0, 2).map((h) => [h.path, h.what]),
    [
      ["shop/cart.py", "class"],
      ["engine/cart.h", "class"],
    ],
  );
  await assert.rejects(find("not a name"), /Not a name/);
  assert.deepEqual(await find("nowhere_at_all"), { name: "nowhere_at_all", definitions: [], usages: [], mentions: 0, truncated: false });
});

test("macros blanked out in place; definition lines by pattern; the names on a line", () => {
  const src = "NAMESPACE_BEGIN(shop)\nclass SHOP_EXPORT Cart : Base {\nSHOP_VARIANT int Cart<F>::total() {\n#define SHOP_EXPORT x\n";
  const out = S.blankMacros(src);
  assert.equal(out.length, src.length);
  assert.deepEqual(out.split("\n").slice(0, 4), [
    " ".repeat(21),
    "class             Cart : Base {",
    "             int Cart<F>::total() {",
    "#define SHOP_EXPORT x",
  ]);
  assert.match(S.blankMacros(src, "SHOP_EXPORT"), /class SHOP_EXPORT Cart/, "not the name looked up");

  assert.deepEqual(S.patternDef("    virtual Price price(const Ctx &ctx) const = 0;", "price", "c"), { kind: "declaration", what: "function" });
  assert.deepEqual(S.patternDef("Price Item<F>::price(const Ctx &ctx) const {", "price", "c"), { kind: "definition", what: "method" });
  assert.equal(S.patternDef("    return price(ctx);", "price", "c"), null);
  assert.equal(S.patternDef("    x = y.price(ctx);", "price", "c"), null);
  assert.deepEqual(S.patternDef("class SHOP_EXPORT Store final : public Object {", "Store", "c"), { kind: "definition", what: "class" });
  assert.deepEqual(S.patternDef("async def fetch(url):", "fetch", "py"), { kind: "definition", what: "function" });
  assert.deepEqual(S.patternDef("func (c *Cart) Total() int {", "Total", "go"), { kind: "definition", what: "method" });

  assert.deepEqual(W.namesOn('    gross = sum(prices[s] * q for s, q in self.items)  # "total" here'), ["gross", "sum", "prices", "s", "q", "items"]);
  assert.deepEqual(W.namesOn('#define SHOP_EXPORT __attribute__((visibility("default")))'), ["SHOP_EXPORT", "__attribute__", "visibility"]);
  assert.deepEqual(W.namesOn("  return this.lines.reduce((t, l) => t + 1, 0); // sum"), ["lines", "reduce", "t", "l"]);
});

const HASKELL = [
  "{-# LANGUAGE LambdaCase #-}",
  "module Shop.Cart (Cart (..), total, Line (..)) where",
  "",
  "import qualified Data.Map as Map",
  "import Shop.Prices (unitPrice)",
  "",
  "-- | A line of the cart.",
  "data Line = Line { sku :: String, qty :: Int }",
  "  deriving (Show)",
  "",
  "newtype Cart = Cart [Line]",
  "",
  "type Price = Double",
  "",
  "class Priced a where",
  "  price :: a -> Price",
  "",
  "instance Priced Line where",
  "  price l = unitPrice (sku l) * fromIntegral (qty l)",
  "",
  "-- | The total (of every line).",
  "total :: Cart -> Price",
  "total (Cart []) = 0",
  "total (Cart ls) = go ls",
  "  where",
  "    go = sum . map price",
  "",
  "{- total, in a block comment",
  "   total -}",
  'report c = "total: " ++ show (total c) ++ show (Map.lookup c Map.empty)',
  "",
  "step x = x",
  "step' x = step x",
];

const LEAN = [
  "/-! # The shop",
  "",
  "`total` of a cart, with a `Line` per item. -/",
  "",
  "namespace Shop",
  "",
  "/-- A line of the cart: an item and how many. -/",
  "structure Line where",
  "  sku : String",
  "  qty : Nat",
  "  deriving Repr",
  "",
  "inductive Size where",
  "  | small",
  "  | large",
  "",
  "/-- The total of the lines (`total` in the docs). -/",
  "def total (ls : List Line) : Nat :=",
  "  ls.foldl (fun t l => t + l.qty) 0",
  "",
  "@[simp] theorem total_nil : total [] = 0 := rfl",
  "",
  "def Line.double (l : Line) : Line := { l with qty := 2 * l.qty }",
  "",
  "def size! (n : Nat) : Size :=",
  "  match n with",
  "  | 0 => .small",
  "  | _ => .large",
  "",
  'def report (ls : List Line) : String := s!"total: {total ls}"',
  "",
  "end Shop",
];

test("Haskell (its grammar kept in server/grammars) and Lean 4 (by patterns): definitions, signatures, equations, comments", async () => {
  const dir = path.join(tmp, "functional");
  git(tmp, "init", "-q", "-b", "main", dir);
  mkdirSync(path.join(dir, "hs"));
  mkdirSync(path.join(dir, "lean"));
  writeFileSync(path.join(dir, "hs/Cart.hs"), HASKELL.join("\n") + "\n");
  writeFileSync(path.join(dir, "lean/Shop.lean"), LEAN.join("\n") + "\n");
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "-m", "symbols: Haskell and Lean");
  git(dir, "checkout", "-q", "-b", "feature");
  writeFileSync(path.join(dir, "README"), "A shop.\n");
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "-m", "a readme");
  const review = await R.createReview({ repoPath: dir, base: "main" });
  const find = (name: string, from?: string) => S.findSymbol(review, null, name, { from });
  const only = (dirName: string) => (h: { path: string }) => h.path.startsWith(dirName + "/");

  // Haskell: the first equation is the definition (the others aren't listed), the type signature a declaration;
  // a call; mentions in a Haddock comment, a block comment and a string
  let r = await find("total", "hs/Cart.hs");
  assert.deepEqual(show(r.definitions.filter(only("hs"))), ["hs/Cart.hs:23 definition function", "hs/Cart.hs:22 declaration function"]);
  assert.deepEqual(show(r.usages.filter(only("hs"))), ["hs/Cart.hs:2 use", "hs/Cart.hs:30 call"]);
  // a class method: declared in the class, defined in an instance, passed to map
  r = await find("price");
  assert.deepEqual(show(r.definitions), ["hs/Cart.hs:19 definition method", "hs/Cart.hs:16 declaration method"]);
  assert.deepEqual(show(r.usages), ["hs/Cart.hs:26 use"]);
  // types, classes, record fields, a where-bound helper, an import, a qualified call
  assert.deepEqual(show((await find("Priced")).definitions), ["hs/Cart.hs:15 definition class"]);
  assert.deepEqual(show((await find("Price")).definitions), ["hs/Cart.hs:13 definition type"]);
  assert.deepEqual(show((await find("sku")).definitions.filter(only("hs"))), ["hs/Cart.hs:8 definition field"]);
  assert.deepEqual(show((await find("go")).definitions), ["hs/Cart.hs:26 definition function"]);
  r = await find("unitPrice");
  assert.deepEqual([show(r.definitions), show(r.usages)], [[], ["hs/Cart.hs:5 import", "hs/Cart.hs:19 call"]]);
  assert.deepEqual(show((await find("lookup")).usages), ["hs/Cart.hs:30 call"]);
  // a prime makes another name
  r = await find("step");
  assert.deepEqual([show(r.definitions), show(r.usages)], [["hs/Cart.hs:32 definition function"], ["hs/Cart.hs:33 call"]]);
  assert.deepEqual(show((await find("step'")).definitions), ["hs/Cart.hs:33 definition function"]);

  // Lean: def, theorem (and not total_nil for total), structure and its fields, an inductive and its constructors,
  // a qualified definition, a name ending in !; doc comments and strings mention, s!"{…}" is code
  r = await find("total", "lean/Shop.lean");
  assert.deepEqual(show(r.definitions.filter(only("lean"))), ["lean/Shop.lean:18 definition function ~"]);
  assert.deepEqual(show(r.usages.filter(only("lean"))), ["lean/Shop.lean:21 use ~", "lean/Shop.lean:30 use ~"]);
  assert.deepEqual(show((await find("total_nil")).definitions), ["lean/Shop.lean:21 definition theorem ~"]);
  r = await find("Line", "lean/Shop.lean");
  assert.deepEqual(show(r.definitions.filter(only("lean"))), ["lean/Shop.lean:8 definition class ~"]);
  assert.deepEqual(show((await find("double")).definitions), ["lean/Shop.lean:23 definition function ~"]);
  assert.deepEqual(show((await find("qty")).definitions.filter(only("lean"))), ["lean/Shop.lean:10 definition field ~"]);
  assert.deepEqual(show((await find("small")).definitions), ["lean/Shop.lean:14 definition constructor ~"]);
  assert.deepEqual(show((await find("small")).usages), ["lean/Shop.lean:27 use ~"]);
  assert.deepEqual(show((await find("size!")).definitions), ["lean/Shop.lean:25 definition function ~"]);
  assert.deepEqual(show((await find("Shop")).definitions.filter(only("lean"))), ["lean/Shop.lean:5 definition namespace ~"]);

  // the names on a line, as each language writes them
  assert.deepEqual(W.namesOn("step' x = foldl' f 'a' xs -- fold", "hs/Cart.hs"), ["step'", "x", "foldl'", "f", "xs"]);
  assert.deepEqual(W.namesOn('def size! (n : Nat) : Size := s!"{n}" -- big', "lean/Shop.lean"), ["size!", "n", "Nat", "Size"]);
});
