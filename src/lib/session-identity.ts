// Who a `clawbox_session` cookie speaks for — TASK-1256 (multi-user ClawBox OS).
//
// The signed payload used to be `{ exp, gen }` and every valid cookie was the
// owner's. It now also carries `u` (the Linux username it was issued to) and,
// for a user other than the owner, `sv` (that user's session version from the
// registry below). The rule that turns those claims into a person lives HERE,
// once, and every verifier applies it: src/proxy.ts, src/lib/route-auth.ts,
// src/lib/owner-session.ts, and — in CommonJS, because WebSocket upgrades never
// reach Next.js — scripts/session-cookie.js, which session-identity.test.ts
// runs against the same table.
//
//   no `u`              → the owner. Every cookie minted before this change
//                         has none, so an existing box keeps its sessions.
//   `u` = the owner     → the owner.
//   `u` = a registered  → that user, but only while the registry still lists
//   user                  them with the SAME `sv`. Removing the user drops the
//                         entry, and re-creating the name mints a new `sv`, so
//                         a cookie from before either is dead on arrival.
//   anything else       → nobody: the request is treated as unauthenticated.
//
// A phone paired by QR code (TASK-3703, src/lib/phone-pairing.ts) also carries
// `pd`, its device id: that cookie counts only while `paired_devices` still
// lists the id, so Revoke in Settings ends that one phone's session, and only
// within that phone's idle limit and maximum age (TASK-3923).
//
// Pure (no reads of its own) so the edge of every caller can hand it the facts
// it already read.

import { pairedDeviceIdOf, pairedSessionEndsAt } from "../../scripts/session-cookie.js";
import { USERNAME_RE } from "./username-rules";

/** Top-level data/config.json key holding the non-owner users (the owner is never listed). */
export const USERS_CONFIG_KEY = "clawbox_users";

export interface ClawboxUserRecord {
  username: string;
  /** ISO timestamp the account was created through Settings → System → Users. */
  createdAt: string;
  /** Session version: a random token every cookie for this user must carry. */
  sv: string;
  /** The owner picked this user to answer Coding Agent decisions (clawbox-users.ts `mayAnswerDecisions`). */
  answersDecisions?: true;
  /** The owner made this user an admin: their own chat has the owner's rights (scripts/gateway-user-relay.js). */
  admin?: true;
}

export interface SessionIdentity {
  username: string;
  isOwner: boolean;
}

const SV_RE = /^[0-9a-f]{8,64}$/;

/**
 * Read the registry defensively: a hand-edited or damaged value yields the
 * entries that are well-formed and nothing else, and an entry naming the
 * owner is dropped — the owner's identity never depends on this list.
 */
export function parseUserRegistry(raw: unknown, owner?: string): ClawboxUserRecord[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: ClawboxUserRecord[] = [];
  for (const item of raw) {
    if (typeof item !== "object" || item === null) continue;
    const { username, createdAt, sv, answersDecisions, admin } = item as Record<string, unknown>;
    if (typeof username !== "string" || !USERNAME_RE.test(username)) continue;
    if (typeof sv !== "string" || !SV_RE.test(sv)) continue;
    if (username === owner || seen.has(username)) continue;
    seen.add(username);
    out.push({ username, createdAt: typeof createdAt === "string" ? createdAt : "", sv, ...(answersDecisions === true ? { answersDecisions } : {}), ...(admin === true ? { admin } : {}) });
  }
  return out;
}

/** Top-level data/config.json key holding the phones paired by QR code (TASK-3703). */
export const PAIRED_DEVICES_CONFIG_KEY = "paired_devices";

const DEVICE_ID_RE = /^[0-9a-f]{32}$/;

/** The ids of the paired phones still listed, within their limits and not signed out, the only part a cookie check needs. */
export function pairedDeviceIds(raw: unknown): ReadonlySet<string> {
  const ids = new Set<string>();
  if (!Array.isArray(raw)) return ids;
  for (const item of raw) {
    const id = typeof item === "object" && item !== null ? (item as Record<string, unknown>).id : undefined;
    if (typeof id === "string" && DEVICE_ID_RE.test(id) && !item.signedOut && pairedSessionEndsAt(item) > Date.now()) ids.add(id);
  }
  return ids;
}

const NO_DEVICES: ReadonlySet<string> = new Set();

/**
 * How long a paired phone's cookie re-minted by a password change may live
 * (TASK-3703): what the cookie it replaces has left, never more. Only the
 * phone's use renews it (renewPairedSession, src/lib/phone-pairing.ts).
 */
export function pairedCookieSeconds(exp: unknown, now = Date.now()): number {
  const left = typeof exp === "number" && Number.isFinite(exp) ? exp - Math.floor(now / 1000) : 0;
  return Math.max(1, left);
}

/** username → session version, the only part a cookie check needs. */
export function registryVersions(records: readonly ClawboxUserRecord[]): ReadonlyMap<string, string> {
  return new Map(records.map((r) => [r.username, r.sv]));
}

/**
 * Turn a VERIFIED cookie payload (signature, expiry and generation already
 * checked by the caller) into the person it speaks for, or `null` when it
 * speaks for no one this box still knows. `devices`: the paired phones still
 * listed — a cookie naming any other device is nobody's.
 */
export function identityFromClaims(
  claims: Record<string, unknown>,
  owner: string,
  users: ReadonlyMap<string, string>,
  devices: ReadonlySet<string> = NO_DEVICES,
): SessionIdentity | null {
  if (claims.pd !== undefined && (typeof claims.pd !== "string" || !devices.has(pairedDeviceIdOf(claims.pd) ?? ""))) return null;
  const u = claims.u;
  if (u === undefined) return { username: owner, isOwner: true };
  if (typeof u !== "string") return null;
  if (u === owner) return { username: owner, isOwner: true };
  const sv = users.get(u);
  if (sv === undefined) return null;
  if (typeof claims.sv !== "string" || claims.sv !== sv) return null;
  return { username: u, isOwner: false };
}
