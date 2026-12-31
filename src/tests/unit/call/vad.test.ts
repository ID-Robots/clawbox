import { describe, expect, it } from "vitest";
import { createHearing, createVad, levelToDb, VAD_BARGE_IN_MS, VAD_FRAME_MS, type VadEvent } from "@/lib/call/vad";

/** The simple call's ears, on synthetic rooms: levels in dBFS over time, no microphone. */

const rms = (db: number) => 10 ** (db / 20);
type Piece = { ms: number; db: number | ((t: number) => number) };

/** Plays the pieces one after another and says what was heard, and when. */
function hear(pieces: Piece[], { vad = createVad(), frameMs = VAD_FRAME_MS, from = 0 } = {}) {
  const heard: (VadEvent & { at: number })[] = [];
  let at = from;
  for (const { ms, db } of pieces) {
    for (let t = 0; t < ms; t += frameMs, at += frameMs) {
      const event = vad.push(rms(typeof db === "number" ? db : db(t)), at);
      if (event) heard.push({ ...event, at });
    }
  }
  return { heard, at, vad };
}
/** Speech as it is: syllables, with a dip to the room between them. */
const speech = (loud = -24, room = -62) => (t: number) => (t % 240 < 180 ? loud : room);
const room = (ms: number, db = -62): Piece => ({ ms, db });

describe("the end of an utterance", () => {
  it("comes 700 ms after the last voice, not before", () => {
    const { heard } = hear([room(1_500), { ms: 1_200, db: -24 }, room(1_500)]);
    expect(heard.map((e) => e.t)).toEqual(["onset", "start", "end"]);
    expect(heard[0].at).toBe(1_500);
    expect(heard[1].at).toBe(1_700);
    const lastVoice = 1_500 + 1_200 - VAD_FRAME_MS;
    expect(heard[2].at - lastVoice).toBe(700);
    expect(heard[2]).toMatchObject({ t: "end", reason: "silence", voicedMs: 1_180 });
  });

  it("does not come in a pause of 600 ms", () => {
    const { heard } = hear([room(1_500), { ms: 800, db: -24 }, room(600), { ms: 800, db: -24 }, room(1_000)]);
    expect(heard.map((e) => e.t)).toEqual(["onset", "start", "end"]);
    expect(heard[2]).toMatchObject({ voicedMs: 2_180 });
  });

  it("comes at 30 seconds however long the owner talks", () => {
    const { heard } = hear([room(1_500), { ms: 31_000, db: speech() }]);
    const end = heard.find((e) => e.t === "end")!;
    expect(end).toMatchObject({ reason: "max" });
    expect(end.at - 1_500).toBe(30_000);
  });

  it("is measured by the clock where a hidden tab slows the timer", () => {
    const { heard } = hear([room(3_000), { ms: 3_000, db: -24 }, room(3_000)], { frameMs: 500 });
    expect(heard.map((e) => e.t)).toEqual(["onset", "start", "end"]);
    expect(heard[2].at - 5_500).toBe(1_000);
  });
});

describe("the room and the voice", () => {
  it("a long even voice does not become the noise it is compared with", () => {
    const { heard } = hear([room(1_200, -70), { ms: 6_000, db: -30 }, room(1_500, -70)]);
    expect(heard.map((e) => e.t)).toEqual(["onset", "start", "end"]);
    expect(heard[2]).toMatchObject({ reason: "silence", voicedMs: 5_980 });
  });

  it("a call that starts in a noisy room settles in it, also after a first moment of nothing", () => {
    for (const before of [0, 200]) {
      const { heard, vad, at } = hear([room(before, -100), room(6_000, -44)]);
      expect(heard.filter((e) => e.t === "end")).toHaveLength(1);
      expect(heard.at(-1)!.at).toBeLessThan(5_000);
      expect(hear([{ ms: 1_000, db: -22 }, room(1_000, -44)], { vad, from: at }).heard.map((e) => e.t)).toEqual(["onset", "start", "end"]);
    }
  });

  it("a fan switched on during the call is one utterance at most, and then the room", () => {
    const { heard, vad, at } = hear([room(5_000), room(45_000, -44)]);
    expect(heard.map((e) => e.t)).toEqual(["onset", "start", "end"]);
    expect(heard[2]).toMatchObject({ reason: "max" });
    expect(hear([{ ms: 1_000, db: -22 }, room(1_000, -44)], { vad, from: at }).heard.map((e) => e.t)).toEqual(["onset", "start", "end"]);
  });
});

describe("what is not an utterance", () => {
  it("a knock shorter than 200 ms never starts one", () => {
    const { heard } = hear([room(1_500), { ms: 100, db: -12 }, room(1_500)]);
    expect(heard.map((e) => e.t)).toEqual(["onset", "cancel"]);
  });

  it("less than 300 ms of voice is dropped", () => {
    const { heard } = hear([room(1_500), { ms: 260, db: -20 }, room(1_500)]);
    expect(heard.map((e) => e.t)).toEqual(["onset", "start", "cancel"]);
  });

  it("a fan 12 dB under the threshold is the room, whatever its level", () => {
    const { heard } = hear([room(6_000, -44)]);
    // Loud before there was a floor to compare with; known for a fan a moment later.
    expect(heard.filter((e) => e.t === "end")).toHaveLength(1);
    expect(heard.at(-1)!.at).toBeLessThan(2_500);
    const { heard: later, vad, at } = hear([room(6_000, -44)]);
    expect(later.length).toBeGreaterThan(0);
    // Speech over the fan still counts.
    expect(hear([{ ms: 1_000, db: -22 }, room(1_000, -44)], { vad, from: at }).heard.map((e) => e.t)).toEqual(["onset", "start", "end"]);
  });

  it("a murmur below -50 dBFS is silence in a silent room", () => {
    expect(hear([room(2_000, -80), { ms: 1_000, db: -55 }, room(1_000, -80)]).heard).toEqual([]);
  });
});

describe("talking over the assistant", () => {
  it("takes 250 ms, and the recording has begun with the first of them", () => {
    const vad = createVad({ startMs: VAD_BARGE_IN_MS });
    const { heard } = hear([room(1_500), { ms: 1_000, db: -24 }], { vad });
    expect(heard.map((e) => [e.t, e.at - 1_500])).toEqual([["onset", 0], ["start", 260]]);
  });

  it("does not happen at 240 ms", () => {
    const vad = createVad({ startMs: VAD_BARGE_IN_MS });
    expect(hear([room(1_500), { ms: 240, db: -24 }, room(500)], { vad }).heard.map((e) => e.t)).toEqual(["onset", "cancel"]);
  });

  it("goes back to 200 ms once the assistant is quiet, and a reset forgets the utterance only", () => {
    const vad = createVad({ startMs: VAD_BARGE_IN_MS });
    const first = hear([room(1_500), { ms: 100, db: -24 }], { vad });
    vad.reset();
    vad.setStartMs(200);
    const { heard } = hear([{ ms: 400, db: -24 }], { vad, from: first.at });
    expect(heard.map((e) => [e.t, e.at - first.at])).toEqual([["onset", 0], ["start", 200]]);
  });
});

it("reads digital silence as the bottom of the scale", () => {
  expect(levelToDb(0)).toBe(-100);
  expect(levelToDb(1)).toBe(0);
});

it("hears somebody from the first sound on, and a knock for no longer than it lasts", () => {
  const ears = createHearing();
  let at = 0;
  const sound = (db: number, ms: number) => { for (const end = at + ms; at < end; at += VAD_FRAME_MS) ears.push(rms(db), at); };
  sound(-70, 2_000);
  expect(ears.hears(at)).toBe(false);
  sound(-20, 60);
  expect(ears.hears(at)).toBe(true);
  sound(-70, 200);
  expect(ears.hears(at)).toBe(false);
  sound(-20, 1_000);
  sound(-70, 1_000);
  expect(ears.hears(at)).toBe(true);
  sound(-70, 3_000);
  expect(ears.hears(at)).toBe(false);
});
