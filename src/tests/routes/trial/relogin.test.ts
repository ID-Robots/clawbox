/**
 * /setup-api/trial/relogin (TASK-3569, SPEC section 3a): the pool agent asks
 * whether the owner still has no password (GET) and hands a fresh one-time
 * login over (POST). Inert without trial.env, loopback only, the root-owned
 * file the only authority, nothing stored once a password is set.
 */
import fs from "node:fs";
import fsp from "fs/promises";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const trial = vi.hoisted(() => ({ readTrialReloginFile: vi.fn() }));
const catchAll = vi.hoisted(() => ({ GET: vi.fn(async () => new Response(JSON.stringify({ error: "Not found" }), { status: 404 })) }));
const store = vi.hoisted(() => new Map<string, unknown>());
vi.mock("@/lib/config-store", () => ({
  DATA_DIR: "/nonexistent/data",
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
vi.mock("@/lib/trial", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/trial")>()),
  readTrialReloginFile: trial.readTrialReloginFile,
}));
vi.mock("@/app/[...gateway]/route", () => catchAll);

import { TRIAL_LOGIN_USED_KEY, TRIAL_PASSWORD_PENDING_KEY, TRIAL_RECORD_KEY, sha256Hex } from "@/lib/trial";

const NOW = Date.now();
const SPENT = "s".repeat(43);
const FRESH = "f".repeat(43);
const RECORD = {
  claimId: "claim_1",
  journeyId: "journey_1",
  claimedAt: new Date(NOW - 60_000).toISOString(),
  loginTokenSha256: sha256Hex(SPENT),
  loginTokenExpiresAt: new Date(NOW + 60_000).toISOString(),
  portalUrl: "https://portal.example",
};
const RELOGIN = { claimId: "claim_1", loginToken: FRESH, loginTokenExpiresAt: new Date(NOW + 120_000).toISOString() };

let trialBox = true;

function request(method: "GET" | "POST", headers: Record<string, string> = { "x-clawbox-peer": "127.0.0.1" }, body: unknown = { claimId: "claim_1" }) {
  return new Request("http://127.0.0.1/setup-api/trial/relogin", {
    method,
    headers: { "Content-Type": "application/json", ...headers },
    body: method === "POST" ? JSON.stringify(body) : undefined,
  });
}

async function call(req: Request) {
  const mod = await import("@/app/setup-api/trial/relogin/route");
  const res = req.method === "GET" ? await mod.GET(req as unknown as Parameters<typeof mod.GET>[0]) : await mod.POST(req);
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
}

beforeEach(() => {
  store.clear();
  vi.clearAllMocks();
  trialBox = true;
  vi.spyOn(fsp, "stat").mockImplementation(async () => {
    if (!trialBox) throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
    return {} as fs.Stats;
  });
  store.set(TRIAL_RECORD_KEY, { ...RECORD });
  store.set(TRIAL_PASSWORD_PENDING_KEY, true);
  store.set(TRIAL_LOGIN_USED_KEY, new Date(NOW - 30_000).toISOString());
  trial.readTrialReloginFile.mockResolvedValue({ kind: "relogin", relogin: { ...RELOGIN } });
});
afterEach(() => vi.restoreAllMocks());

describe("/setup-api/trial/relogin", () => {
  it("answers as before it existed on a box without trial.env", async () => {
    trialBox = false;
    await expect(call(request("GET"))).resolves.toEqual({ status: 404, body: { error: "Not found" } });
    expect(catchAll.GET).toHaveBeenCalledTimes(1);
    await expect(call(request("POST"))).resolves.toEqual({ status: 405, body: null });
    expect(trial.readTrialReloginFile).not.toHaveBeenCalled();
    expect(store.get(TRIAL_RECORD_KEY)).toEqual(RECORD);
  });

  it("takes this box's own loopback only, never the tunnel or a LAN peer", async () => {
    const refused: Record<string, string>[] = [{}, { "x-clawbox-peer": "192.0.2.7" }, { "x-clawbox-peer": "127.0.0.1", "cf-connecting-ip": "203.0.113.9" }];
    for (const headers of refused) {
      for (const method of ["GET", "POST"] as const) {
        await expect(call(request(method, headers))).resolves.toEqual({ status: 403, body: { ok: false, code: "loopback_only" } });
      }
    }
    expect(trial.readTrialReloginFile).not.toHaveBeenCalled();
    expect(store.get(TRIAL_RECORD_KEY)).toEqual(RECORD);
  });

  it("tells the agent whether the owner still has no password", async () => {
    await expect(call(request("GET"))).resolves.toEqual({ status: 200, body: { ok: true, passwordPending: true } });
    store.set("password_configured_at", new Date(NOW).toISOString());
    await expect(call(request("GET", { "x-clawbox-peer": "::1" }))).resolves.toEqual({ status: 200, body: { ok: true, passwordPending: false } });
  });

  it("stores the fresh login's digest in place of the spent one and clears the used mark, never logging the token", async () => {
    const logs = [vi.spyOn(console, "log").mockImplementation(() => {}), vi.spyOn(console, "error").mockImplementation(() => {})];
    await expect(call(request("POST"))).resolves.toEqual({ status: 200, body: { ok: true } });
    expect(store.get(TRIAL_RECORD_KEY)).toEqual({ ...RECORD, loginTokenSha256: sha256Hex(FRESH), loginTokenExpiresAt: RELOGIN.loginTokenExpiresAt });
    expect(store.has(TRIAL_LOGIN_USED_KEY)).toBe(false);
    expect(JSON.stringify([...store.entries()])).not.toContain(FRESH);
    expect(JSON.stringify(logs.flatMap((l) => l.mock.calls))).not.toContain(FRESH);
  });

  it("stores nothing once the owner has a password, for another claim, or from a file it does not trust", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
    const before = JSON.stringify([...store.entries()]);
    store.set("password_configured_at", new Date(NOW).toISOString());
    await expect(call(request("POST"))).resolves.toEqual({ status: 409, body: { ok: false, code: "password_set" } });
    store.delete("password_configured_at");
    await expect(call(request("POST", undefined, { claimId: "claim_2" }))).resolves.toEqual({ status: 409, body: { ok: false, code: "claim_mismatch" } });
    trial.readTrialReloginFile.mockResolvedValue({ kind: "relogin", relogin: { ...RELOGIN, claimId: "claim_2" } });
    await expect(call(request("POST", undefined, { claimId: "claim_2" }))).resolves.toEqual({ status: 409, body: { ok: false, code: "claim_mismatch" } });
    trial.readTrialReloginFile.mockResolvedValue({ kind: "untrusted" });
    await expect(call(request("POST"))).resolves.toEqual({ status: 403, body: { ok: false, code: "untrusted_relogin" } });
    trial.readTrialReloginFile.mockResolvedValue({ kind: "invalid" });
    await expect(call(request("POST"))).resolves.toEqual({ status: 400, body: { ok: false, code: "invalid_relogin" } });
    trial.readTrialReloginFile.mockResolvedValue({ kind: "none" });
    await expect(call(request("POST"))).resolves.toEqual({ status: 404, body: { ok: false, code: "no_relogin" } });
    expect(JSON.stringify([...store.entries()])).toBe(before);
  });
});
