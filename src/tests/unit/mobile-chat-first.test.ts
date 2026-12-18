import { describe, expect, it } from "vitest";
import {
  PHONE_CHAT_CLOSED_KEY,
  PHONE_MAX_WIDTH,
  TABLET_MAX_WIDTH,
  chooseDeviceLayout,
  type DeviceLayout,
  isPhonePortraitViewport,
  isPhoneViewport,
  keptDesktopDockWidth,
  readChatFirstEnvironment,
  readPhoneChatClosed,
  rememberPhoneChatClosed,
  shouldAutoFocusChatInput,
  shouldOpenChatFirst,
  tabletChatPanelWidth,
} from "@/lib/mobile-chat-first";

/**
 * The layout a viewport gets (TASK-3705): the phone under 768px whatever the
 * pointer, the tablet from 768 to 1200px (both included) with a finger, the
 * desktop everywhere else — a mouse at any width of 768 or more, a touch
 * screen wider than a tablet, and a missing width.
 */
describe("chooseDeviceLayout", () => {
  const cases: Array<[width: number, pointer: "fine" | "coarse", layout: DeviceLayout]> = [
    [390, "fine", "phone"],
    [390, "coarse", "phone"],
    [767, "fine", "phone"],
    [767, "coarse", "phone"],
    [768, "coarse", "tablet"],
    [820, "coarse", "tablet"],
    [1024, "coarse", "tablet"],
    [1180, "coarse", "tablet"],
    [1200, "coarse", "tablet"],
    [768, "fine", "desktop"],
    [820, "fine", "desktop"],
    [1024, "fine", "desktop"],
    [1180, "fine", "desktop"],
    [1200, "fine", "desktop"],
    [1201, "coarse", "desktop"],
    [1440, "coarse", "desktop"],
    [0, "coarse", "desktop"],
    [0, "fine", "desktop"],
    [Number.NaN, "coarse", "desktop"],
    [Number.NaN, "fine", "desktop"],
  ];

  it.each(cases)("%s px with a %s pointer is the %s", (width, pointer, layout) => {
    expect(chooseDeviceLayout({ width, coarsePointer: pointer === "coarse" })).toBe(layout);
  });

  it("keeps the desktop for a 900px window with a mouse", () => {
    expect(chooseDeviceLayout({ width: 900, coarsePointer: false })).toBe("desktop");
    expect(chooseDeviceLayout({ width: 900, coarsePointer: true })).toBe("tablet");
  });

  it("ends the tablet at TABLET_MAX_WIDTH and starts it at the phone's breakpoint", () => {
    expect(TABLET_MAX_WIDTH).toBe(1200);
    expect(chooseDeviceLayout({ width: PHONE_MAX_WIDTH - 1, coarsePointer: true })).toBe("phone");
    expect(chooseDeviceLayout({ width: PHONE_MAX_WIDTH, coarsePointer: true })).toBe("tablet");
    expect(chooseDeviceLayout({ width: TABLET_MAX_WIDTH, coarsePointer: true })).toBe("tablet");
    expect(chooseDeviceLayout({ width: TABLET_MAX_WIDTH + 1, coarsePointer: true })).toBe("desktop");
  });

  it("docks the tablet's chat at half the screen, either way up", () => {
    expect(tabletChatPanelWidth(820)).toBe(410);
    expect(tabletChatPanelWidth(1180)).toBe(590);
    expect(tabletChatPanelWidth(PHONE_MAX_WIDTH)).toBeGreaterThanOrEqual(340);
  });
});

/**
 * The owner's desktop dock width (review of #1749): only the desktop layout's
 * open chat speaks for it, so the tablet's layout-owned panel and the phone's
 * full-screen chat never save their 0 over it, while the desktop's own Undock
 * still does.
 */
describe("keptDesktopDockWidth", () => {
  it("takes the open desktop chat's width, 0 included (the Undock button)", () => {
    expect(keptDesktopDockWidth(858, { chatOpen: true, layout: "desktop", panelWidth: 600 })).toBe(600);
    expect(keptDesktopDockWidth(858, { chatOpen: true, layout: "desktop", panelWidth: 0 })).toBe(0);
  });

  it("keeps the saved width for a closed chat, a tablet and a phone", () => {
    expect(keptDesktopDockWidth(858, { chatOpen: false, layout: "desktop", panelWidth: 0 })).toBe(858);
    expect(keptDesktopDockWidth(858, { chatOpen: true, layout: "tablet", panelWidth: 0 })).toBe(858);
    expect(keptDesktopDockWidth(858, { chatOpen: true, layout: "phone", panelWidth: 0 })).toBe(858);
  });
});

/**
 * Where the page lands: the chat on a phone and in the installed home-screen
 * app on a touch device, the desktop everywhere else — a big screen with a
 * mouse, installed or not, must not change.
 */
describe("shouldOpenChatFirst", () => {
  it("opens the chat on a phone-sized viewport, whatever else is true", () => {
    expect(shouldOpenChatFirst({ width: 390, standalone: false, coarsePointer: true })).toBe(true);
    expect(shouldOpenChatFirst({ width: 390, standalone: false, coarsePointer: false })).toBe(true);
    // A phone in landscape is still a phone.
    expect(shouldOpenChatFirst({ width: 740, standalone: false, coarsePointer: true })).toBe(true);
  });

  it("keeps the desktop on a big screen in a browser", () => {
    expect(shouldOpenChatFirst({ width: 1440, standalone: false, coarsePointer: false })).toBe(false);
    // A touch screen wider than a tablet, in the browser tab, keeps its desktop.
    expect(shouldOpenChatFirst({ width: 1440, standalone: false, coarsePointer: true })).toBe(false);
    // So does a tablet-wide window with a mouse.
    expect(shouldOpenChatFirst({ width: 1024, standalone: false, coarsePointer: false })).toBe(false);
  });

  it("opens the chat on a tablet in the browser, where it docks beside the desktop (TASK-3705)", () => {
    expect(shouldOpenChatFirst({ width: 1024, standalone: false, coarsePointer: true })).toBe(true);
    expect(shouldOpenChatFirst({ width: 820, height: 1180, standalone: false, coarsePointer: true })).toBe(true);
    expect(shouldOpenChatFirst({ width: 1180, height: 820, standalone: false, coarsePointer: true })).toBe(true);
  });

  it("opens the chat when launched from the home screen on a touch device wider than a phone", () => {
    expect(shouldOpenChatFirst({ width: 1024, standalone: true, coarsePointer: true })).toBe(true);
  });

  it("keeps the desktop for a desktop browser's installed app (fine pointer)", () => {
    expect(shouldOpenChatFirst({ width: 1440, standalone: true, coarsePointer: false })).toBe(false);
  });

  it("uses the same breakpoint as the desktop's phone layout", () => {
    expect(PHONE_MAX_WIDTH).toBe(768);
    expect(isPhoneViewport(767)).toBe(true);
    expect(isPhoneViewport(768)).toBe(false);
  });

  it("does not call a missing or nonsense width a phone", () => {
    expect(isPhoneViewport(0)).toBe(false);
    expect(isPhoneViewport(Number.NaN)).toBe(false);
    expect(shouldOpenChatFirst({ width: 0, standalone: false, coarsePointer: false })).toBe(false);
  });
});

/**
 * Whether opening the chat may focus its message box by itself: a focused
 * input on a phone or a touch screen is a soft keyboard nobody asked for, and
 * the app jumped up under it (TASK-1317). A big screen with a mouse keeps it.
 */
describe("shouldAutoFocusChatInput", () => {
  it("focuses on a big screen with a mouse", () => {
    expect(shouldAutoFocusChatInput({ width: 1440, coarsePointer: false })).toBe(true);
    expect(shouldAutoFocusChatInput({ width: PHONE_MAX_WIDTH, coarsePointer: false })).toBe(true);
  });

  it("leaves the keyboard closed on a phone-sized viewport, whatever the pointer", () => {
    expect(shouldAutoFocusChatInput({ width: 390, coarsePointer: true })).toBe(false);
    expect(shouldAutoFocusChatInput({ width: 390, coarsePointer: false })).toBe(false);
    expect(shouldAutoFocusChatInput({ width: PHONE_MAX_WIDTH - 1, coarsePointer: false })).toBe(false);
  });

  it("leaves it closed on a touch screen wider than a phone", () => {
    expect(shouldAutoFocusChatInput({ width: 1024, coarsePointer: true })).toBe(false);
  });

  it("treats a missing width as no phone, so a mouse still gets the caret", () => {
    expect(shouldAutoFocusChatInput({ width: 0, coarsePointer: false })).toBe(true);
    expect(shouldAutoFocusChatInput({ width: Number.NaN, coarsePointer: true })).toBe(false);
  });

  it("reads the live window through readChatFirstEnvironment", () => {
    const win = (width: number, coarse: boolean) => ({
      innerWidth: width,
      matchMedia: (query: string) => ({ matches: coarse && query === "(pointer: coarse)" }),
    });
    expect(shouldAutoFocusChatInput(readChatFirstEnvironment(win(1440, false)))).toBe(true);
    expect(shouldAutoFocusChatInput(readChatFirstEnvironment(win(390, true)))).toBe(false);
    expect(shouldAutoFocusChatInput(readChatFirstEnvironment(win(1024, true)))).toBe(false);
  });
});

describe("readChatFirstEnvironment", () => {
  const fakeWindow = (width: number, matching: string[], extra: Record<string, unknown> = {}) => ({
    innerWidth: width,
    matchMedia: (query: string) => ({ matches: matching.includes(query) }),
    ...extra,
  });

  it("reads a home-screen launch from any installed display mode", () => {
    for (const mode of ["standalone", "fullscreen", "minimal-ui"]) {
      const env = readChatFirstEnvironment(fakeWindow(1024, [`(display-mode: ${mode})`, "(pointer: coarse)"]));
      expect(env).toEqual({ width: 1024, standalone: true, coarsePointer: true });
    }
  });

  it("reads a browser tab as not installed", () => {
    expect(readChatFirstEnvironment(fakeWindow(1440, ["(display-mode: browser)"]))).toEqual({
      width: 1440,
      standalone: false,
      coarsePointer: false,
    });
  });

  it("recognises iOS Safari's home-screen flag", () => {
    const env = readChatFirstEnvironment(fakeWindow(1024, [], { navigator: { standalone: true } }));
    expect(env.standalone).toBe(true);
  });

  it("survives a browser with no matchMedia, or one that throws", () => {
    expect(readChatFirstEnvironment({ innerWidth: 390 })).toEqual({ width: 390, standalone: false, coarsePointer: false });
    const throwing = { innerWidth: 390, matchMedia: () => { throw new Error("nope"); } };
    expect(readChatFirstEnvironment(throwing)).toEqual({ width: 390, standalone: false, coarsePointer: false });
  });
});

/**
 * Not always the chat (TASK-3386): an upright phone whose owner closed the chat
 * lands on the home screen's icons next time; the first load, landscape, a
 * tablet and the desktop are as before.
 */
describe("the phone chat closed last time", () => {
  function memoryStorage(seed: Record<string, string> = {}) {
    const data = new Map(Object.entries(seed));
    return {
      data,
      getItem: (key: string) => data.get(key) ?? null,
      setItem: (key: string, value: string) => { data.set(key, value); },
      removeItem: (key: string) => { data.delete(key); },
    };
  }

  it("lands on the home screen on an upright phone", () => {
    expect(shouldOpenChatFirst({ width: 390, height: 844, standalone: false, coarsePointer: true, chatClosed: true })).toBe(false);
    expect(shouldOpenChatFirst({ width: 412, height: 915, standalone: true, coarsePointer: true, chatClosed: true })).toBe(false);
  });

  it("still lands in the chat on the first load, when nothing was closed", () => {
    expect(shouldOpenChatFirst({ width: 390, height: 844, standalone: false, coarsePointer: true })).toBe(true);
    expect(shouldOpenChatFirst({ width: 390, height: 844, standalone: false, coarsePointer: true, chatClosed: false })).toBe(true);
  });

  it("changes nothing in landscape, on a tablet or on the desktop", () => {
    expect(shouldOpenChatFirst({ width: 740, height: 360, standalone: false, coarsePointer: true, chatClosed: true })).toBe(true);
    expect(shouldOpenChatFirst({ width: 1024, height: 1366, standalone: true, coarsePointer: true, chatClosed: true })).toBe(true);
    expect(shouldOpenChatFirst({ width: 1440, height: 900, standalone: false, coarsePointer: false, chatClosed: true })).toBe(false);
    // No height known is no upright phone: the chat, as before.
    expect(shouldOpenChatFirst({ width: 390, standalone: false, coarsePointer: true, chatClosed: true })).toBe(true);
  });

  it("calls a phone upright when it is at least as tall as it is wide", () => {
    expect(isPhonePortraitViewport(390, 844)).toBe(true);
    expect(isPhonePortraitViewport(500, 500)).toBe(true);
    expect(isPhonePortraitViewport(844, 390)).toBe(false);
    expect(isPhonePortraitViewport(800, 1280)).toBe(false);
    expect(isPhonePortraitViewport(390, Number.NaN)).toBe(false);
  });

  it("remembers closed, forgets it when the chat is opened again, in this browser", () => {
    const storage = memoryStorage();
    expect(readPhoneChatClosed(storage)).toBe(false);
    rememberPhoneChatClosed(true, storage);
    expect(storage.data.get(PHONE_CHAT_CLOSED_KEY)).toBe("1");
    expect(readPhoneChatClosed(storage)).toBe(true);
    rememberPhoneChatClosed(false, storage);
    expect(storage.data.has(PHONE_CHAT_CLOSED_KEY)).toBe(false);
    expect(readPhoneChatClosed(storage)).toBe(false);
  });

  it("survives storage that is missing or throws: nothing remembered, the chat as before", () => {
    const throwing = {
      getItem: () => { throw new Error("denied"); },
      setItem: () => { throw new Error("quota"); },
      removeItem: () => { throw new Error("denied"); },
    };
    expect(readPhoneChatClosed(throwing)).toBe(false);
    expect(() => rememberPhoneChatClosed(true, throwing)).not.toThrow();
    expect(readPhoneChatClosed(null)).toBe(false);
    expect(() => rememberPhoneChatClosed(true, null)).not.toThrow();
  });

  it("is read from the live window by readChatFirstEnvironment", () => {
    const win = (width: number, height: number, stored: Record<string, string>) => ({
      innerWidth: width,
      innerHeight: height,
      matchMedia: (query: string) => ({ matches: query === "(pointer: coarse)" }),
      localStorage: memoryStorage(stored),
    });
    const closed = { [PHONE_CHAT_CLOSED_KEY]: "1" };
    expect(readChatFirstEnvironment(win(390, 844, closed))).toEqual({ width: 390, height: 844, standalone: false, coarsePointer: true, chatClosed: true });
    expect(shouldOpenChatFirst(readChatFirstEnvironment(win(390, 844, closed)))).toBe(false);
    expect(shouldOpenChatFirst(readChatFirstEnvironment(win(390, 844, {})))).toBe(true);
    // A phone in landscape lands in the chat, closed or not.
    expect(shouldOpenChatFirst(readChatFirstEnvironment(win(740, 360, closed)))).toBe(true);
  });
});
