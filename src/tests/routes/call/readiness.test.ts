import { beforeEach, describe, expect, it, vi } from "vitest";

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
/** The sign-ins openclaw.json names, and what the gateway says of them. */
let profiles: Record<string, { provider: string; mode: string }> = {};
let authStatus: () => unknown;

vi.mock("@/lib/owner-session", () => ({ hasOwnerSession: (...a: unknown[]) => owner(...a) }));
vi.mock("@/lib/harness", () => ({ getActiveHarness: async () => harness() }));
vi.mock("@/lib/harness/credentials", () => ({ hasClawaiToken: async () => token() }));
vi.mock("@/lib/stt-local", () => ({ localSttInstalled: async () => ({ installed: whisper(), detail: "" }) }));
vi.mock("@/lib/stt-endpoint", () => ({ readSttEndpoint: async () => ownServer() }));
vi.mock("@/lib/hermes-tts", () => ({ hermesSpeaksReplies: async () => hermesSpeaks() }));
vi.mock("@/lib/openclaw-config", () => ({ openclawIsAbsent: () => false, readConfig: async () => ({ auth: { profiles } }) }));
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

import { GET, POST as POST_WHY } from "@/app/setup-api/call/readiness/route";
import { POST } from "@/app/setup-api/call/settings/route";
import { CALL_READINESS_TTL_MS, CALL_READINESS_WAIT_MS, resetCallReadinessCache } from "@/lib/call/readiness";
import { clearTranscript } from "@/lib/harness/transcript-store";
import { GatewayRpcError } from "@/lib/openclaw-gateway-ws";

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
  profiles = {};
  authStatus = () => ({ providers: [] });
  gateway.mockImplementation(async (method: string) => {
    if (method === "models.authStatus") return authStatus();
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

  // TASK-4079.
  it("says why Automatic has no live call, and asks again a second after a failure", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    catalog = () => { throw new Error("connect refused"); };
    expect(await (await ask()).json()).toMatchObject({ engine: "simple", liveMissing: "gateway_unreachable" });
    catalog = () => { throw new GatewayRpcError("not now", "UNAVAILABLE"); };
    vi.setSystemTime(Date.now() + 1_000);
    expect(await (await ask()).json()).toMatchObject({ engine: "simple", liveMissing: "gateway_unavailable" });
    catalog = () => { throw new GatewayRpcError("unknown method: talk.catalog", "INVALID_REQUEST"); };
    vi.setSystemTime(Date.now() + 1_000);
    expect(await (await ask()).json()).toMatchObject({ engine: "simple", liveMissing: "gateway_refused" });
    catalog = () => READY;
    vi.setSystemTime(Date.now() + 1_000);
    const back = await (await ask()).json();
    expect(back).toMatchObject({ engine: "openclaw-live" });
    expect(back).not.toHaveProperty("liveMissing");
  });

  it("asks a gateway that says it is still starting again within the same question", async () => {
    vi.useFakeTimers();
    let asks = 0;
    catalog = () => { if (++asks === 1) throw new GatewayRpcError("Session rows are initializing; try again", "INVALID_REQUEST"); return READY; };
    const res = ask();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(await (await res).json()).toMatchObject({ engine: "openclaw-live" });
  });

  it.each<[string, () => unknown]>([
    ["lists the sign-in as good", () => ({ providers: [{ provider: "openai", profiles: [{ type: "oauth", status: "ok" }] }] })],
    ["is still starting", () => { throw new GatewayRpcError("models.authStatus unavailable during gateway startup", "UNAVAILABLE"); }],
  ])("takes 'not ready' for a passing answer while the box is signed in and the gateway %s", async (_what, status) => {
    vi.useFakeTimers({ toFake: ["Date"] });
    profiles = { "openai:chatgpt": { provider: "openai", mode: "oauth" } };
    authStatus = status;
    catalog = () => NOT_READY;
    expect(await (await ask()).json()).toMatchObject({ engine: "simple", liveMissing: "sign_in_loading" });
    catalog = () => READY;
    vi.setSystemTime(Date.now() + 1_000);
    expect(await (await ask()).json()).toMatchObject({ engine: "openclaw-live" });
  });

  it("takes it for a real no without a sign-in, or with one the gateway calls bad, and keeps it", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    catalog = () => NOT_READY;
    expect(await (await ask()).json()).toMatchObject({ engine: "simple", liveMissing: "no_chatgpt" });
    expect(asked("models.authStatus")).toHaveLength(0);
    resetCallReadinessCache();
    profiles = { "openai:chatgpt": { provider: "openai", mode: "oauth" } };
    authStatus = () => ({ providers: [{ provider: "openai", profiles: [{ type: "oauth", status: "expired", reasonCode: "refresh_failed" }] }] });
    expect(await (await ask()).json()).toMatchObject({ engine: "simple", liveMissing: "no_chatgpt" });
    vi.setSystemTime(Date.now() + 30_000);
    await ask();
    expect(asked("talk.catalog")).toHaveLength(2);
    // A gateway that does not know the question will not know it in a second either.
    resetCallReadinessCache();
    authStatus = () => { throw new GatewayRpcError("unknown method: models.authStatus", "INVALID_REQUEST"); };
    expect(await (await ask()).json()).toMatchObject({ engine: "simple", liveMissing: "no_chatgpt" });
  });

  it("names the local-only lock, and says nothing for Hermes or an engine chosen by name", async () => {
    store.set("ai_cloud_lock", true);
    expect((await (await ask()).json()).liveMissing).toBe("cloud_ai_locked");
    store.clear();
    catalog = () => NOT_READY;
    store.set("call_engine", "openclaw-live");
    expect(await (await ask()).json()).not.toHaveProperty("liveMissing");
    store.clear();
    harness.mockReturnValue("hermes");
    expect(await (await ask()).json()).not.toHaveProperty("liveMissing");
  });

  it("logs one line in its own words for a simple call placed instead, and nothing else it was sent", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const tell = (body: unknown, origin = "https://box.example") => POST_WHY(new Request("https://box.example/setup-api/call/readiness", {
      method: "POST", headers: { host: "box.example", origin }, body: JSON.stringify(body),
    }));
    expect((await tell({ why: "connection", detail: "offer 502" })).status).toBe(200);
    expect((await tell({ why: "connection", detail: "session agent:main:main ek_secret" })).status).toBe(200);
    expect((await tell({ why: "ek_secret" })).status).toBe(400);
    expect((await tell({ why: "connection" }, "https://evil.example")).status).toBe(403);
    owner.mockResolvedValue(false);
    expect((await tell({ why: "connection" })).status).toBe(403);
    const line = "[setup-api/call] Automatic placed a simple call, live is supported here: connection";
    expect(warn.mock.calls).toEqual([[`${line} (offer 502)`], [line]]);
    warn.mockRestore();
  });

  it("refuses a conversation name no gateway would take", async () => {
    expect((await ask(`sessionKey=${"x".repeat(513)}`)).status).toBe(400);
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

  it("refuses the engine that is not built, unknown words and an empty change", async () => {
    for (const body of [{ engine: "clawbox-ai-live" }, { engine: "x" }, { voice: "dot" }, {}, "{", { engine: "simple", voice: 3 }]) {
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
