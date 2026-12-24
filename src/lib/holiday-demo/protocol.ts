import { toPage } from "@/components/settings/map";
import type { DemoScene } from "@/lib/chat-demo/director";
import type { DemoTheme } from "@/lib/chat-demo/protocol";
import { SCENES, sceneFits } from "@/lib/chat-demo/scenes";
import { DESKTOP_STYLE_IDS, type DesktopStyleId } from "@/lib/desktop-style";
import { BOX_PEOPLE, BOX_STATES, type BoxPerson, type BoxState } from "./settings-box";

/** `new` is for the apps alone: a box on its first day, nothing in it yet. Settings is `calm` then. */
export type DemoBoxState = BoxState | "new";

/** What the bar of /holiday-demo and the desktop under it say to each other. */

/** "classic" and "jewel" are the new interface in its two colour sets; "current" is today's. */
export type DemoLook = DesktopStyleId | "current";
export type DemoScreen = "desktop" | "phone";
/** Told to a desktop that is already up, so its windows and its chat stay. */
export interface DemoDress { look: DemoLook; theme: DemoTheme }
export interface DemoProgress { at: number; total: number; label: string; state: "playing" | "paused" | "done" }

/** Which box Settings finds, and who looks at it: by the address only, the bar stays small. */
export interface DemoBoxAsk { box?: DemoBoxState; who?: BoxPerson; lang?: "bg"; engine?: "hermes"; monitors?: "2"; /** A page of Settings, or an app by its id on the desktop. */ open?: string; /** This app: its id on the desktop. */ app?: string }
export interface DemoAsk extends DemoDress, DemoBoxAsk { scene: string | null; run: string }
export type DemoWord = { holiday: "dress"; dress: DemoDress } | { holiday: "progress"; run: string; progress: DemoProgress } | { holiday: "theme"; theme: DemoTheme };
export const isDemoWord = (value: unknown): value is DemoWord => typeof (value as { holiday?: unknown } | null)?.holiday === "string";

export function readAsk(params: URLSearchParams): DemoAsk {
  const look = params.get("look");
  return {
    look: look === "current" ? "current" : DESKTOP_STYLE_IDS.find((id) => id === look) ?? "jewel",
    theme: params.get("theme") === "light" ? "light" : "dark",
    scene: params.get("scene"),
    run: params.get("run") ?? "0",
    ...boxAsk(params),
  };
}
/** Only what was asked for: the bare address stays bare. */
function boxAsk(params: URLSearchParams): DemoBoxAsk {
  const open = params.get("open");
  const app = params.get("app");
  const box = ([...BOX_STATES, "new"] as const).find((id) => id === params.get("box"));
  const who = BOX_PEOPLE.find((id) => id === params.get("who"));
  return {
    ...(box && box !== "calm" ? { box } : {}), ...(who && who !== "owner" ? { who } : {}), ...(params.get("lang") === "bg" ? { lang: "bg" as const } : {}),
    ...(params.get("engine") === "hermes" ? { engine: "hermes" as const } : {}), ...(params.get("monitors") === "2" ? { monitors: "2" as const } : {}), ...(open && /^[\w-]{1,40}$/.test(open) ? { open } : {}), ...(app && /^[\w-]{1,60}$/.test(app) ? { app } : {}),
  };
}
/** What an address opens: a page of Settings only when `open` names one of its pages; every other name is an app's. */
export function askedToOpen({ open, app }: DemoBoxAsk): { section?: string; app?: string } {
  const section = open && toPage(open) ? open : undefined;
  const named = app ?? (section ? undefined : open);
  return { ...(section ? { section } : {}), ...(named ? { app: named } : {}) };
}
export function askQuery(ask: DemoAsk): string {
  return new URLSearchParams({ look: ask.look, theme: ask.theme, run: ask.run, ...(ask.scene ? { scene: ask.scene } : {}), ...Object.fromEntries((["box", "who", "lang", "engine", "monitors", "open", "app"] as const).flatMap((key) => (ask[key] ? [[key, ask[key]]] : []))) }).toString();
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
