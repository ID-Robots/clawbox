import { CALL_LIVE_MODEL, CALL_LIVE_PROVIDER, type CallEngineId, type CallErrorCode, type CallVoice } from "./engine";

/**
 * Which engine a call would use on this box, from facts alone. The server
 * gathers the facts (`readiness.ts`); the rule is here, where a table of cases
 * can be put to it.
 */

/** What the owner chose in Settings → Voice. */
export type CallEnginePreference = "auto" | "openclaw-live" | "clawbox-ai-live" | "simple";
export const CALL_ENGINE_PREFERENCES: readonly CallEnginePreference[] = ["auto", "openclaw-live", "clawbox-ai-live", "simple"];
export function isCallEnginePreference(value: unknown): value is CallEnginePreference {
  return typeof value === "string" && (CALL_ENGINE_PREFERENCES as readonly string[]).includes(value);
}

/**
 * GPT-Live through OpenClaw: `ready`, signed in some other way than with
 * ChatGPT (`no_chatgpt`), not possible here (`unavailable`: Hermes, or a
 * gateway that did not answer), or still being asked (`pending`).
 */
export type CallLiveState = "ready" | "no_chatgpt" | "unavailable" | "pending";

/** What the ClawBox AI service says about live calls on this box's plan. */
export interface ClawboxAiLive {
  /** A call can start now. */
  available: boolean;
  /** Why not; null while one can. */
  reason: CallErrorCode | null;
  /** When some of the plan's used time comes back, ISO; null when nothing does. */
  resetsAt: string | null;
  /** What is left of the plan's time, and of the time prepaid credits cover after it. */
  planSeconds: number;
  creditSeconds: number;
  /** The longest a call placed now could last. */
  nextCallSeconds: number;
  /** The call this box has open there. `capped`: it ends for its length, not for want of minutes. */
  call: { id: string; secondsLeft: number; capped: boolean } | null;
}

export interface CallFacts {
  preference: CallEnginePreference;
  live: CallLiveState;
  /** Absent where the service has no live calls or did not say; null while it is being asked. */
  clawboxAi?: Pick<ClawboxAiLive, "available" | "reason"> | null;
  /** False on a box that is not signed in to ClawBox AI. */
  linked?: boolean;
  /** The chat's microphone works on this box: there is something to transcribe with. */
  canTranscribe: boolean;
  /** The box can speak a reply: a voice of its own, or ClawBox AI's. */
  canSpeak: boolean;
}

export interface CallPick {
  engine: CallEngineId | null;
  /** Why there is none; null while the answer is still on its way. */
  reason: CallErrorCode | null;
}

export function pickCallEngine(facts: CallFacts): CallPick {
  const simple = facts.canTranscribe && facts.canSpeak;
  if (facts.preference === "simple") {
    return simple ? { engine: "simple", reason: null } : { engine: null, reason: "no_engine" };
  }
  if (facts.preference === "clawbox-ai-live") {
    if (facts.clawboxAi?.available) return { engine: "clawbox-ai-live", reason: null };
    return { engine: null, reason: facts.clawboxAi === null ? null : facts.clawboxAi?.reason ?? (facts.linked === false ? "clawai_sign_in" : "try_later") };
  }
  if (facts.live === "ready") return { engine: "openclaw-live", reason: null };
  // Not decided on a gateway that is still warming up: a call offered now
  // would be the slow one, a second before the live one is there.
  if (facts.live === "pending") return { engine: null, reason: null };
  if (facts.preference === "openclaw-live") {
    // The owner's own choice is never swapped for another engine in silence.
    return { engine: null, reason: "chatgpt_required" };
  }
  if (facts.clawboxAi?.available) return { engine: "clawbox-ai-live", reason: null };
  // A service still being asked holds up no call there is without it.
  if (facts.clawboxAi === null && !simple) return { engine: null, reason: null };
  return simple ? { engine: "simple", reason: null } : { engine: null, reason: "no_engine" };
}

const record = (value: unknown): Record<string, unknown> | null =>
  value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null;

/** What `talk.catalog` says about GPT-Live on the owner's ChatGPT sign-in. */
export function liveStateFromCatalog(catalog: unknown): Extract<CallLiveState, "ready" | "no_chatgpt"> {
  const realtime = record(record(catalog)?.realtime);
  if (!realtime || realtime.ready !== true || realtime.activeProvider !== CALL_LIVE_PROVIDER) return "no_chatgpt";
  const providers = Array.isArray(realtime.providers) ? realtime.providers : [];
  const provider = providers.map(record).find((p) => p?.id === CALL_LIVE_PROVIDER);
  if (!provider || provider.authRoute !== "chatgpt-sign-in") return "no_chatgpt";
  const models = Array.isArray(provider.models) ? provider.models : [];
  return models.includes(CALL_LIVE_MODEL) ? "ready" : "no_chatgpt";
}

/** Why Automatic cannot place a live call although this box supports them. The words go into the server's log as they are. */
export const CALL_LIVE_MISSING = [
  "no_chatgpt", "cloud_ai_locked", "gateway_refused", // for good, until something here changes
  "gateway_pending", "gateway_unreachable", "gateway_unavailable", "sign_in_loading", // may be over in a moment
  "no_answer", "connection", // seen by the page alone: the box did not say, or the live call did not connect
] as const;
export type CallLiveMissing = (typeof CALL_LIVE_MISSING)[number];
/** Worth asking the box again in a moment. */
export const liveMayReturn = (missing: CallLiveMissing | undefined): boolean =>
  missing !== undefined && missing !== "no_chatgpt" && missing !== "cloud_ai_locked" && missing !== "gateway_refused";

/** The answer of `GET /setup-api/call/readiness`. */
export interface CallReadiness {
  engine: CallEngineId | null;
  reason: CallPick["reason"];
  /** The gateway had not answered yet: worth asking again shortly. */
  pending: boolean;
  preference: CallEnginePreference;
  voice: CallVoice;
  /** After how long without a word of the caller's a call pauses by itself; 0 for never. */
  silenceMinutes: number;
  /** What each engine could do right now, for the choice in Settings. */
  available: { "openclaw-live": boolean; simple: boolean };
  /** Whether live calls through ChatGPT can exist here at all: OpenClaw only. */
  liveSupported: boolean;
  /** Under the local-only lock: calls are simple ones, whatever the choice. */
  locked?: boolean;
  /** Live calls through ClawBox AI, on a box whose service has them; null while it is being asked. */
  clawboxAi?: ClawboxAiLive | null;
  /** Automatic only, and only while live calls are supported here and not ready. */
  liveMissing?: CallLiveMissing;
  /** The assistant's own name, or null when it has none. */
  assistantName: string | null;
  /** What the owner is called, when the box was told (the `ui_user_name` preference) and it is the owner who asks. */
  callerName?: string;
  /** Hermes: how often the conversation has been cleared (`transcriptClears`), for the turns of a call placed now. */
  clears?: number;
  /** The caller has used up the owner's chat limit for them: the sentence a new call is refused with. */
  limit?: string;
}
