// The repository as a whole, for the "where does this change land" map: every directory's size, plus the size
// of each file the client asks about (the changed files, which it lays out individually).
//
// Sizes are blob sizes from the revision's trees, read locally with lazy fetching disabled: a blob-less PR clone
// would otherwise fetch every blob it lacks. Unknown sizes are estimated (and counted). A file's weight is capped
// so that one checked-in dataset or model does not flatten the rest of the map, and binary assets (images, PDFs,
// archives, model weights) count for little: the map is about code. The real size is still reported.

import { runRaw } from "./git.ts";
import { revision, type ReviewRow } from "./reviews.ts";

const WEIGHT_CAP = 256 * 1024;
const BINARY_CAP = 8 * 1024;
const BINARY =
  /(\.min\.js|\.map|\.(svg|png|jpe?g|gif|webp|bmp|tiff?|ico|icns|psd|pdf|zip|gz|tgz|bz2|xz|7z|tar|jar|whl|so|dylib|dll|exe|bin|o|a|pyc|npy|npz|pkl|pt|pth|onnx|h5|hdf5|ckpt|safetensors|tflite|mp3|mp4|mov|avi|mkv|wav|flac|ogg|webm|woff2?|ttf|otf|eot|sqlite|db|parquet|feather|arrow))$/i;

/** How much area a file gets on the map. */
function weightOf(path: string, bytes: number): number {
  return Math.max(1, Math.min(bytes, BINARY.test(path) ? BINARY_CAP : WEIGHT_CAP));
}

interface Listing {
  /** path -> bytes (null: blob not available locally) */
  sizes: Map<string, number | null>;
  median: number;
}

const cache = new Map<string, Promise<Listing>>();

export async function listTree(dir: string, tree: string): Promise<Listing> {
  const env = { GIT_NO_LAZY_FETCH: "1" };
  const ls = await runRaw(dir, ["ls-tree", "-r", "-z", tree], { env });
  if (ls.code !== 0) throw new Error(`ls-tree ${tree}: ${ls.stderr.trim()}`);
  const entries: { path: string; sha: string }[] = [];
  for (const rec of ls.stdout.toString("utf8").split("\0")) {
    const tab = rec.indexOf("\t");
    if (tab < 0) continue;
    const [, type, sha] = rec.slice(0, tab).split(" ");
    if (type !== "blob") continue; // submodules: not part of this repository's code
    entries.push({ path: rec.slice(tab + 1), sha });
  }
  const sizes = new Map<string, number | null>(entries.map((e) => [e.path, null]));
  // In a partial clone with lazy fetching off, cat-file does not answer "missing" for an absent blob: it dies.
  // So first ask which objects are absent (rev-list reports them without fetching), then size the others.
  const rl = await runRaw(dir, ["rev-list", "--objects", "--missing=print", "--no-object-names", tree], { env });
  const missing = new Set(
    rl.code === 0
      ? rl.stdout
          .toString("utf8")
          .split("\n")
          .filter((l) => l.startsWith("?"))
          .map((l) => l.slice(1))
      : [],
  );
  const present = entries.filter((e) => !missing.has(e.sha));
  let from = 0;
  for (let tries = 0; from < present.length && tries < 3; tries++) {
    const bc = await runRaw(dir, ["cat-file", "--batch-check=%(objectsize)"], {
      env,
      input:
        present
          .slice(from)
          .map((e) => e.sha)
          .join("\n") + "\n",
    });
    const lines = bc.stdout.toString("utf8").split("\n");
    lines.pop(); // after the last newline: incomplete or empty
    lines.forEach((l, i) => /^\d+$/.test(l) && sizes.set(present[from + i].path, Number(l))); // else "<sha> missing"
    if (bc.code === 0) break;
    from += lines.length + 1; // the blob it died on stays unknown (estimated)
  }
  const known = [...sizes.values()].filter((n): n is number => n !== null).sort((a, b) => a - b);
  return { sizes, median: known.length ? known[known.length >> 1] : 4000 };
}

function listing(dir: string, tree: string): Promise<Listing> {
  const key = `${dir}|${tree}`;
  let p = cache.get(key);
  if (!p) {
    p = listTree(dir, tree);
    p.catch(() => cache.delete(key));
    cache.set(key, p);
    if (cache.size > 8) cache.delete(cache.keys().next().value!);
  }
  return p;
}

export interface RepoMapDTO {
  rev: number;
  /** [dir ("" = root), weight of the files directly in it that were not asked about, their count] */
  dirs: [string, number, number][];
  /** [bytes, map weight] of each asked-about path (head tree, else base tree for deleted files); absent if unknown */
  sizes: Record<string, [number, number]>;
  /** files whose size was not available locally (estimated) */
  estimated: number;
  files: number;
}

export async function repoMap(review: ReviewRow, seq: number | null, paths: string[]): Promise<RepoMapDTO> {
  const rev = revision(review.id, seq);
  const head = await listing(review.workdir, rev.head_tree);
  const asked = new Set(paths);
  const dirs = new Map<string, [number, number]>();
  let estimated = 0;
  for (const [p, n] of head.sizes) {
    if (asked.has(p)) continue;
    if (n === null) estimated++;
    const slash = p.lastIndexOf("/");
    const d = slash < 0 ? "" : p.slice(0, slash);
    const cur = dirs.get(d) ?? [0, 0];
    cur[0] += weightOf(p, n ?? head.median);
    cur[1]++;
    dirs.set(d, cur);
  }
  const sizes: Record<string, [number, number]> = {};
  let base: Listing | null = null;
  for (const p of asked) {
    let n = head.sizes.get(p);
    if (n === undefined) {
      base ??= await listing(review.workdir, rev.base_tree).catch(() => null);
      n = base?.sizes.get(p);
    }
    if (typeof n === "number") sizes[p] = [n, weightOf(p, n)];
  }
  return { rev: rev.seq, dirs: [...dirs].map(([d, [w, c]]) => [d, w, c]), sizes, estimated, files: head.sizes.size };
}
