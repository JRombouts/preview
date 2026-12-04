// Image previews in the diff: the rows, and the route that serves the bytes (image types only, sandboxed).

import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileRows, type Row } from "../web/src/rows.ts";
import type { FileDetail, FileEntry } from "../web/src/types.ts";

const tmp = mkdtempSync(path.join(os.tmpdir(), "review-img-test-"));
process.env.PREVIEW_DATA_DIR = path.join(tmp, "data");
process.env.PREVIEW_DB = path.join(tmp, "test.db");
process.env.PREVIEW_CLAUDE_PROJECTS = path.join(tmp, "claude-projects");

let R: typeof import("../server/reviews.ts");
before(async () => {
  R = await import("../server/reviews.ts");
});
after(async () => {
  (await import("../server/git.ts")).closeAllGit();
});

function sh(cwd: string, ...args: string[]) {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" },
  });
}

// 1×1 PNGs (red, then blue)
const png = (rgb: string) =>
  Buffer.from(
    rgb === "red"
      ? "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg=="
      : "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPj/HwADBwIAMCbHYQAAAABJRU5ErkJggg==",
    "base64",
  );
const svg = (fill: string) => `<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10">\n  <rect width="10" height="10" fill="${fill}"/>\n</svg>\n`;

test("image previews: rows for binary and SVG images, served with their type and a sandbox, nothing else served", async () => {
  const dir = path.join(tmp, "repo");
  mkdirSync(path.join(dir, "docs"), { recursive: true });
  sh(tmp, "init", "-q", "-b", "main", dir);
  writeFileSync(path.join(dir, "docs/logo.png"), png("red"));
  writeFileSync(path.join(dir, "docs/icon.svg"), svg("red"));
  writeFileSync(path.join(dir, "notes.txt"), "hello\n");
  sh(dir, "add", "-A");
  sh(dir, "commit", "-qm", "base");
  sh(dir, "checkout", "-qb", "feature");
  writeFileSync(path.join(dir, "docs/logo.png"), png("blue"));
  writeFileSync(path.join(dir, "docs/icon.svg"), svg("blue"));
  writeFileSync(path.join(dir, "docs/new.png"), png("red"));
  sh(dir, "add", "-A");
  sh(dir, "commit", "-qm", "change");

  const review = await R.createReview({ repoPath: dir, base: "main" });
  const { files } = await R.fileList(review, null, { ws: false, compare: null });
  const details = await R.fileDetails(
    review,
    null,
    files.map((f) => f.path),
    { ws: false, compare: null },
  );
  const by = new Map(details.map((d) => [d.path, d]));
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
  const rowsOf = (p: string, oldLines: string[] = [], newLines: string[] = []) =>
    fileRows(files.find((f) => f.path === p) as unknown as FileEntry, by.get(p) as unknown as FileDetail, oldLines, newLines, opts).rows;
  const kinds = (rows: Row[]) => rows.map((r) => r.t);

  // a changed PNG: before and after, no "Binary file" note
  const logo = rowsOf("docs/logo.png");
  assert.deepEqual(kinds(logo), ["file", "image", "end"]);
  const img = logo[1] as Extract<Row, { t: "image" }>;
  assert.equal(img.old?.ext, "png");
  assert.equal(img.new?.ext, "png");
  assert.notEqual(img.old!.sha, img.new!.sha);
  // an added one: only the after side
  const added = rowsOf("docs/new.png")[1] as Extract<Row, { t: "image" }>;
  assert.equal(added.old, null);
  assert.equal(added.new?.ext, "png");
  // an SVG: the preview, then its source diff
  const icon = rowsOf("docs/icon.svg", svg("red").split("\n").slice(0, -1), svg("blue").split("\n").slice(0, -1));
  assert.deepEqual(kinds(icon).slice(0, 3), ["file", "image", "line"]);
  assert.ok(kinds(icon).includes("line"));

  const app = (await import("../server/app.ts")).createApp();
  const get = (p: string) => app.request(p, { headers: { host: "localhost:4317" } });
  const res = await get(`/api/reviews/${review.id}/image/${img.new!.sha}?type=png`);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("content-type"), "image/png");
  assert.equal(res.headers.get("x-content-type-options"), "nosniff");
  assert.match(res.headers.get("content-security-policy") ?? "", /sandbox/);
  assert.deepEqual(Buffer.from(await res.arrayBuffer()), png("blue"));
  const sv = await get(`/api/reviews/${review.id}/image/${(icon[1] as Extract<Row, { t: "image" }>).new!.sha}?type=svg`);
  assert.equal(sv.headers.get("content-type"), "image/svg+xml");
  assert.match(sv.headers.get("content-security-policy") ?? "", /default-src 'none'.*sandbox/);
  assert.match(await sv.text(), /fill="blue"/);
  // never as a page or a script, whatever the request asks for
  for (const type of ["html", "svg+xml", "js", ""]) assert.equal((await get(`/api/reviews/${review.id}/image/${img.new!.sha}?type=${type}`)).status, 400, type);
  assert.equal((await get(`/api/reviews/${review.id}/image/nothex?type=png`)).status, 400);
});
