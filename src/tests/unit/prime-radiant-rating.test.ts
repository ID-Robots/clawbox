/**
 * The rating of a claim (rating.ts): a pure function of how strong its source
 * is, how old it is and whether a second, independent source says it. Fixtures
 * are synthetic.
 */
import { describe, expect, it } from "vitest";
import { documentLinks, OLD_DAYS, rateClaim, RECENT_DAYS, ratingFacts, sameSource, secondedClaims, SOURCE_STRENGTH, type RatingFacts } from "@/lib/prime-radiant/rating";
import { readSaid } from "@/lib/prime-radiant/said";
import type { Claim, PageFrontmatter } from "@/lib/prime-radiant/schema";
import { claim, pageText, snapshot } from "../helpers/prime-radiant-fixtures";

const NOW = new Date("2026-05-20T00:00:00.000Z");
const daysAgo = (n: number) => new Date(NOW.getTime() - n * 86_400_000).toISOString();
const facts = (extra: Partial<RatingFacts> = {}): RatingFacts => ({ source: "quoted", at: daysAgo(10), until: null, state: "current", second: false, ...extra });
const quote = (path: string, note = "ships blue widgets") => ({ kind: "source", path, note });

describe("rateClaim", () => {
  it("is pure: the same facts and the same clock give the same rating, and nothing given is changed", () => {
    const f = Object.freeze(facts());
    expect(rateClaim(f, NOW)).toEqual(rateClaim({ ...f }, new Date(NOW)));
    expect(rateClaim(f, NOW)).toEqual({ score: 0.75, level: "fair", reasons: ["quoted", "recent", "single"] });
  });

  it("rises with the strength of the source, everything else the same", () => {
    const kinds = ["quoted", "named", "stated", "derived", "none"] as const;
    const scores = kinds.map((source) => rateClaim(facts({ source }), NOW).score);
    expect([...scores].sort((a, b) => b - a)).toEqual(scores);
    expect(new Set(scores).size).toBe(kinds.length);
    expect(SOURCE_STRENGTH.confirmed).toBe(1);
  });

  it("falls with age: whole while recent, then evenly, gone once old or no longer true", () => {
    const at = (n: number) => rateClaim(facts({ at: daysAgo(n) }), NOW);
    expect(at(1).score).toBe(at(RECENT_DAYS).score);
    expect(at(RECENT_DAYS + 200).score).toBeLessThan(at(RECENT_DAYS).score);
    expect(at(RECENT_DAYS + 600).score).toBeLessThan(at(RECENT_DAYS + 200).score);
    expect(at(OLD_DAYS)).toMatchObject({ score: 0.5, reasons: ["quoted", "old", "single"] });
    expect(at(RECENT_DAYS + 200).reasons).toContain("aging");
    // The same facts later on: only the clock moved.
    expect(rateClaim(facts(), new Date(NOW.getTime() + OLD_DAYS * 86_400_000)).score).toBe(0.5);
    expect(rateClaim(facts({ state: "past" }), NOW)).toMatchObject({ score: 0.5, reasons: ["quoted", "past", "single"] });
    expect(rateClaim(facts({ until: "2026-05-19" }), NOW).reasons).toContain("past");
    expect(rateClaim(facts({ until: "2026-05-20" }), NOW).reasons).toContain("recent");
  });

  it("rises with a second source: only then is a claim well backed", () => {
    expect(rateClaim(facts({ second: true }), NOW)).toEqual({ score: 1, level: "strong", reasons: ["quoted", "recent", "second"] });
    expect(rateClaim(facts({ second: true, at: daysAgo(OLD_DAYS) }), NOW).level).toBe("fair");
  });

  it("counts a person's confirmation as the independent check: a recent one is well backed on its own", () => {
    expect(rateClaim(facts({ source: "confirmed" }), NOW)).toEqual({ score: 1, level: "strong", reasons: ["confirmed", "recent"] });
    expect(rateClaim(facts({ source: "confirmed", at: daysAgo(OLD_DAYS) }), NOW)).toEqual({ score: 0.75, level: "fair", reasons: ["confirmed", "old"] });
  });

  it("calls a disputed claim weak whatever backs it", () => {
    expect(rateClaim(facts({ second: true, state: "disputed" }), NOW)).toEqual({ score: 0.1, level: "weak", reasons: ["disputed", "quoted", "recent", "second"] });
  });
});

describe("ratingFacts", () => {
  it("reads the source: a quote, a named document, someone's word, other pages, nothing", () => {
    const kind = (evidence: Record<string, unknown>[], extra = {}) => ratingFacts(claim("a/b/c", "x", { evidence: evidence as never, ...extra })).source;
    expect(kind([quote("docs/a.md")])).toBe("quoted");
    expect(kind([{ kind: "source", path: "docs/a.md" }])).toBe("named");
    // Who added it is no quote; an edited claim says more than its old quote does.
    expect(kind([{ kind: "source", path: "docs/a.md", note: "added by assistant" }])).toBe("named");
    expect(kind([quote("docs/a.md"), { kind: "edit", note: "edited by owner" }])).toBe("stated");
    expect(kind([{ kind: "structure", note: "worked out" }])).toBe("derived");
    expect(kind([])).toBe("none");
    expect(kind([], { verified: { at: daysAgo(1), by: "owner" } })).toBe("confirmed");
    // The assistant's own stamp and the system's mark are no person's word.
    expect(kind([], { verified: { at: daysAgo(1), by: "assistant" } })).toBe("none");
    expect(kind([], { checked: { at: daysAgo(1), by: "system", why: "same-fact" } })).toBe("none");
  });

  it("takes the age from the claim's own day, then from its page's, then from the day it was written", () => {
    const page = { verified: null, as_of: "2019-01-01" };
    const at = (extra = {}, of: Pick<PageFrontmatter, "verified" | "as_of"> = page) => ratingFacts(claim("a/b/c", "x", { updatedAt: "2026-05-01T00:00:00.000Z", ...extra }), of).at;
    expect(at()).toBe("2019-01-01");
    expect(rateClaim(ratingFacts(claim("a/b/c", "x", { updatedAt: daysAgo(10), evidence: [quote("docs/a.md")] }), page), NOW).reasons).toContain("old");
    expect(at({ as_of: "2026-04-01" })).toBe("2026-04-01");
    // One that says since when it holds is not of the page's day.
    expect(at({ valid_from: "2026-04-01" })).toBe("2026-05-01T00:00:00.000Z");
    // A day nobody can read is none, on either side.
    expect(at({ as_of: "last spring" })).toBe("2019-01-01");
    for (const of of [{ verified: null, as_of: "last spring" }, { verified: null }]) expect(at({}, of)).toBe("2026-05-01T00:00:00.000Z");
  });

  it("counts no second source by itself, whatever documents the claim names", () => {
    const two = claim("a/b/c", "x", { evidence: [quote("docs/survey.pdf"), quote("mail/permit.txt")] });
    expect(ratingFacts(two).second).toBe(false);
    expect(ratingFacts(two, undefined, true).second).toBe(true);
  });
});

describe("sameSource", () => {
  it("tells two documents apart by names that differ in half of their words or more", () => {
    const two = [["Blue tower.pdf", "Red tower.pdf"], ["globex-lease.pdf", "contoso-lease signed.pdf"], ["Lease.pdf", "Office costs 2026.xlsx"], ["invoice 417.pdf", "receipt 417.pdf"], ["2026-05-01 minutes.md", "2026-05-01 budget.md"]];
    expect(two.filter(([a, b]) => sameSource(`docs/${a}`, `docs/${b}`))).toEqual([]);
  });

  it("takes names for one document when only numbers, days, letters or a few words tell them apart", () => {
    const one = [
      ["invoice-00417.pdf", "invoice-00418 copy.pdf"], ["invoice 418.pdf", "invoice copy 417.pdf"], ["2026-05-01.md", "2026-05-08.md"], ["report 2026-05-01.md", "report 2026-05-08.md"], ["report 1 May 2026.md", "report 8 June 2026.md"], ["monday report.md", "friday report.md"],
      ["flat 2 lease signed.pdf", "flat 3 lease signed.pdf"], ["flat A lease.pdf", "flat B lease.pdf"], ["part one.pdf", "part two.pdf"], ["annex II.pdf", "annex IV.pdf"], ["budget 2026 final.xlsx", "budget 2027 final.xlsx"],
      ["Blue tower.pdf", "Blue tower invoice.pdf"], ["Blue tower for Dana.pdf", "Blue tower for Lee.pdf"], ["Blue tower draft 2026-05-01.docx", "Blue tower final 2026-06-01.pdf"], ["Blue tower scanned 20260501 103045.pdf", "Blue tower scanned 2026-05-01.pdf"],
      ["417.pdf", "Blue tower.pdf"], ["scan (2).pdf", "Blue tower.pdf"],
      // A word said twice is one word.
      ["Bora Bora.pdf", "Bora permit.pdf"],
    ];
    expect(one.filter(([a, b]) => !sameSource(`docs/${a}`, `docs/${b}`) || !sameSource(`docs/${b}`, `docs/${a}`))).toEqual([]);
  });

  it("takes names that differ in their numbers alone for one document, whatever number it is and wherever it stands", () => {
    const places = ["Blue tower version #.pdf", "Blue tower #.pdf", "Blue tower v#.docx", "BlueTower#.pdf", "Blue_tower_(#).pdf", "# Blue tower.pdf", "Blue tower No. #.pdf", "invoice-#.pdf", "INV#/scan.pdf", "#.pdf", "flat # lease rev #.pdf"];
    const numbers = ["1", "2", "12", "001", "002", "417", "0042", "2026", "10000", "20260501", "1.2", "3-4", "A12"];
    const named = (place: string, n: string) => `docs/${place.replaceAll("#", n)}`;
    expect(places.flatMap((place) => numbers.flatMap((x) => numbers.filter((y) => !sameSource(named(place, x), named(place, y))).map((y) => `${place}: ${x}, ${y}`)))).toEqual([]);
  });
});

describe("secondedClaims", () => {
  const RENT = "The north office rent is 300 EUR.";
  const SAYS = "north office rent is 300 EUR";
  interface Page {
    title?: string;
    source?: string;
    quote?: string;
    page?: Partial<PageFrontmatter>;
    fact?: Partial<Claim>;
    text?: string;
  }
  const page = (title: string, source: string, { text = RENT, quote: words = SAYS, page: fm, fact }: Page) =>
    pageText({ title, sources: [source], claims: [claim("acme/north/rent", text, { evidence: [quote(source, words)], ...fact })], ...fm }, "A made-up page.\n");
  /** Which of two pages with the fact have a second source for it, whatever else the vault holds. */
  const seconded = (a: Page = {}, b: Page = {}, more: Record<string, string> = {}): string => {
    const vault = snapshot({
      "concepts/a.md": page(a.title ?? "North office", a.source ?? "docs/survey.pdf", a),
      "concepts/b.md": page(b.title ?? "North office notes", b.source ?? "mail/permit.txt", b),
      ...more,
    });
    return ["a", "b"].filter((p) => secondedClaims(vault, `concepts/${p}.md`).has("acme/north/rent")).join("");
  };
  /** A page that does not say it. */
  const silent = (title: string, source: string, extra: Partial<PageFrontmatter> = {}) => pageText({ title, sources: [source], ...extra }, "A made-up page.\n");
  const revisionOf = (original: string) => ({ version_of: original });

  it("counts another document that says the fact in full, for both pages", () => {
    expect(seconded()).toBe("ab");
    expect(seconded({}, { quote: "North office rent: €300" })).toBe("ab");
    // A fact without a day of its own is of its page's: two days are two facts.
    const [may, june] = [{ page: { as_of: "2026-05-01" } }, { page: { as_of: "2026-06-01" } }];
    expect([seconded(may, may), seconded(may, june), seconded(may)]).toEqual(["ab", "", ""]);
    const dated = { text: "The north office rent is 300 EUR as of 1 April 2026.", quote: "north office rent is 300 EUR as of 1 April 2026" };
    expect(seconded({ ...may, ...dated }, { ...june, ...dated })).toBe("ab");
    // Versions and documents of other things take nothing from it.
    expect(seconded({}, {}, { "concepts/lease.md": silent("Lease", "docs/lease.pdf"), "concepts/signed.md": silent("Contract", "docs/contract.pdf", revisionOf("concepts/lease.md")), "concepts/hub.md": silent("Offices", "docs/survey.pdf", { sources: ["docs/survey.pdf", "mail/permit.txt"] }) })).toBe("ab");
  });

  it.each([
    "Blue tower - Copy (2).pdf", "Blue tower version 2.pdf", "Blue tower - Copy.pdf", "Blue tower (1).pdf", "Blue tower (copy 3).pdf", "Copy of Blue tower.pdf", "Copy (2) of Blue tower.pdf", "Blue tower copy 2.pdf", "Blue tower 2.pdf", "Blue tower v2.pdf", "Blue tower V2.1.pdf", "Blue tower version 002.pdf",
    "Blue_tower_v3_final.docx", "BlueTowerV2.pdf", "Blue tower rev 4.pdf", "Blue tower 2nd version.pdf", "Blue tower, version two.pdf", "Blue tower draft 3.pdf", "Blue tower (final) (2).pdf", "Blue tower 2026-05-01.pdf", "Blue tower - Kopie.pdf", "Blue tower - копие (2).pdf",
    "Blue tower.docx.pdf", "Blue tower.pdf.bak", "Blue tower scan.pdf", "blue%20tower.pdf", "Blue tower.pdf#page=3", "Fwd Blue tower.eml", "Blue tower (Dana's conflicted copy 2026-05-01).pdf", "Kopie von Blue tower.pdf", "Blue tower - Entwurf.pdf", "Blue tower Rev B.pdf", "bluetowercopy.pdf", "Blue tower-LINDEN-PC.pdf", "Blue tower - countersigned.pdf",
  ])("never counts %s beside Blue tower.pdf", (name) => {
    expect(["Blue tower.pdf", "Blue tower version 7.pdf", "Blue tower version 001.pdf"].map((other) => seconded({ source: `docs/${other}` }, { source: `docs/${name}` }))).toEqual(["", "", ""]);
  });

  it("never counts a document whose words say less, more or otherwise, on either side", () => {
    const words = SAYS.split(" ");
    const put = ["not", "no", "was", "never", "about", "over", "south", "deposit", "400", "3", "USD", "-", "until", "zebra", "other"];
    const quotes = words.flatMap((w, i) => [
      ...(w === "is" ? [] : [words.toSpliced(i, 1)]),
      ...put.flatMap((x) => [words.toSpliced(i, 1, x), words.toSpliced(i, 0, x)]),
    ]).concat(put.map((x) => [...words, x])).map((q) => q.join(" ")).filter((q) => JSON.stringify(readSaid(q)) !== JSON.stringify(readSaid(SAYS)));
    const more = ["The north office rent is not 300 EUR", "north office rent is 300 EUR a month", "north office rent is 300 EUR since 2024", "north office rent is 300 EUR?", "It is not true that the north office rent is 300 EUR.", "north office rent is 300 EUR. This is wrong.", "north office rent is 300 USD", "300"];
    expect(quotes.length).toBeGreaterThan(150);
    expect([...quotes, ...more].filter((q) => seconded({}, { quote: q }) !== "" || seconded({ quote: q }) !== "")).toEqual([]);
    // One quote that says otherwise leaves it out, also beside one that says it.
    expect(seconded({}, { fact: { evidence: [quote("mail/permit.txt", SAYS), quote("mail/permit.txt", "north office rent is not 300 EUR")] } })).toBe("");
  });

  /** Both pages say the disk is this big, each in its own document's words. */
  const disk = (size: string): Page => ({ text: `The north server disk is ${size}.`, quote: `north server disk is ${size}` });

  it("never counts one figure in another unit, though only the case of a letter or a small mark tells them apart", () => {
    const sizes = ["100 MB", "100 Mb", "100 mB", "100 mb", "100MB/s", "100Mb/s", "5 kW", "5 KW", "5 mW", "5 MW", "5 m", "5 M", "5 mm", "5 Mm", "105 GB", "10⁵ GB", "100 m2", "100 m²", "100 m³", "2½ TB", "21/2 TB", "21⁄2 TB"];
    // Each beside itself is a second source, so nothing but the unit holds a pair apart.
    expect(sizes.filter((x) => seconded(disk(x), disk(x)) !== "ab")).toEqual([]);
    expect(sizes.flatMap((x) => sizes.filter((y) => x !== y && seconded(disk(x), disk(y)) !== "").map((y) => `${x} / ${y}`))).toEqual([]);
    // The case of any other letter tells two apart as well, but for the first of the text and a currency's.
    const flipped = [...RENT].flatMap((c, i) => {
      const other = c === c.toUpperCase() ? c.toLowerCase() : c.toUpperCase();
      return i > 0 && other !== c && !/[EUR]/.test(c) ? [RENT.slice(0, i) + other + RENT.slice(i + 1)] : [];
    });
    expect(flipped.length).toBeGreaterThan(18);
    expect(flipped.filter((text) => seconded({}, { text, quote: text }) !== "")).toEqual([]);
    expect(seconded({}, { text: RENT.replace("EUR", "eur"), quote: SAYS })).toBe("ab");
  });

  it("never counts a day the quote does not give in full, whichever page the lesser quote is on", () => {
    const from = (words: string, fields: Partial<Claim>): Page => ({ quote: `${SAYS} ${words}`, fact: { evidence: [quote("docs/survey.pdf", `${SAYS} ${words}`)], ...fields } });
    const onPermit = (p: Page): Page => ({ ...p, fact: { ...p.fact, evidence: [quote("mail/permit.txt", p.quote!)] } });
    const day: Array<[fields: Partial<Claim>, full: string, less: string[]]> = [
      [{ valid_from: "2026-01-01" }, "since 1 January 2026", ["since 2026", "since January 2026", "from 2026"]],
      [{ as_of: "2026-05-01" }, "as of 1 May 2026", ["as of May 2026", "as of 2026"]],
      [{ valid_from: "2026-05-01", valid_until: "2026-05-01" }, "as of 2026-05-01", ["as of May 2026"]],
    ];
    expect(day.map(([f, full]) => seconded(from(full, f), onPermit(from(full, f))))).toEqual(["ab", "ab", "ab"]);
    expect(day.flatMap(([f, full, less]) => less.filter((x) => seconded(from(x, f), onPermit(from(full, f))) !== "" || seconded(from(full, f), onPermit(from(x, f))) !== ""))).toEqual([]);
  });

  it("never counts a figure that reads two ways, but an amount of money does not", () => {
    // The last holds a sign only its own font can show.
    expect(["1.200 kg", "1,200 kg", "1.200", "12,500 GB", "20 \uf0b0"].map((x) => seconded(disk(x), disk(x)))).toEqual(["", "", "", "", ""]);
    expect(["1.250,5 kg", "0.125 mm", "1,200 EUR", "1,200,000 GB"].map((x) => seconded(disk(x), disk(x)))).toEqual(["ab", "ab", "ab", "ab"]);
  });

  it("never counts the same words about another thing, or about one the fact does not name itself", () => {
    const rent = { text: "The office rent is 300 EUR.", quote: "office rent is 300 EUR" };
    const pages: Array<[Page, Page]> = [
      [{ ...rent, title: "North office" }, { ...rent, title: "South office" }], [{ ...rent, title: "North office" }, { ...rent, title: "North office notes" }], [{ ...rent, title: "North office and South office" }, { ...rent, title: "North office and South office notes" }],
      [{ title: "Acme" }, { title: "Globex" }], [{ title: "North office 2025" }, { title: "North office notes 2026" }], [{}, { title: "North office of Globex" }],
      [{ title: "North office, 100 MB plan" }, { title: "North office, 100 Mb plan notes" }], [{ title: "North office +5" }, { title: "North office -5 notes" }],
    ];
    expect(pages.map(([a, b]) => seconded(a, b))).toEqual(pages.map(() => ""));
  });

  it("never counts a disputed fact, one of other dates, one someone stated or changed, one that only names its document, or a page that was replaced", () => {
    const facts: Page[] = [
      { fact: { status: "contested" } }, { fact: { as_of: "2019-01-01" } }, { fact: { historical: true } }, { fact: { evidence: [{ kind: "source", path: "mail/permit.txt" }] } }, { fact: { evidence: [{ kind: "source", sourceId: "source-7", note: SAYS }] } },
      { fact: { evidence: [quote("mail/permit.txt", SAYS), { kind: "edit", note: "edited by owner" }] } }, { fact: { evidence: [{ kind: "stated", note: "stated by owner" }] } }, { page: { status: "deprecated" } },
      { fact: { evidence: [quote("concepts/hub.md", SAYS)] } }, { fact: { evidence: [quote("./concepts/hub", SAYS)] } },
    ];
    const hub = { "concepts/hub.md": silent("Offices", "docs/list.pdf") };
    expect(facts.map((x) => seconded({}, x, hub) + seconded(x, {}, hub))).toEqual(facts.map(() => ""));
  });

  it("never counts two versions of one document, by whatever pages they are tied", () => {
    const original = "concepts/original.md";
    const tied: Array<[why: string, a: Page, b: Page, more?: Record<string, string>]> = [
      ["an original both name", { page: revisionOf(original) }, { page: revisionOf(original) }, { [original]: silent("Plan", "docs/plan.pdf") }],
      ["an original that is gone", { page: revisionOf(original) }, { page: revisionOf("./concepts/original") }],
      ["a revision and its original", {}, { page: revisionOf("concepts/a.md") }],
      ["a draft and a final by their titles", { title: "North office draft" }, { title: "North office final" }],
      ["titles that differ in a number", { title: "North office version 001" }, { title: "North office version 002" }],
      ["a revision of a revision", {}, { page: revisionOf("concepts/between.md") }, { "concepts/between.md": silent("Plan", "docs/plan.pdf", revisionOf("concepts/a.md")) }],
      ["another page's revision that has the file", {}, {}, { "concepts/c.md": silent("Permit", "mail/permit.txt", revisionOf("concepts/a.md")) }],
      ["two other pages", {}, {}, { "concepts/c.md": silent("Survey", "docs/survey.pdf"), "concepts/d.md": silent("Permit", "mail/permit.txt", revisionOf("concepts/c.md")) }],
      ["two pairs of other pages, through a file between", {}, {}, {
        "concepts/c.md": silent("Survey", "docs/survey.pdf"), "concepts/d.md": silent("Plan", "docs/plan.pdf", revisionOf("concepts/c.md")),
        "concepts/e.md": silent("Sketch", "docs/plan.pdf"), "concepts/f.md": silent("Permit", "mail/permit.txt", revisionOf("concepts/e.md")),
      }],
      ["files named like the tied ones", { source: "docs/office survey for Dana.pdf" }, { source: "mail/building permit for Lee.txt" }, { "concepts/c.md": silent("Survey", "docs/office survey.pdf"), "concepts/d.md": silent("Permit", "mail/building permit.txt", revisionOf("concepts/c.md")) }],
      ["titles that differ in a day", {}, {}, { "concepts/c.md": silent("Minutes 2026-05-01", "docs/survey.pdf"), "concepts/d.md": silent("Minutes 2026-05-08", "mail/permit.txt") }],
      ["one fact that names both", {}, {}, { "concepts/c.md": pageText({ title: "Offices", claims: [claim("acme/offices/x", "Offices are open.", { evidence: [quote("docs/survey.pdf"), quote("mail/permit.txt")] })] }, "A made-up page.\n") }],
      ["the fact itself after a merge", { fact: { evidence: [quote("docs/survey.pdf", SAYS), quote("mail/permit.txt", SAYS)] } }, {}],
      ["one id for both files", { fact: { evidence: [{ ...quote("docs/survey.pdf", SAYS), sourceId: "source.lease" }] } }, { fact: { evidence: [{ ...quote("mail/permit.txt", SAYS), sourceId: "source.lease" }] } }],
    ];
    expect(tied.map(([why, a, b, more]) => [why, seconded(a, b, more)])).toEqual(tied.map(([why]) => [why, ""]));
  });
});

describe("documentLinks", () => {
  const from = (title: string, sources: string[], extra = {}) => pageText({ title, sources, ...extra }, "A made-up page.\n");
  const vault = snapshot({
    "concepts/original.md": from("Tower survey", ["docs/plan.pdf"]),
    "concepts/one.md": from("Floor list", ["docs/alpha.pdf"], { version_of: "concepts/original.md" }),
    "concepts/two.md": from("Permit letter", ["mail/beta.txt"], { version_of: "concepts/original.md" }),
    "concepts/hub.md": from("Towers", ["docs/alpha.pdf", "docs/gamma.pdf"]),
    "concepts/minutes-1.md": from("Minutes 2026-05-01", ["docs/delta.pdf"]),
    "concepts/minutes-2.md": from("Minutes 2026-05-08", ["docs/epsilon.pdf"]),
  });
  const labels = ["docs/plan.pdf", "docs/alpha.pdf", "mail/beta.txt", "docs/gamma.pdf", "docs/delta.pdf", "docs/epsilon.pdf", "docs/zeta.pdf"];

  it("makes one document of what stands behind versions, whichever is asked first, and of nothing else", () => {
    const one = documentLinks(vault);
    const tied = labels.flatMap((a) => labels.filter((b) => a !== b && one(a, b)).map((b) => `${a} ${b}`));
    const pairs = [["docs/plan.pdf", "docs/alpha.pdf"], ["docs/plan.pdf", "mail/beta.txt"], ["docs/alpha.pdf", "mail/beta.txt"], ["docs/delta.pdf", "docs/epsilon.pdf"]];
    expect(tied.sort()).toEqual(pairs.flatMap(([a, b]) => [`${a} ${b}`, `${b} ${a}`]).sort());
  });

  it("knows a version's file by any copy of it, and no page of the wiki as a document", () => {
    const one = documentLinks(vault);
    expect(one("old/Alpha - Copy (2).docx", "beta v3.txt")).toBe(true);
    expect(labels.filter((l) => !one(l, "concepts/hub.md") || !one("concepts/hub.md", l))).toEqual([]);
  });
});
