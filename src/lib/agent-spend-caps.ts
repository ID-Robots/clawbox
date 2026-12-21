/**
 * Per-agent spending caps (TASK-3706): the owner sets, for each agent, a daily
 * and a monthly cap — in credits for ClawBox AI, in USD for models on their own
 * keys. At 80% of a cap the owner gets ONE desktop notice per period; at 100%
 * the agent's next model call on that kind of model is refused, with the
 * reason in its chat, until the owner raises the cap or the period ends. An
 * agent with no cap is never checked at all.
 *
 * A cap is held against the spend agent-spend.ts MEASURES, never an estimate:
 *   - a period whose measured part already reaches the cap is reached;
 *   - a period with spend that is NOT MEASURED (a model with no rate, ClawBox
 *     AI credits — which the box cannot see per agent) can only be held to
 *     the part that is: the cap is then "not checkable" past it, and the card
 *     says so beside the field. A refusal is never made on a number the box
 *     did not measure.
 *   - local models are free and never refused.
 *
 * The caps live in data/agent-spend-caps.json, keyed by runtime and agent id
 * (the identity agent-spend.ts defines), so the runtimes' own plugins — the
 * one place each runtime's model calls pass through — can tell from the file
 * alone that an agent has no cap and stay out of its way.
 *
 * Pure.
 */

import { formatUsd, type AgentSpend, type SpendKind, type SpendPeriods, type SpendRuntime } from "@/lib/agent-spend";

export const CAP_FIELDS = ["dailyUsd", "monthlyUsd", "dailyCredits", "monthlyCredits"] as const;
export type CapField = (typeof CAP_FIELDS)[number];

/** One agent's caps; null = no cap. */
export type AgentCaps = Record<CapField, number | null>;

export interface CapsFile {
  version: 1;
  runtimes: Partial<Record<SpendRuntime, Record<string, AgentCaps>>>;
}

/** The share of a cap at which the owner is told. */
export const NOTICE_AT = 0.8;
/** The largest cap the card takes (in USD or credits). */
export const MAX_CAP = 1_000_000;
const AGENT_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/;

export const NO_CAPS: AgentCaps = Object.freeze({ dailyUsd: null, monthlyUsd: null, dailyCredits: null, monthlyCredits: null });

const FIELD_META: Record<CapField, { period: "day" | "month"; unit: "usd" | "credits" }> = {
  dailyUsd: { period: "day", unit: "usd" },
  monthlyUsd: { period: "month", unit: "usd" },
  dailyCredits: { period: "day", unit: "credits" },
  monthlyCredits: { period: "month", unit: "credits" },
};

function capValue(v: unknown): number | null {
  return typeof v === "number" && Number.isFinite(v) && v > 0 && v <= MAX_CAP ? v : null;
}

export function isAgentId(v: unknown): v is string {
  return typeof v === "string" && AGENT_ID_RE.test(v);
}

/** One agent's caps read leniently: anything that is not a positive number is no cap. */
export function readAgentCaps(raw: unknown): AgentCaps {
  const r = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  return Object.fromEntries(CAP_FIELDS.map((f) => [f, capValue(r[f])])) as AgentCaps;
}

export const hasAnyCap = (caps: AgentCaps | null | undefined): boolean => !!caps && CAP_FIELDS.some((f) => caps[f] !== null);

/** The caps file read leniently: an unreadable or foreign file is no caps at all. */
export function readCapsFile(raw: unknown): CapsFile {
  const out: CapsFile = { version: 1, runtimes: {} };
  const runtimes = raw && typeof raw === "object" ? (raw as { runtimes?: unknown }).runtimes : undefined;
  if (!runtimes || typeof runtimes !== "object") return out;
  for (const runtime of ["openclaw", "hermes"] as const) {
    const agents = (runtimes as Record<string, unknown>)[runtime];
    if (!agents || typeof agents !== "object") continue;
    const kept: Record<string, AgentCaps> = {};
    for (const [agentId, caps] of Object.entries(agents as Record<string, unknown>)) {
      const read = readAgentCaps(caps);
      if (isAgentId(agentId) && hasAnyCap(read)) kept[agentId] = read;
    }
    if (Object.keys(kept).length) out.runtimes[runtime] = kept;
  }
  return out;
}

export function capsOf(file: CapsFile, runtime: SpendRuntime, agentId: string): AgentCaps | null {
  const caps = file.runtimes[runtime]?.[agentId];
  return caps && hasAnyCap(caps) ? caps : null;
}

/** The file with one agent's caps replaced (all null removes the agent). */
export function withAgentCaps(file: CapsFile, runtime: SpendRuntime, agentId: string, caps: AgentCaps): CapsFile {
  const agents = { ...(file.runtimes[runtime] ?? {}) };
  if (hasAnyCap(caps)) agents[agentId] = caps;
  else delete agents[agentId];
  const runtimes = { ...file.runtimes };
  if (Object.keys(agents).length) runtimes[runtime] = agents;
  else delete runtimes[runtime];
  return { version: 1, runtimes };
}

/**
 * The owner's save, read STRICTLY: `{ agentId, caps: { dailyUsd, … } }`, each
 * cap a positive number or null/absent for none. A malformed one is refused
 * whole with the reason, never repaired.
 */
export function parseCapsSave(body: unknown): { ok: true; agentId: string; caps: AgentCaps } | { ok: false; error: string } {
  if (!body || typeof body !== "object") return { ok: false, error: "The body must be an object." };
  const { agentId, caps } = body as { agentId?: unknown; caps?: unknown };
  if (!isAgentId(agentId)) return { ok: false, error: "agentId is not an agent id." };
  if (!caps || typeof caps !== "object" || Array.isArray(caps)) return { ok: false, error: "caps must be an object." };
  const out = { ...NO_CAPS };
  for (const [key, value] of Object.entries(caps as Record<string, unknown>)) {
    if (!(CAP_FIELDS as readonly string[]).includes(key)) return { ok: false, error: `"${key.slice(0, 40)}" is not a cap.` };
    if (value === null || value === undefined) continue;
    const n = capValue(value);
    if (n === null) return { ok: false, error: `${key} must be a number above 0 and at most ${MAX_CAP}.` };
    out[key as CapField] = n;
  }
  return { ok: true, agentId, caps: out };
}

export interface CapCheck {
  field: CapField;
  period: "day" | "month";
  unit: "usd" | "credits";
  cap: number;
  /** What was measured in the period (the part that is, when not all of it is). */
  used: number;
  /** False when part of the period's spend of this kind is not measured. */
  complete: boolean;
  /** used / cap, in percent, rounded down; at most MAX_PERCENT. */
  percent: number;
  /** Owed the 80% notice. */
  warn: boolean;
  /** The cap is reached: calls on this kind of model are refused. */
  reached: boolean;
}

/**
 * Where the shown percent stops. A save takes any cap above 0, and a spend far
 * over a tiny one must not overflow to Infinity, which JSON sends as null.
 */
const MAX_PERCENT = 1_000_000;

/** Every cap the agent has, against what it spent. An agent with no spend record spent nothing. */
export function evaluateCaps(caps: AgentCaps, spend: AgentSpend | undefined): CapCheck[] {
  const checks: CapCheck[] = [];
  for (const field of CAP_FIELDS) {
    const cap = caps[field];
    if (cap === null) continue;
    const { period, unit } = FIELD_META[field];
    const totals = spend ? (period === "day" ? spend.today.totals : spend.month.totals) : null;
    const used = totals ? (unit === "usd" ? totals.usd : totals.credits) : 0;
    const complete = totals ? (unit === "usd" ? totals.usdComplete : totals.creditsComplete) : true;
    // To 9 decimals: binary fractions must not put $0.60 of a $0.75 cap under 80%.
    const ratio = Math.round((used / cap) * 1e9) / 1e9;
    checks.push({
      field,
      period,
      unit,
      cap,
      used,
      complete,
      percent: Math.min(Math.floor(Math.round(ratio * 1e11) / 1e9), MAX_PERCENT),
      warn: ratio >= NOTICE_AT,
      reached: ratio >= 1,
    });
  }
  return checks;
}

/** The cap unit a call of this kind is held to; null for a call no cap applies to (local, unknown). */
export function unitFor(kind: SpendKind): "usd" | "credits" | null {
  if (kind === "own-key") return "usd";
  if (kind === "clawai") return "credits";
  return null;
}

/** The reached cap that refuses a call of this kind, or null when the call may go. */
export function blockingCap(checks: readonly CapCheck[], kind: SpendKind): CapCheck | null {
  const unit = unitFor(kind);
  if (!unit) return null;
  // The day's first: it is the one that lifts soonest, and so the one to name.
  return checks.find((c) => c.unit === unit && c.reached && c.period === "day")
    ?? checks.find((c) => c.unit === unit && c.reached)
    ?? null;
}

/** The key one 80% notice is remembered under: per agent, cap, period and cap amount (a raised cap warns again). */
export function noticeKey(runtime: SpendRuntime, agentId: string, check: CapCheck, periods: Pick<SpendPeriods, "day" | "month">): string {
  return `${runtime}:${agentId}:${check.field}:${check.period === "day" ? periods.day : periods.month}:${check.cap}`;
}

/**
 * Is a remembered notice key about the given day or month, or a later one?
 * (Older ones are dropped; a later one is kept, as a report read before a
 * midnight must not drop the notice already sent for the new day.)
 */
export function noticeKeyCurrent(key: string, periods: Pick<SpendPeriods, "day" | "month">): boolean {
  const parts = key.split(":");
  const period = parts[parts.length - 2];
  // `YYYY-MM-DD` and `YYYY-MM` compare in calendar order as strings.
  return period === periods.day || period === periods.month || period > periods.day;
}

export type Translate = (key: string, params?: Record<string, string | number>) => string;

/** An amount in its cap's unit. */
export function formatCapAmount(unit: "usd" | "credits", amount: number, t: Translate): string {
  return unit === "usd" ? formatUsd(amount) : t("agentSpend.credits", { count: Math.round(amount * 100) / 100 });
}

/**
 * The owner's desktop notice for a cap at 80% or more. It names no agent and
 * no amount: the notice ring is read by the desktops of the box's other users
 * too and by the MCP bearer, while spend and caps are the owner's (the card
 * shows them).
 */
export function noticeText(check: CapCheck, t: Translate): string {
  return t(check.period === "day" ? "agentSpend.noticeDay" : "agentSpend.noticeMonth");
}

/** What the agent's chat shows when a call is refused. */
export function refusalText(check: CapCheck, t: Translate): string {
  return t(check.period === "day" ? "agentSpend.refusedDay" : "agentSpend.refusedMonth", {
    used: formatCapAmount(check.unit, check.used, t),
    cap: formatCapAmount(check.unit, check.cap, t),
  });
}
