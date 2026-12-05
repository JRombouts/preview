// The units a file is read in, when a whole codebase is explored (every file "new", so git's hunks would make each
// file one block): its top-level definitions, each with the comment above it, and a long one (a class) at its
// members. j / k move between them; c, E and r act on one. Heuristic and language-agnostic (indentation and blank
// lines), like scope.ts: a unit too big beats a split in the middle of a function.
//
// Invariant: the blocks cover the file's lines exactly once, in order (reading progress depends on it).

import { familyOf } from "./scope";

/** A line that goes on with what is above it: a closer ("}", "};", "end") or a C++ access label ("private:"). */
const CLOSER = /^\s*([}\])]+[;,]?\s*(\/\/.*)?|end|fi|done|esac|(public|private|protected)\s*:.*)\s*$/;

/** A comment line (or a block comment's continuation). */
const COMMENT = /^\s*(\*|\/\/|#|--)/;

function indentOf(s: string): number {
  let n = 0;
  for (const ch of s) {
    if (ch === " ") n++;
    else if (ch === "\t") n += 4;
    else break;
  }
  return n;
}

const blank = (s: string | undefined) => !s || !s.trim();

/** [from, to] line ranges (1-based, inclusive) covering lines 1..lines.length. */
export function readingBlocks(lines: string[], path: string, max = 80): [number, number][] {
  const n = lines.length;
  if (!n) return [];
  const starts: number[] = [];
  const md = familyOf(path) === "md";
  if (md) {
    // Markdown source: a section per heading (outside code fences)
    let fence = false;
    lines.forEach((l, i) => {
      if (/^\s*(```|~~~)/.test(l)) fence = !fence;
      else if (!fence && /^#{1,6}\s/.test(l)) starts.push(i + 1);
    });
  } else {
    // a paragraph that starts at the outermost indentation starts a block (a definition, with its comment)
    let base = Infinity;
    for (const l of lines) if (!blank(l)) base = Math.min(base, indentOf(l));
    lines.forEach((l, i) => {
      if (!blank(l) && blank(lines[i - 1]) && indentOf(l) <= base && !CLOSER.test(l)) starts.push(i + 1);
    });
  }
  if (starts[0] !== 1) starts.unshift(1); // what comes before the first one joins it
  let blocks = starts.map((s, k) => [s, (starts[k + 1] ?? n + 1) - 1] as [number, number]);
  // a long one (a class, a module body) at its members
  blocks = blocks.flatMap((b) => (b[1] - b[0] + 1 > max ? members(lines, b) : [b]));
  // a line or two on its own (an include, a macro) joins the block before (a Markdown heading is always a section)
  if (md) return blocks;
  const out: [number, number][] = [];
  for (const b of blocks) {
    let content = 0;
    for (let i = b[0]; i <= b[1]; i++) if (!blank(lines[i - 1])) content++;
    const last = out[out.length - 1];
    if (last && content <= 2 && b[1] - last[0] + 1 <= max) last[1] = b[1];
    else out.push([b[0], b[1]]);
  }
  return out;
}

/** A long block split where its members start: paragraphs at the indentation one level in from its first line. */
function members(lines: string[], [a, b]: [number, number]): [number, number][] {
  const head = indentOf(lines[a - 1]);
  let member = Infinity;
  for (let ln = a + 1; ln <= b; ln++) {
    const l = lines[ln - 1];
    // (a comment's continuation lines, " * …", say nothing about where the members are)
    if (!blank(l) && !COMMENT.test(l) && indentOf(l) > head) member = Math.min(member, indentOf(l));
  }
  if (member === Infinity) return [[a, b]];
  const starts = [a];
  for (let ln = a + 1; ln <= b; ln++) {
    const l = lines[ln - 1];
    if (!blank(l) && blank(lines[ln - 2]) && indentOf(l) === member && !CLOSER.test(l)) starts.push(ln);
  }
  return starts.map((s, k) => [s, (starts[k + 1] ?? b + 1) - 1]);
}
