import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * The override's backup (src/lib/harness-downgrade-backup.ts): ClawKeep when the
 * box is paired, else each harness's own backup command — and for OpenClaw, run
 * in the environment the updater pins every `openclaw` child to, so the verified
 * archive is of the tree this box runs and not of some other, empty one.
 */

vi.mock("child_process", () => ({ execFile: vi.fn() }));
vi.mock("@/lib/openclaw-config", () => ({ findOpenclawBin: () => "/opt/core/bin/openclaw" }));
vi.mock("@/lib/hermes-cli", () => ({ runHermesCli: vi.fn() }));
vi.mock("@/lib/clawkeep", () => ({ readToken: vi.fn(), runBackup: vi.fn() }));

import * as childProcess from "child_process";
import { readToken, runBackup } from "@/lib/clawkeep";
import {
  backUpBeforeDowngrade,
  downgradeBackupDirFor,
  lowerConfigStamp,
  putBackClientCredentials,
  setAsideClientCredentials,
} from "@/lib/harness-downgrade-backup";

const DOWNGRADE = [{ harness: "openclaw" as const, installed: "2026.10.6", target: "2026.10.3" }];
const NOW = new Date("2026-10-23T08:00:00Z");
/** What the updater's openclawChildEnv() hands over. */
const PINNED_ENV: NodeJS.ProcessEnv = {
  NODE_ENV: "test",
  PATH: "/usr/bin",
  HOME: "/srv/box",
  OPENCLAW_STATE_DIR: "/srv/box/.openclaw",
  OPENCLAW_CONFIG_PATH: "/srv/box/.openclaw/openclaw.json",
};

let home: string;
const originalHome = process.env.HOME;

beforeEach(() => {
  home = mkdtempSync(path.join(tmpdir(), "clawbox-downgrade-backup-"));
  process.env.HOME = home;
  vi.mocked(readToken).mockResolvedValue(null);
});

afterEach(() => {
  process.env.HOME = originalHome;
  rmSync(home, { recursive: true, force: true });
  vi.mocked(childProcess.execFile).mockReset();
  vi.mocked(runBackup).mockReset();
});

function execFileAnswers(fail?: { stderr: string }) {
  vi.mocked(childProcess.execFile).mockImplementation(((_cmd: string, _args: string[], ...rest: unknown[]) => {
    const cb = rest[rest.length - 1] as (err: Error | null, out?: unknown) => void;
    if (fail) return cb(Object.assign(new Error("Command failed"), { stderr: fail.stderr, stdout: "" }));
    return cb(null, { stdout: "{}", stderr: "" });
  }) as never);
}

describe("backUpBeforeDowngrade, on a box not paired with ClawKeep", () => {
  it("runs the core's own verified backup in the environment the updater pins", async () => {
    execFileAnswers();

    const result = await backUpBeforeDowngrade(DOWNGRADE, PINNED_ENV, NOW);

    const dir = path.join(home, "clawbox-harness-backups", "20261023T080000Z");
    expect(result).toMatchObject({ ok: true, kind: "local", dir });
    const [cmd, args, opts] = vi.mocked(childProcess.execFile).mock.calls[0] as unknown as [string, string[], { env?: unknown }];
    expect(cmd).toBe("/opt/core/bin/openclaw");
    expect(args).toEqual(["backup", "create", "--verify", "--no-include-workspace", "--output", path.join(dir, "openclaw"), "--json"]);
    expect(opts.env).toBe(PINNED_ENV);
    expect(readFileSync(path.join(dir, "README.txt"), "utf-8")).toContain("OpenClaw 2026.10.6 -> 2026.10.3");
  });

  it("answers a failed backup with the command's own words, never a success", async () => {
    execFileAnswers({ stderr: "Error: not enough free disk space to write the archive" });

    const result = await backUpBeforeDowngrade(DOWNGRADE, PINNED_ENV, NOW);

    expect(result).toEqual({
      ok: false,
      reason: "openclaw backup create failed: Error: not enough free disk space to write the archive",
    });
  });
});

describe("backUpBeforeDowngrade, on a box paired with ClawKeep", () => {
  it("backs up with ClawKeep first and runs no local backup", async () => {
    vi.mocked(readToken).mockResolvedValue("claw_token");
    vi.mocked(runBackup).mockResolvedValue({ exitCode: 0, stdout: "", stderr: "" });
    execFileAnswers();

    const result = await backUpBeforeDowngrade(DOWNGRADE, PINNED_ENV, NOW);

    expect(result).toMatchObject({ ok: true, kind: "clawkeep" });
    expect(childProcess.execFile).not.toHaveBeenCalled();
  });
});

/**
 * TASK-3349. From step 1 on, the root steps run the TARGET branch's installer;
 * one that predates these repairs sets the newer databases aside but leaves the
 * client credentials store bound to the state database it moved (the older
 * core's `doctor --fix`: "Existing client credentials belong to a previous
 * shared database") and the config stamp every older gateway refuses ("this
 * OpenClaw binary (2026.12.2) is older than the config last written by
 * OpenClaw 2026.12.6"). The updater, still the branch being left, does both.
 */
describe("the older core's switch, done by the branch the box is leaving", () => {
  const state = () => path.join(home, ".openclaw");
  const backup = () => path.join(home, "clawbox-harness-backups", "20261209T000000Z");
  const creds = () => path.join(state(), "client", "credentials.sqlite");
  const aside = (...p: string[]) => path.join(backup(), "openclaw-newer-schema", ...p);

  beforeEach(() => {
    mkdirSync(path.dirname(creds()), { recursive: true });
    mkdirSync(backup(), { recursive: true });
    writeFileSync(creds(), "db");
    writeFileSync(`${creds()}-wal`, "wal");
  });

  it("sets the client credentials aside with their sidecars, and puts them back when the state database stayed", async () => {
    expect(await setAsideClientCredentials(state(), backup())).toBe(true);
    expect(existsSync(creds())).toBe(false);
    expect(existsSync(`${creds()}-wal`)).toBe(false);
    expect(readFileSync(aside("client", "credentials.sqlite"), "utf-8")).toBe("db");
    expect(readFileSync(aside("client", "credentials.sqlite-wal"), "utf-8")).toBe("wal");
    // The install failed before the installer moved the state database: the
    // core the box keeps gets the pair it had.
    expect(await putBackClientCredentials(state(), backup())).toBe(true);
    expect(readFileSync(creds(), "utf-8")).toBe("db");
    expect(readFileSync(`${creds()}-wal`, "utf-8")).toBe("wal");
  });

  it("leaves them aside once the state database is there too", async () => {
    await setAsideClientCredentials(state(), backup());
    mkdirSync(aside("state"), { recursive: true });
    writeFileSync(aside("state", "openclaw.sqlite"), "state");
    expect(await putBackClientCredentials(state(), backup())).toBe(false);
    expect(existsSync(creds())).toBe(false);
    expect(existsSync(aside("client", "credentials.sqlite"))).toBe(true);
  });

  it("puts the sidecars back when the store itself cannot follow them", async () => {
    mkdirSync(aside("client", "credentials.sqlite", "occupied"), { recursive: true });
    await expect(setAsideClientCredentials(state(), backup())).rejects.toThrow();
    expect(readFileSync(creds(), "utf-8")).toBe("db");
    expect(readFileSync(`${creds()}-wal`, "utf-8")).toBe("wal");
  });

  it("lowers a newer config stamp to the installed core, that value only, and keeps the file as it was", async () => {
    const config = path.join(state(), "openclaw.json");
    const original = '{\n  "meta": {"lastTouchedVersion": "2026.12.6"},\n  "agents": {"defaults": {"model": "x"}}\n}\n';
    writeFileSync(config, original, { mode: 0o600 });
    expect(await lowerConfigStamp(config, "2026.12.2", backup())).toBe(true);
    expect(readFileSync(config, "utf-8")).toBe(original.replace('"2026.12.6"', '"2026.12.2"'));
    expect(statSync(config).mode & 0o777).toBe(0o600);
    expect(readFileSync(aside("openclaw.json"), "utf-8")).toBe(original);
  });

  it("lowers a stamp from a newer correction or a newer release's prerelease", async () => {
    const config = path.join(state(), "openclaw.json");
    for (const stamp of ["2026.12.2-1", "2026.12.7-beta.1"]) {
      writeFileSync(config, `{"meta": {"lastTouchedVersion": "${stamp}"}}`);
      expect(await lowerConfigStamp(config, "2026.12.2", backup()), stamp).toBe(true);
      expect(readFileSync(config, "utf-8")).toBe('{"meta": {"lastTouchedVersion": "2026.12.2"}}');
    }
  });

  it("leaves a stamp the core is not older than, and one it cannot order", async () => {
    const config = path.join(state(), "openclaw.json");
    for (const stamp of ["2026.12.2", "2026.12.1", "2026.12.2-beta.1", "2026.12.1-3", "latest"]) {
      const text = `{"meta": {"lastTouchedVersion": "${stamp}"}}`;
      writeFileSync(config, text);
      expect(await lowerConfigStamp(config, "2026.12.2", backup()), stamp).toBe(false);
      expect(readFileSync(config, "utf-8")).toBe(text);
    }
    expect(existsSync(aside("openclaw.json"))).toBe(false);
  });

  it("says so when it cannot read the config, and leaves it as it was", async () => {
    const config = path.join(state(), "openclaw.json");
    const text = `{"meta": {"lastTouchedVersion": "2026.12.6"},}`;
    writeFileSync(config, text);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      expect(await lowerConfigStamp(config, "2026.12.2", backup())).toBe(false);
      expect(warn.mock.calls.map((c) => String(c[0])).join("\n")).toMatch(/could not read .*openclaw\.json to set its version stamp back to OpenClaw 2026\.12\.2/);
    } finally {
      warn.mockRestore();
    }
    expect(readFileSync(config, "utf-8")).toBe(text);
    expect(existsSync(aside("openclaw.json"))).toBe(false);
  });

  it("is authorised only for the core the owner chose, with its backup still there", async () => {
    const auth = path.join(home, "data", "harness-downgrade.json");
    const originalRoot = process.env.CLAWBOX_ROOT;
    process.env.CLAWBOX_ROOT = home;
    try {
      mkdirSync(path.dirname(auth), { recursive: true });
      const grant = (over: Record<string, unknown> = {}) => writeFileSync(auth, JSON.stringify({
        version: 1, openclaw: "2026.12.2", backupDir: backup(), authorizedAtEpoch: Math.floor(Date.now() / 1000), ...over,
      }));
      grant();
      expect(await downgradeBackupDirFor("2026.12.2")).toBe(backup());
      expect(await downgradeBackupDirFor("2026.12.6")).toBeNull();
      grant({ authorizedAtEpoch: Math.floor(Date.now() / 1000) - 13 * 3600 });
      expect(await downgradeBackupDirFor("2026.12.2")).toBeNull();
      grant({ backupDir: path.join(home, "gone") });
      expect(await downgradeBackupDirFor("2026.12.2")).toBeNull();
    } finally {
      if (originalRoot === undefined) delete process.env.CLAWBOX_ROOT;
      else process.env.CLAWBOX_ROOT = originalRoot;
    }
  });
});
