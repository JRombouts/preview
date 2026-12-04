// Guided tours in agents' replies: the stops between <!-- tour --> and <!-- /tour -->, one per line, and which file
// of the change set a stop means.

import { test } from "node:test";
import assert from "node:assert/strict";
import { tourOf } from "../server/handoff.ts";
import { resolveStop } from "../web/src/tour.ts";

test("a tour: numbered or bulleted stops, a line or a range, any dash, notes over several lines; the text around it kept", () => {
  const reply = [
    "This change adds discount codes.",
    "",
    "<!-- tour -->",
    "1. `src/cart.py:11-13` — `total` takes a discount;",
    "   rounding happens once, on the gross.",
    "2) `./src/codes.py:2` - the codes",
    "- `docs/guide.md:3`: what customers read",
    "3. `src/checkout.py:46`",
    "<!-- /tour -->",
    "",
    "Not covered: the refund path.",
  ].join("\n");
  const t = tourOf(reply)!;
  assert.equal(t.before, "This change adds discount codes.");
  assert.equal(t.after, "Not covered: the refund path.");
  assert.deepEqual(t.stops, [
    { path: "src/cart.py", line: 11, end: 13, note: "`total` takes a discount; rounding happens once, on the gross." },
    { path: "src/codes.py", line: 2, end: 2, note: "the codes" },
    { path: "docs/guide.md", line: 3, end: 3, note: "what customers read" },
    { path: "src/checkout.py", line: 46, end: 46, note: "" },
  ]);
  // an unclosed tour runs to the end; none, or no stops, is no tour
  assert.equal(tourOf("<!-- tour -->\n1. `a.py:1` — x")!.stops.length, 1);
  assert.equal(tourOf("1. `a.py:1` — a numbered list is not a tour"), null);
  assert.equal(tourOf("<!-- tour -->\nno stops here\n<!-- /tour -->"), null);
  // a backwards range is one line
  assert.deepEqual(tourOf("<!-- tour -->\n1. `a.py:9-3` — x")!.stops[0], { path: "a.py", line: 9, end: 9, note: "x" });
});

test("a stop's file: as written, or the one file in the change set it is the end of", () => {
  const files = ["src/render/bsdf.cpp", "src/render/python/bsdf.cpp", "include/mitsuba/render/scene.h"];
  assert.equal(resolveStop("src/render/bsdf.cpp", files), "src/render/bsdf.cpp");
  assert.equal(resolveStop("render/scene.h", files), "include/mitsuba/render/scene.h");
  assert.equal(resolveStop("bsdf.cpp", files), null, "ambiguous: two files end with it");
  assert.equal(resolveStop("src/missing.cpp", files), null);
});
