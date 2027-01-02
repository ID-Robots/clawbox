import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import path from "node:path";

import { testEnv } from "@/tests/helpers/env";

// Starts a real process (bash / python3 / node): vitest's defaults are not
// enough on a loaded CI runner (src/tests/unit/test-timeout-hygiene.test.ts).
vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });

// The gateway boot step that installs `clawbox-risky-commands`, the question
// before a risky command: copied out of the checkout on every boot like the
// path guard, enabled, and the copy proved. The step is cut out of the SHIPPED
// script, never retyped.

const REPO = path.resolve(process.cwd());
const PLUGIN_ID = "clawbox-risky-commands";

const hasPython3 = spawnSync("python3", ["--version"], { stdio: "ignore" }).status === 0;
const hasBash = spawnSync("bash", ["--version"], { stdio: "ignore" }).status === 0;
const d = hasPython3 && hasBash ? describe : describe.skip;

function section(src: string, from: string, to: string): string {
  const start = src.indexOf(from);
  const end = src.indexOf(to, start);
  if (start < 0 || end < 0) throw new Error(`${from.trim()} is not in gateway-pre-start.sh`);
  return src.slice(start, end);
}

function block(): string {
  const src = readFileSync(path.join(REPO, "scripts/gateway-pre-start.sh"), "utf-8");
  return [
    section(src, "# ── Installing a ClawBox hook plugin into ~/.openclaw/extensions ", "# ── The protected-path deny hook "),
    section(src, "# ── The question before a risky command ", "# ── Field cleanup: retired ClawBox plugins "),
  ].join("\n");
}

let dir: string;
let root: string;
let openclawHome: string;
let configPath: string;

function run() {
  const program = [
    "set -euo pipefail",
    `CLAWBOX_ROOT=${JSON.stringify(root)}`,
    `OPENCLAW_CONFIG=${JSON.stringify(configPath)}`,
    `OPENCLAW_HOME_DIR=${JSON.stringify(openclawHome)}`,
    block(),
  ].join("\n");
  const r = spawnSync("bash", ["-c", program], { encoding: "utf-8", env: testEnv({ PATH: process.env.PATH ?? "/usr/bin:/bin" }), timeout: 60_000 });
  return { status: r.status ?? -1, stderr: r.stderr ?? "" };
}

const entry = () => JSON.parse(readFileSync(configPath, "utf-8")).plugins?.entries?.[PLUGIN_ID];
const installed = () => {
  const target = path.join(openclawHome, "extensions", PLUGIN_ID);
  return existsSync(target) ? readdirSync(target).sort() : [];
};

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), "clawbox-risky-install-"));
  root = path.join(dir, "clawbox");
  openclawHome = path.join(dir, ".openclaw");
  configPath = path.join(openclawHome, "openclaw.json");
  cpSync(path.join(REPO, "scripts/openclaw-plugins", PLUGIN_ID), path.join(root, "scripts/openclaw-plugins", PLUGIN_ID), { recursive: true });
  mkdirSync(openclawHome, { recursive: true });
  writeFileSync(configPath, "{}");
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

d("the risky-command plugin install", () => {
  it("copies the whole plugin, enables it, and is silent when the copy works", () => {
    expect(run()).toEqual({ status: 0, stderr: "" });
    expect(installed()).toEqual(readdirSync(path.join(REPO, "scripts/openclaw-plugins", PLUGIN_ID)).sort());
    expect(entry()).toEqual({ enabled: true });
  });

  it("is there again on the first boot after an update or a factory reset", () => {
    run();
    rmSync(path.join(openclawHome, "extensions"), { recursive: true });
    writeFileSync(configPath, "{}");
    expect(run().status).toBe(0);
    expect(installed()).toContain("index.mjs");
    expect(entry()).toEqual({ enabled: true });
  });

  it("says so, and lets the gateway start, when the copy would not ask", () => {
    const table = path.join(root, "scripts/openclaw-plugins", PLUGIN_ID, "risky-commands.mjs");
    writeFileSync(table, "export const riskOf = () => null;\n");
    const r = run();
    expect(r.status).toBe(0);
    expect(r.stderr).toMatch(/WARNING: the installed clawbox-risky-commands plugin did not load/);
  });
});
