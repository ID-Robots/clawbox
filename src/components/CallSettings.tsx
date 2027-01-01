"use client";

import { useState, useSyncExternalStore } from "react";
import { CALL_ENGINE_NAMES } from "@/components/CallEndedCard";
import { useCallErrorText } from "@/components/CallParts";
import CallRingSettings from "@/components/CallRingSettings";
import WakeWordSettings from "@/components/WakeWordSettings";
import { Note, Pad, Row, Section, Select, Status } from "@/components/kit";
import { useCallReadiness } from "@/hooks/useCallReadiness";
import { CALL_VOICES } from "@/lib/call/engine";
import { CALL_ENGINE_PREFERENCES, type CallEnginePreference } from "@/lib/call/pick";
import { CALL_SILENCE_MINUTES, DEFAULT_CALL_SILENCE_MINUTES } from "@/lib/call/silence";
import { readCaptureAvailability } from "@/lib/chat-voice-input";
import { useTr } from "@/lib/i18n-floor";
import { CALL_SETTINGS_CHANGED_EVENT } from "@/lib/ui-events";
import { useSettledSessionUser } from "@/lib/use-session-user";

type CallChoices = { engine?: string; voice?: string; silenceMinutes?: number };

const noSubscription = () => () => {};
const readInsecure = () => readCaptureAvailability() === "insecure";

/**
 * Settings → Voice → Calls: which engine a call uses, which voice a live one
 * has and after how much silence a call pauses by itself, with what would happen right now underneath — or why there is no
 * Call button in the chat. The owner's alone; every user's calls follow it.
 */
export default function CallSettings() {
  const tr = useTr();
  const errorText = useCallErrorText();
  const readiness = useCallReadiness({ enabled: true, sessionKey: "" });
  const wakeWord = useSettledSessionUser()?.wakeWord;
  const insecure = useSyncExternalStore(noSubscription, readInsecure, () => false);
  const [picked, setPicked] = useState<CallChoices>({});
  const [saving, setSaving] = useState(false);
  const [failed, setFailed] = useState<CallChoices | null>(null);
  // A pick stands until the box has answered after it was saved; from then on
  // the box's word does, also for a choice made in another tab.
  const [seen, setSeen] = useState(readiness);
  if (readiness !== seen) {
    setSeen(readiness);
    if (!saving) setPicked({});
  }

  const save = async (change: CallChoices) => {
    setPicked((prev) => ({ ...prev, ...change }));
    setSaving(true);
    setFailed(null);
    try {
      const res = await fetch("/setup-api/call/settings", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(change),
      });
      if (!res.ok) throw new Error(String(res.status));
    } catch {
      // The select goes back to what the box still holds.
      setPicked({});
      setFailed(change);
    } finally {
      setSaving(false);
      // Asked again after a failure too: the answer may be all that was lost.
      window.dispatchEvent(new Event(CALL_SETTINGS_CHANGED_EVENT));
    }
  };

  const engineName = (id: CallEnginePreference) =>
    id === "auto" ? tr("call.engine.auto", "Automatic") : tr(...CALL_ENGINE_NAMES[id]);
  const saved = picked.engine ?? readiness?.preference ?? "auto";
  // Kept for later under the local-only lock, but no choice there: calls are simple ones.
  const engine = readiness?.locked && saved === "clawbox-ai-live" ? "simple" : saved;
  const clawboxAi = readiness?.clawboxAi;
  // GPT-Live is OpenClaw's: on Hermes the choice would be one that can never work.
  // Calls through ClawBox AI are a choice while the service has one to give, or once they are the owner's.
  const choices = CALL_ENGINE_PREFERENCES.filter((id) => id === "openclaw-live" ? readiness?.liveSupported !== false
    : id !== "clawbox-ai-live" || clawboxAi?.available || engine === id);
  // Named in the hints only where Automatic could use it now, or where the owner chose it.
  const viaClawboxAi = clawboxAi?.available || engine === "clawbox-ai-live";
  const voice = picked.voice ?? readiness?.voice ?? "cove";
  const silenceMinutes = picked.silenceMinutes ?? readiness?.silenceMinutes ?? DEFAULT_CALL_SILENCE_MINUTES;
  const unsaved = failed && (failed.engine ? failed.engine !== readiness?.preference
    : failed.voice ? failed.voice !== readiness?.voice : failed.silenceMinutes !== readiness?.silenceMinutes);
  const using = readiness?.engine ? tr(...CALL_ENGINE_NAMES[readiness.engine]) : null;

  const checking = !readiness || readiness.pending;
  return (
    <Section id="set-calls" title={tr("call.settings.title", "Calls")} about={tr("call.settings.intro", "Talk to your assistant from the chat, like a phone call.")} testId="call-settings">
      <Row stack label={<label htmlFor="call-engine">{tr("call.settings.engine", "Call engine")}</label>} help={readiness && (
        <span data-testid="call-engine-hint">
          {viaClawboxAi
            ? readiness.liveSupported
              ? tr("call.settings.engineHintClawboxAi", "Automatic uses the live call through ChatGPT when you are signed in there, then the one through ClawBox AI while there are minutes left, and the simple call otherwise.")
              : tr("call.settings.engineHintClawboxAiOnly", "Automatic uses the live call through ClawBox AI while there are minutes left, and the simple call otherwise.")
            : readiness.liveSupported
            ? tr("call.settings.engineHint", "Automatic uses the live call when you are signed in with ChatGPT, and the simple call otherwise.")
            : tr("call.settings.engineHintSimple", "Automatic uses the simple call on this ClawBox.")}
        </span>
      )}>
        <Select id="call-engine" testId="call-engine" value={engine} disabled={!readiness || saving} onChange={(e) => void save({ engine: e.target.value })}>
          {choices.map((id) => <option key={id} value={id}>{engineName(id)}</option>)}
        </Select>
      </Row>
      {readiness?.liveSupported !== false && (
        <Row stack label={<label htmlFor="call-voice">{tr("call.settings.voice", "Call voice")}</label>} help={viaClawboxAi
          ? tr("call.settings.voiceHintClawboxAi", "For live calls through ChatGPT, from the next call on. Live calls through ClawBox AI have a voice of their own, and simple calls use the voice chosen above.")
          : tr("call.settings.voiceHint", "For live calls, from the next call on. Simple calls use the voice chosen above.")}>
          <Select id="call-voice" testId="call-voice" value={voice} disabled={!readiness || saving} onChange={(e) => void save({ voice: e.target.value })}>
            {CALL_VOICES.map((id) => <option key={id} value={id}>{id[0].toUpperCase() + id.slice(1)}</option>)}
          </Select>
        </Row>
      )}
      <Row stack label={<label htmlFor="call-silence">{tr("call.settings.silence", "Pause after silence")}</label>} help={tr("call.settings.silenceHint", "When you say nothing in a call for this long, it pauses by itself. The screen says so shortly before, and one press on Continue takes it up again.")}>
        <Select id="call-silence" testId="call-silence" value={silenceMinutes} disabled={!readiness || saving} onChange={(e) => void save({ silenceMinutes: Number(e.target.value) })}>
          {CALL_SILENCE_MINUTES.map((minutes) => <option key={minutes} value={minutes}>{minutes ? tr("call.settings.silenceMinutes", "{minutes} minutes", { minutes }) : tr("call.settings.silenceOff", "Off")}</option>)}
        </Select>
      </Row>
      <Pad>
        <p role="status" data-testid="call-readiness">
          <Status tone={checking ? "busy" : using ? "good" : "warn"}>
            {checking
              ? tr("call.settings.checking", "Checking what calls can use…")
              : using
                ? tr("call.settings.ready", "Ready. A call would use: {engine}.", { engine: using })
                : errorText(readiness.reason ?? "no_engine", clawboxAi?.resetsAt)}
          </Status>
        </p>
        {clawboxAi && (clawboxAi.available || (clawboxAi.reason !== readiness.reason && clawboxAi.reason !== "try_later")) && (
          <p data-testid="call-clawbox-ai" className="k-small">
            {clawboxAi.available
              ? tr("call.settings.clawboxAiMinutes", "Live calls through ClawBox AI: {minutes} min left.", { minutes: Math.floor(clawboxAi.planSeconds / 60) })
              : errorText(clawboxAi.reason ?? "try_later", clawboxAi.resetsAt)}
            {clawboxAi.available && clawboxAi.creditSeconds >= 60 && ` ${tr("call.settings.clawboxAiCredits", "Your credits cover {minutes} min more.", { minutes: Math.floor(clawboxAi.creditSeconds / 60) })}`}
          </p>
        )}
        {insecure && <p data-testid="call-insecure" className="k-small">{errorText("insecure")}</p>}
        {unsaved && <Note tone="bad">{tr("call.settings.saveFailed", "That could not be saved. Try again.")}</Note>}
      </Pad>
      <CallRingSettings />
      {wakeWord && <WakeWordSettings insecure={insecure} />}
    </Section>
  );
}
