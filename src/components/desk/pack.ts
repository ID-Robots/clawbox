"use client";

/**
 * The desktop's look (see src/lib/desktop-style.ts): the icons, the menu keys
 * and the interaction sounds. Its stylesheets are the root layout's.
 */

import { newLook } from "@/lib/look";
import { setDesktopStylePack, setFirstDesktopStylePack, type DesktopStyleChoice, type DesktopStyleId } from "@/lib/desktop-style";
import { deskAppIcon, type FirstStyleId } from "./app-icons";
import { deskGlyph } from "./glyphs";
import { secondStyle } from "./styles";
import { spatialNext, typeAheadIndex, wrapIndex } from "./menu-keys";

type Cue = "open" | "press" | "close";

/**
 * Two or three short synthesised notes per direction, never a file: Keycap a
 * low key travel, Cutout two wooden taps, Drafting one 4 ms tick. Off until
 * asked for; a browser plays nothing before the first press anyway.
 */
const SOUNDS: Record<FirstStyleId, Record<Cue, ReadonlyArray<{ at: number; hz: number; to?: number; ms: number; type: OscillatorType; gain: number }>>> = {
  keycap: {
    open: [{ at: 0, hz: 190, to: 120, ms: 38, type: "triangle", gain: 0.12 }],
    press: [{ at: 0, hz: 150, to: 70, ms: 30, type: "triangle", gain: 0.2 }, { at: 0.004, hz: 2100, to: 900, ms: 9, type: "square", gain: 0.018 }],
    close: [{ at: 0, hz: 110, to: 70, ms: 34, type: "triangle", gain: 0.1 }],
  },
  cutout: {
    open: [{ at: 0, hz: 392, ms: 55, type: "sine", gain: 0.09 }, { at: 0.055, hz: 587, ms: 70, type: "sine", gain: 0.08 }],
    press: [{ at: 0, hz: 587, ms: 60, type: "sine", gain: 0.12 }],
    close: [{ at: 0, hz: 392, to: 330, ms: 70, type: "sine", gain: 0.07 }],
  },
  drafting: {
    open: [{ at: 0, hz: 3200, ms: 4, type: "square", gain: 0.03 }],
    press: [{ at: 0, hz: 2400, ms: 5, type: "square", gain: 0.04 }],
    close: [{ at: 0, hz: 1800, ms: 4, type: "square", gain: 0.025 }],
  },
};

let audio: AudioContext | null = null;
let soundOn = false;
let current: DesktopStyleId | null = null;

export function setDeskSound(on: boolean): void {
  soundOn = on;
}

function play(cue: Cue): void {
  if (!soundOn || !current) return;
  audio ??= new AudioContext();
  const start = audio.currentTime + 0.002;
  for (const note of (secondStyle(current)?.sounds ?? SOUNDS[current as FirstStyleId])[cue]) {
    const osc = audio.createOscillator();
    const amp = audio.createGain();
    const t = start + note.at;
    const end = t + note.ms / 1000;
    osc.type = note.type;
    osc.frequency.setValueAtTime(note.hz, t);
    if (note.to) osc.frequency.exponentialRampToValueAtTime(note.to, end);
    amp.gain.setValueAtTime(note.gain, t);
    amp.gain.exponentialRampToValueAtTime(0.0001, end + 0.02);
    osc.connect(amp).connect(audio.destination);
    osc.start(t);
    osc.stop(end + 0.03);
  }
}

/** Kept clear of the screen's edges, whatever the menu's own height assumed. */
const MENU_MARGIN = 8;

function keepOnScreen(el: HTMLElement): void {
  el.style.translate = "";
  // Laid out, not painted: the opening animation scales what is painted.
  const box = el.getBoundingClientRect();
  const height = el.offsetHeight;
  const top = box.top + (box.height - height) / 2;
  const down = Math.max(0, MENU_MARGIN - top);
  // Above the shelf where it fits there, else above the screen's own edge.
  const shelf = document.querySelector("[data-desk-part='shelf']")?.getBoundingClientRect().top ?? window.innerHeight;
  const floor = height + 2 * MENU_MARGIN <= shelf ? shelf : window.innerHeight;
  const up = Math.max(0, top + height - (floor - MENU_MARGIN));
  const left = Math.max(0, box.left + el.offsetWidth - (window.innerWidth - MENU_MARGIN));
  if (down || up || left) el.style.translate = `${-left}px ${down || -up}px`;
}

/**
 * The shell's own menus are plain boxes of buttons that take no focus. Under a
 * direction they become menus to the keyboard as well: the box is focused as it
 * opens, arrows, Home, End and a typed letter move, Enter presses, Tab and
 * Escape leave, and the focus goes back where it was. The pointer moves the
 * same highlight, so there is never a second one.
 */
function openMenu(el: HTMLElement): () => void {
  const before = document.activeElement;
  const items = () => Array.from(el.querySelectorAll<HTMLButtonElement>("button:not([disabled])"));
  el.setAttribute("role", "menu");
  el.tabIndex = -1;
  for (const item of items()) {
    item.setAttribute("role", "menuitem");
    item.tabIndex = -1;
  }
  keepOnScreen(el);
  el.focus({ preventScroll: true });
  play("open");

  let typed = "";
  let typedAt = 0;
  const onKey = (e: KeyboardEvent) => {
    const list = items();
    const at = list.indexOf(document.activeElement as HTMLButtonElement);
    let to = -1;
    if (e.key === "ArrowDown") to = wrapIndex(at, 1, list.length);
    else if (e.key === "ArrowUp") to = wrapIndex(at, -1, list.length);
    else if (e.key === "Home") to = 0;
    else if (e.key === "End") to = list.length - 1;
    else if (e.key === "Tab") {
      e.preventDefault();
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
      return;
    } else if (e.key.length === 1 && e.key !== " " && !e.ctrlKey && !e.metaKey && !e.altKey) {
      typed = e.timeStamp - typedAt < 600 ? typed + e.key : e.key;
      typedAt = e.timeStamp;
      to = typeAheadIndex(list.map((b) => b.innerText), typed, at);
      if (to < 0) return;
    } else return;
    e.preventDefault();
    e.stopPropagation();
    list[to]?.focus({ preventScroll: false });
  };
  const onOver = (e: PointerEvent) => {
    if (e.pointerType === "touch") return;
    const item = (e.target as Element | null)?.closest?.("button");
    if (item instanceof HTMLButtonElement && !item.disabled) item.focus({ preventScroll: true });
  };
  const onLeave = () => el.focus({ preventScroll: true });
  el.addEventListener("keydown", onKey);
  el.addEventListener("pointerover", onOver);
  el.addEventListener("pointerleave", onLeave);
  return () => {
    el.removeEventListener("keydown", onKey);
    el.removeEventListener("pointerover", onOver);
    el.removeEventListener("pointerleave", onLeave);
    play("close");
    const now = document.activeElement;
    if (before instanceof HTMLElement && before !== document.body && before.isConnected && (!now || now === document.body || el.contains(now))) {
      before.focus({ preventScroll: true });
    }
  };
}

const PRESSABLE = "[data-desk-part='menu'] button, [data-desk-part='tray'] button, [data-desk-part='launcher'] button, [data-desk-part='shelf'] button, [data-desktop-icon-id] button, [data-window-controls] button";

/** Arrow keys among the desktop's icons and the launcher's tiles, by where they stand. */
function onGridKey(e: KeyboardEvent): void {
  if (!current || !e.key.startsWith("Arrow") || e.ctrlKey || e.altKey || e.metaKey) return;
  const from = document.activeElement;
  if (!(from instanceof HTMLElement)) return;
  const launcher = from.closest<HTMLElement>("[data-desk-part='launcher']");
  const scope = launcher ?? from.closest<HTMLElement>("[data-testid='desktop-surface']");
  if (!scope) return;
  const field = from instanceof HTMLInputElement;
  // The search field keeps its own left and right; down goes to the tiles.
  if (field && e.key !== "ArrowDown") return;
  const stops = Array.from(scope.querySelectorAll<HTMLElement>(launcher ? "button" : "[data-desktop-icon-id] button, [data-testid='desktop-create-app-tile'] button"));
  const to = field ? stops[0] : stops[spatialNext(from.getBoundingClientRect(), stops.map((s) => s.getBoundingClientRect()), e.key)];
  if (!to) return;
  e.preventDefault();
  e.stopPropagation();
  to.focus();
}

let installed = false;
/** The arrow keys, and the sound of a press. */
export function installDeskKeys(): void {
  if (installed) return;
  installed = true;
  window.addEventListener("keydown", onGridKey, true);
  window.addEventListener("pointerdown", (e) => {
    if (e.button === 0 && (e.target as Element | null)?.closest?.(PRESSABLE)) play("press");
  }, true);
}

export function deskStyleIcon(style: DesktopStyleId, id: string) {
  const second = secondStyle(style);
  return second ? second.appIcon(id) : deskAppIcon(style as FirstStyleId, id);
}
export function deskStyleGlyph(style: DesktopStyleId, name: string, size: number) {
  const second = secondStyle(style);
  return second ? second.glyph?.(name, size) ?? deskGlyph(second.glyphBase, name, size) : deskGlyph(style as FirstStyleId, name, size);
}

/** Turn a direction on, or off with null. */
export function activateDesktopStyle(choice: DesktopStyleChoice | null): void {
  current = choice?.style ?? null;
  if (!choice) {
    setDesktopStylePack(null);
    return;
  }
  installDeskKeys();
  setDesktopStylePack(packOf(choice));
}

const packOf = ({ style, theme }: DesktopStyleChoice) => ({
  style,
  theme,
  appIcon: (id: string) => deskStyleIcon(style, id),
  glyph: (name: string, size: number) => deskStyleGlyph(style, name, size),
  openMenu,
});

if (newLook) {
  current = "classic";
  setFirstDesktopStylePack(packOf({ style: "classic", theme: "dark" }));
}
