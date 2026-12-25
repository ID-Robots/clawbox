/**
 * Which speech-to-text engine goes first, and what that means for each of the
 * two places a recording can arrive.
 *
 * Two surfaces transcribe on a ClawBox and they must agree:
 *   - the chat microphone posts to /setup-api/chat/transcribe, which walks
 *     `sttEngineOrder` itself;
 *   - a channel voice note (Telegram and friends) goes through OpenClaw's
 *     media-understanding, which tries `tools.media.audio.models[]` in order
 *     until one answers — so the same preference is expressed there as the
 *     order of that array, built by `buildAudioModels`.
 *
 * The preference lives in ClawBox's own config store rather than being read
 * back out of openclaw.json, because the Hermes edition has no openclaw.json
 * and its chat microphone still has a preference to honour.
 */

import { CLAWBOX_AI_PROVIDER } from "@/lib/clawbox-ai-models";
import { isClawboxAiToken } from "@/lib/clawai-token";
import { get, resolveConfigRoot, set } from "@/lib/config-store";
import { resolveClawaiToken } from "@/lib/harness/credentials";
import type { OpenClawConfig } from "@/lib/openclaw-config";
import { cloudAiLockOn } from "@/lib/feature-engine";
import { localSttInstalled, PYTHON3, sttClientScriptPath } from "@/lib/stt-local";
import { readSttEndpoint, sttEndpointClientPath } from "@/lib/stt-endpoint";
import { isKeyModeProfile } from "@/lib/auth-profile-mode";
import path from "@/lib/runtime-path";
import type { AuthProfileEntries } from "@/lib/subscription-surface";

/**
 * `cloud`: ClawBox AI. `local`: faster-whisper on this box. `endpoint`: the
 * owner's own OpenAI-compatible speech server on this box or the LAN
 * (stt-endpoint.ts, TASK-2501 PR-D). The last two never leave the owner's
 * network; under the local-only AI lock they are the only engines there are.
 */
export type SttEngine = "cloud" | "local" | "endpoint";

/** The config-store key. */
export const STT_PRIMARY_KEY = "stt_primary";

/**
 * The cloud transcription model.
 *
 * `gpt-4o-mini-transcribe` at $0.003/minute is the cheapest of OpenAI's eight
 * transcription options -- half of Whisper's $0.006, and a sixth of
 * `gpt-live-transcribe`. At roughly an hour of dictation per user per month
 * that is about $0.18. Overridable so a staging box can be pointed elsewhere
 * without a code change.
 *
 * scripts/gateway-pre-start.sh carries a copy of the default because a shell
 * migration cannot import this constant; keep the two in step.
 */
export const TRANSCRIBE_MODEL =
  process.env.CLAWBOX_AI_TRANSCRIBE_MODEL?.trim() || "gpt-4o-mini-transcribe";

/**
 * The auth profile a ClawBox AI sign-in records (`CLAWBOX_AI_PROFILE_KEY` in the
 * ai-models configure route): the evidence {@link transcribeProfileProblem} asks
 * for before a recording may go to ClawBox AI.
 *
 * It is not a credential the channel row names any more. The row was
 * `{provider: "openai", profile: "deepseek:default"}`, and the pinned core
 * (OpenClaw 2026.12.6) refuses a profile whose provider does not fit the row's:
 * `Auth profile "deepseek:default" is not compatible with the resolved model
 * endpoint for "openai"`, on every voice note. A row like that is still
 * recognised as ours and replaced (`isClawboxAudioRow` in stt-channel.ts).
 *
 * scripts/gateway-pre-start.sh carries a copy of this string for the same
 * reason it copies the model id; keep the two in step.
 */
export const TRANSCRIBE_AUTH_PROFILE = "deepseek:default";

/**
 * The client a channel voice note runs for ClawBox AI (repo `scripts/`): it reads
 * the token where the box keeps it and asks the local-only AI lock itself, for
 * each voice note. Matched by name, like stt-client.py.
 */
export const STT_CLOUD_CLIENT_SCRIPT = "stt-cloud-client.py";

/** Why the ClawBox AI credential cannot carry a transcription. */
export type ClawaiTranscribeProblem =
  /** No ClawBox AI token on this box, or the slot holds somebody else's key. */
  | "not_linked"
  /** openclaw.json records no {@link TRANSCRIBE_AUTH_PROFILE} at all. */
  | "profile_missing"
  /** It is recorded, but not as a key — the stale OAuth row of an older sign-in. */
  | "profile_not_api_key";

/**
 * Is {@link TRANSCRIBE_AUTH_PROFILE} recorded in openclaw.json's `auth.profiles`
 * as a key? PURE.
 *
 * ClawBox writes `{provider: "deepseek", mode: "api_key"}` there with every
 * ClawBox AI sign-in, in the same batch as the provider itself. A release that
 * signed in by SUBSCRIPTION wrote `mode: "oauth"` instead: a sign-in that is out
 * of date, for the microphone and channel voice notes alike. No row at all says
 * the sign-in was never ClawBox's.
 *
 * gateway-pre-start.sh asks the same question of the same field
 * (`_clawai_transcribe_profile_problem`) with the same mode set as
 * `isKeyModeProfile`; keep the two in step, or each boot undoes the other.
 */
export function transcribeProfileProblem(profiles: AuthProfileEntries): ClawaiTranscribeProblem | null {
  const recorded = profiles?.[TRANSCRIBE_AUTH_PROFILE];
  if (!recorded) return "profile_missing";
  return isKeyModeProfile(recorded) ? null : "profile_not_api_key";
}

/**
 * Can a cloud transcription send this token to the proxy? PURE.
 *
 * The microphone and the channel row's client both post the token themselves, so
 * the `openai` provider's own credential (a ChatGPT sign-in) is nothing to either,
 * and this one rule says for both whether the box can use ClawBox AI to transcribe:
 *  - the token has to be a ClawBox AI token. The slot it is read from is the
 *    DeepSeek provider's, and an owner's own DeepSeek key there is not ours to
 *    send to the proxy;
 *  - a token openclaw.json holds is a ClawBox AI sign-in only while that
 *    sign-in's profile is recorded as a key ({@link transcribeProfileProblem}).
 *    A token from the Hermes store has no such record to ask.
 *
 * @param config openclaw.json, or null on an edition without one.
 */
export function cloudTranscribeProblem(
  token: string | null,
  config: Pick<OpenClawConfig, "models" | "auth"> | null,
): ClawaiTranscribeProblem | null {
  if (token === null || !isClawboxAiToken(token)) return "not_linked";
  const held = config?.models?.providers?.[CLAWBOX_AI_PROVIDER]?.apiKey;
  if (typeof held !== "string" || held.trim() !== token.trim()) return null;
  return transcribeProfileProblem(config?.auth?.profiles);
}

export function isSttEngine(value: unknown): value is SttEngine {
  return value === "cloud" || value === "local" || value === "endpoint";
}

/**
 * Which engine is tried first, from what the store holds and whether this box
 * has a ClawBox AI credential at all. PURE, so the route that already knows the
 * second fact does not pay to learn it twice.
 *
 * The cloud is the default for a box that HAS a subscription — it is what every
 * such box shipped with, and the proxy's transcription route has no tier gate,
 * so any connected box may use it. It is not a default a box can be left
 * sitting on without one: `resolveClawaiCloudDefaults` says the target for an
 * unlinked box is the engine on the box, reason `not_linked`, and a stored (or
 * defaulted) `cloud` there made `/setup-api/stt` report "ClawBox cloud" as the
 * engine that hears this box beside `engines.cloud.configured: false`. The
 * recording was still transcribed — the chain drops an engine that cannot run —
 * but the box's account of itself contradicted the card's.
 *
 * So the credential is checked on the READ rather than on each of the writes:
 * every path that stores `cloud` (the applier's promotion, "Use as fallback",
 * the whisper removal's release) is handing the capability back to the
 * automatic default, and that default is the cloud only while the box is
 * linked. Checked here, an unlink cannot leave a stale `cloud` behind, and
 * connecting a subscription gives it back with no second write.
 *
 * An owner's `local` pick is unaffected in either direction.
 *
 * NOTHING STORED IS NOT A VOTE FOR THE CLOUD while the box has an engine of its
 * own. A box whose owner installed Whisper and never opened the engine row had
 * no stored pick, so the cloud went first — on the chat microphone and, through
 * the same order, on every channel voice note — and a cloud leg that could not
 * answer cost every recording a refused round trip before the engine that
 * could. The engine on the box goes first until somebody (the owner, or the
 * ClawBox AI cloud default, which stores `cloud` when it promotes a linked box)
 * says otherwise. Without an engine on the box the cloud is the only answer, so
 * it stays the default there.
 */
export function resolveSttPrimary(
  stored: unknown,
  cloudConfigured: boolean,
  localInstalled: boolean,
  endpointConfigured = false,
  locked = false,
): SttEngine {
  // THE LOCAL-ONLY AI LOCK (TASK-2501) has no cloud to choose: a stored or
  // defaulted `cloud` reads as the owner's own server when one is saved, else
  // the engine on the box. An explicit `local` pick keeps the box's engine
  // while it is installed.
  if (locked) {
    if (stored === "endpoint" && endpointConfigured) return "endpoint";
    if (stored === "local" && (localInstalled || !endpointConfigured)) return "local";
    return endpointConfigured ? "endpoint" : "local";
  }
  // The owner's own server is only ever first because the owner chose it, and
  // only while it is saved: a removed endpoint hands the box back to the rule
  // below, exactly as before the engine existed.
  if (stored === "endpoint" && endpointConfigured) return "endpoint";
  if (!cloudConfigured) return "local";
  if (stored === "cloud" || stored === "local") return stored;
  return localInstalled ? "local" : "cloud";
}

/** What the store holds, before {@link resolveSttPrimary} has its say. */
export async function readStoredSttPrimary(): Promise<unknown> {
  return await get(STT_PRIMARY_KEY);
}

/** Everything the transcribe route needs to know to walk its chain. */
export interface SttRoute {
  /** The engine tried first. */
  primary: SttEngine;
  /** Every engine tried, in order. Under the lock: the primary alone. */
  order: SttEngine[];
  /** The local-only AI lock is on: no cloud leg, no fallback. */
  locked: boolean;
}

/** The primary and its chain, read over the store, the credential, the box and the lock. */
export async function getSttRoute(): Promise<SttRoute> {
  const [locked, stored, endpoint] = await Promise.all([cloudAiLockOn(), readStoredSttPrimary(), readSttEndpoint()]);
  // Under the lock the ClawBox AI credential is never asked for: nothing here
  // may send it anywhere, and its answer could not change the engine.
  const [token, local] = await Promise.all([locked ? Promise.resolve(null) : resolveClawaiToken(), localSttInstalled()]);
  const primary = resolveSttPrimary(stored, token !== null, local.installed, endpoint !== null, locked);
  return { primary, order: sttEngineOrder(primary, locked), locked };
}

/** The engine tried first. */
export async function getSttPrimary(): Promise<SttEngine> {
  return (await getSttRoute()).primary;
}

export async function setSttPrimary(primary: SttEngine): Promise<void> {
  await set(STT_PRIMARY_KEY, primary);
}

/**
 * The primary, then the others as its fallback — the fail-open chain every box
 * has had: a recording the first engine could not hear goes to the next.
 *
 * UNDER THE LOCAL-ONLY AI LOCK THE CHAIN IS THE PRIMARY ALONE, and it is never
 * the cloud: a recording the chosen engine could not hear is an error the
 * owner reads, not a quiet trip to another engine (TASK-2501: fail closed).
 * The owner's own server is in the chain only when it is the primary, so a
 * box that never saved one walks exactly the two-engine chain it always did.
 */
export function sttEngineOrder(primary: SttEngine, locked = false): SttEngine[] {
  if (locked) return primary === "cloud" ? [] : [primary];
  if (primary === "endpoint") return ["endpoint", "local", "cloud"];
  return primary === "cloud" ? ["cloud", "local"] : ["local", "cloud"];
}

/**
 * An order a caller built without the lock, as the lock allows it: the first
 * engine alone, and the lock's default — the owner's server when one is saved,
 * else the box's engine — where that first engine is the cloud. PURE. The
 * same answer {@link resolveSttPrimary} gives a locked box with a stored
 * `cloud`, so the microphone and channel voice notes agree.
 */
export function lockedSttOrder(order: readonly SttEngine[], endpointConfigured: boolean): SttEngine[] {
  const first = order[0];
  if (first === undefined || first === "cloud") return [endpointConfigured ? "endpoint" : "local"];
  return [first];
}

/** One `tools.media.models[]` entry, in either of the shapes OpenClaw accepts. */
export type AudioModelEntry = Record<string, unknown>;

/**
 * The `tools.media.models[]` array for an engine order (OpenClaw 2's one
 * shared media-model list; audio rows are tagged capabilities: ["audio"]).
 *
 * The cloud entry is a CLI row running {@link STT_CLOUD_CLIENT_SCRIPT}, the row
 * gateway-pre-start.sh seeds too. The local entry is a CLI row running the same
 * stt-client.py the chat microphone uses (see stt-local.ts); `{{MediaPath}}` is
 * OpenClaw's placeholder for the voice note on disk. It is left out when the engine is
 * not installed: OpenClaw would otherwise try the row and record a failed
 * attempt for every voice note before reaching the cloud row behind it — and
 * on a box with no usable cloud leg, that is the transcript lost.
 *
 * The cloud entry is left out the same way when no ClawBox AI credential backs
 * it (`cloudBacked`, decided by `readCloudSttBacking` in stt-channel.ts).
 */
export function buildAudioModels(
  order: readonly SttEngine[],
  localInstalled: boolean,
  cloudBacked: boolean,
  endpointConfigured = false,
): AudioModelEntry[] {
  const entries: AudioModelEntry[] = [];
  for (const engine of order) {
    if (engine === "endpoint") {
      // The owner's own server, through the client script that reads the same
      // record and key the microphone does and keeps the same address rule
      // (stt-endpoint.ts). A CLI row, not an `openai` provider row with a
      // per-entry `baseUrl`: the core resolves that row's credential from the
      // `openai` provider — a keyless LAN server has none, a ChatGPT sign-in is
      // refused on any custom endpoint, and an owner's own OpenAI key would be
      // sent to the LAN server. The script carries the endpoint's own key, from
      // its 0600 file, and nothing else.
      if (!endpointConfigured) continue;
      entries.push({
        type: "cli",
        command: PYTHON3,
        args: [sttEndpointClientPath(), "{{MediaPath}}"],
        timeoutSeconds: 120,
        capabilities: ["audio"],
      });
    } else if (engine === "cloud") {
      if (!cloudBacked) continue;
      // A CLI row, not an `openai` provider row: see TRANSCRIBE_AUTH_PROFILE.
      // capabilities says where the row may be used; OpenClaw 2's shared
      // tools.media.models list requires it on every row.
      entries.push({
        type: "cli",
        command: PYTHON3,
        args: [path.join(resolveConfigRoot(), "scripts", STT_CLOUD_CLIENT_SCRIPT), "{{MediaPath}}"],
        timeoutSeconds: 120,
        capabilities: ["audio"],
      });
    } else if (localInstalled) {
      entries.push({
        type: "cli",
        command: PYTHON3,
        args: [sttClientScriptPath(), "{{MediaPath}}"],
        timeoutSeconds: 120,
        capabilities: ["audio"],
      });
    }
  }
  return entries;
}
