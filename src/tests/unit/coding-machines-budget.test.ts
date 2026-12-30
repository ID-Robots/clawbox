/**
 * The coding Machines' monthly cloud budget (src/lib/coding-machines-budget.ts, TASK-3655).
 *
 * The properties under test: running hours × the type's price plus the disk's
 * GB-months — the disk while stopped too, until terminated — split at a UTC
 * month boundary; a straight-line forecast; a type that lost its price is
 * counted at the dearest, never as free; a ledger that cannot be read is
 * `capped`; the ledger is 0600 and one entry per start; the owner is told once
 * a month at 80% — and the notice is kept until it was really shown (Telegram
 * confirmed it, or the owner's desktop displayed and acknowledged it).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fs from "fs";
import fsp from "fs/promises";
import os from "os";
import path from "path";
import { saveEnv } from "@/tests/helpers/env";
import type { CloudLedgerEntry, CloudPrices } from "@/lib/coding-machines-budget";

const notify = vi.hoisted(() => ({
  announceCloudBudget: vi.fn(async (): Promise<boolean | undefined> => undefined),
  buildCloudBudgetNotice: vi.fn((status: { level: string; month: string; spentEur: number }) => `${status.level} ${status.month} ${status.spentEur}`),
}));
vi.mock("@/lib/coding-agent-notify", () => notify);

const T = (iso: string) => Date.parse(iso);
const I0 = "i-0123456789abcdef0";
const I1 = "i-0123456789abcdef1";
const M = "m-abcd1234";
const PRICES: CloudPrices = { instanceHourEur: { "t3.large": 0.1, "m7i.xlarge": 0.25 }, ebsGbMonthEur: 0.09 };

function entry(over: Partial<CloudLedgerEntry>): CloudLedgerEntry {
  return { instanceId: I0, machineId: M, type: "t3.large", volumeGb: 30, startedAt: 0, stoppedAt: null, terminatedAt: null, ...over };
}

let root: string;
let restore: () => void;
let lib: typeof import("@/lib/coding-machines-budget");
const ledgerPath = () => path.join(root, "data", "coding-machines-ledger.json");

beforeEach(async () => {
  restore = saveEnv("CLAWBOX_ROOT");
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "clawbox-cloud-budget-")));
  fs.mkdirSync(path.join(root, "data"), { recursive: true });
  process.env.CLAWBOX_ROOT = root;
  notify.announceCloudBudget.mockReset();
  notify.announceCloudBudget.mockImplementation(async () => undefined);
  vi.resetModules();
  lib = await import("@/lib/coding-machines-budget");
});

afterEach(() => {
  restore();
  fs.rmSync(root, { recursive: true, force: true });
});

describe("the ledger's maths", () => {
  it("splits hours and disk at the month boundary, each month by its own length", () => {
    const ran = [entry({ startedAt: T("2026-11-30T20:00:00Z"), stoppedAt: T("2026-12-01T04:00:00Z"), terminatedAt: T("2026-12-01T04:00:00Z") })];
    const nov = lib.cloudMonthOf(T("2026-11-15T00:00:00Z"));
    const dec = lib.cloudMonthOf(T("2026-12-15T00:00:00Z"));
    expect(nov.month).toBe("2026-11");
    expect(dec.month).toBe("2026-12");
    const now = T("2026-12-20T00:00:00Z");
    // 4 h × 0.10 + 30 GB × 0.09 × 4 h / (30 × 24 h)
    expect(lib.cloudSpendEur(ran, PRICES, nov.start, nov.end, now)).toBeCloseTo(0.4 + 2.7 * (4 / 720), 9);
    // 4 h × 0.10 + 30 GB × 0.09 × 4 h / (31 × 24 h)
    expect(lib.cloudSpendEur(ran, PRICES, dec.start, dec.end, now)).toBeCloseTo(0.4 + 2.7 * (4 / 744), 9);
  });

  it("charges the disk while the instance is stopped, until it is terminated, and every start's hours", () => {
    const now = T("2026-12-03T00:00:00Z");
    const entries = [
      entry({ instanceId: I1, startedAt: T("2026-12-02T00:00:00Z"), stoppedAt: T("2026-12-02T06:00:00Z") }),
      entry({ instanceId: I1, startedAt: T("2026-12-02T10:00:00Z"), stoppedAt: T("2026-12-02T14:00:00Z") }),
    ];
    const dec = lib.cloudMonthOf(now);
    // 10 running hours; one 30 GB disk for the 24 h since the first start, stopped or not.
    expect(lib.cloudSpendEur(entries, PRICES, dec.start, dec.end, now)).toBeCloseTo(1.0 + 2.7 * (24 / 744), 9);
    // An entry still running counts up to now.
    const running = [entry({ startedAt: T("2026-12-02T22:00:00Z") })];
    expect(lib.cloudSpendEur(running, PRICES, dec.start, dec.end, now)).toBeCloseTo(0.2 + 2.7 * (2 / 744), 9);
  });

  it("counts a type with no price at the dearest one, never as free", () => {
    const now = T("2026-12-03T00:00:00Z");
    const dec = lib.cloudMonthOf(now);
    const ran = [entry({ type: "c7i.large", volumeGb: 0, startedAt: T("2026-12-02T00:00:00Z"), stoppedAt: T("2026-12-02T02:00:00Z") })];
    expect(lib.hourPriceFor(PRICES, "c7i.large")).toBe(0.25);
    expect(lib.cloudSpendEur(ran, PRICES, dec.start, dec.end, now)).toBeCloseTo(0.5, 9);
  });

  it("forecasts in a straight line to the month's end and sets the level", () => {
    const now = T("2026-12-11T00:00:00Z");
    // 100 h at 0.10 in the first ten days of a 31-day month, no disk.
    const entries = [entry({ volumeGb: 0, startedAt: T("2026-12-01T00:00:00Z"), stoppedAt: T("2026-12-05T04:00:00Z") })];
    const status = lib.cloudBudgetFrom(entries, PRICES, 200, now);
    expect(status).toEqual({ month: "2026-12", capEur: 200, spentEur: 10, leftEur: 190, forecastEur: 31, level: "ok" });
    expect(lib.cloudBudgetFrom(entries, PRICES, 12.5, now).level).toBe("warn");
    expect(lib.cloudBudgetFrom(entries, PRICES, 10, now)).toMatchObject({ level: "capped", leftEur: 0 });
    expect(lib.cloudBudgetFrom([], PRICES, 0, now).level).toBe("capped");
  });
});

describe("the ledger file and the config", () => {
  it("answers the defaults with no file, and capped when the file cannot be read", async () => {
    expect(await lib.cloudBudgetStatus(T("2026-12-10T00:00:00Z"))).toEqual({ month: "2026-12", capEur: 200, spentEur: 0, leftEur: 200, forecastEur: 0, level: "ok" });
    fs.writeFileSync(ledgerPath(), "{ not json");
    expect(await lib.cloudBudgetStatus(T("2026-12-10T00:00:00Z"))).toMatchObject({ level: "capped", unreadable: true, leftEur: 0 });
    await expect(lib.ledgerStopped(I0, Date.now())).rejects.toThrow();
    expect(fs.readFileSync(ledgerPath(), "utf8")).toBe("{ not json");
  });

  it("is unreadable when one entry fails its check, and is not written over", async () => {
    const bad = JSON.stringify({ version: 1, entries: [entry({ startedAt: T("2026-12-01T00:00:00Z") }), { ...entry({}), volumeGb: undefined }] });
    fs.writeFileSync(ledgerPath(), bad);
    await expect(lib.readCloudLedger()).rejects.toBeInstanceOf(lib.CloudLedgerUnreadable);
    expect(await lib.cloudBudgetStatus(T("2026-12-10T00:00:00Z"))).toMatchObject({ level: "capped", unreadable: true });
    await expect(lib.ledgerStopped(I0, T("2026-12-02T00:00:00Z"))).rejects.toThrow();
    expect(fs.readFileSync(ledgerPath(), "utf8")).toBe(bad);
  });

  it("is unreadable when an interval ends before it starts; one that ends as it starts is fine", async () => {
    const at = T("2026-12-02T10:00:00Z");
    for (const bad of [entry({ startedAt: at, stoppedAt: at - 3_600_000 }), entry({ startedAt: at, stoppedAt: at, terminatedAt: at - 1 })]) {
      fs.writeFileSync(ledgerPath(), JSON.stringify({ version: 1, entries: [bad] }));
      await expect(lib.readCloudLedger()).rejects.toBeInstanceOf(lib.CloudLedgerUnreadable);
    }
    fs.writeFileSync(ledgerPath(), JSON.stringify({ version: 1, entries: [entry({ startedAt: at, stoppedAt: at, terminatedAt: at })] }));
    expect(await lib.readCloudLedger()).toHaveLength(1);
  });

  it("reads an interval that stops after its instance was terminated as stopped at the termination: never hours it did not run, nor an unreadable ledger", async () => {
    const at = T("2026-12-02T10:00:00Z");
    fs.writeFileSync(ledgerPath(), JSON.stringify({ version: 1, entries: [entry({ startedAt: at, stoppedAt: at + 7_200_000, terminatedAt: at + 3_600_000 })] }));
    expect(await lib.readCloudLedger()).toEqual([expect.objectContaining({ stoppedAt: at + 3_600_000, terminatedAt: at + 3_600_000 })]);
    fs.writeFileSync(ledgerPath(), JSON.stringify({ version: 1, entries: [entry({ startedAt: at, stoppedAt: at + 3_600_000, terminatedAt: at + 7_200_000 }), entry({ startedAt: at, stoppedAt: at + 3_600_000, terminatedAt: at + 3_600_000 })] }));
    expect((await lib.readCloudLedger()).map((e) => e.stoppedAt)).toEqual([at + 3_600_000, at + 3_600_000]);
  });

  it("never writes a termination before the instance's own stop, whatever time a slower writer brings", async () => {
    const at = T("2026-12-02T10:00:00Z");
    await lib.ledgerStarted({ instanceId: I0, machineId: M, type: "t3.large", volumeGb: 30, at });
    // Stopped at 12:00 by one writer; another, whose look began at 11:00, terminates it.
    await lib.ledgerStopped(I0, at + 7_200_000);
    await lib.ledgerTerminated([I0], at + 3_600_000);
    const [row] = await lib.readCloudLedger();
    expect(row).toMatchObject({ stoppedAt: at + 7_200_000, terminatedAt: at + 7_200_000 });
  });

  it("answers a change saved once the rename is done: nothing after it can fail the write", async () => {
    const chmod = vi.spyOn(fsp, "chmod").mockImplementation(async (target) => {
      if (String(target) === ledgerPath()) throw Object.assign(new Error("EPERM"), { code: "EPERM" });
    });
    try {
      await lib.ledgerStarted({ instanceId: I0, machineId: M, type: "t3.large", volumeGb: 30, at: T("2026-12-02T00:00:00Z") });
    } finally {
      chmod.mockRestore();
    }
    expect(fs.statSync(ledgerPath()).mode & 0o777).toBe(0o600);
    expect(await lib.readCloudLedger()).toHaveLength(1);
  });

  it("over its limit drops only entries terminated before this month, and refuses a start when none can go", async () => {
    const now = T("2026-12-10T00:00:00Z");
    const old = (n: number) => entry({ instanceId: `i-${n.toString(16).padStart(17, "0")}`, startedAt: T("2026-11-01T00:00:00Z"), stoppedAt: T("2026-11-02T00:00:00Z"), terminatedAt: T("2026-11-02T00:00:00Z") });
    const live = (n: number) => entry({ instanceId: `i-${(0x10000 + n).toString(16).padStart(17, "0")}`, startedAt: T("2026-12-01T00:00:00Z") });
    const entries = [old(1), old(2), ...Array.from({ length: 4_999 }, (_, i) => live(i))];
    fs.writeFileSync(ledgerPath(), JSON.stringify({ version: 1, entries }));
    await lib.ledgerFreed(live(0).instanceId, now, now);
    const kept = await lib.readCloudLedger();
    // One old entry went (the oldest); every live one stayed.
    expect(kept).toHaveLength(5_000);
    expect(kept.some((e) => e.instanceId === old(1).instanceId)).toBe(false);
    expect(kept.filter((e) => e.terminatedAt === null)).toHaveLength(4_999);
    // 4,999 live + one more live start: full of entries that count — refused, nothing dropped.
    await lib.ledgerStarted({ instanceId: live(5_000).instanceId, machineId: M, type: "t3.large", volumeGb: 30, at: now });
    await expect(lib.ledgerStarted({ instanceId: live(5_001).instanceId, machineId: M, type: "t3.large", volumeGb: 30, at: now })).rejects.toThrow(/full/);
    expect((await lib.readCloudLedger()).filter((e) => e.terminatedAt === null)).toHaveLength(5_000);
  });

  it("writes one 0600 entry per start and closes it on stop and termination", async () => {
    const at = T("2026-12-02T00:00:00Z");
    await lib.ledgerStarted({ instanceId: I0, machineId: M, type: "t3.large", volumeGb: 30, hostKey: `ssh-ed25519 ${"A".repeat(68)}`, at });
    await lib.ledgerStarted({ instanceId: I0, machineId: M, type: "t3.large", volumeGb: 30, at: at + 1000 });
    expect(fs.statSync(ledgerPath()).mode & 0o777).toBe(0o600);
    let entries = await lib.readCloudLedger();
    expect(entries).toHaveLength(1);
    await lib.ledgerFreed(I0, at + 2 * 3_600_000);
    await lib.ledgerStopped(I0, at + 3 * 3_600_000);
    await lib.ledgerStarted({ instanceId: I0, machineId: M, type: "t3.large", volumeGb: 30, at: at + 5 * 3_600_000 });
    await lib.ledgerTerminated([I0], at + 6 * 3_600_000);
    entries = await lib.readCloudLedger();
    expect(entries).toEqual([
      expect.objectContaining({ startedAt: at, stoppedAt: at + 3 * 3_600_000, terminatedAt: at + 6 * 3_600_000, freedAt: at + 2 * 3_600_000 }),
      expect.objectContaining({ startedAt: at + 5 * 3_600_000, stoppedAt: at + 6 * 3_600_000, terminatedAt: at + 6 * 3_600_000 }),
    ]);
    // The pinned host key carries over to the instance's next start.
    expect(entries[1].hostKey).toBe(`ssh-ed25519 ${"A".repeat(68)}`);
    expect(lib.ledgerHostKey(entries, I0)).toBe(`ssh-ed25519 ${"A".repeat(68)}`);
    expect(lib.liveLedgerInstances(entries).size).toBe(0);
  });

  it("keeps the owner's cap and price table, and refuses what is not one", async () => {
    await expect(lib.setCloudBudgetConfig({ capEur: -1 })).rejects.toMatchObject({ field: "capEur" });
    await expect(lib.setCloudBudgetConfig({ prices: { instanceHourEur: { "T3 LARGE": 0.1 } } })).rejects.toMatchObject({ field: "prices.instanceHourEur" });
    await expect(lib.setCloudBudgetConfig({ prices: { instanceHourEur: { "t3.large": 0 } } })).rejects.toMatchObject({ field: "prices.instanceHourEur" });
    await expect(lib.setCloudBudgetConfig({})).rejects.toMatchObject({ field: "capEur" });
    expect(await lib.cloudPriceFor("t3.large")).toBe(lib.DEFAULT_CLOUD_PRICES.instanceHourEur["t3.large"]);
    const saved = await lib.setCloudBudgetConfig({ capEur: 50, prices: { instanceHourEur: { "m7i.xlarge": 0.25 }, ebsGbMonthEur: 0.1 } });
    expect(saved).toEqual({ capEur: 50, prices: { instanceHourEur: { "m7i.xlarge": 0.25 }, ebsGbMonthEur: 0.1 } });
    // Left out of the owner's table: never started.
    expect(await lib.cloudPriceFor("t3.large")).toBeNull();
    expect((await lib.cloudBudgetStatus()).capEur).toBe(50);
  });
});

describe("the 80% notice", () => {
  let n = 0;
  async function spend(hours: number, from: string) {
    const at = T(from);
    const instanceId = `i-0123456789abcde${(n++).toString(16).padStart(2, "0")}`;
    await lib.ledgerStarted({ instanceId, machineId: M, type: "t3.large", volumeGb: 0, at });
    await lib.ledgerStopped(instanceId, at + hours * 3_600_000);
  }

  it("tells the owner once a month, from 80% on", async () => {
    await lib.setCloudBudgetConfig({ capEur: 200, prices: { instanceHourEur: { "t3.large": 10 }, ebsGbMonthEur: 0 } });
    await spend(15, "2026-12-01T00:00:00Z");
    expect(await lib.announceCloudBudgetIfDue(T("2026-12-10T00:00:00Z"))).toBe(false);
    await spend(2, "2026-12-03T00:00:00Z");
    expect(await lib.announceCloudBudgetIfDue(T("2026-12-10T00:00:00Z"))).toBe(true);
    expect(notify.announceCloudBudget).toHaveBeenCalledTimes(1);
    expect(notify.announceCloudBudget).toHaveBeenCalledWith(expect.objectContaining({ month: "2026-12", spentEur: 170, level: "warn" }));
    // Again this month — at the cap, too — nothing more.
    expect(await lib.announceCloudBudgetIfDue(T("2026-12-11T00:00:00Z"))).toBe(false);
    await spend(5, "2026-12-05T00:00:00Z");
    expect(await lib.announceCloudBudgetIfDue(T("2026-12-12T00:00:00Z"))).toBe(false);
    expect(notify.announceCloudBudget).toHaveBeenCalledTimes(1);
    // A new month starts from zero, and is told again.
    await spend(17, "2027-01-02T00:00:00Z");
    expect(await lib.announceCloudBudgetIfDue(T("2027-01-05T00:00:00Z"))).toBe(true);
    expect(notify.announceCloudBudget).toHaveBeenCalledTimes(2);
  });

  it("says nothing at a cap of EUR 0 with nothing spent — the owner's off switch — and still warns once a cap is set again", async () => {
    await lib.setCloudBudgetConfig({ capEur: 0, prices: { instanceHourEur: { "t3.large": 10 }, ebsGbMonthEur: 0 } });
    expect(await lib.cloudBudgetStatus(T("2026-12-10T00:00:00Z"))).toMatchObject({ level: "capped", spentEur: 0 });
    expect(await lib.announceCloudBudgetIfDue(T("2026-12-10T00:00:00Z"))).toBe(false);
    expect(notify.announceCloudBudget).not.toHaveBeenCalled();
    // The cap is back, and the month is spent past 80% of it: told.
    await lib.setCloudBudgetConfig({ capEur: 200 });
    await spend(17, "2026-12-11T00:00:00Z");
    expect(await lib.announceCloudBudgetIfDue(T("2026-12-12T00:00:00Z"))).toBe(true);
    expect(notify.announceCloudBudget).toHaveBeenCalledTimes(1);
  });

  it("gives the month back when the notice reached no channel, and tries it again only 30 minutes later, whoever asks", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: T("2026-12-10T00:00:00Z") });
    try {
      await lib.setCloudBudgetConfig({ capEur: 200, prices: { instanceHourEur: { "t3.large": 10 }, ebsGbMonthEur: 0 } });
      await spend(17, "2026-12-01T00:00:00Z");
      notify.announceCloudBudget.mockResolvedValueOnce(false);
      // Failed now, from a sweep that began 10 minutes ago: the 30 minutes count from now.
      expect(await lib.announceCloudBudgetIfDue(T("2026-12-09T23:50:00Z"))).toBe(false);
      // An acquire or a release asks between sweeps, a sweep at its own time: no new try yet.
      vi.setSystemTime(T("2026-12-10T00:03:00Z"));
      expect(await lib.announceCloudBudgetIfDue()).toBe(false);
      expect(await lib.announceCloudBudgetIfDue(T("2026-12-10T00:29:00Z"))).toBe(false);
      expect(notify.announceCloudBudget).toHaveBeenCalledTimes(1);
      vi.setSystemTime(T("2026-12-10T00:30:00Z"));
      expect(await lib.announceCloudBudgetIfDue()).toBe(true);
      // Told: never again this month.
      vi.setSystemTime(T("2026-12-10T02:00:00Z"));
      expect(await lib.announceCloudBudgetIfDue()).toBe(false);
      expect(notify.announceCloudBudget).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("never gives a month back over a newer month's claim, nor claims an older month over it", async () => {
    await lib.setCloudBudgetConfig({ capEur: 200, prices: { instanceHourEur: { "t3.large": 10 }, ebsGbMonthEur: 0 } });
    await spend(17, "2026-12-01T00:00:00Z");
    await spend(17, "2027-01-02T00:00:00Z");
    // December's notice is still out when January's is told; then December's reached no channel.
    let december!: (delivered: boolean) => void;
    notify.announceCloudBudget.mockImplementationOnce(() => new Promise<boolean>((resolve) => { december = resolve; }));
    const late = lib.announceCloudBudgetIfDue(T("2026-12-20T00:00:00Z"));
    await vi.waitFor(() => expect(notify.announceCloudBudget).toHaveBeenCalledTimes(1));
    expect(await lib.announceCloudBudgetIfDue(T("2027-01-05T00:00:00Z"))).toBe(true);
    december(false);
    expect(await late).toBe(false);
    // January stays told, and a December check that comes late claims nothing over it.
    expect(await lib.announceCloudBudgetIfDue(T("2026-12-21T00:00:00Z"))).toBe(false);
    expect(await lib.announceCloudBudgetIfDue(T("2027-01-06T00:00:00Z"))).toBe(false);
    expect(notify.announceCloudBudget).toHaveBeenCalledTimes(2);
  });

  describe("kept until it was really shown", () => {
    const DEC10 = T("2026-12-10T00:00:00Z");
    /** EUR 170 of 200: past 80%. */
    async function pastEighty() {
      await lib.setCloudBudgetConfig({ capEur: 200, prices: { instanceHourEur: { "t3.large": 10 }, ebsGbMonthEur: 0 } });
      await spend(17, "2026-12-01T00:00:00Z");
    }
    /** What a restart of the web server leaves: the files, not the process's memory. */
    async function restart() {
      (globalThis as Record<symbol, Map<string, unknown> | undefined>)[Symbol.for("clawbox.process-store")]?.clear();
      vi.resetModules();
      lib = await import("@/lib/coding-machines-budget");
    }

    it("with no Telegram and no desktop is still pending after 60 s and after a restart", async () => {
      vi.useFakeTimers({ toFake: ["Date"], now: DEC10 });
      try {
        await pastEighty();
        // No bot: nothing went out. The desktop's ring entry no longer counts as telling.
        notify.announceCloudBudget.mockResolvedValue(false);
        expect(await lib.announceCloudBudgetIfDue()).toBe(false);
        const pending = { month: "2026-12", level: "warn", capEur: 200, message: "warn 2026-12 170" };
        expect(await lib.pendingCloudBudgetNotice()).toEqual(pending);
        // A minute is how long the ring kept it; the desktop was not open.
        vi.setSystemTime(DEC10 + 61_000);
        expect(await lib.pendingCloudBudgetNotice()).toEqual(pending);
        await restart();
        expect(await lib.pendingCloudBudgetNotice()).toEqual(pending);
        // After the restart the sweep finds it still due, and Telegram is tried again.
        vi.setSystemTime(DEC10 + 2 * 3_600_000);
        notify.announceCloudBudget.mockResolvedValue(true);
        expect(await lib.announceCloudBudgetIfDue()).toBe(true);
        expect(await lib.pendingCloudBudgetNotice()).toBeNull();
      } finally {
        vi.useRealTimers();
      }
    });

    it("is shown once: the desktop's acknowledgement is what marks it, and no sweep raises it again", async () => {
      await pastEighty();
      notify.announceCloudBudget.mockResolvedValue(false);
      // Sweeps, acquires and releases ask again and again: one notice, one Telegram try.
      for (let i = 0; i < 4; i++) expect(await lib.announceCloudBudgetIfDue(DEC10 + i * 60_000)).toBe(false);
      expect(notify.announceCloudBudget).toHaveBeenCalledTimes(1);
      expect(await lib.pendingCloudBudgetNotice(DEC10)).toEqual({ month: "2026-12", level: "warn", capEur: 200, message: "warn 2026-12 170" });
      // Seeing it is not enough; the acknowledgement of THIS notice is.
      expect(await lib.acknowledgeCloudBudgetNotice("2026-12", "capped", 200)).toBe(false);
      expect(await lib.acknowledgeCloudBudgetNotice("2026-11", "warn", 200)).toBe(false);
      expect(await lib.acknowledgeCloudBudgetNotice(undefined, "warn", 200)).toBe(false);
      // Written again for another cap since, that one was not what the desktop showed.
      expect(await lib.acknowledgeCloudBudgetNotice("2026-12", "warn", 180)).toBe(false);
      expect(await lib.acknowledgeCloudBudgetNotice("2026-12", "warn", undefined)).toBe(false);
      expect(await lib.pendingCloudBudgetNotice(DEC10)).not.toBeNull();
      expect(await lib.acknowledgeCloudBudgetNotice("2026-12", "warn", 200)).toBe(true);
      expect(await lib.pendingCloudBudgetNotice(DEC10)).toBeNull();
      // Asked again: nothing to show, nothing to acknowledge, nothing sent.
      expect(await lib.acknowledgeCloudBudgetNotice("2026-12", "warn", 200)).toBe(false);
      notify.announceCloudBudget.mockResolvedValue(true);
      expect(await lib.announceCloudBudgetIfDue(DEC10 + 3 * 3_600_000)).toBe(false);
      expect(await lib.announceCloudBudgetIfDue(DEC10 + 6 * 3_600_000)).toBe(false);
      expect(notify.announceCloudBudget).toHaveBeenCalledTimes(1);
      await restart();
      expect(await lib.announceCloudBudgetIfDue(DEC10 + 9 * 3_600_000)).toBe(false);
      expect(await lib.pendingCloudBudgetNotice(DEC10)).toBeNull();
      expect(notify.announceCloudBudget).toHaveBeenCalledTimes(1);
    });

    it("leaves nothing for the desktop once Telegram confirmed it", async () => {
      await pastEighty();
      notify.announceCloudBudget.mockResolvedValue(true);
      expect(await lib.announceCloudBudgetIfDue(DEC10)).toBe(true);
      expect(await lib.pendingCloudBudgetNotice(DEC10)).toBeNull();
      await restart();
      expect(await lib.pendingCloudBudgetNotice(DEC10)).toBeNull();
    });

    it("becomes the cap's notice while it is pending, and an acknowledgement of the earlier words changes nothing", async () => {
      await pastEighty();
      notify.announceCloudBudget.mockResolvedValue(false);
      await lib.announceCloudBudgetIfDue(DEC10);
      await spend(3, "2026-12-05T00:00:00Z");
      // Past the cap now, while nobody has seen the 80% one: one notice, now with the cap's words.
      expect(await lib.announceCloudBudgetIfDue(DEC10 + 31 * 60_000)).toBe(false);
      expect(await lib.pendingCloudBudgetNotice(DEC10)).toEqual({ month: "2026-12", level: "capped", capEur: 200, message: "capped 2026-12 200" });
      expect(await lib.acknowledgeCloudBudgetNotice("2026-12", "warn", 200)).toBe(false);
      expect(await lib.pendingCloudBudgetNotice(DEC10)).not.toBeNull();
      expect(await lib.acknowledgeCloudBudgetNotice("2026-12", "capped", 200)).toBe(true);
      expect(await lib.pendingCloudBudgetNotice(DEC10)).toBeNull();
    });

    it("does not say the cap is reached once corrected prices took the spending back under it", async () => {
      await pastEighty();
      await spend(3, "2026-12-05T00:00:00Z");
      notify.announceCloudBudget.mockResolvedValue(false);
      await lib.announceCloudBudgetIfDue(DEC10);
      expect(await lib.pendingCloudBudgetNotice(DEC10)).toMatchObject({ level: "capped" });
      // EUR 180 of 200 at the corrected price: machines start again, so the desktop is told that, no sweep needed.
      await lib.setCloudBudgetConfig({ prices: { instanceHourEur: { "t3.large": 9 }, ebsGbMonthEur: 0 } });
      expect(await lib.pendingCloudBudgetNotice(DEC10)).toEqual({ month: "2026-12", level: "warn", capEur: 200, message: "warn 2026-12 180" });
      expect(await lib.acknowledgeCloudBudgetNotice("2026-12", "capped", 200)).toBe(false);
      // Under 80% there is nothing to tell at all; past the cap again, it is the cap's.
      await lib.setCloudBudgetConfig({ prices: { instanceHourEur: { "t3.large": 5 }, ebsGbMonthEur: 0 } });
      expect(await lib.pendingCloudBudgetNotice(DEC10)).toBeNull();
      await lib.setCloudBudgetConfig({ prices: { instanceHourEur: { "t3.large": 10 }, ebsGbMonthEur: 0 } });
      expect(await lib.pendingCloudBudgetNotice(DEC10)).toMatchObject({ level: "capped" });
    });

    it("is handed out with the cap's words when the cap was reached since the last sweep", async () => {
      await pastEighty();
      notify.announceCloudBudget.mockResolvedValue(false);
      await lib.announceCloudBudgetIfDue(DEC10);
      expect(await lib.pendingCloudBudgetNotice(DEC10)).toMatchObject({ level: "warn" });
      await spend(3, "2026-12-05T00:00:00Z");
      // No sweep in between: the desktop must not be given, and finish, the 80% words now.
      expect(await lib.pendingCloudBudgetNotice(DEC10)).toEqual({ month: "2026-12", level: "capped", capEur: 200, message: "capped 2026-12 200" });
      expect(await lib.acknowledgeCloudBudgetNotice("2026-12", "warn", 200)).toBe(false);
      expect(await lib.acknowledgeCloudBudgetNotice("2026-12", "capped", 200)).toBe(true);
      expect(await lib.announceCloudBudgetIfDue(DEC10 + 60_000)).toBe(false);
      expect(await lib.pendingCloudBudgetNotice(DEC10)).toBeNull();
    });

    it("is not marked shown by a Telegram message that told another cap", async () => {
      await pastEighty();
      let sent!: (delivered: boolean) => void;
      notify.announceCloudBudget.mockImplementationOnce(() => new Promise<boolean>((resolve) => { sent = resolve; }));
      const first = lib.announceCloudBudgetIfDue(DEC10);
      await vi.waitFor(() => expect(notify.announceCloudBudget).toHaveBeenCalledTimes(1));
      // The cap is lowered while the message that says EUR 200 is out; 170 is still past 80% of 180.
      await lib.setCloudBudgetConfig({ capEur: 180 });
      expect(await lib.announceCloudBudgetIfDue(DEC10)).toBe(false);
      sent(true);
      expect(await first).toBe(true);
      // The owner read the notice of the old cap: the one for the cap in force is still to be shown.
      expect(await lib.pendingCloudBudgetNotice(DEC10)).toEqual({ month: "2026-12", level: "warn", capEur: 180, message: "warn 2026-12 170" });
      expect(await lib.acknowledgeCloudBudgetNotice("2026-12", "warn", 200)).toBe(false);
      expect(await lib.acknowledgeCloudBudgetNotice("2026-12", "warn", 180)).toBe(true);
      expect(await lib.pendingCloudBudgetNotice(DEC10)).toBeNull();
    });

    it("a sweep that read the cap before it changed does not write over the notice already shown for the new one", async () => {
      await pastEighty();
      notify.announceCloudBudget.mockResolvedValue(true);
      const read = fsp.readFile.bind(fsp);
      const spy = vi.spyOn(fsp, "readFile");
      // While the first sweep reads the ledger, the cap goes to 180 and that cap's notice is told.
      spy.mockImplementationOnce((async (...args: Parameters<typeof fsp.readFile>) => {
        await lib.setCloudBudgetConfig({ capEur: 180 });
        expect(await lib.announceCloudBudgetIfDue(DEC10)).toBe(true);
        return read(...args);
      }) as typeof fsp.readFile);
      try {
        expect(await lib.announceCloudBudgetIfDue(DEC10)).toBe(false);
      } finally {
        spy.mockRestore();
      }
      // Still told once for the cap in force.
      expect(await lib.announceCloudBudgetIfDue(DEC10 + 31 * 60_000)).toBe(false);
      expect(notify.announceCloudBudget).toHaveBeenCalledTimes(1);
      expect(await lib.pendingCloudBudgetNotice(DEC10)).toBeNull();
    });

    it("a sweep that read the prices before they changed does not write its level over the pending cap notice", async () => {
      vi.useFakeTimers({ toFake: ["Date"], now: DEC10 });
      const read = fsp.readFile.bind(fsp);
      const spy = vi.spyOn(fsp, "readFile");
      try {
        await pastEighty();
        notify.announceCloudBudget.mockResolvedValueOnce(false);
        expect(await lib.announceCloudBudgetIfDue()).toBe(false);
        // Telegram is back and due again. While that sweep reads the ledger, the price goes
        // to 12 (EUR 204 of 200) and the desktop is handed the cap's notice.
        vi.setSystemTime(DEC10 + 31 * 60_000);
        notify.announceCloudBudget.mockResolvedValue(true);
        const capped = { month: "2026-12", level: "capped", capEur: 200, message: "capped 2026-12 204" };
        spy.mockImplementationOnce((async (...args: Parameters<typeof fsp.readFile>) => {
          await lib.setCloudBudgetConfig({ prices: { instanceHourEur: { "t3.large": 12 }, ebsGbMonthEur: 0 } });
          expect(await lib.pendingCloudBudgetNotice()).toEqual(capped);
          return read(...args);
        }) as typeof fsp.readFile);
        // The old figures are not sent, and the cap's notice is still to be shown.
        expect(await lib.announceCloudBudgetIfDue()).toBe(false);
        expect(notify.announceCloudBudget).toHaveBeenCalledTimes(1);
        expect(await lib.pendingCloudBudgetNotice()).toEqual(capped);
      } finally {
        spy.mockRestore();
        vi.useRealTimers();
      }
    });

    it("an acknowledgement of the 80% words after the cap was reached leaves the cap's notice pending, with no sweep in between", async () => {
      await pastEighty();
      notify.announceCloudBudget.mockResolvedValue(false);
      await lib.announceCloudBudgetIfDue(DEC10);
      expect(await lib.pendingCloudBudgetNotice(DEC10)).toMatchObject({ level: "warn" });
      await spend(3, "2026-12-05T00:00:00Z");
      expect(await lib.acknowledgeCloudBudgetNotice("2026-12", "warn", 200, DEC10)).toBe(false);
      expect(await lib.pendingCloudBudgetNotice(DEC10)).toMatchObject({ level: "capped" });
      expect(await lib.acknowledgeCloudBudgetNotice("2026-12", "capped", 200, DEC10)).toBe(true);
      expect(await lib.pendingCloudBudgetNotice(DEC10)).toBeNull();
    });

    it("starts clean in a new month and with a changed cap", async () => {
      await pastEighty();
      notify.announceCloudBudget.mockResolvedValue(false);
      await lib.announceCloudBudgetIfDue(DEC10);
      expect(await lib.pendingCloudBudgetNotice(DEC10)).not.toBeNull();
      // A cap changed: the notice of the old one is not the owner's to see any more.
      await lib.setCloudBudgetConfig({ capEur: 1000 });
      expect(await lib.pendingCloudBudgetNotice(DEC10)).toBeNull();
      // 80% of the new cap is a new notice, though the month is the same.
      await spend(70, "2026-12-02T00:00:00Z");
      expect(await lib.announceCloudBudgetIfDue(DEC10 + 31 * 60_000)).toBe(false);
      expect(await lib.pendingCloudBudgetNotice(DEC10)).toEqual({ month: "2026-12", level: "warn", capEur: 1000, message: "warn 2026-12 870" });
      // A new month: December's was never seen and is gone; January's has its own.
      expect(await lib.pendingCloudBudgetNotice(T("2027-01-02T00:00:00Z"))).toBeNull();
      await spend(80, "2027-01-01T00:00:00Z");
      expect(await lib.announceCloudBudgetIfDue(T("2027-01-05T00:00:00Z"))).toBe(false);
      expect(await lib.pendingCloudBudgetNotice(T("2027-01-05T00:00:00Z"))).toEqual({ month: "2027-01", level: "warn", capEur: 1000, message: "warn 2027-01 800" });
      expect(await lib.acknowledgeCloudBudgetNotice("2026-12", "warn", 200)).toBe(false);
      expect(await lib.pendingCloudBudgetNotice(T("2027-01-05T00:00:00Z"))).not.toBeNull();
    });

    it("is never written for a spent-nothing cap of EUR 0, nor kept over a notice it cannot read", async () => {
      await lib.setCloudBudgetConfig({ capEur: 0, prices: { instanceHourEur: { "t3.large": 10 }, ebsGbMonthEur: 0 } });
      expect(await lib.announceCloudBudgetIfDue(DEC10)).toBe(false);
      expect(await lib.pendingCloudBudgetNotice(DEC10)).toBeNull();
      expect(notify.announceCloudBudget).not.toHaveBeenCalled();
      // Whatever else sits under the key is no notice: the due one is written over it.
      const configPath = path.join(root, "data", "config.json");
      fs.writeFileSync(configPath, JSON.stringify({ ...JSON.parse(fs.readFileSync(configPath, "utf8")), coding_machines_cloud_notice: { month: "2026-12" } }));
      await lib.setCloudBudgetConfig({ capEur: 200 });
      await spend(17, "2026-12-01T00:00:00Z");
      notify.announceCloudBudget.mockResolvedValue(false);
      expect(await lib.announceCloudBudgetIfDue(DEC10)).toBe(false);
      expect(await lib.pendingCloudBudgetNotice(DEC10)).toEqual({ month: "2026-12", level: "warn", capEur: 200, message: "warn 2026-12 170" });
    });
  });
});
