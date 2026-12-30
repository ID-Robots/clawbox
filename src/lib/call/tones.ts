/**
 * The sounds of a voice call: a short rising pair when it is dialled, a
 * falling one when it is over, and the ring of one that comes in. Drawn in the browser, quiet, and never waited
 * for: a page that cannot play them places and ends calls just the same.
 */

/** The notes, in Hz, one after another. */
export const CALL_TONES = { dial: [440, 587], end: [392, 294], ring: [587, 740, 587, 740] } as const;
const RING_EVERY_MS = 2_500;
const NOTE_S = 0.12;
const FADE_S = 0.015;
const LOUDNESS = 0.05;

export interface CallTones {
  dial(): void;
  /** Rings until the returned function is called, which gives the sound output back. */
  ring(): () => void;
  /** The engine is about to listen: whatever still sounds stops, so it hears the owner alone. */
  hush(): void;
  /** After this there is nothing left to play, and the sound output is given back. */
  end(): void;
}

/** One call's sounds. Made in the press itself, while the browser still allows sound. */
export function createCallTones(): CallTones {
  let context: AudioContext | null = null;
  let playing: GainNode | null = null;
  const quietly = (play: () => void) => { try { play(); } catch { /* a call without its sound is still a call */ } };
  const hush = () => quietly(() => {
    if (!context || !playing) return;
    playing.gain.cancelScheduledValues(context.currentTime);
    playing.gain.setTargetAtTime(0, context.currentTime, FADE_S / 3);
    playing = null;
  });
  const play = (notes: readonly number[]) => quietly(() => {
    const Context = window.AudioContext ?? (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!Context) return;
    context ??= new Context();
    if (context.state === "suspended") void context.resume().catch(() => {});
    const loud = context.createGain();
    loud.connect(context.destination);
    playing = loud;
    const from = context.currentTime;
    loud.gain.setValueAtTime(0, from);
    notes.forEach((hz, i) => {
      const at = from + i * NOTE_S;
      loud.gain.linearRampToValueAtTime(LOUDNESS, at + FADE_S);
      loud.gain.setValueAtTime(LOUDNESS, at + NOTE_S - FADE_S);
      loud.gain.linearRampToValueAtTime(0, at + NOTE_S);
      const note = context!.createOscillator();
      note.frequency.value = hz;
      note.connect(loud);
      note.start(at);
      note.stop(at + NOTE_S);
    });
  });
  return {
    dial: () => play(CALL_TONES.dial),
    ring() {
      play(CALL_TONES.ring);
      const again = setInterval(() => {
        // Not allowed to sound yet: one ring waits for that, not all of them at once.
        if (context?.state === "suspended") void context.resume().catch(() => {});
        else play(CALL_TONES.ring);
      }, RING_EVERY_MS);
      return () => {
        clearInterval(again);
        void context?.close().catch(() => {});
        context = null;
      };
    },
    hush,
    end() {
      hush();
      play(CALL_TONES.end);
      const done = context;
      context = null;
      if (done) setTimeout(() => void done.close().catch(() => {}), 1_000);
    },
  };
}
