import fs from "fs/promises";
import os from "os";
import path from "path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createSessionCookie, readSessionClaims } from "@/lib/auth";
import { signSessionCookie } from "../../helpers/session";

// The ritual's retirement works on the OpenClaw workspace under $HOME — on a
// developer's machine, a real one. What it does is language-persona.test.ts's
// business; here it is only whether, and when, the route asks for it.
const persona = vi.hoisted(() => ({
  retireOnboardingRitual: vi.fn(async () => false),
  applyDeferredLanguagePersona: vi.fn(async () => false),
}));
vi.mock("@/lib/language-persona", () => persona);
// `timedatectl` on whatever machine runs this suite is not the box's.
const clock = vi.hoisted(() => ({ clockIsSet: vi.fn(async (): Promise<boolean | null> => true) }));
vi.mock("@/lib/system-birthday", () => ({ BIRTHDAY_NOTICE_KEY: "birthday_notice_years", ...clock }));

const TEST_ROOT = path.join(os.tmpdir(), `clawbox-setup-complete-tests-${process.pid}-${Date.now()}`);
const DATA_DIR = path.join(TEST_ROOT, "data");
const CONFIG_PATH = path.join(DATA_DIR, "config.json");
const ROUTE_URL = "http://localhost/setup-api/setup/complete";

// The secret both halves read: `@/lib/route-auth` verifies the cookie against
// data/.session-secret under CLAWBOX_ROOT, and `@/lib/auth` mints the
// auto-login cookie from the same file. One string, written once, so the two
// cannot disagree inside this suite.
const SECRET = "setup-complete-test-secret-0123456789abcdef";

type RoutePost = (request: Request) => Promise<Response>;

let completePost: RoutePost;
let previousTestMode: string | undefined;
let previousSessionSecret: string | undefined;

/** A POST from the wizard: the session CredentialsStep was handed. */
function ownerPost(): Request {
  return new Request(ROUTE_URL, {
    method: "POST",
    headers: { cookie: `clawbox_session=${signSessionCookie({ secret: SECRET })}` },
  });
}

/** A POST from nobody in particular — no cookie, no bearer. */
function anonymousPost(): Request {
  return new Request(ROUTE_URL, { method: "POST" });
}

beforeAll(async () => {
  process.env.CLAWBOX_ROOT = TEST_ROOT;
  // route-auth prefers SESSION_SECRET over the file and honours test mode;
  // neither may leak in from the environment, or the anonymous case below
  // would pass for the wrong reason.
  previousTestMode = process.env.CLAWBOX_TEST_MODE;
  previousSessionSecret = process.env.SESSION_SECRET;
  delete process.env.CLAWBOX_TEST_MODE;
  delete process.env.SESSION_SECRET;
  await fs.mkdir(DATA_DIR, { recursive: true });
  await fs.writeFile(path.join(DATA_DIR, ".session-secret"), SECRET, { mode: 0o600 });
  vi.resetModules();
  ({ POST: completePost } = await import("@/app/setup-api/setup/complete/route"));
});

beforeEach(async () => {
  await fs.rm(CONFIG_PATH, { force: true });
  persona.retireOnboardingRitual.mockClear();
  persona.applyDeferredLanguagePersona.mockClear();
});

afterAll(async () => {
  delete process.env.CLAWBOX_ROOT;
  if (previousTestMode === undefined) delete process.env.CLAWBOX_TEST_MODE;
  else process.env.CLAWBOX_TEST_MODE = previousTestMode;
  if (previousSessionSecret === undefined) delete process.env.SESSION_SECRET;
  else process.env.SESSION_SECRET = previousSessionSecret;
  await fs.rm(TEST_ROOT, { recursive: true, force: true });
});

describe("POST /setup-api/setup/complete", () => {
  it("marks setup as complete", async () => {
    const res = await completePost(ownerPost());
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body.success).toBe(true);

    const config = JSON.parse(await fs.readFile(CONFIG_PATH, "utf-8"));
    expect(config.setup_complete).toBe(true);
  });

  // TASK-1528: a set-up box answers its first chat message normally. The
  // ritual the gateway armed at first boot is retired the moment the flag is
  // on disk — retirement reads that flag — and the language the wizard's picker
  // deferred for the ritual is paid back right after it.
  it("retires the first-conversation ritual once the flag is written, then pays back the language", async () => {
    let flagAtRetirement: unknown;
    persona.retireOnboardingRitual.mockImplementationOnce(async () => {
      flagAtRetirement = JSON.parse(await fs.readFile(CONFIG_PATH, "utf-8")).setup_complete;
      return true;
    });

    const res = await completePost(ownerPost());

    expect(res.status).toBe(200);
    expect(flagAtRetirement).toBe(true);
    expect(persona.retireOnboardingRitual).toHaveBeenCalledTimes(1);
    expect(persona.applyDeferredLanguagePersona).toHaveBeenCalledTimes(1);
    expect(persona.retireOnboardingRitual.mock.invocationCallOrder[0]).toBeLessThan(
      persona.applyDeferredLanguagePersona.mock.invocationCallOrder[0],
    );
  });

  it("does not retire anything for a caller it refuses", async () => {
    const res = await completePost(anonymousPost());

    expect(res.status).toBe(401);
    expect(persona.retireOnboardingRitual).not.toHaveBeenCalled();
    expect(persona.applyDeferredLanguagePersona).not.toHaveBeenCalled();
  });

  it("clears stored setup progress once setup is complete", async () => {
    await fs.writeFile(CONFIG_PATH, JSON.stringify({ setup_progress_step: 6 }), "utf-8");

    await completePost(ownerPost());

    const config = JSON.parse(await fs.readFile(CONFIG_PATH, "utf-8"));
    expect(config.setup_progress_step).toBeUndefined();
  });

  it("sets setup_completed_at timestamp", async () => {
    const before = new Date().toISOString();
    await completePost(ownerPost());
    const after = new Date().toISOString();

    const config = JSON.parse(await fs.readFile(CONFIG_PATH, "utf-8"));
    expect(config.setup_completed_at).toBeDefined();

    const timestamp = new Date(config.setup_completed_at);
    expect(timestamp.getTime()).toBeGreaterThanOrEqual(new Date(before).getTime());
    expect(timestamp.getTime()).toBeLessThanOrEqual(new Date(after).getTime());
  });

  it.each([[true], [undefined]])("keeps the first setup's date when setup runs again (setup_complete %s)", async (setup_complete) => {
    const first = "2026-02-01T09:00:00.000Z";
    await fs.writeFile(CONFIG_PATH, JSON.stringify({ setup_complete, setup_completed_at: first }), "utf-8");

    expect((await completePost(ownerPost())).status).toBe(200);

    const config = JSON.parse(await fs.readFile(CONFIG_PATH, "utf-8"));
    expect(config).toMatchObject({ setup_complete: true, setup_completed_at: first });
  });

  it("saves no date for a box set up before without one, nor while its clock is not set", async () => {
    await fs.writeFile(CONFIG_PATH, JSON.stringify({ setup_complete: true }), "utf-8");
    await completePost(ownerPost());
    expect(JSON.parse(await fs.readFile(CONFIG_PATH, "utf-8")).setup_completed_at).toBeUndefined();

    await fs.writeFile(CONFIG_PATH, "{}", "utf-8");
    clock.clockIsSet.mockResolvedValueOnce(false);
    expect((await completePost(ownerPost())).status).toBe(200);
    const config = JSON.parse(await fs.readFile(CONFIG_PATH, "utf-8"));
    expect(config.setup_complete).toBe(true);
    expect(config.setup_completed_at).toBeUndefined();
  });

  it("starts the birthday notices anew with a new date, and keeps them with the first one", async () => {
    await fs.writeFile(CONFIG_PATH, JSON.stringify({ birthday_notice_years: 3 }), "utf-8");
    await completePost(ownerPost());
    expect(JSON.parse(await fs.readFile(CONFIG_PATH, "utf-8")).birthday_notice_years).toBeUndefined();

    await fs.writeFile(CONFIG_PATH, JSON.stringify({ setup_complete: true, setup_completed_at: "2026-02-01T09:00:00.000Z", birthday_notice_years: 3 }), "utf-8");
    await completePost(ownerPost());
    expect(JSON.parse(await fs.readFile(CONFIG_PATH, "utf-8")).birthday_notice_years).toBe(3);
  });

  it("saves the date when the system cannot say whether its clock is set", async () => {
    await fs.writeFile(CONFIG_PATH, "{}", "utf-8");
    clock.clockIsSet.mockResolvedValueOnce(null);
    await completePost(ownerPost());
    expect(JSON.parse(await fs.readFile(CONFIG_PATH, "utf-8")).setup_completed_at).toEqual(expect.any(String));
  });

  it("preserves existing config values", async () => {
    await fs.writeFile(CONFIG_PATH, JSON.stringify({
      existing_key: "preserved",
      wifi_configured: true,
    }), "utf-8");

    await completePost(ownerPost());

    const config = JSON.parse(await fs.readFile(CONFIG_PATH, "utf-8"));
    expect(config.existing_key).toBe("preserved");
    expect(config.wifi_configured).toBe(true);
    expect(config.setup_complete).toBe(true);
  });

  it("can be called multiple times", async () => {
    const res1 = await completePost(ownerPost());
    expect(res1.status).toBe(200);

    const res2 = await completePost(ownerPost());
    expect(res2.status).toBe(200);

    const config = JSON.parse(await fs.readFile(CONFIG_PATH, "utf-8"));
    expect(config.setup_complete).toBe(true);
  });

  it("hands the owner the auto-login cookie so the desktop opens without a login screen", async () => {
    const res = await completePost(ownerPost());
    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toEqual({ success: true });

    const setCookie = res.headers.get("set-cookie") ?? "";
    expect(setCookie).toContain("clawbox_session=");
    expect(setCookie.toLowerCase()).toContain("httponly");
  });

  it("re-signs a paired phone with its device and the owner, no longer than its cookie had left, and Revoke still ends it (TASK-3703)", async () => {
    const previousUser = process.env.CLAWBOX_USER;
    process.env.CLAWBOX_USER = "clawbox";
    try {
      const PD = "c".repeat(32);
      const at = new Date().toISOString();
      await fs.writeFile(CONFIG_PATH, JSON.stringify({
        paired_devices: [{ id: PD, username: "clawbox", name: "iPhone · Safari", pairedAt: at, lastSeen: at }],
      }), "utf-8");
      const phoneCookie = createSessionCookie(900, SECRET, 0, { u: "clawbox", pd: PD });

      const res = await completePost(new Request(ROUTE_URL, { method: "POST", headers: { cookie: `clawbox_session=${phoneCookie}` } }));

      expect(res.status).toBe(200);
      const setCookie = res.headers.get("set-cookie") ?? "";
      const value = /clawbox_session=([^;]+)/.exec(setCookie)?.[1] ?? "";
      const claims = readSessionClaims(value, SECRET, 0);
      expect(claims).toEqual(expect.objectContaining({ u: "clawbox", pd: PD }));
      expect(claims!.exp as number).toBeLessThanOrEqual(readSessionClaims(phoneCookie, SECRET, 0)!.exp as number);
      expect(setCookie).toMatch(/Max-Age=(89\d|900)\b/);

      // The owner's while the phone is listed; nobody's once it is revoked.
      const { sessionIdentity } = await import("@/lib/route-auth");
      const { revokePairedDevice } = await import("@/lib/phone-pairing");
      const asPhone = () => new Request("http://localhost/any", { headers: { cookie: `clawbox_session=${value}` } });
      expect(await sessionIdentity(asPhone())).toEqual({ username: "clawbox", isOwner: true });
      expect(await revokePairedDevice({ username: "clawbox", isOwner: true }, PD)).toBe(true);
      expect(await sessionIdentity(asPhone())).toBeNull();
    } finally {
      if (previousUser === undefined) delete process.env.CLAWBOX_USER;
      else process.env.CLAWBOX_USER = previousUser;
    }
  });

  it("re-signs a paired phone to the very expiry it replaces, its Max-Age from the same instant, though a second passes between clock reads (TASK-3792)", async () => {
    const previousUser = process.env.CLAWBOX_USER;
    process.env.CLAWBOX_USER = "clawbox";
    const PD = "c".repeat(32);
    const at = new Date().toISOString();
    await fs.writeFile(CONFIG_PATH, JSON.stringify({
      paired_devices: [{ id: PD, username: "clawbox", name: "iPhone · Safari", pairedAt: at, lastSeen: at }],
    }), "utf-8");
    const phoneCookie = createSessionCookie(900, SECRET, 0, { u: "clawbox", pd: PD });
    const replaced = readSessionClaims(phoneCookie, SECRET, 0)!.exp as number;
    // Every clock read lands a second after the one before, at .999 of its second:
    // any two reads fall on either side of a second boundary.
    const reads: number[] = [];
    let t = Math.floor(Date.now() / 1000) * 1000 + 999;
    const clock = vi.spyOn(Date, "now").mockImplementation(() => {
      t += 1000;
      reads.push(t);
      return t;
    });
    let res: Response;
    try {
      res = await completePost(new Request(ROUTE_URL, { method: "POST", headers: { cookie: `clawbox_session=${phoneCookie}` } }));
    } finally {
      clock.mockRestore();
      if (previousUser === undefined) delete process.env.CLAWBOX_USER;
      else process.env.CLAWBOX_USER = previousUser;
    }

    expect(res.status).toBe(200);
    const setCookie = res.headers.get("set-cookie") ?? "";
    const claims = readSessionClaims(/clawbox_session=([^;]+)/.exec(setCookie)?.[1] ?? "", SECRET, 0);
    expect(claims).toEqual(expect.objectContaining({ u: "clawbox", pd: PD }));
    expect(claims!.exp).toBe(replaced);
    // Max-Age is what is left from one of the route's own reads to that same expiry.
    const maxAge = Number(/Max-Age=(\d+)/.exec(setCookie)?.[1]);
    expect(reads.map((r) => Math.floor(r / 1000))).toContain(replaced - maxAge);
  });

  // The route mints a 24 h owner session. Middleware's bootstrap allow-list
  // keeps it shut to an anonymous caller today; this is the handler refusing
  // for itself, so a loosened list or a path that dodges the matcher cannot
  // turn "mark setup complete" into "become the owner".
  it("answers 401 to an anonymous POST, writes no setup_complete and sets no cookie", async () => {
    const res = await completePost(anonymousPost());

    expect(res.status).toBe(401);
    await expect(res.json()).resolves.toEqual({ error: "Authentication required" });
    expect(res.headers.get("set-cookie")).toBeNull();
    await expect(fs.access(CONFIG_PATH)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("refuses a cookie signed with some other secret", async () => {
    const forged = new Request(ROUTE_URL, {
      method: "POST",
      headers: { cookie: `clawbox_session=${signSessionCookie({ secret: "not-the-secret-on-this-box-0123456789" })}` },
    });

    const res = await completePost(forged);

    expect(res.status).toBe(401);
    expect(res.headers.get("set-cookie")).toBeNull();
    await expect(fs.access(CONFIG_PATH)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("refuses a cookie from before the last password change", async () => {
    await fs.writeFile(CONFIG_PATH, JSON.stringify({ session_generation: 2 }), "utf-8");
    const stale = new Request(ROUTE_URL, {
      method: "POST",
      headers: { cookie: `clawbox_session=${signSessionCookie({ secret: SECRET, gen: 1 })}` },
    });

    const res = await completePost(stale);

    expect(res.status).toBe(401);
    const config = JSON.parse(await fs.readFile(CONFIG_PATH, "utf-8"));
    expect(config.setup_complete).toBeUndefined();
  });

  // TASK-3703: the cookie is read again after the work, for a paired phone's
  // device. One that no longer verifies by then (revoked, expired, a password
  // change in between) is not an unpaired owner's and must not come back as a
  // fresh 24 h owner cookie. Test mode admits the request without verifying it,
  // which stands in for "it verified when the route checked it".
  describe("the auto-login cookie after the cookie re-read", () => {
    beforeEach(() => { process.env.CLAWBOX_TEST_MODE = "1"; });
    afterEach(() => { delete process.env.CLAWBOX_TEST_MODE; });

    it("is not minted for a sent cookie that no longer verifies", async () => {
      await fs.writeFile(CONFIG_PATH, JSON.stringify({ session_generation: 2 }), "utf-8");
      const stale = new Request(ROUTE_URL, {
        method: "POST",
        headers: { cookie: `clawbox_session=${signSessionCookie({ secret: SECRET, gen: 1 })}` },
      });

      const res = await completePost(stale);

      expect(res.status).toBe(200);
      expect(res.headers.get("set-cookie")).toBeNull();
    });

    it("is not minted for a cookie that verifies but is not the owner's", async () => {
      // A user the registry no longer lists: signed with this box's secret at
      // the current generation, but nobody.
      const removed = new Request(ROUTE_URL, {
        method: "POST",
        headers: { cookie: `clawbox_session=${createSessionCookie(3600, SECRET, 0, { u: "alice", sv: "a1a1a1a1a1a1a1a1" })}` },
      });

      const res = await completePost(removed);

      expect(res.status).toBe(200);
      expect(res.headers.get("set-cookie")).toBeNull();
    });

    it("is still minted for the e2e-install harness, which sends no cookie at all", async () => {
      const res = await completePost(anonymousPost());

      expect(res.status).toBe(200);
      expect(res.headers.get("set-cookie") ?? "").toContain("clawbox_session=");
    });
  });
});
