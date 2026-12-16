/**
 * Google Chrome as a NEW box's Agent Browser (TASK-3481, src/lib/browser-default.ts):
 * decided once per box; a box already set up keeps whatever it has; a new one
 * gets Chrome selected when it is there, installed detached when it is not,
 * and stays on ClawBox's Chromium with the reason recorded when that fails —
 * a failure before setup completes being tried again at setup completion.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  asBrowserDefaultRecord,
  settleDefaultBrowser,
  type BrowserDefaultDeps,
  type BrowserDefaultRecord,
  type ChromeInstallResult,
} from "@/lib/browser-default";
import * as browserDefault from "@/lib/browser-default";

const CHROME = { path: "/opt/google/chrome/chrome", version: "Google Chrome 159.0.8154.58" };

interface Box {
  known: boolean;
  setupComplete: boolean;
  record: unknown;
  chosen: boolean;
  chrome: typeof CHROME | null;
  profileMajor: number | null;
  archSupported: boolean;
  stepAvailable: boolean;
  /** What each install answers, in order; a success puts Chrome on the box. */
  installs: ChromeInstallResult[];
}

function fakeBox(over: Partial<Box> = {}) {
  const box: Box = {
    known: true,
    setupComplete: false,
    record: undefined,
    chosen: false,
    chrome: null,
    profileMajor: null,
    archSupported: true,
    stepAvailable: true,
    installs: [],
    ...over,
  };
  const records: BrowserDefaultRecord[] = [];
  const deps = {
    readState: vi.fn(async () => ({ known: box.known, setupComplete: box.setupComplete, record: box.record })),
    record: vi.fn(async (value: BrowserDefaultRecord) => {
      records.push(value);
      box.record = value;
    }),
    browserChosen: vi.fn(async () => box.chosen),
    findChrome: vi.fn(async () => box.chrome),
    profileMajor: vi.fn(async () => box.profileMajor),
    archSupported: vi.fn(() => box.archSupported),
    stepAvailable: vi.fn(() => box.stepAvailable),
    installChrome: vi.fn(async (): Promise<ChromeInstallResult> => {
      const next = box.installs.shift() ?? { ok: false, reason: "no answer scripted" };
      if (next.ok) box.chrome = CHROME;
      return next;
    }),
    select: vi.fn(async (_executable: string) => {}),
    restartBrowser: vi.fn(async () => {}),
    now: () => "2026-12-13T00:00:00.000Z",
  } satisfies BrowserDefaultDeps;
  return { box, deps, records, outcomes: () => records.map((r) => r.outcome) };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("a box already set up — an update brought this", () => {
  it("records kept and never installs or switches, whatever it has", async () => {
    for (const chrome of [null, CHROME]) {
      const { deps, outcomes } = fakeBox({ setupComplete: true, chrome });
      expect(await settleDefaultBrowser(deps, "boot")).toEqual({ install: null });
      expect(outcomes()).toEqual(["kept"]);
      expect(deps.select).not.toHaveBeenCalled();
      expect(deps.installChrome).not.toHaveBeenCalled();
      expect(deps.findChrome).not.toHaveBeenCalled();
    }
  });

  it("does nothing at all over a store it cannot read", async () => {
    const { deps, records } = fakeBox({ known: false, chrome: CHROME });
    await settleDefaultBrowser(deps, "boot");
    expect(records).toEqual([]);
    expect(deps.select).not.toHaveBeenCalled();
  });

  it("runs once per box: a settled record is the answer from then on", async () => {
    for (const outcome of ["selected", "kept", "failed", "no-build"]) {
      const { deps, records } = fakeBox({ record: { outcome, at: "x" }, chrome: CHROME });
      await settleDefaultBrowser(deps, "boot");
      await settleDefaultBrowser(deps, "setup-complete");
      expect(records, outcome).toEqual([]);
      expect(deps.select).not.toHaveBeenCalled();
      expect(deps.installChrome).not.toHaveBeenCalled();
    }
  });
});

describe("a new box (fresh install, factory reset)", () => {
  it("selects Google Chrome when the installer put it there, before anything starts the browser", async () => {
    const { deps, records } = fakeBox({ chrome: CHROME });
    expect(await settleDefaultBrowser(deps, "boot")).toEqual({ install: null });
    expect(deps.select).toHaveBeenCalledWith("/opt/google/chrome/chrome");
    expect(records).toEqual([{ outcome: "selected", executable: "/opt/google/chrome/chrome", at: "2026-12-13T00:00:00.000Z" }]);
    expect(deps.restartBrowser).toHaveBeenCalledTimes(1);
    expect(deps.installChrome).not.toHaveBeenCalled();
  });

  it("keeps a browser already named, or a profile of the owner's", async () => {
    const { deps, outcomes } = fakeBox({ chosen: true, chrome: CHROME });
    await settleDefaultBrowser(deps, "boot");
    expect(outcomes()).toEqual(["kept"]);
    expect(deps.select).not.toHaveBeenCalled();
  });

  it("never hands a profile a newer Chromium opened to an older Chrome", async () => {
    const { deps, records } = fakeBox({ chrome: CHROME, profileMajor: 160 });
    await settleDefaultBrowser(deps, "boot");
    expect(deps.select).not.toHaveBeenCalled();
    // Names the Chrome it left unselected: Settings keeps this reason with Chrome installed.
    expect(records[0]).toMatchObject({ outcome: "failed", reason: expect.stringContaining("Chromium 160, newer than this Google Chrome (159)"), executable: CHROME.path });
  });

  it("still selects Chrome when a restart of the running browser fails: it applies at the next start", async () => {
    const { deps, outcomes } = fakeBox({ chrome: CHROME });
    deps.restartBrowser.mockRejectedValueOnce(new Error("sudo refused"));
    vi.spyOn(console, "warn").mockImplementation(() => {});
    await settleDefaultBrowser(deps, "boot");
    expect(outcomes()).toEqual(["selected"]);
  });

  it("installs Chrome detached where it is missing, and selects it when it lands", async () => {
    const { deps, outcomes } = fakeBox({ installs: [{ ok: true }] });
    const { install } = await settleDefaultBrowser(deps, "boot");
    expect(install).not.toBeNull();
    expect(outcomes()).toEqual(["installing"]);
    await install;
    expect(outcomes()).toEqual(["installing", "selected"]);
    expect(deps.select).toHaveBeenCalledWith("/opt/google/chrome/chrome");
    expect(deps.restartBrowser).toHaveBeenCalledTimes(1);
  });

  it("no internet before setup (a reset box): pending, then tried again at setup completion", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const { box, deps, records, outcomes } = fakeBox({
      installs: [{ ok: false, reason: "could not download Google's package signing key; Google Chrome not installed" }, { ok: true }],
    });
    await (await settleDefaultBrowser(deps, "boot")).install;
    expect(outcomes()).toEqual(["installing", "pending"]);
    expect(records[1].reason).toContain("signing key");
    expect(deps.select).not.toHaveBeenCalled();

    box.setupComplete = true;
    await (await settleDefaultBrowser(deps, "setup-complete")).install;
    expect(outcomes()).toEqual(["installing", "pending", "installing", "selected"]);
    expect(deps.installChrome).toHaveBeenCalledTimes(2);
  });

  it("a pending box that reboots before setup tries again at boot", async () => {
    const { deps, outcomes } = fakeBox({ record: { outcome: "pending", reason: "x", at: "x" }, installs: [{ ok: true }] });
    await (await settleDefaultBrowser(deps, "boot")).install;
    expect(outcomes()).toEqual(["installing", "selected"]);
  });

  it("fails for good once setup is complete, and leaves the box on ClawBox's Chromium with the reason", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const { box, deps, records } = fakeBox({
      record: { outcome: "pending", at: "x" },
      installs: [{ ok: false, reason: "apt-get install google-chrome-stable failed; Google Chrome not installed" }],
    });
    box.setupComplete = true;
    await (await settleDefaultBrowser(deps, "setup-complete")).install;
    expect(records.at(-1)).toMatchObject({ outcome: "failed", reason: "apt-get install google-chrome-stable failed; Google Chrome not installed" });
    expect(deps.select).not.toHaveBeenCalled();
    // Settled: a later boot neither installs nor switches.
    await settleDefaultBrowser(deps, "boot");
    expect(deps.installChrome).toHaveBeenCalledTimes(1);
  });

  it("retries at once when setup completed while the boot attempt ran", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const { box, deps, outcomes } = fakeBox();
    deps.installChrome
      .mockImplementationOnce(async () => {
        box.setupComplete = true;
        return { ok: false, reason: "no network" };
      })
      .mockImplementationOnce(async () => {
        box.chrome = CHROME;
        return { ok: true };
      });
    const { install } = await settleDefaultBrowser(deps, "boot");
    // Setup completion meanwhile waits for the running install instead of starting a second.
    const after = (await settleDefaultBrowser(deps, "setup-complete")).install;
    await Promise.all([install, after]);
    expect(deps.installChrome).toHaveBeenCalledTimes(2);
    expect(outcomes()).toEqual(["installing", "selected"]);
  });

  it("keeps setup completion's retry when it arrives just as a failed attempt writes pending", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const { box, deps, outcomes } = fakeBox({ installs: [{ ok: false, reason: "no network" }, { ok: true }] });
    let completion: Promise<void> | null = null;
    const record = deps.record.getMockImplementation()!;
    deps.record.mockImplementation(async (value) => {
      // The attempt read setup as not complete; setup completes before its write lands.
      if (value.outcome === "pending" && !box.setupComplete) {
        box.setupComplete = true;
        completion = settleDefaultBrowser(deps, "setup-complete").then((r) => r.install ?? undefined);
      }
      return record(value);
    });
    await (await settleDefaultBrowser(deps, "boot")).install;
    await completion;
    expect(deps.installChrome).toHaveBeenCalledTimes(2);
    expect(outcomes()).toEqual(["installing", "pending", "installing", "selected"]);
  });

  it("retries once, one install at a time, when setup completion is asked twice during an attempt", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const { box, deps, outcomes } = fakeBox();
    let active = 0;
    let most = 0;
    deps.installChrome.mockImplementation(async () => {
      most = Math.max(most, ++active);
      await new Promise((r) => setTimeout(r, 5));
      active -= 1;
      return { ok: false, reason: "no network" };
    });
    const completions: Array<Promise<unknown>> = [];
    const record = deps.record.getMockImplementation()!;
    deps.record.mockImplementation(async (value) => {
      if (value.outcome === "pending" && !box.setupComplete) {
        box.setupComplete = true;
        for (let i = 0; i < 2; i++) completions.push(settleDefaultBrowser(deps, "setup-complete").then((r) => r.install));
      }
      return record(value);
    });
    await (await settleDefaultBrowser(deps, "boot")).install;
    await Promise.all(completions);
    expect(most).toBe(1);
    expect(deps.installChrome).toHaveBeenCalledTimes(2);
    expect(outcomes()).toEqual(["installing", "pending", "installing", "failed"]);
  });

  it("keeps a browser the owner picked while the install ran", async () => {
    const { box, deps, outcomes } = fakeBox();
    deps.installChrome.mockImplementationOnce(async () => {
      box.chosen = true;
      box.chrome = CHROME;
      return { ok: true };
    });
    await (await settleDefaultBrowser(deps, "boot")).install;
    expect(outcomes()).toEqual(["installing", "kept"]);
    expect(deps.select).not.toHaveBeenCalled();
  });

  it("keeps ClawBox's Chromium when the owner picked it in Settings while the install ran", async () => {
    // Settings records the pick (setup-api/browser/setup); the launch env file has no key for it.
    const owner = { outcome: "kept", at: "owner" };
    const { box, deps, outcomes } = fakeBox();
    deps.installChrome.mockImplementationOnce(async () => {
      box.record = owner;
      box.chrome = CHROME;
      return { ok: true };
    });
    await (await settleDefaultBrowser(deps, "boot")).install;
    expect(outcomes()).toEqual(["installing"]);
    expect(box.record).toEqual(owner);
    expect(deps.select).not.toHaveBeenCalled();
    expect(deps.restartBrowser).not.toHaveBeenCalled();
  });

  it("starts one install when two boots decide at once on a box without Chrome", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const { deps, outcomes } = fakeBox({ installs: [{ ok: false, reason: "no network" }] });
    const both = await Promise.all([settleDefaultBrowser(deps, "boot"), settleDefaultBrowser(deps, "boot")]);
    await Promise.all(both.map((b) => b.install));
    expect(deps.installChrome).toHaveBeenCalledTimes(1);
    expect(outcomes().filter((o) => o === "installing")).toHaveLength(1);
  });

  it("keeps a ClawBox Chromium pick saved between the job's check and its install record", async () => {
    // Settings saves under the job's lock; before it existed, a save took none.
    const settingsLock = (browserDefault as { withBrowserChoiceLock?: <T>(fn: () => Promise<T>) => Promise<T> }).withBrowserChoiceLock
      ?? (<T>(fn: () => Promise<T>) => fn());
    const owner = { outcome: "kept", at: "owner" };
    const { box, deps, outcomes } = fakeBox({ installs: [{ ok: true }] });
    let land!: () => void;
    const landed = new Promise<void>((r) => { land = r; });
    // The save is under way (its record lands once `landed` resolves) as the job starts.
    const save = settingsLock(async () => {
      await landed;
      box.record = owner;
    });
    const read = deps.readState.getMockImplementation()!;
    deps.readState.mockImplementation(async () => {
      const state = await read();
      // The job's second read is its check: the pick lands right after it.
      if (deps.readState.mock.calls.length === 2) land();
      return state;
    });
    setTimeout(land, 0);
    const { install } = await settleDefaultBrowser(deps, "boot");
    await Promise.all([save, install]);
    expect(box.record).toEqual(owner);
    expect(outcomes()).toEqual([]);
    expect(deps.installChrome).not.toHaveBeenCalled();
    expect(deps.select).not.toHaveBeenCalled();
    expect(deps.restartBrowser).not.toHaveBeenCalled();
  });

  it("re-checks for the owner's pick right before it writes: one saved while Chrome was looked at wins", async () => {
    const { box, deps, outcomes } = fakeBox({ chrome: CHROME });
    deps.findChrome.mockImplementationOnce(async () => {
      box.record = { outcome: "kept", at: "owner" };
      return CHROME;
    });
    await settleDefaultBrowser(deps, "boot");
    expect(outcomes()).toEqual([]);
    expect(deps.select).not.toHaveBeenCalled();
    expect(deps.restartBrowser).not.toHaveBeenCalled();

    // Chrome missing: the pick wins over the install the job was about to start.
    const missing = fakeBox({ installs: [{ ok: true }] });
    missing.deps.findChrome.mockImplementationOnce(async () => {
      missing.box.record = { outcome: "kept", at: "owner" };
      return null;
    });
    expect((await settleDefaultBrowser(missing.deps, "boot")).install).toBeNull();
    expect(missing.outcomes()).toEqual([]);
    expect(missing.deps.installChrome).not.toHaveBeenCalled();
  });

  it("writes nothing into a box factory-reset while its install ran", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const endings: Array<(box: Box) => Promise<ChromeInstallResult>> = [
      async () => ({ ok: false, reason: "apt-get update failed" }),
      async () => ({ ok: false, noBuild: true, reason: "Google publishes no Linux build" }),
      async (box) => { box.chrome = CHROME; return { ok: true }; },
      async () => { throw new Error("the root launcher went away"); },
    ];
    for (const end of endings) {
      const { box, deps, outcomes } = fakeBox({ setupComplete: true, record: { outcome: "pending", at: "x" } });
      deps.installChrome.mockImplementationOnce(async () => {
        // The reset wipes data/ (the record, setup_complete) before the box reboots.
        box.record = undefined;
        box.setupComplete = false;
        return end(box);
      });
      await (await settleDefaultBrowser(deps, "setup-complete")).install;
      expect(outcomes()).toEqual(["installing"]);
      expect(box.record).toBeUndefined();
      expect(deps.select).not.toHaveBeenCalled();
    }

    // Reset while the job looked at a browser already named: no "kept" lands either.
    const named = fakeBox({ record: { outcome: "pending", at: "x" } });
    named.deps.browserChosen.mockImplementationOnce(async () => {
      named.box.record = undefined;
      return true;
    });
    await settleDefaultBrowser(named.deps, "boot");
    expect(named.outcomes()).toEqual([]);
    expect(named.box.record).toBeUndefined();
  });

  it("says no-build where Google builds no Chrome, and never starts the step there", async () => {
    const { deps, outcomes } = fakeBox({ archSupported: false });
    await settleDefaultBrowser(deps, "boot");
    expect(outcomes()).toEqual(["no-build"]);
    expect(deps.installChrome).not.toHaveBeenCalled();

    const step = fakeBox({ installs: [{ ok: false, noBuild: true, reason: "Google publishes no Linux build" }] });
    await (await settleDefaultBrowser(step.deps, "boot")).install;
    expect(step.outcomes()).toEqual(["installing", "no-build"]);
  });

  it("says so on a PC whose install has no Chrome step", async () => {
    const { deps, records } = fakeBox({ stepAvailable: false });
    await settleDefaultBrowser(deps, "boot");
    expect(records).toEqual([expect.objectContaining({ outcome: "failed", reason: "This PC's ClawBox install cannot install Google Chrome." })]);
    expect(deps.installChrome).not.toHaveBeenCalled();
  });

  it("treats setup completion with no record yet as a new box", async () => {
    const { deps, outcomes } = fakeBox({ setupComplete: true, chrome: CHROME });
    await settleDefaultBrowser(deps, "setup-complete");
    expect(outcomes()).toEqual(["selected"]);
  });
});

describe("the record Settings reads", () => {
  it("takes only a record this job writes", () => {
    expect(asBrowserDefaultRecord({ outcome: "failed", reason: "why", at: "t" })).toEqual({ outcome: "failed", reason: "why", at: "t" });
    expect(asBrowserDefaultRecord({ outcome: "selected", executable: "/opt/google/chrome/chrome", at: "t" })?.executable).toBe("/opt/google/chrome/chrome");
    for (const junk of [null, "failed", [], { outcome: "maybe" }, { reason: "x" }]) expect(asBrowserDefaultRecord(junk)).toBeNull();
  });
});
