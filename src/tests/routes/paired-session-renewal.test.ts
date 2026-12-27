/**
 * A phone paired by QR code stays signed in while it is used (TASK-3923): the
 * real pairing, renewal, Revoke and password-change code over a real
 * data/config.json, judged by every check that reads the cookie — the
 * middleware, the two in-route ones and the WebSocket gate's — on a fake
 * clock. A web server restart is fresh modules over the same files.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createRequire } from "module";
import fs from "fs";
import os from "os";
import path from "path";
import { NextRequest } from "next/server";

vi.mock("@/lib/tunnel", () => ({ getTunnelStatus: vi.fn(async () => ({ running: true, tunnelUrl: "https://example-box.trycloudflare.com" })) }));
vi.mock("@/lib/audit-log", () => ({ recordAudit: vi.fn(async () => undefined), auditActorOf: vi.fn(async () => null) }));
// A member's password is checked by a root helper: every one is right here.
vi.mock("child_process", async (original) => {
  const real = await original<typeof import("child_process")>();
  return { ...real, spawn: vi.fn((_cmd, _args, options) => real.spawn("/bin/true", [], options)) };
});
vi.mock("@/lib/trial", () => ({ isTrialBox: vi.fn(async () => false) }));

const SECRET = "paired-renewal-test-secret-0123456789abcdef";
const OWNER = "clawbox";
const ALICE_SV = "a1b2c3d4e5f60718";
const T0 = Date.parse("2026-12-25T10:00:00.000Z");
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const FLAGS = "Path=/; Expires=…; Max-Age=…; Secure; HttpOnly; SameSite=lax";

const cjs = createRequire(import.meta.url)("../../../scripts/session-cookie.js");

/** The web server's modules, loaded again: what a restart leaves is what is on disk. */
async function boot() {
  vi.resetModules();
  return {
    auth: await import("@/lib/auth"),
    pairing: await import("@/lib/phone-pairing"),
    ownerSession: await import("@/lib/owner-session"),
    routeAuth: await import("@/lib/route-auth"),
    users: await import("@/lib/clawbox-users"),
    proxy: (await import("@/proxy")).proxy,
    pair: await import("@/app/login-api/pair/route"),
    devices: await import("@/app/login-api/pair/devices/route"),
    me: await import("@/app/setup-api/users/me/route"),
    login: await import("@/app/login-api/route"),
    logout: await import("@/app/login-api/logout/route"),
  };
}

let root: string;
let box: Awaited<ReturnType<typeof boot>>;
let writes = 0;
const configPath = () => path.join(root, "data", "config.json");
const config = () => JSON.parse(fs.readFileSync(configPath(), "utf-8"));

/** The middleware caches config.json on its mtime: two writes in one kernel tick must still read as two. */
function stamp() {
  writes += 1;
  const at = new Date(T0 + writes * 1_000);
  fs.utimesSync(configPath(), at, at);
}

function request(pathname: string, cookie: string | null, method = "GET"): NextRequest {
  return new NextRequest(`http://localhost${pathname}`, {
    method,
    // What cloudflared adds for a phone on the box's Remote Access address.
    headers: { "x-forwarded-proto": "https", ...(cookie ? { cookie: `clawbox_session=${cookie}` } : {}) },
  });
}

/** The session cookie an answer sets: its value, Max-Age and flags; null when it sets none. */
function setCookie(res: Response) {
  const line = res.headers.getSetCookie().find((l) => l.startsWith("clawbox_session="));
  if (!line) return null;
  const [pair, ...attributes] = line.split("; ");
  return {
    value: pair.slice("clawbox_session=".length),
    maxAge: Number(/Max-Age=(\d+)/.exec(line)![1]),
    flags: attributes.join("; ").replace(/Expires=[^;]+/, "Expires=…").replace(/Max-Age=\d+/, "Max-Age=…"),
  };
}

const claimsOf = (cookie: string) => JSON.parse(Buffer.from(cookie.split(".")[0], "base64url").toString());

/** Do all four checks accept the cookie now? They must agree. */
async function accepted(cookie: string): Promise<boolean> {
  stamp();
  const saved = config();
  const answers = {
    middleware: (await box.proxy(request("/", cookie))).headers.get("x-middleware-next") === "1",
    requireSession: (await box.routeAuth.sessionIdentity(request("/", cookie))) !== null,
    personSession: (await box.ownerSession.personSession(request("/", cookie))) !== null,
    webSocket: cjs.sessionFromCookieHeader(`clawbox_session=${cookie}`, {
      secret: SECRET,
      sessionGen: saved.session_generation ?? 0,
      users: cjs.parseUserRegistry(saved.clawbox_users, OWNER),
      devices: cjs.pairedDeviceIds(saved.paired_devices),
      owner: OWNER,
    }) !== null,
  };
  expect(new Set(Object.values(answers)).size, JSON.stringify(answers)).toBe(1);
  return answers.middleware;
}

/** A browser's own sign-in, as /login-api mints one. */
const browser = (seconds = 86_400, gen = 0) => box.auth.createSessionCookie(seconds, SECRET, gen, { u: OWNER });

async function pairPhone(cookie = browser()) {
  const made = await box.pair.POST(request("/login-api/pair", cookie, "POST"));
  expect(made.status).toBe(200);
  const { pathname, search } = new URL(((await made.json()) as { url: string }).url);
  const res = await box.pair.GET(request(pathname + search, null));
  expect(res.status).toBe(302);
  return setCookie(res)!;
}

/** The phone opens the desktop: the page, then what the page asks first. The cookie it holds afterwards. */
async function openApp(cookie: string): Promise<string> {
  expect(await accepted(cookie)).toBe(true);
  const res = await box.me.GET(request("/setup-api/users/me", cookie));
  expect(res.status).toBe(200);
  return setCookie(res)?.value ?? cookie;
}

const at = (ms: number) => vi.setSystemTime(ms);

beforeEach(async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "clawbox-paired-renewal-"));
  fs.mkdirSync(path.join(root, "data"));
  fs.writeFileSync(configPath(), JSON.stringify({
    setup_complete: true,
    password_configured: true,
    clawbox_users: [{ username: "alice", createdAt: "2026-11-01T09:00:00.000Z", sv: ALICE_SV }],
  }));
  vi.stubEnv("CLAWBOX_ROOT", root);
  vi.stubEnv("SESSION_SECRET", SECRET);
  vi.stubEnv("CLAWBOX_USER", OWNER);
  vi.stubEnv("CLAWBOX_TEST_MODE", "");
  vi.useFakeTimers({ now: T0, toFake: ["Date"] });
  box = await boot();
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  fs.rmSync(root, { recursive: true, force: true });
});

describe("a paired phone's session", () => {
  it("is still good after more than 24 hours, and each use renews it", async () => {
    let cookie = (await pairPhone()).value;
    at(T0 + 25 * HOUR);
    const second = await openApp(cookie);
    expect(second).not.toBe(cookie);
    expect(claimsOf(second)).toEqual({ ...claimsOf(cookie), exp: (T0 + 25 * HOUR + 30 * DAY) / 1000 });
    // Used every 20 days, it is signed in long after the first cookie ran out.
    cookie = second;
    for (let day = 20; day <= 160; day += 20) {
      at(T0 + day * DAY);
      cookie = await openApp(cookie);
    }
    expect(await accepted(cookie)).toBe(true);
  });

  it("ends 30 days after its last use", async () => {
    const first = (await pairPhone()).value;
    at(T0 + 10 * DAY);
    const cookie = await openApp(first);
    at(T0 + 40 * DAY - 1_000);
    expect(await accepted(cookie)).toBe(true);
    at(T0 + 40 * DAY);
    expect(await accepted(cookie)).toBe(false);
    expect((await box.me.GET(request("/setup-api/users/me", cookie))).status).toBe(401);
  });

  it("ends 180 days after the pairing, however much it is used", async () => {
    let cookie = (await pairPhone()).value;
    for (let day = 10; day < 180; day += 10) {
      at(T0 + day * DAY);
      cookie = await openApp(cookie);
    }
    at(T0 + 180 * DAY - 1_000);
    cookie = await openApp(cookie);
    expect(claimsOf(cookie).exp).toBe((T0 + 180 * DAY) / 1000);
    at(T0 + 180 * DAY);
    expect(await accepted(cookie)).toBe(false);
    expect(setCookie(await box.me.GET(request("/setup-api/users/me", cookie)))).toBeNull();
  });

  it("is held to its stored times, not the cookie's alone: moved past either limit, it is refused", async () => {
    const cookie = (await pairPhone()).value;
    const move = (pairedDays: number, usedDays: number) => {
      const saved = config();
      Object.assign(saved.paired_devices[0], {
        pairedAt: new Date(T0 - pairedDays * DAY).toISOString(),
        lastSeen: new Date(T0 - usedDays * DAY).toISOString(),
      });
      fs.writeFileSync(configPath(), JSON.stringify(saved));
    };
    move(3, 2);
    expect(await accepted(cookie)).toBe(true);
    move(31, 30);
    expect(await accepted(cookie)).toBe(false);
    move(180, 0);
    expect(await accepted(cookie)).toBe(false);
  });

  it("a renewed cookie has the flags of the first one, and its Max-Age ends where its signature does", async () => {
    const first = await pairPhone();
    expect(first.flags).toBe(FLAGS);
    expect(first.maxAge).toBe(30 * 86_400);
    at(T0 + 25 * HOUR);
    const renewed = setCookie(await box.me.GET(request("/setup-api/users/me", first.value)))!;
    expect(renewed.flags).toBe(FLAGS);
    expect(Date.now() / 1000 + renewed.maxAge).toBe(claimsOf(renewed.value).exp);
  });

  it("an old cookie keeps its own end: renewing the phone's does not lengthen a stolen one", async () => {
    const stolen = (await pairPhone()).value;
    at(T0 + 20 * DAY);
    const current = await openApp(stolen);
    at(T0 + 30 * DAY);
    expect(await accepted(stolen)).toBe(false);
    expect(await accepted(current)).toBe(true);
  });

  it("two requests at the same moment get the same new cookie, and neither cookie signs the phone out", async () => {
    const old = (await pairPhone()).value;
    at(T0 + 2 * DAY);
    const answers = await Promise.all([1, 2, 3].map(() => box.me.GET(request("/setup-api/users/me", old))));
    expect(answers.map((r) => r.status)).toEqual([200, 200, 200]);
    const [a, b, c] = answers.map((r) => setCookie(r)!.value);
    expect([b, c]).toEqual([a, a]);
    // A request that left with the old cookie before the new one arrived.
    expect(await accepted(old)).toBe(true);
    expect(await accepted(a)).toBe(true);
    // The new cookie reaches as far as it can: nothing to set.
    expect(setCookie(await box.me.GET(request("/setup-api/users/me", a)))).toBeNull();
  });

  it("a member's phone is renewed as theirs, and ends with their own password change", async () => {
    let cookie = (await pairPhone(box.auth.createSessionCookie(3600, SECRET, 0, { u: "alice", sv: ALICE_SV }))).value;
    at(T0 + 2 * DAY);
    cookie = await openApp(cookie);
    expect(claimsOf(cookie)).toMatchObject({ u: "alice", sv: ALICE_SV });
    await box.users.rotateUserSessionVersion("alice");
    expect(await accepted(cookie)).toBe(false);
  });
});

describe("Revoke and a password change", () => {
  /** A phone in use for days: the cookie it was paired with and the renewed one, both good. */
  async function usedPhone() {
    const first = (await pairPhone()).value;
    at(T0 + 3 * DAY);
    const renewed = await openApp(first);
    expect([await accepted(first), await accepted(renewed)]).toEqual([true, true]);
    return { first, renewed };
  }

  async function endedNowAndAfterRestart({ first, renewed }: { first: string; renewed: string }) {
    expect([await accepted(first), await accepted(renewed)]).toEqual([false, false]);
    box = await boot();
    expect([await accepted(first), await accepted(renewed)]).toEqual([false, false]);
    expect((await box.me.GET(request("/setup-api/users/me", renewed))).status).toBe(401);
  }

  it("Revoke ends it on the next request, the old cookie too, and after a restart", async () => {
    const phone = await usedPhone();
    const revoked = await box.devices.DELETE(request(`/login-api/pair/devices?id=${config().paired_devices[0].id}`, browser(), "DELETE"));
    expect(revoked.status).toBe(200);
    await endedNowAndAfterRestart(phone);
  });

  it("the owner's password change ends it on the next request, the old cookie too, and after a restart", async () => {
    const phone = await usedPhone();
    // What the credentials route does once the password is changed.
    await box.auth.bumpSessionGeneration();
    expect([await accepted(phone.first), await accepted(phone.renewed)]).toEqual([false, false]);
    await box.pairing.forgetPairedDevices(null);
    await endedNowAndAfterRestart(phone);
  });

  it("a renewal already under way when either happens hands out a cookie that is refused", async () => {
    const first = (await pairPhone()).value;
    at(T0 + 3 * DAY);
    const byRevoke = (await box.pairing.renewPairedSession(claimsOf(first)))!.value;
    await box.pairing.revokePairedDevice({ username: OWNER, isOwner: true }, config().paired_devices[0].id);
    expect(await accepted(byRevoke)).toBe(false);
    expect(await box.pairing.renewPairedSession(claimsOf(first))).toBeNull();

    const second = (await pairPhone()).value;
    at(T0 + 6 * DAY);
    await box.auth.bumpSessionGeneration();
    const byPassword = (await box.pairing.renewPairedSession(claimsOf(second)))!.value;
    expect(claimsOf(byPassword).gen).toBe(0);
    expect(await accepted(byPassword)).toBe(false);
  });

  it("a restart alone signs nobody out, and the renewals go on", async () => {
    const { renewed } = await usedPhone();
    box = await boot();
    at(T0 + 20 * DAY);
    const next = await openApp(renewed);
    at(T0 + 45 * DAY);
    expect(await accepted(next)).toBe(true);
  });
});

describe("a renewal answered after the phone left the session", () => {
  /** The phone, 3 days in, with a renewal the box has answered and the browser has not received yet. */
  async function heldRenewal() {
    const cookie = (await pairPhone()).value;
    at(T0 + 3 * DAY);
    const late = setCookie(await box.me.GET(request("/setup-api/users/me", cookie)))!.value;
    expect(await accepted(late)).toBe(true);
    return { cookie, late };
  }

  async function refusedForGood(...cookies: string[]) {
    for (const cookie of cookies) {
      expect(await accepted(cookie)).toBe(false);
      const res = await box.me.GET(request("/setup-api/users/me", cookie));
      expect([res.status, setCookie(res)]).toEqual([401, null]);
    }
  }

  it("Lock wins: the late cookie does not sign the phone in again, after a restart either", async () => {
    const { cookie, late } = await heldRenewal();
    const locked = await box.logout.POST(request("/login-api/logout", cookie, "POST"));
    expect([locked.status, setCookie(locked)]).toMatchObject([200, { value: "", maxAge: 0 }]);
    await refusedForGood(cookie, late);
    // One that passed the session check before Lock and renews after it.
    expect(await box.pairing.renewPairedSession(claimsOf(cookie))).toBeNull();
    box = await boot();
    await refusedForGood(cookie, late);
    // Lock is not Revoke: the phone keeps its place in the list.
    expect(await box.pairing.listPairedDevices({ username: OWNER, isOwner: true })).toHaveLength(1);
  });

  it("Lock ends the phone's notifications, and a switch-on sent before it does not bring them back", async () => {
    const push = { endpoint: "https://fcm.googleapis.com/fcm/send/placeholder", p256dh: "p", auth: "a", gen: 0 };
    const notified = async () => (await box.pairing.ownerPushDevices()).map((d) => d.id);
    const { cookie } = await heldRenewal();
    const { id } = config().paired_devices[0];
    await box.pairing.setPairedDevicePush(id, push);
    expect(await notified()).toEqual([id]);
    await box.logout.POST(request("/login-api/logout", cookie, "POST"));
    expect(await notified()).toEqual([]);
    expect(await box.pairing.setPairedDevicePush(id, push)).toBe(false);
    expect(await notified()).toEqual([]);
  });

  it("Lock on one phone leaves another phone and the owner's browser signed in", async () => {
    const other = (await pairPhone()).value;
    const { cookie } = await heldRenewal();
    await box.logout.POST(request("/login-api/logout", cookie, "POST"));
    await box.logout.POST(request("/login-api/logout", browser(), "POST"));
    expect([await accepted(cookie), await accepted(other), await accepted(browser())]).toEqual([false, true, true]);
  });

  it("a sign-in as someone else wins: the late cookie never brings the earlier account back", async () => {
    const { cookie, late } = await heldRenewal();
    const signIn = await box.login.POST(new Request("http://localhost/login-api", {
      method: "POST",
      headers: { "content-type": "application/json", cookie: `clawbox_session=${cookie}` },
      body: JSON.stringify({ username: "alice", password: "placeholder-password", duration: 86_400 }),
    }));
    expect(signIn.status).toBe(200);
    expect(await accepted(setCookie(signIn)!.value)).toBe(true);
    await refusedForGood(cookie, late);
  });

  it("pairing the same phone again wins over its earlier pairing", async () => {
    const { cookie, late } = await heldRenewal();
    const made = await box.pair.POST(request("/login-api/pair", browser(), "POST"));
    const { pathname, search } = new URL(((await made.json()) as { url: string }).url);
    // A code that does not work ends nothing.
    expect((await box.pair.GET(request(`${pathname}?t=${"0".repeat(64)}`, cookie))).status).toBe(410);
    expect(await accepted(late)).toBe(true);
    const again = setCookie(await box.pair.GET(request(pathname + search, cookie)))!.value;
    expect(await accepted(again)).toBe(true);
    await refusedForGood(cookie, late);
  });
});

describe("the update to renewed sessions, and back", () => {
  const PUSH = { endpoint: "https://fcm.googleapis.com/fcm/send/placeholder", p256dh: "p", auth: "a", gen: 0 };
  /** Rows as the build before this one wrote them: no word on renewal. */
  function legacyRow(id: string, hoursAgo: number) {
    const time = new Date(T0 - hoursAgo * HOUR).toISOString();
    return { id: id.repeat(32), username: OWNER, name: "Android · Chrome", pairedAt: time, lastSeen: time, push: PUSH };
  }
  const store = (devices: unknown[]) => fs.writeFileSync(configPath(), JSON.stringify({ ...config(), paired_devices: devices }));
  const notified = async () => (await box.pairing.ownerPushDevices()).map((d) => d.id[0]);

  it("a phone whose one-day login had already expired is sent no notifications, and is not listed", async () => {
    store([legacyRow("a", 25), legacyRow("b", 23)]);
    expect(await notified()).toEqual(["b"]);
    expect((await box.pairing.listPairedDevices({ username: OWNER, isOwner: true })).map((d) => d.id[0])).toEqual(["b"]);
  });

  it("a phone still within its day is carried over by its first renewal, however recently it was seen", async () => {
    store([{ ...legacyRow("b", 23), lastSeen: new Date(T0 - 60_000).toISOString() }]);
    const old = box.auth.createSessionCookie(3600, SECRET, 0, { u: OWNER, pd: "b".repeat(32) });
    const renewed = await openApp(old);
    // A request that left with the old cookie is still answered.
    expect(await accepted(old)).toBe(true);
    at(T0 + 20 * DAY);
    expect([await accepted(old), await accepted(renewed)]).toEqual([false, true]);
    expect(await notified()).toEqual(["b"]);
  });

  it("a phone paired since keeps its notifications while it can sign in", async () => {
    const { pd } = claimsOf((await pairPhone()).value);
    expect(await box.pairing.setPairedDevicePush(config().paired_devices[0].id, PUSH)).toBe(true);
    at(T0 + 29 * DAY);
    expect(await notified()).toEqual([pd.slice(1, 2)]);
  });

  it("the build before this one refuses a long-lived phone cookie, which its list would hide", async () => {
    const first = (await pairPhone()).value;
    at(T0 + 3 * DAY);
    const renewed = await openApp(first);
    // Its rule: `pd` is the id of a listed row.
    const listed = config().paired_devices.map((d: { id: string }) => d.id);
    expect(listed).toEqual([expect.stringMatching(/^[0-9a-f]{32}$/)]);
    for (const cookie of [first, renewed]) expect(listed).not.toContain(claimsOf(cookie).pd);
  });
});

describe("a normal browser login", () => {
  it.each([1_200, 21_600, 43_200, 86_400])("of %i s is never renewed and ends when it always did", async (seconds) => {
    const cookie = browser(seconds);
    expect(claimsOf(cookie)).toEqual({ exp: T0 / 1000 + seconds, gen: 0, u: OWNER });
    at(T0 + (seconds - 1) * 1000);
    expect(await accepted(cookie)).toBe(true);
    const res = await box.me.GET(request("/setup-api/users/me", cookie));
    expect(res.status).toBe(200);
    expect(res.headers.getSetCookie()).toEqual([]);
    at(T0 + seconds * 1000);
    expect(await accepted(cookie)).toBe(false);
  });
});
