import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fs, { mkdirSync, mkdtempSync, rmSync } from "fs";
import { createRequire } from "module";
import os from "os";
import path from "path";
import {
  buildAgentSpend,
  classifySpend,
  priceRow,
  spendPeriods,
  spendTotals,
  type RawSpendRow,
  type SpendClassifier,
  type SpendReport,
} from "@/lib/agent-spend";
import { createAgentSpendReader, hermesAgents, openclawClassifier, type AgentSpendDeps, type ScanRequest, type ScanWindow } from "@/lib/agent-spend-server";
import { hermesWindowRows, scan } from "../../../scripts/agent-spend-scan.mjs";

// vite cannot bundle the builtin, so the fixtures reach node:sqlite lazily.
const { DatabaseSync } = createRequire(import.meta.url)("node:sqlite");

const CLAWAI = "https://clawbox.com/api/ai";
const classifier: SpendClassifier = { clawaiProviders: new Set(["deepseek"]), clawaiUrls: [CLAWAI] };

const raw = (agentId: string, provider: string, model: string, input: number, output: number, extra: Partial<RawSpendRow> = {}): RawSpendRow => ({
  agentId, provider, model, calls: 1, input, output, cacheRead: 0, cacheWrite: 0, unmeasured: 0, ...extra,
});

describe("days and months in the box's time zone", () => {
  it("starts today and this month at the zone's midnight, not UTC's", () => {
    // 2026-12-18 08:00 UTC is 10:00 in Sofia (UTC+2 in winter).
    const p = spendPeriods(Date.UTC(2026, 11, 18, 8), "Europe/Sofia");
    expect(p).toMatchObject({ timeZone: "Europe/Sofia", day: "2026-12-18", month: "2026-12" });
    expect(p.dayStartMs).toBe(Date.UTC(2026, 11, 17, 22));
    expect(p.monthStartMs).toBe(Date.UTC(2026, 10, 30, 22));
  });

  it("puts 23:30 UTC on the next local day east of UTC and keeps it on the same day in UTC", () => {
    const now = Date.UTC(2026, 11, 31, 23, 30);
    expect(spendPeriods(now, "Asia/Tokyo")).toMatchObject({ day: "2027-01-01", month: "2027-01" });
    expect(spendPeriods(now, "UTC")).toMatchObject({ day: "2026-12-31", month: "2026-12" });
  });

  it("finds midnight across a DST change and falls back to UTC for an unknown zone", () => {
    // New York left DST on 2026-11-01: midnight that day was still EDT (UTC-4).
    expect(spendPeriods(Date.UTC(2026, 10, 1, 18), "America/New_York").dayStartMs).toBe(Date.UTC(2026, 10, 1, 4));
    expect(spendPeriods(Date.UTC(2026, 11, 18, 8), "Not/AZone").timeZone).toBe("UTC");
  });

  it("starts a day at the jump where DST skips midnight, never in the day before", () => {
    // Santiago skipped 00:00-01:00 on 2026-09-06: the day began at 01:00 -03, 04:00 UTC.
    expect(spendPeriods(Date.UTC(2026, 8, 6, 15), "America/Santiago").dayStartMs).toBe(Date.UTC(2026, 8, 6, 4));
  });
});

describe("who pays for a call", () => {
  it("tells local, ClawBox AI, own-key and unknown apart", () => {
    expect(classifySpend("llamacpp", undefined, classifier)).toBe("local");
    expect(classifySpend("clawext", undefined, classifier)).toBe("local");
    expect(classifySpend("deepseek", undefined, classifier)).toBe("clawai");
    expect(classifySpend("clawai", undefined, classifier)).toBe("clawai");
    expect(classifySpend("custom", `${CLAWAI}/v1`, classifier)).toBe("clawai");
    expect(classifySpend("anthropic", undefined, classifier)).toBe("own-key");
    expect(classifySpend("unknown", undefined, classifier)).toBe("unknown");
  });

  it("calls the owner's own DeepSeek key own-key: deepseek is ClawBox AI only on the proxy", () => {
    const own = openclawClassifier({ models: { providers: { deepseek: { baseUrl: "https://api.deepseek.com", apiKey: "sk-own" } } } }, [CLAWAI]);
    expect(classifySpend("deepseek", undefined, own)).toBe("own-key");
    const ours = openclawClassifier({ models: { providers: { deepseek: { baseUrl: `${CLAWAI}/`, apiKey: "claw_x" }, litellm: { apiKey: "claw_y" } } } }, [CLAWAI]);
    expect(classifySpend("deepseek", undefined, ours)).toBe("clawai");
    expect(classifySpend("litellm", undefined, ours)).toBe("clawai");
  });
});

describe("prices", () => {
  it("prices an own-key model from the existing table and never guesses one it has no rate for", () => {
    // claude-sonnet-5-5: $2 in, $0.1 cached, $10 out per million.
    const priced = priceRow(raw("main", "anthropic", "claude-sonnet-5-5", 1_000_000, 100_000, { cacheRead: 1_000_000 }), "own-key");
    expect(priced.usd).toBeCloseTo(2 + 0.1 + 1, 6);
    expect(priceRow(raw("main", "anthropic", "anthropic/claude-haiku-5-5", 1_000_000, 0), "own-key").usd).toBeCloseTo(0.1, 6);
    expect(priceRow(raw("main", "openai", "gpt-unpriced", 1_000_000, 0), "own-key").usd).toBeNull();
  });

  it("prices calls that used no tokens at $0, and leaves OpenClaw's own transcript entries out", () => {
    expect(priceRow(raw("main", "openai", "gpt-unpriced", 0, 0), "own-key").usd).toBe(0);
    const kindOf = (r: RawSpendRow) => classifySpend(r.provider, r.baseUrl, classifier);
    const rows = [raw("main", "openclaw", "delivery-mirror", 0, 0, { calls: 2 }), raw("main", "anthropic", "claude-haiku-5-5", 1_000_000, 0)];
    const [main] = buildAgentSpend(["main"], rows, rows, kindOf);
    expect(main.today.rows.map((r) => r.model)).toEqual(["claude-haiku-5-5"]);
    expect(main.today.totals).toMatchObject({ calls: 1, usdComplete: true });
  });

  it("gives no figure, not $0, to a row of conversations it could not split", () => {
    const row = priceRow(raw("main", "anthropic", "claude-haiku-5-5", 0, 0, { calls: 0, unmeasured: 2 }), "own-key");
    expect(row.usd).toBeNull();
  });

  it("shows local models as free and ClawBox AI credits as not measured", () => {
    expect(priceRow(raw("main", "llamacpp", "gemma", 5000, 5000), "local")).toMatchObject({ usd: 0, credits: 0 });
    expect(priceRow(raw("main", "deepseek", "deepseek-v4-flash", 5000, 5000), "clawai")).toMatchObject({ usd: null, credits: null });
    expect(priceRow(raw("main", "unknown", "unknown", 5000, 5000), "unknown")).toMatchObject({ usd: null, credits: null });
  });
});

describe("totals per agent and model", () => {
  const kindOf = (r: RawSpendRow) => classifySpend(r.provider, r.baseUrl, classifier);
  const today = [
    raw("main", "anthropic", "claude-haiku-5-5", 2_000_000, 0),
    raw("main", "llamacpp", "gemma", 100, 100),
    raw("coder", "deepseek", "deepseek-v4-flash", 1000, 1000),
  ];
  const month = [
    raw("main", "anthropic", "claude-haiku-5-5", 4_000_000, 1_000_000, { calls: 3 }),
    raw("main", "llamacpp", "gemma", 300, 300, { calls: 2 }),
    raw("main", "openai", "gpt-unpriced", 10, 10),
    raw("coder", "deepseek", "deepseek-v4-flash", 1000, 1000),
    raw("gone", "anthropic", "claude-haiku-5-5", 1_000_000, 0),
  ];
  const agents = buildAgentSpend(["main", "coder", "idle"], today, month, kindOf);

  it("lists the runtime's agents in order, then an agent that spent this month and is gone", () => {
    expect(agents.map((a) => a.agentId)).toEqual(["main", "coder", "idle", "gone"]);
    expect(agents[2].month.rows).toEqual([]);
  });

  it("sums today and this month per model, separately", () => {
    const main = agents[0];
    expect(main.today.rows.map((r) => [r.model, r.usd])).toEqual([["claude-haiku-5-5", 0.2], ["gemma", 0]]);
    expect(main.today.totals).toMatchObject({ usd: 0.2, usdComplete: true, calls: 2 });
    // 4M in at $0.1 + 1M out at $0.5; the unpriced model makes the month incomplete, never $0.
    expect(main.month.totals.usd).toBeCloseTo(0.9, 6);
    expect(main.month.totals.usdComplete).toBe(false);
    expect(main.month.rows.find((r) => r.model === "gpt-unpriced")?.usd).toBeNull();
  });

  it("counts ClawBox AI calls and tokens while its credits stay not measured", () => {
    const coder = agents[1];
    expect(coder.today.rows[0]).toMatchObject({ kind: "clawai", calls: 1, input: 1000, credits: null });
    expect(coder.today.totals).toMatchObject({ usd: 0, usdComplete: true, creditsComplete: false });
  });

  it("does not count a conversation it cannot split as measured", () => {
    const totals = spendTotals([priceRow(raw("main", "anthropic", "claude-haiku-5-5", 0, 0, { unmeasured: 1 }), "own-key")]);
    expect(totals.usdComplete).toBe(false);
  });
});

describe("the scan: the runtimes' own records, read-only", () => {
  let tmp: string;
  beforeEach(() => {
    tmp = mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), "clawbox-spend-"));
  });
  afterEach(() => rmSync(tmp, { recursive: true, force: true }));

  const NOW = Date.UTC(2026, 11, 18, 12);
  const DAY = Date.UTC(2026, 11, 18);
  const MONTH = Date.UTC(2026, 11, 1);

  it("OpenClaw: each window's agent × model rows from the agent databases", () => {
    const dir = path.join(tmp, "agents", "main", "agent");
    mkdirSync(dir, { recursive: true });
    const db = new DatabaseSync(path.join(dir, "openclaw-agent.sqlite"));
    db.exec(`CREATE TABLE session_windows (session_id TEXT PRIMARY KEY, session_key TEXT, created_at INTEGER, updated_at INTEGER, transcript_updated_at INTEGER);
      CREATE TABLE transcript_events (session_id TEXT, seq INTEGER, event_json TEXT, created_at INTEGER, PRIMARY KEY (session_id, seq));`);
    const call = (ts: number, input: number) => JSON.stringify({
      type: "message", id: `e${ts}`, timestamp: new Date(ts).toISOString(),
      message: { role: "assistant", provider: "anthropic", model: "claude-haiku-5-5", usage: { input, output: 10 }, timestamp: ts },
    });
    db.prepare("INSERT INTO session_windows VALUES (?, ?, ?, ?, ?)").run("s1", "agent:main:s1", MONTH, NOW, NOW);
    const ins = db.prepare("INSERT INTO transcript_events VALUES (?, ?, ?, ?)");
    ins.run("s1", 1, call(Date.UTC(2026, 11, 5), 100), Date.UTC(2026, 11, 5));
    ins.run("s1", 2, call(Date.UTC(2026, 11, 18, 9), 1000), Date.UTC(2026, 11, 18, 9));
    db.close();
    const out = scan({ runtime: "openclaw", stateDir: tmp, windows: [
      { key: "today", startMs: DAY, endMs: NOW },
      { key: "before", startMs: MONTH, endMs: DAY - 1 },
    ] }).windows;
    expect(out.today.rows).toEqual([expect.objectContaining({ agentId: "main", model: "claude-haiku-5-5", calls: 1, input: 1000 })]);
    expect(out.before.rows).toEqual([expect.objectContaining({ calls: 1, input: 100 })]);
    expect(out.today.complete).toBe(true);
  });

  it("Hermes: a conversation wholly inside a window counts; one that ran before it is unmeasured, not apportioned", () => {
    const home = path.join(tmp, ".hermes");
    mkdirSync(path.join(home, "profiles", "clawbox-staff-ivan"), { recursive: true });
    const make = (file: string, rows: Array<[string, string, string, number, number, number, number]>) => {
      const db = new DatabaseSync(file);
      db.exec(`CREATE TABLE session_model_usage (session_id TEXT, model TEXT, billing_provider TEXT, billing_base_url TEXT, billing_mode TEXT, task TEXT,
        api_call_count INTEGER, input_tokens INTEGER, output_tokens INTEGER, cache_read_tokens INTEGER, cache_write_tokens INTEGER, reasoning_tokens INTEGER,
        estimated_cost_usd REAL, actual_cost_usd REAL, cost_status TEXT, cost_source TEXT, first_seen REAL, last_seen REAL)`);
      const ins = db.prepare("INSERT INTO session_model_usage VALUES (?, ?, ?, '', '', '', ?, ?, 0, 0, 0, 0, 0, 0, NULL, NULL, ?, ?)");
      for (const r of rows) ins.run(...r);
      db.close();
    };
    const s = (ms: number) => ms / 1000;
    make(path.join(home, "state.db"), [
      ["a", "claude-haiku-5-5", "anthropic", 2, 500, s(DAY + 3_600_000), s(DAY + 7_200_000)],
      ["b", "claude-haiku-5-5", "anthropic", 3, 900, s(DAY - 3_600_000), s(DAY + 3_600_000)],
      ["c", "deepseek-v4-flash", "clawai", 1, 100, s(MONTH + 86_400_000), s(MONTH + 90_000_000)],
    ]);
    make(path.join(home, "profiles", "clawbox-staff-ivan", "state.db"), [["d", "gemma", "clawlocal", 4, 40, s(DAY + 60_000), s(DAY + 120_000)]]);
    // A person who is not the owner talks to the box's own assistant, from a store of their own (TASK-4301).
    fs.mkdirSync(path.join(home, "profiles", "clawbox-person-maria"), { recursive: true });
    fs.writeFileSync(path.join(home, "profiles", "clawbox-person-maria", "state.db"), "");
    expect(hermesAgents(home).map((a) => a.agentId).sort()).toEqual(["clawbox-staff-ivan", "default", "default"]);
    fs.rmSync(path.join(home, "profiles", "clawbox-person-maria"), { recursive: true });
    const agents = hermesAgents(home);
    expect(agents.map((a) => a.agentId)).toEqual(["default", "clawbox-staff-ivan"]);
    const out = scan({ runtime: "hermes", agents, windows: [
      { key: "today", startMs: DAY, endMs: NOW },
      { key: "month", startMs: MONTH, endMs: NOW },
    ] }).windows;
    const today = out.today.rows.find((r: RawSpendRow) => r.agentId === "default" && r.model === "claude-haiku-5-5");
    expect(today).toMatchObject({ calls: 2, input: 500, unmeasured: 1 });
    expect(out.month.rows.find((r: RawSpendRow) => r.agentId === "default" && r.model === "claude-haiku-5-5")).toMatchObject({ calls: 5, input: 1400, unmeasured: 0 });
    expect(out.today.rows.find((r: RawSpendRow) => r.agentId === "clawbox-staff-ivan")).toMatchObject({ provider: "clawlocal", calls: 4 });
    expect(out.today.rows.some((r: RawSpendRow) => r.model === "deepseek-v4-flash")).toBe(false);
  });

  it("Hermes: a record with no time is left out and the window called incomplete", () => {
    const { rows, unplaced } = hermesWindowRows("default", [{ model: "m", provider: "anthropic", firstSeen: null, lastSeen: null, calls: 1 }], { startMs: 0, endMs: NOW });
    expect(rows).toEqual([]);
    expect(unplaced).toBe(1);
  });

  it("Hermes: the database's no-time records reach that note, and usage recorded while the scan runs stays today's", () => {
    const file = path.join(tmp, "state.db");
    const db = new DatabaseSync(file);
    db.exec(`CREATE TABLE session_model_usage (model TEXT, billing_provider TEXT, billing_base_url TEXT, api_call_count INTEGER, input_tokens INTEGER,
      output_tokens INTEGER, cache_read_tokens INTEGER, cache_write_tokens INTEGER, first_seen REAL, last_seen REAL)`);
    const ins = db.prepare("INSERT INTO session_model_usage VALUES (?, 'anthropic', '', ?, ?, 0, 0, 0, ?, ?)");
    ins.run("no-time", 1, 10, null, null);
    // Began today; its last call landed after the reading's "now" was taken.
    ins.run("claude-haiku-5-5", 2, 500, (DAY + 3_600_000) / 1000, (NOW + 5_000) / 1000);
    db.close();
    const out = scan({ runtime: "hermes", agents: [{ agentId: "default", dbPath: file }], windows: [
      { key: "today", startMs: DAY, endMs: Number.MAX_SAFE_INTEGER },
    ] }).windows.today;
    expect(out.complete).toBe(false);
    expect(out.notes).toEqual(["agent default: 1 usage record(s) without a time"]);
    expect(out.rows).toEqual([expect.objectContaining({ model: "claude-haiku-5-5", calls: 2, input: 500, unmeasured: 0 })]);
  });
});

describe("readAgentSpend", () => {
  const NOW = Date.UTC(2026, 11, 18, 12);
  function fakeDeps(runtime: "openclaw" | "hermes", answers: (req: ScanRequest) => Record<string, ScanWindow>) {
    const requests: ScanRequest[] = [];
    let now = NOW;
    const deps: AgentSpendDeps = {
      runtime: () => runtime,
      timeZone: () => "UTC",
      now: () => now,
      openclawStateDir: () => "/state",
      readOpenclawConfig: async () => ({ agents: { list: [{ id: "main" }, { id: "coder" }] }, models: { providers: { deepseek: { baseUrl: CLAWAI } } } }),
      hermesHome: () => "/nonexistent-hermes-home",
      runScan: async (req) => {
        requests.push(req);
        return answers(req);
      },
    };
    return { deps, requests, advance: (ms: number) => { now += ms; } };
  }
  const win = (rows: RawSpendRow[]): ScanWindow => ({ rows, notes: [], complete: true });

  it("OpenClaw: a month is the days before today (read once a day) plus today (read on every refresh)", async () => {
    const { deps, requests, advance } = fakeDeps("openclaw", (req) => Object.fromEntries(req.windows.map((w) => [w.key, w.key === "before"
      ? win([raw("main", "anthropic", "claude-haiku-5-5", 1_000_000, 0)])
      : win([raw("main", "anthropic", "claude-haiku-5-5", 1_000_000, 0), raw("coder", "deepseek", "deepseek-v4-flash", 10, 10)])])));
    const { readAgentSpend } = createAgentSpendReader(deps);
    const first = await readAgentSpend();
    expect(requests[0].windows.map((w) => w.key)).toEqual(["today", "before"]);
    expect(first).toMatchObject({ runtime: "openclaw", day: "2026-12-18", month: "2026-12", timeZone: "UTC" });
    expect(first.agents.map((a) => a.agentId)).toEqual(["main", "coder"]);
    expect(first.agents[0].today.totals.usd).toBeCloseTo(0.1, 6);
    expect(first.agents[0].month.totals.usd).toBeCloseTo(0.2, 6);
    expect(first.agents[1].today.rows[0]).toMatchObject({ kind: "clawai", credits: null });

    expect(await readAgentSpend()).toBe(first);
    expect(requests).toHaveLength(1);
    advance(20_000);
    await readAgentSpend();
    expect(requests[1].windows.map((w) => w.key)).toEqual(["today"]);
  });

  it("answers the last report of the day while a slow refresh runs when asked to wait only briefly", async () => {
    let release: () => void = () => {};
    let calls = 0;
    const { deps, advance } = fakeDeps("openclaw", () => ({ today: win([]), before: win([]) }));
    const slow: AgentSpendDeps = {
      ...deps,
      runScan: (req) => {
        calls += 1;
        if (calls === 1) return deps.runScan(req);
        return new Promise((resolve) => {
          release = () => resolve({ today: win([raw("main", "anthropic", "claude-haiku-5-5", 1_000_000, 0)]) });
        });
      },
    };
    const { readAgentSpend } = createAgentSpendReader(slow);
    const first = await readAgentSpend();
    advance(60_000);
    expect(await readAgentSpend({ maxAgeMs: 1000, waitMs: 5 })).toBe(first);
    release();
    await new Promise((r) => setTimeout(r, 0));
    expect((await readAgentSpend({ maxAgeMs: 60_000 })).agents[0].today.totals.usd).toBeCloseTo(0.1, 6);
  });

  it("never answers a reading started on another day", async () => {
    let release: () => void = () => {};
    const { deps, advance } = fakeDeps("openclaw", () => ({ today: win([]), before: win([]) }));
    let calls = 0;
    const gated: AgentSpendDeps = {
      ...deps,
      runScan: (req) => {
        calls += 1;
        if (calls > 1) return deps.runScan(req);
        return new Promise((resolve) => { release = () => resolve({ today: win([]), before: win([]) }); });
      },
    };
    const { readAgentSpend } = createAgentSpendReader(gated);
    const first = readAgentSpend();
    await new Promise((r) => setTimeout(r, 0));
    advance(13 * 3_600_000); // past midnight UTC, while the first reading still runs
    const after = readAgentSpend({ waitMs: 5 });
    release();
    await first;
    expect((await after).day).toBe("2026-12-19");
  });

  it("past midnight, answers a gate's brief wait with the previous day's month while the day's first reading runs — never another month's", async () => {
    const { deps, advance } = fakeDeps("openclaw", (req) => Object.fromEntries(req.windows.map((w) => [w.key, win([raw("main", "anthropic", "claude-haiku-5-5", 1_000_000, 0)])])));
    let calls = 0;
    const slow: AgentSpendDeps = {
      ...deps,
      // The first reading answers; every later one runs past the gate's wait.
      runScan: (req) => (++calls === 1 ? deps.runScan(req) : new Promise(() => {})),
    };
    const { readAgentSpend } = createAgentSpendReader(slow);
    const first = await readAgentSpend();
    expect(first.agents[0].month.totals.usd).toBeCloseTo(0.2, 6);
    const hung = (p: Promise<unknown>) => Promise.race([p, new Promise((r) => setTimeout(() => r("still waiting"), 100))]);

    advance(13 * 3_600_000); // 2026-12-19 01:00 UTC: the same month
    const midnight = await hung(readAgentSpend({ maxAgeMs: 10_000, waitMs: 5 })) as SpendReport;
    expect(midnight).toMatchObject({ runtime: "openclaw", day: "2026-12-19", month: "2026-12" });
    expect(midnight.agents[0].month.totals.usd).toBeCloseTo(0.2, 6);
    expect(midnight.agents[0].today.totals).toMatchObject({ usd: 0, calls: 0 });
    // Only the gate's brief wait gets it: the card waits for the reading itself.
    expect(await hung(readAgentSpend())).toBe("still waiting");

    advance(13 * 24 * 3_600_000); // 2027-01-01: last month's spend is not this month's
    expect(await hung(readAgentSpend({ waitMs: 5 }))).toBe("still waiting");
  });

  it("reads the days before today again when they could not all be read", async () => {
    let complete = false;
    const { deps, requests, advance } = fakeDeps("openclaw", (req) => Object.fromEntries(req.windows.map((w) => [w.key, { rows: [], notes: [], complete: w.key === "today" || complete }])));
    const { readAgentSpend } = createAgentSpendReader(deps);
    expect((await readAgentSpend()).complete).toBe(false);
    complete = true;
    advance(20_000);
    expect((await readAgentSpend()).complete).toBe(true);
    advance(20_000);
    await readAgentSpend();
    expect(requests.map((r) => r.windows.map((w) => w.key).join("+"))).toEqual(["today+before", "today+before", "today"]);
  });

  it("reads the runtime it is handed, not the one active now, and never answers the other's report for it", async () => {
    const { deps, requests } = fakeDeps("hermes", () => ({ today: win([]), before: win([]) }));
    const runtime = vi.fn(() => "hermes" as const);
    const { readAgentSpend } = createAgentSpendReader({ ...deps, runtime });
    const hermes = await readAgentSpend();
    expect(hermes.runtime).toBe("hermes");
    const openclaw = await readAgentSpend({ runtime: "openclaw" });
    expect(openclaw.runtime).toBe("openclaw");
    expect(openclaw.agents.map((a) => a.agentId)).toEqual(["main", "coder"]);
    expect(requests.map((r) => r.runtime)).toEqual(["openclaw"]);
    expect(runtime).toHaveBeenCalledTimes(1);
  });

  it("keeps a runtime's stand-in for the gate's brief wait after the other runtime was read", async () => {
    const { deps, advance } = fakeDeps("hermes", (req) => Object.fromEntries(req.windows.map((w) => [w.key, win([raw("main", "anthropic", "claude-haiku-5-5", 1_000_000, 0)])])));
    let calls = 0;
    const { readAgentSpend } = createAgentSpendReader({
      ...deps,
      // OpenClaw's first reading answers; every later one runs past the gate's wait.
      runScan: (req) => (++calls === 1 ? deps.runScan(req) : new Promise(() => {})),
    });
    // The OpenClaw plugin's gate reads OpenClaw while the switch still says Hermes.
    const first = await readAgentSpend({ runtime: "openclaw", maxAgeMs: 10_000, waitMs: 5 });
    expect(first.runtime).toBe("openclaw");
    advance(60_000);
    // The card or the sweep reads the active runtime in between.
    expect((await readAgentSpend()).runtime).toBe("hermes");
    const hung = (p: Promise<unknown>) => Promise.race([p, new Promise((r) => setTimeout(() => r("still waiting"), 100))]);
    expect(await hung(readAgentSpend({ runtime: "openclaw", maxAgeMs: 10_000, waitMs: 5 }))).toBe(first);
  });

  it("Hermes: `default` is listed even before it has a state database", async () => {
    const { deps, requests } = fakeDeps("hermes", () => ({}));
    const report = await createAgentSpendReader(deps).readAgentSpend();
    expect(report.agents.map((a) => a.agentId)).toEqual(["default"]);
    expect(requests).toEqual([]);
  });

  it("Hermes: today and this month end at the period's end, so usage recorded during the scan counts and the next day's does not", async () => {
    const home = mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), "clawbox-spend-hermes-"));
    try {
      new DatabaseSync(path.join(home, "state.db")).close();
      const { deps, requests } = fakeDeps("hermes", () => ({}));
      await createAgentSpendReader({ ...deps, hermesHome: () => home }).readAgentSpend();
      expect(requests[0].windows.map((w) => [w.key, w.endMs])).toEqual([["today", Date.UTC(2026, 11, 19) - 1], ["month", Date.UTC(2027, 0, 1) - 1]]);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("Hermes: a state database it may not read is scanned (and called unreadable there), not taken for no spend", async () => {
    const stat = vi.spyOn(fs, "statSync").mockImplementation(((p: string) => {
      if (String(p).includes(`${path.sep}locked${path.sep}`)) throw Object.assign(new Error("permission denied"), { code: "EACCES" });
      throw Object.assign(new Error("no such file"), { code: "ENOENT" });
    }) as unknown as typeof fs.statSync);
    const home = mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), "clawbox-spend-hermes-"));
    try {
      mkdirSync(path.join(home, "profiles", "locked"), { recursive: true });
      const { deps, requests } = fakeDeps("hermes", () => ({}));
      await createAgentSpendReader({ ...deps, hermesHome: () => home }).readAgentSpend();
      expect(requests[0].agents?.map((a) => a.agentId)).toEqual(["locked"]);
    } finally {
      stat.mockRestore();
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("joins the reading running for the same runtime and day even when the other runtime's was queued after it", async () => {
    let release: () => void = () => {};
    const open = new Promise<void>((resolve) => { release = resolve; });
    const { deps, requests } = fakeDeps("openclaw", () => ({ today: win([]), before: win([]) }));
    const { readAgentSpend } = createAgentSpendReader({
      ...deps,
      runScan: (req) => {
        requests.push(req);
        return open.then(() => ({ today: win([]), before: win([]) }));
      },
    });
    const first = readAgentSpend({ runtime: "openclaw" });
    const hermes = readAgentSpend({ runtime: "hermes" });
    const again = readAgentSpend({ runtime: "openclaw" });
    await new Promise((r) => setTimeout(r, 0));
    release();
    expect(await again).toBe(await first);
    expect((await hermes).runtime).toBe("hermes");
    expect(requests.filter((r) => r.runtime === "openclaw")).toHaveLength(1);
  });

  it("reads again, days before today too, after the box's time zone changed", async () => {
    let zone = "UTC";
    const { deps, requests } = fakeDeps("openclaw", () => ({ today: win([]), before: win([]) }));
    const { readAgentSpend } = createAgentSpendReader({ ...deps, timeZone: () => zone });
    expect((await readAgentSpend()).timeZone).toBe("UTC");
    zone = "Europe/Sofia"; // still 2026-12-18 there
    const sofia = await readAgentSpend({ maxAgeMs: 60_000 });
    expect(sofia).toMatchObject({ timeZone: "Europe/Sofia", day: "2026-12-18" });
    expect(requests.map((r) => r.windows.map((w) => w.key).join("+"))).toEqual(["today+before", "today+before"]);
  });

  it("does not hold the new day to the stand-in's day total when the gate's wait crosses midnight", async () => {
    const { deps, advance } = fakeDeps("openclaw", (req) => Object.fromEntries(req.windows.map((w) => [w.key, win([raw("main", "anthropic", "claude-haiku-5-5", 1_000_000, 0)])])));
    let calls = 0;
    const { readAgentSpend } = createAgentSpendReader({
      ...deps,
      runScan: (req) => (++calls === 1 ? deps.runScan(req) : new Promise(() => {})),
    });
    const first = await readAgentSpend();
    expect(first.agents[0].today.totals.usd).toBeCloseTo(0.1, 6);
    advance(12 * 3_600_000 - 5); // 23:59:59.995 on 2026-12-18
    const waiting = readAgentSpend({ maxAgeMs: 1000, waitMs: 20 });
    advance(10); // midnight passes during the wait
    const answer = await waiting;
    expect(answer).toMatchObject({ day: "2026-12-19", month: "2026-12" });
    expect(answer.agents[0].today.totals).toMatchObject({ usd: 0, calls: 0 });
    expect(answer.agents[0].month.totals.usd).toBeCloseTo(0.2, 6);
  });
});
