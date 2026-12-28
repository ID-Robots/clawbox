/**
 * FIX ROUNDS — the hard cap on review-and-fix rounds, its pure half.
 *
 * A "fix round" is one more turn handed to the coding agent because something
 * checked its CHANGE and found it wanting: the pull request's review loop
 * (failing checks, review comments, a conflict, a change request), a finish
 * step that failed, a team reviewer rejecting a task, or any other checker
 * that calls the run's hook. Every one of them counts against ONE number per
 * change, so a change cannot be sent round the loop twice as often just
 * because its findings came from two places.
 *
 * At the cap the change stops cleanly: its branch is kept, nothing more is
 * asked of any reviewer, and it waits for the owner with the open point in
 * one sentence and three choices — one more round, accept it as it is, or
 * stop (FIX_CAP_CHOICES). The count and the reason are on the record so the
 * Coding Agent app can draw them in the owner's language.
 *
 * Pure, no Node imports: the app's client components import it, and so does
 * ./coding-review-state, which the browser bundle carries.
 */

/** The cap a change gets when neither the owner nor its project set one. */
export const DEFAULT_FIX_ROUNDS = 2;
/** Zero is a real setting: the cap is off, and every flow behaves as it did before it. */
export const MIN_FIX_ROUNDS = 0;
/** The ceiling. Six rounds of fixes on one change is already a long evening. */
export const MAX_FIX_ROUNDS = 6;

/** The owner's (or a project's) cap, clamped to the range offered; anything unreadable is the default. */
export function clampFixRounds(raw: unknown): number {
  // A number, or a number in a string: converting anything else can throw
  // (a hand-edited `{"toString":null}`), and one bad cap must not lose a record.
  const n = typeof raw === "number" ? raw : typeof raw === "string" && raw.trim() !== "" ? Number(raw) : NaN;
  if (!Number.isFinite(n)) return DEFAULT_FIX_ROUNDS;
  return Math.min(MAX_FIX_ROUNDS, Math.max(MIN_FIX_ROUNDS, Math.round(n)));
}

/** What produced the findings a round answers. */
export const FIX_ROUND_SOURCES = ["review_loop", "finish_step", "team_review", "checker"] as const;
export type FixRoundSource = (typeof FIX_ROUND_SOURCES)[number];

export function isFixRoundSource(value: unknown): value is FixRoundSource {
  return typeof value === "string" && (FIX_ROUND_SOURCES as readonly string[]).includes(value);
}

/** The translation key that words a stop's reason on a card, by what produced the findings. */
export const FIX_CAP_REASON_KEYS: Readonly<Record<FixRoundSource, string>> = {
  review_loop: "codingAgent.fixCap.source.reviewLoop",
  finish_step: "codingAgent.fixCap.source.finishStep",
  team_review: "codingAgent.fixCap.source.teamReview",
  checker: "codingAgent.fixCap.source.checker",
};

/** What the owner may do with a change the cap stopped. */
export const FIX_CAP_CHOICES = ["continue", "accept", "stop"] as const;

/** The choices in words, the sentence every cap stop ends with. */
export const FIX_CAP_CHOICES_SENTENCE = "Your call: one more round, accept it as it is, or stop.";

/** Where the cap stopped a change. */
export interface FixCapStop {
  /** What produced the findings the cap refused to send back. */
  source: FixRoundSource;
  /** Rounds the change had used when it stopped. */
  rounds: number;
  /** The cap it was held to. */
  max: number;
  /** The open point, in ONE sentence of English — for the assistant and the log. */
  openPoint: string;
  /** A team's task the stop is about, or null on a run. */
  taskId: string | null;
  at: number;
  /** The owner kept it ("Leave it to me", or Stop): the assistant goes on with it only on the user's word. */
  ownerLeft?: boolean;
}

/** One change's count, as its record carries it. */
export interface FixRounds {
  /** Fix rounds already handed out for this change, whatever produced them. */
  used: number;
  /** The cap, frozen when the change started counting like every other run setting. 0 = off. */
  max: number;
  /** The same rounds by what produced them. */
  bySource: Partial<Record<FixRoundSource, number>>;
  /** Set once the cap stopped the change. */
  stop: FixCapStop | null;
  /** "Leave it to me" while the assistant's help is at work: the change's next stop is the owner's (`ownerLeft` on it). */
  ownerLeft?: boolean;
}

/**
 * Whether one more round may go out.
 *
 * `off` — the cap is 0, so nothing is counted or stopped here: the caller does
 * what it did before the cap existed. `fix` — the round may go; `round` is the
 * one about to be spent, 1-based. `stop` — every round is spent.
 */
export type FixRoundDecision =
  | { action: "off" }
  | { action: "fix"; round: number; max: number }
  | { action: "stop"; rounds: number; max: number };

export function decideFixRound(used: number, max: number): FixRoundDecision {
  const cap = clampFixRounds(max);
  if (cap <= 0) return { action: "off" };
  const spent = count(used);
  if (spent >= cap) return { action: "stop", rounds: spent, max: cap };
  return { action: "fix", round: spent + 1, max: cap };
}

/** A change's count with one more round spent on `source`. The cap already on it is kept. */
export function countFixRound(rounds: FixRounds | null | undefined, source: FixRoundSource, max: number): FixRounds {
  const current = rounds ?? { used: 0, max: clampFixRounds(max), bySource: {}, stop: null };
  return {
    ...current,
    used: current.used + 1,
    bySource: { ...current.bySource, [source]: (current.bySource[source] ?? 0) + 1 },
  };
}

/**
 * The open point in ONE sentence: the first line, whitespace collapsed, cut at
 * the first sentence end and at 240 characters, ending in a full stop. What a
 * checker wrote can run to a page; the owner reads one line of it on the card.
 */
export function oneSentence(text: unknown, fallback = "The last check still failed."): string {
  const line = typeof text === "string" ? text.replace(/\s+/g, " ").trim() : "";
  if (!line) return fallback;
  const end = line.search(/[.!?](\s|$)/);
  let sentence = end >= 0 ? line.slice(0, end + 1) : line;
  if (sentence.length > 240) sentence = `${sentence.slice(0, 239).trimEnd()}…`;
  return /[.!?…]$/.test(sentence) ? sentence : `${sentence}.`;
}

/** "2 fix rounds did not clear it: <open point>" — the sentence a stop is recorded with. */
export function fixCapSentence(rounds: number, openPoint: string): string {
  const point = oneSentence(openPoint);
  // "The build fails" reads on as "the build fails"; "CI failed" stays "CI".
  const lead = /^[A-Z][a-z]/.test(point) ? point.charAt(0).toLowerCase() : point.charAt(0);
  return `${rounds} fix ${rounds === 1 ? "round" : "rounds"} did not clear it: ${lead}${point.slice(1)}`;
}

/** The owner-facing detail of a stop: its one sentence, then the three choices. */
export function fixCapDetail(sentence: string): string {
  return `${sentence.trim()} ${FIX_CAP_CHOICES_SENTENCE}`;
}

/** The stop record, its sentence made one. */
export function fixCapStop(input: { source: FixRoundSource; rounds: number; max: number; openPoint: string; taskId?: string | null; at: number }): FixCapStop {
  return {
    source: input.source,
    rounds: count(input.rounds),
    max: clampFixRounds(input.max),
    openPoint: oneSentence(input.openPoint),
    taskId: input.taskId ?? null,
    at: input.at,
  };
}

/**
 * A cap stop the ASSISTANT is asked about before the owner (TASK-3924,
 * TASK-4088), whoever started the run: a single run stopped over its checker's
 * findings, or by its review loop. A team's run is its team's to ask about.
 */
export function capStopIsAssistants(run: { team?: unknown; fixRounds?: FixRounds | null }): boolean {
  const source = run.fixRounds?.stop?.source;
  return !run.team && (source === "checker" || source === "review_loop");
}

/** Whether the assistant is asked about that stop: not one the owner kept. */
export function capStopAsksAssistant(run: { team?: unknown; fixRounds?: FixRounds | null }): boolean {
  return capStopIsAssistants(run) && !run.fixRounds?.stop?.ownerLeft;
}

/** The count with its stop on it, kept by the owner when they said so while the round before it was at work. */
export function stopFixRounds({ ownerLeft, ...rounds }: FixRounds, stop: FixCapStop): FixRounds {
  return { ...rounds, stop: ownerLeft ? { ...stop, ownerLeft } : stop };
}

/** A stored stop, or null. Strict, for the reason parseReviewLoop is: the record is read back on every boot. */
export function parseFixCapStop(raw: unknown): FixCapStop | null {
  if (typeof raw !== "object" || raw === null) return null;
  const v = raw as Record<string, unknown>;
  if (!isFixRoundSource(v.source)) return null;
  return {
    source: v.source,
    rounds: count(v.rounds),
    max: clampFixRounds(v.max),
    openPoint: typeof v.openPoint === "string" ? v.openPoint.slice(0, 300) : "",
    taskId: typeof v.taskId === "string" && v.taskId ? v.taskId.slice(0, 64) : null,
    at: typeof v.at === "number" && Number.isFinite(v.at) ? v.at : 0,
    ...(v.ownerLeft === true ? { ownerLeft: true } : {}),
  };
}

/** A stored count, or null when there is none. */
export function parseFixRounds(raw: unknown): FixRounds | null {
  if (typeof raw !== "object" || raw === null) return null;
  const v = raw as Record<string, unknown>;
  const bySource: Partial<Record<FixRoundSource, number>> = {};
  if (typeof v.bySource === "object" && v.bySource !== null) {
    for (const [key, n] of Object.entries(v.bySource as Record<string, unknown>)) {
      if (isFixRoundSource(key) && count(n) > 0) bySource[key] = count(n);
    }
  }
  return { used: count(v.used), max: clampFixRounds(v.max), bySource, stop: parseFixCapStop(v.stop), ...(v.ownerLeft === true ? { ownerLeft: true } : {}) };
}

/** How many projects may carry a cap of their own. */
export const MAX_FIX_ROUND_PROJECTS = 200;

/**
 * A project as the per-project caps name it: a project id, or the top folder
 * of the owner's projects a run works in (the identity secrets are scoped by).
 * One path segment, never a dot-folder — in any alphabet: the owner's folder
 * may be called `Café` or `Client (2024)`, and a run in it carries that name.
 */
export function isFixRoundProject(value: unknown): value is string {
  return typeof value === "string" && value.length >= 1 && value.length <= 100 && value === value.trim()
    && !value.startsWith(".") && !value.includes("..") && !/[/\\\p{Cc}]/u.test(value);
}

/** The stored per-project caps, every bad entry dropped and every value clamped. */
export function parseFixRoundsByProject(raw: unknown): Record<string, number> {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return {};
  // A Map, so a project's name never becomes a property write on a plain object.
  const out = new Map<string, number>();
  for (const [project, n] of Object.entries(raw as Record<string, unknown>)) {
    if (!isFixRoundProject(project) || typeof n !== "number" || !Number.isFinite(n)) continue;
    out.set(project, clampFixRounds(n));
    if (out.size >= MAX_FIX_ROUND_PROJECTS) break;
  }
  return Object.fromEntries(out);
}

/**
 * The cap a change in `project` gets: the project's own when it has one, else
 * the owner's — a value an owner stored before the default moved is theirs and
 * is kept — else DEFAULT_FIX_ROUNDS.
 */
export function resolveFixRounds(input: { project: string | null | undefined; stored: unknown; byProject: unknown }): number {
  const byProject = parseFixRoundsByProject(input.byProject);
  if (input.project && Object.prototype.hasOwnProperty.call(byProject, input.project)) return byProject[input.project];
  return typeof input.stored === "number" && Number.isFinite(input.stored) ? clampFixRounds(input.stored) : DEFAULT_FIX_ROUNDS;
}

function count(raw: unknown): number {
  return typeof raw === "number" && Number.isFinite(raw) && raw > 0 ? Math.floor(raw) : 0;
}
