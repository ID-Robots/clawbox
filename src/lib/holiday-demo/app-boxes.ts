"use client";

import type { SettingsBoxAsk } from "./settings-box";
import { clawkeepBox } from "./clawkeep-box";
import { storeBox } from "./store-box";
import { filesBox } from "./files-box";
import { memoryBox } from "./memory-box";
import { inBulgarian } from "./prime-radiant-bg";
import { primeRadiantBox } from "./prime-radiant-box";
import { screensBox } from "./screens-box";
import { codingBox } from "./coding-box";

/**
 * The pretend box's answers for every app but Settings (TASK-3907): one file an
 * app, invented data, kept in memory, so what a button changed is still changed
 * on the next look. Asked before the Settings box, and `null` means "not mine".
 *
 * `?box=` gives the same three situations as in Settings: `calm` is an ordinary
 * day, `attention` has something waiting for the owner, `trouble` does not
 * answer or has failed. `?box=new` is a box on its first day, with nothing in it.
 */
export interface AppAsk extends Omit<SettingsBoxAsk, "state"> { state: SettingsBoxAsk["state"] | "new" }
export interface AppCall { method: string; url: URL; body: Record<string, unknown>; /** As the page sent it: an upload, a form. */ raw?: BodyInit | null; signal?: AbortSignal | null }
export type AppBox = (call: AppCall) => Promise<Response | null> | Response | null;

export const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
export const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", date: new Date().toUTCString() } });

const wikiBox = (ask: AppAsk) => ask.locale === "bg" ? inBulgarian(primeRadiantBox(ask)) : primeRadiantBox(ask);
const MAKERS: readonly ((ask: AppAsk) => AppBox)[] = [clawkeepBox, storeBox, filesBox, memoryBox, wikiBox, screensBox, codingBox];

export function appBoxes(ask: AppAsk): AppBox {
  const boxes = MAKERS.map((make) => make(ask));
  return async (call) => {
    for (const box of boxes) { const said = await box(call); if (said) return said; }
    return null;
  };
}
