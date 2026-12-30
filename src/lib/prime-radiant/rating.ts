/**
 * How well a claim is backed, as a rating a reader can check: how strong its
 * source is, how old it is, and whether a second, independent source says it.
 *
 * A SECOND SOURCE is counted only when nothing speaks against it
 * ({@link secondSources}), for a missed one costs a claim a little of its
 * rating and a false one misleads. Two documents are taken for one in doubt,
 * and a document says a fact only by the rule the night settles by (said.ts).
 *
 * Pure: no model, no I/O, and the clock is the caller's (`now`). It is worked
 * out when a page is read (service.ts) or the search vectors are loaded
 * (shard-index.ts), never written into a page: it changes as the claim ages
 * and as other pages come and go.
 * It is a hint about evidence, not a verification, so in search its lift stays
 * under a person's word (shard-index.ts `RATING_BOOST`).
 */

import { claimFactKey } from "./claims";
import { MONTH_NAMES } from "./identifiers";
import { named, plain, readSaid, supports, titlesAgree, unsure, whenOf } from "./said";
import { ownerVerified, type Claim, type PageFrontmatter } from "./schema";
import { FORMAT_WORDS, normWord, VERSION_WORDS } from "./subject";
import { fieldValidity, isValidityDate, validityRange } from "./validity";
import type { VaultSnapshot } from "./vault";
import { pathKey, versionGroups, versionIndex, versionPages } from "./versions";

export interface SourceQuote {
  path: string;
  quote: string;
}

/** An evidence note that says who wrote the claim: no words of a document. */
const WHO_NOTE = /^(?:added|edited|stated) by /i;

const text = (v: unknown): string => (typeof v === "string" ? v.trim() : "");

/** The documents a claim names, by path and by id, each once. */
export function namedSources(claim: Pick<Claim, "evidence">): string[] {
  return [...new Set(claim.evidence.filter((e) => e.kind === "source").flatMap((e) => [text(e.path), text(e.sourceId)]).filter((p) => p !== ""))];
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
  /** The day it was true on, by its own word or its page's, else the day it was written. */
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
  return a === b || alike(ownWords(a), ownWords(b));
}

/** Whether two page titles may be one document's: they differ in numbers, days and copy or version words alone, "Rent register 2023" and "Rent register 2025" too. */
export const sameTitle = (a: string, b: string) => ownWords(a).join("") === ownWords(b).join("");

function alike(x: readonly string[], y: readonly string[]): boolean {
  // Each word once, or "Bora Bora" and "Bora permit" would be one document from the one side alone.
  const [ours, theirs] = [new Set(x), new Set(y)];
  const shared = [...ours].filter((w) => theirs.has(w)).length;
  // "bluetowercopy" is "Blue tower copy"; a name with nothing left is within any other.
  const [short, long] = [x.join(""), y.join("")].sort((p, q) => p.length - q.length);
  return shared * 2 > Math.min(ours.size, theirs.size) || long.includes(short);
}

/**
 * Whether two source labels are one document as the whole vault knows it: by
 * their names ({@link sameSource}), or because they are tied. What stands
 * behind two pages is tied when the pages are versions of one document
 * (versions.ts) or their titles differ in numbers, days and version words
 * alone, and what one fact names together is tied, for a merge joined it there
 * (edit.ts), two versions as well as two papers. Ties add up, over any number
 * of pages, whatever those say: two revisions may be tied by an original that
 * does not hold their fact. A file named like a tied one is tied with it. A
 * page of the wiki is no document of its own: it counts as any other's copy.
 */
export function documentLinks(snapshot: Pick<VaultSnapshot, "pages">): (a: string, b: string) => boolean {
  const read = () => {
    const up = new Map<string, string>();
    const root = (x: string): string => {
      let top = x;
      for (let next = up.get(top); next !== undefined; next = up.get(top)) top = next;
      if (top !== x) up.set(x, top);
      return top;
    };
    const tie = (x: string, y: string) => {
      if (root(x) !== root(y)) up.set(root(x), root(y));
    };
    /** Each document by its name, any copy of it: its own words. */
    const docs = new Map<string, string[]>();
    const node = (label: string) => {
      const words = ownWords(label);
      const key = `doc:${words.join("") || label}`;
      docs.set(key, words);
      return key;
    };
    const versions = versionIndex(versionGroups(versionPages(snapshot)));
    const pages = snapshot.pages.flatMap(({ path, parsed }) => (parsed.ok ? [{ path, fm: parsed.frontmatter }] : []));
    for (const { path, fm } of pages) {
      tie(`page:${path}`, `title:${ownWords(fm.title).join("")}`);
      tie(`page:${path}`, `page:${versions.get(path) ?? path}`);
    }
    const groups = pages.map(({ path }) => root(`page:${path}`));
    const size = new Map<string, number>();
    for (const g of groups) size.set(g, (size.get(g) ?? 0) + 1);
    pages.forEach(({ fm }, i) => {
      const named = fm.claims.map((c) => namedSources(c).map(node));
      // The documents of a page alone are not tied by it: an overview has many.
      if (size.get(groups[i])! > 1) for (const doc of [...fm.sources.map(node), ...named.flat()]) tie(doc, groups[i]);
      for (const [first, ...rest] of named) for (const doc of rest) tie(first, doc);
    });
    return { docs, node, root, wiki: new Set(snapshot.pages.map((p) => pathKey(p.path))) };
  };
  // Read when two names first differ: most facts stand on one page alone.
  let vault: ReturnType<typeof read> | undefined;
  /** Of each file asked about: what the ones named like it are tied to, each with the one that is, or null for several. */
  const near = new Map<string, Map<string, string | null>>();
  return (a, b) => {
    if (sameSource(a, b)) return true;
    const { docs, node, root, wiki } = (vault ??= read());
    if (wiki.has(pathKey(a)) || wiki.has(pathKey(b))) return true;
    for (const label of [a, b]) {
      if (near.has(label)) continue;
      const words = ownWords(label);
      const own = node(label);
      const ties = new Map<string, string | null>([[root(own), own]]);
      for (const [key, other] of docs) if (key !== own && other.length > 0 && alike(words, other)) ties.set(root(key), ties.has(root(key)) ? null : key);
      near.set(label, ties);
    }
    const theirs = near.get(b)!;
    return [...near.get(a)!].some(([tie, x]) => theirs.has(tie) && (x === null || x !== theirs.get(tie)));
  };
}

/**
 * The documents behind a claim that another page's may second: every one it
 * names, once each is quoted and says all of it and nothing else (said.ts), and
 * the claim says itself which one thing it is about. A quote that says less,
 * more or otherwise leaves none.
 */
function backing(claim: Claim, page: Pick<PageFrontmatter, "status">): string[] {
  if (claim.status === "contested" || page.status === "deprecated" || unsure(claim.text)) return [];
  const said = readSaid(claim.text);
  const when = whenOf(claim, said);
  const quotes = sourceQuotes(claim);
  if (!named(plain(said.words)) || when === undefined || quotes.length !== claim.evidence.length) return [];
  return quotes.every((q) => !unsure(q.quote) && supports(readSaid(q.quote), said.words, when)) ? namedSources(claim) : [];
}

/** Whether two claims say one thing word for word, each value with its unit. {@link claimFactKey} finds them, but it folds case and small marks: "100 Mb" is not "100 MB", nor "10⁵" "105". */
const sameWords = (a: Claim, b: Claim) => JSON.stringify(readSaid(a.text)) === JSON.stringify(readSaid(b.text));

/**
 * The claims of a page that a second, independent document says too, by id:
 * another page has the same fact, in the same words and units ({@link
 * sameWords}) and for the same dates, about the same thing as far as the two
 * titles tell, each fact is {@link backing backed} by its own quotes, and no
 * document of the one is a document of the other ({@link documentLinks}). Two documents behind one claim
 * are never counted as two. For any page of one snapshot: the search index asks
 * for all of them.
 */
export function secondSources(snapshot: Pick<VaultSnapshot, "pages">): (path: string) => Set<string> {
  const pages = new Map(snapshot.pages.flatMap((p) => (p.parsed.ok ? [[p.path, p.parsed.frontmatter] as const] : [])));
  const read = () => {
    const facts = new Map<string, Array<{ path: string; claim: Claim }>>();
    for (const [path, fm] of pages) {
      for (const claim of fm.claims) {
        const key = claimFactKey(claim);
        const list = facts.get(key);
        if (list) list.push({ path, claim });
        else facts.set(key, [{ path, claim }]);
      }
    }
    return facts;
  };
  /** Which pages state a fact, and as which of their claims. Read when a claim first needs it: most pages have none that could be seconded. */
  let facts: ReturnType<typeof read> | undefined;
  const oneDocument = documentLinks(snapshot);
  const figures = (t: string) => String(t.match(/\d+/g));
  /** The day a claim that gives none, in its words or its fields, takes from its page. */
  const pageDay = (claim: Claim, fm: PageFrontmatter) => (isValidityDate(fm.as_of) && !whenOf(claim, readSaid(claim.text)) ? fm.as_of : null);
  return (path) => {
    const seconded = new Set<string>();
    const page = pages.get(path);
    for (const claim of page?.claims ?? []) {
      if (!facts && backing(claim, page!).length === 0) continue;
      const others = (facts ??= read()).get(claimFactKey(claim))!.filter((o) => o.path !== path && sameWords(o.claim, claim));
      const docs = others.length > 0 ? backing(claim, page!) : [];
      if (docs.length === 0) continue;
      const second = others.some((o) => {
        const fm = pages.get(o.path)!;
        if (figures(page!.title) !== figures(fm.title) || !titlesAgree([page!.title, fm.title], plain(readSaid(o.claim.text).words))) return false;
        if (pageDay(claim, page!) !== pageDay(o.claim, fm)) return false;
        const theirs = backing(o.claim, fm);
        return theirs.length > 0 && !docs.some((a) => theirs.some((b) => oneDocument(a, b)));
      });
      if (second) seconded.add(claim.id);
    }
    return seconded;
  };
}

/** {@link secondSources} of one page, as the page view asks. */
export const secondedClaims = (snapshot: Pick<VaultSnapshot, "pages">, path: string): Set<string> => secondSources(snapshot)(path);

/** What the rating reads of a claim. `second`: whether another document says it too ({@link secondSources}); without a vault to ask, none does. */
export function ratingFacts(claim: Claim, page?: Pick<PageFrontmatter, "verified" | "as_of">, second = false): RatingFacts {
  // The page's day is that of its figures: for a claim that gives no day of its own.
  const pageDay = isValidityDate(page?.as_of) && !fieldValidity(claim) ? page.as_of : null;
  return {
    source: sourceKind(claim, page),
    at: isValidityDate(claim.as_of) ? claim.as_of : (pageDay ?? claim.updatedAt ?? null),
    until: isValidityDate(claim.valid_until) ? claim.valid_until : null,
    state: claim.status === "contested" ? "disputed" : claim.historical === true ? "past" : "current",
    second,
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
