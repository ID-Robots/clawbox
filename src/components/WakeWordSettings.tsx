"use client";

import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { Button, Buttons, Note, Pad, Row, Select, Status, Switch } from "@/components/kit";
import { CALL_ERROR_TEXTS } from "@/components/CallParts";
import { useWakeTrouble } from "@/components/WakeWord";
import { claimCallLine, isCallLineTaken, watchCallLine } from "@/lib/call/call-state";
import { toPcm, WAKE_CHUNK, WAKE_RATE } from "@/lib/call/wake-detector";
import { chooseWakePhrase, micTrouble, phraseQuery, PRESSES, readWakeWord, retryWakeWord, sendWakeWord, setWakePage, startWakeWorker, switchWakeWord, useWakePage, type WakeSaid } from "@/lib/call/wake-listen";
import { openWakeMic } from "@/lib/call/wake-mic";
import { WAKE_PHRASES, type WakePhrase } from "@/lib/call/wake-phrases";
import type { WakeCheck } from "@/lib/call/wake-check";
import type { WakeSampleKind, WakeStatus } from "@/lib/call/wake-store";
import type { WakeWorkerAnswer, WakeWorkerRequest } from "@/lib/call/wake-worker";
import { useTr } from "@/lib/i18n-floor";

export const PHRASES = 10;
/** Every recording starts two seconds early: the word model needs the room before the words. */
const LEAD_CHUNKS = (2 * WAKE_RATE) / WAKE_CHUNK;
const PHRASE_CHUNKS = Math.round((3 * WAKE_RATE) / WAKE_CHUNK);
const TALK_CHUNKS = Math.round((8 * WAKE_RATE) / WAKE_CHUNK);
const TALKS = 4;

const ROUTE = "/setup-api/call/wake-word";
/** All recordings back from the box and learned from, on a slow device too. */
const TRAIN_MS = 5 * 60_000;

const setSaid = (said: WakeSaid | null) => setWakePage({ said });

/** `voice`: which recordings the box held when this one began. Deleted since, it is not taken. */
const addSample = (kind: WakeSampleKind, pcm: ArrayBuffer, voice: string) => sendWakeWord(`?kind=${kind}&voice=${encodeURIComponent(voice)}`, "POST", pcm);

/** Record `count` pieces one after the other, so that each has the two seconds before it. Aborted, it keeps what is whole. `onPress`: whether the browser wants a press on the page first. */
async function record(count: number, chunks: number, signal: AbortSignal, onPress: (wanted: boolean) => void, onPiece: (index: number) => void): Promise<ArrayBuffer[]> {
  const stopped = new AbortController();
  const opening = openWakeMic(() => stopped.abort(), signal);
  const given = await Promise.race([opening, new Promise<null>((none) => signal.addEventListener("abort", () => none(null), { once: true }))]);
  if (!given) {
    // Stopped while the browser was still asking: a microphone allowed later is let go.
    void opening.then((late) => late.stop(), () => {});
    return [];
  }
  const mic = given;
  const pieces: ArrayBuffer[] = [];
  let { waiting } = mic;
  const start = () => { void mic.resume().then(() => { if (waiting) onPress(waiting = false); }, () => {}); };
  try {
    if (waiting) {
      onPress(true);
      for (const press of PRESSES) window.addEventListener(press, start);
    }
    // On a slow device the sound may start late, without a press.
    start();
    await new Promise<void>((done) => {
      const heard: Float32Array[] = [];
      for (const one of [signal, stopped.signal]) {
        // It may have been while the microphone was opening.
        if (one.aborted) done();
        one.addEventListener("abort", () => done(), { once: true });
      }
      mic.chunks.onmessage = ({ data }: MessageEvent<Float32Array>) => {
        heard.push(data);
        const since = heard.length - LEAD_CHUNKS;
        if (since < 0 || since % chunks) return;
        if (since) pieces.push(toPcm(heard.slice(-LEAD_CHUNKS - chunks)));
        if (pieces.length < count) onPiece(pieces.length);
        else done();
      };
    });
  } finally {
    waiting = false;
    for (const press of PRESSES) window.removeEventListener(press, start);
    // What the microphone had already sent is still delivered after the stop.
    mic.chunks.onmessage = null;
    mic.stop();
  }
  return pieces;
}

/** The recordings, back from the box, through the worker, and the result back to it. False when too few of them hold the phrase. */
async function train(status: WakeStatus): Promise<boolean> {
  const { phrase: said, version } = status;
  if (!version) throw new Error("no model");
  const late = AbortSignal.timeout(TRAIN_MS);
  const load = async (kind: WakeSampleKind) =>
    Promise.all(status.samples.filter((one) => one.kind === kind).map(async ({ id }) => {
      const res = await fetch(`${ROUTE}${phraseQuery(status.phrase)}&sample=${id}`, { cache: "no-store", signal: late });
      if (!res.ok) throw new Error(String(res.status));
      return res.arrayBuffer();
    }));
  const [phrase, other] = [await load("phrase"), await load("other")];
  const worker = startWakeWorker();
  try {
    const check = await new Promise<WakeCheck | null>((resolve, reject) => {
      const tell = (request: WakeWorkerRequest) => worker.postMessage(request);
      worker.onerror = () => reject(new Error("worker"));
      late.addEventListener("abort", () => reject(late.reason), { once: true });
      worker.onmessage = ({ data }: MessageEvent<WakeWorkerAnswer>) => {
        if (data.t === "loaded") tell({ t: "train", phrase, other });
        if (data.t === "trained") resolve(data.check);
        if (data.t === "failed" || data.t === "no_model") reject(new Error(data.t));
      };
      tell({ t: "load", phrase: said, version });
    });
    if (!check) return false;
    await sendWakeWord(phraseQuery(said), "PUT", JSON.stringify({ ...check, samples: status.samples.map(({ id }) => id) }));
    return true;
  } finally {
    worker.terminate();
  }
}

/** What stands for the models that did not start, whichever way. */
const NOT_LOADED = ["no model", "no_model", "failed", "worker"];

type Doing = { t: "ready" } | { t: "press" } | { t: "phrase"; at: number; of: number } | { t: "talk"; at: number } | null;

/** Before the box has answered. */
const NOTHING: WakeStatus = { phrase: WAKE_PHRASES[0], version: null, voice: "", samples: [], check: null };

/**
 * The choice of the phrase and the training of the owner's voice for it, for
 * Settings and for the desktop's offer to set it up (`WakeWordSetup.tsx`).
 * `insecure`: no microphone on this page. `start`: what the box has already said.
 */
export function useWakeVoice(insecure: boolean, start: WakeStatus | null = null) {
  const tr = useTr();
  const { training, said, round } = useWakePage();
  const trouble = useWakeTrouble();
  const taken = useSyncExternalStore(watchCallLine, isCallLineTaken, () => false);
  const [status, setStatus] = useState(start);
  const [unread, setUnread] = useState(false);
  /** The choice while it is tried, and the last one that came to nothing. */
  const [picked, setPicked] = useState<{ phrase: WakePhrase; failed: boolean } | null>(null);
  const [doing, setDoing] = useState<Doing>(null);
  /** The phrase whose recordings "Delete all of them?" asks about. */
  const [sure, setSure] = useState<WakePhrase | null>(null);
  const abort = useRef<AbortController | null>(null);
  const changes = useRef(0);
  const changing = useRef(false);
  const [over, setOver] = useState(0);

  // Again when a training ends: the panel may have been opened in the middle of it. And when it was out of sight: another browser may have chosen.
  // Not in the middle of a recording: the words asked for stay those of the phrase it is saved for, and a choice made meanwhile shows when it is over.
  useEffect(() => {
    let gone = false;
    const read = () => {
      if (document.visibilityState !== "visible" || changing.current) return;
      const before = changes.current;
      // An answer from before a delete would show the recordings again.
      readWakeWord().then((answer) => { if (!gone && changes.current === before) { setStatus(answer); setUnread(false); } }, () => { if (!gone) setUnread(true); });
    };
    read();
    document.addEventListener("visibilitychange", read);
    return () => { gone = true; document.removeEventListener("visibilitychange", read); };
  }, [training, round, over]);
  // Closed, a recording stops as with Stop. What is whole is still saved and learned from.
  // A message that was on screen has been read; one that comes later waits for the next panel.
  useEffect(() => () => { abort.current?.abort(); setSaid(null); }, []);

  const again = <Button small testId="wake-word-again" onClick={retryWakeWord}>{tr("call.wake.again", "Try again")}</Button>;
  const { phrase, samples, version } = status ?? NOTHING;
  // Chosen elsewhere meanwhile: the question was about the other one's.
  if (sure && sure !== phrase) setSure(null);
  const count = (kind: WakeSampleKind) => samples.filter((one) => one.kind === kind).length;

  /**
   * The page's one line is held from the first recording to the end of the
   * training: no call starts meanwhile and nobody listens for the phrase that
   * is being said ten times. Whoever listened before starts anew, with the new check.
   */
  const change = async (work: (signal: AbortSignal) => Promise<WakeStatus | null>) => {
    const line = claimCallLine();
    if (!line) return;
    changes.current += 1;
    changing.current = true;
    abort.current = new AbortController();
    setSaid(null);
    setSure(null);
    try {
      const changed = await work(abort.current.signal);
      if (!changed) return;
      setStatus(changed);
      if (!changed.samples.some((one) => one.kind === "phrase") || !changed.samples.some((one) => one.kind === "other")) return;
      setWakePage({ training: true });
      if (!(await train(changed))) setSaid(["call.wake.tooFew", "Too few recordings had “{phrase}” in them. Record it again, close to the microphone.", { phrase: changed.phrase }]);
      setStatus(await readWakeWord());
    } catch (err) {
      const mic = micTrouble(err);
      if (err instanceof Error && NOT_LOADED.includes(err.message)) setSaid(["call.wake.loadFailed", "“{phrase}” could not be loaded. Try again.", { phrase }]);
      else setSaid(mic === "denied" ? CALL_ERROR_TEXTS.mic_denied : mic === "no_mic" ? ["call.wake.noMic", "No microphone was found. A ClawBox has none of its own: connect a USB microphone."] : ["call.settings.saveFailed", "That could not be saved. Try again."]);
    } finally {
      line.release();
      changing.current = false;
      setOver((times) => times + 1);
      setDoing(null);
      setWakePage({ training: false });
    }
  };
  /** `more`: so many of the phrase where the box already has all it needs. */
  const add = (kind: WakeSampleKind, more = 1) => change(async (signal) => {
    setDoing({ t: "ready" });
    const held = await readWakeWord(signal).catch((err) => {
      if (signal.aborted) return null;
      throw err;
    });
    // Stopped before the microphone was asked for: it is not.
    if (!held || signal.aborted) return null;
    // What is asked for and how often goes by this answer: another browser may have changed it since the panel opened.
    setStatus(held);
    if (!held.version) return null;
    const missing = PHRASES - held.samples.filter((one) => one.kind === "phrase").length;
    const pieces = kind === "other" ? TALKS : missing > 0 ? missing : more;
    const chunks = kind === "phrase" ? PHRASE_CHUNKS : TALK_CHUNKS;
    const recorded = await record(pieces, chunks, signal, (wanted) => setDoing({ t: wanted ? "press" : "ready" }), (at) => setDoing(kind === "phrase" ? { t: "phrase", at: at + 1, of: pieces } : { t: "talk", at: at + 1 }));
    // From here on there is nothing left to stop.
    if (recorded.length) setWakePage({ training: true });
    let latest: WakeStatus | null = null;
    // Shown one by one: if the next one fails, these are on the box all the same.
    for (const pcm of recorded) setStatus(latest = await addSample(kind, pcm, held.voice));
    return latest;
  });

  /** From the recordings the box has, once more. */
  const learn = () => change(() => { setWakePage({ training: true }); return readWakeWord(); });

  const choose = async (next: WakePhrase) => {
    setPicked({ phrase: next, failed: false });
    setSaid(null);
    setSure(null);
    try {
      setStatus(await chooseWakePhrase(next));
      setPicked(null);
    } catch {
      setPicked({ phrase: next, failed: true });
    }
  };
  const trying = picked !== null && !picked.failed;

  // Deleting needs no microphone.
  const held = trying || doing !== null || training || taken;
  const busy = insecure || held;
  const doingText = training || !doing ? tr("call.wake.training", "Learning your voice…") : (
    doing.t === "ready" ? tr("call.wake.ready", "Get ready…")
      : doing.t === "press" ? tr("call.wake.pressRecord", "Click anywhere to start the recording")
      : doing.t === "phrase" ? tr("call.wake.say", "Say “{phrase}” now ({at} of {of})", { phrase, at: doing.at, of: doing.of })
        : tr("call.wake.talk", "Talk about anything, without “{phrase}” ({at} of {of})", { phrase, at: doing.at, of: TALKS }));
  const phrases = count("phrase");
  const choice = (id: string) => (
    <Select id={id} testId={id} aria-label={tr("call.wake.choose", "Phrase to say")} value={trying ? picked.phrase : phrase} disabled={trying || doing !== null || training} onChange={(e) => void choose(e.target.value as WakePhrase)}>
      {WAKE_PHRASES.map((one) => <option key={one} value={one}>{one}</option>)}
    </Select>
  );
  const choiceNote = picked && (picked.failed
    ? picked.phrase !== phrase && <Note tone="bad" testId="wake-word-switch-failed">{tr("call.wake.switchFailed", "“{phrase}” could not be loaded. The wake phrase is still “{kept}”.", { phrase: picked.phrase, kept: phrase })}</Note>
    : <Pad><Status tone="busy" live testId="wake-word-switching">{tr("call.wake.switching", "Loading “{phrase}”…", { phrase: picked.phrase })}</Status></Pad>);
  const reason = trouble ?? (version ? null : tr("call.wake.noModel", "The files of this wake phrase are missing on this ClawBox, or damaged."));
  const about = tr("call.wake.voiceAbout", "Record “{phrase}” ten times and some ordinary talk, and it answers you better and other people less. The recordings stay on this ClawBox.", { phrase });
  /** Trained or not yet, and from how many recordings. */
  const learned = samples.length > 0 && !doing && !training && status && (
    <p><Status tone={status.check ? "good" : "warn"} testId="wake-word-samples">
      {status.check
        ? tr("call.wake.trained", "Trained: {phrases} recordings of “{phrase}”, {others} of other talk.", { phrases, phrase, others: count("other") })
        : tr("call.wake.untrained", "Not trained yet: {phrases} recordings of “{phrase}”, {others} of other talk.", { phrases, phrase, others: count("other") })}
    </Status></p>
  );
  const stop = useCallback(() => abort.current?.abort(), []);
  /** In place of the buttons while it records or learns. */
  const progress = (doing || training) && (
    <Buttons>
      <Status tone="busy" live testId="wake-word-doing">{doingText}</Status>
      {!training && <Button small onClick={stop}>{tr("call.wake.stopRecording", "Stop")}</Button>}
    </Buttons>
  );
  const failure = said && <Note tone="bad" testId="wake-word-said">{tr(...said)}</Note>;
  return { status, unread, phrase, samples, phrases, others: count("other"), said, change, add, learn, stop, held, busy, sure, setSure, setStatus, again, choice, choiceNote, reason, about, learned, progress, failure };
}

/**
 * Settings → Voice → Calls: the wake phrase, in this browser, which one it is,
 * in all of the owner's, and their voice for it. The choice stands in both
 * places and is one.
 */
export default function WakeWordSettings({ insecure }: { /** No microphone on this page: the section says why. */ insecure: boolean }) {
  const tr = useTr();
  const { on, heard } = useWakePage();
  const { status, unread, phrase, samples, phrases, change, add, held, busy, sure, setSure, setStatus, again, choice, choiceNote, reason, about, learned, progress, failure } = useWakeVoice(insecure);
  const title = tr("call.wake.title", "Wake phrase");
  if (!status) {
    return unread && (
      <>
        <Row label={title} />
        <Note tone="warn" testId="wake-word-trouble" action={again}>{tr("codingAgent.loadFailed", "The settings could not be read.")}</Note>
      </>
    );
  }
  return (
    <>
      <Row
        label={title}
        help={tr("call.wake.about", "While this ClawBox desktop is open here, say “{phrase}” and a call opens by itself. Only this browser listens, and nothing it hears is sent anywhere before that.", { phrase })}
      >
        <Switch on={on} disabled={insecure} onChange={switchWakeWord} label={title} testId="wake-word-switch" />
      </Row>
      {reason && !insecure && <Note tone="warn" testId="wake-word-trouble" action={again}>{reason}</Note>}
      <Row stack label={<label htmlFor="wake-word-phrase">{tr("call.wake.choose", "Phrase to say")}</label>}>{choice("wake-word-phrase")}</Row>
      {choiceNote}
      <Row stack label={tr("call.wake.voice", "Your voice")} help={about}>{choice("wake-word-voice-phrase")}</Row>
      <Pad testId="wake-word-voice">
        {learned}
        {progress || (
          <Buttons>
            <Button small icon="mic" disabled={busy} testId="wake-word-record" onClick={() => void add("phrase")}>
              {phrases < PHRASES ? tr("call.wake.recordPhrase", "Record “{phrase}”", { phrase }) : tr("call.wake.missed", "It missed me: record once more")}
            </Button>
            <Button small icon="mic" disabled={busy} testId="wake-word-record-talk" onClick={() => void add("other")}>{tr("call.wake.recordTalk", "Record ordinary talk")}</Button>
            {heard && (
              <Button small disabled={busy} testId="wake-word-mistake" onClick={() => void change(async () => {
                // Taken or not, it is offered once: after a delete the box refuses it for good.
                try { return await addSample("other", heard.pcm, heard.voice); } finally { setWakePage({ heard: null }); }
              })}>{tr("call.wake.mistake", "The last start was a mistake")}</Button>
            )}
            {samples.length > 0 && (
              <Button small tone="bad" icon="delete" disabled={held} testId="wake-word-delete" onClick={() => {
                if (!sure) { setSure(phrase); return; }
                void change(async () => { setStatus(await sendWakeWord(phraseQuery(phrase), "DELETE")); return null; });
              }}>{sure ? tr("call.wake.deleteSure", "Delete all of them?") : tr("call.wake.delete", "Delete my recordings of “{phrase}”", { phrase })}</Button>
            )}
          </Buttons>
        )}
        {failure}
      </Pad>
    </>
  );
}
