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
} from "./engine";

/**
 * GPT-Live through OpenClaw Talk: the gateway opens the session on the owner's
 * ChatGPT sign-in and hands the page a one-use secret, the sound then runs
 * between the browser and the provider over WebRTC.
 *
 * Interruptions and work are the provider's: it hears the owner talk over it,
 * and it hands tasks to the agent by itself. There is no barge-in and no tool
 * loop here, on purpose — a second one would fight the first.
 *
 * Two ways to hold the line, tried in this order:
 *
 *  1. GATEWAY CONTROL (`gateway-control-v1`): the gateway keeps the session's
 *     control channel. That is the only way the page may have the assistant
 *     speak first (`talk.client.say`), and the gateway files the transcript
 *     itself. The offer carries sound only — a data channel is refused — and
 *     what is said arrives as `talk.event`.
 *  2. PAGE CONTROL, when the gateway or the provider refuses the first: the
 *     page holds the `oai-events` data channel and files every finished
 *     sentence with `talk.client.transcript`. The assistant then waits to be
 *     spoken to, and the screen says so.
 */

/** The assistant is speaking while its sound is above this; read every 50 ms. */
export const LIVE_SPEAKING_LEVEL = 0.01;
export const LIVE_LEVEL_POLL_MS = 50;
/** Quiet for this long is the end of what it said, not a breath. */
export const LIVE_SPEAKING_HOLD_MS = 400;
/** A provider error does not end a session; one this close to the end explains it. */
const ERROR_EXPLAINS_MS = 5_000;
/** How long the goodbye waits for transcript lines still on their way. */
const PENDING_WRITES_MS = 5_000;

export interface OpenclawLiveOptions {
  gateway: CallGateway;
  voice: CallVoice;
  /** One short sentence in the owner's language, spoken as soon as the line is open. */
  greeting: string;
  /** Test seams. */
  createPeer?: () => RTCPeerConnection;
  fetch?: typeof fetch;
}

const record = (value: unknown): Record<string, unknown> =>
  value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
const words = (value: unknown): string => (typeof value === "string" ? value.trim() : "");

/** What a refusal of the gateway, or of the provider behind it, means to the owner. */
export function liveErrorCode(message: string, status?: number): CallErrorCode {
  if (/requires? chatgpt sign-in|chatgpt sign-in (?:is )?required/i.test(message)) return "chatgpt_required";
  if (/too many/i.test(message) || status === 429) return "busy";
  if (/authentication|unauthori[sz]ed|forbidden/i.test(message) || status === 401 || status === 403) return "auth_failed";
  return "network";
}

/** Refused because of WHO holds the control channel: worth one try the other way round. */
function controlRefused(err: unknown): boolean {
  return err instanceof ControlRefused || /gateway-control|clientcontrol|capabilit/i.test(err instanceof Error ? err.message : "");
}

class ControlRefused extends Error {}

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

  // What the crab shows. `working` is remembered under `speaking`: "let me
  // look" is said while the work it announces has only begun.
  let live = false;
  let working = false;
  let speaking = false;
  let loudness = 0;
  let shown: "listening" | "speaking" | "working" | null = null;

  const emit = (event: CallEvent) => { if (!stopped) call?.on(event); };
  const show = () => {
    if (!live) return;
    const next = speaking ? "speaking" : working ? "working" : "listening";
    if (next === shown) return;
    shown = next;
    emit({ t: "state", s: next });
  };
  const setWorking = (on: boolean) => { working = on; show(); };
  const fail = (code: CallErrorCode, detail?: string) => emit({ t: "error", code, ...(detail ? { detail } : {}) });

  const say = (role: unknown, text: unknown) => {
    const line = words(text);
    if ((role !== "user" && role !== "assistant") || !line) return;
    emit({ t: "transcript", role, text: line, final: true });
  };

  const closedByProvider = () => {
    const cause = providerError && Date.now() - providerError.at < ERROR_EXPLAINS_MS ? providerError.error : null;
    if (!live) refuseLine?.(cause ?? new CallError("network", "session.closed"));
    else if (cause) fail(cause.code, cause.detail);
    else emit({ t: "closed" });
  };

  /** Page control only: the gateway hears nothing of this call unless the page files it. */
  const file = (role: "user" | "assistant", text: string) => {
    if (!call) return;
    const params = {
      sessionKey: call.sessionKey,
      voiceSessionId,
      entryId: `e${++entry}`,
      role,
      text,
      timestamp: Date.now(),
    };
    writes = writes.then(async () => {
      try {
        await gateway.request("talk.client.transcript", params);
      } catch {
        fail("network", "transcript");
      }
    });
  };

  const onChannelMessage = (raw: unknown) => {
    let event: Record<string, unknown>;
    try { event = record(JSON.parse(String(raw))); } catch { return; }
    switch (event.type) {
      case "turn.done": {
        const turn = record(event.turn);
        const text = words(turn.transcript);
        if ((turn.role !== "user" && turn.role !== "assistant") || !text) return;
        say(turn.role, text);
        file(turn.role, text);
        return;
      }
      case "delegation.created":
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

  const onGatewayEvent = (name: string, payload: Record<string, unknown>) => {
    if (!call || stopped) return;
    if (name === "talk.event") {
      // By the call's own id, which the gateway made for this call in this conversation alone.
      if (!voiceSessionId || payload.voiceSessionId !== voiceSessionId) return;
      const talk = record(payload.talkEvent);
      const body = record(talk.payload);
      switch (talk.type) {
        case "transcript.done": say(body.role ?? "user", body.text); return;
        case "output.text.done": say("assistant", body.text); return;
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
    levelTimer = setInterval(() => {
      if (reading) return;
      reading = true;
      void pc.getStats().then((stats) => {
        if (peer !== pc) return;
        let level = 0;
        stats.forEach((entry: { type?: string; kind?: string; audioLevel?: number }) => {
          if (entry.type === "inbound-rtp" && entry.kind === "audio") level = Math.max(level, entry.audioLevel ?? 0);
        });
        loudness = level;
        const now = Date.now();
        if (level > LIVE_SPEAKING_LEVEL) {
          quietSince = null;
          speaking = true;
        } else if (speaking) {
          quietSince ??= now;
          if (now - quietSince >= LIVE_SPEAKING_HOLD_MS) { speaking = false; quietSince = null; }
        }
        show();
      }).catch(() => { /* a peer that is closing has no stats */ }).finally(() => { reading = false; });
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
    if (dc) { dc.onopen = null; dc.onmessage = null; try { dc.close(); } catch { /* already closed */ } }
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

  const open = async (gatewayControl: boolean): Promise<void> => {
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
        capabilities: gatewayControl ? ["voice-transcript", "gateway-control-v1"] : ["voice-transcript"],
      }));
    } catch (err) {
      const message = err instanceof Error ? err.message : "";
      if (gatewayControl && controlRefused(err)) throw new ControlRefused(message);
      throw new CallError(liveErrorCode(message), message || undefined);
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
        if (pc.connectionState === "connected" && gatewayControl) resolve();
        if (pc.connectionState === "failed") {
          if (live) fail("network", "peer");
          else reject(providerError?.error ?? new CallError("network", "peer"));
        }
      };
      pc.ontrack = (event) => {
        output.srcObject = event.streams[0] ?? new MediaStream([event.track]);
        void output.play()?.catch?.(() => { /* the owner's press on Call allows sound; nothing else to do */ });
      };
      if (!gatewayControl) {
        const dc = pc.createDataChannel("oai-events");
        channel = dc;
        dc.onopen = () => resolve();
        dc.onmessage = (message) => onChannelMessage(message.data);
      }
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
      if (gatewayControl && answer.status === 400) throw new ControlRefused("offer");
      const said = (await answer.text().catch(() => "")).slice(0, 2_000);
      throw new CallError(liveErrorCode(said, answer.status), `offer ${answer.status}`);
    }
    await pc.setRemoteDescription({ type: "answer", sdp: await answer.text() });
    await opened;
    assertRunning();
    watchLevel(pc);
  };

  const greet = async () => {
    if (!call) return;
    const text = options.greeting.trim();
    let spoken = false;
    if (text) {
      try {
        const said = record(await gateway.request("talk.client.say", { sessionKey: call.sessionKey, voiceSessionId, text }));
        spoken = said.accepted !== false;
      } catch { /* the screen asks the owner to speak first instead */ }
    }
    emit({ t: "greeting", spoken });
  };

  return {
    id: "openclaw-live",
    fullDuplex: true,
    get voiceSessionId() { return voiceSessionId; },
    async start(startOptions) {
      call = startOptions;
      offEvents = gateway.onEvent(onGatewayEvent);
      let gatewayControl = true;
      try {
        await open(true);
      } catch (err) {
        if (!(err instanceof ControlRefused)) throw err;
        assertRunning();
        gatewayControl = false;
        const refused = voiceSessionId;
        voiceSessionId = null;
        releaseLine();
        // Two sessions at most per connection: the refused one is given back first.
        await closeSession(refused);
        assertRunning();
        await open(false);
      }
      live = true;
      show();
      if (gatewayControl) void greet();
      else emit({ t: "greeting", spoken: false });
    },
    setMuted() { /* the shell switches the track off, and that is all the provider needs */ },
    interrupt() { /* the provider hears the owner talk over it */ },
    outputLevel: () => (speaking ? loudness : 0),
    stop() {
      if (stopping) return stopping;
      stopped = true;
      offEvents?.();
      offEvents = null;
      releaseLine();
      const id = voiceSessionId;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const patience = new Promise<void>((resolve) => { timer = setTimeout(resolve, PENDING_WRITES_MS); });
      stopping = Promise.race([writes, patience]).then(() => clearTimeout(timer)).then(() => closeSession(id));
      return stopping;
    },
  };
}
