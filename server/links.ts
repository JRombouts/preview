// The link a reviewer opens for a review: PREVIEW_PUBLIC_URL if set (e.g. behind `tailscale serve`), else the
// tailnet listener (PREVIEW_TAILSCALE=1), else this machine.

import { env } from "./env.ts";

let local = `http://localhost:${env("PORT") || 4317}`;
let tailnet: string | null = null;

export function setLocalUrl(url: string) {
  local = url;
}

export function setTailnetUrl(url: string) {
  tailnet = url;
}

export function reviewUrl(id: number): string {
  return `${(env("PUBLIC_URL") || tailnet || local).replace(/\/$/, "")}/#/r/${id}`;
}
