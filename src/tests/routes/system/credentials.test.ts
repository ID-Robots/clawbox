import { describe, expect, it, vi, beforeEach, afterEach } from "vitest";
import { installSessionFixture, type SessionFixture } from "@/tests/helpers/session";
import * as childProcess from "child_process";
import fs from "fs/promises";
import { writeFileSync } from "fs";

vi.mock("@/lib/root-step-runner", () => ({
  ROOT_STEP_LAUNCHER: "/usr/local/libexec/clawbox/clawbox-run-root-step.sh",
  startRootStep: vi.fn(async () => {}),
}));

vi.mock("child_process", () => ({
  execFile: vi.fn(),
  spawn: vi.fn(),
}));

vi.mock("fs/promises", () => ({
  default: {
    mkdir: vi.fn(),
    writeFile: vi.fn(),
    unlink: vi.fn(),
  },
}));

vi.mock("@/lib/config-store", () => ({
  set: vi.fn(),
  get: vi.fn(async () => false),
  // @/lib/chpasswd derives its input path from DATA_DIR at module load.
  DATA_DIR: "/test/data",
}));

vi.mock("@/lib/auth", async () => ({
  getSystemUsername: vi.fn(() => process.env.CLAWBOX_USER || "clawbox"),
  PASSWORD_CONTROL_CHAR_RE: /[\r\n\x00-\x1f\x7f]/,
  isSafePasswordChars: (s: string) => !/[\r\n\x00-\x1f\x7f]/.test(s),
  verifyPassword: vi.fn(async () => true),
  bumpSessionGeneration: vi.fn(async () => 1),
  // The fixture's own secret and the real check, so the route's read of the
  // caller's claims (TASK-3703) verifies the fixture cookie.
  getSessionSigningSecret: vi.fn(async () => process.env.SESSION_SECRET ?? "test-secret"),
  getSessionGeneration: vi.fn(async () => 0),
  readSessionClaims: (await vi.importActual<typeof import("@/lib/auth")>("@/lib/auth")).readSessionClaims,
  createSessionCookie: vi.fn(() => "reissued.cookie"),
}));

vi.mock("@/lib/phone-pairing", () => ({
  clearPairingTokens: vi.fn(async () => {}),
  forgetPairedDevices: vi.fn(async () => {}),
}));


import { set } from "@/lib/config-store";
import { getSystemUsername } from "@/lib/auth";
import { startRootStep } from "@/lib/root-step-runner";

const mockSet = vi.mocked(set);
const mockGetSystemUsername = vi.mocked(getSystemUsername);
const mockExecFile = vi.mocked(childProcess.execFile);
const mockSpawn = vi.mocked(childProcess.spawn);
const mockFs = vi.mocked(fs);

function setupExecFileMock(results: Record<string, { stdout: string; stderr: string } | Error> = {}) {
  mockExecFile.mockImplementation(((
    cmd: string,
    args: string[],
    _opts: object,
    callback?: (error: Error | null, result: { stdout: string; stderr: string }) => void
  ) => {
    const key = `${cmd} ${args.join(" ")}`;

    let result = results[key];
    if (!result) {
      for (const k of Object.keys(results)) {
        if (key.includes(k) || k.includes(cmd)) {
          result = results[k];
          break;
        }
      }
    }

    if (callback) {
      if (result instanceof Error) {
        callback(result, { stdout: "", stderr: "" });
      } else if (result) {
        callback(null, result);
      } else {
        callback(null, { stdout: "", stderr: "" });
      }
    }
    return {} as ReturnType<typeof childProcess.execFile>;
  }) as unknown as typeof childProcess.execFile);
}

/**
 * Stand in for `/usr/sbin/unix_chkpwd`, which @/lib/system-password spawns to
 * ask whether the account's password is still the factory default. `exitCode`
 * follows PAM: 0 = it is, 7 = it is not, anything else = the helper could not
 * tell. `null` mimics a signal/timeout kill.
 */
function mockUnixChkpwd(exitCode: number | null) {
  mockSpawn.mockImplementation((() => {
    const listeners = new Map<string, Array<(arg?: unknown) => void>>();
    const child = {
      stdin: {
        on: vi.fn(),
        end: vi.fn(() => {
          queueMicrotask(() => listeners.get("close")?.forEach((cb) => cb(exitCode)));
        }),
      },
      on: vi.fn((event: string, cb: (arg?: unknown) => void) => {
        listeners.set(event, [...(listeners.get(event) || []), cb]);
        return child;
      }),
    };
    return child;
  }) as unknown as typeof childProcess.spawn);
}

describe("POST /setup-api/system/credentials", () => {
  let credentialsPost: (req: Request) => Promise<Response>;
  let session: SessionFixture;

  function jsonRequest(body: unknown, headers?: Record<string, string>): Request {
    return new Request("http://localhost/test", {
      method: "POST",
      headers: { "Content-Type": "application/json", ...headers },
      body: JSON.stringify(body),
    });
  }

  beforeEach(async () => {
    vi.resetModules();
    vi.clearAllMocks();
    session = installSessionFixture();

    mockFs.mkdir.mockResolvedValue(undefined);
    mockFs.writeFile.mockResolvedValue();
    mockFs.unlink.mockResolvedValue();
    mockSet.mockResolvedValue();
    mockGetSystemUsername.mockImplementation(() => process.env.CLAWBOX_USER || "clawbox");
    setupExecFileMock({
      systemctl: { stdout: "", stderr: "" },
    });

    const mod = await import("@/app/setup-api/system/credentials/route");
    credentialsPost = mod.POST;
  });

  afterEach(() => {
    vi.clearAllMocks();
    delete process.env.CLAWBOX_USER;
    session.cleanup();
  });

  it("sets password successfully", async () => {
    const res = await credentialsPost(jsonRequest({ password: "securepassword123" }));
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body.success).toBe(true);
    expect(mockFs.writeFile).toHaveBeenCalled();
    expect(mockSet).toHaveBeenCalledWith("password_configured", true);
  });

  it("writes the password for the configured install user", async () => {
    process.env.CLAWBOX_USER = "desktopuser";

    const res = await credentialsPost(jsonRequest({ password: "securepassword123" }));
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body.success).toBe(true);
    expect(mockFs.writeFile).toHaveBeenCalledWith(
      expect.any(String),
      "desktopuser:securepassword123\n",
      expect.objectContaining({ mode: 0o600 })
    );
  });

  it("returns 400 for invalid JSON", async () => {
    const req = new Request("http://localhost/test", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "not json",
    });
    const res = await credentialsPost(req);
    const body = await res.json();

    expect(res.status).toBe(400);
    expect(body.error).toBe("Invalid JSON");
  });

  it("returns 400 for missing password", async () => {
    const res = await credentialsPost(jsonRequest({}));
    const body = await res.json();

    expect(res.status).toBe(400);
    expect(body.error).toBe("Password is required");
  });

  it("returns 400 for password too short", async () => {
    const res = await credentialsPost(jsonRequest({ password: "short" }));
    const body = await res.json();

    expect(res.status).toBe(400);
    expect(body.error).toBe("Password must be at least 8 characters");
  });

  it("returns 400 for password with newlines", async () => {
    const res = await credentialsPost(jsonRequest({ password: "password\nwith\nnewlines" }));
    const body = await res.json();

    expect(res.status).toBe(400);
    expect(body.error).toContain("control characters");
  });

  it("returns 400 for password with control characters", async () => {
    const res = await credentialsPost(jsonRequest({ password: "password\x00with\x1fnull" }));
    const body = await res.json();

    expect(res.status).toBe(400);
    expect(body.error).toContain("control characters");
  });

  it("returns 500 when the root step fails", async () => {
    vi.mocked(startRootStep).mockRejectedValueOnce(new Error("Service failed"));

    const res = await credentialsPost(jsonRequest({ password: "securepassword123" }));
    const body = await res.json();

    expect(res.status).toBe(500);
    expect(body.error).toBe("Service failed");
  });

  it("cleans up input file when the root step fails", async () => {
    vi.mocked(startRootStep).mockRejectedValueOnce(new Error("Service failed"));

    await credentialsPost(jsonRequest({ password: "securepassword123" }));

    expect(mockFs.unlink).toHaveBeenCalled();
  });

  it("extracts client IP from x-forwarded-for header", async () => {
    // Make multiple requests to trigger rate limiting
    for (let i = 0; i < 5; i++) {
      await credentialsPost(jsonRequest(
        { password: "pass" }, // Too short, will fail validation
        { "x-forwarded-for": "192.168.1.100, 10.0.0.1" }
      ));
    }

    // 6th request should be rate limited
    const res = await credentialsPost(jsonRequest(
      { password: "securepassword123" },
      { "x-forwarded-for": "192.168.1.100" }
    ));
    const body = await res.json();

    expect(res.status).toBe(429);
    expect(body.error).toContain("Too many attempts");
  });

  it("bumps the session generation and re-issues the caller's cookie on a real change", async () => {
    const { get } = await import("@/lib/config-store");
    vi.mocked(get).mockResolvedValue(true); // password_configured → this is a change
    const { bumpSessionGeneration } = await import("@/lib/auth");

    const res = await credentialsPost(jsonRequest({
      password: "newsecurepassword123",
      currentPassword: "oldpassword123",
    }, { Cookie: session.cookie }));

    expect(res.status).toBe(200);
    expect(vi.mocked(bumpSessionGeneration)).toHaveBeenCalled();
    // A fresh session cookie is set so the admin isn't force-logged-out.
    expect(res.headers.get("set-cookie")).toContain("clawbox_session=reissued.cookie");
  });

  it("ends every unspent phone-pairing code before the OS password changes on a real change (TASK-3703)", async () => {
    const { get } = await import("@/lib/config-store");
    vi.mocked(get).mockResolvedValue(true);
    const { clearPairingTokens } = await import("@/lib/phone-pairing");

    const res = await credentialsPost(jsonRequest({
      password: "newsecurepassword123",
      currentPassword: "oldpassword123",
    }, { Cookie: session.cookie }));

    expect(res.status).toBe(200);
    expect(vi.mocked(clearPairingTokens)).toHaveBeenCalledTimes(1);
    expect(vi.mocked(clearPairingTokens).mock.invocationCallOrder[0])
      .toBeLessThan(vi.mocked(startRootStep).mock.invocationCallOrder[0]);
  });

  it("leaves no unspent code when the generation bump fails after the OS password changed (TASK-3703)", async () => {
    const { get } = await import("@/lib/config-store");
    vi.mocked(get).mockResolvedValue(true);
    const { bumpSessionGeneration } = await import("@/lib/auth");
    vi.mocked(bumpSessionGeneration).mockRejectedValueOnce(new Error("EIO"));
    const { clearPairingTokens } = await import("@/lib/phone-pairing");

    const res = await credentialsPost(jsonRequest({
      password: "newsecurepassword123",
      currentPassword: "oldpassword123",
    }, { Cookie: session.cookie }));

    expect(res.status).toBe(500);
    expect(startRootStep).toHaveBeenCalled();
    // Gone before the OS password changed, so the failed bump left none behind.
    expect(vi.mocked(clearPairingTokens)).toHaveBeenCalledTimes(1);
    expect(vi.mocked(clearPairingTokens).mock.invocationCallOrder[0])
      .toBeLessThan(vi.mocked(startRootStep).mock.invocationCallOrder[0]);
  });

  it("changes nothing when the codes cannot be cleared, and says so (TASK-3703)", async () => {
    const { get } = await import("@/lib/config-store");
    vi.mocked(get).mockResolvedValue(true);
    const { bumpSessionGeneration } = await import("@/lib/auth");
    const { clearPairingTokens } = await import("@/lib/phone-pairing");
    vi.mocked(clearPairingTokens).mockRejectedValueOnce(new Error("EIO"));

    const res = await credentialsPost(jsonRequest({
      password: "newsecurepassword123",
      currentPassword: "oldpassword123",
    }, { Cookie: session.cookie }));

    expect(res.status).toBe(500);
    expect(startRootStep).not.toHaveBeenCalled();
    expect(vi.mocked(bumpSessionGeneration)).not.toHaveBeenCalled();
    expect(res.headers.get("set-cookie")).toBeNull();
  });

  it("re-issues a paired phone's cookie with its device and the owner, no longer than it had left, and Revoke still ends it (TASK-3703)", async () => {
    process.env.CLAWBOX_USER = "clawbox";
    const PD = "e".repeat(32);
    const at = new Date().toISOString();
    const writeConfig = (gen: number, devices: unknown[]) => writeFileSync(
      `${session.root}/data/config.json`,
      JSON.stringify({ password_configured: true, setup_complete: true, session_generation: gen, paired_devices: devices }),
    );
    const listed = [{ id: PD, username: "clawbox", name: "Android · Chrome", pairedAt: at, lastSeen: at }];
    writeConfig(0, listed);
    const actual = await vi.importActual<typeof import("@/lib/auth")>("@/lib/auth");
    const secret = process.env.SESSION_SECRET!;
    const phoneCookie = actual.createSessionCookie(600, secret, 0, { u: "clawbox", pd: PD });
    const { get } = await import("@/lib/config-store");
    // Revoked after the request was admitted: it changes nothing.
    vi.mocked(get).mockImplementation(async (key: string) => (key === "paired_devices" ? [] : true));
    const change = () => credentialsPost(jsonRequest({
      password: "newsecurepassword123",
      currentPassword: "oldpassword123",
    }, { Cookie: `clawbox_session=${phoneCookie}` }));
    const revoked = await change();
    expect(revoked.status).toBe(401);
    expect(revoked.headers.get("set-cookie")).toBeNull();
    expect(startRootStep).not.toHaveBeenCalled();

    vi.mocked(get).mockImplementation(async (key: string) => (key === "paired_devices" ? listed : true));
    const { bumpSessionGeneration, createSessionCookie } = await import("@/lib/auth");
    vi.mocked(createSessionCookie).mockImplementationOnce(actual.createSessionCookie);
    const { forgetPairedDevices } = await import("@/lib/phone-pairing");

    const res = await change();

    expect(res.status).toBe(200);
    const value = /clawbox_session=([^;]+)/.exec(res.headers.get("set-cookie") ?? "")?.[1] ?? "";
    const claims = actual.readSessionClaims(value, secret, 1);
    const before = actual.readSessionClaims(phoneCookie, secret, 0)!;
    expect(claims).toEqual(expect.objectContaining({ u: "clawbox", pd: PD, gen: 1 }));
    expect(claims!.exp as number).toBeLessThanOrEqual(before.exp as number);
    // Every other phone was signed out with the bump: their rows go, this one's stays.
    expect(vi.mocked(forgetPairedDevices)).toHaveBeenCalledWith(null, PD);
    expect(vi.mocked(forgetPairedDevices).mock.invocationCallOrder[0])
      .toBeGreaterThan(vi.mocked(bumpSessionGeneration).mock.invocationCallOrder[0]);

    // The verifier every route uses: the owner's while the phone is listed, nobody's after Revoke.
    const { sessionIdentity } = await import("@/lib/route-auth");
    const asPhone = () => new Request("http://localhost/any", { headers: { cookie: `clawbox_session=${value}` } });
    writeConfig(1, listed);
    expect(await sessionIdentity(asPhone())).toEqual({ username: "clawbox", isOwner: true });
    writeConfig(1, []);
    expect(await sessionIdentity(asPhone())).toBeNull();
  });

  it("drops every paired phone's row on a change from a browser that is no phone (TASK-3703)", async () => {
    const { get } = await import("@/lib/config-store");
    vi.mocked(get).mockResolvedValue(true);
    const { forgetPairedDevices } = await import("@/lib/phone-pairing");

    const res = await credentialsPost(jsonRequest({
      password: "newsecurepassword123",
      currentPassword: "oldpassword123",
    }, { Cookie: session.cookie }));

    expect(res.status).toBe(200);
    expect(vi.mocked(forgetPairedDevices)).toHaveBeenCalledWith(null, undefined);
  });

  it("refuses a change whose cookie no longer verifies on the route's own read, before anything changes (TASK-3703)", async () => {
    const { get } = await import("@/lib/config-store");
    vi.mocked(get).mockResolvedValue(true);
    const { getSessionSigningSecret, bumpSessionGeneration } = await import("@/lib/auth");
    // Admitted by the session check, then unreadable on the claims read (it
    // expired in between): no change, and never a cookie without its device.
    vi.mocked(getSessionSigningSecret).mockResolvedValueOnce("some-other-secret-0123456789");

    const res = await credentialsPost(jsonRequest({
      password: "newsecurepassword123",
      currentPassword: "oldpassword123",
    }, { Cookie: session.cookie }));

    expect(res.status).toBe(401);
    expect(startRootStep).not.toHaveBeenCalled();
    expect(vi.mocked(bumpSessionGeneration)).not.toHaveBeenCalled();
    expect(res.headers.get("set-cookie")).toBeNull();
  });

  it("changes nothing for a session that turning on two-factor sign-in ended meanwhile, and gives it no new cookie (TASK-3114)", async () => {
    const { get } = await import("@/lib/config-store");
    vi.mocked(get).mockResolvedValue(true);
    const { bumpSessionGeneration, getSessionGeneration, verifyPassword } = await import("@/lib/auth");
    const { clearPairingTokens } = await import("@/lib/phone-pairing");
    const { oneSessionChange } = await import("@/lib/two-factor");
    // A turn-on under way: its generation moves after this request was admitted.
    let endSessions!: () => void;
    const turnOn = oneSessionChange(() => new Promise<void>((resolve) => { endSessions = resolve; }));
    const change = credentialsPost(jsonRequest({
      password: "newsecurepassword123",
      currentPassword: "oldpassword123",
    }, { Cookie: session.cookie }));
    try {
      await vi.waitFor(() => expect(verifyPassword).toHaveBeenCalled());
      await new Promise((resolve) => setTimeout(resolve, 50));
      vi.mocked(getSessionGeneration).mockResolvedValue(1);
      endSessions();
      await turnOn;
      const res = await change;

      expect(res.status).toBe(401);
      expect(res.headers.get("set-cookie")).toBeNull();
      expect(clearPairingTokens).not.toHaveBeenCalled();
      expect(startRootStep).not.toHaveBeenCalled();
      expect(bumpSessionGeneration).not.toHaveBeenCalled();
    } finally {
      vi.mocked(getSessionGeneration).mockResolvedValue(0);
    }
  });

  it("keeps a two-factor turn-on waiting until the change has ended the other sessions (TASK-3114)", async () => {
    const { get } = await import("@/lib/config-store");
    vi.mocked(get).mockResolvedValue(true);
    const { bumpSessionGeneration } = await import("@/lib/auth");
    const { oneSessionChange } = await import("@/lib/two-factor");
    let changed!: () => void;
    vi.mocked(startRootStep).mockImplementationOnce(() => new Promise<void>((resolve) => { changed = resolve; }));
    const change = credentialsPost(jsonRequest({
      password: "newsecurepassword123",
      currentPassword: "oldpassword123",
    }, { Cookie: session.cookie }));
    await vi.waitFor(() => expect(startRootStep).toHaveBeenCalled());
    const turnOn = oneSessionChange(async () => vi.mocked(bumpSessionGeneration).mock.calls.length);
    await new Promise((resolve) => setTimeout(resolve, 50));
    changed();

    expect((await change).status).toBe(200);
    expect(await turnOn).toBe(1);
  });

  it("still changes it for a request with no session cookie at all where test mode admits one (the e2e-install harness)", async () => {
    const { get } = await import("@/lib/config-store");
    vi.mocked(get).mockResolvedValue(true);
    process.env.CLAWBOX_TEST_MODE = "1";
    try {
      const res = await credentialsPost(jsonRequest({ password: "newsecurepassword123", currentPassword: "oldpassword123" }));
      expect(res.status).toBe(200);
      expect(startRootStep).toHaveBeenCalled();
    } finally {
      delete process.env.CLAWBOX_TEST_MODE;
    }
  });

  it("does NOT bump the generation on first-boot password set", async () => {
    // get() defaults to false (password_configured unset) → first-boot path.
    const { bumpSessionGeneration } = await import("@/lib/auth");
    const { clearPairingTokens } = await import("@/lib/phone-pairing");
    const res = await credentialsPost(jsonRequest({ password: "securepassword123" }));
    expect(res.status).toBe(200);
    expect(vi.mocked(bumpSessionGeneration)).not.toHaveBeenCalled();
    expect(vi.mocked(clearPairingTokens)).not.toHaveBeenCalled();
  });

  it("mints the owner's session on the first-boot password set", async () => {
    // There is no prior session to revoke, but there IS now an owner — so the
    // wizard's remaining steps run authenticated instead of needing a pre-auth
    // carve-out, and the bootstrap window closes behind them. TASK-443.
    const res = await credentialsPost(jsonRequest({ password: "securepassword123" }));
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ success: true, authenticated: true });
    const cookie = res.headers.get("set-cookie");
    expect(cookie).toContain("clawbox_session=reissued.cookie");
    expect(cookie).toContain("HttpOnly");
  });

  it("refuses an unauthenticated password CHANGE once one is configured", async () => {
    const { get } = await import("@/lib/config-store");
    vi.mocked(get).mockResolvedValue(true); // password_configured → this is a change

    const res = await credentialsPost(jsonRequest({
      password: "newsecurepassword123",
      currentPassword: "oldpassword123",
    }));

    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: "Authentication required" });
    // Nothing was written and the root chpasswd unit was never started.
    expect(mockSet).not.toHaveBeenCalledWith("password_configured", true);
  });

  it("resets rate limit on successful password change", async () => {
    // Make some requests
    await credentialsPost(jsonRequest({ password: "short" })); // Fails validation
    await credentialsPost(jsonRequest({ password: "short" })); // Fails validation

    // Successful request should reset rate limit
    const res = await credentialsPost(jsonRequest({ password: "securepassword123" }));
    expect(res.status).toBe(200);

    // Should be able to make more requests now
    const res2 = await credentialsPost(jsonRequest({ password: "anotherpassword123" }));
    expect(res2.status).toBe(200);
  });

  describe("first boot vs. an owner's password in /etc/shadow", () => {
    // `passwd -S` output for the install user. The config flag stays unset
    // (config-store `get` defaults to false) so only shadow can close the
    // initial-set path.
    function shadowSays(status: "P" | "NP" | "L") {
      setupExecFileMock({
        systemctl: { stdout: "", stderr: "" },
        "/usr/bin/passwd -S": { stdout: `clawbox ${status} 05/08/2026 0 99999 7 -1\n`, stderr: "" },
      });
    }

    beforeEach(() => {
      // @/lib/system-password resolves the user from the environment, not from
      // the mocked getSystemUsername — pin it so the spawn assertion holds on CI.
      process.env.CLAWBOX_USER = "clawbox";
    });

    it("sets the initial password without a session while the account still carries the factory default", async () => {
      // As-flashed / factory-reset state: /etc/shadow has a usable hash, and it
      // verifies as the published default. This is the exact request the
      // wizard's CredentialsStep makes on step 3, and it 401'd on every new box.
      shadowSays("P");
      mockUnixChkpwd(0);

      const res = await credentialsPost(jsonRequest({ password: "securepassword123" }));

      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({ success: true, authenticated: true });
      expect(mockSpawn).toHaveBeenCalledWith("/usr/sbin/unix_chkpwd", ["clawbox", "nonull"], expect.anything());
      expect(mockFs.writeFile).toHaveBeenCalledWith(
        expect.any(String),
        "clawbox:securepassword123\n",
        expect.objectContaining({ mode: 0o600 })
      );
      expect(mockSet).toHaveBeenCalledWith("password_configured", true);
    });

    it("refuses an unauthenticated initial set when /etc/shadow holds a password that is NOT the default (TASK-444a)", async () => {
      shadowSays("P");
      mockUnixChkpwd(7); // PAM_AUTH_ERR: "clawbox" is not this account's password

      const res = await credentialsPost(jsonRequest({ password: "securepassword123" }));

      expect(res.status).toBe(401);
      expect(await res.json()).toEqual({ error: "Authentication required" });
      expect(mockFs.writeFile).not.toHaveBeenCalled();
      expect(mockSet).not.toHaveBeenCalledWith("password_configured", true);
    });

    it("fails closed when the default-password check itself cannot run", async () => {
      shadowSays("P");
      mockUnixChkpwd(10); // PAM_USER_UNKNOWN: the helper refused — answer unknown

      const res = await credentialsPost(jsonRequest({ password: "securepassword123" }));

      expect(res.status).toBe(401);
      expect(mockFs.writeFile).not.toHaveBeenCalled();
    });

    it("does not probe /etc/shadow at all once the config flag says the box is owned", async () => {
      // A password CHANGE on a normally-owned box: the flag already decides,
      // so neither passwd -S nor unix_chkpwd may run — the latter would log a
      // failed password check against the owner's account for every change.
      const { get } = await import("@/lib/config-store");
      vi.mocked(get).mockResolvedValue(true);
      shadowSays("P");
      mockUnixChkpwd(7);

      const res = await credentialsPost(jsonRequest({ password: "newsecurepassword123", currentPassword: "old" }));

      expect(res.status).toBe(401); // no session on this request — fails closed as before
      expect(mockExecFile).not.toHaveBeenCalledWith("/usr/bin/passwd", expect.anything(), expect.anything(), expect.anything());
      expect(mockSpawn).not.toHaveBeenCalled();
    });

    it("treats a locked account as first boot without consulting unix_chkpwd", async () => {
      shadowSays("L");

      const res = await credentialsPost(jsonRequest({ password: "securepassword123" }));

      expect(res.status).toBe(200);
      expect(mockSpawn).not.toHaveBeenCalled();
    });
  });
});
