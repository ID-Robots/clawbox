"use client";

/**
 * In-app Back: a stack of "go up one level" handlers that the desktop's Back
 * handling (page.tsx) consults BEFORE it closes a window.
 *
 * On a phone every app is full-screen, so the Android back gesture used to
 * close the whole app from anywhere inside it: a Settings section, an open
 * Coding Agent project or a sub-folder in Files all went straight back to the
 * desktop, and the only way up one level was a small control somewhere on the
 * page. A screen that has a level above it registers here while it is showing
 * (`useMobileBack(active, goUp)`); Back and the phone window's own back chevron
 * call the most recently registered handler first.
 *
 * The stack's size is also part of the history depth page.tsx keeps: every
 * level gets its own history entry, pushed while the tap that opened it still
 * counts as a user activation. Chrome on Android skips entries pushed WITHOUT
 * one when the back gesture walks history, which is how a second Back used to
 * leave the app instead of closing the next thing.
 */
import { createContext, useContext, useEffect, useRef, useState, useSyncExternalStore } from "react";

type Entry = { id: number; run: () => void; owner?: string; suspended: boolean };

/**
 * The owner the phone chat's own overlays (its menu and its bottom sheets)
 * register under. The chat is full-screen and above every window on a phone,
 * so page.tsx asks for THIS owner's level before it closes the chat — and an
 * app's level behind the chat is never run by a Back the chat should take.
 */
export const CHAT_MOBILE_BACK = "chat";

/**
 * True inside a window kept mounted off screen (page.tsx): a phone's that is
 * not the one on screen (TASK-3385), a desktop's that is minimized (TASK-4061):
 * its screens claim no Back until it is the window on screen again. Their
 * levels keep their place in the stack meanwhile and are only skipped, so on
 * return the deepest screen is still on top — re-registering them would order
 * them by effect order instead, a child's (the Files editor) before its
 * parent's (the folder).
 */
export const MobileBackSuspended = createContext(false);

/** The same, for what an app reads on a clock: nobody sees it, so it waits until the window is back. */
export const useOffScreen = (): boolean => useContext(MobileBackSuspended);

let nextId = 1;
let stack: Entry[] = [];
const listeners = new Set<() => void>();

function emit() {
  for (const l of listeners) l();
}

function addEntry(run: () => void, owner: string | undefined, suspended: boolean): Entry {
  const entry: Entry = { id: nextId++, run, owner, suspended };
  stack = [...stack, entry];
  if (!suspended) emit();
  return entry;
}

function removeEntry(entry: Entry) {
  const before = stack.length;
  stack = stack.filter((e) => e.id !== entry.id);
  if (stack.length !== before && !entry.suspended) emit();
}

export function registerMobileBack(run: () => void, owner?: string): () => void {
  const entry = addEntry(run, owner, false);
  return () => removeEntry(entry);
}

/**
 * Runs the deepest in-app Back. Returns false when no screen claimed it. With
 * an `owner`, only a deepest level registered under that owner counts.
 * Suspended levels (a window kept off screen) are passed over.
 */
export function runMobileBack(owner?: string): boolean {
  const top = stack.findLast((e) => !e.suspended);
  if (!top || (owner !== undefined && top.owner !== owner)) return false;
  top.run();
  return true;
}

export function mobileBackDepth(): number {
  let depth = 0;
  for (const e of stack) if (!e.suspended) depth++;
  return depth;
}

export function subscribeMobileBack(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function useMobileBackDepth(): number {
  return useSyncExternalStore(subscribeMobileBack, mobileBackDepth, () => 0);
}

/**
 * While `active`, Back runs `onBack` instead of closing the app. `levels` is
 * how many presses that takes to exhaust (a folder three deep is three), so the
 * history depth matches and every press has an entry of its own. `owner` tags
 * the levels (see CHAT_MOBILE_BACK).
 */
export function useMobileBack(active: boolean, onBack: () => void, levels = 1, owner?: string): void {
  const ref = useRef(onBack);
  useEffect(() => { ref.current = onBack; });
  const suspended = useContext(MobileBackSuspended);
  const suspendedRef = useRef(suspended);
  const mine = useRef<Entry[]>([]);
  const count = active ? Math.max(0, Math.floor(levels)) : 0;
  useEffect(() => {
    if (count === 0) return;
    const entries = Array.from({ length: count }, () => addEntry(() => ref.current(), owner, suspendedRef.current));
    mine.current = entries;
    return () => {
      mine.current = [];
      for (const entry of entries.reverse()) removeEntry(entry);
    };
  }, [count, owner]);
  // Hidden or shown again: the same entries, in the same place.
  useEffect(() => {
    suspendedRef.current = suspended;
    let changed = false;
    for (const entry of mine.current) {
      if (entry.suspended !== suspended) { entry.suspended = suspended; changed = true; }
    }
    if (changed) emit();
  }, [suspended]);
}

/** The width below which the desktop draws every app full-screen (page.tsx). */
export const PHONE_LAYOUT_MAX_WIDTH = 767;

/**
 * True while the desktop is in its phone layout. For screens that should only
 * claim Back there: on a desktop several windows of one app can be open, and
 * Back belongs to the top window rather than to whichever registered last.
 */
export function usePhoneLayout(): boolean {
  const [phone, setPhone] = useState(false);
  useEffect(() => {
    const check = () => setPhone(window.innerWidth <= PHONE_LAYOUT_MAX_WIDTH);
    check();
    window.addEventListener("resize", check);
    return () => window.removeEventListener("resize", check);
  }, []);
  return phone;
}

/** Test seam. */
export function resetMobileBackForTests(): void {
  stack = [];
  emit();
}
