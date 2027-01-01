import { describe, expect, it, vi, beforeEach, afterEach, type MockInstance } from "vitest";
import * as childProcess from "child_process";
import { EventEmitter } from "node:events";
import * as fs from "fs/promises";
import { existsSync } from "fs";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import nodePath from "node:path";

/**
 * The core version the managed-plugin specs below carry.
 *
 * DERIVED, not typed: `fs/promises` is mocked in this suite, so the updater never
 * reads a pin file and falls back to its compiled `OPENCLAW_VERSION_FALLBACK`,
 * which must equal `config/openclaw-target.txt` (guarded by
 * harness-pins.test.ts). Sixteen literal `@2026.8.1` expectations
 * here had to be hand-edited at the last pin bump and would again at the next —
 * and a suite that needs hand-editing to follow a pin is a suite that can be
 * left behind by one.
 */
const PINNED_CORE = readFileSync(
  nodePath.join(__dirname, "../../../config/openclaw-target.txt"),
  "utf-8",
).trim();

// `spawn` beside the two: `runOpenclawConfigSetBatch` — the repo's own writer
// for `plugins.entries.<id>.enabled`, which the stranded-entry repair calls —
// goes through `spawnOpenclaw`, and a factory that omits it leaves `spawn`
// undefined at runtime. `fakeChild` below gives it a child that closes 0.
vi.mock("child_process", () => ({
  exec: vi.fn(),
  execFile: vi.fn(),
  spawn: vi.fn(),
}));

// The real maintenance retry, with no window: a case here that feeds the core's
// "retry when it finishes" is about what the updater makes of the answer that
// is left, and must not wait out 25 s of asks to get there.
vi.mock("@/lib/openclaw-maintenance", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/openclaw-maintenance")>();
  return {
    ...actual,
    withOpenclawMaintenanceRetry: <T,>(
      attempt: (timeoutMs: number) => Promise<T>,
      options: Parameters<typeof actual.withOpenclawMaintenanceRetry>[1],
    ) => actual.withOpenclawMaintenanceRetry(attempt, { ...options, windowMs: 0 }),
  };
});

// `realpath` beside `readFile`: readBuildId follows `.next/standalone/server.js`
// through the link `postbuild` writes for the NESTED standalone layout, so a
// mock without it would make every case that reaches the entry throw inside
// readBuildId's `try` and answer "" — i.e. pass for the wrong reason.
// `rm` so a case can see what the updater removes, and when (the handover
// marker). It throws as the absent function it replaces did unless a case
// says otherwise: runs that other cases leave going end where they always did,
// instead of dispatching root steps into the cases after them.
vi.mock("fs/promises", () => ({
  readFile: vi.fn(),
  realpath: vi.fn(),
  rm: vi.fn(() => { throw new TypeError("rm is not a function"); }),
}));

// `existsSync` is how readBuildId decides WHICH tree the server runs from — the
// standalone entry point, not a BUILD_ID that a failed rebuild may have taken
// with it. Partial, because `updater.ts` is not the only module in this graph
// that touches `fs`.
vi.mock("fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("fs")>();
  // The REAL implementation by default — other code in this graph asks whether
  // real files exist (the build-identity script, for one) and a blanket `false`
  // would rewrite those tests' subject. Only the case that is about WHICH build
  // tree the server runs from overrides it.
  return { ...actual, existsSync: vi.fn(actual.existsSync) };
});

vi.mock("@/lib/config-store", () => {
  // `getKnown` is the tri-state reader ("we could not read the file" is not
  // "the key is unset"), and it answers from the SAME mock every fixture in
  // this file already drives — so a case that wants an unreadable store says
  // so by overriding `getKnown` alone.
  const get = vi.fn();
  return {
    get,
    getKnown: vi.fn(async (key: string) => ({ value: await get(key), known: true })),
    set: vi.fn(),
    setMany: vi.fn(),
  };
});

// `waitForGateway` is the readiness wait, and it is what these tests drive: the
// polling loop lives in port-probe now (shared with restartGateway's own wait),
// and mocking the whole wait keeps each case a single "is the gateway up at
// this point in the sequence?" predicate rather than a call sequence a fast
// poll could consume. The loop itself is covered in port-probe.test.ts.
vi.mock("@/lib/port-probe", async (orig) => ({
  ...(await orig<typeof import("@/lib/port-probe")>()),
  waitForPortOpen: vi.fn(),
}));

// The Hermes version probe goes through the shared CLI wrapper, so the wrapper
// is the seam: nothing in these tests may spawn a real `hermes`.
const { mockRunHermesCli } = vi.hoisted(() => ({ mockRunHermesCli: vi.fn() }));
vi.mock("@/lib/hermes-cli", () => ({ runHermesCli: mockRunHermesCli }));
const { mockX64Integration, mockX64Install } = vi.hoisted(() => ({
  mockX64Integration: vi.fn(() => false),
  mockX64Install: vi.fn(() => false),
}));
vi.mock("@/lib/x64-integration", () => ({
  hasX64DesktopIntegration: mockX64Integration,
  hasX64Install: mockX64Install,
  X64_DESKTOP_CORE_STEP_TIMEOUT_MS: 6_600_000, X64_DESKTOP_GATEWAY_READY_WAIT_MS: 240_000,
}));
// The owner's rebuild and the UI restart on an install-x64.sh PC: both act on
// THIS process and the real checkout, so they are seams here and are tested on
// their own (x64-install-update.test.ts). Everything else in that module is real.
const { mockRebuildAsOwner, mockRestartUiProcess } = vi.hoisted(() => ({
  mockRebuildAsOwner: vi.fn<(projectDir: string, options?: { onProgress?: (detail: string) => void }) => Promise<void>>(
    async () => {},
  ),
  mockRestartUiProcess: vi.fn((): Promise<never> => new Promise<never>(() => {})),
}));
vi.mock("@/lib/x64-install-update", async (orig) => ({
  ...(await orig<typeof import("@/lib/x64-install-update")>()),
  rebuildAsOwner: mockRebuildAsOwner,
  restartUiProcess: mockRestartUiProcess,
}));

// The TASK-606 marker, mocked so the clears the repair paths owe can be seen.
// `readPluginRepairs` answers `{}`, which is what the real one answers under
// this file's mocked `fs/promises` anyway — so nothing else moves.
const {
  mockClearPluginRepair,
  mockReadPluginRepairs,
  mockClawboxDisabledEntryId,
  mockRecordPluginRepair,
} = vi.hoisted(() => ({
  mockClearPluginRepair: vi.fn(async () => true),
  mockReadPluginRepairs: vi.fn(async () => ({})),
  // Null by default: no row says ClawBox switched anything off, so a payload
  // repair clears the marker without touching the config.
  mockClawboxDisabledEntryId: vi.fn(async (): Promise<string | null> => null),
  // The writer half of the same marker (TASK-738), so the row the owner sees
  // can be asserted without a real `data/plugin-repair.json`.
  mockRecordPluginRepair: vi.fn(async (_row: {
    id: string;
    stage: string;
    reason: string;
    disabled: boolean;
    spec: string;
  }) => {}),
}));
vi.mock("@/lib/plugin-repair", () => ({
  clearPluginRepair: mockClearPluginRepair,
  readPluginRepairs: mockReadPluginRepairs,
  clawboxDisabledEntryId: mockClawboxDisabledEntryId,
  recordPluginRepair: mockRecordPluginRepair,
  // The TASK-1088 half of the same file. Inert here: the after-update retry
  // that calls them is its own module, stubbed below and tested on its own
  // (plugin-repair-after-update.test.ts).
  pluginRepairInProgress: vi.fn(() => false),
  setPluginRepairInProgress: vi.fn(async () => false),
  clearPluginRepairUnlessRefiled: vi.fn(async () => "absent"),
}));

// The retry a core update owes the rows an older core left (TASK-1088). Its
// rule — what is retried, once per core, proved by a gateway that came back —
// is `plugin-repair-after-update.test.ts`'s; what this suite pins is that the
// update RUNS it, after the gateway is known healthy, and hands it the
// update's own quiesce and readiness check.
const { mockRetryAfterCoreUpdate } = vi.hoisted(() => ({
  mockRetryAfterCoreUpdate: vi.fn<(hooks: {
    release: () => Promise<string | null>;
    quiesce: <T>(operation: () => Promise<T>) => Promise<T>;
    holdStop?: <T>(run: () => Promise<T>) => Promise<T>;
    restartAndVerify: () => Promise<void>;
  }) => Promise<{ release: string | null; repaired: string[]; failed: string[] }>>(
    async () => ({ release: null, repaired: [], failed: [] }),
  ),
}));
vi.mock("@/lib/plugin-repair-after-update", () => ({
  retryPluginRepairsAfterCoreUpdate: mockRetryAfterCoreUpdate,
}));

// What the agent databases weigh, which sizes the verify's `doctor --fix`.
// 0 by default — what the real reader answers under this file's mocked
// `fs/promises` — so only the cases about a large box move.
// The migration status the pre-start wrote: none by default, which is what the
// real reader answers under the mocked `fs/promises`.
// Whether doctor's own run is recorded complete for the installed core: no by
// default, so every case below that does not say otherwise keeps the verify's
// full repair after a quiesced root step.
const { mockOpenclawDatabaseBytes, mockReadMigrationStatus, mockDoctorRefusal } = vi.hoisted(() => ({
  mockOpenclawDatabaseBytes: vi.fn<(stateDir: string) => Promise<number>>(async () => 0),
  mockReadMigrationStatus: vi.fn<() => Promise<import("@/lib/openclaw-migration-status").OpenclawMigrationStatus | null>>(
    async () => null,
  ),
  mockDoctorRefusal: vi.fn<() => Promise<string | null>>(async () => "there is no readable migration record"),
}));
vi.mock("@/lib/openclaw-migration-status", async (orig) => ({
  ...(await orig<typeof import("@/lib/openclaw-migration-status")>()),
  openclawDatabaseBytes: mockOpenclawDatabaseBytes,
  readOpenclawMigrationStatus: mockReadMigrationStatus,
  doctorRecordRefusal: mockDoctorRefusal,
}));
// The record of a `doctor --fix` the verify saw complete: the helper run itself
// is openclaw-db-maintenance-lib.test.ts's; here, when it is asked for.
const { mockRecordDoctorComplete, mockMarkDoctorDue } = vi.hoisted(() => ({
  mockRecordDoctorComplete: vi.fn<() => Promise<boolean>>(async () => true),
  mockMarkDoctorDue: vi.fn<() => Promise<boolean>>(async () => true),
}));
vi.mock("@/lib/openclaw-db-maintenance", async (orig) => ({
  ...(await orig<typeof import("@/lib/openclaw-db-maintenance")>()),
  recordOpenclawDoctorComplete: mockRecordDoctorComplete,
  markOpenclawDoctorDue: mockMarkDoctorDue,
}));

// The session check's one network call (TASK-2153): the `chat.history` the
// verify asks the gateway once it listens. Healthy by default — a gateway that
// answers — so only the cases about one that cannot serve sessions move; the
// policy and the restart around it are the real ones.
const { mockMainChatHistory } = vi.hoisted(() => ({
  mockMainChatHistory: vi.fn(async (): Promise<{ sessionKey: string }> => ({ sessionKey: "main" })),
}));
vi.mock("@/lib/openclaw-gateway-ws", async (orig) => ({
  ...(await orig<typeof import("@/lib/openclaw-gateway-ws")>()),
  gatewayWsMainChatHistory: mockMainChatHistory,
}));

// The busy gate's real reads (GitHub #1269): the gateway's WebSocket and the
// coding agent's store. Never the real ones here — a unit test must not ask
// (let alone drain) whatever gateway is listening on this machine. By default
// nothing is active and the gateway does not answer, so the stop is the plain
// one every other case in this file expects. The wait and the drain themselves
// are the real ones.
const { mockActiveAgentWork, mockGatewayCall, mockResumeGatewayAdmission } = vi.hoisted(() => ({
  mockActiveAgentWork: vi.fn(async () => ({ coding: 0, agents: 0, total: 0 })),
  mockGatewayCall: vi.fn(async (method: string, _params: Record<string, unknown>): Promise<Record<string, unknown>> => {
    throw new Error(`no gateway in this test (${method})`);
  }),
  mockResumeGatewayAdmission: vi.fn(async (_suspensionId: string) => {}),
}));
vi.mock("@/lib/update-busy", async (orig) => ({
  ...(await orig<typeof import("@/lib/update-busy")>()),
  activeAgentWork: mockActiveAgentWork,
  gatewayCall: mockGatewayCall,
  resumeGatewayAdmission: mockResumeGatewayAdmission,
}));

// The wait that lets a gateway still starting finish before a planned stop;
// its rule is gateway-start-guard.test.ts's. "Not starting" by default, so
// only the case about it moves; the rest of that module is the real one.
const { mockWaitForGatewayStart } = vi.hoisted(() => ({
  mockWaitForGatewayStart: vi.fn<() => Promise<"not-starting" | "settled" | "timed-out">>(
    async () => "not-starting",
  ),
}));
vi.mock("@/lib/gateway-start-guard", async (orig) => ({
  ...(await orig<typeof import("@/lib/gateway-start-guard")>()),
  waitForGatewayStartBeforeStop: mockWaitForGatewayStart,
}));

import { get, set, setMany } from "@/lib/config-store";
import { GatewayRpcError, GatewayWsUnavailableError } from "@/lib/openclaw-gateway-ws";
import { waitForPortOpen } from "@/lib/port-probe";
import { deferred } from "@/tests/helpers/deferred";
import {
  answerJournalctl,
  cannedJournal,
  journalctlModel,
  numberedEntries,
  type ExecAnswer,
  type JournalEntry,
} from "@/tests/helpers/journalctl-model";
import { OPENCLAW_INSTALL_FAILED_JOURNAL, OPENCLAW_INSTALL_FAILED_REASON } from "@/tests/fixtures/openclaw-install-failed-journal";

const mockGet = vi.mocked(get);
const mockSet = vi.mocked(set);
const mockSetMany = vi.mocked(setMany);
const mockExec = vi.mocked(childProcess.exec);
const mockExecFile = vi.mocked(childProcess.execFile);
const mockReadFile = vi.mocked(fs.readFile);
const mockRealpath = vi.mocked(fs.realpath);
const mockRm = vi.mocked(fs.rm);
const mockExists = vi.mocked(existsSync);
const mockGatewayUp = vi.mocked(waitForPortOpen);
const mockSpawn = vi.mocked(childProcess.spawn);

/**
 * A child that closes 0, for the `spawn` path.
 *
 * `spawnOpenclaw` attaches to `stdout`/`stderr` and resolves on `close`, so the
 * fake needs both streams and the event — nothing more: these cases assert on
 * the ARGV a write was issued with, and the config the write produced is the
 * `readFile` fixture's job.
 */
function fakeChild(): EventEmitter & { stdout: EventEmitter; stderr: EventEmitter } {
  const child = Object.assign(new EventEmitter(), {
    stdout: new EventEmitter(),
    stderr: new EventEmitter(),
  });
  setImmediate(() => child.emit("close", 0));
  return child;
}

/**
 * A box whose rebuild produced a build, and no other readable file.
 *
 * These cases mean "there is nothing else on disk to read", and they used to
 * say it with a blanket ENOENT. An absent `.next/BUILD_ID` is now a failed
 * rebuild in its own right (TASK-709) — nothing is never evidence of a build —
 * so the one file that decides whether the continuation may run has to be
 * stated rather than left to the same rejection as everything else.
 */
function mockRebuiltBox(buildId = "rebuilt-build-id"): void {
  mockReadFile.mockImplementation(async (file) => {
    if (String(file).endsWith("BUILD_ID")) return `${buildId}\n`;
    throw new Error("ENOENT");
  });
}
let execFileFallbackResults: Record<string, { stdout: string; stderr: string } | Error> = {};

function setupExecMock(results: Record<string, { stdout: string; stderr: string } | Error> = {}) {
  // Git used to run through `exec`; it now correctly uses `execFile` argv.
  // Keep one result vocabulary so the behavioral tests below describe the
  // command once while both process mocks can answer during the migration.
  execFileFallbackResults = results;
  mockExec.mockImplementation(((
    cmd: string,
    optsOrCallback?: object | ((error: Error | null, result: { stdout: string; stderr: string }) => void),
    maybeCallback?: (error: Error | null, result: { stdout: string; stderr: string }) => void
  ) => {
    let result: { stdout: string; stderr: string } | Error | undefined;
    for (const k of Object.keys(results)) {
      if (cmd.includes(k)) {
        result = results[k];
        break;
      }
    }

    const callback = typeof optsOrCallback === "function" ? optsOrCallback : maybeCallback;

    if (callback) {
      if (result instanceof Error) {
        callback(result, { stdout: "", stderr: "" });
      } else if (result) {
        callback(null, result);
      } else {
        callback(null, { stdout: "", stderr: "" });
      }
    }

    const returnObj = {
      then: (resolve: (value: { stdout: string; stderr: string }) => void, reject: (err: Error) => void) => {
        if (result instanceof Error) {
          reject(result);
        } else {
          resolve(result || { stdout: "", stderr: "" });
        }
        return returnObj;
      },
      catch: (reject: (err: Error) => void) => {
        if (result instanceof Error) {
          reject(result);
        }
        return returnObj;
      },
    };
    return returnObj as unknown as ReturnType<typeof childProcess.exec>;
  }) as unknown as typeof childProcess.exec);
}

/**
 * A fixed answer, or one computed from the argv — the form the journalctl
 * model (helpers/journalctl-model.ts) needs, since what a journal read returns
 * depends on what it asked for.
 */
type ExecFileAnswer = ExecAnswer | ((cmd: string, args: readonly string[]) => ExecAnswer);

function setupExecFileMock(results: Record<string, ExecFileAnswer> = {}) {
  mockExecFile.mockImplementation(((
    cmd: string,
    args: string[],
    optsOrCallback?: object | ((error: Error | null, result: { stdout: string; stderr: string }) => void),
    maybeCallback?: (error: Error | null, result: { stdout: string; stderr: string }) => void
  ) => {
    const key = `${cmd} ${args.join(" ")}`;

    let result: ExecAnswer | undefined;
    for (const k of [...Object.keys(results), ...Object.keys(execFileFallbackResults)]) {
      if (key.includes(k) || k.includes(cmd)) {
        const answer = results[k] ?? execFileFallbackResults[k];
        result = typeof answer === "function" ? answer(cmd, args) : answer;
        break;
      }
    }

    // The rebuild step's dispatch never returns unless the case answers it with
    // an error: on a box the unit it queues replaces this server, and a test
    // can only model that as a run that stops here (as `mockRestartUiProcess`
    // does for the install-x64.sh restart). Answered with success, it left the
    // run in waitForRebuildToTakeOver for twenty minutes, asking the rebuild
    // unit's Result every 5 s through whichever case came next.
    if (!(result instanceof Error) && args.includes("--no-block") && args.includes("rebuild_reboot")) {
      const replaced = { then: () => replaced, catch: () => replaced };
      return replaced as unknown as ReturnType<typeof childProcess.execFile>;
    }

    const callback = typeof optsOrCallback === "function" ? optsOrCallback : maybeCallback;

    if (callback) {
      if (result instanceof Error) {
        callback(result, { stdout: "", stderr: "" });
      } else if (result) {
        callback(null, result);
      } else {
        callback(null, { stdout: "", stderr: "" });
      }
    }

    const returnObj = {
      then: (resolve: (value: { stdout: string; stderr: string }) => void, reject: (err: Error) => void) => {
        if (result instanceof Error) {
          reject(result);
        } else {
          resolve(result || { stdout: "", stderr: "" });
        }
        return returnObj;
      },
      catch: (reject: (err: Error) => void) => {
        if (result instanceof Error) {
          reject(result);
        }
        return returnObj;
      },
    };
    return returnObj as unknown as ReturnType<typeof childProcess.execFile>;
  }) as unknown as typeof childProcess.execFile);
}

/** `systemctl show` output for the gateway unit, as the start wait asks for it. */
function unitShow(fields: { ActiveState: string; SubState: string; Result?: string; Job?: string; NRestarts?: number }): string {
  const { Result = "success", Job = "", NRestarts = 0, ...rest } = fields;
  return Object.entries({ ...rest, Result, Job, NRestarts }).map(([key, value]) => `${key}=${value}`).join("\n") + "\n";
}

/**
 * Answer the gateway start wait's `systemctl show … -p NRestarts` with
 * `stateAt(read)` (read counts from 0), and every other command the way the
 * execFile mock already in place does.
 */
function answerGatewayStartState(stateAt: (read: number) => string): { reads: () => number } {
  const base = mockExecFile.getMockImplementation() as ((...call: unknown[]) => unknown) | undefined;
  let reads = 0;
  mockExecFile.mockImplementation(((cmd: string, args: string[], ...rest: unknown[]) => {
    if (Array.isArray(args) && args.includes("NRestarts")) {
      const callback = rest.find((part) => typeof part === "function") as
        | ((error: Error | null, result: { stdout: string; stderr: string }) => void)
        | undefined;
      callback?.(null, { stdout: stateAt(reads++), stderr: "" });
      return {};
    }
    return base?.(cmd, args, ...rest);
  }) as unknown as typeof childProcess.execFile);
  return { reads: () => reads };
}

describe("updater", () => {
  let updater: typeof import("@/lib/updater");

  beforeEach(async () => {
    vi.resetModules();
    vi.clearAllMocks();
    mockX64Integration.mockReturnValue(false);
    mockX64Install.mockReturnValue(false);
    mockRebuildAsOwner.mockImplementation(async () => {});
    mockRestartUiProcess.mockImplementation(() => new Promise<never>(() => {}));
    process.env.GATEWAY_HEALTH_WAIT_MS = "1";
    process.env.GATEWAY_RECOVERY_WAIT_MS = "1";
    process.env.GATEWAY_WAIT_INTERVAL_MS = "1";
    process.env.GATEWAY_START_LIMIT_MS = "1";
    process.env.GATEWAY_START_POLL_MS = "1";
    process.env.GATEWAY_START_POLL_MAX_MS = "1";
    process.env.GATEWAY_SESSION_WINDOW_MS = "1";
    process.env.GATEWAY_SESSION_RECOVERY_WINDOW_MS = "1";
    process.env.GATEWAY_SESSION_POLL_MS = "1";
    mockMainChatHistory.mockReset();
    mockMainChatHistory.mockResolvedValue({ sessionKey: "main" });
    mockReadMigrationStatus.mockReset();
    mockReadMigrationStatus.mockResolvedValue(null);
    mockDoctorRefusal.mockReset();
    mockDoctorRefusal.mockResolvedValue("there is no readable migration record");
    // The note install.sh's gateway setup step leaves when it keeps a running
    // gateway: none, and never the machine's own /run.
    process.env.CLAWBOX_GATEWAY_LEFT_RUNNING = nodePath.join(tmpdir(), `clawbox-updater-test-no-note-${process.pid}`);
    // Pin the SKU: the step list is edition-dependent, so without this the
    // expectations below that look for `gateway_verify` would fail on a Hermes
    // box, where it is (correctly) filtered out. Only the edition VALUE is set
    // here — vitest.config.ts already points CLAWBOX_EDITION_FILE at a path
    // that cannot exist, which is what makes process.env authoritative.
    process.env.CLAWBOX_EDITION = "openclaw";

    mockGet.mockResolvedValue(undefined);
    mockSet.mockResolvedValue();
    mockSetMany.mockResolvedValue();
    // A box that got through the rebuild has a BUILD_ID; an absent one is now
    // itself proof the rebuild failed (TASK-709), so the default fixture is a
    // box that DID build and every case about a missing or unchanged build
    // says so explicitly.
    mockReadFile.mockImplementation(async (file) => {
      if (String(file).endsWith("BUILD_ID")) return "rebuilt-build-id\n";
      throw new Error("ENOENT");
    });
    // The FLAT standalone layout — the entry is where it looks like it is.
    // The nested one has a case of its own.
    mockRealpath.mockImplementation((async (p: unknown) => String(p)) as never);
    // Back to their factory defaults (the real existsSync; an rm that throws):
    // a case that overrides one and does not put it back must not hand its
    // files to every case after it.
    mockExists.mockReset();
    mockRm.mockReset();
    mockGatewayUp.mockResolvedValue(true);

    setupExecMock({
      "ls-remote": { stdout: "abc123\trefs/tags/v1.0.0\ndef456\trefs/tags/v1.1.0\n", stderr: "" },
      "symbolic-ref": { stdout: "main\n", stderr: "" },
      "npm view": { stdout: "1.0.0\n", stderr: "" },
    });

    setupExecFileMock({
      ping: { stdout: "", stderr: "" },
      systemctl: { stdout: "", stderr: "" },
      openclaw: { stdout: "1.0.0", stderr: "" },
    });

    updater = await import("@/lib/updater");
  });

  afterEach(() => {
    vi.clearAllMocks();
    vi.unstubAllEnvs();
    delete process.env.GATEWAY_HEALTH_WAIT_MS;
    delete process.env.GATEWAY_RECOVERY_WAIT_MS;
    delete process.env.GATEWAY_WAIT_INTERVAL_MS;
    delete process.env.GATEWAY_START_LIMIT_MS;
    delete process.env.GATEWAY_START_POLL_MS;
    delete process.env.GATEWAY_START_POLL_MAX_MS;
    delete process.env.GATEWAY_SESSION_WINDOW_MS;
    delete process.env.GATEWAY_SESSION_RECOVERY_WINDOW_MS;
    delete process.env.GATEWAY_SESSION_POLL_MS;
    // NOT CLAWBOX_EDITION_FILE — that is a suite-wide guarantee from
    // vitest.config.ts, and deleting it here would leave later files in this
    // worker reading the real /etc/clawbox/edition.env.
    delete process.env.CLAWBOX_EDITION;
  });

  describe("getUpdateState", () => {
    it("returns idle state initially", () => {
      const state = updater.getUpdateState();

      expect(state.phase).toBe("idle");
      expect(state.steps.length).toBeGreaterThan(0);
      expect(state.steps[0].id).toBe("bootstrap_updater");
      expect(state.currentStepIndex).toBe(-1);
    });

    it("returns a copy of the state", () => {
      const state1 = updater.getUpdateState();
      const state2 = updater.getUpdateState();

      expect(state1).not.toBe(state2);
      expect(state1.steps).not.toBe(state2.steps);
    });
  });

  describe("resetUpdateState", () => {
    it("resets state to idle", () => {
      updater.resetUpdateState();

      const state = updater.getUpdateState();
      expect(state.phase).toBe("idle");
      expect(state.steps.every(s => s.status === "pending")).toBe(true);
    });
  });

  /**
   * The run state is this process's memory, and on 2026-09-05 the step that
   * FAILED was the restart — so nothing was going to clear it. System Update
   * adopts such a failure now instead of showing "1 update available" over it,
   * which only works if the owner's Dismiss can reach the server's copy.
   */
  describe("dismissSettledUpdate", () => {
    it("forgets a settled run", async () => {
      // Driven through the post-restart continuation, the way the advisory
      // case above is: a full `startUpdate` never settles in a test, because
      // rebuild_reboot waits to be killed by the restart it asks for.
      setupExecFileMock({
        "clawbox-run-root-step.sh post_update": new Error("systemctl failed"),
        "show clawbox-root-update@post_update.service": { stdout: "failed\n", stderr: "" },
        "/usr/bin/journalctl": { stdout: "Error: rebuild failed (exit 137)\n", stderr: "" },
        ping: { stdout: "", stderr: "" },
        systemctl: { stdout: "", stderr: "" },
        openclaw: { stdout: "1.0.0", stderr: "" },
      });

      vi.resetModules();
      mockSet.mockResolvedValue();
      mockSetMany.mockResolvedValue();
      mockRebuiltBox();
      updater = await import("@/lib/updater");

      updater.resetUpdateState();
      mockGet.mockResolvedValue(true);
      expect(await updater.checkContinuation()).toBe(true);
      await vi.waitFor(() => {
        expect(updater.getUpdateState().phase).toBe("failed");
      });

      await vi.waitFor(async () => {
        expect((await updater.dismissSettledUpdate()).dismissed).toBe(true);
      });
      const state = updater.getUpdateState();
      expect(state.phase).toBe("idle");
      expect(state.steps.every((step) => step.status === "pending")).toBe(true);
    });

    it("refuses while a run owns the box, so it cannot clear a live run's state", async () => {
      updater.resetUpdateState();
      updater.startUpdate();

      expect(await updater.dismissSettledUpdate()).toEqual({
        dismissed: false,
        reason: "in-progress",
        error: "An update is in progress",
      });
      expect(updater.getUpdateState().phase).toBe("running");
    });
  });

  describe("isUpdateCompleted", () => {
    it("returns false when update not completed", async () => {
      mockGet.mockResolvedValue(undefined);

      const completed = await updater.isUpdateCompleted();
      expect(completed).toBe(false);
    });

    it("returns true when update completed", async () => {
      mockGet.mockResolvedValue(true);

      const completed = await updater.isUpdateCompleted();
      expect(completed).toBe(true);
    });
  });

  describe("startUpdate", () => {
    it("starts update when not running", () => {
      updater.resetUpdateState();
      const result = updater.startUpdate();

      expect(result.started).toBe(true);
      expect(result.error).toBeUndefined();
    });

    it("returns error when already running", () => {
      updater.resetUpdateState();
      updater.startUpdate();

      const result = updater.startUpdate();

      expect(result.started).toBe(false);
      expect(result.error).toContain("already in progress");
    });

    it("sets phase to running", () => {
      updater.resetUpdateState();
      updater.startUpdate();

      const state = updater.getUpdateState();
      expect(state.phase).toBe("running");
    });

    it("refuses before step 1 when CLAWBOX_UPDATE_CHANNEL cannot be honoured (TASK-2602)", async () => {
      // On an appliance step 0 is install.sh, which never reads the channel: a
      // value the updater refuses must stop the run BEFORE that step moves the
      // tree, not at the restart step's resolveUpdateBranch.
      vi.stubEnv("CLAWBOX_UPDATE_CHANNEL", "workstaton");
      updater.resetUpdateState();
      expect(updater.startUpdate().started).toBe(true);
      await vi.waitFor(() => expect(updater.getUpdateState().phase).toBe("failed"));

      const state = updater.getUpdateState();
      expect(state.error).toMatch(/"workstaton", which is not an update channel/);
      expect(state.currentStepIndex).toBe(-1);
      expect(state.steps.every((step) => step.status === "pending")).toBe(true);
      const dispatched = mockExecFile.mock.calls
        .map(([cmd, args]) => [cmd, ...((args as string[] | undefined) ?? [])].join(" "))
        .filter((line) => line.includes("root-step") || line.includes("clawbox-root-update@"));
      expect(dispatched).toEqual([]);
    });

    it("a box with no channel override runs step 1 as before (TASK-2602)", async () => {
      updater.resetUpdateState();
      updater.startUpdate();
      await vi.waitFor(() => {
        expect(updater.getUpdateState().steps[0].status).not.toBe("pending");
      });
      expect(updater.getUpdateState().error ?? "").not.toMatch(/update channel/);
    });

    it("uses the root step journal output when a root update step fails", async () => {
      setupExecFileMock({
        "clawbox-run-root-step.sh apt_update": new Error("systemctl failed"),
        // The journal only overrides the error when the unit reports failed.
        "show clawbox-root-update@apt_update.service": { stdout: "failed\n", stderr: "" },
        "/usr/bin/journalctl": cannedJournal([
          "Waiting for apt lock...",
          "E: Could not get lock /var/lib/dpkg/lock-frontend",
        ]),
        ping: { stdout: "", stderr: "" },
        systemctl: { stdout: "", stderr: "" },
        openclaw: { stdout: "1.0.0", stderr: "" },
      });

      vi.resetModules();
      mockGet.mockResolvedValue(undefined);
      mockSet.mockResolvedValue();
      mockSetMany.mockResolvedValue();
      mockRebuiltBox();
      updater = await import("@/lib/updater");

      updater.resetUpdateState();
      updater.startUpdate();
      await vi.waitFor(() => {
        const state = updater.getUpdateState();
        const aptStep = state.steps.find((step) => step.id === "apt_update");
        expect(aptStep?.status).toBe("failed");
      });

      const state = updater.getUpdateState();
      const aptStep = state.steps.find((step) => step.id === "apt_update");
      expect(aptStep?.status).toBe("failed");
      expect(aptStep?.error).toBe("E: Could not get lock /var/lib/dpkg/lock-frontend");
    });

    it("reports THIS attempt's reason, not the one the owner already retried", async () => {
      // The other half of the same defect: the failure reader tails the same
      // persistent journal, and a FAILED unit stays loaded, so its tail runs
      // back through the previous attempt. A retried step killed by its
      // timeout before install.sh printed an error of its own was reported
      // with the FIRST attempt's `Error:` line — getStepFailureLine takes the
      // newest error line in what it is handed, and unbounded that is not
      // necessarily this run's.
      //
      // The mock is the OS: the window this run opened sees only this run.
      let dispatchedAt = 0;
      const previousAttempt = "Error: apt-get update failed (exit 100)";
      const thisAttempt = ["Fetching package lists...", "Killed"];
      setupExecFileMock({
        "show clawbox-root-update@apt_update.service": { stdout: "failed\n", stderr: "" },
        ping: { stdout: "", stderr: "" },
        systemctl: { stdout: "", stderr: "" },
        openclaw: { stdout: "1.0.0", stderr: "" },
      });
      const fallback = mockExecFile.getMockImplementation()!;
      mockExecFile.mockImplementation(((
        cmd: string,
        args: string[],
        optsOrCallback?: object | ((error: Error | null, result: { stdout: string; stderr: string }) => void),
        maybeCallback?: (error: Error | null, result: { stdout: string; stderr: string }) => void,
      ) => {
        const key = `${cmd} ${args.join(" ")}`;
        const callback = typeof optsOrCallback === "function" ? optsOrCallback : maybeCallback;
        const answer = (result: { stdout: string; stderr: string } | Error, delayMs = 0) => {
          const settle = () => {
            if (result instanceof Error) callback?.(result, { stdout: "", stderr: "" });
            else callback?.(null, result);
          };
          if (delayMs > 0) setTimeout(settle, delayMs); else settle();
          const thenable = {
            then: (
              resolve: (value: { stdout: string; stderr: string }) => void,
              reject: (err: Error) => void,
            ) => {
              const finish = () => (result instanceof Error ? reject(result) : resolve(result));
              if (delayMs > 0) setTimeout(finish, delayMs); else finish();
              return thenable;
            },
            catch: () => thenable,
          };
          return thenable as unknown as ReturnType<typeof childProcess.execFile>;
        };

        if (key.includes("clawbox-run-root-step.sh apt_update")) {
          dispatchedAt = Date.now();
          return answer(new Error("systemctl failed"), 25);
        }
        if (key.includes("journalctl") && key.includes("clawbox-root-update@apt_update.service")) {
          const since = Number(/--since @([\d.]+)/.exec(key)?.[1] ?? NaN);
          const bounded = since * 1000 <= dispatchedAt;
          return answer(answerJournalctl(bounded ? thisAttempt : [previousAttempt, ...thisAttempt], args));
        }
        return (fallback as unknown as (
          cmd: string,
          args: string[],
          optsOrCallback?: unknown,
          maybeCallback?: unknown,
        ) => ReturnType<typeof childProcess.execFile>)(cmd, args, optsOrCallback, maybeCallback);
      }) as unknown as typeof childProcess.execFile);

      vi.resetModules();
      mockGet.mockResolvedValue(undefined);
      mockSet.mockResolvedValue();
      mockSetMany.mockResolvedValue();
      mockRebuiltBox();
      updater = await import("@/lib/updater");

      updater.resetUpdateState();
      updater.startUpdate();
      await vi.waitFor(() => {
        const aptStep = updater.getUpdateState().steps.find((step) => step.id === "apt_update");
        expect(aptStep?.status).toBe("failed");
      }, { timeout: 4_000, interval: 25 });

      const aptStep = updater.getUpdateState().steps.find((step) => step.id === "apt_update");
      expect(aptStep?.error).not.toContain("apt-get update failed (exit 100)");
      expect(aptStep?.error).toBe("Killed");
    });

    /**
     * 2026-09-05, on the box: the rebuild was OOM-killed and the failed step
     * recorded "clawbox-root-update@rebuild_reboot.service: Consumed 8.523s CPU
     * time." as the reason — systemd's accounting epilogue, which is ALWAYS the
     * last line after a unit exits — while `Error: rebuild failed (exit 137)`
     * sat four lines above it. The journal below is that tail, sudo/PAM noise
     * and all; the step here is apt_update only because it is the one this
     * harness can drive, the reader is the same one.
     */
    it("raises a warning for a fixup a SUCCEEDED root step skipped", async () => {
      // install.sh's `step_post_update` runs nineteen fixups, every one of them
      // non-fatal by design, and used to report a failure with `|| echo` — the
      // journal and nothing else. The step exits 0, so the run was reported as
      // having worked in full when part of it had not. The failures are
      // re-stated on a `CLAWBOX-WARN:` line now, and this is where it becomes
      // something the OWNER sees.
      setupExecFileMock({
        // The run bound is the step's own dispatch time — asserted on the argv
        // by the case below — so a marker from a previous update, on a box
        // whose journal is persistent, cannot be raised over a clean run.
        "/usr/bin/journalctl": {
          stdout: [
            "Applying system fixups",
            "  Warning: firewall step failed (non-fatal)",
            "CLAWBOX-WARN[post-update-fixups]: these system fixups failed and were skipped: firewall vnc_refresh",
            "clawbox-root-update@apt_update.service: Deactivated successfully.",
          ].join(String.fromCharCode(10)),
          stderr: "",
        },
        ping: { stdout: "", stderr: "" },
        systemctl: { stdout: "", stderr: "" },
        openclaw: { stdout: "1.0.0", stderr: "" },
      });

      vi.resetModules();
      mockGet.mockResolvedValue(undefined);
      mockSet.mockResolvedValue();
      mockSetMany.mockResolvedValue();
      mockRebuiltBox();
      updater = await import("@/lib/updater");

      updater.resetUpdateState();
      updater.startUpdate();
      await vi.waitFor(() => {
        expect(updater.getUpdateState().warnings?.some((w) => w.message.includes("firewall"))).toBe(true);
      });

      const warning = updater.getUpdateState().warnings?.find((w) => w.message.includes("firewall"));
      expect(warning?.message).toContain("vnc_refresh");
      // The marker itself is not the message: the owner reads the sentence.
      expect(warning?.message).not.toContain("CLAWBOX-WARN");
      // And the CODE is install.sh's, so a condition both sides can report —
      // the doctor refusal — collapses to one card rather than two.
      expect(warning?.code).toBe("post-update-fixups");
    });

    /**
     * A marker can be anywhere in a long run: install.sh prints the fixups'
     * one as the LAST line of `post_update`, the doctor refusal mid-run. A
     * `--since T -n 500` read is the run's FIRST 500 entries on journalctl 249
     * and its LAST 500 on 255, so each of them dropped one of the two ends
     * without a word, and the owner was told the update landed whole.
     */
    it.each([
      [249, "last"],
      [249, "first"],
      [255, "last"],
      [255, "first"],
    ] as const)("journalctl %i: raises a marker that is the %s of a run's 600 entries", async (generation, where) => {
      const marker = "CLAWBOX-WARN[post-update-fixups]: these system fixups failed and were skipped: vnc_refresh";
      const filler = numberedEntries(599, (i) => `  Fixup ${i}: done`);
      setupExecFileMock({
        "-u clawbox-root-update@apt_update.service": journalctlModel(
          { "clawbox-root-update@apt_update.service": where === "last" ? [...filler, marker] : [marker, ...filler] },
          generation,
        ),
        ping: { stdout: "", stderr: "" },
        systemctl: { stdout: "", stderr: "" },
        openclaw: { stdout: "1.0.0", stderr: "" },
      });

      vi.resetModules();
      mockGet.mockResolvedValue(undefined);
      mockSet.mockResolvedValue();
      mockSetMany.mockResolvedValue();
      mockRebuiltBox();
      updater = await import("@/lib/updater");

      updater.resetUpdateState();
      updater.startUpdate();
      await vi.waitFor(() => {
        expect(updater.getUpdateState().steps.find((s) => s.id === "apt_update")?.status).toBe("completed");
      });

      const warning = updater.getUpdateState().warnings?.find((w) => w.code === "post-update-fixups");
      expect(warning?.message ?? "no post-update-fixups warning was raised").toContain("vnc_refresh");
    });

    it("raises the marker after systemd has UNLOADED the step's unit", async () => {
      // The shape a box actually has, measured on hardware 2026-09-07: a
      // `clawbox-root-update@<step>.service` instance is started ad hoc and
      // referenced by nothing, so systemd garbage-collects it the moment it
      // exits and `systemctl show -p InvocationID` answers EMPTY — while the
      // marker the step wrote is still in the persistent journal. A reader
      // bound to the invocation id therefore raises nothing on every box,
      // every time, and the owner is told an update landed whole when a fixup
      // was skipped.
      setupExecFileMock({
        InvocationID: { stdout: "\n", stderr: "" },
        // The journal answers by UNIT NAME, which outlives the unit: the
        // entries carry `_SYSTEMD_UNIT` from when they were written.
        "-u clawbox-root-update@apt_update.service": {
          stdout: [
            "Starting ClawBox Root Update Step (apt_update).",
            "  Warning: update_smoke step failed (non-fatal)",
            "CLAWBOX-WARN[post-update-fixups]: these system fixups failed and were skipped: update_smoke",
            "clawbox-root-update@apt_update.service: Deactivated successfully.",
          ].join(String.fromCharCode(10)),
          stderr: "",
        },
        ping: { stdout: "", stderr: "" },
        systemctl: { stdout: "", stderr: "" },
        openclaw: { stdout: "1.0.0", stderr: "" },
      });

      vi.resetModules();
      mockGet.mockResolvedValue(undefined);
      mockSet.mockResolvedValue();
      mockSetMany.mockResolvedValue();
      mockRebuiltBox();
      updater = await import("@/lib/updater");

      updater.resetUpdateState();
      updater.startUpdate();
      await vi.waitFor(() => {
        const step = updater.getUpdateState().steps.find((s) => s.id === "apt_update");
        expect(step?.status).toBe("completed");
      });

      const warning = updater.getUpdateState().warnings?.find((w) => w.code === "post-update-fixups");
      expect(warning, "the skipped fixup never reached the owner").toBeDefined();
      expect(warning?.message).toContain("update_smoke");
    });

    it("opens the marker window BEFORE the step is dispatched, not after", async () => {
      // A guess about WHICH run a marker came from is worse than no warning:
      // the journal is persistent, so an unbounded read answers with the last
      // update's failures over a clean one. Systemd's invocation id used to be
      // that bound and cannot be — it is empty once the instance is collected
      // — so the bound is the step's own start time and the OS does the
      // filtering.
      //
      // Which means the ONE regression that silently restores the original bug
      // is the window being opened after the dispatch instead of before it:
      // every argv assertion still passes and no marker is ever raised again.
      // So the mock is the OS here — it serves the marker only to a window
      // that opened at or before the dispatch — and the dispatch takes a
      // moment, which the millisecond bound is enough to see.
      const runStartedAtSeconds = Math.floor(Date.now() / 1000);
      let dispatchedAt = 0;
      setupExecFileMock({
        ping: { stdout: "", stderr: "" },
        systemctl: { stdout: "", stderr: "" },
        openclaw: { stdout: "1.0.0", stderr: "" },
      });
      const marker = "CLAWBOX-WARN[post-update-fixups]: these system fixups failed and were skipped: firewall";
      const fallback = mockExecFile.getMockImplementation()!;
      mockExecFile.mockImplementation(((
        cmd: string,
        args: string[],
        optsOrCallback?: object | ((error: Error | null, result: { stdout: string; stderr: string }) => void),
        maybeCallback?: (error: Error | null, result: { stdout: string; stderr: string }) => void,
      ) => {
        const key = `${cmd} ${args.join(" ")}`;
        const callback = typeof optsOrCallback === "function" ? optsOrCallback : maybeCallback;
        const answer = (stdout: string, delayMs = 0) => {
          const result = { stdout, stderr: "" };
          const settle = () => callback?.(null, result);
          if (delayMs > 0) setTimeout(settle, delayMs); else settle();
          const thenable = {
            then: (resolve: (value: { stdout: string; stderr: string }) => void) => {
              if (delayMs > 0) setTimeout(() => resolve(result), delayMs); else resolve(result);
              return thenable;
            },
            catch: () => thenable,
          };
          return thenable as unknown as ReturnType<typeof childProcess.execFile>;
        };

        if (key.includes("clawbox-run-root-step.sh apt_update")) {
          dispatchedAt = Date.now();
          return answer("", 25);
        }
        if (key.includes("journalctl") && key.includes("clawbox-root-update@apt_update.service")) {
          const since = Number(/--since @([\d.]+)/.exec(key)?.[1] ?? NaN);
          // The journal answers a window that opened after the step wrote with
          // nothing at all — which is what a box would do. The bound carries
          // milliseconds, so the dispatch only has to take a moment for this
          // to tell a capture before it from one after it.
          return answer(since * 1000 <= dispatchedAt ? marker : "");
        }
        return (fallback as unknown as (
          cmd: string,
          args: string[],
          optsOrCallback?: unknown,
          maybeCallback?: unknown,
        ) => ReturnType<typeof childProcess.execFile>)(cmd, args, optsOrCallback, maybeCallback);
      }) as unknown as typeof childProcess.execFile);

      vi.resetModules();
      mockGet.mockResolvedValue(undefined);
      mockSet.mockResolvedValue();
      mockSetMany.mockResolvedValue();
      mockRebuiltBox();
      updater = await import("@/lib/updater");

      updater.resetUpdateState();
      updater.startUpdate();
      await vi.waitFor(() => {
        const step = updater.getUpdateState().steps.find((s) => s.id === "apt_update");
        expect(step?.status).toBe("completed");
      }, { timeout: 4_000, interval: 25 });

      const warning = updater.getUpdateState().warnings?.find((w) => w.code === "post-update-fixups");
      expect(warning, "the window opened after the step ran — no marker can ever be read").toBeDefined();

      const journalRead = mockExecFile.mock.calls
        .map(([cmd, args]) => `${cmd} ${(args as string[]).join(" ")}`)
        .find((call) =>
          call.includes("journalctl") && call.includes("clawbox-root-update@apt_update.service"),
        );
      // By unit NAME, which outlives the unit systemd has already collected,
      // and never earlier than this run.
      expect(journalRead).toContain("-u clawbox-root-update@apt_update.service");
      const since = /--since @([\d.]+)/.exec(journalRead ?? "")?.[1];
      expect(since, "the read is not bounded to this run").toBeDefined();
      expect(Number(since)).toBeGreaterThanOrEqual(runStartedAtSeconds);
    });

    it("does not raise a line that merely QUOTES the marker", async () => {
      // `step_openclaw_install` prints doctor's whole transcript verbatim, and
      // other steps print git and npm output: a quoted marker is not this box
      // raising a warning.
      setupExecFileMock({
        "/usr/bin/journalctl": {
          stdout: [
            "  doctor said: grep for CLAWBOX-WARN[post-update-fixups]: nothing to see",
            "clawbox-root-update@apt_update.service: Deactivated successfully.",
          ].join(String.fromCharCode(10)),
          stderr: "",
        },
        ping: { stdout: "", stderr: "" },
        systemctl: { stdout: "", stderr: "" },
        openclaw: { stdout: "1.0.0", stderr: "" },
      });

      vi.resetModules();
      mockGet.mockResolvedValue(undefined);
      mockSet.mockResolvedValue();
      mockSetMany.mockResolvedValue();
      mockRebuiltBox();
      updater = await import("@/lib/updater");

      updater.resetUpdateState();
      updater.startUpdate();
      await vi.waitFor(() => {
        expect(updater.getUpdateState().steps.some((s) => s.status === "completed")).toBe(true);
      });

      expect(updater.getUpdateState().warnings?.some((w) => w.message.includes("nothing to see"))).toBeFalsy();
    });

    it("names the step's own error, not systemd's epilogue, when a root step fails", async () => {
      setupExecFileMock({
        "clawbox-run-root-step.sh apt_update": new Error("systemctl failed"),
        "show clawbox-root-update@apt_update.service": { stdout: "failed\n", stderr: "" },
        "/usr/bin/journalctl": cannedJournal([
          "Starting ClawBox Root Update Step (apt_update).",
          "    root : PWD=/ ; USER=clawbox ; COMMAND=/usr/bin/systemctl --user stop kokoro-server.service",
          "pam_unix(sudo:session): session opened for user clawbox(uid=1000) by (uid=0)",
          "Running bun build...",
          "(to clawbox) root on none",
          "Error: rebuild failed (exit 137)",
          "  Restored the previous build; the dashboard answers on :80 again",
          "clawbox-root-update@apt_update.service: Main process exited, code=exited, status=137/n/a",
          "clawbox-root-update@apt_update.service: Failed with result 'exit-code'.",
          "Failed to start ClawBox Root Update Step (apt_update).",
          "clawbox-root-update@apt_update.service: Consumed 8.523s CPU time.",
        ]),
        ping: { stdout: "", stderr: "" },
        systemctl: { stdout: "", stderr: "" },
        openclaw: { stdout: "1.0.0", stderr: "" },
      });

      vi.resetModules();
      mockGet.mockResolvedValue(undefined);
      mockSet.mockResolvedValue();
      mockSetMany.mockResolvedValue();
      mockRebuiltBox();
      updater = await import("@/lib/updater");

      updater.resetUpdateState();
      updater.startUpdate();
      await vi.waitFor(() => {
        expect(updater.getUpdateState().steps.find((s) => s.id === "apt_update")?.status).toBe("failed");
      });

      const aptStep = updater.getUpdateState().steps.find((step) => step.id === "apt_update");
      expect(aptStep?.error).toBe("Error: rebuild failed (exit 137)");
    });

    it("falls back to the step's last own line when nothing said 'Error:'", async () => {
      // Neither systemd's summary nor the sudo session pair the rebuild leaves
      // behind is the reason a step failed, so the fallback has to reach past
      // both to the last thing the STEP itself wrote.
      setupExecFileMock({
        "clawbox-run-root-step.sh apt_update": new Error("systemctl failed"),
        "show clawbox-root-update@apt_update.service": { stdout: "failed\n", stderr: "" },
        "/usr/bin/journalctl": cannedJournal([
          "E: Could not get lock /var/lib/dpkg/lock-frontend",
          "pam_unix(sudo:session): session closed for user clawbox",
          "clawbox-root-update@apt_update.service: Failed with result 'exit-code'.",
          "clawbox-root-update@apt_update.service: Consumed 1.204s CPU time.",
        ]),
        ping: { stdout: "", stderr: "" },
        systemctl: { stdout: "", stderr: "" },
        openclaw: { stdout: "1.0.0", stderr: "" },
      });

      vi.resetModules();
      mockGet.mockResolvedValue(undefined);
      mockSet.mockResolvedValue();
      mockSetMany.mockResolvedValue();
      mockRebuiltBox();
      updater = await import("@/lib/updater");

      updater.resetUpdateState();
      updater.startUpdate();
      await vi.waitFor(() => {
        expect(updater.getUpdateState().steps.find((s) => s.id === "apt_update")?.status).toBe("failed");
      });

      const aptStep = updater.getUpdateState().steps.find((step) => step.id === "apt_update");
      expect(aptStep?.error).toBe("E: Could not get lock /var/lib/dpkg/lock-frontend");
    });

    it("never names install.sh's warning or saved-edits marker as the failure (TASK-3179)", async () => {
      // A cloud VM's web server read only the clawbox-uid lines of the unit,
      // and the last of them was where the local edits were saved: that path
      // was the owner's "error" while git fetch's root-written fatal line was
      // out of sight.
      setupExecFileMock({
        "clawbox-run-root-step.sh apt_update": new Error("systemctl failed"),
        "show clawbox-root-update@apt_update.service": { stdout: "failed\n", stderr: "" },
        "/usr/bin/journalctl": cannedJournal([
          "Fetching origin/main",
          "CLAWBOX-WARN[local-edits-saved]: This box had local changes to its code (1 changed file, 0 new files).",
          "CLAWBOX-LOCAL-EDITS: /tmp/clawbox-local-edits/20261206T083944Z",
          "CLAWBOX-WARN: something else the step said",
          "clawbox-root-update@apt_update.service: Failed with result 'exit-code'.",
        ]),
        ping: { stdout: "", stderr: "" },
        systemctl: { stdout: "", stderr: "" },
        openclaw: { stdout: "1.0.0", stderr: "" },
      });

      vi.resetModules();
      mockGet.mockResolvedValue(undefined);
      mockSet.mockResolvedValue();
      mockSetMany.mockResolvedValue();
      mockRebuiltBox();
      updater = await import("@/lib/updater");

      updater.resetUpdateState();
      updater.startUpdate();
      await vi.waitFor(() => {
        expect(updater.getUpdateState().steps.find((s) => s.id === "apt_update")?.status).toBe("failed");
      });

      const aptStep = updater.getUpdateState().steps.find((step) => step.id === "apt_update");
      expect(aptStep?.error).toBe("Fetching origin/main");
    });

    it("names the OOM kill rather than the progress line that happened to be last", async () => {
      // TASK-1022, reproduced on an 8 GB Jetson: the rebuild was killed for
      // memory, so the shell never reached its own `Error:` branch and there
      // was no sentence to find. The fallback then showed an unrelated
      // progress line — an owner was told "Rebuild failed: Swapfile already
      // active: 4G" about a build the kernel had killed. systemd's epitaph is
      // the only record of that kill, and the filter above drops it precisely
      // because it carries the unit name, so it has to be read separately.
      setupExecFileMock({
        "clawbox-run-root-step.sh apt_update": new Error("systemctl failed"),
        "show clawbox-root-update@apt_update.service": { stdout: "failed\n", stderr: "" },
        "/usr/bin/journalctl": cannedJournal([
          "  Swapfile already active: 4G",
          "  Memory available for the build: 712 MB (was 690 MB)",
          "Running bun build...",
          "clawbox-root-update@apt_update.service: Main process exited, code=killed, status=9/KILL",
          // systemd's cgroup OOM verdict — the evidence, not the inference.
          "clawbox-root-update@apt_update.service: Failed with result 'oom-kill'.",
          "clawbox-root-update@apt_update.service: Consumed 611.183s CPU time.",
        ]),
        ping: { stdout: "", stderr: "" },
        systemctl: { stdout: "", stderr: "" },
        openclaw: { stdout: "1.0.0", stderr: "" },
      });

      vi.resetModules();
      mockGet.mockResolvedValue(undefined);
      mockSet.mockResolvedValue();
      mockSetMany.mockResolvedValue();
      mockRebuiltBox();
      updater = await import("@/lib/updater");

      updater.resetUpdateState();
      updater.startUpdate();
      await vi.waitFor(() => {
        expect(updater.getUpdateState().steps.find((s) => s.id === "apt_update")?.status).toBe("failed");
      });

      const aptStep = updater.getUpdateState().steps.find((step) => step.id === "apt_update");
      expect(aptStep?.error).toContain("OOM killer");
      expect(aptStep?.error).toContain("ran out of memory");
      // The line the old fallback would have picked.
      expect(aptStep?.error).not.toBe("Running bun build...");
    });

    it("names the fixup that failed when post_update fails on what it recorded", async () => {
      // Hermes box, 2026-10-13: post_update's `openclaw_tts` recorded a failure
      // and the update failed — but the owner was shown a fixup's success line,
      // not `openclaw_tts`. The sub-step's own ERROR is printed long before the
      // step ends, the reason is read from the unit's last 40 journal lines,
      // and nothing at the end said which fixup it was. Fed with what the REAL
      // `--step` dispatch block prints, so the test cannot agree with itself.
      const { spawnSync } = await vi.importActual<typeof import("node:child_process")>("node:child_process");
      const installSh = readFileSync(nodePath.join(process.cwd(), "install.sh"), "utf-8");
      const fn = (name: string) => {
        const at = installSh.indexOf(`${name}() {`);
        return installSh.slice(at, installSh.indexOf("\n}", at) + 2);
      };
      const at = installSh.indexOf('if [ "${1:-}" = "--step" ]; then');
      const program = [
        "exec 2>&1",
        "set -euo pipefail",
        'PROJECT_DIR="/home/clawbox/clawbox"',
        "PROVISION_FAILURES=()",
        'PROVISION_RUN_ID="test-run"',
        fn("record_provision_failure"),
        fn("provision_repair_step"),
        "write_provision_status() { :; }",
        "DISPATCH_STEPS=(post_update)",
        "step_post_update() {",
        '  echo "  ERROR: the on-device voice was NOT registered with Hermes — could not write the clawbox-local provider definition"',
        "  record_provision_failure openclaw_tts",
        // The fixups after it: gateway setup, embeddings, the model, smokes.
        '  local i; for i in $(seq 1 45); do echo "  Fixup $i: done"; done',
        "}",
        installSh.slice(at, installSh.indexOf("\nfi\n", at) + 4),
      ].join("\n");
      const dispatched = spawnSync("bash", ["-c", program, "bash", "--step", "post_update"], { encoding: "utf-8" });
      expect(dispatched.status, dispatched.stdout).not.toBe(0);
      // The run as the journal holds it, systemd's epilogue last; the reader
      // asks for the newest 40 entries itself.
      const journal = [
        ...dispatched.stdout.split("\n").filter(Boolean),
        "clawbox-root-update@post_update.service: Main process exited, code=exited, status=1/FAILURE",
        "clawbox-root-update@post_update.service: Failed with result 'exit-code'.",
        "clawbox-root-update@post_update.service: Consumed 9min 3.112s CPU time.",
      ];

      setupExecFileMock({
        "clawbox-run-root-step.sh post_update": new Error("systemctl failed"),
        "show clawbox-root-update@post_update.service": { stdout: "failed\n", stderr: "" },
        "/usr/bin/journalctl": cannedJournal(journal),
        ping: { stdout: "", stderr: "" },
        systemctl: { stdout: "", stderr: "" },
        openclaw: { stdout: "1.0.0", stderr: "" },
      });

      vi.resetModules();
      mockSet.mockResolvedValue();
      mockSetMany.mockResolvedValue();
      mockRebuiltBox();
      updater = await import("@/lib/updater");

      updater.resetUpdateState();
      mockGet.mockResolvedValue(true);
      expect(await updater.checkContinuation()).toBe(true);
      await vi.waitFor(() => {
        expect(updater.getUpdateState().phase).toBe("failed");
      });

      const postStep = updater.getUpdateState().steps.find((step) => step.id === "post_update");
      expect(postStep?.status).toBe("failed");
      expect(postStep?.error, `the reason does not name the fixup that failed:\n${journal.join("\n")}`).toMatch(/^Error: .*openclaw_tts/);
      // The owner reads this line: the step, not an operator's command or path.
      expect(postStep?.error).not.toMatch(/sudo|\/home\//);
    });

    it("never hands the owner the dispatch verdict's banner or run id as the reason", async () => {
      // A step that recorded a fixup's failure and then died on its own without
      // an `Error:` line ends its journal with the dispatch trap's banner and
      // `[provision-…]` markers. root-step-follow.ts never treated those as a
      // reason; this reader took the last of them, the run id.
      const journal = [
        "  Polkit rules installed (NetworkManager only; root steps go through sudo)",
        "  Copying the voice units",
        "  ############################################################",
        "  # PROVISIONING INCOMPLETE — step post_update reported errors.",
        "  # Steps that failed: openclaw_tts",
        "  # Re-run:  sudo bash /home/clawbox/clawbox/install.sh --step openclaw_tts",
        "  ############################################################",
        "[provision-status] INCOMPLETE (openclaw_tts)",
        "[provision-run] 20261013T183500Z-4242",
        "clawbox-root-update@post_update.service: Main process exited, code=exited, status=1/FAILURE",
        "clawbox-root-update@post_update.service: Failed with result 'exit-code'.",
      ];
      setupExecFileMock({
        "clawbox-run-root-step.sh post_update": new Error("systemctl failed"),
        "show clawbox-root-update@post_update.service": { stdout: "failed\n", stderr: "" },
        "/usr/bin/journalctl": cannedJournal(journal),
        ping: { stdout: "", stderr: "" },
        systemctl: { stdout: "", stderr: "" },
        openclaw: { stdout: "1.0.0", stderr: "" },
      });

      vi.resetModules();
      mockSet.mockResolvedValue();
      mockSetMany.mockResolvedValue();
      mockRebuiltBox();
      updater = await import("@/lib/updater");

      updater.resetUpdateState();
      mockGet.mockResolvedValue(true);
      expect(await updater.checkContinuation()).toBe(true);
      await vi.waitFor(() => {
        expect(updater.getUpdateState().phase).toBe("failed");
      });

      const postStep = updater.getUpdateState().steps.find((step) => step.id === "post_update");
      expect(postStep?.error).toBe("Copying the voice units");
    });

    it("does NOT claim memory for a SIGKILL the journal does not attribute", async () => {
      // A stop timeout, `systemctl kill`, a watchdog and an operator all land
      // as signal 9 / exit 137. Reporting "the device ran out of memory" over
      // any of those sends the owner after a problem they do not have, so the
      // sentence names memory only on systemd's own `result 'oom-kill'`.
      setupExecFileMock({
        "clawbox-run-root-step.sh apt_update": new Error("systemctl failed"),
        "show clawbox-root-update@apt_update.service": { stdout: "failed\n", stderr: "" },
        "/usr/bin/journalctl": cannedJournal([
          "Running bun build...",
          "clawbox-root-update@apt_update.service: Main process exited, code=killed, status=9/KILL",
          "clawbox-root-update@apt_update.service: Failed with result 'signal'.",
        ]),
        ping: { stdout: "", stderr: "" },
        systemctl: { stdout: "", stderr: "" },
        openclaw: { stdout: "1.0.0", stderr: "" },
      });

      vi.resetModules();
      mockGet.mockResolvedValue(undefined);
      mockSet.mockResolvedValue();
      mockSetMany.mockResolvedValue();
      mockRebuiltBox();
      updater = await import("@/lib/updater");

      updater.resetUpdateState();
      updater.startUpdate();
      await vi.waitFor(() => {
        expect(updater.getUpdateState().steps.find((s) => s.id === "apt_update")?.status).toBe("failed");
      });

      const error = updater.getUpdateState().steps.find((s) => s.id === "apt_update")?.error;
      // The kill is still reported — it is the only thing that happened.
      expect(error).toContain("SIGKILL, exit 137");
      expect(error).not.toContain("ran out of memory");
      // And it is "the step": this line serves every root step, not just a build.
      expect(error).not.toContain("the build");
    });

    it("reads a signalled CHILD's 128+N the same way as a signalled shell", async () => {
      // `code=exited, status=137` is the shell reporting a child the kernel
      // killed; `code=killed, status=9` is the shell itself being killed. Both
      // are the same fact for an owner, and only one of them was ever likely
      // to leave an `Error:` line behind.
      setupExecFileMock({
        "clawbox-run-root-step.sh apt_update": new Error("systemctl failed"),
        "show clawbox-root-update@apt_update.service": { stdout: "failed\n", stderr: "" },
        "/usr/bin/journalctl": cannedJournal([
          "Running bun build...",
          "clawbox-root-update@apt_update.service: Main process exited, code=exited, status=137/n/a",
          "clawbox-root-update@apt_update.service: Failed with result 'oom-kill'.",
          "clawbox-root-update@apt_update.service: Consumed 611.183s CPU time.",
        ]),
        ping: { stdout: "", stderr: "" },
        systemctl: { stdout: "", stderr: "" },
        openclaw: { stdout: "1.0.0", stderr: "" },
      });

      vi.resetModules();
      mockGet.mockResolvedValue(undefined);
      mockSet.mockResolvedValue();
      mockSetMany.mockResolvedValue();
      mockRebuiltBox();
      updater = await import("@/lib/updater");

      updater.resetUpdateState();
      updater.startUpdate();
      await vi.waitFor(() => {
        expect(updater.getUpdateState().steps.find((s) => s.id === "apt_update")?.status).toBe("failed");
      });

      expect(updater.getUpdateState().steps.find((s) => s.id === "apt_update")?.error)
        .toContain("ran out of memory");
    });

    it("reports a budget overrun instead of the journal when a root step times out", async () => {
      // execFile kills the blocking `systemctl start` when OUR timeout
      // expires (err.killed) — the unit itself usually keeps running. The
      // journal's last line at that moment is just whatever fixup finished
      // most recently and must NOT be presented as the failure.
      const timeoutErr = Object.assign(new Error("Command failed"), { killed: true });
      setupExecFileMock({
        "clawbox-run-root-step.sh apt_update": timeoutErr,
        "show clawbox-root-update@apt_update.service": { stdout: "success\n", stderr: "" },
        "/usr/bin/journalctl": {
          stdout: "Linkdown routing sysctl installed\n",
          stderr: "",
        },
        ping: { stdout: "", stderr: "" },
        systemctl: { stdout: "", stderr: "" },
        openclaw: { stdout: "1.0.0", stderr: "" },
      });

      vi.resetModules();
      mockGet.mockResolvedValue(undefined);
      mockSet.mockResolvedValue();
      mockSetMany.mockResolvedValue();
      mockRebuiltBox();
      updater = await import("@/lib/updater");

      updater.resetUpdateState();
      updater.startUpdate();
      await vi.waitFor(() => {
        const state = updater.getUpdateState();
        const aptStep = state.steps.find((step) => step.id === "apt_update");
        expect(aptStep?.status).toBe("failed");
      });

      const aptStep = updater.getUpdateState().steps.find((step) => step.id === "apt_update");
      expect(aptStep?.error).toContain("was still running after");
      expect(aptStep?.error).not.toContain("Linkdown");
    });

    it("treats a post_update budget overrun as advisory — the update still completes", async () => {
      // post_update's content is non-fatal by design (every fixup is
      // `|| warn`); an overrun just means cold caches made it slow. Failing
      // the whole update over it painted "Update failed" (with a Retry that
      // re-runs everything) on a successful update.
      const timeoutErr = Object.assign(new Error("Command failed"), { killed: true });
      setupExecFileMock({
        "clawbox-run-root-step.sh post_update": timeoutErr,
        "show clawbox-root-update@post_update.service -p ActiveState": { stdout: "inactive\n", stderr: "" },
        "show clawbox-root-update@post_update.service -p Result": { stdout: "success\n", stderr: "" },
        ping: { stdout: "", stderr: "" },
        systemctl: { stdout: "", stderr: "" },
        openclaw: { stdout: "1.0.0", stderr: "" },
      });

      vi.resetModules();
      mockGet.mockResolvedValue(undefined);
      mockSet.mockResolvedValue();
      mockSetMany.mockResolvedValue();
      mockRebuiltBox();
      updater = await import("@/lib/updater");

      // Drive it through the post-restart continuation: resumes at post_update.
      updater.resetUpdateState();
      mockGet.mockResolvedValue(true);
      const result = await updater.checkContinuation();
      expect(result).toBe(true);

      await vi.waitFor(() => {
        expect(updater.getUpdateState().phase).toBe("completed");
      });
      const postStep = updater.getUpdateState().steps.find((step) => step.id === "post_update");
      expect(postStep?.status).toBe("completed");
      const calls = mockExecFile.mock.calls.map(([cmd, args]) =>
        `${cmd} ${(args as string[]).join(" ")}`,
      );
      const settleIndex = calls.findIndex((call) =>
        call.includes("show clawbox-root-update@post_update.service -p ActiveState --value"),
      );
      const firstUnmaskIndex = calls.findIndex((call) =>
        call.includes("clawbox-gateway-maintenance.sh leave"),
      );
      expect(settleIndex).toBeGreaterThanOrEqual(0);
      expect(firstUnmaskIndex).toBeGreaterThan(settleIndex);
      expect(mockSetMany).toHaveBeenCalledWith(
        expect.objectContaining({ update_completed: true }),
      );
    });

    it.each(["completion", "warning cleanup"])("does not publish completion before %s persistence succeeds", async (stage) => {
      vi.resetModules();
      mockGet.mockResolvedValue(undefined);
      mockSet.mockResolvedValue();
      mockSetMany.mockResolvedValue();
      mockRebuiltBox();
      updater = await import("@/lib/updater");
      updater.resetUpdateState();
      let rejectWrite!: (reason: Error) => void;
      let held = false;
      const hold = () => { held = true; return new Promise<void>((_, reject) => { rejectWrite = reject; }); };
      if (stage === "completion") {
        mockSetMany.mockImplementation(async (values) => {
          if (values.update_completed === true) await hold();
        });
      } else {
        mockSet.mockImplementation(async (key, value) => {
          if (key === "update_warnings" && value === undefined) await hold();
        });
      }
      mockGet.mockResolvedValue(true);
      expect(await updater.checkContinuation()).toBe(true);
      await vi.waitFor(() => expect(held).toBe(true));
      const phaseDuringWrite = updater.getUpdateState().phase;
      const completionPublished = mockSetMany.mock.calls.some(([values]) => values.update_completed === true);
      rejectWrite(new Error("disk write failed"));
      await vi.waitFor(() => expect(updater.getUpdateState().phase).toBe("failed"));
      expect(phaseDuringWrite).toBe("running");
      if (stage === "warning cleanup") expect(completionPublished).toBe(false);
      expect(updater.getUpdateState().error).toContain("disk write failed");
    });

    it("clears the interruption record in the same write that records the completion", async () => {
      // Any reader that finds "locked, nothing left to resume, not completed"
      // stamps `update_interrupted_at` — and that is exactly what the SECOND
      // half of an ordinary update looks like from a process that is not the
      // one running it. A completion that leaves the record standing is the
      // false failure of 2026-09-06: the box answered "Update failed", every
      // step pending, over an update that had finished 71 seconds later.
      vi.resetModules();
      mockGet.mockResolvedValue(undefined);
      mockSet.mockResolvedValue();
      mockSetMany.mockResolvedValue();
      mockRebuiltBox();
      updater = await import("@/lib/updater");

      updater.resetUpdateState();
      mockGet.mockResolvedValue(true);
      expect(await updater.checkContinuation()).toBe(true);
      await vi.waitFor(() => {
        expect(updater.getUpdateState().phase).toBe("completed");
      });

      expect(mockSetMany).toHaveBeenCalledWith(
        expect.objectContaining({ update_completed: true, update_interrupted_at: undefined }),
      );
    });

    /**
     * TASK-757. Measured on the OpenClaw box on 2026-09-07 at beta `21539548`,
     * after a clean in-app update: `phase: "completed"`, `error: null`, and two
     * warnings that were false about the box as it then was — the second of
     * them ending in "run Update to realign", over the run that had just
     * realigned it.
     *
     * They are the PRE-RUN diagnosis, kept on purpose (a box 71 commits behind
     * its own pin must not update in silence) and never re-asked once the run
     * succeeded. Both codes describe a tree step 1 moved and the rebuild
     * replaced, so a finished run has to retire them — on a POSITIVE verdict
     * per axis, never on the absence of a code.
     */
    describe("the drift warnings a finished run resolved", () => {
      const OLD_SHA = "673817a8e0a1b2c3d4e5f60718293a4b5c6d7e8f";
      const NEW_SHA = "21539548c554b30799ad6e19a94213e26eb23f2f";
      /** Exactly what the box answered, as the run restored it from disk. */
      const capturedBeforeStepOne = JSON.stringify([
        {
          code: "checkout-behind-pin",
          message: `The code on disk (${OLD_SHA.slice(0, 7)}) is not the tested commit for beta (${NEW_SHA.slice(0, 7)}).`,
        },
        {
          code: "build-from-other-commit",
          message: `This box is running a build made from ${OLD_SHA.slice(0, 7)} but the code on disk is ${NEW_SHA.slice(0, 7)} — run Update to realign.`,
        },
      ]);

      const buildInfo = JSON.stringify({
        commit: NEW_SHA,
        shortCommit: NEW_SHA.slice(0, 7),
        branch: "beta",
        dirty: false,
        untracked: 0,
        committedAt: "2026-09-07T00:42:00Z",
        builtAt: "2026-09-07T00:54:17Z",
        buildId: "rebuilt-build-id",
        node: "v22.0.0",
        bun: "1.2.10",
        packageVersion: "3.10.0",
        hermesPin: null,
        openclawPin: null,
      });

      /**
       * The box AFTER the run: the rebuild stamped the commit the checkout is
       * on, `.update-branch` names the branch, and `origin/beta` resolves to
       * that same commit — so BOTH axes are a measured "match" rather than a
       * pin nothing could look up. `builtAt` is what keeps this read off
       * `fs/promises.stat`, which this file does not mock.
       */
      function boxAfterTheRun(buildInfoBody: string | Promise<string> = buildInfo): void {
        mockReadFile.mockImplementation(async (file) => {
          const p = String(file);
          if (p.endsWith("BUILD_ID")) return "rebuilt-build-id\n";
          if (p.endsWith(".update-branch")) return "beta\n";
          if (p.endsWith("build-info.json")) return buildInfoBody;
          throw new Error("ENOENT");
        });
      }

      function gitAnswers(over: Record<string, { stdout: string; stderr: string } | Error> = {}) {
        setupExecFileMock({
          "rev-parse --abbrev-ref HEAD": { stdout: "beta\n", stderr: "" },
          "rev-parse HEAD": { stdout: `${NEW_SHA}\n`, stderr: "" },
          "status --porcelain": { stdout: "", stderr: "" },
          "log -1 --format": { stdout: "2026-09-07T00:42:00+03:00\n", stderr: "" },
          "origin/beta": { stdout: `${NEW_SHA}\n`, stderr: "" },
          ...over,
          ping: { stdout: "", stderr: "" },
          systemctl: { stdout: "", stderr: "" },
          openclaw: { stdout: "1.0.0", stderr: "" },
        });
      }

      async function loadWithBaseline(): Promise<void> {
        vi.resetModules();
        mockSet.mockResolvedValue();
        mockSetMany.mockResolvedValue();
        mockGet.mockImplementation(async (key: string) =>
          key === "update_warnings" ? capturedBeforeStepOne : true);
        updater = await import("@/lib/updater");
        updater.resetUpdateState();
      }

      it("retires them once the run has resolved them", async () => {
        boxAfterTheRun();
        gitAnswers();
        await loadWithBaseline();

        expect(await updater.checkContinuation()).toBe(true);
        await vi.waitFor(() => {
          expect(updater.getUpdateState().phase).toBe("completed");
        });

        const warnings = updater.getUpdateState().warnings ?? [];
        const codes = warnings.map((w) => w.code);
        expect(codes, "a finished update must not still be reporting the tree it replaced")
          .not.toContain("checkout-behind-pin");
        expect(codes).not.toContain("build-from-other-commit");
        // The sentence the owner acted on.
        expect(warnings.filter((w) => w.message.includes("run Update"))).toEqual([]);
        // Kept, in the past tense, as the run's own history — with the shas.
        const history = warnings.find((w) => w.code === "drift-resolved");
        expect(history?.message, JSON.stringify(warnings)).toMatch(/^When this update started: /);
        expect(history?.message).toContain(OLD_SHA.slice(0, 7));
      });

      it("keeps them when the tested commit could not be looked up", async () => {
        // `collectBuildIdentity` never throws: a failed `git rev-parse
        // origin/beta` arrives as `checkoutVsPin: "unknown"` with NO code. An
        // absent code is not evidence that the run realigned anything, and
        // retiring on it would be the false success this card is about, in the
        // other direction.
        boxAfterTheRun();
        gitAnswers({ "origin/beta": new Error("fatal: could not read origin/beta") });
        await loadWithBaseline();

        expect(await updater.checkContinuation()).toBe(true);
        await vi.waitFor(() => {
          expect(updater.getUpdateState().phase).toBe("completed");
        });

        const warnings = updater.getUpdateState().warnings ?? [];
        expect(warnings.map((w) => w.code)).toContain("checkout-behind-pin");
        // The build axis WAS measured, so its own warning still goes.
        expect(warnings.map((w) => w.code)).not.toContain("build-from-other-commit");
      });

      it("does not publish `completed` until the re-measurement has answered", async () => {
        // The status route answers with this state object verbatim for any
        // non-idle phase, and the panel stops polling on the first answer that
        // is not `running`. A `completed` written before the measurement would
        // therefore latch the pre-run warnings on the completion card until the
        // owner reloaded the page — the very defect, surviving its own fix.
        const gate = deferred<string>();
        boxAfterTheRun(gate.promise);
        gitAnswers();
        await loadWithBaseline();

        expect(await updater.checkContinuation()).toBe(true);
        await vi.waitFor(() => {
          expect(
            mockReadFile.mock.calls.some(([f]) => String(f).endsWith("build-info.json")),
            "the run should have reached the re-measurement",
          ).toBe(true);
        });

        expect(
          updater.getUpdateState().phase,
          "the phase must not be published while the measurement is still out",
        ).toBe("running");

        gate.resolve(buildInfo);
        await vi.waitFor(() => {
          expect(updater.getUpdateState().phase).toBe("completed");
        });
        expect(updater.getUpdateState().warnings?.map((w) => w.code))
          .not.toContain("checkout-behind-pin");
      });

      it("keeps them live when the run FAILED — nothing was realigned", async () => {
        boxAfterTheRun();
        gitAnswers();
        await loadWithBaseline();
        // `gateway_verify` is failFast: the second half stops there.
        mockGatewayUp.mockResolvedValue(false);

        expect(await updater.checkContinuation()).toBe(true);
        await vi.waitFor(() => {
          expect(updater.getUpdateState().phase).toBe("failed");
        });

        expect(updater.getUpdateState().warnings?.map((w) => w.code))
          .toEqual(["checkout-behind-pin", "build-from-other-commit"]);
      });
    });

    it("does not stop the gateway while its pre-start is still running", async () => {
      // At boot clawbox-gateway.service and clawbox-setup.service start
      // together, and the gateway's ExecStartPre (gateway-pre-start.sh) can
      // spend minutes in a plugin install on a cold box. The second half of
      // an update is resumed from boot now, and its first act is to quiesce
      // the gateway — `systemctl stop` on a unit in `start-pre` kills that
      // migration halfway, the very thing the pre-start budget exists to
      // prevent. The quiesce has to let the pre-start finish first.
      const preStart = { stdout: "start-pre\n", stderr: "" };
      setupExecFileMock({
        "show clawbox-gateway.service -p SubState": preStart,
        "clawbox-run-root-step.sh post_update": { stdout: "", stderr: "" },
        ping: { stdout: "", stderr: "" },
        systemctl: { stdout: "", stderr: "" },
        openclaw: { stdout: "1.0.0", stderr: "" },
      });
      // The first query sees the pre-start running; every later one sees it
      // done (the mock reads `preStart` at call time).
      const answer = mockExecFile.getMockImplementation()!;
      let preStartQueries = 0;
      mockExecFile.mockImplementation(((cmd: string, args: string[], ...rest: unknown[]) => {
        if (args.join(" ").includes("clawbox-gateway.service -p SubState") && preStartQueries++ > 0) {
          preStart.stdout = "running\n";
        }
        return (answer as (...a: unknown[]) => unknown)(cmd, args, ...rest);
      }) as unknown as typeof childProcess.execFile);

      updater.resetUpdateState();
      mockGet.mockResolvedValue(true);
      expect(await updater.checkContinuation()).toBe(true);
      await vi.waitFor(() => {
        expect(updater.getUpdateState().phase).toBe("completed");
      });

      const calls = mockExecFile.mock.calls.map(([cmd, args]) =>
        `${cmd} ${(args as string[]).join(" ")}`,
      );
      const firstMask = calls.findIndex((call) => call.includes("clawbox-gateway-maintenance.sh enter"));
      const firstStop = calls.findIndex((call) => call.includes("systemctl stop clawbox-gateway.service"));
      const subStateQueries = calls
        .map((call, index) => call.includes("show clawbox-gateway.service -p SubState --value") ? index : -1)
        .filter((index) => index >= 0);
      expect(firstMask).toBeGreaterThan(-1);
      expect(firstStop).toBeGreaterThan(firstMask);
      // Masked first (nothing can enter start-pre behind the wait), then
      // asked, saw the pre-start running, asked again, and only then stopped.
      expect(subStateQueries[0]).toBeGreaterThan(firstMask);
      expect(subStateQueries.filter((index) => index < firstStop).length).toBeGreaterThanOrEqual(2);
    });

    it("does not stop the gateway while it is still starting, nor in the moment after", async () => {
      // Out of its pre-start is not started: Type=simple goes straight to
      // `running`, and the core runs its startup sidecars and channels for
      // half a minute after. A stop in that window waits out the unit's whole
      // TimeoutStopSec (the core's Telegram provider starts after the SIGTERM
      // and holds shutdown to its deadline), so the quiesce lets the start
      // finish first, masked, so nothing can start the unit behind the wait.
      setupExecFileMock({
        "show clawbox-gateway.service -p SubState": { stdout: "running\n", stderr: "" },
        "clawbox-run-root-step.sh post_update": { stdout: "", stderr: "" },
        ping: { stdout: "", stderr: "" },
        systemctl: { stdout: "", stderr: "" },
        openclaw: { stdout: "1.0.0", stderr: "" },
      });
      const start = deferred<"settled">();
      mockWaitForGatewayStart.mockImplementationOnce(() => start.promise);
      const calls = () => mockExecFile.mock.calls.map(([cmd, args]) => `${cmd} ${(args as string[]).join(" ")}`);

      updater.resetUpdateState();
      mockGet.mockResolvedValue(true);
      expect(await updater.checkContinuation()).toBe(true);
      await vi.waitFor(() => expect(mockWaitForGatewayStart).toHaveBeenCalled());
      const masked = calls().findIndex((call) => call.includes("clawbox-gateway-maintenance.sh enter"));
      expect(masked).toBeGreaterThan(-1);
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(calls().some((call) => call.includes("systemctl stop clawbox-gateway.service"))).toBe(false);

      start.resolve("settled");
      await vi.waitFor(() => {
        expect(updater.getUpdateState().phase).toBe("completed");
      });
      const stop = calls().findIndex((call) => call.includes("systemctl stop clawbox-gateway.service"));
      expect(stop).toBeGreaterThan(masked);
    });

    it("keeps waiting when the pre-start state cannot be read", async () => {
      // A `systemctl show` that times out under a cold box's load says
      // nothing about the pre-start. Treating "unanswered" as "finished"
      // would stop the gateway mid-migration on exactly the boot this wait
      // exists for. Ask again; stop only once the unit is seen out of
      // `start-pre`.
      const preStart = { stdout: "start-pre\n", stderr: "" };
      setupExecFileMock({
        "show clawbox-gateway.service -p SubState": preStart,
        "clawbox-run-root-step.sh post_update": { stdout: "", stderr: "" },
        ping: { stdout: "", stderr: "" },
        systemctl: { stdout: "", stderr: "" },
        openclaw: { stdout: "1.0.0", stderr: "" },
      });
      const answer = mockExecFile.getMockImplementation()!;
      const answers = [new Error("systemctl timed out"), { stdout: "start-pre\n", stderr: "" }, { stdout: "running\n", stderr: "" }];
      let query = 0;
      mockExecFile.mockImplementation(((cmd: string, args: string[], ...rest: unknown[]) => {
        if (args.join(" ").includes("clawbox-gateway.service -p SubState")) {
          const next = answers[Math.min(query++, answers.length - 1)];
          if (next instanceof Error) {
            const callback = rest.find((arg) => typeof arg === "function") as
              ((error: Error | null, result: { stdout: string; stderr: string }) => void) | undefined;
            callback?.(next, { stdout: "", stderr: "" });
            return { then: (_: unknown, reject: (err: Error) => void) => reject(next) };
          }
          preStart.stdout = next.stdout;
        }
        return (answer as (...a: unknown[]) => unknown)(cmd, args, ...rest);
      }) as unknown as typeof childProcess.execFile);

      updater.resetUpdateState();
      mockGet.mockResolvedValue(true);
      expect(await updater.checkContinuation()).toBe(true);
      await vi.waitFor(() => {
        expect(updater.getUpdateState().phase).toBe("completed");
      });

      const calls = mockExecFile.mock.calls.map(([cmd, args]) =>
        `${cmd} ${(args as string[]).join(" ")}`,
      );
      const firstStop = calls.findIndex((call) => call.includes("systemctl stop clawbox-gateway.service"));
      const subStateQueriesBeforeStop = calls
        .slice(0, firstStop)
        .filter((call) => call.includes("show clawbox-gateway.service -p SubState --value"));
      expect(firstStop).toBeGreaterThan(-1);
      // Unanswered, then start-pre, then running — and only then stopped.
      expect(subStateQueriesBeforeStop.length).toBeGreaterThanOrEqual(3);
    });

    it("keeps waiting for the pre-start across a forward step of the wall clock", async () => {
      // The box has no battery-backed RTC: after a cold boot it runs on the
      // clock it saved at shutdown until timesyncd steps it forward — half a
      // day after a night off — while the gateway's pre-start is still going.
      // On the wall clock that step spent the whole 600 s at once and failed
      // a healthy update with "did not leave its pre-start". Only `Date` moves
      // here, as only the wall clock moves on the box.
      vi.useFakeTimers({ toFake: ["Date"] });
      try {
        const preStart = { stdout: "start-pre\n", stderr: "" };
        setupExecFileMock({
          "show clawbox-gateway.service -p SubState": preStart,
          "clawbox-run-root-step.sh post_update": { stdout: "", stderr: "" },
          ping: { stdout: "", stderr: "" },
          systemctl: { stdout: "", stderr: "" },
          openclaw: { stdout: "1.0.0", stderr: "" },
        });
        const answer = mockExecFile.getMockImplementation()!;
        let preStartQueries = 0;
        mockExecFile.mockImplementation(((cmd: string, args: string[], ...rest: unknown[]) => {
          if (args.join(" ").includes("clawbox-gateway.service -p SubState")) {
            preStartQueries += 1;
            // The step lands while the first answer is still `start-pre`.
            if (preStartQueries === 1) vi.setSystemTime(Date.now() + 12 * 60 * 60 * 1000);
            else preStart.stdout = "running\n";
          }
          return (answer as (...a: unknown[]) => unknown)(cmd, args, ...rest);
        }) as unknown as typeof childProcess.execFile);

        updater.resetUpdateState();
        mockGet.mockResolvedValue(true);
        expect(await updater.checkContinuation()).toBe(true);
        await vi.waitFor(() => {
          expect(["completed", "failed"]).toContain(updater.getUpdateState().phase);
        });

        const state = updater.getUpdateState();
        expect(state.steps.find((step) => step.status === "failed")?.error).toBeUndefined();
        expect(state.phase).toBe("completed");
        expect(preStartQueries).toBeGreaterThanOrEqual(2);
      } finally {
        vi.useRealTimers();
      }
    });

    it.each([
      ["30min", "completed"],
      ["10min", "failed"],
    ] as const)("waits for a pre-start as long as the unit's own start budget (%s) allows", async (budget, phase) => {
      // A pending memory-index rebuild that began before this update claimed
      // the box keeps the unit in `start-pre` for up to 25 min, under the 30
      // min drop-in 30-memory-reindex.conf gives the start. A fixed 600 s wait
      // failed the update 12 minutes into it; a 10-min unit still ends it there.
      const realNow = performance.now.bind(performance);
      let skewMs = 0;
      const clock = vi.spyOn(performance, "now").mockImplementation(() => realNow() + skewMs);
      try {
        const preStart = { stdout: "start-pre\n", stderr: "" };
        setupExecFileMock({
          "show clawbox-gateway.service -p TimeoutStartUSec": { stdout: `${budget}\n`, stderr: "" },
          "show clawbox-gateway.service -p SubState": preStart,
          "clawbox-run-root-step.sh post_update": { stdout: "", stderr: "" },
          ping: { stdout: "", stderr: "" },
          systemctl: { stdout: "", stderr: "" },
          openclaw: { stdout: "1.0.0", stderr: "" },
        });
        const answer = mockExecFile.getMockImplementation()!;
        let preStartQueries = 0;
        mockExecFile.mockImplementation(((cmd: string, args: string[], ...rest: unknown[]) => {
          if (args.join(" ").includes("clawbox-gateway.service -p SubState")) {
            preStartQueries += 1;
            // Twelve minutes of the rebuild pass while the first answer is still `start-pre`.
            if (preStartQueries === 1) skewMs += 12 * 60_000;
            else preStart.stdout = "running\n";
          }
          return (answer as (...a: unknown[]) => unknown)(cmd, args, ...rest);
        }) as unknown as typeof childProcess.execFile);

        updater.resetUpdateState();
        mockGet.mockResolvedValue(true);
        expect(await updater.checkContinuation()).toBe(true);
        await vi.waitFor(() => {
          expect(["completed", "failed"]).toContain(updater.getUpdateState().phase);
        });

        const state = updater.getUpdateState();
        expect(state.phase).toBe(phase);
        const failed = state.steps.find((step) => step.status === "failed")?.error;
        if (phase === "completed") {
          expect(failed).toBeUndefined();
          expect(preStartQueries).toBeGreaterThanOrEqual(2);
        } else {
          expect(failed).toMatch(/did not leave its pre-start/);
          expect(preStartQueries).toBe(1);
        }
      } finally {
        clock.mockRestore();
      }
    });

    it("fails when an overrun post_update later settles with a systemd error result", async () => {
      const timeoutErr = Object.assign(new Error("Command failed"), { killed: true });
      setupExecFileMock({
        // The root step goes through the sudo launcher now (TASK-539), so the
        // simulated client timeout has to land on that call — an injection at
        // `systemctl start clawbox-root-update@…` would never fire.
        "clawbox-run-root-step.sh post_update": timeoutErr,
        "show clawbox-root-update@post_update.service -p ActiveState": {
          stdout: "failed\n",
          stderr: "",
        },
        "show clawbox-root-update@post_update.service -p Result": {
          stdout: "exit-code\n",
          stderr: "",
        },
        "/usr/bin/journalctl -u clawbox-root-update@post_update.service": {
          stdout: "post_update exited with status 1\n",
          stderr: "",
        },
        "/usr/bin/journalctl -u clawbox-gateway.service": { stdout: "", stderr: "" },
        ping: { stdout: "", stderr: "" },
        systemctl: { stdout: "", stderr: "" },
        openclaw: { stdout: "1.0.0", stderr: "" },
      });

      vi.resetModules();
      mockGet.mockResolvedValue(true);
      mockSet.mockResolvedValue();
      mockSetMany.mockResolvedValue();
      mockRebuiltBox();
      updater = await import("@/lib/updater");

      updater.resetUpdateState();
      expect(await updater.checkContinuation()).toBe(true);
      await vi.waitFor(
        () => expect(updater.getUpdateState().phase).toBe("failed"),
        { timeout: 5_000 },
      );

      const postStep = updater.getUpdateState().steps.find((step) => step.id === "post_update");
      expect(postStep?.status).toBe("failed");
      expect(postStep?.error).toBe("post_update exited with status 1");
      // No COMPLETION was persisted. `setMany` itself is called once per run
      // now — the prologue clears the previous run's markers with it
      // (TASK-731) — so the assertion is about the payload, not the call.
      expect(mockSetMany).not.toHaveBeenCalledWith(
        expect.objectContaining({ update_completed: true }),
      );
    });

    it("waits an overrun root step out across a forward step of the wall clock before lifting the gateway's mask", async () => {
      // The settle wait mirrors the root unit's own ceiling and keeps the
      // gateway masked while the unit still writes OpenClaw's state. A clock
      // stepped forward while it polls (no RTC, timesyncd after a cold boot)
      // must not end it after one look at a unit that is still running.
      vi.useFakeTimers({ toFake: ["Date"] });
      try {
        const timeoutErr = Object.assign(new Error("Command failed"), { killed: true });
        const activeState = { stdout: "activating\n", stderr: "" };
        setupExecFileMock({
          "clawbox-run-root-step.sh post_update": timeoutErr,
          "show clawbox-root-update@post_update.service -p ActiveState": activeState,
          "show clawbox-root-update@post_update.service -p Result": { stdout: "exit-code\n", stderr: "" },
          "/usr/bin/journalctl -u clawbox-root-update@post_update.service": {
            stdout: "post_update exited with status 1\n",
            stderr: "",
          },
          "/usr/bin/journalctl -u clawbox-gateway.service": { stdout: "", stderr: "" },
          ping: { stdout: "", stderr: "" },
          systemctl: { stdout: "", stderr: "" },
          openclaw: { stdout: "1.0.0", stderr: "" },
        });
        const answer = mockExecFile.getMockImplementation()!;
        let settleQueries = 0;
        mockExecFile.mockImplementation(((cmd: string, args: string[], ...rest: unknown[]) => {
          if (args.join(" ").includes("clawbox-root-update@post_update.service -p ActiveState")) {
            settleQueries += 1;
            // Still running at the first look, and the clock steps meanwhile.
            if (settleQueries === 1) vi.setSystemTime(Date.now() + 12 * 60 * 60 * 1000);
            else activeState.stdout = "failed\n";
          }
          return (answer as (...a: unknown[]) => unknown)(cmd, args, ...rest);
        }) as unknown as typeof childProcess.execFile);

        vi.resetModules();
        mockGet.mockResolvedValue(true);
        mockRebuiltBox();
        updater = await import("@/lib/updater");
        updater.resetUpdateState();
        expect(await updater.checkContinuation()).toBe(true);
        await vi.waitFor(
          () => expect(updater.getUpdateState().phase).toBe("failed"),
          { timeout: 10_000 },
        );

        const postStep = updater.getUpdateState().steps.find((step) => step.id === "post_update");
        expect(postStep?.error).toBe("post_update exited with status 1");
        // The mask stayed on until the unit was seen out of `activating`.
        const calls = mockExecFile.mock.calls.map(([cmd, args]) => `${cmd} ${(args as string[]).join(" ")}`);
        const settleAt = calls
          .map((call, index) => (call.includes("clawbox-root-update@post_update.service -p ActiveState") ? index : -1))
          .filter((index) => index >= 0);
        const firstLeave = calls.findIndex((call) => call.includes("clawbox-gateway-maintenance.sh leave"));
        expect(settleAt.length).toBeGreaterThanOrEqual(2);
        expect(firstLeave).toBeGreaterThan(settleAt[1]);
      } finally {
        vi.useRealTimers();
      }
    });

    it("fails the continuation when gateway verification still finds no known recovery path", async () => {
      setupExecFileMock({
        "clawbox-run-root-step.sh post_update": { stdout: "", stderr: "" },
        "/usr/bin/journalctl -u clawbox-gateway.service": {
          stdout: "gateway crashed for an unrelated reason\n",
          stderr: "",
        },
        ping: { stdout: "", stderr: "" },
        systemctl: { stdout: "", stderr: "" },
        openclaw: { stdout: "1.0.0", stderr: "" },
      });

      vi.resetModules();
      mockGet.mockResolvedValue(true);
      mockSet.mockResolvedValue();
      mockSetMany.mockResolvedValue();
      mockRebuiltBox();
      mockGatewayUp.mockResolvedValue(false);
      updater = await import("@/lib/updater");

      updater.resetUpdateState();
      const result = await updater.checkContinuation();
      expect(result).toBe(true);

      await vi.waitFor(() => {
        const state = updater.getUpdateState();
        expect(state.phase).toBe("failed");
        expect(state.error).toContain("OpenClaw gateway is not listening on port 18789");
      });
    });

    describe("a gateway that is slow to start after the recovery restart", () => {
      // A box with a large memory database: the restarted gateway's pre-start
      // and then its load outlast the 45 s the update used to give it, and the
      // owner got "not listening on port 18789" over a gateway that was up a
      // few minutes later. The wait follows the unit now.
      async function continueWith(
        stateAt: (read: number) => string,
        listening: (reads: number) => boolean,
        limitMs = "60000",
      ) {
        process.env.GATEWAY_START_LIMIT_MS = limitMs;
        setupExecFileMock({
          "clawbox-run-root-step.sh post_update": { stdout: "", stderr: "" },
          "/usr/bin/journalctl -u clawbox-gateway.service": { stdout: "gateway: loading memory index\n", stderr: "" },
          ping: { stdout: "", stderr: "" },
          systemctl: { stdout: "", stderr: "" },
          openclaw: { stdout: "1.0.0", stderr: "" },
        });
        const unit = answerGatewayStartState(stateAt);
        vi.resetModules();
        mockGet.mockResolvedValue(true);
        mockRebuiltBox();
        const details: string[] = [];
        mockGatewayUp.mockImplementation(async () => {
          const detail = updater.getUpdateState().steps.find((step) => step.id === "gateway_verify")?.detail;
          if (detail) details.push(detail);
          return listening(unit.reads());
        });
        updater = await import("@/lib/updater");
        updater.resetUpdateState();
        expect(await updater.checkContinuation()).toBe(true);
        await vi.waitFor(() => expect(updater.getUpdateState().phase).not.toBe("running"), { timeout: 5_000 });
        const restarts = mockExecFile.mock.calls
          .map(([cmd, args]) => `${cmd} ${(args as string[]).join(" ")}`)
          .filter((call) => call.includes("systemctl restart clawbox-gateway.service"));
        return { state: updater.getUpdateState(), details, reads: unit.reads(), restarts };
      }

      it("waits for it while systemd says it is starting, saying so, and completes the update", async () => {
        const run = await continueWith(
          (read) => read < 2
            ? unitShow({ ActiveState: "activating", SubState: "start-pre" })
            : unitShow({ ActiveState: "active", SubState: "running" }),
          (reads) => reads >= 4,
        );
        expect(run.state.phase).toBe("completed");
        expect(run.state.error).toBeUndefined();
        const verify = run.state.steps.find((step) => step.id === "gateway_verify");
        expect(verify?.status).toBe("completed");
        // A "still starting" state on screen while it waited, gone once it ended.
        expect(run.details.some((detail) => detail.startsWith("Gateway still starting: running its start-up checks"))).toBe(true);
        expect(run.details.some((detail) => detail.startsWith("Gateway still starting: loading its data"))).toBe(true);
        expect(verify?.detail).toBeUndefined();
        // Waited for, never restarted again over its own slow start.
        expect(run.restarts).toHaveLength(1);
      });

      it("fails at once, naming the unit's state, when the unit failed", async () => {
        const run = await continueWith(
          () => unitShow({ ActiveState: "failed", SubState: "failed", Result: "exit-code" }),
          () => false,
          "600000",
        );
        expect(run.state.phase).toBe("failed");
        expect(run.state.error).toContain(
          "OpenClaw gateway is not listening on port 18789 (clawbox-gateway.service is failed (failed, exit-code))",
        );
        expect(run.state.error).toContain("gateway: loading memory index");
        // Two reads to confirm it, not ten minutes of them.
        expect(run.reads).toBe(2);
        expect(run.details).toHaveLength(0);
      });

      it("fails a crash loop without waiting out the limit", async () => {
        const run = await continueWith(
          (read) => unitShow({ ActiveState: "activating", SubState: "auto-restart", NRestarts: read }),
          () => false,
          "600000",
        );
        expect(run.state.phase).toBe("failed");
        expect(run.state.error).toContain("clawbox-gateway.service restarted 3 times while starting");
        expect(run.reads).toBe(4);
      });

      it("follows a restart whose pre-start outlives the restart's own settle budget", async () => {
        // The pre-start's database housekeeping may run most of the unit's 600 s,
        // past the 60 s client and 360 s settle the restart waits: that restart is
        // still going, and the update used to fail it as "still restarting".
        // `performance` too: the settle budget is counted on the monotonic clock.
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date", "performance"] });
        try {
          process.env.GATEWAY_START_LIMIT_MS = "60000";
          setupExecFileMock({
            "clawbox-run-root-step.sh post_update": { stdout: "", stderr: "" },
            "systemctl restart clawbox-gateway.service": Object.assign(new Error("Command failed"), {
              killed: true,
              signal: "SIGTERM",
            }),
            "show clawbox-gateway.service -p Job": {
              stdout: "Job=77\nActiveState=activating\nSubState=start-pre\nResult=success\n",
              stderr: "",
            },
            ping: { stdout: "", stderr: "" },
            systemctl: { stdout: "", stderr: "" },
            openclaw: { stdout: "1.0.0", stderr: "" },
          });
          const unit = answerGatewayStartState((read) => read < 1
            ? unitShow({ ActiveState: "activating", SubState: "start-pre", Job: "77" })
            : unitShow({ ActiveState: "active", SubState: "running" }));
          vi.resetModules();
          mockGet.mockResolvedValue(true);
          mockRebuiltBox();
          mockGatewayUp.mockImplementation(async () => unit.reads() >= 2);
          updater = await import("@/lib/updater");
          updater.resetUpdateState();
          expect(await updater.checkContinuation()).toBe(true);
          for (let tick = 0; tick < 2_000 && updater.getUpdateState().phase === "running"; tick++) {
            await vi.advanceTimersByTimeAsync(1_000);
          }
          const state = updater.getUpdateState();
          expect(state.error).toBeUndefined();
          expect(state.phase).toBe("completed");
          expect(unit.reads()).toBe(2);
        } finally {
          vi.useRealTimers();
        }
      });

      it("fails at the limit, saying it was still starting and where the unit stood", async () => {
        const run = await continueWith(
          () => unitShow({ ActiveState: "active", SubState: "running" }),
          () => false,
          "40",
        );
        expect(run.state.phase).toBe("failed");
        expect(run.state.error).toContain("OpenClaw gateway is not listening on port 18789 after");
        expect(run.state.error).toContain("of waiting for it to start (clawbox-gateway.service is active (running))");
      });
    });

    it("serializes post_update and repairs reported Codex consent before one recovery restart", async () => {
      setupExecFileMock({
        "clawbox-run-root-step.sh post_update": { stdout: "", stderr: "" },
        "/usr/bin/journalctl -u clawbox-gateway.service": {
          stdout: "Plugin \"codex\" requires capability consent\n[sqlite/transaction] SQLite transaction lock wait failed\n",
          stderr: "",
        },
        ping: { stdout: "", stderr: "" },
        systemctl: { stdout: "", stderr: "" },
        openclaw: { stdout: "1.0.0", stderr: "" },
        "/bin/bash": { stdout: "Codex runtime plugin capabilities accepted/current\n", stderr: "" },
      });

      const priorRoot = process.env.CLAWBOX_ROOT;
      process.env.CLAWBOX_ROOT = process.cwd();
      vi.stubEnv("CLAWBOX_OPENCLAW_HOME", "/tmp/clawbox-updater-openclaw-home");
      vi.resetModules();
      mockGet.mockResolvedValue(true);
      mockSet.mockResolvedValue();
      mockSetMany.mockResolvedValue();
      mockRebuiltBox();
      // Health is impossible until BOTH explicit consent and the later system
      // restart occurred. Merely invoking pre-start must never make this green.
      mockGatewayUp.mockImplementation(async () => {
        const calls = mockExecFile.mock.calls.map(([cmd, args]) =>
          `${cmd} ${(args as string[]).join(" ")}`,
        );
        const consentIndex = calls.findIndex((call) =>
          call.includes(`plugins install @openclaw/codex@${PINNED_CORE} --force --accept-capabilities`),
        );
        const restartIndex = calls.findIndex((call) =>
          call.includes("systemctl restart clawbox-gateway.service"),
        );
        return consentIndex >= 0 && restartIndex > consentIndex;
      });
      // The state the boot script's own boot-without leaves behind: the payload
      // could not be installed, so the entry was switched off and the row says
      // ClawBox did it. That is what the repair below has to undo.
      mockReadPluginRepairs.mockResolvedValue({
        codex: {
          id: "codex", stage: "install", reason: "offline", atMs: 1,
          disabled: true, spec: `@openclaw/codex@${PINNED_CORE}`,
        },
      });
      mockClawboxDisabledEntryId.mockResolvedValue("codex");
      // openclaw.json as `plugins enable codex` leaves it. The repair proves its
      // re-enable against the FILE rather than against an exit code, so the
      // fixture has to model the write the verb performs — a stub that answered
      // the exit code alone would have blessed a clear this test is about.
      mockReadFile.mockImplementation(async (file) => {
        if (String(file).endsWith("BUILD_ID")) return "rebuilt-build-id\n";
        if (String(file).endsWith("/openclaw.json")) {
          const enabled = mockExecFile.mock.calls.some(([, args]) =>
            (args as string[] | undefined)?.join(" ").includes("plugins enable codex"),
          );
          return JSON.stringify({ plugins: { entries: { codex: { enabled } } } });
        }
        throw new Error("ENOENT");
      });
      updater = await import("@/lib/updater");
      if (priorRoot === undefined) delete process.env.CLAWBOX_ROOT;
      else process.env.CLAWBOX_ROOT = priorRoot;

      updater.resetUpdateState();
      const result = await updater.checkContinuation();
      expect(result).toBe(true);
      await vi.waitFor(() => expect(updater.getUpdateState().phase).toBe("completed"));

      const calls = mockExecFile.mock.calls.map(([cmd, args]) =>
        `${cmd} ${(args as string[]).join(" ")}`,
      );
      const postUpdateIndex = calls.findIndex((call) =>
        call.includes("/usr/bin/sudo -n /usr/local/libexec/clawbox/clawbox-run-root-step.sh post_update"),
      );
      const preStartIndex = calls.findIndex((call) =>
        call.includes("/bin/bash") && call.includes("scripts/gateway-pre-start.sh"),
      );
      const maskIndexes = calls
        .map((call, index) => call.includes("clawbox-gateway-maintenance.sh enter") ? index : -1)
        .filter((index) => index >= 0);
      const stopIndexes = calls
        .map((call, index) => call.includes("systemctl stop clawbox-gateway.service") ? index : -1)
        .filter((index) => index >= 0);
      const unmaskIndexes = calls
        .map((call, index) => call.includes("clawbox-gateway-maintenance.sh leave") ? index : -1)
        .filter((index) => index >= 0);
      const consentIndex = calls.findIndex((call) =>
        call.includes(`plugins install @openclaw/codex@${PINNED_CORE} --force --accept-capabilities`),
      );
      const doctorIndex = calls.findIndex((call) =>
        call.includes("openclaw doctor --fix --yes --non-interactive"),
      );
      const restartIndexes = calls
        .map((call, index) => call.includes("systemctl restart clawbox-gateway.service") ? index : -1)
        .filter((index) => index >= 0);

      // The OTHER half of the same repair (TASK-606): the boot script marked
      // codex as needing repair, this update put the payload back, and a marker
      // only the boot script ever cleared would leave a permanent "Needs
      // repair" badge on a plugin that is now fine.
      expect(mockClearPluginRepair.mock.calls.flat()).toContain("codex");

      // …and the entry the boot script switched off is put back BEFORE the
      // badge goes. `plugins install` leaves an explicitly disabled entry
      // alone, so clearing on the install alone would take the badge off a
      // plugin that is still switched off — the false success this card is
      // about. `plugins enable` is the harness's own verb for it, and it also
      // re-records the consent surface.
      const enableIndex = calls.findIndex((call) =>
        call.includes("plugins enable codex --accept-capabilities"),
      );
      expect(enableIndex).toBeGreaterThanOrEqual(0);
      expect(enableIndex).toBeGreaterThan(consentIndex);

      expect(maskIndexes).toHaveLength(2);
      expect(stopIndexes).toHaveLength(2);
      expect(unmaskIndexes).toHaveLength(2);
      expect(maskIndexes[0]).toBeLessThan(stopIndexes[0]);
      expect(stopIndexes[0]).toBeLessThan(postUpdateIndex);
      expect(postUpdateIndex).toBeLessThan(unmaskIndexes[0]);
      expect(maskIndexes[1]).toBeLessThan(stopIndexes[1]);
      expect(stopIndexes[1]).toBeLessThan(preStartIndex);
      expect(preStartIndex).toBeLessThan(consentIndex);
      expect(consentIndex).toBeLessThan(doctorIndex);
      expect(doctorIndex).toBeLessThan(unmaskIndexes[1]);
      expect(restartIndexes).toHaveLength(1);
      expect(restartIndexes[0]).toBeGreaterThan(unmaskIndexes[1]);
      const preStartOptions = mockExecFile.mock.calls[preStartIndex]?.[2] as
        | { env?: NodeJS.ProcessEnv }
        | undefined;
      // The OpenClaw CLI reads OPENCLAW_HOME as the ACCOUNT home and would
      // put its tree at <that>/.openclaw: the pre-start must get ClawBox's
      // name for the directory and the CLI's two canonical overrides, never
      // the misread one.
      expect(preStartOptions?.env?.OPENCLAW_HOME).toBeUndefined();
      expect(preStartOptions?.env?.CLAWBOX_OPENCLAW_HOME)
        .toBe("/tmp/clawbox-updater-openclaw-home");
      expect(preStartOptions?.env?.OPENCLAW_STATE_DIR)
        .toBe("/tmp/clawbox-updater-openclaw-home");
      expect(preStartOptions?.env?.OPENCLAW_CONFIG_PATH)
        .toBe("/tmp/clawbox-updater-openclaw-home/openclaw.json");
      // No gateway runs after this pre-start: its start record must say so, or
      // the unit's next start takes it for a previous start that never came up.
      expect(preStartOptions?.env?.CLAWBOX_PRESTART_OUTSIDE_UNIT).toBe("1");
    });

    /**
     * The verify after post_update on a box with nothing to repair: the gateway
     * is down only because the update's own quiesce stopped it, its journal
     * names nothing the repair exists for, and doctor's own run is recorded
     * complete for the installed core. The unit's ExecStartPre runs the same
     * new pre-start, so the verify starts the unit and waits for it; the full
     * repair (pre-start outside the unit and doctor --fix, under the mask) is
     * kept for a start that does not come up, and for every other case.
     */
    describe("the gateway's start after a quiesced root step", () => {
      const POST_UPDATE = "clawbox-run-root-step.sh post_update";
      const RESTART = "systemctl restart clawbox-gateway.service";
      const PRE_START = "scripts/gateway-pre-start.sh";
      const DOCTOR = "openclaw doctor --fix --yes --non-interactive";
      const ENTER = "clawbox-gateway-maintenance.sh enter";
      const LEAVE = "clawbox-gateway-maintenance.sh leave";
      const ROUTINE_LINE = "[Updater] gateway_verify: nothing to repair (no blocker in the gateway journal; "
        + "doctor recorded complete for";
      /** The line every way into the full repair logs: which gate sent it there. */
      const REFUSED = "[Updater] gateway_verify: running the full repair: ";
      const FALLBACK_LINE = `${REFUSED}the gateway did not come up on its own pre-start`;
      const RECORD_OLD = "doctor's recorded run is more than 30 days old";
      const PRE_START_WAIT_LINE = "[Updater] waiting for clawbox-gateway to finish its pre-start before stopping it";
      const OWN_START_CLEAN_LINE = "[Updater] gateway_verify: its own start's journal names nothing to repair";
      const ownStartNames = (what: string) => `${REFUSED}its own start's journal names ${what}`;
      const refusedFor = (why: string) => logged.some((line) => line === `${REFUSED}${why}`);
      const OWN_START_UNREAD_LINE = `${REFUSED}its own start's journal could not be read`;
      const OWN_START_SILENT_LINE = `${REFUSED}the chat did not answer after its own start`;
      /** The line the check logs when it starts a gateway it would otherwise have accepted: why. */
      const STARTING_AGAIN = "[Updater] gateway_verify: starting the gateway on the updated tree: ";
      const LEFT_RUNNING_LINE = `${STARTING_AGAIN}it is still the run the update's gateway setup step left running`;
      const STOPPED = () => unitShow({ ActiveState: "inactive", SubState: "dead" });
      const START_JOURNAL = "_SYSTEMD_INVOCATION_ID=";
      const ASK_RUN = "systemctl show clawbox-gateway.service -p InvocationID";
      /** systemd's id for the gateway's n-th run in a case: a new one at every restart. */
      const runId = (n: number) => `a${n.toString(16).padStart(31, "0")}`;
      /** The one line each doctor run of the full repair logs after its bound line: what its record now says. */
      const DOCTOR_LINE = "[Updater] openclaw doctor --fix: ";
      const doctorOutcomes = () => logged.filter((line) => line.startsWith(DOCTOR_LINE) && !line.startsWith(`${DOCTOR_LINE}bound `));
      const RECORDED_LINE = `${DOCTOR_LINE}completed; its run is recorded complete`;
      const DUE = "its recorded run is due, so the next update runs doctor again";
      const NOT_DUE = "its recorded run could not be marked due, so the record stays as it was";

      let logged: string[];
      let logSpy: MockInstance<typeof console.log>;
      let noteDir: string;
      let note: string;
      /** How many execFile calls had been made each time the session check asked the chat. */
      let chatAsks: number[];
      /** The same, each time doctor's run was recorded complete, and each time it was marked due again. */
      let doctorRecorded: number[];
      let doctorMarkedDue: number[];
      beforeEach(() => {
        logged = [];
        logSpy = vi.spyOn(console, "log").mockImplementation((...parts: unknown[]) => {
          logged.push(parts.map(String).join(" "));
        });
        mockDoctorRefusal.mockResolvedValue(null);
        noteDir = mkdtempSync(nodePath.join(tmpdir(), "clawbox-gateway-note-"));
        note = nodePath.join(noteDir, "gateway-left-running");
        process.env.CLAWBOX_GATEWAY_LEFT_RUNNING = note;
        chatAsks = [];
        mockMainChatHistory.mockImplementation(async () => {
          chatAsks.push(mockExecFile.mock.calls.length);
          return { sessionKey: "main" };
        });
        doctorRecorded = [];
        mockRecordDoctorComplete.mockImplementation(async () => {
          doctorRecorded.push(mockExecFile.mock.calls.length);
          return true;
        });
        doctorMarkedDue = [];
        mockMarkDoctorDue.mockImplementation(async () => {
          doctorMarkedDue.push(mockExecFile.mock.calls.length);
          return true;
        });
      });
      afterEach(() => {
        logSpy.mockRestore();
        rmSync(noteDir, { recursive: true, force: true });
      });

      const commands = () => mockExecFile.mock.calls.map(([cmd, args]) => `${cmd} ${(args as string[]).join(" ")}`);
      const indexesOf = (needle: string) => commands()
        .map((call, index) => (call.includes(needle) ? index : -1))
        .filter((index) => index >= 0);

      /**
       * One continuation through post_update and gateway_verify. `unit` answers
       * the start-state read (`systemctl show … -p NRestarts`), `subState` the
       * pre-start wait's `-p SubState --value` reads once post_update has run,
       * and the port listens once the gateway has been restarted `listensAfter`
       * times (or whenever `up` says, given the restarts so far).
       *
       * journalctl answers the way the real one does: `-q` drops its own
       * `-- … --` lines, so a unit with no entries is `-- No entries --` to a
       * plain read and nothing at all to a quiet one. `startJournal` answers a
       * read of one run (`_SYSTEMD_INVOCATION_ID=`), `run` the gateway's
       * `-p InvocationID` (by default a new id at every restart), and
       * `quiesceRefused` makes post_update's maintenance mask fail, so nothing
       * stops the gateway after gateway_setup.
       */
      async function verifyAfterPostUpdate(options: {
        journal?: string | Error;
        startJournal?: string | Error;
        run?: (restarts: number) => string | Error;
        unit?: () => string | Error;
        subState?: (read: number) => string;
        listensAfter?: number;
        up?: (restarts: number) => boolean;
        start?: "continuation" | "openclaw-only";
        firstRestartRefused?: boolean;
        quiesceRefused?: boolean;
        doctor?: string | Error;
      } = {}) {
        setupExecFileMock({
          [POST_UPDATE]: { stdout: "", stderr: "" },
          "/usr/bin/journalctl -u clawbox-gateway.service": options.journal instanceof Error
            ? options.journal
            : { stdout: options.journal ?? "[gateway] ready (5 plugins)\n", stderr: "" },
          ping: { stdout: "", stderr: "" },
          systemctl: { stdout: "", stderr: "" },
          openclaw: { stdout: "1.0.0", stderr: "" },
          "/bin/bash": { stdout: "", stderr: "" },
        });
        const base = mockExecFile.getMockImplementation() as (...call: unknown[]) => unknown;
        let subStateReads = 0;
        mockExecFile.mockImplementation(((cmd: string, args: string[], ...rest: unknown[]) => {
          const callback = rest.find((part) => typeof part === "function") as
            | ((error: Error | null, result: { stdout: string; stderr: string }) => void)
            | undefined;
          const answer = (result: string | Error) => {
            if (result instanceof Error) callback?.(result, { stdout: "", stderr: "" });
            else callback?.(null, { stdout: result, stderr: "" });
            return {};
          };
          if (Array.isArray(args) && args.includes("NRestarts")) {
            return answer(options.unit ? options.unit() : STOPPED());
          }
          const call = `${cmd} ${(args ?? []).join(" ")}`;
          if (options.firstRestartRefused && call.includes(RESTART)
            && indexesOf(RESTART).length === 1) {
            return answer(new Error(
              "Job for clawbox-gateway.service failed because the control process exited with error code.",
            ));
          }
          if (options.quiesceRefused && call.includes(ENTER) && indexesOf(ENTER).length === 1) {
            return answer(new Error("sudo: a password is required"));
          }
          if (options.doctor !== undefined && call.includes(DOCTOR)) return answer(options.doctor);
          if (call.includes(ASK_RUN)) {
            const restarts = indexesOf(RESTART).length;
            return answer(options.run ? options.run(restarts) : `InvocationID=${runId(restarts)}\n`);
          }
          if (cmd === "/usr/bin/journalctl") {
            const ownRun = args.some((arg) => arg.startsWith(START_JOURNAL));
            const text = ownRun && options.startJournal !== undefined
              ? options.startJournal
              : options.journal ?? "[gateway] ready (5 plugins)\n";
            if (text instanceof Error) return answer(text);
            return answer(args.includes("-q")
              ? text.split("\n").filter((line) => !/^-- .* --$/.test(line)).join("\n")
              : text);
          }
          if (options.subState && Array.isArray(args) && args.includes("SubState") && args.includes("--value")
            && commands().some((call) => call.includes(POST_UPDATE))) {
            return answer(`${options.subState(subStateReads++)}\n`);
          }
          return base(cmd, args, ...rest);
        }) as unknown as typeof childProcess.execFile);

        // The checkout's own scripts/gateway-pre-start.sh, so the out-of-unit
        // run is really reachable: under a root without it, "no pre-start"
        // would hold on beta too.
        const priorRoot = process.env.CLAWBOX_ROOT;
        process.env.CLAWBOX_ROOT = process.cwd();
        vi.resetModules();
        mockGet.mockResolvedValue(true);
        mockSet.mockResolvedValue();
        mockSetMany.mockResolvedValue();
        mockRebuiltBox();
        const listensAfter = options.listensAfter ?? 1;
        const up = options.up ?? ((restarts: number) => restarts >= listensAfter);
        mockGatewayUp.mockImplementation(async () => up(indexesOf(RESTART).length));
        updater = await import("@/lib/updater");
        if (priorRoot === undefined) delete process.env.CLAWBOX_ROOT;
        else process.env.CLAWBOX_ROOT = priorRoot;

        updater.resetUpdateState();
        if (options.start === "openclaw-only") {
          expect(updater.startOpenclawUpdate().started).toBe(true);
        } else {
          expect(await updater.checkContinuation()).toBe(true);
        }
        await vi.waitFor(() => expect(updater.getUpdateState().phase).not.toBe("running"));
        return updater.getUpdateState();
      }

      /** The full repair ran after the root step: mask, stop, pre-start outside the unit, doctor, unmask, restart. */
      function expectFullRepair() {
        const calls = commands();
        const postUpdate = calls.findIndex((call) => call.includes(POST_UPDATE) || call.includes("openclaw_install"));
        const preStart = calls.findIndex((call) => call.includes("/bin/bash") && call.includes(PRE_START));
        const doctor = indexesOf(DOCTOR)[0];
        expect(preStart).toBeGreaterThan(postUpdate);
        expect(indexesOf(ENTER)).toHaveLength(2);
        expect(indexesOf(LEAVE)).toHaveLength(2);
        expect(indexesOf(ENTER)[1]).toBeLessThan(preStart);
        expect(preStart).toBeLessThan(doctor);
        expect(doctor).toBeLessThan(indexesOf(LEAVE)[1]);
        expect(indexesOf(RESTART).at(-1)).toBeGreaterThan(indexesOf(LEAVE)[1]);
        const env = (mockExecFile.mock.calls[preStart]?.[2] as { env?: NodeJS.ProcessEnv } | undefined)?.env;
        expect(env?.CLAWBOX_PRESTART_OUTSIDE_UNIT).toBe("1");
        expect(logged.some((line) => line.startsWith(ROUTINE_LINE))).toBe(false);
      }

      it("starts the stopped gateway on its own pre-start when nothing names a repair", async () => {
        const state = await verifyAfterPostUpdate();
        expect(state.error).toBeUndefined();
        expect(state.phase).toBe("completed");

        const calls = commands();
        // No second run of the pre-start outside the unit and no doctor: the
        // unit's ExecStartPre is the same script, and doctor's record covers
        // this core.
        expect(calls.some((call) => call.includes("/bin/bash") && call.includes(PRE_START))).toBe(false);
        expect(calls.some((call) => call.includes(DOCTOR))).toBe(false);
        // post_update's mask is the only one.
        expect(indexesOf(ENTER)).toHaveLength(1);
        expect(indexesOf(LEAVE)).toHaveLength(1);
        const postUpdate = calls.findIndex((call) => call.includes(POST_UPDATE));
        expect(indexesOf(RESTART)).toHaveLength(1);
        expect(indexesOf(RESTART)[0]).toBeGreaterThan(postUpdate);
        expect(logged.some((line) => line.startsWith(ROUTINE_LINE))).toBe(true);
        expect(logged).toContain("[Updater] gateway sessions: serving");
        // That start's own journal, read once by its run's id, after the chat
        // answered (the wait the step already has), and nothing else follows.
        const ownJournal = indexesOf(START_JOURNAL);
        expect(ownJournal).toHaveLength(1);
        expect(calls[ownJournal[0]]).toContain(`${START_JOURNAL}${runId(1)}`);
        expect(calls[ownJournal[0]]).toContain("-q");
        expect(chatAsks).toHaveLength(1);
        expect(ownJournal[0]).toBeGreaterThanOrEqual(chatAsks[0]);
        expect(indexesOf(ASK_RUN)).toHaveLength(1);
        expect(indexesOf(ASK_RUN)[0]).toBeGreaterThan(indexesOf(RESTART)[0]);
        expect(logged.some((line) => line.startsWith(OWN_START_CLEAN_LINE))).toBe(true);
      });

      /**
       * The routine start is the updated tree's first gateway start on a box
       * that neither reboots nor pauses the gateway for the build, and a
       * refusal at plugin load can come after the port opens. Its own journal,
       * read after the session check, decides: a blocker the full repair
       * reads, or a journal that cannot be read, gets that repair, with the
       * start's own lines as its evidence, and the chat is asked again.
       */
      it.each([
        ["a capability consent refusal", 'Plugin "discord" requires capability consent; rerun with --accept-capabilities.\n'],
        ["a plugin payload refusal", 'Plugin "discord": configured plugin payload verification failed (missing): gone.\n'],
        ["legacy state", "conflicting plugin install metadata in installs.json\n"],
        ["a SQLite lock failure", "[sqlite/transaction] SQLite transaction lock wait failed\n"],
      ])("runs the full repair after the chat answered when its own start's journal names %s", async (what, startJournal) => {
        const state = await verifyAfterPostUpdate({ startJournal: `[gateway] starting\n${startJournal}[gateway] ready\n` });
        expect(state.error).toBeUndefined();
        expect(state.phase).toBe("completed");
        expect(logged.some((line) => line.startsWith(ROUTINE_LINE))).toBe(true);
        expect(logged.filter((line) => line.startsWith(REFUSED))).toEqual([ownStartNames(what)]);
        const restarts = indexesOf(RESTART);
        const preStart = commands().findIndex((call) => call.includes("/bin/bash") && call.includes(PRE_START));
        expect(restarts).toHaveLength(2);
        expect(chatAsks).toHaveLength(2);
        // The routine start, the chat, its journal; then today's sequence; then the chat again.
        expect(restarts[0]).toBeLessThan(chatAsks[0]);
        expect(indexesOf(START_JOURNAL)).toHaveLength(1);
        expect(indexesOf(START_JOURNAL)[0]).toBeGreaterThanOrEqual(chatAsks[0]);
        expect(indexesOf(ENTER)[1]).toBeGreaterThan(indexesOf(START_JOURNAL)[0]);
        expect(indexesOf(ENTER)[1]).toBeLessThan(preStart);
        expect(preStart).toBeLessThan(indexesOf(DOCTOR)[0]);
        expect(indexesOf(DOCTOR)[0]).toBeLessThan(indexesOf(LEAVE)[1]);
        expect(indexesOf(LEAVE)[1]).toBeLessThan(restarts[1]);
        expect(restarts[1]).toBeLessThan(chatAsks[1]);
      });

      it("hands the full repair the start's own refusal, wherever the boot's tail has scrolled to", async () => {
        await verifyAfterPostUpdate({
          startJournal: 'Plugin "discord" requires capability consent; rerun with --accept-capabilities.\n',
        });
        expect(logged.filter((line) => line.startsWith(REFUSED))).toEqual([ownStartNames("a capability consent refusal")]);
        const consent = commands().findIndex((call) => call.includes("plugins enable discord --accept-capabilities"));
        expect(consent).toBeGreaterThan(indexesOf(ENTER)[1]);
        expect(consent).toBeLessThan(indexesOf(LEAVE)[1]);
      });

      it.each<[string, { startJournal?: string | Error; run?: (restarts: number) => string | Error }]>([
        ["journalctl fails", { startJournal: new Error("Failed to open the journal") }],
        ["journalctl finds nothing for it", { startJournal: "-- No entries --\n" }],
        ["systemd cannot name the run", { run: () => new Error("Connection timed out") }],
        ["systemd answers no id for the run", { run: () => "InvocationID=\n" }],
      ])("runs the full repair after the chat answered when its own start's journal cannot be read: %s", async (_what, extra) => {
        const state = await verifyAfterPostUpdate(extra);
        expect(state.phase).toBe("completed");
        expect(logged.filter((line) => line.startsWith(REFUSED))).toEqual([OWN_START_UNREAD_LINE]);
        expect(indexesOf(RESTART)).toHaveLength(2);
        expect(indexesOf(DOCTOR)).toHaveLength(1);
        expect(chatAsks).toHaveLength(2);
        expect(indexesOf(DOCTOR)[0]).toBeGreaterThan(chatAsks[0]);
        // A run with no id is not read by an empty one.
        if (extra.run) expect(indexesOf(START_JOURNAL)).toHaveLength(0);
      });

      it("runs the full repair when the chat did not answer after its own start", async () => {
        mockMainChatHistory.mockImplementation(async () => {
          chatAsks.push(mockExecFile.mock.calls.length);
          throw new Error("connect ECONNREFUSED 127.0.0.1:18789");
        });
        const state = await verifyAfterPostUpdate();
        expect(state.phase).toBe("completed");
        expect(logged.filter((line) => line.startsWith(REFUSED))).toEqual([OWN_START_SILENT_LINE]);
        expect(indexesOf(START_JOURNAL)).toHaveLength(0);
        expect(indexesOf(RESTART)).toHaveLength(2);
        expect(indexesOf(DOCTOR)).toHaveLength(1);
        expect(indexesOf(DOCTOR)[0]).toBeGreaterThan(chatAsks[0]);
        // Asked again on the gateway the repair left, once: no second round.
        expect(chatAsks.length).toBeGreaterThan(1);
        expect(chatAsks.at(-1)).toBeGreaterThan(indexesOf(RESTART)[1]);
      });

      it.each<[string, () => Error, string]>([
        ["could not be asked (no gateway token this server can read)",
          () => Object.assign(new Error("no gateway token"), { name: "GatewayWsUnavailableError" }),
          "the chat could not be asked after its own start"],
        ["refused the request with an answer of its own",
          () => Object.assign(new Error("not allowed"), { name: "GatewayRpcError", code: "FORBIDDEN" }),
          "the chat refused its request after its own start"],
      ])("runs the full repair, and says so, when the chat %s after its own start", async (_what, error, why) => {
        // Only a served chat proves the start's lines are all in: anything else
        // is the sequence the check ran before it had a routine start.
        mockMainChatHistory.mockImplementation(async () => {
          chatAsks.push(mockExecFile.mock.calls.length);
          throw error();
        });
        const state = await verifyAfterPostUpdate();
        expect(state.phase).toBe("completed");
        expect(logged.filter((line) => line.startsWith(REFUSED))).toEqual([`${REFUSED}${why}`]);
        expect(indexesOf(START_JOURNAL)).toHaveLength(0);
        expect(indexesOf(RESTART)).toHaveLength(2);
        expect(indexesOf(DOCTOR)).toHaveLength(1);
      });

      it("takes back the first check's warning when the chat answers after the full repair", async () => {
        // Unreachable until the repair's own restart, then served: the gateway
        // the owner is left with answers, and the result says nothing else.
        mockMainChatHistory.mockImplementation(async () => {
          chatAsks.push(mockExecFile.mock.calls.length);
          if (indexesOf(RESTART).length < 2) throw new Error("connect ECONNREFUSED 127.0.0.1:18789");
          return { sessionKey: "main" };
        });
        const state = await verifyAfterPostUpdate();
        expect(state.phase).toBe("completed");
        expect(logged).toContain(OWN_START_SILENT_LINE);
        expect(logged).toContain("[Updater] gateway sessions: serving");
        expect((state.warnings ?? []).map((w) => w.code)).not.toContain("gateway-sessions-unconfirmed");
      });

      it("keeps the warning when the chat still does not answer after the full repair", async () => {
        mockMainChatHistory.mockImplementation(async () => {
          chatAsks.push(mockExecFile.mock.calls.length);
          throw new Error("connect ECONNREFUSED 127.0.0.1:18789");
        });
        const state = await verifyAfterPostUpdate();
        expect((state.warnings ?? []).map((w) => w.code)).toContain("gateway-sessions-unconfirmed");
      });

      it("reads the journal of the start it made, not of a start the session check made after it", async () => {
        // The chat names the store failure once: the session check restarts
        // the gateway (run 2) and asks again. The routine start was run 1.
        let asks = 0;
        mockMainChatHistory.mockImplementation(async () => {
          chatAsks.push(mockExecFile.mock.calls.length);
          asks += 1;
          if (asks === 1) {
            throw Object.assign(new Error("SQLite session reclamation commit checkpoint expired"), {
              name: "GatewayRpcError", code: "UNAVAILABLE",
            });
          }
          return { sessionKey: "main" };
        });
        const state = await verifyAfterPostUpdate();
        expect(state.phase).toBe("completed");
        expect(indexesOf(RESTART)).toHaveLength(2);
        expect(indexesOf(START_JOURNAL)).toHaveLength(1);
        expect(commands()[indexesOf(START_JOURNAL)[0]]).toContain(`${START_JOURNAL}${runId(1)}`);
        expect(logged.some((line) => line.startsWith(OWN_START_CLEAN_LINE))).toBe(true);
        expect(indexesOf(DOCTOR)).toHaveLength(0);
      });

      it("does not read it again, nor repair twice, when the after-update plugin retry already ran the full repair", async () => {
        mockRetryAfterCoreUpdate.mockImplementationOnce(async (hooks) => {
          await hooks.restartAndVerify();
          return { release: "2026.10.9", repaired: ["codex"], failed: [] };
        });
        const state = await verifyAfterPostUpdate({
          startJournal: 'Plugin "discord" requires capability consent; rerun with --accept-capabilities.\n',
        });
        expect(state.phase).toBe("completed");
        expect(indexesOf(DOCTOR)).toHaveLength(1);
        expect(indexesOf(RESTART)).toHaveLength(2);
        expect(indexesOf(START_JOURNAL)).toHaveLength(0);
        expect(logged.some((line) => line.includes("its own start's journal names"))).toBe(false);
        expect(refusedFor("the after-update plugin repair restarts the gateway")).toBe(true);
      });

      it("runs the full repair, from the top, when that start does not come up", async () => {
        const state = await verifyAfterPostUpdate({ listensAfter: 2 });
        expect(state.error).toBeUndefined();
        expect(state.phase).toBe("completed");

        expect(logged.some((line) => line.startsWith(ROUTINE_LINE))).toBe(true);
        expect(logged).toContain(FALLBACK_LINE);
        const calls = commands();
        const preStart = calls.findIndex((call) => call.includes("/bin/bash") && call.includes(PRE_START));
        const restarts = indexesOf(RESTART);
        expect(restarts).toHaveLength(2);
        // The routine start first, then today's sequence with its own restart.
        expect(restarts[0]).toBeLessThan(indexesOf(ENTER)[1]);
        expect(indexesOf(ENTER)[1]).toBeLessThan(indexesOf("systemctl stop clawbox-gateway.service").at(-1)!);
        expect(indexesOf("systemctl stop clawbox-gateway.service").at(-1)).toBeLessThan(preStart);
        expect(preStart).toBeLessThan(indexesOf(DOCTOR)[0]);
        expect(indexesOf(DOCTOR)[0]).toBeLessThan(indexesOf(LEAVE)[1]);
        expect(indexesOf(LEAVE)[1]).toBeLessThan(restarts[1]);
        const env = (mockExecFile.mock.calls[preStart]?.[2] as { env?: NodeJS.ProcessEnv } | undefined)?.env;
        expect(env?.CLAWBOX_PRESTART_OUTSIDE_UNIT).toBe("1");
      });

      it("runs the full repair, not a failed step, when systemd refuses that start", async () => {
        // The unit's pre-start exited non-zero: `systemctl restart` fails. That
        // is the start the repair exists for, so the step's verdict is the
        // repair's own restart, which comes up here.
        const state = await verifyAfterPostUpdate({ firstRestartRefused: true, listensAfter: 2 });
        expect(state.error).toBeUndefined();
        expect(state.phase).toBe("completed");
        expect(logged).toContain(FALLBACK_LINE);
        expect(indexesOf(RESTART)).toHaveLength(2);
        expect(indexesOf(RESTART)[0]).toBeLessThan(indexesOf(ENTER)[1]);
        expect(indexesOf(DOCTOR)[0]).toBeLessThan(indexesOf(RESTART)[1]);
      });

      it("keeps the full repair when doctor's record does not cover the installed core", async () => {
        // incomplete, another core, no file, unreadable: all `false` from the
        // reader (openclaw-migration-status-doctor.test.ts).
        mockDoctorRefusal.mockResolvedValue(RECORD_OLD);
        const state = await verifyAfterPostUpdate();
        expect(state.phase).toBe("completed");
        expectFullRepair();
        expect(indexesOf(RESTART)).toHaveLength(1);
        expect(refusedFor(RECORD_OLD)).toBe(true);
      });

      // That run is recorded as install.sh records its own, so the next
      // updates start without doctor for another 30 days. Inside the mask:
      // after doctor, before the gateway is let start again.
      it("records a fresh doctor verdict when the full repair's doctor completed", async () => {
        mockDoctorRefusal.mockResolvedValue(RECORD_OLD);
        await verifyAfterPostUpdate({ doctor: "Doctor complete.\n" });
        expect(doctorRecorded).toHaveLength(1);
        expect(doctorRecorded[0]).toBeGreaterThan(indexesOf(DOCTOR)[0]);
        expect(doctorRecorded[0]).toBeLessThanOrEqual(indexesOf(LEAVE)[1]);
        expect(doctorMarkedDue).toHaveLength(0);
        // …and the update's log says so, once.
        expect(doctorOutcomes()).toEqual([RECORDED_LINE]);
      });

      it("never says the run is recorded when the helper could not record it", async () => {
        mockDoctorRefusal.mockResolvedValue(RECORD_OLD);
        mockRecordDoctorComplete.mockResolvedValueOnce(false);
        await verifyAfterPostUpdate({ doctor: "Doctor complete.\n" });
        expect(doctorOutcomes()).toEqual([`${DOCTOR_LINE}completed, but its run could not be recorded; the record stays as it was`]);
        expect(logged.some((line) => line.includes("its run is recorded"))).toBe(false);
      });

      const NOT_COMPLETED: [string, string | Error, string][] = [
        ["doctor failed", new Error("Command failed: openclaw doctor --fix"), "did not complete"],
        ["a signal the updater did not send ended doctor",
          Object.assign(new Error("Command failed: openclaw doctor --fix"), {
            code: null, killed: false, signal: "SIGKILL", stdout: "Checking agent main…\n", stderr: "",
          }), "did not complete"],
        ["doctor says its migration did not finish", "Legacy session store requires migration; run doctor again\n",
          "exited 0 but its migration did not finish"],
      ];

      it.each(NOT_COMPLETED)("records no verdict, and marks the recorded run due again, when %s", async (_what, doctor, how) => {
        // A `complete` from before this run must not stand in for it: the next
        // update runs doctor again, as it did at every update before.
        mockDoctorRefusal.mockResolvedValue("the gateway journal names legacy state");
        const state = await verifyAfterPostUpdate({ doctor });
        expect(indexesOf(DOCTOR)).toHaveLength(1);
        expect(doctorRecorded).toHaveLength(0);
        expect(doctorMarkedDue).toHaveLength(1);
        expect(doctorMarkedDue[0]).toBeGreaterThan(indexesOf(DOCTOR)[0]);
        expect(doctorMarkedDue[0]).toBeLessThanOrEqual(indexesOf(LEAVE)[1]);
        expect(state.steps.find((step) => step.id === "gateway_verify")?.status).toBe("completed");
        expect(doctorOutcomes()).toEqual([`${DOCTOR_LINE}${how}; ${DUE}`]);
      });

      it.each(NOT_COMPLETED)("never says the run is marked due when the helper could not mark it, when %s", async (_what, doctor, how) => {
        mockDoctorRefusal.mockResolvedValue("the gateway journal names legacy state");
        mockMarkDoctorDue.mockResolvedValueOnce(false);
        await verifyAfterPostUpdate({ doctor });
        expect(doctorOutcomes()).toEqual([`${DOCTOR_LINE}${how}; ${NOT_DUE}`]);
        expect(logged.some((line) => line.includes(DUE))).toBe(false);
      });

      it("records nothing on a routine start, which runs no doctor", async () => {
        await verifyAfterPostUpdate();
        expect(indexesOf(DOCTOR)).toHaveLength(0);
        expect(doctorRecorded).toHaveLength(0);
        expect(doctorMarkedDue).toHaveLength(0);
        expect(logged.filter((line) => line.startsWith(DOCTOR_LINE))).toEqual([]);
      });

      it.each([
        ["a capability consent refusal", 'Plugin "discord" requires capability consent; rerun with --accept-capabilities.\n'],
        ["a plugin payload refusal", 'Plugin "discord": configured plugin payload verification failed (missing): gone.\n'],
        ["legacy state", "conflicting plugin install metadata in installs.json\n"],
        ["a SQLite lock failure", "[sqlite/transaction] SQLite transaction lock wait failed\n"],
      ])("keeps the full repair when the journal names %s", async (what, journal) => {
        await verifyAfterPostUpdate({ journal });
        expectFullRepair();
        expect(refusedFor(`the gateway journal names ${what}`)).toBe(true);
      });

      // journalctl's own text for a unit with no entries this boot, without
      // `-q`: alone, and under the header line some versions print.
      it.each([
        ["journalctl failed", new Error("Failed to open the journal")],
        ["the gateway logged nothing this boot", "-- No entries --\n"],
        ["the gateway logged nothing this boot (with the journal's header)",
          "-- Journal begins at Mon 2026-11-09 10:00:00 UTC, ends at Thu 2026-11-12 19:00:00 UTC. --\n-- No entries --\n"],
      ])("keeps the full repair when the journal says nothing: %s", async (_what, journal) => {
        // Silence is not "no blocker": it is no evidence either way.
        const state = await verifyAfterPostUpdate({ journal });
        expect(state.phase).toBe("completed");
        expectFullRepair();
        expect(indexesOf(RESTART)).toHaveLength(1);
        expect(refusedFor("the gateway journal says nothing this boot, or could not be read")).toBe(true);
      });

      it.each<[string, () => string | Error, string]>([
        ["still in its pre-start", () => unitShow({ ActiveState: "activating", SubState: "start-pre", Job: "41" }),
          "clawbox-gateway.service is activating (start-pre) with a job queued"],
        ["failed", () => unitShow({ ActiveState: "failed", SubState: "failed", Result: "exit-code" }),
          "clawbox-gateway.service is failed (failed, exit-code)"],
        ["stopped with a start queued", () => unitShow({ ActiveState: "inactive", SubState: "dead", Job: "42" }),
          "clawbox-gateway.service is inactive (dead) with a job queued"],
        ["up already", () => unitShow({ ActiveState: "active", SubState: "running" }),
          "clawbox-gateway.service is active (running)"],
        ["not answering systemctl", () => new Error("Connection timed out"),
          "systemctl could not describe clawbox-gateway.service"],
      ])("keeps the full repair when the unit is %s", async (what, unit, why) => {
        const state = await verifyAfterPostUpdate({
          unit,
          // A pre-start is left to finish before the stop, never killed by a
          // restart of the routine start's.
          subState: what === "still in its pre-start" ? (read) => (read === 0 ? "start-pre" : "dead") : undefined,
        });
        expect(state.phase).toBe("completed");
        expectFullRepair();
        expect(indexesOf(RESTART)).toHaveLength(1);
        if (what === "still in its pre-start") expect(logged).toContain(PRE_START_WAIT_LINE);
        // The log names the gate: which state, or that systemctl could not say.
        expect(logged.filter((line) => line.startsWith(REFUSED))).toEqual([`${REFUSED}${why}`]);
      });

      it("keeps the full repair for the OpenClaw-only update's restart-first verify", async () => {
        await verifyAfterPostUpdate({ start: "openclaw-only" });
        expectFullRepair();
        expect(logged.filter((line) => line.startsWith(REFUSED))).toEqual([`${REFUSED}the OpenClaw update restarts the gateway`]);
        // restartFirst never asks: the record is not what decides that path.
        expect(mockDoctorRefusal).not.toHaveBeenCalled();
      });

      it("brings the gateway back after a failed plugin retry without asking the record again", async () => {
        // retryPluginRepairsLeftByOlderCore's fallback is a plain health check:
        // the verify's first call has already cleared the root step's flag, so
        // it waits for the running gateway the way it always did.
        mockRetryAfterCoreUpdate.mockRejectedValueOnce(new Error("codex install refused"));
        const state = await verifyAfterPostUpdate();
        expect(state.phase).toBe("completed");
        expect(mockDoctorRefusal).toHaveBeenCalledTimes(1);
        expect(indexesOf(RESTART)).toHaveLength(1);
        expect(commands().some((call) => call.includes(DOCTOR))).toBe(false);
      });

      it("says the failed plugin retry, not a missing quiesce, when the retry's own quiesce left the gateway down", async () => {
        // The retry stops the gateway under its own quiesce, then fails: the
        // mask is lifted and nothing starts it, so the plain health check that
        // follows finds it down and takes the full repair.
        mockRetryAfterCoreUpdate.mockImplementationOnce(async (hooks) => {
          await hooks.quiesce(async () => {
            throw new Error("codex install refused");
          });
          return { release: null, repaired: [], failed: [] };
        });
        const stops = () => indexesOf("systemctl stop clawbox-gateway.service");
        const state = await verifyAfterPostUpdate({
          up: () => {
            const restarts = indexesOf(RESTART);
            return restarts.length > 0 && (stops().length === 0 || restarts.at(-1)! > stops().at(-1)!);
          },
        });
        expect(state.steps.find((step) => step.id === "gateway_verify")?.status).toBe("completed");
        expect(logged.filter((line) => line.startsWith(REFUSED))).toEqual([
          `${REFUSED}the gateway is not listening after the after-update plugin repair did not complete`,
        ]);
        expect(indexesOf(DOCTOR)).toHaveLength(1);
        expect(indexesOf(RESTART)).toHaveLength(2);
      });

      it("keeps the full repair, with no routine start, for a gateway that is down when this update's quiesce did not stop it", async () => {
        // post_update's mask was refused, so nothing of this update stopped the
        // gateway, yet it is down (it crashed, say): the routine start is only
        // for a gateway the update's own quiesce stopped.
        const state = await verifyAfterPostUpdate({ quiesceRefused: true });
        expect(logged.some((line) => line.startsWith(ROUTINE_LINE))).toBe(false);
        expect(mockDoctorRefusal).not.toHaveBeenCalled();
        expect(logged.filter((line) => line.startsWith(REFUSED))).toEqual([
          `${REFUSED}the gateway is not listening, and this update's own quiesce did not stop it`,
        ]);
        const calls = commands();
        const preStart = calls.findIndex((call) => call.includes("/bin/bash") && call.includes(PRE_START));
        expect(calls.some((call) => call.includes(POST_UPDATE))).toBe(false);
        expect(indexesOf(RESTART)).toHaveLength(1);
        expect(indexesOf(ENTER)).toHaveLength(2);
        expect(indexesOf(ENTER)[1]).toBeLessThan(preStart);
        expect(preStart).toBeLessThan(indexesOf(DOCTOR)[0]);
        expect(indexesOf(DOCTOR)[0]).toBeLessThan(indexesOf(RESTART)[0]);
        expect(state.steps.find((step) => step.id === "gateway_verify")?.status).toBe("completed");
      });

      /**
       * install.sh's gateway setup step leaves a running gateway to this check
       * and notes which run of the unit it left (systemd's InvocationID). If
       * nothing stopped that run afterwards — post_update's quiesce failed at
       * or before its stop and the update went on — the check must not accept
       * it: it is the process from before the update. It is started the
       * routine way and verified. A gateway started again since (the build
       * pause, a boot, the quiesce) is another run and costs nothing.
       */
      describe("a gateway the update's gateway setup step left running", () => {
        const leave = (run: string) => writeFileSync(note, `${run}\n`);

        it("starts it again, the routine way, when nothing stopped it after that step", async () => {
          leave(runId(0));
          const state = await verifyAfterPostUpdate({ quiesceRefused: true, listensAfter: 0 });
          expect(state.steps.find((step) => step.id === "gateway_verify")?.status).toBe("completed");
          expect(logged).toContain(LEFT_RUNNING_LINE);
          const calls = commands();
          expect(calls.some((call) => call.includes(POST_UPDATE))).toBe(false);
          expect(indexesOf(RESTART)).toHaveLength(1);
          // No repair it would not have had: no pre-start outside the unit, no doctor.
          expect(calls.some((call) => call.includes("/bin/bash") && call.includes(PRE_START))).toBe(false);
          expect(indexesOf(DOCTOR)).toHaveLength(0);
          // Its run was asked before the start, and the start's own journal read after the chat.
          expect(indexesOf(ASK_RUN)[0]).toBeLessThan(indexesOf(RESTART)[0]);
          expect(indexesOf(START_JOURNAL)).toHaveLength(1);
          expect(calls[indexesOf(START_JOURNAL)[0]]).toContain(`${START_JOURNAL}${runId(1)}`);
        });

        it("runs the full repair when that start does not come up", async () => {
          leave(runId(0));
          const state = await verifyAfterPostUpdate({
            quiesceRefused: true,
            up: (restarts) => restarts === 0 || restarts >= 2,
          });
          expect(state.steps.find((step) => step.id === "gateway_verify")?.status).toBe("completed");
          expect(logged).toContain(LEFT_RUNNING_LINE);
          expect(logged).toContain(FALLBACK_LINE);
          expect(indexesOf(RESTART)).toHaveLength(2);
          expect(indexesOf(DOCTOR)[0]).toBeLessThan(indexesOf(RESTART)[1]);
          expect(indexesOf(DOCTOR)[0]).toBeGreaterThan(indexesOf(RESTART)[0]);
        });

        it.each<[string, () => void, ((restarts: number) => string | Error) | undefined, string]>([
          ["the note cannot be read", () => mkdirSync(note), undefined, "the gateway setup step's note cannot be read"],
          ["the note is empty", () => writeFileSync(note, ""), undefined, "the gateway setup step's note cannot be read"],
          ["the note is not an id", () => writeFileSync(note, "not an id\n"), undefined, "the gateway setup step's note cannot be read"],
          ["systemd cannot name the running gateway's run", () => leave(runId(0)), () => new Error("Connection timed out"),
            "systemctl could not name the gateway's run"],
          ["systemd answers no id for the running gateway", () => leave(runId(0)), () => "InvocationID=\n",
            "systemctl could not name the gateway's run"],
        ])("starts it again when %s", async (_what, arrange, run, why) => {
          arrange();
          await verifyAfterPostUpdate({ quiesceRefused: true, listensAfter: 0, run });
          expect(logged).toContain(`${STARTING_AGAIN}${why}`);
          expect(indexesOf(RESTART).length).toBeGreaterThanOrEqual(1);
        });

        // The normal paths cost nothing.
        it("accepts a gateway started again since that step (the build pause), with no restart", async () => {
          leave("f".repeat(32));
          const state = await verifyAfterPostUpdate({ quiesceRefused: true, listensAfter: 0 });
          expect(state.steps.find((step) => step.id === "gateway_verify")?.status).toBe("completed");
          expect(logged.some((line) => line.startsWith(STARTING_AGAIN))).toBe(false);
          expect(indexesOf(RESTART)).toHaveLength(0);
          expect(indexesOf(START_JOURNAL)).toHaveLength(0);
        });

        it("accepts the running gateway with no note, without asking systemd for its run (the box rebooted)", async () => {
          await verifyAfterPostUpdate({ quiesceRefused: true, listensAfter: 0 });
          expect(logged.some((line) => line.startsWith(STARTING_AGAIN))).toBe(false);
          expect(indexesOf(RESTART)).toHaveLength(0);
          expect(indexesOf(ASK_RUN)).toHaveLength(0);
        });

        it("adds nothing when post_update's quiesce stopped it: the routine start is the one restart", async () => {
          leave(runId(0));
          const state = await verifyAfterPostUpdate();
          expect(state.phase).toBe("completed");
          expect(logged.some((line) => line.startsWith(STARTING_AGAIN))).toBe(false);
          expect(logged.some((line) => line.startsWith(ROUTINE_LINE))).toBe(true);
          expect(indexesOf(RESTART)).toHaveLength(1);
          // The one run asked is the routine start's, after it.
          expect(indexesOf(ASK_RUN)).toHaveLength(1);
          expect(indexesOf(ASK_RUN)[0]).toBeGreaterThan(indexesOf(RESTART)[0]);
        });
      });
    });

    it("records consent for a NON-Codex managed plugin the gateway named", async () => {
      // TASK-603. The 2026-09-01 outage was `discord`, not `codex`: the core
      // refuses readiness for any enabled plugin whose declared capability
      // surface is unconsented, names it, and tells the operator to rerun with
      // --accept-capabilities. This recovery matched the literal word `codex`,
      // so the box went through the whole quiesce/pre-start/doctor/restart pass
      // untouched and the owner was handed that sentence about a CLI he never
      // ran. `plugins enable <id> --accept-capabilities` is the harness's own
      // idempotent consent verb — the same one gateway-pre-start.sh uses for
      // Codex — and it touches no registry, which matters on a box whose
      // network may be why the update is being repaired.
      setupExecFileMock({
        "clawbox-run-root-step.sh post_update": { stdout: "", stderr: "" },
        "/usr/bin/journalctl -u clawbox-gateway.service": {
          stdout: "Plugin \"discord\" requires capability consent; rerun with --accept-capabilities.\n",
          stderr: "",
        },
        ping: { stdout: "", stderr: "" },
        systemctl: { stdout: "", stderr: "" },
        openclaw: { stdout: "1.0.0", stderr: "" },
        "/bin/bash": { stdout: "", stderr: "" },
      });

      vi.resetModules();
      mockGet.mockResolvedValue(true);
      mockSet.mockResolvedValue();
      mockSetMany.mockResolvedValue();
      mockRebuiltBox();
      // Health is impossible until the consent AND the later restart happened,
      // so merely running the pre-start can never make this green.
      mockGatewayUp.mockImplementation(async () => {
        const calls = mockExecFile.mock.calls.map(([cmd, args]) =>
          `${cmd} ${(args as string[]).join(" ")}`,
        );
        const consentIndex = calls.findIndex((call) =>
          call.includes("plugins enable discord --accept-capabilities"),
        );
        const restartIndex = calls.findIndex((call) =>
          call.includes("systemctl restart clawbox-gateway.service"),
        );
        return consentIndex >= 0 && restartIndex > consentIndex;
      });
      updater = await import("@/lib/updater");

      updater.resetUpdateState();
      expect(await updater.checkContinuation()).toBe(true);
      await vi.waitFor(() => expect(updater.getUpdateState().phase).toBe("completed"));

      const calls = mockExecFile.mock.calls.map(([cmd, args]) =>
        `${cmd} ${(args as string[]).join(" ")}`,
      );
      expect(calls.some((call) => call.includes("plugins enable discord --accept-capabilities")))
        .toBe(true);
      // Never a reinstall for this arm: the package is on disk (the gateway
      // would not be naming it otherwise) and an unpinned npm fetch mid-update
      // is the failure this repair exists to get out of.
      expect(calls.some((call) => call.includes("plugins install @openclaw/discord"))).toBe(false);
    });

    it("repairs EVERY managed plugin the boot journal names, not just the first", async () => {
      // The journal tail is the whole boot (`journalctl -b`) and the gateway
      // restarts several times during an update, so a stale line can sit ahead
      // of the live one. Reading only the first match repaired codex — already
      // consented by the pre-start — while `getGatewayFailureDetail`, which
      // scans in reverse, handed the owner the DISCORD sentence. Same call,
      // two halves disagreeing about which plugin is blocking.
      setupExecFileMock({
        "clawbox-run-root-step.sh post_update": { stdout: "", stderr: "" },
        "/usr/bin/journalctl -u clawbox-gateway.service": {
          stdout: [
            'Plugin "codex" requires capability consent; rerun with --accept-capabilities.',
            "Codex runtime plugin capabilities accepted/current",
            'Plugin "discord" requires capability consent; rerun with --accept-capabilities.',
            "",
          ].join("\n"),
          stderr: "",
        },
        ping: { stdout: "", stderr: "" },
        systemctl: { stdout: "", stderr: "" },
        openclaw: { stdout: "1.0.0", stderr: "" },
        "/bin/bash": { stdout: "", stderr: "" },
      });

      vi.resetModules();
      mockGet.mockResolvedValue(true);
      mockSet.mockResolvedValue();
      mockSetMany.mockResolvedValue();
      mockRebuiltBox();
      mockGatewayUp.mockImplementation(async () =>
        mockExecFile.mock.calls.some(([cmd, args]) =>
          `${cmd} ${(args as string[]).join(" ")}`
            .includes("plugins enable discord --accept-capabilities"),
        ),
      );
      updater = await import("@/lib/updater");

      updater.resetUpdateState();
      expect(await updater.checkContinuation()).toBe(true);
      await vi.waitFor(() => expect(updater.getUpdateState().phase).toBe("completed"));

      const calls = mockExecFile.mock.calls.map(([cmd, args]) =>
        `${cmd} ${(args as string[]).join(" ")}`,
      );
      expect(calls.some((call) => call.includes(`plugins install @openclaw/codex@${PINNED_CORE} --force --accept-capabilities`)))
        .toBe(true);
      expect(calls.some((call) => call.includes("plugins enable discord --accept-capabilities")))
        .toBe(true);
    });

    it("leaves a managed plugin the OWNER switched off switched off", async () => {
      // `plugins enable` writes `plugins.entries.<id>.enabled = true`, and the
      // journal tail predates the pre-start. So an owner who reached for the
      // Terminal and ran `openclaw plugins disable discord` to get his box back
      // would have had the channel — and consent in his name — restored by the
      // next update. The Codex arm has always respected this; the new one must.
      setupExecFileMock({
        "clawbox-run-root-step.sh post_update": { stdout: "", stderr: "" },
        "/usr/bin/journalctl -u clawbox-gateway.service": {
          stdout: 'Plugin "discord" requires capability consent; rerun with --accept-capabilities.\n',
          stderr: "",
        },
        ping: { stdout: "", stderr: "" },
        systemctl: { stdout: "", stderr: "" },
        openclaw: { stdout: "1.0.0", stderr: "" },
        "/bin/bash": { stdout: "", stderr: "" },
      });

      vi.resetModules();
      mockGet.mockResolvedValue(true);
      mockSet.mockResolvedValue();
      mockSetMany.mockResolvedValue();
      mockRebuiltBox();
      mockReadFile.mockImplementation(async (file) => {
        const name = String(file);
        if (name.endsWith("BUILD_ID")) return "rebuilt-build-id\n";
        if (name.endsWith("openclaw.json")) {
          return JSON.stringify({ plugins: { entries: { discord: { enabled: false } } } });
        }
        throw new Error("ENOENT");
      });
      mockGatewayUp.mockResolvedValue(false);
      updater = await import("@/lib/updater");

      updater.resetUpdateState();
      expect(await updater.checkContinuation()).toBe(true);
      await vi.waitFor(() => expect(updater.getUpdateState().phase).toBe("failed"));

      const calls = mockExecFile.mock.calls.map(([cmd, args]) =>
        `${cmd} ${(args as string[]).join(" ")}`,
      );
      expect(calls.some((call) => call.includes("plugins enable discord"))).toBe(false);
    });

    it("repairs a plugin named twice under different spellings only ONCE", async () => {
      // One boot's journal can carry both spellings — a restart before the
      // registry key changed, an alias from `plugins list`. Repairing per raw
      // name would give the pinned force-install two six-minute budgets back
      // to back on a Jetson for one plugin.
      setupExecFileMock({
        "clawbox-run-root-step.sh post_update": { stdout: "", stderr: "" },
        "/usr/bin/journalctl -u clawbox-gateway.service": {
          stdout: [
            'Plugin "discord" requires capability consent; rerun with --accept-capabilities.',
            'Plugin "openclaw-discord" requires capability consent; rerun with --accept-capabilities.',
            "",
          ].join("\n"),
          stderr: "",
        },
        ping: { stdout: "", stderr: "" },
        systemctl: { stdout: "", stderr: "" },
        openclaw: { stdout: "1.0.0", stderr: "" },
        "/bin/bash": { stdout: "", stderr: "" },
      });

      vi.resetModules();
      mockGet.mockResolvedValue(true);
      mockSet.mockResolvedValue();
      mockSetMany.mockResolvedValue();
      mockRebuiltBox();
      mockGatewayUp.mockImplementation(async () =>
        mockExecFile.mock.calls.some(([cmd, args]) =>
          `${cmd} ${(args as string[]).join(" ")}`.includes("plugins enable"),
        ),
      );
      updater = await import("@/lib/updater");

      updater.resetUpdateState();
      expect(await updater.checkContinuation()).toBe(true);
      await vi.waitFor(() => expect(updater.getUpdateState().phase).toBe("completed"));

      const enables = mockExecFile.mock.calls
        .map(([cmd, args]) => `${cmd} ${(args as string[]).join(" ")}`)
        .filter((call) => call.includes("plugins enable"));
      expect(enables).toHaveLength(1);
      // The FIRST spelling the journal used — the name the registry answered to
      // when it refused.
      expect(enables[0]).toContain("plugins enable discord --accept-capabilities");
    });

    it("respects an owner-disabled plugin recorded under its ALIAS", async () => {
      // The journal names the core's own plugin id (`discord`), while
      // `plugins.entries` can be keyed under the alias `ensureChannelPlugin`
      // enabled it as (`openclaw-discord`). A literal lookup misses the
      // owner's explicit `enabled: false` and reads it as "no opinion", so the
      // repair switches his channel back on with consent granted in his name.
      setupExecFileMock({
        "clawbox-run-root-step.sh post_update": { stdout: "", stderr: "" },
        "/usr/bin/journalctl -u clawbox-gateway.service": {
          stdout: 'Plugin "discord" requires capability consent; rerun with --accept-capabilities.\n',
          stderr: "",
        },
        ping: { stdout: "", stderr: "" },
        systemctl: { stdout: "", stderr: "" },
        openclaw: { stdout: "1.0.0", stderr: "" },
        "/bin/bash": { stdout: "", stderr: "" },
      });

      vi.resetModules();
      mockGet.mockResolvedValue(true);
      mockSet.mockResolvedValue();
      mockSetMany.mockResolvedValue();
      mockRebuiltBox();
      mockReadFile.mockImplementation(async (file) => {
        const name = String(file);
        if (name.endsWith("BUILD_ID")) return "rebuilt-build-id\n";
        if (name.endsWith("openclaw.json")) {
          return JSON.stringify({
            plugins: { entries: { "openclaw-discord": { enabled: false } } },
          });
        }
        throw new Error("ENOENT");
      });
      mockGatewayUp.mockResolvedValue(false);
      updater = await import("@/lib/updater");

      updater.resetUpdateState();
      expect(await updater.checkContinuation()).toBe(true);
      await vi.waitFor(() => expect(updater.getUpdateState().phase).toBe("failed"));

      const calls = mockExecFile.mock.calls.map(([cmd, args]) =>
        `${cmd} ${(args as string[]).join(" ")}`,
      );
      expect(calls.some((call) => call.includes("plugins enable discord"))).toBe(false);
    });

    it("leaves a plugin ClawBox does not manage to its owner", async () => {
      // Consenting on the owner's behalf is only defensible for a package
      // ClawBox chose and installed. Something he added from the Terminal has
      // an owner who can answer for it, and the failure detail still names it.
      setupExecFileMock({
        "clawbox-run-root-step.sh post_update": { stdout: "", stderr: "" },
        "/usr/bin/journalctl -u clawbox-gateway.service": {
          stdout: "Plugin \"weatherbot\" requires capability consent; rerun with --accept-capabilities.\n",
          stderr: "",
        },
        ping: { stdout: "", stderr: "" },
        systemctl: { stdout: "", stderr: "" },
        openclaw: { stdout: "1.0.0", stderr: "" },
        "/bin/bash": { stdout: "", stderr: "" },
      });

      vi.resetModules();
      mockGet.mockResolvedValue(true);
      mockSet.mockResolvedValue();
      mockSetMany.mockResolvedValue();
      mockRebuiltBox();
      mockGatewayUp.mockResolvedValue(false);
      updater = await import("@/lib/updater");

      updater.resetUpdateState();
      expect(await updater.checkContinuation()).toBe(true);
      await vi.waitFor(() => {
        const state = updater.getUpdateState();
        expect(state.phase).toBe("failed");
        expect(state.error).toContain('Plugin "weatherbot" requires capability consent');
      });

      const calls = mockExecFile.mock.calls.map(([cmd, args]) =>
        `${cmd} ${(args as string[]).join(" ")}`,
      );
      expect(calls.some((call) => call.includes("plugins enable weatherbot"))).toBe(false);
    });

    it("reinstalls a managed plugin whose payload a core upgrade orphaned", async () => {
      // TASK-602. A core bump re-keys `~/.openclaw/npm/projects/` by the new
      // generation, so the payloads installed against the old one are no longer
      // reachable. The core then refuses readiness with a DIFFERENT sentence
      // from the consent one — `configured plugin payload verification failed`
      // — and `plugins enable` cannot answer it: the package is not on disk to
      // be consented to. The repair that works is the pinned reinstall, the
      // same one the Codex arm already runs.
      setupExecFileMock({
        "clawbox-run-root-step.sh post_update": { stdout: "", stderr: "" },
        "/usr/bin/journalctl -u clawbox-gateway.service": {
          stdout: [
            "OpenClaw plugin verification failed; refusing to report the gateway ready.",
            '- Plugin "discord": configured plugin payload verification failed '
              + "(missing-install-path): install path is missing. "
              + "Run `openclaw update repair` to retry plugin repair.",
            "Resolve the plugin verification errors above, then restart the Gateway.",
            "clawbox-gateway.service: Start request repeated too quickly.",
            "",
          ].join("\n"),
          stderr: "",
        },
        ping: { stdout: "", stderr: "" },
        systemctl: { stdout: "", stderr: "" },
        openclaw: { stdout: "1.0.0", stderr: "" },
        "/bin/bash": { stdout: "", stderr: "" },
      });

      vi.resetModules();
      mockGet.mockResolvedValue(true);
      mockSet.mockResolvedValue();
      mockSetMany.mockResolvedValue();
      mockRebuiltBox();
      // Only the reinstall can make this box healthy: consenting to a package
      // that is not on disk changes nothing.
      mockGatewayUp.mockImplementation(async () => {
        const calls = mockExecFile.mock.calls.map(([cmd, args]) =>
          `${cmd} ${(args as string[]).join(" ")}`,
        );
        const repairIndex = calls.findIndex((call) =>
          call.includes(`plugins install @openclaw/discord@${PINNED_CORE} --force --accept-capabilities`),
        );
        const restartIndex = calls.findIndex((call) =>
          call.includes("systemctl restart clawbox-gateway.service"),
        );
        return repairIndex >= 0 && restartIndex > repairIndex;
      });
      updater = await import("@/lib/updater");

      updater.resetUpdateState();
      expect(await updater.checkContinuation()).toBe(true);
      await vi.waitFor(() => expect(updater.getUpdateState().phase).toBe("completed"));

      const calls = mockExecFile.mock.calls.map(([cmd, args]) =>
        `${cmd} ${(args as string[]).join(" ")}`,
      );
      expect(calls.some((call) =>
        call.includes(`plugins install @openclaw/discord@${PINNED_CORE} --force --accept-capabilities`),
      )).toBe(true);
    });

    it("names the plugin the core refused, not the systemd start-limit line", async () => {
      // TASK-602's customer-visible half. systemd gives up after the core has
      // exited 21 times, so the LAST journal line on the box is its own
      // start-limit message. With no pattern for the verification refusal the
      // owner was handed that line — nothing about a plugin, nothing to act on
      // — while the sentence naming the plugin sat a few lines above it.
      setupExecFileMock({
        "clawbox-run-root-step.sh post_update": { stdout: "", stderr: "" },
        "/usr/bin/journalctl -u clawbox-gateway.service": {
          stdout: [
            "OpenClaw plugin verification failed; refusing to report the gateway ready.",
            '- Plugin "whatsapp": configured plugin payload verification failed '
              + "(missing-install-path): install path is missing. "
              + "Run `openclaw update repair` to retry plugin repair.",
            "clawbox-gateway.service: Start request repeated too quickly.",
            "clawbox-gateway.service: Failed with result 'exit-code'.",
            "",
          ].join("\n"),
          stderr: "",
        },
        ping: { stdout: "", stderr: "" },
        systemctl: { stdout: "", stderr: "" },
        openclaw: { stdout: "1.0.0", stderr: "" },
        "/bin/bash": { stdout: "", stderr: "" },
      });

      vi.resetModules();
      mockGet.mockResolvedValue(true);
      mockSet.mockResolvedValue();
      mockSetMany.mockResolvedValue();
      mockRebuiltBox();
      mockGatewayUp.mockResolvedValue(false);
      updater = await import("@/lib/updater");

      updater.resetUpdateState();
      expect(await updater.checkContinuation()).toBe(true);
      await vi.waitFor(() => expect(updater.getUpdateState().phase).toBe("failed"));

      const error = updater.getUpdateState().error ?? "";
      expect(error).toContain('Plugin "whatsapp"');
      expect(error).toContain("configured plugin payload verification failed");
      expect(error).not.toContain("Start request repeated too quickly");
    });

    it("continues to doctor and restart when the targeted Codex repair fails", async () => {
      setupExecFileMock({
        // BOTH specs: the pinned one and the unpinned fallback behind it. With
        // only the pinned one refused this would exercise the fallback path
        // succeeding, not the failure this case is about.
        "plugins install @openclaw/codex": new Error(
          "Codex repair timed out",
        ),
        "clawbox-run-root-step.sh post_update": { stdout: "", stderr: "" },
        "/usr/bin/journalctl -u clawbox-gateway.service": {
          stdout: "Plugin \"codex\" requires capability consent\n",
          stderr: "",
        },
        ping: { stdout: "", stderr: "" },
        systemctl: { stdout: "", stderr: "" },
        openclaw: { stdout: "1.0.0", stderr: "" },
      });
      const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});

      vi.resetModules();
      mockGet.mockResolvedValue(true);
      mockSet.mockResolvedValue();
      mockSetMany.mockResolvedValue();
      mockRebuiltBox();
      mockGatewayUp.mockImplementation(async () =>
        mockExecFile.mock.calls.some(([cmd, args]) =>
          cmd === "/usr/bin/sudo"
            && (args as string[]).join(" ").includes("systemctl restart clawbox-gateway.service"),
        ),
      );
      updater = await import("@/lib/updater");

      updater.resetUpdateState();
      expect(await updater.checkContinuation()).toBe(true);
      await vi.waitFor(() => expect(updater.getUpdateState().phase).toBe("completed"));

      const calls = mockExecFile.mock.calls.map(([cmd, args]) =>
        `${cmd} ${(args as string[]).join(" ")}`,
      );
      expect(warnSpy).toHaveBeenCalledWith(
        "[Updater] payload repair for \"@openclaw/codex\" did not complete:",
        "Codex repair timed out",
      );
      // ONE spec for a consent refusal: the package is on disk, only its
      // consent record is stale, so the unpinned fallback (which exists for a
      // payload that is gone) would be a second npm minute for nothing.
      expect(calls.filter((call) => call.includes("plugins install @openclaw/codex")))
        .toHaveLength(1);
      expect(calls.some((call) => call.includes("openclaw doctor --fix --yes --non-interactive")))
        .toBe(true);
      expect(calls.some((call) => call.includes("systemctl restart clawbox-gateway.service")))
        .toBe(true);
      warnSpy.mockRestore();
    });

    it("falls back to the unpinned spec when the pinned payload is not published", async () => {
      // npm republishes a release under a build suffix (2026.7.1 -> 2026.7.1-2)
      // and a plugin published only under the base version 404s on a pin
      // carrying one. `deepseekPluginSpecs` already answers this the same way.
      setupExecFileMock({
        [`plugins install @openclaw/whatsapp@${PINNED_CORE}`]: new Error("404 Not Found"),
        "clawbox-run-root-step.sh post_update": { stdout: "", stderr: "" },
        "/usr/bin/journalctl -u clawbox-gateway.service": {
          stdout: '- Plugin "whatsapp": configured plugin payload verification failed '
            + "(missing-install-path): install path is missing.\n",
          stderr: "",
        },
        ping: { stdout: "", stderr: "" },
        systemctl: { stdout: "", stderr: "" },
        openclaw: { stdout: "1.0.0", stderr: "" },
        "/bin/bash": { stdout: "", stderr: "" },
      });

      vi.resetModules();
      mockGet.mockResolvedValue(true);
      mockSet.mockResolvedValue();
      mockSetMany.mockResolvedValue();
      mockRebuiltBox();
      mockGatewayUp.mockImplementation(async () =>
        mockExecFile.mock.calls.some(([cmd, args]) =>
          `${cmd} ${(args as string[]).join(" ")}`
            .includes("plugins install @openclaw/whatsapp --force --accept-capabilities"),
        ),
      );
      updater = await import("@/lib/updater");

      updater.resetUpdateState();
      expect(await updater.checkContinuation()).toBe(true);
      await vi.waitFor(() => expect(updater.getUpdateState().phase).toBe("completed"));

      const calls = mockExecFile.mock.calls.map(([cmd, args]) =>
        `${cmd} ${(args as string[]).join(" ")}`,
      );
      expect(calls.filter((call) => call.includes("plugins install @openclaw/whatsapp")))
        .toEqual([
          expect.stringContaining(`plugins install @openclaw/whatsapp@${PINNED_CORE} --force --accept-capabilities`),
          expect.stringContaining("plugins install @openclaw/whatsapp --force --accept-capabilities"),
        ]);
    });

    it("still records local consent when the payload install could not run", async () => {
      // `plugins enable` is the one repair here that touches no registry, and
      // the network is often exactly why the update is being repaired. Treating
      // an ATTEMPTED reinstall as a repair would drop it.
      setupExecFileMock({
        "plugins install @openclaw/discord": new Error("getaddrinfo ENOTFOUND registry.npmjs.org"),
        "clawbox-run-root-step.sh post_update": { stdout: "", stderr: "" },
        "/usr/bin/journalctl -u clawbox-gateway.service": {
          stdout: [
            '- Plugin "discord": configured plugin payload verification failed '
              + "(missing-install-path): install path is missing.",
            'Plugin "discord" requires capability consent; rerun with --accept-capabilities.',
            "",
          ].join("\n"),
          stderr: "",
        },
        ping: { stdout: "", stderr: "" },
        systemctl: { stdout: "", stderr: "" },
        openclaw: { stdout: "1.0.0", stderr: "" },
        "/bin/bash": { stdout: "", stderr: "" },
      });

      vi.resetModules();
      mockGet.mockResolvedValue(true);
      mockSet.mockResolvedValue();
      mockSetMany.mockResolvedValue();
      mockRebuiltBox();
      mockGatewayUp.mockImplementation(async () =>
        mockExecFile.mock.calls.some(([cmd, args]) =>
          `${cmd} ${(args as string[]).join(" ")}`
            .includes("plugins enable discord --accept-capabilities"),
        ),
      );
      updater = await import("@/lib/updater");

      updater.resetUpdateState();
      expect(await updater.checkContinuation()).toBe(true);
      await vi.waitFor(() => expect(updater.getUpdateState().phase).toBe("completed"));

      const calls = mockExecFile.mock.calls.map(([cmd, args]) =>
        `${cmd} ${(args as string[]).join(" ")}`,
      );
      expect(calls.some((call) => call.includes("plugins enable discord --accept-capabilities")))
        .toBe(true);
    });

    it("does not re-install a payload the gateway pre-start just put back", async () => {
      // The pre-start reinstalls the channel payloads too, and it runs a moment
      // before this. Re-issuing the identical install would pay a second npm
      // fetch per plugin for a package already back on disk.
      setupExecFileMock({
        "clawbox-run-root-step.sh post_update": { stdout: "", stderr: "" },
        "/usr/bin/journalctl -u clawbox-gateway.service": {
          stdout: '- Plugin "discord": configured plugin payload verification failed '
            + "(missing-install-path): install path is missing.\n",
          stderr: "",
        },
        ping: { stdout: "", stderr: "" },
        systemctl: { stdout: "", stderr: "" },
        openclaw: { stdout: "1.0.0", stderr: "" },
        // The pre-start's own report, in its own words.
        "/bin/bash": {
          stdout: `  discord plugin payload reinstalled (@openclaw/discord@${PINNED_CORE})\n`,
          stderr: "",
        },
      });

      // The pre-start has to actually RUN for its report to exist.
      const priorRoot = process.env.CLAWBOX_ROOT;
      process.env.CLAWBOX_ROOT = process.cwd();
      vi.resetModules();
      mockGet.mockResolvedValue(true);
      mockSet.mockResolvedValue();
      mockSetMany.mockResolvedValue();
      mockRebuiltBox();
      mockGatewayUp.mockImplementation(async () =>
        mockExecFile.mock.calls.some(([cmd, args]) =>
          `${cmd} ${(args as string[]).join(" ")}`
            .includes("systemctl restart clawbox-gateway.service"),
        ),
      );
      updater = await import("@/lib/updater");
      if (priorRoot === undefined) delete process.env.CLAWBOX_ROOT;
      else process.env.CLAWBOX_ROOT = priorRoot;

      updater.resetUpdateState();
      expect(await updater.checkContinuation()).toBe(true);
      await vi.waitFor(() => expect(updater.getUpdateState().phase).toBe("completed"));

      const calls = mockExecFile.mock.calls.map(([cmd, args]) =>
        `${cmd} ${(args as string[]).join(" ")}`,
      );
      expect(calls.some((call) => call.includes("scripts/gateway-pre-start.sh"))).toBe(true);
      expect(calls.some((call) => call.includes("plugins install @openclaw/discord"))).toBe(false);
    });

    it("spends no npm install after the pre-start itself failed", async () => {
      // A payload reinstall is minutes per plugin on a `customRun` step whose
      // timeoutMs is unenforced, spent after a pre-start that just died — and
      // the update reports that failure either way. Consent only there.
      setupExecFileMock({
        "clawbox-run-root-step.sh post_update": { stdout: "", stderr: "" },
        "/usr/bin/journalctl -u clawbox-gateway.service": {
          stdout: '- Plugin "discord": configured plugin payload verification failed '
            + "(missing-install-path): install path is missing.\n",
          stderr: "",
        },
        "/bin/bash": new Error("pre-start failed"),
        ping: { stdout: "", stderr: "" },
        systemctl: { stdout: "", stderr: "" },
        openclaw: { stdout: "1.0.0", stderr: "" },
      });

      const priorRoot = process.env.CLAWBOX_ROOT;
      process.env.CLAWBOX_ROOT = process.cwd();
      vi.resetModules();
      mockGet.mockResolvedValue(true);
      mockSet.mockResolvedValue();
      mockSetMany.mockResolvedValue();
      mockRebuiltBox();
      updater = await import("@/lib/updater");
      if (priorRoot === undefined) delete process.env.CLAWBOX_ROOT;
      else process.env.CLAWBOX_ROOT = priorRoot;

      updater.resetUpdateState();
      expect(await updater.checkContinuation()).toBe(true);
      await vi.waitFor(() => expect(updater.getUpdateState().phase).toBe("failed"));

      const calls = mockExecFile.mock.calls.map(([cmd, args]) =>
        `${cmd} ${(args as string[]).join(" ")}`,
      );
      expect(calls.some((call) => call.includes("plugins install @openclaw/discord"))).toBe(false);
    });

    it("retries a failed maintenance unmask and surfaces the cleanup failure", async () => {
      setupExecFileMock({
        "clawbox-gateway-maintenance.sh leave": new Error("unmask failed"),
        "clawbox-run-root-step.sh post_update": { stdout: "", stderr: "" },
        ping: { stdout: "", stderr: "" },
        systemctl: { stdout: "", stderr: "" },
        openclaw: { stdout: "1.0.0", stderr: "" },
      });
      const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

      vi.resetModules();
      mockGet.mockResolvedValue(true);
      mockSet.mockResolvedValue();
      mockSetMany.mockResolvedValue();
      mockRebuiltBox();
      updater = await import("@/lib/updater");

      updater.resetUpdateState();
      expect(await updater.checkContinuation()).toBe(true);
      await vi.waitFor(
        () => expect(updater.getUpdateState().phase).toBe("failed"),
        { timeout: 5_000 },
      );

      const unmaskCalls = mockExecFile.mock.calls.filter(([cmd, args]) =>
        cmd === "/usr/bin/sudo"
          && (args as string[]).join(" ").includes("clawbox-gateway-maintenance.sh leave"),
      );
      expect(unmaskCalls.length).toBeGreaterThanOrEqual(3);
      expect(updater.getUpdateState().steps.find((step) => step.id === "post_update")?.error)
        .toContain("unmask failed");
      errorSpy.mockRestore();
    });

    it("keeps the repair record when `plugins enable` exits 0 without writing", async () => {
      // The read-back's own case. `plugins enable` returning 0 is not the same
      // as the entry being on, and clearing the badge on the exit code alone is
      // the exact false success this card is about — one screen further out
      // than the boot script's "gateway will still start".
      setupExecFileMock({
        "clawbox-run-root-step.sh post_update": { stdout: "", stderr: "" },
        "/usr/bin/journalctl -u clawbox-gateway.service": {
          stdout: "Plugin \"codex\" requires capability consent\n",
          stderr: "",
        },
        ping: { stdout: "", stderr: "" },
        systemctl: { stdout: "", stderr: "" },
        openclaw: { stdout: "1.0.0", stderr: "" },
        "/bin/bash": { stdout: "", stderr: "" },
      });

      vi.resetModules();
      mockGet.mockResolvedValue(true);
      mockSet.mockResolvedValue();
      mockSetMany.mockResolvedValue();
      mockReadPluginRepairs.mockResolvedValue({
        codex: {
          id: "codex", stage: "install", reason: "offline", atMs: 1,
          disabled: true, spec: `@openclaw/codex@${PINNED_CORE}`,
        },
      });
      mockClawboxDisabledEntryId.mockResolvedValue("codex");
      // The verb exits 0 and the config still says the entry is off.
      mockReadFile.mockImplementation(async (file) => {
        if (String(file).endsWith("BUILD_ID")) return "rebuilt-build-id\n";
        if (String(file).endsWith("/openclaw.json")) {
          return JSON.stringify({ plugins: { entries: { codex: { enabled: false } } } });
        }
        throw new Error("ENOENT");
      });
      mockGatewayUp.mockResolvedValue(true);
      updater = await import("@/lib/updater");

      updater.resetUpdateState();
      expect(await updater.checkContinuation()).toBe(true);
      await vi.waitFor(() => expect(updater.getUpdateState().phase).toBe("completed"));

      // The badge stays: the plugin is installed and still switched off, and
      // the row is the only thing that says so.
      expect(mockClearPluginRepair).not.toHaveBeenCalled();
    });

    it("does not re-enable an explicitly disabled unused Codex plugin from a stale journal line", async () => {
      setupExecFileMock({
        "clawbox-run-root-step.sh post_update": { stdout: "", stderr: "" },
        "/usr/bin/journalctl -u clawbox-gateway.service": {
          stdout: "Plugin \"codex\" requires capability consent\n",
          stderr: "",
        },
        ping: { stdout: "", stderr: "" },
        systemctl: { stdout: "", stderr: "" },
        openclaw: { stdout: "1.0.0", stderr: "" },
      });

      vi.resetModules();
      mockGet.mockResolvedValue(true);
      mockSet.mockResolvedValue();
      mockSetMany.mockResolvedValue();
      mockReadFile.mockImplementation(async (file) => {
        if (String(file).endsWith("BUILD_ID")) return "rebuilt-build-id\n";
        if (String(file).endsWith("/openclaw.json")) {
          return JSON.stringify({
            agents: { defaults: { model: { primary: "openai/gpt-5.6-sol" } } },
            plugins: { entries: { codex: { enabled: false } } },
          });
        }
        throw new Error("ENOENT");
      });
      mockGatewayUp.mockImplementation(async () =>
        mockExecFile.mock.calls.some(([cmd, args]) =>
          cmd === "/usr/bin/sudo"
            && (args as string[]).join(" ").includes("systemctl restart clawbox-gateway.service"),
        ),
      );
      updater = await import("@/lib/updater");

      updater.resetUpdateState();
      expect(await updater.checkContinuation()).toBe(true);
      await vi.waitFor(() => expect(updater.getUpdateState().phase).toBe("completed"));

      const calls = mockExecFile.mock.calls.map(([cmd, args]) =>
        `${cmd} ${(args as string[]).join(" ")}`,
      );
      expect(calls.some((call) =>
        call.includes(`plugins install @openclaw/codex@${PINNED_CORE} --force --accept-capabilities`),
      )).toBe(false);
    });

    it("records explicit consent but does not restart when current pre-start fails", async () => {
      setupExecFileMock({
        "clawbox-run-root-step.sh post_update": { stdout: "", stderr: "" },
        "/usr/bin/journalctl -u clawbox-gateway.service": {
          stdout: "Plugin \"codex\" requires capability consent\n",
          stderr: "",
        },
        "/bin/bash": new Error("pre-start failed"),
        ping: { stdout: "", stderr: "" },
        systemctl: { stdout: "", stderr: "" },
        openclaw: { stdout: "1.0.0", stderr: "" },
      });

      const priorRoot = process.env.CLAWBOX_ROOT;
      process.env.CLAWBOX_ROOT = process.cwd();
      vi.resetModules();
      mockGet.mockResolvedValue(true);
      mockSet.mockResolvedValue();
      mockSetMany.mockResolvedValue();
      mockRebuiltBox();
      updater = await import("@/lib/updater");
      if (priorRoot === undefined) delete process.env.CLAWBOX_ROOT;
      else process.env.CLAWBOX_ROOT = priorRoot;

      updater.resetUpdateState();
      expect(await updater.checkContinuation()).toBe(true);
      await vi.waitFor(() => expect(updater.getUpdateState().phase).toBe("failed"));

      const calls = mockExecFile.mock.calls.map(([cmd, args]) =>
        `${cmd} ${(args as string[]).join(" ")}`,
      );
      const preStartIndex = calls.findIndex((call) => call.includes("scripts/gateway-pre-start.sh"));
      // The LOCAL consent verb, not the pinned reinstall: after a pre-start
      // that just died, minutes of npm buy nothing on an update that is about
      // to report that failure.
      const consentIndex = calls.findIndex((call) =>
        call.includes("plugins enable codex --accept-capabilities"),
      );
      expect(calls.some((call) => call.includes("plugins install @openclaw/codex"))).toBe(false);
      const finalUnmaskIndex = calls
        .map((call, index) => call.includes("clawbox-gateway-maintenance.sh leave") ? index : -1)
        .filter((index) => index >= 0)
        .at(-1) ?? -1;
      expect(consentIndex).toBeGreaterThan(preStartIndex);
      expect(finalUnmaskIndex).toBeGreaterThan(consentIndex);
      expect(calls.some((call) => call.includes("systemctl restart clawbox-gateway.service"))).toBe(false);
    });

    /**
     * B2-02. The pre-start the verify runs OUTSIDE the gateway unit, while the
     * gateway is stopped, printed its steps, its WARNs and a "Timing:" line per
     * check, and all of it went nowhere: on the test box three such runs left
     * no line at all, and their length had to be inferred from the gap between
     * two other lines. The in-unit runs reach the journal through the unit;
     * this one reaches it through the updater's own log, or not at all.
     */
    describe("what the pre-start outside the unit printed", () => {
      const PRE_START = `${process.cwd()}/scripts/gateway-pre-start.sh`;
      const TAG = "[Updater] pre-start (outside the unit)";
      // The script's EXIT trap prints this last on every exit, with the real
      // stamp names: it is the reuse hit/miss summary, so no bound may cut it.
      const TOTAL = "  Timing: pre-start total 5912 ms (exit 0); "
        + "reused instead of re-checked: plugin-consent, codex-registry, claude-code";

      /**
       * How node's promisified execFile rejects: stderr in the message, both
       * streams beside it. A maxBuffer overflow carries a string `code` and
       * leaves `killed`/`signal` undefined, so those are passed explicitly.
       */
      function nodeExecFileError(fields: {
        stdout: string;
        stderr: string;
        code?: number | string | null;
        killed?: boolean | undefined;
        signal?: string | null | undefined;
      }) {
        return Object.assign(new Error(`Command failed: /bin/bash ${PRE_START}\n${fields.stderr}`), {
          code: 1, killed: false, signal: null, ...fields,
        });
      }

      /** Everything the updater logged, one journal line per array entry. */
      function loggedLines(...spies: Array<{ mock: { calls: unknown[][] } }>): string[] {
        return spies.flatMap((spy) => spy.mock.calls.map((call) => call.map(String).join(" ")))
          .flatMap((entry) => entry.split("\n"));
      }

      /** Take a box through gateway_verify's quiesced repair with this pre-start answer. */
      async function verifyWithPreStart(
        answer: { stdout: string; stderr: string } | Error,
        journal = "",
      ) {
        setupExecFileMock({
          "scripts/gateway-pre-start.sh": answer,
          "clawbox-run-root-step.sh post_update": { stdout: "", stderr: "" },
          "/usr/bin/journalctl -u clawbox-gateway.service": { stdout: journal, stderr: "" },
          ping: { stdout: "", stderr: "" },
          systemctl: { stdout: "", stderr: "" },
          openclaw: { stdout: "1.0.0", stderr: "" },
        });
        // The pre-start has to exist where the updater looks for it to run at all.
        const priorRoot = process.env.CLAWBOX_ROOT;
        process.env.CLAWBOX_ROOT = process.cwd();
        vi.resetModules();
        mockGet.mockResolvedValue(true);
        mockSet.mockResolvedValue();
        mockSetMany.mockResolvedValue();
        mockRebuiltBox();
        // Down until the recovery's own restart, so the verify reaches the pre-start.
        mockGatewayUp.mockImplementation(async () =>
          mockExecFile.mock.calls.some(([cmd, args]) =>
            cmd === "/usr/bin/sudo"
              && (args as string[]).join(" ").includes("systemctl restart clawbox-gateway.service"),
          ),
        );
        updater = await import("@/lib/updater");
        if (priorRoot === undefined) delete process.env.CLAWBOX_ROOT;
        else process.env.CLAWBOX_ROOT = priorRoot;

        updater.resetUpdateState();
        expect(await updater.checkContinuation()).toBe(true);
        await vi.waitFor(() => expect(updater.getUpdateState().phase).not.toBe("running"));
        expect(mockExecFile.mock.calls.some(([, args]) =>
          (args as string[]).join(" ").includes("scripts/gateway-pre-start.sh"))).toBe(true);
      }

      it("logs a successful run's stdout and stderr, every line tagged as run outside the unit", async () => {
        const logged = vi.spyOn(console, "log").mockImplementation(() => {});
        await verifyWithPreStart({
          stdout: [
            "  Plugin consent: asking the core (the core package changed)",
            "  Timing: Codex plugin check 812 ms",
            TOTAL,
          ].join("\n") + "\n",
          stderr: "  WARN: could not record the plugin-consent check in /var/lib/clawbox/prestart-stamps.json; "
            + "the next start runs it in full\n",
        });
        const lines = loggedLines(logged);
        logged.mockRestore();

        expect(updater.getUpdateState().phase).toBe("completed");
        expect(lines).toContain(`${TAG}:   Plugin consent: asking the core (the core package changed)`);
        expect(lines).toContain(`${TAG}:   Timing: Codex plugin check 812 ms`);
        expect(lines).toContain(`${TAG}: ${TOTAL}`);
        expect(lines.some((line) => line.startsWith(`${TAG} stderr:`)
          && line.includes("WARN: could not record the plugin-consent check"))).toBe(true);
        // journald makes each line its own entry: an untagged one is a stray.
        for (const line of lines.filter((l) => l.includes("Timing:") || l.includes("WARN:"))) {
          expect(line.startsWith(TAG)).toBe(true);
        }
      });

      it("logs what a failed run printed on stdout, and fails the step with one line naming where it stopped", async () => {
        // `set -euo pipefail` can stop the script with nothing on stderr; the
        // step and Timing lines on stdout are then the only record of where.
        const logged = vi.spyOn(console, "log").mockImplementation(() => {});
        const errors = vi.spyOn(console, "error").mockImplementation(() => {});
        const failure = nodeExecFileError({
          stdout: "  Migrating the auth profiles\n  Timing: legacy auth sweep 4410 ms\n"
            + "  Timing: pre-start total 6120 ms (exit 1); reused instead of re-checked: nothing\n",
          stderr: "  ERROR: OpenClaw 2 auth-profile migration failed\n",
        });
        const original = failure.message;
        await verifyWithPreStart(failure);
        const lines = loggedLines(logged, errors);
        logged.mockRestore();
        errors.mockRestore();

        expect(updater.getUpdateState().phase).toBe("failed");
        expect(lines).toContain(`${TAG}:   Migrating the auth profiles`);
        expect(lines).toContain(
          `${TAG}:   Timing: pre-start total 6120 ms (exit 1); reused instead of re-checked: nothing`,
        );
        expect(lines.some((line) => line.startsWith(`${TAG} failed`) && line.includes("exit 1"))).toBe(true);
        // node's error rides as the cause, unmutated; the owner reads one line
        // built from it instead of node's `Command failed: …` and all of stderr.
        expect(failure.message).toBe(original);
        expect(updater.getUpdateState().steps.find((s) => s.id === "gateway_verify")?.error).toBe(
          'The gateway pre-start failed (exit 1) in "legacy auth sweep"; '
            + "last error output: ERROR: OpenClaw 2 auth-profile migration failed",
        );
      });

      /** The step error the owner reads, and every console.error call the run made, unsplit. */
      async function failWith(failure: Error) {
        const logged = vi.spyOn(console, "log").mockImplementation(() => {});
        const errors = vi.spyOn(console, "error").mockImplementation(() => {});
        await verifyWithPreStart(failure);
        const calls = errors.mock.calls.map((call) => call.map(String).join(" "));
        const state = updater.getUpdateState();
        logged.mockRestore();
        errors.mockRestore();
        expect(state.phase).toBe("failed");
        return {
          stepError: state.steps.find((s) => s.id === "gateway_verify")?.error ?? "",
          runError: state.error ?? "",
          calls,
          lines: calls.flatMap((entry) => entry.split("\n")),
        };
      }

      it("names a signal sent from outside the updater, and quotes no stderr line for a kill", async () => {
        const { stepError, lines } = await failWith(nodeExecFileError({
          stdout: "  Timing: config check 9100 ms\n  Migrating the auth profiles\n",
          stderr: "  ERROR: the core still refuses this config — the gateway will exit 78 until this is fixed: x\n",
          code: null,
          killed: false,
          signal: "SIGKILL",
        }));

        expect(lines.some((line) => line.startsWith(`${TAG} failed`)
          && line.includes("killed by SIGKILL from outside the updater"))).toBe(true);
        expect(stepError).toBe(
          'The gateway pre-start failed (killed by SIGKILL from outside the updater) after "config check".',
        );
        expect(stepError).not.toContain("core still refuses");
      });

      it("fails the step with one bounded, redacted line, however much the pre-start printed", async () => {
        const failure = nodeExecFileError({
          stdout: "  Migrating the auth profiles\n  Timing: auth profiles 4410 ms\n"
            + "  Timing: pre-start total 6120 ms (exit 1); reused instead of re-checked: nothing\n",
          stderr: Array.from({ length: 5_000 }, (_, i) => `  migrated row batch ${i}`).join("\n")
            + "\n  ERROR: OpenClaw 2 auth-profile migration failed: gateway refused token=abcdef123456ghij\n",
        });
        const { stepError, runError, calls } = await failWith(failure);

        const failedLine = calls.find((call) => call.startsWith("[Updater] Failed:"));
        expect(failedLine).toBeTruthy();
        for (const text of [stepError, runError, failedLine!]) {
          expect(text).toContain(
            'The gateway pre-start failed (exit 1) in "auth profiles"; last error output: '
              + "ERROR: OpenClaw 2 auth-profile migration failed: gateway refused token=[redacted]",
          );
          for (const absent of ["Command failed", "migrated row batch", "abcdef123456ghij", "pre-start total"]) {
            expect(text).not.toContain(absent);
          }
        }
        expect(stepError.startsWith('The gateway pre-start failed (exit 1) in "auth profiles"; last error output: '))
          .toBe(true);
        expect(stepError.length).toBeLessThan(500);
        expect(runError.length).toBeLessThan(500);
      });

      it("quotes the last error output, not an earlier non-fatal ERROR line, and never calls it the cause", async () => {
        const { stepError } = await failWith(nodeExecFileError({
          stdout: "  Timing: config check 9100 ms\n  Timing: provider plugin payload and local AI auth 2100 ms\n"
            + "  Timing: pre-start total 11300 ms (exit 5); reused instead of re-checked: nothing\n",
          stderr: "  ERROR: the core still refuses this config — the gateway will exit 78 until this is fixed: x\n"
            + 'jq: error (at <stdin>:0): Cannot index string with "gateway"\n',
          code: 5,
        }));

        expect(stepError).toBe(
          'The gateway pre-start failed (exit 5) in "provider plugin payload and local AI auth"; '
            + 'last error output: jq: error (at <stdin>:0): Cannot index string with "gateway"',
        );
        expect(stepError).not.toContain("core still refuses");
      });

      it("ends the line at the step when a failed run printed nothing on stderr", async () => {
        const { stepError } = await failWith(nodeExecFileError({
          stdout: "  Migrating the auth profiles\n  Timing: legacy auth sweep 4410 ms\n"
            + "  Timing: pre-start total 6120 ms (exit 1); reused instead of re-checked: nothing\n",
          stderr: "",
        }));

        expect(stepError).toBe('The gateway pre-start failed (exit 1) in "legacy auth sweep".');
      });

      it("cuts a long last error line to 300 characters", async () => {
        const { stepError } = await failWith(nodeExecFileError({
          stdout: "  Timing: config check 9100 ms\n"
            + "  Timing: pre-start total 9200 ms (exit 1); reused instead of re-checked: nothing\n",
          stderr: `  ERROR: config dump ${"y".repeat(2_000)}\n`,
        }));

        const marker = "; last error output: ";
        expect(stepError).toContain(marker);
        const quoted = stepError.slice(stepError.indexOf(marker) + marker.length);
        expect(quoted).toHaveLength(300);
        expect(quoted.endsWith("…")).toBe(true);
        expect(quoted.startsWith("ERROR: config dump yyy")).toBe(true);
        expect(stepError.length).toBeLessThan(500);
      });

      it("tells the updater's own time limit apart by `killed`, whatever signal node reports", async () => {
        // node 24 destroys the pipes before its kill, so the EXIT trap's echo
        // dies of SIGPIPE: the signal name cannot say whose limit it was.
        const { stepError, lines } = await failWith(nodeExecFileError({
          stdout: "  Timing: config pass 2210 ms\n  Rebuilding the memory index\n",
          stderr: "  WARN: slow disk\n",
          code: null,
          killed: true,
          signal: "SIGPIPE",
        }));

        expect(lines.some((line) => line.startsWith(`${TAG} failed`)
          && line.includes("stopped at the updater's 650 s limit, signal SIGPIPE"))).toBe(true);
        expect(stepError).toBe(
          "The gateway pre-start failed (stopped at the updater's 650 s limit, signal SIGPIPE) "
            + 'after "config pass".',
        );
      });

      it("still calls a run the updater stopped its own limit when node reports no signal", async () => {
        // A child that handles node's SIGTERM and exits with its own code: still
        // the updater's kill, so no stderr line is quoted as if it explained it.
        const { stepError, lines } = await failWith(nodeExecFileError({
          stdout: "  Timing: config pass 2210 ms\n"
            + "  Timing: plugin scan 640000 ms\n"
            + "  Timing: pre-start total 650010 ms (exit 143); reused instead of re-checked: nothing\n",
          stderr: "  WARN: slow disk\n",
          code: 143,
          killed: true,
          signal: null,
        }));

        expect(lines.some((line) => line.startsWith(`${TAG} failed (stopped at the updater's 650 s limit)`)))
          .toBe(true);
        expect(stepError).toBe(
          "The gateway pre-start failed (stopped at the updater's 650 s limit) in \"plugin scan\".",
        );
      });

      it("quotes bash's own notice for a child the kernel killed (exit 137)", async () => {
        // The realistic OOM shape (measured, node 24): bash survives the kill of
        // its child, `set -e` exits 137, the EXIT trap runs, and bash's notice
        // is the last stderr line.
        const killedNotice = `${PRE_START}: line 5090: 48213 Killed                  `
          + '"$OPENCLAW_BIN" doctor --fix --non-interactive';
        const { stepError } = await failWith(nodeExecFileError({
          stdout: "  Migrating legacy auth profiles into OpenClaw 2 SQLite state...\n"
            + "  Timing: legacy auth sweep 61200 ms\n"
            + "  Timing: pre-start total 70100 ms (exit 137); reused instead of re-checked: nothing\n",
          stderr: `  WARN: slow disk\n${killedNotice}\n`,
          code: 137,
          killed: false,
          signal: null,
        }));

        expect(stepError).toBe(
          `The gateway pre-start failed (exit 137) in "legacy auth sweep"; last error output: ${killedNotice}`,
        );
      });

      it("keeps the maxBuffer header byte-identical and fails the step without a stderr line", async () => {
        const { stepError, lines } = await failWith(Object.assign(new Error("stdout maxBuffer length exceeded"), {
          code: "ERR_CHILD_PROCESS_STDIO_MAXBUFFER",
          killed: undefined,
          signal: undefined,
          stdout: "  Timing: config check 9100 ms\n  plugin scan 001\n",
          stderr: "  WARN: slow disk\n",
        }));

        expect(lines).toContain(`${TAG} failed (ERR_CHILD_PROCESS_STDIO_MAXBUFFER)`);
        expect(stepError).toBe('The gateway pre-start failed (ERR_CHILD_PROCESS_STDIO_MAXBUFFER) after "config check".');
      });

      // node's shape when the fork itself fails (measured on node 24): a string
      // errno code, as a maxBuffer overflow has, but `syscall` names the spawn.
      it("says the pre-start could not be started when node could not spawn it", async () => {
        const { stepError, lines } = await failWith(Object.assign(new Error("spawn /bin/bash EAGAIN"), {
          code: "EAGAIN",
          errno: -11,
          syscall: "spawn /bin/bash",
          path: "/bin/bash",
          stdout: "",
          stderr: "",
        }));

        expect(lines).toContain(`${TAG} failed (could not be started: EAGAIN)`);
        expect(stepError).toBe("The gateway pre-start could not be started (EAGAIN).");
      });

      it("describes any rejection without throwing, and falls back to a plain sentence", () => {
        expect(updater.describePreStartFailure(undefined)).toBe("The gateway pre-start failed (no exit code).");
        expect(updater.describePreStartFailure(new Error("pre-start failed")))
          .toBe("The gateway pre-start failed (no exit code).");
        const hostile = Object.defineProperty({ code: 1 }, "stdout", {
          get() { throw new Error("unreadable"); },
        });
        expect(updater.describePreStartFailure(hostile)).toBe("The gateway pre-start failed.");
        expect(updater.describePreStartExit({ code: "ERR_CHILD_PROCESS_STDIO_MAXBUFFER" }))
          .toBe("ERR_CHILD_PROCESS_STDIO_MAXBUFFER");
        expect(updater.describePreStartExit({ code: 2, killed: false, signal: null })).toBe("exit 2");
      });

      it("logs the partial output of a run the timeout killed", async () => {
        const logged = vi.spyOn(console, "log").mockImplementation(() => {});
        const errors = vi.spyOn(console, "error").mockImplementation(() => {});
        await verifyWithPreStart(nodeExecFileError({
          stdout: "  Timing: config pass 2210 ms\n  Rebuilding the memory index\n",
          stderr: "",
          code: null,
          killed: true,
          signal: "SIGTERM",
        }));
        const lines = loggedLines(logged, errors);
        logged.mockRestore();
        errors.mockRestore();

        expect(updater.getUpdateState().phase).toBe("failed");
        expect(lines).toContain(`${TAG}:   Rebuilding the memory index`);
        expect(lines.some((line) => line.startsWith(`${TAG} failed`) && line.includes("SIGTERM")
          && line.includes("the updater's 650 s limit"))).toBe(true);
      });

      it("keeps the tail of a long run, says how much it dropped, and keeps the closing Timing line", async () => {
        const logged = vi.spyOn(console, "log").mockImplementation(() => {});
        const body = Array.from({ length: 1_000 }, (_, i) => `  migrated row batch ${i}`);
        await verifyWithPreStart({ stdout: [...body, TOTAL].join("\n") + "\n", stderr: "" });
        const lines = loggedLines(logged).filter((line) => line.startsWith(`${TAG}:`));
        logged.mockRestore();

        const note = lines.map((line) => /(\d+) earlier lines? dropped/.exec(line)).find(Boolean);
        expect(note).toBeTruthy();
        const kept = lines.filter((line) => !/earlier lines? dropped/.test(line));
        expect(Number(note![1]) + kept.length).toBe(body.length + 1);
        expect(kept.length).toBeLessThan(body.length);
        expect(kept.at(-1)).toBe(`${TAG}: ${TOTAL}`);
        expect(lines.some((line) => line.endsWith("migrated row batch 0"))).toBe(false);
      });

      it("keeps the tail within 16 KB when fewer than 200 lines already pass it", async () => {
        const logged = vi.spyOn(console, "log").mockImplementation(() => {});
        // About 30 KB in 101 lines: under the line bound, over the character one.
        const body = Array.from({ length: 100 }, (_, i) => `  plugin scan ${String(i).padStart(3, "0")} ${"x".repeat(280)}`);
        await verifyWithPreStart({ stdout: [...body, TOTAL].join("\n") + "\n", stderr: "" });
        const lines = loggedLines(logged).filter((line) => line.startsWith(`${TAG}:`));
        logged.mockRestore();

        const note = lines.map((line) => /(\d+) earlier lines? dropped/.exec(line)).find(Boolean);
        expect(note).toBeTruthy();
        const kept = lines
          .filter((line) => !/earlier lines? dropped/.test(line))
          .map((line) => line.slice(`${TAG}: `.length));
        expect(Number(note![1]) + kept.length).toBe(body.length + 1);
        expect(kept.length).toBeLessThan(body.length);
        expect(kept.join("\n").length).toBeLessThanOrEqual(16 * 1024);
        expect(kept.at(-1)).toBe(TOTAL);
      });

      it("cuts a last line over 16 KB to its own tail and drops every line before it", async () => {
        const logged = vi.spyOn(console, "log").mockImplementation(() => {});
        const long = `  Timing: plugin payload list ${"p".repeat(20_000)} end-of-line`;
        await verifyWithPreStart({ stdout: `  Plugin consent: asking the core\n${long}\n`, stderr: "" });
        const lines = loggedLines(logged).filter((line) => line.startsWith(`${TAG}:`));
        logged.mockRestore();

        expect(lines).toContain(`${TAG}: … 1 earlier line dropped`);
        expect(lines.some((line) => line.includes("Plugin consent"))).toBe(false);
        const last = lines.at(-1)!.slice(`${TAG}: `.length);
        expect(last).toBe(`…${long.slice(-16 * 1024)}`);
        expect(last.endsWith("end-of-line")).toBe(true);
      });

      it("still completes a run that succeeded when logging its output throws", async () => {
        const warned = vi.spyOn(console, "warn").mockImplementation(() => {});
        vi.spyOn(console, "log").mockImplementation((...args: unknown[]) => {
          if (String(args[0]).startsWith(TAG)) throw new Error("stdout write failed");
        });
        await verifyWithPreStart({ stdout: `${TOTAL}\n`, stderr: "" });

        expect(updater.getUpdateState().phase).toBe("completed");
        expect(loggedLines(warned).some((line) =>
          line.includes("could not be logged") && line.includes("stdout write failed"))).toBe(true);
      });

      it("still fails the step with the pre-start's own line when logging a failed run's output throws", async () => {
        vi.spyOn(console, "warn").mockImplementation(() => {});
        vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => {
          if (String(args[0]).startsWith(TAG)) throw new Error("stderr write failed");
        });
        const failure = nodeExecFileError({
          stdout: "  Migrating the auth profiles\n",
          stderr: "  ERROR: OpenClaw 2 auth-profile migration failed\n",
        });
        await verifyWithPreStart(failure);

        expect(updater.getUpdateState().phase).toBe("failed");
        // Its stdout has no Timing line, so the line names no step.
        expect(updater.getUpdateState().steps.find((s) => s.id === "gateway_verify")?.error).toBe(
          "The gateway pre-start failed (exit 1); last error output: ERROR: OpenClaw 2 auth-profile migration failed",
        );
      });

      it("redacts a credential shape in what it logs and leaves the Timing line intact", async () => {
        const logged = vi.spyOn(console, "log").mockImplementation(() => {});
        await verifyWithPreStart({
          stdout: `  provider check answered 401 for key sk-proj-abcdefgh12345678\n${TOTAL}\n`,
          stderr: "  WARN: gateway refused token=abcdef123456ghij\n",
        });
        const lines = loggedLines(logged);
        logged.mockRestore();

        expect(lines).toContain(`${TAG}:   provider check answered 401 for key [redacted]`);
        expect(lines).toContain(`${TAG} stderr:   WARN: gateway refused token=[redacted]`);
        expect(lines).toContain(`${TAG}: ${TOTAL}`);
        expect(lines.join("\n")).not.toContain("sk-proj-abcdefgh12345678");
        expect(lines.join("\n")).not.toContain("abcdef123456ghij");
      });

      it("still reads every payload it reinstalled from the raw stdout, past the log's bound", async () => {
        const logged = vi.spyOn(console, "log").mockImplementation(() => {});
        await verifyWithPreStart(
          {
            stdout: [
              `  discord plugin payload reinstalled (@openclaw/discord@${PINNED_CORE})`,
              ...Array.from({ length: 1_000 }, (_, i) => `  migrated row batch ${i}`),
              TOTAL,
            ].join("\n") + "\n",
            stderr: "",
          },
          '- Plugin "discord": configured plugin payload verification failed '
            + "(missing-install-path): install path is missing.\n",
        );
        const lines = loggedLines(logged);
        logged.mockRestore();

        // Cut from the log, still read for the repair.
        expect(lines.some((line) => line.includes("discord plugin payload reinstalled"))).toBe(false);
        const calls = mockExecFile.mock.calls.map(([cmd, args]) => `${cmd} ${(args as string[]).join(" ")}`);
        expect(calls.some((call) => call.includes("plugins install @openclaw/discord"))).toBe(false);
      });
    });

    it("quarantines known legacy gateway blockers and completes when the gateway recovers", async () => {
      setupExecFileMock({
        "clawbox-run-root-step.sh post_update": { stdout: "", stderr: "" },
        "/usr/bin/journalctl -u clawbox-gateway.service": {
          stdout: "conflicting plugin install metadata\nopenclaw-agent.sqlite belongs to agent piper; requested agent carl_pir\n",
          stderr: "",
        },
        ping: { stdout: "", stderr: "" },
        systemctl: { stdout: "", stderr: "" },
        openclaw: { stdout: "1.0.0", stderr: "" },
        "/bin/bash": { stdout: "moved legacy files\n", stderr: "" },
      });

      vi.resetModules();
      mockGet.mockResolvedValue(true);
      mockSet.mockResolvedValue();
      mockSetMany.mockResolvedValue();
      mockRebuiltBox();
      // The gateway only "recovers" once the legacy-state quarantine has run.
      // Tie the probe to that side-effect instead of a fixed false/false/true
      // call sequence: waitForGateway polls in a loop (deadline/interval are 1ms
      // in these tests), so the old sequence could be fully consumed by the very
      // first poll — reporting recovery BEFORE quarantine ran and leaving no
      // /bin/bash call to assert on. That made this test flaky (~1 in 3).
      mockGatewayUp.mockImplementation(async () =>
        mockExecFile.mock.calls.some(([cmd]) => cmd === "/bin/bash"),
      );
      updater = await import("@/lib/updater");

      updater.resetUpdateState();
      const log = vi.spyOn(console, "log").mockImplementation(() => {});
      try {
        const result = await updater.checkContinuation();
        expect(result).toBe(true);

        await vi.waitFor(() => {
          expect(updater.getUpdateState().phase).toBe("completed");
        });
        // Doctor ran twice, in the full repair and again after the quarantine:
        // one outcome line for each run.
        expect(log.mock.calls.map((args) => args.map(String).join(" "))
          .filter((line) => line.startsWith("[Updater] openclaw doctor --fix: ") && !line.includes("--fix: bound "))).toEqual([
          "[Updater] openclaw doctor --fix: completed; its run is recorded complete",
          "[Updater] openclaw doctor --fix: completed; its run is recorded complete",
        ]);
      } finally {
        log.mockRestore();
      }
      const bashCall = mockExecFile.mock.calls.find(([cmd]) => cmd === "/bin/bash");
      expect(bashCall?.[1]).toEqual(expect.arrayContaining(["-lc", expect.stringContaining("installs.json")]));
      expect(String((bashCall?.[1] as string[] | undefined)?.[1])).toContain("carl_pir.sqlite");
      expect(mockSetMany).toHaveBeenCalledWith(
        expect.objectContaining({ update_completed: true }),
      );
    });

    it("stops the update sequence when bootstrap_updater fails", async () => {
      setupExecFileMock({
        "clawbox-run-root-step.sh bootstrap_updater": new Error("systemctl failed"),
        "show clawbox-root-update@bootstrap_updater.service": { stdout: "failed\n", stderr: "" },
        "/usr/bin/journalctl": {
          stdout: "fatal: invalid branch name in .update-branch\n",
          stderr: "",
        },
        ping: { stdout: "", stderr: "" },
        systemctl: { stdout: "", stderr: "" },
        openclaw: { stdout: "1.0.0", stderr: "" },
      });

      vi.resetModules();
      mockGet.mockResolvedValue(undefined);
      mockSet.mockResolvedValue();
      mockSetMany.mockResolvedValue();
      mockRebuiltBox();
      updater = await import("@/lib/updater");

      updater.resetUpdateState();
      updater.startUpdate();
      await vi.waitFor(() => {
        const state = updater.getUpdateState();
        const bootstrapStep = state.steps.find((step) => step.id === "bootstrap_updater");
        expect(bootstrapStep?.status).toBe("failed");
        expect(state.phase).toBe("failed");
      });

      const state = updater.getUpdateState();
      const aptStep = state.steps.find((step) => step.id === "apt_update");
      expect(aptStep?.status).toBe("pending");
      expect(state.error).toBe("fatal: invalid branch name in .update-branch");
    });
  });

  describe("existing x64 desktop updates", () => {
    beforeEach(() => { mockX64Integration.mockReturnValue(true); });

    /** Inspect the host commands requested by the real updater orchestration. */
    function commands() {
      return mockExecFile.mock.calls.map(([cmd, args]) =>
        `${cmd} ${(args as string[]).join(" ")}`,
      );
    }
    /** Keep generic migrations and outer maintenance out of the desktop path. */
    function expectNoApplianceMaintenance() {
      expect(commands().some((call) =>
        call.includes("clawbox-gateway-maintenance.sh")
          || call.includes("systemctl stop clawbox-gateway.service")
          || call.includes("scripts/gateway-pre-start.sh")
          || call.includes("doctor --fix"),
      )).toBe(false);
    }

    it("lets the desktop root step restore the gateway when the core pin is rejected", async () => {
      setupExecFileMock({
        "clawbox-run-root-step.sh openclaw_install": new Error("A changed core needs a reviewed migration"),
        ping: { stdout: "", stderr: "" },
        systemctl: { stdout: "", stderr: "" },
      });
      updater.startUpdate();
      await vi.waitFor(() => expect(updater.getUpdateState().phase).toBe("failed"));
      expect(updater.getUpdateState().steps.find((s) => s.id === "openclaw_install")?.status).toBe("failed");
      expect(updater.getUpdateState().steps.find((s) => s.id === "restart")?.status).toBe("pending");
      const bootstrap = mockExecFile.mock.calls.find(([, args]) =>
        (args as string[]).includes("bootstrap_updater"),
      );
      // A first CLI installation must outlive the installer's five-minute
      // download allowance instead of inheriting a three-minute fetch budget.
      expect(bootstrap?.[2]).toEqual(expect.objectContaining({ timeout: 930_000 }));
      // The desktop's core step replaces the core behind a verified archive
      // and a migration of multi-GB agent databases: its wait is the desktop's
      // own 110 minutes, not the appliance's five (plus the runner's 30 s).
      const install = mockExecFile.mock.calls.find(([, args]) =>
        (args as string[]).includes("openclaw_install"),
      );
      expect(install?.[2]).toEqual(expect.objectContaining({ timeout: 6_630_000 }));
      const calls = commands();
      const harnessIndex = calls.findIndex((call) => call.includes("/usr/bin/setpriv"));
      expect(harnessIndex).toBeGreaterThan(calls.findIndex((call) => call.includes("clawbox-run-root-step.sh apt_update")));
      expect(harnessIndex).toBeLessThan(calls.findIndex((call) => call.includes("clawbox-run-root-step.sh openclaw_install")));
      expect(calls[harnessIndex]).toContain("--ambient-caps=-all --inh-caps=-all --no-new-privs -- /bin/bash /var/lib/clawbox/root-exec-mirror/scripts/x64-migration/install-coding-harness.sh");
      expect(calls[harnessIndex]).toContain("/var/lib/clawbox/root-exec-mirror/scripts/claude-ds");
      expectNoApplianceMaintenance();
    });

    it("gives the desktop patch step the core step's budget: a changed core restarts the gateway there", async () => {
      setupExecFileMock({
        // The run ends at the next fail-fast step, with nothing left running.
        "clawbox-run-root-step.sh gateway_setup": new Error("Job for clawbox-root-update@gateway_setup.service failed"),
        ping: { stdout: "", stderr: "" },
        systemctl: { stdout: "", stderr: "" },
      });
      updater.startUpdate();
      await vi.waitFor(() => expect(updater.getUpdateState().phase).toBe("failed"));
      expect(updater.getUpdateState().steps.find((s) => s.id === "openclaw_patch")?.status).toBe("completed");
      const patch = mockExecFile.mock.calls.find(([, args]) => (args as string[]).includes("openclaw_patch"));
      expect(patch?.[2]).toEqual(expect.objectContaining({ timeout: 6_630_000 }));
      expectNoApplianceMaintenance();
    });

    it("reports a coding installer failure before cycling the desktop gateway", async () => {
      setupExecFileMock({
        "/usr/bin/setpriv": new Error("Claude Code checksum mismatch"),
        ping: { stdout: "", stderr: "" },
        systemctl: { stdout: "", stderr: "" },
      });
      updater.startUpdate();
      await vi.waitFor(() => expect(updater.getUpdateState().phase).toBe("failed"));
      expect(updater.getUpdateState().error).toContain("checksum mismatch");
      expect(updater.getUpdateState().steps.find((s) => s.id === "openclaw_install")?.status).toBe("pending");
      expect(commands().some((call) => call.includes("clawbox-run-root-step.sh openclaw_install"))).toBe(false);
      expectNoApplianceMaintenance();
    });

    it("finishes the post-rebuild continuation without stopping a healthy gateway", async () => {
      mockGet.mockResolvedValue(true);
      expect(await updater.checkContinuation()).toBe(true);
      await vi.waitFor(() => expect(updater.getUpdateState().phase).toBe("completed"));
      expect(commands().some((call) => call.includes("clawbox-run-root-step.sh post_update"))).toBe(true);
      expect(commands().some((call) => call.includes("restart clawbox-gateway"))).toBe(false);
      expectNoApplianceMaintenance();
    });

    it("restarts a stopped desktop gateway through its bridge without rewriting its state", async () => {
      mockGet.mockResolvedValue(true);
      mockGatewayUp.mockImplementation(async () => commands().some((call) => call.includes("restart clawbox-gateway")));
      expect(await updater.checkContinuation()).toBe(true);
      await vi.waitFor(() => expect(updater.getUpdateState().phase).toBe("completed"));
      expect(commands().filter((call) => call.includes("restart clawbox-gateway"))).toHaveLength(1);
      expectNoApplianceMaintenance();
    });

    it("reports an unavailable desktop gateway without attempting appliance migrations", async () => {
      mockGet.mockResolvedValue(true);
      mockGatewayUp.mockResolvedValue(false);
      expect(await updater.checkContinuation()).toBe(true);
      await vi.waitFor(() => expect(updater.getUpdateState().phase).toBe("failed"));
      expect(updater.getUpdateState().error).toContain("existing OpenClaw user gateway");
      expectNoApplianceMaintenance();
    });

    it("gives a slow-booting desktop gateway the desktop's window before and after restarting it", async () => {
      mockGet.mockResolvedValue(true);
      mockGatewayUp.mockResolvedValue(false);
      expect(await updater.checkContinuation()).toBe(true);
      await vi.waitFor(() => expect(updater.getUpdateState().phase).toBe("failed"));
      // A 75 s boot outlived the appliance's 30 s + 45 s: the restart in
      // between threw the first boot away and the second wait ran out first.
      const waits = mockGatewayUp.mock.calls.map(([, , options]) => options?.timeoutMs);
      expect(waits.length).toBeGreaterThanOrEqual(2);
      expect(waits.every((timeoutMs) => timeoutMs === 240_000)).toBe(true);
    });

    it("reports a rolled-back rebuild without stopping the restored gateway", async () => {
      mockGet.mockImplementation(async (key) => key === "update_needs_continuation" ? "same-build" : undefined);
      mockRebuiltBox("same-build");
      expect(await updater.checkContinuation()).toBe(false);
      expect(updater.getUpdateState().phase).toBe("failed");
      expect(commands().some((call) => call.includes("restart clawbox-gateway"))).toBe(false);
      expectNoApplianceMaintenance();
    });
  });

  /**
   * A PC installed with install-x64.sh and no integration package. Its root
   * helper (scripts/x64-migration/clawbox-x64-root-step.sh) has no
   * bootstrap_updater and no rebuild_reboot, so on the appliance path step 1
   * exited 64 and every update failed there; the helpers it shipped with also
   * lacked gateway_setup and post_update, and ran every forwarded installer
   * step without the user it installs for.
   */
  describe("PCs installed with install-x64.sh", () => {
    beforeEach(() => {
      // The run state is process-global and a run that reached the restart
      // waits on it for good, the way a real one waits to be replaced.
      updater.resetUpdateState();
      mockX64Install.mockReturnValue(true);
    });

    function commands() {
      return mockExecFile.mock.calls.map(([cmd, args]) => `${cmd} ${(args as string[]).join(" ")}`);
    }
    const rootStep = (step: string) => (call: string) => call.includes(`clawbox-run-root-step.sh ${step}`)
      || call.includes(`clawbox-run-root-step.sh --no-block ${step}`);
    /** Nothing the appliance's root contract or Jetson gateway helpers own. */
    function expectNoApplianceOnlyWork() {
      const calls = commands();
      for (const step of ["bootstrap_updater", "fix_git_perms", "rebuild_reboot"]) {
        expect(calls.some(rootStep(step)), step).toBe(false);
      }
      expect(calls.some((call) => call.includes("clawbox-gateway-maintenance.sh")
        || call.includes("scripts/gateway-pre-start.sh")
        || call.includes("doctor --fix")
        || /systemctl\b.*\b(reboot|poweroff)\b/.test(call))).toBe(false);
    }

    it("syncs and rebuilds as the owner, asks root only for system steps, and restarts only the UI", async () => {
      const target = "3333333333333333333333333333333333333333";
      setupExecFileMock({
        ping: { stdout: "", stderr: "" },
        systemctl: { stdout: "", stderr: "" },
        "rev-parse --verify origin/main^{commit}": { stdout: `${target}\n`, stderr: "" },
      });
      updater.startUpdate();
      await vi.waitFor(() => expect(mockRestartUiProcess).toHaveBeenCalledTimes(1));

      const calls = commands();
      const ownerFetch = calls.findIndex((call) => call.startsWith("git ")
        && call.includes("fetch --quiet origin +refs/heads/main:refs/remotes/origin/main"));
      expect(ownerFetch).toBeGreaterThanOrEqual(0);
      // Step 1 moves the tree BEFORE the OpenClaw step reads its pin.
      const ownerReset = calls.findIndex((call) => call.startsWith("git ") && call.endsWith(`reset --hard ${target}`));
      expect(ownerReset).toBeGreaterThan(ownerFetch);
      expect(ownerReset).toBeLessThan(calls.findIndex(rootStep("openclaw_install")));
      for (const step of ["apt_update", "chromium_install", "vnc_install", "openclaw_install", "openclaw_patch", "gateway_setup"]) {
        expect(calls.some(rootStep(step)), step).toBe(true);
      }
      expectNoApplianceOnlyWork();

      // The continuation flag carries the serving build, like the appliance's.
      expect(mockSetMany).toHaveBeenCalledWith(expect.objectContaining({ update_needs_continuation: "rebuilt-build-id" }));
      expect(mockRebuildAsOwner).toHaveBeenCalledTimes(1);
      expect(mockRebuildAsOwner.mock.calls[0][0]).toBe(process.env.CLAWBOX_ROOT);
      const state = updater.getUpdateState();
      expect(state.steps.find((s) => s.id === "bootstrap_updater")?.status).toBe("completed");
      expect(state.steps.find((s) => s.id === "gateway_setup")?.status).toBe("completed");
      expect(state.steps.find((s) => s.id === "restart")?.status).toBe("running");
      expect(state.warnings?.some((w) => w.code.startsWith("x64-root-steps-skipped"))).toBe(false);
    });

    it("skips what the installed root helper cannot run, on ONE card that names the repair", async () => {
      setupExecFileMock({
        "clawbox-run-root-step.sh apt_update": new Error("Job for clawbox-root-update@apt_update.service failed"),
        "clawbox-run-root-step.sh gateway_setup": new Error("Job for clawbox-root-update@gateway_setup.service failed"),
        "-u clawbox-root-update@apt_update.service": {
          stdout: "Error: could not resolve an unprivileged install user. Set CLAWBOX_USER=<user>.\n",
          stderr: "",
        },
        "-u clawbox-root-update@gateway_setup.service": {
          stdout: "clawbox-root-step: step 'gateway_setup' has no implementation on the x64 install\n",
          stderr: "",
        },
        ping: { stdout: "", stderr: "" },
        systemctl: { stdout: "", stderr: "" },
      });
      updater.startUpdate();
      await vi.waitFor(() => expect(mockRestartUiProcess).toHaveBeenCalledTimes(1));

      const state = updater.getUpdateState();
      expect(state.steps.find((s) => s.id === "apt_update")?.status).toBe("completed");
      expect(state.steps.find((s) => s.id === "gateway_setup")?.status).toBe("completed");
      // gateway_setup is failFast on the appliance; here the run went on.
      expect(mockRebuildAsOwner).toHaveBeenCalledTimes(1);
      const cards = (state.warnings ?? []).filter((w) => w.code.startsWith("x64-root-steps-skipped"));
      expect(cards).toHaveLength(1);
      expect(cards[0].code).toBe("x64-root-steps-skipped");
      expect(cards[0].message).toContain("“Updating system packages”, “Configuring gateway service”");
      expect(cards[0].message).toContain(`sudo bash ${process.env.CLAWBOX_ROOT}/install-x64.sh --step root_step_contract`);
      // Persisted, so the half after the restart still shows it.
      expect(mockSet).toHaveBeenCalledWith("update_warnings", expect.stringContaining("x64-root-steps-skipped"));
      expectNoApplianceOnlyWork();
    });

    it("still fails a root step that RAN and failed", async () => {
      setupExecFileMock({
        "clawbox-run-root-step.sh openclaw_install": new Error("Job for clawbox-root-update@openclaw_install.service failed"),
        "show clawbox-root-update@openclaw_install.service -p Result": { stdout: "exit-code\n", stderr: "" },
        "-u clawbox-root-update@openclaw_install.service": cannedJournal([
          "Installed: none, Target: 2026.9.4",
          "Error: OpenClaw installation failed — /home/clawbox/.npm-global/bin/openclaw not found",
        ]),
        ping: { stdout: "", stderr: "" },
        systemctl: { stdout: "", stderr: "" },
      });
      updater.startUpdate();
      await vi.waitFor(() => expect(updater.getUpdateState().phase).toBe("failed"));

      const state = updater.getUpdateState();
      expect(state.steps.find((s) => s.id === "openclaw_install")?.status).toBe("failed");
      expect(state.error).toContain("Error: OpenClaw installation failed");
      expect(state.steps.find((s) => s.id === "restart")?.status).toBe("pending");
      expect(mockRebuildAsOwner).not.toHaveBeenCalled();
      expect(state.warnings?.some((w) => w.code.startsWith("x64-root-steps-skipped"))).toBe(false);
    });

    it("fails the restart step on a failed rebuild, clears the continuation and never restarts", async () => {
      setupExecFileMock({ ping: { stdout: "", stderr: "" }, systemctl: { stdout: "", stderr: "" } });
      mockRebuildAsOwner.mockRejectedValue(new Error(
        "bun run build did not succeed: Error: Build failed because of webpack errors. The previous build was put back.",
      ));
      updater.startUpdate();
      await vi.waitFor(() => expect(updater.getUpdateState().phase).toBe("failed"));

      const restart = updater.getUpdateState().steps.find((s) => s.id === "restart");
      expect(restart?.status).toBe("failed");
      expect(restart?.error).toBe(
        "Rebuild failed: bun run build did not succeed: Error: Build failed because of webpack errors. The previous build was put back.",
      );
      // Written with the rebuild step's dispatch moment, which this path has
      // none of (TASK-2517): both keys travel in one write.
      const flagWrites = mockSetMany.mock.calls
        .map(([entries]) => entries as Record<string, unknown>)
        .filter((entries) => "update_needs_continuation" in entries);
      expect(flagWrites.map((e) => e.update_needs_continuation)).toEqual(["rebuilt-build-id", undefined]);
      expect(flagWrites.every((e) => "update_rebuild_dispatched" in e && e.update_rebuild_dispatched === undefined)).toBe(true);
      expect(mockRestartUiProcess).not.toHaveBeenCalled();
      expectNoApplianceOnlyWork();
    });

    it("resumes after the UI restart on a new build, whatever an older updater left in the rebuild unit", async () => {
      // A pre-fix updater dispatched clawbox-root-update@rebuild_reboot on this
      // PC and it failed (exit 64). That unit is not what built this time.
      setupExecFileMock({
        "show clawbox-root-update@rebuild_reboot.service -p Result": { stdout: "failed\n", stderr: "" },
        ping: { stdout: "", stderr: "" },
        systemctl: { stdout: "", stderr: "" },
      });
      mockGet.mockImplementation(async (key) => key === "update_needs_continuation" ? "old-build" : undefined);
      mockRebuiltBox("new-build");

      // `true` is the verdict itself: the stale Result was not read as a
      // failed rebuild (which answers `false` and paints the restart red).
      expect(await updater.checkContinuation()).toBe(true);
      // Completion is read from what the run WROTE, not from the process-global
      // state: earlier cases in this file leave appliance runs polling this
      // very Result query, and the "failed" answered here ends one of them
      // into that shared state at whatever moment its 5 s poll lands.
      await vi.waitFor(() => expect(mockSetMany).toHaveBeenCalledWith(expect.objectContaining({ update_completed: true })));
      const calls = commands();
      expect(calls.some(rootStep("post_update"))).toBe(true);
      // A healthy gateway is left alone, and the appliance's plugin retry —
      // which needs the maintenance helper — is not run.
      expect(calls.some((call) => call.includes("restart clawbox-gateway"))).toBe(false);
      expect(mockRetryAfterCoreUpdate).not.toHaveBeenCalled();
      expectNoApplianceOnlyWork();
    });

    it("still reports a restart that brought no new build back", async () => {
      mockGet.mockImplementation(async (key) => key === "update_needs_continuation" ? "same-build" : undefined);
      mockRebuiltBox("same-build");
      expect(await updater.checkContinuation()).toBe(false);
      const state = updater.getUpdateState();
      expect(state.phase).toBe("failed");
      expect(state.error).toBe("ClawBox restarted without producing a new build — see the clawbox-setup service log");
    });

    it("judges at once on the owner's path, whatever an older updater's rebuild unit is doing", async () => {
      // The appliance waits for a rebuild unit that is still running; on this
      // PC that unit is never this run's, so nothing waits on it.
      setupExecFileMock({
        "show clawbox-root-update@rebuild_reboot.service -p ActiveState": { stdout: "activating\n", stderr: "" },
        ping: { stdout: "", stderr: "" },
        systemctl: { stdout: "", stderr: "" },
      });
      mockGet.mockImplementation(async (key) => key === "update_needs_continuation" ? "same-build" : undefined);
      mockRebuiltBox("same-build");
      expect(await updater.checkContinuation()).toBe(false);
      const state = updater.getUpdateState();
      expect(state.phase).toBe("failed");
      expect(state.error).toBe("ClawBox restarted without producing a new build — see the clawbox-setup service log");
    });

    it("restarts a stopped gateway through its granted unit restart, and diagnoses one that stays down", async () => {
      mockGet.mockResolvedValue(true);
      mockGatewayUp.mockImplementation(async () => commands().some((call) => call.includes("restart clawbox-gateway")));
      expect(await updater.checkContinuation()).toBe(true);
      await vi.waitFor(() => expect(updater.getUpdateState().phase).toBe("completed"));
      expect(commands().filter((call) => call.includes("/usr/bin/sudo /usr/bin/systemctl restart clawbox-gateway.service"))).toHaveLength(1);
      expectNoApplianceOnlyWork();

      vi.clearAllMocks();
      mockX64Install.mockReturnValue(true);
      setupExecFileMock({ ping: { stdout: "", stderr: "" }, systemctl: { stdout: "", stderr: "" } });
      mockGet.mockResolvedValue(true);
      mockGatewayUp.mockResolvedValue(false);
      updater.resetUpdateState();
      expect(await updater.checkContinuation()).toBe(true);
      await vi.waitFor(() => expect(updater.getUpdateState().phase).toBe("failed"));
      expect(updater.getUpdateState().error).toContain("OpenClaw gateway is not listening");
      expectNoApplianceOnlyWork();
    });

    it("never asks doctor's record in the verify, whatever it says: the PC's restart stays as it was", async () => {
      // The appliance's start without a repair is decided below this PC's own
      // branch, and the record is not consulted on the way.
      mockDoctorRefusal.mockResolvedValue(null);
      mockGet.mockResolvedValue(true);
      mockGatewayUp.mockImplementation(async () => commands().some((call) => call.includes("restart clawbox-gateway")));
      expect(await updater.checkContinuation()).toBe(true);
      await vi.waitFor(() => expect(updater.getUpdateState().phase).toBe("completed"));
      expect(commands().some(rootStep("post_update"))).toBe(true);
      expect(mockDoctorRefusal).not.toHaveBeenCalled();
      expect(commands().filter((call) => call.includes("/usr/bin/sudo /usr/bin/systemctl restart clawbox-gateway.service"))).toHaveLength(1);
      // Nor the appliance's reads around its own start: no run id, no journal of one run.
      expect(commands().some((call) => call.includes("-p InvocationID"))).toBe(false);
      expect(commands().some((call) => call.includes("_SYSTEMD_INVOCATION_ID="))).toBe(false);
      expectNoApplianceOnlyWork();
    });

    it("never restarts the PC's gateway over the appliance's gateway setup note", async () => {
      const dir = mkdtempSync(nodePath.join(tmpdir(), "clawbox-x64-note-"));
      const log = vi.spyOn(console, "log").mockImplementation(() => {});
      try {
        process.env.CLAWBOX_GATEWAY_LEFT_RUNNING = nodePath.join(dir, "gateway-left-running");
        writeFileSync(process.env.CLAWBOX_GATEWAY_LEFT_RUNNING, "0123456789abcdef0123456789abcdef\n");
        mockGet.mockResolvedValue(true);
        mockGatewayUp.mockResolvedValue(true);
        expect(await updater.checkContinuation()).toBe(true);
        await vi.waitFor(() => expect(updater.getUpdateState().phase).toBe("completed"));
        expect(commands().some((call) => call.includes("restart clawbox-gateway"))).toBe(false);
        expect(commands().some((call) => call.includes("-p InvocationID"))).toBe(false);
        // The PC runs no full repair, so its log has no doctor line of any kind.
        expect(log.mock.calls.map((args) => args.map(String).join(" "))
          .filter((line) => line.startsWith("[Updater] openclaw doctor --fix:"))).toEqual([]);
      } finally {
        log.mockRestore();
        rmSync(dir, { recursive: true, force: true });
      }
    });

    it("waits for a gateway still starting instead of restarting it over its slow start", async () => {
      process.env.GATEWAY_START_LIMIT_MS = "60000";
      vi.resetModules();
      updater = await import("@/lib/updater");
      updater.resetUpdateState();
      setupExecFileMock({ ping: { stdout: "", stderr: "" }, systemctl: { stdout: "", stderr: "" } });
      const unit = answerGatewayStartState((read) => read < 2
        ? unitShow({ ActiveState: "activating", SubState: "start-pre" })
        : unitShow({ ActiveState: "active", SubState: "running" }));
      mockGet.mockResolvedValue(true);
      mockGatewayUp.mockImplementation(async () => unit.reads() >= 3);
      expect(await updater.checkContinuation()).toBe(true);
      await vi.waitFor(() => expect(updater.getUpdateState().phase).toBe("completed"));
      expect(commands().some((call) => call.includes("restart clawbox-gateway"))).toBe(false);
      expectNoApplianceOnlyWork();
    });

    it("runs the OpenClaw-only update without the appliance's gateway mask", async () => {
      setupExecFileMock({ ping: { stdout: "", stderr: "" }, systemctl: { stdout: "", stderr: "" } });
      expect(updater.startOpenclawUpdate().started).toBe(true);
      await vi.waitFor(() => expect(updater.getUpdateState().phase).toBe("completed"));
      const calls = commands();
      expect(calls.some(rootStep("openclaw_install"))).toBe(true);
      expect(calls.filter((call) => call.includes("systemctl restart clawbox-gateway.service"))).toHaveLength(1);
      expectNoApplianceOnlyWork();
    });

    it("leaves a PC with the integration package on that package's contract", async () => {
      mockX64Integration.mockReturnValue(true);
      setupExecFileMock({ ping: { stdout: "", stderr: "" }, systemctl: { stdout: "", stderr: "" } });
      updater.startUpdate();
      await vi.waitFor(() => expect(commands().some(rootStep("bootstrap_updater"))).toBe(true));
      expect(mockRebuildAsOwner).not.toHaveBeenCalled();
    });
  });

  describe("the appliance path is unchanged", () => {
    beforeEach(() => { updater.resetUpdateState(); });

    it("asks root for bootstrap_updater, fix_git_perms and the rebuild_reboot unit — never the owner's rebuild", async () => {
      setupExecFileMock({
        // Refused at the dispatch, so the run settles instead of waiting for a
        // reboot that a test cannot provide.
        "--no-block rebuild_reboot": Object.assign(new Error("sudo: a password is required"), {
          stderr: "sudo: a password is required\n",
        }),
        ping: { stdout: "", stderr: "" },
        systemctl: { stdout: "", stderr: "" },
      });
      updater.startUpdate();
      await vi.waitFor(() => expect(updater.getUpdateState().phase).toBe("failed"));
      const calls = mockExecFile.mock.calls.map(([cmd, args]) => `${cmd} ${(args as string[]).join(" ")}`);
      expect(calls.some((call) => call.includes("clawbox-run-root-step.sh bootstrap_updater"))).toBe(true);
      expect(calls.some((call) => call.includes("clawbox-run-root-step.sh fix_git_perms"))).toBe(true);
      expect(calls.some((call) => call.includes("clawbox-run-root-step.sh --no-block rebuild_reboot"))).toBe(true);
      expect(calls.some((call) => call.includes("fetch --quiet origin +refs/heads/"))).toBe(false);
      expect(mockRebuildAsOwner).not.toHaveBeenCalled();
      expect(mockRestartUiProcess).not.toHaveBeenCalled();
      expect(mockX64Install).toHaveBeenCalled();
    });

    it("records when it dispatched the rebuild, on the clock the journal stamps its lines with", async () => {
      // The server that judges the rebuild after the restart did not dispatch
      // it: this moment is what keeps its read of the unit's journal to this run.
      setupExecFileMock({
        "--no-block rebuild_reboot": Object.assign(new Error("sudo: a password is required"), {
          stderr: "sudo: a password is required\n",
        }),
        ping: { stdout: "", stderr: "" },
        systemctl: { stdout: "", stderr: "" },
      });
      const before = Date.now();
      updater.startUpdate();
      await vi.waitFor(() => expect(updater.getUpdateState().phase).toBe("failed"));
      const flagWrite = mockSetMany.mock.calls.findIndex(
        ([entries]) => typeof (entries as Record<string, unknown>).update_needs_continuation === "string",
      );
      const record = (mockSetMany.mock.calls[flagWrite]?.[0] as Record<string, unknown> | undefined)
        ?.update_rebuild_dispatched as { at?: unknown } | undefined;
      expect(record?.at).toBeGreaterThanOrEqual(before);
      expect(record?.at).toBeLessThanOrEqual(Date.now());
      // Written BEFORE the dispatch: no line of this run can predate it.
      const dispatch = mockExecFile.mock.calls.findIndex(([, args]) => (args as string[]).includes("rebuild_reboot"));
      expect(mockSetMany.mock.invocationCallOrder[flagWrite])
        .toBeLessThan(mockExecFile.mock.invocationCallOrder[dispatch]);
    });
  });

  describe("the OpenClaw step's fast path", () => {
    beforeEach(() => { updater.resetUpdateState(); });

    const FAST_STEP = "clawbox-run-root-step.sh openclaw_install_fast";
    /** The full step's own dispatch — never the `_fast` one, whose name it prefixes. */
    const isFullStep = (call: string) => /clawbox-run-root-step\.sh openclaw_install$/.test(call);
    const commands = () => mockExecFile.mock.calls.map(([cmd, args]) => `${cmd} ${(args as string[]).join(" ")}`);

    /** A full update that ends at the rebuild dispatch, refused so the run settles. */
    function runUpdate(results: Record<string, ExecFileAnswer>) {
      setupExecFileMock({
        "--no-block rebuild_reboot": Object.assign(new Error("sudo: a password is required"), {
          stderr: "sudo: a password is required\n",
        }),
        ...results,
        ping: { stdout: "", stderr: "" },
        systemctl: { stdout: "", stderr: "" },
      });
      updater.startUpdate();
    }

    it("skips the quiesced step when install.sh took the fast path with the gateway running", async () => {
      runUpdate({
        "-u clawbox-root-update@openclaw_install_fast.service": {
          stdout: "  Installed: OpenClaw 2026.10.7 (abc1234), Target: 2026.10.7\n"
            + "  OpenClaw refresh: fast path (the core, the plugins ClawBox manages and the last full refresh are all at 2026.10.7, and the gateway is serving) — no gateway stop, no doctor, no plugin reinstall\n",
          stderr: "",
        },
      });
      await vi.waitFor(() => expect(updater.getUpdateState().phase).toBe("failed"));

      const calls = commands();
      expect(calls.some((call) => call.includes(FAST_STEP))).toBe(true);
      expect(calls.some(isFullStep)).toBe(false);
      // The gateway was never masked or stopped for it.
      expect(calls.some((call) => call.includes("clawbox-gateway-maintenance.sh enter"))).toBe(false);
      expect(calls.some((call) => call.includes("systemctl stop clawbox-gateway.service"))).toBe(false);
      expect(updater.getUpdateState().steps.find((s) => s.id === "openclaw_install")?.status).toBe("completed");
      // …and the steps after it still ran.
      expect(calls.some((call) => call.includes("clawbox-run-root-step.sh openclaw_patch"))).toBe(true);
    });

    it("runs the full step, quiesced, after install.sh says the full path is needed", async () => {
      runUpdate({
        "-u clawbox-root-update@openclaw_install_fast.service": {
          stdout: "  OpenClaw refresh: full path needed (no full refresh has finished for 2026.10.7; the last on record is none) — nothing changed here; the updater runs it with the gateway quiesced\n",
          stderr: "",
        },
      });
      await vi.waitFor(() => expect(updater.getUpdateState().phase).toBe("failed"));

      const calls = commands();
      const fast = calls.findIndex((call) => call.includes(FAST_STEP));
      const mask = calls.findIndex((call) => call.includes("clawbox-gateway-maintenance.sh enter"));
      const stop = calls.findIndex((call) => call.includes("systemctl stop clawbox-gateway.service"));
      const full = calls.findIndex(isFullStep);
      const unmask = calls.findIndex((call) => call.includes("clawbox-gateway-maintenance.sh leave"));
      expect(fast).toBeGreaterThanOrEqual(0);
      expect(fast).toBeLessThan(mask);
      expect(mask).toBeLessThan(stop);
      expect(stop).toBeLessThan(full);
      expect(full).toBeLessThan(unmask);
      expect(updater.getUpdateState().steps.find((s) => s.id === "openclaw_install")?.status).toBe("completed");
    });

    it("does not read a line that only QUOTES the fast path as the box taking it", async () => {
      runUpdate({
        "-u clawbox-root-update@openclaw_install_fast.service": {
          stdout: "  doctor: earlier run said 'OpenClaw refresh: fast path (…)'\n",
          stderr: "",
        },
      });
      await vi.waitFor(() => expect(updater.getUpdateState().phase).toBe("failed"));
      expect(commands().some(isFullStep)).toBe(true);
    });

    it("runs the full step when the fast step cannot run — a runner that does not know it, say", async () => {
      runUpdate({
        [FAST_STEP]: Object.assign(new Error("clawbox-run-root-step: refusing step not on the web list: openclaw_install_fast"), {
          stderr: "clawbox-run-root-step: refusing step not on the web list: openclaw_install_fast\n",
        }),
      });
      await vi.waitFor(() => expect(updater.getUpdateState().phase).toBe("failed"));

      const calls = commands();
      const mask = calls.findIndex((call) => call.includes("clawbox-gateway-maintenance.sh enter"));
      const full = calls.findIndex(isFullStep);
      expect(full).toBeGreaterThan(mask);
      expect(mask).toBeGreaterThan(calls.findIndex((call) => call.includes(FAST_STEP)));
      expect(updater.getUpdateState().steps.find((s) => s.id === "openclaw_install")?.status).toBe("completed");
    });

    it("never asks it on the OpenClaw-only update, the owner's repair", async () => {
      setupExecFileMock({ ping: { stdout: "", stderr: "" }, systemctl: { stdout: "", stderr: "" } });
      expect(updater.startOpenclawUpdate().started).toBe(true);
      await vi.waitFor(() => expect(updater.getUpdateState().phase).toBe("completed"));
      const calls = commands();
      expect(calls.some((call) => call.includes(FAST_STEP))).toBe(false);
      expect(calls.some(isFullStep)).toBe(true);
    });

    /**
     * The fast check's fast-path line is printed near the START of its run;
     * doctor and plugin output can follow it. On journalctl 255 `--since T
     * -n 80` is the window's last 80 entries, so a long run lost the line and
     * paid for a quiesced full step it did not need.
     */
    it.each([249, 255] as const)("takes the fast path from an early line of a long run (journalctl %i)", async (generation) => {
      runUpdate({
        "-u clawbox-root-update@openclaw_install_fast.service": journalctlModel({
          "clawbox-root-update@openclaw_install_fast.service": [
            `  Installed: OpenClaw ${PINNED_CORE} (abc1234), Target: ${PINNED_CORE}`,
            `  OpenClaw refresh: fast path (the core, the plugins ClawBox manages and the last full refresh are all at ${PINNED_CORE}, and the gateway is serving) — no gateway stop, no doctor, no plugin reinstall`,
            ...numberedEntries(98, (i) => `  plugin check ${i}: current`),
          ],
        }, generation),
      });
      await vi.waitFor(() => expect(updater.getUpdateState().phase).toBe("failed"));

      expect(commands().some(isFullStep)).toBe(false);
      expect(commands().some((call) => call.includes("clawbox-gateway-maintenance.sh enter"))).toBe(false);
    });

    /**
     * Seen on an owner's box: "Updating OpenClaw" failed and the page
     * said "npm notice". On systemd up to 253 (the boxes' 249) `journalctl
     * --since T -n 40` is the FIRST 40 entries of the run, and the last line
     * the failure picker keeps there is the close of npm's update banner, two
     * minutes before the installer's own `Error:` line. The journal is that
     * box's (fixtures/openclaw-install-failed-journal.ts), read through the
     * runner exactly as the update reads it.
     */
    describe.each([249, 255] as const)("a full step that failed, read on journalctl %i", (generation) => {
      async function failFullStep(journal: readonly string[]) {
        runUpdate({
          "-u clawbox-root-update@openclaw_install_fast.service": {
            stdout: "  OpenClaw refresh: full path needed (the core on the box is older than the pin) — nothing changed here; the updater runs it with the gateway quiesced\n",
            stderr: "",
          },
          // Before the full step's key, which is a prefix of this one.
          [FAST_STEP]: { stdout: "", stderr: "" },
          "clawbox-run-root-step.sh openclaw_install": new Error("systemctl failed"),
          "show clawbox-root-update@openclaw_install.service -p Result": { stdout: "exit-code\n", stderr: "" },
          "-u clawbox-root-update@openclaw_install.service": journalctlModel(
            { "clawbox-root-update@openclaw_install.service": journal },
            generation,
          ),
        });
        await vi.waitFor(() => expect(updater.getUpdateState().phase).toBe("failed"));
        const state = updater.getUpdateState();
        return { step: state.steps.find((s) => s.id === "openclaw_install"), runError: state.error };
      }

      it("reports the installer's own Error: line, not a line from the start of the run", async () => {
        const { step, runError } = await failFullStep(OPENCLAW_INSTALL_FAILED_JOURNAL);

        expect(step?.status).toBe("failed");
        expect(step?.error).toBe(OPENCLAW_INSTALL_FAILED_REASON);
        expect(runError).toBe(OPENCLAW_INSTALL_FAILED_REASON);
      });

      it("falls back to the NEWEST line the step wrote when it printed no Error: line", async () => {
        // Without entry 313 the picker's last resort decides, and that only
        // comes out right when the newest lines reach it in journal order.
        const { step, runError } = await failFullStep(
          OPENCLAW_INSTALL_FAILED_JOURNAL.filter((line) => line !== OPENCLAW_INSTALL_FAILED_REASON),
        );

        expect(step?.error).toBe("[db-maintenance] recorded the migration as incomplete (degraded)");
        expect(runError).toBe("[db-maintenance] recorded the migration as incomplete (degraded)");
      });

      it("keeps the launcher's own error when the run wrote nothing", async () => {
        // `-o cat` is quiet by itself, so an empty window prints nothing at
        // all: never a "-- No entries --" banner for the picker to report.
        const { step, runError } = await failFullStep([]);

        expect(step?.error).toBe("systemctl failed");
        expect(runError).toBe("systemctl failed");
      });
    });
  });

  /**
   * The full update skips its OpenClaw step outright on an x64 PC whose core
   * already IS the pin. Without the skip, install-x64.sh's step_openclaw_install
   * skips only the npm install and still stops the gateway, runs `doctor --fix`
   * and starts it again, on every system update.
   */
  describe("the OpenClaw step when the core is already at the pin", () => {
    const SKIPPED_LINE = `OpenClaw already at ${PINNED_CORE}; skipped`;
    const INTEGRATION_ENV = "/etc/clawbox/x64-integration.env";
    const DESKTOP_HOME = "/home/desk-owner"; // public-hygiene: allow a made-up account in a test fixture
    const DESKTOP_PREFIX = `${DESKTOP_HOME}/.nvm/versions/node/v24.0.0`;
    const commands = () => mockExecFile.mock.calls.map(([cmd, args]) => `${cmd} ${(args as string[]).join(" ")}`);
    const rootStep = (step: string) => (call: string) => new RegExp(`clawbox-run-root-step\\.sh (--no-block )?${step}$`).test(call);
    let log: MockInstance<typeof console.log>;
    const skippedLines = () => log.mock.calls.filter((args: unknown[]) => args.some((a) => String(a).includes("OpenClaw already at")));

    beforeEach(() => {
      updater.resetUpdateState();
      log = vi.spyOn(console, "log");
      // The pin file as it is written in the tree, with text after the version;
      // and the desktop integration's host file, for the cases that use it.
      mockReadFile.mockImplementation(async (file) => {
        const name = String(file);
        if (name.endsWith("BUILD_ID")) return "rebuilt-build-id\n";
        if (name.endsWith("config/openclaw-target.txt")) return `${PINNED_CORE}  # the pin\n`;
        if (name === INTEGRATION_ENV) {
          return `INSTALL_USER=desk-owner\nINSTALL_UID=1000\nINSTALL_HOME=${DESKTOP_HOME}\nPROJECT_DIR=${DESKTOP_HOME}/clawbox\nNODE_DIR=/usr/bin\nNPM_PREFIX=${DESKTOP_PREFIX}\n`;
        }
        throw new Error("ENOENT");
      });
    });
    afterEach(() => { log.mockRestore(); });

    /** A full update on an install-x64.sh PC, run to the UI restart. */
    async function runX64Update(banner: string) {
      mockX64Install.mockReturnValue(true);
      setupExecFileMock({
        "openclaw --version": { stdout: banner, stderr: "" },
        ping: { stdout: "", stderr: "" },
        systemctl: { stdout: "", stderr: "" },
      });
      updater.startUpdate();
      await vi.waitFor(() => expect(mockRestartUiProcess).toHaveBeenCalledTimes(1));
    }

    it("x64 install: skips the step when the installed core equals the pin, and says so once", async () => {
      await runX64Update(`OpenClaw ${PINNED_CORE} (3f2a1bc)\n`);
      const calls = commands();
      // No root step for it: no gateway stop, no doctor, no npm.
      expect(calls.some(rootStep("openclaw_install"))).toBe(false);
      expect(updater.getUpdateState().steps.find((s) => s.id === "openclaw_install")?.status).toBe("completed");
      expect(skippedLines()).toHaveLength(1);
      expect(String(skippedLines()[0][0])).toContain(SKIPPED_LINE);
      // What a ClawBox change to the patches or the config needs still runs.
      expect(calls.some(rootStep("openclaw_patch"))).toBe(true);
      expect(calls.some(rootStep("gateway_setup"))).toBe(true);
    });

    it("x64 install: runs the step when the installed core differs from the pin", async () => {
      await runX64Update("OpenClaw 2026.1.1 (3f2a1bc)\n");
      expect(commands().some(rootStep("openclaw_install"))).toBe(true);
      expect(skippedLines()).toHaveLength(0);
    });

    it("x64 install: keeps a core newer than the pin, and runs the rest (TASK-4205)", async () => {
      await runX64Update("OpenClaw 2099.1.1 (3f2a1bc)\n");
      const calls = commands();
      expect(calls.some(rootStep("openclaw_install"))).toBe(false);
      expect(calls.some((call) => call.includes(`@${PINNED_CORE}`))).toBe(false);
      expect(updater.getUpdateState().steps.filter((s) => s.status === "failed")).toEqual([]);
      for (const step of ["openclaw_patch", "gateway_setup"]) expect(calls.some(rootStep(step)), step).toBe(true);
    });

    it("says once, at the end of the run, that the newer core was kept — and nothing at the pin (TASK-4205)", async () => {
      const notifyOpenclawKept = vi.fn(async () => {});
      vi.doMock("@/lib/update-notice", () => ({ notifyOpenclawKept }));
      try {
        mockX64Install.mockReturnValue(true);
        for (const core of [PINNED_CORE, "2099.1.1"]) {
          setupExecFileMock({
            "openclaw --version": { stdout: `OpenClaw ${core} (3f2a1bc)\n`, stderr: "" },
            ping: { stdout: "", stderr: "" },
            systemctl: { stdout: "", stderr: "" },
          });
          updater.resetUpdateState();
          expect(updater.startOpenclawUpdate().started).toBe(true);
          await vi.waitFor(() => expect(updater.getUpdateState().phase).toBe("completed"));
        }
        expect(notifyOpenclawKept.mock.calls).toEqual([["2099.1.1", PINNED_CORE]]);
      } finally {
        vi.doUnmock("@/lib/update-notice");
      }
    });

    it("x64 install: runs the step when the version cannot be read", async () => {
      await runX64Update("");
      expect(commands().some(rootStep("openclaw_install"))).toBe(true);
      expect(skippedLines()).toHaveLength(0);
    });

    it("desktop integration: skips the step at the pin when no core replacement is pending", async () => {
      mockX64Integration.mockReturnValue(true);
      setupExecFileMock({
        "openclaw --version": { stdout: `OpenClaw ${PINNED_CORE} (3f2a1bc)\n`, stderr: "" },
        "--no-block rebuild_reboot": Object.assign(new Error("sudo: a password is required"), {
          stderr: "sudo: a password is required\n",
        }),
        ping: { stdout: "", stderr: "" },
        systemctl: { stdout: "", stderr: "" },
      });
      updater.startUpdate();
      await vi.waitFor(() => expect(updater.getUpdateState().phase).toBe("failed"));
      expect(commands().some(rootStep("openclaw_install"))).toBe(false);
      expect(updater.getUpdateState().steps.find((s) => s.id === "openclaw_install")?.status).toBe("completed");
      expect(skippedLines()).toHaveLength(1);
      expect(commands().some(rootStep("openclaw_patch"))).toBe(true);
    });

    it("desktop integration: runs the step when an interrupted core replacement is pending, even at the pin", async () => {
      mockX64Integration.mockReturnValue(true);
      mockExists.mockImplementation((p) => String(p) === `${DESKTOP_PREFIX}/.openclaw-migration-pending`);
      setupExecFileMock({
        "openclaw --version": { stdout: `OpenClaw ${PINNED_CORE} (3f2a1bc)\n`, stderr: "" },
        "--no-block rebuild_reboot": Object.assign(new Error("sudo: a password is required"), {
          stderr: "sudo: a password is required\n",
        }),
        ping: { stdout: "", stderr: "" },
        systemctl: { stdout: "", stderr: "" },
      });
      try {
        updater.startUpdate();
        await vi.waitFor(() => expect(updater.getUpdateState().phase).toBe("failed"));
        expect(commands().some(rootStep("openclaw_install"))).toBe(true);
        expect(skippedLines()).toHaveLength(0);
      } finally {
        const actual = await vi.importActual<typeof import("fs")>("fs");
        mockExists.mockImplementation(actual.existsSync);
      }
    });

    it("appliance: keeps install.sh's fast-path gate and logs the same line when it is taken", async () => {
      setupExecFileMock({
        "openclaw --version": { stdout: `OpenClaw ${PINNED_CORE} (3f2a1bc)\n`, stderr: "" },
        "-u clawbox-root-update@openclaw_install_fast.service": {
          stdout: `  OpenClaw refresh: fast path (the core, the plugins ClawBox manages and the last full refresh are all at ${PINNED_CORE}, and the gateway is serving) — no gateway stop, no doctor, no plugin reinstall\n`,
          stderr: "",
        },
        "--no-block rebuild_reboot": Object.assign(new Error("sudo: a password is required"), {
          stderr: "sudo: a password is required\n",
        }),
        ping: { stdout: "", stderr: "" },
        systemctl: { stdout: "", stderr: "" },
      });
      updater.startUpdate();
      await vi.waitFor(() => expect(updater.getUpdateState().phase).toBe("failed"));
      // The appliance still asks install.sh, whose gate asks more than the version.
      expect(commands().some((call) => call.includes("clawbox-run-root-step.sh openclaw_install_fast"))).toBe(true);
      expect(skippedLines()).toHaveLength(1);
      expect(String(skippedLines()[0][0])).toContain(SKIPPED_LINE);
    });

    it("appliance: an equal version alone does not skip what install.sh's gate says needs the full step", async () => {
      setupExecFileMock({
        "openclaw --version": { stdout: `OpenClaw ${PINNED_CORE} (3f2a1bc)\n`, stderr: "" },
        "-u clawbox-root-update@openclaw_install_fast.service": {
          stdout: `  OpenClaw refresh: full path needed (no full refresh has finished for ${PINNED_CORE}; the last on record is none) — nothing changed here\n`,
          stderr: "",
        },
        "--no-block rebuild_reboot": Object.assign(new Error("sudo: a password is required"), {
          stderr: "sudo: a password is required\n",
        }),
        ping: { stdout: "", stderr: "" },
        systemctl: { stdout: "", stderr: "" },
      });
      updater.startUpdate();
      await vi.waitFor(() => expect(updater.getUpdateState().phase).toBe("failed"));
      expect(commands().some(rootStep("openclaw_install"))).toBe(true);
      expect(skippedLines()).toHaveLength(0);
    });

    it("never skips the OpenClaw-only update, the owner's repair", async () => {
      mockX64Install.mockReturnValue(true);
      setupExecFileMock({
        "openclaw --version": { stdout: `OpenClaw ${PINNED_CORE} (3f2a1bc)\n`, stderr: "" },
        ping: { stdout: "", stderr: "" },
        systemctl: { stdout: "", stderr: "" },
      });
      expect(updater.startOpenclawUpdate().started).toBe(true);
      await vi.waitFor(() => expect(updater.getUpdateState().phase).toBe("completed"));
      expect(commands().some(rootStep("openclaw_install"))).toBe(true);
      expect(skippedLines()).toHaveLength(0);
    });
  });

  describe("the busy gate before a gateway stop (GitHub #1269)", () => {
    const busy = (agents: number, coding = 0) => ({ coding, agents, total: agents + coding });
    const commands = () => mockExecFile.mock.calls.map(([cmd, args]) => `${cmd} ${(args as string[]).join(" ")}`);
    /** Where an execFile call whose command line includes `fragment` sits in the run, across every mock. */
    const execOrder = (fragment: string) => {
      const index = commands().findIndex((call) => call.includes(fragment));
      return index < 0 ? -1 : mockExecFile.mock.invocationCallOrder[index];
    };
    const gatewayOrder = (method: string) => {
      const index = mockGatewayCall.mock.calls.findIndex(([m]) => m === method);
      return index < 0 ? -1 : mockGatewayCall.mock.invocationCallOrder[index];
    };
    const STOP = "systemctl stop clawbox-gateway.service";
    const REBOOT_REFUSED = Object.assign(new Error("sudo: a password is required"), { stderr: "sudo: a password is required\n" });
    const FAST_PATH = {
      stdout: "  OpenClaw refresh: fast path (the core is at the pin and the gateway is serving) — no gateway stop\n",
      stderr: "",
    };

    beforeEach(() => {
      updater.resetUpdateState();
      mockActiveAgentWork.mockReset().mockResolvedValue(busy(0));
      mockGatewayCall.mockReset().mockRejectedValue(new Error("no gateway in this test"));
      mockResumeGatewayAdmission.mockReset().mockResolvedValue(undefined);
    });
    afterEach(() => {
      delete process.env.CLAWBOX_UPDATE_BUSY_WAIT_MS;
    });

    it("drains the gateway through its own fence before the stop, and releases the lease after", async () => {
      mockGatewayCall.mockImplementation(async (method: string) => {
        if (method === "gateway.suspend.prepare") return { status: "ready", suspensionId: "lease-1", activeCount: 0, expiresAtMs: Date.now() + 120_000 };
        throw new Error(`unexpected ${method}`);
      });
      expect(updater.startOpenclawUpdate().started).toBe(true);
      await vi.waitFor(() => expect(updater.getUpdateState().phase).toBe("completed"));

      const prepare = mockGatewayCall.mock.calls.find(([m]) => m === "gateway.suspend.prepare");
      expect(prepare?.[1]).toMatchObject({ drain: true, terminalPolicy: "terminate" });
      expect(String(prepare?.[1].requestId)).toMatch(/^clawbox-update-openclaw_install-\d+$/);
      // Counted, then drained, then masked and stopped — in that order.
      expect(mockActiveAgentWork.mock.invocationCallOrder[0]).toBeLessThan(gatewayOrder("gateway.suspend.prepare"));
      expect(gatewayOrder("gateway.suspend.prepare")).toBeLessThan(execOrder("clawbox-gateway-maintenance.sh enter"));
      expect(execOrder("clawbox-gateway-maintenance.sh enter")).toBeLessThan(execOrder(STOP));
      expect(mockResumeGatewayAdmission).toHaveBeenCalledWith("lease-1");
      expect(mockResumeGatewayAdmission.mock.invocationCallOrder[0]).toBeGreaterThan(execOrder("clawbox-run-root-step.sh openclaw_install"));
      expect(updater.getUpdateState().busyWait).toBeUndefined();
    });

    it("stops the plain way when the gateway has no drain to offer", async () => {
      // The default fixture: the gateway does not answer.
      expect(updater.startOpenclawUpdate().started).toBe(true);
      await vi.waitFor(() => expect(updater.getUpdateState().phase).toBe("completed"));
      expect(commands().some((call) => call.includes(STOP))).toBe(true);
      expect(mockResumeGatewayAdmission).not.toHaveBeenCalled();
      expect(updater.getUpdateState().warnings ?? []).toEqual([]);
    });

    it("stops anyway once the wait runs out, and says so on a card", async () => {
      process.env.CLAWBOX_UPDATE_BUSY_WAIT_MS = "0";
      mockActiveAgentWork.mockResolvedValue(busy(2));
      expect(updater.startOpenclawUpdate().started).toBe(true);
      await vi.waitFor(() => expect(updater.getUpdateState().phase).toBe("completed"));

      expect(commands().some((call) => call.includes(STOP))).toBe(true);
      // No drain after a wait that ran out: its budget is spent.
      expect(mockGatewayCall).not.toHaveBeenCalled();
      const card = (updater.getUpdateState().warnings ?? []).find((w) => w.code === updater.UPDATE_BUSY_WAIT_EXPIRED);
      expect(card?.message).toMatch(/waited 0 s for 2 agent runs to finish, then stopped the assistant anyway/);
    });

    it("holds the stop while runs are active, shows it, and goes ahead at once on \"Update anyway\"", async () => {
      mockActiveAgentWork.mockResolvedValue(busy(2, 1));
      expect(updater.startOpenclawUpdate().started).toBe(true);

      // The latest stop is the wait's 15 min plus the drain's 5 that may follow it.
      await vi.waitFor(() => expect(updater.getUpdateState().busyWait).toMatchObject({ phase: "waiting", active: 3, leftMs: expect.closeTo(1_200_000, -3) }));
      const running = updater.getUpdateState().steps.find((s) => s.id === "openclaw_install");
      expect(running?.status).toBe("running");
      expect(running?.detail).toBe("Waiting for 3 agent runs…");
      expect(commands().some((call) => call.includes(STOP))).toBe(false);

      expect(updater.releaseBusyWait()).toBe(true);
      // The wait answers it within its one-second slice.
      await vi.waitFor(() => expect(updater.getUpdateState().phase).toBe("completed"), { timeout: 5_000 });
      expect(commands().some((call) => call.includes(STOP))).toBe(true);
      // The owner's choice, not a timeout: no drain, no card.
      expect(mockGatewayCall).not.toHaveBeenCalled();
      expect(updater.getUpdateState().warnings ?? []).toEqual([]);
      expect(updater.getUpdateState().busyWait).toBeUndefined();
    });

    it("goes on by itself once the work has finished, then drains", async () => {
      mockActiveAgentWork.mockResolvedValueOnce(busy(1)).mockResolvedValue(busy(0));
      mockGatewayCall.mockImplementation(async (method: string) => {
        if (method === "gateway.suspend.prepare") return { status: "ready", suspensionId: "lease-2", activeCount: 0 };
        throw new Error(`unexpected ${method}`);
      });
      vi.useFakeTimers({ shouldAdvanceTime: true });
      try {
        expect(updater.startOpenclawUpdate().started).toBe(true);
        await vi.waitFor(() => expect(updater.getUpdateState().busyWait).toMatchObject({ phase: "waiting", active: 1 }));
        expect(commands().some((call) => call.includes(STOP))).toBe(false);
        await vi.advanceTimersByTimeAsync(10_000);
        await vi.waitFor(() => expect(updater.getUpdateState().phase).toBe("completed"));
      } finally {
        vi.useRealTimers();
      }
      expect(mockActiveAgentWork).toHaveBeenCalledTimes(2);
      expect(gatewayOrder("gateway.suspend.prepare")).toBeLessThan(execOrder(STOP));
      expect(mockResumeGatewayAdmission).toHaveBeenCalledWith("lease-2");
      expect(updater.getUpdateState().warnings ?? []).toEqual([]);
    });

    it("hands back a lease the drain took before it broke off, once the stop is done", async () => {
      let statusCalls = 0;
      mockGatewayCall.mockImplementation(async (method: string) => {
        if (method === "gateway.suspend.prepare") return { status: "draining", suspensionId: "lease-broken", activeCount: 1, retryAfterMs: 1_000 };
        if (method === "gateway.suspend.status") { statusCalls++; throw new Error("gateway.suspend.status timed out after 30000ms"); }
        throw new Error(`unexpected ${method}`);
      });
      expect(updater.startOpenclawUpdate().started).toBe(true);
      await vi.waitFor(() => expect(updater.getUpdateState().phase).toBe("completed"), { timeout: 15_000 });
      expect(statusCalls).toBe(3);
      expect(commands().some((call) => call.includes(STOP))).toBe(true);
      expect(mockResumeGatewayAdmission).toHaveBeenCalledWith("lease-broken");
      expect(mockResumeGatewayAdmission.mock.invocationCallOrder[0]).toBeGreaterThan(execOrder(STOP));
    }, 20_000);

    it("releaseBusyWait answers false when no update is running", () => {
      expect(updater.releaseBusyWait()).toBe(false);
    });

    it("never counts or waits on a run started with ignoreBusy", async () => {
      mockActiveAgentWork.mockResolvedValue(busy(4));
      setupExecFileMock({ "--no-block rebuild_reboot": REBOOT_REFUSED, ping: { stdout: "", stderr: "" }, systemctl: { stdout: "", stderr: "" } });
      expect(updater.startUpdate({ ignoreBusy: true }).started).toBe(true);
      await vi.waitFor(() => expect(updater.getUpdateState().phase).toBe("failed"));
      expect(mockActiveAgentWork).not.toHaveBeenCalled();
      expect(mockGatewayCall).not.toHaveBeenCalled();
      expect(commands().some((call) => call.includes("clawbox-run-root-step.sh --no-block rebuild_reboot"))).toBe(true);
    });

    it("waits before the appliance's rebuild-and-restart only, without a drain a build away from its stop", async () => {
      process.env.CLAWBOX_UPDATE_BUSY_WAIT_MS = "0";
      mockActiveAgentWork.mockResolvedValue(busy(1));
      setupExecFileMock({
        "--no-block rebuild_reboot": REBOOT_REFUSED,
        "-u clawbox-root-update@openclaw_install_fast.service": FAST_PATH,
        ping: { stdout: "", stderr: "" },
        systemctl: { stdout: "", stderr: "" },
      });
      expect(updater.startUpdate().started).toBe(true);
      await vi.waitFor(() => expect(updater.getUpdateState().phase).toBe("failed"));
      // The fast path stopped nothing, and gateway_setup leaves a running
      // gateway alone during an update: neither was counted. The rebuild was,
      // once, with no drain after a wait that ran out, and a card for going ahead.
      expect(commands().some((call) => call.includes(STOP))).toBe(false);
      expect(mockActiveAgentWork).toHaveBeenCalledTimes(1);
      expect(mockActiveAgentWork.mock.invocationCallOrder[0]).toBeGreaterThan(execOrder("clawbox-run-root-step.sh gateway_setup"));
      expect(mockActiveAgentWork.mock.invocationCallOrder[0]).toBeLessThan(execOrder("--no-block rebuild_reboot"));
      expect(mockGatewayCall).not.toHaveBeenCalled();
      expect((updater.getUpdateState().warnings ?? []).some((w) => w.code === updater.UPDATE_BUSY_WAIT_EXPIRED)).toBe(true);
    });

    it("gates the x64 desktop's core step, which stops the owner's gateway inside the root adapter", async () => {
      // A core that is not at the pin: the step is not skipped.
      mockX64Integration.mockReturnValue(true);
      mockGatewayCall.mockImplementation(async (method: string) => {
        if (method === "gateway.suspend.prepare") return { status: "ready", suspensionId: "lease-desktop", activeCount: 0 };
        throw new Error(`unexpected ${method}`);
      });
      setupExecFileMock({
        "openclaw --version": { stdout: "OpenClaw 2026.1.1 (3f2a1bc)\n", stderr: "" },
        "--no-block rebuild_reboot": REBOOT_REFUSED,
        ping: { stdout: "", stderr: "" },
        systemctl: { stdout: "", stderr: "" },
      });
      updater.startUpdate();
      await vi.waitFor(() => expect(commands().some((call) => /clawbox-run-root-step\.sh openclaw_install$/.test(call))).toBe(true));
      const dispatch = mockExecFile.mock.invocationCallOrder[commands().findIndex((call) => /clawbox-run-root-step\.sh openclaw_install$/.test(call))];
      expect(gatewayOrder("gateway.suspend.prepare")).toBeGreaterThan(0);
      expect(gatewayOrder("gateway.suspend.prepare")).toBeLessThan(dispatch);
      await vi.waitFor(() => expect(mockResumeGatewayAdmission).toHaveBeenCalledWith("lease-desktop"));
    });

    it("leaves the x64 desktop's gateway running when its core is already at the pin: no adapter step, no wait, no drain (TASK-2164)", async () => {
      // The core step is skipped before any dispatch (openclawStepSkip), so the
      // root adapter that stops the owner's gateway first thing never runs, and
      // nothing is counted or drained for a stop that does not happen.
      mockX64Integration.mockReturnValue(true);
      mockReadFile.mockImplementation(async (file) => {
        const name = String(file);
        if (name.endsWith("BUILD_ID")) return "rebuilt-build-id\n";
        if (name.endsWith("config/openclaw-target.txt")) return `${PINNED_CORE}\n`;
        if (name === "/etc/clawbox/x64-integration.env") return "INSTALL_HOME=/home/desk-owner\nNPM_PREFIX=/home/desk-owner/.npm-global\n"; // public-hygiene: allow a made-up account in a test fixture
        throw new Error("ENOENT");
      });
      setupExecFileMock({
        "openclaw --version": { stdout: `OpenClaw ${PINNED_CORE} (3f2a1bc)\n`, stderr: "" },
        "--no-block rebuild_reboot": REBOOT_REFUSED,
        ping: { stdout: "", stderr: "" },
        systemctl: { stdout: "", stderr: "" },
      });
      updater.startUpdate();
      await vi.waitFor(() => expect(updater.getUpdateState().phase).toBe("failed"));
      expect(commands().some((call) => /clawbox-run-root-step\.sh openclaw_install$/.test(call))).toBe(false);
      expect(updater.getUpdateState().steps.find((s) => s.id === "openclaw_install")?.status).toBe("completed");
      expect(mockGatewayCall).not.toHaveBeenCalled();
      expect(mockActiveAgentWork).not.toHaveBeenCalled();
    });

    describe("\"Update anyway\" across the restart: the continuation of the same run", () => {
      // data/config.json: the first half writes it, the restarted server reads it.
      let store: Map<string, unknown>;
      const expiredCard = () => (updater.getUpdateState().warnings ?? []).some((w) => w.code === updater.UPDATE_BUSY_WAIT_EXPIRED);

      beforeEach(() => {
        store = new Map();
        const write = (key: string, value: unknown) => (value === undefined ? store.delete(key) : store.set(key, value));
        mockGet.mockImplementation(async (key: string) => store.get(key));
        mockSet.mockImplementation(async (key: string, value: unknown) => { write(key, value); });
        mockSetMany.mockImplementation(async (entries: Record<string, unknown>) => {
          for (const [key, value] of Object.entries(entries)) write(key, value);
        });
        // The dispatch never returns: the unit it queued replaces this server.
        setupExecFileMock({
          "-u clawbox-root-update@openclaw_install_fast.service": FAST_PATH,
          ping: { stdout: "", stderr: "" },
          systemctl: { stdout: "", stderr: "" },
        });
        mockActiveAgentWork.mockResolvedValue(busy(0, 1));
      });
      afterEach(() => {
        updater.resetUpdateState();
      });

      /** The first half has dispatched its rebuild; the server comes back on `buildId` and resumes. */
      const continueOnNewBuild = async (recorded: string, buildId: string) => {
        await vi.waitFor(() => expect(store.get("update_needs_continuation")).toBe(recorded));
        // A wait from here on runs out at once, and leaves its card.
        process.env.CLAWBOX_UPDATE_BUSY_WAIT_MS = "0";
        mockRebuiltBox(buildId);
        updater.resetUpdateState();
        mockActiveAgentWork.mockClear();
        expect(await updater.checkContinuation()).toBe(true);
        await vi.waitFor(() => expect(updater.getUpdateState().phase).toBe("completed"));
      };

      it("keeps the owner's mid-wait \"Update anyway\": post_update after the restart does not wait again", async () => {
        expect(updater.startUpdate().started).toBe(true);
        // No drain follows the rebuild's wait: its latest stop is the wait's own bound.
        await vi.waitFor(() => expect(updater.getUpdateState().busyWait).toMatchObject({ phase: "waiting", active: 1, leftMs: expect.closeTo(900_000, -3) }));
        expect(updater.getUpdateState().steps.find((s) => s.id === "restart")?.status).toBe("running");
        expect(updater.releaseBusyWait()).toBe(true);
        // The wait answers it within its one-second slice.
        await vi.waitFor(() => expect(store.get("update_ignore_busy")).toBe(true), { timeout: 5_000 });

        await continueOnNewBuild("rebuilt-build-id", "next-build-id");
        expect(updater.getUpdateState().steps.find((s) => s.id === "post_update")?.status).toBe("completed");
        expect(mockActiveAgentWork).not.toHaveBeenCalled();
        expect(expiredCard()).toBe(false);
        // Gone with the flag.
        expect(store.has("update_ignore_busy")).toBe(false);
        expect(store.has("update_needs_continuation")).toBe(false);
      });

      it("refuses an \"Update anyway\" that lands once no wait is holding a stop back, and keeps nothing for the continuation", async () => {
        process.env.CLAWBOX_UPDATE_BUSY_WAIT_MS = "0";
        expect(updater.startUpdate().started).toBe(true);
        await vi.waitFor(() => expect(store.get("update_needs_continuation")).toBe("rebuilt-build-id"));
        expect(updater.getUpdateState().busyWait).toBeUndefined();
        expect(updater.releaseBusyWait()).toBe(false);
        await new Promise((resolve) => setTimeout(resolve, 0));
        expect(store.has("update_ignore_busy")).toBe(false);

        await continueOnNewBuild("rebuilt-build-id", "next-build-id");
        expect(mockActiveAgentWork).toHaveBeenCalled();
      });

      it("keeps a run without \"Update anyway\" waiting after the restart", async () => {
        process.env.CLAWBOX_UPDATE_BUSY_WAIT_MS = "0";
        expect(updater.startUpdate().started).toBe(true);
        await vi.waitFor(() => expect(store.get("update_needs_continuation")).toBe("rebuilt-build-id"));
        expect(store.has("update_ignore_busy")).toBe(false);

        await continueOnNewBuild("rebuilt-build-id", "next-build-id");
        expect(mockActiveAgentWork).toHaveBeenCalled();
        expect(expiredCard()).toBe(true);
      });

      it("does not hand an earlier run's \"Update anyway\" to the next update", async () => {
        expect(updater.startUpdate({ ignoreBusy: true }).started).toBe(true);
        await continueOnNewBuild("rebuilt-build-id", "build-2");
        expect(mockActiveAgentWork).not.toHaveBeenCalled();
        expect(store.has("update_ignore_busy")).toBe(false);

        // The next update, a plain one: both halves wait again.
        expect(updater.startUpdate().started).toBe(true);
        await vi.waitFor(() => expect(store.get("update_needs_continuation")).toBe("build-2"));
        expect(mockActiveAgentWork).toHaveBeenCalled();
        expect(store.has("update_ignore_busy")).toBe(false);
        await continueOnNewBuild("build-2", "build-3");
        expect(mockActiveAgentWork).toHaveBeenCalled();
        expect(expiredCard()).toBe(true);
      });
    });
  });

  describe("startOpenclawUpdate", () => {
    it("keeps the gateway masked throughout the root package replacement", async () => {
      updater.resetUpdateState();

      expect(updater.startOpenclawUpdate().started).toBe(true);
      await vi.waitFor(() => expect(updater.getUpdateState().phase).toBe("completed"));

      const calls = mockExecFile.mock.calls.map(([cmd, args]) =>
        `${cmd} ${(args as string[]).join(" ")}`,
      );
      const installIndex = calls.findIndex((call) =>
        call.includes("/usr/bin/sudo -n /usr/local/libexec/clawbox/clawbox-run-root-step.sh openclaw_install"),
      );
      const firstMaskIndex = calls.findIndex((call) =>
        call.includes("clawbox-gateway-maintenance.sh enter"),
      );
      const firstStopIndex = calls.findIndex((call) =>
        call.includes("systemctl stop clawbox-gateway.service"),
      );
      const firstUnmaskIndex = calls.findIndex((call) =>
        call.includes("clawbox-gateway-maintenance.sh leave"),
      );

      expect(firstMaskIndex).toBeLessThan(firstStopIndex);
      expect(firstStopIndex).toBeLessThan(installIndex);
      expect(installIndex).toBeLessThan(firstUnmaskIndex);
      expect(calls.slice(firstMaskIndex, firstUnmaskIndex + 1).some((call) =>
        call.includes("systemctl restart clawbox-gateway.service"),
      )).toBe(false);
    });

    it("retries the plugin repairs the old core left once the new one is up (TASK-1088)", async () => {
      // The core-only update changes the core too, so it owes the same retry
      // the full update's gateway_verify runs.
      updater.resetUpdateState();

      expect(updater.startOpenclawUpdate().started).toBe(true);
      await vi.waitFor(() => expect(updater.getUpdateState().phase).toBe("completed"));

      expect(mockRetryAfterCoreUpdate).toHaveBeenCalledTimes(1);
      const restartCalls = mockExecFile.mock.invocationCallOrder.filter((_order, index) =>
        (mockExecFile.mock.calls[index][1] as string[]).join(" ").includes("systemctl restart clawbox-gateway.service"),
      );
      // After the gateway restart the step exists for, never before it.
      expect(restartCalls.length).toBeGreaterThan(0);
      expect(Math.min(...restartCalls)).toBeLessThan(mockRetryAfterCoreUpdate.mock.invocationCallOrder[0]);
    });
  });

  /**
   * TASK-2153: a gateway that listens and answers /healthz can still refuse
   * every session call, and a box did for 22 minutes after this step passed.
   * The verify now asks it one chat.history. Only that call is mocked: the
   * restart is the update's own (`systemctl restart` through the mocked
   * execFile), and the step's verdict is the real runner's.
   */
  describe("the session check after the gateway listens (TASK-2153)", () => {
    const reclaimFailure = () => new GatewayRpcError("SQLite session reclamation commit checkpoint expired", "UNAVAILABLE");

    /** The gateway restarts issued after the session check first asked. */
    function restartsAfterFirstAsk(): number[] {
      const firstAsk = mockMainChatHistory.mock.invocationCallOrder[0];
      return mockExecFile.mock.calls
        .map(([, args], index) => ({ args: (args as string[]).join(" "), order: mockExecFile.mock.invocationCallOrder[index] }))
        .filter(({ args, order }) => args.includes("systemctl restart clawbox-gateway.service") && order > firstAsk)
        .map(({ order }) => order);
    }

    /** The second half of an update — post_update, then gateway_verify — to its end. */
    async function runVerify(): Promise<ReturnType<typeof updater.getUpdateState>> {
      updater.resetUpdateState();
      mockGet.mockResolvedValue(true);
      expect(await updater.checkContinuation()).toBe(true);
      await vi.waitFor(() => expect(updater.getUpdateState().phase).not.toBe("running"));
      return updater.getUpdateState();
    }

    it("passes a gateway that answers chat.history, and restarts nothing for it", async () => {
      const state = await runVerify();
      expect(state.phase).toBe("completed");
      expect(state.steps.find((step) => step.id === "gateway_verify")?.status).toBe("completed");
      expect(mockMainChatHistory).toHaveBeenCalledTimes(1);
      expect(restartsAfterFirstAsk()).toEqual([]);
    });

    it("restarts the gateway once when it answers UNAVAILABLE, and passes when the restarted one answers", async () => {
      mockMainChatHistory.mockRejectedValueOnce(reclaimFailure());
      const state = await runVerify();
      expect(state.phase).toBe("completed");
      expect(state.steps.find((step) => step.id === "gateway_verify")?.status).toBe("completed");
      const restarts = restartsAfterFirstAsk();
      expect(restarts).toHaveLength(1);
      // Asked again only after that restart, and once was enough.
      expect(mockMainChatHistory).toHaveBeenCalledTimes(2);
      expect(restarts[0]).toBeLessThan(mockMainChatHistory.mock.invocationCallOrder[1]);
    });

    it("lets a gateway that has just started finish before that restart", async () => {
      // The store failure is answered on the first ask, moments after the
      // gateway began answering: a restart then lands before its channel
      // providers have started and waits out the unit's whole stop timeout.
      mockMainChatHistory.mockRejectedValueOnce(reclaimFailure());
      await runVerify();
      const firstAsk = mockMainChatHistory.mock.invocationCallOrder[0];
      const [restart] = restartsAfterFirstAsk();
      expect(restart).toBeGreaterThan(firstAsk);
      expect(
        mockWaitForGatewayStart.mock.invocationCallOrder.some((order) => order > firstAsk && order < restart),
      ).toBe(true);
    });

    it("fails the step, in words the owner can act on, when the gateway still answers UNAVAILABLE after that restart", async () => {
      mockMainChatHistory.mockRejectedValue(reclaimFailure());
      const state = await runVerify();
      expect(state.phase).toBe("failed");
      const verify = state.steps.find((step) => step.id === "gateway_verify");
      expect(verify?.status).toBe("failed");
      expect(verify?.error).toContain("cannot open chat sessions (UNAVAILABLE: SQLite session reclamation commit checkpoint expired)");
      expect(verify?.error).toContain("restarting it once did not fix that");
      expect(state.error).toBe(verify?.error);
      expect(restartsAfterFirstAsk()).toHaveLength(1);
    });

    it("asks a gateway still rebuilding its history again rather than restarting it", async () => {
      // The core's own retryable UNAVAILABLE (respondChatHistoryUnavailable),
      // as right after a core upgrade. A window long enough for a second ask.
      process.env.GATEWAY_SESSION_WINDOW_MS = "5000";
      vi.resetModules();
      updater = await import("@/lib/updater");
      mockMainChatHistory.mockRejectedValueOnce(new GatewayRpcError("session history is rebuilding; retry shortly", "UNAVAILABLE"));
      const state = await runVerify();
      expect(state.phase).toBe("completed");
      expect(mockMainChatHistory).toHaveBeenCalledTimes(2);
      expect(restartsAfterFirstAsk()).toEqual([]);
      expect(state.warnings ?? []).toEqual([]);
    });

    it("never fails the update over a restart earned by 'not yet' alone — a slow box gets a warning", async () => {
      // The core's "not yet" for the whole (1 ms) window earns the restart; the
      // restarted gateway is still starting when its window ends. The store
      // failure was never named, so this is a slow box, not a dead chat.
      mockMainChatHistory.mockRejectedValueOnce(new GatewayRpcError("session history is rebuilding; retry shortly", "UNAVAILABLE"));
      mockMainChatHistory.mockRejectedValue(new GatewayWsUnavailableError("gateway starting; retry shortly"));
      const state = await runVerify();
      expect(state.phase).toBe("completed");
      expect(state.steps.find((step) => step.id === "gateway_verify")?.status).toBe("completed");
      expect(restartsAfterFirstAsk()).toHaveLength(1);
      const warning = state.warnings?.filter((w) => w.code === "gateway-sessions-unconfirmed");
      expect(warning).toHaveLength(1);
      expect(warning?.[0].message).toContain("gateway starting; retry shortly");
    });

    it("warns, never passes silently, when the restarted gateway's token cannot be read at the end", async () => {
      // Windows of 0: one ask each side. "Not yet" earns the restart; after it
      // the token is unreadable. Before a restart that would mean nothing was
      // asked (no warning); after one, the gateway was asked before, so it counts.
      process.env.GATEWAY_SESSION_WINDOW_MS = "0";
      process.env.GATEWAY_SESSION_RECOVERY_WINDOW_MS = "0";
      vi.resetModules();
      updater = await import("@/lib/updater");
      mockMainChatHistory.mockRejectedValueOnce(new GatewayRpcError("session history is rebuilding; retry shortly", "UNAVAILABLE"));
      mockMainChatHistory.mockRejectedValue(new GatewayWsUnavailableError("no gateway token"));
      const state = await runVerify();
      expect(state.phase).toBe("completed");
      expect(restartsAfterFirstAsk()).toHaveLength(1);
      const warning = state.warnings?.filter((w) => w.code === "gateway-sessions-unconfirmed");
      expect(warning).toHaveLength(1);
      expect(warning?.[0].message).toContain("no gateway token");
    });

    it("keeps the degraded-agents warning when the session check fails the step", async () => {
      mockReadMigrationStatus.mockResolvedValue({
        state: "degraded",
        reason: "migration-incomplete",
        requiredBytes: null,
        freeBytes: null,
        updatedAt: null,
      } as import("@/lib/openclaw-migration-status").OpenclawMigrationStatus);
      mockMainChatHistory.mockRejectedValue(reclaimFailure());
      const state = await runVerify();
      expect(state.phase).toBe("failed");
      expect(state.steps.find((step) => step.id === "gateway_verify")?.status).toBe("failed");
      expect(state.warnings?.map((w) => w.code)).toContain("openclaw-migration-degraded");
    });

    it("runs in the OpenClaw-only update too, which ends on a running gateway the same way", async () => {
      mockMainChatHistory.mockRejectedValueOnce(reclaimFailure());
      updater.resetUpdateState();
      expect(updater.startOpenclawUpdate().started).toBe(true);
      await vi.waitFor(() => expect(updater.getUpdateState().phase).toBe("completed"));
      expect(mockMainChatHistory).toHaveBeenCalledTimes(2);
      expect(restartsAfterFirstAsk()).toHaveLength(1);
    });

    it("passes, with a word to the owner, a gateway that never answered the chat's request in the window", async () => {
      mockMainChatHistory.mockRejectedValue(new GatewayWsUnavailableError("gateway starting; retry shortly"));
      const state = await runVerify();
      expect(state.phase).toBe("completed");
      expect(restartsAfterFirstAsk()).toEqual([]);
      const warning = state.warnings?.filter((w) => w.code === "gateway-sessions-unconfirmed");
      expect(warning).toHaveLength(1);
      expect(warning?.[0].message).toContain("could not confirm the chat answers");
      expect(warning?.[0].message).toContain("gateway starting; retry shortly");
    });

    it("says nothing when there is no gateway token to ask with — nothing was asked", async () => {
      mockMainChatHistory.mockRejectedValue(new GatewayWsUnavailableError("no gateway token"));
      const state = await runVerify();
      expect(state.phase).toBe("completed");
      expect(mockMainChatHistory).toHaveBeenCalledTimes(1);
      expect(state.warnings?.some((w) => w.code === "gateway-sessions-unconfirmed")).toBeFalsy();
    });

    it("asks nothing on the Hermes edition, where there is no OpenClaw gateway", async () => {
      vi.resetModules();
      process.env.CLAWBOX_EDITION = "hermes";
      updater = await import("@/lib/updater");
      const state = await runVerify();
      expect(state.steps.map((step) => step.id)).not.toContain("gateway_verify");
      expect(mockMainChatHistory).not.toHaveBeenCalled();
    });
  });

  /**
   * The old gateway on the field box exited 1 when the update stopped it, and
   * that was only ever in the journal. Said on the update's own result now.
   */
  describe("a gateway stop that did not go cleanly (TASK-2153)", () => {
    /**
     * Answer the unit-state reads: running until stopped, then `afterStop`.
     * `stopTimesOut`: the stop's client is killed by its deadline, as Node
     * kills it, so the update waits for systemd to finish the job.
     */
    function gatewayUnit(
      afterStop: string,
      before = "ActiveState=active\nSubState=running\nResult=success\nJob=\n",
      options: { stopTimesOut?: boolean } = {},
    ): void {
      const base = mockExecFile.getMockImplementation() as ((...call: unknown[]) => unknown) | undefined;
      let current = before;
      mockExecFile.mockImplementation(((cmd: string, args: string[], ...rest: unknown[]) => {
        const argv = Array.isArray(args) ? args.join(" ") : "";
        if (argv.includes("systemctl stop clawbox-gateway.service")) {
          current = afterStop;
          if (options.stopTimesOut) {
            const callback = rest.find((part) => typeof part === "function") as
              | ((error: Error | null, result: { stdout: string; stderr: string }) => void)
              | undefined;
            callback?.(Object.assign(new Error("Command failed: systemctl stop"), { killed: true, signal: "SIGTERM" }), { stdout: "", stderr: "" });
            return {};
          }
        }
        if (argv.includes("systemctl restart clawbox-gateway.service")) current = before;
        // The unit-state read (`readUnitState`), not the start wait's, which asks for NRestarts too.
        if (argv.startsWith("show clawbox-gateway.service") && argv.includes("-p Result") && !argv.includes("NRestarts")) {
          const callback = rest.find((part) => typeof part === "function") as
            | ((error: Error | null, result: { stdout: string; stderr: string }) => void)
            | undefined;
          callback?.(null, { stdout: current, stderr: "" });
          return {};
        }
        return base?.(cmd, args, ...rest);
      }) as unknown as typeof childProcess.execFile);
    }

    async function runSecondHalf(): Promise<ReturnType<typeof updater.getUpdateState>> {
      updater.resetUpdateState();
      mockGet.mockResolvedValue(true);
      expect(await updater.checkContinuation()).toBe(true);
      await vi.waitFor(() => expect(updater.getUpdateState().phase).not.toBe("running"));
      return updater.getUpdateState();
    }

    it("warns the owner when the running gateway ended failed on the update's stop, and carries on", async () => {
      gatewayUnit("ActiveState=failed\nSubState=failed\nResult=exit-code\nJob=\n");
      const state = await runSecondHalf();
      expect(state.phase).toBe("completed");
      const warning = state.warnings?.filter((w) => w.code === "gateway-stop-unclean");
      expect(warning).toHaveLength(1);
      expect(warning?.[0].message).toContain(
        "did not shut down cleanly when the update stopped it (clawbox-gateway.service ended failed (failed, exit-code))",
      );
      // Persisted, like every warning that must outlive the web server's restart.
      expect(mockSet).toHaveBeenCalledWith("update_warnings", expect.stringContaining("gateway-stop-unclean"));
    });

    it("says nothing about a clean drain that outlived the 30 s client — the unit allows 330 s", async () => {
      // TimeoutStopSec=330 (config/clawbox-gateway.service): OpenClaw sizes its
      // drain from it, so a stop past the client's 30 s that ends clean is a
      // healthy one, and a warning over it would send the owner after nothing.
      gatewayUnit("ActiveState=inactive\nSubState=dead\nResult=success\nJob=\n", undefined, { stopTimesOut: true });
      const state = await runSecondHalf();
      expect(state.phase).toBe("completed");
      expect(state.warnings?.some((w) => w.code === "gateway-stop-unclean")).toBeFalsy();
    });

    it("warns the owner when systemd had to kill the stop, and says how long it took", async () => {
      gatewayUnit("ActiveState=failed\nSubState=failed\nResult=timeout\nJob=\n", undefined, { stopTimesOut: true });
      const state = await runSecondHalf();
      expect(state.phase).toBe("completed");
      const warning = state.warnings?.filter((w) => w.code === "gateway-stop-unclean");
      expect(warning).toHaveLength(1);
      expect(warning?.[0].message).toMatch(
        /did not shut down cleanly when the update stopped it after about \d+s \(clawbox-gateway\.service ended failed \(failed, timeout\)\)/,
      );
    });

    it("says nothing about a clean stop, or about a gateway that had already failed before it", async () => {
      gatewayUnit("ActiveState=inactive\nSubState=dead\nResult=success\nJob=\n");
      expect((await runSecondHalf()).warnings?.some((w) => w.code === "gateway-stop-unclean")).toBeFalsy();

      vi.resetModules();
      updater = await import("@/lib/updater");
      gatewayUnit(
        "ActiveState=failed\nSubState=failed\nResult=exit-code\nJob=\n",
        "ActiveState=failed\nSubState=failed\nResult=exit-code\nJob=\n",
      );
      expect((await runSecondHalf()).warnings?.some((w) => w.code === "gateway-stop-unclean")).toBeFalsy();

      // Crash-looping: between two starts it carries the last crash's result.
      vi.resetModules();
      updater = await import("@/lib/updater");
      gatewayUnit(
        "ActiveState=failed\nSubState=failed\nResult=exit-code\nJob=\n",
        "ActiveState=activating\nSubState=auto-restart\nResult=exit-code\nJob=\n",
      );
      expect((await runSecondHalf()).warnings?.some((w) => w.code === "gateway-stop-unclean")).toBeFalsy();
    });
  });

  /**
   * A start or restart queued while the update's stop ran took the stop's
   * place, and `systemctl stop` said "Job for clawbox-gateway.service
   * canceled." — on a box whose gateway was down a moment later all the same.
   * That sentence ended "Applying system fixups" before a single fixup ran
   * (an update from an old beta, 2026-11).
   */
  describe("a gateway stop another job replaced (TASK-2200)", () => {
    const RUNNING = "ActiveState=active\nSubState=running\nResult=success\nJob=\n";
    const DOWN = "ActiveState=inactive\nSubState=dead\nResult=success\nJob=\n";
    const CANCELED = "Job for clawbox-gateway.service canceled.\n";

    type Callback = (error: Error | null, result: { stdout: string; stderr: string }) => void;

    /**
     * The gateway as the update stops it. Stop n (from 0) is replaced by
     * another job when `afterCancel[n]` is given — the client is answered as
     * systemctl answers it, and `afterCancel[n]` is the unit once that job has
     * finished, which takes `pending` more reads; a stop past the list stops
     * the unit. `failure` answers every stop with that error instead.
     */
    function racedGateway(afterCancel: string[], options: { pending?: number; failure?: Error } = {}) {
      const base = mockExecFile.getMockImplementation() as ((...call: unknown[]) => unknown) | undefined;
      let current = RUNNING;
      let stops = 0;
      let pending = 0;
      mockExecFile.mockImplementation(((cmd: string, args: string[], ...rest: unknown[]) => {
        const argv = Array.isArray(args) ? args.join(" ") : "";
        const callback = rest.find((part) => typeof part === "function") as Callback | undefined;
        if (argv.includes("systemctl stop clawbox-gateway.service")) {
          const n = stops++;
          if (options.failure) {
            callback?.(options.failure, { stdout: "", stderr: "" });
            return {};
          }
          if (n < afterCancel.length) {
            current = afterCancel[n];
            pending = options.pending ?? 0;
            const canceled = Object.assign(
              new Error(`Command failed: /usr/bin/sudo -n /usr/bin/systemctl stop clawbox-gateway.service\n${CANCELED}`),
              { code: 1, stdout: "", stderr: CANCELED },
            );
            callback?.(canceled, { stdout: "", stderr: CANCELED });
            return {};
          }
          current = DOWN;
        }
        if (argv.includes("systemctl restart clawbox-gateway.service")) current = RUNNING;
        // The unit-state read (`readUnitState`), not the start wait's, which asks for NRestarts too.
        if (argv.startsWith("show clawbox-gateway.service") && argv.includes("-p Result") && !argv.includes("NRestarts")) {
          const shown = pending > 0 ? current.replace("Job=\n", "Job=4242\n") : current;
          if (pending > 0) pending--;
          callback?.(null, { stdout: shown, stderr: "" });
          return {};
        }
        return base?.(cmd, args, ...rest);
      }) as unknown as typeof childProcess.execFile);
      return { stops: () => stops };
    }

    async function runSecondHalf(): Promise<ReturnType<typeof updater.getUpdateState>> {
      updater.resetUpdateState();
      mockGet.mockResolvedValue(true);
      expect(await updater.checkContinuation()).toBe(true);
      await vi.waitFor(() => expect(updater.getUpdateState().phase).not.toBe("running"));
      return updater.getUpdateState();
    }

    const calls = () => mockExecFile.mock.calls.map(([cmd, args]) => `${cmd} ${(args as string[]).join(" ")}`);
    const fixupsRan = () => calls().some((call) => call.includes("clawbox-run-root-step.sh post_update"));
    const fixups = (state: ReturnType<typeof updater.getUpdateState>) =>
      state.steps.find((step) => step.id === "post_update");
    // The stops the quiesce asked for before the fixups ran. gateway_verify can
    // stop the gateway again afterwards, which is not this race.
    const stopsBeforeFixups = () => {
      const all = calls();
      const at = all.findIndex((call) => call.includes("clawbox-run-root-step.sh post_update"));
      return (at < 0 ? all : all.slice(0, at)).filter((call) => call.includes("systemctl stop clawbox-gateway.service")).length;
    };

    it("runs the fixups when the job that replaced the stop left the gateway down", async () => {
      // The maintenance guard is up before the stop: a start that wins waits
      // for the drain and is then skipped by its condition. Down is what the
      // stop was for, however the client's exit code reads.
      racedGateway([DOWN], { pending: 2 });
      const state = await runSecondHalf();
      expect(fixups(state)?.status).toBe("completed");
      expect(fixups(state)?.error).toBeUndefined();
      expect(fixupsRan()).toBe(true);
      expect(stopsBeforeFixups()).toBe(1);
      expect(state.phase).toBe("completed");
      expect(state.warnings?.some((w) => w.code === "gateway-stop-unclean")).toBeFalsy();
    });

    it("waits for the job that replaced the stop before it judges the unit", async () => {
      racedGateway([DOWN], { pending: 3 });
      await runSecondHalf();
      const all = calls();
      const stop = all.findIndex((call) => call.includes("systemctl stop clawbox-gateway.service"));
      const fixupsAt = all.findIndex((call) => call.includes("clawbox-run-root-step.sh post_update"));
      // Every unit read between the stop and the fixups: the job, still queued,
      // was read until it was gone.
      const reads = all.slice(stop, fixupsAt).filter((call) => call.includes("show clawbox-gateway.service -p Job"));
      expect(reads.length).toBeGreaterThanOrEqual(4);
    });

    it("stops it again when the gateway is still up after the job that replaced the stop", async () => {
      // A start queued before the stop began draining finds the unit active:
      // nothing to skip, so it stays up, and the stop is asked for again.
      racedGateway([RUNNING]);
      const state = await runSecondHalf();
      expect(stopsBeforeFixups()).toBe(2);
      expect(fixups(state)?.status).toBe("completed");
      expect(fixupsRan()).toBe(true);
    });

    it("still fails the step, and runs no fixup beside a live gateway, when every stop is replaced and it stays up", async () => {
      const gateway = racedGateway([RUNNING, RUNNING, RUNNING]);
      const state = await runSecondHalf();
      expect(gateway.stops()).toBe(3);
      expect(fixups(state)?.status).toBe("failed");
      expect(fixups(state)?.error).toMatch(
        /clawbox-gateway did not stop: another start or restart of the unit canceled the update's stop 3 times, and it is active \(running\)/,
      );
      expect(fixupsRan()).toBe(false);
      // The guard is lifted on the way out, as on every failure.
      expect(calls().some((call) => call.includes("clawbox-gateway-maintenance.sh leave"))).toBe(true);
    });

    it("throws any other failure of the stop at once, as it was", async () => {
      const refused = Object.assign(
        new Error("Command failed: /usr/bin/sudo -n /usr/bin/systemctl stop clawbox-gateway.service\nFailed to stop clawbox-gateway.service: Access denied\n"),
        { code: 1, stdout: "", stderr: "Failed to stop clawbox-gateway.service: Access denied\n" },
      );
      const gateway = racedGateway([], { failure: refused });
      const state = await runSecondHalf();
      expect(gateway.stops()).toBe(1);
      expect(fixups(state)?.status).toBe("failed");
      expect(fixups(state)?.error).toContain("Access denied");
      expect(fixupsRan()).toBe(false);
    });
  });

  describe("checkContinuation", () => {
    // The runtime is process-wide (it outlives the module reset above), so each
    // case starts from a reset one and leaves a reset one, on the real clock.
    beforeEach(() => {
      updater.resetUpdateState();
    });
    afterEach(() => {
      vi.useRealTimers();
      updater.resetUpdateState();
    });

    // While the continuation waits on a root unit, nothing may start a run: a
    // Try again on a second window still showing an older failed card, a chat
    // approval, a direct POST. A run started then cuts the wait off for good,
    // leaves this run's flag on disk, and runs its own `git reset --hard`
    // beside the unit's exit guard. Each case below that lets a run start
    // gives it this channel. It must stay INVALID: the run is refused before
    // step 1 and settles, where a real channel would let it go on into the
    // cases after this one.
    const REFUSED_CHANNEL = "not-a-channel";

    it("returns false when already running", async () => {
      vi.stubEnv("CLAWBOX_UPDATE_CHANNEL", REFUSED_CHANNEL);
      updater.resetUpdateState();
      updater.startUpdate();

      const result = await updater.checkContinuation();
      expect(result).toBe(false);
      await vi.waitFor(() => expect(updater.getUpdateState().error ?? "").toMatch(/not an update channel/));
    });

    it("returns false when no continuation needed", async () => {
      updater.resetUpdateState();
      mockGet.mockResolvedValue(undefined);

      const result = await updater.checkContinuation();
      expect(result).toBe(false);
    });

    it("returns true and starts continuation when flag is set", async () => {
      updater.resetUpdateState();
      mockGet.mockResolvedValue(true);

      const result = await updater.checkContinuation();

      expect(result).toBe(true);
      expect(mockSetMany).toHaveBeenCalledWith(
        expect.objectContaining({ update_needs_continuation: undefined }),
      );
      // Let the continuation it started finish here: left running, it reached
      // the next case's mocks and was counted there.
      await vi.waitFor(() => expect(updater.getUpdateState().phase).not.toBe("running"));
    });

    it("retries the plugin repairs an older core left, once the gateway is known healthy (TASK-1088)", async () => {
      // The 2026.9.3 box: Codex and the DeepSeek provider were switched off by
      // the boot script against the old core, so the gateway comes through the
      // update HEALTHY — nothing in its journal for the journal-driven repair to
      // act on — and before this the two rows were never looked at again.
      updater.resetUpdateState();
      // A continuation without "Update anyway": its stops wait for agent work.
      mockGet.mockImplementation(async (key: string) => key !== "update_ignore_busy");
      let hooks: Parameters<typeof mockRetryAfterCoreUpdate>[0] | undefined;
      mockRetryAfterCoreUpdate.mockImplementationOnce(async (given) => {
        hooks = given;
        return { release: "2026.9.4", repaired: ["codex", "deepseek"], failed: [] };
      });

      expect(await updater.checkContinuation()).toBe(true);
      await vi.waitFor(() => expect(updater.getUpdateState().phase).toBe("completed"));

      expect(mockRetryAfterCoreUpdate).toHaveBeenCalledTimes(1);
      // AFTER the health check: a repair can only be proved against a gateway
      // that was ready without it.
      expect(mockGatewayUp.mock.invocationCallOrder[0])
        .toBeLessThan(mockRetryAfterCoreUpdate.mock.invocationCallOrder[0]);
      // With the update's own quiesce, which masks and stops the gateway so the
      // store has one writer while plugins are installed.
      mockExecFile.mockClear();
      mockActiveAgentWork.mockClear();
      expect(await hooks!.quiesce(async () => "ran")).toBe("ran");
      const calls = mockExecFile.mock.calls.map(([cmd, args]) => `${cmd} ${(args as string[]).join(" ")}`);
      expect(calls.some((call) => call.includes("clawbox-gateway-maintenance.sh enter"))).toBe(true);
      expect(calls.some((call) => call.includes("systemctl stop clawbox-gateway.service"))).toBe(true);
      expect(calls.some((call) => call.includes("clawbox-gateway-maintenance.sh leave"))).toBe(true);
      // The wait for agent work (GitHub #1269) is NOT in the quiesce: the rows
      // are claimed between the two, so it is the separate hold, run first.
      expect(mockActiveAgentWork).not.toHaveBeenCalled();
      mockExecFile.mockClear();
      expect(await hooks!.holdStop!(async () => "held")).toBe("held");
      expect(mockActiveAgentWork).toHaveBeenCalled();
      // The hold itself stops nothing: the quiesce run inside it does.
      expect(mockExecFile.mock.calls.some(([, args]) => (args as string[]).join(" ").includes("systemctl stop"))).toBe(false);
    });

    it("does not fail an update whose gateway is healthy because the plugin retry went wrong", async () => {
      // The retry is a repair the update offers, not one it depends on: the
      // gateway was ready WITHOUT those plugins a moment earlier.
      updater.resetUpdateState();
      mockGet.mockResolvedValue(true);
      mockRetryAfterCoreUpdate.mockRejectedValueOnce(new Error("could not mask the gateway"));

      expect(await updater.checkContinuation()).toBe(true);
      await vi.waitFor(() => expect(updater.getUpdateState().phase).toBe("completed"));

      expect(mockRetryAfterCoreUpdate).toHaveBeenCalledTimes(1);
      expect(updater.getUpdateState().steps.find((step) => step.id === "gateway_verify")?.status).toBe("completed");
    });

    it("never retries plugin repairs on the x64 desktop package, whose gateway is the owner's", async () => {
      mockX64Integration.mockReturnValue(true);
      updater.resetUpdateState();
      mockGet.mockResolvedValue(true);

      expect(await updater.checkContinuation()).toBe(true);
      await vi.waitFor(() => expect(updater.getUpdateState().phase).toBe("completed"));

      // gateway_verify ran — it is what completed — and handed nothing over.
      expect(updater.getUpdateState().steps.find((step) => step.id === "gateway_verify")?.status).toBe("completed");
      expect(mockRetryAfterCoreUpdate).not.toHaveBeenCalled();
    });

    it("treats the restart it asked for as expected, not as an interruption", async () => {
      // The continuation flag IS the proof that the web server was replaced on
      // purpose. Anything a reader stamped while that restart was under way
      // describes this update's own normal path, so it goes with the flag.
      updater.resetUpdateState();
      mockGet.mockResolvedValue(true);

      await updater.checkContinuation();

      expect(mockSetMany).toHaveBeenCalledWith(
        expect.objectContaining({
          update_needs_continuation: undefined,
          update_interrupted_at: undefined,
        }),
      );
      await vi.waitFor(() => expect(updater.getUpdateState().phase).not.toBe("running"));
    });

    it("resumes once when a boot check and a status poll overlap, and tells both", async () => {
      // The boot hook and the status route can both ask within the same
      // tick. The flag read is an await, so without a claim taken BEFORE it
      // both callers read the flag as set and both launch the second half of
      // the update — post_update twice, two gateway restarts. The second
      // caller joins the first's read: a poll that lands here must answer
      // "running", not "idle", so it gets the same true.
      updater.resetUpdateState();
      const flagRead = deferred();
      mockGet.mockImplementation(async (key: string) =>
        key === "update_needs_continuation" ? flagRead.promise.then(() => true) : undefined,
      );

      const fromBoot = updater.checkContinuation();
      const fromPoll = updater.checkContinuation();
      flagRead.resolve();

      expect(await Promise.all([fromBoot, fromPoll])).toEqual([true, true]);
      expect(
        mockSetMany.mock.calls.filter(([entries]) => "update_needs_continuation" in entries),
      ).toHaveLength(1);
      expect(mockGet.mock.calls.filter(([key]) => key === "update_needs_continuation")).toHaveLength(1);
      await vi.waitFor(() => expect(updater.getUpdateState().phase).not.toBe("running"));
    });

    it("refuses a full or scoped update while the continuation is being read", async () => {
      // Between the claim and `running = true` the check is reading persisted
      // state. A POST /update/run in that window used to see `running` false
      // and launch a full update under the second half about to resume.
      updater.resetUpdateState();
      const flagRead = deferred();
      mockGet.mockImplementation(async (key: string) =>
        key === "update_needs_continuation" ? flagRead.promise.then(() => true) : undefined,
      );

      const continuation = updater.checkContinuation();
      expect(updater.startUpdate()).toEqual({ started: false, error: "Update already in progress" });
      expect(updater.startOpenclawUpdate()).toEqual({ started: false, error: "Update already in progress" });

      flagRead.resolve();
      expect(await continuation).toBe(true);
      await vi.waitFor(() => expect(updater.getUpdateState().phase).not.toBe("running"));
    });

    it("reports a failed update instead of resuming when the rebuild unit failed", async () => {
      // The continuation flag only proves the rebuild unit STARTED. If the
      // server came back without the unit succeeding (georgi: a config-set
      // conflict killed it before the build), resuming would stamp "Update
      // complete" on a box still running its old build.
      setupExecFileMock({
        "show clawbox-root-update@rebuild_reboot.service -p Result": { stdout: "failed\n", stderr: "" },
        "/usr/bin/journalctl": {
          stdout: "ConfigMutationConflictError: config changed since last load\n",
          stderr: "",
        },
        ping: { stdout: "", stderr: "" },
        systemctl: { stdout: "", stderr: "" },
        openclaw: { stdout: "1.0.0", stderr: "" },
      });

      updater.resetUpdateState();
      mockGet.mockResolvedValue(true);

      const result = await updater.checkContinuation();

      expect(result).toBe(false);
      // Flag still cleared — the failure must not replay on every poll.
      expect(mockSetMany).toHaveBeenCalledWith(
        expect.objectContaining({ update_needs_continuation: undefined }),
      );
      const state = updater.getUpdateState();
      expect(state.phase).toBe("failed");
      expect(state.error).toBe("ConfigMutationConflictError: config changed since last load");
      // The UI step's id is "restart"; "rebuild_reboot" is the root UNIT name.
      const rebuildStep = state.steps.find((step) => step.id === "restart");
      expect(rebuildStep?.status).toBe("failed");
    });

    it("reports a failed update when no new build was produced", async () => {
      // Power-cycle scenario: the rebuild unit failed, the box was rebooted
      // before the watcher noticed (so the unit's systemd Result reset), and
      // the stale flag survived. The recorded BUILD_ID still matching the
      // on-disk one is the proof no rebuild happened.
      updater.resetUpdateState();
      mockGet.mockResolvedValue("build-aaa");
      mockReadFile.mockResolvedValue("build-aaa\n");

      const result = await updater.checkContinuation();

      expect(result).toBe(false);
      const state = updater.getUpdateState();
      expect(state.phase).toBe("failed");
      expect(state.error).toContain("without producing a new build");
    });

    // TASK-2517: an update whose target is the build already serving keeps that
    // build (install.sh's build_is_current_for_checkout) and notes so on disk
    // ("<BUILD_ID> <boot id> <seconds since boot>"); the unchanged BUILD_ID is
    // then not evidence of a rebuild that never happened.
    const BOOT = "d967658f-3b5f-4c6d-ac1e-390b669e2fd4";
    const NEXT_BOOT = "0b7c6f4e-1111-4c6d-ac1e-390b669e2fd4";
    function keptBuildBox(opts: { note: string; dispatched: unknown; bootNow?: string }): void {
      mockGet.mockImplementation(async (key: string) => {
        if (key === "update_needs_continuation") return "build-aaa";
        if (key === "update_rebuild_dispatched") return opts.dispatched;
        return undefined;
      });
      mockReadFile.mockImplementation(async (file) => {
        const f = String(file);
        if (f.endsWith("BUILD_ID")) return "build-aaa\n";
        if (f.endsWith("rebuild-kept-build")) return opts.note;
        if (f.endsWith("boot_id")) return `${opts.bootNow ?? BOOT}\n`;
        throw new Error("ENOENT");
      });
    }

    it.each([
      ["in the same boot, after the dispatch", undefined],
      // The reboot arm: the step kept the build, then rebooted, and this half
      // resumes in the next boot. The note binds to the DISPATCH's boot.
      ["after the reboot arm's reboot", NEXT_BOOT],
    ])("resumes when this run's rebuild step kept the serving build on purpose, %s (TASK-2517)", async (_when, bootNow) => {
      updater.resetUpdateState();
      keptBuildBox({ note: `build-aaa ${BOOT} 1042.17\n`, dispatched: { boot: BOOT, uptime: 1000.5 }, bootNow });
      const log = vi.spyOn(console, "log");

      expect(await updater.checkContinuation()).toBe(true);

      expect(log.mock.calls.some(([m]) => String(m).includes("The rebuild step kept build build-aaa"))).toBe(true);
      // Both halves of the record go with the flag.
      expect(mockSetMany).toHaveBeenCalledWith(expect.objectContaining({
        update_needs_continuation: undefined,
        update_rebuild_dispatched: undefined,
      }));
      log.mockRestore();
      // Let the continuation it started finish here, as the case above does.
      await vi.waitFor(() => expect(updater.getUpdateState().phase).not.toBe("running"));
    });

    it.each([
      ["a note written before this run dispatched the step", `build-aaa ${BOOT} 999.9\n`, { boot: BOOT, uptime: 1000.5 }],
      ["a note from another boot than the dispatch's", `build-aaa ${NEXT_BOOT} 1042.17\n`, { boot: BOOT, uptime: 1000.5 }],
      ["a note naming another build", `build-bbb ${BOOT} 1042.17\n`, { boot: BOOT, uptime: 1000.5 }],
      ["no dispatch moment recorded", `build-aaa ${BOOT} 1042.17\n`, undefined],
      ["a dispatch moment of the old shape", `build-aaa ${BOOT} 1042.17\n`, 1000.5],
      ["a dispatch moment with no boot", `build-aaa ${BOOT} 1042.17\n`, { uptime: 1000.5 }],
      ["a note of the old shape", "build-aaa 1042.17\n", { boot: BOOT, uptime: 1000.5 }],
      ["a note that is not one", "kept\n", { boot: BOOT, uptime: 1000.5 }],
    ])("still reports no new build with %s (TASK-2517)", async (_why, note, dispatched) => {
      updater.resetUpdateState();
      keptBuildBox({ note, dispatched });

      expect(await updater.checkContinuation()).toBe(false);
      const state = updater.getUpdateState();
      expect(state.phase).toBe("failed");
      expect(state.error).toContain("without producing a new build");
    });

    it("moves the checkout back to the served build when the rebuild failed (TASK-1423)", async () => {
      // The killed `next build`: do_rebuild restored the previous build, the
      // box came back on it, but step 1 had left the checkout on the NEW
      // commit. The served build and the recorded target agree, HEAD does not.
      const OLD = "a".repeat(40);
      const NEW = "b".repeat(40);
      updater.resetUpdateState();
      mockGet.mockImplementation(async (key: string) => {
        if (key === "update_needs_continuation") return "build-aaa";
        if (key === "update_rollback_target") {
          return JSON.stringify({ commit: OLD, branch: "main", recordedAt: "2026-10-04T00:00:00Z" });
        }
        return undefined;
      });
      mockReadFile.mockImplementation(async (file) => {
        const f = String(file);
        if (f.endsWith("BUILD_ID")) return "build-aaa\n";
        if (f.endsWith("build-info.json")) {
          return JSON.stringify({ commit: OLD, builtAt: "2026-10-04T00:00:00Z", buildId: "build-aaa" });
        }
        throw new Error("ENOENT");
      });
      setupExecFileMock({
        "rev-parse --abbrev-ref HEAD": { stdout: "beta\n", stderr: "" },
        "rev-parse HEAD": { stdout: `${NEW}\n`, stderr: "" },
        "ActiveState": { stdout: "inactive\n", stderr: "" },
      });

      expect(await updater.checkContinuation()).toBe(false);

      const gitArgs = mockExecFile.mock.calls
        .filter(([cmd]) => cmd === "git")
        .map(([, args]) => (args as string[]).join(" "));
      expect(gitArgs.some((a) => a.endsWith(`checkout -q -f -B main ${OLD}`))).toBe(true);
      expect(mockSet).toHaveBeenCalledWith("update_rollback_target", undefined);
      const state = updater.getUpdateState();
      expect(state.phase).toBe("failed");
      expect(state.warnings?.some((w) => w.code === "checkout-rolled-back")).toBe(true);
    });

    // A failed build restores the previous one and restarts this server BEFORE
    // its rebuild unit ends (install.sh: restore_previous_build, then the
    // engines, node-pty and the exit traps). A oneshot that is still running
    // answers `Result=success`, so the server that comes back sees no failure.
    const REBUILD_UNIT = "clawbox-root-update@rebuild_reboot.service";
    const DISPATCHED_AT = Date.parse("2026-01-01T12:00:00Z");
    const THIS_RUN_ERROR = "Error: rebuild failed (exit 137) — bun run build was killed by signal 9 "
      + "(no OOM kill in the kernel log; a stop, a timeout or an operator looks the same).";
    const NO_NEW_BUILD = "ClawBox restarted without producing a new build — see clawbox-root-update@rebuild_reboot logs";
    /** A unit's `active` when systemd does not answer the ActiveState question at all. */
    const NO_ANSWER = "(systemd did not answer)";
    interface RestoredBox {
      /** The rebuild unit, which a case moves on; still running unless it says otherwise. */
      unit?: { active: string; result: string };
      /** The dispatch record: this run's, with its moment, unless a case says otherwise. */
      record?: unknown;
      /** More of the store, more files (by the end of their path), more commands. */
      store?: Record<string, unknown>;
      files?: Record<string, string>;
      exec?: Record<string, ExecFileAnswer>;
    }
    /** The restored box: the same build, this run's dispatch record, and a rebuild unit the case moves on. */
    function restoredBox(journal: JournalEntry[], options: RestoredBox = {}) {
      const unit = options.unit ?? { active: "activating", result: "success" };
      const record = "record" in options ? options.record : { boot: BOOT, uptime: 1000.5, at: DISPATCHED_AT };
      mockGet.mockImplementation(async (key: string) => {
        if (key === "update_needs_continuation") return "build-aaa";
        if (key === "update_rebuild_dispatched") return record;
        return options.store?.[key];
      });
      mockReadFile.mockImplementation(async (file) => {
        const f = String(file);
        if (f.endsWith("BUILD_ID")) return "build-aaa\n";
        const known = Object.entries(options.files ?? {}).find(([suffix]) => f.endsWith(suffix));
        if (known) return known[1];
        throw new Error("ENOENT");
      });
      setupExecFileMock({
        ...options.exec,
        [`show ${REBUILD_UNIT} -p ActiveState`]: () => (unit.active === NO_ANSWER
          ? new Error("Failed to connect to bus: Connection timed out")
          : { stdout: `${unit.active}\n`, stderr: "" }),
        [`show ${REBUILD_UNIT} -p Result`]: () => ({ stdout: `${unit.result}\n`, stderr: "" }),
        "/usr/bin/journalctl": journalctlModel({ [REBUILD_UNIT]: journal }),
        ping: { stdout: "", stderr: "" },
        systemctl: { stdout: "", stderr: "" },
      });
      return unit;
    }
    const flagCleared = () => mockSetMany.mock.calls.some(
      ([entries]) => "update_needs_continuation" in entries && entries.update_needs_continuation === undefined,
    );

    it("leaves no full update going that reads a later case's rebuild unit", async () => {
      // A case that waits only on an early step leaves its run going, and the
      // run goes on into the rebuild step. On a box the unit that step queues
      // replaces this server; nothing replaces a test. A dispatch the fixture
      // answered left the run in waitForRebuildToTakeOver, asking the rebuild
      // unit's Result every 5 s through whichever case came next — and a case
      // whose unit had failed got that run's "Rebuild failed — see …" over its
      // own state and one more clear of its continuation flag.
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      try {
        updater.resetUpdateState();
        updater.startUpdate();
        await vi.advanceTimersByTimeAsync(60_000);
        const dispatches = mockExecFile.mock.calls
          .filter(([, args]) => (args as string[]).join(" ").includes("--no-block rebuild_reboot"));
        expect(dispatches).toHaveLength(1);

        // What the next case does first: a reset, and a rebuild unit that failed.
        updater.resetUpdateState();
        setupExecFileMock({
          [`show ${REBUILD_UNIT} -p Result`]: { stdout: "exit-code\n", stderr: "" },
          ping: { stdout: "", stderr: "" },
          systemctl: { stdout: "", stderr: "" },
        });
        mockExecFile.mockClear();
        mockSetMany.mockClear();
        await vi.advanceTimersByTimeAsync(30_000);

        expect(updater.getUpdateState().error).toBeUndefined();
        expect(updater.getUpdateState().phase).toBe("idle");
        expect(mockSetMany).not.toHaveBeenCalled();
        const resultAsks = mockExecFile.mock.calls
          .filter(([, args]) => (args as string[]).join(" ").includes(`${REBUILD_UNIT} -p Result`));
        expect(resultAsks).toEqual([]);
      } finally {
        updater.resetUpdateState();
        vi.useRealTimers();
      }
    });

    it("shows the rebuild's own error line when the server came back before the rebuild unit ended", async () => {
      updater.resetUpdateState();
      const journal: JournalEntry[] = [
        { message: "Running bun build...", atMs: DISPATCHED_AT + 51_000 },
        { message: THIS_RUN_ERROR, atMs: DISPATCHED_AT + 54_000 },
        { message: "  Restored the previous build; the dashboard answers on :80 again", atMs: DISPATCHED_AT + 57_000 },
      ];
      // The checkout still on the new commit beside the restored build, so the
      // rollback has something to do (install.sh's exit guard normally has).
      const OLD = "a".repeat(40);
      const NEW = "b".repeat(40);
      const unit = restoredBox(journal, {
        store: { update_rollback_target: JSON.stringify({ commit: OLD, branch: "main", recordedAt: "2026-01-01T00:00:00Z" }) },
        files: { "build-info.json": JSON.stringify({ commit: OLD, builtAt: "2026-01-01T00:00:00Z", buildId: "build-aaa" }) },
        exec: {
          "rev-parse --abbrev-ref HEAD": { stdout: "beta\n", stderr: "" },
          "rev-parse HEAD": { stdout: `${NEW}\n`, stderr: "" },
        },
      });
      const checkoutMoves = () => mockExecFile.mock.calls
        .filter(([cmd, args]) => cmd === "git" && (args as string[]).join(" ").endsWith(`checkout -q -f -B main ${OLD}`))
        .length;
      const log = vi.spyOn(console, "log");
      const waitLines = () => log.mock.calls.map(([m]) => String(m)).filter((m) => m.includes("rebuild step"));

      // The restored server's first polls: the unit has not ended, so there is
      // no verdict yet — the restart step is still running, the flag stays, and
      // the checkout is not moved under the unit.
      for (let poll = 0; poll < 2; poll++) {
        expect(await updater.checkContinuation()).toBe(false);
        const waiting = updater.getUpdateState();
        expect(waiting.error ?? null).toBeNull();
        expect(waiting.phase).toBe("running");
        expect(waiting.steps.find((step) => step.id === "restart")?.status).toBe("running");
      }
      expect(flagCleared()).toBe(false);
      expect(checkoutMoves()).toBe(0);

      // The unit ends as it does on the box: failed, with its exit code.
      journal.push(
        { message: `${REBUILD_UNIT}: Main process exited, code=exited, status=137/n/a`, atMs: DISPATCHED_AT + 64_000 },
        { message: `${REBUILD_UNIT}: Failed with result 'exit-code'.`, atMs: DISPATCHED_AT + 64_000 },
      );
      unit.active = "failed";
      unit.result = "exit-code";

      expect(await updater.checkContinuation()).toBe(false);
      const state = updater.getUpdateState();
      expect(state.phase).toBe("failed");
      expect(state.error).toBe(THIS_RUN_ERROR);
      expect(state.steps.find((step) => step.id === "restart")?.error).toBe(THIS_RUN_ERROR);
      expect(flagCleared()).toBe(true);
      // Judged once the unit had ended, so the checkout rollback ran.
      expect(checkoutMoves()).toBe(1);
      // One line when the wait began, one when it ended — never one per poll.
      expect(waitLines()).toHaveLength(2);
      expect(waitLines()[1]).toMatch(/rebuild step ended \d+ s after .*: the update failed: Error: rebuild failed \(exit 137\)/);
      log.mockRestore();
    });

    it("gives its verdict with nobody watching: the server asks again by itself until the unit ends", async () => {
      // Approved from a chat, on a box with no page open: the boot hook's one
      // ask lands while the unit still runs, and no status poll ever comes.
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      const log = vi.spyOn(console, "log");
      try {
        updater.resetUpdateState();
        const unit = restoredBox([{ message: THIS_RUN_ERROR, atMs: DISPATCHED_AT + 54_000 }]);
        expect(await updater.checkContinuation()).toBe(false);

        unit.active = "failed";
        unit.result = "exit-code";
        await vi.advanceTimersByTimeAsync(30_000);

        expect(updater.getUpdateState().phase).toBe("failed");
        expect(updater.getUpdateState().error).toBe(THIS_RUN_ERROR);
        expect(log.mock.calls.map(([m]) => String(m))).toContainEqual(
          expect.stringMatching(/rebuild step ended \d+ s after .*: the update failed: Error: rebuild failed \(exit 137\)/),
        );
        // Its own clear of the flag (with the interruption record beside it),
        // and the desktop lock released after it.
        const writes = mockSetMany.mock.calls.map(([entries]) => entries as Record<string, unknown>);
        const ownClear = writes.findIndex((e) => "update_needs_continuation" in e && "update_interrupted_at" in e);
        expect(ownClear).toBeGreaterThan(-1);
        expect(writes.slice(ownClear).some((e) => "update_in_progress" in e && e.update_in_progress === undefined)).toBe(true);
      } finally {
        log.mockRestore();
        updater.resetUpdateState();
        vi.useRealTimers();
      }
    });

    it("keeps every status poll off git while the rebuild unit still runs", async () => {
      // `git status` takes the index lock, and the unit's exit guard runs
      // `git reset --hard` in that window: a collision fails the reset.
      try {
        updater.resetUpdateState();
        restoredBox([{ message: THIS_RUN_ERROR, atMs: DISPATCHED_AT + 54_000 }]);
        const { GET } = await import("@/app/setup-api/update/status/route");
        const phases: string[] = [];
        for (let poll = 0; poll < 2; poll++) phases.push((await (await GET()).json()).phase);
        const gitStatus = mockExecFile.mock.calls
          .filter(([cmd, args]) => cmd === "git" && (args as string[]).includes("status"))
          .map(([, args]) => (args as string[]).join(" "));
        expect(gitStatus).toEqual([]);
        expect(phases).toEqual(["running", "running"]);
      } finally {
        updater.resetUpdateState();
      }
    });

    it("names the rebuild's own failure, not a later error line from the unit's exit", async () => {
      updater.resetUpdateState();
      restoredBox([
        { message: THIS_RUN_ERROR, atMs: DISPATCHED_AT + 54_000 },
        { message: "  Moving the checkout back from bbbbbbb to aaaaaaa, the commit the restored build was made from", atMs: DISPATCHED_AT + 62_000 },
        { message: "fatal: Unable to create '/home/clawbox/clawbox/.git/index.lock': File exists.", atMs: DISPATCHED_AT + 62_100 },
        { message: "  Warning: could not move the checkout back to aaaaaaa", atMs: DISPATCHED_AT + 62_200 },
        { message: `${REBUILD_UNIT}: Main process exited, code=exited, status=137/n/a`, atMs: DISPATCHED_AT + 64_000 },
      ], { unit: { active: "failed", result: "exit-code" } });

      expect(await updater.checkContinuation()).toBe(false);
      expect(updater.getUpdateState().error).toBe(THIS_RUN_ERROR);
    });

    it("reads an older updater's record, which carries no dispatch moment, as before: the unit's last 40 entries", async () => {
      updater.resetUpdateState();
      restoredBox([{ message: THIS_RUN_ERROR, atMs: DISPATCHED_AT + 54_000 }], {
        unit: { active: "failed", result: "exit-code" },
        record: { boot: BOOT, uptime: 1000.5 },
      });

      expect(await updater.checkContinuation()).toBe(false);
      const reads = mockExecFile.mock.calls
        .filter(([cmd, args]) => cmd === "/usr/bin/journalctl" && (args as string[]).includes(REBUILD_UNIT))
        .map(([, args]) => args);
      expect(reads).toEqual([["-u", REBUILD_UNIT, "-n", "40", "--no-pager", "-o", "cat"]]);
      expect(updater.getUpdateState().error).toBe(THIS_RUN_ERROR);
    });

    it("asks the handover again by itself while the root bootstrap still runs", async () => {
      // The same probe-once hole as the rebuild's wait: the boot hook asks once.
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      mockExists.mockImplementation((file) => String(file).endsWith("updater-handover.json"));
      try {
        updater.resetUpdateState();
        mockReadFile.mockImplementation(async (file) => {
          const f = String(file);
          if (f.endsWith("updater-handover.json")) return JSON.stringify({ version: 1, previousBuildId: "build-old" });
          if (f.endsWith("BUILD_ID")) return "build-new\n";
          throw new Error("ENOENT");
        });
        setupExecFileMock({
          "show clawbox-root-update@bootstrap_updater.service -p ActiveState": { stdout: "activating\n", stderr: "" },
          ping: { stdout: "", stderr: "" },
          systemctl: { stdout: "", stderr: "" },
        });
        const asks = () => mockExecFile.mock.calls
          .filter(([, args]) => (args as string[]).join(" ").includes("bootstrap_updater.service -p ActiveState"))
          .length;

        expect(await updater.checkContinuation()).toBe(false);
        expect(asks()).toBe(1);
        await vi.advanceTimersByTimeAsync(11_000);
        expect(asks()).toBeGreaterThanOrEqual(2);
      } finally {
        updater.resetUpdateState();
        vi.useRealTimers();
        const actual = await vi.importActual<typeof import("fs")>("fs");
        mockExists.mockImplementation(actual.existsSync);
      }
    });

    const waitLog = (spy: { mock: { calls: unknown[][] } }, part: string) =>
      spy.mock.calls.map(([m]) => String(m)).filter((m) => m.includes(part));

    it("starts no update while it waits on the rebuild unit, and still judges when the unit ends", async () => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      vi.stubEnv("CLAWBOX_UPDATE_CHANNEL", REFUSED_CHANNEL);
      const log = vi.spyOn(console, "log");
      try {
        updater.resetUpdateState();
        const unit = restoredBox([{ message: THIS_RUN_ERROR, atMs: DISPATCHED_AT + 54_000 }]);
        expect(await updater.checkContinuation()).toBe(false);
        expect(updater.getUpdateState().phase).toBe("running");

        // Right after the ask that began the wait, and between two later asks.
        for (let ask = 0; ask < 2; ask++) {
          expect(updater.startUpdate()).toEqual({ started: false, error: "Update already in progress" });
          expect(updater.startOpenclawUpdate()).toEqual({ started: false, error: "Update already in progress" });
          expect(await updater.dismissSettledUpdate()).toMatchObject({ dismissed: false, reason: "in-progress" });
          await vi.advanceTimersByTimeAsync(5_000);
        }
        expect(flagCleared()).toBe(false);

        // The unit ends: the next ask of the server's own still judges, and the
        // reason is the rebuild's own line.
        unit.active = "failed";
        unit.result = "exit-code";
        await vi.advanceTimersByTimeAsync(5_000);
        expect(waitLog(log, "The rebuild step ended")).toEqual([
          expect.stringMatching(/rebuild step ended \d+ s after .*: the update failed: Error: rebuild failed \(exit 137\)/),
        ]);
        expect(flagCleared()).toBe(true);

        // Nothing waits any more: an update can start again.
        await vi.waitFor(() => expect(updater.startUpdate().started).toBe(true));
        await vi.waitFor(() => expect(updater.getUpdateState().error ?? "").toMatch(/not an update channel/));
      } finally {
        log.mockRestore();
        updater.resetUpdateState();
        vi.useRealTimers();
      }
    });

    it("keeps waiting while the unit runs though the continuation flag is gone, then lets go: nothing left running or refused", async () => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      vi.stubEnv("CLAWBOX_UPDATE_CHANNEL", REFUSED_CHANNEL);
      const log = vi.spyOn(console, "log");
      try {
        updater.resetUpdateState();
        const unit = restoredBox([{ message: THIS_RUN_ERROR, atMs: DISPATCHED_AT + 54_000 }]);
        expect(await updater.checkContinuation()).toBe(false);
        expect(updater.startUpdate().started).toBe(false);

        // The store no longer holds the flag by the next ask (wiped or rewritten
        // under the wait). The unit still runs, or systemd cannot say: its tail
        // may still reset the checkout, so the update keeps the box.
        const store = mockGet.getMockImplementation()!;
        mockGet.mockImplementation(async (key: string) => (key === "update_needs_continuation" ? undefined : store(key)));
        for (const active of ["activating", NO_ANSWER]) {
          unit.active = active;
          await vi.advanceTimersByTimeAsync(5_000);
          expect(updater.getUpdateState().phase).toBe("running");
          expect(waitLog(log, "Stopped waiting for the rebuild step")).toEqual([]);
          expect(updater.startUpdate().started).toBe(false);
        }

        // The unit has ended: nothing is left to judge.
        unit.active = "failed";
        unit.result = "exit-code";
        await vi.advanceTimersByTimeAsync(5_000);
        expect(updater.getUpdateState().phase).toBe("idle");
        expect(waitLog(log, "Stopped waiting for the rebuild step")).toHaveLength(1);
        expect(await updater.dismissSettledUpdate()).toEqual({ dismissed: true });
        expect(updater.startUpdate().started).toBe(true);
        await vi.waitFor(() => expect(updater.getUpdateState().error ?? "").toMatch(/not an update channel/));
      } finally {
        log.mockRestore();
        updater.resetUpdateState();
        vi.useRealTimers();
      }
    });

    it("keeps waiting when systemd does not answer in the middle of the wait, unless the unit is known to have failed", async () => {
      // Seen running once, the unit is not "ended" because one question went
      // unanswered: a `success` Result then is the running oneshot's, and judging
      // on it would give the fixed sentence and release the lock beside its tail.
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      const log = vi.spyOn(console, "log");
      try {
        updater.resetUpdateState();
        const unit = restoredBox([{ message: THIS_RUN_ERROR, atMs: DISPATCHED_AT + 54_000 }]);
        expect(await updater.checkContinuation()).toBe(false);

        unit.active = NO_ANSWER;
        await vi.advanceTimersByTimeAsync(10_000);
        expect(waitLog(log, "The rebuild step ended")).toEqual([]);
        expect(flagCleared()).toBe(false);
        expect(updater.startUpdate().started).toBe(false);

        // Still unanswered, but the Result says it failed: that ends the wait.
        unit.result = "exit-code";
        await vi.advanceTimersByTimeAsync(5_000);
        expect(waitLog(log, "The rebuild step ended")).toEqual([
          expect.stringMatching(/the update failed: Error: rebuild failed \(exit 137\)/),
        ]);
      } finally {
        log.mockRestore();
        updater.resetUpdateState();
        vi.useRealTimers();
      }
    });

    it("judges at once, as before, when systemd does not answer this process's first ask", async () => {
      // No wait has begun: a box whose systemd cannot be asked is not held
      // waiting on a unit nobody has seen run.
      updater.resetUpdateState();
      restoredBox([{ message: THIS_RUN_ERROR, atMs: DISPATCHED_AT + 54_000 }], { unit: { active: NO_ANSWER, result: "success" } });
      try {
        expect(await updater.checkContinuation()).toBe(false);
        expect(updater.getUpdateState().phase).toBe("failed");
        expect(updater.getUpdateState().error).toBe(NO_NEW_BUILD);
      } finally {
        updater.resetUpdateState();
      }
    });

    it("goes on asking when the store will not take the verdict, keeps the box, and says so sparsely", async () => {
      // A full disk: once the unit has ended, the verdict's first write fails,
      // and each ask fails the same way until it does not.
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      vi.stubEnv("CLAWBOX_UPDATE_CHANNEL", REFUSED_CHANNEL);
      const log = vi.spyOn(console, "log");
      const warn = vi.spyOn(console, "warn");
      try {
        updater.resetUpdateState();
        const unit = restoredBox([{ message: THIS_RUN_ERROR, atMs: DISPATCHED_AT + 54_000 }]);
        expect(await updater.checkContinuation()).toBe(false);
        unit.active = "failed";
        unit.result = "exit-code";
        mockSetMany.mockRejectedValue(new Error("ENOSPC: no space left on device, write"));

        for (let ask = 0; ask < 12; ask++) {
          await vi.advanceTimersByTimeAsync(5_000);
          expect(updater.startUpdate().started).toBe(false);
        }
        expect(waitLog(warn, "judge the update")).toHaveLength(1);
        // …and a line now and then while it lasts, not one every 5 s.
        await vi.advanceTimersByTimeAsync(600_000);
        expect(waitLog(warn, "judge the update")).toHaveLength(2);
        expect(waitLog(log, "The rebuild step ended")).toEqual([]);

        mockSetMany.mockResolvedValue();
        await vi.advanceTimersByTimeAsync(5_000);
        expect(waitLog(log, "The rebuild step ended")).toEqual([
          expect.stringMatching(/the update failed: Error: rebuild failed \(exit 137\)/),
        ]);
        await vi.waitFor(() => expect(updater.startUpdate().started).toBe(true));
        await vi.waitFor(() => expect(updater.getUpdateState().error ?? "").toMatch(/not an update channel/));
      } finally {
        log.mockRestore();
        warn.mockRestore();
        updater.resetUpdateState();
        vi.useRealTimers();
      }
    });

    it("starts no update while the handover waits on the root bootstrap, and says once that systemd does not answer", async () => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      vi.stubEnv("CLAWBOX_UPDATE_CHANNEL", REFUSED_CHANNEL);
      mockExists.mockImplementation((file) => String(file).endsWith("updater-handover.json"));
      const warn = vi.spyOn(console, "warn");
      const actual = await vi.importActual<typeof import("fs")>("fs");
      try {
        updater.resetUpdateState();
        mockReadFile.mockImplementation(async (file) => {
          const f = String(file);
          if (f.endsWith("updater-handover.json")) return JSON.stringify({ version: 1, previousBuildId: "build-old" });
          if (f.endsWith("BUILD_ID")) return "build-new\n";
          throw new Error("ENOENT");
        });
        setupExecFileMock({
          "show clawbox-root-update@bootstrap_updater.service -p ActiveState":
            new Error("Failed to connect to bus: No such file or directory"),
          ping: { stdout: "", stderr: "" },
          systemctl: { stdout: "", stderr: "" },
        });

        expect(await updater.checkContinuation()).toBe(false);
        expect(updater.startUpdate()).toEqual({ started: false, error: "Update already in progress" });
        expect(await updater.updateInFlight()).toBe(true);
        await vi.advanceTimersByTimeAsync(20_000);
        expect(updater.startUpdate().started).toBe(false);
        expect(waitLog(warn, "systemd")).toEqual([expect.stringContaining("Failed to connect to bus")]);

        // The handover is over (its marker gone): nothing waits, an update can start.
        mockExists.mockImplementation(actual.existsSync);
        await vi.advanceTimersByTimeAsync(5_000);
        expect(updater.startUpdate().started).toBe(true);
        await vi.waitFor(() => expect(updater.getUpdateState().error ?? "").toMatch(/not an update channel/));
      } finally {
        warn.mockRestore();
        updater.resetUpdateState();
        vi.useRealTimers();
        mockExists.mockImplementation(actual.existsSync);
      }
    });

    it("keeps the update's warnings on the screen while it waits", async () => {
      updater.resetUpdateState();
      const repinned = { code: "repinned", message: "This box now follows the main branch." };
      restoredBox([{ message: THIS_RUN_ERROR, atMs: DISPATCHED_AT + 54_000 }], {
        store: { update_warnings: JSON.stringify([repinned]) },
      });
      try {
        expect(await updater.checkContinuation()).toBe(false);
        expect(updater.getUpdateState().phase).toBe("running");
        expect(updater.getUpdateState().warnings).toEqual([repinned]);
      } finally {
        updater.resetUpdateState();
      }
    });

    it("starts nothing on the owner's approval before a restarted server has first asked about its update", async () => {
      // Between the restart and the first ask (the boot hook's, five seconds and
      // the boot config repair later) nothing in this process owns the update,
      // while the flag on disk says the rebuild unit may still be running.
      vi.stubEnv("CLAWBOX_UPDATE_CHANNEL", REFUSED_CHANNEL);
      vi.doMock("@/lib/update-whats-new-server", () => ({ prefetchUpdateWhatsNew: vi.fn(async () => undefined) }));
      vi.doMock("@/lib/pending-actions", () => ({ pushPendingAction: vi.fn(async () => ({})) }));
      try {
        updater.resetUpdateState();
        restoredBox([{ message: THIS_RUN_ERROR, atMs: DISPATCHED_AT + 54_000 }]);
        const { dispatchPowerAction, PowerApprovalConflict } = await import("@/lib/power-approval");

        await expect(dispatchPowerAction("update")).rejects.toBeInstanceOf(PowerApprovalConflict);
        expect(updater.getUpdateState().phase).toBe("idle");
        expect(await updater.startWouldOverlapUpdate()).toBe(true);
      } finally {
        vi.doUnmock("@/lib/update-whats-new-server");
        vi.doUnmock("@/lib/pending-actions");
        updater.resetUpdateState();
      }
    });

    /** The rebuild dispatch, answered as a case says; the run settles when it fails. */
    const failedDispatch = (error: Error) => setupExecFileMock({
      "--no-block rebuild_reboot": error,
      ping: { stdout: "", stderr: "" },
      systemctl: { stdout: "", stderr: "" },
    });
    const flagWrites = () => mockSetMany.mock.calls
      .map(([entries]) => entries as Record<string, unknown>)
      .filter((entries) => "update_needs_continuation" in entries)
      .map((entries) => entries.update_needs_continuation);

    it("clears its flag when the rebuild step was refused before systemd could queue it, and keeps the refusal as the reason", async () => {
      // Nothing will restart this server, so the flag would only hold every later
      // start and every background job off until it did.
      failedDispatch(Object.assign(new Error("sudo: a password is required"), { stderr: "sudo: a password is required\n" }));
      // The clear itself cannot be written: the step still says why it failed.
      mockSetMany.mockImplementation(async (entries: Record<string, unknown>) => {
        if ("update_needs_continuation" in entries && entries.update_needs_continuation === undefined) {
          throw new Error("ENOSPC: no space left on device, write");
        }
      });
      try {
        updater.resetUpdateState();
        updater.startUpdate();
        await vi.waitFor(() => expect(updater.getUpdateState().phase).toBe("failed"));
        expect(flagWrites()).toEqual([expect.any(String), undefined]);
        const restart = updater.getUpdateState().steps.find((step) => step.id === "restart");
        expect(restart?.error).toMatch(/not allowed to start root steps/);
        expect(restart?.error).not.toMatch(/ENOSPC/);
      } finally {
        updater.resetUpdateState();
      }
    });

    it("still lets a run this process saw fail start again when its rebuild dispatch may have queued the unit", async () => {
      // Cut off by its own timeout, the dispatch may have reached systemd: the
      // flag stays for the server that unit would restart. The failed card
      // offers Try again, which must start, as it always could; only a
      // restarted process, which shows "idle" until its first ask, reads that
      // flag as an update in flight.
      failedDispatch(Object.assign(new Error("Command failed: timed out"), { killed: true, signal: "SIGTERM" }));
      try {
        updater.resetUpdateState();
        updater.startUpdate();
        await vi.waitFor(() => expect(updater.getUpdateState().phase).toBe("failed"));
        const written = flagWrites();
        expect(written).toEqual([expect.any(String)]);
        mockGet.mockImplementation(async (key: string) => (key === "update_needs_continuation" ? written[0] : undefined));

        expect(await updater.startWouldOverlapUpdate()).toBe(false);
        // The same disk, read by a restarted server before its first ask.
        updater.resetUpdateState();
        expect(await updater.startWouldOverlapUpdate()).toBe(true);
      } finally {
        updater.resetUpdateState();
      }
    });

    it("lets nothing start while a legacy updater's handover marker is on disk, before the first ask too", async () => {
      // install.sh's handover writes only its marker, no continuation flag, and
      // restarts this server while its root bootstrap still runs.
      const actual = await vi.importActual<typeof import("fs")>("fs");
      mockExists.mockImplementation((file) => String(file).endsWith("updater-handover.json"));
      try {
        updater.resetUpdateState();
        expect(await updater.startWouldOverlapUpdate()).toBe(true);
      } finally {
        mockExists.mockImplementation(actual.existsSync);
        updater.resetUpdateState();
      }
    });

    it("asks again by itself when the first ask cannot write its verdict, with no page open", async () => {
      // The boot hook's first ask finds the unit already ended, and the
      // verdict's first write fails (a full disk). No wait was ever entered, and
      // the flag on disk holds every start off until somebody asks again.
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      const warn = vi.spyOn(console, "warn");
      try {
        updater.resetUpdateState();
        restoredBox([{ message: THIS_RUN_ERROR, atMs: DISPATCHED_AT + 54_000 }], { unit: { active: "failed", result: "exit-code" } });
        mockSetMany.mockRejectedValueOnce(new Error("ENOSPC: no space left on device, write"));
        await expect(updater.checkContinuation()).rejects.toThrow(/ENOSPC/);
        expect(waitLog(warn, "judge the update")).toHaveLength(1);
        expect(updater.startUpdate().started).toBe(false);

        await vi.advanceTimersByTimeAsync(5_000);
        const writes = mockSetMany.mock.calls.map(([entries]) => entries as Record<string, unknown>);
        const clears = writes.flatMap((e, i) => ("update_needs_continuation" in e && e.update_needs_continuation === undefined ? [i] : []));
        expect(clears).toHaveLength(2);
        expect(writes.slice(clears[1]).some((e) => "update_in_progress" in e && e.update_in_progress === undefined)).toBe(true);
      } finally {
        warn.mockRestore();
        updater.resetUpdateState();
        vi.useRealTimers();
      }
    });

    it("takes nothing when an ask fails with no update on disk", async () => {
      // A box with no continuation flag and no handover marker: a failed ask is
      // the caller's to report, not a wait that holds the box.
      vi.stubEnv("CLAWBOX_UPDATE_CHANNEL", REFUSED_CHANNEL);
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      try {
        updater.resetUpdateState();
        // A lock with nothing to resume: the ask stamps an interruption, and that write fails.
        mockGet.mockImplementation(async (key: string) => (key === "update_in_progress" ? true : undefined));
        mockSet.mockRejectedValue(new Error("ENOSPC: no space left on device, write"));
        await expect(updater.checkContinuation()).rejects.toThrow(/ENOSPC/);
        await vi.advanceTimersByTimeAsync(10_000);
        expect(updater.startUpdate().started).toBe(true);
        await vi.waitFor(() => expect(updater.getUpdateState().error ?? "").toMatch(/not an update channel/));
      } finally {
        updater.resetUpdateState();
        vi.useRealTimers();
      }
    });

    it("keeps a legacy updater's handover marker until the resume's own write has landed", async () => {
      // A failed write that took the marker with it would leave the next ask no
      // handover to resume: it would find a lock and nothing to resume, and
      // report an interruption instead of running the update from step 1.
      vi.stubEnv("CLAWBOX_UPDATE_CHANNEL", REFUSED_CHANNEL);
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      const actual = await vi.importActual<typeof import("fs")>("fs");
      mockExists.mockImplementation((file) => String(file).endsWith("updater-handover.json"));
      mockRm.mockImplementation(async () => undefined);
      try {
        updater.resetUpdateState();
        mockReadFile.mockImplementation(async (file) => {
          const f = String(file);
          if (f.endsWith("updater-handover.json")) return JSON.stringify({ version: 1, previousBuildId: "build-old" });
          if (f.endsWith("BUILD_ID")) return "build-new\n";
          throw new Error("ENOENT");
        });
        setupExecFileMock({
          "show clawbox-root-update@bootstrap_updater.service -p ActiveState": { stdout: "inactive\n", stderr: "" },
          ping: { stdout: "", stderr: "" },
          systemctl: { stdout: "", stderr: "" },
        });
        // Only this marker's removals.
        const markerRemovals = () => mockRm.mock.calls.flatMap(([file], i) =>
          (String(file).endsWith("updater-handover.json") ? [mockRm.mock.invocationCallOrder[i]] : []));
        mockSetMany.mockRejectedValueOnce(new Error("ENOSPC: no space left on device, write"));
        await expect(updater.checkContinuation()).rejects.toThrow(/ENOSPC/);
        expect(markerRemovals()).toEqual([]);

        // The next ask, its own, finds the same handover and resumes it.
        await vi.advanceTimersByTimeAsync(5_000);
        expect(markerRemovals()).toHaveLength(1);
        const resumeWrite = mockSetMany.mock.calls.findLastIndex(([entries]) => "update_needs_continuation" in (entries as Record<string, unknown>));
        expect(mockSetMany.mock.invocationCallOrder[resumeWrite]).toBeLessThan(markerRemovals()[0]);
        // The resume is a full run from step 1: refused by the channel above, here.
        await vi.waitFor(() => expect(updater.getUpdateState().error ?? "").toMatch(/not an update channel/));
      } finally {
        mockExists.mockImplementation(actual.existsSync);
        updater.resetUpdateState();
        vi.useRealTimers();
      }
    });

    it("reads the unit's state before its result, so a unit that ends between the two is still judged failed", async () => {
      updater.resetUpdateState();
      // Whichever systemd question comes first sees the unit running; it has
      // ended, failed, by the next one.
      let asked = 0;
      restoredBox([
        { message: THIS_RUN_ERROR, atMs: DISPATCHED_AT + 54_000 },
        { message: `${REBUILD_UNIT}: Main process exited, code=exited, status=137/n/a`, atMs: DISPATCHED_AT + 64_000 },
      ], {
        unit: {
          get active() { return asked++ === 0 ? "activating" : "failed"; },
          get result() { return asked++ === 0 ? "success" : "exit-code"; },
        },
      });

      for (let poll = 0; poll < 3 && updater.getUpdateState().phase !== "failed"; poll++) {
        await updater.checkContinuation();
      }
      expect(updater.getUpdateState().error).toBe(THIS_RUN_ERROR);
    });

    it("finds this run's error line behind a long tail of what the unit did after the restore", async () => {
      // Engines resumed, node-pty rebuilt, the exit traps: each sudo leaves
      // session lines in the unit's journal, and they all come after the error.
      updater.resetUpdateState();
      const tail = Array.from({ length: 60 }, (_, i) => ({
        message: i % 2 ? "pam_unix(sudo:session): session closed for user clawbox" : "  Still waiting for node-pty...",
        atMs: DISPATCHED_AT + 60_000 + i,
      }));
      restoredBox([
        { message: THIS_RUN_ERROR, atMs: DISPATCHED_AT + 54_000 },
        ...tail,
        { message: `${REBUILD_UNIT}: Main process exited, code=exited, status=137/n/a`, atMs: DISPATCHED_AT + 70_000 },
      ], { unit: { active: "failed", result: "exit-code" } });

      expect(await updater.checkContinuation()).toBe(false);
      expect(updater.getUpdateState().error).toBe(THIS_RUN_ERROR);
    });

    it("keeps the no-new-build sentence when the rebuild unit ended without failing, whatever it printed last", async () => {
      updater.resetUpdateState();
      const unit = restoredBox([
        { message: "Rebuilding: .env changed after the build", atMs: DISPATCHED_AT + 48_000 },
        { message: "Running bun build...", atMs: DISPATCHED_AT + 51_000 },
      ]);

      expect(await updater.checkContinuation()).toBe(false);
      expect(updater.getUpdateState().error ?? null).toBeNull();

      unit.active = "inactive";
      expect(await updater.checkContinuation()).toBe(false);
      const state = updater.getUpdateState();
      expect(state.phase).toBe("failed");
      // The unit said no reason, and its last progress line is not one.
      expect(state.error).toBe(NO_NEW_BUILD);
    });

    it("never shows an earlier run's error line as this run's reason", async () => {
      updater.resetUpdateState();
      restoredBox([
        // The owner's previous attempt, an hour before this run dispatched.
        { message: "Error: rebuild failed (exit 1) — bun run build did not succeed.", atMs: DISPATCHED_AT - 3_600_000 },
        { message: `${REBUILD_UNIT}: Failed with result 'exit-code'.`, atMs: DISPATCHED_AT - 3_599_000 },
        // This run: its shell was killed before it could say why.
        { message: "Running bun build...", atMs: DISPATCHED_AT + 51_000 },
        { message: `${REBUILD_UNIT}: Main process exited, code=killed, status=9/KILL`, atMs: DISPATCHED_AT + 54_000 },
        { message: `${REBUILD_UNIT}: Failed with result 'signal'.`, atMs: DISPATCHED_AT + 54_000 },
      ], { unit: { active: "failed", result: "signal" } });

      expect(await updater.checkContinuation()).toBe(false);
      const state = updater.getUpdateState();
      expect(state.phase).toBe("failed");
      expect(state.error).toBe("Error: the step was killed (SIGKILL, exit 137) without reporting a reason — "
        + "the journal shows no OOM kill, so a stop or a timeout looks the same.");
    });

    it("resumes at once when the rebuild produced a new build, though its unit has not ended", async () => {
      // The restart arm restarts this server before its unit's exit traps run:
      // a good update must not wait on that.
      updater.resetUpdateState();
      restoredBox([]);
      mockRebuiltBox("build-bbb");

      expect(await updater.checkContinuation()).toBe(true);
      await vi.waitFor(() => expect(updater.getUpdateState().phase).not.toBe("running"));
    });

    it("reports a failed update when the rebuild left no build at all", async () => {
      // The hole the BUILD_ID comparison left open. `do_rebuild` deleted
      // `.next` before building, so an OOM-killed build (measured on the dev
      // box 2026-09-04, three times in one night) left NO BUILD_ID — and an
      // ABSENT id compares UNEQUAL to the one recorded before the rebuild, so
      // "the build changed" read as "the build happened". The update then
      // resumed and stamped itself complete over a box with no dashboard at
      // all. Nothing is the one answer that can never be evidence of a build.
      updater.resetUpdateState();
      mockGet.mockResolvedValue("build-aaa");
      mockReadFile.mockRejectedValue(Object.assign(new Error("ENOENT"), { code: "ENOENT" }));

      const result = await updater.checkContinuation();

      expect(result).toBe(false);
      const state = updater.getUpdateState();
      expect(state.phase).toBe("failed");
      expect(state.error).toContain("no build");
    });

    it("reports a failed update when the SERVING tree lost its build", async () => {
      // The half a `resolveBuildDir` fallback would miss. A failed rebuild can
      // leave `.next/standalone/server.js` in place — that is what the service
      // loads — while the standalone BUILD_ID beside it is gone and a stale
      // `.next/BUILD_ID` is still there. Reading the fallback tree would answer
      // about a directory nobody serves, and the update would resume.
      updater.resetUpdateState();
      mockGet.mockResolvedValue("build-aaa");
      mockExists.mockImplementation((file: unknown) => String(file).endsWith("standalone/server.js"));
      mockReadFile.mockImplementation(async (file) => {
        // Only the NON-serving tree still has one.
        if (String(file).endsWith("standalone/.next/BUILD_ID")) {
          throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
        }
        if (String(file).endsWith("BUILD_ID")) return "build-bbb\n";
        throw new Error("ENOENT");
      });

      expect(await updater.checkContinuation()).toBe(false);
      expect(updater.getUpdateState().phase).toBe("failed");
    });

    it("reads the nested standalone layout's real build, not the path it links from", async () => {
      // `postbuild` SEARCHES for the standalone entry (Next nests the tree when
      // outputFileTracingRoot resolves above the project), copies the assets and
      // the stamp beside the real one, and symlinks `.next/standalone/server.js`
      // at it. On such a box `.next/standalone/.next/BUILD_ID` does not exist —
      // so reading the literal path answers "" and turns a rebuild that WORKED
      // into "the device restarted with no build at all".
      updater.resetUpdateState();
      mockGet.mockResolvedValue("build-aaa");
      mockExists.mockImplementation((file: unknown) => String(file).endsWith("standalone/server.js"));
      mockRealpath.mockImplementation((async (p: unknown) =>
        String(p).replace("/standalone/server.js", "/standalone/nested/app/server.js")) as never);
      mockReadFile.mockImplementation(async (file) => {
        if (String(file).endsWith("standalone/nested/app/.next/BUILD_ID")) return "build-bbb\n";
        throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
      });

      // A new build id, read from the tree the service really loads: the
      // continuation is allowed to run.
      expect(await updater.checkContinuation()).toBe(true);
      expect(updater.getUpdateState().phase).not.toBe("failed");
      await vi.waitFor(() => expect(updater.getUpdateState().phase).not.toBe("running"));
    });

    it("reports a failed update when a box that had no build still has none", async () => {
      // Same hole from the other side: a box with nothing to record wrote the
      // "no-previous-build" sentinel, and after a failed rebuild the empty
      // BUILD_ID differs from the sentinel too.
      updater.resetUpdateState();
      mockGet.mockResolvedValue("no-previous-build");
      mockReadFile.mockRejectedValue(Object.assign(new Error("ENOENT"), { code: "ENOENT" }));

      expect(await updater.checkContinuation()).toBe(false);
      expect(updater.getUpdateState().phase).toBe("failed");
    });
  });

  describe("updateInFlight", () => {
    // What the boot hooks that touch the OpenClaw store ask before starting:
    // an update is in flight while it runs AND while its second half is still
    // waiting to be resumed after the reboot.
    it("is false on a box with nothing to update", async () => {
      updater.resetUpdateState();
      mockGet.mockResolvedValue(undefined);
      expect(await updater.updateInFlight()).toBe(false);
    });

    it("is true while an update runs", async () => {
      updater.resetUpdateState();
      updater.startUpdate();
      expect(await updater.updateInFlight()).toBe(true);
    });

    it("is true when an update starts while the flag is being read", async () => {
      // Owner clicks Update in the same instant the 45 s warm asks. The
      // ownership check before the flag read is stale by the time the read
      // resolves; without a re-check the warm would run under the update.
      updater.resetUpdateState();
      const flagRead = deferred();
      mockGet.mockImplementation(async (key: string) =>
        key === "update_needs_continuation" ? flagRead.promise.then(() => undefined) : undefined,
      );

      const asked = updater.updateInFlight();
      expect(updater.startUpdate()).toEqual({ started: true });
      flagRead.resolve();

      expect(await asked).toBe(true);
    });

    it("is true while the post-reboot half is still waiting to be resumed", async () => {
      updater.resetUpdateState();
      mockGet.mockImplementation(async (key: string) =>
        key === "update_needs_continuation" ? "build-before-reboot" : undefined,
      );
      expect(await updater.updateInFlight()).toBe(true);
    });
  });

  describe("getTargetVersion", () => {
    it("passes an environment-provided project path to git as inert argv, never shell text", async () => {
      const originalRoot = process.env.CLAWBOX_ROOT;
      const taintedLookingRoot = "/tmp/claw box;touch /tmp/codeql-pwned";
      try {
        process.env.CLAWBOX_ROOT = taintedLookingRoot;
        setupExecMock({
          "ls-remote": { stdout: "abc123\trefs/tags/v2.0.0\n", stderr: "" },
        });
        vi.resetModules();
        const freshUpdater = await import("@/lib/updater");

        expect(await freshUpdater.getTargetVersion()).toBe("v2.0.0");
        const gitCall = mockExecFile.mock.calls.find(([, args]) =>
          Array.isArray(args) && args.includes("ls-remote"),
        );
        expect(gitCall?.[0]).toBe("git");
        expect(gitCall?.[1]).toEqual([
          "-c",
          `safe.directory=${taintedLookingRoot}`,
          "-C",
          taintedLookingRoot,
          "ls-remote",
          "--tags",
          "--refs",
          "origin",
        ]);
        expect(mockExec.mock.calls.some(([command]) => String(command).includes(taintedLookingRoot))).toBe(false);
      } finally {
        if (originalRoot === undefined) delete process.env.CLAWBOX_ROOT;
        else process.env.CLAWBOX_ROOT = originalRoot;
        vi.resetModules();
      }
    });

    it("returns latest semver tag", async () => {
      setupExecMock({
        "ls-remote": {
          stdout: "abc123\trefs/tags/v1.0.0\ndef456\trefs/tags/v2.0.0\nghi789\trefs/tags/v1.5.0\n",
          stderr: "",
        },
      });

      // Reset module to clear cache
      vi.resetModules();
      mockReadFile.mockRejectedValue(new Error("ENOENT"));
      const freshUpdater = await import("@/lib/updater");

      const version = await freshUpdater.getTargetVersion();
      expect(version).toBe("v2.0.0");
    });

    it("returns latest semver tag even when the current HEAD is not its ancestor", async () => {
      setupExecMock({
        "ls-remote": {
          stdout: "abc123\trefs/tags/v1.0.0\ndef456\trefs/tags/v1.1.0\n",
          stderr: "",
        },
        "merge-base --is-ancestor": new Error("not an ancestor"),
      });

      vi.resetModules();
      mockReadFile.mockRejectedValue(new Error("ENOENT"));
      const freshUpdater = await import("@/lib/updater");

      const version = await freshUpdater.getTargetVersion();
      expect(version).toBe("v1.1.0");
    });

    it("returns null when no semver tags", async () => {
      setupExecMock({
        "ls-remote": { stdout: "abc123\trefs/tags/release-candidate\n", stderr: "" },
      });

      vi.resetModules();
      mockReadFile.mockRejectedValue(new Error("ENOENT"));
      const freshUpdater = await import("@/lib/updater");

      const version = await freshUpdater.getTargetVersion();
      expect(version).toBe(null);
    });

    it("returns null on error", async () => {
      setupExecMock({
        "ls-remote": new Error("Network error"),
      });

      vi.resetModules();
      mockReadFile.mockRejectedValue(new Error("ENOENT"));
      const freshUpdater = await import("@/lib/updater");

      const version = await freshUpdater.getTargetVersion();
      expect(version).toBe(null);
    });
  });

  describe("getVersionInfo", () => {
    it("returns version info", async () => {
      setupExecMock({
        "ls-remote": { stdout: "abc123\trefs/tags/v2.0.0\n", stderr: "" },
        "npm view": { stdout: "1.5.0\n", stderr: "" },
      });
      setupExecFileMock({
        openclaw: { stdout: "1.0.0", stderr: "" },
      });

      vi.resetModules();
      mockReadFile.mockRejectedValue(new Error("ENOENT"));
      const freshUpdater = await import("@/lib/updater");

      const info = await freshUpdater.getVersionInfo();

      expect(info.clawbox).toBeDefined();
      expect(info.openclaw).toBeDefined();
    });

    it("handles errors gracefully", async () => {
      setupExecMock({
        "ls-remote": new Error("Git error"),
        "npm view": new Error("NPM error"),
      });
      setupExecFileMock({
        openclaw: new Error("Not installed"),
      });

      vi.resetModules();
      mockReadFile.mockRejectedValue(new Error("ENOENT"));
      const freshUpdater = await import("@/lib/updater");

      const info = await freshUpdater.getVersionInfo();

      expect(info.clawbox.target).toBe(null);
      expect(info.openclaw.current).toBe(null);
    });

    it("surfaces a pinned branch update when origin has a newer commit", async () => {
      setupExecMock({
        "ls-remote": { stdout: "abc123\trefs/tags/v2.0.0\n", stderr: "" },
        "rev-parse HEAD": { stdout: "1111111111111111111111111111111111111111\n", stderr: "" },
        "rev-parse origin/fix/qa-update": { stdout: "2222222222222222222222222222222222222222\n", stderr: "" },
        "fetch --quiet origin fix/qa-update": { stdout: "", stderr: "" },
      });
      setupExecFileMock({
        openclaw: { stdout: "1.0.0", stderr: "" },
      });

      vi.resetModules();
      mockReadFile.mockImplementation(async (file) => {
        const path = String(file);
        if (path.endsWith(".update-branch")) return "fix/qa-update\n";
        if (path.endsWith("package.json")) return JSON.stringify({ version: "1.0.0" });
        throw new Error("ENOENT");
      });
      const freshUpdater = await import("@/lib/updater");

      const info = await freshUpdater.getVersionInfo();

      expect(info.clawbox.updateAvailable).toBe(true);
      expect(info.clawbox.target).toBe("fix/qa-update@2222222");
    });
  });

  /**
   * An update on a Hermes box used to end red on `gateway_verify`: that step
   * waits for the OpenClaw gateway on port 18789, which this SKU deliberately
   * masks and closes. It could only ever throw, and because it is `failFast`
   * the run stopped there — so `update_completed` was never persisted and the
   * device kept presenting a finished update as unfinished.
   *
   * The same run also contradicted itself: post_update's smoke test FAILS the
   * install if anything is listening on 18789, and the very next step demanded
   * that something was.
   */
  describe("edition-aware step list", () => {
    /** Same shape as loadHarness() in harness-edition.test.ts. */
    async function loadUpdater(edition?: string) {
      vi.resetModules();
      if (edition === undefined) delete process.env.CLAWBOX_EDITION;
      else process.env.CLAWBOX_EDITION = edition;
      const fresh = await import("@/lib/updater");
      fresh.resetUpdateState();
      return fresh;
    }

    const stepIdsFor = async (edition?: string): Promise<string[]> =>
      (await loadUpdater(edition)).getUpdateState().steps.map((s) => s.id);

    it("drops the OpenClaw and gateway steps on hermes, and provisions the edition", async () => {
      // The exact list, so this fails loudly on any drift: openclaw_install,
      // openclaw_patch, gateway_setup and gateway_verify are all absent, and
      // hermes_edition lands AFTER post_update — step_systemd_services has to
      // refresh the unit files before the provisioning step restarts them.
      const ids = await stepIdsFor("hermes");

      expect(ids).toEqual([
        "bootstrap_updater",
        "apt_update",
        "chromium_install",
        "vnc_install",
        "restart",
        "post_update",
        "hermes_edition",
        "llamacpp_runtime",
      ]);
    });

    it("runs a Hermes continuation without touching gateway maintenance", async () => {
      mockGet.mockResolvedValue(true);
      const fresh = await loadUpdater("hermes");
      mockExecFile.mockClear();

      expect(await fresh.checkContinuation()).toBe(true);
      await vi.waitFor(() => expect(fresh.getUpdateState().phase).toBe("completed"));

      const calls = mockExecFile.mock.calls.map(([cmd, args]) =>
        `${cmd} ${(args as string[]).join(" ")}`,
      );
      expect(calls.some((call) =>
        call.includes("clawbox-gateway-maintenance.sh enter")
          || call.includes("clawbox-gateway-maintenance.sh leave")
          || call.includes("systemctl stop clawbox-gateway.service")
          || call.includes("scripts/gateway-pre-start.sh"),
      )).toBe(false);
      // Nor waits on a gateway start: there is no OpenClaw gateway to follow.
      expect(calls.some((call) => call.includes("show clawbox-gateway.service") && call.includes("NRestarts"))).toBe(false);
    });

    it("leaves the openclaw edition unchanged apart from having no hermes step", async () => {
      const ids = await stepIdsFor("openclaw");

      expect(ids).toEqual([
        "bootstrap_updater",
        "apt_update",
        "chromium_install",
        "vnc_install",
        "openclaw_install",
        "openclaw_patch",
        "gateway_setup",
        "restart",
        "post_update",
        "gateway_verify",
        "llamacpp_runtime",
      ]);
      expect(ids).not.toContain("hermes_edition");
    });

    // A box kept the llama-server it was born with through every move of the
    // llama.cpp pin, because no update ever asked (TASK-2166). The step that
    // asks is on every edition — both run Gemma and the memory embedder on
    // that binary — and last, after the gateway is verified.
    it("brings llama-server onto the pinned llama.cpp last, on every edition", async () => {
      for (const edition of ["openclaw", "hermes", "dual", undefined]) {
        const ids = await stepIdsFor(edition);
        expect(ids.at(-1), `llamacpp_runtime closes the update on ${edition ?? "default"}`).toBe("llamacpp_runtime");
      }
    });

    // CUDA/JetPack is laid down once, by the image or the first install.sh run.
    // Re-running `apt-get install nvidia-jetpack` on every update was minutes of
    // Jetson apt for a no-op at best, and an unasked-for JetPack change at worst.
    // The step is still dispatchable by hand; it is only off the update path.
    it("never re-installs JetPack on an update, on any edition", async () => {
      for (const edition of ["openclaw", "hermes", "dual", undefined]) {
        const ids = await stepIdsFor(edition);
        expect(ids, `nvidia_jetpack is off the update path on ${edition ?? "default"}`)
          .not.toContain("nvidia_jetpack");
      }
    });

    it("runs everything on dual — it has both harnesses", async () => {
      const ids = await stepIdsFor("dual");

      for (const id of [
        "openclaw_install",
        "openclaw_patch",
        "gateway_setup",
        "gateway_verify",
        "hermes_edition",
      ]) {
        expect(ids, `${id} applies on dual`).toContain(id);
      }
    });

    it("defaults to the openclaw list when no edition is recorded", async () => {
      const ids = await stepIdsFor();

      expect(ids).toContain("gateway_verify");
      expect(ids).not.toContain("hermes_edition");
    });

    it("refuses the OpenClaw-only update on hermes instead of failing on the gateway", async () => {
      const fresh = await loadUpdater("hermes");

      const result = fresh.startOpenclawUpdate();

      expect(result.started).toBe(false);
      expect(result.error).toMatch(/does not ship OpenClaw/i);
      // Nothing should have been kicked off.
      expect(fresh.getUpdateState().phase).toBe("idle");
    });

    it("still allows the OpenClaw-only update on dual", async () => {
      const fresh = await loadUpdater("dual");

      expect(fresh.startOpenclawUpdate().started).toBe(true);
      // Let the run end before the state is reset: one left going writes its
      // step results by index into whatever run the next test starts.
      await vi.waitFor(() => expect(fresh.getUpdateState().phase).not.toBe("running"), { timeout: 5_000 });
      fresh.resetUpdateState();
    });

    it("completes a hermes update and records it as completed", async () => {
      // The gateway is closed on this SKU — the old list could not get here.
      mockGatewayUp.mockResolvedValue(false);
      const fresh = await loadUpdater("hermes");

      // Resume past `restart` so the test doesn't have to drive the rebuild
      // hand-off, which never returns by design.
      mockGet.mockResolvedValue("previous-build-id");
      setupExecFileMock({
        // Specific keys first — the mock returns on the first key that matches,
        // and a bare "systemctl" would shadow this one.
        "show clawbox-root-update@rebuild_reboot.service": { stdout: "success\n", stderr: "" },
        ping: { stdout: "", stderr: "" },
        systemctl: { stdout: "", stderr: "" },
      });
      mockReadFile.mockImplementation(async (file) => {
        if (String(file).endsWith("BUILD_ID")) return "new-build-id";
        throw new Error("ENOENT");
      });

      expect(await fresh.checkContinuation()).toBe(true);
      await vi.waitFor(() => {
        expect(fresh.getUpdateState().phase).toBe("completed");
      });

      const state = fresh.getUpdateState();
      expect(state.steps.every((s) => s.status === "completed")).toBe(true);
      expect(mockSetMany).toHaveBeenCalledWith(
        expect.objectContaining({ update_completed: true }),
      );
    });
  });

  /**
   * TASK-737 — a customer box was dark for 25 hours after the OpenClaw
   * 2026.7.1 → 2026.8.1 core upgrade.
   *
   * 2026.8 does not migrate a 2026.7 config on load, it REFUSES it and exits
   * 78. Measured against 2026.8.1 on 2026-09-06, the gateway's LAST journal
   * line in that state is `Run "openclaw doctor --fix" to repair the config,
   * then retry.` — advice for the command the updater has just run and that
   * has just failed — and `getGatewayFailureDetail` hands exactly that line
   * back as the cause. The keys the core actually named are three lines
   * further up and were never reported at all.
   *
   * Two shapes pinned here:
   *   false success — a doctor that could not finish was swallowed whole, so
   *                   the single most useful fact about the update never
   *                   reached the owner.
   *   false lead    — the reported cause was advice that could not work,
   *                   which is how a config refusal reads as "the gateway is
   *                   not listening".
   */
  /**
   * The verify's `doctor --fix` on a box with gigabytes of agent databases.
   *
   * A flat 90 s stopped it on every ~3 GB box, so the repairs it makes in the
   * verify never landed there and every such update ended with "doctor --fix
   * did not complete". The doctor below behaves like node's `execFile` bound: it
   * needs time in proportion to the databases, and one given less is killed.
   */
  describe("a doctor sized to the agent databases", () => {
    const GiB = 1024 ** 3;
    // Slower than the verify's old flat bound allows for three of them.
    const DOCTOR_MS_PER_GIB = 45_000;
    const killedWarning = () => updater.getUpdateState().warnings?.find((w) => w.code === "openclaw-doctor-fix-failed");

    let doctorTimeouts: number[];

    /** Every answer as before, and a doctor that takes `bytes`' worth of time, or ends with `failure`. */
    function doctorTakesTimeFor(bytes: number, failure?: Error) {
      setupExecFileMock({
        "clawbox-run-root-step.sh post_update": { stdout: "", stderr: "" },
        ping: { stdout: "", stderr: "" },
        systemctl: { stdout: "", stderr: "" },
      });
      const answer = mockExecFile.getMockImplementation()!;
      doctorTimeouts = [];
      mockExecFile.mockImplementation(((cmd: string, args: string[], opts: { timeout?: number }, cb?: (err: Error | null, out: { stdout: string; stderr: string }) => void) => {
        if (!(args.includes("doctor") && args.includes("--fix"))) {
          return (answer as unknown as (...a: unknown[]) => unknown)(cmd, args, opts, cb);
        }
        const timeout = opts?.timeout ?? 0;
        doctorTimeouts.push(timeout);
        const needsMs = Math.ceil(bytes / GiB) * DOCTOR_MS_PER_GIB;
        // The gateway comes back once doctor has had its turn, however it ended.
        mockGatewayUp.mockResolvedValue(true);
        if (failure) {
          cb?.(failure, { stdout: "", stderr: "" });
        } else if (timeout > 0 && needsMs > timeout) {
          cb?.(Object.assign(new Error("Command failed: openclaw doctor --fix --yes --non-interactive"), {
            killed: true, signal: "SIGTERM", stdout: "Checking agent databases...\n", stderr: "",
          }), { stdout: "", stderr: "" });
        } else {
          cb?.(null, { stdout: "Doctor complete.\n", stderr: "" });
        }
        return undefined as unknown as ReturnType<typeof childProcess.execFile>;
      }) as unknown as typeof childProcess.execFile);
    }

    async function verifyOnBoxWith(bytes: number, failure?: Error) {
      vi.resetModules();
      mockOpenclawDatabaseBytes.mockResolvedValue(bytes);
      mockGet.mockResolvedValue(true);
      mockSet.mockResolvedValue();
      mockSetMany.mockResolvedValue();
      mockRebuiltBox();
      doctorTakesTimeFor(bytes, failure);
      // Down until doctor has run: the verify's recovery is what runs it.
      mockGatewayUp.mockResolvedValue(false);
      updater = await import("@/lib/updater");
      updater.resetUpdateState();
      expect(await updater.checkContinuation()).toBe(true);
      await vi.waitFor(() => expect(updater.getUpdateState().phase).not.toBe("running"));
    }

    afterEach(() => {
      mockOpenclawDatabaseBytes.mockResolvedValue(0);
    });

    it("lets doctor finish on a box with ~3 GB of agent databases", async () => {
      const logged = vi.spyOn(console, "log");
      await verifyOnBoxWith(3e9);

      // The bound is in the update's log, with the size it was scaled by.
      expect(logged.mock.calls.map((c) => String(c[0]))).toContain(
        "[Updater] openclaw doctor --fix: bound 450s for 2.79 GiB of OpenClaw databases",
      );
      logged.mockRestore();

      expect(doctorTimeouts.length).toBeGreaterThan(0);
      // Not cut off, so the update says nothing about it...
      expect(killedWarning()?.message).toBeUndefined();
      expect(updater.getUpdateState().phase).toBe("completed");
      // ...because its bound grew with the databases instead of the flat 90 s:
      // three started GiB at two minutes each on top.
      expect(Math.min(...doctorTimeouts)).toBeGreaterThan(90_000);
      expect(doctorTimeouts.every((t) => t === 450_000)).toBe(true);
      expect(updater.doctorFixTimeoutFor(3e9)).toBe(450_000);
      expect(mockOpenclawDatabaseBytes).toHaveBeenCalled();
    });

    it("keeps the old 90 s for a box with no databases to read", async () => {
      const logged = vi.spyOn(console, "log");
      await verifyOnBoxWith(0);

      expect(logged.mock.calls.map((c) => String(c[0]))).toContain(
        "[Updater] openclaw doctor --fix: bound 90s for 0.00 GiB of OpenClaw databases",
      );
      logged.mockRestore();
      expect(doctorTimeouts.length).toBeGreaterThan(0);
      expect(doctorTimeouts.every((t) => t === 90_000)).toBe(true);
      expect(killedWarning()).toBeUndefined();
    });

    it("still stops at the cap, and names the bound it was actually given", async () => {
      // Fifty GiB of databases: doctor would need over half an hour, and the
      // gateway is stopped for all of it — the cap is what keeps a verify sane.
      await verifyOnBoxWith(50 * GiB);

      expect(doctorTimeouts.every((t) => t === 1_200_000)).toBe(true);
      expect(killedWarning()?.message).toContain("it was still running after 1200s and was stopped");
      // A doctor that could not finish is a warning, not a failed update: the
      // restart and the port probe after it are the verdict.
      expect(updater.getUpdateState().phase).toBe("completed");
    });

    /** node's execFile rejection: the output rides on the error, its message names the command. */
    type DoctorEnd = { code?: number | null; killed?: boolean; signal?: string | null };
    const doctorEnded = (end: DoctorEnd, stdout = "", stderr = "") =>
      Object.assign(new Error(`Command failed: openclaw doctor --fix --yes --non-interactive\n${stderr}`), {
        code: null, killed: false, signal: null, ...end, stdout, stderr,
      });

    it.each([
      // node sets `killed` only for a kill it sent; a signal without it came
      // from elsewhere (the kernel's OOM killer while doctor reads every agent
      // database, a stray kill), and doctor's last line is progress, not a cause.
      ["a SIGKILL the updater did not send", doctorEnded({ signal: "SIGKILL" }, "Checking agent main…\n"),
        "it was killed by SIGKILL from outside the updater"],
      // Its own crash has the same shape, and reads the same.
      ["a crash", doctorEnded({ signal: "SIGSEGV" }, "Checking agent main…\n"),
        "it was killed by SIGSEGV from outside the updater"],
      ["the updater's own bound", doctorEnded({ killed: true, signal: "SIGTERM" }, "Checking agent main…\n"),
        "it was still running after 90s and was stopped"],
      ["a refusal",
        doctorEnded({ code: 1 }, "Checking agent main…\n", "Config invalid: gateway.port must be a number\n"),
        "Config invalid: gateway.port must be a number"],
      ["an exit with nothing said", doctorEnded({ code: 1 }), "it gave no reason"],
    ])("says why doctor did not complete after %s", async (_what, failure, reason) => {
      await verifyOnBoxWith(0, failure);
      expect(killedWarning()?.message).toBe("`openclaw doctor --fix` did not complete. "
        + `Config and session migrations it performs may still be pending: ${reason}`);
      expect(updater.getUpdateState().phase).toBe("completed");
    });
  });

  describe("a core the config no longer suits", () => {
    // The mock matches on `key.includes(k) || k.includes(cmd)`, and `cmd` is
    // whatever `findOpenclawBin()` resolved — the bare string `openclaw` on a
    // machine with no core installed, which is every CI runner. Keyed on the
    // argv SUFFIX so `openclaw config validate --json` cannot fall through to
    // the `openclaw doctor --fix` entry via `k.includes("openclaw")`, which is
    // what made these cases pass only on a developer PC that happened to have
    // the core installed.
    const DOCTOR = " doctor --fix";
    const VALIDATE = " config validate";

    /** `openclaw config validate --json` on a 2026.7-layout config. */
    const validateRefusal = Object.assign(new Error("Command failed: openclaw config validate --json"), {
      // The core's own shape, measured on 2026.8.1: the verdict is JSON on
      // stdout and the exit code is 1.
      stdout: JSON.stringify({
        error: { type: "cli_error", message: "OpenClaw config is invalid" },
        valid: false,
        path: "/home/clawbox/.openclaw/openclaw.json",
        issues: [
          { path: "agents.defaults", message: 'Unrecognized keys: "memorySearch", "imageGenerationModel"' },
          { path: "messages", message: 'Unrecognized key: "tts"' },
        ],
      }),
      stderr: "",
    });

    /** The gateway's own journal in that state — advice line last, on purpose. */
    const refusedJournal = [
      "Gateway failed to start: Invalid config at /home/clawbox/.openclaw/openclaw.json:",
      'openclaw.json:4 \u2014 agents.defaults: Unrecognized keys: "memorySearch", "imageGenerationModel"',
      'Run "openclaw doctor --fix" to repair, then retry.',
      'Run "openclaw doctor --fix" to repair the config, then retry.',
      "",
    ].join("\n");

    async function runContinuation() {
      vi.resetModules();
      mockGet.mockResolvedValue(true);
      mockSet.mockResolvedValue();
      mockSetMany.mockResolvedValue();
      mockRebuiltBox();
      mockGatewayUp.mockResolvedValue(false);
      updater = await import("@/lib/updater");
      updater.resetUpdateState();
      expect(await updater.checkContinuation()).toBe(true);
      await vi.waitFor(() => expect(updater.getUpdateState().phase).toBe("failed"));
      return updater.getUpdateState();
    }

    it("names the keys the core refused instead of repeating its own advice", async () => {
      setupExecFileMock({
        "clawbox-run-root-step.sh post_update": { stdout: "", stderr: "" },
        "/usr/bin/journalctl -u clawbox-gateway.service": { stdout: refusedJournal, stderr: "" },
        [DOCTOR]: Object.assign(new Error("Command failed: openclaw doctor --fix"), {
          stdout: "Legacy exec approvals exist at /home/clawbox/.openclaw/exec-approvals.json."
            + " Run `openclaw doctor --fix` before using exec approvals.\n",
          stderr: "",
        }),
        [VALIDATE]: validateRefusal,
        ping: { stdout: "", stderr: "" },
        systemctl: { stdout: "", stderr: "" },
        openclaw: { stdout: "1.0.0", stderr: "" },
      });

      const state = await runContinuation();

      expect(state.error).toContain('agents.defaults: Unrecognized keys: "memorySearch", "imageGenerationModel"');
      expect(state.error).toContain('messages: Unrecognized key: "tts"');
      // The line that is true and useless. Handing it back as the cause tells
      // the owner to run the command that has just failed.
      expect(state.error).not.toContain("to repair the config, then retry");
    });

    it("records that doctor could not finish rather than swallowing it", async () => {
      setupExecFileMock({
        "clawbox-run-root-step.sh post_update": { stdout: "", stderr: "" },
        "/usr/bin/journalctl -u clawbox-gateway.service": { stdout: refusedJournal, stderr: "" },
        [DOCTOR]: Object.assign(new Error("Command failed: openclaw doctor --fix"), {
          stdout: "Legacy exec approvals exist at /home/clawbox/.openclaw/exec-approvals.json."
            + " Run `openclaw doctor --fix` before using exec approvals.\n",
          stderr: "",
        }),
        [VALIDATE]: validateRefusal,
        ping: { stdout: "", stderr: "" },
        systemctl: { stdout: "", stderr: "" },
        openclaw: { stdout: "1.0.0", stderr: "" },
      });

      const state = await runContinuation();

      expect(state.warnings?.map((w) => w.code)).toContain("openclaw-doctor-fix-failed");
      // The warning exists to name the reason, so it must carry doctor's own
      // sentence and not node's `Command failed: <argv>`, which names the
      // command back at the owner and nothing else.
      const doctorWarning = state.warnings?.find((w) => w.code === "openclaw-doctor-fix-failed");
      expect(doctorWarning?.message).toContain("Legacy exec approvals exist at");
      expect(doctorWarning?.message).not.toContain("Command failed:");
    });

    it("names the approvals file and the step the owner can take, not the advice for the command it blocks", async () => {
      // TASK-754. The warning IS the Settings → System Update surface, and on
      // this box it repeated the core's own closing sentence — "Run `openclaw
      // doctor --fix` … before using exec approvals" — which is advice for the
      // command that is blocked. #754 removed exactly that sentence from the
      // subscription sign-in route; this is the same defect on the update path,
      // and the one manual step the boot repair leaves for the owner.
      setupExecFileMock({
        "clawbox-run-root-step.sh post_update": { stdout: "", stderr: "" },
        "/usr/bin/journalctl -u clawbox-gateway.service": { stdout: refusedJournal, stderr: "" },
        [DOCTOR]: Object.assign(new Error("Command failed: openclaw doctor --fix"), {
          stdout: "",
          stderr: "Legacy exec approvals exist at /home/clawbox/.openclaw/exec-approvals.json."
            + " Run `openclaw doctor --fix` with OPENCLAW_STATE_DIR set to /home/clawbox/.openclaw"
            + " before using exec approvals.\n",
        }),
        [VALIDATE]: validateRefusal,
        ping: { stdout: "", stderr: "" },
        systemctl: { stdout: "", stderr: "" },
        openclaw: { stdout: "1.0.0", stderr: "" },
      });

      const state = await runContinuation();

      const doctorWarning = state.warnings?.find((w) => w.code === "openclaw-doctor-fix-failed");
      // The file the owner has to move, taken from the core's own sentence so a
      // box with a non-standard state directory is named correctly.
      expect(doctorWarning?.message).toContain("/home/clawbox/.openclaw/exec-approvals.json");
      // …and what to do with it, which is his to do: nothing here may move a
      // file that holds approvals of his.
      expect(doctorWarning?.message).toContain("move it aside by hand");
      // NOT the core's advice for the command that is blocked.
      expect(doctorWarning?.message).not.toContain("before using exec approvals");
      expect(doctorWarning?.message).not.toContain("OPENCLAW_STATE_DIR");
    });

    it("keys the mock on argv that cannot collide with the binary's own path", () => {
      // NOT decoration. `setupExecFileMock` matches on
      // `key.includes(k) || k.includes(cmd)`, and `cmd` is whatever
      // `findOpenclawBin()` resolved: an absolute path on a machine with the
      // core installed, and the BARE string `openclaw` on one without — which
      // is every CI runner, and not the PC these cases were written on. A key
      // containing "openclaw" would then swallow the bare `cmd` and route
      // `config validate` to the doctor's fixture, so the case above would
      // pass here and fail in CI over a diagnosis that was never exercised.
      // Keys that never mention the binary cannot do that under either shape.
      expect(DOCTOR).not.toContain("openclaw");
      expect(VALIDATE).not.toContain("openclaw");
      expect("/usr/bin/openclaw config validate --json").toContain(VALIDATE);
      expect("openclaw config validate --json").toContain(VALIDATE);
      expect("/usr/bin/openclaw doctor --fix --yes --non-interactive").toContain(DOCTOR);
      expect("openclaw doctor --fix --yes --non-interactive").toContain(DOCTOR);
      expect("openclaw config validate --json").not.toContain(DOCTOR);
    });

    it("says nothing when the validator itself could not run", async () => {
      // A half-finished core install leaves a binary that exits non-zero on
      // everything. Reporting its stack as "OpenClaw refuses this device's
      // configuration" would be a false failure over a config that is fine.
      setupExecFileMock({
        "clawbox-run-root-step.sh post_update": { stdout: "", stderr: "" },
        "/usr/bin/journalctl -u clawbox-gateway.service": {
          stdout: "gateway crashed for an unrelated reason\n",
          stderr: "",
        },
        [DOCTOR]: new Error("Command failed: openclaw doctor --fix"),
        [VALIDATE]: Object.assign(new Error("Command failed"), {
          stdout: "",
          stderr: "node: bad option: --experimental-strip-types\n",
        }),
        ping: { stdout: "", stderr: "" },
        systemctl: { stdout: "", stderr: "" },
        openclaw: { stdout: "1.0.0", stderr: "" },
      });

      const state = await runContinuation();

      expect(state.error).not.toContain("refuses this device's configuration");
      expect(state.error).toContain("gateway crashed for an unrelated reason");
    });

    it("says nothing when the validator was refused for the core's own maintenance", async () => {
      // F4, 2026-10-15: while a gateway start or a doctor run holds the state,
      // the pinned core answers `config validate --json` with exit 1 and
      // `valid:false` on `<root>` — "read failed … undergoing offline
      // maintenance; retry when it finishes". That is about who holds the state,
      // not about the config, and is no verdict at all.
      setupExecFileMock({
        "clawbox-run-root-step.sh post_update": { stdout: "", stderr: "" },
        "/usr/bin/journalctl -u clawbox-gateway.service": {
          stdout: "gateway crashed for an unrelated reason\n",
          stderr: "",
        },
        [DOCTOR]: new Error("Command failed: openclaw doctor --fix"),
        [VALIDATE]: Object.assign(new Error("Command failed"), {
          stdout: JSON.stringify({
            ok: false,
            valid: false,
            issues: [{
              path: "<root>",
              message: "read failed at /home/clawbox/.openclaw/openclaw.json: Error: OpenClaw state at /home/clawbox/.openclaw/state/openclaw.sqlite is undergoing offline maintenance; retry when it finishes.",
            }],
          }),
          stderr: "",
        }),
        ping: { stdout: "", stderr: "" },
        systemctl: { stdout: "", stderr: "" },
        openclaw: { stdout: "1.0.0", stderr: "" },
      });

      const state = await runContinuation();

      expect(state.error).not.toContain("refuses this device's configuration");
      expect(state.error).not.toContain("offline maintenance");
      expect(state.error).toContain("gateway crashed for an unrelated reason");
    });

    it("bounds the validator with a signal that actually stops it", async () => {
      // TASK-741, the TypeScript half of the same fix as the boot script's
      // `timeout -k 5 60`. Node's `execFile` sends `killSignal` ONCE at the
      // deadline and never escalates, so the default SIGTERM leaves a validator
      // that ignores it running with nothing to stop it — and this call is on
      // the recovery path of an update that has already failed, where the
      // 60 s bound is the only thing between the owner and a hung step.
      //
      // Safe for THIS call and not for its neighbour: `config validate` writes
      // nothing, while a SIGKILL mid-`doctor --fix` is what leaves an
      // `exec-approvals.json.doctor-importing` claim behind and blocks every
      // later doctor. Both halves are asserted, because the second is the one a
      // future tidy-up would "fix" by making them consistent.
      setupExecFileMock({
        "clawbox-run-root-step.sh post_update": { stdout: "", stderr: "" },
        "/usr/bin/journalctl -u clawbox-gateway.service": {
          stdout: "gateway crashed for an unrelated reason\n",
          stderr: "",
        },
        [DOCTOR]: new Error("Command failed: openclaw doctor --fix"),
        [VALIDATE]: { stdout: JSON.stringify({ valid: true, warnings: [] }), stderr: "" },
        ping: { stdout: "", stderr: "" },
        systemctl: { stdout: "", stderr: "" },
        openclaw: { stdout: "1.0.0", stderr: "" },
      });

      await runContinuation();

      const optionsFor = (needle: string) => mockExecFile.mock.calls
        .filter(([cmd, args]) => `${cmd} ${(args as string[]).join(" ")}`.includes(needle))
        .map(([, , options]) => options as { timeout?: number; killSignal?: string });

      const validate = optionsFor(VALIDATE);
      expect(validate.length).toBeGreaterThan(0);
      expect(validate.every((o) => o.killSignal === "SIGKILL")).toBe(true);
      expect(validate.every((o) => o.timeout === 60_000)).toBe(true);

      const doctor = optionsFor(DOCTOR);
      expect(doctor.length).toBeGreaterThan(0);
      expect(doctor.every((o) => o.killSignal === undefined)).toBe(true);
    });

    it("declares ClawBox the gateway's supervisor to the doctor child", async () => {
      // The refusal that made `openclaw-doctor-fix-failed` fire on EVERY beta
      // update of a box whose gateway is the ClawBox SYSTEM unit: doctor would
      // not enter maintenance because it could not confirm who owns that unit,
      // so no update ever applied a doctor migration. Both variables measured
      // against OpenClaw 2026.9.3 on 2026-09-16.
      setupExecFileMock({
        "clawbox-run-root-step.sh post_update": { stdout: "", stderr: "" },
        "/usr/bin/journalctl -u clawbox-gateway.service": {
          stdout: "gateway crashed for an unrelated reason\n",
          stderr: "",
        },
        [DOCTOR]: { stdout: "Doctor complete.", stderr: "" },
        [VALIDATE]: { stdout: JSON.stringify({ valid: true, warnings: [] }), stderr: "" },
        ping: { stdout: "", stderr: "" },
        systemctl: { stdout: "", stderr: "" },
        openclaw: { stdout: "1.0.0", stderr: "" },
      });

      await runContinuation();

      type ChildEnv = Record<string, string | undefined>;
      const envFor = (needle: string): ChildEnv[] => mockExecFile.mock.calls
        .filter(([cmd, args]) => `${cmd} ${(args as string[]).join(" ")}`.includes(needle))
        .map(([, , options]) => (options as { env?: ChildEnv }).env ?? {});

      const doctor = envFor(DOCTOR);
      expect(doctor.length).toBeGreaterThan(0);
      expect(doctor.every((e) => e.OPENCLAW_SUPERVISOR_MODE === "external")).toBe(true);
      expect(doctor.every((e) => e.OPENCLAW_SERVICE_REPAIR_POLICY === "external")).toBe(true);
      // It still gets the tree the plain child environment pins.
      expect(doctor.every((e) => typeof e.OPENCLAW_CONFIG_PATH === "string")).toBe(true);
    });

    it("declares it to the doctor ONLY, never to the other core commands", async () => {
      // `OPENCLAW_SUPERVISOR_MODE=external` also disables the core's own
      // self-update and refuses every `openclaw gateway` mutation. Harmless for
      // a doctor that mutates no service; a trap for the next command that
      // reached for a shared helper — which is why this is a wrapper and not a
      // line inside `openclawChildEnv`.
      setupExecFileMock({
        "clawbox-run-root-step.sh post_update": { stdout: "", stderr: "" },
        "/usr/bin/journalctl -u clawbox-gateway.service": {
          stdout: "gateway crashed for an unrelated reason\n",
          stderr: "",
        },
        [DOCTOR]: new Error("Command failed: openclaw doctor --fix"),
        [VALIDATE]: { stdout: JSON.stringify({ valid: true, warnings: [] }), stderr: "" },
        ping: { stdout: "", stderr: "" },
        systemctl: { stdout: "", stderr: "" },
        openclaw: { stdout: "1.0.0", stderr: "" },
      });

      await runContinuation();

      type ChildEnv = Record<string, string | undefined>;
      const validate: ChildEnv[] = mockExecFile.mock.calls
        .filter(([cmd, args]) => `${cmd} ${(args as string[]).join(" ")}`.includes(VALIDATE))
        .map(([, , options]) => (options as { env?: ChildEnv }).env ?? {});

      expect(validate.length).toBeGreaterThan(0);
      expect(validate.every((e) => e.OPENCLAW_SUPERVISOR_MODE === undefined)).toBe(true);
      expect(validate.every((e) => e.OPENCLAW_SERVICE_REPAIR_POLICY === undefined)).toBe(true);
    });

    it("names the device update when doctor still refuses over service ownership", async () => {
      // An older core that has no such setting is the only way to reach this
      // now. The core's own advice — "stop it through its service owner" — is
      // for a thing this updater had ALREADY done inside `withGatewayQuiesced`,
      // so repeating it sends the owner round the same loop the fix ends.
      setupExecFileMock({
        "clawbox-run-root-step.sh post_update": { stdout: "", stderr: "" },
        "/usr/bin/journalctl -u clawbox-gateway.service": { stdout: refusedJournal, stderr: "" },
        [DOCTOR]: Object.assign(new Error("Command failed: openclaw doctor --fix"), {
          stdout: "",
          stderr: "Doctor could not enter maintenance. Error: Gateway service ownership or shutdown"
            + " could not be verified. Run `openclaw gateway status --deep` and stop it through its"
            + " service owner before retrying.\n",
        }),
        [VALIDATE]: validateRefusal,
        ping: { stdout: "", stderr: "" },
        systemctl: { stdout: "", stderr: "" },
        openclaw: { stdout: "1.0.0", stderr: "" },
      });

      const state = await runContinuation();

      const doctorWarning = state.warnings?.find((w) => w.code === "openclaw-doctor-fix-failed");
      expect(doctorWarning?.message).toContain("could not confirm that ClawBox manages the gateway service");
      expect(doctorWarning?.message).toContain("install the latest device update");
      expect(doctorWarning?.message).not.toContain("stop it through its service owner");
      expect(doctorWarning?.message).not.toContain("Command failed:");
    });

    it("still blames the journal when the core ACCEPTS the config", async () => {
      // The load-bearing half: doctor exiting non-zero is not by itself proof
      // of anything — it is what a doctor that lost a lock to a LIVE gateway
      // does — so a config the core accepts must leave the existing diagnosis
      // exactly as it was.
      setupExecFileMock({
        "clawbox-run-root-step.sh post_update": { stdout: "", stderr: "" },
        "/usr/bin/journalctl -u clawbox-gateway.service": {
          stdout: "gateway crashed for an unrelated reason\n",
          stderr: "",
        },
        [DOCTOR]: new Error("Command failed: openclaw doctor --fix"),
        [VALIDATE]: { stdout: JSON.stringify({ valid: true, warnings: [] }), stderr: "" },
        ping: { stdout: "", stderr: "" },
        systemctl: { stdout: "", stderr: "" },
        openclaw: { stdout: "1.0.0", stderr: "" },
      });

      const state = await runContinuation();

      expect(state.error).toContain("OpenClaw gateway is not listening on port 18789");
      expect(state.error).toContain("gateway crashed for an unrelated reason");
      expect(state.error).not.toContain("refuses this device's configuration");
    });
  });

  /**
   * TASK-738 — link 3 of the same customer incident.
   *
   * The 2026.7 config carried eleven plugin entries the 2026.8 core no longer
   * bundles and that were never installed on their own. The gateway prints
   * `OpenClaw plugin verification failed; refusing to report the gateway
   * ready.` followed by one `Plugin "<id>" requires capability consent` line
   * each, and exits 1 — so links 1 and 2 could be repaired and the box was
   * still dark.
   *
   * The refusal names them, but as a CONSENT question, and consent is not what
   * is missing: the package is not on the box at all, so `plugins enable`
   * answers "Plugin not found". `openclaw config validate --json` is the core's
   * own answer to which of them that is, measured on 2026.8.1 (2026-09-06,
   * throwaway OPENCLAW_HOME):
   *
   *   {"valid":true,"path":"…","warnings":[{"path":"plugins.entries.byteplus",
   *    "message":"plugin not installed: byteplus — install the official
   *    external plugin with: openclaw plugins install @openclaw/byteplus-provider"}]}
   *
   * Note `valid: true` and exit 0 — this is a WARNING, not a refusal — and note
   * that the core emits one for an entry that is already `enabled: false` too,
   * which is why the disabled entry below must be left exactly alone.
   */
  describe("plugin entries the installed core no longer bundles", () => {
    const VALIDATE = " config validate";
    const CONFIG_SET = " config set";

    /** The core's own words, as measured. */
    function notInstalledWarning(id: string) {
      return {
        path: `plugins.entries.${id}`,
        message: `plugin not installed: ${id} — install the official external plugin`
          + ` with: openclaw plugins install @openclaw/${id}-provider`,
      };
    }

    /**
     * The gateway's own journal in that state, in the incident's order.
     *
     * All THREE entries are named, including the one the owner has switched
     * off: the refusal is the whole boot's journal and can carry a line from a
     * start before he did it, so "the journal named it" must not be what makes
     * a `leave it alone` assertion pass.
     */
    const refusedJournal = [
      "OpenClaw plugin verification failed; refusing to report the gateway ready.",
      'Plugin "byteplus" requires capability consent',
      'Plugin "vydra" requires capability consent',
      'Plugin "xiaomi" requires capability consent',
      "",
    ].join("\n");

    /** Every `config set` argv the repo's writer issued, batched or single. */
    function configSetWrites(): string[] {
      const written: string[] = [];
      for (const call of mockSpawn.mock.calls) {
        const args = call[1];
        if (!Array.isArray(args) || args[0] !== "config" || args[1] !== "set") continue;
        if (args[2] === "--batch-json") {
          for (const entry of JSON.parse(String(args[3])) as { path: string; value: unknown }[]) {
            if (entry.value === false) written.push(entry.path);
          }
          continue;
        }
        if (String(args[3]) === "false") written.push(String(args[2]));
      }
      return written;
    }

    /** True once the core's own writer has switched this entry off. */
    function disableRan(id: string): boolean {
      return configSetWrites().includes(`plugins.entries["${id}"].enabled`);
    }

    /**
     * A box whose openclaw.json carries the entries — and which reflects the
     * disable, the way the core's `config set` does. Reading it back is how
     * the repair proves the write landed, so a fixture frozen before the write
     * would make a correct fix look like a failed one.
     *
     * `byteplus` carries NO `enabled` key, which is the shape a provider-config
     * flow writes and the shape the installed 2026.8.1 core treats as ACTIVE:
     * its activation decision short-circuits only on an explicit `false`. A
     * fixture that wrote `enabled: true` for every entry would let a repair
     * that skips this shape pass while the box it is written for stays dark.
     */
    function mockBoxWithEntries(): void {
      mockReadFile.mockImplementation(async (file) => {
        const name = String(file);
        if (name.endsWith("BUILD_ID")) return "rebuilt-build-id\n";
        if (name.endsWith("openclaw.json")) {
          return JSON.stringify({
            plugins: {
              entries: {
                byteplus: disableRan("byteplus") ? { enabled: false } : { config: { region: "eu" } },
                vydra: { enabled: !disableRan("vydra") },
                // The owner's own answer, already given. The core warns about
                // it all the same, and the journal above still names it.
                xiaomi: { enabled: false },
              },
            },
          });
        }
        throw new Error("ENOENT");
      });
    }

    /** The second half of an update, run to its terminal phase. */
    async function runContinuation() {
      vi.resetModules();
      mockGet.mockResolvedValue(true);
      mockSet.mockResolvedValue();
      mockSetMany.mockResolvedValue();
      mockBoxWithEntries();
      mockSpawn.mockImplementation(fakeChild as unknown as typeof childProcess.spawn);
      // The gateway comes back exactly when the blocking entries are off —
      // which is the claim under test, not a convenience.
      mockGatewayUp.mockImplementation(async () => disableRan("byteplus") && disableRan("vydra"));
      updater = await import("@/lib/updater");
      updater.resetUpdateState();
      expect(await updater.checkContinuation()).toBe(true);
      await vi.waitFor(() => expect(["completed", "failed"]).toContain(updater.getUpdateState().phase));
      return updater.getUpdateState();
    }

    /** A box whose gateway refuses readiness, and a core that says why. */
    function setupBox(warnings: { path: string; message: string }[]): void {
      setupExecFileMock({
        "clawbox-run-root-step.sh post_update": { stdout: "", stderr: "" },
        "/usr/bin/journalctl -u clawbox-gateway.service": { stdout: refusedJournal, stderr: "" },
        [VALIDATE]: { stdout: JSON.stringify({ valid: true, path: "/home/clawbox/.openclaw/openclaw.json", warnings }), stderr: "" },
        [CONFIG_SET]: { stdout: "", stderr: "" },
        ping: { stdout: "", stderr: "" },
        systemctl: { stdout: "", stderr: "" },
        openclaw: { stdout: "1.0.0", stderr: "" },
      });
    }

    it("switches off the entries the core says were never installed, and the gateway comes back", async () => {
      setupBox([notInstalledWarning("byteplus"), notInstalledWarning("vydra"), notInstalledWarning("xiaomi")]);

      const state = await runContinuation();

      // `byteplus` has no `enabled` key at all and is switched off all the
      // same: the core calls such an entry active, and it is blocking.
      expect(disableRan("byteplus")).toBe(true);
      expect(disableRan("vydra")).toBe(true);
      // The owner switched this one off himself — and the journal names it
      // exactly like the other two, so only the config read can spare it.
      expect(disableRan("xiaomi")).toBe(false);
      // And the owner is told, on a row he can press: the core named the
      // package, so the Retry can install it for him if he wants it back.
      // TWO writes per entry, and that is the point: the first goes down
      // BEFORE the switch-off, so a marker write that fails afterwards cannot
      // leave a plugin switched off with nothing on screen — a state the next
      // pass could not tell from one the owner switched off himself.
      const marked = mockRecordPluginRepair.mock.calls.map(([row]) => row);
      const settled = new Map(marked.map((row) => [row.id, row]));
      expect([...settled.keys()].sort()).toEqual(["byteplus", "vydra"]);
      expect(marked.filter((row) => row.id === "byteplus").map((row) => row.disabled))
        .toEqual([false, true]);
      expect([...settled.values()].every((row) => row.stage === "not-installed" && row.disabled === true))
        .toBe(true);
      expect(settled.get("byteplus")?.spec).toBe("@openclaw/byteplus-provider");
      expect(state.phase).toBe("completed");
    });

    it("writes every stranded entry in ONE CLI call, not one each", async () => {
      // This runs inside `withGatewayQuiesced`, with the gateway masked and
      // stopped, so every CLI cold start here is downtime the owner is paying
      // for — eleven of them on the incident box. The repo's batch writer is
      // also the one that retries the config-mutation conflict that issuing
      // them back to back provokes.
      setupBox([notInstalledWarning("byteplus"), notInstalledWarning("vydra")]);

      await runContinuation();

      const batches = mockSpawn.mock.calls.filter(([, args]) =>
        Array.isArray(args) && args[0] === "config" && args[1] === "set");
      expect(batches).toHaveLength(1);
      expect(batches[0][1][2]).toBe("--batch-json");
    });

    it("says the write did not land when the config cannot be read back", async () => {
      // False-success class, and the polarity is easy to get wrong: "the entry
      // does not read as enabled" is also what an unreadable config answers.
      // A row claiming `disabled: true` over an entry still on would tell the
      // owner the box was repaired and teach the next repair that ClawBox owns
      // an `enabled: false` it never wrote.
      setupBox([notInstalledWarning("byteplus")]);
      vi.resetModules();
      mockGet.mockResolvedValue(true);
      mockSet.mockResolvedValue();
      mockSetMany.mockResolvedValue();
      mockSpawn.mockImplementation(fakeChild as unknown as typeof childProcess.spawn);
      mockReadFile.mockImplementation(async (file) => {
        if (String(file).endsWith("BUILD_ID")) return "rebuilt-build-id\n";
        throw new Error("EACCES");
      });
      mockGatewayUp.mockResolvedValue(false);
      updater = await import("@/lib/updater");
      updater.resetUpdateState();
      expect(await updater.checkContinuation()).toBe(true);
      await vi.waitFor(() => expect(updater.getUpdateState().phase).toBe("failed"));

      // One entry, and every row written for it says the switch-off did not
      // land — including the one filed before it was attempted.
      const marked = mockRecordPluginRepair.mock.calls.map(([row]) => row);
      expect(new Set(marked.map((row) => row.id))).toEqual(new Set(["byteplus"]));
      expect(marked.every((row) => row.disabled === false)).toBe(true);
    });

    it("files no spec it cannot resolve, rather than a Retry that cannot work", async () => {
      // The spec is captured with `\S+` out of an English sentence, so a core
      // that reworded the line — a trailing backtick, a full stop, a closing
      // quote — would hand the Retry an argv the registry cannot resolve and
      // the owner a 502 on a button that can never succeed. The row still goes
      // up with the core's own sentence on it; the Retry answers `no_spec`.
      setupBox([{
        path: "plugins.entries.byteplus",
        message: "plugin not installed: byteplus — install the official external plugin"
          + " with: `openclaw plugins install @openclaw/byteplus-provider`.",
      }]);

      await runContinuation();

      const marked = mockRecordPluginRepair.mock.calls.map(([row]) => row);
      expect(marked.every((row) => row.spec === "")).toBe(true);
      // …and the entry is still switched off: the box comes back either way.
      expect(disableRan("byteplus")).toBe(true);
    });

    it("acts on nothing a KILLED validator had buffered", async () => {
      // TASK-741. The bound above now sends SIGKILL, and a killed child never
      // reached the exit code that carries the core's verdict — so whatever it
      // had already written to stdout is not an answer, however well-formed.
      // This reader takes `warnings[]` from the payload whatever the exit was,
      // and would switch the owner's plugin entries off on a buffer.
      setupBox([notInstalledWarning("byteplus")]);
      const buffered = Object.assign(new Error("Command failed: openclaw config validate --json"), {
        killed: true,
        signal: "SIGKILL",
        stdout: JSON.stringify({ valid: true, warnings: [notInstalledWarning("byteplus")] }),
        stderr: "",
      });
      setupExecFileMock({
        "clawbox-run-root-step.sh post_update": { stdout: "", stderr: "" },
        "/usr/bin/journalctl -u clawbox-gateway.service": { stdout: refusedJournal, stderr: "" },
        [VALIDATE]: buffered,
        [CONFIG_SET]: { stdout: "", stderr: "" },
        ping: { stdout: "", stderr: "" },
        systemctl: { stdout: "", stderr: "" },
        openclaw: { stdout: "1.0.0", stderr: "" },
      });

      const state = await runContinuation();

      expect(disableRan("byteplus")).toBe(false);
      expect(mockRecordPluginRepair).not.toHaveBeenCalled();
      // …and the box is still reported dead, honestly, on the journal's own
      // words rather than on a verdict nobody gave. Asserted POSITIVELY: an
      // absence alone would go on passing if the diagnosis degraded to a bare
      // "not listening" with the journal's reason dropped too.
      expect(state.phase).toBe("failed");
      expect(state.error).toContain("OpenClaw gateway is not listening on port 18789");
      expect(state.error).toContain('Plugin "xiaomi" requires capability consent');
      expect(state.error).not.toContain("refuses this device's configuration");
    });

    it("acts on nothing a validator that OVERFLOWED its buffer had written", async () => {
      // The sibling of the case above, and the one the two-flag test missed.
      // Node kills a child whose stdout passes `maxBuffer` and rejects with
      // `code: "ERR_CHILD_PROCESS_STDIO_MAXBUFFER"` — with `killed` and
      // `signal` both `undefined` (measured), so the guard above did not fire
      // and the TRUNCATED buffer went to the parser. The cut is not always
      // unparseable: a payload sliced between its first `{` and its last `}`
      // can still be valid JSON carrying half a verdict, and this reader takes
      // `warnings[]` off it whatever the exit was.
      setupBox([notInstalledWarning("byteplus")]);
      const overflowed = Object.assign(new Error("stdout maxBuffer length exceeded"), {
        code: "ERR_CHILD_PROCESS_STDIO_MAXBUFFER",
        killed: undefined,
        signal: undefined,
        stdout: JSON.stringify({ valid: true, warnings: [notInstalledWarning("byteplus")] }),
        stderr: "",
      });
      setupExecFileMock({
        "clawbox-run-root-step.sh post_update": { stdout: "", stderr: "" },
        "/usr/bin/journalctl -u clawbox-gateway.service": { stdout: refusedJournal, stderr: "" },
        [VALIDATE]: overflowed,
        [CONFIG_SET]: { stdout: "", stderr: "" },
        ping: { stdout: "", stderr: "" },
        systemctl: { stdout: "", stderr: "" },
        openclaw: { stdout: "1.0.0", stderr: "" },
      });

      const state = await runContinuation();

      expect(disableRan("byteplus")).toBe(false);
      expect(mockRecordPluginRepair).not.toHaveBeenCalled();
      // Positively, like its sibling: the box is still reported dead on the
      // journal's own words rather than on a verdict nobody finished giving.
      expect(state.phase).toBe("failed");
      expect(state.error).toContain("OpenClaw gateway is not listening on port 18789");
      expect(state.error).not.toContain("refuses this device's configuration");
    });

    it("leaves a plugin the core does not call not-installed to its owner", async () => {
      // A genuinely installed plugin whose reviewed surface is stale is a
      // consent question, and consenting for a plugin ClawBox did not install
      // is what the managed whitelist exists to prevent.
      setupBox([]);

      const state = await runContinuation();

      expect(disableRan("byteplus")).toBe(false);
      expect(mockRecordPluginRepair).not.toHaveBeenCalled();
      expect(state.phase).toBe("failed");
      expect(state.error).toContain("requires capability consent");
    });
  });
});

/**
 * The About screen used to report an OpenClaw version on every SKU. On the
 * Hermes edition there IS no OpenClaw — the harness is not installed — so the
 * row could only read "not installed": a line about software the device was
 * never meant to have, and nothing at all about the agent it actually runs.
 *
 * getVersionInfo() therefore reports the harness the device really has, and
 * must do it without ever spawning a hermes binary on an openclaw box.
 */
describe("getVersionInfo harness reporting", () => {
  const HERMES_BANNER =
    "Hermes Agent v0.21.1 (2026.9.7) · upstream ead7e91d · local 2237be35 (+32678 carried commits)\n" +
    "Install directory: /home/clawbox/.hermes/hermes-agent";

  beforeEach(() => {
    vi.clearAllMocks();
    mockReadFile.mockRejectedValue(new Error("ENOENT"));
    mockGet.mockResolvedValue(undefined);
    setupExecMock({ "ls-remote": { stdout: "abc123\trefs/tags/v1.0.0\n", stderr: "" } });
    setupExecFileMock({ openclaw: { stdout: "1.0.0", stderr: "" } });
    mockRunHermesCli.mockResolvedValue({ code: 0, stdout: HERMES_BANNER, stderr: "" });
  });

  afterEach(() => {
    delete process.env.CLAWBOX_EDITION;
  });

  async function versionsFor(edition: string) {
    vi.resetModules();
    process.env.CLAWBOX_EDITION = edition;
    const fresh = await import("@/lib/updater");
    return fresh.getVersionInfo();
  }

  it("reports the Hermes agent version on the hermes edition", async () => {
    const info = await versionsFor("hermes");

    expect(info.edition).toBe("hermes");
    expect(info.hermes?.current).toBe("v0.21.1");
    // TASK-613: and it asks for the banner WITHOUT the agent's passive update
    // check. `--version` is the only hermes call that runs one, and on a
    // six-hourly cache miss that check does a `git fetch` plus a GitHub
    // compare inside the 10 s this probe allows for the whole call — after
    // which the About screen reports no Hermes version at all.
    expect(mockRunHermesCli).toHaveBeenCalledWith(
      ["--version"],
      expect.objectContaining({ silenceUpdateCheck: true }),
    );
  });

  it("never spawns hermes on the openclaw edition, and reports no hermes field", async () => {
    const info = await versionsFor("openclaw");

    expect(info.edition).toBe("openclaw");
    expect(info.hermes).toBeUndefined();
    expect(mockRunHermesCli).not.toHaveBeenCalled();
    // OpenClaw itself is unchanged — this SKU's About row still has a version.
    expect(info.openclaw.current).toBe("1.0.0");
  });

  it("reports both harnesses on dual", async () => {
    const info = await versionsFor("dual");

    expect(info.edition).toBe("dual");
    expect(info.openclaw.current).toBe("1.0.0");
    expect(info.hermes?.current).toBe("v0.21.1");
  });

  it("reports a null hermes version rather than failing when the CLI is missing", async () => {
    mockRunHermesCli.mockRejectedValue(new Error("Hermes is not installed on this device"));

    const info = await versionsFor("hermes");

    // The field is still present (the SKU has a Hermes) but has no version,
    // and the ClawBox half of the payload is unaffected.
    expect(info.hermes).toEqual({ current: null, target: null, updateAvailable: false });
    expect(info.clawbox.current).toBeTruthy();
  });

  it("reports a null hermes version when the CLI exits non-zero", async () => {
    mockRunHermesCli.mockResolvedValue({ code: 1, stdout: "", stderr: "boom" });

    const info = await versionsFor("hermes");

    expect(info.hermes?.current).toBeNull();
  });

  it("offers no Hermes update — ClawBox does not pin the agent", async () => {
    const info = await versionsFor("hermes");

    expect(info.hermes?.target).toBeNull();
    expect(info.hermes?.updateAvailable).toBe(false);
  });

  it("probes hermes once per cache window, not once per caller", async () => {
    vi.resetModules();
    process.env.CLAWBOX_EDITION = "hermes";
    const fresh = await import("@/lib/updater");

    await fresh.getVersionInfo();
    await fresh.getVersionInfo();
    await fresh.getVersionInfo();

    expect(mockRunHermesCli).toHaveBeenCalledTimes(1);
  });
});

/**
 * The update and the "Update available" check must agree on which OpenClaw is
 * in scope.
 *
 * A Hermes box that a Settings → Harness swap had made out of an OpenClaw box
 * still carried the old core on its disk. The full update rightly left that
 * core alone (`openclaw_install` does not apply on the Hermes edition), but
 * getVersionInfo read the core's package.json, compared it with the pin, and
 * every desktop start offered "OpenClaw 2026.10.7 → 2026.10.9" — an update the
 * updater never performs, so the card came back after every update.
 *
 * On `dual` the opposite holds, whichever harness is answering: both are the
 * box's, the full update keeps both at their pins, and a later switch back must
 * never land on a stale, un-doctored core. The updater reads no active
 * harness at all — the store says Hermes in every case below unless a case
 * says otherwise, so that if anything here ever started to, these cases would
 * see a Hermes-active box.
 */
describe("OpenClaw update scope: offered exactly where the full update installs it", () => {
  const STALE = "2026.10.7";
  const PIN = "2026.10.9";
  const STALE_BANNER = `OpenClaw ${STALE} (aaaaaaa)`;

  beforeEach(() => {
    vi.clearAllMocks();
    // The pin, and a stale core on disk — readable both ways getVersionInfo
    // could ask it: the CLI, and the package.json beside it.
    mockReadFile.mockImplementation(async (file) => {
      const f = String(file);
      if (f.endsWith("/config/openclaw-target.txt")) return `${PIN}\n`;
      if (f.endsWith("/node_modules/openclaw/package.json")) return JSON.stringify({ name: "openclaw", version: STALE });
      throw new Error("ENOENT");
    });
    mockGet.mockImplementation(async (key: string) => (key === "active_harness" ? "hermes" : undefined));
    setupExecMock({ "ls-remote": { stdout: "abc123\trefs/tags/v1.0.0\n", stderr: "" } });
    setupExecFileMock({ openclaw: { stdout: STALE_BANNER, stderr: "" } });
    mockRunHermesCli.mockResolvedValue({ code: 0, stdout: "Hermes Agent v0.21.1 (2026.9.7)", stderr: "" });
  });

  afterEach(() => {
    delete process.env.CLAWBOX_EDITION;
    vi.unstubAllEnvs();
  });

  /** The step list a full update would run, and what the desktop is told, on one box. */
  async function boxFor(edition: string) {
    vi.resetModules();
    process.env.CLAWBOX_EDITION = edition;
    const fresh = await import("@/lib/updater");
    fresh.resetUpdateState();
    const steps = fresh.getUpdateState().steps.map((s) => s.id);
    return { steps, info: await fresh.getVersionInfo() };
  }

  it("dual with Hermes active: the full update installs the pinned OpenClaw, and the stale core is offered for it", async () => {
    const { steps, info } = await boxFor("dual");

    for (const id of ["openclaw_install", "openclaw_patch", "gateway_setup", "post_update", "hermes_edition", "gateway_verify"]) {
      expect(steps, `${id} runs on a dual box while Hermes is active`).toContain(id);
    }
    expect(info.openclaw).toEqual({ current: STALE_BANNER, target: PIN, updateAvailable: true });
  });

  it.each(["2026.10.16", "2026.10.9-1", "2026.11.1", PIN])("offers no OpenClaw update to a core at or ahead of the pin (%s)", async (installed) => {
    const banner = `OpenClaw ${installed} (aaaaaaa)`;
    setupExecFileMock({ openclaw: { stdout: banner, stderr: "" } });

    const { info } = await boxFor("dual");

    expect(info.openclaw).toEqual({ current: banner, target: null, updateAvailable: false });
    // TASK-4205: and a newer one is said to be kept, over the version ClawBox tested.
    expect(info.openclawKept).toEqual(installed === PIN ? undefined : { installed, tested: PIN });
  });

  it("says the newer core is kept when its version answer starts with a note", async () => {
    setupExecFileMock({ openclaw: { stdout: "Config note: read only\nOpenClaw 2026.11.1 (aaaaaaa)", stderr: "" } });
    expect((await boxFor("openclaw")).info.openclawKept).toEqual({ installed: "2026.11.1", tested: PIN });
  });

  it.each([STALE, "2026.11.1-beta.1", "nightly"])("says nothing is kept over a core not provably newer (%s)", async (installed) => {
    setupExecFileMock({ openclaw: { stdout: `OpenClaw ${installed} (aaaaaaa)`, stderr: "" } });
    expect((await boxFor("openclaw")).info).not.toHaveProperty("openclawKept");
  });

  it.each([
    ["has caught up with the core", "2026.11.1", "", undefined],
    ["is still behind it", "2026.10.20", "", { installed: "2026.11.1", tested: "2026.10.20" }],
    // OPENCLAW_PIN_VERSION is what the update would install, whatever the branch pins.
    ["is behind it, but the pin override is the core", "2026.10.20", "2026.11.1", undefined],
    ["is behind it, but the pin override is ahead", "2026.10.20", "2026.12.1", undefined],
    ["is ahead of it, but the pin override is behind", "2026.12.1", "2026.10.20", { installed: "2026.11.1", tested: "2026.10.20" }],
  ])("judges the core by the pin of the update that waits, when that one %s", async (_what, waiting, envPin, kept) => {
    vi.stubEnv("OPENCLAW_PIN_VERSION", envPin);
    const base = mockReadFile.getMockImplementation()!;
    mockReadFile.mockImplementation(async (file, ...rest) => (String(file).endsWith("/.update-branch") ? "beta\n" : base(file, ...rest)) as never);
    setupExecMock({
      "rev-parse HEAD": { stdout: `${"1".repeat(40)}\n`, stderr: "" },
      "rev-parse origin/beta": { stdout: `${"2".repeat(40)}\n`, stderr: "" },
    });
    setupExecFileMock({
      // First: without an installed OpenClaw the command is a bare `openclaw`, which the other key contains.
      "openclaw --version": { stdout: "OpenClaw 2026.11.1 (aaaaaaa)", stderr: "" },
      ":config/openclaw-target.txt": { stdout: `${waiting}\n`, stderr: "" },
    });
    expect((await boxFor("openclaw")).info.openclawKept).toEqual(kept);
  });

  it("dual with OpenClaw active: Hermes is kept current too", async () => {
    mockGet.mockImplementation(async (key: string) => (key === "active_harness" ? "openclaw" : undefined));

    const { steps, info } = await boxFor("dual");

    // post_update re-checks the Hermes pin (step_hermes_install, which applies on
    // dual), and hermes_edition re-provisions it after the rebuild.
    expect(steps).toContain("post_update");
    expect(steps).toContain("hermes_edition");
    expect(steps.indexOf("hermes_edition")).toBeGreaterThan(steps.indexOf("post_update"));
    expect(info.hermes?.current).toBe("v0.21.1");
    // And the answer about OpenClaw is the same one the Hermes-active box got.
    expect(steps).toContain("openclaw_install");
    expect(info.openclaw).toEqual({ current: STALE_BANNER, target: PIN, updateAvailable: true });
  });

  it("answers for the edition the box is now, not the one it was swapped from", async () => {
    // The swap re-bakes the lock under a web server that keeps running, and a
    // reachable check is cached for 30 minutes: the pre-swap payload, OpenClaw
    // offer and all, must not be what the reloaded desktop is told.
    const { info: before } = await boxFor("openclaw");
    expect(before.openclaw.updateAvailable).toBe(true);

    process.env.CLAWBOX_EDITION = "hermes";
    const { getVersionInfo } = await import("@/lib/updater");
    const after = await getVersionInfo();

    expect(after.edition).toBe("hermes");
    expect(after.openclaw).toEqual({ current: null, target: null, updateAvailable: false });
    expect(after.hermes?.current).toBe("v0.21.1");
  });

  it("hermes with a core a swap left on disk: no OpenClaw update is offered, because none is run", async () => {
    const { steps, info } = await boxFor("hermes");

    expect(steps).not.toContain("openclaw_install");
    expect(info.openclaw).toEqual({ current: null, target: null, updateAvailable: false });
    // Nothing was asked of that core either.
    expect(mockExecFile.mock.calls.some(([cmd]) => String(cmd).endsWith("openclaw"))).toBe(false);
    expect(mockReadFile.mock.calls.some(([f]) => String(f).endsWith("/node_modules/openclaw/package.json"))).toBe(false);
  });

  it.each(["openclaw", "dual", "hermes"])(
    "%s: an OpenClaw update is offered exactly when the update's step list installs one",
    async (edition) => {
      const { steps, info } = await boxFor(edition);

      expect(info.openclaw.updateAvailable).toBe(steps.includes("openclaw_install"));
    },
  );
});
