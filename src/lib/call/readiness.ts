import { isCloudAiLocked } from "@/lib/ai-cloud-lock";
import { getActiveHarness } from "@/lib/harness";
import { hasChatgptOauthProfile } from "@/lib/chatgpt-subscription";
import { hasClawaiToken } from "@/lib/harness/credentials";
import { transcriptClears } from "@/lib/harness/transcript-store";
import { hermesSpeaksReplies } from "@/lib/hermes-tts";
import { openclawIsAbsent, readConfig } from "@/lib/openclaw-config";
import { GatewayRpcError, gatewayWsCall } from "@/lib/openclaw-gateway-ws";
import { readSttEndpoint } from "@/lib/stt-endpoint";
import { localSttInstalled } from "@/lib/stt-local";
import { probeBox } from "@/lib/voice-box";
import { buildVoiceOutputStatus, DEFAULT_VOICE_STATE } from "@/lib/voice-output";
import { readClawboxAiLive } from "./clawbox-ai-live";
import { CALL_LIVE_MODEL, CALL_LIVE_PROVIDER } from "./engine";
import { liveStateFromCatalog, pickCallEngine, type CallLiveMissing, type CallLiveState, type CallReadiness } from "./pick";
import { readCallSettings } from "./settings";

/**
 * Which call engine this box could use right now, asked by the page before it
 * shows a call button.
 *
 * `talk.catalog` can take two minutes on a busy gateway, so its answer is kept
 * for 60 s per conversation and never waited for long: a page that asks too
 * early is told `pending` and asks again, and one that asks just after the
 * minute gets the previous answer while the new one is fetched.
 */

export const CALL_READINESS_TTL_MS = 60_000;
/** A failure is no answer to keep: a call being placed asks again a second later. */
const FAILURE_TTL_MS = 1_000;
/** An answer this old is still better than no button while the new one loads. */
const STALE_MS = 10 * 60_000;
const CATALOG_TIMEOUT_MS = 120_000;
/** How long one request waits for the gateway before it answers `pending`. */
export const CALL_READINESS_WAIT_MS = 4_000;
const WARMING_RETRY_MS = 1_000;
/** The longest an answer waits for the ClawBox AI service: only where it had live calls the last time, or nothing else could call. */
export const CLAWBOX_AI_WAIT_MS = 1_000;
const MAX_KEPT = 50;

interface LiveFacts {
  live: Exclude<CallLiveState, "pending">;
  missing?: CallLiveMissing;
  assistantName: string | null;
}

interface Entry {
  facts: LiveFacts | null;
  at: number;
  ttl: number;
  loading: Promise<LiveFacts> | null;
  /** `loading` has gone out: its answer may be from before a change made now. */
  asked: boolean;
}

const entries = new Map<string, Entry>();

/** Test seam: what one test learned must not answer the next. */
export function resetCallReadinessCache(): void {
  entries.clear();
}

const sleep = (ms: number) => new Promise<void>((resolve) => { setTimeout(resolve, ms); });

/** The catalog for GPT-Live, in this conversation where the gateway knows it. */
async function readCatalog(sessionKey: string): Promise<unknown> {
  const ask = { provider: CALL_LIVE_PROVIDER, model: CALL_LIVE_MODEL };
  const deadline = Date.now() + CATALOG_TIMEOUT_MS;
  let params: Record<string, unknown> = sessionKey ? { ...ask, sessionKey } : ask;
  for (;;) {
    try {
      return await gatewayWsCall("talk.catalog", params, { timeoutMs: CATALOG_TIMEOUT_MS });
    } catch (err) {
      if (!(err instanceof GatewayRpcError)) throw err;
      // A chat nobody has written in yet is no session to the gateway.
      if ("sessionKey" in params && /no session found/i.test(err.message)) {
        params = ask;
        continue;
      }
      // Just started: it says so and asks to be asked again.
      if (/warming|initializing/i.test(err.message) && Date.now() + WARMING_RETRY_MS < deadline) {
        await sleep(WARMING_RETRY_MS);
        continue;
      }
      throw err;
    }
  }
}

/**
 * "Not ready" is also what a gateway says that has just started or is renewing
 * the sign-in, and it repeats that answer at the next question, however late.
 * So where the box holds a ChatGPT sign-in, the gateway's list of sign-ins is
 * asked: one that stands there makes the "no" a passing one. A sign-in it calls
 * expired or refused is a real no.
 */
async function signInStands(): Promise<boolean> {
  try {
    if (!hasChatgptOauthProfile((await readConfig()).auth?.profiles)) return false;
  } catch {
    return false;
  }
  try {
    const status = await gatewayWsCall("models.authStatus", {}, { timeoutMs: 2_000 });
    const providers = Array.isArray(status.providers) ? (status.providers as { provider?: string; profiles?: { type?: string; status?: string }[] }[]) : [];
    return providers.some((one) => one.provider === CALL_LIVE_PROVIDER
      && one.profiles?.some((profile) => profile.type === "oauth" && (profile.status === "ok" || profile.status === "expiring")));
  } catch (err) {
    // Not up far enough to say: neither was the catalog. Any other refusal is there to stay.
    return !(err instanceof GatewayRpcError) || err.code === "UNAVAILABLE";
  }
}

async function readLive(sessionKey: string): Promise<Pick<LiveFacts, "live" | "missing">> {
  try {
    const catalog = await readCatalog(sessionKey);
    const live = liveStateFromCatalog(catalog);
    if (live === "ready") return { live };
    // Ready, but not for GPT-Live on the ChatGPT sign-in: nothing a moment changes.
    const ready = (catalog as { realtime?: { ready?: unknown } } | null)?.realtime?.ready === true;
    return !ready && (await signInStands()) ? { live: "unavailable", missing: "sign_in_loading" } : { live, missing: "no_chatgpt" };
  } catch (err) {
    if (!(err instanceof GatewayRpcError)) return { live: "unavailable", missing: "gateway_unreachable" };
    // UNAVAILABLE is what it says while it starts or stops. Any other refusal is there to stay.
    return { live: "unavailable", missing: err.code === "UNAVAILABLE" ? "gateway_unavailable" : "gateway_refused" };
  }
}

/** The assistant's own name; null for the gateway's stand-in ("Assistant") or when it will not say. */
async function readAssistantName(sessionKey: string): Promise<string | null> {
  try {
    const identity = await gatewayWsCall("agent.identity.get", sessionKey ? { sessionKey } : {}, { timeoutMs: 10_000 });
    const name = typeof identity.name === "string" ? identity.name.trim() : "";
    return name && identity.nameSource !== "default" ? name.slice(0, 60) : null;
  } catch {
    return null;
  }
}

async function loadLiveFacts(sessionKey: string): Promise<LiveFacts> {
  const [live, assistantName] = await Promise.all([readLive(sessionKey), readAssistantName(sessionKey)]);
  return { ...live, assistantName };
}

/** Several chats hear of one change at once: a question about it waits this long for the others, and goes out for all of them. */
const GATHER_MS = 50;

function refresh(sessionKey: string, entry: Entry, fresh: boolean): Promise<LiveFacts> {
  // A question that went out before the change would bring the answer from before it.
  if (entry.loading && !(fresh && entry.asked)) return entry.loading;
  entry.asked = !fresh;
  const begun = fresh ? sleep(GATHER_MS).then(() => { entry.asked = true; return loadLiveFacts(sessionKey); }) : loadLiveFacts(sessionKey);
  const mine: Promise<LiveFacts> = begun
    .then((facts) => {
      if (entry.loading === mine) {
        entry.facts = facts;
        entry.at = Date.now();
        entry.ttl = facts.live === "unavailable" ? FAILURE_TTL_MS : CALL_READINESS_TTL_MS;
      }
      return facts;
    })
    .finally(() => { if (entry.loading === mine) entry.loading = null; });
  entry.loading = mine;
  return mine;
}

async function liveFacts(sessionKey: string, waitMs: number, fresh: boolean): Promise<LiveFacts | null> {
  let entry = entries.get(sessionKey);
  if (!entry) {
    if (entries.size >= MAX_KEPT) entries.delete(entries.keys().next().value as string);
    entry = { facts: null, at: 0, ttl: 0, loading: null, asked: false };
    entries.set(sessionKey, entry);
  }
  // Something the answer depends on has just changed (a sign-in): the old one is worth nothing.
  if (fresh) entry.facts = null;
  const age = Date.now() - entry.at;
  if (entry.facts && age < entry.ttl) return entry.facts;
  const loading = refresh(sessionKey, entry, fresh);
  // A gateway that failed is no old answer to go by: it may have come back.
  if (entry.facts && entry.facts.live !== "unavailable" && age < STALE_MS) return entry.facts;
  return await Promise.race([loading, sleep(waitMs).then(() => null)]);
}

/** Can this box speak a reply at all? The same question its Voice tab asks. */
async function canSpeak(harness: "openclaw" | "hermes"): Promise<boolean> {
  try {
    if (harness === "hermes") return await hermesSpeaksReplies();
    const { config, probe } = await probeBox(harness);
    return buildVoiceOutputStatus(config, probe, DEFAULT_VOICE_STATE).engines.some((engine) => engine.configured);
  } catch {
    return false;
  }
}

/** Under the lock the ClawBox AI credential reads as absent; the owner's own server or the box's Whisper still writes. */
async function transcribesItself(): Promise<boolean> {
  return (await readSttEndpoint()) !== null || (await localSttInstalled()).installed;
}

export async function readCallReadiness(
  sessionKey: string,
  { fresh = false, waitMs = CALL_READINESS_WAIT_MS }: { fresh?: boolean; waitMs?: number } = {},
): Promise<CallReadiness> {
  const harness = (await getActiveHarness()) === "hermes" ? "hermes" : "openclaw";
  const liveSupported = harness === "openclaw" && !openclawIsAbsent();
  // GPT-Live is a cloud model: under the local-only lock it is neither asked for nor offered.
  const locked = await isCloudAiLocked();
  // Out at once, so that it is on its way while the box's own facts are read.
  if (!locked) void readClawboxAiLive({ fresh }).catch(() => {});
  const [settings, canTranscribe, speaks, facts] = await Promise.all([
    readCallSettings(),
    (locked && harness === "openclaw" ? transcribesItself() : hasClawaiToken()).catch(() => false),
    canSpeak(harness),
    liveSupported && !locked
      ? liveFacts(sessionKey, waitMs, fresh)
      : Promise.resolve<LiveFacts>({ live: "unavailable", assistantName: null }),
  ]);
  const live: CallLiveState = facts?.live ?? "pending";
  const preference = locked ? "simple" : settings.preference;
  const decided = preference === "simple" || preference === "openclaw-live" || (preference === "auto" && live !== "no_chatgpt" && live !== "unavailable");
  const clawboxAi = locked ? undefined : await readClawboxAiLive({
    waitMs: decided ? 0 : CLAWBOX_AI_WAIT_MS,
    firstWaitMs: decided || (preference === "auto" && canTranscribe && speaks) ? 0 : CLAWBOX_AI_WAIT_MS,
  }).catch(() => undefined);
  const liveMissing = !liveSupported || settings.preference !== "auto" ? undefined
    : locked ? "cloud_ai_locked" : facts ? facts.missing : "gateway_pending";
  // Off the lock it is the ClawBox AI sign-in that transcribes, and nothing else.
  const pick = pickCallEngine({ preference, live, clawboxAi, linked: locked || canTranscribe, canTranscribe, canSpeak: speaks });
  return {
    ...pick,
    pending: pick.engine === null && pick.reason === null,
    preference: settings.preference,
    voice: settings.voice,
    silenceMinutes: settings.silenceMinutes,
    available: { "openclaw-live": live === "ready", simple: canTranscribe && speaks },
    liveSupported,
    ...(locked ? { locked } : {}),
    ...(clawboxAi === undefined ? {} : { clawboxAi }),
    ...(liveMissing ? { liveMissing } : {}),
    assistantName: facts?.assistantName ?? null,
    ...(harness === "hermes" ? { clears: transcriptClears(sessionKey) } : {}),
  };
}
