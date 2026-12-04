import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { spawnSync } from "child_process";
import crypto from "crypto";
import fs from "fs";
import os from "os";
import path from "path";

/**
 * The per-device hotspot credentials (scripts/device-secret.sh) and the
 * factory provisioning wrapper (scripts/provision-device.sh). The derivation
 * is byte-exact with the factory tooling that prints the sticker, so it is
 * checked against an independent implementation here (Node's HMAC), and the
 * two fixed vectors below pin it against silent drift.
 */

// Starts real bash/openssl processes: vitest's 5 s default is too tight on CI.
vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });

const REPO = path.resolve(__dirname, "../../..");
const DEVICE_SECRET = path.join(REPO, "scripts", "device-secret.sh");
const PROVISION = path.join(REPO, "scripts", "provision-device.sh");
const START_AP = fs.readFileSync(path.join(REPO, "scripts", "start-ap.sh"), "utf-8");
const INSTALL_SH = fs.readFileSync(path.join(REPO, "install.sh"), "utf-8");

const ALPHABET = "23456789abcdefghijkmnpqrstuvwxyz";
const ZEROS = "00".repeat(32);
const ONES = "ff".repeat(32);

function reference(secretHex: string): { ssid: string; psk: string } {
  const key = Buffer.from(secretHex, "hex");
  const mapped = (label: string, n: number) =>
    [...crypto.createHmac("sha256", key).update(label, "ascii").digest().subarray(0, n)]
      .map((b) => ALPHABET[b % 32])
      .join("");
  return {
    ssid: `ClawBox-${mapped("clawbox-hotspot-ssid-v1", 4).toUpperCase()}`,
    psk: mapped("clawbox-hotspot-psk-v1", 14),
  };
}

let tmp: string;
let etc: string;
let serialFile: string;

function run(script: string, args: string[], input = "", extraEnv: Record<string, string> = {}) {
  return spawnSync("bash", [script, ...args], {
    input,
    encoding: "utf-8",
    env: { ...process.env, CLAWBOX_ETC: etc, CLAWBOX_SERIAL_FILE: serialFile, ...extraEnv },
  });
}

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "device-secret-"));
  etc = path.join(tmp, "etc");
  serialFile = path.join(tmp, "serial-number");
  // The device tree carries a trailing NUL, which the script must strip.
  fs.writeFileSync(serialFile, "1420321000001\0");
});

afterEach(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

describe("device-secret.sh derivation", () => {
  it("has a 32-character alphabet without 0, 1, l or o", () => {
    expect(ALPHABET).toHaveLength(32);
    expect(new Set(ALPHABET).size).toBe(32);
    expect(ALPHABET).not.toMatch(/[01lo]/);
    expect(fs.readFileSync(DEVICE_SECRET, "utf-8")).toContain(`ALPHABET="${ALPHABET}"`);
  });

  it("matches the fixed vectors", () => {
    expect(reference(ZEROS)).toEqual({ ssid: "ClawBox-Q7M8", psk: "vkdynwkvv7sg5v" });
    expect(reference(ONES)).toEqual({ ssid: "ClawBox-DGVE", psk: "szki7yd9km7nd3" });
  });

  for (const secret of [ZEROS, ONES, crypto.randomBytes(32).toString("hex")]) {
    it(`derives the same SSID and PSK as an independent HMAC (${secret.slice(0, 8)}…)`, () => {
      const want = reference(secret);
      const r = run(DEVICE_SECRET, ["derive"], `${secret}\n`);
      expect(r.status).toBe(0);
      expect(r.stdout).toBe(`SSID=${want.ssid}\nPSK=${want.psk}\n`);
      const qr = run(DEVICE_SECRET, ["qr"], secret.toUpperCase());
      expect(qr.status).toBe(0);
      expect(qr.stdout).toBe(`WIFI:T:WPA;S:${want.ssid};P:${want.psk};;\n`);
    });
  }

  it("refuses anything but 64 hex characters", () => {
    for (const bad of ["", "abc", "zz".repeat(32), "00".repeat(31), "00".repeat(33)]) {
      const r = run(DEVICE_SECRET, ["derive"], bad);
      expect(r.status).toBe(2);
      expect(r.stdout).toBe("");
    }
  });

  it("never puts the secret on a command line", () => {
    const text = fs.readFileSync(DEVICE_SECRET, "utf-8");
    expect(text).not.toMatch(/hexkey|-hmac\b|-macopt/);
  });
});

describe("device-secret.sh install / load", () => {
  it("installs a 0600 file bound to this board's serial and loads it back", () => {
    const r = run(DEVICE_SECRET, ["install"], ONES);
    expect(r.status).toBe(0);
    expect(r.stdout + r.stderr).not.toContain(ONES);
    const file = path.join(etc, "device-secret");
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    expect(fs.readFileSync(file, "utf-8")).toBe(`serial=1420321000001\nsecret=${ONES}\n`);

    const load = run(DEVICE_SECRET, ["load"]);
    expect(load.status).toBe(0);
    const want = reference(ONES);
    expect(load.stdout).toBe(`SSID=${want.ssid}\nPSK=${want.psk}\n`);
    expect(load.stdout + load.stderr).not.toContain(ONES);
  });

  it("exits 3 when the box has no device secret", () => {
    expect(run(DEVICE_SECRET, ["load"]).status).toBe(3);
  });

  it("ignores a secret cloned from another board (exit 4, nothing printed)", () => {
    expect(run(DEVICE_SECRET, ["install"], ONES).status).toBe(0);
    fs.writeFileSync(serialFile, "1420321000999\0");
    const r = run(DEVICE_SECRET, ["load"]);
    expect(r.status).toBe(4);
    expect(r.stdout).toBe("");
    expect(r.stderr).toContain("device secret belongs to another board (cloned image?) — ignored");
    expect(r.stderr).not.toContain(ONES);
  });

  it("refuses to install without a board serial", () => {
    fs.rmSync(serialFile);
    expect(run(DEVICE_SECRET, ["install"], ONES).status).toBe(2);
    expect(fs.existsSync(path.join(etc, "device-secret"))).toBe(false);
  });
});

// Fake `passwd -S` / `runuser` so the owner guard can be driven without a
// real clawbox account. PASSWD_STATUS = P | L | NP | "" (unreadable);
// CHKPWD_RC = what unix_chkpwd answers for the legacy password (0 = it
// verifies, 7 = an owner's own password). The default is a stock box: the
// image's own password, still verifying.
function stockEnv(passwdStatus = "P", chkpwdRc = "0"): Record<string, string> {
  const bin = path.join(tmp, "bin");
  const root = path.join(tmp, "root");
  fs.mkdirSync(bin, { recursive: true });
  fs.mkdirSync(path.join(root, "data"), { recursive: true });
  fs.writeFileSync(
    path.join(bin, "passwd"),
    '#!/bin/sh\n[ -n "$PASSWD_STATUS" ] || exit 1\necho "clawbox $PASSWD_STATUS 2026-01-01 0 99999 7 -1"\n',
    { mode: 0o755 },
  );
  fs.writeFileSync(path.join(bin, "runuser"), '#!/bin/sh\ncat >/dev/null\nexit "$CHKPWD_RC"\n', { mode: 0o755 });
  return {
    PATH: `${bin}:${process.env.PATH}`,
    CLAWBOX_ROOT: root,
    PASSWD_STATUS: passwdStatus,
    CHKPWD_RC: chkpwdRc,
  };
}

describe("provision-device.sh", () => {
  it("--dry-run validates and prints the plan without writing or revealing the PSK", () => {
    const r = run(PROVISION, ["--dry-run"], ZEROS, stockEnv());
    expect(r.status).toBe(0);
    expect(r.stdout).toContain("ClawBox-Q7M8");
    expect(r.stdout).toContain("dry run");
    expect(r.stdout + r.stderr).not.toContain(reference(ZEROS).psk);
    expect(r.stdout + r.stderr).not.toContain(ZEROS);
    expect(fs.existsSync(path.join(etc, "device-secret"))).toBe(false);
  });

  it("--dry-run refuses a malformed secret", () => {
    expect(run(PROVISION, ["--dry-run"], "nope", stockEnv()).status).toBe(2);
  });

  it("accepts a stock box still carrying only the legacy image password", () => {
    const r = run(PROVISION, ["--dry-run"], ZEROS, stockEnv("P", "0"));
    expect(r.status).toBe(0);
  });

  // TASK-1572: an already set-up customer box must never be provisioned —
  // that would change its hotspot. Every owner signal alone refuses, and so
  // does doubt.
  it.each([
    ["setup completed", { config: '{"setup_complete": true}' }],
    ["owner password flag", { config: '{"password_configured":true}' }],
    ["own hotspot settings", { hotspotEnv: "HOTSPOT_SSID=Home\n" }],
    ["an owner password in shadow", { status: "P", rc: "7" }],
    ["unreadable password state", { status: "" }],
    ["password check failed", { status: "P", rc: "9" }],
    ["a locked password (a hash may sit behind the lock)", { status: "L" }],
    ["a dangling hotspot.env symlink", { hotspotLink: true }],
  ])("refuses a box with %s", (_label, c: { config?: string; hotspotEnv?: string; hotspotLink?: boolean; status?: string; rc?: string }) => {
    const env = stockEnv(c.status ?? "P", c.rc ?? "0");
    if (c.config) fs.writeFileSync(path.join(env.CLAWBOX_ROOT, "data", "config.json"), c.config);
    if (c.hotspotEnv) fs.writeFileSync(path.join(env.CLAWBOX_ROOT, "data", "hotspot.env"), c.hotspotEnv);
    if (c.hotspotLink) fs.symlinkSync(path.join(tmp, "nowhere"), path.join(env.CLAWBOX_ROOT, "data", "hotspot.env"));
    for (const args of [["--dry-run"], []]) {
      const r = run(PROVISION, args, ZEROS, env);
      expect(r.status).not.toBe(0);
      expect(fs.existsSync(path.join(etc, "device-secret"))).toBe(false);
      expect(fs.existsSync(path.join(etc, "provisioned"))).toBe(false);
    }
  });

  it("is installed root-owned beside start-ap.sh, which finds device-secret.sh as a sibling", () => {
    expect(INSTALL_SH).toMatch(/device-secret\.sh provision-device\.sh \\\n\s+wifi-failover\.sh start-ap\.sh/);
    expect(START_AP).toContain('DEVICE_SECRET_SH="$(dirname "${BASH_SOURCE[0]}")/device-secret.sh"');
  });
});

describe("start-ap.sh hotspot credentials and captive probes", () => {
  it("prefers the owner's hotspot.env, then the device credentials, then the legacy open AP", () => {
    expect(START_AP).toContain('SSID="${HOTSPOT_SSID:-${DEVICE_SSID:-ClawBox-Setup}}"');
    expect(START_AP).toMatch(/AP_PSK="\$HOTSPOT_PASSWORD"; AP_SECURITY=owner/);
    expect(START_AP).toMatch(/AP_PSK="\$DEVICE_PSK"; AP_SECURITY=device/);
    expect(START_AP).toMatch(/AP_PSK=""; AP_SECURITY=open/);
    expect(START_AP).toContain('AP_SECURITY="$AP_SECURITY"');
    // The PSK goes to nmcli, never to the log.
    expect(START_AP).not.toMatch(/echo[^\n]*\$(AP_PSK|DEVICE_PSK|HOTSPOT_PASSWORD)/);
  });

  it("keeps the AP profile name the watchdog and failover look for", () => {
    expect(START_AP).toContain('CON_NAME="ClawBox-Setup"');
  });

  it("resolves only the probe hosts to the AP, and only during first setup", () => {
    const hosts = START_AP.match(/CAPTIVE_PROBE_HOSTS="([^"]+)"/)?.[1].split(" ");
    expect(hosts).toEqual([
      "connectivitycheck.gstatic.com", "connectivitycheck.android.com", "clients1.google.com",
      "clients3.google.com", "captive.apple.com", "www.msftconnecttest.com", "www.msftncsi.com",
      "detectportal.firefox.com", "nmcheck.gnome.org", "connectivity-check.ubuntu.com",
    ]);
    expect(START_AP).toContain('echo "address=/${probe_host}/${AP_IP}"');
    expect(START_AP).not.toMatch(/address=\/#\//);
    // ...and only on a box the packing script provisioned: any other box keeps
    // the answers it always gave (TASK-1572: zero impact on existing boxes).
    expect(START_AP).toMatch(/if \[ "\$provisioned" = true \] && \[ "\$setup_complete" != true \]; then\n\s+\{\n\s+echo "# Captive-portal probe hosts/);
    expect(START_AP).toContain('rm -f "$CAPTIVE_PROBES_CONF"');
    // install.sh's DNS step removes the probes only once setup is complete.
    const step = INSTALL_SH.slice(INSTALL_SH.indexOf("step_captive_portal_dns() {"));
    const body = step.slice(0, step.indexOf("\n}"));
    expect(body).toMatch(/setup_complete[^\n]*\n\s+rm -f "\$DNSMASQ_DIR\/captive-probes\.conf"/);
  });

  it("set-password records /etc/shadow's inode and nanosecond mtime after the change (src/lib/system-password.ts reads them)", () => {
    const src = fs.readFileSync(DEVICE_SECRET, "utf-8");
    const start = src.indexOf("cmd_set_password() {");
    const fn = src.slice(start, src.indexOf("\n}", start));
    expect(fn).toContain('ino="$(stat -c %i /etc/shadow)"');
    expect(fn).toContain('mtime="$(date -r /etc/shadow +%s%N)"');
    expect(fn).toContain(`printf '%s %s %s\\n' "$status" "$ino" "$mtime" >"$tmp"`);
    expect(fn.indexOf("/usr/sbin/chpasswd")).toBeLessThan(fn.indexOf("stat -c %i /etc/shadow"));
  });

  it("survives a factory reset: the secret lives in /etc, which the reset does not wipe", () => {
    expect(fs.readFileSync(DEVICE_SECRET, "utf-8")).toContain('ETC_DIR="${CLAWBOX_ETC:-/etc/clawbox}"');
    const reset = fs.readFileSync(path.join(REPO, "src/app/setup-api/setup/reset/route.ts"), "utf-8");
    expect(reset).not.toMatch(/\/etc\/clawbox/);
  });
});
