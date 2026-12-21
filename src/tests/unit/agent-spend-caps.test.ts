import { describe, expect, it, vi } from "vitest";
import { buildAgentSpend, classifySpend, type RawSpendRow, type SpendReport } from "@/lib/agent-spend";
import { NO_CAPS, evaluateCaps, parseCapsSave, readCapsFile, type AgentCaps, type CapsFile } from "@/lib/agent-spend-caps";
import { createSpendCaps, type SpendCapDeps } from "@/lib/agent-spend-caps-server";
import { agentSpendEn } from "@/lib/edition-translations/en-agent-spend";

const CLAWAI = "https://clawbox.com/api/ai";
const classifier = { clawaiProviders: new Set(["deepseek"]), clawaiUrls: [CLAWAI] };

const raw = (agentId: string, provider: string, model: string, input: number, output = 0): RawSpendRow => ({
  agentId, provider, model, calls: 1, input, output, cacheRead: 0, cacheWrite: 0, unmeasured: 0,
});

/** A report where agent `main` spent `usdToday` today on Haiku ($0.10 per million input tokens) and used ClawBox AI. */
function report(usdToday: number, day = "2026-12-18"): SpendReport {
  const today = [raw("main", "anthropic", "claude-haiku-5-5", Math.round(usdToday * 10_000_000)), raw("main", "deepseek", "deepseek-v4-flash", 5000)];
  const kindOf = (r: RawSpendRow) => classifySpend(r.provider, r.baseUrl, classifier);
  return {
    runtime: "openclaw", timeZone: "UTC", day, month: day.slice(0, 7),
    agents: buildAgentSpend(["main", "coder"], today, today, kindOf),
    notes: [], complete: true, measuredAt: 0,
  };
}

const t = (key: string, params: Record<string, string | number> = {}) =>
  (agentSpendEn[key] ?? key).replace(/\{(\w+)\}/g, (w, k: string) => (k in params ? String(params[k]) : w));

function harness(initial: Record<string, Partial<AgentCaps>> = {}, usd = 0) {
  let file: CapsFile = { version: 1, runtimes: { openclaw: Object.fromEntries(Object.entries(initial).map(([id, c]) => [id, { ...NO_CAPS, ...c }])) } };
  let notices: Record<string, number> = {};
  const state = { usd, day: "2026-12-18", corrupt: false };
  const notify = vi.fn(async () => {});
  const readSpend = vi.fn(async () => report(state.usd, state.day));
  const deps: SpendCapDeps = {
    runtime: () => "openclaw",
    readCaps: async () => readCapsFile(JSON.parse(JSON.stringify(file))),
    readCapsForWrite: async () => {
      if (state.corrupt) throw new Error("not JSON");
      return readCapsFile(JSON.parse(JSON.stringify(file)));
    },
    writeCaps: async (next) => { file = next; },
    readSpend,
    classifier: async () => classifier,
    readNotices: async () => ({ ...notices }),
    writeNotices: async (sent) => { notices = { ...sent }; },
    notify,
    translator: async () => t,
    now: () => 1,
  };
  const caps = createSpendCaps(deps);
  // Let the fire-and-forget notice chain settle.
  const settle = () => new Promise((r) => setTimeout(r, 0));
  return { caps, notify, readSpend, state, settle, notices: () => notices, file: () => file };
}

const ownKeyCall = { agentId: "main", provider: "anthropic", model: "claude-haiku-5-5" };

describe("no cap set: no change", () => {
  it("lets every call of an uncapped agent go without reading any spend", async () => {
    const h = harness({ coder: { dailyUsd: 1 } }, 50);
    expect(await h.caps.checkSpendGate(ownKeyCall)).toEqual({ allowed: true, capped: false });
    expect(h.readSpend).not.toHaveBeenCalled();
    await h.settle();
    expect(h.notify).not.toHaveBeenCalled();
  });
});

describe("80% notice", () => {
  it("tells the owner once per period, not on every call", async () => {
    const h = harness({ main: { dailyUsd: 1 } }, 0.85);
    expect((await h.caps.checkSpendGate(ownKeyCall)).allowed).toBe(true);
    await h.settle();
    await h.caps.checkSpendGate(ownKeyCall);
    await h.caps.sweepSpendCaps();
    await h.settle();
    expect(h.notify).toHaveBeenCalledTimes(1);
    expect(h.notify).toHaveBeenCalledWith(
      "An agent has used 80% or more of its daily spending cap. Settings → AI Providers → Spend per agent shows which one and how much.",
    );
    expect(Object.keys(h.notices())).toEqual(["openclaw:main:dailyUsd:2026-12-18:1"]);
  });

  it("hands the shared notice ring no agent and no amount, and keeps them in the journal line", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      const h = harness({ main: { dailyUsd: 1, monthlyUsd: 1 } }, 0.85);
      await h.caps.sweepSpendCaps();
      const sent = h.notify.mock.calls.map((c) => String((c as unknown[])[0]));
      expect(sent).toEqual([
        "An agent has used 80% or more of its daily spending cap. Settings → AI Providers → Spend per agent shows which one and how much.",
        "An agent has used 80% or more of its monthly spending cap. Settings → AI Providers → Spend per agent shows which one and how much.",
      ]);
      for (const text of sent) {
        expect(text).not.toContain("main");
        expect(text).not.toMatch(/\$|0\.85|1\.00/);
      }
      expect(log).toHaveBeenCalledWith("[agent-spend] 80% notice for openclaw agent main: dailyUsd 0.85 of 1");
      expect(log).toHaveBeenCalledWith("[agent-spend] 80% notice for openclaw agent main: monthlyUsd 0.85 of 1");
    } finally {
      log.mockRestore();
    }
  });

  it("tells the owner again on the next day, and drops the old record", async () => {
    const h = harness({ main: { dailyUsd: 1 } }, 0.9);
    await h.caps.sweepSpendCaps();
    h.state.day = "2026-12-19";
    await h.caps.sweepSpendCaps();
    expect(h.notify).toHaveBeenCalledTimes(2);
    expect(Object.keys(h.notices())).toEqual(["openclaw:main:dailyUsd:2026-12-19:1"]);
  });

  it("records a notice only once it was published, so the next sweep offers a failed one again", async () => {
    const h = harness({ main: { dailyUsd: 1 } }, 0.85);
    h.notify.mockRejectedValueOnce(new Error("ring unavailable"));
    await h.caps.sweepSpendCaps();
    expect(h.notify).toHaveBeenCalledTimes(1);
    expect(h.notices()).toEqual({});
    await h.caps.sweepSpendCaps();
    await h.caps.sweepSpendCaps();
    expect(h.notify).toHaveBeenCalledTimes(2);
    expect(Object.keys(h.notices())).toEqual(["openclaw:main:dailyUsd:2026-12-18:1"]);
  });

  it("never publishes a notice again when its record could not be written, and writes it later", async () => {
    let notices: Record<string, number> = {};
    const writeNotices = vi.fn(async (sent: Record<string, number>) => { notices = { ...sent }; });
    writeNotices.mockRejectedValueOnce(new Error("disk full"));
    const notify = vi.fn(async () => {});
    const caps = createSpendCaps({
      runtime: async () => "openclaw" as const,
      readCaps: async () => ({ version: 1, runtimes: { openclaw: { main: { ...NO_CAPS, dailyUsd: 1 } } } }),
      readCapsForWrite: async () => ({ version: 1, runtimes: {} }),
      writeCaps: async () => {},
      readSpend: async () => report(0.85),
      classifier: async () => classifier,
      readNotices: async () => ({ ...notices }),
      writeNotices,
      notify,
      translator: async () => t,
      now: () => 1,
    });
    await expect(caps.sweepSpendCaps()).rejects.toThrow("disk full");
    expect(notify).toHaveBeenCalledTimes(1);
    await caps.sweepSpendCaps();
    expect(notify).toHaveBeenCalledTimes(1);
    expect(Object.keys(notices)).toEqual(["openclaw:main:dailyUsd:2026-12-18:1"]);
  });

  it("does not drop the new day's record when a report from before midnight sends its notice after it", async () => {
    const h = harness({ main: { dailyUsd: 1 } }, 0.85);
    h.state.day = "2026-12-19";
    await h.caps.sweepSpendCaps();
    // A sweep still holding the 18th's report runs after the 19th's notice was recorded.
    h.state.day = "2026-12-18";
    await h.caps.sweepSpendCaps();
    expect(Object.keys(h.notices())).toContain("openclaw:main:dailyUsd:2026-12-19:1");
    h.state.day = "2026-12-19";
    await h.caps.checkSpendGate(ownKeyCall);
    await h.settle();
    expect(h.notify).toHaveBeenCalledTimes(2);
  });

  it("warns at exactly 80% of a cap, which binary fractions put just under it", () => {
    const spent = (usd: number) => {
      const totals = { calls: 1, tokens: 1, usd, usdComplete: true, credits: 0, creditsComplete: true };
      return { agentId: "main", today: { totals, rows: [] }, month: { totals, rows: [] } } as unknown as Parameters<typeof evaluateCaps>[1];
    };
    const cap = { ...NO_CAPS, dailyUsd: 0.75 };
    expect(evaluateCaps(cap, spent(0.59))[0]).toMatchObject({ percent: 78, warn: false });
    expect(evaluateCaps(cap, spent(0.6))[0]).toMatchObject({ percent: 80, warn: true, reached: false });
    // The percent shown too: 0.57 × 100 is 56.99999999999999 in binary.
    expect(evaluateCaps({ ...NO_CAPS, dailyUsd: 1 }, spent(0.57))[0]).toMatchObject({ percent: 57 });
  });

  it("keeps the percent a finite number for the tiniest cap a save accepts", () => {
    const totals = { calls: 1, tokens: 1, usd: 1, usdComplete: true, credits: 0, creditsComplete: true };
    const spend = { agentId: "main", today: { totals, rows: [] }, month: { totals, rows: [] } } as unknown as Parameters<typeof evaluateCaps>[1];
    for (const dailyUsd of [1e-298, Number.MIN_VALUE]) {
      const parsed = parseCapsSave({ agentId: "main", caps: { dailyUsd } });
      expect(parsed.ok).toBe(true);
      const [check] = evaluateCaps({ ...NO_CAPS, dailyUsd }, spend);
      // The caps response is JSON, where Infinity would arrive as null.
      expect(JSON.parse(JSON.stringify(check))).toMatchObject({ percent: 1_000_000, warn: true, reached: true });
    }
  });

  it("stays quiet below 80% and never warns about a cap it cannot measure", async () => {
    const h = harness({ main: { dailyUsd: 1, dailyCredits: 1 } }, 0.79);
    await h.caps.sweepSpendCaps();
    expect(h.notify).not.toHaveBeenCalled();
  });
});

describe("100% refusal", () => {
  it("refuses the agent's next own-key call with a reason naming the cap", async () => {
    const h = harness({ main: { dailyUsd: 1 } }, 1.2);
    const answer = await h.caps.checkSpendGate(ownKeyCall);
    expect(answer.allowed).toBe(false);
    expect(answer.reason).toBe(
      "This agent has reached its daily spending cap ($1.20 of $1.00), so the model was not asked. The box owner can raise the cap in Settings → AI Providers → Spend per agent.",
    );
  });

  it("names the monthly cap when only that one is reached", async () => {
    const h = harness({ main: { dailyUsd: 5, monthlyUsd: 1 } }, 1.5);
    expect((await h.caps.checkSpendGate(ownKeyCall)).reason).toMatch(/^This agent has reached its monthly spending cap \(\$1\.50 of \$1\.00\)/);
  });

  it("never refuses a local model, and holds a USD cap only to own-key calls", async () => {
    const h = harness({ main: { dailyUsd: 1 } }, 3);
    expect((await h.caps.checkSpendGate({ agentId: "main", provider: "llamacpp", model: "gemma" })).allowed).toBe(true);
    expect((await h.caps.checkSpendGate({ agentId: "main", provider: "deepseek", model: "deepseek-v4-flash" })).allowed).toBe(true);
  });

  it("never refuses on credits it cannot measure (ClawBox AI credits per agent)", async () => {
    const h = harness({ main: { dailyCredits: 0.001 } }, 3);
    const answer = await h.caps.checkSpendGate({ agentId: "main", provider: "deepseek", model: "deepseek-v4-flash" });
    expect(answer.allowed).toBe(true);
    expect(answer.checks?.[0]).toMatchObject({ unit: "credits", used: 0, complete: false, reached: false });
  });
});

describe("raising the cap resumes the agent", () => {
  it("lets calls through again once the owner raises the cap, and warns afresh at the new 80%", async () => {
    const h = harness({ main: { dailyUsd: 1 } }, 1.2);
    expect((await h.caps.checkSpendGate(ownKeyCall)).allowed).toBe(false);
    await h.settle();
    await h.caps.saveAgentCaps("main", { ...NO_CAPS, dailyUsd: 1.4 });
    expect(await h.caps.checkSpendGate(ownKeyCall)).toMatchObject({ allowed: true, capped: true });
    await h.settle();
    // Warned at $1 (85%+), and again for the $1.40 cap (1.2 / 1.4 = 85%).
    expect(h.notify).toHaveBeenCalledTimes(2);
  });

  it("never writes another agent's caps away over a caps file it cannot read", async () => {
    const h = harness({ main: { dailyUsd: 1 }, coder: { monthlyUsd: 9 } }, 0);
    h.state.corrupt = true;
    await expect(h.caps.saveAgentCaps("main", { ...NO_CAPS, dailyUsd: 2 })).rejects.toThrow("not JSON");
    expect(Object.keys(h.file().runtimes.openclaw ?? {})).toEqual(["main", "coder"]);
  });

  it("removes an agent's caps when all of them are cleared", async () => {
    const h = harness({ main: { dailyUsd: 1 } }, 1.2);
    await h.caps.saveAgentCaps("main", { ...NO_CAPS });
    expect(h.file().runtimes).toEqual({});
    expect(await h.caps.checkSpendGate(ownKeyCall)).toEqual({ allowed: true, capped: false });
  });
});

describe("the caps file and the owner's save", () => {
  it("reads leniently: a bad or empty entry is no cap", () => {
    expect(readCapsFile(null)).toEqual({ version: 1, runtimes: {} });
    expect(readCapsFile({ runtimes: { openclaw: { main: { dailyUsd: -1 }, "../x": { dailyUsd: 1 }, coder: { monthlyUsd: 2, dailyUsd: "3" } } } }))
      .toEqual({ version: 1, runtimes: { openclaw: { coder: { ...NO_CAPS, monthlyUsd: 2 } } } });
  });

  it("refuses a malformed save whole", () => {
    expect(parseCapsSave({ agentId: "main", caps: { dailyUsd: 2, monthlyUsd: null } })).toEqual({ ok: true, agentId: "main", caps: { ...NO_CAPS, dailyUsd: 2 } });
    expect(parseCapsSave({ agentId: "main", caps: { dailyUsd: 0 } }).ok).toBe(false);
    expect(parseCapsSave({ agentId: "main", caps: { weeklyUsd: 1 } }).ok).toBe(false);
    expect(parseCapsSave({ agentId: "../etc", caps: {} }).ok).toBe(false);
    // Only null or no field is "no cap": an empty string is refused, not read as clearing it.
    expect(parseCapsSave({ agentId: "main", caps: { dailyUsd: "" } }).ok).toBe(false);
  });
});

describe("the active runtime", () => {
  it("saves, gates and lists the caps of the runtime the box runs now, asked on every call", async () => {
    let file: CapsFile = { version: 1, runtimes: { hermes: { main: { ...NO_CAPS, dailyUsd: 1 } } } };
    let active: "openclaw" | "hermes" = "openclaw";
    const readSpend = vi.fn(async () => report(5));
    const caps = createSpendCaps({
      runtime: async () => active,
      readCaps: async () => readCapsFile(JSON.parse(JSON.stringify(file))),
      readCapsForWrite: async () => readCapsFile(JSON.parse(JSON.stringify(file))),
      writeCaps: async (next) => { file = next; },
      readSpend,
      classifier: async () => classifier,
      readNotices: async () => ({}),
      writeNotices: async () => {},
      notify: async () => {},
      translator: async () => t,
      now: () => 1,
    });
    // OpenClaw active: Hermes' cap on `main` is not OpenClaw's.
    expect(await caps.checkSpendGate(ownKeyCall)).toEqual({ allowed: true, capped: false });
    const saved = await caps.saveAgentCaps("main", { ...NO_CAPS, dailyUsd: 2 });
    expect(saved.runtime).toBe("openclaw");
    expect(file.runtimes.openclaw?.main.dailyUsd).toBe(2);
    expect(file.runtimes.hermes?.main.dailyUsd).toBe(1);
    expect((await caps.capsWithState()).runtime).toBe("openclaw");
    // Switched to Hermes: its own cap applies again.
    active = "hermes";
    expect((await caps.checkSpendGate(ownKeyCall)).allowed).toBe(false);
    expect((await caps.saveAgentCaps("main", { ...NO_CAPS, dailyUsd: 9 })).runtime).toBe("hermes");
    expect(file.runtimes.openclaw?.main.dailyUsd).toBe(2);
  });

  it("gate and sweep read the spend and key the notice for the runtime whose caps they read, through a switch", async () => {
    const file: CapsFile = { version: 1, runtimes: { openclaw: { main: { ...NO_CAPS, dailyUsd: 1 } } } };
    // The harness switches to Hermes right after the decision resolved OpenClaw.
    let active: "openclaw" | "hermes" = "openclaw";
    const runtime = vi.fn(async () => {
      const now = active;
      active = "hermes";
      return now;
    });
    let notices: Record<string, number> = {};
    const readSpend = vi.fn(async (opts: { runtime?: "openclaw" | "hermes" }) => ({ ...report(1.2), runtime: opts.runtime ?? active }));
    const caps = createSpendCaps({
      runtime,
      readCaps: async () => readCapsFile(JSON.parse(JSON.stringify(file))),
      readCapsForWrite: async () => readCapsFile(JSON.parse(JSON.stringify(file))),
      writeCaps: async () => {},
      readSpend,
      classifier: async () => classifier,
      readNotices: async () => ({ ...notices }),
      writeNotices: async (sent) => { notices = { ...sent }; },
      notify: async () => {},
      translator: async () => t,
      now: () => 1,
    });
    expect((await caps.checkSpendGate(ownKeyCall)).allowed).toBe(false);
    expect(readSpend).toHaveBeenLastCalledWith(expect.objectContaining({ runtime: "openclaw" }));
    await new Promise((r) => setTimeout(r, 0));
    expect(Object.keys(notices)).toEqual(["openclaw:main:dailyUsd:2026-12-18:1"]);
    active = "openclaw";
    // Cleared, so what follows is the sweep's own key, not the gate's.
    notices = {};
    await caps.sweepSpendCaps();
    expect(readSpend).toHaveBeenLastCalledWith(expect.objectContaining({ runtime: "openclaw" }));
    expect(runtime).toHaveBeenCalledTimes(2);
    expect(Object.keys(notices)).toEqual(["openclaw:main:dailyUsd:2026-12-18:1"]);
  });

  it("gate decides for the runtime whose plugin asks, while the switch still names the other one", async () => {
    // OpenClaw caps `main`; Hermes has its own `main`, uncapped. The switch to
    // OpenClaw is not written yet: the active runtime still reads Hermes.
    const file: CapsFile = { version: 1, runtimes: { openclaw: { main: { ...NO_CAPS, dailyUsd: 1 } }, hermes: {} } };
    const runtime = vi.fn(async () => "hermes" as const);
    let notices: Record<string, number> = {};
    const readSpend = vi.fn(async (opts: { runtime?: "openclaw" | "hermes" }) => ({ ...report(opts.runtime === "openclaw" ? 1.2 : 0), runtime: opts.runtime ?? "hermes" }));
    const classifierOf = vi.fn(async () => classifier);
    const caps = createSpendCaps({
      runtime,
      readCaps: async () => readCapsFile(JSON.parse(JSON.stringify(file))),
      readCapsForWrite: async () => readCapsFile(JSON.parse(JSON.stringify(file))),
      writeCaps: async () => {},
      readSpend,
      classifier: classifierOf,
      readNotices: async () => ({ ...notices }),
      writeNotices: async (sent) => { notices = { ...sent }; },
      notify: async () => {},
      translator: async () => t,
      now: () => 1,
    });
    // The OpenClaw plugin asks: OpenClaw's cap and spend refuse it.
    expect((await caps.checkSpendGate({ ...ownKeyCall, runtime: "openclaw" })).allowed).toBe(false);
    expect(readSpend).toHaveBeenLastCalledWith(expect.objectContaining({ runtime: "openclaw" }));
    expect(classifierOf).toHaveBeenLastCalledWith("openclaw");
    expect(runtime).not.toHaveBeenCalled();
    await new Promise((r) => setTimeout(r, 0));
    expect(Object.keys(notices)).toEqual(["openclaw:main:dailyUsd:2026-12-18:1"]);
    // The Hermes plugin asks about its own `main`: uncapped, never OpenClaw's usage.
    readSpend.mockClear();
    expect(await caps.checkSpendGate({ ...ownKeyCall, runtime: "hermes" })).toEqual({ allowed: true, capped: false });
    expect(readSpend).not.toHaveBeenCalled();
    // A plugin that names no runtime is answered for the active one.
    expect(await caps.checkSpendGate(ownKeyCall)).toEqual({ allowed: true, capped: false });
    expect(runtime).toHaveBeenCalledTimes(1);
  });
});
