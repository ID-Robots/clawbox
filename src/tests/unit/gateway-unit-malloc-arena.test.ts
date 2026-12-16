import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

/**
 * TASK-2938: the gateway's glibc allocator is capped at two arenas. Without the
 * cap every worker thread the gateway starts and retires gets an arena of its
 * own, and the native memory left fragmented there kept the gateway's RSS high
 * enough to keep the memory embedder asleep. OpenClaw sets the same value in
 * its own service template from 2026.12.1; this unit is ClawBox's own.
 */
const REPO = process.cwd();
const read = (rel: string) => readFileSync(path.join(REPO, rel), "utf-8");
const GATEWAY_UNIT = read("config/clawbox-gateway.service");
const INSTALL_SH = read("install.sh");

/** The uncommented lines of one `[Section]` of a unit file. */
function section(unit: string, name: string): string[] {
  const out: string[] = [];
  let inside = false;
  for (const raw of unit.split("\n")) {
    const line = raw.trim();
    if (/^\[.+\]$/.test(line)) { inside = line === `[${name}]`; continue; }
    if (inside && line && !line.startsWith("#")) out.push(line);
  }
  return out;
}

describe("clawbox-gateway.service caps glibc malloc arenas", () => {
  it("sets MALLOC_ARENA_MAX=2 in the gateway's own [Service] environment", () => {
    expect(section(GATEWAY_UNIT, "Service")).toContain("Environment=MALLOC_ARENA_MAX=2");
    expect(section(GATEWAY_UNIT, "Unit").join("\n")).not.toContain("MALLOC_ARENA_MAX");
  });

  it("is the unit file gateway_setup installs, so every update delivers the cap", () => {
    expect(INSTALL_SH).toContain('cp "$SRC_DIR/config/clawbox-gateway.service" /etc/systemd/system/');
  });

  it("is not overridden by a drop-in install.sh writes for the gateway", () => {
    // Drop-ins are read after the unit, and a later Environment= wins.
    expect(INSTALL_SH.match(/MALLOC_ARENA_MAX/g) ?? []).toEqual([]);
  });
});
