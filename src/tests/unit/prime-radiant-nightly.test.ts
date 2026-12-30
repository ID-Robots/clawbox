/**
 * The nightly pass end to end over a REAL git vault: the dream branch in its
 * own worktree, the nightly ingest with the model replaced, the contradiction
 * pass, the pages the lint and the gate put back, the merge and the owner's
 * merge of a held night. Offline and "no vault yet" never throw. Fixtures are
 * synthetic.
 */
import fs from "fs";
import os from "os";
import path from "path";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { makeClaimId, slugify } from "@/lib/prime-radiant/claims";
import { createHashEmbedder, fullComparisonDone, readComparedThrough, readDeferredClaims } from "@/lib/prime-radiant/contradictions";
import { FlashCallError, type FlashClient } from "@/lib/prime-radiant/flash-client";
import { git, headCommit } from "@/lib/prime-radiant/git";
import { lintVault } from "@/lib/prime-radiant/lint";
import { stubGoldenVerdict } from "@/lib/prime-radiant/flash-stub";
import { readGoldenItems } from "@/lib/prime-radiant/golden";
import { vaultDiff } from "@/lib/prime-radiant/history";
import { getIngestJob } from "@/lib/prime-radiant/ingest";
import { sourceLabel } from "@/lib/prime-radiant/ingest-sources";
import { goldenStatus } from "@/lib/prime-radiant/golden-score";
import { addGoldenQuestion } from "@/lib/prime-radiant/golden-store";
import { readJudgeItems } from "@/lib/prime-radiant/judge";
import {
  dreamBranchName,
  HeldNightError,
  listNightlyRuns,
  localDate,
  mergeHeldNight,
  NightlyBusyError,
  runNightly,
  safeDreamBranch,
  startNightly,
  worktreePath,
  type NightlySummary,
} from "@/lib/prime-radiant/nightly";
import { stateDbPath, vaultDir } from "@/lib/prime-radiant/paths";
import { setVaultReindexHook } from "@/lib/prime-radiant/reindex-hook";
import { resolveReviewItem } from "@/lib/prime-radiant/review";
import { addReviewItem, listReviewItems, type ReviewItem } from "@/lib/prime-radiant/review-store";
import { insertRun } from "@/lib/prime-radiant/runs";
import { defaultSettings, type PrimeRadiantSettings } from "@/lib/prime-radiant/settings";
import { readRetiredLedger, recordRetired, withStateDb } from "@/lib/prime-radiant/state-db";
import { ensureVault, readVaultSnapshot, vaultOperation } from "@/lib/prime-radiant/vault";
import { verifyClaim } from "@/lib/prime-radiant/verify";
import { readWriterItems } from "@/lib/prime-radiant/writer";
import { claim, pageText } from "../helpers/prime-radiant-fixtures";

vi.setConfig({ testTimeout: 60_000, hookTimeout: 30_000 });

const base = fs.mkdtempSync(path.join(os.tmpdir(), "prime-radiant-nightly-"));
const prev = { dir: process.env.PRIME_RADIANT_DIR, files: process.env.FILES_ROOT };
let n = 0;
let filesRoot = "";
const NOW = new Date(2026, 4, 20, 3, 0);

/** The writer: one card per document; the judge: prices of the same widget that differ contradict. */
const client: FlashClient = {
  model: "deepseek-v4-flash",
  async complete(request) {
    const pairs = readJudgeItems(request.user);
    if (pairs) {
      const text = JSON.stringify(pairs.map((p) => ({ i: p.i, verdict: /widget costs/.test(p.a) && /widget costs/.test(p.b) ? "contradiction" : "compatible", why: "prices differ" })));
      return { text, model: "deepseek-v4-flash", usage: { promptTokens: 100, completionTokens: 20, cacheHitTokens: 0 } };
    }
    const items = readWriterItems(request.user) ?? [];
    const cards = items.map((it) => ({
      i: it.i,
      useful: true,
      type: "concept",
      title: `Acme ${path.basename(it.path).replace(/\.\w+$/, "")}`,
      domain: "acme-sales",
      summary: "A synthetic Acme document.",
      facts: [{ fact: it.text.trim().slice(0, 200), confidence: 0.7 }],
      sensitivity: "internal",
      confidence: 0.7,
    }));
    return { text: JSON.stringify(cards), model: "deepseek-v4-flash", usage: { promptTokens: 100, completionTokens: 50, cacheHitTokens: 0 } };
  },
};

function settings(extra: Partial<PrimeRadiantSettings> = {}): PrimeRadiantSettings {
  const s = defaultSettings();
  return { ...s, ...extra, ingest: { ...s.ingest, folders: [path.join(filesRoot, "Documents")], ...(extra.ingest ?? {}) } };
}

const deps = (extra: Record<string, unknown> = {}) => ({
  client,
  embedder: createHashEmbedder(),
  online: async () => true,
  now: () => NOW,
  settings: settings(),
  ...extra,
});

beforeEach(() => {
  const caseDir = path.join(base, `case-${++n}`);
  filesRoot = path.join(caseDir, "home");
  fs.mkdirSync(path.join(filesRoot, "Documents"), { recursive: true });
  fs.writeFileSync(path.join(filesRoot, "Documents", "pricing.md"), "The blue widget costs 10 EUR per unit.");
  fs.writeFileSync(path.join(filesRoot, "Documents", "catalogue.txt"), "The blue widget costs 12 EUR per unit.");
  process.env.FILES_ROOT = filesRoot;
  process.env.PRIME_RADIANT_DIR = path.join(caseDir, "prime-radiant");
});

afterEach(() => setVaultReindexHook(null));

afterAll(() => {
  for (const [key, value] of [["PRIME_RADIANT_DIR", prev.dir], ["FILES_ROOT", prev.files]] as const) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  fs.rmSync(base, { recursive: true, force: true });
});

async function branches(): Promise<string[]> {
  return (await git(vaultDir(), ["branch", "--format=%(refname:short)"])).stdout.split("\n").filter(Boolean).sort();
}

describe("nightly pass", () => {
  it("does nothing, creates nothing and never throws before the vault exists", async () => {
    expect(await runNightly("schedule", deps())).toBeNull();
    expect(fs.existsSync(stateDbPath())).toBe(false);
    expect(listNightlyRuns()).toEqual([]);
  });

  it("builds the structure layer on the branch, offline too, and merges it; a second night has nothing left to do", async () => {
    await ensureVault();
    await vaultOperation("seed: invoices", async (tx) => {
      for (let d = 1; d <= 3; d++) {
        const title = `Invoice INV-2026-00000${d} Globex Ltd`;
        await tx.write(
          `concepts/invoice-inv-2026-00000${d}.md`,
          pageText({ type: "reference", title, domain: "acme-sales", claims: [claim(`acme-sales/invoice-inv-2026-00000${d}/total`, `The invoice total is EUR ${d}00.00, dated 2026-04-0${d}.`)] }, `${title}.\n`),
        );
      }
    });
    const withStructure = settings({ domains: [{ name: "acme-sales", owner: "Sales team" }], structure: { ...defaultSettings().structure, company: "Acme Widgets Ltd" } });
    const run = await runNightly("manual", deps({ online: async () => false, settings: withStructure }));
    expect(run?.status).toBe("merged");
    expect((run!.summary as unknown as NightlySummary).structure).toMatchObject({ recordHubs: 1, domainHubs: 1, root: true, leavesInHubs: 3, model: { skipped: "offline" } });
    const snap = await readVaultSnapshot(vaultDir());
    const hub = snap.pages.find((p) => p.path === "syntheses/invoices-2026-04.md");
    expect(hub?.parsed.ok && hub.parsed.frontmatter.structure).toMatchObject({ kind: "record-hub", type: "invoice", month: "2026-04", leaves: 3 });
    expect(snap.pages.map((p) => p.path)).toEqual(expect.arrayContaining(["syntheses/acme-widgets-ltd.md", "syntheses/acme-sales-domain-hub.md"]));
    const leaf = snap.pages.find((p) => p.path === "concepts/invoice-inv-2026-000001.md");
    expect(leaf?.parsed.ok && leaf.parsed.frontmatter.record).toEqual({ type: "invoice", month: "2026-04", hub: "syntheses/invoices-2026-04.md", by: "rules" });

    const again = await runNightly("manual", deps({ online: async () => false, settings: withStructure }));
    expect(again?.status).toBe("nothing");
    expect((again!.summary as unknown as NightlySummary).structure).toMatchObject({ written: 0 });
  });

  it("names its branch dream/<local date>, and the next free one on a second run that day", async () => {
    await ensureVault();
    expect(localDate(NOW)).toBe("2026-05-20");
    expect(await dreamBranchName(vaultDir(), NOW)).toBe("dream/2026-05-20");
    await git(vaultDir(), ["branch", "dream/2026-05-20"]);
    expect(await dreamBranchName(vaultDir(), NOW)).toBe("dream/2026-05-20-2");
    expect(safeDreamBranch("dream/2026-05-20-02")).toBe("dream/2026-05-20-2");
    for (const bad of ["main", "dream/x", "dream/2026-05-20;rm", "../dream/2026-05-20"]) expect(safeDreamBranch(bad)).toBeNull();
  });

  it("ingests on the branch, finds the contradiction, merges, cleans up and tells the reindex hook", async () => {
    await ensureVault();
    const hook = vi.fn();
    setVaultReindexHook(hook);
    const before = (await headCommit(vaultDir()))!.sha;
    const run = await runNightly("manual", deps());
    expect(run).toMatchObject({ status: "merged", trigger: "manual", branch: "dream/2026-05-20" });
    const summary = run!.summary as unknown as NightlySummary;
    expect(summary.ingest).toMatchObject({ status: "done", pages: 2 });
    expect(summary.merged).toBe(true);
    expect(summary.contradictions.findings).toBe(1);
    expect(summary.gate.touched).toEqual([]);
    expect(run!.usdEstimate).toBeGreaterThan(0);
    // Step 4b: every page summarised from its neighbourhood (this test's model answers no summary call, so the facts wrote them, not marked tried).
    expect(summary.summaries).toMatchObject({ planned: 2, written: 2, byModel: 0, byFacts: 2, rejectedPages: 0, model: { calls: 1 } });

    // main has the pages; the branch and the worktree are gone.
    const snap = await readVaultSnapshot();
    expect(snap.pages).toHaveLength(2);
    expect((await headCommit(vaultDir()))!.sha).not.toBe(before);
    expect(await branches()).toEqual(["main"]);
    expect(fs.existsSync(worktreePath(vaultDir()))).toBe(false);
    expect(hook).toHaveBeenCalledTimes(1);
    expect(hook.mock.calls[0][0]).toEqual(snap.pages.map((p) => p.path));

    const items = listReviewItems(vaultDir());
    expect(items.items.map((i) => i.kind)).toEqual(["contradiction"]);
    expect(items.items[0].runId).toBe(run!.id);
    expect(listNightlyRuns()[0]).toMatchObject({ id: run!.id, status: "merged" });

    // A second night with nothing new: no branch is left behind.
    const second = await runNightly("schedule", deps({ now: () => new Date(2026, 4, 21, 3, 0) }));
    expect(second?.status).toBe("nothing");
    expect(await branches()).toEqual(["main"]);
  });

  // The live test: memory-wiki compiled into main's checkout — a Related
  // block on every page, its own <folder>/index.md with no frontmatter — and
  // the night was held. Now the first night repairs it, and a block the
  // plugin writes later never makes main "dirty".
  it("is not held by what memory-wiki wrote into main, and repairs it once", async () => {
    await ensureVault();
    const page = pageText({ title: "Terms", claims: [claim("acme-sales/terms/net", "Acme Widgets Ltd pays suppliers within 30 days.")] }, "Acme terms.\n");
    await vaultOperation("seed: terms", async (tx) => {
      await tx.write("concepts/terms.md", page);
      await tx.write("index.md", "# Index\n\n- [[concepts/terms]]\n");
    });
    const v = vaultDir();
    const related = (text: string) =>
      `${text.trimEnd()}\n\n## Related\n<!-- openclaw:wiki:related:start -->\n- [Index](../index.md)\n<!-- openclaw:wiki:related:end -->\n`;
    const compile = () => {
      fs.writeFileSync(path.join(v, "concepts", "terms.md"), related(page));
      fs.mkdirSync(path.join(v, "entities"), { recursive: true });
      fs.writeFileSync(path.join(v, "entities", "index.md"), "# Entities\n\n## Generated\n<!-- openclaw:wiki:entities:index:start -->\n- No entities yet.\n<!-- openclaw:wiki:entities:index:end -->\n");
    };
    compile();

    // The summaries pass would add a summary to the page: off, these nights are about the repair alone.
    const noSummaries = settings({ summaries: { ...defaultSettings().summaries, enabled: false } });
    const run = await runNightly("manual", deps({ settings: noSummaries }));
    expect(run).toMatchObject({ status: "merged" });
    const summary = run!.summary as unknown as NightlySummary;
    expect(summary.held).toEqual([]);
    expect(summary.notes.join(" ")).toMatch(/memory-wiki's generated blocks and files were taken out of the vault \(1 page\(s\), 1 file\(s\)\)/);
    expect(fs.readFileSync(path.join(v, "concepts", "terms.md"), "utf8")).toBe(page);
    expect(fs.existsSync(path.join(v, "entities", "index.md"))).toBe(false);

    // The plugin compiles again during the day; the next night still merges.
    compile();
    fs.writeFileSync(path.join(filesRoot, "Documents", "shipping.md"), "Orders ship within three working days.");
    const second = await runNightly("schedule", deps({ settings: noSummaries, now: () => new Date(2026, 4, 21, 3, 0) }));
    expect(second).toMatchObject({ status: "merged" });
    expect((second!.summary as unknown as NightlySummary).notes.join(" ")).not.toMatch(/memory-wiki/);
    expect(fs.readFileSync(path.join(v, "concepts", "terms.md"), "utf8")).toBe(page);
    expect((await git(v, ["status", "--porcelain"])).stdout.trim()).toBe("");
  });

  it("offline: skips the ingest and the judge, still lints and gates, and finds nothing to merge", async () => {
    await ensureVault();
    const run = await runNightly("schedule", deps({ online: async () => false }));
    expect(run?.status).toBe("nothing");
    const summary = run!.summary as unknown as NightlySummary;
    expect(summary.ingest).toEqual({ skipped: "offline" });
    expect(summary.contradictions.skipped).toBe("offline");
    expect(summary.notes.join(" ")).toMatch(/No model can write from this box/);
  });

  it("a page whose summary the lint refuses is left as it was; every other summary is still saved and merged", async () => {
    await ensureVault();
    const card = pageText({ title: "Deposit", claims: [claim("acme-sales/deposit/paid", "Acme Widgets Ltd received the deposit on 2026-05-02.")] }, "Paid with card 4111 1111 1111 1111.\n");
    const terms = pageText({ title: "Terms", claims: [claim("acme-sales/terms/net", "Acme Widgets Ltd pays suppliers within 30 days.")] }, "Acme terms.\n");
    // Written before the secret check could refuse it (lint off): no rewrite of it may land.
    await vaultOperation(
      "seed: pages",
      async (tx) => {
        await tx.write("concepts/deposit.md", card);
        await tx.write("concepts/terms.md", terms);
        await tx.write("index.md", "# Index\n\n- [[concepts/deposit]]\n- [[concepts/terms]]\n");
      },
      { lint: false },
    );
    const s = settings({ structure: { ...defaultSettings().structure, enabled: false } });
    const run = await runNightly("manual", deps({ settings: { ...s, ingest: { ...s.ingest, folders: [] } }, online: async () => false }));
    expect(run?.status).toBe("merged");
    const summary = run!.summary as unknown as NightlySummary;
    expect(summary.summaries).toMatchObject({ written: 1, refused: [{ path: "concepts/deposit.md", reason: "secret-pattern (CARD)" }] });
    expect(summary.notes.join(" ")).toMatch(/The lint refused the new summary of 1 page, each left as it was: concepts\/deposit\.md \(secret-pattern \(CARD\)\)\./);
    expect(summary.notes.join(" ")).not.toMatch(/could not be saved/);
    const v = vaultDir();
    expect(fs.readFileSync(path.join(v, "concepts", "deposit.md"), "utf8")).toBe(card);
    // main had that error, on a page the night leaves alone: one item, nothing put back, nothing held.
    expect(summary).toMatchObject({ held: [], putBack: [], reviewItems: { raised: 1 } });
    expect(listReviewItems(v, { kind: "lint" }).items).toMatchObject([{ pages: ["concepts/deposit.md"], runId: null, evidence: [{ verdict: "secret-pattern", note: expect.stringMatching(/breaks this rule as it stands.*It holds no night/) }] }]);
    expect(fs.readFileSync(path.join(v, "concepts", "terms.md"), "utf8")).not.toBe(terms);
  });

  const LONG = "entities/long.md";
  const page = (rel: string) => fs.readFileSync(path.join(vaultDir(), rel), "utf8");
  const said = (item: ReviewItem) => item.evidence.map((e) => [e.kind, e.verdict, e.note, e.source].filter(Boolean).join(": ")).join("\n");
  const waiting = (kind: "lint" | "verified-touch") => [...listReviewItems(vaultDir(), { kind }).items, ...listReviewItems(vaultDir(), { kind, status: "later" }).items];
  /** Only the import writes: no summary, hub or judge beside it. */
  const importOnly = () => {
    const d = defaultSettings();
    return settings({ contradictions: { ...d.contradictions, enabled: false }, structure: { ...d.structure, enabled: false }, summaries: { ...d.summaries, enabled: false } });
  };
  /** An entity page past its cap (any change to it is a lint error) beside a page that is fine. */
  const seedLong = () =>
    vaultOperation("seed: long page", async (tx) => {
      await tx.write(LONG, pageText({ type: "entity", title: "Long", claims: [claim("acme-sales/long/fact", "A long page fact.")] }, `A long page.\n\n${"Acme widgets. ".repeat(250)}\n\n`));
      await tx.write("concepts/terms.md", pageText({ title: "Terms", claims: [claim("acme-sales/terms/net", "Acme Widgets Ltd pays suppliers within 30 days.")] }, "Acme terms.\n"));
      await tx.write("index.md", "# Index\n\n- [[entities/long]]\n- [[concepts/terms]]\n");
    });
  /** A night of the summaries pass alone: it writes a summary on every page that has none. */
  const quietNight = (day: number) => {
    const s = settings();
    return runNightly("manual", deps({ settings: { ...s, ingest: { ...s.ingest, folders: [] } }, online: async () => false, now: () => new Date(2026, 4, day, 3, 0) }));
  };

  it("one too-long page goes back byte for byte, with one item; every other page of the night merges", async () => {
    await ensureVault();
    await seedLong();
    const long = page(LONG);
    const terms = page("concepts/terms.md");
    const run = await quietNight(20);
    expect(run).toMatchObject({ status: "merged" });
    const summary = run!.summary as unknown as NightlySummary;
    expect(summary).toMatchObject({ held: [], merged: true, mergedPages: 1, changed: ["concepts/terms.md"], lint: { errors: 1, checked: 2 }, reviewItems: { raised: 1 } });
    expect(summary.putBack).toEqual([{ path: LONG, reason: "lint", rule: "atomic-too-long" }]);
    expect(summary.notes.join(" ")).toMatch(/1 page\(s\) went back to what they were, so that the rest of the night can merge: entities\/long\.md \(atomic-too-long\)/);
    expect(page(LONG)).toBe(long);
    expect(page("concepts/terms.md")).not.toBe(terms);
    expect(await branches()).toEqual(["main"]);
    expect((await git(vaultDir(), ["log", "--format=%s"])).stdout.split("\n").filter((l) => l.startsWith("nightly: put back"))).toEqual(["nightly: put back 1 page"]);

    const [item, ...more] = waiting("lint");
    expect(more).toEqual([]);
    expect(item).toMatchObject({ pages: [LONG], runId: run!.id });
    expect(said(item)).toMatch(/lint: atomic-too-long: What the night of 2026-05-20 wrote broke this rule: entity pages hold one thing: \d+ characters \(cap 3000\)\. The page stays as it was; .* To take it, edit the page; it breaks the rule already/);
    expect(said(item)).toMatch(/nightly-proposal: Summary: /);
    expect(said(item)).not.toMatch(/[Mm]erge the night/);
  });

  it.each([
    ["none waiting before", null],
    ["one waiting under an old key that names a branch", "gone"],
    ["one waiting for an old night that is still held", "held"],
  ] as const)("the same bad page on later nights is one waiting item: %s", async (_name, old) => {
    await ensureVault();
    await seedLong();
    const branch = "dream/2026-05-01";
    if (old === "held") await git(vaultDir(), ["branch", branch]);
    const before = old
      ? addReviewItem(vaultDir(), { kind: "lint", pages: [LONG], evidence: [{ kind: "lint", verdict: "atomic-too-long", note: "entity pages hold one thing", page: LONG, source: branch }], dedupeKey: `lint:${branch}:atomic-too-long:${LONG}`, runId: "run-000000000001" }).item
      : null;
    for (const day of [20, 21, 22]) {
      expect(await quietNight(day)).toMatchObject({ status: "merged" });
      expect(waiting("lint")).toHaveLength(1);
    }
    const [item] = waiting("lint");
    if (before) expect(item).toMatchObject({ id: before.id, runId: "run-000000000001" });
    // It says what is true now: the last night's words once, and an old night's only while that night still waits.
    expect(said(item).match(/The page stays as it was/g)).toHaveLength(1);
    expect(said(item)).toMatch(/the night of 2026-05-22/);
    expect(said(item).includes(branch)).toBe(old === "held");

    // Put off, it still answers; dismissed, the same problem is not asked again.
    await resolveReviewItem(item.id, { action: "later" }, { by: "owner" });
    await quietNight(23);
    expect(waiting("lint").map((i) => i.id)).toEqual([item.id]);
    await resolveReviewItem(item.id, { action: "dismiss" }, { by: "owner" });
    const after = await quietNight(24);
    expect(after!.summary).toMatchObject({ putBack: [{ path: LONG }], reviewItems: { raised: 0 } });
    expect(waiting("lint")).toEqual([]);
  });

  it("a page verified as a whole stays as verified when the night rewrites it, and the item says what would have changed", async () => {
    await ensureVault();
    const label = sourceLabel(path.join(filesRoot, "Documents", "pricing.md"));
    await vaultOperation("seed: verified as a whole", async (tx) => {
      await tx.write(
        "concepts/acme-pricing.md",
        pageText({ title: "Acme pricing", sources: [label], verified: { at: "2026-05-01T00:00:00.000Z", by: "owner" }, claims: [claim("acme-sales/acme-pricing/old", "The blue widget costs 9 EUR per unit.")] }),
      );
      await tx.write("index.md", "# Index\n\n- [[concepts/acme-pricing]]\n");
    });
    const onMain = page("concepts/acme-pricing.md");
    // An older night asked about the page already, in the words of its time; its branch is gone.
    const old = addReviewItem(vaultDir(), {
      kind: "verified-touch",
      pages: ["concepts/acme-pricing.md"],
      evidence: [{ kind: "gate", note: "The nightly branch dream/2026-05-01 changes this verified page. To take the change, dismiss this item, then Merge the night in the nightly card.", source: "dream/2026-05-01" }],
      dedupeKey: "touch:dream/2026-05-01:concepts/acme-pricing.md",
    }).item;
    const night = await runNightly("manual", deps({ settings: importOnly() }));
    expect(night).toMatchObject({ status: "merged" });
    expect(night!.summary).toMatchObject({ gate: { touched: ["concepts/acme-pricing.md"] }, putBack: [{ path: "concepts/acme-pricing.md", reason: "verified" }] });
    expect(page("concepts/acme-pricing.md")).toBe(onMain);
    expect(page("concepts/acme-catalogue.md")).toMatch(/12 EUR/);
    const [item, ...more] = waiting("verified-touch");
    expect(more).toEqual([]);
    expect(item.id).toBe(old.id);
    expect(said(item)).not.toMatch(/[Mm]erge the night/);
    expect(said(item)).toMatch(/gate: The night of 2026-05-20 would have changed this verified page\. The page stays as it was verified/);
    expect(said(item)).toMatch(/nightly-removes: The blue widget costs 9 EUR per unit\./);
    expect(said(item)).toContain(`nightly-proposal: The blue widget costs 10 EUR per unit.: ${label}`);
  });

  // TASK-2180 B2: the owner verified a page, its document changed, and the night must neither take the change
  // silently nor skip it silently. TASK-4115: nor may it keep every other page waiting.
  it("a changed document behind a verified page: main keeps the page, one item says what is new, the other pages merge", async () => {
    await ensureVault();
    const s = importOnly();
    expect((await runNightly("manual", deps({ settings: s })))?.status).toBe("merged");
    const v = vaultDir();
    const pricing = (await readVaultSnapshot(v)).pages.find((p) => p.parsed.ok && p.parsed.frontmatter.sources.some((src) => src.endsWith("pricing.md")));
    if (!pricing?.parsed.ok) throw new Error("expected the pricing page");
    const fact = pricing.parsed.frontmatter.claims[0];
    // Review's "Keep this answer": the fact becomes verified by the owner.
    await verifyClaim({ claimId: fact.id, text: fact.text, by: "owner", page: pricing.path, vault: v });
    const onMain = page(pricing.path);

    const document = (text: string) => fs.writeFileSync(path.join(filesRoot, "Documents", "pricing.md"), `The blue widget costs 10 EUR per unit.\n\n${text}`);
    const night = (day: number) => runNightly("manual", deps({ settings: s, now: () => new Date(2026, 4, day, 3, 0) }));
    document("Addendum: orders over 100 units ship free.");
    fs.writeFileSync(path.join(filesRoot, "Documents", "shipping.md"), "Orders ship within three working days.");
    const first = await night(21);
    expect(first).toMatchObject({ status: "merged" });
    const summary = first!.summary as unknown as NightlySummary;
    expect(summary).toMatchObject({ held: [], gate: { touched: [pricing.path] }, putBack: [{ path: pricing.path, reason: "verified" }], reviewItems: { raised: 1 }, ingest: { status: "done", pages: 2 } });
    const job = getIngestJob((summary.ingest as { jobId: string }).jobId, v)!;
    expect(job.notes.join(" ")).toMatch(/1 page\(s\) you verified were updated from their changed documents, their verified facts kept as they are, on the night's copy only/);
    expect(page(pricing.path)).toBe(onMain);
    expect(page("concepts/acme-shipping.md")).toMatch(/three working days/);
    expect(page("index.md")).toContain("[[concepts/acme-shipping]]");
    expect(await branches()).toEqual(["main"]);
    const [item, ...more] = waiting("verified-touch");
    expect(more).toEqual([]);
    expect(item).toMatchObject({ runId: first!.id, pages: [pricing.path], claimId: null });
    expect(said(item)).toMatch(/source-changed: Its document .*pricing\.md changed\./);
    expect(said(item)).toMatch(/nightly-proposal: .*ship free.*: .*pricing\.md/);
    expect(said(item)).toMatch(/To take it, edit the page, or add the new facts to it and verify them\./);
    expect(said(item)).not.toMatch(/[Mm]erge the night/);

    // The document counts as read: a quiet night asks nothing, and a further change joins the item, the first one's facts kept.
    expect((await night(22))?.status).toBe("nothing");
    document("Addendum: returns are free for 30 days.");
    expect((await night(23))!.summary).toMatchObject({ putBack: [{ path: pricing.path }], reviewItems: { raised: 0 } });
    expect(waiting("verified-touch").map((i) => i.id)).toEqual([item.id]);
    const [joined] = waiting("verified-touch");
    expect(said(joined)).toMatch(/returns are free/);
    expect(said(joined)).toMatch(/ship free/);
    expect(said(joined).match(/The page stays as it was verified/g)).toHaveLength(1);

    // Dismissed, it is asked again only when the document says something new.
    await resolveReviewItem(item.id, { action: "dismiss" }, { by: "owner", vault: v });
    document("Addendum: gift wrapping costs 2 EUR.");
    expect((await night(24))!.summary).toMatchObject({ reviewItems: { raised: 1 } });
    expect(waiting("verified-touch")).toHaveLength(1);
    expect(page(pricing.path)).toBe(onMain);
  });

  /** The writer, but `big.md` becomes a NEW entity page past its cap, one of its facts at odds with the catalogue's. */
  const BIG_FACTS = ["The blue widget costs 99 EUR per unit.", ...Array.from({ length: 11 }, (_, i) => `Fact ${i + 1} of the big document: ${"Acme widgets are blue and round. ".repeat(6)}`.trim())];
  const withBig: FlashClient = {
    model: client.model,
    async complete(request) {
      const answer = await client.complete(request);
      const items = readWriterItems(request.user);
      if (!items || readJudgeItems(request.user)) return answer;
      const cards = JSON.parse(answer.text) as Array<Record<string, unknown>>;
      items.forEach((it, at) => {
        if (it.path.endsWith("big.md")) Object.assign(cards[at], { type: "entity", title: "Big", details: `Only the prose says teal. ${"Big details. ".repeat(80)}`, facts: BIG_FACTS.map((fact) => ({ fact, confidence: 0.7 })) });
      });
      return { ...answer, text: JSON.stringify(cards) };
    },
  };

  it("a new bad page is left out, with its index line and its contradictions; its facts are in the item", async () => {
    await ensureVault();
    fs.writeFileSync(path.join(filesRoot, "Documents", "big.md"), "The big document.");
    const s = importOnly();
    const run = await runNightly("manual", deps({ client: withBig, settings: { ...s, contradictions: { ...s.contradictions, enabled: true } } }));
    expect(run).toMatchObject({ status: "merged" });
    expect(run!.summary).toMatchObject({ putBack: [{ path: "entities/big.md", reason: "lint", rule: "atomic-too-long" }], held: [] });
    expect((await readVaultSnapshot()).pages.map((p) => p.path).sort()).toEqual(["concepts/acme-catalogue.md", "concepts/acme-pricing.md"]);
    expect(page("index.md")).not.toMatch(/entities\/big/);
    expect(page("index.md")).toContain("[[concepts/acme-pricing]]");
    const [item, ...more] = waiting("lint");
    expect(more).toEqual([]);
    expect(said(item)).toMatch(/The new page was left out/);
    for (const fact of BIG_FACTS) expect(said(item)).toContain(fact);
    // What no fact line says is in the commit the item names.
    const [, commit] = /source: The whole text is in the wiki's history: commit ([0-9a-f]{12}) took it out again\.: .*big\.md/.exec(said(item)) ?? [];
    expect((await vaultDiff({ to: commit, path: "entities/big.md" })).diff).toMatch(/^-.*Only the prose says teal/m);

    // The two pages that landed still disagree; what only the left-out page said is no question any more.
    const open = listReviewItems(vaultDir(), { kind: "contradiction" }).items;
    expect(open).toHaveLength(1);
    expect(open[0].pages.sort()).toEqual(["concepts/acme-catalogue.md", "concepts/acme-pricing.md"]);
    const closed = listReviewItems(vaultDir(), { kind: "contradiction", status: "resolved" }).items;
    expect(closed.length).toBeGreaterThan(0);
    for (const c of closed) expect(c).toMatchObject({ resolution: { by: "auto", action: "dismiss" }, pages: expect.arrayContaining(["entities/big.md"]) });
    expect((run!.summary as unknown as NightlySummary).reviewItems.raised).toBe(2);
  });

  it("a question about a left-out page's fact stays open when main says that very fact by then", async () => {
    await ensureVault();
    fs.writeFileSync(path.join(filesRoot, "Documents", "big.md"), "The big document.");
    const s = importOnly();
    let written = false;
    // While the night runs, a person writes the page's price on a page of main's own.
    const night: FlashClient = {
      ...withBig,
      async complete(request) {
        if (!written && readJudgeItems(request.user)) {
          written = true;
          const big = (await readVaultSnapshot(worktreePath(vaultDir()))).pages.find((p) => p.path === "entities/big.md");
          const price = big?.parsed.ok && big.parsed.frontmatter.claims.find((c) => c.text === BIG_FACTS[0]);
          if (!price) throw new Error("expected the big page's price");
          await vaultOperation("edit: by hand", (tx) => tx.write("concepts/blue.md", pageText({ title: "Blue", claims: [price] }, "Acme blue.\n")));
        }
        return withBig.complete(request);
      },
    };
    const run = await runNightly("manual", deps({ client: night, settings: { ...s, contradictions: { ...s.contradictions, enabled: true } } }));
    expect(run).toMatchObject({ status: "merged", summary: { putBack: [{ path: "entities/big.md" }] } });
    const about = (status: "open" | "resolved") => listReviewItems(vaultDir(), { kind: "contradiction", status }).items.filter((i) => i.pages.includes("entities/big.md"));
    expect(about("open").length).toBeGreaterThan(0);
    for (const i of about("open")) expect(i.candidates.map((c) => c.text)).toContain(BIG_FACTS[0]);
    expect(about("resolved")).toEqual([]);
  });

  /** The import, with `during` run once while the model is asked: what else happens to the vault that night. */
  const meanwhile = (during: () => Promise<unknown>): FlashClient => {
    let ran = false;
    return {
      model: client.model,
      async complete(request) {
        if (!ran) {
          ran = true;
          await during();
        }
        return client.complete(request);
      },
    };
  };

  it("a verified fact the night changes stays; keeping the night's answer in Review writes it on the page", async () => {
    await ensureVault();
    const fact = claim("acme-sales/terms/net", "Acme Widgets Ltd pays suppliers within 30 days.", { status: "verified", verified: { at: "2026-05-01T00:00:00.000Z", by: "owner" } });
    const terms = (text: string) => pageText({ title: "Terms", claims: [{ ...fact, text }] }, "Acme terms.\n");
    await vaultOperation("seed: terms", (tx) => tx.write("concepts/terms.md", terms(fact.text)));
    const night = meanwhile(() => vaultOperation("night: terms", (tx) => tx.write("concepts/terms.md", terms("Acme Widgets Ltd pays suppliers within 45 days.")), { vault: worktreePath(vaultDir()) }));
    expect(await runNightly("manual", deps({ client: night, settings: importOnly() }))).toMatchObject({ status: "merged", summary: { putBack: [{ path: "concepts/terms.md", reason: "verified" }], reviewItems: { raised: 1 } } });
    expect(page("concepts/terms.md")).toBe(terms(fact.text));
    const [item] = waiting("verified-touch");
    expect(item).toMatchObject({ claimId: fact.id, candidates: [{ text: fact.text }, { text: "Acme Widgets Ltd pays suppliers within 45 days." }] });
    await resolveReviewItem(item.id, { action: "pick", candidate: 1 }, { by: "owner" });
    expect(page("concepts/terms.md")).toMatch(/within 45 days/);
  });

  it("a later night's other answer joins the item that waits as its last one; those before it keep their numbers", async () => {
    await ensureVault();
    const fact = claim("acme-sales/terms/net", "Acme Widgets Ltd pays suppliers within 30 days.", { status: "verified", verified: { at: "2026-05-01T00:00:00.000Z", by: "owner" } });
    const says = (days: string) => `Acme Widgets Ltd pays suppliers within ${days} days.`;
    const terms = (text: string) => pageText({ title: "Terms", claims: [{ ...fact, text }] }, "Acme terms.\n");
    await vaultOperation("seed: terms", (tx) => tx.write("concepts/terms.md", terms(fact.text)));
    const seen: string[][] = [];
    for (const [i, days] of ["45", "60", "45"].entries()) {
      // A new document each night, so that the model is asked.
      fs.writeFileSync(path.join(filesRoot, "Documents", `note-${i}.md`), `The office number ${i} has a green door.`);
      const night = meanwhile(() => vaultOperation("night: terms", (tx) => tx.write("concepts/terms.md", terms(says(days))), { vault: worktreePath(vaultDir()) }));
      expect(await runNightly("manual", deps({ client: night, settings: importOnly(), now: () => new Date(2026, 4, 20 + i, 3, 0) }))).toMatchObject({ summary: { putBack: [{ path: "concepts/terms.md", reason: "verified" }], reviewItems: { raised: i === 0 ? 1 : 0 } } });
      expect(waiting("verified-touch")).toHaveLength(1);
      seen.push(waiting("verified-touch")[0].candidates.map((c) => c.text));
    }
    expect(seen).toEqual([[fact.text, says("45")], [fact.text, says("45"), says("60")], [fact.text, says("45"), says("60")]]);
    await resolveReviewItem(waiting("verified-touch")[0].id, { action: "pick", candidate: 2 }, { by: "owner" });
    expect(page("concepts/terms.md")).toMatch(/within 60 days/);
  });

  // `status: verified` with no stamp is a person's hand edit: as much theirs as a stamped fact.
  it("a fact a person marked verified by hand, with no stamp, stays when the night changes its page or removes it", async () => {
    await ensureVault();
    const label = sourceLabel(path.join(filesRoot, "Documents", "pricing.md"));
    const price = claim("acme-sales/acme-pricing/old", "The blue widget costs 9 EUR per unit.", { status: "verified" });
    const fact = claim("acme-sales/terms/net", "Acme Widgets Ltd pays suppliers within 30 days.", { status: "verified" });
    const terms = (extra: object) => pageText({ title: "Terms", ...extra }, "Acme terms.\n");
    await vaultOperation("seed: by hand", async (tx) => {
      await tx.write("concepts/acme-pricing.md", pageText({ title: "Acme pricing", sources: [label], claims: [price] }));
      await tx.write("concepts/terms.md", terms({ claims: [fact] }));
      await tx.write("index.md", "# Index\n\n- [[concepts/acme-pricing]]\n- [[concepts/terms]]\n");
    });
    const onMain = [page("concepts/acme-pricing.md"), page("concepts/terms.md")];
    const night = meanwhile(() => vaultOperation("night: terms", (tx) => tx.write("concepts/terms.md", terms({ retiredClaimIds: [fact.id] })), { vault: worktreePath(vaultDir()) }));
    const run = await runNightly("manual", deps({ client: night, settings: importOnly() }));
    expect(run).toMatchObject({
      status: "merged",
      summary: { held: [], putBack: [{ path: "concepts/acme-pricing.md", reason: "verified" }, { path: "concepts/terms.md", reason: "verified" }], reviewItems: { raised: 2 } },
    });
    expect([page("concepts/acme-pricing.md"), page("concepts/terms.md")]).toEqual(onMain);
    expect(page("concepts/acme-catalogue.md")).toMatch(/12 EUR/);
    expect(readRetiredLedger(vaultDir())).toEqual([]);

    const items = waiting("verified-touch");
    expect(items).toHaveLength(2);
    // The import kept the fact on the night's copy, so its item is about the page and what the document adds.
    const pricing = items.find((i) => i.pages[0] === "concepts/acme-pricing.md")!;
    expect(pricing.claimId).toBeNull();
    expect(said(pricing)).toContain(`nightly-proposal: The blue widget costs 10 EUR per unit.: ${label}`);
    expect(said(pricing)).not.toMatch(/nightly-removes/);
    const removed = items.find((i) => i.pages[0] === "concepts/terms.md")!;
    expect(removed).toMatchObject({ claimId: fact.id, candidates: [{ text: fact.text }] });
    expect(said(removed)).toMatch(/would have removed this verified fact/);

    // Nor does the summaries pass write on such a page only to have it put back and asked about every night.
    expect((await quietNight(21))!.summary).toMatchObject({ gate: { touched: [] }, putBack: [], reviewItems: { raised: 0 } });
    expect([page("concepts/acme-pricing.md"), page("concepts/terms.md")]).toEqual(onMain);
  });

  /** An item as a night before TASK-4115 raised it, under a key that names its branch, and a person dismissed. */
  const dismissedOld = async (day: number, rest: string, item: { kind: "lint" | "verified-touch"; pages: string[]; claimId?: string; candidates?: ReviewItem["candidates"]; evidence: ReviewItem["evidence"] }) => {
    const branch = `dream/2026-05-0${day}`;
    const evidence = item.evidence.map((e) => ({ source: branch, ...e }));
    const { id } = addReviewItem(vaultDir(), { ...item, evidence, dedupeKey: `${item.kind === "lint" ? "lint" : "touch"}:${branch}:${rest}` }).item;
    await resolveReviewItem(id, { action: "dismiss" }, { by: "owner" });
    return id;
  };
  const all = (kind: "lint" | "verified-touch") => listReviewItems(vaultDir(), { kind, status: "all" }).items;

  it("a rule dismissed under old keys that name a branch is not raised again; what a document says new after that is", async () => {
    await ensureVault();
    const BIG = "entities/big.md";
    const old: string[] = [];
    for (const day of [1, 2, 3]) old.push(await dismissedOld(day, `atomic-too-long:${BIG}`, { kind: "lint", pages: [BIG], evidence: [{ kind: "lint", verdict: "atomic-too-long", note: "entity pages hold one thing", page: BIG }] }));
    const big = (text: string) => fs.writeFileSync(path.join(filesRoot, "Documents", "big.md"), text);
    const night = (day: number, asked: FlashClient = withBig) => runNightly("manual", deps({ client: asked, settings: importOnly(), now: () => new Date(2026, 4, day, 3, 0) }));
    const outcome = { putBack: [{ path: BIG, reason: "lint", rule: "atomic-too-long" }] };
    big("The big document.");
    expect(await night(20)).toMatchObject({ status: "merged", summary: { ...outcome, reviewItems: { raised: 0 } } });
    expect(all("lint").map((i) => i.id).sort()).toEqual([...old].sort());
    // What that night would have written is not lost: the dismissed item holds it.
    expect(all("lint").filter((i) => said(i).includes(BIG_FACTS[11]))).toHaveLength(1);
    big("The big document, saved once more.");
    expect(await night(21)).toMatchObject({ status: "merged", summary: { ...outcome, reviewItems: { raised: 0 } } });
    expect(all("lint")).toHaveLength(3);

    // The other two old dismissals do not answer for a fact nobody has seen.
    big("The big document, with news.");
    const news: FlashClient = { model: client.model, complete: async (request) => { const a = await withBig.complete(request); return { ...a, text: a.text.replace("Fact 11 of", "News in") }; } };
    expect(await night(22, news)).toMatchObject({ status: "merged", summary: { ...outcome, reviewItems: { raised: 1 } } });
    expect(waiting("lint")).toHaveLength(1);
    expect(said(waiting("lint")[0])).toMatch(/News in the big document/);
  });

  it.each([
    ["the same document", "pricing.md", 0],
    ["another document", "catalogue.txt", 1],
  ] as const)("a verified page dismissed under an old key is asked about again only when another document changes it: %s", async (_name, named, raised) => {
    await ensureVault();
    const rel = "concepts/acme-pricing.md";
    const label = (file: string) => sourceLabel(path.join(filesRoot, "Documents", file));
    const price = claim("acme-sales/acme-pricing/old", "The blue widget costs 9 EUR per unit.", { status: "verified", verified: { at: "2026-05-01T00:00:00.000Z", by: "owner" } });
    await vaultOperation("seed: verified", (tx) => tx.write(rel, pageText({ title: "Acme pricing", sources: [label("pricing.md")], claims: [price] })));
    const id = await dismissedOld(1, rel, {
      kind: "verified-touch",
      pages: [rel],
      evidence: [
        { kind: "gate", note: "The nightly branch dream/2026-05-01 changes this verified page." },
        { kind: "source-changed", note: `Its document ${label(named)} changed.`, source: label(named) },
        { kind: "nightly-proposal", note: "The blue widget costs 8 EUR per unit." },
      ],
    });
    const run = await runNightly("manual", deps({ settings: importOnly() }));
    expect(run).toMatchObject({ status: "merged", summary: { putBack: [{ path: rel, reason: "verified" }], reviewItems: { raised } } });
    expect(waiting("verified-touch")).toHaveLength(raised);
    expect(all("verified-touch")).toHaveLength(1 + raised);
    expect(said(all("verified-touch").find((i) => i.id === id)!).includes("costs 10 EUR")).toBe(raised === 0);
  });

  it.each([
    ["the same answer", "Acme Widgets Ltd pays suppliers within 45 days.", 0],
    ["another answer", "Acme Widgets Ltd pays suppliers within 60 days.", 1],
  ] as const)("a verified fact dismissed under an old key is asked about again only for another answer: %s", async (_name, then, raised) => {
    await ensureVault();
    const rel = "concepts/terms.md";
    const fact = claim("acme-sales/terms/net", "Acme Widgets Ltd pays suppliers within 30 days.", { status: "verified", verified: { at: "2026-05-01T00:00:00.000Z", by: "owner" } });
    const terms = (text: string) => pageText({ title: "Terms", claims: [{ ...fact, text }] }, "Acme terms.\n");
    await vaultOperation("seed: terms", (tx) => tx.write(rel, terms(fact.text)));
    await dismissedOld(1, fact.id, {
      kind: "verified-touch",
      claimId: fact.id,
      pages: [rel],
      candidates: [{ text: fact.text, page: rel, claimId: fact.id, evidence: [] }, { text: then, page: rel, evidence: [] }],
      evidence: [{ kind: "gate", note: "The nightly branch dream/2026-05-01 changes this verified page." }],
    });
    const night = meanwhile(() => vaultOperation("night: terms", (tx) => tx.write(rel, terms("Acme Widgets Ltd pays suppliers within 45 days.")), { vault: worktreePath(vaultDir()) }));
    expect(await runNightly("manual", deps({ client: night, settings: importOnly() }))).toMatchObject({ status: "merged", summary: { putBack: [{ path: rel }], reviewItems: { raised } } });
    expect(page(rel)).toBe(terms(fact.text));
    expect(waiting("verified-touch")).toHaveLength(raised);
  });

  it("a put-back that breaks another page puts that one back too, and the ids only it retired are active again", async () => {
    await ensureVault();
    await seedLong();
    const moved = claim("acme-sales/terms/net", "Acme Widgets Ltd pays suppliers within 30 days.");
    const [long, terms, index] = [page(LONG), page("concepts/terms.md"), page("index.md")];
    const night = meanwhile(async () => {
      const wt = worktreePath(vaultDir());
      // The night's version of the long page retires its claim; its version of Terms, too long now, gives its own to a new page.
      await vaultOperation("night: retire", (tx) => tx.write(LONG, pageText({ type: "entity", title: "Long", retiredClaimIds: ["acme-sales/long/fact"] }, `A long page.\n\n${"Acme widgets. ".repeat(260)}\n`)), { vault: wt });
      await vaultOperation("night: move", async (tx) => {
        await tx.write("concepts/terms.md", pageText({ title: "Terms" }, `Acme terms.\n\n${"Acme terms. ".repeat(1100)}\n`));
        await tx.write("concepts/payment.md", pageText({ title: "Payment", claims: [moved] }, "Acme payment terms.\n"));
      }, { vault: wt });
      // By day, on main, something else was retired: that stands.
      recordRetired(vaultDir(), [{ id: "acme-sales/gone/by-day", page: "concepts/gone.md" }]);
    });
    const run = await runNightly("manual", deps({ client: night, settings: importOnly() }));
    expect(run).toMatchObject({ status: "merged" });
    expect((run!.summary as unknown as NightlySummary).putBack).toEqual([
      { path: "concepts/terms.md", reason: "lint", rule: "page-too-long" },
      { path: LONG, reason: "lint", rule: "atomic-too-long" },
      { path: "concepts/payment.md", reason: "lint", rule: "claim-id-collision" },
    ]);
    expect([page(LONG), page("concepts/terms.md")]).toEqual([long, terms]);
    expect(fs.existsSync(path.join(vaultDir(), "concepts", "payment.md"))).toBe(false);
    expect(page("index.md").startsWith(index.trimEnd())).toBe(true);
    expect(page("concepts/acme-pricing.md")).toMatch(/10 EUR/);

    expect(readRetiredLedger(vaultDir())).toEqual(["acme-sales/gone/by-day"]);
    const report = lintVault(await readVaultSnapshot(), { ledgerRetired: readRetiredLedger(vaultDir()) });
    expect(report.findings.filter((f) => f.blocksCommit)).toEqual([]);
    await vaultOperation("edit: long page", (tx) => tx.write(LONG, long.replace("title: Long", "title: Longer")));
  });

  it("an answer a person settled on main while the night ran raises nothing about the branch's older copy", async () => {
    await ensureVault();
    const terms = (extra: object) => pageText({ title: "Terms", ...extra }, "Acme terms.\n");
    await vaultOperation("seed: terms", (tx) => tx.write("concepts/terms.md", terms({ claims: [claim("acme-sales/terms/net")] })));
    const night = meanwhile(() => vaultOperation("verify: by day", (tx) => tx.write("concepts/terms.md", terms({ retiredClaimIds: ["acme-sales/terms/net"] }))));
    expect(await runNightly("manual", deps({ client: night, settings: importOnly() }))).toMatchObject({ status: "merged", summary: { putBack: [], reviewItems: { raised: 0 } } });
    expect(waiting("lint")).toEqual([]);
    expect(page("concepts/terms.md")).toBe(terms({ retiredClaimIds: ["acme-sales/terms/net"] }));
    expect(readRetiredLedger(vaultDir())).toEqual(["acme-sales/terms/net"]);
  });

  it("a merged result that breaks a blocking rule still stops the night: main as it was, the branch kept, Merge once it is settled", async () => {
    await ensureVault();
    await seedLong();
    const long = page(LONG);
    // By day a page lands on main with the very claim id the night gives its new page.
    const id = makeClaimId("acme-sales", slugify("Acme pricing", 48), slugify("The blue widget costs 10 EUR per unit.", 48));
    const s = importOnly();
    const night = meanwhile(() => vaultOperation("ingest: by day", (tx) => tx.write("concepts/by-day.md", pageText({ title: "By day", claims: [claim(id, "The blue widget costs 11 EUR per unit.")] }))));
    const run = await runNightly("manual", deps({ client: night, settings: { ...s, summaries: { ...s.summaries, enabled: true } } }));
    expect(run).toMatchObject({ status: "held", branch: "dream/2026-05-20" });
    const summary = run!.summary as unknown as NightlySummary;
    expect(summary).toMatchObject({ held: ["merge"], merged: false, putBack: [{ path: LONG, rule: "atomic-too-long" }] });
    expect(summary.notes.join(" ")).toMatch(/The night was not merged: the merged result breaks a rule \(claim-id-collision/);
    expect((await headCommit(vaultDir()))!.subject).toBe("ingest: by day");
    expect((await git(vaultDir(), ["status", "--porcelain"])).stdout.trim()).toBe("");
    expect(fs.existsSync(path.join(vaultDir(), "concepts", "acme-pricing.md"))).toBe(false);
    expect(await branches()).toEqual(["dream/2026-05-20", "main"]);
    expect(fs.existsSync(worktreePath(vaultDir()))).toBe(false);

    await expect(mergeHeldNight("dream/2026-05-20")).rejects.toMatchObject({ code: "open_items" });
    for (const item of waiting("lint")) await resolveReviewItem(item.id, { action: "dismiss" }, { by: "owner" });
    await expect(mergeHeldNight("dream/2026-05-20")).rejects.toMatchObject({ code: "not_merged" });
    await vaultOperation("delete: concepts/by-day.md", (tx) => tx.remove("concepts/by-day.md"));
    // A night that merged earlier the same day had the same branch name.
    const earlier = { merged: true, mergeCommit: "a".repeat(40), mergedPages: 7 };
    insertRun(vaultDir(), { id: "run-00000000ea51", kind: "nightly", branch: "dream/2026-05-20", status: "merged", trigger: "schedule", startedAt: "2026-05-19T22:00:00.000Z", finishedAt: "2026-05-19T22:01:00.000Z", usdEstimate: 0, summary: earlier });
    const merged = await mergeHeldNight("dream/2026-05-20");
    expect(merged.changed).toContain("concepts/acme-pricing.md");
    expect(listNightlyRuns().find((r) => r.id === "run-00000000ea51")!.summary).toEqual(earlier);
    expect(page(LONG)).toBe(long);
    expect(await branches()).toEqual(["main"]);
    expect(listNightlyRuns()[0]).toMatchObject({ status: "merged", summary: { mergedPages: merged.changed.filter((p) => p !== "index.md").length } });
    await expect(mergeHeldNight("dream/2026-05-20")).rejects.toBeInstanceOf(HeldNightError);
  });

  it("a night whose judge failed is not the full comparison: the next night judges its pairs and raises the item", async () => {
    await ensureVault();
    // The judge answers prose with no verdict; the writer still works, so the pages land on main.
    const brokenJudge: FlashClient = {
      model: "deepseek-v4-flash",
      async complete(request) {
        if (readJudgeItems(request.user)) return { text: "I could not decide.", model: "deepseek-v4-flash", usage: { promptTokens: 100, completionTokens: 5, cacheHitTokens: 0 } };
        return client.complete(request);
      },
    };
    const first = await runNightly("schedule", deps({ client: brokenJudge }));
    expect(first?.status).toBe("merged");
    const s1 = first!.summary as unknown as NightlySummary;
    expect(s1.contradictions.queried).toBeGreaterThan(0);
    expect(s1.contradictions.deferredPairs).toBeGreaterThan(0);
    expect(s1.contradictions.complete).toBe(false);
    expect(s1.notes.join(" ")).toMatch(/judged next pass/);
    expect(readDeferredClaims(vaultDir()).size).toBeGreaterThan(0);
    expect(fullComparisonDone(vaultDir())).toBe(false);
    expect(listReviewItems(vaultDir(), { kind: "contradiction" }).items).toEqual([]);

    // The next night changes no page (the same documents are skipped), and still judges what was owed.
    const second = await runNightly("schedule", deps({ now: () => new Date(2026, 4, 21, 3, 0) }));
    const s2 = second!.summary as unknown as NightlySummary;
    expect(s2.contradictions.skipped).toBeNull();
    expect(s2.contradictions.queried).toBeGreaterThan(0);
    expect(s2.contradictions.findings).toBe(1);
    expect(s2.contradictions.deferredPairs).toBe(0);
    expect(s2.contradictions.complete).toBe(true);
    expect(listReviewItems(vaultDir(), { kind: "contradiction" }).items).toHaveLength(1);
    expect(readDeferredClaims(vaultDir()).size).toBe(0);
    expect(fullComparisonDone(vaultDir())).toBe(true);

    // Now the nights are scoped: a quiet one compares nothing.
    const third = await runNightly("schedule", deps({ now: () => new Date(2026, 4, 22, 3, 0) }));
    const s3 = third!.summary as unknown as NightlySummary;
    expect(s3.contradictions).toMatchObject({ queried: 0, carried: 0, skipped: "nothing_to_compare" });
  });

  it("compares what reached main by day: the scope is everything changed since the last finished comparison", async () => {
    await ensureVault();
    // The structure pass would keep the domain hub's open review items current, a commit of its own; this is about the comparison's scope.
    const quiet = settings({ structure: { ...defaultSettings().structure, enabled: false }, summaries: { ...defaultSettings().summaries, enabled: false } });
    const first = await runNightly("schedule", deps({ settings: quiet }));
    expect((first!.summary as unknown as NightlySummary).contradictions.complete).toBe(true);
    const mark = readComparedThrough(vaultDir());
    const items = () => listReviewItems(vaultDir(), { kind: "contradiction" }).items;
    expect(items()).toHaveLength(1);

    // By day: Add documents (or an edit) commits straight to main, not to a dream branch.
    await vaultOperation("ingest: 1 document", async (tx) => {
      await tx.write("concepts/daytime-price.md", pageText({ title: "Daytime price", claims: [claim("acme-sales/daytime-price/blue", "The blue widget costs 15 EUR per unit.")] }));
    });
    // An offline night compares nothing and does not move the mark.
    const offline = await runNightly("schedule", deps({ settings: quiet, online: async () => false, now: () => new Date(2026, 4, 21, 3, 0) }));
    expect((offline!.summary as unknown as NightlySummary).contradictions.skipped).toBe("offline");
    expect(readComparedThrough(vaultDir())).toBe(mark);

    // The next night ingests nothing new (its branch changes nothing), and still compares the daytime page.
    const second = await runNightly("schedule", deps({ settings: quiet, now: () => new Date(2026, 4, 22, 3, 0) }));
    const s2 = second!.summary as unknown as NightlySummary;
    expect(s2.commits).toBe(0);
    expect(s2.contradictions.queried).toBe(1);
    expect(s2.contradictions.findings).toBeGreaterThan(0);
    expect(s2.notes.join(" ")).toMatch(/1 page\(s\) changed since the last comparison outside this night's branch were compared too/);
    expect(items().filter((i) => i.pages.includes("concepts/daytime-price.md")).length).toBeGreaterThan(0);
    expect(mark).toMatch(/^[0-9a-f]{40}$/);
    const after = readComparedThrough(vaultDir());
    expect(after).not.toBe(mark);
    expect(after).toBe((await headCommit(vaultDir()))!.sha);

    // Compared once is compared: the night after is quiet again.
    const third = await runNightly("schedule", deps({ settings: quiet, now: () => new Date(2026, 4, 23, 3, 0) }));
    expect((third!.summary as unknown as NightlySummary).contradictions).toMatchObject({ queried: 0, skipped: "nothing_to_compare" });
  });

  it("compares every claim when the recorded comparison's commit is gone", async () => {
    await ensureVault();
    await runNightly("schedule", deps());
    withStateDb(vaultDir(), (db) => db.prepare("UPDATE pass_state SET value = ? WHERE key = 'compared_through'").run("0".repeat(40)));
    const second = await runNightly("schedule", deps({ now: () => new Date(2026, 4, 21, 3, 0) }));
    const s2 = second!.summary as unknown as NightlySummary;
    expect(s2.contradictions.queried).toBe(s2.contradictions.claims);
    expect(s2.contradictions.queried).toBeGreaterThan(0);
    expect(readComparedThrough(vaultDir())).toBe((await headCommit(vaultDir()))!.sha);
  });

  it("never hands git a recorded mark that is no commit id, and compares every claim instead", async () => {
    await ensureVault();
    await runNightly("schedule", deps());
    for (const bad of ["HEAD", "--all", "main~1", "0123456789abcdef", ""]) {
      withStateDb(vaultDir(), (db) => db.prepare("UPDATE pass_state SET value = ? WHERE key = 'compared_through'").run(bad));
      expect(readComparedThrough(vaultDir())).toBeNull();
    }
    const second = await runNightly("schedule", deps({ now: () => new Date(2026, 4, 21, 3, 0) }));
    const s2 = second!.summary as unknown as NightlySummary;
    expect(s2.contradictions.queried).toBe(s2.contradictions.claims);
    expect(readComparedThrough(vaultDir())).toMatch(/^[0-9a-f]{40}$/);
  });

  it("an offline night does not count as the full comparison", async () => {
    await ensureVault();
    await runNightly("schedule", deps({ online: async () => false }));
    expect(fullComparisonDone(vaultDir())).toBe(false);
  });

  it("checks the golden questions against main once the night is merged, under the night's run", async () => {
    await ensureVault();
    await addGoldenQuestion({ question: "What does the blue widget cost?", expected: "10 EUR per unit", domain: "acme-sales" }, { domains: [] });
    const asked: string[] = [];
    const withGolden: FlashClient = {
      model: client.model,
      async complete(request) {
        const golden = readGoldenItems(request.user);
        if (!golden) return client.complete(request);
        asked.push(...golden.map((g) => g.question));
        const text = JSON.stringify(golden.map((g) => ({ i: g.i, verdict: stubGoldenVerdict(g.expected, g.facts), why: "fake" })));
        return { text, model: client.model, usage: { promptTokens: 80, completionTokens: 10, cacheHitTokens: 0 } };
      },
    };
    const search = vi.fn(async () => []);
    const run = await runNightly("manual", deps({ client: withGolden, goldenSearch: search }));
    expect(run?.status).toBe("merged");
    const summary = run!.summary as unknown as NightlySummary;
    // The night's own import is on main by then: the wiki answers with it.
    expect(summary.golden).toMatchObject({ scoreId: run!.id, tally: { asked: 1, correct: 1, percent: 100 }, capped: 0, calls: 1, regressions: [] });
    expect(asked).toEqual(["What does the blue widget cost?"]);
    expect(search).toHaveBeenCalledTimes(1);
    expect((await goldenStatus()).last).toMatchObject({ runId: run!.id, percent: 100 });
  });

  it("skips the golden check offline or when it is switched off, and says why", async () => {
    await ensureVault();
    await addGoldenQuestion({ question: "What does the blue widget cost?", expected: "10 EUR", domain: "acme-sales" }, { domains: [] });
    const offline = await runNightly("schedule", deps({ online: async () => false }));
    expect((offline!.summary as unknown as NightlySummary).golden).toEqual({ skipped: "offline" });
    const off = await runNightly("schedule", deps({ online: async () => false, settings: { ...settings(), golden: { enabled: false, maxQuestions: 50 } } }));
    expect((off!.summary as unknown as NightlySummary).golden).toEqual({ skipped: "disabled" });
    expect((await goldenStatus()).last).toBeNull();
  });

  it("a spent ClawBox AI allowance stops each model step after one call, recorded as 'allowance spent'; the next night takes what waited", async () => {
    await ensureVault();
    await vaultOperation("seed: prices", async (tx) => {
      await tx.write("concepts/price-list.md", pageText({ type: "concept", title: "Price list", domain: "acme-sales", claims: [claim("acme-sales/price-list/widget", "The blue widget costs 10 EUR per unit.")] }, "Price list.\n"));
      await tx.write("concepts/catalogue.md", pageText({ type: "concept", title: "Catalogue", domain: "acme-sales", claims: [claim("acme-sales/catalogue/widget", "The blue widget costs 12 EUR per unit.")] }, "Catalogue.\n"));
    });
    await addGoldenQuestion({ question: "What does the blue widget cost?", expected: "10 EUR per unit", domain: "acme-sales" }, { domains: [] });
    const RESET = "2026-05-23T00:00:00.000Z";
    const asked: string[] = [];
    const spent: FlashClient = {
      model: client.model,
      async complete(request) {
        asked.push(readJudgeItems(request.user) ? "judge" : readGoldenItems(request.user) ? "golden" : readWriterItems(request.user) ? "writer" : "summaries");
        throw new FlashCallError("allowance", "ClawBox AI's weekly allowance is used up.", 429, null, { kind: "weekly", resetAt: RESET, message: null });
      },
    };
    const run = await runNightly("schedule", deps({ client: spent, goldenSearch: async () => [] }));
    expect(run?.status).not.toBe("failed");
    const summary = run!.summary as unknown as NightlySummary;
    // One request a step, never retried.
    expect([...asked].sort()).toEqual(["golden", "judge", "summaries", "writer"]);
    expect(summary.allowance).toEqual({ kind: "weekly", resetAt: RESET, steps: ["ingest", "contradictions", "summaries", "golden"] });
    expect(summary.ingest).toMatchObject({ status: "interrupted", stopped: "allowance_spent", queued: 2, failed: 0, pages: 0 });
    expect(summary.contradictions).toMatchObject({ skipped: "allowance_spent", allowance: { kind: "weekly", resetAt: RESET }, judged: 0, complete: false });
    expect(summary.summaries).toMatchObject({ model: { skipped: "allowance_spent" } });
    expect(summary.golden).toEqual({ skipped: "allowance_spent" });
    const notes = summary.notes.join("\n");
    expect(notes).toMatch(/The ingest step stopped: ClawBox AI allowance spent, frees up at .+\. 2 document\(s\) wait for the next night\./);
    expect(notes).toMatch(/The summaries step stopped: ClawBox AI allowance spent, frees up at /);
    expect(notes).toMatch(/The judge stopped: ClawBox AI allowance spent, frees up at /);
    expect(notes).toMatch(/The golden-question judge stopped: ClawBox AI allowance spent, frees up at /);
    expect(fullComparisonDone(vaultDir())).toBe(false);
    expect(readDeferredClaims(vaultDir()).size).toBeGreaterThan(0);

    // Once it frees up, the next night writes the documents that waited and judges the pairs that were deferred.
    const next = await runNightly("schedule", deps({ now: () => new Date(2026, 4, 23, 3, 0), goldenSearch: async () => [] }));
    const after = next!.summary as unknown as NightlySummary;
    expect(after.allowance).toBeNull();
    expect(after.ingest).toMatchObject({ status: "done", pages: 2, failed: 0 });
    expect(after.contradictions.skipped).toBeNull();
    expect(after.contradictions.judged).toBeGreaterThan(0);
  });

  it("runs one pass at a time", async () => {
    await ensureVault();
    const first = await startNightly("manual", deps({ online: async () => false }));
    await expect(startNightly("manual", deps())).rejects.toBeInstanceOf(NightlyBusyError);
    await first.done;
    const next = await startNightly("manual", deps({ online: async () => false }));
    await next.done;
  });
});
