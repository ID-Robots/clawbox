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
  getKnown: vi.fn(async (key: string) => ({ value: structuredClone(store.get(key)), known: true })),
  setMany: vi.fn(async (entries: Record<string, unknown>) => {
    for (const [key, value] of Object.entries(entries)) store.set(key, structuredClone(value));
  }),
}));
vi.mock("@/lib/clawbox-users", () => ({
  findUser: vi.fn(async (username: string) =>
    registry.has(username) ? { username, createdAt: "", sv: registry.get(username) } : null),
}));
vi.mock("@/lib/auth", () => ({
  getSystemUsername: () => "owner",
  // The real one reads `session_generation` the same way, 0 when unset.
  getSessionGeneration: async () => {
    const g = store.get("session_generation");
    return typeof g === "number" ? g : 0;
  },
}));

import {
  clearPairingTokens,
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
    expect(first).toEqual({ username: "alice", sv: ALICE_SV, deviceId: expect.stringMatching(/^[0-9a-f]{32}$/), gen: 0 });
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

describe("an owner password change", () => {
  it("ends every unspent code, the owner's and everyone else's", async () => {
    const owners = await make(OWNER);
    const alices = await make(ALICE);
    await clearPairingTokens();
    expect(store.get(PAIRING_TOKENS_CONFIG_KEY)).toEqual([]);
    expect(await redeemPairingToken(owners, PHONE_UA, T0 + 1_000)).toBeNull();
    expect(await redeemPairingToken(alices, PHONE_UA, T0 + 1_000)).toBeNull();
    expect(store.get(PAIRED_DEVICES_CONFIG_KEY)).toBeUndefined();
  });

  it("is ordered with redemption: a code is spent before the clear or refused after it", async () => {
    const token = await make(OWNER);
    const bobs = await make(BOB);
    // All three are queued before any runs: the first redemption is ahead of
    // the clear, the second behind it.
    const [first, , after] = await Promise.all([
      redeemPairingToken(token, PHONE_UA, T0 + 1_000),
      clearPairingTokens(),
      redeemPairingToken(bobs, PHONE_UA, T0 + 1_000),
    ]);
    expect(first).toEqual(expect.objectContaining({ username: "owner" }));
    expect(after).toBeNull();
    expect([...pairedDeviceIds(store.get(PAIRED_DEVICES_CONFIG_KEY))]).toEqual([first!.deviceId]);
  });
});

describe("the session generation a code is bound to", () => {
  it("is stored with the code, and a code redeemed with no change since still works", async () => {
    store.set("session_generation", 3);
    const token = await make(OWNER);
    expect(store.get(PAIRING_TOKENS_CONFIG_KEY)).toEqual([expect.objectContaining({ gen: 3 })]);
    expect(await redeemPairingToken(token, PHONE_UA, T0 + 1_000)).toEqual(expect.objectContaining({ username: "owner" }));
  });

  it("refuses a code made before a password change even when clearing it failed", async () => {
    const owners = await make(OWNER);
    const alices = await make(ALICE);
    // The clear after the change fails: the codes stay in the store...
    const { setMany } = await import("@/lib/config-store");
    vi.mocked(setMany).mockRejectedValueOnce(new Error("EIO"));
    await expect(clearPairingTokens()).rejects.toThrow("EIO");
    expect(store.get(PAIRING_TOKENS_CONFIG_KEY)).toHaveLength(2);
    // ...the generation was bumped, and the store is writable again.
    store.set("session_generation", 1);

    expect(await redeemPairingToken(owners, PHONE_UA, T0 + 1_000)).toBeNull();
    expect(await redeemPairingToken(alices, PHONE_UA, T0 + 1_000)).toBeNull();
    // Spent, and no phone paired.
    expect(store.get(PAIRING_TOKENS_CONFIG_KEY)).toEqual([]);
    expect(store.get(PAIRED_DEVICES_CONFIG_KEY)).toBeUndefined();
  });

  it("refuses, and spends, a stored code that carries no generation (made before codes had one)", async () => {
    const token = await make(OWNER);
    const [stored] = store.get(PAIRING_TOKENS_CONFIG_KEY) as Array<Record<string, unknown>>;
    delete stored.gen;
    store.set(PAIRING_TOKENS_CONFIG_KEY, [stored]);
    expect(await redeemPairingToken(token, PHONE_UA, T0 + 1_000)).toBeNull();
    expect(store.get(PAIRING_TOKENS_CONFIG_KEY)).toEqual([]);
    expect(store.get(PAIRED_DEVICES_CONFIG_KEY)).toBeUndefined();
  });

  it("is checked against a strict read: an unreadable store stops the redemption without spending the code", async () => {
    const token = await make(OWNER);
    // The password change moved the generation on and its clear failed.
    store.set("session_generation", 1);
    const { getKnown } = await import("@/lib/config-store");
    // The forgiving read would answer 0 here, which the code carries.
    vi.mocked(getKnown).mockResolvedValueOnce({ value: undefined, known: false });
    await expect(redeemPairingToken(token, PHONE_UA, T0 + 1_000)).rejects.toThrow("session generation unreadable");
    expect(store.get(PAIRING_TOKENS_CONFIG_KEY)).toHaveLength(1);
    expect(store.get(PAIRED_DEVICES_CONFIG_KEY)).toBeUndefined();
    // Readable again: the generation has moved on, so it is refused and spent.
    expect(await redeemPairingToken(token, PHONE_UA, T0 + 2_000)).toBeNull();
    expect(store.get(PAIRING_TOKENS_CONFIG_KEY)).toEqual([]);
  });

  it("makes no code for a session verified under a generation that has since moved on", async () => {
    store.set("session_generation", 2);
    expect(await createPairingToken(OWNER, T0, 1)).toEqual({ ok: false, code: "unknown_user" });
    expect(store.get(PAIRING_TOKENS_CONFIG_KEY)).toBeUndefined();
    const made = await createPairingToken(OWNER, T0, 2);
    expect(made.ok).toBe(true);
  });

  it("is the one redemption checked, and redemption says which", async () => {
    store.set("session_generation", 4);
    const paired = await redeemPairingToken(await make(OWNER), PHONE_UA, T0 + 1_000);
    expect(paired).toEqual(expect.objectContaining({ gen: 4 }));
  });
});

describe("the session version a code is bound to", () => {
  it("is the one the caller's session was verified with: none is made after their own password change", async () => {
    // Verified with the version before the change; the registry holds the new one.
    expect(await createPairingToken(ALICE, T0, 0, "c0c0c0c0c0c0c0c0")).toEqual({ ok: false, code: "unknown_user" });
    expect(store.get(PAIRING_TOKENS_CONFIG_KEY)).toBeUndefined();
    const made = await createPairingToken(ALICE, T0, 0, ALICE_SV);
    expect(made.ok).toBe(true);
    expect(store.get(PAIRING_TOKENS_CONFIG_KEY)).toEqual([expect.objectContaining({ username: "alice", sv: ALICE_SV })]);
  });

  it("is null for the owner", async () => {
    expect((await createPairingToken(OWNER, T0, 0, null)).ok).toBe(true);
  });
});

describe("an unreadable device list", () => {
  it("aborts the redemption: nothing is written and the code stays unspent", async () => {
    const earlier = (await redeemPairingToken(await make(BOB), PHONE_UA, T0 + 1_000))!.deviceId;
    const token = await make(ALICE);
    const tokensBefore = structuredClone(store.get(PAIRING_TOKENS_CONFIG_KEY));
    const { getKnown } = await import("@/lib/config-store");
    // An EIO or a half-written file: the store cannot say what is listed
    // (the generation read just before it still answers).
    const asked: string[] = [];
    vi.mocked(getKnown).mockImplementation(async (key: string) => {
      asked.push(key);
      return key === PAIRED_DEVICES_CONFIG_KEY
        ? { value: undefined, known: false }
        : { value: structuredClone(store.get(key)), known: true };
    });
    try {
      await expect(redeemPairingToken(token, PHONE_UA, T0 + 2_000)).rejects.toThrow("paired devices unreadable");
    } finally {
      vi.mocked(getKnown).mockImplementation(async (key: string) => ({ value: structuredClone(store.get(key)), known: true }));
    }
    expect(asked).toContain(PAIRED_DEVICES_CONFIG_KEY);
    expect(store.get(PAIRING_TOKENS_CONFIG_KEY)).toEqual(tokensBefore);
    expect([...pairedDeviceIds(store.get(PAIRED_DEVICES_CONFIG_KEY))]).toEqual([earlier]);

    // Readable again: the same code pairs the phone beside the earlier one.
    const paired = await redeemPairingToken(token, PHONE_UA, T0 + 3_000);
    expect([...pairedDeviceIds(store.get(PAIRED_DEVICES_CONFIG_KEY))]).toEqual([earlier, paired!.deviceId]);
  });
});

describe("the code id", () => {
  it("is returned with the code and names the device row of the phone that used it", async () => {
    const made = await createPairingToken(ALICE, T0);
    if (!made.ok) throw new Error(made.code);
    expect(made.id).toMatch(/^[0-9a-f]{16}$/);
    expect(JSON.stringify(store.get(PAIRING_TOKENS_CONFIG_KEY))).toContain(made.id);
    await redeemPairingToken(made.token, PHONE_UA, T0 + 1_000);
    expect(await listPairedDevices(ALICE)).toEqual([expect.objectContaining({ codeId: made.id })]);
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
