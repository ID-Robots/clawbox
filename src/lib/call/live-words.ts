import { LIVE_LEVEL_POLL_MS, LIVE_SPEAKING_LEVEL } from "./engine-openclaw-live";

/**
 * What the assistant says in a live call, while it says it: one growing row a
 * sentence, and in it the words its voice is at.
 *
 * The provider sends the words in pieces of a word or two, each with a time on
 * the session's own clock, and the sound apart from them: nobody says which
 * piece is being heard. The two are put together where both are known, at the
 * moment the voice begins with the first piece of a row. That is right to a few
 * tenths of a second, so a PIECE is lit and never "this very word". A piece
 * without a time counts from its arrival; none is made up for it.
 */

export interface SpokenRow {
  id: number;
  /** The conversation the call is in. */
  sessionKey: string;
  text: string;
  /** Said up to here. */
  said: number;
  /** What the voice is at, from and to. Null while it is silent, and once the row is over. */
  now: readonly [from: number, to: number] | null;
  startedAt: number;
  /** Null while it is being said. */
  endedAt: number | null;
  /** The time its line has in the history, from an engine that files it there. */
  filedAt?: number;
}

interface CallOfWords {
  sessionKey: string;
  /** `CallEngine.outputLevel`. */
  level(): number;
  /** The engine never says that a sentence is over: silence does. */
  endsInSilence(): boolean;
}

/**
 * No sound for this long: nothing is lit. Short, because the browser's meter
 * reads on for about a third of a second after a voice that stopped, and so
 * bridges the breath between two words by itself.
 */
const SILENT_MS = 150;
/** And this long is the end of a sentence nobody declares over. */
const OVER_MS = 1_000;
/** The same where no sound was measured at all: the words may be ahead of it. */
const NEVER_HEARD_MS = 3_000;
/** A voice, and not a crackle on the line: those are over the engine's own limit for a tenth of a second at times. */
const VOICE_LEVEL = 3 * LIVE_SPEAKING_LEVEL;
/** A level this far below the loudest of the moment before is the meter's own fall, and no voice. */
const FALLING = 0.4;
const FALLING_OVER_MS = 160;
/** How far the two clocks may be out: a piece this close to where the voice stopped was still said. */
const CLOCK_SLACK_MS = 150;
/**
 * On the session's clock, from the last word of an answer that was talked over
 * to the first of the next: 1.6 s and more in eleven real calls, and at most
 * 0.8 s where the answer went on. Only words count: at an interruption the
 * provider sends a last blank or a full stop, late. The words are here less than
 * half a second before their sound, so a wrong cut loses none.
 */
const NEXT_ANSWER_MS = 1_200;
/** The words of an answer run on for about this long after the owner's first word over it. */
const OWNER_NEAR_MS = 1_000;
export const WORD = /[\p{L}\p{N}]/u;

export type LiveWords = ReturnType<typeof createLiveWords>;

export function createLiveWords() {
  let call: CallOfWords | null = null;
  let rows: readonly SpokenRow[] = [];
  /** `rows` as they were when one last came, ended or went: a chat renders for that, and only the row itself for every word. */
  let listed = rows;
  let ids = 0;
  const watchers = new Set<() => void>();
  let timer: ReturnType<typeof setInterval> | null = null;

  /** The pieces of the open row: where each begins in its text, and when on the session's clock. */
  let pieces: { from: number; startMs?: number }[] = [];
  let pieceAt = 0;
  /** This page's clock minus the session's, for what is heard. The same for a whole call, near enough. */
  let lag: number | null = null;
  /** The owner's latest word, on the session's clock. */
  let ownerAt: number | null = null;
  /** The time of the open row's last piece with a word in it. */
  let wordAt: number | null = null;
  let placed = false;
  let voiceSince: number | null = null;
  /** When the voice had begun that was still heard as the row before ended. */
  let voiceBefore: number | null = null;
  let soundAt = 0;
  /** When the sound began that is heard now. */
  let soundSince = 0;
  /** When the voice itself was last heard: the meter reads on after it. */
  let voiceAt = 0;
  let levels: { at: number; level: number }[] = [];

  const open = () => (rows.at(-1)?.endedAt === null ? rows.at(-1)! : null);
  const publish = (next: readonly SpokenRow[], isListed: boolean) => {
    rows = next;
    if (isListed) listed = next;
    for (const watcher of [...watchers]) watcher();
  };
  const put = (row: SpokenRow, isListed = false) => publish(rows.map((one) => (one.id === row.id ? row : one)), isListed);
  const rest = () => { if (timer) clearInterval(timer); timer = null; };

  const close = (row: SpokenRow, text: string, filedAt?: number) => {
    rest();
    voiceBefore = voiceSince;
    if (!text) publish(rows.filter((one) => one !== row), true);
    else put({ ...row, text, said: text.length, now: null, endedAt: Date.now(), filedAt }, true);
  };

  /** Another session has a clock of its own, and no voice yet. */
  const forget = () => {
    lag = null;
    ownerAt = null;
    voiceSince = null;
    voiceBefore = null;
    soundAt = 0;
    voiceAt = 0;
  };

  /** The first piece the voice had not come to when it stopped. */
  const unsaid = () => pieces.find(({ startMs }) => startMs !== undefined && lag !== null && startMs + lag > voiceAt + CLOCK_SLACK_MS);
  const spokenPart = (text: string) => text.slice(0, unsaid()?.from).trim();

  /**
   * The owner talked over the open row, and what comes now is the next answer.
   * Only their own words tell that from a pause: without them nothing is cut.
   */
  const brokenOff = (piece: string, startMs?: number) => {
    const last = pieces.at(-1)?.startMs;
    if (last === undefined || startMs === undefined) return false;
    if (startMs < last) return true;
    return WORD.test(piece) && wordAt !== null && ownerAt !== null && ownerAt > wordAt - OWNER_NEAR_MS && startMs - wordAt >= NEXT_ANSWER_MS;
  };

  const look = () => {
    const row = open();
    if (!row || !call) return;
    const now = Date.now();
    const level = call.level();
    levels = [...levels.filter(({ at }) => now - at <= FALLING_OVER_MS), { at: now, level }];
    if (level > VOICE_LEVEL) {
      if (now - soundAt >= SILENT_MS) soundSince = now;
      soundAt = now;
      if (level >= FALLING * Math.max(...levels.map((one) => one.level))) voiceAt = now;
    }
    if (voiceSince !== null && !placed && soundAt === now) {
      placed = true;
      const first = pieces[0].startMs;
      // The voice was there before its words, or its beginning was heard here.
      const began = voiceSince < row.startedAt && soundSince - row.startedAt <= SILENT_MS ? voiceSince : soundSince;
      // A voice that never paused since the row before began with that one: its clock still holds.
      if (first !== undefined && (lag === null || voiceSince !== voiceBefore)) lag = began - first;
    }
    if (voiceSince !== null && now - soundAt < SILENT_MS) {
      const at = pieces.findLastIndex(({ startMs }) => startMs === undefined || (lag !== null && startMs + lag <= now));
      const lit = at < 0 ? null : wholeWords(row.text, pieces[at].from, pieces[at + 1]?.from ?? row.text.length);
      if (lit && (lit[0] !== row.now?.[0] || lit[1] !== row.now[1])) put({ ...row, now: lit, said: Math.max(row.said, lit[1]) });
      return;
    }
    if (row.now) put({ ...row, now: null });
    const heard = soundAt >= row.startedAt;
    if (voiceSince === null && call.endsInSilence() && now - Math.max(soundAt, pieceAt) >= (heard ? OVER_MS : NEVER_HEARD_MS)) {
      close(row, heard ? spokenPart(row.text) : row.text.trim());
    }
  };

  return {
    subscribe(watcher: () => void) {
      watchers.add(watcher);
      return () => { watchers.delete(watcher); };
    },
    list: () => listed,
    row: (id: number) => rows.find((row) => row.id === id) ?? null,
    begin(next: CallOfWords) {
      call = next;
      forget();
      publish([], true);
    },
    /** The call is paused: what was being said is over, and it goes on in another session. */
    pause() {
      const row = open();
      if (row) close(row, call?.endsInSilence() ? spokenPart(row.text) : row.text.trim());
      forget();
    },
    /** The next piece of what is being said. */
    hear(piece: string, startMs?: number) {
      if (!call) return;
      const now = Date.now();
      let row = open();
      if (row && call.endsInSilence() && brokenOff(piece, startMs)) {
        close(row, spokenPart(row.text));
        row = null;
      }
      const text = row ? piece : piece.trimStart();
      if (!text) return;
      if (!row) {
        row = { id: ++ids, sessionKey: call.sessionKey, text: "", said: 0, now: null, startedAt: now, endedAt: null };
        pieces = [];
        wordAt = null;
        placed = false;
        publish([...rows, row], true);
        timer ??= setInterval(look, LIVE_LEVEL_POLL_MS);
      }
      pieces.push({ from: row.text.length, startMs });
      if (WORD.test(piece)) wordAt = startMs ?? wordAt;
      pieceAt = now;
      put({ ...row, text: row.text + text });
    },
    /** The owner said a word, at this time on the session's clock. */
    owner(startMs?: number) { ownerAt = startMs ?? ownerAt; },
    /** The voice begins, or has fallen silent. */
    voice(on: boolean) { voiceSince = on ? voiceSince ?? Date.now() : null; },
    /** The sentence is over, and this is what was said of it. */
    finish(text: string, filedAt?: number) {
      const row = open();
      if (row) close(row, text, filedAt);
    },
    /** The call is over. A line on its way into the history stays until it is there; the rest has the call's card. */
    end() {
      rest();
      call = null;
      publish(rows.filter((row) => row.filedAt !== undefined), true);
    },
    drop(gone: (row: SpokenRow) => boolean) {
      if (rows.some(gone)) publish(rows.filter((row) => !gone(row)), true);
    },
  };
}

/** A piece can begin or end inside a word: the whole of it is lit. Null when there is no word in it. */
function wholeWords(text: string, from: number, to: number): [number, number] | null {
  const head = text.slice(from, to).search(/\S/);
  if (head < 0) return null;
  const start = head > 0 ? from + head : text.slice(0, from).search(/\S*$/);
  const end = text.slice(0, to).trimEnd().length;
  return [start, end < to ? end : to + text.slice(to).search(/\s|$/)];
}
