/**
 * The voice calls that are up on this box, as the pages holding them say, and
 * the one thing the box may ask of such a page: to end its call.
 *
 * A call lives in one browser page. That page keeps one request open here for
 * as long as the call is up (`holdCall`), so a call exists for the box exactly
 * while its page answers for it, and an end asked for by the assistant goes to
 * that page alone and at once, not to every open desktop at its next poll of
 * the notice ring. It is over when the page says so (`callOver`), which it does
 * after its microphone is off: nothing here reports an end nobody confirmed.
 *
 * Each call is its caller's own (TASK-4077): `user` is a ClawBox user's name,
 * null for the owner, and nobody's page or assistant sees or ends another's.
 *
 * In memory only: a restarted web server has no open request either.
 */

/** How long one request of a page is kept before it is answered "still up": under every proxy's patience. */
export const CALL_HOLD_MS = 20_000;
/** Between two requests of the same page, or after a lost one, the call still counts as up. */
export const CALL_GRACE_MS = 5_000;
/** The page says a goodbye of at most `CALL_GOODBYE_MS` first, and its word has to arrive. */
export const CALL_END_WAIT_MS = 8_000;
/**
 * How long the last of a call is remembered. "Close the call" said to a page
 * that has just closed it by itself is answered with what is true; and a page
 * that went silent leaves a call whose end nobody confirmed, which another
 * call's confirmed end must not cover.
 */
export const CALL_JUST_ENDED_MS = 60_000;
/** One person with a few screens; more is a page gone wrong. */
const MAX_OPEN = 8;

interface OpenCall {
  user: string | null;
  sessionKey: string;
  seenAt: number;
  /** Answers the request the page is waiting on. */
  answer: ((end: boolean) => void) | null;
  endAsked: boolean;
  /** The page's word on an end it was asked for: its call is over, or goes on. */
  onWord: Set<(ended: boolean) => void>;
}

const key: unique symbol = Symbol.for("clawbox.open-calls");
const runtime = globalThis as typeof globalThis & { [key]?: { open: Map<string, OpenCall>; over: Map<string, number>; overAt: Map<string | null, number> } };
// One book for every route's bundle of this module. `over`: when each call of the last minute ended; `overAt`: when each person's last one did.
const book = runtime[key] ??= { open: new Map(), over: new Map(), overAt: new Map() };

/** Test seam. */
export function resetOpenCalls(): void {
  for (const call of book.open.values()) call.answer?.(false);
  book.open.clear();
  book.over.clear();
  book.overAt.clear();
}

/** That person's calls that are up. What is in the book of theirs besides them has gone silent. */
function openCalls(user: string | null): OpenCall[] {
  const up: OpenCall[] = [];
  for (const [id, call] of book.open) {
    // A page that was asked to end its call has nothing to ask meanwhile: it says goodbye, and its word is waited for.
    const silentMs = call.answer || call.endAsked ? 0 : Date.now() - call.seenAt;
    if (silentMs > CALL_JUST_ENDED_MS) book.open.delete(id);
    else if (silentMs <= CALL_GRACE_MS && call.user === user) up.push(call);
  }
  return up;
}

/** Whether that person has a call up. */
export const hasOpenCall = (user: string | null): boolean => openCalls(user).length > 0;
export const lastCallOverAt = (user: string | null): number | null => book.overAt.get(user) ?? null;

/** The page's word that its call is up. Resolves when the call should end, or after `waitMs` for the page to ask again. */
export function holdCall(callId: string, sessionKey: string, user: string | null, signal: AbortSignal, waitMs = CALL_HOLD_MS): Promise<{ end: boolean }> {
  const up = openCalls(user).length;
  let call = book.open.get(callId);
  if (call && call.user !== user) return Promise.resolve({ end: false });
  // Also a request that arrives after its call's last word: a page's two requests may overtake each other.
  if (signal.aborted || (!call && (up >= MAX_OPEN || Date.now() - (book.over.get(callId) ?? -Infinity) <= CALL_JUST_ENDED_MS))) return Promise.resolve({ end: false });
  if (!call) book.open.set(callId, call = { user, sessionKey, seenAt: Date.now(), answer: null, endAsked: false, onWord: new Set<(ended: boolean) => void>() });
  // The same page asking again: its earlier request is one nobody reads.
  call.answer?.(false);
  if (call.endAsked) return Promise.resolve({ end: true });
  const mine = call;
  return new Promise((resolve) => {
    const answer = (end: boolean) => {
      clearTimeout(timer);
      signal.removeEventListener("abort", gone);
      if (mine.answer === answer) mine.answer = null;
      mine.seenAt = Date.now();
      resolve({ end });
    };
    const gone = () => answer(false);
    const timer = setTimeout(gone, waitMs);
    signal.addEventListener("abort", gone, { once: true });
    mine.answer = answer;
  });
}

/** The page's word that its call is over: the microphone is off. */
export function callOver(callId: string, user: string | null): void {
  for (const [id, at] of book.over) if (Date.now() - at > CALL_JUST_ENDED_MS) book.over.delete(id);
  const call = book.open.get(callId);
  if (call && call.user !== user) return;
  book.over.set(callId, Date.now());
  if (!call) return;
  book.open.delete(callId);
  book.overAt.set(user, Date.now());
  call.answer?.(false);
  for (const heard of call.onWord) heard(true);
}

/** The page's word that it does not end its call: the owner only said goodbye. */
export function callStays(callId: string, user: string | null): void {
  const call = book.open.get(callId);
  if (!call || call.user !== user) return;
  call.endAsked = false;
  for (const heard of call.onWord) heard(false);
}

export type EndCallAnswer =
  /** `already`: it had ended by itself, or by the owner's hand, a moment before. */
  | { ended: true; already: boolean }
  | { ended: false; reason: "no_call" | "several_calls" | "not_confirmed" | "only_goodbye" | "asker_unknown" };

/** Ask the page that holds that person's call to end it, and wait for its word that it has. */
export async function endCall(user: string | null, waitMs = CALL_END_WAIT_MS): Promise<EndCallAnswer> {
  const [call, another] = openCalls(user);
  if (!call) {
    if ([...book.open.values()].some((silent) => silent.user === user)) return { ended: false, reason: "not_confirmed" };
    const justNow = Date.now() - (book.overAt.get(user) ?? -Infinity) < CALL_JUST_ENDED_MS;
    return justNow ? { ended: true, already: true } : { ended: false, reason: "no_call" };
  }
  // Two screens in two calls: which one was meant is not known here, and the wrong one is not a guess to make.
  if (another) return { ended: false, reason: "several_calls" };
  call.endAsked = true;
  const ended = await new Promise<boolean | null>((resolve) => {
    const heard = (word: boolean | null) => { clearTimeout(timer); call.onWord.delete(heard); resolve(word); };
    const timer = setTimeout(() => heard(null), waitMs);
    call.onWord.add(heard);
    call.answer?.(true);
  });
  if (ended) return { ended: true, already: false };
  if (ended === false) return { ended: false, reason: "only_goodbye" };
  // The assistant now says it did not work: a page that comes back later must not make that untrue. Unless it has asked again meanwhile, and still waits.
  if (call.onWord.size === 0) call.endAsked = false;
  return { ended: false, reason: "not_confirmed" };
}
