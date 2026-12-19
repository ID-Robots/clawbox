import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EventEmitter } from "events";
import { WEB_SERVER_SETTINGS, stubWebServerSettings, withoutThem } from "@/tests/helpers/capability-drop";

/**
 * The defect these cover: on the Hermes SKU the on-demand start gate was
 * derived from `~/.openclaw/openclaw.json`, which on that edition can never
 * carry `agents.defaults.model.primary` — the configure route returns early via
 * `openclawIsAbsent()` long before writing it. So `bootLlamaCppServer` always
 * logged "no llama.cpp primary or local fallback configured" and returned
 * without starting, while the caller went on to poll for 20 minutes for a
 * server nobody had launched.
 *
 * Every pre-existing test ran with an OpenClaw config present, which is exactly
 * why this was invisible.
 */

const spawnMock = vi.fn();
vi.mock("child_process", () => ({
  spawn: (...args: unknown[]) => spawnMock(...args),
}));

// The capability drop: the real gate, on a host whose web server holds no
// ambient capabilities unless a case sets `wrap` — so every other assertion
// here pins that such a host spawns exactly as before.
const DROP = ["--ambient-caps=-all", "--inh-caps=-all", "--no-new-privs", "--"];
const drop = vi.hoisted(() => ({ wrap: false, calls: [] as unknown[][] }));
vi.mock("@/lib/capability-drop", async (importOriginal) =>
  (await import("@/tests/helpers/capability-drop")).realGate(await importOriginal(), drop));
beforeEach(() => {
  drop.wrap = false;
  drop.calls.length = 0;
});
afterEach(() => {
  vi.unstubAllEnvs();
});

const readConfigMock = vi.fn();
vi.mock("@/lib/openclaw-config", () => ({
  readConfig: (...args: unknown[]) => readConfigMock(...args),
}));

const getAllMock = vi.fn();
vi.mock("@/lib/config-store", () => ({
  getAll: (...args: unknown[]) => getAllMock(...args),
// A per-PROCESS data root, and here it is not a precaution: `/tmp/test-data`
// was the root of FOUR suites that run in parallel, each wiping it in its own
// `beforeEach`. The same suffix `vitest.config.ts` already gives
// `CLAWBOX_ROOT` and `OPENCLAW_HOME`, for the same reason.
  DATA_DIR: `/tmp/clawbox-test-data-${process.pid}`,
  CONFIG_ROOT: "/tmp/clawbox-test-root",
}));

const llamaCppMocks = {
  getConfiguredLlamaCppModelAlias: vi.fn(),
  getLocalAiConfigStoreAlias: vi.fn(),
  getLlamaCppLaunchSpec: vi.fn(),
  queryLlamaCppModels: vi.fn(),
  readLlamaCppPid: vi.fn(),
  isLlamaCppPidRunning: vi.fn(),
  clearLlamaCppPid: vi.fn(),
  ensureLlamaCppRuntimeDir: vi.fn(),
  writeLlamaCppPid: vi.fn(),
};
vi.mock("@/lib/llamacpp-server", () => llamaCppMocks);

vi.mock("@/lib/llamacpp", () => ({
  getDefaultLlamaCppModel: vi.fn(() => "gemma4-e2b-it-q4_0"),
}));

const getActiveHarnessMock = vi.fn(async () => "openclaw");
vi.mock("@/lib/harness", () => ({
  getActiveHarness: () => getActiveHarnessMock(),
}));

const LAUNCH_SPEC = {
  alias: "gemma4-e2b-it-q4_0",
  baseUrl: "http://127.0.0.1:8080/v1",
  host: "127.0.0.1",
  port: 8080,
  hfRepo: "google/gemma-4-E2B-it-qat-q4_0-gguf",
  hfFile: "gemma-4-E2B_q4_0-it.gguf",
  binPath: "/usr/local/bin/llama-server",
  hfBinPath: "/home/clawbox/.local/bin/hf",
  scriptPath: "/home/clawbox/clawbox/scripts/start-llamacpp.sh",
  pidPath: "/home/clawbox/clawbox/data/llamacpp/server.pid",
  logPath: "/home/clawbox/clawbox/data/llamacpp/server.log",
  modelDir: "/home/clawbox/clawbox/data/llamacpp/models",
  modelPath: "/home/clawbox/clawbox/data/llamacpp/models/gemma-4-E2B_q4_0-it.gguf",
  contextWindow: 131072,
  startupTimeoutMs: 1_200_000,
};

/** A child that looks alive enough for bootLlamaCppServer to accept it. */
function fakeChild(pid = 4242) {
  return { pid, on: vi.fn(), kill: vi.fn() };
}

type EmittingChild = EventEmitter & { pid: number | undefined; kill: () => void };

/** The supervisor's restart ceiling — the longest a pending retry can be armed for. */
const CHILD_RESTART_CEILING_MS = 60_000;

/**
 * A child that emits for real, so a missing listener fails the way Node fails:
 * an 'error' event nobody is listening for is an uncaught exception.
 */
function emittingChild(pid: number | undefined): EmittingChild {
  const child = new EventEmitter() as EmittingChild;
  child.pid = pid;
  child.kill = vi.fn();
  return child;
}

async function loadModule() {
  vi.resetModules();
  return await import("@/instrumentation-node");
}

describe("llama.cpp auto-start gate", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    spawnMock.mockReturnValue(fakeChild());
    llamaCppMocks.getLlamaCppLaunchSpec.mockReturnValue(LAUNCH_SPEC);
    llamaCppMocks.queryLlamaCppModels.mockResolvedValue([]);
    llamaCppMocks.readLlamaCppPid.mockResolvedValue(null);
    llamaCppMocks.isLlamaCppPidRunning.mockReturnValue(false);
    llamaCppMocks.clearLlamaCppPid.mockResolvedValue(undefined);
    llamaCppMocks.ensureLlamaCppRuntimeDir.mockResolvedValue(undefined);
    llamaCppMocks.writeLlamaCppPid.mockResolvedValue(undefined);
    llamaCppMocks.getConfiguredLlamaCppModelAlias.mockReturnValue(null);
    // Mirrors the real helper: config-store record → bare alias, else null.
    llamaCppMocks.getLocalAiConfigStoreAlias.mockImplementation((state: Record<string, unknown>) => {
      if (state?.local_ai_configured !== true) return null;
      if (state?.local_ai_provider !== "llamacpp") return null;
      const stored = state?.local_ai_model;
      const bare = typeof stored === "string" ? stored.replace(/^llamacpp\//, "").trim() : "";
      return bare || "gemma4-e2b-it-q4_0";
    });
  });

  it("starts the server for an explicit alias on a Hermes device with an empty OpenClaw config", async () => {
    // Exactly the shipped state: openclaw.json holds only gateway.controlUi.
    readConfigMock.mockResolvedValue({ gateway: { controlUi: { allowedOrigins: [] } } });
    getAllMock.mockResolvedValue({
      local_ai_configured: true,
      local_ai_provider: "llamacpp",
      local_ai_model: "llamacpp/gemma4-e2b-it-q4_0",
    });

    const { startLlamaCppServer } = await loadModule();
    const status = await startLlamaCppServer("gemma4-e2b-it-q4_0");

    expect(status).toBe("started");
    expect(spawnMock).toHaveBeenCalledTimes(1);
    // The alias reaches the launcher script as argv[4].
    const [, argv] = spawnMock.mock.calls[0] as [string, string[]];
    expect(argv[4]).toBe("gemma4-e2b-it-q4_0");
  });

  it("sizes the launch for the active runtime: Hermes has a window floor", async () => {
    readConfigMock.mockResolvedValue({});
    getAllMock.mockResolvedValue({
      local_ai_configured: true,
      local_ai_provider: "llamacpp",
      local_ai_model: "llamacpp/gemma4-e2b-it-q4_0",
    });
    getActiveHarnessMock.mockResolvedValueOnce("hermes");
    llamaCppMocks.getLlamaCppLaunchSpec.mockImplementation((_alias: string, harness?: string) => ({
      ...LAUNCH_SPEC,
      contextWindow: harness === "hermes" ? 65536 : 32768,
    }));

    const { startLlamaCppServer } = await loadModule();
    expect(await startLlamaCppServer("gemma4-e2b-it-q4_0")).toBe("started");

    expect(llamaCppMocks.getLlamaCppLaunchSpec).toHaveBeenCalledWith("gemma4-e2b-it-q4_0", "hermes");
    // The window reaches the launcher script as its last argument, --ctx-size.
    const [, argv] = spawnMock.mock.calls[0] as [string, string[]];
    expect(argv.at(-1)).toBe("65536");
  });

  it("spawns exactly what it always did on a host whose web server holds no ambient capabilities", async () => {
    stubWebServerSettings();
    readConfigMock.mockResolvedValue({});
    getAllMock.mockResolvedValue({
      local_ai_configured: true,
      local_ai_provider: "llamacpp",
      local_ai_model: "llamacpp/gemma4-e2b-it-q4_0",
    });

    expect(await (await loadModule()).startLlamaCppServer("gemma4-e2b-it-q4_0")).toBe("started");

    // The whole call as beta makes it: bin, argv and options, the web server's
    // own settings still in the environment.
    const home = process.env.CLAWBOX_HOME_DIR || process.env.HOME || "/home/clawbox";
    expect(spawnMock.mock.calls).toStrictEqual([[
      "bash",
      [
        LAUNCH_SPEC.scriptPath,
        LAUNCH_SPEC.modelDir,
        LAUNCH_SPEC.hfRepo,
        LAUNCH_SPEC.hfFile,
        "gemma4-e2b-it-q4_0",
        LAUNCH_SPEC.host,
        `${LAUNCH_SPEC.port}`,
        LAUNCH_SPEC.logPath,
        LAUNCH_SPEC.binPath,
        LAUNCH_SPEC.hfBinPath,
        `${LAUNCH_SPEC.contextWindow}`,
      ],
      {
        cwd: home,
        detached: false,
        stdio: "ignore",
        env: { ...process.env, HOME: home, LLAMACPP_PID_PATH: LAUNCH_SPEC.pidPath },
      },
    ]]);
  });

  it("starts the server without the web server's capabilities or its own settings on a host that holds them", async () => {
    stubWebServerSettings();
    vi.stubEnv("PATH", "/usr/bin:/bin");
    readConfigMock.mockResolvedValue({});
    getAllMock.mockResolvedValue({
      local_ai_configured: true,
      local_ai_provider: "llamacpp",
      local_ai_model: "llamacpp/gemma4-e2b-it-q4_0",
    });

    // The same start on a host without them, for its options.
    expect(await (await loadModule()).startLlamaCppServer("gemma4-e2b-it-q4_0")).toBe("started");
    type Opts = { env: Record<string, string | undefined> };
    const [plainBin, plainArgv, plainOpts] = spawnMock.mock.calls[0] as [string, string[], Opts];
    expect(plainBin).toBe("bash");

    drop.wrap = true;
    drop.calls.length = 0;
    spawnMock.mockClear();
    expect(await (await loadModule()).startLlamaCppServer("gemma4-e2b-it-q4_0")).toBe("started");

    const [bin, argv, opts] = spawnMock.mock.calls[0] as [string, string[], Opts];
    expect(bin).toBe("/usr/bin/setpriv");
    expect(argv).toEqual([...DROP, "/usr/bin/bash", ...plainArgv]);
    expect(argv[5]).toBe(LAUNCH_SPEC.scriptPath);
    // The child's environment holds none of the web server's own settings...
    expect(Object.keys(opts.env).filter((key) => WEB_SERVER_SETTINGS.includes(key))).toEqual([]);
    // ...and everything else as the unwrapped start has it, as do cwd,
    // detached false and stdio.
    expect(opts).toStrictEqual({ ...plainOpts, env: withoutThem(plainOpts.env) });
    expect(drop.calls).toHaveLength(1);
    const [askedBin, askedArgv, askedOpts] = drop.calls[0] as [string, string[], { label: string; env: unknown }];
    expect(askedBin).toBe("bash");
    expect(askedArgv).toEqual(plainArgv);
    expect(askedOpts.label).toBe("the local chat server");
    // The program is looked up on the unwrapped start's PATH.
    expect(askedOpts.env).toStrictEqual(plainOpts.env);
  });

  it("auto-starts from the config store when OpenClaw has no primary (boot path, no alias)", async () => {
    readConfigMock.mockResolvedValue({});
    getAllMock.mockResolvedValue({
      local_ai_configured: true,
      local_ai_provider: "llamacpp",
      local_ai_model: "llamacpp/gemma4-e2b-it-q4_0",
    });

    const { startLlamaCppServer } = await loadModule();
    expect(await startLlamaCppServer()).toBe("started");
    expect(spawnMock).toHaveBeenCalledTimes(1);
  });

  it("still honours the OpenClaw primary as a trigger (openclaw/dual SKUs unchanged)", async () => {
    readConfigMock.mockResolvedValue({
      agents: { defaults: { model: { primary: "llamacpp/gemma4-e2b-it-q4_0" } } },
    });
    getAllMock.mockResolvedValue({});
    llamaCppMocks.getConfiguredLlamaCppModelAlias.mockReturnValue("gemma4-e2b-it-q4_0");

    const { startLlamaCppServer } = await loadModule();
    expect(await startLlamaCppServer()).toBe("started");
    expect(spawnMock).toHaveBeenCalledTimes(1);
  });

  it("reports skipped-not-configured instead of silently doing nothing", async () => {
    readConfigMock.mockResolvedValue({});
    getAllMock.mockResolvedValue({});

    const { startLlamaCppServer } = await loadModule();
    expect(await startLlamaCppServer()).toBe("skipped-not-configured");
    expect(spawnMock).not.toHaveBeenCalled();
  });

  it("still refuses to start when Local AI is explicitly disabled", async () => {
    readConfigMock.mockResolvedValue({});
    getAllMock.mockResolvedValue({
      local_ai_configured: false,
      local_ai_provider: "llamacpp",
      local_ai_model: "llamacpp/gemma4-e2b-it-q4_0",
    });

    const { startLlamaCppServer } = await loadModule();
    expect(await startLlamaCppServer("gemma4-e2b-it-q4_0")).toBe("skipped-disabled");
    expect(spawnMock).not.toHaveBeenCalled();
  });

  it("never starts llama.cpp while an external AI engine is the Local AI (TASK-2376)", async () => {
    // Even with an explicit alias and a primary that still names llama.cpp —
    // the caller that asks is the one this floor exists for.
    readConfigMock.mockResolvedValue({
      agents: { defaults: { model: { primary: "llamacpp/gemma4-e2b-it-q4_0" } } },
    });
    getAllMock.mockResolvedValue({
      local_ai_configured: true,
      local_ai_provider: "clawext",
      local_ai_model: "clawext/Qwen/Qwen3-32B",
      external_engine: { baseUrl: "http://192.0.2.10:8000/v1", modelId: "Qwen/Qwen3-32B", contextWindow: 65536, maxTokens: 4096 },
    });
    llamaCppMocks.getConfiguredLlamaCppModelAlias.mockReturnValue("gemma4-e2b-it-q4_0");

    const { startLlamaCppServer } = await loadModule();
    expect(await startLlamaCppServer("gemma4-e2b-it-q4_0")).toBe("skipped-disabled");
    expect(await startLlamaCppServer()).toBe("skipped-disabled");
    expect(spawnMock).not.toHaveBeenCalled();
  });

  it("does not spawn a second server when one is already running", async () => {
    readConfigMock.mockResolvedValue({});
    getAllMock.mockResolvedValue({ local_ai_configured: true, local_ai_provider: "llamacpp" });
    llamaCppMocks.queryLlamaCppModels.mockResolvedValue(["gemma4-e2b-it-q4_0"]);

    const { startLlamaCppServer } = await loadModule();
    expect(await startLlamaCppServer("gemma4-e2b-it-q4_0")).toBe("started");
    expect(spawnMock).not.toHaveBeenCalled();
  });
});

/**
 * What happens to the web server when the llama.cpp child goes wrong.
 *
 * A `spawn` that fails before a process exists emits 'error' — and an 'error'
 * event with no listener is an uncaught exception, so a child that merely could
 * not be created used to take the whole ClawBox web server down with it. The
 * failure is still the caller's to see, not the supervisor's to retry: the
 * second case pins that a child which really ran is respawned once per death,
 * not once per ending event Node delivers for it.
 */
describe("llama.cpp child supervision", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
    llamaCppMocks.getLlamaCppLaunchSpec.mockReturnValue(LAUNCH_SPEC);
    llamaCppMocks.queryLlamaCppModels.mockResolvedValue([]);
    llamaCppMocks.readLlamaCppPid.mockResolvedValue(null);
    llamaCppMocks.isLlamaCppPidRunning.mockReturnValue(false);
    llamaCppMocks.clearLlamaCppPid.mockResolvedValue(undefined);
    llamaCppMocks.ensureLlamaCppRuntimeDir.mockResolvedValue(undefined);
    llamaCppMocks.writeLlamaCppPid.mockResolvedValue(undefined);
    llamaCppMocks.getConfiguredLlamaCppModelAlias.mockReturnValue("gemma4-e2b-it-q4_0");
    readConfigMock.mockResolvedValue({});
    getAllMock.mockResolvedValue({ local_ai_configured: true, local_ai_provider: "llamacpp" });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("survives a child that could not be spawned at all", async () => {
    const child = emittingChild(undefined);
    spawnMock.mockReturnValue(child);

    const { startLlamaCppServer } = await loadModule();
    await expect(startLlamaCppServer("gemma4-e2b-it-q4_0")).rejects.toThrow(/Failed to start llama.cpp/);

    // Node delivers this after the synchronous failure the caller already saw.
    expect(() => child.emit("error", new Error("spawn EAGAIN"))).not.toThrow();
  });

  it("retries a child that ran exactly once, not once per ending event", async () => {
    vi.useFakeTimers();
    const child = emittingChild(4242);
    spawnMock.mockReturnValue(child);

    const { startLlamaCppServer } = await loadModule();
    expect(await startLlamaCppServer("gemma4-e2b-it-q4_0")).toBe("started");
    expect(spawnMock).toHaveBeenCalledTimes(1);

    // A real child emits both, in this order. A supervisor listening to each of
    // them would restart twice for one death.
    spawnMock.mockReturnValue(emittingChild(4243));
    child.emit("exit", 1);
    child.emit("close", 1);
    await vi.advanceTimersByTimeAsync(5000);

    expect(spawnMock).toHaveBeenCalledTimes(2);
  });

  /**
   * Turning Local AI off has to stay off. `llamaCppStopping` alone cannot do
   * that: startLlamaCppServer clears it as its first act, so a restart timer
   * that fires after the stop un-stops the very thing that stopped it. Beta's
   * window for that was a fixed 5 s; with the backoff it reaches a minute.
   */
  it("a deliberate stop cancels a restart the supervisor had already armed", async () => {
    vi.useFakeTimers();
    const child = emittingChild(4242);
    spawnMock.mockReturnValue(child);

    const mod = await loadModule();
    expect(await mod.startLlamaCppServer("gemma4-e2b-it-q4_0")).toBe("started");
    expect(spawnMock).toHaveBeenCalledTimes(1);

    // It dies, so a restart is armed...
    spawnMock.mockReturnValue(emittingChild(4243));
    child.emit("exit", 1);
    await vi.advanceTimersByTimeAsync(0);

    // ...and the owner switches Local AI off while it is still pending.
    await mod.stopLlamaCppServer();
    await vi.advanceTimersByTimeAsync(CHILD_RESTART_CEILING_MS);

    expect(spawnMock, "a runtime the owner stopped restarted itself anyway").toHaveBeenCalledTimes(1);
  });

  /**
   * The other half of the same race. Cancelling the timer cannot cancel a start
   * that has already begun: the dynamic imports, the config read and the pid
   * probe all await, and startLlamaCppServer clears `llamaCppStopping` before
   * any of them — so an "off" landing mid-boot used to be simply overtaken.
   */
  it("does not spawn a runtime that was stopped while it was starting", async () => {
    spawnMock.mockReturnValue(emittingChild(4242));

    const mod = await loadModule();
    // The owner's stop lands while boot is still awaiting its config read.
    readConfigMock.mockImplementation(async () => {
      await mod.stopLlamaCppServer();
      return {};
    });

    await expect(mod.startLlamaCppServer("gemma4-e2b-it-q4_0")).rejects.toThrow(/stopped while it was starting/);
    expect(spawnMock, "a start the owner cancelled spawned anyway").not.toHaveBeenCalled();
  });

  /**
   * A stopped child must not rearm its own chain. Its exit handler awaits the
   * pid cleanup, and that await is long enough for a stop AND a fresh start to
   * land — the start clears `llamaCppStopping`, so a flag-only check let the
   * dead child schedule a retry of its old alias against the new runtime.
   */
  it("does not let a child that was stopped rearm its restart chain", async () => {
    vi.useFakeTimers();
    const childA = emittingChild(4242);
    spawnMock.mockReturnValue(childA);

    const mod = await loadModule();
    expect(await mod.startLlamaCppServer("gemma4-e2b-it-q4_0")).toBe("started");

    // Freeze childA's exit handler mid-cleanup, on its first await.
    let releaseCleanup!: () => void;
    const pendingCleanup = new Promise<number | null>((resolve) => { releaseCleanup = () => resolve(4242); });
    llamaCppMocks.readLlamaCppPid.mockImplementationOnce(() => pendingCleanup);
    childA.emit("exit", 143);
    await vi.advanceTimersByTimeAsync(0);

    // The owner stops it, then starts it again — which clears llamaCppStopping.
    await mod.stopLlamaCppServer();
    spawnMock.mockReturnValue(emittingChild(4243));
    expect(await mod.startLlamaCppServer("gemma4-e2b-it-q4_0")).toBe("started");
    expect(spawnMock).toHaveBeenCalledTimes(2);

    // Only now does childA's handler get to finish.
    releaseCleanup();
    await vi.advanceTimersByTimeAsync(CHILD_RESTART_CEILING_MS);

    expect(spawnMock, "the stopped child armed a chain of its own").toHaveBeenCalledTimes(2);
  });

  /**
   * The pid path is one shared file, not one per alias, so "clear it on exit"
   * is only safe while it still records the child that is exiting. A child that
   * takes its time dying would otherwise unlink the record of the replacement
   * that had already started.
   */
  it("does not clear a pid file that now records a different child", async () => {
    vi.useFakeTimers();
    const childA = emittingChild(4242);
    spawnMock.mockReturnValue(childA);

    const mod = await loadModule();
    expect(await mod.startLlamaCppServer("gemma4-e2b-it-q4_0")).toBe("started");

    // A replacement has since started and written its own pid to that file.
    llamaCppMocks.readLlamaCppPid.mockResolvedValue(4243);
    llamaCppMocks.clearLlamaCppPid.mockClear();

    childA.emit("exit", 143);
    await vi.advanceTimersByTimeAsync(10);

    expect(
      llamaCppMocks.clearLlamaCppPid,
      "the dying child unlinked the replacement's pid record",
    ).not.toHaveBeenCalled();
  });

  it("a stop does not clear the pid file a wake wrote while it waited (TASK-3660)", async () => {
    vi.useFakeTimers();
    const kill = vi.spyOn(process, "kill").mockImplementation(() => true);
    try {
      spawnMock.mockReturnValue(emittingChild(4242));
      const mod = await loadModule();
      expect(await mod.startLlamaCppServer("gemma4-e2b-it-q4_0")).toBe("started");
      llamaCppMocks.clearLlamaCppPid.mockClear();

      const stopping = mod.stopLlamaCppServer();
      await vi.advanceTimersByTimeAsync(0);
      // A wake started during the stop's wait and wrote its own pid.
      llamaCppMocks.readLlamaCppPid.mockResolvedValue(4243);
      await vi.advanceTimersByTimeAsync(1500);
      await stopping;

      expect(kill).toHaveBeenCalledWith(4242, "SIGTERM");
      expect(llamaCppMocks.clearLlamaCppPid, "the stop unlinked the wake's pid record").not.toHaveBeenCalled();
    } finally {
      kill.mockRestore();
    }
  });

  /**
   * The retry handle is one slot, but more than one retry can be pending: two
   * children can be alive at once, and the second death overwrites the handle.
   * The owner's "off" then cancels only the newest, and the orphan restarts a
   * runtime that was switched off — the PR's own headline defect, in a
   * two-death interleaving. The flag cannot catch it either, because
   * startLlamaCppServer clears it as its first act.
   */
  it("does not let a retry orphaned by a second death survive the owner's stop", async () => {
    vi.useFakeTimers();
    const childA = emittingChild(4242);
    spawnMock.mockReturnValue(childA);

    const mod = await loadModule();
    expect(await mod.startLlamaCppServer("gemma4-e2b-it-q4_0")).toBe("started");

    // A second child starts while the first is still alive.
    const childB = emittingChild(4243);
    spawnMock.mockReturnValue(childB);
    expect(await mod.startLlamaCppServer("gemma4-e2b-it-q4_0")).toBe("started");
    expect(spawnMock).toHaveBeenCalledTimes(2);

    // A dies -> arms its retry. B dies -> arms another, overwriting the handle.
    childA.emit("exit", 1);
    await vi.advanceTimersByTimeAsync(0);
    childB.emit("exit", 1);
    await vi.advanceTimersByTimeAsync(0);

    // The owner switches Local AI off. Only the newest handle is cancellable.
    await mod.stopLlamaCppServer();
    spawnMock.mockReturnValue(emittingChild(4244));
    await vi.advanceTimersByTimeAsync(120_000);

    expect(
      spawnMock,
      "an orphaned retry restarted a runtime the owner had switched off",
    ).toHaveBeenCalledTimes(2);
  });

  /**
   * "Off, then straight back on." The in-flight boot is doomed by the stop, so
   * handing it to the caller who asked AFTER the owner turned it back on
   * answers a request to START with a failure from a decision that is not
   * theirs — and spawns nothing.
   */
  it("gives a start that follows a stop its own attempt, not the stopped one's failure", async () => {
    spawnMock.mockReturnValue(emittingChild(4242));
    const mod = await loadModule();

    // Park the first start mid-boot, on the model query — past the dynamic
    // imports, so the boot is genuinely in flight when the stop lands.
    let releaseQuery!: () => void;
    let reachedQuery: boolean = false;
    llamaCppMocks.queryLlamaCppModels.mockImplementationOnce(
      () => new Promise((resolve) => {
        releaseQuery = () => resolve([]);
        reachedQuery = true;
      }),
    );
    const parked = mod.startLlamaCppServer("gemma4-e2b-it-q4_0");
    await new Promise<void>((resolve) => {
      const wait = () => (reachedQuery ? resolve() : setTimeout(wait, 1));
      wait();
    });

    // Off, then straight back on, while that first boot is still parked.
    await mod.stopLlamaCppServer();
    const reopened = mod.startLlamaCppServer("gemma4-e2b-it-q4_0");

    releaseQuery();
    await expect(parked).rejects.toThrow(/stopped while it was starting/);
    await expect(
      reopened,
      "the owner's fresh 'on' inherited the previous 'off' as a failure",
    ).resolves.toBe("started");
    expect(spawnMock).toHaveBeenCalledTimes(1);
  });
});
