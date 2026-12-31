"use client";

import { useCallback, useEffect, useRef, useState, useSyncExternalStore, type RefObject } from "react";
import { isCallLineTaken, watchCallLine } from "@/lib/call/call-state";
import { currentSpokenReply, subscribeSpokenReply } from "@/lib/spoken-reply-playback";

/** Turns off whichever clip on the page has its sound on: one at a time. */
let quietHolder: (() => void) | null = null;

/** A call, or a spoken answer, has the speaker. */
const speakerTaken = () => isCallLineTaken() || currentSpokenReply() !== null;
function watchSpeaker(onChange: () => void): () => void {
  const stops = [watchCallLine(onChange), subscribeSpokenReply(onChange)];
  return () => stops.forEach((stop) => stop());
}

export interface ClipSound {
  /** The clip on show plays with its sound. */
  sound: boolean;
  /** A call or a spoken answer is on: no clip speaks now. */
  taken: boolean;
  /** Only ever `true` from the owner's own press. */
  set: (on: boolean) => void;
  /** The button on the clip that left the page with the focus on it: the next slide's takes the focus over (WhatsNewClip). */
  refocusRef: RefObject<"sound" | "pause" | null>;
}

/**
 * Whether the What's new clips on a screen speak. Off until the owner presses
 * the speaker button, then on for the `slide`s that follow; never stored. Off
 * again once the page is hidden, another clip speaks, or a call or a spoken
 * answer begins. With `reduced` motion a press is for its own slide alone.
 */
export function useClipSound(slide: number, reduced: boolean): ClipSound {
  const taken = useSyncExternalStore(watchSpeaker, speakerTaken, () => false);
  const [on, set] = useState(false);
  const [turned, setTurned] = useState(slide);
  const refocusRef = useRef<"sound" | "pause" | null>(null);
  if (on && (taken || (reduced && turned !== slide))) set(false);
  if (turned !== slide) setTurned(slide);
  const off = useCallback(() => set(false), []);

  useEffect(() => {
    if (!on) return;
    quietHolder?.();
    quietHolder = off;
    const onVisibility = () => { if (document.hidden) off(); };
    document.addEventListener("visibilitychange", onVisibility);
    window.addEventListener("pagehide", off);
    return () => {
      if (quietHolder === off) quietHolder = null;
      document.removeEventListener("visibilitychange", onVisibility);
      window.removeEventListener("pagehide", off);
    };
  }, [on, off]);

  return { sound: on && !taken, taken, set, refocusRef };
}
