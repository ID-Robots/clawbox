/**
 * The personal check: is it the OWNER saying the phrase? A logistic regression
 * on what the word model scored, trained on a few of their recordings, as
 * openWakeWord's custom verifier is. Asked only where the word model already
 * half believes it heard the phrase, so it may listen for a weaker score than
 * everybody else needs, and it says no to most of what is not them.
 *
 * Pure arithmetic: trained in the owner's browser, kept on the box.
 */

export interface WakeCheck {
  weights: number[];
  bias: number;
  /** The answer it takes to be believed. */
  threshold: number;
}

export interface WakeSample {
  features: Float32Array;
  /** The word model's score for it. */
  score: number;
}

/** openWakeWord's verifier asks for 0.5; a stricter one costs no recall and halves the starts by others. */
const CHECK_THRESHOLD = 0.7;
/** The inverse of the regularisation: strong, because there are far fewer recordings than features. */
const C = 0.01;
const ROUNDS = 300;
/** Ordinary speech that nearly passes for the phrase is what the check is for. */
const NEAR_WEIGHT = 10;
const NEAR_SCORE = 0.05;

const sigmoid = (z: number) => 1 / (1 + Math.exp(-z));

export function scoreWakeCheck({ weights, bias }: WakeCheck, features: Float32Array): number {
  let z = bias;
  for (let i = 0; i < weights.length; i += 1) z += weights[i] * features[i];
  return sigmoid(z);
}

/** What the box may be handed as a check: the right number of numbers and nothing else. */
export function parseWakeCheck(value: unknown, size: number): WakeCheck | null {
  const { weights, bias, threshold } = (value && typeof value === "object" ? value : {}) as Partial<WakeCheck>;
  if (!Array.isArray(weights) || weights.length !== size || !weights.every(Number.isFinite)) return null;
  if (!Number.isFinite(bias) || !Number.isFinite(threshold) || !(threshold! > 0 && threshold! < 1)) return null;
  return { weights: weights.map(Number), bias: bias!, threshold: threshold! };
}

export function trainWakeCheck(phrase: readonly WakeSample[], other: readonly WakeSample[]): WakeCheck {
  const rows = [...phrase, ...other];
  const size = rows[0].features.length;
  const n = rows.length;

  const mean = new Float64Array(size);
  const spread = new Float64Array(size);
  for (const { features } of rows) for (let i = 0; i < size; i += 1) mean[i] += features[i] / n;
  for (const { features } of rows) for (let i = 0; i < size; i += 1) spread[i] += (features[i] - mean[i]) ** 2 / n;
  for (let i = 0; i < size; i += 1) spread[i] = Math.sqrt(spread[i]) || 1;
  const x = rows.map(({ features }) => Float64Array.from(features, (value, i) => (value - mean[i]) / spread[i]));

  // Both sides count the same, however much ordinary speech there is.
  const weigh = rows.map(({ score }, r) => (r >= phrase.length && score >= NEAR_SCORE ? NEAR_WEIGHT : 1));
  const total = (from: number, to: number) => weigh.slice(from, to).reduce((a, b) => a + b, 0);
  const phraseWeight = n / (2 * total(0, phrase.length));
  const otherWeight = n / (2 * total(phrase.length, n));
  const cost = weigh.map((w, r) => C * w * (r < phrase.length ? phraseWeight : otherWeight));

  // Accelerated gradient descent; the step is one over the steepest the curve can be.
  let probe = new Float64Array(size).fill(1 / Math.sqrt(size));
  let steepest = 1;
  for (let k = 0; k < 12; k += 1) {
    const next = new Float64Array(size);
    x.forEach((row, r) => {
      let dot = 0;
      for (let i = 0; i < size; i += 1) dot += row[i] * probe[i];
      for (let i = 0; i < size; i += 1) next[i] += (cost[r] / 4) * dot * row[i];
    });
    steepest = Math.sqrt(next.reduce((sum, v) => sum + v * v, 0)) || 1;
    probe = next.map((v) => v / steepest);
  }
  const step = 1 / (1 + 1.2 * steepest + cost.reduce((a, b) => a + b, 0) / 4);
  let w = new Float64Array(size);
  let b = 0;
  let ahead = w;
  let aheadB = b;
  for (let k = 1; k <= ROUNDS; k += 1) {
    const slope = Float64Array.from(ahead);
    let slopeB = 0;
    x.forEach((row, r) => {
      let z = aheadB;
      for (let i = 0; i < size; i += 1) z += row[i] * ahead[i];
      const pull = cost[r] * (sigmoid(z) - (r < phrase.length ? 1 : 0));
      slopeB += pull;
      for (let i = 0; i < size; i += 1) slope[i] += pull * row[i];
    });
    const next = ahead.map((v, i) => v - step * slope[i]);
    const nextB = aheadB - step * slopeB;
    const push = (k - 1) / (k + 2);
    const before = w;
    ahead = next.map((v, i) => v + push * (v - before[i]));
    aheadB = nextB + push * (nextB - b);
    w = next;
    b = nextB;
  }

  // Folded into weights for the features as they come, so a check is one list of numbers.
  const weights = Array.from(w, (v, i) => Number((v / spread[i]).toPrecision(6)));
  const bias = Number(weights.reduce((sum, v, i) => sum - v * mean[i], b).toPrecision(6));
  return { weights, bias, threshold: CHECK_THRESHOLD };
}
