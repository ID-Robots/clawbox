import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor, within } from "@/tests/helpers/test-utils";
import PrimeRadiantApp from "@/components/PrimeRadiantApp";
import { I18nProvider, useT } from "@/lib/i18n";
import { OPEN_APP_EVENT } from "@/lib/ui-events";
import { PRIME_RADIANT_CHANGED_EVENT, prJson } from "@/components/prime-radiant-ui";
import { stubLocation } from "@/tests/helpers/session-switch";

/**
 * The Prime Radiant window over a fake set of its routes: the first open
 * creates the vault, and every tab reads and writes the route it is meant to.
 * Fixtures are synthetic company data only.
 *
 * `I18nProvider` loads its catalogue through a dynamic import, so the first
 * mount pays for that before a translated word is on screen (the Memory Shard
 * suite's reason for the same ceilings).
 */
vi.setConfig({ testTimeout: 20_000, hookTimeout: 20_000 });

const STATUS = {
  initialised: true,
  vault: { path: "/tmp/vault", pages: 2, invalidPages: 0, verifiedPages: 1, claims: 3, domains: ["sales"], truncated: false },
  git: { branch: "main", head: null, commits: 4 },
  plugin: { state: "wired", vault: "/tmp/vault" },
  lint: { errors: 0, warnings: 1, ok: true },
};

const FM = {
  type: "entity",
  title: "Acme Widgets Ltd",
  domain: "sales",
  owner: "sales-team",
  status: "stable",
  generated: { at: "2026-01-02T10:00:00.000Z", by: "flash" },
  verified: null,
  stale_after: null,
  sources: ["upload/batch-1/acme-overview.md"],
  privacy: "internal",
  checked_by: "flash",
  claims: [
    {
      id: "sales/acme-widgets/hq-city",
      text: "Acme Widgets Ltd is based in Springfield.",
      confidence: 0.9,
      status: "verified",
      updatedAt: "2026-01-02T10:00:00.000Z",
      evidence: [{ kind: "source", path: "upload/batch-1/acme-overview.md" }],
      verified: { at: "2026-01-03T10:00:00.000Z", by: "owner" },
    },
  ],
  retiredClaimIds: [],
};

const PAGE = {
  path: "entities/acme-widgets.md",
  valid: true,
  frontmatter: FM,
  errors: null,
  body: "Acme Widgets Ltd sells widgets.",
  summary: "Acme Widgets Ltd sells widgets.",
  verified: true,
  backlinks: ["concepts/widget-pricing.md"],
  links: [],
  inIndex: true,
  lint: { scope: ["entities/acme-widgets.md"], checked: 1, findings: [], errors: 0, warnings: 0, ok: true },
};

/** What the Map's graph route answers: the two pages, linked. */
const GRAPH = {
  revision: "f".repeat(40),
  truncated: false,
  nodes: [
    { id: "entities/acme-widgets.md", title: "Acme Widgets Ltd", domain: "sales", degree: 1, sources: 1 },
    { id: "concepts/widget-pricing.md", title: "Widget pricing", domain: "sales", degree: 1, sources: 0 },
  ],
  edges: [[0, 1, 1]],
};

const LIST_ENTRY = {
  path: "entities/acme-widgets.md", valid: true, title: "Acme Widgets Ltd", type: "entity", domain: "sales", owner: "sales-team",
  status: "stable", privacy: "internal", verified: true, claims: 1, summary: "Acme Widgets Ltd sells widgets.", bodyChars: 30, mtimeMs: 1,
};

const REVIEW_ITEM = {
  id: "rev-0123456789ab",
  kind: "contradiction",
  claimId: "sales/acme-widgets/employees",
  pages: ["entities/acme-widgets.md"],
  candidates: [
    { text: "Acme Widgets Ltd has 40 employees.", page: "entities/acme-widgets.md", claimId: "sales/acme-widgets/employees", evidence: [{ kind: "source", note: "2025 report" }] },
    { text: "Acme Widgets Ltd has 55 employees.", page: "concepts/widget-pricing.md", claimId: "sales/acme-widgets/headcount", evidence: [] },
  ],
  evidence: [{ kind: "judge", verdict: "contradiction" }],
  status: "open",
  createdAt: "2026-01-04T10:00:00.000Z",
  resolvedAt: null,
  resolution: null,
  runId: null,
};

const JOB_BASE = {
  kind: "folders", folders: ["~/acme-docs"], total: 3, done: 0, failed: 0, skipped: 0, duplicates: 0, pages: 0, commits: 0, calls: 0,
  usdEstimate: 0, createdAt: "2026-01-06T10:00:00.000Z", updatedAt: "2026-01-06T10:00:00.000Z", finishedAt: null, error: null, notes: [],
  retryOf: null, requeued: 0, deadLetter: 0,
  skips: { codeProject: 0, excludedFolder: 0, boilerplate: 0, temp: 0, machineText: 0, tooLarge: 0, unsupported: 0, verified: 0 },
};
const NO_SKIPS = JOB_BASE.skips;
/** What the fake preview route answers for the picked folders. */
const PREVIEW = {
  documents: 3,
  skips: { ...NO_SKIPS, codeProject: 2, boilerplate: 4, machineText: 1, unsupported: 12 },
  topFolders: [{ label: "~/acme-docs/contracts", documents: 2 }, { label: "~/acme-docs", documents: 1 }],
  codeProjects: ["~/acme-docs/site", "~/acme-docs/tools"],
  truncated: false,
  limit: 5000,
  notes: [],
};
const RUNNING_JOB = { ...JOB_BASE, id: "job-run", status: "running", phase: "write" };
const DEAD_JOB = { ...JOB_BASE, id: "job-dead", status: "done", phase: "done", done: 2, failed: 1, pages: 2, deadLetter: 1, finishedAt: "2026-01-05T10:00:00.000Z" };
/** A job a spent allowance stopped: nothing failed, three documents wait. */
const QUEUED_JOB = {
  ...JOB_BASE,
  id: "job-queued",
  status: "interrupted",
  phase: "done",
  queued: 3,
  error: "ClawBox AI allowance spent, frees up at Sat 00:00. The documents not written yet wait for the next run of these folders, or Retry, once it frees up.",
  finishedAt: "2026-01-05T10:00:00.000Z",
};

/** A job the owner stopped: one document written, two never reached wait. */
const STOPPED_JOB = {
  ...JOB_BASE,
  id: "job-stopped",
  status: "stopped",
  phase: "done",
  done: 1,
  pages: 1,
  queued: 2,
  error: "The ingest was stopped. The documents it did not reach wait for the next run of these folders, or Retry.",
  finishedAt: "2026-01-05T10:00:00.000Z",
};

/** A stand-in for the browser's EventSource: the test plays the server's frames. */
class FakeEventSource {
  static last: FakeEventSource | null = null;
  listeners = new Map<string, Array<(e: MessageEvent) => void>>();
  onerror: (() => void) | null = null;
  closed = false;
  constructor(readonly url: string) { FakeEventSource.last = this; }
  addEventListener(type: string, fn: (e: MessageEvent) => void) {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), fn]);
  }
  emit(type: string, data: unknown) {
    for (const fn of this.listeners.get(type) ?? []) fn(new MessageEvent(type, { data: JSON.stringify(data) }));
  }
  close() { this.closed = true; }
}

interface Call { url: string; method: string; body: unknown }

const GOLDEN_Q = {
  id: "gq-00000000000a", question: "What does the blue widget cost?", expected: "10 EUR", owner: "Иван Иванов", domain: "sales",
  claimId: null, page: "entities/acme-widgets.md", createdAt: "2026-01-02T10:00:00.000Z", updatedAt: "2026-01-02T10:00:00.000Z",
};
const GOLDEN_SCORE = {
  questions: 1,
  last: { id: "run-0123456789ab", runId: "run-0123456789ab", at: "2026-01-05T03:10:00.000Z", asked: 4, correct: 3, wrong: 1, missing: 0, stale: 0, failed: 0, percent: 75 },
  trend: [{ at: "2026-01-04T03:10:00.000Z", percent: 50 }, { at: "2026-01-05T03:10:00.000Z", percent: 75 }],
  change: 25,
};
const DAILY_OWNERS = {
  initialised: true, outbound: false, perOwner: 5, owner: null, language: null, questions: [],
  owners: [{ owner: "Иван Иванов", domains: ["sales"], pages: 2, language: "bg", waiting: 1 }],
};
const DAILY_MINE = {
  ...DAILY_OWNERS, owner: "Иван Иванов", language: "bg",
  questions: [{
    kind: "claim", owner: "Иван Иванов", domain: "sales", page: "entities/acme-widgets.md", title: "Acme Widgets Ltd", claimId: "sales/acme-widgets/hq-city",
    text: "Based in Springfield.", question: "Още ли е вярно? „Based in Springfield.“ (Acme Widgets Ltd)",
    answer: { tool: "prime_radiant_claim_verify", args: { id: "sales/acme-widgets/hq-city" } },
  }],
};
let goldenQuestions: unknown[];
/** A settings PUT the server refuses (the Questions tab's Checks). */
let refuseSettingsPut: boolean;

let status: Record<string, unknown>;
let calls: Call[];
let searchStatus: number;
let searchAnswer: Record<string, unknown>;
/** A held answer for `GET review?status=…`, released by the test. */
let reviewGate: Promise<void> | null;
let reviewItems: unknown[];
let nightlyRuns: unknown[];
/** The pass `GET nightly` says is running (a Run now sets it). */
let nightlyRunning: string | null;
const INGEST_COMMIT = { sha: "a".repeat(40), subject: "ingest: acme-overview.md", at: "2026-01-02T10:00:00.000Z", author: "Prime Radiant" };
let historyCommits: unknown[];
/** What POST revert answers instead of success (a refusal), when set. */
let revertRefusal: { status: number; body: unknown } | null;
let pageOverride: unknown;
let ingestJobs: unknown[];
/** The account half of `GET costs?allowance=1`. */
let allowanceAccount: unknown;
/** Which engine writes, and the window's calls to the box's own engine (TASK-2501 PR-C). */
let allowanceEngine: "clawbox-ai" | "local" | "anthropic" | null;
let allowanceLocal: { calls: number; tokensIn: number; tokensOut: number; usdEstimate: number };
/** Refusals the fake answers the next `DELETE ingest/<id>` calls with, first first. */
let stopRefusals: number[];
let previewAnswer: Record<string, unknown> | null;
let skipCodeProjects: boolean;
/** An older server's Opus section, limits and account (the tier is removed); false answers as today's server. */
let olderOpusServer: boolean;
/** The search index size limit, MB, on a server that has the setting (null: an older one). */
let searchIndexLimitMb: number | null;
/** The model provider section (TASK-2874) on a server that has it, with whether an Anthropic key is saved; null: an older server. */
let modelServer: { provider: "auto" | "anthropic"; keySaved: boolean } | null;
/** The `inMemory` switches the settings GET answers, with what each holds (null: a server from before them). */
let inMemory: { on: { pages: boolean; pageBodies: boolean; searchVectors: boolean }; memory: Record<string, number> } | null;
/** The structure pass's settings section; null: a server from before it. */
let structureSettings: { enabled: boolean; company: string; enrichTop: number; modelFallback: number } | null;
/** What `POST init` says its one-time memory-wiki repair did. */
let initRepair: Record<string, unknown> | null;
/** The starter pages `POST init` says it wrote (the list then holds one page). */
let initStarter: string[];
/** Another window's init wrote the starter pages: this one answers `starter: []`, the list then holds one page. */
let seededElsewhere: boolean;
/** Holds `POST init`'s answer until released (null: answers at once). */
let initGate: Promise<void> | null;
/** What `GET pages?…` lists. */
let listed: unknown[];
/** The box's UI language, as `GET preferences` answers it. */
let uiLanguage: string;
/** The box refuses the next uploads. */
let uploadRefused: boolean;
/** A server whose `GET daily` knows no `pick`. */
let olderDailyServer: boolean;

function installFetch() {
  vi.stubGlobal("fetch", vi.fn(async (input: unknown, init?: RequestInit) => {
    const url = String(input);
    const method = (init?.method ?? "GET").toUpperCase();
    let body: unknown = undefined;
    if (typeof init?.body === "string") {
      try { body = JSON.parse(init.body); } catch { body = init.body; }
    }
    calls.push({ url, method, body });
    const ok = (json: unknown, code = 200) => ({ ok: code < 400, status: code, json: async () => json });
    if (url.startsWith("/setup-api/preferences")) return ok({ ui_language: uiLanguage });
    const p = "/setup-api/prime-radiant";
    if (url === `${p}/status`) return ok(status);
    if (url === `${p}/init` && method === "POST") {
      if (initGate) await initGate;
      const created = !status.initialised;
      status = { ...status, initialised: true, plugin: { state: "wired", vault: "/tmp/vault" } };
      if (initStarter.length > 0 || seededElsewhere) {
        status = { ...status, vault: { ...(status.vault as Record<string, unknown>), pages: Math.max(1, initStarter.length) } };
        listed = [LIST_ENTRY];
      }
      return ok({ created, plugin: { state: "wired", wrote: true }, repair: initRepair, starter: initStarter });
    }
    if (url.startsWith(`${p}/pages?`)) {
      // As the route pages: at most `limit` from `offset` on.
      const q = new URL(url, "http://box.test").searchParams;
      const from = Number(q.get("offset") ?? 0);
      return ok({ total: listed.length, pages: listed.slice(from, from + Number(q.get("limit") ?? 500)) });
    }
    if (url === `${p}/graph`) return ok(listed.length > 0 ? GRAPH : { revision: null, truncated: false, nodes: [], edges: [] });
    if (url === `${p}/pages/entities/acme-widgets.md`) return ok(pageOverride ?? PAGE);
    if (url.startsWith(`${p}/search?`)) {
      if (searchStatus === 404) return ok({ error: "Not found" }, 404);
      return ok(searchAnswer);
    }
    if (url.startsWith(`${p}/review?`)) {
      if (reviewGate && url.includes("status=open")) await reviewGate;
      const items = reviewItems;
      const from = Number(new URL(url, "http://clawbox.local").searchParams.get("offset") ?? 0);
      return ok({ total: items.length, counts: { open: items.length, later: 0, resolved: 0 }, items: items.slice(from, from + 100) });
    }
    if (url.startsWith(`${p}/review/`) && method === "POST") {
      reviewItems = [];
      return ok({ item: { ...REVIEW_ITEM, status: "resolved" }, commit: "abc1234", retired: [] });
    }
    if (url === `${p}/nightly`) return ok({ running: nightlyRunning, nextRunAt: null, runs: nightlyRuns });
    if (url === `${p}/nightly/run` && method === "POST" && (body as { merge?: unknown } | undefined)?.merge === undefined) {
      const run = { id: "run-started00001", kind: "nightly", branch: null, status: "running", trigger: "manual", startedAt: "2026-01-06T09:00:00.000Z", finishedAt: null, usdEstimate: 0, summary: null };
      nightlyRunning = run.id;
      nightlyRuns = [run, ...nightlyRuns];
      return ok({ run }, 202);
    }
    if (url === `${p}/nightly/run` && method === "POST") return ok({ branch: "dream/2026-01-05", commit: "def5678abc", changed: [] });
    if (url.startsWith(`${p}/history/`)) {
      return ok({ path: "entities/acme-widgets.md", commits: historyCommits });
    }
    if (url.startsWith(`${p}/diff?`)) return ok({ from: null, to: "a".repeat(40), path: "entities/acme-widgets.md", commit: null, files: [], diff: "+added line", truncated: false });
    if (url === `${p}/revert` && method === "POST") {
      if (revertRefusal) return ok(revertRefusal.body, revertRefusal.status);
      return ok({ reverted: "a".repeat(40), commit: "b".repeat(40), changed: [] });
    }
    if (url.startsWith(`${p}/lint`)) return ok({ scope: "all", checked: 2, findings: [], errors: 0, warnings: 0, ok: true });
    if (url === `${p}/costs` || url === `${p}/costs?allowance=1`) {
      return ok({
        ...(url.endsWith("?allowance=1")
          ? {
              allowance: {
                countedAgainst: "clawbox-ai", windowDays: 7, since: "2026-01-01T12:00:00.000Z",
                primeRadiant: { calls: 6, tokensIn: 5200, tokensOut: 900, usdEstimate: 0.01 },
                local: allowanceLocal,
                engine: allowanceEngine,
                account: allowanceAccount,
              },
            }
          : {}),
        basis: "estimate", currency: "USD", rates: {}, since: null,
        totals: { calls: 3, tokensIn: 1200, tokensOut: 300, usdEstimate: 0.0042 },
        // The second kind of work is one this app has no word for yet.
        byOperation: [{ operation: "ingest.write", calls: 3, tokensIn: 1200, tokensOut: 300, usdEstimate: 0.0042 }, { operation: "second-pass", calls: 1, tokensIn: 150, tokensOut: 50, usdEstimate: 0 }],
        byModel: [{ model: "deepseek-v4-flash", calls: 3, tokensIn: 1200, tokensOut: 300, usdEstimate: 0.0042 }],
        byRun: [
          { runId: "job-1", kind: "ingest", firstAt: "2026-01-02T10:00:00.000Z", lastAt: "2026-01-02T10:01:00.000Z", calls: 3, tokensIn: 1200, tokensOut: 300, usdEstimate: 0.0042 },
          { runId: "job-dead", kind: "ingest", firstAt: "2026-01-05T10:00:00.000Z", lastAt: "2026-01-05T10:01:00.000Z", calls: 2, tokensIn: 4000, tokensOut: 600, usdEstimate: 0.01 },
          { runId: "run-0123456789ab", kind: "nightly", firstAt: "2026-01-05T03:00:00.000Z", lastAt: "2026-01-05T03:05:00.000Z", calls: 1, tokensIn: 1000, tokensOut: 0, usdEstimate: 0.3 },
          { runId: "job-night", kind: "ingest", firstAt: "2026-01-05T03:01:00.000Z", lastAt: "2026-01-05T03:02:00.000Z", calls: 1, tokensIn: 400, tokensOut: 100, usdEstimate: 0.12 },
        ],
        notMeasured: [{ operation: "embedding", reason: "no_usage_reported" }],
      });
    }
    if (url.startsWith("/setup-api/coding-agent/browse")) {
      return ok({ root: "/srv/box", path: "/srv/box/acme-docs", parent: "/srv/box", entries: [] });
    }
    if (url === `${p}/ingest/preview` && method === "POST") {
      if (!previewAnswer) return ok({ error: "The folders could not be counted.", code: "preview_failed" }, 500);
      return ok({ preview: previewAnswer });
    }
    if (url === `${p}/ingest` && method === "POST") return ok({ job: RUNNING_JOB }, 202);
    if (url === `${p}/ingest`) return ok({ running: null, jobs: ingestJobs });
    if (url === `${p}/ingest/job-dead/retry` && method === "POST") return ok({ job: { ...RUNNING_JOB, id: "job-retry", kind: "retry" } }, 202);
    if (url === `${p}/ingest/job-dead`) return ok({ job: DEAD_JOB, deadLetter: [{ seq: 1, label: "~/acme-docs/broken.pdf", error: "unreadable", attempts: 2, bytes: 10 }] });
    if (url === `${p}/ingest/job-queued`) return ok({ job: QUEUED_JOB, deadLetter: [] });
    if (url === `${p}/ingest/job-stopped`) return ok({ job: STOPPED_JOB, deadLetter: [] });
    if (url === `${p}/ingest/job-stopped/retry` && method === "POST") return ok({ job: { ...RUNNING_JOB, id: "job-retry", kind: "retry" } }, 202);
    if (url.startsWith(`${p}/ingest/upload?`) && uploadRefused) return ok({ error: "The disk is full.", code: "disk_full" }, 507);
    if (url.startsWith(`${p}/ingest/upload?`) && method === "POST") return ok({ batch: "fac237031c582092" }, 201);
    if (url.startsWith(`${p}/ingest/`) && method === "DELETE") {
      const refusal = stopRefusals.shift();
      if (refusal) return ok({ error: "The job could not be stopped", code: "stop_failed" }, refusal);
      return ok({ stopping: true, job: RUNNING_JOB }, 202);
    }
    if (url === `${p}/golden` && method === "POST") {
      const question = { ...GOLDEN_Q, id: "gq-00000000000b", ...(body as Record<string, unknown>) };
      goldenQuestions = [...goldenQuestions, question];
      return ok({ question, commit: "c".repeat(40) }, 201);
    }
    if (url === `${p}/golden`) return ok({ questions: goldenQuestions, verdicts: { [GOLDEN_Q.id]: { verdict: "correct", why: "same", at: "2026-01-05T03:10:00.000Z" } }, score: GOLDEN_SCORE });
    if (url.startsWith(`${p}/golden/`) && method === "PATCH") {
      return ok({ error: "A golden question cannot hold a secret: it contains a password.", code: "lint_blocked" }, 409);
    }
    if (url.startsWith(`${p}/golden/`) && method === "DELETE") {
      goldenQuestions = goldenQuestions.filter((q) => !url.endsWith((q as { id: string }).id));
      return ok({ question: GOLDEN_Q, commit: "d".repeat(40) });
    }
    // `pick=1`: today's server answers for the owner shown first; an older one ignores it.
    if (url.startsWith(`${p}/daily`)) return ok(url.includes("owner=") || (url.includes("pick=1") && !olderDailyServer) ? DAILY_MINE : DAILY_OWNERS);
    if (url === `${p}/settings` && method === "PUT" && refuseSettingsPut) return ok({ error: "The settings could not be saved.", code: "vault_unavailable" }, 503);
    if (url === `${p}/settings`) {
      const settings = {
        ingest: { exclude: [".git", "node_modules"], skipCodeProjects, parallel: 128, folders: [] },
        costRates: {}, nightly: { enabled: true, time: "03:00" },
        ...(olderOpusServer ? { opus: { enabled: true, capUsd: 2, sampleRate: 0.02, model: "opus", maxPages: 100 } } : {}),
        contradictions: { enabled: true }, domains: [],
        golden: { enabled: true, maxQuestions: 50 }, verification: { perOwner: 5, outbound: false, languages: [] },
        ...(searchIndexLimitMb !== null ? { search: { indexLimitMb: searchIndexLimitMb } } : {}),
        ...(structureSettings ? { structure: structureSettings } : {}),
        ...(modelServer ? { model: { provider: modelServer.provider, anthropicModel: "claude-sonnet-5-5" } } : {}),
        ...(inMemory ? { inMemory: inMemory.on } : {}),
      };
      return ok({
        settings, defaults: searchIndexLimitMb !== null ? { ...settings, search: { indexLimitMb: 160 } } : settings,
        limits: {
          ingestParallel: { min: 1, max: 256 }, ingestFolders: 20, domains: 100,
          // A per-owner bound unlike the app's own default, so a test sees the field follow the server.
          goldenMaxQuestions: { min: 1, max: 500 }, dailyPerOwner: { min: 1, max: 12 },
          ...(olderOpusServer ? { opusCapUsd: { min: 0.01, max: 1000 }, opusMaxPages: { min: 4, max: 2000 } } : {}),
          ...(searchIndexLimitMb !== null ? { searchIndexLimitMb: { min: 32, max: 4096 } } : {}),
          ...(modelServer ? { claudeModels: ["claude-sonnet-5-5", "claude-haiku-5-5"] } : {}),
        },
        ...(modelServer ? { anthropic: { keySaved: modelServer.keySaved } } : {}),
        nightly: { nextRunAt: null }, rates: {},
        ...(olderOpusServer ? { opusSource: "subscription" } : {}),
        ...(inMemory ? { memory: inMemory.memory } : {}),
      });
    }
    return ok({}, 404);
  }));
}

/** Holds the answer to the first request `match` picks until `release` is called; `release(false)` answers it with a refusal. */
function hold(match: (url: string, method: string) => boolean): { release: (good?: boolean) => void } {
  const real = globalThis.fetch;
  let go: (good: boolean) => void = () => {};
  const gate = new Promise<boolean>((done) => { go = done; });
  let taken = false;
  vi.stubGlobal("fetch", vi.fn(async (input: string, init?: RequestInit) => {
    if (taken || !match(String(input), (init?.method ?? "GET").toUpperCase())) return real(input, init);
    taken = true;
    // The box answers from what it holds now; only the answer is late.
    const answer = await real(input, init);
    return (await gate) ? answer : { ok: false, status: 503, json: async () => ({ error: "Not now." }) };
  }));
  return { release: (good = true) => go(good) };
}

/** Reads one word through the provider's own `t`: it is English only once the catalogue is in. */
function CatalogueProbe() {
  const { t } = useT();
  return <span hidden data-testid="catalogue-probe">{t("primeRadiant.subtitle")}</span>;
}

/** Mount, and wait for the catalogue: every assertion here is about words. */
async function mount() {
  const view = render(<I18nProvider><CatalogueProbe /><PrimeRadiantApp /></I18nProvider>);
  await waitFor(() => expect(screen.getByTestId("catalogue-probe")).toHaveTextContent("living wiki"));
  return view;
}

async function openTab(id: string) {
  fireEvent.click(await screen.findByTestId(`prime-radiant-app-nav-${id}`));
}

/** Save is offered once something differs from what is saved. */
async function changeSomething() {
  expect(screen.queryByTestId("prime-radiant-settings-save")).toBeNull();
  fireEvent.click(await screen.findByTestId("prime-radiant-contradictions"));
  await screen.findByTestId("prime-radiant-settings-save");
}

/** Pick the browse listing's folder in Add documents and wait until it is counted. */
async function pickFolder() {
  fireEvent.click(await screen.findByTestId("prime-radiant-ingest-folders-add"));
  fireEvent.click(await screen.findByTestId("prime-radiant-ingest-folders-use"));
  await waitFor(() => expect(screen.getByTestId("prime-radiant-ingest-start")).not.toBeDisabled());
}

beforeEach(() => {
  allowanceEngine = "clawbox-ai";
  allowanceLocal = { calls: 0, tokensIn: 0, tokensOut: 0, usdEstimate: 0 };
  status = { ...STATUS };
  calls = [];
  searchStatus = 200;
  // The route's real shape: the index leads every chunk with the page title.
  searchAnswer = {
    initialised: true, shardEnabled: true, indexing: false,
    index: { exists: true, pages: 2, chunks: 5, identity: "valid", needsFullScan: false, builtAt: 1 },
    results: [{
      source: "prime-radiant", path: "entities/acme-widgets.md", id: "sales/acme-widgets/hq-city", kind: "claim", type: "entity",
      title: "Acme Widgets Ltd", snippet: "Acme Widgets Ltd: Based in Springfield.", score: 0.92, similarity: 0.82, verified: true,
    }],
  };
  reviewGate = null;
  reviewItems = [REVIEW_ITEM];
  nightlyRuns = [];
  nightlyRunning = null;
  allowanceAccount = {
    available: true, plan: "max", timeZone: "UTC",
    weekly: { used: 3_400_000, limit: 10_000_000, percentUsed: 34, isOverLimit: false, resetAt: "2026-01-09T14:05:00.000Z" },
    burst: null,
  };
  historyCommits = [INGEST_COMMIT];
  revertRefusal = null;
  pageOverride = null;
  ingestJobs = [];
  stopRefusals = [];
  previewAnswer = PREVIEW;
  skipCodeProjects = true;
  olderOpusServer = false;
  searchIndexLimitMb = null;
  inMemory = null;
  structureSettings = null;
  modelServer = null;
  initRepair = { ran: true, cleaned: [], removed: [], commit: null };
  initStarter = [];
  seededElsewhere = false;
  initGate = null;
  window.localStorage.removeItem("clawbox.primeRadiant.repairNoticeSeen");
  listed = [LIST_ENTRY];
  uiLanguage = "en";
  uploadRefused = false;
  olderDailyServer = false;
  goldenQuestions = [GOLDEN_Q];
  refuseSettingsPut = false;
  FakeEventSource.last = null;
  installFetch();
  // The Map's canvas: no WebGL or 2D context in jsdom (its own suite mocks one), so it lists the pages.
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("PrimeRadiantApp", () => {
  it("shows English, never a key, before the catalogue is in", () => {
    // No provider: `t` answers every key with itself, as before the catalogue loads.
    render(<PrimeRadiantApp />);
    expect(screen.getByTestId("prime-radiant-subtitle")).toHaveTextContent("living wiki");
    expect(screen.getByTestId("prime-radiant-loading")).toHaveTextContent("Loading…");
    expect(screen.getByTestId("prime-radiant-app").textContent).not.toMatch(/primeRadiant\./);
  });

  it("creates the vault once on the first open, then shows the wiki", async () => {
    status = { ...STATUS, initialised: false };
    await mount();
    expect(await screen.findByTestId("prime-radiant-app-nav-browse")).toBeInTheDocument();
    expect(calls.filter((c) => c.url.endsWith("/init") && c.method === "POST")).toHaveLength(1);
  });

  it("does not create anything when the vault is already there", async () => {
    await mount();
    await screen.findByTestId("prime-radiant-app-nav-browse");
    expect(calls.some((c) => c.url.endsWith("/init"))).toBe(false);
  });

  // The live test: a box wired before memory-wiki's vault writers were known
  // let the plugin compile into the vault. Its wiring now `needs-write`.
  it("re-wires a vault whose memory-wiki wiring still needs a write, once, in the background, and says what was cleaned once, on the start page", async () => {
    status = { ...STATUS, plugin: { state: "needs-write", vault: "/tmp/vault", writes: [{ key: "plugins.entries.memory-wiki.config.render.createBacklinks", value: false }] } };
    initRepair = { ran: true, cleaned: ["concepts/a.md", "concepts/b.md", "index.md"], removed: ["WIKI.md", "entities/index.md"], commit: "abc1234" };
    await mount();
    const notice = await screen.findByTestId("prime-radiant-repaired");
    expect(notice).toHaveTextContent("Pages cleaned: 3, files removed: 2");
    // Never over the Map.
    await openTab("map");
    await waitFor(() => expect(screen.queryByTestId("prime-radiant-repaired")).toBeNull());
    await openTab("home");
    expect(calls.filter((c) => c.url.endsWith("/init") && c.method === "POST")).toHaveLength(1);
    // Said once: remembered as soon as it is on screen, and it can be put away.
    expect(window.localStorage.getItem("clawbox.primeRadiant.repairNoticeSeen")).toBe("1");
    fireEvent.click(await screen.findByTestId("prime-radiant-repaired-dismiss"));
    expect(screen.queryByTestId("prime-radiant-repaired")).toBeNull();
  });

  it("keeps the word about the repair for the start page when it comes while another page is open", async () => {
    status = { ...STATUS, plugin: { state: "needs-write", vault: "/tmp/vault", writes: [{ key: "plugins.entries.memory-wiki.config.render.createBacklinks", value: false }] } };
    initRepair = { ran: true, cleaned: ["concepts/a.md"], removed: [], commit: "abc1234" };
    let answer = () => {};
    const held = new Promise<void>((done) => { answer = done; });
    const answers = vi.mocked(fetch).getMockImplementation()!;
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input).endsWith("/init")) await held;
      return answers(input, init);
    }));
    await mount();
    await openTab("review");
    await act(async () => { answer(); await held; });
    await waitFor(() => expect(calls.filter((c) => c.url.endsWith("/init"))).toHaveLength(1));
    await waitFor(() => expect(calls.filter((c) => c.url.endsWith("/status")).length).toBeGreaterThanOrEqual(2));
    expect(window.localStorage.getItem("clawbox.primeRadiant.repairNoticeSeen")).toBeNull();
    await openTab("home");
    expect(await screen.findByTestId("prime-radiant-repaired")).toHaveTextContent("Pages cleaned: 1");
    expect(window.localStorage.getItem("clawbox.primeRadiant.repairNoticeSeen")).toBe("1");
  });

  it("says that the wiki could not be made when making it answered and it still is not there", async () => {
    status = { ...STATUS, initialised: false };
    const answers = vi.mocked(fetch).getMockImplementation()!;
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => (
      String(input).endsWith("/init") ? { ok: true, status: 200, json: async () => ({ created: false }) } as Response : answers(input, init)
    )));
    await mount();
    expect(await screen.findByTestId("prime-radiant-init-failed")).toHaveTextContent("The wiki could not be made on this box");
  });

  it("says what the repair cleaned when the first open of an existing vault runs it", async () => {
    // Not initialised yet, but the folder already held plugin writes: the
    // first POST init runs the one-time repair, and its answer is not lost.
    status = { ...STATUS, initialised: false };
    initRepair = { ran: true, cleaned: ["concepts/a.md"], removed: ["WIKI.md"], commit: "abc1234" };
    await mount();
    const notice = await screen.findByTestId("prime-radiant-repaired");
    expect(notice).toHaveTextContent("Pages cleaned: 1, files removed: 1");
    expect(calls.filter((c) => c.url.endsWith("/init") && c.method === "POST")).toHaveLength(1);
  });

  it("does not say what the repair cleaned again once it has been seen", async () => {
    window.localStorage.setItem("clawbox.primeRadiant.repairNoticeSeen", "1");
    status = { ...STATUS, plugin: { state: "needs-write", vault: "/tmp/vault", writes: [{ key: "plugins.entries.memory-wiki.config.render.createBacklinks", value: false }] } };
    initRepair = { ran: true, cleaned: ["concepts/a.md"], removed: [], commit: "abc1234" };
    await mount();
    await screen.findByTestId("prime-radiant-app-nav-browse");
    await waitFor(() => expect(calls.filter((c) => c.url.endsWith("/status")).length).toBeGreaterThanOrEqual(2));
    expect(screen.queryByTestId("prime-radiant-repaired")).toBeNull();
  });

  it("says the plugin was set by hand to write into the wiki when that is the only conflict", async () => {
    status = { ...STATUS, plugin: { state: "conflict", vault: "/tmp/vault", conflicts: ["plugin-writes"], writes: [] } };
    await mount();
    expect(await screen.findByTestId("prime-radiant-wiring-conflict")).toHaveTextContent("write its own links, lists and reports");
    expect(calls.some((c) => c.url.endsWith("/init"))).toBe(false);
  });

  it("keeps the general conflict text for any other conflict", async () => {
    status = { ...STATUS, plugin: { state: "conflict", vault: "/tmp/vault", conflicts: ["other-vault-path", "plugin-writes"], writes: [] } };
    await mount();
    expect(await screen.findByTestId("prime-radiant-wiring-conflict")).toHaveTextContent("may not be reading this wiki");
  });

  it("opens on the search, with what is new and how much it knows; the Map is read only when asked for", async () => {
    await mount();
    expect(await screen.findByTestId("prime-radiant-app-nav-home")).toHaveAttribute("aria-current", "page");
    expect(await screen.findByTestId("prime-radiant-home-q")).toBeInTheDocument();
    expect(await screen.findByTestId("prime-radiant-newest-row")).toHaveTextContent("Acme Widgets Ltd");
    expect(screen.getByTestId("prime-radiant-count-pages")).toHaveTextContent("2");
    expect(screen.getByTestId("prime-radiant-count-verified")).toHaveTextContent("1 of 2 pages");
    expect(calls.some((c) => c.url === "/setup-api/prime-radiant/graph")).toBe(false);
    await openTab("map");
    expect(await screen.findByTestId("prime-radiant-map")).toBeInTheDocument();
    expect(calls.some((c) => c.url === "/setup-api/prime-radiant/graph")).toBe(true);
  });

  it("says on the start page how many facts need the owner, and leads to them", async () => {
    await mount();
    const needs = await screen.findByTestId("prime-radiant-needs");
    expect(needs).toHaveTextContent("One fact needs you");
    fireEvent.click(within(needs).getByRole("button"));
    expect(await screen.findByTestId("prime-radiant-review-item")).toBeInTheDocument();
  });

  it("searches from the start page, and has the question and its answers again after Back", async () => {
    await mount();
    fireEvent.change(await screen.findByTestId("prime-radiant-home-q"), { target: { value: "headquarters" } });
    fireEvent.keyDown(screen.getByTestId("prime-radiant-home-q"), { key: "Enter" });
    fireEvent.click(await screen.findByTestId("prime-radiant-search-hit"));
    expect(await screen.findByTestId("prime-radiant-page")).toBeInTheDocument();
    // Back goes where the page was opened from, not to the list of all pages.
    fireEvent.click(screen.getByTestId("prime-radiant-app-back"));
    expect(await screen.findByTestId("prime-radiant-home-q")).toHaveValue("headquarters");
    expect(await screen.findByTestId("prime-radiant-search-hit")).toBeInTheDocument();
  });

  it("has seven pages: Search, Pages, Map, Needs you, Add documents, Test questions and Settings", async () => {
    await mount();
    await screen.findByTestId("prime-radiant-app-nav-map");
    const labels = screen.getAllByTestId(/^prime-radiant-app-nav-/).map((one) => one.textContent ?? "");
    expect(labels).toHaveLength(7);
    ["Search", "Pages", "Map", "Needs you", "Add documents", "Test questions", "Settings"].forEach((label, i) => expect(labels[i]).toContain(label));
  });

  it("lists the failed checks under Review, after the questions", async () => {
    await mount();
    await openTab("review");
    const checks = await screen.findByTestId("prime-radiant-review-checks");
    expect(within(checks).getByText("Checks")).toBeInTheDocument();
    expect(await within(checks).findByTestId("prime-radiant-lint")).toBeInTheDocument();
    expect(screen.getByTestId("prime-radiant-review")).toBeInTheDocument();
  });

  it("opens with its call to add documents when the vault is empty", async () => {
    status = { ...STATUS, vault: { ...STATUS.vault, pages: 0, claims: 0, verifiedPages: 0, domains: [] } };
    listed = [];
    await mount();
    expect(await screen.findByTestId("prime-radiant-app-nav-home")).toHaveAttribute("aria-current", "page");
    expect(await screen.findByTestId("prime-radiant-empty")).toBeInTheDocument();
    expect(calls.some((c) => c.url === "/setup-api/prime-radiant/graph")).toBe(false);
    // The Map, asked for anyway, says the same.
    await openTab("map");
    const empty = await screen.findByTestId("prime-radiant-map-empty");
    fireEvent.click(within(empty).getByRole("button"));
    expect(await screen.findByTestId("prime-radiant-app-nav-ingest")).toHaveAttribute("aria-current", "page");
  });

  it("asks init for the starter pages when an initialised wiki is empty, and lists what it wrote", async () => {
    status = { ...STATUS, vault: { ...STATUS.vault, pages: 0, claims: 0, verifiedPages: 0, domains: [] }, starterPagesDone: false };
    listed = [];
    initStarter = ["entities/acme-widgets.md"];
    await mount();
    expect(await screen.findByTestId("prime-radiant-newest-row")).toBeInTheDocument();
    expect(calls.filter((c) => c.url.endsWith("/init") && c.method === "POST")).toHaveLength(1);
  });

  it("does not ask init again once the starter-pages decision was made, even for an empty wiki", async () => {
    status = { ...STATUS, vault: { ...STATUS.vault, pages: 0, claims: 0, verifiedPages: 0, domains: [] }, starterPagesDone: true };
    listed = [];
    await mount();
    expect(await screen.findByTestId("prime-radiant-empty")).toBeInTheDocument();
    expect(calls.some((c) => c.url.endsWith("/init"))).toBe(false);
  });

  it("lists the starter pages another window's init wrote, though this init answered none", async () => {
    status = { ...STATUS, vault: { ...STATUS.vault, pages: 0, claims: 0, verifiedPages: 0, domains: [] }, starterPagesDone: false };
    listed = [];
    seededElsewhere = true;
    let release = () => {};
    initGate = new Promise<void>((r) => { release = r; });
    await mount();
    // The list was read empty before init answered.
    expect(await screen.findByTestId("prime-radiant-empty")).toBeInTheDocument();
    release();
    expect(await screen.findByTestId("prime-radiant-newest-row")).toBeInTheDocument();
    expect(calls.filter((c) => c.url.endsWith("/init") && c.method === "POST")).toHaveLength(1);
  });

  it("opens a page from the Map, and Back returns to the Map", async () => {
    await mount();
    await openTab("map");
    const list = await screen.findByTestId("prime-radiant-map-list");
    fireEvent.click(within(list).getAllByRole("button")[0]);
    expect(await screen.findByTestId("prime-radiant-claim")).toHaveTextContent("Acme Widgets Ltd is based in Springfield.");
    fireEvent.click(screen.getByTestId("prime-radiant-app-back"));
    expect(await screen.findByTestId("prime-radiant-map")).toBeInTheDocument();
    expect(screen.getByTestId("prime-radiant-app-nav-map")).toHaveAttribute("aria-current", "page");
  });

  it("gives the Map the window in focus mode: the list of pages steps aside until the button or Escape", async () => {
    await mount();
    await openTab("map");
    const focus = await screen.findByTestId("prime-radiant-map-focus");
    const focused = () => screen.getByTestId("prime-radiant-app").closest("[data-focus]") !== null;
    // jsdom does not lay the page out: the mark is on the window, and the style hides the list under that mark.
    const css = readFileSync("src/components/prime-radiant/prime-radiant.css", "utf8");
    expect(css).toMatch(/\.pr\[data-focus\] :is\(\.k-side, \.k-back\) \{ display: none; \}/);
    expect(focused()).toBe(false);
    fireEvent.click(focus);
    expect(focused()).toBe(true);
    expect(screen.getByTestId("prime-radiant-map-focus")).toBeVisible();
    fireEvent.keyDown(screen.getByTestId("prime-radiant-map-focus"), { key: "Escape" });
    expect(focused()).toBe(false);
    fireEvent.click(screen.getByTestId("prime-radiant-map-focus"));
    fireEvent.click(screen.getByTestId("prime-radiant-map-focus"));
    expect(focused()).toBe(false);
  });

  it("opens a page with its facts, confidence, sources and backlinks", async () => {
    await mount();
    await openTab("browse");
    fireEvent.click(await screen.findByTestId("prime-radiant-page-row"));
    const claim = await screen.findByTestId("prime-radiant-claim");
    expect(claim).toHaveTextContent("Acme Widgets Ltd is based in Springfield.");
    // Its id (a slug, for whoever writes a test question) is behind "About this page".
    expect(claim).not.toHaveTextContent("sales/acme-widgets/hq-city");
    expect(claim).toHaveTextContent("90% sure");
    expect(screen.getByTestId("prime-radiant-sources")).toHaveTextContent("upload/batch-1/acme-overview.md");
    expect(screen.getByTestId("prime-radiant-backlinks")).toHaveTextContent("Widget pricing");
    fireEvent.click(screen.getByTestId("prime-radiant-page-meta"));
    expect(screen.getByTestId("prime-radiant-page")).toHaveTextContent("sales/acme-widgets/hq-city");
    expect(screen.getByTestId("prime-radiant-page")).toHaveTextContent("entities/acme-widgets.md");
  });

  it("shows each fact's rating with its reasons, and the system's own check apart from a person's word", async () => {
    const fact = (id: string, extra: Record<string, unknown> = {}) => ({ ...FM.claims[0], id, text: `Fact ${id}.`, status: "supported", verified: null, ...extra });
    pageOverride = {
      ...PAGE,
      frontmatter: { ...FM, claims: [FM.claims[0], fact("sales/acme-widgets/rent", { historical: true, checked: { at: "2026-05-20T03:00:00.000Z", by: "system", why: "older-value" } }), fact("sales/acme-widgets/plain")] },
      ratings: {
        "sales/acme-widgets/hq-city": { score: 1, level: "strong", reasons: ["confirmed", "recent"] },
        "sales/acme-widgets/rent": { score: 0.5, level: "fair", reasons: ["quoted", "past", "single"] },
        "sales/acme-widgets/plain": { score: 0.2, level: "weak", reasons: ["none", "recent"] },
      },
      systemChecks: { "sales/acme-widgets/rent": { at: "2026-05-20T03:00:00.000Z", why: "older-value" } },
    };
    await mount();
    await openTab("browse");
    fireEvent.click(await screen.findByTestId("prime-radiant-page-row"));
    const [person, system, plain] = await screen.findAllByTestId("prime-radiant-claim");
    const part = (row: HTMLElement, id: string) => row.querySelector(`[data-testid="${id}"]`);
    // A person's word: the filled sign and "Confirmed by"; no system line.
    expect(part(person, "prime-radiant-claim-verified")).toHaveTextContent("Confirmed by the owner,");
    expect(person.querySelector(".k-i")).toHaveTextContent("verified");
    expect(part(person, "prime-radiant-claim-system")).toBeNull();
    expect(part(person, "prime-radiant-claim-rating")).toHaveTextContent("Well backed: a person confirmed it, recent");
    // The system's: its own words and sign, the reason, and still not confirmed.
    expect(part(system, "prime-radiant-claim-system")).toHaveTextContent(/Checked by the system, .*2026.*This is an older value\. A newer document gives the new one\./);
    expect(part(system, "prime-radiant-claim-verified")).toBeNull();
    expect(system).not.toHaveTextContent("Confirmed");
    expect(system.querySelector(".k-i")).toHaveTextContent("radio_button_unchecked");
    expect(part(system, "prime-radiant-claim-rating")).toHaveTextContent("Partly backed: quoted from its document, no longer current, one document only");
    expect(part(plain, "prime-radiant-claim-system")).toBeNull();
    expect(part(plain, "prime-radiant-claim-rating")).toHaveAttribute("data-level", "weak");
    pageOverride = null;
  });

  it("says who verified a fact: the owner, the owner via the assistant, or the assistant", async () => {
    const stamp = (verified: Record<string, string>) => ({ ...PAGE, frontmatter: { ...FM, claims: [{ ...FM.claims[0], verified }] } });
    for (const [verified, words] of [
      [{ at: "2026-01-03T10:00:00.000Z", by: "owner", via: "assistant" }, "Confirmed by the owner through the assistant,"],
      [{ at: "2026-01-03T10:00:00.000Z", by: "owner" }, "Confirmed by the owner,"],
      [{ at: "2026-01-03T10:00:00.000Z", by: "assistant" }, "Confirmed by the assistant,"],
    ] as const) {
      pageOverride = stamp(verified);
      const view = await mount();
      await openTab("browse");
      fireEvent.click(await screen.findByTestId("prime-radiant-page-row"));
      expect(await screen.findByTestId("prime-radiant-claim-verified")).toHaveTextContent(words);
      view.unmount();
    }
  });

  it("shows a page the removed Opus tier checked as checked by Opus, with no \"Opus pending\" note", async () => {
    pageOverride = { ...PAGE, frontmatter: { ...FM, checked_by: "opus", opus_pending: true } };
    await mount();
    await openTab("browse");
    fireEvent.click(await screen.findByTestId("prime-radiant-page-row"));
    await screen.findByTestId("prime-radiant-backlinks");
    fireEvent.click(screen.getByTestId("prime-radiant-page-meta"));
    const app = screen.getByTestId("prime-radiant-app");
    expect(app).toHaveTextContent("Opus model");
    expect(app.textContent).not.toMatch(/second opinion/i);
  });

  it("shows the summary written from the page's connections in its header, and none when the page has none of ours", async () => {
    pageOverride = { ...PAGE, nodeSummary: { text: "Acme Widgets Ltd makes widgets and buys housings from Globex Ltd.", method: "model", at: "2026-10-17T03:00:00.000Z" } };
    const view = await mount();
    await openTab("browse");
    fireEvent.click(await screen.findByTestId("prime-radiant-page-row"));
    const header = await screen.findByTestId("prime-radiant-page-summary");
    expect(header).toHaveTextContent("Acme Widgets Ltd makes widgets and buys housings from Globex Ltd.");
    expect(header).toHaveAttribute("title", "Written by the box from this page's links and sources");
    view.unmount();

    pageOverride = { ...PAGE, nodeSummary: null };
    await mount();
    await openTab("browse");
    fireEvent.click(await screen.findByTestId("prime-radiant-page-row"));
    await screen.findByTestId("prime-radiant-backlinks");
    expect(screen.queryByTestId("prime-radiant-page-summary")).toBeNull();
  });

  it("filters the page list by domain and type", async () => {
    await mount();
    await openTab("browse");
    await screen.findByTestId("prime-radiant-page-row");
    fireEvent.change(screen.getByTestId("prime-radiant-browse-type"), { target: { value: "entity" } });
    fireEvent.change(screen.getByTestId("prime-radiant-browse-domain"), { target: { value: "sales" } });
    await waitFor(() => {
      expect(calls.some((c) => c.url.includes("/pages?") && c.url.includes("type=entity") && c.url.includes("domain=sales"))).toBe(true);
    });
  });

  it("shows the median links per page beside the counts, flagged while under its target", async () => {
    status = { ...STATUS, links: { pages: 10, median: 3, mean: 3.2, atTarget: 2, target: 5 } };
    await mount();
    const links = await screen.findByTestId("prime-radiant-count-links");
    expect(links).toHaveTextContent("3 links a page");
    expect(within(links).getByTitle("Half of the pages have more, half have fewer. 5 or more is good.")).toBeInTheDocument();
    expect(links.querySelector('[data-tone="warn"]')).not.toBeNull();
  });

  it("names the count of links a page has and a page's own list of links apart (B15)", async () => {
    status = { ...STATUS, links: { pages: 10, median: 3, mean: 3.2, atTarget: 2, target: 5 } };
    pageOverride = { ...PAGE, links: ["concepts/widget-pricing.md"] };
    await mount();
    await openTab("browse");
    fireEvent.click(await screen.findByTestId("prime-radiant-page-row"));
    await screen.findByTestId("prime-radiant-backlinks");
    // One element per test id: the page's list is the only "prime-radiant-links".
    expect(screen.getAllByTestId("prime-radiant-links")).toHaveLength(1);
    expect(screen.getByTestId("prime-radiant-links")).toHaveTextContent("Widget pricing");
  });



    it("keeps the window drawn when a refresh answers a status it cannot draw", async () => {
    await mount();
    expect(await screen.findByTestId("prime-radiant-count-pages")).toBeInTheDocument();
    const reads = () => calls.filter((c) => c.url === "/setup-api/prime-radiant/status").length;
    const before = reads();
    status = { initialised: true } as typeof status;
    fireEvent.click(screen.getByTestId("prime-radiant-refresh"));
    await waitFor(() => expect(reads()).toBeGreaterThan(before));
    await act(async () => { await Promise.resolve(); });
    expect(screen.getByTestId("prime-radiant-count-pages")).toBeInTheDocument();
    expect(screen.getByTestId("prime-radiant-app")).toBeInTheDocument();
  });

  it("keeps a candidate answer as the verified fact", async () => {
    await mount();
    await openTab("review");
    const item = await screen.findByTestId("prime-radiant-review-item");
    expect(within(item).getByTestId("prime-radiant-review-claim")).toHaveTextContent("Acme Widgets Ltd has 40 employees.");
    expect(within(item).getByTestId("prime-radiant-review-claim")).toHaveAttribute("data-claim-id", "sales/acme-widgets/employees");
    expect(within(item).getAllByTestId("prime-radiant-review-candidate")).toHaveLength(2);
    fireEvent.click(within(item).getAllByTestId("prime-radiant-review-pick")[1]);
    await waitFor(() => {
      const post = calls.find((c) => c.url.includes("/review/rev-0123456789ab/resolve"));
      expect(post?.body).toEqual({ action: "pick", candidate: 1 });
    });
    expect(await screen.findByTestId("prime-radiant-review-empty")).toBeInTheDocument();
  });

  it("words the disputed fact as its page says it now, never by its id slug (B14)", async () => {
    // The fact was edited after the item was raised: its id still says 40, its page now says 42.
    reviewItems = [{ ...REVIEW_ITEM, claimText: "Acme Widgets Ltd has 42 employees." }];
    await mount();
    await openTab("review");
    const item = await screen.findByTestId("prime-radiant-review-item");
    const claim = within(item).getByTestId("prime-radiant-review-claim");
    expect(claim).toHaveTextContent("Acme Widgets Ltd has 42 employees.");
    expect(claim).toHaveAttribute("title", "sales/acme-widgets/employees");
    // No claim-id slug is shown as text anywhere on the card.
    expect(item.textContent).not.toMatch(/sales\/acme-widgets\//);
  });

  it("still shows and dismisses an Opus proposal an older box raised", async () => {
    reviewItems = [{ ...REVIEW_ITEM, id: "rev-00000000000f", kind: "opus", evidence: [{ kind: "opus", note: "the body says 48" }] }];
    await mount();
    await openTab("review");
    const item = await screen.findByTestId("prime-radiant-review-item");
    expect(item).toHaveAttribute("data-kind", "opus");
    expect(item).toHaveTextContent("The box is not sure");
    expect(within(item).getAllByTestId("prime-radiant-review-candidate")).toHaveLength(2);
    fireEvent.click(within(item).getByTestId("prime-radiant-review-dismiss"));
    await waitFor(() => {
      const post = calls.find((c) => c.url.includes("/review/rev-00000000000f/resolve"));
      expect(post?.body).toEqual({ action: "dismiss" });
    });
  });

  it("never lets a late read for one filter draw over another's queue", async () => {
    await mount();
    await openTab("review");
    await screen.findByTestId("prime-radiant-review-item");
    // The resolve's re-read of the OPEN queue hangs; meanwhile the owner moves to Later.
    let release: () => void = () => undefined;
    reviewGate = new Promise<void>((r) => { release = r; });
    fireEvent.click(screen.getByTestId("prime-radiant-review-later"));
    await waitFor(() => expect(calls.some((c) => c.url.includes("/resolve"))).toBe(true));
    reviewItems = [];
    fireEvent.click(screen.getByTestId("prime-radiant-review-status-later"));
    await waitFor(() => expect(calls.some((c) => c.url.includes("status=later"))).toBe(true));
    expect(await screen.findByTestId("prime-radiant-review-empty")).toBeInTheDocument();
    // The open queue's answer arrives late, still holding the item: it is not drawn.
    reviewItems = [REVIEW_ITEM];
    await act(async () => { release(); await new Promise((r) => setTimeout(r, 20)); });
    expect(screen.queryByTestId("prime-radiant-review-item")).toBeNull();
    expect(screen.getByTestId("prime-radiant-review-empty")).toBeInTheDocument();
  });

  it("opens again a question the night closed as no contradiction, and offers that for no other settled one", async () => {
    const closed = { ...REVIEW_ITEM, status: "resolved", resolvedAt: "2026-01-05T03:00:00.000Z" };
    reviewItems = [
      { ...closed, resolution: { action: "dismiss", by: "auto", settled: "both-hold" } },
      { ...closed, id: "rev-0123456789ac", resolution: { action: "dismiss", by: "auto", settled: "same-fact", commit: "0123456789ab" } },
      { ...closed, id: "rev-0123456789ad", resolution: { action: "dismiss", by: "owner" } },
    ];
    await mount();
    await openTab("review");
    fireEvent.click(screen.getByTestId("prime-radiant-review-status-resolved"));
    const items = await screen.findAllByTestId("prime-radiant-review-item");
    expect(items.map((x) => within(x).queryByTestId("prime-radiant-review-reopen") !== null)).toEqual([true, false, false]);
    expect(items[0]).toHaveTextContent("No contradiction: both can be true.");
    fireEvent.click(within(items[0]).getByTestId("prime-radiant-review-reopen"));
    await waitFor(() => expect(calls.find((c) => c.url.includes("/review/rev-0123456789ab/resolve"))?.body).toEqual({ action: "reopen" }));
    expect(await screen.findByTestId("prime-radiant-review-said")).toHaveTextContent("Open again.");
  });

  it("says what the assistant closed and why, and opens its dismissals again", async () => {
    const closed = { ...REVIEW_ITEM, status: "resolved", resolvedAt: "2026-01-05T03:00:00.000Z" };
    const own = { by: "assistant", note: "Two different orders.", source: "order 17, line 2" };
    reviewItems = [
      { ...closed, resolution: { action: "dismiss", ...own } },
      { ...closed, id: "rev-0123456789ac", resolution: { action: "pick", commit: "0123456789ab", ...own } },
      { ...closed, id: "rev-0123456789ad", resolution: { action: "dismiss", by: "assistant", retired: ["acme/old"] } },
      { ...closed, id: "rev-0123456789ae", resolution: { action: "dismiss", by: "owner", via: "assistant", note: "Both are fine." } },
    ];
    await mount();
    await openTab("review");
    fireEvent.click(screen.getByTestId("prime-radiant-review-status-resolved"));
    const items = await screen.findAllByTestId("prime-radiant-review-item");
    expect(items.map((x) => within(x).queryByTestId("prime-radiant-review-reopen") !== null)).toEqual([true, false, false, false]);
    expect(items.map((x) => within(x).queryByTestId("prime-radiant-review-by-assistant") !== null)).toEqual([true, true, true, false]);
    const said = within(items[0]).getByTestId("prime-radiant-review-by-assistant");
    expect(said).toHaveTextContent("Closed by your assistant");
    expect(said).toHaveTextContent("Two different orders.");
    expect(said).toHaveTextContent("Source · order 17, line 2");
    fireEvent.click(within(items[0]).getByTestId("prime-radiant-review-reopen"));
    await waitFor(() => expect(calls.find((c) => c.url.includes("/review/rev-0123456789ab/resolve"))?.body).toEqual({ action: "reopen" }));
    expect(await screen.findByTestId("prime-radiant-review-said")).toHaveTextContent("Open again.");
  });

  it("shows more settled questions than one read holds", async () => {
    reviewItems = Array.from({ length: 130 }, (_, i) => ({ ...REVIEW_ITEM, id: `rev-${String(i).padStart(12, "0")}`, status: "resolved", resolution: { action: "dismiss", by: "assistant" } }));
    await mount();
    await openTab("review");
    fireEvent.click(screen.getByTestId("prime-radiant-review-status-resolved"));
    await waitFor(() => expect(screen.getAllByTestId("prime-radiant-review-item")).toHaveLength(100));
    fireEvent.click(screen.getByTestId("prime-radiant-review-more"));
    await waitFor(() => expect(screen.getAllByTestId("prime-radiant-review-item")).toHaveLength(130));
    expect(screen.queryByTestId("prime-radiant-review-more")).toBeNull();
  });

  it("writes a new answer, and sets an item aside for later", async () => {
    await mount();
    await openTab("review");
    fireEvent.click(await screen.findByTestId("prime-radiant-review-add-new"));
    fireEvent.change(screen.getByTestId("prime-radiant-review-answer"), { target: { value: "Acme Widgets Ltd has 48 employees." } });
    fireEvent.click(screen.getByTestId("prime-radiant-review-save-new"));
    await waitFor(() => {
      expect(calls.find((c) => c.url.includes("/resolve"))?.body).toEqual({ action: "new", text: "Acme Widgets Ltd has 48 employees." });
    });

    reviewItems = [REVIEW_ITEM];
    calls = [];
    fireEvent.click(screen.getByTestId("prime-radiant-review-status-later"));
    fireEvent.click(screen.getByTestId("prime-radiant-review-status-open"));
    fireEvent.click(await screen.findByTestId("prime-radiant-review-later"));
    await waitFor(() => {
      expect(calls.find((c) => c.url.includes("/resolve"))?.body).toEqual({ action: "later" });
    });
  });

  it("searches inside pages from the Pages field and opens a hit", async () => {
    await mount();
    await openTab("browse");
    fireEvent.change(await screen.findByTestId("prime-radiant-browse-q"), { target: { value: "headquarters" } });
    fireEvent.keyDown(screen.getByTestId("prime-radiant-browse-q"), { key: "Enter" });
    const hit = await screen.findByTestId("prime-radiant-search-hit");
    expect(calls.find((c) => c.url.includes("/search?"))?.url).toContain("limit=20");
    // The title is the row's; the snippet drops the lead the index gave it.
    expect(hit).toHaveTextContent("Based in Springfield.");
    expect(hit.textContent?.match(/Acme Widgets Ltd/g)).toHaveLength(1);
    expect(within(hit).getByTitle("sales/acme-widgets/hq-city")).toHaveTextContent("92% fit");
    fireEvent.click(hit);
    expect(await screen.findByTestId("prime-radiant-page")).toBeInTheDocument();
  });

  it("filters the list as the owner types, and searches inside pages only when asked", async () => {
    await mount();
    await openTab("browse");
    fireEvent.change(await screen.findByTestId("prime-radiant-browse-q"), { target: { value: "acme" } });
    await waitFor(() => expect(calls.some((c) => c.url.includes("/pages?") && c.url.includes("q=acme"))).toBe(true));
    expect(calls.some((c) => c.url.includes("/search?"))).toBe(false);
    fireEvent.click(screen.getByTestId("prime-radiant-search-go"));
    expect(await screen.findByTestId("prime-radiant-search-hit")).toBeInTheDocument();
    fireEvent.click(screen.getByTestId("prime-radiant-search-close"));
    expect(screen.queryByTestId("prime-radiant-search")).toBeNull();
    expect(screen.getByTestId("prime-radiant-search-go")).not.toBeDisabled();
  });

  it("says when Memory Shard is off and when the index is still being built", async () => {
    await mount();
    await openTab("browse");
    searchAnswer = { initialised: true, shardEnabled: false, indexing: false, results: [] };
    fireEvent.change(await screen.findByTestId("prime-radiant-browse-q"), { target: { value: "widgets" } });
    fireEvent.click(screen.getByTestId("prime-radiant-search-go"));
    await waitFor(() => expect(screen.getByTestId("prime-radiant-search-notice")).toHaveAttribute("data-notice", "shardOff"));

    searchAnswer = {
      initialised: true, shardEnabled: true, indexing: true,
      index: { exists: false, pages: 0, chunks: 0, identity: "missing", needsFullScan: true, builtAt: null }, results: [],
    };
    await waitFor(() => expect(screen.getByTestId("prime-radiant-search-go")).not.toBeDisabled());
    fireEvent.click(screen.getByTestId("prime-radiant-search-go"));
    await waitFor(() => expect(screen.getByTestId("prime-radiant-search-notice")).toHaveAttribute("data-notice", "indexing"));
    expect(screen.queryByTestId("prime-radiant-search-hit")).toBeNull();
  });

  it("says search is not on this box yet when the route is missing", async () => {
    searchStatus = 404;
    await mount();
    await openTab("browse");
    fireEvent.change(await screen.findByTestId("prime-radiant-browse-q"), { target: { value: "widgets" } });
    fireEvent.click(screen.getByTestId("prime-radiant-search-go"));
    const notice = await screen.findByTestId("prime-radiant-search-notice");
    expect(notice).toHaveAttribute("data-notice", "unavailable");
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("says in History who confirmed a fact: the owner through the assistant, or the owner", async () => {
    historyCommits = [
      { sha: "c".repeat(40), subject: "verify: sales/acme-widgets/hq-city", at: "2026-01-03T10:00:00.000Z", author: "ClawBox assistant", verified: { by: "owner", via: "assistant" } },
      { sha: "d".repeat(40), subject: "verify: sales/acme-widgets/founded", at: "2026-01-02T12:00:00.000Z", author: "Prime Radiant", verified: { by: "owner" } },
      INGEST_COMMIT,
    ];
    await mount();
    await openTab("browse");
    fireEvent.click(await screen.findByTestId("prime-radiant-page-row"));
    fireEvent.click(await screen.findByTestId("prime-radiant-page-history"));
    const [viaAssistant, owners, ingest] = await screen.findAllByTestId("prime-radiant-commit");
    expect(within(viaAssistant).getByTestId("prime-radiant-commit-verified")).toHaveTextContent("confirmed by the owner through the assistant");
    expect(viaAssistant).toHaveTextContent("ClawBox assistant");
    expect(within(owners).getByTestId("prime-radiant-commit-verified")).toHaveTextContent(/^· confirmed by the owner$/);
    expect(within(ingest).queryByTestId("prime-radiant-commit-verified")).toBeNull();
  });

  it("shows a page's history and undoes a change after confirmation", async () => {
    await mount();
    await openTab("browse");
    fireEvent.click(await screen.findByTestId("prime-radiant-page-row"));
    fireEvent.click(await screen.findByTestId("prime-radiant-page-history"));
    const commit = await screen.findByTestId("prime-radiant-commit");
    expect(commit).toHaveTextContent("Read from acme-overview.md");
    // The way back is named by the page's own title, in the wiki's language, not by its file.
    expect(screen.getByTestId("prime-radiant-app-back")).toHaveTextContent(FM.title);
    fireEvent.click(within(commit).getByTestId("prime-radiant-revert"));
    const dialog = await screen.findByRole("alertdialog");
    fireEvent.click(within(dialog).getAllByRole("button").at(-1) as HTMLElement);
    await waitFor(() => {
      expect(calls.find((c) => c.url.endsWith("/revert"))?.body).toEqual({ commit: "a".repeat(40), path: "entities/acme-widgets.md" });
    });
    // History is part of Pages now, not a tab of its own; Back returns to the page.
    expect(screen.getByTestId("prime-radiant-app-nav-browse")).toHaveAttribute("aria-current", "page");
    fireEvent.click(screen.getByTestId("prime-radiant-app-back"));
    expect(await screen.findByTestId("prime-radiant-page")).toBeInTheDocument();
  });

  it("offers no Undo on a verification and says why, while other changes keep theirs", async () => {
    historyCommits = [
      {
        sha: "c".repeat(40),
        subject: "verify: product/sprocket-x200/weight",
        at: "2026-01-03T10:00:00.000Z",
        author: "Prime Radiant",
        verified: { by: "owner" },
        noUndo: "verification",
      },
      INGEST_COMMIT,
    ];
    await mount();
    await openTab("browse");
    fireEvent.click(await screen.findByTestId("prime-radiant-page-row"));
    fireEvent.click(await screen.findByTestId("prime-radiant-page-history"));
    const [verification, ingest] = await screen.findAllByTestId("prime-radiant-commit");
    expect(within(verification).queryByTestId("prime-radiant-revert")).toBeNull();
    expect(within(verification).getByTestId("prime-radiant-revert-locked")).toHaveTextContent("Can't be undone");
    expect(within(verification).getByTestId("prime-radiant-revert-locked-why")).toHaveTextContent(
      "A confirmed fact is not undone: the answers it replaced stay retired. To change it, confirm the right answer.",
    );
    expect(within(ingest).getByTestId("prime-radiant-revert")).toBeEnabled();
    expect(within(ingest).queryByTestId("prime-radiant-revert-locked")).toBeNull();
  });

  it("says in the owner's words when the server refuses an undo of a verification", async () => {
    revertRefusal = {
      status: 409,
      body: {
        error: "That change verified a fact, and a verification is never undone.",
        code: "lint_blocked",
        findings: [{ rule: "verification-undo", path: "entities/acme-widgets.md", message: "x" }],
      },
    };
    await mount();
    await openTab("browse");
    fireEvent.click(await screen.findByTestId("prime-radiant-page-row"));
    fireEvent.click(await screen.findByTestId("prime-radiant-page-history"));
    const commit = await screen.findByTestId("prime-radiant-commit");
    fireEvent.click(within(commit).getByTestId("prime-radiant-revert"));
    fireEvent.click(within(await screen.findByRole("alertdialog")).getAllByRole("button").at(-1) as HTMLElement);
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent(/Not undone: that change confirmed a fact, and the answers it replaced stay retired/);
    expect(alert).not.toHaveTextContent("verification-undo");
    expect(within(screen.getByTestId("prime-radiant-history")).queryByText(/The history shows it as change/)).toBeNull();
  });

  it("says so when a change was undone but the questions it had settled did not open again", async () => {
    revertRefusal = { status: 200, body: { reverted: "a".repeat(40), commit: "b".repeat(40), changed: [], reopened: 0, reopenPending: true } };
    await mount();
    await openTab("browse");
    fireEvent.click(await screen.findByTestId("prime-radiant-page-row"));
    fireEvent.click(await screen.findByTestId("prime-radiant-page-history"));
    fireEvent.click(within(await screen.findByTestId("prime-radiant-commit")).getByTestId("prime-radiant-revert"));
    fireEvent.click(within(await screen.findByRole("alertdialog")).getAllByRole("button").at(-1) as HTMLElement);
    const note = await screen.findByText(/the questions this change had settled did not open again/);
    expect(note.closest("[data-tone]")).toHaveAttribute("data-tone", "warn");
    expect(within(screen.getByTestId("prime-radiant-history")).queryByText(/The history shows it as change/)).toBeNull();
  });

  it("sends one undo however fast Confirm is pressed twice", async () => {
    await mount();
    await openTab("browse");
    fireEvent.click(await screen.findByTestId("prime-radiant-page-row"));
    fireEvent.click(await screen.findByTestId("prime-radiant-page-history"));
    const commit = await screen.findByTestId("prime-radiant-commit");
    fireEvent.click(within(commit).getByTestId("prime-radiant-revert"));
    const confirm = within(await screen.findByRole("alertdialog")).getAllByRole("button").at(-1) as HTMLElement;
    // Both clicks land before React re-renders, as a fast double click can.
    act(() => {
      confirm.click();
      confirm.click();
    });
    await waitFor(() => expect(calls.some((c) => c.url.endsWith("/revert"))).toBe(true));
    await act(async () => { await new Promise((r) => setTimeout(r, 20)); });
    expect(calls.filter((c) => c.url.endsWith("/revert"))).toHaveLength(1);
  });

  it("shows model usage in Settings as tokens, never money, and names embeddings as not measured", async () => {
    await mount();
    await openTab("settings");
    fireEvent.click(await screen.findByTestId("prime-radiant-usage-more"));
    const total = await screen.findByTestId("prime-radiant-usage-total");
    expect(total).toHaveTextContent("Requests to the model: 3 · tokens: 1.5K (sent 1.2K, received 300)");
    expect(screen.getByTestId("prime-radiant-usage-not-measured")).toHaveTextContent(/not counted/i);
    expect(screen.getByTestId("prime-radiant-usage-by-task")).toHaveTextContent("Writing pages 1.5K · second-pass 200");
    expect(within(screen.getByRole("region", { name: "By run" })).getByRole("table")).toHaveTextContent("1.2K");
    expect(screen.getByTestId("prime-radiant-app").textContent).not.toMatch(/\$|USD|US dollars|cost/i);
  });

  it("meters Prime Radiant's tokens against the ClawBox AI allowance, and says what stops when it is spent", async () => {
    const first = await mount();
    await openTab("settings");
    const meter = await screen.findByTestId("prime-radiant-usage-allowance");
    // Approximate, and said so: only the calls that answered are recorded.
    expect(meter).toHaveTextContent(
      "In the last 7 days: 6 requests, about 6.1K tokens. They count against this box's ClawBox AI allowance, as chat does. Requests that got no answer are not in this number.",
    );
    expect(screen.getByTestId("prime-radiant-usage-allowance-weekly")).toHaveTextContent(/^34% of this week's allowance is usedmore from .+/);
    expect(screen.queryByTestId("prime-radiant-usage-allowance-spent")).toBeNull();
    expect(calls.some((c) => c.url.endsWith("/costs?allowance=1"))).toBe(true);
    first.unmount();

    allowanceAccount = {
      available: true, plan: "max", timeZone: "UTC",
      weekly: { used: 10_000_000, limit: 10_000_000, percentUsed: 100, isOverLimit: true, resetAt: "2026-01-09T14:05:00.000Z" },
      burst: null,
    };
    const spent = await mount();
    await openTab("settings");
    expect(await screen.findByTestId("prime-radiant-usage-allowance-spent")).toHaveTextContent(/Your allowance is used up until .+\. Adding documents waits, and the nightly tidy-up skips what needs the model\.$/);
    expect(screen.getByTestId("prime-radiant-usage-allowance-weekly")).toHaveTextContent(/^100% of this week's allowance is used$/);
    spent.unmount();

    allowanceAccount = { available: false, reason: "unreachable" };
    await mount();
    await openTab("settings");
    expect(await screen.findByTestId("prime-radiant-usage-allowance-unread")).toHaveTextContent(/could not be read just now/);
    expect(screen.queryByTestId("prime-radiant-usage-allowance-weekly")).toBeNull();
  });

  it("says the box's own engine writes, shows its calls apart, and warns of no spent allowance it does not use (TASK-2501 PR-C)", async () => {
    allowanceEngine = "local";
    allowanceLocal = { calls: 4, tokensIn: 9000, tokensOut: 1200, usdEstimate: 0 };
    allowanceAccount = {
      available: true, plan: "max", timeZone: "UTC",
      weekly: { used: 10_000_000, limit: 10_000_000, percentUsed: 100, isOverLimit: true, resetAt: "2026-01-09T14:05:00.000Z" },
      burst: null,
    };
    const local = await mount();
    await openTab("settings");
    expect(await screen.findByTestId("prime-radiant-usage-engine-local")).toHaveTextContent("The box's own model writes the pages, not ClawBox AI.");
    expect(screen.getByTestId("prime-radiant-usage-local")).toHaveTextContent(
      "In the last 7 days: 4 requests to the box's own model, about 10.2K tokens. They count against no allowance.",
    );
    expect(screen.queryByTestId("prime-radiant-usage-allowance-spent")).toBeNull();
    local.unmount();

    // Back on ClawBox AI: the week's local calls still show, the engine line does not.
    allowanceEngine = "clawbox-ai";
    await mount();
    await openTab("settings");
    expect(await screen.findByTestId("prime-radiant-usage-local")).toHaveTextContent(/4 requests to the box's own model/);
    expect(screen.queryByTestId("prime-radiant-usage-engine-local")).toBeNull();
    expect(screen.getByTestId("prime-radiant-usage-allowance-spent")).toBeInTheDocument();
  });

  it("merges a held night from the nightly card", async () => {
    nightlyRuns = [{
      id: "run-0123456789ab", kind: "nightly", branch: "dream/2026-01-05", status: "held", trigger: "schedule",
      startedAt: "2026-01-05T03:00:00.000Z", finishedAt: "2026-01-05T03:10:00.000Z", usdEstimate: 0.01, summary: { held: ["verified"] },
    }];
    await mount();
    await openTab("settings");
    fireEvent.click(await screen.findByTestId("prime-radiant-nightly-merge"));
    await waitFor(() => {
      expect(calls.find((c) => c.url.endsWith("/nightly/run"))?.body).toEqual({ merge: "dream/2026-01-05" });
    });
  });

  it("says what each night came to in five counts, and nothing of it for a night from before they were counted", async () => {
    const night = (id: string, status: string, summary: unknown) => ({ id, kind: "nightly", branch: null, status, trigger: "schedule", startedAt: "2026-01-05T03:00:00.000Z", finishedAt: "2026-01-05T03:10:00.000Z", usdEstimate: 0, summary });
    const putBack = [{ path: "concepts/a.md", reason: "lint", rule: "atomic-too-long" }];
    nightlyRuns = [
      night("run-0123456789ab", "merged", { mergedPages: 12, putBack, settled: { settled: 3 }, assistant: { sent: 10 }, people: { waiting: 2 } }),
      night("run-0123456789ac", "merged", { putBack, settled: { settled: 3 } }),
      night("run-0123456789ad", "failed", { mergedPages: 0, putBack: [], settled: { settled: 0 }, assistant: { sent: 0 }, people: null }),
      night("run-0123456789ae", "interrupted", null),
    ];
    await mount();
    await openTab("settings");
    const rows = await screen.findAllByTestId("prime-radiant-nightly-run-row");
    expect(rows).toHaveLength(4);
    expect(within(rows[0]).getAllByRole("listitem", { hidden: true }).map((li) => li.textContent)).toEqual([
      "Merged: 12", "Put back: 1", "Settled alone: 3", "Sent to the assistant: 10", "Waiting for people: 2",
    ]);
    for (const old of rows.slice(1)) expect(within(old).queryByTestId("prime-radiant-nightly-counts")).toBeNull();
  });

  it("counts apart what was no contradiction at all", async () => {
    nightlyRuns = [{
      id: "run-0123456789ab", kind: "nightly", branch: null, status: "merged", trigger: "schedule", startedAt: "2026-01-05T03:00:00.000Z", finishedAt: "2026-01-05T03:10:00.000Z", usdEstimate: 0,
      summary: { mergedPages: 1, putBack: [], settled: { settled: 9, byReason: { "same-fact": 2, "both-hold": 7 } }, assistant: { sent: 0 }, people: { waiting: 0 } },
    }];
    await mount();
    await openTab("settings");
    const counts = await screen.findByTestId("prime-radiant-nightly-counts");
    expect(within(counts).getAllByRole("listitem", { hidden: true }).map((li) => li.textContent).slice(2, 4)).toEqual(["Settled alone: 9", "Of these, no contradiction: 7"]);
  });

  it("says a started nightly pass has started only while it runs, and no longer once it has ended (B9)", async () => {
    await mount();
    await openTab("settings");
    fireEvent.click(await screen.findByTestId("prime-radiant-nightly-run"));
    expect(await screen.findByText("It has started.")).toBeInTheDocument();
    // The pass merges; while it runs the page looks again by itself.
    nightlyRunning = null;
    nightlyRuns = [{ ...(nightlyRuns[0] as object), status: "done", finishedAt: "2026-01-06T09:05:00.000Z" }];
    await waitFor(() => expect(screen.getByTestId("prime-radiant-nightly-run-row")).toHaveAttribute("data-status", "done"), { timeout: 8000 });
    expect(screen.queryByText("It has started.")).toBeNull();
  });

  it("offers no second opinion and never sends an Opus section, even to an older server that still has one", async () => {
    olderOpusServer = true;
    await mount();
    await openTab("settings");
    await changeSomething();
    const settings = screen.getByTestId("prime-radiant-settings");
    expect(settings.textContent).not.toMatch(/second opinion|Opus|Claude subscription|Pages per night/i);
    expect(settings.querySelector('[data-testid^="prime-radiant-opus"]')).toBeNull();
    fireEvent.click(screen.getByTestId("prime-radiant-settings-save"));
    await waitFor(() => {
      const put = calls.find((c) => c.url.endsWith("/settings") && c.method === "PUT");
      expect(put).toBeDefined();
      expect(put?.body as Record<string, unknown>).not.toHaveProperty("opus");
    });
  });

  it("shows the company field and the structure switch, and saves them with the rest", async () => {
    structureSettings = { enabled: true, company: "", enrichTop: 25, modelFallback: 25 };
    await mount();
    await openTab("settings");
    fireEvent.change(await screen.findByTestId("prime-radiant-company"), { target: { value: "  Acme Widgets Ltd " } });
    fireEvent.click(screen.getByTestId("prime-radiant-structure"));
    fireEvent.click(screen.getByTestId("prime-radiant-settings-save"));
    await waitFor(() => {
      const put = calls.find((c) => c.url.endsWith("/settings") && c.method === "PUT");
      expect((put?.body as { structure: unknown }).structure).toEqual({ enabled: false, company: "Acme Widgets Ltd" });
    });
  });

  it("offers no structure fields to a server from before them, and sends none", async () => {
    await mount();
    await openTab("settings");
    await changeSomething();
    expect(screen.queryByTestId("prime-radiant-company")).toBeNull();
    expect(screen.queryByTestId("prime-radiant-structure")).toBeNull();
    fireEvent.click(screen.getByTestId("prime-radiant-settings-save"));
    await waitFor(() => {
      const put = calls.find((c) => c.url.endsWith("/settings") && c.method === "PUT");
      expect(put).toBeDefined();
      expect((put?.body as Record<string, unknown>).structure).toBeUndefined();
    });
  });

  it("shows the search index size limit with its default, refuses one out of range and saves it", async () => {
    searchIndexLimitMb = 256;
    await mount();
    await openTab("settings");
    fireEvent.click(await screen.findByTestId("prime-radiant-advanced"));
    const limit = await screen.findByTestId("prime-radiant-search-index-limit");
    expect(limit).toHaveValue(256);
    expect(screen.getByTestId("prime-radiant-settings")).toHaveTextContent("Usually 160 MB");
    fireEvent.change(limit, { target: { value: "16" } });
    fireEvent.click(screen.getByTestId("prime-radiant-settings-save"));
    expect(await screen.findByRole("alert")).toHaveTextContent("Room for searching must be a whole number of MB from 32 to 4096.");
    expect(calls.some((c) => c.url.endsWith("/settings") && c.method === "PUT")).toBe(false);
    fireEvent.change(limit, { target: { value: "512" } });
    fireEvent.click(screen.getByTestId("prime-radiant-settings-save"));
    await waitFor(() => {
      const put = calls.find((c) => c.url.endsWith("/settings") && c.method === "PUT");
      expect((put?.body as { search: unknown }).search).toEqual({ indexLimitMb: 512 });
    });
  });

  it("offers Anthropic as the model provider, says when no API key is saved, and saves the choice with the Claude model", async () => {
    modelServer = { provider: "auto", keySaved: false };
    await mount();
    await openTab("settings");
    expect(await screen.findByTestId("prime-radiant-model-auto")).toBeChecked();
    expect(screen.queryByTestId("prime-radiant-claude-model")).toBeNull();
    fireEvent.click(screen.getByTestId("prime-radiant-model-anthropic"));
    expect(await screen.findByTestId("prime-radiant-claude-model")).toHaveValue("claude-sonnet-5-5");
    expect(screen.getByTestId("prime-radiant-model-no-key")).toHaveTextContent("No Anthropic key is saved on this box yet.");
    fireEvent.change(screen.getByTestId("prime-radiant-claude-model"), { target: { value: "claude-haiku-5-5" } });
    fireEvent.click(screen.getByTestId("prime-radiant-settings-save"));
    await waitFor(() => {
      const put = calls.find((c) => c.url.endsWith("/settings") && c.method === "PUT");
      expect((put?.body as { model: unknown }).model).toEqual({ provider: "anthropic", anthropicModel: "claude-haiku-5-5" });
    });
  });

  it("offers no model provider to a server that does not know it, and sends none", async () => {
    await mount();
    await openTab("settings");
    await changeSomething();
    expect(screen.queryByTestId("prime-radiant-model-provider")).toBeNull();
    fireEvent.click(screen.getByTestId("prime-radiant-settings-save"));
    await waitFor(() => {
      const put = calls.find((c) => c.url.endsWith("/settings") && c.method === "PUT");
      expect(put?.body).not.toHaveProperty("model");
    });
  });

  it("says the owner's Anthropic account writes the pages, and that a spent ClawBox AI allowance stops nothing then (TASK-2874)", async () => {
    allowanceEngine = "anthropic";
    allowanceAccount = {
      available: true, plan: "max", timeZone: "UTC",
      weekly: { used: 10_000_000, limit: 10_000_000, percentUsed: 100, isOverLimit: true, resetAt: "2026-01-09T14:05:00.000Z" },
      burst: null,
    };
    await mount();
    await openTab("settings");
    expect(await screen.findByTestId("prime-radiant-usage-engine-anthropic")).toHaveTextContent("Your own Anthropic account writes the pages");
    expect(screen.queryByTestId("prime-radiant-usage-allowance-spent")).toBeNull();
  });

  it("offers no index size limit to a server that does not know it, and sends none", async () => {
    await mount();
    await openTab("settings");
    await changeSomething();
    expect(screen.queryByTestId("prime-radiant-search-index-limit")).toBeNull();
    fireEvent.click(screen.getByTestId("prime-radiant-settings-save"));
    await waitFor(() => {
      const put = calls.find((c) => c.url.endsWith("/settings") && c.method === "PUT");
      expect(put?.body).not.toHaveProperty("search");
    });
  });

  it("shows the Memory switches, what each one on holds now, and saves them", async () => {
    inMemory = { on: { pages: true, pageBodies: false, searchVectors: true }, memory: { pages: 183.4 * 1_048_576, pageBodies: 0, searchVectors: 0 } };
    await mount();
    await openTab("settings");
    fireEvent.click(await screen.findByTestId("prime-radiant-advanced"));
    const pages = await screen.findByTestId("prime-radiant-memory-pages");
    expect(pages).toBeChecked();
    expect(screen.getByTestId("prime-radiant-memory-pageBodies")).not.toBeChecked();
    expect(screen.getByTestId("prime-radiant-memory-pages-held")).toHaveTextContent("Uses about 183.4 MB now.");
    expect(screen.queryByTestId("prime-radiant-memory-pageBodies-held")).toBeNull();
    expect(screen.getByTestId("prime-radiant-memory-searchVectors-held")).toHaveTextContent("Nothing yet. It fills when it is first needed.");
    fireEvent.click(screen.getByTestId("prime-radiant-memory-pageBodies"));
    fireEvent.click(screen.getByTestId("prime-radiant-memory-searchVectors"));
    fireEvent.click(screen.getByTestId("prime-radiant-settings-save"));
    await waitFor(() => {
      const put = calls.find((c) => c.url.endsWith("/settings") && c.method === "PUT");
      expect((put?.body as { inMemory: unknown }).inMemory).toEqual({ pages: true, pageBodies: true, searchVectors: false });
    });
  });

  it("offers no Memory switches to a server from before them, and sends none", async () => {
    await mount();
    await openTab("settings");
    await changeSomething();
    expect(screen.queryByTestId("prime-radiant-memory")).toBeNull();
    fireEvent.click(screen.getByTestId("prime-radiant-settings-save"));
    await waitFor(() => {
      const put = calls.find((c) => c.url.endsWith("/settings") && c.method === "PUT");
      expect(put?.body).not.toHaveProperty("inMemory");
    });
  });

  it("shows the tokens an import and a night used, and no money", async () => {
    ingestJobs = [DEAD_JOB];
    nightlyRuns = [{
      id: "run-0123456789ab", kind: "nightly", branch: null, status: "done", trigger: "schedule",
      startedAt: "2026-01-05T03:00:00.000Z", finishedAt: "2026-01-05T03:10:00.000Z", usdEstimate: 0.42,
      summary: { ingest: { jobId: "job-night" } },
    }];
    await mount();
    await openTab("ingest");
    const job = await screen.findByTestId("prime-radiant-ingest-job");
    await waitFor(() => expect(job).toHaveTextContent("Pages: 2, from 2 of 3 files · 4.6K tokens"));
    expect(screen.getByTestId("prime-radiant-app").textContent).not.toMatch(/\$|USD/);
    await openTab("settings");
    // The night's own calls and those of the import it ran.
    expect(await screen.findByTestId("prime-radiant-nightly-tokens")).toHaveTextContent("1.5K tokens");
    expect(screen.getByTestId("prime-radiant-nightly").textContent).not.toMatch(/\$|0\.42/);
  });

  it("refuses a dropped file it cannot read before uploading anything", async () => {
    await mount();
    await openTab("ingest");
    const input = await screen.findByTestId("prime-radiant-file-input");
    fireEvent.change(input, { target: { files: [new File(["x"], "photo.png", { type: "image/png" })] } });
    expect(await screen.findByText(/photo\.png/)).toBeInTheDocument();
    expect(calls.some((c) => c.url.includes("/ingest/upload"))).toBe(false);
  });

  it("says why an upload was refused, and no longer says it is uploading", async () => {
    uploadRefused = true;
    await mount();
    await openTab("ingest");
    fireEvent.change(await screen.findByTestId("prime-radiant-file-input"), { target: { files: [new File(["Acme canteen menu."], "canteen-menu.md", { type: "text/markdown" })] } });
    expect(await screen.findByRole("alert")).toBeInTheDocument();
    expect(screen.queryByText(/Uploading/)).toBeNull();
    expect(calls.some((c) => c.url.endsWith("/ingest") && c.method === "POST")).toBe(false);
  });

  it("shows the pages after the first 500 too, when asked for more", async () => {
    listed = Array.from({ length: 503 }, (_, i) => ({ ...LIST_ENTRY, path: `notes/page-${i}.md`, title: `Page ${i}` }));
    status = { ...status, vault: { ...(status.vault as Record<string, unknown>), pages: 503 } };
    await mount();
    await openTab("browse");
    await waitFor(() => expect(screen.getAllByTestId("prime-radiant-page-row")).toHaveLength(500), { timeout: 5000 });
    fireEvent.click(screen.getByTestId("prime-radiant-browse-more"));
    await waitFor(() => expect(screen.getAllByTestId("prime-radiant-page-row")).toHaveLength(503), { timeout: 5000 });
    expect(screen.queryByTestId("prime-radiant-browse-more")).toBeNull();
  });

  it("asks for no more pages of the old list once a filter is set", async () => {
    listed = Array.from({ length: 503 }, (_, i) => ({ ...LIST_ENTRY, path: `notes/page-${i}.md`, title: `Page ${i}` }));
    await mount();
    await openTab("browse");
    const more = await screen.findByTestId("prime-radiant-browse-more", undefined, { timeout: 5000 });
    fireEvent.change(screen.getByTestId("prime-radiant-browse-q"), { target: { value: "page" } });
    fireEvent.click(more);
    await waitFor(() => expect(calls.some((c) => c.url.includes("/pages?") && c.url.includes("q=page"))).toBe(true));
    expect(calls.filter((c) => c.url.includes("q=page") && c.url.includes("offset=")).map((c) => c.url)).toEqual([]);
  });

  it("keeps settings that are not saved yet while another page is looked at", async () => {
    await mount();
    await openTab("settings");
    await changeSomething();
    await openTab("browse");
    await openTab("settings");
    expect(await screen.findByTestId("prime-radiant-settings-save")).toBeInTheDocument();
  });

  it("keeps a change made while a save runs, also from Settings opened again meanwhile", async () => {
    await mount();
    await openTab("settings");
    await changeSomething();
    const put = hold((url, method) => url.endsWith("/settings") && method === "PUT");
    fireEvent.click(screen.getByTestId("prime-radiant-settings-save"));
    await openTab("browse");
    await openTab("settings");
    fireEvent.click(await screen.findByTestId("prime-radiant-nightly-enabled"));
    expect(screen.getByTestId("prime-radiant-nightly-enabled")).not.toBeChecked();
    await act(async () => { put.release(); });
    await waitFor(() => expect(calls.filter((c) => c.url.endsWith("/status")).length).toBeGreaterThan(1));
    expect(screen.getByTestId("prime-radiant-nightly-enabled")).not.toBeChecked();
    expect(screen.getByTestId("prime-radiant-settings-save")).toBeInTheDocument();
  });

  it("adds the home folder to the form as it is when the box answers, not as it was when asked", async () => {
    await mount();
    await openTab("settings");
    const browse = hold((url) => url.startsWith("/setup-api/coding-agent/browse"));
    fireEvent.click(await screen.findByTestId("prime-radiant-nightly-folders-home"));
    fireEvent.click(screen.getByTestId("prime-radiant-contradictions"));
    expect(screen.getByTestId("prime-radiant-contradictions")).not.toBeChecked();
    await act(async () => { browse.release(); });
    await waitFor(() => expect(screen.getByTestId("prime-radiant-nightly-folders")).toHaveTextContent("/srv/box"));
    expect(screen.getByTestId("prime-radiant-contradictions")).not.toBeChecked();
  });

  it("reads the list from the top again when pages came in further up and the next ones bring nothing new", async () => {
    const page = (i: number) => ({ ...LIST_ENTRY, path: `notes/page-${i}.md`, title: `Page ${i}` });
    listed = Array.from({ length: 501 }, (_, i) => page(i));
    await mount();
    await openTab("browse");
    const more = await screen.findByTestId("prime-radiant-browse-more", undefined, { timeout: 5000 });
    // A page is written before all of them, and then the last one is known: 501 of 502 on screen.
    listed = [page(900), ...listed];
    fireEvent.click(more);
    await waitFor(() => expect(screen.getAllByTestId("prime-radiant-page-row")).toHaveLength(501));
    fireEvent.click(screen.getByTestId("prime-radiant-browse-more"));
    await waitFor(() => expect(screen.getByTestId("prime-radiant-page-list")).toHaveTextContent("Page 900"));
  });

  it("asks nothing more for a list that a filter has replaced", async () => {
    const page = (i: number) => ({ ...LIST_ENTRY, path: `notes/page-${i}.md`, title: `Page ${i}` });
    listed = Array.from({ length: 501 }, (_, i) => page(i));
    await mount();
    await openTab("browse");
    const more = await screen.findByTestId("prime-radiant-browse-more", undefined, { timeout: 5000 });
    // One came in further up and one went at the end: the next page brings only what is here.
    listed = [page(900), ...listed.slice(0, 500)];
    const next = hold((url) => url.includes("offset=500"));
    fireEvent.click(more);
    fireEvent.change(screen.getByTestId("prime-radiant-browse-type"), { target: { value: "entity" } });
    await waitFor(() => expect(screen.getByTestId("prime-radiant-page-list")).toHaveTextContent("Page 900"));
    const before = vi.mocked(globalThis.fetch).mock.calls.length;
    await act(async () => { next.release(); await new Promise((r) => setTimeout(r, 20)); });
    expect(vi.mocked(globalThis.fetch).mock.calls.slice(before).filter(([url]) => String(url).includes("/pages"))).toEqual([]);
  });

  it("does not show the old list's failure over the list a filter brought", async () => {
    listed = Array.from({ length: 503 }, (_, i) => ({ ...LIST_ENTRY, path: `notes/page-${i}.md`, title: `Page ${i}` }));
    await mount();
    await openTab("browse");
    const more = await screen.findByTestId("prime-radiant-browse-more", undefined, { timeout: 5000 });
    const next = hold((url) => url.includes("offset=500"));
    fireEvent.click(more);
    fireEvent.change(screen.getByTestId("prime-radiant-browse-type"), { target: { value: "entity" } });
    await waitFor(() => expect(screen.getByTestId("prime-radiant-browse")).toHaveTextContent("Found: 503"));
    await act(async () => { next.release(false); });
    expect(screen.queryByText("Not now.")).toBeNull();
  });

  it("never calls the wiki empty because a search found nothing and the whole list then failed", async () => {
    await mount();
    await openTab("browse");
    await screen.findByTestId("prime-radiant-page-list");
    const all = listed;
    listed = [];
    fireEvent.change(screen.getByTestId("prime-radiant-browse-type"), { target: { value: "entity" } });
    await screen.findByTestId("prime-radiant-browse-none");
    listed = all;
    const unfiltered = hold((url) => url.includes("/pages?") && !url.includes("type="));
    fireEvent.click(within(screen.getByTestId("prime-radiant-browse-none")).getByRole("button"));
    expect(screen.getByTestId("prime-radiant-browse-type")).toBeInTheDocument();
    unfiltered.release(false);
    expect(await screen.findByText("Not now.")).toBeInTheDocument();
    expect(screen.getByTestId("prime-radiant-browse-type")).toBeInTheDocument();
  });

  it("reads the review queue again when the filter that is on already is picked after a failure", async () => {
    await mount();
    const queue = hold((url) => url.includes("/review?status=open"));
    await openTab("review");
    queue.release(false);
    expect(await screen.findByText("Not now.")).toBeInTheDocument();
    fireEvent.click(screen.getByTestId("prime-radiant-review-status-open"));
    await waitFor(() => expect(screen.queryByText("Not now.")).toBeNull());
    expect((await screen.findAllByText(REVIEW_ITEM.candidates[0].text)).length).toBeGreaterThan(0);
  });

  it("keeps the failed files of one import open when another import's list fails late", async () => {
    ingestJobs = [DEAD_JOB, { ...DEAD_JOB, id: "job-other" }];
    await mount();
    await openTab("ingest");
    const other = hold((url) => url.endsWith("/ingest/job-other"));
    const [dead, late] = await screen.findAllByTestId("prime-radiant-dead-letter-toggle");
    fireEvent.click(late);
    fireEvent.click(dead);
    expect(await screen.findByText(/broken\.pdf/)).toBeInTheDocument();
    await act(async () => { other.release(false); });
    expect(screen.getByText(/broken\.pdf/)).toBeInTheDocument();
  });

  it("gives the keyboard back to Add when the question form is shut", async () => {
    await mount();
    await openTab("questions");
    const add = await screen.findByTestId("prime-radiant-golden-add");
    add.focus();
    fireEvent.click(add);
    expect(await screen.findByTestId("prime-radiant-golden-question")).toHaveFocus();
    fireEvent.keyDown(document.activeElement!, { key: "Escape" });
    await waitFor(() => expect(add).toHaveFocus());
  });

  it("ingests a picked folder, follows its progress over SSE and can stop it", async () => {
    vi.stubGlobal("EventSource", FakeEventSource);
    await mount();
    await openTab("ingest");
    await pickFolder();
    fireEvent.click(screen.getByTestId("prime-radiant-ingest-start"));
    await waitFor(() => {
      expect(calls.find((c) => c.url.endsWith("/ingest") && c.method === "POST")?.body).toEqual({ folders: ["/srv/box/acme-docs"] });
    });
    const running = await screen.findByTestId("prime-radiant-ingest-running");
    expect(FakeEventSource.last?.url).toBe("/setup-api/prime-radiant/ingest/job-run/events");

    act(() => {
      FakeEventSource.last?.emit("job", { ...RUNNING_JOB, done: 1, pages: 1 });
      FakeEventSource.last?.emit("file", { seq: 1, label: "~/acme-docs/overview.md", status: "done", pages: ["entities/acme-widgets.md"] });
    });
    expect(await within(running).findByTestId("prime-radiant-ingest-files")).toHaveTextContent("overview.md");
    expect(within(running).getByRole("progressbar")).toHaveAttribute("aria-valuenow", "33");

    fireEvent.click(within(running).getByTestId("prime-radiant-ingest-stop"));
    await waitFor(() => {
      expect(calls.some((c) => c.url.endsWith("/ingest/job-run") && c.method === "DELETE")).toBe(true);
    });

    // A Stop settles the job as stopped: the row says so, and what it did not reach waits.
    const stopped = { ...STOPPED_JOB, id: RUNNING_JOB.id };
    ingestJobs = [stopped];
    act(() => { FakeEventSource.last?.emit("end", stopped); });
    await waitFor(() => expect(screen.queryByTestId("prime-radiant-ingest-running")).toBeNull());
    expect(FakeEventSource.last?.closed).toBe(true);
    const row = await screen.findByTestId("prime-radiant-ingest-job");
    expect(row).toHaveTextContent(/^Stopped/);
    expect(row).not.toHaveTextContent(/Finished|Could not be added/);
    expect(within(row).getByTestId("prime-radiant-ingest-job-waits")).toHaveTextContent(/^Waiting for the next run: 2$/);
  });

  it("shows a stopped import as Stopped, what it did not reach waiting — never as failed — and retries it", async () => {
    ingestJobs = [STOPPED_JOB];
    await mount();
    await openTab("ingest");
    const job = await screen.findByTestId("prime-radiant-ingest-job");
    expect(job).toHaveTextContent(/^Stopped/);
    expect(job).not.toHaveTextContent(/Finished|Cut short|Could not be added/);
    // The owner's own Stop is no error: said in their language, never in red.
    const note = within(job).getByTestId("prime-radiant-ingest-job-stopped");
    expect(note).toHaveTextContent("What was already written stays. The files it did not reach are fine; “Try these again” reads them.");
    expect(note.closest(".k-note")).toBeNull();
    expect(job).not.toHaveTextContent("The ingest was stopped.");
    expect(within(job).getByTestId("prime-radiant-ingest-job-waits")).toHaveTextContent(/^Waiting for the next run: 2$/);
    // Nothing failed, so there is no list of failed files; the button the text names is in sight.
    expect(within(job).queryByTestId("prime-radiant-dead-letter-toggle")).toBeNull();
    fireEvent.click(await screen.findByTestId("prime-radiant-dead-letter-retry"));
    await waitFor(() => {
      expect(calls.some((c) => c.url.endsWith(`/ingest/${STOPPED_JOB.id}/retry`) && c.method === "POST")).toBe(true);
    });
  });

  it("says only that the written pages stay for a stop that left nothing waiting", async () => {
    ingestJobs = [{ ...STOPPED_JOB, queued: 0, done: 3, pages: 3, error: "The ingest was stopped." }];
    await mount();
    await openTab("ingest");
    const job = await screen.findByTestId("prime-radiant-ingest-job");
    expect(within(job).getByTestId("prime-radiant-ingest-job-stopped")).toHaveTextContent(/^What was already written stays\.$/);
    expect(within(job).queryByTestId("prime-radiant-dead-letter-toggle")).toBeNull();
    expect(within(job).queryByTestId("prime-radiant-dead-letter-retry")).toBeNull();
  });

  it("names a dropped-files job and a retry by what they are, never by their staging path", async () => {
    ingestJobs = [
      { ...DEAD_JOB, id: "job-drop", kind: "upload", folders: ["upload/fac237031c582092"] },
      { ...DEAD_JOB, id: "job-again", kind: "retry", folders: ["retry/job-dead"], retryOf: "job-dead" },
      DEAD_JOB,
    ];
    await mount();
    await openTab("ingest");
    const sources = (await screen.findAllByTestId("prime-radiant-ingest-job-source")).map((s) => s.textContent);
    expect(sources).toEqual(["Dropped files", "Tried again from an earlier import", "~/acme-docs"]);
    expect(screen.getByTestId("prime-radiant-ingest-jobs").textContent).not.toMatch(/upload\/|retry\//);
  });

  it("keeps a drag over the drop zone to itself: the desktop under it never hears it, and nothing stays lit after the drop", async () => {
    const heard: string[] = [];
    const listen = (e: Event) => heard.push(e.type);
    const types = ["dragenter", "dragover", "dragleave", "drop"];
    for (const type of types) document.addEventListener(type, listen);
    try {
      await mount();
      await openTab("ingest");
      const zone = await screen.findByTestId("prime-radiant-dropzone");
      const child = within(zone).getByText("Drop documents here");
      const dataTransfer = { types: ["Files"], files: [new File(["Acme canteen menu."], "canteen-menu.md", { type: "text/markdown" })] };
      fireEvent.dragEnter(zone, { dataTransfer });
      expect(zone).toHaveAttribute("data-dragging", "true");
      // Onto a child of the zone: the zone is left and the child entered, and the zone stays lit.
      fireEvent.dragEnter(child, { dataTransfer });
      fireEvent.dragLeave(zone, { dataTransfer });
      fireEvent.dragOver(child, { dataTransfer });
      expect(zone).toHaveAttribute("data-dragging", "true");
      fireEvent.drop(child, { dataTransfer });
      expect(zone).not.toHaveAttribute("data-dragging");
      await waitFor(() => expect(calls.some((c) => c.url.includes("/ingest/upload"))).toBe(true));
      // Out and back in, then away: lit only while the drag is over it.
      fireEvent.dragEnter(zone, { dataTransfer });
      fireEvent.dragLeave(zone, { dataTransfer });
      expect(zone).not.toHaveAttribute("data-dragging");
      expect(heard).toEqual([]);
    } finally {
      for (const type of types) document.removeEventListener(type, listen);
    }
  });

  it("clears a failed stop's error when the next stop goes through", async () => {
    vi.stubGlobal("EventSource", FakeEventSource);
    stopRefusals = [500];
    await mount();
    await openTab("ingest");
    await pickFolder();
    fireEvent.click(screen.getByTestId("prime-radiant-ingest-start"));
    const running = await screen.findByTestId("prime-radiant-ingest-running");
    fireEvent.click(within(running).getByTestId("prime-radiant-ingest-stop"));
    expect(await screen.findByText(/could not be stopped/)).toBeInTheDocument();
    await waitFor(() => expect(within(running).getByTestId("prime-radiant-ingest-stop")).not.toBeDisabled());
    fireEvent.click(within(running).getByTestId("prime-radiant-ingest-stop"));
    await waitFor(() => {
      expect(calls.filter((c) => c.url.endsWith("/ingest/job-run") && c.method === "DELETE")).toHaveLength(2);
    });
    await waitFor(() => expect(screen.queryByText(/could not be stopped/)).toBeNull());
  });

  it("stops polling a job the box no longer has after the stream drops", async () => {
    vi.stubGlobal("EventSource", FakeEventSource);
    await mount();
    await openTab("ingest");
    await pickFolder();
    fireEvent.click(screen.getByTestId("prime-radiant-ingest-start"));
    await screen.findByTestId("prime-radiant-ingest-running");
    // The stream drops; the job read that follows answers 404 (the fake has no job-run GET).
    act(() => { FakeEventSource.last?.onerror?.(); });
    await waitFor(() => expect(screen.queryByTestId("prime-radiant-ingest-running")).toBeNull(), { timeout: 5000 });
    const reads = () => calls.filter((c) => c.url.endsWith("/ingest/job-run") && c.method === "GET").length;
    const seen = reads();
    expect(seen).toBe(1);
    await act(async () => { await new Promise((r) => setTimeout(r, 2300)); });
    expect(reads()).toBe(seen);
  });

  it("counts the picked folders before Start: documents, where they are, and what is left out and why", async () => {
    await mount();
    await openTab("ingest");
    // Nothing to start before a folder is picked.
    expect(screen.queryByTestId("prime-radiant-ingest-start")).toBeNull();
    fireEvent.click(await screen.findByTestId("prime-radiant-ingest-folders-add"));
    fireEvent.click(await screen.findByTestId("prime-radiant-ingest-folders-use"));
    // Start waits for the count.
    expect(screen.getByTestId("prime-radiant-ingest-start")).toBeDisabled();
    await screen.findByTestId("prime-radiant-ingest-preview", {}, { timeout: 3000 });
    await waitFor(() => expect(screen.getByTestId("prime-radiant-ingest-preview")).toHaveAttribute("data-state", "ready"));
    expect(calls.find((c) => c.url.endsWith("/ingest/preview"))?.body).toEqual({ folders: ["/srv/box/acme-docs"] });
    expect(screen.getByTestId("prime-radiant-ingest-preview")).toHaveTextContent("Documents to read: 3");
    expect(screen.getByTestId("prime-radiant-ingest-preview-folders")).toHaveTextContent("~/acme-docs/contracts");
    fireEvent.click(within(screen.getByTestId("prime-radiant-ingest-preview")).getByRole("button", { name: /Left out: 19/ }));
    const skips = screen.getByTestId("prime-radiant-ingest-preview-skips");
    expect(skips).toHaveTextContent("Programming projects: 2");
    expect(skips).toHaveTextContent("Licences and lists of changes: 4");
    expect(skips).toHaveTextContent("Logs and data files: 1");
    expect(skips).toHaveTextContent("Other kinds of files: 12");
    expect(skips).not.toHaveTextContent("Temporary");
    expect(screen.getByTestId("prime-radiant-ingest-preview")).toHaveTextContent("~/acme-docs/site");
    // Under the threshold: Start starts at once.
    fireEvent.click(screen.getByTestId("prime-radiant-ingest-start"));
    await waitFor(() => expect(calls.some((c) => c.url.endsWith("/ingest") && c.method === "POST")).toBe(true));
    expect(screen.queryByTestId("prime-radiant-ingest-confirm")).toBeNull();
  });

  it("asks before starting an import of more than 500 documents, and Cancel starts nothing", async () => {
    previewAnswer = { ...PREVIEW, documents: 1234, truncated: false };
    vi.stubGlobal("EventSource", FakeEventSource);
    await mount();
    await openTab("ingest");
    await pickFolder();
    fireEvent.click(screen.getByTestId("prime-radiant-ingest-start"));
    const confirm = await screen.findByTestId("prime-radiant-ingest-confirm");
    expect(confirm).toHaveTextContent("Read 1,234 documents?");
    expect(calls.some((c) => c.url.endsWith("/ingest") && c.method === "POST")).toBe(false);
    fireEvent.click(screen.getByTestId("prime-radiant-ingest-confirm-cancel"));
    expect(screen.queryByTestId("prime-radiant-ingest-confirm")).toBeNull();
    expect(calls.some((c) => c.url.endsWith("/ingest") && c.method === "POST")).toBe(false);

    fireEvent.click(screen.getByTestId("prime-radiant-ingest-start"));
    fireEvent.click(await screen.findByTestId("prime-radiant-ingest-confirm-start"));
    await waitFor(() => {
      expect(calls.find((c) => c.url.endsWith("/ingest") && c.method === "POST")?.body).toEqual({ folders: ["/srv/box/acme-docs"] });
    });
  });

  it("asks before starting when the folders could not be counted", async () => {
    previewAnswer = null;
    await mount();
    await openTab("ingest");
    await pickFolder();
    expect(await screen.findByTestId("prime-radiant-ingest-preview")).toHaveTextContent("could not be counted");
    fireEvent.click(screen.getByTestId("prime-radiant-ingest-start"));
    expect(await screen.findByTestId("prime-radiant-ingest-confirm")).toHaveTextContent("Read them anyway?");
    expect(calls.some((c) => c.url.endsWith("/ingest") && c.method === "POST")).toBe(false);
  });

  it("starts 500 documents without asking (only more than 500 asks)", async () => {
    previewAnswer = { ...PREVIEW, documents: 500 };
    await mount();
    await openTab("ingest");
    await pickFolder();
    fireEvent.click(screen.getByTestId("prime-radiant-ingest-start"));
    await waitFor(() => expect(calls.some((c) => c.url.endsWith("/ingest") && c.method === "POST")).toBe(true));
  });

  it("keeps Start off when the folders hold nothing to read", async () => {
    previewAnswer = { ...PREVIEW, documents: 0, topFolders: [] };
    await mount();
    await openTab("ingest");
    fireEvent.click(await screen.findByTestId("prime-radiant-ingest-folders-add"));
    fireEvent.click(await screen.findByTestId("prime-radiant-ingest-folders-use"));
    await waitFor(() => expect(screen.getByTestId("prime-radiant-ingest-preview")).toHaveAttribute("data-state", "ready"));
    expect(screen.getByTestId("prime-radiant-ingest-preview")).toHaveTextContent("nothing to read");
    expect(screen.getByTestId("prime-radiant-ingest-start")).toBeDisabled();
  });

  it("says when one import cannot read every document", async () => {
    previewAnswer = { ...PREVIEW, documents: 5000, truncated: true };
    await mount();
    await openTab("ingest");
    await pickFolder();
    expect(screen.getByTestId("prime-radiant-ingest-preview")).toHaveTextContent("At most 5,000 documents are read at a time.");
  });

  it("adds the home folder in one click", async () => {
    await mount();
    await openTab("ingest");
    fireEvent.click(await screen.findByTestId("prime-radiant-ingest-folders-home"));
    await waitFor(() => expect(calls.find((c) => c.url.endsWith("/ingest/preview"))?.body).toEqual({ folders: ["/srv/box"] }));
    expect(screen.getByTestId("prime-radiant-ingest-folders")).toHaveTextContent("/srv/box");
    await waitFor(() => expect(screen.getByTestId("prime-radiant-ingest-folders-home")).toBeDisabled());
  });

  it("shows what a running and a finished job left out, by reason", async () => {
    vi.stubGlobal("EventSource", FakeEventSource);
    ingestJobs = [{ ...DEAD_JOB, skips: { ...NO_SKIPS, temp: 3, verified: 1 } }];
    await mount();
    await openTab("ingest");
    // A changed document behind a verified page is never left out silently.
    expect(await screen.findByTestId("prime-radiant-ingest-job-skips")).toHaveTextContent(
      "Temporary or partial files: 3 · Changed documents of pages you confirmed (see “Needs you”): 1",
    );
    await pickFolder();
    fireEvent.click(screen.getByTestId("prime-radiant-ingest-start"));
    const running = await screen.findByTestId("prime-radiant-ingest-running");
    act(() => { FakeEventSource.last?.emit("job", { ...RUNNING_JOB, skips: { ...NO_SKIPS, codeProject: 4, tooLarge: 1 } }); });
    const line = await within(running).findByTestId("prime-radiant-ingest-skips");
    expect(line).toHaveTextContent("Left out: Programming projects: 4 · Too large to read: 1");
  });

  it("saves Skip code projects with the other ingest settings", async () => {
    await mount();
    await openTab("settings");
    const toggle = await screen.findByTestId("prime-radiant-skip-code-projects");
    expect(toggle).toBeChecked();
    fireEvent.click(toggle);
    fireEvent.click(screen.getByTestId("prime-radiant-settings-save"));
    await waitFor(() => {
      const put = calls.find((c) => c.url.endsWith("/settings") && c.method === "PUT");
      expect((put?.body as { ingest: { skipCodeProjects: boolean } }).ingest.skipCodeProjects).toBe(false);
    });
  });

  it("lists a job's dead letters and retries them", async () => {
    ingestJobs = [DEAD_JOB];
    await mount();
    await openTab("ingest");
    fireEvent.click(await screen.findByTestId("prime-radiant-dead-letter-toggle"));
    expect(await screen.findByTestId("prime-radiant-dead-letter")).toHaveTextContent("broken.pdf");
    fireEvent.click(screen.getByTestId("prime-radiant-dead-letter-retry"));
    await waitFor(() => {
      expect(calls.some((c) => c.url.endsWith("/ingest/job-dead/retry") && c.method === "POST")).toBe(true);
    });
  });

  it("shows what a spent allowance left waiting — never as failed — and retries it", async () => {
    ingestJobs = [QUEUED_JOB];
    await mount();
    await openTab("ingest");
    const job = await screen.findByTestId("prime-radiant-ingest-job");
    expect(job).toHaveTextContent("Cut short");
    expect(job).toHaveTextContent("ClawBox AI allowance spent, frees up at Sat 00:00.");
    expect(within(job).getByTestId("prime-radiant-ingest-job-waits")).toHaveTextContent(/^Waiting for your allowance: 3$/);
    fireEvent.click(await screen.findByTestId("prime-radiant-dead-letter-retry"));
    await waitFor(() => {
      expect(calls.some((c) => c.url.endsWith("/ingest/job-queued/retry") && c.method === "POST")).toBe(true);
    });
  });
});

describe("PrimeRadiantApp — Bulgarian (B10)", () => {
  /** Mount on a Bulgarian box, and wait for its catalogue. */
  async function mountBg() {
    uiLanguage = "bg";
    render(<I18nProvider><CatalogueProbe /><PrimeRadiantApp /></I18nProvider>);
    await waitFor(() => expect(screen.getByTestId("catalogue-probe")).toHaveTextContent("живо уики"), { timeout: 5000 });
  }

  it("words a review item's evidence in Bulgarian, keeping the judge's own reason as written", async () => {
    reviewItems = [{
      ...REVIEW_ITEM,
      evidence: [
        { kind: "judge", verdict: "contradiction", note: "1.5 kg against 1.2 kg", source: "flash" },
        { kind: "source-changed", note: "Its document ~/Documents/Acme/faq.txt changed.", source: "~/Documents/Acme/faq.txt" },
      ],
      candidates: [
        { ...REVIEW_ITEM.candidates[0], evidence: [{ kind: "claim", page: "entities/acme-widgets.md" }, { kind: "document-says", note: "The X200 weighs 1.5 kg.", source: "~/Documents/Acme/faq.txt" }] },
        { ...REVIEW_ITEM.candidates[1], evidence: [{ kind: "raised-by", source: "assistant" }] },
      ],
    }];
    await mountBg();
    await openTab("review");
    const item = await screen.findByTestId("prime-radiant-review-item");
    expect(item).toHaveTextContent("Какво мисли кутията · не може и двете да са верни · 1.5 kg against 1.2 kg · Модел Flash");
    expect(item).toHaveTextContent("Документът е променен · Документът му ~/Documents/Acme/faq.txt е променен. · ~/Documents/Acme/faq.txt");
    expect(item).toHaveTextContent("Документът сега казва · The X200 weighs 1.5 kg. · ~/Documents/Acme/faq.txt");
    const [first, second] = within(item).getAllByTestId("prime-radiant-review-candidate");
    expect(within(first).getByText("Факт")).toBeInTheDocument();
    expect(within(second).getByText("Повдигнато от · асистента")).toBeInTheDocument();
    expect(item.textContent).not.toMatch(/judge|contradiction ·|claim\b|flash/);
  });

  it("words a page's fact evidence and the headings Prime Radiant wrote in Bulgarian, leaving the owner's own", async () => {
    pageOverride = {
      ...PAGE,
      frontmatter: { ...FM, claims: [{ ...FM.claims[0], evidence: [
        { kind: "source", path: "~/Documents/Acme/faq.txt", note: "added by owner" },
        // A quote from the document that happens to read like the server's note: data, kept as written.
        { kind: "source", path: "~/Documents/Acme/minutes.txt", note: "added by the board on 3 May" },
      ] }] },
      body: "Acme Widgets Ltd sells widgets.\n\n## Key facts\n\n- Based in Springfield.\n\n## Our notes\n\nKept.\n\n```\n## Sources\n```\n\n## Sources\n\n- `~/Documents/Acme/faq.txt`\n",
    };
    await mountBg();
    await openTab("browse");
    fireEvent.click(await screen.findByTestId("prime-radiant-page-row"));
    const claim = await screen.findByTestId("prime-radiant-claim");
    expect(claim).toHaveTextContent("Източник · ~/Documents/Acme/faq.txt · добавено от собственика");
    expect(claim).toHaveTextContent("Източник · ~/Documents/Acme/minutes.txt · added by the board on 3 May");
    const body = screen.getByTestId("prime-radiant-page-body");
    expect(body).toHaveTextContent("Основни факти");
    expect(body).toHaveTextContent("Източници");
    expect(body).toHaveTextContent("Our notes");
    expect(body.textContent).not.toMatch(/Key facts/);
    // Inside a code block the heading is text, left as written; the real one is translated.
    expect(body.textContent?.match(/Sources/g)).toHaveLength(1);
  });
});

describe("PrimeRadiantApp — speed (B12)", () => {
  /** Switches the desktop's language, as Settings does. */
  function LanguageSwitch() {
    const { setLocale } = useT();
    return <button type="button" data-testid="switch-to-bg" onClick={() => setLocale("bg")}>bg</button>;
  }
  const reads = () => calls.filter((c) => c.method === "GET" && c.url.startsWith("/setup-api/prime-radiant/")).map((c) => c.url);

  it("re-words an open page in another language without reading the vault again", async () => {
    render(<I18nProvider><CatalogueProbe /><LanguageSwitch /><PrimeRadiantApp /></I18nProvider>);
    await waitFor(() => expect(screen.getByTestId("catalogue-probe")).toHaveTextContent("living wiki"));
    await openTab("browse");
    fireEvent.click(await screen.findByTestId("prime-radiant-page-row"));
    await screen.findByTestId("prime-radiant-backlinks");
    const before = reads();
    fireEvent.click(screen.getByTestId("switch-to-bg"));
    await waitFor(() => expect(screen.getByTestId("catalogue-probe")).toHaveTextContent("живо уики"), { timeout: 5000 });
    expect(screen.getByTestId("prime-radiant-app-nav-browse")).toHaveTextContent("Страници");
    // Give any effect that would re-fire time to: none may.
    await act(async () => { await new Promise((r) => setTimeout(r, 50)); });
    expect(reads()).toEqual(before);
  });

  it("shows the usage totals without waiting for the ClawBox AI portal behind the allowance meter", async () => {
    let release: () => void = () => undefined;
    const portal = new Promise<void>((r) => { release = r; });
    const inner = globalThis.fetch;
    vi.stubGlobal("fetch", vi.fn(async (input: unknown, init?: RequestInit) => {
      if (String(input).endsWith("/costs?allowance=1")) await portal;
      return (inner as typeof fetch)(input as RequestInfo, init);
    }));
    await mount();
    await openTab("settings");
    fireEvent.click(await screen.findByTestId("prime-radiant-usage-more"));
    expect(await screen.findByTestId("prime-radiant-usage-total")).toHaveTextContent("tokens: 1.5K");
    expect(screen.queryByTestId("prime-radiant-usage-allowance")).toBeNull();
    release();
    expect(await screen.findByTestId("prime-radiant-usage-allowance")).toBeInTheDocument();
  });

  it("reads the daily questions once, for the owner the server picked", async () => {
    await mount();
    await openTab("questions");
    expect((await screen.findAllByTestId("prime-radiant-daily-question"))).toHaveLength(1);
    await act(async () => { await new Promise((r) => setTimeout(r, 50)); });
    expect(reads().filter((u) => u.includes("/daily"))).toEqual(["/setup-api/prime-radiant/daily?pick=1"]);
  });

  it("still shows the first owner's questions from an older server that knows no pick, with a second read", async () => {
    olderDailyServer = true;
    await mount();
    await openTab("questions");
    expect((await screen.findAllByTestId("prime-radiant-daily-question"))).toHaveLength(1);
    expect(reads().filter((u) => u.includes("/daily"))).toEqual([
      "/setup-api/prime-radiant/daily?pick=1",
      `/setup-api/prime-radiant/daily?owner=${encodeURIComponent("Иван Иванов")}`,
    ]);
  });
});

describe("PrimeRadiantShardSource", () => {
  it("names the wiki on Memory Shard's home once the wiki exists", async () => {
    const { default: PrimeRadiantShardSource } = await import("@/components/PrimeRadiantShardSource");
    render(<I18nProvider><PrimeRadiantShardSource /></I18nProvider>);
    const line = await screen.findByTestId("memory-shard-prime-radiant-source");
    await waitFor(() => expect(line).toHaveTextContent(/Prime Radiant.*Pages: 2/));
  });

  it("reads again when a Prime Radiant window makes the wiki", async () => {
    status = { ...STATUS, initialised: false };
    const { default: PrimeRadiantShardSource } = await import("@/components/PrimeRadiantShardSource");
    render(<I18nProvider><PrimeRadiantShardSource /></I18nProvider>);
    await waitFor(() => expect(calls.some((c) => c.url.endsWith("/prime-radiant/status"))).toBe(true));
    expect(screen.queryByTestId("memory-shard-prime-radiant-source")).toBeNull();
    status = { ...STATUS };
    act(() => { window.dispatchEvent(new Event(PRIME_RADIANT_CHANGED_EVENT)); });
    expect(await screen.findByTestId("memory-shard-prime-radiant-source")).toHaveTextContent("Pages: 2");
  });

  it("opens the wiki as a window on the desktop and navigates on the standalone page", async () => {
    const { default: PrimeRadiantShardSource } = await import("@/components/PrimeRadiantShardSource");
    const opened: string[] = [];
    const onOpen = (e: Event) => opened.push((e as CustomEvent<{ appId: string }>).detail.appId);
    window.addEventListener(OPEN_APP_EVENT, onOpen);
    try {
      const view = render(<I18nProvider><PrimeRadiantShardSource /></I18nProvider>);
      fireEvent.click(await screen.findByTestId("memory-shard-prime-radiant-open"));
      expect(opened).toEqual(["prime-radiant"]);
      view.unmount();

      const location = stubLocation("/app/memory-shard");
      try {
        render(<I18nProvider><PrimeRadiantShardSource /></I18nProvider>);
        fireEvent.click(await screen.findByTestId("memory-shard-prime-radiant-open"));
        expect(location.assign).toHaveBeenCalledWith("/app/prime-radiant");
        expect(opened).toEqual(["prime-radiant"]);
      } finally {
        location.restore();
      }
    } finally {
      window.removeEventListener(OPEN_APP_EVENT, onOpen);
    }
  });

  it("draws nothing before the wiki is created", async () => {
    status = { ...STATUS, initialised: false };
    const { default: PrimeRadiantShardSource } = await import("@/components/PrimeRadiantShardSource");
    render(<I18nProvider><PrimeRadiantShardSource /></I18nProvider>);
    await waitFor(() => expect(calls.some((c) => c.url.endsWith("/prime-radiant/status"))).toBe(true));
    expect(screen.queryByTestId("memory-shard-prime-radiant-source")).toBeNull();
    expect(calls.some((c) => c.url.endsWith("/init"))).toBe(false);
  });
});

describe("prJson", () => {
  it("reports an abort that lands while the body is arriving as an abort, not as an empty answer", async () => {
    const ctl = new AbortController();
    vi.stubGlobal("fetch", vi.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => {
        ctl.abort();
        throw new SyntaxError("Unexpected end of JSON input");
      },
    })));
    await expect(prJson("/setup-api/prime-radiant/pages", { signal: ctl.signal })).rejects.toMatchObject({ name: "AbortError" });
  });
});

describe("PrimeRadiantApp — Questions", () => {
  /** What can be done with a question is in its own menu. */
  const fromMenu = async (row: number, what: "edit" | "delete") => {
    fireEvent.click((await screen.findAllByTestId("prime-radiant-golden-menu"))[row]);
    fireEvent.click(await screen.findByTestId(`prime-radiant-golden-${what}`));
  };

  it("shows the accuracy with its change and trend, keeps the golden questions, and lists an owner's daily questions in their language", async () => {
    status = { ...STATUS, golden: GOLDEN_SCORE };
    mount();
    expect(await screen.findByTestId("prime-radiant-count-accuracy")).toHaveTextContent("75% right");
    await openTab("questions");
    expect(await screen.findByTestId("prime-radiant-accuracy-percent")).toHaveTextContent("75% right");
    await waitFor(() => expect(screen.getByTestId("prime-radiant-accuracy-change")).toHaveTextContent("+25 points since the time before"));
    expect(screen.getByTestId("prime-radiant-accuracy-trend")).toBeInTheDocument();
    expect(screen.queryByTestId("prime-radiant-accuracy-not-judged")).toBeNull();
    const row = await screen.findByTestId("prime-radiant-golden-row");
    expect(row).toHaveAttribute("data-verdict", "correct");
    expect(row).toHaveTextContent("What does the blue widget cost?");

    fireEvent.click(screen.getByTestId("prime-radiant-golden-add"));
    fireEvent.change(screen.getByTestId("prime-radiant-golden-question"), { target: { value: "Where is Acme based?" } });
    fireEvent.change(screen.getByTestId("prime-radiant-golden-expected"), { target: { value: "Springfield" } });
    fireEvent.click(screen.getByTestId("prime-radiant-golden-save"));
    await waitFor(() =>
      expect(calls.find((c) => c.url === "/setup-api/prime-radiant/golden" && c.method === "POST")?.body).toEqual({ question: "Where is Acme based?", expected: "Springfield", domain: "sales" }),
    );
    await waitFor(() => expect(screen.getAllByTestId("prime-radiant-golden-row")).toHaveLength(2));

    await fromMenu(0, "delete");
    fireEvent.click(await screen.findByTestId("prime-radiant-golden-delete-confirm"));
    await waitFor(() => expect(calls.some((c) => c.method === "DELETE" && c.url.endsWith(`/golden/${GOLDEN_Q.id}`))).toBe(true));

    const daily = await screen.findAllByTestId("prime-radiant-daily-question");
    expect(daily).toHaveLength(1);
    expect(daily[0]).toHaveAttribute("data-kind", "claim");
    expect(daily[0]).toHaveTextContent("Още ли е вярно?");
    expect(screen.getByTestId("prime-radiant-daily-language")).toHaveValue("bg");
    const outbound = screen.getByTestId("prime-radiant-daily-outbound");
    expect(outbound).not.toBeChecked();
    expect(screen.getByTestId("prime-radiant-daily")).toHaveTextContent("Nobody is asked in the chat.");
    fireEvent.click(outbound);
    await waitFor(() => expect(calls.find((c) => c.method === "PUT" && c.url.endsWith("/settings"))?.body).toEqual({ verification: { outbound: true } }));
  });

  it("keeps an edit open with what was typed when the save is refused, and shows the claim and a missing owner", async () => {
    goldenQuestions = [{ ...GOLDEN_Q, owner: "unassigned", claimId: "sales/acme-widgets/price" }];
    mount();
    await openTab("questions");
    const row = await screen.findByTestId("prime-radiant-golden-row");
    expect(row).toHaveTextContent("Nobody in particular");
    expect(screen.getByTestId("prime-radiant-golden-row-claim")).toHaveTextContent("sales/acme-widgets/price");
    await fromMenu(0, "edit");
    expect(screen.getByTestId("prime-radiant-golden-owner")).toHaveValue("");
    expect(screen.getByTestId("prime-radiant-golden-claim")).toHaveValue("sales/acme-widgets/price");
    fireEvent.change(screen.getByTestId("prime-radiant-golden-expected"), { target: { value: "12 EUR" } });
    fireEvent.change(screen.getByTestId("prime-radiant-golden-claim"), { target: { value: "" } });
    fireEvent.click(screen.getByTestId("prime-radiant-golden-save"));
    await waitFor(() => expect(calls.find((c) => c.method === "PATCH")?.body).toMatchObject({ expected: "12 EUR", claimId: null, owner: null }));
    expect(await within(screen.getByTestId("prime-radiant-golden-form")).findByRole("alert")).toBeInTheDocument();
    expect(screen.getByTestId("prime-radiant-golden-form")).toBeInTheDocument();
    expect(screen.getByTestId("prime-radiant-golden-expected")).toHaveValue("12 EUR");
  });

  it("takes the number fields' bounds from the server's limits", async () => {
    mount();
    await openTab("questions");
    const perOwner = await screen.findByTestId("prime-radiant-daily-per-owner");
    expect(perOwner).toHaveAttribute("max", "12");
    expect(screen.getByTestId("prime-radiant-golden-max")).toHaveAttribute("max", "500");
    // 15 is inside the app's old fixed bound (20) but outside the server's: it is put back, never sent.
    fireEvent.change(perOwner, { target: { value: "15" } });
    fireEvent.blur(perOwner);
    expect(perOwner).toHaveValue(5);
    expect(calls.some((c) => c.method === "PUT" && c.url.endsWith("/settings"))).toBe(false);
  });

  it("asks in a dialog before a delete: Cancel deletes nothing, Delete deletes once", async () => {
    mount();
    await openTab("questions");
    await screen.findByTestId("prime-radiant-golden-row");
    await fromMenu(0, "delete");
    const dialog = await screen.findByRole("alertdialog");
    expect(dialog).toHaveTextContent("What does the blue widget cost?");
    fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    expect(screen.queryByTestId("prime-radiant-golden-delete-confirm")).toBeNull();
    expect(calls.some((c) => c.method === "DELETE")).toBe(false);
    await fromMenu(0, "delete");
    fireEvent.click(await screen.findByTestId("prime-radiant-golden-delete-confirm"));
    await waitFor(() => expect(calls.filter((c) => c.method === "DELETE")).toHaveLength(1));
    await waitFor(() => expect(screen.queryByTestId("prime-radiant-golden-delete-confirm")).toBeNull());
  });

  it("sets the nightly golden check and the daily questions an owner gets under Checks", async () => {
    mount();
    await openTab("questions");
    const enabled = await screen.findByTestId("prime-radiant-golden-enabled");
    expect(enabled).toBeChecked();
    expect(screen.getByTestId("prime-radiant-golden-max")).toHaveValue(50);
    fireEvent.click(enabled);
    await waitFor(() => expect(calls.filter((c) => c.method === "PUT" && c.url.endsWith("/settings")).map((c) => c.body)).toContainEqual({ golden: { enabled: false } }));
    const perOwner = screen.getByTestId("prime-radiant-daily-per-owner");
    fireEvent.change(perOwner, { target: { value: "99" } });
    fireEvent.blur(perOwner);
    expect(perOwner).toHaveValue(5);
    fireEvent.change(perOwner, { target: { value: "3" } });
    fireEvent.blur(perOwner);
    await waitFor(() => expect(calls.filter((c) => c.method === "PUT" && c.url.endsWith("/settings")).map((c) => c.body)).toContainEqual({ verification: { perOwner: 3 } }));
    expect(calls.filter((c) => c.method === "PUT" && c.url.endsWith("/settings")).map((c) => c.body)).not.toContainEqual({ verification: { perOwner: 99 } });
  });

  it("puts back the value in force when the server refuses a Checks save", async () => {
    refuseSettingsPut = true;
    mount();
    await openTab("questions");
    fireEvent.click(await screen.findByTestId("prime-radiant-checks-open"));
    const perOwner = await screen.findByTestId("prime-radiant-daily-per-owner");
    fireEvent.change(perOwner, { target: { value: "3" } });
    fireEvent.blur(perOwner);
    await waitFor(() => expect(calls.some((c) => c.method === "PUT" && c.url.endsWith("/settings"))).toBe(true));
    expect(await within(screen.getByTestId("prime-radiant-checks")).findByRole("alert")).toBeInTheDocument();
    await waitFor(() => expect(perOwner).toHaveValue(5));
  });

  it("says how many questions were not judged beside the % of those that were", async () => {
    status = { ...STATUS, golden: { ...GOLDEN_SCORE, last: { ...GOLDEN_SCORE.last, asked: 30, correct: 5, wrong: 1, failed: 24, percent: 83.3 } } };
    mount();
    await openTab("questions");
    expect(await screen.findByTestId("prime-radiant-accuracy-percent")).toHaveTextContent("83.3% right");
    expect(screen.getByTestId("prime-radiant-accuracy-not-judged")).toHaveTextContent("24 could not be judged");
  });

  it("still says how many were not judged for a stored score with no %", async () => {
    status = { ...STATUS, golden: { ...GOLDEN_SCORE, last: { ...GOLDEN_SCORE.last, asked: 6, correct: 0, wrong: 0, failed: 6, percent: null } } };
    mount();
    await openTab("questions");
    expect(await screen.findByTestId("prime-radiant-accuracy-not-judged")).toHaveTextContent("6 could not be judged");
    expect(screen.getByTestId("prime-radiant-accuracy")).toHaveTextContent("Not measured yet");
    expect(screen.queryByTestId("prime-radiant-accuracy-percent")).toBeNull();
  });

  it("says so when there are no golden questions, no score and no owners yet", async () => {
    goldenQuestions = [];
    mount();
    await openTab("questions");
    expect(await screen.findByTestId("prime-radiant-golden-empty")).toBeInTheDocument();
    expect(screen.getByTestId("prime-radiant-accuracy")).toHaveTextContent("Not measured yet");
    expect(screen.queryByTestId("prime-radiant-count-accuracy")).toBeNull();
  });
});
