/**
 * What closing a window would lose (TASK-4062).
 *
 * A person who closes a window sees what is in it. The assistant does not, so
 * it asks here first and leaves the window alone when the answer is anything
 * but `null`: the owner closes it, or saves.
 *
 * Two sources. An app that KNOWS registers a guard on its own element (the
 * Files editor, the Screenshot editor, a Terminal), and its word is the word on
 * everything inside that element but a frame, such as a PDF. Everywhere else, words the person typed into
 * a box that still holds them count: whether they were also kept somewhere
 * cannot be told from outside, and an answer that errs costs one click.
 *
 * A web app in a frame is a page of its own that cannot be read from here, and
 * its sandbox stays as it is. So it is asked: the box's own script in it
 * (screenshot/frame-capture-guest.ts) says yes or no. A frame that says nothing
 * holds its window once the person has been in it, and not before.
 */

import { useEffect, useRef, type RefObject } from "react";
import { FRAME_WORDS_REQUEST, FRAME_WORDS_RESULT } from "@/lib/screenshot/frame-capture";

/**
 * `program`: something still runs in a Terminal, which ends with its window.
 * `prompt`: words stand at its prompt that were not sent, and end with it too.
 * `unseen`: the person was in a frame that does not say what it holds.
 */
export type UnsavedKind = "text" | "unseen" | "program" | "prompt";

type Check = () => UnsavedKind | null | Promise<UnsavedKind | null>;

/** Puts the app's own question up in its window. `discard` is what letting the text go does. */
type Ask = (discard: () => void) => void;

const guards = new Set<{ element: () => Element | null; check: Check; ask?: Ask }>();
const typed = new WeakSet<Element>();
/** The frames the person has been in. */
const entered = new WeakSet<Element>();

/** How long a frame has to answer: it is a page beside this one, not the network. */
const FRAME_MS = 300;

/** An app's own word on what its element holds, asked when something wants to close it; with `ask`, a person who closes it is asked first. */
export function useUnsavedGuard(ref: RefObject<Element | null>, check: Check, ask?: Ask): void {
  const latest = useRef({ check, ask });
  useEffect(() => { latest.current = { check, ask }; });
  const asks = ask !== undefined;
  useEffect(() => {
    const guard = { element: () => ref.current, check: () => latest.current.check(), ...(asks ? { ask: (discard: () => void) => latest.current.ask?.(discard) } : {}) };
    guards.add(guard);
    return () => { guards.delete(guard); };
  }, [ref, asks]);
}

/**
 * A person closes the window `root` (TASK-4061): an app in it that knows of
 * unsaved text asks its own question, and `close` runs if they let it go. False
 * when there is nothing to ask. Only what an app KNOWS counts here: words that
 * merely stand in a box are often saved already, and a person sees them.
 */
export function askUnsaved(root: Element | null, close: () => void): boolean {
  const holds = [...guards].find(({ element, check, ask }) => {
    const at = element();
    return ask && at && root?.contains(at) && check() === "text";
  });
  holds?.ask?.(close);
  return holds !== undefined;
}

/** Boxes whose words are a question, not work: a search, a secret, a number. */
const WORDS = "textarea, input:not([type]), input[type=text], input[type=url], input[type=email], [contenteditable=''], [contenteditable=true], [contenteditable=plaintext-only]";

function wordsIn(box: Element): string {
  return box instanceof HTMLTextAreaElement || box instanceof HTMLInputElement ? box.value : box.textContent ?? "";
}

/** A frame's own yes or no, or null when it says nothing. Its window alone is believed, under the id it was asked with. */
function wordsInFrame(frame: HTMLIFrameElement): Promise<boolean | null> {
  const id = crypto.getRandomValues(new Uint32Array(4)).join("-");
  return new Promise((resolve) => {
    const done = (held: boolean | null) => {
      clearTimeout(timer);
      window.removeEventListener("message", hear);
      resolve(held);
    };
    const hear = (event: MessageEvent) => {
      if (!event.source || event.source !== frame.contentWindow) return;
      const said = (event.data as Record<string, { id?: unknown; held?: unknown } | undefined> | null)?.[FRAME_WORDS_RESULT];
      if (said?.id === id && typeof said.held === "boolean") done(said.held);
    };
    const timer = setTimeout(() => done(null), FRAME_MS);
    window.addEventListener("message", hear);
    // "*": a sandboxed frame's origin cannot be named, and the question tells nothing.
    frame.contentWindow?.postMessage({ [FRAME_WORDS_REQUEST]: { id } }, "*");
  });
}

function noteFrame(): void {
  if (document.activeElement instanceof HTMLIFrameElement) entered.add(document.activeElement);
}

/** Remembers which boxes a person typed in and which frames they were in, for the page's life. Returns the stop. */
export function watchTyping(): () => void {
  const note = (event: Event) => {
    const box = event.target instanceof Element ? event.target.closest(WORDS) : null;
    if (box) typed.add(box);
  };
  // A step into a frame takes the focus from this page. One from there into the
  // next frame is told to nobody, so it is looked for until the focus is back.
  let away: ReturnType<typeof setInterval> | undefined;
  const back = () => clearInterval(away);
  const gone = () => {
    back();
    noteFrame();
    if (document.activeElement instanceof HTMLIFrameElement) away = setInterval(noteFrame, 500);
  };
  document.addEventListener("input", note, true);
  window.addEventListener("blur", gone);
  window.addEventListener("focus", back);
  return () => {
    back();
    document.removeEventListener("input", note, true);
    window.removeEventListener("blur", gone);
    window.removeEventListener("focus", back);
  };
}

/** What closing the window `root` would lose, or null. */
export async function unsavedIn(root: Element | null): Promise<UnsavedKind | null> {
  if (!root) return null;
  const inside = [...guards].flatMap(({ element, check }) => {
    const at = element();
    return at && root.contains(at) ? [{ at, check }] : [];
  });
  noteFrame();
  const frames = [...root.querySelectorAll("iframe")];
  const said = await Promise.all([
    ...inside.map(({ check }) => check()),
    ...frames.map(async (frame) => {
      const held = await wordsInFrame(frame);
      return held ? "text" : held === null && entered.has(frame) ? "unseen" : null;
    }),
  ]);
  if (said.includes("text")) return "text";
  const left = [...root.querySelectorAll(WORDS)].some((box) => typed.has(box) && wordsIn(box).trim() !== "" && !inside.some(({ at }) => at.contains(box)));
  return left ? "text" : (["unseen", "program", "prompt"] as const).find((kind) => said.includes(kind)) ?? null;
}
