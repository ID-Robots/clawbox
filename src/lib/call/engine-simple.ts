import { userChatLimitSentence } from "@/lib/chat-error-text";
import { isInterSessionEnvelope, isSentinel } from "@/lib/chat-sentinels";
import { readLiveReply } from "@/lib/chat-transcript-reconcile";
import { pickRecordingMimeType, recordingFileName } from "@/lib/chat-voice-input";
import { speechTextFor } from "@/lib/speech-text";
import { playableReplyFormats } from "@/lib/voice-reply-format";
import {
  CallError,
  type CallEngine,
  type CallEvent,
  type CallGateway,
  type CallStartOptions,
  type CallTurn,
  type CallTurnAnswer,
  REQUEST_FAILED,
} from "./engine";
import { hasWords } from "./silence";
import { createVad, VAD_BARGE_IN_MS, VAD_FRAME_MS, VAD_START_MS, type Vad } from "./vad";

/**
 * A call out of the parts every ClawBox already has: listen for an utterance,
 * transcribe it on the box, send it as an ordinary chat turn, speak the answer
 * sentence by sentence. A turn takes a few seconds, so the screen says it is
 * the slower kind — but it works on OpenClaw and Hermes alike, and with no
 * ChatGPT sign-in.
 *
 * Half duplex: the box cannot tell the owner's voice from its own while it
 * speaks, beyond what the browser's echo canceller does. So a tap on the crab
 * stops it, and so does a quarter of a second of clear speech.
 */

/** The longest wait for one answer. It still lands in the chat, just unspoken. */
export const SIMPLE_ANSWER_MAX_MS = 120_000;
const TRANSCRIBE_TIMEOUT_MS = 90_000;
/** Above the box's own limit for its local voice (90 s): only a request that hangs reaches it. */
export const SPEECH_TIMEOUT_MS = 120_000;
/** Sentences shorter than this are spoken together with the next: one request each would stutter. */
const MIN_SPOKEN_CHARS = 60;
/** Exchanges in a row that broke — not transcribed, not answered, not spoken — before the call gives up. */
const MAX_FAILURES = 3;
/** No first line is longer: a clip that hangs must not keep the owner unheard. */
const GREET_SOUNDS_MS = 5_000;

export interface CallRecording {
  /** The finished recording; null when nothing was caught. */
  finish(): Promise<Blob | null>;
  discard(): void;
}

/** What the engine needs from the browser, apart so a test can speak and listen without one. */
export interface SimpleCallMedia {
  /** Reads the microphone's level on every frame until the returned function is called. */
  watchLevel(mic: MediaStream, onLevel: (rms: number, at: number) => void): () => void;
  record(mic: MediaStream): CallRecording;
  /** Resolves when the clip has played to its end or `signal` aborts; rejects when it cannot play. `onBegin`: it is heard now, not only asked for. */
  play(output: HTMLAudioElement, clip: Blob, signal: AbortSignal, onLevel?: (level: number) => void, onBegin?: () => void): Promise<void>;
}

export interface SimpleCallOptions {
  sendTurn(turn: CallTurn): Promise<CallTurnAnswer>;
  /** Where an acknowledged turn's answer arrives; absent on a harness that answers directly. */
  gateway: CallGateway | null;
  /** A turn of this call has settled, one way or another. */
  onTurnSettled?: (sessionKey: string) => void;
  newId: () => string;
  media?: SimpleCallMedia;
  fetch?: typeof fetch;
}

/** The answer cut into what is said in one breath. */
export function spokenSentences(text: string): string[] {
  const parts: string[] = [];
  for (const line of text.split("\n")) {
    if (typeof Intl !== "undefined" && "Segmenter" in Intl) {
      for (const { segment } of new Intl.Segmenter(undefined, { granularity: "sentence" }).segment(line)) parts.push(segment);
    } else {
      parts.push(...(line.match(/[^.!?。！？]+[.!?。！？]*\s*/g) ?? [line]));
    }
  }
  const out: string[] = [];
  for (const part of parts.map((p) => p.trim()).filter(Boolean)) {
    const last = out[out.length - 1];
    if (last !== undefined && last.length < MIN_SPOKEN_CHARS) out[out.length - 1] = `${last} ${part}`;
    else out.push(part);
  }
  return out;
}

/** The first two sentences of an answer, without its Markdown. */
export function firstSentences(answer: string): string {
  const text = speechTextFor(answer).replace(/\s+/g, " ").trim();
  const sentences = typeof Intl !== "undefined" && "Segmenter" in Intl
    ? Array.from(new Intl.Segmenter(undefined, { granularity: "sentence" }).segment(text), ({ segment }) => segment)
    : text.match(/[^.!?。！？]+[.!?。！？]*\s*/g) ?? [text];
  return sentences.slice(0, 2).join("").trim();
}

/** `signal`, or `ms` from now, whichever is first; as long again while `goesOn`. By hand: `AbortSignal.any` is missing on phones still in use. */
export function withDeadline(signal: AbortSignal, ms: number, goesOn = () => false): { signal: AbortSignal; done: () => void } {
  const controller = new AbortController();
  const abort = () => controller.abort();
  if (signal.aborted) abort();
  signal.addEventListener("abort", abort, { once: true });
  const late = () => { if (goesOn()) timer = setTimeout(late, ms); else abort(); };
  let timer = setTimeout(late, ms);
  return { signal: controller.signal, done: () => { clearTimeout(timer); signal.removeEventListener("abort", abort); } };
}

const LEVEL_STEP_S = 0.05;

/** How loud a clip is over its length, read ahead of playing it: the output itself is never rerouted. */
async function clipLevels(clip: Blob): Promise<number[]> {
  const decoded = await new OfflineAudioContext(1, 1, 24_000).decodeAudioData(await clip.arrayBuffer());
  const samples = decoded.getChannelData(0);
  const step = Math.max(1, Math.round(decoded.sampleRate * LEVEL_STEP_S));
  const levels: number[] = [];
  for (let from = 0; from < samples.length; from += step) {
    let sum = 0;
    const to = Math.min(samples.length, from + step);
    for (let i = from; i < to; i++) sum += samples[i] * samples[i];
    levels.push(Math.sqrt(sum / (to - from)));
  }
  return levels;
}

export const browserCallMedia: SimpleCallMedia = {
  watchLevel(mic, onLevel) {
    const Context = window.AudioContext ?? (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
    const context = new Context();
    // Suspended until the page has been touched; a call only starts from a press.
    if (context.state === "suspended") void context.resume().catch(() => {});
    const source = context.createMediaStreamSource(mic);
    const analyser = context.createAnalyser();
    analyser.fftSize = 1024;
    source.connect(analyser);
    const samples = new Float32Array(analyser.fftSize);
    const timer = setInterval(() => {
      analyser.getFloatTimeDomainData(samples);
      let sum = 0;
      for (const sample of samples) sum += sample * sample;
      onLevel(Math.sqrt(sum / samples.length), performance.now());
    }, VAD_FRAME_MS);
    return () => {
      clearInterval(timer);
      source.disconnect();
      void context.close().catch(() => {});
    };
  },
  record(mic) {
    const mimeType = pickRecordingMimeType();
    const recorder = new MediaRecorder(mic, mimeType ? { mimeType } : undefined);
    const chunks: Blob[] = [];
    recorder.ondataavailable = (event) => { if (event.data.size > 0) chunks.push(event.data); };
    const stopped = new Promise<void>((resolve) => { recorder.onstop = () => resolve(); recorder.onerror = () => resolve(); });
    recorder.start();
    const stop = () => { if (recorder.state !== "inactive") { try { recorder.stop(); } catch { /* the microphone went first */ } } };
    return {
      async finish() {
        stop();
        await stopped;
        return chunks.length ? new Blob(chunks, { type: recorder.mimeType || mimeType || "audio/webm" }) : null;
      },
      discard() { recorder.ondataavailable = null; stop(); },
    };
  },
  play(output, clip, signal, onLevel, onBegin) {
    return new Promise<void>((resolve, reject) => {
      if (signal.aborted) { resolve(); return; }
      const url = URL.createObjectURL(clip);
      let meter: ReturnType<typeof setInterval> | undefined;
      let over = false;
      if (onLevel) {
        void clipLevels(clip).then((levels) => {
          if (!over) meter = setInterval(() => onLevel(levels[Math.floor(output.currentTime / LEVEL_STEP_S)] ?? 0), LEVEL_STEP_S * 1000);
        }).catch(() => { /* the crab keeps still; the voice does not need this */ });
      }
      const settle = (done: () => void) => {
        over = true;
        clearInterval(meter);
        onLevel?.(0);
        signal.removeEventListener("abort", onAbort);
        output.onended = null;
        output.onerror = null;
        output.pause();
        output.removeAttribute("src");
        URL.revokeObjectURL(url);
        done();
      };
      const onAbort = () => settle(resolve);
      signal.addEventListener("abort", onAbort, { once: true });
      output.onended = () => settle(resolve);
      output.onerror = () => settle(() => reject(new Error("The spoken answer could not be played.")));
      output.src = url;
      Promise.resolve(output.play()).then(() => { if (!over) onBegin?.(); }).catch((err) => { if (!signal.aborted) settle(() => reject(err)); });
    });
  },
};

/** The answer to a turn the gateway only acknowledged, off the call's own conversation. */
function answerOverGateway(gateway: CallGateway | null, sessionKey: string, runId: string, signal: AbortSignal) {
  let off: (() => void) | undefined;
  const answer = new Promise<string>((resolve) => {
    // The gateway names a turn's run after the key it was sent with, and every
    // turn of a call has one (`ownRun`). Another run's answer is to a message
    // typed during the call, or to a question the owner talked over.
    let atEnd = "";
    off = gateway?.onEvent((name, payload) => {
      if (payload.sessionKey !== sessionKey || payload.runId !== runId) return;
      // A run that had to wait for another says its answer as it ends (the
      // first 4096 characters), and its `final` comes without one.
      if (name === "agent") {
        const { terminalReply } = (payload.data ?? {}) as { terminalReply?: { text?: unknown } };
        if (typeof terminalReply?.text === "string") atEnd = terminalReply.text;
      }
      if (name !== "chat") return;
      if (payload.state === "final") {
        const message = payload.message ?? { role: "assistant", content: atEnd };
        const reply = readLiveReply(message);
        resolve(isInterSessionEnvelope(reply.raw, message) ? "" : reply.text);
      } else if (payload.state === "error" || payload.state === "aborted") resolve("");
    });
    // On a harness that answers directly nothing arrives here later: a turn it only acknowledges is over.
    if (!gateway || signal.aborted) resolve("");
    signal.addEventListener("abort", () => resolve(""), { once: true });
  });
  return { answer, off: () => off?.() };
}

/** One turn of a call in its own conversation, and the assistant's answer to it; "" when there is none in time. A paused call has time. */
export async function askAssistant(
  options: Pick<SimpleCallOptions, "sendTurn" | "gateway" | "onTurnSettled" | "newId">,
  sessionKey: string,
  text: string,
  signal: AbortSignal,
  maxMs = SIMPLE_ANSWER_MAX_MS,
  isPaused = () => false,
): Promise<string> {
  const idempotencyKey = options.newId();
  const limit = withDeadline(signal, maxMs, isPaused);
  const patience = limit.signal;
  // Subscribed before the send: a short answer can beat its own receipt.
  const pending = answerOverGateway(options.gateway, sessionKey, idempotencyKey, patience);
  try {
    // Only the wait is cut short by an interruption, never the turn: what the
    // owner asked is answered in the chat either way.
    const sent = options.sendTurn({ text, idempotencyKey, sessionKey });
    void sent
      .then((answer) => (answer.acknowledged ? pending.answer : undefined))
      .catch(() => {})
      .then(() => options.onTurnSettled?.(sessionKey));
    const gaveUp = new Promise<null>((resolve) => {
      if (patience.aborted) resolve(null);
      patience.addEventListener("abort", () => resolve(null), { once: true });
    });
    const answer = await Promise.race([sent, gaveUp]);
    if (!answer) return "";
    return answer.acknowledged ? await pending.answer : answer.text;
  } finally {
    limit.done();
    pending.off();
  }
}

export function createSimpleCallEngine(options: SimpleCallOptions): CallEngine {
  const doFetch = options.fetch ?? ((...args: Parameters<typeof fetch>) => fetch(...args));
  const media = options.media ?? browserCallMedia;

  let call: CallStartOptions | null = null;
  let stopped = false;
  let muted = false;
  let offLevel: (() => void) | null = null;
  let recording: CallRecording | null = null;
  let failures = 0;
  let loudness = 0;
  const vad: Vad = createVad();

  /**
   * `listening` hears the owner; `speaking` too, for an interruption; from the
   * end of an utterance to its answer nobody is listened to (`busy`).
   */
  let ears: "listening" | "speaking" | "busy" = "listening";
  /** The utterance being worked on, or the answer being spoken: aborted by an interruption. */
  let exchange: AbortController | null = null;
  /** The one of an utterance whose answer the assistant still owes. */
  let asked: AbortController | null = null;
  let paused = false;
  /** The owner has asked for the end or a pause: an answer that comes now is the shell's too. */
  let deaf = false;
  /** What came of the work of a pause, to be said while nobody speaks. */
  const untold: { text: string; shown: boolean }[] = [];
  /** The one of them that is being made into sound, until the first of it is heard. */
  let unheard: { text: string; shown: boolean } | null = null;
  /** An answer that is on the screen already, until the first of it is heard. */
  let owing: string | null = null;
  /** The first line (`CallStartOptions.greeting`) until it is said, or the owner has said something first. */
  let greeting: { words: string; clip: Blob | null; signal: AbortController } | null = null;
  /** It is being played. The browser has not learnt yet to take the first sound of a call out of the microphone: nothing heard meanwhile counts. */
  let greets = false;

  const emit = (event: CallEvent) => { if (!stopped) call?.on(event); };

  /** On the screen as its sound begins, or when there will be none. */
  const showUnheard = () => {
    if (unheard === null) return;
    const { text, shown } = unheard;
    unheard = null;
    // One that was on the screen before the pause is not written down twice.
    if (!shown) emit({ t: "transcript", role: "assistant", text: firstSentences(text), final: true });
  };

  const begun = () => { owing = null; showUnheard(); };

  const dropRecording = () => { recording?.discard(); recording = null; };

  const listen = () => {
    if (stopped) return;
    ears = "listening";
    begun();
    vad.setStartMs(VAD_START_MS);
    emit({ t: "state", s: "listening" });
    sayUntold();
  };

  /** Stop what is being said (or thought about) and hear the owner again. */
  const cutShort = () => {
    exchange?.abort();
    exchange = null;
    listen();
  };

  const transcribe = async (clip: Blob, signal: AbortSignal): Promise<string> => {
    const form = new FormData();
    form.append("file", clip, recordingFileName(clip.type));
    const limit = withDeadline(signal, TRANSCRIBE_TIMEOUT_MS);
    try {
      const res = await doFetch("/setup-api/chat/transcribe", { method: "POST", body: form, signal: limit.signal });
      if (!res.ok) throw new Error(`transcribe ${res.status}`);
      const payload = (await res.json().catch(() => null)) as { text?: unknown } | null;
      return typeof payload?.text === "string" ? payload.text.trim() : "";
    } finally {
      limit.done();
    }
  };

  const dropGreeting = () => { greeting?.signal.abort(); greeting = null; };

  /** The owner is listened to while the first line is made into sound: a box whose voice sleeps needs a while for it. */
  const greet = async (words: string) => {
    const mine = greeting = { words, clip: null as Blob | null, signal: new AbortController() };
    mine.clip = await fetchSpeech(words, mine.signal.signal).catch(() => null);
    if (greeting !== mine) return;
    // No voice for it: the owner has the first word after all.
    if (!mine.clip) { greeting = null; emit({ t: "greeting", spoken: false }); }
    sayUntold();
  };

  const sayGreeting = async ({ words, clip, signal: mine }: NonNullable<typeof greeting>) => {
    greeting = null;
    exchange = mine;
    emit({ t: "transcript", role: "assistant", text: words, final: true });
    greets = true;
    const longest = setTimeout(() => { greets = false; }, GREET_SOUNDS_MS);
    try {
      await play(clip!, mine.signal);
    } catch { /* not heard, but on the screen */ }
    clearTimeout(longest);
    greets = false;
    if (exchange !== mine) return;
    exchange = null;
    if (!mine.signal.aborted) listen();
  };

  const fetchSpeech = async (text: string, signal: AbortSignal): Promise<Blob | null> => {
    const limit = withDeadline(signal, SPEECH_TIMEOUT_MS);
    try {
      const res = await doFetch("/setup-api/tts/speak", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ text, formats: playableReplyFormats(), purpose: "call" }),
        signal: limit.signal,
      });
      return res.ok ? await res.blob() : null;
    } finally {
      limit.done();
    }
  };

  /** The owner may talk over it, but not over the first line. */
  const play = async (clip: Blob, signal: AbortSignal): Promise<void> => {
    if (ears !== "speaking") {
      ears = "speaking";
      vad.reset();
      vad.setStartMs(VAD_BARGE_IN_MS);
      emit({ t: "state", s: "speaking" });
    }
    await media.play(call!.output, clip, signal, (level) => { loudness = level; }, begun);
  };

  /** Sentence by sentence, the next one fetched while this one plays. */
  const speak = async (text: string, signal: AbortSignal): Promise<void> => {
    if (!call) return;
    const sentences = spokenSentences(text);
    let next = sentences.length ? fetchSpeech(sentences[0], signal) : null;
    for (let i = 0; next; i++) {
      const clip = await next;
      if (signal.aborted) return;
      next = i + 1 < sentences.length ? fetchSpeech(sentences[i + 1], signal) : null;
      // Awaited a sentence later: a refusal meanwhile must not go unhandled.
      next?.catch(() => {});
      if (!clip) throw new Error("speak");
      await play(clip, signal);
      if (signal.aborted) return;
      begun();
    }
  };

  const answerUtterance = async (utterance: CallRecording) => {
    ears = "busy";
    const mine = new AbortController();
    exchange = mine;
    const { signal } = mine;
    let broke = false;
    try {
      const clip = await utterance.finish();
      if (signal.aborted) return;
      const said = clip ? await transcribe(clip, signal) : "";
      if (signal.aborted) return;
      // A noise that was written down ("[Music]") is no question either.
      if (hasWords(said)) {
        dropGreeting();
        emit({ t: "transcript", role: "user", text: said, final: true });
        // Those words ended the call (`goodbye`, below): they are no question for the assistant.
        if (signal.aborted) return;
        emit({ t: "state", s: "working" });
        asked = mine;
        const answer = call ? await askAssistant(options, call.sessionKey, said, signal, undefined, () => paused).finally(() => { asked = null; }) : "";
        if (paused || deaf) call?.onLateAnswer?.(isSentinel(answer) ? "" : answer);
        // Not into a last word either (`goodbye`).
        if (signal.aborted || exchange !== mine) return;
        if (answer.trim() && !isSentinel(answer)) {
          emit({ t: "transcript", role: "assistant", text: answer.trim(), final: true });
          owing = answer.trim();
          await speak(speechTextFor(answer), signal);
        }
      }
      failures = 0;
    } catch (err) {
      broke = true;
      // Not what a pause itself cut short; and the shell has the sentence of a chat limit.
      if ((paused || deaf) && !signal.aborted) call?.onLateAnswer?.(userChatLimitSentence(err instanceof Error ? err.message : "") ? "" : REQUEST_FAILED);
      // One that broke is a sentence to say again; the line itself holds.
      if (!signal.aborted && ++failures >= MAX_FAILURES) {
        emit({ t: "error", code: "network", detail: err instanceof Error ? err.message : undefined });
      }
    } finally {
      if (exchange === mine) {
        exchange = null;
        if (!signal.aborted) {
          // Spoken to its end, the owner may have begun a moment before it: that recording goes on.
          if (broke) { vad.reset(); dropRecording(); }
          listen();
        }
      }
    }
  };

  /** One answer at a time, in its first two sentences: the whole of it is in the chat. Not while the owner has begun to speak. */
  const sayUntold = () => {
    if (stopped || ears !== "listening" || recording) return;
    // The first line comes first.
    if (greeting) { if (greeting.clip) void sayGreeting(greeting); return; }
    if (!untold.length) return;
    unheard = untold.shift()!;
    void sayOpening(firstSentences(unheard.text));
  };

  /** The assistant's own first words, when it was the one that rang, or an answer it still had to tell. The owner may talk over them. */
  const sayOpening = async (words: string) => {
    ears = "busy";
    const mine = new AbortController();
    exchange = mine;
    if (unheard === null) emit({ t: "transcript", role: "assistant", text: words, final: true });
    emit({ t: "state", s: "working" });
    try {
      await speak(speechTextFor(words), mine.signal);
    } catch { /* not heard, but on the screen: the owner speaks first after all */ }
    if (exchange !== mine) return;
    exchange = null;
    if (!mine.signal.aborted) listen();
  };

  const onLevel = (rms: number, at: number) => {
    if (stopped || muted || greets || ears === "busy" || !call) return;
    const heard = vad.push(rms, at);
    if (!heard) return;
    switch (heard.t) {
      case "onset":
        dropRecording();
        recording = media.record(call.mic);
        return;
      case "start":
        // Talking over the assistant: it stops at once, and this utterance is
        // already being recorded.
        if (ears === "speaking") cutShort();
        return;
      case "cancel":
        dropRecording();
        sayUntold();
        return;
      case "end": {
        const utterance = recording;
        recording = null;
        if (utterance) void answerUtterance(utterance);
        return;
      }
    }
  };

  return {
    id: "simple",
    fullDuplex: false,
    async start(startOptions) {
      call = startOptions;
      if (startOptions.signal.aborted) throw new DOMException("The call was ended.", "AbortError");
      // The box's voice sleeps when unused and takes a quarter of a minute to
      // wake: long enough to be ready by the first answer. Refused on a box
      // that speaks through the cloud, which has nothing to wake.
      void doFetch("/setup-api/tts/warm", { method: "POST" }).catch(() => {});
      try {
        offLevel = media.watchLevel(startOptions.mic, onLevel);
      } catch (err) {
        throw new CallError("mic_lost", err instanceof Error ? err.message : undefined);
      }
      listen();
      emit({ t: "greeting", spoken: Boolean(startOptions.opening || startOptions.greeting) });
      if (startOptions.opening) void sayOpening(startOptions.opening);
      else if (startOptions.greeting) void greet(startOptions.greeting);
    },
    setMuted(on) {
      muted = on;
      // Nothing said before or during a mute may be sent once it is over.
      vad.reset();
      // They had begun to speak: the first line is not owed any more.
      if (recording) dropGreeting();
      dropRecording();
    },
    interrupt() {
      if (stopped || ears === "listening") return;
      vad.reset();
      dropRecording();
      cutShort();
    },
    outputLevel: () => loudness,
    awaited: () => asked !== null || (!stopped && (owing !== null || unheard !== null)),
    hearing: () => recording !== null || ears === "busy",
    async goodbye(words) {
      if (stopped || !call) return;
      deaf = true;
      dropGreeting();
      // As an interruption: what was asked for goes on in the chat, and nobody hears it now.
      if (exchange !== asked) exchange?.abort();
      const mine = new AbortController();
      exchange = mine;
      ears = "busy";
      const clip = await fetchSpeech(words, mine.signal);
      if (!clip || mine.signal.aborted) return;
      emit({ t: "transcript", role: "assistant", text: words, final: true });
      emit({ t: "state", s: "speaking" });
      await media.play(call.output, clip, mine.signal, (level) => { loudness = level; });
    },
    tell(text, shown = false) {
      untold.push({ text, shown });
      sayUntold();
    },
    async stop(reason) {
      if (stopped) return;
      stopped = true;
      dropGreeting();
      offLevel?.();
      offLevel = null;
      dropRecording();
      const owed = asked;
      if (reason === "paused" && owed) {
        paused = true;
        call?.signal.addEventListener("abort", () => owed.abort(), { once: true });
      } else owed?.abort();
      // Not said yet: the shell keeps them until the call goes on again.
      if (reason === "paused") for (const answer of [owing === null ? null : { text: owing, shown: true }, unheard, ...untold.splice(0)]) if (answer) call?.onLateAnswer?.(answer.text, undefined, answer.shown);
      if (exchange !== owed) exchange?.abort();
      exchange = null;
    },
  };
}
