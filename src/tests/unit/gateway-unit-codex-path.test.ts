import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

/**
 * TASK-3485: the core's Codex plugin runs a model on an installed Codex only
 * when the `codex` on the GATEWAY's PATH is newer than the one it bundles
 * (`@openclaw/codex` 2026.12.6 bundles 0.174.0). The box's pinned Codex
 * (config/codex-target.txt) is ~/.local/bin/codex, and the Jetson unit used to
 * inherit systemd's default PATH, which does not carry it — measured on a lab
 * board: `/usr/local/sbin:…:/bin:/snap/bin`. So gpt-6.3-astra, which needs
 * Codex 0.177.0, failed however current the pin was.
 */
const REPO = process.cwd();
const read = (rel: string) => readFileSync(path.join(REPO, rel), "utf-8");
const GATEWAY_UNIT = read("config/clawbox-gateway.service");
const INSTALL_SH = read("install.sh");

/** The PATH entries the gateway's [Service] sets, in order. */
function servicePath(unit: string): string[] {
  let inside = false;
  const found: string[] = [];
  for (const raw of unit.split("\n")) {
    const line = raw.trim();
    if (/^\[.+\]$/.test(line)) { inside = line === "[Service]"; continue; }
    const m = inside ? /^Environment=PATH=(\S+)$/.exec(line) : null;
    if (m) found.push(m[1]);
  }
  expect(found, "exactly one Environment=PATH line in [Service]").toHaveLength(1);
  return found[0].split(":");
}

describe("clawbox-gateway.service lets the Codex plugin find the pinned Codex", () => {
  it("puts ~/.local/bin on the gateway's PATH, after every directory systemd's default has", () => {
    const dirs = servicePath(GATEWAY_UNIT);
    const systemdDefault = ["/usr/local/sbin", "/usr/local/bin", "/usr/sbin", "/usr/bin", "/sbin", "/bin", "/snap/bin"];
    // Last: nothing the system directories already answer changes.
    expect(dirs).toEqual([...systemdDefault, "/home/clawbox/.local/bin"]);
  });

  it("names the directory install.sh installs the pinned Codex into", () => {
    expect(INSTALL_SH).toContain('CODEX_NATIVE_BIN="$CLAWBOX_HOME/.local/bin/codex"');
    expect(INSTALL_SH).toContain('cp "$SRC_DIR/config/clawbox-gateway.service" /etc/systemd/system/');
  });

  it("is not overridden by a drop-in install.sh writes for the gateway", () => {
    // Drop-ins are read after the unit, and a later Environment=PATH would win.
    expect(INSTALL_SH).not.toMatch(/clawbox-gateway\.service\.d[\s\S]{0,400}Environment=PATH/);
  });
});
