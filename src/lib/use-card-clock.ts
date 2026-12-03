"use client";

import { useEffect, useState } from "react";
import { boxNowMs } from "@/lib/box-clock";

/**
 * ONE second-ticker for every coding card's clock on the page (TASK-3060).
 *
 * Each live run and team card used to own a `setInterval`, so N live cards
 * were N timers firing apart from each other and N renders a second — and a
 * card with a clock AND a time-left bar was two. One ticker calls every
 * subscribed clock in the same task, which React draws as one commit, and it
 * stops while the page is hidden, where nobody reads a clock. The time is the
 * box's (src/lib/box-clock.ts), as the runs' starts are stamped on it.
 */
const listeners = new Set<() => void>();
let ticker: ReturnType<typeof setInterval> | null = null;

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  if (ticker === null) {
    ticker = setInterval(() => {
      if (typeof document !== "undefined" && document.visibilityState === "hidden") return;
      for (const tick of [...listeners]) tick();
    }, 1000);
  }
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0 && ticker !== null) {
      clearInterval(ticker);
      ticker = null;
    }
  };
}

/** The box's clock, moved once a second by the shared ticker while `ticking`. */
export function useCardClock(ticking: boolean): number {
  const [now, setNow] = useState(() => boxNowMs());
  useEffect(() => {
    if (!ticking) return;
    return subscribe(() => setNow(boxNowMs()));
  }, [ticking]);
  return now;
}
