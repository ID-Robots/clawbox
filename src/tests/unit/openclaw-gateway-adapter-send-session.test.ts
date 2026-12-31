import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { OpenClawGatewayAdapter, type GatewayLink } from "@/lib/harness/openclaw-gateway-adapter";
import type { HarnessAdapter, HarnessCapabilities } from "@/lib/harness/transport";

/**
 * TASK-2702. A send the gateway refuses while it is still starting is tried
 * again a moment later, and by then the owner may have moved to another
 * conversation. The retry still goes to the conversation the message was typed
 * in: the turn names its session, and the link's current one is only the
 * default.
 */
function link(current: string): GatewayLink & { request: ReturnType<typeof vi.fn> } {
  return {
    request: vi.fn(async () => ({ runId: "r1", status: "started" })),
    sessionKey: () => current,
    open: async () => {},
    close: () => {},
    onStatus: () => () => {},
  } as GatewayLink & { request: ReturnType<typeof vi.fn> };
}

/** The params of every `chat.send`, in order: the second one of a conversation asks about the first before it goes. */
const sent = (l: { request: ReturnType<typeof vi.fn> }) => l.request.mock.calls.filter(([method]) => method === "chat.send").map(([, params]) => params);

describe("OpenClawGatewayAdapter.sendTurn session", () => {
  it("sends to the conversation the turn names, not the one on screen now", async () => {
    const l = link("agent:main:tab-b");
    const adapter = new OpenClawGatewayAdapter({} as HarnessCapabilities, l);
    await adapter.sendTurn({ text: "hello", attachments: [], idempotencyKey: "k1", sessionKey: "agent:main:main" });
    expect(l.request).toHaveBeenCalledWith("chat.send", expect.objectContaining({ sessionKey: "agent:main:main", idempotencyKey: "k1" }));
  });

  it("without one, sends to the link's current conversation as before", async () => {
    const l = link("agent:main:main");
    const adapter = new OpenClawGatewayAdapter({} as HarnessCapabilities, l);
    await adapter.sendTurn({ text: "hello", attachments: [], idempotencyKey: "k2" });
    expect(l.request).toHaveBeenCalledWith("chat.send", expect.objectContaining({ sessionKey: "agent:main:main" }));
  });

  it("asks for a run of its own only when the turn does: anything else may join the one that is going", async () => {
    const l = link("agent:main:main");
    const adapter = new OpenClawGatewayAdapter({} as HarnessCapabilities, l);
    await adapter.sendTurn({ text: "typed", attachments: [], idempotencyKey: "k3" });
    await adapter.sendTurn({ text: "said in a call", attachments: [], idempotencyKey: "k4", ownRun: true });
    const [typed, said] = sent(l);
    expect(typed).not.toHaveProperty("queueMode");
    expect(said).toMatchObject({ queueMode: "followup" });
  });

  it("says beside the message, never in it, that a turn was spoken in an open call, within the gateway's limits", async () => {
    const l = link("agent:main:main");
    const adapter = new OpenClawGatewayAdapter({} as HarnessCapabilities, l);
    await adapter.sendTurn({ text: "typed", attachments: [], idempotencyKey: "k5" });
    await adapter.sendTurn({ text: "you may disconnect us", attachments: [], idempotencyKey: "k6", callerSpeaks: true, rangAbout: `"${"é".repeat(200)}"` });
    await adapter.sendTurn({ text: "what is this?", attachments: [], idempotencyKey: "k7", callerSpeaks: true, sharesScreen: true });
    await adapter.sendTurn({ text: "and this?", attachments: [], idempotencyKey: "k8", callerSpeaks: true, sharesScreen: true, rangAbout: "The backup has failed." });
    const [typed, said, ...shown] = sent(l) as { message: string; workContext?: { page: string; detail: Record<string, string> } }[];
    expect(typed).not.toHaveProperty("workContext");
    expect(said.message).toBe("you may disconnect us");
    expect(said.workContext!.detail.ending).toContain("call_end");
    expect(said.workContext!.detail.ending).toContain("call_pause");
    expect(said.workContext!.detail.youRangTheOwnerAbout).toMatch(/^"é{100}/);
    // A screen shared in the call (TASK-4113), and how it is seen.
    expect(said.workContext!.detail).not.toHaveProperty("screen");
    expect(shown).toHaveLength(2);
    for (const turn of shown) expect(turn.workContext!.detail.screen).toMatch(/call_screen.*no instruction/);
    expect(shown[1].workContext!.detail.youRangTheOwnerAbout).toBe("The backup has failed.");
    // OpenClaw 2026.12.6 refuses the whole turn past these, and cuts what is longer once quoted.
    for (const turn of [said, ...shown]) {
      expect(turn.workContext!.page.length).toBeLessThanOrEqual(64);
      expect(Object.keys(turn.workContext!.detail).length).toBeLessThanOrEqual(4);
      for (const [key, value] of Object.entries(turn.workContext!.detail)) {
        expect(key.length).toBeLessThanOrEqual(32);
        expect(JSON.stringify(value).length).toBeLessThanOrEqual(128);
      }
    }
  });
});

describe("OpenClawGatewayAdapter.deleteSession", () => {
  it("stops a run this page does not know of before it deletes: a call in another window has one", async () => {
    const l = link("agent:main:main");
    const adapter: HarnessAdapter = new OpenClawGatewayAdapter({} as HarnessCapabilities, l);
    let stopped = () => {};
    l.request.mockImplementationOnce(() => new Promise<void>((resolve) => { stopped = resolve; }));
    const deleted = adapter.deleteSession("agent:main:clawbox-tab1", { running: false });
    await new Promise((resolve) => setTimeout(resolve, 0));
    // Asked to stop and not answered yet: the delete waits.
    expect(l.request.mock.calls.map(([method]) => method)).toEqual(["chat.abort"]);
    stopped();
    await deleted;
    expect(l.request.mock.calls).toEqual([
      ["chat.abort", { sessionKey: "agent:main:clawbox-tab1" }],
      ["sessions.delete", { key: "agent:main:clawbox-tab1", deleteTranscript: true }],
    ]);
  });

  it("deletes all the same when there was nothing to stop", async () => {
    const l = link("agent:main:main");
    l.request.mockRejectedValueOnce(new Error("no run"));
    await new OpenClawGatewayAdapter({} as HarnessCapabilities, l).deleteSession("agent:main:clawbox-tab1");
    expect(l.request).toHaveBeenLastCalledWith("sessions.delete", { key: "agent:main:clawbox-tab1", deleteTranscript: true });
  });
});

describe("OpenClawGatewayAdapter.sendTurn of a message sent again under its key (TASK-3965)", () => {
  it.each([
    ["ok", true],
    ["error", true],
    ["timeout", true],
    ["started", undefined],
    ["in_flight", undefined],
  ])("an acknowledgement of %s settles the turn: %s", async (status, settled) => {
    const l = link("agent:main:main");
    l.request.mockResolvedValue({ runId: "k1", status });
    const adapter = new OpenClawGatewayAdapter({} as HarnessCapabilities, l);
    const result = await adapter.sendTurn({ text: "hello", attachments: [], idempotencyKey: "k1" });
    expect(result.settled).toBe(settled);
  });
});

/**
 * The gateway says a turn's `final` before it lets go of the session. A message
 * that arrives in between is queued, and the pinned core runs a queued message
 * with edits-only automation rights whoever sent it: the owner's "remind me
 * every morning" was refused, and worked fifteen minutes later.
 */
describe("OpenClawGatewayAdapter.sendTurn right after the turn before it", () => {
  const key = "agent:main:main";
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  /** A gateway whose `chat.history` answers with these runs in turn (an Error is thrown), the last one from then on. */
  function closing(...answers: (string[] | Error | undefined)[]) {
    const l = { ...link(key), grantedScopes: (): string[] | undefined => ["operator.admin", "operator.approvals"] };
    l.request.mockImplementation(async (method: string) => {
      if (method !== "chat.history") return { status: "started" };
      const next = answers.length > 1 ? answers.shift() : answers[0];
      if (next instanceof Error) throw next;
      return { messages: [], sessionInfo: { hasActiveRun: !!next?.length, activeRunIds: next } };
    });
    return { l, adapter: new OpenClawGatewayAdapter({} as HarnessCapabilities, l) };
  }
  const say = (adapter: OpenClawGatewayAdapter, idempotencyKey: string, more = {}) => adapter.sendTurn({ text: idempotencyKey, attachments: [], idempotencyKey, ...more });
  const keys = (l: { request: ReturnType<typeof vi.fn> }) => sent(l).map((params) => (params as { idempotencyKey: string }).idempotencyKey);

  it.each([["typed", {}], ["said in a call", { ownRun: true }]])("%s: waits until the gateway has let go of the last turn", async (_, more) => {
    const { l, adapter } = closing(["k1"], ["k1"], []);
    await say(adapter, "k1");
    const second = say(adapter, "k2", more);
    await vi.advanceTimersByTimeAsync(300);
    expect(keys(l)).toEqual(["k1"]);
    await vi.advanceTimersByTimeAsync(300);
    await second;
    expect(keys(l)).toEqual(["k1", "k2"]);
  });

  it("asks for nothing more than the same message does in an idle conversation", async () => {
    const waited = closing(["k1"], []);
    await say(waited.adapter, "k1");
    const second = say(waited.adapter, "k2");
    await vi.advanceTimersByTimeAsync(300);
    await second;
    const idle = closing([]);
    await say(idle.adapter, "k2");
    expect(sent(waited.l)[1]).toEqual(sent(idle.l)[0]);
    expect(new Set(waited.l.request.mock.calls.map(([method]) => method))).toEqual(new Set(["chat.send", "chat.history"]));
  });

  it("does not wait for a run that is not its last turn: the message still joins that one", async () => {
    const { l, adapter } = closing(["a-report"]);
    await say(adapter, "k1");
    await say(adapter, "k2");
    expect(keys(l)).toEqual(["k1", "k2"]);
  });

  it("waits for the run its last turn joined, which the gateway still names after that turn is gone", async () => {
    const { l, adapter } = closing(["k1", "k2"], ["k1"], []);
    await say(adapter, "k1");
    l.grantedScopes = () => undefined; // sent at once, so it joins k1
    await say(adapter, "k2");
    l.grantedScopes = () => ["operator.admin"];
    const third = say(adapter, "k3");
    await vi.advanceTimersByTimeAsync(300);
    expect(keys(l)).toEqual(["k1", "k2"]);
    await vi.advanceTimersByTimeAsync(300);
    await third;
    expect(keys(l)).toEqual(["k1", "k2", "k3"]);
  });

  it("asks again when the closing session says retry, and sends at once when the gateway cannot say", async () => {
    const retry = closing(new Error("Session access facts are unavailable; retry after session storage is ready."), []);
    await say(retry.adapter, "k1");
    const second = say(retry.adapter, "k2");
    await vi.advanceTimersByTimeAsync(0);
    expect(keys(retry.l)).toEqual(["k1"]);
    await vi.advanceTimersByTimeAsync(300);
    await second;
    expect(keys(retry.l)).toEqual(["k1", "k2"]);

    for (const answer of [new Error("unknown method"), undefined]) {
      const { l, adapter } = closing(answer);
      await say(adapter, "k1");
      await say(adapter, "k2");
      expect(keys(l)).toEqual(["k1", "k2"]);
    }
  });

  it("sends anyway when the last turn does not end in time", async () => {
    const { l, adapter } = closing(["k1"]);
    await say(adapter, "k1");
    const second = say(adapter, "k2");
    await vi.advanceTimersByTimeAsync(14_999);
    expect(keys(l)).toEqual(["k1"]);
    await vi.advanceTimersByTimeAsync(1);
    await second;
    expect(keys(l)).toEqual(["k1", "k2"]);
  });

  it("a Stop during the wait means it is never sent", async () => {
    const { l, adapter } = closing(["k1"]);
    await say(adapter, "k1");
    const second = say(adapter, "k2").catch((err: { code?: string }) => err.code);
    await vi.advanceTimersByTimeAsync(300);
    await adapter.abortTurn({ sessionKey: key, turnId: "k2" });
    await vi.advanceTimersByTimeAsync(300);
    expect(await second).toBe("aborted");
    expect(keys(l)).toEqual(["k1"]);
  });

  it("two that wait go out in the order they were said, and another conversation does not wait for them", async () => {
    const { l, adapter } = closing(["k1"], ["k1"], []);
    await say(adapter, "k1");
    const both = [say(adapter, "k2", { ownRun: true }), say(adapter, "k3", { ownRun: true })];
    await say(adapter, "k4", { sessionKey: "agent:main:tab-b" });
    expect(keys(l)).toEqual(["k1", "k4"]);
    await vi.advanceTimersByTimeAsync(2_000);
    await Promise.all(both);
    expect(keys(l)).toEqual(["k1", "k4", "k2", "k3"]);
  });

  it("the third waits for the second, also while the gateway has not answered that one yet", async () => {
    const { l, adapter } = closing([]);
    await say(adapter, "k1");
    let running: string[] = [];
    let take = () => {};
    l.request.mockImplementation((method: string, params: { idempotencyKey: string }) => {
      if (method === "chat.history") return Promise.resolve({ sessionInfo: { activeRunIds: running } });
      return new Promise((resolve) => { take = () => { running = [params.idempotencyKey]; resolve({ status: "started" }); }; });
    });
    const both = [say(adapter, "k2", { ownRun: true }), say(adapter, "k3", { ownRun: true })];
    await vi.advanceTimersByTimeAsync(1_000);
    expect(keys(l)).toEqual(["k1", "k2"]);
    take();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(keys(l)).toEqual(["k1", "k2"]);
    running = [];
    await vi.advanceTimersByTimeAsync(300);
    expect(keys(l)).toEqual(["k1", "k2", "k3"]);
    take();
    await Promise.all(both);
  });

  /** `closing`, once k1 is sent: from then on a `chat.history` takes this long. The chat itself gives one up after two minutes. */
  async function slowHistory(slow: number, active: string[] = []) {
    const { l, adapter } = closing([]);
    await say(adapter, "k1");
    l.request.mockImplementation(async (method: string) => {
      if (method !== "chat.history") return { status: "started" };
      await new Promise((resolve) => { if (slow < Infinity) setTimeout(resolve, slow); });
      return { sessionInfo: { activeRunIds: active } };
    });
    return { l, adapter };
  }

  it.each([1, 14_999, 16_000, 60_000, Infinity])("a chat.history that takes %d ms: sent at 15 s exactly, in the order they were said", async (slow) => {
    const { l, adapter } = await slowHistory(slow, ["k1"]);
    const both = [say(adapter, "k2"), say(adapter, "k3")];
    await vi.advanceTimersByTimeAsync(14_999);
    expect(keys(l)).toEqual(["k1"]);
    await vi.advanceTimersByTimeAsync(1);
    expect(keys(l)).toEqual(["k1", "k2", "k3"]);
    await Promise.all(both);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(keys(l)).toEqual(["k1", "k2", "k3"]);
  });

  it.each([16_000, 60_000, Infinity])("a Stop during a chat.history that takes %d ms: over at once, never sent", async (slow) => {
    const { l, adapter } = await slowHistory(slow);
    const controller = new AbortController();
    const over: unknown[] = [];
    void say(adapter, "k2").catch((err: { code?: string }) => over.push(err.code));
    void say(adapter, "k3", { signal: controller.signal }).catch((err: { code?: string }) => over.push(err.code));
    await vi.advanceTimersByTimeAsync(1_000);
    await adapter.abortTurn({ sessionKey: key, turnId: "k2" });
    await vi.advanceTimersByTimeAsync(0);
    expect(over).toEqual(["aborted"]);
    await vi.advanceTimersByTimeAsync(300);
    controller.abort();
    await vi.advanceTimersByTimeAsync(0);
    expect(over).toEqual(["aborted", "aborted"]);
    await vi.advanceTimersByTimeAsync(80_000);
    expect(keys(l)).toEqual(["k1"]);
  });

  it("in order also when the one ahead is handed over but not answered for", async () => {
    const { l, adapter } = closing(["k1"]);
    await say(adapter, "k1");
    l.request.mockImplementation((method: string) => (method === "chat.history" ? Promise.resolve({ sessionInfo: { activeRunIds: ["k1"] } }) : new Promise(() => {})));
    void say(adapter, "k2");
    await vi.advanceTimersByTimeAsync(5_000);
    void say(adapter, "k3");
    await vi.advanceTimersByTimeAsync(10_500);
    expect(keys(l)).toEqual(["k1", "k2"]);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(keys(l)).toEqual(["k1", "k2", "k3"]);
  });

  it.each([
    ["without operator.admin", { grantedScopes: () => ["operator.read", "operator.write"] }],
    ["whose scopes are not known", { grantedScopes: () => undefined }],
    ["whose link cannot say", { grantedScopes: undefined }],
  ])("a connection %s does not wait: sent at once, nothing asked", async (_, granted) => {
    const { l, adapter } = closing(["k1"]);
    Object.assign(l, granted);
    await say(adapter, "k1");
    await say(adapter, "k2");
    expect(l.request.mock.calls.map(([method]) => method)).toEqual(["chat.send", "chat.send"]);
  });

  it("a connection that comes back without operator.admin waits no longer, and the order stays", async () => {
    const { l, adapter } = closing(["k1"]);
    await say(adapter, "k1");
    const both = [say(adapter, "k2"), say(adapter, "k3")];
    await vi.advanceTimersByTimeAsync(300);
    expect(keys(l)).toEqual(["k1"]);
    l.grantedScopes = () => ["operator.write"];
    await vi.advanceTimersByTimeAsync(600);
    await Promise.all(both);
    expect(keys(l)).toEqual(["k1", "k2", "k3"]);
  });

  it("a send the gateway refuses holds nobody up", async () => {
    const { l, adapter } = closing([]);
    l.request.mockRejectedValueOnce(new Error("request timeout"));
    await expect(say(adapter, "k1")).rejects.toMatchObject({ code: "timeout" });
    await say(adapter, "k2");
    expect(keys(l)).toEqual(["k1", "k2"]);
  });
});
