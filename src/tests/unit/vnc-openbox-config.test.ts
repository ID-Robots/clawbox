import { spawnSync } from "child_process";
import fs from "fs";
import os from "os";
import path from "path";
import { describe, expect, it, vi } from "vitest";

import { testEnv } from "@/tests/helpers/env";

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

  const read = (...file: string[]) => fs.readFileSync(path.join(process.cwd(), ...file), "utf8");

  describe("taskbar (tint2)", () => {
    const script = read("scripts", "start-vnc.sh");
    const block = /^if command -v tint2 [\s\S]*?^fi$/m.exec(script)?.[0] ?? "";

    /** The taskbar block, run with tint2 and pkill as stubs: no real process is started or stopped. */
    function runBlock(tint2: "ok" | "crashes" | "missing") {
      const home = fs.mkdtempSync(path.join(os.tmpdir(), "clawbox+taskbar-"));
      try {
        const calls = path.join(home, "calls");
        const r = spawnSync("bash", ["-c", [
          "set -uo pipefail",
          'tint2() { echo "tint2 $*" >> "$CALLS"; return "$TINT2_RC"; }',
          // Matches as pkill -f does, against the command line of the bar an earlier run left.
          'pkill() { [[ "tint2 -c $TINT2_CONFIG" =~ $3 ]] && echo "pkill $1 $2 the earlier bar" >> "$CALLS"; return 1; }',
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
        "pkill -KILL -f the earlier bar",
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
  });

  describe("wallpaper (feh)", () => {
    const theme = read("scripts", "apply-desktop-theme.sh");
    const PICTURE = "clawbox-vnc-wallpaper.jpeg";
    const SOLID = "xsetroot -solid #0a0f1a";
    const FEH = `feh --no-fehbg --bg-fill <project>/scripts/../public/${PICTURE}`;

    /** The theme script in a throwaway project, with only the stubs and three real tools on its PATH. */
    function runTheme(feh: "exit 0" | "exit 1" | "hang" | "missing", picture = true) {
      const project = fs.mkdtempSync(path.join(os.tmpdir(), "clawbox-wallpaper-"));
      try {
        const calls = path.join(project, "calls");
        const bin = path.join(project, "bin");
        for (const dir of ["bin", "public", "scripts"]) fs.mkdirSync(path.join(project, dir));
        const stub = (name: string, then: string) => fs.writeFileSync(
          path.join(bin, name),
          `#!/bin/bash\necho "${name} $*" >> "$CALLS"\n${then}\n`,
          { mode: 0o755 },
        );
        stub("xsetroot", "exit 0");
        if (feh !== "missing") stub("feh", feh === "hang" ? "trap '' TERM\nfor _ in {1..100}; do sleep 0.05; done" : feh);
        for (const tool of ["dirname", "sleep", "timeout"]) {
          fs.symlinkSync(spawnSync("bash", ["-c", `command -v ${tool}`], { encoding: "utf8" }).stdout.trim(), path.join(bin, tool));
        }
        if (picture) fs.writeFileSync(path.join(project, "public", PICTURE), "");
        // The script's own limits, shortened so the hanging feh is over at once.
        const script = theme.replace(/timeout -k \d+ \d+ feh /, "timeout -k 0.2 0.2 feh ");
        fs.writeFileSync(path.join(project, "scripts", "apply-desktop-theme.sh"), script);
        const r = spawnSync("/bin/bash", [path.join(project, "scripts", "apply-desktop-theme.sh")], {
          encoding: "utf8",
          env: testEnv({ PATH: bin, HOME: project, DISPLAY: ":fake", CALLS: calls }),
          timeout: 20_000,
        });
        return { rc: r.status, calls: fs.readFileSync(calls, "utf8").replaceAll(project, "<project>").trim().split("\n") };
      } finally {
        fs.rmSync(project, { recursive: true, force: true });
      }
    }

    it("is drawn on an Xvfb that keeps it once feh has left", () => {
      const start = read("scripts", "start-vnc.sh");
      expect(start).toMatch(/^ *Xvfb ":\$\{VDISPLAY\}" .* -noreset &$/m);
    });

    it("shows the picture the repo ships, after the solid colour", () => {
      expect(fs.statSync(path.join(process.cwd(), "public", PICTURE)).size).toBeGreaterThan(0);
      expect(runTheme("exit 0")).toEqual({ rc: 0, calls: [SOLID, FEH] });
    });

    it("keeps the solid colour when feh or the picture is missing", () => {
      expect(runTheme("missing")).toEqual({ rc: 0, calls: [SOLID] });
      expect(runTheme("exit 0", false)).toEqual({ rc: 0, calls: [SOLID] });
    });

    it("lets the desktop start go on when feh fails or hangs", () => {
      expect(theme).toMatch(/^ *timeout -k 2 10 feh /m);
      expect(runTheme("exit 1")).toEqual({ rc: 0, calls: [SOLID, FEH] });
      expect(runTheme("hang")).toEqual({ rc: 0, calls: [SOLID, FEH] });
    });
  });

  describe("packages of the virtual desktop", () => {
    /** What `text` holds between two marks: the apt lines of one step, without the work after them. */
    const between = (text: string, from: string, to: string) => {
      const start = text.indexOf(from);
      const end = text.indexOf(to, start);
      expect(start, from).toBeGreaterThan(-1);
      expect(end, to).toBeGreaterThan(start);
      return text.slice(start + from.length, end);
    };
    const MAIN = "x11vnc xvfb websockify dbus-x11 openbox xterm x11-xserver-utils autocutsel xclip";
    const OPTIONAL = ["tint2", "feh"];
    const installs: [string, string][] = [
      ["install.sh", between(read("install.sh"), "step_vnc_install() {\n", "  hand_over_checkout\n")],
      ["install-x64.sh", between(read("install-x64.sh"), "step_vnc_install() {\n", "  chmod +x ")],
      [
        "clawbox-x64-step.sh",
        between(read("scripts", "x64-migration", "clawbox-x64-step.sh"), "  vnc_install|vnc_refresh)\n", "    ;;\n"),
      ],
    ];
    const refresh = between(read("install.sh"), "step_vnc_refresh() {\n", "  local firstboot_unit=");

    /** Run a step's apt lines under the scripts' own `set -e`, with an apt-get that cannot install `broken`. */
    function runApt(lines: string, broken: string[]) {
      const r = spawnSync("bash", ["-c", [
        "set -euo pipefail",
        "wait_for_apt() { :; }",
        'broken() { case " $BROKEN " in *" $1 "*) return 0 ;; esac; return 1; }',
        'dpkg_installed() { ! broken "$1"; }',
        'apt-get() { echo "apt-get $*"; local p; for p in "$@"; do if broken "$p"; then return 100; fi; done; }',
        lines.replaceAll("/usr/bin/apt-get", "apt-get"),
        "echo step goes on",
      ].join("\n")], { encoding: "utf8", env: { ...process.env, BROKEN: broken.join(" ") } });
      const out = r.stdout.split("\n");
      return {
        rc: r.status,
        installs: out.filter((l) => l.startsWith("apt-get ")).map((l) => l.replace("apt-get install -y -qq ", "")),
        warnings: out.filter((l) => l.includes("Warning: ")).length,
        goesOn: out.includes("step goes on"),
      };
    }

    it.each(installs)("%s: a desktop extra that cannot be installed fails neither the step nor another extra", (_file, lines) => {
      const all = [MAIN, ...OPTIONAL];
      expect(runApt(lines, [])).toEqual({ rc: 0, installs: all, warnings: 0, goesOn: true });
      for (const pkg of OPTIONAL) {
        expect(runApt(lines, [pkg])).toEqual({ rc: 0, installs: all, warnings: 1, goesOn: true });
      }
      expect(runApt(lines, OPTIONAL)).toEqual({ rc: 0, installs: all, warnings: OPTIONAL.length, goesOn: true });
    });

    it.each(installs)("%s: the VNC packages themselves must still install", (_file, lines) => {
      expect(runApt(lines, ["x11vnc"])).toEqual({ rc: 100, installs: [MAIN], warnings: 0, goesOn: false });
    });

    it("install.sh vnc_refresh brings the same extras to an updated box, each non-fatal", () => {
      const all = ["autocutsel", ...OPTIONAL];
      expect(runApt(refresh, [])).toEqual({ rc: 0, installs: all, warnings: 0, goesOn: true });
      expect(runApt(refresh, OPTIONAL)).toEqual({ rc: 0, installs: all, warnings: OPTIONAL.length, goesOn: true });
    });
  });
});
