import { get, set } from "@/lib/config-store";
import { DEFAULT_CALL_VOICE, isCallVoice, type CallVoice } from "./engine";
import { isCallEnginePreference, type CallEnginePreference } from "./pick";
import { DEFAULT_CALL_SILENCE_MINUTES, isCallSilenceMinutes, type CallSilenceMinutes } from "./silence";

/** The owner's choices for a call (Settings → Voice), in the box's own store. */
export const CALL_ENGINE_KEY = "call_engine";
export const CALL_VOICE_KEY = "call_voice";
export const CALL_SILENCE_KEY = "call_silence_minutes";

export async function readCallSettings(): Promise<{ preference: CallEnginePreference; voice: CallVoice; silenceMinutes: CallSilenceMinutes }> {
  const [engine, voice, silence] = await Promise.all([get(CALL_ENGINE_KEY), get(CALL_VOICE_KEY), get(CALL_SILENCE_KEY)]);
  return {
    preference: isCallEnginePreference(engine) ? engine : "auto",
    voice: isCallVoice(voice) ? voice : DEFAULT_CALL_VOICE,
    silenceMinutes: isCallSilenceMinutes(silence) ? silence : DEFAULT_CALL_SILENCE_MINUTES,
  };
}

export async function writeCallEngine(preference: CallEnginePreference): Promise<void> {
  await set(CALL_ENGINE_KEY, preference);
}

export async function writeCallVoice(voice: CallVoice): Promise<void> {
  await set(CALL_VOICE_KEY, voice);
}

export async function writeCallSilence(minutes: CallSilenceMinutes): Promise<void> {
  await set(CALL_SILENCE_KEY, minutes);
}
