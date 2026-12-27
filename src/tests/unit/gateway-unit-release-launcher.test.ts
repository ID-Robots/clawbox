import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";

/**
 * openclaw#211777: after OpenClaw's own updater converts the npm install into a
 * releases tree, it leaves `.openclaw-launcher` beside the npm package naming
 * the release launcher, and the npm CLI forwards into that release in-process.
 * A unit whose ExecStart still names the npm path then starts the release's
 * worker module while its service layout reports the npm package's version;
 * the gateway sees installation drift and refuses every shared-state open
 * ("Shared-state worker policy changed while its actor is in use") from
 * startup. 2026-12-20: core 2026.12.16 under a 2026.12.6 pin, Discord ingress
 * for pika and fennec stuck, neither answered until the unit named the launcher.
 *
 * step_gateway_setup copies the template on every update, so the rewrite has
 * to happen there, from the marker OpenClaw writes, and only while it is there.
 */
vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });

const REPO = path.resolve(__dirname, "../../..");
const read = (rel: string) => fs.readFileSync(path.join(REPO, rel), "utf-8");
const INSTALL_SH = read("install.sh");
const GATEWAY_UNIT = read("config/clawbox-gateway.service");

const NPM_EXEC = "ExecStart=/home/clawbox/.npm-global/bin/openclaw gateway --allow-unconfigured --bind lan";
const TEMPLATE_ARGS = "gateway --allow-unconfigured --bind lan";

function extractFunction(name: string): string {
  const start = INSTALL_SH.indexOf(`${name}() {`);
  if (start < 0) throw new Error(`${name} not found in install.sh`);
  const end = INSTALL_SH.indexOf("\n}", start);
  if (end < 0) throw new Error(`${name} has no closing brace`);
  return `${INSTALL_SH.slice(start, end)}\n}`;
}

/** Runs the shipped functions against a temp unit, returning what it holds. */
function pointUnit(markerContent: string | null): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "clawbox-gw-launcher-"));
  try {
    const launcher = path.join(dir, "openclaw-launcher.mjs");
    fs.writeFileSync(launcher, "// launcher\n");
    const pkg = path.join(dir, "npm", "lib", "node_modules", "openclaw");
    fs.mkdirSync(pkg, { recursive: true });
    if (markerContent !== null) {
      fs.writeFileSync(path.join(pkg, ".openclaw-launcher"), markerContent.replace("$LAUNCHER", launcher));
    }
    const unit = path.join(dir, "clawbox-gateway.service");
    fs.writeFileSync(unit, GATEWAY_UNIT);
    const script = [
      "set -euo pipefail",
      extractFunction("gateway_unit_release_launcher"),
      extractFunction("gateway_unit_point_at_release_launcher"),
      `NPM_PREFIX="${path.join(dir, "npm")}" gateway_unit_point_at_release_launcher "${unit}"`,
    ].join("\n");
    const r = spawnSync("bash", ["-c", script], { encoding: "utf-8" });
    expect(r.status, r.stderr).toBe(0);
    return fs.readFileSync(unit, "utf-8");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

describe("clawbox-gateway.service runs OpenClaw's release launcher when the npm tree forwards to it", () => {
  it("keeps the npm shim as the template's ExecStart, which gateway_setup copies and rewrites", () => {
    expect(GATEWAY_UNIT).toContain(NPM_EXEC);
    expect(INSTALL_SH).toContain('cp "$SRC_DIR/config/clawbox-gateway.service" /etc/systemd/system/');
    expect(INSTALL_SH).toContain('gateway_unit_point_at_release_launcher /etc/systemd/system/clawbox-gateway.service');
  });

  it("runs the launcher the .openclaw-launcher marker names, keeping the template's arguments", () => {
    const out = pointUnit("$LAUNCHER\n");
    const launcher = out.split("\n").find((l) => l.startsWith("ExecStart="))?.split(" ")[1] ?? "";
    expect(launcher).toMatch(/\/openclaw-launcher\.mjs$/);
    expect(out).toContain(`ExecStart=/usr/bin/node ${launcher} ${TEMPLATE_ARGS}`);
    expect(out).not.toContain(NPM_EXEC);
    // the rest of the unit is left as copied
    expect(out).toContain("ExecStartPre=/home/clawbox/clawbox/scripts/gateway-pre-start.sh");
    expect(out).toContain("Restart=always");
  });

  it("leaves the npm ExecStart alone when there is no marker", () => {
    expect(pointUnit(null)).toContain(NPM_EXEC);
  });

  it("leaves the npm ExecStart alone when the marker names a launcher that is not there", () => {
    expect(pointUnit("/nonexistent/openclaw-launcher.mjs\n")).toContain(NPM_EXEC);
  });
});
