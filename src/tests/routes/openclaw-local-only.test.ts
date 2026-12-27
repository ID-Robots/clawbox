import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { execFileSync, spawnSync } from "child_process";
import fs from "fs";
import os from "os";
import path from "path";
import { NextRequest } from "next/server";

// Starts a real process (python3): past vitest's 5 s default on a loaded runner.
vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });

/**
 * OpenClaw's Local-only mode holds the cloud AI lock (TASK-4000): the primary
 * it flips is only the chat, and speech, pictures and channel voice notes ask
 * the lock. The settings store, openclaw.json, the routes and the gateway's own
 * start script are real here; the gateway and the network are not.
 */

// The settings store reads its root once, at import.
const box = vi.hoisted(() => {
  const dir = `${process.env.TMPDIR ?? "/tmp"}/clawbox-openclaw-local-only-${process.pid}-${process.hrtime.bigint()}`;
  const saved = { HOME: process.env.HOME, CLAWBOX_ROOT: process.env.CLAWBOX_ROOT, OPENCLAW_HOME: process.env.OPENCLAW_HOME };
  process.env.HOME = dir;
  process.env.CLAWBOX_ROOT = dir;
  process.env.OPENCLAW_HOME = `${dir}/.openclaw`;
  return { dir, saved };
});

const gateway = vi.hoisted(() => ({ batch: vi.fn(), unset: vi.fn(), restart: vi.fn(), aligned: Promise.resolve() as Promise<unknown>, aligns: 0, harness: "openclaw" }));
vi.mock("@/lib/gateway-hot-apply", async (importOriginal) =>
  (await import("@/tests/helpers/gateway-hot-apply")).gatewayHotApplyMock(importOriginal));
vi.mock("@/lib/openclaw-config", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/openclaw-config")>()),
  callGatewayRpc: vi.fn(),
  gatewayIsAbsent: () => false,
  openclawIsAbsent: () => false,
  restartGateway: gateway.restart,
  runOpenclawConfigSet: (op: string[]) => gateway.batch([op]),
  runOpenclawConfigSetBatch: gateway.batch,
  runOpenclawConfigUnset: gateway.unset,
}));
// The real one, with its end to wait for: the switch runs it after it answered.
vi.mock("@/lib/stt-channel", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/stt-channel")>();
  return {
    ...actual,
    reconcileChannelAudio: (options: Parameters<typeof actual.reconcileChannelAudio>[0]) => {
      gateway.aligns += 1;
      return (gateway.aligned = actual.reconcileChannelAudio(options));
    },
  };
});
// Who may switch is hermes-local-only.test.ts's subject: this is the owner.
vi.mock("@/lib/owner-session", () => ({ hasOwnerSession: async () => true }));
vi.mock("@/lib/harness", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/harness")>()),
  getActiveHarness: async () => gateway.harness,
}));
vi.mock("@/app/setup-api/ai-models/catalog/route", () => ({ notifyProviderSetChanged: vi.fn(), refreshInBackground: vi.fn() }));
vi.mock("@/lib/openclaw-session-store", () => ({ listAgentIds: () => [], sessionStorePath: () => null, readSessionEntries: () => [] }));
// No engine of the box's own: whatever still answers, answers from the cloud.
vi.mock("@/lib/stt-local", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/stt-local")>()),
  localSttInstalled: async () => ({ installed: false, detail: "The on-box transcriber is not installed." }),
}));
vi.mock("@/lib/stt-remux", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/stt-remux")>()),
  audioForCloud: async (audio: object) => ({ ...audio, prepared: "as-is" }),
}));

import { adoptLocalOnlyLock, isCloudAiLocked, isCloudAiLockedSync, settleLocalOnlyLock, readCloudAiLock, writeCloudAiLock } from "@/lib/ai-cloud-lock";
import { withLocalAiTransitionLock } from "@/lib/local-ai-transition-lock";
import { getAll, setMany } from "@/lib/config-store";
import { POST } from "@/app/setup-api/local-ai/exclusive/route";
import { localOnlyRefusal } from "../../../scripts/openclaw-plugins/clawbox-spend-cap/spend-cap.mjs";

type Json = Record<string, unknown>;
const REPO = path.resolve(__dirname, "../../..");
const SCRIPT = path.join(REPO, "scripts/gateway-pre-start.sh");
const hasPython3 = spawnSync("python3", ["--version"], { stdio: "ignore" }).status === 0;
const STORE = path.join(box.dir, "data", "config.json");
const CONFIG = path.join(box.dir, ".openclaw", "openclaw.json");
const HELD = path.join(box.dir, ".openclaw", ".media-local-only-held.json");
const PROXY = "https://clawbox.com/api/ai";
const FLASH = "deepseek/deepseek-v4-flash";
const LOCAL = "llamacpp/gemma4-e2b-it-q4_0";
/** A linked box as ClawBox AI's sign-in leaves it: chat, pictures, voice and transcription in the cloud. */
const LINKED = {
  auth: { profiles: { "deepseek:default": { provider: "deepseek", mode: "api_key" } } },
  models: {
    providers: {
      deepseek: { baseUrl: PROXY, apiKey: "claw_testtoken0000000000000000000", models: [{ id: "deepseek-v4-flash", input: ["text", "image"] }] },
      llamacpp: { baseUrl: "http://127.0.0.1:8080/v1", models: [{ id: "gemma4-e2b-it-q4_0", input: ["text"] }] },
    },
  },
  agents: { defaults: { model: { primary: FLASH, fallbacks: [] }, imageModel: { primary: FLASH } } },
  tools: {
    media: {
      audio: {},
      models: [{ type: "cli", command: "/usr/bin/python3", args: [`${box.dir}/scripts/stt-cloud-client.py`, "{{MediaPath}}"], timeoutSeconds: 120, capabilities: ["audio"] }],
    },
  },
  tts: {
    provider: "openai",
    providers: { openai: { baseUrl: PROXY, apiKey: "claw_testtoken0000000000000000000", model: "gpt-4o-mini-tts", voice: "alloy", clawboxManaged: true } },
  },
};

const config = () => JSON.parse(fs.readFileSync(CONFIG, "utf-8")) as typeof LINKED & Json;
const writeConfig = (next: unknown) => fs.writeFileSync(CONFIG, JSON.stringify(next));
const store = () => JSON.parse(fs.readFileSync(STORE, "utf-8")) as Json;
const json = (url: string, body: Json) => new Request(`http://localhost${url}`, {
  method: "POST",
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify(body),
});
const toggle = async (enabled: boolean) => {
  const before = gateway.aligns;
  const res = await POST(json("/setup-api/local-ai/exclusive", { enabled }));
  // Not an assertion: the cases below say what a switch without it does wrong.
  if (res.ok) await vi.waitFor(() => expect(gateway.aligns).toBe(before + 1)).catch(() => undefined);
  await gateway.aligned;
  return { status: res.status, body: (await res.json()) as Json };
};

beforeAll(() => {
  fs.mkdirSync(path.join(box.dir, ".openclaw"), { recursive: true });
});

afterAll(() => {
  vi.unstubAllGlobals();
  for (const [key, value] of Object.entries(box.saved)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  fs.rmSync(box.dir, { recursive: true, force: true });
});

beforeEach(async () => {
  fs.rmSync(path.join(box.dir, "data"), { recursive: true, force: true });
  fs.rmSync(HELD, { force: true });
  await setMany({ local_ai_model: LOCAL });
  writeConfig(LINKED);
  gateway.restart.mockReset().mockResolvedValue(undefined);
  gateway.harness = "openclaw";
  const assign = (next: Json, key: string, value?: string) => {
    const at = key.split(".");
    const last = at.pop() as string;
    let node = next;
    for (const step of at) node = (node[step] ??= {}) as Json;
    if (value === undefined) delete node[last];
    else node[last] = JSON.parse(value);
    return next;
  };
  gateway.batch.mockReset().mockImplementation(async (ops: string[][]) => writeConfig(ops.reduce((next, [key, value]) => assign(next, key, value), config() as Json)));
  gateway.unset.mockReset().mockImplementation(async (key: string) => writeConfig(assign(config(), key)));
});

describe("the switch and the lock", () => {
  it("On sets the lock with the mode, before the gateway restarts; Off gives back the unlocked box", async () => {
    // Recorded, not asserted here: the route answers 200 over a restart that threw.
    const seen: unknown[] = [];
    gateway.restart.mockImplementation(async () => { seen.push([store().local_only_mode === true, await isCloudAiLocked(), store().local_only_restart_owed]); });
    expect((await toggle(true)).status).toBe(200);
    expect(store()).toMatchObject({ local_only_mode: true, ai_cloud_lock: true });
    expect((await toggle(false)).status).toBe(200);
    // Nothing of the mode's is left behind, the lock's key included.
    expect(store()).toEqual({ local_ai_model: LOCAL });
    // Owed from the same write on, so a web server that dies before the restart still knows.
    expect(seen).toEqual([[true, true, true], [false, false, true]]);
  });

  it("does not go on while a box with both harnesses runs Hermes, and can still be left there", async () => {
    gateway.harness = "hermes";
    expect(await toggle(true)).toMatchObject({ status: 409, body: { code: "hermes_active" } });
    expect(store()).toEqual({ local_ai_model: LOCAL });
    expect(config()).toEqual(LINKED);
    gateway.harness = "openclaw";
    await toggle(true);
    gateway.harness = "hermes";
    expect((await toggle(false)).status).toBe(200);
    expect(store()).toEqual({ local_ai_model: LOCAL });
  });

  it("asked again after a restart that was refused, it restarts; after one that was taken, it has nothing to do", async () => {
    gateway.restart.mockRejectedValueOnce(new Error("Unit is masked"));
    expect((await toggle(true)).body.warning).toMatch(/restart failed/);
    // In the store, so a web server that restarts meanwhile still knows.
    const { local_only_restart_owed: owed, ...on } = store();
    expect(owed).toBe(true);
    expect((await toggle(true)).body.warning).toMatch(/is restarting to apply it/);
    expect((await toggle(true)).body).toEqual({ enabled: true });
    expect(gateway.restart).toHaveBeenCalledTimes(2);
    expect(store()).toEqual(on);
  });

  it("does not call a restart that was taken a failed one when the store fails right after it", async () => {
    gateway.restart.mockImplementation(async () => { fs.writeFileSync(STORE, "{ torn"); });
    const { warning } = (await toggle(true)).body;
    expect(warning).toMatch(/is restarting to apply it/);
    expect(warning).not.toMatch(/restart failed/);
  });

  it("still owes a restart that failed after it was taken, and an older one that comes back does not settle a newer one", async () => {
    const early = vi.mocked((await import("@/lib/gateway-hot-apply")).restartGatewayAnsweringEarly);
    early.mockResolvedValueOnce({ back: Promise.resolve(false) });
    await toggle(true);
    expect(store().local_only_restart_owed).toBe(true);
    let older = (_up: boolean) => {};
    early.mockResolvedValueOnce({ back: new Promise((settle) => { older = settle; }) });
    expect((await POST(json("/setup-api/local-ai/exclusive", { enabled: true }))).status).toBe(200);
    early.mockResolvedValueOnce({ back: Promise.resolve(false) });
    await toggle(false);
    older(true);
    await new Promise((settle) => setTimeout(settle, 50));
    expect(store().local_only_restart_owed).toBe(true);
    await toggle(false);
    expect(store()).toEqual({ local_ai_model: LOCAL });
  });

  it("takes back the lock an earlier version's Off left behind", async () => {
    await toggle(true);
    // A version from before TASK-4000 clears the mode and knows nothing of the lock.
    await setMany({ local_only_mode: undefined, local_only_saved_primary: undefined });
    await toggle(true);
    await toggle(false);
    expect(store()).toEqual({ local_ai_model: LOCAL });
  });

  it("gives back a lock set by hand before the mode, pinned or not", async () => {
    for (const [pinned, stored] of [[false, true], [true, "pinned"]] as const) {
      await writeCloudAiLock({ locked: true, pinned });
      await toggle(true);
      expect(store().ai_cloud_lock).toBe(stored);
      await toggle(false);
      expect(store()).toEqual({ local_ai_model: LOCAL, ai_cloud_lock: stored });
    }
  });

  it("leaves a lock pinned while the mode was on", async () => {
    await toggle(true);
    await writeCloudAiLock({ locked: true, pinned: true });
    await toggle(false);
    expect(await readCloudAiLock()).toEqual({ locked: true, pinned: true });
  });

  it("a failed switch leaves the mode and the lock as they were", async () => {
    gateway.batch.mockRejectedValueOnce(new Error("refused"));
    expect((await toggle(true)).status).toBe(500);
    expect(store().local_only_mode).toBeUndefined();
    expect(store().ai_cloud_lock).toBeUndefined();

    await toggle(true);
    const on = store();
    gateway.batch.mockRejectedValueOnce(new Error("refused"));
    expect((await toggle(false)).status).toBe(500);
    expect(store()).toEqual(on);
    // And the retry still has the earlier value.
    await toggle(false);
    expect(await isCloudAiLocked()).toBe(false);
  });

  it("does not leave the mode standing without its model, or carry its lock to the other harness", async () => {
    await toggle(true);
    const { POST: localAi } = await import("@/app/setup-api/local-ai/route");
    const off = await localAi(json("/setup-api/local-ai", { action: "disable" }));
    expect([off.status, (await off.json()).code]).toEqual([409, "local_only_mode"]);
    const swaps = await import("@/lib/harness-swap");
    const { claimSwap, preflightSwap, releaseSwap } = swaps;
    expect(await preflightSwap("hermes", { updateLocked: async () => false })).toMatchObject({ status: 409, code: "local_only_mode" });
    // Nor does it go on over a swap that has already asked.
    await toggle(false);
    expect(await claimSwap("hermes", async () => false)).toBe("claimed");
    const during = await toggle(true);
    releaseSwap();
    expect([during.status, during.body.code]).toEqual([409, "harness_swap_running"]);
    const asked = vi.spyOn(swaps, "swapInProgress").mockResolvedValue({ inProgress: false, target: null, unknown: true });
    const unsure = await toggle(true);
    asked.mockRestore();
    expect([unsure.status, unsure.body.code]).toEqual([503, "unit_unknown"]);
    expect(await getAll()).not.toHaveProperty("local_only_mode");
  });
});

describe("a box whose mode was on before the mode set the lock", () => {
  beforeEach(() => setMany({ local_only_mode: true, local_only_saved_primary: FLASH }));

  it("gets the lock at the web server's start, once, and Off takes it away again", async () => {
    expect(await isCloudAiLocked()).toBe(false);
    expect(await adoptLocalOnlyLock()).toBe(true);
    expect(await isCloudAiLocked()).toBe(true);
    const adopted = store();
    expect(await adoptLocalOnlyLock()).toBe(false);
    expect(store()).toEqual(adopted);
    await toggle(false);
    expect(await isCloudAiLocked()).toBe(false);
  });

  it("keeps a lock its owner had set by hand as the earlier one", async () => {
    await writeCloudAiLock({ locked: true, pinned: false });
    await adoptLocalOnlyLock();
    await toggle(false);
    expect(await isCloudAiLocked()).toBe(true);
  });

  it("is asked at every start, on an OpenClaw box only, before the server answers", () => {
    const boot = fs.readFileSync(path.join(REPO, "src/instrumentation.ts"), "utf-8");
    expect(boot).toMatch(/if \(!gatewayIsAbsent\(\)\) await settleLocalOnlyLock\(\)/);
  });

  it("does not come back on when Off is pressed while the lock is still being set", async () => {
    let release = () => {};
    const off = withLocalAiTransitionLock(async () => {
      await new Promise<void>((go) => { release = go; });
      await setMany({ local_only_mode: undefined, local_only_saved_primary: undefined });
    });
    const settling = settleLocalOnlyLock(20);
    await new Promise((settle) => setTimeout(settle, 20));
    release();
    await Promise.all([off, settling]);
    expect(store()).toEqual({ local_ai_model: LOCAL });
  });

  it("is locked while the store cannot be read at that start, and gets the lock once it can", async () => {
    const whole = fs.readFileSync(STORE, "utf-8");
    fs.writeFileSync(STORE, "{ torn");
    await settleLocalOnlyLock(20);
    expect(await isCloudAiLocked()).toBe(true);
    fs.writeFileSync(STORE, whole);
    await vi.waitFor(() => expect(store()).toMatchObject({ local_only_mode: true, ai_cloud_lock: true, local_only_kept_lock: false }));
  });

  it("is locked while the store can be read but not take the lock, and until it has", async () => {
    // Where the store writes first, taken: that stops any user, root too.
    fs.mkdirSync(`${STORE}.tmp`);
    try {
      await settleLocalOnlyLock(20);
      expect(store()).not.toHaveProperty("ai_cloud_lock");
      expect([await isCloudAiLocked(), isCloudAiLockedSync()]).toEqual([true, true]);
    } finally {
      fs.rmdirSync(`${STORE}.tmp`);
    }
    await vi.waitFor(() => expect(store()).toMatchObject({ ai_cloud_lock: true }));
    await toggle(false);
    expect([await isCloudAiLocked(), isCloudAiLockedSync()]).toEqual([false, false]);
  });

  it("writes nothing on a box whose mode is off", async () => {
    await setMany({ local_only_mode: undefined, local_only_saved_primary: undefined });
    expect(await adoptLocalOnlyLock()).toBe(false);
    expect(store()).toEqual({ local_ai_model: LOCAL });
  });
});

describe("with the mode on, nothing of these goes to the cloud", () => {
  const cloud = vi.fn();
  const recording = () => {
    const form = new FormData();
    form.set("file", new Blob([new Uint8Array(Buffer.from("a recording"))], { type: "audio/webm" }), "recording.webm");
    return new NextRequest("http://localhost/setup-api/chat/transcribe", { method: "POST", body: form } as unknown as ConstructorParameters<typeof NextRequest>[1]);
  };
  const PICTURE = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
  /** Every path of the card the web server owns: what it asks, and the code of its refusal. */
  const PATHS: [string, () => Promise<unknown>][] = [
    ["chat transcription", async () => (await (await import("@/app/setup-api/chat/transcribe/route")).POST(recording())).json()],
    ["voice sample", async () => (await (await import("@/app/setup-api/tts/sample/route")).POST(json("/setup-api/tts/sample", { text: "Hello", engine: "cloud" }))).json()],
    ["spoken reply", async () => (await (await import("@/app/setup-api/tts/speak/route")).POST(json("/setup-api/tts/speak", { text: "Hello" }))).json()],
    ["picture description", async () => (await import("@/lib/vision-describe")).describeImage(PICTURE)],
    ["picture generation", async () => (await import("@/lib/harness/clawai-images")).generateClawaiImageBytes("a cat")],
  ];

  beforeEach(async () => {
    cloud.mockReset().mockImplementation(async (url: unknown) => { throw new Error(`asked ${String(url)}`); });
    vi.stubGlobal("fetch", cloud);
    await setMany({ voice_auto_reply: true, clawai_token: "claw_testtoken0000000000000000000" });
  });

  it.each(PATHS)("%s asks the cloud before the switch, and never after it", async (_name, ask) => {
    const outcome = () => ask().then((answer) => answer, (err: unknown) => ({ error: err instanceof Error ? err.message : String(err) }));
    await outcome();
    expect(cloud.mock.calls.map(([url]) => String(url)).filter((url) => url.startsWith(PROXY))).not.toEqual([]);

    await toggle(true);
    cloud.mockClear();
    const answer = JSON.stringify(await outcome());
    expect(cloud.mock.calls.map(([url]) => String(url))).toEqual([]);
    // In words, not silence.
    expect(answer).toMatch(/"(error|message)":"[A-Z][^"]{20,}/);
  });

  it("the gateway's picture tool is refused before it runs", async () => {
    const env = { CLAWBOX_ROOT: box.dir } as unknown as NodeJS.ProcessEnv;
    expect(localOnlyRefusal("image_generate", {}, env)).toBeNull();
    await toggle(true);
    expect(localOnlyRefusal("image_generate", {}, env)).toMatch(/turn the mode off in Settings/);
  });
});

/** The gateway start's transcription part, whole, over openclaw.json as it is: what a restart does to it. */
function gatewayStart(): { changed: boolean; lockApplied: boolean; vision: string | null; look: string[] } {
  const src = fs.readFileSync(SCRIPT, "utf-8");
  const part = (from: string, to: string) => {
    const start = src.indexOf(from);
    const end = src.indexOf(to, start);
    if (start < 0 || end < 0) throw new Error(`block not found: ${from}`);
    return src.slice(start, end);
  };
  const program = [
    "import json, os, re, sys",
    "cfg = json.load(open(sys.argv[1]))",
    "changed = False",
    "CLAWBOX_OPENCLAW_V2 = True",
    'agents_defaults = cfg.setdefault("agents", {}).setdefault("defaults", {})',
    '_agents_block = cfg["agents"]',
    'deepseek_provider = cfg["models"]["providers"]["deepseek"]',
    part("# Migration: ClawBox AI is ONE model (TASK-2261).", "# Migration: ClawBox AI image generation."),
    "_clawai_openai_route_is_ours = True",
    `_clawai_proxy_base_url = ${JSON.stringify(PROXY)}`,
    part("# Migration: ClawBox AI speech to text.", "# Migration: ClawBox AI cloud voice"),
    "json.dump(cfg, open(sys.argv[1], 'w'))",
    "for _file in (globals().get('_clawbox_media_held_to_remove'), _clawbox_audio_mark_to_remove):",
    "    if _file: os.unlink(_file)",
    "print(json.dumps({'changed': changed, 'lockApplied': _clawbox_lock_applied, 'vision': globals().get('_vision_verdict'), 'look': _clawai_vision_why}))",
  ].join("\n");
  // An unlocked start asks the cloud whether its model sees pictures: here it asks a closed port.
  let deviceStore = STORE;
  try {
    const settings = fs.existsSync(STORE) ? store() : {};
    if (!settings.local_only_mode && !settings.ai_cloud_lock) {
      deviceStore = `${STORE}.start`;
      fs.writeFileSync(deviceStore, JSON.stringify({ clawai_vision_probe_url: "http://127.0.0.1:9", ...settings }));
    }
  } catch {
    // A store that cannot be read is locked: the start gets it as it is.
  }
  const env = { ...process.env, CLAWBOX_DEVICE_STORE: deviceStore, CLAWBOX_VISION_PROBE: "", HOME: box.dir };
  const out = execFileSync("python3", ["-c", program, CONFIG], { encoding: "utf-8", env, stdio: ["ignore", "pipe", "pipe"] }).trim().split("\n");
  return JSON.parse(out[out.length - 1]);
}

(hasPython3 ? describe : describe.skip)("the gateway's own start, with the mode on", () => {
  const NOT_ASKED = "not asked: local-only AI is on";
  const OWN_ROW = { provider: "groq", model: "whisper-large-v3", capabilities: ["audio"] };
  const LAN_ROW = { provider: "openai", model: "whisper-1", baseUrl: "http://nas.lan:8000/v1", capabilities: ["audio"] };

  it("leaves channel voice notes and pictures no cloud model, and gives both back when the mode goes off", async () => {
    // The vision check posts its picture here, if it asks at all.
    await setMany({ clawai_vision_probe_url: "http://127.0.0.1:9" });
    const starts: ReturnType<typeof gatewayStart>[] = [];
    gateway.restart.mockImplementation(async () => { starts.push(gatewayStart()); });
    await toggle(true);
    expect(starts).toMatchObject([{ changed: true, lockApplied: true, vision: "unknown", look: [NOT_ASKED] }]);
    const locked = config();
    expect(locked.agents.defaults.imageModel).toEqual({ primary: LOCAL });
    expect(locked.tools.media).toEqual({ models: [], audio: { enabled: false } });
    expect(fs.statSync(HELD).mode & 0o777).toBe(0o600);
    // The next start finds nothing left to do.
    expect(gatewayStart().changed).toBe(false);
    expect(config()).toEqual(locked);

    await toggle(false);
    expect(config().agents).toEqual(LINKED.agents);
    expect(config().tools.media).toEqual(LINKED.tools.media);
    expect(fs.existsSync(HELD)).toBe(false);
  });

  it("does the same on a box updated with the mode on, before the web server has stored the lock", async () => {
    await setMany({ local_only_mode: true });
    expect(await isCloudAiLocked()).toBe(false);
    gatewayStart();
    expect(config().agents.defaults.imageModel).toEqual({ primary: LOCAL });
    expect(config().tools.media.models).toEqual([]);
  });

  it("holds the owner's own cloud models aside, keeps what is on their network, and gives back the very same", async () => {
    const own = structuredClone(LINKED) as Json & typeof LINKED;
    Object.assign(own.agents.defaults, { imageModel: { primary: FLASH, fallbacks: ["google/gemini-3-flash"] }, pdfModel: "anthropic/claude-opus-5" });
    own.tools.media = { audio: {}, models: [OWN_ROW, LAN_ROW] } as never;
    writeConfig(own);
    await toggle(true);
    gatewayStart();
    expect(config().agents.defaults).toMatchObject({ imageModel: { primary: LOCAL }, pdfModel: { primary: LOCAL } });
    expect(config().tools.media.models).toEqual([LAN_ROW]);
    await toggle(false);
    gatewayStart();
    expect(config().agents.defaults).toMatchObject({ imageModel: { primary: FLASH, fallbacks: ["google/gemini-3-flash"] }, pdfModel: "anthropic/claude-opus-5" });
    expect(config().tools.media).toEqual(own.tools.media);
  });

  it("holds ClawBox AI's own row aside too when it shares the list, and Off keeps a row added since", async () => {
    const own = structuredClone(LINKED) as Json & typeof LINKED;
    const shared = [...LINKED.tools.media.models, LAN_ROW];
    own.tools.media = { audio: {}, models: shared } as never;
    writeConfig(own);
    await toggle(true);
    gatewayStart();
    expect(config().tools.media.models).toEqual([LAN_ROW]);
    const added = { provider: "ollama", model: "qwen3-vl", capabilities: ["image"] };
    const since = config();
    since.tools.media.models.push(added as never);
    writeConfig(since);
    await toggle(false);
    gatewayStart();
    expect(config().tools.media.models).toEqual([...shared, added]);
  });

  it("takes out a command of a cloud service, and a row whose pictures would still go out, but no engine of the box's own", async () => {
    const whisper = { type: "cli", command: "/usr/local/bin/whisper-cli", args: ["{{MediaPath}}"], capabilities: ["audio"] };
    const gemini = { type: "cli", command: "gemini", args: ["{{MediaPath}}"], capabilities: ["audio", "image"] };
    const mixed = { provider: "google", model: "gemini-3-flash", capabilities: ["audio", "image"] };
    const media = { audio: { baseUrl: "http://nas.lan:8000/v1" }, models: [gemini, whisper, mixed] };
    writeConfig({ ...LINKED, tools: { media } });
    await toggle(true);
    gatewayStart();
    expect(config().tools.media.models).toEqual([whisper]);
    await toggle(false);
    gatewayStart();
    expect(config().tools.media).toEqual(media);
  });

  it("Off does not bring back a row of their network the owner took out or changed meanwhile", async () => {
    const second = { ...LAN_ROW, baseUrl: "http://attic.lan:8000/v1" };
    writeConfig({ ...LINKED, tools: { media: { audio: {}, models: [LAN_ROW, OWN_ROW, second] } } });
    await toggle(true);
    gatewayStart();
    const since = config();
    const moved = { ...second, model: "whisper-2" };
    since.tools.media.models = [moved] as never;
    writeConfig(since);
    await toggle(false);
    gatewayStart();
    expect(config().tools.media.models).toEqual([OWN_ROW, moved]);
  });

  it("does not start on a config it could not keep the owner's models of, and leaves that config whole", async () => {
    const own = { ...LINKED, tools: { media: { audio: {}, models: [OWN_ROW] } } };
    writeConfig(own);
    await toggle(true);
    const before = config();
    fs.mkdirSync(`${HELD}.tmp`);
    expect(() => gatewayStart()).toThrow(/could not be kept for later/);
    fs.rmdirSync(`${HELD}.tmp`);
    expect(config()).toEqual(before);
    expect(config().tools.media.models).toEqual([OWN_ROW]);
  });

  it("sets a damaged copy of the owner's models aside instead of writing over it", async () => {
    writeConfig({ ...LINKED, tools: { media: { audio: {}, models: [OWN_ROW] } } });
    await toggle(true);
    fs.writeFileSync(HELD, "{ torn");
    gatewayStart();
    const aside = fs.readdirSync(path.dirname(HELD)).filter((name) => name.startsWith(`${path.basename(HELD)}.damaged-`));
    expect(aside.map((name) => fs.readFileSync(path.join(path.dirname(HELD), name), "utf-8"))).toEqual(["{ torn"]);
    expect(JSON.parse(fs.readFileSync(HELD, "utf-8")).models).toEqual([OWN_ROW]);
    for (const name of aside) fs.unlinkSync(path.join(path.dirname(HELD), name));
  });

  it("takes a public address written as one number for what it is", async () => {
    const encoded = ["http://134744072/v1", "http://0x08080808/v1"].map((baseUrl) => ({ ...LAN_ROW, baseUrl }));
    writeConfig({ ...LINKED, tools: { media: { audio: {}, models: [...encoded, LAN_ROW] } } });
    await toggle(true);
    gatewayStart();
    expect(config().tools.media.models).toEqual([LAN_ROW]);
  });

  it("gives back what it took out, and only that, when the audio address changed meanwhile", async () => {
    // Without an address of its own, where a row goes is up to this one.
    const bare = { provider: "openai", model: "whisper-1", capabilities: ["audio"] };
    writeConfig({ ...LINKED, tools: { media: { audio: { baseUrl: "https://stt.example.com/v1" }, models: [bare, LAN_ROW] } } });
    await toggle(true);
    gatewayStart();
    const since = config();
    expect(since.tools.media.models).toEqual([LAN_ROW]);
    since.tools.media.audio = { baseUrl: "http://nas.lan:8000/v1" } as never;
    writeConfig(since);
    await toggle(false);
    gatewayStart();
    expect(config().tools.media.models).toEqual([bare, LAN_ROW]);
  });

  it("takes the cloud AI tools away from the assistant in the core's own list, and only those it took come back", async () => {
    writeConfig({ ...LINKED, tools: { ...LINKED.tools, deny: ["x_search", "exec"] } });
    await toggle(true);
    gatewayStart();
    expect(config().tools).toMatchObject({ deny: ["x_search", "exec", "image_generate", "video_generate", "music_generate"] });
    await toggle(false);
    gatewayStart();
    expect(config().tools).toMatchObject({ deny: ["x_search", "exec"] });

    writeConfig(LINKED);
    await toggle(true);
    gatewayStart();
    await toggle(false);
    gatewayStart();
    expect(config().tools).not.toHaveProperty("deny");
  });

  it("still knows the owner's picture model after a start whose config write failed", async () => {
    await toggle(true);
    gatewayStart();
    // Another model of the box's own answers the chat, so the picture slot moves with it ...
    const next = config();
    next.agents.defaults.model = { primary: "ollama/qwen3", fallbacks: [] };
    writeConfig(next);
    gatewayStart();
    expect(config().agents.defaults.imageModel).toEqual({ primary: "ollama/qwen3" });
    // ... but that config never reached the disk.
    writeConfig(next);
    gatewayStart();
    await toggle(false);
    gatewayStart();
    expect(config().agents.defaults.imageModel).toEqual({ primary: FLASH });
  });

  it("goes by a row's own address before its provider's name", async () => {
    const inside = { provider: "ollama", model: "qwen3-vl", baseUrl: "http://nas.lan:11434", capabilities: ["image"] };
    const outside = { ...inside, baseUrl: "https://ollama.example.com" };
    const media = { audio: {}, models: [outside, inside] };
    writeConfig({ ...LINKED, tools: { media } });
    await toggle(true);
    gatewayStart();
    expect(config().tools.media.models).toEqual([inside]);
    await toggle(false);
    gatewayStart();
    expect(config().tools.media).toEqual(media);
  });

  it("goes by the address the config gives a local provider, or one model of it, before the provider's name", async () => {
    const own = structuredClone(LINKED) as Json & typeof LINKED;
    const outside = { id: "far-vl", input: ["text", "image"], baseUrl: "https://ollama.example.com" };
    Object.assign(own.models.providers, {
      ollama: { baseUrl: "http://127.0.0.1:11434", models: [{ id: "near-vl", input: ["text", "image"] }, outside] },
      clawext: { baseUrl: "https://engine.example.com/v1", models: [{ id: "big-vl", input: ["text", "image"] }] },
    });
    Object.assign(own.agents.defaults, { imageModel: { primary: "ollama/far-vl" }, pdfModel: "clawext/big-vl" });
    const near = { provider: "ollama", model: "near-vl", capabilities: ["image"] };
    const media = { audio: {}, models: [{ ...near, model: "far-vl" }, near, { ...near, provider: "clawext", model: "big-vl" }] };
    own.tools.media = media as never;
    writeConfig(own);
    await toggle(true);
    gatewayStart();
    expect(config().agents.defaults).toMatchObject({ imageModel: { primary: LOCAL }, pdfModel: { primary: LOCAL } });
    expect(config().tools.media.models).toEqual([near]);
    await toggle(false);
    gatewayStart();
    expect(config().agents.defaults).toMatchObject({ imageModel: { primary: "ollama/far-vl" }, pdfModel: "clawext/big-vl" });
    expect(config().tools.media).toEqual(media);
  });

  it.each([["the media section", { tools: {} }], ["the tools section", {}]])("gives the owner's rows back to a config that lost %s meanwhile", async (_what, left) => {
    writeConfig({ ...LINKED, tools: { media: { audio: {}, models: [OWN_ROW] } } });
    await toggle(true);
    gatewayStart();
    const { tools: _gone, ...rest } = config();
    writeConfig({ ...rest, ...left });
    // As on a box: the start runs before voice notes are aligned, which writes the section anew.
    gateway.restart.mockImplementation(async () => { gatewayStart(); });
    await toggle(false);
    expect(config().tools.media.models).toEqual([OWN_ROW]);
    expect(fs.existsSync(HELD)).toBe(false);
  });

  it("gives back a picture model of the owner's own at the same provider as it was", async () => {
    const own = structuredClone(LINKED);
    own.agents.defaults.imageModel = { primary: "deepseek/their-own-vl" };
    writeConfig(own);
    await toggle(true);
    gatewayStart();
    expect(config().agents.defaults.imageModel).toEqual({ primary: LOCAL });
    await toggle(false);
    gatewayStart();
    expect(config().agents.defaults.imageModel).toEqual({ primary: "deepseek/their-own-vl" });
  });

  it("asks the cloud nothing when the settings store cannot be read", () => {
    fs.writeFileSync(STORE, "{ torn");
    const linked = structuredClone(LINKED);
    linked.models.providers.deepseek.baseUrl = "http://127.0.0.1:9";
    writeConfig(linked);
    expect(gatewayStart()).toMatchObject({ vision: "unknown", look: [NOT_ASKED], lockApplied: true });
    expect(config().tools.media).toEqual({ models: [], audio: { enabled: false } });
  });

  it("takes the cloud out again when the config came back with it, and still remembers the first value", async () => {
    const own = structuredClone(LINKED) as Json & typeof LINKED;
    own.tools.media = { audio: {}, models: [OWN_ROW] } as never;
    writeConfig(own);
    await toggle(true);
    gatewayStart();
    // A gateway config write that failed, or a restored copy of the config.
    writeConfig(own);
    expect(gatewayStart()).toMatchObject({ changed: true, lockApplied: true });
    expect(config().agents.defaults.imageModel).toEqual({ primary: LOCAL });
    expect(config().tools.media.models).toEqual([]);
    await toggle(false);
    gatewayStart();
    expect(config().agents.defaults.imageModel).toEqual({ primary: FLASH });
    expect(config().tools.media.models).toEqual([OWN_ROW]);
  });

  it("leaves pictures no cloud model on a locked box without a model of its own, and takes that one once it is there", async () => {
    await setMany({ local_ai_model: undefined, ai_cloud_lock: true });
    writeConfig({ ...LINKED, agents: { defaults: { ...LINKED.agents.defaults, pdfModel: { primary: FLASH } } } });
    gatewayStart();
    const none = { primary: "llamacpp/not-set-up" };
    expect(config().agents.defaults).toMatchObject({ model: { primary: FLASH }, imageModel: none, pdfModel: none });
    await setMany({ local_ai_model: LOCAL });
    gatewayStart();
    expect(config().agents.defaults).toMatchObject({ imageModel: { primary: LOCAL }, pdfModel: { primary: LOCAL } });
    await setMany({ ai_cloud_lock: undefined });
    gatewayStart();
    expect(config().agents.defaults).toMatchObject({ pdfModel: { primary: FLASH } });
    expect(JSON.stringify(config().agents.defaults)).not.toMatch(/not-set-up/);
  });

  it("keeps a picture model on the box, and one the owner picked while the mode was on", async () => {
    const own = structuredClone(LINKED);
    own.agents.defaults.imageModel = { primary: "ollama/qwen3-vl" };
    writeConfig(own);
    await toggle(true);
    gatewayStart();
    expect(config().agents.defaults.imageModel).toEqual({ primary: "ollama/qwen3-vl" });

    writeConfig({ ...config(), agents: LINKED.agents });
    gatewayStart();
    const picked = config();
    picked.agents.defaults.imageModel = { primary: "ollama/qwen3-vl" };
    writeConfig(picked);
    await toggle(false);
    gatewayStart();
    expect(config().agents.defaults.imageModel).toEqual({ primary: "ollama/qwen3-vl" });
  });
});

it("the settings store is this test's own", async () => {
  expect(Object.keys(await getAll())).toContain("local_ai_model");
  expect(box.dir.startsWith(process.env.TMPDIR ?? os.tmpdir())).toBe(true);
});
