import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import path from "node:path";

// Starts a real process (bash / python3): vitest's 5 s test and 10 s hook
// defaults are not enough on a loaded CI runner. See
// src/tests/unit/test-timeout-hygiene.test.ts.
vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });

/**
 * TASK-3656: scripts/gateway-pre-start.sh registers Sculta (npm `sculta-3d`,
 * GPL-3.0-or-later, run as its own process) as `mcp.servers.sculta` in
 * openclaw.json, so the assistant can make 3D models. Pinned: the entry runs the
 * pinned package with node, rooted first in the owner's ~/Documents/3D-Models
 * and then in the chat's media tree (where a preview PNG must be for the chat to
 * show it), both folders exist before the server starts, every other key is
 * kept, a second run writes nothing, and a missing package drops only our own
 * entry.
 */

const PRE_START = readFileSync(path.resolve(process.cwd(), "scripts/gateway-pre-start.sh"), "utf-8");

const canRun =
  process.platform !== "win32"
  && spawnSync("bash", ["-c", "true"], { stdio: "ignore" }).status === 0
  && spawnSync("python3", ["--version"], { stdio: "ignore" }).status === 0;

/** Slice a region of the shipped script by its first and last line. */
function block(fromLine: string, toLine: string): string {
  const start = PRE_START.indexOf(fromLine);
  if (start < 0) throw new Error(`slice start not found: ${fromLine}`);
  const end = PRE_START.indexOf(toLine, start);
  if (end < 0) throw new Error(`slice end not found: ${toLine}`);
  return PRE_START.slice(start, end + toLine.length);
}

let root: string;
let home: string;
let state: string;
let configPath: string;
let entry: string;
let node: string;

beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), "clawbox-sculta-"));
  home = path.join(root, "home");
  state = path.join(home, ".openclaw");
  mkdirSync(state, { recursive: true });
  configPath = path.join(state, "openclaw.json");
  entry = path.join(root, "clawbox", "node_modules", "sculta-3d", "bin", "sculta-mcp.mjs");
  mkdirSync(path.dirname(entry), { recursive: true });
  writeFileSync(entry, "// stand-in\n");
  node = path.join(root, "node");
  writeFileSync(node, "#!/bin/sh\nexit 0\n");
  chmodSync(node, 0o755);
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

function run(): { status: number | null; out: string } {
  const file = path.join(root, "block.sh");
  writeFileSync(file, [
    "#!/usr/bin/env bash",
    "set -euo pipefail",
    `CLAWBOX_ROOT=${JSON.stringify(path.join(root, "clawbox"))}`,
    `CLAWBOX_HOME_DIR=${JSON.stringify(home)}`,
    `OPENCLAW_CONFIG=${JSON.stringify(configPath)}`,
    `OPENCLAW_STATE_DIR=${JSON.stringify(state)}`,
    `CLAWBOX_SCULTA_NODE=${JSON.stringify(node)}`,
    block('CLAWBOX_SCULTA_ENTRY="${CLAWBOX_SCULTA_ENTRY:-', 'the 3D modelling tools are unavailable this boot" >&2\nfi'),
    'echo "REACHED_END=1"',
  ].join("\n") + "\n");
  chmodSync(file, 0o755);
  const r = spawnSync("bash", [file], { encoding: "utf-8", timeout: 30_000 });
  return { status: r.status, out: `${r.stdout ?? ""}${r.stderr ?? ""}` };
}

function servers(): Record<string, unknown> | undefined {
  const cfg = JSON.parse(readFileSync(configPath, "utf-8")) as { mcp?: { servers?: Record<string, unknown> } };
  return cfg.mcp?.servers;
}

describe.skipIf(!canRun)("gateway-pre-start.sh — the Sculta MCP server", () => {
  it("registers sculta beside the other servers, rooted in ~/Documents/3D-Models and the chat's media tree", () => {
    writeFileSync(configPath, JSON.stringify({
      gateway: { port: 18789 },
      mcp: { sessionIdleTtlMs: 900000, servers: { clawbox: { command: "/bun", args: ["run", "/mcp.ts"] } } },
    }, null, 2));
    const r = run();
    expect(r.status, r.out).toBe(0);
    expect(r.out).toContain("REACHED_END=1");
    const models = path.join(home, "Documents", "3D-Models");
    const previews = path.join(state, "media", "3d-previews");
    expect(servers()).toEqual({
      clawbox: { command: "/bun", args: ["run", "/mcp.ts"] },
      sculta: { command: node, args: [entry, "--root", models, "--root", previews] },
    });
    expect(statSync(models).isDirectory()).toBe(true);
    expect(statSync(previews).isDirectory()).toBe(true);
    expect(r.out).toMatch(/Registered the Sculta MCP server/);
  });

  it("writes nothing on the next boot", () => {
    writeFileSync(configPath, JSON.stringify({ gateway: { port: 18789 } }));
    run();
    const first = readFileSync(configPath, "utf-8");
    const r = run();
    expect(r.status, r.out).toBe(0);
    expect(readFileSync(configPath, "utf-8")).toBe(first);
    expect(r.out).toMatch(/Sculta MCP server registration already current/);
  });

  it("drops its own entry when the package is gone, and leaves someone else's sculta alone", () => {
    writeFileSync(configPath, JSON.stringify({ gateway: { port: 18789 } }));
    run();
    expect(servers()?.sculta).toBeTruthy();
    rmSync(path.join(root, "clawbox", "node_modules"), { recursive: true, force: true });
    const r = run();
    expect(r.status, r.out).toBe(0);
    expect(servers()?.sculta).toBeUndefined();
    expect(r.out).toMatch(/WARN: Sculta .* missing/);

    const foreign = JSON.stringify({ mcp: { servers: { sculta: { command: "npx", args: ["-y", "sculta-3d"] } } } }, null, 2);
    writeFileSync(configPath, foreign);
    run();
    expect(readFileSync(configPath, "utf-8")).toBe(foreign);
  });

  it("never overwrites an owner's own sculta entry, and refreshes one from an earlier install root", () => {
    const foreign = JSON.stringify({ mcp: { servers: { sculta: { command: "npx", args: ["-y", "sculta-3d"] } } } }, null, 2);
    writeFileSync(configPath, foreign);
    const r = run();
    expect(r.status, r.out).toBe(0);
    expect(readFileSync(configPath, "utf-8")).toBe(foreign);
    expect(r.out).toMatch(/sculta of their own; leaving it/);

    const models = path.join(home, "Documents", "3D-Models");
    const previews = path.join(state, "media", "3d-previews");
    writeFileSync(configPath, JSON.stringify({ mcp: { servers: { sculta: {
      command: "/old/node",
      args: ["/old/clawbox/node_modules/sculta-3d/bin/sculta-mcp.mjs", "--root", models, "--root", previews],
    } } } }));
    run();
    expect(servers()?.sculta).toEqual({ command: node, args: [entry, "--root", models, "--root", previews] });
  });

  it("leaves the launcher with roots of the owner's own alone, with the package there or gone", () => {
    const owners = JSON.stringify({ mcp: { servers: { sculta: {
      command: "/usr/bin/node",
      args: ["/opt/owner-proj/node_modules/sculta-3d/bin/sculta-mcp.mjs", "--root", "/opt/owner-cad"],
    } } } }, null, 2);
    writeFileSync(configPath, owners);
    let r = run();
    expect(r.status, r.out).toBe(0);
    expect(readFileSync(configPath, "utf-8")).toBe(owners);
    expect(r.out).toMatch(/sculta of their own; leaving it/);

    rmSync(path.join(root, "clawbox", "node_modules"), { recursive: true, force: true });
    r = run();
    expect(r.status, r.out).toBe(0);
    expect(readFileSync(configPath, "utf-8")).toBe(owners);
  });

  it("registers nothing when the node path is not an executable file, and drops its own entry", () => {
    writeFileSync(configPath, JSON.stringify({ gateway: { port: 18789 } }));
    run();
    expect(servers()?.sculta).toBeTruthy();
    chmodSync(node, 0o644);
    const r = run();
    expect(r.status, r.out).toBe(0);
    expect(servers()?.sculta).toBeUndefined();
    expect(r.out).toMatch(/WARN: Sculta .* missing/);
  });

  it("creates no config when there is none", () => {
    const r = run();
    expect(r.status, r.out).toBe(0);
    expect(existsSync(configPath)).toBe(false);
  });
});
