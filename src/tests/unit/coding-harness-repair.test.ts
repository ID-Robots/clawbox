/**
 * A ClawBox with no `claude` executable installs it again by itself
 * (TASK-3412, src/lib/coding-harness-repair.ts).
 *
 * Seen on a trial ClawBox built from an old image: the `claude-ds` wrapper was
 * there and `claude` was not, install.sh's `ensure_claude_code || true` had
 * swallowed the failed download, and nothing tried again — the Coding Agent
 * told the owner to run `sudo bash install.sh` and refused every run.
 *
 * Pinned here: a readiness read with `claude` missing starts the installer
 * (one at a time, across copies of the module), says so in plain words, and
 * a run refused meanwhile says the same; a failure waits out a backoff that
 * survives a restart; the owner's Retry skips the wait but not the lock;
 * nothing starts when `claude` is there or under CLAWBOX_TEST_MODE; and the
 * real installer is install.sh's — https only, never an HTML page, stdin closed.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fs from "fs";
import os from "os";
import path from "path";
import { saveEnv } from "@/tests/helpers/env";
import {
  CLAUDE_INSTALLER_URL,
  CLAUDE_REPAIR_BACKOFF_BASE_MS,
  CLAUDE_REPAIR_BACKOFF_MAX_MS,
  CLAUDE_REPAIR_CONFIG_KEY,
  claudeRepairBackoffMs,
  claudeRepairInFlight,
  installClaudeCode,
  setClaudeInstallerForTests,
  type ClaudeInstallOutcome,
} from "@/lib/coding-harness-repair";
import { SETPRIV_PATH } from "@/lib/capability-drop";

vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });

vi.mock("@/lib/coding-agent-notify", () => ({ announceCodingAgent: vi.fn(async () => undefined) }));
vi.mock("@/lib/mem-available", () => ({ memAvailableMb: vi.fn(async () => 8000) }));
const refresh = vi.hoisted(() => vi.fn(async () => undefined));
vi.mock("@/lib/coding-agent-mcp-refresh", () => ({ refreshCodingAgentToolsIfChanged: refresh }));

type Lib = typeof import("@/lib/coding-agent");

let lib: Lib;
let base: string;
let home: string;
let root: string;
let binDir: string;
let restore: () => void;
/** A box with no `setpriv` on the runner's PATH, for the test that needs one. */
let hideSetpriv = false;

const INSTALLING = /Installing the coding tool \(Claude Code\) on this ClawBox, about a minute/;
const OLD_SENTENCE = "Claude Code is not installed on this ClawBox. Run: sudo bash install.sh --step coding_harness";

function writeConfig(cfg: Record<string, unknown>): void {
  fs.writeFileSync(path.join(root, "data", "config.json"), JSON.stringify(cfg), "utf-8");
}

function readConfig(): Record<string, unknown> {
  return JSON.parse(fs.readFileSync(path.join(root, "data", "config.json"), "utf-8")) as Record<string, unknown>;
}

function putClaude(): void {
  fs.writeFileSync(path.join(binDir, "claude"), "#!/usr/bin/env bash\necho 9.9.9\n", { mode: 0o755 });
}

/** An installer the test opens: it waits for `release`, then does what it is told. */
function gatedInstaller(outcome: () => ClaudeInstallOutcome) {
  let release!: () => void;
  const gate = new Promise<void>((r) => { release = r; });
  const calls: string[] = [];
  const installer = vi.fn(async (runnerPath: string) => {
    calls.push(runnerPath);
    await gate;
    const out = outcome();
    if (out.ok) putClaude();
    return out;
  });
  return { installer, release, calls };
}

async function settle(): Promise<void> {
  await claudeRepairInFlight();
}

beforeEach(async () => {
  restore = saveEnv("HOME", "CLAWBOX_ROOT", "USER", "LOGNAME", "CLAWBOX_TEST_MODE");
  delete process.env.CLAWBOX_TEST_MODE;
  base = fs.mkdtempSync(path.join(os.tmpdir(), "coding-harness-repair-"));
  home = path.join(base, "home");
  root = path.join(home, "clawbox");
  binDir = path.join(home, ".local", "bin");
  fs.mkdirSync(binDir, { recursive: true });
  fs.mkdirSync(path.join(root, "data"), { recursive: true });
  process.env.HOME = home;
  process.env.CLAWBOX_ROOT = root;
  // The wrapper is there; `claude` is the one thing missing — the box seen.
  fs.writeFileSync(path.join(binDir, "claude-ds"), "#!/usr/bin/env bash\nexit 0\n", { mode: 0o755 });
  writeConfig({ clawai_token: "claw_test_token", clawai_tier: "pro", coding_agent_enabled: true });
  // A developer machine may have Claude Code in /usr/local/bin: only the
  // fixture home's `claude` counts here, as on the boxes this is about.
  const realStat = fs.promises.stat.bind(fs.promises);
  vi.spyOn(fs.promises, "stat").mockImplementation((async (p: fs.PathLike, opts?: fs.StatOptions) => {
    const file = String(p);
    if ((path.basename(file) === "claude" && !file.startsWith(home)) || (hideSetpriv && path.basename(file) === "setpriv")) {
      throw Object.assign(new Error(`ENOENT: no such file or directory, stat '${file}'`), { code: "ENOENT" });
    }
    return realStat(p, opts);
  }) as typeof fs.promises.stat);
  hideSetpriv = false;
  refresh.mockClear();
  setClaudeInstallerForTests(null);
  vi.resetModules();
  lib = await import("@/lib/coding-agent");
});

afterEach(async () => {
  await settle();
  setClaudeInstallerForTests(null);
  await lib._resetCodingAgentStateForTests();
  vi.restoreAllMocks();
  restore();
  fs.rmSync(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
});

describe("a readiness read with no claude", () => {
  it("starts the installer once, says so in plain words, and is ready when it is done", async () => {
    const { installer, release } = gatedInstaller(() => ({ ok: true }));
    setClaudeInstallerForTests(installer);

    const first = await lib.getCodingAgentStatus();
    expect(first.readiness.claudeInstalled).toBe(false);
    expect(first.readiness.claudeRepair).toEqual({ state: "installing" });
    expect(first.readiness.problems.join(" ")).toMatch(INSTALLING);
    expect(first.readiness.problems.join(" ")).not.toContain("sudo bash install.sh");
    expect(installer).toHaveBeenCalledTimes(1);
    // The login PATH a run gets, so the installer finds what a shell would.
    expect(installer.mock.calls[0][0]).toBe(lib.runnerPath());

    // Read again — by this copy and by a second copy of the module, as Next
    // loads several: still the one attempt.
    expect((await lib.checkReadiness()).claudeRepair).toEqual({ state: "installing" });
    vi.resetModules();
    const other = await import("@/lib/coding-agent");
    expect((await other.getCodingAgentStatus()).readiness.claudeRepair).toEqual({ state: "installing" });
    expect(installer).toHaveBeenCalledTimes(1);

    release();
    await settle();
    const after = await lib.getCodingAgentStatus();
    expect(after.readiness.claudeInstalled).toBe(true);
    expect(after.readiness.claudeRepair).toBeUndefined();
    expect(after.readiness.problems.join(" ")).not.toMatch(/Claude Code/);
    expect(readConfig()[CLAUDE_REPAIR_CONFIG_KEY]).toBeUndefined();
    // The running agent is told: its tools were registered while claude was missing.
    expect(refresh).toHaveBeenCalledWith({ ready: false }, { ready: after.readiness.anyProviderReady });
  });

  it("refuses a run meanwhile with the existing not_ready, in the same words", async () => {
    const { installer, release } = gatedInstaller(() => ({ ok: true }));
    setClaudeInstallerForTests(installer);
    const dir = path.join(root, "data", "code-projects", "site");
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "project.json"), JSON.stringify({ projectId: "site", name: "site" }));
    fs.writeFileSync(path.join(dir, "index.html"), "<html></html>");

    await expect(lib.startRun({ task: "build", projectId: "site", source: "owner" }))
      .rejects.toMatchObject({ kind: "not_ready", message: expect.stringMatching(INSTALLING) });
    expect(installer).toHaveBeenCalledTimes(1);
    release();
  });

  it("hands the installer the setpriv a run is spawned through", async () => {
    const { installer, release } = gatedInstaller(() => ({ ok: true }));
    setClaudeInstallerForTests(installer);
    const setpriv = await lib.findExecutableOnPath("setpriv");
    expect(setpriv).not.toBeNull();
    await lib.checkReadiness();
    release();
    expect(installer.mock.calls[0]).toEqual([lib.runnerPath(), setpriv]);
  });

  it("starts the installer through the system setpriv only, never one in the box account's own folders", async () => {
    // A file named setpriv in ~/.local/bin, which the runner's PATH lists
    // before /usr/bin: whoever can write there must not get it started with
    // the web server's capabilities.
    const planted = path.join(binDir, "setpriv");
    fs.writeFileSync(planted, "#!/usr/bin/env bash\nexit 0\n", { mode: 0o755 });
    expect(await lib.findExecutableOnPath("setpriv")).toBe(planted);

    // The status read's repair.
    const first = gatedInstaller(() => ({ ok: false, reason: "download", detail: "HTTP 503" }));
    setClaudeInstallerForTests(first.installer);
    await lib.checkReadiness();
    first.release();
    await settle();
    expect(first.installer.mock.calls[0]).toEqual([lib.runnerPath(), SETPRIV_PATH]);

    // The owner's Retry.
    const retry = gatedInstaller(() => ({ ok: true }));
    setClaudeInstallerForTests(retry.installer);
    await lib.retryClaudeInstall();
    retry.release();
    expect(retry.installer.mock.calls[0]).toEqual([lib.runnerPath(), SETPRIV_PATH]);
  });

  it("starts nothing where setpriv is missing, and keeps the old sentence", async () => {
    hideSetpriv = true;
    const installer = vi.fn(async (): Promise<ClaudeInstallOutcome> => ({ ok: true }));
    setClaudeInstallerForTests(installer);

    const r = await lib.checkReadiness();
    expect(r.capabilityDropAvailable).toBe(false);
    expect(r.claudeRepair).toBeUndefined();
    expect(r.problems).toContain(OLD_SENTENCE);
    await lib.retryClaudeInstall();
    expect(installer).not.toHaveBeenCalled();
    expect(claudeRepairInFlight()).toBeNull();
  });

  it("does nothing at all when claude is there", async () => {
    const installer = vi.fn(async (): Promise<ClaudeInstallOutcome> => ({ ok: true }));
    setClaudeInstallerForTests(installer);
    putClaude();

    const status = await lib.getCodingAgentStatus();
    expect(status.readiness.claudeInstalled).toBe(true);
    expect(status.readiness.claudeRepair).toBeUndefined();
    await lib.retryClaudeInstall();
    expect(installer).not.toHaveBeenCalled();
  });

  it("starts nothing under CLAWBOX_TEST_MODE=1, where install.sh skips the CLI too", async () => {
    process.env.CLAWBOX_TEST_MODE = "1";
    const installer = vi.fn(async (): Promise<ClaudeInstallOutcome> => ({ ok: true }));
    setClaudeInstallerForTests(installer);

    const r = await lib.checkReadiness();
    expect(r.claudeRepair).toBeUndefined();
    expect(r.problems).toContain(OLD_SENTENCE);
    expect(installer).not.toHaveBeenCalled();
  });

  it("starts nothing under vitest unless a test hands in its installer", async () => {
    const r = await lib.checkReadiness();
    expect(r.claudeRepair).toBeUndefined();
    expect(r.problems).toContain(OLD_SENTENCE);
    expect(claudeRepairInFlight()).toBeNull();
  });
});

describe("a failed install", () => {
  it("says why, waits out its backoff — across a restart — and then tries again", async () => {
    const installer = vi.fn(async (): Promise<ClaudeInstallOutcome> => ({ ok: false, reason: "download", detail: "curl exited 6" }));
    setClaudeInstallerForTests(installer);

    expect((await lib.checkReadiness()).claudeRepair).toEqual({ state: "installing" });
    await settle();
    const stored = readConfig()[CLAUDE_REPAIR_CONFIG_KEY] as { failures: number; at: number; reason: string };
    expect(stored).toMatchObject({ failures: 1, reason: "download" });

    const failed = await lib.checkReadiness();
    expect(failed.claudeRepair).toEqual({ state: "failed", reason: "download", retryAt: stored.at + CLAUDE_REPAIR_BACKOFF_BASE_MS });
    expect(failed.problems.join(" ")).toMatch(/could not be installed on this ClawBox: the installer could not be downloaded/);
    expect(failed.problems.join(" ")).toMatch(/press Retry in the Coding Agent app/);
    expect(installer).toHaveBeenCalledTimes(1);

    // A restarted web server: nothing in memory, the record on disk.
    setClaudeInstallerForTests(installer);
    vi.resetModules();
    lib = await import("@/lib/coding-agent");
    expect((await lib.checkReadiness()).claudeRepair).toMatchObject({ state: "failed", reason: "download" });
    expect(installer).toHaveBeenCalledTimes(1);

    // The backoff over: the next read tries again, and the next wait doubles.
    writeConfig({ ...readConfig(), [CLAUDE_REPAIR_CONFIG_KEY]: { ...stored, at: Date.now() - CLAUDE_REPAIR_BACKOFF_BASE_MS - 1 } });
    setClaudeInstallerForTests(installer);
    expect((await lib.checkReadiness()).claudeRepair).toEqual({ state: "installing" });
    await settle();
    expect(installer).toHaveBeenCalledTimes(2);
    const second = readConfig()[CLAUDE_REPAIR_CONFIG_KEY] as { failures: number; at: number };
    expect(second.failures).toBe(2);
    expect((await lib.checkReadiness()).claudeRepair).toMatchObject({ state: "failed", retryAt: second.at + 2 * CLAUDE_REPAIR_BACKOFF_BASE_MS });
  });

  it("the owner's Retry skips the backoff, never the one attempt at a time", async () => {
    let outcome: ClaudeInstallOutcome = { ok: false, reason: "refused", detail: "the download was a web page" };
    const first = vi.fn(async () => outcome);
    setClaudeInstallerForTests(first);
    await lib.checkReadiness();
    await settle();
    expect((await lib.checkReadiness()).claudeRepair).toMatchObject({ state: "failed", reason: "refused" });

    outcome = { ok: true };
    const { installer, release } = gatedInstaller(() => outcome);
    // Swapped in without a clean slate: the failure stays remembered.
    (globalThis as unknown as Record<symbol, { installer: unknown }>)[Symbol.for("clawbox.coding-agent.claude-repair")].installer = installer;
    await lib.retryClaudeInstall();
    await lib.retryClaudeInstall();
    expect((await lib.checkReadiness()).claudeRepair).toEqual({ state: "installing" });
    expect(installer).toHaveBeenCalledTimes(1);

    release();
    await settle();
    expect((await lib.checkReadiness()).claudeInstalled).toBe(true);
    expect(readConfig()[CLAUDE_REPAIR_CONFIG_KEY]).toBeUndefined();
  });

  it("an installer that says it worked while claude is still missing is a failure", async () => {
    setClaudeInstallerForTests(vi.fn(async (): Promise<ClaudeInstallOutcome> => ({ ok: true })));
    await lib.checkReadiness();
    await settle();
    expect((await lib.checkReadiness()).claudeRepair).toMatchObject({ state: "failed", reason: "missing" });
  });
});

describe("the backoff", () => {
  it("doubles from five minutes and stops at six hours", () => {
    expect(claudeRepairBackoffMs(1)).toBe(5 * 60_000);
    expect(claudeRepairBackoffMs(2)).toBe(10 * 60_000);
    expect(claudeRepairBackoffMs(3)).toBe(20 * 60_000);
    expect(claudeRepairBackoffMs(8)).toBe(CLAUDE_REPAIR_BACKOFF_MAX_MS);
    expect(claudeRepairBackoffMs(1_000)).toBe(CLAUDE_REPAIR_BACKOFF_MAX_MS);
  });
});

/**
 * The real installer, with a stand-in `curl` first on its PATH serving what
 * the test says Anthropic answered, and the real bash running it.
 */
describe("install.sh's install, as the web server's own account", () => {
  let fakeBin: string;
  let curlArgs: string;
  let served: string;
  let ranMarker: string;
  let setpriv: string;
  let setprivLog: string;

  /** The stand-in curl: records its arguments, writes `served` to -o, exits `code`. */
  function fakeCurl(code = 0): void {
    fs.writeFileSync(path.join(fakeBin, "curl"), [
      "#!/bin/bash",
      `printf '%s\\n' "$@" > '${curlArgs}'`,
      'out=""; prev=""',
      'for a in "$@"; do [ "$prev" = "-o" ] && out=$a; prev=$a; done',
      `[ ${code} -eq 0 ] && cat '${served}' > "$out"`,
      `exit ${code}`,
    ].join("\n"), { mode: 0o755 });
  }

  /** What Anthropic answered: an installer that records how it ran, then puts claude in place. */
  function serveInstaller(exit = 0): void {
    fs.writeFileSync(served, [
      "#!/bin/bash",
      "if read -r -t 2 _line; then stdin=open; else stdin=closed; fi",
      `printf 'stdin=%s home=%s\\n' "$stdin" "$HOME" > '${ranMarker}'`,
      'mkdir -p "$HOME/.local/bin" && printf "#!/bin/sh\\necho 9.9.9\\n" > "$HOME/.local/bin/claude" && chmod +x "$HOME/.local/bin/claude"',
      `exit ${exit}`,
    ].join("\n"));
  }

  beforeEach(() => {
    fakeBin = path.join(base, "fake-bin");
    fs.mkdirSync(fakeBin, { recursive: true });
    curlArgs = path.join(base, "curl-args");
    served = path.join(base, "served");
    ranMarker = path.join(base, "ran");
    // A stand-in setpriv: records what it was asked to run, then runs it.
    setprivLog = path.join(base, "setpriv-calls");
    setpriv = path.join(fakeBin, "setpriv");
    fs.writeFileSync(setpriv, [
      "#!/bin/bash",
      `printf '%s\\n' "$*" >> '${setprivLog}'`,
      'while [ "$#" -gt 0 ] && [ "$1" != "--" ]; do shift; done',
      "shift",
      'exec "$@"',
    ].join("\n"), { mode: 0o755 });
  });

  const run = () => installClaudeCode(`${fakeBin}:/usr/bin:/bin`, setpriv);

  it("runs the download and the installer through the capability drop a run gets", async () => {
    fakeCurl();
    serveInstaller();
    await expect(run()).resolves.toEqual({ ok: true });
    const saved = fs.readFileSync(curlArgs, "utf-8").trim().split("\n").at(-1);
    const calls = fs.readFileSync(setprivLog, "utf-8").trim().split("\n");
    const DROP = "--ambient-caps=-all --inh-caps=-all --no-new-privs --";
    expect(calls).toHaveLength(2);
    expect(calls[0]).toMatch(new RegExp(`^${DROP} curl -fsSL `));
    expect(calls[1]).toBe(`${DROP} bash ${saved}`);
  });

  it("downloads https-only to a file, runs it with stdin closed in the account's home, and cleans up", async () => {
    fakeCurl();
    serveInstaller();
    await expect(run()).resolves.toEqual({ ok: true });
    const args = fs.readFileSync(curlArgs, "utf-8").trim().split("\n");
    expect(args).toEqual(expect.arrayContaining(["-fsSL", "--proto", "=https", "--proto-redir", "=https", CLAUDE_INSTALLER_URL, "-o"]));
    expect(args[args.indexOf("--proto") + 1]).toBe("=https");
    expect(args[args.indexOf("--proto-redir") + 1]).toBe("=https");
    expect(fs.readFileSync(ranMarker, "utf-8").trim()).toBe(`stdin=closed home=${home}`);
    expect(fs.existsSync(path.join(binDir, "claude"))).toBe(true);
    // The download's folder is gone again.
    const saved = args[args.indexOf("-o") + 1];
    expect(fs.existsSync(path.dirname(saved))).toBe(false);
  });

  it("refuses a region page served with 200, and never runs it", async () => {
    fakeCurl();
    fs.writeFileSync(served, "<!DOCTYPE html><html><body>App unavailable in region</body></html>");
    await expect(run()).resolves.toMatchObject({ ok: false, reason: "refused" });
    fs.writeFileSync(served, "Sorry, Claude is unavailable in region XX.\n");
    await expect(run()).resolves.toMatchObject({ ok: false, reason: "refused" });
    expect(fs.existsSync(ranMarker)).toBe(false);
  });

  it("refuses an empty download", async () => {
    fakeCurl();
    fs.writeFileSync(served, "");
    await expect(run()).resolves.toMatchObject({ ok: false, reason: "refused" });
  });

  it("names a download that did not get through", async () => {
    fakeCurl(6);
    serveInstaller();
    await expect(run()).resolves.toMatchObject({ ok: false, reason: "download" });
    expect(fs.existsSync(ranMarker)).toBe(false);
  });

  it("names an installer that failed, with the last thing it said", async () => {
    fakeCurl();
    serveInstaller(3);
    await expect(run()).resolves.toMatchObject({ ok: false, reason: "installer", detail: "the installer exited 3" });
    fs.writeFileSync(served, fs.readFileSync(served, "utf-8").replace("exit 3", "echo 'Not enough disk space' >&2\nexit 3"));
    await expect(run()).resolves.toMatchObject({ ok: false, reason: "installer", detail: "the installer exited 3: Not enough disk space" });
  });
});
