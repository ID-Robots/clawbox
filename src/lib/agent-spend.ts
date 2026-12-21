/**
 * What each agent of the box spent today and this month, per model
 * (TASK-3707) — the numbers behind Settings → AI Providers → Spend per agent,
 * and the reading the per-agent caps hold an agent to (agent-spend-caps.ts).
 *
 * ONLY METERING THE BOX ALREADY HAS, never an estimate:
 *   - own-key models: the runtime's own token counts of each model call,
 *     priced with the existing table (prime-radiant/cost-rates.ts,
 *     DEFAULT_COST_RATES). A model the table has no rate for is NOT priced at
 *     0: its USD is `null`, "not measured".
 *   - ClawBox AI: calls and tokens are counted, but the credits they cost are
 *     not known on the box — the portal meters credits for the whole account,
 *     never per agent — so `credits` is `null`, "not measured".
 *   - local models (llama.cpp, Ollama, the on-device model, the owner's
 *     External engine): free, 0.
 *   - a call the runtime could not attribute to a provider: "unknown", null.
 *
 * WHO IS AN AGENT. OpenClaw: the core's agent id (`main` by default,
 * openclaw-default-agent.ts `configuredAgentIds`). Hermes: `default` for the
 * root HERMES_HOME, else the profile's directory name under
 * `<HERMES_HOME>/profiles` (e.g. `clawbox-staff-<user>`).
 *
 * WHEN. Days and months are calendar ones in the BOX's time zone (the server
 * process's — /etc/localtime — named in the report), not UTC and not the
 * browser's.
 *
 * Pure: no I/O. agent-spend-server.ts reads the runtimes.
 */

import { LOCAL_AI_PROVIDER_IDS } from "@/lib/ai-cloud-lock-shared";
import { DEFAULT_COST_RATES, estimateUsd, type CostRates, type ModelRate } from "@/lib/prime-radiant/cost-rates";

export type SpendRuntime = "openclaw" | "hermes";

/** Who is billed for a call: ClawBox AI credits, the owner's own key (USD), nobody (local), or not known. */
export type SpendKind = "clawai" | "own-key" | "local" | "unknown";

/** One agent × model total from the runtime's record, before it is priced. */
export interface RawSpendRow {
  agentId: string;
  provider: string;
  model: string;
  /** The endpoint the calls went to, where the record names it (Hermes). */
  baseUrl?: string;
  calls: number;
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  /**
   * Conversations used in the period that also ran outside it (Hermes keeps
   * one total per conversation and model): how much of them falls inside
   * cannot be told, so none of it is in the numbers above.
   */
  unmeasured: number;
}

export interface SpendRow {
  provider: string;
  model: string;
  /** The endpoint, where the record names it (Hermes): two endpoints of one provider and model stay two rows. */
  baseUrl?: string;
  kind: SpendKind;
  calls: number;
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  unmeasured: number;
  /** USD of an own-key model; 0 for a local one; null = not measured (no rate, or not USD-billed). */
  usd: number | null;
  /** ClawBox AI credits; 0 for a local model; null = not measured. */
  credits: number | null;
}

export interface SpendTotals {
  calls: number;
  tokens: number;
  /** Own-key USD that WAS measured. */
  usd: number;
  /** False when some own-key (or unattributed) spend in the period has no USD figure. */
  usdComplete: boolean;
  /** ClawBox AI credits that WERE measured. */
  credits: number;
  /** False when some ClawBox AI (or unattributed) spend in the period has no credit figure. */
  creditsComplete: boolean;
}

export interface SpendPeriod {
  rows: SpendRow[];
  totals: SpendTotals;
}

export interface AgentSpend {
  agentId: string;
  today: SpendPeriod;
  month: SpendPeriod;
}

export interface SpendReport {
  runtime: SpendRuntime;
  /** The IANA zone days and months are counted in. */
  timeZone: string;
  /** Today, `YYYY-MM-DD`, in `timeZone`. */
  day: string;
  /** This month, `YYYY-MM`, in `timeZone`. */
  month: string;
  agents: AgentSpend[];
  /** What could not be read, for the owner (and support). */
  notes: string[];
  /** False when part of a runtime's record could not be read. */
  complete: boolean;
  /** When the numbers were read (epoch ms). */
  measuredAt: number;
}

// ── Days and months in the box's time zone ──────────────────────────────────

const pad = (n: number) => String(n).padStart(2, "0");

/** The wall-clock fields of `ms` in `timeZone`. */
function zonedFields(ms: number, timeZone: string): { y: number; m: number; d: number; h: number; mi: number; s: number } {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone,
    hourCycle: "h23",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  }).formatToParts(new Date(ms));
  const get = (type: string) => Number(parts.find((p) => p.type === type)?.value ?? 0);
  return { y: get("year"), m: get("month"), d: get("day"), h: get("hour") % 24, mi: get("minute"), s: get("second") };
}

/** How far `timeZone`'s wall clock is ahead of UTC at `ms`. */
function zoneOffsetMs(ms: number, timeZone: string): number {
  const f = zonedFields(ms, timeZone);
  const wall = Date.UTC(f.y, f.m - 1, f.d, f.h, f.mi, f.s);
  return wall - Math.floor(ms / 1000) * 1000;
}

const dayKey = (f: { y: number; m: number; d: number }) => `${f.y}-${pad(f.m)}-${pad(f.d)}`;

/** The first instant of y-m-d on the wall clock of `timeZone` (00:00, or later where the clock skips midnight). */
function zonedMidnight(y: number, m: number, d: number, timeZone: string): number {
  const wall = Date.UTC(y, m - 1, d);
  let at = wall - zoneOffsetMs(wall, timeZone);
  // Twice: the offset at the guess can differ from the offset at midnight across a DST change.
  at = wall - zoneOffsetMs(at, timeZone);
  // Where DST starts AT midnight (Santiago, Asunción) 00:00 never happens and
  // the guess reads 23:00 the day before: the day starts at the jump.
  const target = dayKey({ y, m, d });
  for (let i = 0; i < 16 && dayKey(zonedFields(at, timeZone)) < target; i++) at += 15 * 60_000;
  return at;
}

/** A zone the runtime knows, else UTC. */
export function validTimeZone(timeZone: string | null | undefined): string {
  if (!timeZone) return "UTC";
  try {
    new Intl.DateTimeFormat("en-US", { timeZone });
    return timeZone;
  } catch {
    return "UTC";
  }
}

export interface SpendPeriods {
  timeZone: string;
  day: string;
  month: string;
  dayStartMs: number;
  monthStartMs: number;
  nowMs: number;
}

/** Today and this month in `timeZone`, as keys and as their first instants. */
export function spendPeriods(nowMs: number, timeZone: string): SpendPeriods {
  const tz = validTimeZone(timeZone);
  const f = zonedFields(nowMs, tz);
  return {
    timeZone: tz,
    day: dayKey(f),
    month: `${f.y}-${pad(f.m)}`,
    dayStartMs: zonedMidnight(f.y, f.m, f.d, tz),
    monthStartMs: zonedMidnight(f.y, f.m, 1, tz),
    nowMs,
  };
}

// ── Who pays for a call ─────────────────────────────────────────────────────

const normalizeUrl = (url: string) => url.trim().toLowerCase().replace(/\/+$/, "");

/** Is `url` one of the ClawBox AI proxies (or a path under one)? */
export function isClawboxAiUrl(url: string | null | undefined, clawaiUrls: readonly string[]): boolean {
  if (typeof url !== "string" || !url.trim()) return false;
  const u = normalizeUrl(url);
  return clawaiUrls.some((base) => {
    const b = normalizeUrl(base);
    return b !== "" && (u === b || u.startsWith(`${b}/`));
  });
}

export interface SpendClassifier {
  /** Provider ids the runtime's config points at a ClawBox AI proxy (OpenClaw's `deepseek`, its image lane). */
  clawaiProviders: ReadonlySet<string>;
  /** The ClawBox AI proxy URLs. */
  clawaiUrls: readonly string[];
}

/**
 * Who pays for calls to `provider` (at `baseUrl` where the record names it).
 * Local is decided by the provider id alone, as the rest of the box decides it
 * (`isLocalAiModelRef`). OpenClaw's `deepseek` is ClawBox AI only when its
 * configured endpoint is the ClawBox AI proxy: the owner's own DeepSeek key
 * uses the same provider id.
 */
export function classifySpend(provider: string, baseUrl: string | undefined, c: SpendClassifier): SpendKind {
  const p = provider.trim().toLowerCase().replace(/^custom:/, "");
  if (!p || p === "unknown") return "unknown";
  if (LOCAL_AI_PROVIDER_IDS.includes(p)) return "local";
  if (p === "clawai" || c.clawaiProviders.has(p) || isClawboxAiUrl(baseUrl, c.clawaiUrls)) return "clawai";
  return "own-key";
}

// ── Prices ──────────────────────────────────────────────────────────────────

/** The table's rate for `model`, by its id or by the id after a `vendor/` prefix. Null when it has none. */
export function rateFor(model: string, rates: CostRates = DEFAULT_COST_RATES): { key: string; rate: ModelRate } | null {
  const candidates = [model, model.split("/").pop() ?? ""];
  for (const key of candidates) {
    const rate = key ? rates.models[key] : undefined;
    if (rate) return { key, rate };
  }
  return null;
}

/** A raw row priced: USD for an own-key model with a rate, free for a local one, null wherever nothing measures it. */
export function priceRow(raw: RawSpendRow, kind: SpendKind, rates: CostRates = DEFAULT_COST_RATES): SpendRow {
  let usd: number | null = null;
  let credits: number | null = null;
  const tokens = raw.input + raw.output + raw.cacheRead + raw.cacheWrite;
  // Only conversations it cannot split (Hermes): nothing here was measured, so no figure, not $0.
  const nothingMeasured = raw.calls === 0 && tokens === 0 && raw.unmeasured > 0;
  if (kind === "local") {
    usd = 0;
    credits = 0;
  } else if (kind === "own-key" && tokens === 0 && raw.unmeasured === 0) {
    // Calls that used no tokens cost nothing at any per-token rate: measured, $0.
    usd = 0;
  } else if (kind === "own-key" && !nothingMeasured) {
    const found = rateFor(raw.model, rates);
    if (found) {
      usd = estimateUsd(found.key, {
        // Cache writes are prompt tokens too; the table has no separate write rate.
        promptTokens: raw.input + raw.cacheRead + raw.cacheWrite,
        completionTokens: raw.output,
        cacheHitTokens: raw.cacheRead,
      }, rates);
    }
  }
  return {
    provider: raw.provider,
    model: raw.model,
    ...(raw.baseUrl ? { baseUrl: raw.baseUrl } : {}),
    kind,
    calls: raw.calls,
    input: raw.input,
    output: raw.output,
    cacheRead: raw.cacheRead,
    cacheWrite: raw.cacheWrite,
    unmeasured: raw.unmeasured,
    usd,
    credits,
  };
}

const rowKey = (r: { agentId: string; provider: string; model: string; baseUrl?: string }) =>
  `${r.agentId}\u0000${r.provider}\u0000${r.model}\u0000${r.baseUrl ?? ""}`;

/** Two sets of raw rows added together (a month = the days before today + today). */
export function addRawRows(a: readonly RawSpendRow[], b: readonly RawSpendRow[]): RawSpendRow[] {
  const sums = new Map<string, RawSpendRow>();
  for (const r of [...a, ...b]) {
    const key = rowKey(r);
    const row = sums.get(key);
    if (!row) {
      sums.set(key, { ...r });
      continue;
    }
    row.calls += r.calls;
    row.input += r.input;
    row.output += r.output;
    row.cacheRead += r.cacheRead;
    row.cacheWrite += r.cacheWrite;
    row.unmeasured += r.unmeasured;
  }
  return [...sums.values()];
}

/** One period's totals. */
export function spendTotals(rows: readonly SpendRow[]): SpendTotals {
  const totals: SpendTotals = { calls: 0, tokens: 0, usd: 0, usdComplete: true, credits: 0, creditsComplete: true };
  for (const r of rows) {
    totals.calls += r.calls;
    totals.tokens += r.input + r.output + r.cacheRead + r.cacheWrite;
    if (r.kind === "own-key" || r.kind === "unknown") {
      if (r.usd === null || r.unmeasured > 0) totals.usdComplete = false;
      if (r.usd !== null) totals.usd += r.usd;
    }
    if (r.kind === "clawai" || r.kind === "unknown") {
      if (r.credits === null || r.unmeasured > 0) totals.creditsComplete = false;
      if (r.credits !== null) totals.credits += r.credits;
    }
  }
  totals.usd = Math.round(totals.usd * 1_000_000) / 1_000_000;
  return totals;
}

const KIND_ORDER: Record<SpendKind, number> = { "own-key": 0, clawai: 1, unknown: 2, local: 3 };

/**
 * OpenClaw's own transcript entries — a delivery mirror, an automation result —
 * are assistant messages under the provider `openclaw` with no tokens: no model
 * was asked, so they are not spend.
 */
const isRuntimeEntry = (r: RawSpendRow) =>
  r.provider === "openclaw" && r.input + r.output + r.cacheRead + r.cacheWrite === 0 && r.unmeasured === 0;

function period(raw: readonly RawSpendRow[], agentId: string, kindOf: (r: RawSpendRow) => SpendKind, rates: CostRates): SpendPeriod {
  const rows = raw
    .filter((r) => r.agentId === agentId && !isRuntimeEntry(r))
    .map((r) => priceRow(r, kindOf(r), rates))
    .sort((a, b) => (b.usd ?? -1) - (a.usd ?? -1)
      || KIND_ORDER[a.kind] - KIND_ORDER[b.kind]
      || (b.input + b.output) - (a.input + a.output)
      || `${a.provider}/${a.model}`.localeCompare(`${b.provider}/${b.model}`));
  return { rows, totals: spendTotals(rows) };
}

/**
 * Every agent's today and this month. `agentIds` are the runtime's agents in
 * their own order; an agent that is gone from the runtime but spent this
 * month is listed after them.
 */
export function buildAgentSpend(
  agentIds: readonly string[],
  today: readonly RawSpendRow[],
  month: readonly RawSpendRow[],
  kindOf: (r: RawSpendRow) => SpendKind,
  rates: CostRates = DEFAULT_COST_RATES,
): AgentSpend[] {
  const ids = [...new Set(agentIds)];
  for (const r of [...month, ...today]) if (!ids.includes(r.agentId)) ids.push(r.agentId);
  return ids.map((agentId) => ({
    agentId,
    today: period(today, agentId, kindOf, rates),
    month: period(month, agentId, kindOf, rates),
  }));
}

/** USD the way the card writes it: cents, and enough digits below a cent to not show $0.00 for a real spend. */
export function formatUsd(usd: number): string {
  if (usd === 0) return "$0.00";
  if (Math.abs(usd) < 0.01) return `$${usd.toFixed(4)}`;
  return `$${usd.toFixed(2)}`;
}

/** A token count the way the card writes it (1.2k, 3.4M). */
export function formatTokens(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(n >= 10_000_000 ? 0 : 1)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(n >= 10_000 ? 0 : 1)}k`;
  return String(n);
}
