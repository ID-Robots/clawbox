import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * TASK-3179: a trial box updates in place, but never onto code with no trial
 * support — the image's update branch is main, and main has no scripts/trial/
 * and no /setup-api/trial routes, so the update would end the trial. Before
 * step 1 the updater fetches the target and refuses a run whose
 * `origin/<branch>` has no scripts/trial/pool-agent.mjs, with a code the screen
 * localises. A target with trial support, and every box that is not a trial,
 * goes on as before (to the network probe here, which is offline).
 *
 * The harness is updater-harness-downgrade.test.ts's: a checkout on disk
 * (`CLAWBOX_ROOT`) and a git whose every call is written down.
 */

const { root, originalRoot } = vi.hoisted(() => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const nodeFs = require("node:fs") as typeof import("node:fs");
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const nodeOs = require("node:os") as typeof import("node:os");
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const nodePath = require("node:path") as typeof import("node:path");
  const originalRoot = process.env.CLAWBOX_ROOT;
  const root = nodeFs.mkdtempSync(nodePath.join(nodeOs.tmpdir(), "clawbox-trial-target-"));
  process.env.CLAWBOX_ROOT = root;
  process.env.CLAWBOX_EDITION_FILE = nodePath.join(root, "no-edition.env");
  return { root, originalRoot };
});

vi.mock("@/lib/config-store", () => {
  const get = vi.fn();
  return {
    get,
    getKnown: vi.fn(async (key: string) => ({ value: await get(key), known: true })),
    set: vi.fn(),
    setMany: vi.fn(),
  };
});

vi.mock("child_process", () => ({ exec: vi.fn(), execFile: vi.fn() }));

// A trial box is one with trial.env (src/lib/trial.ts): here, in the test's own root.
vi.mock("@/lib/trial", () => ({ TRIAL_ENV_PATH: `${root}/trial.env` }));

vi.mock("@/lib/openclaw-state-store", () => ({
  statePath: vi.fn(() => "/home/clawbox/.openclaw/state/openclaw.sqlite"),
  readStateSchemaVersion: vi.fn(() => 20),
  readAgentSchemaVersions: vi.fn(() => []),
}));

vi.mock("@/lib/openclaw-config", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/lib/openclaw-config")>(),
  gatewayIsAbsent: () => true,
  openclawIsAbsent: () => false,
}));

vi.mock("@/lib/x64-integration", () => ({ hasX64DesktopIntegration: () => false, hasX64Install: () => false, X64_DESKTOP_CORE_STEP_TIMEOUT_MS: 6_600_000, X64_DESKTOP_GATEWAY_READY_WAIT_MS: 240_000 }));

vi.mock("@/lib/harness-downgrade-backup", () => ({
  backUpBeforeDowngrade: vi.fn(),
  writeDowngradeAuthorization: vi.fn(),
  clearDowngradeAuthorization: vi.fn(async () => undefined),
  downgradeAuthorizedFor: vi.fn(async () => false),
}));

// The installed core matches the target's pin: no downgrade refusal in the way.
vi.mock("fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("fs/promises")>();
  const readFile = vi.fn(async (p: unknown, ...rest: unknown[]) => {
    if (String(p).endsWith("/.npm-global/lib/node_modules/openclaw/package.json")) {
      return JSON.stringify({ name: "openclaw", version: "2026.12.2" });
    }
    return (actual.readFile as (...a: unknown[]) => Promise<unknown>)(p, ...rest);
  });
  return { ...actual, default: { ...actual, readFile }, readFile };
});

import { get, set, setMany } from "@/lib/config-store";
import * as childProcess from "child_process";
import * as updater from "@/lib/updater";

const OFFLINE = /No internet connection/;
const POOL_AGENT = "scripts/trial/pool-agent.mjs";
/** What origin/main resolves to until the pool agent is asked of it, and after. */
const CHECKED_SHA = "1111111111111111111111111111111111111111";
const MOVED_SHA = "2222222222222222222222222222222222222222";
let calls: string[] = [];

/**
 * `targetHasTrial`: one answer, or one per ask in turn (the last repeats).
 * `noLocalBranch`: `checkout main` fails, so the checkout is made with `-b`.
 * origin/main moves (a version check's fetch) the moment the restart has asked
 * the pool agent of the commit it resolved: a later rev-parse answers another.
 */
function box({ trial, targetHasTrial, online = false, noLocalBranch = false }: { trial: boolean; targetHasTrial: boolean | boolean[]; online?: boolean; noLocalBranch?: boolean }): void {
  const answers = Array.isArray(targetHasTrial) ? [...targetHasTrial] : [targetHasTrial];
  writeFileSync(path.join(root, ".update-branch"), "main\n");
  mkdirSync(path.join(root, "config"), { recursive: true });
  writeFileSync(path.join(root, "config", "openclaw-target.txt"), "2026.12.2\n");
  if (trial) writeFileSync(path.join(root, "trial.env"), "");
  else rmSync(path.join(root, "trial.env"), { force: true });
  calls = [];
  let moved = false;
  vi.mocked(childProcess.execFile).mockImplementation(((cmd: string, args: string[], ...rest: unknown[]) => {
    const cb = rest[rest.length - 1] as (err: Error | null, out?: unknown) => void;
    calls.push([cmd, ...args].join(" "));
    const ok = (stdout = "") => cb(null, { stdout, stderr: "" });
    if (cmd === "git") {
      if (args.includes("rev-parse") && args.includes("origin/main^{commit}")) return ok(`${moved ? MOVED_SHA : CHECKED_SHA}\n`);
      if (noLocalBranch && args.includes("checkout") && !args.includes("-b")) return cb(new Error("error: pathspec 'main' did not match"));
      if (args.some((a) => a.endsWith(`:${POOL_AGENT}`))) {
        if (args.some((a) => a.startsWith(`${CHECKED_SHA}:`))) moved = true;
        const has = answers.length > 1 ? answers.shift()! : answers[0];
        return has ? ok("// pool agent\n") : cb(new Error(`fatal: path '${POOL_AGENT}' does not exist in 'origin/main'`));
      }
      if (args.some((a) => a.endsWith(":config/openclaw-target.txt"))) return ok("2026.12.2\n");
      return ok();
    }
    if (cmd.includes("ping")) return online ? ok() : cb(new Error("ping: unreachable"));
    return ok();
  }) as never);
  vi.stubGlobal("fetch", vi.fn(async () => { throw new Error("offline"); }));
}

async function runToVerdict() {
  expect(updater.startUpdate()).toEqual({ started: true });
  await vi.waitFor(() => expect(updater.getUpdateState().phase).toBe("failed"), { timeout: 10_000 });
  return updater.getUpdateState();
}

const gitCalls = (sub: string) => calls.filter((c) => c.startsWith("git ") && c.split(" ").includes(sub));
const dispatched = (step: string) => calls.some((c) => c.startsWith("/usr/bin/sudo ") && c.split(" ").includes(step));
const askedForPoolAgent = () => calls.some((c) => c.startsWith("git ") && c.includes(`origin/main:${POOL_AGENT}`));

beforeEach(() => {
  updater.resetUpdateState();
  process.env.CLAWBOX_EDITION = "openclaw";
  vi.mocked(get).mockReset();
  vi.mocked(get).mockResolvedValue(undefined as never);
  vi.mocked(set).mockResolvedValue(undefined as never);
  vi.mocked(setMany).mockResolvedValue(undefined as never);
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "log").mockImplementation(() => {});
});

afterEach(() => {
  updater.resetUpdateState();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.mocked(childProcess.execFile).mockReset();
});

afterAll(() => {
  rmSync(root, { recursive: true, force: true });
  if (originalRoot === undefined) delete process.env.CLAWBOX_ROOT;
  else process.env.CLAWBOX_ROOT = originalRoot;
  delete process.env.CLAWBOX_EDITION_FILE;
});

describe("a trial box's update target (TASK-3179)", () => {
  it("refuses, before step 1 and changing nothing, a target with no trial support", async () => {
    box({ trial: true, targetHasTrial: false });

    const state = await runToVerdict();

    expect(state.errorCode).toBe("trial_target_unsupported");
    expect(state.error).toBe("This version is not available for trial ClawBoxes yet. Your trial keeps running as it is.");
    expect(state.currentStepIndex).toBe(-1);
    // Asked of the fetched target; nothing checked out, no step started.
    expect(calls.some((c) => c.startsWith("git ") && c.includes("fetch --quiet origin main"))).toBe(true);
    expect(askedForPoolAgent()).toBe(true);
    expect(gitCalls("reset")).toEqual([]);
    expect(gitCalls("checkout")).toEqual([]);
    expect(dispatched("bootstrap_updater")).toBe(false);
  });

  it("lets the update run when the target has trial support", async () => {
    box({ trial: true, targetHasTrial: true });

    const state = await runToVerdict();

    expect(askedForPoolAgent()).toBe(true);
    expect(state.errorCode).toBeUndefined();
    expect(state.error).toMatch(OFFLINE);
  });

  it("refuses a run resumed at the restart step whose branch no longer has trial support", async () => {
    // An earlier run was interrupted at the restart (which resets the checkout
    // to the update branch); the owner changed the branch since.
    box({ trial: true, targetHasTrial: false, online: true });
    vi.mocked(get).mockImplementation((async (key: string) => {
      if (key === "update_interrupted_at") return "2026-12-10T10:00:00.000Z";
      if (key === "update_interrupted_detail") return { cause: "reboot", step: "restart" };
      return undefined;
    }) as never);

    const state = await runToVerdict();

    expect(state.errorCode).toBe("trial_target_unsupported");
    expect(askedForPoolAgent()).toBe(true);
    expect(dispatched("bootstrap_updater")).toBe(false);
    expect(gitCalls("reset")).toEqual([]);
  });

  it("asks again of the very ref the restart resets to, and refuses one that lost trial support since", async () => {
    // Resumed at the restart: the check before step 1 passes, then a fetch
    // moved origin/main to a commit without trial support before the reset.
    box({ trial: true, targetHasTrial: [true, false], online: true });
    vi.mocked(get).mockImplementation((async (key: string) => {
      if (key === "update_interrupted_at") return "2026-12-10T10:00:00.000Z";
      if (key === "update_interrupted_detail") return { cause: "reboot", step: "restart" };
      return undefined;
    }) as never);

    const state = await runToVerdict();

    // Before step 1 of origin/main; at the restart of the commit it resolved to.
    expect(calls.filter((c) => c.startsWith("git ") && c.includes(`origin/main:${POOL_AGENT}`))).toHaveLength(1);
    expect(calls.filter((c) => c.startsWith("git ") && c.includes(`${CHECKED_SHA}:${POOL_AGENT}`))).toHaveLength(1);
    expect(state.error).toBe("This version is not available for trial ClawBoxes yet. Your trial keeps running as it is.");
    // Refused before the checkout moved.
    expect(gitCalls("reset")).toEqual([]);
    expect(gitCalls("checkout")).toEqual([]);
    expect(gitCalls("clean")).toEqual([]);
  });

  it("resets the restart's checkout to the very commit it asked, even when origin/main moves in between", async () => {
    box({ trial: true, targetHasTrial: true, online: true, noLocalBranch: true });
    vi.mocked(get).mockImplementation((async (key: string) => {
      if (key === "update_interrupted_at") return "2026-12-10T10:00:00.000Z";
      if (key === "update_interrupted_detail") return { cause: "reboot", step: "restart" };
      return undefined;
    }) as never);

    expect(updater.startUpdate()).toEqual({ started: true });
    await vi.waitFor(() => expect(gitCalls("clean")).not.toEqual([]), { timeout: 10_000 });

    expect(calls.some((c) => c.startsWith("git ") && c.endsWith(`show ${CHECKED_SHA}:${POOL_AGENT}`))).toBe(true);
    expect(gitCalls("checkout").filter((c) => c.includes(" -b "))).toEqual([expect.stringMatching(new RegExp(`checkout -b main ${CHECKED_SHA}$`))]);
    expect(gitCalls("reset").map((c) => c.split(" ").slice(-2).join(" "))).toEqual(["--hard HEAD", `--hard ${CHECKED_SHA}`]);
    expect(calls.some((c) => c.includes(MOVED_SHA))).toBe(false);
  });

  it("does not ask a box that is not a trial", async () => {
    box({ trial: false, targetHasTrial: false });

    const state = await runToVerdict();

    expect(askedForPoolAgent()).toBe(false);
    expect(state.errorCode).toBeUndefined();
    expect(state.error).toMatch(OFFLINE);
  });
});
