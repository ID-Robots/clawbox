/**
 * The open desktops of this box, and the way one of them is asked to do
 * something and says what it did (TASK-4062).
 *
 * A desktop is a page in somebody's browser. While it is on screen it keeps one
 * request open here (`holdLine`), so a command reaches it at once, reaches that
 * page alone, and comes back as the page's own word. The notice ring
 * (src/lib/pending-actions.ts) does neither: every open desktop reads it, two
 * seconds later, and nobody hears what became of it.
 *
 * Every desktop is held under the person signed in to it (`null`: the owner),
 * and `askDesktop` looks among one person's only: the one their chat or call is
 * on (`spokenOn`), or the one used last when that is not known.
 *
 * In memory only: a restarted web server has no open request either.
 */

import { randomUUID } from "node:crypto";
import type { DesktopCommand, DesktopResult, DesktopSeen } from "./desktop-command";

/** How long one request of a page is kept before it is answered "nothing": under every proxy's patience. */
export const LINE_HOLD_MS = 20_000;
/** Between two requests of the same page it is still there. */
export const LINE_GRACE_MS = 5_000;
/** A page in a background tab only says so, on timers a browser slows down to one a minute. */
export const HIDDEN_GRACE_MS = 75_000;
/** A page that has not said by then what became of a command is not known to have done it (SETTLE_MS in desktop-hands.ts). */
export const ANSWER_WAIT_MS = 9_000;
/** Of one person: a few screens; more is a page gone wrong. */
const MAX_DESKS = 24;
/** Conversations whose desktop is remembered; the one spoken in longest ago goes first. */
const MAX_SPOKEN = 500;

export interface LineHello extends DesktopSeen {
  desk: string;
  /** The page is in a background tab, or its screen is off. */
  hidden: boolean;
  /** How long ago the person last touched it. */
  idleMs: number;
  /** What became of the command this page was last handed. Said again until a request gets through. */
  done?: { id: string; result: DesktopResult };
}

export interface HandedCommand {
  id: string;
  command: DesktopCommand;
}

interface Waiting extends HandedCommand {
  /** `null`: its page went away first. */
  answer: (result: DesktopResult | null) => void;
}

interface Desk extends DesktopSeen {
  user: string | null;
  hidden: boolean;
  usedAt: number;
  seenAt: number;
  /** Commands this page has not answered yet; the first is the one it is, or will be, handed. */
  asked: Waiting[];
  /** Answers the request the page is waiting on. */
  hand: ((command: HandedCommand | null) => void) | null;
  /** It was answered and has not come back since: at work on a command, or its next request waits its turn behind slow ones. Not closed. */
  expected: boolean;
}

const key: unique symbol = Symbol.for("clawbox.desktop-line");
const runtime = globalThis as typeof globalThis & { [key]?: { desks: Map<string, Desk>; spoken: Map<string, string> } };
// One book for every route's bundle of this module. `spoken`: the desktop each conversation was last spoken in on.
const book = runtime[key] ??= { desks: new Map(), spoken: new Map() };

/** Test seam. */
export function resetDesktopLines(): void {
  for (const desk of book.desks.values()) desk.hand?.(null);
  book.desks.clear();
  book.spoken.clear();
}

/** Under the person who says it: nobody's word is one on another's conversation. */
const spokenKey = (user: string | null, conversation: string) => JSON.stringify([user, conversation.trim().toLowerCase()]);

/** A page's word that this conversation is written or spoken in on it, the last one counts. `desk` null: a page that is no desktop, so which one is meant is not known. */
export function spokenOn(user: string | null, conversation: string, desk: string | null): void {
  const at = spokenKey(user, conversation);
  book.spoken.delete(at);
  if (desk) book.spoken.set(at, desk);
  if (book.spoken.size > MAX_SPOKEN) book.spoken.delete(book.spoken.keys().next().value!);
}

function isOpen(desk: Desk): boolean {
  return desk.hand !== null || desk.asked.length > 0 || Date.now() - desk.seenAt <= (desk.hidden || desk.expected ? HIDDEN_GRACE_MS : LINE_GRACE_MS);
}

function openDesks(): Desk[] {
  for (const [id, desk] of book.desks) if (!isOpen(desk)) book.desks.delete(id);
  return [...book.desks.values()];
}

/**
 * A page's word that it is open, kept until there is something for it to do or
 * for `waitMs`. `null`: nothing, ask again. A page answers a command by asking
 * again with `done`.
 */
export function holdLine(user: string | null, hello: LineHello, signal: AbortSignal, waitMs = LINE_HOLD_MS): Promise<HandedCommand | null> {
  const count = openDesks().filter((one) => one.user === user).length;
  let desk: Desk | undefined = book.desks.get(hello.desk);
  // The id is the page's own: one that is another person's desktop is not this one's to answer for.
  if (desk && desk.user !== user) return Promise.resolve(null);
  if (!desk) {
    if (count >= MAX_DESKS) return Promise.resolve(null);
    desk = { user, name: "", phone: false, hidden: false, usedAt: 0, seenAt: 0, asked: [], hand: null, expected: false };
    book.desks.set(hello.desk, desk);
  }
  const mine = desk;
  const now = Date.now();
  Object.assign(mine, { name: hello.name, phone: hello.phone, hidden: hello.hidden, usedAt: now - Math.max(0, hello.idleMs), seenAt: now });
  if (hello.done) {
    const at = mine.asked.findIndex((waiting: Waiting) => waiting.id === hello.done?.id);
    if (at >= 0) mine.asked.splice(at, 1)[0].answer(hello.done.result);
  }
  // The same page asking again: its earlier request is one nobody reads.
  mine.hand?.(null);
  mine.expected = false;
  if (signal.aborted) return Promise.resolve(null);
  // Handed again when the page never heard it: it went out on a request the page had just given up.
  if (mine.asked[0]) {
    mine.expected = true;
    return Promise.resolve({ id: mine.asked[0].id, command: mine.asked[0].command });
  }
  if (mine.hidden) return Promise.resolve(null);
  return new Promise((resolve) => {
    const hand = (command: HandedCommand | null) => {
      clearTimeout(timer);
      signal.removeEventListener("abort", gone);
      if (mine.hand === hand) mine.hand = null;
      mine.seenAt = Date.now();
      // Its request ended because it was given up: a page that went away.
      mine.expected = !signal.aborted;
      resolve(command);
    };
    const gone = () => hand(null);
    const timer = setTimeout(gone, waitMs);
    signal.addEventListener("abort", gone, { once: true });
    mine.hand = hand;
  });
}

/** A page's word that it goes away: from now on it is closed, not in the background. */
export function leaveLine(user: string | null, id: string): void {
  const desk = book.desks.get(id);
  if (desk?.user !== user) return;
  book.desks.delete(id);
  for (const waiting of desk.asked.splice(0)) waiting.answer(null);
  desk.hand?.(null);
}

export type AskAnswer =
  | { heard: true; result: DesktopResult; desktop: DesktopSeen; others: DesktopSeen[] }
  | { heard: false; reason: "no_desktop" | "closed" | "closed_meanwhile" | "which_desktop" | "in_background" | "no_answer" };

const seen = (desk: Desk): DesktopSeen => ({ name: desk.name, phone: desk.phone });

/**
 * Ask the desktop that `asking`, the conversation this comes from, is on, and
 * wait for its word: that one or none. Of a conversation no desktop is known
 * for (a channel's, a schedule's) the one this person used last is asked. More
 * than one in `asking`: it is one of them, and which is not known.
 */
export async function askDesktop(user: string | null, command: DesktopCommand, asking: readonly string[] = [], waitMs = ANSWER_WAIT_MS): Promise<AskAnswer> {
  const theirs = openDesks().filter((desk) => desk.user === user);
  const on = new Set(asking.map((conversation) => book.spoken.get(spokenKey(user, conversation))));
  if (on.size > 1) return { heard: false, reason: "which_desktop" };
  const [spoken] = on;
  const shown = theirs.filter((one) => !one.hidden).sort((a, b) => b.usedAt - a.usedAt);
  const desk = spoken ? theirs.find((one) => one === book.desks.get(spoken)) : shown[0];
  if (!desk) return { heard: false, reason: spoken ? "closed" : theirs.length > 0 ? "in_background" : "no_desktop" };
  if (desk.hidden) return { heard: false, reason: "in_background" };
  const others = shown.filter((one) => one !== desk);
  // Never one a page has seen, not even from the server before a restart: it
  // would answer with what became of that one.
  const id = randomUUID();
  const result = await new Promise<DesktopResult | null | undefined>((resolve) => {
    const waiting: Waiting = { id, command, answer: (said) => { clearTimeout(timer); resolve(said); } };
    const timer = setTimeout(() => {
      // The assistant now says nothing was confirmed: a page that comes back later must not make that untrue.
      desk.asked = desk.asked.filter((one) => one !== waiting);
      resolve(undefined);
    }, waitMs);
    desk.asked.push(waiting);
    if (desk.asked[0] === waiting) desk.hand?.({ id, command });
  });
  return result ? { heard: true, result, desktop: seen(desk), others: others.map(seen) } : { heard: false, reason: result === null ? "closed_meanwhile" : "no_answer" };
}
