import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/** GET /setup-api/call/readiness and POST /setup-api/call/settings. */

type Person = { username: string; isOwner: boolean };
const OWNER: Person = { username: "clawbox", isOwner: true };
const ALICE: Person = { username: "alice", isOwner: false };
/** Whose session cookie the request carries; null for none. */
const person = vi.fn<() => Person | null>();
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

vi.mock("@/lib/owner-session", () => ({ hasOwnerSession: async () => person()?.isOwner === true, personSession: async () => person() }));
vi.mock("@/lib/harness", () => ({ getActiveHarness: async () => harness() }));
/** The box's own token, for the ClawBox AI service; a box without one is every box of today. */
const boxToken = vi.fn();
vi.mock("@/lib/harness/credentials", () => ({ hasClawaiToken: async () => token(), resolveClawaiEntitlementToken: async () => boxToken() }));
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
  getKnown: async (key: string) => ({ value: store.get(key), known: storeFails !== "read" }),
  set: async (key: string, value: unknown) => { if (storeFails === "write") throw new Error("ENOSPC"); store.set(key, value); },
}));

import { GET, POST as POST_WHY } from "@/app/setup-api/call/readiness/route";
import { POST } from "@/app/setup-api/call/settings/route";
import { CALL_READINESS_TTL_MS, CALL_READINESS_WAIT_MS, CLAWBOX_AI_WAIT_MS, resetCallReadinessCache } from "@/lib/call/readiness";
import { clearTranscript } from "@/lib/harness/transcript-store";
import { GatewayRpcError } from "@/lib/openclaw-gateway-ws";
import { resetClawboxAiLive } from "@/lib/call/clawbox-ai-live";
import { FakeClawboxAiLive, LIVE_BASE } from "@/tests/helpers/fake-clawbox-ai-live";
import { admitChatRequest, forgetChatRequests } from "@/lib/user-limits";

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
  person.mockReturnValue(OWNER);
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
  it("tells the owner's page what they are called, as the box may say it, and a user's page nothing (TASK-4243)", async () => {
    expect(await (await ask()).json()).not.toHaveProperty("callerName");
    store.set("pref:ui_user_name", " Ivan <b>");
    expect(await (await ask()).json()).toMatchObject({ callerName: "Ivan b" });
    person.mockReturnValue(ALICE);
    expect(await (await ask("sessionKey=agent%3Amain%3Auser%3Aalice")).json()).not.toHaveProperty("callerName");
  });

  /** What a refused question answers; the gateway is never asked for one. */
  const refused = async (query: string, code: string, headers?: Record<string, string>) => {
    gateway.mockClear();
    const res = await ask(query, headers);
    expect([res.status, (await res.json()).code, res.headers.get("cache-control")], query).toEqual([403, code, "no-store"]);
    expect(gateway).not.toHaveBeenCalled();
  };

  it("is a signed-in person's, and this box's own page's", async () => {
    await refused("sessionKey=agent%3Amain%3Amain", "cross_origin", { origin: "https://evil.example" });
    person.mockReturnValue(null);
    await refused("sessionKey=agent%3Amain%3Amain", "not_allowed");
    await refused("sessionKey=agent%3Amain%3Aclawbox-user-alice", "not_allowed");
  });

  it("answers a user for their own conversations, by the owner's settings, and for nobody else's (TASK-4077)", async () => {
    person.mockReturnValue(ALICE);
    store.set("call_voice", "juniper");
    for (const key of ["agent:main:clawbox-user-alice", "agent:main:clawbox-utab-0123456789ab-alice"]) {
      expect(await (await ask(`sessionKey=${encodeURIComponent(key)}`)).json()).toMatchObject({ engine: "openclaw-live", voice: "juniper" });
      expect(asked("talk.catalog").at(-1)![1]).toMatchObject({ sessionKey: key });
    }
    for (const key of ["agent:main:main", "agent:main:clawbox-user-bob", "desktop", "main", ""]) {
      await refused(`sessionKey=${encodeURIComponent(key)}`, "not_your_chat");
    }
    await refused("", "not_your_chat");
    // The owner's own, with none named (Settings → Voice), and not a user's.
    person.mockReturnValue(OWNER);
    expect((await ask("")).status).toBe(200);
    await refused("sessionKey=agent%3Amain%3Aclawbox-user-alice", "not_your_chat");
  });

  it("answers a user on Hermes for their own transcript (TASK-4077)", async () => {
    harness.mockReturnValue("hermes");
    person.mockReturnValue(ALICE);
    expect(await (await ask("sessionKey=desktop-user-alice")).json()).toMatchObject({ engine: "simple", clears: 0 });
    await refused("sessionKey=desktop", "not_your_chat");
    await refused("sessionKey=desktop-user-bob", "not_your_chat");
  });

  it("tells a user at the owner's chat limit so, without counting the question, and never the owner (TASK-4077)", async () => {
    store.set("user_limits", { chatPerMinute: 1, chatPerHour: 0 });
    person.mockReturnValue(ALICE);
    const alices = async () => (await ask("sessionKey=agent%3Amain%3Aclawbox-user-alice")).json();
    for (let i = 0; i < 3; i++) expect(await alices()).not.toHaveProperty("limit");
    admitChatRequest("alice", { chatPerMinute: 1, chatPerHour: 0 });
    expect(await alices()).toMatchObject({ engine: "openclaw-live", limit: expect.stringMatching(/^You have reached your chat limit on this ClawBox: 1 message a minute\. Try again in \d+ seconds?\.$/) });
    admitChatRequest("clawbox", { chatPerMinute: 1, chatPerHour: 0 });
    person.mockReturnValue(OWNER);
    expect(await (await ask()).json()).not.toHaveProperty("limit");
    forgetChatRequests();
  });

  it("is not there for a member of staff, nor while the box cannot say whether they are one (TASK-4077)", async () => {
    const own = "sessionKey=agent%3Amain%3Aclawbox-user-alice";
    person.mockReturnValue(ALICE);
    store.set("org_mode", true);
    await refused(own, "not_allowed");
    store.delete("org_mode");
    storeFails = "read";
    await refused(own, "not_allowed");
    storeFails = null;
    // The owner calls on an organisation box as before.
    store.set("org_mode", true);
    person.mockReturnValue(OWNER);
    expect((await ask()).status).toBe(200);
  });

  it("offers the live call with ChatGPT signed in, the assistant's name and the chosen voice", async () => {
    store.set("call_voice", "juniper");
    const res = await ask();
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(await res.json()).toEqual({
      engine: "openclaw-live", reason: null, pending: false, preference: "auto", voice: "juniper", silenceMinutes: 5,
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
    person.mockReturnValue(ALICE);
    expect((await tell({ why: "no_chatgpt" })).status).toBe(200);
    person.mockReturnValue(null);
    expect((await tell({ why: "connection" })).status).toBe(403);
    const line = "[setup-api/call] Automatic placed a simple call, live is supported here: connection";
    expect(warn.mock.calls).toEqual([[`${line} (offer 502)`], [line], [line.replace("connection", "no_chatgpt")]]);
    warn.mockRestore();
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
    expect(await (await save({ engine: "simple" })).json()).toEqual({ preference: "simple", voice: "cove", silenceMinutes: 5 });
    expect(await (await save({ voice: "maple" })).json()).toEqual({ preference: "simple", voice: "maple", silenceMinutes: 5 });
    expect([...store]).toEqual([["call_engine", "simple"], ["call_voice", "maple"]]);
  });

  it("keeps the pause after silence, off too, and tells every page that may call (TASK-4114)", async () => {
    for (const silenceMinutes of [0, 10, 5]) {
      expect(await (await save({ silenceMinutes })).json()).toMatchObject({ silenceMinutes });
      expect(await (await ask()).json()).toMatchObject({ silenceMinutes });
    }
    for (const silenceMinutes of [1, "5", null, -5]) expect((await save({ silenceMinutes })).status).toBe(400);
    expect([...store]).toEqual([["call_silence_minutes", 5]]);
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
    for (const who of [null, ALICE]) {
      person.mockReturnValue(who);
      expect((await save({ engine: "simple" })).status).toBe(403);
    }
    person.mockReturnValue(OWNER);
    expect((await save({ engine: "simple" }, { origin: "https://evil.example" })).status).toBe(403);
    expect(store.size).toBe(0);
  });
});
