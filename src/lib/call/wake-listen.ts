import { useSyncExternalStore } from "react";
import { readCaptureAvailability } from "@/lib/chat-voice-input";
import { CALL_REQUEST_MS } from "@/lib/ui-events";
import { CALL_LOCK, forgetCall, hadCall, isCallLineTaken, isCallPaused, WAKE_LOCK } from "./call-state";
import { openWakeMic, type WakeMic } from "./wake-mic";
import type { WakePhrase } from "./wake-phrases";
import type { WakeStatus } from "./wake-store";
import type { WakeWorkerAnswer, WakeWorkerRequest } from "./wake-worker";

/**
 * Waiting for the wake phrase, as this page does it. Until it is said there is
 * no request that carries sound: the models are fetched, the microphone goes
 * to the worker, and the worker answers yes.
 */

/**
 * `off`: this page holds no microphone. `listening`: its sound reaches the
 * detector. `press`: the browser wants a press on the page first. The rest is
 * why it cannot listen; `mic_busy`: the microphone could not be opened;
 * `silent`: it is open and brings no sound; `no_model`: the phrase's files are
 * missing on the box, or damaged.
 */
export type WakeListening = "off" | "starting" | "listening" | "press" | "insecure" | "denied" | "no_mic" | "mic_busy" | "silent" | "no_model" | "failed";

export interface WakePage {
  /** The owner's choice, kept in THIS browser: another one of theirs, or the box's own screen, has its own. */
  on: boolean;
  listening: WakeListening;
  phrase: string;
  /** The last sound that opened a call, until the page closes: the owner may say it was a mistake. */
  heard: WakeHeard | null;
  /** The box takes in recordings, or this page learns from them: it goes on when Settings is closed. */
  training: boolean;
  /** Why the last recording or training came to nothing, for whichever Settings panel is open then. */
  said: WakeSaid | null;
  /** One more: whoever listens starts anew, and Settings asks the box again. */
  round: number;
}

export type WakeSaid = readonly [key: string, english: string, params?: Record<string, string>];

/** With the `voice` of the box when the listening began: recordings deleted since take it with them. */
export interface WakeHeard { pcm: ArrayBuffer; voice: string }

/** After a start, the same words again are the same phrase; and until the chat has called, or said why not, nobody listens. */
export const WAKE_COOLDOWN_MS = CALL_REQUEST_MS + 1_000;

const ON_KEY = "clawbox-wake-word";
const readOn = () => { try { return window.localStorage.getItem(ON_KEY) === "on"; } catch { return false; } };

/** Written at every choice of a phrase, for the other tabs. Which one it is, the box knows. */
const PHRASE_KEY = "clawbox-wake-phrase";

const OFF: WakePage = Object.freeze({ on: false, listening: "off", phrase: "", heard: null, training: false, said: null, round: 0 });
let page: WakePage | null = null;
const watchers = new Set<() => void>();

const readPage = () => (page ??= { ...OFF, on: readOn() });
export function setWakePage(change: Partial<WakePage>): void {
  page = { ...readPage(), ...change };
  for (const watcher of [...watchers]) watcher();
}
export const retryWakeWord = () => setWakePage({ round: readPage().round + 1 });
/** What was heard last was the phrase before. */
const phraseChanged = () => { setWakePage({ heard: null }); retryWakeWord(); };
/** The choice of another tab that was followed last: every watcher hears of it. */
let followed: string | null = null;
function watchPage(watcher: () => void): () => void {
  const onStorage = (event: StorageEvent) => {
    // Turned off in another tab: off in this one too.
    if (event.key === ON_KEY || event.key === null) setWakePage({ on: readOn() });
    // And the phrase chosen there is this one's.
    if (event.key === PHRASE_KEY && event.newValue !== followed) { followed = event.newValue; phraseChanged(); }
  };
  watchers.add(watcher);
  window.addEventListener("storage", onStorage);
  return () => { watchers.delete(watcher); window.removeEventListener("storage", onStorage); };
}
export const useWakePage = () => useSyncExternalStore(watchPage, readPage, () => OFF);

export function switchWakeWord(on: boolean): void {
  try { if (on) window.localStorage.setItem(ON_KEY, "on"); else window.localStorage.removeItem(ON_KEY); } catch { /* for this page only, then */ }
  setWakePage({ on });
}

/** The page's one line, or the microphone's lock, is held meanwhile: a box that never answers must not keep it. */
export const WAKE_ANSWER_MS = 30_000;

const ROUTE = "/setup-api/call/wake-word";
export const phraseQuery = (phrase: WakePhrase) => `?phrase=${encodeURIComponent(phrase)}`;

/** What the box has for the owner's phrase, or for another one. */
export async function readWakeWord(signal?: AbortSignal, phrase?: WakePhrase): Promise<WakeStatus> {
  const late = AbortSignal.timeout(WAKE_ANSWER_MS);
  const res = await fetch(`${ROUTE}${phrase ? phraseQuery(phrase) : ""}`, { cache: "no-store", signal: signal ? AbortSignal.any([signal, late]) : late });
  if (!res.ok) throw new Error(String(res.status));
  return (await res.json()) as WakeStatus;
}

export async function sendWakeWord(query: string, method: string, body?: BodyInit): Promise<WakeStatus> {
  const res = await fetch(`${ROUTE}${query}`, { method, body, signal: AbortSignal.timeout(WAKE_ANSWER_MS) });
  if (!res.ok) throw new Error(String(res.status));
  return (await res.json()) as WakeStatus;
}

export const startWakeWorker = () => new Worker(new URL("./wake-worker.ts", import.meta.url), { type: "module" });

/**
 * The owner's choice, for every browser of theirs. This one loads the phrase's
 * models first: one that cannot be listened for is refused, and the last one
 * goes on. Whether anybody listens is not touched by it.
 */
export async function chooseWakePhrase(phrase: WakePhrase): Promise<WakeStatus> {
  const late = AbortSignal.timeout(LOAD_MS);
  const { version } = await readWakeWord(late, phrase);
  if (!version) throw new Error("no model");
  const worker = startWakeWorker();
  try {
    await new Promise<void>((loaded, refuse) => {
      late.addEventListener("abort", () => refuse(late.reason), { once: true });
      worker.onerror = () => refuse(new Error("worker"));
      worker.onmessage = ({ data }: MessageEvent<WakeWorkerAnswer>) => { if (data.t === "loaded") loaded(); else refuse(new Error(data.t)); };
      worker.postMessage({ t: "load", phrase, version } satisfies WakeWorkerRequest);
    });
  } finally {
    worker.terminate();
  }
  const status = await sendWakeWord(phraseQuery(phrase), "PATCH").catch(async (err) => {
    // The answer may be all that was lost.
    const now = await readWakeWord();
    if (now.phrase !== phrase) throw err;
    return now;
  });
  try { window.localStorage.setItem(PHRASE_KEY, `${phrase} ${Date.now()}`); } catch { /* the other tabs find out when they listen anew */ }
  phraseChanged();
  return status;
}

export function micTrouble(err: unknown): Extract<WakeListening, "denied" | "no_mic" | "failed"> {
  const name = err instanceof Error || err instanceof DOMException ? err.name : "";
  if (name === "NotFoundError" || name === "OverconstrainedError") return "no_mic";
  return name === "NotAllowedError" || name === "NotReadableError" || name === "SecurityError" ? "denied" : "failed";
}

/** The models and what runs them, some 20 MB the first time, over a slow connection too. */
const LOAD_MS = 3 * 60_000;

/** The call that has just ended may hold the microphone for a moment longer, where the system gives it to one at a time: it is asked for again until then. */
const MIC_FREE_MS = 10_000;
const MIC_AGAIN_MS = 500;
/** An open microphone without a sound by then is muted, or none at all. */
const SOUND_MS = 5_000;
/** How often a page that listens asks whether another browser has chosen another phrase. */
const PHRASE_MS = 60_000;

/** Held by another program is no refusal: it is free again later. */
function wakeTrouble(err: unknown): Extract<WakeListening, "denied" | "no_mic" | "mic_busy" | "failed"> {
  return err instanceof DOMException && err.name === "NotReadableError" ? "mic_busy" : micTrouble(err);
}

async function openFreeMic(lost: () => void, signal: AbortSignal): Promise<WakeMic> {
  const until = Date.now() + MIC_FREE_MS;
  for (;;) {
    try {
      return await openWakeMic(lost, signal);
    } catch (err) {
      if (wakeTrouble(err) !== "mic_busy" || Date.now() >= until) throw err;
      await new Promise((done) => setTimeout(done, MIC_AGAIN_MS));
      signal.throwIfAborted();
    }
  }
}

/** What lets sound through: with a finger it is the lifting that counts. */
export const PRESSES = ["pointerdown", "pointerup", "keydown"] as const;

/** From the models to the phrase, or to `signal`. The microphone is the last thing opened and the first closed. `say`: what it is at, for the page unless it is only tried out. */
async function listenOnce(signal: AbortSignal, heard: (sound: WakeHeard) => void, say = (listening: WakeListening) => setWakePage({ listening })): Promise<void> {
  say("starting");
  // Given up with the listening: the wait for it would keep the lock from the next one.
  const status = await readWakeWord(signal);
  if (signal.aborted) return;
  const { phrase, version } = status;
  setWakePage({ phrase });
  if (!version) { say("no_model"); return; }
  const worker = startWakeWorker();
  const send = (request: WakeWorkerRequest, transfer: Transferable[] = []) => worker.postMessage(request, transfer);
  let mic: WakeMic | null = null;
  let hearing = false;
  let silent: ReturnType<typeof setTimeout> | undefined;
  const shut = new AbortController();
  await new Promise<void>((done) => {
    let over = false;
    const end = (listening: WakeListening) => {
      if (over) return;
      over = true;
      clearTimeout(late);
      clearTimeout(silent);
      clearInterval(asks);
      // Before there is a `mic` too: it may be on already while it is opening.
      shut.abort();
      mic?.stop();
      worker.terminate();
      for (const press of PRESSES) window.removeEventListener(press, onPress);
      say(listening);
      done();
    };
    // It stays open: the sound may come yet.
    const awaitSound = () => { if (!over && !hearing) silent ??= setTimeout(() => say("silent"), SOUND_MS); };
    const onPress = () => { void mic?.resume().then(awaitSound, () => {}); };
    // Files that never arrive must not keep the lock: it is tried again like any other failure.
    const late = setTimeout(() => end("failed"), LOAD_MS);
    const asks = setInterval(() => void readWakeWord(shut.signal).then((now) => { if (!over && now.phrase !== phrase) phraseChanged(); }, () => {}), PHRASE_MS);
    signal.addEventListener("abort", () => end("off"), { once: true });
    worker.onerror = () => end("failed");
    worker.onmessage = async ({ data }: MessageEvent<WakeWorkerAnswer>) => {
      if (over) return;
      if (data.t === "failed" || data.t === "no_model") end(data.t);
      if (data.t === "hearing") {
        hearing = true;
        forgetCall();
        clearTimeout(silent);
        say("listening");
      }
      if (data.t === "heard") { end("off"); heard({ pcm: data.pcm, voice: status.voice }); }
      if (data.t !== "loaded") return;
      clearTimeout(late);
      try {
        const opened = await openFreeMic(() => end("no_mic"), shut.signal);
        if (over) { opened.stop(); return; }
        mic = opened;
        send({ t: "listen", chunks: opened.chunks, check: status.check }, [opened.chunks]);
        if (!opened.waiting) { awaitSound(); return; }
        say("press");
        for (const press of PRESSES) window.addEventListener(press, onPress);
        // On a slow device the sound may start late, without a press.
        onPress();
      } catch (err) {
        end(wakeTrouble(err));
      }
    };
    send({ t: "load", phrase, version });
  });
}

/**
 * Whether the phrase is heard until `signal` ends it, or it cannot listen: for
 * trying it out. No call comes of it, and neither the crab nor the sign hears
 * of it. Whoever asks holds the page's line, so nobody else listens meanwhile.
 */
export async function tryWakePhrase(signal: AbortSignal, say: (listening: WakeListening) => void): Promise<boolean> {
  let found = false;
  await listenOnce(signal, () => { found = true; }, say);
  return found;
}

/** Resolves when the rest is over, or given up. */
const rested = (until: number, signal: AbortSignal) => new Promise<void>((done) => {
  const left = Math.min(until - Date.now(), WAKE_COOLDOWN_MS); // whatever becomes of the computer's clock
  if (left <= 0 || signal.aborted) { done(); return; }
  const timer = setTimeout(done, left);
  signal.addEventListener("abort", () => { clearTimeout(timer); done(); }, { once: true });
});

/** Resolves once no tab has a call. A page that is not secure cannot ask. */
export const callsOver = async (signal: AbortSignal) => { await navigator.locks?.request(CALL_LOCK, { signal }, () => {}); };
/** Whether another tab has a call now, or records the owner's voice: this page's own line is not meant. */
export async function isCallElsewhere(): Promise<boolean> {
  const { held = [] } = (await navigator.locks?.query().catch(() => null)) ?? {};
  return held.filter(({ name, mode }) => name === CALL_LOCK && mode === "shared").length > (isCallLineTaken() ? 1 : 0);
}

/**
 * Listen for the phrase (`heard`) until `signal` ends it, or it cannot. After
 * the phrase it rests (`rest`, kept by the page: the call may be over sooner).
 * Of all the tabs of a browser one listens; the others wait for it to stop,
 * and all of them for the calls of every tab to be over. Not for this page's
 * own call while it is paused: the phrase goes on with it, so this tab listens
 * first. It does so after its own call as well: a tab behind it has stood in
 * line since the call began, and would answer with a call nobody sees.
 */
export async function listenForPhrase(signal: AbortSignal, heard: (sound: WakeHeard) => void, rest = { until: 0 }): Promise<void> {
  if (readCaptureAvailability() === "insecure") { setWakePage({ listening: "insecure" }); return; }
  // Until it hears: an attempt that failed does not lose the turn to the tab behind it.
  const comesFirst = () => hadCall() && document.visibilityState === "visible";
  let ownPause = isCallPaused();
  let first = ownPause || comesFirst();
  while (!signal.aborted) {
    const mine = new AbortController();
    const stop = () => mine.abort();
    signal.addEventListener("abort", stop, { once: true });
    try {
      // Before it takes the lock away: another tab may need it for a call of its own that is paused.
      if (first && !ownPause) { await callsOver(signal); first = comesFirst(); }
      await navigator.locks.request(WAKE_LOCK, first ? { steal: true } : { signal }, async () => {
        if (!ownPause) await callsOver(mine.signal);
        for (let said = true; said;) {
          // With the lock: the other tabs rest as well, until the call takes it away.
          await rested(rest.until, mine.signal);
          said = false;
          if (!mine.signal.aborted) await listenOnce(mine.signal, (sound) => { said = true; rest.until = Date.now() + WAKE_COOLDOWN_MS; heard(sound); });
        }
      });
      return;
    } catch (err) {
      // The lock was taken for a call: stand in line for it again.
      if (!(err instanceof DOMException && err.name === "AbortError")) {
        if (!signal.aborted) setWakePage({ listening: "failed" });
        return;
      }
    } finally {
      mine.abort();
      signal.removeEventListener("abort", stop);
      ownPause = first = false;
    }
  }
}
