"use client";

import type { AppAsk, AppBox } from "./app-boxes";

/** The pretend box's answers for Coding Agent. */
export function codingBox(ask: AppAsk): AppBox {
  void ask;
  return () => null;
}
