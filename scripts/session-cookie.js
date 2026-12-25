// The `clawbox_session` cookie check for WebSocket upgrades, in CommonJS.
//
// Upgrades never reach Next.js, so production-server.js verifies the cookie
// itself before it proxies /terminal-ws or /novnc-ws. It used to answer only
// "is there a valid session"; since multi-user ClawBox OS (TASK-1256) it has to
// answer WHOSE, because the Terminal starts its shell as the signed-in Linux
// user and the remote desktop stays the owner's.
//
// The rule is src/lib/session-identity.ts's, mirrored because this file cannot
// import TypeScript. src/tests/unit/session-identity.test.ts runs the same
// table against both, so the two cannot drift apart unnoticed:
//
//   no `u` claim           → the owner (every cookie minted before TASK-1256)
//   `u` = the owner        → the owner
//   `u` = registered user  → that user, while the registry lists them with the
//                            same session version `sv`
//   anything else          → nobody
//   a `pd` claim (a phone paired by QR code, TASK-3703) → nobody unless
//                            `paired_devices` still lists that device id,
//                            within the two limits below (TASK-3923)
//
// Every function fails closed and never throws — this runs inside the
// `upgrade` listener, where an uncaught throw would take the whole server down.

"use strict";
/* eslint-disable @typescript-eslint/no-require-imports */

const crypto = require("crypto");
const os = require("os");

const USERNAME_RE = /^[a-z_][a-z0-9_-]{0,31}$/;
const SV_RE = /^[0-9a-f]{8,64}$/;
const USERS_CONFIG_KEY = "clawbox_users";
const PAIRED_DEVICES_CONFIG_KEY = "paired_devices";
const DEVICE_ID_RE = /^[0-9a-f]{32}$/;
const NO_DEVICES = new Set();

// How long a phone paired by QR code stays signed in (TASK-3923). The only
// definition of the two limits: Next.js reads them from here too.
/** Its sign-in ends after this long without use… */
const PAIRED_IDLE_SECONDS = 30 * 86_400;
/** …and this long after the pairing, however much it is used. */
const PAIRED_MAX_SECONDS = 180 * 86_400;
/** What a phone paired before TASK-3923 was given: its row has no `renews` until its first renewal. */
const LEGACY_PAIRED_SECONDS = 86_400;

/**
 * The `pd` claim of a renewing phone's cookie. Not the row's id itself: a build
 * from before TASK-3923 hides such a phone from its list after a day but would
 * accept its cookie to the end, so after a rollback nobody could revoke it.
 * That build knows only bare ids and refuses this one.
 */
const renewingPd = (id) => `r${id}`;
/** The `paired_devices` row id a verified cookie's `pd` names: a renewing phone's, or a bare one from before. */
const pairedDeviceIdOf = (pd) => (typeof pd === "string" ? pd.replace(/^r/, "") : undefined);

/**
 * When the sign-in of a `paired_devices` row ends, in ms since the epoch: the
 * idle limit from its last use, never past the maximum age — or, for a phone
 * paired before TASK-3923 and not renewed since, the one day it was given. NaN,
 * which no time is before, for a row without its times.
 *
 * @param {{ pairedAt: string, lastSeen: string, renews?: boolean }} device
 * @returns {number}
 */
function pairedSessionEndsAt(device) {
  if (device.renews !== true) return Date.parse(device.pairedAt) + LEGACY_PAIRED_SECONDS * 1000;
  return Math.min(
    Date.parse(device.lastSeen) + PAIRED_IDLE_SECONDS * 1000,
    Date.parse(device.pairedAt) + PAIRED_MAX_SECONDS * 1000,
  );
}

/** The owner's Linux username — src/lib/owner-username.ts's rule. */
function ownerUsername() {
  let osUsername;
  try {
    osUsername = os.userInfo().username;
  } catch {
    osUsername = undefined;
  }
  return process.env.CLAWBOX_USER
    || process.env.SUDO_USER
    || process.env.USER
    || osUsername
    || "clawbox";
}

/** config.json's `clawbox_users` → Map(username → session version), well-formed entries only. */
function parseUserRegistry(raw, owner) {
  const users = new Map();
  if (!Array.isArray(raw)) return users;
  for (const item of raw) {
    if (typeof item !== "object" || item === null) continue;
    const { username, sv } = item;
    if (typeof username !== "string" || !USERNAME_RE.test(username)) continue;
    if (typeof sv !== "string" || !SV_RE.test(sv)) continue;
    if (username === owner || users.has(username)) continue;
    users.set(username, sv);
  }
  return users;
}

/**
 * config.json's `clawbox_users` → Set(username) of the users the owner made
 * admins (TASK-3981): the same entries `parseUserRegistry` keeps, marked
 * exactly `true`.
 */
function adminUsernames(raw, owner) {
  const admins = new Set();
  if (!Array.isArray(raw)) return admins;
  const seen = new Set();
  for (const item of raw) {
    const [username] = parseUserRegistry([item], owner).keys();
    if (username === undefined || seen.has(username)) continue;
    seen.add(username);
    if (item.admin === true) admins.add(username);
  }
  return admins;
}

/** config.json's `paired_devices` → Set(device id), well-formed ids of phones within their limits and not signed out only. */
function pairedDeviceIds(raw) {
  const ids = new Set();
  if (!Array.isArray(raw)) return ids;
  for (const item of raw) {
    const id = typeof item === "object" && item !== null ? item.id : undefined;
    if (typeof id === "string" && DEVICE_ID_RE.test(id) && !item.signedOut && pairedSessionEndsAt(item) > Date.now()) ids.add(id);
  }
  return ids;
}

/** A verified payload → `{ username, isOwner }`, or null. */
function identityFromClaims(claims, owner, users, devices = NO_DEVICES) {
  if (claims.pd !== undefined && (typeof claims.pd !== "string" || !devices.has(pairedDeviceIdOf(claims.pd)))) return null;
  const u = claims.u;
  if (u === undefined) return { username: owner, isOwner: true };
  if (typeof u !== "string") return null;
  if (u === owner) return { username: owner, isOwner: true };
  const sv = users.get(u);
  if (sv === undefined) return null;
  if (typeof claims.sv !== "string" || claims.sv !== sv) return null;
  return { username: u, isOwner: false };
}

/**
 * Verify the cookie in a raw `Cookie` header and say who it speaks for and
 * when it runs out (`exp`, seconds since the epoch). A socket opened on it
 * lives past its upgrade, so production-server.js needs the second answer to
 * close the socket when the session itself would no longer be accepted
 * (scripts/upgrade-session-watch.js). `pd` names the paired phone it belongs
 * to, if any.
 *
 * @param {string | undefined} cookieHeader
 * @param {{ secret?: string, sessionGen: number, users: Map<string, string>, devices?: Set<string>, owner: string }} facts
 * @returns {{ username: string, isOwner: boolean, exp: number, pd?: string } | null}
 */
function sessionFromCookieHeader(cookieHeader, facts) {
  try {
    const secret = facts.secret;
    if (!secret) return null;
    const m = /(?:^|;\s*)clawbox_session=([^;]+)/.exec(cookieHeader || "");
    if (!m) return null;
    const cookie = decodeURIComponent(m[1]);
    const dot = cookie.indexOf(".");
    if (dot < 0) return null;
    const payload = cookie.slice(0, dot);
    const sig = cookie.slice(dot + 1);
    if (!payload || !sig) return null;
    const expected = crypto.createHmac("sha256", secret).update(payload).digest("hex");
    const sigBuf = Buffer.from(sig);
    const expBuf = Buffer.from(expected);
    if (sigBuf.length !== expBuf.length) return null;
    if (!crypto.timingSafeEqual(sigBuf, expBuf)) return null;
    const decoded = Buffer.from(payload.replace(/-/g, "+").replace(/_/g, "/"), "base64").toString("utf8");
    const data = JSON.parse(decoded);
    if (typeof data !== "object" || data === null) return null;
    if (typeof data.exp !== "number" || data.exp <= Math.floor(Date.now() / 1000)) return null;
    // Reject cookies from before the last password change (session revocation).
    if ((typeof data.gen === "number" ? data.gen : 0) !== facts.sessionGen) return null;
    const identity = identityFromClaims(data, facts.owner, facts.users, facts.devices);
    return identity ? { ...identity, exp: data.exp, pd: data.pd } : null;
  } catch {
    return null;
  }
}

/**
 * Verify the cookie in a raw `Cookie` header and say who it speaks for.
 *
 * @param {string | undefined} cookieHeader
 * @param {{ secret?: string, sessionGen: number, users: Map<string, string>, devices?: Set<string>, owner: string }} facts
 * @returns {{ username: string, isOwner: boolean } | null}
 */
function sessionIdentityFromCookieHeader(cookieHeader, facts) {
  const session = sessionFromCookieHeader(cookieHeader, facts);
  return session ? { username: session.username, isOwner: session.isOwner } : null;
}

module.exports = {
  USERS_CONFIG_KEY,
  PAIRED_DEVICES_CONFIG_KEY,
  PAIRED_IDLE_SECONDS,
  PAIRED_MAX_SECONDS,
  renewingPd,
  pairedDeviceIdOf,
  pairedSessionEndsAt,
  ownerUsername,
  parseUserRegistry,
  adminUsernames,
  pairedDeviceIds,
  identityFromClaims,
  sessionFromCookieHeader,
  sessionIdentityFromCookieHeader,
};
