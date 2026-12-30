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

import { claimFactKey, claimTextKey } from "./claims";
import { MONTH_NAMES } from "./identifiers";
import { ownerVerified, type Claim, type PageFrontmatter } from "./schema";
import { FORMAT_WORDS, normWord, VERSION_WORDS } from "./subject";
import { isValidityDate, validityRange } from "./validity";
import type { VaultSnapshot } from "./vault";
import { versionGroups, versionIndex, versionPages } from "./versions";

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

/** The documents whose quoted words say a claim: one whose words lack a figure of it may say another. */
function sayingSources(claim: Pick<Claim, "text" | "evidence">): string[] {
  const figures = (t: string): string[] => t.match(/\d+/g) ?? [];
  return sourceQuotes(claim).flatMap((q) => (figures(claim.text).every((f) => figures(q.quote).includes(f)) ? [q.path] : []));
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
  ("edition ed new old latest current clean edited amended approved annotated redline scan scanned ocr backup bak orig print printed export exported compressed attachment update conflict conflicted conflicting " +
    "countersigned executed of на von de del di da do la re fw fwd aw wg tr rv sv entwurf borrador bozza brouillon rascunho ontwerp versie versión versione versão wersja gescannt escaneado másolat αντίγραφο 副本 コピー 사본 " +
    "kopie kopia copie copia cópia kopi kopio kópia kopya копия копія версия редакция").split(" "),
);
/** Numbers and days in words. */
const COUNT_WORDS = new RegExp(`^(?:${MONTH_NAMES}|(?:mon|tues|wednes|thurs|fri|satur|sun)day|st|nd|rd|th|one|two|three|four|five|six|seven|eight|nine|ten|first|fourth|fifth|sixth|[ivx]+)$`, "u");

/** The words of a source label's file name that are its document's own: no number, no day, no letter that counts, no copy, version or format word. */
function ownWords(label: string): string[] {
  let path = label.replace(/(\.\p{L}{1,5})[?#].*$/u, "$1");
  try {
    path = decodeURIComponent(path);
  } catch {
    // A "%" that is no escape: the name as it is.
  }
  const file = path.normalize("NFKC").replace(/^.*[/\\](?=.)/, "").replace(/\.(?=[^.]*\p{L})[\p{L}\p{N}]{1,5}$/u, "");
  // "BlueTowerV2" is "Blue Tower V 2".
  const words = file.replace(/(?<=\p{Ll})(?=\p{Lu})/gu, " ").toLowerCase().match(/\p{L}+/gu) ?? [];
  return words.filter((w) => w.length > 1 && !COUNT_WORDS.test(w) && !COPY_WORDS.has(w) && !VERSION_WORDS.has(normWord(w)) && !FORMAT_WORDS.has(w));
}

/**
 * Whether two source labels must be taken for one document. In doubt they are
 * one, for a missed second source costs a claim a little of its rating and a
 * false one misleads. They are two only when their file names still differ once
 * every number, day and copy or version word is out, and by half of their words
 * or more: "Invoice 417" and "invoice 418" are one by that, and so are "Blue
 * tower for Dana" and "Blue tower for Lee".
 */
export function sameSource(a: string, b: string): boolean {
  const [x, y] = [ownWords(a), ownWords(b)];
  const shared = x.filter((w) => y.includes(w)).length;
  // "bluetowercopy" is "Blue tower copy"; a name with nothing left is within any other.
  const [short, long] = [x.join(""), y.join("")].sort((p, q) => p.length - q.length);
  return a === b || shared * 2 > Math.min(x.length, y.length) || long.includes(short);
}

/**
 * Whether two source labels are one document as the whole vault knows it. By
 * their names ({@link sameSource}); or because they stand behind two pages that
 * are versions of one document (versions.ts), or whose titles differ in numbers,
 * days and version words alone; or because one fact names both: a merge joined
 * them there (edit.ts), of two versions as well as of two papers, and nothing on
 * the page says which. EVERY page is asked, whatever it says: two revisions may
 * be tied by an original that does not hold their fact. A page of the wiki is no
 * document of its own, so it counts as any other's copy.
 */
export function documentLinks(snapshot: Pick<VaultSnapshot, "pages">): (a: string, b: string) => boolean {
  const key = (label: string) => ownWords(label).join("") || label;
  /** The document's key → each group that ties documents → what it stands behind there: a page, or for a fact itself. */
  const read = () => {
    const versions = versionIndex(versionGroups(versionPages(snapshot)));
    const behind = new Map<string, Map<string, Set<string>>>();
    const put = (doc: string, group: string, member: string) => {
      const groups = behind.get(doc) ?? new Map<string, Set<string>>();
      behind.set(doc, groups.set(group, (groups.get(group) ?? new Set()).add(member)));
    };
    for (const { path, parsed } of snapshot.pages) {
      if (!parsed.ok) continue;
      const { title, sources, claims } = parsed.frontmatter;
      const named = claims.map(namedSources);
      const groups = [`title:${ownWords(title).join("")}`, `version:${versions.get(path) ?? path}`];
      for (const doc of new Set([...new Set([...sources, ...named.flat()])].map(key))) for (const g of groups) put(doc, g, path);
      named.forEach((docs, i) => docs.length > 1 && docs.map(key).forEach((doc) => put(doc, `fact:${path}:${i}`, doc)));
    }
    return { behind, wiki: new Set(snapshot.pages.map((p) => p.path)) };
  };
  // Read when two names first differ: most facts stand on one page alone.
  let vault: ReturnType<typeof read> | undefined;
  return (a, b) => {
    if (sameSource(a, b)) return true;
    const { behind, wiki } = (vault ??= read());
    if (wiki.has(a) || wiki.has(b)) return true;
    const [x, y] = [a, b].map((label) => behind.get(key(label)));
    // Behind two pages of one group, or two of one fact's: other documents of a single page are not tied by it.
    return [...(x ?? [])].some(([group, pages]) => {
      const others = y?.get(group);
      return others !== undefined && new Set([...pages, ...others]).size > 1;
    });
  };
}

/**
 * What the rating reads of a claim. `others` are the documents behind the same
 * fact on other pages ({@link otherSources}) and `oneDocument` tells whether two
 * are one ({@link documentLinks}); without them only the claim's own evidence
 * can name a second one, told apart by its file's name.
 */
export function ratingFacts(claim: Claim, page?: Pick<PageFrontmatter, "verified">, others: readonly string[] = [], oneDocument: (a: string, b: string) => boolean = sameSource): RatingFacts {
  const own = sayingSources(claim);
  return {
    source: sourceKind(claim, page),
    at: isValidityDate(claim.as_of) ? claim.as_of : (claim.updatedAt ?? null),
    until: isValidityDate(claim.valid_until) ? claim.valid_until : null,
    state: claim.status === "contested" ? "disputed" : claim.historical === true ? "past" : "current",
    // Both must say it in their own words: a document that is only named is no first source for another to second.
    second: own.length > 0 && [...own, ...others].some((p) => !oneDocument(own[0], p)),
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
 * that quote the same fact, in the same words and for the same dates, by claim
 * id. Which of them are this page's own document again is `oneDocument`'s to
 * say ({@link ratingFacts}).
 */
export function otherSources(page: { path: string; claims: readonly Claim[] }, pages: Iterable<{ path: string; claims: readonly Claim[] }>): Map<string, string[]> {
  const own = new Map<string, Claim[]>();
  for (const c of page.claims) own.set(claimTextKey(c.text), [...(own.get(claimTextKey(c.text)) ?? []), c]);
  const out = new Map<string, string[]>();
  for (const other of pages) {
    if (other.path === page.path) continue;
    for (const c of other.claims) {
      const id = own.get(claimTextKey(c.text))?.find((mine) => claimFactKey(mine) === claimFactKey(c))?.id;
      if (id && c.status !== "contested") out.set(id, [...(out.get(id) ?? []), ...sayingSources(c)]);
    }
  }
  return out;
}
