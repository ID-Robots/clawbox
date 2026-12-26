/**
 * The CHANNEL half of the transcription preference: `tools.media.models[]` in
 * openclaw.json, which is the order OpenClaw tries when a Telegram (or WhatsApp,
 * or Discord) voice note arrives.
 *
 * SERVER ONLY.
 *
 * Lifted out of `/setup-api/stt` because the cloud-defaults applier has to write
 * the same list: the chat microphone reads `stt_primary` per request, but a
 * channel voice note reads this array, and a box whose preference says cloud
 * while the array still lists the on-device row first is a box that disagrees
 * with itself about where recordings go.
 */

import { execFile } from "child_process";
import { isDeepStrictEqual, promisify } from "util";
import { CLAWBOX_AI_PROVIDER } from "@/lib/clawbox-ai-models";
import { CLAWBOX_AI_PROXY_URL, resolveClawaiToken } from "@/lib/harness/credentials";
import {
  openclawIsAbsent,
  readConfig,
  readConfigStrict,
  runOpenclawConfigSetBatch,
  runOpenclawConfigUnset,
  type OpenClawConfig,
} from "@/lib/openclaw-config";
import { promises as fsp } from "fs";
import path from "@/lib/runtime-path";
import { resolveConfigRoot } from "@/lib/config-store";
import { readEdition } from "@/lib/edition-source";
import { cloudAiLockOn } from "@/lib/feature-engine";
import { queueHermesConfigWrite } from "@/lib/hermes-config-yaml";
import { createSerialLock } from "@/lib/serial-lock";
import { readSttEndpoint, STT_ENDPOINT_CLIENT_SCRIPT } from "@/lib/stt-endpoint";
import { forgetLocalSttProbe, localSttInstalled } from "@/lib/stt-local";
import {
  buildAudioModels,
  cloudTranscribeProblem,
  lockedSttOrder,
  readStoredSttPrimary,
  resolveSttPrimary,
  STT_CLOUD_CLIENT_SCRIPT,
  sttEngineOrder,
  TRANSCRIBE_AUTH_PROFILE,
  TRANSCRIBE_MODEL,
  type ClawaiTranscribeProblem,
  type SttEngine,
} from "@/lib/stt-preference";

/** Why the ClawBox AI cloud row is left out of channel voice notes. */
export type CloudSttUnavailable =
  | ClawaiTranscribeProblem
  /** The local-only AI lock is on: no recording is sent to a cloud engine (TASK-2501). */
  | "cloud_ai_locked";

export interface CloudSttBacking {
  usable: boolean;
  reason: CloudSttUnavailable | null;
}

/** One sentence per reason, for the log line a write leaves behind. */
const UNAVAILABLE_SENTENCE: Record<CloudSttUnavailable, string> = {
  not_linked: "this box holds no ClawBox AI credential",
  profile_missing: `the ${TRANSCRIBE_AUTH_PROFILE} auth profile is not recorded`,
  profile_not_api_key: `the ${TRANSCRIBE_AUTH_PROFILE} auth profile is not an API key (a ClawBox AI sign-in left over as OAuth)`,
  cloud_ai_locked: "local-only AI is on, so no recording is sent to a cloud transcription engine",
};

/**
 * The ClawBox AI token, from the config this pass already holds first.
 *
 * `resolveClawaiToken` reads openclaw.json again with `readConfig`, which
 * answers `{}` for a file caught half-written by a concurrent `config set` —
 * the moment right after a provider save or a gateway start these passes run
 * in — and its null was taken for "not linked": the cloud row and our endpoint
 * came off a box whose STRICT read, in hand, held the token. The second read
 * is left to a token openclaw.json does not hold (the Hermes store).
 */
async function clawaiTokenFrom(config: OpenClawConfig): Promise<string | null> {
  const held = config.models?.providers?.[CLAWBOX_AI_PROVIDER]?.apiKey;
  if (typeof held === "string" && held.trim()) return held.trim();
  return await resolveClawaiToken();
}

/**
 * Does a ClawBox AI credential back the cloud transcription row? The rule the
 * chat microphone asks ({@link cloudTranscribeProblem}): the row runs a client of
 * ours that sends the token itself, so nothing the core thinks of a profile, and
 * no ChatGPT sign-in, has a say. The local-only AI lock answers first (TASK-2501):
 * under it no cloud row is written and a written one is withdrawn. An unreadable
 * lock reads as on (`cloudAiLockOn` fails closed).
 */
export async function readCloudSttBacking(config?: OpenClawConfig): Promise<CloudSttBacking> {
  if (await cloudAiLockOn()) return { usable: false, reason: "cloud_ai_locked" };
  const cfg = config ?? (await readConfig());
  const reason = cloudTranscribeProblem(await clawaiTokenFrom(cfg), cfg);
  return { usable: reason === null, reason };
}

/** Is this the endpoint ClawBox writes? One trailing slash means nothing. */
function isOurAudioEndpoint(url: unknown): boolean {
  if (typeof url !== "string") return false;
  const trim = (value: string) => (value.endsWith("/") ? value.slice(0, -1) : value);
  return trim(url) === trim(CLAWBOX_AI_PROXY_URL);
}

/** The on-box client, matched by name as gateway-pre-start.sh matches it: HOME is the script's to resolve. */
const STT_CLIENT_SCRIPT = "stt-client.py";
/** The scripts a ClawBox CLI row may run: the box's engine, the owner's own server (TASK-2501) and ClawBox AI. */
const CLAWBOX_STT_SCRIPTS = [STT_CLIENT_SCRIPT, STT_ENDPOINT_CLIENT_SCRIPT, STT_CLOUD_CLIENT_SCRIPT] as const;

/**
 * Could ClawBox have written this audio row? A CLI row running one of our
 * scripts, or the provider row earlier releases wrote for ClawBox AI, with the
 * profile or without — the rule `_is_clawbox_audio_model` in
 * gateway-pre-start.sh applies, so the two agree on whose list it is.
 */
function isClawboxAudioRow(row: unknown): boolean {
  if (!row || typeof row !== "object" || Array.isArray(row)) return false;
  const { capabilities, ...rest } = row as Record<string, unknown>;
  if (capabilities !== undefined && !isDeepStrictEqual(capabilities, ["audio"]) && !isDeepStrictEqual(capabilities, [])) {
    return false;
  }
  if (rest.type === "cli") {
    const named = [rest.command, ...(Array.isArray(rest.args) ? rest.args : [])];
    return named.some((value) => typeof value === "string" && CLAWBOX_STT_SCRIPTS.some((script) => value.endsWith(script)));
  }
  return isDeepStrictEqual(rest, { provider: "openai", model: TRANSCRIBE_MODEL, profile: TRANSCRIBE_AUTH_PROFILE })
    || isDeepStrictEqual(rest, { provider: "openai", model: TRANSCRIBE_MODEL });
}

/**
 * The mark that ClawBox itself switched channel transcription off for the
 * local-only AI lock, so only ClawBox's own switch is ever turned back on
 * (TASK-2501). A file beside the device store rather than a store key, because
 * gateway-pre-start.sh sets and clears the same switch at every gateway start
 * and must not write the Next app's store: `data/.channel-audio-lock-off`.
 */
export function channelAudioLockOffPath(): string {
  return path.join(resolveConfigRoot(), "data", ".channel-audio-lock-off");
}

async function lockOffMarked(): Promise<boolean> {
  try {
    await fsp.access(channelAudioLockOffPath());
    return true;
  } catch {
    return false;
  }
}

type AudioSwitch = "off" | "restore" | null;

/**
 * `tools.media.audio.enabled` under the lock. With no audio row at all the
 * core AUTO-DETECTS an engine — the reply model, then any provider holding a
 * key for a transcription API (OpenAI, Groq, Deepgram …), then local CLIs
 * (OpenClaw docs/nodes/audio.md) — and a locked box with no engine of its own
 * must not have a voice note sent to whichever cloud that finds. So a locked
 * empty list switches transcription off (`off`), and once there is a row again,
 * or the lock is lifted, the switch ClawBox turned off is turned back on
 * (`restore`). An `enabled: false` the owner set is theirs and never touched.
 */
async function audioSwitchFor(off: boolean, current: unknown): Promise<AudioSwitch> {
  const ours = await lockOffMarked();
  if (off) return current === false ? null : "off";
  return ours ? "restore" : null;
}

async function applyAudioSwitch(change: AudioSwitch, current: unknown): Promise<void> {
  if (change === "off") {
    // The mark first: a switch ClawBox turned off without one would never be
    // turned back on.
    await fsp.mkdir(path.dirname(channelAudioLockOffPath()), { recursive: true });
    await fsp.writeFile(channelAudioLockOffPath(), "", { mode: 0o600 });
    await runOpenclawConfigSetBatch([["tools.media.audio.enabled", "false", "--json"]]);
    console.warn("[stt-channel] channel voice notes are not transcribed: local-only AI is on and this box has no engine of its own");
  } else if (change === "restore") {
    if (current === false) await runOpenclawConfigUnset("tools.media.audio.enabled");
    await fsp.rm(channelAudioLockOffPath(), { force: true });
  }
}

export interface SyncChannelAudioOptions {
  /**
   * Stand down on a route ClawBox did not write: an audio row it does not
   * recognise, or an endpoint that is not its proxy. For the passes nobody
   * asked for (boot, a provider save, a Whisper install), which must not
   * overwrite an owner's own transcription setup — a LAN Whisper server, a
   * Deepgram key — the way gateway-pre-start.sh never does either. An owner's
   * engine pick in Settings still writes the list as it always did.
   */
  onlyOurRoute?: boolean;
}

/**
 * One writer of the audio list at a time. The Settings route, a Whisper
 * install, a provider save, the cloud-defaults applier and the boot pass can
 * all land together, and each is a read-modify-write of one shared list.
 */
const withChannelAudio = createSerialLock();

/**
 * Make openclaw.json's audio chain say what the preference says. Answers
 * whether anything was written, so the caller knows whether a restart is owed.
 *
 * Skipped entirely when the file already holds this exact list and no endpoint
 * of ours: the write costs a CLI cold start and the restart drops every open
 * channel connection, and re-selecting the engine already in force must cost
 * neither.
 *
 * The cloud row is written only while {@link readCloudSttBacking} says a
 * ClawBox AI credential backs it. Our endpoint is taken away whatever the list
 * says: only the provider row of earlier releases read it, and
 * `tools.media.audio.baseUrl` also applies to a provider the owner adds or the
 * core picks by itself, whose key would go to our proxy. An endpoint that is
 * not ours is the owner's and stays.
 */
export async function syncChannelAudio(
  order: readonly SttEngine[],
  localInstalled: boolean,
  options: SyncChannelAudioOptions = {},
): Promise<boolean> {
  return await withChannelAudio(async () => {
    // STRICT: `readConfig` answers `{}` for a file it could not read — one
    // caught half-written by a concurrent `config set`, which a pass right
    // after a provider save or a gateway start can meet — and a list rebuilt
    // from `{}` drops every row that is not ours to write.
    const config = await readConfigStrict();
    // OpenClaw 2: the endpoint stays under tools.media.audio, but the model
    // list lives in the SHARED tools.media.models — one list for every media
    // capability, so rows that are not ours to order (no capabilities, or
    // capabilities without "audio": vision, video, an owner's own entries)
    // must ride along untouched. Only the audio subset is this module's.
    const media = config.tools?.media;
    const existing = Array.isArray(media?.models) ? media.models : [];
    const isAudioRow = (row: unknown): boolean => {
      if (!row || typeof row !== "object") return false;
      const caps = (row as { capabilities?: unknown }).capabilities;
      return Array.isArray(caps) && caps.includes("audio");
    };
    const baseUrl = media?.audio?.baseUrl;
    if (options.onlyOurRoute) {
      const hasEndpoint = typeof baseUrl === "string" && baseUrl.trim() !== "";
      if (!existing.filter(isAudioRow).every(isClawboxAudioRow) || (hasEndpoint && !isOurAudioEndpoint(baseUrl))) {
        console.warn("[stt-channel] channel voice notes left alone: tools.media names the owner's own transcription route");
        return false;
      }
    }
    // The lock (TASK-2501) takes the first engine alone, never the cloud: see
    // `lockedSttOrder`. Asked here, under the writer's lock, so every caller —
    // the Settings route, a Whisper install or removal, the cloud defaults,
    // the boot pass — writes the same list for the same box.
    const [locked, endpoint] = await Promise.all([cloudAiLockOn(), readSttEndpoint()]);
    const effective = locked ? lockedSttOrder(order, endpoint !== null) : order;
    const cloud = await readCloudSttBacking(config);
    const models = buildAudioModels(effective, localInstalled, cloud.usable, endpoint !== null);
    const foreign = existing.filter((row) => !isAudioRow(row));
    const merged = [...foreign, ...models];
    const listInForce = isDeepStrictEqual(existing.filter(isAudioRow), models);
    const enabled = media?.audio?.enabled;
    const audioSwitch = await audioSwitchFor(locked && models.length === 0, enabled);
    const endpointIsOurs = isOurAudioEndpoint(baseUrl);
    if (listInForce && !endpointIsOurs) {
      if (!audioSwitch) return false;
      await applyAudioSwitch(audioSwitch, enabled);
      return true;
    }
    if (cloud.reason) {
      console.warn(`[stt-channel] channel voice notes go without the ClawBox AI transcription row: ${UNAVAILABLE_SENTENCE[cloud.reason]}`);
    }
    // The list first: once it no longer names the old cloud row, nothing reads
    // the endpoint for it, so a removal that fails below leaves nothing refused.
    if (!listInForce) {
      await runOpenclawConfigSetBatch([["tools.media.models", JSON.stringify(merged), "--json"]]);
    }
    // Off before the clean-up below, which can fail: a locked box with an empty
    // list must not be left with the core picking an engine by itself. Back on
    // only after it, so nothing the core picks meets our endpoint.
    if (audioSwitch === "off") await applyAudioSwitch(audioSwitch, enabled);
    // Read again: the write above can take seconds, and an endpoint the owner
    // saved meanwhile is theirs. Present by this check, which `config unset` requires.
    if (endpointIsOurs && isOurAudioEndpoint((await readConfigStrict()).tools?.media?.audio?.baseUrl)) {
      await runOpenclawConfigUnset("tools.media.audio.baseUrl");
    }
    if (audioSwitch === "restore") await applyAudioSwitch(audioSwitch, enabled);
    return true;
  });
}

/**
 * The same on Hermes (TASK-3994), where one setting decides: `stt.provider`. The
 * rule is the `stt` block of scripts/register-mcp.sh, which also runs at every
 * web-server start; it reads the lock and the engines from the store, so call
 * this once the change is saved. Hermes reads the setting for each voice note:
 * nothing restarts. The script rewrites config.yaml whole, so it takes its turn
 * among this process's own writes: neither drops the other's change. False when
 * it could not be applied; never rejects.
 */
export async function reconcileHermesChannelAudio(): Promise<boolean> {
  if (readEdition() === "openclaw") return true;
  const root = resolveConfigRoot();
  try {
    await queueHermesConfigWrite(() =>
      promisify(execFile)("/bin/bash", [path.join(root, "scripts", "register-mcp.sh"), "--config-only"], {
        env: { ...process.env, CLAWBOX_ROOT: root, HOME: process.env.HOME || "/home/clawbox" },
        timeout: 180_000,
        maxBuffer: 1024 * 1024,
      }),
    );
    return true;
  } catch (err) {
    console.error("[stt-channel] register-mcp.sh failed:", err instanceof Error ? err.message : err);
    return false;
  }
}

export interface ReconcileChannelAudioOptions {
  /** For the log line, so the passes are tellable apart in the journal. */
  trigger: "boot" | "provider" | "whisper-install" | "local-only";
  /**
   * Ask python again whether faster-whisper imports. An install that has just
   * finished would otherwise read the "missing" the panel cached a moment
   * before it started.
   */
  freshProbe?: boolean;
}

/**
 * Put channel voice notes on what this box can transcribe with NOW: the
 * engine on the box once it is installed, the ClawBox AI row only while a
 * credential backs it, in the order the chat microphone uses
 * ({@link resolveSttPrimary}).
 *
 * For the moments nothing else writes the list: a Whisper install that
 * finished (the engine was installed and enabled, and channels still never
 * tried it), a provider save that moved the box onto a ChatGPT sign-in or off
 * ClawBox AI, and every boot — which is also what catches a profile that went
 * away by any path ClawBox did not see. Token-independent, unlike the ClawBox
 * AI cloud defaults, which stand down on a box with no subscription — the very
 * box whose engine is all it has.
 *
 * No gateway restart: `tools` hot-applies on the pinned core (OpenClaw
 * 2026.10.7, docs/gateway/configuration/hot-reload.md), and ClawBox's writes
 * reach a running gateway as a `config.patch`. Answers whether it wrote.
 * Rejects on a failed write; every caller runs detached and catches.
 */
export async function reconcileChannelAudio(options: ReconcileChannelAudioOptions): Promise<boolean> {
  // The boot runs the script itself (production-server.js).
  const hermes = options.trigger === "boot" || (await reconcileHermesChannelAudio());
  if (openclawIsAbsent()) {
    if (!hermes) throw new Error("the Hermes config could not be updated");
    return false;
  }
  if (options.freshProbe) forgetLocalSttProbe();
  // STRICT, like the write below: a null token from a half-written file read
  // the order as "no cloud", and wrote Whisper ahead of an owner's cloud pick.
  const [stored, config, local] = await Promise.all([
    readStoredSttPrimary(),
    readConfigStrict(),
    localSttInstalled(),
  ]);
  const [locked, endpoint] = await Promise.all([cloudAiLockOn(), readSttEndpoint()]);
  // Under the lock the credential is not asked for: no order it could change.
  const token = locked ? null : await clawaiTokenFrom(config);
  const order = sttEngineOrder(resolveSttPrimary(stored, token !== null, local.installed, endpoint !== null, locked), locked);
  const wrote = await syncChannelAudio(order, local.installed, { onlyOurRoute: true });
  if (wrote) {
    console.warn(
      `[stt-channel] channel voice notes re-aligned with the transcription preference (${options.trigger}); the box's own engine is ${local.installed ? "installed" : "not installed"}`,
    );
  }
  // A dual box: OpenClaw's list is done, and the caller still hears of Hermes.
  if (!hermes) throw new Error("the Hermes config could not be updated");
  return wrote;
}
