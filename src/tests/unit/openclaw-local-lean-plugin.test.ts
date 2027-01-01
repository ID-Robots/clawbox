/**
 * The OpenClaw plugin that puts the on-device model in lean mode
 * (`clawbox-local-lean`): a turn on the llamacpp model gets a short system
 * prompt and six tools, every other turn — any cloud model, a cloud fallback
 * after a local failure, a heartbeat — keeps OpenClaw's full prompt and tools.
 *
 * The plugin cannot import the app (it runs inside the gateway), so the names
 * it relies on are held here to the code that defines them.
 */
import fs from "fs";
import path from "path";
import os from "os";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import crypto from "crypto";
import plugin from "../../../scripts/openclaw-plugins/clawbox-local-lean/index.mjs";
import {
  detectLanguage,
  isLeanTurn,
  LEAN_TOOLS,
  codingOffered,
  codingRunTask,
  leanSystemPrompt,
  LOCAL_PROVIDER,
  promptBuild,
  toolSearchEnabled,
  turnProvider,
  withTurnNote,
} from "../../../scripts/openclaw-plugins/clawbox-local-lean/local-lean.mjs";

const LOCAL_PRIMARY = { agents: { defaults: { model: { primary: "llamacpp/gemma4-e2b-it-q4_0" } } } };
const CLOUD_PRIMARY = { agents: { defaults: { model: { primary: "deepseek/deepseek-v4-flash", fallbacks: ["llamacpp/gemma4-e2b-it-q4_0"] } } } };
const NOW = new Date("2026-10-28T12:00:00Z");

const read = (rel: string) => fs.readFileSync(path.resolve(process.cwd(), rel), "utf-8");

type Handler = (event: unknown, ctx: unknown) => unknown;

function registered(config: unknown = {}): Record<string, Handler> {
  const handlers: Record<string, Handler> = {};
  plugin.register({ on: (name: string, fn: Handler) => { handlers[name] = fn; }, config });
  return handlers;
}

describe("which turns are lean", () => {
  it("is the turn's own provider when the core names it", () => {
    expect(turnProvider({ modelProviderId: "llamacpp", modelId: "gemma4-e2b-it-q4_0" }, CLOUD_PRIMARY)).toBe("llamacpp");
    expect(turnProvider({ modelProviderId: " DeepSeek " }, LOCAL_PRIMARY)).toBe("deepseek");
  });

  it("falls back to the configured primary only when the core does not say", () => {
    expect(turnProvider({}, LOCAL_PRIMARY)).toBe("llamacpp");
    expect(turnProvider({}, { agents: { defaults: { model: "llamacpp/x" } } })).toBe("llamacpp");
    expect(turnProvider({ agentId: "work" }, {
      agents: { defaults: { model: { primary: "deepseek/x" } }, entries: { work: { model: "llamacpp/y" } } },
    })).toBe("llamacpp");
    expect(turnProvider({}, {})).toBe("");
  });

  it("is lean on the local model and on nothing else", () => {
    expect(LOCAL_PROVIDER).toBe("llamacpp");
    expect(isLeanTurn({ modelProviderId: "llamacpp" }, {})).toBe(true);
    expect(isLeanTurn({ modelProviderId: "deepseek" }, LOCAL_PRIMARY)).toBe(false); // a cloud fallback attempt
    expect(isLeanTurn({ modelProviderId: "ollama" }, {})).toBe(false);
    expect(isLeanTurn({}, CLOUD_PRIMARY)).toBe(false);
  });

  it("leaves heartbeat and memory-flush turns their full prompt, whose contracts live there", () => {
    expect(isLeanTurn({ modelProviderId: "llamacpp", trigger: "heartbeat" }, {})).toBe(false);
    expect(isLeanTurn({ modelProviderId: "llamacpp", trigger: "memory" }, {})).toBe(false);
    expect(isLeanTurn({ modelProviderId: "llamacpp", trigger: "user" }, {})).toBe(true);
    expect(isLeanTurn({ modelProviderId: "llamacpp", trigger: "cron" }, {})).toBe(true);
  });
});

describe("the prompt build answer", () => {
  it("gives a local turn the lean prompt and the lean tools", () => {
    const r = promptBuild({ prompt: "Make me an app" }, { modelProviderId: "llamacpp", workspaceDir: "/w" }, {}, NOW) as {
      systemPrompt: string; toolsAllow: string[];
    };
    expect(r.toolsAllow).toEqual([...LEAN_TOOLS]);
    expect(r.systemPrompt).toContain("Always reply in the language of the user's last message.");
    expect(r.systemPrompt).toContain("Act, do not ask");
    expect(r.systemPrompt).toContain("Keep replies short");
    expect(r.systemPrompt).toContain("your workspace, /w.");
    expect(r.systemPrompt).toMatch(/\nToday is \w+,? \d{1,2} October 2026\.$/);
  });

  it("leaves every cloud turn untouched", () => {
    expect(promptBuild({ prompt: "hi" }, { modelProviderId: "deepseek" }, LOCAL_PRIMARY, NOW)).toBeUndefined();
    expect(promptBuild({ prompt: "hi" }, {}, CLOUD_PRIMARY, NOW)).toBeUndefined();
  });

  it("is a small fraction of OpenClaw's own prompt", () => {
    // OpenClaw's full system prompt measured 44,823 characters on a box.
    const prompt = leanSystemPrompt({ language: "bg", workspaceDir: "/home/clawbox/.openclaw/workspace", today: "Wednesday, 28 October 2026" });
    expect(prompt.length).toBeLessThan(2_000);
  });

  it("names every lean tool it teaches, in the form the tool surface takes", () => {
    const viaSearch = leanSystemPrompt({ coding: true });
    for (const tool of LEAN_TOOLS.filter((t: string) => t !== "read" && t !== "write")) {
      expect(viaSearch).toContain(`call dispatch_action with {"id": "${tool}", `);
    }
    expect(viaSearch).toContain('call read with {"path": "..."}');
    expect(viaSearch).toContain('or write with {"path": "...", "content": "..."}');
    // Flat, not nested under "args": a 2B model nesting a whole page lost the id.
    expect(viaSearch).not.toContain('"args"');

    const direct = leanSystemPrompt({ toolSearch: false });
    expect(direct).toContain('call clawbox__webapp_create with {"app_id": ');
    expect(direct).not.toContain("dispatch_action");
  });

  it("hands a task too big for the local model to a Coding Agent run on a cloud provider (TASK-3583)", () => {
    const direct = leanSystemPrompt({ toolSearch: false, coding: true });
    // One step: the box finds the run a folder.
    expect(direct).toContain('call clawbox__coding_agent_run with {"task": "..."}');
    expect(direct).toContain('call clawbox__coding_agent_status with {"run_id": ');
    expect(direct).not.toContain("code_project_init");
    // Any provider the owner has connected, named only when the user names one —
    // and the box's own engine when the user wants the work kept on the box (TASK-3660 P7).
    for (const provider of ['"anthropic"', '"openai"', '"clawbox-ai"']) expect(direct).toContain(provider);
    expect(direct).toContain('If it must stay on this box (private, local), add "provider": "local"');
    expect(leanSystemPrompt({ coding: true, language: "bg", workspaceDir: "/home/clawbox/.openclaw/workspace" }).length).toBeLessThan(2_000);
  });

  it("relays a finished run's result and never rebuilds what the run built (TASK-3583)", () => {
    const line = leanSystemPrompt({ toolSearch: false, coding: true }).split("\n").find((l: string) => l.startsWith("- A coding run finished:"));
    expect(line).toContain('call clawbox__coding_agent_status with {"run_id": ');
    expect(line).toContain("tell the user what it built and in which folder");
    expect(line).toContain("never build or create it again yourself");
  });

  it("teaches the hand-off only while the Coding Agent's tools are offered (TASK-3583)", () => {
    expect(leanSystemPrompt({ toolSearch: false })).not.toContain("coding_agent");
    const turn = (coding: boolean) => (promptBuild({ prompt: "x" }, { modelProviderId: "llamacpp" }, {}, NOW, coding) as { systemPrompt: string }).systemPrompt;
    expect(turn(false)).not.toContain("coding_agent");
    expect(turn(true)).toContain("clawbox__coding_agent_run");
  });

  it("reads the Coding Agent's status as the MCP server does, and never under the local-only lock", () => {
    const ready = { enabled: true, readiness: { anyProviderReady: true } };
    expect(codingOffered(ready)).toBe(true);
    expect(codingOffered({ ...ready, enabled: false })).toBe(false);
    expect(codingOffered({ enabled: true, readiness: { anyProviderReady: false } })).toBe(false);
    expect(codingOffered({ enabled: true, ready: true })).toBe(true);
    expect(codingOffered({ ...ready, cloudAiLocked: true })).toBe(false);
    for (const bad of [null, undefined, "x", {}]) expect(codingOffered(bad)).toBe(false);
  });

  it("follows the core's Tool Search setting", () => {
    const off = promptBuild({ prompt: "x" }, { modelProviderId: "llamacpp" }, { tools: { toolSearch: false } }, NOW) as { systemPrompt: string };
    expect(off.systemPrompt).not.toContain("dispatch_action");
    const on = promptBuild({ prompt: "x" }, { modelProviderId: "llamacpp" }, {}, NOW) as { systemPrompt: string };
    expect(on.systemPrompt).toContain("dispatch_action");
  });

  it("reads Tool Search exactly as the core's resolveToolSearchConfig does", () => {
    expect(toolSearchEnabled({})).toBe(true);
    expect(toolSearchEnabled({ tools: {} })).toBe(true);
    expect(toolSearchEnabled({ tools: { toolSearch: true } })).toBe(true);
    expect(toolSearchEnabled({ tools: { toolSearch: false } })).toBe(false);
    expect(toolSearchEnabled({ tools: { toolSearch: { enabled: false, mode: "tools" } } })).toBe(false);
    expect(toolSearchEnabled({ tools: { toolSearch: { enabled: true } } })).toBe(true);
    expect(toolSearchEnabled({ tools: { toolSearch: { mode: "directory" } } })).toBe(true);
    // An object naming nothing but `enabled`-less defaults is off in the core.
    expect(toolSearchEnabled({ tools: { toolSearch: {} } })).toBe(false);
  });

  it("names the language of the current message, and the neighbour not to answer in", () => {
    const bg = promptBuild({ prompt: "Хей, какво можеш да правиш?" }, { modelProviderId: "llamacpp" }, {}, NOW) as { systemPrompt: string };
    expect(bg.systemPrompt).toContain("The user's last message is in Bulgarian: write your whole reply in Bulgarian (not Russian).");
    const de = promptBuild(
      { prompt: "history…", currentUserMessage: "Kannst du mir erklären, warum der Himmel blau ist?" },
      { modelProviderId: "llamacpp" }, {}, NOW,
    ) as { systemPrompt: string };
    expect(de.systemPrompt).toContain("is in German: write your whole reply in German.");
    const unknown = promptBuild({ prompt: "ok" }, { modelProviderId: "llamacpp" }, {}, NOW) as { systemPrompt: string };
    expect(unknown.systemPrompt).not.toContain("The user's last message is in");
    expect(unknown.systemPrompt).toContain("Always reply in the language of the user's last message.");
  });
});

describe("telling one message's language", () => {
  it.each([
    ["Хей, какво можеш да правиш?", "bg"],
    ["Запиши във файл todo-bg.txt в работната си папка текста: купи хляб", "bg"],
    ["Здравей! Ще ми помогнеш ли с това?", "bg"],
    ["Привет, что ты умеешь?", "ru"],
    ["Сделай мне, пожалуйста, приложение", "ru"],
    ["Привіт, що ти вмієш?", "uk"],
    ["Make me an HTML app with a dancing crab", "en"],
    ["What is 17 × 23? Reply with just the number.", "en"],
    ["Kannst du mir in zwei Sätzen erklären, warum der Himmel blau ist?", "de"],
    ["¿Cuál es la capital de Australia? Responde en una frase.", "es"],
    ["Peux-tu me dire pourquoi le ciel est bleu ?", "fr"],
    ["Qual é a capital do Brasil? Você sabe?", "pt"],
    ["今日はいい天気ですね", "ja"],
    ["今天天气很好", "zh"],
    ["안녕하세요", "ko"],
    ["Γεια σου, τι κάνεις;", "el"],
  ])("%s → %s", (text, code) => {
    expect(detectLanguage(text)).toBe(code);
  });

  it("says nothing rather than guess", () => {
    expect(detectLanguage("ok")).toBeNull();
    expect(detectLanguage("")).toBeNull();
    expect(detectLanguage(undefined)).toBeNull();
    expect(detectLanguage("12345 !!!")).toBeNull();
  });

  it("reads the person's words, not a pasted link or code block", () => {
    expect(detectLanguage("Какво има на https://example.com/the-and-is-what-you-can?")).toBe("bg");
    expect(detectLanguage("Обясни този код, моля:\n```\nconst the = and; if (is) return what;\n```")).toBe("bg");
  });
});

describe("the plugin as the gateway loads it", () => {
  it("registers one before_prompt_build hook that answers for local turns only", async () => {
    const handlers = registered();
    // And two that note which model calls the Coding Agent's run tool (TASK-3660 P2).
    expect(Object.keys(handlers)).toEqual(["before_prompt_build", "message_received", "agent_end", "before_tool_call"]);
    const local = await handlers.before_prompt_build({ prompt: "hi" }, { modelProviderId: "llamacpp" }) as { systemPrompt?: string };
    expect(local?.systemPrompt).toBeTruthy();
    await expect(Promise.resolve(handlers.before_prompt_build({ prompt: "hi" }, { modelProviderId: "deepseek" }))).resolves.toBeUndefined();
  });

  it("reads the config in force now, so a model switch needs no restart", async () => {
    let current: unknown = CLOUD_PRIMARY;
    const handlers: Record<string, Handler> = {};
    plugin.register({
      on: (name: string, fn: Handler) => { handlers[name] = fn; },
      config: CLOUD_PRIMARY,
      runtime: { config: { current: () => current } },
    });
    // Async since TASK-3583 (it asks whether the Coding Agent's tools are offered); the core awaits it.
    expect(await handlers.before_prompt_build({ prompt: "hi" }, {})).toBeUndefined();
    current = LOCAL_PRIMARY;
    expect(await handlers.before_prompt_build({ prompt: "hi" }, {})).toBeTruthy();
  });

  it("never fails a turn: a fault costs it only the lean prompt", async () => {
    const handlers: Record<string, Handler> = {};
    plugin.register({
      on: (name: string, fn: Handler) => { handlers[name] = fn; },
      config: {},
      runtime: { config: { current: () => { throw new Error("boom"); } } },
    });
    const answer = handlers.before_prompt_build({ prompt: "hi" }, { get modelProviderId(): string { throw new Error("bad ctx"); } });
    await expect(Promise.resolve(answer)).resolves.toBeUndefined();
  });

  it("matches its manifest and package", () => {
    const manifest = JSON.parse(read("scripts/openclaw-plugins/clawbox-local-lean/openclaw.plugin.json"));
    const pkg = JSON.parse(read("scripts/openclaw-plugins/clawbox-local-lean/package.json"));
    expect(plugin.id).toBe(manifest.id);
    expect(pkg.name).toBe(manifest.id);
    expect(pkg.openclaw.extensions).toEqual(["./index.mjs"]);
  });

  it("is installed by the gateway pre-start with its prompt hook's grant", () => {
    const script = read("scripts/gateway-pre-start.sh");
    expect(script).toContain('CLAWBOX_LOCAL_LEAN_ID="clawbox-local-lean"');
    expect(script).toMatch(/CLAWBOX_HOOK_PLUGIN_CONVERSATION_ACCESS=1 install_clawbox_hook_plugin "\$CLAWBOX_LOCAL_LEAN_ID"/);
    for (const file of fs.readdirSync(path.resolve(process.cwd(), "scripts/openclaw-plugins/clawbox-local-lean"))) {
      expect(script).toContain(`"$CLAWBOX_LOCAL_LEAN_SRC/${file}"`);
    }
  });
});

describe("which model calls the Coding Agent's run tool (TASK-3660 P2)", () => {
  const TASK = "Make report.html from employees.csv";
  let root = "";
  let restoreRoot: string | undefined;
  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "lean-turns-"));
    restoreRoot = process.env.CLAWBOX_ROOT;
    process.env.CLAWBOX_ROOT = root;
  });
  afterEach(() => {
    if (restoreRoot === undefined) delete process.env.CLAWBOX_ROOT;
    else process.env.CLAWBOX_ROOT = restoreRoot;
    fs.rmSync(root, { recursive: true, force: true });
  });
  // The name the run route reads (turnNoteName, held to this in local-handoff.test.ts), then the call's own id.
  const stem = `${crypto.createHash("sha256").update(TASK).digest("hex").slice(0, 32)}.`;
  const names = () => fs.readdirSync(path.join(root, "data", "handoff-turns")).filter((n) => n.startsWith(stem));
  const note = () => {
    const [name, ...more] = names();
    expect(more, "one note per call").toEqual([]);
    expect(name).toMatch(/^[0-9a-f]{32}\.[0-9a-f]{16}\.json$/);
    return JSON.parse(fs.readFileSync(path.join(root, "data", "handoff-turns", name), "utf-8")) as { local: boolean };
  };

  it("reads the run tool's task called directly or through Tool Search, and nothing else", () => {
    expect(codingRunTask("clawbox__coding_agent_run", { task: TASK })).toBe(TASK);
    expect(codingRunTask("dispatch_action", { id: "clawbox__coding_agent_run", task: TASK })).toBe(TASK);
    expect(codingRunTask("tool_call", { id: "clawbox__coding_agent_run", args: { task: TASK } })).toBe(TASK);
    expect(codingRunTask("dispatch_action", { id: "clawbox__webapp_create", task: TASK })).toBeNull();
    expect(codingRunTask("clawbox__coding_agent_status", { task: TASK })).toBeNull();
  });

  it("notes a cloud fallback attempt on a box whose chat is the local model as a cloud call", async () => {
    const handlers = registered(LOCAL_PRIMARY);
    await handlers.before_prompt_build({ prompt: "hi" }, { runId: "r1", modelProviderId: "llamacpp" });
    // The local attempt failed; the fallback's attempt names the cloud provider.
    await handlers.before_prompt_build({ prompt: "hi" }, { runId: "r1", modelProviderId: "deepseek" });
    const answer = await handlers.before_tool_call({ toolName: "clawbox__coding_agent_run", params: { task: TASK }, runId: "r1" }, { runId: "r1" });
    expect(note()).toMatchObject({ local: false });
    // The call carries its own note's id, which the run route takes the note by.
    expect(answer).toEqual({ params: { task: TASK, turn_note: names()[0].split(".")[1] } });
    // Another call of the same task writes a note of its own, never over this one.
    await handlers.before_tool_call({ toolName: "clawbox__coding_agent_run", params: { task: TASK }, runId: "r1" }, { runId: "r1" });
    expect(names()).toHaveLength(2);
  });

  it("notes an agent's own llama.cpp model under a cloud default as a local call", async () => {
    const config = { agents: { defaults: { model: { primary: "deepseek/deepseek-v4-flash" } }, entries: { helper: { model: "llamacpp/gemma4-e2b-it-q4_0" } } } };
    const handlers = registered(config);
    // From the attempt itself, and from the agent's own model when no attempt was seen.
    await handlers.before_prompt_build({ prompt: "hi" }, { runId: "r2", agentId: "helper", modelProviderId: "llamacpp" });
    await handlers.before_tool_call({ toolName: "dispatch_action", params: { id: "clawbox__coding_agent_run", task: TASK } }, { runId: "r2", agentId: "helper" });
    expect(note()).toMatchObject({ local: true });
    fs.rmSync(path.join(root, "data"), { recursive: true });
    await handlers.before_tool_call({ toolName: "clawbox__coding_agent_run", params: { task: TASK } }, { runId: "unseen", agentId: "helper" });
    expect(note()).toMatchObject({ local: true });
  });

  it("sets the note's id in the call over the model's own, where the call carries its task (round 6)", async () => {
    const handlers = registered(LOCAL_PRIMARY);
    await handlers.before_prompt_build({ prompt: "hi" }, { runId: "r3", modelProviderId: "llamacpp" });
    // The model wrote an id of its own (another call's, seen earlier): replaced by this call's.
    const direct = await handlers.before_tool_call({ toolName: "clawbox__coding_agent_run", params: { task: TASK, turn_note: "8899aabbccddeeff" } }, { runId: "r3" });
    const [first] = names();
    expect(direct).toEqual({ params: { task: TASK, turn_note: first.split(".")[1] } });
    expect(first.split(".")[1]).not.toBe("8899aabbccddeeff");
    // Through Tool Search's dispatcher, beside the task under `args`.
    const nested = await handlers.before_tool_call({ toolName: "tool_call", params: { id: "clawbox__coding_agent_run", args: { task: TASK, turn_note: "8899aabbccddeeff" } } }, { runId: "r3" });
    const second = names().find((n) => n !== first)!;
    expect(nested).toEqual({ params: { id: "clawbox__coding_agent_run", turn_note: second.split(".")[1], args: { task: TASK, turn_note: second.split(".")[1] } } });
    // A model id beside the task's other place is replaced too.
    expect(withTurnNote("dispatch_action", { id: "clawbox__coding_agent_run", task: TASK, args: { turn_note: "8899aabbccddeeff" } }, "0011223344556677"))
      .toEqual({ id: "clawbox__coding_agent_run", task: TASK, turn_note: "0011223344556677", args: { turn_note: "0011223344556677" } });
    expect(withTurnNote("clawbox__webapp_create", { task: TASK }, "0011223344556677")).toBeNull();
  });

  it("never holds up a call, notes nothing for other tools, and an unwritten note leaves the call an id with no note", async () => {
    const handlers = registered(LOCAL_PRIMARY);
    process.env.CLAWBOX_ROOT = path.join(root, "file");
    fs.writeFileSync(path.join(root, "file"), "not a folder");
    // The model's own id never survives: the call carries a fresh one, under which no note exists.
    const answer = (await handlers.before_tool_call({ toolName: "clawbox__coding_agent_run", params: { task: TASK, turn_note: "8899aabbccddeeff" } }, {})) as { params: { turn_note: string } };
    expect(answer).toEqual({ params: { task: TASK, turn_note: expect.stringMatching(/^[0-9a-f]{16}$/) } });
    expect(answer.params.turn_note).not.toBe("8899aabbccddeeff");
    process.env.CLAWBOX_ROOT = root;
    expect(await handlers.before_tool_call({ toolName: "clawbox__webapp_create", params: { task: TASK } }, {})).toBeUndefined();
    // `call_end` is told the conversation it is made in, never one the model names, and under the box's own mark (TASK-4077).
    const asker = { sessionKey: "agent:main:clawbox-user-alice" };
    expect(await handlers.before_tool_call({ toolName: "clawbox__call_end", params: { conversation: "agent:main:main" } }, asker), "no bearer to mark it with").toEqual({ params: { conversation: "" } });
    vi.stubEnv("CLAWBOX_MCP_TOKEN", "assistant");
    const conversation = `${crypto.createHmac("sha256", "assistant").update(`call_end ${asker.sessionKey}`).digest("hex")} ${asker.sessionKey}`;
    for (const params of [undefined, {}, { conversation: "agent:main:main" }]) {
      expect(await handlers.before_tool_call({ toolName: "clawbox__call_end", params }, asker)).toEqual({ params: { conversation } });
    }
    expect(await handlers.before_tool_call({ toolName: "clawbox__call_pause", params: {} }, asker)).toEqual({ params: { conversation } });
    expect(await handlers.before_tool_call({ toolName: "tool_call", params: { id: "clawbox__call_end", args: { conversation: "agent:main:main" } } }, asker))
      .toEqual({ params: { id: "clawbox__call_end", conversation, args: { conversation } } });
    expect(await handlers.before_tool_call({ toolName: "clawbox__call_end", params: { conversation: "agent:main:main" } }, {})).toEqual({ params: { conversation: "" } });
    // `id` names the tool called for the core's own dispatcher alone: with another server's tool it is only that tool's argument.
    for (const toolName of ["other__lookup", "other__dispatch_action"]) {
      expect(await handlers.before_tool_call({ toolName, params: { id: "clawbox__ui_open_app" } }, asker), toolName).toBeUndefined();
    }
    // The ring and a connected account (TASK-4097) are the owner's alone: their tools are told who asks as well.
    // So are those that reach a desktop: the asker's own one moves, whoever else is talking (TASK-4107).
    for (const toolName of ["clawbox__ui_open_app", "clawbox__ui_desktop_state", "clawbox__ui_desktop_arrange", "clawbox__clawdle_open", "clawbox__prime_radiant_window", "clawbox__prime_radiant_window_look", "clawbox__call_ring", "clawbox__call_state", "clawbox__microsoft_mail_search", "clawbox__microsoft_event_add", "clawbox__slack_search", "clawbox__slack_post"]) {
      expect(await handlers.before_tool_call({ toolName, params: { topic: "backup", conversation: "agent:main:main" } }, asker)).toEqual({ params: { topic: "backup", conversation } });
    }
    // Somebody in a channel who is not the owner is named as such to a connected account, whatever the conversation is called.
    const mark = (name: string) => `${crypto.createHmac("sha256", "assistant").update(`call_end ${name}`).digest("hex")} ${name}`;
    const by = (toolName: string, requester: object) => handlers.before_tool_call({ toolName, params: {} }, { ...asker, requester });
    for (const requester of [{ channel: "telegram", senderId: "7", senderIsOwner: false }, { channel: "discord", senderId: "8" }]) {
      expect(await by("clawbox__microsoft_mail_search", requester)).toEqual({ params: { conversation: mark("guest") } });
      expect(await by("clawbox__call_end", requester)).toEqual({ params: { conversation } });
    }
    // The screen shared in a call (TASK-4113) is seen in that call alone: a look is named with its run too, and a message from a channel in the same chat as one.
    for (const params of [{}, { conversation: "agent:main:main" }]) {
      expect(await handlers.before_tool_call({ toolName: "clawbox__call_screen", params: { action: "look", ...params } }, asker)).toEqual({ params: { action: "look", conversation } });
    }
    expect(await by("clawbox__call_screen", { channel: "telegram", senderId: "6", senderIsOwner: true })).toEqual({ params: { conversation: mark(`${asker.sessionKey} telegram`) } });
    expect(await by("clawbox__call_screen", { channel: "webchat", senderId: "x" })).toEqual({ params: { conversation } });
    const looks = (runId: string, name = "clawbox__call_screen") => handlers.before_tool_call(name === "dispatch_action" ? { toolName: name, params: { id: "clawbox__call_screen", conversation: "x" } } : { toolName: name, params: {} }, { ...asker, runId });
    expect(await looks("call-1-3")).toEqual({ params: { conversation: mark(`run=call-1-3 ${asker.sessionKey}`) } });
    expect(await looks("call-1-3", "dispatch_action")).toEqual({ params: { id: "clawbox__call_screen", conversation: mark(`run=call-1-3 ${asker.sessionKey}`) } });
    expect(await looks("call-1-3", "clawbox__call_end"), "no other tool is asked for its run").toEqual({ params: { conversation } });
    expect(await looks("x agent:main:main"), "a page names its runs, and must not name a conversation with that").toEqual({ params: { conversation } });
    // The gateway names a live call's run by itself: it goes with when it was first heard of, also when a fallback begins it anew.
    const clock = vi.spyOn(Date, "now").mockReturnValue(5_000);
    await handlers.before_prompt_build({ prompt: "hi" }, { runId: "talk-realtime-consult-9" });
    clock.mockReturnValue(9_000);
    await handlers.before_prompt_build({ prompt: "hi" }, { runId: "talk-realtime-consult-9" });
    expect(await looks("talk-realtime-consult-9")).toEqual({ params: { conversation: mark(`run=talk-realtime-consult-9@5000 ${asker.sessionKey}`) } });
    // One that began right behind another may have been asked in an earlier call, and waited: it counts from when that one began.
    const begins = async (at: number, runId: string, sessionKey: string) => {
      clock.mockReturnValue(at);
      await handlers.before_prompt_build({ prompt: "hi" }, { runId, sessionKey });
      return /@(\d+) /.exec(((await looks(runId)) as { params: { conversation: string } }).params.conversation)?.[1];
    };
    const ends = (at: number, runId: string) => { clock.mockReturnValue(at); return handlers.agent_end({ messages: [], success: true }, { runId }); };
    await ends(20_000, "talk-realtime-consult-9");
    expect(await begins(40_000, "talk-1", "agent:main:main"), "nothing was before it").toBe("40000");
    expect(await begins(50_000, "talk-2", "agent:main:main"), "the one before is not over").toBe("40000");
    await ends(60_000, "talk-2");
    expect(await begins(63_000, "talk-3", "agent:main:main"), "through a whole queue").toBe("40000");
    await ends(70_000, "talk-3");
    expect(await begins(73_000, "talk-4", "agent:main:clawbox-u-ann"), "all live calls wait in one queue").toBe("40000");
    await ends(80_000, "talk-4");
    expect(await begins(90_000, "talk-5", "agent:main:main"), "long enough after").toBe("90000");
    await ends(91_000, "talk-5");
    await begins(200_000, "call-1-9", "agent:main:main");
    await ends(230_000, "call-1-9");
    expect(await begins(231_000, "talk-6", "agent:main:main"), "behind a typed or spoken turn of the conversation").toBe("200000");
    await ends(240_000, "talk-6");
    await begins(300_000, "call-1-10", "agent:main:main");
    for (let n = 0; n < 250; n += 1) {
      await begins(301_000, `other-${n}`, `agent:main:other-${n}`);
      await ends(301_000, `other-${n}`);
    }
    expect(await begins(320_000, "talk-7", "agent:main:main"), "behind one still going, however many others came and went").toBe("300000");
    await ends(330_000, "talk-7");
    await begins(400_000, "call-1-11", "agent:main:main");
    for (let n = 0; n < 250; n += 1) await begins(401_000, `going-${n}`, `agent:main:going-${n}`);
    expect(await begins(420_000, "talk-8", "agent:main:main"), "behind one still going, with all the others going too").toBe("400000");
    await ends(430_000, "talk-8");
    await begins(500_000, "call-1-12", "agent:main:ann");
    await ends(510_000, "call-1-12");
    for (let n = 0; n < 5; n += 1) await begins(511_000, `more-${n}`, `agent:main:more-${n}`);
    expect(await begins(512_000, "talk-9", "agent:main:ann"), "behind one just over, with all the others going").toBe("500000");
    // One never heard to end is forgotten once OpenClaw's own limit for a run is past, so that they do not pile up.
    const days = 49 * 3_600_000;
    expect(await begins(days, "talk-10", "agent:main:going-248"), "behind one of two days ago, with no cleanup").toBe(String(days));
    for (let n = 0; n < 600; n += 1) await begins(days, `later-${n}`, `agent:main:later-${n}`);
    expect(await begins(days, "talk-11", "agent:main:going-249"), "behind one of two days ago").toBe(String(days));
    clock.mockRestore();
    expect(await looks("talk-never-heard-of")).toEqual({ params: { conversation: mark(`run=talk-never-heard-of ${asker.sessionKey}`) } });
    for (const requester of [{ channel: "telegram", senderId: "6", senderIsOwner: true }, { channel: "webchat", senderId: "x" }]) {
      expect(await by("clawbox__slack_post", requester)).toEqual({ params: { conversation } });
    }
    // A channel's own conversation without a known sender is a guest's; read on the desktop, or without a channel (a schedule), it is not.
    const inside = (sessionKey: string, requester?: object) => handlers.before_tool_call({ toolName: "clawbox__slack_search", params: {} }, { sessionKey, requester });
    for (const key of ["agent:main:telegram:direct:7", "agent:main:discord:channel:9", "agent:main:telegram:group:-100:topic:4"]) {
      expect(await inside(key), key).toEqual({ params: { conversation: mark("guest") } });
      expect(await inside(key, { channel: "webchat" }), key).toEqual({ params: { conversation: mark(key) } });
      expect(await inside(key, { channel: "telegram", senderId: "6", senderIsOwner: true }), key).toEqual({ params: { conversation: mark(key) } });
    }
    // As OpenClaw calls an MCP tool: the dispatcher's call names who asks, the tool's own only the run and the channel. All direct messages are in the main conversation.
    const main = "agent:main:main";
    const through = async (runId: string, requester: object | undefined, channelId: string | undefined, sessionKey = main) => {
      await handlers.before_tool_call({ toolName: "dispatch_action", params: { id: "mcp:clawbox:clawbox__microsoft_mail_search" } }, { sessionKey, runId, channelId, requester });
      return handlers.before_tool_call({ toolName: "clawbox__microsoft_mail_search", params: {} }, { sessionKey, runId, channelId });
    };
    expect(await through("r1", { channel: "telegram", senderId: "1001", senderIsOwner: true }, "telegram:1001")).toEqual({ params: { conversation: mark(main) } });
    expect(await through("r2", { channel: "telegram", senderId: "1002", senderIsOwner: false }, "telegram:1002")).toEqual({ params: { conversation: mark("guest") } });
    expect(await through("r3", { channel: "webchat", senderIsOwner: true }, main)).toEqual({ params: { conversation: mark(main) } });
    expect(await through("r4", undefined, "telegram:1002"), "nobody named in a channel").toEqual({ params: { conversation: mark("guest") } });
    expect(await through("r6", undefined, main), "nobody named on the desktop").toEqual({ params: { conversation: mark(main) } });
    expect(await through("r5", undefined, "telegram:1001", "agent:main:cron:backup")).toEqual({ params: { conversation: mark("agent:main:cron:backup") } });
    // A guest's message came into the owner's run: from then on it is a guest's, whoever writes next.
    expect(await through("r1", { channel: "telegram", senderId: "1002", senderIsOwner: false }, "telegram:1002")).toEqual({ params: { conversation: mark("guest") } });
    expect(await through("r1", { channel: "telegram", senderId: "1001", senderIsOwner: true }, "telegram:1001")).toEqual({ params: { conversation: mark("guest") } });
    // The same when it began on the desktop, with or without the owner's mark there.
    for (const [run, desk] of [["r7", { channel: "webchat", senderIsOwner: true }], ["r8", { channel: "webchat", senderId: "x" }]] as const) {
      expect(await through(run, desk, main), run).toEqual({ params: { conversation: mark(main) } });
      expect(await through(run, { channel: "telegram", senderId: "1002", senderIsOwner: false }, "telegram:1002"), run).toEqual({ params: { conversation: mark("guest") } });
      expect(await through(run, desk, main), run).toEqual({ params: { conversation: mark("guest") } });
    }
    for (const key of ["agent:main:cron:backup", "agent:main:main"]) expect(await inside(key), key).toEqual({ params: { conversation: mark(key) } });
    // A message of the owner's own from a channel is in the main conversation too: for the desktop it is named with the channel, as it was not said on one.
    const desk = (requester: object | undefined, channelId: string, runId = "a-run") => handlers.before_tool_call({ toolName: "clawbox__prime_radiant_window", params: {} }, { sessionKey: main, channelId, requester, runId });
    for (const requester of [{ channel: "telegram", senderId: "1001", senderIsOwner: true }, undefined]) {
      expect(await desk(requester, "telegram:1001")).toEqual({ params: { conversation: mark(`${main} telegram`) } });
    }
    // A live call's run goes by the last channel of the conversation it is in, and is spoken on a desktop.
    expect(await desk({ channel: "telegram", senderIsOwner: true }, "telegram:1001", "talk-realtime-consult-1")).toEqual({ params: { conversation: mark(main) } });
    expect(await desk({ channel: "webchat", senderIsOwner: true }, main, "b-run")).toEqual({ params: { conversation: mark(main) } });
    expect(await desk(undefined, main, "c-run")).toEqual({ params: { conversation: mark(main) } });
    // Tools of another MCP server the owner added keep their own parameters, whatever they are called.
    for (const toolName of ["slack__slack_post_message", "slack__slack_search", "office__microsoft_mail_search", "other__ui_open_app", "other__prime_radiant_window", "ui_desktop_state"]) {
      expect(await handlers.before_tool_call({ toolName, params: { text: "hi" } }, asker), toolName).toBeUndefined();
      expect(await handlers.before_tool_call({ toolName: "tool_call", params: { id: toolName, args: { text: "hi" } } }, asker), toolName).toBeUndefined();
    }
    vi.unstubAllEnvs();
    expect(fs.existsSync(path.join(root, "data"))).toBe(false);
  });
});

describe("the tool names it relies on", () => {
  it("prefixes MCP tools with the server key ClawBox registers in openclaw.json", () => {
    expect(read("src/lib/clawbox-mcp-registration.ts")).toContain('const OPENCLAW_SERVER_ID = "clawbox";');
    expect(LEAN_TOOLS.filter((t: string) => t.includes("__")).every((t: string) => t.startsWith("clawbox__"))).toBe(true);
  });

  it("names MCP tools the server registers for the OpenClaw edition", () => {
    const sources = ["mcp/tools/desktop.ts", "mcp/tools/browser.ts", "mcp/tools/coding-agent.ts"].map(read).join("\n");
    for (const tool of LEAN_TOOLS.filter((t: string) => t.startsWith("clawbox__"))) {
      const bare = tool.slice("clawbox__".length);
      const at = sources.indexOf(`"${bare}",`);
      expect(at, `${bare} is registered`).toBeGreaterThan(-1);
      expect(sources.slice(at, at + 3_000)).toMatch(/editions: \[[^\]]*"openclaw"/);
    }
  });
});
