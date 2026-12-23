import type { DemoScene } from "@/lib/chat-demo/director";
import type { DemoTheme } from "@/lib/chat-demo/protocol";
import { SCENES, sceneFits } from "@/lib/chat-demo/scenes";
import { DESKTOP_STYLE_IDS, type DesktopStyleId } from "@/lib/desktop-style";

/** What the bar of /holiday-demo and the desktop under it say to each other. */

export type DemoLook = DesktopStyleId | "current";
export type DemoScreen = "desktop" | "phone";
/** Told to a desktop that is already up, so its windows and its chat stay. */
export interface DemoDress { look: DemoLook; theme: DemoTheme }
export interface DemoProgress { at: number; total: number; label: string; state: "playing" | "paused" | "done" }

export interface DemoAsk extends DemoDress { scene: string | null; run: string }
export type DemoWord = { holiday: "dress"; dress: DemoDress } | { holiday: "progress"; run: string; progress: DemoProgress } | { holiday: "theme"; theme: DemoTheme };
export const isDemoWord = (value: unknown): value is DemoWord => typeof (value as { holiday?: unknown } | null)?.holiday === "string";

export function readAsk(params: URLSearchParams): DemoAsk {
  const look = params.get("look");
  return {
    look: look === "current" ? "current" : DESKTOP_STYLE_IDS.find((id) => id === look) ?? "polish",
    theme: params.get("theme") === "light" ? "light" : "dark",
    scene: params.get("scene"),
    run: params.get("run") ?? "0",
  };
}
export function askQuery(ask: DemoAsk): string {
  return new URLSearchParams({ look: ask.look, theme: ask.theme, run: ask.run, ...(ask.scene ? { scene: ask.scene } : {}) }).toString();
}

/**
 * Scenes that have no place in the desktop's own chat: `welcome` is a card of
 * the full-page chat, which the desktop never opens, and `free` is what this
 * page is when no scene plays.
 */
export const LEFT_OUT = ["welcome", "free"];

const surfaceOf = (screen: DemoScreen) => (screen === "phone" ? "phone" : "popup");
export const fitsScreen = (scene: DemoScene, screen: DemoScreen): boolean => sceneFits(scene, { harness: scene.harness ?? "openclaw", surface: surfaceOf(screen) });

/** The menu: the suggestions first, they are what is new. */
export const DEMO_SCENES = [...SCENES.filter((g) => g.group === "Suggestions"), ...SCENES.filter((g) => g.group !== "Suggestions")]
  .map(({ group, scenes }) => ({ group, scenes: scenes.filter((scene) => !LEFT_OUT.includes(scene.id)) }));

export const demoScene = (id: string | null): DemoScene | null => DEMO_SCENES.flatMap((g) => g.scenes).find((scene) => scene.id === id) ?? null;
