/**
 * This page's line to the box (TASK-4062): one request kept open at
 * /setup-api/desktop/line, on which the assistant's word for this desktop
 * arrives, and the next one, which says what became of it. The box's half is
 * src/lib/desktop-line.ts.
 *
 * A page in a background tab holds nothing: a browser gives a host six
 * connections, and a few forgotten tabs would leave none for the one in front.
 * It says now and then that it is there, and when it goes for good. The box's own screen is never "in the
 * background": another window over the desktop there is the owner's to see past.
 */

import { useEffect, useRef } from "react";
import type { DesktopCommand, DesktopResult, DesktopSeen } from "@/lib/desktop-command";
import { DESKTOP_LINE_URL, setThisDesktop, thisDesktop } from "@/lib/this-desktop";
import { watchTyping } from "@/lib/unsaved-work";
import { isBoxOwnScreen } from "@/lib/visible-interval";

/** Inside the box's patience with a hidden page (HIDDEN_GRACE_MS). */
const HIDDEN_WORD_MS = 30_000;
/** After an answer that was no answer, or one that came back at once with nothing. */
const RETRY_MS = 3_000;
/** A session that is over is the page's other polls' to act on; this one only stops hammering. */
const REFUSED_MS = 30_000;
/** Of several desktops the one used last is asked when it is not known which one the chat is on, so a page says so again when the last word is older than this. */
const USED_AGAIN_MS = 5_000;

/**
 * A page loaded again is the same desktop. Its id is left in the tab only as
 * the page goes, and taken by the one that comes: a tab duplicated from an open
 * page finds none, and a page come to from another one, the sign-in say, takes none.
 */
const DESK_KEY = "clawbox-desk";
function leaveDesk(id: string | null): void {
  try {
    if (id) sessionStorage.setItem(DESK_KEY, id);
    else sessionStorage.removeItem(DESK_KEY);
  } catch { /* loaded again, it is a new desktop */ }
}
function deskLeft(): string | null {
  let left: string | null = null;
  try { left = sessionStorage.getItem(DESK_KEY); } catch { /* none */ }
  leaveDesk(null);
  const [load] = performance.getEntriesByType?.("navigation") ?? [];
  return (load as PerformanceNavigationTiming | undefined)?.type === "reload" ? left : null;
}

const IN_BACKGROUND: DesktopResult = { ok: false, code: "in_background", message: "The ClawBox desktop went to a browser tab in the background, so nothing was moved." };

export function useDesktopLine({ on, describe, run }: {
  on: boolean;
  /** What this desktop is, in words for the assistant. */
  describe: () => DesktopSeen;
  run: (command: DesktopCommand) => Promise<DesktopResult>;
}): void {
  const latest = useRef({ describe, run });
  useEffect(() => { latest.current = { describe, run }; });

  useEffect(() => {
    if (!on) return;
    // `randomUUID` needs a secure context, which a box on the LAN is not.
    const desk = deskLeft() ?? `desk-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
    setThisDesktop(desk);
    let live = true;
    /** Closed, or loaded anew. One the browser keeps for "back" comes up again. */
    let left = false;
    let request: AbortController | null = null;
    let wake: (() => void) | null = null;
    // Opening the desktop is using it.
    let usedAt = Date.now();
    let saidAt = 0;
    let done: { id: string; result: DesktopResult } | undefined;
    let ran: typeof done;

    const away = () => document.visibilityState === "hidden" && !isBoxOwnScreen();
    const rest = (ms: number) => new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, ms);
      wake = () => { clearTimeout(timer); resolve(); };
    });
    /** Say it anew: the request in the air is out of date. */
    const again = () => {
      request?.abort();
      wake?.();
    };

    /** One request. Answers how long to wait before the next. */
    const ask = async (): Promise<number> => {
      const hidden = away();
      const sentAt = Date.now();
      saidAt = usedAt;
      request = new AbortController();
      const { signal } = request;
      try {
        const res = await fetch(DESKTOP_LINE_URL, {
          method: "POST",
          cache: "no-store",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ desk, ...latest.current.describe(), hidden, idleMs: sentAt - usedAt, ...(done ? { done } : {}) }),
          signal,
        });
        if (!res.ok) return res.status < 500 ? REFUSED_MS : RETRY_MS;
        const handed = await res.json() as { id?: string; command?: DesktopCommand } | null;
        done = undefined;
        if (handed?.id && handed.command) {
          // The box hands a command again when it has not heard back: it is done once.
          if (ran?.id !== handed.id) {
            request = null;
            // The tab may have gone to the background since the box handed it over.
            ran = { id: handed.id, result: away() ? IN_BACKGROUND : await latest.current.run(handed.command) };
          }
          done = ran;
          return 0;
        }
        if (hidden) return HIDDEN_WORD_MS;
        return Date.now() - sentAt < 1_000 ? RETRY_MS : 0;
      } catch {
        return signal.aborted ? 0 : RETRY_MS;
      } finally {
        request = null;
      }
    };

    void (async () => {
      while (live) {
        const wait = left ? HIDDEN_WORD_MS : await ask();
        if (live && wait > 0) await rest(wait);
      }
    })();

    const onLeave = () => {
      left = true;
      leaveDesk(desk);
      again();
      void Promise.resolve(fetch(DESKTOP_LINE_URL, {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ desk, gone: true }), keepalive: true,
      })).catch(() => { /* the box notices by itself, later */ });
    };
    const onBack = () => {
      if (!left) return;
      left = false;
      leaveDesk(null);
      again();
    };
    const onUse = () => {
      usedAt = Date.now();
      if (request && usedAt - saidAt > USED_AGAIN_MS) again();
    };
    const uses = ["pointerdown", "keydown", "wheel"] as const;
    for (const use of uses) window.addEventListener(use, onUse, { capture: true, passive: true });
    document.addEventListener("visibilitychange", again);
    window.addEventListener("pagehide", onLeave);
    window.addEventListener("pageshow", onBack);
    const stopWatching = watchTyping();
    return () => {
      live = false;
      if (thisDesktop() === desk) setThisDesktop(null);
      again();
      for (const use of uses) window.removeEventListener(use, onUse, { capture: true });
      document.removeEventListener("visibilitychange", again);
      window.removeEventListener("pagehide", onLeave);
      window.removeEventListener("pageshow", onBack);
      stopWatching();
    };
  }, [on]);
}
