import { forgetChatRequests } from "@/lib/user-limits";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * POST /setup-api/chat/suggestions and the server half behind it (TASK-3847):
 * one model call per finished answer, only for the caller's own chat, never on
 * the box's own model, and an empty list for every way it can go wrong.
 */

const box = vi.hoisted(() => ({
  person: null as { username: string; isOwner: boolean } | null,
  harness: "openclaw" as "openclaw" | "hermes",
  pref: 1 as unknown,
  locked: false,
  primary: "deepseek/deepseek-v4-flash",
  hermesProvider: "clawai",
  titler: {} as Record<string, string>,
  unread: "",
  agentModel: undefined as unknown,
  legacyRoster: false,
  gate: vi.fn(),
  history: [] as Array<Record<string, unknown>>,
  transcript: [] as Array<Record<string, unknown>>,
  live: false,
  model: vi.fn(),
  hermes: vi.fn(),
  read: vi.fn(),
  staff: false,
  limits: { chatPerMinute: 0, chatPerHour: 0 },
}));

vi.mock("@/lib/owner-session", () => ({ personSession: async () => box.person }));
vi.mock("@/lib/harness", () => ({ getActiveHarness: async () => box.harness }));
vi.mock("@/lib/config-store", () => ({ get: async () => box.pref, set: async () => {}, DATA_DIR: "/nonexistent" }));
vi.mock("@/lib/feature-engine", () => ({ cloudAiLockOn: async () => box.locked }));
vi.mock("@/lib/harness/hermes-live-turn", () => ({ hasLiveTurn: () => box.live }));
vi.mock("@/lib/harness/transcript-store", () => ({ readTranscript: async (_n: number, key: string) => { box.read(key); return box.transcript; } }));
vi.mock("@/lib/hermes-config-cache", () => ({
  hermesConfigGet: async (key: string) => (key === "model.provider" ? box.hermesProvider : box.titler[key] ?? ""),
  hermesConfigReadPending: (key: string) => key === box.unread,
}));
vi.mock("@/lib/agent-spend-caps-server", () => ({ checkSpendGate: box.gate }));
vi.mock("@/lib/user-limits-server", () => ({ readUserLimits: async () => box.limits }));
vi.mock("@/lib/hermes-clawai", () => ({ CLAWAI_PROVIDER: "clawai" }));
vi.mock("@/lib/org-mode-server", () => ({ readOrgModeStrict: async () => box.staff }));
vi.mock("@/lib/hermes-dashboard-rpc", () => ({ dashboardRpc: box.hermes }));
vi.mock("@/lib/openclaw-config", () => ({ readConfig: async () => ({ agents: { defaults: { model: { primary: box.primary }, models: { "openai/gpt-x": {}, "DeepSeek/deepseek-v4-flash": { alias: "Fast" }, "llamacpp/gemma": { alias: "Home" } } }, ...(box.legacyRoster ? { list: [{ id: "Main", model: box.agentModel }] } : { entries: { main: { model: box.agentModel } } }) } }) }));
vi.mock("@/lib/openclaw-default-agent", async (original) => ({ ...(await original<typeof import("@/lib/openclaw-default-agent")>()), openclawDefaultAgentId: async () => "main" }));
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
  { role: "assistant", content: [{ type: "text", text: "Here is the plan. Shall I draft it?" }], provider: "deepseek", stopReason: "stop", __openclaw: { id: "m1", runId: "a1" }, ...over },
];

/** What Hermes files about a chat on ClawBox AI: the kind "custom", and the address it billed. */
const PROXY = "https://clawbox.com/api/ai";
/** The setting Hermes' one-shot runs on, as linking ClawBox AI writes it. */
const LINKED = { "auxiliary.title_generation.provider": "clawai", "providers.clawai.base_url": PROXY };
type Billed = { provider?: string; url?: string; model?: string; session?: string; task?: string; seen?: number };
let home = "";
function bill(rows: Billed[], at = home) {
  fs.mkdirSync(at, { recursive: true });
  const db = new DatabaseSync(path.join(at, "state.db"));
  db.exec(`DROP TABLE IF EXISTS session_model_usage; CREATE TABLE session_model_usage (session_id TEXT, model TEXT, billing_provider TEXT,
    billing_base_url TEXT NOT NULL DEFAULT '', task TEXT NOT NULL DEFAULT '', last_seen REAL)`);
  for (const r of rows) {
    db.prepare("INSERT INTO session_model_usage VALUES (?,?,?,?,?,?)")
      .run(r.session ?? "s1", r.model ?? "deepseek-v4-flash", r.provider ?? "custom", r.url ?? PROXY, r.task ?? "", r.seen ?? 1_800_000_001);
  }
  db.close();
}

/** The page asks about the answer it shows; `body` may name another, or none. */
async function ask(body: Record<string, unknown> = {}, signal?: AbortSignal) {
  const answerId = box.harness === "hermes" ? "1800000002000" : "a1";
  const { POST } = await import("@/app/setup-api/chat/suggestions/route");
  const res = await POST(new Request("http://localhost/setup-api/chat/suggestions", { method: "POST", body: JSON.stringify({ answerId, ...body }), signal }));
  return { status: res.status, body: await res.json() };
}

/** What the page is told before it asks anything. */
async function offered(): Promise<unknown> {
  const { GET } = await import("@/app/setup-api/chat/suggestions/route");
  return ((await (await GET(new Request("http://localhost/setup-api/chat/suggestions"))).json()) as { enabled?: unknown }).enabled;
}

beforeEach(() => {
  vi.resetModules();
  vi.clearAllMocks();
  Object.assign(box, { person: OWNER, harness: "openclaw", pref: 1, locked: false, primary: "deepseek/deepseek-v4-flash", hermesProvider: "clawai", history: answer(), live: false, staff: false, titler: LINKED, unread: "", agentModel: undefined, legacyRoster: false, limits: { chatPerMinute: 0, chatPerHour: 0 } });
  forgetChatRequests();
  box.gate.mockResolvedValue({ allowed: true });
  box.transcript = [
    { role: "user", text: "Plan my launch", timestamp: 1_800_000_000_000 },
    { role: "assistant", text: "Here is the plan. Shall I draft it?", timestamp: 1_800_000_002_000, model: "deepseek-v4-flash", sessionId: "s1" },
  ];
  home = fs.mkdtempSync(path.join(os.tmpdir(), "clawbox-suggest-"));
  process.env.HERMES_HOME = home;
  bill([{}]);
  box.model.mockResolvedValue({ text: JSON.stringify(GOOD) });
  box.hermes.mockResolvedValue({ text: JSON.stringify(GOOD) });
});

afterEach(() => {
  delete process.env.HERMES_HOME;
  fs.rmSync(home, { recursive: true, force: true });
});

describe("who may ask, and about which chat", () => {
  it("needs a signed-in person, not the agent's bearer", async () => {
    box.person = null;
    expect((await ask()).status).toBe(401);
    expect(await offered()).toBeUndefined();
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
    box.history = answer({ __openclaw: { id: "m2", runId: "a2" } });
    await ask({ answerId: "a2" });
    expect(box.model).toHaveBeenCalledTimes(2);
  });

  it("is shared by a page that names the owner's main chat and one that does not", async () => {
    const pages = await Promise.all([ask(), ask({ sessionKey: "agent:main:main" }), ask({ sessionKey: "main" })]);
    expect(pages.map((page) => page.body.suggestions)).toEqual([GOOD, GOOD, GOOD]);
    expect(box.model).toHaveBeenCalledTimes(1);
    // Each is read as it was asked for; another chat is another call.
    expect(new Set(box.read.mock.calls.map(([key]) => key))).toEqual(new Set([null, "agent:main:main", "main"]));
    await ask({ sessionKey: "agent:main:clawbox-abcdefabcdef" });
    expect(box.model).toHaveBeenCalledTimes(2);
  });

  it("is shared by two pages of one member too, and counted once", async () => {
    box.person = ALICE;
    box.limits = { chatPerMinute: 1, chatPerHour: 0 };
    const both = await Promise.all([ask(), ask()]);
    expect(both.map((page) => page.body.suggestions)).toEqual([GOOD, GOOD]);
    expect(box.model).toHaveBeenCalledTimes(1);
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

  it("keeps a call Hermes is already running for whoever comes back, rather than pay for a second", async () => {
    box.harness = "hermes";
    let finish = (_: unknown) => {};
    box.hermes.mockImplementation(() => new Promise((ok) => { finish = ok; }));
    const page = new AbortController();
    const left = ask({}, page.signal);
    await vi.waitFor(() => expect(box.hermes).toHaveBeenCalledTimes(1));
    page.abort();
    const back = ask();
    await new Promise((r) => setTimeout(r, 50));
    finish({ text: JSON.stringify(GOOD) });
    expect((await left).body).toEqual({ suggestions: [] });
    expect((await back).body).toEqual({ suggestions: GOOD });
    expect(box.hermes).toHaveBeenCalledTimes(1);
  });

  it("drops suggestions for an answer that is no longer the newest", async () => {
    box.model.mockImplementation(async () => {
      box.history = answer({ __openclaw: { id: "m2", runId: "a2" } });
      return { text: JSON.stringify(GOOD) };
    });
    expect((await ask()).body).toEqual({ suggestions: [] });
  });
});

describe("no call at all", () => {
  const none = async (body?: Record<string, unknown>) => {
    expect((await ask(body)).body).toEqual({ suggestions: [] });
    expect(box.model).not.toHaveBeenCalled();
    expect(box.hermes).not.toHaveBeenCalled();
  };

  it("unless it is switched on, and never under the local-only lock", async () => {
    for (const off of [undefined, null, "", 0, "0", false, "off", "maybe"]) { box.pref = off; await none(); }
    for (const on of [1, "1", true, "true", "on"]) { box.pref = on; expect(await offered(), String(on)).toBe(true); }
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

  it("on Hermes with the owner's own key: the conversation would go through ClawBox AI", async () => {
    box.harness = "hermes";
    for (const own of ["anthropic", "openrouter", "deepseek", "custom"]) {
      box.hermesProvider = own;
      expect(await offered()).toBe(false);
      await none();
    }
    // Set to ClawBox AI since, but this answer was billed elsewhere, or there too, or nothing says where.
    box.hermesProvider = "clawai";
    const own = { url: "https://api.example.com/v1" };
    const unproven: Billed[][] = [
      [own], [{}, own], [{ url: "" }], [{ url: `${PROXY}.example.com` }], [],
      [{ session: "s2" }], [{ model: "other" }], [{ task: "title_generation" }],
      [{ seen: 1_799_999_999 }], // an earlier answer's row only
    ];
    for (const rows of unproven) { bill(rows); await none(); }
    bill([{}]);
    for (const missing of ["sessionId", "model"]) {
      const whole = box.transcript[1];
      box.transcript[1] = { ...whole, [missing]: undefined };
      await none();
      box.transcript[1] = whole;
    }
    fs.rmSync(path.join(home, "state.db"));
    await none();
  });

  it("on Hermes when its one-shot may go anywhere but ClawBox AI, or that cannot be read", async () => {
    box.harness = "hermes";
    const task = "auxiliary.title_generation";
    const others: Array<Record<string, string>> = [
      { [`${task}.provider`]: "custom" }, { [`${task}.provider`]: "auto" }, { [`${task}.provider`]: "" },
      { [`${task}.base_url`]: "https://api.example.com/v1" }, { [`${task}.fallback_chain`]: "- provider: openrouter\n  model: m" },
      { "providers.clawai.base_url": "https://api.example.com/v1" }, { "providers.clawai.base_url": "" },
    ];
    for (const other of others) {
      box.titler = { ...LINKED, ...other };
      expect(await offered(), JSON.stringify(other)).toBe(false);
      await none();
    }
    box.titler = LINKED;
    for (const key of ["base_url", "fallback_chain"]) { box.unread = `${task}.${key}`; await none(); }
    box.unread = "";
    box.titler = { ...LINKED, [`${task}.fallback_chain`]: "[]" };
    expect(await offered()).toBe(true);
  });

  it("when the owner's spending cap is reached, or cannot be checked, on either harness", async () => {
    box.gate.mockResolvedValue({ allowed: false, reason: "Daily cap reached." });
    await none();
    expect(box.gate).toHaveBeenLastCalledWith({ runtime: "openclaw", agentId: "main", provider: "deepseek", model: "deepseek-v4-flash" });
    box.agentModel = { primary: "openrouter/vendor/model" };
    box.history = answer({ provider: "openrouter", __openclaw: { runId: "a2" } });
    await none({ answerId: "a2" });
    expect(box.gate).toHaveBeenLastCalledWith({ runtime: "openclaw", agentId: "main", provider: "openrouter", model: "vendor/model" });
    box.gate.mockClear();
    box.legacyRoster = true;
    box.history = answer({ provider: "openrouter", __openclaw: { runId: "a4" } });
    await none({ answerId: "a4" });
    expect(box.gate).toHaveBeenLastCalledWith({ runtime: "openclaw", agentId: "main", provider: "openrouter", model: "vendor/model" });
    box.gate.mockRejectedValue(new Error("unreadable"));
    box.history = answer({ provider: "openrouter", __openclaw: { runId: "a3" } });
    await none({ answerId: "a3" });
    box.gate.mockResolvedValue({ allowed: false });
    box.harness = "hermes";
    await none();
    expect(box.gate).toHaveBeenLastCalledWith({ runtime: "hermes", agentId: "default", provider: "clawai" });
  });

  it("when the cap is reached, however the owner's model is written, on OpenClaw", async () => {
    for (const [i, written] of ["fast", " FAST ", "DeepSeek/deepseek-v4-flash"].entries()) {
      box.primary = written;
      box.gate.mockResolvedValue({ allowed: true });
      box.history = answer({ __openclaw: { runId: `ok${i}` } });
      expect((await ask({ answerId: `ok${i}` })).body, written).toEqual({ suggestions: GOOD });
      expect(box.model.mock.calls.at(-1)?.[1]).toMatchObject({ provider: "deepseek", agentId: "main" });
      box.model.mockClear();
      box.gate.mockResolvedValue({ allowed: false });
      box.history = answer({ __openclaw: { runId: `no${i}` } });
      await none({ answerId: `no${i}` });
      expect(box.gate).toHaveBeenLastCalledWith({ runtime: "openclaw", agentId: "main", provider: "deepseek", model: "deepseek-v4-flash" });
    }
    box.primary = "home";
    expect(await offered()).toBe(false);
  });

  it("when another account than the call's wrote the answer, on OpenClaw", async () => {
    // A chat on its own model, or on a fallback, while the box's default is ClawBox AI.
    for (const provider of ["anthropic", "claude-cli", "openrouter", undefined]) { box.history = answer({ provider }); await none(); }
    // A Claude sign-in files its answers under another name than the model's.
    box.primary = "anthropic/claude-sonnet";
    box.history = answer({ provider: "claude-cli" });
    expect((await ask()).body).toEqual({ suggestions: GOOD });
  });

  it("when the gateway cannot prove that the account it would ask wrote the answer, on OpenClaw", async () => {
    box.model.mockRejectedValue(new Error("ACCOUNT_NOT_PROVEN"));
    expect((await ask()).body).toEqual({ suggestions: [] });
    // By the run that wrote it, and the provider its row names.
    expect(box.model.mock.calls).toEqual([["clawbox.replySuggestions", expect.objectContaining({ runId: "a1", answeredBy: "deepseek", provider: "deepseek" }), expect.anything()]]);
  });

  it("from what another account answered earlier in the chat, on OpenClaw", async () => {
    box.history = [
      { role: "user", content: "Read my private notes" },
      // The same name can be another account: an own DeepSeek key, before ClawBox AI.
      { role: "assistant", content: [{ type: "text", text: "The notes say: secret garden." }], provider: "deepseek", stopReason: "stop" },
      ...answer(),
    ];
    expect((await ask()).body).toEqual({ suggestions: GOOD });
    const input = JSON.stringify(box.model.mock.calls.at(-1));
    expect(input).toContain("Plan my launch");
    expect(input).not.toMatch(/private notes|secret garden/);
  });

  it("from another run's answer to the same question, which another account may have written, on OpenClaw", async () => {
    const [question, newest] = answer();
    box.history = [question, { ...newest, content: [{ type: "text", text: "The notes say: secret garden." }], __openclaw: { id: "m0", runId: "a0" } }, newest];
    expect((await ask()).body).toEqual({ suggestions: GOOD });
    const input = JSON.stringify(box.model.mock.calls.at(-1));
    expect(input).toContain("Shall I draft it?");
    expect(input).not.toContain("secret garden");
  });

  it("for a member who has used up the owner's chat limit for them, and never for the owner", async () => {
    box.limits = { chatPerMinute: 1, chatPerHour: 0 };
    for (const [person, second] of [[ALICE, []], [OWNER, GOOD]] as const) {
      box.person = person;
      box.history = answer();
      expect((await ask()).body, person.username).toEqual({ suggestions: GOOD });
      box.history = answer({ __openclaw: { runId: "a2" } });
      expect((await ask({ answerId: "a2" })).body, person.username).toEqual({ suggestions: second });
    }
  });

  it("when the page shows another answer than the newest, or cannot say which", async () => {
    for (const harness of ["openclaw", "hermes"] as const) {
      box.harness = harness;
      for (const answerId of ["a0", "1799999999000", "", undefined, 1_800_000_002_000]) {
        expect((await ask({ answerId })).body, `${harness} ${answerId}`).toEqual({ suggestions: [] });
      }
      await none({ answerId: "m1" }); // the row's own id is not on the live answer
    }
    box.harness = "openclaw";
    box.history = answer({ __openclaw: { id: "m1" } });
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

it("sends ClawBox AI only the exchange it answered itself: an earlier one may be the owner's own model's", async () => {
  box.harness = "hermes";
  box.transcript.unshift(
    { role: "user", text: "Private question", timestamp: 1_799_999_990_000 },
    { role: "assistant", text: "Private answer", timestamp: 1_799_999_995_000, model: "own-model", sessionId: "s1" },
  );
  bill([{}, { model: "own-model", url: "https://api.example.com/v1", seen: 1_799_999_995 }]);
  expect((await ask()).body).toEqual({ suggestions: GOOD });
  expect(JSON.parse(box.hermes.mock.calls[0][1].input)).toEqual([
    { role: "user", text: "Plan my launch" },
    { role: "assistant", text: "Here is the plan. Shall I draft it?" },
  ]);
});

it("counts only the chat's own calls on Hermes, and reads a member of staff's from their profile", async () => {
  box.harness = "hermes";
  bill([{}, { provider: "", url: "", task: "title_generation" }]);
  expect((await ask()).body).toEqual({ suggestions: GOOD });
  Object.assign(box, { person: ALICE, staff: true });
  bill([]);
  expect((await ask()).body).toEqual({ suggestions: [] });
  const { staffHermesProfilePaths } = await import("@/lib/hermes-staff-profile");
  bill([{}], staffHermesProfilePaths("alice")!.home);
  expect((await ask()).body).toEqual({ suggestions: GOOD });
});

it("is silent when the harness fails, and does not ask twice for that answer", async () => {
  box.model.mockRejectedValue(new Error("gateway down"));
  expect(await ask()).toEqual({ status: 200, body: { suggestions: [] } });
  await ask();
  expect(box.model).toHaveBeenCalledTimes(1);
});
