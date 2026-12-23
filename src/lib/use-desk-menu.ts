"use client";

import { useEffect, useLayoutEffect, useRef, type RefObject } from "react";

/** Kept clear of the screen's edges and of the shelf. */
const MENU_MARGIN = 8;
/** Letters typed closer together than this are one word. */
const TYPE_AHEAD_MS = 600;

/** The next label after `at` that starts with what was typed; one letter repeated walks through its matches. −1: none. */
export function typeAheadIndex(labels: readonly string[], typed: string, at: number): number {
  const word = typed.toLowerCase();
  const same = [...word].every((c) => c === word[0]);
  const query = same ? word[0] : word;
  if (!query) return -1;
  const from = same ? at + 1 : Math.max(0, at);
  for (let i = 0; i < labels.length; i += 1) {
    const index = (from + i) % labels.length;
    if (labels[index].trim().toLowerCase().startsWith(query)) return index;
  }
  return -1;
}

function keepOnScreen(el: HTMLElement): void {
  el.style.translate = "";
  // The box as laid out: the opening animation scales what is painted, about its middle.
  const box = el.getBoundingClientRect();
  const height = el.offsetHeight;
  const top = box.top + (box.height - height) / 2;
  const down = Math.max(0, MENU_MARGIN - top);
  // Above the shelf where the menu fits there, else above the screen's edge.
  const shelf = document.querySelector("[data-mascot-ground]")?.getBoundingClientRect().top ?? window.innerHeight;
  const floor = height + 2 * MENU_MARGIN <= shelf ? shelf : window.innerHeight;
  const up = Math.max(0, top + height - (floor - MENU_MARGIN));
  const left = box.left + (box.width - el.offsetWidth) / 2;
  const back = Math.max(0, left + el.offsetWidth - (window.innerWidth - MENU_MARGIN));
  if (down || up || back) el.style.translate = `${-back}px ${down || -up}px`;
}

/**
 * The shell's context menus (`.desk-menu`: the desktop's, the shelf's, the
 * launcher's, the mascot's) are plain boxes of buttons placed at the pointer.
 * This makes each a menu to the keyboard and to a screen reader: the box takes
 * the focus as it opens, arrows, Home, End and a typed letter move among the
 * rows, Enter presses, Tab and Escape leave, and the focus goes back where it
 * was. The pointer moves the same highlight, so there is never a second one.
 * It also keeps the menu on the screen, which the places that open one can only
 * guess at before it is laid out.
 *
 * `openKey` is the menu's own state, null while it is closed; closing on Escape
 * stays with whoever holds that state.
 */
export function useDeskMenu(openKey: unknown): RefObject<HTMLDivElement | null> {
  const ref = useRef<HTMLDivElement>(null);
  // On every render: rows come and go while a menu is open (a public link's state lands).
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    el.setAttribute("role", "menu");
    el.tabIndex = -1;
    for (const row of el.querySelectorAll("button")) {
      row.setAttribute("role", "menuitem");
      row.tabIndex = -1;
      // The glyph's ligature name ("open_in_new") is no part of the row's name.
      row.querySelector(":scope > .material-symbols-rounded")?.setAttribute("aria-hidden", "true");
    }
    for (const line of el.querySelectorAll(":scope > .border-t")) line.setAttribute("role", "separator");
    keepOnScreen(el);
  });
  useEffect(() => {
    const el = ref.current;
    if (!openKey || !el) return;
    const before = document.activeElement;
    el.focus({ preventScroll: true });

    let typed = "";
    let typedAt = 0;
    const onKey = (e: KeyboardEvent) => {
      const rows = [...el.querySelectorAll<HTMLButtonElement>("button:not([disabled])")];
      if (rows.length === 0) return;
      const at = rows.indexOf(document.activeElement as HTMLButtonElement);
      let to: number;
      if (e.key === "ArrowDown") to = (at + 1) % rows.length;
      else if (e.key === "ArrowUp") to = at <= 0 ? rows.length - 1 : at - 1;
      else if (e.key === "Home") to = 0;
      else if (e.key === "End") to = rows.length - 1;
      else if (e.key === "Tab") {
        e.preventDefault();
        window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
        return;
      } else if (e.key.length === 1 && e.key !== " " && !e.ctrlKey && !e.metaKey && !e.altKey) {
        typed = e.timeStamp - typedAt < TYPE_AHEAD_MS ? typed + e.key : e.key;
        typedAt = e.timeStamp;
        // A row's text starts with its icon's ligature name: its label is the text after that.
        to = typeAheadIndex(rows.map((row) => [...row.childNodes].filter((n) => n.nodeType === Node.TEXT_NODE).map((n) => n.textContent).join("")), typed, at);
        if (to < 0) return;
      } else return;
      e.preventDefault();
      e.stopPropagation();
      rows[to].focus();
    };
    const onOver = (e: PointerEvent) => {
      if (e.pointerType === "touch") return;
      const row = (e.target as Element | null)?.closest?.("button");
      if (row && !row.disabled) row.focus({ preventScroll: true });
    };
    const onLeave = () => el.focus({ preventScroll: true });
    el.addEventListener("keydown", onKey);
    el.addEventListener("pointerover", onOver);
    el.addEventListener("pointerleave", onLeave);
    return () => {
      el.removeEventListener("keydown", onKey);
      el.removeEventListener("pointerover", onOver);
      el.removeEventListener("pointerleave", onLeave);
      // Back to where the keyboard was, unless something else has taken it meanwhile.
      const now = document.activeElement;
      if (before instanceof HTMLElement && before !== document.body && before.isConnected && (!now || now === document.body || el.contains(now))) {
        before.focus({ preventScroll: true });
      }
    };
  }, [openKey]);
  return ref;
}
