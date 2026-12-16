/**
 * @vitest-environment node
 *
 * TASK-3481: scripts/trial/build-image.sh's select_google_chrome makes Google
 * Chrome the trial image's browser itself — the launch env file names it, and
 * the record it hands data/config.json tells every clone's web server
 * (src/lib/browser-default.ts) that the decision is made — and, where Chrome
 * is missing, warns loudly, records why and lets the build go on. Runs the
 * real function in bash, a stub standing in for Chrome.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { spawnSync } from "node:child_process";
import fs, { readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { BROWSER_DEFAULT_KEY, asBrowserDefaultRecord } from "@/lib/browser-default";
import { parseBrowserEnv, resolveDesktopBrowserConfig } from "@/lib/desktop-browser-config";
import { testEnv } from "@/tests/helpers/env";

// Starts real bash and python3: see src/tests/unit/test-timeout-hygiene.test.ts.
vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });

const SCRIPT = readFileSync(path.join(process.cwd(), "scripts", "trial", "build-image.sh"), "utf-8");
const NL = String.fromCharCode(10);

function extractShellFunction(name: string): string {
  const start = SCRIPT.indexOf(`${name}() {`);
  if (start < 0) throw new Error(`${name} not found in build-image.sh`);
  const end = SCRIPT.indexOf(`${NL}}`, start);
  return SCRIPT.slice(start, end + 2);
}

const SELECT = extractShellFunction("select_google_chrome");

let tmp: string;
let chrome: string;
let envFile: string;

beforeEach(() => {
  tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "build-image-chrome-")));
  chrome = path.join(tmp, "opt", "google", "chrome", "chrome");
  envFile = path.join(tmp, "home", ".cache", "clawbox", "browser.env");
});

afterEach(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

function fakeChrome(version: string): void {
  fs.mkdirSync(path.dirname(chrome), { recursive: true });
  fs.writeFileSync(chrome, `#!/bin/bash${NL}echo ${JSON.stringify(version)}${NL}`);
  fs.chmodSync(chrome, 0o755);
}

function select(): { status: number; out: string; record: Record<string, unknown> } {
  const script = [
    "set -euo pipefail",
    `GOOGLE_CHROME=${JSON.stringify(chrome)} BROWSER_ENV=${JSON.stringify(envFile)} BROWSER_DEFAULT=""`,
    'say() { echo "[build-image] $*"; }',
    'die() { echo "[build-image] Error: $*" >&2; exit 1; }',
    // runuser in the image; the test's own account here.
    'as_clawbox() { "$@"; }',
    SELECT,
    "select_google_chrome",
    'printf "RECORD=%s\\n" "$BROWSER_DEFAULT"',
  ].join(NL);
  const r = spawnSync("bash", ["-c", script], { encoding: "utf-8", env: testEnv({ PATH: process.env.PATH ?? "", HOME: tmp }) });
  const out = `${r.stdout}${r.stderr}`;
  const line = r.stdout.split(NL).find((l) => l.startsWith("RECORD=")) ?? "RECORD={}";
  return { status: r.status ?? -1, out, record: JSON.parse(line.slice("RECORD=".length)) };
}

describe("build-image.sh select_google_chrome (TASK-3481)", () => {
  it("is the record every clone's web server reads under its own key", () => {
    expect(SCRIPT).toContain(`cfg["${BROWSER_DEFAULT_KEY}"] = dict(json.loads(sys.argv[3]), at=now)`);
    // After the web server's stop, before the config edit that carries the record.
    const stop = SCRIPT.indexOf("systemctl stop clawbox-setup.service");
    const call = SCRIPT.indexOf(`${NL}select_google_chrome${NL}`);
    const edit = SCRIPT.indexOf('"$PROJECT_DIR/src/lib/whats-new.ts" "$BROWSER_DEFAULT"');
    expect(stop).toBeGreaterThan(0);
    expect(call).toBeGreaterThan(stop);
    expect(edit).toBeGreaterThan(call);
  });

  it("selects Google Chrome in the launch env file, keeping its other lines, and records it", () => {
    fakeChrome("Google Chrome 159.0.8154.58");
    fs.mkdirSync(path.dirname(envFile), { recursive: true });
    fs.writeFileSync(envFile, `CLAWBOX_BROWSER_EXECUTABLE='/usr/bin/chromium'${NL}CLAWBOX_BROWSER_START_URL='about:blank'${NL}`);

    const r = select();
    expect(r.status, r.out).toBe(0);
    expect(r.out).not.toContain("WARN");
    const values = parseBrowserEnv(fs.readFileSync(envFile, "utf-8"));
    expect(values.CLAWBOX_BROWSER_START_URL).toBe("about:blank");
    expect(resolveDesktopBrowserConfig(values, {}).executable).toBe(chrome);
    expect(fs.statSync(envFile).mode & 0o777).toBe(0o600);
    expect(asBrowserDefaultRecord({ ...r.record, at: "2026-12-13T00:00:00.000Z" })).toEqual({
      outcome: "selected",
      executable: chrome,
      at: "2026-12-13T00:00:00.000Z",
    });
  });

  it("writes the launch env file where there is none yet", () => {
    fakeChrome("Google Chrome 159.0.8154.58");
    const r = select();
    expect(r.status, r.out).toBe(0);
    expect(fs.readFileSync(envFile, "utf-8")).toBe(`CLAWBOX_BROWSER_EXECUTABLE='${chrome}'${NL}`);
    expect(r.record.outcome).toBe("selected");
  });

  it("warns loudly and records why where Chrome is missing, and the build goes on", () => {
    const r = select();
    expect(r.status, r.out).toBe(0);
    expect(r.out).toContain("WARN: Google Chrome was not installed when this trial image was built");
    expect(fs.existsSync(envFile)).toBe(false);
    expect(asBrowserDefaultRecord({ ...r.record, at: "" })).toEqual({
      outcome: "failed",
      reason: "Google Chrome was not installed when this trial image was built.",
      at: "",
    });
  });

  it("records the Chrome it could not select, so Settings keeps saying why once Chrome is installed", () => {
    fakeChrome("Google Chrome 159.0.8154.58");
    // The launch env file's folder cannot be made: a file stands where it goes.
    fs.mkdirSync(path.dirname(path.dirname(envFile)), { recursive: true });
    fs.writeFileSync(path.dirname(envFile), "");
    const r = select();
    expect(r.status, r.out).toBe(0);
    expect(r.out).toContain("WARN: the trial image could not select Google Chrome");
    expect(asBrowserDefaultRecord({ ...r.record, at: "" })).toEqual({
      outcome: "failed",
      reason: "the trial image could not select Google Chrome.",
      executable: chrome,
      at: "",
    });
  });

  it("never takes Chrome for Testing for Google Chrome", () => {
    fakeChrome("Google Chrome for Testing 159.0.8154.58");
    const r = select();
    expect(r.status, r.out).toBe(0);
    expect(r.out).toContain("WARN");
    expect(r.record.outcome).toBe("failed");
    expect(r.record.executable).toBeUndefined();
    expect(fs.existsSync(envFile)).toBe(false);
  });
});
