/**
 * @vitest-environment node
 *
 * TASK-3480: a trial clone's first chat is the assistant's introduction. The
 * build's own gateway starts may leave the workspace seeded, retired or full of
 * OpenClaw's templates, so scripts/trial/build-image.sh's snapshot cleanup
 * (fresh_first_chat_workspace) empties what the seed's freshness test looks
 * at, and the clone's first gateway start (scripts/gateway-pre-start.sh, with
 * setup complete and the image's marker) seeds the ritual again. Both halves
 * run here as shipped, under real bash.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// Starts real bash: see src/tests/unit/test-timeout-hygiene.test.ts.
vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });

const REPO = process.cwd();
const BUILD = fs.readFileSync(path.join(REPO, "scripts", "trial", "build-image.sh"), "utf-8");
const PRESTART = fs.readFileSync(path.join(REPO, "scripts", "gateway-pre-start.sh"), "utf-8");
const RITUAL = fs.readFileSync(path.join(REPO, "config", "clawbox-bootstrap.md"), "utf-8");
const NL = String.fromCharCode(10);

function shellFunction(name: string): string {
  const start = BUILD.indexOf(`${name}() {`);
  if (start < 0) throw new Error(`${name} not found in build-image.sh`);
  return BUILD.slice(start, BUILD.indexOf(`${NL}}`, start) + 2);
}

function seedBlock(): string {
  const open = "# --- clawbox bootstrap seed ---";
  const from = PRESTART.indexOf(open);
  const to = PRESTART.indexOf("# --- end clawbox bootstrap seed ---");
  if (from < 0 || to < from) throw new Error("the bootstrap seed block is missing from gateway-pre-start.sh");
  return PRESTART.slice(from + open.length, to);
}

let tmp: string;
let home: string;
let ws: string;

beforeEach(() => {
  tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "build-image-first-chat-")));
  home = path.join(tmp, "home");
  ws = path.join(home, ".openclaw", "workspace");
  fs.mkdirSync(ws, { recursive: true });
});

afterEach(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

function bash(script: string, env: Record<string, string> = {}) {
  const r = spawnSync("bash", ["-c", script], {
    encoding: "utf-8",
    cwd: REPO,
    env: { NODE_ENV: "test", PATH: process.env.PATH ?? "", HOME: home, ...env },
  });
  return { status: r.status ?? -1, out: `${r.stdout}${r.stderr}` };
}

function cleanUp() {
  return bash([
    "set -euo pipefail",
    `CLAWBOX_HOME=${JSON.stringify(home)}`,
    'say() { echo "[build-image] $*"; }',
    'die() { echo "[build-image] Error: $*" >&2; exit 1; }',
    // runuser in the image; the test's own account here.
    'as_clawbox() { "$@"; }',
    shellFunction("fresh_first_chat_workspace"),
    "fresh_first_chat_workspace",
  ].join(NL));
}

function cloneFirstStart() {
  const store = path.join(tmp, "config.json");
  const marker = path.join(tmp, "trial-image");
  fs.writeFileSync(store, JSON.stringify({ setup_complete: true }, null, 2));
  fs.writeFileSync(marker, "TRIAL_IMAGE_BRANCH=main\n");
  return bash(`set -euo pipefail${NL}${seedBlock()}`, {
    CLAWBOX_ROOT: REPO,
    CLAWBOX_WORKSPACE: ws,
    CLAWBOX_DEVICE_STORE: store,
    CLAWBOX_TRIAL_IMAGE_MARKER: marker,
  });
}

describe("build-image.sh fresh_first_chat_workspace (TASK-3480)", () => {
  it("leaves a workspace the clone's first gateway start seeds the ritual into", () => {
    // What the build VM's gateway may have left: a retired ritual, the USER.md
    // that retirement starts, OpenClaw's templates and their memory.
    for (const name of ["USER.md", "IDENTITY.md", "SOUL.md", "AGENTS.md", "MEMORY.md", "BOOTSTRAP.md", "CLAWBOX.md"]) {
      fs.writeFileSync(path.join(ws, name), `# ${name}\n`);
    }
    fs.mkdirSync(path.join(ws, "memory"));
    fs.writeFileSync(path.join(ws, "memory", "2026-12-12.md"), "note\n");
    fs.mkdirSync(path.join(ws, ".clawbox-retired"));
    fs.writeFileSync(path.join(ws, ".clawbox-retired", "BOOTSTRAP.md"), RITUAL);
    fs.mkdirSync(path.join(ws, "skills", "weather"), { recursive: true });
    fs.mkdirSync(path.join(ws, "scripts"));
    fs.writeFileSync(path.join(ws, "scripts", "speak.sh"), "#!/bin/sh\n");

    const r = cleanUp();
    expect(r.status, r.out).toBe(0);
    expect(fs.readdirSync(ws).sort()).toEqual(["CLAWBOX.md", "scripts", "skills"]);

    const start = cloneFirstStart();
    expect(start.status, start.out).toBe(0);
    expect(fs.readFileSync(path.join(ws, "BOOTSTRAP.md"), "utf-8")).toBe(RITUAL);
    expect(fs.existsSync(path.join(ws, "USER.md"))).toBe(false);
  });

  it("is a no-op when the build never made a workspace", () => {
    fs.rmSync(path.join(home, ".openclaw"), { recursive: true, force: true });
    const r = cleanUp();
    expect(r.status, r.out).toBe(0);
    expect(fs.existsSync(ws)).toBe(false);
  });
});
