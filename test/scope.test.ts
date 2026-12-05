// The enclosing class / function shown on a collapsed "unchanged lines" row.

import { test } from "node:test";
import assert from "node:assert/strict";
import { familyOf, scopeAt } from "../web/src/scope.ts";
import { fileRows, type Row } from "../web/src/rows.ts";
import type { FileDetail, FileEntry } from "../web/src/types.ts";

/** Scope of the line containing `marker`, as the text of the scope lines. */
const scope = (path: string, src: string, marker: string) => {
  const lines = src.split("\n");
  const at = lines.findIndex((l) => l.includes(marker)) + 1;
  assert.ok(at > 0, marker);
  return scopeAt(lines, familyOf(path)!, at).map((l) => lines[l - 1].trim());
};

const PY = `import numpy as np

CONSTANT = 3


class BoardCalibrator:
    """Fits the board."""

    def __init__(self, size):
        self.size = size

    @property
    def area(self):
        return self.size**2

    def fit(
        self,
        frames: list,
    ) -> "Result":
        # a comment at a lower indent
        for frame in frames:
            if frame.ok:
                FIT_BODY
        def helper():
            return 1
        for x in frames:
            AFTER_HELPER
        a = 1
        b = 2
        c = 3
        d = 4

    CLASS_BODY = 1


async def main():
    await run()
    MAIN_BODY


if __name__ == "__main__":
    MODULE_LEVEL()
`;

test("python: class › method, through multi-line signatures, decorators, comments and sibling functions", () => {
  assert.deepEqual(scope("a.py", PY, "FIT_BODY"), ["class BoardCalibrator:", "def fit("]);
  assert.deepEqual(scope("a.py", PY, "return self.size"), ["class BoardCalibrator:", "def area(self):"]);
  // a nested function that ended above is not where we are
  assert.deepEqual(scope("a.py", PY, "AFTER_HELPER"), ["class BoardCalibrator:", "def fit("]);
  assert.deepEqual(scope("a.py", PY, "CLASS_BODY"), ["class BoardCalibrator:"]);
  assert.deepEqual(scope("a.py", PY, "MAIN_BODY"), ["async def main():"]);
  // module-level code is in no function
  assert.deepEqual(scope("a.py", PY, "MODULE_LEVEL"), []);
  assert.deepEqual(scope("a.py", PY, "CONSTANT"), []);
});

const TS = `import { x } from "y";

export function fileRows(
  f: FileEntry,
  o: Opts,
): FileRows {
  if (f.binary) {
    return BINARY;
  } else {
    ELSE_BRANCH;
  }
  const rows = items.map((it) => {
    return MAPPED;
  });
}

export const DiffView = memo(function DiffView({ a }: Props) {
  useEffect(() => {
    EFFECT_BODY;
  }, [a]);
  setState({
    OBJECT_LITERAL: 1,
  });
});

class Store {
  private load(id: number): Promise<void> {
    METHOD_BODY;
  }
}

const sum = (a: number, b: number): number => {
  ARROW_BODY;
};
`;

test("brace languages: functions, methods, callbacks; control flow and object literals are not scopes", () => {
  assert.deepEqual(scope("a.ts", TS, "BINARY"), ["export function fileRows("]);
  assert.deepEqual(scope("a.ts", TS, "ELSE_BRANCH"), ["export function fileRows("]);
  assert.deepEqual(scope("a.ts", TS, "MAPPED"), ["export function fileRows(", "const rows = items.map((it) => {"]);
  assert.deepEqual(scope("a.ts", TS, "EFFECT_BODY"), ["export const DiffView = memo(function DiffView({ a }: Props) {", "useEffect(() => {"]);
  assert.deepEqual(scope("a.ts", TS, "OBJECT_LITERAL"), ["export const DiffView = memo(function DiffView({ a }: Props) {"]);
  assert.deepEqual(scope("a.ts", TS, "METHOD_BODY"), ["class Store {", "private load(id: number): Promise<void> {"]);
  assert.deepEqual(scope("a.ts", TS, "ARROW_BODY"), ["const sum = (a: number, b: number): number => {"]);
});

const CPP = `#include <vector>

namespace gav {

class Buffer {
 public:
  void push(int v) {
    {
      std::lock_guard lock(m_);
#ifdef DEBUG
      PUSH_BODY;
#endif
    }
  }
};

Result Buffer::drain(int max,
                     bool wait) const
{
  DRAIN_BODY;
}

}  // namespace gav
`;

test("C++: K&R and Allman braces, multi-line signatures, access labels, inner blocks and the preprocessor", () => {
  assert.deepEqual(scope("a.cpp", CPP, "PUSH_BODY"), ["class Buffer {", "void push(int v) {"]);
  assert.deepEqual(scope("a.cpp", CPP, "DRAIN_BODY"), ["Result Buffer::drain(int max,"]);
  // a change starting with a closer: the code after it decides (here: none, not the function above)
  assert.deepEqual(scope("a.cpp", CPP, "}  // namespace gav"), []);
});

test("YAML keys, Markdown headings (not # lines in code fences), TOML sections", () => {
  const yml = `name: ci
jobs:
  test:
    runs-on: ubuntu
    steps:
      - name: Checkout
        uses: actions/checkout@v4
      - run: |
          STEP_SCRIPT
`;
  assert.deepEqual(scope("ci.yml", yml, "STEP_SCRIPT"), ["jobs:", "test:", "steps:", "- run: |"]);
  assert.deepEqual(scope("ci.yml", yml, "uses:"), ["jobs:", "test:", "steps:", "- name: Checkout"]);

  const md = `# Calibration

## Setup

\`\`\`bash
# not a heading
\`\`\`

### Cameras

CAMERA_TEXT

## Running

RUNNING_TEXT
`;
  assert.deepEqual(scope("README.md", md, "CAMERA_TEXT"), ["# Calibration", "## Setup", "### Cameras"]);
  assert.deepEqual(scope("README.md", md, "RUNNING_TEXT"), ["# Calibration", "## Running"]);
  assert.deepEqual(scope("README.md", md, "## Running"), ["# Calibration"]);

  assert.deepEqual(scope("pyproject.toml", `[project]\nname = "x"\n\n[tool.ruff]\nLINE = 1\n`, "LINE"), ["[tool.ruff]"]);
  assert.equal(familyOf("notes.txt"), null);
});

// ---- on the collapsed rows ------------------------------------------------------------------------------

const entry = (path: string): FileEntry => ({ path, total: 1, reviewed: 0 }) as unknown as FileEntry;
const detail = (path: string, hunks: FileDetail["hunks"]): FileDetail =>
  ({ path, oldPath: path, status: "M", oldBlob: "a", newBlob: "b", hunks, add: {}, del: {}, ghosts: [], compare: null }) as unknown as FileDetail;
const opts = {
  context: 3,
  fullContext: false,
  expandedGaps: new Set<string>(),
  hideReviewed: false,
  collapsed: false,
  forced: false,
  threads: [],
  composer: null,
};
const gaps = (rows: Row[], lines: string[]) =>
  rows.filter((r): r is Extract<Row, { t: "gap" }> => r.t === "gap").map((g) => [g.from, g.to, (g.scope ?? []).map((l) => lines[l - 1].trim())]);

test("gap rows carry the scope of the change below them, minus what is still visible as context", () => {
  const lines = PY.split("\n");
  const line = (m: string) => lines.findIndex((l) => l.includes(m)) + 1;
  const fit = line("FIT_BODY");
  const cls = line("CLASS_BODY");
  const old = [...lines];
  old[fit - 1] = "                OLD_BODY";
  old.splice(cls, 0, "    REMOVED_LINE");
  const d = detail("calib.py", [
    { oldStart: fit, oldCount: 1, newStart: fit, newCount: 1 },
    // a pure deletion after CLASS_BODY: the lines after it are blank and module level, so its scope comes
    // from the deleted line's indentation
    { oldStart: cls + 1, oldCount: 1, newStart: cls, newCount: 0 },
  ]);
  const rows = fileRows(entry("calib.py"), d, old, lines, opts).rows;
  assert.deepEqual(gaps(rows, lines), [
    [1, fit - 4, ["class BoardCalibrator:", "def fit("]],
    [fit + 4, cls - 3, ["class BoardCalibrator:"]],
    // the last run has nothing below it
    [cls + 4, lines.length, []],
  ]);

  // the def line itself in the visible context: only the class is left to say
  const area = line("return self.size");
  const old2 = [...lines];
  old2[area - 1] = "        return 0";
  const rows2 = fileRows(entry("b.py"), detail("b.py", [{ oldStart: area, oldCount: 1, newStart: area, newCount: 1 }]), old2, lines, opts).rows;
  assert.deepEqual(gaps(rows2, lines)[0], [1, area - 4, ["class BoardCalibrator:"]]);
});

const HS = `module Shop.Cart where

-- | A priced thing.
class Priced a where
  price :: a -> Double
  price _ = 0 -- DEFAULT_PRICE

instance Priced Line where
  price l =
    unitPrice (sku l) -- INSTANCE_BODY

total :: Cart -> Double
total (Cart ls) = go ls
  where
    go [] = 0
    go (l : rest) =
      price l + go rest -- HELPER_BODY

classify x
  | x > 100 = "big" -- GUARD
  | otherwise = "small"

data Size
  = Small
  | Large -- CONSTRUCTOR
`;

const LEAN = `namespace Shop

/-- A line. -/
structure Line where
  sku : String -- FIELD

section Totals

def total (ls : List Line) : Nat :=
  ls.foldl (fun t l => t + l.qty) 0 -- DEF_BODY

@[simp] theorem total_nil : total [] = 0 := by
  simp [total] -- PROOF

end Totals

instance : Inhabited Line where
  default := ⟨"", 0⟩ -- INSTANCE

end Shop

def outside := 1 -- OUTSIDE
`;

test("Haskell: classes, instances, equations and their where-bound helpers, guards; Lean: inside its open namespaces and sections", () => {
  assert.deepEqual(scope("Cart.hs", HS, "DEFAULT_PRICE"), ["class Priced a where"]);
  assert.deepEqual(scope("Cart.hs", HS, "INSTANCE_BODY"), ["instance Priced Line where", "price l ="]);
  assert.deepEqual(scope("Cart.hs", HS, "HELPER_BODY"), ["total (Cart ls) = go ls", "go (l : rest) ="]);
  assert.deepEqual(scope("Cart.hs", HS, "GUARD"), ["classify x"]);
  assert.deepEqual(scope("Cart.hs", HS, "CONSTRUCTOR"), ["data Size"]);

  assert.deepEqual(scope("Shop.lean", LEAN, "FIELD"), ["namespace Shop", "structure Line where"]);
  assert.deepEqual(scope("Shop.lean", LEAN, "DEF_BODY"), ["namespace Shop", "section Totals", "def total (ls : List Line) : Nat :="]);
  assert.deepEqual(scope("Shop.lean", LEAN, "PROOF"), ["namespace Shop", "section Totals", "@[simp] theorem total_nil : total [] = 0 := by"]);
  assert.deepEqual(scope("Shop.lean", LEAN, "INSTANCE"), ["namespace Shop", "instance : Inhabited Line where"]);
  assert.deepEqual(scope("Shop.lean", LEAN, "OUTSIDE"), []);
});
