/**
 * When the assistant may ring the owner (TASK-4064). The rules alone: the box
 * applies them on every ring (`ring.ts`), Settings shows them, and nothing here
 * is left to what the assistant was told.
 */

export const RING_KINDS = ["urgent", "job_done", "good_news"] as const;
export type RingKind = (typeof RING_KINDS)[number];

export interface RingSettings {
  /** Off until the owner turns it on. */
  enabled: boolean;
  kinds: Record<RingKind, boolean>;
  perDay: number;
  /** "HH:MM" on the box's clock, which runs in the owner's time zone. The same time twice: no quiet hours. */
  quietFrom: string;
  quietTo: string;
}

export const RING_PER_DAY_MAX = 10;
/** One line on a phone's screen, and one of the 128-character facts a gateway takes beside a turn. */
export const RING_REASON_MAX = 120;

export const DEFAULT_RING_SETTINGS: RingSettings = {
  enabled: false,
  kinds: { urgent: true, job_done: true, good_news: true },
  perDay: 2,
  quietFrom: "23:00",
  quietTo: "08:00",
};

const TIME_RE = /^([01]\d|2[0-3]):[0-5]\d$/;
export const isRingTime = (value: unknown): value is string => typeof value === "string" && TIME_RE.test(value);
export const isRingKind = (value: unknown): value is RingKind => (RING_KINDS as readonly unknown[]).includes(value);

/** What is stored, or was sent: anything in it that is not a setting is the default. */
export function ringSettingsFrom(value: unknown): RingSettings {
  const { enabled, kinds, perDay, quietFrom, quietTo } = (value && typeof value === "object" ? value : {}) as Partial<Record<keyof RingSettings, unknown>>;
  const picked = (kinds && typeof kinds === "object" ? kinds : {}) as Partial<Record<RingKind, unknown>>;
  const base = DEFAULT_RING_SETTINGS;
  const kind = (id: RingKind) => (typeof picked[id] === "boolean" ? picked[id] : base.kinds[id]);
  return {
    enabled: enabled === true,
    kinds: { urgent: kind("urgent"), job_done: kind("job_done"), good_news: kind("good_news") },
    perDay: Number.isInteger(perDay) && (perDay as number) >= 1 && (perDay as number) <= RING_PER_DAY_MAX ? (perDay as number) : base.perDay,
    quietFrom: isRingTime(quietFrom) ? quietFrom : base.quietFrom,
    quietTo: isRingTime(quietTo) ? quietTo : base.quietTo,
  };
}

/** Every setting there, and every one valid: nothing is repaired behind the owner's back. */
export function isRingSettings(value: unknown): boolean {
  const { enabled, kinds, perDay, quietFrom, quietTo } = (value ?? {}) as RingSettings;
  const said = { enabled, kinds: { urgent: kinds?.urgent, job_done: kinds?.job_done, good_news: kinds?.good_news }, perDay, quietFrom, quietTo };
  return JSON.stringify(said) === JSON.stringify(ringSettingsFrom(value));
}

const minutes = (time: string) => Number(time.slice(0, 2)) * 60 + Number(time.slice(3));

export function inQuietHours(now: Date, { quietFrom, quietTo }: Pick<RingSettings, "quietFrom" | "quietTo">): boolean {
  const at = now.getHours() * 60 + now.getMinutes();
  const [from, to] = [minutes(quietFrom), minutes(quietTo)];
  return from <= to ? at >= from && at < to : at >= from || at < to;
}

/** The same words, however they are written. */
export const sameThing = (a: string, b: string): boolean => {
  const bare = (text: string) => text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
  return bare(a) === bare(b);
};

export type RingRefusal = "off" | "kind_off" | "quiet" | "ringing" | "repeat" | "limit" | "in_call" | "no_engine" | "not_owner";
export type RingAnswer = { ringing: true; seconds: number } | { ringing: false; reason: RingRefusal };

/** `later` and `decline` put the text in the chat and nothing more. `failed` is the page's, after an `answer`: the call could not be opened. */
export const RING_REPLIES = ["answer", "later", "decline", "failed"] as const;
export type RingReply = (typeof RING_REPLIES)[number];
export type RingOutcome = "answered" | "not_opened" | "later" | "declined" | "missed";

/** What the assistant may say about calls: only what the box saw happen. */
export type CallState =
  | { state: "running" }
  | { state: "ringing"; about: string }
  | { state: "missed"; last: LastRing }
  | { state: "none"; last?: LastRing }
  /** Not certain who asks: nothing is said of anybody's calls. */
  | { state: "asker_unknown" };
export interface LastRing {
  about: string;
  /** `answered`: the owner pressed Answer. `not_opened`: they did, and the call could not be opened. */
  outcome: RingOutcome;
  at: string;
  /** The text is in the owner's chat; false when it could not be put there. */
  inChat: boolean;
}

/** What a page shows. */
export interface IncomingRing {
  id: string;
  about: string;
  name: string | null;
  /** For how long it still rings: the page stops by itself then, also when it no longer reaches the box. */
  leftMs: number;
}
