/**
 * GET /setup-api/trial and POST /setup-api/trial/journey (TASK-3117): the
 * owner's pending password, and the portal's "desktop" journey event, sent
 * once and best effort.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fsp from "fs/promises";
import type { Stats } from "fs";

const store = vi.hoisted(() => new Map<string, unknown>());
const routeAuth = vi.hoisted(() => ({ requireSession: vi.fn() }));
const sameOrigin = vi.hoisted(() => ({ isSameOriginRequest: vi.fn() }));

vi.mock("@/lib/config-store", () => ({
  get: vi.fn(async (key: string) => store.get(key)),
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
vi.mock("@/lib/route-auth", () => routeAuth);
vi.mock("@/lib/same-origin", () => sameOrigin);
const catchAll = vi.hoisted(() => ({ GET: vi.fn(async () => new Response(JSON.stringify({ error: "Not found" }), { status: 404 })) }));
vi.mock("@/app/[...gateway]/route", () => catchAll);

let trialOn = true;
const portal = vi.fn<typeof fetch>();

beforeEach(() => {
  store.clear();
  store.set("trial", {
    claimId: "claim_1",
    journeyId: "journey_1",
    claimedAt: new Date().toISOString(),
    loginTokenSha256: "0".repeat(64),
    loginTokenExpiresAt: new Date(Date.now() + 60_000).toISOString(),
    portalUrl: "https://portal.example",
  });
  store.set("trial_password_pending", true);
  trialOn = true;
  routeAuth.requireSession.mockReset().mockResolvedValue(null);
  sameOrigin.isSameOriginRequest.mockReset().mockReturnValue(true);
  portal.mockReset().mockResolvedValue(new Response(null, { status: 204 }));
  vi.stubGlobal("fetch", portal);
  vi.spyOn(fsp, "stat").mockImplementation(async (p) => {
    if (p === "/etc/clawbox/trial.env" && trialOn) return {} as Stats;
    throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
  });
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

async function status() {
  const { GET } = await import("@/app/setup-api/trial/route");
  const res = await GET(new Request("http://127.0.0.1/setup-api/trial") as unknown as Parameters<typeof GET>[0]);
  return { status: res.status, body: await res.json() };
}

async function journey(body: unknown = { event: "desktop" }) {
  const { POST } = await import("@/app/setup-api/trial/journey/route");
  const res = await POST(new Request("http://127.0.0.1/setup-api/trial/journey", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  }));
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
}

describe("GET /setup-api/trial", () => {
  it("says whether the owner has a password of their own yet", async () => {
    await expect(status()).resolves.toEqual({ status: 200, body: { trial: true, passwordPending: true } });
    store.delete("trial_password_pending");
    await expect(status()).resolves.toEqual({ status: 200, body: { trial: true, passwordPending: false } });
    expect(routeAuth.requireSession).toHaveBeenCalledWith(expect.any(Request), { ownerOnly: true });
  });

  it("is the owner's, and answers through the catch-all without trial.env", async () => {
    routeAuth.requireSession.mockResolvedValueOnce(new Response("{}", { status: 403 }));
    expect((await status()).status).toBe(403);
    trialOn = false;
    await expect(status()).resolves.toEqual({ status: 404, body: { error: "Not found" } });
    expect(catchAll.GET).toHaveBeenCalledTimes(1);
  });
});

describe("POST /setup-api/trial/journey", () => {
  it("tells the portal once that the desktop is on screen", async () => {
    await expect(journey()).resolves.toEqual({ status: 200, body: { ok: true, result: "sent" } });
    expect(portal).toHaveBeenCalledTimes(1);
    const [url, init] = portal.mock.calls[0];
    expect(url).toBe("https://portal.example/api/trial/journey");
    expect(JSON.parse(String(init?.body))).toMatchObject({ journeyId: "journey_1", event: "desktop" });
    expect((init?.headers as Record<string, string>).Authorization).toBeUndefined();

    await expect(journey()).resolves.toEqual({ status: 200, body: { ok: true, result: "already" } });
    expect(portal).toHaveBeenCalledTimes(1);
  });

  it("sends it once when two tabs open at the same time", async () => {
    const results = await Promise.all([journey(), journey()]);
    expect(results.map((r) => r.body.result).sort()).toEqual(["already", "sent"]);
    expect(portal).toHaveBeenCalledTimes(1);
  });

  it("tries again on a later render when the portal did not take it", async () => {
    portal.mockResolvedValueOnce(new Response(null, { status: 503 }));
    await expect(journey()).resolves.toEqual({ status: 200, body: { ok: false, result: "failed" } });
    portal.mockRejectedValueOnce(new TypeError("fetch failed"));
    await expect(journey()).resolves.toEqual({ status: 200, body: { ok: false, result: "failed" } });
    await expect(journey()).resolves.toEqual({ status: 200, body: { ok: true, result: "sent" } });
  });

  it("refuses another site, another event, and a box without trial.env", async () => {
    sameOrigin.isSameOriginRequest.mockReturnValueOnce(false);
    expect((await journey()).status).toBe(403);
    expect((await journey({ event: "wizard" })).status).toBe(400);
    trialOn = false;
    // Next's bare 405, as before the route existed.
    await expect(journey()).resolves.toEqual({ status: 405, body: null });
    expect(portal).not.toHaveBeenCalled();
  });
});
