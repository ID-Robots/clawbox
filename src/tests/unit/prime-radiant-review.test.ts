/**
 * The review queue, verification, the verified gate and history/revert, over a
 * REAL git vault in a tmp dir. Every name in the fixtures is invented.
 */
import fs from "fs";
import os from "os";
import path from "path";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { collectClaims } from "@/lib/prime-radiant/contradictions";
import { git, headCommit, logForPath, showFileAt } from "@/lib/prime-radiant/git";
import { gateIgnores, judgeTouch, verifiedTouches } from "@/lib/prime-radiant/gate";
import { HistoryError, pageHistory, revertCommit, safeCommitId, vaultDiff } from "@/lib/prime-radiant/history";
import { stateDbPath, vaultDir } from "@/lib/prime-radiant/paths";
import { setVaultReindexHook } from "@/lib/prime-radiant/reindex-hook";
import { readResolveAction, resolveReviewItem, createReviewItem, ReviewError } from "@/lib/prime-radiant/review";
import {
  addReviewItem,
  cleanCandidates,
  countWaitingForRuns,
  getReviewItem,
  listReviewItems,
  safeReviewId,
  settleReviewItem,
} from "@/lib/prime-radiant/review-store";
import { readRetiredLedger } from "@/lib/prime-radiant/state-db";
import { cleanVerifiedText, verifyClaim, VerifyError } from "@/lib/prime-radiant/verify";
import { ensureVault, readPage, readVaultSnapshot, vaultOperation, VaultLintBlockedError } from "@/lib/prime-radiant/vault";
import { claim, pageText } from "../helpers/prime-radiant-fixtures";

/** A synthetic token shape, built so no literal credential sits in the file. */
const FAKE_TOKEN = "ghp" + "_" + "Ab3dE5gH7jK9mN1pQ3rS5tU7vW9xY1zA3bC5";

vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });

const base = fs.mkdtempSync(path.join(os.tmpdir(), "prime-radiant-review-"));
const prevDir = process.env.PRIME_RADIANT_DIR;
let n = 0;
let vault = "";

const INDEX = "# Index\n\n- [[concepts/pricing]]\n- [[concepts/shipping]]\n";

async function seed(pages: Record<string, string>, message = "seed: pages"): Promise<void> {
  await vaultOperation(message, async (tx) => {
    for (const [p, text] of Object.entries(pages)) await tx.write(p, text);
    await tx.write("index.md", INDEX);
  });
}

beforeEach(async () => {
  process.env.PRIME_RADIANT_DIR = path.join(base, `case-${++n}`);
  vault = vaultDir();
  await ensureVault();
});

afterEach(() => setVaultReindexHook(null));

afterAll(() => {
  if (prevDir === undefined) delete process.env.PRIME_RADIANT_DIR;
  else process.env.PRIME_RADIANT_DIR = prevDir;
  fs.rmSync(base, { recursive: true, force: true });
});

const PRICE_A = claim("acme-sales/widget-pricing/blue-price", "A blue widget costs 10 EUR.");
const PRICE_B = claim("acme-sales/widget-catalogue/blue-price", "A blue widget costs 12 EUR.");

describe("review store", () => {
  it("rebuilds ids from the alphabet", () => {
    expect(safeReviewId("rev-0123456789ab")).toBe("rev-0123456789ab");
    for (const bad of ["rev-0123456789aB", "rev-../../etc/pa", "rev-123", 42, null]) expect(safeReviewId(bad)).toBeNull();
  });

  it("cleans candidates strictly", () => {
    const c = cleanCandidates([
      { text: "  A blue widget\ncosts 10 EUR. ", page: "concepts/pricing.md", claimId: "acme-sales/widget-pricing/blue-price", evidence: [{ kind: "claim" }, { note: "no kind" }] },
      { text: "" },
      { text: "x", page: "../../etc/passwd", claimId: "Not An Id" },
      "nope",
    ]);
    expect(c).toEqual([
      { text: "A blue widget costs 10 EUR.", page: "concepts/pricing.md", claimId: "acme-sales/widget-pricing/blue-price", evidence: [{ kind: "claim" }] },
      { text: "x", page: null, evidence: [] },
    ]);
  });

  it("never creates the database on a read, dedupes an open question and counts by status", () => {
    expect(listReviewItems(vault)).toEqual({ total: 0, counts: { open: 0, resolved: 0, later: 0 }, items: [] });
    expect(fs.existsSync(stateDbPath())).toBe(false);
    const first = addReviewItem(vault, { kind: "contradiction", claimId: PRICE_A.id, dedupeKey: "k1", runId: "run-000000000001" });
    const again = addReviewItem(vault, { kind: "contradiction", claimId: PRICE_A.id, dedupeKey: "k1" });
    expect(first.created).toBe(true);
    expect(again).toEqual({ item: first.item, created: false });
    expect(countWaitingForRuns(vault, ["run-000000000001"])).toBe(1);
    expect(settleReviewItem(vault, first.item.id, "later", { action: "later", by: "owner" })).toBe(true);
    // Put off is still waiting: the same question does not open a second item.
    expect(addReviewItem(vault, { kind: "contradiction", dedupeKey: "k1" }).created).toBe(false);
    expect(settleReviewItem(vault, first.item.id, "resolved", { action: "dismiss", by: "owner" })).toBe(true);
    expect(settleReviewItem(vault, first.item.id, "resolved", { action: "dismiss", by: "owner" })).toBe(false);
    expect(addReviewItem(vault, { kind: "contradiction", dedupeKey: "k1" }).created).toBe(true);
    const list = listReviewItems(vault, { status: "all" });
    expect(list.total).toBe(2);
    expect(list.counts).toEqual({ open: 1, resolved: 1, later: 0 });
    expect(countWaitingForRuns(vault, ["run-000000000001"])).toBe(0);
  });

  it("brings a waiting item up to date: the new evidence first, its own lines that pass kept, its candidates untouched, nothing dropped unsaid", () => {
    const candidates = [{ text: "A", page: null, evidence: [] }];
    const raise = (lines: string[], extra: object = {}) =>
      addReviewItem(vault, { kind: "lint", pages: ["concepts/pricing.md"], evidence: [{ kind: "lint", note: lines[0] }, ...lines.slice(1).map((note) => ({ kind: "source", note, source: "doc" }))], dedupeKey: "k", carry: (l) => l.source === "doc", ...extra });
    const first = addReviewItem(vault, { kind: "lint", pages: ["concepts/pricing.md"], candidates, evidence: [{ kind: "lint", note: "night 1" }, { kind: "source", note: "one", source: "doc" }], dedupeKey: "old:branch:k" });
    // Found by what it asks, under another key; from then on under this one.
    const waitingAs = (i: { pages: string[] }) => i.pages[0] === "concepts/pricing.md";
    expect(raise(["night 2", "two"], { waitingAs, candidates: [{ text: "B", page: null, evidence: [] }] })).toMatchObject({ created: false, item: { id: first.item.id } });
    expect(raise(["night 3", "two"])).toMatchObject({ created: false, item: { id: first.item.id } });
    const item = getReviewItem(vault, first.item.id)!;
    expect(item.evidence.map((e) => e.note)).toEqual(["night 3", "two", "one"]);
    expect(item.candidates.map((c) => c.text)).toEqual(["A"]);
    raise(["night 4", ...Array.from({ length: 58 }, (_, i) => `fact ${i}`)]);
    const full = getReviewItem(vault, first.item.id)!.evidence;
    expect(full).toHaveLength(60);
    expect(full.at(-1)!.note).toMatch(/^2 older lines are not listed here/);
  });

  it("adds the night's own new answer to a waiting item at the end, letter for letter another one, while there is room", () => {
    const raise = (text: string) =>
      addReviewItem(vault, {
        kind: "verified-touch",
        candidates: [{ text: "The stick holds 10 MB.", page: "concepts/stick.md", evidence: [{ kind: "verified-claim" }] }, { text, page: "concepts/stick.md", evidence: [{ kind: "nightly-proposal" }] }],
        evidence: [{ kind: "gate", note: text }],
        dedupeKey: "k",
        carry: () => false,
      }).item;
    const first = raise("The stick holds 100 MB.");
    raise("The stick holds 100 Mb.");
    expect(raise("The stick holds 100 MB.")).toEqual(getReviewItem(vault, first.id));
    const kept = getReviewItem(vault, first.id)!.candidates;
    expect(kept.map((c) => c.text)).toEqual(["The stick holds 10 MB.", "The stick holds 100 MB.", "The stick holds 100 Mb."]);
    expect(kept.slice(0, 2)).toEqual(first.candidates);
    for (let i = 1; i <= 7; i++) raise(`The stick holds ${i} GB.`);
    const full = getReviewItem(vault, first.id)!;
    expect(full.candidates.map((c) => c.text)).toEqual([...kept.map((c) => c.text), ...[1, 2, 3, 4, 5].map((i) => `The stick holds ${i} GB.`)]);
    expect(full.evidence).toEqual([{ kind: "gate", note: "The stick holds 7 GB." }]);
  });

  it("a person's dismissal under an older key answers once, and is the key's from then on", () => {
    const raise = (key: string, note: string, extra: object = {}) => addReviewItem(vault, { kind: "lint", pages: ["concepts/pricing.md"], evidence: [{ kind: "lint", note }], dedupeKey: key, ...extra });
    const settle = (key: string, by: "owner" | "auto" | "assistant") => {
      const { item } = raise(key, key);
      settleReviewItem(vault, item.id, "resolved", { action: "dismiss", by });
      return item.id;
    };
    const asked = { keepDismissed: (d: { evidence: { note?: string }[] }) => d.evidence.some((e) => e.note === "tonight"), dismissedAs: (d: { pages: string[] }) => d.pages[0] === "concepts/pricing.md" };
    // One a pass closed is nobody's answer.
    settle("old:0", "auto");
    const other = raise("other", "tonight", asked);
    expect(other).toMatchObject({ created: true });
    settleReviewItem(vault, other.item.id, "resolved", { action: "dismiss", by: "auto" });
    // Nor is the assistant's own a person's: under another key it answers nothing.
    settle("old:assistant", "assistant");
    const asks = raise("asks", "tonight", asked);
    expect(asks).toMatchObject({ created: true });
    settleReviewItem(vault, asks.item.id, "resolved", { action: "dismiss", by: "auto" });

    const olds = [settle("old:1", "owner"), settle("old:2", "owner")];
    const first = raise("k", "tonight", asked);
    expect(first).toMatchObject({ created: false, dismissed: true });
    expect(olds).toContain(first.item.id);
    expect(getReviewItem(vault, first.item.id)).toMatchObject({ status: "resolved", resolution: { by: "owner" }, evidence: [{ note: "tonight" }, { note: expect.stringMatching(/^old:/) }] });
    expect(raise("k", "tonight", asked)).toMatchObject({ dismissed: true, item: { id: first.item.id } });
    // Something it never said: the other old dismissal does not answer for it.
    expect(raise("k", "tomorrow", { ...asked, keepDismissed: () => false })).toMatchObject({ created: true });
  });

  it("a question the assistant dismissed is not asked again while its texts read the same", () => {
    const raise = (text: string) => addReviewItem(vault, { kind: "contradiction", dedupeKey: "k", keepDismissed: true, candidates: [{ text, page: null, evidence: [] }, { text: "B", page: null, evidence: [] }] });
    const { item } = raise("A");
    settleReviewItem(vault, item.id, "resolved", { action: "dismiss", by: "assistant" });
    expect(raise("A")).toMatchObject({ created: false, dismissed: true, item: { id: item.id } });
    expect(raise("A, changed")).toMatchObject({ created: true });
  });

  it("reads a hand-raised item strictly", () => {
    expect(() => createReviewItem({ kind: "nonsense", claimId: PRICE_A.id }, { by: "owner" })).toThrow(ReviewError);
    expect(() => createReviewItem({ claimId: "Bad Id" }, { by: "owner" })).toThrow(ReviewError);
    expect(() => createReviewItem({}, { by: "owner" })).toThrow(ReviewError);
    const { item } = createReviewItem({ claimId: PRICE_A.id, note: "Sales says 11 EUR" }, { by: "assistant" });
    expect(item).toMatchObject({ kind: "contradiction", claimId: PRICE_A.id, evidence: [{ kind: "raised-by", source: "assistant", note: "Sales says 11 EUR" }] });
  });

  it("reads a resolve action strictly", () => {
    expect(readResolveAction({ action: "pick", candidate: 1 })).toEqual({ action: "pick", candidate: 1 });
    expect(readResolveAction({ action: "new", text: " 11 EUR " })).toEqual({ action: "new", text: "11 EUR", page: null });
    for (const bad of [{}, { action: "pick" }, { action: "pick", candidate: -1 }, { action: "new", text: "" }, { action: "new", text: "x".repeat(241) }, { action: "merge" }]) {
      expect(() => readResolveAction(bad)).toThrow(ReviewError);
    }
  });
});

describe("verify", () => {
  it("replaces the claim, retires the losing ids everywhere, in one commit", async () => {
    const other = claim("acme-sales/widget-pricing/red-price", "A red widget costs 9 EUR.");
    await seed({
      "concepts/pricing.md": pageText({ claims: [PRICE_A, other] }),
      "concepts/shipping.md": pageText({ title: "Catalogue", claims: [PRICE_B] }),
    });
    const before = (await logForPath(vault, "concepts/pricing.md")).length;
    const r = await verifyClaim({ claimId: PRICE_A.id, text: "A blue widget costs 11 EUR.", by: "owner", retire: [PRICE_B.id, "acme-sales/old/never-seen"] });
    expect(r).toMatchObject({ claimId: PRICE_A.id, page: "concepts/pricing.md", retired: [PRICE_B.id, "acme-sales/old/never-seen"] });
    expect(r.changed).toEqual(["concepts/pricing.md", "concepts/shipping.md"]);
    expect((await headCommit(vault))?.subject).toBe(`verify: ${PRICE_A.id}`);
    expect((await logForPath(vault, "concepts/pricing.md")).length).toBe(before + 1);

    const page = await readPage("concepts/pricing.md");
    const fm = page!.parsed.ok ? page!.parsed.frontmatter : null;
    const verified = fm!.claims.find((c) => c.id === PRICE_A.id)!;
    expect(verified).toMatchObject({ text: "A blue widget costs 11 EUR.", status: "verified", confidence: 1, verified: { by: "owner" } });
    expect(verified.evidence.at(-1)).toMatchObject({ kind: "human-verification" });
    expect(fm!.checked_by).toBe("human");
    expect(fm!.claims.map((c) => c.id)).toContain(other.id);

    const loser = await readPage("concepts/shipping.md");
    expect(loser!.parsed.ok && loser!.parsed.frontmatter.claims).toEqual([]);
    expect(loser!.parsed.ok && loser!.parsed.frontmatter.retiredClaimIds).toEqual([PRICE_B.id]);
    expect(readRetiredLedger(vault)).toEqual(expect.arrayContaining([PRICE_B.id, "acme-sales/old/never-seen"]));
  });

  it("leaves no page stating the old value: Key facts re-rendered, stale prose noted, on every page", async () => {
    const pricingBody =
      "Acme sells the blue widget at 10 EUR per unit.\n\nShipping costs 10 EUR per order.\n\n## Key facts\n\n- A blue widget costs 10 EUR.\n- Orders ship within three days.\n\n## Sources\n\n- `Documents/pricing.md`\n";
    const catalogueBody = "The catalogue lists the blue widget at 12 EUR.\n\n## Key facts\n\n- A blue widget costs 12 EUR.\n\n## Sources\n\n- `Documents/catalogue.txt`\n";
    // A page with no claim on the fact whose text still states the losing value.
    const flyerBody = "Our flyer says a blue widget costs 12 EUR.\n";
    await seed({
      "concepts/pricing.md": pageText({ claims: [PRICE_A] }, pricingBody),
      "concepts/shipping.md": pageText({ title: "Catalogue", claims: [PRICE_B] }, catalogueBody),
      "concepts/flyer.md": pageText({ title: "Flyer" }, flyerBody),
    });
    // The owner picks a third value: both pages' old values are now stale.
    const r = await verifyClaim({ claimId: PRICE_A.id, text: "A blue widget costs 11 EUR.", by: "owner", retire: [PRICE_B.id] });
    expect([...r.changed].sort()).toEqual(["concepts/flyer.md", "concepts/pricing.md", "concepts/shipping.md"]);
    expect((await headCommit(vault))?.subject).toBe(`verify: ${PRICE_A.id}`);
    const body = async (p: string) => {
      const page = await readPage(p);
      return page!.parsed.ok ? page!.parsed.body : "";
    };

    const pricing = await body("concepts/pricing.md");
    expect(pricing).toContain("## Key facts\n\n- A blue widget costs 11 EUR.\n- Orders ship within three days.\n");
    expect(pricing).not.toContain("- A blue widget costs 10 EUR.");
    expect(pricing).toContain(
      'Acme sells the blue widget at 10 EUR per unit.\n\n> **Stale:** this said "A blue widget costs 10 EUR."; the verified fact is "A blue widget costs 11 EUR."\n',
    );
    // A paragraph about something else with the same number is not the fact.
    expect(pricing).toContain("Shipping costs 10 EUR per order.\n\n## Key facts");

    const catalogue = await body("concepts/shipping.md");
    expect(catalogue).toContain("- A blue widget costs 11 EUR. (verified on [[concepts/pricing]])");
    expect(catalogue).not.toContain("- A blue widget costs 12 EUR.");
    expect(catalogue).toContain('> **Stale:** this said "A blue widget costs 12 EUR."; the verified fact is "A blue widget costs 11 EUR." ([[concepts/pricing]])');

    expect(await body("concepts/flyer.md")).toContain('Our flyer says a blue widget costs 12 EUR.\n\n> **Stale:** this said "A blue widget costs 12 EUR."');

    // Verified again: one note per paragraph, naming the newest fact.
    await verifyClaim({ claimId: PRICE_A.id, text: "A blue widget costs 13 EUR.", by: "owner" });
    const again = await body("concepts/shipping.md");
    expect(again).toContain("- A blue widget costs 13 EUR. (verified on [[concepts/pricing]])");
    expect(again.match(/> \*\*Stale:\*\*/g)).toHaveLength(1);
    expect(again).toContain('the verified fact is "A blue widget costs 13 EUR."');
    const pricingAgain = await body("concepts/pricing.md");
    expect(pricingAgain).toContain("- A blue widget costs 13 EUR.\n- Orders ship within three days.");
    expect(pricingAgain.match(/> \*\*Stale:\*\*/g)).toHaveLength(1);
  });

  it("is never refused for a page it would touch only for its text when that page already breaks a blocking rule", async () => {
    const leaky = `Our flyer says a blue widget costs 12 EUR. The key is ${FAKE_TOKEN}.\n`;
    await vaultOperation(
      "seed: pages",
      async (tx) => {
        await tx.write("concepts/pricing.md", pageText({ claims: [PRICE_A] }, "Summary.\n\n## Key facts\n\n- A blue widget costs 10 EUR.\n"));
        await tx.write("concepts/shipping.md", pageText({ title: "Catalogue", claims: [PRICE_B] }));
        // A page with a secret in it (written before the rule held): it states the losing value and carries no claim.
        await tx.write("concepts/flyer.md", pageText({ title: "Flyer" }, leaky));
        await tx.write("index.md", INDEX);
      },
      { lint: false },
    );
    const r = await verifyClaim({ claimId: PRICE_A.id, text: "A blue widget costs 11 EUR.", by: "owner", retire: [PRICE_B.id] });
    expect([...r.changed].sort()).toEqual(["concepts/pricing.md", "concepts/shipping.md"]);
    const pricing = await readPage("concepts/pricing.md");
    expect(pricing!.parsed.ok && pricing!.parsed.body).toContain("- A blue widget costs 11 EUR.");
    // The leaky page is as it was: its own error is the lint's to report, not this verification's to refuse.
    const flyer = await readPage("concepts/flyer.md");
    expect(flyer!.parsed.ok && flyer!.parsed.body.trim()).toBe(leaky.trim());
  });

  it("removes a colliding copy of the kept id without retiring it", async () => {
    await vaultOperation(
      "seed: collision",
      async (tx) => {
        await tx.write("concepts/pricing.md", pageText({ claims: [PRICE_A] }));
        await tx.write("concepts/shipping.md", pageText({ title: "Copy", claims: [claim(PRICE_A.id, "A blue widget costs 13 EUR.")] }));
      },
      { lint: false },
    );
    await verifyClaim({ claimId: PRICE_A.id, text: "A blue widget costs 10 EUR.", by: "owner", page: "concepts/pricing.md" });
    const copy = await readPage("concepts/shipping.md");
    expect(copy!.parsed.ok && copy!.parsed.frontmatter.claims).toEqual([]);
    expect(copy!.parsed.ok && copy!.parsed.frontmatter.retiredClaimIds).toEqual([]);
    expect(readRetiredLedger(vault)).not.toContain(PRICE_A.id);
  });

  it("writes a new claim to the named page, and refuses what it cannot do", async () => {
    await seed({ "concepts/pricing.md": pageText({ claims: [] }) });
    const r = await verifyClaim({ claimId: "acme-sales/widget-pricing/green-price", text: "A green widget costs 8 EUR.", by: "owner", page: "concepts/pricing.md" });
    expect(r.page).toBe("concepts/pricing.md");
    await expect(verifyClaim({ claimId: "acme-sales/x/y", text: "t", by: "owner" })).rejects.toMatchObject({ code: "not_found" });
    await expect(verifyClaim({ claimId: "Bad", text: "t", by: "owner" })).rejects.toBeInstanceOf(VerifyError);
    await expect(verifyClaim({ claimId: "acme-sales/x/y", text: "", by: "owner", page: "concepts/pricing.md" })).rejects.toMatchObject({ code: "invalid" });
    await verifyClaim({ claimId: "acme-sales/widget-pricing/green-price", text: "A green widget costs 7 EUR.", by: "owner", retire: ["acme-sales/widget-pricing/old-green"] });
    await expect(
      verifyClaim({ claimId: "acme-sales/widget-pricing/old-green", text: "t", by: "owner", page: "concepts/pricing.md" }),
    ).rejects.toMatchObject({ code: "retired" });
    expect(cleanVerifiedText(" a\n b ")).toBe("a b");
  });

  it("refuses a verified text that carries a secret, changing nothing", async () => {
    await seed({ "concepts/pricing.md": pageText({ claims: [PRICE_A] }) });
    const head = await headCommit(vault);
    await expect(
      verifyClaim({ claimId: PRICE_A.id, text: `The key is ${FAKE_TOKEN}`, by: "owner" }),
    ).rejects.toBeInstanceOf(VaultLintBlockedError);
    expect((await headCommit(vault))?.sha).toBe(head?.sha);
  });
});

describe("resolving review items", () => {
  async function disputed() {
    await seed({
      "concepts/pricing.md": pageText({ claims: [PRICE_A] }),
      "concepts/shipping.md": pageText({ title: "Catalogue", claims: [PRICE_B] }),
    });
    return addReviewItem(vault, {
      kind: "contradiction",
      claimId: PRICE_A.id,
      pages: ["concepts/pricing.md", "concepts/shipping.md"],
      candidates: [
        { text: PRICE_A.text, page: "concepts/pricing.md", claimId: PRICE_A.id, evidence: [{ kind: "claim", page: "concepts/pricing.md" }] },
        { text: PRICE_B.text, page: "concepts/shipping.md", claimId: PRICE_B.id, evidence: [{ kind: "claim", page: "concepts/shipping.md" }] },
      ],
    }).item;
  }

  it("pick: the chosen text is verified, the other candidate's id retired, the item resolved, the reindex hook told", async () => {
    const item = await disputed();
    const otherItem = addReviewItem(vault, { kind: "lint", claimId: PRICE_B.id }).item;
    const hook = vi.fn();
    setVaultReindexHook(hook);
    const r = await resolveReviewItem(item.id, { action: "pick", candidate: 1 }, { by: "owner" });
    expect(r.retired).toEqual([PRICE_B.id]);
    expect(r.commit).toMatch(/^[0-9a-f]{40}$/);
    expect(r.item).toMatchObject({ status: "resolved", resolution: { action: "pick", candidate: 1, text: PRICE_B.text, retired: [PRICE_B.id] } });
    const page = await readPage("concepts/pricing.md");
    expect(page!.parsed.ok && page!.parsed.frontmatter.claims[0]).toMatchObject({ id: PRICE_A.id, text: PRICE_B.text, status: "verified" });
    // An item about the retired claim asks about nothing now.
    expect(getReviewItem(vault, otherItem.id)?.status).toBe("resolved");
    expect(hook).toHaveBeenCalledWith(["concepts/pricing.md", "concepts/shipping.md"]);
    await expect(resolveReviewItem(item.id, { action: "dismiss" }, { by: "owner" })).rejects.toMatchObject({ code: "already_resolved" });
  });

  /** What a page says of its claims, and what is retired: all a pick may change. */
  const facts = async () => ({
    head: (await headCommit(vault))?.sha,
    retired: readRetiredLedger(vault),
    pages: await Promise.all(["concepts/pricing.md", "concepts/shipping.md"].map(async (p) => (await readPage(p))?.text)),
  });

  it.each([
    ["the losing one, which it would retire", "concepts/shipping.md", { title: "Catalogue", claims: [{ ...PRICE_B, text: "A blue widget costs 12 EUR without VAT." }] }, 0],
    ["the losing one, by its unit alone", "concepts/shipping.md", { title: "Catalogue", claims: [{ ...PRICE_B, text: "A blue widget costs 12 Eur." }] }, 0],
    ["the disputed one, which the other's words would replace", "concepts/pricing.md", { claims: [{ ...PRICE_A, text: "A blue widget costs 10 EUR until May." }] }, 1],
    ["the very one picked", "concepts/pricing.md", { claims: [{ ...PRICE_A, text: "A blue widget costs 10 EUR until May." }] }, 0],
  ])("pick: refused, and nothing changed, once a side was reworded: %s", async (_which, page, to, candidate) => {
    const item = await disputed();
    await seed({ [page]: pageText(to) }, "edit: reworded");
    const before = await facts();
    for (const who of [{ by: "owner" }, { by: "owner", via: "assistant" }]) {
      await expect(resolveReviewItem(item.id, { action: "pick", candidate }, who)).rejects.toMatchObject({ code: "reworded", status: 409, message: expect.stringMatching(/Settle it with verify/) });
    }
    expect(await facts()).toEqual(before);
    expect(getReviewItem(vault, item.id)?.status).toBe("open");
    // What a person writes themselves still settles it.
    expect((await resolveReviewItem(item.id, { action: "new", text: "A blue widget costs 11 EUR." }, { by: "owner" })).item.status).toBe("resolved");
  });

  /** A file of the vault nobody can read as a page, put there by hand. */
  const broken = async (rel: string, text: string) => {
    fs.writeFileSync(path.join(vault, rel), `---\ntitle: [\n---\n${text}\n`);
    await git(vault, ["add", rel]);
    await git(vault, ["commit", "-m", "by hand"]);
  };
  it.each([
    ["it is one of the item's", "concepts/shipping.md", "Nothing."],
    ["it has one of the item's ids", "concepts/moved.md", `- id: ${PRICE_B.id}`],
  ])("pick: refused while a page cannot be read and %s", async (_why, rel, text) => {
    const item = await disputed();
    await broken("concepts/other.md", "Nothing of it.");
    await broken(rel, text);
    const before = await facts();
    await expect(resolveReviewItem(item.id, { action: "pick", candidate: 0 }, { by: "owner" })).rejects.toMatchObject({ code: "reworded" });
    expect(await facts()).toEqual(before);
    fs.rmSync(path.join(vault, rel));
    await git(vault, ["commit", "-am", "by hand"]);
    // A page that is gone has no words, and one with nothing of the item is none of its business.
    expect((await resolveReviewItem(item.id, { action: "pick", candidate: 0 }, { by: "owner" })).item.status).toBe("resolved");
  });

  it("pick: refused where a page no candidate names has a fact raised in two wordings", async () => {
    const other = "A blue widget costs 13 EUR.";
    const page = (text: string) => pageText({ title: "Catalogue", claims: [{ ...PRICE_B, text }] });
    await seed({ "concepts/pricing.md": pageText({ claims: [PRICE_A] }), "concepts/moved.md": page(other) });
    const raise = (second: string) =>
      addReviewItem(vault, {
        kind: "contradiction",
        claimId: PRICE_A.id,
        pages: ["concepts/pricing.md"],
        candidates: [
          { text: PRICE_A.text, page: "concepts/pricing.md", claimId: PRICE_A.id, evidence: [] },
          { text: PRICE_B.text, page: "concepts/shipping.md", claimId: PRICE_B.id, evidence: [] },
          { text: second, page: "concepts/list.md", claimId: PRICE_B.id, evidence: [] },
        ],
        dedupeKey: second,
      }).item;
    const item = raise(other);
    const before = (await readPage("concepts/moved.md"))?.text;
    await expect(resolveReviewItem(item.id, { action: "pick", candidate: 0 }, { by: "owner" })).rejects.toMatchObject({ code: "reworded" });
    expect((await readPage("concepts/moved.md"))?.text).toBe(before);
    // Raised twice in the words it has, it is no other fact.
    await seed({ "concepts/moved.md": page(PRICE_B.text) });
    expect((await resolveReviewItem(raise(PRICE_B.text).id, { action: "pick", candidate: 0 }, { by: "owner" })).item.status).toBe("resolved");
  });

  it("pick: refused also when the rewording was only being written as it came", async () => {
    const item = await disputed();
    const reword = seed({ "concepts/shipping.md": pageText({ title: "Catalogue", claims: [{ ...PRICE_B, text: "A blue widget costs 14 EUR." }] }) }, "edit: reworded");
    await expect(resolveReviewItem(item.id, { action: "pick", candidate: 0 }, { by: "owner" })).rejects.toMatchObject({ code: "reworded" });
    await reword;
    expect(readRetiredLedger(vault)).toEqual([]);
    expect(getReviewItem(vault, item.id)?.status).toBe("open");
  });

  /** The price against what another page says, raised as the night raises it: from what it reads of the claims (contradictions.ts). */
  const NOTE = "acme-sales/widget-catalogue/orders";
  const noteSays = (text: string) => seed({ "concepts/pricing.md": pageText({ claims: [PRICE_A] }), "concepts/shipping.md": pageText({ title: "Catalogue", claims: [claim(NOTE, text)] }) });
  const raisedOn = async (text: string) => {
    await noteSays(text);
    const read = collectClaims(await readVaultSnapshot(vault));
    const candidates = [PRICE_A.id, NOTE].map((id) => read.find((c) => c.id === id)!).map((c) => ({ text: c.text, page: c.page, claimId: c.id, evidence: [] }));
    return addReviewItem(vault, { kind: "contradiction", claimId: PRICE_A.id, pages: candidates.map((c) => c.page), candidates }).item;
  };
  const MAIL = "Orders go to help@example.com.";
  /** As long as the night reads a claim: the item has all of it, and nothing of what is written after it. */
  const LONG = `${"The price list names the colour, the size and the cost of a widget. ".repeat(8).slice(0, 499)}.`;

  it.each([
    ["its address was changed, which the item has masked", MAIL, "Orders go to orders@example.com.", "reworded"],
    ["words were added after the last one the item can hold", LONG, `${LONG} This price excludes VAT.`, "invalid"],
    ["it did not change, but the item has its address masked", MAIL, MAIL, "reworded"],
    ["it did not change, but the item has it cut", `${LONG} This price excludes VAT.`, `${LONG} This price excludes VAT.`, "invalid"],
  ])("pick: refused, and nothing written, when the item does not have a side as its page has it: %s", async (_which, was, now, itself) => {
    const item = await raisedOn(was);
    if (now !== was) await noteSays(now);
    const before = await facts();
    expect(before.pages[1]).toContain(now.slice(-20));
    // The other answer would retire it; its own would write the masked words over the real ones (one that long is no answer at all).
    await expect(resolveReviewItem(item.id, { action: "pick", candidate: 0 }, { by: "owner" })).rejects.toMatchObject({ code: "reworded", message: expect.stringMatching(/in other words since.*masked or cut short/) });
    await expect(resolveReviewItem(item.id, { action: "pick", candidate: 1 }, { by: "owner" })).rejects.toMatchObject({ code: itself });
    expect(await facts()).toEqual(before);
    expect(before.retired).toEqual([]);
    expect(getReviewItem(vault, item.id)?.status).toBe("open");
  });

  it("pick: settles as ever when nothing was reworded: new spaces, a text the item just holds whole, a side that is gone, an answer no page had", async () => {
    const said = { page: "concepts/pricing.md", claimId: PRICE_A.id };
    const shipping = (text: string) => ({ "concepts/shipping.md": pageText({ title: "Catalogue", claims: [{ ...PRICE_B, text }] }) });
    const settles = async (id: string, candidate: number, text: string) => {
      const { item } = await resolveReviewItem(id, { action: "pick", candidate }, { by: "owner" });
      expect(item).toMatchObject({ status: "resolved", resolution: { action: "pick", text } });
    };
    const spaced = await disputed();
    await seed(shipping("A blue  widget costs 12 EUR."));
    await settles(spaced.id, 0, PRICE_A.text);

    // A golden question's own answer stands on no page; what the wiki answered does.
    const golden = addReviewItem(vault, {
      kind: "lint",
      claimId: PRICE_A.id,
      pages: ["concepts/pricing.md"],
      candidates: [{ text: "A blue widget costs 11 EUR.", ...said, evidence: [{ kind: "golden-expected" }] }],
    }).item;
    await settles(golden.id, 0, "A blue widget costs 11 EUR.");
    // Nor does an answer someone only proposed.
    const raised = addReviewItem(vault, { kind: "contradiction", claimId: PRICE_A.id, candidates: [{ text: "A blue widget costs 15 EUR.", page: null, evidence: [] }, { text: "A blue widget costs 16 EUR.", page: null, evidence: [] }] }).item;
    await settles(raised.id, 1, "A blue widget costs 16 EUR.");

    await settles((await raisedOn(LONG)).id, 0, PRICE_A.text);
    expect(readRetiredLedger(vault)).toEqual([PRICE_B.id, NOTE].sort());
  });

  it("new: the owner's text wins and every candidate id is retired", async () => {
    const item = await disputed();
    const r = await resolveReviewItem(item.id, { action: "new", text: "A blue widget costs 11 EUR." }, { by: "owner" });
    expect(r.retired).toEqual([PRICE_B.id]);
    expect(readRetiredLedger(vault)).toContain(PRICE_B.id);
  });

  it("later keeps it waiting; dismiss resolves it with no commit; a missing item is not_found", async () => {
    const item = await disputed();
    const head = await headCommit(vault);
    expect((await resolveReviewItem(item.id, { action: "later" }, { by: "owner" })).item.status).toBe("later");
    expect((await resolveReviewItem(item.id, { action: "dismiss" }, { by: "owner" })).item.status).toBe("resolved");
    expect((await headCommit(vault))?.sha).toBe(head?.sha);
    await expect(resolveReviewItem("rev-000000000000", { action: "later" }, { by: "owner" })).rejects.toMatchObject({ code: "not_found" });
    const noClaim = addReviewItem(vault, { kind: "lint", pages: ["concepts/pricing.md"] }).item;
    await expect(resolveReviewItem(noClaim.id, { action: "pick", candidate: 0 }, { by: "owner" })).rejects.toMatchObject({ code: "no_claim" });
  });

  it("two resolutions of one item verify once", async () => {
    const item = await disputed();
    const results = await Promise.allSettled([
      resolveReviewItem(item.id, { action: "pick", candidate: 0 }, { by: "owner" }),
      resolveReviewItem(item.id, { action: "pick", candidate: 1 }, { by: "owner" }),
    ]);
    expect(results.map((r) => r.status).sort()).toEqual(["fulfilled", "rejected"]);
    const verifies = (await git(vault, ["log", "--format=%s"])).stdout.split("\n").filter((s) => s.startsWith("verify:"));
    expect(verifies).toHaveLength(1);
  });
});

describe("verified gate", () => {
  const verifiedPage = pageText({ claims: [claim(PRICE_A.id, PRICE_A.text, { status: "verified", verified: { at: "2026-02-01T00:00:00.000Z", by: "owner" } })] });

  it("ignores bookkeeping", () => {
    for (const p of ["index.md", "log.md", "log.jsonl", ".openclaw-wiki/state.json", "_views/x.md", "reports/r.md", "concepts/x.txt"]) expect(gateIgnores(p)).toBe(true);
    expect(gateIgnores("concepts/pricing.md")).toBe(false);
  });

  it("judges one page: new, unverified, re-serialised, edited, deleted", () => {
    expect(judgeTouch("p.md", null, verifiedPage)).toBeNull();
    expect(judgeTouch("p.md", pageText({ claims: [PRICE_A] }), pageText({ claims: [PRICE_B] }))).toBeNull();
    expect(judgeTouch("p.md", verifiedPage, `${verifiedPage}`)).toBeNull();
    const edited = verifiedPage.replace(PRICE_A.text, "A blue widget costs 99 EUR.");
    expect(judgeTouch("p.md", verifiedPage, edited)).toEqual({
      path: "p.md",
      deleted: false,
      pageVerified: false,
      claims: [{ claimId: PRICE_A.id, before: PRICE_A.text, after: "A blue widget costs 99 EUR." }],
      added: [],
      removed: [],
    });
    // Beside a verified claim kept as it is: what the branch adds, and the unverified claim it rewords.
    const beside = pageText({ claims: [claim(PRICE_A.id, PRICE_A.text, { status: "verified", verified: { at: "2026-02-01T00:00:00.000Z", by: "owner" } }), PRICE_B] });
    const grown = pageText({
      claims: [claim(PRICE_A.id, PRICE_A.text, { status: "verified", verified: { at: "2026-02-01T00:00:00.000Z", by: "owner" } }), claim(PRICE_B.id, "A blue widget costs 15 EUR."), claim("acme-sales/pricing/free-shipping", "Orders over 100 units ship free.")],
    });
    expect(judgeTouch("p.md", beside, grown)).toMatchObject({ claims: [], added: ["A blue widget costs 15 EUR.", "Orders over 100 units ship free."], removed: [PRICE_B.text] });
    expect(judgeTouch("p.md", verifiedPage, verifiedPage.replace("sells widgets", "sells gadgets"))).toMatchObject({ claims: [] });
    expect(judgeTouch("p.md", verifiedPage, null)).toMatchObject({ deleted: true, claims: [{ claimId: PRICE_A.id, after: null }] });
    // `status: verified` with no stamp, a person's hand edit, counts as much.
    const byHand = pageText({ claims: [claim(PRICE_A.id, PRICE_A.text, { status: "verified" }), PRICE_B] });
    expect(judgeTouch("p.md", byHand, pageText({ claims: [] }))).toMatchObject({ claims: [{ claimId: PRICE_A.id, before: PRICE_A.text, after: null }], removed: [PRICE_B.text] });
    expect(judgeTouch("p.md", byHand, null)).toMatchObject({ deleted: true, claims: [{ claimId: PRICE_A.id }], removed: [PRICE_B.text] });
  });

  it("compares a branch with main: bookkeeping-only is clean, a verified edit is caught", async () => {
    await seed({ "concepts/pricing.md": verifiedPage, "concepts/shipping.md": pageText({ title: "Shipping", claims: [PRICE_B] }) });
    await git(vault, ["checkout", "--quiet", "-b", "dream/2026-03-01"]);
    await vaultOperation("nightly: index", async (tx) => {
      await tx.write("index.md", `${INDEX}- [[concepts/new]]\n`);
      await tx.write("concepts/shipping.md", pageText({ title: "Shipping", claims: [claim(PRICE_B.id, "A blue widget costs 14 EUR.")] }));
    });
    expect(await verifiedTouches(vault, "main", "dream/2026-03-01")).toEqual([]);
    await vaultOperation("nightly: edit verified", async (tx) => {
      await tx.write("concepts/pricing.md", verifiedPage.replace(PRICE_A.text, "A blue widget costs 99 EUR."));
    });
    const touches = await verifiedTouches(vault, "main", "dream/2026-03-01");
    expect(touches.map((t) => t.path)).toEqual(["concepts/pricing.md"]);
    await git(vault, ["checkout", "--quiet", "main"]);
  });
});

describe("history, diff and revert", () => {
  it("lists a page's history and diffs a commit, refusing bad ids and paths", async () => {
    await seed({ "concepts/pricing.md": pageText({ claims: [PRICE_A] }) });
    await vaultOperation("edit: pricing", async (tx) => tx.write("concepts/pricing.md", pageText({ claims: [claim(PRICE_A.id, "A blue widget costs 15 EUR.")] })));
    const h = await pageHistory("concepts/pricing");
    expect(h?.path).toBe("concepts/pricing.md");
    expect(h?.commits.map((c) => c.subject)).toEqual(["edit: pricing", "seed: pages"]);
    expect(await pageHistory("../etc/passwd")).toBeNull();

    const d = await vaultDiff({ to: h!.commits[0].sha.slice(0, 10), path: "concepts/pricing.md" });
    expect(d.files).toEqual(["concepts/pricing.md"]);
    expect(d.diff).toContain("+    text: A blue widget costs 15 EUR.");
    expect(d.commit?.subject).toBe("edit: pricing");
    const root = (await git(vault, ["rev-list", "--max-parents=0", "HEAD"])).stdout.trim();
    expect((await vaultDiff({ to: root })).files).toEqual(expect.arrayContaining(["index.md", "AGENTS.md"]));
    await expect(vaultDiff({ to: "HEAD" })).rejects.toMatchObject({ code: "invalid" });
    await expect(vaultDiff({ to: "abcdef1234" })).rejects.toMatchObject({ code: "not_found" });
    await expect(vaultDiff({ to: h!.commits[0].sha, path: "../x" })).rejects.toBeInstanceOf(HistoryError);
    expect(safeCommitId("ABCDEF1")).toBe("abcdef1");
    expect(safeCommitId("abc;rm")).toBeNull();
  });

  it("reverts one commit as one new commit, refuses a conflict and an undo of a verification", async () => {
    await seed({ "concepts/pricing.md": pageText({ claims: [PRICE_A] }), "concepts/shipping.md": pageText({ title: "Shipping", claims: [PRICE_B] }) });
    const edit = await vaultOperation("edit: shipping", async (tx) =>
      tx.write("concepts/shipping.md", pageText({ title: "Shipping", claims: [claim(PRICE_B.id, "A blue widget costs 16 EUR.")] })),
    );
    const r = await revertCommit({ sha: edit.commit! });
    expect(r.changed).toEqual(["concepts/shipping.md"]);
    expect((await headCommit(vault))?.subject).toMatch(/^revert: [0-9a-f]{12} edit: shipping$/);
    expect(await showFileAt(vault, "HEAD", "concepts/shipping.md")).toBe(pageText({ title: "Shipping", claims: [PRICE_B] }).trim());

    // A later change to the same lines: the old commit no longer comes off alone.
    const a = await vaultOperation("edit: a", async (tx) => tx.write("concepts/shipping.md", pageText({ title: "Shipping", claims: [claim(PRICE_B.id, "Seventeen.")] })));
    await vaultOperation("edit: b", async (tx) => tx.write("concepts/shipping.md", pageText({ title: "Shipping", claims: [claim(PRICE_B.id, "Eighteen.")] })));
    await expect(revertCommit({ sha: a.commit! })).rejects.toMatchObject({ code: "conflict" });
    expect((await git(vault, ["status", "--porcelain"])).stdout.trim()).toBe("");

    const v = await verifyClaim({ claimId: PRICE_A.id, text: "A blue widget costs 10 EUR.", by: "owner", retire: [PRICE_B.id] });
    const head = await headCommit(vault);
    await expect(revertCommit({ sha: v.commit! })).rejects.toMatchObject({ code: "lint_blocked" });
    expect((await headCommit(vault))?.sha).toBe(head?.sha);
    expect((await git(vault, ["status", "--porcelain"])).stdout.trim()).toBe("");

    const rootSha = (await git(vault, ["rev-list", "--max-parents=0", "HEAD"])).stdout.trim();
    await expect(revertCommit({ sha: rootSha })).rejects.toMatchObject({ code: "invalid" });
  });

  it("undoes a change whose patch ends in an empty line of the page", async () => {
    const body = (price: string) => `## Prices\n\nThe blue widget costs ${price}.\nIt ships flat.\nIt is sold in pairs.\n\nAsk for a quote.\n`;
    await seed({ "concepts/pricing.md": pageText({ claims: [PRICE_A] }, body("10 EUR")) });
    const before = (await readPage("concepts/pricing"))!.text;
    const edit = await vaultOperation("edit: pricing", async (tx) => tx.write("concepts/pricing.md", pageText({ claims: [PRICE_A] }, body("15 EUR"))));
    expect(await revertCommit({ sha: edit.commit! })).toMatchObject({ changed: ["concepts/pricing.md"] });
    expect((await readPage("concepts/pricing"))!.text).toBe(before);
  });

  it("undoes a commit that created pages: the new pages go, the index edit comes off, nothing is left staged", async () => {
    await seed({ "concepts/pricing.md": pageText({ claims: [PRICE_A] }) });
    // What an ingest commits: new pages plus the index naming them.
    const ingest = await vaultOperation("ingest: 2 documents", async (tx) => {
      await tx.write("concepts/shipping.md", pageText({ title: "Shipping", claims: [PRICE_B] }));
      await tx.write("entities/globex.md", pageText({ title: "Globex", claims: [claim("globex/profile/founded", "Globex was founded in 1990.")] }));
      await tx.write("index.md", `${INDEX}- [[entities/globex]]\n`);
    });
    expect(ingest.commit).toBeTruthy();
    const r = await revertCommit({ sha: ingest.commit! });
    expect(r.commit).toBeTruthy();
    expect([...r.changed].sort()).toEqual(["concepts/shipping.md", "entities/globex.md", "index.md"]);
    expect(await showFileAt(vault, "HEAD", "concepts/shipping.md")).toBeNull();
    expect(await showFileAt(vault, "HEAD", "entities/globex.md")).toBeNull();
    expect(await showFileAt(vault, "HEAD", "index.md")).toBe(INDEX.trim());
    expect(fs.existsSync(path.join(vault, "entities", "globex.md"))).toBe(false);
    expect((await git(vault, ["status", "--porcelain"])).stdout.trim()).toBe("");
    // The undo is itself undoable: the pages come back.
    await revertCommit({ sha: r.commit! });
    expect(await showFileAt(vault, "HEAD", "entities/globex.md")).not.toBeNull();
  });

  it("undoes only the page a commit created when asked for that page", async () => {
    await seed({ "concepts/pricing.md": pageText({ claims: [PRICE_A] }) });
    const ingest = await vaultOperation("ingest: 1 document", async (tx) => {
      await tx.write("concepts/shipping.md", pageText({ title: "Shipping", claims: [PRICE_B] }));
      await tx.write("index.md", INDEX.replace("- [[concepts/shipping]]\n", "- [[concepts/shipping]]\n- [[concepts/pricing]]\n"));
    });
    const r = await revertCommit({ sha: ingest.commit!, path: "concepts/shipping.md" });
    expect(r.changed).toEqual(["concepts/shipping.md"]);
    expect(await showFileAt(vault, "HEAD", "concepts/shipping.md")).toBeNull();
    expect((await git(vault, ["status", "--porcelain"])).stdout.trim()).toBe("");
  });
});
