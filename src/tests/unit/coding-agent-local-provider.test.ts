/**
 * The `local` coding provider and the local-only AI lock (TASK-2501 PR-E).
 *
 *  1. `local` is Claude Code on the box's own engine: its run carries no
 *     ClawBox AI proxy, no model override and no credential — only where the
 *     box's Messages-API route is — and it is denied WebSearch and WebFetch.
 *  2. Under the lock (`ai_cloud_lock`, read failing closed by feature-engine)
 *     the box's engine is the ONLY provider: the default, the offered list,
 *     the connected list and every team role move there; a cloud provider is
 *     refused in words — Codex with the reason it cannot run on the engine —
 *     and no run makes pictures or speech. The stored choices are not touched.
 *  3. Without the lock nothing changes for a normal box: `local` is not
 *     offered unless the owner put it there.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const configGet = vi.hoisted(() => vi.fn());
const configGetAll = vi.hoisted(() => vi.fn());
const configSet = vi.hoisted(() => vi.fn());
vi.mock("@/lib/config-store", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/config-store")>()),
  get: configGet,
  getAll: configGetAll,
  set: configSet,
}));

const getAnthropicConnection = vi.hoisted(() => vi.fn());
vi.mock("@/lib/coding-anthropic", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/coding-anthropic")>()),
  getAnthropicConnection,
}));
const getOpenAIConnection = vi.hoisted(() => vi.fn());
const setSharedChatGPT = vi.hoisted(() => vi.fn());
vi.mock("@/lib/coding-openai", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/coding-openai")>()),
  getOpenAIConnection,
  setSharedChatGPT,
}));
// What the one-time adoption of a ChatGPT sign-in asks (TASK-3850): the
// runtime, openclaw.json's profile entries and the provider switch.
const getActiveHarness = vi.hoisted(() => vi.fn());
vi.mock("@/lib/harness", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/harness")>()),
  getActiveHarness,
}));
const readConfigStrict = vi.hoisted(() => vi.fn());
vi.mock("@/lib/openclaw-config", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/openclaw-config")>()),
  readConfigStrict,
}));
const isProviderEnabled = vi.hoisted(() => vi.fn());
vi.mock("@/lib/provider-enablement", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/provider-enablement")>()),
  isProviderEnabled,
}));
// The lock, as PR-C reads it: one boolean per call, failing closed. Mocked so
// each case says which side of it the box is on.
const cloudAiLockOn = vi.hoisted(() => vi.fn());
vi.mock("@/lib/feature-engine", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/feature-engine")>()),
  cloudAiLockOn,
}));
const resolveLocalEngine = vi.hoisted(() => vi.fn());
vi.mock("@/lib/local-engine", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/local-engine")>()),
  resolveLocalEngine,
}));

import os from "node:os";
import path from "node:path";
import { CODEX_LOCAL_REFUSAL, CODING_AGENT_PROVIDER_CONFIG_KEY, LOCAL_ENGINE_MODEL, lockedProviderRefusal } from "@/lib/coding-provider";
import { OPENAI_SHARED_SIGNIN_CONFIG_KEY } from "@/lib/coding-openai";
import {
  adoptSharedChatGPTSignIn,
  buildRunArgs,
  buildRunEnv,
  CodingAgentError,
  connectAnthropicForCoding,
  connectOpenAIForCoding,
  getCodingAgentStatus,
  getCodingProvider,
  getConnectedProviders,
  harnessStateDir,
  HELPER_MODEL,
  LOCAL_DENIED_TOOLS,
  setCodingProvider,
  setConnectedProviders,
  startRun,
  subagentDefinitionsFor,
  teamRoleModelMap,
} from "@/lib/coding-agent";
import { NO_ENGINE_ERROR } from "@/lib/local-anthropic-route";

const ENGINE = {
  kind: "clawext" as const,
  model: "dsv41-flash",
  modelRef: "clawext/dsv41-flash",
  chatUrl: "http://192.0.2.9:8899/v1/chat/completions",
  authorization: "Bearer engine-secret-key",
  contextTokens: 1_000_000,
  maxOutputTokens: 32_000,
  parallel: 1,
  imageInput: false,
};
const CONNECTED = { connected: true, hasKey: true, hasLogin: false, source: "key" as const };
const OPENAI_READY = { connected: true, hasKey: true, hasLogin: false, source: "key" as const, status: "connected", limitedUntil: null, codexInstalled: true };

/** openclaw.json of a box signed in to ChatGPT in Settings → Providers: the profile's entry, no credential. */
const CHATGPT_SIGNED_IN = { auth: { profiles: { "openai:chatgpt": { provider: "openai", mode: "oauth" } } } };

/** A box that had every cloud account set up and a team pinned to them, before the owner turned the lock on. */
const CLOUD_BOX = {
  coding_agent_enabled: true,
  clawai_token: "claw_token",
  [CODING_AGENT_PROVIDER_CONFIG_KEY]: "anthropic",
  coding_agent_providers: ["clawbox-ai", "anthropic", "openai"],
  coding_agent_role_models: { planner: { provider: "anthropic", model: "claude-fable-5-2", effort: "high" }, worker: { provider: "openai", model: "economy" } },
  coding_agent_gen_images: true,
  coding_agent_gen_audio: true,
};

beforeEach(() => {
  configGet.mockReset().mockImplementation(async (key: string) => (CLOUD_BOX as Record<string, unknown>)[key]);
  configGetAll.mockReset().mockResolvedValue(CLOUD_BOX);
  configSet.mockReset().mockResolvedValue(undefined);
  getAnthropicConnection.mockReset().mockResolvedValue(CONNECTED);
  getOpenAIConnection.mockReset().mockResolvedValue(OPENAI_READY);
  cloudAiLockOn.mockReset().mockResolvedValue(false);
  resolveLocalEngine.mockReset().mockResolvedValue(ENGINE);
  setSharedChatGPT.mockReset().mockResolvedValue(undefined);
  getActiveHarness.mockReset().mockResolvedValue("openclaw");
  readConfigStrict.mockReset().mockResolvedValue(CHATGPT_SIGNED_IN);
  isProviderEnabled.mockReset().mockResolvedValue(true);
});

describe("a local run's environment and command line", () => {
  it("names the box's route and nothing a cloud run carries — no proxy, no model override, no credential", () => {
    const saved = { ...process.env };
    process.env.CLAWBOX_AI_PROXY_URL = "https://proxy.example/api/ai";
    process.env.CLAUDE_DS_MODEL = "deepseek-v4-flash[1m]";
    process.env.CLAUDE_DS_CONFIG_DIR = "/tmp/other-state";
    try {
      const env = buildRunEnv({ provider: "local", model: LOCAL_ENGINE_MODEL });
      expect(env.CLAUDE_DS_PROVIDER).toBe("local");
      expect(env.CLAUDE_DS_LOCAL_BASE_URL).toMatch(/^http:\/\/127\.0\.0\.1(:\d+)?\/setup-api\/local-ai\/anthropic$/);
      expect(env.CLAWBOX_AI_PROXY_URL).toBeUndefined();
      expect(env.CLAUDE_DS_MODEL).toBeUndefined();
      expect(env.CLAUDE_DS_CONFIG_DIR).toBeUndefined();
      expect(env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC).toBe("1");
      // Neither the engine's key nor any token: the wrapper derives what it needs.
      expect(Object.values(env).join("\n")).not.toMatch(/engine-secret-key|clawbox-local-/);
      expect(env.ANTHROPIC_AUTH_TOKEN).toBeUndefined();
    } finally {
      process.env = saved;
    }
  });

  it("gives a cloud run no local route", () => {
    expect(buildRunEnv({ provider: "clawbox-ai" }).CLAUDE_DS_LOCAL_BASE_URL).toBeUndefined();
    expect(buildRunEnv({ provider: "anthropic" }).CLAUDE_DS_LOCAL_BASE_URL).toBeUndefined();
  });

  it("denies WebSearch and WebFetch by rule on a local run only", () => {
    const denied = (provider: "local" | "clawbox-ai") => {
      const args = buildRunArgs({ provider, run: { id: "run-k3x9q2ab", directory: "/tmp/x" } });
      return args.slice(args.indexOf("--disallowedTools") + 1);
    };
    expect([...LOCAL_DENIED_TOOLS]).toEqual(["WebSearch", "WebFetch"]);
    expect(denied("local")).toEqual(expect.arrayContaining(["WebSearch", "WebFetch"]));
    expect(denied("clawbox-ai")).not.toContain("WebSearch");
    // Neither is a tool the run is handed in the first place.
    const args = buildRunArgs({ provider: "local", run: { id: "run-k3x9q2ab", directory: "/tmp/x" } });
    expect(args[args.indexOf("--tools") + 1]).not.toMatch(/WebSearch|WebFetch/);
  });

  // startRun and a draft's start both clamp the owner's ultracode to xhigh for
  // the engine; the argv holds it too, for whatever effort reaches it — a
  // draft started before the clamp was shared, an older record resumed.
  it("never runs on ultracode, whatever effort its start carries — no flag, no Workflow tool, no brief", () => {
    const run = { id: "run-k3x9q2ab", directory: "/tmp/x" };
    const local = buildRunArgs({ provider: "local", effort: "ultracode", run });
    expect(local).not.toContain("ultracode");
    expect(local.join("\n")).not.toMatch(/\bWorkflow\b/);
    // A cloud run on the same effort keeps it.
    const cloud = buildRunArgs({ provider: "clawbox-ai", effort: "ultracode", run });
    expect(cloud[cloud.indexOf("--effort") + 1]).toBe("ultracode");
    expect(cloud).toContain("Workflow");
  });

  it("runs its helpers on the alias the wrapper fills with the engine's model", () => {
    expect(HELPER_MODEL.local).toBe("haiku");
    for (const def of Object.values(subagentDefinitionsFor("local"))) expect((def as { model: string }).model).toBe("haiku");
  });

  it("keeps its Claude Code state apart from ClawBox AI's", () => {
    const saved = process.env.CLAUDE_DS_LOCAL_CONFIG_DIR;
    delete process.env.CLAUDE_DS_LOCAL_CONFIG_DIR;
    try {
      expect(harnessStateDir("local")).toBe(path.join(process.env.HOME || os.homedir(), ".claude-ds-local"));
      expect(harnessStateDir("local")).not.toBe(harnessStateDir("clawbox-ai"));
    } finally {
      if (saved !== undefined) process.env.CLAUDE_DS_LOCAL_CONFIG_DIR = saved;
    }
  });
});

describe("with no lock, nothing changes for a normal box", () => {
  it("keeps the owner's default and offered accounts, without the box's engine", async () => {
    const status = await getCodingAgentStatus();
    expect(status.cloudAiLocked).toBe(false);
    expect(status.provider).toBe("anthropic");
    expect(status.providers).toEqual(["clawbox-ai", "anthropic", "openai"]);
    expect(status.connectedProviders).toEqual(["clawbox-ai", "anthropic", "openai"]);
    expect(status.generateMedia).toBe(true);
    expect(status.localEngineModel).toBe("dsv41-flash");
    expect(await getCodingProvider()).toBe("anthropic");
  });

  it("still lets the owner put a run on the box's engine, which is ready when the engine is", async () => {
    expect(await setCodingProvider("local")).toBe("local");
    const status = await getCodingAgentStatus();
    expect(status.readiness.providers.find((p) => p.id === "local")!.problems).toEqual([]);
  });

  it("says why a local run cannot start on a box with no engine", async () => {
    resolveLocalEngine.mockResolvedValue(null);
    const status = await getCodingAgentStatus();
    expect(status.readiness.providers.find((p) => p.id === "local")!.problems).toEqual([NO_ENGINE_ERROR]);
    expect(status.localEngineModel).toBeNull();
  });
});

describe("a Claude sign-in connects Anthropic for coding runs (TASK-3422)", () => {
  const FRESH_BOX = { coding_agent_enabled: true, clawai_token: "claw_token", [CODING_AGENT_PROVIDER_CONFIG_KEY]: "clawbox-ai", coding_agent_providers: ["clawbox-ai"] };

  it("adds Anthropic to the connected providers and leaves the owner's default where it was", async () => {
    configGet.mockImplementation(async (key: string) => (FRESH_BOX as Record<string, unknown>)[key]);
    configGetAll.mockResolvedValue(FRESH_BOX);
    await connectAnthropicForCoding();
    expect(configSet).toHaveBeenCalledWith("coding_agent_providers", ["clawbox-ai", "anthropic"]);
    expect(configSet).not.toHaveBeenCalledWith(CODING_AGENT_PROVIDER_CONFIG_KEY, expect.anything());
  });

  /** A config store that keeps what is written; `gateFirstRead`: the first full read is taken at once and answered later. */
  function storedBox(initial: Record<string, unknown>, gateFirstRead = false) {
    const box: Record<string, unknown> = structuredClone(initial);
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let reads = 0;
    configGet.mockImplementation(async (key: string) => box[key]);
    configGetAll.mockImplementation(async () => {
      const seen = structuredClone(box);
      reads += 1;
      if (gateFirstRead && reads === 1) await gate;
      return seen;
    });
    configSet.mockImplementation(async (key: string, value: unknown) => { box[key] = value; });
    return { box, release };
  }

  it("keeps a Settings save that lands while the add is under way: what it removed stays removed, what it added stays", async () => {
    const { box, release } = storedBox({ ...FRESH_BOX, [CODING_AGENT_PROVIDER_CONFIG_KEY]: "openai", coding_agent_providers: ["clawbox-ai", "openai"] }, true);

    const adding = connectAnthropicForCoding();
    const saving = setConnectedProviders(["openai", "local"]);
    await new Promise((resolve) => setTimeout(resolve, 20));
    release();
    await Promise.all([adding, saving]);

    const connected = box.coding_agent_providers as string[];
    expect(connected).not.toContain("clawbox-ai");
    expect(connected).toContain("local");
    expect(connected).toContain("openai");
  });

  it("moves neither the default provider nor a role's pin, whatever the stored list leaves out", async () => {
    // The default is the owner's to pick before its account is connected (setCodingProvider).
    const pins = { worker: { provider: "openai", model: "economy" } };
    const { box } = storedBox({ ...FRESH_BOX, [CODING_AGENT_PROVIDER_CONFIG_KEY]: "openai", coding_agent_role_models: pins });

    await connectAnthropicForCoding();

    expect(box.coding_agent_providers).toEqual(["clawbox-ai", "anthropic"]);
    expect(box[CODING_AGENT_PROVIDER_CONFIG_KEY]).toBe("openai");
    expect(box.coding_agent_role_models).toEqual(pins);
  });

  it("writes nothing when Anthropic is already connected, or under the local-only AI lock", async () => {
    await connectAnthropicForCoding();
    expect(configSet).not.toHaveBeenCalled();
    configGetAll.mockResolvedValue(FRESH_BOX);
    cloudAiLockOn.mockResolvedValue(true);
    await connectAnthropicForCoding();
    expect(configSet).not.toHaveBeenCalled();
  });
});

describe("a ChatGPT sign-in in Settings → Providers connects OpenAI for coding runs (TASK-3850)", () => {
  const FRESH_BOX = { coding_agent_enabled: true, clawai_token: "claw_token", [CODING_AGENT_PROVIDER_CONFIG_KEY]: "clawbox-ai", coding_agent_providers: ["clawbox-ai"] };

  /** A config store that keeps what is written, and the share switch `setSharedChatGPT` stores. */
  function storedBox(initial: Record<string, unknown>) {
    const box: Record<string, unknown> = structuredClone(initial);
    configGet.mockImplementation(async (key: string) => box[key]);
    configGetAll.mockImplementation(async () => structuredClone(box));
    // As the real store does: `undefined` deletes the key.
    configSet.mockImplementation(async (key: string, value: unknown) => { if (value === undefined) delete box[key]; else box[key] = value; });
    setSharedChatGPT.mockImplementation(async (on: boolean) => { box[OPENAI_SHARED_SIGNIN_CONFIG_KEY] = on; });
    return box;
  }

  it("turns the shared use on and adds OpenAI, moving neither the default provider nor a role's pin", async () => {
    const pins = { planner: { provider: "anthropic", model: "claude-fable-5-2" }, worker: { provider: "clawbox-ai", model: "economy" } };
    const box = storedBox({ ...FRESH_BOX, coding_agent_role_models: pins });

    await connectOpenAIForCoding();

    expect(setSharedChatGPT).toHaveBeenCalledExactlyOnceWith(true);
    expect(box.coding_agent_providers).toEqual(["clawbox-ai", "openai"]);
    expect(box[CODING_AGENT_PROVIDER_CONFIG_KEY]).toBe("clawbox-ai");
    expect(box.coding_agent_role_models).toEqual(pins);
  });

  it("adopts a sign-in the box already had once, and a Disconnect pressed after it holds through a restart", async () => {
    const box = storedBox(FRESH_BOX);

    await adoptSharedChatGPTSignIn();
    expect(box.coding_agent_providers).toEqual(["clawbox-ai", "openai"]);
    expect(box[OPENAI_SHARED_SIGNIN_CONFIG_KEY]).toBe(true);
    expect(box[CODING_AGENT_PROVIDER_CONFIG_KEY]).toBe("clawbox-ai");

    // The owner presses Disconnect on OpenAI in the Coding Agent's settings.
    await setConnectedProviders(["clawbox-ai"]);
    expect(box.coding_agent_providers).toEqual(["clawbox-ai"]);

    // The next boot asks again: the answer is stored, nothing reconnects.
    setSharedChatGPT.mockClear();
    readConfigStrict.mockClear();
    await adoptSharedChatGPTSignIn();
    expect(box.coding_agent_providers).toEqual(["clawbox-ai"]);
    expect(setSharedChatGPT).not.toHaveBeenCalled();
    expect(readConfigStrict).not.toHaveBeenCalled();

    // Only a new ChatGPT sign-in in Providers connects it again.
    await connectOpenAIForCoding();
    expect(box.coding_agent_providers).toEqual(["clawbox-ai", "openai"]);
  });

  it("leaves the adoption undecided when the provider-list write fails, and adopts on the next boot", async () => {
    const box = storedBox(FRESH_BOX);
    const write = configSet.getMockImplementation()!;
    configSet.mockImplementationOnce(async () => { throw new Error("ENOSPC"); });

    await adoptSharedChatGPTSignIn();
    expect(setSharedChatGPT).not.toHaveBeenCalled();
    expect(box).not.toHaveProperty(OPENAI_SHARED_SIGNIN_CONFIG_KEY);
    expect(box.coding_agent_providers).toEqual(["clawbox-ai"]);

    configSet.mockImplementation(write);
    await adoptSharedChatGPTSignIn();
    expect(setSharedChatGPT).toHaveBeenCalledExactlyOnceWith(true);
    expect(box[OPENAI_SHARED_SIGNIN_CONFIG_KEY]).toBe(true);
    expect(box.coding_agent_providers).toEqual(["clawbox-ai", "openai"]);
  });

  it("stores 'no' for a box with no ChatGPT sign-in, or with OpenAI switched off, and connects nothing", async () => {
    for (const [profiles, enabled] of [[{}, true], [CHATGPT_SIGNED_IN.auth.profiles, false]] as const) {
      const box = storedBox(FRESH_BOX);
      readConfigStrict.mockResolvedValue({ auth: { profiles } });
      isProviderEnabled.mockResolvedValue(enabled);
      await adoptSharedChatGPTSignIn();
      expect(box[OPENAI_SHARED_SIGNIN_CONFIG_KEY]).toBe(false);
      expect(box.coding_agent_providers).toEqual(["clawbox-ai"]);
      expect(setSharedChatGPT).not.toHaveBeenCalled();
    }
  });

  it("connects nothing while the box runs Hermes, which holds its ChatGPT sign-in itself", async () => {
    getActiveHarness.mockResolvedValue("hermes");
    const box = storedBox(FRESH_BOX);
    await connectOpenAIForCoding();
    expect(setSharedChatGPT).not.toHaveBeenCalled();
    expect(box).not.toHaveProperty(OPENAI_SHARED_SIGNIN_CONFIG_KEY);
    expect(box.coding_agent_providers).toEqual(["clawbox-ai"]);
  });

  it("a sign-in on Hermes reopens an earlier 'no', and the next boot on OpenClaw adopts it", async () => {
    getActiveHarness.mockResolvedValue("hermes");
    const box = storedBox({ ...FRESH_BOX, [OPENAI_SHARED_SIGNIN_CONFIG_KEY]: false });
    await connectOpenAIForCoding();
    expect(box).not.toHaveProperty(OPENAI_SHARED_SIGNIN_CONFIG_KEY);
    expect(box.coding_agent_providers).toEqual(["clawbox-ai"]);

    getActiveHarness.mockResolvedValue("openclaw");
    readConfigStrict.mockResolvedValue(CHATGPT_SIGNED_IN);
    await adoptSharedChatGPTSignIn();
    expect(box[OPENAI_SHARED_SIGNIN_CONFIG_KEY]).toBe(true);
    expect(box.coding_agent_providers).toEqual(["clawbox-ai", "openai"]);
  });

  it("does not answer 'no' over a sign-in in Providers that landed while it read", async () => {
    const box = storedBox(FRESH_BOX);
    readConfigStrict.mockImplementation(async () => {
      box[OPENAI_SHARED_SIGNIN_CONFIG_KEY] = true; // connectOpenAIForCoding, from the configure route
      return {};
    });
    await adoptSharedChatGPTSignIn();
    expect(box[OPENAI_SHARED_SIGNIN_CONFIG_KEY]).toBe(true);
  });

  it("leaves the question open on Hermes, under the local-only AI lock, or while openclaw.json cannot be read", async () => {
    const cases: Array<() => void> = [
      () => getActiveHarness.mockResolvedValue("hermes"),
      () => cloudAiLockOn.mockResolvedValue(true),
      () => readConfigStrict.mockRejectedValue(new Error("EACCES")),
    ];
    for (const arrange of cases) {
      getActiveHarness.mockResolvedValue("openclaw");
      cloudAiLockOn.mockResolvedValue(false);
      readConfigStrict.mockResolvedValue(CHATGPT_SIGNED_IN);
      arrange();
      const box = storedBox(FRESH_BOX);
      await adoptSharedChatGPTSignIn();
      expect(box).not.toHaveProperty(OPENAI_SHARED_SIGNIN_CONFIG_KEY);
      expect(box.coding_agent_providers).toEqual(["clawbox-ai"]);
    }
  });
});

describe("under the local-only AI lock", () => {
  beforeEach(() => {
    cloudAiLockOn.mockResolvedValue(true);
  });

  it("runs on the box's engine alone, says so, and makes no media — without rewriting what the owner stored", async () => {
    const status = await getCodingAgentStatus();
    expect(status.cloudAiLocked).toBe(true);
    expect(status.provider).toBe("local");
    expect(status.providers).toEqual(["local"]);
    expect(status.connectedProviders).toEqual(["local"]);
    expect(status.generateMedia).toBe(false);
    expect(status.localEngineModel).toBe("dsv41-flash");
    expect(await getCodingProvider()).toBe("local");
    expect(await getConnectedProviders()).toEqual(["local"]);
    expect(configSet).not.toHaveBeenCalled();
  });

  it("marks every cloud provider not ready with the lock's words — Codex with why it cannot run on the engine", async () => {
    const { readiness } = await getCodingAgentStatus();
    const problems = (id: string) => readiness.providers.find((p) => p.id === id)!.problems;
    expect(problems("anthropic")).toEqual([lockedProviderRefusal("anthropic")]);
    expect(problems("clawbox-ai")).toEqual([lockedProviderRefusal("clawbox-ai")]);
    expect(problems("openai")).toEqual([lockedProviderRefusal("openai")]);
    expect(problems("openai")[0]).toContain(CODEX_LOCAL_REFUSAL);
    expect(CODEX_LOCAL_REFUSAL).toMatch(/Responses API \(\/v1\/responses\)/);
    expect(problems("local")).toEqual([]);
  });

  it("puts every team role on the box's engine, the stored pins kept for later", async () => {
    const map = await teamRoleModelMap();
    for (const role of ["planner", "worker", "reviewer"] as const) {
      expect(map[role]).toMatchObject({ provider: "local", model: LOCAL_ENGINE_MODEL });
    }
    // The planner's stored effort is the owner's, and stays.
    expect(map.planner.effort).toBe("high");
  });

  it("refuses to store a cloud provider as the default or on the connected list", async () => {
    await expect(setCodingProvider("anthropic")).rejects.toThrow(/local-only AI lock is on/);
    await expect(setCodingProvider("openai")).rejects.toThrow(/Responses API/);
    await expect(setConnectedProviders(["local", "clawbox-ai"])).rejects.toBeInstanceOf(CodingAgentError);
    expect(configSet).not.toHaveBeenCalled();
    await expect(setConnectedProviders(["local"])).resolves.toMatchObject({ providers: ["local"] });
  });

  it("refuses a run named for a cloud provider, in the lock's words", async () => {
    const refusal = async (provider: string) => {
      try {
        await startRun({ task: "Do the thing", directory: "/nonexistent-for-this-test", source: "owner", provider });
        return "";
      } catch (err) {
        return err instanceof Error ? err.message : String(err);
      }
    };
    expect(await refusal("anthropic")).toMatch(/local-only AI lock is on/);
    expect(await refusal("clawbox-ai")).toMatch(/local-only AI lock is on/);
    const codex = await refusal("openai");
    expect(codex).toMatch(/Codex cannot run on the box's own engine/);
    expect(codex).toMatch(/Responses API/);
  });

  it("refuses a local run on a box with no engine, before anything spawns", async () => {
    resolveLocalEngine.mockResolvedValue(null);
    const { readiness } = await getCodingAgentStatus();
    expect(readiness.providers.find((p) => p.id === "local")!.problems).toEqual([NO_ENGINE_ERROR]);
    expect(readiness.anyProviderReady).toBe(false);
    let message = "";
    try {
      await startRun({ task: "Do the thing", directory: "/nonexistent-for-this-test", source: "owner" });
    } catch (err) {
      message = err instanceof Error ? err.message : String(err);
    }
    expect(message).toContain(NO_ENGINE_ERROR);
  });
});
