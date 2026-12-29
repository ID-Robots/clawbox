import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { DEFAULT_SCHEDULE as actualDefaultSchedule, computeNextRunMs, type ClawKeepSchedule } from "@/lib/clawkeep";

const baseSchedule: ClawKeepSchedule = {
  enabled: true,
  frequency: "daily",
  timeOfDay: "02:00",
  weekday: 0,
  retentionKeepLast: 10,
};

/**
 * The three copies of the time-of-day validator.
 *
 * This branch exists because two of them disagreed: `clawkeep.ts` checked the
 * SHAPE of `HH:MM` while `clawkeep-memory.ts` checked its RANGE, so the backup
 * schedule stored "99:99" where the memory-index schedule rejected it. They
 * agree now, and this is what keeps them agreeing.
 *
 * A contract test rather than one shared constant, deliberately. The natural
 * home would be `clawkeep-protection.ts` — the module that exists to be
 * imported by everything and to import nothing — but the client components
 * must never reach `clawkeep.ts` (it opens `fs` at import), and the same
 * codebase already settles this class the same way:
 * `voice-output-warning-agreement` asserts that the selector and the privacy
 * banner agree about which engines are local rather than merging them.
 *
 * The CLIENT copy lives in `memory-shard-state.ts` (`TIME_OF_DAY`), imported by
 * both the home card and the setup wizard — two components carrying the same
 * literal had already drifted once (the wizard saved a half-typed "" that the
 * server turned into 03:00). This test reads that one module for the client
 * side, and separately pins that neither component declares a copy of its own.
 */
describe("the time-of-day validator", () => {
  const SOURCES = [
    "src/lib/clawkeep.ts",
    "src/lib/clawkeep-memory.ts",
    "src/lib/memory-shard-state.ts",
  ];

  it("is the same expression everywhere a schedule is validated", async () => {
    const fs = await import("fs/promises");
    const path = await import("path");
    const found: Record<string, string[]> = {};
    for (const file of SOURCES) {
      const src = await fs.readFile(path.join(process.cwd(), file), "utf8");
      // Every `HH:MM`-shaped anchored regex literal the code actually uses.
      // Comments are dropped first: the modules quote the old expression while
      // explaining why it was wrong, and a prose mention is not a validator.
      const code = src
        .replace(/\/\*[\s\S]*?\*\//g, "")
        .split("\n")
        .map(line => (line.trimStart().startsWith("//") ? "" : line))
        .join("\n");
      found[file] = [...code.matchAll(/\/\^[^/\n]*:[^/\n]*\$\//g)].map(m => m[0]);
      expect(found[file].length, `${file} must validate a time of day`).toBeGreaterThan(0);
    }
    const all = Object.values(found).flat();
    expect(new Set(all).size, `expressions differ: ${JSON.stringify(found, null, 2)}`).toBe(1);
    // And it must be the range-correct one, not merely a shared shape check.
    expect(all[0]).toBe("/^([01]\\d|2[0-3]):[0-5]\\d$/");
  });

  it("is imported by the client component both the app and the setup use, rather than copied into it", async () => {
    const fs = await import("fs/promises");
    const path = await import("path");
    for (const file of ["src/components/memory-shard/Timetable.tsx"]) {
      const src = await fs.readFile(path.join(process.cwd(), file), "utf8");
      expect(src, `${file} must import TIME_OF_DAY from memory-shard-state`).toMatch(/import \{[^}]*\bTIME_OF_DAY\b[^}]*\} from "@\/lib\/memory-shard-state"/);
      const code = src.replace(/\/\*[\s\S]*?\*\//g, "").split("\n").map(line => (line.trimStart().startsWith("//") ? "" : line)).join("\n");
      expect([...code.matchAll(/\/\^[^/\n]*:[^/\n]*\$\//g)], `${file} carries its own copy of the validator`).toHaveLength(0);
    }
    // One set of hours for the two places that ask for them.
    for (const file of ["src/components/memory-shard/Home.tsx", "src/components/MemoryShardWizard.tsx"]) {
      expect(await fs.readFile(path.join(process.cwd(), file), "utf8")).toMatch(/from "\.\/(memory-shard\/)?Timetable"/);
    }
  });
});

describe("computeNextRunMs", () => {
  it("returns 0 when the schedule is disabled", () => {
    const now = new Date("2026-04-29T12:00:00");
    expect(computeNextRunMs({ ...baseSchedule, enabled: false }, now)).toBe(0);
  });

  it("daily: picks today's slot when it's still in the future", () => {
    const now = new Date("2026-04-29T01:00:00");
    const next = new Date(computeNextRunMs(baseSchedule, now));
    expect(next.getDate()).toBe(29);
    expect(next.getHours()).toBe(2);
    expect(next.getMinutes()).toBe(0);
  });

  it("daily: rolls forward to tomorrow once today's slot has passed", () => {
    const now = new Date("2026-04-29T05:00:00");
    const next = new Date(computeNextRunMs(baseSchedule, now));
    expect(next.getDate()).toBe(30);
    expect(next.getHours()).toBe(2);
  });

  it("daily: handles HH:MM exactly equal to now by rolling forward", () => {
    const now = new Date("2026-04-29T02:00:00");
    const next = new Date(computeNextRunMs(baseSchedule, now));
    expect(next.getDate()).toBe(30);
  });

  it("weekly: lands on the configured weekday", () => {
    // 2026-04-29 is a Wednesday (getDay() === 3).
    const wednesday = new Date("2026-04-29T12:00:00");
    // Schedule for Sunday (weekday=0).
    const next = new Date(computeNextRunMs({ ...baseSchedule, frequency: "weekly", weekday: 0 }, wednesday));
    expect(next.getDay()).toBe(0);
    expect(next.getHours()).toBe(2);
    // Should be the upcoming Sunday, May 3rd 2026.
    expect(next.getDate()).toBe(3);
  });

  it("weekly: same weekday with slot still ahead today fires today", () => {
    // Wednesday at 01:00, weekly schedule for Wednesday at 02:00 → today at 02:00.
    const now = new Date("2026-04-29T01:00:00");
    const next = new Date(computeNextRunMs({ ...baseSchedule, frequency: "weekly", weekday: 3 }, now));
    expect(next.getDate()).toBe(29);
    expect(next.getHours()).toBe(2);
  });

  it("weekly: same weekday after slot rolls forward seven days", () => {
    const now = new Date("2026-04-29T05:00:00"); // Wednesday after 02:00
    const next = new Date(computeNextRunMs({ ...baseSchedule, frequency: "weekly", weekday: 3 }, now));
    expect(next.getDay()).toBe(3);
    // 7 days after Apr 29 → May 6 (April has 30 days).
    expect(next.getMonth()).toBe(4);
    expect(next.getDate()).toBe(6);
  });

  it("returns 0 for malformed timeOfDay", () => {
    const now = new Date("2026-04-29T12:00:00");
    expect(computeNextRunMs({ ...baseSchedule, timeOfDay: "bogus" } as ClawKeepSchedule, now)).toBe(0);
  });
});

/**
 * The other half of the schedule: what the scheduler does with the result.
 *
 * `runBackup` resolves with the daemon's exit code for every outcome except a
 * box with no pairing — a spawn that ENOENTs resolves 127, a hung daemon
 * resolves 124, a config error resolves 64. `fireBackup()` had only a
 * `.catch()` to report with, so each of those was a nightly no-op that left
 * nothing in the journal at all: the Settings card cannot show it either (its
 * backup button is gated on `daemonInstalled`), so scheduled backups stopped
 * for as long as it took someone to notice `lastBackupAtMs` ageing.
 */
describe("the ClawKeep backup scheduler", () => {
  const SCHEDULE: ClawKeepSchedule = {
    enabled: true,
    frequency: "daily",
    timeOfDay: "06:00",
    weekday: 0,
    retentionKeepLast: 10,
  };

  beforeEach(() => {
    vi.resetModules();
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-08-22T05:00:00"));
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.doUnmock("@/lib/clawkeep");
  });

  /**
   * Stubbed on purpose: the real read resolves `CLAWKEEP_DATA_DIR` at import
   * time, so a scheduler test that left it real would read the developer's own
   * `~/.clawkeep`.
   */
  function mockClawkeep(
    runBackup: ReturnType<typeof vi.fn>,
    snapshot: { schedule: ClawKeepSchedule; armedAtMs: number; unreadable: boolean },
    backupRefusalFor: ReturnType<typeof vi.fn> = vi.fn(async () => null),
  ) {
    vi.doMock("@/lib/clawkeep", async () => {
      const actual = await vi.importActual<typeof import("@/lib/clawkeep")>("@/lib/clawkeep");
      return {
        ...actual,
        runBackup,
        readScheduleSnapshot: vi.fn(async () => snapshot),
        // Stubbed for the same reason: it reads state.json in the data dir.
        backupRefusalFor,
      };
    });
  }

  async function armWith(
    runBackup: ReturnType<typeof vi.fn>,
    backupRefusalFor?: ReturnType<typeof vi.fn>,
  ) {
    mockClawkeep(
      runBackup, { schedule: SCHEDULE, armedAtMs: Date.now(), unreadable: false }, backupRefusalFor,
    );
    const sched = await import("@/lib/clawkeep-scheduler");
    await sched.start();
    return sched;
  }

  it("does not call a slot a failure when another backup already had the box", async () => {
    // A "Back up now" started late in the evening is still uploading when the
    // nightly slot fires. The daemon's run lock turns the second run away
    // (exit 14) with nothing touched: the backup this slot wanted is running.
    const runBackup = vi.fn(async () => ({
      exitCode: 14,
      stdout: "",
      stderr: "another backup is already running on this device",
    }));
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

    const sched = await armWith(runBackup);
    await vi.advanceTimersByTimeAsync(61 * 60_000);

    expect(runBackup).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("skipped this slot"));
    expect(warn).not.toHaveBeenCalledWith(
      expect.stringContaining("auto-backup failed"),
      expect.anything(),
    );
    // Tomorrow's slot is armed as after any other run.
    expect(sched.nextRunAtMs()).toBeGreaterThan(Date.now());
    warn.mockRestore();
  });

  it("logs what a refused backup needed, in the sizes the panel shows", async () => {
    const runBackup = vi.fn(async () => ({ exitCode: 2, stdout: "", stderr: "quota full: …" }));
    const refusal = vi.fn(async () => ({
      kind: "quota_full",
      atMs: Date.now(),
      neededBytes: 1_288_490_189,
      usedBytes: 5_046_586_573,
      quotaBytes: 5_368_709_120,
    }));
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

    await armWith(runBackup, refusal);
    await vi.advanceTimersByTimeAsync(61 * 60_000);

    // Asked about THIS run: its exit code, and nothing recorded before it began.
    expect(refusal).toHaveBeenCalledWith(2, new Date("2026-08-22T06:00:00").getTime());
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining("auto-backup failed"),
      expect.stringMatching(/quota_full: This backup needs 1\.2 GB, but only 307 MB of the 5\.0 GB/),
    );
    warn.mockRestore();
  });

  it("arms the next slot without waiting to find out why this one failed", async () => {
    // The reason is read from state.json; a read that hangs must not leave
    // the box with no slot armed.
    const runBackup = vi.fn(async () => ({ exitCode: 6, stdout: "", stderr: "" }));
    const neverAnswers = vi.fn(() => new Promise<null>(() => {}));
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

    const sched = await armWith(runBackup, neverAnswers);
    await vi.advanceTimersByTimeAsync(61 * 60_000);

    expect(runBackup).toHaveBeenCalledTimes(1);
    expect(neverAnswers).toHaveBeenCalledTimes(1);
    expect(sched.nextRunAtMs()).toBeGreaterThan(Date.now());
    warn.mockRestore();
  });

  it("logs a scheduled backup the daemon failed, instead of letting it pass as done", async () => {
    // `clawkeepd` gone from PATH — a pipx/venv reinstall, or install.sh's pip
    // fallback failing non-fatally. runBackup resolves, it does not reject.
    const runBackup = vi.fn(async () => ({
      exitCode: 127,
      stdout: "",
      stderr: "spawn clawkeepd ENOENT",
    }));
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

    await armWith(runBackup);
    await vi.advanceTimersByTimeAsync(61 * 60_000);

    expect(runBackup).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining("auto-backup failed"),
      expect.stringContaining("127"),
    );
    warn.mockRestore();
  });

  it("does not read a schedule.json it cannot open as the owner switching auto-backup off", async () => {
    // TASK-433, the half that stops a box that WAS backing up. An unreadable
    // `schedule.json` — root-owned after a restore, EIO on failing storage,
    // EMFILE on a loaded Jetson, a JSON truncated by a power cut — resolves to
    // `DEFAULT_SCHEDULE`, whose `enabled` is false. `arm()` then returns, the
    // nightly timer is torn down, and nothing anywhere says a word.
    const runBackup = vi.fn(async () => ({ exitCode: 0, stdout: "", stderr: "" }));
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const snapshot = { schedule: SCHEDULE, armedAtMs: Date.now(), unreadable: false };
    mockClawkeep(runBackup, snapshot);

    const sched = await import("@/lib/clawkeep-scheduler");
    await sched.start();
    const armedBefore = sched.nextRunAtMs();
    expect(armedBefore).toBeGreaterThan(Date.now());

    // The next read fails. A transient I/O error must not disarm the box.
    snapshot.schedule = { ...actualDefaultSchedule };
    snapshot.armedAtMs = 0;
    snapshot.unreadable = true;
    await sched.refresh();

    expect(sched.nextRunAtMs()).toBe(armedBefore);
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining("schedule.json could not be read"),
    );

    // The run it was armed for happens...
    await vi.advanceTimersByTimeAsync(61 * 60_000);
    expect(runBackup).toHaveBeenCalledTimes(1);

    // ...and so does the NEXT one. The post-fire rearm has no live timer to
    // preserve, so "keep what is armed" is not an answer there: a box that
    // ran once more and then stopped for ever would look identical to a
    // healthy one for a whole day.
    expect(sched.nextRunAtMs()).toBeGreaterThan(Date.now());
    await vi.advanceTimersByTimeAsync(24 * 60 * 60_000);
    expect(runBackup).toHaveBeenCalledTimes(2);
    warn.mockRestore();
  });

  it("keeps asking when the box BOOTS on a schedule it cannot read", async () => {
    // There is no last-known-good at boot, so nothing can be armed — and
    // answering "can I read the schedule?" once and believing it for the life
    // of the process is the probe-once class. On this file it is total: the
    // box would never back up again, on one log line.
    const runBackup = vi.fn(async () => ({ exitCode: 0, stdout: "", stderr: "" }));
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const snapshot = { schedule: { ...actualDefaultSchedule }, armedAtMs: 0, unreadable: true };
    mockClawkeep(runBackup, snapshot);

    const sched = await import("@/lib/clawkeep-scheduler");
    await sched.start();
    expect(sched.nextRunAtMs()).toBe(0);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("nothing is armed"));

    // The permissions are repaired (or the storage settles). Nobody touches
    // the panel — the retry is the only thing that can notice.
    snapshot.schedule = SCHEDULE;
    snapshot.unreadable = false;
    await vi.advanceTimersByTimeAsync(16 * 60_000);

    expect(sched.nextRunAtMs()).toBeGreaterThan(Date.now());

    // And it stops asking.
    warn.mockClear();
    await vi.advanceTimersByTimeAsync(46 * 60_000);
    expect(warn).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(24 * 60 * 60_000);
    expect(runBackup).toHaveBeenCalled();
    warn.mockRestore();
  });

  it("honours a save whose schedule the route already holds", async () => {
    // The owner switches auto-backup OFF. The route hands `refresh` the
    // schedule `writeSchedule()` returned, so a read that would have failed on
    // this path cannot leave the old cadence armed under a 200 answer.
    const runBackup = vi.fn(async () => ({ exitCode: 0, stdout: "", stderr: "" }));
    const snapshot = { schedule: SCHEDULE, armedAtMs: Date.now(), unreadable: false };
    mockClawkeep(runBackup, snapshot);

    const sched = await import("@/lib/clawkeep-scheduler");
    await sched.start();
    expect(sched.nextRunAtMs()).toBeGreaterThan(Date.now());

    // The file read would now fail; the route does not need it.
    snapshot.unreadable = true;
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    await sched.refresh({ ...SCHEDULE, enabled: false });

    expect(sched.nextRunAtMs()).toBe(0);
    await vi.advanceTimersByTimeAsync(24 * 60 * 60_000);
    expect(runBackup).not.toHaveBeenCalled();
    // A save also settles any outstanding re-read: the route's answer is
    // newer than anything the file could say, so a retry must not survive it
    // and re-arm the cadence the owner has just switched off.
    expect(warn).not.toHaveBeenCalled();
    warn.mockRestore();
  });

  it("stops re-reading once any successful read gets in first", async () => {
    // A pending 15-minute retry that a successful read does not cancel keeps
    // firing for the life of the process, tearing the armed backup timer down
    // and rebuilding it from `lastGood` — which may be staler than whatever
    // set the schedule in between. Permanent background churn nothing notices,
    // so it is pinned on the read itself rather than on a symptom.
    const runBackup = vi.fn(async () => ({ exitCode: 0, stdout: "", stderr: "" }));
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const snapshot = { schedule: { ...actualDefaultSchedule }, armedAtMs: 0, unreadable: true };
    const read = vi.fn(async () => snapshot);
    vi.doMock("@/lib/clawkeep", async () => {
      const actual = await vi.importActual<typeof import("@/lib/clawkeep")>("@/lib/clawkeep");
      return { ...actual, runBackup, readScheduleSnapshot: read };
    });
    const sched = await import("@/lib/clawkeep-scheduler");

    await sched.start();          // unreadable: arms a retry
    snapshot.schedule = SCHEDULE;
    snapshot.unreadable = false;
    await sched.refresh();        // a good read lands inside the retry window
    const readsSoFar = read.mock.calls.length;

    // Three retry windows, and deliberately short of 06:00: the scheduled
    // backup re-reads on its own `.finally(rearm)`, which would mask this.
    await vi.advanceTimersByTimeAsync(50 * 60_000);
    expect(read).toHaveBeenCalledTimes(readsSoFar);
    warn.mockRestore();
  });

  it("stops re-reading when the route saves inside the retry window", async () => {
    // The same, through the door the owner actually uses. `refresh(schedule)`
    // reads nothing at all, so a retry it left behind would re-read and re-arm
    // over the save that had just replaced it.
    const runBackup = vi.fn(async () => ({ exitCode: 0, stdout: "", stderr: "" }));
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const snapshot = { schedule: { ...actualDefaultSchedule }, armedAtMs: 0, unreadable: true };
    const read = vi.fn(async () => snapshot);
    vi.doMock("@/lib/clawkeep", async () => {
      const actual = await vi.importActual<typeof import("@/lib/clawkeep")>("@/lib/clawkeep");
      return { ...actual, runBackup, readScheduleSnapshot: read };
    });
    const sched = await import("@/lib/clawkeep-scheduler");

    await sched.start();          // unreadable: arms a retry
    await sched.refresh(SCHEDULE);
    const readsSoFar = read.mock.calls.length;

    await vi.advanceTimersByTimeAsync(50 * 60_000);
    expect(read).toHaveBeenCalledTimes(readsSoFar);
    expect(sched.nextRunAtMs()).toBeGreaterThan(Date.now());
    warn.mockRestore();
  });

  it("lets the newer read win when a save lands during one that is in flight", async () => {
    // `start()` and `rearm()` no longer clear synchronously before their
    // await — that is what stops an unreadable read disarming a live timer —
    // so two rearms can be in flight at once. Without the generation guard the
    // OLDER read arms last, and the box keeps backing up on the cadence the
    // owner has already replaced. Silent, and gone by the next reboot, so it
    // never reproduces on demand.
    const runBackup = vi.fn(async () => ({ exitCode: 0, stdout: "", stderr: "" }));
    let releaseSlowRead: (() => void) | null = null;
    const slowRead = new Promise<void>((resolve) => { releaseSlowRead = resolve; });
    const snapshot = { schedule: SCHEDULE, armedAtMs: Date.now(), unreadable: false };

    vi.doMock("@/lib/clawkeep", async () => {
      const actual = await vi.importActual<typeof import("@/lib/clawkeep")>("@/lib/clawkeep");
      return {
        ...actual,
        runBackup,
        readScheduleSnapshot: vi.fn(async () => { await slowRead; return snapshot; }),
      };
    });
    const sched = await import("@/lib/clawkeep-scheduler");

    // A boot read that has not answered yet...
    const booting = sched.start();
    // ...and the owner saves while it is still out.
    await sched.refresh({ ...SCHEDULE, enabled: false });
    expect(sched.nextRunAtMs()).toBe(0);

    // The stale read now answers with the schedule the save replaced.
    releaseSlowRead!();
    await booting;

    expect(sched.nextRunAtMs()).toBe(0);
    await vi.advanceTimersByTimeAsync(24 * 60 * 60_000);
    expect(runBackup).not.toHaveBeenCalled();
  });

  it("says so when an enabled schedule computes no next run at all", async () => {
    // The last silent path. `arm()` returns without a word when the schedule
    // is enabled and `computeNextRunMs()` answers 0 — which after the range
    // check is the weekly loop's 9-hop clock/DST guard, and anything handed
    // to `refresh()` that did not come through `sanitiseSchedule()`. That is
    // this card's symptom exactly: auto-backup on, no timer, nothing said.
    const runBackup = vi.fn(async () => ({ exitCode: 0, stdout: "", stderr: "" }));
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    mockClawkeep(runBackup, { schedule: SCHEDULE, armedAtMs: Date.now(), unreadable: false });

    const sched = await import("@/lib/clawkeep-scheduler");
    await sched.start();
    warn.mockClear();

    await sched.refresh({ ...SCHEDULE, timeOfDay: "99:99" });

    expect(sched.nextRunAtMs()).toBe(0);
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining("auto-backup is on but the schedule computes no next run"),
    );

    await vi.advanceTimersByTimeAsync(24 * 60 * 60_000);
    expect(runBackup).not.toHaveBeenCalled();
    warn.mockRestore();
  });

  it("says nothing when the scheduled backup actually ran", async () => {
    const runBackup = vi.fn(async () => ({ exitCode: 0, stdout: "uploaded", stderr: "" }));
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

    await armWith(runBackup);
    await vi.advanceTimersByTimeAsync(61 * 60_000);

    expect(runBackup).toHaveBeenCalledTimes(1);
    expect(warn).not.toHaveBeenCalled();
    warn.mockRestore();
  });
});

/**
 * TASK-1211: a box reported `schedule.enabled=false, nextRunAtMs=0` and
 * nothing ran after the account's quota error cleared.
 *
 * Two halves. A failed run — the account refusing credentials for quota
 * included — never switches auto-backup off: the scheduler re-arms the next
 * slot whatever the exit code. And a switch-off made WHILE the account refused
 * is a quota hold, which this module ends by itself the first time the account
 * issues credentials again.
 */
describe("the ClawKeep backup scheduler through a full account", () => {
  const SCHEDULE: ClawKeepSchedule = {
    enabled: true,
    frequency: "daily",
    timeOfDay: "06:00",
    weekday: 0,
    retentionKeepLast: 10,
  };
  const HELD = { schedule: { ...SCHEDULE, enabled: false }, armedAtMs: 1, unreadable: false, quotaHoldSinceMs: 1_000 };
  const MINUTE = 60_000;

  beforeEach(() => {
    vi.resetModules();
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-08-22T05:00:00"));
    vi.spyOn(console, "warn").mockImplementation(() => {});
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.doUnmock("@/lib/clawkeep");
    vi.restoreAllMocks();
  });

  function mockClawkeep(opts: {
    snapshot: unknown;
    runBackup?: ReturnType<typeof vi.fn>;
    release?: ReturnType<typeof vi.fn>;
  }) {
    const runBackup = opts.runBackup ?? vi.fn(async () => ({ exitCode: 0, stdout: "", stderr: "" }));
    const release = opts.release ?? vi.fn(async () => ({ outcome: "held" }));
    vi.doMock("@/lib/clawkeep", async () => {
      const actual = await vi.importActual<typeof import("@/lib/clawkeep")>("@/lib/clawkeep");
      return {
        ...actual,
        runBackup,
        readScheduleSnapshot: vi.fn(async () => opts.snapshot),
        releaseQuotaHoldIfCredentialsWork: release,
        // Reads state.json in the data dir — not the developer's, in a test.
        backupRefusalFor: vi.fn(async () => null),
      };
    });
    return { runBackup, release };
  }

  it("keeps auto-backup on through a run the account refuses for quota, and runs the next slot", async () => {
    // EXIT_QUOTA_FULL: the portal answered 402 to POST /credentials.
    const runBackup = vi.fn(async () => ({ exitCode: 2, stdout: "", stderr: "quota_full: Cloud backup quota reached." }));
    const snapshot = { schedule: SCHEDULE, armedAtMs: 1, unreadable: false, quotaHoldSinceMs: 0 };
    const { release } = mockClawkeep({ snapshot, runBackup });
    const sched = await import("@/lib/clawkeep-scheduler");
    await sched.start();

    await vi.advanceTimersByTimeAsync(61 * MINUTE);
    expect(runBackup).toHaveBeenCalledTimes(1);
    // Still armed — for tomorrow's slot, not disarmed.
    expect(sched.nextRunAtMs()).toBeGreaterThan(Date.now());

    // The counter is corrected overnight; the next slot is simply taken.
    runBackup.mockResolvedValue({ exitCode: 0, stdout: "", stderr: "" });
    await vi.advanceTimersByTimeAsync(24 * 60 * MINUTE);
    expect(runBackup).toHaveBeenCalledTimes(2);
    // Nothing was paused, so nothing needed releasing.
    expect(release).not.toHaveBeenCalled();
  });

  it("boots on a quota hold: arms no backup, looks at the account soon after boot and hourly after", async () => {
    const { runBackup, release } = mockClawkeep({ snapshot: HELD });
    const sched = await import("@/lib/clawkeep-scheduler");
    await sched.start();

    expect(sched.nextRunAtMs()).toBe(0);
    await vi.advanceTimersByTimeAsync(sched.QUOTA_HOLD_BOOT_PROBE_MS - MINUTE);
    expect(release).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(MINUTE);
    expect(release).toHaveBeenCalledTimes(1);

    // Still full: it asks again an hour later, and keeps asking.
    await vi.advanceTimersByTimeAsync(sched.QUOTA_HOLD_PROBE_MS);
    expect(release).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(sched.QUOTA_HOLD_PROBE_MS);
    expect(release).toHaveBeenCalledTimes(3);
    // A paused schedule backs nothing up while it is paused.
    expect(runBackup).not.toHaveBeenCalled();
  });

  it("switches auto-backup back on the first time the account issues credentials", async () => {
    const release = vi.fn()
      .mockResolvedValueOnce({ outcome: "held" })
      .mockResolvedValueOnce({ outcome: "released", schedule: SCHEDULE, armedAtMs: 1 });
    const { runBackup } = mockClawkeep({ snapshot: HELD, release });
    const sched = await import("@/lib/clawkeep-scheduler");
    await sched.start();

    await vi.advanceTimersByTimeAsync(sched.QUOTA_HOLD_BOOT_PROBE_MS + sched.QUOTA_HOLD_PROBE_MS);
    expect(release).toHaveBeenCalledTimes(2);
    expect(sched.nextRunAtMs()).toBeGreaterThan(Date.now());
    expect(console.warn).toHaveBeenCalledWith(expect.stringContaining("auto-backup is back on"));

    // The next slot backs the box up, and the probing stops.
    await vi.advanceTimersByTimeAsync(24 * 60 * MINUTE);
    expect(runBackup).toHaveBeenCalledTimes(1);
    expect(release).toHaveBeenCalledTimes(2);
  });

  it("keeps the hold when the look itself fails", async () => {
    const release = vi.fn(async () => { throw new Error("EIO"); });
    mockClawkeep({ snapshot: HELD, release });
    const sched = await import("@/lib/clawkeep-scheduler");
    await sched.start();

    await vi.advanceTimersByTimeAsync(sched.QUOTA_HOLD_BOOT_PROBE_MS + sched.QUOTA_HOLD_PROBE_MS);
    expect(release).toHaveBeenCalledTimes(2);
    expect(sched.nextRunAtMs()).toBe(0);
  });

  it("starts looking when a save pauses auto-backup for a full account, and not for a plain off", async () => {
    const snapshot = { schedule: SCHEDULE, armedAtMs: 1, unreadable: false, quotaHoldSinceMs: 0 };
    const { release } = mockClawkeep({ snapshot });
    const sched = await import("@/lib/clawkeep-scheduler");
    await sched.start();

    // Switched off with room in the account: off, and nothing asks again.
    await sched.refresh({ ...SCHEDULE, enabled: false }, 0);
    await vi.advanceTimersByTimeAsync(2 * sched.QUOTA_HOLD_PROBE_MS);
    expect(release).not.toHaveBeenCalled();

    // Switched off while the account refused credentials: a pause.
    await sched.refresh({ ...SCHEDULE, enabled: false }, Date.now());
    await vi.advanceTimersByTimeAsync(sched.QUOTA_HOLD_PROBE_MS);
    expect(release).toHaveBeenCalledTimes(1);
  });

  it("stops looking when the owner switches auto-backup back on by hand", async () => {
    const snapshot = { ...HELD };
    const { release } = mockClawkeep({ snapshot });
    const sched = await import("@/lib/clawkeep-scheduler");
    await sched.start();

    // What the route's write leaves on disk, and then hands to refresh().
    Object.assign(snapshot, { schedule: SCHEDULE, quotaHoldSinceMs: 0 });
    await sched.refresh(SCHEDULE, 0);
    await vi.advanceTimersByTimeAsync(2 * sched.QUOTA_HOLD_PROBE_MS);

    expect(release).not.toHaveBeenCalled();
    expect(sched.nextRunAtMs()).toBeGreaterThan(Date.now());
  });

  it("looks at once after a backup by hand succeeds, and only when a hold is known", async () => {
    const release = vi.fn(async () => ({ outcome: "released", schedule: SCHEDULE, armedAtMs: 1 }));
    mockClawkeep({ snapshot: HELD, release });
    const sched = await import("@/lib/clawkeep-scheduler");
    await sched.start();

    await sched.recheckQuotaHold();
    expect(release).toHaveBeenCalledTimes(1);
    expect(sched.nextRunAtMs()).toBeGreaterThan(Date.now());

    // Released: there is nothing left to look at.
    await sched.recheckQuotaHold();
    expect(release).toHaveBeenCalledTimes(1);
  });
});
