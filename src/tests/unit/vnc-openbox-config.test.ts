import { spawnSync } from "child_process";
import fs from "fs";
import os from "os";
import path from "path";
import { describe, expect, it, vi } from "vitest";

// The taskbar tests start a real bash: both ceilings (test-timeout-hygiene.test.ts).
vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });

describe("VNC desktop config", () => {
  it("does not bind client-area left clicks in the generated Openbox config", () => {
    const script = fs.readFileSync(
      path.join(process.cwd(), "scripts", "start-vnc.sh"),
      "utf8",
    );

    expect(script).not.toContain('<context name="Client">\n      <mousebind button="Left" action="Press"><action name="Focus"/><action name="Raise"/></mousebind>');
    expect(script).not.toContain('<context name="Frame">\n      <mousebind button="Left" action="Press"><action name="Focus"/><action name="Raise"/></mousebind>');
  });

  it("uses xset readiness checks instead of requiring xdpyinfo on fresh installs", () => {
    const script = fs.readFileSync(
      path.join(process.cwd(), "scripts", "start-vnc.sh"),
      "utf8",
    );

    expect(script).toContain("xset -display");
    expect(script).not.toContain("xdpyinfo");
  });

  it("records the active VNC display and reapplies the ClawBox desktop theme", () => {
    const script = fs.readFileSync(
      path.join(process.cwd(), "scripts", "start-vnc.sh"),
      "utf8",
    );

    expect(script).toContain("vnc-display.env");
    expect(script).toContain("record_vnc_display");
    expect(script).toContain("apply-desktop-theme.sh");
  });

  it("restarts the VNC services during the vnc_install step so config changes apply immediately", () => {
    const installScript = fs.readFileSync(
      path.join(process.cwd(), "install.sh"),
      "utf8",
    );

    // Validate vnc_install still wraps the apt prerequisite + service restart,
    // AND the restart sits inside the function body. The trailing `\n}\n`
    // anchors the closing brace so the regex can't stretch across the whole
    // script and accidentally match a restart in some other function.
    expect(installScript).toMatch(
      /step_vnc_install\(\) \{[\s\S]*?wait_for_apt[\s\S]*?systemctl restart clawbox-vnc\.service clawbox-websockify\.service[\s\S]*?\n\}\n/,
    );
  });

  it("exposes the updater bootstrap step through the root step dispatcher", () => {
    const installScript = fs.readFileSync(
      path.join(process.cwd(), "install.sh"),
      "utf8",
    );

    expect(installScript).toContain("step_bootstrap_updater()");
    expect(installScript).toContain("bootstrap_updater apt_update nvidia_jetpack");
  });

  it("schedules a one-time VNC bring-up on the first reboot after install", () => {
    const installScript = fs.readFileSync(
      path.join(process.cwd(), "install.sh"),
      "utf8",
    );

    expect(installScript).toContain("clawbox-firstboot-vnc.service");
    expect(installScript).toContain("ensure-vnc-on-first-boot.pending");
    expect(installScript).toContain("systemctl enable clawbox-vnc.service clawbox-websockify.service clawbox-firstboot-vnc.service");
  });

  it("installs the ClawBox desktop theme during the main installer flow", () => {
    const installScript = fs.readFileSync(
      path.join(process.cwd(), "install.sh"),
      "utf8",
    );

    expect(installScript).toContain("step_desktop_theme");
    expect(installScript).toContain("Applying ClawBox desktop theme");
    expect(installScript).toContain("clawbox-desktop-theme.desktop");
  });

  describe("taskbar (tint2)", () => {
    const read = (...file: string[]) => fs.readFileSync(path.join(process.cwd(), ...file), "utf8");
    const script = read("scripts", "start-vnc.sh");
    const block = /^if command -v tint2 [\s\S]*?^fi$/m.exec(script)?.[0] ?? "";

    /** The taskbar block, run with tint2 and pkill as stubs: no real process is started or stopped. */
    function runBlock(tint2: "ok" | "crashes" | "missing") {
      const home = fs.mkdtempSync(path.join(os.tmpdir(), "clawbox-taskbar-"));
      try {
        const calls = path.join(home, "calls");
        const r = spawnSync("bash", ["-c", [
          "set -uo pipefail",
          'tint2() { echo "tint2 $*" >> "$CALLS"; return "$TINT2_RC"; }',
          'pkill() { echo "pkill $*" >> "$CALLS"; return 1; }',
          tint2 === "missing" ? "command() { return 1; }" : "",
          block,
          "echo desktop goes on",
          "wait",
        ].join("\n")], {
          encoding: "utf8",
          env: { ...process.env, HOME: home, CALLS: calls, TINT2_RC: tint2 === "crashes" ? "1" : "0" },
        });
        const config = path.join(home, ".config", "clawbox", "taskbar.tint2rc");
        return {
          stdout: r.stdout,
          calls: fs.existsSync(calls) ? fs.readFileSync(calls, "utf8").replaceAll(home, "~").trim().split("\n") : [],
          config: fs.existsSync(config) ? fs.readFileSync(config, "utf8") : "",
        };
      } finally {
        fs.rmSync(home, { recursive: true, force: true });
      }
    }

    it("starts after openbox and before x11vnc, never on the :0 mirror path", () => {
      expect(block).not.toBe("");
      const at = script.indexOf(block);
      expect(at).toBeGreaterThan(script.indexOf("exec x11vnc -display :0 "));
      expect(at).toBeGreaterThan(script.indexOf('openbox --config-file "$OB_CONFIG_DIR/rc.xml" &'));
      expect(at).toBeLessThan(script.indexOf('exec x11vnc -display ":${VDISPLAY}"'));
    });

    it("removes the bar of an earlier run first, then starts one with the ClawBox config", () => {
      const { calls, config } = runBlock("ok");

      expect(calls).toEqual([
        "pkill -KILL -f ^tint2 -c ~/.config/clawbox/taskbar.tint2rc$",
        "tint2 -c ~/.config/clawbox/taskbar.tint2rc",
      ]);
      for (const line of [
        "panel_items = TSC",
        "panel_size = 100% 40",
        "panel_position = bottom center horizontal",
        "panel_layer = top",
        "strut_policy = follow_size",
        "mouse_left = toggle_iconify",
        "mouse_middle = none",
        "mouse_right = close",
        "time1_format = %H:%M",
      ]) {
        expect(config.split("\n")).toContain(line);
      }
    });

    it("lets the desktop go on when tint2 crashes or is not installed", () => {
      expect(runBlock("crashes").stdout).toBe("desktop goes on\n");
      expect(runBlock("missing")).toEqual({ stdout: "desktop goes on\n", calls: [], config: "" });
    });

    it("is installed wherever the VNC packages are, and without failing an update", () => {
      const vncPackages = /apt-get install -y -qq[\s\\]+x11vnc xvfb [^\n]*(?:\\\n[^\n]*)?\btint2\n/;
      expect(read("install.sh")).toMatch(vncPackages);
      expect(read("install-x64.sh")).toMatch(vncPackages);
      expect(read("scripts", "x64-migration", "clawbox-x64-step.sh")).toMatch(vncPackages);
      const refresh = /^step_vnc_refresh\(\) \{[\s\S]*?^\}$/m.exec(read("install.sh"))?.[0];
      expect(refresh).toContain("apt-get install -y -qq tint2 || true\n");
    });
  });
});
