import { describe, expect, it, vi, beforeEach, afterEach } from "vitest";
import { installSessionFixture, type SessionFixture } from "@/tests/helpers/session";
import * as childProcess from "child_process";
import fs from "fs/promises";

vi.mock("@/lib/root-step-runner", () => ({
  ROOT_STEP_LAUNCHER: "/usr/local/libexec/clawbox/clawbox-run-root-step.sh",
  startRootStep: vi.fn(async () => {}),
}));

vi.mock("child_process", () => ({
  execFile: vi.fn(),
}));

vi.mock("fs/promises", () => ({
  default: {
    lstat: vi.fn(),
    readdir: vi.fn(),
    rm: vi.fn(),
    mkdir: vi.fn(),
    writeFile: vi.fn(),
    chown: vi.fn(),
    unlink: vi.fn(),
    // The desktop browser's launch env file (src/lib/desktop-browser-config.ts):
    // absent unless a case configures a browser of the owner's.
    readFile: vi.fn().mockRejectedValue(Object.assign(new Error("ENOENT"), { code: "ENOENT" })),
    access: vi.fn().mockRejectedValue(new Error("ENOENT")),
    // No symlinks unless a case says so: every path resolves to itself.
    realpath: vi.fn(async (p: unknown) => String(p)),
  },
}));

const provisioned = vi.hoisted(() => ({ value: false }));
vi.mock("@/lib/device-provisioning", () => ({
  isProvisionedDevice: () => provisioned.value,
}));

vi.mock("@/lib/updater", () => ({
  resetUpdateState: vi.fn(),
}));

vi.mock("@/lib/config-store", () => ({
  DATA_DIR: "/test/data",
}));

vi.mock("@/lib/auth", () => ({
  getSystemUsername: vi.fn(() => "clawbox"),
}));

vi.mock("@/lib/local-ai-runtime", () => ({
  getOllamaBaseUrl: vi.fn(() => "http://127.0.0.1:11434"),
  startOllamaService: vi.fn(async () => {}),
}));

// The confirmation gate has its own file (`reset-confirmation.test.ts`), which
// exercises the real one on real timers. Here it is stubbed open: this file is
// about what the wipe does once it has been allowed to start, and the real gate
// pads its responses with a timer these fake-timer tests would never advance.
vi.mock("@/lib/password-reprove", () => ({
  lockoutBuckets: vi.fn(() => [{ key: "global" }]),
  checkReproveLockout: vi.fn(async () => null),
  reproveOwnerPassword: vi.fn(async () => null),
}));

vi.mock("@/lib/login-rate-limit", () => ({
  padResponseTime: vi.fn(async () => {}),
}));

import { resetUpdateState } from "@/lib/updater";
import { getSystemUsername } from "@/lib/auth";
import { startOllamaService } from "@/lib/local-ai-runtime";
import { startRootStep } from "@/lib/root-step-runner";

type ReaddirResult = Awaited<ReturnType<typeof fs.readdir>>;

const mockResetUpdateState = vi.mocked(resetUpdateState);
const mockExecFile = vi.mocked(childProcess.execFile);
const mockFs = vi.mocked(fs);

function setupExecFileMock(results: Record<string, { stdout: string; stderr: string } | Error> = {}) {
  mockExecFile.mockImplementation(((
    cmd: string,
    args: string[],
    _opts: object,
    callback?: (error: Error | null, result: { stdout: string; stderr: string }) => void
  ) => {
    // Full args so a key like "systemctl start clawbox-root-update@chpasswd"
    // can target a specific service via substring match below. Pick the most
    // specific (longest) matching key, not the first — otherwise a broad key
    // like "systemctl" listed earlier would shadow the service-specific stubs.
    const key = `${cmd} ${args.join(" ")}`;

    const matchedKey = Object.keys(results)
      .filter((k) => key.includes(k))
      .sort((a, b) => b.length - a.length)[0];
    const result = matchedKey !== undefined ? results[matchedKey] : undefined;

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

describe("POST /setup-api/setup/reset", () => {
  let resetPost: () => Promise<Response>;
  let session: SessionFixture;

  beforeEach(async () => {
    vi.resetModules();
    vi.clearAllMocks();
    vi.useFakeTimers();

    // Mock fetch for Ollama
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue({
      ok: true,
      json: () => Promise.resolve({ models: [] }),
    }));

    // Mock process.getuid/getgid
    vi.stubGlobal("process", {
      ...process,
      getuid: () => 1000,
      getgid: () => 1000,
    });

    // Everything the wipe is pointed at really is a directory unless a case
    // says otherwise — that is what the route checks before it reads one.
    mockFs.lstat.mockResolvedValue({ isDirectory: () => true } as unknown as Awaited<ReturnType<typeof fs.lstat>>);
    mockFs.readdir.mockResolvedValue([]);
    mockFs.rm.mockResolvedValue();
    mockFs.mkdir.mockResolvedValue(undefined);
    mockFs.writeFile.mockResolvedValue();
    mockFs.chown.mockResolvedValue();
    mockFs.unlink.mockResolvedValue();
    mockResetUpdateState.mockReturnValue();
    setupExecFileMock({
      nmcli: { stdout: "", stderr: "" },
      systemctl: { stdout: "", stderr: "" },
    });

    session = installSessionFixture();
    // The audit log's seal lives on globalThis for the life of the process
    // (src/lib/audit-log.ts): every case starts unsealed.
    (await import("@/lib/audit-log")).unsealAuditLog();
    // So does the one-reset-at-a-time flag: a reset that went through keeps
    // it set until the process ends.
    (globalThis as unknown as Record<symbol, unknown>)[Symbol.for("clawbox.factoryReset.running")] = { running: false };
    const mod = await import("@/app/setup-api/setup/reset/route");
    // The handler requires a session, the owner's password and the typed word
    // (TASK-443), so every call in this file carries all three. The gate itself
    // is covered by `reset-confirmation.test.ts`.
    resetPost = () => mod.POST(new Request("http://localhost/setup-api/setup/reset", {
      method: "POST",
      headers: { Cookie: session.cookie, "Content-Type": "application/json" },
      body: JSON.stringify({ password: "hunter2", confirm: "RESET" }),
    }));
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.clearAllMocks();
    session.cleanup();
  });

  it("performs factory reset successfully", async () => {
    const res = await resetPost();
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body.success).toBe(true);
    expect(mockResetUpdateState).toHaveBeenCalled();
  });

  /** Every systemctl argv the route ran, in order. */
  const systemctlCalls = () => mockExecFile.mock.calls
    .map((call) => `${call[0]} ${(call[1] as string[]).join(" ")}`)
    .filter((line) => line.includes("systemctl"));
  const STOP_TIMED_OUT = Object.assign(
    new Error("Command failed: /usr/bin/sudo /usr/bin/systemctl stop clawbox-gateway.service"),
    { killed: true, signal: "SIGTERM", code: null },
  );

  it("erases nothing beside a gateway that is still stopping, says so, and starts it again", async () => {
    // On an x64 bridge the stop waits for OpenClaw's own drain (up to 330 s):
    // its 15 s client is killed and the job runs on. A wipe started beside it
    // would race a gateway still writing its state. (On beta this test times
    // out: the route waited the full 360 s and then wiped.)
    setupExecFileMock({
      nmcli: { stdout: "", stderr: "" },
      systemctl: { stdout: "", stderr: "" },
      "systemctl stop clawbox-gateway.service": STOP_TIMED_OUT,
      "systemctl show clawbox-gateway.service": {
        stdout: "Job=91\nActiveState=deactivating\nSubState=stop-sigterm\nResult=success\n",
        stderr: "",
      },
    });
    const quiet = vi.spyOn(console, "warn").mockImplementation(() => {});
    const pending = resetPost();
    // The mocked client fails at once, so this is the 45 s wait and one poll;
    // a longer wait does not answer in time, and the seconds it names say so.
    await vi.advanceTimersByTimeAsync(47_000);
    const res = await pending;
    quiet.mockRestore();
    expect(res.status).toBe(500);
    const { error } = await res.json();
    expect(error).toMatch(/still stopping after \d+s.*Nothing was erased.*asked to start again/);
    expect(Number(/after (\d+)s/.exec(error)?.[1])).toBeLessThanOrEqual(47);
    expect(mockFs.rm).not.toHaveBeenCalled();
    expect(mockResetUpdateState).not.toHaveBeenCalled();
    // Unmasked, then started again: an explicit stop is not one Restart=always undoes.
    const calls = systemctlCalls();
    const unmask = calls.indexOf("/usr/bin/sudo /usr/bin/systemctl --runtime unmask clawbox-gateway.service");
    const restart = calls.indexOf("/usr/bin/sudo /usr/bin/systemctl restart clawbox-gateway.service");
    expect(unmask).toBeGreaterThan(-1);
    expect(restart).toBeGreaterThan(unmask);
  });

  it("treats a stop that settled with the unit still deactivating as still stopping", async () => {
    setupExecFileMock({
      nmcli: { stdout: "", stderr: "" },
      systemctl: { stdout: "", stderr: "" },
      "systemctl stop clawbox-gateway.service": STOP_TIMED_OUT,
      "systemctl show clawbox-gateway.service": { stdout: "Job=\nActiveState=deactivating\nSubState=stop-sigterm\nResult=success\n", stderr: "" },
    });
    const quiet = vi.spyOn(console, "warn").mockImplementation(() => {});
    const pending = resetPost();
    await vi.advanceTimersByTimeAsync(5_000);
    const res = await pending;
    quiet.mockRestore();
    expect(res.status).toBe(500);
    expect((await res.json()).error).toMatch(/still stopping.*Nothing was erased.*asked to start again/);
    expect(mockFs.rm).not.toHaveBeenCalled();
    const calls = systemctlCalls();
    expect(calls.indexOf("/usr/bin/sudo /usr/bin/systemctl restart clawbox-gateway.service"))
      .toBeGreaterThan(calls.indexOf("/usr/bin/sudo /usr/bin/systemctl --runtime unmask clawbox-gateway.service"));
  });

  // What a stop still under way leaves the restart: on hardware it is queued
  // behind the running stop, so its 5 s client is killed while systemd holds
  // it; refused outright (a start limit, a refused sudo), it comes back at once.
  it.each<[string, Error, RegExp, RegExp | null]>([
    [
      "says it was asked to start again when the restart's client waits out its deadline",
      Object.assign(new Error("Command failed: /usr/bin/sudo /usr/bin/systemctl restart clawbox-gateway.service"), {
        killed: true, signal: "SIGTERM", code: null,
      }),
      /Nothing was erased.*asked to start again/,
      null,
    ],
    [
      "says it stays stopped when systemd refused the restart outright",
      Object.assign(new Error("Job for clawbox-gateway.service failed: start request repeated too quickly"), { code: 1 }),
      /Nothing was erased.*stays stopped until the device is restarted/,
      /start again/,
    ],
  ])("%s", async (_what, restartAnswer, said, notSaid) => {
    setupExecFileMock({
      nmcli: { stdout: "", stderr: "" },
      systemctl: { stdout: "", stderr: "" },
      "systemctl stop clawbox-gateway.service": STOP_TIMED_OUT,
      "systemctl show clawbox-gateway.service": { stdout: "Job=\nActiveState=deactivating\nSubState=stop-sigterm\nResult=success\n", stderr: "" },
      "systemctl restart clawbox-gateway.service": restartAnswer,
    });
    const quiet = vi.spyOn(console, "warn").mockImplementation(() => {});
    const pending = resetPost();
    await vi.advanceTimersByTimeAsync(5_000);
    const res = await pending;
    quiet.mockRestore();
    expect(res.status).toBe(500);
    const { error } = await res.json();
    expect(error).toMatch(said);
    if (notSaid) expect(error).not.toMatch(notSaid);
    expect(systemctlCalls()).toContain("/usr/bin/sudo /usr/bin/systemctl restart clawbox-gateway.service");
    expect(mockFs.rm).not.toHaveBeenCalled();
  });

  it("does not promise a restart it could not ask for", async () => {
    // The unmask failed, so a restart would be refused as masked: the answer
    // says the assistant stays stopped instead of that it is coming back.
    setupExecFileMock({
      nmcli: { stdout: "", stderr: "" },
      systemctl: { stdout: "", stderr: "" },
      "systemctl stop clawbox-gateway.service": STOP_TIMED_OUT,
      "systemctl show clawbox-gateway.service": { stdout: "Job=\nActiveState=deactivating\nSubState=stop-sigterm\nResult=success\n", stderr: "" },
      "systemctl --runtime unmask clawbox-gateway.service": Object.assign(new Error("Command failed: unmask"), { code: 1 }),
    });
    const quiet = vi.spyOn(console, "warn").mockImplementation(() => {});
    const pending = resetPost();
    await vi.advanceTimersByTimeAsync(5_000);
    const res = await pending;
    quiet.mockRestore();
    expect(res.status).toBe(500);
    const { error } = await res.json();
    expect(error).toMatch(/Nothing was erased.*stays stopped until the device is restarted/);
    expect(error).not.toMatch(/start again/);
    expect(systemctlCalls()).not.toContain("/usr/bin/sudo /usr/bin/systemctl restart clawbox-gateway.service");
  });

  it("erases nothing when the stop ended with the gateway still running, and leaves it running", async () => {
    setupExecFileMock({
      nmcli: { stdout: "", stderr: "" },
      systemctl: { stdout: "", stderr: "" },
      "systemctl stop clawbox-gateway.service": STOP_TIMED_OUT,
      "systemctl show clawbox-gateway.service": { stdout: "Job=\nActiveState=active\nSubState=running\nResult=success\n", stderr: "" },
    });
    const quiet = vi.spyOn(console, "warn").mockImplementation(() => {});
    const pending = resetPost();
    await vi.advanceTimersByTimeAsync(20_000);
    const res = await pending;
    quiet.mockRestore();
    expect(res.status).toBe(500);
    expect((await res.json()).error).toMatch(/did not stop.*Nothing was erased/);
    expect(mockFs.rm).not.toHaveBeenCalled();
    const calls = systemctlCalls();
    expect(calls).toContain("/usr/bin/sudo /usr/bin/systemctl --runtime unmask clawbox-gateway.service");
    expect(calls).not.toContain("/usr/bin/sudo /usr/bin/systemctl restart clawbox-gateway.service");
  });

  it("asks the unit when the stop fails outright, and wipes only beside a stopped one", async () => {
    // A stop cancelled by a restart someone else queued exits 1; the unit says
    // whether the gateway is still there.
    const cancelled = Object.assign(new Error("Job for clawbox-gateway.service canceled."), { code: 1 });
    const quiet = vi.spyOn(console, "warn").mockImplementation(() => {});
    setupExecFileMock({
      nmcli: { stdout: "", stderr: "" },
      systemctl: { stdout: "", stderr: "" },
      "systemctl stop clawbox-gateway.service": cancelled,
      "systemctl show clawbox-gateway.service": { stdout: "Job=\nActiveState=activating\nSubState=start-pre\nResult=success\n", stderr: "" },
    });
    const refused = await resetPost();
    expect(refused.status).toBe(500);
    expect(mockFs.rm).not.toHaveBeenCalled();

    setupExecFileMock({
      nmcli: { stdout: "", stderr: "" },
      systemctl: { stdout: "", stderr: "" },
      "systemctl stop clawbox-gateway.service": cancelled,
      "systemctl show clawbox-gateway.service": { stdout: "Job=\nActiveState=inactive\nSubState=dead\nResult=success\n", stderr: "" },
    });
    const wiped = await resetPost();
    quiet.mockRestore();
    expect(wiped.status).toBe(200);
  });

  it("erases nothing when neither the stop nor the unit can be read", async () => {
    // systemd answered neither: the gateway may still be running, so the
    // destructive half does not start on a guess. A reboot is the way back.
    const quiet = vi.spyOn(console, "warn").mockImplementation(() => {});
    setupExecFileMock({
      nmcli: { stdout: "", stderr: "" },
      systemctl: { stdout: "", stderr: "" },
      "systemctl stop clawbox-gateway.service": Object.assign(new Error("Failed to connect to bus"), { code: 1 }),
      "systemctl show clawbox-gateway.service": Object.assign(new Error("Failed to connect to bus"), { code: 1 }),
    });
    const res = await resetPost();
    quiet.mockRestore();
    expect(res.status).toBe(500);
    expect((await res.json()).error).toMatch(/could not be confirmed stopped.*Nothing was erased/);
    expect(mockFs.rm).not.toHaveBeenCalled();
    expect(systemctlCalls()).not.toContain("/usr/bin/sudo /usr/bin/systemctl restart clawbox-gateway.service");
  });

  it("clears the session cookie in the reset response", async () => {
    const res = await resetPost();
    const setCookie = res.headers.get("set-cookie");

    expect(setCookie).toContain("clawbox_session=");
    expect(setCookie).toContain("Max-Age=0");
    expect(setCookie).toContain("Path=/");
  });

  it("resets update state", async () => {
    await resetPost();
    expect(mockResetUpdateState).toHaveBeenCalled();
  });

  it("deletes data directory contents except preserved files", async () => {
    mockFs.readdir.mockResolvedValueOnce(
      ["config.json", "oauth-state.json", "network.env"] as unknown as ReaddirResult,
    );

    await resetPost();

    // Should delete config.json and oauth-state.json but not network.env
    expect(mockFs.rm).toHaveBeenCalled();
  });

  it("handles ENOENT error for data directory gracefully", async () => {
    const enoent = new Error("ENOENT") as Error & { code: string };
    enoent.code = "ENOENT";
    mockFs.readdir.mockRejectedValueOnce(enoent);

    const res = await resetPost();
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body.success).toBe(true);
  });

  it("deletes Ollama models", async () => {
    const mockFetch = vi.fn()
      .mockResolvedValueOnce({
        ok: true,
        json: () => Promise.resolve({ models: [{ name: "llama2" }, { name: "mistral" }] }),
      })
      .mockResolvedValue({ ok: true });
    vi.stubGlobal("fetch", mockFetch);

    await resetPost();

    // Should have called delete for each model
    expect(mockFetch).toHaveBeenCalledWith(
      "http://127.0.0.1:11434/api/delete",
      expect.objectContaining({ method: "DELETE" })
    );
  });

  it("continues when Ollama is not available", async () => {
    const mockFetch = vi.fn().mockRejectedValue(new Error("Connection refused"));
    vi.stubGlobal("fetch", mockFetch);

    // The route retries the Ollama API briefly after starting the service;
    // drive those (fake-timer) sleeps so the retry loop can give up.
    const resPromise = resetPost();
    await vi.advanceTimersByTimeAsync(10_000);
    const res = await resPromise;
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body.success).toBe(true);
  });

  it("starts the Ollama service before deleting models", async () => {
    // Local AI exclusive mode routinely leaves Ollama STOPPED, and its models
    // live under /usr/share/ollama — unreachable by the home wipe. The reset
    // must start the service so the API deletes can actually run.
    //
    // Through the shared startOllamaService(), not a hand-rolled systemctl call:
    // that helper is the one place the argv is pinned to the `start
    // ollama.service` Cmnd_Spec in config/clawbox-sudoers, and it is the only
    // caller that passes `-n` and keeps the unprivileged dev fallback. The bare
    // `systemctl start ollama` this used to issue matched no sudoers rule and
    // worked only through the unscoped polkit grant. TASK-445.
    await resetPost();

    expect(vi.mocked(startOllamaService)).toHaveBeenCalled();
    const bareCall = mockExecFile.mock.calls.find(
      ([cmd, args]) => typeof cmd === "string" && cmd.endsWith("systemctl") && args?.includes("ollama"),
    );
    expect(bareCall, "the reset must not talk to systemd about ollama itself").toBeUndefined();
  });

  it("deletes WiFi connections", async () => {
    setupExecFileMock({
      nmcli: { stdout: "HomeWifi:802-11-wireless\nWorkWifi:802-11-wireless\n", stderr: "" },
      systemctl: { stdout: "", stderr: "" },
    });

    await resetPost();

    // Should have called nmcli to list and delete connections
    expect(mockExecFile).toHaveBeenCalled();
  });

  it("seeds openclaw.json with token auth", async () => {
    await resetPost();

    expect(mockFs.writeFile).toHaveBeenCalledWith(
      expect.stringContaining("openclaw.json"),
      expect.stringContaining('"mode": "token"'),
      expect.any(Object)
    );
  });

  it("schedules reboot after reset", async () => {
    await resetPost();

    // Fast-forward timers to trigger the reboot
    await vi.advanceTimersByTimeAsync(1500);

    // systemctl reboot should have been called
    expect(mockExecFile).toHaveBeenCalled();
  });

  it("admits one reset at a time, so an overlapping one can never release the seal of one still running (TASK-2446)", async () => {
    const audit = await import("@/lib/audit-log");
    // Reset A is held after it cleared and sealed the log: at the Ollama step.
    let releaseA: () => void = () => {};
    const heldA = new Promise<void>((r) => { releaseA = r; });
    vi.stubGlobal("fetch", vi.fn(async () => {
      await heldA;
      return { ok: true, json: () => Promise.resolve({ models: [] }) };
    }));
    const a = resetPost();
    await vi.waitFor(() => expect(audit.auditLogSealed()).toBe(true));
    // Reset B arrives meanwhile — one that would fail at its gate: refused
    // before it wipes anything, so it never reaches the gate that unseals.
    mockFs.readdir.mockResolvedValueOnce(["file1.json"] as unknown as ReaddirResult);
    mockFs.rm.mockRejectedValueOnce(new Error("Permission denied"));
    const b = await resetPost();
    expect(b.status).toBe(409);
    expect((await b.json()).code).toBe("reset_in_progress");
    expect(audit.auditLogSealed()).toBe(true);
    // So the log stays sealed while A runs: a late sign-in of the previous
    // owner writes nothing (src/tests/routes/login-api-audit-reset.test.ts).
    releaseA();
    expect((await a).status).toBe(200);
    expect(audit.auditLogSealed()).toBe(true);
    // A reset that went through keeps the next one out until the process ends.
    expect((await resetPost()).status).toBe(409);
  });

  it("lets the next reset start after one that failed", async () => {
    mockFs.readdir
      .mockResolvedValueOnce(["file1.json", "file2.json"] as unknown as ReaddirResult)
      .mockResolvedValue([] as unknown as ReaddirResult);
    mockFs.rm
      .mockResolvedValueOnce()
      .mockRejectedValueOnce(new Error("Permission denied"));
    expect((await resetPost()).status).toBe(500);
    mockFs.rm.mockResolvedValue();
    expect((await resetPost()).status).toBe(200);
  });

  it("ends the web server when the reboot fails, so the audit log's seal ends with the process (TASK-2446)", async () => {
    const audit = await import("@/lib/audit-log");
    setupExecFileMock({
      nmcli: { stdout: "", stderr: "" },
      systemctl: { stdout: "", stderr: "" },
      "systemctl reboot": new Error("Failed to reboot: access denied"),
    });
    const kill = vi.spyOn(process, "kill").mockImplementation(() => true);
    try {
      expect((await resetPost()).status).toBe(200);
      expect(audit.auditLogSealed()).toBe(true);
      expect(kill).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1500);
      // systemd brings clawbox-setup back (Restart=always), unsealed; every
      // request that began before the wipe ends with this process.
      expect(kill).toHaveBeenCalledWith(process.pid, "SIGTERM");
    } finally {
      kill.mockRestore();
    }
  });

  it("does not end the web server when the reboot goes through", async () => {
    const kill = vi.spyOn(process, "kill").mockImplementation(() => true);
    try {
      expect((await resetPost()).status).toBe(200);
      await vi.advanceTimersByTimeAsync(1500);
      expect(mockExecFile).toHaveBeenCalledWith("/usr/bin/sudo", ["/usr/bin/systemctl", "reboot"], expect.anything(), expect.anything());
      expect(kill).not.toHaveBeenCalled();
    } finally {
      kill.mockRestore();
    }
  });

  it("returns 500 and skips reboot on partial file-deletion failure", async () => {
    // First readdir = DATA_DIR, then OPENCLAW_DIR. Make DATA_DIR's rm reject
    // so we hit the partial-failure path; OPENCLAW_DIR returns empty so we
    // don't recurse into the retry pass.
    mockFs.readdir
      .mockResolvedValueOnce(["file1.json", "file2.json"] as unknown as ReaddirResult)
      .mockResolvedValue([] as unknown as ReaddirResult);
    mockFs.rm
      .mockResolvedValueOnce()
      .mockRejectedValueOnce(new Error("Permission denied"));

    const res = await resetPost();
    const body = await res.json();

    // No silent reboot — surface the failure so the user can retry or escalate.
    expect(res.status).toBe(500);
    expect(body.error).toContain("incomplete");
    expect(body.failures).toBeDefined();
  });

  it("leaves the audit log sealed after a reset that went through, until the process ends (TASK-2446)", async () => {
    const audit = await import("@/lib/audit-log");
    const res = await resetPost();
    expect(res.status).toBe(200);
    expect(audit.auditLogSealed()).toBe(true);
    // However long it is before the reboot actually comes.
    const now = Date.now();
    const spy = vi.spyOn(Date, "now").mockReturnValue(now + 60 * 60_000);
    try {
      expect(audit.auditLogSealed()).toBe(true);
    } finally {
      spy.mockRestore();
    }
  });

  it("releases the audit log's seal when the reset stops at its failure gate (TASK-2446)", async () => {
    const audit = await import("@/lib/audit-log");
    mockFs.readdir
      .mockResolvedValueOnce(["file1.json", "file2.json"] as unknown as ReaddirResult)
      .mockResolvedValue([] as unknown as ReaddirResult);
    mockFs.rm
      .mockResolvedValueOnce()
      .mockRejectedValueOnce(new Error("Permission denied"));
    const res = await resetPost();
    expect(res.status).toBe(500);
    expect(audit.auditLogSealed()).toBe(false);
  });

  it("returns 500 on unexpected error", async () => {
    mockResetUpdateState.mockImplementation(() => {
      throw new Error("Unexpected failure");
    });

    const res = await resetPost();
    const body = await res.json();

    expect(res.status).toBe(500);
    expect(body.error).toBe("Unexpected failure");
  });

  it("returns generic error for non-Error throws", async () => {
    mockResetUpdateState.mockImplementation(() => {
      throw "unknown error";
    });

    const res = await resetPost();
    const body = await res.json();

    expect(res.status).toBe(500);
    expect(body.error).toBe("Factory reset failed");
  });

  it("continues when WiFi cleanup fails", async () => {
    setupExecFileMock({
      nmcli: new Error("nmcli not found"),
      systemctl: { stdout: "", stderr: "" },
    });

    const res = await resetPost();
    const body = await res.json();

    // Should still succeed
    expect(res.status).toBe(200);
    expect(body.success).toBe(true);
  });

  it("continues when openclaw.json seeding fails", async () => {
    mockFs.writeFile.mockRejectedValue(new Error("Write failed"));

    const res = await resetPost();
    const body = await res.json();

    // Should still succeed (seeding is non-fatal)
    expect(res.status).toBe(200);
    expect(body.success).toBe(true);
  });

  it("on a provisioned box asks for the sticker password back, never the universal default", async () => {
    provisioned.value = true;
    try {
      await resetPost();
      const req = mockFs.writeFile.mock.calls.find(([p]) => typeof p === "string" && p.endsWith(".chpasswd-device"));
      expect(req).toBeDefined();
      expect((req![2] as { mode: number }).mode).toBe(0o600);
      expect(mockFs.writeFile.mock.calls.some(([p]) => typeof p === "string" && p.endsWith(".chpasswd-input"))).toBe(false);
      expect(JSON.stringify(mockFs.writeFile.mock.calls)).not.toContain("clawbox:clawbox");
    } finally {
      provisioned.value = false;
    }
  });

  it("resets the system password to the default 'clawbox' after wiping data", async () => {
    await resetPost();

    // chpasswd input must be `clawbox:clawbox\n` (chpasswd parses line by
    // line; a missing newline drops the entry on some impls).
    const chpasswdCall = mockFs.writeFile.mock.calls.find(
      ([p]) => typeof p === "string" && p.endsWith(".chpasswd-input"),
    );
    expect(chpasswdCall).toBeDefined();
    expect(chpasswdCall![1]).toBe("clawbox:clawbox\n");
    expect((chpasswdCall![2] as { mode: number }).mode).toBe(0o600);

    // The root step must have been started — without it, the file we just
    // wrote is just an inert text file. Through the root-owned launcher now:
    // the unprivileged systemctl call this replaced only worked because of the
    // unscoped polkit `manage-units` grant. TASK-539.
    expect(vi.mocked(startRootStep)).toHaveBeenCalledWith("chpasswd", expect.anything());
  });

  it("continues the reset when the password reset fails (non-fatal)", async () => {
    // chpasswd service failure must not strand the user on a half-reset box;
    // the wizard's CredentialsStep on first boot re-prompts and overwrites.
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    vi.mocked(startRootStep).mockRejectedValueOnce(new Error("not permitted"));

    const res = await resetPost();
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body.success).toBe(true);
    // The security regression must be loudly logged for journalctl.
    expect(errSpy).toHaveBeenCalledWith(
      expect.stringContaining("[Reset][SECURITY]"),
      expect.anything(),
    );
    errSpy.mockRestore();
  });

  it("refuses to write a chpasswd record for an unsafe username", async () => {
    // The username comes from env vars; a value with ":" or a newline would
    // inject extra entries into the colon/newline-delimited chpasswd format.
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    vi.mocked(getSystemUsername).mockReturnValueOnce("evil:root\nroot");

    const res = await resetPost();
    const body = await res.json();

    // Reset still completes (password reset is best-effort)…
    expect(res.status).toBe(200);
    expect(body.success).toBe(true);
    // …but no chpasswd input was ever written.
    const chpasswdCall = mockFs.writeFile.mock.calls.find(
      ([p]) => typeof p === "string" && p.endsWith(".chpasswd-input"),
    );
    expect(chpasswdCall).toBeUndefined();
    errSpy.mockRestore();
  });

  it("wipes previous-owner state from the home directory", async () => {
    await resetPost();

    // The security-critical set: SSH keys (authorized_keys would readmit
    // the previous owner even after the password reset), codex OAuth tokens,
    // the AI-browser profile (cookies/sessions), credential-bearing dotfiles,
    // the HuggingFace login token, and the pictures pasted into the Terminal
    // (screenshots of the previous owner's screen, pruned only by a later paste).
    for (const suffix of [".ssh", ".codex", "clawbox-browser", ".netrc", "huggingface/token", ".cache/clawbox/terminal-paste"]) {
      const call = mockFs.rm.mock.calls.find(
        ([p]) => typeof p === "string" && p.endsWith(suffix),
      );
      expect(call, `expected fs.rm for path ending '${suffix}'`).toBeDefined();
      expect(call![1]).toMatchObject({ recursive: true, force: true });
    }
  });

  /**
   * TASK-1480: the owner can point the Browser app at a browser profile of
   * their own. It holds what ClawBox's own profile holds — their cookies and
   * signed-in sessions — so a factory reset removes it as well, and the file
   * that named it. The path came from a file the owner edits by hand, so the
   * removal is guarded: inside the home, and a real Chromium profile only.
   */
  describe("a browser profile of the owner's own", () => {
    const HOME = process.env.HOME || "/home/clawbox";
    const configure = (profileDir: string) => {
      mockFs.readFile.mockImplementation((async (p: unknown) => {
        if (String(p) === process.env.CLAWBOX_BROWSER_ENV_FILE) return `CLAWBOX_BROWSER_PROFILE_DIR=${profileDir}\n`;
        throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
      }) as never);
    };
    const removed = () => mockFs.rm.mock.calls.map(([p]) => String(p));

    afterEach(() => {
      mockFs.readFile.mockRejectedValue(Object.assign(new Error("ENOENT"), { code: "ENOENT" }));
      mockFs.access.mockRejectedValue(new Error("ENOENT"));
      mockFs.realpath.mockImplementation((async (p: unknown) => String(p)) as never);
    });

    it("is wiped with ClawBox's own profile, and so is the file that named it", async () => {
      configure(`${HOME}/.config/google-chrome-debug`);
      mockFs.access.mockResolvedValue(undefined); // it has a `Local State`

      await resetPost();

      expect(removed()).toContain(`${HOME}/.config/google-chrome-debug`);
      expect(removed()).toContain(`${HOME}/.config/clawbox-browser`);
      expect(removed()).toContain(`${HOME}/.cache/clawbox/browser.env`);
    });

    it("is left alone when it is not a Chromium profile — a typo naming a whole folder", async () => {
      configure(`${HOME}/.config`);
      mockFs.access.mockRejectedValue(new Error("ENOENT")); // no `Local State`

      await resetPost();

      expect(removed()).not.toContain(`${HOME}/.config`);
      expect(removed()).toContain(`${HOME}/.config/clawbox-browser`);
    });

    it("is left alone when a symlink in its path leads outside the home", async () => {
      // `~/link/Profile`, lexically inside the home, with `link` pointing
      // at another disk: fs.rm would follow it and delete the profile there.
      configure(`${HOME}/link/Profile`);
      mockFs.realpath.mockImplementation((async (p: unknown) =>
        String(p) === `${HOME}/link/Profile` ? "/srv/elsewhere/Profile" : String(p)) as never);
      mockFs.access.mockResolvedValue(undefined);

      await resetPost();

      expect(removed().some((p) => p.includes("Profile"))).toBe(false);
      expect(removed().some((p) => p.includes("elsewhere"))).toBe(false);
    });

    it("is removed at its resolved location when a symlink in its path stays inside the home", async () => {
      configure(`${HOME}/link/Profile`);
      mockFs.realpath.mockImplementation((async (p: unknown) =>
        String(p) === `${HOME}/link/Profile` ? `${HOME}/.config/chrome-profiles/Profile` : String(p)) as never);
      mockFs.access.mockResolvedValue(undefined);

      await resetPost();

      // The directory that was checked, not the path that was written.
      expect(removed()).toContain(`${HOME}/.config/chrome-profiles/Profile`);
      expect(removed()).not.toContain(`${HOME}/link/Profile`);
    });

    it("is left alone when it cannot be resolved", async () => {
      configure(`${HOME}/.config/google-chrome-debug`);
      mockFs.realpath.mockImplementation((async (p: unknown) => {
        if (String(p) === `${HOME}/.config/google-chrome-debug`) throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
        return String(p);
      }) as never);
      mockFs.access.mockResolvedValue(undefined);

      await resetPost();

      expect(removed()).not.toContain(`${HOME}/.config/google-chrome-debug`);
      expect(removed()).toContain(`${HOME}/.config/clawbox-browser`);
    });

    it("is left alone outside the home directory", async () => {
      configure("/srv/shared-chrome");
      mockFs.access.mockResolvedValue(undefined);

      await resetPost();

      expect(removed().some((p) => p.includes("shared-chrome"))).toBe(false);
    });
  });

  it("wipes user file folders but keeps the directories", async () => {
    await resetPost();

    // Documents/Downloads/Desktop are content-wiped via readdir+rm (the
    // Files app expects the dirs to exist), not rm'd wholesale — and so are
    // ~/Projects (the coding agent's work folder) and the other XDG folders.
    for (const dir of ["Documents", "Downloads", "Desktop", "Projects", "Music", "Pictures", "Videos", "Public", "Templates"]) {
      const call = mockFs.readdir.mock.calls.find(
        ([p]) => typeof p === "string" && p.endsWith(dir),
      );
      expect(call, `expected readdir on '${dir}'`).toBeDefined();
    }
  });

  it("clears the user crontab", async () => {
    await resetPost();

    const call = mockExecFile.mock.calls.find(([cmd, args]) => cmd === "crontab" && args?.[0] === "-r");
    expect(call).toBeDefined();
  });

  it("aborts the reboot when the SSH key wipe fails", async () => {
    // A survivor in ~/.ssh means the previous owner can still get in —
    // that must surface as a failed reset, not a silent reboot.
    mockFs.rm.mockImplementation((p: unknown) =>
      typeof p === "string" && p.endsWith(".ssh")
        ? Promise.reject(new Error("EPERM"))
        : Promise.resolve(),
    );

    const res = await resetPost();
    const body = await res.json();

    expect(res.status).toBe(500);
    expect(JSON.stringify(body.failures)).toContain(".ssh");
  });

  it("scrubs the plaintext chpasswd input file if the password reset fails", async () => {
    // writeFile succeeds but the service start fails: the plaintext credential
    // must be unlinked so it isn't left readable on disk.
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    vi.mocked(startRootStep).mockRejectedValueOnce(new Error("not permitted"));

    await resetPost();
    errSpy.mockRestore();

    const unlinkInputCall = mockFs.unlink.mock.calls.find(
      ([p]) => typeof p === "string" && p.endsWith(".chpasswd-input"),
    );
    expect(unlinkInputCall).toBeDefined();
  });
});

/**
 * A factory reset on a Hermes-edition device used to brick it.
 *
 * `.hermes` was in HOME_REMOVE_PATHS as a whole directory, on the (wrong)
 * belief that it held only owner state. `~/.hermes/hermes-agent/` is the AGENT
 * INSTALL — the upstream checkout plus the Python venv that the 4-line
 * `~/.local/bin/hermes` shim execs. The shim lives outside the wipe and
 * survived it, so the box came up with a `hermes` command whose interpreter was
 * gone and clawbox-hermes-dashboard.service (Restart=always) crash-looping on
 * exit 127 forever. The same reset emptied data/, taking the 3.2 GB offline
 * Gemma GGUF with it — on a device that reboots into AP mode with no internet
 * to re-download either.
 *
 * These tests pin both exceptions, and — just as importantly — pin that
 * carving them out did not turn the wipe into a keep-list: every
 * secret-bearing sibling under ~/.hermes must still be removed.
 */
describe("POST /setup-api/setup/reset — Hermes agent + offline model survive", () => {
  let resetPost: () => Promise<Response>;
  let session: SessionFixture;
  const HOME = process.env.HOME || "/home/clawbox";
  const HERMES = `${HOME}/.hermes`;

  // What a used Hermes box actually has under ~/.hermes.
  const HERMES_ENTRIES = [
    "hermes-agent",
    "bin",
    "installs",
    "tools",
    // Upstream's install-failure marker. It suppresses the tirith download for
    // 24 h, so a reset that kept it would leave a box that IS online unable to
    // re-fetch the scanner for another day.
    ".tirith-install-failed",
    "config.yaml",
    "config.yaml.bak-20260813",
    ".env",
    "auth.json",
    "memories",
    "logs",
    "cron",
    "pairing",
    "sessions",
    "skills",
    "state.db",
    "projects.db",
  ];
  // What ~/.hermes/bin holds: the upstream tirith binary, plus a second entry
  // so the assertion below pins the WHOLE directory rather than one name — a
  // future narrowing that kept `tirith` and removed its neighbour would
  // otherwise slip through.
  const HERMES_BIN_ENTRIES = ["tirith", "future-helper"];
  // The reset preserves the agent install — the checkout, plus (from Hermes
  // v0.21.7) the venv in installs/ and the interpreter in tools/ — and the bin/
  // the scanner lives in. Everything else under ~/.hermes is previous-owner
  // state and must go.
  const KEPT_ENTRIES = ["hermes-agent", "bin", "installs", "tools"];
  const SECRET_ENTRIES = HERMES_ENTRIES.filter((e) => !KEPT_ENTRIES.includes(e));

  const rmTargets = () =>
    mockFs.rm.mock.calls.map(([p]) => p).filter((p): p is string => typeof p === "string");

  beforeEach(async () => {
    vi.resetModules();
    vi.clearAllMocks();
    vi.useFakeTimers();
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue({
      ok: true,
      json: () => Promise.resolve({ models: [] }),
    }));
    vi.stubGlobal("process", { ...process, getuid: () => 1000, getgid: () => 1000 });

    mockFs.readdir.mockImplementation(((p: string) => {
      if (p === HERMES) return Promise.resolve(HERMES_ENTRIES);
      if (p === `${HERMES}/bin`) return Promise.resolve(HERMES_BIN_ENTRIES);
      if (p === "/test/data") return Promise.resolve(["config.json", "network.env", "llamacpp", ".session-secret"]);
      // llama-server's runtime scratch sits beside the weights.
      if (p === "/test/data/llamacpp") return Promise.resolve(["models", "server.pid", "server.log"]);
      return Promise.resolve([]);
    }) as unknown as typeof fs.readdir);
    mockFs.lstat.mockResolvedValue({ isDirectory: () => true } as unknown as Awaited<ReturnType<typeof fs.lstat>>);
    mockFs.rm.mockResolvedValue();
    mockFs.mkdir.mockResolvedValue(undefined);
    mockFs.writeFile.mockResolvedValue();
    mockFs.chown.mockResolvedValue();
    mockFs.unlink.mockResolvedValue();
    mockResetUpdateState.mockReturnValue();
    setupExecFileMock({ nmcli: { stdout: "", stderr: "" }, systemctl: { stdout: "", stderr: "" } });

    session = installSessionFixture();
    // The audit log's seal lives on globalThis for the life of the process
    // (src/lib/audit-log.ts): every case starts unsealed.
    (await import("@/lib/audit-log")).unsealAuditLog();
    // So does the one-reset-at-a-time flag: a reset that went through keeps
    // it set until the process ends.
    (globalThis as unknown as Record<symbol, unknown>)[Symbol.for("clawbox.factoryReset.running")] = { running: false };
    const mod = await import("@/app/setup-api/setup/reset/route");
    // The handler requires a session, the owner's password and the typed word
    // (TASK-443), so every call in this file carries all three. The gate itself
    // is covered by `reset-confirmation.test.ts`.
    resetPost = () => mod.POST(new Request("http://localhost/setup-api/setup/reset", {
      method: "POST",
      headers: { Cookie: session.cookie, "Content-Type": "application/json" },
      body: JSON.stringify({ password: "hunter2", confirm: "RESET" }),
    }));
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.clearAllMocks();
    session.cleanup();
  });

  it("never removes ~/.hermes/hermes-agent, directly or via its parent", async () => {
    await resetPost();
    const targets = rmTargets();

    // The agent install itself.
    expect(targets).not.toContain(`${HERMES}/hermes-agent`);
    // And not by taking the whole directory out from under it — the exact
    // shape of the original defect.
    expect(targets).not.toContain(HERMES);
  });

  it("never removes ~/.hermes/bin, which holds the pre-exec shell scanner", async () => {
    // tirith is the ~33 MB upstream binary the agent runs BEFORE every shell
    // command. It is not owner state — it is an upstream release artefact —
    // and the agent only re-downloads it from a GitHub release once the box
    // has internet again. A reset box reboots into AP mode, so wiping it left
    // the agent executing shell commands with pre-exec scanning off, and
    // nothing said so.
    await resetPost();
    const targets = rmTargets();

    expect(targets).not.toContain(`${HERMES}/bin`);
    // And not by reaching into it either — the directory is kept whole, so
    // nothing inside it is enumerated or removed.
    for (const entry of HERMES_BIN_ENTRIES) {
      expect(targets, `expected ~/.hermes/bin/${entry} to survive`).not.toContain(`${HERMES}/bin/${entry}`);
    }
  });

  it("still removes every secret-bearing entry under ~/.hermes", async () => {
    await resetPost();
    const targets = rmTargets();

    for (const entry of SECRET_ENTRIES) {
      expect(targets, `expected ~/.hermes/${entry} to be removed`).toContain(`${HERMES}/${entry}`);
    }
  });

  it("removes unknown new entries under ~/.hermes by default", async () => {
    // The exception is a named allow-list of one. Anything Hermes starts
    // writing tomorrow must be wiped without a code change, or the fix quietly
    // becomes a keep-list and the next secret leaks to the next owner.
    mockFs.readdir.mockImplementation(((p: string) =>
      Promise.resolve(p === HERMES ? ["hermes-agent", "some-future-token-store"] : [])
    ) as unknown as typeof fs.readdir);

    await resetPost();

    expect(rmTargets()).toContain(`${HERMES}/some-future-token-store`);
  });

  it("keeps data/llamacpp (the offline GGUF) while wiping the rest of data/", async () => {
    await resetPost();
    const targets = rmTargets();

    expect(targets).not.toContain("/test/data/llamacpp");
    expect(targets).toContain("/test/data/config.json");
    expect(targets).toContain("/test/data/.session-secret");
    // network.env was already preserved; assert it stayed that way.
    expect(targets).not.toContain("/test/data/network.env");
  });

  it("wipes the chat transcripts, which hold the customer's own words", async () => {
    // The most sensitive thing the durable transcript introduced: whatever the
    // owner typed at the agent, and whatever was in the pictures they attached.
    // It survives a reset only if somebody ADDS it to the keep-list, which is
    // the right default — but a resold box handing its next owner the previous
    // one's conversations is the failure that matters most here, so it is
    // pinned rather than left to that default holding.
    mockFs.readdir.mockImplementation(((p: string) => {
      if (p === "/test/data") {
        return Promise.resolve(["config.json", "chat-transcripts", "chat-media", "network.env"]);
      }
      return Promise.resolve([]);
    }) as unknown as typeof fs.readdir);

    await resetPost();
    const targets = rmTargets();

    expect(targets).toContain("/test/data/chat-transcripts");
    // Staged attachments and generated pictures go with them, for the same
    // reason and by the same default.
    expect(targets).toContain("/test/data/chat-media");
  });

  it("keeps only the weights inside data/llamacpp — runtime scratch still goes", async () => {
    // The keep is for the 3.2 GB download a reset device cannot re-fetch, not
    // for the directory it happens to live in. llamacpp/ is also llama-server's
    // working directory: server.log is a log of what the previous owner asked
    // the LOCAL model, which a resold box must not carry. Keeping models/
    // rather than the subtree means that holds by construction instead of
    // depending on the current llama-server logging config.
    await resetPost();
    const targets = rmTargets();

    expect(targets).toContain("/test/data/llamacpp/server.pid");
    expect(targets).toContain("/test/data/llamacpp/server.log");
    expect(targets).not.toContain("/test/data/llamacpp/models");
  });

  it("removes anything new that appears next to the weights, by default", async () => {
    // Same property as the ~/.hermes exception: a named allow-list of one, so
    // whatever llama.cpp starts writing tomorrow is wiped without a code
    // change rather than inherited by the next owner.
    mockFs.readdir.mockImplementation(((p: string) => {
      if (p === "/test/data") return Promise.resolve(["llamacpp"]);
      if (p === "/test/data/llamacpp") return Promise.resolve(["models", "sessions.jsonl"]);
      return Promise.resolve([]);
    }) as unknown as typeof fs.readdir);

    await resetPost();

    expect(rmTargets()).toContain("/test/data/llamacpp/sessions.jsonl");
  });

  it("one undeletable entry under ~/.hermes does not stop the rest of the wipe", async () => {
    // Root-owned __pycache__ under ~/.hermes (written by a root-run `hermes
    // --version`) made `rm -rf ~/.hermes` fail as ONE call, aborting the whole
    // subtree with the agent already half deleted. Per-entry removal means one
    // EACCES is reported and the other entries still go.
    mockFs.rm.mockImplementation(((p: unknown) =>
      typeof p === "string" && p === `${HERMES}/auth.json`
        ? Promise.reject(new Error("EACCES: permission denied"))
        : Promise.resolve()) as unknown as typeof fs.rm);
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});

    const res = await resetPost();
    const body = await res.json();
    warnSpy.mockRestore();

    expect(res.status).toBe(500);
    expect(JSON.stringify(body.failures)).toContain("auth.json");
    // Everything else still got removed.
    const targets = rmTargets();
    for (const entry of SECRET_ENTRIES.filter((e) => e !== "auth.json")) {
      expect(targets, `expected ~/.hermes/${entry} to still be removed`).toContain(`${HERMES}/${entry}`);
    }
  });

  it("a failed wipe leaves the owner able to get back in", async () => {
    // The abort path does NOT reboot, and the AP only returns on reboot. So a
    // reset that failed must not have already deleted the WiFi profiles or
    // reset the login password — that would strand a WiFi-only device offline
    // with credentials the owner does not have.
    mockFs.rm.mockImplementation(((p: unknown) =>
      typeof p === "string" && p.endsWith("auth.json")
        ? Promise.reject(new Error("EACCES: permission denied"))
        : Promise.resolve()) as unknown as typeof fs.rm);
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});

    const res = await resetPost();
    warnSpy.mockRestore();

    expect(res.status).toBe(500);
    const calls = mockExecFile.mock.calls.map(([cmd, args]) => `${cmd} ${(args as string[])?.join(" ")}`);
    expect(calls.some((c) => c.includes("connection delete"))).toBe(false);
    // The password reset goes through the mocked root-step launcher, never
    // execFile — asserting on the exec transcript here would always pass.
    expect(vi.mocked(startRootStep)).not.toHaveBeenCalledWith("chpasswd", expect.anything());
    expect(calls.some((c) => c.includes("systemctl reboot"))).toBe(false);
  });
});

/**
 * What the entry-by-entry wipe does when the thing it is pointed at is NOT a
 * directory.
 *
 * `removeDirectoryContents(dir, keep)` is used wherever the reset has to keep
 * something — ~/.hermes, data/llamacpp, data/embed, Documents/Downloads/Desktop
 * — and it used to `readdir` `dir` and `rm -rf` the entries without ever asking
 * what `dir` was. Both halves of that are reachable by a previous owner with a
 * shell, which is the adversary the whole keep-list is written against (the
 * Terminal app, or SSH before the key wipe):
 *
 *   1. `rm -rf ~/.hermes && ln -s /home/clawbox ~/.hermes` made the next
 *      owner's factory reset readdir the LINK TARGET and delete every entry in
 *      it that is not a keep-list name — the ClawBox checkout, the running web
 *      server, `.bun`, `.local/bin`, the `~/.cache/huggingface` voice models.
 *      Pressing Factory reset would have cost a reflash.
 *   2. A plain FILE where a directory is expected made `readdir` raise ENOTDIR,
 *      which the helper rethrew and `wipeHomeUserState` did not catch — so the
 *      reset answered 500 AFTER data/, ~/.openclaw, ~/.clawkeep and the home
 *      paths were gone and BEFORE the password reset, the WiFi clear and the
 *      reboot. Every retry failed at the same place: the box is unusable and
 *      un-resettable without a shell.
 *
 * One `lstat` closes both, for all four call-site families — but the two cases
 * do not end the same way, and the difference is the point of these tests. A
 * plain file hid nothing, so removing it finishes the job and the reset
 * completes. A SYMLINK hid everything: its target still holds what the wipe was
 * sent to erase, so the link is removed (never its target) and the path is
 * REPORTED, which takes the reset down its own abort path — no WiFi clear, no
 * password reset, no reboot, the owner told what was not erased. A reset that
 * answered "complete" over a ~/Documents still full of the previous owner's
 * files, browsable in the Files app, would be the worse defect of the two.
 */
describe("POST /setup-api/setup/reset — a non-directory where a directory belongs", () => {
  let resetPost: () => Promise<Response>;
  let session: SessionFixture;
  const HOME = process.env.HOME || "/home/clawbox";
  const HERMES = `${HOME}/.hermes`;

  const rmTargets = () =>
    mockFs.rm.mock.calls.map(([p]) => p).filter((p): p is string => typeof p === "string");

  /** Everything a readdir of the LINK TARGET would have offered up for deletion. */
  const LINK_TARGET_ENTRIES = ["clawbox", ".bun", ".local", ".cache", "Documents"];

  /** lstat that reports every path as a directory except `notADir`. */
  function lstatExcept(notADir: string, kind: "symlink" | "file") {
    mockFs.lstat.mockImplementation(((p: string) =>
      Promise.resolve({
        isDirectory: () => p !== notADir,
        isSymbolicLink: () => p === notADir && kind === "symlink",
      })) as unknown as typeof fs.lstat);
  }

  beforeEach(async () => {
    vi.resetModules();
    vi.clearAllMocks();
    vi.useFakeTimers();
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue({
      ok: true,
      json: () => Promise.resolve({ models: [] }),
    }));
    vi.stubGlobal("process", { ...process, getuid: () => 1000, getgid: () => 1000 });

    mockFs.lstat.mockResolvedValue({
      isDirectory: () => true,
      isSymbolicLink: () => false,
    } as unknown as Awaited<ReturnType<typeof fs.lstat>>);
    mockFs.readdir.mockResolvedValue([] as unknown as ReaddirResult);
    mockFs.rm.mockResolvedValue();
    mockFs.mkdir.mockResolvedValue(undefined);
    mockFs.writeFile.mockResolvedValue();
    mockFs.chown.mockResolvedValue();
    mockFs.unlink.mockResolvedValue();
    mockResetUpdateState.mockReturnValue();
    setupExecFileMock({ nmcli: { stdout: "", stderr: "" }, systemctl: { stdout: "", stderr: "" } });

    session = installSessionFixture();
    // The audit log's seal lives on globalThis for the life of the process
    // (src/lib/audit-log.ts): every case starts unsealed.
    (await import("@/lib/audit-log")).unsealAuditLog();
    // So does the one-reset-at-a-time flag: a reset that went through keeps
    // it set until the process ends.
    (globalThis as unknown as Record<symbol, unknown>)[Symbol.for("clawbox.factoryReset.running")] = { running: false };
    const mod = await import("@/app/setup-api/setup/reset/route");
    resetPost = () => mod.POST(new Request("http://localhost/setup-api/setup/reset", {
      method: "POST",
      headers: { Cookie: session.cookie, "Content-Type": "application/json" },
      body: JSON.stringify({ password: "hunter2", confirm: "RESET" }),
    }));
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.clearAllMocks();
    session.cleanup();
  });

  it("removes a symlink planted at ~/.hermes instead of deleting through it", async () => {
    lstatExcept(HERMES, "symlink");
    // What the link points at. If anything readdirs the link, these are what it
    // hands to `rm -rf`.
    mockFs.readdir.mockImplementation(((p: string) =>
      Promise.resolve(p === HERMES ? LINK_TARGET_ENTRIES : [])) as unknown as typeof fs.readdir);
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});

    const res = await resetPost();
    const body = await res.json();
    const targets = rmTargets();
    warnSpy.mockRestore();

    // The link itself goes…
    expect(targets).toContain(HERMES);
    // …and nothing inside the target it pointed at.
    for (const entry of LINK_TARGET_ENTRIES) {
      expect(targets, `factory reset deleted through the ~/.hermes symlink into ${entry}`)
        .not.toContain(`${HERMES}/${entry}`);
    }
    // And the reset does not claim to have erased what is still at the target.
    expect(res.status).toBe(500);
    expect(JSON.stringify(body.failures)).toContain(HERMES);
    expect(JSON.stringify(body.failures)).toContain("symlink");
  });

  it("leaves the box reachable when it reports a redirected directory", async () => {
    // The abort path, and why the symlink case takes it: the AP only comes back
    // on a reboot, so a reset that already cleared the WiFi and reset the login
    // password without rebooting would strand a WiFi-only box.
    lstatExcept(HERMES, "symlink");
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});

    const res = await resetPost();
    await vi.advanceTimersByTimeAsync(2_000);
    warnSpy.mockRestore();

    expect(res.status).toBe(500);
    const commands = mockExecFile.mock.calls.map(([cmd, args]) => `${cmd} ${(args ?? []).join(" ")}`);
    expect(commands.some((c) => c.startsWith("nmcli connection delete"))).toBe(false);
    expect(commands.some((c) => c.includes("reboot"))).toBe(false);
    expect(vi.mocked(startRootStep).mock.calls.map(([step]) => step)).not.toContain("chpasswd");
  });

  it("finishes the reset when a plain file sits where ~/.hermes should be", async () => {
    lstatExcept(HERMES, "file");
    // readdir on a file is ENOTDIR — the error that used to abort the whole
    // reset half-way through, on every retry. Nothing reads it now, and a plain
    // file hid no directory of owner state, so the reset completes.
    mockFs.readdir.mockImplementation(((p: string) => {
      if (p === HERMES) {
        const err = new Error("ENOTDIR: not a directory") as Error & { code: string };
        err.code = "ENOTDIR";
        return Promise.reject(err);
      }
      return Promise.resolve([]);
    }) as unknown as typeof fs.readdir);

    const res = await resetPost();
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body.success).toBe(true);
    expect(rmTargets()).toContain(HERMES);

    // And it really did get all the way to the end: the reboot is armed only
    // after the password reset and the WiFi clear.
    await vi.advanceTimersByTimeAsync(1_000);
    const reboot = mockExecFile.mock.calls.find(
      ([cmd, args]) => cmd === "/usr/bin/sudo" && args?.join(" ").includes("reboot"),
    );
    expect(reboot, "the reset never reached the reboot").toBeDefined();
  });

  it("reports a non-directory it cannot remove instead of aborting the whole reset", async () => {
    // A previous owner had the sudo password, so the thing in the way can be
    // undeletable: a bind mount over the file (EBUSY), `chattr +i` (EPERM), a
    // read-only mount. A throw here would land in the handler's outer catch —
    // the same half-wiped, un-resettable box, one errno over.
    lstatExcept(HERMES, "file");
    mockFs.rm.mockImplementation(((p: unknown) =>
      p === HERMES
        ? Promise.reject(new Error("EACCES: permission denied"))
        : Promise.resolve()) as unknown as typeof fs.rm);
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});

    const res = await resetPost();
    const body = await res.json();
    warnSpy.mockRestore();

    expect(res.status).toBe(500);
    // Reported through the failure list, with the path — not as a bare
    // "Factory reset failed" from the outer catch.
    expect(body.error).toContain("incomplete");
    expect(JSON.stringify(body.failures)).toContain(HERMES);
    // …and the rest of the wipe still ran: ~/.ssh went before the report.
    expect(rmTargets()).toContain(`${HOME}/.ssh`);
  });

  it("does not readdir the top of data/ through a symlink either", async () => {
    // Same shape one directory over: DATA_DIR is wiped by a readdir + rm pass
    // of its own, and a link planted there points the same rm -rf at whatever
    // it names.
    lstatExcept("/test/data", "symlink");
    mockFs.readdir.mockImplementation(((p: string) =>
      Promise.resolve(p === "/test/data" ? LINK_TARGET_ENTRIES : [])) as unknown as typeof fs.readdir);
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});

    const res = await resetPost();
    const body = await res.json();
    const targets = rmTargets();
    warnSpy.mockRestore();

    expect(targets).toContain("/test/data");
    for (const entry of LINK_TARGET_ENTRIES) {
      expect(targets, `factory reset deleted through the data/ symlink into ${entry}`)
        .not.toContain(`/test/data/${entry}`);
    }
    expect(res.status).toBe(500);
    expect(JSON.stringify(body.failures)).toContain("/test/data");
  });

  /**
   * The one assumption the whole guard rests on, checked against the real
   * filesystem rather than a mock: every case above passes `fs.rm` a path and
   * asserts the STRING, so they would all pass just as happily on a runtime
   * where `rm -rf <link>` erased the target.
   */
  it("fs.rm removes a symlink itself, never what it points at", async () => {
    const realFs = await vi.importActual<typeof import("fs/promises")>("fs/promises");
    const os = await vi.importActual<typeof import("os")>("os");
    const nodePath = await vi.importActual<typeof import("path")>("path");
    const tmp = await realFs.mkdtemp(nodePath.join(os.tmpdir(), "clawbox-reset-link-"));
    try {
      const target = nodePath.join(tmp, "target");
      await realFs.mkdir(target);
      await realFs.writeFile(nodePath.join(target, "keepme.txt"), "previous owner\n");
      const link = nodePath.join(tmp, "link");
      await realFs.symlink(target, link);

      await realFs.rm(link, { recursive: true, force: true });

      await expect(realFs.lstat(link)).rejects.toThrow();
      expect((await realFs.readdir(target))).toEqual(["keepme.txt"]);
    } finally {
      await realFs.rm(tmp, { recursive: true, force: true });
    }
  });
});

/**
 * The owner's files outside the folders the reset used to know about.
 *
 * Reproduced on a device: a factory reset emptied Documents, Downloads,
 * Desktop, ~/.openclaw and data/, but the previous owner's code in ~/Projects
 * (the coding agent's work folder) and a loose ~/notes.txt were still there for
 * the next owner, and so were Music, Pictures, Videos, Public and Templates.
 *
 * These run the real handler over a scratch home on the REAL filesystem, so
 * what they check is what is left on disk rather than which strings reached a
 * mocked `fs.rm`. Every path outside that home — data/, ~/.openclaw — stays
 * mocked exactly as in the cases above.
 */
describe("POST /setup-api/setup/reset — ~/Projects and loose files in the home root", () => {
  let resetPost: () => Promise<Response>;
  let session: SessionFixture;
  let realFs: typeof import("fs/promises");
  let nodePath: typeof import("path");
  let home: string;

  const at = (rel: string) => nodePath.join(home, rel);
  const inHome = (p: unknown) => typeof p === "string" && (p === home || p.startsWith(`${home}/`));
  const exists =(rel: string) => realFs.lstat(at(rel)).then(() => true, () => false);
  async function plant(rel: string, content = "previous owner\n") {
    await realFs.mkdir(nodePath.dirname(at(rel)), { recursive: true });
    await realFs.writeFile(at(rel), content);
  }

  // The shell and session dotfiles the box itself needs.
  const KEPT_DOTFILES = [".bashrc", ".profile", ".bash_logout", ".xsessionrc", ".sudo_as_admin_successful"];

  beforeEach(async () => {
    vi.resetModules();
    vi.clearAllMocks();
    vi.useFakeTimers();
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue({
      ok: true,
      json: () => Promise.resolve({ models: [] }),
    }));

    realFs = await vi.importActual<typeof import("fs/promises")>("fs/promises");
    nodePath = await vi.importActual<typeof import("path")>("path");
    const os = await vi.importActual<typeof import("os")>("os");
    home = await realFs.mkdtemp(nodePath.join(os.tmpdir(), "clawbox-reset-home-"));
    // Read when the route module loads, which is below.
    vi.stubEnv("HOME", home);
    vi.stubGlobal("process", { ...process, getuid: () => 1000, getgid: () => 1000 });

    mockFs.lstat.mockImplementation(((p: string) =>
      inHome(p)
        ? realFs.lstat(p)
        : Promise.resolve({ isDirectory: () => true, isSymbolicLink: () => false })) as unknown as typeof fs.lstat);
    mockFs.readdir.mockImplementation(((p: string, opts?: object) =>
      inHome(p) ? realFs.readdir(p, opts as never) : Promise.resolve([])) as unknown as typeof fs.readdir);
    mockFs.rm.mockImplementation(((p: string, opts?: object) =>
      inHome(p) ? realFs.rm(p, opts) : Promise.resolve()) as unknown as typeof fs.rm);
    mockFs.mkdir.mockResolvedValue(undefined);
    mockFs.writeFile.mockResolvedValue();
    mockFs.chown.mockResolvedValue();
    mockFs.unlink.mockResolvedValue();
    mockResetUpdateState.mockReturnValue();
    setupExecFileMock({ nmcli: { stdout: "", stderr: "" }, systemctl: { stdout: "", stderr: "" } });

    session = installSessionFixture();
    // The audit log's seal lives on globalThis for the life of the process
    // (src/lib/audit-log.ts): every case starts unsealed.
    (await import("@/lib/audit-log")).unsealAuditLog();
    // So does the one-reset-at-a-time flag: a reset that went through keeps
    // it set until the process ends.
    (globalThis as unknown as Record<symbol, unknown>)[Symbol.for("clawbox.factoryReset.running")] = { running: false };
    const mod = await import("@/app/setup-api/setup/reset/route");
    resetPost = () => mod.POST(new Request("http://localhost/setup-api/setup/reset", {
      method: "POST",
      headers: { Cookie: session.cookie, "Content-Type": "application/json" },
      body: JSON.stringify({ password: "hunter2", confirm: "RESET" }),
    }));
  });

  afterEach(async () => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    vi.clearAllMocks();
    session.cleanup();
    await realFs.rm(home, { recursive: true, force: true });
  });

  it("empties ~/Projects and the other user folders, and keeps the folders", async () => {
    await plant("Projects/my-app/src/index.ts", "export const secret = 'previous owner';\n");
    await plant("Projects/my-app/.git/config");
    await plant("Projects/scratch.py");
    for (const dir of ["Music", "Pictures", "Videos", "Public", "Templates"]) {
      await plant(`${dir}/from-the-previous-owner`);
    }

    const res = await resetPost();

    expect(res.status).toBe(200);
    expect(await exists("Projects/my-app/src/index.ts")).toBe(false);
    for (const dir of ["Projects", "Music", "Pictures", "Videos", "Public", "Templates"]) {
      expect(await realFs.readdir(at(dir)), `expected ~/${dir} to be emptied`).toEqual([]);
      expect((await realFs.lstat(at(dir))).isDirectory(), `expected ~/${dir} itself to stay`).toBe(true);
    }
  });

  it("removes loose files in the home root, but not the box's dotfiles or any directory", async () => {
    await plant("notes.txt");
    // Remove-by-default: an unlisted dotfile goes too, not just visible files.
    await plant(".some-future-token");
    for (const dotfile of KEPT_DOTFILES) await plant(dotfile, `# ${dotfile} as flashed\n`);
    // What the box runs on, and must come back up with.
    const SYSTEM_FILES = [
      "clawbox/package.json",
      "llama.cpp/build/bin/llama-server",
      ".npm-global/bin/openclaw",
      ".bun/bin/bun",
      ".local/bin/hermes",
      ".cache/huggingface/hub/whisper.bin",
    ];
    for (const rel of SYSTEM_FILES) await plant(rel);
    // A link in the home root is left as it is, and so is what it points at.
    const elsewhere = `${home}-elsewhere`;
    await realFs.mkdir(elsewhere);
    await realFs.writeFile(nodePath.join(elsewhere, "keepme.txt"), "not in the home\n");
    await realFs.symlink(elsewhere, at("linked-folder"));

    try {
      const res = await resetPost();

      expect(res.status).toBe(200);
      expect(await exists("notes.txt"), "a loose file in the home root survived the reset").toBe(false);
      expect(await exists(".some-future-token")).toBe(false);
      for (const dotfile of KEPT_DOTFILES) {
        expect(await realFs.readFile(at(dotfile), "utf8"), `expected ~/${dotfile} to survive`)
          .toBe(`# ${dotfile} as flashed\n`);
      }
      for (const rel of SYSTEM_FILES) {
        expect(await exists(rel), `expected ~/${rel} to survive`).toBe(true);
      }
      expect((await realFs.lstat(at("linked-folder"))).isSymbolicLink()).toBe(true);
      expect(await realFs.readdir(elsewhere)).toEqual(["keepme.txt"]);
    } finally {
      await realFs.rm(elsewhere, { recursive: true, force: true });
    }
  });

  it("reports a loose file it cannot remove and leaves the box reachable", async () => {
    await plant("notes.txt");
    mockFs.rm.mockImplementation(((p: string, opts?: object) =>
      p === at("notes.txt")
        ? Promise.reject(new Error("EACCES: permission denied"))
        : inHome(p) ? realFs.rm(p, opts) : Promise.resolve()) as unknown as typeof fs.rm);
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});

    const res = await resetPost();
    const body = await res.json();
    await vi.advanceTimersByTimeAsync(2_000);
    warnSpy.mockRestore();

    expect(res.status).toBe(500);
    expect(JSON.stringify(body.failures)).toContain("notes.txt");
    const commands = mockExecFile.mock.calls.map(([cmd, args]) => `${cmd} ${(args ?? []).join(" ")}`);
    expect(commands.some((c) => c.includes("reboot"))).toBe(false);
  });
});
