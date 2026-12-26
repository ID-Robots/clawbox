/**
 * Pairing a phone by QR code (TASK-3703): the one-time token and the paired
 * device it becomes. A token works once, for five minutes, only for the
 * person who made it, and is stored as a digest; Revoke ends the device's
 * session through the same cookie rule every verifier applies.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const store = vi.hoisted(() => new Map<string, unknown>());
const registry = vi.hoisted(() => new Map<string, string>());
/** When each member account was created: one re-created under the same name has another time. */
const created = vi.hoisted(() => new Map<string, string>());
/** A key as the module reads it: the user registry is `registry` and `created`. */
const stored = vi.hoisted(() => (key: string): unknown => (key === "clawbox_users"
  ? [...registry].map(([username, sv]) => ({ username, createdAt: created.get(username) ?? "", sv }))
  : structuredClone(store.get(key))));

vi.mock("@/lib/config-store", () => ({
  get: vi.fn(async (key: string) => stored(key)),
  getKnown: vi.fn(async (key: string) => ({ value: stored(key), known: true })),
  setMany: vi.fn(async (entries: Record<string, unknown>) => {
    for (const [key, value] of Object.entries(entries)) store.set(key, structuredClone(value));
  }),
}));
vi.mock("@/lib/clawbox-users", () => ({
  findUser: vi.fn(async (username: string) =>
    registry.has(username) ? { username, createdAt: created.get(username) ?? "", sv: registry.get(username) } : null),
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
  dropPairedDevicePush,
  forgetPairedDevices,
  listPairedDevices,
  ownerPushDevices,
  PAIRED_IDLE_SECONDS,
  PAIRED_MAX_SECONDS,
  PAIRING_RATE_LIMIT,
  PAIRING_TOKEN_TTL_MS,
  PAIRING_TOKENS_CONFIG_KEY,
  redeemPairingToken,
  resetPairingRateLimit,
  revokePairedDevice,
  setPairedDevicePush,
  touchPairedDevice,
} from "@/lib/phone-pairing";
import { identityFromClaims, PAIRED_DEVICES_CONFIG_KEY, pairedCookieSeconds, pairedDeviceIds } from "@/lib/session-identity";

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
  // Listing and revoking judge a row's limits by the clock: the tests' clock is T0.
  vi.useFakeTimers({ now: T0, toFake: ["Date"] });
  store.clear();
  registry.clear();
  registry.set("alice", ALICE_SV);
  registry.set("bob", "b0b0b0b0b0b0b0b0");
  created.clear();
  created.set("alice", "2026-11-01T09:00:00.000Z");
  created.set("bob", "2026-11-02T09:00:00.000Z");
  resetPairingRateLimit();
});

afterEach(() => {
  vi.useRealTimers();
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
        : { value: stored(key), known: true };
    });
    try {
      await expect(redeemPairingToken(token, PHONE_UA, T0 + 2_000)).rejects.toThrow("paired devices unreadable");
    } finally {
      vi.mocked(getKnown).mockImplementation(async (key: string) => ({ value: stored(key), known: true }));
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

describe("a device row is kept only while a cookie could still use it", () => {
  const listedIds = () => [...pairedDeviceIds(store.get(PAIRED_DEVICES_CONFIG_KEY))];

  it("names the account it was paired for: a user re-created under the same name neither sees nor revokes the earlier one's phones", async () => {
    const earlier = (await redeemPairingToken(await make(ALICE), PHONE_UA, T0))!.deviceId;
    expect(store.get(PAIRED_DEVICES_CONFIG_KEY)).toEqual([expect.objectContaining({ username: "alice", account: "2026-11-01T09:00:00.000Z" })]);
    // The owner removes alice, then makes a new account under her name.
    registry.set("alice", "c0c0c0c0c0c0c0c0");
    created.set("alice", "2026-12-18T09:30:00.000Z");

    expect(await listPairedDevices(ALICE)).toEqual([]);
    expect(await revokePairedDevice(ALICE, earlier)).toBe(false);
    expect(await listPairedDevices(OWNER)).toEqual([]);
    // The new alice's own phone is hers, and the next write drops the earlier row.
    const hers = (await redeemPairingToken(await make(ALICE), PHONE_UA, T0 + 1_000))!.deviceId;
    expect(listedIds()).toEqual([hers]);
    expect((await listPairedDevices(ALICE)).map((d) => d.id)).toEqual([hers]);
  });

  it("drops a removed user's phones from the list at once, and from the store with the next write", async () => {
    const alices = (await redeemPairingToken(await make(ALICE), PHONE_UA, T0))!.deviceId;
    const bobs = (await redeemPairingToken(await make(BOB), PHONE_UA, T0))!.deviceId;
    registry.delete("alice");
    expect((await listPairedDevices(OWNER)).map((d) => d.id)).toEqual([bobs]);
    expect(listedIds()).toEqual([alices, bobs]);
    expect(await revokePairedDevice(OWNER, bobs)).toBe(true);
    expect(listedIds()).toEqual([]);
  });

  it("drops a phone past its idle limit: unlisted then, gone with the next write", async () => {
    const old = (await redeemPairingToken(await make(OWNER), PHONE_UA, T0))!.deviceId;
    const end = T0 + PAIRED_IDLE_SECONDS * 1000;
    expect((await listPairedDevices(OWNER, end - 60_000)).map((d) => d.id)).toEqual([old]);
    expect(await listPairedDevices(OWNER, end + 2 * 60_000)).toEqual([]);
    expect(await listPairedDevices(ALICE, end + 2 * 60_000)).toEqual([]);

    const fresh = (await redeemPairingToken(await make(ALICE, end + 2 * 60_000), PHONE_UA, end + 2 * 60_000))!.deviceId;
    expect(listedIds()).toEqual([fresh]);
  });

  it("lists a phone in use past its idle limit, and drops it at its maximum age", async () => {
    const id = (await redeemPairingToken(await make(OWNER), PHONE_UA, T0))!.deviceId;
    const end = T0 + PAIRED_MAX_SECONDS * 1000;
    for (let at = T0; at < end; at += PAIRED_IDLE_SECONDS * 500) await touchPairedDevice(id, at);
    await touchPairedDevice(id, end - 60_000);
    expect((await listPairedDevices(OWNER, end - 60_000)).map((d) => d.id)).toEqual([id]);
    expect(await listPairedDevices(OWNER, end + 2 * 60_000)).toEqual([]);
  });

  it("keeps every member's row when the user registry cannot be read, and shows none of them", async () => {
    const alices = (await redeemPairingToken(await make(ALICE), PHONE_UA, T0))!.deviceId;
    const { getKnown } = await import("@/lib/config-store");
    vi.mocked(getKnown).mockImplementation(async (key: string) =>
      key === "clawbox_users" ? { value: undefined, known: false } : { value: stored(key), known: true });
    try {
      const owners = (await redeemPairingToken(await make(OWNER), PHONE_UA, T0 + 1_000))!.deviceId;
      expect(listedIds()).toEqual([alices, owners]);
      expect((await listPairedDevices(OWNER)).map((d) => d.id)).toEqual([owners]);
      expect(await revokePairedDevice(ALICE, alices)).toBe(false);
    } finally {
      vi.mocked(getKnown).mockImplementation(async (key: string) => ({ value: stored(key), known: true }));
    }
    expect((await listPairedDevices(ALICE)).map((d) => d.id)).toEqual([alices]);
  });

  it("a password change drops the rows of the phones it signed out, all but the changing phone's own", async () => {
    const ownerPhone = (await redeemPairingToken(await make(OWNER), PHONE_UA, T0))!.deviceId;
    const ownerOther = (await redeemPairingToken(await make(OWNER, T0 + 1), PHONE_UA, T0 + 1))!.deviceId;
    const alicePhone = (await redeemPairingToken(await make(ALICE), PHONE_UA, T0))!.deviceId;
    const aliceOther = (await redeemPairingToken(await make(ALICE, T0 + 1), PHONE_UA, T0 + 1))!.deviceId;
    const bobPhone = (await redeemPairingToken(await make(BOB), PHONE_UA, T0))!.deviceId;

    // alice changes her own password from one of her phones.
    await forgetPairedDevices("alice", alicePhone);
    expect(listedIds()).toEqual([ownerPhone, ownerOther, alicePhone, bobPhone]);
    expect(listedIds()).not.toContain(aliceOther);
    // The owner resets bob's.
    await forgetPairedDevices("bob");
    expect(listedIds()).toEqual([ownerPhone, ownerOther, alicePhone]);
    // The owner changes theirs from a paired phone: every other session ended.
    await forgetPairedDevices(null, ownerPhone);
    expect(listedIds()).toEqual([ownerPhone]);
    // From a browser that is no phone: none is kept.
    await forgetPairedDevices(null);
    expect(store.get(PAIRED_DEVICES_CONFIG_KEY)).toEqual([]);
  });
});

describe("notifications on a paired phone (TASK-3704)", () => {
  /** A subscription as src/lib/web-push.ts accepts one, switched on under session generation 0; placeholders, never sent anywhere here. */
  const PUSH = { endpoint: "https://fcm.googleapis.com/fcm/send/placeholder-1", p256dh: "B".repeat(87), auth: "A".repeat(22), gen: 0 };
  const OTHER_PUSH = { ...PUSH, endpoint: "https://fcm.googleapis.com/fcm/send/placeholder-2" };
  const pushOf = (id: string) => (store.get(PAIRED_DEVICES_CONFIG_KEY) as Array<{ id: string; push?: unknown }>).find((d) => d.id === id)?.push;
  const ownerPhone = async (now = T0) => (await redeemPairingToken(await make(OWNER, now), PHONE_UA, now))!.deviceId;

  it("subscribe puts the subscription on the phone's own row; unsubscribe takes it off", async () => {
    const id = await ownerPhone();
    expect(await setPairedDevicePush(id, PUSH)).toBe(true);
    expect(pushOf(id)).toEqual(PUSH);
    expect(await ownerPushDevices()).toEqual([{ id, push: PUSH }]);

    expect(await setPairedDevicePush(id, null)).toBe(true);
    expect(pushOf(id)).toBeUndefined();
    expect(await ownerPushDevices()).toEqual([]);
    // Off twice is still off; a phone that is not paired has nothing to switch.
    expect(await setPairedDevicePush(id, null)).toBe(true);
    expect(await setPairedDevicePush("0".repeat(32), PUSH)).toBe(false);
  });

  it("is the owner's alone: a member's phone cannot switch it on", async () => {
    const alices = (await redeemPairingToken(await make(ALICE), PHONE_UA, T0))!.deviceId;
    expect(await setPairedDevicePush(alices, PUSH)).toBe(false);
    expect(pushOf(alices)).toBeUndefined();
    expect(await ownerPushDevices()).toEqual([]);
  });

  it("revoke removes the subscription with the row", async () => {
    const id = await ownerPhone();
    await setPairedDevicePush(id, PUSH);
    expect(await revokePairedDevice(OWNER, id)).toBe(true);
    expect(await ownerPushDevices()).toEqual([]);
    expect(JSON.stringify(store.get(PAIRED_DEVICES_CONFIG_KEY))).not.toContain(PUSH.endpoint);
  });

  it("a password change removes the subscriptions of the phones it signed out, and the changing phone keeps its own", async () => {
    const kept = await ownerPhone();
    const other = await ownerPhone(T0 + 1);
    await setPairedDevicePush(kept, PUSH);
    await setPairedDevicePush(other, OTHER_PUSH);
    await forgetPairedDevices(null, kept);
    expect(await ownerPushDevices()).toEqual([{ id: kept, push: PUSH }]);
    await forgetPairedDevices(null);
    expect(await ownerPushDevices()).toEqual([]);
    expect(JSON.stringify(store.get(PAIRED_DEVICES_CONFIG_KEY))).not.toContain("fcm.googleapis.com");
  });

  it("a phone past its session is never sent to, and goes with its subscription at the next write", async () => {
    const old = await ownerPhone();
    await setPairedDevicePush(old, PUSH);
    const end = T0 + PAIRED_IDLE_SECONDS * 1000 + 2 * 60_000;
    expect(await ownerPushDevices(end)).toEqual([]);
    expect(await setPairedDevicePush(old, PUSH, end)).toBe(false);
    await redeemPairingToken(await make(ALICE, end), PHONE_UA, end);
    expect(JSON.stringify(store.get(PAIRED_DEVICES_CONFIG_KEY))).not.toContain(PUSH.endpoint);
  });

  it("a subscription answered gone is dropped only while the row still holds that one", async () => {
    const id = await ownerPhone();
    await setPairedDevicePush(id, OTHER_PUSH);
    // The phone subscribed again before the old endpoint's 410 came back.
    await dropPairedDevicePush(id, PUSH.endpoint);
    expect(pushOf(id)).toEqual(OTHER_PUSH);
    await dropPairedDevicePush(id, OTHER_PUSH.endpoint);
    expect(pushOf(id)).toBeUndefined();
    expect([...pairedDeviceIds(store.get(PAIRED_DEVICES_CONFIG_KEY))]).toEqual([id]);
  });

  it("a password change ends a phone's notifications even where its row stays: an older generation is sent nothing and reads off", async () => {
    const id = await ownerPhone();
    expect(await setPairedDevicePush(id, PUSH)).toBe(true);
    expect(pushOf(id)).toEqual(PUSH);
    // The change bumped the generation, and dropping this phone's row failed.
    store.set("session_generation", 1);
    expect(await ownerPushDevices()).toEqual([]);
    expect((await listPairedDevices(OWNER)).map((d) => [d.id, d.push])).toEqual([[id, undefined]]);
    expect(pushOf(id)).toEqual(PUSH);
    // Switched on again from a cookie of the generation now: sent to again.
    const now = { ...PUSH, gen: 1 };
    expect(await setPairedDevicePush(id, now)).toBe(true);
    expect(await ownerPushDevices()).toEqual([{ id, push: now }]);
    expect((await listPairedDevices(OWNER))[0].push).toEqual(now);
  });

  it("a switch-on verified before a password change does not overwrite a newer generation's: it is refused and stores nothing", async () => {
    const id = await ownerPhone();
    store.set("session_generation", 1);
    const newer = { ...PUSH, gen: 1 };
    expect(await setPairedDevicePush(id, newer)).toBe(true);
    // The older request commits last, with the generation its cookie was verified at.
    expect(await setPairedDevicePush(id, { ...OTHER_PUSH, gen: 0 })).toBe(false);
    expect(pushOf(id)).toEqual(newer);
    expect(await ownerPushDevices()).toEqual([{ id, push: newer }]);
  });

  it("a session generation the store cannot read switches nothing on", async () => {
    const id = await ownerPhone();
    const { getKnown } = await import("@/lib/config-store");
    vi.mocked(getKnown).mockImplementation(async (key: string) =>
      key === "session_generation" ? { value: undefined, known: false } : { value: stored(key), known: true });
    try {
      expect(await setPairedDevicePush(id, PUSH)).toBe(false);
    } finally {
      vi.mocked(getKnown).mockImplementation(async (key: string) => ({ value: stored(key), known: true }));
    }
    expect(pushOf(id)).toBeUndefined();
  });

  it.each([
    ["without a generation", (() => { const { gen: _gen, ...bare } = PUSH; return bare; })()],
    ["stored as null (a corrupt row)", null],
  ])("a subscription %s is never sent to and reads off", async (_name, push) => {
    const id = await ownerPhone();
    store.set(PAIRED_DEVICES_CONFIG_KEY, (store.get(PAIRED_DEVICES_CONFIG_KEY) as Array<{ id: string }>).map((d) => (d.id === id ? { ...d, push } : d)));
    expect(await ownerPushDevices()).toEqual([]);
    expect((await listPairedDevices(OWNER))[0].push).toBeUndefined();
  });

  it("a session generation the store cannot read sends to none and reads every phone off", async () => {
    const id = await ownerPhone();
    await setPairedDevicePush(id, PUSH);
    const { getKnown } = await import("@/lib/config-store");
    vi.mocked(getKnown).mockImplementation(async (key: string) =>
      key === "session_generation" ? { value: undefined, known: false } : { value: stored(key), known: true });
    try {
      expect(await ownerPushDevices()).toEqual([]);
      expect((await listPairedDevices(OWNER))[0].push).toBeUndefined();
    } finally {
      vi.mocked(getKnown).mockImplementation(async (key: string) => ({ value: stored(key), known: true }));
    }
    expect(await ownerPushDevices()).toEqual([{ id, push: PUSH }]);
  });
});

describe("a paired phone's re-minted cookie", () => {
  it("lives what the cookie it replaces has left, never more", () => {
    const nowSec = Math.floor(T0 / 1000);
    expect(pairedCookieSeconds(nowSec + 600, T0)).toBe(600);
    expect(pairedCookieSeconds(nowSec + PAIRED_IDLE_SECONDS, T0)).toBe(PAIRED_IDLE_SECONDS);
    expect(pairedCookieSeconds(nowSec - 5, T0)).toBe(1);
    expect(pairedCookieSeconds(undefined, T0)).toBe(1);
  });
});
