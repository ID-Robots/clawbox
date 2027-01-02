/**
 * Server side of the per-agent spend (TASK-3707): reads the ACTIVE runtime's
 * own record of its model calls and hands it to agent-spend.ts to price.
 *
 *   OpenClaw — every agent database, read-only, the way `clawbox tokens
 *     --source db` reads it (scripts/openclaw-token-usage.mjs). The days of
 *     this month before today do not change, so they are read once a day; a
 *     refresh reads today only.
 *   Hermes — each profile's state.db `session_model_usage` (the root
 *     HERMES_HOME is agent `default`, `<HERMES_HOME>/profiles/<name>` is agent
 *     `<name>`).
 *
 * The reading runs in a child process (scripts/agent-spend-scan.mjs): a scan
 * of a multi-GB agent database is synchronous SQLite work that must never hold
 * the web server's event loop.
 *
 * {@link readAgentSpend} is the ONE function the rest of the server reads
 * spend through — the Settings card's route and the caps' gate alike — so
 * both always show and enforce the same numbers.
 *
 * SERVER ONLY.
 */

import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "./runtime-path";
import {
  addRawRows,
  buildAgentSpend,
  classifySpend,
  isClawboxAiUrl,
  spendPeriods,
  validTimeZone,
  type RawSpendRow,
  type SpendClassifier,
  type SpendPeriods,
  type SpendReport,
  type SpendRuntime,
} from "@/lib/agent-spend";
import { CLAWBOX_AI_PROXY_URLS, clawboxAiProxyUrl } from "@/lib/clawbox-ai-models";
import { isClawboxAiToken } from "@/lib/clawai-token";
import { CONFIG_ROOT } from "@/lib/config-store";
import { getActiveHarness } from "@/lib/harness";
import { hermesHome } from "@/lib/hermes-env";
import { configuredAgentIds } from "@/lib/openclaw-default-agent";
import { isPersonProfile } from "@/lib/org-staff-policy";

/** What one scan window answered. */
export interface ScanWindow {
  rows: RawSpendRow[];
  notes: string[];
  complete: boolean;
}

export interface ScanRequest {
  runtime: SpendRuntime;
  windows: Array<{ key: string; startMs: number; endMs: number }>;
  stateDir?: string;
  agents?: Array<{ agentId: string; dbPath: string }>;
}

export interface AgentSpendDeps {
  runtime(): SpendRuntime | Promise<SpendRuntime>;
  timeZone(): string;
  now(): number;
  /** The OpenClaw state dir (`~/.openclaw`). */
  openclawStateDir(): string;
  /** The parsed openclaw.json, `{}` when unreadable. */
  readOpenclawConfig(): Promise<unknown>;
  hermesHome(): string;
  runScan(req: ScanRequest): Promise<Record<string, ScanWindow>>;
}

const SCAN_TIMEOUT_MS = 120_000;
const PROFILE_RE = /^[A-Za-z0-9._-]{1,64}$/;

function boxTimeZone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
  } catch {
    return "UTC";
  }
}

/** OpenClaw's home, resolved the way openclaw-config.ts resolves it. */
function openclawStateDir(): string {
  return process.env.CLAWBOX_OPENCLAW_HOME
    || process.env.OPENCLAW_HOME
    || path.join(process.env.HOME || "/home/clawbox", ".openclaw");
}

/** Run scripts/agent-spend-scan.mjs on the request and read its answer. */
function runScanChild(req: ScanRequest): Promise<Record<string, ScanWindow>> {
  const script = path.join(CONFIG_ROOT, "scripts", "agent-spend-scan.mjs");
  return new Promise((resolve, reject) => {
    execFile(
      process.execPath,
      [script, JSON.stringify(req)],
      { timeout: SCAN_TIMEOUT_MS, maxBuffer: 64 * 1024 * 1024, env: { ...process.env, NO_COLOR: "1" } },
      (err, stdout, stderr) => {
        if (err) {
          reject(new Error(`${String(stderr || err.message).trim().split("\n").pop()?.slice(0, 300) || "spend scan failed"}`));
          return;
        }
        try {
          resolve((JSON.parse(stdout) as { windows: Record<string, ScanWindow> }).windows);
        } catch {
          reject(new Error("the spend scan printed no JSON"));
        }
      },
    );
  });
}

/**
 * The runtime whose agents are metered and capped: the ACTIVE harness — the
 * owner's persisted choice on a dual box, the edition's own on a single one.
 * Not "is Hermes installed": a dual box running OpenClaw has Hermes too.
 */
export function activeSpendRuntime(): Promise<SpendRuntime> {
  return getActiveHarness();
}

const DEFAULT_DEPS: AgentSpendDeps = {
  runtime: activeSpendRuntime,
  timeZone: boxTimeZone,
  now: () => Date.now(),
  openclawStateDir,
  readOpenclawConfig: async () => {
    const { readConfig } = await import("@/lib/openclaw-config");
    return readConfig();
  },
  hermesHome,
  runScan: runScanChild,
};

function isRecord(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

/** The ClawBox AI proxies, this box's own (env) first. */
export function clawaiUrls(): string[] {
  return [...new Set([clawboxAiProxyUrl(), ...CLAWBOX_AI_PROXY_URLS])];
}

/** OpenClaw: which configured providers are ClawBox AI — an endpoint on the proxy, or a `claw_` portal token. */
export function openclawClassifier(config: unknown, urls: readonly string[] = clawaiUrls()): SpendClassifier {
  const providers = isRecord(config) && isRecord(config.models) && isRecord(config.models.providers) ? config.models.providers : {};
  const clawai = new Set<string>();
  for (const [id, entry] of Object.entries(providers)) {
    if (!isRecord(entry)) continue;
    const baseUrl = typeof entry.baseUrl === "string" ? entry.baseUrl : "";
    const apiKey = typeof entry.apiKey === "string" ? entry.apiKey : "";
    if (isClawboxAiUrl(baseUrl, urls) || isClawboxAiToken(apiKey)) clawai.add(id.toLowerCase());
  }
  return { clawaiProviders: clawai, clawaiUrls: urls };
}

/**
 * Hermes' agents: `default` (the root home) and every profile, each with its
 * state.db. A person who is not the owner talks to the box's own assistant,
 * only with a store of their own: their database is `default`'s too.
 */
export function hermesAgents(home: string): Array<{ agentId: string; dbPath: string }> {
  const agents = [{ agentId: "default", dbPath: path.join(home, "state.db") }];
  let names: string[] = [];
  try {
    names = fs.readdirSync(path.join(home, "profiles"), { withFileTypes: true })
      .filter((e) => e.isDirectory() && PROFILE_RE.test(e.name) && !e.name.startsWith("."))
      .map((e) => e.name)
      .sort();
  } catch {
    // No profiles: the root home alone.
  }
  for (const name of names) agents.push({ agentId: isPersonProfile(name) ? "default" : name, dbPath: path.join(home, "profiles", name, "state.db") });
  return agents;
}

const existing = (agents: Array<{ agentId: string; dbPath: string }>) =>
  agents.filter(({ dbPath }) => {
    try {
      return fs.statSync(dbPath).isFile();
    } catch (err) {
      // Not there yet: nothing spent. Any other failure goes to the scan, which
      // notes the database it could not read and calls the windows incomplete.
      const code = (err as NodeJS.ErrnoException).code;
      return code !== "ENOENT" && code !== "ENOTDIR";
    }
  });

/**
 * `prev`, a reading of an earlier day of the same month, standing in for
 * today's: its month as it was read, nothing spent today yet. Null when it is
 * another runtime's, zone's or month's.
 */
function monthSoFar(prev: SpendReport | null, runtime: SpendRuntime, periods: SpendPeriods): SpendReport | null {
  if (!prev || prev.runtime !== runtime || prev.timeZone !== periods.timeZone) return null;
  if (prev.month !== periods.month || prev.day >= periods.day) return null;
  const nothingToday = (agentId: string) => buildAgentSpend([agentId], [], [], () => "local")[0].today;
  return { ...prev, day: periods.day, agents: prev.agents.map((a) => ({ ...a, today: nothingToday(a.agentId) })) };
}

interface ReaderState {
  /**
   * The last reading of each runtime: the gate reads the runtime whose plugin
   * asks, so a read of the other one (the card, the sweep, during a switch)
   * must not take its stand-in away.
   */
  last: Partial<Record<SpendRuntime, SpendReport>>;
  /** The readings running or queued, by the runtime, day and zone each was started for. */
  pending: Map<string, Promise<SpendReport>>;
  /** The reading queued last: a new one starts after it, so two scans never run at once. */
  tail: Promise<unknown>;
  /** OpenClaw: this month's days before today, read once per day. */
  before: { runtime: SpendRuntime; day: string; timeZone: string; window: ScanWindow } | null;
}

export interface ReadAgentSpendOptions {
  /** A report at most this old is answered as it is (default 15 s). */
  maxAgeMs?: number;
  /**
   * Wait at most this long for a refresh, then answer the last report of the
   * same day instead (the caps' gate: a model call is not held on a slow scan)
   * — on a new day, the previous day's month with nothing spent today.
   */
  waitMs?: number;
  /**
   * The runtime to read, resolved once by a caller that also reads that
   * runtime's caps (the gate, the 80% sweep), so caps and metering never part
   * on a switch in between. Default: the active runtime now.
   */
  runtime?: SpendRuntime;
}

export function createAgentSpendReader(deps: AgentSpendDeps = DEFAULT_DEPS) {
  const state: ReaderState = { last: {}, pending: new Map(), tail: Promise.resolve(), before: null };

  async function measure(runtime: SpendRuntime, nowMs: number): Promise<SpendReport> {
    const periods = spendPeriods(nowMs, validTimeZone(deps.timeZone()));
    const today = { key: "today", startMs: periods.dayStartMs, endMs: nowMs };
    let agentIds: string[];
    let todayWin: ScanWindow;
    let monthWin: ScanWindow;
    let classifier: SpendClassifier;
    if (runtime === "hermes") {
      const all = hermesAgents(deps.hermesHome());
      agentIds = all.map((a) => a.agentId);
      classifier = { clawaiProviders: new Set(), clawaiUrls: clawaiUrls() };
      const agents = existing(all);
      // Up to the period's end, not nowMs: usage Hermes records while the scan
      // runs is still this period's, not a conversation that ran past the
      // window; one started after midnight is the next period's.
      const dayEnd = spendPeriods(periods.dayStartMs + 26 * 3_600_000, periods.timeZone).dayStartMs - 1;
      const monthEnd = spendPeriods(periods.monthStartMs + 32 * 86_400_000, periods.timeZone).monthStartMs - 1;
      const windows = agents.length
        ? await deps.runScan({ runtime, agents, windows: [{ ...today, endMs: dayEnd }, { key: "month", startMs: periods.monthStartMs, endMs: monthEnd }] })
        : {};
      // `default` may have several stores (hermesAgents): one row per model again.
      const merged = (window: ScanWindow | undefined): ScanWindow => (window ? { ...window, rows: addRawRows(window.rows, []) } : { rows: [], notes: [], complete: true });
      todayWin = merged(windows.today);
      monthWin = merged(windows.month);
    } else {
      const config = await deps.readOpenclawConfig();
      agentIds = configuredAgentIds(config);
      classifier = openclawClassifier(config);
      const stateDir = deps.openclawStateDir();
      const windows: ScanRequest["windows"] = [today];
      const needBefore = periods.monthStartMs < periods.dayStartMs
        && !(state.before?.runtime === runtime && state.before.day === periods.day && state.before.timeZone === periods.timeZone);
      if (needBefore) windows.push({ key: "before", startMs: periods.monthStartMs, endMs: periods.dayStartMs - 1 });
      const answer = await deps.runScan({ runtime, stateDir, windows });
      todayWin = answer.today ?? { rows: [], notes: [], complete: true };
      const readBefore = answer.before ?? { rows: [], notes: [], complete: true };
      // Kept for the day only when it was read in full: a database that could
      // not be read this time is read again on the next refresh.
      if (needBefore && readBefore.complete) state.before = { runtime, day: periods.day, timeZone: periods.timeZone, window: readBefore };
      const before = periods.monthStartMs >= periods.dayStartMs
        ? { rows: [], notes: [], complete: true }
        : needBefore ? readBefore : state.before?.window ?? { rows: [], notes: [], complete: true };
      monthWin = {
        rows: addRawRows(before.rows, todayWin.rows),
        notes: [...before.notes, ...todayWin.notes],
        complete: before.complete && todayWin.complete,
      };
    }
    const kindOf = (r: RawSpendRow) => classifySpend(r.provider, r.baseUrl, classifier);
    return {
      runtime,
      timeZone: periods.timeZone,
      day: periods.day,
      month: periods.month,
      agents: buildAgentSpend(agentIds, todayWin.rows, monthWin.rows, kindOf),
      notes: [...new Set([...todayWin.notes, ...monthWin.notes])],
      complete: todayWin.complete && monthWin.complete,
      measuredAt: nowMs,
    };
  }

  /**
   * A reading for the runtime, day and zone: the one running or queued for the
   * same, else a new one — after the last one queued, so two scans never run
   * at once — and never a reading of another day, zone or runtime.
   */
  function refresh(runtime: SpendRuntime, day: string, timeZone: string, nowMs: number): Promise<SpendReport> {
    const key = `${runtime}\u0000${day}\u0000${timeZone}`;
    const queued = state.pending.get(key);
    if (queued) return queued;
    const report = state.tail.catch(() => undefined).then(() => measure(runtime, Math.max(nowMs, deps.now()))).then((r) => {
      state.last[runtime] = r;
      return r;
    });
    state.pending.set(key, report);
    state.tail = report;
    void report.catch(() => undefined).finally(() => {
      if (state.pending.get(key) === report) state.pending.delete(key);
    });
    return report;
  }

  /**
   * Every agent of the active runtime, today and this month, per model. A
   * report younger than `maxAgeMs` is answered without reading again.
   */
  async function readAgentSpend(opts: ReadAgentSpendOptions = {}): Promise<SpendReport> {
    const maxAgeMs = opts.maxAgeMs ?? 15_000;
    const nowMs = deps.now();
    const runtime = opts.runtime ?? await deps.runtime();
    const periods = spendPeriods(nowMs, validTimeZone(deps.timeZone()));
    const day = periods.day;
    const prev = state.last[runtime] ?? null;
    const last = prev && prev.runtime === runtime && prev.day === day && prev.timeZone === periods.timeZone ? prev : null;
    if (last && nowMs - last.measuredAt <= maxAgeMs) return last;
    const fresh = refresh(runtime, day, periods.timeZone, nowMs);
    // A day's first reading (on OpenClaw it reads the month's earlier days
    // too) can outlast the gate's wait, and the plugins let a call go once
    // they stop waiting: meanwhile the previous day's reading of the same
    // month stands in, so a monthly cap already reached holds past midnight.
    const standIn = last ?? (opts.waitMs === undefined ? null : monthSoFar(prev, runtime, periods));
    if (opts.waitMs === undefined || !standIn) return fresh;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const stale = new Promise<SpendReport>((resolve) => {
      timer = setTimeout(() => resolve(standIn), opts.waitMs);
    });
    try {
      const answer = await Promise.race([fresh.catch(() => standIn), stale]);
      if (answer !== standIn) return answer;
      // The wait may have crossed midnight: the stand-in's day total is not the
      // new day's. Its month stands in for the same month; another month waits.
      const after = spendPeriods(deps.now(), validTimeZone(deps.timeZone()));
      if (after.day === standIn.day) return answer;
      return monthSoFar(standIn, runtime, after) ?? (await fresh);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  return { readAgentSpend };
}

const reader = createAgentSpendReader();

/** The spend of every agent of the active runtime: see {@link createAgentSpendReader}. */
export const readAgentSpend = reader.readAgentSpend;
