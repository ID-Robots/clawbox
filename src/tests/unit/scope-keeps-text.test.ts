/**
 * @vitest-environment node
 *
 * systemd-run replaces `$NAME` and `${NAME}` in a scope's command (from systemd
 * 258 on, unless it is told not to), so a start command and a run's
 * instructions reached the program changed. `--expand-environment=no` stops it,
 * and an older systemd-run refuses the option: it is passed only where the
 * version says it is known (src/lib/coding-run-unit.ts).
 *
 * Everything goes through the two real starts, with a stand-in systemd-run on
 * PATH: a finish step's command (`buildScopeArgv`; a coding run's own start is in
 * coding-agent-detached-runs.test.ts) and an app (`buildAppScopeArgv`).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { execFileSync } from "child_process";
import fs from "fs";
import net from "net";
import os from "os";
import path from "path";
import { appMemoryLimits } from "@/lib/box-memory-policy";
import { saveEnv } from "@/tests/helpers/env";
import { installExpandingSystemdRun } from "@/tests/helpers/expanding-systemd-run";

vi.setConfig({ testTimeout: 40_000, hookTimeout: 40_000 });

const OPTION = "--expand-environment=no";
const TEXT = "keep $HOME and ${USER} as written";

let units: typeof import("@/lib/coding-run-unit");
let apps: typeof import("@/lib/app-server-start");
let base: string;
let shimDir: string;
let project: string;
let bus: net.Server;
let restore: () => void;

beforeEach(async () => {
  restore = saveEnv("HOME", "USER", "PATH", "CLAWBOX_ROOT", "XDG_RUNTIME_DIR");
  base = fs.mkdtempSync(path.join(os.tmpdir(), "scope-text-"));
  shimDir = path.join(base, "shim");
  project = path.join(base, "Projects", "hello-app");
  fs.mkdirSync(shimDir);
  fs.mkdirSync(project, { recursive: true });
  fs.mkdirSync(path.join(base, "clawbox", "data"), { recursive: true });
  process.env.HOME = base;
  process.env.USER = "someone";
  process.env.CLAWBOX_ROOT = path.join(base, "clawbox");
  process.env.PATH = `${shimDir}:${process.env.PATH ?? ""}`;
  // What a user manager looks like to the probe: a socket called `bus`.
  process.env.XDG_RUNTIME_DIR = base;
  bus = net.createServer();
  await new Promise<void>((resolve) => bus.listen(path.join(base, "bus"), resolve));
  vi.resetModules();
  units = await import("@/lib/coding-run-unit");
  apps = await import("@/lib/app-server-start");
});

afterEach(() => {
  bus.close();
  restore();
  fs.rmSync(base, { recursive: true, force: true });
});

/** The options the stand-in was called with, one list per call. */
function calls(): string[][] {
  const log = path.join(shimDir, "calls");
  if (!fs.existsSync(log)) return [];
  return fs.readFileSync(log, "utf-8").split("\n").filter(Boolean).map((line) => line.split("\t").filter(Boolean));
}

/** A finish step's launch prefix, up to the `--`. */
async function finishStepOptions(): Promise<string[]> {
  const { prefix } = await units.finishStepLauncher("run-abc-finish1");
  return prefix.slice(1, prefix.indexOf("--"));
}

/** Starts an app whose command ends at once, without a server. */
async function startApp(command: string): Promise<void> {
  const manifest = { name: "Hello App", description: null, kind: "server" as const, port: 45_999, start: command, stripBasePath: false };
  await apps.startServerApp({ id: "hello-app", directory: project, manifest, searchPath: "/usr/bin:/bin", waitMs: 5_000 });
}

/** Starts an app, and answers what systemd-run was given up to the `--`. */
async function appOptions(): Promise<string[]> {
  await startApp("true");
  const asked = calls().filter((call) => call[0] !== "--version").at(-1) ?? [];
  return asked.map((option) => option.replace(/^(--unit=clawbox-app-hello-app-).*/, "$1STAMP"));
}

const finishStepToday = () => [
  "--user", "--scope", "--unit=clawbox-run-run-abc-finish1", "--collect", "--quiet",
  "-p", `MemoryHigh=${units.RUN_MEMORY_HIGH}`, "-p", `MemoryMax=${units.RUN_MEMORY_MAX}`,
  "-p", `CPUWeight=${units.RUN_CPU_WEIGHT}`, "-p", `IOWeight=${units.RUN_IO_WEIGHT}`, `--nice=${units.RUN_NICE}`,
];
const appToday = () => [
  "--user", "--scope", "--unit=clawbox-app-hello-app-STAMP", "--collect", "--quiet",
  "-p", `MemoryHigh=${appMemoryLimits().high}`, "-p", `MemoryMax=${appMemoryLimits().max}`,
  "-p", `CPUWeight=${apps.APP_CPU_WEIGHT}`, "-p", `IOWeight=${apps.APP_IO_WEIGHT}`, `--nice=${apps.APP_NICE}`,
];

describe("where systemd-run knows the option", () => {
  it.each(["systemd 254 (254.5-1)", "systemd 258 (258.1-2)"])("both starts carry it in front of the -- (%s)", async (version) => {
    installExpandingSystemdRun(shimDir, `echo '${version}'`);
    expect(await finishStepOptions()).toEqual([...finishStepToday(), OPTION]);
    expect(await appOptions()).toEqual([...appToday(), OPTION]);
    // Asked once for the life of the process, not per start.
    expect(calls().filter((call) => call[0] === "--version")).toHaveLength(1);
  });

  it("hands a finish step's command over unchanged", async () => {
    installExpandingSystemdRun(shimDir, "echo 'systemd 258 (258.1-2)'");
    const { prefix } = await units.finishStepLauncher("run-abc-finish1");
    expect(execFileSync(prefix[0], [...prefix.slice(1), "/bin/echo", TEXT], { encoding: "utf-8" }).trim()).toBe(TEXT);
  });

  it("hands an app's start command over unchanged", async () => {
    installExpandingSystemdRun(shimDir, "echo 'systemd 258 (258.1-2)'");
    const got = path.join(base, "got");
    fs.writeFileSync(path.join(project, "start.sh"), `[ -f ${got} ] || printf '%s' "$1" > ${got}\n`);
    await startApp(`sh start.sh '${TEXT}'`);
    expect(fs.readFileSync(got, "utf-8")).toBe(TEXT);
  });
});

describe("where it is not known that it does", () => {
  it.each([
    ["an older systemd", "echo 'systemd 249 (249.11-0ubuntu3)'"],
    ["the last one without it", "echo 'systemd 253 (253.5-1)'"],
    ["a version nobody can read", "echo 'something else 300'"],
    ["no version at all", "exit 1"],
    ["no answer in time", "exec sleep 30"],
  ])("both starts have exactly the arguments they had: %s", async (_name, version) => {
    installExpandingSystemdRun(shimDir, version);
    expect(await finishStepOptions()).toEqual(finishStepToday());
    expect(await appOptions()).toEqual(appToday());
  });

  it("asks again at the next start when the question itself failed", async () => {
    installExpandingSystemdRun(shimDir, "exit 1");
    expect(await finishStepOptions()).not.toContain(OPTION);
    installExpandingSystemdRun(shimDir, "echo 'systemd 258 (258.1-2)'");
    expect(await finishStepOptions()).toContain(OPTION);
  });
});

it("readiness does not ask: the probe starts nothing", async () => {
  installExpandingSystemdRun(shimDir, "exec sleep 30");
  expect((await units.probeSystemdRun()).available).toBe(true);
  expect(calls()).toEqual([]);
});
