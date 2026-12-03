/**
 * The chat's coding cards, TASK-3060: a failure the same chat took up again
 * leaves the transcript, and a card redraws only when its own run moved —
 * not when another card's run did, and not when the chat around it renders
 * (a streamed chunk). Twenty-four cards on screen, as the "smooth with 20+
 * cards" target asks.
 */
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen } from "@/tests/helpers/test-utils";
import { translations } from "@/lib/translations";
import type { CodingAgentActivity } from "@/lib/use-coding-agent-activity";

vi.mock("@/lib/i18n", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/i18n")>();
  const t = (key: string) => translations.en[key] ?? key;
  return { ...actual, useT: () => ({ t, locale: "en" }), I18nProvider: ({ children }: { children: ReactNode }) => <>{children}</> };
});

const feed = vi.hoisted(() => ({ runs: [] as unknown[], teams: [] as unknown[], nudge: () => {}, refresh: () => {}, asked: [] as boolean[] }));
vi.mock("@/lib/use-coding-agent-activity", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/use-coding-agent-activity")>();
  return {
    ...actual,
    useCodingAgentActivity: (active: boolean) => {
      feed.asked.push(active);
      return { runs: feed.runs, teams: feed.teams, nudge: feed.nudge, refresh: feed.refresh };
    },
  };
});
const clawdleAsked = vi.hoisted(() => [] as boolean[]);
vi.mock("@/lib/clawdle/use-clawdle-chat-cards", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/clawdle/use-clawdle-chat-cards")>();
  const none = { cards: [], shown: [], nudge: () => {}, dismiss: () => {} };
  return { ...actual, useClawdleChatCards: (active: boolean) => { clawdleAsked.push(active); return none; } };
});
vi.mock("@/lib/client-kv", () => ({ get: () => null, set: () => {} }));

// Every time a run's card is DRAWN, by run id: the real card, wrapped.
const drawn = vi.hoisted(() => [] as string[]);
vi.mock("@/components/CodingAgentActivityPill", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/components/CodingAgentActivityPill")>();
  const Real = actual.default;
  function Counting(props: React.ComponentProps<typeof Real>) {
    drawn.push(props.run.id);
    return <Real {...props} />;
  }
  return { ...actual, default: Counting };
});

import { cardsForChat, CodingChatCards, relaunchedFailures, useCodingChatCards } from "@/components/CodingChatCards";

const NOW = Date.now();
function run(id: string, over: Partial<CodingAgentActivity> = {}): CodingAgentActivity {
  return {
    id, projectId: "timer", task: `Task of ${id}`, startedAt: NOW - 60_000, completedAt: NOW - 30_000,
    status: "completed", source: "agent", subagentsTotal: 0, subagentsActive: 0, subagentsByType: {},
    tokensUsed: 0, thinkingTokens: 0, filesTouched: 1, numTurns: 2, progress: [], screenshots: [], todos: [],
    transcriptPath: null, sessionId: "sess", directory: null, teamId: null, summaryLine: "Done.", errorLine: null,
    needsYou: false, refusedLine: null, prNumber: null, originSessionKey: "main", ...over,
  } as CodingAgentActivity;
}

const openFromChat = (open: () => void) => open();
function Host({ chat = "main", tick = 0 }: { chat?: string; tick?: number }) {
  const cards = cardsForChat(useCodingChatCards(true), chat);
  return <div data-testid="host" data-tick={tick}><CodingChatCards cards={cards} openFromChat={openFromChat} /></div>;
}
const shownIds = () => [...screen.getByTestId("host").querySelectorAll("[data-run-id]")].map((el) => el.getAttribute("data-run-id"));

beforeEach(() => {
  drawn.length = 0;
  feed.teams = [];
  vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ key: "k", value: null }), { status: 200 })));
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("a failure the chat took up again (TASK-3060)", () => {
  const refused = run("run-fail0001", { status: "failed", announced: true, task: "Write a.txt", startedAt: NOW - 50_000, errorLine: "That folder does not exist on this ClawBox." });

  it("is old news once a newer run has the same task, or continues it; other outcomes and other tasks stay", () => {
    const again = run("run-again001", { status: "running", task: "  write A.txt ", startedAt: NOW - 40_000, completedAt: null });
    const gaveUp = run("run-gaveup01", { status: "gave_up", task: "Build the page", startedAt: NOW - 45_000 });
    const continued = run("run-cont0001", { status: "running", task: "Continue", resumedFrom: "run-gaveup01", startedAt: NOW - 20_000, completedAt: null });
    const stopped = run("run-stop0001", { status: "stopped", task: "Add tests", startedAt: NOW - 44_000 });
    const stoppedAgain = run("run-stop0002", { status: "running", task: "Add tests", startedAt: NOW - 10_000, completedAt: null });
    const lonely = run("run-lonely01", { status: "failed", task: "Something else", startedAt: NOW - 43_000 });
    expect([...relaunchedFailures([refused, again, gaveUp, continued, stopped, stoppedAgain, lonely])].sort()).toEqual(["run-fail0001", "run-gaveup01"]);
    // An OLDER run with the same task does not make a newer failure old news; two at once: the id decides.
    expect([...relaunchedFailures([run("run-old00001", { task: "Write a.txt", startedAt: NOW - 90_000 }), refused])]).toEqual([]);
    const twinA = run("run-twin000a", { status: "failed", task: "Write a.txt", startedAt: NOW - 50_000 });
    const twinB = run("run-twin000b", { status: "failed", task: "Write a.txt", startedAt: NOW - 50_000 });
    expect([...relaunchedFailures([twinA, twinB])]).toEqual(["run-twin000a"]);
  });

  it("is NOT old news for a run that only looks alike: the same words in another project, or another run's review pass", () => {
    const failedHere = run("run-failA001", { status: "failed", task: "Fix the build", projectId: "timer", startedAt: NOW - 50_000 });
    const elsewhere = run("run-other001", { status: "running", task: "Fix the build", projectId: "notes", startedAt: NOW - 40_000, completedAt: null });
    expect([...relaunchedFailures([failedHere, elsewhere])]).toEqual([]);
    // Two review passes: the same box-written words, different runs under review.
    const reviewOfA = run("run-revA0001", { status: "failed", task: "Review the work.", resumedFrom: "run-aaaa0001", startedAt: NOW - 50_000 });
    const reviewOfB = run("run-revB0001", { status: "running", task: "Review the work.", resumedFrom: "run-bbbb0001", startedAt: NOW - 40_000, completedAt: null });
    expect([...relaunchedFailures([reviewOfA, reviewOfB])]).toEqual([]);
    // Two tries at the SAME parent: the older one is old news.
    const tryAgain = run("run-revA0002", { status: "running", task: "Review the work.", resumedFrom: "run-aaaa0001", startedAt: NOW - 30_000, completedAt: null });
    expect([...relaunchedFailures([reviewOfA, tryAgain])]).toEqual(["run-revA0001"]);
  });

  it("leaves the chat that relaunched it, and only counts its own runs: another chat's relaunch does not hide this chat's failure", () => {
    feed.runs = [refused, run("run-again001", { status: "running", task: "Write a.txt", startedAt: NOW - 40_000, completedAt: null })];
    render(<Host />);
    expect(shownIds()).toEqual(["run-again001"]);
    cleanup();
    feed.runs = [refused, run("run-again001", { status: "running", task: "Write a.txt", startedAt: NOW - 40_000, completedAt: null, originSessionKey: "agent:main:clawbox-other0001" })];
    render(<Host />);
    expect(shownIds()).toEqual(["run-fail0001"]);
  });
});

describe("a chat that draws no run card (TASK-3060)", () => {
  it("asks the box for no runs, and still for its Clawdle canvases", () => {
    feed.asked.length = 0;
    clawdleAsked.length = 0;
    function UserChat() {
      useCodingChatCards(true, undefined, { runs: false });
      return null;
    }
    render(<UserChat />);
    expect(feed.asked.every((active) => active === false)).toBe(true);
    expect(clawdleAsked.every((active) => active === true)).toBe(true);
  });
});

describe("a card redraws only when its own run moved (TASK-3060)", () => {
  it("with 24 cards: nothing redraws when the chat around them renders, ONE when one run moves", () => {
    feed.runs = Array.from({ length: 24 }, (_, i) => run(`run-card${String(i).padStart(4, "0")}`, { startedAt: NOW - 60_000 + i }));
    const { rerender } = render(<Host tick={0} />);
    expect(shownIds()).toHaveLength(24);
    expect(drawn).toHaveLength(24);
    // The chat re-renders (a streamed chunk): the same cards, nothing drawn.
    drawn.length = 0;
    rerender(<Host tick={1} />);
    expect(drawn).toEqual([]);
    // A poll brought one run's new record: that card alone.
    drawn.length = 0;
    const next = [...(feed.runs as CodingAgentActivity[])];
    next[7] = { ...next[7], summaryLine: "Done, with tests." };
    feed.runs = next;
    rerender(<Host tick={2} />);
    expect(drawn).toEqual(["run-card0007"]);
  });

  it("hands the host the same narrowed cards while nothing moved", () => {
    feed.runs = [run("run-same0001")];
    const seen: unknown[] = [];
    function Probe({ tick }: { tick: number }) {
      const cards = useCodingChatCards(true);
      seen.push(cardsForChat(cards, "main"));
      return <span data-tick={tick} />;
    }
    const { rerender } = render(<Probe tick={0} />);
    rerender(<Probe tick={1} />);
    expect(seen).toHaveLength(2);
    expect(seen[1]).toBe(seen[0]);
  });
});
