// A smoke test in a real browser: the server, the built UI, and a pull request from a stand-in GitHub (a local
// "upstream" repository that github.com/acme/shop is redirected to, and a fake `gh`), driven through the main flows.
// It catches what typecheck and the unit tests can't: the UI failing at runtime, or a flow that no longer connects.
//
// Needs the built UI (npm ci or npm run build) and a headless Chromium: `npx playwright-core install --only-shell
// chromium`, or PREVIEW_E2E_BROWSER=<path to a Chromium executable>. Nothing reaches GitHub.

import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { chromium, type Browser, type Page } from "playwright-core";

const ROOT = path.resolve(import.meta.dirname, "../..");
const tmp = mkdtempSync(path.join(os.tmpdir(), "preview-e2e-"));
const gitEnv = {
  ...process.env,
  GIT_AUTHOR_NAME: "dana",
  GIT_AUTHOR_EMAIL: "dana@example.com",
  GIT_COMMITTER_NAME: "dana",
  GIT_COMMITTER_EMAIL: "dana@example.com",
};
const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8", env: gitEnv }).trim();

const CART = [
  "class Cart:",
  "    def __init__(self):",
  "        self.items = []",
  "",
  "    def total(self, prices):",
  "        return sum(prices[s] * q for s, q in self.items)",
  "",
];
const PRICES = ['PRICES = {"apple": 0.5, "pear": 0.75}', "", "", "def unit_price(sku):", "    return PRICES[sku]", ""];
const GUIDE = ["# Checkout", "", "Customers pay the total of their cart.", "", "## Refunds", "", "Refunds go back to the card.", ""];

let server: ChildProcess | null = null;
let browser: Browser | null = null;
let base = "";
let reviewId = 0;
let headSha = "";
let work = "";
const ghLog = path.join(tmp, "gh.log");

/** The pull request: main has the cart, its prices and a guide; the PR adds a discount and a paragraph about codes. */
function makeRepos() {
  const upstream = path.join(tmp, "upstream.git");
  const work = path.join(tmp, "shop");
  mkdirSync(path.join(work, "src"), { recursive: true });
  mkdirSync(path.join(work, "docs"));
  git(tmp, "init", "-q", "--bare", "-b", "main", upstream);
  git(work, "init", "-q", "-b", "main");
  writeFileSync(path.join(work, "src/cart.py"), CART.join("\n"));
  writeFileSync(path.join(work, "docs/guide.md"), GUIDE.join("\n"));
  writeFileSync(path.join(work, "src/prices.py"), PRICES.join("\n"));
  git(work, "add", "-A");
  git(work, "commit", "-q", "-m", "e2e: cart and guide");
  // github.com/acme/shop is the local upstream (git's own redirection: nothing goes to GitHub)
  git(work, "remote", "add", "origin", "https://github.com/acme/shop.git");
  git(work, "config", `url.${upstream}.insteadOf`, "https://github.com/acme/shop.git");
  git(work, "push", "-q", "origin", "main");
  git(work, "checkout", "-q", "-b", "discounts");
  writeFileSync(
    path.join(work, "src/cart.py"),
    CART.join("\n").replace(
      "    def total(self, prices):\n        return sum(prices[s] * q for s, q in self.items)",
      "    def total(self, prices, discount=0.0):\n        gross = sum(prices[s] * q for s, q in self.items)\n        return round(gross * (1 - discount), 2)",
    ),
  );
  writeFileSync(
    path.join(work, "docs/guide.md"),
    GUIDE.join("\n").replace(
      "Customers pay the total of their cart.",
      "Customers pay the total of their cart, minus their discount code.\n\nA code takes 10% off.",
    ),
  );
  git(work, "commit", "-q", "-am", "Discount codes");
  git(work, "push", "-q", "origin", "discounts:refs/pull/42/head");
  headSha = git(work, "rev-parse", "HEAD");
  return work;
}

/** A stand-in for `gh`: the pull request, its comments (kept in a state file, as GitHub would), and what is posted. */
function fakeGh(): string {
  const state = path.join(tmp, "gh-state.json");
  const colleague = {
    id: 501,
    pull_request_review_id: 401,
    in_reply_to_id: null,
    user: { login: "dana", type: "User" },
    body: "I kept the discount on the gross on purpose.",
    path: "src/cart.py",
    line: 7,
    original_line: 7,
    side: "RIGHT",
    commit_id: headSha,
    original_commit_id: headSha,
    subject_type: "line",
    html_url: "https://github.com/acme/shop/pull/42#discussion_r501",
    created_at: "2026-12-01T10:00:00Z",
    updated_at: "2026-12-01T10:00:00Z",
  };
  writeFileSync(state, JSON.stringify({ next: 9000, reviewComments: [colleague], issueComments: [], reviews: [] }));
  const script = path.join(tmp, "gh.mjs");
  writeFileSync(
    script,
    `#!/usr/bin/env node
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
const args = process.argv.slice(2);
const input = args.includes("--input") ? readFileSync(0, "utf8") : "";
appendFileSync(${JSON.stringify(ghLog)}, JSON.stringify({ args, input }) + "\\n");
const S = JSON.parse(readFileSync(${JSON.stringify(state)}, "utf8"));
const out = (x) => process.stdout.write(typeof x === "string" ? x : JSON.stringify(x));
const at = "2026-12-04T10:00:00Z";
const me = { login: "you", type: "User" };
if (args[0] === "repo" && args[1] === "view")
  out({ defaultBranchRef: { name: "main" }, description: "A small shop.", url: "https://github.com/acme/shop" });
else if (args[0] === "pr" && args[1] === "view")
  out({ number: 42, title: "Discount codes", body: "Adds discount codes.", url: "https://github.com/acme/shop/pull/42", baseRefName: "main", headRefName: "discounts", headRefOid: ${JSON.stringify(headSha)}, baseRefOid: "", author: { login: "dana" }, state: "OPEN", isDraft: false });
else if (args[0] === "api" && args[1] === "user") out("you\\n");
else if (args[0] === "api" && args[1] === "graphql" && args.some((a) => a.includes("mentionableUsers")))
  out({ data: { repository: { mentionableUsers: { nodes: [{ login: "dana", name: "Dana Reyes" }, { login: "sam", name: "Sam Okafor" }] } } } });
else if (args[0] === "api" && args[1] === "graphql" && args.some((a) => a.includes("reviewRequests")))
  out({ data: { repository: { pullRequest: { reviewDecision: null, reviews: { nodes: S.reviews.map((r) => ({ state: r.state, submittedAt: r.submitted_at, author: { __typename: r.user.type, login: r.user.login } })) }, reviewRequests: { nodes: [] } } } } });
else if (args[0] === "api" && args[1] === "graphql") out([{}]);
else if (args[0] === "api" && args[1] === "--paginate") {
  const p = args[3];
  out([p.includes("/issues/") ? S.issueComments : p.includes("/reviews") ? S.reviews : S.reviewComments]);
} else if (args[0] === "api" && args[1] === "-X" && args[2] === "POST") {
  const p = args[3];
  const b = JSON.parse(input);
  const id = S.next++;
  if (p.endsWith("/reviews")) {
    const state = { APPROVE: "APPROVED", REQUEST_CHANGES: "CHANGES_REQUESTED", COMMENT: "COMMENTED" }[b.event];
    const r = { id, user: me, body: b.body ?? "", state, html_url: "https://github.com/acme/shop/pull/42#pullrequestreview-" + id, submitted_at: at };
    S.reviews.push(r);
    for (const c of b.comments ?? []) {
      const cid = S.next++;
      S.reviewComments.push({ id: cid, pull_request_review_id: id, in_reply_to_id: null, user: me, body: c.body, path: c.path, line: c.line, original_line: c.line, side: c.side, commit_id: b.commit_id, original_commit_id: b.commit_id, subject_type: "line", html_url: "https://github.com/acme/shop/pull/42#discussion_r" + cid, created_at: at, updated_at: at });
    }
    out(r);
  } else {
    const c = { id, user: me, body: b.body, html_url: "https://github.com/acme/shop/pull/42#c" + id, created_at: at, updated_at: at };
    (p.includes("/issues/") ? S.issueComments : S.reviewComments).push(c);
    out(c);
  }
  writeFileSync(${JSON.stringify(state)}, JSON.stringify(S));
} else {
  process.stderr.write("fake gh: unexpected " + args.join(" "));
  process.exit(1);
}
`,
    { mode: 0o755 },
  );
  return script;
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.listen(0, "127.0.0.1", () => {
      const { port } = s.address() as net.AddressInfo;
      s.close(() => resolve(port));
    });
    s.on("error", reject);
  });
}

before(async () => {
  assert.ok(existsSync(path.join(ROOT, "dist/index.html")), "the UI is not built: run `npm run build` first");
  work = makeRepos();
  const gh = fakeGh();
  const port = await freePort();
  base = `http://localhost:${port}`;
  mkdirSync(path.join(tmp, "claude-projects"));
  mkdirSync(path.join(tmp, "data"));
  server = spawn(process.execPath, [path.join(ROOT, "bin/preview.js"), "serve", "--no-open"], {
    cwd: ROOT,
    env: {
      ...gitEnv,
      PREVIEW_PORT: String(port),
      PREVIEW_DATA_DIR: path.join(tmp, "data"),
      PREVIEW_DB: path.join(tmp, "data/review.db"),
      PREVIEW_GH: gh,
      PREVIEW_CLAUDE_PROJECTS: path.join(tmp, "claude-projects"),
      PREVIEW_POLL_MS: "600000",
      PREVIEW_GH_POLL_MS: "600000",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let log = "";
  await new Promise<void>((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(`the server did not start:\n${log}`)), 30_000);
    const seen = (d: Buffer) => {
      log += d;
      if (log.includes("listening on")) (clearTimeout(t), resolve());
    };
    server!.stdout!.on("data", seen);
    server!.stderr!.on("data", (d) => (log += d));
    server!.on("exit", (code) => reject(new Error(`the server exited (${code}):\n${log}`)));
  });
  const res = await fetch(`${base}/api/reviews`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-review": "1" },
    body: JSON.stringify({ pr: "https://github.com/acme/shop/pull/42", repoPath: work }),
  });
  assert.equal(res.status, 200, await res.clone().text());
  reviewId = ((await res.json()) as { id: number }).id;
  browser = await chromium.launch(process.env.PREVIEW_E2E_BROWSER ? { executablePath: process.env.PREVIEW_E2E_BROWSER } : {});
});

after(async () => {
  await browser?.close();
  server?.kill();
});

async function open(id = reviewId): Promise<{ page: Page; errors: string[] }> {
  const page = await browser!.newPage({ viewport: { width: 1400, height: 1000 } });
  const errors: string[] = [];
  page.on("pageerror", (e) => errors.push(String(e)));
  page.on("console", (m) => m.type() === "error" && errors.push(m.text()));
  await page.goto(`${base}/#/r/${id}`);
  await page.locator(".line").first().waitFor();
  return { page, errors };
}

const posts = () =>
  readFileSync(ghLog, "utf8")
    .trim()
    .split("\n")
    .map((l) => JSON.parse(l) as { args: string[]; input: string })
    .filter((c) => c.args.slice(0, 3).join(" ") === "api -X POST");

test(
  "a colleague's pull request: their comment is there; a comment with an @mention goes into the review; search finds code, also outside the change; Markdown renders; the review is submitted",
  { timeout: 120_000 },
  async () => {
    const { page, errors } = await open();

    // the files and the colleague's comment from GitHub
    const tree = await page.locator(".tree").textContent();
    assert.match(tree ?? "", /cart\.py/);
    assert.match(tree ?? "", /guide\.md/);
    await page.locator(".thread", { hasText: "on purpose" }).first().waitFor();
    await page.locator(".topbar button", { hasText: "Review on GitHub" }).waitFor();

    // a comment on the first change, mentioning the author (suggested as you type), into the review
    await page.keyboard.press("j");
    await page.keyboard.press("c");
    const box = page.locator(".thread-row .composer textarea");
    await box.waitFor();
    await box.pressSequentially("Why round here, @da");
    await page.locator(".mentions .mention", { hasText: "author of this PR" }).waitFor();
    await box.press("Tab");
    await box.pressSequentially("?");
    assert.equal(await box.inputValue(), "Why round here, @dana ?");
    assert.equal(await page.locator(".composer button.primary").textContent(), "Add to review");
    await page.locator(".composer button.primary").click();
    await page.locator(".tag.pending").first().waitFor();
    await page.locator(".topbar button", { hasText: "Finish your review (1)" }).waitFor();
    assert.equal(posts().length, 0, "nothing goes to GitHub before the review is submitted");

    // search: `/`, a word, Enter goes to that line
    await page.keyboard.press("Escape");
    await page.keyboard.press("/");
    const search = page.locator(".palette input");
    await search.pressSequentially("gross");
    await page.locator(".pitem", { hasText: "gross =" }).first().waitFor();
    assert.equal(((await page.locator(".palette .psection").first().textContent()) ?? "").trim(), "src/cart.py");
    await search.press("Enter");
    await page.locator(".line.cursor", { hasText: "gross =" }).waitFor();
    // a match outside the change set opens its file to read (after the change set); Close puts it away
    await page.keyboard.press("/");
    await search.pressSequentially("unit_price");
    await page.locator(".palette .psection", { hasText: "src/prices.py · not in this change" }).waitFor();
    await search.press("Enter");
    await page.locator(".line.cursor", { hasText: "def unit_price" }).waitFor();
    const opened = page.locator(".file-head:not(.sticky)", { hasText: "src/prices.py" });
    await opened.locator(".tag", { hasText: "not in this change" }).waitFor();
    assert.match((await opened.locator(".counts").textContent()) ?? "", /^5 lines$/);
    assert.equal(await opened.locator("button", { hasText: /Mark reviewed/ }).count(), 0, "nothing to review in it");
    // … and the keys that mark change nothing there
    const progress = async () =>
      ((await (await fetch(`${base}/api/reviews/${reviewId}/files`, { headers: { "x-review": "1" } })).json()) as { progress: unknown }).progress;
    const before = await progress();
    await page.keyboard.press("r");
    await page.keyboard.press("Space");
    await page.keyboard.press("Shift+R");
    await page.locator(".toast", { hasText: "not part of the change" }).waitFor();
    assert.deepEqual(await progress(), before);
    await opened.locator("button", { hasText: "Close" }).click();
    await opened.waitFor({ state: "detached" });

    // the guide, rendered, with the change marked
    await page
      .locator(".tree *", { hasText: /^guide\.md$/ })
      .last()
      .click();
    await page.keyboard.press("Escape");
    await page.keyboard.press("d");
    await page.locator(".mdrow.md-mod").first().waitFor();
    assert.match((await page.locator(".mdrow.md-mod").first().textContent()) ?? "", /discount code/);
    await page.keyboard.press("d");
    await page.locator(".line").first().waitFor();

    // the review: what will be posted, then approve
    await page.locator(".topbar button", { hasText: "Finish your review" }).click();
    await page.locator(".gh-item").first().waitFor();
    assert.equal(await page.locator(".gh-item").count(), 1);
    assert.match((await page.locator(".gh-item .tag").textContent()) ?? "", /on the line/);
    await page.locator(".gh-summary").fill("Looks good.");
    await page.locator(".gh-events label", { hasText: "Approve" }).locator("input").check();
    await page.locator(".gh-review button.primary", { hasText: "Submit review" }).click();
    await page.locator(".gh-review a[href*='pullrequestreview']").waitFor();
    const [review] = posts();
    assert.equal(review.args[3], "repos/acme/shop/pulls/42/reviews");
    const sent = JSON.parse(review.input);
    assert.equal(sent.event, "APPROVE");
    assert.equal(sent.body, "Looks good.");
    assert.deepEqual(
      sent.comments.map((c: { body: string }) => c.body),
      ["Why round here, @dana ?"],
    );
    await page.locator(".gh-review button", { hasText: "Done" }).click();
    await page.locator(".topbar button", { hasText: "Review on GitHub" }).waitFor();
    assert.equal(await page.locator(".tag.pending").count(), 0);

    // the overview asks GitHub where the pull request stands: approved, by whom on hover
    await page.goto(`${base}/#/`);
    const state = page.locator(".ritem .prstate");
    await state.filter({ hasText: "approved" }).waitFor();
    assert.equal(await state.getAttribute("title"), "Approved by you");

    assert.deepEqual(errors, [], "no errors in the page");
    await page.close();
  },
);

test(
  "exploring a codebase: plain code read in definitions, its own templates, search, definitions and usages, no pull request",
  { timeout: 120_000 },
  async () => {
    const res = await fetch(`${base}/api/reviews`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-review": "1" },
      body: JSON.stringify({ explore: "acme/shop", repoPath: work }),
    });
    assert.equal(res.status, 200, await res.clone().text());
    const exploreId = ((await res.json()) as { id: number }).id;
    const { page, errors } = await open(exploreId);

    // plain code: no +/- signs, a line count instead of +N −0, "read" rather than "reviewed"
    await page.locator(".screen.explore").waitFor();
    assert.equal(await page.locator(".line .sign").first().isVisible(), false);
    assert.match((await page.locator(".file-head .counts").first().textContent()) ?? "", /^\d+ lines$/);
    await page.locator(".file-head button", { hasText: "Mark read" }).first().waitFor();
    assert.equal(await page.locator(".topbar button", { hasText: /Review on GitHub|Finish your review/ }).count(), 0, "no pull request");

    // the codebase's templates
    await page.locator(".overview h4", { hasText: "Understand this codebase" }).waitFor();
    const tpls = await page.locator(".overview .tpl b").allTextContents();
    assert.deepEqual(tpls.slice(0, 2), ["Architecture overview", "Key concepts"]);

    // read in definitions: j stops at the class, r marks it read and moves on
    await page
      .locator(".tree *", { hasText: /^cart\.py$/ })
      .last()
      .click();
    await page.keyboard.press("j");
    await page.locator(".line.cursor", { hasText: "class Cart" }).waitFor();
    await page.keyboard.press("r");
    await page.waitForFunction(() => /^[1-9]\d*\/\d+ lines read/.test(document.querySelector(".topprog")?.getAttribute("title") ?? ""));

    // an agent's answer is just that: no "Next: decide" (there are no next steps to take with a codebase)
    const answer = await fetch(`${base}/api/reviews/${exploreId}/threads`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-review": "1" },
      body: JSON.stringify({ body: "It is a shop.", author: "claude" }),
    });
    assert.equal(answer.status, 200);
    await page
      .locator(".panel button", { hasText: /^Threads/ })
      .first()
      .click();
    await page.locator(".thread", { hasText: "It is a shop." }).waitFor();
    assert.equal(await page.locator(".topbar .next-btn").count(), 0);

    // search
    await page.keyboard.press("/");
    await page.locator(".palette input").pressSequentially("prices");
    await page.locator(".palette .psection", { hasText: "src/cart.py" }).first().waitFor();
    await page.keyboard.press("Escape");

    // go to a definition (g d: one of the names on the cursor line), back (g b), Ctrl/⌘-click a name, its usages (g r)
    await page.keyboard.press("/");
    await page.locator(".palette input").pressSequentially("PRICES[sku]");
    await page.locator(".pitem", { hasText: "return PRICES[sku]" }).first().waitFor();
    await page.keyboard.press("Enter");
    const use = page.locator(".line.cursor", { hasText: "return PRICES[sku]" });
    const definition = page.locator(".line.cursor", { hasText: 'PRICES = {"apple"' });
    await use.waitFor();
    await page.keyboard.press("g");
    await page.keyboard.press("d");
    await page.locator(".palette .pitem", { hasText: /^sku/ }).waitFor();
    await page.locator(".palette input").pressSequentially("PRI");
    await page.keyboard.press("Enter");
    await definition.waitFor();
    assert.equal(await page.locator(".palette").count(), 0, "one definition: straight there");
    await page.keyboard.press("g");
    await page.keyboard.press("b");
    await use.waitFor();
    const at = await page.evaluate(() => {
      // the middle of the word PRICES on that line
      const line = [...document.querySelectorAll(".line")].find((l) => l.textContent?.includes("return PRICES[sku]"))!;
      const walker = document.createTreeWalker(line, NodeFilter.SHOW_TEXT);
      for (let t = walker.nextNode(); t; t = walker.nextNode()) {
        const i = t.textContent!.indexOf("PRICES");
        if (i < 0) continue;
        const range = document.createRange();
        range.setStart(t, i);
        range.setEnd(t, i + 6);
        const r = range.getBoundingClientRect();
        return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
      }
      return null;
    });
    assert.ok(at);
    await page.keyboard.down("Control");
    await page.mouse.click(at.x, at.y);
    await page.keyboard.up("Control");
    await definition.waitFor();
    await page.keyboard.press("g");
    await page.keyboard.press("r");
    await page.locator(".palette .psection", { hasText: "Definitions of PRICES" }).waitFor();
    await page.locator(".palette .pitem", { hasText: "return PRICES[sku]" }).click();
    await use.waitFor();

    // new commits on GitHub: a sync makes a new revision, and "Δ since r1" shows them as a diff (not as plain code)
    git(work, "checkout", "-q", "main");
    writeFileSync(path.join(work, "docs/guide.md"), GUIDE.join("\n").replace("Refunds go back to the card.", "Refunds go back to the card, within 14 days."));
    git(work, "commit", "-q", "-am", "refunds");
    git(work, "push", "-q", "origin", "main");
    git(work, "checkout", "-q", "discounts");
    const sync = await fetch(`${base}/api/reviews/${exploreId}/refresh`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-review": "1" },
      body: JSON.stringify({ github: true }),
    });
    assert.equal(((await sync.json()) as { seq: number }).seq, 2);
    await page.reload();
    await page.locator(".line").first().waitFor();
    await page.locator(".topbar select").nth(1).selectOption({ label: "Δ since r1" });
    await page.locator(".line.add", { hasText: "within 14 days" }).waitFor();
    assert.equal(await page.locator(".screen.explore").count(), 0, "the diff looks like a diff");
    assert.equal(await page.locator(".line.add .sign").first().isVisible(), true);

    assert.deepEqual(errors, [], "no errors in the page");
    await page.close();
  },
);
