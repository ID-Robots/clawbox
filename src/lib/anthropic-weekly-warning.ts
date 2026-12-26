/**
 * One warning per week when a Claude account is close to a WEEKLY limit: its
 * own week, or one model's own week (TASK-2523). Before it, the owner first
 * heard of the limit when a turn was refused.
 *
 *   - The numbers are the readings the account pool already keeps
 *     (describePool's `usage`, dropped at ten minutes old). This asks Anthropic
 *     nothing: with no fresh reading, or none that names its reset, nothing is
 *     sent.
 *   - The notice goes where the account-limit notices go: the desktop's
 *     owner-notice ring, and the owner's Telegram where a bot is connected.
 *   - data/anthropic-weekly-warnings.json records account + model + week,
 *     written BEFORE the notice goes out, so neither a second sweep nor a
 *     restart repeats one. A notice that reached neither place is taken back
 *     off the record and tried again.
 *
 * SERVER ONLY.
 */

import { promises as fs } from "fs";
import path, { untraced } from "@/lib/runtime-path";
import { describePool, type AnthropicPoolView } from "@/lib/anthropic-accounts";
import { formatFreesUpAt } from "@/lib/clawai-allowance";
import { DATA_DIR, get as configGet } from "@/lib/config-store";
import { anthropicAccountsEn } from "@/lib/edition-translations/en-anthropic-accounts";
import { notifyOwner } from "@/lib/email-notify";
import { OPEN_ANTHROPIC_ACCOUNTS_SETTINGS } from "@/lib/notify-action";
import { notifyOwnerTelegram } from "@/lib/owner-telegram";
import { isPreferenceLanguage, PREFERENCE_KEY_PREFIX } from "@/lib/preference-schema";

const WARN_PERCENT = 85;
/** Resets this close are one week: Anthropic's reset time differs by a moment from answer to answer. */
const SAME_WEEK_MS = 60 * 60_000;
/** Under the ten minutes a reading lives, so every reading is seen once. */
const SWEEP_EVERY_MS = 5 * 60_000;
const SWEEP_FIRST_MS = 60_000;

interface WeeklyWarning {
  account: string;
  /** The model whose own week it is; null for the account's week, all models. */
  model: string | null;
  weekResetsAt: number;
}

type SentWarning = WeeklyWarning & { sentAt: number };

const recordFile = () => path.join(DATA_DIR, "anthropic-weekly-warnings.json");

/** The warnings already sent. A damaged file is none; one that cannot be READ throws, so nothing is repeated over it. */
async function readSent(): Promise<SentWarning[]> {
  let text: string;
  try {
    text = await fs.readFile(recordFile(), "utf-8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === "ENOENT") return [];
    throw err;
  }
  try {
    const sent = (JSON.parse(text) as { sent?: unknown } | null)?.sent;
    return Array.isArray(sent) ? sent.filter((s) => s && typeof s === "object" && typeof s.weekResetsAt === "number") : [];
  } catch {
    return [];
  }
}

async function writeSent(sent: SentWarning[]): Promise<void> {
  const tmp = untraced(`${recordFile()}.${process.pid}.tmp`);
  // flush: a power cut just after the rename must not leave an empty record.
  await fs.writeFile(tmp, `${JSON.stringify({ version: 1, sent }, null, 2)}\n`, { mode: 0o600, flush: true });
  await fs.rename(tmp, recordFile());
}

/** The sentence, in the box's language (the owner's `pref:ui_language`), English where unset or unreadable. */
async function warningText(label: string, warning: WeeklyWarning, percent: number, now: number): Promise<string> {
  let locale = "en";
  let table: Record<string, string> = anthropicAccountsEn;
  try {
    const lang = await configGet(`${PREFERENCE_KEY_PREFIX}ui_language`);
    const { loadLocaleTable } = await import("@/lib/translation-chunks");
    if (isPreferenceLanguage(lang)) {
      table = await loadLocaleTable(lang);
      locale = lang;
    }
  } catch {
    // English.
  }
  const key = `settings.anthropicAccounts.${warning.model === null ? "weeklyWarningAll" : "weeklyWarningModel"}`;
  const params: Record<string, string> = {
    account: label,
    model: warning.model ?? "",
    percent: String(Math.min(100, Math.floor(percent))),
    // To the minute: 12:59:59.9 is 13:00.
    time: formatFreesUpAt(new Date(Math.round(warning.weekResetsAt / 60_000) * 60_000).toISOString(), { locale, now }) ?? "",
  };
  return (table[key] ?? anthropicAccountsEn[key]).replace(/\{(\w+)\}/g, (whole, name: string) => params[name] ?? whole);
}

/** Desktop and Telegram, each best-effort; false when neither took it. */
async function tellOwner(message: string): Promise<boolean> {
  let told = false;
  try {
    await notifyOwner(message, OPEN_ANTHROPIC_ACCOUNTS_SETTINGS);
    told = true;
  } catch (err) {
    console.error("[anthropic-weekly] desktop notice failed:", err instanceof Error ? err.message : err);
  }
  try {
    if (await notifyOwnerTelegram(message, "anthropic-weekly")) told = true;
  } catch (err) {
    console.error("[anthropic-weekly] telegram notice failed:", err instanceof Error ? err.message : err);
  }
  return told;
}

/** Warn about every week at 85 % or more that was not warned about yet. `readPool`: test seam, a pool with simulated readings. */
export async function sweepWeeklyWarnings(readPool: () => Promise<Pick<AnthropicPoolView, "accounts">> = describePool): Promise<void> {
  const now = Date.now();
  const due: { label: string; percent: number; warning: WeeklyWarning }[] = [];
  for (const account of (await readPool()).accounts) {
    // An account Anthropic refuses is not in use: its notice is the sign-in one.
    if (!account.usage || account.status === "expired" || account.status === "revoked") continue;
    const weeks = [
      { model: null, percent: account.usage.weeklyPercent, resetsAt: account.usage.weeklyResetsAt },
      ...account.usage.models.map((m) => ({ model: m.name, percent: m.percent, resetsAt: m.resetsAt })),
    ];
    for (const { model, percent, resetsAt } of weeks) {
      if (percent === null || percent < WARN_PERCENT || resetsAt === null || resetsAt <= now) continue;
      due.push({ label: account.label, percent, warning: { account: account.id, model, weekResetsAt: resetsAt } });
    }
  }
  if (due.length === 0) return;

  let sent = (await readSent()).filter((s) => s.weekResetsAt > now - SAME_WEEK_MS);
  for (const { label, percent, warning } of due) {
    if (sent.some((s) => s.account === warning.account && s.model === warning.model
      && Math.abs(s.weekResetsAt - warning.weekResetsAt) < SAME_WEEK_MS)) continue;
    const entry: SentWarning = { ...warning, sentAt: now };
    sent.push(entry);
    await writeSent(sent);
    if (await tellOwner(await warningText(label, warning, percent, now))) continue;
    sent = sent.filter((s) => s !== entry);
    await writeSent(sent);
  }
}

let sweepTimer: ReturnType<typeof setInterval> | null = null;

/** Arm the five-minute sweep (instrumentation.ts). Idempotent. */
export function startWeeklyWarningSweep(): void {
  if (sweepTimer) return;
  // One at a time: a sweep still waiting on Telegram is not joined by the next.
  let running = false;
  const run = () => {
    if (running) return;
    running = true;
    void sweepWeeklyWarnings()
      .catch((err: unknown) => {
        console.error("[anthropic-weekly] sweep failed:", err instanceof Error ? err.message : err);
      })
      .finally(() => { running = false; });
  };
  setTimeout(run, SWEEP_FIRST_MS).unref?.();
  sweepTimer = setInterval(run, SWEEP_EVERY_MS);
  sweepTimer.unref?.();
}
