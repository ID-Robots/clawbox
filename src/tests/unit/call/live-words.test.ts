import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createLiveWords, type LiveWords } from "@/lib/call/live-words";

/** The words of a call against its voice: what is lit, what counts as said, and what a row becomes. */

let level = 0;
let words: LiveWords;
const begin = (endsInSilence = false) => words.begin({ sessionKey: "main", level: () => level, endsInSilence: () => endsInSilence });
/** The voice as the engine tells it: the level at once, its state 400 ms after the last sound. */
const loud = () => { level = 0.1; words.voice(true); };
const row = () => words.list().map(({ id }) => words.row(id)!).at(-1)!;
const lit = () => { const { now, text } = row(); return now && text.slice(...now); };
const ahead = () => row().text.slice(row().said);
const after = (ms: number) => vi.advanceTimersByTime(ms);

beforeEach(() => { vi.useFakeTimers({ now: 1_000_000 }); level = 0; words = createLiveWords(); begin(); });
afterEach(() => vi.useRealTimers());

describe("the light", () => {
  it("waits for the voice, then follows the pieces by their own times", () => {
    words.hear("Добро ", 5_000);
    words.hear("утро, ", 5_400);
    words.hear("Иван", 5_800);
    after(300);
    expect(lit()).toBeNull();
    expect(ahead()).toBe("Добро утро, Иван");
    loud();
    after(100);
    expect(lit()).toBe("Добро");
    expect(ahead()).toBe(" утро, Иван");
    after(400);
    expect(lit()).toBe("утро,");
    after(400);
    expect(lit()).toBe("Иван");
    expect(ahead()).toBe("");
  });

  it("keeps the clock of a voice that was heard before its words came", () => {
    loud();
    after(500);
    words.hear("One ", 2_000);
    words.hear("two ", 2_400);
    words.hear("three", 2_800);
    after(50);
    expect(lit()).toBe("two");
  });

  it.each([["with the words there", 0], ["before the words", 80]])("does not set the clock by a crackle on the line before the voice, %s", (_when, wordsAfter) => {
    level = 0.015;
    words.voice(true);
    after(wordsAfter);
    words.hear("One ", 5_000);
    words.hear("two", 5_600);
    after(100 - wordsAfter);
    level = 0;
    after(350);
    loud();
    after(100);
    expect(lit()).toBe("One");
    after(400);
    expect(lit()).toBe("One");
    after(200);
    expect(lit()).toBe("two");
  });

  it("sets the clock anew with a voice that paused before the row, and keeps it with one that did not", () => {
    loud();
    after(2_000);
    words.hear("One.", 5_000);
    after(50);
    words.finish("One.");
    // Went on without a pause: it did not begin with this row.
    words.hear("Two ", 7_100);
    words.hear("three.", 8_000);
    after(50);
    expect(lit()).toBe("Two");
    words.finish("Two three.");
    words.voice(false);
    after(1_000);
    words.hear("Four ", 12_000);
    words.hear("five.", 12_500);
    loud();
    after(100);
    expect(lit()).toBe("Four");
    after(500);
    expect(lit()).toBe("five.");
  });

  it("lights whole words where a piece begins or ends inside one", () => {
    words.hear("Поздрав", 0);
    words.hear("ления", 400);
    words.hear(" !", 800);
    loud();
    after(100);
    expect(lit()).toBe("Поздравления");
    after(400);
    expect(lit()).toBe("Поздравления");
    after(400);
    expect(lit()).toBe("!");
  });

  it("makes no time up for a piece that has none: it counts from its arrival", () => {
    loud();
    words.hear("One ");
    after(50);
    expect(lit()).toBe("One");
    words.hear("two");
    after(50);
    expect(lit()).toBe("two");
  });

  it("is out while the voice is silent, and nothing more counts as said", () => {
    words.hear("One ", 0);
    words.hear("two", 1_000);
    loud();
    after(300);
    level = 0;
    after(300);
    expect(lit()).toBeNull();
    after(2_000);
    expect(ahead()).toBe(" two");
  });
});

describe("the end of a row", () => {
  it("is what the engine says was said, with the time it is filed under", () => {
    words.hear("That is the wrong answer", 0);
    loud();
    after(100);
    words.finish("That is", 1_234);
    expect(row()).toMatchObject({ text: "That is", now: null, filedAt: 1_234, endedAt: Date.now() });
    words.hear("Next", 3_000);
    expect(words.list()).toHaveLength(2);
    words.finish("");
    expect(words.list()).toHaveLength(1);
  });

  it("ignores a finished line that was never heard in pieces: another engine's answer is in the chat already", () => {
    words.finish("It is ten past six.");
    expect(words.list()).toEqual([]);
  });

  it("is silence on an engine that does not say so, without what the voice never came to", () => {
    begin(true);
    words.hear("It is ten ", 0);
    words.hear("past six ", 400);
    words.hear("in Sofia.", 2_000);
    loud();
    after(600);
    level = 0;
    after(400);
    words.voice(false);
    expect(row().endedAt).toBeNull();
    after(1_000);
    expect(row()).toMatchObject({ text: "It is ten past six", now: null });
    expect(row().endedAt).not.toBeNull();
  });

  it("does not count a piece the voice stopped just short of", () => {
    begin(true);
    words.hear("One two ", 0);
    words.hear("three", 1_000);
    loud();
    after(750);
    level = 0;
    words.voice(false);
    after(1_200);
    expect(row()).toMatchObject({ text: "One two" });
  });

  it("does not take a crackle on the line for the voice", () => {
    begin(true);
    words.hear("One two ", 0);
    words.hear("three", 1_000);
    loud();
    after(600);
    level = 0;
    after(450);
    level = 0.015;
    after(100);
    expect(lit()).toBeNull();
    level = 0;
    words.voice(false);
    after(1_200);
    expect(row()).toMatchObject({ text: "One two" });
  });

  it("does not take the meter that reads on for the voice", () => {
    begin(true);
    words.hear("One two ", 0);
    words.hear("three", 750);
    loud();
    level = 0.4;
    after(500);
    // As Chrome reads after a voice that stopped: a quarter of it is left every 100 ms.
    for (const next of [0.1, 0.025, 0.006, 0]) { level = next; after(100); }
    words.voice(false);
    after(1_200);
    expect(row()).toMatchObject({ text: "One two" });
  });

  // As recorded on the real service: pieces on a 200 ms grid of the session's clock, each here about 0.36 s before its sound.
  const play = (events: [at: number, run: () => void][], sound: [from: number, to: number][]) => {
    begin(true);
    const todo = events.toSorted(([a], [b]) => a - b);
    const lights = new Set<string | null>();
    let speaking = false;
    let heardAt = 0;
    for (let at = -1_000; at < sound.at(-1)![1] + 4_000; at += 10) {
      while (todo.length && todo[0][0] <= at) todo.shift()![1]();
      const on = sound.some(([from, to]) => at >= from && at < to);
      level = on ? 0.1 : 0;
      if (on) heardAt = at;
      if (on !== speaking && (on || at - heardAt > 400)) words.voice(speaking = on);
      after(10);
      if (words.list().length) lights.add(lit());
    }
    return { rows: words.list().map(({ id }) => words.row(id)!.text), lights };
  };
  const piece = (text: string, at: number, lead: number): [number, () => void] => [at - lead, () => words.hear(text, at)];
  const owner = (at: number): [number, () => void] => [at + 380, () => words.owner(at)];

  it.each([200, 300, 400, 500, 700, 900])("loses no word to a pause of %i ms", (pause) => {
    for (const asked of [[], [owner(-200), owner(0)]]) for (const lead of [250, 350, 450]) for (const late of [-200, 0, 200, 300]) {
      const back = Math.round((800 + pause - late) / 200) * 200;
      const { rows } = play([
        ...["One ", "two ", "three ", "four, "].map((text, i) => piece(text, i * 200, lead)),
        ...["five ", "six ", "seven."].map((text, i) => piece(text, back + i * 200, lead)), ...asked,
      ], [[0, 800], [800 + pause, 1_600 + pause]]);
      expect(rows.join(" "), `lead ${lead}, late ${late}`).toBe("One two three four, five six seven.");
    }
  });

  it.each([1_200, 1_600, 2_400])("cuts what was not said when the owner talks over it, and takes the next answer, %i ms on, for a new row", (jump) => {
    for (const lead of [250, 350, 450]) for (const ahead of [200, 400, 600]) for (const late of [-100, 0, 200, 400]) {
      const last = 800 + ahead;
      const said = ["One ", "two ", "three ", "four "].map((text, i) => piece(text, i * 200, lead));
      const unsaid = Array.from({ length: ahead / 200 }, (_, i) => piece(`unsaid${i} `, 1_000 + i * 200, lead));
      const { rows, lights } = play([
        ...said, ...unsaid, owner(200), owner(800), piece("Okay, ", last + jump, lead), piece("stopping.", last + jump + 200, lead),
      ], [[0, 800], [last + jump + late, last + jump + late + 700]]);
      expect(rows, `lead ${lead}, ahead ${ahead}, late ${late}`).toEqual(["One two three four", "Okay, stopping."]);
      expect([...lights].filter((one) => one?.startsWith("unsaid"))).toEqual([]);
    }
  });

  it.each([" ", "."])("counts from the last word, and not from a late %j the provider sends when it is talked over", (late) => {
    const { rows } = play([
      ...["One ", "two ", "three ", "four"].map((text, i) => piece(text, i * 200, 360)),
      owner(1_200), piece(late, 1_400, 360), piece("Okay.", 2_400, 360),
    ], [[0, 900], [2_400, 2_900]]);
    expect(rows).toEqual(["One two three four", "Okay."]);
  });

  it("does not cut the first words of an answer, whatever the clock of the one before says", () => {
    const { rows } = play([
      piece("Four.", 0, 360), owner(17_000), piece("The sea ", 17_100, 1_200), piece("whispers.", 17_300, 450),
    ], [[0, 400], [17_900, 18_600]]);
    expect(rows).toEqual(["Four.", "The sea whispers."]);
  });

  it("goes on with the same row after a breath, also where the text is ahead of the voice", () => {
    begin(true);
    words.hear("One, ", 0);
    words.hear("two ", 1_300);
    loud();
    after(500);
    level = 0;
    after(400);
    words.voice(false);
    after(200);
    words.hear("three.", 1_700);
    after(200);
    loud();
    after(900);
    level = 0;
    after(400);
    words.voice(false);
    after(3_500);
    expect(words.list().map(({ id }) => words.row(id)!.text)).toEqual(["One, two three."]);
  });

  it("keeps the words where no sound can be measured", () => {
    begin(true);
    words.hear("Hello.", 0);
    after(2_900);
    expect(row().endedAt).toBeNull();
    after(200);
    expect(row()).toMatchObject({ text: "Hello." });
    expect(row().endedAt).not.toBeNull();
  });

  it("is a pause of the call, on either kind of engine; the next session's clock is its own", () => {
    for (const endsInSilence of [false, true]) {
      begin(endsInSilence);
      words.hear("One moment", 90_000);
      loud();
      after(100);
      words.pause();
      expect(row()).toMatchObject({ text: "One moment", now: null });
      expect(row().endedAt).not.toBeNull();
      level = 0;
      after(5_000);
      words.hear("Back", 0);
      loud();
      after(100);
      expect(words.list()).toHaveLength(2);
      expect(lit()).toBe("Back");
      level = 0;
      words.voice(false);
    }
  });

  it("leaves only a line on its way into the history once the call is over", () => {
    words.hear("Filed.", 0);
    words.finish("Filed.", 77);
    words.hear("Cut off by the hang-up", 2_000);
    words.end();
    expect(words.list().map(({ text }) => text)).toEqual(["Filed."]);
    after(5_000);
    begin();
    expect(words.list()).toEqual([]);
  });
});

it("tells the chat of a row that comes or goes, and not of every word", () => {
  words.hear("One ", 0);
  const list = words.list();
  loud();
  words.hear("two", 300);
  after(400);
  expect(lit()).toBe("two");
  expect(words.list()).toBe(list);
});
