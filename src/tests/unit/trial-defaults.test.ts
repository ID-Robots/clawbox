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

import { runTrialClaimDefaults, TRIAL_CLOUD_SPEECH_MODEL } from "@/lib/trial-defaults";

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
});

describe("runTrialClaimDefaults on a box without trial.env", () => {
  it("does nothing at all", async () => {
    trial.isTrialBox.mockResolvedValue(false);
    await expect(runTrialClaimDefaults(TOKEN)).resolves.toEqual({});
    expect(oc.readConfig).not.toHaveBeenCalled();
    expect(oc.runOpenclawConfigSetBatch).not.toHaveBeenCalled();
    expect(voice.enableVoiceAutoReplyIfUnset).not.toHaveBeenCalled();
    expect(cloud.applyClawaiCloudDefaults).not.toHaveBeenCalled();
  });
});

describe("runTrialClaimDefaults: voice (TASK-3380)", () => {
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
    await expect(runTrialClaimDefaults(TOKEN)).resolves.toMatchObject({ voice: "already" });
    expect(oc.runOpenclawConfigSetBatch).not.toHaveBeenCalled();
  });

  it("on Hermes writes no OpenClaw entry, and still runs the cloud defaults", async () => {
    harness.getActiveHarness.mockResolvedValue("hermes");
    await runTrialClaimDefaults(TOKEN);
    expect(oc.readConfig).not.toHaveBeenCalled();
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
