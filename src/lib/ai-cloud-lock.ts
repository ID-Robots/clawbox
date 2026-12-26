/**
 * The local-only AI lock, server side (TASK-2501). SERVER ONLY.
 *
 * The contract later work builds on:
 *
 *   - `isCloudAiLocked()` — the one question every cloud AI path asks first.
 *   - `assertCloudAiUnlocked()` / `CloudAiLockedError` — refuse with the
 *     `cloud_ai_locked` code; `cloudAiLockedResponse()` is the route form.
 *   - `resolveClawaiToken()` (src/lib/harness/credentials.ts) answers null
 *     for AI use under the lock; `resolveClawaiEntitlementToken()` keeps
 *     answering for what only proves the box is linked (the usage meter, the
 *     Store, sign-out, the edition swap).
 *
 * What the lock means, and the pure rules, are in ai-cloud-lock-shared.ts.
 */

import { NextResponse } from "next/server";
import { get, getKnown, getKnownSync, getKnownMany, set, setMany } from "@/lib/config-store";
import {
  AI_CLOUD_LOCK_KEY,
  CLOUD_AI_LOCKED_CODE,
  CLOUD_AI_LOCKED_MESSAGE,
  cloudAiLockFrom,
  storedCloudAiLock,
  type CloudAiLockState,
} from "@/lib/ai-cloud-lock-shared";
import { withLocalAiTransitionLock } from "@/lib/local-ai-transition-lock";

export * from "@/lib/ai-cloud-lock-shared";

/**
 * Local-only mode is on and its lock could not be stored yet: locked until it
 * is. On globalThis: the start hook and the routes each load this module.
 */
const unsettled = ((globalThis as { __clawboxUnsettledLock?: { localOnlyLock: boolean } }).__clawboxUnsettledLock ??= { localOnlyLock: false });

/**
 * The lock as stored, failing CLOSED. An absent store (no data/config.json
 * yet) is known and empty, so unlocked — the state every box ships in. A store
 * that is there and cannot be read (EACCES, a torn or corrupt file) is not
 * known to be unlocked: it reads as locked until it reads again, because on
 * OpenClaw the ClawBox credential lives in openclaw.json, which an unreadable
 * data/config.json does not take away. `getKnown` reports every read failure
 * itself; it throws only where the store module has no tri-state reader at
 * all, and that store is read the plain way.
 */
export async function readCloudAiLock(): Promise<CloudAiLockState> {
  let read: { value: unknown; known: boolean };
  try {
    read = await getKnown(AI_CLOUD_LOCK_KEY);
  } catch {
    try {
      return cloudAiLockFrom(await get(AI_CLOUD_LOCK_KEY));
    } catch {
      return cloudAiLockFrom(undefined);
    }
  }
  const lock = cloudAiLockFrom(read.value);
  return read.known && (lock.locked || !unsettled.localOnlyLock) ? lock : { locked: true, pinned: false };
}

/** Is cloud AI locked on this box? Read per call: the owner can flip it at any time. */
export async function isCloudAiLocked(): Promise<boolean> {
  return (await readCloudAiLock()).locked;
}

/**
 * The same question, answered synchronously and by the same rules, for a step
 * that cannot await — a coding run's exit handler deciding whether to start
 * its retry or its carry-on as a new cloud process.
 */
export function isCloudAiLockedSync(): boolean {
  let read: { value: unknown; known: boolean };
  try {
    read = getKnownSync(AI_CLOUD_LOCK_KEY);
  } catch {
    return false;
  }
  return read.known && !unsettled.localOnlyLock ? cloudAiLockFrom(read.value).locked : true;
}

/**
 * Write the lock. Unlocked removes the key. Hermes transcribes channel voice
 * notes by a setting of its own, which has to follow (TASK-3994); a lock stored
 * by any other write must call `reconcileHermesChannelAudio` itself.
 */
export async function writeCloudAiLock(state: CloudAiLockState): Promise<void> {
  await set(AI_CLOUD_LOCK_KEY, storedCloudAiLock(state));
  const { reconcileHermesChannelAudio } = await import("@/lib/stt-channel");
  if (!(await reconcileHermesChannelAudio())) {
    console.error(
      `[cloud-ai-lock] the lock is stored (${state.locked ? "on" : "off"}), but Hermes was not told: until the next web-server start a channel voice note is transcribed where it was before, which can be the cloud of a transcription key set up in Hermes`,
    );
  }
}

/**
 * Was the lock on before the Local-only mode was? The key the Hermes half keeps
 * too (src/lib/hermes-local-only.ts). On OpenClaw `false` is stored as well:
 * with no answer at all, the mode went on before it held the lock.
 */
const KEPT_LOCK_KEY = "local_only_kept_lock";

/**
 * The lock's part of switching OpenClaw's Local-only mode (TASK-4000), for the
 * caller to store in the SAME write as the mode, so the two can never disagree.
 * Off takes away only the lock On set: one that was on before, or that was
 * pinned meanwhile, stays.
 */
export async function localOnlyLockEntries(enabled: boolean): Promise<Record<string, unknown>> {
  const now = cloudAiLockFrom(await get(AI_CLOUD_LOCK_KEY));
  if (enabled) {
    // `false` with the mode off: an earlier version's Off left our lock behind.
    const ours = (await get(KEPT_LOCK_KEY)) === false;
    return { [KEPT_LOCK_KEY]: now.locked && !ours, [AI_CLOUD_LOCK_KEY]: storedCloudAiLock({ locked: true, pinned: now.pinned }) };
  }
  const own = (await get(KEPT_LOCK_KEY)) === false && !now.pinned;
  return { [KEPT_LOCK_KEY]: undefined, ...(own ? { [AI_CLOUD_LOCK_KEY]: undefined } : {}) };
}

/**
 * The lock for a box whose Local-only mode was switched on before the mode took
 * it. Asked at every web-server start, which an update is too; answers whether
 * it wrote, and throws where the store cannot say or take it.
 */
export async function adoptLocalOnlyLock(): Promise<boolean> {
  const { known, values } = await getKnownMany(["local_only_mode", KEPT_LOCK_KEY]);
  if (!known) throw new Error("the settings could not be read");
  if (!values.local_only_mode || values[KEPT_LOCK_KEY] !== undefined) return false;
  await setMany(await localOnlyLockEntries(true));
  return true;
}

/** That, asked again until it is settled: the first answer is awaited, a store that fails then must not leave the cloud open once it is back. */
export async function settleLocalOnlyLock(retryMs = 2_000, retrying = false): Promise<void> {
  try {
    // In turn with the switch, which may be turning the mode off just now.
    if (await withLocalAiTransitionLock(adoptLocalOnlyLock)) console.log("[ai-cloud-lock] Local-only mode is on: the cloud AI lock is on with it now");
    unsettled.localOnlyLock = false;
  } catch (err) {
    unsettled.localOnlyLock = true;
    if (!retrying) console.error("[ai-cloud-lock] could not set the lock for Local-only mode yet, trying again:", err instanceof Error ? err.message : err);
    setTimeout(() => void settleLocalOnlyLock(retryMs, true), retryMs).unref();
  }
}

/** Thrown by a cloud AI path the lock refused. `code` is always `cloud_ai_locked`. */
export class CloudAiLockedError extends Error {
  readonly code = CLOUD_AI_LOCKED_CODE;
  constructor(message: string = CLOUD_AI_LOCKED_MESSAGE) {
    super(message);
    this.name = "CloudAiLockedError";
  }
}

export function isCloudAiLockedError(err: unknown): err is CloudAiLockedError {
  return err instanceof CloudAiLockedError
    || (typeof err === "object" && err !== null && (err as { code?: unknown }).code === CLOUD_AI_LOCKED_CODE);
}

/** Throw `CloudAiLockedError` when the lock is on. The first line of every cloud AI call. */
export async function assertCloudAiUnlocked(message?: string): Promise<void> {
  if (await isCloudAiLocked()) throw new CloudAiLockedError(message);
}

/** The JSON body a route answers a locked cloud AI request with. */
export function cloudAiLockedBody(message: string = CLOUD_AI_LOCKED_MESSAGE): { error: string; code: typeof CLOUD_AI_LOCKED_CODE } {
  return { error: message, code: CLOUD_AI_LOCKED_CODE };
}

/** 409 `cloud_ai_locked`: the request is fine, the box's policy refuses where it would go. */
export function cloudAiLockedResponse(message?: string): NextResponse {
  return NextResponse.json(cloudAiLockedBody(message), { status: 409, headers: { "Cache-Control": "no-store" } });
}
