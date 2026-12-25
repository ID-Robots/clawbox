/**
 * /login-api/pair (TASK-3703): a signed-in person gets a one-time QR address
 * on the box's Remote Access origin; the phone opening it gets that person's
 * session cookie, bound to a paired device, and lands on the desktop. A used,
 * expired or unknown code gets one plain page. Revoke ends the phone's session.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const store = vi.hoisted(() => new Map<string, unknown>());
const session = vi.hoisted(() => ({ who: null as { username: string; isOwner: boolean } | null }));
const tunnel = vi.hoisted(() => ({ running: true, tunnelUrl: "https://example-box.trycloudflare.com" as string | null }));

vi.mock("@/lib/config-store", () => ({
  DATA_DIR: "/nonexistent/clawbox-pair-test/data",
  get: vi.fn(async (key: string) => structuredClone(store.get(key))),
  getKnown: vi.fn(async (key: string) => ({ value: structuredClone(store.get(key)), known: true })),
  setMany: vi.fn(async (entries: Record<string, unknown>) => {
    for (const [key, value] of Object.entries(entries)) store.set(key, structuredClone(value));
  }),
}));
/** The one member account, as findUser and the stored registry both hold it. */
const ALICE_RECORD = vi.hoisted(() => ({ username: "alice", createdAt: "2026-11-01T09:00:00.000Z", sv: "a1a1a1a1a1a1a1a1" }));
vi.mock("@/lib/clawbox-users", () => ({
  findUser: vi.fn(async (username: string) => (username === "alice" ? { ...ALICE_RECORD } : null)),
}));
vi.mock("@/lib/audit-log", () => ({ recordAudit: vi.fn(async () => undefined) }));
vi.mock("@/lib/route-auth", () => ({ sessionIdentity: vi.fn(async () => session.who) }));
vi.mock("@/lib/tunnel", () => ({ getTunnelStatus: vi.fn(async () => ({ ...tunnel })) }));

import { createSessionCookie, readSessionClaims } from "@/lib/auth";
import { clearPairingTokens, PAIRING_TOKENS_CONFIG_KEY, resetPairingRateLimit, pairedDeviceIdOf } from "@/lib/phone-pairing";
import { identityFromClaims, PAIRED_DEVICES_CONFIG_KEY, pairedDeviceIds } from "@/lib/session-identity";
import { GET, HEAD, POST } from "@/app/login-api/pair/route";
import { DELETE, GET as LIST } from "@/app/login-api/pair/devices/route";

const SECRET = "pair-test-secret-0123456789abcdef0123456789";
const PHONE_UA = "Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Mobile Safari/537.36";

/** POST /login-api/pair with a session cookie: a browser's own sign-in, or `cookie` (a paired phone's). */
function ask(cookie = createSessionCookie(3600, SECRET, 0, { u: "alice", sv: "a1a1a1a1a1a1a1a1" })): Promise<Response> {
  return POST(new Request("http://clawbox.local/login-api/pair", { method: "POST", headers: { cookie: `clawbox_session=${cookie}` } }));
}

async function makeCode(): Promise<string> {
  const res = await ask();
  expect(res.status).toBe(200);
  return ((await res.json()) as { url: string }).url;
}

function open(url: string): Promise<Response> {
  const { pathname, search } = new URL(url);
  return GET(new Request(`http://127.0.0.1${pathname}${search}`, { headers: { "user-agent": PHONE_UA, "x-forwarded-proto": "https" } }));
}

function sessionCookie(res: Response): string {
  const line = res.headers.getSetCookie().find((l) => l.startsWith("clawbox_session=")) ?? "";
  return line;
}

beforeEach(() => {
  store.clear();
  store.set("clawbox_users", [ALICE_RECORD]);
  resetPairingRateLimit();
  session.who = { username: "alice", isOwner: false };
  tunnel.running = true;
  tunnel.tunnelUrl = "https://example-box.trycloudflare.com";
  process.env.SESSION_SECRET = SECRET;
  process.env.CLAWBOX_USER = "owner";
});

afterEach(() => {
  delete process.env.SESSION_SECRET;
  delete process.env.CLAWBOX_USER;
});

describe("POST /login-api/pair", () => {
  it("answers a one-time address on the Remote Access origin", async () => {
    const url = await makeCode();
    expect(url).toMatch(/^https:\/\/example-box\.trycloudflare\.com\/login-api\/pair\?t=[0-9a-f]{64}$/);
  });

  it("needs a signed-in person", async () => {
    session.who = null;
    const res = await POST(new Request("http://clawbox.local/login-api/pair", { method: "POST" }));
    expect(res.status).toBe(401);
    expect([...store.keys()]).toEqual(["clawbox_users"]);
  });

  it("makes no code while Remote Access is off", async () => {
    tunnel.running = false;
    tunnel.tunnelUrl = null;
    const res = await ask();
    expect(res.status).toBe(409);
    expect(((await res.json()) as { code: string }).code).toBe("remote_off");
    expect([...store.keys()]).toEqual(["clawbox_users"]);
  });

  it("makes no code for a session whose version changed after it was verified", async () => {
    // sessionIdentity verified this cookie's version; the user's own password
    // change rotated it (the registry now holds a1a1…) before the code was made.
    const res = await ask(createSessionCookie(3600, SECRET, 0, { u: "alice", sv: "c0c0c0c0c0c0c0c0" }));
    expect(res.status).toBe(401);
    expect(store.get(PAIRING_TOKENS_CONFIG_KEY)).toBeUndefined();
  });

  it("refuses a paired phone: its codes would outlive its Revoke", async () => {
    const phone = sessionCookie(await open(await makeCode())).split(";")[0].slice("clawbox_session=".length);
    const res = await ask(phone);
    expect(res.status).toBe(403);
    expect(((await res.json()) as { code: string }).code).toBe("paired_device");
    expect(store.get(PAIRING_TOKENS_CONFIG_KEY)).toEqual([]);
  });
});

describe("GET /login-api/pair?t=", () => {
  it("signs the phone in as the person who made the code and sends it to the desktop", async () => {
    const res = await open(await makeCode());
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe("/?notice=paired");
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(res.headers.get("referrer-policy")).toBe("no-referrer");
    const line = sessionCookie(res);
    expect(line).toMatch(/HttpOnly/i);
    expect(line).toMatch(/SameSite=lax/i);
    expect(line).toMatch(/Secure/i);
    const claims = readSessionClaims(line.split(";")[0].slice("clawbox_session=".length), SECRET, 0);
    expect(claims).toEqual(expect.objectContaining({ u: "alice", sv: "a1a1a1a1a1a1a1a1", pd: expect.stringMatching(/^r[0-9a-f]{32}$/) }));
    const devices = pairedDeviceIds(store.get(PAIRED_DEVICES_CONFIG_KEY));
    expect(identityFromClaims(claims!, "owner", new Map([["alice", "a1a1a1a1a1a1a1a1"]]), devices)).toEqual({ username: "alice", isOwner: false });
  });

  it("a HEAD (a link preview) never spends the code", async () => {
    const url = await makeCode();
    const head = await HEAD();
    expect(head.status).toBe(405);
    expect((await open(url)).status).toBe(302);
  });

  it("gives the phone the idle limit, 30 days, not a browser's day (TASK-3923)", async () => {
    expect(sessionCookie(await open(await makeCode()))).toMatch(/Max-Age=2592000;/);
  });

  it("refuses a reused, an expired and an unknown code with the same plain page", async () => {
    const url = await makeCode();
    await open(url);
    const reused = await open(url);

    let expired: Response;
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const late = await makeCode();
      vi.setSystemTime(Date.now() + 5 * 60_000 + 1);
      expired = await open(late);
    } finally {
      vi.useRealTimers();
    }
    const unknown = await open(`https://example-box.trycloudflare.com/login-api/pair?t=${"0".repeat(64)}`);

    const bodies = [];
    for (const res of [reused, expired, unknown]) {
      expect(res.status).toBe(410);
      expect(res.headers.get("cache-control")).toBe("no-store");
      expect(res.headers.get("referrer-policy")).toBe("no-referrer");
      expect(res.headers.getSetCookie()).toEqual([]);
      bodies.push(await res.text());
    }
    expect(new Set(bodies).size).toBe(1);
    expect(bodies[0]).toContain("This pairing link does not work");
  });
});

describe("overlapping redemption", () => {
  it("two opens of one code at once: one 302, one 410, one device, no cookie on the 410", async () => {
    const url = await makeCode();
    const results = await Promise.all([open(url), open(url)]);
    expect(results.map((r) => r.status).sort()).toEqual([302, 410]);
    const refusedRes = results.find((r) => r.status === 410)!;
    expect(refusedRes.headers.getSetCookie()).toEqual([]);
    expect(sessionCookie(results.find((r) => r.status === 302)!)).toMatch(/^clawbox_session=/);
    expect(pairedDeviceIds(store.get(PAIRED_DEVICES_CONFIG_KEY)).size).toBe(1);
  });
});

describe("the phone's cookie", () => {
  it("is signed with the generation redemption checked, not a separate read that failed", async () => {
    store.set("session_generation", 2);
    const res0 = await ask(createSessionCookie(3600, SECRET, 2, { u: "alice", sv: "a1a1a1a1a1a1a1a1" }));
    const url = ((await res0.json()) as { url: string }).url;
    // The forgiving read of the generation fails now (it would answer 0);
    // redemption's own strict read still says 2.
    const { get } = await import("@/lib/config-store");
    vi.mocked(get).mockImplementation(async (key: string) => (key === "session_generation" ? undefined : structuredClone(store.get(key))));
    try {
      const res = await open(url);
      expect(res.status).toBe(302);
      const claims = readSessionClaims(sessionCookie(res).split(";")[0].slice("clawbox_session=".length), SECRET);
      expect(claims?.gen).toBe(2);
    } finally {
      vi.mocked(get).mockImplementation(async (key: string) => structuredClone(store.get(key)));
    }
  });
});

describe("an owner password change", () => {
  it("refuses a code made before it (the credentials route clears them after bumping the generation)", async () => {
    session.who = { username: "owner", isOwner: true };
    const url = await makeCode();
    await clearPairingTokens();
    const res = await open(url);
    expect(res.status).toBe(410);
    expect(res.headers.getSetCookie()).toEqual([]);
    expect(store.get(PAIRED_DEVICES_CONFIG_KEY)).toBeUndefined();
  });

  it("refuses a code made before it even when clearing the codes failed: the code is bound to the session generation", async () => {
    session.who = { username: "owner", isOwner: true };
    const url = await makeCode();
    const { setMany } = await import("@/lib/config-store");
    vi.mocked(setMany).mockRejectedValueOnce(new Error("EIO"));
    await expect(clearPairingTokens()).rejects.toThrow("EIO");
    expect(store.get(PAIRING_TOKENS_CONFIG_KEY)).toHaveLength(1);
    // The change bumped the generation; the store is writable again.
    store.set("session_generation", 1);

    const res = await open(url);
    expect(res.status).toBe(410);
    expect(res.headers.getSetCookie()).toEqual([]);
    expect(store.get(PAIRED_DEVICES_CONFIG_KEY)).toBeUndefined();
    expect(store.get(PAIRING_TOKENS_CONFIG_KEY)).toEqual([]);
  });
});

describe("/login-api/pair/devices", () => {
  it("lists the phone and Revoke ends its session", async () => {
    const res = await open(await makeCode());
    const claims = readSessionClaims(sessionCookie(res).split(";")[0].slice("clawbox_session=".length), SECRET, 0)!;
    const list = (await (await LIST(new Request("http://clawbox.local/login-api/pair/devices"))).json()) as { devices: Array<{ id: string; name: string }> };
    const id = pairedDeviceIdOf(claims.pd);
    expect(list.devices).toEqual([expect.objectContaining({ id, name: "Android · Chrome" })]);

    const revoked = await DELETE(new Request(`http://clawbox.local/login-api/pair/devices?id=${id}`, { method: "DELETE" }));
    expect(revoked.status).toBe(200);
    const devices = pairedDeviceIds(store.get(PAIRED_DEVICES_CONFIG_KEY));
    expect(identityFromClaims(claims, "owner", new Map([["alice", "a1a1a1a1a1a1a1a1"]]), devices)).toBeNull();
  });

  it("another user cannot revoke it", async () => {
    const res = await open(await makeCode());
    const id = pairedDeviceIdOf(readSessionClaims(sessionCookie(res).split(";")[0].slice("clawbox_session=".length), SECRET, 0)!.pd)!;
    session.who = { username: "bob", isOwner: false };
    const denied = await DELETE(new Request(`http://clawbox.local/login-api/pair/devices?id=${id}`, { method: "DELETE" }));
    expect(denied.status).toBe(404);
    expect(pairedDeviceIds(store.get(PAIRED_DEVICES_CONFIG_KEY)).has(id)).toBe(true);
  });
});
