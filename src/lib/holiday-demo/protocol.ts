import { toPage } from "@/components/settings/map";
import type { DemoScene } from "@/lib/chat-demo/director";
import type { DemoTheme } from "@/lib/chat-demo/protocol";
import { SCENES, sceneFits } from "@/lib/chat-demo/scenes";
import { DESKTOP_STYLE_IDS, type DesktopStyleId } from "@/lib/desktop-style";
import { BOX_PEOPLE, BOX_STATES, type BoxPerson, type BoxState } from "./settings-box";

/** `new` is for the apps alone: a box on its first day, nothing in it yet. Settings is `calm` then. */
export type DemoBoxState = BoxState | "new";

/** What the bar of /holiday-demo and the desktop under it say to each other. */

/** "classic" is the new interface, "current" today's. The other looks are reached by the address only (`?look=jewel`). */
export type DemoLook = DesktopStyleId | "current";
export type DemoScreen = "desktop" | "phone";
/** The picture behind the icons: the box's own, or the quiet one drawn for the new look. */
export type DemoWall = "current" | "calm";
/** Told to a desktop that is already up, so its windows and its chat stay. */
export interface DemoDress { look: DemoLook; theme: DemoTheme; wall: DemoWall }
/** What the page opens in with nothing in the address and nothing kept. */
export const FIRST_DRESS: DemoDress = { look: "classic", theme: "dark", wall: "current" };
const DRESS_KEY = "clawbox.holidayDemo.dress";
/**
 * The browser's own store, taken hold of when this file loads. On a phone the desktop runs in the page itself,
 * and the pretend box (installDemoBox) then puts a store in memory in its place: what is kept there is gone on the next visit.
 */
const ownStore = ((): Storage | null => {
  try {
    return typeof window === "undefined" ? null : window.localStorage;
  } catch {
    return null;
  }
})();

/** This browser's last choice in the bar; what cannot be read is not there. */
export function keptDress(): Partial<DemoDress> {
  try {
    const kept = JSON.parse(ownStore?.getItem(DRESS_KEY) ?? "null") as Partial<Record<keyof DemoDress, unknown>> | null;
    return {
      ...(kept?.look === "current" || kept?.look === "classic" ? { look: kept.look } : {}),
      ...(kept?.theme === "light" || kept?.theme === "dark" ? { theme: kept.theme } : {}),
      ...(kept?.wall === "calm" || kept?.wall === "current" ? { wall: kept.wall } : {}),
    };
  } catch {
    return {};
  }
}
export function keepDress({ look, theme, wall }: DemoDress): void {
  try {
    ownStore?.setItem(DRESS_KEY, JSON.stringify({ look, theme, wall }));
  } catch {
    // Storage refused (a private window): the choice lasts this visit, and stands in the address.
  }
}
export interface DemoProgress { at: number; total: number; label: string; state: "playing" | "paused" | "done" }

/** Which box Settings finds, and who looks at it: by the address only, the bar stays small. */
export interface DemoBoxAsk { box?: DemoBoxState; who?: BoxPerson; lang?: "bg"; engine?: "hermes"; monitors?: "2"; /** A page of Settings, or an app by its id on the desktop. */ open?: string; /** This app: its id on the desktop. */ app?: string }
export interface DemoAsk extends DemoDress, DemoBoxAsk { scene: string | null; run: string }
export type DemoWord = { holiday: "dress"; dress: DemoDress } | { holiday: "progress"; run: string; progress: DemoProgress } | { holiday: "theme"; theme: DemoTheme };
export const isDemoWord = (value: unknown): value is DemoWord => typeof (value as { holiday?: unknown } | null)?.holiday === "string";

/** The address first, then what this browser kept, then how the page opens. */
export function readAsk(params: URLSearchParams, kept: Partial<DemoDress> = {}): DemoAsk {
  const look = params.get("look"), theme = params.get("theme"), wall = params.get("wall");
  return {
    look: look === "current" ? "current" : DESKTOP_STYLE_IDS.find((id) => id === look) ?? kept.look ?? FIRST_DRESS.look,
    theme: theme === "light" || theme === "dark" ? theme : kept.theme ?? FIRST_DRESS.theme,
    wall: wall === "calm" || wall === "current" ? wall : kept.wall ?? FIRST_DRESS.wall,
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
  return new URLSearchParams({ look: ask.look, theme: ask.theme, wall: ask.wall, run: ask.run, ...(ask.scene ? { scene: ask.scene } : {}), ...Object.fromEntries((["box", "who", "lang", "engine", "monitors", "open", "app"] as const).flatMap((key) => (ask[key] ? [[key, ask[key]]] : []))) }).toString();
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
