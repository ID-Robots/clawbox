/**
 * GET /setup-api/trial and POST /setup-api/trial/journey (TASK-3117): the
 * owner's pending password, and the owner's first desktop, left once as a
 * request file for the pool agent (which holds the bearer the portal's
 * journey route takes); the web server itself calls no portal.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fsp from "fs/promises";
import fs, { type Stats } from "fs";
import path from "path";

const store = vi.hoisted(() => new Map<string, unknown>());
const dataDir = vi.hoisted(() => {
  /* eslint-disable @typescript-eslint/no-require-imports */
  const { mkdtempSync } = require("node:fs") as typeof import("node:fs");
  const { tmpdir } = require("node:os") as typeof import("node:os");
  const { join } = require("node:path") as typeof import("node:path");
  /* eslint-enable @typescript-eslint/no-require-imports */
  return mkdtempSync(join(tmpdir(), "trial-journey-"));
});
const routeAuth = vi.hoisted(() => ({ requireSession: vi.fn() }));
const sameOrigin = vi.hoisted(() => ({ isSameOriginRequest: vi.fn() }));

vi.mock("@/lib/config-store", () => ({
  DATA_DIR: dataDir,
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
// The box's background tasks, as the claim's ClawBox AI sign-in leaves them.
const tasks = vi.hoisted(() => ({ list: vi.fn() }));
vi.mock("@/lib/background-tasks", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/background-tasks")>()),
  listBackgroundTasks: tasks.list,
}));

function signInTask(state: string, subject = "clawai") {
  return { kind: "provider-sign-in", state, startedAt: 1, meta: { subject, action: "sign-in", label: subject } };
}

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
  tasks.list.mockReset().mockReturnValue([]);
  routeAuth.requireSession.mockReset().mockResolvedValue(null);
  sameOrigin.isSameOriginRequest.mockReset().mockReturnValue(true);
  portal.mockReset().mockResolvedValue(new Response(null, { status: 204 }));
  vi.stubGlobal("fetch", portal);
  fs.rmSync(path.join(dataDir, "trial-desktop-reached"), { force: true });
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
    await expect(status()).resolves.toEqual({ status: 200, body: { trial: true, passwordPending: true, clawai: "none" } });
    store.delete("trial_password_pending");
    await expect(status()).resolves.toEqual({ status: 200, body: { trial: true, passwordPending: false, clawai: "none" } });
    expect(routeAuth.requireSession).toHaveBeenCalledWith(expect.any(Request), { ownerOnly: true });
  });

  it("is the owner's, and answers through the catch-all without trial.env", async () => {
    routeAuth.requireSession.mockResolvedValueOnce(new Response("{}", { status: 403 }));
    expect((await status()).status).toBe(403);
    trialOn = false;
    await expect(status()).resolves.toEqual({ status: 404, body: { error: "Not found" } });
    expect(catchAll.GET).toHaveBeenCalledTimes(1);
    // A physical box reads neither the tasks nor the token for it.
    expect(tasks.list).not.toHaveBeenCalled();
  });

  it("says how far the claim's ClawBox AI setup is (TASK-3377)", async () => {
    const clawai = async () => (await status()).body.clawai;
    // The claim's sign-in task runs: starting, even once the token is saved.
    tasks.list.mockReturnValue([signInTask("running")]);
    await expect(clawai()).resolves.toBe("starting");
    store.set("clawai_token", "claw_trial_token");
    tasks.list.mockReturnValue([signInTask("queued")]);
    await expect(clawai()).resolves.toBe("starting");
    // Done, with the token stored: ready.
    tasks.list.mockReturnValue([signInTask("succeeded")]);
    await expect(clawai()).resolves.toBe("ready");
    tasks.list.mockReturnValue([]);
    await expect(clawai()).resolves.toBe("ready");
    // Failed and no token: failed; nothing started and no token: none.
    store.delete("clawai_token");
    tasks.list.mockReturnValue([signInTask("failed")]);
    await expect(clawai()).resolves.toBe("failed");
    tasks.list.mockReturnValue([signInTask("interrupted")]);
    await expect(clawai()).resolves.toBe("failed");
    tasks.list.mockReturnValue([]);
    await expect(clawai()).resolves.toBe("none");
    // Another provider's sign-in is not the claim's.
    tasks.list.mockReturnValue([signInTask("running", "anthropic")]);
    await expect(clawai()).resolves.toBe("none");
    expect(tasks.list).toHaveBeenCalledWith({ kind: "provider-sign-in" });
  });
});

describe("POST /setup-api/trial/journey", () => {
  const marker = path.join(dataDir, "trial-desktop-reached");

  it("leaves the desktop request for the pool agent once, and calls no portal", async () => {
    await expect(journey()).resolves.toEqual({ status: 200, body: { ok: true, result: "recorded" } });
    expect(fs.existsSync(marker)).toBe(true);
    await expect(journey()).resolves.toEqual({ status: 200, body: { ok: true, result: "already" } });
    expect(portal).not.toHaveBeenCalled();
  });

  it("leaves it once when two tabs open at the same time", async () => {
    const results = await Promise.all([journey(), journey()]);
    expect(results.map((r) => r.body.result).sort()).toEqual(["already", "recorded"]);
  });

  it("tries again on a later render when the request could not be left", async () => {
    vi.spyOn(fsp, "writeFile").mockRejectedValueOnce(Object.assign(new Error("EACCES"), { code: "EACCES" }));
    await expect(journey()).resolves.toEqual({ status: 200, body: { ok: false, result: "failed" } });
    expect(fs.existsSync(marker)).toBe(false);
    await expect(journey()).resolves.toEqual({ status: 200, body: { ok: true, result: "recorded" } });
    expect(fs.existsSync(marker)).toBe(true);
  });

  it("refuses another site, another event, and a box without trial.env", async () => {
    sameOrigin.isSameOriginRequest.mockReturnValueOnce(false);
    expect((await journey()).status).toBe(403);
    expect((await journey({ event: "wizard" })).status).toBe(400);
    trialOn = false;
    // Next's bare 405, as before the route existed.
    await expect(journey()).resolves.toEqual({ status: 405, body: null });
    expect(fs.existsSync(marker)).toBe(false);
  });
});
