"use client";

import type { AppAsk, AppBox } from "./app-boxes";

/** The pretend box's answers for Files and Screenshot. */
export function filesBox(ask: AppAsk): AppBox {
  void ask;
  return () => null;
}
