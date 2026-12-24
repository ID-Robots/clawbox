/**
 * The cloud budget notice end to end on a box with NO Telegram and NO desktop
 * (TASK-3655, src/lib/coding-machines-budget.ts + coding-agent-notify.ts).
 *
 * Only the Telegram send is faked; the notice, the config store, the
 * owner-notice ring and the notify module are the real ones. The warning used
 * to count as delivered once the desktop notice was on the ring, which keeps an
 * entry for 60 s and is acknowledged by no one: with nobody there the owner
 * never saw the month's warning, and the month was never tried again.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fs from "fs";
import os from "os";
import path from "path";
import { saveEnv } from "@/tests/helpers/env";

const telegram = vi.hoisted(() => ({ notifyOwnerTelegram: vi.fn(async (): Promise<boolean> => false) }));
vi.mock("@/lib/owner-telegram", async (importOriginal) => ({ ...(await importOriginal<typeof import("@/lib/owner-telegram")>()), ...telegram }));

const NOW = Date.parse("2026-12-10T00:00:00Z");
const MINUTE = 60_000;

let root: string;
let restore: () => void;
let lib: typeof import("@/lib/coding-machines-budget");
let kv: typeof import("@/lib/kv-store");

/** The notices on the owner-notice ring, as every open desktop would read them. */
function ring(): Record<string, unknown>[] {
  const raw = kv.kvGet("ui:pending-actions");
  return raw ? (JSON.parse(raw) as Record<string, unknown>[]) : [];
}

/** What a restart of the web server leaves: the files, not the process's memory. */
async function restart() {
  (globalThis as Record<symbol, Map<string, unknown> | undefined>)[Symbol.for("clawbox.process-store")]?.clear();
  vi.resetModules();
  lib = await import("@/lib/coding-machines-budget");
  kv = await import("@/lib/kv-store");
}

beforeEach(async () => {
  restore = saveEnv("CLAWBOX_ROOT");
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "clawbox-cloud-notice-")));
  fs.mkdirSync(path.join(root, "data"), { recursive: true });
  process.env.CLAWBOX_ROOT = root;
  telegram.notifyOwnerTelegram.mockReset();
  telegram.notifyOwnerTelegram.mockResolvedValue(false);
  vi.useFakeTimers({ toFake: ["Date"], now: NOW });
  await restart();
  // EUR 170 of EUR 200 this month.
  await lib.setCloudBudgetConfig({ capEur: 200, prices: { instanceHourEur: { "t3.large": 10 }, ebsGbMonthEur: 0 } });
  await lib.ledgerStarted({ instanceId: "i-0123456789abcdef0", machineId: "m-abcd1234", type: "t3.large", volumeGb: 0, at: Date.parse("2026-12-01T00:00:00Z") });
  await lib.ledgerStopped("i-0123456789abcdef0", Date.parse("2026-12-01T17:00:00Z"));
});

afterEach(() => {
  vi.useRealTimers();
  restore();
  fs.rmSync(root, { recursive: true, force: true });
});

describe("the cloud budget notice with no Telegram and no desktop", () => {
  it("tells nobody, puts nothing on the ring, and is still pending after 60 s and after a restart", async () => {
    expect(await lib.announceCloudBudgetIfDue()).toBe(false);
    expect(telegram.notifyOwnerTelegram).toHaveBeenCalledTimes(1);
    expect(ring()).toEqual([]);
    const pending = await lib.pendingCloudBudgetNotice();
    expect(pending).toMatchObject({ month: "2026-12", level: "warn", message: expect.stringContaining("EUR 170.00 of EUR 200.00") });
    vi.setSystemTime(NOW + 61_000);
    expect(await lib.pendingCloudBudgetNotice()).toEqual(pending);
    await restart();
    expect(await lib.pendingCloudBudgetNotice()).toEqual(pending);
    // The sweep after the restart finds it unshown and asks Telegram again; still nobody there.
    vi.setSystemTime(NOW + 31 * MINUTE);
    expect(await lib.announceCloudBudgetIfDue()).toBe(false);
    expect(telegram.notifyOwnerTelegram).toHaveBeenCalledTimes(2);
    expect(await lib.pendingCloudBudgetNotice()).toEqual(pending);
  });

  it("is shown once when the owner's desktop opens: repeated sweeps raise no second notice, the acknowledgement ends it", async () => {
    for (let i = 0; i < 5; i++) {
      expect(await lib.announceCloudBudgetIfDue(NOW + i * MINUTE)).toBe(false);
    }
    expect(telegram.notifyOwnerTelegram).toHaveBeenCalledTimes(1);
    const shown = await lib.pendingCloudBudgetNotice();
    expect(shown).not.toBeNull();
    // The desktop displayed it; its acknowledgement is what marks it.
    expect(await lib.acknowledgeCloudBudgetNotice(shown!.month, shown!.level, shown!.capEur)).toBe(true);
    expect(await lib.pendingCloudBudgetNotice()).toBeNull();
    vi.setSystemTime(NOW + 2 * 3_600_000);
    expect(await lib.announceCloudBudgetIfDue()).toBe(false);
    await restart();
    expect(await lib.announceCloudBudgetIfDue()).toBe(false);
    expect(await lib.pendingCloudBudgetNotice()).toBeNull();
    expect(telegram.notifyOwnerTelegram).toHaveBeenCalledTimes(1);
    expect(ring()).toEqual([]);
  });

  it("leaves nothing on the desktop when Telegram delivered it", async () => {
    telegram.notifyOwnerTelegram.mockResolvedValue(true);
    expect(await lib.announceCloudBudgetIfDue()).toBe(true);
    expect(await lib.pendingCloudBudgetNotice()).toBeNull();
    await restart();
    expect(await lib.pendingCloudBudgetNotice()).toBeNull();
    expect(ring()).toEqual([]);
  });
});
