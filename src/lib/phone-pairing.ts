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
//   device  { id, username, account, name, pairedAt, lastSeen, codeId } under
//           `paired_devices`; `codeId` names the code it used, so the screen
//           showing that code knows it was spent.
//           The phone's session cookie names the id in its `pd` claim, and
//           every cookie check refuses it once the id is gone
//           (src/lib/session-identity.ts).
//           The sign-in lasts while the phone is used (TASK-3923): each use
//           moves `lastSeen` and renews the cookie (renewPairedSession), and it
//           ends PAIRED_IDLE_SECONDS after the last one and PAIRED_MAX_SECONDS
//           after the pairing, whichever comes first (scripts/session-cookie.js,
//           asked by every cookie check). `renews` marks a row under these
//           limits; one without it was paired before them and keeps its one
//           day until its phone's first renewal. `signedOut`: the phone locked
//           or signed in anew (endPairedSession), so no cookie naming it is
//           good any more; it stays listed. A row is kept only while a cookie
//           could still use it: within those limits, and only while the
//           account it was paired for (`account`: that account's creation
//           time) still exists: a user re-created under the same name is not
//           its owner. Rows past either are not listed, a member cannot revoke
//           them, and they go with the next write; a password change drops
//           the rows whose sessions it ended (forgetPairedDevices).
//   push    the phone's web push subscription (TASK-3704, src/lib/web-push.ts)
//           sits on its own row, so whatever drops the row drops it too:
//           Revoke, a password change, the dead-row prune. It also carries
//           the session generation the cookie that switched it on was
//           verified at, and is on only while that is the generation now: a
//           password change ends it even where dropping its row failed.

import crypto from "crypto";
import { createSessionCookie, getSessionGeneration, getSessionSigningSecret, getSystemUsername } from "@/lib/auth";
import { findUser } from "@/lib/clawbox-users";
import { get, getKnown, setMany } from "@/lib/config-store";
import {
  PAIRED_DEVICES_CONFIG_KEY,
  parseUserRegistry,
  USERS_CONFIG_KEY,
  type ClawboxUserRecord,
  type SessionIdentity,
} from "@/lib/session-identity";
import { pairedDeviceIdOf, pairedSessionEndsAt, renewingPd } from "../../scripts/session-cookie.js";

export { PAIRED_IDLE_SECONDS, PAIRED_MAX_SECONDS, pairedDeviceIdOf, renewingPd } from "../../scripts/session-cookie.js";

export const PAIRING_TOKENS_CONFIG_KEY = "phone_pairing_tokens";
export const PAIRING_TOKEN_TTL_MS = 5 * 60_000;
/** Codes one person may create per window. */
export const PAIRING_RATE_LIMIT = 10;
export const PAIRING_RATE_WINDOW_MS = 10 * 60_000;
/** A device's `lastSeen` is written at most this often. */
const LAST_SEEN_EVERY_MS = 5 * 60_000;
/** How long a row outlives its phone's first cookie, which is signed just after the row is written. */
const DEVICE_ROW_GRACE_MS = 60_000;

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
  /**
   * The creation time of the member account it was paired for; absent for
   * the owner. Tells that account from a later one under the same name.
   */
  account?: string;
  /** From the user agent ("Android · Chrome"); "" when it named nothing known. */
  name: string;
  pairedAt: string;
  lastSeen: string;
  /** Its sign-in is renewed by use; absent for a phone paired before TASK-3923 until its first renewal. */
  renews?: true;
  /** Its own browser ended the session (endPairedSession): no cookie naming it is accepted. */
  signedOut?: true;
  /** The id of the code the phone used. */
  codeId?: string;
  /** Notifications on: where its push service takes one, and the keys to encrypt it for (TASK-3704). */
  push?: DevicePush;
}

/** A browser's push subscription, as src/lib/web-push.ts checked it: an https endpoint and two base64url keys. */
export interface DevicePush {
  endpoint: string;
  p256dh: string;
  auth: string;
  /** The session generation it was switched on under (pushOn); none: never on. */
  gen?: number;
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
    && (d.account === undefined || typeof d.account === "string")
    && typeof d.name === "string"
    && typeof d.pairedAt === "string"
    && typeof d.lastSeen === "string");
}

/** The member accounts now, by a strict read: null when the store cannot say. */
async function accountsNow(): Promise<ClawboxUserRecord[] | null> {
  const { value, known } = await getKnown(USERS_CONFIG_KEY);
  return known ? parseUserRegistry(value, getSystemUsername()) : null;
}

/**
 * Can a cookie naming `device` still sign its phone in, as far as the row
 * tells? Not once its idle limit or maximum age is up, and not once the account
 * it was paired for is gone — removed, or removed and re-created under the
 * same name, which is another account. `accounts` null: the registry could not
 * be read, so only the time decides.
 */
function deviceLive(device: PairedDevice, accounts: readonly ClawboxUserRecord[] | null, now: number): boolean {
  if (!(pairedSessionEndsAt(device) + DEVICE_ROW_GRACE_MS > now)) return false;
  if (device.username === getSystemUsername() || accounts === null) return true;
  return accounts.some((a) => a.username === device.username && a.createdAt === device.account);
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

/**
 * Which of these rows' subscriptions are on (TASK-3704): the ones switched on
 * under the session generation now, by the strict read — a password change
 * since ends them even where dropping their rows failed — and none when the
 * store cannot say. Read only when a row holds a subscription.
 */
async function pushOn(devices: readonly PairedDevice[]): Promise<(push: DevicePush | undefined) => boolean> {
  const gen = devices.some((d) => d.push !== undefined) ? await generationNow().catch(() => null) : null;
  // `?.`: a row is not checked for its push, and a corrupt one may hold null.
  return (push) => gen !== null && push?.gen === gen;
}

/**
 * The session version a token for `username` must carry (null for the owner)
 * and their account's creation time (absent for the owner), or undefined for
 * nobody this box knows.
 */
async function currentAccount(username: string): Promise<{ sv: string | null; account?: string } | undefined> {
  if (username === getSystemUsername()) return { sv: null };
  const record = await findUser(username).catch(() => null);
  return record ? { sv: record.sv, account: record.createdAt } : undefined;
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
    const sv = (await currentAccount(who.username))?.sv;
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
    const maker = live ? await currentAccount(spent.username) : undefined;
    if (maker === undefined || maker.sv !== spent.sv) {
      await setMany({ [PAIRING_TOKENS_CONFIG_KEY]: left });
      return null;
    }
    const listed = await getKnown(PAIRED_DEVICES_CONFIG_KEY);
    if (!listed.known) throw new Error("paired devices unreadable");
    const at = new Date(now).toISOString();
    const device: PairedDevice = {
      id: crypto.randomBytes(16).toString("hex"),
      username: spent.username,
      ...(maker.account !== undefined ? { account: maker.account } : {}),
      name: deviceNameFromUserAgent(userAgent),
      pairedAt: at,
      lastSeen: at,
      renews: true,
      ...(spent.id ? { codeId: spent.id } : {}),
    };
    // The rows no cookie can use any more go as this one is added, so the
    // list holds the phones that can still sign in, not every one ever paired.
    const accounts = await accountsNow();
    const devices = readDevices(listed.value).filter((d) => deviceLive(d, accounts, now));
    await setMany({ [PAIRING_TOKENS_CONFIG_KEY]: left, [PAIRED_DEVICES_CONFIG_KEY]: [...devices, device] });
    // The generation checked here is the one the cookie is signed with.
    return { username: spent.username, sv: spent.sv, deviceId: device.id, gen: gen as number };
  });
}

/**
 * The paired devices `viewer` may see: their own, and every one for the owner
 * — only those a cookie could still use, so never one paired by an earlier
 * account under the viewer's name (an unreadable registry shows no member's).
 */
export async function listPairedDevices(viewer: SessionIdentity, now = Date.now()): Promise<PairedDevice[]> {
  const accounts = (await accountsNow()) ?? [];
  const live = readDevices(await get(PAIRED_DEVICES_CONFIG_KEY)).filter((d) => deviceLive(d, accounts, now));
  // A subscription that is not on (pushOn) is listed as none: it is sent nothing.
  const on = await pushOn(live);
  const devices = live.map(({ push, ...d }) => (on(push) ? { ...d, push } : d));
  return viewer.isOwner ? devices : devices.filter((d) => d.username === viewer.username);
}

/**
 * End a paired device's session: its record goes, and with it every cookie
 * naming it. A member revokes only a device listPairedDevices shows them; the
 * rows no cookie can use any more go with the same write.
 */
export async function revokePairedDevice(viewer: SessionIdentity, id: string, now = Date.now()): Promise<boolean> {
  return locked(async () => {
    const devices = readDevices(await get(PAIRED_DEVICES_CONFIG_KEY));
    const accounts = await accountsNow();
    const target = devices.find((d) => d.id === id);
    if (!target) return false;
    if (!viewer.isOwner && (target.username !== viewer.username || !deviceLive(target, accounts ?? [], now))) return false;
    await setMany({ [PAIRED_DEVICES_CONFIG_KEY]: devices.filter((d) => d.id !== id && deviceLive(d, accounts, now)) });
    return true;
  });
}

/**
 * Drop the rows of phones whose sessions a password change just ended:
 * every one of `username`'s, or every one at all for null (the owner's change
 * ends everyone's) — but `keep`, the phone that made the change and got a new
 * cookie, named by that cookie's `pd`. Leaves the list alone when there is
 * nothing to drop.
 */
export async function forgetPairedDevices(username: string | null, keepPd?: string): Promise<void> {
  const keep = pairedDeviceIdOf(keepPd);
  await locked(async () => {
    const devices = readDevices(await get(PAIRED_DEVICES_CONFIG_KEY));
    const left = devices.filter((d) => d.id === keep || (username !== null && d.username !== username));
    if (left.length < devices.length) await setMany({ [PAIRED_DEVICES_CONFIG_KEY]: left });
  });
}

/**
 * The phone's own browser left its paired session — Lock, or a sign-in that
 * replaces it: from here on every cookie naming the phone is refused, so a
 * renewal answered late cannot bring the session back (TASK-3923). Its
 * notifications end too: it could no longer switch them off itself. The phone
 * stays in the list. `claims` are the request's cookie's, VERIFIED; any other
 * session is left alone. Throws when it cannot be recorded.
 */
export async function endPairedSession(claims: Record<string, unknown> | null): Promise<void> {
  const id = pairedDeviceIdOf(claims?.pd);
  if (id === undefined) return;
  await locked(async () => {
    const devices = readDevices(await get(PAIRED_DEVICES_CONFIG_KEY));
    const device = devices.find((d) => d.id === id);
    if (!device || device.signedOut) return;
    device.signedOut = true;
    delete device.push;
    await setMany({ [PAIRED_DEVICES_CONFIG_KEY]: devices });
  });
}

/**
 * Record that the paired device a cookie's `pd` names was just used, at most
 * every few minutes. Its row, or null when it is not listed or signed out.
 */
export async function touchPairedDevice(pd: unknown, now = Date.now()): Promise<PairedDevice | null> {
  const id = pairedDeviceIdOf(pd);
  if (id === undefined || !DEVICE_ID_RE.test(id)) return null;
  return locked(async () => {
    const devices = readDevices(await get(PAIRED_DEVICES_CONFIG_KEY));
    const device = devices.find((d) => d.id === id);
    if (!device || device.signedOut) return null;
    if (device.renews && now - Date.parse(device.lastSeen) < LAST_SEEN_EVERY_MS) return device;
    device.lastSeen = new Date(now).toISOString();
    device.renews = true;
    await setMany({ [PAIRED_DEVICES_CONFIG_KEY]: devices });
    return device;
  });
}

/**
 * A paired phone was just used (TASK-3923): move its `lastSeen`, and answer
 * the cookie that carries its sign-in to the row's new end — or null when the
 * one it sent already reaches that far. `claims` are that cookie's, VERIFIED:
 * the new one speaks for the same person, phone, session version and session
 * generation, so a Revoke or a password change meanwhile ends it as well.
 *
 * The old cookie is not refused from here on: it runs out at its own signed
 * end. Requests already on their way with it are answered, and two at once are
 * given the same new cookie.
 */
export async function renewPairedSession(
  claims: Record<string, unknown>,
  now = Date.now(),
): Promise<{ value: string; maxAge: number } | null> {
  const device = await touchPairedDevice(claims.pd, now);
  if (!device || typeof claims.u !== "string" || typeof claims.exp !== "number") return null;
  const end = Math.floor(pairedSessionEndsAt(device) / 1000);
  if (!(end > claims.exp)) return null;
  const maxAge = end - Math.floor(now / 1000);
  const value = createSessionCookie(maxAge, await getSessionSigningSecret(), typeof claims.gen === "number" ? claims.gen : 0, {
    u: claims.u,
    ...(typeof claims.sv === "string" ? { sv: claims.sv } : {}),
    pd: renewingPd(device.id),
  }, end);
  return { value, maxAge };
}

/** Same as /login's: Secure only over HTTPS (the tunnel), or the cookie never comes back. */
function requestIsHttps(req: Request): boolean {
  const xfp = req.headers.get("x-forwarded-proto")?.split(",")[0]?.trim();
  if (xfp) return xfp === "https";
  try {
    return new URL(req.url).protocol === "https:";
  } catch {
    return false;
  }
}

/** The flags a paired phone's cookie is set with, by its pairing and by every renewal alike. */
export function pairedCookieFlags(request: Request, maxAge: number) {
  return { httpOnly: true, sameSite: "lax", path: "/", maxAge, secure: requestIsHttps(request) } as const;
}

/**
 * Switch a paired phone's notifications on (`push`, a subscription
 * src/lib/web-push.ts checked, with the session generation the caller's
 * cookie was verified at) or off (null), on its own row (TASK-3704).
 * On only for one of the owner's phones that can still sign in: nobody else
 * gets these notifications. False when there is no such row, or when
 * `push.gen` is not the session generation now (strict read): a request
 * verified before a password change must not overwrite a newer enrollment.
 */
export async function setPairedDevicePush(id: string, push: (DevicePush & { gen: number }) | null, now = Date.now()): Promise<boolean> {
  return locked(async () => {
    const devices = readDevices(await get(PAIRED_DEVICES_CONFIG_KEY));
    const device = devices.find((d) => d.id === id);
    if (!device) return false;
    if (push) {
      if (device.username !== getSystemUsername() || device.signedOut || !deviceLive(device, null, now)) return false;
      if ((await generationNow().catch(() => null)) !== push.gen) return false;
      device.push = { endpoint: push.endpoint, p256dh: push.p256dh, auth: push.auth, gen: push.gen };
    } else if (device.push !== undefined) {
      delete device.push;
    } else {
      return true;
    }
    await setMany({ [PAIRED_DEVICES_CONFIG_KEY]: devices });
    return true;
  });
}

/**
 * Drop the subscription a push service answered gone (404/410) — only while
 * the row still holds that one: a phone that subscribed again since keeps
 * its new one.
 */
export async function dropPairedDevicePush(id: string, endpoint: string): Promise<void> {
  await locked(async () => {
    const devices = readDevices(await get(PAIRED_DEVICES_CONFIG_KEY));
    const device = devices.find((d) => d.id === id);
    if (!device?.push || device.push.endpoint !== endpoint) return;
    delete device.push;
    await setMany({ [PAIRED_DEVICES_CONFIG_KEY]: devices });
  });
}

/**
 * Drop every phone's subscription: the box's VAPID pair was just made anew
 * (src/lib/web-push.ts), and a subscription made with the old public key is
 * refused by its push service for good. The phones stay paired.
 */
export async function dropAllPairedDevicePush(): Promise<void> {
  await locked(async () => {
    // Unreadable is not "none": the caller must not make a pair over rows it never saw.
    const listed = await getKnown(PAIRED_DEVICES_CONFIG_KEY);
    if (!listed.known) throw new Error("paired devices unreadable");
    const devices = readDevices(listed.value);
    if (!devices.some((d) => d.push !== undefined)) return;
    for (const device of devices) delete device.push;
    await setMany({ [PAIRED_DEVICES_CONFIG_KEY]: devices });
  });
}

/** The owner's paired phones that can still sign in and have notifications on (pushOn, read after the rows). */
export async function ownerPushDevices(now = Date.now()): Promise<Array<{ id: string; push: DevicePush }>> {
  const owner = getSystemUsername();
  const devices = readDevices(await get(PAIRED_DEVICES_CONFIG_KEY))
    .filter((d) => d.username === owner && d.push !== undefined && deviceLive(d, null, now));
  const on = await pushOn(devices);
  return devices.filter((d) => on(d.push)).map((d) => ({ id: d.id, push: d.push as DevicePush }));
}
