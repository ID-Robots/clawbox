import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import fs from "fs";
import path from "path";

// Settings → two-factor sign-in (TASK-3114): the owner's cookie and this
// box's page only; on after one right code, every other session ended and
// this one re-signed; the key never returned after setup; off needs the
// password AND a code, and the buckets clear only when both were right.

const dataDir = vi.hoisted(() => {
  /* eslint-disable @typescript-eslint/no-require-imports */
  const nodeFs = require("fs") as typeof import("fs");
  const nodeOs = require("os") as typeof import("os");
  const nodePath = require("path") as typeof import("path");
  /* eslint-enable @typescript-eslint/no-require-imports */
  return nodeFs.mkdtempSync(nodePath.join(nodeOs.tmpdir(), "clawbox-2fa-settings-"));
});

vi.mock("@/lib/config-store", () => ({ get: vi.fn(), set: vi.fn(), DATA_DIR: dataDir }));
vi.mock("@/lib/auth", () => ({
  verifyPassword: vi.fn(),
  bumpSessionGeneration: vi.fn(),
  createSessionCookie: vi.fn(),
  getSessionSigningSecret: vi.fn(),
  getSystemUsername: vi.fn(),
}));
vi.mock("@/lib/owner-session", () => ({ hasOwnerSession: vi.fn(), cookieClaims: vi.fn() }));
vi.mock("@/lib/login-rate-limit", () => ({
  checkLockout: vi.fn(),
  recordFailure: vi.fn(),
  recordSuccess: vi.fn(),
  padResponseTime: vi.fn().mockResolvedValue(undefined),
  SHARED_BUCKET_MAX_LOCK_MS: 300000,
}));
vi.mock("@/lib/phone-pairing", () => ({ clearPairingTokens: vi.fn(), forgetPairedDevices: vi.fn() }));
vi.mock("@/lib/host-allowlist", () => ({ isTunnelRequest: vi.fn(() => false) }));
const audit = vi.hoisted(() => ({ record: vi.fn(async () => {}) }));
vi.mock("@/lib/audit-log", () => ({ recordAudit: audit.record }));

import { bumpSessionGeneration, createSessionCookie, getSessionSigningSecret, getSystemUsername, verifyPassword } from "@/lib/auth";
import { checkLockout, recordFailure, recordSuccess } from "@/lib/login-rate-limit";
import { cookieClaims, hasOwnerSession } from "@/lib/owner-session";
import { clearPairingTokens, forgetPairedDevices } from "@/lib/phone-pairing";
import { base32Decode, totp } from "@/lib/two-factor";

const FILE = path.join(dataDir, "two-factor.json");
const ORIGIN = "http://clawbox.local";

function req(method: "GET" | "POST", body?: Record<string, unknown>, headers: Record<string, string> = {}): Request {
  return new Request(`${ORIGIN}/setup-api/system/two-factor`, {
    method,
    headers: { "Content-Type": "application/json", origin: ORIGIN, host: "clawbox.local", ...headers },
    body: body ? JSON.stringify(body) : undefined,
  });
}

describe("/setup-api/system/two-factor", () => {
  let route: typeof import("@/app/setup-api/system/two-factor/route");

  beforeEach(async () => {
    vi.resetModules();
    vi.clearAllMocks();
    fs.rmSync(FILE, { force: true });
    vi.mocked(hasOwnerSession).mockResolvedValue(true);
    vi.mocked(cookieClaims).mockResolvedValue({ exp: Math.floor(Date.now() / 1000) + 3600, gen: 0, u: "clawbox" });
    vi.mocked(verifyPassword).mockImplementation(async (p: string) => p === "right");
    vi.mocked(bumpSessionGeneration).mockResolvedValue(1);
    vi.mocked(createSessionCookie).mockReturnValue("reissued.cookie");
    vi.mocked(getSessionSigningSecret).mockResolvedValue("secret");
    vi.mocked(getSystemUsername).mockReturnValue("clawbox");
    vi.mocked(checkLockout).mockResolvedValue({ locked: false, retryAfterSeconds: 0 });
    vi.mocked(recordFailure).mockResolvedValue({ locked: false, retryAfterSeconds: 0 });
    vi.mocked(clearPairingTokens).mockResolvedValue(undefined);
    vi.mocked(forgetPairedDevices).mockResolvedValue(undefined);
    route = await import("@/app/setup-api/system/two-factor/route");
  });

  afterAll(() => {
    fs.rmSync(dataDir, { recursive: true, force: true });
  });

  it("answers only the owner's cookie from this box's own page", async () => {
    vi.mocked(hasOwnerSession).mockResolvedValue(false); // no cookie, another user's, or the agent's bearer
    expect((await route.GET(req("GET", undefined, { authorization: "Bearer mcp-token" }))).status).toBe(403);
    expect((await route.POST(req("POST", { action: "begin", password: "right" }))).status).toBe(403);
    vi.mocked(hasOwnerSession).mockResolvedValue(true);
    expect((await route.POST(req("POST", { action: "begin", password: "right" }, { origin: "https://evil.example" }))).status).toBe(403);
    expect(fs.existsSync(FILE)).toBe(false);
  });

  it("refuses an unknown action before any password check", async () => {
    for (const action of ["Begin", "toggle", undefined, ["disable"]]) {
      const res = await route.POST(req("POST", { action, password: "right", code: "123456" }));
      expect(res.status).toBe(400);
    }
    expect(verifyPassword).not.toHaveBeenCalled();
    expect(recordFailure).not.toHaveBeenCalled();
    expect(fs.existsSync(FILE)).toBe(false);
  });

  it("turns on after the password and one right code, ends the other sessions, keeps this one, and never shows the key again", async () => {
    expect(await (await route.GET(req("GET"))).json()).toEqual({ enabled: false, unreadable: false });

    const wrong = await route.POST(req("POST", { action: "begin", password: "wrong" }));
    expect(wrong.status).toBe(401);
    expect(recordFailure).toHaveBeenCalled();

    const begun = await route.POST(req("POST", { action: "begin", password: "right" }));
    const { secret, uri } = await begun.json();
    expect(uri).toContain(`secret=${secret}`);
    expect(fs.existsSync(FILE)).toBe(false);

    vi.mocked(recordFailure).mockClear();
    const bad = await route.POST(req("POST", { action: "enable", code: "12345" }));
    expect(bad.status).toBe(400);
    expect(recordFailure).toHaveBeenCalledWith("user:clawbox", { maxLockMs: 300000 });
    expect(fs.existsSync(FILE)).toBe(false);

    const on = await route.POST(req("POST", { action: "enable", code: totp(base32Decode(secret), Date.now()) }));
    expect(on.status).toBe(200);
    const { recoveryCodes } = await on.json();
    expect(recoveryCodes).toHaveLength(10);
    expect(clearPairingTokens).toHaveBeenCalled();
    expect(bumpSessionGeneration).toHaveBeenCalled();
    expect(forgetPairedDevices).toHaveBeenCalledWith(null, undefined);
    // Before anything else is written: a phone paired again since then stays.
    expect(vi.mocked(forgetPairedDevices).mock.invocationCallOrder[0]).toBeLessThan(audit.record.mock.invocationCallOrder.at(-1)!);
    expect(createSessionCookie).toHaveBeenCalledWith(expect.any(Number), "secret", 1, { u: "clawbox" }, expect.any(Number));
    expect(on.headers.get("set-cookie")).toContain("clawbox_session=reissued.cookie");
    expect(audit.record).toHaveBeenCalledWith(expect.objectContaining({ event: "two_factor", detail: expect.objectContaining({ on: true }) }), expect.anything());

    const status = await (await route.GET(req("GET"))).text();
    expect(JSON.parse(status)).toEqual({ enabled: true, unreadable: false, recoveryLeft: 10 });
    expect(status).not.toContain(secret);
    expect(JSON.stringify(audit.record.mock.calls)).not.toContain(secret);
    expect((await route.POST(req("POST", { action: "begin", password: "right" }))).status).toBe(409);
  });

  async function turnOn(): Promise<string> {
    const { secret } = await (await route.POST(req("POST", { action: "begin", password: "right" }))).json();
    await route.POST(req("POST", { action: "enable", code: totp(base32Decode(secret), Date.now()) }));
    vi.clearAllMocks();
    vi.mocked(recordFailure).mockResolvedValue({ locked: false, retryAfterSeconds: 0 });
    vi.mocked(verifyPassword).mockImplementation(async (p: string) => p === "right");
    return secret;
  }

  it("turns off only with the password and a code; a wrong code is charged and clears nothing", async () => {
    const secret = await turnOn();
    const noCode = await route.POST(req("POST", { action: "disable", password: "right" }));
    expect(noCode.status).toBe(400);

    const badPassword = await route.POST(req("POST", { action: "disable", password: "wrong", code: totp(base32Decode(secret), Date.now() + 30_000) }));
    expect(badPassword.status).toBe(401);

    const badCode = await route.POST(req("POST", { action: "disable", password: "right", code: "zzzzz-zzzzz" }));
    expect(badCode.status).toBe(400);
    expect((await badCode.json()).code).toBe("bad_code");
    // global and the owner's user: bucket (no CF header here), twice
    expect(recordFailure).toHaveBeenCalledTimes(4);
    expect(recordFailure).toHaveBeenCalledWith("user:clawbox", { maxLockMs: 300000 });
    expect(recordSuccess).not.toHaveBeenCalled();
    expect(fs.existsSync(FILE)).toBe(true);

    const off = await route.POST(req("POST", { action: "disable", password: "right", code: totp(base32Decode(secret), Date.now() + 30_000) }));
    expect(off.status).toBe(200);
    expect(recordSuccess).toHaveBeenCalledWith("global");
    expect(fs.existsSync(FILE)).toBe(false);
    expect(audit.record).toHaveBeenCalledWith(expect.objectContaining({ event: "two_factor", detail: expect.objectContaining({ on: false }) }), expect.anything());
  });

  it("does not check a turn-off's code once the lock is there, whenever the request began", async () => {
    const secret = await turnOn();
    // Not locked when the request came in, locked by the time its code is up.
    vi.mocked(checkLockout).mockResolvedValue({ locked: true, retryAfterSeconds: 300 });
    vi.mocked(checkLockout).mockResolvedValueOnce({ locked: false, retryAfterSeconds: 0 }).mockResolvedValueOnce({ locked: false, retryAfterSeconds: 0 });
    const res = await route.POST(req("POST", { action: "disable", password: "right", code: totp(base32Decode(secret), Date.now() + 30_000) }));
    expect(res.status).toBe(429);
    expect(fs.existsSync(FILE)).toBe(true);
  });

  it("stays off when the other sessions could not be ended", async () => {
    const { secret } = await (await route.POST(req("POST", { action: "begin", password: "right" }))).json();
    vi.mocked(bumpSessionGeneration).mockRejectedValue(new Error("config.json is read-only"));
    const res = await route.POST(req("POST", { action: "enable", code: totp(base32Decode(secret), Date.now()) }));
    expect(res.status).toBe(500);
    expect((await res.json()).code).toBe("sessions_not_ended");
    expect(fs.existsSync(FILE)).toBe(false);
    expect(res.headers.get("set-cookie")).toBeNull();
  });

  it.each([true, false])("a turn-off from another session waits for a turn-on under way (sessions ended: %s)", async (ended) => {
    const { secret } = await (await route.POST(req("POST", { action: "begin", password: "right" }))).json();
    let endSessions!: () => void;
    vi.mocked(bumpSessionGeneration).mockImplementationOnce(() => new Promise((resolve, reject) => {
      endSessions = () => {
        if (!ended) return reject(new Error("config.json is read-only"));
        vi.mocked(hasOwnerSession).mockResolvedValue(false); // the turn-off's session is one of those ended
        resolve(1);
      };
    }));
    const order: string[] = [];
    const on = route.POST(req("POST", { action: "enable", code: totp(base32Decode(secret), Date.now()) })).finally(() => order.push("on"));
    await vi.waitFor(() => expect(bumpSessionGeneration).toHaveBeenCalled());
    const off = route.POST(req("POST", { action: "disable", password: "right", code: totp(base32Decode(secret), Date.now() + 30_000) })).finally(() => order.push("off"));
    // Long enough for a turn-off that does not wait to have removed the file.
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(order).toEqual([]);
    expect(fs.existsSync(FILE)).toBe(true);

    endSessions();
    const answer = await on;
    expect(answer.status).toBe(ended ? 200 : 500);
    expect((await answer.json()).recoveryCodes?.length).toBe(ended ? 10 : undefined);
    // Ended with the others, that session turns nothing off, right code or not.
    expect((await off).status).toBe(ended ? 403 : 200);
    expect(order).toEqual(["on", "off"]);
    expect(fs.existsSync(FILE)).toBe(ended);
  });

  it("a right code sent together with a wrong one does not turn it on past the lock that one caused", async () => {
    const { secret } = await (await route.POST(req("POST", { action: "begin", password: "right" }))).json();
    vi.mocked(recordFailure).mockImplementation(async () => {
      vi.mocked(checkLockout).mockResolvedValue({ locked: true, retryAfterSeconds: 300 });
      return { locked: true, retryAfterSeconds: 300 };
    });
    const [wrong, right] = await Promise.all([
      route.POST(req("POST", { action: "enable", code: "12345" })),
      route.POST(req("POST", { action: "enable", code: totp(base32Decode(secret), Date.now()) })),
    ]);
    expect([wrong.status, right.status]).toEqual([429, 429]);
    expect(fs.existsSync(FILE)).toBe(false);
  });

  it("a phone revoked while its turn-on waits turns nothing on", async () => {
    const { secret } = await (await route.POST(req("POST", { action: "begin", password: "right" }))).json();
    // Listed when the request came in, gone by its turn; its cookie still verifies.
    vi.mocked(hasOwnerSession).mockResolvedValueOnce(true).mockResolvedValue(false);
    const res = await route.POST(req("POST", { action: "enable", code: totp(base32Decode(secret), Date.now()) }));
    expect(res.status).toBe(401);
    expect(res.headers.get("set-cookie")).toBeNull();
    expect(bumpSessionGeneration).not.toHaveBeenCalled();
    expect(fs.existsSync(FILE)).toBe(false);
  });

  it("a turn-on from a session that another turn-on ended meanwhile does not go on", async () => {
    const { secret } = await (await route.POST(req("POST", { action: "begin", password: "right" }))).json();
    vi.mocked(bumpSessionGeneration).mockImplementationOnce(async () => {
      vi.mocked(cookieClaims).mockResolvedValue(null);
      return 1;
    });
    const enable = () => route.POST(req("POST", { action: "enable", code: totp(base32Decode(secret), Date.now()) }));
    const [first, second] = await Promise.all([enable(), enable()]);
    expect([first.status, second.status]).toEqual([200, 401]);
    expect(second.headers.get("set-cookie")).toBeNull();
  });

  // Root removes through any mode: the read-only directory is the test's only lever.
  it.skipIf(process.getuid?.() === 0)("says it is on and hands out the codes when it could not be turned off again either", async () => {
    const { secret } = await (await route.POST(req("POST", { action: "begin", password: "right" }))).json();
    vi.mocked(bumpSessionGeneration).mockImplementation(async () => {
      fs.chmodSync(dataDir, 0o500);
      throw new Error("read-only");
    });
    try {
      const res = await route.POST(req("POST", { action: "enable", code: totp(base32Decode(secret), Date.now()) }));
      expect(res.status).toBe(500);
      const data = await res.json();
      expect(data.code).toBe("on_sessions_not_ended");
      expect(data.recoveryCodes).toHaveLength(10);
      expect(fs.existsSync(FILE)).toBe(true);
    } finally {
      fs.chmodSync(dataDir, 0o700);
    }
  });

  it("refuses a JSON body that is not an object", async () => {
    for (const body of ["null", "1", '"begin"', "[]"]) {
      const res = await route.POST(new Request(`${ORIGIN}/setup-api/system/two-factor`, {
        method: "POST",
        headers: { "Content-Type": "application/json", origin: ORIGIN, host: "clawbox.local" },
        body,
      }));
      expect(res.status, body).toBe(400);
    }
  });

  it("names the on-box command when the state cannot be read", async () => {
    fs.writeFileSync(FILE, "garbage");
    const status = await (await route.GET(req("GET"))).json();
    expect(status).toEqual({ enabled: true, unreadable: true, command: `sudo rm -f ${FILE}` });
    const off = await route.POST(req("POST", { action: "disable", password: "right", code: "123456" }));
    expect(off.status).toBe(503);
    expect(fs.existsSync(FILE)).toBe(true);
  });
});
