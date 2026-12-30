/**
 * The settle step (auto-settle.ts) over a REAL git vault, inside whole nights:
 * a labelled made-up set, a person's word, the undo, both limits, and that a
 * settled pair stays settled. The model is a STUB that answers from the set,
 * wrong and "unsure" answers included: this measures the code's rules, not
 * what a real model answers.
 */
import fs from "fs";
import os from "os";
import path from "path";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { parseSettleResponse, readSaid, SETTLE_PAIRS_MARKER, SETTLE_VERDICTS, settleContext, settleProof } from "@/lib/prime-radiant/auto-settle";
import { contradictionKey, createHashEmbedder, JUDGE_BATCH_PAIRS } from "@/lib/prime-radiant/contradictions";
import type { CostRates } from "@/lib/prime-radiant/cost-rates";
import { FlashCallError, type FlashClient } from "@/lib/prime-radiant/flash-client";
import { git } from "@/lib/prime-radiant/git";
import { revertCommit } from "@/lib/prime-radiant/history";
import { readJudgeItems } from "@/lib/prime-radiant/judge";
import { runNightly, type NightlySummary } from "@/lib/prime-radiant/nightly";
import { vaultDir } from "@/lib/prime-radiant/paths";
import { addReviewItem, getReviewItem, listReviewItems, type ReviewItem } from "@/lib/prime-radiant/review-store";
import { readCostSummary } from "@/lib/prime-radiant/runs";
import type { Claim } from "@/lib/prime-radiant/schema";
import { defaultSettings, type SettleSettings } from "@/lib/prime-radiant/settings";
import { ensureVault, readVaultSnapshot, vaultOperation } from "@/lib/prime-radiant/vault";
import { pageText, vaultPage } from "../helpers/prime-radiant-fixtures";
import { CLEAR, LOOKALIKES, NOT_AGREED, OTHER_SUBJECTS, SAME_NOTATION, SEVERAL_THINGS, sideClaim, sidePath, UNCLEAR, type SetPair } from "../helpers/prime-radiant-settle-set";

vi.setConfig({ testTimeout: 60_000, hookTimeout: 30_000 });

const base = fs.mkdtempSync(path.join(os.tmpdir(), "prime-radiant-settle-"));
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

interface Ask {
  i: number;
  a: string;
  b: string;
}
const asksIn = (user: string): Ask[] | null => (user.startsWith(SETTLE_PAIRS_MARKER) ? (JSON.parse(user.slice(SETTLE_PAIRS_MARKER.length)) as Ask[]) : null);

/** Answers from the set; `asked` collects what it was asked. The judge calls any two pages that both name a price a contradiction. */
function stub(pairs: readonly SetPair[], asked: Ask[] = []): FlashClient {
  const usage = { promptTokens: 400, completionTokens: 60, cacheHitTokens: 0 };
  return {
    model: "deepseek-v4-flash",
    async complete(request) {
      const judged = readJudgeItems(request.user);
      if (judged) return { text: JSON.stringify(judged.map((p) => ({ i: p.i, verdict: "contradiction", why: "they differ" }))), model: this.model, usage };
      const asks = asksIn(request.user) ?? [];
      asked.push(...asks);
      const answers = asks.flatMap((x) => {
        const pair = pairs.find((p) => [p.a.text, p.b.text].includes(x.a) && [p.a.text, p.b.text].includes(x.b));
        return pair?.model && pair.model !== "silent" ? [{ i: x.i, verdict: pair.model }] : [];
      });
      return { text: JSON.stringify(answers), model: this.model, usage };
    },
  };
}

/** A page about one thing, unless the pair names its own: so what holds an unclear pair open is what its name says, not a page that names nothing. */
const pageTitle = (i: number, side: "a" | "b") => `Quince office ${i} ${side === "a" ? "overview" : "notes"}`;

async function seed(pairs: readonly SetPair[]): Promise<ReviewItem[]> {
  await ensureVault();
  await vaultOperation("seed: the set", async (tx) => {
    for (const [i, pair] of pairs.entries()) {
      for (const side of ["a", "b"] as const) {
        const x = pair[side];
        await tx.write(sidePath(i, side), pageText({ title: x.title ?? pageTitle(i, side), claims: [sideClaim(i, side, x)], ...x.page }, `A made-up page.\n`));
      }
    }
  });
  return pairs.map((pair, i) => raise(i, pair));
}

/** The item as the contradiction pass raises it. */
function raise(i: number, pair: SetPair): ReviewItem {
  const side = (s: "a" | "b") => ({ text: pair[s].text, page: sidePath(i, s), claimId: sideClaim(i, s, pair[s]).id, evidence: [{ kind: "claim", page: sidePath(i, s) }] });
  const [a, b] = [side("a"), side("b")];
  return addReviewItem(
    vaultDir(),
    { kind: "contradiction", pages: [a.page, b.page], candidates: [a, b], evidence: [{ kind: "judge", verdict: "contradiction", source: "flash" }], dedupeKey: contradictionKey(a, b), keepDismissed: true },
    "2026-05-01T00:00:00.000Z",
  ).item;
}

const SETTLE = defaultSettings().settle;

/** One whole night with nothing else to do: no folders, no structure, no summaries, no golden questions. */
async function night(client: FlashClient, settle: Partial<SettleSettings> = {}, extra: Record<string, unknown> = {}) {
  const d = defaultSettings();
  const run = await runNightly("manual", {
    client,
    embedder: createHashEmbedder(),
    online: async () => true,
    now: () => NOW,
    settings: {
      ...d,
      contradictions: { enabled: false },
      structure: { ...d.structure, enabled: false },
      summaries: { ...d.summaries, enabled: false },
      golden: { ...d.golden, enabled: false },
      settle: { ...SETTLE, ...settle },
      ...((extra.settings as object | undefined) ?? {}),
    },
    ...Object.fromEntries(Object.entries(extra).filter(([k]) => k !== "settings")),
  });
  return { run: run!, summary: run!.summary as unknown as NightlySummary };
}

const read = (rel: string) => fs.readFileSync(path.join(vaultDir(), rel), "utf-8");
async function claimOf(rel: string): Promise<Claim> {
  const page = (await readVaultSnapshot(vaultDir())).pages.find((p) => p.path === rel);
  if (!page?.parsed.ok) throw new Error(`no page ${rel}`);
  return page.parsed.frontmatter.claims[0];
}
/** On the terminal in every reporter: vitest's own capture hides a passing test's console. */
const print = (line: string) => fs.writeSync(1, `${line}\n`);
const status = (item: ReviewItem) => getReviewItem(vaultDir(), item.id)!.status;

describe("the labelled set", () => {
  it("settles the clear pairs for the right reason and nothing else, also when the model is wrong", async () => {
    const set = [...CLEAR, ...NOT_AGREED, ...UNCLEAR];
    expect(set.length).toBeGreaterThanOrEqual(24);
    const items = await seed(set);
    const asked: Ask[] = [];
    const { run, summary } = await night(stub(set, asked));
    expect(run.status).toBe("nothing");

    const claims = new Map((await readVaultSnapshot(vaultDir())).pages.flatMap((p) => (p.parsed.ok ? [[p.path, p.parsed.frontmatter.claims[0]] as const] : [])));
    const rows = set.map((pair, i) => {
      const item = getReviewItem(vaultDir(), items[i].id)!;
      const settled = item.status === "resolved" ? (item.resolution?.settled ?? `closed by an older rule (${item.resolution?.note})`) : null;
      const changed = [];
      for (const side of ["a", "b"] as const) {
        const c = claims.get(sidePath(i, side))!;
        if (c.historical || c.status === "contested") changed.push(side);
      }
      return { pair, settled, changed: changed.join("") };
    });
    const right = rows.filter((r) => r.settled !== null && r.settled === r.pair.label && r.changed === (r.pair.changes ?? ""));
    const wrong = rows.filter((r) => r.settled !== null && !right.includes(r));
    const open = rows.filter((r) => r.settled === null);
    print(
      `labelled set (${set.length} made-up pairs, a stubbed model): settled right ${right.length}, settled wrong ${wrong.length}, left open ${open.length}` +
        ` (${UNCLEAR.length} unclear, ${NOT_AGREED.length} the model did not agree on)`,
    );
    expect(wrong.map((r) => `${r.pair.name}: ${r.settled}, changed "${r.changed}"`)).toEqual([]);
    expect(open.map((r) => r.pair.name)).toEqual([...NOT_AGREED, ...UNCLEAR].map((p) => p.name));
    expect(right).toHaveLength(CLEAR.length);
    expect(summary.settled).toMatchObject({ checked: set.length, settled: CLEAR.length, open: NOT_AGREED.length + UNCLEAR.length, byReason: { "same-fact": 6, "older-value": 10, "same-document": 6, "own-source": 6 } });
    expect(summary.settled.skipped).toBeUndefined();
    // The model was only asked about pairs the code had proof for.
    expect(asked).toHaveLength(6 + 6 + NOT_AGREED.length);
  });

  it("has no proof for an unclear pair, so no answer of a model could settle it", async () => {
    const items = await seed(UNCLEAR);
    const ctx = settleContext(await readVaultSnapshot(vaultDir()), NOW);
    expect(UNCLEAR.filter((_, i) => settleProof(items[i], ctx) !== null).map((p) => p.name)).toEqual([]);
    for (const verdict of SETTLE_VERDICTS) {
      const { summary } = await night(stub(UNCLEAR.map((p) => ({ ...p, model: verdict }))));
      expect(summary.settled).toMatchObject({ settled: 0, open: UNCLEAR.length, costUsd: 0, commits: [] });
    }
  });
});

describe("a person's word", () => {
  const pairs = UNCLEAR.filter((p) => p.name.startsWith("a person verified"));

  // Also when the two pages are one document's versions, their dates differ, or they are about two invoices.
  it.each([["on", true], ["off", false]])("leaves a verified claim and a verified page byte for byte as they were, and the items open, with the settle step %s", async (_, enabled) => {
    expect(pairs).toHaveLength(6);
    const items = await seed(pairs);
    const before = pairs.map((_, i) => [read(sidePath(i, "a")), read(sidePath(i, "b"))]);
    const { summary } = await night(stub(pairs), { enabled });
    expect(pairs.map((_, i) => [read(sidePath(i, "a")), read(sidePath(i, "b"))])).toEqual(before);
    expect(items.map((x) => [status(x), getReviewItem(vaultDir(), x.id)!.resolution])).toEqual(pairs.map(() => ["open", null]));
    expect(summary.settled).toMatchObject({ settled: 0, commits: [], ...(enabled ? { checked: pairs.length, open: pairs.length } : { skipped: "disabled" }) });
  });

  it("never writes a page with a person's word on another of its facts either", async () => {
    const pair = CLEAR.find((p) => p.name === "amount misread")!;
    const [item] = await seed([pair]);
    const rel = sidePath(0, "a");
    await vaultOperation("seed: a verified fact beside it", async (tx) => {
      const page = (await tx.read(rel))!;
      if (!page.parsed.ok) throw new Error("page");
      const fm = page.parsed.frontmatter;
      const verified = { ...fm.claims[0], id: "acme-sales/set-0-a/other", text: "The studio has two rooms.", status: "verified" as const, verified: { at: "2026-02-01T09:00:00.000Z", by: "owner" } };
      await tx.writePage(rel, { ...fm, claims: [...fm.claims, verified] }, page.parsed.body);
    });
    const before = read(rel);
    await night(stub([pair]));
    expect(read(rel)).toBe(before);
    expect(status(item)).toBe("open");
  });

  it("leaves an item a person put off and reopened alone", async () => {
    const pair = CLEAR[0];
    const [item] = await seed([pair]);
    const ctx = settleContext(await readVaultSnapshot(vaultDir()), NOW);
    expect(settleProof(item, ctx)).toMatchObject({ reason: "same-fact" });
    expect(settleProof({ ...item, resolution: { action: "later", by: "owner" } }, ctx)).toBeNull();
  });
});

describe("marks and the undo", () => {
  const pairs = ["rent, reworded", "as of two days", "draft and final", "amount misread"].map((name) => CLEAR.find((p) => p.name === name)!);
  const files = () => pairs.flatMap((_, i) => [read(sidePath(i, "a")), read(sidePath(i, "b"))]);

  it("marks the claims as the system's, in one commit, and changes no text, id or stamp", async () => {
    const items = await seed(pairs);
    const { summary } = await night(stub(pairs));
    expect(summary.settled).toMatchObject({ settled: 4, open: 0 });
    expect(summary.settled.commits).toHaveLength(1);
    const [subject] = (await git(vaultDir(), ["log", "-1", "--format=%s"])).stdout.trim().split("\n");
    expect(subject).toBe("settle: 4 contradictions with the answer in the sources");
    const mark = (why: string) => ({ at: NOW.toISOString(), by: "system", why });
    const claims = await Promise.all(pairs.flatMap((_, i) => [claimOf(sidePath(i, "a")), claimOf(sidePath(i, "b"))]));
    expect(claims.map((c) => c.checked)).toEqual([mark("same-fact"), mark("same-fact"), undefined, mark("older-value"), mark("same-document"), mark("same-document"), mark("own-source"), undefined]);
    expect(claims.map((c) => [c.historical, c.status])).toEqual([
      [undefined, "supported"], [undefined, "supported"], [undefined, "supported"], [true, "supported"], [undefined, "supported"], [undefined, "supported"], [undefined, "contested"], [undefined, "supported"],
    ]);
    expect(claims.map((c) => c.text)).toEqual(pairs.flatMap((p) => [p.a.text, p.b.text]));
    for (const c of claims) expect(c.verified).toBeUndefined();
    for (const p of (await readVaultSnapshot(vaultDir())).pages) if (p.parsed.ok) expect(p.parsed.frontmatter).toMatchObject({ verified: null, checked_by: "flash", retiredClaimIds: [] });
    expect(items.map((x) => getReviewItem(vaultDir(), x.id)!.resolution)).toEqual(
      ["same-fact", "older-value", "same-document", "own-source"].map((settled) => expect.objectContaining({ action: "dismiss", by: "auto", settled, commit: summary.settled.commits[0] })),
    );
  });

  it("goes back with one undo: the pages as they were, the items open, and never settled by the system again", async () => {
    const items = await seed(pairs);
    const before = files();
    const { summary } = await night(stub(pairs));
    expect(files()).not.toEqual(before);
    const undone = await revertCommit({ sha: summary.settled.commits[0] }, vaultDir());
    expect(undone.reopened).toBe(4);
    expect(files()).toEqual(before);
    expect(items.map(status)).toEqual(["open", "open", "open", "open"]);

    const next = await night(stub(pairs));
    expect(next.summary.settled).toMatchObject({ checked: 4, settled: 0, open: 4, commits: [], costUsd: 0 });
    expect(files()).toEqual(before);
    expect(items.map(status)).toEqual(["open", "open", "open", "open"]);
  });

  it("an undo of one page opens the items with a side on it alone", async () => {
    const items = await seed(pairs);
    const { summary } = await night(stub(pairs));
    const undone = await revertCommit({ sha: summary.settled.commits[0], path: sidePath(1, "b") }, vaultDir());
    expect(undone).toMatchObject({ changed: [sidePath(1, "b")], reopened: 1 });
    expect(items.map(status)).toEqual(["resolved", "open", "resolved", "resolved"]);
  });

  it("three wordings of one fact are three items and all settle; a later pair of marked claims still gets a commit of its own", async () => {
    const third = { ...pairs[0].b, text: "The rent for the north office is 300 EUR per month.", quote: "rent for the north office 300 EUR per month", title: "Quince office 0 summary" };
    const trio: SetPair[] = [pairs[0], { ...pairs[0], name: "third", a: third, b: { ...third, text: "The north office rent: 300 EUR monthly.", quote: "north office rent 300 EUR monthly", title: "Quince office 0 details" } }];
    await seed(trio);
    const first = await night(stub(trio));
    expect(first.summary.settled).toMatchObject({ settled: 2, open: 0 });
    // A pair across the two: both claims carry a mark from the first night.
    const side = (i: number, s: "a" | "b") => ({ text: trio[i][s].text, page: sidePath(i, s), claimId: sideClaim(i, s, trio[i][s]).id, evidence: [] });
    const { item } = addReviewItem(vaultDir(), { kind: "contradiction", candidates: [side(0, "a"), side(1, "a")], dedupeKey: "across" });
    const second = await night(stub([{ name: "across", label: null, model: "same", a: trio[0].a, b: trio[1].a }]), {}, { now: () => new Date(NOW.getTime() + 86_400_000) });
    expect(second.summary.settled).toMatchObject({ settled: 1, open: 0 });
    expect(getReviewItem(vaultDir(), item.id)!.resolution).toMatchObject({ settled: "same-fact", commit: second.summary.settled.commits[0] });
  });
});

describe("the night around it", () => {
  const ask = CLEAR.filter((p) => p.label === "same-fact" || p.label === "own-source");
  const free = CLEAR.filter((p) => p.label === "older-value" || p.label === "same-document");

  it("a settled pair is not raised again, though the judge still calls it a contradiction", async () => {
    // Kept apart from each other's words, so each claim's neighbour is its own pair's.
    const pairs = ["rent, reworded", "amount misread", "since two years"].map((name) => CLEAR.find((p) => p.name === name)!);
    await seed(pairs);
    const judge = stub(pairs);
    const first = await night(judge, {}, { settings: { contradictions: { enabled: true } } });
    expect(first.summary.contradictions.findings).toBeGreaterThan(0);
    expect(first.summary.settled).toMatchObject({ settled: 3 });
    const all = () => listReviewItems(vaultDir(), { status: "all" }).total;
    const [total, open] = [all(), listReviewItems(vaultDir()).total];
    // The settled pages changed, so the next night compares them again.
    const second = await night(judge, {}, { settings: { contradictions: { enabled: true } } });
    expect(second.summary.contradictions.claims).toBeGreaterThan(0);
    expect(second.summary.settled).toMatchObject({ settled: 0 });
    expect([all(), listReviewItems(vaultDir()).total]).toEqual([total, open]);
  });

  it("closes a pair about two different invoices as before, with nothing settled", async () => {
    const pair = UNCLEAR.find((p) => p.name === "a person verified one of two invoices")!;
    const [item] = await seed([{ ...pair, a: { ...pair.a, claim: undefined } }]);
    const { summary } = await night(stub([]));
    expect(getReviewItem(vaultDir(), item.id)).toMatchObject({ status: "resolved", resolution: { by: "auto", action: "dismiss" } });
    expect(summary.settled).toMatchObject({ checked: 0, settled: 0, commits: [] });
  });

  it("the count limit holds, and the rest waits for the next night", async () => {
    await seed(CLEAR);
    const { summary } = await night(stub(CLEAR), { maxItems: 4 });
    expect(summary.settled).toMatchObject({ checked: CLEAR.length, settled: 4, open: CLEAR.length - 4 });
    expect(summary.notes.join(" ")).toMatch(/wait for the next one/);
    const next = await night(stub(CLEAR), { maxItems: 4 });
    expect(next.summary.settled).toMatchObject({ checked: CLEAR.length - 4, settled: 4 });
    const none = await night(stub(CLEAR), { maxItems: 0 });
    expect(none.summary.settled).toMatchObject({ settled: 0, commits: [] });
  });

  it("the cost limit holds: what needs no model still settles, the rest waits, and each call is recorded", async () => {
    await seed(CLEAR);
    const zero = await night(stub(CLEAR), { capUsd: 0 });
    expect(zero.summary.settled).toMatchObject({ settled: free.length, open: ask.length, costUsd: 0 });
    // Room for one call and no second: every call costs its whole output here.
    const rates = { models: { "deepseek-v4-flash": { input: 0, cachedInput: 0, output: 1 } } } as unknown as CostRates;
    const dear: FlashClient = { ...stub(CLEAR), complete: async (r) => ({ ...(await stub(CLEAR).complete(r)), usage: { promptTokens: 0, completionTokens: r.maxTokens, cacheHitTokens: 0 } }) };
    const one = await night(dear, { capUsd: 0.004 }, { rates });
    expect(one.summary.settled).toMatchObject({ settled: JUDGE_BATCH_PAIRS, open: ask.length - JUDGE_BATCH_PAIRS });
    expect(one.summary.settled.costUsd).toBeGreaterThan(0);
    expect(one.summary.settled.costUsd).toBeLessThanOrEqual(0.004);
    expect(one.run.usdEstimate).toBe(one.summary.settled.costUsd);
    expect(readCostSummary(vaultDir(), rates, { runId: one.run.id }).byOperation).toEqual([expect.objectContaining({ operation: "settle", calls: 1 })]);
    const rest = await night(stub(CLEAR));
    expect(rest.summary.settled).toMatchObject({ settled: ask.length - JUDGE_BATCH_PAIRS, open: 0 });
  });

  it("asks an unchanged pair once: an 'unsure' is not paid for again", async () => {
    await seed([NOT_AGREED[0]]);
    const asked: Ask[] = [];
    await night(stub(NOT_AGREED, asked));
    await night(stub(NOT_AGREED, asked));
    expect(asked).toHaveLength(1);
  });

  it("offline settles only what needs no model; a failed call and a spent allowance leave the rest open", async () => {
    await seed(CLEAR);
    const offline = await night(stub(CLEAR), {}, { online: async () => false });
    expect(offline.summary.settled).toMatchObject({ settled: free.length, open: ask.length, costUsd: 0 });
    const broken: FlashClient = { model: "deepseek-v4-flash", complete: async () => Promise.reject(new FlashCallError("auth", "refused")) };
    const failed = await night(broken);
    expect(failed.run.status).toBe("nothing");
    expect(failed.summary.settled).toMatchObject({ settled: 0, open: ask.length, costUsd: 0 });
    expect(failed.summary.notes.join(" ")).toMatch(/The check of the contradictions stopped/);
    const spent: FlashClient = { model: "deepseek-v4-flash", complete: async () => Promise.reject(new FlashCallError("allowance", "spent", 429, null, { kind: "weekly", resetAt: null, message: "weekly allowance spent" })) };
    const stopped = await night(spent);
    expect(stopped.summary.allowance).toMatchObject({ steps: ["settle"] });
    expect(stopped.summary.settled).toMatchObject({ settled: 0, open: ask.length });
  });

  it("runs after a night that merged; never after one that was held or stopped, nor when it is off", async () => {
    const pairs = [CLEAR[0]];
    const withSummaries = { settings: { summaries: { ...defaultSettings().summaries, maxPages: 0 } } };
    const [item] = await seed(pairs);
    expect((await night(stub(pairs), { enabled: false })).summary.settled).toMatchObject({ settled: 0, skipped: "disabled" });

    // Main has an edit nobody committed: the night's branch cannot merge.
    const kept = read(sidePath(0, "a"));
    fs.appendFileSync(path.join(vaultDir(), sidePath(0, "a")), "\nA line by hand.\n");
    const held = await night(stub(pairs), {}, withSummaries);
    expect(held.run.status).toBe("held");
    expect(held.summary.settled.skipped).toBe("not_run");
    expect(status(item)).toBe("open");
    fs.writeFileSync(path.join(vaultDir(), sidePath(0, "a")), kept);

    const merged = await night(stub(pairs), {}, withSummaries);
    expect(merged.run.status).toBe("merged");
    expect(merged.summary.settled).toMatchObject({ settled: 1, open: 0 });
  });

  it("does not run after a night that failed", async () => {
    const [item] = await seed([CLEAR[0]]);
    await git(vaultDir(), ["branch", "-m", "main", "elsewhere"]);
    const { run, summary } = await night(stub([CLEAR[0]]));
    expect(run.status).toBe("failed");
    expect(summary.settled).toMatchObject({ settled: 0, skipped: "not_run" });
    expect(status(item)).toBe("open");
  });
});

describe("the proof", () => {
  it("falls with any one word, figure or negation of either claim changed", async () => {
    const pairs = CLEAR.filter((p) => p.label !== "same-document");
    const items = await seed(pairs);
    const snapshot = await readVaultSnapshot(vaultDir());
    const ctx = settleContext(snapshot, NOW);
    expect(pairs.filter((_, i) => settleProof(items[i], ctx) === null)).toEqual([]);
    let tried = 0;
    const survived: string[] = [];
    for (const [i, pair] of pairs.entries()) {
      const said = readSaid(pair.a.text);
      for (const word of new Set(said.words)) {
        // The word swapped for another in the claim AND in its quote: another fact, however alike.
        const swap = (t: string) => t.replace(new RegExp(`(?<!\\p{L})${word}\\p{L}{0,3}(?!\\p{L})`, "giu"), "zebra");
        if (swap(pair.a.text) === pair.a.text) continue;
        tried += 1;
        const a = { ...pair.a, text: swap(pair.a.text), quote: swap(pair.a.quote!) };
        const text = pageText({ title: pair.a.title ?? pageTitle(i, "a"), claims: [sideClaim(i, "a", a)] }, "A made-up page.\n");
        const pages = snapshot.pages.map((p) => (p.path === sidePath(i, "a") ? vaultPage(p.path, text) : p));
        const item = { ...items[i], candidates: items[i].candidates.map((c, k) => (k === 0 ? { ...c, text: a.text } : c)) };
        if (settleProof(item, settleContext({ pages }, NOW))) survived.push(`${a.text} / ${pair.b.text}`);
      }
    }
    expect(tried).toBeGreaterThan(40);
    expect(survived).toEqual([]);
  });

  /** The proof for two texts, their own quotes unless given, on two pages or on a page and its copy. */
  const proofOf = (a: string, b: string, titles: readonly [string, string], quotes: readonly [string, string] = [a, b]) => {
    const page = (s: "a" | "b", text: string, title: string) => vaultPage(sidePath(0, s), pageText({ title, claims: [sideClaim(0, s, { text, quote: quotes[s === "a" ? 0 : 1] })] }, "A made-up page.\n"));
    const candidates = ([["a", a], ["b", b]] as const).map(([s, text]) => ({ text, page: sidePath(0, s), claimId: `acme-sales/set-0-${s}/fact`, evidence: [] }));
    const pages = [page("a", a, titles[0]), page("b", b, titles[1])];
    return settleProof({ kind: "contradiction", candidates, createdAt: "2026-05-01T00:00:00.000Z", evidence: [], resolution: null }, settleContext({ pages }, NOW));
  };
  /** The same said of one office by name, so that nothing but the difference holds the pair open. */
  const ofNorth = (text: string) => text.replace(/(^|, )(?:The|the) /, "$1The north office ").replace(/, The /, ", the ");
  const TWO_PAGES = ["Quince office overview", "Quince office notes"] as const;
  const TWO_COPIES = ["Blue widget data sheet", "Blue widget data sheet copy"] as const;

  it.each([["two pages", TWO_PAGES], ["a page and its copy", TWO_COPIES]] as const)("never takes one sign, limit, figure or small word for another, on %s", (_, titles) => {
    const pairs = LOOKALIKES.flatMap(([a, b]) => [[a, b], [ofNorth(a), ofNorth(b)]]);
    expect(pairs.filter(([a, b]) => proofOf(a, b, titles) !== null || proofOf(b, a, titles) !== null)).toEqual([]);
  });

  it("never takes the number of an apartment, a warehouse or an age for a value that changed", () => {
    const pairs = OTHER_SUBJECTS.flatMap(([a, b]) => [[a, b], [ofNorth(a), ofNorth(b)]]);
    expect(pairs.filter(([a, b]) => proofOf(a, b, TWO_PAGES) !== null || proofOf(b, a, TWO_PAGES) !== null)).toEqual([]);
  });

  it("finds the same wherever in the sentence that number stands, and still settles the value of the one thing", () => {
    const named = ["apartment #", "warehouse #", "room 10#", "gate B1#", "contract 2024-1#", "customers over 6#", "children under 1# years", "orders over #00 EUR", "groups of #0 people", "the 201# van", "зала #"];
    const places = ["The N for ID is V", "The N is V for ID", "The N of ID is V", "N, ID: V", "N (ID): V", "N: V for ID", "N: ID, V", "ID N: V", "For ID the N is V", "The N is V (ID)", "The N is ID", "N ID V"];
    const text = (place: string, noun: string, value: string, id: string, since: string) => `${place.replace("N", noun).replace("V", value).replace("ID", id)}${since}.`;
    const wrong: string[] = [];
    let same = 0;
    for (const place of places) {
      for (const id of named) {
        for (const [noun, value] of [["rent", "500 EUR"], ["discount", "10%"], ["warranty", "24 months"]]) {
          const [one, two] = [id.replace("#", "2"), id.replace("#", "5")];
          const dated = [text(place, noun, value, one, " since 2023"), text(place, noun, value, two, " since 2025")] as const;
          const plain = [text(place, noun, value, one, ""), text(place, noun, value, two, "")] as const;
          if (proofOf(...dated, TWO_PAGES) || proofOf(...plain, ["Globex service agreement draft", "Globex service agreement final"])) wrong.push(dated.join(" / "));
          if (noun === "rent" && proofOf(dated[0], text(place, noun, "600 EUR", one, " since 2025"), TWO_PAGES)?.reason === "older-value") same += 1;
        }
      }
    }
    expect(wrong).toEqual([]);
    // Not "customers over 62": a word for many people says which only with more than an age.
    expect(same).toBeGreaterThan(20);
  });

  /** Two dated values, one value twice, and one that its own source contradicts. */
  const about = (subject: string, title: string) => {
    const [one, two] = [`The ${subject} is 300 EUR`, `The ${subject} is 350 EUR`];
    return [
      proofOf(`${one} since 2023.`, `${two} since 2025.`, [title, title]),
      proofOf(`${one}.`, `The ${subject} is EUR 300.`, [title, `${title} overview`]),
      proofOf(`${one}.`, `${two}.`, [title, title], [two, two]),
      proofOf(`${one}.`, `${two}.`, [`${title} draft`, `${title} final`]),
      proofOf(`${one}.`, `The ${subject} is 300.00 EUR.`, [title, `${title} copy`]),
      proofOf(`${one}.`, `The ${subject} is 300.00 EUR.`, [title, title]),
    ].map((p) => p?.reason ?? null);
  };

  it("never takes a word that several things share for the name of one of them", () => {
    const subjects = ["office rent", "office cleaning fee", "rent", "parking fee", "scanner price", "rent of the office"];
    const versions = [3, 4];
    const wrong = SEVERAL_THINGS.flatMap((title) => subjects.flatMap((subject) => about(subject, title).flatMap((reason, i) => (reason === null || versions.includes(i) ? [] : [`${title}: ${subject}, ${reason}`]))));
    expect(wrong.join("\n")).toBe("");
    // A draft and a copy of such a document say no more than it does.
    const listed = SEVERAL_THINGS.filter((title) => /office.*office|offices/i.test(title) && !/overview/.test(title));
    expect(listed.length).toBeGreaterThan(20);
    expect(listed.flatMap((title) => ["office rent", "rent"].filter((subject) => about(subject, title).some((r) => r !== null)).map((subject) => `${title}: ${subject}`)).join("\n")).toBe("");
  });

  it("still settles a claim that says which one, by a name, a number, a direction or a colour", () => {
    const all = ["older-value", "same-fact", "own-source"];
    const cases: Array<[subject: string, title: string]> = [
      ["north office rent", "North office and South office"], ["north office rent", "North and South office"], ["rent of office 1", "Office 1 and office 2"], ["north office rent", "Globex offices"], ["red scanner price", "Red scanner and blue scanner"],
      ["north office rent", "Globex"], ["rent of flat 2", "Flat 2"], ["rent of flat B", "Vandelay"], ["rent of the Linden office", "Linden office"], ["Linden office cleaning fee", "Vandelay"], ["Hooli shipping fee", "Hooli"],
    ];
    expect(cases.flatMap(([subject, title]) => all.flatMap((reason, i) => (about(subject, title)[i] === reason ? [] : [`${title}: ${subject}, no ${reason}`]))).join("\n")).toBe("");
  });

  it("leaves every fact open that has its subject from the page's title alone, or from a word for a kind of thing", () => {
    const cases: Array<[subject: string, title: string]> = [
      ...["Quince office", "Flat 2", "Front office", "Head office", "Board room", "Ground floor", "Office of Globex", "Q&P office", "Office, Quince"].map((title): [string, string] => ["rent", title]),
      ...["office rent", "scanner price", "sales office rent", "board room rent", "Head Office rent", "Parking Space rent", "Globex rent", "Globex lease", "Globex contract price", "north office scanner price", "north rent", "scanner price of the north office", "rent of a north office", "north offices rent", "North South office rent"].map((subject): [string, string] => [subject, "Globex"]),
    ];
    expect(cases.flatMap(([subject, title]) => about(subject, title).slice(0, 3).flatMap((reason) => (reason === null ? [] : [`${title}: ${subject}, ${reason}`]))).join("\n")).toBe("");
  });

  it("still reads one statement in two notations as the same", () => {
    expect(SAME_NOTATION.filter(([a, b]) => proofOf(a, b, TWO_PAGES)?.reason !== "same-fact" || proofOf(a, b, TWO_COPIES)?.reason !== "same-document")).toEqual([]);
  });

  it("reads one verdict a pair from a closed list; a pair answered twice differently has none", () => {
    expect([...parseSettleResponse('```json\n[{"i":0,"verdict":"same"},{"i":1,"verdict":"SURE"},{"i":2,"verdict":"unsure"},{"i":2,"verdict":"same"},{"i":9,"verdict":"same"}]\n```', 3)]).toEqual([[0, "same"]]);
    expect(parseSettleResponse("they are the same", 2).size).toBe(0);
  });

  it("reads values with their units, and a period apart from what holds in it", () => {
    expect(readSaid("The rent is EUR 1,200.50 for 30 days from 1 May 2026.").values).toEqual([{ unit: "eur", value: "1200.5" }, { unit: "days", value: "30" }, { unit: "day", value: "2026-05-01" }]);
    expect(readSaid("The rent is 2 million EUR since 2024.", { from: "2024-01-01", until: null, source: "text" }).values).toEqual([{ unit: "eur", value: "2000000" }]);
    expect(readSaid("The rent of the north office is 300 EUR.").turned).toEqual(readSaid("The north office's rent is 300 EUR.").turned);
    expect(readSaid("The client of the supplier is Globex.").turned).toBeNull();
  });
});
