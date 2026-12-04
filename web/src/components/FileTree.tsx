import { useMemo, useRef, useState } from "react";
import { useVirtualizer } from "@tanstack/react-virtual";
import { useStore } from "../store";
import { gotoFile } from "../nav";
import type { FileEntry } from "../types";

interface Node {
  kind: "dir" | "file";
  name: string;
  path: string;
  depth: number;
  file?: FileEntry;
  total: number;
  reviewed: number;
  fresh: number;
}

function buildTree(files: FileEntry[], closed: Set<string>): Node[] {
  interface Dir {
    name: string;
    path: string;
    dirs: Map<string, Dir>;
    files: FileEntry[];
  }
  const root: Dir = { name: "", path: "", dirs: new Map(), files: [] };
  for (const f of files) {
    const parts = f.path.split("/");
    let d = root;
    for (let i = 0; i < parts.length - 1; i++) {
      let n = d.dirs.get(parts[i]);
      if (!n) d.dirs.set(parts[i], (n = { name: parts[i], path: parts.slice(0, i + 1).join("/"), dirs: new Map(), files: [] }));
      d = n;
    }
    d.files.push(f);
  }
  const out: Node[] = [];
  const stats = (d: Dir): { total: number; reviewed: number; fresh: number } => {
    let total = 0;
    let reviewed = 0;
    let fresh = 0;
    for (const f of d.files) if (!f.generated) ((total += f.total), (reviewed += f.reviewed), (fresh += f.fresh));
    for (const c of d.dirs.values()) {
      const s = stats(c);
      total += s.total;
      reviewed += s.reviewed;
      fresh += s.fresh;
    }
    return { total, reviewed, fresh };
  };
  const walk = (d: Dir, depth: number) => {
    for (const c of d.dirs.values()) {
      // compact single-child chains: a/b/c
      let node = c;
      let name = c.name;
      while (node.files.length === 0 && node.dirs.size === 1) {
        node = [...node.dirs.values()][0];
        name += "/" + node.name;
      }
      out.push({ kind: "dir", name, path: node.path, depth, ...stats(node) });
      if (!closed.has(node.path)) walk(node, depth + 1);
    }
    for (const f of d.files)
      out.push({ kind: "file", name: f.path.split("/").pop()!, path: f.path, depth, file: f, total: f.total, reviewed: f.reviewed, fresh: f.fresh });
  };
  walk(root, 0);
  return out;
}

export function FileTree() {
  const files = useStore((s) => s.files);
  const cursor = useStore((s) => s.cursor);
  const progress = useStore((s) => s.progress);
  const compare = useStore((s) => s.compare);
  const width = useStore((s) => s.sidebarWidth);
  const [closed, setClosed] = useState<Set<string>>(new Set());
  const [filter, setFilter] = useState("");
  const [onlyTodo, setOnlyTodo] = useState(false);
  const shown = useMemo(() => {
    let fs = files;
    if (filter) {
      const q = filter.toLowerCase();
      fs = fs.filter((f) => f.path.toLowerCase().includes(q));
    }
    if (onlyTodo) fs = fs.filter((f) => f.reviewed < f.total);
    return fs;
  }, [files, filter, onlyTodo]);
  const nodes = useMemo(() => buildTree(shown, closed), [shown, closed]);
  const ref = useRef<HTMLDivElement>(null);
  const virt = useVirtualizer({ count: nodes.length, getScrollElement: () => ref.current, estimateSize: () => 24, overscan: 20 });
  const curPath = cursor ? cursor.split("|")[0] : null;
  const done = files.filter((f) => f.total > 0 && f.reviewed === f.total).length;

  return (
    <aside className="sidebar" style={{ width: width }}>
      <div className="side-head">
        <input
          className="filter"
          placeholder="Filter files…"
          value={filter}
          onChange={(e) => setFilter(e.target.value)}
          onKeyDown={(e) => e.key === "Escape" && (e.currentTarget.blur(), setFilter(""))}
        />
        <label className="small muted" title="Hide files you have fully reviewed">
          <input type="checkbox" checked={onlyTodo} onChange={(e) => setOnlyTodo(e.target.checked)} /> to-do
        </label>
      </div>
      <div className="side-stats small muted">
        {files.length} files · {done} done{compare === null && progress.fresh ? ` · ${progress.fresh} lines new since review` : ""}
      </div>
      <div className="tree" ref={ref}>
        <div style={{ height: virt.getTotalSize(), position: "relative" }}>
          {virt.getVirtualItems().map((it) => {
            const n = nodes[it.index];
            const pct = n.total ? n.reviewed / n.total : 1;
            const isDone = n.total > 0 && n.reviewed === n.total;
            return (
              <div
                key={n.kind + n.path}
                className={`tnode ${n.kind} ${n.path === curPath ? "current" : ""} ${isDone ? "done" : ""}`}
                style={{ position: "absolute", top: 0, left: 0, right: 0, height: 24, transform: `translateY(${it.start}px)`, paddingLeft: 8 + n.depth * 12 }}
                title={n.path}
                onClick={() => {
                  if (n.kind === "dir") {
                    const c = new Set(closed);
                    if (c.has(n.path)) c.delete(n.path);
                    else c.add(n.path);
                    setClosed(c);
                  } else gotoFile(n.path);
                }}
              >
                {n.kind === "dir" ? <span className="chev">{closed.has(n.path) ? "▸" : "▾"}</span> : <span className={`dot s-${n.file!.status}`} />}
                <span className={`tname ${n.file?.generated ? "muted" : ""}`}>{n.name}</span>
                {n.fresh > 0 && <span className="badge new small">{n.fresh}</span>}
                {n.file && n.file.openThreads > 0 && <span className="tcount">💬{n.file.openThreads}</span>}
                {n.kind === "file" && compare === null && <Ring pct={pct} done={isDone} />}
                {n.kind === "file" && compare !== null && (
                  <span className="small muted">
                    +{n.file!.interAdded ?? 0}/−{n.file!.interDeleted ?? 0}
                  </span>
                )}
              </div>
            );
          })}
        </div>
      </div>
    </aside>
  );
}

function Ring({ pct, done }: { pct: number; done: boolean }) {
  const r = 5;
  const c = 2 * Math.PI * r;
  return (
    <svg className={`ring ${done ? "done" : ""}`} width="14" height="14" viewBox="0 0 14 14" aria-label={`${Math.round(pct * 100)}% reviewed`}>
      <circle cx="7" cy="7" r={r} className="ring-bg" />
      <circle cx="7" cy="7" r={r} className="ring-fg" strokeDasharray={`${c * pct} ${c}`} transform="rotate(-90 7 7)" />
    </svg>
  );
}
