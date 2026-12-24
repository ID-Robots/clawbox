import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Page } from "@playwright/test";
import { installClawboxMocks } from "./clawbox";

/**
 * A box a call can be placed on without a gateway, a provider or a voice: a
 * gateway socket that answers `talk.client.*`, a peer connection that connects
 * on any answer, and the microphones the page was given, so a spec can see
 * whether they were let go of.
 */

export interface FakeCallWindow {
  __sockets: { push(frame: unknown): void; close(): void }[];
  /** How loud the assistant is on the fake line. */
  __level: number;
  /** The call's own channel to the provider. */
  __channel: { onopen: (() => void) | null; onmessage: ((message: { data: string }) => void) | null; close(): void } | null;
  __mics: MediaStream[];
  /** Every request over the socket, in order. */
  __requests: { method: string; params: Record<string, unknown> }[];
}

const T0 = Date.now();
const text = (value: string) => [{ type: "text", text: value }];
const HISTORY = [
  { role: "user", content: text("Remind me to water the plants at six."), timestamp: T0 - 420_000 },
  { role: "assistant", content: text("Done. I'll remind you at 18:00 today."), timestamp: T0 - 415_000 },
];

export async function installFakeCallWorld(page: Page, readiness: Record<string, unknown> = {}, answer = "") {
  await page.addInitScript(([history, reply]) => {
    const w = window as unknown as FakeCallWindow & Record<string, unknown>;
    w.__sockets = [];
    w.__level = 0;
    w.__channel = null;
    w.__mics = [];
    w.__requests = [];
    class FakeSocket extends EventTarget {
      static CONNECTING = 0;
      static OPEN = 1;
      static CLOSING = 2;
      static CLOSED = 3;
      readyState = 0;
      onopen: ((event: Event) => void) | null = null;
      onmessage: ((event: MessageEvent) => void) | null = null;
      onclose: ((event: Event) => void) | null = null;
      onerror: ((event: Event) => void) | null = null;
      constructor() {
        super();
        w.__sockets.push(this);
        this.addEventListener("open", (event) => this.onopen?.(event));
        this.addEventListener("message", (event) => this.onmessage?.(event as MessageEvent));
        this.addEventListener("close", (event) => this.onclose?.(event));
        setTimeout(() => {
          this.readyState = 1;
          this.dispatchEvent(new Event("open"));
          setTimeout(() => this.push({ type: "event", event: "connect.challenge", payload: { nonce: "test-nonce" } }), 30);
        }, 10);
      }
      push(frame: unknown) { this.dispatchEvent(new MessageEvent("message", { data: JSON.stringify(frame) })); }
      close() { this.readyState = 3; this.dispatchEvent(new CloseEvent("close", { code: 1006 })); }
      send(raw: string) {
        const { id, method, params } = JSON.parse(raw);
        w.__requests.push({ method, params });
        const ok = (payload: unknown) => setTimeout(() => this.push({ type: "res", id, ok: true, payload }), 5);
        switch (method) {
          case "connect": return ok({ snapshot: { sessionDefaults: { mainSessionKey: "main" } } });
          case "chat.history": return ok({ messages: history });
          case "chat.send":
            ok({ runId: params.idempotencyKey, status: "started" });
            setTimeout(() => this.push({ type: "event", event: "chat", payload: {
              sessionKey: params.sessionKey, runId: params.idempotencyKey, state: "final", message: { role: "assistant", content: [{ type: "text", text: reply }] },
            } }), 300);
            return;
          case "talk.client.create": return ok({
            provider: "openai", transport: "webrtc", voiceSessionId: "vs-1", clientSecret: "one-use",
            offerUrl: "/plugins/openai/realtime/calls",
          });
          default: return ok({ ok: true });
        }
      }
    }
    w.WebSocket = FakeSocket;
    w.RTCPeerConnection = class {
      connectionState = "new";
      onconnectionstatechange: (() => void) | null = null;
      ontrack: unknown = null;
      addTrack() {}
      channel: FakeCallWindow["__channel"] = null;
      createDataChannel() { return (this.channel = w.__channel = { onopen: null, onmessage: null, close() {} }); }
      async createOffer() { return { type: "offer", sdp: "v=0" }; }
      async setLocalDescription() {}
      async setRemoteDescription() { this.connectionState = "connected"; setTimeout(() => { this.onconnectionstatechange?.(); this.channel?.onopen?.(); }, 5); }
      async getStats() { return new Map([["in", { type: "inbound-rtp", kind: "audio", audioLevel: w.__level }]]); }
      close() { this.connectionState = "closed"; }
    };
    const devices = navigator.mediaDevices;
    const ask = devices?.getUserMedia.bind(devices);
    if (ask) devices.getUserMedia = async (constraints) => { const mic = await ask(constraints); w.__mics.push(mic); return mic; };
  }, [HISTORY, answer] as const);
  await installClawboxMocks(page, {
    // The call's own clocks — 20 s to connect, 30 min at most — must run at their real speed.
    timeoutCapMs: 86_400_000,
    initialSetup: { setup_complete: true, wifi_configured: true, update_completed: true, password_configured: true, local_ai_configured: true, ai_model_configured: true },
    chatFacts: { onboardingArmed: false },
  });
  await page.route("**/setup-api/call/readiness**", (route) => route.fulfill({ json: {
    engine: "openclaw-live", reason: null, pending: false, preference: "auto", voice: "cove",
    available: { "openclaw-live": true, simple: true }, liveSupported: true, assistantName: "Clawby", ...readiness,
  } }));
}

/** A frame from the gateway, on every socket the page has. */
export function gatewayEvent(page: Page, event: string, payload: unknown) {
  return page.evaluate(([name, body]) => {
    for (const socket of (window as unknown as FakeCallWindow).__sockets) socket.push({ type: "event", event: name, payload: body });
  }, [event, payload] as const);
}

/** An event of the provider, on the call's own channel. */
export function providerEvent(page: Page, event: unknown) {
  return page.evaluate((body) => { (window as unknown as FakeCallWindow).__channel?.onmessage?.({ data: JSON.stringify(body) }); }, event);
}

export function assistantLevel(page: Page, level: number) {
  return page.evaluate((value) => { (window as unknown as FakeCallWindow).__level = value; }, level);
}

/** The state of every microphone track the page ever got. */
export function micTracks(page: Page) {
  return page.evaluate(() => (window as unknown as FakeCallWindow).__mics.flatMap((mic) => mic.getTracks()).map((track) => track.readyState));
}

export function requested(page: Page, method: string) {
  return page.evaluate((name) => (window as unknown as FakeCallWindow).__requests.filter((r) => r.method === name).map((r) => r.params), method);
}

/**
 * Sound as a voice makes it, near enough for a level meter behind the browser's
 * own noise suppression: a gliding tone with overtones, in syllables, between
 * silences.
 */
export function voiceWav(spans: readonly { quietMs?: number; voiceMs?: number }[]): Buffer {
  const rate = 48_000;
  const samples: number[] = [];
  let phase = 0;
  for (const { quietMs = 0, voiceMs = 0 } of spans) {
    for (let i = 0; i < (quietMs * rate) / 1000; i++) samples.push(0);
    for (let i = 0; i < (voiceMs * rate) / 1000; i++) {
      const t = i / rate;
      phase += (2 * Math.PI * (150 + 50 * Math.sin(2 * Math.PI * 1.3 * t))) / rate;
      const syllable = Math.max(0, Math.sin(2 * Math.PI * 3.5 * t)) ** 0.5 * 0.8 + 0.2;
      let sample = 0;
      for (let k = 1; k <= 12; k++) sample += Math.sin(k * phase) / k;
      samples.push(sample * syllable * 0.35);
    }
  }
  const wav = Buffer.alloc(44 + samples.length * 2);
  wav.write("RIFF", 0); wav.writeUInt32LE(36 + samples.length * 2, 4); wav.write("WAVEfmt ", 8);
  wav.writeUInt32LE(16, 16); wav.writeUInt16LE(1, 20); wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(rate, 24); wav.writeUInt32LE(rate * 2, 28); wav.writeUInt16LE(2, 32); wav.writeUInt16LE(16, 34);
  wav.write("data", 36); wav.writeUInt32LE(samples.length * 2, 40);
  samples.forEach((sample, i) => wav.writeInt16LE(Math.round(Math.max(-1, Math.min(1, sample)) * 32_767), 44 + i * 2));
  return wav;
}

/** Chrome's flags for a microphone that "hears" `wav` once, from the moment the page opens it. */
export function fakeMicrophone(wav: Buffer): string[] {
  // The flag needs a path before any test starts: a folder of this process's own, gone when it ends.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "clawbox-e2e-voice-"));
  process.once("exit", () => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, "voice.wav");
  fs.writeFileSync(file, wav, { flag: "wx", mode: 0o600 });
  return ["--use-fake-ui-for-media-stream", "--use-fake-device-for-media-stream", `--use-file-for-fake-audio-capture=${file}%noloop`];
}
