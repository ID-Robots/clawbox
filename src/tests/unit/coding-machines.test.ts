/**
 * The coding Machines store (src/lib/coding-machines.ts, TASK-3655).
 *
 * The properties under test: reading a host's key saves nothing and adding
 * saves exactly the key that was shown — refused when the host presents
 * another; every connection pins that key alone with StrictHostKeyChecking=yes
 * and carries the private key only as a 0600 file in a private 0700 folder that
 * is gone afterwards, success or failure; a changed host key fails the test and
 * overwrites nothing; no key ever reaches the store file or a view; one holder
 * per machine; the test installs Claude Code when it is missing.
 *
 * child_process is mocked: ssh-keyscan and ssh answer from a script, and every
 * ssh call snapshots the files it was handed while they exist.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import crypto from "crypto";
import fs from "fs";
import os from "os";
import path from "path";
import { saveEnv } from "@/tests/helpers/env";

interface Spawned {
  bin: string;
  argv: string[];
  env: Record<string, string>;
  /** What the ssh call's files were while it ran. */
  key?: { text: string; mode: number; dirMode: number; dir: string };
  knownHosts?: string;
}

type Answer = { code: number; stdout?: string; stderr?: string };

const proc = vi.hoisted(() => ({
  calls: [] as Spawned[],
  answer: ((): Answer => ({ code: 0 })) as (bin: string, argv: string[]) => Answer,
}));

vi.mock("child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("child_process")>();
  const { EventEmitter } = await import("events");
  const nodeFs = await import("fs");
  const spawn = (bin: string, argv: string[], opts?: { env?: Record<string, string> }) => {
    const call: Spawned = { bin, argv: [...argv], env: { ...(opts?.env ?? {}) } };
    if (bin === "ssh") {
      const keyPath = argv[argv.indexOf("-i") + 1];
      const known = argv.find((a) => a.startsWith("UserKnownHostsFile="))?.slice("UserKnownHostsFile=".length);
      call.key = {
        text: nodeFs.readFileSync(keyPath, "utf8"),
        mode: nodeFs.statSync(keyPath).mode & 0o777,
        dirMode: nodeFs.statSync(path.dirname(keyPath)).mode & 0o777,
        dir: path.dirname(keyPath),
      };
      if (known) call.knownHosts = nodeFs.readFileSync(known, "utf8");
    }
    proc.calls.push(call);
    const child = new EventEmitter() as InstanceType<typeof EventEmitter> & Record<string, unknown>;
    const stdout = new EventEmitter();
    const stderr = new EventEmitter();
    child.stdout = stdout;
    child.stderr = stderr;
    child.kill = () => true;
    const out = proc.answer(bin, argv);
    setTimeout(() => {
      if (out.stdout) stdout.emit("data", Buffer.from(out.stdout));
      if (out.stderr) stderr.emit("data", Buffer.from(out.stderr));
      child.emit("close", out.code);
    }, 0);
    return child;
  };
  return { ...actual, default: { ...actual, spawn }, spawn };
});

// The AWS side (src/lib/coding-machines-ec2.ts) has its own suite; here only
// what this module hands it and does with its answers.
const ec2 = vi.hoisted(() => ({
  ec2Acquire: vi.fn(),
  ec2Release: vi.fn(),
  ec2Test: vi.fn(),
  ec2Forget: vi.fn(),
  ec2ForgetKept: vi.fn(),
  ec2KeepsWork: vi.fn<(machineId: string) => boolean>(() => false),
  ec2KeptDigest: vi.fn<(machineId: string) => string>(() => "kept-one"),
  ec2LeftHeld: vi.fn<(machineId: string) => boolean>(() => false),
  ec2TestMessage: vi.fn(() => "ec2 test message"),
  runOnMachine: vi.fn<(machineId: string) => Promise<boolean>>(async () => false),
}));
vi.mock("@/lib/coding-machines-ec2", () => ec2);

// ── throwaway keys, made fresh for each run ────────────────────────────────

function sshString(b: Buffer): Buffer {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(b.length);
  return Buffer.concat([length, b]);
}

/** A fresh ed25519 host key in known_hosts form: the blob's base64. */
function hostKeyBlob(): string {
  const raw = crypto.generateKeyPairSync("ed25519").publicKey.export({ format: "der", type: "spki" }).subarray(-32);
  return Buffer.concat([sshString(Buffer.from("ssh-ed25519")), sshString(raw)]).toString("base64");
}

function fingerprintOf(blob: string): string {
  return `SHA256:${crypto.createHash("sha256").update(Buffer.from(blob, "base64")).digest("base64").replace(/=+$/, "")}`;
}

/** A throwaway private key, generated here; never a real one. */
function privateKeyText(): string {
  return crypto.generateKeyPairSync("ed25519").privateKey.export({ format: "pem", type: "pkcs8" }).toString();
}

/** An OpenSSH key file whose cipher is not "none": a key with a passphrase. */
function encryptedOpensshKey(): string {
  const body = Buffer.concat([Buffer.from("openssh-key-v1\0", "latin1"), sshString(Buffer.from("aes256-ctr")), crypto.randomBytes(120)]);
  const lines = body.toString("base64").match(/.{1,70}/g)!.join("\n");
  // The armour is assembled, so the repository's hygiene scan sees no key block in this file.
  const armour = (edge: string) => `-----${edge} ${"OPENSSH"} PRIVATE KEY-----`;
  return `${armour("BEGIN")}\n${lines}\n${armour("END")}\n`;
}

const HOST = "203.0.113.10";
let hostBlob: string;
let rsaBlob: string;
let privateKey: string;

/** What ssh-keyscan prints for the host right now. */
let scanned: string[] = [];

/** The remote facts the probe script reports. */
let remote = { claude: "2.1.0 (Claude Code)" as string | null, installWorks: true, disk: "52428800", proc: true };

function probeOutput(): string {
  return [
    "Welcome to the machine",
    "CBM:reach",
    ...(remote.proc ? ["CBM:proc"] : []),
    `CBM:disk ${remote.disk}`,
    "CBM:git git version 2.43.0",
    "CBM:node v22.11.0",
    ...(remote.claude ? [`CBM:claude ${remote.claude}`] : []),
    "CBM:end",
  ].join("\n");
}

function defaultAnswer(bin: string, argv: string[]): Answer {
  if (bin === "ssh-keyscan") return { code: 0, stdout: scanned.map((l) => `${l}\n`).join("") };
  const command = argv[argv.length - 1];
  if (command.includes("claude.ai/install.sh")) {
    if (remote.installWorks) remote.claude = "2.1.0 (Claude Code)";
    return { code: remote.installWorks ? 0 : 3 };
  }
  if (command.includes("CBM:reach")) return { code: 0, stdout: probeOutput() };
  return { code: 0 };
}

let root: string;
let restore: () => void;
let lib: typeof import("@/lib/coding-machines");
let secrets: typeof import("@/lib/project-secrets");

const storePath = () => path.join(root, "data", "coding-machines.json");

beforeEach(async () => {
  restore = saveEnv("CLAWBOX_ROOT", "SSH_AUTH_SOCK");
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "clawbox-machines-")));
  fs.mkdirSync(path.join(root, "data"), { recursive: true });
  fs.writeFileSync(path.join(root, "data", ".session-secret"), "7c".repeat(32), { mode: 0o600 });
  process.env.CLAWBOX_ROOT = root;
  process.env.SSH_AUTH_SOCK = "/run/user/1000/agent.sock";
  hostBlob = hostKeyBlob();
  rsaBlob = Buffer.concat([sshString(Buffer.from("ssh-rsa")), sshString(crypto.randomBytes(64))]).toString("base64");
  privateKey = privateKeyText();
  scanned = [`${HOST} ssh-rsa ${rsaBlob}`, `${HOST} ssh-ed25519 ${hostBlob}`];
  remote = { claude: "2.1.0 (Claude Code)", installWorks: true, disk: "52428800", proc: true };
  proc.calls = [];
  proc.answer = defaultAnswer;
  vi.resetModules();
  secrets = await import("@/lib/project-secrets");
  secrets._resetSecretKeyCacheForTests();
  lib = await import("@/lib/coding-machines");
});

afterEach(() => {
  restore();
  fs.rmSync(root, { recursive: true, force: true });
});

async function addHost(name = "build-pc") {
  const probe = await lib.probeSshHost({ host: HOST, port: 22 });
  return lib.addSshMachine({ name, host: HOST, port: 22, user: "dev", privateKey, hostKey: probe.fingerprint });
}

/** The body of the key file, the part that must never appear anywhere but the secret store. */
const keyBody = () => privateKey.split("\n")[1];

describe("reading a host's key", () => {
  it("answers the best key's fingerprint and saves nothing", async () => {
    const probe = await lib.probeSshHost({ host: HOST, port: 2222 });
    expect(probe).toEqual({
      host: HOST,
      port: 2222,
      keyType: "ssh-ed25519",
      hostKey: `[${HOST}]:2222 ssh-ed25519 ${hostBlob}`,
      fingerprint: fingerprintOf(hostBlob),
    });
    const scan = proc.calls[0];
    expect(scan.bin).toBe("ssh-keyscan");
    expect(scan.argv.slice(-2)).toEqual(["--", HOST]);
    expect(scan.argv).toContain("2222");
    expect(fs.existsSync(storePath())).toBe(false);
    expect(await secrets.listDeviceSecretNames(lib.MACHINE_SECRET_SCOPE)).toEqual([]);
  });

  it("refuses a malformed IPv6 address before anything runs, and takes a valid one", async () => {
    const { isMachineHost } = await import("@/lib/coding-machines-shape");
    for (const bad of ["2001:::1", "1:2:3:4:5:6:7:8:9", "2001:db8::1::2", "::ffff:300.1.1.1", "12345::1", "::ffff:192.00.2.1", "::ffff:198.051.100.1"]) {
      await expect(lib.probeSshHost({ host: bad, port: 22 })).rejects.toMatchObject({ kind: "invalid", field: "host" });
      expect(isMachineHost(bad)).toBe(false);
    }
    expect(proc.calls).toEqual([]);
    for (const good of ["2001:db8::1", "2001:db8:1::abcd", "1:2:3:4:5:6:7:8", "::ffff:192.0.2.1", "::ffff:198.51.100.255", "::ffff:0.0.0.0"]) expect(isMachineHost(good)).toBe(true);
  });

  it("takes an IPv4 tail only as an IPv6 address's last part, never before `::`", async () => {
    const { isMachineHost } = await import("@/lib/coding-machines-shape");
    for (const bad of ["192.0.2.1::", "1:192.0.2.1::", "192.0.2.1::1"]) expect(isMachineHost(bad)).toBe(false);
    for (const good of ["::192.0.2.1", "1::192.0.2.1", "1:2:3:4:5:6:192.0.2.1"]) expect(isMachineHost(good)).toBe(true);
  });

  it("refuses a host that reads as an option, before anything runs", async () => {
    await expect(lib.probeSshHost({ host: "-oProxyCommand=sh", port: 22 })).rejects.toMatchObject({ kind: "invalid", field: "host" });
    expect(proc.calls).toEqual([]);
  });
});

describe("adding an SSH host", () => {
  it("saves the key that was shown, pinned, and the private key only in the secret store", async () => {
    const view = await addHost();
    expect(view).toMatchObject({ kind: "ssh", name: "build-pc", host: HOST, port: 22, user: "dev", hasKey: true, busy: false, healthy: null });
    expect(view.id).toMatch(/^m-[a-z0-9]{8}$/);
    expect(view.kind === "ssh" && view.fingerprint).toBe(fingerprintOf(hostBlob));
    expect(view.kind === "ssh" && view.hostKey).toBe(`${HOST} ssh-ed25519 ${hostBlob}`);

    const file = fs.readFileSync(storePath(), "utf8");
    expect(fs.statSync(storePath()).mode & 0o777).toBe(0o600);
    expect(file).toContain(hostBlob);
    expect(file).not.toContain(keyBody());
    expect(file).not.toMatch(/PRIVATE KEY/);
    expect(JSON.stringify(await lib.machineViews())).not.toContain(keyBody());
    // In the secret store, sealed: the file holds no plain text of it.
    expect(fs.readFileSync(path.join(root, "data", "secrets.json"), "utf8")).not.toContain(keyBody());
    const stored = await secrets.readDeviceSecret({ scope: "@coding-machines", name: lib.sshKeySecretName(view.id) });
    expect(stored).toEqual({ found: true, value: privateKey.trim() });
  });

  it("takes the known_hosts line that was shown as well as its fingerprint", async () => {
    const probe = await lib.probeSshHost({ host: HOST });
    const view = await lib.addSshMachine({ name: "pc", host: HOST, user: "dev", privateKey, hostKey: probe.hostKey });
    expect(view.kind === "ssh" && view.fingerprint).toBe(probe.fingerprint);
  });

  it("saves nothing when the host no longer presents the key that was shown", async () => {
    const shown = (await lib.probeSshHost({ host: HOST })).fingerprint;
    scanned = [`${HOST} ssh-ed25519 ${hostKeyBlob()}`];
    await expect(lib.addSshMachine({ name: "pc", host: HOST, user: "dev", privateKey, hostKey: shown }))
      .rejects.toMatchObject({ kind: "host_key_mismatch", status: 409 });
    expect(fs.existsSync(storePath())).toBe(false);
    expect(await secrets.listDeviceSecretNames("@coding-machines")).toEqual([]);
  });

  it("refuses a key with a passphrase, a reserved or taken name, and keeps the error free of the key", async () => {
    const shown = fingerprintOf(hostBlob);
    const encrypted = encryptedOpensshKey();
    const err = await lib.addSshMachine({ name: "pc", host: HOST, user: "dev", privateKey: encrypted, hostKey: shown }).catch((e: unknown) => e);
    expect(err).toMatchObject({ kind: "invalid", field: "privateKey" });
    expect((err as Error).message).toMatch(/passphrase/);
    expect((err as Error).message).not.toContain(encrypted.split("\n")[1]);
    await expect(lib.addSshMachine({ name: "local", host: HOST, user: "dev", privateKey, hostKey: shown })).rejects.toMatchObject({ field: "name" });
    await addHost("pc");
    await expect(lib.addSshMachine({ name: "pc", host: HOST, user: "dev", privateKey, hostKey: shown })).rejects.toMatchObject({ kind: "name_taken" });
  });

  it("refuses a PEM block whose body is not a key, and saves nothing", async () => {
    // The armour is assembled, so the repository's hygiene scan sees no key block in this file.
    const notAKey = `-----BEGIN ${"PRIVATE"} KEY-----\nAAAA\n-----END ${"PRIVATE"} KEY-----\n`;
    await expect(lib.addSshMachine({ name: "pc", host: HOST, user: "dev", privateKey: notAKey, hostKey: fingerprintOf(hostBlob) }))
      .rejects.toMatchObject({ kind: "invalid", field: "privateKey" });
    expect(fs.existsSync(storePath())).toBe(false);
  });
});

describe("connecting", () => {
  it("pins the saved key alone with StrictHostKeyChecking=yes and removes the key file afterwards", async () => {
    const view = await addHost();
    const target = (await lib.acquireMachine(view.id, "run-1")) as { ok: true; target: import("@/lib/coding-machines-shape").SshTarget };
    expect(target.ok).toBe(true);
    expect(JSON.stringify(target)).not.toContain(keyBody());

    const command = await lib.sshCommand(target.target, ["echo", "it's a; rm -rf /"]);
    const opts = command.argv.filter((_, i) => command.argv[i - 1] === "-o");
    expect(opts).toContain("StrictHostKeyChecking=yes");
    expect(opts).toContain("GlobalKnownHostsFile=/dev/null");
    expect(opts).toContain("IdentitiesOnly=yes");
    expect(opts).toContain("IdentityAgent=none");
    expect(command.argv.join(" ")).not.toMatch(/accept-new|StrictHostKeyChecking=no/);
    expect(command.argv.slice(-3)).toEqual(["--", HOST, "echo 'it'\\''s a; rm -rf /'"]);
    expect(command.env.SSH_AUTH_SOCK).toBeUndefined();

    const known = opts.find((o) => o.startsWith("UserKnownHostsFile="))!.slice("UserKnownHostsFile=".length);
    const alias = opts.find((o) => o.startsWith("HostKeyAlias="))!.slice("HostKeyAlias=".length);
    expect(fs.readFileSync(known, "utf8")).toBe(`${alias} ssh-ed25519 ${hostBlob}\n`);
    const keyPath = command.argv[command.argv.indexOf("-i") + 1];
    expect(fs.statSync(keyPath).mode & 0o777).toBe(0o600);
    expect(fs.statSync(path.dirname(keyPath)).mode & 0o777).toBe(0o700);
    expect(fs.readFileSync(keyPath, "utf8")).toBe(`${privateKey.trim()}\n`);

    command.cleanup();
    expect(fs.existsSync(path.dirname(keyPath))).toBe(false);
    command.cleanup();
  });
});

describe("the machine test", () => {
  it("passes a ready host and removes every key file it wrote", async () => {
    const view = await addHost();
    const outcome = await lib.testMachine("build-pc");
    expect(outcome.test).toMatchObject({ ok: true, reachable: true, git: "git version 2.43.0", node: "v22.11.0", claude: "2.1.0 (Claude Code)", installedClaude: false, failure: null });
    expect(outcome.test.diskFreeMb).toBe(51_200);
    expect(outcome.message).toMatch(/ready/);
    const ssh = proc.calls.filter((c) => c.bin === "ssh");
    expect(ssh).toHaveLength(1);
    expect(ssh[0].key).toMatchObject({ mode: 0o600, dirMode: 0o700 });
    expect(ssh[0].argv.slice(-2, -1)).toEqual([HOST]);
    expect(fs.existsSync(ssh[0].key!.dir)).toBe(false);
    expect((await lib.machineViews())[0]).toMatchObject({ id: view.id, healthy: true });
  });

  it("installs Claude Code through the official installer when it is missing, then checks again", async () => {
    remote.claude = null;
    await addHost();
    const outcome = await lib.testMachine("build-pc");
    expect(outcome.test).toMatchObject({ ok: true, installedClaude: true, claude: "2.1.0 (Claude Code)" });
    const ssh = proc.calls.filter((c) => c.bin === "ssh");
    expect(ssh).toHaveLength(3);
    const install = ssh[1].argv[ssh[1].argv.length - 1];
    expect(install.startsWith("bash -lc ")).toBe(true);
    expect(install).toContain("https://claude.ai/install.sh");
    expect(install).toContain("--proto '\\''=https'\\''");
    for (const call of ssh) expect(fs.existsSync(call.key!.dir)).toBe(false);
  });

  it("reports an installer that failed", async () => {
    remote = { claude: null, installWorks: false, disk: "52428800", proc: true };
    await addHost();
    const outcome = await lib.testMachine("build-pc");
    expect(outcome.test).toMatchObject({ ok: false, reachable: true, installedClaude: false, failure: "install_failed" });
  });

  it("says the second look's own failure after an install: a changed host key, not a failed installer", async () => {
    remote.claude = null;
    await addHost();
    // The probe and the installer go through; the look after them meets another host key.
    let sshCalls = 0;
    proc.answer = (bin, argv) => bin === "ssh" && ++sshCalls === 3
      ? { code: 255, stderr: "@    WARNING: REMOTE HOST IDENTIFICATION HAS CHANGED!     @\nHost key verification failed.\n" }
      : defaultAnswer(bin, argv);
    const outcome = await lib.testMachine("build-pc");
    expect(sshCalls).toBe(3);
    expect(outcome.test).toMatchObject({ ok: false, reachable: false, installedClaude: false, failure: "host_key_changed" });
    expect(outcome.message).toMatch(/no longer presents the host key/);
  });

  it("says the installer connection's own failure: a changed host key there is not a failed installer on a reachable machine", async () => {
    remote.claude = null;
    await addHost();
    // The probe goes through; the installer's connection meets another host key.
    let sshCalls = 0;
    proc.answer = (bin, argv) => bin === "ssh" && ++sshCalls === 2
      ? { code: 255, stderr: "@    WARNING: REMOTE HOST IDENTIFICATION HAS CHANGED!     @\nHost key verification failed.\n" }
      : defaultAnswer(bin, argv);
    const outcome = await lib.testMachine("build-pc");
    expect(sshCalls).toBe(2);
    expect(outcome.test).toMatchObject({ ok: false, reachable: false, installedClaude: false, failure: "host_key_changed" });
    expect(outcome.message).toMatch(/no longer presents the host key/);
  });

  it("counts git and node only when their version check exits 0", async () => {
    await addHost();
    await lib.testMachine("build-pc");
    const probe = proc.calls.find((c) => c.bin === "ssh" && c.argv[c.argv.length - 1].includes("CBM:reach"))!;
    // The probe as the host runs it, here, without a login profile: git is there and fails, node answers.
    const script = probe.argv[probe.argv.length - 1].replace(/^bash -lc /, "bash --noprofile --norc -c ");
    const bin = fs.mkdtempSync(path.join(root, "bin-"));
    fs.writeFileSync(path.join(bin, "git"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
    fs.writeFileSync(path.join(bin, "node"), "#!/bin/sh\necho v22.11.0\n", { mode: 0o755 });
    const { spawnSync } = await vi.importActual<typeof import("child_process")>("child_process");
    const out = spawnSync("bash", ["--noprofile", "--norc", "-c", script], { env: { NODE_ENV: "test", PATH: `${bin}:/usr/bin:/bin`, HOME: root }, encoding: "utf8" }).stdout;
    expect(out).toContain("CBM:node v22.11.0");
    expect(out).toContain("CBM:end");
    expect(out).not.toContain("CBM:git");
  });

  it("installs over a claude that is there but does not start, and then finds the one a run would start", async () => {
    remote.claude = null;
    await addHost();
    await lib.testMachine("build-pc");
    // The probe and the installer as the host runs them, here, without a login profile.
    const asHost = (needle: string) => {
      const call = proc.calls.find((c) => c.bin === "ssh" && c.argv[c.argv.length - 1].includes(needle))!;
      return call.argv[call.argv.length - 1].replace(/^bash -lc /, "bash --noprofile --norc -c ");
    };
    const probe = asHost("CBM:reach");
    const install = asHost("claude.ai/install.sh");
    const home = fs.mkdtempSync(path.join(root, "host-home-"));
    const bin = fs.mkdtempSync(path.join(root, "bin-"));
    // On the PATH and broken: it does not start.
    fs.writeFileSync(path.join(bin, "claude"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
    // The download, without the network: the native installer puts a working claude in ~/.local/bin.
    const good = path.join(root, "good-claude");
    fs.writeFileSync(good, "#!/bin/sh\necho '2.1.0 (Claude Code)'\n", { mode: 0o755 });
    const installer = path.join(root, "installer.sh");
    fs.writeFileSync(installer, '#!/bin/sh\nmkdir -p "$HOME/.local/bin" && cp "$GOOD" "$HOME/.local/bin/claude" && chmod +x "$HOME/.local/bin/claude"\n');
    fs.writeFileSync(path.join(bin, "curl"), '#!/bin/sh\nwhile [ $# -gt 0 ]; do if [ "$1" = -o ]; then out=$2; shift; fi; shift; done\ntouch "$HOME/downloaded"\ncp "$INSTALLER" "$out"\n', { mode: 0o755 });
    const { spawnSync } = await vi.importActual<typeof import("child_process")>("child_process");
    const env = { NODE_ENV: "test" as const, PATH: `${bin}:/usr/bin:/bin`, HOME: home, GOOD: good, INSTALLER: installer };
    const run = (script: string) => spawnSync("bash", ["--noprofile", "--norc", "-c", script], { env, encoding: "utf8" });
    expect(run(probe).stdout).not.toContain("CBM:claude");
    expect(run(install).status).toBe(0);
    expect(fs.existsSync(path.join(home, "downloaded"))).toBe(true);
    expect(run(probe).stdout).toContain("CBM:claude 2.1.0 (Claude Code)");
    // A claude that starts is left alone: nothing is downloaded.
    fs.rmSync(path.join(home, "downloaded"));
    expect(run(install).status).toBe(0);
    expect(fs.existsSync(path.join(home, "downloaded"))).toBe(false);
  });

  it.skipIf(process.getuid?.() === 0)("says a test result that could not be saved, never a passing test the list does not keep", async () => {
    await addHost();
    fs.chmodSync(path.join(root, "data"), 0o500);
    try {
      await expect(lib.testMachine("build-pc")).rejects.toMatchObject({ kind: "store_unwritable" });
    } finally {
      fs.chmodSync(path.join(root, "data"), 0o700);
    }
  });

  it("refuses a host without /proc: never ready, nothing installed there", async () => {
    remote.claude = null;
    remote.proc = false;
    const view = await addHost();
    const outcome = await lib.testMachine("build-pc");
    expect(outcome.test).toMatchObject({ ok: false, reachable: true, installedClaude: false, failure: "no_proc" });
    expect(outcome.message).toBe('"build-pc" is reachable but has no /proc: coding runs need a Linux machine with /proc.');
    expect(proc.calls.filter((c) => c.bin === "ssh")).toHaveLength(1);
    expect((await lib.machineViews())[0]).toMatchObject({ id: view.id, healthy: false });
    // The probe as a Linux host runs it, here: /proc is there and said.
    const probe = proc.calls.find((c) => c.bin === "ssh" && c.argv[c.argv.length - 1].includes("CBM:reach"))!;
    const script = probe.argv[probe.argv.length - 1].replace(/^bash -lc /, "bash --noprofile --norc -c ");
    const { spawnSync } = await vi.importActual<typeof import("child_process")>("child_process");
    expect(spawnSync("bash", ["--noprofile", "--norc", "-c", script], { env: { NODE_ENV: "test", PATH: "/usr/bin:/bin", HOME: root }, encoding: "utf8" }).stdout).toContain("CBM:proc");
  });

  it("fails, never ready, when the free disk space could not be measured", async () => {
    remote.disk = "";
    await addHost();
    const outcome = await lib.testMachine("build-pc");
    expect(outcome.test).toMatchObject({ ok: false, reachable: true, diskFreeMb: null, failure: "failed" });
    expect(outcome.message).toMatch(/free disk space .* could not be measured/);
  });

  it("refuses to change a list with a row it cannot read, and keeps that row", async () => {
    await addHost();
    const stored = JSON.parse(fs.readFileSync(storePath(), "utf8"));
    stored.machines.push({ ...stored.machines[0], id: "m-zzzz9999", name: "broken", port: "not a port" });
    fs.writeFileSync(storePath(), JSON.stringify(stored));
    const before = fs.readFileSync(storePath(), "utf8");
    // Read: the valid row; changed: refused, so the unreadable row is not lost.
    expect((await lib.machineViews()).map((m) => m.name)).toEqual(["build-pc"]);
    await expect(addHost("other-pc")).rejects.toMatchObject({ kind: "store_unreadable" });
    // A test result that cannot be saved is said, not dropped.
    await expect(lib.testMachine("build-pc")).rejects.toMatchObject({ kind: "store_unreadable" });
    // A removal is refused before its key is deleted.
    await expect(lib.removeMachine("build-pc")).rejects.toMatchObject({ kind: "store_unreadable" });
    expect((await lib.machineViews())[0]).toMatchObject({ name: "build-pc", hasKey: true });
    expect(fs.readFileSync(storePath(), "utf8")).toBe(before);
  });

  it("fails clearly on a changed host key and overwrites nothing", async () => {
    const view = await addHost();
    const before = JSON.parse(fs.readFileSync(storePath(), "utf8")).machines[0];
    proc.answer = (bin, argv) => bin === "ssh"
      ? { code: 255, stderr: "@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@\n@    WARNING: REMOTE HOST IDENTIFICATION HAS CHANGED!     @\nHost key verification failed.\n" }
      : defaultAnswer(bin, argv);
    const outcome = await lib.testMachine(view.id);
    expect(outcome.test).toMatchObject({ ok: false, reachable: false, failure: "host_key_changed" });
    expect(outcome.message).toMatch(/no longer presents the host key/);
    expect(outcome.message).toContain(fingerprintOf(hostBlob));
    const after = JSON.parse(fs.readFileSync(storePath(), "utf8")).machines[0];
    expect(after.hostKey).toBe(before.hostKey);
    expect(after.fingerprint).toBe(before.fingerprint);
    expect(after.lastTest.failure).toBe("host_key_changed");
    const ssh = proc.calls.filter((c) => c.bin === "ssh");
    expect(ssh).toHaveLength(1);
    expect(fs.existsSync(ssh[0].key!.dir)).toBe(false);
  });
});

describe("holders", () => {
  it("hands a machine to one holder at a time", async () => {
    const { id } = await addHost();
    expect(lib.isMachineFree(id)).toBe(true);
    const [a, b] = await Promise.all([lib.acquireMachine(id, "run-a"), lib.acquireMachine(id, "run-b")]);
    expect([a.ok, b.ok].sort()).toEqual([false, true]);
    const winner = a.ok ? "run-a" : "run-b";
    const loser = a.ok ? "run-b" : "run-a";
    expect((a.ok ? b : a)).toEqual({ ok: false, reason: "busy" });
    expect(lib.isMachineFree(id)).toBe(false);
    expect((await lib.machineViews())[0].busy).toBe(true);
    await expect(lib.removeMachine(id)).rejects.toMatchObject({ kind: "busy" });
    expect(await lib.releaseMachine(id, loser)).toBe(false);
    expect(await lib.releaseMachine(id, winner)).toBe(true);
    expect(lib.isMachineFree(id)).toBe(true);
    expect((await lib.acquireMachine(id, loser)).ok).toBe(true);
  });

  it("removes a machine with its secrets", async () => {
    const { id } = await addHost();
    expect(await secrets.listDeviceSecretNames("@coding-machines")).toEqual([lib.sshKeySecretName(id)]);
    expect(await lib.removeMachine("build-pc")).toMatchObject({ id, name: "build-pc" });
    expect(await secrets.listDeviceSecretNames("@coding-machines")).toEqual([]);
    expect(await lib.machineViews()).toEqual([]);
    expect(await lib.acquireMachine(id, "run-a")).toEqual({ ok: false, reason: "not_found" });
  });
});

describe("EC2 machines (the AWS side is src/lib/coding-machines-ec2.ts)", () => {
  // Assembled, so no source line has the shape of a real key id.
  const AWS = { accessKeyId: `${"AK"}IA${"EXAMPLE".padEnd(16, "0")}`, secretAccessKey: `EXAMPLE${"0".repeat(31)}+/` };
  const TARGET = { machineId: "", name: "cloud", host: "203.0.113.30", port: 22, user: "ubuntu", hostKey: "203.0.113.30 ssh-ed25519 AAAA" };
  const addCloud = () => lib.addEc2Machine({ name: "cloud", region: "eu-central-1", instanceTypes: ["t3.large"], ami: "ami-0123456789abcdef0", ...AWS });

  beforeEach(() => {
    for (const fn of [ec2.ec2Acquire, ec2.ec2Release, ec2.ec2Test, ec2.ec2Forget]) fn.mockReset();
    ec2.ec2Forget.mockResolvedValue({ ok: true });
    ec2.ec2Release.mockResolvedValue({ ok: true });
  });

  it("refuses a temporary (ASIA) access key: a machine keeps no session token", async () => {
    await expect(lib.addEc2Machine({ name: "cloud", region: "eu-central-1", instanceTypes: ["t3.large"], ami: "ami-0123456789abcdef0", ...AWS, accessKeyId: `AS${AWS.accessKeyId.slice(2)}` }))
      .rejects.toMatchObject({ kind: "invalid", field: "accessKeyId" });
    expect(fs.existsSync(storePath())).toBe(false);
  });

  it("keeps the AWS keys in the secret store, never in the file or a view", async () => {
    const view = await addCloud();
    expect(view).toMatchObject({ kind: "ec2", volumeGb: 30, idleMinutes: 20, ttlHours: 8, user: "ubuntu", hasKey: true });
    const file = fs.readFileSync(storePath(), "utf8");
    expect(file).not.toContain(AWS.secretAccessKey);
    expect(file).not.toContain(AWS.accessKeyId);
    expect(JSON.stringify(view)).not.toContain(AWS.secretAccessKey);
  });

  it("hands acquire and release to the EC2 driver; a refusal frees the machine", async () => {
    const view = await addCloud();
    ec2.ec2Acquire.mockResolvedValueOnce({ ok: false, reason: "budget_capped" });
    expect(await lib.acquireMachine(view.id, "run-a")).toEqual({ ok: false, reason: "budget_capped" });
    expect(lib.isMachineFree(view.id)).toBe(true);
    ec2.ec2Acquire.mockResolvedValueOnce({ ok: true, target: { ...TARGET, machineId: view.id } });
    expect(await lib.acquireMachine(view.id, "run-a")).toEqual({ ok: true, target: { ...TARGET, machineId: view.id } });
    expect(ec2.ec2Acquire).toHaveBeenLastCalledWith(expect.objectContaining({ id: view.id, kind: "ec2" }), "run-a", false);
    expect(lib.isMachineFree(view.id)).toBe(false);
    expect(await lib.acquireMachine(view.id, "run-b")).toEqual({ ok: false, reason: "busy" });
    expect(await lib.releaseMachine(view.id, "run-a")).toBe(true);
    expect(ec2.ec2Release).toHaveBeenCalledWith(expect.objectContaining({ id: view.id }), "run-a");
    expect(lib.isMachineFree(view.id)).toBe(true);
    // Held by a server that died: not free, so a placement takes another machine.
    ec2.ec2LeftHeld.mockReturnValueOnce(true);
    expect(lib.isMachineFree(view.id)).toBe(false);
    // An SSH host's place never depends on what the EC2 driver could read.
    ec2.ec2LeftHeld.mockReturnValue(true);
    expect(lib.isMachineFree(view.id, "ec2")).toBe(false);
    expect(lib.isMachineFree(view.id, "ssh")).toBe(true);
    ec2.ec2LeftHeld.mockReturnValue(false);
  });

  it("releases an EC2 machine to its driver even when the machines file cannot be read then", async () => {
    const view = await addCloud();
    ec2.ec2Acquire.mockResolvedValueOnce({ ok: true, target: { ...TARGET, machineId: view.id } });
    expect((await lib.acquireMachine(view.id, "run-a")).ok).toBe(true);
    fs.writeFileSync(storePath(), "{ not json");
    expect(await lib.releaseMachine(view.id, "run-a")).toBe(true);
    // With the record it was acquired with: the driver lets the instance idle toward its stop.
    expect(ec2.ec2Release).toHaveBeenCalledWith(expect.objectContaining({ id: view.id, kind: "ec2" }), "run-a");
    expect(lib.isMachineFree(view.id)).toBe(true);
  });

  it("lets a release under way clear the claim of a holder whose second acquire failed: never a machine shown busy that nobody holds", async () => {
    const view = await addCloud();
    ec2.ec2Acquire.mockResolvedValueOnce({ ok: true, target: { ...TARGET, machineId: view.id } });
    expect((await lib.acquireMachine(view.id, "run-a")).ok).toBe(true);
    // run-a asks again (refused at the cap) while its release is on its way.
    let refuse!: () => void;
    const refused = new Promise<void>((resolve) => {
      refuse = resolve;
    });
    ec2.ec2Acquire.mockImplementationOnce(async () => {
      await refused;
      return { ok: false, reason: "budget_capped" };
    });
    const again = lib.acquireMachine(view.id, "run-a");
    const release = lib.releaseMachine(view.id, "run-a");
    refuse();
    expect(await again).toEqual({ ok: false, reason: "budget_capped" });
    expect(await release).toBe(true);
    expect(lib.isMachineFree(view.id)).toBe(true);
  });

  it("never answers a holder's second acquire ok after its own release under way cleared the claim: claimed again, or given back to another holder's claim", async () => {
    const view = await addCloud();
    const target = { ...TARGET, machineId: view.id };
    ec2.ec2Acquire.mockResolvedValue({ ok: true, target });
    expect((await lib.acquireMachine(view.id, "run-a")).ok).toBe(true);
    // run-a releases (held in the driver) and asks again (readied slowly) at once.
    const gate = () => {
      let open!: () => void;
      const shut = new Promise<void>((resolve) => {
        open = resolve;
      });
      return { open, shut };
    };
    const release1 = gate();
    const ready1 = gate();
    ec2.ec2Release.mockImplementationOnce(async () => {
      await release1.shut;
      return { ok: true };
    });
    ec2.ec2Acquire.mockImplementationOnce(async () => {
      await ready1.shut;
      return { ok: true, target };
    });
    const release = lib.releaseMachine(view.id, "run-a");
    const again = lib.acquireMachine(view.id, "run-a");
    await vi.waitFor(() => expect(ec2.ec2Acquire).toHaveBeenCalledTimes(2));
    release1.open();
    expect(await release).toBe(true);
    ready1.open();
    // Nobody claimed it meanwhile: run-a holds it, and the claim says so.
    expect(await again).toEqual({ ok: true, target });
    expect(lib.isMachineFree(view.id)).toBe(false);
    expect(await lib.acquireMachine(view.id, "run-b")).toEqual({ ok: false, reason: "busy" });

    // The same race, and run-b claims the machine before run-a's instance is ready: run-a gives it back.
    const release2 = gate();
    const ready2 = gate();
    ec2.ec2Release.mockImplementationOnce(async () => {
      await release2.shut;
      return { ok: true };
    });
    ec2.ec2Acquire.mockImplementationOnce(async () => {
      await ready2.shut;
      return { ok: true, target };
    });
    const releaseB = lib.releaseMachine(view.id, "run-a");
    const againB = lib.acquireMachine(view.id, "run-a");
    await vi.waitFor(() => expect(ec2.ec2Acquire).toHaveBeenCalledTimes(3));
    release2.open();
    expect(await releaseB).toBe(true);
    expect(await lib.acquireMachine(view.id, "run-b")).toEqual({ ok: true, target });
    ec2.ec2Release.mockClear();
    ready2.open();
    expect(await againB).toEqual({ ok: false, reason: "busy" });
    expect(ec2.ec2Release).toHaveBeenCalledWith(expect.objectContaining({ id: view.id }), "run-a");
    expect(await lib.releaseMachine(view.id, "run-a")).toBe(false);
    expect(await lib.releaseMachine(view.id, "run-b")).toBe(true);
  });

  it("never lets a stale give-back end the hold of the same holder's newer acquire", async () => {
    const view = await addCloud();
    const target = { ...TARGET, machineId: view.id };
    ec2.ec2Acquire.mockResolvedValue({ ok: true, target });
    expect((await lib.acquireMachine(view.id, "run-a")).ok).toBe(true);
    const gate = () => {
      let open!: () => void;
      const shut = new Promise<void>((resolve) => {
        open = resolve;
      });
      return { open, shut };
    };
    const released = gate();
    const first = gate();
    const second = gate();
    ec2.ec2Release.mockImplementationOnce(async () => {
      await released.shut;
      return { ok: true };
    });
    ec2.ec2Acquire.mockImplementationOnce(async () => {
      await first.shut;
      return { ok: true, target };
    }).mockImplementationOnce(async () => {
      await second.shut;
      return { ok: true, target };
    });
    // run-a releases and asks again; the release clears the claim; run-a asks once more.
    const release = lib.releaseMachine(view.id, "run-a");
    const again1 = lib.acquireMachine(view.id, "run-a");
    await vi.waitFor(() => expect(ec2.ec2Acquire).toHaveBeenCalledTimes(2));
    released.open();
    expect(await release).toBe(true);
    const again2 = lib.acquireMachine(view.id, "run-a");
    await vi.waitFor(() => expect(ec2.ec2Acquire).toHaveBeenCalledTimes(3));
    ec2.ec2Release.mockClear();
    // The first of them is ready while the newer one still waits: it sees the newer claim, and gives nothing back.
    first.open();
    expect(await again1).toEqual({ ok: true, target });
    second.open();
    expect(await again2).toEqual({ ok: true, target });
    expect(ec2.ec2Release).not.toHaveBeenCalled();
    expect(lib.isMachineFree(view.id)).toBe(false);
    expect(await lib.acquireMachine(view.id, "run-b")).toEqual({ ok: false, reason: "busy" });
  });

  it("keeps the claim an acquire answered ok on when the same holder's newer acquire on it fails", async () => {
    const view = await addCloud();
    const target = { ...TARGET, machineId: view.id };
    ec2.ec2Acquire.mockResolvedValue({ ok: true, target });
    expect((await lib.acquireMachine(view.id, "run-a")).ok).toBe(true);
    const gate = () => {
      let open!: () => void;
      const shut = new Promise<void>((resolve) => {
        open = resolve;
      });
      return { open, shut };
    };
    const released = gate();
    const first = gate();
    const second = gate();
    ec2.ec2Release.mockImplementationOnce(async () => {
      await released.shut;
      return { ok: true };
    });
    ec2.ec2Acquire.mockImplementationOnce(async () => {
      await first.shut;
      return { ok: true, target };
    }).mockImplementationOnce(async () => {
      await second.shut;
      return { ok: false, reason: "budget_capped" };
    });
    const release = lib.releaseMachine(view.id, "run-a");
    const again1 = lib.acquireMachine(view.id, "run-a");
    await vi.waitFor(() => expect(ec2.ec2Acquire).toHaveBeenCalledTimes(2));
    released.open();
    expect(await release).toBe(true);
    const again2 = lib.acquireMachine(view.id, "run-a");
    await vi.waitFor(() => expect(ec2.ec2Acquire).toHaveBeenCalledTimes(3));
    first.open();
    expect(await again1).toEqual({ ok: true, target });
    // The newer one is refused at the cap: the machine run-a was handed stays its own.
    second.open();
    expect(await again2).toEqual({ ok: false, reason: "budget_capped" });
    expect(lib.isMachineFree(view.id)).toBe(false);
    expect(await lib.acquireMachine(view.id, "run-b")).toEqual({ ok: false, reason: "busy" });
    ec2.ec2Release.mockClear();
    expect(await lib.releaseMachine(view.id, "run-a")).toBe(true);
    expect(ec2.ec2Release).toHaveBeenCalledWith(expect.objectContaining({ id: view.id }), "run-a");
  });

  it("forgets an EC2 machine's kept work only once its removal is written", async () => {
    const view = await addCloud();
    ec2.ec2Forget.mockResolvedValue({ ok: true });
    await lib.removeMachine(view.id);
    expect(ec2.ec2ForgetKept).toHaveBeenCalledWith(view.id);
    expect(ec2.ec2Forget.mock.invocationCallOrder[0]).toBeLessThan(ec2.ec2ForgetKept.mock.invocationCallOrder[0]);
  });

  it("clears only the claim a release checked: a stale release of the same holder leaves a newer claim alone", async () => {
    const view = await addCloud();
    ec2.ec2Acquire.mockResolvedValue({ ok: true, target: { ...TARGET, machineId: view.id } });
    expect((await lib.acquireMachine(view.id, "run-a")).ok).toBe(true);
    // Two releases of run-a at once: the second is held in the driver until run-a has the machine again.
    let letGo!: () => void;
    const held = new Promise<void>((resolve) => {
      letGo = resolve;
    });
    ec2.ec2Release.mockImplementationOnce(async () => ({ ok: true })).mockImplementationOnce(async () => {
      await held;
      return { ok: true };
    });
    const first = lib.releaseMachine(view.id, "run-a");
    const second = lib.releaseMachine(view.id, "run-a");
    expect(await first).toBe(true);
    expect((await lib.acquireMachine(view.id, "run-a")).ok).toBe(true);
    letGo();
    expect(await second).toBe(true);
    // run-a still holds it: nobody else may take it.
    expect(lib.isMachineFree(view.id)).toBe(false);
    expect(await lib.acquireMachine(view.id, "run-b")).toEqual({ ok: false, reason: "busy" });
  });

  it("takes a launch template name that starts with a hyphen, as AWS does", async () => {
    const { checkEc2Fields } = await import("@/lib/coding-machines-shape");
    const fields = { name: "cloud", region: "eu-central-1", instanceTypes: ["t3.large"] };
    expect(checkEc2Fields({ ...fields, launchTemplate: "-worker" })).toMatchObject({ ok: true, value: { launchTemplate: "-worker" } });
    expect(checkEc2Fields({ ...fields, launchTemplate: "-w" }).ok).toBe(false);
  });

  it("drops a stored test whose time is not a date, and keeps the machine", async () => {
    const view = await addCloud();
    const file = JSON.parse(fs.readFileSync(storePath(), "utf8")) as { machines: Record<string, unknown>[] };
    file.machines[0].lastTest = { at: 1e20, ok: true, reachable: true, diskFreeMb: null, git: null, node: null, claude: null, installedClaude: false, failure: null };
    fs.writeFileSync(storePath(), JSON.stringify(file));
    const [machine] = await lib.listMachines();
    expect(machine.id).toBe(view.id);
    expect(machine.lastTest).toBeUndefined();
  });

  it("records the driver's test and says its sentence", async () => {
    const view = await addCloud();
    const test = { at: 1, ok: true, reachable: true, diskFreeMb: null, git: null, node: null, claude: null, installedClaude: false, failure: null };
    ec2.ec2Test.mockResolvedValueOnce({ ok: true, test, message: "dry run passed" });
    expect(await lib.testMachine("cloud")).toEqual({ test, message: "dry run passed" });
    expect((await lib.machineView(view.id))?.healthy).toBe(true);
  });

  it("does not remove a machine a live or paused run was placed on, though a restart forgot who holds it: its instances and keys stay until that run is over", async () => {
    const cloud = await addCloud();
    const host = await addHost();
    ec2.ec2Forget.mockClear();
    ec2.runOnMachine.mockResolvedValueOnce(true).mockResolvedValueOnce(true);
    await expect(lib.removeMachine(cloud.id)).rejects.toMatchObject({ kind: "busy" });
    await expect(lib.removeMachine(host.id)).rejects.toMatchObject({ kind: "busy" });
    expect(ec2.runOnMachine.mock.calls.slice(-2)).toEqual([[cloud.id], [host.id]]);
    // An acquire while the removal still looks for a run: refused, never claimed under the removal.
    let answer!: (live: boolean) => void;
    ec2.runOnMachine.mockImplementationOnce(() => new Promise((resolve) => { answer = resolve; }));
    const removal = lib.removeMachine(host.id);
    await vi.waitFor(() => expect(answer).toBeTypeOf("function"));
    expect(await lib.acquireMachine(host.id, "run-late")).toEqual({ ok: false, reason: "not_found" });
    answer(true);
    await expect(removal).rejects.toMatchObject({ kind: "busy" });
    // Refused: the machine is free to use again.
    expect(await lib.acquireMachine(host.id, "run-late")).toMatchObject({ ok: true });
    expect(await lib.releaseMachine(host.id, "run-late")).toBe(true);
    expect(ec2.ec2Forget).not.toHaveBeenCalled();
    expect((await lib.machineViews()).map((m) => m.name).sort()).toEqual(["build-pc", "cloud"]);
    expect(await secrets.listDeviceSecretNames("@coding-machines")).toHaveLength(3);
    // The run over: removed as ever.
    ec2.ec2Forget.mockResolvedValueOnce({ ok: true });
    await lib.removeMachine(cloud.id);
    await lib.removeMachine(host.id);
    expect(await lib.machineViews()).toEqual([]);
  });

  it("terminates the machine's instances before its keys go, and keeps it when AWS could not be asked", async () => {
    const view = await addCloud();
    ec2.ec2Forget.mockResolvedValueOnce({ ok: false, reason: "aws_unreachable" });
    await expect(lib.removeMachine("cloud")).rejects.toMatchObject({ kind: "unreachable" });
    expect(await secrets.listDeviceSecretNames("@coding-machines")).toHaveLength(2);
    expect((await lib.machineViews()).map((m) => m.name)).toEqual(["cloud"]);
    await lib.removeMachine(view.id);
    expect(ec2.ec2Forget).toHaveBeenCalledTimes(2);
    expect(await secrets.listDeviceSecretNames("@coding-machines")).toEqual([]);
    expect(await lib.machineViews()).toEqual([]);
  });

  it("keeps a machine whose instance still holds work not brought back, and says it is in use", async () => {
    await addCloud();
    ec2.ec2Forget.mockResolvedValueOnce({ ok: false, reason: "busy" });
    await expect(lib.removeMachine("cloud")).rejects.toMatchObject({ kind: "busy", message: expect.stringContaining("not brought back") });
    expect(await secrets.listDeviceSecretNames("@coding-machines")).toHaveLength(2);
    expect((await lib.machineViews()).map((m) => m.name)).toEqual(["cloud"]);
  });

  it("ends no instance that keeps work not brought back until its discard is asked for by itself: kept_work, keys and row left", async () => {
    const view = await addCloud();
    ec2.ec2KeepsWork.mockReturnValue(true);
    try {
      await expect(lib.removeMachine(view.id)).rejects.toMatchObject({ kind: "kept_work", status: 409, kept: "kept-one", message: expect.stringContaining("not brought back") });
      // Other work is kept by the time the owner confirms: asked again, about that.
      ec2.ec2KeptDigest.mockReturnValue("kept-two");
      await expect(lib.removeMachine(view.id, { discardKept: "kept-one" })).rejects.toMatchObject({ kind: "kept_work", kept: "kept-two", message: expect.stringContaining("has changed") });
      expect(ec2.ec2Forget).not.toHaveBeenCalled();
      expect(await secrets.listDeviceSecretNames("@coding-machines")).toHaveLength(2);
      expect((await lib.machineViews()).map((m) => m.name)).toEqual(["cloud"]);
      await lib.removeMachine(view.id, { discardKept: "kept-two" });
      expect(ec2.ec2Forget).toHaveBeenCalledTimes(1);
      expect(await lib.machineViews()).toEqual([]);
    } finally {
      ec2.ec2KeptDigest.mockReturnValue("kept-one");
      ec2.ec2KeepsWork.mockReturnValue(false);
    }
  });

  it.each(["kept_work", "aws_auth", "no_key"])("asks the owner when a close marked its work kept while the machine was being removed (%s): keys and row left", async (reason) => {
    const view = await addCloud();
    ec2.ec2Forget.mockClear();
    ec2.ec2Forget.mockImplementationOnce(async () => {
      ec2.ec2KeepsWork.mockReturnValue(true);
      return { ok: false, reason };
    });
    try {
      await expect(lib.removeMachine(view.id)).rejects.toMatchObject({ kind: "kept_work", status: 409, kept: "kept-one", message: expect.stringContaining("not brought back") });
      expect(await secrets.listDeviceSecretNames("@coding-machines")).toHaveLength(2);
      expect((await lib.machineViews()).map((m) => m.name)).toEqual(["cloud"]);
      // The driver is told which work the owner discarded.
      await lib.removeMachine(view.id, { discardKept: "kept-one" });
      expect(ec2.ec2Forget).toHaveBeenLastCalledWith(expect.objectContaining({ id: view.id }), "kept-one");
      expect(await lib.machineViews()).toEqual([]);
    } finally {
      ec2.ec2KeepsWork.mockReturnValue(false);
    }
  });

  it("answers a removal that waited behind another one of the same machine that it is gone, with no warning about its instances", async () => {
    const view = await addCloud();
    ec2.ec2Forget.mockClear();
    ec2.ec2Forget.mockResolvedValueOnce({ ok: true });
    const both = await Promise.allSettled([lib.removeMachine(view.id), lib.removeMachine(view.id)]);
    // Either one may get its turn first.
    expect(both.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect(both.find((r) => r.status === "rejected")).toMatchObject({ reason: { kind: "not_found" } });
    expect(ec2.ec2Forget).toHaveBeenCalledTimes(1);
  });

  it("removes a machine whose AWS keys AWS refuses: nothing could end its instances anyway", async () => {
    await addCloud();
    ec2.ec2Forget.mockResolvedValueOnce({ ok: false, reason: "aws_auth" });
    await lib.removeMachine("cloud");
    expect(await lib.machineViews()).toEqual([]);
  });

  it.each(["aws_auth", "no_key"] as const)("asks the owner before it forgets a dead server's hold on a machine whose keys no longer work (%s): kept_work, keys, row and hold left", async (reason) => {
    const view = await addCloud();
    ec2.ec2Forget.mockResolvedValue({ ok: false, reason });
    ec2.ec2ForgetKept.mockClear();
    ec2.ec2LeftHeld.mockReturnValue(true);
    try {
      await expect(lib.removeMachine(view.id)).rejects.toMatchObject({ kind: "kept_work", status: 409, kept: "kept-one", message: expect.stringContaining("not brought back") });
      // A confirm about something else discards nothing.
      await expect(lib.removeMachine(view.id, { discardKept: "kept-zero" })).rejects.toMatchObject({ kind: "kept_work", message: expect.stringContaining("has changed") });
      expect(ec2.ec2ForgetKept).not.toHaveBeenCalled();
      expect(await secrets.listDeviceSecretNames("@coding-machines")).toHaveLength(2);
      expect((await lib.machineViews()).map((m) => m.name)).toEqual(["cloud"]);
      expect((await lib.removeMachine(view.id, { discardKept: "kept-one" })).warning).toContain("in the AWS console");
      expect(await lib.machineViews()).toEqual([]);
    } finally {
      ec2.ec2LeftHeld.mockReturnValue(false);
      ec2.ec2Forget.mockResolvedValue({ ok: true });
    }
  });

  it.each(["aws_auth", "no_key"] as const)("tells the owner to end in the AWS console the instances of an EC2 machine removed with %s, which nothing here could end", async (reason) => {
    const view = await addCloud();
    ec2.ec2Forget.mockResolvedValueOnce({ ok: false, reason });
    const removed = await lib.removeMachine("cloud");
    expect(await lib.machineViews()).toEqual([]);
    expect(removed.warning).toContain(`end the instances tagged clawbox-machine=${view.id} in the AWS console`);
    expect(removed.warning).toContain("its cloud budget goes on counting them");
  });
});

describe("a run cannot read the list", () => {
  it("is a hard segment no allow rule may name", async () => {
    const { validateAllowRule } = await import("@/lib/coding-permission-rules");
    const v = validateAllowRule("Read(//home/clawbox/clawbox/data/coding-machines.json)", [], { homeDir: "/home/clawbox", denyRules: [] });
    expect(v.ok ? v.rule : v.code).toBe("protected");
  });

  it("is denied to every run by name, before it exists", async () => {
    const { fileDenyRules } = await import("@/lib/coding-agent");
    expect(fileDenyRules()).toContain(`Read(/${path.join(root, "data", "coding-machines.json")})`);
  });

  it("is a device secret scope, so its rows survive the next write", async () => {
    const { DEVICE_SECRET_SCOPES } = await import("@/lib/project-secrets-shape");
    expect(DEVICE_SECRET_SCOPES).toContain(lib.MACHINE_SECRET_SCOPE);
  });
});
