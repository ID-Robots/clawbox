/**
 * `unitGone` (src/lib/coding-run-unit.ts): a run's scope is gone for good only
 * when it is stopped AND nothing is left in it. A scope can fail with
 * processes still in its cgroup — a stop that ran out of time on one that
 * would not die — so `failed` alone is not gone.
 *
 * `systemctl` is a stand-in on PATH; the cgroups read are the host's own: this
 * test process's cgroup is one that certainly holds a process.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import fs from "fs";
import os from "os";
import path from "path";
import { saveEnv } from "@/tests/helpers/env";
import { unitGone } from "@/lib/coding-run-unit";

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
