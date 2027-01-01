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
import { parseSettleResponse, SETTLE_PAIRS_MARKER, SETTLE_VERDICTS, settleContext, settleProof } from "@/lib/prime-radiant/auto-settle";
import { readSaid } from "@/lib/prime-radiant/said";
import { contradictionKey, createHashEmbedder, JUDGE_BATCH_PAIRS } from "@/lib/prime-radiant/contradictions";
import type { CostRates } from "@/lib/prime-radiant/cost-rates";
import { FlashCallError, type FlashClient } from "@/lib/prime-radiant/flash-client";
import { git } from "@/lib/prime-radiant/git";
import { reopenUndone, revertCommit } from "@/lib/prime-radiant/history";
import { readJudgeItems } from "@/lib/prime-radiant/judge";
import { runNightly, type NightlySummary } from "@/lib/prime-radiant/nightly";
import { vaultDir } from "@/lib/prime-radiant/paths";
import { addReviewItem, getReviewItem, listReviewItems, type ReviewItem } from "@/lib/prime-radiant/review-store";
import { readCostSummary } from "@/lib/prime-radiant/runs";
import type { Claim } from "@/lib/prime-radiant/schema";
import { defaultSettings, type SettleSettings } from "@/lib/prime-radiant/settings";
import { withStateDb } from "@/lib/prime-radiant/state-db";
import { ensureVault, readVaultSnapshot, vaultOperation } from "@/lib/prime-radiant/vault";
import { pageText, vaultPage } from "../helpers/prime-radiant-fixtures";
import { CLEAR, LEFT_OPEN, LOOKALIKES, NEAR_NOTATION, NOT_AGREED, OTHER_SUBJECTS, SAME_NOTATION, SEVERAL_THINGS, sideClaim, sidePath, UNCLEAR, type SetPair, type SetSide } from "../helpers/prime-radiant-settle-set";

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
      const asks = asksIn(request.user);
      // Whether both facts hold is prime-radiant-both-hold.test.ts's question: no answer to it here, and no cost.
      if (!asks) return { text: "[]", model: this.model, usage: { promptTokens: 0, completionTokens: 0, cacheHitTokens: 0 } };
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
const OPEN = [...LEFT_OPEN, ...UNCLEAR];
/** The clear pairs the model is asked about, and those the code settles alone. */
const ASK = CLEAR.filter((p) => p.model);
const FREE = CLEAR.filter((p) => !p.model);
const pairOf = (name: string) => {
  const found = CLEAR.find((p) => p.name === name);
  if (!found) throw new Error(`no clear pair "${name}"`);
  return found;
};
const status = (item: ReviewItem) => getReviewItem(vaultDir(), item.id)!.status;

describe("the labelled set", () => {
  it("settles the clear pairs for the right reason and nothing else, also when the model is wrong", async () => {
    const set = [...CLEAR, ...NOT_AGREED, ...OPEN];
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
        ` (${UNCLEAR.length} unclear, ${LEFT_OPEN.length} the strict rules leave, ${NOT_AGREED.length} the model did not agree on)`,
    );
    expect(wrong.map((r) => `${r.pair.name}: ${r.settled}, changed "${r.changed}"`)).toEqual([]);
    expect(open.map((r) => r.pair.name)).toEqual([...NOT_AGREED, ...OPEN].map((p) => p.name));
    expect(right).toHaveLength(CLEAR.length);
    expect(summary.settled).toMatchObject({ checked: set.length, settled: CLEAR.length, open: NOT_AGREED.length + OPEN.length, byReason: { "same-fact": 6, "older-value": 4, "same-document": 4, "own-source": 3 } });
    expect(summary.settled.skipped).toBeUndefined();
    // The model was only asked about pairs the code had proof for.
    expect(asked).toHaveLength(ASK.length + NOT_AGREED.length);
  });

  it("has no proof for an open pair, so no answer of a model could settle it", async () => {
    const items = await seed(OPEN);
    const ctx = settleContext(await readVaultSnapshot(vaultDir()), NOW);
    expect(OPEN.filter((_, i) => settleProof(items[i], ctx) !== null).map((p) => p.name)).toEqual([]);
    for (const verdict of SETTLE_VERDICTS) {
      const { summary } = await night(stub(OPEN.map((p) => ({ ...p, model: verdict }))));
      expect(summary.settled).toMatchObject({ settled: 0, open: OPEN.length, costUsd: 0, commits: [] });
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
    const pair = pairOf("a deposit misread");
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
  const pairs = ["rent, reworded", "a fee as of two days", "a price list and its draft, one price", "a deposit misread"].map(pairOf);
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

  /** While it is stuck no question's row can be written, as on a full disk. */
  const stuck = (on: boolean) =>
    withStateDb(vaultDir(), (db) => db.exec(on ? "CREATE TRIGGER stuck BEFORE UPDATE ON review_items BEGIN SELECT RAISE(ABORT, 'disk full'); END" : "DROP TRIGGER stuck"));
  const head = async () => (await git(vaultDir(), ["rev-parse", "HEAD"])).stdout.trim();

  it.each(["the same undo again", "the next night"])("an undo that could not open its items says so, and %s opens them without the patch", async (retry) => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const items = await seed(pairs);
    const before = files();
    const sha = (await night(stub(pairs))).summary.settled.commits[0];
    stuck(true);
    const undone = await revertCommit({ sha }, vaultDir());
    expect(undone).toMatchObject({ reverted: sha, commit: await head(), reopened: 0, reopenPending: true });
    expect(files()).toEqual(before);
    expect(items.map(status)).toEqual(["resolved", "resolved", "resolved", "resolved"]);
    const again = { reverted: sha, commit: undone.commit, changed: [], findings: [] };
    expect(await revertCommit({ sha }, vaultDir())).toEqual({ ...again, reopened: 0, reopenPending: true });

    stuck(false);
    if (retry === "the next night") {
      const { summary } = await night(stub(pairs));
      expect(summary.notes).toContain("4 contradiction(s) of a change that was undone opened again.");
      expect(summary.settled).toMatchObject({ checked: 4, settled: 0, open: 4, commits: [] });
    } else expect(await revertCommit({ sha }, vaultDir())).toEqual({ ...again, reopened: 4 });
    expect(items.map((x) => [status(x), getReviewItem(vaultDir(), x.id)!.resolution?.by])).toEqual(pairs.map(() => ["open", "owner"]));
    expect(files()).toEqual(before);
    expect(await head()).toBe(undone.commit);
    // With nothing left to open it is an undo like any other: that change is not there any more.
    await expect(revertCommit({ sha }, vaultDir())).rejects.toMatchObject({ code: "conflict" });
  });

  it("opens later only what an undo still stands on: the items of its one page, and none when it was undone itself", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const items = await seed(pairs);
    const sha = (await night(stub(pairs))).summary.settled.commits[0];
    expect(await reopenUndone(vaultDir())).toBe(0);
    stuck(true);
    expect(await revertCommit({ sha, path: sidePath(1, "b") }, vaultDir())).toMatchObject({ reopenPending: true });
    const other = await revertCommit({ sha, path: sidePath(0, "a") }, vaultDir());
    stuck(false);
    await revertCommit({ sha: other.commit! }, vaultDir());
    expect(await reopenUndone(vaultDir())).toBe(1);
    expect(items.map(status)).toEqual(["resolved", "open", "resolved", "resolved"]);
  });

  it("three wordings of one fact are three items and all settle; a later pair of marked claims still gets a commit of its own", async () => {
    const third = { ...pairs[0].b, text: "The rent of the north office is 300 EUR per month.", quote: "rent of the north office 300 EUR per month", title: "Quince office 0 summary", source: "docs/summary.md" };
    const trio: SetPair[] = [pairs[0], { ...pairs[0], name: "third", a: third, b: { ...third, text: "The north office rent is €300 monthly.", quote: "north office rent €300 monthly", title: "Quince office 0 details" } }];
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

  it("dates an older value that an earlier night and an earlier item of this one had marked already", async () => {
    const fee = pairOf("a fee as of two days");
    const [newer, older] = [{ ...fee.a, title: "South hall" }, { ...fee.b, title: "South hall summary", source: "docs/hall.pdf" }];
    const twice: SetPair = { name: "one line twice", label: "same-document", a: older, b: { ...older, text: "The south hall fee is 90 EUR as of 1 March 2025.", title: "South hall notes" } };
    const set = [twice, { ...fee, a: newer, b: { ...fee.b, title: "South hall details" } }];
    await seed(set);
    expect((await night(stub(set))).summary.settled).toMatchObject({ settled: 2, open: 0 });
    expect(await claimOf(sidePath(0, "b"))).toMatchObject({ checked: { why: "same-document" } });
    const side = (i: number, s: "a" | "b") => ({ text: set[i][s].text, page: sidePath(i, s), claimId: sideClaim(i, s, set[i][s]).id, evidence: [] });
    for (const [key, pair] of [["again", [side(0, "b"), side(0, "a")]], ["across", [side(1, "a"), side(0, "b")]]] as const) {
      addReviewItem(vaultDir(), { kind: "contradiction", candidates: [...pair], dedupeKey: key }, `2026-01-0${key === "again" ? 1 : 2}T00:00:00.000Z`);
    }
    const next = await night(stub(set), {}, { now: () => new Date(NOW.getTime() + 86_400_000) });
    expect(next.summary.settled).toMatchObject({ settled: 2, open: 0 });
    expect(await claimOf(sidePath(0, "b"))).toMatchObject({ historical: true, checked: { why: "older-value" } });
  });
});

describe("the night around it", () => {
  it("a settled pair is not raised again, though the judge still calls it a contradiction", async () => {
    // Kept apart from each other's words, so each claim's neighbour is its own pair's.
    const pairs = ["rent, reworded", "a deposit misread", "a discount since two years"].map(pairOf);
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
    expect(zero.summary.settled).toMatchObject({ settled: FREE.length, open: ASK.length, costUsd: 0 });
    // Room for one call and no second: every call costs its whole output here.
    const rates = { models: { "deepseek-v4-flash": { input: 0, cachedInput: 0, output: 1 } } } as unknown as CostRates;
    const dear: FlashClient = { ...stub(CLEAR), complete: async (r) => ({ ...(await stub(CLEAR).complete(r)), usage: { promptTokens: 0, completionTokens: r.maxTokens, cacheHitTokens: 0 } }) };
    const one = await night(dear, { capUsd: 0.004 }, { rates });
    expect(one.summary.settled).toMatchObject({ settled: JUDGE_BATCH_PAIRS, open: ASK.length - JUDGE_BATCH_PAIRS });
    expect(one.summary.settled.costUsd).toBeGreaterThan(0);
    expect(one.summary.settled.costUsd).toBeLessThanOrEqual(0.004);
    expect(one.run.usdEstimate).toBe(one.summary.settled.costUsd);
    expect(readCostSummary(vaultDir(), rates, { runId: one.run.id }).byOperation).toEqual([expect.objectContaining({ operation: "settle", calls: 1 })]);
    const rest = await night(stub(CLEAR));
    expect(rest.summary.settled).toMatchObject({ settled: ASK.length - JUDGE_BATCH_PAIRS, open: 0 });
  });

  it("asks an unchanged pair once: an 'unsure' is not paid for again", async () => {
    await seed([NOT_AGREED[0]]);
    const asked: Ask[] = [];
    await night(stub(NOT_AGREED, asked));
    await night(stub(NOT_AGREED, asked));
    expect(asked).toHaveLength(1);
  });

  it.each([
    ["its text", (pair: SetPair) => [pair.b.text, "The north office rent is EUR 300 monthly"]],
    ["its source's words", (pair: SetPair) => [pair.b.quote!, "the north office rent is 300 EUR a month"]],
  ] as const)("a claim edited between the model's answer and the write leaves its item open, though the code would prove it still: %s", async (_, edit) => {
    const pair = pairOf("rent, reworded");
    const [from, to] = edit(pair);
    const [item] = await seed([pair]);
    const proof = settleProof(item, settleContext(await readVaultSnapshot(vaultDir()), NOW));
    const asked: Ask[] = [];
    const inner = stub([pair], asked);
    const edited = read(sidePath(0, "b")).replace(from, to);
    expect(edited).not.toBe(read(sidePath(0, "b")));
    const client: FlashClient = {
      ...inner,
      complete: async (r) => {
        const answer = await inner.complete(r);
        if (asksIn(r.user)) await vaultOperation("edit: by hand", (tx) => tx.write(sidePath(0, "b"), edited));
        return answer;
      },
    };
    const { summary } = await night(client);
    expect(asked).toHaveLength(1);
    expect(settleProof(item, settleContext(await readVaultSnapshot(vaultDir()), NOW))).toEqual(proof);
    expect(summary.settled).toMatchObject({ checked: 1, settled: 0, open: 1, commits: [] });
    expect(status(item)).toBe("open");
    expect(read(sidePath(0, "b"))).toBe(edited);
  });

  it("offline settles only what needs no model; a failed call and a spent allowance leave the rest open", async () => {
    await seed(CLEAR);
    const offline = await night(stub(CLEAR), {}, { online: async () => false });
    expect(offline.summary.settled).toMatchObject({ settled: FREE.length, open: ASK.length, costUsd: 0 });
    const broken: FlashClient = { model: "deepseek-v4-flash", complete: async () => Promise.reject(new FlashCallError("auth", "refused")) };
    const failed = await night(broken);
    expect(failed.run.status).toBe("nothing");
    expect(failed.summary.settled).toMatchObject({ settled: 0, open: ASK.length, costUsd: 0 });
    expect(failed.summary.notes.join(" ")).toMatch(/The check of the contradictions stopped/);
    const spent: FlashClient = { model: "deepseek-v4-flash", complete: async () => Promise.reject(new FlashCallError("allowance", "spent", 429, null, { kind: "weekly", resetAt: null, message: "weekly allowance spent" })) };
    const stopped = await night(spent);
    expect(stopped.summary.allowance).toMatchObject({ steps: ["settle"] });
    expect(stopped.summary.settled).toMatchObject({ settled: 0, open: ASK.length });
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
  type Pages = readonly [string, string];
  const TWO_PAGES: Pages = ["Quince office overview", "Quince office notes"];
  const TWO_COPIES: Pages = ["Blue widget data sheet", "Blue widget data sheet copy"];

  /** Pages read once each: only their one claim is another from proof to proof. */
  const read = new Map<string, ReturnType<typeof vaultPage>>();
  const pageWith = (side: "a" | "b", title: string, x: SetSide) => {
    const key = JSON.stringify([side, title, x.page]);
    const page = read.get(key) ?? vaultPage(sidePath(0, side), pageText({ title, claims: [], ...x.page }, "A made-up page.\n"));
    read.set(key, page);
    if (!page.parsed.ok) throw new Error(`no page "${title}"`);
    return { ...page, parsed: { ...page.parsed, frontmatter: { ...page.parsed.frontmatter, claims: [sideClaim(0, side, x)] } } };
  };
  /** The proof for a pair of the set, on pages with these titles when they are given. */
  const proofFor = (pair: Pick<SetPair, "a" | "b">, titles?: Pages, others: ReturnType<typeof vaultPage>[] = []) => {
    const pages = (["a", "b"] as const).map((side, i) => pageWith(side, titles?.[i] ?? pair[side].title ?? TWO_PAGES[i], pair[side]));
    const candidates = (["a", "b"] as const).map((side) => ({ text: pair[side].text, page: sidePath(0, side), claimId: sideClaim(0, side, pair[side]).id, evidence: [] }));
    return settleProof({ kind: "contradiction", candidates, createdAt: "2026-05-01T00:00:00.000Z", evidence: [], resolution: null }, settleContext({ pages: [...pages, ...others] }, NOW));
  };
  /** The proof for two texts, their own quotes unless given. */
  const proofOf = (a: string, b: string, titles: Pages, quotes: Pages = [a, b]) => proofFor({ a: { text: a, quote: quotes[0] }, b: { text: b, quote: quotes[1] } }, titles);
  const withSide = (pair: SetPair, side: "a" | "b", x: Partial<SetSide>): SetPair => ({ ...pair, [side]: { ...pair[side], ...x } });

  // ── made from the rules, not from examples ──

  /** A text with its word at `i` changed to another, or gone. */
  const wordsOf = (text: string) => text.split(/\s+/);
  const changed = (text: string, i: number, to: string | null) => wordsOf(text).flatMap((w, k) => (k !== i ? [w] : to === null ? [] : [to])).join(" ");
  /** Every word of the clear pairs, a made-up one, and small ones that turn a sentence round. */
  const POOL = [...new Set([...CLEAR.flatMap((p) => [p.a.quote!, p.b.quote!]).flatMap(wordsOf), "zebra", "not", "was", "no", "or", "for", "to", "until", "about", "over", "under", "at", "least", "without", "other", "a", "USD", "-"])];
  const SIDES = ["a", "b"] as const;
  /** Words a quote may lack, for they name nothing. */
  const SMALL = ["the", "of", "is", "on", "е", "на"];

  it("settles every clear pair", () => {
    expect(CLEAR.map((p) => proofFor(p)?.reason ?? null)).toEqual(CLEAR.map((p) => p.label));
    expect(CLEAR.map((p) => proofFor(p)?.ask ?? null)).toEqual(CLEAR.map((p) => p.model !== undefined));
  });

  it("falls when one word of one quote goes, or becomes any other word", () => {
    const survived: string[] = [];
    const alike = new Set<string>();
    let tried = 0;
    for (const pair of CLEAR) {
      for (const side of SIDES) {
        const quote = pair[side].quote!;
        for (const [i, word] of wordsOf(quote).entries()) {
          for (const to of [...POOL, ...(SMALL.includes(word.toLowerCase()) ? [] : [null])]) {
            const other = changed(quote, i, to);
            // "a month" and "per month", "EUR" and "€600": one notation for another is the same quote.
            if (JSON.stringify(readSaid(other)) === JSON.stringify(readSaid(quote))) {
              if (to !== word) alike.add(`${word} = ${to}`);
              continue;
            }
            tried += 1;
            if (proofFor(withSide(pair, side, { quote: other }))) survived.push(`${pair.name}: ${quote} / ${other}`);
          }
        }
      }
    }
    print(`one word of one quote changed or gone: ${tried} quotes tried, ${survived.length} still settled`);
    expect(tried).toBeGreaterThan(10_000);
    expect(survived).toEqual([]);
    expect([...alike].sort()).toEqual(ALIKE);
  });

  /** The only words the test above may swap: spellings of one figure, one currency and one rate, the capital a text begins with, and a colon or a full stop. */
  const ALIKE = [
    ["1,200.50", "1200.50"], ["2.4", "2.40"], ["2.5", "2.50"], ["лв.", "лева"], ["a", "per"], ["monthly", "месечно"], ["monthly", "месечно."], ["North", "north"], ["South", "south"], ["Наемът", "наемът"],
    ["days", "days."], ["месечно", "месечно."], ...["deposit", "fee", "key", "rent", "stand", "склад"].map((w) => [w, `${w}:`]),
  ].flatMap(([x, y]) => [`${x} = ${y}`, `${y} = ${x}`]).concat("a = на", "per = на").sort();

  it("falls when one word of one claim becomes any other word, with its quote or without it", () => {
    const survived: string[] = [];
    let tried = 0;
    for (const pair of CLEAR) {
      for (const side of SIDES) {
        const { text, quote } = pair[side];
        for (const [i, word] of wordsOf(text).entries()) {
          // Another figure or day is another value, which an older one may well have.
          for (const to of POOL.filter((w) => !/\d/.test(w))) {
            const other = changed(text, i, to);
            if (JSON.stringify(readSaid(other)) === JSON.stringify(readSaid(text))) continue;
            const same = wordsOf(quote!).findIndex((w) => w.toLowerCase().replace(/\W+$/, "") === word.toLowerCase().replace(/\W+$/, ""));
            const quotes = [quote!, ...(same < 0 ? [] : [changed(quote!, same, to)])];
            for (const q of quotes) {
              // With its quote the claim may give another day as well.
              if (q !== quote && String(readSaid(other).words) === String(readSaid(text).words)) continue;
              tried += 1;
              if (proofFor(withSide(pair, side, { text: other, quote: q }))) survived.push(`${pair.name}: ${other} / ${q}`);
            }
          }
        }
      }
    }
    expect(tried).toBeGreaterThan(10_000);
    expect(survived).toEqual([]);
  });

  const TITLES = [...new Set([...SEVERAL_THINGS, ...CLEAR.flatMap((p) => [p.a.title, p.b.title]).filter((t) => t !== undefined), "Quince office", "North office", "North office rent", "Flat 2", "Invoice INV-2026-00417 Contoso", "Globex service agreement", "Rent register 2026"])];
  const onTitles = (title: string): Pages[] => [[title, title], [title, `${title} overview`], [title, `${title} copy`], [`${title} draft`, `${title} final`], [`${title} v1`, `${title} v2`], [title, "Quince office"]];

  it("no title settles an open pair, nor spares one the model's word", () => {
    // One pair is open by its titles alone, which say one document: the only thing a title may say.
    const byTitle = LEFT_OPEN.filter((p) => proofFor(p, TWO_PAGES) !== null);
    expect(byTitle.map((p) => p.name)).toEqual(["one of two offices, named in full"]);
    const pairs = [...OPEN.filter((p) => !byTitle.includes(p as (typeof byTitle)[number])), ...NOT_AGREED];
    const survived = TITLES.flatMap(onTitles).flatMap((titles) =>
      pairs.flatMap((p) => {
        const proof = proofFor(p, titles);
        return proof === null || (NOT_AGREED.includes(p) && proof.ask) ? [] : [`${p.name}: ${titles.join(" / ")}`];
      }),
    );
    expect(survived).toEqual([]);
  });

  it("two values stay open on two versions of one document, by their titles, by their files' names or by the original both name", () => {
    const pairs = CLEAR.filter((p) => p.label === "older-value" || p.label === "own-source");
    const versions: Pages[] = [["Rent register draft", "Rent register final"], ["Rent register", "Rent register copy"], ["Rent register", "Rent register"], ["Rent register v1", "Rent register v2"], ["Rent register pdf", "Rent register docx"], ["North office and South office draft", "North office and South office signed"], ["Rent register 2023", "Rent register 2025"], ["Rent register", "Rent register 2026-05-01"], ["2023", "2025"]];
    expect(versions.flatMap((titles) => pairs.filter((p) => proofFor(p, titles)).map((p) => p.name))).toEqual([]);
    const files: Pages[] = [["docs/rents draft.pdf", "docs/rents final.pdf"], ["docs/rents version 001.pdf", "docs/rents version 002.pdf"], ["docs/rents.pdf", "old/Rents - Copy (2).docx"], ["docs/rents 2024.pdf", "docs/rents 2026.pdf"], ["docs/rents.pdf", "docs/rents.pdf"]];
    const from = (pair: SetPair, [a, b]: Pages) => withSide(withSide(pair, "a", { source: a }), "b", { source: b });
    expect(files.flatMap((paths) => pairs.filter((p) => proofFor(from(p, paths))).map((p) => p.name))).toEqual([]);
    const revision = { version_of: "concepts/no-longer-there.md" };
    expect(pairs.filter((p) => proofFor(withSide(withSide(p, "a", { page: { ...p.a.page, ...revision } }), "b", { page: { ...p.b.page, ...revision } }))).map((p) => p.name)).toEqual([]);
    // By a document both name, though only one of them quotes it.
    const named = (p: SetPair) => ({ ...p.a.claim, evidence: [{ kind: "source", path: "docs/left.pdf", note: p.a.quote! }, { kind: "source", path: "docs/rents.pdf" }] });
    expect(pairs.filter((p) => proofFor(withSide(from(p, ["docs/left.pdf", "docs/rents.pdf"]), "a", { claim: named(p) }))).map((p) => p.name)).toEqual([]);
    // By a third page alone, which has the second file as a version of the first page or of a fourth.
    const file = (path: string, source: string, extra = {}) => vaultPage(path, pageText({ title: path.slice(9, -3), sources: [source], ...extra }, "A made-up page.\n"));
    const ties = [
      [file("concepts/permit.md", "mail/permit.txt", { version_of: sidePath(0, "a") })],
      [file("concepts/survey.md", "docs/survey.pdf"), file("concepts/permit.md", "mail/permit.txt", { version_of: "concepts/survey.md" })],
    ];
    const two = (p: SetPair) => from(p, ["docs/survey.pdf", "mail/permit.txt"]);
    expect(pairs.filter((p) => !proofFor(two(p))).map((p) => p.name)).toEqual([]);
    expect(ties.flatMap((others) => pairs.filter((p) => proofFor(two(p), undefined, others)).map((p) => p.name))).toEqual([]);
  });

  it("two versions that say the same are one document said twice, when the model agrees", () => {
    const pairs = CLEAR.filter((p) => p.label === "same-fact");
    expect(pairs.map((p) => proofFor(p, ["Rent register draft", "Rent register final"]))).toEqual(pairs.map(() => ({ reason: "same-document", target: null, mark: [0, 1], ask: true })));
  });

  // ── two texts ──

  /** The same said of one office by name, so that nothing but the difference holds the pair open. */
  const ofNorth = (text: string) => text.replace(/(^|, )(?:The|the) /, "$1The north office ").replace(/, The /, ", the ");

  it.each([["two pages", TWO_PAGES], ["a page and its copy", TWO_COPIES]] as const)("never takes one sign, limit, figure or small word for another, on %s", (_, titles) => {
    const pairs = LOOKALIKES.flatMap(([a, b]) => [[a, b], [ofNorth(a), ofNorth(b)]]);
    expect(pairs.filter(([a, b]) => proofOf(a, b, titles) !== null || proofOf(b, a, titles) !== null)).toEqual([]);
  });

  it("never takes the number of an apartment, a warehouse or an age for a value that changed", () => {
    const pairs = OTHER_SUBJECTS.flatMap(([a, b]) => [[a, b], [ofNorth(a), ofNorth(b)]]);
    expect(pairs.filter(([a, b]) => proofOf(a, b, TWO_PAGES) !== null || proofOf(b, a, TWO_PAGES) !== null)).toEqual([]);
  });

  it("nor wherever in the sentence that number stands, and still settles the value of the one thing", () => {
    const named = ["apartment #", "warehouse #", "room 10#", "gate B1#", "contract 2024-1#", "customers over 6#", "children under 1# years", "orders over #00 EUR", "groups of #0 people", "the 201# van", "зала #"];
    const places = ["The N for ID is V", "The N is V for ID", "The N of ID is V", "N, ID: V", "N (ID): V", "N: V for ID", "N: ID, V", "ID N: V", "For ID the N is V", "The N is V (ID)", "The N is ID", "N ID V", "The ID N is V"];
    const text = (place: string, noun: string, value: string, id: string, since: string) => `${place.replace("N", noun).replace("V", value).replace("ID", id)}${since}.`;
    const wrong: string[] = [];
    const same: string[] = [];
    for (const place of places) {
      for (const id of named) {
        for (const [noun, value] of [["rent", "500 EUR"], ["discount", "10%"], ["warranty", "24 months"]]) {
          const [one, two] = [id.replace("#", "2"), id.replace("#", "5")];
          const dated = [text(place, noun, value, one, " since 2023"), text(place, noun, value, two, " since 2025")] as const;
          const plain = [text(place, noun, value, one, ""), text(place, noun, value, two, "")] as const;
          if (proofOf(...dated, TWO_PAGES) || proofOf(...plain, ["Globex service agreement draft", "Globex service agreement final"])) wrong.push(dated.join(" / "));
          if (noun === "rent" && proofOf(dated[0], text(place, noun, "600 EUR", one, " since 2025"), TWO_PAGES)?.reason === "older-value") same.push(`${place}: ${id}`);
        }
      }
    }
    expect(wrong).toEqual([]);
    expect(same).toEqual([...["apartment #", "warehouse #", "room 10#", "gate B1#", "contract 2024-1#"].map((id) => `The N of ID is V: ${id}`), ...["apartment #", "warehouse #", "room 10#", "gate B1#", "contract 2024-1#", "зала #"].map((id) => `The ID N is V: ${id}`)]);
  });

  /** Two dated values, one value twice, one that its own source contradicts, a draft and a final that differ, and a copy that does not. */
  const about = (subject: string, title: string) => {
    const [one, two] = [`The ${subject} is 300 EUR`, `The ${subject} is 350 EUR`];
    const pages: Pages = [title, `${title} overview`];
    return [
      proofOf(`${one} since 2023.`, `${two} since 2025.`, pages),
      proofOf(`${one}.`, `The ${subject} is EUR 300.`, pages),
      proofOf(`${one}.`, `${two}.`, pages, [two, two]),
      proofOf(`${one}.`, `${two}.`, [`${title} draft`, `${title} final`]),
      proofOf(`${one}.`, `The ${subject} is 300.00 EUR.`, [title, `${title} copy`]),
    ].map((p) => p?.reason ?? null);
  };

  it("never settles a claim that does not say itself which thing it is about, whatever page it stands on", () => {
    const subjects = [
      ...["rent", "parking fee", "office rent", "office cleaning fee", "scanner price", "rent of the office", "sales office rent", "board room rent", "other office rent"],
      ...["Quince office rent", "rent of the Linden office", "Head Office rent", "Head office rent", "Parking Space rent", "Globex rent", "Globex lease", "Globex contract price", "Hooli shipping fee"],
      ...["north rent", "north office scanner price", "scanner price of the north office", "rent of a north office", "north offices rent", "north South office rent", "North South office rent", "old office rent", "office 2025 rent"],
    ];
    expect(subjects.flatMap((subject) => [...SEVERAL_THINGS, "Quince office", "North office", "Flat 2"].flatMap((title) => about(subject, title).flatMap((reason) => (reason === null ? [] : [`${title}: ${subject}, ${reason}`])))).join("\n")).toBe("");
  });

  it("settles one that does, by a number, a direction or a colour, under a title of several things too", () => {
    const cases: Array<[subject: string, title: string]> = [
      ["north office rent", "North office and South office"], ["north office rent", "Globex offices"], ["north office rent", "Globex"], ["rent of the north office", "North and South office"],
      ["rent of office 1", "Office 1 and office 2"], ["red scanner price", "Red scanner and blue scanner"], ["rent of flat 2", "Flat 2"], ["gate B12 fee", "Vandelay"],
    ];
    expect(cases.map(([subject, title]) => [subject, title, ...about(subject, title)])).toEqual(cases.map((c) => [...c, "older-value", "same-fact", "own-source", null, "same-document"]));
  });

  it("leaves the same words open on pages about two companies, or about two ways", () => {
    const pages: Pages[] = [["Globex", "Hooli"], ["Fare from North to South", "Fare from South to North"], ["Zone 1 to zone 3", "Zone 3 to zone 1"], ["Blue tower version 001", "Blue tower version 002"]];
    expect(pages.flatMap((titles) => CLEAR.filter((p) => p.name !== "a file in two folders" && proofFor(p, titles)).map((p) => `${p.name}: ${titles.join(" / ")}`))).toEqual([]);
  });

  it("reads one figure, currency, rate or day in two notations as the same, and nothing nearer than that", () => {
    expect(SAME_NOTATION.filter(([a, b]) => proofOf(a, b, TWO_PAGES)?.reason !== "same-fact" || proofOf(a, b, TWO_COPIES)?.reason !== "same-document")).toEqual([]);
    expect(NEAR_NOTATION.filter(([a, b]) => proofOf(a, b, TWO_PAGES) || proofOf(a, b, TWO_COPIES))).toEqual([]);
  });

  it("never takes one unit for another, nor rests on a figure that reads two ways", () => {
    const disk = (size: string): Pages => [`The disk of the north server is ${size}.`, `The north server disk is ${size}.`];
    const sizes = ["100 MB", "100 Mb", "100 mb", "5 kW", "5 KW", "5 mW", "5 MW", "105 GB", "10⁵ GB", "100 m2", "100 m²"];
    expect(sizes.map((x) => proofOf(...disk(x), TWO_PAGES)?.reason)).toEqual(sizes.map(() => "same-fact"));
    const pairs = sizes.flatMap((x) => sizes.filter((y) => y !== x).map((y): Pages => [disk(x)[0], disk(y)[1]]));
    expect(pairs.filter(([a, b]) => proofOf(a, b, TWO_PAGES) || proofOf(a, b, TWO_COPIES))).toEqual([]);
    expect(["1.200 kg", "1,200 GB", "1.200"].map((x) => proofOf(...disk(x), TWO_PAGES))).toEqual([null, null, null]);
    expect(proofOf(...disk("1,200 EUR"), TWO_PAGES)?.reason).toBe("same-fact");
  });

  it("never takes an amount for a newer one that may be it rounded, and still settles its neighbours", () => {
    const rent = (a: string, b: string) => proofOf(`The north office rent is ${a} EUR since 2023.`, `The north office rent is ${b} EUR since 2025.`, TWO_PAGES);
    const rounded = [["340", "335"], ["340", "344"], ["400", "350"], ["1200", "1150"], ["2000", "1500"], ["300", "250"], ["2.5", "2.45"], ["3", "2.5"], ["340", "335.50"]];
    expect(rounded.flatMap(([a, b]) => [[a, b], [b, a]]).filter(([a, b]) => rent(a, b))).toEqual([]);
    const two = [["340", "345"], ["340", "334"], ["400", "450"], ["1200", "1250"], ["1200", "1149"], ["2.5", "2.4"], ["341", "342"]];
    expect(two.flatMap(([a, b]) => [[a, b], [b, a]]).filter(([a, b]) => rent(a, b)?.reason !== "older-value")).toEqual([]);
  });

  it("never takes the 1st of January from a year, nor one unreadable sign for another", () => {
    const rent = (value: string, words: string, valid_from: string): SetSide => ({ text: `The north office rent is ${value} EUR.`, quote: `north office rent is ${value} EUR since ${words}`, claim: { valid_from } });
    const of = (older: string, newer: string) => proofFor({ a: rent("300", older, "2024-01-01"), b: rent("350", newer, "2026-01-01") });
    expect(of("1 January 2024", "1 January 2026")).toMatchObject({ reason: "older-value", target: 0 });
    expect([of("2024", "2026"), of("1 January 2024", "2026"), of("January 2024", "January 2026")]).toEqual([null, null, null]);
    expect(proofOf("The north disk size is 20 \uf0b0.", "The size of the north disk is 20 \uf0b1.", TWO_PAGES)).toBeNull();
  });

  it("proves a claim as its page writes it now, not as an old item has it", () => {
    const [now, then] = ["The north server disk is 100 Mb.", "The north server disk is 100 MB."];
    const quote = "north server disk is 100 MB";
    const pages = [pageWith("a", TWO_PAGES[0], { text: now, quote }), pageWith("b", TWO_PAGES[1], { text: then, quote })];
    const candidates = SIDES.map((side) => ({ text: then, page: sidePath(0, side), claimId: sideClaim(0, side, { text: then, quote }).id, evidence: [] }));
    const item = { kind: "contradiction" as const, candidates, createdAt: "2026-05-01T00:00:00.000Z", evidence: [], resolution: null };
    expect(settleProof(item, settleContext({ pages }, NOW))).toBeNull();
    expect(settleProof(item, settleContext({ pages: [pageWith("a", TWO_PAGES[0], { text: then, quote }), pages[1]] }, NOW))?.reason).toBe("same-fact");
  });

  it("reads one verdict a pair from a closed list; a pair answered twice differently has none", () => {
    expect([...parseSettleResponse('```json\n[{"i":0,"verdict":"same"},{"i":1,"verdict":"SURE"},{"i":2,"verdict":"unsure"},{"i":2,"verdict":"same"},{"i":9,"verdict":"same"}]\n```', 3)]).toEqual([[0, "same"]]);
    expect(parseSettleResponse("they are the same", 2).size).toBe(0);
    // Any other word said of a pair is a second answer to it, before the good one or after it.
    expect([...parseSettleResponse('[{"i":0,"verdict":"same"},{"i":0,"verdict":"SURE"},{"i":1,"verdict":"maybe"},{"i":1,"verdict":"same"},{"i":2,"verdict":"same"},{"i":2},{"i":3,"verdict":"same"}]', 4)]).toEqual([[3, "same"]]);
  });

  it("reads a text as its words in their places, a value with its unit, and the day it ends with apart", () => {
    expect(readSaid("The rent is EUR 1,200.50 a month, valid from 1 May 2026.")).toEqual({ words: ["the", "rent", "is", "=eur/month 1200.5"], when: { word: "valid from", kind: "since", day: "2026-05-01" } });
    expect(readSaid("Members since 2024 pay 5 EUR notes, or 1.200 EUR.")).toEqual({ words: ["members", "since", "2024", "pay", "5", "EUR", "notes", ",", "or", "=eur ?1.200"], when: null });
  });
});
