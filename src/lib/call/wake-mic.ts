import { WAKE_RATE } from "./wake-detector";

/** The microphone as the detector wants it: 16 kHz, one channel, 80 ms at a time. */

/** Sound that has not started by then is waiting for a press. */
const START_MS = 1_000;
/** The microphone is on while its small script is fetched: not for longer than this. */
const SCRIPT_MS = 30_000;

export interface WakeMic {
  /** Where the chunks come out. Hand it to a worker, or listen here. */
  chunks: MessagePort;
  /** The browser waits for a press on the page before it lets sound through. */
  waiting: boolean;
  resume(): Promise<void>;
  /** The microphone is off when this returns. */
  stop(): void;
}

/**
 * `lost`: the microphone was unplugged. `signal` turns it off at once, also while it is still opening.
 * Throws what the browser throws when there is none, or it is refused.
 */
export async function openWakeMic(lost: () => void, signal: AbortSignal): Promise<WakeMic> {
  // No echo or noise removal: it costs as much as the listening, and the models know rooms.
  const stream = await navigator.mediaDevices.getUserMedia({
    audio: { channelCount: 1, echoCancellation: false, noiseSuppression: false, autoGainControl: true },
  });
  let opened: AudioContext | null = null;
  const stop = () => {
    for (const track of stream.getTracks()) track.stop();
    void opened?.close().catch(() => {});
  };
  signal.addEventListener("abort", stop, { once: true });
  try {
    // Allowed only after it was given up.
    signal.throwIfAborted();
    // Without a sink nothing is played, so no sound device is kept awake for it.
    const context = opened = new AudioContext({ sampleRate: WAKE_RATE, sinkId: { type: "none" } } as AudioContextOptions);
    for (const track of stream.getAudioTracks()) track.addEventListener("ended", lost);
    let late: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      context.audioWorklet.addModule(new URL("./wake-mic.worklet.js", import.meta.url)),
      new Promise((_, refuse) => { late = setTimeout(() => refuse(new Error("worklet")), SCRIPT_MS); }),
    ]).finally(() => clearTimeout(late));
    const { port1, port2 } = new MessageChannel();
    const node = new AudioWorkletNode(context, "clawbox-wake-mic", { numberOfOutputs: 0 });
    node.port.postMessage(port2, [port2]);
    context.createMediaStreamSource(stream).connect(node);
    // Refused until a press, `resume` neither answers nor fails.
    await Promise.race([context.resume(), new Promise((done) => setTimeout(done, START_MS))]);
    return { chunks: port1, waiting: context.state !== "running", resume: () => context.resume(), stop };
  } catch (err) {
    stop();
    throw err;
  }
}
