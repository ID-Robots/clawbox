"use client";

/**
 * TerminalApp — xterm.js terminal emulator connected to a WebSocket PTY backend.
 * Auto-started via instrumentation.ts (no manual server needed).
 *
 * `initialCommand` types one line into the shell as soon as it is alive, which
 * is how the Coding app opens straight into `claude-ds` instead of asking the
 * owner to remember a command. It is TYPED, not injected: the shell echoes it,
 * so what ran is on screen and the window is still an ordinary terminal
 * afterwards.
 *
 * How it looks and behaves comes from the owner's Terminal settings
 * (src/lib/terminal-settings.ts): theme, face, size, line height, cursor,
 * scrollback, copy-on-select, bell, and the shell and folder a new tab starts
 * in. A change applies to every open terminal at once.
 *
 * Rendering: WebGL where the device has it — crisp at any devicePixelRatio,
 * box drawing and block elements drawn cell-exact by the renderer rather than
 * by the font, emoji and Nerd Font icons scaled back into their cells — and
 * xterm's DOM renderer where it does not or the context is lost. Only the tab
 * on screen holds a WebGL context; a browser allows a page about sixteen.
 * Character widths follow Unicode 11, so an emoji takes the two cells the
 * shell counted for it.
 *
 * With `persist` (the desktop's Terminal windows, TASK-1306) the shell is a
 * SESSION on the box that outlives this page: a refresh, a closed tab or a
 * dropped connection leaves it running, and the terminal that comes back
 * reattaches by id and is shown what it missed (scripts/terminal-sessions.mjs).
 * A session that no longer exists — the box restarted, nobody reattached for
 * hours — is said as such, never replaced by a fresh shell that looks like it.
 */

import React, {
  useEffect,
  useRef,
  useCallback,
  useState,
} from "react";
import dynamic from "next/dynamic";
import { createPortal } from "react-dom";
import { useTr } from "@/lib/i18n-floor";
import { SESSION_SWITCH_EVENT } from "@/lib/session-switch";
import { DESKTOP_LAYERS, shelfHeight } from "@/lib/window-snap";
import { chromeFor, useWindowChrome } from "@/lib/window-chrome";
import { terminalWsUrl } from "@/lib/terminal-sessions";
import {
  getTerminalSettings,
  loadTerminalSettings,
  terminalFontFor,
  terminalThemeFor,
  useTerminalSettings,
  type TerminalSettings,
} from "@/lib/terminal-settings";
import { canReadClipboard as clipboardReadable, copyToClipboard, readClipboard, readClipboardImages } from "@/lib/terminal-clipboard";
import { isMacPlatform, isPlainCtrlV, shortcutLabel, terminalShortcut } from "@/lib/terminal-keys";
import { confirmSessionStillValid } from "@/lib/session-expiry";
import { useUnsavedGuard } from "@/lib/unsaved-work";
import {
  TERMINAL_PASTE_MAX_BYTES,
  asPictureTaker,
  bracketedPaste,
  pastedImageFiles,
  pastedText,
  uploadPastedImage,
  type PasteUpload,
  type PictureTaker,
} from "@/lib/terminal-paste";
import {
  FONT_WAIT_MS,
  XTERM_LOOK,
  loadTerminalFont,
  loadXtermModules,
  refitForFont,
  terminalBufferText,
  withTimeout,
  xtermLiveOptions as liveOptions,
} from "@/lib/xterm-setup";
import "@xterm/xterm/css/xterm.css";
import DeskGlyph from "@/components/DeskGlyph";

type XTerm = import("@xterm/xterm").Terminal;
type XFitAddon = import("@xterm/addon-fit").FitAddon;
type XWebglAddon = import("@xterm/addon-webgl").WebglAddon;

/** What a keyboard shortcut in the terminal asks the tab strip around it to do. */
export type TerminalTabAction = "newTab" | "closeTab" | "nextTab" | "prevTab";

export interface TerminalAppProps {
  /** Command typed into the shell once, per connection, after it first speaks. */
  initialCommand?: string;
  /**
   * Put at the prompt of the first shell this terminal starts, ONCE and
   * unsent — no line ending, so nothing runs until the owner presses Enter (a
   * chat command card's Open in Terminal, TASK-3218). Several lines go only as
   * one bracketed paste, once the shell has turned that mode on; a shell that
   * does not within PASTE_MODE_WAIT_MS gets nothing, and neither does a text
   * holding a control character. Never again: not on a reconnect, a reattach,
   * or a new shell after a gone or ended one. Read once. If the owner types
   * before it goes, it is dropped (and said so): it would land in their line.
   */
  pasteCommand?: string;
  /**
   * A chat command card's Run: the same one-shot as `pasteCommand` — the
   * first shell only, read once, never on a reconnect, a reattach or a new
   * shell, never saved — but always as one bracketed paste (a literal tab is
   * text, not completion), followed by a separate Enter that runs it.
   */
  runCommand?: string;
  /**
   * Whether this terminal is the one on screen. A tab strip keeps every
   * terminal mounted so its shell survives a switch; the one that just became
   * visible takes the keyboard. Absent means "always".
   */
  active?: boolean;
  /**
   * Tab shortcuts — Ctrl+Shift+T/W, Ctrl+Tab/Ctrl+Shift+Tab and their Alt+Shift
   * twins (src/lib/terminal-keys.ts) — handed to whoever owns the tabs.
   * Without a handler the keys reach the shell as they always did.
   */
  onTabAction?: (action: TerminalTabAction) => void;
  /** Opens the Terminal's settings; the right-click menu offers it when given. */
  onOpenSettings?: () => void;
  /** The shell rang the bell (with the visual bell on) — the strip marks a tab behind the front one. */
  onBell?: () => void;
  /**
   * The shell is a session on the box that outlives this page (TASK-1306):
   * closing the socket leaves it running, and a reconnect — this page's after a
   * dropped network, or the next page's after a refresh — reattaches to it.
   * Without it the shell ends with its socket, as it always did.
   */
  persist?: boolean;
  /** The session to reattach to when the terminal mounts (a restored tab's); read once. */
  session?: string;
  /** Told the id of each session this terminal starts or reattaches to. */
  onSession?: (id: string) => void;
}

/**
 * The letter spacing that makes a WebGL cell as wide as the face, in whole
 * device pixels. The WebGL renderer sizes a cell to the face's advance
 * rounded DOWN to a device pixel and adds `letterSpacing` to that — so the
 * default 13 px JetBrains Mono (a 7.8 px advance) was drawn into 7 px cells on
 * a ratio-1 screen and every glyph crowded the next. One pixel more whenever
 * the floor threw away half a pixel or more turns the floor into a rounding.
 * The DOM renderer keeps the exact advance and needs none.
 */
export function cellSnapSpacing(advanceCssPx: number, devicePixelRatio: number): number {
  if (!Number.isFinite(advanceCssPx) || advanceCssPx <= 0) return 0;
  const device = advanceCssPx * (devicePixelRatio > 0 ? devicePixelRatio : 1);
  return device - Math.floor(device) >= 0.5 ? 1 : 0;
}

/** The face's advance in CSS pixels, measured the way xterm measures it (one "W"). */
function measureAdvance(family: string, size: number): number | null {
  if (typeof document === "undefined") return null;
  try {
    const ctx = document.createElement("canvas").getContext("2d");
    if (!ctx) return null;
    ctx.font = `${size}px ${family}`;
    const width = ctx.measureText("W").width;
    return Number.isFinite(width) && width > 0 ? width : null;
  } catch {
    return null;
  }
}

// Re-exported where it has always been read from.
export { terminalBufferText };

// ── Touch selection ───────────────────────────────────────────────────
//
// xterm selects with a mouse and has nothing for a finger. A long press
// selects the word under it (a path, a URL — what a phone copies), dragging
// then moves the selection's end, and letting go opens the same menu a right
// click does. A swipe that starts before the press is recognised stays xterm's
// scroll.

const LONG_PRESS_MS = 450;
const TOUCH_SLOP_PX = 10;

function cellAt(term: XTerm, clientX: number, clientY: number): { col: number; row: number } | null {
  const screen = term.element?.querySelector<HTMLElement>(".xterm-screen");
  if (!screen || !term.cols || !term.rows) return null;
  const rect = screen.getBoundingClientRect();
  if (!rect.width || !rect.height) return null;
  const col = Math.floor(((clientX - rect.left) / rect.width) * term.cols);
  const row = Math.floor(((clientY - rect.top) / rect.height) * term.rows);
  return {
    col: Math.min(term.cols - 1, Math.max(0, col)),
    row: term.buffer.active.viewportY + Math.min(term.rows - 1, Math.max(0, row)),
  };
}

/** The run of non-blank cells around `col` — the second half of a wide glyph belongs to its word. */
function wordAt(term: XTerm, col: number, row: number): { start: number; end: number } {
  const line = term.buffer.active.getLine(row);
  if (!line) return { start: col, end: col };
  const blank = (x: number) => {
    const cell = line.getCell(x);
    if (!cell) return true;
    if (cell.getWidth() === 0) return false;
    const chars = cell.getChars();
    return chars === "" || /\s/.test(chars);
  };
  if (blank(col)) return { start: col, end: col };
  let start = col;
  while (start > 0 && !blank(start - 1)) start--;
  let end = col;
  while (end < term.cols - 1 && !blank(end + 1)) end++;
  return { start, end };
}

function installTouchSelection(el: HTMLElement, term: XTerm, onSelected: (x: number, y: number) => void): () => void {
  let timer: ReturnType<typeof setTimeout> | null = null;
  let origin: { x: number; y: number } | null = null;
  // The long-pressed word, as linear cell positions (row * cols + col).
  let anchor: { start: number; end: number } | null = null;
  const cancelTimer = () => { if (timer) clearTimeout(timer); timer = null; };

  const onStart = (ev: TouchEvent) => {
    cancelTimer();
    anchor = null;
    if (ev.touches.length !== 1) { origin = null; return; }
    origin = { x: ev.touches[0].clientX, y: ev.touches[0].clientY };
    timer = setTimeout(() => {
      timer = null;
      if (!origin) return;
      const cell = cellAt(term, origin.x, origin.y);
      if (!cell) return;
      const word = wordAt(term, cell.col, cell.row);
      anchor = { start: cell.row * term.cols + word.start, end: cell.row * term.cols + word.end };
      term.select(word.start, cell.row, word.end - word.start + 1);
      try { navigator.vibrate?.(10); } catch { /* no haptics here */ }
    }, LONG_PRESS_MS);
  };
  const onMove = (ev: TouchEvent) => {
    const touch = ev.touches[0];
    if (!touch) return;
    if (!anchor) {
      if (origin && Math.hypot(touch.clientX - origin.x, touch.clientY - origin.y) > TOUCH_SLOP_PX) {
        cancelTimer();
        origin = null;
      }
      return;
    }
    // Selecting: the finger drags the selection's end, not the scrollback.
    ev.preventDefault();
    ev.stopPropagation();
    const cell = cellAt(term, touch.clientX, touch.clientY);
    if (!cell) return;
    const cols = term.cols;
    const at = cell.row * cols + cell.col;
    const start = Math.min(anchor.start, at);
    const end = Math.max(anchor.end, at);
    term.select(start % cols, Math.floor(start / cols), end - start + 1);
  };
  const onEnd = (ev: TouchEvent) => {
    cancelTimer();
    if (anchor) {
      // No synthetic mousedown after it: xterm would take that for a click
      // and clear the selection the finger just made.
      if (ev.cancelable) ev.preventDefault();
      anchor = null;
      const touch = ev.changedTouches[0];
      if (term.hasSelection()) onSelected(touch?.clientX ?? origin?.x ?? 0, touch?.clientY ?? origin?.y ?? 0);
    }
    origin = null;
  };
  const onCancel = () => { cancelTimer(); anchor = null; origin = null; };

  el.addEventListener("touchstart", onStart, { passive: true });
  el.addEventListener("touchmove", onMove, { passive: false, capture: true });
  el.addEventListener("touchend", onEnd, { passive: false });
  el.addEventListener("touchcancel", onCancel);
  return () => {
    cancelTimer();
    el.removeEventListener("touchstart", onStart);
    el.removeEventListener("touchmove", onMove, { capture: true });
    el.removeEventListener("touchend", onEnd);
    el.removeEventListener("touchcancel", onCancel);
  };
}

interface ContextMenuState {
  x: number;
  y: number;
  hasSelection: boolean;
}

/**
 * How often, at most, the PTY is told a new size while the grid keeps
 * changing — under an edge drag the grid follows the pointer frame by frame,
 * and each size the PTY hears is a SIGWINCH on which a full-screen program
 * (claude, htop, vim) redraws its whole screen and streams it back: up to
 * sixty a second. The first change of a burst still goes at once and the size
 * the grid settles on always goes last, so a single resize — maximize, a tab
 * coming forward, a font that loaded — is heard exactly as before.
 */
export const PTY_RESIZE_INTERVAL_MS = 100;

/**
 * The clock that interval is measured on: monotonic, because the box has no
 * RTC and its wall clock jumps at NTP sync (the reason src/lib/visible-interval.ts
 * keeps one too).
 */
function monotonicNow(): number {
  return typeof performance !== "undefined" && typeof performance.now === "function" ? performance.now() : Date.now();
}

/**
 * The longest a width or height TRANSITION of the window around a terminal
 * may hold its fit back (see `watchResizeTransitions`). The window's own
 * glides are 200 ms; this is only the floor under a transition whose end is
 * never reported — its element taken off the page mid-glide — so the grid is
 * never left at the old size for good.
 */
export const RESIZE_TRANSITION_WATCHDOG_MS = 1000;

/**
 * Whether something AROUND `el` — the window it is drawn in, a panel holding
 * it — is in a CSS transition of its width or height, and `onSettled` when the
 * last such transition ends.
 *
 * A snapped window glides to its zone for 200 ms (ChromeWindow's left / top /
 * width / height transition), and glides again whenever the desktop changes
 * shape under it — the docked chat opened, closed or dragged wider, the kiosk
 * bar, the monitors. Fitted frame by frame, the terminal re-laid its grid and
 * reflowed its scrollback about twelve times per glide, and told the PTY each
 * size, on which a full-screen program redrew its whole screen each time. The
 * grid is fitted once instead, to the size the window comes to rest at.
 *
 * Counted per element and property from `transitionrun` to `transitionend` or
 * `transitioncancel` (the events bubble, so the document hears every one), so
 * a glide that is retargeted mid-way — the chat dragged wider — stays one
 * glide whatever order the cancel and the new run arrive in. An end whose run
 * was never seen (it started before the terminal did) changes nothing.
 */
export function watchResizeTransitions(el: HTMLElement, onSettled: () => void): { running: () => boolean; dispose: () => void } {
  const doc = el.ownerDocument;
  const inFlight = new Map<EventTarget, Map<string, number>>();
  let watchdog: ReturnType<typeof setTimeout> | null = null;
  const settle = () => {
    if (watchdog !== null) clearTimeout(watchdog);
    watchdog = null;
    inFlight.clear();
    onSettled();
  };
  // Only a width or height, and only of something that holds this terminal:
  // a button's hover colour or a sidebar beside it is none of its business.
  const resizes = (e: Event): EventTarget | null => {
    const property = (e as TransitionEvent).propertyName;
    if (property !== "width" && property !== "height") return null;
    const target = e.target as Node | null;
    return target && typeof target.contains === "function" && target.contains(el) ? target : null;
  };
  const begin = (e: Event) => {
    const target = resizes(e);
    if (!target) return;
    const property = (e as TransitionEvent).propertyName;
    let counts = inFlight.get(target);
    if (!counts) inFlight.set(target, (counts = new Map()));
    counts.set(property, (counts.get(property) ?? 0) + 1);
    if (watchdog === null) watchdog = setTimeout(settle, RESIZE_TRANSITION_WATCHDOG_MS);
  };
  const end = (e: Event) => {
    const target = resizes(e);
    const counts = target ? inFlight.get(target) : undefined;
    if (!target || !counts) return;
    const property = (e as TransitionEvent).propertyName;
    const left = (counts.get(property) ?? 0) - 1;
    if (left < 0) return;
    if (left > 0) counts.set(property, left);
    else counts.delete(property);
    if (counts.size === 0) inFlight.delete(target);
    if (inFlight.size === 0) settle();
  };
  doc.addEventListener("transitionrun", begin);
  doc.addEventListener("transitionend", end);
  doc.addEventListener("transitioncancel", end);
  return {
    running: () => inFlight.size > 0,
    dispose: () => {
      doc.removeEventListener("transitionrun", begin);
      doc.removeEventListener("transitionend", end);
      doc.removeEventListener("transitioncancel", end);
      if (watchdog !== null) clearTimeout(watchdog);
      watchdog = null;
      inFlight.clear();
    },
  };
}

/** The menu's width and height, for keeping it inside the viewport. */
const MENU_W = 240;
const MENU_H = 270;

const IS_MAC = isMacPlatform();

/**
 * How long a plain Ctrl+V waits for the browser's paste event before the
 * shell is given its ^V anyway. The event is the key's own default action and
 * arrives within the same turn; this is for a browser that fires none.
 */
const CTRL_V_PASTE_WAIT_MS = 120;
/** Keys that are only ever held for another key: they are not "the next key". */
const MODIFIER_KEYS: ReadonlySet<string> = new Set(["Control", "Shift", "Alt", "Meta", "AltGraph", "CapsLock"]);
/** One paste carries this many pictures at most; a clipboard has one. */
const MAX_PASTED_IMAGES = 4;
/** ^V: what a plain Ctrl+V is to the shell. */
const CTRL_V = "\x16";
/** How long the box has to answer the `foreground` question before the answer is "no". */
const FOREGROUND_WAIT_MS = 400;
/** An answer is reused this long, on `performance.now()`: a held key asks once. */
const FOREGROUND_REUSE_MS = 500;

/**
 * What xterm sends the shell on its own, answering a query (device
 * attributes, cursor position, status, a mode report, a colour, focus): not
 * the owner typing, so it leaves a pending paste alone.
 */
const TERMINAL_REPLY_RE = /^(?:\x1b\[[?>=]?[\d;]*(?:c|R|n|\$y)|\x1b\[[IO]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1bP[^\x1b]*\x1b\\)$/;

/** Words at a prompt: `moved` once a key may have taken the cursor away from their end. */
type Unsent = "typed" | "moved";

/** The device sessions with words at their prompt. Kept past the component: a minimized window's Terminal leaves the page, its shell and the words do not. */
const unsentSessions = new Map<string, Unsent>();

/** How long a multi-line `pasteCommand` waits, from the shell's first output, for it to turn bracketed paste on. */
export const PASTE_MODE_WAIT_MS = 10_000;

/**
 * `pasteCommand` as the shell is given it: CRLF as LF, no line ending at the
 * end — or null when it holds a control character a shell acts on (an ESC can
 * end a bracketed paste early and run what follows; ^M, ^O run the line).
 */
function commandForPrompt(command: string): string | null {
  const text = command.replace(/\r\n/g, "\n").replace(/\n+$/, "");
  return text.trim() && !/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/.test(text) ? text : null;
}

function TerminalInner({ initialCommand, pasteCommand, runCommand, active = true, onTabAction, onOpenSettings, onBell, persist = false, session, onSession }: TerminalAppProps) {
  const tr = useTr();
  // Read through a ref for the same reason `initialCommand` is: `connect` must
  // not change identity — and with it the live socket's handlers — because the
  // translation catalogue finished loading.
  const trRef = useRef(tr);
  useEffect(() => { trRef.current = tr; }, [tr]);
  const { settings } = useTerminalSettings();
  const settingsRef = useRef(settings);
  // What the xterm instance was last given, so a render that changed nothing
  // re-applies nothing.
  const appliedSettingsRef = useRef<TerminalSettings | null>(null);
  const containerRef = useRef<HTMLDivElement>(null);
  // The right-click menu: where it is and whether Copy has anything to copy.
  const [menu, setMenu] = useState<ContextMenuState | null>(null);
  // Whether the clipboard can be READ from script — a secure origin only.
  // Paste is offered when it can, and named as a key combination when not.
  const [canReadClipboard] = useState(() => clipboardReadable());
  const onTabActionRef = useRef(onTabAction);
  useEffect(() => { onTabActionRef.current = onTabAction; }, [onTabAction]);
  const onBellRef = useRef(onBell);
  useEffect(() => { onBellRef.current = onBell; }, [onBell]);
  const activeRef = useRef(active);
  // Whether the WINDOW is the one in front. A restored desktop mounts every
  // terminal at once; only the focused window's may take the keyboard, or the
  // last terminal to connect would steal it from whatever had the focus.
  const windowChrome = useWindowChrome();
  const windowActive = windowChrome ? windowChrome.active : true;
  const windowActiveRef = useRef(windowActive);
  useEffect(() => { windowActiveRef.current = windowActive; }, [windowActive]);
  // The device session (see `persist`): the one to reattach to on the next
  // connect, or null to start one. Read once from the prop — afterwards the
  // server's `started`/`attached` answers are what move it.
  const persistRef = useRef(persist);
  const sessionRef = useRef<string | null>(persist && session ? session : null);
  const onSessionRef = useRef(onSession);
  useEffect(() => { onSessionRef.current = onSession; }, [onSession]);
  // Read by the key handler xterm calls before it forwards a key to the
  // shell, so an Escape meant for the menu never reaches the PTY.
  const menuOpenRef = useRef(false);
  useEffect(() => { menuOpenRef.current = menu !== null; }, [menu]);
  // A short line over the terminal — "Copied to clipboard" — and the visual bell.
  const [notice, setNotice] = useState<{ text: string; error: boolean; id: number } | null>(null);
  const noticeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [bellFlash, setBellFlash] = useState(0);
  const termRef = useRef<XTerm | null>(null);
  const fitAddonRef = useRef<XFitAddon | null>(null);
  const webglRef = useRef<XWebglAddon | null>(null);
  const webglLoadingRef = useRef(false);
  const fitFrameRef = useRef<number | null>(null);
  // The window around the terminal is gliding to a new size (see
  // `watchResizeTransitions`): a fit asked for meanwhile is held, and made
  // once when the glide ends.
  const resizeTransitionsRef = useRef<{ running: () => boolean } | null>(null);
  const fitHeldRef = useRef(false);
  const wsRef = useRef<WebSocket | null>(null);
  // `exited`: the SHELL ended — `exit`, Ctrl+D — as opposed to the connection
  // to it going away. The first is the owner's doing and gets no retry; the
  // second is a dropped socket and gets one (sweep FT-4). `gone`: the session
  // this terminal was to reattach to no longer exists on the box; like an
  // ended shell, a new one is one Enter or Reconnect away and never automatic.
  type ConnectionStatus = "connecting" | "connected" | "disconnected" | "error" | "exited" | "gone";
  const statusRef = useRef<ConnectionStatus>("connecting");
  const [status, setStatus] = useState<ConnectionStatus>("connecting");
  // The Reconnect button's action, read by the key handler installed once at
  // terminal creation so Enter after an ended shell starts a new one.
  const reconnectRef = useRef<() => void>(() => {});
  const reconnectTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const mountedRef = useRef(true);
  const inputDisposableRef = useRef<{ dispose: () => void } | null>(null);
  // What lives as long as the xterm instance: its event subscriptions, the
  // resize observer, the touch handlers.
  const terminalCleanupRef = useRef<Array<() => void>>([]);
  const connectLockRef = useRef(false);
  // The page is leaving for another session (TASK-1247): nothing reconnects on
  // its own any more. Only the Reconnect button — a person asking for a shell
  // on whatever session this browser now holds — clears it.
  const sessionLeftRef = useRef(false);
  // Held from connect until the shell's FIRST byte of output. Sending on
  // `onopen` instead would type into a PTY whose shell has not been exec'd
  // yet on a loaded Orin; waiting for output means the shell demonstrably
  // exists. Re-armed on every connection so a reconnect after a crash
  // restarts the app rather than dropping the owner at a bare prompt.
  const pendingCommandRef = useRef<string | null>(null);
  // Read through a ref so a changed prop cannot invalidate `connect` and tear
  // down a live socket.
  const initialCommandRef = useRef(initialCommand);
  useEffect(() => {
    initialCommandRef.current = initialCommand;
  }, [initialCommand]);
  // `pasteCommand`: handed to the first socket and never again; that socket
  // holds it as pending until its shell's output lets it go (or drops it).
  const pasteRef = useRef<string | null>(runCommand || pasteCommand || null);
  // Whether that text is a Run's: an Enter follows the paste.
  const pasteRunsRef = useRef(Boolean(runCommand));
  const pendingPasteRef = useRef<string | null>(null);
  const pasteTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  // Connect to the terminal WebSocket through the same origin that served
  // the page — the production server proxies `/terminal-ws` upgrades to
  // 127.0.0.1:3006. Using the same origin means it works on the LAN, through
  // the Cloudflare tunnel, and under HTTPS (mixed-content-safe).
  const wsUrl = terminalWsUrl();

  const updateStatus = useCallback((s: typeof status) => {
    statusRef.current = s;
    setStatus(s);
  }, []);

  // `sticky`: stays until the next notice or `clearNotice` — for work whose
  // length is not ours to know (a picture on its way to the box).
  const showNotice = useCallback((text: string, error = false, sticky = false) => {
    if (!mountedRef.current) return;
    if (noticeTimerRef.current) clearTimeout(noticeTimerRef.current);
    noticeTimerRef.current = null;
    setNotice((prev) => ({ text, error, id: (prev?.id ?? 0) + 1 }));
    if (sticky) return;
    noticeTimerRef.current = setTimeout(() => {
      noticeTimerRef.current = null;
      if (mountedRef.current) setNotice(null);
    }, error ? 3200 : 1600);
  }, []);
  const clearNotice = useCallback(() => {
    if (noticeTimerRef.current) clearTimeout(noticeTimerRef.current);
    noticeTimerRef.current = null;
    if (mountedRef.current) setNotice(null);
  }, []);
  // A pending paste not put at the prompt, and said so; Copy on the card
  // still has it. Also when the owner types before it went: it would land in
  // the middle of their line, and a Run's Enter would run that.
  const dropPendingPaste = useCallback(() => {
    if (pendingPasteRef.current === null) return;
    pendingPasteRef.current = null;
    if (pasteTimerRef.current) clearTimeout(pasteTimerRef.current);
    pasteTimerRef.current = null;
    showNotice(trRef.current("terminal.pasteNotSafe", "The command was not put at the prompt: it cannot go there safely as one paste. Copy it from the chat instead."), true);
  }, [showNotice]);

  // Counts what the shell has been sent. An answer to "which program is in
  // front?" is only good while this stands still: anything typed can start
  // or leave a program. A ^V does neither — it is every editor's and every
  // prompt's own key — so it is not counted, which is what lets a held Ctrl+V
  // ask the box once rather than once per repeat.
  const inputGenerationRef = useRef(0);
  // Words typed or pasted and not sent with Enter, nor cleared with Ctrl+C or
  // Ctrl+U: closing the window would lose them (TASK-4062). What else empties a
  // line is not known here, so it may say yes too often.
  const unsentRef = useRef<Unsent | null>(null);
  const setUnsent = useCallback((unsent: Unsent | null) => {
    unsentRef.current = unsent;
    if (!sessionRef.current) return;
    if (unsent) unsentSessions.set(sessionRef.current, unsent);
    else unsentSessions.delete(sessionRef.current);
  }, []);
  const noteInput = useCallback((data: string) => {
    inputGenerationRef.current += 1;
    let unsent = unsentRef.current ?? unsentSessions.get(sessionRef.current ?? "") ?? null;
    // The line ends inside a bracketed paste send nothing.
    if (data.includes("\x1b[200~")) unsent ??= "typed";
    else for (const key of data) {
      if (key === "\r" || key === "\x03") unsent = null;
      // Ctrl+U takes only what stands before the cursor.
      else if (key === "\x15") unsent = unsent === "moved" ? unsent : null;
      else if (key < " " && key !== "\t") unsent = "moved";
      else unsent ??= "typed";
    }
    setUnsent(unsent);
  }, [setUnsent]);
  /** Bytes for the shell, as a key press would send them. A closed socket drops them. */
  const sendToShell = useCallback((data: string) => {
    const ws = wsRef.current;
    if (!ws || ws.readyState !== WebSocket.OPEN) return;
    dropPendingPaste();
    if (data !== CTRL_V) noteInput(data);
    ws.send(JSON.stringify({ type: "input", data }));
  }, [dropPendingPaste, noteInput]);

  // A plain Ctrl+V the browser has been let have (see the key handler): the
  // shell is owed its ^V unless the paste event that follows carries a picture
  // AND the program in front is one that takes pictures.
  const ctrlVTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  /** Was the keydown itself an auto-repeat? A held key is one paste, not thirty. */
  const ctrlVRepeatRef = useRef(false);
  /** Was a Ctrl+V waiting on its paste event? Either way it no longer is. */
  const takeCtrlV = useCallback((): boolean => {
    if (ctrlVTimerRef.current === null) return false;
    clearTimeout(ctrlVTimerRef.current);
    ctrlVTimerRef.current = null;
    return true;
  }, []);
  // Ctrl+V presses whose paste event DID carry a picture and are waiting to
  // hear which program is in front. Each is still the shell's ^V until then.
  const ctrlVOwedRef = useRef<Set<{ settled: boolean }>>(new Set());
  /** Give the shell every ^V it is still owed — before anything else reaches it. */
  const flushCtrlV = useCallback(() => {
    if (takeCtrlV()) sendToShell(CTRL_V);
    for (const owed of ctrlVOwedRef.current) {
      if (owed.settled) continue;
      owed.settled = true;
      sendToShell(CTRL_V);
    }
    ctrlVOwedRef.current.clear();
  }, [takeCtrlV, sendToShell]);
  const armCtrlV = useCallback((repeat: boolean) => {
    // The owner pressed a key: a pending paste must not go (nor a Run's Enter)
    // in the moment before this press's ^V or picture reaches the shell.
    dropPendingPaste();
    // The press before this one got no paste event: its ^V goes first.
    if (takeCtrlV()) sendToShell(CTRL_V);
    ctrlVRepeatRef.current = repeat;
    ctrlVTimerRef.current = setTimeout(() => {
      ctrlVTimerRef.current = null;
      sendToShell(CTRL_V);
    }, CTRL_V_PASTE_WAIT_MS);
  }, [takeCtrlV, sendToShell, dropPendingPaste]);

  // May a pasted picture go to the program in front? The box says (the PTY
  // server's `foreground` answer, scripts/terminal-foreground.mjs). One
  // question on the wire at a time, and an answer is good for a moment: a held
  // Ctrl+V asks once, not once per repeat.
  const foregroundRef = useRef<{
    nextId: number;
    waiting: Map<number, (taker: PictureTaker) => void>;
    inFlight: { asked: Promise<PictureTaker>; generation: number } | null;
    last: { taker: PictureTaker; at: number; generation: number } | null;
  }>({ nextId: 1, waiting: new Map(), inFlight: null, last: null });
  const answerForeground = useCallback((id: unknown, taker: unknown) => {
    const state = foregroundRef.current;
    if (typeof id !== "number") return;
    const resolve = state.waiting.get(id);
    if (!resolve) return;
    state.waiting.delete(id);
    resolve(asPictureTaker(taker));
  }, []);
  const askForeground = useCallback((): Promise<PictureTaker> => {
    const state = foregroundRef.current;
    const generation = inputGenerationRef.current;
    if (state.last && state.last.generation === generation && performance.now() - state.last.at < FOREGROUND_REUSE_MS) {
      return Promise.resolve(state.last.taker);
    }
    if (state.inFlight?.generation === generation) return state.inFlight.asked;
    const ws = wsRef.current;
    if (!ws || ws.readyState !== WebSocket.OPEN) return Promise.resolve(null);
    const id = state.nextId++;
    const asked = new Promise<PictureTaker>((resolve) => {
      // A server that predates the question never answers it: no, the same
      // answer as for a program that is not one to give a picture to.
      const timer = setTimeout(() => { state.waiting.delete(id); resolve(null); }, FOREGROUND_WAIT_MS);
      state.waiting.set(id, (taker) => { clearTimeout(timer); resolve(taker); });
    }).then((taker) => {
      if (state.inFlight?.asked === asked) state.inFlight = null;
      // Filed under what had been typed when it was ASKED: input sent while
      // the question was out makes it a miss for whoever asks next.
      state.last = { taker, at: performance.now(), generation };
      return taker;
    });
    state.inFlight = { asked, generation };
    ws.send(JSON.stringify({ type: "foreground", id }));
    return asked;
  }, []);
  // The same answer says whether closing this window would end something: a
  // shell at an empty prompt has nothing in it, a shell that has ended neither.
  useUnsavedGuard(containerRef, async () => {
    if (statusRef.current === "exited" || statusRef.current === "gone") return null;
    const generation = inputGenerationRef.current;
    // Anything sent while the question was out may have started something since.
    if ((await askForeground()) !== "shell" || inputGenerationRef.current !== generation) return "program";
    return unsentRef.current || unsentSessions.has(sessionRef.current ?? "") ? "prompt" : null;
  });

  /** A picture paste is on its way to the box: a second one waits its turn by not starting. */
  const pasteBusyRef = useRef(false);
  /** The box said this user's Terminal cannot be given pictures (a non-owner's shell). */
  const ownerOnlyRef = useRef(false);

  /**
   * Paste pictures: each is saved on the box and its path is what the
   * terminal pastes (src/lib/terminal-paste.ts) — AS A PASTE, which is what
   * makes Claude Code attach the file instead of reading a path somebody
   * typed. To Claude Code the markers are sent outright: it always reads
   * pastes as pastes, while xterm's own idea of the mode is lost by a
   * reattach whose replay no longer holds the program's start-up. Anything
   * else gets xterm's paste, marked only if the program asked.
   * All or nothing: a paste that lost one of its pictures pastes none.
   * `viaCtrlV`: the shell's key brought it, so a refusal that is about WHO is
   * asking gives the shell its ^V back instead of leaving the key dead.
   */
  const pasteImages = useCallback(async (term: XTerm, images: Blob[], opts: { taker?: PictureTaker; viaCtrlV?: boolean } = {}) => {
    if (pasteBusyRef.current) return;
    pasteBusyRef.current = true;
    try {
      showNotice(trRef.current("terminal.imageUploading", "Pasting the picture…"), false, true);
      const taker = opts.taker !== undefined ? opts.taker : await askForeground();
      const paths: string[] = [];
      for (const image of images.slice(0, MAX_PASTED_IMAGES)) {
        const result = await uploadPastedImage(image);
        if (!result.ok) {
          if (result.code === "owner_only") {
            ownerOnlyRef.current = true;
            if (opts.viaCtrlV) sendToShell(CTRL_V);
          }
          showNotice(pasteRefusalText(result.code, trRef.current), true);
          return;
        }
        paths.push(result.path);
      }
      if (!mountedRef.current || termRef.current !== term) return;
      const ws = wsRef.current;
      if (!ws || ws.readyState !== WebSocket.OPEN) {
        // xterm would take the paste and the closed socket would drop it.
        showNotice(trRef.current("terminal.imageNoShell", "The shell is not connected, so the picture was not pasted."), true);
        return;
      }
      const text = paths.join(" ");
      if (taker === "claude") sendToShell(bracketedPaste(text));
      else term.paste(text);
      clearNotice();
    } finally {
      pasteBusyRef.current = false;
    }
  }, [showNotice, clearNotice, askForeground, sendToShell]);

  /**
   * A plain Ctrl+V whose paste event carried a picture: the picture, where
   * the program in front takes one — Claude Code, a shell at its prompt —
   * and the shell's ^V everywhere else. Bracketed-paste mode cannot make that
   * cut: vim and nano turn it on too, and Ctrl+V there is block select and
   * next page, so the box is asked, which can see what is reading the
   * terminal. Until it answers, the press is still a ^V owed to the shell,
   * and the next key typed takes it first.
   */
  const pictureOrCtrlV = useCallback(async (term: XTerm, images: Blob[], repeat: boolean) => {
    if (ownerOnlyRef.current) { sendToShell(CTRL_V); return; }
    const owed = { settled: false };
    ctrlVOwedRef.current.add(owed);
    const taker = await askForeground();
    if (owed.settled) return;
    owed.settled = true;
    ctrlVOwedRef.current.delete(owed);
    if (!taker) { sendToShell(CTRL_V); return; }
    // The picture is already going in (a held key, an impatient second press).
    if (repeat || pasteBusyRef.current) return;
    await pasteImages(term, images, { taker, viaCtrlV: true });
  }, [askForeground, pasteImages, sendToShell]);

  /** Copy text; say so unless `quiet` (copy-on-select, the copy key), and always say when it failed. */
  const copyAndTell = useCallback((text: string, quiet = false) => {
    if (!text) return;
    void copyToClipboard(text).then((ok) => {
      if (ok && quiet) return;
      showNotice(
        ok ? trRef.current("terminal.copied", "Copied to clipboard")
          : trRef.current("terminal.copyFailed", "The browser refused the clipboard — select the text and press {keys}", { keys: shortcutLabel("copy", IS_MAC) }),
        !ok,
      );
    });
  }, [showNotice]);

  // One fit per frame, however many things asked for it. A panel that is not
  // on screen has no size to fit to and is fitted when it comes back. One
  // whose window is mid-glide is fitted when the glide ends.
  const scheduleFit = useCallback(() => {
    if (fitFrameRef.current !== null || typeof requestAnimationFrame !== "function") return;
    fitFrameRef.current = requestAnimationFrame(() => {
      fitFrameRef.current = null;
      if (resizeTransitionsRef.current?.running()) {
        fitHeldRef.current = true;
        return;
      }
      fitHeldRef.current = false;
      const el = containerRef.current;
      if (!el || el.clientWidth === 0 || el.clientHeight === 0) return;
      try { fitAddonRef.current?.fit(); } catch { /* not open yet */ }
    });
  }, []);

  // ── Renderer ──────────────────────────────────────────────────────────
  // Keep the WebGL cell as wide as the face (cellSnapSpacing); back to none
  // on the DOM renderer. Asked again whenever the face, its size, the pixel
  // ratio or the renderer changes.
  const snapCells = useCallback(() => {
    const term = termRef.current;
    if (!term) return;
    let spacing = 0;
    if (webglRef.current) {
      const advance = measureAdvance(String(term.options.fontFamily ?? ""), Number(term.options.fontSize ?? 0));
      spacing = advance === null ? 0 : cellSnapSpacing(advance, window.devicePixelRatio || 1);
    }
    if ((term.options.letterSpacing ?? 0) === spacing) return;
    try { term.options.letterSpacing = spacing; } catch { return; }
    scheduleFit();
  }, [scheduleFit]);

  const releaseWebgl = useCallback(() => {
    const addon = webglRef.current;
    webglRef.current = null;
    if (!addon) return;
    try { addon.dispose(); } catch { /* already gone with its context */ }
    snapCells();
    scheduleFit();
  }, [scheduleFit, snapCells]);

  const ensureWebgl = useCallback(async () => {
    const term = termRef.current;
    if (!term || !activeRef.current || webglRef.current || webglLoadingRef.current) return;
    if (typeof window === "undefined" || typeof window.WebGL2RenderingContext === "undefined") return;
    webglLoadingRef.current = true;
    try {
      const { WebglAddon } = await import("@xterm/addon-webgl");
      if (termRef.current !== term || !activeRef.current || !mountedRef.current) return;
      // `preserveDrawingBuffer`: without it a WebGL canvas reads back empty
      // once the frame has been shown, and the Screenshot app's capture of a
      // terminal window would be a blank rectangle (TASK-1475).
      const addon = new WebglAddon(true);
      // A lost context (the GPU reset, too many contexts on the page) hands
      // the terminal back to the DOM renderer; the next time this tab comes
      // to the front it asks for WebGL again.
      addon.onContextLoss(() => {
        if (webglRef.current === addon) webglRef.current = null;
        try { addon.dispose(); } catch { /* already gone */ }
        snapCells();
      });
      term.loadAddon(addon);
      webglRef.current = addon;
      snapCells();
      scheduleFit();
    } catch {
      // No WebGL2 here, or the addon would not start: the DOM renderer stays.
      webglRef.current = null;
    } finally {
      webglLoadingRef.current = false;
    }
  }, [scheduleFit, snapCells]);

  // `connect()` raises the lock on entry and only `onopen`/`onclose` lower it
  // again, so ANY throw before the socket handlers are installed strands it:
  // a ChunkLoadError from the three dynamic imports below when an in-app update
  // replaced the build under an already-open tab, an xterm constructor that
  // fails, the WebSocket constructor itself. With the lock raised every later
  // attempt — the 3 s reconnect and the Reconnect button alike — returns at the
  // guard, silently, as an unhandled rejection, and the window sits on
  // "Connecting to terminal server…" until it is closed and reopened.
  const releaseAfterFailedConnect = useCallback((err: unknown) => {
    connectLockRef.current = false;
    if (!mountedRef.current) return;
    updateStatus("error");
    const reason = err instanceof Error ? err.message : String(err);
    termRef.current?.writeln(`\r\n\x1b[31mError: could not start the terminal — ${reason}\x1b[0m`);
  }, [updateStatus]);

  /** Everything that lives as long as the xterm instance, wired once after it opens. */
  const wireTerminal = useCallback((term: XTerm, el: HTMLElement) => {
    const cleanup = terminalCleanupRef.current;
    // xterm's own resize (a fit that changed the grid) is what the PTY hears —
    // at once, then at most once per PTY_RESIZE_INTERVAL_MS while the grid
    // keeps changing, the latest size last (see the constant). A socket that
    // is not open drops it, as before: `onopen` sends the grid's size anyway.
    // (A window GLIDING to a new size changes the grid once, at its end: see
    // `watchResizeTransitions` below.)
    let resizeTimer: ReturnType<typeof setTimeout> | null = null;
    let resizePending: { cols: number; rows: number } | null = null;
    let resizeSentAt = -Infinity;
    const sendResize = () => {
      resizeTimer = null;
      const size = resizePending;
      resizePending = null;
      const ws = wsRef.current;
      if (!size || !ws || ws.readyState !== WebSocket.OPEN) return;
      ws.send(JSON.stringify({ type: "resize", cols: size.cols, rows: size.rows }));
      resizeSentAt = monotonicNow();
    };
    const resizeSub = term.onResize?.(({ cols, rows }) => {
      resizePending = { cols, rows };
      // A send is already due: it takes this size with it.
      if (resizeTimer !== null) return;
      // On the MONOTONIC clock: the box has no RTC and NTP steps its wall
      // clock, backwards too. Measured by Date.now(), a step back of an hour
      // made this wait an hour — the pending size held in a timer, every later
      // resize joining it, and a full-screen program drawing at the wrong size
      // all that time.
      const wait = resizeSentAt + PTY_RESIZE_INTERVAL_MS - monotonicNow();
      if (wait <= 0) sendResize();
      else resizeTimer = setTimeout(sendResize, wait);
    });
    if (resizeSub) cleanup.push(() => resizeSub.dispose());
    cleanup.push(() => {
      if (resizeTimer !== null) clearTimeout(resizeTimer);
      resizeTimer = null;
    });
    const bellSub = term.onBell?.(() => {
      if (settingsRef.current.bell !== "visual") return;
      setBellFlash((n) => n + 1);
      onBellRef.current?.();
    });
    if (bellSub) cleanup.push(() => bellSub.dispose());
    if (typeof ResizeObserver === "function") {
      const ro = new ResizeObserver(() => scheduleFit());
      ro.observe(el);
      cleanup.push(() => ro.disconnect());
    }
    // Held through a glide of the window, fitted once at its end — which is
    // also the one size the PTY hears for it.
    const transitions = watchResizeTransitions(el, () => {
      if (fitHeldRef.current) scheduleFit();
    });
    resizeTransitionsRef.current = transitions;
    cleanup.push(() => {
      transitions.dispose();
      if (resizeTransitionsRef.current === transitions) resizeTransitionsRef.current = null;
    });
    // A move to a screen with another pixel ratio (or a browser zoom) changes
    // the cell's size in CSS pixels without changing the element's.
    if (typeof window.matchMedia === "function") {
      let query: MediaQueryList | null = null;
      const onRatio = () => { snapCells(); scheduleFit(); listen(); };
      const listen = () => {
        query?.removeEventListener?.("change", onRatio);
        query = window.matchMedia(`(resolution: ${window.devicePixelRatio || 1}dppx)`);
        query?.addEventListener?.("change", onRatio);
      };
      listen();
      cleanup.push(() => query?.removeEventListener?.("change", onRatio));
    }
    // Pictures. On the CAPTURE phase of the element xterm lives in, so this
    // runs before xterm's own paste listeners (its hidden input and its root,
    // both bubbling), which read text/plain and nothing else.
    const onPaste = (ev: ClipboardEvent) => {
      const images = pastedImageFiles(ev.clipboardData);
      if (takeCtrlV()) {
        // The paste a plain Ctrl+V produced. That key is the shell's: it is
        // never a paste of TEXT (that is Ctrl+Shift+V), so the browser's and
        // xterm's handling both stop here. A picture goes in when the program
        // in front takes one — Claude Code, a shell's prompt — and every
        // other time the shell gets the ^V it was always given.
        ev.preventDefault();
        ev.stopPropagation();
        if (images.length > 0) void pictureOrCtrlV(term, images, ctrlVRepeatRef.current);
        else sendToShell(CTRL_V);
        return;
      }
      // A paste asked for as one: Ctrl+Shift+V, ⌘V, a middle click, the
      // browser's own menu. Text is xterm's to paste, as it always was.
      if (pastedText(ev.clipboardData)) return;
      if (images.length > 0) {
        ev.preventDefault();
        ev.stopPropagation();
        void pasteImages(term, images);
        return;
      }
      // Nothing the event will show us. On Ctrl+Shift+V that is what a
      // picture looks like — the browser pastes "as plain text" there and
      // strips everything else — so name the key that does carry one, rather
      // than send the shell an empty paste and say nothing.
      if (!IS_MAC && (ev.clipboardData?.types?.length ?? 0) === 0) {
        ev.preventDefault();
        ev.stopPropagation();
        showNotice(trRef.current("terminal.imagePasteHint", "No text to paste. To paste a picture, press {keys}", { keys: "Ctrl+V" }));
      }
    };
    el.addEventListener("paste", onPaste, true);
    cleanup.push(() => {
      el.removeEventListener("paste", onPaste, true);
      takeCtrlV();
      // Nothing is owed to a terminal that is gone.
      for (const owed of ctrlVOwedRef.current) owed.settled = true;
      ctrlVOwedRef.current.clear();
    });
    if (typeof term.hasSelection === "function") {
      cleanup.push(installTouchSelection(el, term, (x, y) => {
        if (settingsRef.current.copyOnSelect) copyAndTell(term.getSelection(), true);
        setMenu({ x: clampMenuX(x), y: clampMenuY(y), hasSelection: true });
      }));
    }
  }, [scheduleFit, snapCells, copyAndTell, takeCtrlV, pasteImages, pictureOrCtrlV, sendToShell, showNotice]);

  const connect = useCallback(async () => {
    if (!mountedRef.current || !containerRef.current) return;
    if (connectLockRef.current) return;
    connectLockRef.current = true;

    const { Terminal, FitAddon, WebLinksAddon, Unicode11Addon } = await loadXtermModules();
    // Unmounted while the modules loaded: nothing to draw into, and the
    // lock goes back so a remount can connect.
    if (!mountedRef.current || !containerRef.current) { connectLockRef.current = false; return; }

    // Create terminal instance once
    if (!termRef.current) {
      // The owner's settings, then their face — each waited for, boundedly,
      // before the first cell is drawn, or xterm would size its grid on the
      // fallback face and every glyph would land off its cell once the real
      // one arrived.
      await withTimeout(loadTerminalSettings(), FONT_WAIT_MS);
      const initial = getTerminalSettings();
      const face = terminalFontFor(initial.font);
      const fontLate = await loadTerminalFont(face, initial.fontSize);
      if (!mountedRef.current || !containerRef.current) { connectLockRef.current = false; return; }
      // The desktop's theme may have changed during the waits, with no terminal here to hear it.
      const current = { ...initial, theme: getTerminalSettings().theme };
      const term = new Terminal({
        ...liveOptions(current),
        // The look every terminal shares (src/lib/xterm-setup.ts).
        ...XTERM_LOOK,
        macOptionIsMeta: true,
        // A right click on a word selects it, so "right click, Copy" works
        // on a word without dragging first.
        rightClickSelectsWord: true,
      });
      appliedSettingsRef.current = current;

      const fitAddon = new FitAddon();
      term.loadAddon(fitAddon);
      term.loadAddon(new WebLinksAddon());
      // Widths are decided as text is written, so before anything is.
      if (Unicode11Addon) {
        try {
          term.loadAddon(new Unicode11Addon());
          term.unicode.activeVersion = "11";
        } catch {
          // xterm's own Unicode 6 tables: emoji may count as one cell.
        }
      }
      if (!mountedRef.current || !containerRef.current) { term.dispose(); connectLockRef.current = false; return; }

      // The keys the terminal answers itself (src/lib/terminal-keys.ts); every
      // other key is the shell's.
      term.attachCustomKeyEventHandler((ev: KeyboardEvent) => {
        // An Escape while the right-click menu is open is for the menu. xterm
        // sees the key before the document does, so without this the menu
        // closed AND the shell got \x1b — which aborts a running claude-ds
        // turn, or leaves insert mode in vim.
        if (menuOpenRef.current && ev.key === "Escape") {
          if (ev.type === "keydown") setMenu(null);
          return false;
        }
        // The shell is gone and the socket with it: Enter is the offer the
        // status bar makes, and there is nothing else for the key to reach.
        if ((statusRef.current === "exited" || statusRef.current === "gone") && ev.key === "Enter") {
          if (ev.type === "keydown") reconnectRef.current();
          return false;
        }
        // Plain Ctrl+V: let the BROWSER have it, so its paste event shows what
        // the clipboard holds — it is the only key that carries a picture
        // there (terminal-keys.ts). The paste listener then hands the shell
        // its ^V, or pastes the picture where the program in front takes
        // one; the timer is for a browser that fires no paste event at all.
        if (!IS_MAC && isPlainCtrlV(ev)) {
          if (ev.type === "keydown") armCtrlV(ev.repeat === true);
          return false;
        }
        // Any other key: a ^V still owed goes first, in the order it was typed.
        if (ev.type === "keydown" && !MODIFIER_KEYS.has(ev.key)) flushCtrlV();
        const action = terminalShortcut(ev, IS_MAC);
        if (!action) return true;
        // Paste is the browser's own: its paste event on xterm's hidden input
        // is the one clipboard read plain HTTP allows, and xterm turns it
        // into a bracketed paste. So the key is only kept from the shell.
        if (action === "paste") return false;
        if (action === "copy") {
          if (ev.type === "keydown") {
            ev.preventDefault();
            const sel = term.getSelection();
            if (sel) copyAndTell(sel, true);
          }
          return false;
        }
        const tabs = onTabActionRef.current;
        if (!tabs) return true;
        if (ev.type === "keydown") {
          ev.preventDefault();
          tabs(action);
        }
        return false;
      });

      termRef.current = term;
      fitAddonRef.current = fitAddon;
      // The wait ran out before the face was in: the grid was measured on
      // the fallback, so it is measured again when the real one lands —
      // for this terminal only, and only while it is still on screen.
      if (fontLate.late && fontLate.loading) {
        void fontLate.loading.then((loaded) => {
          if (!loaded || !mountedRef.current || termRef.current !== term) return;
          refitForFont(term, fitAddon, face.family);
          snapCells();
        });
      }

      term.open(containerRef.current!);
      wireTerminal(term, containerRef.current!);
      fitAddon.fit();
      void ensureWebgl();
    }

    const term = termRef.current!;

    term.writeln(`\x1b[2m\x1b[36m${trRef.current("terminal.connectingToServer", "Connecting to terminal server…")}\x1b[0m`);

    // Clean up previous connection
    inputDisposableRef.current?.dispose();
    inputDisposableRef.current = null;
    if (wsRef.current) {
      wsRef.current.onclose = null;
      wsRef.current.onmessage = null;
      wsRef.current.onerror = null;
      wsRef.current.close(1000);
      wsRef.current = null;
    }

    // The shell and folder a new shell starts in, when the owner chose them.
    // The server checks both (/etc/shells, an existing directory) and says
    // what it started instead of a refused one.
    const { shell, cwd } = settingsRef.current;
    const query = new URLSearchParams();
    if (shell) query.set("shell", shell);
    if (cwd) query.set("cwd", cwd);
    // A device session: the one this terminal was showing, or a new one.
    if (persistRef.current) query.set("session", sessionRef.current ?? "new");
    const queryString = query.toString();
    const connectUrl = queryString ? `${wsUrl}?${queryString}` : wsUrl;

    // The session changed while the modules above loaded: the page is on its
    // way to the new one, so no shell is opened from this one.
    if (sessionLeftRef.current) { connectLockRef.current = false; return; }

    let ws: WebSocket;
    try {
      ws = new WebSocket(connectUrl);
    } catch (err) {
      // The lock is released by `onopen` and `onclose`, and a constructor that
      // throws reaches neither. Left raised it made the Reconnect button a
      // no-op (the 3 s auto-reconnect is scheduled inside `onclose`, which this
      // path never reaches, so the button is the whole of the recovery) and the
      // window could not be revived without being closed and reopened —
      // TASK-712's sibling call site.
      //
      // The reason, not a guess: what throws here is the BROWSER refusing the
      // url — mixed content, or a CSP `connect-src` block — and the old text
      // sent the owner after a PTY server that is running fine.
      connectLockRef.current = false;
      if (!mountedRef.current) return;
      updateStatus("error");
      const reason = err instanceof Error ? err.message : String(err);
      term.writeln(`\r\n\x1b[31mError: the browser refused ${wsUrl} — ${reason}\x1b[0m`);
      return;
    }
    wsRef.current = ws;
    pendingCommandRef.current = initialCommandRef.current?.trim() || null;
    // One the last socket never delivered goes unsaid no more; this socket gets only a first one.
    dropPendingPaste();
    pendingPasteRef.current = pasteRef.current;
    pasteRef.current = null;
    // Called once the output in front of it has been drawn: one line goes as
    // typed, several only as ONE bracketed paste once the shell asked for that
    // mode — often with its first prompt, after other output — waited for,
    // boundedly. Nothing ends the line, and it goes once.
    const deliverPaste = () => {
      const pending = pendingPasteRef.current;
      if (pending === null || wsRef.current !== ws || ws.readyState !== WebSocket.OPEN) return;
      const text = commandForPrompt(pending);
      const runIt = pasteRunsRef.current;
      const oneLine = !runIt && text !== null && !/[\n\t]/.test(text);
      if (text !== null && !oneLine && !term.modes.bracketedPasteMode) {
        pasteTimerRef.current ??= setTimeout(() => {
          pasteTimerRef.current = null;
          if (pendingPasteRef.current !== null) dropPaste();
        }, PASTE_MODE_WAIT_MS);
        return;
      }
      if (text === null) { dropPaste(); return; }
      pendingPasteRef.current = null;
      if (pasteTimerRef.current) clearTimeout(pasteTimerRef.current);
      pasteTimerRef.current = null;
      noteInput(runIt ? "\r" : text);
      ws.send(JSON.stringify({ type: "input", data: oneLine ? text : bracketedPaste(text) }));
      // A Run's Enter, on its own: the paste is the shell's line, then it runs.
      if (runIt) ws.send(JSON.stringify({ type: "input", data: "\r" }));
    };
    const dropPaste = dropPendingPaste;
    updateStatus("connecting");

    ws.onopen = () => {
      connectLockRef.current = false;
      if (!mountedRef.current) { ws.close(); return; }
      updateStatus("connected");
      term.clear();
      if (activeRef.current && windowActiveRef.current) term.focus();

      // Send initial size; later changes go out from xterm's onResize.
      ws.send(JSON.stringify({ type: "resize", cols: term.cols, rows: term.rows }));

      // Forward terminal input → server
      inputDisposableRef.current = term.onData((data: string) => {
        if (ws.readyState === WebSocket.OPEN) {
          // xterm's own answers to the shell's queries come this way too: not typing.
          if (TERMINAL_REPLY_RE.test(data)) inputGenerationRef.current += 1;
          else { dropPendingPaste(); noteInput(data); }
          ws.send(JSON.stringify({ type: "input", data }));
        }
      });
    };

    ws.onmessage = (event: MessageEvent) => {
      try {
        const msg = JSON.parse(event.data);
        if (msg.type === "output" && typeof msg.data === "string") {
          if (pendingPasteRef.current !== null) term.write(msg.data, deliverPaste);
          else term.write(msg.data);
          const pending = pendingCommandRef.current;
          if (pending && ws.readyState === WebSocket.OPEN) {
            pendingCommandRef.current = null;
            // Its Enter sends what was typed before it too.
            noteInput(`${pending}\r`);
            ws.send(JSON.stringify({ type: "input", data: `${pending}\r` }));
          }
        } else if (msg.type === "foreground") {
          answerForeground(msg.id, msg.taker);
        } else if (msg.type === "attached") {
          // Back on the session this terminal was showing: its scrollback
          // follows as one replay, so the screen starts from nothing rather
          // than printing it twice after a dropped connection. The shell is
          // already running whatever it was given — nothing is typed into it.
          pendingCommandRef.current = null;
          pendingPasteRef.current = null;
          if (typeof msg.session === "string") {
            sessionRef.current = msg.session;
            onSessionRef.current?.(msg.session);
          }
          term.reset();
        } else if (msg.type === "gone") {
          // The session is not on the box any more: said, and left at that.
          // The next Enter or Reconnect starts a new shell; until then a
          // refresh says the same again rather than opening one silently.
          pendingCommandRef.current = null;
          pendingPasteRef.current = null;
          setUnsent(null);
          sessionRef.current = null;
          term.writeln(`\r\n\x1b[33m${trRef.current("terminal.sessionGone", "This terminal's session no longer exists on the box — it ended when the box restarted or after it was left unattended. Press Enter or Reconnect to start a new shell")}\x1b[0m`);
          updateStatus("gone");
        } else if (msg.type === "started") {
          if (persistRef.current && typeof msg.session === "string") {
            sessionRef.current = msg.session;
            onSessionRef.current?.(msg.session);
          }
          // The server could not honour a chosen shell or folder and started
          // the box's default instead: said once, dimmed, above the prompt.
          if (typeof msg.shellRefused === "string" && typeof msg.shell === "string") {
            term.writeln(`\x1b[2m${trRef.current("terminal.shellFallback", "{shell} is not a shell on this box — started {fallback} instead", { shell: msg.shellRefused, fallback: msg.shell })}\x1b[0m`);
          }
          if (typeof msg.cwdRefused === "string" && typeof msg.cwd === "string") {
            term.writeln(`\x1b[2m${trRef.current("terminal.cwdFallback", "{cwd} is not a folder on this box — started in {fallback}", { cwd: msg.cwdRefused, fallback: msg.cwd })}\x1b[0m`);
          }
        } else if (msg.type === "exit") {
          // The next Enter starts a new session; the tab keeps naming this one
          // until then, so a refresh still shows how it ended.
          setUnsent(null);
          sessionRef.current = null;
          term.writeln(`\r\n\x1b[33m[Process exited with code ${msg.code}]\x1b[0m`);
          term.writeln(`\x1b[2m${trRef.current("terminal.shellEnded", "The shell ended — press Enter or Reconnect to start a new one")}\x1b[0m`);
          updateStatus("exited");
        }
      } catch {}
    };

    ws.onerror = () => {
      if (!mountedRef.current) return;
      updateStatus("error");
      term.writeln(`\r\n\x1b[31mError: Cannot connect to ${wsUrl}\x1b[0m`);
      term.writeln("\x1b[2mTerminal server may not be running.\x1b[0m");
    };

    ws.onclose = (ev) => {
      connectLockRef.current = false;
      inputDisposableRef.current?.dispose();
      inputDisposableRef.current = null;

      if (!mountedRef.current) return;
      // The server closes the socket right after `exit`: that close is the
      // end of a shell the owner finished, not a disconnect — it used to be
      // reported as one and respawned a shell three seconds later, with the
      // window's own URL in the bar (sweep FT-4). A new shell is one Enter or
      // Reconnect away instead.
      if (statusRef.current === "exited" || statusRef.current === "gone") return;
      if (statusRef.current !== "error") {
        updateStatus("disconnected");
        if (ev.code !== 1000) {
          // The box cuts a lapsed session's socket and refuses its reconnect,
          // so a drop is also the moment to ask whether the session is over —
          // which takes the page to /login instead of retrying for ever.
          void confirmSessionStillValid();
          term.writeln(`\r\n\x1b[33m[${trRef.current("terminal.retrying", "Disconnected — will retry in 3s…")}]\x1b[0m`);
          reconnectTimerRef.current = setTimeout(() => {
            if (mountedRef.current) connect().catch(releaseAfterFailedConnect);
          }, 3000);
        }
      }
    };
  }, [wsUrl, updateStatus, releaseAfterFailedConnect, wireTerminal, ensureWebgl, snapCells, copyAndTell, armCtrlV, flushCtrlV, answerForeground, dropPendingPaste, noteInput, setUnsent]);

  useEffect(() => {
    mountedRef.current = true;
    connect().catch(releaseAfterFailedConnect);
    // The one list, filled in place by wireTerminal and never replaced.
    const terminalCleanup = terminalCleanupRef.current;

    return () => {
      mountedRef.current = false;
      if (reconnectTimerRef.current) clearTimeout(reconnectTimerRef.current);
      if (noticeTimerRef.current) clearTimeout(noticeTimerRef.current);
      if (pasteTimerRef.current) clearTimeout(pasteTimerRef.current);
      if (fitFrameRef.current !== null && typeof cancelAnimationFrame === "function") cancelAnimationFrame(fitFrameRef.current);
      inputDisposableRef.current?.dispose();
      for (const undo of terminalCleanup.splice(0)) {
        try { undo(); } catch { /* best effort */ }
      }
      if (wsRef.current) {
        wsRef.current.onclose = null;
        wsRef.current.close(1000, "component unmounted");
      }
      webglRef.current = null;
      if (termRef.current) {
        termRef.current.dispose();
        termRef.current = null;
      }
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // ── Session switch (TASK-1247) ────────────────────────────────────────
  // This page is leaving its session — its own Switch user, or a sign-in or
  // sign-out another tab announced (src/lib/session-switch.ts). The socket was
  // authorised ONCE, at upgrade, with the previous cookie, and the proxy never
  // looks again, so the shell behind it belongs to the previous session: it is
  // closed now rather than whenever the navigation gets round to it. A clean
  // close, and no 3 s retry — a retry would reach the new session from a page
  // that is being replaced. Ordinary drops keep their retry (see `onclose`).
  useEffect(() => {
    const leave = () => {
      sessionLeftRef.current = true;
      if (reconnectTimerRef.current) {
        clearTimeout(reconnectTimerRef.current);
        reconnectTimerRef.current = null;
      }
      inputDisposableRef.current?.dispose();
      inputDisposableRef.current = null;
      pendingCommandRef.current = null;
      const ws = wsRef.current;
      if (ws) {
        ws.onopen = null;
        ws.onclose = null;
        ws.onmessage = null;
        ws.onerror = null;
        try { ws.close(1000, "session switched"); } catch { /* already closed */ }
        wsRef.current = null;
        // A socket still opening held the connect lock; its handlers are gone,
        // so nothing else would lower it and Reconnect would be a no-op.
        connectLockRef.current = false;
      }
      if (mountedRef.current && statusRef.current !== "exited") updateStatus("disconnected");
    };
    window.addEventListener(SESSION_SWITCH_EVENT, leave);
    return () => window.removeEventListener(SESSION_SWITCH_EVENT, leave);
  }, [updateStatus]);

  // ── Settings, live ────────────────────────────────────────────────────
  useEffect(() => {
    settingsRef.current = settings;
    const term = termRef.current;
    const previous = appliedSettingsRef.current;
    if (!term || !previous || previous === settings) return;
    appliedSettingsRef.current = settings;
    const next = liveOptions(settings);
    try {
      term.options.theme = next.theme;
      term.options.fontSize = next.fontSize;
      term.options.lineHeight = next.lineHeight;
      term.options.cursorStyle = next.cursorStyle;
      term.options.cursorBlink = next.cursorBlink;
      term.options.scrollback = next.scrollback;
      term.options.minimumContrastRatio = next.minimumContrastRatio;
    } catch {
      return;
    }
    snapCells();
    scheduleFit();
    if (previous.font !== settings.font || previous.fontSize !== settings.fontSize) {
      // A shipped face is fetched before it is measured, like the first one was.
      const face = terminalFontFor(settings.font);
      const apply = () => {
        if (termRef.current !== term || !mountedRef.current) return;
        term.options.fontFamily = face.family;
        snapCells();
        scheduleFit();
      };
      if (face.face && typeof document !== "undefined" && "fonts" in document) {
        document.fonts.load(`${settings.fontSize}px "${face.face}"`).then(apply, apply);
      } else {
        apply();
      }
    }
  }, [settings, scheduleFit, snapCells]);

  // Focus terminal on any interaction with the container
  const handleContainerClick = useCallback(() => {
    termRef.current?.focus();
  }, []);

  // The tab that just came on screen takes the keyboard and the GPU; the one
  // that went behind gives its WebGL context back. Its container was
  // display:none a moment ago, so the fit is redone too — a focus into a
  // stale-sized terminal would put the cursor in the wrong place for a frame.
  useEffect(() => {
    activeRef.current = active;
    if (!active) {
      releaseWebgl();
      return;
    }
    try { fitAddonRef.current?.fit(); } catch {}
    termRef.current?.focus();
    void ensureWebgl();
  }, [active, ensureWebgl, releaseWebgl]);

  // Re-focus terminal when the window becomes visible/active
  useEffect(() => {
    const refocus = () => {
      if (!active || !windowActiveRef.current) return;
      if (termRef.current && statusRef.current === "connected") {
        termRef.current.focus();
      }
    };
    // Focus when tab becomes visible
    document.addEventListener("visibilitychange", refocus);
    // Focus when window receives focus
    window.addEventListener("focus", refocus);
    return () => {
      document.removeEventListener("visibilitychange", refocus);
      window.removeEventListener("focus", refocus);
    };
  }, [active]);

  // Copy on select, for a mouse: the selection is final when the button comes up.
  const handleMouseUp = useCallback((e: React.MouseEvent) => {
    if (e.button !== 0 || !settingsRef.current.copyOnSelect) return;
    const term = termRef.current;
    // xterm settles a double- or triple-click selection on this same event.
    setTimeout(() => {
      const sel = term?.getSelection();
      if (sel) copyAndTell(sel, true);
    }, 0);
  }, [copyAndTell]);

  // ── Right-click menu ──────────────────────────────────────────────────
  //
  // The browser's own menu has nothing useful for a terminal — no Copy over
  // plain HTTP, no Paste that reaches the shell — so it is replaced with the
  // things a terminal is actually asked for.
  const handleContextMenu = useCallback((e: React.MouseEvent) => {
    e.preventDefault();
    const term = termRef.current;
    setMenu({ x: clampMenuX(e.clientX), y: clampMenuY(e.clientY), hasSelection: Boolean(term?.getSelection()) });
  }, []);
  const menuRef = useRef<HTMLDivElement>(null);
  const closeMenu = useCallback(() => {
    setMenu(null);
    termRef.current?.focus();
  }, []);
  // A role="menu" must be enterable: the first item that can be used takes
  // focus when the menu opens (Shift+F10 and the Menu key open it too).
  useEffect(() => {
    if (!menu) return;
    menuRef.current?.querySelector<HTMLButtonElement>('button[role="menuitem"]:not([disabled])')?.focus();
  }, [menu]);
  const onMenuKeyDown = useCallback((e: React.KeyboardEvent) => {
    if (e.key === "Tab") { e.preventDefault(); closeMenu(); return; }
    if (e.key !== "ArrowDown" && e.key !== "ArrowUp" && e.key !== "Home" && e.key !== "End") return;
    e.preventDefault();
    const items = Array.from(menuRef.current?.querySelectorAll<HTMLButtonElement>('button[role="menuitem"]:not([disabled])') ?? []);
    if (items.length === 0) return;
    const current = items.indexOf(document.activeElement as HTMLButtonElement);
    const next = e.key === "Home" ? 0
      : e.key === "End" ? items.length - 1
      : e.key === "ArrowDown" ? (current + 1) % items.length
      : (current - 1 + items.length) % items.length;
    items[next].focus();
  }, [closeMenu]);
  useEffect(() => {
    if (!menu) return;
    const onKey = (ev: KeyboardEvent) => { if (ev.key === "Escape") closeMenu(); };
    const onPointer = (ev: PointerEvent) => {
      const target = ev.target as HTMLElement | null;
      if (!target?.closest("[data-terminal-menu]")) closeMenu();
    };
    document.addEventListener("keydown", onKey);
    document.addEventListener("pointerdown", onPointer);
    return () => {
      document.removeEventListener("keydown", onKey);
      document.removeEventListener("pointerdown", onPointer);
    };
  }, [menu, closeMenu]);
  const menuCopy = useCallback(() => {
    const sel = termRef.current?.getSelection();
    if (sel) copyAndTell(sel);
    closeMenu();
  }, [closeMenu, copyAndTell]);
  const menuCopyAll = useCallback(() => {
    const term = termRef.current;
    let text = "";
    try { text = term ? terminalBufferText(term) : ""; } catch { text = ""; }
    if (text) copyAndTell(text);
    closeMenu();
  }, [closeMenu, copyAndTell]);
  const menuPaste = useCallback(() => {
    closeMenu();
    const term = termRef.current;
    if (!term) return;
    void readClipboard().then(async (text) => {
      // Through xterm's own paste so bracketed-paste mode is honoured: a
      // multi-line paste into a shell that asked for it arrives as one
      // paste, not as lines run one by one.
      if (text) {
        term.paste(text);
      } else {
        // No text: a picture, where this origin may read one.
        const images = await readClipboardImages();
        if (images.length > 0) void pasteImages(term, images);
      }
      term.focus();
    });
  }, [closeMenu, pasteImages]);
  const menuSelectAll = useCallback(() => {
    termRef.current?.selectAll();
    closeMenu();
  }, [closeMenu]);
  const menuClear = useCallback(() => {
    termRef.current?.clear();
    closeMenu();
  }, [closeMenu]);
  const menuSettings = useCallback(() => {
    setMenu(null);
    onOpenSettings?.();
  }, [onOpenSettings]);

  // Fallback keyboard handler — copy/paste is handled at the xterm level
  const handleKeyDown = useCallback((e: React.KeyboardEvent) => {
    // The right-click menu is a child of this div in React's tree (a portal in
    // the DOM — see the note where it is rendered), and React bubbles a
    // synthetic event through a portal, so every key pressed in the menu
    // arrives here — and the test below ("the textarea is not focused") is
    // true precisely because focus is on a menu item. The menu was therefore
    // losing the keyboard to xterm on its first
    // keystroke and the key's bytes went to the shell: Escape as \x1b (which
    // aborts a running claude-ds turn — the very thing the xterm-level guard
    // above exists to prevent), ArrowDown as \x1b[B (a stray `[B` on the
    // prompt), Tab as a literal tab. While the menu is open the keyboard is
    // the menu's.
    if (menuOpenRef.current) return;
    // If xterm's textarea doesn't have focus, forward key to PTY directly
    const xtermTextarea = containerRef.current?.querySelector("textarea.xterm-helper-textarea");
    if (xtermTextarea && document.activeElement !== xtermTextarea) {
      // Try to focus xterm first
      termRef.current?.focus();
      if (statusRef.current === "exited" || statusRef.current === "gone") {
        if (e.key === "Enter") { e.preventDefault(); reconnectRef.current(); }
        return;
      }
      // A terminal shortcut is never the shell's, focused or not.
      if (terminalShortcut(e, IS_MAC)) return;
      // Map key to terminal data and send directly
      const ws = wsRef.current;
      if (!ws || ws.readyState !== WebSocket.OPEN) return;
      let data = "";
      if (e.key === "Enter") data = "\r";
      else if (e.key === "Backspace") data = "\x7f";
      else if (e.key === "Tab") data = "\t";
      else if (e.key === "Escape") data = "\x1b";
      else if (e.key === "ArrowUp") data = "\x1b[A";
      else if (e.key === "ArrowDown") data = "\x1b[B";
      else if (e.key === "ArrowRight") data = "\x1b[C";
      else if (e.key === "ArrowLeft") data = "\x1b[D";
      else if (e.key.length === 1 && !e.ctrlKey && !e.metaKey) data = e.key;
      else if (e.ctrlKey && e.key.length === 1) data = String.fromCharCode(e.key.toUpperCase().charCodeAt(0) - 64);
      if (data) {
        e.preventDefault();
        dropPendingPaste();
        noteInput(data);
        ws.send(JSON.stringify({ type: "input", data }));
      }
    }
  }, [dropPendingPaste, noteInput]);

  const theme = terminalThemeFor(settings.theme);
  const colors = theme.colors;
  const chrome = chromeFor(theme.tone);
  const light = theme.tone === "light";

  const statusDot = {
    connecting: "bg-yellow-400 motion-safe:animate-pulse",
    connected: "bg-green-400",
    disconnected: "bg-gray-500",
    error: "bg-red-400",
    exited: "bg-gray-500",
    gone: "bg-amber-400",
  }[status];

  const statusLabel = {
    connecting: tr("terminal.connecting", "Connecting…"),
    connected: tr("terminal.connected", "Connected"),
    disconnected: tr("terminal.disconnected", "Disconnected"),
    error: tr("terminal.error", "Error"),
    // A state word, like the other four: the instruction is printed in the
    // scrollback where Enter is the next keystroke, and the button it names
    // is the next thing in this row.
    exited: tr("terminal.exited", "Shell ended"),
    gone: tr("terminal.sessionGoneStatus", "Session no longer exists"),
  }[status];

  const handleReconnect = useCallback(() => {
    sessionLeftRef.current = false;
    if (reconnectTimerRef.current) clearTimeout(reconnectTimerRef.current);
    if (wsRef.current) {
      wsRef.current.onclose = null;
      wsRef.current.close(1000);
    }
    connect().catch(releaseAfterFailedConnect);
  }, [connect, releaseAfterFailedConnect]);
  useEffect(() => { reconnectRef.current = handleReconnect; }, [handleReconnect]);

  const pasteKeys = shortcutLabel("paste", IS_MAC);

  return (
    <div
      className="flex flex-col h-full"
      style={{ background: colors.background, color: colors.foreground }}
      data-terminal-theme={theme.id}
      onKeyDown={handleKeyDown}
    >
      {/* Status bar — only shown when disconnected/error */}
      {status !== "connected" && (
        <div
          className="flex items-center gap-2 px-3 py-1.5 border-b shrink-0"
          style={{
            background: light ? "rgba(0,0,0,0.035)" : "rgba(255,255,255,0.035)",
            borderColor: chrome.hairline,
          }}
        >
          <span className={`w-2 h-2 rounded-full shrink-0 ${statusDot}`} />
          <span className="shrink-0 text-xs font-mono" style={{ opacity: 0.72 }}>
            {statusLabel}
          </span>
          {/* The socket's address is a diagnostic for a connection that
              failed; a shell the owner ended has nothing to diagnose. */}
          {status !== "exited" && status !== "gone" && (
            <span className="text-xs font-mono ml-1 min-w-0 truncate" style={{ opacity: 0.45 }}>
              — {wsUrl}
            </span>
          )}
          <div className="flex-1" />
          <button
            type="button"
            onClick={handleReconnect}
            className="shrink-0 whitespace-nowrap text-xs px-2.5 py-0.5 rounded-md transition-colors font-medium cursor-pointer bg-[rgba(249,115,22,0.14)] hover:bg-[rgba(249,115,22,0.24)] border border-[rgba(249,115,22,0.35)]"
            style={{ color: light ? "#c2410c" : "var(--coral-bright)" }}
          >
            {tr("terminal.reconnect", "Reconnect")}
          </button>
        </div>
      )}

      {/* The terminal. The padding is on this frame, not on the element
          xterm measures: FitAddon reads its parent's border-box height, so
          padding there made the grid one row taller than the space it had
          and the bottom row was cut through. */}
      <div
        className="relative flex-1 min-h-0"
        style={{ padding: "6px 2px 4px 8px", background: colors.background }}
        onContextMenu={handleContextMenu}
        onMouseUp={handleMouseUp}
      >
        <div
          ref={containerRef}
          tabIndex={0}
          data-testid="terminal-surface"
          className="h-full w-full overflow-hidden outline-none"
          onClick={handleContainerClick}
          onFocus={handleContainerClick}
        />
        {bellFlash > 0 && (
          <div
            key={bellFlash}
            aria-hidden="true"
            data-testid="terminal-bell-flash"
            className="terminal-bell-flash pointer-events-none absolute inset-0"
            style={{ background: colors.foreground }}
          />
        )}
        <div aria-live="polite" className="pointer-events-none absolute right-3 bottom-3 flex justify-end">
          {notice && (
            <span
              key={notice.id}
              data-testid="terminal-notice"
              className="terminal-notice rounded-lg px-2.5 py-1 text-xs font-medium shadow-lg border"
              style={{
                background: "var(--bg-elevated)",
                borderColor: "var(--border-subtle)",
                color: notice.error ? "#fca5a5" : "var(--text-primary)",
              }}
            >
              {notice.text}
            </span>
          )}
        </div>
      </div>

      {/* On the body, not in the window: a window is its own stacking
          context, so no z-index INSIDE it can reach above the shelf or the
          docked chat — the menu's 99999 was measured against the window's
          siblings and painted under the shelf's 10000 (sweep FT-2). Keys
          still bubble here through React's tree, so the guards above hold.
          Drawn as the desktop's other context menus are (Files, the desktop
          icons): the elevated surface, the subtle border, a blur. */}
      {menu && createPortal(
        <div
          ref={menuRef}
          role="menu"
          data-desk-part="menu"
          aria-label={tr("terminal.menuLabel", "Terminal")}
          data-terminal-menu
          data-testid="terminal-context-menu"
          className="fixed min-w-[220px] py-1.5 rounded-xl shadow-2xl border border-[var(--border-subtle)] text-sm text-[var(--text-primary)]"
          style={{ left: menu.x, top: menu.y, zIndex: DESKTOP_LAYERS.menu, background: "var(--bg-elevated)", backdropFilter: "blur(16px)" }}
          onKeyDown={onMenuKeyDown}
        >
          <button type="button" role="menuitem" data-testid="terminal-menu-copy" disabled={!menu.hasSelection} onClick={menuCopy} className={MENU_ITEM}>
            <DeskGlyph><span className="material-symbols-rounded" style={{ fontSize: 17 }} aria-hidden="true">content_copy</span></DeskGlyph>
            {tr("terminal.copy", "Copy")}
            <span className={MENU_KEYS}>{shortcutLabel("copy", IS_MAC)}</span>
          </button>
          <button
            type="button"
            role="menuitem"
            data-testid="terminal-menu-paste"
            disabled={!canReadClipboard}
            onClick={menuPaste}
            className={MENU_ITEM}
            title={canReadClipboard ? undefined : tr("terminal.pasteWith", "Paste with {keys}", { keys: pasteKeys })}
          >
            <DeskGlyph><span className="material-symbols-rounded" style={{ fontSize: 17 }} aria-hidden="true">content_paste</span></DeskGlyph>
            {tr("terminal.paste", "Paste")}
            <span className={MENU_KEYS}>{pasteKeys}</span>
          </button>
          <button type="button" role="menuitem" data-testid="terminal-menu-copy-all" onClick={menuCopyAll} className={MENU_ITEM}>
            <DeskGlyph><span className="material-symbols-rounded" style={{ fontSize: 17 }} aria-hidden="true">file_copy</span></DeskGlyph>
            {tr("terminal.copyAll", "Copy all")}
          </button>
          <button type="button" role="menuitem" data-testid="terminal-menu-select-all" onClick={menuSelectAll} className={MENU_ITEM}>
            <DeskGlyph><span className="material-symbols-rounded" style={{ fontSize: 17 }} aria-hidden="true">select_all</span></DeskGlyph>
            {tr("terminal.selectAll", "Select all")}
          </button>
          <div role="separator" className="my-1 border-t border-[var(--border-subtle)]" />
          <button type="button" role="menuitem" data-testid="terminal-menu-clear" onClick={menuClear} className={MENU_ITEM}>
            <DeskGlyph><span className="material-symbols-rounded" style={{ fontSize: 17 }} aria-hidden="true">cleaning_services</span></DeskGlyph>
            {tr("terminal.clear", "Clear")}
          </button>
          {onOpenSettings && (
            <>
              <div role="separator" className="my-1 border-t border-[var(--border-subtle)]" />
              <button type="button" role="menuitem" data-testid="terminal-menu-settings" onClick={menuSettings} className={MENU_ITEM}>
                <DeskGlyph><span className="material-symbols-rounded" style={{ fontSize: 17 }} aria-hidden="true">settings</span></DeskGlyph>
                {tr("terminal.settingsMenu", "Terminal settings…")}
              </button>
            </>
          )}
        </div>,
        document.body,
      )}
    </div>
  );
}

/** Keep the menu inside the viewport — and above the shelf, not merely inside the screen. */
function clampMenuX(x: number): number {
  return Math.min(x, Math.max(0, window.innerWidth - MENU_W));
}
function clampMenuY(y: number): number {
  // A menu opened in the lower rows of a window that reaches the shelf put
  // Clear behind it, and the shelf took the click (sweep FT-2).
  return Math.min(y, Math.max(0, window.innerHeight - shelfHeight() - MENU_H));
}

/** Why a pasted picture did not go in, in the owner's language. */
function pasteRefusalText(
  code: Extract<PasteUpload, { ok: false }>["code"],
  say: (key: string, english: string, params?: Record<string, string | number>) => string,
): string {
  switch (code) {
    case "too_large":
      return say("terminal.imageTooLarge", "That picture is too large to paste here (the limit is {limit} MB).", {
        limit: Math.floor(TERMINAL_PASTE_MAX_BYTES / (1024 * 1024)),
      });
    case "not_an_image":
      return say("terminal.imageUnsupported", "Only PNG, JPEG, GIF and WebP pictures can be pasted here.");
    case "owner_only":
      return say("terminal.imageOwnerOnly", "Pictures can be pasted in the owner's Terminal only.");
    case "disk_full":
      return say("terminal.imageDiskFull", "The box has no room left to save the picture.");
    default:
      return say("terminal.imageFailed", "The picture could not be pasted. Try again.");
  }
}

const MENU_ITEM = "w-full flex items-center gap-2.5 px-3 py-2 text-sm text-left transition-colors cursor-pointer bg-transparent border-none text-inherit hover:bg-white/[0.06] focus-visible:bg-white/[0.08] focus-visible:outline-none disabled:opacity-40 disabled:hover:bg-transparent disabled:cursor-default";
const MENU_KEYS = "ml-auto pl-4 text-[11px] text-[var(--text-muted)] font-mono";

/** next/dynamic renders this inside the page's provider, so it can be translated. */
function TerminalLoading() {
  const tr = useTr();
  const colors = terminalThemeFor(getTerminalSettings().theme).colors;
  return (
    <div
      className="h-full flex flex-col items-center justify-center gap-3"
      style={{ background: colors.background }}
    >
      <div
        className="w-8 h-8 rounded-full border-2 border-t-transparent motion-safe:animate-spin"
        style={{ borderColor: "var(--coral-bright)", borderTopColor: "transparent" }}
      />
      <span className="text-sm font-mono" style={{ color: colors.foreground, opacity: 0.5 }}>
        {tr("terminal.loading", "Loading terminal…")}
      </span>
    </div>
  );
}

const TerminalApp = dynamic(
  () => Promise.resolve(TerminalInner),
  {
    ssr: false,
    loading: TerminalLoading,
  }
);

export default TerminalApp;
