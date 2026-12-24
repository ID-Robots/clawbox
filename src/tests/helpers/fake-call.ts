import { vi } from "vitest";

/**
 * A call's outside world without a network, a microphone or a provider: a
 * gateway socket that answers `talk.client.*`, a peer connection that connects
 * when told to, and a microphone whose tracks remember whether they are live.
 */

export class FakeTrack extends EventTarget {
  kind = "audio";
  enabled = true;
  readyState: "live" | "ended" = "live";
  stop() { this.readyState = "ended"; }
  /** Unplugged: the browser ends the track and says so. */
  unplug() { this.readyState = "ended"; this.dispatchEvent(new Event("ended")); }
}

export class FakeMic {
  tracks = [new FakeTrack()];
  getTracks() { return this.tracks; }
  getAudioTracks() { return this.tracks; }
}

export class FakeGatewaySocket extends EventTarget {
  readyState = 1;
  frame(event: string, payload: unknown) {
    this.dispatchEvent(new MessageEvent("message", { data: JSON.stringify({ type: "event", event, payload }) }));
  }
  lose() {
    this.readyState = 3;
    this.dispatchEvent(new Event("close"));
  }
}

export class FakePeer {
  connectionState = "new";
  onconnectionstatechange: (() => void) | null = null;
  ontrack: ((event: { streams: MediaStream[]; track: unknown }) => void) | null = null;
  channel: { onopen: (() => void) | null; onmessage: ((event: { data: string }) => void) | null; close: () => void; closed: boolean } | null = null;
  added: unknown[] = [];
  answer: { type: string; sdp: string } | null = null;
  level = 0;
  closed = false;
  /** Connects as soon as the answer is set, as a real one does a moment later. */
  constructor(private readonly auto = true) {}
  addTrack(track: unknown) { this.added.push(track); }
  createDataChannel(label: string) {
    const channel = { label, onopen: null, onmessage: null, closed: false, close() { this.closed = true; } } as NonNullable<FakePeer["channel"]> & { label: string };
    this.channel = channel;
    return channel;
  }
  async createOffer() { return { type: "offer", sdp: "v=0\r\nsecret-sdp-line\r\n" }; }
  async setLocalDescription() {}
  async setRemoteDescription(answer: { type: string; sdp: string }) {
    this.answer = answer;
    if (this.auto) queueMicrotask(() => this.connect());
  }
  connect() {
    this.become("connected");
    this.channel?.onopen?.();
  }
  become(state: string) {
    this.connectionState = state;
    this.onconnectionstatechange?.();
  }
  event(event: object) { this.channel?.onmessage?.({ data: JSON.stringify(event) }); }
  async getStats() { return new Map([["in", { type: "inbound-rtp", kind: "audio", audioLevel: this.level }]]); }
  close() { this.closed = true; this.connectionState = "closed"; }
}

/** `talk.client.*` as OpenClaw 2026.12.6 answers it. `refuseControl`: the provider will not lend the gateway its control channel. */
export function fakeTalkGateway({ refuseControl = false }: { refuseControl?: boolean } = {}) {
  let sessions = 0;
  const calls: { method: string; params: Record<string, unknown> }[] = [];
  const request = vi.fn(async (method: string, params: unknown): Promise<unknown> => {
    const asked = params as Record<string, unknown>;
    calls.push({ method, params: asked });
    if (method === "talk.client.create") {
      const control = (asked.capabilities as string[]).includes("gateway-control-v1");
      if (control && refuseControl) throw new Error('Realtime provider "openai" does not support gateway-control-v1 with its configured authentication');
      return {
        provider: "openai", transport: "webrtc", voiceSessionId: `vs-${++sessions}`, clientSecret: `ek_secret_${sessions}`,
        offerUrl: "/plugins/openai/realtime/calls", ...(control ? { clientControl: { owner: "gateway" } } : {}),
      };
    }
    if (method === "talk.client.say") return { accepted: true };
    return { ok: true };
  });
  const of = (method: string) => calls.filter((call) => call.method === method).map((call) => call.params);
  return { request, calls, of };
}
