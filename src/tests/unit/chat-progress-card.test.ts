import { describe, expect, it } from "vitest";
import {
  PROGRESS_CARD_COLLAPSED_KEY,
  PROGRESS_CARD_CHANGED_EVENT,
  PROGRESS_CARD_DISMISSED_KEY,
  PROGRESS_CARD_GET_METHOD,
  PROGRESS_CARD_PUT_METHOD,
  PROGRESS_CARD_REFRESH_METHOD,
  MAX_PROGRESS_CARD_DISMISSALS,
  forgetProgressCardDismissal,
  isProgressCardDismissed,
  parseProgressCard,
  parseProgressCardChanged,
  parseProgressCardResponse,
  parseProgressSteps,
  progressCardAge,
  progressCardCounts,
  progressCardCurrentStep,
  progressCardDismissKey,
  progressCardEventMatches,
  progressCardScopeKey,
  readProgressCardCollapsed,
  readProgressCardDismissals,
  writeProgressCardCollapsed,
  writeProgressCardDismissal,
  DEFAULT_PROGRESS_CARD_STALE_MINUTES,
  PROGRESS_CARD_AUTO_REFRESHED_KEY,
  claimProgressCardAutoRefresh,
  formatProgressCardSince,
  isProgressCardStale,
  parseProgressCardStaleMinutes,
  progressCardWaitingFor,
  progressStepWaitingFor,
} from "@/lib/chat-progress-card";

/**
 * The gateway's progress card as the chat reads it (TASK-896). The method and
 * event names and the card's shape are OpenClaw 2026.9.x's
 * (`packages/gateway-protocol/src/schema/progress-card.ts`); these tests pin
 * the parse the card is drawn from.
 */

const CARD = {
  sessionKey: "agent:main:main",
  revision: 4,
  updatedAt: 1_758_200_000_000,
  markdown: "Tests are running.",
  steps: [
    { step: "Inspect the failing route", status: "completed" },
    { step: "Repair the session owner", status: "in_progress" },
    { step: "Run focused verification", status: "pending" },
  ],
};

describe("the wire names", () => {
  it("are the gateway's own", () => {
    expect(PROGRESS_CARD_GET_METHOD).toBe("progressCard.get");
    expect(PROGRESS_CARD_CHANGED_EVENT).toBe("progressCard.changed");
    expect(PROGRESS_CARD_PUT_METHOD).toBe("progressCard.put");
    expect(PROGRESS_CARD_REFRESH_METHOD).toBe("progressCard.refresh");
  });
});

describe("parseProgressCard", () => {
  it("reads a full card", () => {
    expect(parseProgressCard(CARD)).toEqual({ ...CARD, steps: CARD.steps });
  });

  it("reads the card out of a progressCard.get answer", () => {
    expect(parseProgressCardResponse({ card: CARD })?.revision).toBe(4);
    expect(parseProgressCardResponse({ card: null })).toBeNull();
    expect(parseProgressCardResponse(null)).toBeNull();
    expect(parseProgressCardResponse("nope")).toBeNull();
  });

  it("is null for a card with both parts empty — the documented clear", () => {
    expect(parseProgressCard({ ...CARD, markdown: "", steps: [] })).toBeNull();
    expect(parseProgressCard({ ...CARD, markdown: "   \n ", steps: undefined })).toBeNull();
    expect(parseProgressCard({ sessionKey: "agent:main:main", revision: 2, updatedAt: 1 })).toBeNull();
  });

  it("keeps a card that has only a note or only a plan", () => {
    expect(parseProgressCard({ ...CARD, steps: undefined })?.steps).toEqual([]);
    expect(parseProgressCard({ ...CARD, markdown: undefined })?.markdown).toBe("");
  });

  it("does not trust the numbers it is sent", () => {
    const card = parseProgressCard({ ...CARD, revision: "4", updatedAt: Number.NaN });
    expect(card?.revision).toBe(0);
    expect(card?.updatedAt).toBeNull();
    // Past the last time a Date can hold, `toISOString` would throw in the header.
    expect(parseProgressCard({ ...CARD, updatedAt: 8.64e15 + 1 })?.updatedAt).toBeNull();
    expect(parseProgressCard({ ...CARD, updatedAt: 8.64e15 })?.updatedAt).toBe(8.64e15);
  });

  it("is null for anything that is not an object", () => {
    for (const value of [null, undefined, 3, "card", [CARD]]) expect(parseProgressCard(value)).toBeNull();
  });
});

describe("parseProgressSteps", () => {
  it("drops entries without text or with an unknown status", () => {
    expect(parseProgressSteps([
      { step: "ok", status: "pending" },
      { step: "", status: "pending" },
      { step: "   ", status: "completed" },
      { step: "bad", status: "failed" },
      { step: 7, status: "pending" },
      null,
      "text",
    ])).toEqual([{ step: "ok", status: "pending" }]);
  });

  it("keeps at most one step in progress — the first — and reads later ones as pending", () => {
    expect(parseProgressSteps([
      { step: "a", status: "in_progress" },
      { step: "b", status: "in_progress" },
      { step: "c", status: "completed" },
    ]).map((s) => s.status)).toEqual(["in_progress", "pending", "completed"]);
  });

  it("stops at the gateway's 50 steps and 512 characters a step", () => {
    const many = Array.from({ length: 70 }, (_, i) => ({ step: `s${i}`, status: "pending" }));
    expect(parseProgressSteps(many)).toHaveLength(50);
    expect(parseProgressSteps([{ step: "x".repeat(900), status: "pending" }])[0].step).toHaveLength(512);
  });

  it("removes invisible and bidi characters and folds whitespace", () => {
    expect(parseProgressSteps([{ step: " Run\u202E the\u200B tests \n now ", status: "pending" }])[0].step).toBe("Run the tests now");
  });
});

describe("parseProgressCardChanged", () => {
  it("reads the event payload, revision or null", () => {
    expect(parseProgressCardChanged({ sessionKey: "agent:main:main", revision: 5 })).toEqual({ sessionKey: "agent:main:main", revision: 5 });
    expect(parseProgressCardChanged({ sessionKey: "agent:main:main", revision: null })).toEqual({ sessionKey: "agent:main:main", revision: null });
  });

  it("is null without a session key", () => {
    expect(parseProgressCardChanged({ revision: 3 })).toBeNull();
    expect(parseProgressCardChanged({ sessionKey: "  ", revision: 3 })).toBeNull();
    expect(parseProgressCardChanged(null)).toBeNull();
  });
});

describe("which session an event is about", () => {
  it("qualifies a bare key with its agent, as the gateway's display key does", () => {
    expect(progressCardScopeKey("main")).toBe("agent:main:main");
    expect(progressCardScopeKey("global", "research")).toBe("agent:research:global");
    expect(progressCardScopeKey("agent:main:abc")).toBe("agent:main:abc");
  });

  it("matches the chat's own agent-qualified key", () => {
    expect(progressCardEventMatches("agent:main:main", "agent:main:main")).toBe(true);
    expect(progressCardEventMatches("agent:main:tab-2", "agent:main:main")).toBe(false);
    expect(progressCardEventMatches("agent:ops:main", "agent:main:main")).toBe(false);
  });

  it("matches a bare key against the qualified key the event carries", () => {
    expect(progressCardEventMatches("agent:main:main", "main")).toBe(true);
    expect(progressCardEventMatches("agent:ops:main", "main")).toBe(true);
    expect(progressCardEventMatches("agent:main:other", "main")).toBe(false);
  });

  it("prefers the key the gateway returned with the card", () => {
    expect(progressCardEventMatches("agent:ops:main", "main", "agent:ops:main")).toBe(true);
    expect(progressCardEventMatches("AGENT:MAIN:MAIN", "agent:main:main")).toBe(true);
  });

  it("never matches an empty key", () => {
    expect(progressCardEventMatches("", "agent:main:main")).toBe(false);
    expect(progressCardEventMatches("agent:main:main", "")).toBe(false);
  });
});

describe("the header's facts", () => {
  it("names the step in progress, else the next one pending, else nothing", () => {
    const card = parseProgressCard(CARD)!;
    expect(progressCardCurrentStep(card)?.step).toBe("Repair the session owner");
    expect(progressCardCurrentStep({ steps: [{ step: "a", status: "completed" }, { step: "b", status: "pending" }] })?.step).toBe("b");
    expect(progressCardCurrentStep({ steps: [{ step: "a", status: "completed" }] })).toBeNull();
  });

  it("counts done over total", () => {
    expect(progressCardCounts(parseProgressCard(CARD)!)).toEqual({ done: 1, total: 3, blocked: 0 });
    expect(progressCardCounts({ steps: [] })).toEqual({ done: 0, total: 0, blocked: 0 });
  });

  it("says how long ago the card was written, in one unit", () => {
    const at = 1_000_000_000_000;
    expect(progressCardAge(at, at + 20_000)).toEqual({ unit: "now", n: 0 });
    expect(progressCardAge(at, at + 5 * 60_000)).toEqual({ unit: "minutes", n: 5 });
    expect(progressCardAge(at, at + 2 * 3_600_000 + 59_000)).toEqual({ unit: "hours", n: 2 });
    expect(progressCardAge(at, at + 3 * 86_400_000)).toEqual({ unit: "days", n: 3 });
    // The browser's clock behind the box's: not a negative age.
    expect(progressCardAge(at + 90_000, at)).toEqual({ unit: "now", n: 0 });
    expect(progressCardAge(null, at)).toBeNull();
  });
});

describe("the fold survives a reload", () => {
  function memoryStorage() {
    const store = new Map<string, string>();
    return {
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, value: string) => { store.set(key, value); },
      store,
    };
  }

  it("round-trips through storage under its own key", () => {
    const storage = memoryStorage();
    expect(readProgressCardCollapsed(storage)).toBe(false);
    writeProgressCardCollapsed(true, storage);
    expect(storage.store.get(PROGRESS_CARD_COLLAPSED_KEY)).toBe("1");
    expect(readProgressCardCollapsed(storage)).toBe(true);
    writeProgressCardCollapsed(false, storage);
    expect(readProgressCardCollapsed(storage)).toBe(false);
  });

  it("reads as open when storage is missing or throws", () => {
    expect(readProgressCardCollapsed(null)).toBe(false);
    const throwing = { getItem: () => { throw new Error("denied"); }, setItem: () => { throw new Error("quota"); } };
    expect(readProgressCardCollapsed(throwing)).toBe(false);
    expect(() => writeProgressCardCollapsed(true, throwing)).not.toThrow();
  });
});

describe("a dismissed card stays put away until the agent writes again (TASK-2147)", () => {
  function memoryStorage() {
    const store = new Map<string, string>();
    return {
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, value: string) => { store.set(key, value); },
      removeItem: (key: string) => { store.delete(key); },
      store,
    };
  }
  const shown = { sessionKey: "agent:main:main", revision: 4, updatedAt: 1_758_200_000_000 };

  it("hides exactly the revision and write time it was dismissed at", () => {
    const storage = memoryStorage();
    expect(isProgressCardDismissed(shown, readProgressCardDismissals(storage))).toBe(false);
    writeProgressCardDismissal(shown, storage, 1);
    const dismissals = readProgressCardDismissals(storage);
    expect(dismissals).toEqual({ "agent:main:main": { revision: 4, updatedAt: 1_758_200_000_000, at: 1 } });
    expect(isProgressCardDismissed(shown, dismissals)).toBe(true);
    // The agent's next write: a new revision, or a card that restarted its count after a clear.
    expect(isProgressCardDismissed({ ...shown, revision: 5, updatedAt: shown.updatedAt + 1 }, dismissals)).toBe(false);
    expect(isProgressCardDismissed({ ...shown, updatedAt: shown.updatedAt + 60_000 }, dismissals)).toBe(false);
    // Another session's card is not this one.
    expect(isProgressCardDismissed({ ...shown, sessionKey: "agent:main:clawbox-tab" }, dismissals)).toBe(false);
  });

  it("files a bare key and its agent-qualified form as one session", () => {
    expect(progressCardDismissKey({ sessionKey: "Main" })).toBe("agent:main:main");
    expect(progressCardDismissKey({ sessionKey: "agent:main:main" })).toBe("agent:main:main");
    expect(progressCardDismissKey({ sessionKey: "  " })).toBe("");
    const storage = memoryStorage();
    writeProgressCardDismissal({ ...shown, sessionKey: "main" }, storage);
    expect(isProgressCardDismissed(shown, readProgressCardDismissals(storage))).toBe(true);
  });

  it("keeps one entry per session, the newest sessions only", () => {
    const storage = memoryStorage();
    writeProgressCardDismissal(shown, storage, 1);
    writeProgressCardDismissal({ ...shown, revision: 5 }, storage, 2);
    expect(Object.keys(readProgressCardDismissals(storage))).toEqual(["agent:main:main"]);
    for (let i = 0; i < MAX_PROGRESS_CARD_DISMISSALS + 5; i++) {
      writeProgressCardDismissal({ ...shown, sessionKey: `agent:main:tab-${i}` }, storage, 10 + i);
    }
    const kept = readProgressCardDismissals(storage);
    expect(Object.keys(kept)).toHaveLength(MAX_PROGRESS_CARD_DISMISSALS);
    expect(kept["agent:main:main"]).toBeUndefined();
    expect(kept[`agent:main:tab-${MAX_PROGRESS_CARD_DISMISSALS + 4}`]).toBeDefined();
  });

  it("forgets a session's dismissal, and the key when nothing is left", () => {
    const storage = memoryStorage();
    writeProgressCardDismissal(shown, storage);
    expect(forgetProgressCardDismissal({ sessionKey: "agent:main:other" }, storage)).toHaveProperty(["agent:main:main"]);
    expect(forgetProgressCardDismissal(shown, storage)).toEqual({});
    expect(storage.store.has(PROGRESS_CARD_DISMISSED_KEY)).toBe(false);
  });

  it("reads nothing from missing, throwing or malformed storage", () => {
    expect(readProgressCardDismissals(null)).toEqual({});
    const throwing = { getItem: () => { throw new Error("denied"); }, setItem: () => { throw new Error("quota"); }, removeItem: () => {} };
    expect(readProgressCardDismissals(throwing)).toEqual({});
    expect(() => writeProgressCardDismissal(shown, throwing)).not.toThrow();
    const storage = memoryStorage();
    storage.setItem(PROGRESS_CARD_DISMISSED_KEY, "not json");
    expect(readProgressCardDismissals(storage)).toEqual({});
    storage.setItem(PROGRESS_CARD_DISMISSED_KEY, JSON.stringify({ a: { revision: "4" }, b: null, c: { revision: 2, updatedAt: "x" } }));
    expect(readProgressCardDismissals(storage)).toEqual({ c: { revision: 2, updatedAt: null, at: 0 } });
  });
});

describe("a card nobody is moving (TASK-3662)", () => {
  function memoryStorage() {
    const store = new Map<string, string>();
    return { getItem: (key: string) => store.get(key) ?? null, setItem: (key: string, value: string) => { store.set(key, value); } };
  }
  const MIN = 60_000;
  const at = 1_800_000_000_000;
  const steps = [
    { step: "Plan the work", status: "completed" as const },
    { step: "Build the app", status: "in_progress" as const },
    { step: "Review", status: "pending" as const },
  ];

  it("is stale once its step in progress is older than the setting, 20 minutes by default", () => {
    expect(DEFAULT_PROGRESS_CARD_STALE_MINUTES).toBe(20);
    expect(isProgressCardStale({ steps, updatedAt: at }, at + 19 * MIN)).toBe(false);
    expect(isProgressCardStale({ steps, updatedAt: at }, at + 20 * MIN)).toBe(true);
    expect(isProgressCardStale({ steps, updatedAt: at }, at + 11 * 60 * MIN)).toBe(true);
    expect(isProgressCardStale({ steps, updatedAt: at }, at + 20 * MIN, 30)).toBe(false);
    expect(isProgressCardStale({ steps, updatedAt: at }, at + 5 * MIN, 5)).toBe(true);
  });

  it("is never stale without a step in progress, without a time, or when the step waits for the owner", () => {
    const old = at + 24 * 60 * MIN;
    expect(isProgressCardStale({ steps: steps.map((s) => ({ ...s, status: "completed" as const })), updatedAt: at }, old)).toBe(false);
    expect(isProgressCardStale({ steps: [{ step: "Review", status: "pending" }], updatedAt: at }, old)).toBe(false);
    expect(isProgressCardStale({ steps, updatedAt: null }, old)).toBe(false);
    expect(isProgressCardStale({ steps: [{ step: "Waiting for you: merge PR #12", status: "in_progress" }], updatedAt: at }, old)).toBe(false);
  });

  it("reads the setting as whole minutes from 1 to a week, else the default", () => {
    expect(parseProgressCardStaleMinutes(45)).toBe(45);
    expect(parseProgressCardStaleMinutes("90")).toBe(90);
    for (const bad of [undefined, null, "", "abc", 0, -5, 2.5, 7 * 24 * 60 + 1, {}]) {
      expect(parseProgressCardStaleMinutes(bad)).toBe(20);
    }
  });

  it("says the time alone for a write earlier today and the date too for an older one", () => {
    const morning = new Date(2026, 11, 17, 9, 5).getTime();
    expect(formatProgressCardSince(morning, new Date(2026, 11, 17, 20, 0).getTime(), "en-GB")).toBe("09:05");
    expect(formatProgressCardSince(morning, new Date(2026, 11, 18, 8, 0).getTime(), "en-GB")).toMatch(/17 Dec 2026/);
  });

  it("asks for one automatic refresh per write of the card, across reloads, never in a loop", () => {
    const storage = memoryStorage();
    const card = { sessionKey: "agent:main:main", revision: 7, updatedAt: at };
    expect(claimProgressCardAutoRefresh(card, storage)).toBe(true);
    expect(claimProgressCardAutoRefresh(card, storage)).toBe(false);
    // A bare key is the same session.
    expect(claimProgressCardAutoRefresh({ ...card, sessionKey: "main" }, storage)).toBe(false);
    expect(JSON.parse(storage.getItem(PROGRESS_CARD_AUTO_REFRESHED_KEY)!)).toEqual({ "agent:main:main": "7@1800000000000" });
    // A newer write is a new card: it may be asked about once, when it goes stale too.
    expect(claimProgressCardAutoRefresh({ ...card, revision: 8, updatedAt: at + MIN }, storage)).toBe(true);
    expect(claimProgressCardAutoRefresh({ ...card, revision: 8, updatedAt: at + MIN }, storage)).toBe(false);
    // Another session is its own.
    expect(claimProgressCardAutoRefresh({ ...card, sessionKey: "agent:main:tab-1" }, storage)).toBe(true);
  });

  it("still asks only once per page when storage cannot keep it", () => {
    const broken = { getItem: () => { throw new Error("denied"); }, setItem: () => { throw new Error("denied"); } };
    const card = { sessionKey: "agent:main:other", revision: 3, updatedAt: at };
    expect(claimProgressCardAutoRefresh(card, broken)).toBe(true);
    expect(claimProgressCardAutoRefresh(card, broken)).toBe(false);
  });
});

describe("waiting for the owner (TASK-3662)", () => {
  it("reads an unfinished step that starts 'Waiting for you:' as blocked", () => {
    expect(progressStepWaitingFor({ step: "Waiting for you: merge PR #12", status: "in_progress" })).toBe("merge PR #12");
    expect(progressStepWaitingFor({ step: "waiting on you — approve the deploy", status: "pending" })).toBe("approve the deploy");
    expect(progressStepWaitingFor({ step: "Waiting for you: merge PR #12", status: "completed" })).toBeNull();
    expect(progressStepWaitingFor({ step: "Waiting for CI", status: "in_progress" })).toBeNull();
    expect(progressStepWaitingFor({ step: "Waiting for you:", status: "pending" })).toBeNull();
  });

  it("counts waiting steps as blocked, apart from done and in progress", () => {
    const card = parseProgressCard({
      sessionKey: "agent:main:main",
      revision: 2,
      steps: [
        { step: "Build", status: "completed" },
        { step: "Waiting for you: review 3 PRs", status: "in_progress" },
        { step: "Deploy", status: "pending" },
      ],
    })!;
    expect(progressCardCounts(card)).toEqual({ done: 1, total: 3, blocked: 1 });
    expect(progressCardWaitingFor(card)).toBe("review 3 PRs");
  });

  it("finds it in the note too, through a list mark, a quote or bold", () => {
    const of = (markdown: string) => progressCardWaitingFor({ steps: [], markdown });
    expect(of("All built.\n\n**Waiting for you:** merge PR #12 and #13")).toBe("merge PR #12 and #13");
    expect(of("- Waiting for you: pick a name")).toBe("pick a name");
    expect(of("> waiting for you - the API key")).toBe("the API key");
    expect(of("Tests are running.")).toBeNull();
    expect(of("- [ ] Waiting for you: approve the deploy")).toBe("approve the deploy");
    expect(of("1. Waiting for you: rename the repo")).toBe("rename the repo");
    // A step wins over the note.
    expect(progressCardWaitingFor({ steps: [{ step: "Waiting for you: sign in", status: "pending" }], markdown: "Waiting for you: other" })).toBe("sign in");
  });
});

describe("a note that waits for the owner (TASK-3662)", () => {
  const at = 1_800_000_000_000;
  const card = {
    sessionKey: "agent:main:main",
    revision: 3,
    updatedAt: at,
    markdown: "**Waiting for you:** merge PR #12",
    steps: [
      { step: "Build", status: "completed" as const },
      { step: "Ship", status: "in_progress" as const },
    ],
  };

  it("blocks the step in progress: counted as blocked, never stale", () => {
    expect(progressCardCounts(card)).toEqual({ done: 1, total: 2, blocked: 1 });
    expect(isProgressCardStale(card, at + 11 * 3_600_000)).toBe(false);
    // Without the note the same card is stale.
    expect(isProgressCardStale({ ...card, markdown: "" }, at + 11 * 3_600_000)).toBe(true);
    expect(progressCardCounts({ ...card, markdown: "" })).toEqual({ done: 1, total: 2, blocked: 0 });
  });

  it("does not block an unrelated step in progress when a step itself waits", () => {
    const steps = [
      { step: "Ship", status: "in_progress" as const },
      { step: "Waiting for you: approve the release notes", status: "pending" as const },
    ];
    // Only the waiting step is blocked, with or without a note saying so too.
    expect(progressCardCounts({ ...card, steps })).toEqual({ done: 0, total: 2, blocked: 1 });
    expect(progressCardCounts({ ...card, steps, markdown: "" })).toEqual({ done: 0, total: 2, blocked: 1 });
    // "Ship" is still being worked on, so an old card with it in progress is stale.
    expect(isProgressCardStale({ ...card, steps }, at + 11 * 3_600_000)).toBe(true);
    expect(isProgressCardStale({ ...card, steps, markdown: "" }, at + 11 * 3_600_000)).toBe(true);
  });
});
