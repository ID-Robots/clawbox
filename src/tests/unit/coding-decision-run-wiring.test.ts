/**
 * The decision inbox wired into single runs (src/lib/coding-agent.ts), as the
 * runner drives it: which endings open an entry, which close one, and what an
 * answer does to the real run record.
 *
 * Two harnesses, the ones the neighbouring suites use: a review loop picked up
 * from a record the "previous server" left (coding-review-loop.test.ts, `gh`
 * mocked at its callers), and a bash stand-in for the harness for runs that
 * give up and are resumed (coding-agent-durable-completion.test.ts).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fs from "fs";
import os from "os";
import path from "path";
import { saveEnv } from "@/tests/helpers/env";
import { runBranchName } from "@/lib/coding-pr-state";
import type { ReviewSnapshot } from "@/lib/coding-review-state";

vi.setConfig({ testTimeout: 40_000, hookTimeout: 40_000 });

const review = vi.hoisted(() => ({
  readReviewSnapshot: vi.fn(),
  readFailedCheckLogs: vi.fn(),
  pushBranch: vi.fn(),
  requestCodeRabbitReview: vi.fn(),
}));
vi.mock("@/lib/coding-review", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/coding-review")>()),
  ...review,
}));
const github = vi.hoisted(() => ({
  openPullRequest: vi.fn(),
  readPullRequest: vi.fn(),
  readPullRequestAtHead: vi.fn(),
  mergePullRequest: vi.fn(),
  markPullRequestReady: vi.fn(),
  readAutoMergeFacts: vi.fn(async (): Promise<unknown> => ({ error: "not read in this test" })),
  enableAutoMerge: vi.fn(async (): Promise<unknown> => ({ ok: true })),
  disableAutoMerge: vi.fn(async (): Promise<unknown> => ({ ok: true })),
}));
vi.mock("@/lib/coding-pr", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/coding-pr")>()),
  ...github,
}));
const commitRunWork = vi.hoisted(() => vi.fn());
const newestCommitSince = vi.hoisted(() => vi.fn());
vi.mock("@/lib/coding-git", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/coding-git")>()),
  commitRunWork,
  newestCommitSince,
}));
const announceCodingAgent = vi.hoisted(() => vi.fn(async (run: { status: string }) => { void run; }));
vi.mock("@/lib/coding-agent-notify", () => ({ announceCodingAgent }));
// A harness that fails to START, once, after the spawn returned (its "error" before "spawn"):
// the next claude-ds is spawned as a binary that is not there.
const childStartFault = vi.hoisted(() => ({ once: false }));
vi.mock("child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("child_process")>();
  return {
    ...actual,
    spawn: ((cmd: string, args: readonly string[], opts: import("child_process").SpawnOptions) => {
      if (childStartFault.once && [cmd, ...(args ?? [])].join(" ").includes("claude-ds")) {
        childStartFault.once = false;
        return actual.spawn("/nonexistent/clawbox-harness-gone", [], opts);
      }
      return actual.spawn(cmd, args, opts);
    }) as typeof actual.spawn,
  };
});
// A launch made to fail, once, synchronously inside the spawn (its notes block throws) — as the acceptance tests do.
const spawnFault = vi.hoisted(() => ({ once: false }));
vi.mock("@/lib/coding-run-notes", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/coding-run-notes")>();
  return {
    ...actual,
    runNotesBlock: (...args: Parameters<typeof actual.runNotesBlock>) => {
      if (spawnFault.once) {
        spawnFault.once = false;
        throw new Error("the spawn could not be prepared");
      }
      return actual.runNotesBlock(...args);
    },
  };
});
vi.mock("@/lib/mem-available", () => ({ memAvailableMb: vi.fn(async () => 8000) }));
vi.mock("@/lib/project-icon", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/project-icon")>()),
  ensureProjectIcon: vi.fn(async () => ({ icon: "skipped", favicon: false })),
}));

type Lib = typeof import("@/lib/coding-agent");
type Store = typeof import("@/lib/coding-decisions");
type State = typeof import("@/lib/coding-decision-state");

const RUN_ID = "run-review0001";
const PR_NUMBER = 12;
const OWNER = { by: "owner" as const, via: "app" as const, name: "owner" };

const HEAD_SHA = "0123456789abcdef0123456789abcdef01234567";
/** The REST read before an answer's merge: the head commit the merge is bound to. */
const FACTS = { state: "OPEN", draft: false, base: "beta", labels: [], mergeState: "CLEAN", enabled: false, headSha: HEAD_SHA };
/** The checks read again with the commit they are on, in one response, before a bound merge. */
const AT_HEAD = { state: "OPEN", mergeable: "MERGEABLE", checks: { total: 1, passed: 1, failed: 0, pending: 0 }, noChecks: false, isDraft: false, labels: [], base: "beta", headSha: HEAD_SHA };
const snap = (over: Partial<ReviewSnapshot> = {}): ReviewSnapshot => ({
  state: "OPEN",
  mergeable: "MERGEABLE",
  reviewDecision: null,
  checks: [{ name: "tests", state: "pass", url: null }],
  noChecks: false,
  threads: [],
  ...over,
});

let lib: Lib;
let store: Store;
let state: State;
let base: string;
let home: string;
let root: string;
let binDir: string;
let restore: () => void;

async function boot(config: Record<string, unknown> = {}): Promise<void> {
  fs.writeFileSync(
    path.join(root, "data", "config.json"),
    JSON.stringify({ clawai_token: "claw_test_token", coding_agent_enabled: true, ...config }),
  );
  vi.resetModules();
  lib = await import("@/lib/coding-agent");
  store = await import("@/lib/coding-decisions");
  state = await import("@/lib/coding-decision-state");
}

beforeEach(() => {
  spawnFault.once = false;
  childStartFault.once = false;
  restore = saveEnv("HOME", "CLAWBOX_ROOT", "SESSION_SECRET", "CLAWBOX_MCP_TOKEN");
  base = fs.mkdtempSync(path.join(os.tmpdir(), "coding-decision-wiring-"));
  home = path.join(base, "home");
  root = path.join(home, "clawbox");
  binDir = path.join(home, ".local", "bin");
  fs.mkdirSync(binDir, { recursive: true });
  fs.mkdirSync(path.join(root, "data"), { recursive: true });
  process.env.HOME = home;
  process.env.CLAWBOX_ROOT = root;
  process.env.SESSION_SECRET = "the-web-servers-secret";
  process.env.CLAWBOX_MCP_TOKEN = "the-mcp-bearer-token-value";
  vi.clearAllMocks();
  review.pushBranch.mockResolvedValue({ ok: true });
  review.readFailedCheckLogs.mockResolvedValue([]);
  review.requestCodeRabbitReview.mockResolvedValue({ ok: true });
  github.mergePullRequest.mockResolvedValue({ ok: true });
  github.markPullRequestReady.mockResolvedValue({ ok: true });
  github.openPullRequest.mockResolvedValue({ ok: false, detail: "no remote" });
  github.readAutoMergeFacts.mockResolvedValue({ error: "not read in this test" });
  github.readPullRequestAtHead.mockResolvedValue(AT_HEAD);
  commitRunWork.mockResolvedValue({ committed: false, reason: "no_changes" });
  newestCommitSince.mockResolvedValue(null);
});

afterEach(async () => {
  await lib._resetCodingAgentStateForTests();
  restore();
  fs.rmSync(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
});

const open = () => store.listDecisions({ status: "open" });

describe("a review loop that ends waiting on the owner", () => {
  /** A record as the previous server left it: a pull request open, the loop watching. */
  function record(over: { round?: number; maxRounds?: number; base?: string; reviewOk?: boolean; team?: unknown; roundStartedAt?: number; source?: string } = {}) {
    const now = Date.now();
    const prBase = over.base ?? "beta";
    return {
      id: RUN_ID,
      task: "build the thing",
      directory: home,
      projectId: "shop",
      source: over.source ?? "owner",
      status: "completed",
      startedAt: now - 120_000,
      completedAt: now - 60_000,
      sessionId: "sess-old",
      summary: null,
      error: null,
      numTurns: 3,
      filesTouched: ["index.html"],
      commandsRun: 0,
      permissionDenials: 0,
      progress: [],
      exitCode: 0,
      ...(over.team ? { team: over.team } : {}),
      pr: {
        phase: "review",
        number: PR_NUMBER,
        url: `https://github.com/o/r/pull/${PR_NUMBER}`,
        branch: runBranchName(RUN_ID),
        base: prBase,
        checks: { total: 0, passed: 0, failed: 0, pending: 0 },
        detail: null,
        startedAt: now - 60_000,
        endedAt: null,
        reviewOk: over.reviewOk ?? true,
      },
      review: {
        prNumber: PR_NUMBER,
        url: `https://github.com/o/r/pull/${PR_NUMBER}`,
        base: prBase,
        round: over.round ?? 0,
        maxRounds: over.maxRounds ?? 3,
        state: "polling",
        checks: [],
        unresolvedThreads: 0,
        reviewDecision: null,
        lastPolledAt: null,
        roundStartedAt: over.roundStartedAt ?? now - 60_000,
        detail: null,
        fixRunId: null,
      },
    };
  }

  async function settle(over: Parameters<typeof record>[0], expected: string): Promise<void> {
    fs.writeFileSync(path.join(root, "data", "coding-agent-runs.json"), JSON.stringify([record(over)]));
    lib.resumePullRequestWatches();
    await vi.waitFor(() => { expect(lib.getRun(RUN_ID)?.review?.state).toBe(expected); });
  }

  it("green, with the merge left to the owner: merge / reviewClean, Merge now first", async () => {
    review.readReviewSnapshot.mockResolvedValue(snap());
    await boot();
    await settle({}, "clean");

    const [entry] = open();
    expect(entry).toMatchObject({
      key: `review:${RUN_ID}`,
      kind: "merge",
      reason: "reviewClean",
      runId: RUN_ID,
      projectId: "shop",
      askedBy: "box",
      effect: "reviewLoop",
      params: { prNumber: PR_NUMBER, round: 0, maxRounds: 3, base: "beta" },
    });
    expect(entry.choices.map((c) => c.id)).toEqual(["mergeNow", "leave"]);
    expect(entry.choices[0].recommended).toBe(true);
    // Today's ending is untouched beside it.
    expect(lib.getRun(RUN_ID)?.pr?.phase).toBe("blocked");
  });

  it.each(["record", "folder", "MERGED", "CLOSED"])("Merge now stays while its pull request is open and closes once it is over, or the folder it works in is gone: %s (TASK-3886)", async (how) => {
    review.readReviewSnapshot.mockResolvedValue(snap());
    await boot();
    await settle({}, "clean");
    const [entry] = open();
    github.readPullRequest.mockResolvedValue({ state: "OPEN" });
    await lib.closeStaleDecisions();
    await lib.checkDecisionPullRequests();
    expect(github.readPullRequest).toHaveBeenCalledWith(home, PR_NUMBER, "github.com/o/r");
    expect(store.getDecision(entry.id)!.status).toBe("open");
    if (how === "record" || how === "folder") {
      const file = path.join(root, "data", "coding-agent-runs.json");
      const runs = JSON.parse(fs.readFileSync(file, "utf-8"));
      if (how === "record") runs[0].pr.phase = "merged";
      else runs[0].directory = path.join(root, "removed");
      fs.writeFileSync(file, JSON.stringify(runs));
      await lib._resetCodingAgentStateForTests();
      await lib.closeStaleDecisions();
    } else {
      github.readPullRequest.mockResolvedValue({ state: how });
      const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 31 * 60_000);
      try { await lib.checkDecisionPullRequests(); } finally { clock.mockRestore(); }
    }
    expect(store.getDecision(entry.id)).toMatchObject({ status: "closed", closedReason: "superseded" });
  });

  it("out of rounds: capped / reviewRoundsOut, one more round first", async () => {
    review.readReviewSnapshot.mockResolvedValue(snap({ checks: [{ name: "build", state: "fail", url: null }] }));
    await boot();
    await settle({ round: 3, maxRounds: 3 }, "needs_owner");

    const [entry] = open();
    expect(entry).toMatchObject({ kind: "capped", reason: "reviewRoundsOut", params: { round: 3, maxRounds: 3 } });
    expect(entry.choices.map((c) => c.id)).toEqual(["anotherRound", "leave"]);
  });

  it("out of rounds on a run the assistant started: the entry stays, for only it can give that completed run one more round (TASK-3924)", async () => {
    review.readReviewSnapshot.mockResolvedValue(snap({ checks: [{ name: "build", state: "fail", url: null }] }));
    await boot();
    await settle({ round: 3, maxRounds: 3, source: "agent" }, "needs_owner");
    expect(open()).toEqual([expect.objectContaining({ kind: "capped", reason: "reviewRoundsOut" })]);
    await expect(lib.resumeRun(RUN_ID)).rejects.toMatchObject({ kind: "invalid" });
  });

  it("the review pass did not vouch for it: approval / reviewUnvouched, leave first", async () => {
    review.readReviewSnapshot.mockResolvedValue(snap());
    await boot({ coding_agent_auto_merge: true });
    await settle({ reviewOk: false }, "needs_owner");

    const [entry] = open();
    expect(entry).toMatchObject({ kind: "approval", reason: "reviewUnvouched" });
    expect(entry.choices.map((c) => c.id)).toEqual(["leave", "mergeNow"]);
    expect(github.mergePullRequest).not.toHaveBeenCalled();
  });

  it("a protected base: merge / reviewHeld with nothing to press but leave — merge switch on or off", async () => {
    review.readReviewSnapshot.mockResolvedValue(snap());
    await boot({ coding_agent_auto_merge: true });
    await settle({ base: "main" }, "needs_owner");
    expect(open()).toEqual([expect.objectContaining({ kind: "merge", reason: "reviewHeld", params: expect.objectContaining({ heldBy: "base" }) })]);
    expect(open()[0].choices.map((c) => c.id)).toEqual(["leave"]);

    // Green with the merge switch OFF ends `clean` before the base is looked at;
    // the entry still offers no merge into that branch.
    await lib._resetCodingAgentStateForTests();
    fs.rmSync(path.join(root, "data", "coding-decisions.json"), { force: true });
    await boot();
    await settle({ base: "main" }, "clean");
    expect(open().map((e) => e.reason)).toEqual(["reviewHeld"]);
    expect(open()[0].choices.map((c) => c.id)).toEqual(["leave"]);
  });

  it("anything else: merge / reviewStalled, check again first", async () => {
    review.readReviewSnapshot.mockResolvedValue({ error: "gh: please run gh auth login" });
    await boot();
    await settle({ roundStartedAt: Date.now() - 61 * 60_000 }, "needs_owner");

    const [entry] = open();
    expect(entry).toMatchObject({ kind: "merge", reason: "reviewStalled" });
    expect(entry.choices.map((c) => c.id)).toEqual(["checkAgain", "leave"]);
    // The box's own words only: GitHub's text stays on the run's card.
    expect(entry.ask).not.toContain("gh auth login");
  });

  it("merged: no entry, and what was still open for the pull request is superseded", async () => {
    review.readReviewSnapshot.mockResolvedValue(snap());
    await boot({ coding_agent_auto_merge: true });
    const stale = store.openDecision(state.reviewDecision({ runId: RUN_ID, projectId: "shop", prNumber: PR_NUMBER, base: "beta", round: 0, maxRounds: 3, reason: "reviewStalled" }))!;
    await settle({}, "merged");

    expect(open()).toEqual([]);
    expect(store.getDecision(stale.id)).toMatchObject({ status: "closed", closedReason: "superseded" });
  });

  it("a coding team's run: no entry (its team asks)", async () => {
    review.readReviewSnapshot.mockResolvedValue(snap());
    await boot();
    await settle({ team: { id: "team-abcd1234", role: "worker", taskId: "t1" } }, "clean");
    expect(open()).toEqual([]);
  });

  /** A harness for a review round: it answers at once and reports success. */
  function installRoundHarness(): void {
    fs.writeFileSync(path.join(binDir, "claude"), "#!/usr/bin/env bash\nexit 0\n", { mode: 0o755 });
    const init = '{"type":"system","subtype":"init","session_id":"sess-round-1","model":"deepseek-v4-flash","permissionMode":"acceptEdits"}';
    const ok = JSON.stringify({ type: "result", subtype: "success", is_error: false, result: "Fixed.", num_turns: 1 });
    fs.writeFileSync(path.join(binDir, "claude-ds"), ["#!/usr/bin/env bash", 'STDIN="$(head -n 1)"', `printf '%s\\n' '${init}' '${ok}'`, "exit 0"].join("\n"), { mode: 0o755 });
  }

  it("stopped at the fix-round cap with a finish step's round in it: the change's fix rounds are the facts, and One more round is exactly ONE (TASK-3449)", async () => {
    review.readReviewSnapshot.mockResolvedValue(snap({ checks: [{ name: "build", state: "fail", url: null }] }));
    await boot();
    installRoundHarness();
    // One finish-step round and one review round: the cap of 2 is spent.
    const rec = record({ round: 1, maxRounds: 2 }) as Record<string, unknown>;
    rec.fixRounds = { used: 2, max: 2, bySource: { finish_step: 1, review_loop: 1 }, stop: null };
    fs.writeFileSync(path.join(root, "data", "coding-agent-runs.json"), JSON.stringify([rec]));
    lib.resumePullRequestWatches();
    await vi.waitFor(() => { expect(lib.getRun(RUN_ID)?.review?.state).toBe("needs_owner"); });
    const [first] = open();
    expect(open()).toHaveLength(1);
    expect(first).toMatchObject({ kind: "capped", reason: "reviewRoundsOut", params: { round: 2, maxRounds: 2 } });
    expect(first.choices.map((c) => c.id)).toEqual(["anotherRound", "leave"]);

    // By a user the owner picked: the round's run is told their name (TASK-3892).
    const { entry: done } = await store.answerDecision(first.id, { choiceId: "anotherRound" }, { by: "user", via: "app", name: "alice" });
    expect(done.outcome?.ok).toBe(true);
    // The next finding goes back once — one review round — and the one after stops again, with a fresh entry.
    await vi.waitFor(() => { expect(open().map((e) => e.params)).toEqual([{ prNumber: PR_NUMBER, round: 3, maxRounds: 3, base: "beta" }]); }, { timeout: 25_000, interval: 50 });
    const run = lib.getRun(RUN_ID)!;
    expect(run.review?.maxRounds).toBe(3);
    expect(run.fixRounds).toMatchObject({ used: 3, max: 3, bySource: { finish_step: 1, review_loop: 2 }, stop: { source: "review_loop", rounds: 3, max: 3 } });
    const rounds = lib.listRuns().filter((r) => r.reviewLoopOf === RUN_ID);
    expect(rounds).toHaveLength(1);
    expect(rounds[0].task).toContain("alice, whom the owner lets answer, gave it this round.");
    // That round's alone: the next one is not hers.
    expect(run.review?.anotherRoundBy ?? null).toBeNull();
    expect(open()[0].id).not.toBe(first.id);
    expect(store.getDecision(first.id)).toMatchObject({ status: "closed", closedReason: "answered" });
  });

  it.each(["checker", "finish_step"] as const)("a %s stop with the loop still watching ends the loop, and asks fixRoundsOut — One more round resumes the run, it does not re-arm the loop (TASK-3449)", async (source) => {
    await boot();
    const rec = record({ round: 1, maxRounds: 2 }) as Record<string, unknown>;
    rec.fixRounds = { used: 1, max: 2, bySource: { review_loop: 1 }, stop: null };
    fs.writeFileSync(path.join(root, "data", "coding-agent-runs.json"), JSON.stringify([rec]));
    expect((await lib.recordFixRound(RUN_ID, { source, openPoint: "Lint failed on SECRET_WORDS" })).action).toBe("fix");
    expect((await lib.recordFixRound(RUN_ID, { source, openPoint: "Lint failed on SECRET_WORDS" })).action).toBe("stop");
    expect(lib.getRun(RUN_ID)?.review?.state).toBe("needs_owner");
    const [entry] = open();
    // A checker's stop is the assistant's to be asked about, as the run ends (TASK-4088).
    expect(open()).toHaveLength(source === "checker" ? 0 : 1);
    if (source === "checker") return;
    expect(entry).toMatchObject({ kind: "capped", reason: "fixRoundsOut", effect: "resumeRun", params: { round: 2, maxRounds: 2 } });
    expect(`${entry.ask} ${entry.unblocks}`).not.toContain("SECRET_WORDS");
  });

  /** The loop's own cap stop, two rounds spent, the assistant asked about it. */
  function askedAtLoopCap(state: string): void {
    const rec = record({ round: 2, maxRounds: 2 }) as Record<string, unknown>;
    rec.review = { ...(rec.review as Record<string, unknown>), state };
    rec.fixRounds = { used: 2, max: 2, bySource: { review_loop: 2 }, stop: { source: "review_loop", rounds: 2, max: 2, openPoint: "the build is red", taskId: null, at: Date.now() } };
    rec.capWake = { at: Date.now(), told: true };
    fs.writeFileSync(path.join(root, "data", "coding-agent-runs.json"), JSON.stringify([rec]));
  }

  it("the assistant's help at the loop's cap gives as many rounds as the setting, each told its guidance (TASK-4088)", async () => {
    review.readReviewSnapshot.mockResolvedValue(snap({ checks: [{ name: "build", state: "fail", url: null }] }));
    await boot({ coding_agent_review_rounds: 3 });
    installRoundHarness();
    askedAtLoopCap("needs_owner");
    const helped = await lib.helpCappedRun(RUN_ID, "The build needs the lock file.");
    expect(helped).toMatchObject({ review: { state: "polling", round: 0, maxRounds: 3 }, fixRounds: { used: 0, max: 3, stop: null } });
    await vi.waitFor(() => { expect(lib.getRun(RUN_ID)?.fixRounds?.stop).toMatchObject({ source: "review_loop", rounds: 3, max: 3 }); }, { timeout: 25_000, interval: 50 });
    const rounds = lib.listRuns().filter((r) => r.reviewLoopOf === RUN_ID);
    expect(rounds).toHaveLength(3);
    for (const r of rounds) expect(r.task).toContain("The build needs the lock file.");
    // The assistant is out of reach here, so the round that did not clear it ends with the owner's card.
    await vi.waitFor(() => { expect(open()).toHaveLength(1); });
    expect(lib.getRun(RUN_ID)?.helpRounds).toMatchObject([{ guidance: "The build needs the lock file.", outcome: "owner" }]);
  });

  it("a help whose fix run did not finish left the change open, not cleared (TASK-4088)", async () => {
    review.readReviewSnapshot.mockResolvedValue(snap({ checks: [{ name: "build", state: "fail", url: null }] }));
    await boot({ coding_agent_review_rounds: 3 });
    installRoundHarness();
    fs.writeFileSync(path.join(binDir, "claude-ds"), "#!/usr/bin/env bash\nexit 1\n", { mode: 0o755 });
    askedAtLoopCap("needs_owner");
    await lib.helpCappedRun(RUN_ID, "The build needs the lock file.");
    await vi.waitFor(() => { expect(lib.getRun(RUN_ID)?.review).toMatchObject({ state: "needs_owner", detail: expect.stringContaining("did not finish") }); }, { timeout: 25_000, interval: 50 });
    await vi.waitFor(() => { expect(lib.getRun(RUN_ID)).toMatchObject({ status: "completed", fixRounds: { stop: null }, helpRounds: [{ outcome: "open" }] }); });
  });

  it("a help that cleared the change stays cleared when the owner has it checked again and it stops at the cap once more (TASK-4088)", async () => {
    review.readReviewSnapshot.mockResolvedValue(snap({ checks: [{ name: "build", state: "pending", url: null }] }));
    await boot();
    const rec = record({ round: 1, maxRounds: 2 }) as Record<string, unknown>;
    rec.review = { ...(rec.review as Record<string, unknown>), state: "clean" };
    rec.fixRounds = { used: 2, max: 2, bySource: { review_loop: 2 }, stop: null };
    rec.helpRounds = [{ at: Date.now(), open: "the build is red", guidance: "Add the lock file.", outcome: "working" }];
    fs.writeFileSync(path.join(root, "data", "coding-agent-runs.json"), JSON.stringify([rec]));
    expect(lib.getRun(RUN_ID)?.helpRounds).toMatchObject([{ outcome: "cleared" }]);
    expect(await lib.answerReviewDecision(RUN_ID, "checkAgain")).toMatchObject({ ok: true });
    expect((await lib.recordFixRound(RUN_ID, { source: "review_loop", openPoint: "the build is red again" })).action).toBe("stop");
    await vi.waitFor(() => { expect(open()).toHaveLength(1); });
    expect(lib.getRun(RUN_ID)?.helpRounds).toMatchObject([{ guidance: "Add the lock file.", outcome: "cleared" }]);
    expect(open()[0].tried ?? []).toEqual([]);
  });

  it("a help the loop refuses leaves its stop, its count and its record as they were (TASK-4088)", async () => {
    await boot({ coding_agent_review_rounds: 3 });
    askedAtLoopCap("merged");
    const before = lib.getRun(RUN_ID)!;
    await expect(lib.helpCappedRun(RUN_ID, "Go on.")).rejects.toThrow(/already merged/);
    const { fixRounds, review: loop, capWake, helpRounds } = lib.getRun(RUN_ID)!;
    expect({ fixRounds, loop, capWake, helpRounds }).toEqual({ fixRounds: before.fixRounds, loop: before.review, capWake: before.capWake, helpRounds: before.helpRounds });
  });

  it("the loop's cap card that could not be written is not taken for asked: the next sweep asks again (TASK-4088)", async () => {
    await boot();
    const rec = record({ round: 2, maxRounds: 2 }) as Record<string, unknown>;
    rec.review = { ...(rec.review as Record<string, unknown>), state: "needs_owner" };
    rec.fixRounds = { used: 2, max: 2, bySource: { review_loop: 2 }, stop: { source: "review_loop", rounds: 2, max: 2, openPoint: "a finding", taskId: null, at: Date.now() } };
    rec.capWake = { at: Date.now(), told: false };
    fs.writeFileSync(path.join(root, "data", "coding-agent-runs.json"), JSON.stringify([rec]));
    const file = path.join(root, "data", "coding-decisions.json");
    fs.mkdirSync(file, { recursive: true });
    const timers = vi.spyOn(globalThis, "setInterval");
    lib.watchStaleDecisions();
    const sweep = timers.mock.calls.find(([, ms]) => ms === 10 * 60_000)![0] as () => void;
    timers.mockRestore();
    expect(lib.getRun(RUN_ID)?.capWake).toMatchObject({ told: false });
    fs.rmSync(file, { recursive: true });
    sweep();
    expect(open()).toEqual([expect.objectContaining({ reason: "reviewRoundsOut", runId: RUN_ID })]);
    expect(lib.getRun(RUN_ID)?.capWake ?? null).toBeNull();
    // The sweep's look at the teams is over before the module is dropped.
    await import("@/lib/coding-team");
  });

  it.each(["whose pull request is merged", "of a team that has ended"])("a question left on a run %s is over: the owner is not asked it an hour later (TASK-4088)", async (which) => {
    await boot();
    const rec = record() as Record<string, unknown>;
    if (which.startsWith("whose")) {
      rec.pr = { ...(rec.pr as Record<string, unknown>), phase: "merged" };
      rec.review = { ...(rec.review as Record<string, unknown>), state: "merged" };
    } else {
      Object.assign(rec, { status: "completed", team: { id: "team-ab12cd34", role: "worker", taskId: "t1" }, pr: null, review: null });
    }
    rec.sessionId = "sess";
    rec.asks = [{ text: "Which colour?", at: Date.now() - 61 * 60_000, told: true }];
    fs.writeFileSync(path.join(root, "data", "coding-agent-runs.json"), JSON.stringify([rec]));
    expect(lib.getRun(RUN_ID)?.asks).toHaveLength(1);
    lib.watchStaleDecisions();
    expect(open()).toEqual([]);
    expect(lib.getRun(RUN_ID)?.asks ?? []).toEqual([]);
    await import("@/lib/coding-team");
  });

  it("a finish step's stop after the loop ENDED is answered by resuming the run, not by re-arming the loop (TASK-3449)", async () => {
    await boot();
    const rec = record({ round: 1, maxRounds: 2 }) as Record<string, unknown>;
    rec.review = { ...(rec.review as Record<string, unknown>), state: "needs_owner" };
    rec.fixRounds = { used: 1, max: 2, bySource: { review_loop: 1 }, stop: null };
    fs.writeFileSync(path.join(root, "data", "coding-agent-runs.json"), JSON.stringify([rec]));
    expect((await lib.recordFixRound(RUN_ID, { source: "finish_step", openPoint: "npm test fails" })).action).toBe("fix");
    expect((await lib.recordFixRound(RUN_ID, { source: "finish_step", openPoint: "npm test fails" })).action).toBe("stop");
    expect(open()).toHaveLength(1);
    expect(open()[0]).toMatchObject({ reason: "fixRoundsOut", effect: "resumeRun", runId: RUN_ID });
    // Answered with the ended loop still on the run: the run's resume is asked
    // (this record cannot be resumed, so it says so), and the loop is not re-armed.
    const { entry: answered } = await store.answerDecision(open()[0].id, { choiceId: "anotherRound" }, OWNER);
    expect(answered.outcome?.detail).toMatch(/cannot be resumed for one more round/);
    expect(answered.outcome?.detail).not.toMatch(/watching/);
    expect(lib.getRun(RUN_ID)?.review?.state).toBe("needs_owner");
    expect(review.readReviewSnapshot).not.toHaveBeenCalled();
  });

  it.each([false, true])("GitHub's auto-merge is armed for a watched loop, never for one an answer re-armed (re-armed: %s)", async (rearmed) => {
    await boot({ coding_agent_auto_merge: true });
    // Ten minutes into the round, checks still running, GitHub holding the merge for them.
    const rec = record({ roundStartedAt: Date.now() - 10 * 60_000 }) as Record<string, unknown>;
    if (rearmed) rec.review = { ...(rec.review as Record<string, unknown>), rearmedByAnswer: true };
    fs.writeFileSync(path.join(root, "data", "coding-agent-runs.json"), JSON.stringify([rec]));
    review.readReviewSnapshot.mockResolvedValue(snap({ headSha: HEAD_SHA, checks: [{ name: "tests", state: "pending", url: null }] }));
    github.readAutoMergeFacts.mockResolvedValue({ ...FACTS, mergeState: "BLOCKED" });
    lib.resumePullRequestWatches();
    await vi.waitFor(() => { expect(github.readAutoMergeFacts).toHaveBeenCalled(); });
    await vi.waitFor(() => { expect(lib.getRun(RUN_ID)?.review?.lastPolledAt).toBeTruthy(); });
    await new Promise((r) => setTimeout(r, 50));
    if (rearmed) expect(github.enableAutoMerge).not.toHaveBeenCalled();
    else expect(github.enableAutoMerge).toHaveBeenCalledWith(home, PR_NUMBER);
    expect(lib.getRun(RUN_ID)?.review?.state).toBe("polling");
  });

  it("a team's run or a review round stopped at the cap: no run-level entry (TASK-3449)", async () => {
    await boot();
    const rec = record() as Record<string, unknown>;
    fs.writeFileSync(path.join(root, "data", "coding-agent-runs.json"), JSON.stringify([
      { ...rec, pr: null, review: null, team: { id: "team-abcd1234", role: "worker", taskId: "t1" } },
    ]));
    for (let i = 0; i < 3; i++) await lib.recordFixRound(RUN_ID, { source: "checker", openPoint: "x" });
    expect(lib.getRun(RUN_ID)?.fixRounds?.stop).toBeTruthy();
    expect(open()).toEqual([]);
  });
});

describe("answering a review loop's entry", () => {
  function writeEnded(over: { state: string; round?: number; maxRounds?: number; base?: string }) {
    const now = Date.now();
    const rec = {
      id: RUN_ID, task: "build the thing", directory: home, projectId: null, source: "owner", status: "completed",
      startedAt: now - 120_000, completedAt: now - 60_000, sessionId: "sess-old", summary: null, error: null, numTurns: 3,
      filesTouched: [], commandsRun: 0, permissionDenials: 0, progress: [], exitCode: 0,
      pr: { phase: "blocked", number: PR_NUMBER, url: null, branch: runBranchName(RUN_ID), base: over.base ?? "beta", checks: { total: 0, passed: 0, failed: 0, pending: 0 }, detail: "x", startedAt: now - 60_000, endedAt: now - 1_000, reviewOk: true },
      review: { prNumber: PR_NUMBER, url: null, base: over.base ?? "beta", round: over.round ?? 0, maxRounds: over.maxRounds ?? 3, state: over.state, checks: [], unresolvedThreads: 0, reviewDecision: null, lastPolledAt: now - 1_000, roundStartedAt: now - 60 * 60_000, detail: "x", fixRunId: null },
    };
    fs.writeFileSync(path.join(root, "data", "coding-agent-runs.json"), JSON.stringify([rec]));
  }

  it("mergeNow merges, settles the run merged, and closes the entry", async () => {
    await boot();
    writeEnded({ state: "clean" });
    github.readAutoMergeFacts.mockResolvedValue(FACTS);
    review.readReviewSnapshot.mockResolvedValue(snap({ headSha: HEAD_SHA }));
    const entry = store.openDecision(state.reviewDecision({ runId: RUN_ID, projectId: null, prNumber: PR_NUMBER, base: "beta", round: 0, maxRounds: 3, reason: "reviewClean" }))!;

    const { entry: done } = await store.answerDecision(entry.id, { choiceId: "mergeNow" }, OWNER);

    // Bound to the head commit that was checked.
    expect(github.mergePullRequest).toHaveBeenCalledWith(home, PR_NUMBER, HEAD_SHA);
    expect(done).toMatchObject({ status: "closed", outcome: { ok: true } });
    expect(lib.getRun(RUN_ID)?.review?.state).toBe("merged");
    expect(lib.getRun(RUN_ID)?.pr?.phase).toBe("merged");
  });

  it("mergeNow merges only the commit its checks were read on: a snapshot that names another head merges nothing", async () => {
    await boot();
    writeEnded({ state: "needs_owner", base: "beta" });
    github.readAutoMergeFacts.mockResolvedValue(FACTS);
    review.readReviewSnapshot.mockResolvedValue(snap({ headSha: "fedcba9876543210fedcba9876543210fedcba98" }));
    await expect(lib.answerReviewDecision(RUN_ID, "mergeNow")).resolves.toMatchObject({ ok: false, detail: `Pull request #${PR_NUMBER} moved while it was being checked, so it was not merged. Answer again.` });
    review.readReviewSnapshot.mockResolvedValue(snap({ headSha: null }));
    await expect(lib.answerReviewDecision(RUN_ID, "mergeNow")).resolves.toMatchObject({ ok: false });
    expect(github.mergePullRequest).not.toHaveBeenCalled();
  });

  it("reads and merges from the project folder when the run's worktree was parked: its own folder is gone", async () => {
    await boot();
    writeEnded({ state: "needs_owner", base: "beta" });
    const runs = JSON.parse(fs.readFileSync(path.join(root, "data", "coding-agent-runs.json"), "utf-8")) as Array<Record<string, unknown>>;
    const parked = path.join(home, ".clawbox", "worktrees", "parked-gone");
    runs[0].directory = parked;
    runs[0].worktree = { project: home, path: parked, branch: runBranchName(RUN_ID), base: "beta", removed: true };
    fs.writeFileSync(path.join(root, "data", "coding-agent-runs.json"), JSON.stringify(runs));
    github.readAutoMergeFacts.mockResolvedValue(FACTS);
    review.readReviewSnapshot.mockResolvedValue(snap({ headSha: HEAD_SHA }));
    await expect(lib.answerReviewDecision(RUN_ID, "mergeNow")).resolves.toMatchObject({ ok: true });
    expect(github.readAutoMergeFacts).toHaveBeenCalledWith(home, PR_NUMBER);
    expect(review.readReviewSnapshot.mock.calls[0][0]).toBe(home);
    expect(github.mergePullRequest).toHaveBeenCalledWith(home, PR_NUMBER, HEAD_SHA);
  });

  it("mergeNow never merges into a protected base or over a hold label, whoever asks", async () => {
    await boot();
    writeEnded({ state: "needs_owner", base: "beta" });
    github.readAutoMergeFacts.mockResolvedValue(FACTS);
    review.readReviewSnapshot.mockResolvedValue(snap({ base: "main" }));
    await expect(lib.answerReviewDecision(RUN_ID, "mergeNow")).resolves.toMatchObject({ ok: false, detail: expect.stringContaining("main") });
    review.readReviewSnapshot.mockResolvedValue(snap({ labels: ["do-not-merge"] }));
    await expect(lib.answerReviewDecision(RUN_ID, "mergeNow")).resolves.toMatchObject({ ok: false, detail: expect.stringContaining("hold label") });
    expect(github.mergePullRequest).not.toHaveBeenCalled();
    expect(lib.getRun(RUN_ID)?.review?.state).toBe("needs_owner");
  });

  it("mergeNow re-checks the pull request as GitHub shows it now: a red or running check, a conflict, a draft, a change request or an unknown head merge nothing", async () => {
    await boot();
    writeEnded({ state: "needs_owner", base: "beta" });
    const refusals: Array<[Partial<ReviewSnapshot>, string]> = [
      [{ checks: [{ name: "tests", state: "fail", url: null }] }, "failing"],
      [{ checks: [{ name: "tests", state: "pending", url: null }] }, "still running"],
      [{ mergeable: "CONFLICTING" }, "conflicts"],
      [{ isDraft: true }, "draft"],
      [{ reviewDecision: "CHANGES_REQUESTED" }, "requested changes"],
      [{ changesRequestedBy: [{ author: "someone", commit: null }] }, "requested changes"],
      [{ mergeable: "UNKNOWN" }, "not yet said"],
    ];
    github.readAutoMergeFacts.mockResolvedValue(FACTS);
    for (const [over, words] of refusals) {
      review.readReviewSnapshot.mockResolvedValue(snap(over));
      await expect(lib.answerReviewDecision(RUN_ID, "mergeNow"), words).resolves.toMatchObject({ ok: false, detail: expect.stringContaining(words) });
    }
    // No head commit to bind the merge to: nothing is merged unbound.
    const { headSha: _head, ...noHead } = FACTS;
    github.readAutoMergeFacts.mockResolvedValue(noHead);
    review.readReviewSnapshot.mockResolvedValue(snap());
    await expect(lib.answerReviewDecision(RUN_ID, "mergeNow")).resolves.toMatchObject({ ok: false, detail: expect.stringContaining("which commit") });
    expect(github.mergePullRequest).not.toHaveBeenCalled();
    expect(lib.getRun(RUN_ID)?.review?.state).toBe("needs_owner");
  });

  it("Merge it anyway (reviewUnvouched) waives only the review pass: a clean pull request merges, bound to its head", async () => {
    await boot();
    writeEnded({ state: "needs_owner", base: "beta" });
    github.readAutoMergeFacts.mockResolvedValue(FACTS);
    review.readReviewSnapshot.mockResolvedValue(snap({ headSha: HEAD_SHA }));
    const entry = store.openDecision(state.reviewDecision({ runId: RUN_ID, projectId: null, prNumber: PR_NUMBER, base: "beta", round: 1, maxRounds: 3, reason: "reviewUnvouched" }))!;
    const { entry: done } = await store.answerDecision(entry.id, { choiceId: "mergeNow" }, OWNER);
    expect(done.outcome?.ok).toBe(true);
    expect(github.mergePullRequest).toHaveBeenCalledWith(home, PR_NUMBER, HEAD_SHA);
  });

  it("anotherRound gives the loop one more round and it watches again — to its next ending", async () => {
    await boot();
    writeEnded({ state: "needs_owner", round: 3, maxRounds: 3 });
    const entry = store.openDecision(state.reviewDecision({ runId: RUN_ID, projectId: null, prNumber: PR_NUMBER, base: "beta", round: 3, maxRounds: 3, reason: "reviewRoundsOut" }))!;
    // What the loop sees when it looks again: green.
    review.readReviewSnapshot.mockResolvedValue(snap());

    const { entry: done } = await store.answerDecision(entry.id, { choiceId: "anotherRound" }, OWNER);
    expect(done.outcome?.ok).toBe(true);
    expect(lib.getRun(RUN_ID)?.review?.maxRounds).toBe(4);

    await vi.waitFor(() => { expect(lib.getRun(RUN_ID)?.review?.state).toBe("clean"); });
    expect(review.readReviewSnapshot).toHaveBeenCalled();
    // Settled again the way a first ending is, and asked again.
    expect(lib.getRun(RUN_ID)?.pr?.phase).toBe("blocked");
    expect(open().map((e) => e.reason)).toEqual(["reviewClean"]);
  });

  it("a loop Check again brought back merges, when it merges, only the head its checks were read on", async () => {
    await boot({ coding_agent_auto_merge: true });
    writeEnded({ state: "needs_owner" });
    const entry = store.openDecision(state.reviewDecision({ runId: RUN_ID, projectId: null, prNumber: PR_NUMBER, base: "beta", round: 0, maxRounds: 3, reason: "reviewStalled" }))!;
    review.readReviewSnapshot.mockResolvedValue(snap({ headSha: HEAD_SHA }));
    github.readAutoMergeFacts.mockResolvedValue(FACTS);
    await store.answerDecision(entry.id, { choiceId: "checkAgain" }, OWNER);
    await vi.waitFor(() => { expect(lib.getRun(RUN_ID)?.review?.state).toBe("merged"); });
    expect(github.mergePullRequest).toHaveBeenCalledWith(home, PR_NUMBER, HEAD_SHA);
  });

  it("a bound merge reads the checks again WITH their commit: checks the snapshot did not read on that commit, or another head, merge nothing", async () => {
    await boot();
    writeEnded({ state: "needs_owner", base: "beta" });
    github.readAutoMergeFacts.mockResolvedValue(FACTS);
    // Both reads name the head, but the checks `gh pr view` saw green were another commit's:
    // on the head itself one is still running, or failed.
    review.readReviewSnapshot.mockResolvedValue(snap({ headSha: HEAD_SHA }));
    github.readPullRequestAtHead.mockResolvedValue({ ...AT_HEAD, checks: { total: 1, passed: 0, failed: 0, pending: 1 } });
    await expect(lib.answerReviewDecision(RUN_ID, "mergeNow")).resolves.toMatchObject({ ok: false, detail: expect.stringContaining("failing or still running") });
    github.readPullRequestAtHead.mockResolvedValue({ ...AT_HEAD, checks: { total: 1, passed: 0, failed: 1, pending: 0 } });
    await expect(lib.answerReviewDecision(RUN_ID, "mergeNow")).resolves.toMatchObject({ ok: false });
    // The checks' own response names another commit.
    github.readPullRequestAtHead.mockResolvedValue({ ...AT_HEAD, headSha: "fedcba9876543210fedcba9876543210fedcba98" });
    await expect(lib.answerReviewDecision(RUN_ID, "mergeNow")).resolves.toMatchObject({ ok: false, detail: expect.stringContaining("moved") });
    expect(github.mergePullRequest).not.toHaveBeenCalled();
    expect(lib.getRun(RUN_ID)?.review?.state).toBe("needs_owner");
    // Merged on GitHub meanwhile, a check still running beside it: merged is merged.
    github.readPullRequestAtHead.mockResolvedValue({ ...AT_HEAD, state: "MERGED", checks: { total: 2, passed: 1, failed: 0, pending: 1 } });
    await expect(lib.answerReviewDecision(RUN_ID, "mergeNow")).resolves.toMatchObject({ ok: true });
    expect(github.mergePullRequest).not.toHaveBeenCalled();
    expect(lib.getRun(RUN_ID)?.review?.state).toBe("merged");
  });

  it("a bound merge reads the hold label and the base again: one added, or a base changed, after the first snapshot merges nothing, and the entry says why (TASK-3780)", async () => {
    await boot();
    writeEnded({ state: "clean", base: "beta" });
    github.readAutoMergeFacts.mockResolvedValue(FACTS);
    review.readReviewSnapshot.mockResolvedValue(snap({ headSha: HEAD_SHA, base: "beta" }));
    const entry = store.openDecision(state.reviewDecision({ runId: RUN_ID, projectId: null, prNumber: PR_NUMBER, base: "beta", round: 0, maxRounds: 3, reason: "reviewClean" }))!;
    // The first snapshot was clean; the read the merge is bound to carries a hold label.
    github.readPullRequestAtHead.mockResolvedValue({ ...AT_HEAD, labels: ["do-not-merge"] });
    const held = await store.answerDecision(entry.id, { choiceId: "mergeNow" }, OWNER);
    expect(held.entry).toMatchObject({ status: "open", outcome: { ok: false, detail: `Pull request #${PR_NUMBER} got a hold label while it was being checked, so ClawBox leaves the merge to you.` } });
    // Retargeted to another branch, or to a protected one.
    github.readPullRequestAtHead.mockResolvedValue({ ...AT_HEAD, base: "release" });
    await expect(lib.answerReviewDecision(RUN_ID, "mergeNow")).resolves.toEqual({ ok: false, detail: `The base of pull request #${PR_NUMBER} changed from beta to release while it was being checked, so it was not merged. Answer again.` });
    github.readPullRequestAtHead.mockResolvedValue({ ...AT_HEAD, base: "main" });
    await expect(lib.answerReviewDecision(RUN_ID, "mergeNow")).resolves.toMatchObject({ ok: false, detail: expect.stringContaining("changed from beta to main") });
    // A read that does not name the base cannot say it is unchanged.
    const { base: _base, ...noBase } = AT_HEAD;
    github.readPullRequestAtHead.mockResolvedValue(noBase);
    await expect(lib.answerReviewDecision(RUN_ID, "mergeNow")).resolves.toMatchObject({ ok: false, detail: expect.stringContaining("which branch") });
    expect(github.mergePullRequest).not.toHaveBeenCalled();
    expect(lib.getRun(RUN_ID)?.review?.state).toBe("clean");
    // Unchanged, it merges.
    github.readPullRequestAtHead.mockResolvedValue(AT_HEAD);
    await expect(lib.answerReviewDecision(RUN_ID, "mergeNow")).resolves.toMatchObject({ ok: true });
    expect(github.mergePullRequest).toHaveBeenCalledWith(home, PR_NUMBER, HEAD_SHA);
  });

  it("a loop Check again brought back reads the base again before its bound merge: retargeted since its snapshot, it merges nothing (TASK-3780)", async () => {
    await boot({ coding_agent_auto_merge: true });
    writeEnded({ state: "needs_owner" });
    const entry = store.openDecision(state.reviewDecision({ runId: RUN_ID, projectId: null, prNumber: PR_NUMBER, base: "beta", round: 0, maxRounds: 3, reason: "reviewStalled" }))!;
    review.readReviewSnapshot.mockResolvedValue(snap({ headSha: HEAD_SHA }));
    github.readAutoMergeFacts.mockResolvedValue(FACTS);
    github.readPullRequestAtHead.mockResolvedValue({ ...AT_HEAD, base: "release" });
    await store.answerDecision(entry.id, { choiceId: "checkAgain" }, OWNER);
    await vi.waitFor(() => { expect(lib.getRun(RUN_ID)?.review?.detail).toContain("changed from beta to release"); });
    expect(lib.getRun(RUN_ID)?.review?.state).toBe("needs_owner");
    expect(github.mergePullRequest).not.toHaveBeenCalled();
  });

  it("a loop an answer re-armed merges nothing when its head's own checks are not the green ones it read", async () => {
    await boot({ coding_agent_auto_merge: true });
    writeEnded({ state: "needs_owner" });
    const entry = store.openDecision(state.reviewDecision({ runId: RUN_ID, projectId: null, prNumber: PR_NUMBER, base: "beta", round: 0, maxRounds: 3, reason: "reviewStalled" }))!;
    review.readReviewSnapshot.mockResolvedValue(snap({ headSha: HEAD_SHA }));
    github.readPullRequestAtHead.mockResolvedValue({ ...AT_HEAD, checks: { total: 1, passed: 0, failed: 0, pending: 1 } });
    github.readAutoMergeFacts.mockResolvedValue(FACTS);
    await store.answerDecision(entry.id, { choiceId: "checkAgain" }, OWNER);
    await vi.waitFor(() => { expect(lib.getRun(RUN_ID)?.review?.state).toBe("needs_owner"); });
    expect(github.readPullRequestAtHead).toHaveBeenCalledWith(home, PR_NUMBER);
    expect(github.mergePullRequest).not.toHaveBeenCalled();
  });

  it("a loop an answer re-armed turns off the auto-merge the box armed before its bound merge: a refused merge leaves nothing unbound on", async () => {
    await boot({ coding_agent_auto_merge: true });
    writeEnded({ state: "needs_owner" });
    const runs = JSON.parse(fs.readFileSync(path.join(root, "data", "coding-agent-runs.json"), "utf-8")) as Array<Record<string, unknown>>;
    runs[0].pr = { ...(runs[0].pr as Record<string, unknown>), autoMergeAt: Date.now() - 60 * 60_000 };
    fs.writeFileSync(path.join(root, "data", "coding-agent-runs.json"), JSON.stringify(runs));
    await boot({ coding_agent_auto_merge: true });
    const entry = store.openDecision(state.reviewDecision({ runId: RUN_ID, projectId: null, prNumber: PR_NUMBER, base: "beta", round: 0, maxRounds: 3, reason: "reviewStalled" }))!;
    github.readAutoMergeFacts.mockResolvedValue({ ...FACTS, enabled: true });
    review.readReviewSnapshot.mockResolvedValue(snap({ headSha: HEAD_SHA }));
    github.readPullRequestAtHead.mockResolvedValue({ ...AT_HEAD, headSha: "fedcba9876543210fedcba9876543210fedcba98" });
    await store.answerDecision(entry.id, { choiceId: "checkAgain" }, OWNER);
    await vi.waitFor(() => { expect(lib.getRun(RUN_ID)?.review?.state).toBe("needs_owner"); });
    expect(github.disableAutoMerge).toHaveBeenCalledWith(home, PR_NUMBER);
    expect(github.mergePullRequest).not.toHaveBeenCalled();
  });

  /** An ended loop whose pull request the box armed auto-merge on an hour ago, answered Check again. */
  async function rearmedOverArmedAutoMerge(over: (run: Record<string, unknown>) => void = () => {}): Promise<void> {
    await boot({ coding_agent_auto_merge: true });
    writeEnded({ state: "needs_owner" });
    const runs = JSON.parse(fs.readFileSync(path.join(root, "data", "coding-agent-runs.json"), "utf-8")) as Array<Record<string, unknown>>;
    runs[0].pr = { ...(runs[0].pr as Record<string, unknown>), autoMergeAt: Date.now() - 60 * 60_000 };
    over(runs[0]);
    fs.writeFileSync(path.join(root, "data", "coding-agent-runs.json"), JSON.stringify(runs));
    await boot({ coding_agent_auto_merge: true });
    const entry = store.openDecision(state.reviewDecision({ runId: RUN_ID, projectId: null, prNumber: PR_NUMBER, base: "beta", round: 0, maxRounds: 3, reason: "reviewStalled" }))!;
    review.readReviewSnapshot.mockResolvedValue(snap({ headSha: HEAD_SHA }));
    await store.answerDecision(entry.id, { choiceId: "checkAgain" }, OWNER);
  }

  it("a re-armed loop reads and turns off auto-merge from the project folder when the run's worktree was removed, then merges bound", async () => {
    const parked = path.join(home, ".clawbox", "worktrees", "parked-gone");
    // GitHub is only reachable from a folder that is there.
    github.readAutoMergeFacts.mockImplementation(async (...args: unknown[]) => args[0] === home ? { ...FACTS, enabled: true } : { error: "no such folder" });
    github.disableAutoMerge.mockImplementationOnce(async (...args: unknown[]) => args[0] === home ? { ok: true } : { ok: false, detail: "no such folder" });
    await rearmedOverArmedAutoMerge((run) => {
      run.directory = parked;
      run.worktree = { project: home, path: parked, branch: runBranchName(RUN_ID), base: "beta", removed: true };
    });
    await vi.waitFor(() => { expect(lib.getRun(RUN_ID)?.review?.state).toBe("merged"); });
    expect(github.readAutoMergeFacts).toHaveBeenCalledWith(home, PR_NUMBER);
    expect(github.disableAutoMerge).toHaveBeenCalledWith(home, PR_NUMBER);
    expect(github.disableAutoMerge.mock.invocationCallOrder[0]).toBeLessThan(github.mergePullRequest.mock.invocationCallOrder[0]);
    expect(github.mergePullRequest).toHaveBeenCalledWith(home, PR_NUMBER, HEAD_SHA);
  });

  it.each([
    ["could not be read", () => { github.readAutoMergeFacts.mockResolvedValue({ error: "GitHub is unreachable" }); }, "could not be read"],
    ["would not go off", () => {
      github.readAutoMergeFacts.mockResolvedValue({ ...FACTS, enabled: true });
      github.disableAutoMerge.mockResolvedValueOnce({ ok: false, detail: "GitHub refused." });
    }, "could not turn GitHub's auto-merge off"],
  ])("a re-armed loop whose auto-merge %s merges nothing on that tick: it waits on the owner, saying why", async (_what, arrange, words) => {
    arrange();
    await rearmedOverArmedAutoMerge();
    await vi.waitFor(() => { expect(lib.getRun(RUN_ID)?.review?.state).toBe("needs_owner"); });
    expect(lib.getRun(RUN_ID)?.review?.detail).toContain(words);
    expect(github.mergePullRequest).not.toHaveBeenCalled();
  });

  it("a merge bound to a head refuses one with no checks of its own: green checks read on head A, then head B with no check rollup, merge nothing", async () => {
    await boot();
    writeEnded({ state: "needs_owner", base: "beta" });
    github.readAutoMergeFacts.mockResolvedValue(FACTS);
    review.readReviewSnapshot.mockResolvedValue(snap({ headSha: HEAD_SHA }));
    github.readPullRequestAtHead.mockResolvedValue({ ...AT_HEAD, checks: { total: 0, passed: 0, failed: 0, pending: 0 }, noChecks: true });
    await expect(lib.answerReviewDecision(RUN_ID, "mergeNow")).resolves.toMatchObject({ ok: false, detail: expect.stringContaining("no checks ran on the commit") });
    // A rollup with nothing in it is no check either.
    github.readPullRequestAtHead.mockResolvedValue({ ...AT_HEAD, checks: { total: 0, passed: 0, failed: 0, pending: 0 } });
    await expect(lib.answerReviewDecision(RUN_ID, "mergeNow")).resolves.toMatchObject({ ok: false, detail: expect.stringContaining("no checks ran on the commit") });
    expect(github.mergePullRequest).not.toHaveBeenCalled();
    expect(lib.getRun(RUN_ID)?.review?.state).toBe("needs_owner");
  });

  it("checkAgain watches again with a fresh wait", async () => {
    await boot();
    writeEnded({ state: "needs_owner" });
    const entry = store.openDecision(state.reviewDecision({ runId: RUN_ID, projectId: null, prNumber: PR_NUMBER, base: "beta", round: 0, maxRounds: 3, reason: "reviewStalled" }))!;
    review.readReviewSnapshot.mockResolvedValue(snap({ checks: [{ name: "tests", state: "pending", url: null }] }));
    const before = Date.now();

    await store.answerDecision(entry.id, { choiceId: "checkAgain" }, OWNER);

    await vi.waitFor(() => { expect(lib.getRun(RUN_ID)?.review?.lastPolledAt ?? 0).toBeGreaterThanOrEqual(before); });
    const loop = lib.getRun(RUN_ID)?.review;
    // Pending checks inside a fresh wait: the loop waits, rather than ending at once at the old ceiling.
    expect(loop?.state).toBe("polling");
    expect(loop?.roundStartedAt).toBeGreaterThanOrEqual(before);
    expect(lib.getRun(RUN_ID)?.pr?.phase).toBe("review");
  });
});

describe("a run that gives up, and what then", () => {
  const INIT = '{"type":"system","subtype":"init","session_id":"sess-wiring-1","model":"deepseek-v4-flash","permissionMode":"acceptEdits"}';
  const OK = JSON.stringify({ type: "result", subtype: "success", is_error: false, result: "Done.", num_turns: 1 });
  let projectDir: string;

  /** A harness that reports success and writes app.js from attempt `n` on. */
  function installHarness(n: number): void {
    const counter = path.join(base, "attempts");
    fs.writeFileSync(path.join(binDir, "claude"), "#!/usr/bin/env bash\nexit 0\n", { mode: 0o755 });
    fs.writeFileSync(path.join(binDir, "claude-ds"), [
      "#!/usr/bin/env bash",
      'STDIN="$(head -n 1)"',
      `printf '%s\\n' "$*" >> "${path.join(base, "argv.log")}"`,
      `printf '%s\\n' "$STDIN" >> "${path.join(base, "stdin.log")}"`,
      `echo x >> "${counter}"`,
      `COUNT=$(wc -l < "${counter}")`,
      `if [ "$COUNT" -ge ${n} ]; then printf 'content\\n' > "${path.join(projectDir, "app.js")}"; fi`,
      `printf '%s\\n' '${INIT}' '${OK}'`,
      "exit 0",
    ].join("\n"), { mode: 0o755 });
  }

  /** The harness's arguments, one line per launch. */
  const argvLog = (): string[] => fs.readFileSync(path.join(base, "argv.log"), "utf-8").split("\n").filter(Boolean);

  /** What each launch was told, one line per launch. */
  const stdinLog = (): string[] => fs.readFileSync(path.join(base, "stdin.log"), "utf-8").split("\n").filter(Boolean);

  async function settledForGood(id: string, calls: number) {
    await vi.waitFor(() => {
      const run = lib.getRun(id);
      expect(run?.status === "running").toBe(false);
      expect(run!.attempts.some((a) => a.endedAt === null)).toBe(false);
      expect(announceCodingAgent.mock.calls.length).toBeGreaterThanOrEqual(calls);
    }, { timeout: 25_000, interval: 50 });
    return lib.getRun(id)!;
  }

  async function gaveUp(deliverOnAttempt: number) {
    await boot();
    projectDir = path.join(root, "data", "code-projects", "site");
    fs.mkdirSync(projectDir, { recursive: true });
    fs.writeFileSync(path.join(projectDir, "project.json"), JSON.stringify({ projectId: "site", name: "site" }));
    fs.writeFileSync(path.join(projectDir, "index.html"), "<html></html>");
    installHarness(deliverOnAttempt);
    const started = await lib.startRun({ task: "build the app", projectId: "site", source: "owner", deliverable: { kind: "paths", paths: ["app.js"] } });
    const run = await settledForGood(started.id, 1);
    expect(run.status).toBe("gave_up");
    return run;
  }

  it("opens capped / deliverableMissing, try again first", async () => {
    const run = await gaveUp(99);
    const [entry] = open();
    expect(entry).toMatchObject({ key: `deliverable:${run.id}`, kind: "capped", reason: "deliverableMissing", runId: run.id, params: { attempts: 1 }, effect: "resumeRun" });
    expect(entry.choices.map((c) => c.id)).toEqual(["tryAgain", "leave"]);
  });

  it("a run that delivers — no pull request, no team, no bot — opens nothing, writes no inbox file and logs nothing new", async () => {
    const errors = vi.spyOn(console, "error");
    await boot();
    projectDir = path.join(root, "data", "code-projects", "site");
    fs.mkdirSync(projectDir, { recursive: true });
    fs.writeFileSync(path.join(projectDir, "project.json"), JSON.stringify({ projectId: "site", name: "site" }));
    fs.writeFileSync(path.join(projectDir, "index.html"), "<html></html>");
    installHarness(1);
    const started = await lib.startRun({ task: "build the app", projectId: "site", source: "owner", deliverable: { kind: "paths", paths: ["app.js"] } });
    const run = await settledForGood(started.id, 1);
    expect(run.status).toBe("completed");
    expect(open()).toEqual([]);
    expect(store.listDecisions({ status: "all" })).toEqual([]);
    expect(fs.existsSync(path.join(root, "data", "coding-decisions.json"))).toBe(false);
    expect(errors.mock.calls.filter((c) => String(c[0]).includes("[coding-decisions]"))).toEqual([]);
    errors.mockRestore();
  });

  it("tryAgain resumes it in its session, and the work gets done", async () => {
    const run = await gaveUp(2);
    const [entry] = open();
    const { entry: done } = await store.answerDecision(entry.id, { choiceId: "tryAgain" }, OWNER);
    expect(done).toMatchObject({ status: "closed", outcome: { ok: true } });
    const after = await settledForGood(run.id, 2);
    expect(after.status).toBe("completed");
    expect(open()).toEqual([]);
    // The second launch resumed the first one's session: not a fresh one on the same record.
    expect(argvLog()).toHaveLength(2);
    expect(argvLog()[0]).not.toContain("--resume");
    expect(argvLog()[1]).toContain("--resume sess-wiring-1");
    expect(stdinLog()[1]).toContain("The owner resumed this run themselves.");
  });

  it("tryAgain by a user the owner picked: the run is told who resumed it, and never that the owner did (TASK-3892)", async () => {
    const run = await gaveUp(2);
    const { entry: done } = await store.answerDecision(open()[0].id, { choiceId: "tryAgain" }, { by: "user", via: "app", name: "alice" });
    expect(done.outcome?.ok).toBe(true);
    await settledForGood(run.id, 2);
    expect(stdinLog()[1]).toContain("alice resumed this run themselves.");
    expect(stdinLog()[1]).not.toMatch(/the owner resumed|resumed by the owner/i);
    expect(JSON.stringify(lib.getRun(run.id)?.progress)).toContain("Resumed by alice");
  });

  it("the owner's own Resume answers it too: the entry is superseded", async () => {
    const run = await gaveUp(2);
    const [entry] = open();
    await lib.resumeRun(run.id);
    expect(store.getDecision(entry.id)).toMatchObject({ status: "closed", closedReason: "superseded" });
    await settledForGood(run.id, 2);
  });

  it("a reply to the run's question reaches it and gets it going again", async () => {
    const run = await gaveUp(2);
    const q = store.openDecision(state.runQuestionDecision({ runId: run.id, projectId: "site", text: "Should app.js be ES modules?" }))!;
    const { entry: done } = await store.answerDecision(q.id, { choiceId: "reply", text: "Yes, ES modules." }, OWNER);
    expect(done).toMatchObject({ status: "closed", outcome: { ok: true } });
    const after = await settledForGood(run.id, 2);
    expect(after.messages.map((m) => m.text)).toEqual(["Answer to your question, from the owner:\n\nYes, ES modules."]);
    expect(after.status).toBe("completed");
  });

  it("the answer to one of its questions leaves its other questions open: each is answered on its own", async () => {
    const run = await gaveUp(2);
    const first = store.openDecision(state.runQuestionDecision({ runId: run.id, projectId: "site", text: "Should app.js be ES modules?" }))!;
    const second = store.openDecision(state.runQuestionDecision({ runId: run.id, projectId: "site", text: "Which port?" }))!;
    await store.answerDecision(first.id, { choiceId: "reply", text: "Yes, ES modules." }, OWNER);
    expect(store.getDecision(first.id)).toMatchObject({ status: "closed", closedReason: "answered" });
    expect(store.getDecision(second.id)).toMatchObject({ status: "open" });
    await settledForGood(run.id, 2);
  });

  it("a message to the run supersedes its open questions, and nothing else", async () => {
    const run = await gaveUp(99);
    const q = store.openDecision(state.runQuestionDecision({ runId: run.id, projectId: "site", text: "Which port?" }))!;
    lib.queueRunMessage(run.id, "Use 8080.");
    expect(store.getDecision(q.id)).toMatchObject({ status: "closed", closedReason: "superseded" });
    expect(open().map((e) => e.reason)).toEqual(["deliverableMissing"]);
  });

  /** Two finish-step rounds counted, and the third stopped at the cap of 2. */
  async function capStopped(id: string) {
    for (let i = 0; i < 2; i++) expect((await lib.recordFixRound(id, { source: "finish_step", openPoint: "Finish steps failed: build." })).action).toBe("fix");
    expect((await lib.recordFixRound(id, { source: "finish_step", openPoint: "Finish steps failed: build." })).action).toBe("stop");
    const entry = open().find((e) => e.reason === "fixRoundsOut");
    expect(entry).toBeTruthy();
    return entry!;
  }

  it("stopped at the fix-round cap with no pull request: one capped / fixRoundsOut entry; One more round resumes it in its session (TASK-3449)", async () => {
    const run = await gaveUp(2);
    const entry = await capStopped(run.id);
    expect(open().filter((e) => e.reason === "fixRoundsOut")).toHaveLength(1);
    expect(entry).toMatchObject({ key: `review:${run.id}`, kind: "capped", runId: run.id, params: { round: 2, maxRounds: 2 }, effect: "resumeRun", askedBy: "box" });
    expect(entry.choices.map((c) => c.id)).toEqual(["anotherRound", "leave"]);
    expect(entry.ask).not.toContain("build");

    const { entry: done } = await store.answerDecision(entry.id, { choiceId: "anotherRound" }, OWNER);
    expect(done).toMatchObject({ status: "closed", outcome: { ok: true, detail: `Run ${run.id} has one more fix round (3 in all) and was resumed.` } });
    // The resume is the one more round: the cap is used + 1, spent, the stop gone.
    expect(lib.getRun(run.id)?.fixRounds).toMatchObject({ used: 3, max: 3, bySource: { finish_step: 3 }, stop: null });
    expect(lib.getRun(run.id)?.messages[0].text).toMatch(/^The owner gave this change one more fix round\./);
    const after = await settledForGood(run.id, 2);
    expect(after.status).toBe("completed");
    expect(open()).toEqual([]);
    // One more round went on in the run's own session.
    expect(argvLog()).toHaveLength(2);
    expect(argvLog()[1]).toContain("--resume sess-wiring-1");
  });

  it("One more round at the fix-round cap leaves the run's own questions open: its message is part of the answer, not an answer to them (TASK-3449)", async () => {
    const run = await gaveUp(2);
    const entry = await capStopped(run.id);
    const q = store.openDecision(state.runQuestionDecision({ runId: run.id, projectId: "site", text: "Which port?" }))!;
    // By a user the owner picked: the run is told their name, not "the owner" (TASK-3892).
    const { entry: done } = await store.answerDecision(entry.id, { choiceId: "anotherRound" }, { by: "user", via: "app", name: "alice" });
    expect(done.outcome?.ok).toBe(true);
    expect(lib.getRun(run.id)?.messages.map((m) => m.text)).toEqual(["alice gave this change one more fix round. Still open: Finish steps failed: build."]);
    expect(store.getDecision(q.id)).toMatchObject({ status: "open" });
    await settledForGood(run.id, 2);
  });

  it("One more round whose launch never started leaves the run as it waited — given up, resumable — and the entry open to answer again", async () => {
    const run = await gaveUp(2);
    const entry = await capStopped(run.id);
    const waited = lib.getRun(run.id)!;
    spawnFault.once = true;
    const { entry: failedOnce } = await store.answerDecision(entry.id, { choiceId: "anotherRound" }, OWNER);
    expect(failedOnce).toMatchObject({ status: "open", outcome: { ok: false } });
    expect(lib.getRun(run.id)).toMatchObject({ status: "gave_up", resumable: true, error: waited.error, fixRounds: { stop: expect.objectContaining({ source: "finish_step" }) } });
    // With the copy of what it was handed, which that next answer masks with after a restart.
    expect(fs.existsSync(path.join(process.env.CLAWBOX_ROOT!, "data", "coding-agent-streams", `${run.id}.credentials`))).toBe(true);
    // Answered again: it goes.
    const { entry: done } = await store.answerDecision(entry.id, { choiceId: "anotherRound" }, OWNER);
    expect(done).toMatchObject({ status: "closed", outcome: { ok: true } });
    expect((await settledForGood(run.id, 2)).status).toBe("completed");
  });

  it("One more round whose harness never STARTED after the spawn returned is put back too — the stop, the waiting state, the open entry", async () => {
    const run = await gaveUp(2);
    const entry = await capStopped(run.id);
    const waited = lib.getRun(run.id)!;
    childStartFault.once = true;
    const { entry: failedOnce } = await store.answerDecision(entry.id, { choiceId: "anotherRound" }, OWNER);
    expect(failedOnce).toMatchObject({ status: "open", outcome: { ok: false } });
    expect(lib.getRun(run.id)).toMatchObject({ status: "gave_up", resumable: true, error: waited.error, fixRounds: { used: waited.fixRounds!.used, stop: expect.objectContaining({ source: "finish_step" }) } });
    const { entry: done } = await store.answerDecision(entry.id, { choiceId: "anotherRound" }, OWNER);
    expect(done).toMatchObject({ status: "closed", outcome: { ok: true } });
    expect((await settledForGood(run.id, 2)).status).toBe("completed");
  });

  it("Leave closes the entry and touches nothing: the stop stays (TASK-3449)", async () => {
    const run = await gaveUp(99);
    const entry = await capStopped(run.id);
    const { entry: done } = await store.answerDecision(entry.id, { choiceId: "leave" }, OWNER);
    expect(done).toMatchObject({ status: "closed", outcome: { ok: true } });
    const still = lib.getRun(run.id)!;
    expect(still.status).toBe("gave_up");
    expect(still.fixRounds).toMatchObject({ used: 2, max: 2, stop: { source: "finish_step", rounds: 2, max: 2 } });
  });

  it("the owner's own Resume ends the stop, and its entry is superseded; the cap stays (TASK-3449)", async () => {
    const run = await gaveUp(2);
    const entry = await capStopped(run.id);
    await lib.resumeRun(run.id);
    expect(store.getDecision(entry.id)).toMatchObject({ status: "closed", closedReason: "superseded" });
    expect(lib.getRun(run.id)?.fixRounds).toMatchObject({ used: 2, max: 2, stop: null });
    await settledForGood(run.id, 2);
  });

  it("deleting the run supersedes what waits on it", async () => {
    const run = await gaveUp(99);
    // Its folder gone, a run that gave up can no longer be resumed: the owner's
    // Clear takes it (clearFinishedRuns), and its entries go with it.
    fs.rmSync(projectDir, { recursive: true, force: true });
    // Held while its settle is still going; the first Clear after that takes it.
    await vi.waitFor(() => expect(lib.clearFinishedRuns()).toBe(1), { timeout: 10_000 });
    expect(lib.getRun(run.id)).toBeNull();
    expect(open()).toEqual([]);
    expect(store.listDecisions({ status: "closed" })[0]).toMatchObject({ runId: run.id, closedReason: "superseded" });
  });

  describe("an entry nobody can act on any more closes by itself (TASK-3886)", () => {
    type Rec = Record<string, unknown> & { id: string };
    const runsFile = () => path.join(root, "data", "coding-agent-runs.json");
    /** Change the records on disk as another process or the old version left them, and read them afresh. */
    async function editRuns(fn: (runs: Rec[]) => void): Promise<void> {
      const runs = JSON.parse(fs.readFileSync(runsFile(), "utf-8")) as Rec[];
      fn(runs);
      fs.writeFileSync(runsFile(), JSON.stringify(runs));
      // Dropped AFTER the write: the next read of the records is of the file as edited.
      await lib._resetCodingAgentStateForTests();
    }
    const entryOf = (id: string) => store.getDecision(id)!;
    /** A harness that says `lines`, waits for the file `hold`, then says `last`. */
    const harness = (lines: string[], hold: string, last: string) => fs.writeFileSync(path.join(binDir, "claude-ds"), [
      "#!/usr/bin/env bash", 'STDIN="$(head -n 1)"', `printf '%s\\n' ${lines.map((l) => `'${l}'`).join(" ")}`,
      `for i in $(seq 1 300); do [ -e "${hold}" ] && break; sleep 0.1; done`, `printf '%s\\n' '${last}'`, "exit 0",
    ].join("\n"), { mode: 0o755 });
    const later = (run: Rec, over: Record<string, unknown>): Rec => ({ ...run, id: "run-later00001", status: "completed", startedAt: Date.now() + 1_000, ...over });
    const noteGithub = () => github.readPullRequest.mockResolvedValue({ state: "MERGED", mergeable: "UNKNOWN", checks: { total: 0, passed: 0, failed: 0, pending: 0 }, noChecks: true, isDraft: false, labels: [], base: "beta" });

    async function cappedRun() {
      const run = await gaveUp(99);
      const entry = await capStopped(run.id);
      return { run, entry };
    }

    it("still actionable: the run gave up at its cap, its folder is there, nothing carried it on — the entry stays open and no network is touched", async () => {
      const { entry } = await cappedRun();
      await lib.closeStaleDecisions();
      expect(entryOf(entry.id).status).toBe("open");
      expect(github.readPullRequest).not.toHaveBeenCalled();
    });

    it("1a: the run is no longer in the state the answer needs, its folder is gone, or the run is gone", async () => {
      const { run, entry } = await cappedRun();
      const deliverable = open().find((e) => e.reason === "deliverableMissing")!;
      // Its fix-round stop cleared: One more round has nothing to give.
      await editRuns((runs) => { (runs.find((r) => r.id === run.id)!.fixRounds as { stop: unknown }).stop = null; });
      await lib.closeStaleDecisions();
      expect(entryOf(entry.id)).toMatchObject({ status: "closed", closedReason: "superseded" });
      // Its folder gone with nothing to bring it back from: Try again cannot resume it.
      fs.rmSync(projectDir, { recursive: true, force: true });
      await editRuns(() => {});
      await lib.closeStaleDecisions();
      expect(entryOf(deliverable.id)).toMatchObject({ status: "closed", closedReason: "superseded" });
      expect(store.listDecisions({ status: "closed" })).toHaveLength(2);
    });

    it("unknown stays open: a folder on a drive that is not there right now (its parent is away too) is not a removed folder", async () => {
      const { run, entry } = await cappedRun();
      await editRuns((runs) => { runs.find((r) => r.id === run.id)!.directory = path.join(base, "drive-not-mounted", "site"); });
      await lib.closeStaleDecisions();
      expect(entryOf(entry.id).status).toBe("open");
      // The drive is back, without the folder: gone.
      fs.mkdirSync(path.join(base, "drive-not-mounted"));
      await lib.closeStaleDecisions();
      expect(entryOf(entry.id)).toMatchObject({ status: "closed", closedReason: "superseded" });
    });

    it("1a: a run's own copy that is gone can be put back, also when its empty branch was dropped — only its project gone too closes the entry", async () => {
      const { run, entry } = await cappedRun();
      const project = path.join(base, "forked-project");
      fs.mkdirSync(project);
      const copy = { path: path.join(project, "copy"), branch: "clawbox/x", base: "beta", project, removed: true, branchRemoved: true, result: null };
      await editRuns((runs) => { Object.assign(runs.find((r) => r.id === run.id)!, { directory: copy.path, worktree: copy }); });
      await lib.closeStaleDecisions();
      expect(entryOf(entry.id).status).toBe("open");
      await editRuns((runs) => { Object.assign(runs.find((r) => r.id === run.id)!, { directory: base, worktree: null, multiFolder: { project: base, folders: [{ ...copy, name: "copy", commit: null, pr: null }] } }); });
      await lib.closeStaleDecisions();
      expect(entryOf(entry.id).status).toBe("open");
      fs.rmdirSync(project);
      await lib.closeStaleDecisions();
      expect(entryOf(entry.id)).toMatchObject({ status: "closed", closedReason: "superseded" });
    });

    it("unknown stays open: a copy that cannot be read is not a copy that is gone, also when its repository's folder is", async () => {
      const { run, entry } = await cappedRun();
      const shared = path.join(base, "shared");
      const copy = { path: path.join(shared, "copies", "api"), branch: "clawbox/x", base: "beta", project: path.join(base, "api"), removed: false, branchRemoved: false, result: null };
      await editRuns((runs) => { Object.assign(runs.find((r) => r.id === run.id)!, { directory: base, worktree: null, multiFolder: { project: shared, folders: [{ ...copy, name: "api", commit: null, pr: null }] } }); });
      const statSync = fs.statSync.bind(fs);
      const denied = vi.spyOn(fs, "statSync").mockImplementation(((p: fs.PathLike, o?: fs.StatSyncOptions) => {
        if (String(p) === copy.path) throw Object.assign(new Error("EACCES: permission denied"), { code: "EACCES" });
        return statSync(p, o);
      }) as typeof fs.statSync);
      try { await lib.closeStaleDecisions(); } finally { denied.mockRestore(); }
      expect(entryOf(entry.id).status).toBe("open");
      // Readable again, and not there: gone.
      await lib.closeStaleDecisions();
      expect(entryOf(entry.id)).toMatchObject({ status: "closed", closedReason: "superseded" });
    });

    it("a second server on the same data (serving only) closes nothing", async () => {
      const { entry } = await cappedRun();
      fs.rmSync(projectDir, { recursive: true, force: true });
      vi.stubEnv("CLAWBOX_SKIP_BOOT_JOBS", "1");
      await lib.closeStaleDecisions();
      vi.unstubAllEnvs();
      expect(entryOf(entry.id).status).toBe("open");
      await lib.closeStaleDecisions();
      expect(entryOf(entry.id).status).toBe("closed");
    });

    it("1a: a run whose entry waits for words it can no longer hear closes it; a run that can still be told does not", async () => {
      const { run } = await cappedRun();
      const asked = store.openDecision(state.runQuestionDecision({ runId: run.id, projectId: null, text: "Which branch?" }))!;
      await lib.closeStaleDecisions();
      expect(entryOf(asked.id).status).toBe("open");
      await editRuns((runs) => { Object.assign(runs.find((r) => r.id === run.id)!, { status: "failed", resumable: false, sessionId: null }); });
      await lib.closeStaleDecisions();
      expect(entryOf(asked.id)).toMatchObject({ status: "closed", closedReason: "superseded" });
    });

    it("1b: a pull request the record says is merged closes the entry without a network call; one merged by hand on GitHub closes it from the slow check", async () => {
      const { run, entry } = await cappedRun();
      const pr = { phase: "blocked", number: 7, url: "https://github.com/o/r/pull/7", branch: "clawbox/x", base: "beta", checks: { total: 0, passed: 0, failed: 0, pending: 0 }, detail: null, startedAt: Date.now(), endedAt: Date.now(), reviewOk: true, foundBy: null };
      await editRuns((runs) => { runs.find((r) => r.id === run.id)!.pr = pr; });
      // A request never asks GitHub; unreachable GitHub says nothing.
      await lib.closeStaleDecisions();
      expect(github.readPullRequest).not.toHaveBeenCalled();
      github.readPullRequest.mockResolvedValueOnce({ error: "gh is not signed in" });
      await lib.checkDecisionPullRequests();
      expect(entryOf(entry.id).status).toBe("open");
      // Looked at slowly: not again within the limit.
      noteGithub();
      await lib.checkDecisionPullRequests();
      expect(entryOf(entry.id).status).toBe("open");
      expect(github.readPullRequest).toHaveBeenCalledTimes(1);
      // The record itself says merged: closed at once, no read.
      await editRuns((runs) => { (runs.find((r) => r.id === run.id)!.pr as { phase: string }).phase = "merged"; });
      await lib.closeStaleDecisions();
      expect(entryOf(entry.id)).toMatchObject({ status: "closed", closedReason: "superseded" });
    });

    it("1b: GitHub says merged or closed — the slow check closes the entry", async () => {
      const { run, entry } = await cappedRun();
      const pr = { phase: "blocked", number: 7, url: "https://github.com/o/r/pull/7", branch: "clawbox/x", base: "beta", checks: { total: 0, passed: 0, failed: 0, pending: 0 }, detail: null, startedAt: Date.now(), endedAt: Date.now(), reviewOk: true, foundBy: null };
      await editRuns((runs) => { runs.find((r) => r.id === run.id)!.pr = pr; });
      noteGithub();
      await lib.checkDecisionPullRequests();
      // Read where the record's own URL points, whatever the folder's remote is now.
      expect(github.readPullRequest.mock.calls).toEqual([[projectDir, 7, "github.com/o/r"]]);
      expect(entryOf(entry.id)).toMatchObject({ status: "closed", closedReason: "superseded" });
    });

    it("1b: a run that got another pull request while GitHub was asked about the old one keeps its entry", async () => {
      const { run, entry } = await cappedRun();
      const pr = { phase: "blocked", number: 7, url: "https://github.com/o/r/pull/7", branch: "clawbox/x", base: "beta", checks: { total: 0, passed: 0, failed: 0, pending: 0 }, detail: null, startedAt: Date.now(), endedAt: Date.now(), reviewOk: true, foundBy: null };
      await editRuns((runs) => { runs.find((r) => r.id === run.id)!.pr = pr; });
      github.readPullRequest.mockImplementation(async () => {
        await editRuns((runs) => { runs.find((r) => r.id === run.id)!.pr = { ...pr, number: 8, url: "https://github.com/o/r/pull/8" }; });
        return { state: "CLOSED" };
      });
      await lib.checkDecisionPullRequests();
      expect(entryOf(entry.id).status).toBe("open");
    });

    it("1b: an entry opened for the same pull request while GitHub was asked is not closed by that answer", async () => {
      const { run, entry } = await cappedRun();
      const pr = { phase: "blocked", number: 7, url: "https://github.com/o/r/pull/7", branch: "clawbox/x", base: "beta", checks: { total: 0, passed: 0, failed: 0, pending: 0 }, detail: null, startedAt: Date.now(), endedAt: Date.now(), reviewOk: true, foundBy: null };
      await editRuns((runs) => { runs.find((r) => r.id === run.id)!.pr = pr; });
      let fresh = "";
      github.readPullRequest.mockImplementation(async () => {
        // The wait it was asked for ends, and a new one begins on the reopened pull request.
        store.supersedeDecisions({ key: entry.key });
        fresh = store.openDecision(state.fixRoundsOutDecision({ runId: run.id, projectId: null, rounds: 3, max: 3 }))!.id;
        return { state: "CLOSED" };
      });
      await lib.checkDecisionPullRequests();
      expect(fresh).not.toBe(entry.id);
      expect(entryOf(fresh).status).toBe("open");
    });

    it("1c: a later run that resumed it, or was forked from its branch, carried the work on; an acceptance checker, a review round on its pull request or a failed start did not", async () => {
      const { run, entry } = await cappedRun();
      const rec = (id: string) => (JSON.parse(fs.readFileSync(runsFile(), "utf-8")) as Rec[]).find((r) => r.id === id)!;
      await editRuns((runs) => {
        const origin = runs.find((r) => r.id === run.id)!;
        runs.push(later(origin, { id: "run-checker0001", resumedFrom: run.id, acceptanceOf: run.id }));
        runs.push(later(origin, { id: "run-round000001", resumedFrom: run.id, reviewLoopOf: run.id, reviewRound: 1 }));
        runs.push(later(origin, { id: "run-failed00001", resumedFrom: run.id, status: "failed" }));
      });
      await lib.closeStaleDecisions();
      expect(entryOf(entry.id).status).toBe("open");
      await editRuns((runs) => {
        const origin = rec(run.id);
        runs.push(later(origin, { resumedFrom: run.id }));
      });
      await lib.closeStaleDecisions();
      expect(entryOf(entry.id)).toMatchObject({ status: "closed", closedReason: "superseded" });
    });

    it("1c: a new run forked from the run's branch carries the work on", async () => {
      const { run } = await cappedRun();
      const forked = store.openDecision(state.runQuestionDecision({ runId: run.id, projectId: null, text: "Which branch?" }))!;
      await editRuns((runs) => {
        const origin = runs.find((r) => r.id === run.id)!;
        origin.worktree = { path: String(origin.directory), branch: "clawbox/run-capped", base: "beta", project: String(origin.directory), removed: false, branchRemoved: false, result: null };
        // Another project's run from a branch of the same name says nothing about this one.
        runs.push(later(origin, { id: "run-other00001", worktree: { ...(origin.worktree as object), branch: "clawbox/run-other", base: "clawbox/run-capped", project: "/projects/another" } }));
      });
      await lib.closeStaleDecisions();
      expect(entryOf(forked.id).status).toBe("open");
      await editRuns((runs) => {
        const origin = runs.find((r) => r.id === run.id)!;
        runs.push(later(origin, { worktree: { ...(origin.worktree as object), branch: "clawbox/run-later", base: "clawbox/run-capped" } }));
      });
      await lib.closeStaleDecisions();
      expect(entryOf(forked.id)).toMatchObject({ status: "closed", closedReason: "superseded" });
    });

    it("1c: a run forked from the branch of a pull request that is still open leaves that pull request's own entry open", async () => {
      const { run } = await cappedRun();
      await editRuns((runs) => {
        const origin = runs.find((r) => r.id === run.id)!;
        origin.worktree = { path: String(origin.directory), branch: "clawbox/run-capped", base: "beta", project: String(origin.directory), removed: false, branchRemoved: false, result: null };
        origin.review = { prNumber: 7, url: "https://github.com/o/r/pull/7", base: "beta", round: 0, maxRounds: 3, state: "clean", checks: [], unresolvedThreads: 0, reviewDecision: null, lastPolledAt: Date.now(), roundStartedAt: Date.now(), detail: "x", fixRunId: null };
      });
      const merge = store.openDecision(state.reviewDecision({ runId: run.id, projectId: null, prNumber: 7, base: "beta", round: 0, maxRounds: 3, reason: "reviewClean" }))!;
      await editRuns((runs) => {
        const origin = runs.find((r) => r.id === run.id)!;
        runs.push(later(origin, { worktree: { ...(origin.worktree as object), branch: "clawbox/run-later", base: "clawbox/run-capped" } }));
      });
      await lib.closeStaleDecisions();
      expect(entryOf(merge.id).status).toBe("open");
      // The pull request itself is what ends that wait.
      await editRuns((runs) => { (runs.find((r) => r.id === run.id)!.review as { state: string }).state = "merged"; });
      await lib.closeStaleDecisions();
      expect(entryOf(merge.id)).toMatchObject({ status: "closed", closedReason: "superseded" });
    });

    it("1c: a follow-up run closes the entry only once it really started: a launch that fails, at once or after the spawn returned, leaves it open", async () => {
      const { run, entry } = await cappedRun();
      const followUp = () => lib.startRun({ task: "carry it on", resumeRunId: run.id, source: "owner" });
      spawnFault.once = true;
      await followUp().catch(() => null);
      expect(entryOf(entry.id).status).toBe("open");
      childStartFault.once = true;
      const unstarted = await followUp();
      await lib.closeStaleDecisions();
      expect(entryOf(entry.id).status).toBe("open");
      await vi.waitFor(() => expect(lib.getRun(unstarted.id)?.status).toBe("failed"), { timeout: 10_000 });
      await lib.closeStaleDecisions();
      expect(entryOf(entry.id).status).toBe("open");
      // One a model answers carries the work on: closed by that first word, while it works, nobody reading the list.
      const end = path.join(base, "end");
      harness([INIT, JSON.stringify({ type: "assistant", message: { id: "m1", model: "deepseek-v4-flash", content: [{ type: "text", text: "On it." }] } })], end, OK);
      const working = await followUp();
      await vi.waitFor(() => expect(entryOf(entry.id)).toMatchObject({ status: "closed", closedReason: "superseded" }), { timeout: 10_000 });
      expect(lib.getRun(working.id)?.status).toBe("running");
      fs.writeFileSync(end, "");
      await vi.waitFor(() => expect(lib.getRun(working.id)?.status).not.toBe("running"), { timeout: 20_000 });
    });

    it("1c: a follow-up that opens a session and is then refused its sign-in did no work: the entry stays open, during it and after", async () => {
      const { run, entry } = await cappedRun();
      const go = path.join(base, "go");
      harness([INIT, JSON.stringify({ type: "assistant", error: "authentication_failed", message: { id: "m0", model: "<synthetic>", content: [{ type: "text", text: "Invalid API key" }], usage: { input_tokens: 0, output_tokens: 0 } } })], go, JSON.stringify({ type: "result", subtype: "success", is_error: true, result: "Invalid API key", num_turns: 1 }));
      const signedOut = await lib.startRun({ task: "carry it on", resumeRunId: run.id, source: "owner" });
      await vi.waitFor(() => expect(lib.getRun(signedOut.id)?.sessionId).toBeTruthy(), { timeout: 10_000 });
      await lib.closeStaleDecisions();
      expect(entryOf(entry.id).status).toBe("open");
      fs.writeFileSync(go, "");
      await vi.waitFor(() => expect(lib.getRun(signedOut.id)?.status).not.toBe("running"), { timeout: 20_000 });
      await lib.closeStaleDecisions();
      expect(entryOf(entry.id).status).toBe("open");
    });

    it("1a: a run that is over, kept only among the older runs, can be neither resumed nor told, so its entries close", async () => {
      const { run, entry } = await cappedRun();
      const asked = store.openDecision(state.runQuestionDecision({ runId: run.id, projectId: null, text: "Which branch?" }))!;
      const history = await import("@/lib/coding-run-history");
      await editRuns((runs) => {
        const at = runs.findIndex((r) => r.id === run.id);
        const [leaving] = runs.splice(at, 1);
        expect(history.writeOlderRun({ ...leaving, status: "completed" } as unknown as Parameters<typeof history.writeOlderRun>[0])).toBe(true);
        runs.push({ ...leaving, id: "run-other00001" });
      });
      expect(await lib.answerFixCapDecision(run.id)).toMatchObject({ ok: false });
      await expect(lib.startOrQueueRun({ task: "main", resumeRunId: run.id, source: "owner" })).rejects.toThrow("no coding run with that id");
      await lib.closeStaleDecisions();
      expect(entryOf(entry.id)).toMatchObject({ status: "closed", closedReason: "superseded" });
      expect(entryOf(asked.id)).toMatchObject({ status: "closed", closedReason: "superseded" });
    });

    it("an answer a restart cut off (no outcome, a day old) does not keep its run's other entries open for good", async () => {
      const { run, entry } = await cappedRun();
      const asked = store.openDecision(state.runQuestionDecision({ runId: run.id, projectId: null, text: "Which branch?" }))!;
      const file = path.join(root, "data", "coding-decisions.json");
      const list = JSON.parse(fs.readFileSync(file, "utf-8")) as Array<Record<string, unknown>>;
      const at = Date.now() - 25 * 60 * 60_000;
      Object.assign(list.find((e) => e.id === entry.id)!, { status: "closed", closedReason: "answered", closedAt: at, answer: { choiceId: "anotherRound", text: null, by: "owner", via: "app", name: null, at }, outcome: null });
      fs.writeFileSync(file, JSON.stringify(list));
      await editRuns((runs) => { Object.assign(runs.find((r) => r.id === run.id)!, { status: "failed", resumable: false, sessionId: null }); });
      await lib.closeStaleDecisions();
      expect(entryOf(asked.id)).toMatchObject({ status: "closed", closedReason: "superseded" });
    });

    it("1b: the slow check reaches every waiting pull request in turn, however many wait", async () => {
      const { run } = await cappedRun();
      const pr = { phase: "blocked", url: "https://github.com/o/r/pull/7", branch: "clawbox/x", base: "beta", checks: { total: 0, passed: 0, failed: 0, pending: 0 }, detail: null, startedAt: Date.now(), endedAt: Date.now(), reviewOk: true, foundBy: null };
      const ids = Array.from({ length: 12 }, (_, i) => `run-many${String(i).padStart(6, "0")}`);
      await editRuns((runs) => { const origin = runs.find((r) => r.id === run.id)!; ids.forEach((id, i) => runs.push({ ...origin, id, pr: { ...pr, number: 100 + i, url: `https://github.com/o/r/pull/${100 + i}` } })); });
      ids.forEach((id) => store.openDecision(state.fixRoundsOutDecision({ runId: id, projectId: null, rounds: 2, max: 2 })));
      github.readPullRequest.mockResolvedValue({ error: "not reachable" });
      const now = Date.now();
      const clock = vi.spyOn(Date, "now");
      try {
        for (let sweep = 0; sweep < 5; sweep++) { clock.mockReturnValue(now + sweep * 10 * 60_000 + sweep); await lib.checkDecisionPullRequests(); }
      } finally { clock.mockRestore(); }
      const asked = new Set(github.readPullRequest.mock.calls.map((c) => c[1]));
      expect(asked.size).toBe(12);
    });

    it("unknown stays open: an unreadable runs file says nothing about a run", async () => {
      const { entry } = await cappedRun();
      await lib._resetCodingAgentStateForTests();
      fs.writeFileSync(runsFile(), "{ not json");
      await lib.closeStaleDecisions();
      expect(entryOf(entry.id).status).toBe("open");
    });

    it("an answer being carried out is never closed under it: its run's other entries stay open while it runs", async () => {
      const { run, entry } = await cappedRun();
      const asked = store.openDecision(state.runQuestionDecision({ runId: run.id, projectId: null, text: "Which branch?" }))!;
      // The cap's entry is claimed (answered, no outcome yet) — its effect is on its way.
      const file = path.join(root, "data", "coding-decisions.json");
      const list = JSON.parse(fs.readFileSync(file, "utf-8")) as Array<Record<string, unknown>>;
      Object.assign(list.find((e) => e.id === entry.id)!, { status: "closed", closedReason: "answered", closedAt: Date.now(), answer: { choiceId: "anotherRound", text: null, by: "owner", via: "app", name: null, at: Date.now() }, outcome: null });
      fs.writeFileSync(file, JSON.stringify(list));
      await editRuns((runs) => { Object.assign(runs.find((r) => r.id === run.id)!, { status: "failed", resumable: false, sessionId: null }); });
      await lib.closeStaleDecisions();
      expect(entryOf(asked.id).status).toBe("open");
      expect(entryOf(entry.id)).toMatchObject({ status: "closed", closedReason: "answered" });
    });
  });
});

describe("a run's question to the assistant", () => {
  it("the assistant out of reach: opens question / runQuestion with the run's words, asked by the agent — never for a milestone, a team or a review-loop turn", async () => {
    await boot();
    const { reportToAssistant, _resetRunReportsForTests } = await import("@/lib/coding-run-report");
    const { TeamMessageError } = await import("@/lib/coding-team-messages");
    _resetRunReportsForTests();
    const runs: Record<string, { id: string; status: string; projectId: string | null; team?: unknown; reviewLoopOf?: string | null }> = {
      "run-ab12cd34": { id: "run-ab12cd34", status: "running", projectId: "shop" },
      "run-team0001": { id: "run-team0001", status: "running", projectId: null, team: { id: "team-abcd1234" } },
      "run-fixx0001": { id: "run-fixx0001", status: "running", projectId: null, reviewLoopOf: "run-ab12cd34" },
    };
    const deps = {
      getRun: (id: string) => runs[id] ?? null,
      note: () => {},
      deliver: vi.fn(async (): Promise<"origin"> => { throw new TeamMessageError("NO_SESSION", "no chat"); }),
      openDecision: store.openDecision,
    };

    await reportToAssistant({ runId: "run-ab12cd34", kind: "question", text: "Merge into beta or keep a draft?" }, deps);
    await expect(reportToAssistant({ runId: "run-ab12cd34", kind: "milestone", text: "Board matrix 7/7 passed." }, deps)).rejects.toMatchObject({ code: "NO_SESSION" });
    await expect(reportToAssistant({ runId: "run-fixx0001", kind: "blocker", text: "Stuck." }, deps)).rejects.toMatchObject({ code: "NO_SESSION" });
    await expect(reportToAssistant({ runId: "run-team0001", kind: "question", text: "x" }, deps)).rejects.toMatchObject({ code: "FORBIDDEN" });

    // The assistant is always tried first.
    expect(deps.deliver).toHaveBeenCalledTimes(3);
    const entries = open();
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({
      kind: "question",
      reason: "runQuestion",
      askedBy: "agent",
      freeText: true,
      runId: "run-ab12cd34",
      projectId: "shop",
      ask: "Merge into beta or keep a draft?",
      effect: "tellRun",
    });
    expect(entries[0].choices.map((c) => c.id)).toEqual(["reply", "leave"]);

    // A blocker is a question too.
    await reportToAssistant({ runId: "run-ab12cd34", kind: "blocker", text: "The tests need a database." }, deps);
    expect(open().map((e) => e.ask)).toContain("The tests need a database.");
  });
});
