/**
 * How well a claim is backed, as a rating a reader can check: how strong its
 * source is, how old it is, and whether a second, independent source says it.
 *
 * Pure: no model, no I/O, and the clock is the caller's (`now`). It is worked
 * out when a page is read (service.ts) or the search vectors are loaded
 * (shard-index.ts), never written into a page: it changes as the claim ages.
 * It is a hint about evidence, not a verification, so in search its lift stays
 * under a person's word (shard-index.ts `RATING_BOOST`).
 */

import { claimTextKey } from "./claims";
import { ownerVerified, type Claim, type PageFrontmatter } from "./schema";
import { FORMAT_WORDS, normWord, VERSION_WORDS } from "./subject";
import { isValidityDate, validityRange } from "./validity";

export interface SourceQuote {
  path: string;
  quote: string;
}

/** An evidence note that says who wrote the claim: no words of a document. */
const WHO_NOTE = /^(?:added|edited|stated) by /i;

const text = (v: unknown): string => (typeof v === "string" ? v.trim() : "");

/** The documents a claim names, each once. */
function namedSources(claim: Pick<Claim, "evidence">): string[] {
  return [...new Set(claim.evidence.filter((e) => e.kind === "source").map((e) => text(e.path)).filter((p) => p !== ""))];
}

/**
 * The words of its sources a claim rests on: evidence of kind `source` with a
 * path and the quote the writer checked against that document. A claim someone
 * stated or edited has none, whatever else it lists: its words are theirs now.
 */
export function sourceQuotes(claim: Pick<Claim, "evidence">): SourceQuote[] {
  if (claim.evidence.some((e) => e.kind !== "source" || WHO_NOTE.test(text(e.note)))) return [];
  return claim.evidence.flatMap((e) => (text(e.path) !== "" && text(e.note) !== "" ? [{ path: text(e.path), quote: text(e.note) }] : []));
}

/**
 * Where a claim comes from, strongest first: `confirmed` a person verified it,
 * `quoted` its document says it in the quoted words, `named` a document is
 * named but not quoted, `stated` someone said it, `derived` worked out from
 * other pages, `none` nothing.
 */
export const SOURCE_STRENGTH = { confirmed: 1, quoted: 1, named: 0.6, stated: 0.5, derived: 0.3, none: 0 } as const;
export type SourceKind = keyof typeof SOURCE_STRENGTH;

/** All of a claim the rating reads. */
export interface RatingFacts {
  source: SourceKind;
  /** The day it was true on, else the day it was written. */
  at: string | null;
  /** The last day it holds, when it says so. */
  until: string | null;
  /** `past`: marked as an older state; `disputed`: contested. */
  state: "current" | "past" | "disputed";
  /** A second document, no copy or version of the first, says the same. */
  second: boolean;
}

function sourceKind(claim: Pick<Claim, "evidence" | "verified" | "status">, page?: Pick<PageFrontmatter, "verified">): SourceKind {
  if (ownerVerified(claim, page)) return "confirmed";
  if (sourceQuotes(claim).length > 0) return "quoted";
  if (claim.evidence.some((e) => e.kind === "stated" || e.kind === "edit")) return "stated";
  if (namedSources(claim).length > 0 || claim.evidence.some((e) => text(e.sourceId) !== "")) return "named";
  return claim.evidence.length > 0 ? "derived" : "none";
}

/** File-name words that say which copy or version this is, beside subject.ts's: other systems' words for a copy, and for a sending or a scan of it. */
const COPY_WORDS: ReadonlySet<string> = new Set(
  ("v r edition ed new old latest current clean edited amended approved annotated redline scan scanned ocr backup bak orig print printed export exported compressed attachment update conflict conflicted conflicting " +
    "countersigned executed first fourth fifth of на von de del di da do la re fw fwd aw wg tr rv sv entwurf borrador bozza brouillon rascunho ontwerp versie versión versione versão wersja gescannt escaneado másolat αντίγραφο 副本 コピー 사본 " +
    "kopie kopia copie copia cópia kopi kopio kópia kopya копия копія версия редакция").split(" "),
);
const isCopyWord = (w: string) => COPY_WORDS.has(w) || VERSION_WORDS.has(normWord(w)) || FORMAT_WORDS.has(w);
/** "2026-05-01", "01-05-2026" */
const A_DAY = /^(?:(?:19|20)\d{2}-\d{1,2}-\d{1,2}|\d{1,2}-\d{1,2}-(?:19|20)\d{2})$/;

/**
 * A source label's file name as a document's: its words with every copy,
 * version and format word out, and its numbers. A short number in brackets or
 * behind such a word is the copy's, not the document's: "Copy (2)", "version
 * 2", "v2.1".
 */
function sourceName(label: string): { words: string; numbers: string; marks: string } {
  let path = label.replace(/(\.\p{L}{1,5})[?#].*$/u, "$1");
  try {
    path = decodeURIComponent(path);
  } catch {
    // A "%" that is no escape: the name as it is.
  }
  const file = path
    .normalize("NFKC")
    .replace(/^.*[/\\](?=.)/, "")
    .replace(/\.(?=[^.]*\p{L})[\p{L}\p{N}]{1,5}$/u, "")
    // "(2)", "(Dana's conflicted copy 2026-05-01)", and the computer a synced copy came from
    .replace(/\(([^()]*)\)/g, (all, inside: string) => (/^\s*\d{1,3}\s*$/.test(inside) || inside.toLowerCase().split(/[^\p{L}]+/u).some((w) => w.length > 2 && isCopyWord(w)) ? " copy " : all))
    .replace(/-(?:[A-Z0-9]+-PC|(?:DESKTOP|LAPTOP)-[A-Z0-9]+)$/, " copy ")
    // One day in two spellings; the time of day behind it says when it was scanned or saved.
    .replace(/(?<!\d)((?:19|20)\d{2})[-_. ]?(0[1-9]|1[0-2])[-_. ]?(0[1-9]|[12]\d|3[01])(?:[-_ T]+\d{2}[-_.: ]?\d{2}[-_.: ]?\d{2})?(?!\d)/g, "$1-$2-$3");
  // "BlueTowerV2" is "Blue Tower V 2".
  const parts = file.replace(/(?<=\p{Ll})(?=\p{Lu})|(?<=\p{L})(?=\p{N})|(?<=\p{N})(?=\p{L})/gu, " ").toLowerCase().match(/\p{L}+|\p{N}+/gu) ?? [];
  const out = { words: "", numbers: [] as string[], marks: "" };
  let behindCopy = false;
  for (const part of parts) {
    if (/^\p{N}/u.test(part)) {
      if (behindCopy && part.length <= 2) continue;
      behindCopy = false;
      out.numbers.push(part);
    } else if (/^(?:st|nd|rd|th)$/.test(part)) out.numbers.pop(); // "2nd version"
    else if (isCopyWord(part)) {
      behindCopy = true;
      out.marks += ` ${part}`;
    } else if (!behindCopy || !/^(?:one|two|three|four|five|[a-h])$/.test(part)) {
      behindCopy = false;
      out.words += part;
    }
  }
  return { ...out, numbers: out.numbers.join("-") };
}

/**
 * Whether two source labels name one document: the same path, or by its file
 * name a copy or a version of it, in any folder and any format. In doubt they
 * are one, for a second source must surely be another. They are two when both
 * have a number or a day of their own ("invoice 417" and "invoice 418"), but
 * for the days of two versions ("draft 2026-05-01", "final 2026-06-01").
 */
export function sameSource(a: string, b: string): boolean {
  if (a === b) return true;
  const [x, y] = [sourceName(a), sourceName(b)].sort((p, q) => p.words.length - q.words.length);
  // "leasecopy" is "lease copy"
  if (x.words !== y.words && !(x.words !== "" && y.words.startsWith(x.words) && y.words.length > x.words.length + 3 && isCopyWord(y.words.slice(x.words.length)))) return false;
  if (x.numbers === y.numbers) return true;
  return x.words !== "" && (x.numbers === "" || y.numbers === "" || (x.marks !== y.marks && A_DAY.test(x.numbers) && A_DAY.test(y.numbers)));
}

/**
 * What the rating reads of a claim. `others` are the documents behind the same
 * fact on other pages ({@link otherSources}); without them only the claim's
 * own evidence can name a second one.
 */
export function ratingFacts(claim: Claim, page?: Pick<PageFrontmatter, "verified">, others: readonly string[] = []): RatingFacts {
  const own = namedSources(claim);
  const all = [...own, ...others];
  return {
    source: sourceKind(claim, page),
    at: isValidityDate(claim.as_of) ? claim.as_of : (claim.updatedAt ?? null),
    until: isValidityDate(claim.valid_until) ? claim.valid_until : null,
    state: claim.status === "contested" ? "disputed" : claim.historical === true ? "past" : "current",
    second: own.length > 0 && all.some((p) => !sameSource(own[0], p)),
  };
}

export type RatingLevel = "strong" | "fair" | "weak";
/** Why, in the order it is said: the source, the age, the second source. */
export type RatingReason = SourceKind | "recent" | "aging" | "old" | "past" | "disputed" | "second" | "single";

export interface ClaimRating {
  /** 0..1 */
  score: number;
  level: RatingLevel;
  reasons: RatingReason[];
}

const DAY_MS = 86_400_000;
/** A claim counts as recent this long, then loses its age's share evenly until it counts as old. */
export const RECENT_DAYS = 180;
export const OLD_DAYS = 3 * 365;
const WEIGHTS = { source: 0.5, age: 0.25, second: 0.25 } as const;
const STRONG = 0.8;
const FAIR = 0.5;
/** The most a disputed claim can score: it is always weak. */
const DISPUTED = 0.1;

/** The rating of a claim: {@link WEIGHTS} of source, age and a second source; a disputed claim is weak whatever backs it. Pure. */
export function rateClaim(facts: RatingFacts, now: Date): ClaimRating {
  const written = facts.at ? Date.parse(facts.at) : Number.NaN;
  const days = Number.isFinite(written) ? Math.max(0, (now.getTime() - written) / DAY_MS) : OLD_DAYS;
  const ended = facts.until ? (validityRange({ from: null, until: facts.until, source: "claim" })?.[1] ?? Infinity) < now.getTime() : false;
  const past = facts.state === "past" || ended;
  const age = past ? 0 : days <= RECENT_DAYS ? 1 : Math.max(0, 1 - (days - RECENT_DAYS) / (OLD_DAYS - RECENT_DAYS));
  // A person who confirmed it is an independent check by themselves.
  const second = facts.second || facts.source === "confirmed";
  const raw = WEIGHTS.source * SOURCE_STRENGTH[facts.source] + WEIGHTS.age * age + (second ? WEIGHTS.second : 0);
  const score = Math.round(Math.min(raw, facts.state === "disputed" ? DISPUTED : 1) * 1000) / 1000;
  return {
    score,
    level: score >= STRONG ? "strong" : score >= FAIR ? "fair" : "weak",
    reasons: [
      ...(facts.state === "disputed" ? (["disputed"] as const) : []),
      facts.source,
      past ? "past" : age === 1 ? "recent" : age > 0 ? "aging" : "old",
      ...(facts.source === "quoted" || facts.source === "named" ? [facts.second ? ("second" as const) : ("single" as const)] : []),
    ],
  };
}

/**
 * The documents behind each claim of `page` on the OTHER pages of the vault
 * that state the same fact in the same words, by claim id. A page that is a
 * version of this one (`versions`, versions.ts) says nothing new.
 */
export function otherSources(
  page: { path: string; claims: readonly Claim[] },
  pages: Iterable<{ path: string; claims: readonly Claim[] }>,
  versions: ReadonlyMap<string, string> = new Map(),
): Map<string, string[]> {
  const ids = new Map<string, string>();
  for (const c of page.claims) ids.set(claimTextKey(c.text), c.id);
  const out = new Map<string, string[]>();
  const version = versions.get(page.path);
  for (const other of pages) {
    if (other.path === page.path || (version !== undefined && versions.get(other.path) === version)) continue;
    for (const c of other.claims) {
      const id = ids.get(claimTextKey(c.text));
      if (id && c.status !== "contested") out.set(id, [...(out.get(id) ?? []), ...namedSources(c)]);
    }
  }
  return out;
}
