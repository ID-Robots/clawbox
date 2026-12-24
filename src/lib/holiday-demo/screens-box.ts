"use client";

import type { AppAsk, AppBox } from "./app-boxes";

/** The pretend box's answers for the browser, Remote Desktop, Live Activity, Clawdle and System Update. */
export function screensBox(ask: AppAsk): AppBox {
  void ask;
  return () => null;
}
