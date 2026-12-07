"use client";

import { useEffect, useState } from "react";

/**
 * The trial ClawBox's banner (TASK-3231, docs/agents/trial-vm.md): on a trial
 * box — `GET /setup-api/users/me` answers `trial: true` — the desktop draws an
 * orange strip at the very top (`TrialBanner.tsx`), above every window and not
 * closable. This module is where it says how tall it is, the way the laptop's
 * kiosk bar does through `kiosk-bar-inset.ts`: everything the desktop lays
 * against its top edge (a maximized or snapped window, the docked chat, the
 * notices, the icon grid) starts below `kioskBarInset() + trialBannerInset()`.
 *
 * Its own number, never the kiosk bar's variable: `kioskBarInset() > 0` is how
 * the desktop knows it is the kiosk (`kiosk-tabs-client.ts`, `isBoxOwnScreen`).
 * On every box that is not a trial nothing sets it and it stays 0, the layout
 * the desktop always had.
 */

/** Where "Get the full ClawBox" and the real-ClawBox-only pop-up's "Get ClawBox" go. */
export const CLAWBOX_BUY_URL = "https://clawbox.com/buy/clawbox";

/** Fired on `window` whenever the banner's height changes (to 0 when it goes). */
export const TRIAL_BANNER_EVENT = "clawbox:trial-banner";

/** Anything taller is not the banner, and may not swallow the desktop. */
const MAX_INSET = 160;

let inset = 0;

/** The banner's height in CSS px, 0 when there is no banner. */
export function trialBannerInset(): number {
  return inset;
}

/** The banner's own report of its height; 0 when it unmounts. */
export function setTrialBannerInset(px: number): void {
  const next = Number.isFinite(px) && px > 0 ? Math.min(Math.ceil(px), MAX_INSET) : 0;
  if (next === inset) return;
  inset = next;
  if (typeof window !== "undefined") window.dispatchEvent(new Event(TRIAL_BANNER_EVENT));
}

/** The inset, re-read whenever the banner shows, hides or changes height. */
export function useTrialBannerInset(): number {
  const [value, setValue] = useState(0);
  useEffect(() => {
    const read = () => setValue(inset);
    window.addEventListener(TRIAL_BANNER_EVENT, read);
    // Read AFTER listening: a banner that mounts between the two is not missed.
    read();
    return () => window.removeEventListener(TRIAL_BANNER_EVENT, read);
  }, []);
  return value;
}
