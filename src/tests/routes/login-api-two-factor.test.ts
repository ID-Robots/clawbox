import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import crypto from "crypto";
import fs from "fs";
import path from "path";

// /login-api with two-factor sign-in on (TASK-3114): the right password alone
// is not a sign-in, no cookie is minted and no rate-limit bucket is cleared
// until the code is right too; a wrong code is charged like a wrong password;
// a state the box cannot read refuses, never the password alone.

const dataDir = vi.hoisted(() => {
  /* eslint-disable @typescript-eslint/no-require-imports */
  const nodeFs = require("fs") as typeof import("fs");
  const nodeOs = require("os") as typeof import("os");
  const nodePath = require("path") as typeof import("path");
  /* eslint-enable @typescript-eslint/no-require-imports */
  return nodeFs.mkdtempSync(nodePath.join(nodeOs.tmpdir(), "clawbox-2fa-login-"));
});

vi.mock("@/lib/config-store", () => ({ get: vi.fn(), set: vi.fn(), DATA_DIR: dataDir }));

vi.mock("@/lib/auth", () => ({
  verifyPassword: vi.fn(),
  createSessionCookie: vi.fn().mockReturnValue("session.cookie"),
  getSessionSigningSecret: vi.fn().mockResolvedValue("secret"),
  getSessionGeneration: vi.fn().mockResolvedValue(0),
  getSystemUsername: vi.fn().mockReturnValue("clawbox"),
}));

vi.mock("@/lib/clawbox-users", () => ({ findUser: vi.fn(), checkUserPassword: vi.fn() }));
vi.mock("@/lib/system-password", () => ({ hasOwnerPassword: vi.fn().mockResolvedValue(false) }));

vi.mock("@/lib/login-rate-limit", () => ({
  checkLockout: vi.fn(),
  recordFailure: vi.fn(),
  recordSuccess: vi.fn(),
  padResponseTime: vi.fn().mockResolvedValue(undefined),
  SHARED_BUCKET_MAX_LOCK_MS: 300000,
}));

const audit = vi.hoisted(() => ({ record: vi.fn(async () => {}), actor: vi.fn(async () => null) }));
vi.mock("@/lib/audit-log", () => ({ recordAudit: audit.record, auditActorOf: audit.actor }));

import * as config from "@/lib/config-store";
import { createSessionCookie, getSessionGeneration, getSessionSigningSecret, getSystemUsername, verifyPassword } from "@/lib/auth";
import { checkUserPassword, findUser } from "@/lib/clawbox-users";
import { checkLockout, recordFailure, recordSuccess } from "@/lib/login-rate-limit";
import { base32Decode, base32Encode, totp } from "@/lib/two-factor";

const FILE = path.join(dataDir, "two-factor.json");
// A placeholder key for the tests, never a real one.
const SECRET = base32Encode(Buffer.from("placeholder-key-0002"));
const RECOVERY = "qwert-67890";

function turnOn(): void {
  const hash = crypto.createHash("sha256").update(RECOVERY.replace("-", "")).digest("hex");
  fs.writeFileSync(FILE, JSON.stringify({ v: 1, secret: SECRET, lastStep: 0, recovery: [hash], enabledAt: "" }), { mode: 0o600 });
}

function login(body: Record<string, unknown>): Request {
  return new Request("http://localhost/login-api", {
    method: "POST",
    headers: { "Content-Type": "application/json", "cf-connecting-ip": "203.0.113.7" },
    body: JSON.stringify({ duration: 43200, ...body }),
  });
}

const code = () => totp(base32Decode(SECRET), Date.now());
/** Six digits no step around now has. */
function wrongCode(): string {
  const near = [-1, 0, 1].map((s) => totp(base32Decode(SECRET), Date.now() + s * 30_000));
  return ["000000", "111111", "222222", "333333"].find((c) => !near.includes(c))!;
}

describe("/login-api with two-factor sign-in on", () => {
  let POST: (req: Request) => Promise<Response>;

  beforeEach(async () => {
    vi.resetModules();
    vi.clearAllMocks();
    fs.rmSync(FILE, { recursive: true, force: true });
    vi.mocked(config.get).mockResolvedValue(true as never);
    vi.mocked(createSessionCookie).mockReturnValue("session.cookie");
    vi.mocked(getSessionSigningSecret).mockResolvedValue("secret");
    vi.mocked(getSystemUsername).mockReturnValue("clawbox");
    vi.mocked(verifyPassword).mockImplementation(async (p: string) => p === "right");
    vi.mocked(findUser).mockResolvedValue(null);
    vi.mocked(checkLockout).mockResolvedValue({ locked: false, retryAfterSeconds: 0 });
    vi.mocked(recordFailure).mockResolvedValue({ locked: false, retryAfterSeconds: 0 });
    vi.mocked(recordSuccess).mockResolvedValue(undefined);
    POST = (await import("@/app/login-api/route")).POST;
  });

  afterAll(() => {
    fs.rmSync(dataDir, { recursive: true, force: true });
  });

  it("asks for the code after the right password: no cookie, no bucket cleared, nothing charged", async () => {
    turnOn();
    const res = await POST(login({ password: "right" }));
    expect(res.status).toBe(401);
    expect((await res.json()).code).toBe("code_required");
    expect(res.headers.get("set-cookie")).toBeNull();
    expect(recordSuccess).not.toHaveBeenCalled();
    expect(recordFailure).not.toHaveBeenCalled();
  });

  it("charges a wrong code like a wrong password and clears nothing", async () => {
    turnOn();
    const res = await POST(login({ password: "right", code: wrongCode() }));
    expect(res.status).toBe(401);
    expect((await res.json()).code).toBe("bad_code");
    expect(res.headers.get("set-cookie")).toBeNull();
    expect(recordSuccess).not.toHaveBeenCalled();
    expect(recordFailure).toHaveBeenCalledWith("cf:203.0.113.7", { maxLockMs: undefined });
    expect(recordFailure).toHaveBeenCalledWith("global", { maxLockMs: 300000 });
    expect(recordFailure).toHaveBeenCalledWith("user:clawbox", { maxLockMs: 300000 });
    expect(audit.record).toHaveBeenCalledWith(expect.objectContaining({ event: "login_failed", detail: expect.objectContaining({ code: true }) }), expect.anything());
  });

  it("reports a lock a wrong code caused", async () => {
    turnOn();
    vi.mocked(recordFailure).mockResolvedValue({ locked: true, retryAfterSeconds: 60 });
    const res = await POST(login({ password: "right", code: "abcdefghij" }));
    expect(res.status).toBe(429);
  });

  it("gives requests sent together no more guesses than one after the other", async () => {
    turnOn();
    // The real rule: the fifth wrong attempt locks. Every request passes the
    // check at the start of the route before the first wrong code is charged.
    const failures = new Map<string, number>();
    const state = (key: string) => {
      const locked = (failures.get(key) ?? 0) >= 5;
      return { locked, retryAfterSeconds: locked ? 300 : 0 };
    };
    vi.mocked(checkLockout).mockImplementation(async (key) => state(key));
    vi.mocked(recordFailure).mockImplementation(async (key) => {
      failures.set(key, (failures.get(key) ?? 0) + 1);
      return state(key);
    });
    let arrived = 0;
    let open!: () => void;
    const gate = new Promise<void>((resolve) => { open = resolve; });
    vi.mocked(verifyPassword).mockImplementation(async () => {
      if (++arrived === 21) open();
      await gate;
      return true;
    });
    const wrong = wrongCode();
    const sent = Array.from({ length: 20 }, () => POST(login({ password: "right", code: wrong })));
    const late = POST(login({ password: "right", code: code() }));
    const statuses = (await Promise.all(sent)).map((r) => r.status);
    expect(statuses.filter((s) => s === 401)).toHaveLength(4);
    expect(statuses.filter((s) => s === 429)).toHaveLength(16);
    expect(failures.get("user:clawbox")).toBe(5);
    // Behind them, even the right code waits like everybody else.
    expect((await late).status).toBe(429);
    expect(recordSuccess).not.toHaveBeenCalled();
  });

  it("is no sign-in when two-factor sign-in is turned on while the password is being checked", async () => {
    // The turn-on lands just as the session generation is read.
    vi.mocked(getSessionGeneration).mockImplementationOnce(async () => {
      turnOn();
      return 0;
    });
    const res = await POST(login({ password: "right" }));
    expect((await res.json()).code).toBe("code_required");
    expect(res.headers.get("set-cookie")).toBeNull();
  });

  it("never checks the code for a wrong password", async () => {
    turnOn();
    const res = await POST(login({ password: "wrong", code: code() }));
    expect((await res.json()).code).toBe("bad_credentials");
    // The code was not spent: it still signs in with the right password.
    const ok = await POST(login({ password: "right", code: code() }));
    expect(ok.status).toBe(200);
  });

  it("signs in with password + code, clears the buckets then, and refuses the same code twice", async () => {
    turnOn();
    const c = code();
    const res = await POST(login({ password: "right", code: c }));
    expect(res.status).toBe(200);
    expect(res.headers.get("set-cookie")).toContain("clawbox_session=session.cookie");
    expect(recordSuccess).toHaveBeenCalledWith("global");
    vi.mocked(recordSuccess).mockClear();
    const again = await POST(login({ password: "right", code: c }));
    expect(again.status).toBe(401);
    expect((await again.json()).code).toBe("bad_code");
    expect(again.headers.get("set-cookie")).toBeNull();
    expect(recordSuccess).not.toHaveBeenCalled();
  });

  it("takes a recovery code once and says so in the audit log", async () => {
    turnOn();
    const res = await POST(login({ password: "right", code: RECOVERY.toUpperCase() }));
    expect(res.status).toBe(200);
    expect(audit.record).toHaveBeenCalledWith(expect.objectContaining({ event: "login", detail: expect.objectContaining({ recovery: true }) }), expect.anything());
    const again = await POST(login({ password: "right", code: RECOVERY }));
    expect(again.status).toBe(401);
    expect(again.headers.get("set-cookie")).toBeNull();
  });

  it("refuses, naming the on-box command, when the state cannot be read; never the password alone", async () => {
    fs.writeFileSync(FILE, "{ not json");
    for (const body of [{ password: "right" }, { password: "right", code: code() }]) {
      const res = await POST(login(body));
      expect(res.status).toBe(503);
      const data = await res.json();
      expect(data.code).toBe("two_factor_unreadable");
      expect(data.command).toBe(`sudo rm -f ${FILE}`);
      expect(data.error).toContain(data.command);
      expect(res.headers.get("set-cookie")).toBeNull();
    }
    expect(recordSuccess).not.toHaveBeenCalled();
  });

  it("refuses when the state is there but cannot be opened", async () => {
    fs.mkdirSync(FILE);
    const res = await POST(login({ password: "right" }));
    expect(res.status).toBe(503);
    expect(res.headers.get("set-cookie")).toBeNull();
  });

  it("leaves another user's sign-in as it was: the card covers the owner only", async () => {
    turnOn();
    vi.mocked(findUser).mockResolvedValue({ username: "alice", createdAt: "2026-12-01T00:00:00.000Z", sv: "a1b2c3d4e5f60718" } as never);
    vi.mocked(checkUserPassword).mockResolvedValue("ok");
    const res = await POST(login({ username: "alice", password: "hers" }));
    expect(res.status).toBe(200);
    expect(res.headers.get("set-cookie")).toContain("clawbox_session");
  });

  it("is the old password login once the file is gone (the on-box command)", async () => {
    turnOn();
    fs.rmSync(FILE);
    const res = await POST(login({ password: "right" }));
    expect(res.status).toBe(200);
    expect(res.headers.get("set-cookie")).toContain("clawbox_session");
  });
});
