import fs from "fs/promises";
import os from "os";
import path from "path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { startRootStep } from "@/lib/root-step-runner";

const TEST_ROOT = path.join(os.tmpdir(), `clawbox-hostname-tests-${process.pid}-${Date.now()}`);
const HOSTNAME_ENV_PATH = path.join(TEST_ROOT, "data", "hostname.env");

const execFileMock = vi.fn();
const setControlUiAllowedOriginsMock = vi.fn();
const restartGatewayMock = vi.fn();
const gatewayStartPhaseMock = vi.fn();
const waitForGatewayStartMock = vi.fn();
const gatewayStartBudgetMock = vi.fn();
const getMock = vi.fn();
const setMock = vi.fn();

vi.mock("@/lib/root-step-runner", () => ({
  ROOT_STEP_LAUNCHER: "/usr/local/libexec/clawbox/clawbox-run-root-step.sh",
  startRootStep: vi.fn(async () => {}),
}));

vi.mock("child_process", () => ({
  execFile: (
    cmd: string,
    args: string[],
    cb: (err: Error | null, out: { stdout: string; stderr: string }) => void,
  ) => {
    const result = execFileMock(cmd, args);
    if (result?.error) cb(result.error, { stdout: "", stderr: "" });
    else cb(null, { stdout: result?.stdout ?? "", stderr: "" });
  },
}));
// `gatewayIsAbsent` decides whether the OpenClaw allowed-origins write happens
// at all. Default false so these cases keep exercising the OpenClaw path they
// were written for; the Hermes case below flips it.
const gatewayIsAbsentMock = vi.fn(() => false);
vi.mock("@/lib/openclaw-config", () => ({
  setControlUiAllowedOrigins: setControlUiAllowedOriginsMock,
  restartGateway: restartGatewayMock,
  gatewayIsAbsent: gatewayIsAbsentMock,
  gatewayReadyWaitMs: () => 1_000,
}));
// Whether the gateway is starting, read without spawning anything on a box; a
// test host's own gateway must not decide which branch these cases take.
vi.mock("@/lib/gateway-start-guard", () => ({
  GATEWAY_STOP_SETTLE_MS: 20_000,
  gatewayStartBudgetMs: gatewayStartBudgetMock,
  gatewayStartPhase: gatewayStartPhaseMock,
  waitForGatewayStartBeforeStop: waitForGatewayStartMock,
}));
// What a restart is followed by once the answer has gone: never a real socket here.
vi.mock("@/lib/openclaw-gateway-ws", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/openclaw-gateway-ws")>()),
  waitForGatewayRpcReady: vi.fn(async () => true),
}));
vi.mock("@/lib/config-store", () => ({
  get: getMock,
  set: setMock,
}));

beforeAll(async () => {
  process.env.CLAWBOX_ROOT = TEST_ROOT;
  await fs.mkdir(path.dirname(HOSTNAME_ENV_PATH), { recursive: true });
});

afterAll(async () => {
  delete process.env.CLAWBOX_ROOT;
  await fs.rm(TEST_ROOT, { recursive: true, force: true });
});

beforeEach(() => {
  execFileMock.mockReset();
  setControlUiAllowedOriginsMock.mockReset().mockResolvedValue(undefined);
  restartGatewayMock.mockReset().mockResolvedValue(undefined);
  getMock.mockReset();
  setMock.mockReset().mockResolvedValue(undefined);
  // Reset like the rest. `mockReturnValue` outlives the test that set it, so
  // without this the gateway-absent case below would silently make every test
  // added after it run on the Hermes branch.
  gatewayIsAbsentMock.mockReset().mockReturnValue(false);
  gatewayStartPhaseMock.mockReset().mockResolvedValue("idle");
  waitForGatewayStartMock.mockReset().mockResolvedValue("settled");
  gatewayStartBudgetMock.mockReset().mockResolvedValue(600_000);
});

afterEach(async () => {
  await fs.rm(HOSTNAME_ENV_PATH, { force: true });
});

describe("/setup-api/system/hostname GET", () => {
  it("returns the configured hostname when set", async () => {
    getMock.mockResolvedValue("livingroom");
    const mod = await import("@/app/setup-api/system/hostname/route");
    const res = await mod.GET();
    const body = await res.json();
    expect(body.hostname).toBe("livingroom");
    expect(body.fqdn).toBe("livingroom.local");
  });

  it("falls back to os.hostname() when nothing is configured", async () => {
    getMock.mockResolvedValue(undefined);
    const mod = await import("@/app/setup-api/system/hostname/route");
    const res = await mod.GET();
    const body = await res.json();
    expect(body.hostname).toBeTruthy();
    expect(body.default).toBe("clawbox");
  });
});

describe("/setup-api/system/hostname POST", () => {
  function makeRequest(body: unknown): Request {
    return new Request("http://localhost/setup-api/system/hostname", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: typeof body === "string" ? body : JSON.stringify(body),
    });
  }

  it("rejects invalid JSON", async () => {
    const mod = await import("@/app/setup-api/system/hostname/route");
    const res = await mod.POST(makeRequest("not-json"));
    expect(res.status).toBe(400);
  });

  it("rejects names with invalid characters", async () => {
    const mod = await import("@/app/setup-api/system/hostname/route");
    const res = await mod.POST(makeRequest({ hostname: "Has Space" }));
    expect(res.status).toBe(400);
  });

  it("rejects names that start with a hyphen", async () => {
    const mod = await import("@/app/setup-api/system/hostname/route");
    const res = await mod.POST(makeRequest({ hostname: "-bad" }));
    expect(res.status).toBe(400);
  });

  it("rejects names longer than 63 characters", async () => {
    const mod = await import("@/app/setup-api/system/hostname/route");
    const res = await mod.POST(
      makeRequest({ hostname: "a".repeat(64) }),
    );
    expect(res.status).toBe(400);
  });

  it("strips a trailing .local and lowercases", async () => {
    execFileMock.mockReturnValue({ stdout: "" });
    const mod = await import("@/app/setup-api/system/hostname/route");
    const res = await mod.POST(makeRequest({ hostname: "Kitchen.local" }));
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.hostname).toBe("kitchen");
    expect(setMock).toHaveBeenCalledWith("hostname", "kitchen");
  });

  it("writes the hostname.env file with the new name", async () => {
    execFileMock.mockReturnValue({ stdout: "" });
    const mod = await import("@/app/setup-api/system/hostname/route");
    await mod.POST(makeRequest({ hostname: "writable" }));
    const envContents = await fs.readFile(HOSTNAME_ENV_PATH, "utf-8");
    expect(envContents).toBe("HOSTNAME=writable\n");
  });

  it("returns success with fqdn when systemd command succeeds", async () => {
    execFileMock.mockReturnValue({ stdout: "" });
    const mod = await import("@/app/setup-api/system/hostname/route");
    const res = await mod.POST(makeRequest({ hostname: "happy" }));
    const body = await res.json();
    expect(body.success).toBe(true);
    expect(body.fqdn).toBe("happy.local");
  });

  it("returns 500 when the root step fails (but persists state)", async () => {
    execFileMock.mockReturnValue({ stdout: "" });
    vi.mocked(startRootStep).mockRejectedValueOnce(new Error("Failed to start unit"));
    const mod = await import("@/app/setup-api/system/hostname/route");
    const res = await mod.POST(makeRequest({ hostname: "stillpersisted" }));
    expect(res.status).toBe(500);
    const body = await res.json();
    expect(body.hostname).toBe("stillpersisted");
    // Even on the systemd failure, the config write should have happened.
    expect(setMock).toHaveBeenCalledWith("hostname", "stillpersisted");
  });

  it("still applies the hostname when the gateway leg fails, and says so", async () => {
    // The rename proceeds — it never depended on the gateway — but the answer
    // stops calling itself a plain success: the control UI keeps the old
    // allowed-origins list until the gateway is serving again, so the body
    // carries `gatewayRestarted: false` and the status says which half failed.
    execFileMock.mockReturnValue({ stdout: "" });
    setControlUiAllowedOriginsMock.mockRejectedValue(new Error("config locked"));
    const mod = await import("@/app/setup-api/system/hostname/route");
    const res = await mod.POST(makeRequest({ hostname: "gracedeg" }));
    const body = await res.json();

    expect(res.status).toBe(502);
    expect(body).toMatchObject({ success: true, hostname: "gracedeg", gatewayRestarted: false });
    expect(typeof body.warning).toBe("string");
    // The rename itself still ran: this must never become a false failure.
    expect(setMock).toHaveBeenCalledWith("hostname", "gracedeg");
    expect(vi.mocked(startRootStep)).toHaveBeenCalledWith("set_hostname");
  });

  it("names the restart, not the origins write, when the restart is the half that failed", async () => {
    execFileMock.mockReturnValue({ stdout: "" });
    setControlUiAllowedOriginsMock.mockResolvedValue(undefined);
    restartGatewayMock.mockRejectedValue(new Error("Unit is masked"));
    const mod = await import("@/app/setup-api/system/hostname/route");
    const res = await mod.POST(makeRequest({ hostname: "maskedgw" }));
    const body = await res.json();

    expect(res.status).toBe(502);
    expect(body).toMatchObject({ success: true, gatewayRestarted: false });
    expect(body.warning).toMatch(/gateway could not be restarted/i);
    expect(vi.mocked(startRootStep)).toHaveBeenCalledWith("set_hostname");
  });

  it("does not bounce the gateway when the origin list was never written", async () => {
    // A restart onto the config it already has costs the owner an outage and
    // tells them nothing — and the warning must blame the write, not the
    // gateway that was never asked to do anything.
    execFileMock.mockReturnValue({ stdout: "" });
    setControlUiAllowedOriginsMock.mockRejectedValue(new Error("config locked"));
    const mod = await import("@/app/setup-api/system/hostname/route");
    const body = await (await mod.POST(makeRequest({ hostname: "nowrite" }))).json();

    expect(restartGatewayMock).not.toHaveBeenCalled();
    expect(body.warning).toMatch(/allowed-origin list/i);
  });

  it("does not spend the readiness budget on a rename that reboots the box", async () => {
    // The caller's next act is POST /setup-api/system/power, and the reboot
    // restarts the gateway anyway. Waiting here would only delay it.
    execFileMock.mockReturnValue({ stdout: "" });
    setControlUiAllowedOriginsMock.mockResolvedValue(undefined);
    const mod = await import("@/app/setup-api/system/hostname/route");
    await mod.POST(makeRequest({ hostname: "nowait" }));

    expect(restartGatewayMock).toHaveBeenCalledWith({ awaitReady: false });
  });

  it("answers once the restart is taken, not when a slow or hung stop of the gateway is over", async () => {
    // TASK-3533: a fresh box's gateway stopped inside its own start-up hung
    // its stop, and the wizard sat on "Saving the device name…" for 90 s.
    const realSetTimeout = globalThis.setTimeout;
    const realTick = () => new Promise((resolve) => realSetTimeout(resolve, 5));
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      execFileMock.mockReturnValue({ stdout: "" });
      getMock.mockResolvedValue("clawbox");
      setControlUiAllowedOriginsMock.mockResolvedValue(true);
      restartGatewayMock.mockReturnValue(new Promise(() => {}));
      const mod = await import("@/app/setup-api/system/hostname/route");
      const answer = mod.POST(makeRequest({ hostname: "kitchen" }));
      let answered = false;
      void answer.then(() => { answered = true; }, () => { answered = true; });
      // The writes before the restart are real I/O: waited for in real time.
      for (let i = 0; i < 400 && restartGatewayMock.mock.calls.length === 0; i++) await realTick();
      expect(restartGatewayMock).toHaveBeenCalledTimes(1);
      // The restart's stop never ends; the request may wait out the refusal window only.
      await vi.advanceTimersByTimeAsync(5_000);
      for (let i = 0; i < 400 && !answered; i++) await realTick();
      expect(answered).toBe(true);
      const res = await answer;
      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({ success: true, hostname: "kitchen", changed: true, gatewayRestarted: true });
      expect(vi.mocked(startRootStep)).toHaveBeenCalledWith("set_hostname");
    } finally {
      vi.useRealTimers();
    }
  });

  describe("a restart still in flight when the early answer goes", () => {
    const realSetTimeout = globalThis.setTimeout;
    const realTick = () => new Promise((resolve) => realSetTimeout(resolve, 5));

    // `restartGateway` as the real one counts itself in flight until its call is over; here that call never ends.
    async function postWithPendingRestart(between: () => Promise<void>) {
      const { markGatewayRestartBegun } = await import("@/lib/gateway-restart-tracker");
      const overs: Array<() => void> = [];
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      try {
        execFileMock.mockReturnValue({ stdout: "" });
        getMock.mockResolvedValue("clawbox");
        setControlUiAllowedOriginsMock.mockResolvedValue(true);
        restartGatewayMock.mockImplementation(() => { overs.push(markGatewayRestartBegun()); return new Promise(() => {}); });
        const mod = await import("@/app/setup-api/system/hostname/route");
        const answer = mod.POST(makeRequest({ hostname: "kitchen" }));
        let answered = false;
        void answer.then(() => { answered = true; }, () => { answered = true; });
        for (let i = 0; i < 400 && restartGatewayMock.mock.calls.length === 0; i++) await realTick();
        await between();
        for (let i = 0; i < 400 && !answered; i++) await realTick();
        return await answer;
      } finally {
        vi.useRealTimers();
        for (const over of overs) over();
      }
    }

    it("does not report a restart still held behind another window as done", async () => {
      const { holdGatewayRestarts } = await import("@/lib/gateway-restart-tracker");
      const release = holdGatewayRestarts();
      try {
        const res = await postWithPendingRestart(async () => { await vi.advanceTimersByTimeAsync(5_000); });
        expect(res.status).toBe(200);
        expect(await res.json()).toMatchObject({ success: true, hostname: "kitchen", changed: true, gatewayRestarted: false });
      } finally {
        release();
      }
    });

    it("does not report it as done when the hold ends just before the answer but the restart is not handed over yet", async () => {
      const { holdGatewayRestarts } = await import("@/lib/gateway-restart-tracker");
      const release = holdGatewayRestarts();
      const res = await postWithPendingRestart(async () => {
        await vi.advanceTimersByTimeAsync(4_000);
        release();
        await vi.advanceTimersByTimeAsync(1_000);
      });
      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({ success: true, hostname: "kitchen", changed: true, gatewayRestarted: false });
    });
  });

  // TASK-3533 round 2: on a fresh box the gateway's first start held the
  // origins write for 52 s and then refused it (its pre-start had rewritten
  // the file), and the wizard waited all of it for a 502.
  describe("while the gateway is starting", () => {
    const realTick = () => new Promise((resolve) => setTimeout(resolve, 5));

    async function postWhileStarting(hostname: string) {
      execFileMock.mockReturnValue({ stdout: "" });
      getMock.mockResolvedValue("clawbox");
      // What a starting gateway does to a write: holds it.
      setControlUiAllowedOriginsMock.mockReturnValue(new Promise(() => {}));
      let settleStart!: () => void;
      waitForGatewayStartMock.mockReturnValue(new Promise((resolve) => { settleStart = () => resolve("settled"); }));
      const mod = await import("@/app/setup-api/system/hostname/route");
      const answer = mod.POST(makeRequest({ hostname }));
      let answered = false;
      void answer.then(() => { answered = true; }, () => { answered = true; });
      for (let i = 0; i < 400 && !answered; i++) await realTick();
      expect(answered).toBe(true);
      return { res: await answer, settleStart };
    }

    it("answers at once, and restarts the gateway once its pre-start and start are over; its pre-start writes the name", async () => {
      // The route's look, then the background wait: still in its pre-start, then starting.
      gatewayStartPhaseMock.mockResolvedValueOnce("pre-start").mockResolvedValueOnce("pre-start").mockResolvedValue("starting");
      const { res, settleStart } = await postWhileStarting("kitchen");
      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({ success: true, hostname: "kitchen", changed: true, gatewayRestarted: false });
      expect(setMock).toHaveBeenCalledWith("hostname", "kitchen");
      expect(vi.mocked(startRootStep)).toHaveBeenCalledWith("set_hostname");
      expect(setControlUiAllowedOriginsMock).not.toHaveBeenCalled();
      // Not inside the pre-start: the start's own wait begins only after it.
      expect(waitForGatewayStartMock).not.toHaveBeenCalled();
      await vi.waitFor(() => expect(waitForGatewayStartMock).toHaveBeenCalledWith({ settleMs: 30_000 }), { timeout: 3_000 });
      expect(restartGatewayMock).not.toHaveBeenCalled();
      settleStart();
      await vi.waitFor(() => expect(restartGatewayMock).toHaveBeenCalledWith({ awaitReady: false }));
    });

    // TASK-3790: a pre-start running a memory-index rebuild is let run up to
    // 30 min by its unit; a fixed 600 s wait restarted the gateway inside it.
    it("waits out a pre-start longer than 10 min that the unit's start budget allows, then restarts once", async () => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      try {
        gatewayStartBudgetMock.mockResolvedValue(30 * 60_000);
        // The route's look, then 12 min of 1 s polls in the pre-start, then starting.
        const preStartPolls = 12 * 60;
        let polls = 0;
        gatewayStartPhaseMock.mockImplementation(async () => (polls++ <= preStartPolls ? "pre-start" : "starting"));
        let pollsAtRestart = -1;
        restartGatewayMock.mockImplementation(async () => { pollsAtRestart = polls; });
        execFileMock.mockReturnValue({ stdout: "" });
        getMock.mockResolvedValue("clawbox");
        const mod = await import("@/app/setup-api/system/hostname/route");
        const res = await mod.POST(makeRequest({ hostname: "kitchen" }));
        expect(res.status).toBe(200);

        // Past the old 600 s and still in the pre-start: no restart, not even the start's wait.
        await vi.advanceTimersByTimeAsync(11 * 60_000);
        expect(polls).toBeLessThanOrEqual(preStartPolls);
        expect(waitForGatewayStartMock).not.toHaveBeenCalled();
        expect(restartGatewayMock).not.toHaveBeenCalled();

        // Once the pre-start is over: exactly one restart, and never another.
        await vi.advanceTimersByTimeAsync(2 * 60_000);
        expect(waitForGatewayStartMock).toHaveBeenCalledTimes(1);
        expect(restartGatewayMock).toHaveBeenCalledTimes(1);
        expect(restartGatewayMock).toHaveBeenCalledWith({ awaitReady: false });
        expect(pollsAtRestart).toBeGreaterThan(preStartPolls);
        await vi.advanceTimersByTimeAsync(30 * 60_000);
        expect(restartGatewayMock).toHaveBeenCalledTimes(1);
      } finally {
        vi.useRealTimers();
      }
    });

    it("restarts once when a pre-start outlasts even the unit's start budget", async () => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      try {
        gatewayStartBudgetMock.mockResolvedValue(2 * 60_000);
        // A pre-start that never ends.
        gatewayStartPhaseMock.mockResolvedValue("pre-start");
        execFileMock.mockReturnValue({ stdout: "" });
        getMock.mockResolvedValue("clawbox");
        const mod = await import("@/app/setup-api/system/hostname/route");
        const res = await mod.POST(makeRequest({ hostname: "kitchen" }));
        expect(res.status).toBe(200);

        // Inside the budget: still waiting on the pre-start.
        await vi.advanceTimersByTimeAsync(60_000);
        expect(waitForGatewayStartMock).not.toHaveBeenCalled();
        expect(restartGatewayMock).not.toHaveBeenCalled();

        // Once the budget runs out: the restart goes anyway, exactly once.
        await vi.advanceTimersByTimeAsync(2 * 60_000);
        expect(waitForGatewayStartMock).toHaveBeenCalledTimes(1);
        expect(restartGatewayMock).toHaveBeenCalledTimes(1);
        expect(restartGatewayMock).toHaveBeenCalledWith({ awaitReady: false });
        await vi.advanceTimersByTimeAsync(30 * 60_000);
        expect(waitForGatewayStartMock).toHaveBeenCalledTimes(1);
        expect(restartGatewayMock).toHaveBeenCalledTimes(1);
      } finally {
        vi.useRealTimers();
      }
    });

    it("leaves the name to a restart in flight by then, and does not restart a second time", async () => {
      gatewayStartPhaseMock.mockResolvedValueOnce("pre-start").mockResolvedValue("starting");
      const { res, settleStart } = await postWhileStarting("kitchen");
      expect(res.status).toBe(200);
      const { markGatewayRestartBegun } = await import("@/lib/gateway-restart-tracker");
      const over = markGatewayRestartBegun();
      try {
        settleStart();
        await new Promise((resolve) => setTimeout(resolve, 50));
        expect(restartGatewayMock).not.toHaveBeenCalled();
      } finally {
        over();
      }
    });
  });

  // TASK-1198. The Security step posts the device name on every save, renamed
  // or not, and every one of those used to restart the gateway — taking the
  // assistant down mid-setup to load a config it already had.
  describe("restarts the gateway only for a real change", () => {
    beforeEach(() => {
      execFileMock.mockReturnValue({ stdout: "" });
    });

    it("leaves the gateway alone when the name on record is the name posted", async () => {
      getMock.mockResolvedValue("livingroom");
      setControlUiAllowedOriginsMock.mockResolvedValue(false);
      const mod = await import("@/app/setup-api/system/hostname/route");

      const res = await mod.POST(makeRequest({ hostname: "LivingRoom.local" }));

      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({ success: true, changed: false, gatewayRestarted: false });
      expect(restartGatewayMock).not.toHaveBeenCalled();
      // The rest of the save is untouched: the name is still applied.
      expect(setMock).toHaveBeenCalledWith("hostname", "livingroom");
      expect(vi.mocked(startRootStep)).toHaveBeenCalledWith("set_hostname");
    });

    it("reads a box with no name on record as the name the system has", async () => {
      getMock.mockResolvedValue(undefined);
      setControlUiAllowedOriginsMock.mockResolvedValue(false);
      const hostname = vi.spyOn(os, "hostname").mockReturnValue("clawbox");
      try {
        const mod = await import("@/app/setup-api/system/hostname/route");
        const body = await (await mod.POST(makeRequest({ hostname: "clawbox" }))).json();

        expect(body).toMatchObject({ changed: false, gatewayRestarted: false });
        expect(restartGatewayMock).not.toHaveBeenCalled();
      } finally {
        hostname.mockRestore();
      }
    });

    it("restarts it for a rename", async () => {
      getMock.mockResolvedValue("livingroom");
      setControlUiAllowedOriginsMock.mockResolvedValue(true);
      const mod = await import("@/app/setup-api/system/hostname/route");

      const body = await (await mod.POST(makeRequest({ hostname: "kitchen" }))).json();

      expect(body).toMatchObject({ success: true, changed: true, gatewayRestarted: true });
      expect(restartGatewayMock).toHaveBeenCalledTimes(1);
    });

    it("restarts it for a rename even when the origin list already had the name", async () => {
      // Renamed back to an earlier name: the list keeps old names, so the write
      // changed nothing — but the name did, and the restart is the old behaviour.
      getMock.mockResolvedValue("livingroom");
      setControlUiAllowedOriginsMock.mockResolvedValue(false);
      const mod = await import("@/app/setup-api/system/hostname/route");

      await mod.POST(makeRequest({ hostname: "kitchen" }));

      expect(restartGatewayMock).toHaveBeenCalledTimes(1);
    });

    it("restarts it for an origin list the write changed, on an unchanged name", async () => {
      // A list an earlier save failed to write: the running gateway has never
      // loaded it, whatever the name says.
      getMock.mockResolvedValue("livingroom");
      setControlUiAllowedOriginsMock.mockResolvedValue(true);
      const mod = await import("@/app/setup-api/system/hostname/route");

      const body = await (await mod.POST(makeRequest({ hostname: "livingroom" }))).json();

      expect(body).toMatchObject({ changed: false, gatewayRestarted: true });
      expect(restartGatewayMock).toHaveBeenCalledTimes(1);
    });

    it("restarts it as before when the name on record cannot be read", async () => {
      getMock.mockRejectedValue(new Error("EIO"));
      setControlUiAllowedOriginsMock.mockResolvedValue(false);
      const mod = await import("@/app/setup-api/system/hostname/route");

      const body = await (await mod.POST(makeRequest({ hostname: "livingroom" }))).json();

      expect(body).toMatchObject({ changed: true, gatewayRestarted: true });
      expect(restartGatewayMock).toHaveBeenCalledTimes(1);
    });
  });

  it("does not manufacture ~/.openclaw on an edition that has no gateway", async () => {
    // `setControlUiAllowedOrigins` ends in `writeConfig`, which MKDIRs
    // `~/.openclaw` and writes an allowedOrigins block — on the one SKU whose
    // defining property is not having one, for a gateway that is removed and
    // masked there and will never read it. The rename itself is unaffected,
    // so this was never a false success; it is litter that makes `~/.openclaw`
    // exist and misleads the next person debugging an edition question.
    gatewayIsAbsentMock.mockReturnValue(true);
    execFileMock.mockReturnValue({ stdout: "" });
    setControlUiAllowedOriginsMock.mockResolvedValue(undefined);

    const mod = await import("@/app/setup-api/system/hostname/route");
    const res = await mod.POST(makeRequest({ hostname: "gracedeg" }));

    expect(res.status).toBe(200);
    expect(setControlUiAllowedOriginsMock).not.toHaveBeenCalled();
    expect(restartGatewayMock).not.toHaveBeenCalled();
  });
});
