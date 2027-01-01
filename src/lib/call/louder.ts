/**
 * A call louder than the browser plays it, for the Louder button.
 *
 * Phones already play a page with an open microphone through the loudspeaker,
 * and hardly any browser lets a page pick an output there: what is left to turn
 * up is the sound itself, above the 100% an audio element ends at. So the voice
 * goes through a limiter, which holds its peaks down, and a gain.
 *
 * The call's own element is never rerouted, only muted, and keeps the time:
 * switched off, or while the browser holds the audio context back, it is heard
 * exactly as it would be without all this.
 */

/**
 * Set together, by measuring speech and the loudest sound there is: the limiter
 * adds about 7 dB of its own at this threshold (Web Audio's automatic make-up
 * gain), and what comes out of it leaves room for `gain` and no more.
 */
const LIMITER = { threshold: -12, knee: 0, ratio: 20, attack: 0.001, release: 0.1 } as const;
const GAIN = 1.3;

const contextClass = () => window.AudioContext ?? (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;

/** What the voice goes into: the limiter, and behind it the gain. */
export function louderChain(context: BaseAudioContext): AudioNode {
  const limiter = context.createDynamicsCompressor();
  for (const name of ["threshold", "knee", "ratio", "attack", "release"] as const) limiter[name].value = LIMITER[name];
  const gain = context.createGain();
  gain.gain.value = GAIN;
  limiter.connect(gain);
  gain.connect(context.destination);
  return limiter;
}

/** Null where the browser has no such thing or refuses it, as to a page that has too many: a call at its usual volume is still a call. */
function openWay(clip: HTMLAudioElement): { context: AudioContext; chain: AudioNode } | null {
  let context: AudioContext | undefined;
  try {
    context = new (contextClass()!)();
    const chain = louderChain(context);
    context.createMediaElementSource(clip).connect(chain);
    return { context, chain };
  } catch {
    void context?.close().catch(() => {});
    return null;
  }
}

/** Whether the browser opens the louder way at all: tried, and closed again. */
export function canRaiseVolume(): boolean {
  const way = openWay(new Audio());
  void way?.context.close().catch(() => {});
  return way !== null;
}

/** Plays what `output` plays, louder, until the returned function is called; null when the browser refuses. Both kinds of call: a live one's stream, a simple one's clips. */
export function raiseVolume(output: HTMLAudioElement): (() => void) | null {
  const clip = new Audio();
  const way = openWay(clip);
  if (!way) return null;
  const { context, chain } = way;
  let stream: MediaStreamAudioSourceNode | null = null;

  const quiet = () => {
    stream?.disconnect();
    stream = null;
    clip.pause();
  };
  const asBefore = () => {
    quiet();
    output.muted = false;
  };
  const follow = () => {
    quiet();
    if (context.state !== "running") {
      output.muted = false;
      void context.resume().catch(() => {});
      return;
    }
    if (output.srcObject) {
      stream = context.createMediaStreamSource(output.srcObject as MediaStream);
      stream.connect(chain);
    } else if (output.src) {
      clip.src = output.src;
      clip.currentTime = output.currentTime;
      // A clip that ended or was talked over meanwhile was only cut short.
      clip.play().catch((err: unknown) => { if ((err as Error)?.name !== "AbortError") asBefore(); });
    } else return;
    output.muted = true;
  };
  // At its end the clip here is a few milliseconds behind: it says its last sound by itself.
  const onPause = () => { if (!output.ended) quiet(); };
  const onState = () => {
    if (context.state !== "running") asBefore();
    else if (!output.paused) follow();
  };
  output.addEventListener("play", follow);
  output.addEventListener("pause", onPause);
  context.addEventListener("statechange", onState);
  if (output.paused) void context.resume().catch(() => {});
  else follow();

  return () => {
    output.removeEventListener("play", follow);
    output.removeEventListener("pause", onPause);
    context.removeEventListener("statechange", onState);
    asBefore();
    void context.close().catch(() => {});
  };
}
