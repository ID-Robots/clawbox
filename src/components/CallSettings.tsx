"use client";

import { useState, useSyncExternalStore } from "react";
import { CALL_ENGINE_NAMES } from "@/components/CallEndedCard";
import { CALL_ERROR_TEXTS } from "@/components/CallParts";
import { useCallReadiness } from "@/hooks/useCallReadiness";
import { CALL_VOICES } from "@/lib/call/engine";
import { CALL_ENGINE_PREFERENCES, type CallEnginePreference } from "@/lib/call/pick";
import { readCaptureAvailability } from "@/lib/chat-voice-input";
import { useTr } from "@/lib/i18n-floor";
import { CALL_SETTINGS_CHANGED_EVENT } from "@/lib/ui-events";

const CARD = "rounded-2xl border border-[var(--border-subtle)] bg-[var(--surface-card)] p-5";
const ROW = "flex items-center justify-between gap-4";
const SELECT = "min-w-[12rem] max-w-[60%] rounded-lg border border-white/10 bg-[var(--bg-elevated)] px-3 py-2 text-sm text-[var(--text-primary)] disabled:opacity-50";
const LABEL = "text-sm font-medium text-[var(--text-primary)]";
const MUTED = "text-xs text-[var(--text-muted)]";

const noSubscription = () => () => {};
const readInsecure = () => readCaptureAvailability() === "insecure";

/**
 * Settings → Voice → Calls: which engine a call uses and which voice a live
 * one has, with what would happen right now underneath — or why there is no
 * Call button in the chat. The owner's alone, like the button.
 */
export default function CallSettings() {
  const tr = useTr();
  const readiness = useCallReadiness({ enabled: true, sessionKey: "" });
  const insecure = useSyncExternalStore(noSubscription, readInsecure, () => false);
  const [picked, setPicked] = useState<{ engine?: string; voice?: string }>({});
  const [saving, setSaving] = useState(false);
  const [failed, setFailed] = useState<{ engine?: string; voice?: string } | null>(null);
  // A pick stands until the box has answered after it was saved; from then on
  // the box's word does, also for a choice made in another tab.
  const [seen, setSeen] = useState(readiness);
  if (readiness !== seen) {
    setSeen(readiness);
    if (!saving) setPicked({});
  }

  const save = async (change: { engine: string } | { voice: string }) => {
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
  // GPT-Live is OpenClaw's: on Hermes the choice would be one that can never work.
  const choices = CALL_ENGINE_PREFERENCES.filter((id) => id !== "openclaw-live" || readiness?.liveSupported !== false);
  const engine = picked.engine ?? readiness?.preference ?? "auto";
  const voice = picked.voice ?? readiness?.voice ?? "cove";
  const unsaved = failed && (failed.engine ? failed.engine !== readiness?.preference : failed.voice !== readiness?.voice);
  const using = readiness?.engine && readiness.engine !== "clawbox-ai-live" ? tr(...CALL_ENGINE_NAMES[readiness.engine]) : null;

  return (
    <section className={`${CARD} mx-auto mt-4 w-full max-w-2xl space-y-4`} data-testid="call-settings" aria-labelledby="call-settings-title">
      <div>
        <h3 id="call-settings-title" className="text-base font-semibold text-[var(--text-primary)]">{tr("call.settings.title", "Calls")}</h3>
        <p className={`${MUTED} mt-1`}>{tr("call.settings.intro", "Talk to your assistant from the chat, like a phone call.")}</p>
      </div>
      <div>
        <div className={ROW}>
          <label htmlFor="call-engine" className={LABEL}>{tr("call.settings.engine", "Call engine")}</label>
          <select id="call-engine" data-testid="call-engine" className={SELECT} value={engine} disabled={!readiness || saving} onChange={(e) => void save({ engine: e.target.value })}>
            {choices.map((id) => <option key={id} value={id}>{engineName(id)}</option>)}
          </select>
        </div>
        {readiness && (
          <p data-testid="call-engine-hint" className={`${MUTED} mt-1.5`}>
            {readiness.liveSupported
              ? tr("call.settings.engineHint", "Automatic uses the live call when you are signed in with ChatGPT, and the simple call otherwise.")
              : tr("call.settings.engineHintSimple", "Automatic uses the simple call on this ClawBox.")}
          </p>
        )}
      </div>
      {readiness?.liveSupported !== false && (
        <div>
          <div className={ROW}>
            <label htmlFor="call-voice" className={LABEL}>{tr("call.settings.voice", "Call voice")}</label>
            <select id="call-voice" data-testid="call-voice" className={SELECT} value={voice} disabled={!readiness || saving} onChange={(e) => void save({ voice: e.target.value })}>
              {CALL_VOICES.map((id) => <option key={id} value={id}>{id[0].toUpperCase() + id.slice(1)}</option>)}
            </select>
          </div>
          <p className={`${MUTED} mt-1.5`}>{tr("call.settings.voiceHint", "For live calls, from the next call on. Simple calls use the voice chosen above.")}</p>
        </div>
      )}
      <p role="status" data-testid="call-readiness" className="text-sm text-[var(--text-secondary)]">
        {!readiness || readiness.pending
          ? tr("call.settings.checking", "Checking what calls can use…")
          : using
            ? tr("call.settings.ready", "Ready. A call would use: {engine}.", { engine: using })
            : tr(...CALL_ERROR_TEXTS[readiness.reason ?? "no_engine"])}
      </p>
      {insecure && <p data-testid="call-insecure" className="text-sm text-[var(--text-secondary)]">{tr(...CALL_ERROR_TEXTS.insecure)}</p>}
      {unsaved && <p role="alert" className="text-sm text-[#fca5a5]">{tr("call.settings.saveFailed", "That could not be saved. Try again.")}</p>}
    </section>
  );
}
