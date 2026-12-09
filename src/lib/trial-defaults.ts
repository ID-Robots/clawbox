/**
 * A trial ClawBox's defaults at the claim (TASK-3374, docs/agents/trial-vm.md
 * "Defaults at the claim"): what the visitor finds already on, with no setting
 * touched, on the first open of the desktop. One function per card, run in
 * order by {@link runTrialClaimDefaults}.
 *
 * WHEN: once ClawBox AI's sign-in task has ended well (the apply route's
 * `onEnd`), DETACHED — the task, and the chat's "getting ready" state that
 * ends with it, never waits for anything here. Every write is one the running
 * gateway applies by itself (pinned core 2026.12.2: `tts` is a shared channel
 * prefix, never a restart; `memory.search` reloads the memory-core plugin's
 * index service): nothing here stops or restarts the gateway or the web
 * server. Slow work belongs in the pool-time prepare step instead.
 *
 * Inert without `/etc/clawbox/trial.env`: a physical ClawBox never reaches it,
 * and checks again here.
 *
 * SERVER ONLY.
 */

import { isDeepStrictEqual } from "node:util";
import { applyClawaiCloudDefaults } from "@/lib/clawai-cloud-defaults";
import { getActiveHarness } from "@/lib/harness";
import { CLAWBOX_AI_PROXY_URL } from "@/lib/harness/credentials";
import { openclawIsAbsent, readConfig, runOpenclawConfigSetBatch } from "@/lib/openclaw-config";
import { isTrialBox } from "@/lib/trial";
import { CLAWBOX_SPEECH_MANAGED_KEY } from "@/lib/voice-output";
import { enableVoiceAutoReplyIfUnset, ttsHomeOf } from "@/lib/voice-reply";

/** What one card's step did. */
export type TrialStepResult = "applied" | "already" | "failed";

/** The context every card's step is handed. */
export interface TrialClaimContext {
  /** The claim's ClawBox AI token, saved by the sign-in task that just ended. */
  token: string;
  harness: Awaited<ReturnType<typeof getActiveHarness>>;
}

/**
 * The one speech model the ClawBox AI proxy serves — the boot script's
 * `CLAWBOX_SPEECH_MODEL_ID`, which the suite pins this to.
 */
export const TRIAL_CLOUD_SPEECH_MODEL = "gpt-4o-mini-tts";

type Json = Record<string, unknown>;

function isObject(value: unknown): value is Json {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

/**
 * The ClawBox AI cloud voice entry, written NOW rather than at the next gateway
 * start: `gateway-pre-start.sh` is what writes it on every other box, and the
 * claim restarts nothing, so after it there was no entry for the cloud
 * defaults to select. The entry the boot script writes, field for field — the
 * proxy the chat provider was given, the one speech model, the claim's token,
 * our stamp — so its next start finds nothing to change. Only into an EMPTY
 * slot or the one ClawBox stamped: an OpenAI-compatible voice the owner set up
 * is left alone. Answers whether it wrote.
 */
async function writeCloudVoiceEntry(token: string): Promise<boolean> {
  const raw = await readConfig();
  const config = raw as Json;
  const home = ttsHomeOf(raw);
  const block = home === "tts" ? config.tts : isObject(config.messages) ? config.messages.tts : undefined;
  const providers = isObject(block) ? block.providers : undefined;
  const current = isObject(providers) ? providers.openai : undefined;
  if (current !== undefined && !(isObject(current) && current[CLAWBOX_SPEECH_MANAGED_KEY] === true)) return false;
  const chatProvider = isObject(config.models) && isObject(config.models.providers) ? config.models.providers.deepseek : undefined;
  const chatBase = isObject(chatProvider) && typeof chatProvider.baseUrl === "string" ? chatProvider.baseUrl.trim() : "";
  const entry: Json = {
    ...(isObject(current) ? current : {}),
    baseUrl: (chatBase || CLAWBOX_AI_PROXY_URL).replace(/\/+$/, ""),
    model: TRIAL_CLOUD_SPEECH_MODEL,
    apiKey: token,
    [CLAWBOX_SPEECH_MANAGED_KEY]: true,
  };
  if (isDeepStrictEqual(current, entry)) return false;
  await runOpenclawConfigSetBatch([[`${home}.providers.openai`, JSON.stringify(entry), "--json"]]);
  return true;
}

/**
 * VOICE (TASK-3380): speech in and spoken replies on the ClawBox AI cloud.
 *
 * Transcription needs nothing here: the cloud defaults put any linked box on
 * the cloud for it. The cloud VOICE needs its entry (above) — the defaults then
 * select it, as a trial is covered for it (`facts.trial`) — and spoken replies
 * need the switch on, written only where nothing is stored.
 */
export async function applyTrialVoiceDefaults({ token, harness }: TrialClaimContext): Promise<TrialStepResult> {
  let wrote = false;
  if (harness === "openclaw" && !openclawIsAbsent()) wrote = await writeCloudVoiceEntry(token);
  if (await enableVoiceAutoReplyIfUnset(harness)) wrote = true;
  return wrote ? "applied" : "already";
}

/** The cards, in the order they run. A card's own step is one line here. */
const CLAIM_STEPS: readonly (readonly [string, (context: TrialClaimContext) => Promise<TrialStepResult>])[] = [
  ["voice", applyTrialVoiceDefaults],
];

/**
 * Every card's claim-time default, then the ClawBox AI cloud defaults once for
 * all of them, so what the steps wrote is selected — the cloud voice, and the
 * cloud transcription any linked box gets — on Hermes as on OpenClaw (the
 * Hermes claim's save runs no applier of its own). Never rejects: each card is
 * attempted on its own, and a failure is logged and answered, never thrown.
 */
export async function runTrialClaimDefaults(token: string): Promise<Record<string, TrialStepResult>> {
  const done: Record<string, TrialStepResult> = {};
  try {
    if (!token.trim() || !(await isTrialBox())) return done;
    const context: TrialClaimContext = { token: token.trim(), harness: await getActiveHarness() };
    for (const [card, step] of CLAIM_STEPS) {
      try {
        done[card] = await step(context);
      } catch (err) {
        done[card] = "failed";
        console.warn(`[trial-defaults] ${card} could not be set up:`, err instanceof Error ? err.message : "error");
      }
    }
    await applyClawaiCloudDefaults({ trigger: "link" });
    console.log(`[trial-defaults] claim defaults: ${Object.entries(done).map(([card, result]) => `${card} ${result}`).join(", ")}`);
  } catch (err) {
    console.warn("[trial-defaults] the claim defaults did not finish:", err instanceof Error ? err.message : "error");
  }
  return done;
}
