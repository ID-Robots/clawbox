"use client";

import type { AppAsk, AppBox } from "./app-boxes";

/** The pretend box's answers for the App Store, Hermes skills and an installed app's settings. */
export function storeBox(ask: AppAsk): AppBox {
  void ask;
  return () => null;
}
