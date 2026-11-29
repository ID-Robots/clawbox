/**
 * `step_google_chrome_install`, in both installers (install.sh and its twin in
 * install-x64.sh), run for real over stand-ins: what Settings → Browser →
 * Install Google Chrome dispatches as `--step google_chrome_install`.
 *
 * It used to be amd64 only. Google's repository builds Chrome for arm64 now
 * too, so the step asks the repository which architectures it has, installs
 * on the box's own with the source line THAT architecture's package
 * recognises as its own (`arch=arm64` for the arm64 package's cron job), and
 * is a clean no-op that says so on one it has no build for.
 */
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });

const ROOT = process.cwd();

function sliceFunction(source: string, name: string): string {
  const start = source.indexOf(`\n${name}() {`);
  if (start < 0) throw new Error(`${name}() not found`);
  const end = source.indexOf("\n}\n", start + 1);
  return source.slice(start + 1, end + 3);
}

let dir = "";
let bin = "";
beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), "google-chrome-step-"));
  bin = path.join(dir, "bin");
  mkdirSync(bin);
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

function stub(name: string, body: string) {
  const file = path.join(bin, name);
  writeFileSync(file, `#!/usr/bin/env bash\n${body}\n`);
  chmodSync(file, 0o755);
}

/**
 * The step with `arch` as the box's dpkg architecture and `release` as what
 * Google's Release file says (null: it cannot be fetched).
 */
function runStep(installer: string, arch: string, release: string | null) {
  const source = readFileSync(path.join(ROOT, installer), "utf8");
  const calls = path.join(dir, "calls");
  stub("dpkg", `[ "\${1:-}" = "--print-architecture" ] && echo ${arch}`);
  stub("curl", [
    `url=""; out=""`,
    `while [ $# -gt 0 ]; do case "$1" in -o) out="$2"; shift ;; https://*) url="$1" ;; esac; shift; done`,
    `echo "curl $url" >> "${calls}"`,
    `case "$url" in`,
    release === null ? `  */Release) exit 22 ;;` : `  */Release) printf 'Origin: Google LLC\\nArchitectures: %s\\nComponents: main\\n' '${release}' ;;`,
    `  */linux_signing_key.pub) printf -- '-----BEGIN PGP PUBLIC KEY BLOCK-----\\nx\\n' > "$out" ;;`,
    `esac`,
  ].join("\n"));
  stub("apt-get", `echo "apt-get $*" >> "${calls}"`);
  const etc = path.join(dir, "etc");
  const script = [
    `GOOGLE_CHROME_KEY_URL="https://dl.google.com/linux/linux_signing_key.pub"`,
    `GOOGLE_CHROME_KEYRING="${etc}/apt/keyrings/google-chrome.asc"`,
    `GOOGLE_CHROME_SOURCE_LIST="${etc}/google-chrome.list"`,
    `GOOGLE_CHROME_DEFAULTS="${etc}/default-google-chrome"`,
    `GOOGLE_CHROME_RELEASE_URL="https://dl.google.com/linux/chrome/deb/dists/stable/Release"`,
    "is_test_mode() { return 1; }",
    "wait_for_apt() { :; }",
    "google_chrome_installed() { return 1; }",
    sliceFunction(source, "google_chrome_repo_arches"),
    sliceFunction(source, "step_google_chrome_install"),
    "step_google_chrome_install; echo rc=$?",
  ].join("\n");
  mkdirSync(etc, { recursive: true });
  const r = spawnSync("bash", ["-c", script], { encoding: "utf8", env: { ...process.env, PATH: `${bin}:/usr/bin:/bin` } });
  const list = path.join(etc, "google-chrome.list");
  return {
    out: `${r.stdout}${r.stderr}`,
    calls: existsSync(calls) ? readFileSync(calls, "utf8") : "",
    source: existsSync(list) ? readFileSync(list, "utf8").trim() : null,
  };
}

describe.each(["install.sh", "install-x64.sh"])("%s step_google_chrome_install", (installer) => {
  it("installs on arm64 now that Google builds it, with the source line the arm64 package keeps", () => {
    const r = runStep(installer, "arm64", "amd64 arm64");
    expect(r.out).toContain("rc=0");
    expect(r.source).toBe(`deb [arch=arm64 signed-by=${dir}/etc/apt/keyrings/google-chrome.asc] https://dl.google.com/linux/chrome/deb/ stable main`);
    expect(r.calls).toContain("apt-get install -y -qq google-chrome-stable");
  });

  it("keeps amd64 exactly as it was, with no download it did not make before", () => {
    const r = runStep(installer, "amd64", null);
    expect(r.out).toContain("rc=0");
    expect(r.source).toMatch(/^deb \[arch=amd64 signed-by=/);
    expect(r.calls).not.toContain("/Release");
  });

  it("is a clean no-op that says so where Google has no build, and never touches apt", () => {
    const r = runStep(installer, "armhf", "amd64 arm64");
    expect(r.out).toContain("rc=0");
    expect(r.out).toContain("Google publishes no Linux build of Chrome for armhf (its repository has: amd64 arm64)");
    expect(r.calls).not.toContain("apt-get");
    expect(r.calls).not.toContain("linux_signing_key");
    expect(r.source).toBeNull();
  });

  it("fails, so a dispatched step says so, when the repository cannot be read", () => {
    const r = runStep(installer, "arm64", null);
    expect(r.out).toContain("rc=1");
    expect(r.out).toContain("could not read which architectures Google's repository builds Chrome for");
    expect(r.calls).not.toContain("apt-get");
  });
});

describe("install.sh's full install", () => {
  it("adds Chrome where it always did, and leaves it to Settings on a Jetson", () => {
    const source = readFileSync(path.join(ROOT, "install.sh"), "utf8");
    const at = source.indexOf('log "Installing Google Chrome (amd64 only)..."');
    expect(at).toBeGreaterThan(0);
    const block = source.slice(at, source.indexOf("\nfi\n", at));
    expect(block).toMatch(/if \[ "\$\(dpkg --print-architecture 2>\/dev\/null \|\| true\)" = amd64 \]; then\n\s+step_google_chrome_install/);
  });
});
