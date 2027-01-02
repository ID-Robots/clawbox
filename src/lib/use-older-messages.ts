"use client";

import { useCallback, useLayoutEffect, useRef, useState, type RefObject } from "react";
import type { ChatMessage } from "@/lib/chat-history-cache";

/** How close to the top of the transcript asks for the page before it, in CSS pixels. */
const NEAR_TOP_PX = 48;

/**
 * Scrolling back through a conversation, for both chats (TASK-4314): the top of
 * the transcript asks for the next older page, once at a time, and what is being
 * read stays where it is when that page lands above it. The place is kept by
 * hand because browsers do not anchor a transcript that stands at its very top.
 *
 * `loadRef` holds the chat's own history read, asked for the older page.
 */
export function useOlderMessages(
  transcriptRef: RefObject<HTMLElement | null>,
  loadRef: RefObject<() => Promise<unknown>>,
) {
  // What stands at the top: more to load, the start just reached, or nothing to
  // say (a harness that cannot page, a conversation that was never longer).
  const [place, setPlace] = useState<"more" | "start" | null>(null);
  const [loading, setLoading] = useState(false);
  // How many messages were put above the first one read. Rows are keyed from
  // there, so a bubble keeps its own state when older ones land above it.
  const [above, setAbove] = useState(0);
  const busyRef = useRef(false);
  const heldRef = useRef<{ top: number; height: number } | null>(null);

  const load = useCallback(async () => {
    if (busyRef.current) return;
    busyRef.current = true;
    setLoading(true);
    try {
      await loadRef.current();
    } finally {
      busyRef.current = false;
      setLoading(false);
    }
  }, [loadRef]);

  const onScroll = (event: React.UIEvent<HTMLElement>) => {
    if (place === "more" && event.target === event.currentTarget && event.currentTarget.scrollTop <= NEAR_TOP_PX) void load();
  };

  /** What a history read said about the messages before it. */
  const noteRead = useCallback((hasOlder: boolean | undefined, older: boolean) => {
    setPlace((was) => (hasOlder ? "more" : hasOlder === false && (older || was === "start") ? "start" : null));
  }, []);

  /** Called just before an older page is painted, with the list on screen and the one to come: how many messages it puts above. */
  const holdPlace = useCallback((shown: readonly ChatMessage[], next: readonly ChatMessage[]): number => {
    let added = 0;
    for (let i = 0; i < shown.length; i += 1) {
      const at = next.findIndex((m) => m.role === shown[i].role && m.timestamp === shown[i].timestamp && m.text === shown[i].text);
      if (at === -1) continue;
      added = Math.max(0, at - i);
      break;
    }
    const el = transcriptRef.current;
    if (added > 0) {
      if (el) heldRef.current = { top: el.scrollTop, height: el.scrollHeight };
      setAbove((n) => n + added);
    }
    return added;
  }, [transcriptRef]);

  useLayoutEffect(() => {
    const held = heldRef.current;
    const el = transcriptRef.current;
    heldRef.current = null;
    if (held && el) el.scrollTop = held.top + el.scrollHeight - held.height;
  }, [above, transcriptRef]);

  /** Another conversation, or none: whatever is read next says what is above it. */
  const reset = useCallback(() => setPlace(null), []);

  return { place, loading, above, load, onScroll, noteRead, holdPlace, reset };
}
