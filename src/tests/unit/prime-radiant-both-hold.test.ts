/**
 * The settle step's fifth reason, `both-hold` (auto-settle.ts): two facts that
 * are no contradiction at all. Over a REAL git vault inside whole nights, with
 * a STUBBED model: what code never asks about, that both answers are needed,
 * that nothing is written, both limits, and that the owner's word stands.
 * Every name, document and figure is invented.
 */
import fs from "fs";
import os from "os";
import path from "path";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { BOTH_HOLD_BATCH_PAIRS, BOTH_HOLD_MARKER, BOTH_HOLD_SYSTEM_PROMPT, bothHoldSides, SETTLE_PAIRS_MARKER, settleContext } from "@/lib/prime-radiant/auto-settle";
import { contradictionKey, createHashEmbedder } from "@/lib/prime-radiant/contradictions";
import { DEFAULT_COST_RATES, type CostRates } from "@/lib/prime-radiant/cost-rates";
import { FlashCallError, type FlashClient } from "@/lib/prime-radiant/flash-client";
import { git } from "@/lib/prime-radiant/git";
import { sharesDocumentNumber } from "@/lib/prime-radiant/identifiers";
import { readJudgeItems } from "@/lib/prime-radiant/judge";
import { runNightly, type NightlySummary } from "@/lib/prime-radiant/nightly";
import { vaultDir } from "@/lib/prime-radiant/paths";
import { readResolveAction, resolveReviewItem } from "@/lib/prime-radiant/review";
import { addReviewItem, getReviewItem, listReviewItems, settleReviewItem, type ReviewItem } from "@/lib/prime-radiant/review-store";
import { readCostSummary } from "@/lib/prime-radiant/runs";
import { defaultSettings, type SettleSettings } from "@/lib/prime-radiant/settings";
import { withStateDb } from "@/lib/prime-radiant/state-db";
import { ensureVault, vaultOperation } from "@/lib/prime-radiant/vault";
import { pageText, vaultPage } from "../helpers/prime-radiant-fixtures";
import { CLEAR, sideClaim, sidePath, type SetSide } from "../helpers/prime-radiant-settle-set";

vi.setConfig({ testTimeout: 60_000, hookTimeout: 30_000 });

const base = fs.mkdtempSync(path.join(os.tmpdir(), "prime-radiant-both-hold-"));
const prev = process.env.PRIME_RADIANT_DIR;
const NOW = new Date("2026-05-20T03:00:00.000Z");
let n = 0;

beforeEach(() => {
  process.env.PRIME_RADIANT_DIR = path.join(base, `case-${++n}`);
});
afterAll(() => {
  if (prev === undefined) delete process.env.PRIME_RADIANT_DIR;
  else process.env.PRIME_RADIANT_DIR = prev;
  fs.rmSync(base, { recursive: true, force: true });
});

interface Pair {
  a: SetSide;
  b: SetSide;
}
const side = (text: string, title: string, quote: string | null = text, extra: Partial<SetSide> = {}): SetSide => ({ text, title, quote, ...extra });
/** Two documents, each named by its number: net in the one, with tax in the other. `i` tells one such pair from the next. */
const twoDocuments = (i = 0): Pair => ({
  a: side(`The office chairs of floor ${i} cost 900 EUR net.`, `Quince floor ${i} overview`, `order ${4100 + i}: chairs for floor ${i}, 900 EUR net`),
  b: side(`The office chairs of floor ${i} cost 1,080 EUR with tax included.`, `Quince floor ${i} notes`, `invoice ${7100 + i}: paid 1,080 EUR for the chairs of floor ${i}, tax included`),
});

const pageOf = (i: number, s: "a" | "b", x: SetSide) => pageText({ title: x.title, claims: [sideClaim(i, s, x)], ...x.page }, "A made-up page.\n");

async function seed(pairs: readonly Pair[]): Promise<ReviewItem[]> {
  await ensureVault();
  await vaultOperation("seed: pairs", async (tx) => {
    for (const [i, pair] of pairs.entries()) for (const s of ["a", "b"] as const) await tx.write(sidePath(i, s), pageOf(i, s, pair[s]));
  });
  return pairs.map((pair, i) => {
    const [a, b] = (["a", "b"] as const).map((s) => ({ text: pair[s].text, page: sidePath(i, s), claimId: sideClaim(i, s, pair[s]).id, evidence: [] }));
    return addReviewItem(
      vaultDir(),
      { kind: "contradiction", claimId: a.claimId, pages: [a.page, b.page], candidates: [a, b], evidence: [{ kind: "judge", verdict: "contradiction", source: "flash" }], dedupeKey: contradictionKey(a, b), keepDismissed: true },
      // The oldest first, in the order given.
      `2026-05-01T00:${String(i).padStart(2, "0")}:00.000Z`,
    ).item;
  });
}

interface Side {
  fact: string;
  title: string;
  source_date?: string;
  source_words: string;
}
interface Asked {
  i: number;
  a: Side;
  b: Side;
}
type Answer = string | null | Error;

/** Answers each both-hold question by `answer`; `calls` collects them, a call each. Any other question is judged a contradiction, or gets no answer. */
function stub(answer: (pair: Asked, call: number) => Answer, calls: Asked[][] = []): FlashClient {
  const usage = { promptTokens: 400, completionTokens: 60, cacheHitTokens: 0 };
  return {
    model: "deepseek-v4-flash",
    async complete(request) {
      const judged = readJudgeItems(request.user);
      if (judged) return { text: JSON.stringify(judged.map((p) => ({ i: p.i, verdict: "contradiction", why: "they differ" }))), model: this.model, usage };
      if (!request.user.startsWith(BOTH_HOLD_MARKER)) return { text: "[]", model: this.model, usage };
      const asked = JSON.parse(request.user.slice(BOTH_HOLD_MARKER.length)) as Asked[];
      calls.push(asked);
      const answers = asked.map((p) => answer(p, calls.length));
      const failed = answers.find((x) => x instanceof Error);
      if (failed) throw failed;
      return { text: JSON.stringify(asked.flatMap((p, k) => (answers[k] === null ? [] : [{ i: p.i, verdict: answers[k] }]))), model: this.model, usage };
    },
  };
}
const always = (calls: Asked[][] = []) => stub(() => "both_hold", calls);

/** One whole night with nothing else to do. */
async function night(client: FlashClient, settle: Partial<SettleSettings> = {}, extra: Record<string, unknown> = {}, judge = false) {
  const d = defaultSettings();
  const run = await runNightly("manual", {
    client,
    embedder: createHashEmbedder(),
    online: async () => true,
    now: () => NOW,
    settings: {
      ...d,
      contradictions: { enabled: judge },
      structure: { ...d.structure, enabled: false },
      summaries: { ...d.summaries, enabled: false },
      golden: { ...d.golden, enabled: false },
      settle: { ...d.settle, ...settle },
    },
    ...extra,
  });
  return { run: run!, summary: run!.summary as unknown as NightlySummary };
}

const item = (x: ReviewItem) => getReviewItem(vaultDir(), x.id)!;
const status = (x: ReviewItem) => item(x).status;
/** Every page file, byte for byte, and the vault's last commit. */
async function files(count = 1) {
  const pages = Array.from({ length: count }, (_, i) => [sidePath(i, "a"), sidePath(i, "b")]).flat().map((p) => fs.readFileSync(path.join(vaultDir(), p)).toString("base64"));
  return [...pages, (await git(vaultDir(), ["rev-parse", "HEAD"])).stdout.trim(), (await git(vaultDir(), ["status", "--porcelain"])).stdout];
}

/** What the model would be asked about a pair, without a vault. */
function sidesOf(pair: Pair, extra: Partial<ReviewItem> = {}) {
  const pages = (["a", "b"] as const).map((s) => vaultPage(sidePath(0, s), pageOf(0, s, pair[s])));
  const candidates = (["a", "b"] as const).map((s) => ({ text: pair[s].text, page: sidePath(0, s), claimId: sideClaim(0, s, pair[s]).id, evidence: [] }));
  return bothHoldSides({ kind: "contradiction", claimId: null, pages: [], candidates, createdAt: "2026-05-01T00:00:00.000Z", evidence: [], resolution: null, ...extra }, settleContext({ pages }, NOW));
}

describe("two different documents, both true", () => {
  it("closes the item with reason both-hold after two calls with the sides swapped, and writes nothing", async () => {
    const [x] = await seed([twoDocuments()]);
    const before = await files();
    const calls: Asked[][] = [];
    const { run, summary } = await night(always(calls));
    expect(run.status).toBe("nothing");
    expect(item(x)).toMatchObject({ status: "resolved", resolution: { action: "dismiss", by: "auto", settled: "both-hold", note: expect.stringMatching(/no contradiction/) } });
    expect(item(x).resolution).not.toHaveProperty("commit");
    expect(await files()).toEqual(before);
    expect(summary.settled).toMatchObject({ checked: 1, settled: 1, open: 0, byReason: { "both-hold": 1 }, commits: [] });
    expect(calls).toHaveLength(2);
    expect(calls[1]).toEqual([{ i: 0, a: calls[0][0].b, b: calls[0][0].a }]);
    expect(calls[0][0]).toMatchObject({ a: { fact: twoDocuments().b.text, title: twoDocuments().b.title, source_words: twoDocuments().b.quote } });
  });

  it.each(["VAT BG 123 456 789", "EIK 123 456 789", "VAT BG123456789", "VAT NL123456789B01", "EIK 123456789 0001"])("closes two invoices of one company, with %s on both", async (company) => {
    const bill = (no: number, what: string) => side(`Globex, ${company}, paid invoice ${no} for ${what}.`, `Globex ${what}`);
    const [x] = await seed([{ a: bill(417, "repairs in Varna"), b: bill(418, "paint in Burgas") }]);
    const before = await files();
    const calls: Asked[][] = [];
    await night(always(calls));
    expect(calls).toHaveLength(2);
    expect(item(x)).toMatchObject({ status: "resolved", resolution: { settled: "both-hold" } });
    expect(await files()).toEqual(before);
  });

  it("is not raised again on the next night, though the judge still calls it a contradiction", async () => {
    await seed([twoDocuments()]);
    await night(always());
    const { summary } = await night(always(), {}, {}, true);
    expect(summary.contradictions.claims).toBeGreaterThan(0);
    expect(listReviewItems(vaultDir(), { status: "all" })).toMatchObject({ total: 1, counts: { open: 0, resolved: 1 } });
  });

  it("is not raised again after the assistant dismissed it either, nor beside the one it opened again", async () => {
    await seed([twoDocuments()]);
    withStateDb(vaultDir(), (db) => db.exec("DELETE FROM review_items"));
    const all = () => listReviewItems(vaultDir(), { status: "all" }).items;
    const raised = async (day: number) => {
      // Every pair is compared, as on a first night.
      withStateDb(vaultDir(), (db) => db.exec("DELETE FROM pass_state"));
      return (await night(always(), { enabled: false }, { now: () => new Date(NOW.getTime() + day * 86_400_000) }, true)).summary;
    };
    await raised(0);
    expect(all()).toMatchObject([{ kind: "contradiction", status: "open", sentAt: null }]);
    const own = { by: "assistant", person: false };
    const { id } = all()[0];
    await resolveReviewItem(id, { action: "dismiss", reason: "Two documents, both true.", source: "order 4100 and invoice 7100" }, own);
    const closed = all();
    await raised(1);
    expect(all()).toEqual(closed);
    await resolveReviewItem(id, { action: "reopen", reason: "I misread the order." }, own);
    await raised(2);
    expect(all()).toMatchObject([{ id, status: "open", resolution: null }]);
  });

  it("asks with the measured words, the source's day when it is known, and every text redacted", () => {
    expect(BOTH_HOLD_SYSTEM_PROMPT).toMatch(/^You check pairs of facts from a company wiki that an earlier, quicker check called a contradiction\./);
    const pair = twoDocuments();
    const asked = sidesOf({ a: { ...pair.a, source: "docs/chairs 2026-04-03.pdf" }, b: { ...pair.b, quote: `${pair.b.quote}, to GB82 WEST 1234 5698 7654 32` } });
    expect(asked).toEqual([
      { fact: pair.b.text, title: pair.b.title, source_words: expect.stringMatching(/tax included, to \[REDACTED:IBAN\]$/) },
      { fact: pair.a.text, title: pair.a.title, source_date: "2026-04-03", source_words: pair.a.quote },
    ]);
  });
});

describe("the item stays open", () => {
  const cases: Array<[string, (p: Asked, call: number) => Answer, number]> = [
    ["the second call says conflict", (_, call) => (call === 1 ? "both_hold" : "conflict"), 2],
    ["the second call is unsure", (_, call) => (call === 1 ? "both_hold" : "unsure"), 2],
    ["the first call says conflict", (_, call) => (call === 1 ? "conflict" : "both_hold"), 1],
    ["the first call is unsure", (_, call) => (call === 1 ? "unsure" : "both_hold"), 1],
    ["the first call gives no answer", (_, call) => (call === 1 ? null : "both_hold"), 1],
    ["the second call gives no answer", (_, call) => (call === 1 ? "both_hold" : null), 2],
    ["an answer is no word of the list", (_, call) => (call === 1 ? "both_hold" : "both"), 2],
    ["the first call fails", (_, call) => (call === 1 ? new FlashCallError("auth", "refused") : "both_hold"), 1],
    ["the second call fails", (_, call) => (call === 1 ? "both_hold" : new FlashCallError("auth", "refused")), 2],
    ["the first call comes back empty", (_, call) => (call === 1 ? new FlashCallError("bad_response", "empty") : "both_hold"), 1],
    ["the second call comes back empty, though a third would agree", (_, call) => (call === 2 ? new FlashCallError("bad_response", "empty") : "both_hold"), 2],
    ["the allowance is spent", () => new FlashCallError("allowance", "spent", 429, null, { kind: "weekly", resetAt: null, message: "weekly allowance spent" }), 1],
  ];
  it.each(cases)("when %s", async (_, answer, made) => {
    const [x] = await seed([twoDocuments()]);
    const before = await files();
    const calls: Asked[][] = [];
    const { summary } = await night(stub(answer, calls));
    expect(calls).toHaveLength(made);
    expect(item(x)).toMatchObject({ status: "open", resolution: null });
    expect(summary.settled).toMatchObject({ settled: 0, open: 1, byReason: {} });
    expect(await files()).toEqual(before);
  });

  it("unasked when both sides read the same: one question is no two answers", async () => {
    const same = side("The river depot opens early.", "River depot", "opens early");
    const [x] = await seed([{ a: same, b: same }]);
    const calls: Asked[][] = [];
    await night(always(calls));
    expect(calls).toEqual([]);
    expect(status(x)).toBe("open");
  });

  it("tonight after an empty answer, and a later night asks again", async () => {
    const [x] = await seed([twoDocuments()]);
    await night(stub((_, call) => (call === 2 ? new FlashCallError("bad_response", "empty") : "both_hold")));
    expect(status(x)).toBe("open");
    const calls: Asked[][] = [];
    await night(always(calls));
    expect(calls).toHaveLength(1);
    expect(status(x)).toBe("resolved");
  });

  it("and a refusal is remembered, while a call that failed is asked again: only what is missing", async () => {
    const [x, y] = await seed([twoDocuments(0), twoDocuments(1)]);
    const no = (p: Asked) => p.a.fact.includes("floor 0") || p.b.fact.includes("floor 0");
    const first: Asked[][] = [];
    await night(stub((p, call) => (no(p) ? "conflict" : call === 1 ? "both_hold" : new FlashCallError("auth", "refused")), first));
    expect(first.map((c) => c.length)).toEqual([2, 1]);
    const second: Asked[][] = [];
    await night(always(second));
    expect(second).toHaveLength(1);
    expect(second[0]).toHaveLength(1);
    expect([status(x), status(y)]).toEqual(["open", "resolved"]);
  });
});

describe("a failure while the items are closed", () => {
  it("is a note: what was settled before it stands, with its commit and the cost", async () => {
    const free = CLEAR.find((p) => !p.model)!;
    const [x, y, z] = await seed([twoDocuments(0), twoDocuments(1), { a: { title: "Quince office 9 overview", ...free.a }, b: { title: "Quince office 9 notes", ...free.b } }]);
    withStateDb(vaultDir(), (db) => db.exec(`CREATE TRIGGER stuck BEFORE UPDATE ON review_items WHEN NEW.id = '${y.id}' BEGIN SELECT RAISE(ABORT, 'disk full'); END`));
    const { run, summary } = await night(always());
    expect([x, y, z].map(status)).toEqual(["resolved", "open", "resolved"]);
    expect(summary.settled).toMatchObject({ checked: 3, settled: 2, open: 1, byReason: { [free.label!]: 1, "both-hold": 1 }, commits: [expect.any(String)] });
    expect(summary.settled.skipped).toBeUndefined();
    expect(summary.settled.costUsd).toBeGreaterThan(0);
    expect(run.usdEstimate).toBe(summary.settled.costUsd);
    expect(summary.notes.join(" ")).toMatch(/could not be checked: .*disk full/);
  });
});

describe("never sent to the model", () => {
  const stamp = { at: "2026-02-01T09:00:00.000Z", by: "owner" };
  const plain = twoDocuments();
  const invoice = (a: string, b: string): Pair => ({ a: side(`Globex got invoice ${a} for repairs in Varna.`, "Quince sales overview"), b: side(`Globex got invoice ${b} for paint in Burgas.`, "Quince sales notes") });
  const cases: Array<[string, Pair]> = [
    ["the same invoice number in both facts", invoice("INV-2026-000417", "INV-2026-000417")],
    ["the same invoice number with other spacing", invoice("INV-2026-000417", "INV 2026 000417")],
    ["the same invoice number with other dashes and no letters", invoice("INV-2026-000417", "2026–000417")],
    ["a short invoice number", invoice("no. 417", "№ 0000000417")],
    ["a number with a space for its dash", invoice("AB-417", "AB 417")],
    ["a number with a spaced dash", invoice("AB-417", "AB - 417")],
    ["a plain number with a spaced dash", invoice("123456", "123 - 456")],
    ["a plain number with a space", invoice("123456", "123 456")],
    ["a plain number with a long dash and more room", invoice("123456", "123  –  456")],
    ["a number that a currency follows", invoice("417 EUR, total 500,", "417 issued")],
    ["a two-digit number written three ways", invoice("SO12", "SO 12")],
    ["the number in one title and the other's source words", { a: { ...plain.a, title: "Invoice 417 overview" }, b: { ...plain.b, quote: `Order for floor 0, invoice No.417: ${plain.b.quote}` } }],
    ["a claim a person verified", { ...plain, a: { ...plain.a, claim: { status: "verified", verified: stamp } } }],
    ["a page a person verified", { ...plain, b: { ...plain.b, page: { verified: stamp } } }],
    ["a side without source words", { ...plain, b: { ...plain.b, quote: null } }],
    ["both sides without source words", { a: { ...plain.a, quote: null }, b: { ...plain.b, quote: null } }],
    ["two versions of one document, by their titles", { a: { ...plain.a, title: "Quince chair contract draft" }, b: { ...plain.b, title: "Quince chair contract signed" } }],
    ["two versions of one document, by their files", { a: { ...plain.a, source: "docs/chairs draft.docx" }, b: { ...plain.b, source: "docs/chairs final.pdf" } }],
    ["one sentence with two values", { a: side("The rent of the Peach office is 660 EUR.", "Peach overview"), b: side("The Peach office rent is 620 EUR.", "Peach notes") }],
    ["one sentence with two names", { a: side("The manager of the river depot is Dana Roe.", "River overview"), b: side("The manager of the river depot is Lee Poe.", "River notes") }],
  ];
  it.each(cases)("%s", async (_, pair) => {
    const [x] = await seed([pair]);
    const before = await files();
    const calls: Asked[][] = [];
    const { summary } = await night(always(calls));
    expect(calls).toEqual([]);
    expect(item(x)).toMatchObject({ status: "open", resolution: null });
    expect(summary.settled).toMatchObject({ checked: 1, settled: 0, open: 1 });
    expect(await files()).toEqual(before);
  });

  it("two facts on one page, a page or a claim that is gone, and one a person or the assistant answered", async () => {
    expect(sidesOf(plain)).not.toBeNull();
    const candidates = (["a", "b"] as const).map((s) => ({ text: plain[s].text, page: sidePath(0, s), claimId: sideClaim(0, s, plain[s]).id, evidence: [] }));
    expect(sidesOf(plain, { candidates: [candidates[0], { ...candidates[1], page: candidates[0].page }] })).toBeNull();
    expect(sidesOf(plain, { candidates: [candidates[0], { ...candidates[1], page: "concepts/gone.md" }] })).toBeNull();
    expect(sidesOf(plain, { candidates: [candidates[0], { ...candidates[1], text: "It said something else then.", claimId: undefined }] })).toBeNull();
    // The page says something else now than when the item was raised.
    expect(sidesOf(plain, { candidates: [candidates[0], { ...candidates[1], text: "The chairs were free." }] })).toBeNull();
    for (const by of ["owner", "assistant"]) expect(sidesOf(plain, { resolution: { action: "later", by } })).toBeNull();
    expect(sidesOf({ ...plain, a: { ...plain.a, claim: { status: "contested" } } })).toBeNull();
  });

  const day = (d: string) => ({ source: `docs/count ${d}.pdf` });
  const values: Array<[asked: boolean, a: string, b: string, a?: Partial<SetSide>, b?: Partial<SetSide>]> = [
    [false, "The lamp draws about 15 watts.", "The lamp draws just 20W."],
    [false, "The lamp costs 749 EUR one-time.", "The lamp is pitched as 399 EUR one-time."],
    [false, "The shop launched on 9 February 2026 and had 117 orders.", "The shop went live on 8 Feb 2026."],
    [false, "The refund rate is treated as 14%.", "The refund rate was 9.7%."],
    [false, "The rent is 660 EUR since 2024.", "The rent is 620 EUR since 1 May 2026."],
    [false, "Peach got the payment 660 EUR.", "Peach got the payment 620 EUR."],
    // One side alone says whose it is, or both say the same day.
    [false, "The dashboard shows 344 orders.", "The dashboard shows 182 orders.", day("2026-09-26")],
    [false, "The dashboard shows 344 orders.", "The dashboard shows 182 orders.", day("2026-09-26"), day("2026-09-26")],
    [false, "Invoice 417 is 300 EUR.", "The repair is 200 EUR."],
    // An amount behind the word names no document.
    [false, "Invoice 300 EUR for paint.", "Invoice 200 EUR for paint."],
    // A day the fact itself gives is its value.
    [false, "The shop opened on 9 February 2026.", "The shop opened on 8 February 2026.", { claim: { valid_from: "2026-02-09" } }, { claim: { valid_from: "2026-02-08" } }],
    [false, "The invite is https://x.example/a", "The current invite is x.example/b"],
    [false, "The invite is https://x.example/a", "The current invite is x.example/b", day("2026-04-03")],
    // Behind the host a link's case counts, on the host it does not.
    [false, "The menu is https://x.example/Lunch", "The current menu is x.example/lunch"],
    [true, "The menu is https://X.example/Lunch", "Guests order at www.x.example/Lunch/ by phone."],
    [false, "The invite of order 4411 is https://x.example/a", "The invite of order 4412 is x.example/b"],
    [false, "Director is Dana.", "Director is Lee."],
    [false, "The manager is Dana.", "The manager is Lee."],
    [true, "Invoice 417 is 300 EUR.", "Invoice 418 is 200 EUR."],
    [true, "Invoice 417 is 300 EUR.", "The dashboard shows 182 orders.", {}, day("2026-06-04")],
    [true, "The dashboard shows 344 orders.", "The dashboard shows 182 orders.", day("2026-09-26"), day("2026-06-04")],
    [true, "Invoice 417 is 300 EUR.", "The dashboard shows 182 orders.", day("2026-06-04"), day("2026-06-04")],
    [true, "The invite is https://x.example/a", "The current invite is x.example/b", day("2026-04-03"), day("2026-05-04")],
    [true, "The invite is https://x.example/a", "Guests join at www.x.example/a/ by phone."],
    [true, "Globex sells paint in Varna.", "The river depot opens early."],
    [true, "The river depot opens early.", "The river depot has a new roof made of green glass."],
  ];
  it("two different values, unless each side has a source day or a document of its own", () => {
    const wrong = values.filter(([asked, a, b, x, y]) => (sidesOf({ a: side(a, "Peach overview", a, x), b: side(b, "Peach notes", b, y) }) !== null) !== asked);
    expect(wrong).toEqual([]);
    expect(sidesOf({ a: side("The total is 660 EUR.", "Peach order 4411"), b: side("The total is 620 EUR.", "Peach order 4412") })).not.toBeNull();
  });

  it.each([
    ...values.filter(([asked]) => !asked).slice(0, 4),
    ...values.filter(([asked]) => asked).slice(0, 3),
    values.at(-1)!,
  ])("asked: %s, for \"%s\" and \"%s\"", async (asked, a, b, x, y) => {
    const [z] = await seed([{ a: side(a, "Peach overview", a, x), b: side(b, "Peach notes", b, y) }]);
    const calls: Asked[][] = [];
    await night(always(calls));
    expect(calls).toHaveLength(asked ? 2 : 0);
    expect(status(z)).toBe(asked ? "resolved" : "open");
  });
});

describe("one document's number, however it is written", () => {
  const shared: Array<[string, string]> = [
    ["AB-417", "AB 417"], ["AB-417 is 300 EUR", "AB - 417 is 200 EUR"], ["Invoice AB-417 is 100 EUR", "Invoice AB 417 is 200 EUR"], ["Invoice AB-417", "AB 417 paid"], ["ACME-0417 total 5 EUR", "Acme 0417 total 6 EUR"],
    ["Order SO12", "SO 12 shipped"], ["SO-12", "SO12"], ["RMA-88 closed", "RMA 88 open"], ["фактура № 417", "ф-ра 417"], ["invoice 417 EUR 300", "invoice 417"], ["invoice number is 12", "Invoice 12"], ["order 4/2026", "Order 04/2026"],
    ["invoice 417, VAT BG 123 456 789", "Invoice no. 417, VAT BG123456789"], ["VAT BG 123 456 789 000417", "ref. 000417"],
    ["Invoice 417 EUR, total 500", "Invoice 417 issued"], ["Invoice No. 417 EUR", "INV-417"], ["Invoice AB-417 EUR, total 500", "AB 417 paid"], ["AB 417 EUR", "AB-417"], ["№ 417 €", "Invoice 417"], ["#417 EUR", "Invoice 417"], ["waybill 417 BGN", "AWB 417"],
    ["Invoice 123 456 EUR", "Invoice 123456"], ["INV-2026-0417 EUR", "Invoice 0417"], ["Invoice 2026.000417 EUR", "Invoice 2026-000417"], ["payment no. 417 EUR", "payment 417"],
    // In doubt they are one: a count, a year's number, an airline's prefix.
    ["The order holds 120 boxes", "The receipt lists 120 boxes"], ["invoice 2026-0012", "invoice 2025-0012"], ["AWB 123-45678901", "AWB 123-45678902"],
    ["invoice 417", "Invoice No. 417"], ["invoice 417", "INV-417"], ["Invoice #417", "фактура № 0000000417"], ["Фактурата 1042", "invoice 1042"],
    ["order 12", "Order no 12"], ["orders 12 and 13", "order 13"], ["invoices 417, 418 and 419", "invoice 418"], ["поръчка 88", "Order 88"],
    ["INV-2026-0012", "INV 2026 0012"], ["INV-2026-0012", "INV_2026/0012"], ["INV‑2026‑0012", "INV – 2026 – 0012"], ["INV-2026-0012", "invoice 20260012"],
    ["INV-2026-05", "invoice INV 2026 05"], ["invoice 417/2026", "invoice 417"], ["invoice 000417", "INV-2026-000417"],
    ["waybill 123-4567 8901", "AWB 12345678901"], ["товарителница 5300 1234 5678", "waybill 530012345678"], ["1Z999AA10123456784", "parcel 1Z 999 AA1 0123 4567 84"],
    ["customs declaration 26BG001234567890R5", "MRN 26BG 0012 3456 7890 R5"], ["декларация 26BG001234567890R5", "declaration 26BG001234567890R5"],
    ["receipt 0042", "Касова бележка 42"], ["invoice 417 300 EUR", "invoice 417 to Globex"], ["Globex_invoice_417.pdf", "Invoice 417"], ["ref. 417 000 318", "paid 417000318"],
    ["VAT invoice-417", "Tax invoice 417"], ["faktura 1042", "invoice 1042"], ["The invoice number is 417", "invoice 417"], ["Номерът на фактурата е 417", "фактура с номер 417"], ["The number of the invoice is 417", "INV 417"],
  ];
  const apart: Array<[string, string]> = [
    ["invoice 417", "invoice 418"], ["INV-2026-0012", "INV-2026-0013"], ["AB-417", "AB-418"], ["AB 417", "AB - 418"], ["in May 2026 5 pcs", "in June 2026 5 pcs"], ["invoice 417 for 12 lamps", "invoice 418 for 12 lamps"],
    ["Acme OOD, VAT BG123456789, invoice 417", "Acme OOD, VAT BG123456789, invoice 418"], ["ЕИК 123456789, фактура 417", "EIK: 123456789, invoice 418"], ["VAT No. BG 123 456 789, order 7", "BG123456789, order 8"],
    ["invoice 417, VAT BG 123 456 789", "invoice 418, VAT BG 123 456 789"], ["invoice 417, EIK 123 456 789", "invoice 418, EIK 123 456 789"], ["invoice 417, VAT BG-123-456-789", "invoice 418 (BG123456789)"],
    ["invoice 417, IBAN BG80 BNBG 9661 1020 3456 78", "invoice 418, IBAN BG80BNBG96611020345678"], ["order 7, VAT FR 40 303 265 045", "order 8, VAT FR40303265045"],
    ["paid 12500.00 EUR", "sold for 12500.00 EUR"], ["payment 660 EUR", "payment of 660 EUR"], ["payment 660 EUR", "order 660"], ["Total 500 EUR", "Total 500 EUR"], ["it cost 123.500 EUR", "sold for 123.500 EUR"], ["Invoice 417 300 EUR", "Invoice 418 300 EUR"], ["The invoice is 300 EUR", "The order is 300 EUR"], ["Invoice 417: 300 EUR", "Invoice 418: 300 EUR"],
    ["signed on 2026-05-01", "sent on 01.05.2026"], ["Orders 2026", "Invoices 2026"], ["order 4 June 2026", "order 4 July 2026"],
  ];
  it("is one number whatever stands between its parts", () => {
    const spellings = ["", " ", "-", " - ", " – ", "  -  ", " -- ", "   ", "\u00a0", "\n", "/", " / ", ".", "_"];
    const numbers = [["123", "456"], ["AB", "417"], ["SO", "12"], ["INV", "2026", "0012"], ["2026", "05"], ["12", "34", "56"], ["1", "2", "3", "4", "5", "6", "7", "8", "9", "0"]];
    const wrong = numbers.flatMap((parts) => spellings.flatMap((x) => spellings.map((y) => [`invoice ${parts.join(x)}`, `${parts.join(y)} was paid`]))).filter(([a, b]) => !sharesDocumentNumber([a], [b]) || !sharesDocumentNumber([b], [a]));
    expect(wrong).toEqual([]);
  });

  it("is never the company's own, in any country's spelling", () => {
    const numbers = [
      ["VAT BG123456789", "VAT No. BG 123 456 789", "EIK 123-456-789"], ["VAT NL123456789B01", "VAT NL 1234.56.789.B01", "VAT: NL 123 456 789 B 01"], ["EIK 123456789 0001", "EIK 123 456 789 0001", "ЕИК 1234567890001"],
      ["VAT ESB12345678", "VAT ES B-12345678"], ["VAT ATU12345678", "VAT ATU 1234 5678"], ["VAT GB123456789001", "VAT GB 123 4567 89 001"], ["VAT IE1234567FA"], ["VAT FR40303265045", "VAT FR 40 303 265 045"],
    ];
    const wrong = numbers.flatMap((same) => same.flatMap((x) => same.map((y) => [`${x}, invoice 417`, `invoice 418 (${y})`]))).filter(([a, b]) => sharesDocumentNumber([a], [b]) || !sharesDocumentNumber([a], [b.replace("418", "417")]));
    expect(wrong).toEqual([]);
    // On one side alone the last digits may be the other side's invoice.
    expect(sharesDocumentNumber(["EIK 123456789 0012"], ["invoice 0012"])).toBe(true);
  });

  it("is one number for code, and a company's own number is none", () => {
    const both = (list: typeof shared) => list.flatMap(([a, b]) => [[a, b], [b, a]]);
    expect(both(shared).filter(([a, b]) => !sharesDocumentNumber([a], [b]))).toEqual([]);
    expect(both(apart).filter(([a, b]) => sharesDocumentNumber([a], [b]))).toEqual([]);
  });
});

describe("the owner opens it again", () => {
  const settled = async () => {
    const [x] = await seed([twoDocuments()]);
    await night(always());
    expect(status(x)).toBe("resolved");
    return x;
  };

  it("and no later night closes it, nor asks about it; it is for people then", async () => {
    const x = await settled();
    const { item: opened, commit } = await resolveReviewItem(x.id, readResolveAction({ action: "reopen" }), { by: "owner", now: NOW });
    expect(opened).toMatchObject({ status: "open", resolvedAt: null, resolution: { by: "owner" }, evidence: [{ kind: "settle-undone" }, { kind: "judge" }] });
    expect(commit).toBeNull();
    const before = await files();
    for (const day of [1, 2]) {
      const calls: Asked[][] = [];
      const { summary } = await night(always(calls), {}, { now: () => new Date(NOW.getTime() + day * 86_400_000) }, true);
      expect(calls).toEqual([]);
      expect(status(x)).toBe("open");
      expect(summary.settled).toMatchObject({ settled: 0, open: 1, costUsd: 0 });
      expect(summary.people).toEqual({ waiting: 1 });
    }
    expect(await files()).toEqual(before);
    expect(listReviewItems(vaultDir(), { status: "all" }).total).toBe(1);
    // A second tab: open already, and nothing changes. Then the owner settles it like any other.
    expect((await resolveReviewItem(x.id, { action: "reopen" }, { by: "owner" })).item).toEqual(item(x));
    expect((await resolveReviewItem(x.id, { action: "dismiss" }, { by: "owner" })).item.status).toBe("resolved");
  });

  it("only a person, and only an item the night closed for this reason", async () => {
    const x = await settled();
    await expect(resolveReviewItem(x.id, { action: "reopen" }, { by: "assistant", person: false })).rejects.toMatchObject({ code: "invalid", status: 403 });
    expect(status(x)).toBe("resolved");
    const other = addReviewItem(vaultDir(), { kind: "contradiction", candidates: [], pages: ["concepts/a.md"] }).item;
    for (const resolution of [{ action: "dismiss", by: "owner" }, { action: "dismiss", by: "auto", settled: "same-fact", commit: "0123456789ab" }] as const) {
      const y = addReviewItem(vaultDir(), { kind: "contradiction", candidates: [], pages: other.pages }).item;
      settleReviewItem(vaultDir(), y.id, "resolved", resolution);
      await expect(resolveReviewItem(y.id, { action: "reopen" }, { by: "owner" })).rejects.toMatchObject({ code: "invalid", status: 409 });
      expect(status(y)).toBe("resolved");
    }
  });
});

describe("limits", () => {
  const many = (count: number) => Array.from({ length: count }, (_, i) => twoDocuments(i));

  it("a few pairs a call, both ways round, and each call recorded", async () => {
    await seed(many(BOTH_HOLD_BATCH_PAIRS + 1));
    const calls: Asked[][] = [];
    const { run, summary } = await night(always(calls));
    expect(calls.map((c) => c.length)).toEqual([4, 4, 1, 1]);
    expect(summary.settled).toMatchObject({ settled: 5, open: 0 });
    expect(summary.settled.costUsd).toBeGreaterThan(0);
    expect(run.usdEstimate).toBe(summary.settled.costUsd);
    expect(readCostSummary(vaultDir(), DEFAULT_COST_RATES, { runId: run.id }).byOperation).toEqual([expect.objectContaining({ operation: "settle", calls: 4 })]);
  });

  it("the count is shared with the proofs, which go first; the rest waits for the next night", async () => {
    // The free one is the newest item of all, and still the first to settle.
    const free = CLEAR.find((p) => !p.model)!;
    const items = await seed([...many(3), { a: { title: "Quince office 9 overview", ...free.a }, b: { title: "Quince office 9 notes", ...free.b } }]);
    const { summary } = await night(always(), { maxItems: 2 });
    expect(items.map(status)).toEqual(["resolved", "open", "open", "resolved"]);
    expect(summary.settled).toMatchObject({ settled: 2, open: 2, byReason: { [free.label!]: 1, "both-hold": 1 } });
    const calls: Asked[][] = [];
    const next = await night(always(calls), { maxItems: 2 });
    expect(next.summary.settled).toMatchObject({ settled: 2, open: 0, byReason: { "both-hold": 2 } });
    // What was asked the night before is not paid for again.
    expect(calls.flat()).toHaveLength(2);
  });

  it("the cost limit holds, and so does being offline", async () => {
    const items = await seed(many(6));
    const calls: Asked[][] = [];
    expect((await night(always(calls), { capUsd: 0 })).summary.settled).toMatchObject({ settled: 0, open: 6, costUsd: 0 });
    expect((await night(always(calls), {}, { online: async () => false })).summary.settled).toMatchObject({ settled: 0, open: 6, costUsd: 0 });
    expect(calls).toEqual([]);
    // Room for the first few both ways, and for nothing after them.
    const rates = { models: { "deepseek-v4-flash": { input: 0, cachedInput: 0, output: 1 } } } as unknown as CostRates;
    const whole = always(calls);
    const dear: FlashClient = { ...whole, complete: async (r) => ({ ...(await whole.complete(r)), usage: { promptTokens: 0, completionTokens: r.maxTokens, cacheHitTokens: 0 } }) };
    const { summary } = await night(dear, { capUsd: 0.009 }, { rates });
    expect(summary.settled.costUsd).toBeLessThanOrEqual(0.009);
    expect(items.map(status)).toEqual(["resolved", "resolved", "resolved", "resolved", "open", "open"]);
  });

  it("asks nothing more once the allowance is spent on the proofs, and nothing with the step off", async () => {
    const asks = CLEAR.find((p) => p.model)!;
    await seed([twoDocuments(), { a: { title: "Quince office 9 overview", ...asks.a }, b: { title: "Quince office 9 notes", ...asks.b } }]);
    const calls: Asked[][] = [];
    const inner = always(calls);
    const spent: FlashClient = { ...inner, complete: async (r) => (r.user.startsWith(SETTLE_PAIRS_MARKER) ? Promise.reject(new FlashCallError("allowance", "spent", 429, null, { kind: "weekly", resetAt: null, message: "weekly allowance spent" })) : inner.complete(r)) };
    expect((await night(spent)).summary.settled).toMatchObject({ settled: 0, open: 2 });
    expect((await night(always(calls), { enabled: false })).summary.settled).toMatchObject({ settled: 0, skipped: "disabled" });
    expect(calls).toEqual([]);
  });
});
