import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/** GET /setup-api/call/readiness and POST /setup-api/call/settings. */

const owner = vi.fn();
const harness = vi.fn();
const token = vi.fn();
const hermesSpeaks = vi.fn();
const speaks = vi.fn();
const gateway = vi.fn();
const whisper = vi.fn();
const ownServer = vi.fn();
const store = new Map<string, unknown>();
/** The config store cannot be read or written right now. */
let storeFails: "read" | "write" | null = null;

vi.mock("@/lib/owner-session", () => ({ hasOwnerSession: (...a: unknown[]) => owner(...a) }));
vi.mock("@/lib/harness", () => ({ getActiveHarness: async () => harness() }));
/** The box's own token, for the ClawBox AI service; a box without one is every box of today. */
const boxToken = vi.fn();
vi.mock("@/lib/harness/credentials", () => ({ hasClawaiToken: async () => token(), resolveClawaiEntitlementToken: async () => boxToken() }));
vi.mock("@/lib/stt-local", () => ({ localSttInstalled: async () => ({ installed: whisper(), detail: "" }) }));
vi.mock("@/lib/stt-endpoint", () => ({ readSttEndpoint: async () => ownServer() }));
vi.mock("@/lib/hermes-tts", () => ({ hermesSpeaksReplies: async () => hermesSpeaks() }));
vi.mock("@/lib/openclaw-config", () => ({ openclawIsAbsent: () => false }));
vi.mock("@/lib/voice-box", () => ({ probeBox: async () => ({ config: {}, probe: speaks() }) }));
vi.mock("@/lib/voice-output", () => ({
  DEFAULT_VOICE_STATE: { choice: "auto" },
  buildVoiceOutputStatus: (_config: unknown, probe: boolean) => ({ engines: [{ configured: false }, { configured: probe }] }),
}));
vi.mock("@/lib/openclaw-gateway-ws", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/openclaw-gateway-ws")>()),
  gatewayWsCall: (...a: unknown[]) => gateway(...a),
}));
vi.mock("@/lib/config-store", () => ({
  DATA_DIR: "/tmp/clawbox-readiness-test",
  get: async (key: string) => { if (storeFails === "read") throw new Error("EIO"); return store.get(key); },
  set: async (key: string, value: unknown) => { if (storeFails === "write") throw new Error("ENOSPC"); store.set(key, value); },
}));

import { GET } from "@/app/setup-api/call/readiness/route";
import { POST } from "@/app/setup-api/call/settings/route";
import { CALL_READINESS_TTL_MS, CALL_READINESS_WAIT_MS, CLAWBOX_AI_WAIT_MS, resetCallReadinessCache } from "@/lib/call/readiness";
import { clearTranscript } from "@/lib/harness/transcript-store";
import { GatewayRpcError } from "@/lib/openclaw-gateway-ws";
import { resetClawboxAiLive } from "@/lib/call/clawbox-ai-live";
import { FakeClawboxAiLive, LIVE_BASE } from "@/tests/helpers/fake-clawbox-ai-live";

const READY = { realtime: { ready: true, activeProvider: "openai", providers: [{ id: "openai", authRoute: "chatgpt-sign-in", models: ["gpt-live-1.1-codex"] }] } };
const NOT_READY = { realtime: { ready: false, providers: [] } };
let catalog: () => unknown;

const ask = (query = "sessionKey=agent%3Amain%3Amain", headers: Record<string, string> = {}) =>
  GET(new Request(`https://box.example/setup-api/call/readiness?${query}`, { headers: { host: "box.example", ...headers } }));
const save = (body: unknown, headers: Record<string, string> = {}) =>
  POST(new Request("https://box.example/setup-api/call/settings", {
    method: "POST",
    headers: { host: "box.example", origin: "https://box.example", "content-type": "application/json", ...headers },
    body: typeof body === "string" ? body : JSON.stringify(body),
  }));
const asked = (method: string) => gateway.mock.calls.filter(([name]) => name === method);

beforeEach(() => {
  vi.useRealTimers();
  resetCallReadinessCache();
  resetClawboxAiLive();
  boxToken.mockReturnValue(null);
  store.clear();
  storeFails = null;
  owner.mockResolvedValue(true);
  harness.mockReturnValue("openclaw");
  token.mockReturnValue(true);
  whisper.mockReturnValue(false);
  ownServer.mockReturnValue(null);
  speaks.mockReturnValue(true);
  hermesSpeaks.mockReturnValue(true);
  catalog = () => READY;
  gateway.mockImplementation(async (method: string) => {
    if (method === "agent.identity.get") return { agentId: "main", name: "Pixel", nameSource: "identity" };
    return catalog();
  });
});

describe("readiness", () => {
  it("is the owner's alone, and this box's own page's", async () => {
    owner.mockResolvedValue(false);
    expect((await ask()).status).toBe(403);
    owner.mockResolvedValue(true);
    expect((await ask(undefined, { origin: "https://evil.example" })).status).toBe(403);
    expect(gateway).not.toHaveBeenCalled();
  });

  it("offers the live call with ChatGPT signed in, the assistant's name and the chosen voice", async () => {
    store.set("call_voice", "juniper");
    const res = await ask();
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(await res.json()).toEqual({
      engine: "openclaw-live", reason: null, pending: false, preference: "auto", voice: "juniper",
      available: { "openclaw-live": true, simple: true }, liveSupported: true, assistantName: "Pixel",
    });
    expect(asked("talk.catalog")[0][1]).toEqual({ provider: "openai", model: "gpt-live-1.1-codex", sessionKey: "agent:main:main" });
  });

  it("falls to the simple call without the sign-in, and to none without a voice", async () => {
    catalog = () => NOT_READY;
    expect(await (await ask()).json()).toMatchObject({ engine: "simple", available: { "openclaw-live": false, simple: true } });
    speaks.mockReturnValue(false);
    expect(await (await ask()).json()).toMatchObject({ engine: null, reason: "no_engine" });
  });

  it("keeps the owner's choice instead of swapping it in silence", async () => {
    store.set("call_engine", "openclaw-live");
    catalog = () => NOT_READY;
    expect(await (await ask()).json()).toMatchObject({ engine: null, reason: "chatgpt_required", preference: "openclaw-live" });
  });

  it("offers no live call under the local-only AI lock, and does not ask for a ChatGPT sign-in (TASK-4000)", async () => {
    store.set("ai_cloud_lock", true);
    store.set("call_engine", "openclaw-live");
    token.mockReturnValue(false);
    expect(await (await ask()).json()).toMatchObject({ engine: null, reason: "no_engine", available: { "openclaw-live": false } });
    expect(asked("talk.catalog")).toEqual([]);
    store.delete("ai_cloud_lock");
    expect(await (await ask()).json()).toMatchObject({ engine: "openclaw-live" });
  });

  it("keeps the simple call under the lock on a box that transcribes and speaks by itself (TASK-4000)", async () => {
    store.set("ai_cloud_lock", true);
    token.mockReturnValue(false);
    const SIMPLE = { engine: "simple", reason: null, available: { "openclaw-live": false, simple: true } };
    whisper.mockReturnValue(true);
    expect(await (await ask()).json()).toMatchObject(SIMPLE);
    speaks.mockReturnValue(false);
    expect(await (await ask()).json()).toMatchObject({ engine: null, reason: "no_engine" });
    speaks.mockReturnValue(true);
    whisper.mockReturnValue(false);
    ownServer.mockReturnValue({ baseUrl: "http://nas.lan:8000/v1" });
    expect(await (await ask()).json()).toMatchObject(SIMPLE);
  });

  it("asks a Hermes box's gateway nothing and offers the simple call", async () => {
    harness.mockReturnValue("hermes");
    expect(await (await ask()).json()).toMatchObject({ engine: "simple", liveSupported: false, assistantName: null });
    expect(gateway).not.toHaveBeenCalled();
    hermesSpeaks.mockReturnValue(false);
    expect(await (await ask()).json()).toMatchObject({ engine: null, reason: "no_engine" });
  });

  it("tells a Hermes call how often its conversation was cleared", async () => {
    harness.mockReturnValue("hermes");
    const { clears } = await (await ask("sessionKey=desktop-readiness")).json();
    expect(clears).toBe(0);
    await clearTranscript("desktop-readiness");
    expect((await (await ask("sessionKey=desktop-readiness")).json()).clears).toBe(1);
  });

  it("does not call an unnamed assistant 'Assistant'", async () => {
    gateway.mockImplementation(async (method: string) => (method === "agent.identity.get" ? { name: "Assistant", nameSource: "default" } : READY));
    expect((await (await ask()).json()).assistantName).toBeNull();
  });

  it("asks the catalog once a minute, and at once after a sign-in", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    await ask();
    await ask();
    expect(asked("talk.catalog")).toHaveLength(1);
    catalog = () => NOT_READY;
    expect(await (await ask("sessionKey=agent%3Amain%3Amain&fresh=1")).json()).toMatchObject({ engine: "simple" });
    expect(asked("talk.catalog")).toHaveLength(2);
    // Past the minute the kept answer is given while the new one is fetched.
    catalog = () => READY;
    vi.setSystemTime(Date.now() + CALL_READINESS_TTL_MS + 1);
    expect(await (await ask()).json()).toMatchObject({ engine: "simple" });
    await vi.waitFor(() => expect(asked("talk.catalog")).toHaveLength(3));
    await vi.waitFor(async () => expect(await (await ask()).json()).toMatchObject({ engine: "openclaw-live" }));
  });

  it("never waits for a gateway that takes minutes: pending, and one question in flight", async () => {
    vi.useFakeTimers();
    let answer!: (value: unknown) => void;
    catalog = () => new Promise((resolve) => { answer = resolve; });
    const first = ask();
    await vi.advanceTimersByTimeAsync(CALL_READINESS_WAIT_MS);
    expect(await (await first).json()).toMatchObject({ engine: null, reason: null, pending: true });
    const second = ask();
    await vi.advanceTimersByTimeAsync(CALL_READINESS_WAIT_MS);
    await second;
    expect(asked("talk.catalog")).toHaveLength(1);
    answer(READY);
    await vi.advanceTimersByTimeAsync(0);
    expect(await (await ask()).json()).toMatchObject({ engine: "openclaw-live", pending: false });
  });

  it("does not take the answer to a question from before a sign-in", async () => {
    vi.useFakeTimers();
    const answers: ((value: unknown) => void)[] = [];
    catalog = () => new Promise((resolve) => { answers.push(resolve); });
    const fresh = "sessionKey=agent%3Amain%3Amain&fresh=1";
    const before = ask();
    await vi.advanceTimersByTimeAsync(2_000);
    // The chat and Settings both hear of the sign-in, and share one new question.
    const after = [ask(fresh), ask(fresh)];
    await vi.advanceTimersByTimeAsync(50);
    expect(asked("talk.catalog")).toHaveLength(2);
    answers[1](READY);
    await vi.advanceTimersByTimeAsync(0);
    for (const answer of after) expect(await (await answer).json()).toMatchObject({ engine: "openclaw-live" });
    // The old question's answer comes last and changes nothing.
    answers[0](NOT_READY);
    await vi.advanceTimersByTimeAsync(0);
    await before;
    expect(await (await ask()).json()).toMatchObject({ engine: "openclaw-live" });
    expect(asked("talk.catalog")).toHaveLength(2);
  });

  it.each([
    ["an ordinary question", ""],
    ["a question about an earlier change", "&fresh=1"],
  ])("does not wait for %s that went out a moment before the change", async (_what, earlier) => {
    vi.useFakeTimers();
    const answers: ((value: unknown) => void)[] = [];
    catalog = () => new Promise((resolve) => { answers.push(resolve); });
    const before = ask(`sessionKey=agent%3Amain%3Amain${earlier}`);
    await vi.advanceTimersByTimeAsync(300);
    expect(asked("talk.catalog")).toHaveLength(1);
    const after = ask("sessionKey=agent%3Amain%3Amain&fresh=1");
    await vi.advanceTimersByTimeAsync(300);
    expect(asked("talk.catalog")).toHaveLength(2);
    answers[0](NOT_READY);
    answers[1](READY);
    await vi.advanceTimersByTimeAsync(0);
    await before;
    expect(await (await after).json()).toMatchObject({ engine: "openclaw-live" });
    expect(await (await ask()).json()).toMatchObject({ engine: "openclaw-live" });
  });

  it("asks without the conversation where the gateway does not know it yet", async () => {
    gateway.mockImplementation(async (method: string, params: Record<string, unknown>) => {
      if (method === "talk.catalog" && "sessionKey" in params) throw new GatewayRpcError("No session found: agent:main:new", "INVALID_REQUEST");
      return method === "talk.catalog" ? READY : {};
    });
    expect(await (await ask("sessionKey=agent%3Amain%3Anew")).json()).toMatchObject({ engine: "openclaw-live" });
  });

  it("takes a gateway that failed for no live call, not for an error", async () => {
    catalog = () => { throw new Error("connect refused"); };
    const res = await ask();
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ engine: "simple", pending: false });
  });

  it("goes by the gateway's new answer once it is back, not by the failure", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    store.set("call_engine", "openclaw-live");
    catalog = () => { throw new Error("connect refused"); };
    expect(await (await ask()).json()).toMatchObject({ engine: null, reason: "chatgpt_required" });
    catalog = () => READY;
    vi.setSystemTime(Date.now() + 11_000);
    expect(await (await ask()).json()).toMatchObject({ engine: "openclaw-live", reason: null });
  });

  it("refuses a conversation name no gateway would take", async () => {
    expect((await ask(`sessionKey=${"x".repeat(513)}`)).status).toBe(400);
  });
});

describe("live calls through ClawBox AI", () => {
  const TOKEN = "claw_box_token_for_tests";
  let service: FakeClawboxAiLive;
  /** The page's next question, once the service's answer is in. */
  const settled = async (query?: string) => {
    await ask(query);
    await vi.waitFor(() => expect(service.requests.length).toBeGreaterThan(0));
    await new Promise((resolve) => { setTimeout(resolve, 0); });
    return (await ask(query)).json();
  };

  beforeEach(() => {
    vi.stubEnv("CLAWBOX_AI_PROXY_URL", LIVE_BASE);
    boxToken.mockReturnValue(TOKEN);
    service = new FakeClawboxAiLive(TOKEN);
    vi.stubGlobal("fetch", vi.fn(service.fetch));
  });
  afterEach(() => { resetClawboxAiLive(); vi.unstubAllGlobals(); vi.unstubAllEnvs(); });

  /** Every kind of box today, and each choice: asked without the service, then with it saying no. */
  it.each([
    ["the address is not there (404)", () => { service.on = false; }],
    ["it says available: false", () => { service.refusal = { status: 429, code: "usage_limit" }; }],
    ["it is in trouble", () => { service.before = () => { throw new Error("down"); }; }],
  ])("are not offered, and today's engine is the same, when %s", async (_why, breaks) => {
    breaks();
    for (const runtime of ["openclaw", "hermes"]) for (const preference of ["auto", "openclaw-live", "simple"]) for (const signedIn of [READY, NOT_READY]) for (const voice of [true, false]) {
      harness.mockReturnValue(runtime);
      store.set("call_engine", preference);
      catalog = () => signedIn;
      speaks.mockReturnValue(voice);
      hermesSpeaks.mockReturnValue(voice);
      resetCallReadinessCache();
      resetClawboxAiLive();
      boxToken.mockReturnValue(null);
      const { clawboxAi: none, ...today } = await (await ask()).json();
      expect(none).toBeUndefined();
      boxToken.mockReturnValue(TOKEN);
      const { clawboxAi, ...now } = await settled();
      expect(now).toEqual(today);
      expect(clawboxAi?.available ?? false).toBe(false);
      if (!service.on) expect(clawboxAi).toBeUndefined();
    }
  });

  it("come after ChatGPT and before the simple call, on OpenClaw and on Hermes", async () => {
    expect(await settled()).toMatchObject({ engine: "openclaw-live" });
    resetCallReadinessCache();
    catalog = () => NOT_READY;
    expect(await settled()).toMatchObject({ engine: "clawbox-ai-live", reason: null, pending: false, clawboxAi: { available: true, planSeconds: 780, nextCallSeconds: 780 } });
    harness.mockReturnValue("hermes");
    expect(await settled()).toMatchObject({ engine: "clawbox-ai-live", liveSupported: false, clears: 0 });
    store.set("call_engine", "simple");
    expect(await settled()).toMatchObject({ engine: "simple" });
  });

  it("are there at once after a service in trouble has recovered, for the owner who chose them", async () => {
    store.set("call_engine", "clawbox-ai-live");
    service.before = () => { throw new Error("down"); };
    expect(await settled()).toMatchObject({ engine: null, reason: "try_later" });
    service.before = () => new Promise((resolve) => { setTimeout(resolve, 100); });
    expect(await (await ask("sessionKey=agent%3Amain%3Amain&fresh=1")).json()).toMatchObject({ engine: "clawbox-ai-live" });
  });

  it("are still being asked for, not absent, while a service that was in trouble takes longer than the wait", async () => {
    store.set("call_engine", "clawbox-ai-live");
    service.before = () => { throw new Error("down"); };
    expect(await settled()).toMatchObject({ engine: null, reason: "try_later" });
    service.before = () => new Promise((resolve) => { setTimeout(resolve, 1_200); });
    expect(await (await ask("sessionKey=agent%3Amain%3Amain&fresh=1")).json()).toMatchObject({ engine: null, reason: null, pending: true, clawboxAi: null });
  });

  it("keep the owner's choice, and say why it cannot be used", async () => {
    store.set("call_engine", "clawbox-ai-live");
    expect(await settled()).toMatchObject({ engine: "clawbox-ai-live" }); // also with ChatGPT ready
    service.refusal = { status: 429, code: "usage_limit" };
    expect(await settled("sessionKey=agent%3Amain%3Amain&fresh=1")).toMatchObject({ engine: null, reason: "limit", clawboxAi: { resetsAt: "2026-12-31T00:00:00.000Z" } });
  });

  it("name the sign-in the service no longer takes, and leave Automatic as it was", async () => {
    catalog = () => NOT_READY;
    service = new FakeClawboxAiLive("claw_of_another_box");
    vi.stubGlobal("fetch", service.fetch);
    expect(await settled()).toMatchObject({ engine: "simple", clawboxAi: { available: false, reason: "clawai_sign_in" } });
    store.set("call_engine", "clawbox-ai-live");
    expect(await settled()).toMatchObject({ engine: null, reason: "clawai_sign_in" });
  });

  it("are neither asked for nor offered under the local-only lock (TASK-4000)", async () => {
    store.set("ai_cloud_lock", true);
    store.set("call_engine", "clawbox-ai-live");
    whisper.mockReturnValue(true);
    const answer = await (await ask()).json();
    expect(answer).toMatchObject({ engine: "simple" });
    expect(answer.clawboxAi).toBeUndefined();
    expect(service.requests).toEqual([]);
  });

  it("hold up no call of today: a service that never answers is not waited for", async () => {
    vi.useFakeTimers();
    catalog = () => NOT_READY;
    service.before = () => new Promise(() => {});
    const answer = ask();
    await vi.advanceTimersByTimeAsync(0);
    expect(await (await answer).json()).toMatchObject({ engine: "simple", pending: false, clawboxAi: null });
    // With nothing else to call with, it gets a second before the page asks again.
    speaks.mockReturnValue(false);
    const other = ask();
    await vi.advanceTimersByTimeAsync(CLAWBOX_AI_WAIT_MS);
    expect(await (await other).json()).toMatchObject({ engine: null, reason: null, pending: true });
    expect(service.requests).toHaveLength(1);
  });
});

describe("settings", () => {
  it("keeps the engine and the voice", async () => {
    expect(await (await save({ engine: "simple" })).json()).toEqual({ preference: "simple", voice: "cove" });
    expect(await (await save({ voice: "maple" })).json()).toEqual({ preference: "simple", voice: "maple" });
    expect([...store]).toEqual([["call_engine", "simple"], ["call_voice", "maple"]]);
  });

  it.each(["write", "read"] as const)("says so when the box cannot %s its settings", async (what) => {
    storeFails = what;
    const res = await save({ engine: "simple", voice: "maple" });
    expect(res.status).toBe(500);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(await res.json()).toMatchObject({ code: "failed", error: expect.any(String) });
  });

  it("refuses unknown words and an empty change", async () => {
    for (const body of [{ engine: "x" }, { voice: "dot" }, {}, "{", { engine: "simple", voice: 3 }]) {
      expect((await save(body)).status).toBe(400);
    }
    expect(store.size).toBe(0);
  });

  it("is the owner's alone, and this box's own page's", async () => {
    owner.mockResolvedValue(false);
    expect((await save({ engine: "simple" })).status).toBe(403);
    owner.mockResolvedValue(true);
    expect((await save({ engine: "simple" }, { origin: "https://evil.example" })).status).toBe(403);
    expect(store.size).toBe(0);
  });
});
