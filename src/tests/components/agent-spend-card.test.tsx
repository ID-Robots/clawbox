/**
 * Settings → AI Providers → Spend per agent (src/components/AgentSpendCard.tsx),
 * against the real English catalogue so a missing key fails here.
 *
 * Every figure is one the box measured: an own-key model in USD, a local model
 * "Free", and "Not measured" — never $0.00 — for ClawBox AI credits and for a
 * model the rate table has no price for.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { render, screen, within } from "@/tests/helpers/test-utils";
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

let fetchMock: ReturnType<typeof vi.fn>;
beforeEach(() => {
  fetchMock = vi.fn(async () => new Response(JSON.stringify({ available: true, report: report() })));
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
    fetchMock.mockImplementation(async () => new Response(JSON.stringify({ available: true, report: hermes })));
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
});
