/**
 * install.sh's `os_updates_check` and `os_updates_apply` (TASK-2756), run for
 * real over stand-ins for apt, dpkg and systemd: what is held, that the holds
 * are put back as they were, and what a refused run says.
 */
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });

const INSTALL_SH = readFileSync(path.join(process.cwd(), "install.sh"), "utf8");
const SECTION = (() => {
  const start = INSTALL_SH.indexOf("OS_UPDATES_DIR=");
  const apply = INSTALL_SH.indexOf("\nstep_os_updates_apply() {", start);
  if (start < 0 || apply < 0) throw new Error("the Ubuntu update steps are not in install.sh");
  return INSTALL_SH.slice(start, INSTALL_SH.indexOf("\n}\n", apply) + 3);
})();

/** name, installed, waiting, archive */
const PACKAGES = [
  ["curl", "7.1", "7.2", "Ubuntu:22.04/jammy-updates, Ubuntu:22.04/jammy-security"],
  ["tzdata", "2025a", "2026a", "Ubuntu:22.04/jammy-updates"],
  ["nvidia-l4t-kernel", "36.5.0", "36.5.2", "L4T Jetson T234:stable"],
  ["nvidia-l4t-initrd", "36.5.0", "36.5.2", "L4T Jetson T234:stable"],
  ["nvidia-l4t-bootloader", "36.5.0", "36.5.2", "L4T Jetson T234:stable"],
  ["linux-firmware", "3.40", "3.42", "Ubuntu:22.04/jammy-updates"],
  ["grub-common", "2.06-1", "2.06-2", "Ubuntu:22.04/jammy-updates"],
  ["initramfs-tools", "0.140", "0.141", "Ubuntu:22.04/jammy-updates"],
  ["nodejs", "24.1", "24.2", "Node Source:unknown"],
  ["zlib1g", "1.2", "1.3", "Ubuntu:24.04/noble-updates"],
] as const;
const MUST_STAY: string[] = PACKAGES.map(([name]) => name).filter((name) => name !== "curl" && name !== "tzdata");

let dir = "";
const at = (name: string) => path.join(dir, name);
const text = (name: string) => (existsSync(at(name)) ? readFileSync(at(name), "utf8") : "");
const held = () => text("held").split("\n").filter(Boolean).sort();
const status = (action: "check" | "apply") => JSON.parse(readFileSync(at(`status/${action}.json`), "utf8")) as {
  phase: string; step: string; code: string; error: string; packages: { name: string; from: string; to: string; security: boolean }[];
};

function stub(name: string, body: string) {
  writeFileSync(at(`bin/${name}`), `#!/usr/bin/env bash\nD=${JSON.stringify(dir)}\n${body}\n`);
  chmodSync(at(`bin/${name}`), 0o755);
}

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), "os-updates-"));
  mkdirSync(at("bin"));
  writeFileSync(at("held"), "");
  writeFileSync(at("os-release"), 'VERSION_ID="22.04"\n');
  writeFileSync(at("installed"), PACKAGES.map(([name, from]) => `${name} ${from}\n`).join(""));
  writeFileSync(at("waiting"), PACKAGES.map(([name, from, to, origin]) => `Inst ${name} [${from}] (${to} ${origin} [arm64])\n`).join(""));
  writeFileSync(at("ubuntu-archives"), "http://ports.ubuntu.com/ubuntu-ports/\nhttps://mirror.example.org/pub/ubuntu/\n");
  stub("fuser", '[ -e "$D/locked" ]');
  stub("systemctl", 'cat "$D/units" 2>/dev/null; true');
  stub("apt-mark", `
    case "$1" in
      showhold) cat "$D/held" ;;
      hold) shift; printf '%s\\n' "$@" >> "$D/held"; sort -u -o "$D/held" "$D/held" ;;
      unhold) shift; for p in "$@"; do grep -Fxv -- "$p" "$D/held" > "$D/held.new"; mv "$D/held.new" "$D/held"; done ;;
    esac`);
  stub("dpkg", '[ "$1" = --print-architecture ] && echo arm64');
  stub("dpkg-query", `
    case "$*" in
      *binary:Package*) awk '{ print "installed " $1 }' "$D/installed" ;;
      *) awk -v p="\${@: -1}" -v end="$(case "$*" in *'\\n'*) echo nl ;; esac)" '$1 == p { printf "installed %s%s", $2, (end ? "\\n" : "") }' "$D/installed" ;;
    esac`);
  // What is held is not in the answer, and an install changes what is installed.
  stub("apt-get", `
    echo "$*" >> "$D/apt-calls"
    open() { while read -r l; do set -- $l; grep -Fxq -- "$2" "$D/held" || { [ "$(awk -v p="$2" '$1 == p { print $2 }' "$D/installed")" = "\${4#(}" ] || echo "$l"; }; done < "$D/waiting"; }
    case "$*" in
      "-s "*) open ;;
      indextargets*) cat "$D/ubuntu-archives" ;;
      *" update"*|"update"*) cat "$D/update-says" 2>/dev/null; [ ! -e "$D/update-says" ] ;;
      *--download-only*) [ ! -e "$D/lists-change" ] || cat "$D/lists-change" >> "$D/waiting"; [ ! -e "$D/download-slow" ] || exec sleep 20; [ ! -e "$D/download-fails" ] || { echo "E: Failed to fetch x"; exit 100; } ;;
      *upgrade)
        cp "$D/held" "$D/held-during-install"
        cat "$D/install-says" 2>/dev/null
        [ ! -e "$D/install-fails" ] || { echo "E: Sub-process /usr/bin/dpkg returned an error code (1)"; exit 100; }
        open | while read -r _ name _ to _; do sed -i "s/^$name .*/$name \${to#(}/" "$D/installed"; done ;;
    esac`);
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

function run(step: "step_os_updates_check" | "step_os_updates_apply" | "os_updates_recover_holds", before = "") {
  return spawnSync("bash", ["-c", `set -euo pipefail\nrecover_dpkg() { :; }\n${SECTION}\n${before}\n${step}`], {
    encoding: "utf8",
    env: {
      ...process.env,
      PATH: `${at("bin")}:${process.env.PATH}`,
      CLAWBOX_OS_UPDATES_DIR: at("status"),
      CLAWBOX_OS_RELEASE: at("os-release"),
      CLAWBOX_REBOOT_REQUIRED_FLAG: at("reboot-required"),
      CLAWBOX_OS_UPDATES_RETRY_S: "0",
    },
  });
}

describe("the hold list", () => {
  it("covers NVIDIA's L4T, the kernel, and the bootloader and initrd packages", () => {
    const list = /^OS_UPDATES_HELD=\(([^)]*)\)/m.exec(INSTALL_SH)?.[1].match(/'[^']+'/g)?.map((g) => g.slice(1, -1));
    expect(list).toEqual([
      "nvidia-l4t-*", "nvidia-jetpack*", "linux-*",
      "grub*", "shim*", "u-boot*", "flash-kernel*", "initramfs-tools*", "busybox-initramfs",
    ]);
  });
});

describe("os_updates_check", () => {
  it("lists only this Ubuntu release's own updates, installs nothing and leaves the holds as they were", () => {
    writeFileSync(at("held"), "tzdata-legacy\n");
    const r = run("step_os_updates_check");
    expect(r.status, r.stderr).toBe(0);
    expect(status("check")).toMatchObject({
      phase: "done",
      packages: [
        { name: "curl", from: "7.1", to: "7.2", security: true },
        { name: "tzdata", from: "2025a", to: "2026a", security: false },
      ],
    });
    expect(held()).toEqual(["tzdata-legacy"]);
    expect(text("installed")).toContain("curl 7.1");
  });

  it.each([
    "E: Failed to fetch http://ports.ubuntu.com/ubuntu-ports/dists/jammy/InRelease  Could not resolve",
    "E: The repository 'http://ports.ubuntu.com/ubuntu-ports jammy InRelease' is not signed.",
    "E: Failed to fetch https://mirror.example.org/pub/ubuntu/dists/jammy/InRelease  503",
    "E: Some index files failed to download.",
  ])("does not call a box up to date when Ubuntu's own list did not refresh: %s", (said) => {
    writeFileSync(at("update-says"), `${said}\n`);
    expect(run("step_os_updates_check").status).not.toBe(0);
    expect(status("check")).toMatchObject({ phase: "failed", code: "offline" });
  });

  it.each([
    "E: Failed to fetch https://deb.nodesource.com/node_24.x/dists/nodistro/InRelease  503",
    "W: GPG error: https://deb.nodesource.com/node_24.x nodistro InRelease: NO_PUBKEY 2F59B5F99B1BE0B4\nE: The repository 'https://deb.nodesource.com/node_24.x nodistro InRelease' is not signed.",
    "E: Failed to fetch https://download.docker.com/linux/ubuntu/dists/jammy/InRelease  503",
    "E: Failed to fetch https://ppa.launchpadcontent.net/x/y/ubuntu/dists/jammy/InRelease  503",
    "E: Failed to fetch http://packages.ros.org/ros2/ubuntu/dists/jammy/InRelease  503",
  ])("goes on when only another vendor's archive failed: %s", (said) => {
    writeFileSync(at("update-says"), `${said}\n`);
    expect(run("step_os_updates_check").status).toBe(0);
    expect(status("check").packages).toHaveLength(2);
  });

  it("does not go on when no list of Ubuntu's is on the box to tell whose the failed one is", () => {
    writeFileSync(at("ubuntu-archives"), "");
    writeFileSync(at("update-says"), "E: Failed to fetch https://mirror.example.org/pub/ubuntu/dists/jammy/InRelease  503\n");
    expect(run("step_os_updates_check").status).not.toBe(0);
    expect(status("check")).toMatchObject({ phase: "failed", code: "offline" });
  });
});

describe("os_updates_apply", () => {
  it("installs with NVIDIA, kernel and boot packages held, then puts back exactly the holds there were", () => {
    writeFileSync(at("held"), "linux-firmware\n");
    const r = run("step_os_updates_apply");
    expect(r.status, r.stderr).toBe(0);
    expect(text("held-during-install").split("\n")).toEqual(expect.arrayContaining(MUST_STAY));
    expect(held()).toEqual(["linux-firmware"]);
    expect(existsSync(at("status/holds.added"))).toBe(false);

    expect(status("apply")).toMatchObject({ phase: "done", code: "" });
    expect(status("apply").packages.map((p) => p.name)).toEqual(["curl", "tzdata"]);
    expect(status("check")).toMatchObject({ phase: "done", packages: [] });
    for (const [name, from] of PACKAGES.filter(([n]) => MUST_STAY.includes(n))) expect(text("installed")).toContain(`${name} ${from}\n`);
    // The packages are in the step's output, which is the update log.
    expect(r.stdout).toContain("curl 7.1 -> 7.2 (security)");
    expect(text("apt-calls")).not.toMatch(/dist-upgrade|full-upgrade|do-release-upgrade/);
  });

  it("puts the holds back when the install fails, and says it failed", () => {
    writeFileSync(at("install-fails"), "");
    expect(run("step_os_updates_apply").status).not.toBe(0);
    expect(status("apply")).toMatchObject({ phase: "failed", code: "install" });
    expect(status("apply").error).toContain("not installed: curl tzdata");
    expect(held()).toEqual([]);
  });

  it("does not call a failed install an apt lock because apt had waited for the lock first", () => {
    writeFileSync(at("install-says"), "Waiting for cache lock: Could not get lock /var/lib/dpkg/lock-frontend. It is held by process 7 (apt-get)\n");
    writeFileSync(at("install-fails"), "");
    expect(run("step_os_updates_apply").status).not.toBe(0);
    expect(status("apply")).toMatchObject({ phase: "failed", code: "install" });
  });

  it("reads back a package that is installed for two architectures", () => {
    writeFileSync(at("installed"), `${text("installed")}curl 7.1\n`);
    const r = run("step_os_updates_apply");
    expect(r.status, r.stderr).toBe(0);
    expect(status("apply")).toMatchObject({ phase: "done" });
  });

  it("stops a download that has used up its hour, before anything is installed", () => {
    writeFileSync(at("download-slow"), "");
    // The clock an hour less two seconds on, once the run has noted its start.
    const r = run("step_os_updates_apply", 'date() { echo $(( $(command date "$@") + ${OSU_STARTED:+3598}+0 )); }');
    expect(r.status).not.toBe(0);
    expect(status("apply")).toMatchObject({ phase: "failed", step: "download", code: "download" });
    expect(status("apply").error).toContain("longer than an hour");
    expect(text("installed")).toContain("curl 7.1");
    expect(held()).toEqual([]);
  });

  it("installs nothing once the hour is used up, even with every package here already", () => {
    const r = run("step_os_updates_apply", 'date() { echo $(( $(command date "$@") + ${OSU_STARTED:+3601}+0 )); }');
    expect(r.status).not.toBe(0);
    expect(status("apply")).toMatchObject({ phase: "failed", step: "download", code: "download" });
    expect(text("installed")).toContain("curl 7.1");
  });

  it.each([
    ["a new version of Ubuntu's own", "Inst wget [1.20] (1.21 Ubuntu:22.04/jammy-security [arm64])"],
    ["another vendor's", "Inst google-chrome-stable [1] (2 Google LLC:stable [arm64])"],
  ])("installs only what it looked at: lists that change during the download, with %s", (_what, line) => {
    writeFileSync(at("lists-change"), `${line}\n`);
    const foreign = line.includes("Google");
    const r = run("step_os_updates_apply");
    expect(r.status === 0, r.stderr).toBe(foreign);
    if (foreign) {
      expect(text("held-during-install")).toContain("google-chrome-stable");
      expect(status("apply").packages.map((p) => p.name)).toEqual(["curl", "tzdata"]);
    } else {
      expect(status("apply")).toMatchObject({ phase: "failed", step: "download", code: "interrupted" });
      expect(text("installed")).toContain("curl 7.1");
    }
    expect(text("installed")).not.toMatch(/google-chrome-stable 2|wget 1\.21/);
    expect(held()).toEqual([]);
  });

  it("installs nothing on a disk that is nearly full, and clears the downloads either way", () => {
    stub("df", 'printf "  Avail\\n1048576\\n"');
    expect(run("step_os_updates_apply").status).not.toBe(0);
    expect(status("apply")).toMatchObject({ phase: "failed", step: "download", code: "failed" });
    expect(status("apply").error).toBe("An update needs 2 GB of free disk space and this box has 1024 MB. Nothing was installed");
    expect(text("installed")).toContain("curl 7.1");
    expect(text("apt-calls")).toMatch(/^clean$/m);
    expect(held()).toEqual([]);

    writeFileSync(at("apt-calls"), "");
    stub("df", 'printf "  Avail\\n4194304\\n"');
    const r = run("step_os_updates_apply");
    expect(r.status, r.stderr).toBe(0);
    expect(text("apt-calls")).toMatch(/^clean$/m);
  });

  it("unpacks only what is on the disk already", () => {
    expect(run("step_os_updates_apply").status).toBe(0);
    expect(text("apt-calls").split("\n").filter((call) => / upgrade$/.test(call) && !/^-s |--download-only/.test(call)))
      .toEqual([expect.stringContaining("--no-download upgrade")]);
  });

  it("says it is repairing while it finishes an install that was cut", () => {
    const r = run("step_os_updates_check", 'recover_dpkg() { cp "$OS_UPDATES_DIR/check.json" "$OS_UPDATES_DIR/../during-repair.json"; }');
    expect(r.status, r.stderr).toBe(0);
    expect(JSON.parse(text("during-repair.json"))).toMatchObject({ phase: "running", step: "repair" });
    expect(status("check")).toMatchObject({ phase: "done", packages: [{ name: "curl" }, { name: "tzdata" }] });
  });

  it("takes off what a killed run left held, and only that", () => {
    mkdirSync(at("status"));
    writeFileSync(at("held"), "linux-firmware\nnvidia-l4t-kernel\n");
    writeFileSync(at("status/holds.added"), "nvidia-l4t-kernel\n");
    expect(run("os_updates_recover_holds").status).toBe(0);
    expect(held()).toEqual(["linux-firmware"]);
    expect(INSTALL_SH.slice(INSTALL_SH.indexOf("\nstep_apt_update() {")).slice(0, 400)).toContain("os_updates_recover_holds");
  });

  it("changes nothing and names the lock when apt is locked", () => {
    writeFileSync(at("locked"), "");
    const r = run("step_os_updates_apply");
    expect(r.status).not.toBe(0);
    expect(r.stderr).toContain("Error: The apt lock is held: another update is running (often unattended-upgrades)");
    expect(status("apply")).toMatchObject({ phase: "failed", code: "apt_locked" });
    expect(text("apt-calls")).toBe("");
    expect(held()).toEqual([]);
  });

  it("is refused while a ClawBox update's root step runs", () => {
    writeFileSync(at("units"), "clawbox-root-update@rebuild_reboot.service loaded activating start ClawBox Root Update Step\n");
    const r = run("step_os_updates_apply");
    expect(r.status).not.toBe(0);
    expect(status("apply")).toMatchObject({ phase: "failed", code: "clawbox_update" });
    expect(text("apt-calls")).toBe("");
  });

  it("is refused while another Ubuntu update holds the lock, whose status it leaves alone", () => {
    mkdirSync(at("status"));
    const r = run("step_os_updates_apply", `exec 7>>${JSON.stringify(at("status/lock"))}; flock -n 7`);
    expect(r.status).not.toBe(0);
    expect(r.stderr).toContain("already running");
    expect(existsSync(at("status/apply.json"))).toBe(false);
  });
});
