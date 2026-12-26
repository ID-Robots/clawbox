import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * src/lib/stt-channel.ts — the audio list a channel voice note walks.
 *
 * The ClawBox AI row runs a client of ours. The one before it was `openai` bound
 * to `deepseek:default` with our proxy as the endpoint, which the pinned core
 * refuses on every voice note (TASK-3997); boxes still carry it, and it has to be
 * replaced without a hand step.
 */

const config = vi.hoisted(() => ({
  read: vi.fn(),
  /** The strict reader; answers what `read` does unless a test says otherwise. */
  strict: vi.fn(),
  batch: vi.fn(),
  unset: vi.fn(),
  absent: vi.fn(),
}));
vi.mock("@/lib/openclaw-config", () => ({
  readConfig: (...a: unknown[]) => config.read(...a),
  readConfigStrict: (...a: unknown[]) => config.strict(...a),
  runOpenclawConfigSetBatch: (...a: unknown[]) => config.batch(...a),
  runOpenclawConfigUnset: (...a: unknown[]) => config.unset(...a),
  openclawIsAbsent: () => config.absent(),
}));
const token = vi.hoisted(() => ({ value: "claw_token" as string | null }));
vi.mock("@/lib/harness/credentials", () => ({
  CLAWBOX_AI_PROXY_URL: "https://clawbox.com/api/ai",
  resolveClawaiToken: async () => token.value,
}));
const local = vi.hoisted(() => ({ installed: true, forget: vi.fn() }));
vi.mock("@/lib/stt-local", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/stt-local")>()),
  localSttInstalled: async () => ({ installed: local.installed, detail: "" }),
  forgetLocalSttProbe: () => local.forget(),
}));
const store = vi.hoisted(() => new Map<string, unknown>());
/** The app's root: the owner's server's client script and the audio switch's mark live under it. */
const root = vi.hoisted(() => ({ dir: "/home/clawbox/clawbox" }));
vi.mock("@/lib/config-store", () => ({
  get: async (key: string) => store.get(key),
  set: async (key: string, value: unknown) => { store.set(key, value); },
  // The local-only AI lock (`cloudAiLockOn`) reads the store failing closed:
  // a reader that is not there reads as LOCKED, so the mock answers it.
  getKnown: async (key: string) => ({ value: store.get(key), known: true }),
  resolveConfigRoot: () => root.dir,
  setMany: async (entries: Record<string, unknown>) => {
    for (const [key, value] of Object.entries(entries)) {
      if (value === undefined) store.delete(key);
      else store.set(key, value);
    }
  },
}));

type Lib = typeof import("@/lib/stt-channel");
let lib: Lib;

const PROXY = "https://clawbox.com/api/ai";
/** As earlier releases wrote it, and as boxes in the field still carry it. */
const OLD_CLOUD = { provider: "openai", model: "gpt-4o-mini-transcribe", profile: "deepseek:default", capabilities: ["audio"] };
const CLOUD = {
  type: "cli",
  command: "/usr/bin/python3",
  args: ["/home/clawbox/clawbox/scripts/stt-cloud-client.py", "{{MediaPath}}"],
  timeoutSeconds: 120,
  capabilities: ["audio"],
};
const isLocal = (row: unknown) => JSON.stringify(row).includes("/stt-client.py");

/** What every ClawBox AI sign-in records beside the store, in openclaw.json's `auth.profiles`. */
const LINKED = { "deepseek:default": { provider: "deepseek", mode: "api_key" } };
/** An openclaw.json on a box signed in to ClawBox AI, with whatever else the fixture holds. */
function linked(cfg: Record<string, unknown> = {}): Record<string, unknown> {
  const profiles = (cfg.auth as { profiles?: Record<string, unknown> } | undefined)?.profiles;
  return { ...cfg, auth: { profiles: { ...LINKED, ...profiles } } };
}

/** Every key the writes touched, in order: sets by path, unsets as `-path`. */
function written(): string[] {
  const order: { at: number; key: string }[] = [];
  config.batch.mock.calls.forEach(([ops], i) => {
    for (const [key] of ops as string[][]) order.push({ at: config.batch.mock.invocationCallOrder[i], key });
  });
  config.unset.mock.calls.forEach(([key], i) => order.push({ at: config.unset.mock.invocationCallOrder[i], key: `-${key}` }));
  return order.sort((a, b) => a.at - b.at).map((entry) => entry.key);
}

function writtenModels(): unknown[] {
  for (const [ops] of config.batch.mock.calls) {
    const op = (ops as string[][]).find(([key]) => key === "tools.media.models");
    if (op) return JSON.parse(op[1]);
  }
  throw new Error("no tools.media.models write");
}

beforeEach(async () => {
  vi.resetModules();
  config.read.mockReset().mockResolvedValue(linked());
  config.strict.mockReset().mockImplementation((...a: unknown[]) => config.read(...a));
  config.batch.mockReset().mockResolvedValue(undefined);
  config.unset.mockReset().mockResolvedValue(undefined);
  config.absent.mockReset().mockReturnValue(false);
  token.value = "claw_token";
  local.installed = true;
  local.forget.mockReset();
  store.clear();
  vi.spyOn(console, "warn").mockImplementation(() => {});
  lib = await import("@/lib/stt-channel");
});

describe("readCloudSttBacking — may ClawBox AI transcribe a channel voice note?", () => {
  const held = (apiKey: string, profiles: unknown = LINKED) => ({ models: { providers: { deepseek: { apiKey } } }, auth: { profiles } });

  it("does for a ClawBox AI sign-in recorded as a key", async () => {
    config.read.mockResolvedValue(held("claw_token"));
    expect(await lib.readCloudSttBacking()).toEqual({ usable: true, reason: null });
  });

  it("does beside a ChatGPT sign-in: the core's openai credential is not asked", async () => {
    config.read.mockResolvedValue(held("claw_token", { ...LINKED, "openai:chatgpt": { provider: "openai", mode: "oauth" } }));
    expect(await lib.readCloudSttBacking()).toEqual({ usable: true, reason: null });
  });

  it("does not on a box with no ClawBox AI token, nor with an owner's own DeepSeek key", async () => {
    config.read.mockResolvedValue(held("sk-owner-deepseek"));
    expect((await lib.readCloudSttBacking()).reason).toBe("not_linked");
    token.value = null;
    config.read.mockResolvedValue(linked());
    expect((await lib.readCloudSttBacking()).reason).toBe("not_linked");
  });

  it("does not for a sign-in left over as OAuth, or one openclaw.json does not record", async () => {
    config.read.mockResolvedValue(held("claw_token", { "deepseek:default": { provider: "deepseek", mode: "oauth" } }));
    expect((await lib.readCloudSttBacking()).reason).toBe("profile_not_api_key");
    config.read.mockResolvedValue(held("claw_token", {}));
    expect((await lib.readCloudSttBacking()).reason).toBe("profile_missing");
  });
});

describe("syncChannelAudio", () => {
  it("writes the list, and no endpoint, while the cloud row is backed", async () => {
    expect(await lib.syncChannelAudio(["local", "cloud"], true)).toBe(true);
    expect(written()).toEqual(["tools.media.models"]);
    const models = writtenModels();
    expect(isLocal(models[0])).toBe(true);
    expect(models[1]).toEqual(CLOUD);
  });

  it("replaces the row of an earlier release and takes our endpoint away, signed in with ChatGPT or not", async () => {
    for (const profiles of [LINKED, { ...LINKED, "openai:chatgpt": { provider: "openai", mode: "oauth" } }]) {
      config.batch.mockClear();
      config.unset.mockClear();
      config.read.mockResolvedValue({ auth: { profiles }, tools: { media: { audio: { baseUrl: PROXY }, models: [OLD_CLOUD] } } });
      expect(await lib.syncChannelAudio(["cloud", "local"], true)).toBe(true);
      // The list first, then the endpoint; never the endpoint written back.
      expect(written()).toEqual(["tools.media.models", "-tools.media.audio.baseUrl"]);
      const models = writtenModels();
      expect(models[0]).toEqual(CLOUD);
      expect(isLocal(models[1])).toBe(true);
    }
  });

  it("takes the cloud row off a box whose ClawBox AI profile is a stale OAuth row, Whisper first in its place", async () => {
    config.read.mockResolvedValue({
      models: { providers: { deepseek: { apiKey: "claw_token" } } },
      auth: { profiles: { "deepseek:default": { provider: "deepseek", mode: "oauth" } } },
      tools: { media: { audio: { baseUrl: PROXY }, models: [CLOUD] } },
    });
    expect(await lib.syncChannelAudio(["cloud", "local"], true)).toBe(true);
    expect(written()).toEqual(["tools.media.models", "-tools.media.audio.baseUrl"]);
    const models = writtenModels();
    expect(models).toHaveLength(1);
    expect(isLocal(models[0])).toBe(true);
  });

  it("leaves an endpoint that is not ours where it is", async () => {
    token.value = null;
    config.read.mockResolvedValue({ tools: { media: { audio: { baseUrl: "https://whisper.lan/v1" }, models: [CLOUD] } } });
    await lib.syncChannelAudio(["local", "cloud"], true);
    expect(config.unset).not.toHaveBeenCalled();
  });

  it("leaves an endpoint the owner saved while the list was being written", async () => {
    const media = (baseUrl: string) => linked({ tools: { media: { audio: { baseUrl }, models: [OLD_CLOUD] } } });
    config.read.mockResolvedValue(media(PROXY));
    config.batch.mockImplementation(async () => { config.read.mockResolvedValue(media("http://192.0.2.10:9000/v1")); });
    expect(await lib.syncChannelAudio(["cloud", "local"], true)).toBe(true);
    expect(config.batch).toHaveBeenCalled();
    expect(config.unset).not.toHaveBeenCalled();
  });

  it("writes nothing once the list and the endpoint already say it", async () => {
    token.value = null;
    config.read.mockResolvedValue({ tools: { media: { models: [] } } });
    expect(await lib.syncChannelAudio(["local", "cloud"], false)).toBe(false);
    expect(config.batch).not.toHaveBeenCalled();
    expect(config.unset).not.toHaveBeenCalled();
  });

  it("only takes our endpoint away when the list is already right", async () => {
    token.value = null;
    config.read.mockResolvedValue({ tools: { media: { audio: { baseUrl: `${PROXY}/` }, models: [] } } });
    expect(await lib.syncChannelAudio(["cloud", "local"], false)).toBe(true);
    expect(written()).toEqual(["-tools.media.audio.baseUrl"]);
  });

  it("keeps rows that are not audio rows", async () => {
    const vision = { provider: "openai", model: "gpt-6-astra", capabilities: ["image"] };
    config.read.mockResolvedValue(linked({ tools: { media: { models: [vision, OLD_CLOUD] } } }));
    await lib.syncChannelAudio(["cloud"], true);
    expect(writtenModels()).toEqual([vision, CLOUD]);
  });

  /**
   * `resolveClawaiToken` reads openclaw.json again with `readConfig`, which
   * answers `{}` for a file caught half-written by a concurrent `config set` —
   * the moment right after a provider save or a gateway start this pass runs
   * in. The strict read this pass already holds has the token.
   */
  it("keeps a backed cloud row when the token's second read of the file comes back empty", async () => {
    token.value = null;
    config.read.mockResolvedValue(linked({
      models: { providers: { deepseek: { apiKey: "claw_token" } } },
      tools: { media: { models: [CLOUD] } },
    }));
    expect(await lib.syncChannelAudio(["cloud", "local"], false)).toBe(false);
    expect(config.batch).not.toHaveBeenCalled();
    expect(config.unset).not.toHaveBeenCalled();
  });

  it("serialises its writers, so two at once cannot both read the same old list", async () => {
    let release!: () => void;
    config.batch.mockImplementationOnce(() => new Promise<void>((resolve) => { release = resolve; }));
    const first = lib.syncChannelAudio(["local", "cloud"], true);
    const second = lib.syncChannelAudio(["cloud", "local"], true);
    await vi.waitFor(() => expect(config.batch).toHaveBeenCalledTimes(1));
    expect(config.read).toHaveBeenCalledTimes(1);
    release();
    await Promise.all([first, second]);
    expect(config.read).toHaveBeenCalledTimes(2);
  });
});

describe("reconcileChannelAudio — boot, a Whisper install, a provider save", () => {
  it("puts the installed engine into the list, first, on a box with no stored pick", async () => {
    config.read.mockResolvedValue(linked({ tools: { media: { audio: { baseUrl: PROXY }, models: [CLOUD] } } }));
    expect(await lib.reconcileChannelAudio({ trigger: "whisper-install" })).toBe(true);
    const models = writtenModels();
    expect(isLocal(models[0])).toBe(true);
    expect(models[1]).toEqual(CLOUD);
  });

  it("keeps the order the owner stored", async () => {
    store.set("stt_primary", "cloud");
    await lib.reconcileChannelAudio({ trigger: "boot" });
    const models = writtenModels();
    expect(models[0]).toEqual(CLOUD);
    expect(isLocal(models[1])).toBe(true);
  });

  it("works on a box with no ClawBox AI subscription at all — the box whose engine is all it has", async () => {
    token.value = null;
    store.set("stt_primary", "cloud");
    await lib.reconcileChannelAudio({ trigger: "boot" });
    const models = writtenModels();
    expect(models).toHaveLength(1);
    expect(isLocal(models[0])).toBe(true);
  });

  it("asks python again after an install, rather than trusting the minute-old 'missing'", async () => {
    await lib.reconcileChannelAudio({ trigger: "whisper-install", freshProbe: true });
    expect(local.forget).toHaveBeenCalledTimes(1);
    await lib.reconcileChannelAudio({ trigger: "boot" });
    expect(local.forget).toHaveBeenCalledTimes(1);
  });

  it("does nothing on the edition without an OpenClaw gateway", async () => {
    config.absent.mockReturnValue(true);
    expect(await lib.reconcileChannelAudio({ trigger: "boot" })).toBe(false);
    expect(config.read).not.toHaveBeenCalled();
  });

  /**
   * The pass nobody asked for runs at every boot and after every provider
   * save. An owner who pointed transcription at their own server or service
   * keeps it, as gateway-pre-start.sh has always let them.
   */
  it("leaves an owner's own transcription route alone", async () => {
    const deepgram = { provider: "deepgram", model: "nova-3", capabilities: ["audio"] };
    config.read.mockResolvedValue({ tools: { media: { models: [deepgram] } } });
    expect(await lib.reconcileChannelAudio({ trigger: "boot" })).toBe(false);
    config.read.mockResolvedValue({ tools: { media: { audio: { baseUrl: "https://whisper.lan/v1" }, models: [CLOUD] } } });
    expect(await lib.reconcileChannelAudio({ trigger: "provider" })).toBe(false);
    expect(config.batch).not.toHaveBeenCalled();
    expect(config.unset).not.toHaveBeenCalled();
  });

  it("still takes back a list it wrote, in the older shape without the profile too", async () => {
    const legacy = { provider: "openai", model: "gpt-4o-mini-transcribe", capabilities: ["audio"] };
    store.set("stt_primary", "cloud");
    for (const [old, trigger] of [[legacy, "boot"], [OLD_CLOUD, "provider"]] as const) {
      config.batch.mockClear();
      config.read.mockResolvedValue(linked({ tools: { media: { audio: { baseUrl: PROXY }, models: [old] } } }));
      expect(await lib.reconcileChannelAudio({ trigger })).toBe(true);
      const models = writtenModels();
      expect(models[0]).toEqual(CLOUD);
      expect(isLocal(models[1])).toBe(true);
    }
  });

  it("an owner's own engine pick in Settings still writes over a route that is not ours", async () => {
    const deepgram = { provider: "deepgram", model: "nova-3", capabilities: ["audio"] };
    config.read.mockResolvedValue({ tools: { media: { models: [deepgram] } } });
    expect(await lib.syncChannelAudio(["local", "cloud"], true)).toBe(true);
  });

  it("writes nothing over a config it could not read", async () => {
    // `readConfig` answers `{}` for it, as it does on a box, and a list rebuilt
    // from that drops every row that is not an audio row of ours.
    config.read.mockResolvedValue({});
    config.strict.mockRejectedValue(new Error("Unexpected end of JSON input"));
    await expect(lib.reconcileChannelAudio({ trigger: "boot" })).rejects.toThrow();
    expect(config.batch).not.toHaveBeenCalled();
  });

  it("keeps the owner's cloud-first order when the token's second read of the file comes back empty", async () => {
    store.set("stt_primary", "cloud");
    token.value = null;
    const { buildAudioModels } = await import("@/lib/stt-preference");
    const settled = buildAudioModels(["cloud", "local"], true, true);
    config.read.mockResolvedValue(linked({
      models: { providers: { deepseek: { apiKey: "claw_token" } } },
      tools: { media: { models: settled } },
    }));
    expect(await lib.reconcileChannelAudio({ trigger: "provider" })).toBe(false);
    expect(config.batch).not.toHaveBeenCalled();
    expect(config.unset).not.toHaveBeenCalled();
  });

  it("writes nothing when channels already hear the way the box would", async () => {
    store.set("stt_primary", "local");
    await lib.reconcileChannelAudio({ trigger: "boot" });
    const settled = writtenModels();
    config.read.mockResolvedValue(linked({ tools: { media: { models: settled } } }));
    config.batch.mockClear();
    expect(await lib.reconcileChannelAudio({ trigger: "boot" })).toBe(false);
    expect(config.batch).not.toHaveBeenCalled();
  });
});

describe("channel voice notes under the local-only AI lock (TASK-2501)", () => {
  /**
   * The case the lock has to answer itself: openclaw.json holds the ClawBox
   * AI key, and this module reads it from there before it ever asks
   * `resolveClawaiToken` — so "no token under the lock" alone would not keep
   * the cloud row out.
   */
  const heldInFile = (cfg: Record<string, unknown> = {}) =>
    linked({ ...cfg, models: { providers: { deepseek: { apiKey: "claw_token" } } } });

  it("reads the cloud row as unusable, with the lock as the reason", async () => {
    store.set("ai_cloud_lock", true);
    config.read.mockResolvedValue(heldInFile());
    expect(await lib.readCloudSttBacking()).toEqual({ usable: false, reason: "cloud_ai_locked" });
  });

  it("takes the cloud row and our endpoint out at boot, whatever order the owner stored", async () => {
    store.set("ai_cloud_lock", true);
    store.set("stt_primary", "cloud");
    config.read.mockResolvedValue(heldInFile({ tools: { media: { audio: { baseUrl: PROXY }, models: [OLD_CLOUD] } } }));
    expect(await lib.reconcileChannelAudio({ trigger: "boot" })).toBe(true);
    expect(writtenModels().every(isLocal)).toBe(true);
    expect(written()).toEqual(["tools.media.models", "-tools.media.audio.baseUrl"]);
  });

  it("writes the cloud row back once the lock is off", async () => {
    store.set("stt_primary", "cloud");
    config.read.mockResolvedValue(heldInFile());
    await lib.reconcileChannelAudio({ trigger: "boot" });
    expect(writtenModels()[0]).toEqual(CLOUD);
  });
});

// TASK-2501 PR-D: the owner's own speech server, and the local-only AI lock.
const endpointRow = () => ({
  type: "cli",
  command: "/usr/bin/python3",
  args: [`${root.dir}/scripts/stt-endpoint-client.py`, "{{MediaPath}}"],
  timeoutSeconds: 120,
  capabilities: ["audio"],
});
const ENDPOINT_RECORD = { baseUrl: "http://192.168.1.20:8000/v1", model: "whisper-1" }; // public-hygiene: allow a private-range address the test needs to exercise the local-only rule

describe("the local-only AI lock on channel voice notes", () => {
  it("reads no cloud backing under the lock, whatever the credential", async () => {
    store.set("ai_cloud_lock", true);
    expect(await lib.readCloudSttBacking()).toEqual({ usable: false, reason: "cloud_ai_locked" });
  });

  it("takes the cloud row and our endpoint back, and writes the box's engine alone", async () => {
    store.set("ai_cloud_lock", true);
    config.read.mockResolvedValue(linked({ tools: { media: { audio: { baseUrl: PROXY }, models: [CLOUD] } } }));
    expect(await lib.syncChannelAudio(["cloud", "local"], true)).toBe(true);
    expect(written()).toEqual(["tools.media.models", "-tools.media.audio.baseUrl"]);
    const models = writtenModels();
    expect(models).toHaveLength(1);
    expect(isLocal(models[0])).toBe(true);
  });

  it("writes the owner's server alone when it is chosen, and recognises the row as ours at boot", async () => {
    store.set("ai_cloud_lock", true);
    store.set("stt_primary", "endpoint");
    store.set("stt_endpoint", ENDPOINT_RECORD);
    config.read.mockResolvedValue(linked({ tools: { media: { audio: { baseUrl: PROXY }, models: [CLOUD] } } }));
    expect(await lib.reconcileChannelAudio({ trigger: "boot" })).toBe(true);
    expect(writtenModels()).toEqual([endpointRow()]);
    // The next boot finds it ours and in force: nothing to write.
    config.batch.mockClear();
    config.unset.mockClear();
    config.read.mockResolvedValue(linked({ tools: { media: { models: [endpointRow()] } } }));
    expect(await lib.reconcileChannelAudio({ trigger: "boot" })).toBe(false);
    expect(written()).toEqual([]);
  });

  it("switches transcription off when the lock leaves no engine, and back on once it is lifted", async () => {
    const fs = await import("fs");
    const os = await import("os");
    const path = await import("path");
    root.dir = fs.mkdtempSync(path.join(os.tmpdir(), "stt-channel-root-"));
    const marker = path.join(root.dir, "data", ".channel-audio-lock-off");
    store.set("ai_cloud_lock", true);
    local.installed = false;
    config.read.mockResolvedValue(linked({ tools: { media: { audio: { baseUrl: PROXY }, models: [CLOUD] } } }));
    expect(await lib.syncChannelAudio(["cloud", "local"], false)).toBe(true);
    expect(written()).toEqual(["tools.media.models", "tools.media.audio.enabled", "-tools.media.audio.baseUrl"]);
    expect(writtenModels()).toEqual([]);
    expect(fs.existsSync(marker)).toBe(true);
    expect(lib.channelAudioLockOffPath()).toBe(marker);

    // Lifted: the switch ClawBox turned off is turned back on, the cloud row returns.
    config.batch.mockClear();
    config.unset.mockClear();
    store.set("ai_cloud_lock", false);
    config.read.mockResolvedValue(linked({ tools: { media: { audio: { enabled: false }, models: [] } } }));
    expect(await lib.syncChannelAudio(["cloud", "local"], false)).toBe(true);
    expect(written()).toEqual(["tools.media.models", "-tools.media.audio.enabled"]);
    expect(fs.existsSync(marker)).toBe(false);
    fs.rmSync(root.dir, { recursive: true, force: true });
    root.dir = "/home/clawbox/clawbox";
  });

  it("has transcription off before our endpoint's removal, which can fail", async () => {
    const fs = await import("fs");
    const os = await import("os");
    const path = await import("path");
    root.dir = fs.mkdtempSync(path.join(os.tmpdir(), "stt-channel-root-"));
    store.set("ai_cloud_lock", true);
    local.installed = false;
    config.read.mockResolvedValue(linked({ tools: { media: { audio: { baseUrl: PROXY }, models: [CLOUD] } } }));
    // The file is caught half-written by the second read.
    config.strict.mockImplementationOnce((...a: unknown[]) => config.read(...a)).mockRejectedValueOnce(new Error("half-written"));
    await expect(lib.syncChannelAudio(["cloud", "local"], false)).rejects.toThrow("half-written");
    expect(written()).toEqual(["tools.media.models", "tools.media.audio.enabled"]);
    fs.rmSync(root.dir, { recursive: true, force: true });
    root.dir = "/home/clawbox/clawbox";
  });

  it("never turns on a switch the owner turned off", async () => {
    store.set("ai_cloud_lock", false);
    config.read.mockResolvedValue(linked({ tools: { media: { audio: { enabled: false }, models: [CLOUD] } } }));
    local.installed = false;
    expect(await lib.syncChannelAudio(["cloud", "local"], false)).toBe(false);
    expect(written()).toEqual([]);
  });

  it("without the lock puts the owner's server first with the old chain behind it", async () => {
    store.set("stt_endpoint", ENDPOINT_RECORD);
    expect(await lib.syncChannelAudio(["endpoint", "local", "cloud"], true)).toBe(true);
    const models = writtenModels();
    expect(models[0]).toEqual(endpointRow());
    expect(isLocal(models[1])).toBe(true);
    expect(models[2]).toEqual(CLOUD);
  });
});
