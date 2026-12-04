// @mention autocompletion in a text box: the review's agents (and @session), and on a review of a pull request the
// people on GitHub (the PR's author and commenters first, then GitHub's suggestions for the repository).

import { useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode, type RefObject } from "react";
import { api } from "../api";
import { useStore } from "../store";
import type { Agent } from "../types";
import type { GhUserHit } from "../../../server/ghusers";

type Item = { kind: "agent"; id: string; agent: Agent } | { kind: "github"; id: string; user: GhUserHit };

const WHY = { author: "author of this PR", commented: "on this PR" } as const;

export function useMentions(o: {
  text: string;
  setText: (text: string) => void;
  ta: RefObject<HTMLTextAreaElement | null>;
  agents: Agent[];
  /** how an agent is shown in the list */
  chip?: (a: Agent) => ReactNode;
}) {
  const reviewId = useStore((s) => s.reviewId);
  const hasPr = useStore((s) => !!s.review?.pr_number);
  const [idx, setIdx] = useState(0);
  const [users, setUsers] = useState<GhUserHit[]>([]);
  // where the caret goes once a picked name is in the text (before the next key, so typing carries on there)
  const caret = useRef<number | null>(null);
  useLayoutEffect(() => {
    const el = o.ta.current;
    if (caret.current === null || !el) return;
    el.focus();
    el.setSelectionRange(caret.current, caret.current);
    caret.current = null;
  }, [o.text, o.ta]);

  // the word being typed after an @, up to the caret
  const pos = o.ta.current?.selectionStart ?? o.text.length;
  const m = /(^|[\s(])@([\w.-]*)$/.exec(o.text.slice(0, pos));
  const q = m ? m[2] : null;
  const start = m ? pos - m[2].length : 0;

  useEffect(() => {
    if (q === null || !hasPr || !reviewId) return;
    let live = true;
    const t = window.setTimeout(() => {
      api
        .githubUsers(reviewId, q)
        .then((r) => live && setUsers(r.users))
        .catch(() => null);
    }, 120);
    return () => {
      live = false;
      clearTimeout(t);
    };
  }, [q, hasPr, reviewId]);

  const list = useMemo<Item[]>(() => {
    if (q === null) return [];
    const s = q.toLowerCase();
    const agents: Item[] = o.agents
      .filter((a) => a.id.toLowerCase().startsWith(s) || a.label.toLowerCase().startsWith(s))
      .map((agent) => ({ kind: "agent", id: agent.id, agent }));
    const ids = new Set(agents.map((a) => a.id.toLowerCase()));
    // (results for an earlier prefix still apply while the next ones load)
    const people: Item[] = users
      .filter(
        (u) =>
          !ids.has(u.login.toLowerCase()) &&
          (u.login.toLowerCase().startsWith(s) ||
            (u.name ?? "")
              .toLowerCase()
              .split(/\s+/)
              .some((w) => w.startsWith(s))),
      )
      .map((user) => ({ kind: "github", id: user.login, user }));
    return [...agents, ...people];
  }, [q, o.agents, users]);

  const insert = (id: string) => {
    if (q === null) return;
    const el = o.ta.current;
    const end = el?.selectionStart ?? o.text.length;
    caret.current = start + id.length + 1;
    o.setText(o.text.slice(0, start) + id + " " + o.text.slice(end));
    setIdx(0);
  };

  /** Keys for the list (Tab or Enter picks, arrows move); true when the key was the list's. */
  const onKeyDown = (e: KeyboardEvent): boolean => {
    if (!list.length) return false;
    if (e.key === "Tab" || (e.key === "Enter" && !e.metaKey && !e.ctrlKey && !e.shiftKey)) {
      e.preventDefault();
      insert(list[idx % list.length].id);
      return true;
    }
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      setIdx((i) => i + (e.key === "ArrowDown" ? 1 : list.length - 1));
      return true;
    }
    return false;
  };

  const menu = list.length ? (
    <div className="mentions">
      {list.map((it, i) => (
        <div key={`${it.kind}:${it.id}`} className={`mention ${i === idx % list.length ? "sel" : ""}`} onMouseDown={(e) => (e.preventDefault(), insert(it.id))}>
          {it.kind === "agent" ? (
            <>
              {o.chip ? o.chip(it.agent) : <b>@{it.id}</b>}{" "}
              <span className="muted">
                {it.agent.label}
                {it.agent.model ? ` · ${it.agent.model}` : ""}
                {!it.agent.available ? " · not installed" : ""}
              </span>
            </>
          ) : (
            <>
              <span className="author gh">@{it.user.login}</span>{" "}
              <span className="muted">{[it.user.name, it.user.why ? WHY[it.user.why] : "on GitHub"].filter(Boolean).join(" · ")}</span>
            </>
          )}
        </div>
      ))}
    </div>
  ) : null;

  return { menu, onKeyDown, reset: () => setIdx(0) };
}
