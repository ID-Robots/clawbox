"use client";

import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { createPortal } from "react-dom";
import { CALL_ERROR_TEXTS } from "@/components/CallParts";
import { Button, Buttons, Note, Status } from "@/components/kit";
import { WAKE_TROUBLE } from "@/components/WakeWord";
import { PHRASES, useWakeVoice } from "@/components/WakeWordSettings";
import { claimCallLine, isCallLineTaken, watchCallLine } from "@/lib/call/call-state";
import { callsOver, readWakeWord, sendWakeWord, switchWakeWord, tryWakePhrase, useWakePage, type WakeListening } from "@/lib/call/wake-listen";
import type { WakeStatus } from "@/lib/call/wake-store";
import { isChatRecording, readCaptureAvailability, watchChatRecording } from "@/lib/chat-voice-input";
import { useTr } from "@/lib/i18n-floor";
import { isEditable, keysAreOurs, trapTab } from "@/lib/modal-keys";
import { IDLE_RECORDER, recorderSnapshot, subscribeRecorder } from "@/lib/screenshot/recorder";
import { useAutoHide } from "@/lib/use-auto-hide";

/** So long the test listens for the phrase, once sound arrives. */
export const TRY_MS = 10_000;
/** How often it looks whether the dialog or the question in front of it has gone. */
const LOOK_MS = 1_000;

/** For good, and on every browser of the owner's. Not recorded, it comes once more at the next start. */
const endSetup = () => void sendWakeWord("?setup=over", "PATCH").catch(() => {});

/** Until no dialog and no question that waits for an answer is on the page. */
async function nothingAsks(signal: AbortSignal): Promise<void> {
  while (!signal.aborted && document.querySelector('[aria-modal="true"], [role="alertdialog"]')) await new Promise((look) => setTimeout(look, LOOK_MS));
}

/**
 * The desktop's offer to set up the wake phrase (TASK-4245), for an owner who
 * has neither a trained voice nor the listening on. At most once per start of
 * the desktop, until it is dismissed or a voice is trained, here or in
 * Settings: the box keeps that. `clear`: no notice is up and none is being
 * waited for. A call and every recording come first too, in another tab as
 * well. `onUp`: whether the other notices have to wait for it.
 */
export default function WakeWordSetup({ clear, onUp }: { clear: boolean; onUp: (up: boolean) => void }) {
  const { on } = useWakePage();
  const taken = useSyncExternalStore(watchCallLine, isCallLineTaken, () => false);
  const chatRecords = useSyncExternalStore(watchChatRecording, isChatRecording, () => false);
  const screenRecords = useSyncExternalStore(subscribeRecorder, recorderSnapshot, () => IDLE_RECORDER).phase !== "idle";
  const [offer, setOffer] = useState<WakeStatus | "over" | null>(null);
  const free = clear && !chatRecords && !screenRecords;

  const waits = offer === null && free && !taken;
  useEffect(() => {
    if (!waits) return;
    const gone = new AbortController();
    void (async () => {
      await callsOver(gone.signal);
      await nothingAsks(gone.signal);
      // Only now: a voice may have been trained while it waited.
      const status = await readWakeWord(gone.signal);
      if (gone.signal.aborted) return;
      if (status.setup && on) endSetup();
      setOffer(status.setup && !on ? status : "over");
    })().catch(() => { if (!gone.signal.aborted) setOffer("over"); });
    return () => gone.abort();
  }, [waits, on]);

  const close = useCallback(() => setOffer("over"), []);
  return offer !== null && offer !== "over" ? <SetupDialog start={offer} free={free} taken={taken} onUp={onUp} onClose={close} /> : null;
}

/** What the test is at, or what came of it. */
type Trial = { at: WakeListening; over: boolean } | "heard" | "missed" | null;

function SetupDialog({ start, free, taken, onUp, onClose }: { start: WakeStatus; free: boolean; taken: boolean; onUp: (up: boolean) => void; onClose: () => void }) {
  const tr = useTr();
  const insecure = readCaptureAvailability() === "insecure";
  const voice = useWakeVoice(insecure, start);
  const { phrase } = voice;
  const { on, listening } = useWakePage();
  const [begun, setBegun] = useState(false);
  const [touched, setTouched] = useState(false);
  const [trial, setTrial] = useState<Trial>(null);
  const trialEnd = useRef<AbortController | null>(null);
  const titleId = useId();
  const backdrop = useRef<HTMLDivElement>(null);
  const dialog = useRef<HTMLDivElement>(null);

  const trying = trial !== null && typeof trial === "object" && !trial.over;
  const mine = Boolean(voice.progress) || trying;
  const visible = free && (!taken || mine);
  // Out of sight, as in a call, it holds no notice back: it comes again after them.
  useEffect(() => {
    onUp(visible);
    return () => onUp(false);
  }, [visible, onUp]);

  // Nobody at this screen: gone for this start, as What's new.
  const left = useMemo(() => (visible && !touched ? ["setup"] : []), [visible, touched]);
  useAutoHide(left, onClose);
  const trained = Boolean(voice.status?.check);
  // Trained or switched on elsewhere before anything was begun here; or the phrase was said and the call is up.
  const settled = begun ? on && taken && !mine : on || trained;
  useEffect(() => {
    if (!settled) return;
    endSetup();
    onClose();
  }, [settled, onClose]);
  useEffect(() => () => trialEnd.current?.abort(), []);

  // The focus comes in with the dialog and goes back with it, and it does not fall out with a button that is gone.
  useEffect(() => {
    if (!visible) return;
    const before = document.activeElement as HTMLElement | null;
    dialog.current?.focus({ preventScroll: true });
    return () => { if (before?.isConnected) before.focus({ preventScroll: true }); };
  }, [visible]);
  useEffect(() => { if (visible && document.activeElement === document.body) dialog.current?.focus({ preventScroll: true }); });

  const { stop: stopVoice } = voice;
  const stop = useCallback(() => { stopVoice(); trialEnd.current?.abort(); }, [stopVoice]);
  // As What's new has them: Tab stays in here, and Escape stops what runs, or leaves until the next start.
  useLayoutEffect(() => {
    if (!visible) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey) return;
      if (!dialog.current || !backdrop.current || !keysAreOurs(dialog.current, backdrop.current)) return;
      if (event.key === "Tab") trapTab(event, dialog.current);
      if (event.key !== "Escape" || isEditable(event.target)) return;
      if (mine) stop(); else onClose();
      event.preventDefault();
      event.stopPropagation();
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [visible, mine, stop, onClose]);

  const next = () => {
    if (voice.phrases < PHRASES) void voice.add("phrase");
    else if (!voice.others) void voice.add("other");
    // All are there and too few of them held the phrase: the whole round again.
    else if (voice.said?.[0] === "call.wake.tooFew") void voice.add("phrase", PHRASES);
    else void voice.learn();
  };

  /** The page's one line is held as in a recording: no call comes of the phrase, and nobody else listens for it. */
  const tryOut = async () => {
    const line = claimCallLine();
    if (!line) return;
    const over = trialEnd.current = new AbortController();
    let result: Trial = null;
    let late: ReturnType<typeof setTimeout> | undefined;
    setTrial({ at: "starting", over: false });
    try {
      const heard = await tryWakePhrase(over.signal, (at) => {
        if (at === "off" || over.signal.aborted) return;
        setTrial({ at, over: false });
        if (at === "listening") late = setTimeout(() => { result = "missed"; over.abort(); }, TRY_MS);
        if (WAKE_TROUBLE[at]) { result = { at, over: true }; over.abort(); }
      });
      if (heard) result = "heard";
    } catch {
      if (!over.signal.aborted) result = { at: "failed", over: true };
    }
    clearTimeout(late);
    line.release();
    setTrial(result);
  };

  if (!visible) return null;
  const again = tr("call.wake.again", "Try again");
  const step = !begun ? "ask" : trained ? "try" : "voice";
  const trialTrouble = trial && typeof trial === "object" && trial.over
    ? trial.at === "failed" ? tr("call.wake.loadFailed", "“{phrase}” could not be loaded. Try again.", { phrase }) : tr(...WAKE_TROUBLE[trial.at]!)
    : null;
  const waiting = trying && (trial.at === "listening" ? tr("call.wake.setupSayNow", "Say “{phrase}” now", { phrase })
    : trial.at === "press" ? tr("call.wake.press", "Click anywhere, and ClawBox listens for “{phrase}”", { phrase })
      : tr("call.wake.ready", "Get ready…"));
  return createPortal(
    <div ref={backdrop} className="k main-screen-scrim k-scrim" data-testid="wake-setup-backdrop">
      <div
        ref={dialog}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        tabIndex={-1}
        className="k-dialog"
        data-testid="wake-setup"
        data-step={step}
        onPointerDown={() => setTouched(true)}
        onKeyDown={() => setTouched(true)}
      >
        <div className="flex items-center justify-between gap-3">
          <h3 id={titleId} className="k-say min-w-0">
            {step === "ask" ? tr("call.wake.setupTitle", "Start a call with your voice") : step === "voice" ? tr("call.wake.setupVoice", "Teach ClawBox your voice") : tr("call.wake.setupTry", "Try it out")}
          </h3>
          {step === "ask" && <Button small kind="quiet" icon="close" testId="wake-setup-dismiss" onClick={() => { endSetup(); onClose(); }}>{tr("call.wake.setupDismiss", "Dismiss")}</Button>}
          {step === "voice" && <Button small kind="quiet" icon="close" testId="wake-setup-leave" onClick={onClose}>{tr("call.wake.setupLeave", "Finish later")}</Button>}
        </div>

        {step === "ask" && (
          <>
            <p>{tr("call.wake.setupAbout", "Start a call by saying “{phrase}”. Choose a wake phrase and teach ClawBox to recognize your voice.", { phrase })}</p>
            <p className="k-small">
              {tr("call.wake.setupDismissHint", "“Dismiss” ends these reminders. You can still set it up in {path}.", {
                path: [tr("settings.title", "Settings"), tr("set.voice", "Voice"), tr("call.settings.title", "Calls"), tr("call.wake.voice", "Your voice")].join(" > "),
              })}
            </p>
            <div className="k-dialog-foot">
              <Button testId="wake-setup-later" onClick={onClose}>{tr("call.wake.setupLater", "Remind me later")}</Button>
              <Button kind="main" testId="wake-setup-now" onClick={() => { setTouched(true); setBegun(true); }}>{tr("call.wake.setupNow", "Set up now")}</Button>
            </div>
          </>
        )}

        {step !== "ask" && voice.reason && !insecure && <Note tone="warn" testId="wake-setup-trouble" action={voice.again}>{voice.reason}</Note>}

        {step === "voice" && (
          <>
            <div className="k-field">
              <label className="k-field-label" htmlFor="wake-setup-phrase">{tr("call.wake.choose", "Phrase to say")}</label>
              {voice.choice("wake-setup-phrase")}
            </div>
            {voice.choiceNote}
            <p>{voice.about}</p>
            {insecure ? <Note tone="warn" testId="wake-setup-insecure">{tr(...CALL_ERROR_TEXTS.insecure)}</Note>
              : <p className="k-small">{tr("call.wake.setupMic", "Your browser asks for the microphone when you press the button. Allow it. It is on only while you record.")}</p>}
            {voice.learned}
            {voice.failure}
            {voice.progress || (
              <div className="k-dialog-foot">
                <Button kind="main" icon="mic" disabled={voice.busy || Boolean(voice.reason)} testId="wake-setup-record" onClick={next}>
                  {voice.said || (voice.phrases >= PHRASES && voice.others) ? again
                    : voice.phrases < PHRASES ? tr("call.wake.recordPhrase", "Record “{phrase}”", { phrase }) : tr("call.wake.recordTalk", "Record ordinary talk")}
                </Button>
              </div>
            )}
          </>
        )}

        {step === "try" && (
          <>
            {voice.learned}
            {voice.failure}
            {voice.progress}
            {!on && !voice.progress && (
              <>
                <p>{tr("call.wake.setupTryAbout", "Say “{phrase}” and see whether ClawBox recognizes it. No call starts in the test.", { phrase })}</p>
                {trial === "heard" && <Note tone="good" testId="wake-setup-heard">{tr("call.wake.setupHeard", "“{phrase}” was recognized.", { phrase })}</Note>}
                {trial === "missed" && <Note tone="warn" testId="wake-setup-missed">{tr("call.wake.setupMissed", "“{phrase}” was not recognized.", { phrase })}</Note>}
                {trialTrouble && <Note tone="warn" testId="wake-setup-trial-trouble">{trialTrouble}</Note>}
                <Buttons>
                  {waiting ? (
                    <>
                      <Status tone="busy" live testId="wake-setup-trying">{waiting}</Status>
                      <Button small onClick={stop}>{tr("call.wake.stopRecording", "Stop")}</Button>
                    </>
                  ) : (
                    <>
                      <Button small icon="mic" disabled={voice.busy} testId="wake-setup-try" onClick={() => void tryOut()}>{trial ? again : tr("call.wake.setupTryStart", "Start the test")}</Button>
                      {trial === "missed" && <Button small icon="mic" disabled={voice.busy} testId="wake-setup-more" onClick={() => { setTrial(null); void voice.add("phrase"); }}>{tr("call.wake.missed", "It missed me: record once more")}</Button>}
                    </>
                  )}
                </Buttons>
                <p>{tr("call.wake.setupOnAbout", "Listening is off until you switch it on. Then this browser listens while the desktop is open, and “{phrase}” starts a call.", { phrase })}</p>
              </>
            )}
            {on && !voice.progress && (
              <>
                <p>{tr("call.wake.setupIsOn", "The wake phrase is switched on in this browser.")}</p>
                {listening === "listening" && <p><Status tone="good" live testId="wake-setup-listening">{tr("call.wake.listening", "Listening for “{phrase}”", { phrase })}</Status></p>}
                {listening === "starting" && <p><Status tone="busy" live>{tr("call.wake.ready", "Get ready…")}</Status></p>}
                {listening === "press" && <p><Status tone="warn" live>{tr("call.wake.press", "Click anywhere, and ClawBox listens for “{phrase}”", { phrase })}</Status></p>}
              </>
            )}
            <div className="k-dialog-foot">
              <Button kind={on ? "main" : "key"} testId="wake-setup-finish" onClick={onClose}>{tr("call.wake.setupFinish", "Finish")}</Button>
              {!on && <Button kind="main" disabled={mine} testId="wake-setup-on" onClick={() => { setTrial(null); switchWakeWord(true); }}>{tr("call.wake.setupOn", "Switch listening on")}</Button>}
            </div>
          </>
        )}
      </div>
    </div>,
    document.body,
  );
}
