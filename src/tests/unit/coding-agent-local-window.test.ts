/**
 * A coding run on the box's own engine holds llama.cpp at the window Claude
 * Code needs (TASK-3660 P7) — end to end, through the real runner and a fake
 * harness.
 *
 * The chat's own llama.cpp window is 32k on OpenClaw, under the floor a Claude
 * Code run needs (MIN_LOCAL_CODING_CONTEXT_TOKENS, 64k), so every `local` run
 * on such a box was refused "window too small". What must hold now: a `local`
 * run starts on the box's llama.cpp, the server is raised to the floor for the
 * run's length (the size the next wake starts it at, and the window the
 * engine's route answers within), the box's own window is back once the
 * run has ended, and the run is handed none of ClawBox AI's cloud pictures or
 * clips.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fs from "fs";
import os from "os";
import path from "path";
import { saveEnv } from "@/tests/helpers/env";
import { readFirstTurn } from "@/tests/helpers/fake-harness";

vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });

vi.mock("@/lib/coding-agent-notify", () => ({
  announceCodingAgent: vi.fn(async () => undefined),
  announceCodingRunToChat: vi.fn(async () => undefined),
  announceAnthropicLimit: vi.fn(async () => undefined),
}));
vi.mock("@/lib/mem-available", () => ({ memAvailableMb: vi.fn(async () => 8000) }));
vi.mock("@/lib/project-icon", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/project-icon")>()),
  ensureProjectIcon: vi.fn(async () => ({ icon: "skipped", favicon: false })),
}));

let lib: typeof import("@/lib/coding-agent");
let llamacpp: typeof import("@/lib/llamacpp");
let engine: typeof import("@/lib/local-engine");
let route: typeof import("@/lib/local-anthropic-route");
let base: string;
let root: string;
let binDir: string;
let restore: () => void;

const sq = (text: string) => `'${text.replace(/'/g, "'\\''")}'`;

/** A fake claude-ds that answers once the test lets it go, so the run is caught while it runs. */
function installWrapper(): void {
  const done = JSON.stringify({ type: "result", subtype: "success", is_error: false, result: "Done.", num_turns: 1 });
  const init = JSON.stringify({ type: "system", subtype: "init", session_id: "sess-local-1", model: "gemma4-e2b-it-q4_0" });
  fs.writeFileSync(path.join(binDir, "claude"), "#!/usr/bin/env bash\nexit 0\n", { mode: 0o755 });
  fs.writeFileSync(
    path.join(binDir, "claude-ds"),
    [
      "#!/usr/bin/env bash",
      readFirstTurn(),
      `printf '%s\\n' "$CLAUDE_DS_PROVIDER" > ${sq(path.join(base, "provider"))}`,
      `printf '%s\\n' ${sq(init)}`,
      `for i in $(seq 1 200); do [ -e ${sq(path.join(base, "go"))} ] && break; sleep 0.05; done`,
      `printf '%s\\n' ${sq(done)}`,
    ].join("\n"),
    { mode: 0o755 },
  );
}

beforeEach(async () => {
  restore = saveEnv("HOME", "CLAWBOX_ROOT", "USER", "LOGNAME", "SESSION_SECRET", "CLAWBOX_MCP_TOKEN", "LLAMACPP_CONTEXT_WINDOW");
  base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "coding-agent-local-window-")));
  const home = path.join(base, "home");
  root = path.join(home, "clawbox");
  binDir = path.join(home, ".local", "bin");
  fs.mkdirSync(binDir, { recursive: true });
  fs.mkdirSync(path.join(root, "data"), { recursive: true });
  process.env.HOME = home;
  process.env.CLAWBOX_ROOT = root;
  process.env.SESSION_SECRET = "the-web-servers-secret";
  process.env.CLAWBOX_MCP_TOKEN = "the-mcp-bearer-token-value";
  process.env.LLAMACPP_CONTEXT_WINDOW = "32768";
  // The box's own Gemma on llama.cpp is its Local AI, the Coding Agent is on, and its runs may draw and speak.
  fs.writeFileSync(path.join(root, "data", "config.json"), JSON.stringify({
    coding_agent_enabled: true,
    coding_agent_generate_images: true,
    coding_agent_generate_audio: true,
    local_ai_configured: true,
    local_ai_provider: "llamacpp",
    local_ai_model: "llamacpp/gemma4-e2b-it-q4_0",
  }));
  vi.resetModules();
  lib = await import("@/lib/coding-agent");
  llamacpp = await import("@/lib/llamacpp");
  engine = await import("@/lib/local-engine");
  route = await import("@/lib/local-anthropic-route");
});

afterEach(async () => {
  await lib._resetCodingAgentStateForTests();
  restore();
  fs.rmSync(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
});

describe("a coding run on the box's own engine (TASK-3660 P7)", () => {
  it("runs on llama.cpp at the floor window for its length, and puts the box's own window back", async () => {
    installWrapper();
    const dir = path.join(root, "data", "code-projects", "payroll");
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "project.json"), JSON.stringify({ projectId: "payroll", name: "payroll" }));

    // Before: the chat's own 32k, which a request with no run holding the window is still refused for.
    expect(llamacpp.getLlamaCppServerContextSize("openclaw")).toBe(32768);
    expect(await route.localCodingEngine()).toMatchObject({ ok: false });
    expect(await route.localCodingEngine({ forRun: true })).toMatchObject({ ok: true });

    const started = await lib.startRun({ task: "Make report.html", projectId: "payroll", provider: "local", source: "agent" });
    expect(started.provider).toBe("local");
    // Its words stay on the box: no picture, clip or project icon from ClawBox AI's cloud.
    expect(started.media).toEqual({ images: false, audio: false });
    for (let i = 0; i < 200 && !fs.existsSync(path.join(base, "provider")); i += 1) await new Promise((r) => setTimeout(r, 25));
    expect(fs.readFileSync(path.join(base, "provider"), "utf-8").trim()).toBe("local");

    // While it runs: the server's size and the engine's window are the floor, on either runtime.
    expect(llamacpp.getLlamaCppServerContextSize("openclaw")).toBe(route.MIN_LOCAL_CODING_CONTEXT_TOKENS);
    expect(llamacpp.getLlamaCppServerContextSize("hermes")).toBe(llamacpp.HERMES_LLAMACPP_CONTEXT_WINDOW);
    expect((await engine.resolveLocalEngine())?.contextTokens).toBe(route.MIN_LOCAL_CODING_CONTEXT_TOKENS);
    expect(await route.localCodingEngine()).toMatchObject({ ok: true });

    fs.writeFileSync(path.join(base, "go"), "");
    const run = await lib.waitForRun(started.id, 20_000);
    expect(run?.status).not.toBe("running");

    // After: the box's own window again.
    expect(llamacpp.getLlamaCppServerContextSize("openclaw")).toBe(32768);
    expect((await engine.resolveLocalEngine())?.contextTokens).toBe(32768);
    expect(await route.localCodingEngine()).toMatchObject({ ok: false });
  });

  it("hands a draft started on the engine none of the cloud's pictures, clips or project icon either", async () => {
    installWrapper();
    const dir = path.join(root, "data", "code-projects", "payroll");
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "project.json"), JSON.stringify({ projectId: "payroll", name: "payroll" }));
    const { ensureProjectIcon } = await import("@/lib/project-icon");
    const draft = await lib.createDraftRun({ task: "Make report.html", projectId: "payroll", provider: "local", source: "owner" });
    const started = await lib.startDraftRun(draft.id);
    expect(started.provider).toBe("local");
    expect(started.media).toEqual({ images: false, audio: false });
    expect(ensureProjectIcon).not.toHaveBeenCalled();
    fs.writeFileSync(path.join(base, "go"), "");
    await lib.waitForRun(started.id, 20_000);
  });

  it("resumes a run on the engine kept from before that rule with no picture, clip or project icon either (round 7)", async () => {
    installWrapper();
    const dir = path.join(root, "data", "code-projects", "payroll");
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "project.json"), JSON.stringify({ projectId: "payroll", name: "payroll" }));
    const { ensureProjectIcon } = await import("@/lib/project-icon");
    const started = await lib.startRun({ task: "Make report.html", projectId: "payroll", provider: "local", source: "owner" });
    await vi.waitFor(() => { expect(lib.getRun(started.id)?.sessionId).toBe("sess-local-1"); }, { timeout: 20_000 });
    lib.pauseRun(started.id);
    expect((await lib.waitForRun(started.id, 20_000))?.status).toBe("paused");
    expect(await lib.waitForRunSettled(started.id, 20_000)).toBe(true);
    // The record as a box kept it before the rule: pictures and clips on, read back from disk.
    const runsFile = path.join(root, "data", "coding-agent-runs.json");
    const kept = JSON.parse(fs.readFileSync(runsFile, "utf-8")) as Array<{ id: string; media: unknown }>;
    kept.find((r) => r.id === started.id)!.media = { images: true, audio: true };
    fs.writeFileSync(runsFile, JSON.stringify(kept));
    await lib._resetCodingAgentStateForTests();
    expect(lib.getRun(started.id)?.media).toEqual({ images: true, audio: true });
    vi.mocked(ensureProjectIcon).mockClear();

    const resumed = await lib.resumeRun(started.id);
    expect(resumed.media).toEqual({ images: false, audio: false });
    fs.writeFileSync(path.join(base, "go"), "");
    await lib.waitForRun(started.id, 20_000);
    expect(ensureProjectIcon).not.toHaveBeenCalled();
    const saved = (JSON.parse(fs.readFileSync(runsFile, "utf-8")) as Array<{ id: string; media: unknown }>).find((r) => r.id === started.id);
    expect(saved?.media).toEqual({ images: false, audio: false });
  });
});
