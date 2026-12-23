"use client";

import type { AppAsk, AppBox } from "./app-boxes";

/** The pretend box's answers for Memory Shard and Prime Radiant. */
export function memoryBox(ask: AppAsk): AppBox {
  void ask;
  return () => null;
}
