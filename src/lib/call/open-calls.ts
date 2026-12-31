/**
 * The voice calls that are up on this box, as the pages holding them say, and
 * the two things the box may ask of such a page: to end its call, or to pause it.
 *
 * A call lives in one browser page. That page keeps one request open here for
 * as long as the call is up (`holdCall`), so a call exists for the box exactly
 * while its page answers for it, and an end asked for by the assistant goes to
 * that page alone and at once, not to every open desktop at its next poll of
 * the notice ring. It is over when the page says so (`callOver`), which it does
 * after its microphone is off: nothing here reports an end nobody confirmed.
 * A pause (`pauseCall`) is asked for and confirmed the same way; the page stays
 * here through it, and only its own button goes on with the call.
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

type Asked = "end" | "pause";
/** The page's word on what it was asked for: its call is over, is paused, or goes on as it was. */
type Word = "over" | "paused" | "stays";

interface OpenCall {
  user: string | null;
  sessionKey: string;
  seenAt: number;
  /** Answers the request the page is waiting on, with what it is asked for or with nothing. */
  answer: ((asked: Asked | null) => void) | null;
  /** What the page was told last: its word is about that. */
  got: Asked | null;
  /** Who waits for the page's word, and on what. */
  onWord: Map<(word: Word) => void, Asked>;
}

const key: unique symbol = Symbol.for("clawbox.open-calls");
const runtime = globalThis as typeof globalThis & { [key]?: { open: Map<string, OpenCall>; over: Map<string, number>; overAt: Map<string | null, number> } };
// One book for every route's bundle of this module. `over`: when each call of the last minute ended; `overAt`: when each person's last one did.
const book = runtime[key] ??= { open: new Map(), over: new Map(), overAt: new Map() };

/** What the page still has to be told. An end goes before a pause, and neither is gone with the word on the other. */
const pending = (call: OpenCall): Asked | null => {
  const asked = [...call.onWord.values()];
  return asked.includes("end") ? "end" : asked[0] ?? null;
};

/** Test seam. */
export function resetOpenCalls(): void {
  for (const call of book.open.values()) call.answer?.(null);
  book.open.clear();
  book.over.clear();
  book.overAt.clear();
}

/** That person's calls that are up. What is in the book of theirs besides them has gone silent. */
function openCalls(user: string | null): OpenCall[] {
  const up: OpenCall[] = [];
  for (const [id, call] of book.open) {
    // A page that was asked to end its call has nothing to ask meanwhile: it says goodbye, and its word is waited for.
    const silentMs = call.answer || call.onWord.size ? 0 : Date.now() - call.seenAt;
    if (silentMs > CALL_JUST_ENDED_MS) book.open.delete(id);
    else if (silentMs <= CALL_GRACE_MS && call.user === user) up.push(call);
  }
  return up;
}

/** Whether that person has a call up. */
export const hasOpenCall = (user: string | null): boolean => openCalls(user).length > 0;
export const lastCallOverAt = (user: string | null): number | null => book.overAt.get(user) ?? null;

const answerWith = (asked: Asked | null) => ({ end: asked === "end", ...(asked === "pause" ? { pause: true } : {}) });

/** The page's word that its call is up. Resolves when the call should end or pause, or after `waitMs` for the page to ask again. */
export function holdCall(callId: string, sessionKey: string, user: string | null, signal: AbortSignal, waitMs = CALL_HOLD_MS): Promise<{ end: boolean; pause?: boolean }> {
  const up = openCalls(user).length;
  let call = book.open.get(callId);
  if (call && call.user !== user) return Promise.resolve({ end: false });
  // Also a request that arrives after its call's last word: a page's two requests may overtake each other.
  if (signal.aborted || (!call && (up >= MAX_OPEN || Date.now() - (book.over.get(callId) ?? -Infinity) <= CALL_JUST_ENDED_MS))) return Promise.resolve({ end: false });
  if (!call) book.open.set(callId, call = { user, sessionKey, seenAt: Date.now(), answer: null, got: null, onWord: new Map<(word: Word) => void, Asked>() });
  // The same page asking again: its earlier request is one nobody reads.
  call.answer?.(null);
  const asked = pending(call);
  if (asked) {
    call.got = asked;
    return Promise.resolve(answerWith(asked));
  }
  const mine = call;
  return new Promise((resolve) => {
    const answer = (asked: Asked | null) => {
      clearTimeout(timer);
      signal.removeEventListener("abort", gone);
      if (mine.answer === answer) mine.answer = null;
      mine.seenAt = Date.now();
      if (asked) mine.got = asked;
      resolve(answerWith(asked));
    };
    const gone = () => answer(null);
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
  call.answer?.(null);
  for (const heard of call.onWord.keys()) heard("over");
}

/** The page's word that it does not do as asked: the owner only said goodbye, or there is nothing to pause yet. */
export const callStays = (callId: string, user: string | null): void => callGoesOn(callId, user, "stays");
/** The page's word that its call is paused: nobody is heard in it. */
export const callPaused = (callId: string, user: string | null): void => callGoesOn(callId, user, "paused");

function callGoesOn(callId: string, user: string | null, word: Word): void {
  const call = book.open.get(callId);
  if (!call || call.user !== user) return;
  const about = word === "paused" ? "pause" : call.got;
  for (const [heard, what] of call.onWord) if (what === about) heard(word);
}

export type EndCallAnswer =
  /** `already`: it had ended by itself, or by the owner's hand, a moment before. */
  | { ended: true; already: boolean }
  | { ended: false; reason: "no_call" | "several_calls" | "not_confirmed" | "only_goodbye" | "asker_unknown" };

export type PauseCallAnswer =
  | { paused: true }
  | { paused: false; reason: "no_call" | "several_calls" | "not_confirmed" | "not_now" | "asker_unknown" };

/** Ask a page for one of the two, and wait for its word on it; null when none comes in time. */
function askPage(call: OpenCall, what: Asked, waitMs: number): Promise<Word | null> {
  // Once nobody waits any more the assistant has said that it did not work: a page that comes back later must not make that untrue.
  return new Promise<Word | null>((resolve) => {
    const heard = (said: Word | null) => { clearTimeout(timer); call.onWord.delete(heard); resolve(said); };
    const timer = setTimeout(() => heard(null), waitMs);
    call.onWord.set(heard, what);
    call.answer?.(what);
  });
}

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
  const word = await askPage(call, "end", waitMs);
  if (word === "over") return { ended: true, already: false };
  return { ended: false, reason: word === "stays" ? "only_goodbye" : "not_confirmed" };
}

/** Ask that page to pause the call, and wait for its word that it is paused. */
export async function pauseCall(user: string | null, waitMs = CALL_END_WAIT_MS): Promise<PauseCallAnswer> {
  const [call, another] = openCalls(user);
  if (!call) return { paused: false, reason: [...book.open.values()].some((silent) => silent.user === user) ? "not_confirmed" : "no_call" };
  if (another) return { paused: false, reason: "several_calls" };
  const word = await askPage(call, "pause", waitMs);
  if (word === "paused") return { paused: true };
  return { paused: false, reason: word === "over" ? "no_call" : word === "stays" ? "not_now" : "not_confirmed" };
}
