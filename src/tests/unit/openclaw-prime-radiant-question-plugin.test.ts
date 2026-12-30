/**
 * The OpenClaw plugin that carries Prime Radiant's one question for a person
 * (`clawbox-prime-radiant-question`): only in a turn a person started, at the
 * desktop, in a chat of their own; as system context, so it is never read as
 * their words; and nothing at all when the box has none or does not answer.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import plugin from "../../../scripts/openclaw-plugins/clawbox-prime-radiant-question/index.mjs";
import { askBox, personsTurn, promptContext } from "../../../scripts/openclaw-plugins/clawbox-prime-radiant-question/person-question.mjs";
import { buildBatchMessage } from "@/lib/prime-radiant/assistant-batch";
import { openclawUserMainKey, userTabKeyFor } from "@/lib/chat-scope";

const said = { currentUserMessage: "What is on for today?", currentUserMessageId: "msg-1" };
const desktop = { trigger: "user", channel: "webchat", messageProvider: "webchat", sessionKey: "agent:main:main", runId: "run-1", modelProviderId: "clawai" };
const BOB = openclawUserMainKey("agent:main:main", "bob");
const ENV = { CLAWBOX_MCP_TOKEN: "test-bearer-0123456789", CLAWBOX_API_BASE: "http://127.0.0.1:3999" } as unknown as NodeJS.ProcessEnv;

afterEach(() => vi.unstubAllGlobals());

describe("which turns may carry a question", () => {
  it.each([
    ["the owner's main chat", {}],
    ["an owner's tab", { sessionKey: "agent:main:clawbox-m1abc" }],
    ["a ClawBox user's main chat", { sessionKey: BOB }],
    ["a ClawBox user's tab", { sessionKey: userTabKeyFor(BOB, "0123456789ab") }],
    ["a turn the core calls an outside person's", { inputProvenance: { kind: "external_user" } }],
    ["a core that names the provider alone", { channel: undefined }],
  ])("%s", (_what, extra) => {
    const ctx = { ...desktop, ...extra };
    expect(personsTurn(said, ctx)).toEqual({ sessionKey: ctx.sessionKey, turn: "msg-1" });
  });

  it.each([
    ["a cron run", { trigger: "cron", sessionKey: "agent:main:cron:daily" }],
    ["a cron run in the main session", { trigger: "cron" }],
    ["a heartbeat", { trigger: "heartbeat" }],
    ["a turn with no trigger", { trigger: undefined }],
    ["a Telegram direct message in the main session", { channel: "telegram", messageProvider: "telegram" }],
    ["a channel the two names disagree on", { messageProvider: "telegram" }],
    ["a channel nobody names", { channel: undefined, messageProvider: undefined }],
    ["a group", { channel: "telegram", sessionKey: "agent:main:telegram:group:-1001" }],
    ["a group key, whatever the channel says", { sessionKey: "agent:main:telegram:group:-1001" }],
    ["a subagent", { sessionKey: "agent:main:subagent:abc" }],
    ["the night's own session", { sessionKey: "agent:main:prime-radiant" }],
    ["another session's message", { inputProvenance: { kind: "inter_session" } }],
    ["a system message", { inputProvenance: { kind: "internal_system" } }],
    ["the on-device model's lean turn", { modelProviderId: "llamacpp" }],
    ["no session key", { sessionKey: undefined }],
  ])("never %s", (_what, extra) => {
    expect(personsTurn(said, { ...desktop, ...extra })).toBeNull();
  });

  it("never the box's own notices, a command or an empty message", () => {
    for (const currentUserMessage of [
      "[Coding run run-abc] finished: completed.",
      "[Coding team team-abc · worker run-abc] Which port?",
      buildBatchMessage(["rev-0123456789ab"]),
      "/status",
      "  ",
      undefined,
    ]) {
      expect(personsTurn({ ...said, currentUserMessage }, desktop)).toBeNull();
    }
    expect(personsTurn(undefined, undefined)).toBeNull();
  });

  it("names the turn by the message's own id, else by the run's", () => {
    expect(personsTurn({ currentUserMessage: "hi" }, desktop)?.turn).toBe("run-1");
    expect(personsTurn({ currentUserMessage: "hi" }, { ...desktop, runId: undefined })).toBeNull();
  });
});

describe("the context", () => {
  it("is the box's words as system context, for the session and turn it was asked about", async () => {
    const ask = vi.fn(async () => "One question");
    expect(await promptContext(said, desktop, ask)).toEqual({ appendSystemContext: "One question" });
    expect(ask).toHaveBeenCalledWith({ sessionKey: "agent:main:main", turn: "msg-1" });
  });

  it("is nothing when the box has no question, and the box is not asked about another turn", async () => {
    for (const none of [null, "", 7, "x".repeat(6_001)]) expect(await promptContext(said, desktop, async () => none)).toBeUndefined();
    const ask = vi.fn();
    expect(await promptContext(said, { ...desktop, channel: "telegram" }, ask)).toBeUndefined();
    expect(ask).not.toHaveBeenCalled();
  });

  it("asks the box with the assistant's bearer and none of the message", async () => {
    const fetchMock = vi.fn(async (_url: string, _init: RequestInit) => Response.json({ context: "One question" }));
    vi.stubGlobal("fetch", fetchMock);
    expect(await askBox({ sessionKey: "agent:main:main", turn: "msg-1" }, ENV)).toBe("One question");
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe("http://127.0.0.1:3999/setup-api/prime-radiant/person-question");
    expect(init.headers).toMatchObject({ Authorization: `Bearer ${ENV.CLAWBOX_MCP_TOKEN}` });
    expect(JSON.parse(init.body as string)).toEqual({ sessionKey: "agent:main:main", turn: "msg-1" });
    fetchMock.mockResolvedValue(new Response("no", { status: 403 }));
    expect(await askBox({ sessionKey: "agent:main:main", turn: "msg-1" }, ENV)).toBeNull();
  });

  it("registers one prompt hook that costs a turn its question, never the turn", async () => {
    const hooks = new Map<string, (event: unknown, ctx: unknown) => Promise<unknown>>();
    plugin.register({ on: (name: string, fn: (event: unknown, ctx: unknown) => Promise<unknown>) => hooks.set(name, fn) });
    expect([...hooks.keys()]).toEqual(["before_prompt_build"]);
    vi.stubEnv("CLAWBOX_MCP_TOKEN", ENV.CLAWBOX_MCP_TOKEN);
    vi.stubEnv("CLAWBOX_API_BASE", ENV.CLAWBOX_API_BASE);
    vi.stubGlobal("fetch", vi.fn(async () => { throw new Error("no box"); }));
    await expect(hooks.get("before_prompt_build")?.(said, desktop)).resolves.toBeUndefined();
    vi.unstubAllEnvs();
  });
});
