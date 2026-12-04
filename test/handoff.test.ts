// Where threads stand when the reviewer is done (the "Next steps" card), on the shape of a real review.

import { test } from "node:test";
import assert from "node:assert/strict";
import { classifyThread, unansweredOnGithub, type ThreadLike } from "../server/handoff.ts";

let n = 0;
const c = (author: string, body: string, url: string | null = null) => ({ id: ++n, author, body, url });
const handoff = (what: string) => `Agreed, here is the change.\n\n> @session ${what}\n> in two places.`;
const gh = (id: number) => `https://github.com/o/r/pull/1#discussion_r${id}`;
const t = (id: number, ...comments: ThreadLike["comments"]): ThreadLike => ({ id, status: "open", comments });

test("next steps: queued hand-offs, unanswered GitHub comments, agent answers without a decision, information", () => {
  const threads = [
    t(2, c("me", "@claude this is vague"), c("claude", "You're right."), c("me", "@claude OK, go ahead."), c("claude", handoff("replace the sentence"))),
    t(3, c("github:teammate", "private imports?", gh(1)), c("me", "@claude Agreed: a code smell."), c("claude", handoff("make the helpers public"))),
    t(4, c("github:teammate", "kw args?", gh(2))),
    t(
      5,
      c("github:teammate", "returns full resolution", gh(3)),
      c("github:teammate", "same in board_observations.py", gh(4)),
      c("me", "@claude say luminance"),
      c("claude", handoff("fix the docstrings")),
    ),
    t(
      6,
      c("github:teammate", "initializer needed?", gh(5)),
      c("me", "@claude can you look into this?"),
      c("claude", "Probably fine, but I can't confirm it from here."),
    ),
    t(7, c("github:teammate", "missing -0.5?", gh(6)), c("me", "@claude take a look."), c("claude", "The line is correct: the floor cancels it.")),
    t(
      8,
      c("github:teammate", "all kw?", gh(7)),
      c("me", "@claude: I will add this to AGENTS.md"),
      c("claude", handoff("pass keyword arguments")),
      c("me", "@claude OK, changed AGENTS.md"),
      c("claude", handoff("also first-party only")),
    ),
    t(9, c("github:JRombouts", "@teammate Main changes: …", "https://github.com/o/r/pull/1#issuecomment-9")),
    t(10, c("github:teammate", "Review done", "https://github.com/o/r/pull/1#pullrequestreview-10")),
    t(11, c("me", "@claude 5MP cameras too"), c("claude", handoff("drop the 3MP from the docstrings"))),
    t(12, c("me", "@claude missing type hints"), c("claude", handoff("add type hints"))),
    t(13, c("me", "@claude gridn?"), c("claude", "It doesn't depend on it."), c("me", "@claude add a comment"), c("claude", handoff("add one line"))),
  ];
  const run = (delivered: number) => {
    const by: Record<string, number[]> = {};
    let items = 0;
    for (const th of threads) {
      const r = classifyThread(th, ["claude", "codex"], delivered, "JRombouts");
      (by[r.state] ??= []).push(th.id);
      items += r.undelivered.length;
    }
    return { by, items };
  };

  const before = run(0);
  assert.deepEqual(before.by.queued, [2, 3, 5, 8, 11, 12, 13]);
  assert.equal(before.items, 8);
  assert.deepEqual(before.by.github, [4]);
  assert.deepEqual(before.by.answered, [6, 7]);
  assert.deepEqual(before.by.info, [9, 10]);

  // once the session has received everything, those threads wait for its answer
  const after = run(n);
  assert.deepEqual(after.by.delivered, [2, 3, 5, 8, 11, 12, 13]);
  assert.equal(after.items, 0);
  assert.deepEqual(after.by.github, [4]);

  // its answers are for the reviewer to check (they stay open: only the reviewer resolves)
  const t3 = threads.find((x) => x.id === 3)!;
  t3.comments.push(c("session", "Done in 7cc039ff: the helpers are public."));
  const note = t(14, c("session", "Follow-up: pcolormesh leaves inf blank, so I clip it first."));
  threads.push(note);
  const answered = run(n);
  assert.deepEqual(answered.by.check, [3, 14]);
  assert.deepEqual(answered.by.delivered, [2, 5, 8, 11, 12, 13]);
  // the user's own GitHub comment in between does not hide the answer
  const t5 = threads.find((x) => x.id === 5)!;
  t5.comments.push(c("github:JRombouts", "Agreed: say luminance.", gh(8)), c("session", "Done in 638feda3."));
  assert.equal(classifyThread(t5, ["claude"], n, "JRombouts").state, "check");
  // answering teammate after the session's answer (posted on GitHub from here, or written on github.com) sends the
  // session nothing: the answer is still there to check
  const t4b = t(4, c("github:teammate", "kw args?", gh(2)), c("me", "@session Please make the change proposed above."), c("session", "Done in 341f5975."));
  t4b.comments.push(c("me", "Done, thanks!", gh(10)));
  assert.equal(classifyThread(t4b, ["claude"], n, "JRombouts").state, "check");
  t4b.comments.push(c("github:JRombouts", "Also see #2042.", gh(11)));
  assert.equal(classifyThread(t4b, ["claude"], n, "JRombouts").state, "check");
  // asking a review agent about the answer is that conversation's turn
  t4b.comments.push(c("me", "@claude is this complete?"));
  assert.equal(classifyThread(t4b, ["claude"], n, "JRombouts").state, "waiting");
  t4b.comments.push(c("claude", "Yes: all four constructions pass keywords."));
  assert.equal(classifyThread(t4b, ["claude"], n, "JRombouts").state, "answered");

  // replying sends it back: queued for the session, then delivered and waiting for its next answer
  t3.comments.push(c("me", "Also the report's own helper, please."));
  assert.equal(classifyThread(t3, ["claude"], n - 1, "JRombouts").state, "queued");
  assert.equal(classifyThread(t3, ["claude"], n, "JRombouts").state, "delivered");
  // a GitHub reviewer's comment after the session's answer comes first
  note.comments.push(c("github:teammate", "Why clip?", gh(9)));
  assert.equal(classifyThread(note, ["claude"], n, "JRombouts").state, "github");

  // a reply posted to GitHub is an answer to teammate, not an item for the session
  const t4 = t(4, c("github:teammate", "kw args?", gh(2)), c("me", "Yes, switching to keyword arguments.", gh(99)));
  assert.equal(classifyThread(t4, ["claude"], 0, "JRombouts").state, "open");
  // a question to an agent that has no answer yet
  assert.equal(classifyThread(t(20, c("me", "@claude why?")), ["claude"], 0).state, "waiting");
  assert.equal(classifyThread({ ...t4, status: "resolved" }, ["claude"], 0).state, "resolved");
});

test("answering on GitHub: a colleague's comment counts as answered once the reviewer replied there (from here, on github.com, or via gh as them)", () => {
  const th = (...comments: ThreadLike["comments"]): ThreadLike => ({ id: 1, status: "resolved", comments });
  const q = c("github:teammate", "kw args?", gh(30));
  assert.equal(unansweredOnGithub(th(q, c("me", "@session do it"), c("session", "Done in 341f5975.")), "JRombouts"), true);
  assert.equal(unansweredOnGithub(th(q, c("session", "Done."), c("me", "Done in 341f5975.", gh(31))), "JRombouts"), false);
  assert.equal(unansweredOnGithub(th(q, c("session", "Done."), c("github:JRombouts", "Done in 341f5975.", gh(32))), "JRombouts"), false);
  // a newer comment from them needs a new answer; review summaries and the reviewer's own notes need none
  assert.equal(unansweredOnGithub(th(q, c("me", "Done.", gh(33)), c("github:teammate", "And the tests?", gh(34))), "JRombouts"), true);
  assert.equal(unansweredOnGithub(th(c("github:teammate", "Review done", "https://github.com/o/r/pull/1#pullrequestreview-35")), "JRombouts"), false);
  assert.equal(unansweredOnGithub(th(c("github:JRombouts", "Main changes: …", gh(36))), "JRombouts"), false);
});
