/**
 * GET /trial-login?t= (TASK-3117): a trial VM's one-time sign-in link. Single
 * use, before its expiry, the digest compared in constant time; the owner's
 * normal session cookie and a 302 to the desktop, else a 302 to /login — and,
 * on a box without trial.env, whatever the catch-all answered before the page
 * existed.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fsp from "fs/promises";
import type { Stats } from "fs";
import { createHash } from "node:crypto";

const store = vi.hoisted(() => new Map<string, unknown>());
const audit = vi.hoisted(() => ({ recordAudit: vi.fn(async () => undefined) }));

vi.mock("@/lib/config-store", () => ({
  DATA_DIR: "/nonexistent/clawbox-trial-test/data",
  get: vi.fn(async (key: string) => store.get(key)),
  getKnown: vi.fn(async (key: string) => ({ value: store.get(key), known: true })),
  set: vi.fn(async (key: string, value: unknown) => {
    store.set(key, value);
  }),
  setMany: vi.fn(async (entries: Record<string, unknown>) => {
    for (const [key, value] of Object.entries(entries)) {
      if (value === undefined) store.delete(key);
      else store.set(key, value);
    }
  }),
}));
vi.mock("@/lib/audit-log", () => audit);
const catchAll = vi.hoisted(() => ({ GET: vi.fn(async () => new Response(JSON.stringify({ error: "Not found" }), { status: 404 })) }));
vi.mock("@/app/[...gateway]/route", () => catchAll);

import { readSessionClaims } from "@/lib/auth";

const SECRET = "trial-test-secret-0123456789abcdef0123456789";
const TOKEN = "Tq".repeat(22);
let trialOn = true;

function record(extra: Record<string, unknown> = {}) {
  return {
    claimId: "claim_1",
    journeyId: "journey_1",
    claimedAt: new Date().toISOString(),
    loginTokenSha256: createHash("sha256").update(TOKEN).digest("hex"),
    loginTokenExpiresAt: new Date(Date.now() + 10 * 60_000).toISOString(),
    portalUrl: "https://portal.example",
    ...extra,
  };
}

async function visit(query: string, headers: Record<string, string> = {}) {
  const { GET } = await import("@/app/trial-login/route");
  return GET(new Request(`http://127.0.0.1/trial-login${query}`, { headers }) as unknown as Parameters<typeof GET>[0]);
}

function cookies(res: Response): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of res.headers.getSetCookie()) {
    const [pair] = line.split(";");
    const at = pair.indexOf("=");
    out[pair.slice(0, at)] = line;
  }
  return out;
}

beforeEach(() => {
  store.clear();
  store.set("trial", record());
  store.set("trial_password_pending", true);
  trialOn = true;
  process.env.SESSION_SECRET = SECRET;
  vi.spyOn(fsp, "stat").mockImplementation(async (p) => {
    if (p === "/etc/clawbox/trial.env" && trialOn) return {} as Stats;
    throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
  });
});

afterEach(() => {
  vi.restoreAllMocks();
  delete process.env.SESSION_SECRET;
});

describe("GET /trial-login", () => {
  it("signs the owner in once and sends them to the desktop", async () => {
    const res = await visit(`?t=${TOKEN}`, { "x-forwarded-proto": "https" });
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe("/");
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(res.headers.get("referrer-policy")).toBe("no-referrer");

    const set = cookies(res);
    const session = set.clawbox_session;
    expect(session).toMatch(/HttpOnly/i);
    expect(session).toMatch(/SameSite=lax/i);
    expect(session).toMatch(/Secure/i);
    expect(session).toMatch(/Max-Age=86400/);
    const value = session.split(";")[0].slice("clawbox_session=".length);
    const claims = readSessionClaims(value, SECRET, 0);
    expect(claims).not.toBeNull();
    expect(claims?.u).toBeTruthy();
    expect(set.clawbox_trial).toMatch(/^clawbox_trial=1;/);
    expect(set.clawbox_trial).not.toMatch(/HttpOnly/i);
    expect(set.clawbox_trial_journey).toMatch(/Max-Age=600/);
    expect(store.get("trial_login_used_at")).toBeTruthy();
    expect(audit.recordAudit).toHaveBeenCalledWith(
      expect.objectContaining({ event: "login", detail: expect.objectContaining({ via: "trial_link" }) }),
      expect.anything(),
    );

    // Single use.
    const again = await visit(`?t=${TOKEN}`);
    expect(again.headers.get("location")).toBe("/login");
    expect(again.headers.getSetCookie()).toEqual([]);
  });

  it("sends every other visitor to /login without a cookie", async () => {
    for (const query of ["", "?t=", "?t=short", `?t=${"x".repeat(44)}`, `?t=${TOKEN}%0A`, `?t=${TOKEN}&t=other`]) {
      const res = await visit(query);
      expect(res.status, query).toBe(302);
      expect(res.headers.get("location"), query).toBe("/login");
      expect(res.headers.getSetCookie(), query).toEqual([]);
    }
    // A wrong guess spends nothing: the real link still works.
    expect(store.get("trial_login_used_at")).toBeUndefined();
    expect((await visit(`?t=${TOKEN}`)).headers.get("location")).toBe("/");
  });

  it("is no sign-in once two-factor sign-in is on or unreadable (TASK-3114): /login, nothing spent", async () => {
    const readFile = fsp.readFile;
    for (const state of [JSON.stringify({ v: 1, secret: "MFRGGZDFMZTWQ2LKNNWG23TPOA", lastStep: 0, recovery: [] }), "{"]) {
      vi.spyOn(fsp, "readFile").mockImplementation((async (p: Parameters<typeof readFile>[0], ...rest: unknown[]) =>
        String(p).endsWith("/two-factor.json") ? state : (readFile as (...a: unknown[]) => Promise<unknown>)(p, ...rest)) as typeof readFile);
      const res = await visit(`?t=${TOKEN}`);
      expect(res.headers.get("location")).toBe("/login");
      expect(res.headers.getSetCookie()).toEqual([]);
      vi.mocked(fsp.readFile).mockRestore();
    }
    expect(store.get("trial_login_used_at")).toBeUndefined();
    expect((await visit(`?t=${TOKEN}`)).headers.get("location")).toBe("/");
  });

  it("is no sign-in when two-factor sign-in is turned on while the link is being answered", async () => {
    const readFile = fsp.readFile;
    const config = await import("@/lib/config-store");
    let on = false;
    vi.spyOn(fsp, "readFile").mockImplementation((async (p: Parameters<typeof readFile>[0], ...rest: unknown[]) =>
      on && String(p).endsWith("/two-factor.json") ? "{" : (readFile as (...a: unknown[]) => Promise<unknown>)(p, ...rest)) as typeof readFile);
    // The turn-on lands just before the session generation is read.
    vi.mocked(config.get).mockImplementation(async (key: string) => {
      if (key === "session_generation") on = true;
      return store.get(key);
    });
    const res = await visit(`?t=${TOKEN}`);
    vi.mocked(config.get).mockImplementation(async (key: string) => store.get(key));
    expect(on).toBe(true);
    expect(res.headers.get("location")).toBe("/login");
    expect(res.headers.getSetCookie()).toEqual([]);
    expect(store.get("trial_login_used_at")).toBeUndefined();
  });

  it("spends nothing when the session cannot be minted", async () => {
    // No SESSION_SECRET and a data directory that cannot be created: no secret.
    delete process.env.SESSION_SECRET;
    const res = await visit(`?t=${TOKEN}`);
    expect(res.headers.get("location")).toBe("/login");
    expect(res.headers.getSetCookie()).toEqual([]);
    expect(store.get("trial_login_used_at")).toBeUndefined();
  });

  it("honours the expiry", async () => {
    store.set("trial", record({ loginTokenExpiresAt: new Date(Date.now() - 1).toISOString() }));
    const res = await visit(`?t=${TOKEN}`);
    expect(res.headers.get("location")).toBe("/login");
    expect(res.headers.getSetCookie()).toEqual([]);
  });

  it("answers through the catch-all on a box without trial.env, even with a stored record", async () => {
    trialOn = false;
    const res = await visit(`?t=${TOKEN}`);
    expect(catchAll.GET).toHaveBeenCalledTimes(1);
    expect(res.status).toBe(404);
    expect(res.headers.get("location")).toBeNull();
    expect(res.headers.getSetCookie()).toEqual([]);
    expect(store.get("trial_login_used_at")).toBeUndefined();
  });

  it("is not Secure over plain HTTP, or the cookie would never come back", async () => {
    const res = await visit(`?t=${TOKEN}`);
    expect(cookies(res).clawbox_session).not.toMatch(/Secure/i);
  });

  it("lets one of two racing visits through", async () => {
    const [a, b] = await Promise.all([visit(`?t=${TOKEN}`), visit(`?t=${TOKEN}`)]);
    expect([a.headers.get("location"), b.headers.get("location")].sort()).toEqual(["/", "/login"]);
  });
});

describe("GET /trial-login after a login refresh (TASK-3657)", () => {
  const NEW_TOKEN = "Nw".repeat(22);

  async function refresh(token: string) {
    const { refreshTrialLogin } = await import("@/lib/trial");
    const result = await refreshTrialLogin({
      claimId: "claim_1",
      loginTokenSha256: createHash("sha256").update(token).digest("hex"),
      loginTokenExpiresAt: new Date(Date.now() + 15 * 60_000).toISOString(),
    });
    expect(result).toEqual({ ok: true, already: false });
  }

  it("signs the owner in again with the new link, once, and the journey stays the first sign-in's", async () => {
    const first = await visit(`?t=${TOKEN}`);
    expect(cookies(first).clawbox_trial_journey).toMatch(/Max-Age=600/);
    await refresh(NEW_TOKEN);

    // The spent link stays spent; the new one signs in.
    expect((await visit(`?t=${TOKEN}`)).headers.get("location")).toBe("/login");
    const again = await visit(`?t=${NEW_TOKEN}`, { "x-forwarded-proto": "https" });
    expect(again.headers.get("location")).toBe("/");
    const set = cookies(again);
    expect(readSessionClaims(set.clawbox_session.split(";")[0].slice("clawbox_session=".length), SECRET, 0)?.u).toBeTruthy();
    expect(set.clawbox_trial).toMatch(/^clawbox_trial=1;/);
    expect(set).not.toHaveProperty("clawbox_trial_journey");
    expect(audit.recordAudit).toHaveBeenLastCalledWith(
      expect.objectContaining({ event: "login", detail: expect.objectContaining({ via: "trial_link" }) }),
      expect.anything(),
    );
    // Single use, as the first link.
    const third = await visit(`?t=${NEW_TOKEN}`);
    expect(third.headers.get("location")).toBe("/login");
    expect(third.headers.getSetCookie()).toEqual([]);
  });

  it("refuses the old link once it is refreshed over, even unspent", async () => {
    await refresh(NEW_TOKEN);
    expect((await visit(`?t=${TOKEN}`)).headers.get("location")).toBe("/login");
  });

  it("counts a refreshed link as the first sign-in when the claim's own was never used", async () => {
    await refresh(NEW_TOKEN);
    const res = await visit(`?t=${NEW_TOKEN}`);
    expect(res.headers.get("location")).toBe("/");
    expect(cookies(res).clawbox_trial_journey).toMatch(/Max-Age=600/);
  });

  it("keeps the journey reported on a box whose first link was spent before the first-login marker", async () => {
    store.set("trial_login_used_at", new Date(Date.now() - 3_600_000).toISOString());
    await refresh(NEW_TOKEN);
    const res = await visit(`?t=${NEW_TOKEN}`);
    expect(res.headers.get("location")).toBe("/");
    expect(cookies(res)).not.toHaveProperty("clawbox_trial_journey");
  });
});
