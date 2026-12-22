import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * The on-device chat model makes room for a cloud model (TASK-3583). On an
 * 8 GB box a loaded Gemma holds ~2 GB for the ten-minute idle standby, and
 * OpenClaw refuses a Claude or Codex CLI session under 1 GiB free. A coding run
 * the local model handed to a cloud provider, and a chat switched off the local
 * model, bring the standby's own stop forward — never cutting a request.
 */

const stopLlamaCppServerMock = vi.fn(async () => {});
vi.mock("@/instrumentation-node", () => ({
  startLlamaCppServer: vi.fn(async () => "started"),
  stopLlamaCppServer: () => stopLlamaCppServerMock(),
}));

vi.mock("@/lib/llamacpp", () => ({
  getDefaultLlamaCppModel: () => "gemma4-e2b-it-q4_0",
  getLlamaCppBaseUrl: () => "http://127.0.0.1:8080/v1",
  getLlamaCppProxyBaseUrl: () => "http://127.0.0.1/setup-api/local-ai/llamacpp/v1",
  // No local coding run holds the window here.
  getLlamaCppRaisedWindow: () => 0,
  getLlamaCppServerContextSize: () => 32768,
}));

const servedModels = vi.fn(async (): Promise<string[]> => ["gemma4-e2b-it-q4_0"]);
vi.mock("@/lib/llamacpp-server", () => ({
  getLlamaCppLaunchSpec: () => ({ baseUrl: "http://127.0.0.1:8080/v1", startupTimeoutMs: 1_200_000, contextWindow: 32768 }),
  getLlamaCppProvisioningStatus: async () => ({ modelAvailable: true }),
  queryLlamaCppModels: () => servedModels(),
  queryLlamaCppServedContext: async () => null,
  resolveConfiguredLlamaCppAlias: async () => "gemma4-e2b-it-q4_0",
}));

vi.mock("@/lib/external-engine", () => ({ externalEngineSelected: async () => false }));
vi.mock("@/lib/harness", () => ({ getActiveHarnessSource: async () => ({ active: "openclaw", defaulted: true }) }));

const STANDBY_MS = 10 * 60_000;

async function runtime() {
  vi.resetModules();
  return import("@/lib/local-ai-runtime");
}

describe("the local chat model makes room for a cloud model", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    stopLlamaCppServerMock.mockClear();
    servedModels.mockResolvedValue(["gemma4-e2b-it-q4_0"]);
    delete process.env.LOCAL_AI_IDLE_TIMEOUT_MS;
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("stands an idle model by at once when the chat leaves it", async () => {
    const rt = await runtime();
    rt.beginLocalAiUse("llamacpp");
    rt.endLocalAiUse("llamacpp");
    expect(await rt.standByLocalChatModelSoon(0)).toBe(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(stopLlamaCppServerMock).toHaveBeenCalledTimes(1);
  });

  it("never cuts a request: the turn that started a run gets its reply, and the stop follows it", async () => {
    const rt = await runtime();
    // The model's call that asked for the run has ended; the run starts.
    rt.beginLocalAiUse("llamacpp");
    rt.endLocalAiUse("llamacpp");
    await rt.standByLocalChatModelSoon();
    // The reply after the tool result, inside the window.
    await vi.advanceTimersByTimeAsync(1_000);
    rt.beginLocalAiUse("llamacpp");
    await vi.advanceTimersByTimeAsync(rt.MAKE_ROOM_STANDBY_MS * 2);
    expect(stopLlamaCppServerMock).not.toHaveBeenCalled();
    rt.endLocalAiUse("llamacpp");
    await vi.advanceTimersByTimeAsync(rt.MAKE_ROOM_STANDBY_MS - 1);
    expect(stopLlamaCppServerMock).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(stopLlamaCppServerMock).toHaveBeenCalledTimes(1);

    // Woken again by the same work (the run's finish notice), it lets go soon again.
    rt.beginLocalAiUse("llamacpp");
    rt.endLocalAiUse("llamacpp");
    await vi.advanceTimersByTimeAsync(rt.MAKE_ROOM_STANDBY_MS);
    expect(stopLlamaCppServerMock).toHaveBeenCalledTimes(2);

    // Past the window, it keeps the ordinary standby.
    await vi.advanceTimersByTimeAsync(STANDBY_MS);
    rt.beginLocalAiUse("llamacpp");
    rt.endLocalAiUse("llamacpp");
    await vi.advanceTimersByTimeAsync(STANDBY_MS - 1);
    expect(stopLlamaCppServerMock).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(stopLlamaCppServerMock).toHaveBeenCalledTimes(3);
  });

  it("a stop between two calls of a turn does not keep the model loaded for the standby when the turn wakes it", async () => {
    const rt = await runtime();
    rt.beginLocalAiUse("llamacpp");
    rt.endLocalAiUse("llamacpp");
    // The chat moved to a cloud model while the turn ran a tool.
    await rt.standByLocalChatModelSoon(0);
    await vi.advanceTimersByTimeAsync(0);
    expect(stopLlamaCppServerMock).toHaveBeenCalledTimes(1);
    // The turn's next call wakes it; it stands by soon after, not in ten minutes.
    rt.beginLocalAiUse("llamacpp");
    rt.endLocalAiUse("llamacpp");
    await vi.advanceTimersByTimeAsync(rt.MAKE_ROOM_STANDBY_MS);
    expect(stopLlamaCppServerMock).toHaveBeenCalledTimes(2);
  });

  it("does nothing when llama.cpp is not running, and the next use keeps the ordinary standby", async () => {
    servedModels.mockResolvedValue([]);
    const rt = await runtime();
    expect(await rt.standByLocalChatModelSoon(0)).toBe(false);
    await vi.advanceTimersByTimeAsync(rt.MAKE_ROOM_STANDBY_MS);
    expect(stopLlamaCppServerMock).not.toHaveBeenCalled();
    rt.beginLocalAiUse("llamacpp");
    rt.endLocalAiUse("llamacpp");
    await vi.advanceTimersByTimeAsync(STANDBY_MS - 1);
    expect(stopLlamaCppServerMock).not.toHaveBeenCalled();
  });

  it("gives the model its ordinary standby back when the chat returns to it (TASK-3614)", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const rt = await runtime();
    rt.beginLocalAiUse("llamacpp");
    rt.endLocalAiUse("llamacpp");
    await rt.standByLocalChatModelSoon();
    expect(rt.endMakeRoomWindow()).toBe(true);
    // The soon stop already armed gives way to the standby...
    await vi.advanceTimersByTimeAsync(rt.MAKE_ROOM_STANDBY_MS * 2);
    expect(stopLlamaCppServerMock).not.toHaveBeenCalled();
    // ...and so does the next idle gap, inside what was the window.
    rt.beginLocalAiUse("llamacpp");
    rt.endLocalAiUse("llamacpp");
    await vi.advanceTimersByTimeAsync(rt.MAKE_ROOM_STANDBY_MS * 2);
    expect(stopLlamaCppServerMock).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(STANDBY_MS);
    expect(stopLlamaCppServerMock).toHaveBeenCalledTimes(1);
    // No window open: nothing to end, nothing logged.
    expect(rt.endMakeRoomWindow()).toBe(false);
    expect(log).toHaveBeenCalledTimes(1);
    log.mockRestore();
  });

  it("never stops a model that is still waking: the stop follows the start (TASK-3660)", async () => {
    const rt = await runtime();
    expect(await rt.standByLocalChatModelSoon()).toBe(true);
    // A local turn wakes it; llama.cpp is not serving yet.
    servedModels.mockResolvedValue([]);
    let woke = false;
    void rt.ensureLocalAiReady("llamacpp").then(() => { woke = true; });
    await vi.advanceTimersByTimeAsync(0);
    // Another use ends meanwhile, which arms the soon stop.
    rt.beginLocalAiUse("llamacpp");
    rt.endLocalAiUse("llamacpp");
    await vi.advanceTimersByTimeAsync(rt.MAKE_ROOM_STANDBY_MS);
    expect(stopLlamaCppServerMock, "the soon stop cut a start in flight").not.toHaveBeenCalled();
    servedModels.mockResolvedValue(["gemma4-e2b-it-q4_0"]);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(woke).toBe(true);
    // The start re-arms it: the model still lets go soon after.
    await vi.advanceTimersByTimeAsync(rt.MAKE_ROOM_STANDBY_MS);
    expect(stopLlamaCppServerMock).toHaveBeenCalledTimes(1);
  });

  it("counts a use again after a stop zeroed the count under its wake, and its end leaves another use's count alone (TASK-3660)", async () => {
    const rt = await runtime();
    const count = () => rt.getLocalAiRuntimeSnapshot("llamacpp").activeRequests;
    // A stream in flight, and a request whose wake is still waiting for llama.cpp...
    const streaming = rt.beginLocalAiUse("llamacpp");
    servedModels.mockResolvedValue([]);
    const waking = rt.beginLocalAiUse("llamacpp");
    const wake = rt.ensureLocalAiReady("llamacpp", { counted: true });
    await vi.advanceTimersByTimeAsync(0);
    // ...when a stop zeroes the count (an embedder model switch, Local AI off).
    await rt.stopLocalAiProvider("llamacpp");
    expect(stopLlamaCppServerMock).toHaveBeenCalledTimes(1);
    // A request that came after the stop is counted; the cut stream's end does not take its count.
    const later = rt.beginLocalAiUse("llamacpp");
    rt.endLocalAiUse("llamacpp", streaming);
    expect(count()).toBe(1);
    // The wake succeeds: its use is counted again before it is served.
    servedModels.mockResolvedValue(["gemma4-e2b-it-q4_0"]);
    await vi.advanceTimersByTimeAsync(1_000);
    await wake;
    const served = rt.renewLocalAiUse("llamacpp", waking);
    expect(count()).toBe(2);
    // It ends: the other request is still counted, and no standby stops the model under it.
    rt.endLocalAiUse("llamacpp", served);
    expect(count()).toBe(1);
    await vi.advanceTimersByTimeAsync(STANDBY_MS * 2);
    expect(stopLlamaCppServerMock).toHaveBeenCalledTimes(1);
    rt.endLocalAiUse("llamacpp", later);
    await vi.advanceTimersByTimeAsync(STANDBY_MS);
    expect(stopLlamaCppServerMock).toHaveBeenCalledTimes(2);
    // A stale end with nothing counted still arms the idle stop, as the use's end did before.
    const cut = rt.beginLocalAiUse("llamacpp");
    await rt.stopLocalAiProvider("llamacpp");
    rt.endLocalAiUse("llamacpp", cut);
    await vi.advanceTimersByTimeAsync(STANDBY_MS);
    expect(stopLlamaCppServerMock).toHaveBeenCalledTimes(4);
  });

  it("keeps an owner's standby switched off", async () => {
    process.env.LOCAL_AI_IDLE_TIMEOUT_MS = "0";
    const rt = await runtime();
    rt.beginLocalAiUse("llamacpp");
    rt.endLocalAiUse("llamacpp");
    await rt.standByLocalChatModelSoon(0);
    await vi.advanceTimersByTimeAsync(STANDBY_MS);
    expect(stopLlamaCppServerMock).not.toHaveBeenCalled();
  });
});
