/**
 * Chat-first on a phone.
 *
 * The box is used from a phone far more often than from a big screen, and on a
 * phone the thing people open it for is the assistant — frequently by voice,
 * hands busy. The desktop grid underneath is still one tap away (the chat's
 * "Desktop" button, the Android back gesture), but the page LANDS in the chat.
 *
 * Two independent signals, either of which is enough:
 *
 *  - a phone-sized viewport — the same `< 768px` the desktop already uses to
 *    switch every surface to its phone layout (`isMobile` in page.tsx,
 *    ChromeShelf), so the two can never disagree about what a phone is;
 *  - a launch from the installed home-screen app (`display-mode: standalone`
 *    and its siblings) on a TOUCH device, which covers a tablet whose viewport
 *    is wider than the phone breakpoint. A desktop browser's installed app has a
 *    fine pointer and keeps the desktop exactly as it was.
 *
 * A tablet in the browser lands in the chat as well (TASK-3705): its layout
 * (`chooseDeviceLayout`) is the desktop with the chat docked beside it, so the
 * page opens with both on screen.
 *
 * Not every time, though (TASK-3386): a phone held upright whose owner CLOSED
 * the chat lands on the home screen's icons next time, until the chat is open
 * again when the page goes. The choice is this browser's, in localStorage
 * (`rememberPhoneChatClosed`); with nothing remembered — the first load — the
 * page still lands in the chat. Landscape, a tablet and the desktop are as
 * before.
 *
 * Pure and window-free at its core so the routing decision is testable without
 * a DOM; `readChatFirstEnvironment` is the one place that touches `window`.
 */

/** Below this viewport width the desktop draws its phone layout. */
export const PHONE_MAX_WIDTH = 768;

/** Up to this viewport width (inclusive) a touch screen gets the tablet layout (TASK-3705). */
export const TABLET_MAX_WIDTH = 1200;

/**
 * The three layouts the desktop draws (TASK-3705): the phone's full-screen
 * chat and apps, the TABLET's desktop with the chat docked beside it at
 * finger-sized targets, and the desktop as it always was.
 */
export type DeviceLayout = "phone" | "tablet" | "desktop";

export interface ChatFirstEnvironment {
  /** `window.innerWidth`. */
  width: number;
  /** `window.innerHeight` (unknown: 0, which is never upright). */
  height?: number;
  /** The chat was closed when this browser last left it on a phone (`readPhoneChatClosed`). */
  chatClosed?: boolean;
  /** Launched as an installed app (standalone, fullscreen or minimal-ui). */
  standalone: boolean;
  /** The primary pointer is coarse — a finger rather than a mouse. */
  coarsePointer: boolean;
}

export function isPhoneViewport(width: number): boolean {
  return Number.isFinite(width) && width > 0 && width < PHONE_MAX_WIDTH;
}

/**
 * Which layout a viewport gets, from its width and its pointer (TASK-3705).
 *
 *  - under 768px it is the phone, whatever the pointer — the breakpoint every
 *    phone surface already uses (`isPhoneViewport`);
 *  - 768-1200px (both ends included) with a COARSE pointer — a finger — it is
 *    the tablet, portrait or landscape;
 *  - everything else is the desktop: a 900px window with a mouse keeps it, and
 *    so does a touch screen wider than a tablet. A missing or nonsense width is
 *    no device at all, so it is the desktop too.
 *
 * The tablet's finger-sized targets in globals.css are this same rule as a
 * media query (`(min-width: 768px) and (max-width: 1200px) and (pointer: coarse)`).
 */
export function chooseDeviceLayout(env: Pick<ChatFirstEnvironment, "width" | "coarsePointer">): DeviceLayout {
  if (isPhoneViewport(env.width)) return "phone";
  if (env.coarsePointer && Number.isFinite(env.width) && env.width >= PHONE_MAX_WIDTH && env.width <= TABLET_MAX_WIDTH) return "tablet";
  return "desktop";
}

/**
 * How wide the tablet's docked chat is drawn: half the screen, the other half
 * the desktop beside it — a split view either way up (410px of 820 upright,
 * 590px of 1180 on its side) — never under the docked chat's 340px floor
 * (`MIN_DOCKED_CHAT_WIDTH`), since a tablet is at least 768px wide.
 */
export function tabletChatPanelWidth(width: number): number {
  return Math.round(width / 2);
}

/**
 * The desktop dock width to keep after the open chat reports `panelWidth`
 * (TASK-3705). Only the DESKTOP layout's open chat speaks for the owner's
 * dock — a 0 there is the Undock button, and it is saved. The tablet's panel
 * is the layout's, and the phone draws no dock at all, so a 0 reported while
 * either is on screen (a desktop dock closed, then reopened on a tablet and
 * narrowed to a phone) keeps the saved width for the desktop to restore.
 */
export function keptDesktopDockWidth(saved: number, change: { chatOpen: boolean; layout: DeviceLayout; panelWidth: number }): number {
  return change.chatOpen && change.layout === "desktop" ? change.panelWidth || 0 : saved;
}

/** A phone-sized viewport held upright: at least as tall as it is wide (CSS's `orientation: portrait`). */
export function isPhonePortraitViewport(width: number, height: number): boolean {
  return isPhoneViewport(width) && Number.isFinite(height) && height >= width;
}

export function shouldOpenChatFirst(env: ChatFirstEnvironment): boolean {
  // Closed last time on an upright phone: the home screen, not the chat.
  if (env.chatClosed === true && isPhonePortraitViewport(env.width, env.height ?? 0)) return false;
  if (isPhoneViewport(env.width)) return true;
  // A tablet lands in its chat too — docked beside the desktop (TASK-3705).
  if (chooseDeviceLayout(env) === "tablet") return true;
  return env.standalone && env.coarsePointer;
}

/**
 * Whether opening the chat may put the caret in its message box by itself.
 *
 * Not on a phone-sized viewport and not with a finger for a pointer: there a
 * focused input IS a soft keyboard — Android Chrome raises it, iOS Safari
 * scrolls the page to the field — so the conversation the owner opened the
 * chat to read jumped up under a keyboard nobody asked for. There the keyboard
 * waits for a tap on the input. A big screen with a mouse keeps the caret
 * waiting where the owner types.
 */
export function shouldAutoFocusChatInput(env: Pick<ChatFirstEnvironment, "width" | "coarsePointer">): boolean {
  return !isPhoneViewport(env.width) && !env.coarsePointer;
}

/** The display modes a home-screen launch can report, per the manifest's `display` / `display_override`. */
const INSTALLED_DISPLAY_MODES = ["standalone", "fullscreen", "minimal-ui"] as const;

type MatchMediaWindow = Pick<Window, "innerWidth"> & {
  innerHeight?: number;
  matchMedia?: (query: string) => { matches: boolean };
  navigator?: Navigator & { standalone?: boolean };
  localStorage?: Pick<Storage, "getItem">;
};

/** This browser's memory of the phone chat: "1" while it was left closed, nothing otherwise. */
export const PHONE_CHAT_CLOSED_KEY = "clawbox:phone-chat-closed:v1";

type ClosedStorage = Pick<Storage, "getItem" | "setItem" | "removeItem">;

function browserStorage(): ClosedStorage | null {
  try {
    return typeof window !== "undefined" && window.localStorage ? window.localStorage : null;
  } catch {
    // A browser with storage switched off throws on the property itself.
    return null;
  }
}

/** Whether the chat was left closed on a phone in this browser. Unreadable storage remembers nothing. */
export function readPhoneChatClosed(storage: Pick<Storage, "getItem"> | null | undefined = browserStorage()): boolean {
  try {
    return storage?.getItem(PHONE_CHAT_CLOSED_KEY) === "1";
  } catch {
    return false;
  }
}

/** Remember that the phone chat was closed (true) or opened (false) — what the next load on an upright phone does. */
export function rememberPhoneChatClosed(closed: boolean, storage: ClosedStorage | null = browserStorage()): void {
  if (!storage) return;
  try {
    if (closed) storage.setItem(PHONE_CHAT_CLOSED_KEY, "1");
    else storage.removeItem(PHONE_CHAT_CLOSED_KEY);
  } catch {
    // Quota, or storage switched off: the next load lands in the chat, as before.
  }
}

function mediaMatches(win: MatchMediaWindow, query: string): boolean {
  try {
    return typeof win.matchMedia === "function" && win.matchMedia(query).matches === true;
  } catch {
    return false;
  }
}

export function readChatFirstEnvironment(win: MatchMediaWindow): ChatFirstEnvironment {
  const standalone =
    INSTALLED_DISPLAY_MODES.some((mode) => mediaMatches(win, `(display-mode: ${mode})`)) ||
    // iOS Safari's home-screen launch predates the display-mode query.
    win.navigator?.standalone === true;
  let storage: Pick<Storage, "getItem"> | undefined;
  try {
    storage = win.localStorage;
  } catch {
    storage = undefined;
  }
  return {
    width: win.innerWidth,
    height: win.innerHeight,
    standalone,
    coarsePointer: mediaMatches(win, "(pointer: coarse)"),
    // Only said when it was: nothing remembered is the first load's chat.
    ...(readPhoneChatClosed(storage) ? { chatClosed: true } : {}),
  };
}
