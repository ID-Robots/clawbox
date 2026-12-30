"use client";

import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { displayCaptureSupported, prepareDisplayCapture } from "@/components/screenshot/display-capture";
import {
  DEFAULT_SCREENSHOT_SETTINGS,
  type ScreenshotSettings,
  cachedScreenshotSettings,
  loadScreenshotSettings,
  saveScreenshotSettings,
} from "@/components/screenshot/settings";
import type { CaptureEngineId } from "@/lib/screenshot/session";

/** For a value that never changes while the page lives. */
export const noSubscription = () => () => {};

/** How a picture is taken: who takes it, whether this window steps aside, whether a video has sound. */
export function useCaptureOptions() {
  // Remembered in the desktop's preferences (screenshot/settings.ts). The
  // defaults stand until a valid saved value arrives, and a choice made before
  // it arrives wins over it.
  const [options, setOptions] = useState<ScreenshotSettings>(() => cachedScreenshotSettings() ?? DEFAULT_SCREENSHOT_SETTINGS);
  const latest = useRef(options);
  const ownerChanged = useRef(false);
  useEffect(() => {
    let live = true;
    void loadScreenshotSettings().then((saved) => {
      if (!live || !saved || ownerChanged.current) return;
      latest.current = saved;
      setOptions(saved);
    });
    return () => {
      live = false;
    };
  }, []);
  const change = useCallback((patch: Partial<ScreenshotSettings>) => {
    const next = { ...latest.current, ...patch };
    ownerChanged.current = true;
    latest.current = next;
    setOptions(next);
    // Fire and forget: a save that fails costs the memory of the choice, never the capture.
    void saveScreenshotSettings(next);
  }, []);

  // Whether the browser's own capture exists here: a fact of the page's context, read on the client.
  const browserCapture = useSyncExternalStore(noSubscription, displayCaptureSupported, () => false);
  // Where it is offered, this tab is marked now so a later frame of it can be recognised.
  useEffect(() => {
    if (browserCapture) prepareDisplayCapture();
  }, [browserCapture]);
  // A saved "Browser" where this page cannot offer it captures with Built-in,
  // and stays saved for the page that can.
  const engine: CaptureEngineId = browserCapture ? options.engine : "dom";

  /** For a click that must start at once: the microphone as it is switched right now. */
  const microphoneNow = useCallback(() => latest.current.microphone, []);
  return { options, change, engine, browserCapture, microphoneNow };
}

export type CaptureOptions = ReturnType<typeof useCaptureOptions>;
