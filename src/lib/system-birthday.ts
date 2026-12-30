/**
 * The day this ClawBox's setup finished, how long ago that is, and the one
 * notice a year on that day (TASK-3940).
 *
 * The date is `setup_completed_at`, saved by /setup-api/setup/complete and by
 * nothing else: a box without it has no age, never a guessed one.
 *
 * The notice is not put on the owner-notice ring, whose entries are gone after
 * a minute: a box that was off that morning, or had no desktop open, would
 * lose it. Like the cloud budget notice it waits on the box until the owner's
 * desktop can show it as a toast (ToastHost). The desktop CLAIMS it first, in
 * one write to data/config.json, so of several open desktops one shows it, and
 * a restart that day does not bring it back.
 */
import { execFile } from "child_process";
import fs from "fs/promises";
import { promisify } from "util";
import path from "@/lib/runtime-path";
import { getKnownMany, swap } from "@/lib/config-store";
import { getActiveHarness } from "@/lib/harness";
import { openclawWorkspaceDir, personaOwnerName } from "@/lib/language-persona";
import { ageBetween, type SystemAge } from "@/lib/system-age";
import { TIMEZONE_STORE_KEY, canonicalTimeZone, readOsTimeZone } from "@/lib/timezone";

export const SETUP_COMPLETED_AT_KEY = "setup_completed_at";
/** The age whose birthday notice was shown. An age, not a date: a time zone changed that day cannot bring it back. */
export const BIRTHDAY_NOTICE_KEY = "birthday_notice_years";

const DEFAULT_ASSISTANT_NAME = "ClawBox";

const run = promisify(execFile);

/**
 * Whether the box's clock has been set from the network: a box with no RTC
 * boots on the time it saved at shutdown. Null when the system cannot say.
 */
export async function clockIsSet(): Promise<boolean | null> {
  try {
    const { stdout } = await run("timedatectl", ["show", "-p", "NTPSynchronized", "--value"], { timeout: 5_000 });
    const answer = stdout.trim();
    return answer === "yes" ? true : answer === "no" ? false : null;
  } catch {
    return null;
  }
}

/** `at` as the box's own calendar day, "YYYY-MM-DD". */
function dayInZone(at: Date, timeZone: string): string {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat("en-US-u-ca-gregory-nu-latn", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" })
      .formatToParts(at).map((part) => [part.type, part.value]),
  );
  return `${parts.year}-${parts.month}-${parts.day}`;
}

export interface SystemAgeAnswer extends SystemAge {
  /** The day the setup finished, "YYYY-MM-DD". */
  since: string;
  /** Today is the birthday, and its notice has not been shown yet. */
  birthday: boolean;
}

/** Null for a box that never saved the date, or whose clock is still before it. */
export async function systemAge(): Promise<SystemAgeAnswer | null> {
  const { values } = await getKnownMany([SETUP_COMPLETED_AT_KEY, TIMEZONE_STORE_KEY, BIRTHDAY_NOTICE_KEY]);
  const saved = values[SETUP_COMPLETED_AT_KEY];
  const at = new Date(typeof saved === "string" ? saved : NaN);
  if (Number.isNaN(at.getTime())) return null;
  const zone = canonicalTimeZone(values[TIMEZONE_STORE_KEY]) ?? canonicalTimeZone(await readOsTimeZone()) ?? "UTC";
  const since = dayInZone(at, zone);
  const today = dayInZone(new Date(), zone);
  const age = ageBetween(since, today);
  if (!age) return null;
  const shown = values[BIRTHDAY_NOTICE_KEY];
  const birthday = age.years > 0 && age.months === 0 && age.days === 0
    && !(typeof shown === "number" && shown >= age.years)
    && (await clockIsSet()) === true
    // Set while it was asked about, the clock may have left the day counted above.
    && dayInZone(new Date(), zone) === today;
  return { since, ...age, birthday };
}

/** The name in OpenClaw's IDENTITY.md ("- **Name:** Clawd"). Hermes keeps none, and a file still holding the template's "(pick something)" has none. */
export async function assistantName(): Promise<string> {
  try {
    if ((await getActiveHarness()) !== "openclaw") return DEFAULT_ASSISTANT_NAME;
    const identity = await fs.readFile(path.join(openclawWorkspaceDir(), "IDENTITY.md"), "utf-8");
    const line = /^[ \t]*(?:[-*][ \t]+)?[*_]*name[*_]*[ \t]*:(?![ \t*_]*\()(.*)$/im.exec(identity);
    return personaOwnerName(line?.[1]) ?? DEFAULT_ASSISTANT_NAME;
  } catch {
    return DEFAULT_ASSISTANT_NAME;
  }
}

/** Take the birthday notice that is due: the caller, and no one after it, shows it. Null when none is due. */
export async function claimBirthdayNotice(): Promise<{ name: string; years: number } | null> {
  const age = await systemAge();
  if (!age?.birthday) return null;
  const name = await assistantName();
  // One read and write in the same step: of two desktops asking at once, the
  // second is handed this year's age back.
  if ((await swap(BIRTHDAY_NOTICE_KEY, age.years)) === age.years) return null;
  return { name, years: age.years };
}
