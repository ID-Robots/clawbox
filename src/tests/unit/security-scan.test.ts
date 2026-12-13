import fs from "fs/promises";
import os from "os";
import path from "path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// The review's account plumbing and the gateway check reach far into the box;
// none of it is what these tests are about.
vi.mock("@/lib/anthropic-accounts", () => ({
  prepareAccount: vi.fn(async () => ({ prepared: null })),
  readAccounts: vi.fn(async () => []),
  writeCredentialHandoff: vi.fn(() => "/nonexistent"),
  removeCredentialHandoffs: vi.fn(),
}));
vi.mock("@/lib/gateway-repair", () => ({
  DEFAULT_REPAIR_DEPS: { isOpenclaw: async () => false },
  checkGateway: vi.fn(async () => ({ available: false, stuck: false, logs: [], repair: null })),
  isRepairRunning: () => false,
  readLastRepair: async () => null,
}));

import { get as configGet, set as configSet } from "@/lib/config-store";
import {
  _runningScanForTests,
  AI_REVIEW_CONFIG_KEY,
  applySecurityFixes,
  cleanJunk,
  getAiReview,
  getSecurityScanStatus,
  isSecurityScanEnabled,
  isSecurityScanRunning,
  parseAptUpgradable,
  parseFixRecord,
  parseReview,
  parseSsListening,
  readLastScan,
  reviewFindings,
  reviewInput,
  setAiReview,
  startSecurityScan,
  ufwEnabled,
  type AutoFixReport,
  type ScanSteps,
  type SecurityFacts,
} from "@/lib/security-scan";

const DAY = 24 * 60 * 60_000;

describe("collector parsing", () => {
  it("reads apt's upgradable list and tells security pockets apart", () => {
    const facts = parseAptUpgradable([
      "Listing... Done",
      "curl/jammy-updates 7.81.0-1ubuntu1.20 arm64 [upgradable from: 7.81.0-1ubuntu1.18]",
      "openssl/jammy-updates,jammy-security 3.0.2-0ubuntu1.19 arm64 [upgradable from: 3.0.2-0ubuntu1.18]",
      "libssl3/jammy-security 3.0.2-0ubuntu1.19 arm64 [upgradable from: 3.0.2-0ubuntu1.18]",
      "nvidia-l4t-core/stable 36.4.4-20250616085344 arm64 [upgradable from: 36.4.3-20250107174145]",
      "tzdata/bookworm-security 2025b-0+deb12u1 all [upgradable from: 2024a-0+deb12u1]",
      "",
      "WARNING: apt does not have a stable CLI interface.",
    ].join("\n"));
    expect(facts).toEqual({
      checked: true,
      total: 5,
      security: 3,
      // Security first.
      packages: [
        { name: "openssl", security: true },
        { name: "libssl3", security: true },
        { name: "tzdata", security: true },
        { name: "curl", security: false },
        { name: "nvidia-l4t-core", security: false },
      ],
    });
  });

  it("reads ss's listening sockets, the process where visible, network ones first", () => {
    const ports = parseSsListening([
      'tcp   LISTEN 0      511          127.0.0.1:18789      0.0.0.0:*    users:(("openclaw",pid=1201,fd=22))',
      'tcp   LISTEN 0      511            0.0.0.0:80         0.0.0.0:*    users:(("node",pid=900,fd=20),("node",pid=900,fd=21))',
      "tcp   LISTEN 0      128               [::]:22            [::]:*",
      "udp   UNCONN 0      0        127.0.0.53%lo:53         0.0.0.0:*",
      "udp   UNCONN 0      0              0.0.0.0:5353       0.0.0.0:*",
      "tcp   LISTEN 0      128               [::]:22            [::]:*",
      "garbage line",
    ].join("\n"));
    expect(ports).toEqual([
      { proto: "tcp", address: "[::]", port: 22, process: null, loopback: false },
      { proto: "tcp", address: "0.0.0.0", port: 80, process: "node", loopback: false },
      { proto: "udp", address: "0.0.0.0", port: 5353, process: null, loopback: false },
      { proto: "udp", address: "127.0.0.53%lo", port: 53, process: null, loopback: true },
      { proto: "tcp", address: "127.0.0.1", port: 18789, process: "openclaw", loopback: true },
    ]);
  });

  it("reads ufw's switch from its own config file", () => {
    expect(ufwEnabled("# comment\nENABLED=yes\nLOGLEVEL=low\n")).toBe(true);
    expect(ufwEnabled("ENABLED=no\n")).toBe(false);
    expect(ufwEnabled("")).toBe(false);
  });
});

describe("the review's answer and input", () => {
  it("rebuilds the model's JSON field by field and refuses anything else", () => {
    expect(parseReview('Here you go: {"risk":"warning","summary":"Two security updates wait.","recommendations":["Install updates","a","b","c","d","e"],"extra":1}')).toEqual({
      risk: "warning",
      summary: "Two security updates wait.",
      recommendations: ["Install updates", "a", "b", "c", "d"],
    });
    expect(parseReview('{"risk":"fine","summary":"x"}')).toBeNull();
    expect(parseReview('{"risk":"ok","summary":""}')).toBeNull();
    expect(parseReview("no json")).toBeNull();
    expect(parseReview('{"risk":"attention","summary":"Stuck.","recommendations":[],"cause":"The gateway port is taken."}')?.cause).toBe("The gateway port is taken.");
  });

  it("shows the model the gateway's logs only when it was stuck", () => {
    const facts: SecurityFacts = {
      updates: { checked: true, total: 0, security: 0, packages: [] },
      portsChecked: true,
      ports: [],
      firewall: { ufw: { installed: true, active: true }, nftables: { installed: false, active: false }, iptables: { installed: true, active: null } },
    };
    const healthy = reviewInput(facts, { freedBytes: 0, fileCount: 0 }, { gateway: { available: true, stuck: false, logs: ["error: secret-free line"], repair: null } });
    expect(healthy).not.toContain("secret-free line");
    const stuck = reviewInput(facts, { freedBytes: 0, fileCount: 0 }, { gateway: { available: true, stuck: true, reason: "no_answer", logs: ["error: EADDRINUSE"], repair: null } });
    expect(stuck).toContain("EADDRINUSE");
    expect(stuck).toContain("not run (auto fixes are off)");
  });

  it("gives each review its own credential handoff and cleans up only that one", async () => {
    const accounts = await import("@/lib/anthropic-accounts");
    vi.mocked(accounts.writeCredentialHandoff).mockClear();
    vi.mocked(accounts.removeCredentialHandoffs).mockClear();
    vi.mocked(accounts.prepareAccount).mockResolvedValue({ prepared: { credential: { kind: "api_key", secret: "placeholder" } } } as never);
    const home = await fs.mkdtemp(path.join(os.tmpdir(), "clawbox-scan-review-"));
    await fs.mkdir(path.join(home, ".local", "bin"), { recursive: true });
    await fs.writeFile(path.join(home, ".local", "bin", "claude-ds"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    const facts: SecurityFacts = { updates: { checked: true, total: 0, security: 0, packages: [] }, portsChecked: true, ports: [], firewall: { ufw: { installed: false, active: false }, nftables: { installed: false, active: false }, iptables: { installed: false, active: false } } };
    try {
      await reviewFindings(facts, { freedBytes: 0, fileCount: 0 }, {}, { home });
      await reviewFindings(facts, { freedBytes: 0, fileCount: 0 }, {}, { home });
      const written = vi.mocked(accounts.writeCredentialHandoff).mock.calls.map((c) => c[0]);
      expect(written).toHaveLength(2);
      expect(written[0]).not.toBe(written[1]);
      expect(vi.mocked(accounts.removeCredentialHandoffs).mock.calls.map((c) => c[0])).toEqual(written);
    } finally {
      vi.mocked(accounts.prepareAccount).mockResolvedValue({ prepared: null } as never);
      await fs.rm(home, { recursive: true, force: true });
    }
  });
});

describe("parseFixRecord", () => {
  it("keeps only well-formed fixes from this run's record", () => {
    const raw = JSON.stringify({
      status: "applied",
      fixes: [{ package: "openssl", from: "3.0.2-0ubuntu1.18", to: "3.0.2-0ubuntu1.19" }, { package: "bad name", from: "1", to: "2" }],
      skipped: [{ package: "nvidia-l4t-core", reason: "excluded" }, { package: "libheld", reason: "held" }, { package: "x", reason: "other" }],
      failures: [],
      atMs: 2_000,
    });
    expect(parseFixRecord(raw, 1_000)).toEqual({
      status: "applied",
      fixes: [{ package: "openssl", from: "3.0.2-0ubuntu1.18", to: "3.0.2-0ubuntu1.19" }],
      skipped: [{ package: "nvidia-l4t-core", reason: "excluded" }, { package: "libheld", reason: "held" }],
      failures: [],
    });
    // The last run's record is not this run's.
    expect(parseFixRecord(raw, 3_000)).toBeNull();
    expect(parseFixRecord("{", 0)).toBeNull();
  });
});

describe("applySecurityFixes — waiting for the root step", () => {
  function fixDeps(over: { record?: (n: number) => string | null; running?: (n: number) => boolean | null; start?: () => Promise<void>; invocation?: () => string | null } = {}) {
    let clock = 1_000_000;
    let polls = 0;
    return {
      start: vi.fn(over.start ?? (async () => undefined)),
      unitRunning: vi.fn(async () => (over.running ? over.running(polls) : true)),
      ...(over.invocation ? { invocation: vi.fn(async () => over.invocation!()) } : {}),
      readRecord: vi.fn(async () => {
        polls += 1;
        const r = over.record ? over.record(polls) : null;
        if (r === null) throw new Error("ENOENT");
        return r;
      }),
      sleep: vi.fn(async (ms: number) => { clock += ms; }),
      now: () => clock,
    };
  }
  const applied = (atMs: number) => JSON.stringify({ status: "applied", fixes: [{ package: "openssl", from: "1", to: "2" }], skipped: [], failures: [], atMs });

  it("waits for this run's record, even while systemctl cannot answer (systemd itself being upgraded)", async () => {
    const d = fixDeps({ record: (n) => (n >= 4 ? applied(1_000_000 + 20_000) : null), running: () => null });
    const report = await applySecurityFixes(d);
    expect(report).toMatchObject({ status: "applied", fixes: [{ package: "openssl", from: "1", to: "2" }] });
    expect(d.start).toHaveBeenCalledTimes(1);
  });

  it("ignores the last run's record", async () => {
    const d = fixDeps({ record: (n) => (n >= 3 ? applied(1_000_000 + 10_000) : applied(1)), running: () => true });
    expect((await applySecurityFixes(d)).status).toBe("applied");
    expect(d.readRecord.mock.calls.length).toBeGreaterThanOrEqual(3);
  });

  it("ignores a record the previous run wrote just before this one started", async () => {
    const earlier = JSON.stringify({ status: "applied", fixes: [{ package: "curl", from: "1", to: "2" }], skipped: [], failures: [], atMs: 1_000_000 - 2_000 });
    const d = fixDeps({ record: (n) => (n >= 4 ? applied(1_000_000 + 20_000) : earlier), running: () => true });
    expect(await applySecurityFixes(d)).toMatchObject({ status: "applied", fixes: [{ package: "openssl" }] });
  });

  it("takes only the record of the run it saw running, not one a previous run wrote just after the baseline", async () => {
    // A run that outlived the 45-minute wait finishes between the baseline
    // read and this start, which then begins a new run.
    const ours = "0123456789abcdef0123456789abcdef";
    const stale = JSON.stringify({ status: "applied", fixes: [{ package: "curl", from: "1", to: "2" }], skipped: [], failures: [], atMs: 1_000_000 + 100, invocation: "f".repeat(32) });
    const mine = JSON.stringify({ status: "nothing", fixes: [], skipped: [], failures: [], atMs: 1_000_000 + 20_000, invocation: ours });
    const d = fixDeps({ record: (n) => (n === 1 ? applied(1) : n >= 5 ? mine : stale), running: () => true, invocation: () => ours });
    expect(await applySecurityFixes(d)).toMatchObject({ status: "nothing", fixes: [] });
  });

  it("follows the run a start joined: its record names the invocation that was running", async () => {
    const running = "0123456789abcdef0123456789abcdef";
    const rec = JSON.stringify({ status: "applied", fixes: [{ package: "openssl", from: "1", to: "2" }], skipped: [], failures: [], atMs: 1_000_000 + 10_000, invocation: running });
    const d = fixDeps({ record: (n) => (n >= 3 ? rec : null), running: () => true, invocation: () => running });
    expect(await applySecurityFixes(d)).toMatchObject({ status: "applied", fixes: [{ package: "openssl" }] });
  });

  it("fails when the unit ended without a record", async () => {
    const d = fixDeps({ record: () => null, running: (n) => n < 2 });
    expect(await applySecurityFixes(d)).toMatchObject({ status: "failed", failures: ["the security-update step ended without a record"] });
  });

  it("is unavailable where the install has no such step", async () => {
    const d = fixDeps({ start: async () => { throw Object.assign(new Error("no"), { rootStepNotImplemented: true }); } });
    expect((await applySecurityFixes(d)).status).toBe("unavailable");
  });
});

// ── cleanup ─────────────────────────────────────────────────────────────────

describe("cleanJunk — the allow-list", () => {
  let root: string;
  let home: string;
  let tmp: string;
  let outside: string;
  // The suite cannot set a file's ctime, which the rule reads too (a file
  // trashed yesterday counts from yesterday). So "now" is ten days ahead: a
  // file whose mtime is set a month back is old by both clocks, and one whose
  // mtime is set five days AHEAD of the real clock is new.
  const now = Date.now() + 10 * DAY;
  const OLD = new Date(Date.now() - 30 * DAY);
  const NEW = new Date(Date.now() + 5 * DAY);

  async function file(p: string, when: Date, bytes = 100): Promise<string> {
    await fs.mkdir(path.dirname(p), { recursive: true });
    await fs.writeFile(p, "x".repeat(bytes));
    await fs.utimes(p, when, when);
    return p;
  }
  const exists = (p: string) => fs.lstat(p).then(() => true, () => false);

  beforeEach(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), "clawbox-scan-clean-"));
    home = path.join(root, "home");
    tmp = path.join(root, "tmp");
    outside = path.join(root, "outside");
    await fs.mkdir(home, { recursive: true });
    await fs.mkdir(tmp, { recursive: true });
    await fs.mkdir(outside, { recursive: true });
  });
  afterEach(async () => {
    await fs.rm(root, { recursive: true, force: true });
  });

  it("removes only old files in the allow-list, follows no link and reports what it freed", async () => {
    const trashFiles = path.join(home, ".local/share/Trash/files");
    const trashInfo = path.join(home, ".local/share/Trash/info");
    const thumbs = path.join(home, ".cache/thumbnails");
    const gone = [
      await file(path.join(trashFiles, "old.txt"), OLD, 100),
      await file(path.join(trashFiles, "old-folder/inner.bin"), OLD, 200),
      await file(path.join(trashInfo, "old.txt.trashinfo"), OLD, 10),
      await file(path.join(thumbs, "normal/aaaa.png"), OLD, 300),
      await file(path.join(tmp, "stale-download.part"), OLD, 400),
    ];
    await fs.utimes(path.join(trashFiles, "old-folder"), OLD, OLD);
    const kept = [
      // newer than seven days
      await file(path.join(trashFiles, "new.txt"), NEW),
      await file(path.join(thumbs, "large/bbbb.png"), NEW),
      await file(path.join(tmp, "fresh.log"), NEW),
      // outside the allow-list, however old
      await file(path.join(home, "Documents/old-report.pdf"), OLD),
      await file(path.join(home, ".cache/pip/old-wheel.whl"), OLD),
      await file(path.join(home, ".local/share/Trash/directorysizes"), OLD),
      await file(path.join(outside, "victim.txt"), OLD),
      await file(path.join(outside, "dir/victim2.txt"), OLD),
      // /tmp: only its own top level
      await file(path.join(tmp, "some-dir/old-nested.txt"), OLD),
      // protected names, wherever they are
      await file(path.join(trashFiles, "2026-01-01-openclaw-backup.tar.gz"), OLD),
      await file(path.join(tmp, "clawkeep-stage.tmp"), OLD),
      await file(path.join(tmp, "hermes-session.json"), OLD),
      // locks and pid files in /tmp
      await file(path.join(tmp, "app.lock"), OLD),
      await file(path.join(tmp, "daemon.pid"), OLD),
      // an X display's lock: the server wrote its pid and closed it, so no fd holds it open
      await file(path.join(tmp, ".X99-lock"), OLD),
    ];
    // Links into `outside`, old ones too: never followed, never removed.
    const links = [path.join(trashFiles, "link-to-victim"), path.join(tmp, "link-to-victim"), path.join(thumbs, "link-to-dir")];
    await fs.symlink(path.join(outside, "victim.txt"), links[0]);
    await fs.symlink(path.join(outside, "victim.txt"), links[1]);
    await fs.symlink(path.join(outside, "dir"), links[2]);
    // A hard link frees nothing and points at something else: kept.
    await file(path.join(outside, "hard-target.txt"), OLD);
    await fs.link(path.join(outside, "hard-target.txt"), path.join(tmp, "hard-link.txt"));
    kept.push(path.join(tmp, "hard-link.txt"), path.join(outside, "hard-target.txt"));

    const report = await cleanJunk({ home, tmpDir: tmp, nowMs: now });

    for (const p of gone) expect(await exists(p), p).toBe(false);
    for (const p of kept) expect(await exists(p), p).toBe(true);
    for (const p of links) expect(await exists(p), p).toBe(true);
    // Files only: the emptied trashed folder and the roots stay.
    expect(await exists(path.join(trashFiles, "old-folder"))).toBe(true);
    expect(await exists(trashFiles)).toBe(true);
    expect(await exists(thumbs)).toBe(true);
    expect(report).toEqual({ freedBytes: 100 + 200 + 10 + 300 + 400, fileCount: 5 });
  });

  it("keeps a trashed item's .trashinfo while the item is still in the Trash", async () => {
    const trashFiles = path.join(home, ".local/share/Trash/files");
    const trashInfo = path.join(home, ".local/share/Trash/info");
    await file(path.join(trashFiles, "recent.txt"), NEW);
    await file(path.join(trashFiles, "emptied/old.txt"), OLD);
    await fs.utimes(path.join(trashFiles, "emptied"), OLD, OLD);
    await file(path.join(trashFiles, "gone-this-run.txt"), OLD);
    const keptInfo = [await file(path.join(trashInfo, "recent.txt.trashinfo"), OLD), await file(path.join(trashInfo, "emptied.trashinfo"), OLD)];
    const goneInfo = [await file(path.join(trashInfo, "gone-this-run.txt.trashinfo"), OLD), await file(path.join(trashInfo, "gone-long-ago.trashinfo"), OLD)];
    await cleanJunk({ home, tmpDir: tmp, nowMs: now });
    for (const p of keptInfo) expect(await exists(p), p).toBe(true);
    for (const p of goneInfo) expect(await exists(p), p).toBe(false);
  });

  it.skipIf(process.getuid?.() === 0)("keeps a .trashinfo whose item cannot be looked at", async () => {
    // Trash/files unreadable: an lstat that fails with EACCES is no proof the item is gone.
    const trashFiles = path.join(home, ".local/share/Trash/files");
    await file(path.join(trashFiles, "kept.txt"), OLD);
    const info = await file(path.join(home, ".local/share/Trash/info/kept.txt.trashinfo"), OLD);
    await fs.chmod(trashFiles, 0o000);
    try {
      await cleanJunk({ home, tmpDir: tmp, nowMs: now });
    } finally {
      await fs.chmod(trashFiles, 0o755);
    }
    expect(await exists(info)).toBe(true);
    expect(await exists(path.join(trashFiles, "kept.txt"))).toBe(true);
  });

  it("keeps old files inside an item trashed recently", async () => {
    const trashFiles = path.join(home, ".local/share/Trash/files");
    const inner = await file(path.join(trashFiles, "just-trashed/very-old.txt"), OLD);
    await fs.utimes(path.join(trashFiles, "just-trashed"), NEW, NEW);
    const report = await cleanJunk({ home, tmpDir: tmp, nowMs: now });
    expect(await exists(inner)).toBe(true);
    expect(report.fileCount).toBe(0);
  });

  it("skips a root reached through a symbolic link, and a file someone holds open", async () => {
    // ~/.cache is a link to another folder: its thumbnails are not ours to judge.
    const elsewhere = path.join(outside, "cache");
    const victim = await file(path.join(elsewhere, "thumbnails/normal/old.png"), OLD);
    await fs.symlink(elsewhere, path.join(home, ".cache"));
    const open = await file(path.join(tmp, "held-open.dat"), OLD);
    const handle = await fs.open(open, "r");
    try {
      const report = await cleanJunk({ home, tmpDir: tmp, nowMs: now });
      expect(await exists(victim)).toBe(true);
      expect(await exists(open)).toBe(true);
      expect(report.fileCount).toBe(0);
    } finally {
      await handle.close();
    }
  });

  it("skips /tmp entirely when open files cannot be listed", async () => {
    const stale = await file(path.join(tmp, "stale.bin"), OLD);
    const report = await cleanJunk({ home, tmpDir: tmp, nowMs: now, procRoot: path.join(root, "no-proc") });
    expect(await exists(stale)).toBe(true);
    expect(report.fileCount).toBe(0);
  });

  it("leaves files of another owner alone", async () => {
    const stale = await file(path.join(tmp, "theirs.bin"), OLD);
    const report = await cleanJunk({ home, tmpDir: tmp, nowMs: now, uid: (process.getuid?.() ?? 0) + 4242 });
    expect(await exists(stale)).toBe(true);
    expect(report.fileCount).toBe(0);
  });
});

// ── the scan: single-flight, and the auto-fix switch ────────────────────────

function deferred<T>() {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => { resolve = r; });
  return { promise, resolve };
}

const FACTS: SecurityFacts = {
  updates: { checked: true, total: 1, security: 1, packages: [{ name: "openssl", security: true }] },
  portsChecked: true,
  ports: [],
  firewall: { ufw: { installed: true, active: false }, nftables: { installed: false, active: false }, iptables: { installed: true, active: null } },
};

function steps(over: Partial<ScanSteps> = {}): ScanSteps & { calls: string[] } {
  const calls: string[] = [];
  return {
    calls,
    collect: vi.fn(async () => { calls.push("collect"); return FACTS; }),
    autoFixOn: vi.fn(async () => false),
    reviewOn: vi.fn(async () => true),
    fix: vi.fn(async (): Promise<AutoFixReport> => { calls.push("fix"); return { status: "nothing", fixes: [], skipped: [], failures: [] }; }),
    gateway: vi.fn(async (autoFix: boolean) => { calls.push(`gateway:${autoFix}`); return { available: false, stuck: false, logs: [], repair: null }; }),
    clean: vi.fn(async () => { calls.push("clean"); return { freedBytes: 5, fileCount: 1 }; }),
    review: vi.fn(async () => { calls.push("review"); return { review: null, reason: "no_harness" as const }; }),
    ...over,
  };
}

describe("isSecurityScanEnabled — the experiment switch (TASK-3477)", () => {
  it("is off until the owner's preference is true", async () => {
    await configSet("pref:ui_clawkeep_security_scan", undefined);
    expect(await isSecurityScanEnabled()).toBe(false);
    await configSet("pref:ui_clawkeep_security_scan", "true");
    expect(await isSecurityScanEnabled()).toBe(false);
    await configSet("pref:ui_clawkeep_security_scan", true);
    expect(await isSecurityScanEnabled()).toBe(true);
    await configSet("pref:ui_clawkeep_security_scan", false);
    expect(await isSecurityScanEnabled()).toBe(false);
    await configSet("pref:ui_clawkeep_security_scan", undefined);
  });
});

describe("startSecurityScan", () => {
  it("is single-flight: a second start while one runs starts nothing", async () => {
    const gate = deferred<SecurityFacts>();
    const s = steps({ collect: vi.fn(() => gate.promise) });
    const first = startSecurityScan("owner", s);
    const second = startSecurityScan("owner", s);
    const third = startSecurityScan("timer", s);
    expect(first.started).toBe(true);
    expect(second).toEqual({ started: false, startedAtMs: first.startedAtMs });
    expect(third.started).toBe(false);
    expect(isSecurityScanRunning()).toBe(true);
    expect(s.collect).toHaveBeenCalledTimes(1);
    gate.resolve(FACTS);
    await _runningScanForTests();
    expect(isSecurityScanRunning()).toBe(false);
    const last = await readLastScan();
    expect(last?.trigger).toBe("owner");
    expect(last?.review).toBeNull();
    expect(last?.reviewUnavailable).toBe("no_harness");
    expect(last?.cleanup).toEqual({ freedBytes: 5, fileCount: 1 });
    // Once it has ended, the next one starts.
    const again = startSecurityScan("timer", steps());
    expect(again.started).toBe(true);
    await _runningScanForTests();
  });

  it("with auto fixes off runs no fix and hands the gateway check `false`", async () => {
    const s = steps();
    startSecurityScan("timer", s);
    await _runningScanForTests();
    expect(s.fix).not.toHaveBeenCalled();
    expect(s.calls).toEqual(["collect", "gateway:false", "clean", "review"]);
    expect((await readLastScan())?.autoFix.status).toBe("off");
  });

  it("with auto fixes on runs the fixes, reads the box again after one landed, and records them", async () => {
    const s = steps({
      autoFixOn: vi.fn(async () => true),
      fix: vi.fn(async (): Promise<AutoFixReport> => {
        s.calls.push("fix");
        return { status: "applied", fixes: [{ package: "openssl", from: "1", to: "2" }], skipped: [], failures: [] };
      }),
    });
    startSecurityScan("timer", s);
    await _runningScanForTests();
    expect(s.calls).toEqual(["collect", "fix", "collect", "gateway:true", "clean", "review"]);
    expect((await readLastScan())?.autoFix.fixes).toEqual([{ package: "openssl", from: "1", to: "2" }]);
  });

  it("sends nothing to any AI by default: a config without the opt-in never enters the review", async () => {
    await configSet(AI_REVIEW_CONFIG_KEY, undefined);
    expect(await configGet(AI_REVIEW_CONFIG_KEY)).toBeUndefined();
    expect(await getAiReview()).toBe(false);
    const s = steps({ reviewOn: getAiReview });
    startSecurityScan("timer", s);
    await _runningScanForTests();
    expect(s.review).not.toHaveBeenCalled();
    expect(s.calls).toEqual(["collect", "gateway:false", "clean"]);
    const last = await readLastScan();
    // The findings are all there; "off" is not an error.
    expect(last?.facts).toEqual(FACTS);
    expect(last?.review).toBeNull();
    expect(last?.reviewUnavailable).toBe("off");
    const status = await getSecurityScanStatus();
    expect(status).toMatchObject({ aiReview: false, aiReviewer: null });
  });

  it("names ClawBox AI, not the Anthropic account, when no account in the pool can answer", async () => {
    const accounts = await import("@/lib/anthropic-accounts");
    await setAiReview(true);
    try {
      vi.mocked(accounts.readAccounts).mockResolvedValueOnce([{ id: "a1", status: "expired", limitedUntil: null }] as never);
      expect((await getSecurityScanStatus()).aiReviewer).toBe("clawbox-ai");
      vi.mocked(accounts.readAccounts).mockResolvedValueOnce([{ id: "a1", status: "limited", limitedUntil: Date.now() + 3_600_000 }] as never);
      expect((await getSecurityScanStatus()).aiReviewer).toBe("clawbox-ai");
      vi.mocked(accounts.readAccounts).mockResolvedValueOnce([{ id: "a1", status: "ok", limitedUntil: null }] as never);
      expect((await getSecurityScanStatus()).aiReviewer).toBe("anthropic");
    } finally {
      await configSet(AI_REVIEW_CONFIG_KEY, undefined);
    }
  });

  it("with the opt-in on hands the review today's findings, and off again sends nothing from the next scan", async () => {
    await setAiReview(true);
    try {
      const on = steps({ reviewOn: getAiReview });
      startSecurityScan("owner", on);
      await _runningScanForTests();
      expect(on.review).toHaveBeenCalledTimes(1);
      expect(on.review).toHaveBeenCalledWith(FACTS, { freedBytes: 5, fileCount: 1 }, {
        autoFix: { status: "off", fixes: [], skipped: [], failures: [] },
        gateway: { available: false, stuck: false, logs: [], repair: null },
      });
      // The card names who reads them.
      const status = await getSecurityScanStatus();
      expect(status.aiReview).toBe(true);
      expect(["local", "anthropic", "clawbox-ai"]).toContain(status.aiReviewer);
      await setAiReview(false);
      const off = steps({ reviewOn: getAiReview });
      startSecurityScan("owner", off);
      await _runningScanForTests();
      expect(off.review).not.toHaveBeenCalled();
    } finally {
      await configSet(AI_REVIEW_CONFIG_KEY, undefined);
    }
  });

  it("finishes with the raw findings when a step fails", async () => {
    const s = steps({
      autoFixOn: vi.fn(async () => true),
      fix: vi.fn(async () => { throw new Error("apt exploded"); }),
      clean: vi.fn(async () => { throw new Error("disk"); }),
      review: vi.fn(async () => { throw new Error("model"); }),
    });
    startSecurityScan("timer", s);
    await _runningScanForTests();
    const last = await readLastScan();
    expect(last?.facts).toEqual(FACTS);
    expect(last?.autoFix.status).toBe("failed");
    expect(last?.cleanup).toEqual({ freedBytes: 0, fileCount: 0 });
    expect(last?.review).toBeNull();
  });
});
