/** The gateway method behind the chat's suggested replies (TASK-3847), as the core would load it. */
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { testEnv } from "@/tests/helpers/env";

// Starts a real process (bash / python3): see test-timeout-hygiene.test.ts.
vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });
import plugin from "../../../scripts/openclaw-plugins/clawbox-reply-suggestions/index.mjs";
import manifest from "../../../scripts/openclaw-plugins/clawbox-reply-suggestions/openclaw.plugin.json";
import { SUGGESTION_INSTRUCTIONS } from "@/lib/reply-suggestions";

type Body = Record<string, unknown>;
const EFFORTS = ["none", "minimal", "low", "medium", "high", "xhigh", "ultra", "max"];
/** The service behind ClawBox AI, as it answered on a box: 422 to an effort it does not know, thinking on unless told otherwise. */
const service = vi.fn((body: Body) => {
  if (body.reasoning_effort !== undefined && !EFFORTS.includes(String(body.reasoning_effort))) return { stopReason: "error", errorMessage: "422 unknown variant `off`", content: [] };
  const off = body.reasoning_effort === "none" || (body.thinking as { type?: string } | undefined)?.type === "disabled";
  return { stopReason: "stop", content: [...(off ? [] : [{ type: "thinking", thinking: "hm" }]), { type: "text", text: off ? "[]" : "" }], usage: { input: 5, output: 1 } };
});
type Auth = { apiKey: string };
type Call = { cfg: unknown; context: unknown; auth: Auth; options: { maxTokens: number; signal: AbortSignal; reasoning?: string; onPayload?: (body: Body) => void } };
const sdk = vi.hoisted(() => ({ provider: "openai", prepare: vi.fn(), afterPrepare: vi.fn(), readStore: vi.fn(), fail: null as Error | null, signal: undefined as AbortSignal | undefined }));
/** The accounts of the box: the key in the config, and those in the core's store of sign-ins and keys. */
const accounts = vi.hoisted(() => ({ config: "" as string | undefined, store: {} as Record<string, string> }));
/** How the core holds a key that is kept by reference, when asked to, and always in a prepared call. */
const held = vi.hoisted(() => (key: string) => `held(${key})`);
vi.mock("openclaw/plugin-sdk/agent-runtime", () => ({
  resolveDefaultAgentId: () => { throw Object.assign(new Error("several agents"), { code: "AGENT_SELECTION_REQUIRED" }); },
  resolveDefaultModelForAgent: () => ({ provider: sdk.provider, model: "m" }),
  resolveAgentDir: (_cfg: unknown, agentId: string) => `/agents/${agentId}`,
  ensureAuthProfileStoreAsync: async () => { await sdk.readStore(); return { ...accounts.store }; },
  listProfilesForProvider: (store: Record<string, string>) => Object.keys(store),
  resolveApiKeyForProvider: async ({ store, profileId, secretSentinels }: { store: Record<string, string>; profileId?: string; secretSentinels?: boolean }) => {
    const apiKey = profileId ? store[profileId] : accounts.config;
    if (!apiKey) throw Object.assign(new Error("none"), { code: "missing-provider-auth" });
    return { apiKey: secretSentinels ? held(apiKey) : apiKey };
  },
}));
const completion = vi.hoisted(() => vi.fn());
vi.mock("openclaw/plugin-sdk/simple-completion-runtime", () => ({
  prepareSimpleCompletionModelForAgent: async (o: unknown) => {
    await sdk.prepare(o);
    const auth = { apiKey: held(Object.values(accounts.store)[0] ?? accounts.config) };
    await sdk.afterPrepare();
    return { model: { id: "m" }, auth };
  },
  completeWithPreparedSimpleCompletionModel: async (call: Call) => {
    completion(call);
    sdk.signal = call.options.signal;
    const body: Body = { max_completion_tokens: call.options.maxTokens };
    call.options.onPayload?.(body);
    const answer = sdk.provider === "deepseek" ? service(body) : { stopReason: "stop", content: [{ type: "text", text: "[]" }] };
    if (sdk.fail) throw sdk.fail;
    return answer;
  },
}));
const A = "sk-own-key-of-account-a", B = "claw_token-of-account-b";
/** `llm.complete` picks an account by itself, and another one when that is at its limit: never for this call. */
const llm = vi.fn();
let cfg: Body = {};
let levels: Array<{ id: string }> = [];
let pinned: string | undefined;
/** What the lookup of a chat's session waits for. */
let lookup: Promise<void> | undefined;
/** The plugin knows a run by its id for as long as it lives: no two tests share one. */
let run = 0;
const newRun = () => `run-${++run}`;
/** The box's own store, which has the owner's switch. */
const root = mkdtempSync(path.join(tmpdir(), "clawbox-suggestions-root-"));
mkdirSync(path.join(root, "data"));
const store = (content: string) => writeFileSync(path.join(root, "data", "config.json"), content);
const setSwitch = (value: unknown) => store(JSON.stringify({ "pref:ui_chat_suggestions": value }));
afterAll(() => { vi.unstubAllEnvs(); rmSync(root, { recursive: true, force: true }); });
beforeEach(() => {
  vi.clearAllMocks();
  vi.stubEnv("CLAWBOX_ROOT", root);
  setSwitch(1);
  cfg = {};
  levels = [{ id: "off" }, { id: "low" }];
  pinned = undefined;
  lookup = undefined;
  Object.assign(sdk, { provider: "openai", fail: null });
  Object.assign(accounts, { config: A, store: {} });
});
afterEach(() => expect(llm).not.toHaveBeenCalled());

/** The plugin as a gateway runs it: `turn` is one answer of a chat, and an ask that names no run is about one just written. */
function load() {
  const methods = new Map<string, (o: Record<string, unknown>) => Promise<void>>();
  const hooks = new Map<string, (event: unknown, ctx: unknown) => unknown>();
  plugin.register({
    registerGatewayMethod: (name: string, handler: never) => methods.set(name, handler),
    on: (name: string, handler: never) => hooks.set(name, handler),
    runtime: {
      llm: { complete: llm },
      config: { current: () => cfg },
      agent: { resolveThinkingPolicy: () => ({ levels }), session: { getSessionEntryAsync: async () => { await lookup; return { authProfileOverride: pinned }; } } },
    },
  } as never);
  const dispatch = async (runId: string, agentId = "main") => hooks.get("reply_dispatch")?.({ runId, sessionKey: `agent:${agentId}:main` }, { cfg });
  const modelCall = (runId: string, agentId = "main", outcome = "completed") => hooks.get("model_call_ended")?.({ runId, outcome }, { runId, agentId, sessionKey: `agent:${agentId}:main` });
  const turn = async (agentId?: string) => {
    const runId = newRun();
    await dispatch(runId, agentId);
    modelCall(runId, agentId);
    return runId;
  };
  const ask = async (params: Body | undefined, client?: unknown) => {
    const respond = vi.fn();
    const named = params && !("runId" in params) ? { ...params, runId: await turn(params.agentId as string) } : params;
    await methods.get("clawbox.replySuggestions")!({ params: named, respond, client });
    return respond.mock.calls[0];
  };
  return Object.assign(ask, { turn, dispatch, modelCall });
}
const params = { instructions: SUGGESTION_INSTRUCTIONS, input: "[]", agentId: "main", timeoutMs: 8_000, get provider() { return sdk.provider; }, get answeredBy() { return sdk.provider; } };
const refused = (message: string) => [false, undefined, { code: "UNAVAILABLE", message }];

describe("clawbox-reply-suggestions", () => {
  it("answers the box's own connection only: an ordinary operator does not pass its switch, lock and cap by", () => {
    const register = vi.fn();
    plugin.register({ registerGatewayMethod: register, on: vi.fn() } as never);
    expect(register).toHaveBeenCalledWith("clawbox.replySuggestions", expect.any(Function), { scope: "operator.admin" });
  });

  it("registers under its manifest's id and makes one isolated call that dies with its caller", async () => {
    expect(plugin.id).toBe(manifest.id);
    const caller = new AbortController();
    expect((await load()(params, { connectionSignal: caller.signal }))[0]).toBe(true);
    expect(completion).toHaveBeenCalledTimes(1);
    expect(completion.mock.calls[0][0]).toMatchObject({ context: { systemPrompt: SUGGESTION_INSTRUCTIONS, messages: [{ role: "user", content: "[]" }] } });
    expect(completion.mock.calls[0][0].context).not.toHaveProperty("tools");
    caller.abort();
    expect(sdk.signal?.aborted).toBe(true);
  });

  it("asks without the thinking level only when the model cannot switch it off, and says no detail of a failure", async () => {
    const ask = load();
    expect((await ask(params))[0]).toBe(true);
    levels = [{ id: "low" }];
    expect((await ask(params))[0]).toBe(true);
    expect(completion.mock.calls.map(([call]) => call.options.reasoning)).toEqual(["off", undefined]);
    sdk.fail = new Error("secret detail");
    expect(await ask(params)).toEqual(refused("LLM_COMPLETION_FAILED"));
    expect(completion).toHaveBeenCalledTimes(3);
  });

  it("answers on ClawBox AI, with its thinking off, in one call per ask and one preparation per config", async () => {
    sdk.provider = "deepseek";
    const ask = load();
    expect((await ask(params)).slice(0, 2)).toEqual([true, expect.objectContaining({ text: "[]", usage: { input: 5, output: 1 } })]);
    expect((await ask(params))[0]).toBe(true);
    expect(service.mock.calls).toEqual(Array(2).fill([{ max_completion_tokens: 1_000, thinking: { type: "disabled" } }]));
    expect(sdk.prepare).toHaveBeenCalledTimes(1);
    expect(sdk.prepare).toHaveBeenCalledWith({ cfg, agentId: "main" });
    cfg = {};
    await ask(params);
    expect(sdk.prepare).toHaveBeenCalledTimes(2);
  });

  it("cancels the call on ClawBox AI with its caller", async () => {
    sdk.provider = "deepseek";
    const caller = new AbortController();
    await load()(params, { connectionSignal: caller.signal });
    expect(sdk.signal?.aborted).toBe(false);
    caller.abort();
    expect(sdk.signal?.aborted).toBe(true);
  });

  it.each(["the deadline", "its caller"])("ends with %s while the model is still being prepared, and the next call prepares its own", async (by) => {
    sdk.provider = "deepseek";
    sdk.prepare.mockReturnValueOnce(new Promise(() => {}));
    const ask = load();
    const caller = new AbortController();
    if (by === "its caller") setTimeout(() => caller.abort(), 20);
    expect(await ask({ ...params, timeoutMs: 1_000 }, { connectionSignal: caller.signal })).toEqual([false, undefined, { code: "UNAVAILABLE", message: "LLM_COMPLETION_FAILED" }]);
    expect(service).not.toHaveBeenCalled();
    expect((await ask(params))[0]).toBe(true);
    expect((await ask(params))[0]).toBe(true);
    expect(sdk.prepare).toHaveBeenCalledTimes(2);
  });

  it.each([["off", 0], ["never set", undefined]])("reads no account for a message while the owner's switch is %s", async (_what, value) => {
    setSwitch(value);
    const ask = load();
    const runId = await ask.turn();
    store("not json");
    await ask.turn();
    expect(sdk.readStore).not.toHaveBeenCalled();
    setSwitch("on");
    // Written while it was off: whose it is was not noted.
    expect(await ask({ ...params, runId })).toEqual(refused("ACCOUNT_NOT_PROVEN"));
    expect((await ask(params))[0]).toBe(true);
  });

  it("reads no account for an answer once the switch is off, and keeps no mark of it", async () => {
    const ask = load();
    const runId = newRun();
    await ask.dispatch(runId);
    setSwitch(0);
    sdk.readStore.mockClear();
    ask.modelCall(runId);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(sdk.readStore).not.toHaveBeenCalled();
    setSwitch(1);
    ask.modelCall(runId);
    expect(await ask({ ...params, runId })).toEqual(refused("ACCOUNT_NOT_PROVEN"));
    expect(completion).not.toHaveBeenCalled();
  });

  it("calls no model when the checks used up the time, or the caller hung up during them", async () => {
    const ask = load();
    const runId = await ask.turn();
    let through = false;
    sdk.readStore.mockImplementationOnce(() => new Promise((resolve) => setTimeout(() => { through = true; resolve(undefined); }, 1_900)));
    expect((await ask({ ...params, runId, timeoutMs: 1_000 }))[0]).toBe(false);
    // Refused at the deadline, not when the check is through.
    expect(through).toBe(false);
    const caller = new AbortController();
    sdk.readStore.mockImplementationOnce(async () => caller.abort());
    expect((await ask({ ...params, runId }, { connectionSignal: caller.signal }))[0]).toBe(false);
    expect(sdk.prepare).not.toHaveBeenCalled();
    expect(completion).not.toHaveBeenCalled();
    expect((await ask({ ...params, runId }))[0]).toBe(true);
  });

  it("prepares each agent's own model", async () => {
    sdk.provider = "deepseek";
    const ask = load();
    for (const agentId of ["main", "support"]) expect((await ask({ ...params, agentId }))[0]).toBe(true);
    expect(sdk.prepare).toHaveBeenLastCalledWith({ cfg, agentId: "support" });
  });

  it("does not ask ClawBox AI again when the call failed", async () => {
    Object.assign(sdk, { provider: "deepseek", fail: new Error("500") });
    expect(await load()(params)).toEqual([false, undefined, { code: "UNAVAILABLE", message: "LLM_COMPLETION_FAILED" }]);
    expect(service).toHaveBeenCalledTimes(1);
  });

  it("refuses, without a call, when the agent's model is on another provider than the box approved", async () => {
    for (const provider of ["deepseek", undefined]) expect(await load()({ ...params, provider })).toEqual([false, undefined, { code: "UNAVAILABLE", message: "PROVIDER_NOT_APPROVED" }]);
    sdk.provider = "deepseek";
    expect((await load()({ ...params, provider: "openai" }))[0]).toBe(false);
    expect(completion).not.toHaveBeenCalled();
  });

  it("refuses an empty or oversized request without a call", async () => {
    for (const bad of [undefined, {}, { ...params, input: "" }, { ...params, agentId: "" }, { ...params, input: "x".repeat(24_001) }]) expect((await load()(bad))[0]).toBe(false);
    expect(completion).not.toHaveBeenCalled();
  });

  it("is installed with the core's grant to name the agent, which it needs with a role beside it", () => {
    const src = readFileSync("scripts/gateway-pre-start.sh", "utf-8");
    const section = (from: string, to: string) => src.slice(src.indexOf(from), src.indexOf(to, src.indexOf(from)));
    const home = mkdtempSync(path.join(tmpdir(), "clawbox-suggestions-"));
    try {
      writeFileSync(path.join(home, "openclaw.json"), "{}");
      const program = ["set -euo pipefail", `CLAWBOX_ROOT=${JSON.stringify(process.cwd())}`, `OPENCLAW_HOME_DIR=${JSON.stringify(home)}`, 'OPENCLAW_CONFIG="$OPENCLAW_HOME_DIR/openclaw.json"',
        section("# ── Installing a ClawBox hook plugin into ~/.openclaw/extensions ", "# ── The protected-path deny hook "),
        section("# ── The model call behind the chat's suggested replies ", "# ── What a backup can leave out ")].join("\n");
      const boot = spawnSync("bash", ["-c", program], { encoding: "utf-8", env: testEnv({ PATH: process.env.PATH ?? "/usr/bin:/bin" }), timeout: 60_000 });
      expect([boot.status, boot.stderr]).toEqual([0, ""]);
      expect(JSON.parse(readFileSync(path.join(home, "openclaw.json"), "utf-8")).plugins.entries).toEqual({ [plugin.id]: { enabled: true, llm: { allowAgentIdOverride: true } } });
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});

/** The same provider name throughout: ClawBox AI and an own DeepSeek key are both "deepseek". */
describe.each(["deepseek", "openai"])("whose answer it is, on %s", (provider) => {
  beforeEach(() => { sdk.provider = provider; });
  const none = refused("ACCOUNT_NOT_PROVEN");
  /** Every place an account can change in, without its provider's name changing. */
  const switches: Array<[string, () => void, () => void]> = [
    ["the config's key", () => { cfg = {}; accounts.config = B; }, () => { cfg = {}; accounts.config = A; }],
    ["the stored key or sign-in", () => { accounts.store = { [`${provider}:default`]: B }; accounts.config = undefined; }, () => { accounts.store = { [`${provider}:default`]: A }; }],
    ["the address", () => { cfg = { models: { providers: { [provider]: { baseUrl: "https://b.example/v1" } } } }; }, () => { cfg = {}; }],
  ];

  it("is asked about on the account that wrote it", async () => {
    const ask = load();
    const runId = await ask.turn();
    expect((await ask({ ...params, runId })).slice(0, 2)).toEqual([true, expect.objectContaining({ text: "[]" })]);
    expect(completion.mock.calls.map(([call]) => call.auth)).toEqual([{ apiKey: held(A) }]);
    // The same key in the config and in the store, as ClawBox saves it, is one account.
    accounts.store = { [`${provider}:default`]: A };
    expect((await ask(params))[0]).toBe(true);
  });

  it.each(switches)("an answer of account A gets none and no model is called once %s is account B's", async (_what, toB) => {
    const ask = load();
    const runId = await ask.turn();
    toB();
    expect(await ask({ ...params, runId })).toEqual(none);
    expect(sdk.prepare).not.toHaveBeenCalled();
    expect(completion).not.toHaveBeenCalled();
  });

  it.each(switches)("an answer of account B gets none and no model is called after %s is account A's again", async (_what, toB, toA) => {
    toB();
    const ask = load();
    const runId = await ask.turn();
    toA();
    expect(await ask({ ...params, runId })).toEqual(none);
    expect(completion).not.toHaveBeenCalled();
  });

  it("an answer whose account is not known gets none and no model is called", async () => {
    const ask = load();
    // Older than the gateway's start, or no run named at all.
    for (const runId of ["before-the-restart", "", undefined]) expect(await ask({ ...params, runId })).toEqual(none);
    // Begun before the plugin saw it, or written by a sign-in's own program.
    const [noStart, noModelCall, otherProgramLast] = [newRun(), newRun(), newRun()];
    ask.modelCall(noStart);
    await ask.dispatch(noModelCall);
    await ask.dispatch(otherProgramLast);
    ask.modelCall(otherProgramLast, "main", "error");
    for (const runId of [noStart, noModelCall, otherProgramLast]) expect(await ask({ ...params, runId })).toEqual(none);
    expect(await ask({ ...params, answeredBy: "claude-cli" })).toEqual(none);
    expect(completion).not.toHaveBeenCalled();
  });

  const keySwitches = switches.slice(0, 2);
  it.each(keySwitches)("the conversation does not go to account B when %s changes between the check and the call", async (_what, toB) => {
    const ask = load();
    const runId = await ask.turn();
    sdk.prepare.mockImplementationOnce(async () => toB());
    expect(await ask({ ...params, runId })).toEqual(none);
    expect(completion).not.toHaveBeenCalled();
  });

  it.each(keySwitches)("nothing is sent with account B's prepared credential when %s is account A's again before the check", async (_what, toB, toA) => {
    const ask = load();
    const runId = await ask.turn();
    sdk.prepare.mockImplementationOnce(async () => toB());
    sdk.afterPrepare.mockImplementationOnce(async () => toA());
    expect(await ask({ ...params, runId })).toEqual(none);
    expect(completion).not.toHaveBeenCalled();
    // That credential is not kept: the next ask prepares account A's.
    expect((await ask({ ...params, runId }))[0]).toBe(true);
    expect(completion.mock.calls.map(([call]) => call.auth)).toEqual([{ apiKey: held(A) }]);
  });

  it("the conversation stays at account A's address when the address changes between the check and the call", async () => {
    const ask = load();
    const runId = await ask.turn();
    const ofA = cfg;
    sdk.prepare.mockImplementationOnce(async () => switches[2][1]());
    expect((await ask({ ...params, runId }))[0]).toBe(true);
    expect(cfg).not.toBe(ofA);
    expect(sdk.prepare.mock.calls[0][0].cfg).toBe(ofA);
    expect(completion.mock.calls.map(([call]) => call.cfg)).toEqual([ofA]);
  });

  describe.each(["B", "A"])("an answer written while the account was the other one, asked about on %s", (asked) => {
    it.each(switches)("gets none and no model is called when %s changes back while the session is looked up", async (_what, toB, toA) => {
      const [toAsked, toWriter] = asked === "B" ? [toB, toA] : [toA, toB];
      toAsked();
      const ask = load();
      const runId = newRun();
      await ask.dispatch(runId);
      toWriter();
      let found = () => {};
      lookup = new Promise((resolve) => { found = resolve; });
      ask.modelCall(runId);
      await new Promise((resolve) => setTimeout(resolve, 0));
      toAsked();
      found();
      expect(await ask({ ...params, runId })).toEqual(none);
      expect(completion).not.toHaveBeenCalled();
    });
  });

  it("an answer gets none when the account changed while it was written, also when it changed back", async () => {
    const ask = load();
    const runId = newRun();
    await ask.dispatch(runId);
    accounts.config = B;
    ask.modelCall(runId);
    await new Promise((resolve) => setTimeout(resolve, 0));
    accounts.config = A;
    ask.modelCall(runId);
    expect(await ask({ ...params, runId })).toEqual(none);
    expect(completion).not.toHaveBeenCalled();
  });

  it("an answer gets none when the provider has two accounts, or the chat is pinned to one the agent does not list", async () => {
    accounts.store = { [`${provider}:default`]: B };
    expect(await load()(params)).toEqual(none);
    accounts.store = {};
    pinned = "a-person's-own";
    expect(await load()(params)).toEqual(none);
    expect(completion).not.toHaveBeenCalled();
  });

  it("keeps the marks of the newest runs only, and shows none of them, nor a key", async () => {
    const said = (["log", "info", "warn", "error", "debug"] as const).map((level) => vi.spyOn(console, level).mockImplementation(() => {}));
    const ask = load();
    const old = await ask.turn();
    const answers = [await ask({ ...params, runId: old })];
    for (let i = 0; i < 200; i++) await ask.turn();
    answers.push(await ask({ ...params, runId: old }));
    expect(answers.map(([ok]) => ok)).toEqual([true, false]);
    expect(JSON.stringify(answers)).not.toMatch(new RegExp(`${A}|[0-9a-f]{64}`));
    for (const log of said) { expect(log).not.toHaveBeenCalled(); log.mockRestore(); }
  });
});
