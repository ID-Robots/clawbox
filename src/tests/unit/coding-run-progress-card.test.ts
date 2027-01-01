import { beforeEach, describe, expect, it, vi } from "vitest";
import type { CodingRun } from "@/lib/coding-agent";

/**
 * TASK-3662 (c) and TASK-3512: when a coding run (or team) a chat delegated a
 * step to really completes, the BOX ticks that step on the chat's progress
 * card — `progressCard.get` then `progressCard.put` over its own gateway link,
 * no assistant turn — and only that step: the one naming the run, else the one
 * in progress when it was delegated. The rest stays the assistant's.
 */

const getActiveHarness = vi.hoisted(() => vi.fn());
vi.mock("@/lib/harness", () => ({ getActiveHarness, getEdition: vi.fn(() => "openclaw") }));

const gateway = vi.hoisted(() => {
  class GatewayWsUnavailableError extends Error {}
  class GatewayRpcError extends Error {}
  return {
    GatewayWsUnavailableError,
    GatewayRpcError,
    gatewayWsCall: vi.fn(),
    gatewayWsSessionCall: vi.fn(),
    gatewayWsChatSendMain: vi.fn(),
    gatewayWsActiveSessions: vi.fn(),
  };
});
vi.mock("@/lib/openclaw-gateway-ws", () => gateway);
vi.mock("@/lib/mcp-token", () => ({ getMcpToken: () => "mcp-bearer-for-the-test" }));
const waitForRun = vi.hoisted(() => vi.fn(async () => null));
vi.mock("@/lib/coding-agent", () => ({ waitForRun }));
// The kv-store in memory, this file's own: test files running beside it share one data folder,
// and one of them deletes kv.json before each of its tests.
const kvData = vi.hoisted(() => new Map<string, string>());
/** A kv.json that the strict read finds unreadable: kvUpdateStrict throws and writes nothing, as the real one does. */
const kvStrict = vi.hoisted(() => ({ fails: false }));
vi.mock("@/lib/kv-store", () => {
  const all = (prefix = "") => Object.fromEntries([...kvData].filter(([k]) => k.startsWith(prefix)));
  const replace = (data: Record<string, string>) => { kvData.clear(); for (const [k, v] of Object.entries(data)) kvData.set(k, v); };
  return {
    kvGet: (key: string) => kvData.get(key) ?? null,
    kvSet: (key: string, value: string) => { kvData.set(key, value); },
    kvDelete: (key: string) => { kvData.delete(key); },
    kvGetAll: all,
    kvSetMany: (entries: Record<string, string>) => { for (const [k, v] of Object.entries(entries)) kvData.set(k, v); },
    kvClear: () => { kvData.clear(); },
    kvReadStrict: () => all(),
    kvUpdateStrict: <T,>(mutate: (data: Record<string, string>) => T): T => {
      if (kvStrict.fails) throw new SyntaxError("Unexpected end of JSON input");
      const data = all(); const result = mutate(data); replace(data); return result;
    },
  };
});

import { kvGet } from "@/lib/kv-store";
import {
  DELEGATED_STEP_KEY_PREFIX,
  DELEGATION_WINDOW_MS,
  delegatedStepOf,
  noteDelegatedStep,
  tickDelegatedStepOnCard,
  tickDelegatedSteps,
  type CardStep,
} from "@/lib/coding-run-progress-card";
import { announceCodingAgent, announceCodingRunToChat, recordRunChatOrigin } from "@/lib/coding-agent-notify";
import { ENDED_WITH_LIVE_WORK, RUNNER_STEP } from "@/lib/coding-agent-progress";

const TAB = "agent:main:clawbox-abc123def456";
const HOUR = 3_600_000;

/** The 17.12 shape: a plan of several steps, one delegated to a coding run. */
const PLAN: CardStep[] = [
  { step: "Read the issue", status: "completed" },
  { step: "Build the app (run-k3x9q2ab)", status: "in_progress" },
  { step: "Write the docs", status: "pending" },
  { step: "Open the PRs", status: "pending" },
];

/** The gateway: answers `get` with `card`, records every `put`. */
function gatewayWith(card: Record<string, unknown> | null) {
  const puts: Array<{ sessionKey: string | null; params: Record<string, unknown> }> = [];
  gateway.gatewayWsSessionCall.mockImplementation(async (method: string, sessionKey: string | null, params: Record<string, unknown>) => {
    if (method === "progressCard.get") return { card };
    if (method === "progressCard.put") {
      puts.push({ sessionKey, params });
      return { card: { ...card, steps: params.plan, revision: 99 } };
    }
    throw new Error(`unexpected ${method}`);
  });
  return puts;
}

function run(over: Partial<CodingRun> = {}): CodingRun {
  return {
    id: "run-k3x9q2ab",
    task: "Build the app",
    summary: "",
    error: null,
    projectId: "site",
    status: "completed",
    startedAt: 1_000_000,
    completedAt: 1_095_000,
    numTurns: 7,
    filesTouched: ["index.html"],
    permissionDenials: 0,
    team: null,
    originSessionKey: "main",
    ...over,
  } as CodingRun;
}

beforeEach(() => {
  vi.clearAllMocks();
  kvData.clear();
  kvStrict.fails = false;
  getActiveHarness.mockResolvedValue("openclaw");
  // The chat leg and Telegram are other tests'; here only the card may leave the box.
  process.env.CLAWBOX_CODING_AGENT_TELEGRAM = "off";
  gateway.gatewayWsCall.mockResolvedValue({});
  gateway.gatewayWsChatSendMain.mockResolvedValue({ sessionKey: "agent:main:main" });
});

describe("which step a finished run ticks", () => {
  it("ticks the step that names the run, and nothing else", () => {
    expect(tickDelegatedSteps(PLAN, ["run-k3x9q2ab"], null)).toEqual([
      PLAN[0],
      { step: "Build the app (run-k3x9q2ab)", status: "completed" },
      PLAN[2],
      PLAN[3],
    ]);
  });

  it("knows a resumed run by the run it continues, and a team by its id", () => {
    expect(tickDelegatedSteps(PLAN, ["run-newone01", "run-k3x9q2ab"], null)?.[1].status).toBe("completed");
    const team = [{ step: "Team team-0a1b2c3d builds it", status: "pending" as const }];
    expect(tickDelegatedSteps(team, ["team-0a1b2c3d"], null)).toEqual([{ step: "Team team-0a1b2c3d builds it", status: "completed" }]);
  });

  it("never takes a longer id for this one", () => {
    const steps = [{ step: "Build (run-k3x9q2abc)", status: "in_progress" as const }];
    expect(tickDelegatedSteps(steps, ["run-k3x9q2ab"], null)).toBeNull();
  });

  it("falls back to the step in progress at delegation, only while it reads the same", () => {
    const plain = PLAN.map((s, i) => (i === 1 ? { ...s, step: "Build the app" } : s));
    expect(tickDelegatedSteps(plain, ["run-k3x9q2ab"], "Build the app")?.[1]).toEqual({ step: "Build the app", status: "completed" });
    expect(tickDelegatedSteps(plain, ["run-k3x9q2ab"], "Build the website")).toBeNull();
    expect(tickDelegatedSteps(plain, ["run-k3x9q2ab"], null)).toBeNull();
  });

  it("prefers the named step over the noted one", () => {
    const next = tickDelegatedSteps(PLAN, ["run-k3x9q2ab"], "Write the docs");
    expect(next?.map((s) => s.status)).toEqual(["completed", "completed", "pending", "pending"]);
  });

  it("changes nothing for a step already done or one waiting for the owner", () => {
    expect(tickDelegatedSteps([{ step: "Build (run-k3x9q2ab)", status: "completed" }], ["run-k3x9q2ab"], null)).toBeNull();
    expect(tickDelegatedSteps([{ step: "Waiting for you: merge run-k3x9q2ab's PR", status: "in_progress" }], ["run-k3x9q2ab"], null)).toBeNull();
  });
});

describe("the step noted at delegation", () => {
  const start = 50 * HOUR;
  const steps = [{ step: "Plan", status: "completed" }, { step: "Build the app", status: "in_progress" }];

  it("is the step in progress on a card the delegating turn wrote", () => {
    expect(delegatedStepOf({ steps, updatedAt: start + 20_000 }, start, ["run-k3x9q2ab"])).toBe("Build the app");
    expect(delegatedStepOf({ steps, updatedAt: start - 5 * 60_000 }, start, ["run-k3x9q2ab"])).toBe("Build the app");
  });

  it("is none on an old plan left on screen (the 17.12 card, 11 h old)", () => {
    expect(delegatedStepOf({ steps, updatedAt: start - 11 * HOUR }, start, ["run-k3x9q2ab"])).toBeNull();
    expect(delegatedStepOf({ steps, updatedAt: start - DELEGATION_WINDOW_MS - 1 }, start, ["run-k3x9q2ab"])).toBeNull();
  });

  it("takes a step whose words only look like an id (\"Team-wide review\")", () => {
    const words = [{ step: "Team-wide review", status: "in_progress" }];
    expect(delegatedStepOf({ steps: words, updatedAt: start }, start, ["run-k3x9q2ab"])).toBe("Team-wide review");
  });

  it("is none for a step that waits for the owner, names another run, or a card with no step in progress", () => {
    const at = start + 1_000;
    expect(delegatedStepOf({ steps: [{ step: "Waiting for you: pick a name", status: "in_progress" }], updatedAt: at }, start, ["run-k3x9q2ab"])).toBeNull();
    expect(delegatedStepOf({ steps: [{ step: "Fix CI (run-zzzz0000)", status: "in_progress" }], updatedAt: at }, start, ["run-k3x9q2ab"])).toBeNull();
    expect(delegatedStepOf({ steps: [{ step: "Plan", status: "pending" }], updatedAt: at }, start, ["run-k3x9q2ab"])).toBeNull();
    expect(delegatedStepOf(null, start, ["run-k3x9q2ab"])).toBeNull();
  });
});

describe("the box ticks the card when the run completes", () => {
  it("reads the delegating chat's card and writes it back with the step done, note kept, no chat turn", async () => {
    const puts = gatewayWith({ sessionKey: "agent:main:main", revision: 4, updatedAt: 1, markdown: "Three PRs to go.", steps: PLAN });
    await expect(tickDelegatedStepOnCard({ ids: ["run-k3x9q2ab"], originSessionKey: "main", completed: true })).resolves.toBe("ticked");
    // `null` is the main conversation, the key the gateway's hello names.
    expect(gateway.gatewayWsSessionCall).toHaveBeenCalledWith("progressCard.get", null, {}, expect.any(Object));
    expect(puts).toEqual([{
      sessionKey: null,
      params: {
        plan: [PLAN[0], { step: "Build the app (run-k3x9q2ab)", status: "completed" }, PLAN[2], PLAN[3]],
        markdown: "Three PRs to go.",
      },
    }]);
    expect(gateway.gatewayWsChatSendMain).not.toHaveBeenCalled();
    expect(gateway.gatewayWsCall).not.toHaveBeenCalled();
  });

  it("writes a tab's card under the tab's own key", async () => {
    const puts = gatewayWith({ revision: 2, updatedAt: 1, steps: PLAN });
    await tickDelegatedStepOnCard({ ids: ["run-k3x9q2ab"], originSessionKey: TAB, completed: true });
    expect(puts.map((p) => p.sessionKey)).toEqual([TAB]);
    expect(puts[0].params).not.toHaveProperty("markdown");
  });

  it("leaves the card alone for a run that did not complete, on Hermes, or without a chat that delegated it", async () => {
    gatewayWith({ revision: 2, updatedAt: 1, steps: PLAN });
    await expect(tickDelegatedStepOnCard({ ids: ["run-k3x9q2ab"], originSessionKey: "main", completed: false })).resolves.toBe("skipped");
    await expect(tickDelegatedStepOnCard({ ids: ["run-k3x9q2ab"], originSessionKey: null, completed: true })).resolves.toBe("skipped");
    await expect(tickDelegatedStepOnCard({ ids: ["run-k3x9q2ab"], originSessionKey: "agent:main:telegram:direct:1", completed: true })).resolves.toBe("skipped");
    getActiveHarness.mockResolvedValue("hermes");
    await expect(tickDelegatedStepOnCard({ ids: ["run-k3x9q2ab"], originSessionKey: "main", completed: true })).resolves.toBe("skipped");
    expect(gateway.gatewayWsSessionCall).not.toHaveBeenCalled();
  });

  it("writes nothing when no step is linked, and never throws when the gateway fails", async () => {
    gatewayWith({ revision: 2, updatedAt: 1, steps: [{ step: "Build the app", status: "in_progress" }] });
    await expect(tickDelegatedStepOnCard({ ids: ["run-k3x9q2ab"], originSessionKey: "main", completed: true })).resolves.toBe("unchanged");
    gatewayWith(null);
    await expect(tickDelegatedStepOnCard({ ids: ["run-k3x9q2ab"], originSessionKey: "main", completed: true })).resolves.toBe("unchanged");
    gateway.gatewayWsSessionCall.mockRejectedValue(new gateway.GatewayWsUnavailableError("down"));
    await expect(tickDelegatedStepOnCard({ ids: ["run-k3x9q2ab"], originSessionKey: "main", completed: true })).resolves.toBe("failed");
  });

  it("uses the step noted just after delegation when the step does not name the run (TASK-3512)", async () => {
    const plan = [
      { step: "Plan the app", status: "completed" },
      { step: "Build the app", status: "in_progress" },
      { step: "Check it", status: "pending" },
      { step: "Tell the owner", status: "pending" },
    ];
    const startedAt = Date.now();
    gatewayWith({ revision: 3, updatedAt: startedAt + 5_000, steps: plan });
    noteDelegatedStep({ ids: ["run-note0001"], originSessionKey: "main", startedAt }, 0);
    await vi.waitFor(() => expect(kvGet(`${DELEGATED_STEP_KEY_PREFIX}run-note0001`)).not.toBeNull());
    expect(JSON.parse(kvGet(`${DELEGATED_STEP_KEY_PREFIX}run-note0001`)!)).toEqual({ origin: "main", step: "Build the app" });

    const puts = gatewayWith({ revision: 5, updatedAt: startedAt + 60_000, steps: plan });
    await expect(tickDelegatedStepOnCard({ ids: ["run-note0001"], originSessionKey: "main", completed: true })).resolves.toBe("ticked");
    expect((puts[0].params.plan as CardStep[]).map((s) => s.status)).toEqual(["completed", "completed", "pending", "pending"]);
    // Used once: the record goes with the finish.
    expect(kvGet(`${DELEGATED_STEP_KEY_PREFIX}run-note0001`)).toBeNull();
  });
});

describe("a run done before the note was due", () => {
  const plan = [
    { step: "Read the request", status: "completed" },
    { step: "Build hello.txt with a coding run", status: "in_progress" },
    { step: "Check hello.txt", status: "pending" },
  ];

  it("ticks the step in progress on the card as the delegating turn left it", async () => {
    const startedAt = Date.now();
    const puts = gatewayWith({ revision: 9, updatedAt: startedAt - 1_000, steps: plan });
    await expect(tickDelegatedStepOnCard({ ids: ["run-quick001"], originSessionKey: "main", startedAt, completed: true })).resolves.toBe("ticked");
    expect((puts[0].params.plan as CardStep[]).map((s) => s.status)).toEqual(["completed", "completed", "pending"]);
  });

  it("leaves a card written since the delegation, or an old plan, alone", async () => {
    const startedAt = Date.now();
    gatewayWith({ revision: 9, updatedAt: startedAt + 5 * 60_000, steps: plan });
    await expect(tickDelegatedStepOnCard({ ids: ["run-quick002"], originSessionKey: "main", startedAt, completed: true })).resolves.toBe("unchanged");
    gatewayWith({ revision: 9, updatedAt: startedAt - 11 * HOUR, steps: plan });
    await expect(tickDelegatedStepOnCard({ ids: ["run-quick003"], originSessionKey: "main", startedAt, completed: true })).resolves.toBe("unchanged");
  });
});

describe("an ambiguous text link", () => {
  it("ticks nothing while other running work of the chat noted the same step, or two unfinished steps read the same", async () => {
    const startedAt = Date.now();
    const plan = [
      { step: "Plan the app", status: "completed" },
      { step: "Build the app", status: "in_progress" },
      { step: "Check it", status: "pending" },
    ];
    gatewayWith({ revision: 3, updatedAt: startedAt, steps: plan });
    noteDelegatedStep({ ids: ["run-amb00001"], originSessionKey: "main", startedAt }, 0);
    noteDelegatedStep({ ids: ["run-amb00002"], originSessionKey: "main", startedAt }, 0);
    await vi.waitFor(() => expect(kvGet(`${DELEGATED_STEP_KEY_PREFIX}run-amb00002`)).not.toBeNull());
    await vi.waitFor(() => expect(kvGet(`${DELEGATED_STEP_KEY_PREFIX}run-amb00001`)).not.toBeNull());

    // The first to finish cannot tell the step is its own: the other run, still going, noted it too.
    let puts = gatewayWith({ revision: 4, updatedAt: startedAt, steps: plan });
    await expect(tickDelegatedStepOnCard({ ids: ["run-amb00001"], originSessionKey: "main", startedAt, completed: true })).resolves.toBe("unchanged");
    expect(puts).toEqual([]);
    // The last one to finish holds the step alone and ticks it.
    puts = gatewayWith({ revision: 4, updatedAt: startedAt, steps: plan });
    await expect(tickDelegatedStepOnCard({ ids: ["run-amb00002"], originSessionKey: "main", startedAt, completed: true })).resolves.toBe("ticked");
    expect((puts[0].params.plan as CardStep[]).map((s) => s.status)).toEqual(["completed", "completed", "pending"]);

    // Two unfinished steps with the noted text: which one is not known.
    expect(tickDelegatedSteps([...plan, { step: "Build the app", status: "pending" }] as CardStep[], ["run-amb00003"], "Build the app")).toBeNull();

    // Other work that ended without completing keeps its note for a resume, but no longer holds the step.
    gatewayWith({ revision: 5, updatedAt: startedAt, steps: plan });
    noteDelegatedStep({ ids: ["run-amb00004"], originSessionKey: "main", startedAt }, 0);
    noteDelegatedStep({ ids: ["run-amb00005"], originSessionKey: "main", startedAt }, 0);
    await vi.waitFor(() => expect(kvGet(`${DELEGATED_STEP_KEY_PREFIX}run-amb00004`)).not.toBeNull());
    await vi.waitFor(() => expect(kvGet(`${DELEGATED_STEP_KEY_PREFIX}run-amb00005`)).not.toBeNull());
    await expect(tickDelegatedStepOnCard({ ids: ["run-amb00004"], originSessionKey: "main", startedAt, completed: false })).resolves.toBe("skipped");
    expect(JSON.parse(kvGet(`${DELEGATED_STEP_KEY_PREFIX}run-amb00004`)!)).toEqual({ origin: "main", step: "Build the app", ended: true });
    puts = gatewayWith({ revision: 5, updatedAt: startedAt, steps: plan });
    await expect(tickDelegatedStepOnCard({ ids: ["run-amb00005"], originSessionKey: "main", startedAt, completed: true })).resolves.toBe("ticked");
    expect(puts).toHaveLength(1);
  });
});

describe("two finishes for one chat", () => {
  it("tick one after another, so neither writes back the other's older copy", async () => {
    let stored: Record<string, unknown> = { revision: 1, updatedAt: 1, steps: [
      { step: "Build api (run-aaaa1111)", status: "in_progress" },
      { step: "Build web (run-bbbb2222)", status: "pending" },
      { step: "Ship", status: "pending" },
    ] };
    gateway.gatewayWsSessionCall.mockImplementation(async (method: string, _key: string | null, params: Record<string, unknown>) => {
      if (method === "progressCard.get") {
        const snapshot = structuredClone(stored);
        await new Promise((resolve) => setTimeout(resolve, 5));
        return { card: snapshot };
      }
      stored = { ...stored, steps: params.plan, revision: (stored.revision as number) + 1 };
      return { card: stored };
    });
    await Promise.all([
      tickDelegatedStepOnCard({ ids: ["run-aaaa1111"], originSessionKey: "main", completed: true }),
      tickDelegatedStepOnCard({ ids: ["run-bbbb2222"], originSessionKey: "main", completed: true }),
    ]);
    expect((stored.steps as CardStep[]).map((s) => s.status)).toEqual(["completed", "completed", "pending"]);
  });

  it("a note taken after the work finished is not kept", async () => {
    const startedAt = Date.now();
    gatewayWith({ revision: 3, updatedAt: startedAt, steps: [{ step: "Build the app", status: "in_progress" }] });
    await tickDelegatedStepOnCard({ ids: ["run-late0001"], originSessionKey: "main", completed: true });
    noteDelegatedStep({ ids: ["run-late0001"], originSessionKey: "main", startedAt }, 0);
    // Nor for work that ended without completing before its note was due: such a note would hold the step for good.
    await tickDelegatedStepOnCard({ ids: ["run-late0002"], originSessionKey: "main", completed: false });
    noteDelegatedStep({ ids: ["run-late0002"], originSessionKey: "main", startedAt }, 0);
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(kvGet(`${DELEGATED_STEP_KEY_PREFIX}run-late0001`)).toBeNull();
    expect(kvGet(`${DELEGATED_STEP_KEY_PREFIX}run-late0002`)).toBeNull();
  });
});

describe("announceCodingAgent ticks the step at once", () => {
  it("ticks a completed run's step without waiting for the chat leg's settle", async () => {
    let settle: () => void = () => {};
    waitForRun.mockImplementation(() => new Promise((resolve) => { settle = () => resolve(null); }));
    const puts = gatewayWith({ revision: 4, updatedAt: 1, steps: PLAN });
    // The chat that asked is told too, after the settle chain — still waiting here.
    recordRunChatOrigin("run-k3x9q2ab", { harness: "openclaw", key: null, at: 1 });
    const done = announceCodingAgent(run());
    await vi.waitFor(() => expect(puts).toHaveLength(1));
    expect(waitForRun).toHaveBeenCalled();
    expect(gateway.gatewayWsChatSendMain).not.toHaveBeenCalled();
    expect((puts[0].params.plan as CardStep[])[1].status).toBe("completed");
    settle();
    await done;
    expect(gateway.gatewayWsChatSendMain).toHaveBeenCalledTimes(1);
  });

  it("leaves it for a failed run, a missing deliverable, live work left, or a run no chat asked for", async () => {
    const puts = gatewayWith({ revision: 4, updatedAt: 1, steps: PLAN });
    await announceCodingAgent(run({ status: "failed" }));
    await announceCodingAgent(run({ deliverable: { files: ["app.js"] }, deliverableCheck: { ok: false } } as unknown as Partial<CodingRun>));
    await announceCodingAgent(run({ progress: [`${ENDED_WITH_LIVE_WORK}: npm run dev`] } as Partial<CodingRun>));
    await announceCodingAgent(run({ progress: [RUNNER_STEP.stoppedOwnWork("pid 7: sh")] } as Partial<CodingRun>));
    await announceCodingAgent(run({ originSessionKey: undefined }));
    expect(puts).toEqual([]);
  });
});

describe("an ending that never reaches the settle", () => {
  it("marks the run's note ended, and the note of the run it continued, so they no longer hold the step", async () => {
    const plan = [{ step: "Build the app", status: "in_progress" }];
    let puts = gatewayWith({ revision: 4, updatedAt: 1, steps: plan });
    for (const id of ["run-stop0001", "run-stop0002", "run-stop0003"]) {
      kvData.set(`${DELEGATED_STEP_KEY_PREFIX}${id}`, JSON.stringify({ origin: "main", step: "Build the app" }));
    }
    // The owner stops a paused run that continued run-stop0001: the chat leg alone (coding-agent.ts announceEndingToChat).
    await announceCodingRunToChat(run({ id: "run-stop0002", resumedFrom: "run-stop0001", status: "stopped" }));
    for (const id of ["run-stop0001", "run-stop0002"]) {
      expect(JSON.parse(kvGet(`${DELEGATED_STEP_KEY_PREFIX}${id}`)!)).toEqual({ origin: "main", step: "Build the app", ended: true });
    }
    expect(puts).toEqual([]);
    // The other run of the chat that noted the same step now holds it alone, and ticks it at its finish.
    puts = gatewayWith({ revision: 4, updatedAt: 1, steps: plan });
    await expect(tickDelegatedStepOnCard({ ids: ["run-stop0003"], originSessionKey: "main", completed: true })).resolves.toBe("ticked");
    expect(puts).toHaveLength(1);
    // A pause is no ending (pauseRun's orphan branch comes here too): its note is left as it is.
    kvData.set(`${DELEGATED_STEP_KEY_PREFIX}run-stop0004`, JSON.stringify({ origin: "main", step: "Build the app" }));
    await announceCodingRunToChat(run({ id: "run-stop0004", status: "paused" }));
    expect(JSON.parse(kvGet(`${DELEGATED_STEP_KEY_PREFIX}run-stop0004`)!)).toEqual({ origin: "main", step: "Build the app" });
  });
});

describe("a kv store the note's write cannot read", () => {
  it("leaves the notes as they are at the ended mark and the cleanup, warns once for each, and never throws", async () => {
    const note = JSON.stringify({ origin: "main", step: "Build the app" });
    kvData.set(`${DELEGATED_STEP_KEY_PREFIX}run-strict01`, note);
    kvData.set(`${DELEGATED_STEP_KEY_PREFIX}run-strict02`, note);
    gatewayWith({ revision: 2, updatedAt: 1, steps: [{ step: "Check it", status: "in_progress" }] });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    kvStrict.fails = true;
    await expect(tickDelegatedStepOnCard({ ids: ["run-strict01"], originSessionKey: "main", completed: false })).resolves.toBe("skipped");
    await expect(tickDelegatedStepOnCard({ ids: ["run-strict02"], originSessionKey: "main", completed: true })).resolves.toBe("unchanged");
    expect(kvGet(`${DELEGATED_STEP_KEY_PREFIX}run-strict01`)).toBe(note);
    expect(kvGet(`${DELEGATED_STEP_KEY_PREFIX}run-strict02`)).toBe(note);
    expect(warn).toHaveBeenCalledTimes(2);
    warn.mockRestore();
  });
});
