/**
 * Two-factor sign-in for the box OWNER's login (TASK-3114). SERVER ONLY.
 *
 * TOTP as RFC 6238 says it (HMAC-SHA1, 6 digits, 30 s steps, the key shown as
 * an `otpauth://` QR code and as base32 text), so Google Authenticator, Authy
 * and 1Password all read it. Node's crypto is all it needs.
 *
 * THE FILE IS THE STATE. `data/two-factor.json` (0600) holds the key, the last
 * step a code was accepted for, and the SHA-256 of each unused recovery code.
 * No file: two-factor sign-in is off, and the login is exactly the password
 * login it always was. A file that cannot be read or parsed is NOT "off": the
 * login refuses and names the on-box command (`twoFactorOffCommand`), which is
 * deleting this one file as root, and changes nothing else. There is no HTTP
 * way to do that. The key never leaves this module after setup: nothing
 * returns it, logs it or puts it in the audit log.
 *
 * A code is accepted for the current step and one either side, and only for a
 * step later than the last one accepted, so the same code (or an older one)
 * never signs in twice. Checks are serialised in this process, so two requests
 * carrying the same code cannot both pass.
 */

import crypto from "crypto";
import fs from "fs/promises";
import os from "os";
import path, { untraced } from "./runtime-path";
import { DATA_DIR } from "./config-store";
import { checkLockout, recordFailure } from "./login-rate-limit";
import { processStore } from "./process-store";
import { createSerialLock } from "./serial-lock";
import { syncDirectory } from "./voice-output-store";

export const TOTP_STEP_SECONDS = 30;
export const TOTP_DIGITS = 6;
/** How many recovery codes setup hands out. */
export const RECOVERY_CODE_COUNT = 10;
/** How long a started setup waits for its first code. */
const SETUP_TTL_MS = 10 * 60 * 1000;

const BASE32 = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

export function twoFactorPath(): string {
  return path.join(DATA_DIR, "two-factor.json");
}

/** What the owner runs on the box itself (SSH or a local console) when the phone and the codes are both gone. */
export function twoFactorOffCommand(): string {
  return `sudo rm -f ${twoFactorPath()}`;
}

export function base32Encode(buf: Buffer): string {
  let bits = 0;
  let value = 0;
  let out = "";
  for (const byte of buf) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += BASE32[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += BASE32[(value << (5 - bits)) & 31];
  return out;
}

export function base32Decode(text: string): Buffer {
  const clean = text.toUpperCase().replace(/[\s=-]/g, "");
  let bits = 0;
  let value = 0;
  const out: number[] = [];
  for (const ch of clean) {
    const idx = BASE32.indexOf(ch);
    if (idx < 0) throw new Error("not base32");
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 255);
      bits -= 8;
    }
  }
  return Buffer.from(out);
}

/** RFC 4226 HOTP. `algorithm` and `digits` exist for the RFC 6238 vectors; the box itself uses SHA-1 and 6. */
export function hotp(key: Buffer, counter: number, digits = TOTP_DIGITS, algorithm: "sha1" | "sha256" | "sha512" = "sha1"): string {
  const msg = Buffer.alloc(8);
  msg.writeBigUInt64BE(BigInt(counter));
  const mac = crypto.createHmac(algorithm, key).update(msg).digest();
  const offset = mac[mac.length - 1] & 0x0f;
  const binary = ((mac[offset] & 0x7f) << 24) | (mac[offset + 1] << 16) | (mac[offset + 2] << 8) | mac[offset + 3];
  return String(binary % 10 ** digits).padStart(digits, "0");
}

/** The 30 s step a moment falls in. */
export function totpStep(nowMs: number): number {
  return Math.floor(nowMs / 1000 / TOTP_STEP_SECONDS);
}

/** RFC 6238 TOTP at `nowMs`. */
export function totp(key: Buffer, nowMs: number, digits = TOTP_DIGITS, algorithm: "sha1" | "sha256" | "sha512" = "sha1"): string {
  return hotp(key, totpStep(nowMs), digits, algorithm);
}

function sameText(a: string, b: string): boolean {
  const ab = Buffer.from(a);
  const bb = Buffer.from(b);
  return ab.length === bb.length && crypto.timingSafeEqual(ab, bb);
}

/** The step `code` belongs to among now-1, now, now+1 and later than `after`, or null. */
function matchingStep(key: Buffer, code: string, nowMs: number, after: number): number | null {
  const now = totpStep(nowMs);
  for (const step of [now - 1, now, now + 1]) {
    if (step > after && sameText(hotp(key, step), code)) return step;
  }
  return null;
}

/** Spaces and dashes out, lower case: how a recovery code is compared. */
function normalizeRecovery(code: string): string {
  return code.toLowerCase().replace(/[\s-]/g, "");
}

function hashRecovery(code: string): string {
  return crypto.createHash("sha256").update(normalizeRecovery(code)).digest("hex");
}

/** Ten fresh codes like `k3j9q-2mx7p`, 50 random bits each. */
function makeRecoveryCodes(): string[] {
  return Array.from({ length: RECOVERY_CODE_COUNT }, () => {
    const text = base32Encode(crypto.randomBytes(7)).slice(0, 10).toLowerCase();
    return `${text.slice(0, 5)}-${text.slice(5)}`;
  });
}

interface TwoFactorState {
  v: 1;
  /** base32 TOTP key. */
  secret: string;
  /** The last step a code was accepted for; never accepted again, nor any before it. */
  lastStep: number;
  /** SHA-256 of each recovery code not used yet. */
  recovery: string[];
  enabledAt: string;
}

export type TwoFactorRead =
  | { state: "off" }
  | { state: "on"; data: TwoFactorState }
  | { state: "unreadable" };

function parseState(raw: string): TwoFactorState | null {
  try {
    const data = JSON.parse(raw) as Partial<TwoFactorState> | null;
    if (typeof data !== "object" || data === null) return null;
    if (typeof data.secret !== "string" || base32Decode(data.secret).length < 10) return null;
    if (typeof data.lastStep !== "number" || !Number.isFinite(data.lastStep)) return null;
    if (!Array.isArray(data.recovery) || !data.recovery.every((h) => typeof h === "string" && /^[0-9a-f]{64}$/.test(h))) return null;
    return {
      v: 1,
      secret: data.secret,
      lastStep: data.lastStep,
      recovery: data.recovery,
      enabledAt: typeof data.enabledAt === "string" ? data.enabledAt : "",
    };
  } catch {
    return null;
  }
}

/** On, off, or on-but-unreadable. Only a file that is not there is "off". Never throws. */
export async function readTwoFactor(): Promise<TwoFactorRead> {
  let raw: string;
  try {
    raw = await fs.readFile(twoFactorPath(), "utf-8");
  } catch (err) {
    return (err as NodeJS.ErrnoException)?.code === "ENOENT" ? { state: "off" } : { state: "unreadable" };
  }
  const data = parseState(raw);
  return data ? { state: "on", data } : { state: "unreadable" };
}

async function writeState(data: TwoFactorState): Promise<void> {
  const file = twoFactorPath();
  await fs.mkdir(path.dirname(file), { recursive: true });
  const tmp = untraced(`${file}.tmp`);
  const handle = await fs.open(tmp, "w", 0o600);
  try {
    await handle.chmod(0o600);
    await handle.writeFile(JSON.stringify(data));
    // On disk before the rename: a power cut must not leave an empty file,
    // which reads as unreadable and shuts the owner out.
    await handle.sync();
  } finally {
    await handle.close();
  }
  await fs.rename(tmp, file);
  // And the rename itself: until the directory is synced, a power cut can
  // bring the previous state back, a spent code usable again in it.
  await syncDirectory(path.dirname(file));
}

/**
 * Turn it off: the file goes, and the removal is synced so it survives a power
 * cut. A sync that fails is logged, not thrown: the file is gone, so it IS off
 * for the next sign-in, and "still on" would be wrong about it. The worst a
 * power cut can then do is bring it back on, with the owner's same key.
 */
async function removeState(): Promise<void> {
  await fs.rm(twoFactorPath(), { force: true });
  await syncDirectory(path.dirname(twoFactorPath())).catch((err) => {
    console.error("[two-factor] turned off, but the directory could not be synced:", err instanceof Error ? err.message : err);
  });
}

/**
 * The new session generation on disk (`bumpSessionGeneration` in auth.ts writes
 * it with a rename that nothing syncs). This module's own file IS synced, so
 * without this a power cut soon after the turn-on could keep that and lose the
 * bump, and the sessions it ended would be good again.
 */
export async function syncSessionGeneration(): Promise<void> {
  const handle = await fs.open(path.join(DATA_DIR, "config.json"), "r");
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
  await syncDirectory(DATA_DIR);
}

/** One check or change of the file at a time in this process: a code is spent once. */
function serialized<T>(task: () => Promise<T>): Promise<T> {
  return processStore("two-factor-lock", () => ({ run: createSerialLock() })).run(task);
}

/**
 * One change to who stays signed in at a time: turning this on or off, and the
 * owner's password change (system/credentials). Each checks its caller's
 * session inside its turn, up to the cookie it hands out, so a session that
 * one of them ended cannot come back signed in through another under way.
 */
export function oneSessionChange<T>(task: () => Promise<T>): Promise<T> {
  return processStore("two-factor-change", () => ({ run: createSerialLock() })).run(task);
}

export type SecondFactorResult = "totp" | "recovery" | "bad" | "off" | "unreadable" | "write_failed";

/**
 * Check a 6-digit code or a recovery code and spend it. "write_failed" when
 * the spend could not be written: a code that cannot be marked used is not
 * accepted. With `turnOff` a right code removes the file instead, in the same
 * turn of the lock: what goes is the setup the code was right for, never one
 * made since.
 */
export function checkSecondFactor(code: string, nowMs = Date.now(), turnOff = false): Promise<SecondFactorResult> {
  return serialized(async () => {
    const read = await readTwoFactor();
    if (read.state !== "on") return read.state;
    const { data } = read;
    const typed = code.replace(/\s/g, "");
    let next: TwoFactorState | null = null;
    let result: SecondFactorResult = "bad";
    if (/^\d{6}$/.test(typed)) {
      const step = matchingStep(base32Decode(data.secret), typed, nowMs, data.lastStep);
      if (step !== null) {
        next = { ...data, lastStep: step };
        result = "totp";
      }
    } else if (normalizeRecovery(typed).length > 0) {
      const hash = hashRecovery(typed);
      const idx = data.recovery.findIndex((h) => sameText(h, hash));
      if (idx >= 0) {
        next = { ...data, recovery: data.recovery.filter((_, i) => i !== idx) };
        result = "recovery";
      }
    }
    if (!next) return "bad";
    try {
      if (turnOff) await removeState();
      else await writeState(next);
    } catch {
      return "write_failed";
    }
    return result;
  });
}

/**
 * A sign-in's or a turn-off's code, one attempt at a time: the lockout is read
 * again in this turn and a wrong code is charged before the next one starts.
 * Read only at the start of the request, it let requests sent together all
 * through, each with a guess of its own. `retryAfterSeconds` is above 0 for
 * "locked" and for the "bad" that caused a lock.
 */
export function attemptSecondFactor(
  code: string,
  buckets: ReadonlyArray<{ key: string; maxLockMs?: number }>,
  turnOff = false,
): Promise<{ second: SecondFactorResult | "locked"; retryAfterSeconds: number }> {
  return processStore("two-factor-attempt", () => ({ run: createSerialLock() })).run(async () => {
    let retryAfterSeconds = 0;
    for (const bucket of buckets) {
      const lock = await checkLockout(bucket.key);
      if (lock.locked) retryAfterSeconds = Math.max(retryAfterSeconds, lock.retryAfterSeconds);
    }
    if (retryAfterSeconds > 0) return { second: "locked", retryAfterSeconds };
    const second = await checkSecondFactor(code, Date.now(), turnOff);
    if (second === "bad") {
      for (const bucket of buckets) {
        const after = await recordFailure(bucket.key, { maxLockMs: bucket.maxLockMs });
        if (after.locked) retryAfterSeconds = Math.max(retryAfterSeconds, after.retryAfterSeconds);
      }
    }
    return { second, retryAfterSeconds };
  });
}

interface PendingSetup {
  secret: string;
  /** The session generation the password was proved under. */
  generation: number;
  expiresAt: number;
}

function pending(): { current: PendingSetup | null } {
  return processStore("two-factor-setup", () => ({ current: null as PendingSetup | null }));
}

/** The otpauth URI an authenticator app reads from the QR code. */
export function otpauthUri(secret: string, account: string): string {
  const label = encodeURIComponent(`ClawBox:${account}`);
  return `otpauth://totp/${label}?secret=${secret}&issuer=ClawBox&algorithm=SHA1&digits=${TOTP_DIGITS}&period=${TOTP_STEP_SECONDS}`;
}

/**
 * Start a setup: a new key, kept in this process until one correct code turns
 * it on. `generation` is the session generation from before the password was
 * checked: a password change since then ends the setup with the sessions.
 */
export function beginSetup(owner: string, generation: number, nowMs = Date.now()): { secret: string; uri: string } {
  const secret = base32Encode(crypto.randomBytes(20));
  pending().current = { secret, generation, expiresAt: nowMs + SETUP_TTL_MS };
  return { secret, uri: otpauthUri(secret, `${owner}@${os.hostname()}`) };
}

export type ConfirmResult =
  | {
      ok: true;
      recoveryCodes: string[];
      /**
       * Undo this turn-on: remove the file only while it still holds the setup
       * this call wrote. "replaced" when another setup has been turned on
       * since: that one stays. Throws when the file cannot be read or removed.
       */
      undo: () => Promise<"off" | "replaced">;
    }
  | { ok: false; code: "no_setup" | "bad_code" | "already_on" | "unreadable" | "write_failed" };

/** Turn it on with the started setup's key once `code` is right for it. Returns the recovery codes, shown once. */
export function confirmSetup(code: string, generation: number, nowMs = Date.now()): Promise<ConfirmResult> {
  return serialized(async () => {
    const read = await readTwoFactor();
    if (read.state === "on") return { ok: false, code: "already_on" };
    if (read.state === "unreadable") return { ok: false, code: "unreadable" };
    const setup = pending().current;
    if (!setup || setup.expiresAt <= nowMs || setup.generation !== generation) {
      pending().current = null;
      return { ok: false, code: "no_setup" };
    }
    const typed = code.replace(/\s/g, "");
    const step = /^\d{6}$/.test(typed) ? matchingStep(base32Decode(setup.secret), typed, nowMs, -1) : null;
    if (step === null) return { ok: false, code: "bad_code" };
    const recoveryCodes = makeRecoveryCodes();
    try {
      await writeState({
        v: 1,
        secret: setup.secret,
        lastStep: step,
        recovery: recoveryCodes.map(hashRecovery),
        enabledAt: new Date(nowMs).toISOString(),
      });
    } catch {
      // It was off when this turn began, so a file here is this write's own,
      // landed but not synced: it goes, or it would be on with no codes shown.
      // One that cannot be removed IS on, so the turn-on goes through and the
      // owner gets the codes.
      const removed = await removeState().then(() => true, () => false);
      if (removed || (await readTwoFactor()).state !== "on") return { ok: false, code: "write_failed" };
    }
    pending().current = null;
    const undo = () =>
      serialized(async () => {
        const now = await readTwoFactor();
        if (now.state === "unreadable") throw new Error("the two-factor state cannot be read");
        if (now.state === "on" && now.data.secret !== setup.secret) return "replaced" as const;
        await removeState();
        return "off" as const;
      });
    return { ok: true, recoveryCodes, undo };
  });
}
