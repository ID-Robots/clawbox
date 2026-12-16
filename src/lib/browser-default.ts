/**
 * Google Chrome as a NEW box's Agent Browser (TASK-3481).
 *
 * Which browser the box's screen and the assistant share is the launch env
 * file's CLAWBOX_BROWSER_EXECUTABLE (src/lib/desktop-browser-config.ts), and
 * the key absent is ClawBox's own Chromium — so "never chose" and "chose
 * ClawBox's Chromium" look the same, and a box cannot be asked which it was.
 * This job therefore decides ONCE per box and records what it decided under
 * {@link BROWSER_DEFAULT_KEY} in data/config.json, which a factory reset wipes:
 * a reset box is a new box again.
 *
 * - A box already set up when this first runs — an update brought it — records
 *   "kept": Chrome is neither installed nor selected, whatever it has.
 * - A new box (setup not complete) whose browser is already named, in the file
 *   or the environment, or whose profile is one of the owner's, records "kept"
 *   too. So does a browser the owner picks in Settings while this runs —
 *   ClawBox's Chromium included — and the job checks for one right before it
 *   writes.
 * - Otherwise Google Chrome becomes the browser — ClawBox's own profile, CDP
 *   port and start page unchanged — when it is on the box, as the full install
 *   puts it there. Where it is not, install.sh's own `google_chrome_install`
 *   step is started through the root launcher, DETACHED: setup never waits for
 *   it. Chrome is selected when it lands; when it does not, the box stays on
 *   ClawBox's Chromium and the reason is recorded for Settings → Agent browser.
 *   A failure before setup is complete is not final (a factory-reset box is in
 *   AP mode, with no internet): setup completion tries again.
 *
 * Run by the boot hook (src/instrumentation.ts), awaited there before the
 * shared-browser keeper first starts the browser, and by setup completion
 * (src/app/setup-api/setup/complete/route.ts). Only on the device's own
 * account, like the keeper. SERVER ONLY.
 */
import { execFile } from "child_process";
import fs from "fs/promises";
import { promisify } from "util";
import path from "./runtime-path";
import { brandedGoogleChrome, googleChromeArchSupported } from "./browser-choices";
import { writeBrowserChoice } from "./browser-setup";
import { CLAWBOX_ACCOUNT_HOME } from "./coding-git-factory-identity";
import { get as configGet, getKnownMany, set as configSet } from "./config-store";
import {
  BROWSER_UNIT,
  EXECUTABLE_KEY,
  browserEnvFile,
  defaultProfileDir,
  environmentLocks,
  parseBrowserEnv,
  readDesktopBrowserConfig,
} from "./desktop-browser-config";
import { readRootStepJournalTail } from "./root-step-journal";
import { rootStepImplementedHere, startRootStep } from "./root-step-runner";
import { chromiumMajor } from "./shared-browser";
import { startBrowserUnit } from "./shared-browser-runtime";

const exec = promisify(execFile);

export const BROWSER_DEFAULT_KEY = "browser_default_choice";

const CHROME_STEP = "google_chrome_install";
/** A detached install has time: the Install button's own wait is ten minutes. */
const INSTALL_TIMEOUT_MS = 30 * 60_000;

export type BrowserDefaultOutcome =
  /** Google Chrome is the browser (`executable`). */
  | "selected"
  /** A box set up before this, or a browser already chosen: nothing changed. */
  | "kept"
  /** Google builds no Chrome for this box. */
  | "no-build"
  /** The box stays on ClawBox's Chromium; `reason` says why. */
  | "failed"
  /** The install could not be done before setup finished; setup completion tries again. */
  | "pending"
  /** The install step is running. */
  | "installing";

export interface BrowserDefaultRecord {
  outcome: BrowserDefaultOutcome;
  /** The install step's own words, for "failed" and "pending". */
  reason?: string;
  /** "selected": the Chrome selected; "failed": a Chrome that is here but was not. */
  executable?: string;
  at: string;
}

const OUTCOMES: readonly BrowserDefaultOutcome[] = ["selected", "kept", "no-build", "failed", "pending", "installing"];
/** Decided for good: nothing runs again on this box. */
const SETTLED: ReadonlySet<BrowserDefaultOutcome> = new Set(["selected", "kept", "no-build", "failed"]);

export function asBrowserDefaultRecord(raw: unknown): BrowserDefaultRecord | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  if (!OUTCOMES.includes(r.outcome as BrowserDefaultOutcome)) return null;
  return {
    outcome: r.outcome as BrowserDefaultOutcome,
    ...(typeof r.reason === "string" ? { reason: r.reason } : {}),
    ...(typeof r.executable === "string" ? { executable: r.executable } : {}),
    at: typeof r.at === "string" ? r.at : "",
  };
}

/** What Settings → Agent browser shows beside the Chrome row. */
export async function readBrowserDefaultRecord(): Promise<BrowserDefaultRecord | null> {
  return asBrowserDefaultRecord(await configGet(BROWSER_DEFAULT_KEY));
}

/**
 * Settings saved the owner's browser — ClawBox's Chromium too, which the launch
 * env file says only by leaving its key out — so this job never picks over it:
 * recorded as "kept" unless the job already decided for good.
 */
export async function recordOwnerBrowserChoice(at = new Date().toISOString()): Promise<void> {
  const stored = await readBrowserDefaultRecord();
  if (stored && SETTLED.has(stored.outcome)) return;
  await configSet(BROWSER_DEFAULT_KEY, { outcome: "kept", at });
}

/** The store still holds the record this job last saw: no owner's pick has replaced it since. */
function stillHolds(state: { known: boolean; record: unknown }, expected: BrowserDefaultRecord | null): boolean {
  if (!state.known) return false;
  const stored = asBrowserDefaultRecord(state.record);
  return stored?.outcome === expected?.outcome && stored?.at === expected?.at;
}

export type ChromeInstallResult = { ok: true } | { ok: false; noBuild?: boolean; reason: string };

export interface BrowserDefaultDeps {
  /** setup_complete and the record, from ONE read; `known` false when the store could not be read. */
  readState(): Promise<{ known: boolean; setupComplete: boolean; record: unknown }>;
  record(value: BrowserDefaultRecord): Promise<void>;
  /** A browser named in the launch env file or the environment, or a profile of the owner's. */
  browserChosen(): Promise<boolean>;
  /** Branded Google Chrome on this box, or null. */
  findChrome(): Promise<{ path: string; version: string } | null>;
  /** The Chromium major that last opened ClawBox's own profile; null for a profile not made yet. */
  profileMajor(): Promise<number | null>;
  archSupported(): boolean;
  /** False on an x86 PC whose install has no Chrome step. */
  stepAvailable(): boolean;
  installChrome(): Promise<ChromeInstallResult>;
  select(executable: string): Promise<void>;
  /** ClawBox's own browser, restarted only when its unit runs one, so the pick applies now. */
  restartBrowser(): Promise<void>;
  now(): string;
}

export type BrowserDefaultTrigger = "boot" | "setup-complete";

// One install at a time for every copy of this module the server loads (Next
// can give the boot hook and a route bundle their own module instances).
const RUNNING_KEY = Symbol.for("clawbox.browserDefault.running");
/** Setup completion's decision again, queued behind a running install. */
const AGAIN_KEY = Symbol.for("clawbox.browserDefault.again");
const slot = globalThis as unknown as Record<symbol, Promise<void> | undefined>;

const LOCK_KEY = Symbol.for("clawbox.browserDefault.choiceLock");
const lock = globalThis as unknown as Record<symbol, Promise<unknown> | undefined>;

/**
 * One at a time, for every copy of this module: the owner's pick in Settings
 * (record and launch env file) and this job's check of the record through each
 * write it makes — so a pick never lands between the two. Never held across an
 * install or a browser restart.
 */
export function withBrowserChoiceLock<T>(fn: () => Promise<T>): Promise<T> {
  const run = (lock[LOCK_KEY] ?? Promise.resolve()).then(fn);
  lock[LOCK_KEY] = run.catch(() => {});
  return run;
}

/**
 * Decide, and select Chrome when it is here. Answers the detached install it
 * started (or one already running), which never rejects; callers do not wait
 * for it.
 */
export async function settleDefaultBrowser(
  deps: BrowserDefaultDeps,
  trigger: BrowserDefaultTrigger,
): Promise<{ install: Promise<void> | null }> {
  const running = slot[RUNNING_KEY];
  if (running) {
    if (trigger !== "setup-complete") return { install: running };
    // Setup completion is the retry a failed attempt waits for, and the one
    // running may already have read setup as not complete: decide again once
    // it has ended (nothing runs where it settled the box). Once: a second
    // completion meanwhile waits for the same.
    const queued = slot[AGAIN_KEY];
    if (queued) return { install: queued };
    const again: Promise<void> = running
      .then(() => settleDefaultBrowser(deps, trigger))
      .then(({ install }) => install ?? undefined)
      .catch((err) => {
        console.error("[browser] Could not settle the default browser:", err instanceof Error ? err.message : err);
      })
      .finally(() => {
        if (slot[AGAIN_KEY] === again) slot[AGAIN_KEY] = undefined;
      });
    slot[AGAIN_KEY] = again;
    return { install: again };
  }
  // Claimed before the first await: a call meanwhile joins this one, and the
  // slot is free again once it has decided (or its install has ended).
  const decided = decide(deps, trigger);
  const claim: Promise<void> = decided
    .then(({ install }) => install ?? undefined, () => undefined)
    .finally(() => {
      if (slot[RUNNING_KEY] === claim) slot[RUNNING_KEY] = undefined;
    });
  slot[RUNNING_KEY] = claim;
  return decided;
}

async function decide(deps: BrowserDefaultDeps, trigger: BrowserDefaultTrigger): Promise<{ install: Promise<void> | null }> {
  const selected: { path?: string } = {};
  // The record read through the job's write: an owner's pick lands before or after, never between.
  const installing = await withBrowserChoiceLock(async (): Promise<{ record: BrowserDefaultRecord; setUp: boolean } | null> => {
    const state = await deps.readState();
    // A store that cannot be read could be any box's: never decided over.
    if (!state.known) return null;
    const stored = asBrowserDefaultRecord(state.record);
    if (stored && SETTLED.has(stored.outcome)) return null;
    // First seen on a box already set up: an update, never a new box.
    if (!stored && state.setupComplete && trigger === "boot") {
      await deps.record({ outcome: "kept", at: deps.now() });
      return null;
    }
    if (await chooseNow(deps, stored, selected)) return null;
    if (!deps.archSupported()) {
      await deps.record({ outcome: "no-build", at: deps.now() });
      return null;
    }
    if (!deps.stepAvailable()) {
      await deps.record({ outcome: "failed", reason: "This PC's ClawBox install cannot install Google Chrome.", at: deps.now() });
      return null;
    }
    const record: BrowserDefaultRecord = { outcome: "installing", at: deps.now() };
    await deps.record(record);
    return { record, setUp: state.setupComplete };
  });
  if (selected.path) await restartOnChrome(deps, selected.path);
  if (!installing) return { install: null };
  return { install: installAndSelect(deps, installing.setUp, installing.record) };
}

/**
 * "kept" when the owner chose, Chrome selected when it is here; false when
 * neither. `expected`: the record this job last saw — another in its place is
 * the owner's pick, and theirs. Run under {@link withBrowserChoiceLock};
 * `selected.path` is the Chrome just selected, for the caller to restart the
 * browser on once the lock is released.
 */
async function chooseNow(deps: BrowserDefaultDeps, expected: BrowserDefaultRecord | null, selected: { path?: string }): Promise<boolean> {
  const chosen = await deps.browserChosen();
  const chrome = chosen ? null : await deps.findChrome();
  const profile = chrome ? await deps.profileMajor() : null;
  // Right before any write, here or the caller's: a pick saved while the box
  // was looked at wins.
  if (!stillHolds(await deps.readState(), expected)) return true;
  if (chosen) {
    await deps.record({ outcome: "kept", at: deps.now() });
    return true;
  }
  if (!chrome) return false;
  // A profile a newer Chromium already opened is not handed to an older
  // Chrome — the shape the profile migration (shared-browser.ts) refuses too.
  const major = chromiumMajor(chrome.version);
  if (profile !== null && major !== null && profile > major) {
    await deps.record({
      outcome: "failed",
      reason: `ClawBox's browser profile was last opened by Chromium ${profile}, newer than this Google Chrome (${major}).`,
      // The Chrome that is here and was not selected: Settings keeps this reason
      // once Chrome is installed, unlike an install's (setup-api/browser/setup).
      executable: chrome.path,
      at: deps.now(),
    });
    return true;
  }
  await deps.select(chrome.path);
  await deps.record({ outcome: "selected", executable: chrome.path, at: deps.now() });
  selected.path = chrome.path;
  return true;
}

async function restartOnChrome(deps: BrowserDefaultDeps, chrome: string): Promise<void> {
  try {
    await deps.restartBrowser();
  } catch (err) {
    console.warn("[browser] Google Chrome is selected; it takes over at the browser's next start:", err instanceof Error ? err.message : err);
  }
  console.log(`[browser] Google Chrome is this box's browser: ${chrome}`);
}

async function installAndSelect(deps: BrowserDefaultDeps, setUpAtStart: boolean, installing: BrowserDefaultRecord): Promise<void> {
  let setUp = setUpAtStart;
  try {
    for (;;) {
      const result = await deps.installChrome();
      const selected: { path?: string } = {};
      // Under the lock from the check through the write; true: try again.
      const again = await withBrowserChoiceLock(async () => {
        // A browser the owner picked while the step ran is theirs.
        if (await chooseNow(deps, installing, selected)) return false;
        // A factory reset since wiped the record this attempt wrote: a new box
        // again, which this attempt has no say in.
        const now = await deps.readState();
        if (!stillHolds(now, installing)) return false;
        if (!result.ok && result.noBuild) {
          await deps.record({ outcome: "no-build", at: deps.now() });
          return false;
        }
        const reason = result.ok ? "The install finished, but Google Chrome is not on this box." : result.reason;
        // Setup may have completed while this attempt ran: that is the retry.
        if (!setUp && now.setupComplete) {
          setUp = true;
          return true;
        }
        await deps.record({ outcome: setUp ? "failed" : "pending", reason, at: deps.now() });
        console.warn(`[browser] Google Chrome was not installed${setUp ? "" : " (tried again when setup completes)"}: ${reason}`);
        return false;
      });
      if (selected.path) await restartOnChrome(deps, selected.path);
      if (!again) return;
    }
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    console.warn("[browser] The Google Chrome default did not finish:", reason);
    await withBrowserChoiceLock(() => deps.readState()
      .then((now) => (stillHolds(now, installing) ? deps.record({ outcome: setUp ? "failed" : "pending", reason, at: deps.now() }) : undefined)))
      .catch(() => {});
  }
}

// ─── This box ────────────────────────────────────────────────────────────────

async function installChromeStep(): Promise<ChromeInstallResult> {
  const startedAt = Date.now();
  const journal = () => readRootStepJournalTail(CHROME_STEP, { sinceMs: startedAt, lines: 40, timeoutMs: 10_000 })
    .then((t) => t.trim(), () => "");
  try {
    await startRootStep(CHROME_STEP, { timeoutMs: INSTALL_TIMEOUT_MS });
  } catch (err) {
    // What Settings → Install Google Chrome says too: the launcher's own
    // sentence when the root side refused, else the step's WARNING line.
    const e = err as { rootStepUnavailable?: boolean; killed?: boolean; message?: string };
    const warning = (await journal()).split("\n").map((l) => l.trim()).filter((l) => l.startsWith("WARNING:")).at(-1)?.slice("WARNING:".length).trim();
    const reason = e?.rootStepUnavailable && e.message
      ? e.message
      : e?.killed
        ? "The install took longer than thirty minutes."
        : warning || "Google Chrome could not be installed.";
    return { ok: false, reason };
  }
  // The step ends cleanly where Google's repository has no build for this box.
  if (/publishes no Linux build of Chrome/.test(await journal())) {
    return { ok: false, noBuild: true, reason: "Google publishes no Linux build of Chrome for this box." };
  }
  return { ok: true };
}

async function browserChosenHere(): Promise<boolean> {
  if (environmentLocks().executable) return true;
  let raw = "";
  try {
    raw = await fs.readFile(/* turbopackIgnore: true */ browserEnvFile(), "utf-8");
  } catch (err) {
    // A file that is there but cannot be read could name anything: kept.
    if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") return true;
  }
  if ((parseBrowserEnv(raw)[EXECUTABLE_KEY] ?? "").trim() !== "") return true;
  return !(await readDesktopBrowserConfig()).ownProfile;
}

async function restartBrowserUnit(): Promise<void> {
  const active = await exec("systemctl", ["is-active", "--quiet", BROWSER_UNIT], { timeout: 5000 }).then(() => true, () => false);
  // Not running: the keeper starts it, on the new pick.
  if (!active) return;
  await exec("/usr/bin/sudo", ["-n", "/usr/bin/systemctl", "stop", BROWSER_UNIT], { timeout: 30_000 });
  await startBrowserUnit(await readDesktopBrowserConfig());
}

export function browserDefaultDeps(): BrowserDefaultDeps {
  return {
    readState: async () => {
      const { values, known } = await getKnownMany(["setup_complete", BROWSER_DEFAULT_KEY]);
      return { known, setupComplete: values.setup_complete === true, record: values[BROWSER_DEFAULT_KEY] };
    },
    record: (value) => configSet(BROWSER_DEFAULT_KEY, value),
    browserChosen: browserChosenHere,
    findChrome: brandedGoogleChrome,
    profileMajor: async () => {
      const last = await fs.readFile(/* turbopackIgnore: true */ path.join(defaultProfileDir(), "Last Version"), "utf-8").catch(() => "");
      return chromiumMajor(last);
    },
    archSupported: () => googleChromeArchSupported(),
    stepAvailable: () => rootStepImplementedHere(CHROME_STEP) !== false,
    installChrome: installChromeStep,
    select: (executable) => writeBrowserChoice({ [EXECUTABLE_KEY]: executable }),
    restartBrowser: restartBrowserUnit,
    now: () => new Date().toISOString(),
  };
}

/**
 * The job, on this box: only on the device's own account (a developer's
 * `bun run dev` must not pick their browser or install one), and never
 * rejecting — boot and setup completion go on whatever it does.
 */
export async function runBrowserDefaultJob(trigger: BrowserDefaultTrigger): Promise<void> {
  if (process.env.HOME !== CLAWBOX_ACCOUNT_HOME) return;
  try {
    await settleDefaultBrowser(browserDefaultDeps(), trigger);
  } catch (err) {
    console.error("[browser] Could not settle the default browser:", err instanceof Error ? err.message : err);
  }
}
