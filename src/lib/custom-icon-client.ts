"use client";

import { useEffect, useSyncExternalStore } from "react";

/**
 * The browser's half of "Change icon" (src/lib/custom-icons.ts): which desktop
 * ids have a picture of the owner's, kept once for the page so every place that
 * draws an app — the desktop, launcher, shelf, the `/app/<id>` title bar —
 * changes in the same moment.
 */

const ROUTE = "/setup-api/apps/custom-icon";

let icons: Record<string, number> = {};
/** Changes made from this page: a list asked for before one of them is out of date when it lands. */
let changes = 0;
/** Lists asked for, and the newest one shown: an older one that lands after it is out of date. */
let reads = 0;
let shownRead = 0;
const listeners = new Set<() => void>();

function show(next: unknown): void {
  if (!next || typeof next !== "object") return;
  icons = next as Record<string, number>;
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

/** The picture the owner chose for this desktop id. Versioned, so a new one is never answered from the browser's cache. */
export function useCustomIcon(id: string | undefined): string | undefined {
  return useSyncExternalStore(
    subscribe,
    () => (id && Object.hasOwn(icons, id) ? `${ROUTE}?id=${encodeURIComponent(id)}&v=${icons[id]}` : undefined),
    () => undefined,
  );
}

export async function loadCustomIcons(): Promise<void> {
  const asked = changes;
  const read = ++reads;
  try {
    const res = await fetch(ROUTE, { cache: "no-store" });
    const body = res.ok ? await res.json() : null;
    if (asked !== changes) return await loadCustomIcons();
    if (!body?.icons || read < shownRead) return;
    shownRead = read;
    show(body.icons);
  } catch {
    // The icons on screen stay; the next look at the page asks again.
  }
}

/** Reads the list now and each time the page is looked at again, so a change made on another device shows too. */
export function useLoadCustomIcons(enabled: boolean): void {
  useEffect(() => {
    if (!enabled) return;
    const load = () => { if (document.visibilityState !== "hidden") void loadCustomIcons(); };
    load();
    document.addEventListener("visibilitychange", load);
    return () => document.removeEventListener("visibilitychange", load);
  }, [enabled]);
}

/** Null when it worked, else the route's code for why not. */
async function change(init: { method: "POST" | "DELETE"; body: { id: string }; signal?: AbortSignal }): Promise<string | null> {
  try {
    const res = await fetch(ROUTE, {
      method: init.method,
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(init.body),
      signal: init.signal,
    });
    const body = await res.json().catch(() => null);
    if (!res.ok || !body?.icons) return typeof body?.code === "string" ? body.code : "failed";
    changes += 1;
    // This icon only: two answers can land in the other order, and the older list would undo the newer change.
    const { id } = init.body;
    const next = { ...icons };
    delete next[id];
    show(Object.hasOwn(body.icons, id) ? { ...next, [id]: body.icons[id] } : next);
    return null;
  } catch {
    return "failed";
  }
}

export function drawCustomIcon(body: { id: string; prompt: string; name: string; color?: string }, signal: AbortSignal): Promise<string | null> {
  return change({ method: "POST", body, signal });
}

export function restoreOriginalIcon(id: string): Promise<string | null> {
  return change({ method: "DELETE", body: { id } });
}
