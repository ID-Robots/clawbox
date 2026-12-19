// Pair a phone by scanning a QR code (TASK-3703).
//
// Settings → Remote Control shows a QR code of the box's Remote Access
// address carrying a one-time token. The phone opening it is signed in as the
// person who made the code — never the owner by default — and becomes a
// "paired device" that Revoke ends.
//
//   token   32 random bytes, hex. Only its SHA-256 is stored, with who made it
//           (their session version too, so a user removed and re-created under
//           the same name is not the one it signs in) and when it runs out:
//           5 minutes. Spent by its first use, whatever the outcome; a new
//           code replaces the person's earlier ones, and an owner password
//           change ends them all: they are cleared, and each also carries the
//           session generation it was made under, which that change bumps, so
//           one the clear missed is still refused. Creating one is limited
//           per person, and a paired phone cannot create one
//           (src/app/login-api/pair).
//   device  { id, username, name, pairedAt, lastSeen, codeId } under
//           `paired_devices`; `codeId` names the code it used, so the screen
//           showing that code knows it was spent.
//           The phone's session cookie carries `pd: id`, and every cookie
//           check refuses it once the id is gone (src/lib/session-identity.ts).

import crypto from "crypto";
import { getSessionGeneration, getSystemUsername } from "@/lib/auth";
import { findUser } from "@/lib/clawbox-users";
import { get, getKnown, setMany } from "@/lib/config-store";
import { PAIRED_DEVICES_CONFIG_KEY, type SessionIdentity } from "@/lib/session-identity";

export const PAIRING_TOKENS_CONFIG_KEY = "phone_pairing_tokens";
export const PAIRING_TOKEN_TTL_MS = 5 * 60_000;
/** How long a paired phone stays signed in: the longest normal sign-in (/login-api); Revoke ends it sooner. */
export const PAIRED_SESSION_SECONDS = 86_400;
/** Codes one person may create per window. */
export const PAIRING_RATE_LIMIT = 10;
export const PAIRING_RATE_WINDOW_MS = 10 * 60_000;
/** A device's `lastSeen` is written at most this often. */
const LAST_SEEN_EVERY_MS = 5 * 60_000;

const TOKEN_RE = /^[0-9a-f]{64}$/;
const DEVICE_ID_RE = /^[0-9a-f]{32}$/;
const CODE_ID_RE = /^[0-9a-f]{16}$/;
const MAX_NAME = 60;

interface StoredToken {
  sha256: string;
  /** Not secret: tells the screen that made the code when a phone used it. */
  id?: string;
  username: string;
  /** The user's session version when the code was made; null for the owner. */
  sv: string | null;
  /**
   * The session generation when the code was made. An owner password change
   * bumps it, so the code is refused after one even if clearing it failed.
   * Absent on a code made before this field existed: refused too.
   */
  gen?: number;
  expiresAt: number;
}

export interface PairedDevice {
  id: string;
  username: string;
  /** From the user agent ("Android · Chrome"); "" when it named nothing known. */
  name: string;
  pairedAt: string;
  lastSeen: string;
  /** The id of the code the phone used. */
  codeId?: string;
}

function sha256(text: string): string {
  return crypto.createHash("sha256").update(text, "utf-8").digest("hex");
}

function readTokens(raw: unknown): StoredToken[] {
  if (!Array.isArray(raw)) return [];
  return raw.filter((t): t is StoredToken =>
    typeof t === "object" && t !== null
    && typeof t.sha256 === "string" && /^[0-9a-f]{64}$/.test(t.sha256)
    && typeof t.username === "string"
    && (t.id === undefined || (typeof t.id === "string" && CODE_ID_RE.test(t.id)))
    && (t.sv === null || typeof t.sv === "string")
    && (t.gen === undefined || typeof t.gen === "number")
    && typeof t.expiresAt === "number");
}

function readDevices(raw: unknown): PairedDevice[] {
  if (!Array.isArray(raw)) return [];
  return raw.filter((d): d is PairedDevice =>
    typeof d === "object" && d !== null
    && typeof d.id === "string" && DEVICE_ID_RE.test(d.id)
    && typeof d.username === "string"
    && typeof d.name === "string"
    && typeof d.pairedAt === "string"
    && typeof d.lastSeen === "string");
}

// Every read-modify-write of the two keys runs one at a time, so a token is
// spent exactly once even when the same URL is opened twice at once.
let queue: Promise<unknown> = Promise.resolve();
function locked<T>(work: () => Promise<T>): Promise<T> {
  const run = queue.then(work, work);
  queue = run.catch(() => undefined);
  return run;
}

const created = new Map<string, number[]>();

/** Forget the per-person creation counts (tests). */
export function resetPairingRateLimit(): void {
  created.clear();
}

/**
 * The session generation now, read strictly for redemption: the forgiving
 * read answers 0 for a store it cannot read, which would match a code made
 * before the first password change. Throws instead.
 */
async function generationNow(): Promise<number> {
  const { value, known } = await getKnown("session_generation");
  if (!known) throw new Error("session generation unreadable");
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

/** The session version a token for `username` must carry, or undefined for nobody this box knows. */
async function currentSv(username: string): Promise<string | null | undefined> {
  if (username === getSystemUsername()) return null;
  const record = await findUser(username).catch(() => null);
  return record ? record.sv : undefined;
}

/**
 * A new one-time code for the signed-in `who`, replacing their earlier ones.
 * `rate_limited` after PAIRING_RATE_LIMIT codes in PAIRING_RATE_WINDOW_MS.
 * `sessionGen`: the generation the caller's cookie was verified at; when the
 * generation has moved on since (a password change in between), no code is
 * made (`unknown_user`, like a session that ended). `sessionSv`: likewise the
 * session version it was verified with (null for the owner), so a user's own
 * password change in between makes no code either.
 */
export async function createPairingToken(
  who: SessionIdentity,
  now = Date.now(),
  sessionGen?: number,
  sessionSv?: string | null,
): Promise<{ ok: true; token: string; id: string; expiresAt: number } | { ok: false; code: "rate_limited" | "unknown_user" }> {
  const recent = (created.get(who.username) ?? []).filter((at) => now - at < PAIRING_RATE_WINDOW_MS);
  if (recent.length >= PAIRING_RATE_LIMIT) {
    created.set(who.username, recent);
    return { ok: false, code: "rate_limited" };
  }
  recent.push(now);
  created.set(who.username, recent);
  return locked(async () => {
    const sv = await currentSv(who.username);
    if (sv === undefined) return { ok: false as const, code: "unknown_user" as const };
    if (sessionSv !== undefined && sessionSv !== sv) return { ok: false as const, code: "unknown_user" as const };
    const gen = await getSessionGeneration();
    if (sessionGen !== undefined && sessionGen !== gen) return { ok: false as const, code: "unknown_user" as const };
    const token = crypto.randomBytes(32).toString("hex");
    const id = crypto.randomBytes(8).toString("hex");
    const expiresAt = now + PAIRING_TOKEN_TTL_MS;
    const kept = readTokens(await get(PAIRING_TOKENS_CONFIG_KEY))
      .filter((t) => t.expiresAt > now && t.username !== who.username);
    kept.push({ sha256: sha256(token), id, username: who.username, sv, gen, expiresAt });
    await setMany({ [PAIRING_TOKENS_CONFIG_KEY]: kept });
    return { ok: true as const, token, id, expiresAt };
  });
}

/**
 * Drop every unspent code: an owner password change ends every session, so no
 * code made before it may sign a phone in after it. In the same queue as
 * redemption, so a code is either spent before this or refused after it.
 */
export async function clearPairingTokens(): Promise<void> {
  await locked(() => setMany({ [PAIRING_TOKENS_CONFIG_KEY]: [] }));
}

/** "Android · Chrome" from a user agent; "" when it names nothing known. */
export function deviceNameFromUserAgent(ua: string | null | undefined): string {
  const s = ua ?? "";
  const os = /iPhone/.test(s) ? "iPhone"
    : /iPad/.test(s) ? "iPad"
    : /Android/.test(s) ? "Android"
    : /Windows/.test(s) ? "Windows"
    : /Mac OS X|Macintosh/.test(s) ? "Mac"
    : /Linux/.test(s) ? "Linux"
    : "";
  const browser = /EdgA?\/|EdgiOS/.test(s) ? "Edge"
    : /SamsungBrowser/.test(s) ? "Samsung Internet"
    : /Firefox\/|FxiOS/.test(s) ? "Firefox"
    : /Chrome\/|CriOS/.test(s) ? "Chrome"
    : /Safari\//.test(s) ? "Safari"
    : "";
  return [os, browser].filter(Boolean).join(" · ").slice(0, MAX_NAME);
}

/**
 * Spend `token`: when it is a code this box made, unused and unexpired, made
 * under the current session generation, and its maker is still the same
 * person on this box, record the phone as a paired device and say whom to
 * sign it in as. Null for anything else — and
 * the code is gone either way. Throws, writing nothing and leaving the code
 * unspent, when the session generation or the device list cannot be read: a
 * list computed from a failed read would replace every other phone with this
 * one.
 */
export async function redeemPairingToken(
  token: string,
  userAgent: string | null,
  now = Date.now(),
): Promise<{ username: string; sv: string | null; deviceId: string; gen: number } | null> {
  if (typeof token !== "string" || !TOKEN_RE.test(token)) return null;
  const want = Buffer.from(sha256(token), "hex");
  return locked(async () => {
    const tokens = readTokens(await get(PAIRING_TOKENS_CONFIG_KEY));
    const index = tokens.findIndex((t) => crypto.timingSafeEqual(Buffer.from(t.sha256, "hex"), want));
    if (index < 0) return null;
    const [spent] = tokens.splice(index, 1);
    const left = tokens.filter((t) => t.expiresAt > now);
    const gen = spent.expiresAt > now ? await generationNow() : undefined;
    const live = gen !== undefined && spent.gen === gen;
    const sv = live ? await currentSv(spent.username) : undefined;
    if (sv === undefined || sv !== spent.sv) {
      await setMany({ [PAIRING_TOKENS_CONFIG_KEY]: left });
      return null;
    }
    const listed = await getKnown(PAIRED_DEVICES_CONFIG_KEY);
    if (!listed.known) throw new Error("paired devices unreadable");
    const at = new Date(now).toISOString();
    const device: PairedDevice = {
      id: crypto.randomBytes(16).toString("hex"),
      username: spent.username,
      name: deviceNameFromUserAgent(userAgent),
      pairedAt: at,
      lastSeen: at,
      ...(spent.id ? { codeId: spent.id } : {}),
    };
    const devices = readDevices(listed.value);
    await setMany({ [PAIRING_TOKENS_CONFIG_KEY]: left, [PAIRED_DEVICES_CONFIG_KEY]: [...devices, device] });
    // The generation checked here is the one the cookie is signed with.
    return { username: spent.username, sv: spent.sv, deviceId: device.id, gen: gen as number };
  });
}

/** The paired devices `viewer` may see: their own, and every one for the owner. */
export async function listPairedDevices(viewer: SessionIdentity): Promise<PairedDevice[]> {
  const devices = readDevices(await get(PAIRED_DEVICES_CONFIG_KEY));
  return viewer.isOwner ? devices : devices.filter((d) => d.username === viewer.username);
}

/** End a paired device's session: its record goes, and with it every cookie naming it. */
export async function revokePairedDevice(viewer: SessionIdentity, id: string): Promise<boolean> {
  return locked(async () => {
    const devices = readDevices(await get(PAIRED_DEVICES_CONFIG_KEY));
    const target = devices.find((d) => d.id === id);
    if (!target || (!viewer.isOwner && target.username !== viewer.username)) return false;
    await setMany({ [PAIRED_DEVICES_CONFIG_KEY]: devices.filter((d) => d.id !== id) });
    return true;
  });
}

/** Record that a paired device was just used, at most every few minutes. */
export async function touchPairedDevice(id: unknown, now = Date.now()): Promise<void> {
  if (typeof id !== "string" || !DEVICE_ID_RE.test(id)) return;
  await locked(async () => {
    const devices = readDevices(await get(PAIRED_DEVICES_CONFIG_KEY));
    const device = devices.find((d) => d.id === id);
    if (!device || now - Date.parse(device.lastSeen) < LAST_SEEN_EVERY_MS) return;
    device.lastSeen = new Date(now).toISOString();
    await setMany({ [PAIRED_DEVICES_CONFIG_KEY]: devices });
  });
}
