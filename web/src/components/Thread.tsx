import { useEffect, useMemo, useRef, useState } from "react";
import { Markdown } from "./Markdown";
import { ComposerTarget, gotoRevision, reply, setCompare, setState, setThreadStatus, submitComment, useStore } from "../store";
import { api } from "../api";
import type { Agent, Job, Thread } from "../types";
import { gotoFile } from "../nav";

function ago(t: number) {
  const s = Math.round((Date.now() - t) / 1000);
  if (s < 60) return `${s}s ago`;
  if (s < 3600) return `${Math.round(s / 60)}m ago`;
  if (s < 86400) return `${Math.round(s / 3600)}h ago`;
  return new Date(t).toLocaleDateString();
}

export function AgentChip({ id, agents }: { id: string; agents: Agent[] }) {
  if (id === "me") return <span className="author me">you</span>;
  const a = agents.find((x) => x.id === id);
  return (
    <span className="author agent" style={{ ["--agent" as string]: a?.color ?? "var(--accent)" }}>
      @{id}
    </span>
  );
}

function JobStatus({ job }: { job: Job }) {
  const rev = useStore((s) => s.rev);
  const [open, setOpen] = useState(false);
  if (job.status === "done" && !job.rev_after) return null;
  if (job.status === "done" && job.rev_after) {
    return (
      <div className="job done">
        <span>✎ Edited files → r{job.rev_after}</span>
        {rev !== job.rev_after ? (
          <button className="mini" onClick={() => void gotoRevision(job.rev_after!, job.rev_before ?? job.rev_after! - 1)}>
            View the edit (r{job.rev_before}→r{job.rev_after})
          </button>
        ) : (
          <button className="mini" onClick={() => void setCompare(job.rev_before ?? job.rev_after! - 1)}>
            Show only this edit
          </button>
        )}
      </div>
    );
  }
  const live = job.status === "queued" || job.status === "running";
  return (
    <div className={`job ${job.status}`}>
      <div className="job-head">
        {live && <span className="spinner" />}
        <span>
          @{job.agent} {job.status === "queued" ? "queued" : job.status === "running" ? "working…" : job.status}
        </span>
        {job.activity.length > 0 && (
          <button className="mini" onClick={() => setOpen(!open)}>
            {open ? "hide" : `${job.activity.length} steps`}
          </button>
        )}
        {live && (
          <button className="mini danger" onClick={() => void api.cancelJob(job.id)}>
            cancel
          </button>
        )}
      </div>
      {(open || live) && job.activity.length > 0 && (
        <ul className="activity">
          {(open ? job.activity : job.activity.slice(-3)).map((a, i) => (
            <li key={i}>{a}</li>
          ))}
        </ul>
      )}
      {job.status === "error" && job.error && <div className="err">{job.error.slice(0, 400)}</div>}
    </div>
  );
}

export function ThreadView({ thread, compact = false }: { thread: Thread; compact?: boolean }) {
  const agents = useStore((s) => s.agents);
  const jobs = useStore((s) => s.jobs);
  const [replying, setReplying] = useState(false);
  const [collapsed, setCollapsed] = useState(thread.status === "resolved");
  useEffect(() => setCollapsed(thread.status === "resolved"), [thread.status]);
  const threadJobs = thread.jobs.map((j) => jobs.get(j.id)).filter(Boolean) as Job[];
  const lastAgent = [...thread.comments].reverse().find((c) => c.author !== "me")?.author;

  const where = thread.path ? `${thread.path}${thread.line_start ? `:${thread.anchor?.lineStart ?? thread.line_start}` : ""}` : "change set";
  return (
    <div className={`thread ${thread.status} ${thread.kind}`} onClick={(e) => e.stopPropagation()}>
      <div className="thread-head">
        <button className="mini ghost" onClick={() => setCollapsed(!collapsed)} title={collapsed ? "Expand" : "Collapse"}>
          {collapsed ? "▸" : "▾"}
        </button>
        {compact && thread.path && (
          <a className="where" onClick={() => gotoFile(thread.anchor?.path ?? thread.path!, thread.anchor?.line, thread.anchor?.side)}>
            {where}
          </a>
        )}
        {thread.kind === "explain" && <span className="tag">explain</span>}
        {thread.outdated && <span className="tag warn" title="The code this comment refers to has changed">outdated</span>}
        <span className="muted">r{thread.rev_seq}</span>
        {collapsed && <span className="muted ellipsis">{thread.comments[thread.comments.length - 1]?.body.slice(0, 80)}</span>}
        <span className="spacer" />
        {thread.status === "open" ? (
          <button className="mini" onClick={() => void setThreadStatus(thread.id, "resolved")}>
            Resolve
          </button>
        ) : (
          <button className="mini" onClick={() => void setThreadStatus(thread.id, "open")}>
            Reopen
          </button>
        )}
      </div>
      {!collapsed && (
        <>
          {thread.outdated && thread.excerpt && <pre className="excerpt">{thread.excerpt}</pre>}
          {thread.comments.map((c) => (
            <div key={c.id} className={`comment ${c.author === "me" ? "mine" : "bot"}`}>
              <div className="comment-head">
                <AgentChip id={c.author} agents={agents} />
                <span className="muted">{ago(c.created_at)}</span>
              </div>
              {c.author === "me" && thread.kind === "explain" ? <div className="muted small">{c.body.replace(/^@\S+\s+/, "").slice(0, 160)}…</div> : <Markdown text={c.body} />}
            </div>
          ))}
          {threadJobs.map((j) => (
            <JobStatus key={j.id} job={j} />
          ))}
          {replying ? (
            <Composer
              target={null}
              initial={lastAgent ? `@${lastAgent} ` : ""}
              onCancel={() => setReplying(false)}
              onSubmit={async (body, mode) => {
                await reply(thread.id, body, mode);
                setReplying(false);
              }}
            />
          ) : (
            <button className="reply-btn" onClick={() => setReplying(true)}>
              Reply{lastAgent ? ` (@${lastAgent} to follow up)` : ""}…
            </button>
          )}
        </>
      )}
    </div>
  );
}

export function Composer({
  target,
  initial = "",
  onSubmit,
  onCancel,
}: {
  target: ComposerTarget | null;
  initial?: string;
  onSubmit?: (body: string, mode?: string) => Promise<void>;
  onCancel?: () => void;
}) {
  const agents = useStore((s) => s.agents);
  const [text, setText] = useState(initial);
  const [readOnly, setReadOnly] = useState(false);
  const [busy, setBusy] = useState(false);
  const [mentionIdx, setMentionIdx] = useState(0);
  const ta = useRef<HTMLTextAreaElement>(null);
  useEffect(() => {
    const el = ta.current;
    if (!el) return;
    el.focus();
    el.setSelectionRange(el.value.length, el.value.length);
  }, []);

  const mention = useMemo(() => {
    const el = ta.current;
    const pos = el?.selectionStart ?? text.length;
    const m = /(^|\s)@([\w.-]*)$/.exec(text.slice(0, pos));
    if (!m) return null;
    const q = m[2].toLowerCase();
    const list = agents.filter((a) => a.id.toLowerCase().startsWith(q) || a.label.toLowerCase().startsWith(q));
    return list.length ? { q, list, start: pos - m[2].length } : null;
  }, [text, agents]);

  const mentioned = agents.filter((a) => new RegExp(`(^|[^\\w])@${a.id}\\b`, "i").test(text));

  const submit = async () => {
    if (!text.trim() || busy) return;
    setBusy(true);
    try {
      if (onSubmit) await onSubmit(text, readOnly ? "read" : undefined);
      else if (target) await submitComment(target, text, readOnly ? "read" : undefined);
      setText("");
    } finally {
      setBusy(false);
    }
  };

  const insertMention = (id: string) => {
    if (!mention) return;
    const pos = ta.current?.selectionStart ?? text.length;
    const next = text.slice(0, mention.start) + id + " " + text.slice(pos);
    setText(next);
    setTimeout(() => ta.current?.focus(), 0);
  };

  const label = target?.path ? `${target.path}${target.lineStart ? `:${target.lineStart}${target.lineEnd !== target.lineStart ? "-" + target.lineEnd : ""}` : ""}${target.side === "base" ? " (old)" : ""}` : null;

  return (
    <div className="composer" onClick={(e) => e.stopPropagation()}>
      {label && <div className="muted small">Comment on {label}</div>}
      <textarea
        ref={ta}
        value={text}
        rows={Math.min(12, Math.max(3, text.split("\n").length + 1))}
        placeholder={`Comment… mention ${agents.map((a) => "@" + a.id).join(", ")} to ask an agent to answer or change the code`}
        onChange={(e) => {
          setText(e.target.value);
          setMentionIdx(0);
        }}
        onKeyDown={(e) => {
          if (mention && (e.key === "Tab" || (e.key === "Enter" && !e.metaKey && !e.ctrlKey))) {
            e.preventDefault();
            insertMention(mention.list[mentionIdx % mention.list.length].id);
            return;
          }
          if (mention && (e.key === "ArrowDown" || e.key === "ArrowUp")) {
            e.preventDefault();
            setMentionIdx((i) => i + (e.key === "ArrowDown" ? 1 : mention.list.length - 1));
            return;
          }
          if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
            e.preventDefault();
            void submit();
          }
          if (e.key === "Escape") {
            e.preventDefault();
            e.stopPropagation();
            if (onCancel) onCancel();
            else setState({ composer: null });
          }
        }}
      />
      {mention && (
        <div className="mentions">
          {mention.list.map((a, i) => (
            <div key={a.id} className={`mention ${i === mentionIdx % mention.list.length ? "sel" : ""}`} onMouseDown={(e) => (e.preventDefault(), insertMention(a.id))}>
              <AgentChip id={a.id} agents={agents} /> <span className="muted">{a.label}{a.model ? ` · ${a.model}` : ""}{!a.available ? " · not installed" : ""}</span>
            </div>
          ))}
        </div>
      )}
      <div className="composer-foot">
        {mentioned.length > 0 && mentioned.some((a) => a.canEdit) && (
          <label className="small" title="When unchecked, agents only answer and never touch files">
            <input type="checkbox" checked={!readOnly} onChange={(e) => setReadOnly(!e.target.checked)} /> agents may edit files
          </label>
        )}
        {mentioned.length > 0 && <span className="muted small">→ {mentioned.map((a) => "@" + a.id).join(", ")}</span>}
        <span className="spacer" />
        <span className="muted small">⌘/Ctrl+Enter to send · Esc to cancel</span>
        <button onClick={() => (onCancel ? onCancel() : setState({ composer: null }))}>Cancel</button>
        <button className="primary" disabled={!text.trim() || busy} onClick={() => void submit()}>
          {mentioned.length ? "Send" : "Comment"}
        </button>
      </div>
    </div>
  );
}
