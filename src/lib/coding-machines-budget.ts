/**
 * The coding Machines' monthly CLOUD budget (TASK-3655): what the box's EC2
 * instances cost this month, against a cap the owner sets.
 *
 * Called "cloud budget" everywhere: a "budget" alone is a run's TIME budget in
 * src/lib/coding-team.ts.
 *
 * THE CONFIG is two config-store keys the owner edits (Settings, or POST
 * /setup-api/coding-agent/machines/budget): the monthly cap in EUR (default
 * 200) and a price table — EUR per on-demand hour per instance type, and EUR
 * per GB-month of EBS. A type with no price is never started
 * (src/lib/coding-machines-ec2.ts refuses it); one that lost its price after it
 * ran is counted at the dearest price in the table, never as free.
 *
 * THE LEDGER is DATA_DIR/coding-machines-ledger.json, written 0600 through a
 * temp file and a rename, one change after another. One entry per time an
 * instance ran: { instanceId, machineId, type, volumeGb, startedAt, stoppedAt,
 * terminatedAt }. An instance costs its running hours × its type's price, and
 * its disk costs GB-months from its first start until it is terminated —
 * while it is stopped too. SSH hosts cost nothing and write nothing.
 *
 * An entry also carries the instance's pinned SSH host key (public: the box
 * made the key pair before the launch) and when its last holder freed it, so
 * the idle stop survives a restart of the web server.
 *
 * THE STATUS (`cloudBudgetStatus`) is what Settings, the team view and the
 * placement read; it reads one small file and the config, never AWS, and never
 * throws: a ledger that cannot be read answers `capped` (nothing new starts
 * while what was spent is unknown).
 *
 * At 80% the owner is told once a month (`announceCloudBudgetIfDue`), and the
 * notice is KEPT until it was really shown: Telegram confirmed it, or the
 * owner's desktop displayed it and the owner acknowledged that. At 100% no
 * instance starts and a running one is stopped once its holder lets it go.
 */
import crypto from "crypto";
import fs from "fs/promises";
import path, { untraced } from "@/lib/runtime-path";
import { DATA_DIR, get as configGet, getKnownSync as configGetSync, setMany as configSetMany, swap as configSwap } from "@/lib/config-store";
import { processStore } from "@/lib/process-store";
import { machineIdFrom } from "@/lib/coding-machines-shape";

export const CLOUD_LEDGER_FILE_NAME = "coding-machines-ledger.json";
const LEDGER_PATH = path.join(DATA_DIR, CLOUD_LEDGER_FILE_NAME);

/** Config-store keys. */
export const CLOUD_BUDGET_CAP_KEY = "coding_machines_cloud_cap_eur";
export const CLOUD_PRICES_KEY = "coding_machines_cloud_prices";
/** The owner's cloud budget notice for this month, pending or shown (`CloudBudgetNotice`). */
export const CLOUD_BUDGET_NOTICE_KEY = "coding_machines_cloud_notice";

export const DEFAULT_CLOUD_CAP_EUR = 200;
export const MAX_CLOUD_CAP_EUR = 100_000;
/** The share of the cap at which the owner is told. */
export const CLOUD_WARN_SHARE = 0.8;

export interface CloudPrices {
  /** EUR per on-demand hour, per instance type. */
  instanceHourEur: Record<string, number>;
  /** EUR per GB-month of gp3 disk. */
  ebsGbMonthEur: number;
}

/**
 * Rough Linux on-demand prices of a few common types (eu-central-1, converted
 * to EUR, December 2026). A starting point only: the owner sets the prices of
 * their region and types.
 */
export const DEFAULT_CLOUD_PRICES: CloudPrices = {
  instanceHourEur: {
    "t3.medium": 0.045,
    "t3.large": 0.09,
    "t3.xlarge": 0.18,
    "t3.2xlarge": 0.36,
    "m6i.large": 0.11,
    "m6i.xlarge": 0.21,
    "m7i.large": 0.11,
    "m7i.xlarge": 0.22,
    "c6i.xlarge": 0.18,
    "c7i.xlarge": 0.19,
  },
  ebsGbMonthEur: 0.09,
};

export const MAX_PRICED_TYPES = 64;
const MAX_HOUR_PRICE_EUR = 1_000;
const MAX_EBS_PRICE_EUR = 10;
/** An instance that ran with no price left in the table, and no price in the table at all. */
const LAST_RESORT_HOUR_EUR = 1;

const INSTANCE_TYPE_RE = /^[a-z][a-z0-9-]{0,15}\.[a-z0-9]{1,15}$/;
const INSTANCE_ID_RE = /^i-(?:[0-9a-f]{8}|[0-9a-f]{17})$/;
const HOST_KEY_RE = /^ssh-ed25519 [A-Za-z0-9+/]{68}$/;
const MAX_LEDGER_ENTRIES = 5_000;
/** Entries of instances terminated longer ago than this are dropped: the status reads the current month only. */
const KEEP_TERMINATED_MS = 70 * 24 * 3_600_000;
const HOUR_MS = 3_600_000;

// ── the status ─────────────────────────────────────────────────────────────

export type CloudBudgetLevel = "ok" | "warn" | "capped";

/** The contract Settings, the team view and the placement read. */
export interface CloudBudgetStatus {
  /** The month the figures are for, `YYYY-MM` in UTC (AWS bills by the UTC month). */
  month: string;
  capEur: number;
  spentEur: number;
  leftEur: number;
  /** This month's spending so far, carried on in a straight line to the month's end. */
  forecastEur: number;
  level: CloudBudgetLevel;
  /** The ledger could not be read: nothing new starts until it can. */
  unreadable?: true;
}

const cents = (eur: number): number => Math.round(eur * 100) / 100;

/** [start, end) of the UTC month `at` falls in, and its `YYYY-MM`. */
export function cloudMonthOf(at: number): { month: string; start: number; end: number } {
  const d = new Date(at);
  const y = d.getUTCFullYear();
  const m = d.getUTCMonth();
  return {
    month: `${y}-${String(m + 1).padStart(2, "0")}`,
    start: Date.UTC(y, m, 1),
    end: Date.UTC(y, m + 1, 1),
  };
}

const overlapMs = (a0: number, a1: number, b0: number, b1: number): number => Math.max(0, Math.min(a1, b1) - Math.max(a0, b0));

/** The price an hour of `type` is counted at: its own, else the dearest in the table — never zero. */
export function hourPriceFor(prices: CloudPrices, type: string): number {
  const own = prices.instanceHourEur[type];
  if (typeof own === "number" && own > 0) return own;
  const all = Object.values(prices.instanceHourEur).filter((p) => p > 0);
  return all.length ? Math.max(...all) : LAST_RESORT_HOUR_EUR;
}

/**
 * What the entries cost in [from, to), counted up to `now`: running hours ×
 * the type's price, plus each instance's disk from its first start until its
 * termination (stopped or not), as a share of the month's GB-month.
 */
export function cloudSpendEur(entries: readonly CloudLedgerEntry[], prices: CloudPrices, from: number, to: number, now: number): number {
  const end = Math.min(to, now);
  if (end <= from) return 0;
  let eur = 0;
  const disks = new Map<string, { first: number; terminatedAt: number | null; gb: number }>();
  for (const e of entries) {
    const until = e.stoppedAt ?? e.terminatedAt ?? now;
    eur += (overlapMs(e.startedAt, until, from, end) / HOUR_MS) * hourPriceFor(prices, e.type);
    const disk = disks.get(e.instanceId);
    if (!disk) {
      disks.set(e.instanceId, { first: e.startedAt, terminatedAt: e.terminatedAt, gb: e.volumeGb });
    } else {
      disk.first = Math.min(disk.first, e.startedAt);
      if (e.terminatedAt !== null) disk.terminatedAt = Math.max(disk.terminatedAt ?? 0, e.terminatedAt);
      disk.gb = Math.max(disk.gb, e.volumeGb);
    }
  }
  const monthMs = to - from;
  for (const disk of disks.values()) {
    eur += (overlapMs(disk.first, disk.terminatedAt ?? now, from, end) / monthMs) * disk.gb * prices.ebsGbMonthEur;
  }
  return eur;
}

function levelOf(spent: number, cap: number): CloudBudgetLevel {
  if (spent >= cap) return "capped";
  return spent >= cap * CLOUD_WARN_SHARE ? "warn" : "ok";
}

/** The status from what is known; pure, for the tests and for `cloudBudgetStatus`. */
export function cloudBudgetFrom(entries: readonly CloudLedgerEntry[], prices: CloudPrices, capEur: number, now: number): CloudBudgetStatus {
  const { month, start, end } = cloudMonthOf(now);
  const spent = cloudSpendEur(entries, prices, start, end, now);
  const elapsed = Math.max(now - start, HOUR_MS);
  const forecast = spent * ((end - start) / elapsed);
  return {
    month,
    capEur: cents(capEur),
    spentEur: cents(spent),
    leftEur: cents(Math.max(0, capEur - spent)),
    forecastEur: cents(Math.max(forecast, spent)),
    level: levelOf(spent, capEur),
  };
}

/**
 * This month's cloud spending against the cap. Reads the ledger file and the
 * config, never AWS; never throws. A ledger that cannot be read answers
 * `capped` with `unreadable`, so nothing new starts on a guess.
 */
export async function cloudBudgetStatus(now: number = Date.now()): Promise<CloudBudgetStatus> {
  const [capEur, prices] = await Promise.all([cloudBudgetCap(), cloudPrices()]);
  let entries: CloudLedgerEntry[];
  try {
    entries = await readCloudLedger();
  } catch {
    const { month } = cloudMonthOf(now);
    return { month, capEur: cents(capEur), spentEur: 0, leftEur: 0, forecastEur: 0, level: "capped", unreadable: true };
  }
  return cloudBudgetFrom(entries, prices, capEur, now);
}

// ── the config ─────────────────────────────────────────────────────────────

function isCap(raw: unknown): raw is number {
  return typeof raw === "number" && Number.isFinite(raw) && raw >= 0 && raw <= MAX_CLOUD_CAP_EUR;
}

const isHourPrice = (raw: unknown): raw is number =>
  typeof raw === "number" && Number.isFinite(raw) && raw > 0 && raw <= MAX_HOUR_PRICE_EUR;
const isEbsPrice = (raw: unknown): raw is number =>
  typeof raw === "number" && Number.isFinite(raw) && raw >= 0 && raw <= MAX_EBS_PRICE_EUR;

/** The monthly cap in EUR: the owner's, else the default. */
export async function cloudBudgetCap(): Promise<number> {
  try {
    const raw = await configGet(CLOUD_BUDGET_CAP_KEY);
    return isCap(raw) ? raw : DEFAULT_CLOUD_CAP_EUR;
  } catch {
    return DEFAULT_CLOUD_CAP_EUR;
  }
}

/** The stored table, entry by entry; a stored value that is not a table is the default one. */
function normalizePrices(raw: unknown): CloudPrices | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  const hours = r.instanceHourEur;
  if (!hours || typeof hours !== "object" || Array.isArray(hours) || !isEbsPrice(r.ebsGbMonthEur)) return null;
  const instanceHourEur: Record<string, number> = {};
  for (const [type, price] of Object.entries(hours as Record<string, unknown>).slice(0, MAX_PRICED_TYPES)) {
    if (INSTANCE_TYPE_RE.test(type) && isHourPrice(price)) instanceHourEur[type] = price;
  }
  return { instanceHourEur, ebsGbMonthEur: r.ebsGbMonthEur };
}

/** The price table: the owner's, else the defaults. */
export async function cloudPrices(): Promise<CloudPrices> {
  try {
    const stored = normalizePrices(await configGet(CLOUD_PRICES_KEY));
    if (stored) return stored;
  } catch {
    // the defaults, below
  }
  return { instanceHourEur: { ...DEFAULT_CLOUD_PRICES.instanceHourEur }, ebsGbMonthEur: DEFAULT_CLOUD_PRICES.ebsGbMonthEur };
}

/** EUR per hour of `type`; null when the table has no price for it — such a type is never started. */
export async function cloudPriceFor(type: string): Promise<number | null> {
  const price = (await cloudPrices()).instanceHourEur[type];
  return typeof price === "number" && price > 0 ? price : null;
}

export class CloudBudgetError extends Error {
  readonly field: string;
  constructor(field: string, message: string) {
    super(message);
    this.name = "CloudBudgetError";
    this.field = field;
  }
}

/** Checks an owner's price table; throws CloudBudgetError naming the field. */
export function checkCloudPrices(raw: unknown): CloudPrices {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new CloudBudgetError("prices", "The prices are { instanceHourEur: { \"t3.large\": 0.09, … }, ebsGbMonthEur: 0.09 }.");
  }
  const r = raw as Record<string, unknown>;
  const hours = r.instanceHourEur;
  if (!hours || typeof hours !== "object" || Array.isArray(hours)) {
    throw new CloudBudgetError("prices.instanceHourEur", "Give the EUR price of an on-demand hour per instance type.");
  }
  const entries = Object.entries(hours as Record<string, unknown>);
  if (entries.length > MAX_PRICED_TYPES) throw new CloudBudgetError("prices.instanceHourEur", `Price at most ${MAX_PRICED_TYPES} instance types.`);
  const instanceHourEur: Record<string, number> = {};
  for (const [type, price] of entries) {
    if (!INSTANCE_TYPE_RE.test(type)) throw new CloudBudgetError("prices.instanceHourEur", `"${type.slice(0, 40)}" is not an instance type, such as t3.large.`);
    if (!isHourPrice(price)) {
      throw new CloudBudgetError("prices.instanceHourEur", `The price of ${type} is EUR per hour, above 0 and at most ${MAX_HOUR_PRICE_EUR}.`);
    }
    instanceHourEur[type] = price;
  }
  const ebs = r.ebsGbMonthEur ?? DEFAULT_CLOUD_PRICES.ebsGbMonthEur;
  if (!isEbsPrice(ebs)) throw new CloudBudgetError("prices.ebsGbMonthEur", `The disk price is EUR per GB-month, 0 to ${MAX_EBS_PRICE_EUR}.`);
  return { instanceHourEur, ebsGbMonthEur: ebs };
}

/** Save the owner's cap and/or price table (each replaces what was there). */
export async function setCloudBudgetConfig(input: { capEur?: unknown; prices?: unknown }): Promise<{ capEur: number; prices: CloudPrices }> {
  let cap: number | undefined;
  if (input.capEur !== undefined) {
    if (!isCap(input.capEur)) throw new CloudBudgetError("capEur", `The monthly cloud budget is EUR 0 to ${MAX_CLOUD_CAP_EUR}.`);
    cap = cents(input.capEur);
  }
  const prices = input.prices === undefined ? undefined : checkCloudPrices(input.prices);
  if (cap === undefined && prices === undefined) throw new CloudBudgetError("capEur", "Give capEur, prices or both.");
  // One write: a raised cap never lands without the prices that came with it.
  await configSetMany({
    ...(cap !== undefined ? { [CLOUD_BUDGET_CAP_KEY]: cap } : {}),
    ...(prices !== undefined ? { [CLOUD_PRICES_KEY]: prices } : {}),
  });
  return { capEur: await cloudBudgetCap(), prices: await cloudPrices() };
}

// ── the 80% notice ─────────────────────────────────────────────────────────

/**
 * The owner's notice for one month, kept until it was really SHOWN: Telegram
 * confirmed the send, or the owner's desktop displayed it and the owner's
 * session acknowledged that. The desktop's own ring entry lives a minute and
 * nothing acknowledges it, so with no desktop open and no Telegram the owner
 * never saw the month's warning; this record is what the ring was not.
 *
 * One record: the month, the level it was raised at (which follows the budget's
 * while still unshown), the cap it was raised under — a new month or another
 * cap leaves it behind — and its words.
 */
export interface CloudBudgetNotice {
  month: string;
  level: "warn" | "capped";
  capEur: number;
  message: string;
  shown: boolean;
}

function noticeFrom(raw: unknown): CloudBudgetNotice | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  const { month, level, capEur, message, shown } = r;
  if (typeof month !== "string" || !/^\d{4}-\d{2}$/.test(month) || (level !== "warn" && level !== "capped")) return null;
  if (typeof capEur !== "number" || typeof message !== "string" || typeof shown !== "boolean") return null;
  return { month, level, capEur, message, shown };
}

/** After a Telegram send that went nowhere, that month is not tried again for this long — whoever asks. */
const NOTICE_RETRY_MS = 30 * 60_000;
const noticeState = processStore<{ retry: { month: string; at: number } | null }>(`coding-machines-notice:${LEDGER_PATH}`, () => ({ retry: null }));

/** The price table as stored now: whether a status still stands on the prices it was made with. */
const storedPrices = () => JSON.stringify(configGetSync(CLOUD_PRICES_KEY).value);

/**
 * The notice to tell for `status`, made with `prices`: the held one while nobody has seen it, written
 * again when its level is no longer the budget's (the cap came, or corrected
 * prices took it back), or a new one. Null when there is nothing to tell, or it
 * was shown already.
 */
async function noticeFor(status: Awaited<ReturnType<typeof cloudBudgetStatus>>, prices: string | undefined): Promise<CloudBudgetNotice | null> {
  if (status.level === "ok" || status.unreadable) return null;
  // A cap of EUR 0 with nothing spent is the owner's off switch for EC2, not a
  // spent budget: no notice, and none written — one raised later still warns
  // at 80%.
  if (status.capEur === 0 && status.spentEur === 0) return null;
  const { buildCloudBudgetNotice } = await import("@/lib/coding-agent-notify");
  // Read and kept in one synchronous step: two callers at once write one notice.
  // The cap or the prices may have changed since the status was read: the next sweep tells of the new ones.
  const cap = configGetSync(CLOUD_BUDGET_CAP_KEY).value;
  if (cents(isCap(cap) ? cap : DEFAULT_CLOUD_CAP_EUR) !== status.capEur || storedPrices() !== prices) return null;
  const held = noticeFrom(configGetSync(CLOUD_BUDGET_NOTICE_KEY).value);
  // A newer month's notice is held: this one tells nothing.
  if (held && held.month > status.month) return null;
  const current = held && held.month === status.month && held.capEur === status.capEur ? held : null;
  if (current?.shown) return null;
  if (current && current.level === status.level) return current;
  const notice: CloudBudgetNotice = { month: status.month, level: status.level, capEur: status.capEur, message: buildCloudBudgetNotice(status), shown: false };
  await configSwap(CLOUD_BUDGET_NOTICE_KEY, notice);
  return notice;
}

/**
 * Tell the owner, once a month, that the cloud budget passed 80% (or the cap).
 * The notice is written down first (`CLOUD_BUDGET_NOTICE_KEY`) and stays
 * pending: only Telegram's confirmation here, or the desktop's acknowledgement
 * (`acknowledgeCloudBudgetNotice`), marks it shown. A Telegram send that went
 * nowhere is tried again only NOTICE_RETRY_MS later (in memory), whether a
 * sweep, an acquire or a release asks; two callers at once send once. Answers
 * whether this call's Telegram message went out.
 */
export async function announceCloudBudgetIfDue(now: number = Date.now()): Promise<boolean> {
  const prices = storedPrices();
  const status = await cloudBudgetStatus(now);
  const notice = await noticeFor(status, prices).catch(() => null);
  if (!notice) return false;
  const retry = noticeState.retry;
  if (retry && retry.month === status.month && now < retry.at) return false;
  // Claimed before the send, in the same synchronous step as the check above.
  noticeState.retry = { month: status.month, at: Math.max(now, Date.now()) + NOTICE_RETRY_MS };
  let delivered: boolean | void = false;
  try {
    const { announceCloudBudget } = await import("@/lib/coding-agent-notify");
    delivered = await announceCloudBudget(status);
  } catch (err) {
    console.error("[coding-machines] cloud budget notice failed:", err instanceof Error ? err.message : err);
  }
  if (delivered === false) {
    // Counted from the failure (a sweep's `now` is when it began, maybe long before).
    noticeState.retry = { month: status.month, at: Math.max(now, Date.now()) + NOTICE_RETRY_MS };
    return false;
  }
  // Shown through Telegram. A notice made more urgent while the send was out is not this one.
  await markNoticeShown(notice.month, notice.level, notice.capEur).catch((err: unknown) => {
    console.error("[coding-machines] cloud budget notice not marked shown:", err instanceof Error ? err.message : err);
  });
  return true;
}

/** Marks the held notice shown, when it still is the one (month, level, cap) that was shown. */
async function markNoticeShown(month: string, level: CloudBudgetNotice["level"], capEur: number): Promise<boolean> {
  const held = noticeFrom(configGetSync(CLOUD_BUDGET_NOTICE_KEY).value);
  if (!held || held.shown || held.month !== month || held.level !== level || held.capEur !== capEur) return false;
  await configSwap(CLOUD_BUDGET_NOTICE_KEY, { ...held, shown: true });
  return true;
}

/**
 * The notice no Telegram message and no desktop has shown yet, for this month
 * and this cap — what the owner's desktop shows the next time it is open. It
 * says what is true by now: the cap may have been reached, or the prices
 * corrected, since the last sweep.
 */
export async function pendingCloudBudgetNotice(now: number = Date.now()): Promise<Pick<CloudBudgetNotice, "month" | "level" | "capEur" | "message"> | null> {
  const held = noticeFrom(await configGet(CLOUD_BUDGET_NOTICE_KEY));
  if (!held || held.shown || held.month !== cloudMonthOf(now).month) return null;
  const prices = storedPrices();
  const status = await cloudBudgetStatus(now);
  const notice = held.capEur === status.capEur ? await noticeFor(status, prices) : null;
  return notice && { month: notice.month, level: notice.level, capEur: notice.capEur, message: notice.message };
}

/**
 * The owner's desktop showed this notice. Only that marks it shown, and only
 * for the (month, level, cap) it showed: a notice made more urgent since, or
 * written again for another cap, stays pending. Answers whether it was marked
 * now; asked again, it answers false.
 */
export async function acknowledgeCloudBudgetNotice(month: unknown, level: unknown, capEur: unknown, now: number = Date.now()): Promise<boolean> {
  if (typeof month !== "string" || (level !== "warn" && level !== "capped") || typeof capEur !== "number") return false;
  // The cap may have been reached since the desktop asked: brought up to date first, that notice stays pending.
  await pendingCloudBudgetNotice(now);
  return markNoticeShown(month, level, capEur);
}

// ── the ledger ─────────────────────────────────────────────────────────────

/** One time an instance ran. */
export interface CloudLedgerEntry {
  instanceId: string;
  machineId: string;
  type: string;
  volumeGb: number;
  startedAt: number;
  /** When it stopped (or was terminated) after this start; null while it runs. */
  stoppedAt: number | null;
  /** When the instance was terminated: on every entry of that instance. */
  terminatedAt: number | null;
  /** Its SSH host key, `ssh-ed25519 <base64>` — public; made by the box before the launch. */
  hostKey?: string;
  /** When its last holder freed it: the idle clock. */
  freedAt?: number | null;
}

export class CloudLedgerUnreadable extends Error {
  constructor() {
    super("The coding Machines' cloud ledger could not be read.");
    this.name = "CloudLedgerUnreadable";
  }
}

const isTime = (raw: unknown): raw is number => typeof raw === "number" && Number.isFinite(raw) && raw >= 0;
const timeOrNull = (raw: unknown): number | null | undefined => (raw === null || raw === undefined ? null : isTime(raw) ? raw : undefined);

function normalizeEntry(raw: unknown): CloudLedgerEntry | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  const machineId = machineIdFrom(r.machineId);
  const stoppedAt = timeOrNull(r.stoppedAt);
  const terminatedAt = timeOrNull(r.terminatedAt);
  const freedAt = timeOrNull(r.freedAt);
  if (
    typeof r.instanceId !== "string" || !INSTANCE_ID_RE.test(r.instanceId) || !machineId
    || typeof r.type !== "string" || !INSTANCE_TYPE_RE.test(r.type)
    || typeof r.volumeGb !== "number" || !Number.isInteger(r.volumeGb) || r.volumeGb < 0 || r.volumeGb > 65_536
    || !isTime(r.startedAt) || stoppedAt === undefined || terminatedAt === undefined || freedAt === undefined
    // Ended before it started: counted as no time at all, so what was spent is unknown.
    || (stoppedAt !== null && stoppedAt < r.startedAt) || (terminatedAt !== null && terminatedAt < r.startedAt)
  ) {
    return null;
  }
  return {
    instanceId: r.instanceId,
    machineId,
    type: r.type,
    volumeGb: r.volumeGb,
    startedAt: r.startedAt,
    // A stop written after the termination (a slower writer's clock, before
    // ledgerTerminated clamped it): it ran until it was terminated, no longer —
    // read as that, never as hours it did not run, nor as an unreadable ledger.
    stoppedAt: stoppedAt !== null && terminatedAt !== null && stoppedAt > terminatedAt ? terminatedAt : stoppedAt,
    terminatedAt,
    ...(typeof r.hostKey === "string" && HOST_KEY_RE.test(r.hostKey) ? { hostKey: r.hostKey } : {}),
    ...(freedAt !== null ? { freedAt } : {}),
  };
}

/**
 * Every entry, each checked. A file that cannot be read or parsed THROWS: what
 * was spent is then unknown — and so does one entry that fails its check (its
 * spending would be left out, and the next write would drop it for good).
 */
export async function readCloudLedger(): Promise<CloudLedgerEntry[]> {
  let raw: string;
  try {
    raw = await fs.readFile(LEDGER_PATH, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === "ENOENT") return [];
    throw new CloudLedgerUnreadable();
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new CloudLedgerUnreadable();
  }
  const rows = parsed && typeof parsed === "object" ? (parsed as { entries?: unknown }).entries : null;
  if (!Array.isArray(rows)) throw new CloudLedgerUnreadable();
  const entries = rows.map(normalizeEntry);
  if (entries.some((e) => e === null)) throw new CloudLedgerUnreadable();
  return entries as CloudLedgerEntry[];
}

async function writeCloudLedger(entries: CloudLedgerEntry[], now: number): Promise<void> {
  let kept = entries.filter((e) => e.terminatedAt === null || now - e.terminatedAt < KEEP_TERMINATED_MS);
  // Over the limit, only entries that no longer count go, oldest first: an
  // instance terminated before this month. Never a live instance's, never this month's.
  let excess = kept.length - MAX_LEDGER_ENTRIES;
  if (excess > 0) kept = kept.filter((e) => !(excess > 0 && prunable(e, now) && excess--));
  const tmp = untraced(`${LEDGER_PATH}.${process.pid}.${crypto.randomBytes(6).toString("hex")}.tmp`);
  try {
    await fs.mkdir(DATA_DIR, { recursive: true });
    await fs.writeFile(tmp, `${JSON.stringify({ version: 1, entries: kept }, null, 2)}\n`, { mode: 0o600 });
    await fs.chmod(tmp, 0o600);
    // The rename is the last step that can fail: once it is done, the change is saved (0600 from the temp file).
    await fs.rename(tmp, LEDGER_PATH);
  } catch (err) {
    await fs.rm(tmp, { force: true }).catch(() => {});
    throw err;
  }
}

const ledgerState = processStore<{ chain: Promise<unknown> }>(`coding-machines-ledger:${LEDGER_PATH}`, () => ({ chain: Promise.resolve() }));

/**
 * Change the ledger: read, `change`, write — one change after another. An
 * unreadable ledger is never written over (it throws CloudLedgerUnreadable).
 */
export function updateCloudLedger<T>(change: (entries: CloudLedgerEntry[]) => T, now: number = Date.now()): Promise<T> {
  const work = async () => {
    const entries = await readCloudLedger();
    const out = change(entries);
    await writeCloudLedger(entries, now);
    return out;
  };
  const next = ledgerState.chain.then(work, work);
  ledgerState.chain = next.then(() => undefined, () => undefined);
  return next;
}

const isOpen = (e: CloudLedgerEntry): boolean => e.stoppedAt === null && e.terminatedAt === null;
/** An entry that no longer counts toward any spending: its instance was terminated before this month. */
const prunable = (e: CloudLedgerEntry, now: number): boolean => e.terminatedAt !== null && e.terminatedAt < cloudMonthOf(now).start;

/** The entry of `instanceId` that is running now, if any. */
export function openLedgerEntry(entries: readonly CloudLedgerEntry[], instanceId: string): CloudLedgerEntry | undefined {
  return entries.find((e) => e.instanceId === instanceId && isOpen(e));
}

/** The pinned host key of `instanceId`, from its latest entry that has one. */
export function ledgerHostKey(entries: readonly CloudLedgerEntry[], instanceId: string): string | null {
  for (let i = entries.length - 1; i >= 0; i--) {
    if (entries[i].instanceId === instanceId && entries[i].hostKey) return entries[i].hostKey!;
  }
  return null;
}

/** An instance started running at `at` (a launch or a start). Opens one entry; a second call while it runs opens none. */
export function ledgerStarted(input: {
  instanceId: string;
  machineId: string;
  type: string;
  volumeGb: number;
  hostKey?: string;
  at: number;
}): Promise<void> {
  return updateCloudLedger((entries) => {
    if (openLedgerEntry(entries, input.instanceId)) return;
    // A full ledger of entries that can still cost — a live instance's; a
    // terminated one's no longer can, whatever its month: refused (the caller
    // ends the instance) rather than an entry the budget could not keep.
    if (entries.filter((e) => e.terminatedAt === null).length >= MAX_LEDGER_ENTRIES) throw new Error("The coding Machines' cloud ledger is full.");
    const hostKey = input.hostKey ?? ledgerHostKey(entries, input.instanceId) ?? undefined;
    entries.push({
      instanceId: input.instanceId,
      machineId: input.machineId,
      type: input.type,
      volumeGb: input.volumeGb,
      startedAt: input.at,
      stoppedAt: null,
      terminatedAt: null,
      ...(hostKey ? { hostKey } : {}),
    });
  }, input.at);
}

/**
 * Whether ledgerStarted has room for one more entry — asked before an AWS
 * start, so a full (or unreadable) ledger refuses the start instead of
 * refusing to count one that already runs. Asked, started and written in one
 * turn across every machine (coding-machines-ec2.ts startTurn).
 */
export async function cloudLedgerHasRoom(): Promise<boolean> {
  try {
    return (await readCloudLedger()).filter((e) => e.terminatedAt === null).length < MAX_LEDGER_ENTRIES;
  } catch {
    return false;
  }
}

/** An instance stopped at `at`: its running entry is closed. */
export function ledgerStopped(instanceId: string, at: number): Promise<void> {
  return updateCloudLedger((entries) => {
    for (const e of entries) if (e.instanceId === instanceId && isOpen(e)) e.stoppedAt = Math.max(at, e.startedAt);
  }, at);
}

/** An instance was terminated at `at`: every entry of it is closed, its disk stops costing. */
export function ledgerTerminated(instanceIds: readonly string[], at: number): Promise<void> {
  if (instanceIds.length === 0) return Promise.resolve();
  const ids = new Set(instanceIds);
  return updateCloudLedger((entries) => {
    for (const e of entries) {
      if (!ids.has(e.instanceId) || e.terminatedAt !== null) continue;
      if (e.stoppedAt === null) e.stoppedAt = Math.max(at, e.startedAt);
      // Never before its own stop (a slower writer's earlier `at`): the row stays one the reader takes.
      e.terminatedAt = Math.max(at, e.startedAt, e.stoppedAt);
    }
  }, at);
}

/** An instance was freed (`at`) or taken again (null): its idle clock. */
export function ledgerFreed(instanceId: string, at: number | null, now: number = Date.now()): Promise<void> {
  return updateCloudLedger((entries) => {
    const open = openLedgerEntry(entries, instanceId);
    if (open) open.freedAt = at;
  }, now);
}

/** The instances the ledger still counts (not terminated), with their machine. */
export function liveLedgerInstances(entries: readonly CloudLedgerEntry[]): Map<string, string> {
  const live = new Map<string, string>();
  for (const e of entries) {
    if (e.terminatedAt === null) live.set(e.instanceId, e.machineId);
    else live.delete(e.instanceId);
  }
  return live;
}
