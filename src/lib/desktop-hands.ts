/**
 * The assistant's hands on the desktop page (TASK-4062): one command in, what
 * the desktop then shows out.
 *
 * No window system of its own. `DeskControls` is the page's own functions, the
 * ones its icons, title bars, bar and menus call, and its state as last drawn;
 * a command calls them, waits until the page has drawn the change, and answers
 * from what it reads then, never from what it meant to do. A thing the page
 * did not do is a refusal in plain words.
 *
 * Places come out of the same rects a drag lands on (src/lib/window-snap.ts),
 * so nothing ends off the visible screen.
 */

import type { ChatControl } from "@/components/ChatPopup";
import type { WindowAsk } from "@/components/ChromeWindow";
import { deskScreens, screenAt, screenForRect, type DeskRect, type DeskScreen } from "@/lib/desktop-screens";
import { isRadiantAction, parsePlace, parseSize, type Box, type DesktopCommand, type DesktopLook, type DesktopResult, type Place, type RadiantLook, type RefusalCode } from "@/lib/desktop-command";
import { endIdleTerminalSessions, forgetIdleSessions } from "@/lib/terminal-sessions";
import { unsavedIn } from "@/lib/unsaved-work";
import { edgeGap, getSnapRect, MIN_DOCKED_CHAT_WIDTH, MIN_WINDOW_HEIGHT, MIN_WINDOW_WIDTH, workArea, type SnapZone } from "@/lib/window-snap";

export interface DeskWindow {
  id: string;
  appId: string;
  title: string;
  zIndex: number;
  minimized: boolean;
  x?: number;
  y?: number;
  width?: number;
  height?: number;
  maximized?: boolean;
  snapped?: SnapZone;
  /** Where a maximized or snapped window goes back to. */
  restore?: DeskRect;
  /** The last `askWindow` the window has carried out. */
  askDone?: number;
  /** A Terminal's tabs, each a session on the box that ends with the window. */
  terminal?: { tabs: { session?: string }[] };
}

export interface DeskControls {
  layout: "desktop" | "tablet" | "phone";
  /** The strips a pinned chat keeps from the windows. */
  insets: { left: number; right: number };
  /** `outside`: opens as a browser tab or a native window, not as one of these windows. */
  apps: { id: string; name: string; kind: "window" | "chat" | "outside" }[];
  windows: DeskWindow[];
  openApp: (appId: string, inside?: Record<string, string>, another?: boolean) => void;
  /** Out of the bar and in front. */
  showWindow: (id: string) => void;
  minimizeWindow: (id: string) => void;
  closeWindow: (id: string) => void;
  /** Returns the ask's number, for `askDone`. */
  askWindow: (id: string, to: WindowAsk["to"], at?: WindowAsk["at"], sized?: boolean) => number;
  chat: { open: boolean; zIndex: number; control: ChatControl | null; show: () => void; close: () => void };
  /** Chat tabs in windows of their own. */
  chatWindows: { session: string; title: string; zIndex: number; control: ChatControl | null }[];
  showChatWindow: (session: string) => void;
  closeChatWindow: (session: string) => void;
  icons: { id: string; appId: string; name: string; row: number; col: number }[];
  /** False when that leaves it where it stands: icons keep no gaps. */
  moveIcon: (id: string, slot: { row: number; col: number }) => boolean;
  addIcon: (appId: string) => void;
  /** By the icon's id. */
  removeIcon: (id: string) => void;
  arrangeIcons: () => void;
  /** Whether they stand as `arrangeIcons` puts them. */
  iconsArranged: () => boolean;
  pinned: string[];
  pin: (appId: string) => void;
  unpin: (appId: string) => void;
  /** Null where there is none: a phone held upright. */
  menu: { open: boolean; set: (open: boolean) => void } | null;
  /** A phone's home pages, from 0; null anywhere else. */
  pages: { at: number; of: number; show: (page: number) => void } | null;
  /** Whether the browser's history has caught up with what is open: closing something steps it back, and that takes a moment. */
  backSettled: () => boolean;
}

/**
 * How long the page may take to draw what was asked: longer than the box waits
 * for the answer (ANSWER_WAIT_MS). A page slower than that is "not known" to
 * the assistant, never "did not move" about a window that then moves.
 */
const SETTLE_MS = 10_000;
/** An app the box has only just been given reaches the page with the notice ring's next read. */
const NEW_APP_MS = 3_500;
/** A chat that has just been opened, or is reconnecting, has no tab to give yet. */
const CHAT_READY_MS = 4_000;
const POLL_MS = 15;
/** The gutter a floating chat keeps from the page's edges (ChatPopup's VIEWPORT_MARGIN). */
const CHAT_GUTTER = 8;
/** What a chat tab's own window needs of an arrangement, its gutters included (MIN_CHAT_HEIGHT in ChatPopup.tsx is 250). */
const CHAT_CELL = { width: MIN_DOCKED_CHAT_WIDTH + 2 * CHAT_GUTTER, height: 250 + 2 * CHAT_GUTTER };
/** How long a command waits for `backSettled`. */
const BACK_MS = 500;

/** What a phone can do for the assistant; the rest it says it cannot. */
const PHONE_ACTIONS: ReadonlySet<string> = new Set([
  "look", "open", "chat_open", "chat_close", "chat_new_tab", "chat_tab", "window_front", "window_minimize", "window_close", "minimize_all", "page",
]);
const PHONE_CANNOT = "This is a phone: one app fills the screen, so nothing can be pinned, moved, resized, put side by side or pinned to the bar here. A phone can open, show and close apps and the chat, switch chat tabs and change the home page.";

/** Prime Radiant's id as an app and as a window's. */
const RADIANT = "prime-radiant";

export class Refusal extends Error {
  constructor(readonly code: RefusalCode, message: string) { super(message); }
}

const pause = (ms: number) => new Promise<void>((resolve) => { setTimeout(resolve, ms); });

export async function until(check: () => boolean, ms = SETTLE_MS): Promise<boolean> {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() >= end) return false;
    await pause(POLL_MS);
  }
  return true;
}

const px = (value: number) => Math.round(value);
const near = (a: number, b: number) => Math.abs(a - b) <= 2;
const shown = (r: DeskRect) => `${px(r.width)}x${px(r.height)} at ${px(r.x)},${px(r.y)}`;
const same = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();
export const listed = (names: string[]) => (names.length < 2 ? names.join("") : `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`);

/** A window's element: a phone draws its own, and a card of the same id in Recents. */
export function windowElement(id: string): HTMLElement | null {
  const all = [...document.querySelectorAll<HTMLElement>("[data-phone-window], [data-window-id]")];
  return all.find((el) => el.dataset.phoneWindow === id) ?? all.find((el) => el.dataset.windowId === id) ?? null;
}

const HOLDS = { text: "unsaved text", unseen: "maybe unsaved text", program: "a running program", prompt: "words typed at the prompt" } as const;

const CHAT_WORDS = /^(the )?(main )?(chat|assistant|clawbox)( window)?$/i;

export async function runDesktopCommand(command: DesktopCommand, read: () => DeskControls): Promise<DesktopResult> {
  try {
    if (command.action === "look") return { ok: true, did: "", look: await look(read()) };
    if (command.action === "radiant_look") return { ok: true, did: "", radiant: await radiantLook(read()) };
    if (read().layout === "phone" && !PHONE_ACTIONS.has(command.action) && !isRadiantAction(command.action)) throw new Refusal("phone", PHONE_CANNOT);
    readWords(command);
    return { ok: true, did: await act(command, read) };
  } catch (err) {
    if (err instanceof Refusal) return { ok: false, code: err.code, message: err.message };
    return { ok: false, code: "not_possible", message: `The desktop could not do that: ${err instanceof Error ? err.message : "unknown error"}.` };
  } finally {
    // What the next command opens must not overtake the step back this one took:
    // that entry would be lost, and a later close would leave the desktop's page.
    await until(() => read().backSettled(), BACK_MS);
  }
}

function act(command: DesktopCommand, read: () => DeskControls): Promise<string> {
  const desk = read();
  const target = command.target;
  // "Close the chat" by a window's word is still the chat.
  const isChat = target !== undefined && CHAT_WORDS.test(target.trim());
  switch (command.action) {
    case "open": return open(command, read);
    case "chat_open": return openChat(command, read);
    case "chat_close": return closeChat(read);
    case "chat_place": return placeChat(command, read);
    case "chat_new_tab": return inChat(read, () => newChatTab(read));
    case "chat_tab": return inChat(read, () => showChatTab(command, read));
    case "window_front":
      return isChat ? openChat({ action: "chat_open" }, read) : frontWindow(findWindow(desk, target), read);
    case "window_place":
      return isChat ? placeChat(command, read) : placeWindow(findWindow(desk, target), command, read);
    case "window_minimize":
      return isChat ? closeChat(read) : minimize(findWindow(desk, target), read);
    case "window_maximize":
      if (isChat) throw new Refusal("not_possible", "The chat cannot be maximized. Pin it to a side, or give it a size with chat_place.");
      return maximize(findWindow(desk, target), command, read);
    case "window_restore":
      return isChat ? openChat({ action: "chat_open" }, read) : restore(findWindow(desk, target), read);
    case "window_close":
      return isChat ? closeChat(read) : close(findWindow(desk, target), read);
    case "window_new": return another(command, read);
    case "side_by_side": case "grid": return arrange(command, read);
    case "minimize_all": return minimizeAll(read);
    case "icon_move": return moveIcon(command, read);
    case "icon_add": return addIcon(command, read);
    case "icon_remove": return removeIcon(command, read);
    case "icons_arrange": return arrangeIcons(read);
    case "bar_pin": case "bar_unpin": return pin(command, read);
    case "menu_open": case "menu_close": return menu(command.action === "menu_open", read);
    case "page": return page(command, read);
    default:
      if (isRadiantAction(command.action)) return inRadiant(command, read); throw new Refusal("bad_request", "That is not something the desktop does.");
  }
}

// ── Seeing ─────────────────────────────────────────────────────────────────

/** Titles are other people's words: one line, bounded. */
export const title = (text: string) => text.replace(/\s+/g, " ").trim().slice(0, 80);

function monitorOf(rect: DeskRect): number {
  const at = screenForRect(rect);
  return Math.max(0, deskScreens().findIndex((screen) => screen.id === at.id)) + 1;
}

const rectOf = (win: DeskWindow): DeskRect | null => {
  // A maximized window's record is the rect it goes back to; the page knows where it stands.
  const el = win.maximized ? windowElement(win.id)?.getBoundingClientRect() : null;
  if (el && el.width > 0) return { x: el.x, y: el.y, width: el.width, height: el.height };
  if (win.x !== undefined && win.y !== undefined && win.width !== undefined && win.height !== undefined) return { x: win.x, y: win.y, width: win.width, height: win.height };
  // One never moved has told the page nothing yet.
  const drawn = windowElement(win.id);
  if (!drawn) return null;
  const box = drawn.getBoundingClientRect();
  return box.width > 0
    ? { x: box.x, y: box.y, width: box.width, height: box.height }
    : { x: parseFloat(drawn.style.left) || 0, y: parseFloat(drawn.style.top) || 0, width: parseFloat(drawn.style.width) || 0, height: parseFloat(drawn.style.height) || 0 };
};

const stateOf = (win: DeskWindow) => (win.minimized ? "minimized" : win.maximized ? "maximized" : win.snapped ? "snapped" : "normal") as DesktopLook["windows"][number]["state"];
const whole = (rect: DeskRect) => ({ x: px(rect.x), y: px(rect.y), width: px(rect.width), height: px(rect.height) });
/** Its session's own (FNV-1a), so it names the same window whichever others open or close. A digest: the key itself stays here. */
const chatWindowId = (session: string) => {
  let hash = 0x811c9dc5;
  for (let i = 0; i < session.length; i++) hash = Math.imul(hash ^ session.charCodeAt(i), 0x01000193);
  return `chat-window-${(hash >>> 0).toString(36)}`;
};

/** The layer of what is in front. A pinned chat stands beside the windows, not over them. */
function topLayer(desk: DeskControls): number {
  const floating = desk.chat.open && desk.layout !== "phone" && desk.chat.control?.look().docked === null;
  return Math.max(...desk.windows.filter((win) => !win.minimized).map((win) => win.zIndex), ...desk.chatWindows.map((win) => win.zIndex), ...(floating ? [desk.chat.zIndex] : []), -Infinity);
}

async function look(desk: DeskControls): Promise<DesktopLook> {
  const chat = desk.chat.control?.look() ?? null;
  const top = topLayer(desk);
  return {
    layout: desk.layout,
    monitors: deskScreens().map((screen, i) => ({ monitor: i + 1, ...(screen.label ? { name: title(screen.label) } : {}), main: screen.main, ...whole(screen) })),
    chat: {
      open: desk.chat.open,
      ...(desk.chat.open && chat?.rect ? {
        place: desk.layout === "phone" ? "full screen" : chat.docked ? `pinned ${chat.docked}` : "floating",
        monitor: monitorOf(chat.rect),
        ...whole(chat.rect),
        front: desk.layout === "phone" || chat.docked !== null || desk.chat.zIndex === top,
      } : {}),
      tabs: (chat?.tabs ?? []).map((tab, i) => ({ tab: i + 1, title: title(tab.title), ...(tab.shown ? { shown: true as const } : {}) })),
    },
    windows: [
      ...await Promise.all(desk.windows.map(async (win) => {
        const rect = win.minimized ? null : rectOf(win);
        const holds = await unsavedIn(windowElement(win.id));
        return {
          id: win.id, app: win.appId, title: title(win.title), state: stateOf(win),
          ...(win.snapped && !win.minimized ? { side: win.snapped === "top" ? "whole monitor" : win.snapped.replace("-", " ") } : {}),
          ...(!win.minimized && win.zIndex === top ? { front: true as const } : {}),
          ...(rect ? { monitor: monitorOf(rect), ...whole(rect) } : {}),
          ...(holds ? { holds: HOLDS[holds] } : {}),
        };
      })),
      ...desk.chatWindows.map((win) => {
        const rect = win.control?.look().rect;
        return { id: chatWindowId(win.session), app: "chat", title: title(win.title), state: "normal" as const, ...(win.zIndex === top ? { front: true as const } : {}), ...(rect ? { monitor: monitorOf(rect), ...whole(rect) } : {}) };
      }),
    ],
    icons: desk.icons.map((icon) => ({ app: icon.appId, name: title(icon.name), column: icon.col + 1, row: icon.row + 1 })),
    bar: desk.pinned,
    menu_open: desk.menu?.open ?? false,
    ...(desk.pages ? { page: { page: desk.pages.at + 1, of: desk.pages.of } } : {}),
  };
}

// ── Finding what was meant ─────────────────────────────────────────────────

const front = (desk: DeskControls) => desk.windows.filter((win) => !win.minimized).sort((a, b) => b.zIndex - a.zIndex);

function matchWindow(desk: DeskControls, target: string, exact = false): DeskWindow | null {
  const by = (test: (win: DeskWindow) => boolean) => desk.windows.filter(test).sort((a, b) => Number(a.minimized) - Number(b.minimized) || b.zIndex - a.zIndex)[0];
  return by((win) => win.id === target)
    ?? by((win) => same(win.appId, target) || same(win.appId, `installed-${target}`))
    ?? by((win) => same(win.title, target))
    ?? (exact ? undefined : by((win) => win.title.toLowerCase().includes(target.trim().toLowerCase())))
    ?? null;
}

/** The window named, or the front one when none was. */
function findWindow(desk: DeskControls, target: string | undefined): DeskWindow {
  if (target === undefined) {
    const [first] = front(desk);
    // The chat somebody asks from is always the one in front: it is named, never guessed.
    if (!first) throw new Refusal("not_found", desk.chatWindows.length ? "No app window is open on the desktop, only a chat window. Name it by its id to mean that one." : "No window is open on the desktop.");
    return first;
  }
  const entry = desk.chatWindows.find((one) => chatWindowId(one.session) === target);
  if (entry) return { id: target, appId: "chat", title: entry.title, zIndex: entry.zIndex, minimized: false };
  const win = matchWindow(desk, target);
  if (win) return win;
  const open = desk.windows.map((one) => one.appId);
  throw new Refusal("not_found", `No open window is "${title(target)}". ${open.length ? `Open now: ${listed(open)}.` : "No window is open."}`);
}

function matchApp(desk: DeskControls, target: string): DeskControls["apps"][number] | null {
  if (CHAT_WORDS.test(target.trim())) return desk.apps.find((app) => app.kind === "chat") ?? null;
  return desk.apps.find((app) => app.id === target)
    ?? desk.apps.find((app) => same(app.id, target) || same(app.id, `installed-${target}`))
    ?? desk.apps.find((app) => same(app.name, target))
    ?? null;
}

function findApp(desk: DeskControls, target: string | undefined) {
  if (target === undefined) throw new Refusal("bad_request", "Say which app, by its id.");
  const app = matchApp(desk, target);
  if (!app) throw new Refusal("not_found", `There is no app "${title(target)}" on this desktop.`);
  return app;
}

function monitorNamed(n: number | undefined): DeskScreen | null {
  if (n === undefined) return null;
  const screens = deskScreens();
  const screen = screens[n - 1];
  if (!screen) throw new Refusal("not_found", `This desktop has ${screens.length === 1 ? "one monitor" : `${screens.length} monitors`}, so there is no monitor ${n}.`);
  return screen;
}

const centre = (rect: DeskRect) => ({ x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 });

function placeSaid(raw: string | undefined): Place | null {
  if (raw === undefined) return null;
  const place = parsePlace(raw);
  if (!place) throw new Refusal("bad_request", `"${title(raw)}" is not a place. Say left, right, top, bottom, middle, a corner such as "top right", or x,y.`);
  return place;
}

function sizeSaid(raw: string | undefined, now: Box, room: Box): Box | null {
  if (raw === undefined) return null;
  const size = parseSize(raw, now, room);
  if (!size) throw new Refusal("bad_request", `"${title(raw)}" is not a size. Say width x height such as 800x600 or 50%x100%, or bigger, smaller, wider, narrower, taller or shorter.`);
  return size;
}

/** Every action's arguments, before the first thing moves: a refusal leaves the desktop as it was. */
function readWords({ place, size, monitor }: DesktopCommand): void {
  placeSaid(place);
  sizeSaid(size, { width: 1, height: 1 }, { width: 1, height: 1 });
  monitorNamed(monitor);
}

/** The monitor meant: the one named, the one a point is on, else the one it stands on. */
const screenMeant = (monitor: DeskScreen | null, place: Place | null, stands: DeskRect) =>
  monitor ?? (place && "x" in place ? screenAt(place.x, place.y) : screenForRect(stands));

/** The corner a box of this size has at that place in a room. A point counts from the monitor named, else from the desktop's own corner, as `look` gives them. */
function cornerAt(place: Place, size: Box, room: DeskRect, monitor: DeskScreen | null): { x: number; y: number } {
  if ("x" in place) return { x: (monitor?.x ?? 0) + place.x, y: (monitor?.y ?? 0) + place.y };
  const { word } = place;
  return {
    x: word.endsWith("left") ? room.x : word.endsWith("right") ? room.x + room.width - size.width : room.x + (room.width - size.width) / 2,
    y: word.startsWith("top") ? room.y : word.startsWith("bottom") ? room.y + room.height - size.height : room.y + (room.height - size.height) / 2,
  };
}

const roomOn = (desk: DeskControls, screen: DeskScreen) => workArea(screen, screen.main ? desk.insets.right : 0, screen.main ? desk.insets.left : 0);
const onMonitor = (rect: DeskRect) => (deskScreens().length > 1 ? `, on monitor ${monitorOf(rect)}` : "");

// ── The chat ───────────────────────────────────────────────────────────────

function control(desk: DeskControls): ChatControl {
  if (!desk.chat.control) throw new Refusal("not_possible", "The chat is not on this desktop yet.");
  return desk.chat.control;
}

function chatNow(desk: DeskControls): string {
  if (desk.layout === "phone") return "The chat is open and fills the phone's screen.";
  const chat = control(desk).look();
  if (!chat.rect) return "The chat is open.";
  return chat.docked
    ? `The chat is pinned to the ${chat.docked}, ${px(chat.rect.width)} px wide.`
    : `The chat floats, ${shown(chat.rect)}${onMonitor(chat.rect)}.`;
}

async function showChat(read: () => DeskControls): Promise<void> {
  if (!await until(() => read().chat.control !== null)) control(read());
  read().chat.show();
  if (!await until(() => read().chat.open && control(read()).look().rect !== null)) throw new Refusal("not_possible", "The chat did not open.");
}

/** For what the chat can only be asked once it is open: refused, a closed chat is closed again. */
async function inChat(read: () => DeskControls, job: () => Promise<string>): Promise<string> {
  const was = read().chat.open;
  await showChat(read);
  try {
    return await job();
  } catch (err) {
    if (!was) await closeChat(read);
    throw err;
  }
}

async function openChat(command: DesktopCommand, read: () => DeskControls): Promise<string> {
  if (read().layout !== "phone" && (command.place || command.size || command.monitor)) return placeChat(command, read);
  await showChat(read);
  return chatNow(read());
}

async function closeChat(read: () => DeskControls): Promise<string> {
  if (!read().chat.open) return "The chat was already closed.";
  read().chat.close();
  if (!await until(() => !read().chat.open)) throw new Refusal("not_possible", "The chat did not close.");
  return "The chat is closed. What was typed in it is kept.";
}

async function placeChat(command: DesktopCommand, read: () => DeskControls): Promise<string> {
  if (read().layout === "tablet") throw new Refusal("phone", "This is a tablet: the chat always stands beside the desktop here, so it can be opened and closed and not moved.");
  const place = placeSaid(command.place);
  const monitor = monitorNamed(command.monitor);
  if (!place && !command.size && !monitor) throw new Refusal("bad_request", "Say where the chat should go, or how big.");
  await showChat(read);
  await standChat(() => control(read()), place, monitor, command.size, read);
  return chatNow(read());
}

/** Shared by the chat and a tab's own window, which only floats (`pins` false). */
async function standChat(chat: () => ChatControl | null, place: Place | null, monitor: DeskScreen | null, size: string | undefined, read: () => DeskControls, pins = true): Promise<void> {
  const hands = chat();
  const now = hands?.look();
  const rect = now?.rect;
  if (!hands || !rect) throw new Refusal("not_possible", "The chat is not on screen.");
  const screen = screenMeant(monitor, place, rect);
  const room = roomOn(read(), screen);
  // A pinned chat's own strip is not taken from it.
  const free = pins ? workArea(screen) : room;
  const asked = sizeSaid(size, rect, free);
  const side = place && "word" in place && (place.word === "left" || place.word === "right") ? place.word : !place && !monitor ? now.docked : null;
  const there = (docked: "left" | "right" | null, at: Partial<DeskRect>) => {
    const stands = chat()?.look();
    return !!stands?.rect && stands.docked === docked && (Object.keys(at) as (keyof DeskRect)[]).every((edge) => near(stands.rect![edge], at[edge]!));
  };
  if (side && pins && screen.main) {
    const width = hands.dock(side, asked?.width);
    if (!await until(() => there(side, { width }))) throw new Refusal("not_possible", "The chat did not dock.");
    return;
  }
  const half = side ? getSnapRect(side, 0, centre(screen)) : null;
  const wanted = asked ?? (half ? { width: half.width, height: half.height } : undefined);
  const spot = place ?? (monitor ? { word: "middle" as const } : null);
  // Out of its strip, a chat that was pinned stands in the middle, not half under the edge.
  const goes = spot ?? (now.docked ? { word: "middle" as const } : null);
  const spotted = hands.float(goes ? (final) => cornerAt(goes, final, free, monitor) : null, wanted, free);
  if (!await until(() => there(null, spotted))) throw new Refusal("not_possible", "The chat did not move.");
}

async function newChatTab(read: () => DeskControls): Promise<string> {
  const end = Date.now() + CHAT_READY_MS;
  while (!await control(read()).newTab()) {
    if (Date.now() >= end) throw new Refusal("not_possible", "The chat is not connected, so it has no new tab to give.");
    await pause(250);
  }
  return "A new chat tab is open and on screen. The answer to this request stays in the tab it was asked in.";
}

async function showChatTab(command: DesktopCommand, read: () => DeskControls): Promise<string> {
  if (command.target === undefined) throw new Refusal("bad_request", "Say which chat tab, by its number or title.");
  const wanted = command.target.replace(/^(chat )?tab /i, "");
  const n = /^\d{1,3}$/.test(wanted) ? Number(wanted) - 1 : -1;
  const end = Date.now() + CHAT_READY_MS;
  // Looked up at each try: the list may change while the chat connects.
  for (;;) {
    const { tabs } = control(read()).look();
    const at = tabs[n] ? n : [
      tabs.findIndex((tab) => same(tab.title, wanted)),
      tabs.findIndex((tab) => tab.title.toLowerCase().includes(wanted.trim().toLowerCase())),
    ].find((index) => index >= 0) ?? -1;
    if (at < 0) throw new Refusal("not_found", `The chat has no tab "${title(command.target)}". It has ${tabs.length === 1 ? "one tab" : `${tabs.length} tabs`}.`);
    if (await control(read()).showTab(at)) return `The chat shows tab ${at + 1} of ${tabs.length}.`;
    if (Date.now() >= end) throw new Refusal("not_possible", "The chat is not connected, so it could not change tabs.");
    await pause(250);
  }
}

// ── Windows ────────────────────────────────────────────────────────────────

const chatWindowOf = (desk: DeskControls, win: DeskWindow) => (win.appId === "chat" ? desk.chatWindows.find((one) => chatWindowId(one.session) === win.id) ?? null : null);
const again = (read: () => DeskControls, id: string) => read().windows.find((win) => win.id === id);

function windowNow(win: DeskWindow): string {
  const rect = rectOf(win);
  const where = rect ? onMonitor(rect) : "";
  if (win.minimized) return `${win.title} is minimized.`;
  if (win.maximized) return `${win.title} is maximized${where}.`;
  if (win.snapped) return `${win.title} fills ${win.snapped === "top" ? "the monitor" : `the ${win.snapped.replace("-", " ")}`}${rect ? `, ${shown(rect)}` : ""}${where}.`;
  return `${win.title} stands ${rect ? shown(rect) : "on the desktop"}${where}.`;
}

const stillRuns = (win: DeskWindow) => new Refusal("unsaved", `Something may still be running in ${win.title}, and it would end with the window, so it was not closed. The user closes it themselves.`);

/**
 * Refuses when putting the window away would lose something of the owner's. A
 * Terminal may be minimized: its shell is a session on the box that goes on,
 * and only closing the window ends it.
 */
async function mayPutAway(win: DeskWindow, closing: boolean): Promise<void> {
  // Off the page, a Terminal cannot be asked, and its sessions go on.
  if (win.minimized && closing && win.terminal?.tabs.length) {
    throw new Refusal("not_possible", `${win.title} is minimized, and what runs in it cannot be seen until it is back on the desktop, so it was not closed. Bring it back first with window_restore, then ask again.`);
  }
  // A phone keeps a Files window on the page, minimized too. One that is not there holds nothing.
  const holds = await unsavedIn(windowElement(win.id));
  if (holds === "text") {
    throw new Refusal("unsaved", `${win.title} holds text that may not be saved, so it was not ${closing ? "closed" : "minimized"}. The user saves it, or puts the window away themselves.`);
  }
  if (holds === "unseen") {
    throw new Refusal("unsaved", `The user has been in ${win.title}, and whether something in there is unsaved cannot be seen from the desktop, so it was not ${closing ? "closed" : "minimized"}. The user puts the window away themselves.`);
  }
  if (holds === "program" && closing) throw stillRuns(win);
  if (holds === "prompt" && closing) {
    throw new Refusal("unsaved", `${win.title} may hold words typed at its prompt and not sent, and they would be lost with the window, so it was not closed. The user sends or clears them, or closes it themselves.`);
  }
}

/** A phone draws one app, and another in its place takes it off the page with its words. Files stays there, hidden. */
async function mayLeaveScreen(read: () => DeskControls, comes: (shown: DeskWindow) => boolean): Promise<void> {
  const [shown] = read().layout === "phone" ? front(read()) : [];
  if (!shown || shown.appId === "files" || comes(shown)) return;
  const holds = await unsavedIn(windowElement(shown.id));
  if (holds === "text" || holds === "unseen") {
    throw new Refusal("unsaved", `A phone shows one app at a time, and ${shown.title} may hold text that is not saved, so it stays on the screen and nothing else was brought up. The user saves it, or changes apps themselves.`);
  }
}

async function frontWindow(win: DeskWindow, read: () => DeskControls): Promise<string> {
  const chat = chatWindowOf(read(), win);
  if (chat) {
    read().showChatWindow(chat.session);
    if (!await until(() => { const now = read(); const its = now.chatWindows.find((one) => one.session === chat.session); return !!its && its.zIndex === topLayer(now); })) {
      throw new Refusal("not_possible", "That chat window did not come to the front.");
    }
    return "That chat window is in front.";
  }
  await mayLeaveScreen(read, (shown) => shown.id === win.id);
  read().showWindow(win.id);
  if (!await until(() => { const now = again(read, win.id); return !!now && !now.minimized && now.zIndex === Math.max(...read().windows.map((one) => one.zIndex)); })) {
    throw new Refusal("not_possible", `${win.title} did not come to the front.`);
  }
  return `${win.title} is in front.`;
}

async function ask(win: DeskWindow, to: WindowAsk["to"], at: WindowAsk["at"], read: () => DeskControls, sized = false): Promise<string> {
  read().showWindow(win.id);
  const n = read().askWindow(win.id, to, at, sized);
  if (!await until(() => { const now = again(read, win.id); return !!now && !now.minimized && now.askDone === n; })) throw new Refusal("not_possible", `${win.title} did not move.`);
  return windowNow(again(read, win.id) ?? win);
}

async function placeChatWindow(chat: DeskControls["chatWindows"][number], place: Place | null, monitor: DeskScreen | null, size: string | undefined, read: () => DeskControls): Promise<string> {
  if (!chat.control) throw new Refusal("not_possible", "That chat window did not move.");
  read().showChatWindow(chat.session);
  const its = () => read().chatWindows.find((one) => one.session === chat.session)?.control ?? null;
  await standChat(its, place, monitor, size, read, false);
  const rect = its()?.look().rect;
  return rect ? `That chat window stands ${shown(rect)}${onMonitor(rect)}.` : "That chat window moved.";
}

async function placeWindow(win: DeskWindow, command: DesktopCommand, read: () => DeskControls): Promise<string> {
  const desk = read();
  const place = placeSaid(command.place);
  const monitor = monitorNamed(command.monitor);
  if (!place && !command.size && !monitor) throw new Refusal("bad_request", "Say where the window should go, or how big.");
  const chat = chatWindowOf(desk, win);
  if (chat) return placeChatWindow(chat, place, monitor, command.size, read);
  const stands = rectOf(win) ?? { x: 0, y: 0, width: 800, height: 600 };
  const screen = screenMeant(monitor, place, stands);
  const at = centre(screen);
  if (!command.size) {
    // Only another monitor: the same way it stands now.
    if (!place) {
      if (win.maximized) return ask(win, "maximized", at, read);
      if (win.snapped) return ask(win, win.snapped, at, read);
    } else if ("word" in place && place.word !== "middle" && place.word !== "top" && place.word !== "bottom") {
      return ask(win, place.word, at, read);
    }
  }
  const room = roomOn(desk, screen);
  const free = (win.maximized || win.snapped) && win.restore && !command.size ? win.restore : stands;
  const asked = sizeSaid(command.size, stands, room) ?? free;
  const size = {
    width: Math.max(MIN_WINDOW_WIDTH, Math.min(asked.width, room.width)),
    height: Math.max(MIN_WINDOW_HEIGHT, Math.min(asked.height, room.height)),
  };
  const spot = place ?? (monitor ? { word: "middle" as const } : null);
  const corner = spot ? cornerAt(spot, size, room, monitor) : { x: stands.x, y: stands.y };
  // All of it on the monitor, not only its title bar.
  const x = Math.max(room.x, Math.min(corner.x, room.x + room.width - size.width));
  const y = Math.max(room.y, Math.min(corner.y, room.y + room.height - size.height));
  return ask(win, { x, y, ...size }, undefined, read, !!command.size);
}

async function minimize(win: DeskWindow, read: () => DeskControls): Promise<string> {
  if (chatWindowOf(read(), win)) throw new Refusal("not_possible", "A chat tab's own window cannot be minimized. It can be moved or closed.");
  if (win.minimized) return `${win.title} was already minimized.`;
  // A minimized window's app leaves the page, and unsaved words with it.
  await mayPutAway(win, false);
  read().minimizeWindow(win.id);
  if (!await until(() => again(read, win.id)?.minimized === true)) throw new Refusal("not_possible", `${win.title} was not minimized.`);
  return `${win.title} is minimized.`;
}

async function minimizeAll(read: () => DeskControls): Promise<string> {
  const open = front(read());
  if (open.length === 0) return "No window was open on the desktop.";
  const kept: string[] = [];
  for (const win of open) {
    const holds = await unsavedIn(windowElement(win.id));
    if (holds === "text" || holds === "unseen") kept.push(win.title);
    else read().minimizeWindow(win.id);
  }
  if (!await until(() => front(read()).length <= kept.length)) throw new Refusal("not_possible", `Not every window was minimized: ${listed(front(read()).map((win) => win.title))} still on the desktop.`);
  const done = open.length - kept.length;
  const stays = kept.length ? ` ${listed(kept)} ${kept.length === 1 ? "stays: it" : "stay: they"} may hold text that is not saved.` : "";
  return `${done === 0 ? "No window was" : done === 1 ? "One window is" : `${done} windows are`} minimized.${stays}`;
}

function maximize(win: DeskWindow, command: DesktopCommand, read: () => DeskControls): Promise<string> {
  if (chatWindowOf(read(), win)) throw new Refusal("not_possible", "A chat window cannot be maximized. Give it a size with window_place.");
  const monitor = monitorNamed(command.monitor);
  return ask(win, "maximized", monitor ? centre(monitor) : undefined, read);
}

async function restore(win: DeskWindow, read: () => DeskControls): Promise<string> {
  if (chatWindowOf(read(), win)) return frontWindow(win, read);
  if (win.minimized) {
    await frontWindow(win, read);
    return windowNow(again(read, win.id) ?? win);
  }
  if (!win.maximized && !win.snapped) return `${win.title} was already at its own size.`;
  return ask(win, "restored", undefined, read);
}

async function close(win: DeskWindow, read: () => DeskControls): Promise<string> {
  const chat = chatWindowOf(read(), win);
  if (chat) {
    if (await unsavedIn(chat.control?.element() ?? null) === "text") throw new Refusal("unsaved", "That chat window holds words that were not sent, so it was not closed.");
    read().closeChatWindow(chat.session);
    if (!await until(() => !read().chatWindows.some((one) => one.session === chat.session))) throw new Refusal("not_possible", "That chat window did not close.");
    return "That chat window is closed. Its tab is still in the chat.";
  }
  forgetIdleSessions();
  await mayPutAway(win, true);
  // A Terminal's shells end before its window goes, by the box's own check: another device may be typing in them.
  const sessions = () => (again(read, win.id)?.terminal?.tabs ?? []).map((tab) => tab.session);
  const asked = sessions();
  if (asked.length > 0) {
    const ended = await endIdleTerminalSessions(asked);
    if (ended === null) throw new Refusal("not_possible", `The box did not say whether the shells in ${win.title} were ended, so its window was left open. Whether they still run is not known.`);
    if (!ended) throw stillRuns(win);
    if (sessions().some((session) => !asked.includes(session))) {
      throw new Refusal("not_possible", `A new tab was opened in ${win.title} meanwhile, so its window was left open. The shells it had were idle and have ended.`);
    }
  }
  read().closeWindow(win.id);
  if (!await until(() => !again(read, win.id))) throw new Refusal("not_possible", `${win.title} did not close.`);
  return `${win.title} is closed.`;
}

/** Opens an app and answers with its window, or null for one that opens outside the desktop. */
async function launch(app: DeskControls["apps"][number], read: () => DeskControls, inside?: Record<string, string>, isAnother = false): Promise<DeskWindow | null> {
  // An app that is open comes up in the first of its windows, which may not be the one on screen.
  if (app.kind !== "outside") await mayLeaveScreen(read, (shown) => !inside && read().windows.find((win) => win.appId === app.id)?.id === shown.id);
  const before = Math.max(0, ...read().windows.map((win) => win.zIndex));
  read().openApp(app.id, inside, isAnother);
  if (app.kind === "outside") return null;
  // Every open takes the next layer, an app that was open already too. Looked
  // for by that and not by the app: System Update opens as a page of Settings.
  const newest = () => read().windows.find((win) => win.zIndex > before && !win.minimized);
  if (!await until(() => { const win = newest(); return !!win && windowElement(win.id) !== null; })) throw new Refusal("not_possible", `${app.name} did not open.`);
  return newest() ?? null;
}

async function open(command: DesktopCommand, read: () => DeskControls): Promise<string> {
  const tab = matchApp(read(), command.target ?? "")?.id === RADIANT ? command.inside?.tab : undefined;
  if (tab === undefined) return openApp(command, read);
  if (command.state === "minimized") throw new Refusal("bad_request", "A minimized window shows no tab. Leave out the state or the tab.");
  const radiant = await import("@/lib/radiant-hands");
  // Read before the window opens: a tab there is none of opens nothing.
  const wanted = radiant.tabNamed(tab);
  let said = "";
  // Opened from there: the time it takes to come up counts.
  const shows = await radiant.actInRadiant({ action: "open_tab", target: wanted }, async () => {
    said = await openApp({ ...command, inside: undefined }, read);
    return matchWindow(read(), RADIANT)?.id ?? "";
  });
  return `${said} ${shows}`;
}

async function openApp(command: DesktopCommand, read: () => DeskControls): Promise<string> {
  const target = command.target;
  if (target === undefined) throw new Refusal("bad_request", "Say which app to open, by its id.");
  // An app made a moment ago is on its way to this page.
  await until(() => matchApp(read(), target) !== null, NEW_APP_MS);
  const app = findApp(read(), target);
  if (app.kind === "chat") {
    if (command.state === "minimized") return closeChat(read);
    return openChat({ ...command, action: "chat_open" }, read);
  }
  const monitor = monitorNamed(command.monitor);
  let win = await launch(app, read, command.inside);
  if (!win) return `${app.name} was asked to open outside the desktop, in a browser tab or window of its own. Whether it did cannot be seen from here.`;
  if (read().layout === "phone") {
    return `${win.title} is open and fills the phone's screen.${command.place || command.state || command.monitor ? " A phone shows one app at a time, so it was given no place." : ""}`;
  }
  if (command.state === "minimized") return minimize(win, read);
  if (command.state === "maximized") return `${win.title} is open. ${await ask(win, "maximized", monitor ? centre(monitor) : undefined, read)}`;
  if (command.state === "normal" && (win.maximized || win.snapped)) {
    const said = await ask(win, "restored", undefined, read);
    if (!command.place && !monitor) return `${win.title} is open. ${said}`;
    win = again(read, win.id) ?? win;
  }
  if (command.place || monitor) return `${win.title} is open. ${await placeWindow(win, command, read)}`;
  return `${win.title} is open and in front.`;
}

// ── Prime Radiant ──────────────────────────────────────────────────────────

/** Its window in front, opened when there is none: what is asked of it is asked to be seen. */
async function showRadiant(read: () => DeskControls): Promise<string> {
  const desk = read();
  const win = matchWindow(desk, RADIANT);
  if (!win) return (await launch(findApp(desk, RADIANT), read))?.id ?? "";
  // A chat over it on a computer is where the asker writes; on a phone it hides the whole window.
  if (front(desk)[0]?.id !== win.id || (desk.layout === "phone" && desk.chat.open)) await frontWindow(win, read);
  return win.id;
}

/** What goes on inside it is that window's own (radiant-hands.ts), fetched when it is first asked for. */
async function inRadiant(command: DesktopCommand, read: () => DeskControls): Promise<string> {
  const { actInRadiant } = await import("@/lib/radiant-hands");
  return actInRadiant(command, () => showRadiant(read));
}

/** Looks, and opens nothing. */
async function radiantLook(desk: DeskControls): Promise<RadiantLook> {
  const win = matchWindow(desk, RADIANT);
  if (!win) return { window: "not open" };
  if (win.minimized) return { window: "minimized" };
  const { lookInRadiant } = await import("@/lib/radiant-hands");
  const first = front(desk)[0]?.id === win.id;
  const seen = desk.layout !== "phone" ? (first ? "in front" : "behind other windows") : first && !desk.chat.open ? "in front" : "not on the screen";
  return { window: seen, ...lookInRadiant(win.id) };
}

async function another(command: DesktopCommand, read: () => DeskControls): Promise<string> {
  const app = findApp(read(), command.target);
  if (app.kind !== "window") throw new Refusal("not_possible", `${app.name} has no windows of its own to open another of.`);
  const win = await launch(app, read, undefined, true);
  if (win && (command.place || command.monitor || command.size)) return `Another ${app.name} window is open. ${await placeWindow(win, command, read)}`;
  return `Another ${app.name} window is open and in front.`;
}

/** Several at once: the ones named (opened when they are not), or the ones on screen. */
async function arrange(command: DesktopCommand, read: () => DeskControls): Promise<string> {
  const pair = command.action === "side_by_side";
  const names = (command.target ?? "").split(",").map((name) => name.trim()).filter(Boolean);
  const monitor = monitorNamed(command.monitor);
  const withChat = names.some((name) => CHAT_WORDS.test(name));
  // Everything named is looked up, and everything that can be refused is, before
  // the first of them opens.
  const planned = new Map<string, DeskWindow | DeskControls["apps"][number]>();
  for (const name of names.filter((one) => !CHAT_WORDS.test(one))) {
    const chat = read().chatWindows.find((one) => chatWindowId(one.session) === name);
    if (chat) {
      if (!chat.control) throw new Refusal("not_possible", "That chat window is not on the desktop yet, so nothing was arranged.");
      planned.set(`window ${name}`, findWindow(read(), name));
      continue;
    }
    // "files" is the Files app, also when only a window called My Files is open.
    const exact = matchWindow(read(), name, true);
    const app = exact ? null : matchApp(read(), name);
    const known = exact ?? (app ? null : matchWindow(read(), name));
    if (known) planned.set(`window ${known.id}`, known);
    else if (!app) throw new Refusal("not_found", `There is no window or app "${title(name)}" on this desktop, so nothing was arranged.`);
    else if (app.kind !== "window") throw new Refusal("not_possible", `${app.name} opens outside the desktop, so it cannot stand beside a window. Nothing was arranged.`);
    else planned.set(`app ${app.id}`, app);
  }
  if (names.length === 0) for (const win of pair ? front(read()).slice(0, 2) : front(read())) planned.set(`window ${win.id}`, win);
  const count = planned.size;
  if (count + (withChat ? 1 : 0) < (pair ? 2 : 1)) {
    throw new Refusal("not_found", pair ? "Two windows are needed to stand side by side, and there are not two. Name the apps." : "No window is open to arrange.");
  }
  const main = deskScreens().find((screen) => screen.main) ?? deskScreens()[0];
  const first = [...planned.values()].find((one): one is DeskWindow => "zIndex" in one);
  const chatOf = (win: DeskWindow) => chatWindowOf(read(), win);
  const screen = monitor ?? (withChat ? main : screenForRect((first && (chatOf(first)?.control?.look().rect ?? rectOf(first))) ?? main));
  const at = centre(screen);
  const columns = Math.max(1, pair ? count : Math.ceil(Math.sqrt(count)));
  const rows = Math.max(1, Math.ceil(count / columns));
  // Three or four "side by side" are columns, not a snap's quarters.
  const zones: Record<number, WindowAsk["to"][] | undefined> = {
    1: ["maximized"],
    2: ["left", "right"],
    3: pair ? undefined : ["left", "top-right", "bottom-right"],
    4: pair ? undefined : ["top-left", "top-right", "bottom-left", "bottom-right"],
  };
  const cell = (i: number, room = roomOn(read(), screen)): DeskRect => {
    return {
      x: room.x + (i % columns) * (room.width / columns),
      y: room.y + Math.floor(i / columns) * (room.height / rows),
      width: room.width / columns,
      height: room.height / rows,
    };
  };
  // The room there will be: the chat takes its strip only once nothing can be refused any more.
  if (withChat) await until(() => read().chat.control !== null);
  const chatWidth = withChat ? Math.ceil(control(read()).dockWidth()) : 0;
  const chatSide = CHAT_WORDS.test(names[0] ?? "") ? "left" : "right";
  // On another monitor the chat floats and takes no strip off a snapped window's
  // room, so what it leaves there is reckoned here and handed out as rects.
  const all = workArea(screen);
  const strip = chatWidth + CHAT_GUTTER;
  const rest = withChat && !screen.main ? { ...all, x: all.x + (chatSide === "left" ? strip : 0), width: all.width - strip } : undefined;
  // A chat tab's own window only floats, so with one of them every place is a rect.
  const chats = [...planned.values()].some((one) => "zIndex" in one && chatOf(one));
  const snaps = rest || chats ? undefined : zones[count];
  const { width, height } = cell(0, rest ?? (withChat ? workArea(screen, chatWidth + edgeGap()) : undefined));
  const least = chats ? CHAT_CELL : { width: MIN_WINDOW_WIDTH, height: MIN_WINDOW_HEIGHT };
  if (!snaps && (width < least.width || height < least.height)) {
    throw new Refusal("not_possible", `${count === 1 ? "One window does" : `${count} windows do`} not fit ${withChat ? "beside the chat" : "on this monitor"}, so nothing was arranged.`);
  }
  let chatSaid = "";
  if (withChat) {
    if (read().layout === "tablet") {
      await showChat(read);
      chatSaid = "The chat stands beside them.";
    } else {
      // Beside them: from another monitor it comes to theirs, where its room was kept.
      chatSaid = await placeChat({ action: "chat_place", place: chatSide, monitor: monitorOf(screen), ...(rest ? { size: `${chatWidth}x100%` } : {}) }, read);
    }
  }
  const wins: DeskWindow[] = [];
  for (const one of planned.values()) {
    const win = "zIndex" in one ? one : await launch(one, read);
    if (win) wins.push(win);
  }
  const said: string[] = [];
  // From the last to the first, so the first named ends in front.
  for (const [i, win] of [...wins.entries()].reverse()) {
    const chat = chatOf(win);
    const its = cell(i, rest);
    said.unshift(chat
      ? await placeChatWindow(chat, { x: its.x + CHAT_GUTTER, y: its.y + CHAT_GUTTER }, null, `${Math.floor(its.width - 2 * CHAT_GUTTER)}x${Math.floor(its.height - 2 * CHAT_GUTTER)}`, read)
      : await ask(win, snaps?.[i] ?? its, at, read));
  }
  return [...said, chatSaid].filter(Boolean).join(" ");
}

// ── Icons, the bar and the menu ────────────────────────────────────────────

const iconNow = (icon: DeskControls["icons"][number]) => `column ${icon.col + 1}, row ${icon.row + 1}`;

function findIcon(desk: DeskControls, target: string | undefined) {
  const app = findApp(desk, target);
  const icon = desk.icons.find((one) => one.appId === app.id);
  if (!icon) throw new Refusal("not_found", `${app.name} has no icon on the desktop. icon_add puts one there.`);
  return icon;
}

/** Words read against the icons as they stand: they keep to the left and leave no gaps. */
function slotFor(place: Place, icon: { row: number; col: number }, icons: DeskControls["icons"]): { row: number; col: number } {
  if ("x" in place) return { col: Math.max(1, place.x) - 1, row: Math.max(1, place.y) - 1 };
  const { word } = place;
  const lastCol = Math.max(...icons.map((one) => one.col));
  const lastRow = Math.max(...icons.map((one) => one.row));
  if (word === "middle") return { col: Math.round(lastCol / 2), row: Math.round(lastRow / 2) };
  const col = word.endsWith("left") ? 0 : word.endsWith("right") ? lastCol : icon.col;
  const inColumn = Math.max(...icons.filter((one) => one.col === col).map((one) => one.row));
  return { col, row: word.startsWith("top") ? 0 : word.startsWith("bottom") ? inColumn : Math.min(icon.row, inColumn) };
}

async function moveIcon(command: DesktopCommand, read: () => DeskControls): Promise<string> {
  const icon = findIcon(read(), command.target);
  const place = placeSaid(command.place);
  if (!place) throw new Refusal("bad_request", "Say where the icon should go: a word such as \"top left\", or column,row.");
  const slot = slotFor(place, icon, read().icons);
  if (slot.col === icon.col && slot.row === icon.row) return `${icon.name} was already there, in ${iconNow(icon)}.`;
  if (!read().moveIcon(icon.id, slot)) {
    return `${icon.name} stays in ${iconNow(icon)}: icons stand one after another without gaps, and that is the nearest place to the one asked for.`;
  }
  const now = () => read().icons.find((one) => one.id === icon.id);
  if (!await until(() => { const at = now(); return !!at && (at.row !== icon.row || at.col !== icon.col); })) throw new Refusal("not_possible", `${icon.name} did not move.`);
  return `${icon.name} is now in ${iconNow(now() ?? icon)}. The other icons closed up around it: they leave no gaps.`;
}

async function addIcon(command: DesktopCommand, read: () => DeskControls): Promise<string> {
  const app = findApp(read(), command.target);
  const has = () => read().icons.find((icon) => icon.appId === app.id);
  const was = has();
  if (!was) {
    read().addIcon(app.id);
    if (!await until(() => !!has())) throw new Refusal("not_possible", `${app.name} got no icon on the desktop.`);
  }
  if (command.place) return moveIcon(command, read);
  const icon = has();
  return `${app.name} ${was ? "already had" : "now has"} an icon on the desktop${icon ? `, in ${iconNow(icon)}` : ""}.`;
}

async function removeIcon(command: DesktopCommand, read: () => DeskControls): Promise<string> {
  const icon = findIcon(read(), command.target);
  read().removeIcon(icon.id);
  if (!await until(() => !read().icons.some((one) => one.id === icon.id))) throw new Refusal("not_possible", `${icon.name} is still on the desktop.`);
  return `${icon.name} is off the desktop. The app stays installed, in the app menu.`;
}

async function arrangeIcons(read: () => DeskControls): Promise<string> {
  read().arrangeIcons();
  if (!await until(() => read().iconsArranged())) throw new Refusal("not_possible", "The icons were not put back in their original order.");
  return "The icons stand in their original order.";
}

async function pin(command: DesktopCommand, read: () => DeskControls): Promise<string> {
  const app = findApp(read(), command.target);
  const wanted = command.action === "bar_pin";
  const is = () => read().pinned.includes(app.id);
  if (is() === wanted) return `${app.name} was already ${wanted ? "pinned to" : "off"} the bar.`;
  if (wanted) read().pin(app.id);
  else read().unpin(app.id);
  if (!await until(() => is() === wanted)) throw new Refusal("not_possible", `${app.name} was not ${wanted ? "pinned" : "unpinned"}.`);
  const open = !wanted && read().windows.some((win) => win.appId === app.id);
  return wanted ? `${app.name} is pinned to the bar.` : `${app.name} is unpinned from the bar.${open ? " It shows there until its window is closed." : ""}`;
}

async function menu(wanted: boolean, read: () => DeskControls): Promise<string> {
  const now = read().menu;
  if (!now) throw new Refusal("not_possible", "This desktop has no app menu.");
  if (now.open === wanted) return `The app menu was already ${wanted ? "open" : "closed"}.`;
  now.set(wanted);
  if (!await until(() => read().menu?.open === wanted)) throw new Refusal("not_possible", `The app menu did not ${wanted ? "open" : "close"}.`);
  return `The app menu is ${wanted ? "open" : "closed"}.`;
}

async function page(command: DesktopCommand, read: () => DeskControls): Promise<string> {
  const { pages } = read();
  if (!pages) throw new Refusal("not_possible", "Only a phone's home screen has pages. All icons are on screen here.");
  const n = /^\d{1,2}$/.test(command.target ?? "") ? Number(command.target) : command.target === "next" ? pages.at + 2 : command.target === "previous" ? pages.at : 0;
  if (n < 1 || n > pages.of) throw new Refusal("not_found", `The home screen has ${pages.of === 1 ? "one page" : `${pages.of} pages`}, and shows page ${pages.at + 1}.`);
  // Going home minimizes what is open, and an app's words leave the page with it.
  for (const win of front(read())) await mayPutAway(win, false);
  pages.show(n - 1);
  if (!await until(() => read().pages?.at === n - 1)) throw new Refusal("not_possible", "The home page did not change.");
  return `The home screen shows page ${n} of ${pages.of}.`;
}
