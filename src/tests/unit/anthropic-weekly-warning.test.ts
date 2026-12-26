/**
 * One warning per account, model and week when a Claude account is close to a
 * weekly limit (TASK-2523). Real pool, real record file, real owner-notice
 * ring; only Anthropic's answer and the Telegram send are stand-ins.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fs from "fs";
import os from "os";
import path from "path";
import { saveEnv } from "@/tests/helpers/env";

vi.mock("os", async (importOriginal) => {
  const actual = await importOriginal<typeof import("os")>();
  return { ...actual, default: { ...actual, homedir: () => process.env.CLAWBOX_TEST_HOME ?? actual.homedir() }, homedir: () => process.env.CLAWBOX_TEST_HOME ?? actual.homedir() };
});

const telegram = vi.hoisted(() => ({ notifyOwnerTelegram: vi.fn<(message: string, tag: string) => Promise<boolean>>() }));
vi.mock("@/lib/owner-telegram", () => telegram);
const desktop = vi.hoisted(() => ({ pushPendingAction: vi.fn<(action: { message: string; action?: unknown }) => Promise<void>>() }));
vi.mock("@/lib/pending-actions", () => desktop);

const H = 3_600_000;
const WEEK = 7 * 24 * H;

let root = "";
let reset = 0;
let restoreEnv: () => void;
let pool: typeof import("@/lib/anthropic-accounts");
let warning: typeof import("@/lib/anthropic-weekly-warning");
let answers: Record<string, { week: number; reset?: number | null; fable?: number }> = {};
let fetched: ReturnType<typeof vi.fn>;

/** Load the modules as a web server that has just started does. */
async function start() {
  vi.resetModules();
  pool = await import("@/lib/anthropic-accounts");
  pool._resetAnthropicAccountsForTests();
  (await import("@/lib/project-secrets"))._resetSecretKeyCacheForTests();
  warning = await import("@/lib/anthropic-weekly-warning");
}

const connect = (label: string) => pool.addOAuthAccount({
  label, email: `${label.toLowerCase()}@example.com`, tokens: { access: `sk-ant-oat01-${label}`, refresh: "r", expires: Date.now() + 8 * H },
});

/** What Anthropic says about each account from now on, read into the pool; then one sweep. */
async function sweepAt(next: typeof answers) {
  answers = next;
  for (const account of await pool.readAccounts()) await pool.readAccountUsage(account.id);
  await warning.sweepWeeklyWarnings();
}

const notices = () => desktop.pushPendingAction.mock.calls.map(([entry]) => entry.message);

beforeEach(async () => {
  restoreEnv = saveEnv("CLAWBOX_ROOT", "SESSION_SECRET", "CLAWBOX_TEST_HOME");
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "clawbox-weekly-warning-")));
  fs.mkdirSync(path.join(root, "data"), { recursive: true });
  fs.mkdirSync(path.join(root, "home"), { recursive: true });
  fs.writeFileSync(path.join(root, "data", ".session-secret"), "7c".repeat(32), { mode: 0o600 });
  process.env.CLAWBOX_ROOT = root;
  process.env.CLAWBOX_TEST_HOME = path.join(root, "home");
  process.env.SESSION_SECRET = "ff".repeat(32);
  reset = Date.now() + 50 * H;
  answers = {};
  desktop.pushPendingAction.mockReset().mockResolvedValue(undefined);
  telegram.notifyOwnerTelegram.mockReset().mockResolvedValue(true);
  fetched = vi.fn(async (_url: string, init?: RequestInit) => {
    const label = String((init?.headers as Record<string, string>).Authorization).replace("Bearer sk-ant-oat01-", "");
    const a = answers[label];
    if (!a) return new Response("{}", { status: 403 });
    const at = a.reset === undefined ? reset : a.reset;
    const resets_at = at === null ? null : new Date(at).toISOString();
    return new Response(JSON.stringify({
      five_hour: null,
      seven_day: { utilization: a.week, resets_at },
      limits: [
        { kind: "weekly_all", group: "weekly", percent: a.week, resets_at, scope: null },
        ...(a.fable === undefined ? [] : [{ kind: "weekly_scoped", group: "weekly", percent: a.fable, resets_at, scope: { model: { id: null, display_name: "Fable" } } }]),
      ],
    }));
  });
  vi.stubGlobal("fetch", fetched);
  await start();
});

afterEach(() => {
  pool._resetAnthropicAccountsForTests();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  restoreEnv();
  fs.rmSync(root, { recursive: true, force: true });
});

describe("the weekly limit warning", () => {
  it("says nothing at 84 %, warns once at 86 %, and not again at 90 % the same week", async () => {
    await connect("Work");
    await sweepAt({ Work: { week: 84 } });
    expect(notices()).toEqual([]);
    expect(telegram.notifyOwnerTelegram).not.toHaveBeenCalled();

    await sweepAt({ Work: { week: 86 } });
    expect(notices()).toHaveLength(1);
    expect(notices()[0]).toMatch(/^Claude account "Work" has used 86% of its weekly limit for all models\. Resets: \S.*\d\d:\d\d.*model picker.*Settings → Providers\.$/);
    expect(desktop.pushPendingAction.mock.calls[0][0].action).toEqual({ open: "settings", section: "ai", focus: "anthropicAccounts" });
    expect(telegram.notifyOwnerTelegram.mock.calls.map(([message]) => message)).toEqual(notices());

    await sweepAt({ Work: { week: 90 } });
    // Anthropic's reset time is not the same to the millisecond every time.
    await sweepAt({ Work: { week: 91, reset: reset + 900 } });
    expect(notices()).toHaveLength(1);
    expect(telegram.notifyOwnerTelegram).toHaveBeenCalledTimes(1);
  });

  it("does not repeat it after the web server restarts", async () => {
    await connect("Work");
    await sweepAt({ Work: { week: 86 } });
    await start();
    await sweepAt({ Work: { week: 92 } });
    expect(notices()).toHaveLength(1);
  });

  it("warns once again when the reset moved to the next week", async () => {
    await connect("Work");
    await sweepAt({ Work: { week: 86 } });
    await sweepAt({ Work: { week: 86, reset: reset + WEEK } });
    await sweepAt({ Work: { week: 88, reset: reset + WEEK } });
    expect(notices()).toHaveLength(2);
  });

  it("warns about a model's own week by the model's name, and about each account on its own", async () => {
    await connect("Work");
    await connect("Home");
    await sweepAt({ Work: { week: 40, fable: 87 }, Home: { week: 89, fable: 10 } });
    await sweepAt({ Work: { week: 88, fable: 95 }, Home: { week: 90, fable: 10 } });
    expect(notices().map((m) => m.split(". ")[0])).toEqual([
      'Claude account "Work" has used 87% of its weekly limit for Fable',
      'Claude account "Home" has used 89% of its weekly limit for all models',
      'Claude account "Work" has used 88% of its weekly limit for all models',
    ]);
  });

  it("is the desktop's alone with no Telegram, or a failing one", async () => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    telegram.notifyOwnerTelegram.mockResolvedValue(false);
    await connect("Work");
    await sweepAt({ Work: { week: 86 } });
    expect(notices()).toHaveLength(1);
    expect(logged).not.toHaveBeenCalled();

    telegram.notifyOwnerTelegram.mockRejectedValue(new Error("offline"));
    await sweepAt({ Work: { week: 86, reset: reset + WEEK } });
    await sweepAt({ Work: { week: 87, reset: reset + WEEK } });
    expect(notices()).toHaveLength(2);
    logged.mockRestore();
  });

  it("tries again when the notice reached neither the desktop nor Telegram", async () => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    telegram.notifyOwnerTelegram.mockResolvedValue(false);
    desktop.pushPendingAction.mockRejectedValueOnce(new Error("disk full"));
    await connect("Work");
    await sweepAt({ Work: { week: 86 } });
    await sweepAt({ Work: { week: 86 } });
    await sweepAt({ Work: { week: 86 } });
    expect(desktop.pushPendingAction).toHaveBeenCalledTimes(2);
    logged.mockRestore();
  });

  it("asks Anthropic nothing itself, and sends nothing from an old reading or one with no reset time", async () => {
    await connect("Work");
    await sweepAt({ Work: { week: 95, reset: null } });
    expect(notices()).toEqual([]);

    answers = { Work: { week: 95 } };
    for (const account of await pool.readAccounts()) await pool.readAccountUsage(account.id);
    fetched.mockClear();
    vi.useFakeTimers({ now: Date.now() + 11 * 60_000, toFake: ["Date"] });
    await warning.sweepWeeklyWarnings();
    expect(notices()).toEqual([]);
    expect(fetched).not.toHaveBeenCalled();
  });

  it("goes by the account's own reset when an old-shape answer has a fuller Sonnet week", async () => {
    const at = (ms: number) => new Date(ms).toISOString();
    fetched.mockImplementation(async () => new Response(JSON.stringify({
      seven_day: { utilization: 86, resets_at: at(reset) },
      seven_day_sonnet: { utilization: 90, resets_at: at(reset + 30 * H) },
    })));
    await connect("Work");
    await sweepAt({});
    expect(notices()).toHaveLength(1);
    expect(notices()[0]).toContain("86%");
    const { sent } = JSON.parse(fs.readFileSync(path.join(root, "data", "anthropic-weekly-warnings.json"), "utf-8"));
    expect(sent).toMatchObject([{ model: null, weekResetsAt: reset }]);
  });

  it("goes by the account's own reset when another weekly meter is just as full", async () => {
    const at = (ms: number) => new Date(ms).toISOString();
    fetched.mockImplementation(async () => new Response(JSON.stringify({
      limits: [
        { kind: "weekly_other", group: "weekly", percent: 86, resets_at: at(reset + 30 * H), scope: null },
        { kind: "weekly_all", group: "weekly", percent: 86, resets_at: at(reset), scope: null },
      ],
    })));
    await connect("Work");
    await sweepAt({});
    const { sent } = JSON.parse(fs.readFileSync(path.join(root, "data", "anthropic-weekly-warnings.json"), "utf-8"));
    expect(sent).toMatchObject([{ model: null, weekResetsAt: reset }]);
  });

  it("is written in the box's language", async () => {
    fs.writeFileSync(path.join(root, "data", "config.json"), JSON.stringify({ "pref:ui_language": "de" }));
    await start();
    await connect("Work");
    await sweepAt({ Work: { week: 86 } });
    expect(notices()[0]).toMatch(/^Das Claude-Konto „Work“ hat 86 % seines Wochenlimits für alle Modelle verbraucht\./);
  });
});
