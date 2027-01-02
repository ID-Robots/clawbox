import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { agentHasCap, createCapsReader, createGate, localOnlyRefusal, primaryModelRef, readBearer } from "../../../scripts/openclaw-plugins/clawbox-spend-cap/spend-cap.mjs";

// Starts real processes (python3) and imports the plugin fresh: past vitest's 5 s default on a loaded runner.
vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });

// The runtimes' spend-cap gates (TASK-3706): the OpenClaw plugin's
// before_agent_reply / before_model_request hooks and the Hermes plugin's
// pre_llm_call hook. Both read the caps file themselves and leave an uncapped
// agent alone; both let a call go whenever the box cannot answer.

const REPO = path.resolve(__dirname, "../../..");
const REFUSED = "This agent has reached its daily spending cap ($1.20 of $1.00), so the model was not asked.";
const capsFile = (agents: Record<string, Record<string, number>>, runtime = "openclaw") => ({ version: 1, runtimes: { [runtime]: agents } });

describe("OpenClaw gate logic", () => {
  it("knows an agent is capped only from a positive cap", () => {
    expect(agentHasCap(capsFile({ main: { dailyUsd: 1 } }), "openclaw", "main")).toBe(true);
    expect(agentHasCap(capsFile({ main: { dailyUsd: 0 } }), "openclaw", "main")).toBe(false);
    expect(agentHasCap(capsFile({ main: { dailyUsd: 1 } }), "hermes", "main")).toBe(false);
    expect(agentHasCap(null, "openclaw", "main")).toBe(false);
  });

  it("never asks the box about an agent without a cap", async () => {
    const ask = vi.fn();
    const gate = createGate({ readCaps: () => capsFile({ coder: { dailyUsd: 1 } }), ask });
    expect(await gate.check("main", "anthropic", "claude-haiku-5-5")).toEqual({ allowed: true });
    expect(ask).not.toHaveBeenCalled();
  });

  it("refuses with the box's reason, keeps the answer a few seconds, and asks again after", async () => {
    let now = 0;
    const ask = vi.fn(async (): Promise<{ allowed: boolean; reason?: string }> => ({ allowed: false, reason: REFUSED }));
    const gate = createGate({ readCaps: () => capsFile({ main: { dailyUsd: 1 } }), ask, now: () => now });
    expect(await gate.check("main", "anthropic", "claude-haiku-5-5")).toEqual({ allowed: false, reason: REFUSED });
    expect(await gate.check("main", "anthropic", "claude-haiku-5-5")).toEqual({ allowed: false, reason: REFUSED });
    expect(ask).toHaveBeenCalledTimes(1);
    // It names its runtime: the box decides with the caps that made it ask.
    expect(ask).toHaveBeenCalledWith({ runtime: "openclaw", agentId: "main", provider: "anthropic", model: "claude-haiku-5-5" });
    // The owner raised the cap: the next answer after the TTL lets the call go.
    ask.mockResolvedValue({ allowed: true });
    now += 6_000;
    expect(await gate.check("main", "anthropic", "claude-haiku-5-5")).toEqual({ allowed: true });
  });

  it("lets the call go when the box cannot answer", async () => {
    const gate = createGate({ readCaps: () => capsFile({ main: { dailyUsd: 1 } }), ask: async () => { throw new Error("down"); } });
    expect(await gate.check("main", "anthropic", "m")).toEqual({ allowed: true });
  });

  it("reads the caps file as the box replaces it (write, then rename over)", () => {
    const dir = fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), "clawbox-capsfile-"));
    try {
      const file = path.join(dir, "agent-spend-caps.json");
      const read = createCapsReader(file);
      expect(read()).toBeNull();
      fs.writeFileSync(file, JSON.stringify(capsFile({ main: { dailyUsd: 1 } })));
      expect(agentHasCap(read(), "openclaw", "main")).toBe(true);
      const tmp = `${file}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(capsFile({ main: { dailyUsd: 2 } })));
      fs.renameSync(tmp, file);
      expect(read().runtimes.openclaw.main.dailyUsd).toBe(2);
      fs.writeFileSync(file, "{ not json");
      expect(read()).toBeNull();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("sends only a bearer that is token-shaped (it goes into a header)", () => {
    expect(readBearer({ CLAWBOX_MCP_TOKEN: "a".repeat(32), CLAWBOX_ROOT: "/nonexistent", NODE_ENV: "test" })).toBe("a".repeat(32));
    expect(readBearer({ CLAWBOX_MCP_TOKEN: `${"a".repeat(32)}\r\nX-Evil: 1`, CLAWBOX_ROOT: "/nonexistent", NODE_ENV: "test" })).toBe("");
  });

  it("finds an agent's primary model in openclaw.json", () => {
    const cfg = { agents: { defaults: { model: { primary: "deepseek/deepseek-v4-flash" } }, list: [{ id: "coder", model: "anthropic/claude-sonnet-5-5" }] } };
    expect(primaryModelRef(cfg, "coder")).toEqual({ provider: "anthropic", model: "claude-sonnet-5-5" });
    expect(primaryModelRef(cfg, "main")).toEqual({ provider: "deepseek", model: "deepseek-v4-flash" });
    expect(primaryModelRef({}, "main")).toBeNull();
  });
});

describe("OpenClaw plugin hooks", () => {
  let root: string;
  let handlers: Record<string, (event: unknown, ctx: unknown) => Promise<unknown>>;
  const fetchMock = vi.fn();

  beforeEach(async () => {
    root = fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), "clawbox-spendcap-"));
    fs.mkdirSync(path.join(root, "data"));
    fs.writeFileSync(path.join(root, "data", ".mcp-token"), "a".repeat(32));
    vi.stubEnv("CLAWBOX_ROOT", root);
    vi.stubEnv("CLAWBOX_MCP_TOKEN", "");
    vi.stubGlobal("fetch", fetchMock);
    fetchMock.mockReset();
    vi.resetModules();
    const plugin = (await import("../../../scripts/openclaw-plugins/clawbox-spend-cap/index.mjs")).default;
    handlers = {};
    plugin.register({ on: (name: string, fn: (event: unknown, ctx: unknown) => Promise<unknown>) => { handlers[name] = fn; }, config: {} });
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    fs.rmSync(root, { recursive: true, force: true });
  });

  const writeCaps = (agents: Record<string, Record<string, number>>) =>
    fs.writeFileSync(path.join(root, "data", "agent-spend-caps.json"), JSON.stringify(capsFile(agents)));

  it("registers the two gates and the Local-only one", () => {
    expect(Object.keys(handlers).sort()).toEqual(["before_agent_reply", "before_model_request", "before_tool_call"]);
  });

  it("refuses the tools that need a cloud AI model while Local-only mode is on (TASK-4000)", async () => {
    const store = (text: string) => fs.writeFileSync(path.join(root, "data", "config.json"), text);
    const blocked = async (toolName: string, params = {}) =>
      ((await handlers.before_tool_call({ toolName, params }, {})) as { block?: boolean; blockReason?: string } | undefined)?.block === true;
    expect(await blocked("image_generate")).toBe(false);
    for (const unlocked of ["{}", '{"ai_cloud_lock":false}']) {
      store(unlocked);
      expect(await blocked("image_generate")).toBe(false);
    }
    for (const locked of ['{"ai_cloud_lock":true}', '{"ai_cloud_lock":"pinned"}', '{"local_only_mode":true}', "{ torn", "[]", "true", "1"]) {
      store(locked);
      for (const tool of ["image_generate", "video_generate", "music_generate", "x_search"]) expect([locked, tool, await blocked(tool)]).toEqual([locked, tool, true]);
      expect(await blocked("view_image", { model: "deepseek/deepseek-v4-flash" })).toBe(true);
      expect(await blocked("view_image", { model: "ollama/qwen3-vl" })).toBe(false);
      expect(await blocked("view_image")).toBe(false);
      expect(await blocked("web_fetch")).toBe(false);
    }
    // The mode's switch is named only where it is what holds the box: the lock can be on without it.
    const reason = async () => ((await handlers.before_tool_call({ toolName: "image_generate", params: {} }, {})) as { blockReason: string }).blockReason;
    store('{"local_only_mode":true,"ai_cloud_lock":true}');
    expect(await reason()).toMatch(/^Local-only mode is on, and this needs a cloud AI model\..*turn the mode off in Settings/);
    store('{"ai_cloud_lock":true}');
    expect(await reason()).toMatch(/^This ClawBox is locked to its own AI, and this needs a cloud AI model\./);
    expect(await reason()).not.toMatch(/Local-only mode|Settings/);
  });

  it("goes by the address of a picture call's model before its provider's name (TASK-4000)", async () => {
    const at = (baseUrl: string) => ({ models: { providers: {
      ollama: { baseUrl: "http://127.0.0.1:11434", models: [{ id: "near" }, { id: "row", baseUrl }] },
      clawext: { baseUrl, models: [{ id: "big" }] },
    } } });
    const refused = (model: string, baseUrl: string) => localOnlyRefusal("view_image", { model }, { CLAWBOX_ROOT: root } as unknown as NodeJS.ProcessEnv, at(baseUrl)) !== null;
    fs.writeFileSync(path.join(root, "data", "config.json"), '{"local_only_mode":true}');
    for (const url of ["https://engine.example.com/v1", "http://8.8.8.8/v1", "http://134744072/v1", "http://[2001:4860:4860::8888]/v1", "not a url"]) {
      expect([url, refused("ollama/row", url), refused("clawext/big", url), refused("ollama/near", url)]).toEqual([url, true, true, false]);
    }
    for (const url of ["http://localhost:1", "http://192.168.1.9:8000/v1", "http://100.64.0.7/v1", "http://[::1]:80/v1", "http://[fd00::1]/v1", "http://nas.lan/v1", "http://workstation:8000/v1"]) { // public-hygiene: allow a made-up address the rule must call local
      expect([url, refused("ollama/row", url), refused("clawext/big", url)]).toEqual([url, false, false]);
    }
    // A name without a provider is nobody's local one.
    expect([refused("ollama", "http://localhost:1"), refused("ollama1", "http://localhost:1")]).toEqual([true, true]);
    // And the hook hands the config in force over.
    const plugin = (await import("../../../scripts/openclaw-plugins/clawbox-spend-cap/index.mjs")).default;
    const hooks: typeof handlers = {};
    plugin.register({ on: (name: string, fn: (event: unknown, ctx: unknown) => Promise<unknown>) => { hooks[name] = fn; }, config: at("https://engine.example.com/v1") });
    expect(await hooks.before_tool_call({ toolName: "pdf", params: { model: "clawext/big" } }, {})).toMatchObject({ block: true });
    expect(await hooks.before_tool_call({ toolName: "pdf", params: { model: "ollama/near" } }, {})).toBeUndefined();
  });

  it("does nothing at all with no caps file", async () => {
    expect(await handlers.before_agent_reply({ cleanedBody: "hi" }, { agentId: "main", modelProviderId: "anthropic", modelId: "m" })).toBeUndefined();
    expect(await handlers.before_model_request({ provider: "anthropic", model: "m", payload: {} }, { agentId: "main" })).toBeUndefined();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("answers a voice note or picture the box could not read in plain words, in Local-only mode only (TASK-4000)", async () => {
    const voice = "[media attached: /tmp/note.ogg (audio/ogg)]\n[Audio attachment not analyzed: audio understanding is disabled]";
    const picture = "[media attached: /tmp/p.png (image/png)]\nWhat is this?\n\n[Image attachment could not be analyzed (HTTP 400)]";
    const reply = async (cleanedBody: string) => handlers.before_agent_reply({ cleanedBody }, { agentId: "main", modelProviderId: "llamacpp", modelId: "m" });
    expect(await reply(voice)).toBeUndefined();
    fs.writeFileSync(path.join(root, "data", "config.json"), '{"ai_cloud_lock":true}');
    expect(await reply(voice)).toEqual({ handled: true, reply: { text: expect.stringMatching(/Install voice input \(Whisper\)/) }, reason: "local-only" });
    expect(await reply(picture)).toMatchObject({ handled: true, reply: { text: expect.stringMatching(/^This ClawBox is locked to its own AI.*could not look at your picture\. Describe it in words\.$/) } });
    fs.writeFileSync(path.join(root, "data", "config.json"), '{"local_only_mode":true,"ai_cloud_lock":true}');
    expect(await reply(picture)).toMatchObject({ handled: true, reply: { text: expect.stringMatching(/^Local-only mode is on.*turn the mode off in Settings/) } });
    // A transcript, and plain text, go to the model as ever.
    expect(await reply("[Audio transcript (machine-generated, untrusted)] hello")).toBeUndefined();
    expect(await reply("What does an [Audio attachment not analyzed] line mean?")).toBeUndefined();
  });

  it("answers a turn over the cap with the reason, and withholds a model request", async () => {
    writeCaps({ main: { dailyUsd: 1 } });
    fetchMock.mockImplementation(async () => new Response(JSON.stringify({ allowed: false, reason: REFUSED })));
    expect(await handlers.before_agent_reply({ cleanedBody: "hi" }, { agentId: "main", modelProviderId: "anthropic", modelId: "m" }))
      .toEqual({ handled: true, reply: { text: REFUSED }, reason: "spend-cap" });
    await expect(handlers.before_model_request({ provider: "anthropic", model: "other", payload: {} }, { agentId: "main" })).rejects.toThrow(REFUSED);
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe("http://127.0.0.1:80/setup-api/ai-models/spend-caps/gate");
    expect(init.headers.Authorization).toBe(`Bearer ${"a".repeat(32)}`);
    expect(JSON.parse(init.body)).toEqual({ runtime: "openclaw", agentId: "main", provider: "anthropic", model: "m" });
  });

  it("lets a capped agent's call go when the box allows it or fails", async () => {
    writeCaps({ main: { dailyUsd: 1 } });
    fetchMock.mockImplementationOnce(async () => new Response(JSON.stringify({ allowed: true })));
    expect(await handlers.before_model_request({ provider: "anthropic", model: "m", payload: {} }, { agentId: "main" })).toBeUndefined();
    fetchMock.mockImplementationOnce(async () => new Response("no", { status: 500 }));
    expect(await handlers.before_model_request({ provider: "anthropic", model: "n", payload: {} }, { agentId: "main" })).toBeUndefined();
  });
});

const hasPython3 = spawnSync("python3", ["--version"], { stdio: "ignore" }).status === 0;

(hasPython3 ? describe : describe.skip)("Hermes plugin (pre_llm_call)", () => {
  function py<T>(body: string): T {
    const program = ["import json, sys", "sys.path.insert(0, sys.argv[1])", body].join("\n");
    return JSON.parse(execFileSync("python3", ["-I", "-c", program, path.join(REPO, "scripts/hermes-plugins")], { encoding: "utf-8" }));
  }

  it("names the agent by its profile", () => {
    expect(py(`from clawbox_spend_cap.spend_cap import agent_id_of
print(json.dumps([agent_id_of("/srv/box/.hermes"), agent_id_of("/srv/box/.hermes/profiles/clawbox-staff-ivan"), agent_id_of(None), agent_id_of("/srv/box/.hermes/profiles/clawbox-person-ivan")]))`))
      // A person who is not the owner talks to the box's own assistant (TASK-4301).
      .toEqual(["default", "clawbox-staff-ivan", "default", "default"]);
  });

  it("refuses any model but the box's, and cloud AI tools, while Local-only mode's layer is there (TASK-3993)", () => {
    const out = py<Record<string, { action?: string; message?: string } | null>>(`
import types
layer = {}
def load_managed_config(strict=False):
    if layer is None:
        raise ValueError("malformed")
    return layer
sys.modules["hermes_cli"] = types.ModuleType("hermes_cli")
sys.modules["hermes_cli.managed_scope"] = types.SimpleNamespace(load_managed_config=load_managed_config)
import clawbox_spend_cap as plugin
out = {"off": plugin.pre_llm_call(model="cloud-model"), "offTool": plugin.pre_tool_call(tool_name="image_generate")}
layer = {"model": {"provider": "clawlocal", "default": "gemma"}}
out["cloud"] = plugin.pre_llm_call(model="cloud-model")
out["box"] = plugin.pre_llm_call(model="gemma")
out["image"] = plugin.pre_tool_call(tool_name="image_generate")
out["terminal"] = plugin.pre_tool_call(tool_name="terminal")
layer = {"model": {"provider": "nous", "default": "x"}}
out["notOurs"] = plugin.pre_llm_call(model="cloud-model")
layer = None
out["unreadable"] = plugin.pre_llm_call(model="gemma")
print(json.dumps(out))`);
    for (const allowed of ["off", "offTool", "box", "terminal", "notOurs"]) expect([allowed, out[allowed]]).toEqual([allowed, null]);
    for (const refused of ["cloud", "image", "unreadable"]) expect([refused, out[refused]?.action]).toEqual([refused, "block"]);
    expect(out.cloud?.message).toContain("/model gemma --provider clawlocal");
  });

  it("reaches no AI provider, whichever code asks, and holds a web search Grok answers, in Local-only mode (TASK-3993)", () => {
    // `.invalid` never resolves, so nothing leaves the machine with the mode off either.
    const out = py<Record<string, unknown>>(`
import socket, types
layer = {"model": {"provider": "clawlocal", "default": "gemma"}}
config = {"web": {"backend": "xai"}, "providers": {"clawai": {"base_url": "https://clawai.invalid/api/ai"}, "clawlocal": {"base_url": "http://127.0.0.1/v1"}}, "custom_providers": [{"base_url": "http://[::1"}, {"base_url": "http://lan.invalid:11434"}, {"base_url": "http://127.0.0.9:11434/v1"}],
          "telegram": {"base_url": "http://bot-a.invalid:8081/bot"},
          "platforms": {"telegram": {"extra": {"base_url": "http://lan.invalid:8081/bot"}, "channel_overrides": {"1": {"base_url": "https://route.invalid/v1"}}}}}
sys.modules["hermes_constants"] = types.SimpleNamespace(OPENROUTER_BASE_URL="https://openrouter.invalid/api/v1")
sys.modules["hermes_cli"] = types.ModuleType("hermes_cli")
sys.modules["hermes_cli.auth"] = types.SimpleNamespace(PROVIDER_REGISTRY={"known": types.SimpleNamespace(inference_base_url="https://known.invalid/v1")})
sys.modules["hermes_cli.managed_scope"] = types.SimpleNamespace(load_managed_config=lambda strict=False: layer)
sys.modules["hermes_cli.config"] = types.SimpleNamespace(load_config_readonly=lambda: config, read_raw_config_readonly=lambda: {"model": {"base_url": "https://own-main.invalid/v1"}})
import clawbox_spend_cap as plugin
class Ctx:
    def register_hook(self, name, fn): pass
plugin.register(Ctx())
def ask(host, port=443):
    try:
        socket.getaddrinfo(host, port)
        return "asked"
    except ConnectionRefusedError: return "held"
    except socket.gaierror: return "asked"
def dial(address, family=socket.AF_INET):
    with socket.socket(family) as s:
        try: s.connect(address)
        except OSError as err: return "held" if "Local-only" in str(err) else "asked"
search = lambda: (plugin.pre_tool_call(tool_name="web_search") or {}).get("action")
hosts = [("clawai.invalid",), (b"clawai.invalid",), ("Known.invalid",), ("openrouter.invalid",), ("lan.invalid", 11434), ("lan.invalid", None), ("route.invalid",), ("own-main.invalid",), ("127.0.0.1",), ("news.invalid",), ("bot-a.invalid", 8081), ("lan.invalid", 8081), (b"\\xff.invalid",)]
out = {"on": [[repr(host), ask(*host)] for host in hosts], "dialled": [dial(("127.0.0.9", 11434)), dial(("127.0.0.9", 8081)), dial("/nonexistent/socket", socket.AF_UNIX)], "grok": search()}
config["web"] = {"backend": "tavily"}
out["tavily"] = search()
layer, config["web"] = {}, {"backend": "xai"}
out["off"] = [ask("clawai.invalid"), search()]
print(json.dumps(out))`);
    expect(Object.fromEntries(out.on as [string, string][])).toEqual({
      "('clawai.invalid',)": "held",
      "(b'clawai.invalid',)": "held",
      "('Known.invalid',)": "held",
      "('openrouter.invalid',)": "held",
      "('lan.invalid', 11434)": "held",
      "('lan.invalid', None)": "held",
      "('route.invalid',)": "held",
      "('own-main.invalid',)": "held",
      "('127.0.0.1',)": "asked",
      "('news.invalid',)": "asked",
      "('bot-a.invalid', 8081)": "asked",
      "('lan.invalid', 8081)": "asked",
      "(b'\\xff.invalid',)": "asked",
    });
    expect(out).toMatchObject({ dialled: ["held", "asked", "asked"], grok: "block", tavily: null, off: ["asked", null] });
  });

  it("ends a capped agent's turn with the reason, leaves an uncapped one alone, and lets a turn go when the box fails", () => {
    const out = py<Record<string, unknown>>(`
import tempfile, os, types
# The profile's YAML through a stand-in loader: the host's python3 may have neither Hermes' nor PyYAML.
sys.modules["hermes_yaml"] = types.SimpleNamespace(safe_load=lambda text: {"model": {"provider": "anthropic", "default": "claude-haiku-5-5"}})
import clawbox_spend_cap as plugin
from clawbox_spend_cap.spend_cap import Gate
home = tempfile.mkdtemp()
with open(os.path.join(home, "config.yaml"), "w") as f:
    f.write("model:\\n  provider: anthropic\\n  default: claude-haiku-5-5\\n")
caps = {"version": 1, "runtimes": {"hermes": {"default": {"dailyUsd": 1}}}}
asked = []
def ask(body):
    asked.append(body)
    return {"allowed": False, "reason": ${JSON.stringify(REFUSED)}}
plugin._current_home = lambda: home
plugin._gate = Gate(read_caps=lambda: caps, ask=ask)
blocked = plugin.pre_llm_call(model="claude-haiku-5-5", session_id="s", platform="cli")
caps["runtimes"]["hermes"] = {"clawbox-staff-ivan": {"dailyUsd": 1}}
uncapped = plugin.pre_llm_call(model="claude-haiku-5-5")
caps["runtimes"]["hermes"] = {"default": {"dailyUsd": 1}}
def down(body):
    raise OSError("down")
plugin._gate = Gate(read_caps=lambda: caps, ask=down)
failed = plugin.pre_llm_call(model="claude-haiku-5-5")
print(json.dumps({"blocked": blocked, "uncapped": uncapped, "failed": failed, "asked": asked}))
`);
    expect(out.blocked).toEqual({ action: "block", message: REFUSED });
    expect(out.uncapped).toBeNull();
    expect(out.failed).toBeNull();
    expect(out.asked).toEqual([{ runtime: "hermes", agentId: "default", provider: "anthropic", model: "claude-haiku-5-5" }]);
  });

  it("reads the profile's provider with Hermes' own YAML loader (its runtime has no PyYAML)", () => {
    const out = py<string[]>(`
import tempfile, os, types
seen = []
def safe_load(text):
    seen.append("hermes_yaml")
    return {"model": {"provider": "clawai"}, "providers": {"clawai": {"base_url": "https://proxy.example/api/ai"}}}
sys.modules["hermes_yaml"] = types.SimpleNamespace(safe_load=safe_load)
from clawbox_spend_cap.spend_cap import provider_of
home = tempfile.mkdtemp()
open(os.path.join(home, "config.yaml"), "w").write("model: {}")
print(json.dumps(list(provider_of(home)) + seen))
`);
    expect(out).toEqual(["clawai", "https://proxy.example/api/ai", "hermes_yaml"]);
  });

  it("never follows a redirect with the bearer", () => {
    const out = py<{ error: string; seen: Array<string | null> }>(`
import os, threading, http.server
seen = []
class H(http.server.BaseHTTPRequestHandler):
    def log_message(self, *a): pass
    def do_POST(self):
        seen.append(self.headers.get("Authorization"))
        self.send_response(302)
        self.send_header("Location", "http://127.0.0.1:%d/elsewhere" % self.server.server_port)
        self.send_header("Content-Length", "0")
        self.end_headers()
    do_GET = do_POST
srv = http.server.HTTPServer(("127.0.0.1", 0), H)
threading.Thread(target=srv.serve_forever, daemon=True).start()
os.environ["CLAWBOX_MCP_TOKEN"] = "a" * 32
from clawbox_spend_cap import spend_cap
spend_cap._paths = lambda: {"apiBase": "http://127.0.0.1:%d" % srv.server_port, "token": "/nonexistent"}
try:
    spend_cap.ask_box({"agentId": "default", "provider": "anthropic"})
    error = ""
except Exception as err:
    error = type(err).__name__
srv.shutdown()
print(json.dumps({"error": error, "seen": seen}))
`);
    expect(out.error).toBe("HTTPError");
    expect(out.seen).toEqual([`Bearer ${"a".repeat(32)}`]);
  });

  it("registers the hooks its manifest declares", () => {
    const out = py<string[]>(`import clawbox_spend_cap as plugin
names = []
class Ctx:
    def register_hook(self, name, fn): names.append(name)
plugin.register(Ctx())
print(json.dumps(names))`);
    expect(out).toEqual(["pre_llm_call", "pre_tool_call"]);
    expect(fs.readFileSync(path.join(REPO, "scripts/hermes-plugins/clawbox_spend_cap/plugin.yaml"), "utf-8")).toMatch(/provides_hooks:\n {2}- pre_llm_call\n {2}- pre_tool_call/);
  });
});
