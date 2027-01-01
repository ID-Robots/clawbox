import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// Starts a real process (bash / python3 / node / git): vitest's 5 s test and
// 10 s hook defaults are not enough on a loaded CI runner. See
// src/tests/unit/test-timeout-hygiene.test.ts.
//
// It covers the tests and their hooks, not the `spawnSync` on the module line
// below: that one runs during COLLECTION, which neither ceiling governs.
vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });

const INSTALLER = path.resolve(process.cwd(), "install-x64.sh");
const SOURCE = readFileSync(INSTALLER, "utf8");
const hasPython3 = spawnSync("python3", ["--version"], { stdio: "ignore" }).status === 0;

function v2SeedProgram(): string {
  const start = SOURCE.indexOf("import json, os, re, secrets, tempfile");
  const end = SOURCE.indexOf("\nPY", start);
  if (start < 0 || end < 0) throw new Error("OpenClaw 2 seed block not found");
  return SOURCE.slice(start, end);
}

/**
 * `step_openclaw_install`'s pin read, from its `local PIN_FILE=` line down to
 * the fallback that defines the empty case. Sliced rather than retyped so the
 * test cannot drift from the shipped line.
 */
function pinReadBlock(): string {
  const start = SOURCE.indexOf('  local PIN_FILE="$PROJECT_DIR/config/openclaw-target.txt"');
  const marker = 'TARGET="${TARGET:-$OPENCLAW_VERSION}"';
  const end = SOURCE.indexOf(marker, start);
  if (start < 0 || end < 0) throw new Error("OpenClaw pin read not found");
  return SOURCE.slice(start, end + marker.length);
}

function openclawPatchFunction(): string {
  const start = SOURCE.indexOf("step_openclaw_patch() {");
  const end = SOURCE.indexOf("\n}\n\nstep_openclaw_config()", start);
  if (start < 0 || end < 0) throw new Error("OpenClaw patch function not found");
  return SOURCE.slice(start, end + 2);
}

describe("install-x64.sh safety contracts", () => {
  it("refuses an unresolved or explicit root service user", () => {
    expect(SOURCE).toContain('[ -z "$CLAWBOX_USER" ] || [ "$CLAWBOX_USER" = "root" ]');
    expect(SOURCE).toContain("could not resolve an unprivileged install user");
  });

  it("refuses to overlay the managed Node symlink onto a real directory", () => {
    expect(SOURCE.match(/\[ -e "\$NODE_DIST_ROOT" \] && \[ ! -L "\$NODE_DIST_ROOT" \]/g)).toHaveLength(2);
  });

  it("downloads NodeSource before executing it and quotes the project directory", () => {
    // Version-agnostic on purpose: this pinned `setup_22.x` and went on passing
    // when the installer moved to `setup_24.x`, i.e. it stopped testing the
    // curl-into-bash it exists for. The rule is about ANY NodeSource channel.
    expect(SOURCE).not.toMatch(/setup_\d+\.x\s*\|\s*bash/);
    expect(SOURCE).toContain('curl -fsSL -o "$nodesource_script"');
    expect(SOURCE).toContain(String.raw`cd \"$PROJECT_DIR\" && \"$BUN\" install`);
    expect(SOURCE).toContain(String.raw`PLAYWRIGHT_BROWSERS_PATH=\"$PLAYWRIGHT_PATH\" \"$BUN\" x playwright install chromium`);
  });

  it("grants the updater exact runtime gateway mask and unmask commands", () => {
    expect(SOURCE).toContain("/usr/bin/systemctl --runtime mask $GATEWAY_SERVICE");
    expect(SOURCE).toContain("/usr/bin/systemctl --runtime unmask $GATEWAY_SERVICE");
    expect(SOURCE).not.toMatch(/systemctl --runtime (?:mask|unmask) \*/);
  });

  it("patches every gateway file when the configured home contains spaces", () => {
    const root = mkdtempSync(path.join(tmpdir(), "clawbox-x64-spaced-path-"));
    try {
      const clawboxHome = path.join(root, "owner home");
      const gatewayDist = path.join(clawboxHome, ".npm global", "openclaw", "gateway dist");
      mkdirSync(gatewayDist, { recursive: true });
      const gatewayFile = path.join(gatewayDist, "gateway runtime.js");
      writeFileSync(gatewayFile, [
        "if (scopes.length > 0) {",
        'const reason = "reject-device-required";',
        'if (roleCanSkipDeviceIdentity(params.role, params.sharedAuthOk)) return { kind: "allow" };',
      ].join("\n"));

      execFileSync("bash", ["-c", [
        "openclaw_is_v2() { return 1; }",
        "as_user_runtime() { :; }",
        openclawPatchFunction(),
        "step_openclaw_patch",
      ].join("\n")], {
        env: {
          ...process.env,
          CLAWBOX_HOME: clawboxHome,
          GATEWAY_DIST: gatewayDist,
          OPENCLAW_BIN: "/bin/true",
        },
      });

      const patched = readFileSync(gatewayFile, "utf8");
      expect(patched).toContain("scopes.length > 0 && !(isControlUi && allowControlUiBypass)");
      expect(patched).toContain("controlUiAuthPolicy.allowBypass) return");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

/**
 * The read-only host preflight, from `unit_user() {` down to (not including)
 * the `--preflight` dispatch. Sliced so the test runs the shipped code.
 */
function preflightBlock(): string {
  const start = SOURCE.indexOf("unit_user() {");
  const end = SOURCE.indexOf('if [ "${1:-}" = "--preflight" ]; then', start);
  if (start < 0 || end < 0) throw new Error("preflight block not found");
  return SOURCE.slice(start, end);
}

function unitUserBlock(): string {
  const start = SOURCE.indexOf("unit_user() {");
  const end = SOURCE.indexOf("\npid_in_unit() {", start);
  if (start < 0 || end < 0) throw new Error("unit_user block not found");
  return SOURCE.slice(start, end);
}

function systemdHelperBlock(): string {
  const start = SOURCE.indexOf("x64_sudoers_rule() {");
  const end = SOURCE.indexOf("step_systemd_services() {", start);
  if (start < 0 || end < 0) throw new Error("systemd helper block not found");
  return SOURCE.slice(start, end);
}

describe("install-x64.sh shared-host preflight", () => {
  /**
   * Run `preflight_host` with the host probes replaced by stubs. Bash resolves
   * a function before a command of the same name, so `pgrep` and `stat` are
   * shadowed the same way as the script's own helpers.
   */
  function runPreflight(stubs: string[], env: Record<string, string> = {}): { status: number | null; out: string } {
    const r = spawnSync("bash", ["-c", [
      "set -euo pipefail",
      "CLAWBOX_USER=clawbox",
      "CLAWBOX_HOME=/home/clawbox",
      'OPENCLAW_HOME="${OPENCLAW_HOME:-/home/clawbox/.openclaw}"',
      'PROJECT_DIR="${PROJECT_DIR:-/nonexistent/clawbox}"',
      "UI_SERVICE=clawbox-setup.service",
      "GATEWAY_SERVICE=clawbox-gateway.service",
      'PORT="${PORT:-3005}"',
      'GATEWAY_PORT="${GATEWAY_PORT:-18789}"',
      'TERMINAL_WS_PORT="${TERMINAL_WS_PORT:-3006}"',
      'SKIP_DESKTOP_SERVICES="${SKIP_DESKTOP_SERVICES:-0}"',
      systemdHelperBlock(),
      preflightBlock(),
      // Clean-host defaults; a case overrides what it needs.
      "ss() { :; }",
      "pid_in_unit() { return 1; }",
      "unit_user() { :; }",
      "pgrep() { :; }",
      "stat() { echo clawbox; }",
      ...stubs,
      "preflight_host",
    ].join("\n")], { encoding: "utf-8", timeout: 30_000, env: { ...process.env, ...env } });
    return { status: r.status, out: `${r.stdout ?? ""}${r.stderr ?? ""}` };
  }

  it("passes on a clean host and reports the effective ports", () => {
    const r = runPreflight([], { GATEWAY_PORT: "18795", TERMINAL_WS_PORT: "3016", SKIP_DESKTOP_SERVICES: "1" });
    expect(r.status).toBe(0);
    expect(r.out).toContain("Preflight OK");
    expect(r.out).toContain("gateway=18795");
    expect(r.out).toContain("desktop-units=skip");
  });

  it("refuses a port held by a process outside the ClawBox units and names the knob", () => {
    const r = runPreflight([`ss() { case "$2" in *:18789) echo 'LISTEN users:(("gateway",pid=4242,fd=3))' ;; esac; }`]);
    expect(r.status).toBe(1);
    expect(r.out).toContain("port 18789 is already taken by PID 4242");
    expect(r.out).toContain("CLAWBOX_GATEWAY_PORT=<port>");
    expect(r.out).toContain("nothing was changed");
  });

  it("accepts a port held by our own unit", () => {
    const r = runPreflight([
      `ss() { case "$2" in *:18789) echo 'LISTEN users:(("gateway",pid=4242,fd=3))' ;; esac; }`,
      'pid_in_unit() { [ "$1" = "4242" ] && [ "$2" = "clawbox-gateway.service" ]; }',
    ]);
    expect(r.status).toBe(0);
  });

  it("fails closed when ss cannot inspect a port", () => {
    const r = runPreflight(["ss() { return 42; }"]);
    expect(r.status).toBe(1);
    expect(r.out).toContain("could not inspect TCP port");
    expect(r.out).toContain("refusing to assume it is free");
  });

  it("refuses to reconfigure a user whose OpenClaw gateway runs outside clawbox-gateway.service", () => {
    const r = runPreflight(["pgrep() { echo 777; }"]);
    expect(r.status).toBe(1);
    expect(r.out).toContain("already runs an OpenClaw gateway (PID 777) outside clawbox-gateway.service");
    expect(r.out).toContain("CLAWBOX_USER=clawbox");
  });

  it("refuses an openclaw.json owned by another user", () => {
    const home = mkdtempSync(path.join(tmpdir(), "clawbox-x64-foreign-home-"));
    try {
      writeFileSync(path.join(home, "openclaw.json"), "{}\n");
      const r = runPreflight(["stat() { echo ada; }"], { OPENCLAW_HOME: home });
      expect(r.status).toBe(1);
      expect(r.out).toContain("owned by 'ada', not 'clawbox'");
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("refuses to re-point a unit that runs as another user, and lets the desktop units be skipped", () => {
    const owned = 'unit_user() { case "$1" in clawbox-vnc.service|clawbox-setup.service) echo ada ;; esac; }';
    const managed = runPreflight([owned]);
    expect(managed.status).toBe(1);
    expect(managed.out).toContain("clawbox-setup.service currently runs as 'ada'");
    expect(managed.out).toContain("clawbox-vnc.service runs as 'ada'");
    expect(managed.out).toContain("CLAWBOX_SKIP_DESKTOP_SERVICES=1");

    const skipped = runPreflight([owned], { SKIP_DESKTOP_SERVICES: "1" });
    expect(skipped.status).toBe(1);
    expect(skipped.out).toContain("clawbox-setup.service currently runs as 'ada'");
    expect(skipped.out).not.toContain("clawbox-vnc.service runs as");
  });

  it("refuses three ports that are not distinct", () => {
    const r = runPreflight([], { PORT: "3005", GATEWAY_PORT: "3005" });
    expect(r.status).toBe(1);
    expect(r.out).toContain("must be three different ports");
  });

  it.each([
    ["PORT", "5900"],
    ["PORT", "6080"],
    ["PORT", "18800"],
    ["GATEWAY_PORT", "5900"],
    ["GATEWAY_PORT", "6080"],
    ["GATEWAY_PORT", "18800"],
    ["TERMINAL_WS_PORT", "5900"],
    ["TERMINAL_WS_PORT", "6080"],
    ["TERMINAL_WS_PORT", "18800"],
  ])("refuses managed-desktop port collision %s=%s", (key, value) => {
    const r = runPreflight([], { [key]: value });
    expect(r.status).toBe(1);
    expect(r.out).toContain(`${key === "PORT" ? "CLAWBOX_PORT" : `CLAWBOX_${key}`} (${value}) conflicts with a managed desktop service port`);

    const skipped = runPreflight([], { [key]: value, SKIP_DESKTOP_SERVICES: "1" });
    expect(skipped.status).toBe(0);
  });

  it("uses systemd's effective user for vendor units, defaults, and drop-in overrides", () => {
    const r = spawnSync("bash", ["-c", [
      "set -euo pipefail",
      unitUserBlock(),
      `systemctl() {
        case "$2:$3" in
          missing.service:--property=LoadState) echo not-found ;;
          default-root.service:--property=LoadState|owned.service:--property=LoadState|drop-in-override.service:--property=LoadState) echo loaded ;;
          default-root.service:--property=User) : ;;
          owned.service:--property=User) echo clawbox ;;
          drop-in-override.service:--property=User) echo ada ;;
          *) return 1 ;;
        esac
      }`,
      "unit_user missing.service",
      "unit_user default-root.service",
      "unit_user owned.service",
      "unit_user drop-in-override.service",
    ].join("\n")], { encoding: "utf-8", timeout: 30_000 });
    expect(r.status).toBe(0);
    expect(r.stdout).toBe("root\nclawbox\nada\n");
  });

  it("refuses to replace existing root-run and drop-in-overridden units", () => {
    const rootRun = runPreflight(['unit_user() { if [ "$1" = "clawbox-setup.service" ]; then echo root; fi; }']);
    expect(rootRun.status).toBe(1);
    expect(rootRun.out).toContain("clawbox-setup.service currently runs as 'root'");

    const overridden = runPreflight(['unit_user() { if [ "$1" = "clawbox-setup.service" ]; then echo ada; fi; }']);
    expect(overridden.status).toBe(1);
    expect(overridden.out).toContain("clawbox-setup.service currently runs as 'ada'");
  });

  it("fails closed when systemd cannot resolve a unit's effective user", () => {
    const r = runPreflight(['unit_user() { if [ "$1" = "clawbox-setup.service" ]; then return 42; fi; }']);
    expect(r.status).toBe(1);
    expect(r.out).toContain("could not inspect the effective systemd user for clawbox-setup.service");
    expect(r.out).toContain("refusing to overwrite it");
  });

  it("dispatches --preflight and runs full-install preflight before the first counted step", () => {
    const dispatchStart = SOURCE.indexOf('if [ "${1:-}" = "--preflight" ]; then');
    const dispatchEnd = SOURCE.indexOf("\nfi", dispatchStart);
    expect(dispatchStart).toBeGreaterThan(0);
    expect(SOURCE.slice(dispatchStart, dispatchEnd)).toContain("  preflight_host");

    const fullInstall = SOURCE.indexOf("# ── Full Install Mode");
    const preflightCall = SOURCE.indexOf("\npreflight_host\n", fullInstall);
    const firstLog = SOURCE.indexOf('\nlog "', fullInstall);
    expect(preflightCall).toBeGreaterThan(fullInstall);
    expect(preflightCall).toBeLessThan(firstLog);
  });

  it("refuses a readiness probe pointed anywhere but this machine", () => {
    // `wait_for_http` keeps a `--max-time`, which is only defensible because it
    // is a LOOPBACK liveness probe — pointed at a remote host the same flag is a
    // transfer deadline. So the guard is run, not read: `[::1]` unescaped is a
    // shell character class (one of `:` or `1`), which both refused a genuine
    // IPv6 loopback URL and accepted nonsense like `http://:1`.
    const start = SOURCE.indexOf("wait_for_http() {");
    const guardStart = SOURCE.indexOf('  case "$url" in', start);
    const guardEnd = SOURCE.indexOf("  esac", guardStart);
    expect(guardStart).toBeGreaterThan(-1);
    expect(guardEnd).toBeGreaterThan(guardStart);
    const guard = SOURCE.slice(guardStart, guardEnd + "  esac".length)
      // The refusal arm writes to stderr and returns; in this loop it says so
      // and moves to the next URL. Only the `case` patterns are under test.
      .replace(/echo "Error[^\n]*\n/, 'echo "REFUSE"\n')
      .replace(/return 1\n/, "continue\n");
    const script = [
      "set -u",
      "for url in \"$@\"; do",
      `${guard.replace(/;; \n/g, ";;\n")}`,
      '  echo "ACCEPT $url"',
      "done",
    ].join("\n");
    const urls = [
      "http://127.0.0.1:18789",
      "http://127.0.0.1/",
      "http://localhost:80",
      "http://localhost/health",
      "http://[::1]:18789",
      "http://[::1]/health",
      "https://example.com/health",
      "http://:1",
      "http://example.com:18789",
    ];
    const out = execFileSync("bash", ["-c", script, "bash", ...urls], { encoding: "utf8" })
      .trim()
      .split("\n");
    expect(out).toEqual([
      "ACCEPT http://127.0.0.1:18789",
      "ACCEPT http://127.0.0.1/",
      "ACCEPT http://localhost:80",
      "ACCEPT http://localhost/health",
      "ACCEPT http://[::1]:18789",
      "ACCEPT http://[::1]/health",
      "REFUSE",
      "REFUSE",
      "REFUSE",
    ]);
  });

  it("threads the configured ports into the units and the readiness wait", () => {
    expect(SOURCE).toContain("Environment=OPENCLAW_GATEWAY_PORT=$GATEWAY_PORT");
    expect(SOURCE).toContain("Environment=GATEWAY_PORT=$GATEWAY_PORT");
    expect(SOURCE).toContain("Environment=TERMINAL_WS_PORT=$TERMINAL_WS_PORT");
    expect(SOURCE).toContain('wait_for_http "http://127.0.0.1:$GATEWAY_PORT"');
    expect(SOURCE).not.toContain('wait_for_http "http://127.0.0.1:18789"');
  });

  it("checks reserved .env keys before --step systemd_services can write units", () => {
    const functionStart = SOURCE.indexOf("step_systemd_services() {");
    const firstUnitPath = SOURCE.indexOf('  local gateway_unit="/etc/systemd/system/$GATEWAY_SERVICE"', functionStart);
    const validation = SOURCE.indexOf("  validate_reserved_port_env", functionStart);
    expect(SOURCE).toContain("  systemd_services root_step_contract start_gateway start_ui");
    expect(validation).toBeGreaterThan(functionStart);
    expect(validation).toBeLessThan(firstUnitPath);
  });

  it("installs the root-step contract the web app calls, and grants only the launcher", () => {
    // The app pins these paths and the unit name (src/lib/root-step-runner.ts,
    // src/lib/chpasswd.ts, src/lib/root-step-journal.ts). Without them the
    // wizard's Security step writes data/.chpasswd-input and starts
    // clawbox-root-update@chpasswd.service — a unit that does not exist, which
    // is how setup could never leave the Security step on an x64 host.
    expect(SOURCE).toContain('ROOT_STEP_DIR="/usr/local/libexec/clawbox"');
    expect(SOURCE).toContain('ROOT_INSTALLER_COPY="$ROOT_STEP_DIR/clawbox-x64-install.sh"');
    expect(SOURCE).toContain(
      'install -o root -g root -m 0755 "$src/clawbox-x64-run-root-step.sh" "$ROOT_STEP_DIR/clawbox-run-root-step.sh"',
    );
    expect(SOURCE).toContain(
      'install -o root -g root -m 0755 "$src/clawbox-x64-root-step.sh" "$ROOT_STEP_DIR/clawbox-root-step.sh"',
    );
    expect(SOURCE).toContain('"/etc/systemd/system/clawbox-root-update@.service"');
    expect(SOURCE).toContain("ExecStart=/usr/local/libexec/clawbox/clawbox-root-step.sh %i");
    // One root-owned entrypoint for root steps — never a unit-name wildcard.
    expect(SOURCE).toMatch(/NOPASSWD: \/usr\/local\/libexec\/clawbox\/clawbox-run-root-step\.sh/);
    expect(SOURCE).toContain("  systemd_services root_step_contract start_gateway start_ui");
  });

  it("installs the Settings → Users helper and its own sudoers grant with the root-step contract", () => {
    // Without these an x64 PC could create no second user (the launcher
    // refused user_add) and sign none in (`sudo -n clawbox-user-helper.sh`
    // had nothing to run and no grant). ONE repair command brings all of it:
    // the one `rootStepRepairCommand` prints, `--step root_step_contract`.
    const start = SOURCE.indexOf("step_root_step_contract() {");
    const end = SOURCE.indexOf("\nstep_systemd_services() {", start);
    const body = SOURCE.slice(start, end);
    expect(body).toContain('install -o root -g root -m 0755 "$helper" "$ROOT_STEP_DIR/clawbox-user-helper.sh"');
    expect(body).toContain("x64_user_helper_sudoers_rule");
    expect(body).toContain('visudo -cf "$users_sudoers_tmp"');
    expect(body).toContain('install -o root -g root -m 440 "$users_sudoers_tmp" "$X64_USERS_SUDOERS"');
    expect(SOURCE).toContain('X64_USERS_SUDOERS="/etc/sudoers.d/clawbox-x64-users"');

    const rule = spawnSync("bash", ["-c", [
      "set -euo pipefail",
      "CLAWBOX_USER=desk",
      SOURCE.slice(SOURCE.indexOf("x64_user_helper_sudoers_rule() {"), SOURCE.indexOf("}", SOURCE.indexOf("x64_user_helper_sudoers_rule() {")) + 1),
      "x64_user_helper_sudoers_rule",
    ].join("\n")], { encoding: "utf-8", timeout: 30_000 });
    expect(rule.status).toBe(0);
    // Exactly the root-owned helper, no argument spec, no wildcard.
    expect(rule.stdout).toBe("desk ALL=(root) NOPASSWD: /usr/local/libexec/clawbox/clawbox-user-helper.sh\n");
  });

  it("ships a launcher and dispatcher that keep root off the install user's tree", () => {
    const dir = path.resolve(process.cwd(), "scripts/x64-migration");
    const launcher = readFileSync(path.join(dir, "clawbox-x64-run-root-step.sh"), "utf8");
    const dispatcher = readFileSync(path.join(dir, "clawbox-x64-root-step.sh"), "utf8");

    // The launcher takes a STEP, never a unit name, and validates it.
    expect(launcher).toContain("WEB_ROOT_STEPS=");
    expect(launcher).toContain("clawbox-run-root-step: step not permitted from the web server");
    expect(launcher).toContain('service="clawbox-root-update@${step}.service"');

    // The dispatcher validates again on the root side, implements chpasswd
    // itself and execs a root-owned copy of the installer — never
    // $PROJECT_DIR/install-x64.sh, which the install user owns (the appliance's
    // TASK-445 / TASK-733 boundary).
    expect(dispatcher).toContain("run_chpasswd");
    expect(dispatcher).toContain("/usr/sbin/chpasswd");
    // …and hands it the user and folder it read from /etc/clawbox/x64.env:
    // a unit systemd started has no logname and no SUDO_USER, and without
    // these the installer copy refused every step from the web server.
    expect(dispatcher).toContain('exec /usr/bin/env CLAWBOX_USER="$CLAWBOX_USER" CLAWBOX_DIR="$PROJECT_DIR" /usr/bin/bash "$ROOT_INSTALLER" --step "$step"');
    expect(dispatcher).not.toContain('exec /usr/bin/bash "$PROJECT_DIR/install-x64.sh"');
    // The wizard asks for these on every install and x64 has neither.
    expect(dispatcher).toContain("is a no-op on the x64 install");
  });

  it("rejects reserved .env port keys without exposing their values", () => {
    const root = mkdtempSync(path.join(tmpdir(), "clawbox-x64-reserved-env-"));
    try {
      writeFileSync(path.join(root, ".env"), "SAFE_KEY=kept\nPORT=secret-ui-port\n  TERMINAL_WS_PORT = secret-terminal-port\n");
      const r = runPreflight([], { PROJECT_DIR: root });
      expect(r.status).toBe(1);
      expect(r.out).toContain("PORT,TERMINAL_WS_PORT");
      expect(r.out).toContain("CLAWBOX_GATEWAY_PORT");
      expect(r.out).not.toContain("secret-ui-port");
      expect(r.out).not.toContain("secret-terminal-port");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("keeps browser sudoers grants only when desktop services are managed", () => {
    const runRule = (skip: string) => spawnSync("bash", ["-c", [
      "set -euo pipefail",
      "CLAWBOX_USER=clawbox",
      "GATEWAY_SERVICE=clawbox-gateway.service",
      `SKIP_DESKTOP_SERVICES=${skip}`,
      systemdHelperBlock(),
      "x64_sudoers_rule",
    ].join("\n")], { encoding: "utf-8", timeout: 30_000 });

    const managed = runRule("0");
    expect(managed.status).toBe(0);
    expect(managed.stdout).toContain("systemctl start clawbox-browser.service");
    expect(managed.stdout).toContain("systemctl stop clawbox-browser.service");
    expect(managed.stdout).toContain("systemctl --runtime mask clawbox-gateway.service");
    expect(managed.stdout).toContain("systemctl enable --now ollama.service");
    // Remote Control's tunnel: the four verbs src/lib/cloudflared.ts uses, on
    // the unit name it passes, in both modes — the tunnel is not a desktop
    // service.
    for (const verb of ["restart", "stop", "enable", "disable"]) {
      expect(managed.stdout).toContain(`systemctl ${verb} clawbox-tunnel.service`);
    }
    expect(managed.stdout).not.toContain("systemctl start clawbox-tunnel.service");

    const skipped = runRule("1");
    expect(skipped.status).toBe(0);
    expect(skipped.stdout).not.toContain("clawbox-browser.service");
    expect(skipped.stdout).toContain("systemctl --runtime mask clawbox-gateway.service");
    expect(skipped.stdout).toContain("systemctl enable --now ollama.service");
    expect(skipped.stdout).toContain("systemctl restart clawbox-tunnel.service");
  });

  it("installs cloudflared itself and ships the tunnel unit, so Remote Control works on x64", () => {
    // Settings → Remote Control's Install button starts the cloudflared_install
    // root step; on x64 the dispatcher refused it as "no implementation" and the
    // installer had no step, no unit and no sudo grant for it (seen on the
    // owner's laptop, 2026-10-12).
    expect(SOURCE).toContain("step_cloudflared_install() {");
    expect(SOURCE).toContain("  vnc_install ffmpeg_install cloudflared_install fix_git_perms clawkeep_install");
    expect(SOURCE).toContain('local tunnel_unit="/etc/systemd/system/clawbox-tunnel.service"');
    expect(SOURCE).toContain("ExecStart=$PROJECT_DIR/scripts/run-tunnel.sh");
    expect(SOURCE).toContain("Environment=LOCAL_SERVICE_URL=http://localhost:$PORT");
    // Root downloads the binary itself — never the install user's setup-tunnel.sh.
    const body = SOURCE.slice(SOURCE.indexOf("step_cloudflared_install() {"), SOURCE.indexOf("\n}\n", SOURCE.indexOf("step_cloudflared_install() {")));
    expect(body).not.toContain("setup-tunnel.sh");
    expect(body).toContain("sha256sum --check");
    // An optional step: a dead or stalled link must reach the warning path
    // rather than hold the whole install, on both requests.
    const curls = body.split("\n").filter((l) => /^\s*if ! curl /.test(l));
    expect(curls).toHaveLength(2);
    for (const l of curls) expect(l).toMatch(/--connect-timeout 15 --speed-limit 1 --speed-time 60 --retry 3/);
    // Written, never enabled at install (the sudoers line grants the panel's
    // own `enable`; the installer's enable lines must not name it).
    expect(SOURCE).not.toMatch(/systemctl enable "\$GATEWAY_SERVICE"[^\n]*clawbox-tunnel/);
    const dispatcher = readFileSync(path.resolve(process.cwd(), "scripts/x64-migration/clawbox-x64-root-step.sh"), "utf8");
    expect(dispatcher).toMatch(/INSTALLER_STEPS="[^"]*\bcloudflared_install\b/);
  });
});

/** `github_release_asset_sha256`, sliced from the installer so it cannot drift. */
function releaseDigestFunction(): string {
  const start = SOURCE.indexOf("github_release_asset_sha256() {");
  const end = SOURCE.indexOf("\nPY\n}\n", start);
  if (start < 0 || end < 0) throw new Error("release digest function not found");
  return SOURCE.slice(start, end + "\nPY\n}\n".length);
}

describe.skipIf(!hasPython3)("install-x64.sh cloudflared release digest", () => {
  const ASSET = "cloudflared-linux-amd64";
  const SHA = "ab".repeat(32);
  const OTHER = "cd".repeat(32);
  let root: string;
  beforeEach(() => {
    root = mkdtempSync(path.join(tmpdir(), "clawbox-x64-digest-"));
  });
  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  function digestOf(meta: string): { status: number | null; out: string } {
    const file = path.join(root, "release.json");
    writeFileSync(file, meta);
    const r = spawnSync("bash", ["-c", [
      "set -euo pipefail",
      releaseDigestFunction(),
      `github_release_asset_sha256 "$1" "$2"`,
    ].join("\n"), "bash", file, ASSET], { encoding: "utf-8", timeout: 30_000 });
    return { status: r.status, out: r.stdout.trim() };
  }

  it("is what the cloudflared step checks the download against", () => {
    const body = SOURCE.slice(SOURCE.indexOf("step_cloudflared_install() {"), SOURCE.indexOf("\n}\n", SOURCE.indexOf("step_cloudflared_install() {")));
    expect(body).toContain('expected="$(github_release_asset_sha256 "$meta" "$asset" || true)"');
    expect(body).toContain("sha256sum --check");
    expect(body).not.toMatch(/grep -F -A \d+ "\\"name\\"/);
  });

  it("reads GitHub's pretty-printed release, name before digest", () => {
    const meta = JSON.stringify({ tag_name: "2026.3.0", assets: [
      { name: `${ASSET}.deb`, digest: `sha256:${OTHER}` },
      { name: ASSET, size: 1, digest: `sha256:${SHA}` },
    ] }, null, 2);
    expect(digestOf(meta)).toEqual({ status: 0, out: SHA });
  });

  it("reads compact JSON with the digest ahead of the name", () => {
    const meta = `{"assets":[{"digest":"sha256:${OTHER}","name":"${ASSET}-fips"},{"digest":"sha256:${SHA}","name":"${ASSET}"}]}`;
    expect(digestOf(meta)).toEqual({ status: 0, out: SHA });
  });

  it("finds nothing — so the step installs nothing — without an exact name or a sha256 digest", () => {
    expect(digestOf(JSON.stringify({ assets: [{ name: `${ASSET}.deb`, digest: `sha256:${OTHER}` }] }))).toEqual({ status: 0, out: "" });
    expect(digestOf(JSON.stringify({ assets: [{ name: ASSET, digest: null }] }))).toEqual({ status: 0, out: "" });
    expect(digestOf(JSON.stringify({ assets: [{ name: ASSET, digest: `md5:${"ab".repeat(16)}` }] }))).toEqual({ status: 0, out: "" });
    expect(digestOf(JSON.stringify({ message: "API rate limit exceeded" }))).toEqual({ status: 0, out: "" });
    expect(digestOf("<html>not json</html>")).toEqual({ status: 0, out: "" });
  });
});

describe("install-x64.sh pinned-target read", () => {
  let root: string;
  beforeEach(() => {
    root = mkdtempSync(path.join(tmpdir(), "clawbox-x64-pin-"));
  });
  afterEach(() => {
    try {
      chmodSync(path.join(root, "config", "openclaw-target.txt"), 0o644);
    } catch {
      /* not every case writes one */
    }
    rmSync(root, { recursive: true, force: true });
  });

  /** Run the shipped slice under the installer's own `set -euo pipefail`. */
  function readPin(): { status: number | null; out: string } {
    const file = path.join(root, "pin-block.sh");
    writeFileSync(
      file,
      [
        "#!/usr/bin/env bash",
        "set -euo pipefail",
        "step_openclaw_install() {",
        pinReadBlock(),
        '  echo "TARGET=$TARGET"',
        "}",
        "step_openclaw_install",
        'echo "REACHED_END=1"',
      ].join("\n"),
    );
    const r = spawnSync("bash", [file], {
      encoding: "utf-8",
      timeout: 30_000,
      env: {
        ...process.env,
        PROJECT_DIR: root,
        OPENCLAW_VERSION: "2026.8.1",
        OPENCLAW_PIN_VERSION: "",
      },
    });
    return { status: r.status, out: `${r.stdout ?? ""}${r.stderr ?? ""}` };
  }

  const isRoot = typeof process.getuid === "function" && process.getuid() === 0;

  it("reads the pin when it can", () => {
    mkdirSync(path.join(root, "config"), { recursive: true });
    writeFileSync(path.join(root, "config", "openclaw-target.txt"), "2026.7.4\n");
    const r = readPin();
    expect(r.status, r.out).toBe(0);
    expect(r.out).toContain("TARGET=2026.7.4");
  });

  it.skipIf(isRoot)("carries on when the pin file exists but cannot be read", () => {
    // The third copy of the read `install.sh:2245` and `gateway-pre-start.sh:45`
    // both guard. Under `set -euo pipefail` (install-x64.sh:16) an unreadable
    // pin file makes `head` fail, pipefail carries it into the assignment, and
    // the installer aborts — from `step_openclaw_setup`, which is called in
    // plain command position, so errexit is NOT suppressed. An unknown pin is
    // already a defined state here (the fallback on the next line); an aborted
    // install is not.
    mkdirSync(path.join(root, "config"), { recursive: true });
    const pin = path.join(root, "config", "openclaw-target.txt");
    writeFileSync(pin, "2026.7.4\n");
    chmodSync(pin, 0o000);
    const r = readPin();
    expect(r.status, `the installer aborted:\n${r.out}`).toBe(0);
    expect(r.out).toContain("REACHED_END=1");
    // And it falls back to the hardcoded version rather than an empty target.
    expect(r.out).toContain("TARGET=2026.8.1");
    // Not silently: the operator is told the pin did not apply.
    expect(r.out).toMatch(/WARN/);
  });
});

describe.skipIf(!hasPython3)("install-x64.sh: a core newer than the pin is kept (TASK-4205)", () => {
  /** The target the step goes on with, from its pin read to the line that exports it. */
  function targetOver(installed: string | null): string {
    const root = mkdtempSync(path.join(tmpdir(), "clawbox-x64-kept-"));
    try {
      mkdirSync(path.join(root, "config"));
      writeFileSync(path.join(root, "config", "openclaw-target.txt"), "2026.10.3\n");
      const pkg = path.join(root, "npm", "lib", "node_modules", "openclaw");
      mkdirSync(pkg, { recursive: true });
      if (installed) writeFileSync(path.join(pkg, "package.json"), JSON.stringify({ version: installed }));
      const helper = SOURCE.indexOf("openclaw_newer_core_kept() {");
      const start = SOURCE.indexOf('  local PIN_FILE="$PROJECT_DIR/config/openclaw-target.txt"');
      const end = SOURCE.indexOf("  export OPENCLAW_TARGET\n", start);
      if (helper < 0 || start < 0 || end < 0) throw new Error("step_openclaw_install's target not found");
      return execFileSync("bash", ["-c", [
        "set -euo pipefail",
        'as_user_runtime() { "$@"; }',
        SOURCE.slice(helper, SOURCE.indexOf("\n}\n", helper) + 3),
        "step() {",
        SOURCE.slice(start, end),
        "}",
        "step >&2",
        'printf "%s" "$OPENCLAW_TARGET"',
      ].join("\n")], {
        encoding: "utf-8",
        stdio: ["ignore", "pipe", "ignore"],
        env: { ...process.env, PROJECT_DIR: root, NPM_PREFIX: path.join(root, "npm"), OPENCLAW_VERSION: "2026.8.1", OPENCLAW_PIN_VERSION: "" },
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }

  it("goes on with the newer core, and with the pin over an equal, older, unreadable or prerelease one", () => {
    expect(targetOver("2026.10.6")).toBe("2026.10.6");
    for (const core of ["2026.10.3", "2026.9.4", "2026.10.6-beta.1", null]) expect(targetOver(core), String(core)).toBe("2026.10.3");
  });
});

describe.skipIf(!hasPython3)("install-x64.sh OpenClaw 2 token seeding", () => {
  let dir: string;
  let configPath: string;

  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), "clawbox-x64-seed-"));
    configPath = path.join(dir, "openclaw.json");
  });

  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  function seed(token: unknown): unknown {
    writeFileSync(configPath, JSON.stringify({ gateway: { auth: { token } } }));
    execFileSync("python3", ["-c", v2SeedProgram()], {
      env: { ...process.env, OPENCLAW_CONFIG: configPath, CLAWBOX_PORT: "3005" },
    });
    return JSON.parse(readFileSync(configPath, "utf8")).gateway.auth.token;
  }

  it("preserves environment interpolation", () => {
    expect(seed("${GW}")).toBe("${GW}");
  });

  it("preserves canonical SecretRef objects", () => {
    const ref = { source: "file", provider: "default", id: "gateway-token" };
    expect(seed(ref)).toEqual(ref);
  });

  it("rotates the public legacy literal", () => {
    expect(seed("clawbox")).toMatch(/^[a-f0-9]{64}$/);
  });
});


describe("step_apt_update installs the document extractors", () => {
  // Memory Shard and Prime Radiant hand .docx/.odt/.rtf to libreoffice and PDFs
  // to pdftotext (src/lib/memory-extract.ts). On a PC without them every such
  // file an import reads fails as "extract-failed" (owner's laptop, 2026-10-15).
  // apt_update is also a step every update runs, so installed PCs get them too.
  const start = SOURCE.indexOf("step_apt_update() {");
  const body = SOURCE.slice(start, SOURCE.indexOf("\n}", start));

  it.each(["poppler-utils", "libreoffice-writer"])("installs %s", (pkg) => {
    expect(start).toBeGreaterThan(-1);
    expect(body).toMatch(new RegExp(`apt-get install[^\\n]*(\\\\\\n[^\\n]*)*\\b${pkg}\\b`));
  });

  it("installs unzip, which bun's installer refuses to run without (TASK-4145)", () => {
    expect(body).toMatch(/apt-get install[^\n]*(\\\n[^\n]*)*\bunzip\b/);
  });

  it("does not pull in the full LibreOffice suite", () => {
    expect(body).not.toMatch(/\blibreoffice(?![-\w])/);
  });
});

describe("CLAWBOX_SKIP_LOCAL_AI", () => {
  // The script's own switch line, then everything from the --step dispatch to
  // the closing summary, run with every step function replaced by a line that
  // names it.
  const switchLine = /^SKIP_LOCAL_AI=.*$/m.exec(SOURCE)?.[0] ?? "";
  const flow = SOURCE.slice(SOURCE.indexOf("DISPATCH_STEPS=("), SOURCE.indexOf("# ── Done ─"));
  const stubs = [...new Set(flow.match(/^\s*step_[a-z0-9_]+/gm)!.map((s) => s.trim()))]
    .map((name) => `${name}() { echo "RAN ${name}"; }`);

  function run(value: string | undefined, args: string[] = []) {
    const env: NodeJS.ProcessEnv = { ...process.env };
    delete env.CLAWBOX_SKIP_LOCAL_AI;
    if (value !== undefined) env.CLAWBOX_SKIP_LOCAL_AI = value;
    const script = [
      "set -euo pipefail",
      "CLAWBOX_USER=u PROJECT_DIR=/p PORT=1 GATEWAY_PORT=2 TERMINAL_WS_PORT=3",
      switchLine,
      "preflight_host() { :; }",
      ...stubs,
      flow,
    ].join("\n");
    const r = spawnSync("bash", ["-c", script, "install-x64.sh", ...args], { encoding: "utf8", env });
    expect(r.status, r.stderr).toBe(0);
    return r.stdout.split("\n");
  }
  const ran = (out: string[]) => out.filter((l) => l.startsWith("RAN "));

  it("leaves Ollama and llama.cpp out of the full install, one line for each, and nothing else", () => {
    const out = run("1");
    expect(ran(out)).toEqual(
      ran(run(undefined)).filter((l) => l !== "RAN step_ollama_install" && l !== "RAN step_llamacpp_install"),
    );
    const skipped = out.filter((l) => /skipped/.test(l));
    expect(skipped).toHaveLength(2);
    expect(skipped[0]).toMatch(/Ollama skipped.*--step ollama_install/);
    expect(skipped[1]).toMatch(/llama\.cpp runtime skipped.*later in Settings/);
  });

  it.each([[undefined], ["0"]])("installs both when it is %s", (value) => {
    const out = run(value);
    expect(ran(out)).toContain("RAN step_ollama_install");
    expect(ran(out)).toContain("RAN step_llamacpp_install");
    expect(out.join("\n")).not.toMatch(/skipped/);
  });

  it.each(["ollama_install", "llamacpp_install"])("--step %s still installs with it set", (step) => {
    expect(ran(run("1", ["--step", step]))).toEqual([`RAN step_${step}`]);
  });

  it("is read in the main flow only, never inside a step function", () => {
    const fullInstall = SOURCE.indexOf("# ── Full Install Mode");
    const uses = [...SOURCE.matchAll(/\$\{?SKIP_LOCAL_AI\b/g)].map((m) => m.index);
    expect(uses).toHaveLength(2);
    for (const at of uses) expect(at).toBeGreaterThan(fullInstall);
  });
});

describe("the x64 installer never runs the Jetson installer", () => {
  // The Jetson installer's root steps change as the appliance needs them; an
  // x64 host must not pick those changes up through a call into install.sh.
  // Three things keep it out: no x64 line runs install.sh, the packaged root
  // dispatcher is rewritten to the x64 step worker, and root runs its own
  // installed copy of install-x64.sh.
  const REPO_ROOT_FOR_X64 = path.dirname(INSTALLER);
  const X64_DIR = path.join(REPO_ROOT_FOR_X64, "scripts", "x64-migration");
  /** A shell or Python line that runs install.sh: by an interpreter, exec or source. */
  const RUNS_INSTALL_SH = /(?:^|[\s;&|(`])(?:\S*\/)?(?:bash|sh|exec|source|\.)\s+(?:-\S+\s+)*["']?(?:\S*\/)?install\.sh(?=["'\s;)]|$)/;

  function filesUnder(dir: string): string[] {
    return readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
      e.isDirectory() ? filesUnder(path.join(dir, e.name)) : [path.join(dir, e.name)]);
  }
  const codeLines = (file: string) =>
    readFileSync(file, "utf8").split("\n").filter((l) => l.trim() !== "" && !l.trim().startsWith("#"));

  it("finds what it looks for", () => {
    for (const line of ['bash "$SRC_DIR/install.sh" --step x', "  exec /bin/bash install.sh", ". ./install.sh", "sudo sh -e /opt/c/install.sh"]) {
      expect(RUNS_INSTALL_SH.test(line), line).toBe(true);
    }
    for (const line of ['exec /bin/bash "$ENTRYPOINT" --step "$step"', 'bash "$ROOT_STEP_DIR/clawbox-x64-install.sh"', "COVERED_PATHS=\"install.sh scripts\""]) {
      expect(RUNS_INSTALL_SH.test(line), line).toBe(false);
    }
  });

  it("no line of install-x64.sh or scripts/x64-migration runs install.sh", () => {
    const files = [INSTALLER, ...filesUnder(X64_DIR)];
    expect(files.length).toBeGreaterThan(5);
    const offenders = files.flatMap((file) =>
      codeLines(file).filter((l) => RUNS_INSTALL_SH.test(l)).map((l) => `${path.relative(REPO_ROOT_FOR_X64, file)}: ${l.trim()}`));
    expect(offenders).toEqual([]);
  });

  it("the packaged root dispatcher runs the x64 step worker, not the tree's entrypoint", () => {
    const build = readFileSync(path.join(X64_DIR, "build-package.py"), "utf8");
    expect(build).toContain(`dispatcher=replace_once(dispatcher, 'exec /bin/bash "$ENTRYPOINT" --step "$step"', f'exec /bin/bash {lib}clawbox-x64-step.sh "$step"')`);
    expect(readFileSync(path.join(REPO_ROOT_FOR_X64, "config", "clawbox-root-step.sh"), "utf8")).toContain('exec /bin/bash "$ENTRYPOINT" --step "$step"');
  });

  it("root runs its own installed copy of install-x64.sh", () => {
    expect(SOURCE).toContain('ROOT_INSTALLER_COPY="$ROOT_STEP_DIR/clawbox-x64-install.sh"');
    expect(SOURCE).toContain('install -o root -g root -m 0755 "$0" "$ROOT_INSTALLER_COPY"');
  });
});
