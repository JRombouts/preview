// Copying to the clipboard. The Clipboard API only exists in secure contexts (https, localhost), and the tailnet
// listener is plain http, so there it falls back to copying the selection of a hidden text box (execCommand),
// which browsers still allow during a click or key press.

export async function copyText(text: string): Promise<boolean> {
  if (window.isSecureContext && navigator.clipboard) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      // e.g. denied: try the old way
    }
  }
  return copyViaSelection(text);
}

function copyViaSelection(text: string): boolean {
  const active = document.activeElement as HTMLElement | null;
  const ta = document.createElement("textarea");
  ta.value = text;
  ta.setAttribute("readonly", "");
  ta.style.cssText = "position: fixed; top: 0; left: 0; width: 1px; height: 1px; opacity: 0;";
  document.body.appendChild(ta);
  ta.focus({ preventScroll: true });
  ta.select();
  let ok = false;
  try {
    ok = document.execCommand("copy");
  } catch {
    ok = false;
  }
  ta.remove();
  active?.focus({ preventScroll: true }); // keyboard navigation carries on where it was
  return ok;
}
