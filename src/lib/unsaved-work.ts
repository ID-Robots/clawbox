/**
 * What closing a window would lose (TASK-4062).
 *
 * A person who closes a window sees what is in it. The assistant does not, so
 * it asks here first and leaves the window alone when the answer is anything
 * but `null`: the owner closes it, or saves.
 *
 * Two sources. An app that KNOWS registers a guard on its own element (the
 * Files editor, the Screenshot editor, a Terminal), and its word is the word on
 * everything inside that element. Everywhere else, words the person typed into
 * a box that still holds them count: whether they were also kept somewhere
 * cannot be told from outside, and an answer that errs costs one click.
 *
 * A web app in a frame is a page of its own: what is typed in there cannot be
 * seen from here.
 */

import { useEffect, useRef, type RefObject } from "react";

/** `program`: something still runs in a Terminal, which ends with its window. */
export type UnsavedKind = "text" | "program";

type Check = () => UnsavedKind | null | Promise<UnsavedKind | null>;

const guards = new Set<{ element: () => Element | null; check: Check }>();
const typed = new WeakSet<Element>();

/** An app's own word on what its element holds, asked when something wants to close it. */
export function useUnsavedGuard(ref: RefObject<Element | null>, check: Check): void {
  const latest = useRef(check);
  useEffect(() => { latest.current = check; });
  useEffect(() => {
    const guard = { element: () => ref.current, check: () => latest.current() };
    guards.add(guard);
    return () => { guards.delete(guard); };
  }, [ref]);
}

/** Boxes whose words are a question, not work: a search, a secret, a number. */
const WORDS = "textarea, input:not([type]), input[type=text], input[type=url], input[type=email], [contenteditable=''], [contenteditable=true]";

function wordsIn(box: Element): string {
  return box instanceof HTMLTextAreaElement || box instanceof HTMLInputElement ? box.value : box.textContent ?? "";
}

/** Remembers which boxes a person typed in, for the page's life. Returns the stop. */
export function watchTyping(): () => void {
  const note = (event: Event) => {
    const box = event.target instanceof Element ? event.target.closest(WORDS) : null;
    if (box) typed.add(box);
  };
  document.addEventListener("input", note, true);
  return () => document.removeEventListener("input", note, true);
}

/** What closing the window `root` would lose, or null. */
export async function unsavedIn(root: Element | null): Promise<UnsavedKind | null> {
  if (!root) return null;
  const inside = [...guards].flatMap(({ element, check }) => {
    const at = element();
    return at && root.contains(at) ? [{ at, check }] : [];
  });
  const said = await Promise.all(inside.map(({ check }) => check()));
  if (said.includes("text")) return "text";
  const left = [...root.querySelectorAll(WORDS)].some((box) => typed.has(box) && wordsIn(box).trim() !== "" && !inside.some(({ at }) => at.contains(box)));
  return left ? "text" : said.includes("program") ? "program" : null;
}
