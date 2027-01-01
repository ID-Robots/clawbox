/**
 * The review loop as the runner drives it: what one poll does to the record,
 * and what a round handed to the harness looks like.
 *
 * The decisions themselves are pinned in coding-review-state.test.ts, which is
 * pure. What that file cannot see is the bookkeeping around them — that the
 * pull request record leaves its pending phase when the loop ends (a loop that
 * did not would keep its run out of every history sweep and keep the desktop
 * polling for good), that a restart mid-round picks the loop back up, and that
 * a round is a follow-up run in the SAME session which does not branch and
 * does not open a second pull request.
 *
 * `@/lib/coding-review` is mocked at its `gh` callers only: the real ones spawn
 * `gh`, which is not the subject here and is not on the test runner.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fs from "fs";
import os from "os";
import path from "path";
import { saveEnv } from "@/tests/helpers/env";
import { isPrPending, POLL_INTERVAL_MS, runBranchName } from "@/lib/coding-pr-state";
import type { ReviewSnapshot } from "@/lib/coding-review-state";
import {
  MAX_FEEDBACK_CHECKS,
  MAX_FEEDBACK_LOG_CHARS,
  MAX_FEEDBACK_THREADS,
  MAX_THREAD_BODY_CHARS,
  buildReviewFeedback,
} from "@/lib/coding-review-state";
import { parseRunAcceptance } from "@/lib/coding-acceptance";
import { readFirstTurn } from "@/tests/helpers/fake-harness";

// The same ceiling the other coding-agent suites carry: the awaited reset in
// teardown can spend the settle drain's own budget plus the removal's retry
// backoff, which is most of vitest's 10 s DEFAULT hook budget.
vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });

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
  startRunBranch: vi.fn(),
  openPullRequest: vi.fn(),
  readPullRequest: vi.fn(),
  mergePullRequest: vi.fn(),
  markPullRequestReady: vi.fn(),
  // Defaults, restored by mockReset: auto-merge unread, so every test that is
  // not about it sees the loop exactly as it was before it existed.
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
vi.mock("@/lib/coding-agent-notify", () => ({ announceCodingAgent: vi.fn(async () => undefined), announceCodingRunToChat: vi.fn(async () => undefined) }));

type Lib = typeof import("@/lib/coding-agent");

const RUN_ID = "run-review0001";
const PR_NUMBER = 12;

const snap = (over: Partial<ReviewSnapshot> = {}): ReviewSnapshot => ({
  state: "OPEN",
  mergeable: "MERGEABLE",
  reviewDecision: null,
  checks: [{ name: "tests", state: "pass", url: null }],
  noChecks: false,
  threads: [],
  ...over,
});

describe("the review loop's watcher", () => {
  let lib: Lib;
  let base: string;
  let home: string;
  let root: string;
  let restore: () => void;

  /** A record as the previous server left it: a pull request open, the loop watching. */
  function record(over: { round?: number; maxRounds?: number; state?: string; roundStartedAt?: number } = {}) {
    const now = Date.now();
    return {
      id: RUN_ID,
      task: "build the thing",
      directory: home,
      projectId: null,
      source: "owner",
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
      pr: {
        phase: "review",
        number: PR_NUMBER,
        url: `https://github.com/o/r/pull/${PR_NUMBER}`,
        branch: runBranchName(RUN_ID),
        base: "beta",
        checks: { total: 0, passed: 0, failed: 0, pending: 0 },
        detail: null,
        startedAt: now - 60_000,
        endedAt: null,
        reviewOk: true,
      },
      review: {
        prNumber: PR_NUMBER,
        url: `https://github.com/o/r/pull/${PR_NUMBER}`,
        base: "beta",
        round: over.round ?? 0,
        maxRounds: over.maxRounds ?? 3,
        state: over.state ?? "polling",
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

  function writeRecord(over: Parameters<typeof record>[0] = {}): void {
    fs.writeFileSync(path.join(root, "data", "coding-agent-runs.json"), JSON.stringify([record(over)]));
  }

  async function boot(config: Record<string, unknown> = {}): Promise<void> {
    fs.writeFileSync(
      path.join(root, "data", "config.json"),
      JSON.stringify({ clawai_token: "t", coding_agent_enabled: true, coding_agent_auto_pr: true, ...config }),
    );
    vi.resetModules();
    lib = await import("@/lib/coding-agent");
  }

  beforeEach(() => {
    restore = saveEnv("HOME", "CLAWBOX_ROOT");
    base = fs.mkdtempSync(path.join(os.tmpdir(), "coding-review-loop-"));
    home = path.join(base, "home");
    root = path.join(home, "clawbox");
    fs.mkdirSync(path.join(root, "data"), { recursive: true });
    process.env.HOME = home;
    process.env.CLAWBOX_ROOT = root;
    review.pushBranch.mockResolvedValue({ ok: true });
    review.readFailedCheckLogs.mockResolvedValue([]);
    review.requestCodeRabbitReview.mockResolvedValue({ ok: true });
    github.mergePullRequest.mockResolvedValue({ ok: true });
    github.markPullRequestReady.mockResolvedValue({ ok: true });
  });

  afterEach(async () => {
    await lib._resetCodingAgentStateForTests();
    restore();
    fs.rmSync(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });

  it("ends CLEAN — not merged — when the owner has not switched merging on", async () => {
    review.readReviewSnapshot.mockResolvedValue(snap());
    await boot();
    writeRecord();

    lib.resumePullRequestWatches();
    await vi.waitFor(() => { expect(lib.getRun(RUN_ID)?.review?.state).toBe("clean"); });

    expect(github.mergePullRequest).not.toHaveBeenCalled();
    const run = lib.getRun(RUN_ID);
    expect(run?.review?.detail).toMatch(/Merge it when you are ready/);
    // The pull request record has to leave its pending phase with the loop, or
    // the run stays out of the history sweeps and every desktop keeps polling.
    expect(run?.pr?.phase).toBe("blocked");
    expect(isPrPending(run?.pr)).toBe(false);
    expect(run?.pr?.endedAt).not.toBeNull();
    // And on disk that way, so the boot sweep does not start it again.
    const onDisk = JSON.parse(fs.readFileSync(path.join(root, "data", "coding-agent-runs.json"), "utf-8"));
    expect(onDisk[0].review.state).toBe("clean");
    expect(onDisk[0].pr.phase).toBe("blocked");
  });

  it("merges a green pull request once the owner HAS switched merging on", async () => {
    review.readReviewSnapshot.mockResolvedValue(snap());
    await boot({ coding_agent_auto_merge: true });
    writeRecord();

    lib.resumePullRequestWatches();
    await vi.waitFor(() => { expect(lib.getRun(RUN_ID)?.review?.state).toBe("merged"); });

    expect(github.mergePullRequest).toHaveBeenCalledWith(home, PR_NUMBER);
    const run = lib.getRun(RUN_ID);
    expect(run?.pr?.phase).toBe("merged");
    expect(run?.progress.join("\n")).toMatch(/Merged into the base branch/);
  });

  it("reads GitHub under the OWNER's review-bot list, not a name in code (TASK-3448)", async () => {
    review.readReviewSnapshot.mockResolvedValue(snap());
    await boot({ coding_agent_review_bots: ["sourcery-ai", "Sourcery"] });
    writeRecord();

    lib.resumePullRequestWatches();
    await vi.waitFor(() => { expect(lib.getRun(RUN_ID)?.review?.state).toBe("clean"); });
    expect(review.readReviewSnapshot).toHaveBeenCalledWith(home, PR_NUMBER, ["sourcery-ai", "Sourcery"]);
  });

  it("records what the poll saw even while it goes on waiting", async () => {
    review.readReviewSnapshot.mockResolvedValue(snap({
      checks: [{ name: "tests", state: "pending", url: null }],
      reviewDecision: "REVIEW_REQUIRED",
      threads: [{ path: "a.ts", line: 1, author: "r", body: "look at this", url: null }],
    }));
    await boot();
    writeRecord();

    lib.resumePullRequestWatches();
    await vi.waitFor(() => { expect(lib.getRun(RUN_ID)?.review?.lastPolledAt).not.toBeNull(); });

    const loop = lib.getRun(RUN_ID)?.review;
    expect(loop?.state).toBe("polling");
    expect(loop?.checks).toEqual([{ name: "tests", state: "pending", url: null }]);
    expect(loop?.unresolvedThreads).toBe(1);
    expect(loop?.reviewDecision).toBe("REVIEW_REQUIRED");
    expect(isPrPending(lib.getRun(RUN_ID)?.pr)).toBe(true);
  });

  it("hands the pull request back at the cap, naming what is still wrong", async () => {
    review.readReviewSnapshot.mockResolvedValue(snap({ checks: [{ name: "build", state: "fail", url: null }] }));
    await boot();
    // Every round already spent: the next poll cannot start another.
    writeRecord({ round: 3, maxRounds: 3 });

    lib.resumePullRequestWatches();
    await vi.waitFor(() => { expect(lib.getRun(RUN_ID)?.review?.state).toBe("needs_owner"); });

    const run = lib.getRun(RUN_ID);
    expect(run?.review?.detail).toContain("3 review rounds did not clear it");
    expect(run?.review?.detail).toContain("1 failing check");
    expect(run?.pr?.phase).toBe("blocked");
  });

  it("puts the cap's count and reason on the change when the cap ends the loop (TASK-3448)", async () => {
    review.readReviewSnapshot.mockResolvedValue(snap({ checks: [{ name: "build", state: "fail", url: null }] }));
    await boot();
    writeRecord({ round: 2, maxRounds: 2 });

    lib.resumePullRequestWatches();
    await vi.waitFor(() => { expect(lib.getRun(RUN_ID)?.review?.state).toBe("needs_owner"); });

    const run = lib.getRun(RUN_ID);
    expect(run?.review?.detail).toBe(
      "2 review rounds did not clear it — still open: 1 failing check. Your call: one more round, accept it as it is, or stop.",
    );
    expect(run?.fixRounds?.stop).toMatchObject({ source: "review_loop", rounds: 2, max: 2, openPoint: "Still open: 1 failing check.", taskId: null });
    // Stopped cleanly: no round went out, nobody was asked for a review, the branch is the run's still.
    expect(lib.listRuns().some((r) => r.reviewLoopOf === RUN_ID)).toBe(false);
    expect(review.requestCodeRabbitReview).not.toHaveBeenCalled();
    expect(run?.pr?.phase).toBe("blocked");
    expect(run?.pr?.branch).toBe(runBranchName(RUN_ID));
  });

  it("counts a finish step's round against the same cap, so the loop stops a round earlier (TASK-3448)", async () => {
    review.readReviewSnapshot.mockResolvedValue(snap({ checks: [{ name: "build", state: "fail", url: null }] }));
    await boot();
    const rec = record({ round: 1, maxRounds: 2 }) as Record<string, unknown>;
    rec.fixRounds = { used: 2, max: 2, bySource: { finish_step: 1, review_loop: 1 }, stop: null };
    fs.writeFileSync(path.join(root, "data", "coding-agent-runs.json"), JSON.stringify([rec]));

    lib.resumePullRequestWatches();
    await vi.waitFor(() => { expect(lib.getRun(RUN_ID)?.review?.state).toBe("needs_owner"); });

    const run = lib.getRun(RUN_ID);
    expect(run?.review?.detail).toContain("2 fix rounds did not clear it");
    expect(run?.fixRounds).toMatchObject({ used: 2, max: 2, bySource: { finish_step: 1, review_loop: 1 }, stop: { source: "review_loop", rounds: 2 } });
    expect(lib.listRuns().some((r) => r.reviewLoopOf === RUN_ID)).toBe(false);
  });

  describe("the checker hook (recordFixRound)", () => {
    /** A completed run with no pull request: what a finish step would be checking. */
    function writePlainRun(over: Record<string, unknown> = {}): void {
      const rec = record() as Record<string, unknown>;
      rec.pr = null;
      rec.review = null;
      fs.writeFileSync(path.join(root, "data", "coding-agent-runs.json"), JSON.stringify([{ ...rec, ...over }]));
    }

    it("counts a failed finish step's rounds against the cap, then stops the change for the owner", async () => {
      await boot();
      writePlainRun();
      const finding = { source: "finish_step" as const, openPoint: "The build step failed: tsc exited 2.\nsrc/a.ts(3,1): error TS2322" };

      expect(await lib.recordFixRound(RUN_ID, finding)).toEqual({ action: "fix", round: 1, max: 2 });
      expect(await lib.recordFixRound(RUN_ID, finding)).toEqual({ action: "fix", round: 2, max: 2 });
      const stopped = await lib.recordFixRound(RUN_ID, finding);
      expect(stopped).toEqual({
        action: "stop",
        rounds: 2,
        max: 2,
        detail: "2 fix rounds did not clear it: the build step failed: tsc exited 2. Your call: one more round, accept it as it is, or stop.",
      });
      const run = lib.getRun(RUN_ID);
      expect(run?.fixRounds).toMatchObject({
        used: 2,
        max: 2,
        bySource: { finish_step: 2 },
        stop: { source: "finish_step", rounds: 2, max: 2, openPoint: "The build step failed: tsc exited 2." },
      });
      expect(run?.progress.join("\n")).toContain("Fix round 1 of 2 (finish step)");
      expect(run?.progress.join("\n")).toContain("Stopped at the fix-round cap (2 of 2): waiting for help");
      // Asked again, it stays stopped and counts nothing more.
      expect((await lib.recordFixRound(RUN_ID, { source: "checker", openPoint: "x" })).action).toBe("stop");
      expect(lib.getRun(RUN_ID)?.fixRounds?.used).toBe(2);
      // And it is on disk, so a restart reads the same stop.
      const onDisk = JSON.parse(fs.readFileSync(path.join(root, "data", "coding-agent-runs.json"), "utf-8"));
      expect(onDisk[0].fixRounds.stop.source).toBe("finish_step");
    });

    it("ends a review loop still watching the change when the cap stops it", async () => {
      await boot();
      const rec = record({ round: 1, maxRounds: 2 }) as Record<string, unknown>;
      rec.fixRounds = { used: 1, max: 2, bySource: { review_loop: 1 }, stop: null };
      fs.writeFileSync(path.join(root, "data", "coding-agent-runs.json"), JSON.stringify([rec]));

      expect(await lib.recordFixRound(RUN_ID, { source: "checker", openPoint: "Lint failed" })).toEqual({ action: "fix", round: 2, max: 2 });
      expect((await lib.recordFixRound(RUN_ID, { source: "checker", openPoint: "Lint failed" })).action).toBe("stop");
      const run = lib.getRun(RUN_ID);
      expect(run?.review?.state).toBe("needs_owner");
      expect(run?.review?.detail).toBe("2 fix rounds did not clear it: lint failed. Your call: one more round, accept it as it is, or stop.");
      expect(run?.pr?.phase).toBe("blocked");
    });

    it("counts a review round's own run on the run whose pull request it fixes", async () => {
      await boot();
      const origin = record() as Record<string, unknown>;
      origin.pr = null;
      origin.review = null;
      const fix = { ...origin, id: "run-review0002", reviewLoopOf: RUN_ID, reviewRound: 1 };
      fs.writeFileSync(path.join(root, "data", "coding-agent-runs.json"), JSON.stringify([origin, fix]));

      expect(await lib.recordFixRound("run-review0002", { source: "checker", openPoint: "x" })).toEqual({ action: "fix", round: 1, max: 2 });
      expect(lib.getRun(RUN_ID)?.fixRounds?.used).toBe(1);
      expect(lib.getRun("run-review0002")?.fixRounds ?? null).toBeNull();
    });

    it("takes a project's own cap over the owner's", async () => {
      await boot({ coding_agent_review_rounds: 4, coding_agent_review_rounds_by_project: { site: 1 } });
      writePlainRun({ projectId: "site" });
      expect(await lib.recordFixRound(RUN_ID, { source: "finish_step", openPoint: "x" })).toEqual({ action: "fix", round: 1, max: 1 });
      expect((await lib.recordFixRound(RUN_ID, { source: "finish_step", openPoint: "x" })).action).toBe("stop");
    });

    it("is off at 0: nothing is counted or stopped, and the caller does what it did before", async () => {
      await boot({ coding_agent_review_rounds: 0 });
      writePlainRun();
      expect(await lib.recordFixRound(RUN_ID, { source: "finish_step", openPoint: "x" })).toEqual({ action: "off" });
      expect(lib.getRun(RUN_ID)?.fixRounds ?? null).toBeNull();
    });

    it("refuses a run it does not know and a source it cannot word", async () => {
      await boot();
      writePlainRun();
      await expect(lib.recordFixRound("run-nope0000", { source: "checker", openPoint: "x" })).rejects.toMatchObject({ kind: "not_found" });
      await expect(lib.recordFixRound(RUN_ID, { source: "somewhere" as never, openPoint: "x" })).rejects.toMatchObject({ kind: "invalid" });
    });
  });

  it("refuses to merge when the automatic review pass did not finish cleanly", async () => {
    // `pr.reviewOk` is written when the pull request opens and is the loop's
    // only knowledge of the reviewer. Without reading it, a green suite merged
    // work the review had rejected — which is exactly what the checks-only
    // watcher has always refused (decideMerge).
    review.readReviewSnapshot.mockResolvedValue(snap());
    await boot({ coding_agent_auto_merge: true });
    const rec = record();
    rec.pr.reviewOk = false;
    fs.writeFileSync(path.join(root, "data", "coding-agent-runs.json"), JSON.stringify([rec]));

    lib.resumePullRequestWatches();
    await vi.waitFor(() => { expect(lib.getRun(RUN_ID)?.review?.state).toBe("needs_owner"); });

    expect(github.mergePullRequest).not.toHaveBeenCalled();
    expect(lib.getRun(RUN_ID)?.review?.detail).toContain("review pass");
  });

  it("refuses to merge into main however green it is, and says so", async () => {
    review.readReviewSnapshot.mockResolvedValue(snap());
    await boot({ coding_agent_auto_merge: true });
    const rec = record();
    rec.pr.base = "main";
    rec.review.base = "main";
    fs.writeFileSync(path.join(root, "data", "coding-agent-runs.json"), JSON.stringify([rec]));

    lib.resumePullRequestWatches();
    await vi.waitFor(() => { expect(lib.getRun(RUN_ID)?.review?.state).toBe("needs_owner"); });

    expect(github.mergePullRequest).not.toHaveBeenCalled();
    expect(lib.getRun(RUN_ID)?.review?.detail).toContain("main");
  });

  it("gives up at the ceiling when GitHub cannot be read, instead of polling for ever", async () => {
    review.readReviewSnapshot.mockResolvedValue({ error: "gh: To get started with GitHub CLI, please run: gh auth login" });
    await boot();
    // This round started just over the ceiling ago, so the very next poll is past it.
    writeRecord({ roundStartedAt: Date.now() - 61 * 60_000 });

    lib.resumePullRequestWatches();
    await vi.waitFor(() => { expect(lib.getRun(RUN_ID)?.review?.state).toBe("needs_owner"); });

    const run = lib.getRun(RUN_ID);
    // The owner hears what gh said, not only that it failed.
    expect(run?.review?.detail).toContain("gh auth login");
    expect(run?.pr?.phase).toBe("blocked");
  });

  it("does NOT spend a round the box could not start, and keeps looking", async () => {
    // "busy", "not_ready" and "disabled" are all about the box this minute
    // rather than about this pull request, so `startFixRun` answers "retry"
    // before the round is counted. Spending the owner's last round on a start
    // that never happened would be the wrong bill.
    review.readReviewSnapshot.mockResolvedValue(snap({ checks: [{ name: "build", state: "fail", url: null }] }));
    await boot({ coding_agent_enabled: false });
    writeRecord({ round: 1 });

    lib.resumePullRequestWatches();
    await vi.waitFor(() => { expect(lib.getRun(RUN_ID)?.review?.lastPolledAt).not.toBeNull(); });
    // No run was started, the round stands where it was, and the loop is still
    // watching rather than settled.
    expect(lib.listRuns().some((r) => r.reviewLoopOf === RUN_ID)).toBe(false);
    expect(lib.getRun(RUN_ID)?.review?.round).toBe(1);
    expect(lib.getRun(RUN_ID)?.review?.state).toBe("polling");
  });

  it("gives the pull request back once it has been unable to start a round for an hour", async () => {
    // The retry above is bounded by the same ceiling everything else here is,
    // or a box left switched off would poll this pull request for ever.
    review.readReviewSnapshot.mockResolvedValue(snap({ checks: [{ name: "build", state: "fail", url: null }] }));
    await boot({ coding_agent_enabled: false });
    writeRecord({ round: 1, roundStartedAt: Date.now() - 61 * 60_000 });

    lib.resumePullRequestWatches();
    await vi.waitFor(() => { expect(lib.getRun(RUN_ID)?.review?.state).toBe("needs_owner"); });
    const run = lib.getRun(RUN_ID);
    expect(run?.review?.round).toBe(1);
    expect(run?.review?.detail).toContain("could not start a review round in time");
    expect(run?.pr?.phase).toBe("blocked");
  });

  it("picks a round up after a restart killed the run that was working on it", async () => {
    // "working" cannot survive a restart: the round's process died with the
    // previous server, so nothing will ever settle it back into the loop.
    // Whatever it committed is on disk; polling again is what picks it up.
    review.readReviewSnapshot.mockResolvedValue(snap());
    await boot();
    writeRecord({ state: "working", round: 1 });

    lib.resumePullRequestWatches();
    await vi.waitFor(() => { expect(lib.getRun(RUN_ID)?.review?.state).toBe("clean"); });
    expect(review.readReviewSnapshot).toHaveBeenCalledWith(home, PR_NUMBER, ["coderabbitai", "coderabbit"]);
    // The round that died is not handed back: it was spent.
    expect(lib.getRun(RUN_ID)?.review?.round).toBe(1);
  });

  /** The loop's record with its last round's, whose output was passed over unread after a restart (settleLostRun). */
  function writeWithUnreadRound(state: string, autoMergeAt: number | null = null, fixStatus = "failed"): void {
    const FIX_ID = "run-review0002";
    const loop = record({ state, round: 1 });
    const origin = { ...loop, pr: { ...loop.pr, autoMergeAt }, review: { ...loop.review, fixRunId: FIX_ID } };
    const fix = { ...record(), id: FIX_ID, status: fixStatus, pr: null, review: undefined, reviewLoopOf: RUN_ID, reviewRound: 1, outputUnread: true };
    fs.writeFileSync(path.join(root, "data", "coding-agent-runs.json"), JSON.stringify([origin, fix]));
  }

  it.each([
    ["its output was passed over unread", true],
    ["its output was read", false],
  ])("ends the loop for the owner when a paused review round is stopped, and says to check GitHub's auto-merge only when %s", async (_case, unread) => {
    await boot({ coding_agent_auto_merge: true });
    const FIX_ID = "run-review0002";
    const loop = record({ state: "working", round: 1 });
    const origin = { ...loop, review: { ...loop.review, fixRunId: FIX_ID } };
    const fix = { ...record(), id: FIX_ID, status: "paused", pr: null, review: undefined, reviewLoopOf: RUN_ID, reviewRound: 1, ...(unread ? { outputUnread: true } : {}) };
    fs.writeFileSync(path.join(root, "data", "coding-agent-runs.json"), JSON.stringify([origin, fix]));

    lib.stopRun(FIX_ID);
    await vi.waitFor(() => { expect(lib.getRun(RUN_ID)?.review?.state).toBe("needs_owner"); });

    const detail = lib.getRun(RUN_ID)?.review?.detail ?? "";
    expect(detail).toMatch(/^The review round was stopped while it was paused, so the pull request is still open\./);
    if (unread) expect(detail).toMatch(/the rest of its output was not read.*auto-merge could not be read: an auto-merge left on would merge it by itself\. Check it on GitHub\.$/);
    else expect(detail).not.toMatch(/auto-merge/);
    expect(github.mergePullRequest).not.toHaveBeenCalled();
  });

  it.each([
    ["turned off", { ok: true }, /still open\.$/],
    ["not turned off", { ok: false, detail: "GitHub refused: not permitted." }, /could not turn GitHub's auto-merge off, so it may still merge by itself.*GitHub refused: not permitted\.$/],
  ])("turns GitHub's auto-merge off when a paused review round over unread output is stopped, and says so when it was %s (TASK-3912)", async (_case, off, said) => {
    github.readAutoMergeFacts.mockResolvedValue({ state: "OPEN", draft: false, base: "beta", labels: [], mergeState: "BLOCKED", enabled: true });
    github.disableAutoMerge.mockResolvedValue(off);
    await boot({ coding_agent_auto_merge: true });
    writeWithUnreadRound("working", Date.now() - 10 * 60_000, "paused");

    lib.stopRun("run-review0002");
    await vi.waitFor(() => { expect(lib.getRun(RUN_ID)?.review?.state).toBe("needs_owner"); });

    expect(github.disableAutoMerge).toHaveBeenCalledWith(home, PR_NUMBER);
    const detail = lib.getRun(RUN_ID)?.review?.detail ?? "";
    expect(detail).toMatch(/^The review round was stopped while it was paused, so the pull request is still open\. .*the rest of its output was not read/);
    expect(detail).toMatch(said);
    expect(github.mergePullRequest).not.toHaveBeenCalled();
  });

  it("keeps the loop pending on the record until GitHub answered that its auto-merge is off, so a restart in between takes it off again (TASK-3912)", async () => {
    let answer: (v: unknown) => void = () => {};
    github.readAutoMergeFacts.mockResolvedValue({ state: "OPEN", draft: false, base: "beta", labels: [], mergeState: "BLOCKED", enabled: true });
    github.disableAutoMerge.mockImplementation(() => new Promise((resolve) => { answer = resolve; }));
    await boot({ coding_agent_auto_merge: true });
    writeWithUnreadRound("working", Date.now() - 10 * 60_000);

    lib.resumePullRequestWatches();
    await vi.waitFor(() => { expect(github.disableAutoMerge).toHaveBeenCalled(); });
    // What the next boot would find: the state it takes up here again.
    const meanwhile = lib.getRun(RUN_ID)?.review?.state;
    const saved = JSON.parse(fs.readFileSync(path.join(root, "data", "coding-agent-runs.json"), "utf8")) as { id: string; review?: { state: string } }[];
    answer({ ok: true });
    await vi.waitFor(() => { expect(lib.getRun(RUN_ID)?.review?.state).toBe("needs_owner"); });

    expect(meanwhile).toBe("working");
    expect(saved.find((r) => r.id === RUN_ID)?.review?.state).toBe("working");
    expect(lib.getRun(RUN_ID)?.pr?.autoMergeAt ?? null).toBeNull();
    expect(github.mergePullRequest).not.toHaveBeenCalled();
  });

  it("does not poll on after a restart from a stopped round over unread output whose record the owner cleared before GitHub answered (TASK-3912)", async () => {
    review.readReviewSnapshot.mockResolvedValue(snap());
    let answer: (v: unknown) => void = () => {};
    github.readAutoMergeFacts.mockResolvedValue({ state: "OPEN", draft: false, base: "beta", labels: [], mergeState: "BLOCKED", enabled: true });
    github.disableAutoMerge.mockImplementationOnce(() => new Promise((resolve) => { answer = resolve; }));
    github.disableAutoMerge.mockResolvedValue({ ok: true });
    await boot({ coding_agent_auto_merge: true });
    writeWithUnreadRound("working", Date.now() - 10 * 60_000, "paused");
    lib.stopRun("run-review0002");
    await vi.waitFor(() => { expect(github.disableAutoMerge).toHaveBeenCalled(); });
    await vi.waitFor(() => { expect(lib.clearFinishedRuns()).toBe(1); });

    // The server dies here: the next one has only the file.
    const file = path.join(root, "data", "coding-agent-runs.json");
    const left = fs.readFileSync(file, "utf8");
    answer({ ok: true });
    await lib._resetCodingAgentStateForTests();
    fs.writeFileSync(file, left);
    // Forgotten again: the drain above read the file back in.
    await lib._resetCodingAgentStateForTests();
    await boot({ coding_agent_auto_merge: true });
    expect(lib.getRun("run-review0002")).toBeNull();
    expect(lib.getRun(RUN_ID)?.review?.state).toBe("working");
    lib.resumePullRequestWatches();
    await vi.waitFor(() => { expect(["needs_owner", "merged"]).toContain(lib.getRun(RUN_ID)?.review?.state); });

    expect(github.mergePullRequest).not.toHaveBeenCalled();
    expect(lib.getRun(RUN_ID)?.review?.state).toBe("needs_owner");
    expect(lib.getRun(RUN_ID)?.review?.detail).toMatch(/the rest of its output was not read/);
    expect(lib.getRun(RUN_ID)?.review?.outputUnread).toBeUndefined();
  });

  /** The record as its checker's settle left it: the checker's answer was not read after a restart, no pass was due. */
  function writeWithUnreadChecker(over: Record<string, unknown>, checkerUnread = true): void {
    const CHECKER_ID = "run-chkr0003";
    const loop = record({ roundStartedAt: Date.now() - 10 * 60_000 });
    const acceptance = { minFiles: 3, given: true, checks: [], results: [], state: "unchecked", note: null, rounds: 1, fixRounds: 0, checkerRunId: CHECKER_ID, ...(checkerUnread ? { checkerUnread: true } : {}), checkedAt: null, chain: null, checkout: null };
    const origin = { ...loop, acceptance, ...over, pr: { ...loop.pr, autoMergeAt: Date.now() - 5 * 60_000, ...(over.pr as object | undefined) } };
    // The loader takes the record's acceptance only whole: dropped, the test would show nothing.
    expect(parseRunAcceptance(acceptance)).not.toBeNull();
    const checker = { ...record(), id: CHECKER_ID, status: "failed", pr: null, review: undefined, acceptanceOf: RUN_ID, ...(checkerUnread ? { outputUnread: true } : {}) };
    fs.writeFileSync(path.join(root, "data", "coding-agent-runs.json"), JSON.stringify([origin, checker]));
  }

  it.each([
    ["", false],
    [", also once the owner cleared the checker from the history", true],
  ])("does not merge a run whose acceptance checker's answer was not read after a restart: green, it goes to the owner with the reason and GitHub's auto-merge goes off%s (TASK-3912)", async (_case, clears) => {
    review.readReviewSnapshot.mockResolvedValue(snap());
    github.readAutoMergeFacts.mockResolvedValue({ state: "OPEN", draft: false, base: "beta", labels: [], mergeState: "BLOCKED", enabled: true });
    await boot({ coding_agent_auto_merge: true });
    writeWithUnreadChecker({});
    if (clears) expect(lib.clearFinishedRuns()).toBe(1);

    lib.resumePullRequestWatches();
    await vi.waitFor(() => { expect(["needs_owner", "merged"]).toContain(lib.getRun(RUN_ID)?.review?.state); });

    expect(github.mergePullRequest).not.toHaveBeenCalled();
    expect(lib.getRun(RUN_ID)?.review?.state).toBe("needs_owner");
    expect(lib.getRun(RUN_ID)?.review?.detail).toMatch(/the rest of its output was not read/);
    expect(github.disableAutoMerge).toHaveBeenCalledWith(home, PR_NUMBER);
  });

  it("still merges a run whose acceptance checker gave no answer for another reason than a restart (TASK-3912)", async () => {
    review.readReviewSnapshot.mockResolvedValue(snap());
    await boot({ coding_agent_auto_merge: true });
    writeWithUnreadChecker({}, false);

    lib.resumePullRequestWatches();
    await vi.waitFor(() => { expect(lib.getRun(RUN_ID)?.review?.state).toBe("merged"); });
  });

  it("does not let the checks-only watcher merge a run whose acceptance checker's answer was not read after a restart (TASK-3912)", async () => {
    vi.useFakeTimers();
    try {
      github.readPullRequest.mockResolvedValue({ state: "OPEN", mergeable: "MERGEABLE", checks: { total: 1, passed: 1, failed: 0, pending: 0 }, noChecks: false });
      github.readAutoMergeFacts.mockResolvedValue({ state: "OPEN", draft: false, base: "beta", labels: [], mergeState: "BLOCKED", enabled: true });
      await boot({ coding_agent_review_rounds: 0 });
      writeWithUnreadChecker({ review: null, pr: { phase: "waiting", startedAt: Date.now() - 5 * 60_000 } });

      lib.resumePullRequestWatches();
      await vi.advanceTimersByTimeAsync(POLL_INTERVAL_MS);

      expect(github.mergePullRequest).not.toHaveBeenCalled();
      expect(github.disableAutoMerge).toHaveBeenCalledWith(home, PR_NUMBER);
      expect(lib.getRun(RUN_ID)?.pr?.phase).toBe("blocked");
      expect(lib.getRun(RUN_ID)?.pr?.detail).toMatch(/the rest of its output was not read/);
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not poll on after a restart from a round whose output was passed over unread: green and mergeable, the loop goes to the owner and the pull request stays open", async () => {
    review.readReviewSnapshot.mockResolvedValue(snap());
    await boot({ coding_agent_auto_merge: true });
    writeWithUnreadRound("working");

    lib.resumePullRequestWatches();
    await vi.waitFor(() => { expect(lib.getRun(RUN_ID)?.review?.state).toBe("needs_owner"); });

    expect(lib.getRun(RUN_ID)?.review?.detail).toMatch(/the rest of its output was not read/);
    expect(lib.getRun(RUN_ID)?.pr?.phase).toBe("blocked");
    expect(github.mergePullRequest).not.toHaveBeenCalled();
  });

  it("does not merge over a round whose output was passed over unread, though the loop is already polling: GitHub's auto-merge it armed goes off too", async () => {
    review.readReviewSnapshot.mockResolvedValue(snap());
    github.readAutoMergeFacts.mockResolvedValue({ state: "OPEN", draft: false, base: "beta", labels: [], mergeState: "BLOCKED", enabled: true });
    await boot({ coding_agent_auto_merge: true });
    writeWithUnreadRound("polling", Date.now() - 10 * 60_000);

    lib.resumePullRequestWatches();
    await vi.waitFor(() => { expect(lib.getRun(RUN_ID)?.review?.state).toBe("needs_owner"); });

    expect(lib.getRun(RUN_ID)?.review?.detail).toMatch(/the rest of its output was not read/);
    expect(lib.getRun(RUN_ID)?.pr?.phase).toBe("blocked");
    expect(github.mergePullRequest).not.toHaveBeenCalled();
    expect(github.disableAutoMerge).toHaveBeenCalledWith(home, PR_NUMBER);
    expect(lib.getRun(RUN_ID)?.pr?.autoMergeAt ?? null).toBeNull();
  });

  it("turns off a failed check's auto-merge the task armed when a round was passed over unread, as the loop does without the restart", async () => {
    review.readReviewSnapshot.mockResolvedValue(snap({ checks: [{ name: "build", state: "fail", url: null }] }));
    github.readAutoMergeFacts.mockResolvedValue({ state: "OPEN", draft: false, base: "beta", labels: [], mergeState: "BLOCKED", enabled: true });
    await boot({ coding_agent_auto_merge: true });
    writeWithUnreadRound("polling");

    lib.resumePullRequestWatches();
    await vi.waitFor(() => { expect(lib.getRun(RUN_ID)?.review?.state).toBe("needs_owner"); });

    expect(github.disableAutoMerge).toHaveBeenCalledWith(home, PR_NUMBER);
    expect(github.mergePullRequest).not.toHaveBeenCalled();
  });

  it("says so when GitHub's auto-merge would not go off over a round passed over unread: the owner is told it may still merge, never only that it stays open", async () => {
    review.readReviewSnapshot.mockResolvedValue(snap());
    github.readAutoMergeFacts.mockResolvedValue({ state: "OPEN", draft: false, base: "beta", labels: [], mergeState: "BLOCKED", enabled: true });
    github.disableAutoMerge.mockResolvedValue({ ok: false, detail: "GitHub refused: not permitted." });
    await boot({ coding_agent_auto_merge: true });
    writeWithUnreadRound("polling", Date.now() - 10 * 60_000);

    lib.resumePullRequestWatches();
    await vi.waitFor(() => { expect(lib.getRun(RUN_ID)?.review?.state).toBe("needs_owner"); });

    const detail = lib.getRun(RUN_ID)?.review?.detail;
    expect(detail).toMatch(/the rest of its output was not read/);
    expect(detail).toMatch(/could not turn GitHub's auto-merge off, so it may still merge by itself/);
    expect(detail).toMatch(/GitHub refused: not permitted\./);
    expect(github.mergePullRequest).not.toHaveBeenCalled();
  });

  it("turns GitHub's auto-merge it armed off when a restart finds a round passed over unread, before it goes to the owner", async () => {
    review.readReviewSnapshot.mockResolvedValue(snap());
    github.readAutoMergeFacts.mockResolvedValue({ state: "OPEN", draft: false, base: "beta", labels: [], mergeState: "BLOCKED", enabled: true });
    await boot({ coding_agent_auto_merge: true });
    writeWithUnreadRound("working", Date.now() - 10 * 60_000);

    lib.resumePullRequestWatches();
    await vi.waitFor(() => { expect(github.disableAutoMerge).toHaveBeenCalledWith(home, PR_NUMBER); });
    await vi.waitFor(() => { expect(lib.getRun(RUN_ID)?.pr?.autoMergeAt ?? null).toBeNull(); });

    const run = lib.getRun(RUN_ID);
    expect(run?.review?.state).toBe("needs_owner");
    expect(run?.review?.detail).toMatch(/the rest of its output was not read/);
    // Confirmed off, so nothing is said of it.
    expect(run?.review?.detail).not.toMatch(/auto-merge/);
    expect(review.readReviewSnapshot).not.toHaveBeenCalled();
    expect(github.mergePullRequest).not.toHaveBeenCalled();
  });

  it("readies its draft once the checks are green, and keeps watching for the review", async () => {
    // Readying is what starts CodeRabbit's one review, so it is neither a merge
    // nor an ending: the loop goes on polling, and the record says when.
    review.readReviewSnapshot.mockResolvedValue(snap({
      isDraft: true,
      headSha: "ea30e3b47b8ea9d4e7c12e59c7d5c91690d81ab8",
      checks: [{ name: "tests", state: "pass", url: null }, { name: "CodeRabbit", state: "pass", url: null }],
      codeRabbit: { present: true, reviewedEarlier: false },
    }));
    await boot({ coding_agent_auto_merge: true });
    writeRecord();

    lib.resumePullRequestWatches();
    await vi.waitFor(() => { expect(lib.getRun(RUN_ID)?.review?.readyAt).toEqual(expect.any(Number)); });

    expect(github.markPullRequestReady).toHaveBeenCalledWith(home, PR_NUMBER);
    expect(github.mergePullRequest).not.toHaveBeenCalled();
    const loop = lib.getRun(RUN_ID)?.review;
    expect(loop?.state).toBe("polling");
    // The round's clock restarts with the review it started.
    expect(loop?.roundStartedAt).toBe(loop?.readyAt);
    expect(loop?.round).toBe(0);
    expect(isPrPending(lib.getRun(RUN_ID)?.pr)).toBe(true);
  });

  it("asks CodeRabbit once about a head it gave no status, instead of merging into a required check", async () => {
    const head = "ea30e3b47b8ea9d4e7c12e59c7d5c91690d81ab8";
    review.readReviewSnapshot.mockResolvedValue(snap({
      headSha: head,
      checks: [{ name: "tests", state: "pass", url: null }],
      codeRabbit: { present: true, reviewedEarlier: true },
      // The login that reviewed it: the account the box asks (TASK-3448).
      reviewBotLogin: "coderabbitai",
    }));
    await boot({ coding_agent_auto_merge: true });
    // Past the grace: the status is not coming by itself.
    writeRecord({ round: 1, roundStartedAt: Date.now() - 5 * 60_000 });

    lib.resumePullRequestWatches();
    await vi.waitFor(() => { expect(lib.getRun(RUN_ID)?.review?.codeRabbitAskedFor).toBe(head); });

    expect(review.requestCodeRabbitReview).toHaveBeenCalledTimes(1);
    expect(review.requestCodeRabbitReview).toHaveBeenCalledWith(home, PR_NUMBER, ["coderabbitai", "coderabbit"], "coderabbitai");
    expect(github.mergePullRequest).not.toHaveBeenCalled();
    expect(lib.getRun(RUN_ID)?.review?.state).toBe("polling");
    expect(lib.getRun(RUN_ID)?.review?.round).toBe(1);
  });

  it("leaves a pull request the OLD checks-only watcher owns alone", async () => {
    // A box with the loop switched off keeps `pr.phase: "waiting"`, and that
    // watcher is a different one with a different ending.
    github.readPullRequest.mockResolvedValue({ error: "not in this test" });
    await boot({ coding_agent_review_rounds: 0 });
    const rec = record();
    rec.pr.phase = "waiting";
    (rec as { review?: unknown }).review = null;
    fs.writeFileSync(path.join(root, "data", "coding-agent-runs.json"), JSON.stringify([rec]));

    lib.resumePullRequestWatches();
    // The old watcher's first tick is a poll interval away and unref'd, so
    // nothing happens here at all — which is the point: the loop must not have
    // taken this pull request over.
    await new Promise((r) => setTimeout(r, 50));
    expect(review.readReviewSnapshot).not.toHaveBeenCalled();
    expect(lib.getRun(RUN_ID)?.pr?.phase).toBe("waiting");
    expect(lib.getRun(RUN_ID)?.review).toBeNull();
  });

  it("never lets the checks-only watcher merge a builder whose output was passed over unread, though no review pass was due: green, it goes to the owner and GitHub's auto-merge it armed goes off", async () => {
    vi.useFakeTimers();
    try {
      github.readPullRequest.mockResolvedValue({ state: "OPEN", mergeable: "MERGEABLE", checks: { total: 1, passed: 1, failed: 0, pending: 0 }, noChecks: false });
      github.readAutoMergeFacts.mockResolvedValue({ state: "OPEN", draft: false, base: "beta", labels: [], mergeState: "BLOCKED", enabled: true });
      await boot({ coding_agent_review_rounds: 0 });
      const rec = record();
      // The opening path's verdict: no pass was due, so the record reads reviewed.
      const pr = { ...rec.pr, phase: "waiting", startedAt: Date.now() - 5 * 60_000, reviewOk: true, autoMergeAt: Date.now() - 60_000 };
      fs.writeFileSync(path.join(root, "data", "coding-agent-runs.json"), JSON.stringify([{ ...rec, review: null, pr, outputUnread: true }]));

      lib.resumePullRequestWatches();
      await vi.advanceTimersByTimeAsync(POLL_INTERVAL_MS);

      expect(github.mergePullRequest).not.toHaveBeenCalled();
      expect(github.disableAutoMerge).toHaveBeenCalledWith(home, PR_NUMBER);
      const run = lib.getRun(RUN_ID);
      expect(run?.pr?.phase).toBe("blocked");
      expect(run?.pr?.detail).toMatch(/the rest of its output was not read/);
    } finally {
      vi.useRealTimers();
    }
  });

  it("has the checks-only watcher turn off a failed check's auto-merge the task armed for a builder whose output was passed over unread", async () => {
    vi.useFakeTimers();
    try {
      github.readPullRequest.mockResolvedValue({ state: "OPEN", mergeable: "MERGEABLE", checks: { total: 1, passed: 0, failed: 1, pending: 0 }, noChecks: false });
      github.readAutoMergeFacts.mockResolvedValue({ state: "OPEN", draft: false, base: "beta", labels: [], mergeState: "BLOCKED", enabled: true });
      await boot({ coding_agent_review_rounds: 0 });
      const rec = record();
      // No autoMergeAt: the task turned it on, not the box.
      const pr = { ...rec.pr, phase: "waiting", startedAt: Date.now() - 5 * 60_000, reviewOk: true };
      fs.writeFileSync(path.join(root, "data", "coding-agent-runs.json"), JSON.stringify([{ ...rec, review: null, pr, outputUnread: true }]));

      lib.resumePullRequestWatches();
      await vi.advanceTimersByTimeAsync(POLL_INTERVAL_MS);

      expect(github.disableAutoMerge).toHaveBeenCalledWith(home, PR_NUMBER);
      expect(github.mergePullRequest).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("tells the owner to check GitHub's auto-merge when the review loop gives up on a pull request it cannot read, its output read too (TASK-3912)", async () => {
    review.readReviewSnapshot.mockResolvedValue({ error: "gh: could not resolve host" });
    await boot();
    writeRecord({ roundStartedAt: Date.now() - 61 * 60_000 });

    lib.resumePullRequestWatches();
    await vi.waitFor(() => { expect(lib.getRun(RUN_ID)?.review?.state).toBe("needs_owner"); });

    expect(lib.getRun(RUN_ID)?.review?.detail).toBe("Gave up waiting: the pull request could not be read from GitHub. It may still be open. If GitHub's auto-merge is on for it, it may still merge by itself: check it on GitHub. gh: could not resolve host");
  });

  it("tells the owner to check GitHub's auto-merge when the checks-only watcher never read the pull request, its output read too (TASK-3912)", async () => {
    vi.useFakeTimers();
    try {
      github.readPullRequest.mockResolvedValue({ error: "gh: could not resolve host" });
      await boot({ coding_agent_review_rounds: 0 });
      const rec = record();
      const pr = { ...rec.pr, phase: "waiting", startedAt: Date.now() - 24 * 60 * 60_000 };
      fs.writeFileSync(path.join(root, "data", "coding-agent-runs.json"), JSON.stringify([{ ...rec, review: null, pr }]));

      lib.resumePullRequestWatches();
      await vi.advanceTimersByTimeAsync(POLL_INTERVAL_MS);

      expect(lib.getRun(RUN_ID)?.pr?.phase).toBe("blocked");
      expect(lib.getRun(RUN_ID)?.pr?.detail).toBe("Gave up waiting: the pull request could not be read from GitHub. It may still be open. If GitHub's auto-merge is on for it, it may still merge by itself: check it on GitHub. gh: could not resolve host");
    } finally {
      vi.useRealTimers();
    }
  });

  it("tells the owner to check GitHub's auto-merge when the review loop gives up on a pull request it cannot read and the run's output was passed over unread", async () => {
    review.readReviewSnapshot.mockResolvedValue({ error: "gh: could not resolve host" });
    await boot();
    fs.writeFileSync(path.join(root, "data", "coding-agent-runs.json"), JSON.stringify([{ ...record({ roundStartedAt: Date.now() - 61 * 60_000 }), outputUnread: true }]));

    lib.resumePullRequestWatches();
    await vi.waitFor(() => { expect(lib.getRun(RUN_ID)?.review?.state).toBe("needs_owner"); });

    const detail = lib.getRun(RUN_ID)?.review?.detail ?? "";
    expect(detail).toMatch(/could not be read from GitHub/);
    expect(detail).toMatch(/the rest of its output was not read/);
    expect(detail).toMatch(/auto-merge is on for it, it may still merge by itself: check it on GitHub/);
    expect(github.mergePullRequest).not.toHaveBeenCalled();
  });

  it("tells the owner to check GitHub's auto-merge when the checks-only watcher never read the pull request and its builder's output was passed over unread", async () => {
    vi.useFakeTimers();
    try {
      github.readPullRequest.mockResolvedValue({ error: "gh: could not resolve host" });
      await boot({ coding_agent_review_rounds: 0 });
      const rec = record();
      const pr = { ...rec.pr, phase: "waiting", startedAt: Date.now() - 24 * 60 * 60_000, reviewOk: true };
      fs.writeFileSync(path.join(root, "data", "coding-agent-runs.json"), JSON.stringify([{ ...rec, review: null, pr, outputUnread: true }]));

      lib.resumePullRequestWatches();
      await vi.advanceTimersByTimeAsync(POLL_INTERVAL_MS);

      const run = lib.getRun(RUN_ID);
      expect(run?.pr?.phase).toBe("blocked");
      expect(run?.pr?.detail).toMatch(/could not be read from GitHub/);
      expect(run?.pr?.detail).toMatch(/the rest of its output was not read/);
      expect(run?.pr?.detail).toMatch(/auto-merge is on for it, it may still merge by itself: check it on GitHub/);
      expect(github.mergePullRequest).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  // ── GitHub's auto-merge (reconcileAutoMerge) ────────────────────────────
  //
  // Measured: green pull requests sat open for ten to sixteen hours because
  // the last step waited for a poll, or for a watcher that had given up. The
  // loop now hands that step to GitHub while it would merge itself, and takes
  // it back where it would not.

  /** What REST says about the pull request, as readAutoMergeFacts answers it. */
  const facts = (over: Record<string, unknown> = {}) => ({
    state: "OPEN", draft: false, base: "beta", labels: [] as string[], mergeState: "BLOCKED", enabled: false, ...over,
  });
  /** A round that has watched past the grace a fresh head's checks get. */
  const pastGrace = () => ({ roundStartedAt: Date.now() - 5 * 60_000 });
  const suiteRunning = () => snap({
    checks: [{ name: "e2e-install", state: "pending", url: null }, { name: "CodeRabbit", state: "pass", url: null }],
  });
  const progressOf = () => lib.getRun(RUN_ID)?.progress.join("\n") ?? "";
  /** Let a poll that has already read GitHub finish what it does next. */
  const settle = () => new Promise((r) => setTimeout(r, 30));

  it("turns GitHub's auto-merge on while the suite runs, once the owner has switched merging on", async () => {
    review.readReviewSnapshot.mockResolvedValue(suiteRunning());
    github.readAutoMergeFacts.mockResolvedValue(facts());
    await boot({ coding_agent_auto_merge: true });
    writeRecord(pastGrace());

    lib.resumePullRequestWatches();
    await vi.waitFor(() => { expect(lib.getRun(RUN_ID)?.pr?.autoMergeAt).toEqual(expect.any(Number)); });

    expect(github.enableAutoMerge).toHaveBeenCalledWith(home, PR_NUMBER);
    expect(progressOf()).toContain(`Turned on GitHub's auto-merge for pull request #${PR_NUMBER}`);
    // A hand-off of the last step, not an ending: the loop goes on watching.
    expect(lib.getRun(RUN_ID)?.review?.state).toBe("polling");
    expect(github.mergePullRequest).not.toHaveBeenCalled();
    // On disk, so a watcher rebuilt after a restart knows the box turned it on.
    const onDisk = JSON.parse(fs.readFileSync(path.join(root, "data", "coding-agent-runs.json"), "utf-8"));
    expect(typeof onDisk[0].pr.autoMergeAt).toBe("number");
  });

  it("leaves auto-merge alone when the owner has NOT switched merging on", async () => {
    review.readReviewSnapshot.mockResolvedValue(suiteRunning());
    github.readAutoMergeFacts.mockResolvedValue(facts());
    await boot();
    writeRecord(pastGrace());

    lib.resumePullRequestWatches();
    await vi.waitFor(() => { expect(github.readAutoMergeFacts).toHaveBeenCalled(); });
    await settle();

    expect(github.enableAutoMerge).not.toHaveBeenCalled();
    expect(github.disableAutoMerge).not.toHaveBeenCalled();
  });

  it("waits out a fresh head's grace before turning it on — its reviewer's status may not be there yet", async () => {
    review.readReviewSnapshot.mockResolvedValue(suiteRunning());
    github.readAutoMergeFacts.mockResolvedValue(facts());
    await boot({ coding_agent_auto_merge: true });
    // The round started a minute ago: inside REVIEW_NO_CHECKS_GRACE_MS.
    writeRecord();

    lib.resumePullRequestWatches();
    await vi.waitFor(() => { expect(github.readAutoMergeFacts).toHaveBeenCalled(); });
    await settle();

    expect(github.enableAutoMerge).not.toHaveBeenCalled();
  });

  it("never turns it on while CodeRabbit is still reviewing: its findings land with its green status", async () => {
    review.readReviewSnapshot.mockResolvedValue(snap({
      checks: [{ name: "test", state: "pass", url: null }, { name: "CodeRabbit", state: "pending", url: null }],
    }));
    github.readAutoMergeFacts.mockResolvedValue(facts());
    await boot({ coding_agent_auto_merge: true });
    writeRecord(pastGrace());

    lib.resumePullRequestWatches();
    await vi.waitFor(() => { expect(github.readAutoMergeFacts).toHaveBeenCalled(); });
    await settle();

    expect(github.enableAutoMerge).not.toHaveBeenCalled();
  });

  it("never turns it on for a pull request into main", async () => {
    review.readReviewSnapshot.mockResolvedValue(suiteRunning());
    github.readAutoMergeFacts.mockResolvedValue(facts({ base: "main" }));
    await boot({ coding_agent_auto_merge: true });
    writeRecord(pastGrace());

    lib.resumePullRequestWatches();
    await vi.waitFor(() => { expect(github.readAutoMergeFacts).toHaveBeenCalled(); });
    await settle();

    expect(github.enableAutoMerge).not.toHaveBeenCalled();
  });

  it("turns it OFF over a hold label whoever turned it on, and never merges over the label", async () => {
    // Green: without the label this poll would merge.
    review.readReviewSnapshot.mockResolvedValue(snap({ labels: ["hold"] }));
    github.readAutoMergeFacts.mockResolvedValue(facts({ labels: ["hold"], enabled: true }));
    await boot({ coding_agent_auto_merge: true });
    writeRecord(pastGrace());

    lib.resumePullRequestWatches();
    await vi.waitFor(() => { expect(lib.getRun(RUN_ID)?.review?.state).toBe("needs_owner"); });

    expect(github.mergePullRequest).not.toHaveBeenCalled();
    expect(github.disableAutoMerge).toHaveBeenCalledWith(home, PR_NUMBER);
    expect(progressOf()).toContain("Turned off GitHub's auto-merge: the pull request carries a hold label");
    expect(lib.getRun(RUN_ID)?.review?.detail).toContain("hold label");
    expect(lib.getRun(RUN_ID)?.review?.detail).not.toContain("merges by itself");
  });

  it("says so when it could not turn auto-merge off over a hold label, instead of promising a merge", async () => {
    // The loop ends on this poll and never looks again, so a refusal here is
    // the owner's to act on: the held pull request can still merge by itself.
    review.readReviewSnapshot.mockResolvedValue(snap({ labels: ["hold"] }));
    github.readAutoMergeFacts.mockResolvedValue(facts({ labels: ["hold"], enabled: true }));
    github.disableAutoMerge.mockResolvedValue({ ok: false, detail: "HTTP 502: Bad Gateway" });
    await boot({ coding_agent_auto_merge: true });
    writeRecord(pastGrace());

    lib.resumePullRequestWatches();
    await vi.waitFor(() => { expect(lib.getRun(RUN_ID)?.review?.state).toBe("needs_owner"); });

    const detail = lib.getRun(RUN_ID)?.review?.detail ?? "";
    expect(detail).toContain("hold label");
    expect(detail).not.toContain("merges by itself the moment");
    expect(detail).toContain("could not turn GitHub's auto-merge off");
    expect(detail).toContain("HTTP 502");
    expect(github.mergePullRequest).not.toHaveBeenCalled();
  });

  it("pauses the auto-merge a run turned on while a review comment is unanswered", async () => {
    review.readReviewSnapshot.mockResolvedValue(snap({
      checks: [{ name: "e2e-install", state: "pending", url: null }],
      threads: [{ path: "a.ts", line: 1, author: "coderabbitai", body: "this leaks", url: null }],
    }));
    github.readAutoMergeFacts.mockResolvedValue(facts({ enabled: true }));
    await boot({ coding_agent_auto_merge: true });
    writeRecord(pastGrace());

    lib.resumePullRequestWatches();
    await vi.waitFor(() => {
      expect(progressOf()).toContain("Turned off GitHub's auto-merge: a review comment is unanswered; it goes back on once that is cleared");
    });
    expect(github.disableAutoMerge).toHaveBeenCalledWith(home, PR_NUMBER);
    expect(github.enableAutoMerge).not.toHaveBeenCalled();
  });

  it("takes back its OWN auto-merge when the owner switches merging off", async () => {
    review.readReviewSnapshot.mockResolvedValue(suiteRunning());
    github.readAutoMergeFacts.mockResolvedValue(facts({ enabled: true }));
    await boot();
    const rec = record(pastGrace());
    (rec.pr as Record<string, unknown>).autoMergeAt = Date.now() - 10 * 60_000;
    fs.writeFileSync(path.join(root, "data", "coding-agent-runs.json"), JSON.stringify([rec]));

    lib.resumePullRequestWatches();
    await vi.waitFor(() => { expect(lib.getRun(RUN_ID)?.pr?.autoMergeAt).toBeNull(); });

    expect(github.disableAutoMerge).toHaveBeenCalledWith(home, PR_NUMBER);
    expect(progressOf()).toContain("Turned off GitHub's auto-merge: merging by itself is switched off");
  });

  it("leaves a RUN's auto-merge on when merging is off — the task asked for it — and says it will merge", async () => {
    // Green except for a requirement GitHub still holds it for.
    review.readReviewSnapshot.mockResolvedValue(snap());
    github.readAutoMergeFacts.mockResolvedValue(facts({ enabled: true }));
    await boot();
    writeRecord(pastGrace());

    lib.resumePullRequestWatches();
    await vi.waitFor(() => { expect(lib.getRun(RUN_ID)?.review?.state).toBe("clean"); });

    expect(github.disableAutoMerge).not.toHaveBeenCalled();
    expect(lib.getRun(RUN_ID)?.review?.detail).toContain("GitHub's auto-merge is on for it, so it merges by itself");
  });

  it("leaves auto-merge on when the loop gives up waiting, so the pull request still merges by itself", async () => {
    review.readReviewSnapshot.mockResolvedValue(suiteRunning());
    github.readAutoMergeFacts.mockResolvedValue(facts({ enabled: true }));
    await boot({ coding_agent_auto_merge: true });
    const rec = record({ roundStartedAt: Date.now() - 61 * 60_000 });
    (rec.pr as Record<string, unknown>).autoMergeAt = Date.now() - 50 * 60_000;
    fs.writeFileSync(path.join(root, "data", "coding-agent-runs.json"), JSON.stringify([rec]));

    lib.resumePullRequestWatches();
    await vi.waitFor(() => { expect(lib.getRun(RUN_ID)?.review?.state).toBe("needs_owner"); });

    expect(github.disableAutoMerge).not.toHaveBeenCalled();
    const detail = lib.getRun(RUN_ID)?.review?.detail ?? "";
    expect(detail).toContain("Gave up waiting for GitHub");
    expect(detail).toContain("merges by itself the moment its required checks pass");
  });

  it("remembers GitHub's refusal instead of asking again on every poll", async () => {
    review.readReviewSnapshot.mockResolvedValue(suiteRunning());
    github.readAutoMergeFacts.mockResolvedValue(facts());
    github.enableAutoMerge.mockResolvedValue({ ok: false, detail: "Pull request Auto merge is not allowed for this repository" });
    await boot({ coding_agent_auto_merge: true });
    writeRecord(pastGrace());

    lib.resumePullRequestWatches();
    await vi.waitFor(() => { expect(lib.getRun(RUN_ID)?.pr?.autoMergeFailedAt).toEqual(expect.any(Number)); });

    expect(lib.getRun(RUN_ID)?.pr?.autoMergeAt ?? null).toBeNull();
    expect(progressOf()).not.toContain("Turned on GitHub's auto-merge");
  });

  it("counts a merge GitHub's auto-merge landed first as a merge, not a failure", async () => {
    review.readReviewSnapshot.mockResolvedValue(snap());
    github.mergePullRequest.mockResolvedValue({ ok: false, detail: "Pull request #12 was already merged" });
    github.readAutoMergeFacts.mockResolvedValue(facts({ state: "MERGED" }));
    await boot({ coding_agent_auto_merge: true });
    writeRecord();

    lib.resumePullRequestWatches();
    await vi.waitFor(() => { expect(lib.getRun(RUN_ID)?.review?.state).toBe("merged"); });
    expect(lib.getRun(RUN_ID)?.pr?.phase).toBe("merged");
  });
});

describe("a round handed to the harness", () => {
  let lib: Lib;
  let base: string;
  let home: string;
  let root: string;
  let binDir: string;
  let restore: () => void;

  const INIT = '{"type":"system","subtype":"init","session_id":"sess-abc-123","model":"deepseek-v4-flash","permissionMode":"acceptEdits"}';
  const ASSISTANT = JSON.stringify({
    type: "assistant",
    message: { content: [{ type: "tool_use", id: "t_edit", name: "Edit", input: { file_path: "index.html" } }] },
  });
  const TOOL_RESULTS = JSON.stringify({
    type: "user",
    message: { content: [{ type: "tool_result", tool_use_id: "t_edit", content: "ok" }] },
  });
  const RESULT = JSON.stringify({
    type: "result", subtype: "success", is_error: false, num_turns: 2, total_cost_usd: 0.01,
    result: "Fixed the failing check.", session_id: "sess-abc-123",
  });

  /** A stand-in for the wrapper that keeps the task it was handed, so the test
   *  can read what the loop actually said to the run. */
  function installFakeWrapper(): void {
    fs.writeFileSync(
      path.join(binDir, "claude-ds"),
      [
        "#!/usr/bin/env bash",
        readFirstTurn(path.join(base, "last-task.txt")),
        `printf '%s\\n' "$@" > "${path.join(base, "last-argv.txt")}"`,
        `echo '${INIT}'`, `echo '${ASSISTANT}'`, `echo '${TOOL_RESULTS}'`, `echo '${RESULT}'`, "exit 0",
      ].join("\n"),
      { mode: 0o755 },
    );
  }

  beforeEach(async () => {
    restore = saveEnv("HOME", "CLAWBOX_ROOT", "USER", "LOGNAME", "SESSION_SECRET", "CLAWBOX_MCP_TOKEN");
    base = fs.mkdtempSync(path.join(os.tmpdir(), "coding-review-round-"));
    home = path.join(base, "home");
    root = path.join(home, "clawbox");
    binDir = path.join(home, ".local", "bin");
    fs.mkdirSync(binDir, { recursive: true });
    fs.mkdirSync(path.join(root, "data"), { recursive: true });
    process.env.HOME = home;
    process.env.CLAWBOX_ROOT = root;
    fs.writeFileSync(path.join(binDir, "claude"), "#!/usr/bin/env bash\nexit 0\n", { mode: 0o755 });
    installFakeWrapper();
    fs.writeFileSync(
      path.join(root, "data", "config.json"),
      JSON.stringify({
        clawai_token: "claw_test_token",
        clawai_tier: "flash",
        coding_agent_enabled: true,
        coding_agent_generate_images: false,
        coding_agent_auto_pr: true,
        coding_agent_review_rounds: 3,
      }),
    );
    const project = path.join(root, "data", "code-projects", "site");
    fs.mkdirSync(project, { recursive: true });
    fs.writeFileSync(path.join(project, "project.json"), JSON.stringify({ projectId: "site", name: "site" }));
    fs.writeFileSync(path.join(project, "index.html"), "<html></html>");

    github.startRunBranch.mockImplementation(async ({ runId }: { runId: string }) => ({ ok: true, branch: runBranchName(runId), base: "beta" }));
    github.openPullRequest.mockResolvedValue({ ok: true, number: PR_NUMBER, url: `https://github.com/o/r/pull/${PR_NUMBER}` });
    github.mergePullRequest.mockResolvedValue({ ok: false, detail: "not in this test" });
    commitRunWork.mockResolvedValue({ committed: true, sha: "abc1234", initialized: false });
    newestCommitSince.mockResolvedValue(null);
    review.pushBranch.mockResolvedValue({ ok: true });
    review.readFailedCheckLogs.mockResolvedValue([
      { check: { name: "build", state: "fail", url: null }, log: "error TS2322: Type 'string' is not assignable" },
    ]);
    // One failing check, then green once the round has been through.
    review.readReviewSnapshot
      .mockResolvedValueOnce(snap({ checks: [{ name: "build", state: "fail", url: null }] }))
      .mockResolvedValue(snap());
    vi.resetModules();
    lib = await import("@/lib/coding-agent");
  });

  afterEach(async () => {
    await lib._resetCodingAgentStateForTests();
    restore();
    fs.rmSync(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });

  it("resumes the run's own session with the failing check's log, and does not branch again", async () => {
    const started = await lib.startRun({ task: "build the site", projectId: "site", source: "owner" });
    expect(started.pr?.phase).toBe("opening");
    const origin = await lib.waitForRun(started.id, 15_000);
    expect(origin?.status).toBe("completed");

    // The pull request opens at the settle, the loop's first poll finds the
    // failing check, a round goes out, and the poll after it is green. With
    // `gh` mocked that whole arc takes milliseconds, so the end state is what
    // is waited for and the record is read back afterwards.
    await vi.waitFor(() => { expect(lib.getRun(started.id)?.review?.state).toBe("clean"); }, { timeout: 20_000 });

    const fix = lib.listRuns().find((r) => r.reviewLoopOf === started.id);
    expect(fix).toBeTruthy();

    // A round is a follow-up turn, not a new piece of work: it stays on the
    // branch its pull request is already open from, and opens nothing.
    expect(github.startRunBranch).toHaveBeenCalledTimes(1);
    expect(fix?.pr).toBeNull();
    expect(github.openPullRequest).toHaveBeenCalledTimes(1);
    // And it gets no review pass of its own: the work it did was answering one.
    expect(lib.listRuns().some((r) => r.reviewOf === fix?.id)).toBe(false);

    // What the loop actually said to it.
    const task = fs.readFileSync(path.join(base, "last-task.txt"), "utf-8");
    expect(task).toContain(`#${PR_NUMBER}`);
    expect(task).toContain("review round 1 of 3");
    expect(task).toContain("### build");
    expect(task).toContain("error TS2322");
    expect(task).toContain("Do not open another pull request");

    // The round is on the origin's record, with the run that spent it.
    const origin2 = lib.getRun(started.id);
    expect(origin2?.review?.round).toBe(1);
    expect(origin2?.review?.fixRunId).toBe(fix?.id);
    // The DEFAULT path, recorded as such: the findings went back into the
    // session that wrote the code, which is what makes the round cheap and
    // what the fallback below exists to fall back FROM.
    expect(origin2?.review?.fixMode).toBe("resumed");
    expect(origin2?.review?.fixDetail).toContain(started.id);
    // And the round is on the fix run's own record, so its card can say which
    // one it is without the loop's counter.
    expect(fix?.reviewRound).toBe(1);
    expect(origin2?.progress.join("\n")).toMatch(/Review round 1 of 3 handed to the coding agent/);
    // And it is one fix round against the change's cap (TASK-3448).
    expect(origin2?.fixRounds).toMatchObject({ used: 1, max: 3, bySource: { review_loop: 1 }, stop: null });
    // The round's own commits are pushed on its way home — the run is told to
    // push and usually does, and an unpushed fix would have the loop re-read an
    // unchanged pull request until the rounds ran out.
    expect(review.pushBranch).toHaveBeenCalledWith(expect.any(String), runBranchName(started.id));
    expect(origin2?.pr?.phase).toBe("blocked");
  });

  it("holds a project with a cap of its own to it, and stops there with the count on the record (TASK-3448)", async () => {
    const configPath = path.join(root, "data", "config.json");
    const config = JSON.parse(fs.readFileSync(configPath, "utf-8")) as Record<string, unknown>;
    fs.writeFileSync(configPath, JSON.stringify({ ...config, coding_agent_review_rounds_by_project: { site: 1 } }));
    review.readReviewSnapshot.mockReset().mockResolvedValue(snap({ checks: [{ name: "build", state: "fail", url: null }] }));

    const started = await lib.startRun({ task: "build the site", projectId: "site", source: "owner" });
    await lib.waitForRun(started.id, 15_000);
    await vi.waitFor(() => { expect(lib.getRun(started.id)?.review?.state).toBe("needs_owner"); }, { timeout: 20_000 });

    const origin = lib.getRun(started.id);
    // The project's 1, not the owner's 3.
    expect(origin?.review?.maxRounds).toBe(1);
    expect(origin?.review?.round).toBe(1);
    expect(lib.listRuns().filter((r) => r.reviewLoopOf === started.id)).toHaveLength(1);
    expect(origin?.fixRounds).toMatchObject({ used: 1, max: 1, stop: { source: "review_loop", rounds: 1, max: 1 } });
    expect(origin?.review?.detail).toContain("1 review round did not clear it");
  });
});

/**
 * The round that arrives after the session is gone.
 *
 * A round routinely arrives twenty minutes or more after the run settled — the
 * install check alone takes that long — and by then a run that failed, was
 * stopped, or gave up has no session left to re-enter. Resuming is still the
 * DEFAULT and the right one: the run holds the code it wrote and why. This is
 * the fallback, and before it existed the start was refused outright, the loop
 * settled `needs_owner`, and the owner's round bought nothing.
 */
describe("a round whose run can no longer be resumed", () => {
  let lib: Lib;
  let base: string;
  let home: string;
  let root: string;
  let binDir: string;
  let restore: () => void;

  const INIT = '{"type":"system","subtype":"init","session_id":"sess-fresh-1","model":"deepseek-v4-flash","permissionMode":"acceptEdits"}';
  const ASSISTANT = JSON.stringify({
    type: "assistant",
    message: { content: [{ type: "tool_use", id: "t_edit", name: "Edit", input: { file_path: "index.html" } }] },
  });
  const TOOL_RESULTS = JSON.stringify({
    type: "user",
    message: { content: [{ type: "tool_result", tool_use_id: "t_edit", content: "ok" }] },
  });
  const RESULT = JSON.stringify({
    type: "result", subtype: "success", is_error: false, num_turns: 2, total_cost_usd: 0.01,
    result: "Read the branch and fixed the failing check.", session_id: "sess-fresh-1",
  });

  /** The origin as a run that FAILED leaves it: a session id on the record, and
   *  nothing behind it that can be re-entered. */
  function writeDeadRecord(): void {
    const now = Date.now();
    fs.writeFileSync(path.join(root, "data", "coding-agent-runs.json"), JSON.stringify([{
      id: RUN_ID,
      task: "build the thing",
      directory: home,
      projectId: null,
      source: "owner",
      status: "failed",
      resumable: false,
      // Inherited by the round, like the provider and the model: a round is a
      // continuation, not a new piece of work.
      effort: "low",
      startedAt: now - 1_800_000,
      completedAt: now - 1_500_000,
      sessionId: "sess-dead",
      summary: null,
      error: "the harness went away",
      numTurns: 3,
      filesTouched: ["index.html"],
      commandsRun: 0,
      permissionDenials: 0,
      progress: [],
      exitCode: 1,
      pr: {
        phase: "review",
        number: PR_NUMBER,
        url: `https://github.com/o/r/pull/${PR_NUMBER}`,
        branch: runBranchName(RUN_ID),
        base: "beta",
        checks: { total: 0, passed: 0, failed: 0, pending: 0 },
        detail: null,
        startedAt: now - 1_500_000,
        endedAt: null,
        reviewOk: true,
        foundBy: "adopted",
      },
      review: {
        prNumber: PR_NUMBER,
        url: `https://github.com/o/r/pull/${PR_NUMBER}`,
        base: "beta",
        round: 0,
        maxRounds: 3,
        state: "polling",
        checks: [],
        unresolvedThreads: 0,
        reviewDecision: null,
        lastPolledAt: null,
        roundStartedAt: now - 60_000,
        detail: null,
        fixRunId: null,
        fixMode: null,
        fixDetail: null,
      },
    }]));
  }

  beforeEach(async () => {
    restore = saveEnv("HOME", "CLAWBOX_ROOT", "USER", "LOGNAME", "SESSION_SECRET", "CLAWBOX_MCP_TOKEN");
    base = fs.mkdtempSync(path.join(os.tmpdir(), "coding-review-fresh-"));
    home = path.join(base, "home");
    root = path.join(home, "clawbox");
    binDir = path.join(home, ".local", "bin");
    fs.mkdirSync(binDir, { recursive: true });
    fs.mkdirSync(path.join(root, "data"), { recursive: true });
    process.env.HOME = home;
    process.env.CLAWBOX_ROOT = root;
    fs.writeFileSync(path.join(binDir, "claude"), "#!/usr/bin/env bash\nexit 0\n", { mode: 0o755 });
    fs.writeFileSync(
      path.join(binDir, "claude-ds"),
      [
        "#!/usr/bin/env bash",
        readFirstTurn(path.join(base, "last-task.txt")),
        `printf '%s\\n' "$@" > "${path.join(base, "last-argv.txt")}"`,
        `echo '${INIT}'`, `echo '${ASSISTANT}'`, `echo '${TOOL_RESULTS}'`, `echo '${RESULT}'`, "exit 0",
      ].join("\n"),
      { mode: 0o755 },
    );
    fs.writeFileSync(
      path.join(root, "data", "config.json"),
      JSON.stringify({
        clawai_token: "claw_test_token",
        clawai_tier: "flash",
        coding_agent_enabled: true,
        coding_agent_generate_images: false,
        coding_agent_auto_pr: true,
        coding_agent_review_rounds: 3,
        // The owner's CURRENT effort, which the round must not pick up over the
        // one the run it is fixing was working at.
        coding_agent_effort: "max",
      }),
    );
    review.pushBranch.mockResolvedValue({ ok: true });
    review.readFailedCheckLogs.mockResolvedValue([
      { check: { name: "build", state: "fail", url: null }, log: "error TS2322: Type 'string' is not assignable" },
    ]);
    review.readReviewSnapshot
      .mockResolvedValueOnce(snap({ checks: [{ name: "build", state: "fail", url: null }] }))
      .mockResolvedValue(snap());
    github.mergePullRequest.mockResolvedValue({ ok: false, detail: "not in this test" });
    writeDeadRecord();
    vi.resetModules();
    lib = await import("@/lib/coding-agent");
  });

  afterEach(async () => {
    await lib._resetCodingAgentStateForTests();
    restore();
    fs.rmSync(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });

  it("starts a FRESH run on the same branch, says why, and still spends one round", async () => {
    lib.resumePullRequestWatches();
    await vi.waitFor(() => { expect(lib.getRun(RUN_ID)?.review?.state).toBe("clean"); }, { timeout: 20_000 });

    const origin = lib.getRun(RUN_ID);
    // ONE round against the owner's budget, whichever path was taken.
    expect(origin?.review?.round).toBe(1);
    // Which path, and why — the thing anyone reads first about a round that
    // went badly, and the reason there is no owner setting for the choice.
    expect(origin?.review?.fixMode).toBe("fresh");
    expect(origin?.review?.fixDetail).toContain(RUN_ID);
    expect(origin?.review?.fixDetail).toContain("failed");

    const fix = lib.listRuns().find((r) => r.reviewLoopOf === RUN_ID);
    expect(fix).toBeTruthy();
    expect(origin?.review?.fixRunId).toBe(fix?.id);
    // Linked on BOTH records: the origin points at the round, the round names
    // the loop it belongs to and which round of it it is.
    expect(fix?.reviewRound).toBe(1);
    expect(fix?.progress.join("\n")).toMatch(new RegExp(`Review round 1 for ${RUN_ID}`));

    // The same chain: the same folder, so the same branch and the same project.
    expect(fix?.directory).toBe(origin?.directory);
    expect(fix?.projectId).toBe(origin?.projectId);
    // The same effort as the run it is fixing, NOT the owner's current one.
    expect(fix?.effort).toBe("low");
    // It opens nothing of its own, exactly as a resumed round does not.
    expect(fix?.pr).toBeNull();

    // The dead session was not re-entered: a resume replays what killed it.
    const argv = fs.readFileSync(path.join(base, "last-argv.txt"), "utf-8");
    expect(argv).not.toContain("sess-dead");
    expect(argv).not.toContain("--resume");

    // And it was told it is starting cold, with the findings it still has to fix.
    const task = fs.readFileSync(path.join(base, "last-task.txt"), "utf-8");
    expect(task).toMatch(/no memory of it/i);
    expect(task).toContain("git diff origin/beta...HEAD");
    expect(task).toContain(`#${PR_NUMBER}`);
    expect(task).toContain("review round 1 of 3");
    expect(task).toContain("### build");
    expect(task).toContain("error TS2322");

    // The round's commits are pushed on its way home, the same belt and braces
    // a resumed round gets.
    expect(review.pushBranch).toHaveBeenCalledWith(expect.any(String), runBranchName(RUN_ID));
  });

  it("says the round took a fresh run when a secret its session knew is gone, though that session was there to resume (TASK-4156)", async () => {
    const file = path.join(root, "data", "coding-agent-runs.json");
    const [record] = JSON.parse(fs.readFileSync(file, "utf-8"));
    fs.writeFileSync(file, JSON.stringify([{ ...record, taskMasked: null, status: "completed", error: null, secretNames: ["DEPLOY_TOKEN"], secretScopes: { DEPLOY_TOKEN: "@box" } }]));
    vi.resetModules();
    lib = await import("@/lib/coding-agent");
    lib.resumePullRequestWatches();
    await vi.waitFor(() => { expect(lib.getRun(RUN_ID)?.review?.state).toBe("clean"); }, { timeout: 20_000 });

    expect(fs.readFileSync(path.join(base, "last-argv.txt"), "utf-8")).not.toContain("--resume");
    expect(lib.getRun(RUN_ID)?.review).toMatchObject({ round: 1, fixMode: "fresh", fixDetail: expect.stringMatching(/^A secret run \S+ used has changed or is gone/) });
    const task = fs.readFileSync(path.join(base, "last-task.txt"), "utf-8");
    expect(task).toMatch(/You start in a new session.*What was asked there:.*build the thing/);
    // It is not told the pull request is its own, and it is told to read the branch first.
    expect(task).toContain(`The pull request #${PR_NUMBER}`);
    expect(task).toContain("git fetch origin");
    expect(task).toContain("git diff origin/beta...HEAD");
  });

  it("tells the round what it is when a secret its session knew is replaced right after it was read (TASK-4156)", async () => {
    const store = await import("@/lib/project-secrets");
    await store.setSecret({ name: "DEPLOY_TOKEN", value: "made-up-value-the-run-started-with-01234567", scope: "@box", inject: true });
    const file = path.join(root, "data", "coding-agent-runs.json");
    const [record] = JSON.parse(fs.readFileSync(file, "utf-8"));
    fs.writeFileSync(file, JSON.stringify([{ ...record, taskMasked: null, status: "completed", error: null, secretNames: ["DEPLOY_TOKEN"], secretScopes: { DEPLOY_TOKEN: "@box" }, secretsResolvedAt: Date.now() }]));
    let asked = 0;
    vi.resetModules();
    vi.doMock("@/lib/project-secrets", async () => {
      const real = await vi.importActual<typeof import("@/lib/project-secrets")>("@/lib/project-secrets");
      return { ...real, readRunSecretsBack: async (run: Parameters<typeof real.readRunSecretsBack>[0]) => {
        const back = await real.readRunSecretsBack(run);
        asked += 1;
        if (asked === 1) {
          await new Promise((resolve) => setTimeout(resolve, 5)); // saved later than the run resolved it
          await real.setSecret({ name: "DEPLOY_TOKEN", value: "made-up-value-put-in-its-place-since-76543210", scope: "@box", inject: true });
        }
        return back;
      } };
    });
    try {
      lib = await import("@/lib/coding-agent");
      lib.resumePullRequestWatches();
      await vi.waitFor(() => { expect(lib.getRun(RUN_ID)?.review?.state).toBe("clean"); }, { timeout: 20_000 });
    } finally {
      vi.doUnmock("@/lib/project-secrets");
    }

    expect(asked).toBeGreaterThan(0);
    const resumed = fs.readFileSync(path.join(base, "last-argv.txt"), "utf-8").includes("--resume");
    const task = fs.readFileSync(path.join(base, "last-task.txt"), "utf-8");
    expect(lib.getRun(RUN_ID)?.review?.fixMode).toBe(resumed ? "resumed" : "fresh");
    expect(lib.getRun(RUN_ID)?.review?.fixDetail).toMatch(resumed ? /^Resumed run/ : /^A secret run/);
    expect(task).toContain(`${resumed ? "Your" : "The"} pull request #${PR_NUMBER}`);
    expect(task.includes("git fetch origin")).toBe(!resumed);
    expect(task.includes("You start in a new session")).toBe(!resumed);
  });

  it("seeds the round from the ORIGIN when the previous round's record is gone", async () => {
    // `review.fixRunId` names a run the owner cleared out of the history. The
    // seed has to fall back to the origin, which is the record the loop is
    // standing in: `startRun` refuses a `resumeRunId` it cannot find with
    // `not_found`, and this function reads that as a failure of the LOOP —
    // so the pull request was handed back over a record that was merely gone.
    const stored = JSON.parse(fs.readFileSync(path.join(root, "data", "coding-agent-runs.json"), "utf-8"));
    stored[0].review.round = 1;
    stored[0].review.fixRunId = "run-vanished1";
    fs.writeFileSync(path.join(root, "data", "coding-agent-runs.json"), JSON.stringify(stored));
    vi.resetModules();
    lib = await import("@/lib/coding-agent");

    lib.resumePullRequestWatches();
    await vi.waitFor(() => { expect(lib.getRun(RUN_ID)?.review?.state).toBe("clean"); }, { timeout: 20_000 });

    const origin = lib.getRun(RUN_ID);
    // The round happened — it is round TWO, because one was already spent.
    expect(origin?.review?.round).toBe(2);
    expect(origin?.review?.fixMode).toBe("fresh");
    // Named after the ORIGIN, not after the record that is no longer there.
    expect(origin?.review?.fixDetail).toContain(RUN_ID);
    expect(origin?.review?.fixDetail).not.toContain("run-vanished1");
    const fix = lib.listRuns().find((r) => r.reviewLoopOf === RUN_ID);
    expect(fix?.reviewRound).toBe(2);
  });

  it("starts no round from a run whose output was passed over unread after a restart: the loop goes to the owner, the pull request still open", async () => {
    const stored = JSON.parse(fs.readFileSync(path.join(root, "data", "coding-agent-runs.json"), "utf-8"));
    stored[0].outputUnread = true;
    fs.writeFileSync(path.join(root, "data", "coding-agent-runs.json"), JSON.stringify(stored));
    vi.resetModules();
    lib = await import("@/lib/coding-agent");

    lib.resumePullRequestWatches();
    await vi.waitFor(() => { expect(lib.getRun(RUN_ID)?.review?.state).toBe("needs_owner"); }, { timeout: 20_000 });

    const origin = lib.getRun(RUN_ID);
    expect(origin?.review?.detail).toMatch(/the rest of its output was not read/);
    expect(origin?.review?.round).toBe(0);
    expect(origin?.pr?.phase).toBe("blocked");
    expect(lib.listRuns().some((r) => r.reviewLoopOf === RUN_ID)).toBe(false);
    expect(fs.existsSync(path.join(base, "last-task.txt"))).toBe(false);
  });

  it("says GitHub's auto-merge may still merge it when a round is due over unread output and the auto-merge would not go off: the owner is told, not only that the pull request stays open", async () => {
    const stored = JSON.parse(fs.readFileSync(path.join(root, "data", "coding-agent-runs.json"), "utf-8"));
    stored[0].outputUnread = true;
    stored[0].pr = { ...stored[0].pr, autoMergeAt: Date.now() - 10 * 60_000 };
    fs.writeFileSync(path.join(root, "data", "coding-agent-runs.json"), JSON.stringify(stored));
    github.readAutoMergeFacts.mockResolvedValue({ state: "OPEN", draft: false, base: "beta", labels: [], mergeState: "BLOCKED", enabled: true });
    github.disableAutoMerge.mockResolvedValue({ ok: false, detail: "GitHub refused: not permitted." });
    vi.resetModules();
    lib = await import("@/lib/coding-agent");

    lib.resumePullRequestWatches();
    await vi.waitFor(() => { expect(lib.getRun(RUN_ID)?.review?.state).toBe("needs_owner"); }, { timeout: 20_000 });

    const detail = lib.getRun(RUN_ID)?.review?.detail;
    expect(detail).toMatch(/the rest of its output was not read/);
    expect(detail).toMatch(/could not turn GitHub's auto-merge off, so it may still merge by itself/);
    expect(detail).toMatch(/GitHub refused: not permitted\./);
    expect(lib.listRuns().some((r) => r.reviewLoopOf === RUN_ID)).toBe(false);
  });

  it("does the round even when the run never opened a session at all", async () => {
    // The case that was not merely un-oriented but REFUSED: `startRun` throws
    // `invalid` for a resume target with no session id, `startFixRun` read that
    // as a failure of the loop rather than of the box, and the pull request was
    // handed back with the owner's rounds untouched and nothing done.
    const stored = JSON.parse(fs.readFileSync(path.join(root, "data", "coding-agent-runs.json"), "utf-8"));
    stored[0].sessionId = null;
    fs.writeFileSync(path.join(root, "data", "coding-agent-runs.json"), JSON.stringify(stored));
    vi.resetModules();
    lib = await import("@/lib/coding-agent");

    lib.resumePullRequestWatches();
    await vi.waitFor(() => { expect(lib.getRun(RUN_ID)?.review?.state).toBe("clean"); }, { timeout: 20_000 });

    const origin = lib.getRun(RUN_ID);
    expect(origin?.review?.round).toBe(1);
    expect(origin?.review?.fixMode).toBe("fresh");
    expect(origin?.review?.fixDetail).toMatch(/never opened a session/i);
    expect(lib.listRuns().some((r) => r.reviewLoopOf === RUN_ID)).toBe(true);
  });
});

/**
 * A round longer than anything an owner may type (TASK-901).
 *
 * The owner's 4 000-character limit was applied to every start, including the
 * rounds the box writes itself — and a round quotes GitHub. PR #926's four
 * CodeRabbit threads came to 17 385 characters; the round was refused with "The
 * task is too long: at most 4000 characters." and the pull request was handed
 * back unreviewed. Here the primary task is 6 000 characters, past the typed
 * limit as well, and the findings are the size GitHub actually sends.
 */
describe("a round longer than the owner's task limit", () => {
  let lib: Lib;
  let base: string;
  let home: string;
  let root: string;
  let restore: () => void;

  const PRIMARY_TASK = "Finish the pull request for TASK-899 and name every file it touches. ".repeat(100).slice(0, 6_000);

  const INIT = '{"type":"system","subtype":"init","session_id":"sess-long-1","model":"deepseek-v4-flash","permissionMode":"acceptEdits"}';
  const RESULT = JSON.stringify({
    type: "result", subtype: "success", is_error: false, num_turns: 2, total_cost_usd: 0.01,
    result: "Answered every review comment.", session_id: "sess-long-1",
  });

  /** Four review comments at the length the thread parser keeps of each. */
  const THREADS = [1, 2, 3, 4].map((n) => ({
    path: `src/lib/area-${n}.ts`,
    line: n * 10,
    author: "coderabbitai",
    body: `Finding ${n}:`.padEnd(MAX_THREAD_BODY_CHARS, " The guard here does not hold on an empty list."),
    url: null,
  }));

  /** A run that COMPLETED with a 6 000-character task, its pull request open and watched. */
  function writeLongRecord(): void {
    const now = Date.now();
    fs.writeFileSync(path.join(root, "data", "coding-agent-runs.json"), JSON.stringify([{
      id: RUN_ID,
      task: PRIMARY_TASK,
      directory: home,
      projectId: null,
      source: "agent",
      status: "completed",
      effort: "low",
      startedAt: now - 1_800_000,
      completedAt: now - 1_500_000,
      sessionId: "sess-long",
      summary: null,
      error: null,
      numTurns: 3,
      filesTouched: ["index.html"],
      commandsRun: 0,
      permissionDenials: 0,
      progress: [],
      exitCode: 0,
      pr: {
        phase: "review",
        number: PR_NUMBER,
        url: `https://github.com/o/r/pull/${PR_NUMBER}`,
        branch: runBranchName(RUN_ID),
        base: "beta",
        checks: { total: 0, passed: 0, failed: 0, pending: 0 },
        detail: null,
        startedAt: now - 1_500_000,
        endedAt: null,
        reviewOk: true,
        foundBy: "opened",
      },
      review: {
        prNumber: PR_NUMBER,
        url: `https://github.com/o/r/pull/${PR_NUMBER}`,
        base: "beta",
        round: 0,
        maxRounds: 3,
        state: "polling",
        checks: [],
        unresolvedThreads: 0,
        reviewDecision: null,
        lastPolledAt: null,
        roundStartedAt: now - 60_000,
        detail: null,
        fixRunId: null,
        fixMode: null,
        fixDetail: null,
      },
    }]));
  }

  beforeEach(async () => {
    restore = saveEnv("HOME", "CLAWBOX_ROOT", "USER", "LOGNAME", "SESSION_SECRET", "CLAWBOX_MCP_TOKEN");
    base = fs.mkdtempSync(path.join(os.tmpdir(), "coding-review-long-"));
    home = path.join(base, "home");
    root = path.join(home, "clawbox");
    const binDir = path.join(home, ".local", "bin");
    fs.mkdirSync(binDir, { recursive: true });
    fs.mkdirSync(path.join(root, "data"), { recursive: true });
    process.env.HOME = home;
    process.env.CLAWBOX_ROOT = root;
    fs.writeFileSync(path.join(binDir, "claude"), "#!/usr/bin/env bash\nexit 0\n", { mode: 0o755 });
    fs.writeFileSync(
      path.join(binDir, "claude-ds"),
      [
        "#!/usr/bin/env bash",
        readFirstTurn(path.join(base, "last-task.txt")),
        `echo '${INIT}'`, `echo '${RESULT}'`, "exit 0",
      ].join("\n"),
      { mode: 0o755 },
    );
    fs.writeFileSync(
      path.join(root, "data", "config.json"),
      JSON.stringify({
        clawai_token: "claw_test_token",
        clawai_tier: "flash",
        coding_agent_enabled: true,
        coding_agent_generate_images: false,
        coding_agent_auto_pr: true,
        coding_agent_review_rounds: 3,
      }),
    );
    review.pushBranch.mockResolvedValue({ ok: true });
    review.readFailedCheckLogs.mockResolvedValue([
      {
        check: { name: "build", state: "fail", url: null },
        log: "error TS2322: Type 'string' is not assignable".padEnd(MAX_FEEDBACK_LOG_CHARS, "\n  at build (src/lib/area-1.ts:10:3)"),
      },
    ]);
    review.readReviewSnapshot
      .mockResolvedValueOnce(snap({
        checks: [{ name: "build", state: "fail", url: null }],
        reviewDecision: "CHANGES_REQUESTED",
        threads: THREADS,
      }))
      .mockResolvedValue(snap());
    github.mergePullRequest.mockResolvedValue({ ok: false, detail: "not in this test" });
    writeLongRecord();
    vi.resetModules();
    lib = await import("@/lib/coding-agent");
  });

  afterEach(async () => {
    await lib._resetCodingAgentStateForTests();
    restore();
    fs.rmSync(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });

  it("starts the round for a 6 000-character primary task, with every finding in it", async () => {
    expect(PRIMARY_TASK.length).toBe(6_000);
    expect(PRIMARY_TASK.length).toBeGreaterThan(lib.MAX_TASK_CHARS);

    lib.resumePullRequestWatches();
    await vi.waitFor(() => { expect(lib.getRun(RUN_ID)?.review?.state).toBe("clean"); }, { timeout: 20_000 });

    // The round was spent on a run that actually went out — not refused and
    // settled `needs_owner` with "The task is too long".
    const origin = lib.getRun(RUN_ID);
    expect(origin?.review?.round).toBe(1);
    expect(origin?.review?.fixMode).toBe("resumed");
    expect(origin?.review?.detail ?? "").not.toMatch(/too long/i);
    const fix = lib.listRuns().find((r) => r.reviewLoopOf === RUN_ID);
    expect(fix).toBeTruthy();
    expect(origin?.review?.fixRunId).toBe(fix?.id);
    expect(fix?.status).toBe("completed");
    expect(fix?.reviewRound).toBe(1);

    // Longer than the owner may type — the very thing that used to refuse it —
    // and whole: nothing the reviewer said was clipped away to make it fit.
    expect(fix?.task.length).toBeGreaterThan(lib.MAX_TASK_CHARS);
    const task = fs.readFileSync(path.join(base, "last-task.txt"), "utf-8");
    for (const thread of THREADS) expect(task).toContain(`### ${thread.path}:${thread.line} — @coderabbitai`);
    expect(task).toContain("### build");
    expect(task).toContain("error TS2322");
    expect(task).not.toContain("…(truncated)");
    // The round points at the pull request and resumes the session that holds
    // the primary task; it never carries that task again.
    expect(task).toContain(`#${PR_NUMBER}`);
    expect(task).not.toContain(PRIMARY_TASK.slice(0, 200));
  });

  it("keeps the longest round and review pass the box can write under its own ceiling", () => {
    // Every cap buildReviewFeedback has, overrun: more failing checks and
    // threads than it quotes, each at full length, on a conflicting branch.
    const worst = buildReviewFeedback({
      prNumber: 99_999,
      url: "https://github.com/o/r/pull/99999",
      branch: runBranchName(RUN_ID),
      base: "beta",
      round: 6,
      maxRounds: 6,
      failedChecks: Array.from({ length: MAX_FEEDBACK_CHECKS + 3 }, (_, i) => ({
        check: { name: `check-${i}`, state: "fail" as const, url: `https://github.com/o/r/actions/runs/${i}` },
        log: "e".repeat(MAX_FEEDBACK_LOG_CHARS * 2),
      })),
      threads: Array.from({ length: MAX_FEEDBACK_THREADS + 5 }, (_, i) => ({
        path: `src/${"deep/".repeat(40)}file-${i}.ts`,
        line: i + 1,
        author: "coderabbitai",
        body: "b".repeat(MAX_THREAD_BODY_CHARS),
        url: `https://github.com/o/r/pull/99999#discussion_r${i}`,
      })),
      conflicting: true,
      changesRequested: true,
      fresh: true,
    });
    expect(worst.length).toBeGreaterThan(lib.MAX_TASK_CHARS);
    expect(worst.length).toBeLessThanOrEqual(lib.MAX_BOX_TASK_CHARS);

    // The review pass names its interface files, so a long file list is the
    // way it grows.
    const pass = lib.reviewPassTask({
      filesTouched: Array.from({ length: 200 }, (_, i) => `src/components/${"nested/".repeat(20)}Screen${i}.tsx`),
    });
    expect(pass.length).toBeLessThanOrEqual(lib.MAX_BOX_TASK_CHARS);
  });
});
