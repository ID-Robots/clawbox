/**
 * The rating of a claim (rating.ts): a pure function of how strong its source
 * is, how old it is and whether a second, independent source says it. Fixtures
 * are synthetic.
 */
import { describe, expect, it } from "vitest";
import { documentLinks, OLD_DAYS, otherSources, rateClaim, RECENT_DAYS, ratingFacts, sameSource, SOURCE_STRENGTH, type RatingFacts } from "@/lib/prime-radiant/rating";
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

  it("counts a second document only when it is no copy or version of the first", () => {
    const second = (paths: string[], others: string[] = []) => ratingFacts(claim("a/b/c", "x", { evidence: paths.map((p) => quote(p)) }), undefined, others).second;
    expect(second(["docs/lease.pdf"])).toBe(false);
    expect(second(["docs/lease.pdf", "mail/office-costs.txt"])).toBe(true);
    expect(second(["docs/lease.pdf", "docs/lease.pdf"])).toBe(false);
    expect(second(["docs/lease.pdf", "old/lease.docx"])).toBe(false);
    expect(second(["docs/globex-lease.pdf", "docs/globex-lease-final.pdf"])).toBe(false);
    expect(second(["docs/globex-lease.pdf"], ["docs/globex-lease (copy).pdf"])).toBe(false);
    expect(second(["docs/globex-lease.pdf"], ["docs/contoso-lease.pdf"])).toBe(true);
    // A claim with no document of its own has no first source for another to second.
    expect(second([], ["docs/lease.pdf"])).toBe(false);
    expect(sameSource("a/notes.md", "b/NOTES.txt")).toBe(true);
  });

  it.each([
    "Blue tower - Copy (2).pdf", "Blue tower version 2.pdf", "Blue tower - Copy.pdf", "Blue tower (1).pdf", "Blue tower (copy 3).pdf", "Copy of Blue tower.pdf", "Copy (2) of Blue tower.pdf", "Blue tower copy 2.pdf", "Blue tower 2.pdf", "Blue tower v2.pdf", "Blue tower V2.1.pdf",
    "Blue_tower_v3_final.docx", "BlueTowerV2.pdf", "Blue tower rev 4.pdf", "Blue tower 2nd version.pdf", "Blue tower, version two.pdf", "Blue tower draft 3.pdf", "Blue tower (final) (2).pdf", "Blue tower 2026-05-01.pdf", "Blue tower - Kopie.pdf", "Blue tower - копие (2).pdf",
    "Blue tower.docx.pdf", "Blue tower.pdf.bak", "Blue tower scan.pdf", "blue%20tower.pdf", "Blue tower.pdf#page=3", "Fwd Blue tower.eml", "Blue tower (Dana's conflicted copy 2026-05-01).pdf", "Kopie von Blue tower.pdf", "Blue tower - Entwurf.pdf", "Blue tower Rev B.pdf", "bluetowercopy.pdf", "Blue tower-LINDEN-PC.pdf", "Blue tower - countersigned.pdf",
  ])("never counts %s as a second source beside Blue tower.pdf", (name) => {
    const rate = (a: string, b: string) => rateClaim(ratingFacts(claim("a/b/c", "x", { updatedAt: daysAgo(10), evidence: [quote(a), quote(b)] })), NOW);
    for (const [a, b] of [["docs/Blue tower.pdf", `docs/${name}`], [`docs/${name}`, "docs/Blue tower.pdf"], [`docs/${name}`, "old/Blue tower version 7.pdf"]]) {
      expect(rate(a, b)).toEqual({ score: 0.75, level: "fair", reasons: ["quoted", "recent", "single"] });
    }
  });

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
    ];
    expect(one.filter(([a, b]) => !sameSource(`docs/${a}`, `docs/${b}`) || !sameSource(`docs/${b}`, `docs/${a}`))).toEqual([]);
  });

  it("never counts a name that differs in its numbers alone, whatever number it is and wherever it stands", () => {
    const places = ["Blue tower version #.pdf", "Blue tower #.pdf", "Blue tower v#.docx", "BlueTower#.pdf", "Blue_tower_(#).pdf", "# Blue tower.pdf", "Blue tower No. #.pdf", "invoice-#.pdf", "INV#/scan.pdf", "#.pdf", "flat # lease rev #.pdf"];
    const numbers = ["1", "2", "12", "001", "002", "417", "0042", "2026", "10000", "20260501", "1.2", "3-4", "A12"];
    const counted = places.flatMap((place) =>
      numbers.flatMap((x) =>
        numbers.flatMap((y) => {
          const claimed = claim("a/b/c", "x", { updatedAt: daysAgo(10), evidence: [quote(`docs/${place.replaceAll("#", x)}`), quote(`docs/${place.replaceAll("#", y)}`)] });
          return rateClaim(ratingFacts(claimed), NOW).score === 0.75 ? [] : [`${place}: ${x}, ${y}`];
        }),
      ),
    );
    expect(counted).toEqual([]);
  });
});

describe("otherSources", () => {
  const says = (path: string, source: string, text = "Acme Widgets Ltd ships blue widgets.", extra = {}) => ({ path, claims: [claim(`acme/${path}/f`, text, { evidence: [quote(source)], ...extra })] });
  const page = says("a", "docs/catalogue.pdf");

  it("finds the documents that quote the same fact on other pages, and leaves out disputed claims, other facts, other dates and what is no quote", () => {
    const pages = [
      page, says("b", "mail/order.txt", "acme widgets ltd ships blue widgets"), says("c", "docs/x.pdf", "Acme Widgets Ltd ships red widgets."), says("d", "docs/y.pdf", undefined, { status: "contested" }),
      says("e", "docs/z.pdf", undefined, { as_of: "2019-01-01" }), says("f", "docs/w.pdf", undefined, { historical: true }), says("g", "docs/v.pdf", undefined, { evidence: [{ kind: "source", path: "docs/v.pdf" }] }),
    ];
    expect(otherSources(page, pages)).toEqual(new Map([["acme/a/f", ["mail/order.txt"]]]));
  });
});

// Whole vaults, read as the page view reads them, are in routes/prime-radiant.test.ts.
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
