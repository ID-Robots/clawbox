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
