/**
 * The rating of a claim (rating.ts): a pure function of how strong its source
 * is, how old it is and whether a second, independent source says it. Fixtures
 * are synthetic.
 */
import { describe, expect, it } from "vitest";
import { OLD_DAYS, otherSources, rateClaim, RECENT_DAYS, ratingFacts, sameSource, SOURCE_STRENGTH, type RatingFacts } from "@/lib/prime-radiant/rating";
import { claim } from "../helpers/prime-radiant-fixtures";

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
});

describe("otherSources", () => {
  const says = (path: string, source: string, text = "Acme Widgets Ltd ships blue widgets.", extra = {}) => ({ path, claims: [claim(`acme/${path}/f`, text, { evidence: [quote(source)], ...extra })] });
  const page = says("a", "docs/catalogue.pdf");

  it("finds the same fact on other pages, and leaves out this page's versions, disputed claims and other facts", () => {
    const pages = [page, says("b", "mail/order.txt", "acme widgets ltd ships blue widgets"), says("c", "docs/x.pdf", "Acme Widgets Ltd ships red widgets."), says("d", "docs/y.pdf", undefined, { status: "contested" }), says("e", "docs/z.pdf")];
    expect(otherSources(page, pages, new Map([["a", "a"], ["e", "a"]]))).toEqual(new Map([["acme/a/f", ["mail/order.txt"]]]));
  });
});
