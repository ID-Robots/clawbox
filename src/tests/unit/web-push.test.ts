/**
 * Web push to the owner's paired phones (TASK-3704, src/lib/web-push.ts):
 * RFC 8291 aes128gcm and an RFC 8292 VAPID token from node:crypto alone, the
 * box's key pair in a 0600 file, a payload of a title and an id and nothing
 * more, a subscription a push service answers gone dropped, and nothing that
 * goes wrong ever reaching the caller.
 *
 * The push service is a stubbed `fetch`; the phone is an ECDH key pair made
 * here, which decrypts what the box sent the way a browser does.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import vm from "node:vm";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { DecisionEntry } from "@/lib/coding-decision-state";

const store = vi.hoisted(() => new Map<string, unknown>());
let root = "";
vi.mock("@/lib/config-store", () => ({
  get DATA_DIR() { return path.join(root, "data"); },
  get: vi.fn(async (key: string) => structuredClone(store.get(key))),
  getKnown: vi.fn(async (key: string) => ({ value: structuredClone(store.get(key)), known: true })),
  setMany: vi.fn(async (entries: Record<string, unknown>) => {
    for (const [key, value] of Object.entries(entries)) store.set(key, structuredClone(value));
  }),
}));
vi.mock("@/lib/clawbox-users", () => ({ findUser: vi.fn(async () => null) }));
vi.mock("@/lib/auth", () => ({ getSystemUsername: () => "owner", getSessionGeneration: async () => 0 }));
vi.mock("@/lib/pending-actions", () => ({ pushPendingAction: vi.fn(async () => ({ id: "x", ts: 1 })) }));
// The decision's Telegram leg, switched off: this file is about the phone leg.
vi.mock("@/lib/coding-agent-notify", () => ({
  codingAgentTelegramOff: async () => "env",
  CODING_AGENT_TELEGRAM_ENV: "CLAWBOX_CODING_AGENT_TELEGRAM",
  CODING_AGENT_TELEGRAM_PREF: "ui_coding_agent_telegram_notify",
}));

import { encryptPushPayload, notifyOwnerPhones, parsePushSubscription, pushPayload, VAPID_FILE, vapidPublicKey } from "@/lib/web-push";
import { ownerPushDevices, setPairedDevicePush } from "@/lib/phone-pairing";
import { announceDecision } from "@/lib/coding-decision-notify";
import { normalizeOpenDecision, reviewDecision } from "@/lib/coding-decision-state";
import { PAIRED_DEVICES_CONFIG_KEY, pairedDeviceIds } from "@/lib/session-identity";

const OWNER_PHONE = "a".repeat(32);
const MEMBER_PHONE = "b".repeat(32);
const ENDPOINT = "https://fcm.googleapis.com/fcm/send/test-subscription-token";

const b64 = (value: string) => Buffer.from(value, "base64url");

/** A phone: its key pair and auth secret, and the subscription JSON its browser hands over. */
function phone(endpoint = ENDPOINT) {
  const keys = crypto.createECDH("prime256v1");
  keys.generateKeys();
  const auth = crypto.randomBytes(16);
  return { keys, auth, json: { endpoint, keys: { p256dh: keys.getPublicKey().toString("base64url"), auth: auth.toString("base64url") } } };
}

function hkdf(ikm: Buffer, salt: Buffer, info: string | Buffer, length: number): Buffer {
  return Buffer.from(crypto.hkdfSync("sha256", ikm, salt, typeof info === "string" ? Buffer.from(info) : info, length));
}

/** What the phone's browser does with an aes128gcm body (RFC 8291 §3, §4), written here apart from the module. */
function decrypt(body: Buffer, ua: crypto.ECDH, auth: Buffer): string {
  const salt = body.subarray(0, 16);
  const idlen = body[20];
  const asPublic = body.subarray(21, 21 + idlen);
  const sealed = body.subarray(21 + idlen);
  const ikm = hkdf(ua.computeSecret(asPublic), auth, Buffer.concat([Buffer.from("WebPush: info\0"), ua.getPublicKey(), asPublic]), 32);
  const decipher = crypto.createDecipheriv("aes-128-gcm", hkdf(ikm, salt, "Content-Encoding: aes128gcm\0", 16), hkdf(ikm, salt, "Content-Encoding: nonce\0", 12));
  decipher.setAuthTag(sealed.subarray(sealed.length - 16));
  const padded = Buffer.concat([decipher.update(sealed.subarray(0, sealed.length - 16)), decipher.final()]);
  let end = padded.length - 1;
  while (end > 0 && padded[end] === 0) end -= 1;
  expect(padded[end]).toBe(2);
  return padded.subarray(0, end).toString("utf-8");
}

interface Sent { url: string; headers: Record<string, string>; body: Buffer }

/** The push service, recorded, answering `status` (or failing like a box with no internet). */
function stubPushService(answer: number | "offline" = 201): Sent[] {
  const sent: Sent[] = [];
  vi.stubGlobal("fetch", vi.fn(async (url: unknown, init?: RequestInit) => {
    sent.push({ url: String(url), headers: init?.headers as Record<string, string>, body: Buffer.from(init?.body as Uint8Array) });
    if (answer === "offline") throw new TypeError("fetch failed");
    return new Response(null, { status: answer });
  }));
  return sent;
}

function row(id: string, username: string, over: Record<string, unknown> = {}) {
  const at = new Date().toISOString();
  return { id, username, name: "Android · Chrome", pairedAt: at, lastSeen: at, ...over };
}

async function subscribeOwnerPhone(endpoint = ENDPOINT, gen = 0) {
  // As a phone does: it subscribes with the public key GET handed it, from a cookie of session generation `gen`.
  await vapidPublicKey();
  const p = phone(endpoint);
  const push = parsePushSubscription(p.json);
  expect(push).not.toBeNull();
  expect(await setPairedDevicePush(OWNER_PHONE, push && { ...push, gen })).toBe(true);
  return p;
}

beforeAll(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "web-push-"));
});

afterAll(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

beforeEach(() => {
  store.clear();
  store.set(PAIRED_DEVICES_CONFIG_KEY, [row(OWNER_PHONE, "owner"), row(MEMBER_PHONE, "alice", { account: "2026-11-01T09:00:00.000Z" })]);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("the encrypted body (RFC 8291)", () => {
  it("is RFC 8291 Appendix A's, byte for byte, for its keys, salt and message", () => {
    // The published example's sender key and salt, so the body is the RFC's.
    const sender = crypto.createECDH("prime256v1");
    sender.setPrivateKey(b64("yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw"));
    const body = encryptPushPayload(
      Buffer.from("When I grow up, I want to be a watermelon"),
      { p256dh: "BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4", auth: "BTBZMqHH6r4Tts7J_aSIgg" },
      { sender, salt: b64("DGv6ra1nlYgDCS1FRnbzlw") },
    );
    expect(body.toString("base64url")).toBe(
      "DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A_yl95bQpu6cVPTpK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN",
    );
  });

  it("decrypts on the phone, with a fresh sender key and salt every time", () => {
    const p = phone();
    const keys = { p256dh: p.json.keys.p256dh, auth: p.json.keys.auth };
    const one = encryptPushPayload(Buffer.from("hello"), keys);
    const two = encryptPushPayload(Buffer.from("hello"), keys);
    expect(decrypt(one, p.keys, p.auth)).toBe("hello");
    expect(one.equals(two)).toBe(false);
  });
});

describe("a send", () => {
  it("POSTs to the phone's endpoint with TTL, Urgency, aes128gcm and a VAPID token that verifies with the box's public key", async () => {
    const p = await subscribeOwnerPhone();
    const sent = stubPushService();
    await notifyOwnerPhones("decision", "dec-abcd1234");
    expect(sent).toHaveLength(1);
    const [req] = sent;
    expect(req.url).toBe(ENDPOINT);
    expect(req.headers.TTL).toMatch(/^[1-9][0-9]*$/);
    expect(req.headers.Urgency).toBe("high");
    expect(req.headers["Content-Encoding"]).toBe("aes128gcm");

    const auth = /^vapid t=([\w-]+\.[\w-]+\.[\w-]+), k=([\w-]+)$/.exec(req.headers.Authorization);
    expect(auth).not.toBeNull();
    const [head, claims, signature] = auth![1].split(".");
    const k = b64(auth![2]);
    expect(auth![2]).toBe(await vapidPublicKey());
    const verifier = crypto.createPublicKey({
      key: { kty: "EC", crv: "P-256", x: k.subarray(1, 33).toString("base64url"), y: k.subarray(33).toString("base64url") },
      format: "jwk",
    });
    expect(crypto.verify("sha256", Buffer.from(`${head}.${claims}`), { key: verifier, dsaEncoding: "ieee-p1363" }, b64(signature))).toBe(true);
    expect(JSON.parse(b64(head).toString())).toEqual({ typ: "JWT", alg: "ES256" });
    const jwt = JSON.parse(b64(claims).toString()) as { aud: string; exp: number; sub: string };
    expect(jwt.aud).toBe("https://fcm.googleapis.com");
    expect(jwt.sub).toBe("https://clawbox.com");
    const now = Math.floor(Date.now() / 1000);
    expect(jwt.exp).toBeGreaterThan(now);
    expect(jwt.exp).toBeLessThanOrEqual(now + 24 * 60 * 60);

    expect(JSON.parse(decrypt(req.body, p.keys, p.auth))).toEqual({ title: "A coding decision is waiting for you", kind: "decision", id: "dec-abcd1234" });
  });

  it("keeps the key pair in a 0600 file in DATA_DIR, and only the public key leaves the box", async () => {
    await subscribeOwnerPhone();
    const sent = stubPushService();
    await notifyOwnerPhones("run", "run-k3x9q2ab");
    const file = path.join(root, "data", VAPID_FILE);
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    const stored = JSON.parse(fs.readFileSync(file, "utf-8")) as Record<string, string>;
    expect(stored.publicKey).toBe(await vapidPublicKey());
    const secret = Object.entries(stored).find(([name]) => name !== "publicKey")![1];
    expect(secret.length).toBeGreaterThan(20);
    const wire = JSON.stringify(sent.map((s) => ({ ...s, body: s.body.toString("base64url") })));
    expect(wire).toContain(stored.publicKey);
    expect(wire).not.toContain(secret);
  });

  it("carries a title and the id, never the entry's words, choices or project", async () => {
    const p = await subscribeOwnerPhone();
    const sent = stubPushService();
    const fields = normalizeOpenDecision(reviewDecision({ runId: "run-k3x9q2ab", projectId: "secret-project", prNumber: 12, base: "main", round: 1, maxRounds: 3, reason: "reviewClean" }));
    const entry: DecisionEntry = {
      ...fields!,
      id: "dec-abcd1234",
      createdAt: 1_700_000_000_000,
      ask: "MARKER-ASK paste sk-live-DO-NOT-LEAK into config.js?",
      unblocks: "MARKER-UNBLOCKS the run goes on",
    };
    await announceDecision(entry, null);
    expect(sent).toHaveLength(1);
    const text = decrypt(sent[0].body, p.keys, p.auth);
    expect(JSON.parse(text)).toEqual({ title: "A coding decision is waiting for you", kind: "decision", id: "dec-abcd1234" });
    for (const marker of ["MARKER", "DO-NOT-LEAK", "config.js", "secret-project", "Merge", "run-k3x9q2ab"]) expect(text).not.toContain(marker);
  });

  it("names a run or a team by its id only; an id of the wrong shape sends nothing", async () => {
    expect(pushPayload("run", "run-k3x9q2ab")).toEqual({ title: "A coding run has ended", kind: "run", id: "run-k3x9q2ab" });
    expect(pushPayload("team", "team-k3x9q2ab")).toEqual({ title: "A coding team has ended", kind: "team", id: "team-k3x9q2ab" });
    expect(pushPayload("run", "team-k3x9q2ab")).toBeNull();
    expect(pushPayload("decision", "dec-abcd1234<script>")).toBeNull();
    await subscribeOwnerPhone();
    const sent = stubPushService();
    await notifyOwnerPhones("team", "../../etc");
    expect(sent).toHaveLength(0);
  });

  it("goes only to the owner's phones that switched notifications on and can still sign in", async () => {
    const p = phone();
    const push = parsePushSubscription(p.json)!;
    // A member's row holding a subscription (the route never writes one) and
    // an owner's phone whose 24 h are over: neither is sent to.
    store.set(PAIRED_DEVICES_CONFIG_KEY, [
      row(MEMBER_PHONE, "alice", { account: "2026-11-01T09:00:00.000Z", push }),
      row("c".repeat(32), "owner", { pairedAt: "2020-01-01T00:00:00.000Z", push }),
      row(OWNER_PHONE, "owner"),
    ]);
    const sent = stubPushService();
    await notifyOwnerPhones("decision", "dec-abcd1234");
    expect(sent).toHaveLength(0);
  });

  it("never POSTs to a stored endpoint off the known push services", async () => {
    const p = phone();
    store.set(PAIRED_DEVICES_CONFIG_KEY, [row(OWNER_PHONE, "owner", { push: { endpoint: "https://127.0.0.1/internal", p256dh: p.json.keys.p256dh, auth: p.json.keys.auth } })]);
    const sent = stubPushService();
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    await notifyOwnerPhones("decision", "dec-abcd1234");
    expect(sent).toHaveLength(0);
  });
});

describe("a password change", () => {
  it("ends the notifications of a phone switched on before it, even where its row stays; switched on again, it is sent to", async () => {
    await subscribeOwnerPhone();
    // The change bumped the generation, and dropping this phone's row failed.
    store.set("session_generation", 1);
    const sent = stubPushService();
    await notifyOwnerPhones("decision", "dec-k3x9q2ab");
    expect(sent).toEqual([]);
    expect([...pairedDeviceIds(store.get(PAIRED_DEVICES_CONFIG_KEY))]).toContain(OWNER_PHONE);

    await subscribeOwnerPhone(ENDPOINT, 1);
    await notifyOwnerPhones("decision", "dec-k3x9q2ab");
    expect(sent.map((s) => s.url)).toEqual([ENDPOINT]);
  });
});

describe("a subscription the push service answers gone", () => {
  it.each([404, 410])("is dropped on a %i, and the phone stays paired", async (status) => {
    await subscribeOwnerPhone();
    stubPushService(status);
    await notifyOwnerPhones("run", "run-k3x9q2ab");
    expect(await ownerPushDevices()).toEqual([]);
    expect([...pairedDeviceIds(store.get(PAIRED_DEVICES_CONFIG_KEY))]).toContain(OWNER_PHONE);
  });

  it("is kept on any other answer", async () => {
    await subscribeOwnerPhone();
    stubPushService(500);
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    await notifyOwnerPhones("run", "run-k3x9q2ab");
    expect(await ownerPushDevices()).toHaveLength(1);
  });
});

describe("a new VAPID pair", () => {
  it("drops every stored subscription, made with the lost key; the phones stay paired", async () => {
    await subscribeOwnerPhone();
    const file = path.join(root, "data", VAPID_FILE);
    const before = JSON.parse(fs.readFileSync(file, "utf-8")) as { publicKey: string };
    fs.writeFileSync(file, "{ not json", { mode: 0o600 });
    // A fresh module, as after a restart: nothing kept in memory signs for the old file.
    vi.resetModules();
    const fresh = await import("@/lib/web-push");
    const sent = stubPushService();
    await fresh.notifyOwnerPhones("run", "run-k3x9q2ab");
    expect(sent).toEqual([]);
    expect(await ownerPushDevices()).toEqual([]);
    expect((store.get(PAIRED_DEVICES_CONFIG_KEY) as Array<{ push?: unknown }>).some((d) => d.push !== undefined)).toBe(false);
    expect([...pairedDeviceIds(store.get(PAIRED_DEVICES_CONFIG_KEY))]).toEqual([OWNER_PHONE, MEMBER_PHONE]);
    const after = JSON.parse(fs.readFileSync(file, "utf-8")) as { publicKey: string };
    expect(after.publicKey).not.toBe(before.publicKey);
    expect(await fresh.vapidPublicKey()).toBe(after.publicKey);
  });

  it("is not made over subscriptions it could not read: nothing dropped, nothing sent, the next send tries again", async () => {
    await subscribeOwnerPhone();
    const file = path.join(root, "data", VAPID_FILE);
    const good = fs.readFileSync(file);
    fs.writeFileSync(file, "{ not json", { mode: 0o600 });
    vi.resetModules();
    const config = await import("@/lib/config-store");
    const known = vi.mocked(config.getKnown).getMockImplementation()!;
    vi.mocked(config.getKnown).mockImplementation(async (key: string) => (key === PAIRED_DEVICES_CONFIG_KEY ? { value: undefined, known: false } : known(key)));
    try {
      const fresh = await import("@/lib/web-push");
      const sent = stubPushService();
      vi.spyOn(console, "warn").mockImplementation(() => undefined);
      await fresh.notifyOwnerPhones("run", "run-k3x9q2ab");
      expect(sent).toEqual([]);
      expect(fs.readFileSync(file, "utf-8")).toBe("{ not json");
      expect(await ownerPushDevices()).toHaveLength(1);
    } finally {
      vi.mocked(config.getKnown).mockImplementation(known);
      fs.writeFileSync(file, good, { mode: 0o600 });
    }
  });

  it("drops nothing while the stored pair reads", async () => {
    await subscribeOwnerPhone();
    vi.resetModules();
    const fresh = await import("@/lib/web-push");
    stubPushService();
    await fresh.notifyOwnerPhones("run", "run-k3x9q2ab");
    expect(await ownerPushDevices()).toHaveLength(1);
  });
});

describe("no internet", () => {
  it("is swallowed with one log line that names no endpoint and no key", async () => {
    const p = await subscribeOwnerPhone();
    stubPushService("offline");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    await expect(notifyOwnerPhones("team", "team-k3x9q2ab")).resolves.toBeUndefined();
    expect(warn).toHaveBeenCalledTimes(1);
    expect(error).not.toHaveBeenCalled();
    const logged = JSON.stringify(warn.mock.calls);
    for (const leak of ["fcm.googleapis.com", "test-subscription-token", p.json.keys.p256dh, p.json.keys.auth, await vapidPublicKey()]) expect(logged).not.toContain(leak);
    expect(await ownerPushDevices()).toHaveLength(1);
  });
});

describe("a subscription the box accepts", () => {
  it("is an https endpoint on a known push service with a P-256 key and a 16-byte auth secret", () => {
    for (const endpoint of [
      ENDPOINT,
      "https://web.push.apple.com/QGuQyavXutnMH_test",
      "https://updates.push.services.mozilla.com/wpush/v2/test",
      "https://wns2-par02p.notify.windows.com/w/?token=test",
    ]) expect(parsePushSubscription(phone(endpoint).json)?.endpoint).toBe(endpoint);
  });

  it("refuses any other address, so a client never makes the box POST where it chooses", () => {
    for (const endpoint of [
      "http://fcm.googleapis.com/fcm/send/x",
      "https://fcm.googleapis.com.evil.example/x",
      "https://evilpush.apple.com/x",
      "https://push.apple.com.evil.example/x",
      "https://fcm.googleapis.com:8443/x",
      "https://user:pass@fcm.googleapis.com/x",
      "https://127.0.0.1/x",
      "https://clawbox.local/x",
      `https://fcm.googleapis.com/${"x".repeat(1100)}`,
    ]) expect(parsePushSubscription(phone(endpoint).json)).toBeNull();
  });

  it("refuses keys that are not a P-256 point and a 16-byte secret", () => {
    const p = phone();
    const off = b64(p.json.keys.p256dh);
    off[40] ^= 1;
    for (const keys of [
      { p256dh: off.toString("base64url"), auth: p.json.keys.auth },
      { p256dh: p.json.keys.p256dh.slice(0, 40), auth: p.json.keys.auth },
      { p256dh: p.json.keys.p256dh, auth: crypto.randomBytes(8).toString("base64url") },
      { p256dh: `${p.json.keys.p256dh}!`, auth: p.json.keys.auth },
      { p256dh: p.json.keys.p256dh },
    ]) expect(parsePushSubscription({ endpoint: ENDPOINT, keys })).toBeNull();
    expect(parsePushSubscription(null)).toBeNull();
    expect(parsePushSubscription({ endpoint: ENDPOINT })).toBeNull();
  });
});

describe("public/push-sw.js", () => {
  const sw = fs.readFileSync(path.resolve(__dirname, "../../../public/push-sw.js"), "utf8");

  it("shows the push and opens the entry, run or team in the Coding Agent app on a tap", () => {
    expect(sw).toMatch(/addEventListener\(\s*'push'/);
    expect(sw).toMatch(/addEventListener\(\s*'notificationclick'/);
    expect(sw).toContain("showNotification(");
    expect(sw).toContain("/app/coding?decision=");
    expect(sw).toContain("/app/coding?run=");
    expect(sw).toContain("/app/coding?team=");
    expect(sw).toContain("openWindow(");
  });

  it("a tap on an address a window already shows focuses it AND hands it the named item; otherwise opens a window", async () => {
    const listeners: Record<string, (event: unknown) => void> = {};
    const origin = "https://clawbox.example";
    const href = `${origin}/app/coding?decision=dec-abcd1234`;
    const posted: unknown[] = [];
    const focus = vi.fn(async () => undefined);
    const openWindow = vi.fn(async () => null);
    let windows: Array<{ url: string; postMessage: (m: unknown) => void; focus: typeof focus }> = [];
    const self = {
      location: { origin },
      registration: { showNotification: vi.fn() },
      skipWaiting: vi.fn(),
      clients: { matchAll: async () => windows, openWindow },
      addEventListener: (type: string, fn: (event: unknown) => void) => {
        listeners[type] = fn;
      },
    };
    vm.runInNewContext(sw, { self, URL });
    const tap = async (url: string) => {
      let done: Promise<unknown> = Promise.resolve();
      listeners.notificationclick({ notification: { close: vi.fn(), data: { url } }, waitUntil: (p: Promise<unknown>) => (done = p) });
      await done;
    };

    windows = [
      { url: `${origin}/app/coding?decision=dec-zzzz9999`, postMessage: (m) => posted.push(["other", m]), focus },
      { url: href, postMessage: (m) => posted.push(["match", m]), focus },
    ];
    await tap("/app/coding?decision=dec-abcd1234");
    expect(posted).toEqual([["match", { type: "clawbox-push-open", url: href }]]);
    expect(focus).toHaveBeenCalledTimes(1);
    expect(openWindow).not.toHaveBeenCalled();

    windows = [{ url: `${origin}/app/coding`, postMessage: (m) => posted.push(["other", m]), focus }];
    await tap("/app/coding?decision=dec-abcd1234");
    expect(openWindow).toHaveBeenCalledWith(href);
    expect(posted).toHaveLength(1);
  });

  it("intercepts nothing and caches nothing", () => {
    expect(sw).not.toMatch(/addEventListener\(\s*['"]fetch['"]/);
    expect(sw).not.toMatch(/caches\.[a-z]+\(|cache\.(put|add)|respondWith/);
  });
});
