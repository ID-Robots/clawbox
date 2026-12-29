/**
 * The Flash writer's contract: the prompt, the strict reading of the model's
 * answer, and draft → page (paths, global claim ids, update in place, the
 * verified gate, redaction of what the model wrote).
 */
import { describe, expect, it } from "vitest";
import { buildClaimIndex } from "@/lib/prime-radiant/claims";
import { scanSecrets } from "@/lib/prime-radiant/redact";
import {
  BOUNDED_WRITER_BATCH,
  CARD_TOKENS,
  DEFAULT_OWNER,
  MAX_CLAIM_CHARS,
  MAX_TEXT_CHARS_PER_FILE,
  MIN_TEXT_CHARS_PER_FILE,
  MAX_FACTS_PER_PAGE,
  MAX_SUMMARY_CHARS,
  WRITER_ITEMS_MARKER,
  WriterParseError,
  addToIndex,
  removeFromIndex,
  buildPage,
  buildWriterPrompt,
  cleanDetails,
  cleanLine,
  indexLine,
  parseWriterResponse,
  readWriterItems,
  writerLimits,
  capEncodedLength,
  type BuildContext,
  type PageDraft,
  type WriterItem,
} from "@/lib/prime-radiant/writer";
import { validateFrontmatter } from "@/lib/prime-radiant/schema";
import { estimateTokens } from "@/lib/token-estimate";
import { claim, frontmatter } from "../helpers/prime-radiant-fixtures";

const FAKE_KEY = "sk-" + "a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6";

const items: WriterItem[] = [
  { i: 0, path: "~/Documents/acme/catalogue.md", kind: "md", text: "Acme Widgets Ltd sells blue widgets." },
  { i: 1, path: "~/Documents/acme/support.txt", kind: "txt", text: "Support answers on weekdays." },
];

function card(i: number, extra: Record<string, unknown> = {}) {
  return {
    i,
    useful: true,
    type: "entity",
    title: "Acme Widgets Ltd",
    domain: "sales",
    summary: "Acme Widgets Ltd is a synthetic widget maker.",
    details: "Ships from the example.com depot.",
    facts: [{ fact: "Acme Widgets Ltd sells blue widgets.", quote: "sells blue widgets", confidence: 0.9 }],
    sensitivity: "internal",
    confidence: 0.8,
    ...extra,
  };
}

function draft(extra: Partial<PageDraft> = {}): PageDraft {
  return {
    i: 0,
    useful: true,
    type: "entity",
    title: "Acme Widgets Ltd",
    domain: "sales",
    summary: "Acme Widgets Ltd is a synthetic widget maker.",
    details: "",
    facts: [{ fact: "Acme Widgets Ltd sells blue widgets.", quote: "sells blue widgets", confidence: 0.9 }],
    privacy: "internal",
    confidence: 0.8,
    ...extra,
  };
}

function ctx(extra: Partial<BuildContext> = {}): BuildContext {
  return {
    takenPaths: new Set(),
    pagesBySource: new Map(),
    claimIndex: buildClaimIndex([]),
    now: new Date("2026-03-01T12:00:00.000Z"),
    ...extra,
  };
}

describe("the prompt", () => {
  it("carries the items as JSON after a marker, and reads them back", () => {
    const p = buildWriterPrompt(items);
    expect(p.system).toMatch(/JSON array only/);
    expect(p.user.startsWith(WRITER_ITEMS_MARKER)).toBe(true);
    expect(readWriterItems(p.user)).toEqual(items);
    expect(readWriterItems("no marker")).toBeNull();
    expect(readWriterItems(`${WRITER_ITEMS_MARKER} {not json`)).toBeNull();
  });
});

describe("parseWriterResponse", () => {
  it("reads an array wrapped in prose or a code fence", () => {
    const text = "Here you go:\n```json\n" + JSON.stringify([card(0), card(1, { title: "Support hours", type: "howto" })]) + "\n```";
    const v = parseWriterResponse(text, items);
    expect(v.get(0)).toMatchObject({ ok: true, draft: { title: "Acme Widgets Ltd", type: "entity", domain: "sales" } });
    expect(v.get(1)).toMatchObject({ ok: true, draft: { title: "Support hours", type: "howto" } });
  });

  it("finds the array behind brackets in the prose", () => {
    const array = JSON.stringify([card(0), card(1)]);
    for (const text of [
      `I kept [REDACTED:EMAIL] out of the cards:\n${array}`,
      `Here are [2 items] as asked: ${array}\nNote: [REDACTED:IBAN] was left out.`,
      `Indexes [0, 1] follow:\n${array}`,
    ]) {
      const v = parseWriterResponse(text, items);
      expect(v.get(0)).toMatchObject({ ok: true });
      expect(v.get(1)).toMatchObject({ ok: true });
    }
  });

  it("throws a WriterParseError when there is no usable array", () => {
    expect(() => parseWriterResponse("I cannot help with that.", items)).toThrow(WriterParseError);
    expect(() => parseWriterResponse("[not json]", items)).toThrow(WriterParseError);
  });

  it("fails one item, not the batch: missing, twice, unknown number, no title", () => {
    const v = parseWriterResponse(JSON.stringify([card(0), card(0), card(7)]), items);
    expect(v.get(0)).toEqual({ ok: false, reason: "answered twice" });
    expect(v.get(1)).toEqual({ ok: false, reason: "missing from the answer" });
    expect(v.has(7)).toBe(false);
    const noTitle = parseWriterResponse(JSON.stringify([card(0, { title: "" }), card(1)]), items);
    expect(noTitle.get(0)).toEqual({ ok: false, reason: "no title" });
    expect(noTitle.get(1)?.ok).toBe(true);
  });

  it("takes a useless item as not useful even without a title", () => {
    const v = parseWriterResponse(JSON.stringify([{ i: 0, useful: false }, card(1)]), items);
    expect(v.get(0)).toMatchObject({ ok: true, draft: { useful: false } });
  });

  it("normalises: unknown type → concept, source/synthesis refused, domain kebab, privacy, clamps, caps", () => {
    const longFacts = Array.from({ length: 30 }, (_, n) => ({ fact: `Fact number ${n} about widgets.`, confidence: 7 }));
    const v = parseWriterResponse(
      JSON.stringify([
        card(0, { type: "source", domain: "Sales & Marketing", sensitivity: "secret", facts: longFacts, confidence: -2 }),
        card(1, { type: "nonsense", summary: "x ".repeat(400), domain: 12 }),
      ]),
      items,
    );
    const a = v.get(0);
    const b = v.get(1);
    if (!a?.ok || !b?.ok) throw new Error("expected both to parse");
    expect(a.draft.type).toBe("concept");
    expect(a.draft.domain).toBe("sales-marketing");
    expect(a.draft.privacy).toBe("confidential");
    expect(a.draft.confidence).toBe(0);
    expect(a.draft.facts).toHaveLength(MAX_FACTS_PER_PAGE);
    expect(a.draft.facts[0].confidence).toBe(1);
    expect(b.draft.type).toBe("concept");
    expect(b.draft.domain).toBe("general");
    expect(b.draft.summary.length).toBeLessThanOrEqual(MAX_SUMMARY_CHARS);
  });

  it("redacts what the model wrote back", () => {
    const v = parseWriterResponse(
      JSON.stringify([card(0, { summary: `The key is ${FAKE_KEY} for the widget API.`, facts: [{ fact: `api_key=${FAKE_KEY}` }] }), card(1)]),
      items,
    );
    const a = v.get(0);
    if (!a?.ok) throw new Error("expected a draft");
    expect(a.draft.summary).not.toContain(FAKE_KEY);
    expect(a.draft.summary).toContain("[REDACTED:");
    expect(scanSecrets(JSON.stringify(a.draft))).toEqual([]);
  });
});

// The live test: claims without a subject ("It is Project Gutenberg eBook
// #5") made 84 of 85 contradiction items false.
describe("self-contained claims", () => {
  it("tells the model every fact names its subject, and comes from its own item", () => {
    const { system } = buildWriterPrompt(items);
    expect(system).toMatch(/names its subject/);
    expect(system).toMatch(/never "It is Project Gutenberg eBook #132"/);
    expect(system).toMatch(/that item's own text only/);
  });

  // TASK-2188: "Acme Widgets Ltd Employee Handbook grants … 25 working days" against "Acme Widgets Ltd Annual Leave
  // Policy HR-07 grants … 20 working days" — two documents' names as subjects, and the planted contradiction was never judged.
  it("tells the model a fact's subject is the real-world thing, never the document that states it", () => {
    const { system } = buildWriterPrompt(items);
    expect(system).toMatch(/subject of a fact is the real-world thing it is about — the company, team, product, place or person — never the document that states it/);
    expect(system).toMatch(/Write "Every driver at Bluefield Haulage must rest for 11 hours between two shifts", never "The Bluefield Haulage Fleet Safety Manual requires/);
    expect(system).toMatch(/never [^.]*"According to the manual, …"/);
    expect(system).toMatch(/Only a fact about the document itself \(its version, date, code or owner\) has the document as its subject/);
    // The example is made up and shares nothing with the board test's Acme documents, so a board run shows the rule generalises.
    expect(system).not.toMatch(/Acme|annual leave|working days|pallet|remote/i);
  });

  it("repairs a fact that opens with a stand-in for the page, and drops one that could mean anyone", () => {
    const book: WriterItem = { i: 0, path: "~/Books/art-of-war.txt", kind: "txt", text: "The Project Gutenberg eBook of The Art of War. EBook #132. The oldest military treatise in the world." };
    const answer = JSON.stringify([
      card(0, {
        type: "concept",
        title: "The Art of War",
        facts: [
          { fact: "It is Project Gutenberg eBook #132.", quote: "EBook #132", confidence: 0.9 },
          { fact: "The work is called the oldest military treatise.", quote: "The oldest military treatise", confidence: 0.8 },
          { fact: "He was a Chinese general.", quote: "", confidence: 0.6 },
          { fact: "The Art of War has 13 chapters.", quote: "", confidence: 0.7 },
        ],
      }),
    ]);
    const v = parseWriterResponse(answer, [book]).get(0)!;
    expect(v.ok).toBe(true);
    if (!v.ok) return;
    expect(v.draft.facts.map((f) => f.fact)).toEqual([
      "The Art of War is Project Gutenberg eBook #132.",
      "The Art of War is called the oldest military treatise.",
      "The Art of War has 13 chapters.",
    ]);
    // The claim id is made from the repaired text.
    const built = buildPage(v.draft, book.path, ctx());
    expect(built.ok && built.frontmatter.claims[0].id).toMatch(/\/the-art-of-war-is-project-gutenberg-ebook-132$/);
  });
});

// The live test: the page for "Office move.txt" cited a line of another
// document of the same call as evidence from its own source, and a call
// writing two documents left claims on one page whose evidence was the other.
describe("claims kept per document", () => {
  const batch: WriterItem[] = [
    { i: 0, path: "~/Documents/Office move.txt", kind: "txt", text: "We move on 1 March. The movers come at 8 in the morning.\nPack your desk the day before." },
    { i: 1, path: "~/Documents/Company info.txt", kind: "txt", text: "Globex Ltd.\nThe Globex office is at 12 Example Street, Springfield.\nPhone the front desk first." },
  ];
  const answer = (facts: Array<{ fact: string; quote: string }>) =>
    JSON.stringify([card(0, { title: "Office move", facts: facts.map((f) => ({ ...f, confidence: 0.8 })) }), card(1, { title: "Company info", facts: [] })]);

  it("keeps a quote found in the page's own text, whatever its case, quotes and punctuation", () => {
    const v = parseWriterResponse(answer([{ fact: "The office move is on 1 March.", quote: "we move on 1 March" }, { fact: "The movers come at 8 in the morning.", quote: "“The movers come at 8 in the morning…”" }]), batch).get(0)!;
    expect(v.ok && v.draft.facts.map((f) => f.quote)).toEqual(["we move on 1 March", "“The movers come at 8 in the morning…”"]);
  });

  it("leaves out of a page a fact whose quote is another document's of the call: no claim with another file's evidence", () => {
    const v = parseWriterResponse(
      answer([
        { fact: "The office move is on 1 March.", quote: "We move on 1 March" },
        { fact: "The Globex office is at 12 Example Street.", quote: "The Globex office is at 12 Example Street" },
      ]),
      batch,
    ).get(0)!;
    expect(v.ok).toBe(true);
    if (!v.ok) return;
    expect(v.draft.facts.map((f) => f.fact)).toEqual(["The office move is on 1 March."]);
    const built = buildPage(v.draft, batch[0].path, ctx());
    expect(built.ok && built.frontmatter.claims.map((c) => c.evidence)).toEqual([[{ kind: "source", path: batch[0].path, note: "We move on 1 March" }]]);
    expect(built.ok && built.frontmatter.sources).toEqual([batch[0].path]);
  });

  it("drops a quote no document of the call holds, and keeps the fact on its own source", () => {
    const v = parseWriterResponse(answer([{ fact: "The office move is on 1 March.", quote: "relocation scheduled for spring" }]), batch).get(0)!;
    expect(v.ok && v.draft.facts[0]).toEqual({ fact: "The office move is on 1 March.", quote: "", confidence: 0.8 });
    const built = v.ok ? buildPage(v.draft, batch[0].path, ctx()) : null;
    expect(built?.ok && built.frontmatter.claims[0].evidence).toEqual([{ kind: "source", path: batch[0].path }]);
  });

  it("drops a quote two other documents hold: which one is not known", () => {
    const three = [...batch, { i: 2, path: "~/Documents/Visitors.txt", kind: "txt", text: "Phone the front desk first, then wait." }];
    const out = parseWriterResponse(
      JSON.stringify([card(0, { title: "Office move", facts: [{ fact: "Visitors phone the front desk first.", quote: "Phone the front desk first", confidence: 0.8 }] }), card(1, { facts: [] }), card(2, { facts: [] })]),
      three,
    ).get(0)!;
    expect(out.ok && out.draft.facts[0].quote).toBe("");
  });
});

describe("cleaning", () => {
  it("cleanLine collapses whitespace and cuts at a word", () => {
    expect(cleanLine("a\n  b\tc", 50)).toBe("a b c");
    const cut = cleanLine("word ".repeat(100), 40);
    expect(cut.length).toBeLessThanOrEqual(40);
    expect(cut.endsWith("…")).toBe(true);
  });

  it("cleanDetails drops frontmatter fences and demotes top headings", () => {
    const out = cleanDetails("---\n# Title\n\n\n\nText", 1000);
    expect(out).not.toMatch(/^---$/m);
    expect(out).toContain("## Title");
    expect(out).not.toMatch(/\n{3,}/);
    expect(cleanDetails("line\n".repeat(500), 100).length).toBeLessThanOrEqual(104);
  });
});

describe("buildPage", () => {
  it("writes a valid page in the type's folder with global claim ids and evidence", () => {
    const c = ctx();
    const built = buildPage(draft(), "~/Documents/acme/catalogue.md", c);
    if (!built.ok) throw new Error("expected a page");
    expect(built.path).toBe("entities/acme-widgets-ltd.md");
    expect(built.updated).toBe(false);
    const v = validateFrontmatter(built.frontmatter);
    expect(v.ok).toBe(true);
    expect(built.frontmatter).toMatchObject({
      type: "entity",
      domain: "sales",
      owner: DEFAULT_OWNER,
      status: "draft",
      generated: { at: "2026-03-01T12:00:00.000Z", by: "flash" },
      verified: null,
      sources: ["~/Documents/acme/catalogue.md"],
      checked_by: "flash",
    });
    // The removed Opus tier's flag is never written on a new page.
    expect("opus_pending" in built.frontmatter).toBe(false);
    expect(built.frontmatter.claims).toEqual([
      expect.objectContaining({
        id: "sales/acme-widgets-ltd/acme-widgets-ltd-sells-blue-widgets",
        status: "proposed",
        confidence: 0.9,
        evidence: [{ kind: "source", path: "~/Documents/acme/catalogue.md", note: "sells blue widgets" }],
      }),
    ]);
    expect(built.body.split("\n\n")[0]).toBe("Acme Widgets Ltd is a synthetic widget maker.");
    expect(built.body).toContain("## Key facts");
    expect(built.body).toContain("## Sources");
    expect(c.claimIndex.active.has(built.frontmatter.claims[0].id)).toBe(true);
  });

  it("never reuses a path or a claim id (taken, retired, earlier in the batch)", () => {
    const retiredId = "sales/acme-widgets-ltd/acme-widgets-ltd-sells-blue-widgets";
    const c = ctx({
      takenPaths: new Set(["entities/acme-widgets-ltd.md"]),
      claimIndex: buildClaimIndex([], [retiredId]),
    });
    const a = buildPage(draft(), "~/a.md", c);
    const b = buildPage(draft(), "~/b.md", c);
    if (!a.ok || !b.ok) throw new Error("expected pages");
    expect(a.path).toBe("entities/acme-widgets-ltd-2.md");
    expect(b.path).toBe("entities/acme-widgets-ltd-3.md");
    expect(a.frontmatter.claims[0].id).toBe(`${retiredId}-2`);
    expect(b.frontmatter.claims[0].id).toBe(`${retiredId}-3`);
  });

  it("updates the page of a document ingested before, in place, keeping owner and history", () => {
    const old = frontmatter({
      type: "entity",
      title: "Acme Widgets Ltd",
      domain: "sales",
      owner: "sales-team",
      status: "stable",
      sources: ["~/a.md"],
      claims: [claim("sales/acme-widgets-ltd/acme-widgets-ltd-sells-blue-widgets")],
      retiredClaimIds: ["sales/acme-widgets-ltd/old-fact"],
    });
    const pages = [{ path: "entities/acme.md", frontmatter: old }];
    const c = ctx({
      takenPaths: new Set(["entities/acme.md"]),
      pagesBySource: new Map([["~/a.md", pages[0]]]),
      claimIndex: buildClaimIndex(pages),
    });
    const built = buildPage(draft(), "~/a.md", c);
    if (!built.ok) throw new Error("expected a page");
    expect(built.path).toBe("entities/acme.md");
    expect(built.updated).toBe(true);
    expect(built.frontmatter.owner).toBe("sales-team");
    expect(built.frontmatter.status).toBe("stable");
    expect(built.frontmatter.retiredClaimIds).toEqual(["sales/acme-widgets-ltd/old-fact"]);
    // Its own previous id is free to take again on the same page.
    expect(built.frontmatter.claims[0].id).toBe("sales/acme-widgets-ltd/acme-widgets-ltd-sells-blue-widgets");
  });

  it("never touches a verified page (page or claim level)", () => {
    for (const fm of [
      frontmatter({ sources: ["~/a.md"], verified: { at: "2026-01-01T00:00:00Z", by: "owner" } }),
      frontmatter({ sources: ["~/a.md"], claims: [claim("sales/x/y", "t", { verified: { at: "2026-01-01T00:00:00Z", by: "owner" } })] }),
      frontmatter({ sources: ["~/a.md"], claims: [claim("sales/x/y", "t", { status: "verified" })] }),
    ]) {
      const c = ctx({ pagesBySource: new Map([["~/a.md", { path: "concepts/x.md", frontmatter: fm }]]) });
      expect(buildPage(draft(), "~/a.md", c)).toEqual({ ok: false, reason: "verified-page", path: "concepts/x.md" });
    }
  });

  it("updates a verified page only when the caller asks, keeping what the person decided", () => {
    const stamp = { at: "2026-01-01T00:00:00Z", by: "owner" };
    const verified = claim("sales/acme-widgets-ltd/acme-widgets-ltd-pays-suppliers-within-45-days", "Acme Widgets Ltd pays suppliers within 45 days.", {
      status: "verified",
      confidence: 1,
      verified: stamp,
    });
    const old = frontmatter({
      sources: ["~/a.md"],
      verified: stamp,
      privacy: "secret-ref",
      claims: [verified, claim("sales/acme-widgets-ltd/old-fact", "Acme Widgets Ltd sells red widgets.")],
    });
    const pages = [{ path: "entities/acme.md", frontmatter: old }];
    const facts = [
      // The verified fact said again: the verified claim already says it.
      { fact: "Acme Widgets Ltd pays suppliers within 45 days", quote: "", confidence: 0.6 },
      { fact: "Acme Widgets Ltd sells blue widgets.", quote: "", confidence: 0.9 },
    ];
    const c = ctx({
      takenPaths: new Set(["entities/acme.md"]),
      pagesBySource: new Map([["~/a.md", pages[0]]]),
      claimIndex: buildClaimIndex(pages),
      verifiedPages: "update",
    });
    const built = buildPage(draft({ facts }), "~/a.md", c);
    if (!built.ok) throw new Error("expected a page");
    expect(built).toMatchObject({ path: "entities/acme.md", updated: true, verifiedPage: true });
    // The verified claim stays word for word; the page's title, type, domain and privacy are the person's.
    expect(built.frontmatter.claims[0]).toEqual(verified);
    expect(built.frontmatter.claims.map((x) => x.text)).toEqual([verified.text, "Acme Widgets Ltd sells blue widgets."]);
    expect(built.frontmatter.claims[1]).toMatchObject({ status: "proposed", id: "acme-sales/widget-pricing/acme-widgets-ltd-sells-blue-widgets" });
    expect(built.frontmatter).toMatchObject({ title: "Widget pricing", type: "concept", domain: "acme-sales", privacy: "secret-ref" });
    // A stamp on the page as a whole vouched for the old text: it would make every new claim owner-verified.
    expect(built.frontmatter.verified).toBeNull();
    expect(built.body).toContain(`- ${verified.text}`);
    expect(validateFrontmatter(built.frontmatter).ok).toBe(true);

    // The lint's claim cap holds with the verified claims counted.
    const many = Array.from({ length: 19 }, (_, i) => claim(`sales/acme-widgets-ltd/verified-${i}`, `Verified fact number ${i}.`, { status: "verified", verified: stamp }));
    const full = [{ path: "entities/acme.md", frontmatter: frontmatter({ sources: ["~/a.md"], claims: many }) }];
    const capped = buildPage(
      draft({ facts: [1, 2, 3].map((i) => ({ fact: `New fact number ${i}.`, quote: "", confidence: 0.5 })) }),
      "~/a.md",
      ctx({ takenPaths: new Set(["entities/acme.md"]), pagesBySource: new Map([["~/a.md", full[0]]]), claimIndex: buildClaimIndex(full), verifiedPages: "update" }),
    );
    expect(capped.ok && capped.frontmatter.claims.length).toBe(20);
    // The body lists the facts the page holds, never one the cap left out.
    expect(capped.ok && capped.body).toContain("- New fact number 1.");
    expect(capped.ok && capped.body).not.toContain("New fact number 2.");

    // An unverified page's update is no verified page's.
    const plain = buildPage(draft(), "~/a.md", ctx({ pagesBySource: new Map([["~/a.md", { path: "entities/acme.md", frontmatter: frontmatter({ sources: ["~/a.md"] }) }]]) }));
    expect(plain.ok && plain.verifiedPage).toBe(false);
  });

  it("uses the owner the caller maps the domain to", () => {
    const built = buildPage(draft(), "~/a.md", ctx({ ownerFor: (d) => (d === "sales" ? "sales-team" : undefined) }));
    expect(built.ok && built.frontmatter.owner).toBe("sales-team");
  });

  it("keeps claims within the lint's length cap", () => {
    const built = buildPage(draft({ facts: [{ fact: cleanLine("long ".repeat(200), MAX_CLAIM_CHARS), quote: "", confidence: 0.5 }] }), "~/a.md", ctx());
    if (!built.ok) throw new Error("expected a page");
    expect(built.frontmatter.claims[0].text.length).toBeLessThanOrEqual(MAX_CLAIM_CHARS);
    expect(built.frontmatter.claims[0].evidence[0]).not.toHaveProperty("note");
  });
});

describe("index.md", () => {
  it("adds a line per new page, once", () => {
    const once = addToIndex("# Index\n\nIntro.\n", [{ path: "entities/acme.md", title: "Acme" }]);
    expect(once).toContain(indexLine("entities/acme.md", "Acme"));
    expect(addToIndex(once, [{ path: "entities/acme.md", title: "Acme" }])).toBe(once);
    expect(addToIndex(null, [{ path: "concepts/a.md", title: "A\nB" }])).toBe("# Index\n\n- [[concepts/a]] — A B\n");
  });

  it("a page added and removed again leaves index.md exactly as it was", () => {
    for (const before of ["# Index\n", "# Index\n\nIntro.\n", "# Index\n\n- [[entities/acme]] — Acme\n"]) {
      const added = addToIndex(before, [{ path: "concepts/bench.md", title: "Bench" }]);
      expect(added).toContain("[[concepts/bench]]");
      expect(removeFromIndex(added, "concepts/bench.md")).toBe(before);
    }
    // Only the entry goes; prose and the other entries keep their lines.
    expect(removeFromIndex("# Index\n\n- [[a]] — A\n- [[b]] — B\n", "a.md")).toBe("# Index\n\n- [[b]] — B\n");
  });
});

describe("the writer's batch on a bounded window (the box's own engine)", () => {
  const fits = (budget: { contextTokens: number; maxOutputTokens: number }) => {
    const limits = writerLimits(budget)!;
    const items = Array.from({ length: limits.batchFiles }, (_, i) => ({ i, path: `upload/acme-${i}.md`, kind: "md", text: "щ".repeat(limits.textChars) }));
    const { system, user } = buildWriterPrompt(items);
    return { limits, used: estimateTokens(system) + estimateTokens(user) + 320 };
  };

  it("sends a few whole documents a call to a 32k model, and leaves a card's room each", () => {
    const { limits, used } = fits({ contextTokens: 32_768, maxOutputTokens: 8_192 });
    expect(limits).toEqual({ batchFiles: BOUNDED_WRITER_BATCH, batchChars: BOUNDED_WRITER_BATCH * MAX_TEXT_CHARS_PER_FILE, textChars: MAX_TEXT_CHARS_PER_FILE });
    expect(32_768 - used).toBeGreaterThanOrEqual(limits.batchFiles * CARD_TOKENS);
  });

  it("sends one shortened document a call to ClawBox's 4k Ollama, still with a card's room", () => {
    const { limits, used } = fits({ contextTokens: 4_096, maxOutputTokens: 2_048 });
    expect(limits.batchFiles).toBe(1);
    expect(limits.textChars).toBeLessThan(MAX_TEXT_CHARS_PER_FILE);
    expect(limits.textChars).toBeGreaterThanOrEqual(MIN_TEXT_CHARS_PER_FILE);
    expect(4_096 - used).toBeGreaterThanOrEqual(CARD_TOKENS);
  });

  it("holds no more cards than the longest answer does", () => {
    expect(writerLimits({ contextTokens: 131_072, maxOutputTokens: 3_000 })!.batchFiles).toBe(2);
  });

  it("is null when not one document fits: the window is too small to write with", () => {
    expect(writerLimits({ contextTokens: 2_048, maxOutputTokens: 1_024 })).toBeNull();
    expect(writerLimits({ contextTokens: 0, maxOutputTokens: 0 })).toBeNull();
  });
});

describe("a document cut by its encoded length", () => {
  it("keeps the longest start whose JSON-encoded text fits, never splitting a surrogate pair", () => {
    expect(capEncodedLength("plain text", 100)).toBe("plain text");
    const quoted = 'a"b\\c\nd'.repeat(50);
    const cut = capEncodedLength(quoted, 100);
    expect(JSON.stringify(cut).length - 2).toBeLessThanOrEqual(100);
    expect(JSON.stringify(quoted.slice(0, cut.length + 1)).length - 2).toBeGreaterThan(100);
    expect(quoted.startsWith(cut)).toBe(true);
    const emoji = "x".repeat(9) + "😀";
    expect(capEncodedLength(emoji, 10)).toBe("x".repeat(9));
  });
});
