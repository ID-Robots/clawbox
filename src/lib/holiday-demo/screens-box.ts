"use client";

import { activityBox } from "./activity-box";
import type { AppAsk, AppBox } from "./app-boxes";
import { browserBox } from "./browser-box";
import { clawdleBox } from "./clawdle-box";

/** The pretend box's answers for the browser, Remote Desktop, Live Activity and Clawdle: one file each. */
export function screensBox(ask: AppAsk): AppBox {
  const boxes = [activityBox(ask), browserBox(ask), clawdleBox(ask)];
  return async (call) => {
    for (const box of boxes) { const said = await box(call); if (said) return said; }
    return null;
  };
}
