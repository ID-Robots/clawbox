"use client";

import { useSyncExternalStore } from "react";
import { inClawBoxApp } from "./clawbox-app";

const never = () => () => {};

/** `inClawBoxApp` for a component: right from its first render in the browser, and never a hydration mismatch. */
export function useInClawBoxApp(): boolean {
  return useSyncExternalStore(never, inClawBoxApp, () => false);
}
