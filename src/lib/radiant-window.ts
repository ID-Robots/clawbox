/**
 * The open Prime Radiant windows, for the assistant's hands (radiant-hands.ts,
 * TASK-4107): each window hands out what it shows and the functions its own
 * buttons call, as of its last drawing. Nothing here knows what they do.
 */

import { useEffect, useLayoutEffect, useRef } from "react";
import type { Asked } from "@/components/prime-radiant/Start";
import type { Pages } from "@/components/prime-radiant/use-pages";
import type { MapHands } from "@/components/prime-radiant-map/use-map";
import type { RadiantPage, RadiantTab } from "@/lib/desktop-command";

export interface RadiantView {
  state: "loading" | "failed" | "ready";
  /** From the list of tabs to the tab, where a small window shows one of the two. */
  leaveList: () => void;
  tab: RadiantTab;
  showTab: (tab: RadiantTab) => void;
  /** The wiki page over the tab, by the title it gave itself. */
  page: (RadiantPage & { history: boolean }) | null;
  openPage: (path: string) => void;
  showHistory: () => void;
  back: () => void;
  /** The pages whose title or path holds these words: the Pages list's own question. */
  find: (words: string, signal: AbortSignal) => Promise<RadiantPage[]>;
  /** The Search tab's box and its last search. */
  asked: Asked;
  ask: (asked: Asked) => void;
  /** How many pages the wiki has, and the domains the Pages list offers. */
  total: number;
  domains: string[];
  pages: Pages;
  refresh: () => void;
  mapFocus: boolean;
  setMapFocus: (on: boolean) => void;
  /** The Map, while it is what the window shows. */
  map: () => MapHands | null;
}

const windows = new Map<string, () => RadiantView>();

/** The window of that id as last drawn; null while it is not on the page. */
export const radiantView = (id: string): RadiantView | null => windows.get(id)?.() ?? null;

/** Tells the hands of this window for as long as it is on the page. `id` is the desktop's; there is none on a page of its own. */
export function useRadiantWindow(id: string | undefined, view: RadiantView): void {
  const latest = useRef(view);
  // With the drawing itself, not some time after it: the hands wait for the page on the screen, then read its name here.
  useLayoutEffect(() => { latest.current = view; });
  useEffect(() => {
    if (!id) return;
    windows.set(id, () => latest.current);
    return () => { windows.delete(id); };
  }, [id]);
}
