import { userChatLimitSentence } from "@/lib/chat-error-text";
import { isSentinel } from "@/lib/chat-sentinels";
import { speechTextFor } from "@/lib/speech-text";
import {
  CallError,
  CLAWBOX_AI_CALL_GONE_MS,
  CLAWBOX_AI_CALL_PATH,
  CLAWBOX_AI_CALL_POLL_MS,
  type CallEngine,
  type CallErrorCode,
  type CallEvent,
  type CallStartOptions,
  REQUEST_FAILED,
  screenNote,
  toldAfterPause,
} from "./engine";
import { asksToEndCall, asksToPauseCall, speaksOfEndingCall, speaksOfPausingCall, speaksOfStoppingShare } from "./end-request";
import { LIVE_LEVEL_POLL_MS, LIVE_SPEAKING_HOLD_MS, LIVE_SPEAKING_LEVEL, voiceFinished } from "./engine-openclaw-live";
import { askAssistant, withDeadline, type SimpleCallOptions } from "./engine-simple";
import type { ClawboxAiLive } from "./pick";
import { hasWords } from "./silence";
import { createHearing } from "./vad";

/**
 * GPT-Live on the box's ClawBox AI plan. The sound runs between the browser and
 * the provider over WebRTC, as in `openclaw-live`; the session is opened, timed
 * and closed by the service, which the box asks for it (`clawbox-ai-live.ts`).
 *
 * The provider only talks. What needs the assistant arrives as a client
 * delegation, which names no task: the request is made here of what was said,
 * goes to THIS box's assistant as an ordinary turn of the call's own chat, on
 * OpenClaw and Hermes alike, and its answer goes back to be spoken.
 */

/** A turn that takes longer is still answered in the chat. */
export const DELEGATION_ANSWER_MAX_MS = 5 * 60_000;
/** The words a delegation is about can arrive after it: wait until they have stopped coming, but not for ever. */
const WORDS_QUIET_MS = 500;
const WORDS_MIN_MS = 300;
const WORDS_MAX_MS = 3_000;
/** Words from before this are not what a delegation is about: its own are still to come. A silence as long ends a sentence without a full stop too. */
const WORDS_RECENT_MS = 3_000;
/** Behind words that have been handed over less of it does: the voice hands over what is finished. */
const HANDED_OVER_MS = 1_500;
/** Silence this long, by the provider's own clock, ends a stretch of speech, unless it falls inside a sentence nobody else spoke into. */
const NEW_STRETCH_MS = 1_000;
/** After a finished stretch, how long the voice has to hand over a wish to end or pause the call. */
const WISH_WAIT_MS = 1_500;
const SENTENCE_END = /[.!?…。！？]\s*$/;
/** A short answer ("yes", "the second one") means nothing without what it answers. */
const NEEDS_CONTEXT_CHARS = 40;
const CONTEXT_CHARS = 240;
/** The provider takes 500 tokens in one append; these are counted on the high side. */
const APPEND_MAX_TOKENS = 440;
/** What was said before a pause goes along in so many appends at most, one line with no more than this of it. */
const RECAP_APPENDS = 4;
const RECAP_LINE_CHARS = 400;
const ICE_WAIT_MS = 2_000;
const STATE_TIMEOUT_MS = 10_000;
/** The end is said again this often by a page that cannot reach its box. */
const END_RETRY_MS = [1_000, 3_000, 9_000, 27_000];
/** The last count is up to a question old: this near to nothing left, that is why the call was closed. */
const RAN_OUT_SECONDS = 20;

/** For the voice to put into the caller's language, not to read out. */
const NOT_HEARD = "The request was not understood. Ask the user to say it again.";
const NO_ANSWER = "The assistant has not answered yet. Tell the user that its answer will be in the chat.";
const FAILED = `${REQUEST_FAILED} Tell the user that it did not work and that they can try again.`;
/** The owner answered a ring: asked what it was about, the voice otherwise says at times that it never called. */
const rangNote = (about: string) => `You rang the user a moment ago and they have just answered. You rang to tell them: ${JSON.stringify(about)}. Asked why you called, say that.`;
/** The service's session after a pause is a new one, and remembers nothing. */
const RECAP = "This call goes on after a pause. Do not greet the user by yourself: you are told the first line. Said in it before the pause:";
/** As something to say aloud: the wording OpenAI has for this, an instruction, is refused on the page's side of the line (`event_not_allowed`). */
const firstLine = (line: string) => `You speak first in this call. Say this to the user now, word for word and nothing else: ${JSON.stringify(line)}`;
/** The owner may be speaking already as the line opens: so long it takes to hear that. */
const GREET_AFTER_MS = 700;
/** A reading that took longer says nothing about now. */
const GREET_FRESH_MS = 100;
/** Somebody makes a noise all the time, or the browser says nothing about it: the owner has the first word. */
const GREET_GIVES_UP_MS = 10_000;
/** Only now and then is a noise this long no voice. */
const GREET_OWNER_MS = 300;
/** Quietly: the line has gone out, and the voice has not begun with it. */
const OWNER_FIRST = "The user has begun to speak before you did. Leave the first line out, listen, and answer what they say.";
/** The voice begins 1.2 to 1.5 s after it was given something to say. */
const GREET_BEGINS_MS = 4_000;
/** No first line is longer. */
const GREET_SOUNDS_MS = 5_000;
const REST_IN_CHAT = " (The rest of the answer is in the chat.)";

export interface ClawboxAiLiveOptions extends Pick<SimpleCallOptions, "sendTurn" | "gateway" | "onTurnSettled" | "newId"> {
  /** Test seams. */
  createPeer?: () => RTCPeerConnection;
  fetch?: typeof fetch;
}

/** One stretch of speech by one side. */
interface Run {
  role: "user" | "assistant";
  text: string;
  at: number;
  endMs: number;
  /** How much of `text` has already gone out with a request. */
  sent: number;
  /** What the voice had said, and no request had carried yet, when the words after `sent` began. */
  answers: string;
  /** Where in `text` its last utterance begins, and how long this side had been silent before that. A hesitation begins none. */
  from: number;
  silence: number;
}

/** What of a stretch has not gone out yet. */
const tidy = (run?: Run): string => run?.text.slice(run.sent).replace(/\s+/g, " ").trim() ?? "";
/** Whether its beginning has gone out in the middle of a sentence: the rest is no wish by itself. */
const isCut = (run?: Run): boolean => Boolean(run && run.sent > run.from && !SENTENCE_END.test(run.text.slice(0, run.sent)));
/** A sentence begun with a capital letter goes on in small ones. */
const goesOn = (begun: string, text: string): boolean => /^\s*\p{Lu}/u.test(begun) && /^\s*\p{Ll}/u.test(text);
/** Its last utterance, whole unless a sentence of it has gone out. */
const utterance = (run?: Run): string => run?.text.slice(isCut(run) ? run.from : Math.max(run.sent, run.from)).replace(/\s+/g, " ").trim() ?? "";
const record = (value: unknown): Record<string, unknown> =>
  value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
const sleep = (ms: number) => new Promise<void>((resolve) => { setTimeout(resolve, ms); });

const tokensOf = (char: string) => {
  const code = char.codePointAt(0) ?? 0;
  return code < 0x80 ? 0.44 : code < 0x2000 ? 0.65 : 1.5;
};

/** The latest of what was said before a pause, oldest first, in as many appends as go out. */
export function recapOf(before: NonNullable<CallStartOptions["before"]>): string[] {
  const parts: string[][] = [[]];
  let tokens = 0;
  for (const { role, text } of [...before].reverse()) {
    const words = text.replace(/\s+/g, " ").trim();
    if (!words) continue;
    let line = role === "user" ? "User: " : "You: ";
    let cost = 6;
    const most = line.length + RECAP_LINE_CHARS;
    for (const char of words) {
      // One line fits an append by itself: a Japanese or Chinese one is cut sooner.
      if (line.length >= most || cost + tokensOf(char) > APPEND_MAX_TOKENS - 60) { line += "…"; break; }
      line += char;
      cost += tokensOf(char);
    }
    if (tokens + cost > APPEND_MAX_TOKENS - 60 && tokens > 0) {
      if (parts.length === RECAP_APPENDS) break;
      parts.unshift([]);
      tokens = 0;
    }
    tokens += cost;
    parts[0].unshift(line);
  }
  return parts.filter((part) => part.length).map((part) => `${RECAP}\n${part.join("\n")}`);
}

/** As much of an answer as one append holds, up to the end of a sentence. */
export function fitAppend(text: string): string {
  let tokens = 0;
  let end = 0;
  for (const char of text) {
    tokens += tokensOf(char);
    if (tokens > APPEND_MAX_TOKENS) break;
    end += char.length;
  }
  if (end >= text.length) return text;
  const head = text.slice(0, end);
  const stop = Math.max(...[". ", "! ", "? ", "。", "！", "？", "\n"].map((mark) => head.lastIndexOf(mark)));
  return `${(stop > end * 0.5 ? head.slice(0, stop + 1) : head).trim()}${REST_IN_CHAT}`;
}

export function createClawboxAiLiveEngine(options: ClawboxAiLiveOptions): CallEngine {
  const doFetch = options.fetch ?? ((...args: Parameters<typeof fetch>) => fetch(...args));
  const createPeer = options.createPeer ?? (() => new RTCPeerConnection());

  let call: CallStartOptions | null = null;
  let stopped = false;
  /** The conversation went with the call: what was asked in it goes too. */
  let cleared = false;
  /** The answers are the shell's now, until the call goes on. */
  let paused = false;
  /** The owner has asked for the end or a pause: what they say from then on is not said to the assistant. */
  let deaf = false;
  let stopping: Promise<void> | null = null;
  let callId: string | null = null;
  let peer: RTCPeerConnection | null = null;
  let channel: RTCDataChannel | null = null;
  let levelTimer: ReturnType<typeof setInterval> | null = null;
  let stateTimer: ReturnType<typeof setInterval> | null = null;
  let refuseLine: ((error: CallError) => void) | null = null;
  let closed = false;
  let left: { seconds: number; at: number } | null = null;

  const runs: Run[] = [];
  let ownerHeardAt = 0;
  /** The last words went to the assistant without a delegation; one that comes for them after all finds none. */
  let wishTaken = false;
  /** The user's screen is shared. */
  let shared = false;
  /** Runs out when the owner has said nothing more: the provider sends pieces and never says which one is the last. */
  let finishedTimer: ReturnType<typeof setTimeout> | null = null;
  /** One turn per delegation, however often it is announced, and one at a time. */
  const taken = new Set<string>();
  let turns: Promise<void> = Promise.resolve();
  /** Each takes its own words as it is announced, however long the turn before it runs. */
  let words: Promise<string | null> = Promise.resolve("");
  let waiting = 0;
  /** The assistant has a question of the owner's: not every delegation has words behind it. */
  let asking = false;
  /** The first line is said, or will not be: what came of the work of a pause is told after it. */
  let greeted: Promise<void> = Promise.resolve();

  let live = false;
  let speaking = false;
  let muted = false;
  /** Both levels as they are now; false when the browser cannot say. */
  let measure: () => Promise<boolean> = async () => false;
  let loudness = 0;
  const microphone = createHearing();
  let shown: "listening" | "speaking" | "working" | null = null;

  const emit = (event: CallEvent) => { if (!stopped) call?.on(event); };
  const show = () => {
    if (!live) return;
    const next = speaking ? "speaking" : waiting > 0 ? "working" : "listening";
    if (next === shown) return;
    shown = next;
    emit({ t: "state", s: next });
  };
  const fail = (code: CallErrorCode, detail?: string) => emit({ t: "error", code, ...(detail ? { detail } : {}) });

  const closedByProvider = () => {
    if (closed) return;
    closed = true;
    if (!live) {
      refuseLine?.(new CallError("network", "session.closed"));
      return;
    }
    if (left && left.seconds - (Date.now() - left.at) / 1000 <= RAN_OUT_SECONDS) fail("limit_reached");
    else emit({ t: "closed" });
  };

  /* ── What is said ──────────────────────────────────────────────────── */

  /** Both sides can speak at once, so a piece belongs to its own side's last stretch unless that has long ended. */
  const hear = (role: Run["role"], event: Record<string, unknown>) => {
    const text = typeof event.delta === "string" ? event.delta : "";
    if (!text || (deaf && role === "user")) return;
    const startMs = typeof event.start_ms === "number" ? event.start_ms : 0;
    const endMs = typeof event.end_ms === "number" ? event.end_ms : startMs;
    if (role === "user") ownerHeardAt = Date.now();
    const last = runs.findLast((run) => run.role === role);
    const answers = tidy(runs.findLast((run) => run.role !== role && run.sent < run.text.length));
    const silence = startMs - (last?.endMs ?? -Infinity);
    if (last && (silence < NEW_STRETCH_MS || (last === runs.at(-1) && !SENTENCE_END.test(last.text)))) {
      if (last.sent === last.text.length) last.answers = answers;
      const finished = !tidy(last) && !goesOn(last.text.slice(last.from), text);
      if (silence >= (finished ? HANDED_OVER_MS : WORDS_RECENT_MS)) { last.from = last.text.length; last.silence = silence; }
      last.text += text;
      last.endMs = endMs;
    } else runs.push({ role, text, at: Date.now(), endMs, sent: 0, answers, from: 0, silence });
    emit({ t: "transcript", role, text, final: false, ...(typeof event.start_ms === "number" ? { startMs } : {}) });
    if (role !== "user") return;
    wishTaken = false;
    if (finishedTimer) clearTimeout(finishedTimer);
    finishedTimer = setTimeout(() => {
      const said = runs.findLast((run) => run.role === "user");
      ownerFinished(said?.text.slice(said.from) ?? "");
      if (!stopped) finishedTimer = setTimeout(takeWish, WISH_WAIT_MS);
    }, NEW_STRETCH_MS);
  };

  /** The shell listens for the request to end or pause the call in what is finished. */
  const ownerFinished = (text: string) => emit({ t: "transcript", role: "user", text: text.trim(), final: true });

  /**
   * What the owner has said since the last request; behind a short one, as a
   * quote, what the voice had said to them. Null when it was the wish to end or
   * pause the call: that is the shell's, and no turn for the assistant. After a
   * silence the wish counts alone; what was said just before it still goes on.
   */
  const takeRequest = (): string | null => {
    const said = runs.filter((run) => run.role === "user" && tidy(run));
    let owner = said.map(tidy).join(" ");
    const last = said.at(-1);
    const latest = utterance(last);
    const cut = isCut(said[0]);
    const before = owner.length > NEEDS_CONTEXT_CHARS ? "" : said.at(-1)?.answers;
    // What the voice said stays for the next short answer when this request does not carry it.
    for (const run of runs) if (run.role === "user" || before) run.sent = run.text.length;
    if (!cut && (asksToEndCall(owner) || asksToPauseCall(owner))) { ownerFinished(owner); return null; }
    if (last && (asksToEndCall(latest) || asksToPauseCall(latest))) {
      ownerFinished(latest);
      owner = last.silence < WORDS_RECENT_MS ? owner.slice(0, -latest.length).trim() : "";
      if (!owner) return null;
    }
    if (!before) return owner;
    return `> ${before.length > CONTEXT_CHARS ? `…${before.slice(-CONTEXT_CHARS).trimStart()}` : before}\n\n${owner}`;
  };

  const request = async (announcedAt: number): Promise<string | null> => {
    const from = Date.now();
    const unsent = () => runs.some((run) => run.role === "user" && run.text.slice(run.sent).trim());
    for (;;) {
      const now = Date.now();
      if (stopped || now - from >= WORDS_MAX_MS) break;
      if (now - from >= WORDS_MIN_MS && now - ownerHeardAt >= WORDS_QUIET_MS && announcedAt - ownerHeardAt < WORDS_RECENT_MS && unsent()) break;
      await sleep(100);
    }
    return takeRequest();
  };

  const append = (type: "commentary" | "thinking", delegationId: string | null, content: string) => {
    if (stopped) return;
    try {
      channel?.send(JSON.stringify({ type: `session.${type}.append`, event_id: options.newId(), delegation_id: delegationId, content }));
    } catch { /* the line has just gone: its own event says so, and an answer is in the chat */ }
  };
  /** The first line, once. Whoever has said something by then was quicker, and a noise is waited for until it is clear that nobody did. */
  const greet = async (line: string) => {
    const from = Date.now();
    const left = () => GREET_GIVES_UP_MS - (Date.now() - from);
    const over = () => stopped || deaf || runs.some((run) => hasWords(run.text, false));
    const heard = () => microphone.hears(Date.now());
    // Measured once more at the very end: the last reading is as old as the browser is slow, and the owner may have begun since.
    const quiet = async () => {
      const asked = Date.now();
      return !heard() && await Promise.race([measure(), sleep(left()).then(() => false)]) && !heard() && Date.now() - asked <= GREET_FRESH_MS;
    };
    do {
      await sleep(LIVE_LEVEL_POLL_MS);
      if (over()) return;
      if (left() <= 0) { emit({ t: "greeting", spoken: false }); return; }
    } while (Date.now() - from < GREET_AFTER_MS || !await quiet());
    if (over()) return;
    append("commentary", null, firstLine(line));
    const wait = async (done: () => boolean, ms: number) => {
      for (const since = Date.now(); !stopped && !done() && Date.now() - since < ms;) await sleep(LIVE_LEVEL_POLL_MS);
    };
    const said = () => runs.some((run) => run.role === "user" && hasWords(run.text, false));
    /** Since when the owner is heard, 0 for nobody. The level is not looked at once the voice sounds: the microphone hears that as well. */
    let owner = 0;
    await wait(() => {
      if (!speaking) owner = heard() || said() ? owner || Date.now() : 0;
      return speaking || (owner > 0 && Date.now() - owner >= GREET_OWNER_MS);
    }, GREET_BEGINS_MS);
    if (owner && !speaking) append("thinking", null, OWNER_FIRST);
    // The first sound of a call: the browser has not learnt yet to take it out of the microphone, and the voice
    // answered to its own "Hi". As long as it sounds the provider is sent silence, unless the owner is in between.
    const open = owner || said() ? [] : call?.mic.getAudioTracks().filter((track) => track.enabled) ?? [];
    for (const track of open) track.enabled = false;
    await wait(() => !speaking, GREET_SOUNDS_MS);
    if (!muted) for (const track of open) track.enabled = true;
    // It asks nothing: a short first request goes to the chat without it (`takeRequest`).
    for (const run of runs) if (run.role === "assistant") run.sent = run.text.length;
  };
  const say = (delegationId: string | null, content: string) => { if (delegationId) append("commentary", delegationId, content); };

  const kept = (spoken: string) => (paused || deaf) && call?.onLateAnswer?.(spoken);

  const answer = async (delegationId: string | null, asked: string | null) => {
    // A wish nobody handed over is about this call alone: over, there is nothing left to end, and the owner may be in the next one.
    if (!call || cleared || asked === null || (stopped && !delegationId)) return;
    // Also for an owner who has hung up since: the voice has already said that it
    // is being done. Nobody waits then, and the answer is in the chat.
    if (!asked) { say(delegationId, wishTaken ? NO_ANSWER : NOT_HEARD); return; }
    asking = true;
    try {
      const reply = await askAssistant(options, call.sessionKey, asked, call.signal, DELEGATION_ANSWER_MAX_MS, () => paused);
      const spoken = isSentinel(reply) ? "" : speechTextFor(reply, Infinity);
      if (!kept(spoken)) say(delegationId, spoken ? fitAppend(spoken) : NO_ANSWER);
    } catch (err) {
      // The shell has the sentence of a chat limit itself.
      if (!kept(userChatLimitSentence(err instanceof Error ? err.message : "") ? "" : REQUEST_FAILED)) say(delegationId, FAILED);
    } finally {
      asking = false;
    }
  };

  const delegate = (delegation: Record<string, unknown>) => {
    const { id, target } = delegation;
    if (target !== "client" || typeof id !== "string" || !id || taken.has(id)) return;
    taken.add(id);
    const announcedAt = Date.now();
    queue(id, () => request(announcedAt));
  };

  const queue = (id: string | null, take: () => string | null | Promise<string | null>) => {
    waiting++;
    show();
    const asked = (words = words.then(take));
    turns = turns.then(async () => answer(id, await asked)).finally(() => { waiting--; show(); });
  };

  /**
   * The voice can say "ending the call now", or "I'll wait", by itself and hand nothing over, and
   * the microphone would stay on. The assistant is asked then all the same.
   */
  const takeWish = () => {
    const last = runs.findLast((run) => run.role === "user");
    const unsent = last?.text.slice(last.sent) ?? "";
    const wishes = [speaksOfEndingCall, speaksOfPausingCall, ...(shared ? [speaksOfStoppingShare] : [])];
    if (!wishes.some((wish) => wish(unsent) && wish(utterance(last)))) return;
    wishTaken = true;
    queue(null, takeRequest);
  };

  const onChannelMessage = (raw: unknown) => {
    let event: Record<string, unknown>;
    try { event = record(JSON.parse(String(raw))); } catch { return; }
    switch (event.type) {
      case "session.input_transcript.delta": hear("user", event); return;
      case "session.output_transcript.delta": hear("assistant", event); return;
      case "session.delegation.created": delegate(record(event.delegation)); return;
      case "session.closed": closedByProvider(); return;
      // Said of a session that never began it is the end; of a running one it is about one command.
      case "error": if (!live) refuseLine?.(new CallError("network", "error")); return;
      default: return;
    }
  };

  /* ── The line ──────────────────────────────────────────────────────── */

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

  /** Asks the box what is left, which also tells it that this page is still in the call. */
  const watchTime = (id: string, signal: AbortSignal) => {
    let reachedAt = Date.now();
    let running = false;
    let asking = false;
    const askState = async () => {
      if (asking || stopped) return;
      asking = true;
      const limit = withDeadline(signal, STATE_TIMEOUT_MS);
      try {
        const res = await doFetch(`${CLAWBOX_AI_CALL_PATH}/state?callId=${encodeURIComponent(id)}`, { cache: "no-store", signal: limit.signal });
        if (!res.ok) throw new Error(String(res.status));
        const { live: state, locked } = (await res.json()) as { live?: ClawboxAiLive | null; locked?: boolean };
        reachedAt = Date.now();
        if (locked) { left = null; closedByProvider(); return; }
        if (state?.call?.id === id) {
          running = true;
          left = state.call.capped ? null : { seconds: state.call.secondsLeft, at: reachedAt };
          emit({ t: "left", seconds: state.call.secondsLeft });
        } else if (state && running) closedByProvider(); // over at the service, which may name the next one already, and its goodbye was lost
      } catch {
        // Neither work nor the end of the call gets through without the box, and it ends the call by now.
        if (Date.now() - reachedAt >= CLAWBOX_AI_CALL_GONE_MS) fail("network", "box");
      } finally {
        limit.done();
        asking = false;
      }
    };
    stateTimer = setInterval(() => void askState(), CLAWBOX_AI_CALL_POLL_MS);
    void askState();
  };

  const releaseLine = () => {
    if (levelTimer) clearInterval(levelTimer);
    if (stateTimer) clearInterval(stateTimer);
    if (finishedTimer) clearTimeout(finishedTimer);
    levelTimer = stateTimer = finishedTimer = null;
    const dc = channel;
    const pc = peer;
    channel = null;
    peer = null;
    if (dc) {
      dc.onopen = null; dc.onmessage = null; dc.onclose = null;
      try { dc.send(JSON.stringify({ type: "session.close" })); } catch { /* never opened, or closed already */ }
      try { dc.close(); } catch { /* already closed */ }
    }
    if (pc) {
      pc.ontrack = null;
      pc.onconnectionstatechange = null;
      try { pc.close(); } catch { /* already closed */ }
    }
  };

  /** To the box, which sees it through. `keepalive`: it goes out from a page that is closing too. */
  const tellEnd = async (id: string) => {
    for (const pause of [...END_RETRY_MS, 0]) {
      try {
        const res = await doFetch(`${CLAWBOX_AI_CALL_PATH}/end`, {
          method: "POST", keepalive: true, headers: { "Content-Type": "application/json" }, body: JSON.stringify({ id }),
        });
        if (res.status < 500) return;
      } catch { /* the box was not reached */ }
      if (pause) await sleep(pause);
    }
  };

  const assertRunning = () => {
    if (stopped || call?.signal.aborted) throw new DOMException("The call was ended.", "AbortError");
  };

  const gathered = (pc: RTCPeerConnection) => new Promise<void>((resolve) => {
    if (pc.iceGatheringState === "complete") { resolve(); return; }
    const timer = setTimeout(resolve, ICE_WAIT_MS);
    pc.onicegatheringstatechange = () => { if (pc.iceGatheringState === "complete") { clearTimeout(timer); resolve(); } };
  });

  const open = async (): Promise<void> => {
    if (!call) return;
    const { mic, output, signal } = call;
    const pc = createPeer();
    peer = pc;
    const opened = new Promise<void>((resolve, reject) => {
      refuseLine = reject;
      signal.addEventListener("abort", () => reject(new DOMException("The call was ended.", "AbortError")), { once: true });
      pc.onconnectionstatechange = () => {
        if (peer !== pc || pc.connectionState !== "failed") return;
        if (live) fail("network", "peer");
        else reject(new CallError("network", "peer"));
      };
      pc.ontrack = (event) => {
        output.srcObject = event.streams[0] ?? new MediaStream([event.track]);
        void output.play()?.catch?.(() => { /* the owner's press on Call allows sound; nothing else to do */ });
      };
      // Before the offer is made, so that the offer carries it.
      const dc = pc.createDataChannel("oai-events");
      channel = dc;
      dc.onopen = () => resolve();
      dc.onmessage = (message) => onChannelMessage(message.data);
      dc.onclose = () => { if (channel === dc) closedByProvider(); };
    });
    // Awaited at the end; an early refusal below must not leave it unhandled.
    opened.catch(() => {});
    for (const track of mic.getAudioTracks()) pc.addTrack(track, mic);
    await pc.setLocalDescription(await pc.createOffer());
    await gathered(pc);
    assertRunning();

    // Sent once. Not tied to the call's signal either: hung up meanwhile, its
    // answer still has to be read, or nobody here could end what it opened.
    let res: Response;
    let body: Record<string, unknown>;
    try {
      res = await doFetch(`${CLAWBOX_AI_CALL_PATH}/start`, {
        method: "POST", headers: { "Content-Type": "application/sdp" }, body: pc.localDescription?.sdp,
      });
      body = record(await res.json().catch(() => null));
    } catch {
      throw new CallError("network", "start");
    }
    if (res.status !== 201 || typeof body.id !== "string" || typeof body.sdp !== "string") {
      throw new CallError(startErrorCode(body.code), typeof body.detail === "string" ? body.detail : undefined);
    }
    if (stopped || signal.aborted) {
      await tellEnd(body.id);
      assertRunning();
    }
    callId = body.id;
    watchTime(callId, signal);
    await pc.setRemoteDescription({ type: "answer", sdp: body.sdp });
    await opened;
    assertRunning();
    watchLevel(pc);
  };

  return {
    id: "clawbox-ai-live",
    fullDuplex: true,
    async start(startOptions) {
      call = startOptions;
      await open();
      live = true;
      // Context, not given words: the voice mostly opens with it, in words of its own.
      if (call.opening) append("thinking", null, fitAppend(rangNote(call.opening)));
      for (const part of recapOf(call.before ?? [])) append("thinking", null, part);
      show();
      emit({ t: "greeting", spoken: Boolean(call.greeting) });
      if (call.greeting) greeted = greet(call.greeting);
    },
    // The shell switches the track off, and that is all the provider needs.
    setMuted(on) { muted = on; },
    interrupt() { /* the provider hears the owner talk over it */ },
    outputLevel: () => (speaking ? loudness : 0),
    awaited: () => asking,
    hearing: () => microphone.hears(Date.now()),
    goodbye: () => { deaf = true; return voiceFinished(() => speaking, () => stopped); },
    tell: (answer) => void greeted.then(() => append("commentary", null, fitAppend(toldAfterPause(answer)))),
    screenShared(on) {
      shared = on;
      append("thinking", null, screenNote(on));
    },
    heard: () => runs.map(({ role, text, at }) => ({ role, text: text.trim(), at })).filter((line) => line.text),
    stop(reason) {
      if (stopping) return stopping;
      stopped = true;
      cleared = reason === "cleared";
      paused = reason === "paused";
      releaseLine();
      stopping = callId ? tellEnd(callId) : Promise.resolve();
      return stopping;
    },
  };
}

const START_CODES: readonly CallErrorCode[] = ["limit", "limit_reached", "chat_limit", "call_active", "clawai_sign_in", "email_unconfirmed", "try_later"];

/** The box's own words for a refused start; its other codes are the page's own doing, or the owner's other choice. */
function startErrorCode(code: unknown): CallErrorCode {
  if (code === "engine_off" || code === "cloud_ai_locked" || code === "no_engine") return "no_engine";
  return START_CODES.find((known) => known === code) ?? "try_later";
}
