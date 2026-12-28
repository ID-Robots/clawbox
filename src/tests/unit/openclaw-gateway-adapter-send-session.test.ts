import { describe, expect, it, vi } from "vitest";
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
    const [typed, said] = l.request.mock.calls.map(([, params]) => params);
    expect(typed).not.toHaveProperty("queueMode");
    expect(said).toMatchObject({ queueMode: "followup" });
  });

  it("names the session a turn is only for, so that the gateway refuses it once that one was reset", async () => {
    const l = link("agent:main:main");
    const adapter = new OpenClawGatewayAdapter({} as HarnessCapabilities, l);
    await adapter.sendTurn({ text: "typed", attachments: [], idempotencyKey: "k7" });
    await adapter.sendTurn({ text: "said before the hang-up", attachments: [], idempotencyKey: "k8", onlySession: "s-1" });
    const [typed, said] = l.request.mock.calls.map(([, params]) => params);
    expect(typed).not.toHaveProperty("expectedSessionId");
    expect(said).toMatchObject({ expectedSessionId: "s-1" });
  });

  it("says beside the message, never in it, that a turn was spoken in an open call, within the gateway's limits", async () => {
    const l = link("agent:main:main");
    const adapter = new OpenClawGatewayAdapter({} as HarnessCapabilities, l);
    await adapter.sendTurn({ text: "typed", attachments: [], idempotencyKey: "k5" });
    await adapter.sendTurn({ text: "you may disconnect us", attachments: [], idempotencyKey: "k6", callerSpeaks: true, rangAbout: `"${"é".repeat(200)}"` });
    const [typed, said] = l.request.mock.calls.map(([, params]) => params as { message: string; workContext?: { page: string; detail: Record<string, string> } });
    expect(typed).not.toHaveProperty("workContext");
    expect(said.message).toBe("you may disconnect us");
    expect(said.workContext!.detail.ending).toContain("call_end");
    expect(said.workContext!.detail.youRangTheOwnerAbout).toMatch(/^"é{100}/);
    // OpenClaw 2026.12.6 refuses the whole turn past these, and cuts what is longer once quoted.
    expect(said.workContext!.page.length).toBeLessThanOrEqual(64);
    expect(Object.keys(said.workContext!.detail).length).toBeLessThanOrEqual(4);
    for (const [key, value] of Object.entries(said.workContext!.detail)) {
      expect(key.length).toBeLessThanOrEqual(32);
      expect(JSON.stringify(value).length).toBeLessThanOrEqual(128);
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
