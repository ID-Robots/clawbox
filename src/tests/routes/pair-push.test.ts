/**
 * /login-api/pair/push (TASK-3704): the "Notifications on this phone" switch.
 * The owner's alone, for the paired phone their cookie names (`pd`); the
 * subscription is checked before it is kept, and the device list says only
 * whether a phone's notifications are on — never the endpoint or its keys.
 */
import crypto from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const store = vi.hoisted(() => new Map<string, unknown>());
const session = vi.hoisted(() => ({ who: null as { username: string; isOwner: boolean } | null }));

vi.mock("@/lib/config-store", () => ({
  DATA_DIR: "/nonexistent/clawbox-pair-push-test/data",
  get: vi.fn(async (key: string) => structuredClone(store.get(key))),
  getKnown: vi.fn(async (key: string) => ({ value: structuredClone(store.get(key)), known: true })),
  setMany: vi.fn(async (entries: Record<string, unknown>) => {
    for (const [key, value] of Object.entries(entries)) store.set(key, structuredClone(value));
  }),
}));
const ALICE_RECORD = vi.hoisted(() => ({ username: "alice", createdAt: "2026-11-01T09:00:00.000Z", sv: "a1a1a1a1a1a1a1a1" }));
vi.mock("@/lib/clawbox-users", () => ({
  findUser: vi.fn(async (username: string) => (username === "alice" ? { ...ALICE_RECORD } : null)),
}));
vi.mock("@/lib/audit-log", () => ({ recordAudit: vi.fn(async () => undefined) }));
vi.mock("@/lib/route-auth", () => ({ sessionIdentity: vi.fn(async () => session.who) }));
// The key file is web-push.test.ts's to prove; here the box's public key is a placeholder.
const PUBLIC_KEY = vi.hoisted(() => `B${"Q".repeat(86)}`);
vi.mock("@/lib/web-push", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/web-push")>()),
  vapidPublicKey: vi.fn(async () => PUBLIC_KEY),
}));

import { createSessionCookie, type SessionCookieIdentity } from "@/lib/auth";
import { PAIRED_DEVICES_CONFIG_KEY } from "@/lib/session-identity";
import { DELETE, GET, POST } from "@/app/login-api/pair/push/route";
import { GET as LIST } from "@/app/login-api/pair/devices/route";

const SECRET = "pair-push-test-secret-0123456789abcdef012345";
const OWNER_PHONE = "a".repeat(32);
const OWNER_OTHER = "c".repeat(32);
const ALICE_PHONE = "b".repeat(32);

function subscription(endpoint = "https://fcm.googleapis.com/fcm/send/test-subscription-token") {
  const keys = crypto.createECDH("prime256v1");
  keys.generateKeys();
  // With the box's key it was made with, as the switch sends it.
  return { endpoint, keys: { p256dh: keys.getPublicKey().toString("base64url"), auth: crypto.randomBytes(16).toString("base64url") }, publicKey: PUBLIC_KEY };
}

/** A request with a session cookie carrying `claims` (the owner's, on their paired phone, by default). */
/** The owner's session in a browser that is no paired phone; add `pd` for one that is. */
const OWNER: SessionCookieIdentity = { u: "owner" };

function req(method: string, claims: SessionCookieIdentity = { ...OWNER, pd: OWNER_PHONE }, body?: unknown, query = "", gen = 0): Request {
  return new Request(`http://clawbox.local/login-api/pair/push${query}`, {
    method,
    headers: { cookie: `clawbox_session=${createSessionCookie(3600, SECRET, gen, claims)}`, "content-type": "application/json" },
    ...(body === undefined ? {} : { body: typeof body === "string" ? body : JSON.stringify(body) }),
  });
}

function listAs(claims: SessionCookieIdentity, gen = 0): Promise<Response> {
  return LIST(new Request("http://clawbox.local/login-api/pair/devices", { headers: { cookie: `clawbox_session=${createSessionCookie(3600, SECRET, gen, claims)}` } }));
}

function row(id: string, username: string, over: Record<string, unknown> = {}) {
  const at = new Date().toISOString();
  return { id, username, name: "Android · Chrome", pairedAt: at, lastSeen: at, ...over };
}

const pushOf = (id: string) => (store.get(PAIRED_DEVICES_CONFIG_KEY) as Array<{ id: string; push?: unknown }>).find((d) => d.id === id)?.push;

beforeEach(() => {
  store.clear();
  store.set("clawbox_users", [ALICE_RECORD]);
  store.set(PAIRED_DEVICES_CONFIG_KEY, [row(OWNER_PHONE, "owner"), row(OWNER_OTHER, "owner"), row(ALICE_PHONE, "alice", { account: ALICE_RECORD.createdAt })]);
  session.who = { username: "owner", isOwner: true };
  process.env.SESSION_SECRET = SECRET;
  process.env.CLAWBOX_USER = "owner";
});

afterEach(() => {
  delete process.env.SESSION_SECRET;
  delete process.env.CLAWBOX_USER;
});

describe("who may switch notifications", () => {
  it("nobody signed out (401)", async () => {
    session.who = null;
    expect((await GET(req("GET"))).status).toBe(401);
    expect((await POST(req("POST", undefined, subscription()))).status).toBe(401);
  });

  it("not a member, even on their own paired phone (403 owner_only)", async () => {
    session.who = { username: "alice", isOwner: false };
    const claims = { u: "alice", sv: ALICE_RECORD.sv, pd: ALICE_PHONE };
    for (const res of [await GET(req("GET", claims)), await POST(req("POST", claims, subscription())), await DELETE(req("DELETE", claims))]) {
      expect(res.status).toBe(403);
      expect(await res.json()).toEqual({ error: "owner_only" });
    }
    expect(pushOf(ALICE_PHONE)).toBeUndefined();
  });

  it("not a browser that is no paired phone: there is no device to switch (409)", async () => {
    expect((await GET(req("GET", OWNER))).status).toBe(409);
    expect((await POST(req("POST", OWNER, subscription()))).status).toBe(409);
    expect((await DELETE(req("DELETE", OWNER))).status).toBe(409);
  });

  it("not another site's page riding on the owner's cookie (403 cross_origin); our own page still switches", async () => {
    const from = (r: Request, origin: string) => {
      r.headers.set("origin", origin);
      return r;
    };
    store.set(PAIRED_DEVICES_CONFIG_KEY, [row(OWNER_PHONE, "owner", { push: { endpoint: subscription().endpoint, p256dh: "p", auth: "a" } }), row(OWNER_OTHER, "owner")]);
    const before = pushOf(OWNER_PHONE);
    for (const res of [
      await POST(from(req("POST", { ...OWNER, pd: OWNER_OTHER }, subscription()), "https://evil.example")),
      await DELETE(from(req("DELETE"), "https://evil.example")),
      await DELETE(from(req("DELETE", OWNER, undefined, `?id=${OWNER_PHONE}`), "null")),
    ]) {
      expect(res.status).toBe(403);
      expect(await res.json()).toMatchObject({ code: "cross_origin" });
    }
    expect(pushOf(OWNER_PHONE)).toEqual(before);
    expect(pushOf(OWNER_OTHER)).toBeUndefined();

    expect((await POST(from(req("POST", { ...OWNER, pd: OWNER_OTHER }, subscription()), "http://clawbox.local"))).status).toBe(200);
    expect(pushOf(OWNER_OTHER)).toBeDefined();
    expect((await DELETE(from(req("DELETE"), "http://clawbox.local"))).status).toBe(200);
    expect(pushOf(OWNER_PHONE)).toBeUndefined();
  });
});

describe("the switch", () => {
  it("GET answers the box's public key and whether this phone's notifications are on", async () => {
    const res = await GET(req("GET"));
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(await res.json()).toEqual({ publicKey: PUBLIC_KEY, enabled: false });
  });

  it("POST subscribes this phone, DELETE switches it off again", async () => {
    const sub = subscription();
    const on = await POST(req("POST", undefined, sub));
    expect(on.status).toBe(200);
    expect(pushOf(OWNER_PHONE)).toEqual({ endpoint: sub.endpoint, p256dh: sub.keys.p256dh, auth: sub.keys.auth, gen: 0 });
    expect(await (await GET(req("GET"))).json()).toEqual({ publicKey: PUBLIC_KEY, enabled: true });

    const off = await DELETE(req("DELETE"));
    expect(off.status).toBe(200);
    expect(pushOf(OWNER_PHONE)).toBeUndefined();
    expect(await (await GET(req("GET"))).json()).toEqual({ publicKey: PUBLIC_KEY, enabled: false });
  });

  it("the owner switches another of their phones off by id, from anywhere", async () => {
    await POST(req("POST", { ...OWNER, pd: OWNER_OTHER }, subscription()));
    expect(pushOf(OWNER_OTHER)).toBeDefined();
    const res = await DELETE(req("DELETE", OWNER, undefined, `?id=${OWNER_OTHER}`));
    expect(res.status).toBe(200);
    expect(pushOf(OWNER_OTHER)).toBeUndefined();
    expect((await DELETE(req("DELETE", OWNER, undefined, `?id=${"0".repeat(32)}`))).status).toBe(404);
  });

  it("refuses an endpoint off the known push services or a malformed subscription (400), and keeps nothing", async () => {
    const good = subscription();
    for (const body of [
      subscription("https://evil.example/push"),
      subscription("http://fcm.googleapis.com/fcm/send/x"),
      subscription("https://127.0.0.1/x"),
      { endpoint: good.endpoint, keys: { p256dh: good.keys.p256dh, auth: "short" } },
      { endpoint: good.endpoint },
      "not json",
      JSON.stringify({ ...good, pad: "x".repeat(5000) }),
    ]) {
      const res = await POST(req("POST", undefined, body));
      expect(res.status).toBe(400);
    }
    expect(pushOf(OWNER_PHONE)).toBeUndefined();
  });

  it("refuses a subscription made with a key the box no longer has (409 stale_key), and keeps nothing", async () => {
    const kept = subscription("https://fcm.googleapis.com/fcm/send/kept");
    expect((await POST(req("POST", undefined, kept))).status).toBe(200);
    const before = pushOf(OWNER_PHONE);
    const { publicKey: _key, ...unkeyed } = subscription();
    for (const body of [{ ...subscription(), publicKey: `B${"R".repeat(86)}` }, { ...subscription(), publicKey: 42 }, unkeyed]) {
      const res = await POST(req("POST", undefined, body));
      expect(res.status).toBe(409);
      expect(res.headers.get("cache-control")).toBe("no-store");
      expect(await res.json()).toMatchObject({ code: "stale_key" });
    }
    expect(pushOf(OWNER_PHONE)).toEqual(before);
    expect(pushOf(OWNER_OTHER)).toBeUndefined();
  });

  it("keeps nothing when the box cannot say its key (503)", async () => {
    const { vapidPublicKey } = await import("@/lib/web-push");
    vi.mocked(vapidPublicKey).mockRejectedValueOnce(new Error("key file unwritable"));
    const res = await POST(req("POST", undefined, subscription()));
    expect(res.status).toBe(503);
    expect(pushOf(OWNER_PHONE)).toBeUndefined();
  });

  it("keeps the session generation the cookie was verified at: after a password change the phone reads off, even where its row stays", async () => {
    expect((await POST(req("POST", undefined, subscription()))).status).toBe(200);
    expect(pushOf(OWNER_PHONE)).toMatchObject({ gen: 0 });
    expect(await (await GET(req("GET"))).json()).toEqual({ publicKey: PUBLIC_KEY, enabled: true });
    // The owner changed the password (generation 1); dropping this row failed.
    store.set("session_generation", 1);
    expect(await (await GET(req("GET", undefined, undefined, "", 1))).json()).toEqual({ publicKey: PUBLIC_KEY, enabled: false });
    const { devices } = (await (await listAs({ ...OWNER, pd: OWNER_PHONE }, 1)).json()) as { devices: Array<{ id: string; push: boolean }> };
    expect(devices.find((d) => d.id === OWNER_PHONE)?.push).toBe(false);
    // Switched on again from the cookie of generation 1: on.
    expect((await POST(req("POST", undefined, subscription(), "", 1))).status).toBe(200);
    expect(pushOf(OWNER_PHONE)).toMatchObject({ gen: 1 });
    expect(await (await GET(req("GET", undefined, undefined, "", 1))).json()).toEqual({ publicKey: PUBLIC_KEY, enabled: true });
  });
});

describe("GET /login-api/pair/devices", () => {
  it("says whether each phone's notifications are on and which phone is asking — never the endpoint or the keys", async () => {
    const sub = subscription();
    await POST(req("POST", undefined, sub));
    const res = await listAs({ ...OWNER, pd: OWNER_PHONE });
    const text = await res.clone().text();
    const { devices } = (await res.json()) as { devices: Array<Record<string, unknown>> };
    expect(devices.map((d) => [d.id, d.push, d.current])).toEqual([
      [OWNER_PHONE, true, true],
      [OWNER_OTHER, false, false],
      [ALICE_PHONE, false, false],
    ]);
    for (const leak of [sub.endpoint, "fcm.googleapis.com", sub.keys.p256dh, sub.keys.auth, "p256dh", "endpoint"]) expect(text).not.toContain(leak);
  });

  it("names no row current for a browser that is no paired phone", async () => {
    const { devices } = (await (await listAs(OWNER)).json()) as { devices: Array<{ current: boolean }> };
    expect(devices.every((d) => d.current === false)).toBe(true);
  });
});
