/**
 * The OpenClaw plugin that carries Prime Radiant's one question for a person
 * (`clawbox-prime-radiant-question`): only in a turn a person started, at the
 * desktop, in a chat of their own; as system context, so it is never read as
 * their words; and nothing at all when the box has none or does not answer.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import plugin from "../../../scripts/openclaw-plugins/clawbox-prime-radiant-question/index.mjs";
import { answered, askBox, personsTurn, promptContext, tellBox, turnEnded } from "../../../scripts/openclaw-plugins/clawbox-prime-radiant-question/person-question.mjs";
import { buildBatchMessage } from "@/lib/prime-radiant/assistant-batch";
import { DESKTOP_OWN_TURN, openclawUserMainKey, userTabKeyFor } from "@/lib/chat-scope";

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

  it("never a turn the desktop sends by itself, named by the message's id or by the run's", () => {
    expect(personsTurn({ ...said, currentUserMessage: "hi", currentUserMessageId: `${DESKTOP_OWN_TURN}0123:user` }, desktop)).toBeNull();
    expect(personsTurn({ currentUserMessage: "hi" }, { ...desktop, runId: `${DESKTOP_OWN_TURN}0123` })).toBeNull();
    expect(personsTurn({ ...said, currentUserMessage: "hi" }, desktop)).not.toBeNull();
  });

  it("reads the prompt in the core's ordinary turn, which names no message", () => {
    const ordinary = (prompt: string, extra = {}) => personsTurn({ prompt, messages: [] }, { ...desktop, ...extra });
    expect(ordinary("What is on for today?")).toEqual({ sessionKey: "agent:main:main", turn: "run-1" });
    expect(ordinary("[Coding run run-abc] finished: completed.")).toBeNull();
    expect(ordinary(`Some context first.\n\n${buildBatchMessage(["rev-0123456789ab"])}`)).toBeNull();
    expect(ordinary("/status")).toBeNull();
    expect(ordinary("hi", { runId: `${DESKTOP_OWN_TURN}0123` })).toBeNull();
    // An empty message of the person's own (a picture alone) is not made up from the prompt.
    expect(personsTurn({ prompt: "older words", currentUserMessage: "" }, desktop)).toBeNull();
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

  it("registers its two hooks, which cost a turn its question, never the turn", async () => {
    const hooks = new Map<string, (event: unknown, ctx: unknown) => Promise<unknown>>();
    plugin.register({ on: (name: string, fn: (event: unknown, ctx: unknown) => Promise<unknown>) => hooks.set(name, fn) });
    expect([...hooks.keys()]).toEqual(["before_prompt_build", "agent_end"]);
    vi.stubEnv("CLAWBOX_MCP_TOKEN", ENV.CLAWBOX_MCP_TOKEN);
    vi.stubEnv("CLAWBOX_API_BASE", ENV.CLAWBOX_API_BASE);
    vi.stubGlobal("fetch", vi.fn(async () => { throw new Error("no box"); }));
    await expect(hooks.get("before_prompt_build")?.(said, desktop)).resolves.toBeUndefined();
    await expect(hooks.get("agent_end")?.({ success: true, messages: [] }, desktop)).resolves.toBeUndefined();
    vi.unstubAllEnvs();
  });
});

describe("how the turn that got a question ended", () => {
  const answer = { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "Nothing today. Still true?" }] };
  const asked = { role: "user", content: "What is on for today?" };
  /** One turn: the prompt built with what `ask` does, then the run ended as `event` says. What the box was told. */
  async function told(ask: () => Promise<unknown>, event: unknown, ctx: Record<string, unknown> = desktop) {
    const carried = new Map();
    const tell = vi.fn(async (_ended: unknown) => {});
    await promptContext(said, desktop, ask, carried).catch(() => undefined);
    await turnEnded(event, ctx, tell, carried);
    return tell.mock.calls.map(([ended]) => ended);
  }
  const is = (asked: boolean) => [{ sessionKey: "agent:main:main", turn: "msg-1", asked }];

  it("is asked when the run ended in an answer", async () => {
    expect(await told(async () => "One question", { success: true, messages: [asked, answer] })).toEqual(is(true));
    expect(answered({ success: true, messages: [asked, { role: "assistant", content: "Nothing today." }] })).toBe(true);
    expect(answered({ success: true })).toBe(true);
  });

  it.each([
    ["the run failed", { success: false, error: "429", messages: [asked] }],
    ["the model's own error ended it", { success: true, messages: [asked, { role: "assistant", stopReason: "error", errorMessage: "429", content: [] }] }],
    ["it was stopped", { success: true, messages: [asked, { ...answer, stopReason: "aborted" }] }],
    ["nothing was said", { success: true, messages: [asked] }],
    ["the answer was empty", { success: true, messages: [asked, { role: "assistant", stopReason: "stop", content: [{ type: "text", text: " " }] }] }],
  ])("is not asked when %s", async (_why, event) => {
    expect(await told(async () => "One question", event)).toEqual(is(false));
  });

  it("is not asked when the box answered too late, or with something that is no question", async () => {
    const fine = { success: true, messages: [asked, answer] };
    expect(await told(async () => { throw new DOMException("timed out", "TimeoutError"); }, fine)).toEqual(is(false));
    expect(await told(async () => "x".repeat(6_001), fine)).toEqual(is(false));
  });

  it("is told to nobody for a turn that got none, or by another run of the same session", async () => {
    const fine = { success: true, messages: [asked, answer] };
    expect(await told(async () => null, fine)).toEqual([]);
    expect(await told(async () => "One question", fine, { ...desktop, runId: "run-2" })).toEqual([]);
    expect(await told(async () => "One question", fine, { ...desktop, sessionKey: "agent:main:clawbox-m1abc" })).toEqual([]);
  });

  /** The plugin's two hooks over a box that takes a report as `take` says; what the box was sent, in order. */
  function plugged(take: () => Response | Promise<Response>) {
    const hooks = new Map<string, (event: unknown, ctx: unknown) => Promise<unknown>>();
    plugin.register({ on: (name: string, fn: (event: unknown, ctx: unknown) => Promise<unknown>) => hooks.set(name, fn) });
    vi.stubEnv("CLAWBOX_MCP_TOKEN", ENV.CLAWBOX_MCP_TOKEN);
    vi.stubEnv("CLAWBOX_API_BASE", ENV.CLAWBOX_API_BASE);
    const sent: Array<{ sessionKey: string; turn: string; asked?: boolean }> = [];
    vi.stubGlobal("fetch", vi.fn(async (_url: string, init: RequestInit) => {
      const body = JSON.parse(init.body as string);
      sent.push(body);
      return "asked" in body ? take() : Response.json({ context: "One question" });
    }));
    const turn = (n: number, extra = {}) => hooks.get("before_prompt_build")!({ ...said, currentUserMessageId: `msg-${n}` }, { ...desktop, runId: `run-${n}`, ...extra });
    const failed = (n: number, extra = {}) => hooks.get("agent_end")!({ success: false, messages: [asked] }, { ...desktop, runId: `run-${n}`, ...extra });
    return { sent, turn, failed };
  }
  const QUESTION = { appendSystemContext: "One question" };

  it.each([
    ["refuses it", () => new Response("busy", { status: 503 })],
    ["does not answer in time", () => { throw new DOMException("timed out", "TimeoutError"); }],
  ])("is kept when the box %s, and told again before the next question; the turn goes on", async (_what, refuse) => {
    let take: () => Response = refuse;
    const { sent, turn, failed } = plugged(() => take());
    const key = desktop.sessionKey;
    expect(await turn(1)).toEqual(QUESTION);
    await expect(failed(1)).resolves.toBeUndefined();
    // Not taken this time either: no question, for the box believes the last one asked.
    await expect(turn(2)).resolves.toBeUndefined();
    await expect(failed(2)).resolves.toBeUndefined();
    take = () => Response.json({ noted: true });
    expect(await turn(3)).toEqual(QUESTION);
    expect(await turn(4)).toEqual(QUESTION);
    const report = { sessionKey: key, turn: "msg-1", asked: false };
    expect(sent).toEqual([{ sessionKey: key, turn: "msg-1" }, report, report, report, { sessionKey: key, turn: "msg-3" }, { sessionKey: key, turn: "msg-4" }]);
    vi.unstubAllEnvs();
  });

  it("holds back no other chat's question while the box does not take one chat's", async () => {
    const { sent, turn, failed } = plugged(() => new Response("busy", { status: 503 }));
    const other = { sessionKey: "agent:main:clawbox-m1abc" };
    await turn(1);
    await failed(1);
    expect(await turn(2, other)).toEqual(QUESTION);
    expect(await turn(3)).toBeUndefined();
    expect(sent.filter((x) => x.asked === undefined).map((x) => x.turn)).toEqual(["msg-1", "msg-2"]);
    vi.unstubAllEnvs();
  });

  it("is kept once a session, for a few sessions at most, and not when the box calls it no report", async () => {
    const owed = new Map();
    const refuse = async () => { throw new Error("no box"); };
    for (let i = 0; i < 30; i++) {
      const ctx = { ...desktop, sessionKey: `agent:main:clawbox-tab${i}` };
      for (const id of ["a", "b"]) {
        const carried = new Map();
        await promptContext({ ...said, currentUserMessageId: id }, ctx, async () => "One question", carried);
        await turnEnded({ success: false }, ctx, refuse, carried, owed);
      }
    }
    expect([...owed.values()]).toEqual(Array.from({ length: 20 }, (_, i) => ({ sessionKey: `agent:main:clawbox-tab${i + 10}`, turn: "b", asked: false })));
    const report = { sessionKey: "agent:main:main", turn: "msg-1", asked: false };
    for (const [status, taken] of [[200, true], [400, true], [403, false], [500, false]] as const) {
      vi.stubGlobal("fetch", vi.fn(async () => new Response("{}", { status })));
      expect(await tellBox(report, ENV).then(() => true, () => false), String(status)).toBe(taken);
    }
    // Without a bearer nothing was told.
    await expect(tellBox(report, { CLAWBOX_ROOT: "/nonexistent" } as unknown as NodeJS.ProcessEnv)).rejects.toThrow();
  });

  it("leaves nothing of the turns before it behind", async () => {
    const settled = vi.spyOn(Promise, "allSettled");
    const { failed } = plugged(() => Response.json({ noted: true }));
    for (const n of [1, 2, 3]) await failed(n);
    const over = { status: "fulfilled", value: undefined };
    expect(settled.mock.results).toHaveLength(3);
    for (const { value } of settled.mock.results) expect(await value).toEqual([over, over]);
    settled.mockRestore();
    vi.unstubAllEnvs();
  });

  it("is told to the box before it is asked for the next turn", async () => {
    const hooks = new Map<string, (event: unknown, ctx: unknown) => Promise<unknown>>();
    plugin.register({ on: (name: string, fn: (event: unknown, ctx: unknown) => Promise<unknown>) => hooks.set(name, fn) });
    vi.stubEnv("CLAWBOX_MCP_TOKEN", ENV.CLAWBOX_MCP_TOKEN);
    const got: unknown[] = [];
    vi.stubGlobal("fetch", vi.fn(async (_url: string, init: RequestInit) => {
      const body = JSON.parse(init.body as string);
      if ("asked" in body) await new Promise((r) => setTimeout(r, 20));
      got.push(body);
      return Response.json({ context: "One question" });
    }));
    await hooks.get("before_prompt_build")?.(said, desktop);
    // The core does not wait for an observer.
    void hooks.get("agent_end")?.({ success: false, messages: [asked] }, desktop);
    await hooks.get("before_prompt_build")?.({ ...said, currentUserMessageId: "msg-2" }, { ...desktop, runId: "run-2" });
    expect(got).toEqual([
      { sessionKey: "agent:main:main", turn: "msg-1" },
      { sessionKey: "agent:main:main", turn: "msg-1", asked: false },
      { sessionKey: "agent:main:main", turn: "msg-2" },
    ]);
    vi.unstubAllEnvs();
  });
});
