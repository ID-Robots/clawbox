/**
 * What a claim and a quote say, as code compares them: the one rule for a
 * quote as the proof of a claim. The night settles by it (auto-settle.ts) and
 * a claim's second source is counted by it (rating.ts).
 *
 * Strict rather than clever: a doubt always means "no proof".
 *
 *  - Every word, name, number and unit of a claim stands in the quote, and the
 *    quote has no word beside them ({@link supports}).
 *  - A claim says itself which one thing it is about ({@link named}), and its
 *    page's title can only speak against that ({@link titlesAgree}).
 *
 * Pure.
 */

import { MONTH_NAMES, textDates, withoutDates } from "./identifiers";
import type { Claim } from "./schema";
import { normWord } from "./subject";
import { fieldValidity } from "./validity";

// Every list below is of what is let through. A word, a sign or a wording that
// is not in one keeps its own spelling, and so holds an item open: none of them
// has to be complete.

/** The first day a statement holds from, or the day it was true on, as a text ends with it. */
export interface When {
  /** The word the text has for it, "since"; null when only the claim's own fields give the day. */
  word: string | null;
  kind: "since" | "as of";
  /** `2026-05-01`, `2026-05` or `2026`. */
  day: string;
}

/** A text as two of them are compared: its words as they are written, each in its place, a value as `=eur/month 300` or `=day 2026-05-01`. */
export interface Said {
  words: string[];
  when: When | null;
}

const CURRENCIES: ReadonlyArray<[unit: string, written: string]> = [
  ["eur", "€|eur|euros?|евро"],
  ["$", "\\$"],
  ["usd", "usd"],
  ["gbp", "£|gbp"],
  ["bgn", "bgn|лв\\.?|лева"],
];
const MONEY = CURRENCIES.map(([, written]) => written).join("|");
const PERCENT = "%|percent";
/** Compared as written: "100 Mb" is not 100 MB. */
const MEASURES = "kg|g|km|cm|mm|m|kWh|kW|W|GB|TB|MB|кг|км|см|мм";
/** A rate is part of its unit: "300 EUR a month", "per month", "/month", "monthly". */
const RATES: ReadonlyArray<[rate: string, noun: string, adverb: string]> = [
  ["hour", "hour|час", "hourly"],
  ["day", "day|ден", "daily|дневно"],
  ["week", "week|седмица", "weekly|седмично"],
  ["month", "month|месец", "monthly|месечно"],
  ["year", "year|година", "yearly|annually|годишно"],
];
/** An amount with nothing behind it but its rate: in "5 EUR notes" the 5 may count the notes. */
const AMOUNT = new RegExp(
  `(?<![\\p{L}\\p{N}])(?<![\\p{L}\\p{N}][-/.,:])(?:(${MONEY})\\s?)?(\\d+(?:[.,]\\d+)*)(?![.,]?\\d)(?:\\s?(${MONEY}|${PERCENT}|${MEASURES}))?` +
    `(?:(?:\\s+(?:a|an|per|на)\\s+|\\s*/\\s*)(${RATES.map(([, noun]) => noun).join("|")})|\\s+(${RATES.map(([, , adverb]) => adverb).join("|")}))?(?=\\s*(?:$|[,;)]))`,
  "giu",
);

/** A day or month as a text writes it, of the forms identifiers.ts reads: year first only as ISO has it, for "2026.5.1" is as often a version. */
const DATE =
  `(?<![\\p{L}\\p{N}])(?:\\d{4}-\\d{2}-\\d{2}|\\d{1,2}[-./]\\d{1,2}[-./]\\d{4}|\\d{1,2}(?:st|nd|rd|th)?\\.?[\\s/-]*(?:of\\s+)?(?:${MONTH_NAMES})\\.?,?[\\s/-]*\\d{4}|` +
  `(?:${MONTH_NAMES})\\.?[\\s/-]*\\d{1,2}(?:st|nd|rd|th)?,?[\\s/-]+\\d{4}|(?:${MONTH_NAMES})\\.?,?[\\s/-]*\\d{4})(?![\\p{L}\\p{N}])`;
const DATE_LIKE = new RegExp(DATE, "giu");
/** "on 31.12.2027" and "31.12.2027" */
const A_DAY = new RegExp(`(?:(?<=\\s)on\\s+)?(${DATE})`, "giu");
/** "05/01/2026" and "05-01-2026": the 5th of January to one reader, the 1st of May to another. */
const TWO_WAY_DAY = /(?<!\d)(0?[1-9]|1[0-2])([/-])(0?[1-9]|1[0-2])\2(?:19|20)\d{2}(?!\d)/g;
/** Only as the last words of a text, so they are about all of it: "members since 2024 pay 40 EUR" is about members. */
const WHEN = new RegExp(`[\\s,]+((?:valid |effective )?from|since|(?:считано |в сила )?от|(as of|към))\\s+(${DATE}|(?:19|20)\\d{2})$`, "iu");

function dayOf(written: string): string | null {
  const { date, month } = textDates(written);
  return [...date, ...month][0] ?? null;
}

/** "1.200 kg": 1200 to one reader, 1.2 to another. An amount of money has no third decimal, so it is sure. */
const TWO_WAY_FIGURE = /^(?:=(?!eur|\$|usd|gbp|bgn)\S+ \?)?[1-9]\d{0,2}[.,]\d{3}$/;

/** Whether a text writes a figure or a day that can be read two ways, a day that is on no calendar ("12/31/2026", "31 June 2026"), or a sign only its own font can show: no proof rests on it. */
export function unsure(text: string): boolean {
  return (
    /[\ue000-\uf8ff\ufffd]/.test(text) ||
    [...text.matchAll(TWO_WAY_DAY)].some((m) => Number(m[1]) !== Number(m[3])) ||
    [...text.matchAll(DATE_LIKE)].some(([m]) => dayOf(m) === null) ||
    readSaid(text).words.some((w) => TWO_WAY_FIGURE.test(w))
  );
}

/** A figure with its unit, "2.40" and "2,4" as "2.4"; one that reads two ways ("1.200", "1,200") is the same only as itself. */
function figure(raw: string): string {
  const grouped = /^([1-9]\d{0,2}(?:([.,])\d{3})(?:\2\d{3})*)(?:(?!\2)[.,](\d{1,2}))?$/.exec(raw);
  const plain = /^(0|[1-9]\d*)(?:[.,](\d+))?$/.exec(raw);
  const sure = grouped ? grouped[3] !== undefined || grouped[1].length > 7 : plain !== null;
  if (!sure) return `?${raw}`;
  const decimals = ((grouped ? grouped[3] : plain![2]) ?? "").replace(/0+$/, "");
  return `${(grouped ? grouped[1] : plain![1]).replace(/\D/g, "")}${decimals && "."}${decimals}`;
}

/** What a text says, as code compares it (see {@link Said}). */
export function readSaid(text: string): Said {
  let t = text.normalize("NFC").trim().replace(/[\ue000-\uf8ff]/g, "\ufffd").replace(/[\u00a0\u2009\u202f]/g, " ").replace(/’/g, "'").replace(/\u2212/g, "-").replace(/\.$/, "");
  const last = WHEN.exec(t);
  const day = last && (/^\d{4}$/.test(last[3]) ? last[3] : dayOf(last[3]));
  const when: When | null = last && day ? { word: last[1].toLowerCase().replace(/\s+/g, " "), kind: last[2] ? "as of" : "since", day } : null;
  if (when) t = t.slice(0, last!.index);
  // A value stands in its place as one private-use character until the words are read.
  const values: string[] = [];
  const hold = (value: string) => ` ${String.fromCharCode(0xe000 + values.push(value) - 1)} `;
  t = t.replace(A_DAY, (all, written: string) => {
    const found = dayOf(written);
    return found ? hold(`=day ${found}`) : all;
  });
  t = t.replace(AMOUNT, (all, before: string | undefined, number: string, after: string | undefined, noun: string | undefined, adverb: string | undefined) => {
    if ((before === undefined) === (after === undefined)) return all;
    const nameOf = (table: ReadonlyArray<readonly string[]>, raw: string) => table.find(([, ...written]) => new RegExp(`^(?:${written.join("|")})$`, "iu").test(raw))?.[0];
    const unit = (before ?? after)!;
    const rate = noun ?? adverb;
    return hold(`=${nameOf([...CURRENCIES, ["%", PERCENT]], unit) ?? unit}${rate ? `/${nameOf(RATES, rate)}` : ""} ${figure(number)}`);
  });
  const words = (t.match(/[\ue000-\uf8ff]|[\p{L}\p{N}]+(?:['&./:,-][\p{L}\p{N}]+)*|[^\s:]/gu) ?? []).map((w) => (w >= "\ue000" && w <= "\uf8ff" ? values[w.charCodeAt(0) - 0xe000] : w));
  // The capital a text begins with is no part of its first word.
  if (/^\p{Lu}[\p{Ll}']*$/u.test(words[0] ?? "")) words[0] = words[0].toLowerCase();
  return { words, when };
}

export const sameList = (a: readonly string[], b: readonly string[]) => a.length === b.length && a.every((x, i) => x === b[i]);
const set = (words: string): ReadonlySet<string> => new Set(words.split(" "));

/** The only words of a claim its quote may lack. */
const SMALL = set("the of is are на е са");

// ── which thing it is about ───────────────────────────────────────────────

/** Words whose use is to tell one thing from the next. A name is not one: "the Quince office" is an office, "the Head office" a kind of one, "the Globex contract" any of theirs. */
const APART = /^(?:north|south|east|west|red|blue|green|yellow|orange|purple|brown|pink|black|white|gr[ea]y|(?:север|юж|източ|запад)н(?:ия|ият|ата|ото))$/u;
/** Where a subject ends. */
const VERBS = set("is are е costs weighs changes starts ends");
/** Title words that say what is known of a thing is written there. */
const PAGE_WORDS = set("overview summary note notes info information details");

const isNoun = (w: string | undefined) => w !== undefined && /^\p{Ll}{2,}$/u.test(w) && w === normWord(w) && !SMALL.has(w) && !VERBS.has(w) && !APART.test(w);
/** "north office", "flat 2": one thing, told from its like. "North offices" and "office 2025" are not. */
const isThing = (a: string | undefined, b: string | undefined) => (APART.test(a ?? "") && isNoun(b)) || (isNoun(a) && /^\p{L}?\d[\p{L}\p{N}-]*$/u.test(b ?? "") && !/^(?:19|20)\d{2}$/.test(b!));

/** "The rent of the north office is …" as "north office rent is …": the one turn that is made, and only for one thing told from its like. */
export function plain(words: readonly string[]): string[] {
  const all = words[0] === "the" ? words.slice(1) : [...words];
  const [head, of, ...owner] = all;
  const [a, b, ...rest] = owner[0] === "the" ? owner.slice(1) : owner;
  return isNoun(head) && isThing(a, b) && of === (/\p{Script=Cyrillic}/u.test(a) ? "на" : "of") ? [a, b, head, ...rest] : all;
}

/**
 * Whether a claim says itself which one thing it is about, and nothing of a
 * second one: "north office rent is …", "red widget weighs …". "The office
 * rent", "the north rent" and "the north office scanner price" leave that open,
 * whatever page they stand on.
 */
export function named([a, b, head, verb]: readonly string[]): boolean {
  return isThing(a, b) && (isNoun(head) ? VERBS.has(verb) : head === "costs" || head === "weighs");
}

/** Titles can only hold a pair open: what they name beside the claims' own words must be the same, sign for sign. Only a capitalised word is its small one: "MB" is not "Mb". */
export function titlesAgree(titles: readonly (string | null | undefined)[], claim: readonly string[]): boolean {
  const [a, b] = titles.map((title) =>
    (withoutDates(title ?? "").match(/[\p{L}\p{N}]+|[^\s\p{L}\p{N}]/gu) ?? []).map((w) => (/^\p{Lu}\p{Ll}{2,}$/u.test(w) ? w.toLowerCase() : w)).filter((w) => !PAGE_WORDS.has(w) && !SMALL.has(w) && !claim.includes(w) && !/^(?:19|20)\d{2}$/.test(w)),
  );
  return sameList(a, b);
}

// ── the proof of a claim ──────────────────────────────────────────────────

/** From when a claim holds, by its words or else its fields; undefined when it ends, or the two do not agree. */
export function whenOf(claim: Claim, said: Said): When | null | undefined {
  const field = fieldValidity(claim);
  if (!field) return said.when;
  const from = field.from?.slice(0, 10);
  if (!from || (field.until && field.until !== field.from)) return undefined;
  if (said.when) return firstDay(said.when) === from ? said.when : undefined;
  return { word: null, kind: field.until ? "as of" : "since", day: from };
}

export const firstDay = ({ day }: When) => `${day}-01-01`.slice(0, 10);

/** Whether a quote gives a claim's day, in the claim's own word for it when it has one. "Since 2026" does not give the 1st of January. */
function sameWhen(claim: When | null, quote: When | null): boolean {
  if (!claim || !quote) return claim === quote;
  return claim.kind === quote.kind && claim.day === quote.day && (claim.word === null || claim.word === quote.word);
}

/**
 * Whether a quote says what a claim says: every word, name, number and unit of
 * it in its place, but for {@link SMALL} ones, and no word of its own.
 */
export function supports(quote: Said, words: readonly string[], when: When | null): boolean {
  const within = (claim: readonly string[], said: readonly string[]) => {
    let at = 0;
    for (const w of claim) {
      if (w === said[at]) at += 1;
      else if (!SMALL.has(w)) return false;
    }
    return at === said.length;
  };
  return sameWhen(when, quote.when) && (within(words, quote.words) || within(plain(words), plain(quote.words)));
}
