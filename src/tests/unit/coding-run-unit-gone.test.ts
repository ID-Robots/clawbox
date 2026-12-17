/**
 * `unitGone` (src/lib/coding-run-unit.ts): a run's scope is gone for good only
 * when it is stopped AND nothing is left in it. A scope can fail with
 * processes still in its cgroup — a stop that ran out of time on one that
 * would not die — so `failed` alone is not gone.
 *
 * `runScopesGone` asks the same of every scope systemd still lists under a
 * run's name, for a record that no longer names its unit.
 *
 * `systemctl` is a stand-in on PATH; the cgroups read are the host's own: this
 * test process's cgroup is one that certainly holds a process.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fs from "fs";
import os from "os";
import path from "path";
import { saveEnv } from "@/tests/helpers/env";
import { runScopesGone, unitGone } from "@/lib/coding-run-unit";

const UNIT = "clawbox-run-run-aaaaaaaa-abc.scope";

let base: string;
let restore: () => void;

/** A `systemctl` answering `is-active` with `state`, and `show -p ControlGroup` with `group` (null: it cannot be asked). */
function fakeSystemctl(state: string, group: string | null): void {
  fs.writeFileSync(path.join(base, "systemctl"), [
    "#!/usr/bin/env bash",
    `if [ "$2" = "is-active" ]; then echo ${JSON.stringify(state)}; [ ${JSON.stringify(state)} = active ] && exit 0; exit 3; fi`,
    group === null
      ? 'if [ "$2" = "show" ]; then echo "Failed to connect to bus" >&2; exit 1; fi'
      : `if [ "$2" = "show" ]; then echo ${JSON.stringify(group)}; exit 0; fi`,
    "exit 1",
  ].join("\n"), { mode: 0o755 });
}

/** This process's own cgroup — v2 (or a hybrid host's unified one), else v1's systemd one. */
function ownCgroup(): string | null {
  const lines = fs.readFileSync("/proc/self/cgroup", "utf-8").split("\n");
  const line = lines.find((l) => l.startsWith("0::")) ?? lines.find((l) => l.includes(":name=systemd:"));
  return line ? line.slice(line.indexOf(":", line.indexOf(":") + 1) + 1).trim() : null;
}

beforeEach(() => {
  restore = saveEnv("PATH");
  base = fs.mkdtempSync(path.join(os.tmpdir(), "coding-run-unit-gone-"));
  process.env.PATH = `${base}:${process.env.PATH ?? "/usr/bin:/bin"}`;
});

afterEach(() => {
  restore();
  fs.rmSync(base, { recursive: true, force: true });
});

describe("unitGone", () => {
  it("is true for an inactive scope, and false for one still on its way out", async () => {
    fakeSystemctl("inactive", "");
    expect(await unitGone(UNIT)).toBe(true);
    fakeSystemctl("deactivating", "");
    expect(await unitGone(UNIT)).toBe(false);
  });

  it("is false for a failed scope that still holds a process", async () => {
    const group = ownCgroup();
    expect(group).toBeTruthy();
    fakeSystemctl("failed", group);
    expect(await unitGone(UNIT)).toBe(false);
  });

  it("is false for a failed scope empty in the first hierarchy mounted but holding a process in a later one", async () => {
    // A hybrid v1 host: the v2 root and v1's systemd hierarchy are both mounted
    // (the unified one is not), and only the systemd one still lists a pid.
    const group = "/clawbox-test-hybrid.scope";
    fakeSystemctl("failed", group);
    const mounted = new Map([
      [path.join("/sys/fs/cgroup", "cgroup.procs"), true],
      [path.join("/sys/fs/cgroup/unified", "cgroup.procs"), false],
      [path.join("/sys/fs/cgroup/systemd", "cgroup.procs"), true],
    ]);
    const procs = new Map([
      [path.join("/sys/fs/cgroup", group, "cgroup.procs"), ""],
      [path.join("/sys/fs/cgroup/systemd", group, "cgroup.procs"), "4242\n"],
    ]);
    const existsSync = fs.existsSync;
    const readFile = fs.promises.readFile;
    vi.spyOn(fs, "existsSync").mockImplementation((p) => mounted.get(String(p)) ?? existsSync(p));
    vi.spyOn(fs.promises, "readFile").mockImplementation(((p: string, ...rest: unknown[]) => {
      const held = procs.get(String(p));
      return held !== undefined ? Promise.resolve(held) : (readFile as (...a: unknown[]) => Promise<unknown>)(p, ...rest);
    }) as typeof fs.promises.readFile);
    expect(await unitGone(UNIT)).toBe(false);
  });

  it("is true for a failed scope with nothing left in it: no cgroup on systemd's books, or one gone from the host", async () => {
    fakeSystemctl("failed", "");
    expect(await unitGone(UNIT)).toBe(true);
    fakeSystemctl("failed", "/clawbox-test-no-such-cgroup.scope");
    expect(await unitGone(UNIT)).toBe(true);
  });

  it("is null for a failed scope whose cgroup systemd could not name: could not look is not gone", async () => {
    fakeSystemctl("failed", null);
    expect(await unitGone(UNIT)).toBeNull();
  });
});

/** A `systemctl` listing `units` (name and state) for `list-units`, and answering `is-active` for each; null: the list cannot be had. */
function fakeSystemctlList(units: [string, string][] | null): void {
  const states = (units ?? []).map(([unit, state]) => `if [ "$2" = "is-active" ] && [ "$3" = ${JSON.stringify(unit)} ]; then echo ${JSON.stringify(state)}; exit 3; fi`);
  fs.writeFileSync(path.join(base, "systemctl"), [
    "#!/usr/bin/env bash",
    units === null
      ? 'if [ "$2" = "list-units" ]; then echo "Failed to connect to bus" >&2; exit 1; fi'
      : `if [ "$2" = "list-units" ]; then printf '%b' ${JSON.stringify(units.map(([unit, state]) => `${unit} loaded ${state} dead /usr/bin/true\n`).join(""))}; exit 0; fi`,
    ...states,
    'if [ "$2" = "show" ]; then echo ""; exit 0; fi',
    "exit 1",
  ].join("\n"), { mode: 0o755 });
}

describe("runScopesGone", () => {
  it("is true when systemd lists no scope under the run's name, or only stopped ones", async () => {
    fakeSystemctlList([]);
    expect(await runScopesGone("run-aaaaaaaa")).toBe(true);
    fakeSystemctlList([["clawbox-run-run-aaaaaaaa-abc.scope", "inactive"], ["clawbox-run-run-aaaaaaaa-abd.scope", "failed"]]);
    expect(await runScopesGone("run-aaaaaaaa")).toBe(true);
  });

  it("is false when any scope under the run's name is still on its way out", async () => {
    fakeSystemctlList([["clawbox-run-run-aaaaaaaa-abc.scope", "inactive"], ["clawbox-run-run-aaaaaaaa-abd.scope", "deactivating"]]);
    expect(await runScopesGone("run-aaaaaaaa")).toBe(false);
  });

  it("is null when systemd could not be asked: could not look is not gone", async () => {
    fakeSystemctlList(null);
    expect(await runScopesGone("run-aaaaaaaa")).toBeNull();
  });
});
