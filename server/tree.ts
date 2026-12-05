// The rest of a revision's code, beyond its change set: every file in its tree (for the file finder) and any of them
// to read (a search match or a thread outside the change). Read from git's objects at the revision's
// tree, like search, so it is exactly that version whatever the checkout holds now; never part of the review itself
// (no hunks, so no marks and no progress).

import path from "node:path";
import { blobAt, treeFiles } from "./changeset.ts";
import { gitFor } from "./git.ts";
import { HttpError, revision, type FileDetailDTO, type ReviewRow } from "./reviews.ts";

/** Bigger files are not shown: a minified bundle or a data dump read line by line helps nobody (and costs a lot). */
const MAX_BYTES = 2_000_000;
/** The file finder gets at most this many paths (a monorepo's tree can be much bigger). */
const MAX_PATHS = 100_000;

/** A file of the revision opened on its own: its text (by blob, like any other), or why it can't be shown. */
export interface OpenedDetailDTO extends FileDetailDTO {
  opened: { note?: string };
}

/** Every file of the revision (not submodules), in git's order. */
export async function revisionFiles(review: ReviewRow, seq: number | null): Promise<{ paths: string[]; truncated: boolean }> {
  const rev = revision(review.id, seq);
  const paths = await treeFiles(gitFor(review.workdir), rev.head_tree);
  return paths.length > MAX_PATHS ? { paths: paths.slice(0, MAX_PATHS), truncated: true } : { paths, truncated: false };
}

function cleanPath(p: unknown): string {
  const s = typeof p === "string" ? path.posix.normalize(p.trim()).replace(/^\.\//, "") : "";
  if (!s || s === "." || s === ".." || s.startsWith("../") || s.startsWith("/") || /[\0\n]/.test(s)) throw new HttpError(400, "bad path");
  return s;
}

/** Files of the revision to read, whether or not they are in the change set. */
export async function openFiles(review: ReviewRow, seq: number | null, paths: unknown[]): Promise<OpenedDetailDTO[]> {
  const rev = revision(review.id, seq);
  const git = gitFor(review.workdir);
  const out: OpenedDetailDTO[] = [];
  for (const p of paths.slice(0, 50).map(cleanPath)) {
    const base: OpenedDetailDTO = {
      path: p,
      oldPath: p,
      status: "",
      oldBlob: null,
      newBlob: null,
      oldLabel: "",
      newLabel: `r${rev.seq}`,
      hunks: [],
      add: {},
      del: {},
      ghosts: [],
      baseline: null,
      checkpoint: null,
      compare: null,
      binary: false,
      opened: {},
    };
    const sha = await blobAt(git, rev.head_tree, p);
    if (!sha) {
      out.push({ ...base, opened: { note: `There is no file ${p} in r${rev.seq}.` } });
      continue;
    }
    const size = Number((await git.tryRun(["cat-file", "-s", sha]))?.trim() ?? 0);
    if (size > MAX_BYTES) {
      out.push({ ...base, opened: { note: `Too big to show here (${(size / 1e6).toFixed(1)} MB).` } });
      continue;
    }
    // (blobText is null for a binary file)
    if ((await git.blobText(sha)) === null) out.push({ ...base, binary: true, opened: { note: "Binary file" } });
    else out.push({ ...base, newBlob: sha });
  }
  return out;
}
