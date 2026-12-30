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
const texts = () => words.list().map(({ id }) => words.row(id)!.text);
/** What happens at which moment, from now on. */
const play = (steps: [number, () => void][]) => {
  let at = 0;
  for (const [when, step] of steps.sort(([a], [b]) => a - b)) { after(when - at); at = when; step(); }
};
const quiet = () => { level = 0; };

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
    words.hear("three", 700);
    loud();
    level = 0.4;
    after(500);
    // As Chrome reads after a voice that stopped: a quarter of it is left every 100 ms.
    for (const next of [0.1, 0.04, 0.006, 0]) { level = next; after(100); expect(lit()).not.toBe("three"); }
    words.voice(false);
    after(1_200);
    expect(row()).toMatchObject({ text: "One two" });
  });

  // Interrupted after "One", with more of the text there already; the next answer comes before a second of silence is over.
  it.each([
    ["two ", 1_000, "three.", 2_000, 700],
    ["two ", 1_000, "three.", 2_000, 900],
    ["two", 900, ".", 1_000, 700],
  ])("takes the next answer for a new row, however soon it comes (%s%i, %s%i, after %i ms)", (second, secondAt, third, thirdAt, gap) => {
    begin(true);
    words.hear("One ", 0);
    words.hear(second, secondAt);
    words.hear(third, thirdAt);
    loud();
    after(600);
    level = 0;
    after(400);
    words.voice(false);
    after(gap - 400);
    words.hear("Fine.", 600 + gap);
    loud();
    after(500);
    level = 0;
    after(400);
    words.voice(false);
    after(3_500);
    expect(texts()).toEqual(["One", "Fine."]);
  });

  // Cut at 600 ms. The next answer's sound is `gap` later, its text `lead` after that sound or before it.
  const cutOff: [string, number][][] = [[["One ", 0], ["two", 900], [".", 1_000]], [["One ", 0], ["two ", 1_000], ["three.", 2_000]]];
  it.each(cutOff.flatMap((old) => [-250, 0, 100, 400].flatMap((lead) => [450, 550, 700, 900, 1_500].map((gap) => ({ next: old[1][1], lead, gap, old })))))(
    "neither lights nor keeps what was not said: due at $next, heard again after $gap ms, its text $lead ms after that", ({ old, lead, gap }) => {
      begin(true);
      const said = new Set<string>();
      words.subscribe(() => { for (const { id } of words.list()) said.add(words.row(id)!.text.slice(0, words.row(id)!.said)); });
      for (const [piece, startMs] of old) words.hear(piece, startMs);
      loud();
      play([
        [600, quiet], [1_000, () => words.voice(false)],
        [600 + gap, loud], [600 + gap + lead, () => words.hear("Fine.", 600 + gap)],
        [1_600 + gap, quiet], [2_000 + gap, () => words.voice(false)], [5_000 + gap, () => {}],
      ]);
      expect(texts()).toEqual(["One", "Fine."]);
      expect([...said].join("|")).not.toMatch(/two|three/);
    });

  // As the real service sends them: every word 400 ms before its sound.
  it.each([500, 600, 700, 800, 900, 1_200])("keeps the first words of the next answer, which came before the old text was overdue (after %i ms)", (gap) => {
    begin(true);
    play([
      [0, () => words.hear("One ", 0)], [400, () => { loud(); words.hear("two ", 400); }], [800, () => words.hear("three", 800)],
      [900, quiet], [1_300, () => words.voice(false)],
      [500 + gap, () => words.hear(" Okay,", 500 + gap)], [700 + gap, () => words.hear(" stopping.", 700 + gap)], [900 + gap, loud],
      [1_500 + gap, quiet], [1_900 + gap, () => words.voice(false)], [5_000 + gap, () => {}],
    ]);
    expect(texts()).toEqual(["One two", "Okay, stopping."]);
  });

  // The same sentence goes on: the voice is back when its text is due, give or take the clocks.
  it.each([
    ["before the pause", 0, 900], ["in the pause", 850, 900], ["after the sound", 1_100, 1_000], ["after a sound that is late", 1_150, 1_050], ["after a sound that is early", 1_000, 850],
  ])("keeps a sentence with a pause in it in one row, its last words read %s", (_when, readAt, soundAt) => {
    begin(true);
    words.hear("One, ", 0);
    words.hear("two ", 950);
    loud();
    play([
      [500, quiet], [soundAt, loud], [readAt, () => words.hear("three.", 1_500)],
      [1_500, () => expect(lit()).toBe("two")], [1_700, () => expect(lit()).toBe("three.")],
      [1_750, quiet], [2_150, () => words.voice(false)], [3_500, () => {}],
    ]);
    expect(texts()).toEqual(["One, two three."]);
  });

  it("keeps the last words after a breath in the words before them", () => {
    begin(true);
    words.hear("One two ", 0);
    words.hear("three.", 1_600);
    loud();
    after(500);
    level = 0;
    after(500);
    loud();
    after(300);
    expect(lit()).toBeNull();
    after(250);
    expect(lit()).toBe("One two");
    after(300);
    expect(lit()).toBe("three.");
    level = 0;
    after(400);
    words.voice(false);
    after(1_500);
    expect(texts()).toEqual(["One two three."]);
  });

  it("does not take a sound without words after an interruption for the old text", () => {
    begin(true);
    words.hear("One ", 0);
    words.hear("two", 900);
    loud();
    after(600);
    level = 0;
    after(300);
    level = 0.1;
    after(100);
    level = 0;
    after(400);
    words.voice(false);
    after(1_500);
    expect(texts()).toEqual(["One"]);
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
    expect(texts()).toEqual(["One, two three."]);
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
