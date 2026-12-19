/**
 * The `gh` calls behind GitHub's auto-merge and the box's own merge
 * (src/lib/coding-pr.ts), argv by argv.
 *
 * Pinned because every one of them is a way an implementation written from
 * memory of a newer gh fails on the box's 2.4.0: `autoMergeRequest` is not a
 * `gh pr view --json` field there (so the facts are read over REST), and a
 * merge method the repository refuses must not leave a green pull request
 * unmerged.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ChildResult } from "@/lib/child-run";

const runChild = vi.hoisted(() => vi.fn<(bin: string, args: string[], opts?: unknown) => Promise<ChildResult>>());
vi.mock("@/lib/child-run", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/child-run")>()),
  runChild,
}));

const result = (code: number, stdout = "", stderr = ""): ChildResult =>
  ({ code, stdout, stderr, signal: null, timedOut: false } as unknown as ChildResult);

type Lib = typeof import("@/lib/coding-pr");
let lib: Lib;

beforeEach(async () => {
  runChild.mockReset();
  vi.resetModules();
  lib = await import("@/lib/coding-pr");
});

describe("the box's own merge", () => {
  it("is a merge commit that deletes the branch", async () => {
    runChild.mockResolvedValueOnce(result(0));
    expect(await lib.mergePullRequest("/tmp/p", 12)).toEqual({ ok: true });
    expect(runChild.mock.calls[0][0]).toBe("gh");
    expect(runChild.mock.calls[0][1]).toEqual(["pr", "merge", "12", "--merge", "--delete-branch"]);
  });

  it("falls back to a squash when the repository refuses merge commits", async () => {
    runChild
      .mockResolvedValueOnce(result(1, "", "GraphQL: Merge commits are not allowed on this repository. (mergePullRequest)"))
      .mockResolvedValueOnce(result(0));
    expect(await lib.mergePullRequest("/tmp/p", 12)).toEqual({ ok: true });
    expect(runChild.mock.calls[1][1]).toEqual(["pr", "merge", "12", "--squash", "--delete-branch"]);
  });

  describe("bound to the head commit that was checked (TASK-3449)", () => {
    const sha = "0123456789abcdef0123456789abcdef01234567";
    const put = (method: string) => ["api", "-X", "PUT", "repos/{owner}/{repo}/pulls/12/merge", "-f", `merge_method=${method}`, "-f", `sha=${sha}`];
    const HEAD_READ = ["api", "repos/{owner}/{repo}/pulls/12", "--jq", "{ref: .head.ref, same: (.head.repo.full_name == .base.repo.full_name)}"];
    const SAME_REPO = JSON.stringify({ ref: "clawbox/run-k3x9q2ab", same: true });
    const TIP_READ = ["api", "repos/{owner}/{repo}/git/ref/heads/clawbox/run-k3x9q2ab", "--jq", ".object.sha"];

    it("merges over REST with the sha — never `gh pr merge --match-head-commit`, which the box's gh 2.4.0 lacks — and deletes the head branch", async () => {
      runChild.mockResolvedValueOnce(result(0, '{"merged":true}')).mockResolvedValueOnce(result(0, SAME_REPO)).mockResolvedValueOnce(result(0, `${sha}\n`)).mockResolvedValueOnce(result(0));
      expect(await lib.mergePullRequest("/tmp/p", 12, sha)).toEqual({ ok: true });
      expect(runChild.mock.calls.map((c) => c[1])).toEqual([
        put("merge"),
        HEAD_READ,
        TIP_READ,
        ["api", "-X", "DELETE", "repos/{owner}/{repo}/git/refs/heads/clawbox/run-k3x9q2ab"],
      ]);
      expect(runChild.mock.calls.flatMap((c) => c[1])).not.toContain("--match-head-commit");
    });

    it("a repository that refuses merge commits (405) is squashed once, bound to the same sha", async () => {
      runChild
        .mockResolvedValueOnce(result(1, "", "gh: Merge commits are not allowed on this repository. (HTTP 405)"))
        .mockResolvedValueOnce(result(0, '{"merged":true}'))
        .mockResolvedValueOnce(result(0, SAME_REPO))
        .mockResolvedValueOnce(result(0, sha))
        .mockResolvedValueOnce(result(0));
      expect(await lib.mergePullRequest("/tmp/p", 12, sha)).toEqual({ ok: true });
      expect(runChild.mock.calls[0][1]).toEqual(put("merge"));
      expect(runChild.mock.calls[1][1]).toEqual(put("squash"));
    });

    it("a head that moved since the check (409) is not merged, and says so", async () => {
      runChild.mockResolvedValueOnce(result(1, "", "gh: Head branch was modified. Review and try the merge again. (HTTP 409)"));
      expect(await lib.mergePullRequest("/tmp/p", 12, sha)).toEqual({ ok: false, detail: "Pull request #12 moved since it was checked, so it was not merged. Answer again." });
      expect(runChild).toHaveBeenCalledTimes(1);
    });

    it("a branch that could not be deleted — or a fork's, never touched — is still a merge", async () => {
      runChild.mockResolvedValueOnce(result(0, '{"merged":true}')).mockResolvedValueOnce(result(0, SAME_REPO)).mockResolvedValueOnce(result(0, sha)).mockResolvedValueOnce(result(1, "", "gh: Reference does not exist (HTTP 422)"));
      expect(await lib.mergePullRequest("/tmp/p", 12, sha)).toEqual({ ok: true });
      runChild.mockReset();
      runChild.mockResolvedValueOnce(result(0, '{"merged":true}')).mockResolvedValueOnce(result(0, JSON.stringify({ ref: "main", same: false })));
      expect(await lib.mergePullRequest("/tmp/p", 12, sha)).toEqual({ ok: true });
      expect(runChild).toHaveBeenCalledTimes(2);
    });

    it("a branch pushed to after the merge is left in place: only a tip that is the merged commit is deleted", async () => {
      runChild.mockResolvedValueOnce(result(0, '{"merged":true}')).mockResolvedValueOnce(result(0, SAME_REPO)).mockResolvedValueOnce(result(0, "fedcba9876543210fedcba9876543210fedcba98"));
      expect(await lib.mergePullRequest("/tmp/p", 12, sha)).toEqual({ ok: true });
      expect(runChild.mock.calls.map((c) => c[1])).toEqual([put("merge"), HEAD_READ, TIP_READ]);
    });

    it("anything that is not a commit id is refused, never merged unbound or handed to gh", async () => {
      expect((await lib.mergePullRequest("/tmp/p", 12, "--admin")).ok).toBe(false);
      expect(runChild).not.toHaveBeenCalled();
    });
  });

  it("does not retry another method over a refusal that is about something else", async () => {
    runChild.mockResolvedValueOnce(result(1, "", "GraphQL: Pull request is not mergeable (mergePullRequest)"));
    const answer = await lib.mergePullRequest("/tmp/p", 12);
    expect(answer.ok).toBe(false);
    expect(runChild).toHaveBeenCalledTimes(1);
  });
});

describe("the checks with the commit they were read on (TASK-3449)", () => {
  const oid = "0123456789abcdef0123456789abcdef01234567";
  const answer = (commit: unknown) => JSON.stringify({ data: { repository: { pullRequest: {
    state: "OPEN", mergeable: "MERGEABLE", isDraft: false, baseRefName: "beta", labels: { nodes: [{ name: "area: ui" }] },
    commits: { nodes: [{ commit }] },
  } } } });

  it("asks ONE GraphQL query for the last commit's oid beside its rollup — the box's gh 2.4.0 has no head field for `pr view --json`", async () => {
    runChild.mockResolvedValueOnce(result(0, answer({ oid, statusCheckRollup: { contexts: { nodes: [
      { __typename: "CheckRun", name: "test", status: "COMPLETED", conclusion: "SUCCESS" },
      { __typename: "StatusContext", context: "ci/legacy", state: "PENDING" },
    ] } } })));
    expect(await lib.readPullRequestAtHead("/tmp/p", 7)).toEqual({
      state: "OPEN", mergeable: "MERGEABLE", isDraft: false, base: "beta", labels: ["area: ui"],
      checks: { total: 2, passed: 1, failed: 0, pending: 1 }, noChecks: false, headSha: oid,
    });
    const args = runChild.mock.calls[0][1];
    expect(args.slice(0, 3)).toEqual(["api", "graphql", "-f"]);
    expect(args[3]).toMatch(/commits\(last:1\)\{nodes\{commit\{oid,statusCheckRollup/);
    expect(args.slice(4)).toEqual(["-F", "owner={owner}", "-F", "repo={repo}", "-F", "number=7"]);
    expect(args.join(" ")).not.toContain("headRefOid");
  });

  it("no rollup is no checks at all, as `pr view` says it; an unreadable answer is an error", async () => {
    runChild.mockResolvedValueOnce(result(0, answer({ oid, statusCheckRollup: null })));
    expect(await lib.readPullRequestAtHead("/tmp/p", 7)).toMatchObject({ noChecks: true, checks: { total: 0 }, headSha: oid });
    runChild.mockResolvedValueOnce(result(0, "not json"));
    expect("error" in (await lib.readPullRequestAtHead("/tmp/p", 7))).toBe(true);
  });
});

describe("turning GitHub's auto-merge on and off", () => {
  it("is `gh pr merge <n> --auto --merge`, and nothing that deletes a branch now", async () => {
    runChild.mockResolvedValueOnce(result(0));
    expect(await lib.enableAutoMerge("/tmp/p", 7)).toEqual({ ok: true });
    expect(runChild.mock.calls[0][1]).toEqual(["pr", "merge", "7", "--auto", "--merge"]);
  });

  it("asks for a squash instead where merge commits are refused", async () => {
    runChild
      .mockResolvedValueOnce(result(1, "", "Merge method merge commits are not allowed for this repository"))
      .mockResolvedValueOnce(result(0));
    expect(await lib.enableAutoMerge("/tmp/p", 7)).toEqual({ ok: true });
    expect(runChild.mock.calls[1][1]).toEqual(["pr", "merge", "7", "--auto", "--squash"]);
  });

  it("reports GitHub's own words when it refuses", async () => {
    runChild.mockResolvedValueOnce(result(1, "", "GraphQL: Pull request Auto merge is not allowed for this repository (enablePullRequestAutoMerge)"));
    const answer = await lib.enableAutoMerge("/tmp/p", 7);
    expect(answer.ok).toBe(false);
    expect((answer as { detail: string }).detail).toContain("Auto merge is not allowed");
    expect(runChild).toHaveBeenCalledTimes(1);
  });

  it("is `--disable-auto` to turn it off", async () => {
    runChild.mockResolvedValueOnce(result(0));
    expect(await lib.disableAutoMerge("/tmp/p", 7)).toEqual({ ok: true });
    expect(runChild.mock.calls[0][1]).toEqual(["pr", "merge", "7", "--disable-auto"]);
  });
});

describe("what GitHub says about the merge", () => {
  it("is read over REST, trimmed by jq, and folded into the facts", async () => {
    runChild.mockResolvedValueOnce(result(0, JSON.stringify({
      state: "open", merged: false, draft: false, base: "beta",
      labels: ["area: ui", "hold-for-4.1"], mergeable_state: "blocked", auto_merge: true,
    })));
    expect(await lib.readAutoMergeFacts("/tmp/p", 996)).toEqual({
      state: "OPEN", draft: false, base: "beta", labels: ["area: ui", "hold-for-4.1"], mergeState: "BLOCKED", enabled: true,
    });
    const [bin, args] = runChild.mock.calls[0];
    expect(bin).toBe("gh");
    expect(args.slice(0, 2)).toEqual(["api", "repos/{owner}/{repo}/pulls/996"]);
    expect(args[2]).toBe("--jq");
  });

  it("carries the head commit when GitHub names one, and nothing that is not a commit id (TASK-3449)", async () => {
    const sha = "0123456789abcdef0123456789abcdef01234567";
    runChild.mockResolvedValueOnce(result(0, JSON.stringify({ state: "open", merged: false, base: "beta", head: sha, mergeable_state: "clean", auto_merge: false })));
    expect(await lib.readAutoMergeFacts("/tmp/p", 5)).toMatchObject({ base: "beta", headSha: sha });
    expect(runChild.mock.calls[0][1][3]).toContain("head: .head.sha");
    runChild.mockResolvedValueOnce(result(0, JSON.stringify({ state: "open", merged: false, head: "$(reboot)", auto_merge: false })));
    expect(await lib.readAutoMergeFacts("/tmp/p", 5)).not.toHaveProperty("headSha");
  });

  it("calls a merged pull request MERGED, and an unanswered state UNKNOWN", async () => {
    runChild.mockResolvedValueOnce(result(0, JSON.stringify({ state: "closed", merged: true, mergeable_state: null, auto_merge: false })));
    expect(await lib.readAutoMergeFacts("/tmp/p", 1)).toMatchObject({ state: "MERGED", mergeState: "UNKNOWN", enabled: false, base: null, labels: [] });
  });

  it("answers an error, never a guess, when gh fails or says something unreadable", async () => {
    runChild.mockResolvedValueOnce(result(1, "", "HTTP 404"));
    expect("error" in (await lib.readAutoMergeFacts("/tmp/p", 1))).toBe(true);
    runChild.mockResolvedValueOnce(result(0, "not json"));
    expect("error" in (await lib.readAutoMergeFacts("/tmp/p", 1))).toBe(true);
  });

  it("asks the checks read for the labels too, a field the box's gh has", async () => {
    runChild.mockResolvedValueOnce(result(0, JSON.stringify({
      state: "OPEN", mergeable: "MERGEABLE", statusCheckRollup: null, labels: [{ name: "hold" }],
    })));
    const snapshot = await lib.readPullRequest("/tmp/p", 3);
    expect(snapshot).toMatchObject({ labels: ["hold"] });
    expect(runChild.mock.calls[0][1]).toEqual(["pr", "view", "3", "--json", "state,mergeable,statusCheckRollup,isDraft,labels,baseRefName"]);
  });
});
