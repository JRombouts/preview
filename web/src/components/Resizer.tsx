// Drag handle between the file tree / diff / overview panel. Pointer drag, arrow keys when focused,
// double-click to reset. Widths are clamped so the diff always keeps a usable width, and persisted.

import { useState } from "react";
import { getState, savePref, setState } from "../store";

export const DEFAULT_WIDTHS = { sidebarWidth: 290, panelWidth: 400 } as const;
const MIN = { sidebarWidth: 160, panelWidth: 260 } as const;
const MIN_DIFF = 420;

type Key = keyof typeof DEFAULT_WIDTHS;

export function clampWidth(key: Key, w: number): number {
  const s = getState();
  const panelShown = !!s.panel && window.innerWidth > 900; // the panel is hidden by CSS on narrow windows
  const other = key === "sidebarWidth" ? (panelShown ? s.panelWidth : 0) : s.sidebar ? s.sidebarWidth : 0;
  const max = Math.max(MIN[key], window.innerWidth - other - MIN_DIFF);
  return Math.round(Math.min(max, Math.max(MIN[key], w)));
}

export function setWidth(key: Key, w: number, persist = true) {
  const v = clampWidth(key, w);
  setState({ [key]: v } as never);
  if (persist) savePref(key, v);
}

export function Resizer({ which }: { which: "sidebar" | "panel" }) {
  const key: Key = which === "sidebar" ? "sidebarWidth" : "panelWidth";
  const dir = which === "sidebar" ? 1 : -1; // dragging right grows the sidebar but shrinks the panel
  const [active, setActive] = useState(false);

  const onPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    e.preventDefault();
    const el = e.currentTarget;
    const startX = e.clientX;
    const startW = getState()[key];
    el.setPointerCapture(e.pointerId);
    setActive(true);
    document.body.classList.add("resizing");
    let frame = 0;
    let lastX = startX;
    const move = (ev: PointerEvent) => {
      lastX = ev.clientX;
      if (frame) return;
      frame = requestAnimationFrame(() => {
        frame = 0;
        setWidth(key, startW + dir * (lastX - startX), false);
      });
    };
    const end = () => {
      el.removeEventListener("pointermove", move);
      el.removeEventListener("pointerup", end);
      el.removeEventListener("pointercancel", end);
      if (frame) cancelAnimationFrame(frame);
      setWidth(key, startW + dir * (lastX - startX));
      document.body.classList.remove("resizing");
      setActive(false);
    };
    el.addEventListener("pointermove", move);
    el.addEventListener("pointerup", end);
    el.addEventListener("pointercancel", end);
  };

  return (
    <div
      className={`resizer ${active ? "active" : ""}`}
      role="separator"
      aria-orientation="vertical"
      aria-label={which === "sidebar" ? "Resize file tree" : "Resize side panel"}
      aria-valuenow={getState()[key]}
      tabIndex={0}
      title="Drag to resize · double-click to reset · ←/→ when focused"
      onPointerDown={onPointerDown}
      onDoubleClick={() => setWidth(key, DEFAULT_WIDTHS[key])}
      onKeyDown={(e) => {
        if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
        e.preventDefault();
        e.stopPropagation();
        const step = (e.shiftKey ? 64 : 16) * (e.key === "ArrowRight" ? 1 : -1) * dir;
        setWidth(key, getState()[key] + step);
      }}
    />
  );
}
