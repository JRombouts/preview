// The start page's list, with stacks of branches kept together. A review whose latest revision is against another
// listed review's branch (in the same repository) is stacked on it: a stack is listed bottom up, indented, where its
// most recently updated review would be. Pure: the start page and the tests use it.

interface Listed {
  id: number;
  repo_path: string;
  gh_slug: string | null;
  head_branch?: string | null;
  /** the branch the latest revision is against (see server/base.ts) */
  last_base_branch?: string | null;
}

export interface StackRow<T extends Listed> {
  review: T;
  /** the review it is stacked on, and how far up the stack it is (0: not stacked, or the bottom) */
  on: T | null;
  depth: number;
}

export function stackRows<T extends Listed>(reviews: T[]): StackRow<T>[] {
  const repo = (r: Listed) => (r.gh_slug ?? r.repo_path).toLowerCase();
  const byBranch = new Map<string, T>();
  for (const r of reviews) if (r.head_branch) byBranch.set(`${repo(r)}\0${r.head_branch}`, r);
  const parent = new Map<number, T>();
  for (const r of reviews) {
    const p = r.last_base_branch ? byBranch.get(`${repo(r)}\0${r.last_base_branch}`) : undefined;
    if (p && p.id !== r.id) parent.set(r.id, p);
  }
  // a cycle (two reviews each against the other's branch, for a moment) is broken where it closes
  for (const r of reviews) {
    const seen = new Set([r.id]);
    let cur: T = r;
    for (let p = parent.get(cur.id); p; p = parent.get(cur.id)) {
      if (seen.has(p.id)) {
        parent.delete(cur.id);
        break;
      }
      seen.add(p.id);
      cur = p;
    }
  }
  const children = new Map<number, T[]>();
  for (const r of reviews) {
    const p = parent.get(r.id);
    if (p) children.set(p.id, [...(children.get(p.id) ?? []), r]);
  }
  const rows: StackRow<T>[] = [];
  const done = new Set<number>();
  const add = (r: T, depth: number) => {
    if (done.has(r.id)) return;
    done.add(r.id);
    rows.push({ review: r, on: parent.get(r.id) ?? null, depth });
    for (const c of children.get(r.id) ?? []) add(c, depth + 1);
  };
  for (const r of reviews) {
    let bottom = r;
    for (let p = parent.get(r.id); p; p = parent.get(p.id)) bottom = p;
    add(bottom, 0);
  }
  return rows;
}
