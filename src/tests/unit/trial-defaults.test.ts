/**
 * A trial ClawBox's claim-time defaults (src/lib/trial-defaults.ts, TASK-3374):
 * each card's step on a trial box, nothing at all on a physical one, every
 * write one the running gateway applies by itself, and the cloud defaults run
 * last so what the steps wrote is selected.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";

const trial = vi.hoisted(() => ({ isTrialBox: vi.fn() }));
const harness = vi.hoisted(() => ({ getActiveHarness: vi.fn() }));
const oc = vi.hoisted(() => ({
  openclawIsAbsent: vi.fn(() => false),
  readConfig: vi.fn(),
  runOpenclawConfigSetBatch: vi.fn(),
}));
const voice = vi.hoisted(() => ({ enableVoiceAutoReplyIfUnset: vi.fn() }));
const cloud = vi.hoisted(() => ({ applyClawaiCloudDefaults: vi.fn() }));
const gw = vi.hoisted(() => ({ ask: vi.fn(), rebuild: vi.fn(async () => true) }));

vi.mock("@/lib/trial", () => trial);
vi.mock("@/lib/harness", () => harness);
vi.mock("@/lib/openclaw-config", () => oc);
vi.mock("@/lib/voice-reply", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/voice-reply")>()),
  enableVoiceAutoReplyIfUnset: voice.enableVoiceAutoReplyIfUnset,
}));
vi.mock("@/lib/clawai-cloud-defaults", () => cloud);
vi.mock("@/lib/harness/credentials", () => ({ CLAWBOX_AI_PROXY_URL: "https://portal.example/api/ai" }));
vi.mock("@/lib/voice-output", () => ({ CLAWBOX_SPEECH_MANAGED_KEY: "clawboxManaged" }));

const EMBEDDINGS = "https://portal.example/api/ai/embeddings";
const mem = vi.hoisted(() => ({
  store: new Map<string, unknown>(),
  known: true,
  schedule: { enabled: false, frequency: "daily", timeOfDay: "03:00", weekday: 0 } as Record<string, unknown>,
  reset: vi.fn(),
  writeSchedule: vi.fn(),
  invalidate: vi.fn(),
  refreshScheduler: vi.fn(),
  setEnabled: vi.fn(),
  setSetup: vi.fn(),
  switchToCloud: vi.fn(),
  placement: vi.fn(),
  stopped: vi.fn(),
  vault: vi.fn(),
  /** Run after `clawai_token` is read and before the read answers: the pause between a read and its write. */
  onTokenRead: undefined as (() => Promise<void>) | undefined,
}));
vi.mock("@/lib/config-store", () => ({
  get: vi.fn(async (key: string) => mem.store.get(key)),
  getKnown: vi.fn(async (key: string) => {
    const value = mem.store.get(key);
    if (key === "clawai_token") await mem.onTokenRead?.();
    return { value, known: mem.known };
  }),
  set: vi.fn(async () => undefined),
}));
vi.mock("@/lib/clawkeep-memory", () => ({
  DEFAULT_MEMORY_SCHEDULE: { enabled: false, frequency: "daily", timeOfDay: "03:00", weekday: 0 },
  invalidateMemoryStatusCache: mem.invalidate,
  readMemorySchedule: vi.fn(async () => mem.schedule),
  resetOpenclawMemoryIndex: mem.reset,
  writeMemorySchedule: mem.writeSchedule,
}));
vi.mock("@/lib/clawkeep-memory-scheduler", () => ({ refresh: mem.refreshScheduler }));
vi.mock("@/lib/clawai-cloud-embeddings", () => ({ cloudEmbeddingsUrl: () => EMBEDDINGS }));
vi.mock("@/lib/memory-embedder", () => ({
  embedEndpointAllowed: (source: string, baseUrl: string) => source === "cloud" && baseUrl === "https://portal.example/api/ai",
}));
vi.mock("@/lib/memory-shard", () => ({
  openclawEmbeddingConfigHome: async () => "memory.search",
  readEmbeddingPlacement: mem.placement,
  setMemoryShardEnabled: mem.setEnabled,
  setMemoryShardSetupComplete: mem.setSetup,
  switchToCloudEmbeddings: mem.switchToCloud,
}));
vi.mock("@/lib/openclaw-default-agent", () => ({ openclawDefaultAgentId: vi.fn(async () => "main") }));
vi.mock("@/lib/openclaw-auth-ops", () => ({
  askOpenclawGateway: gw.ask,
  withOpenclawGatewayStopped: vi.fn(async (work: () => Promise<unknown>, options: unknown) => {
    order.push("stop");
    mem.stopped(options);
    try {
      return await work();
    } finally {
      order.push("start");
    }
  }),
}));
vi.mock("@/lib/prime-radiant/shard-index", () => ({ reindexPrimeRadiantVault: mem.vault }));
vi.mock("@/lib/openclaw-db-maintenance", () => ({ startMemoryIndexRebuild: gw.rebuild }));

import { set as storeSet } from "@/lib/config-store";
import { withProviderChangeLock } from "@/lib/provider-change-lock";
import { VOICE_AUTO_PLAY_ALL_KEY, VOICE_SHORT_SPOKEN_KEY } from "@/lib/voice-reply";
import {
  FIRST_INDEX_PAUSE_MS,
  FIRST_INDEX_TRIES,
  prepareTrialDefaults,
  runTrialClaimDefaults,
  TRIAL_CLOUD_SPEECH_MODEL,
  TRIAL_MEMORY_SCHEDULE,
} from "@/lib/trial-defaults";

const TOKEN = "claw_trial_claim_token";
const PROXY = "https://portal.example/api/ai";
const order: string[] = [];

beforeEach(() => {
  vi.clearAllMocks();
  order.length = 0;
  trial.isTrialBox.mockResolvedValue(true);
  harness.getActiveHarness.mockResolvedValue("openclaw");
  oc.openclawIsAbsent.mockReturnValue(false);
  oc.readConfig.mockResolvedValue({
    models: { providers: { deepseek: { baseUrl: `${PROXY}/`, apiKey: TOKEN } } },
    tts: { provider: "tts-local-cli", providers: { "tts-local-cli": { command: "/opt/clawbox-tts.sh" } } },
  });
  oc.runOpenclawConfigSetBatch.mockImplementation(async () => { order.push("config"); });
  voice.enableVoiceAutoReplyIfUnset.mockImplementation(async () => { order.push("autoReply"); return true; });
  cloud.applyClawaiCloudDefaults.mockImplementation(async () => { order.push("cloudDefaults"); return { moved: [], failed: [] }; });
  mem.store.clear();
  // The memory card has nothing to do unless a case says so: its setup flag answered.
  mem.store.set("memory_shard_setup_complete", true);
  // The sign-in task saved the claim's token: it is the box's ClawBox AI credential.
  mem.store.set("clawai_token", TOKEN);
  mem.known = true;
  mem.onTokenRead = undefined;
  mem.schedule = { enabled: false, frequency: "daily", timeOfDay: "03:00", weekday: 0 };
  mem.reset.mockImplementation(async () => { order.push("reset"); return { ok: true, detail: "" }; });
  mem.switchToCloud.mockImplementation(async () => { order.push("switch"); });
  mem.placement.mockResolvedValue({ source: "local", recorded: false });
  mem.setEnabled.mockImplementation(async () => { order.push("shardOn"); return true; });
  mem.setSetup.mockImplementation(async () => { order.push("setupDone"); return true; });
  mem.writeSchedule.mockImplementation(async () => { order.push("schedule"); });
  mem.refreshScheduler.mockImplementation(async () => { order.push("scheduler"); });
  mem.vault.mockResolvedValue(null);
  gw.ask.mockResolvedValue({ answered: true, result: { results: [] } });
});

describe("runTrialClaimDefaults on a box without trial.env", () => {
  it("does nothing at all", async () => {
    trial.isTrialBox.mockResolvedValue(false);
    // Everything a trial claim would act on is there to act on.
    mem.store.clear();
    oc.readConfig.mockResolvedValue({ memory: { search: { enabled: false, remote: { baseUrl: PROXY, apiKey: "claw_trial_pool_placeholder" } } } });
    await expect(runTrialClaimDefaults(TOKEN)).resolves.toEqual({});
    expect(oc.readConfig).not.toHaveBeenCalled();
    expect(oc.runOpenclawConfigSetBatch).not.toHaveBeenCalled();
    expect(voice.enableVoiceAutoReplyIfUnset).not.toHaveBeenCalled();
    // All three voice switches stay off: nothing is written to the store.
    expect(storeSet).not.toHaveBeenCalled();
    expect(cloud.applyClawaiCloudDefaults).not.toHaveBeenCalled();
    expect(gw.ask).not.toHaveBeenCalled();
    // Memory Shard stays as the owner left it: off, no schedule, nothing reset.
    expect(mem.setEnabled).not.toHaveBeenCalled();
    expect(mem.setSetup).not.toHaveBeenCalled();
    expect(mem.writeSchedule).not.toHaveBeenCalled();
    expect(mem.reset).not.toHaveBeenCalled();
  });
});

describe("runTrialClaimDefaults: voice (TASK-3380)", () => {
  /** The desktop chat's two own voice switches, already answered by the owner. */
  const chatSwitchesAnswered = () => {
    mem.store.set(VOICE_AUTO_PLAY_ALL_KEY, true);
    mem.store.set(VOICE_SHORT_SPOKEN_KEY, true);
  };

  it("turns all three Settings -> Voice switches on where nothing is stored", async () => {
    await expect(runTrialClaimDefaults(TOKEN)).resolves.toMatchObject({ voice: "applied" });
    expect(voice.enableVoiceAutoReplyIfUnset).toHaveBeenCalledWith("openclaw");
    expect(storeSet).toHaveBeenCalledWith(VOICE_AUTO_PLAY_ALL_KEY, true);
    expect(storeSet).toHaveBeenCalledWith(VOICE_SHORT_SPOKEN_KEY, true);
    // Short answers first: a claim stopped between the two never leaves auto-play on without them.
    const keys = vi.mocked(storeSet).mock.calls.map(([key]) => key);
    expect(keys.indexOf(VOICE_SHORT_SPOKEN_KEY)).toBeLessThan(keys.indexOf(VOICE_AUTO_PLAY_ALL_KEY));
  });

  it("keeps the owner's own answer, a stored false included, and writes nothing on a store it cannot read", async () => {
    mem.store.set(VOICE_AUTO_PLAY_ALL_KEY, false);
    await runTrialClaimDefaults(TOKEN);
    expect(storeSet).not.toHaveBeenCalledWith(VOICE_AUTO_PLAY_ALL_KEY, expect.anything());
    expect(storeSet).toHaveBeenCalledWith(VOICE_SHORT_SPOKEN_KEY, true);

    vi.mocked(storeSet).mockClear();
    mem.store.clear();
    mem.store.set("clawai_token", TOKEN);
    mem.store.set("memory_shard_setup_complete", true);
    mem.known = false;
    await runTrialClaimDefaults(TOKEN);
    expect(storeSet).not.toHaveBeenCalledWith(VOICE_AUTO_PLAY_ALL_KEY, expect.anything());
    expect(storeSet).not.toHaveBeenCalledWith(VOICE_SHORT_SPOKEN_KEY, expect.anything());
  });

  it("writes the cloud voice entry the boot script would, switches spoken replies on, then lets the cloud defaults select it", async () => {
    await expect(runTrialClaimDefaults(TOKEN)).resolves.toMatchObject({ voice: "applied" });
    expect(oc.runOpenclawConfigSetBatch).toHaveBeenCalledWith([[
      "tts.providers.openai",
      JSON.stringify({ baseUrl: PROXY, model: TRIAL_CLOUD_SPEECH_MODEL, apiKey: TOKEN, clawboxManaged: true }),
      "--json",
    ]]);
    expect(voice.enableVoiceAutoReplyIfUnset).toHaveBeenCalledWith("openclaw");
    expect(cloud.applyClawaiCloudDefaults).toHaveBeenCalledWith({ trigger: "link" });
    expect(order).toEqual(["config", "autoReply", "cloudDefaults"]);
  });

  it("takes the proxy the chat provider was given, else the image's own", async () => {
    oc.readConfig.mockResolvedValue({});
    await runTrialClaimDefaults(TOKEN);
    const [[, value]] = oc.runOpenclawConfigSetBatch.mock.calls[0][0];
    expect(JSON.parse(value)).toMatchObject({ baseUrl: PROXY, apiKey: TOKEN });
  });

  it("leaves an OpenAI-compatible voice the owner set up alone", async () => {
    oc.readConfig.mockResolvedValue({ tts: { providers: { openai: { baseUrl: "https://speech.example/v1", apiKey: "sk-own" } } } });
    voice.enableVoiceAutoReplyIfUnset.mockResolvedValue(false);
    chatSwitchesAnswered();
    await expect(runTrialClaimDefaults(TOKEN)).resolves.toMatchObject({ voice: "already" });
    expect(oc.runOpenclawConfigSetBatch).not.toHaveBeenCalled();
  });

  it("refreshes the entry ClawBox stamped, keeping its other fields, and rewrites nothing that is already right", async () => {
    const stamped = { baseUrl: PROXY, model: TRIAL_CLOUD_SPEECH_MODEL, apiKey: "claw_old", clawboxManaged: true, voice: "nova" };
    oc.readConfig.mockResolvedValue({ messages: { tts: { providers: { openai: stamped } } } });
    await runTrialClaimDefaults(TOKEN);
    expect(oc.runOpenclawConfigSetBatch).toHaveBeenCalledWith([[
      "messages.tts.providers.openai",
      JSON.stringify({ ...stamped, apiKey: TOKEN }),
      "--json",
    ]]);

    oc.runOpenclawConfigSetBatch.mockClear();
    oc.readConfig.mockResolvedValue({ tts: { providers: { openai: { ...stamped, apiKey: TOKEN } } } });
    voice.enableVoiceAutoReplyIfUnset.mockResolvedValue(false);
    chatSwitchesAnswered();
    await expect(runTrialClaimDefaults(TOKEN)).resolves.toMatchObject({ voice: "already" });
    expect(oc.runOpenclawConfigSetBatch).not.toHaveBeenCalled();
  });

  it("never writes the claim's token over a ClawBox AI account the owner connected since", async () => {
    mem.store.set("clawai_token", "claw_owner_account_b");
    await runTrialClaimDefaults(TOKEN);
    expect(oc.runOpenclawConfigSetBatch).not.toHaveBeenCalled();
    expect(cloud.applyClawaiCloudDefaults).toHaveBeenCalledWith({ trigger: "link" });
  });

  it("on Hermes writes no OpenClaw entry, and still runs the cloud defaults", async () => {
    harness.getActiveHarness.mockResolvedValue("hermes");
    await runTrialClaimDefaults(TOKEN);
    expect(oc.runOpenclawConfigSetBatch).not.toHaveBeenCalled();
    expect(voice.enableVoiceAutoReplyIfUnset).toHaveBeenCalledWith("hermes");
    expect(cloud.applyClawaiCloudDefaults).toHaveBeenCalledWith({ trigger: "link" });
  });

  it("answers a card that failed, never rejects, and still runs the cloud defaults", async () => {
    oc.runOpenclawConfigSetBatch.mockRejectedValue(new Error("config set failed"));
    await expect(runTrialClaimDefaults(TOKEN)).resolves.toMatchObject({ voice: "failed" });
    expect(cloud.applyClawaiCloudDefaults).toHaveBeenCalledTimes(1);

    cloud.applyClawaiCloudDefaults.mockRejectedValue(new Error("boom"));
    await expect(runTrialClaimDefaults(TOKEN)).resolves.toBeDefined();
  });

  it("does nothing without a token", async () => {
    await expect(runTrialClaimDefaults("  ")).resolves.toEqual({});
    expect(cloud.applyClawaiCloudDefaults).not.toHaveBeenCalled();
  });

  it("writes the one speech model the boot script pins", () => {
    const script = readFileSync(path.resolve(process.cwd(), "scripts/gateway-pre-start.sh"), "utf-8");
    expect(script.match(/^CLAWBOX_SPEECH_MODEL_ID = "([^"]+)"/m)?.[1]).toBe(TRIAL_CLOUD_SPEECH_MODEL);
  });
});

describe("runTrialClaimDefaults: Memory Shard (TASK-3378)", () => {
  /** The voice card's entry already right, so only the memory card writes here. */
  const VOICE = { tts: { providers: { openai: { baseUrl: PROXY, model: TRIAL_CLOUD_SPEECH_MODEL, apiKey: TOKEN, clawboxManaged: true } } } };
  const held = (extra: Record<string, unknown> = {}) => ({
    ...VOICE,
    memory: { search: { enabled: false, provider: "openai", model: "text-embedding-3-small", remote: { baseUrl: PROXY, apiKey: "claw_trial_pool_placeholder" }, ...extra } },
  });

  beforeEach(() => {
    mem.store.clear();
    mem.store.set("clawai_token", TOKEN);
    voice.enableVoiceAutoReplyIfUnset.mockResolvedValue(false);
  });

  it("turns memory search on with the claim's key in one hot write, and Memory Shard on as a fresh wizard run leaves it, before the cloud defaults", async () => {
    oc.readConfig.mockResolvedValue(held());
    await expect(runTrialClaimDefaults(TOKEN)).resolves.toMatchObject({ memory: "applied" });
    expect(oc.runOpenclawConfigSetBatch).toHaveBeenCalledWith([
      ["memory.search.remote.apiKey", TOKEN],
      ["memory.search.enabled", "true", "--json"],
    ]);
    expect(mem.writeSchedule).toHaveBeenCalledWith({ enabled: true, frequency: "daily", timeOfDay: "03:00", weekday: 0 });
    expect(TRIAL_MEMORY_SCHEDULE).toEqual({ enabled: true, frequency: "daily", timeOfDay: "03:00", weekday: 0 });
    expect(mem.setEnabled).toHaveBeenCalledWith(true);
    expect(mem.setSetup).toHaveBeenCalledWith(true);
    expect(order).toEqual(["config", "schedule", "shardOn", "scheduler", "setupDone", "cloudDefaults"]);
    // No pass of its own, and nothing stopped: the running gateway builds the index.
    expect(mem.reset).not.toHaveBeenCalled();
    expect(mem.stopped).not.toHaveBeenCalled();
  });

  it("then asks the running gateway for one memory search, which builds the empty index in place, asked again while the reload lands", async () => {
    vi.useFakeTimers();
    try {
      oc.readConfig.mockResolvedValue(held());
      gw.ask.mockRejectedValueOnce(new Error("Memory provider unavailable"));
      await runTrialClaimDefaults(TOKEN);
      // Detached, after a pause: the claim's defaults never wait for it.
      expect(gw.ask).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(FIRST_INDEX_PAUSE_MS);
      expect(gw.ask).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(FIRST_INDEX_PAUSE_MS);
      expect(gw.ask).toHaveBeenCalledTimes(2);
      expect(gw.ask).toHaveBeenLastCalledWith("memory.search", { agentId: "main", query: "ClawBox", maxResults: 1 }, expect.any(Number));
      // Answered once: asked no more, and nothing was stopped for it.
      await vi.advanceTimersByTimeAsync(FIRST_INDEX_PAUSE_MS * FIRST_INDEX_TRIES);
      expect(gw.ask).toHaveBeenCalledTimes(2);
      expect(mem.stopped).not.toHaveBeenCalled();

      // Memory search nobody held off (not a pool-prepared trial) is not searched.
      gw.ask.mockClear();
      oc.readConfig.mockResolvedValue({ ...VOICE, memory: { search: { provider: "openai", remote: { baseUrl: PROXY, apiKey: TOKEN } } } });
      await runTrialClaimDefaults(TOKEN);
      await vi.advanceTimersByTimeAsync(FIRST_INDEX_PAUSE_MS * (FIRST_INDEX_TRIES + 1));
      expect(gw.ask).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("then starts the rebuild the gateway pre-start asked for, once the first-index ask is over (TASK-3491)", async () => {
    // The pre-start's rebuild ran while memory search was held off at pool time
    // and waited for it; nothing restarts the gateway at the claim, so without
    // this the record stayed pending and the index unbuilt.
    vi.useFakeTimers();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      oc.readConfig.mockResolvedValue(held());
      gw.ask.mockRejectedValue(new Error("memory search unavailable: provider not ready"));
      await runTrialClaimDefaults(TOKEN);
      await vi.advanceTimersByTimeAsync(FIRST_INDEX_PAUSE_MS * (FIRST_INDEX_TRIES - 1));
      expect(gw.rebuild).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(FIRST_INDEX_PAUSE_MS * 2);
      expect(gw.ask).toHaveBeenCalledTimes(FIRST_INDEX_TRIES);
      expect(gw.rebuild).toHaveBeenCalledTimes(1);
      // The ask's own error, not a bare "not built".
      expect(warn).toHaveBeenCalledWith(expect.stringMatching(/first memory index was not built at the claim \(memory search unavailable: provider not ready\)/));

      // Answered at once: the rebuild still settles the record.
      gw.ask.mockReset();
      gw.ask.mockResolvedValue({ answered: true, result: {} });
      gw.rebuild.mockClear();
      await runTrialClaimDefaults(TOKEN);
      await vi.advanceTimersByTimeAsync(FIRST_INDEX_PAUSE_MS);
      expect(gw.rebuild).toHaveBeenCalledTimes(1);

      // Memory search nobody held off: neither the ask nor the rebuild.
      gw.ask.mockClear();
      gw.rebuild.mockClear();
      oc.readConfig.mockResolvedValue({ ...VOICE, memory: { search: { provider: "openai", remote: { baseUrl: PROXY, apiKey: TOKEN } } } });
      await runTrialClaimDefaults(TOKEN);
      await vi.advanceTimersByTimeAsync(FIRST_INDEX_PAUSE_MS * (FIRST_INDEX_TRIES + 1));
      expect(gw.rebuild).not.toHaveBeenCalled();
    } finally {
      warn.mockRestore();
      gw.ask.mockReset();
      vi.useRealTimers();
    }
  });

  it("never overwrites an owner's own answer, a schedule they saved, or memory search nobody held off", async () => {
    mem.store.set("memory_shard_setup_complete", false);
    oc.readConfig.mockResolvedValue({ ...VOICE, memory: { search: { provider: "openai", remote: { baseUrl: PROXY, apiKey: TOKEN } } } });
    await expect(runTrialClaimDefaults(TOKEN)).resolves.toMatchObject({ memory: "already" });
    expect(mem.setEnabled).not.toHaveBeenCalled();
    expect(oc.runOpenclawConfigSetBatch).not.toHaveBeenCalled();

    mem.store.clear();
    mem.schedule = { enabled: true, frequency: "weekly", timeOfDay: "22:00", weekday: 3 };
    await runTrialClaimDefaults(TOKEN);
    expect(mem.writeSchedule).not.toHaveBeenCalled();
    expect(mem.setEnabled).toHaveBeenCalledWith(true);

    // A store that cannot be read is not "nothing stored".
    mem.setEnabled.mockClear();
    mem.known = false;
    await runTrialClaimDefaults(TOKEN);
    expect(mem.setEnabled).not.toHaveBeenCalled();
  });

  it("hands the key only to this box's ClawBox AI endpoint, and never over a key that is not a plain string", async () => {
    oc.readConfig.mockResolvedValue(held({ remote: { baseUrl: "https://elsewhere.example/v1", apiKey: "sk-own" } }));
    await runTrialClaimDefaults(TOKEN);
    expect(oc.runOpenclawConfigSetBatch).not.toHaveBeenCalled();

    oc.readConfig.mockResolvedValue(held({ remote: { baseUrl: PROXY, apiKey: { source: "env", id: "KEY" } } }));
    await runTrialClaimDefaults(TOKEN);
    expect(oc.runOpenclawConfigSetBatch).toHaveBeenCalledWith([["memory.search.enabled", "true", "--json"]]);
  });

  it("turns memory search on with the account the owner connected since, never the claim's token over it", async () => {
    mem.store.set("clawai_token", "claw_owner_account_b");
    oc.readConfig.mockResolvedValue(held());
    await runTrialClaimDefaults(TOKEN);
    expect(oc.runOpenclawConfigSetBatch).toHaveBeenCalledWith([
      ["memory.search.remote.apiKey", "claw_owner_account_b"],
      ["memory.search.enabled", "true", "--json"],
    ]);
    expect(JSON.stringify(oc.runOpenclawConfigSetBatch.mock.calls)).not.toContain(TOKEN);
  });

  it("holds memory search off when the box has been signed out of ClawBox AI since", async () => {
    mem.store.delete("clawai_token");
    oc.readConfig.mockResolvedValue(held());
    await runTrialClaimDefaults(TOKEN);
    expect(oc.runOpenclawConfigSetBatch).not.toHaveBeenCalled();
  });

  it("lets no account switch land between the token read and the credential write: no stale token is written", async () => {
    // No voice entry yet, memory search held off: both cards write a credential.
    oc.readConfig.mockResolvedValue({ memory: held().memory });
    const pause = () => new Promise((resolve) => setTimeout(resolve, 5));
    // The owner switches account right after each token read, the way every
    // `clawai_token` writer does it (under the provider-change lock), and the
    // defaults pause there before they write.
    const switches: Promise<void>[] = [];
    mem.onTokenRead = async () => {
      const account = `claw_owner_account_${switches.length + 1}`;
      switches.push(withProviderChangeLock(async () => { mem.store.set("clawai_token", account); }));
      await pause();
    };
    // What each credential write carried, and the box's token once it landed.
    const writes: { wrote: unknown; current: unknown }[] = [];
    oc.runOpenclawConfigSetBatch.mockImplementation(async (batch: string[][]) => {
      await pause();
      const [path, value] = batch[0];
      const wrote = path === "tts.providers.openai" ? JSON.parse(value).apiKey : value;
      writes.push({ wrote, current: mem.store.get("clawai_token") });
    });

    try {
      await expect(runTrialClaimDefaults(TOKEN)).resolves.toMatchObject({ voice: "applied", memory: "applied" });
    } finally {
      // Never left queued for a later case.
      await Promise.all(switches);
    }
    expect(writes).toEqual([
      { wrote: TOKEN, current: TOKEN },
      { wrote: "claw_owner_account_1", current: "claw_owner_account_1" },
    ]);
    // Every switch landed, after the write it waited for.
    expect(mem.store.get("clawai_token")).toBe("claw_owner_account_2");
  });

  it("on the edition without OpenClaw only switches Memory Shard on, before the cloud defaults pin the embedder and run the pass", async () => {
    oc.openclawIsAbsent.mockReturnValue(true);
    harness.getActiveHarness.mockResolvedValue("hermes");
    await expect(runTrialClaimDefaults(TOKEN)).resolves.toMatchObject({ memory: "applied" });
    expect(oc.readConfig).not.toHaveBeenCalled();
    expect(order).toEqual(["schedule", "shardOn", "scheduler", "setupDone", "cloudDefaults"]);
  });
});

describe("prepareTrialDefaults: Memory Shard at pool time (TASK-3378)", () => {
  const PLACEHOLDER = "claw_trial_pool_placeholder";

  it("clears the index, names the cloud embedder with the placeholder and holds memory search off, in one gateway-stopped window", async () => {
    oc.readConfig.mockResolvedValue({ memory: { search: {} } });
    await expect(prepareTrialDefaults(PLACEHOLDER)).resolves.toEqual({ memory: "prepared" });
    expect(mem.switchToCloud).toHaveBeenCalledWith(EMBEDDINGS, PLACEHOLDER);
    expect(oc.runOpenclawConfigSetBatch).toHaveBeenCalledWith([["memory.search.enabled", "false", "--json"]]);
    expect(order).toEqual(["stop", "reset", "switch", "config", "start"]);
    expect(mem.stopped).toHaveBeenCalledWith({ waitOutStop: true });
    expect(mem.invalidate).toHaveBeenCalled();
    // Nothing of the claim's: no switch, no schedule, no store.
    expect(mem.setEnabled).not.toHaveBeenCalled();
    expect(cloud.applyClawaiCloudDefaults).not.toHaveBeenCalled();
  });

  it("does it once: a box already prepared answers already, one in progress is joined", async () => {
    mem.placement.mockResolvedValue({ source: "cloud", recorded: true });
    oc.readConfig.mockResolvedValue({ memory: { search: { enabled: false } } });
    await expect(prepareTrialDefaults(PLACEHOLDER)).resolves.toEqual({ memory: "already" });
    expect(mem.stopped).not.toHaveBeenCalled();

    mem.placement.mockResolvedValue({ source: "local", recorded: false });
    const [a, b] = await Promise.all([prepareTrialDefaults(PLACEHOLDER), prepareTrialDefaults(PLACEHOLDER)]);
    expect(a).toEqual({ memory: "prepared" });
    expect(b).toEqual({ memory: "prepared" });
    expect(mem.reset).toHaveBeenCalledTimes(1);
  });

  it("fails, writing no embedder, when the index could not be cleared", async () => {
    oc.readConfig.mockResolvedValue({});
    mem.reset.mockResolvedValue({ ok: false, detail: "exit 1" });
    await expect(prepareTrialDefaults(PLACEHOLDER)).rejects.toThrow(/could not be cleared/);
    expect(mem.switchToCloud).not.toHaveBeenCalled();
    expect(order).toEqual(["stop", "start"]);
  });

  it("skips the edition without OpenClaw, and does nothing at all without trial.env", async () => {
    oc.openclawIsAbsent.mockReturnValue(true);
    await expect(prepareTrialDefaults(PLACEHOLDER)).resolves.toEqual({ memory: "skipped" });
    oc.openclawIsAbsent.mockReturnValue(false);
    trial.isTrialBox.mockResolvedValue(false);
    await expect(prepareTrialDefaults(PLACEHOLDER)).resolves.toEqual({});
    expect(mem.stopped).not.toHaveBeenCalled();
    expect(mem.reset).not.toHaveBeenCalled();
  });
});
