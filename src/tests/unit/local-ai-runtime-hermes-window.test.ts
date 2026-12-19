import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * The llama-server window follows the runtime: Hermes refuses a session on a
 * window under 64,000 tokens, read off the running server, and OpenClaw runs
 * the configured 32k. Neither the runtime switch nor the edition swap restarts
 * the web server llama-server belongs to, so a server started under one keeps
 * its window under the other. The wake path puts such a server back to standby
 * before it starts the model again — and leaves every other server alone.
 */

const calls: string[] = [];
const startLlamaCppServerMock = vi.fn(async () => {
  calls.push("start");
  return "started";
});
const stopLlamaCppServerMock = vi.fn(async () => {
  calls.push("stop");
});
vi.mock("@/instrumentation-node", () => ({
  startLlamaCppServer: (...a: unknown[]) => startLlamaCppServerMock(...(a as [])),
  stopLlamaCppServer: (...a: unknown[]) => stopLlamaCppServerMock(...(a as [])),
}));

// The window a local coding run holds the server at (raiseLlamaCppWindow); 0 when none does.
const held = { raised: 0 };
const ownWindow = (harness?: string) => (harness === "hermes" ? 65536 : 32768);
vi.mock("@/lib/llamacpp", () => ({
  getDefaultLlamaCppModel: () => "gemma4-e2b-it-q4_0",
  getLlamaCppBaseUrl: () => "http://127.0.0.1:8080/v1",
  getLlamaCppProxyBaseUrl: () => "http://127.0.0.1/setup-api/local-ai/llamacpp/v1",
  getLlamaCppRaisedWindow: () => held.raised,
  getLlamaCppServerContextSize: (harness?: string, { raised = true }: { raised?: boolean } = {}) => (raised ? Math.max(ownWindow(harness), held.raised) : ownWindow(harness)),
}));

const getActiveHarnessMock = vi.fn();
let harnessDefaulted = false;
vi.mock("@/lib/harness", () => ({
  getActiveHarnessSource: async () => ({ active: await getActiveHarnessMock(), defaulted: harnessDefaulted }),
}));

const externalSelectedMock = vi.fn(async () => false);
vi.mock("@/lib/external-engine", () => ({ externalEngineSelected: () => externalSelectedMock() }));

const servedContextMock = vi.fn();
vi.mock("@/lib/llamacpp-server", () => ({
  getLlamaCppLaunchSpec: (_alias: string, harness?: string) => ({
    baseUrl: "http://127.0.0.1:8080/v1",
    startupTimeoutMs: 1_200_000,
    contextWindow: Math.max(ownWindow(harness), held.raised),
  }),
  getLlamaCppProvisioningStatus: async () => ({ modelAvailable: true }),
  queryLlamaCppModels: async () => ["gemma4-e2b-it-q4_0"],
  queryLlamaCppServedContext: (...a: unknown[]) => servedContextMock(...a),
  resolveConfiguredLlamaCppAlias: async () => "gemma4-e2b-it-q4_0",
}));

async function wake() {
  vi.resetModules();
  const { ensureLocalAiReady } = await import("@/lib/local-ai-runtime");
  await ensureLocalAiReady("llamacpp");
}

describe("the llama.cpp wake on a Hermes box", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    calls.length = 0;
    harnessDefaulted = false;
    held.raised = 0;
    vi.spyOn(console, "log").mockImplementation(() => {});
  });

  it("restarts a server that serves less than Hermes' floor, before it starts the model", async () => {
    getActiveHarnessMock.mockResolvedValue("hermes");
    // Serves 32k until it is stopped, then nothing.
    servedContextMock.mockResolvedValueOnce(32768).mockResolvedValue(null);

    await wake();

    expect(servedContextMock).toHaveBeenCalledWith("http://127.0.0.1:8080/v1");
    expect(calls).toEqual(["stop", "start"]);
    expect(startLlamaCppServerMock).toHaveBeenCalledWith("gemma4-e2b-it-q4_0");
  });

  it("keeps a server that already serves the window the runtime runs", async () => {
    getActiveHarnessMock.mockResolvedValue("hermes");
    servedContextMock.mockResolvedValue(65536);
    await wake();
    getActiveHarnessMock.mockResolvedValue("openclaw");
    servedContextMock.mockResolvedValue(32768);
    await wake();

    expect(stopLlamaCppServerMock).not.toHaveBeenCalled();
    expect(calls).toEqual(["start", "start"]);
  });

  it("keeps a server whose window it cannot read: unknown is not too small", async () => {
    getActiveHarnessMock.mockResolvedValue("hermes");
    servedContextMock.mockResolvedValue(null);

    await wake();

    expect(stopLlamaCppServerMock).not.toHaveBeenCalled();
    expect(calls).toEqual(["start"]);
  });

  it("gives OpenClaw back its own window after a Hermes period", async () => {
    // Started under Hermes at its floor; the box is on OpenClaw again.
    getActiveHarnessMock.mockResolvedValue("openclaw");
    servedContextMock.mockResolvedValueOnce(65536).mockResolvedValue(null);

    await wake();

    expect(calls).toEqual(["stop", "start"]);
  });

  it("waits for the retired server to stop answering before it starts the model", async () => {
    getActiveHarnessMock.mockResolvedValue("hermes");
    // The check, then two polls the old server still answers, then silence.
    servedContextMock
      .mockResolvedValueOnce(32768)
      .mockResolvedValueOnce(32768)
      .mockResolvedValueOnce(32768)
      .mockResolvedValue(null);

    await wake();

    expect(calls).toEqual(["stop", "start"]);
    expect(servedContextMock).toHaveBeenCalledTimes(4);
  });

  it("decides nothing on a runtime answered only by default", async () => {
    // The edition lock mid-rewrite or an unreadable store answers "openclaw"
    // by default: not proof enough to stop a Hermes-sized server.
    harnessDefaulted = true;
    getActiveHarnessMock.mockResolvedValue("openclaw");
    servedContextMock.mockResolvedValue(65536);

    await wake();

    expect(servedContextMock).not.toHaveBeenCalled();
    expect(calls).toEqual(["start"]);
  });

  it("does not cut a stream another request is still reading", async () => {
    getActiveHarnessMock.mockResolvedValue("openclaw");
    servedContextMock.mockResolvedValue(65536);
    vi.resetModules();
    const runtime = await import("@/lib/local-ai-runtime");
    runtime.beginLocalAiUse("llamacpp");
    await runtime.ensureLocalAiReady("llamacpp");

    expect(stopLlamaCppServerMock).not.toHaveBeenCalled();
    expect(calls).toEqual(["start"]);
    runtime.endLocalAiUse("llamacpp");
  });

  it("waits for another stream to end, then restarts a server too small for the window (TASK-3660 P7)", async () => {
    getActiveHarnessMock.mockResolvedValue("hermes");
    servedContextMock.mockResolvedValueOnce(32768).mockResolvedValueOnce(32768).mockResolvedValue(null);
    vi.resetModules();
    const runtime = await import("@/lib/local-ai-runtime");
    const epoch = runtime.beginLocalAiUse("llamacpp");
    const wake = runtime.ensureLocalAiReady("llamacpp");
    await new Promise((resolve) => setTimeout(resolve, 600));
    // The other stream is still being read: nothing is cut.
    expect(stopLlamaCppServerMock).not.toHaveBeenCalled();
    runtime.endLocalAiUse("llamacpp", epoch);
    await wake;
    expect(calls).toEqual(["stop", "start"]);
  });

  it("fails the wake rather than hand a request a server below its window when the other stream outlasts the wait (TASK-3660 P7)", async () => {
    getActiveHarnessMock.mockResolvedValue("hermes");
    servedContextMock.mockResolvedValue(32768);
    vi.resetModules();
    const runtime = await import("@/lib/local-ai-runtime");
    const epoch = runtime.beginLocalAiUse("llamacpp");
    vi.useFakeTimers();
    try {
      const wake = runtime.ensureLocalAiReady("llamacpp");
      const failed = expect(wake).rejects.toThrow(/below the 65536 this one needs/);
      await vi.advanceTimersByTimeAsync(181_000);
      await failed;
    } finally {
      vi.useRealTimers();
      runtime.endLocalAiUse("llamacpp", epoch);
    }
    // Nothing cut, nothing started on the small server.
    expect(stopLlamaCppServerMock).not.toHaveBeenCalled();
    expect(calls).toEqual([]);
  });

  it("lets a chat call use the server at its own window while a local coding run's wake waits to resize it (TASK-3660 round 6)", async () => {
    // An OpenClaw box serving a chat stream at its 32k; a local coding run holds the window at 64k.
    getActiveHarnessMock.mockResolvedValue("openclaw");
    held.raised = 65536;
    servedContextMock.mockImplementation(async () => (calls.includes("stop") ? null : 32768));
    vi.resetModules();
    const runtime = await import("@/lib/local-ai-runtime");
    const stream = runtime.beginLocalAiUse("llamacpp");
    // The coding run's request: it waits for the stream to end, then the server is restarted at 64k.
    const codingUse = runtime.beginLocalAiUse("llamacpp");
    const codingWake = runtime.ensureLocalAiReady("llamacpp", { counted: true, coding: true });
    await new Promise((resolve) => setTimeout(resolve, 300));
    // A chat call meanwhile: its own 32k is served, so it goes ahead now — no wait on the resize.
    const chatUse = runtime.beginLocalAiUse("llamacpp");
    const chatAt = Date.now();
    await runtime.ensureLocalAiReady("llamacpp", { counted: true });
    expect(Date.now() - chatAt).toBeLessThan(1_000);
    expect(stopLlamaCppServerMock).not.toHaveBeenCalled();
    // Its stream counts: the resize waits for it too, and for the first, then goes ahead.
    runtime.endLocalAiUse("llamacpp", stream);
    await new Promise((resolve) => setTimeout(resolve, 600));
    expect(stopLlamaCppServerMock).not.toHaveBeenCalled();
    runtime.endLocalAiUse("llamacpp", chatUse);
    await codingWake;
    expect(calls).toEqual(["stop", "start"]);
    runtime.endLocalAiUse("llamacpp", codingUse);
  });

  it("still restarts it for a proxied wake, whose own use is counted before the wake (TASK-3660)", async () => {
    getActiveHarnessMock.mockResolvedValue("hermes");
    servedContextMock.mockResolvedValueOnce(32768).mockResolvedValue(null);
    vi.resetModules();
    const runtime = await import("@/lib/local-ai-runtime");
    runtime.beginLocalAiUse("llamacpp");
    await runtime.ensureLocalAiReady("llamacpp", { counted: true });

    expect(calls).toEqual(["stop", "start"]);
    runtime.endLocalAiUse("llamacpp");
  });

  it("counts a proxied wake as waiting from before its first await, and stops counting it on every exit (TASK-3660)", async () => {
    getActiveHarnessMock.mockResolvedValue("hermes");
    servedContextMock.mockResolvedValueOnce(32768).mockResolvedValue(null);
    vi.resetModules();
    const runtime = await import("@/lib/local-ai-runtime");

    // Wake A is still in its external-engine check when wake B gets through:
    // A is waiting, not streaming, so B still restarts the misfit server.
    let releaseA!: () => void;
    externalSelectedMock.mockImplementationOnce(() => new Promise<boolean>((resolve) => { releaseA = () => resolve(false); }));
    runtime.beginLocalAiUse("llamacpp");
    const wakeA = runtime.ensureLocalAiReady("llamacpp", { counted: true });
    runtime.beginLocalAiUse("llamacpp");
    await runtime.ensureLocalAiReady("llamacpp", { counted: true });
    expect(calls, "a wake still in its first await was taken for a stream").toEqual(["stop", "start"]);
    releaseA();
    await wakeA;
    runtime.endLocalAiUse("llamacpp");
    runtime.endLocalAiUse("llamacpp");

    // Refused by an external engine, a failed start and a start joined as it
    // fails: each releases its wait (the proxy ends its use itself).
    externalSelectedMock.mockResolvedValueOnce(true);
    runtime.beginLocalAiUse("llamacpp");
    await expect(runtime.ensureLocalAiReady("llamacpp", { counted: true })).rejects.toThrow(/external AI engine/);
    runtime.endLocalAiUse("llamacpp");
    startLlamaCppServerMock.mockImplementationOnce(async () => {
      calls.push("start");
      throw new Error("llama.cpp did not start");
    });
    runtime.beginLocalAiUse("llamacpp");
    runtime.beginLocalAiUse("llamacpp");
    const owner = runtime.ensureLocalAiReady("llamacpp", { counted: true });
    const joined = runtime.ensureLocalAiReady("llamacpp", { counted: true });
    await expect(owner).rejects.toThrow(/did not start/);
    await expect(joined).rejects.toThrow(/did not start/);
    runtime.endLocalAiUse("llamacpp");
    runtime.endLocalAiUse("llamacpp");

    // None of them is still counted as waiting: a stream another request
    // reads from a server bigger than the window is left alone by the next wake.
    calls.length = 0;
    servedContextMock.mockResolvedValueOnce(131072);
    runtime.beginLocalAiUse("llamacpp");
    await runtime.ensureLocalAiReady("llamacpp");
    expect(stopLlamaCppServerMock).toHaveBeenCalledTimes(1);
    expect(calls).toEqual(["start"]);
    runtime.endLocalAiUse("llamacpp");
  });
});
