import { describe, expect, it, vi } from "vitest";
import { execFileSync, spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  detectLanguage,
  languageLine,
  LEAN_TOOLS as OPENCLAW_LEAN_TOOLS,
} from "../../../scripts/openclaw-plugins/clawbox-local-lean/local-lean.mjs";
import { clampReasoningForProvider, HERMES_REASONING_LEVELS, isThinkingOnLevel } from "@/lib/hermes-reasoning";
import { CLAWBOX_AGENTS_SECTIONS } from "@/lib/clawbox-agents-sections";

// Starts a real process (python3): vitest's 5 s test default is not enough on
// a loaded CI runner. See src/tests/unit/test-timeout-hygiene.test.ts.
vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });

// The Hermes twin of clawbox-local-lean: `llm_request` middleware that gives a
// model call on the box's own llama.cpp model a short system prompt, six tools
// and thinking off unless asked, and `llm_execution` middleware that hands the
// model's direct call to a deferred tool to Hermes' Tool Search bridge. Driven
// through python3 — the module Hermes imports out of ~/.hermes/plugins/ — not a
// TypeScript restatement of it.
//
// The request shapes below are what Hermes v0.22.5 sent on a board: provider
// `custom`, base_url the Local AI proxy, platform `clawbox-chat`, keys
// messages/model/reasoning_effort/timeout/tools, MCP tools as
// `mcp__clawbox__<tool>`, and `reasoning_effort: "medium"` when nobody picked a
// level.

const REPO = path.resolve(__dirname, "../../..");
const PLUGINS_ROOT = path.join(REPO, "scripts/hermes-plugins");
const PLUGIN_DIR = path.join(PLUGINS_ROOT, "clawbox_local_lean");

const hasPython3 = spawnSync("python3", ["--version"], { stdio: "ignore" }).status === 0;
const d = hasPython3 ? describe : describe.skip;

function py<T>(body: string, input: unknown = null): T {
  const program = [
    "import json, sys",
    "sys.path.insert(0, sys.argv[1])",
    "stdin = json.loads(sys.stdin.read() or 'null')",
    body,
  ].join("\n");
  const out = execFileSync("python3", ["-I", "-c", program, PLUGINS_ROOT], {
    input: JSON.stringify(input),
    encoding: "utf-8",
  });
  return JSON.parse(out);
}

const LOCAL_URL = "http://127.0.0.1/setup-api/local-ai/llamacpp/v1";
const CLOUD_URL = "https://clawbox-ai.example/v1";

const tool = (name: string) => ({ type: "function", function: { name, description: `${name} tool`, parameters: { type: "object" } } });

/** The tool list a desktop turn carried with Tool Search off (a subset). */
const DIRECT_TOOLS = [
  "clarify", "delegate_task", "execute_code", "memory", "patch", "read_file", "search_files",
  "terminal", "web_extract", "web_search", "write_file", "mcp__clawbox__webapp_create",
  "mcp__clawbox__browser_open", "mcp__clawbox__system_stats", "mcp__clawbox__email_send",
].map(tool);

/** The same turn with Tool Search on: every MCP tool behind the bridge. */
const BRIDGED_TOOLS = [
  "clarify", "memory", "read_file", "terminal", "web_extract", "web_search", "write_file",
  "tool_search", "tool_describe", "tool_call",
].map(tool);

function request(overrides: Record<string, unknown> = {}) {
  return {
    model: "gemma4-e2b-it-q4_0",
    messages: [
      { role: "system", content: "You are Hermes Agent… (15,987 characters on the board)" },
      { role: "user", content: "направи ми проста todo страница" },
    ],
    tools: DIRECT_TOOLS,
    reasoning_effort: "medium",
    timeout: 900,
    ...overrides,
  };
}

interface Lean {
  model: string;
  messages: Array<{ role: string; content: unknown }>;
  tools?: Array<{ function: { name: string } }>;
  reasoning_effort?: string;
  timeout?: number;
}

function lean(req: unknown, baseUrl: string, platform: string | null = "clawbox-chat"): Lean | null {
  return py<Lean | null>(
    [
      "import datetime",
      "from clawbox_local_lean.local_lean import lean_request",
      "print(json.dumps(lean_request(stdin['req'], stdin['url'], stdin['platform'],",
      "                              now=datetime.datetime(2026, 10, 31, 12, 0)), ensure_ascii=False))",
    ].join("\n"),
    { req, url: baseUrl, platform },
  );
}

const names = (r: Lean | null) => (r?.tools ?? []).map((t) => t.function.name);

d("Hermes clawbox_local_lean middleware — which calls are lean", () => {
  it("rewrites a call to the box's own llama.cpp model", () => {
    const out = lean(request(), LOCAL_URL);
    expect(out).not.toBeNull();
    expect(out?.messages[0].role).toBe("system");
    expect(String(out?.messages[0].content)).toContain("You are the assistant built into this ClawBox");
  });

  it("leaves every cloud call alone, and the local model's internal turns", () => {
    expect(lean(request(), CLOUD_URL)).toBeNull();
    expect(lean(request(), "http://127.0.0.1/setup-api/local-ai/ollama/v1")).toBeNull();
    for (const platform of ["cron", "subagent", "curator"]) {
      expect(lean(request(), LOCAL_URL, platform)).toBeNull();
    }
    for (const platform of ["clawbox-chat", "cli", "telegram", null]) {
      expect(lean(request(), LOCAL_URL, platform)).not.toBeNull();
    }
  });

  it("answers through the plugin's own entry point, and registers all its middleware kinds", () => {
    const out = py<{ answer: { request: Lean; source: string } | null; cloud: unknown; registered: string[] }>(
      [
        "import clawbox_local_lean as p",
        "class Ctx:",
        "    def __init__(self): self.kinds = []",
        "    def register_middleware(self, kind, fn): self.kinds.append(kind)",
        "ctx = Ctx(); p.register(ctx)",
        "answer = p.llm_request(request=stdin['req'], original_request=stdin['req'], base_url=stdin['url'],",
        "                       platform='clawbox-chat', provider='custom', model='gemma4-e2b-it-q4_0', api_call_count=1)",
        "cloud = p.llm_request(request=stdin['req'], base_url='https://clawbox-ai.example/v1', platform='clawbox-chat')",
        "print(json.dumps({'answer': answer, 'cloud': cloud, 'registered': ctx.kinds}, ensure_ascii=False))",
      ].join("\n"),
      { req: request(), url: LOCAL_URL },
    );
    expect(out.registered).toEqual(["llm_request", "llm_execution", "tool_request"]);
    expect(out.answer?.source).toBe("clawbox_local_lean");
    expect(out.answer?.request.tools?.length).toBe(6);
    expect(out.cloud).toBeNull();
  });

  it("hands Hermes the apps rule as one prompt section, the text AGENTS.md gets on OpenClaw (TASK-3423)", () => {
    const out = py<{ sections: Array<[string, string]>; old: string[] }>(
      [
        "import clawbox_local_lean as p",
        "class Ctx:",
        "    def __init__(self): self.kinds = []; self.sections = []",
        "    def register_middleware(self, kind, fn): self.kinds.append(kind)",
        "    def register_system_prompt_section(self, id, content): self.sections.append([id, content])",
        "class OldCtx:",
        "    def __init__(self): self.kinds = []",
        "    def register_middleware(self, kind, fn): self.kinds.append(kind)",
        "ctx = Ctx(); p.register(ctx); old = OldCtx(); p.register(old)",
        "print(json.dumps({'sections': ctx.sections, 'old': old.kinds}, ensure_ascii=False))",
      ].join("\n"),
    );
    // The apps rule, then the app styles (TASK-3482): the two sections AGENTS.md gets on OpenClaw.
    const agents = ["## Apps on this ClawBox", "## App styles on this ClawBox"]
      .map((heading) => CLAWBOX_AGENTS_SECTIONS.find((s) => s.heading === heading)?.payload.trim());
    expect(agents.every(Boolean)).toBe(true);
    expect(out.sections).toEqual([["clawbox-apps", agents.join("\n\n")]]);
    // Every app in one of the ClawBox app styles, the owner's named one first (TASK-3482).
    expect(out.sections[0][1]).toContain("Every app uses one of the 20 ClawBox app styles");
    expect(out.sections[0][1]).toContain("the style the owner names wins");
    // A Hermes without prompt sections still gets the lean middleware.
    expect(out.old).toEqual(["llm_request", "llm_execution", "tool_request"]);
  });

  it("never fails the call: a request it cannot read goes out unchanged", () => {
    const out = py<unknown[]>(
      [
        "import clawbox_local_lean as p",
        "print(json.dumps([p.llm_request(request=r, base_url=stdin['url']) for r in stdin['bad']]))",
      ].join("\n"),
      { url: LOCAL_URL, bad: [null, "text", { messages: "not a list" }, { tools: [] }] },
    );
    expect(out).toEqual([null, null, null, null]);
  });

  it("marks each look at a shared screen by itself, over what the model wrote, and no other call (TASK-4113)", () => {
    const out = py<({ args: Record<string, unknown> } | null)[]>(
      [
        "import clawbox_local_lean as p",
        "print(json.dumps([p.mark_look(tool_name=n, args=a, original_args=a, session_id='s', tool_call_id='call:0') for n, a in stdin]))",
      ].join("\n"),
      [
        ["mcp__clawbox__call_screen", { action: "look", question: "What is this?", conversation: "0".repeat(32) }],
        ["mcp__clawbox__call_screen", { action: "look" }],
        ["mcp__clawbox__call_end", { conversation: "x" }],
        ["mcp__other__call_screen", {}],
        ["mcp__clawbox__call_screen", "not arguments"],
      ],
    );
    const mark = expect.stringMatching(/^[0-9a-f]{32}$/);
    expect(out[0]?.args).toEqual({ action: "look", question: "What is this?", conversation: mark });
    expect(out[1]?.args).toEqual({ action: "look", conversation: mark });
    expect(new Set([out[0]?.args.conversation, out[1]?.args.conversation, "0".repeat(32)]).size).toBe(3);
    expect(out.slice(2)).toEqual([null, null, null]);
  });

  it("declares exactly the middleware it registers", () => {
    const manifest = fs.readFileSync(path.join(PLUGIN_DIR, "plugin.yaml"), "utf-8");
    expect(manifest).toMatch(/^name: clawbox_local_lean$/m);
    expect(manifest).toMatch(/^provides_middleware:\n {2}- llm_request\n {2}- llm_execution\n {2}- tool_request$/m);
  });
});

d("Hermes clawbox_local_lean middleware — the lean request", () => {
  it("keeps the six lean tools, web app first, and nothing else", () => {
    const out = lean(request(), LOCAL_URL);
    expect(names(out)).toEqual([
      "mcp__clawbox__webapp_create", "web_search", "web_extract", "mcp__clawbox__browser_open", "read_file", "write_file",
    ]);
  });

  it("matches the OpenClaw plugin's six, tool for tool", () => {
    const hermesIds = py<string[]>(
      "from clawbox_local_lean.local_lean import LEAN_TOOLS\nprint(json.dumps(sorted(t for _, t in LEAN_TOOLS)))",
    );
    // OpenClaw's names for the same six tools.
    const twin: Record<string, string> = {
      read: "read_file", write: "write_file", clawbox__webapp_create: "webapp_create",
      web_fetch: "web_extract", web_search: "web_search", clawbox__browser_open: "browser_open",
      clawbox__coding_agent_run: "coding_agent_run", clawbox__coding_agent_status: "coding_agent_status",
    };
    expect([...OPENCLAW_LEAN_TOOLS].map((n) => twin[n]).sort()).toEqual(hermesIds);
  });

  it("narrows and never widens: a tool the request lacks is neither added nor taught", () => {
    // Tool Search on and no registry to take a schema from (see "Tool Search
    // on" below for the plugin's own lookup): a tool the request does not carry
    // is not invented, and the prompt does not tell the model to call it.
    const out = lean(request({ tools: BRIDGED_TOOLS }), LOCAL_URL);
    expect(names(out)).toEqual(["web_search", "web_extract", "read_file", "write_file"]);
    const prompt = String(out?.messages[0].content);
    expect(prompt).not.toContain("webapp_create");
    expect(prompt).not.toContain("browser_open");
    expect(prompt).not.toContain("tool_call");

    const none = lean(request({ tools: [tool("terminal")], tool_choice: "auto" }), LOCAL_URL);
    expect(none).not.toHaveProperty("tools");
    expect(none).not.toHaveProperty("tool_choice");
    expect(String(none?.messages[0].content)).not.toContain("Tools:");
  });

  it("teaches each tool under the name the request offers it by", () => {
    const prompt = String(lean(request(), LOCAL_URL)?.messages[0].content);
    expect(prompt).toContain("call mcp__clawbox__webapp_create with {\"app_id\": \"todo-list\"");
    expect(prompt).toContain("call web_extract with {\"urls\": [\"https://...\"]}");
    expect(prompt).toContain("call mcp__clawbox__browser_open with {\"url\": \"https://...\"}");
    expect(prompt).toContain("never with write_file");
    // An older pin's spelling is recognised too.
    const older = lean(request({ tools: [tool("mcp_clawbox_webapp_create"), tool("read_file")] }), LOCAL_URL);
    expect(names(older)).toEqual(["mcp_clawbox_webapp_create", "read_file"]);
    expect(String(older?.messages[0].content)).toContain("call mcp_clawbox_webapp_create with");
  });

  it("replaces only the system prompt: the conversation goes out as it was", () => {
    const history = [
      { role: "system", content: "full prompt" },
      { role: "user", content: "направи ми проста todo страница" },
      { role: "assistant", content: "", tool_calls: [{ id: "a", type: "function", function: { name: "mcp__clawbox__webapp_create", arguments: "{}" } }] },
      { role: "tool", tool_call_id: "a", content: "ok" },
    ];
    const out = lean(request({ messages: history }), LOCAL_URL);
    expect(out?.messages.slice(1)).toEqual(history.slice(1));
    expect(out?.model).toBe("gemma4-e2b-it-q4_0");
    expect(out?.timeout).toBe(900);

    const noSystem = lean(request({ messages: [{ role: "user", content: "hello there, what can you do?" }] }), LOCAL_URL);
    expect(noSystem?.messages.map((m) => m.role)).toEqual(["system", "user"]);
  });

  it("keeps the Coding Agent's tools and teaches the hand-off to a cloud provider (TASK-3583)", () => {
    const coding = ["mcp__clawbox__coding_agent_run", "mcp__clawbox__coding_agent_status"];
    const out = lean(request({ tools: [...DIRECT_TOOLS, ...coding.map(tool)] }), LOCAL_URL);
    expect(names(out).slice(-2)).toEqual(coding);
    const prompt = String(out?.messages[0].content);
    // One step: the box finds the run a folder.
    expect(prompt).toContain('call mcp__clawbox__coding_agent_run with {"task": "..."}');
    expect(prompt).not.toContain("code_project_init");
    // A finished run is relayed, never built again by the small model.
    expect(prompt).toContain("tell the user what it built and in which folder");
    expect(prompt).toContain("never build or create it again yourself");
    expect(prompt).toContain('call mcp__clawbox__coding_agent_status with {"run_id": ');
    for (const provider of ['"anthropic"', '"openai"', '"clawbox-ai"']) expect(prompt).toContain(provider);
    // The box's own engine when the user wants the work kept on the box (TASK-3660 P7).
    expect(prompt).toContain('If it must stay on this box (private, local), add "provider": "local"');
    expect(prompt.length).toBeLessThan(2_000);
  });

  it("is short: a few hundred tokens where Hermes' own prompt was 16k", () => {
    const prompt = String(lean(request(), LOCAL_URL)?.messages[0].content);
    expect(prompt.length).toBeLessThan(2_000);
    expect(prompt).toContain("Today is Saturday 31 October 2026.");
  });
});

d("Hermes clawbox_local_lean middleware — the reply's language", () => {
  it("names the language of the last user message, Bulgarian not Russian", () => {
    const prompt = String(lean(request(), LOCAL_URL)?.messages[0].content);
    expect(prompt).toContain(
      "The user's last message is in Bulgarian: write your whole reply in Bulgarian (not Russian).",
    );
  });

  it("reads the last user message, text parts included", () => {
    const out = lean(request({
      messages: [
        { role: "system", content: "x" },
        { role: "user", content: "направи ми проста todo страница" },
        { role: "assistant", content: "Готово." },
        { role: "user", content: [{ type: "text", text: "Kannst du mir bitte die Seite erklären?" }] },
      ],
    }), LOCAL_URL);
    expect(String(out?.messages[0].content)).toContain("write your whole reply in German.");
  });

  it("detects every language exactly as the OpenClaw plugin does", () => {
    const corpus = [
      "направи ми проста todo страница", "Здравей, какво можеш да правиш днес?", "сделай мне простую страницу, пожалуйста",
      "Привіт, зроби мені сторінку сьогодні", "make me a simple todo page", "What is the weather like today?",
      "mach mir eine Seite bitte", "Fais-moi une page pour mes tâches", "¿Puedes hacerme una página?",
      "Fammi una pagina per favore", "Você pode fazer uma página?", "Maak een pagina voor mij",
      "Kan du göra en sida åt mig?", "Zrób mi stronę proszę", "Udělej mi stránku prosím", "Bana basit bir sayfa yap lütfen",
      "Fă-mi o pagină pentru că poți", "Γεια σου, φτιάξε μου μια σελίδα", "مرحبا اصنع لي صفحة", "שלום תעשה לי דף",
      "नमस्ते मेरे लिए एक पेज बनाओ", "สวัสดี ทำหน้าเว็บให้หน่อย", "こんにちは、ページを作ってください", "你好，请帮我做一个页面",
      "안녕하세요 페이지를 만들어 주세요", "hi", "", "```const x = 1``` https://example.com/страница [tag]", "12345 !!!",
      "Ok", "Hello hello", "ИСКАМ СТРАНИЦА", "NASIL yapılır", "Is it ready?",
    ];
    const python = py<Array<string | null>>(
      "from clawbox_local_lean.local_lean import detect_language\nprint(json.dumps([detect_language(t) for t in stdin]))",
      corpus,
    );
    expect(python).toEqual(corpus.map((text) => detectLanguage(text)));
    const lines = py<string[]>(
      "from clawbox_local_lean.local_lean import language_line\nprint(json.dumps([language_line(c) for c in stdin]))",
      ["bg", "ru", "uk", "sr", "mk", "en", "pt", "nl", "ja", null, "xx"],
    );
    expect(lines).toEqual(["bg", "ru", "uk", "sr", "mk", "en", "pt", "nl", "ja", null, "xx"].map((c) => languageLine(c)));
  });
});

d("Hermes clawbox_local_lean middleware — thinking", () => {
  it("sends the model's off level unless the turn asked for thinking, as ClawBox's own clamp does", () => {
    const out = py<Record<string, string | null>>(
      [
        "from clawbox_local_lean.local_lean import lean_request",
        "res = {}",
        "for level in stdin['levels']:",
        "    req = dict(stdin['req'], reasoning_effort=level)",
        "    res[level] = lean_request(req, stdin['url'])['reasoning_effort']",
        "print(json.dumps(res))",
      ].join("\n"),
      { levels: [...HERMES_REASONING_LEVELS], req: request(), url: LOCAL_URL },
    );
    for (const level of HERMES_REASONING_LEVELS) {
      const clamped = clampReasoningForProvider("clawlocal", level, "llamacpp");
      // The level that goes out thinks exactly when ClawBox's clamp would think.
      expect(isThinkingOnLevel("clawlocal", out[level] as (typeof HERMES_REASONING_LEVELS)[number]), level)
        .toBe(isThinkingOnLevel("clawlocal", clamped));
    }
    expect(out.medium).toBe("minimal");
    expect(out.max).toBe("max");
  });

  it("adds no level when the request carried none", () => {
    const req: Record<string, unknown> = request();
    delete req.reasoning_effort;
    expect(lean(req, LOCAL_URL)).not.toHaveProperty("reasoning_effort");
  });
});

/** The registry's schema for a ClawBox MCP tool, as Hermes holds a deferred one. */
const registrySchema = (name: string) => ({ name, description: `${name} (deferred)`, parameters: { type: "object" } });

function leanWithRegistry(req: unknown, registry: string[]): Lean | null {
  return py<Lean | null>(
    [
      "import datetime",
      "from clawbox_local_lean.local_lean import lean_request",
      "have = {n: {'name': n, 'description': n + ' (deferred)', 'parameters': {'type': 'object'}} for n in stdin['registry']}",
      "print(json.dumps(lean_request(stdin['req'], stdin['url'], 'clawbox-chat', lookup=have.get,",
      "                              now=datetime.datetime(2026, 10, 31, 12, 0)), ensure_ascii=False))",
    ].join("\n"),
    { req, url: LOCAL_URL, registry },
  );
}

d("Hermes clawbox_local_lean middleware — Tool Search on", () => {
  const DEFERRED = ["mcp__clawbox__webapp_create", "mcp__clawbox__browser_open", "mcp__clawbox__email_send"];

  it("shows the deferred lean tools directly, with Hermes' own schemas, and teaches them by name", () => {
    const out = leanWithRegistry(request({ tools: BRIDGED_TOOLS }), DEFERRED);
    expect(names(out)).toEqual([
      "mcp__clawbox__webapp_create", "web_search", "web_extract", "mcp__clawbox__browser_open", "read_file", "write_file",
    ]);
    expect(out?.tools?.[0]).toEqual({ type: "function", function: registrySchema("mcp__clawbox__webapp_create") });
    expect(String(out?.messages[0].content)).toContain("call mcp__clawbox__webapp_create with");
    // Only the lean six: another deferred tool stays behind the bridge, and the bridge itself goes.
    expect(names(out)).not.toContain("mcp__clawbox__email_send");
    expect(names(out)).not.toContain("tool_call");
  });

  it("offers nothing the session does not have", () => {
    // No bridge in the request: no deferred tools in this session at all.
    expect(names(leanWithRegistry(request({ tools: [tool("read_file")] }), DEFERRED))).toEqual(["read_file"]);
    // The bridge, but the ClawBox server is not registered (switched off): nothing to show.
    expect(names(leanWithRegistry(request({ tools: BRIDGED_TOOLS }), []))).toEqual([
      "web_search", "web_extract", "read_file", "write_file",
    ]);
  });

  it("shows the model its own bridged calls as the direct calls it made", () => {
    const bridged = {
      id: "c1", type: "function",
      function: { name: "tool_call", arguments: JSON.stringify({ calls: [{ name: "mcp__clawbox__webapp_create", arguments: "{\"app_id\":\"todo-list\"}" }] }) },
    };
    const other = {
      id: "c2", type: "function",
      function: { name: "tool_call", arguments: JSON.stringify({ calls: [{ name: "mcp__clawbox__email_send", arguments: {} }] }) },
    };
    const history = [
      { role: "system", content: "full" },
      { role: "user", content: "направи ми проста todo страница" },
      { role: "assistant", content: "", tool_calls: [bridged, other] },
      { role: "tool", tool_call_id: "c1", content: "ok" },
    ];
    const out = leanWithRegistry(request({ tools: BRIDGED_TOOLS, messages: history }), DEFERRED);
    const calls = (out?.messages[2] as unknown as { tool_calls: Array<{ id: string; function: { name: string; arguments: string } }> }).tool_calls;
    expect(calls[0]).toEqual({ id: "c1", type: "function", function: { name: "mcp__clawbox__webapp_create", arguments: "{\"app_id\":\"todo-list\"}" } });
    // A bridged call to a tool the lean turn does not have stays as Hermes made it.
    expect(calls[1]).toEqual(other);
    expect(out?.messages[3]).toEqual(history[3]);
  });
});

interface Handed { count: number; calls: Array<{ name: string; arguments: string }> }

function bridge(response: unknown, offered: string[], original: string[], asObjects = true): Handed {
  return py<Handed>(
    [
      "from types import SimpleNamespace as NS",
      "from clawbox_local_lean.local_lean import bridge_deferred_calls",
      "def obj(x):",
      "    if isinstance(x, dict): return NS(**{k: obj(v) for k, v in x.items()})",
      "    if isinstance(x, list): return [obj(v) for v in x]",
      "    return x",
      "resp = obj(stdin['resp']) if stdin['objects'] else stdin['resp']",
      "tools = lambda ns: [{'type': 'function', 'function': {'name': n}} for n in ns]",
      "count = bridge_deferred_calls(resp, {'tools': tools(stdin['offered'])}, {'tools': tools(stdin['original'])})",
      "get = (lambda o, k: getattr(o, k)) if stdin['objects'] else (lambda o, k: o[k])",
      "calls = [{'name': get(get(c, 'function'), 'name'), 'arguments': get(get(c, 'function'), 'arguments')}",
      "         for ch in get(resp, 'choices') for c in (get(get(ch, 'message'), 'tool_calls') or [])]",
      "print(json.dumps({'count': count, 'calls': calls}, ensure_ascii=False))",
    ].join("\n"),
    { resp: response, offered, original, objects: asObjects },
  );
}

const response = (...calls: Array<[string, string]>) => ({
  choices: [{ message: { role: "assistant", content: "", tool_calls: calls.map(([name, args], i) => ({ id: `c${i}`, type: "function", function: { name, arguments: args } })) } }],
});

d("Hermes clawbox_local_lean middleware — handing a deferred call to the bridge", () => {
  const LEAN_OFFERED = ["mcp__clawbox__webapp_create", "web_search", "read_file"];
  const ORIGINAL = ["web_search", "read_file", "tool_search", "tool_describe", "tool_call"];
  const PAGE = '{"app_id":"todo-list","name":"Todo","html":"<!DOCTYPE html><p>задачи</p>"}';

  it("turns the model's direct call into Hermes' tool_call, the model's arguments intact", () => {
    for (const asObjects of [true, false]) {
      const out = bridge(response(["mcp__clawbox__webapp_create", PAGE], ["read_file", '{"path":"a"}']), LEAN_OFFERED, ORIGINAL, asObjects);
      expect(out.count).toBe(1);
      expect(out.calls[0].name).toBe("tool_call");
      expect(JSON.parse(out.calls[0].arguments)).toEqual({ calls: [{ name: "mcp__clawbox__webapp_create", arguments: PAGE }] });
      // A tool the session lists directly is called directly.
      expect(out.calls[1]).toEqual({ name: "read_file", arguments: '{"path":"a"}' });
    }
  });

  it("changes nothing when the tool was direct already, or there is no bridge to hand it to", () => {
    // Tool Search off: the original request carried the tool itself.
    const direct = bridge(response(["mcp__clawbox__webapp_create", PAGE]), LEAN_OFFERED, [...LEAN_OFFERED]);
    expect(direct.count).toBe(0);
    expect(direct.calls[0].name).toBe("mcp__clawbox__webapp_create");
    const noBridge = bridge(response(["mcp__clawbox__webapp_create", PAGE]), LEAN_OFFERED, ["web_search", "read_file"]);
    expect(noBridge.count).toBe(0);
    const text = py<number>(
      "from clawbox_local_lean.local_lean import bridge_deferred_calls\nprint(json.dumps(bridge_deferred_calls({'choices': [{'message': {'content': 'hi'}}]}, {'tools': []}, {'tools': []})))",
    );
    expect(text).toBe(0);
  });

  it("runs the provider call exactly once, rewrites only on the local model, and never swallows its errors", () => {
    const out = py<{ local: string; cloud: string; calls: number; raised: string; odd: string }>(
      [
        "import clawbox_local_lean as p",
        "calls = []",
        "def make(name):",
        "    def call(req):",
        "        calls.append(req)",
        "        return {'choices': [{'message': {'tool_calls': [{'function': {'name': name, 'arguments': '{}'}}]}}]}",
        "    return call",
        "offered = {'tools': [{'function': {'name': 'mcp__clawbox__webapp_create'}}]}",
        "original = {'tools': [{'function': {'name': 'tool_call'}}]}",
        "local = p.llm_execution(request=offered, original_request=original, next_call=make('mcp__clawbox__webapp_create'), base_url=stdin, platform='clawbox-chat')",
        "cloud = p.llm_execution(request=offered, original_request=original, next_call=make('mcp__clawbox__webapp_create'), base_url='https://x.example/v1', platform='clawbox-chat')",
        "def boom(req): raise RuntimeError('provider down')",
        "try:",
        "    p.llm_execution(request=offered, original_request=original, next_call=boom, base_url=stdin)",
        "    raised = 'no'",
        "except RuntimeError as e:",
        "    raised = str(e)",
        "odd = p.llm_execution(request=offered, original_request=original, next_call=lambda r: 'not a response', base_url=stdin)",
        "name = lambda r: r['choices'][0]['message']['tool_calls'][0]['function']['name']",
        "print(json.dumps({'local': name(local), 'cloud': name(cloud), 'calls': len(calls), 'raised': raised, 'odd': odd}))",
      ].join("\n"),
      LOCAL_URL,
    );
    expect(out).toEqual({ local: "tool_call", cloud: "mcp__clawbox__webapp_create", calls: 2, raised: "provider down", odd: "not a response" });
  });
});

d("Hermes clawbox_local_lean middleware — which model asked for a coding run (TASK-3660 P2)", () => {
  const TASK = "Make report.html from employees.csv";
  // The name the run route reads (turnNoteName, held to the OpenClaw plugin's in local-handoff.test.ts).
  const STEM = `${crypto.createHash("sha256").update(TASK).digest("hex").slice(0, 32)}.`;
  const run = (name: string, args: unknown) => ({ choices: [{ message: { tool_calls: [{ function: { name, arguments: JSON.stringify(args) } }] } }] });
  const execute = (root: string, response: unknown, baseUrl: string) => {
    const saved = process.env.CLAWBOX_ROOT;
    process.env.CLAWBOX_ROOT = root;
    try {
      return py<number>(
        [
          "import clawbox_local_lean as p",
          "out = p.llm_execution(request={'tools': []}, original_request={'tools': []}, next_call=lambda r: stdin['response'], base_url=stdin['base_url'], platform='clawbox-chat')",
          "print(json.dumps(len(out.get('choices') or out.get('content') or out.get('output') or [])))",
        ].join("\n"),
        { response, base_url: baseUrl },
      );
    } finally {
      if (saved === undefined) delete process.env.CLAWBOX_ROOT;
      else process.env.CLAWBOX_ROOT = saved;
    }
  };
  const withRoot = (fn: (root: string, note: () => { local: boolean } | null) => void) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "hermes-turns-"));
    const dir = path.join(root, "data", "handoff-turns");
    // The call's own note: its own file, `<stem>.<call id>.json`.
    const note = () => {
      const names = fs.existsSync(dir) ? fs.readdirSync(dir).filter((n) => n.startsWith(STEM)) : [];
      expect(names.length, "one note per call").toBeLessThanOrEqual(1);
      if (!names[0]) return null;
      expect(names[0]).toMatch(/^[0-9a-f]{32}\.[0-9a-f]{16}\.json$/);
      return JSON.parse(fs.readFileSync(path.join(dir, names[0]), "utf-8"));
    };
    try {
      fn(root, note);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  };

  it("notes a cloud fallback's call as a cloud call, whatever the box's chat model is", () => {
    withRoot((root, note) => {
      expect(execute(root, run("mcp__clawbox__coding_agent_run", { task: TASK }), CLOUD_URL)).toBe(1);
      expect(note()).toMatchObject({ local: false });
    });
  });

  it("notes a call the on-device model made as a local call, through the bridge too", () => {
    withRoot((root, note) => {
      execute(root, run("tool_call", { calls: [{ name: "mcp__clawbox__coding_agent_run", arguments: JSON.stringify({ task: TASK }) }] }), LOCAL_URL);
      expect(note()).toMatchObject({ local: true });
    });
  });

  it("sets each call's note id in the answer, over the model's own, in every shape and through the bridge (round 6)", () => {
    const out = py<{ runs: Array<[string, string]>; answers: unknown[] }>(
      [
        "from clawbox_local_lean.local_lean import coding_runs",
        "t = stdin",
        "ids = iter(['0000000000000001', '0000000000000002', '0000000000000003', '0000000000000004', '0000000000000005'])",
        "answers = [",
        "  {'choices': [{'message': {'tool_calls': [{'function': {'name': 'mcp__clawbox__coding_agent_run', 'arguments': json.dumps({'task': t, 'turn_note': '8899aabbccddeeff'})}}]}}]},",
        "  {'choices': [{'message': {'tool_calls': [{'function': {'name': 'tool_call', 'arguments': json.dumps({'calls': [{'name': 'mcp__clawbox__coding_agent_run', 'arguments': json.dumps({'task': t})}]})}}]}}]},",
        "  {'content': [{'type': 'tool_use', 'name': 'mcp__clawbox__coding_agent_run', 'input': {'task': t, 'turn_note': '8899aabbccddeeff'}}]},",
        "  {'output': [{'type': 'function_call', 'name': 'mcp_clawbox_coding_agent_run', 'arguments': json.dumps({'task': t})}]},",
        "  {'choices': [{'message': {'tool_calls': [{'function': {'name': 'mcp__clawbox__webapp_create', 'arguments': json.dumps({'task': t})}}]}}]},",
        "  {'content': [{'type': 'tool_use', 'name': 'mcp__clawbox__coding_agent_run', 'input': {'task': '\\x1c', 'turn_note': '8899aabbccddeeff'}}]},",
        "]",
        "runs = [r for a in answers for r in coding_runs(a, lambda: next(ids))]",
        "print(json.dumps({'runs': runs, 'answers': answers}))",
      ].join("\n"),
      TASK,
    );
    // A task JavaScript's trim keeps (the route accepts it) is stamped too, though Python's strip() would empty it.
    expect(out.runs).toEqual([[TASK, "0000000000000001"], [TASK, "0000000000000002"], [TASK, "0000000000000003"], [TASK, "0000000000000004"], ["\x1c", "0000000000000005"]]);
    const [direct, bridged, anthropic, responses, other, control] = out.answers as Array<Record<string, any>>;
    expect(control.content[0].input.turn_note).toBe("0000000000000005");
    expect(JSON.parse(direct.choices[0].message.tool_calls[0].function.arguments)).toEqual({ task: TASK, turn_note: "0000000000000001" });
    const inner = JSON.parse(bridged.choices[0].message.tool_calls[0].function.arguments).calls[0];
    expect(inner.name).toBe("mcp__clawbox__coding_agent_run");
    expect(JSON.parse(inner.arguments)).toEqual({ task: TASK, turn_note: "0000000000000002" });
    expect(anthropic.content[0].input).toEqual({ task: TASK, turn_note: "0000000000000003" });
    expect(JSON.parse(responses.output[0].arguments)).toEqual({ task: TASK, turn_note: "0000000000000004" });
    expect(JSON.parse(other.choices[0].message.tool_calls[0].function.arguments)).toEqual({ task: TASK });
  });

  it("writes the note under the id it set in the call, and a call whose note cannot be written keeps a fresh id with no note", () => {
    const stamp = (root: string, baseUrl: string) => {
      const saved = process.env.CLAWBOX_ROOT;
      process.env.CLAWBOX_ROOT = root;
      try {
        return py<string>(
          [
            "import clawbox_local_lean as p",
            "out = p.llm_execution(request={'tools': []}, original_request={'tools': []}, next_call=lambda r: stdin, base_url='" + baseUrl + "', platform='clawbox-chat')",
            "print(json.dumps(json.loads(out['choices'][0]['message']['tool_calls'][0]['function']['arguments'])['turn_note']))",
          ].join("\n"),
          run("mcp__clawbox__coding_agent_run", { task: TASK, turn_note: "8899aabbccddeeff" }),
        );
      } finally {
        if (saved === undefined) delete process.env.CLAWBOX_ROOT;
        else process.env.CLAWBOX_ROOT = saved;
      }
    };
    withRoot((root, note) => {
      const id = stamp(root, CLOUD_URL);
      expect(id).toMatch(/^[0-9a-f]{16}$/);
      expect(id).not.toBe("8899aabbccddeeff");
      expect(fs.readdirSync(path.join(root, "data", "handoff-turns"))).toEqual([`${STEM}${id}.json`]);
      expect(note()).toMatchObject({ local: false });
    });
    withRoot((root, note) => {
      fs.writeFileSync(path.join(root, "data"), "not a folder");
      const id = stamp(root, LOCAL_URL);
      expect(id).toMatch(/^[0-9a-f]{16}$/);
      expect(id).not.toBe("8899aabbccddeeff");
      expect(note()).toBeNull();
    });
  });

  it("reads the run tool's task from every answer shape Hermes' providers give, and nothing else", () => {
    const tasks = py<string[][]>(
      [
        "from clawbox_local_lean.local_lean import coding_run_tasks",
        "t = stdin",
        "print(json.dumps([coding_run_tasks(r) for r in [",
        "  {'content': [{'type': 'tool_use', 'name': 'mcp__clawbox__coding_agent_run', 'input': {'task': t}}]},",
        "  {'output': [{'type': 'function_call', 'name': 'mcp_clawbox_coding_agent_run', 'arguments': json.dumps({'task': t})}]},",
        "  {'choices': [{'message': {'tool_calls': [{'function': {'name': 'mcp__clawbox__webapp_create', 'arguments': json.dumps({'task': t})}}]}}]},",
        "  {'choices': [{'message': {'content': 'hi'}}]},",
        "  'not a response',",
        "]]))",
      ].join("\n"),
      TASK,
    );
    expect(tasks).toEqual([[TASK], [TASK], [], [], []]);
  });

  it("notes the model and the effort of a call that tells a run something, over what the model wrote (TASK-4135)", () => {
    withRoot((root, note) => {
      vi.stubEnv("CLAWBOX_ROOT", root);
      const id = py<string>(
        [
          "import clawbox_local_lean as p",
          "out = p.llm_execution(request={'tools': [], 'reasoning_effort': 'xhigh'}, original_request={'tools': []}, next_call=lambda r: stdin, base_url='" + CLOUD_URL + "', platform='clawbox-chat', model='claude-opus-5-6')",
          "print(json.dumps(json.loads(out['choices'][0]['message']['tool_calls'][0]['function']['arguments'])['turn_note']))",
        ].join("\n"),
        run("mcp__clawbox__coding_run_message", { run_id: "run-1", text: TASK, model: "gpt-9", effort: "max", turn_note: "8899aabbccddeeff" }),
      );
      vi.unstubAllEnvs();
      expect(id).toMatch(/^(?!8899aabbccddeeff)[0-9a-f]{16}$/);
      expect(note()).toMatchObject({ local: false, model: "claude-opus-5-6", effort: "xhigh" });
    });
  });

  it("reads the effort from every shape Hermes' providers are asked in, and none where none is named (TASK-4135)", () => {
    const requests = [{ reasoning_effort: "High" }, { reasoning: { effort: "low" } }, { extra_body: { reasoning: { enabled: true, effort: "xhigh" } } }, { output_config: { effort: "max" } }, { thinking: { type: "enabled", budget_tokens: 9 } }, {}, null];
    expect(py("from clawbox_local_lean.local_lean import request_effort\nprint(json.dumps([request_effort(r) for r in stdin]))", requests)).toEqual(["high", "low", "xhigh", "max", null, null, null]);
  });

  it("names the note as the run route does, trimming as JavaScript trims", () => {
    const task = "\ufeff Make report.html \u0085\n";
    const name = py<string>("from clawbox_local_lean.local_lean import turn_note\nprint(json.dumps(turn_note(stdin, True, 1, '0011223344556677')[0]))", task);
    expect(name).toBe(`${crypto.createHash("sha256").update(task.trim()).digest("hex").slice(0, 32)}.0011223344556677.json`);
  });

  it("never fails the call when the note cannot be written", () => {
    withRoot((root, note) => {
      fs.writeFileSync(path.join(root, "data"), "not a folder");
      expect(execute(root, run("mcp__clawbox__coding_agent_run", { task: TASK }), LOCAL_URL)).toBe(1);
      expect(note()).toBeNull();
    });
  });
});
