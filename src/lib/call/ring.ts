import { randomUUID } from "node:crypto";
import { get, set } from "@/lib/config-store";
import { getActiveHarness } from "@/lib/harness";
import { appendTranscript } from "@/lib/harness/transcript-store";
import { GatewayWsUnavailableError, gatewayWsSessionCall } from "@/lib/openclaw-gateway-ws";
import { createSerialLock, type SerialLock } from "@/lib/serial-lock";
import { callIsUp, lastCallOverAt } from "./open-calls";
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

export const CALL_RING_KEY = "call_ring";
export const CALL_RING_LOG_KEY = "call_ring_log";
/** A browser wakes a tab in the background once a minute: a shorter ring could pass one by. */
export const RING_MS = 60_000;
/** For this long the same thing does not ring twice. */
export const RING_REPEAT_MS = 7 * 24 * 60 * 60_000;
/** A gateway that was away when the text was due gets it later, but not after a day. */
const CHAT_LATE_MS = 24 * 60 * 60_000;
const CHAT_RETRY_MS = 60_000;

interface Ring {
  id: string;
  about: string;
  topic: string;
  kind: RingKind;
  name: string | null;
  at: number;
  outcome: RingOutcome | null;
  overAt: number | null;
  /** `null`: not there yet; `false`: it could not be put there. */
  inChat: boolean | null;
}

const key: unique symbol = Symbol.for("clawbox.call-ring");
const runtime = globalThis as typeof globalThis & { [key]?: { lock: SerialLock; telling: Set<string>; toldAt: Map<string, number> } };
// One for every route's bundle of this module.
const mine = runtime[key] ??= { lock: createSerialLock(), telling: new Set(), toldAt: new Map() };

export async function readRingSettings(): Promise<RingSettings> {
  return ringSettingsFrom(await get(CALL_RING_KEY));
}

export async function writeRingSettings(settings: RingSettings): Promise<void> {
  await set(CALL_RING_KEY, settings);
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
  try {
    if ((await getActiveHarness()) === "hermes") return await appendTranscript({ role: "assistant", text, timestamp: Date.now() });
    await gatewayWsSessionCall("chat.inject", null, { message: text });
    return true;
  } catch (err) {
    // Any other failure may have come after the line was written: a second try could write it twice.
    return err instanceof GatewayWsUnavailableError ? null : false;
  }
}

async function tellInChat(ring: Ring): Promise<void> {
  if (ring.inChat !== null || mine.telling.has(ring.id) || Date.now() - (mine.toldAt.get(ring.id) ?? 0) < CHAT_RETRY_MS) return;
  mine.telling.add(ring.id);
  mine.toldAt.set(ring.id, Date.now());
  try {
    const inChat = await putInChat(ring.about);
    if (inChat !== null) await update(ring.id, (held) => ({ ...held, inChat }));
  } catch { /* the config store said no: asked again later */ } finally {
    mine.telling.delete(ring.id);
  }
}

/**
 * The rings, with one nobody answered in time marked as missed. The timer set
 * by the ring asks for this, and so does every reader: a box restarted in the
 * middle of a ring has no timer.
 */
async function settledLog(): Promise<Ring[]> {
  let log = await readLog();
  const late = log.find((ring) => ring.outcome === null && isOver(ring));
  if (late) {
    await update(late.id, (ring) => (ring.outcome === null ? { ...ring, outcome: "missed", overAt: ring.at + RING_MS } : null));
    log = await readLog();
  }
  for (const ring of log) if (ring.outcome !== null && Date.now() - ring.at < CHAT_LATE_MS) void tellInChat(ring);
  return log;
}

const sameDay = (a: number, b: number) => new Date(a).toDateString() === new Date(b).toDateString();

/** The assistant asks to ring the owner. Every rule is checked here, now, and the first that says no is the answer. */
export async function ringOwner({ about, topic, kind }: { about: string; topic: string; kind: RingKind }): Promise<RingAnswer> {
  const no = (reason: RingRefusal): RingAnswer => ({ ringing: false, reason });
  await settledLog();
  return mine.lock(async () => {
    const [settings, held] = await Promise.all([readRingSettings(), readLog()]);
    const now = Date.now();
    const log = held.filter((ring) => now - ring.at < RING_REPEAT_MS);
    if (!settings.enabled) return no("off");
    if (!settings.kinds[kind]) return no("kind_off");
    if (inQuietHours(new Date(now), settings)) return no("quiet");
    if (log.some((ring) => !isOver(ring))) return no("ringing");
    if (log.some((ring) => sameThing(ring.topic, topic) || sameThing(ring.about, about))) return no("repeat");
    if (log.filter((ring) => sameDay(ring.at, now)).length >= settings.perDay) return no("limit");
    if (callIsUp()) return no("in_call");
    const ready = await readCallReadiness("");
    if (!ready.engine && ready.reason) return no("no_engine");
    const ring: Ring = { id: randomUUID(), about, topic, kind, name: ready.assistantName, at: Date.now(), outcome: null, overAt: null, inChat: null };
    await set(CALL_RING_LOG_KEY, [...log, ring]);
    setTimeout(() => void settledLog().catch(() => { /* the next reader does it */ }), RING_MS + 250).unref?.();
    return { ringing: true, seconds: RING_MS / 1000 };
  });
}

/** What a page of the owner's shows now. */
export async function currentRing(): Promise<IncomingRing | null> {
  const ring = (await settledLog()).find((one) => !isOver(one));
  return ring ? { id: ring.id, about: ring.about, name: ring.name } : null;
}

const OUTCOME: Record<RingReply, RingOutcome> = { answer: "answered", later: "later", decline: "declined" };

/** What the owner pressed. The first screen counts; null when it had stopped ringing by then. */
export async function settleRing(id: string, reply: RingReply): Promise<{ about: string } | null> {
  const ring = await update(id, (held) => (isOver(held) ? null : { ...held, outcome: OUTCOME[reply], overAt: Date.now() }));
  if (!ring) return null;
  void tellInChat(ring);
  return { about: ring.about };
}

export async function callState(): Promise<CallState> {
  if (callIsUp()) return { state: "running" };
  const ring = (await settledLog()).at(-1);
  if (!ring) return { state: "none" };
  if (ring.outcome === null) return { state: "ringing", about: ring.about };
  const last = { about: ring.about, outcome: ring.outcome, at: new Date(ring.at).toISOString(), inChat: ring.inChat === true };
  // Missed until they have talked: an old ring is no news after a call.
  const missed = ring.outcome === "missed" && (lastCallOverAt() ?? 0) < ring.at;
  return { state: missed ? "missed" : "none", last };
}
