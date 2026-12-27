/**
 * The keyboard on the desk in the new look (TASK-3907): in the shell's menus,
 * and among the desktop's icons and the launcher's tiles.
 */

import { spatialNext, typeAheadIndex, wrapIndex } from "./menu-keys";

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

/** What a row says. Its glyph is a word to a script ("keep"), and none to the reader. */
function nameOf(row: HTMLElement): string {
  const words = row.cloneNode(true) as HTMLElement;
  for (const glyph of words.querySelectorAll("[data-glyph]")) glyph.remove();
  return (words.textContent ?? "").trim();
}

/**
 * The shell's own menus are plain boxes of buttons that take no focus. In the
 * new look they are menus to the keyboard as well: the box is focused as it opens, arrows, Home, End and a typed letter move, Enter presses, Tab and
 * Escape leave, and the focus goes back where it was. The pointer moves the
 * same highlight, so there is never a second one.
 */
export function openDeskMenu(el: HTMLElement): () => void {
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
      // From here up, as the key itself would go: some menus listen on the document, some on the window.
      el.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
      return;
    } else if (e.key.length === 1 && e.key !== " " && !e.ctrlKey && !e.metaKey && !e.altKey) {
      typed = e.timeStamp - typedAt < 600 ? typed + e.key : e.key;
      typedAt = e.timeStamp;
      to = typeAheadIndex(list.map(nameOf), typed, at);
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
    const now = document.activeElement;
    if (before instanceof HTMLElement && before !== document.body && before.isConnected && (!now || now === document.body || el.contains(now))) {
      before.focus({ preventScroll: true });
    }
  };
}

/** Arrow keys among the desktop's icons and the launcher's tiles, by where they stand. */
function onGridKey(e: KeyboardEvent): void {
  if (!e.key.startsWith("Arrow") || e.ctrlKey || e.altKey || e.metaKey) return;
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

/** The desktop's arrow keys. Returns the undo. */
export function listenForDeskKeys(): () => void {
  window.addEventListener("keydown", onGridKey, true);
  return () => window.removeEventListener("keydown", onGridKey, true);
}
