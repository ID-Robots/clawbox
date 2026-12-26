import { get, set } from "@/lib/config-store";
import { DEFAULT_CALL_VOICE, isCallVoice, type CallVoice } from "./engine";
import { isCallEnginePreference, type CallEnginePreference } from "./pick";

/** The owner's two choices for a call (Settings → Voice), in the box's own store. */
export const CALL_ENGINE_KEY = "call_engine";
export const CALL_VOICE_KEY = "call_voice";

export async function readCallSettings(): Promise<{ preference: CallEnginePreference; voice: CallVoice }> {
  const [engine, voice] = await Promise.all([get(CALL_ENGINE_KEY), get(CALL_VOICE_KEY)]);
  return {
    preference: isCallEnginePreference(engine) ? engine : "auto",
    voice: isCallVoice(voice) ? voice : DEFAULT_CALL_VOICE,
  };
}

export async function writeCallEngine(preference: CallEnginePreference): Promise<void> {
  await set(CALL_ENGINE_KEY, preference);
}

export async function writeCallVoice(voice: CallVoice): Promise<void> {
  await set(CALL_VOICE_KEY, voice);
}
