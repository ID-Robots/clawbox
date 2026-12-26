"use client";

import { useEffect, useState } from "react";
import WebappFrame from "./WebappFrame";

/** The idle minutes Settings offers (TASK-3677), and what a box that never chose reads. */
export const SCREENSAVER_MIN_MINUTES = 1;
export const SCREENSAVER_MAX_MINUTES = 120;
export const SCREENSAVER_DEFAULT_MINUTES = 10;

/** A stored `ui_screensaver_minutes` as a whole number in range; the default for anything else. */
export function screensaverMinutes(value: unknown): number {
  const n = typeof value === "number" ? value : typeof value === "string" && value.trim() ? Number(value) : NaN;
  if (!Number.isFinite(n)) return SCREENSAVER_DEFAULT_MINUTES;
  return Math.min(SCREENSAVER_MAX_MINUTES, Math.max(SCREENSAVER_MIN_MINUTES, Math.round(n)));
}

/** The owner being there: each restarts the idle count, and the first one closes the screensaver. */
const INPUT_EVENTS = ["pointermove", "pointerdown", "keydown", "wheel", "touchstart"] as const;
/** What is left of a press that closed it — kept from the desktop underneath, which was not pressed. */
const PRESS_TAIL = ["click", "auxclick", "contextmenu", "dblclick"] as const;
/** How long after that press is let go its click may still arrive (a tap's comes late). */
const PRESS_TAIL_MS = 500;

const SCREENSAVER_ID = "clawbox-screensaver";

/** Whether the screensaver covers the desktop now: a notice raised under it is seen by nobody. */
export function screensaverOnScreen(): boolean {
  return document.getElementById(SCREENSAVER_ID) !== null;
}

/** Only a page the browser can show — the desktop's rule for a webapp window. */
function frameSrc(url: string): string | null {
  try {
    const u = new URL(url, window.location.origin);
    return u.protocol === "http:" || u.protocol === "https:" ? u.href : null;
  } catch {
    return null;
  }
}

/**
 * The desktop's screensaver: after `minutes` with no pointer, key, wheel or
 * touch input, the chosen installed app fills the viewport above everything
 * (every monitor, in monitor mode — the desktop page spans them all), with no
 * chrome around it. The first input of any kind closes it without reaching
 * the desktop, and focus goes back where it was. The frame is REMOVED on
 * close, so the app stops rendering. It does not start while an element — an
 * app's frame or a video — is fullscreen, nor while the page is hidden, and
 * the count starts again when either ends; the desktop page itself in
 * fullscreen (the shelf's button) is still the desktop. Nor while focus is in
 * an app's frame: input there never reaches the desktop, so it counts again.
 *
 * `appId` null is Off: no timer and no listener at all.
 */
export default function Screensaver({ appId, url, name, minutes }: {
  appId: string | null;
  /** The app's `webappUrl`. */
  url: string | null;
  name: string;
  minutes: number;
}) {
  // The address on screen, or null while the desktop is.
  const [shown, setShown] = useState<string | null>(null);

  useEffect(() => {
    const src = appId && url ? frameSrc(url) : null;
    if (!src) return;
    let idle: ReturnType<typeof setTimeout> | undefined;
    let tail: ReturnType<typeof setTimeout> | undefined;
    let open = false;
    let focusBack: Element | null = null;
    // Where the pointer last was. Chrome can send a pointermove that did not
    // move — content changing under a still cursor, this overlay appearing
    // under it — and that is not the owner.
    let lastX = Number.NaN;
    let lastY = Number.NaN;

    const blocked = () => {
      const full = document.fullscreenElement;
      return document.visibilityState === "hidden" || (!!full && full !== document.documentElement);
    };
    const start = () => {
      // The page coming back, or the fullscreen ending, starts the count again
      // (`onBlockerChange`); until then there is nothing to start.
      if (blocked()) return;
      // Input inside an app's frame never reaches this window, so focus in a
      // frame may be an owner at work there: count again instead of opening.
      if (document.activeElement instanceof HTMLIFrameElement && document.hasFocus()) {
        arm();
        return;
      }
      focusBack = document.activeElement;
      open = true;
      setShown(src);
    };
    const arm = () => {
      clearTimeout(idle);
      idle = setTimeout(start, minutes * 60_000);
    };
    const restoreFocus = () => {
      if (focusBack instanceof HTMLElement && focusBack.isConnected) focusBack.focus({ preventScroll: true });
      focusBack = null;
    };
    const endTail = () => {
      clearTimeout(tail);
      for (const type of PRESS_TAIL) window.removeEventListener(type, swallow, true);
      window.removeEventListener("pointerup", pressEnded, true);
      window.removeEventListener("pointercancel", pressEnded, true);
    };
    const swallow = (e: Event) => {
      e.preventDefault();
      e.stopPropagation();
      // A click is the end of the press it belongs to.
      if (e.type === "click" || e.type === "auxclick") endTail();
    };
    const pressEnded = () => {
      clearTimeout(tail);
      tail = setTimeout(endTail, PRESS_TAIL_MS);
    };
    const onInput = (e: Event) => {
      if (e.type === "pointermove") {
        const { screenX, screenY, movementX, movementY } = e as PointerEvent;
        const moved = Number.isNaN(lastX) ? movementX !== 0 || movementY !== 0 : screenX !== lastX || screenY !== lastY;
        lastX = screenX;
        lastY = screenY;
        if (!moved) return;
      }
      if (open) {
        open = false;
        e.stopPropagation();
        if (e.type === "keydown" || e.type === "pointerdown") e.preventDefault();
        if (e.type === "pointerdown") {
          endTail();
          for (const type of PRESS_TAIL) window.addEventListener(type, swallow, true);
          window.addEventListener("pointerup", pressEnded, true);
          window.addEventListener("pointercancel", pressEnded, true);
        }
        setShown(null);
        restoreFocus();
      }
      arm();
    };
    const onBlockerChange = () => {
      if (!open) arm();
    };

    for (const type of INPUT_EVENTS) {
      window.addEventListener(type, onInput, { capture: true, passive: type === "wheel" || type === "touchstart" });
    }
    document.addEventListener("visibilitychange", onBlockerChange);
    document.addEventListener("fullscreenchange", onBlockerChange);
    arm();
    return () => {
      clearTimeout(idle);
      endTail();
      for (const type of INPUT_EVENTS) window.removeEventListener(type, onInput, true);
      document.removeEventListener("visibilitychange", onBlockerChange);
      document.removeEventListener("fullscreenchange", onBlockerChange);
      if (open) restoreFocus();
      setShown(null);
    };
  }, [appId, url, minutes]);

  if (!shown || !appId) return null;
  return (
    // Focused while open, so a key reaches this page even when an app's frame
    // had focus. The frame is inert: it can take neither focus nor the
    // pointer, so the first input lands here.
    <div
      id={SCREENSAVER_ID}
      ref={(el) => el?.focus({ preventScroll: true })}
      tabIndex={-1}
      data-testid="screensaver"
      className="fixed inset-0 bg-black outline-none cursor-none"
      style={{ zIndex: 2147483647 }}
    >
      <div inert className="w-full h-full">
        <WebappFrame appId={appId} src={shown} title={name} />
      </div>
    </div>
  );
}
