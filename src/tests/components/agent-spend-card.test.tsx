/**
 * Settings → AI Providers → Spend per agent (src/components/AgentSpendCard.tsx),
 * against the real English catalogue so a missing key fails here.
 *
 * Every figure is one the box measured: an own-key model in USD, a local model
 * "Free", and "Not measured" — never $0.00 — for ClawBox AI credits and for a
 * model the rate table has no price for.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor, within } from "@/tests/helpers/test-utils";
import { buildAgentSpend, classifySpend, type RawSpendRow, type SpendReport } from "@/lib/agent-spend";

vi.mock("@/lib/i18n", async (importOriginal) => {
  const { translations: table } = await import("@/lib/translations");
  const t = (key: string, params?: Record<string, string | number>) => {
    let str = (table as Record<string, Record<string, string>>).en[key] ?? key;
    if (params) for (const [k, v] of Object.entries(params)) str = str.replaceAll(`{${k}}`, String(v));
    return str;
  };
  return {
    ...(await importOriginal<typeof import("@/lib/i18n")>()),
    useT: () => ({ locale: "en", localeResolved: true, setLocale: () => {}, t }),
  };
});

import AgentSpendCard from "@/components/AgentSpendCard";

const raw = (agentId: string, provider: string, model: string, input: number, output: number, extra: Partial<RawSpendRow> = {}): RawSpendRow => ({
  agentId, provider, model, calls: 1, input, output, cacheRead: 0, cacheWrite: 0, unmeasured: 0, ...extra,
});

function report(): SpendReport {
  const kindOf = (r: RawSpendRow) => classifySpend(r.provider, r.baseUrl, { clawaiProviders: new Set(["deepseek"]), clawaiUrls: [] });
  const today = [raw("main", "anthropic", "claude-haiku-5-5", 2_000_000, 0), raw("main", "deepseek", "deepseek-v4-flash", 5000, 500)];
  const month = [
    ...today,
    raw("main", "llamacpp", "gemma-4", 1200, 300, { calls: 4 }),
    raw("main", "openai", "gpt-unpriced", 10, 10),
  ];
  return {
    runtime: "openclaw",
    timeZone: "Europe/Sofia",
    day: "2026-12-18",
    month: "2026-12",
    agents: buildAgentSpend(["main", "coder"], today, month, kindOf),
    notes: [],
    complete: true,
    measuredAt: Date.now(),
  };
}

const CAPS = {
  runtime: "openclaw",
  caps: { main: { dailyUsd: 0.25, monthlyUsd: null, dailyCredits: 10, monthlyCredits: null } },
  checks: {
    main: [
      { field: "dailyUsd", period: "day", unit: "usd", cap: 0.25, used: 0.2, complete: true, percent: 80, warn: true, reached: false },
      { field: "dailyCredits", period: "day", unit: "credits", cap: 10, used: 0, complete: false, percent: 0, warn: false, reached: false },
    ],
  },
};

let fetchMock: ReturnType<typeof vi.fn>;
beforeEach(() => {
  fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
    if (url === "/setup-api/ai-models/spend-caps") {
      if (init?.method === "PUT") {
        const body = JSON.parse(String(init.body));
        return new Response(JSON.stringify({ ok: true, ...CAPS, caps: { main: body.caps }, checks: {} }));
      }
      return new Response(JSON.stringify(CAPS));
    }
    return new Response(JSON.stringify({ available: true, report: report() }));
  });
  vi.stubGlobal("fetch", fetchMock);
});
afterEach(() => vi.unstubAllGlobals());

describe("AgentSpendCard", () => {
  it("shows each agent's today and this month per model, in the box's time zone", async () => {
    render(<AgentSpendCard />);
    const main = await screen.findByTestId("agent-spend-main");
    expect(fetchMock).toHaveBeenCalledWith("/setup-api/ai-models/spend", { cache: "no-store" });
    expect(screen.getByText(/Europe\/Sofia/)).toBeInTheDocument();
    const rows = within(main).getAllByTestId("agent-spend-row");
    const byModel = Object.fromEntries(rows.map((r) => [r.querySelector("td")?.textContent, r]));
    // Own key, priced from the table: 2M input tokens of Haiku at $0.10/M.
    expect(within(byModel["anthropic/claude-haiku-5-5"]).getAllByText("$0.20")).toHaveLength(2);
    // Local: free, and not used today.
    expect(within(byModel["llamacpp/gemma-4"]).getByText("Free")).toBeInTheDocument();
    expect(within(byModel["llamacpp/gemma-4"]).getByText("No calls")).toBeInTheDocument();
    // ClawBox AI credits and an unpriced model: not measured, never $0.00.
    expect(within(byModel["deepseek/deepseek-v4-flash"]).getAllByText("Not measured")).toHaveLength(2);
    expect(within(byModel["openai/gpt-unpriced"]).getByText("Not measured")).toBeInTheDocument();
    expect(within(byModel["deepseek/deepseek-v4-flash"]).getAllByText("5.5k tokens · 1 calls")).toHaveLength(2);
    // The month total says part of it is not measured.
    const total = within(main).getByTestId("agent-spend-total");
    expect(within(total).getByText("+ not measured")).toBeInTheDocument();
    expect(screen.getByText(/counts credits for your whole account/)).toBeInTheDocument();
  });

  it("keeps two endpoints of one provider and model as two rows", async () => {
    const kindOf = () => "own-key" as const;
    const rows = [
      raw("default", "custom", "claude-haiku-5-5", 1_000_000, 0, { baseUrl: "https://a.example/v1" }),
      raw("default", "custom", "claude-haiku-5-5", 3_000_000, 0, { baseUrl: "https://b.example/v1" }),
    ];
    const hermes = { ...report(), runtime: "hermes" as const, agents: buildAgentSpend(["default"], rows, rows, kindOf) };
    fetchMock.mockImplementation(async (url: string) => new Response(JSON.stringify(url === "/setup-api/ai-models/spend" ? { available: true, report: hermes } : { caps: {}, checks: {} })));
    render(<AgentSpendCard />);
    const agent = await screen.findByTestId("agent-spend-default");
    const shown = within(agent).getAllByTestId("agent-spend-row");
    expect(shown).toHaveLength(2);
    expect(shown.map((r) => r.querySelector("td")?.textContent)).toEqual(["custom/claude-haiku-5-5", "custom/claude-haiku-5-5"]);
  });

  it("says when an agent made no model calls this month", async () => {
    render(<AgentSpendCard />);
    const coder = await screen.findByTestId("agent-spend-coder");
    expect(within(coder).getByText("No model calls this month.")).toBeInTheDocument();
  });

  it("says so when the spend cannot be read, rather than drawing zeros", async () => {
    fetchMock.mockImplementation(async () => new Response(JSON.stringify({ available: false, reason: "unreadable" })));
    render(<AgentSpendCard />);
    expect(await screen.findByTestId("agent-spend-unavailable")).toHaveTextContent("The spend could not be read right now.");
    expect(screen.queryByText("$0.00")).not.toBeInTheDocument();
  });
  it("shows each agent's caps with how much of them is used, and credits it cannot measure as not measured", async () => {
    render(<AgentSpendCard />);
    const caps = await screen.findByTestId("agent-spend-caps-main");
    expect(within(caps).getByTestId("agent-spend-cap-dailyUsd")).toHaveValue(0.25);
    expect(within(caps).getByTestId("agent-spend-cap-monthlyUsd")).toHaveValue(null);
    expect(within(caps).getByTestId("agent-spend-cap-state-dailyUsd")).toHaveTextContent("$0.20 of $0.25 (80%)");
    expect(within(caps).getByText("Not measured")).toBeInTheDocument();
    expect(within(caps).getByText(/credit cap cannot stop an agent yet/)).toBeInTheDocument();
  });

  it("saves an agent's caps, an empty field as no cap", async () => {
    render(<AgentSpendCard />);
    const caps = await screen.findByTestId("agent-spend-caps-main");
    fireEvent.change(within(caps).getByTestId("agent-spend-cap-dailyUsd"), { target: { value: "2" } });
    fireEvent.change(within(caps).getByTestId("agent-spend-cap-dailyCredits"), { target: { value: "" } });
    fireEvent.click(within(caps).getByTestId(/^agent-spend-caps-save-/));
    await waitFor(() => expect(within(caps).getByRole("status")).toHaveTextContent("Caps saved."));
    const put = fetchMock.mock.calls.find(([, init]) => (init as RequestInit | undefined)?.method === "PUT");
    expect(JSON.parse(String((put![1] as RequestInit).body))).toEqual({
      agentId: "main",
      caps: { dailyUsd: 2, monthlyUsd: null, dailyCredits: null, monthlyCredits: null },
    });
  });

  it("locks the caps while a save is pending", async () => {
    let finish!: (r: Response) => void;
    const base = fetchMock.getMockImplementation() as (url: string, init?: RequestInit) => Promise<Response>;
    fetchMock.mockImplementation(async (url: string, init?: RequestInit) =>
      init?.method === "PUT" ? new Promise<Response>((resolve) => { finish = resolve; }) : base(url, init));
    render(<AgentSpendCard />);
    const caps = await screen.findByTestId("agent-spend-caps-main");
    fireEvent.change(within(caps).getByTestId("agent-spend-cap-dailyUsd"), { target: { value: "2" } });
    fireEvent.click(within(caps).getByTestId(/^agent-spend-caps-save-/));
    await waitFor(() => expect(within(caps).getByTestId("agent-spend-cap-monthlyUsd")).toBeDisabled());
    finish(new Response(JSON.stringify({ ...CAPS, caps: { main: { ...CAPS.caps.main, dailyUsd: 2 } }, checks: {} })));
    await waitFor(() => expect(within(caps).getByRole("status")).toHaveTextContent("Caps saved."));
    expect(within(caps).getByTestId("agent-spend-cap-monthlyUsd")).not.toBeDisabled();
  });

  it("opens the caps again to say that they were not saved, when they were put away meanwhile", async () => {
    let finish!: (r: Response) => void;
    const base = fetchMock.getMockImplementation() as (url: string, init?: RequestInit) => Promise<Response>;
    fetchMock.mockImplementation(async (url: string, init?: RequestInit) =>
      init?.method === "PUT" ? new Promise<Response>((resolve) => { finish = resolve; }) : base(url, init));
    render(<AgentSpendCard />);
    const caps = await screen.findByTestId("agent-spend-caps-main");
    fireEvent.change(within(caps).getByTestId("agent-spend-cap-dailyUsd"), { target: { value: "2" } });
    fireEvent.click(within(caps).getByTestId(/^agent-spend-caps-save-/));
    fireEvent.click(within(caps).getAllByRole("button")[0]);
    await waitFor(() => expect(finish).toBeDefined());
    finish(new Response(JSON.stringify({ error: "The box is full." }), { status: 500 }));
    const said = await within(caps).findByText(/The box is full\./);
    expect(said).toBeVisible();
  });

  it("does not let a caps read started before a save undo it", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    try {
      let polled!: (r: Response) => void;
      let gets = 0;
      const base = fetchMock.getMockImplementation() as (url: string, init?: RequestInit) => Promise<Response>;
      fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
        if (url === "/setup-api/ai-models/spend-caps" && !init?.method && ++gets === 2) {
          return new Promise<Response>((resolve) => { polled = resolve; });
        }
        return base(url, init);
      });
      render(<AgentSpendCard />);
      const caps = await screen.findByTestId("agent-spend-caps-main");
      vi.advanceTimersByTime(60_000);
      await waitFor(() => expect(gets).toBe(2));
      fireEvent.change(within(caps).getByTestId("agent-spend-cap-dailyUsd"), { target: { value: "2" } });
      fireEvent.click(within(caps).getByTestId(/^agent-spend-caps-save-/));
      await waitFor(() => expect(within(caps).getByRole("status")).toHaveTextContent("Caps saved."));
      // The poll answers late, with the caps from before the save.
      polled(new Response(JSON.stringify(CAPS)));
      await new Promise((r) => setTimeout(r, 20));
      expect(within(caps).getByTestId("agent-spend-cap-dailyUsd")).toHaveValue(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not let an earlier save's late answer undo a later save's caps", async () => {
    const answers: Array<(r: Response) => void> = [];
    const both = { main: { ...CAPS.caps.main, dailyUsd: 2 }, coder: { dailyUsd: 3, monthlyUsd: null, dailyCredits: null, monthlyCredits: null } };
    let saved = false;
    const base = fetchMock.getMockImplementation() as (url: string, init?: RequestInit) => Promise<Response>;
    fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
      if (init?.method === "PUT") return new Promise<Response>((resolve) => { answers.push(resolve); });
      if (url === "/setup-api/ai-models/spend-caps" && saved) return new Response(JSON.stringify({ ...CAPS, caps: both, checks: {} }));
      return base(url, init);
    });
    render(<AgentSpendCard />);
    const main = await screen.findByTestId("agent-spend-caps-main");
    const coder = screen.getByTestId("agent-spend-caps-coder");
    fireEvent.change(within(main).getByTestId("agent-spend-cap-dailyUsd"), { target: { value: "2" } });
    fireEvent.click(within(main).getByTestId(/^agent-spend-caps-save-/));
    fireEvent.change(within(coder).getByTestId("agent-spend-cap-dailyUsd"), { target: { value: "3" } });
    // An agent with no limit yet shows only the way to set one.
    fireEvent.click(within(coder).getByRole("button", { name: /^Spending limits/ }));
    fireEvent.click(within(coder).getByTestId(/^agent-spend-caps-save-/));
    await waitFor(() => expect(answers).toHaveLength(2));
    saved = true;
    // The later save answers first, with both caps; the earlier one answers last,
    // with the map it read before the later save was written.
    answers[1](new Response(JSON.stringify({ ...CAPS, caps: both, checks: {} })));
    await waitFor(() => expect(within(coder).getByRole("status")).toHaveTextContent("Caps saved."));
    answers[0](new Response(JSON.stringify({ ...CAPS, caps: { main: both.main }, checks: {} })));
    await waitFor(() => expect(within(main).getByRole("status")).toHaveTextContent("Caps saved."));
    await new Promise((r) => setTimeout(r, 20));
    expect(within(coder).getByTestId("agent-spend-cap-dailyUsd")).toHaveValue(3);
    expect(within(main).getByTestId("agent-spend-cap-dailyUsd")).toHaveValue(2);
  });

  it("names the runtime whose agents it shows", async () => {
    render(<AgentSpendCard />);
    const line = await screen.findByTestId("agent-spend-runtime");
    expect(line).toHaveTextContent("Agent runtime: OpenClaw");
    expect(line).toHaveAttribute("data-runtime", "openclaw");
  });

  it("says so, and keeps the caps on screen, when the save went to another runtime than the one shown", async () => {
    const base = fetchMock.getMockImplementation() as (url: string, init?: RequestInit) => Promise<Response>;
    fetchMock.mockImplementation(async (url: string, init?: RequestInit) =>
      init?.method === "PUT"
        ? new Response(JSON.stringify({ ok: true, runtime: "hermes", caps: { main: { ...CAPS.caps.main, dailyUsd: 2 } }, checks: {} }))
        : base(url, init));
    render(<AgentSpendCard />);
    const caps = await screen.findByTestId("agent-spend-caps-main");
    fireEvent.change(within(caps).getByTestId("agent-spend-cap-dailyUsd"), { target: { value: "2" } });
    fireEvent.click(within(caps).getByTestId(/^agent-spend-caps-save-/));
    const status = await within(caps).findByRole("status");
    await waitFor(() => expect(status).toHaveTextContent(
      "These caps were saved to Hermes, not to OpenClaw shown here: the active agent runtime changed. Reload Settings and check the caps.",
    ));
    expect(status).toHaveStyle({ color: "var(--k-bad)" });
    expect(status).not.toHaveTextContent("Caps saved.");
    // The editor that saved is on screen and says it: the card does not repeat it.
    expect(screen.getAllByRole("status")).toEqual([status]);
  });

  it("does not show one runtime's caps under another runtime's spend", async () => {
    // The spend poll already says Hermes; the caps poll still answers OpenClaw's.
    const hermes = { ...report(), runtime: "hermes" as const };
    fetchMock.mockImplementation(async (url: string) =>
      new Response(JSON.stringify(url === "/setup-api/ai-models/spend" ? { available: true, report: hermes } : CAPS)));
    render(<AgentSpendCard />);
    await screen.findByTestId("agent-spend-main");
    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith("/setup-api/ai-models/spend-caps", { cache: "no-store" }));
    await new Promise((r) => setTimeout(r, 20));
    expect(screen.queryByTestId("agent-spend-caps-main")).not.toBeInTheDocument();
  });

  it("refuses a save that ends after the card switched to another runtime", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    try {
      let runtime: "openclaw" | "hermes" = "openclaw";
      let finish!: (r: Response) => void;
      const hermesCaps = { main: { ...CAPS.caps.main, dailyUsd: 5 } };
      fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
        if (init?.method === "PUT") return new Promise<Response>((resolve) => { finish = resolve; });
        if (url === "/setup-api/ai-models/spend-caps") {
          return new Response(JSON.stringify(runtime === "hermes" ? { runtime, caps: hermesCaps, checks: {} } : CAPS));
        }
        return new Response(JSON.stringify({ available: true, report: { ...report(), runtime } }));
      });
      render(<AgentSpendCard />);
      const caps = await screen.findByTestId("agent-spend-caps-main");
      fireEvent.change(within(caps).getByTestId("agent-spend-cap-dailyUsd"), { target: { value: "2" } });
      fireEvent.click(within(caps).getByTestId(/^agent-spend-caps-save-/));
      // The runtime switches while the save runs: the card now shows Hermes and its caps.
      runtime = "hermes";
      vi.advanceTimersByTime(60_000);
      await waitFor(() => expect(screen.getByTestId("agent-spend-runtime")).toHaveAttribute("data-runtime", "hermes"));
      const mainCap = () => within(screen.getByTestId("agent-spend-caps-main")).getByTestId("agent-spend-cap-dailyUsd");
      await waitFor(() => expect(mainCap()).toHaveValue(5));
      // The save answers for OpenClaw, the runtime it started on: never shown as Hermes' caps.
      finish(new Response(JSON.stringify({ ok: true, ...CAPS, caps: { main: { ...CAPS.caps.main, dailyUsd: 2 } }, checks: {} })));
      await new Promise((r) => setTimeout(r, 20));
      expect(mainCap()).toHaveValue(5);
      expect(screen.queryByText("Caps saved.")).not.toBeInTheDocument();
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([
    // Saved to OpenClaw: Hermes' caps on screen stay as they are.
    ["OpenClaw, the runtime it was entered for", "openclaw", "saved to OpenClaw", 5],
    // Saved to Hermes, the runtime on screen now: its caps show what the box holds.
    ["Hermes, the runtime the box switched to before it landed", "hermes", "saved to Hermes", 2],
  ] as const)("says on the card where a save went when the card switched runtime before it ended: %s", async (_case, savedTo, where, hermesDaily) => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    try {
      let runtime: "openclaw" | "hermes" = "openclaw";
      let finish!: (r: Response) => void;
      fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
        if (init?.method === "PUT") return new Promise<Response>((resolve) => { finish = resolve; });
        if (url === "/setup-api/ai-models/spend-caps") {
          return new Response(JSON.stringify(runtime === "hermes" ? { runtime, caps: { main: { ...CAPS.caps.main, dailyUsd: 5 } }, checks: {} } : CAPS));
        }
        return new Response(JSON.stringify({ available: true, report: { ...report(), runtime } }));
      });
      render(<AgentSpendCard />);
      const caps = await screen.findByTestId("agent-spend-caps-main");
      fireEvent.change(within(caps).getByTestId("agent-spend-cap-dailyUsd"), { target: { value: "2" } });
      fireEvent.click(within(caps).getByTestId(/^agent-spend-caps-save-/));
      runtime = "hermes";
      vi.advanceTimersByTime(60_000);
      await waitFor(() => expect(screen.getByTestId("agent-spend-runtime")).toHaveAttribute("data-runtime", "hermes"));
      await waitFor(() => expect(within(screen.getByTestId("agent-spend-caps-main")).getByTestId("agent-spend-cap-dailyUsd")).toHaveValue(5));
      // The editor that sent the save is gone; the PUT still saved the caps.
      finish(new Response(JSON.stringify({ ok: true, runtime: savedTo, caps: { main: { ...CAPS.caps.main, dailyUsd: 2 } }, checks: {} })));
      // The card's own status line: the new editor has said nothing.
      const notice = await screen.findByRole("status");
      expect(notice).toHaveTextContent(
        `The caps you entered for agent “main” under OpenClaw were ${where}. The active agent runtime changed during the save; this card now shows Hermes.`,
      );
      // The editor takes new caps in an effect after the render that shows the notice.
      await waitFor(() => expect(within(screen.getByTestId("agent-spend-caps-main")).getByTestId("agent-spend-cap-dailyUsd")).toHaveValue(hermesDaily));
      // Back on OpenClaw, the card no longer says it shows Hermes.
      runtime = "openclaw";
      vi.advanceTimersByTime(60_000);
      await waitFor(() => expect(screen.getByTestId("agent-spend-runtime")).toHaveAttribute("data-runtime", "openclaw"));
      expect(screen.queryByRole("status")).not.toBeInTheDocument();
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([
    // Landed in Hermes, which the card no longer shows: the card says so.
    ["saved to Hermes", "hermes", 0.25, true],
    // Landed where it was entered, on screen again: its caps show it.
    ["saved to OpenClaw", "openclaw", 2, false],
  ] as const)("reports a save that ends after the card switched away and back: %s", async (_case, savedTo, openclawDaily, notice) => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    try {
      let runtime: "openclaw" | "hermes" = "openclaw";
      let finish!: (r: Response) => void;
      fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
        if (init?.method === "PUT") return new Promise<Response>((resolve) => { finish = resolve; });
        if (url === "/setup-api/ai-models/spend-caps") {
          return new Response(JSON.stringify(runtime === "hermes" ? { runtime, caps: {}, checks: {} } : CAPS));
        }
        return new Response(JSON.stringify({ available: true, report: { ...report(), runtime } }));
      });
      render(<AgentSpendCard />);
      const caps = await screen.findByTestId("agent-spend-caps-main");
      fireEvent.change(within(caps).getByTestId("agent-spend-cap-dailyUsd"), { target: { value: "2" } });
      fireEvent.click(within(caps).getByTestId(/^agent-spend-caps-save-/));
      // Away to Hermes and back to OpenClaw while the save runs: a new OpenClaw editor.
      runtime = "hermes";
      vi.advanceTimersByTime(60_000);
      await waitFor(() => expect(screen.getByTestId("agent-spend-runtime")).toHaveAttribute("data-runtime", "hermes"));
      runtime = "openclaw";
      vi.advanceTimersByTime(60_000);
      await waitFor(() => expect(screen.getByTestId("agent-spend-runtime")).toHaveAttribute("data-runtime", "openclaw"));
      const dailyCap = () => within(screen.getByTestId("agent-spend-caps-main")).getByTestId("agent-spend-cap-dailyUsd");
      await waitFor(() => expect(dailyCap()).toHaveValue(0.25));
      finish(new Response(JSON.stringify({ ok: true, runtime: savedTo, caps: { main: { ...CAPS.caps.main, dailyUsd: 2 } }, checks: {} })));
      await waitFor(() => expect(dailyCap()).toHaveValue(openclawDaily));
      await new Promise((r) => setTimeout(r, 20));
      if (notice) {
        expect(screen.getByRole("status")).toHaveTextContent(
          "The caps you entered for agent “main” under OpenClaw were saved to Hermes. The active agent runtime changed during the save; this card now shows OpenClaw.",
        );
      } else {
        expect(screen.queryByRole("status")).not.toBeInTheDocument();
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it("says where a save went when the caps moved to another runtime before the spend did", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    try {
      let capsRuntime: "openclaw" | "hermes" = "openclaw";
      let spendRuntime: "openclaw" | "hermes" = "openclaw";
      let finish!: (r: Response) => void;
      fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
        if (init?.method === "PUT") return new Promise<Response>((resolve) => { finish = resolve; });
        if (url === "/setup-api/ai-models/spend-caps") {
          return new Response(JSON.stringify(capsRuntime === "hermes" ? { runtime: "hermes", caps: {}, checks: {} } : CAPS));
        }
        return new Response(JSON.stringify({ available: true, report: { ...report(), runtime: spendRuntime } }));
      });
      render(<AgentSpendCard />);
      const caps = await screen.findByTestId("agent-spend-caps-main");
      fireEvent.change(within(caps).getByTestId("agent-spend-cap-dailyUsd"), { target: { value: "2" } });
      fireEvent.click(within(caps).getByTestId(/^agent-spend-caps-save-/));
      // The caps poll answers Hermes first; the spend still says OpenClaw, so the editor is gone.
      capsRuntime = "hermes";
      vi.advanceTimersByTime(60_000);
      await waitFor(() => expect(screen.queryByTestId("agent-spend-caps-main")).not.toBeInTheDocument());
      expect(screen.getByTestId("agent-spend-runtime")).toHaveAttribute("data-runtime", "openclaw");
      // The save lands in Hermes.
      finish(new Response(JSON.stringify({ ok: true, runtime: "hermes", caps: { main: { ...CAPS.caps.main, dailyUsd: 2 } }, checks: {} })));
      await new Promise((r) => setTimeout(r, 20));
      // Then the spend moves to Hermes too: the card says where the caps went.
      spendRuntime = "hermes";
      vi.advanceTimersByTime(60_000);
      expect(await screen.findByRole("status")).toHaveTextContent(
        "The caps you entered for agent “main” under OpenClaw were saved to Hermes. The active agent runtime changed during the save; this card now shows Hermes.",
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not let a caps read started before a save to a runtime not on screen install that runtime's old caps", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    try {
      let runtime: "openclaw" | "hermes" = "hermes";
      let hermesDaily = 5;
      let finish!: (r: Response) => void;
      let stale: ((r: Response) => void) | null = null;
      let holdCaps = false;
      let failCaps = false;
      let capsReads = 0;
      const hermesCaps = () => ({ runtime: "hermes", caps: { main: { ...CAPS.caps.main, dailyUsd: hermesDaily } }, checks: {} });
      fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
        if (init?.method === "PUT") return new Promise<Response>((resolve) => { finish = resolve; });
        if (url === "/setup-api/ai-models/spend-caps") {
          capsReads += 1;
          if (holdCaps) {
            holdCaps = false;
            return new Promise<Response>((resolve) => { stale = resolve; });
          }
          if (failCaps) return new Response("{}", { status: 500 });
          return new Response(JSON.stringify(runtime === "hermes" ? hermesCaps() : CAPS));
        }
        return new Response(JSON.stringify({ available: true, report: { ...report(), runtime } }));
      });
      render(<AgentSpendCard />);
      const dailyCap = () => within(screen.getByTestId("agent-spend-caps-main")).getByTestId("agent-spend-cap-dailyUsd");
      await waitFor(() => expect(dailyCap()).toHaveValue(5));
      fireEvent.change(dailyCap(), { target: { value: "2" } });
      fireEvent.click(within(screen.getByTestId("agent-spend-caps-main")).getByTestId(/^agent-spend-caps-save-/));
      // The card moves to OpenClaw while the Hermes save runs.
      runtime = "openclaw";
      vi.advanceTimersByTime(60_000);
      await waitFor(() => expect(screen.getByTestId("agent-spend-runtime")).toHaveAttribute("data-runtime", "openclaw"));
      await waitFor(() => expect(dailyCap()).toHaveValue(0.25));
      // A caps read starts; it will answer Hermes' caps from before the save.
      holdCaps = true;
      vi.advanceTimersByTime(60_000);
      await waitFor(() => expect(stale).not.toBeNull());
      // The save lands in Hermes, which the card does not show.
      hermesDaily = 2;
      const readsBefore = capsReads;
      finish(new Response(JSON.stringify({ ok: true, ...hermesCaps(), checks: {} })));
      expect(await screen.findByRole("status")).toHaveTextContent(
        "The caps you entered for agent “main” under Hermes were saved to Hermes. The active agent runtime changed during the save; this card now shows OpenClaw.",
      );
      // The read it outdated is replaced at once, not at the next poll.
      await waitFor(() => expect(capsReads).toBe(readsBefore + 1));
      stale!(new Response(JSON.stringify({ runtime: "hermes", caps: { main: { ...CAPS.caps.main, dailyUsd: 5 } }, checks: {} })));
      await new Promise((r) => setTimeout(r, 20));
      // The spend moves to Hermes while the caps cannot be read: never the caps from before the save.
      failCaps = true;
      runtime = "hermes";
      vi.advanceTimersByTime(60_000);
      await waitFor(() => expect(screen.getByTestId("agent-spend-runtime")).toHaveAttribute("data-runtime", "hermes"));
      await new Promise((r) => setTimeout(r, 20));
      expect(screen.queryByTestId("agent-spend-caps-main")).not.toBeInTheDocument();
      // The next read that answers shows what the save wrote.
      failCaps = false;
      vi.advanceTimersByTime(60_000);
      await waitFor(() => expect(dailyCap()).toHaveValue(2));
    } finally {
      vi.useRealTimers();
    }
  });

  it("refuses a cap that is not a number above 0 before asking the box", async () => {
    render(<AgentSpendCard />);
    const caps = await screen.findByTestId("agent-spend-caps-main");
    fireEvent.change(within(caps).getByTestId("agent-spend-cap-monthlyUsd"), { target: { value: "-3" } });
    fireEvent.click(within(caps).getByTestId(/^agent-spend-caps-save-/));
    expect(await within(caps).findByRole("status")).toHaveTextContent("Each cap must be a number above 0, or empty.");
    expect(fetchMock.mock.calls.some(([, init]) => (init as RequestInit | undefined)?.method === "PUT")).toBe(false);
  });
});
