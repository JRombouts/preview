// Who can be @mentioned on the pull request, for autocompletion: the people already on it first (its author, then
// whoever commented, latest first), then GitHub's own suggestions for the repository (its mentionable users, the
// list github.com completes from). Bots and the reviewer themselves are left out.

import { q } from "./db.ts";
import { gh } from "./github.ts";
import { prStatus, type ReviewRow } from "./reviews.ts";
import { reviewPrefs } from "./authoring.ts";

export interface GhUserHit {
  login: string;
  name: string | null;
  /** why they are suggested first: "author" of the PR, or "commented" on it */
  why: "author" | "commented" | null;
}

const CACHE_MS = 10 * 60_000;
const cache = new Map<string, { at: number; users: Promise<{ login: string; name: string | null }[]> }>();

/** GitHub's mentionable users of the repository matching `query` (login or name), cached for a while. */
function mentionable(slug: string, query: string): Promise<{ login: string; name: string | null }[]> {
  const key = `${slug.toLowerCase()}|${query.toLowerCase()}`;
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < CACHE_MS) return hit.users;
  const [owner, name] = slug.split("/");
  const gql = `query($owner: String!, $name: String!, $q: String!) {
    repository(owner: $owner, name: $name) { mentionableUsers(first: 15, query: $q) { nodes { login name } } } }`;
  const users = gh(["api", "graphql", "-f", `query=${gql}`, "-f", `owner=${owner}`, "-f", `name=${name}`, "-f", `q=${query}`]).then((out) => {
    const nodes = (JSON.parse(out) as any)?.data?.repository?.mentionableUsers?.nodes ?? [];
    return nodes.filter((n: any) => typeof n?.login === "string").map((n: any) => ({ login: n.login as string, name: (n.name as string) || null }));
  });
  cache.set(key, { at: Date.now(), users });
  if (cache.size > 500) cache.delete(cache.keys().next().value!);
  users.catch(() => cache.delete(key)); // a failure is not remembered
  return users;
}

const isBot = (login: string) => /\[bot\]$/i.test(login);
const matches = (u: { login: string; name: string | null }, query: string) => {
  const s = query.toLowerCase();
  return (
    !s ||
    u.login.toLowerCase().startsWith(s) ||
    (u.name ?? "")
      .toLowerCase()
      .split(/\s+/)
      .some((w) => w.startsWith(s))
  );
};

/** Suggestions for `@query` on this review's pull request (at most `limit`). Never throws: GitHub's part is optional. */
export async function githubUsers(review: ReviewRow, query: string, limit = 10): Promise<GhUserHit[]> {
  if (!review.gh_slug || !review.pr_number) return [];
  const me = (reviewPrefs(review).ghLogin ?? "").toLowerCase();
  const out: GhUserHit[] = [];
  const seen = new Set<string>([me]);
  const add = (u: { login: string; name: string | null }, why: GhUserHit["why"]) => {
    const k = u.login.toLowerCase();
    if (seen.has(k) || isBot(u.login) || !matches(u, query)) return;
    seen.add(k);
    out.push({ login: u.login, name: u.name, why });
  };
  const author = prStatus(review)?.author;
  if (author) add({ login: author, name: null }, "author");
  for (const r of q<{ author: string }>(
    `select c.author, max(c.created_at) as at from comments c join threads t on t.id = c.thread_id
      where t.review_id = ? and c.author like 'github:%' group by c.author order by at desc`,
    review.id,
  ))
    add({ login: r.author.slice("github:".length), name: null }, "commented");
  try {
    for (const u of await mentionable(review.gh_slug, query)) {
      const known = out.find((x) => x.login.toLowerCase() === u.login.toLowerCase());
      if (known) known.name ??= u.name;
      else add(u, null);
    }
  } catch {
    /* offline, or gh not signed in: the people on the PR still come up */
  }
  return out.slice(0, limit);
}
