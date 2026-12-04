import { StrictMode, useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { Home } from "./components/Home";
import { ReviewScreen } from "./components/ReviewScreen";
import { CommandPalette, HelpOverlay } from "./components/CommandPalette";
import { handleKey } from "./commands";
import { useStore } from "./store";
import "./styles.css";
import { setHome } from "./paths";

try {
  const t = JSON.parse(localStorage.getItem("review.theme") ?? "null");
  if (t) document.documentElement.dataset.theme = t;
} catch {
  /* ignore */
}

function useHash() {
  const [h, setH] = useState(location.hash);
  useEffect(() => {
    const on = () => setH(location.hash);
    window.addEventListener("hashchange", on);
    return () => window.removeEventListener("hashchange", on);
  }, []);
  return h;
}

function Toasts() {
  const toasts = useStore((s) => s.toasts);
  return (
    <div className="toasts">
      {toasts.map((t) => (
        <div key={t.id} className={`toast ${t.kind}`}>
          {t.text}
        </div>
      ))}
    </div>
  );
}

function App() {
  const hash = useHash();
  useEffect(() => {
    window.addEventListener("keydown", handleKey);
    return () => window.removeEventListener("keydown", handleKey);
  }, []);
  const m = /^#\/r\/(\d+)/.exec(hash);
  return (
    <>
      {m ? <ReviewScreen id={Number(m[1])} /> : <Home />}
      <CommandPalette />
      <HelpOverlay />
      <Toasts />
    </>
  );
}

// render once the home directory is known (paths under it show as ~/…); a failed lookup just shows full paths
void fetch("/api/info")
  .then((r) => (r.ok ? r.json() : null))
  .then(
    (i: { home?: string } | null) => setHome(i?.home ?? null),
    () => {},
  )
  .finally(() =>
    createRoot(document.getElementById("root")!).render(
      <StrictMode>
        <App />
      </StrictMode>,
    ),
  );
