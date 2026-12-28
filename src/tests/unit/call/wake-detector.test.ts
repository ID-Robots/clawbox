import { describe, expect, it } from "vitest";
import { parseWakeCheck } from "@/lib/call/wake-check";
import { createWakeDetector, toPcm, trainFromRecordings, WAKE_CHUNK, WAKE_FEATURES, type WakeModels } from "@/lib/call/wake-detector";

/**
 * The order of things around the three models, with models that can be read:
 * the even samples of a sound say how much it is the phrase, the odd ones whose
 * voice it is, and both come through every stage as they are.
 */

const mean = (xs: ArrayLike<number>, from: number, step: number) => {
  let sum = 0;
  let n = 0;
  for (let i = from; i < xs.length; i += step) { sum += xs[i]; n += 1; }
  return sum / n;
};
/** `size` numbers, the even ones and the odd ones of `xs` each at their mean. */
const both = (xs: ArrayLike<number>, size: number) => {
  const means = [mean(xs, 0, 2), mean(xs, 1, 2)];
  return Float32Array.from({ length: size }, (_, i) => means[i % 2]);
};
function fakeModels() {
  const calls = { mel: 0, embed: 0, word: 0 };
  const models: WakeModels = {
    async mel(samples) { calls.mel += 1; return both(samples.slice(480), 256).map((x) => (x / 32_767 - 2) * 10); },
    async embed(frames) { calls.embed += 1; return both(frames.slice(-256), 96); },
    async word(features) { calls.word += 1; return 1 / (1 + Math.exp(-60 * (mean(features.slice(-4 * 96), 0, 2) - 0.2))); },
  };
  return { models, calls };
}

/** Deterministic noise: a test that fails fails every time. */
function dice(seed: number) {
  let s = seed;
  return () => { s = (s * 1_103_515_245 + 12_345) % 2_147_483_648; return s / 2_147_483_648 - 0.5; };
}
const chunkOf = (phrase: number, voice: number, roll = () => 0) => Float32Array.from({ length: WAKE_CHUNK }, (_, i) => (i % 2 ? voice : phrase) + roll() * 0.002);
const quiet = (n: number, roll?: () => number) => Array.from({ length: n }, () => chunkOf(0, 0, roll));
/** Half a second of the phrase after the two seconds the models want before it. */
const clip = (phrase: number, voice: number, seed: number) => {
  const roll = dice(seed);
  const said = phrase + roll() * 0.04;
  return [...quiet(27, roll), ...Array.from({ length: 6 }, () => chunkOf(said, voice + roll() * 0.04, roll)), ...quiet(6, roll)];
};

async function hits(chunks: Float32Array[], models: WakeModels, options: Parameters<typeof createWakeDetector>[1] = {}) {
  const detector = createWakeDetector(models, options);
  const scores: number[] = [];
  let heard = false;
  for (const chunk of chunks) {
    const frame = await detector.push(chunk);
    scores.push(frame.score);
    heard ||= frame.hit;
  }
  return { heard, scores };
}

describe("listening for the phrase", () => {
  it("hears it, and hears nothing in a voice that says something else", async () => {
    const { models } = fakeModels();
    expect((await hits(clip(0.4, 0.1, 1), models)).heard).toBe(true);
    expect((await hits(clip(0.05, 0.4, 2), models)).heard).toBe(false);
  });

  it("does not join what it heard before a gap to what comes after it", async () => {
    const { models } = fakeModels();
    const sound = clip(0.4, 0.1, 1);
    const detector = createWakeDetector(models, { gate: false });
    for (const chunk of sound.slice(0, 30)) await detector.push(chunk);
    detector.skip();
    // A full window again takes 25 chunks: until then there is nothing to score.
    const after = [];
    for (const chunk of [...sound.slice(30), ...quiet(20)]) after.push(await detector.push(chunk));
    expect(after.slice(0, 24).every((frame) => frame.features === null)).toBe(true);
    expect(after.at(-1)!.features).not.toBeNull();
    expect(after.some((frame) => frame.hit)).toBe(false);
  });

  it("lets the models rest in a quiet room, however long", async () => {
    const { models, calls } = fakeModels();
    await hits(quiet(400, dice(3)), models);
    // The first chunk of all is judged against itself; nothing after it is louder than the room.
    expect(calls).toEqual({ mel: 0, embed: 0, word: 0 });
  });

  it("scores what wakes them exactly as if they had never rested", async () => {
    const sound = [...quiet(120, dice(4)), ...clip(0.4, 0.1, 5), ...quiet(60, dice(6)), ...clip(0.35, 0.2, 7)];
    const [resting, never] = [fakeModels(), fakeModels()];
    const gated = await hits(sound, resting.models);
    const all = await hits(sound, never.models, { gate: false });
    const scored = gated.scores.map((score, i) => [score, all.scores[i]]).filter(([score]) => score > 0);
    expect(scored.length).toBeGreaterThan(20);
    for (const [score, whole] of scored) expect(score).toBeCloseTo(whole, 6);
    expect(Math.max(...gated.scores)).toBeCloseTo(Math.max(...all.scores), 6);
    expect(resting.calls.embed).toBeLessThan(never.calls.embed / 2);
  });
});

describe("the personal check", () => {
  // The owner says it with an accent the word model half hears. Something else on
  // the desk, said in another way, passes with it for the phrase itself.
  const OWNER = { phrase: 0.17, voice: 0.35 };
  const MISTAKE = { phrase: 0.4, voice: -0.3 };
  const recordings = (n: number, phrase: number, voice: number, seed: number) => Array.from({ length: n }, (_, i) => toPcm(clip(phrase, voice, seed + i)));
  const count = async (n: number, phrase: number, voice: number, seed: number, check: Parameters<typeof createWakeDetector>[1]) => {
    let heard = 0;
    for (let i = 0; i < n; i += 1) if ((await hits(clip(phrase, voice, seed + i), fakeModels().models, check)).heard) heard += 1;
    return heard;
  };

  it("trained on ten recordings, hears the owner more and starts by mistake less, on clips it never saw", async () => {
    const ordinary = recordings(2, 0.03, OWNER.voice, 200);
    const check = await trainFromRecordings(fakeModels().models, recordings(10, OWNER.phrase, OWNER.voice, 100), [...ordinary, ...recordings(1, MISTAKE.phrase, MISTAKE.voice, 250)]);
    expect(check).not.toBeNull();
    // Before: the owner is missed, and the other thing opens a call every time.
    expect(await count(12, OWNER.phrase, OWNER.voice, 300, {})).toBeLessThan(4);
    expect(await count(12, MISTAKE.phrase, MISTAKE.voice, 400, {})).toBe(12);
    // After.
    expect(await count(12, OWNER.phrase, OWNER.voice, 300, { check })).toBeGreaterThan(10);
    expect(await count(12, MISTAKE.phrase, MISTAKE.voice, 400, { check })).toBeLessThan(2);
    expect(await count(12, 0.03, OWNER.voice, 500, { check })).toBe(0);
  });

  it("is not made from recordings that do not hold the phrase", async () => {
    const other = recordings(4, 0.03, OWNER.voice, 200);
    expect(await trainFromRecordings(fakeModels().models, recordings(10, 0, OWNER.voice, 100), other)).toBeNull();
    expect(await trainFromRecordings(fakeModels().models, recordings(4, OWNER.phrase, OWNER.voice, 100), other)).toBeNull();
    expect(await trainFromRecordings(fakeModels().models, recordings(10, OWNER.phrase, OWNER.voice, 100), [])).toBeNull();
  });

  it.each([
    ["nothing", null],
    ["too few weights", { weights: [1], bias: 0, threshold: 0.7 }],
    ["a weight that is no number", { weights: Array(WAKE_FEATURES).fill("1"), bias: 0, threshold: 0.7 }],
    ["a threshold everything passes", { weights: Array(WAKE_FEATURES).fill(0), bias: 0, threshold: 0 }],
  ])("is refused as %s", (_what, value) => {
    expect(parseWakeCheck(value, WAKE_FEATURES)).toBeNull();
  });
});
