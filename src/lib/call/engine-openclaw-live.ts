import {
  CALL_LIVE_MODEL,
  CALL_LIVE_PROVIDER,
  CALL_OFFER_PATH,
  CallError,
  type CallEngine,
  type CallErrorCode,
  type CallEvent,
  type CallGateway,
  type CallStartOptions,
  type CallVoice,
  screenNote,
  toldAfterPause,
  REQUEST_FAILED,
} from "./engine";
import { userChatLimitSentence } from "@/lib/chat-error-text";
import { isSentinel } from "@/lib/chat-sentinels";
import { readLiveReply } from "@/lib/chat-transcript-reconcile";
import { speechTextFor } from "@/lib/speech-text";
import { hasWords } from "./silence";
import { createHearing } from "./vad";

/**
 * GPT-Live through OpenClaw Talk: the gateway opens the session on the owner's
 * ChatGPT sign-in and hands the page a one-use secret, the sound then runs
 * between the browser and the provider over WebRTC.
 *
 * Interruptions and work are the provider's: it hears the owner talk over it,
 * and it hands tasks to the agent by itself. There is no barge-in and no tool
 * loop here, on purpose — a second one would fight the first.
 *
 * The PAGE holds the control channel (`oai-events`) and files every finished
 * sentence with `talk.client.transcript`. Not `gateway-control-v1`: there
 * OpenClaw 2026.12.6 closes the whole call when it steers a task whose agent is
 * still starting ("The active Talk consult backend is no longer current"), 3 of
 * 5 real calls that asked for work on the box. The assistant's first line goes
 * to the voice from here too, as what was finished during a pause does.
 */

/** The assistant is speaking while its sound is above this; read every 50 ms. */
export const LIVE_SPEAKING_LEVEL = 0.01;
export const LIVE_LEVEL_POLL_MS = 50;
/** Quiet for this long is the end of what it said, not a breath. */
export const LIVE_SPEAKING_HOLD_MS = 400;
/** Asked to end the call, the voice answers by itself; it has this long to begin. */
export const LIVE_GOODBYE_LEAD_MS = 1_200;
/** The owner may be speaking already as the line opens: so long it takes to hear that. */
const GREET_AFTER_MS = 700;
/** Readings slower than this can show the owner and the voice at once: who was first is not known, and the microphone stays on. */
const GREET_SLOW_MS = 1_000;
/** Somebody makes a noise all the time, or the browser never says: the owner has the first word. */
const GREET_GIVES_UP_MS = 10_000;
/** Only now and then is a noise this long no voice. */
const GREET_OWNER_MS = 300;
/** The voice begins 1.2 to 1.6 s after it was given something to say. */
const GREET_BEGINS_MS = 4_000;
/** No first line is longer. */
const GREET_SOUNDS_MS = 5_000;
/** A provider error does not end a session; one this close to the end explains it. */
const ERROR_EXPLAINS_MS = 5_000;
/** How long the goodbye waits for transcript lines still on their way. */
const PENDING_WRITES_MS = 5_000;
/** The runs the gateway starts for what is asked in a live call. */
const CALL_RUN = "talk-realtime-consult-";
/** One for the last words before a pause begins this long after it, at most. Later ones are another session's. */
const LAST_RUN_MS = 3_000;
/** A result for the voice goes out as the gateway sends its own (2026.12.22): in pieces of so many bytes, and not without end. */
const CONTEXT_BYTES = 500;
const TOLD_CHARS = 1_500;

export interface OpenclawLiveOptions {
  gateway: CallGateway;
  voice: CallVoice;
  /** Test seams. */
  createPeer?: () => RTCPeerConnection;
  fetch?: typeof fetch;
}

const record = (value: unknown): Record<string, unknown> =>
  value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
const words = (value: unknown): string => (typeof value === "string" ? value.trim() : "");

/** What a refusal of the gateway, or of the provider behind it, means to the owner. */
export function liveErrorCode(message: string, status?: number): CallErrorCode {
  if (userChatLimitSentence(message)) return "chat_limit";
  if (/requires? chatgpt sign-in|chatgpt sign-in (?:is )?required/i.test(message)) return "chatgpt_required";
  // This box's own offer route: the owner has chosen against live calls.
  if (/"(engine_off|cloud_ai_locked)"/.test(message)) return "no_engine";
  if (/too many/i.test(message) || status === 429) return "busy";
  if (/authentication|unauthori[sz]ed|forbidden/i.test(message) || status === 401 || status === 403) return "auth_failed";
  return "network";
}

/** The goodbye of a voice whose words the page cannot choose: only waited for, to their end. */
export function voiceFinished(speaking: () => boolean, stopped: () => boolean): Promise<void> {
  return new Promise((resolve) => {
    const since = Date.now();
    let spoke = false;
    const timer = setInterval(() => {
      if (speaking() && !stopped()) { spoke = true; return; }
      if (!stopped() && !spoke && Date.now() - since < LIVE_GOODBYE_LEAD_MS) return;
      clearInterval(timer);
      resolve();
    }, LIVE_LEVEL_POLL_MS);
  });
}

/** What the first line of a live call needs to know of it. */
export interface LiveLine {
  mic: MediaStream;
  /** Reads both levels as they are now; false when the browser cannot say. */
  measure: () => Promise<boolean>;
  /** Somebody is heard by the microphone. */
  heard: () => boolean;
  /** The voice sounds. */
  speaking: () => boolean;
  /** Words have arrived: the owner's, or anybody's. */
  said: (by: "owner" | "anybody") => boolean;
  /** The call is over or paused, or the owner has asked for that. */
  ending: () => boolean;
  muted: () => boolean;
  /** To be said aloud. */
  say: (told: string) => void;
  /** The owner begins when the line has gone out and the voice has not begun. */
  ownerFirst?: () => void;
  /** Nobody can tell whether the owner speaks. */
  giveUp: () => void;
}

const sleep = (ms: number) => new Promise<void>((resolve) => { setTimeout(resolve, ms); });

/** The first line of a live call, once. Whoever has said something by then was quicker, and a noise is waited for until it is clear that nobody did. */
export async function sayFirst(line: string, { mic, measure, heard, speaking, said, ending, muted, say, ownerFirst, giveUp }: LiveLine): Promise<void> {
  const from = Date.now();
  const left = () => GREET_GIVES_UP_MS - (Date.now() - from);
  const over = () => ending() || said("anybody");
  let took = 0;
  // Measured once more at the very end, however long it takes: the last reading is as old as the browser is slow, and the owner may have begun since.
  const quiet = async () => {
    const asked = Date.now();
    const silent = !heard() && await Promise.race([measure(), sleep(left()).then(() => false)]) && !heard();
    took = Date.now() - asked;
    return silent;
  };
  do {
    await sleep(LIVE_LEVEL_POLL_MS);
    if (over()) return;
    if (left() <= 0) { giveUp(); return; }
  } while (Date.now() - from < GREET_AFTER_MS || !await quiet());
  if (over()) return;
  // As something to say aloud: OpenAI's own wording for this, an instruction, is refused on the page's side of the line (`event_not_allowed`).
  say(`You speak first in this call. Say this to the user now, word for word and nothing else: ${JSON.stringify(line)}`);
  const wait = async (done: () => boolean, ms: number) => {
    for (const since = Date.now(); !ending() && !done() && Date.now() - since < ms;) await sleep(LIVE_LEVEL_POLL_MS);
  };
  /** Since when the owner is heard, 0 for nobody. The level is not looked at once the voice sounds: the microphone hears that as well. */
  let owner = 0;
  await wait(() => {
    if (!speaking()) owner = heard() || said("owner") ? owner || Date.now() : 0;
    return speaking() || (owner > 0 && Date.now() - owner >= GREET_OWNER_MS);
  }, GREET_BEGINS_MS);
  if (owner && !speaking()) ownerFirst?.();
  // The first sound of a call: the browser has not learnt yet to take it out of the microphone, and the voice
  // answered to its own "Hi". As long as it sounds the provider is sent silence, unless the owner is in between.
  const open = owner || said("owner") || took > GREET_SLOW_MS ? [] : mic.getAudioTracks().filter((track) => track.enabled);
  for (const track of open) track.enabled = false;
  await wait(() => !speaking(), GREET_SOUNDS_MS);
  if (!muted()) for (const track of open) track.enabled = true;
}

/** Our own words for a line that was lost or not there yet, and a 5xx of this box. */
const PASSING = /^(?:timeout|peer|gateway|no gateway|session\.closed|offer 5\d\d)$/;
/**
 * What it says without its `retryable` flag. On its way down or up (measured on
 * 2026.12.6): "session closed" to a call as it stops, and "not configured" for
 * a few seconds after its start, before it has read the sign-in.
 */
const PASSING_SAID = /not connected|disconnected|session closed|request timeout|provider "openai" is not configured/i;
/** A failure that may be over in a moment. Whatever else the gateway or the provider said no to (a sign-in, a limit) is final. */
export function liveMayRecover({ code, detail }: { code: CallErrorCode; detail?: string }): boolean {
  return code === "network" && (!detail || PASSING.test(detail) || PASSING_SAID.test(detail));
}

/** Never through the middle of a character. */
export function inPieces(text: string, bytes = CONTEXT_BYTES): string[] {
  const pieces = [""];
  let size = 0;
  for (const char of text) {
    const more = new TextEncoder().encode(char).length;
    if (size + more > bytes) { pieces.push(""); size = 0; }
    pieces[pieces.length - 1] += char;
    size += more;
  }
  return pieces.filter((piece) => piece.trim());
}

export function createOpenclawLiveEngine(options: OpenclawLiveOptions): CallEngine {
  const doFetch = options.fetch ?? ((...args: Parameters<typeof fetch>) => fetch(...args));
  const createPeer = options.createPeer ?? (() => new RTCPeerConnection());
  const { gateway } = options;

  let call: CallStartOptions | null = null;
  let stopped = false;
  let stopping: Promise<void> | null = null;
  let voiceSessionId: string | null = null;
  let peer: RTCPeerConnection | null = null;
  let channel: RTCDataChannel | null = null;
  let offEvents: (() => void) | null = null;
  let levelTimer: ReturnType<typeof setInterval> | null = null;
  let entry = 0;
  let writes: Promise<void> = Promise.resolve();
  let providerError: { error: CallError; at: number } | null = null;
  /** Gives up on a line that is still opening. */
  let refuseLine: ((error: CallError) => void) | null = null;
  /** The gateway's event and the dropped channel both say it: the first one counts. */
  let closed = false;
  /** The owner has asked for the end or a pause: what they say from then on is not filed. */
  let deaf = false;
  /** Since when the answers are the shell's, until the call goes on. */
  let pausedAt: number | null = null;
  /** The call's runs that have not answered yet. */
  const running = new Set<string>();
  /** Those of them still at work: one that has ended may never say its words. */
  const atWork = new Set<string>();

  // What the crab shows. `working` is remembered under `speaking`: "let me
  // look" is said while the work it announces has only begun.
  let live = false;
  let working = false;
  let speaking = false;
  let muted = false;
  /** Who has said something so far. */
  const said = { owner: false, anybody: false };
  /** The first line is said, or there is none. */
  let greeted: Promise<void> = Promise.resolve();
  /** Both levels as they are now; false when the browser cannot say. */
  let measure: () => Promise<boolean> = async () => false;
  let loudness = 0;
  const microphone = createHearing();
  /** The voice has handed something over whose run has not begun yet. */
  let delegated = false;
  let shown: "listening" | "speaking" | "working" | null = null;

  const emit = (event: CallEvent) => { if (!stopped) call?.on(event); };
  const show = () => {
    if (!live) return;
    const next = speaking ? "speaking" : working ? "working" : "listening";
    if (next === shown) return;
    shown = next;
    emit({ t: "state", s: next });
  };
  const setWorking = (on: boolean) => { working = on; if (!on) delegated = false; show(); };
  const fail = (code: CallErrorCode, detail?: string) => emit({ t: "error", code, ...(detail ? { detail } : {}) });

  const closedByProvider = () => {
    if (closed) return;
    closed = true;
    const said = providerError && Date.now() - providerError.at < ERROR_EXPLAINS_MS ? providerError.error : null;
    const cause = said ?? (live ? null : new CallError("network", "session.closed"));
    if (cause) {
      // The shell is told now: `open` may still be waiting for the offer's answer, with the microphone on.
      refuseLine?.(cause);
      fail(cause.code, cause.detail);
    } else emit({ t: "closed" });
  };

  /** Told to the voice as the gateway tells it things: to be said (`speakable`), or only to be known. */
  const append = (to: "speakable" | "commentary", said: string) => {
    try {
      for (const text of inPieces(said)) {
        channel?.send(JSON.stringify({ type: "session.context.append", channel: to, content: [{ type: "input_text", text }] }));
      }
    } catch { /* the line has just gone: its own event says so */ }
  };

  /** The gateway hears nothing of this call unless the page files it. */
  const file = (role: "user" | "assistant", text: string, timestamp: number, onFail = () => fail("network", "transcript")) => {
    if (!call) return;
    const params = {
      sessionKey: call.sessionKey,
      voiceSessionId,
      entryId: `e${++entry}`,
      role,
      text,
      timestamp,
    };
    writes = writes.then(async () => {
      try {
        await gateway.request("talk.client.transcript", params);
      } catch (err) {
        const message = err instanceof Error ? err.message : "";
        if (liveErrorCode(message) === "chat_limit") fail("chat_limit", message);
        else onFail();
      }
    });
  };

  const onChannelMessage = (raw: unknown) => {
    let event: Record<string, unknown>;
    try { event = record(JSON.parse(String(raw))); } catch { return; }
    const heard = (by: unknown, text: unknown) => {
      if (typeof text !== "string" || !hasWords(text, false)) return;
      said.anybody = true;
      if (by === "user") said.owner = true;
    };
    switch (event.type) {
      case "input_transcript.added":
        heard("user", record(event.item).text);
        return;
      // As it speaks, a word or two at a time. `turn.done` has the whole of it, and after an interruption only what was said.
      case "output_transcript.added": {
        const { text } = record(event.item);
        const startMs = event.start_ms;
        heard("assistant", text);
        if (typeof text === "string" && text) emit({ t: "transcript", role: "assistant", text, final: false, ...(typeof startMs === "number" ? { startMs } : {}) });
        return;
      }
      case "turn.done": {
        const turn = record(event.turn);
        const text = words(turn.transcript);
        heard(turn.role, text);
        if ((turn.role !== "user" && turn.role !== "assistant") || ((!text || deaf) && turn.role === "user")) return;
        const at = Date.now();
        emit({ t: "transcript", role: turn.role, text, final: true, at });
        if (text) file(turn.role, text, at);
        return;
      }
      case "delegation.created":
        delegated = true;
        setWorking(true);
        return;
      case "delegation.context.appended":
        setWorking(false);
        return;
      case "session.usage.updated": {
        const ms = record(event.usage).audio_duration_ms;
        if (typeof ms === "number" && Number.isFinite(ms)) emit({ t: "usage", seconds: Math.round(ms / 1000) });
        return;
      }
      case "session.closed":
        closedByProvider();
        return;
      default:
        return;
    }
  };

  /** The gateway tells a run's answer to the session that asked for it. Once that is closing for a pause, the shell keeps it. */
  const watchRun = (name: string, payload: Record<string, unknown>) => {
    const { runId, state } = payload;
    if (typeof runId !== "string" || !runId.startsWith(CALL_RUN)) return;
    const settle = (said: string) => { if (running.delete(runId) && (deaf || pausedAt !== null)) call?.onLateAnswer?.(isSentinel(said) ? "" : said, runId); };
    if (name === "chat") {
      // Any other is a part of the answer: the owner still waits for the rest.
      if (state === "final" || state === "error" || state === "aborted") atWork.delete(runId);
      if (state === "final") settle(payload.message ? readLiveReply(payload.message).text : "");
      else if (state === "error") settle(REQUEST_FAILED);
      else if (state === "aborted") settle("");
    } else if (name === "agent") {
      const { phase, terminalReply } = record(payload.data);
      const atEnd = words(record(terminalReply).text);
      // One that ends without its words has them in its `final`.
      if (payload.stream === "lifecycle" && (phase === "end" || phase === "error")) { atWork.delete(runId); if (atEnd) settle(atEnd); }
      else if (pausedAt === null || Date.now() - pausedAt < LAST_RUN_MS) { running.add(runId); atWork.add(runId); }
    }
  };

  const onGatewayEvent = (name: string, payload: Record<string, unknown>) => {
    if (!call || (stopped && pausedAt === null)) return;
    if (name === "talk.event") {
      // By the call's own id, which the gateway made for this call in this conversation alone.
      if (!voiceSessionId || payload.voiceSessionId !== voiceSessionId) return;
      const talk = record(payload.talkEvent);
      const body = record(talk.payload);
      switch (talk.type) {
        case "session.error": {
          const message = words(body.message);
          providerError = { error: new CallError(liveErrorCode(message), message || undefined), at: Date.now() };
          return;
        }
        case "session.closed": closedByProvider(); return;
        default: return;
      }
    }
    // The socket carries every conversation on the box: only this call's.
    if (payload.sessionKey !== call.sessionKey) return;
    watchRun(name, payload);
    if (name === "agent") {
      if (payload.stream === "tool") setWorking(true);
      if (payload.stream === "lifecycle") {
        const phase = record(payload.data).phase;
        if (phase === "start") setWorking(true);
        else if (phase === "end" || phase === "error") setWorking(false);
      }
      return;
    }
    if (name === "chat" && (payload.state === "final" || payload.state === "error" || payload.state === "aborted")) setWorking(false);
  };

  const watchLevel = (pc: RTCPeerConnection) => {
    let quietSince: number | null = null;
    let reading = false;
    measure = () => pc.getStats().then((stats) => {
      if (peer !== pc) return false;
      let level = 0;
      const now = Date.now();
      stats.forEach((entry: { type?: string; kind?: string; audioLevel?: number }) => {
        if (entry.type === "inbound-rtp" && entry.kind === "audio") level = Math.max(level, entry.audioLevel ?? 0);
        if (entry.type === "media-source" && entry.kind === "audio") microphone.push(entry.audioLevel ?? 0, now);
      });
      loudness = level;
      if (level > LIVE_SPEAKING_LEVEL) {
        quietSince = null;
        speaking = true;
      } else if (speaking) {
        quietSince ??= now;
        if (now - quietSince >= LIVE_SPEAKING_HOLD_MS) { speaking = false; quietSince = null; }
      }
      show();
      return true;
    }).catch(() => false /* a peer that is closing has no stats */);
    levelTimer = setInterval(() => {
      if (reading) return;
      reading = true;
      void measure().finally(() => { reading = false; });
    }, LIVE_LEVEL_POLL_MS);
  };

  /** Everything this engine opened, let go of at once. */
  const releaseLine = () => {
    if (levelTimer) clearInterval(levelTimer);
    levelTimer = null;
    const dc = channel;
    const pc = peer;
    channel = null;
    peer = null;
    if (dc) { dc.onopen = null; dc.onmessage = null; dc.onclose = null; try { dc.close(); } catch { /* already closed */ } }
    if (pc) {
      pc.ontrack = null;
      pc.onconnectionstatechange = null;
      try { pc.close(); } catch { /* already closed */ }
    }
  };

  const closeSession = async (id: string | null) => {
    if (!id || !call) return;
    try {
      await gateway.request("talk.client.close", { sessionKey: call.sessionKey, voiceSessionId: id });
    } catch { /* the gateway lets go of a session by itself when the socket goes */ }
  };

  const assertRunning = () => {
    if (stopped || call?.signal.aborted) throw new DOMException("The call was ended.", "AbortError");
  };

  const open = async (): Promise<void> => {
    if (!call) return;
    const { sessionKey, mic, output, signal } = call;
    let created: Record<string, unknown>;
    try {
      created = record(await gateway.request("talk.client.create", {
        sessionKey,
        provider: CALL_LIVE_PROVIDER,
        model: CALL_LIVE_MODEL,
        voice: options.voice,
        mode: "realtime",
        transport: "webrtc",
        brain: "agent-consult",
        capabilities: ["voice-transcript"],
      }));
    } catch (err) {
      const message = err instanceof Error ? err.message : "";
      // `retryable` is the gateway's own word for "not now", except for a limit.
      const notNow = (err as { retryable?: unknown } | null)?.retryable === true && !/limit/i.test(message);
      throw new CallError(liveErrorCode(message), notNow ? "gateway" : message || undefined);
    }
    voiceSessionId = words(created.voiceSessionId) || null;
    // Hung up while the gateway was still answering: `stop` had no id to close.
    if (stopped || signal.aborted) {
      await closeSession(voiceSessionId);
      assertRunning();
    }
    const secret = words(created.clientSecret);
    if (!voiceSessionId || !secret) throw new CallError("network", "talk.client.create");
    // The secret only ever goes to this ClawBox: a full URL from elsewhere is refused.
    const offerUrl = new URL(words(created.offerUrl) || CALL_OFFER_PATH, window.location.href);
    if (offerUrl.origin !== window.location.origin) throw new CallError("network", "offerUrl");

    const pc = createPeer();
    peer = pc;
    const opened = new Promise<void>((resolve, reject) => {
      refuseLine = reject;
      signal.addEventListener("abort", () => reject(new DOMException("The call was ended.", "AbortError")), { once: true });
      pc.onconnectionstatechange = () => {
        if (peer !== pc) return;
        if (pc.connectionState === "failed") {
          if (live) fail("network", "peer");
          else reject(providerError?.error ?? new CallError("network", "peer"));
        }
      };
      pc.ontrack = (event) => {
        output.srcObject = event.streams[0] ?? new MediaStream([event.track]);
        void output.play()?.catch?.(() => { /* the owner's press on Call allows sound; nothing else to do */ });
      };
      const dc = pc.createDataChannel("oai-events");
      channel = dc;
      dc.onopen = () => resolve();
      dc.onmessage = (message) => onChannelMessage(message.data);
      // Dropped without a `session.closed`: nobody is at the other end, and the microphone is still open.
      dc.onclose = () => { if (channel === dc) closedByProvider(); };
    });
    // Awaited at the end; an early refusal below must not leave it unhandled.
    opened.catch(() => {});
    for (const track of mic.getAudioTracks()) pc.addTrack(track, mic);
    const offer = await pc.createOffer();
    await pc.setLocalDescription(offer);
    assertRunning();
    const answer = await doFetch(offerUrl, {
      method: "POST",
      body: offer.sdp,
      headers: { Authorization: `Bearer ${secret}`, "Content-Type": "application/sdp" },
      signal,
    });
    if (!answer.ok) {
      const said = (await answer.text().catch(() => "")).slice(0, 2_000);
      // The gateway has one 502 for all that goes wrong between it and the provider ("OpenAI GPT-Live transport
      // failed"), a refused sign-in and a used-up limit too (2026.12.6): told apart from a 502 of this box.
      throw new CallError(liveErrorCode(said, answer.status), `offer ${answer.status}${/GPT-Live/.test(said) ? " of the provider" : ""}`);
    }
    await pc.setRemoteDescription({ type: "answer", sdp: await answer.text() });
    await opened;
    assertRunning();
    // The voice does not open with it, but the agent behind it reads this conversation, which may not be the one that rang.
    if (call.opening && !call.openingInChat) file("assistant", call.opening, Date.now(), () => { /* the owner reads it on the screen: no reason to end the call */ });
    watchLevel(pc);
  };

  return {
    id: "openclaw-live",
    fullDuplex: true,
    get voiceSessionId() { return voiceSessionId; },
    async start(startOptions) {
      call = startOptions;
      offEvents = gateway.onEvent(onGatewayEvent);
      await open();
      live = true;
      show();
      emit({ t: "greeting", spoken: Boolean(call.greeting) });
      if (!call.greeting) return;
      greeted = sayFirst(call.greeting, {
        mic: call.mic,
        measure: () => measure(),
        heard: () => microphone.hears(Date.now()),
        speaking: () => speaking,
        said: (by) => said[by],
        ending: () => stopped || deaf,
        muted: () => muted,
        say: (told) => append("speakable", told),
        giveUp: () => emit({ t: "greeting", spoken: false }),
      });
    },
    // The shell switches the track off, and that is all the provider needs.
    setMuted(on) { muted = on; },
    interrupt() { /* the provider hears the owner talk over it */ },
    outputLevel: () => (speaking ? loudness : 0),
    // `working` is also a schedule's run, or a typed question's, in the same conversation.
    awaited: () => (delegated && !stopped) || atWork.size > 0,
    hearing: () => microphone.hears(Date.now()),
    goodbye: () => { deaf = true; return voiceFinished(() => speaking, () => stopped); },
    // It is in the conversation as well, which the gateway gives the new session to begin with.
    tell: (answer) => void greeted.then(() => append("speakable", toldAfterPause(speechTextFor(answer, TOLD_CHARS)))),
    screenShared: (on) => append("commentary", screenNote(on)),
    stop(reason) {
      if (stopping) return stopping;
      stopped = true;
      const deafen = () => { offEvents?.(); offEvents = null; };
      if (reason === "paused" && !call?.signal.aborted) {
        pausedAt = Date.now();
        call?.signal.addEventListener("abort", deafen, { once: true });
      } else deafen();
      releaseLine();
      const id = voiceSessionId;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const patience = new Promise<void>((resolve) => { timer = setTimeout(resolve, PENDING_WRITES_MS); });
      stopping = Promise.race([writes, patience]).then(() => clearTimeout(timer)).then(() => closeSession(id));
      return stopping;
    },
  };
}
