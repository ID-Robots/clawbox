import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * POST /setup-api/chat/suggestions and the server half behind it (TASK-3847):
 * one model call per finished answer, only for the caller's own chat, never on
 * the box's own model, and an empty list for every way it can go wrong.
 */

const box = vi.hoisted(() => ({
  person: null as { username: string; isOwner: boolean } | null,
  harness: "openclaw" as "openclaw" | "hermes",
  pref: undefined as unknown,
  locked: false,
  primary: "deepseek/deepseek-v4-flash",
  hermesProvider: "clawai",
  history: [] as Array<Record<string, unknown>>,
  transcript: [] as Array<Record<string, unknown>>,
  live: false,
  model: vi.fn(),
  hermes: vi.fn(),
  read: vi.fn(),
}));

vi.mock("@/lib/owner-session", () => ({ personSession: async () => box.person }));
vi.mock("@/lib/harness", () => ({ getActiveHarness: async () => box.harness }));
vi.mock("@/lib/config-store", () => ({ get: async () => box.pref, DATA_DIR: "/nonexistent" }));
vi.mock("@/lib/feature-engine", () => ({ cloudAiLockOn: async () => box.locked }));
vi.mock("@/lib/harness/hermes-live-turn", () => ({ hasLiveTurn: () => box.live }));
vi.mock("@/lib/harness/transcript-store", () => ({ readTranscript: async (_n: number, key: string) => { box.read(key); return box.transcript; } }));
vi.mock("@/lib/hermes-config-cache", () => ({ hermesConfigGet: async () => box.hermesProvider }));
vi.mock("@/lib/hermes-local-ai", () => ({ HERMES_LOCAL_PROVIDER: "clawlocal" }));
vi.mock("@/lib/hermes-dashboard-rpc", () => ({ dashboardRpc: box.hermes }));
vi.mock("@/lib/openclaw-config", () => ({ readConfig: async () => ({ agents: { defaults: { model: { primary: box.primary } } } }) }));
vi.mock("@/lib/openclaw-default-agent", () => ({ openclawDefaultAgentId: async () => "main" }));
vi.mock("@/lib/openclaw-gateway-ws", () => ({
  gatewayWsCall: box.model,
  gatewayWsSessionCall: async (_method: string, key: string | null) => {
    box.read(key);
    return { messages: box.history, sessionInfo: { hasActiveRun: box.live }, pendingInputs: { items: [] } };
  },
}));

const OWNER = { username: "clawbox", isOwner: true };
const ALICE = { username: "alice", isOwner: false };
const GOOD = [{ label: "Yes, draft it", send: "Yes, draft the launch post." }];
const answer = (over: Record<string, unknown> = {}) => [
  { role: "user", content: "Plan my launch" },
  { role: "assistant", content: [{ type: "text", text: "Here is the plan. Shall I draft it?" }], provider: "deepseek", stopReason: "stop", __openclaw: { id: "a1" }, ...over },
];

async function ask(body: unknown = {}, signal?: AbortSignal) {
  const { POST } = await import("@/app/setup-api/chat/suggestions/route");
  const res = await POST(new Request("http://localhost/setup-api/chat/suggestions", { method: "POST", body: JSON.stringify(body), signal }));
  return { status: res.status, body: await res.json() };
}

beforeEach(() => {
  vi.resetModules();
  vi.clearAllMocks();
  Object.assign(box, { person: OWNER, harness: "openclaw", pref: undefined, locked: false, primary: "deepseek/deepseek-v4-flash", hermesProvider: "clawai", history: answer(), live: false });
  box.transcript = [
    { role: "user", text: "Plan my launch", timestamp: 1 },
    { role: "assistant", text: "Here is the plan. Shall I draft it?", timestamp: 2, provider: "clawai", turnId: "t1" },
  ];
  box.model.mockResolvedValue({ text: JSON.stringify(GOOD) });
  box.hermes.mockResolvedValue({ text: JSON.stringify(GOOD) });
});

describe("who may ask, and about which chat", () => {
  it("needs a signed-in person, not the agent's bearer", async () => {
    box.person = null;
    expect((await ask()).status).toBe(401);
    expect(box.model).not.toHaveBeenCalled();
  });

  it("reads the caller's own main chat, and refuses anyone else's", async () => {
    expect((await ask()).body).toEqual({ suggestions: GOOD });
    expect(box.read).toHaveBeenCalledWith(null);
    box.person = ALICE;
    box.read.mockClear();
    await ask();
    expect(box.read).toHaveBeenCalledWith("agent:main:clawbox-user-alice");
    expect((await ask({ sessionKey: "agent:main:main" })).status).toBe(403);
    box.harness = "hermes";
    expect((await ask({ sessionKey: "desktop" })).status).toBe(403);
    expect((await ask({ sessionKey: "../x" })).status).toBe(400);
  });
});

describe("one call per finished answer", () => {
  it("is shared by a second page, and made again for the next answer", async () => {
    await Promise.all([ask(), ask()]);
    await ask();
    expect(box.model).toHaveBeenCalledTimes(1);
    box.history = answer({ __openclaw: { id: "a2" } });
    await ask();
    expect(box.model).toHaveBeenCalledTimes(2);
  });

  it("waits a moment for an answer the gateway has not filed yet", async () => {
    box.live = true;
    setTimeout(() => { box.live = false; }, 200);
    expect((await ask()).body.suggestions).toEqual(GOOD);
  });

  it("stops the model when the last page leaves, and shows nothing", async () => {
    let signal: AbortSignal | undefined;
    box.model.mockImplementation((_m, _p, options) => new Promise((_ok, fail) => {
      signal = options.signal;
      options.signal.addEventListener("abort", () => fail(new Error("cancelled")));
    }));
    const page = new AbortController();
    const asked = ask({}, page.signal);
    await vi.waitFor(() => expect(signal).toBeDefined());
    page.abort();
    expect((await asked).body).toEqual({ suggestions: [] });
    expect(signal!.aborted).toBe(true);
  });

  it("drops suggestions for an answer that is no longer the newest", async () => {
    box.model.mockImplementation(async () => {
      box.history = answer({ __openclaw: { id: "a2" } });
      return { text: JSON.stringify(GOOD) };
    });
    expect((await ask()).body).toEqual({ suggestions: [] });
  });
});

describe("no call at all", () => {
  const none = async () => {
    expect((await ask()).body).toEqual({ suggestions: [] });
    expect(box.model).not.toHaveBeenCalled();
    expect(box.hermes).not.toHaveBeenCalled();
  };

  it("when switched off, or under the local-only lock", async () => {
    for (const off of [0, "0", false]) { box.pref = off; await none(); }
    box.pref = 1;
    box.locked = true;
    await none();
  });

  it("when the chat is on a model of the box, on either harness", async () => {
    box.primary = "llamacpp/gemma";
    await none();
    box.primary = "deepseek/deepseek-v4-flash";
    box.history = answer({ provider: "ollama" });
    await none();
    box.harness = "hermes";
    box.hermesProvider = "clawlocal";
    await none();
    box.hermesProvider = ""; // could not be read
    await none();
  });

  it("when the turn failed, was stopped or was cut off", { timeout: 20_000 }, async () => {
    box.history = answer({ stopReason: "error" });
    await none();
    box.history = answer({ stopReason: "aborted" });
    await none();
    box.harness = "hermes";
    box.transcript[1] = { ...box.transcript[1], variant: "stopped" };
    await none();
  });
});

it("asks Hermes through its one-shot call, instructions apart from the conversation", async () => {
  box.harness = "hermes";
  expect((await ask()).body).toEqual({ suggestions: GOOD });
  const [method, params] = box.hermes.mock.calls[0];
  expect(method).toBe("llm.oneshot");
  expect(params.instructions).not.toContain("Plan my launch");
  expect(JSON.parse(params.input).at(-1)).toEqual({ role: "assistant", text: "Here is the plan. Shall I draft it?" });
  expect(params).not.toHaveProperty("session_id");
});

it("is silent when the harness fails, and does not ask twice for that answer", async () => {
  box.model.mockRejectedValue(new Error("gateway down"));
  expect(await ask()).toEqual({ status: 200, body: { suggestions: [] } });
  await ask();
  expect(box.model).toHaveBeenCalledTimes(1);
});
