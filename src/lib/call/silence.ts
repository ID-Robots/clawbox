import { WORD } from "./live-words";

/**
 * A forgotten call pauses by itself (TASK-4114): how long the owner has said
 * nothing, the sign shortly before, and the moment it is long enough. The shell
 * (`src/hooks/useCall.ts`) has one for every line it opens.
 *
 * ONLY WORDS BREAK A SILENCE. How loud a room is says nothing about whether
 * somebody is there, so what counts is what was written down: a fan, a door and
 * a cough leave no words. Somebody else's talk does, and is taken for the
 * owner's: `CALL_MAX_MS` still ends a call that a television keeps open.
 */

/** What Settings offers; 0 is off. */
export const CALL_SILENCE_MINUTES = [0, 5, 10] as const;
export type CallSilenceMinutes = (typeof CALL_SILENCE_MINUTES)[number];
export const DEFAULT_CALL_SILENCE_MINUTES: CallSilenceMinutes = 5;
export function isCallSilenceMinutes(value: unknown): value is CallSilenceMinutes {
  return (CALL_SILENCE_MINUTES as readonly unknown[]).includes(value);
}

/** The sign is there for this long before the pause. */
export const CALL_SILENCE_SIGN_MS = 30_000;
/** Somebody speaks as the time is up: the pause waits this long at most for the words, which may still have to be written down. */
export const CALL_SILENCE_WORDS_MS = 60_000;
const LOOK_MS = 1_000;

/** How a transcription writes down what was no speech: "[Music]", "(wind blowing)", "*coughs*". */
const SOUNDS = /\[[^\]]*\]|\([^)]*\)|（[^）]*）|【[^】]*】|\*[^*]*\*/g;
/** One that has only begun: "[Mus". */
const SOUND_BEGUN = /[[(（【*][\s\S]*$/;
/** `whole`: false while more of the text may come. */
export const hasWords = (text: string, whole = true): boolean => {
  const said = text.replace(SOUNDS, "");
  return WORD.test(whole ? said : said.replace(SOUND_BEGUN, ""));
};

export interface SilenceWatch {
  /** The assistant begins to speak, or has stopped. */
  voice(on: boolean): void;
  /** A word, or a press: the count starts again. */
  heard(): void;
  stop(): void;
}

/** By the clock and not by counting looks: a browser slows a hidden tab's timers down. */
export function createSilenceWatch(call: {
  /** 0: never. The setting can change while the call is up. */
  limitMs(): number;
  /** The assistant works on what was asked for in the call, or has the answer still to say (`CallEngine.awaited`). */
  awaited(): boolean;
  /** `CallEngine.hearing`. */
  hearing(): boolean;
  onSign(on: boolean): void;
  onOver(): void;
}): SilenceWatch {
  let limit = call.limitMs();
  let speaking = false;
  let silent = 0;
  let at = Date.now();
  let worked = false;
  let sign = false;

  const show = (on: boolean) => { if (on !== sign) { sign = on; call.onSign(on); } };
  const heard = () => { silent = 0; at = Date.now(); show(false); };
  /** The assistant's own voice holds the count; work the owner waits for begins it anew, from its result on. */
  const count = () => {
    const now = Date.now();
    const works = call.awaited();
    // What has gone by since the last look is the work's: the computer may have slept.
    if (works || worked) silent = 0;
    else if (!speaking) silent += now - at;
    worked = works;
    at = now;
    show(limit > 0 && !speaking && silent >= limit - CALL_SILENCE_SIGN_MS);
  };
  const stop = () => { clearInterval(timer); show(false); };
  const timer = setInterval(() => {
    // Another choice counts from now on, or the pause could come without its sign.
    if (limit !== call.limitMs()) { limit = call.limitMs(); heard(); }
    count();
    if (!limit || silent < limit || (silent < limit + CALL_SILENCE_WORDS_MS && call.hearing())) return;
    stop();
    call.onOver();
  }, LOOK_MS);

  return { voice(on) { count(); speaking = on; count(); }, heard, stop };
}
