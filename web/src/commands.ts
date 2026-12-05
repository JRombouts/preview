// Every action is a command: it has an id, a title, optional keybindings, and shows up in the command palette.
// The keyboard handler and the palette are both driven from this single registry.

import { copyText } from "./clipboard";
import {
  getState,
  gotoRevision,
  markFile,
  refreshNow,
  savePref,
  setCompare,
  setState,
  setWs,
  toast,
  toggleReviewed,
  openAttr,
  provAt,
  toggleProv,
  cycleProvChips,
} from "./store";
import { DEFAULT_WIDTHS } from "./components/Resizer";
import { jumpToMine } from "./components/NextSteps";
import { actionTarget, activateRow, currentFile, gotoFile, moveCursor, nav, nextBlock, nextFile, nextUnreviewed, setCursor, toggleMarkdown } from "./nav";
import { jumpBack, startSymbol } from "./symbols";

export interface Command {
  id: string;
  title: string;
  section: "Navigate" | "Review" | "Comment & ask" | "View" | "Revisions" | "General";
  keys?: string[];
  /** hidden from the palette (e.g. raw arrow keys) */
  hidden?: boolean;
  /** works even while typing in an input */
  global?: boolean;
  run: () => void | Promise<unknown>;
  when?: () => boolean;
}

const inReview = () => getState().reviewId !== null;

/** "Why is this here?": the provenance of the cursor line (or the nearest added line of its block). */
function whyHere() {
  const s = getState();
  const i = s.cursor ? nav.index.get(s.cursor) : undefined;
  if (i === undefined) return;
  const r0 = nav.rows[i];
  const lineAt = (j: number) => {
    const r = nav.rows[j];
    return r && r.t === "line" && r.kind === "add" ? provAt(s.prov.get(r.path), r.n)?.[0] : undefined;
  };
  let key = lineAt(i);
  // a rendered Markdown block: the turn that wrote its first new line
  if (!key && r0?.t === "md") for (const n of r0.md.add) key = key ?? provAt(s.prov.get(r0.path), n)?.[0];
  if (!key && r0?.t === "line" && r0.block >= 0) {
    for (let d = 1; d < 400 && !key; d++) {
      for (const j of [i + d, i - d]) {
        const r = nav.rows[j];
        if (r && r.t === "line" && r.block === r0.block && r.path === r0.path) key = key ?? lineAt(j);
      }
    }
  }
  if (!s.showProv) toggleProv();
  if (key) openAttr(key);
  else toast(s.sessions?.sessions.length ? "No record of where this line came from" : "No Claude Code session is linked to this review", "info");
}

function toggleSet(key: "collapsed" | "fullContext" | "expandedForced", path: string) {
  const s = getState();
  const set = new Set(s[key]);
  if (set.has(path)) set.delete(path);
  else set.add(path);
  setState({ [key]: set } as never);
}

export async function markAndAdvance() {
  const { mark, endIndex } = actionTarget();
  if (!mark) {
    const f = currentFile();
    if (f && nav.rows[nav.index.get(getState().cursor ?? "") ?? -1]?.t === "file") await markFile(f);
    return;
  }
  const value = await toggleReviewed([mark]);
  setState({ anchor: null });
  if (value) {
    if (endIndex >= 0) setCursor(Math.min(endIndex, nav.rows.length - 1), { scroll: false });
    nextUnreviewed(1);
  }
}

export function openComposer(prefillAgent = false) {
  const { comment } = actionTarget();
  const s = getState();
  let target = comment;
  if (!target) {
    const f = currentFile();
    target = f ? { path: f, side: null, lineStart: null, lineEnd: null } : { path: null, side: null, lineStart: null, lineEnd: null };
  }
  setState({ composer: { ...target, initial: prefillAgent ? `@${s.defaultAgent} ` : "" }, anchor: null });
}

export const commands: Command[] = [
  // ---- Navigate
  { id: "down", title: "Cursor down", section: "Navigate", keys: ["ArrowDown"], hidden: true, run: () => moveCursor(1), when: inReview },
  { id: "up", title: "Cursor up", section: "Navigate", keys: ["ArrowUp"], hidden: true, run: () => moveCursor(-1), when: inReview },
  { id: "sel-down", title: "Extend selection down", section: "Navigate", keys: ["Shift+ArrowDown", "Shift+J"], run: () => moveCursor(1, true), when: inReview },
  { id: "sel-up", title: "Extend selection up", section: "Navigate", keys: ["Shift+ArrowUp", "Shift+K"], run: () => moveCursor(-1, true), when: inReview },
  { id: "page-down", title: "Page down", section: "Navigate", keys: ["PageDown", "Ctrl+d"], hidden: true, run: () => moveCursor(20), when: inReview },
  { id: "page-up", title: "Page up", section: "Navigate", keys: ["PageUp", "Ctrl+u"], hidden: true, run: () => moveCursor(-20), when: inReview },
  { id: "activate", title: "Expand hidden lines / collapsed file under cursor", section: "Navigate", keys: ["Enter"], run: activateRow, when: inReview },
  { id: "next-block", title: "Next change", section: "Navigate", keys: ["j"], run: () => nextBlock(1), when: inReview },
  { id: "prev-block", title: "Previous change", section: "Navigate", keys: ["k"], run: () => nextBlock(-1), when: inReview },
  { id: "next-file", title: "Next file", section: "Navigate", keys: ["n", "]"], run: () => nextFile(1), when: inReview },
  { id: "prev-file", title: "Previous file", section: "Navigate", keys: ["p", "["], run: () => nextFile(-1), when: inReview },
  {
    id: "next-unreviewed",
    title: "Next unreviewed change",
    section: "Navigate",
    keys: ["u"],
    run: () => {
      if (!nextUnreviewed(1)) toast("Everything is reviewed 🎉", "ok");
    },
    when: inReview,
  },
  { id: "prev-unreviewed", title: "Previous unreviewed change", section: "Navigate", keys: ["Shift+U"], run: () => nextUnreviewed(-1), when: inReview },
  {
    id: "center",
    title: "Center the cursor line on screen",
    section: "Navigate",
    keys: ["z"],
    run: () => {
      const c = getState().cursor;
      const i = c ? nav.index.get(c) : undefined;
      if (i !== undefined) nav.scrollToIndex(i, "center");
    },
    when: inReview,
  },
  { id: "top", title: "Go to top", section: "Navigate", keys: ["g g", "Home"], run: () => setCursor(0, { align: "start" }), when: inReview },
  { id: "bottom", title: "Go to bottom", section: "Navigate", keys: ["Shift+G", "End"], run: () => setCursor(nav.rows.length - 1), when: inReview },
  {
    id: "goto-file",
    title: "Go to file…",
    section: "Navigate",
    keys: ["t", "Mod+p"],
    global: true,
    run: () => setState({ palette: { open: true, mode: "files", query: "" } }),
    when: inReview,
  },
  {
    id: "definition",
    title: "Go to the definition of a name (the selection, or one on the line)",
    section: "Navigate",
    keys: ["g d"],
    run: () => startSymbol("def"),
    when: inReview,
  },
  {
    id: "usages",
    title: "Find the usages of a name (the selection, or one on the line)",
    section: "Navigate",
    keys: ["g r"],
    run: () => startSymbol("uses"),
    when: inReview,
  },
  {
    id: "jump-back",
    title: "Back to where you were before going to a definition or a usage",
    section: "Navigate",
    keys: ["g b", "Ctrl+o"],
    run: () => jumpBack(),
    when: inReview,
  },
  {
    id: "search",
    title: "Search the code…",
    section: "Navigate",
    keys: ["/"],
    // starts with the text selected on the page, if any (one line)
    run: () => {
      const picked = window.getSelection()?.toString().trim() ?? "";
      setState({ palette: { open: true, mode: "search", query: picked && !picked.includes("\n") && picked.length <= 100 ? picked : "" } });
    },
    when: inReview,
  },
  {
    id: "next-thread",
    title: "Next comment thread",
    section: "Navigate",
    keys: ["Shift+N"],
    run: () => jumpThread(1),
    when: inReview,
  },
  {
    id: "prev-thread",
    title: "Previous comment thread",
    section: "Navigate",
    keys: ["Shift+P"],
    run: () => jumpThread(-1),
    when: inReview,
  },
  {
    id: "next-mine",
    title: "Next thread that needs you (to decide, to check, to answer on GitHub)",
    section: "Navigate",
    keys: ["m"],
    run: () => jumpToMine(1),
    when: inReview,
  },
  {
    id: "prev-mine",
    title: "Previous thread that needs you",
    section: "Navigate",
    keys: ["Shift+M"],
    run: () => jumpToMine(-1),
    when: inReview,
  },

  // ---- Review
  { id: "mark", title: "Mark change / selection reviewed (toggle) and advance", section: "Review", keys: ["r", "Space"], run: markAndAdvance, when: inReview },
  {
    id: "mark-file",
    title: "Mark file reviewed (toggle)",
    section: "Review",
    keys: ["Shift+R"],
    run: async () => {
      const f = currentFile();
      if (!f) return;
      const v = await markFile(f);
      if (v) nextFile(1);
    },
    when: inReview,
  },
  {
    id: "focus-unreviewed",
    title: "Toggle: show only what still needs review",
    section: "Review",
    keys: ["h"],
    run: () => {
      const v = !getState().hideReviewed;
      setState({ hideReviewed: v });
      toast(v ? "Showing only unreviewed & new changes" : "Showing all changes");
    },
    when: inReview,
  },

  // ---- Comment & ask
  { id: "comment", title: "Comment on line / selection", section: "Comment & ask", keys: ["c"], run: () => openComposer(false), when: inReview },
  {
    id: "ask",
    title: "Ask the default agent about line / selection",
    section: "Comment & ask",
    keys: ["a", "@"],
    run: () => openComposer(true),
    when: inReview,
  },
  {
    id: "explain",
    title: "Explain / diagram / benchmark selection…",
    section: "Comment & ask",
    keys: ["e"],
    run: () => setState({ palette: { open: true, mode: "explain", query: "" } }),
    when: inReview,
  },
  {
    id: "explain-changeset",
    title: "Explain the whole change set…",
    section: "Comment & ask",
    keys: ["Shift+E"],
    run: () => {
      setState({ cursor: null, anchor: null, palette: { open: true, mode: "explain", query: "" } });
    },
    when: inReview,
  },
  {
    id: "agent",
    title: "Choose default agent…",
    section: "Comment & ask",
    keys: ["Shift+A"],
    run: () => setState({ palette: { open: true, mode: "agent", query: "" } }),
    when: inReview,
  },
  {
    id: "copy-ref",
    title: "Copy path:line reference",
    section: "Comment & ask",
    keys: ["y"],
    run: async () => {
      const { comment } = actionTarget();
      if (!comment?.path) return;
      const ref = comment.lineStart
        ? `${comment.path}:${comment.lineStart}${comment.lineEnd !== comment.lineStart ? "-" + comment.lineEnd : ""}`
        : comment.path;
      if (await copyText(ref)) toast(`Copied ${ref}`);
      else toast(`Couldn't copy ${ref}: the browser refused`, "error");
    },
    when: inReview,
  },
  {
    id: "open-editor",
    title: "Open in editor (VS Code)",
    section: "Comment & ask",
    keys: ["o"],
    run: () => {
      const { comment } = actionTarget();
      const s = getState();
      if (!comment?.path || !s.review) return;
      window.open(`vscode://file/${s.review.workdir}/${comment.path}:${comment.lineStart ?? 1}`, "_self");
    },
    when: inReview,
  },

  // ---- View
  { id: "ws", title: "Toggle: hide whitespace-only changes", section: "View", keys: ["w"], run: () => setWs(!getState().ws), when: inReview },
  {
    id: "collapse",
    title: "Collapse / expand file",
    section: "View",
    keys: ["x"],
    run: () => {
      const f = currentFile();
      if (f) {
        toggleSet("collapsed", f);
        const i = nav.index.get(`${f}|file`);
        if (i !== undefined) setCursor(i, { align: "start" });
      }
    },
    when: inReview,
  },
  {
    id: "full-context",
    title: "Toggle full file context",
    section: "View",
    keys: ["Shift+X"],
    run: () => {
      const f = currentFile();
      if (f) toggleSet("fullContext", f);
    },
    when: inReview,
  },
  {
    id: "markdown",
    title: "Markdown files: rendered (changes marked) / source",
    section: "View",
    keys: ["d"],
    run: toggleMarkdown,
    when: inReview,
  },
  {
    id: "wrap",
    title: "Toggle line wrapping",
    section: "View",
    keys: ["Alt+z"],
    run: () => {
      const v = !getState().wrap;
      savePref("wrap", v);
      setState({ wrap: v });
    },
    when: inReview,
  },
  {
    id: "sidebar",
    title: "Toggle file tree",
    section: "View",
    keys: ["b"],
    run: () => {
      const v = !getState().sidebar;
      savePref("sidebar", v);
      setState({ sidebar: v });
    },
    when: inReview,
  },
  {
    id: "panel",
    title: "Toggle overview panel",
    section: "View",
    keys: ["i"],
    run: () => {
      const v = getState().panel ? null : "overview";
      savePref("panel", v);
      setState({ panel: v });
    },
    when: inReview,
  },
  {
    id: "panel-threads",
    title: "Show all comment threads",
    section: "View",
    keys: ["Shift+T"],
    run: () => {
      savePref("panel", "threads");
      setState({ panel: "threads" });
    },
    when: inReview,
  },
  {
    id: "why",
    title: "Why is this line here? (the session turn that wrote it)",
    section: "Comment & ask",
    keys: ["s"],
    run: whyHere,
    when: inReview,
  },
  {
    id: "prov-chips",
    title: "Turn chips on the lines: full labels / short (T26) / hidden",
    section: "View",
    keys: ["Shift+O"],
    run: cycleProvChips,
    when: inReview,
  },
  {
    id: "toggle-prov",
    title: "Show where each change came from (provenance stripe and chips) on/off",
    section: "View",
    run: toggleProv,
    when: inReview,
  },
  {
    id: "panel-session",
    title: "Show the authoring session (turns, requests, replies)",
    section: "View",
    keys: ["g s"],
    run: () => {
      savePref("panel", "session");
      setState({ panel: "session" });
    },
    when: inReview,
  },
  {
    id: "panel-activity",
    title: "Show agent activity",
    section: "View",
    keys: ["Shift+L"],
    run: () => setState({ panel: "activity" }),
    when: inReview,
  },
  {
    id: "reset-panels",
    title: "Reset panel sizes",
    section: "View",
    run: () => {
      for (const [k, v] of Object.entries(DEFAULT_WIDTHS)) savePref(k, v);
      setState({ ...DEFAULT_WIDTHS });
    },
    when: inReview,
  },
  {
    id: "theme",
    title: "Toggle light / dark theme",
    section: "View",
    run: () => {
      const root = document.documentElement;
      const cur = root.dataset.theme ?? (matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light");
      const next = cur === "dark" ? "light" : "dark";
      root.dataset.theme = next;
      savePref("theme", next);
    },
  },

  // ---- Revisions
  {
    id: "latest",
    title: "Load latest revision",
    section: "Revisions",
    keys: ["."],
    run: () => {
      const s = getState();
      const last = s.revisions[s.revisions.length - 1];
      if (last && last.seq !== s.rev) void gotoRevision(last.seq);
    },
    when: inReview,
  },
  {
    id: "compare",
    title: "Compare revisions (interdiff)…",
    section: "Revisions",
    keys: ["v"],
    run: () => setState({ palette: { open: true, mode: "compare", query: "" } }),
    when: inReview,
  },
  {
    id: "compare-prev",
    title: "Show what changed in the last revision",
    section: "Revisions",
    keys: ["Shift+V"],
    run: () => {
      const s = getState();
      if (s.compare !== null) return setCompare(null);
      if (s.rev > 1) return setCompare(s.rev - 1);
      toast("There is only one revision");
    },
    when: inReview,
  },
  {
    id: "compare-base",
    title: "Back to full diff against base",
    section: "Revisions",
    run: () => setCompare(null),
    when: () => inReview() && getState().compare !== null,
  },
  { id: "refresh", title: "Snapshot working tree now", section: "Revisions", keys: ["Shift+S"], run: () => refreshNow(false), when: inReview },
  {
    id: "sync-github",
    title: "Sync with GitHub (new commits, the pull request, comments)",
    section: "Revisions",
    keys: ["g p"],
    run: () => refreshNow(true),
    when: () => !!getState().review?.gh_slug,
  },
  {
    id: "github-review",
    title: "Your review on GitHub: pending comments, summary, submit",
    section: "Revisions",
    run: () => setState({ ghReview: true }),
    when: () => !!getState().review?.pr_number,
  },

  // ---- General
  {
    id: "palette",
    title: "Command palette",
    section: "General",
    keys: ["Mod+k"],
    global: true,
    run: () => setState((s) => ({ palette: { open: !s.palette.open, mode: "all", query: "" } })),
  },
  { id: "help", title: "Keyboard shortcuts", section: "General", keys: ["?"], run: () => setState((s) => ({ help: !s.help })) },
  {
    id: "escape",
    title: "Close / clear selection",
    section: "General",
    keys: ["Escape"],
    hidden: true,
    global: true,
    run: () => {
      const s = getState();
      if (s.palette.open) setState({ palette: { ...s.palette, open: false } });
      else if (s.help) setState({ help: false });
      else if (s.ghReview) setState({ ghReview: false });
      else if (s.composer) setState({ composer: null });
      else if (s.turnFocus) setState({ turnFocus: null });
      else if (s.anchor) setState({ anchor: null });
      else (document.activeElement as HTMLElement | null)?.blur?.();
    },
  },
  {
    id: "home",
    title: "All reviews",
    section: "General",
    keys: ["g h"],
    run: () => {
      location.hash = "#/";
    },
  },
];

function jumpThread(dir: 1 | -1) {
  const s = getState();
  const cur = s.cursor ? (nav.index.get(s.cursor) ?? 0) : nav.visibleRange()[0];
  const idx = nav.rows.map((r, i) => (r.t === "thread" ? i : -1)).filter((i) => i >= 0);
  const target = dir > 0 ? idx.find((i) => i > cur) : [...idx].reverse().find((i) => i < cur);
  if (target !== undefined) setCursor(target, { align: "center" });
  else {
    const open = s.threads.filter((t) => t.status === "open" && t.anchor);
    if (open.length) gotoFile(open[0].anchor!.path, open[0].anchor!.line, open[0].anchor!.side);
  }
}

// ---------------------------------------------------------------------------------------------------------
// Key handling

const isMac = typeof navigator !== "undefined" && /Mac|iPhone|iPad/.test(navigator.platform);

export function formatKey(k: string): string {
  return k
    .split(" ")
    .map((chord) =>
      chord
        .split("+")
        .map((p) =>
          p === "Mod"
            ? isMac
              ? "⌘"
              : "Ctrl"
            : p === "Shift"
              ? "⇧"
              : p === "Alt"
                ? isMac
                  ? "⌥"
                  : "Alt"
                : p === "Ctrl"
                  ? isMac
                    ? "⌃"
                    : "Ctrl"
                  : p === "ArrowDown"
                    ? "↓"
                    : p === "ArrowUp"
                      ? "↑"
                      : p === "Escape"
                        ? "Esc"
                        : p.length === 1
                          ? p.toUpperCase()
                          : p,
        )
        .join(isMac ? "" : "+"),
    )
    .join(" then ");
}

function eventChord(e: KeyboardEvent): string {
  const parts: string[] = [];
  const mod = isMac ? e.metaKey : e.ctrlKey;
  if (mod) parts.push("Mod");
  if (e.ctrlKey && isMac) parts.push("Ctrl");
  if (!isMac && e.ctrlKey && !mod) parts.push("Ctrl");
  if (e.altKey) parts.push("Alt");
  let key = e.key;
  if (key === " ") key = "Space";
  if (e.altKey && e.code.startsWith("Key")) key = e.code.slice(3).toLowerCase();
  const printable = key.length === 1;
  if (e.shiftKey && (!printable || /[a-zA-Z]/.test(key))) parts.push("Shift");
  if (printable && /[a-zA-Z]/.test(key)) key = e.shiftKey ? key.toUpperCase() : key.toLowerCase();
  parts.push(key);
  return parts.join("+");
}

function normalizeBinding(b: string): string {
  // "Shift+R" → matches chord "Shift+R"; "Ctrl+d" on mac stays Ctrl
  return b
    .split(" ")
    .map((c) => {
      const ps = c.split("+");
      const k = ps.pop()!;
      const shift = ps.includes("Shift");
      const key = k.length === 1 && /[a-zA-Z]/.test(k) ? (shift ? k.toUpperCase() : k.toLowerCase()) : k;
      const mods = ps.map((m) => (m === "Ctrl" && !isMac ? "Ctrl" : m));
      return [...mods, key].join("+");
    })
    .join(" ");
}

const bindings = new Map<string, Command>();
for (const c of commands) for (const k of c.keys ?? []) bindings.set(normalizeBinding(k), c);

let pending: string | null = null;
let pendingTimer: number | null = null;

export function handleKey(e: KeyboardEvent) {
  if (e.isComposing) return;
  const chord = eventChord(e);
  const target = e.target as HTMLElement | null;
  const typing = !!target && (target.tagName === "INPUT" || target.tagName === "TEXTAREA" || target.isContentEditable);
  const seq = pending ? `${pending} ${chord}` : chord;
  let cmd = bindings.get(seq);
  if (!cmd && pending) cmd = bindings.get(chord);
  if (pending) {
    pending = null;
    if (pendingTimer) clearTimeout(pendingTimer);
  }
  if (!cmd) {
    // start of a sequence?
    if (!typing && [...bindings.keys()].some((k) => k.startsWith(chord + " "))) {
      pending = chord;
      pendingTimer = window.setTimeout(() => (pending = null), 900);
      e.preventDefault();
    }
    return;
  }
  if (typing && !cmd.global) return;
  // While typing, only modifier chords (and Escape) may trigger commands.
  if (typing && !/^(Mod|Ctrl|Alt)\+/.test(chord) && chord !== "Escape") return;
  if (getState().palette.open && cmd.id !== "palette" && cmd.id !== "escape" && cmd.id !== "goto-file") return;
  // the review dialog is on top: the keys are its own (Esc closes it)
  if (getState().ghReview && cmd.id !== "escape") return;
  if (cmd.when && !cmd.when()) return;
  e.preventDefault();
  void cmd.run();
}
