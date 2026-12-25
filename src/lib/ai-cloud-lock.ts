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

export * from "@/lib/ai-cloud-lock-shared";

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
  if (!read.known) return { locked: true, pinned: false };
  return cloudAiLockFrom(read.value);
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
  return read.known ? cloudAiLockFrom(read.value).locked : true;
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

/** The lock as it was before OpenClaw's Local-only mode took it: a stored lock, or `false` for none. */
const LOCAL_ONLY_SAVED_LOCK_KEY = "local_only_saved_lock";

/**
 * The lock's part of switching OpenClaw's Local-only mode (TASK-4000), for the
 * caller to store in the SAME write as the mode, so the two can never disagree.
 * Off gives back only what On found: a lock set by hand, before the mode or
 * during it (only a pin tells the second one from ours), stays on.
 */
export async function localOnlyLockEntries(enabled: boolean): Promise<Record<string, unknown>> {
  const now = cloudAiLockFrom(await get(AI_CLOUD_LOCK_KEY));
  if (enabled) {
    return {
      [LOCAL_ONLY_SAVED_LOCK_KEY]: storedCloudAiLock(now) ?? false,
      [AI_CLOUD_LOCK_KEY]: storedCloudAiLock({ locked: true, pinned: now.pinned }),
    };
  }
  const before = await get(LOCAL_ONLY_SAVED_LOCK_KEY);
  return {
    [LOCAL_ONLY_SAVED_LOCK_KEY]: undefined,
    ...(before === undefined || now.pinned ? {} : { [AI_CLOUD_LOCK_KEY]: storedCloudAiLock(cloudAiLockFrom(before)) }),
  };
}

/**
 * The lock for a box whose Local-only mode was switched on before the mode took
 * it. Asked at every web-server start, which an update is too; answers whether
 * it wrote.
 */
export async function adoptLocalOnlyLock(): Promise<boolean> {
  const { known, values } = await getKnownMany(["local_only_mode", LOCAL_ONLY_SAVED_LOCK_KEY]);
  if (!known || !values.local_only_mode || values[LOCAL_ONLY_SAVED_LOCK_KEY] !== undefined) return false;
  await setMany(await localOnlyLockEntries(true));
  return true;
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
