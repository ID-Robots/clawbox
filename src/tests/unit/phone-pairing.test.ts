/**
 * Pairing a phone by QR code (TASK-3703): the one-time token and the paired
 * device it becomes. A token works once, for five minutes, only for the
 * person who made it, and is stored as a digest; Revoke ends the device's
 * session through the same cookie rule every verifier applies.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const store = vi.hoisted(() => new Map<string, unknown>());
const registry = vi.hoisted(() => new Map<string, string>());

vi.mock("@/lib/config-store", () => ({
  get: vi.fn(async (key: string) => structuredClone(store.get(key))),
  setMany: vi.fn(async (entries: Record<string, unknown>) => {
    for (const [key, value] of Object.entries(entries)) store.set(key, structuredClone(value));
  }),
}));
vi.mock("@/lib/clawbox-users", () => ({
  findUser: vi.fn(async (username: string) =>
    registry.has(username) ? { username, createdAt: "", sv: registry.get(username) } : null),
}));
vi.mock("@/lib/auth", () => ({ getSystemUsername: () => "owner" }));

import {
  createPairingToken,
  deviceNameFromUserAgent,
  listPairedDevices,
  PAIRING_RATE_LIMIT,
  PAIRING_TOKEN_TTL_MS,
  PAIRING_TOKENS_CONFIG_KEY,
  redeemPairingToken,
  resetPairingRateLimit,
  revokePairedDevice,
  touchPairedDevice,
} from "@/lib/phone-pairing";
import { identityFromClaims, PAIRED_DEVICES_CONFIG_KEY, pairedDeviceIds } from "@/lib/session-identity";

const OWNER = { username: "owner", isOwner: true };
const ALICE = { username: "alice", isOwner: false };
const BOB = { username: "bob", isOwner: false };
const ALICE_SV = "a1a1a1a1a1a1a1a1";
const PHONE_UA = "Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Mobile Safari/537.36";
const T0 = Date.parse("2026-12-18T10:00:00.000Z");

async function make(who = ALICE, now = T0): Promise<string> {
  const made = await createPairingToken(who, now);
  if (!made.ok) throw new Error(made.code);
  return made.token;
}

/** Who a cookie carrying these claims is now, by the shared rule. */
function cookieIdentity(claims: Record<string, unknown>) {
  return identityFromClaims(claims, "owner", new Map(registry), pairedDeviceIds(store.get(PAIRED_DEVICES_CONFIG_KEY)));
}

beforeEach(() => {
  store.clear();
  registry.clear();
  registry.set("alice", ALICE_SV);
  registry.set("bob", "b0b0b0b0b0b0b0b0");
  resetPairingRateLimit();
});

describe("the pairing token", () => {
  it("is 256 random bits and only its SHA-256 is stored", async () => {
    const made = await createPairingToken(ALICE, T0);
    expect(made.ok).toBe(true);
    if (!made.ok) return;
    expect(made.token).toMatch(/^[0-9a-f]{64}$/);
    expect(made.expiresAt).toBe(T0 + PAIRING_TOKEN_TTL_MS);
    expect(JSON.stringify(store.get(PAIRING_TOKENS_CONFIG_KEY))).not.toContain(made.token);
    expect(store.get(PAIRING_TOKENS_CONFIG_KEY)).toEqual([
      expect.objectContaining({ username: "alice", sv: ALICE_SV, sha256: expect.stringMatching(/^[0-9a-f]{64}$/) }),
    ]);
  });

  it("works once: the first use pairs the phone, the second is refused", async () => {
    const token = await make();
    const first = await redeemPairingToken(token, PHONE_UA, T0 + 1_000);
    expect(first).toEqual({ username: "alice", sv: ALICE_SV, deviceId: expect.stringMatching(/^[0-9a-f]{32}$/) });
    expect(await redeemPairingToken(token, PHONE_UA, T0 + 2_000)).toBeNull();
    expect(store.get(PAIRING_TOKENS_CONFIG_KEY)).toEqual([]);
    expect(await listPairedDevices(ALICE)).toEqual([
      expect.objectContaining({ id: first?.deviceId, username: "alice", name: "Android · Chrome" }),
    ]);
  });

  it("is spent exactly once when the same URL is opened twice at once", async () => {
    const token = await make();
    const both = await Promise.all([redeemPairingToken(token, PHONE_UA, T0), redeemPairingToken(token, PHONE_UA, T0)]);
    expect(both.filter(Boolean)).toHaveLength(1);
    expect(store.get(PAIRED_DEVICES_CONFIG_KEY)).toHaveLength(1);
  });

  it("fails after 5 minutes, and is gone afterwards", async () => {
    const token = await make();
    expect(await redeemPairingToken(token, PHONE_UA, T0 + PAIRING_TOKEN_TTL_MS)).toBeNull();
    expect(store.get(PAIRED_DEVICES_CONFIG_KEY)).toBeUndefined();
    expect(await redeemPairingToken(token, PHONE_UA, T0 + 1_000)).toBeNull();
  });

  it("still works just before the 5 minutes are up", async () => {
    const token = await make();
    expect(await redeemPairingToken(token, PHONE_UA, T0 + PAIRING_TOKEN_TTL_MS - 1)).not.toBeNull();
  });

  it("refuses an unknown or malformed token", async () => {
    await make();
    expect(await redeemPairingToken("f".repeat(64), PHONE_UA, T0)).toBeNull();
    expect(await redeemPairingToken("not-a-token", PHONE_UA, T0)).toBeNull();
    expect(await redeemPairingToken("", PHONE_UA, T0)).toBeNull();
    expect(store.get(PAIRING_TOKENS_CONFIG_KEY)).toHaveLength(1);
  });

  it("signs in only the user who created it, never the owner by default", async () => {
    const aliceToken = await make(ALICE);
    const ownerToken = await make(OWNER);
    const alice = await redeemPairingToken(aliceToken, PHONE_UA, T0);
    const owner = await redeemPairingToken(ownerToken, PHONE_UA, T0);
    expect(alice?.username).toBe("alice");
    expect(owner).toEqual(expect.objectContaining({ username: "owner", sv: null }));
    expect(cookieIdentity({ u: alice?.username, sv: alice?.sv, pd: alice?.deviceId })).toEqual({ username: "alice", isOwner: false });
  });

  it("is refused when its maker was removed, or removed and re-created under the same name", async () => {
    const gone = await make(ALICE);
    registry.delete("alice");
    expect(await redeemPairingToken(gone, PHONE_UA, T0)).toBeNull();

    registry.set("alice", ALICE_SV);
    const recreated = await make(ALICE);
    registry.set("alice", "c0c0c0c0c0c0c0c0");
    expect(await redeemPairingToken(recreated, PHONE_UA, T0)).toBeNull();
    expect(store.get(PAIRED_DEVICES_CONFIG_KEY)).toBeUndefined();
  });

  it("a new code replaces the person's earlier one, not anyone else's", async () => {
    const old = await make(ALICE);
    const bobs = await make(BOB);
    const fresh = await make(ALICE, T0 + 10_000);
    expect(await redeemPairingToken(old, PHONE_UA, T0 + 20_000)).toBeNull();
    expect(await redeemPairingToken(bobs, PHONE_UA, T0 + 20_000)).not.toBeNull();
    expect(await redeemPairingToken(fresh, PHONE_UA, T0 + 20_000)).not.toBeNull();
  });

  it("creation is rate-limited per person", async () => {
    for (let i = 0; i < PAIRING_RATE_LIMIT; i++) expect((await createPairingToken(ALICE, T0 + i)).ok).toBe(true);
    expect(await createPairingToken(ALICE, T0 + 100)).toEqual({ ok: false, code: "rate_limited" });
    expect((await createPairingToken(BOB, T0 + 100)).ok).toBe(true);
  });
});

describe("paired devices", () => {
  it("revoke ends the paired session: the cookie that worked is nobody's afterwards", async () => {
    const paired = await redeemPairingToken(await make(ALICE), PHONE_UA, T0);
    const claims = { u: "alice", sv: ALICE_SV, pd: paired?.deviceId };
    expect(cookieIdentity(claims)).toEqual({ username: "alice", isOwner: false });

    expect(await revokePairedDevice(ALICE, paired!.deviceId)).toBe(true);
    expect(cookieIdentity(claims)).toBeNull();
    expect(await listPairedDevices(ALICE)).toEqual([]);
  });

  it("a person revokes only their own devices; the owner any", async () => {
    const alice = await redeemPairingToken(await make(ALICE), PHONE_UA, T0);
    const bob = await redeemPairingToken(await make(BOB), PHONE_UA, T0);
    expect(await revokePairedDevice(BOB, alice!.deviceId)).toBe(false);
    expect((await listPairedDevices(BOB)).map((d) => d.username)).toEqual(["bob"]);
    expect((await listPairedDevices(OWNER)).map((d) => d.username)).toEqual(["alice", "bob"]);
    expect(await revokePairedDevice(OWNER, bob!.deviceId)).toBe(true);
    expect(await revokePairedDevice(OWNER, "0".repeat(32))).toBe(false);
  });

  it("revoking one phone leaves the person's other sessions alone", async () => {
    const one = await redeemPairingToken(await make(ALICE), PHONE_UA, T0);
    const two = await redeemPairingToken(await make(ALICE, T0 + 1), PHONE_UA, T0 + 1);
    await revokePairedDevice(ALICE, one!.deviceId);
    expect(cookieIdentity({ u: "alice", sv: ALICE_SV, pd: two?.deviceId })).toEqual({ username: "alice", isOwner: false });
    expect(cookieIdentity({ u: "alice", sv: ALICE_SV })).toEqual({ username: "alice", isOwner: false });
  });

  it("last seen moves at most every few minutes", async () => {
    const paired = await redeemPairingToken(await make(ALICE), PHONE_UA, T0);
    await touchPairedDevice(paired!.deviceId, T0 + 60_000);
    expect((await listPairedDevices(ALICE))[0].lastSeen).toBe(new Date(T0).toISOString());
    await touchPairedDevice(paired!.deviceId, T0 + 6 * 60_000);
    expect((await listPairedDevices(ALICE))[0].lastSeen).toBe(new Date(T0 + 6 * 60_000).toISOString());
  });

  it("names the device from its user agent", () => {
    expect(deviceNameFromUserAgent(PHONE_UA)).toBe("Android · Chrome");
    expect(deviceNameFromUserAgent("Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1")).toBe("iPhone · Safari");
    expect(deviceNameFromUserAgent(null)).toBe("");
  });
});
