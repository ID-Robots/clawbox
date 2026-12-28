import { randomUUID } from "node:crypto";
import { get, set } from "@/lib/config-store";
import { getActiveHarness } from "@/lib/harness";
import { appendTranscript } from "@/lib/harness/transcript-store";
import { GatewayWsUnavailableError, gatewayWsSessionCall } from "@/lib/openclaw-gateway-ws";
import { createSerialLock, type SerialLock } from "@/lib/serial-lock";
import { hasOpenCall, lastCallOverAt } from "./open-calls";
import { readCallReadiness } from "./readiness";
import {
  inQuietHours,
  ringSettingsFrom,
  sameThing,
  type CallState,
  type IncomingRing,
  type RingAnswer,
  type RingKind,
  type RingOutcome,
  type RingRefusal,
  type RingReply,
  type RingSettings,
} from "./ring-rules";

/**
 * The assistant rings the owner (TASK-4064).
 *
 * The box holds the ring and decides whether there may be one; the owner's open
 * pages ask it what is ringing (`currentRing`), show it, and bring back what the
 * owner pressed (`settleRing`). Nothing here opens a microphone or starts a
 * call: that is the page's, after the owner's own tap on Answer. Whatever comes
 * of it, the text ends up in the owner's chat, put there by the box, so that
 * nothing depends on the assistant remembering to.
 */

/** The owner's own: a ClawBox user's call neither stops a ring nor answers one. */
const callIsUp = () => hasOpenCall(null);

export const CALL_RING_KEY = "call_ring";
export const CALL_RING_LOG_KEY = "call_ring_log";
/** A browser wakes a tab in the background once a minute: a shorter ring could pass one by. */
export const RING_MS = 60_000;
/** For this long the same thing does not ring twice. */
export const RING_REPEAT_MS = 7 * 24 * 60 * 60_000;
/** A gateway that was away when the text was due gets it later, but not after a day. */
const CHAT_LATE_MS = 24 * 60 * 60_000;
const CHAT_RETRY_MS = 60_000;
/** From Answer until the page says its call is up: 20 s for its chat to open, 20 s for the call to connect. */
const OPENING_MS = 40_000;

interface Ring {
  id: string;
  about: string;
  topic: string;
  kind: RingKind;
  name: string | null;
  at: number;
  outcome: RingOutcome | null;
  overAt: number | null;
  /** The page whose Answer counted: it alone may ask again, or take it back. */
  by?: string;
  /** `null`: due; `false`: on its way, or not known to have arrived, and never sent again: rather no line than the same one twice. */
  inChat: boolean | null;
}

const key: unique symbol = Symbol.for("clawbox.call-ring");
const runtime = globalThis as typeof globalThis & { [key]?: { lock: SerialLock; toldAt: Map<string, number> } };
// One for every route's bundle of this module.
const mine = runtime[key] ??= { lock: createSerialLock(), toldAt: new Map() };

export async function readRingSettings(): Promise<RingSettings> {
  return ringSettingsFrom(await get(CALL_RING_KEY));
}

export async function writeRingSettings(settings: RingSettings): Promise<void> {
  // In the lock a ring is placed under: one asked for at this moment is placed before, and ended here, or refused after.
  await mine.lock(async () => {
    await set(CALL_RING_KEY, settings);
    if (settings.enabled) return;
    // Switched off while it rings: that one is over too, on every screen and for good.
    const log = await readLog();
    if (log.some((ring) => !isOver(ring))) await set(CALL_RING_LOG_KEY, log.map((ring): Ring => (isOver(ring) ? ring : { ...ring, outcome: "missed", overAt: Date.now() })));
  });
  // The setting is saved, whatever comes of the text.
  void settledLog().catch(() => { /* the next reader does it */ });
}

async function readLog(): Promise<Ring[]> {
  const held = await get(CALL_RING_LOG_KEY);
  return Array.isArray(held) ? (held as Ring[]).filter((ring) => ring && typeof ring.id === "string" && typeof ring.at === "number") : [];
}

const isOver = (ring: Ring) => ring.outcome !== null || Date.now() - ring.at >= RING_MS;

/** Change one ring, unless `change` says there is nothing to change. */
function update(id: string, change: (ring: Ring) => Ring | null): Promise<Ring | null> {
  return mine.lock(async () => {
    const log = await readLog();
    const ring = log.find((one) => one.id === id);
    const next = ring && change(ring);
    if (next) await set(CALL_RING_LOG_KEY, log.map((one) => (one.id === id ? next : one)));
    return next || null;
  });
}

/** Into the owner's main conversation, as the assistant's own line. Null: nobody took it, try again. */
async function putInChat(text: string): Promise<boolean | null> {
  let harness: Awaited<ReturnType<typeof getActiveHarness>>;
  // Nothing was sent yet.
  try { harness = await getActiveHarness(); } catch { return null; }
  try {
    if (harness === "hermes") return await appendTranscript({ role: "assistant", text, timestamp: Date.now() });
    await gatewayWsSessionCall("chat.inject", null, { message: text });
    return true;
  } catch (err) {
    // Any other failure may have come after the line was written: a second try could write it twice.
    return err instanceof GatewayWsUnavailableError && !err.requestSent ? null : false;
  }
}

async function tellInChat(ring: Ring): Promise<void> {
  if (ring.inChat !== null || Date.now() - (mine.toldAt.get(ring.id) ?? 0) < CHAT_RETRY_MS) return;
  mine.toldAt.set(ring.id, Date.now());
  try {
    // Marked before it is written: a box that stops, or cannot store, in between must not write it a second time.
    if (!(await update(ring.id, (held) => (held.inChat === null ? { ...held, inChat: false } : null)))) return;
    const inChat = await putInChat(ring.about);
    if (inChat !== false) await update(ring.id, (held) => ({ ...held, inChat }));
    // Also with no page open to ask; `settledLog` gives up after a day.
    if (inChat === null) setTimeout(() => void settledLog().catch(() => { /* the next reader does it */ }), CHAT_RETRY_MS + 250).unref?.();
  } catch { /* the config store said no */ }
}

/**
 * The rings, with one nobody answered in time marked as missed, also when the
 * owner has started a call meanwhile: it must not ring into that. The timer set
 * by the ring asks for this, and so does every reader: a box restarted in the
 * middle of a ring has no timer.
 */
async function settledLog(): Promise<Ring[]> {
  let log = await readLog();
  const late = log.find((ring) => ring.outcome === null && (isOver(ring) || callIsUp()));
  if (late) {
    await update(late.id, (ring) => (ring.outcome === null ? { ...ring, outcome: "missed", overAt: Math.min(ring.at + RING_MS, Date.now()) } : null));
    log = await readLog();
  }
  for (const ring of log) if (ring.outcome !== null && Date.now() - ring.at < CHAT_LATE_MS) void tellInChat(ring);
  return log;
}

/** At the start of the server: a ring of the run before has no timer any more, and its text may still be due. By then any such ring is over. */
export function armRingsLeftBehind(): void {
  setTimeout(() => void settledLog().catch(() => { /* the next reader does it */ }), RING_MS + 250).unref?.();
}

const sameDay = (a: number, b: number) => new Date(a).toDateString() === new Date(b).toDateString();

interface Asked { about: string; topic: string; kind: RingKind }

/** Every rule, now; the first that says no is the answer. */
async function check({ about, topic, kind }: Asked): Promise<{ log: Ring[]; reason: RingRefusal | null }> {
  const [settings, held] = await Promise.all([readRingSettings(), readLog()]);
  const now = Date.now();
  const log = held.filter((ring) => now - ring.at < RING_REPEAT_MS);
  const no = (reason: RingRefusal) => ({ log, reason });
  if (!settings.enabled) return no("off");
  if (!settings.kinds[kind]) return no("kind_off");
  if (inQuietHours(new Date(now), settings)) return no("quiet");
  if (log.some((ring) => !isOver(ring))) return no("ringing");
  if (log.some((ring) => sameThing(ring.topic, topic) || sameThing(ring.about, about))) return no("repeat");
  if (log.filter((ring) => sameDay(ring.at, now)).length >= settings.perDay) return no("limit");
  const answered = log.findLast((ring) => ring.outcome === "answered")?.overAt ?? 0;
  if (callIsUp() || (now - answered < OPENING_MS && (lastCallOverAt(null) ?? 0) < answered)) return no("in_call");
  return { log, reason: null };
}

/** The assistant asks to ring the owner. */
export async function ringOwner(asked: Asked): Promise<RingAnswer> {
  const { about, topic, kind } = asked;
  await settledLog();
  const early = await check(asked);
  if (early.reason) return { ringing: false, reason: early.reason };
  // Before the lock: it may wait seconds for the gateway, and an answer to a ring must not wait for that.
  const ready = await readCallReadiness("");
  // Also while the box is still finding out: a ring that cannot be answered is none.
  if (!ready.engine) return { ringing: false, reason: "no_engine" };
  return mine.lock(async () => {
    const { log, reason } = await check(asked);
    if (reason) return { ringing: false, reason };
    const ring: Ring = { id: randomUUID(), about, topic, kind, name: ready.assistantName, at: Date.now(), outcome: null, overAt: null, inChat: null };
    await set(CALL_RING_LOG_KEY, [...log, ring]);
    setTimeout(() => void settledLog().catch(() => { /* the next reader does it */ }), RING_MS + 250).unref?.();
    return { ringing: true, seconds: RING_MS / 1000 };
  });
}

/** What a page of the owner's shows now. */
export async function currentRing(): Promise<IncomingRing | null> {
  const ring = (await settledLog()).find((one) => !isOver(one));
  return ring ? { id: ring.id, about: ring.about, name: ring.name, leftMs: ring.at + RING_MS - Date.now() } : null;
}

const OUTCOME: Record<RingReply, RingOutcome> = { answer: "answered", later: "later", decline: "declined", failed: "not_opened" };

/** What the owner pressed. The first screen counts; null when it had stopped ringing by then. */
export async function settleRing(id: string, reply: RingReply, by: string): Promise<{ about: string } | null> {
  const ring = await update(id, (held) => {
    const its = held.outcome === "answered" && held.by === by;
    // The same page's Answer again: it did not hear the box's yes to the first. Not into a call started since.
    if (its && reply === "answer") return callIsUp() ? null : held;
    const allowed = reply === "failed" ? its : !isOver(held) && !(reply === "answer" && callIsUp());
    return allowed ? { ...held, outcome: OUTCOME[reply], overAt: Date.now(), by } : null;
  });
  if (!ring) return null;
  void tellInChat(ring);
  return { about: ring.about };
}

/** For the person who asks (`askerOf`): the ring is the owner's, so a user hears of their own call and nothing else. */
export async function callState(user: string | null): Promise<CallState> {
  if (user !== null) return { state: hasOpenCall(user) ? "running" : "none" };
  if (callIsUp()) return { state: "running" };
  const ring = (await settledLog()).at(-1);
  if (!ring) return { state: "none" };
  if (ring.outcome === null) return { state: "ringing", about: ring.about };
  const last = { about: ring.about, outcome: ring.outcome, at: new Date(ring.at).toISOString(), inChat: ring.inChat === true };
  // Missed until they have talked: an old ring is no news after a call.
  const missed = ring.outcome === "missed" && (lastCallOverAt(null) ?? 0) < ring.at;
  return { state: missed ? "missed" : "none", last };
}
