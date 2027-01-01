/**
 * The pull requests of all projects (TASK-4158): GET /setup-api/coding-agent/prs
 * and the history src/lib/coding-pr-list.ts keeps. The projects, their git and
 * the data folder are real, in a temp root; `gh` alone is played.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { execFileSync } from "child_process";
import fs from "fs";
import path from "path";
import type { ChildResult } from "@/lib/child-run";
import { installSessionFixture, type SessionFixture } from "@/tests/helpers/session";
import { saveEnv } from "@/tests/helpers/env";

// The projects are made with a real git.
vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });

const gh = vi.hoisted(() => vi.fn<(args: string[], timeoutMs: number) => Partial<ChildResult> | Promise<Partial<ChildResult>>>());
vi.mock("@/lib/child-run", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/lib/child-run")>();
  return {
    ...real,
    runChild: async (bin: string, args: string[], opts: Parameters<typeof real.runChild>[2]): Promise<ChildResult> =>
      bin !== "gh" ? real.runChild(bin, args, opts)
        : { code: 0, stdout: "", stderr: "", signal: null, timedOut: false, startFailed: false, startError: null, ...await gh(args, opts.timeoutMs) },
  };
});

const HOUR = 3600_000, DAY = 24 * HOUR;
const ago = (ms: number) => new Date(Date.now() - ms).toISOString();
const sha = (n: number) => String(n).padStart(40, "a");
type Json = Record<string, unknown>;
const checks = (state: string | null) => ({ nodes: [{ commit: { statusCheckRollup: state && { state } } }] });
const pr = (number: number, more: Json = {}): Json => ({
  number, title: `Secret plan ${number}`, state: "OPEN", isDraft: false, reviewDecision: null, createdAt: ago(3 * DAY), updatedAt: ago(number * HOUR), mergedAt: null, closedAt: null,
  headRefName: `feat/${number}`, baseRefName: "main", headRefOid: sha(number), head: checks("SUCCESS"), changedFiles: 3, additions: 20, deletions: 5, commits: { nodes: [{ commit: { oid: sha(number) } }] }, ...more,
});
const merged = (number: number, before: number, more: Json = {}) => pr(number, { state: "MERGED", mergedAt: ago(before), closedAt: ago(before), updatedAt: ago(before), ...more });

/** What GitHub holds, by repository; a string is `gh`'s own complaint about it. */
let github: Record<string, Json[] | string>;
/** Every question put to it: the repository, and whether it was about single numbers. */
let asked: { repo: string; byNumber: boolean }[];

const varOf = (args: string[], name: string) => args.find((a) => a.startsWith(`${name}=`))?.slice(name.length + 1);
function answer(args: string[]): Partial<ChildResult> {
  if (args[0] === "auth") return { stderr: "✓ Logged in to github.com as example" };
  const query = varOf(args, "query")!, repo = `${varOf(args, "owner")}/${varOf(args, "repo")}`, byNumber = query.includes("pullRequest(");
  asked.push({ repo, byNumber });
  const held = github[repo];
  if (held === undefined) return { code: 1, stderr: "gh: Could not resolve to a Repository with the name" };
  if (typeof held === "string") return { code: 1, stderr: held };
  if (byNumber) {
    const numbers = [...query.matchAll(/pullRequest\(number:(\d+)\)/g)].map((m) => Number(m[1]));
    // As `gh` does: one that is gone fails the call, with the others in its answer.
    const gone = numbers.some((n) => !held.some((p) => p.number === n));
    return { ...(gone ? { code: 1, stderr: "gh: Could not resolve to a PullRequest with the number of 1." } : {}), stdout: JSON.stringify({ data: { repository: Object.fromEntries(numbers.map((n) => [`p${n}`, held.find((p) => p.number === n) ?? null])) } }) };
  }
  // As the list is answered: no checks on an ended one, and no changed lines.
  const plain = ({ changedFiles: _f, additions: _a, deletions: _d, commits: _c, ...p }: Json) => p;
  const ended = held.filter((p) => p.state !== "OPEN").map((p) => { const { head: _h, ...rest } = plain(p); return rest; });
  const side = (all: Json[], after: string | undefined) => {
    const from = Number(after ?? 0), latest = [...all].sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)));
    return { nodes: latest.slice(from, from + 50), pageInfo: { hasNextPage: from + 50 < all.length, endCursor: String(from + 50) } };
  };
  return { stdout: JSON.stringify({ data: { repository: {
    nameWithOwner: repo,
    ...(varOf(args, "wantOpen") === "true" ? { open: side(held.filter((p) => p.state === "OPEN").map(plain), varOf(args, "open")) } : {}),
    ...(varOf(args, "wantEnded") === "true" ? { ended: side(ended, varOf(args, "ended")) } : {}),
  } } }) };
}

let session: SessionFixture;
let restore: () => void;
let data: string;
let lib: typeof import("@/lib/coding-pr-list");
let route: typeof import("@/app/setup-api/coding-agent/prs/route");

const historyFile = () => path.join(data, "coding-pr-history.jsonl");
const lines = (): Json[] => (fs.existsSync(historyFile()) ? fs.readFileSync(historyFile(), "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l) as Json) : []);
const config = (more: Json = {}) => {
  const file = path.join(data, "config.json");
  fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(fs.readFileSync(file, "utf8")) as Json, ...more }));
};
function project(name: string, repo: string | null) {
  const dir = path.join(session.root, "projects", name);
  execFileSync("git", ["init", "-q", dir]);
  if (repo) execFileSync("git", ["-C", dir, "remote", "add", "origin", repo]);
}
/** A read that comes late enough to ask GitHub again, and its history written. */
async function readAgain() {
  vi.advanceTimersByTime(5 * 60_000);
  const read = await lib.readPullRequests();
  await read.kept;
  return read.list;
}

beforeEach(async () => {
  restore = saveEnv("HOME");
  session = installSessionFixture();
  data = path.join(session.root, "data");
  process.env.HOME = session.root;
  config({ coding_agent_default_directory: path.join(session.root, "projects") });
  project("shop", "https://github.com/acme/shop.git");
  github = { "acme/shop": [] };
  asked = [];
  gh.mockReset().mockImplementation(answer);
  vi.useFakeTimers({ toFake: ["Date", "performance"] });
  (globalThis as unknown as Record<symbol, Map<string, unknown> | undefined>)[Symbol.for("clawbox.process-store")]?.clear();
  vi.resetModules();
  lib = await import("@/lib/coding-pr-list");
  route = await import("@/app/setup-api/coding-agent/prs/route");
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  restore();
  session.cleanup();
  fs.rmSync(session.root, { recursive: true, force: true });
});

describe("the list", () => {
  it("holds the open ones of every repository, the latest change first, and asks a shared repository once", async () => {
    project("shop-again", "git@github.com:Acme/Shop.git");
    project("bakery", "https://github.com/globex/bakery");
    project("elsewhere", "https://gitlab.com/globex/other.git");
    project("local", null);
    github["acme/shop"] = [pr(1), pr(9)];
    github["globex/bakery"] = [pr(4)];
    github["Acme/Shop"] = github["acme/shop"];
    const list = await readAgain();
    expect(list.open.map((r) => [r.repo.toLowerCase(), r.number])).toEqual([["acme/shop", 1], ["globex/bakery", 4], ["acme/shop", 9]]);
    expect(list.open[1].url).toBe("https://github.com/globex/bakery/pull/4");
    expect(asked.filter((a) => !a.byNumber).map((a) => a.repo.toLowerCase()).sort()).toEqual(["acme/shop", "globex/bakery"]);
    expect(list).toMatchObject({ repos: 2, unread: [], signedOut: false, cut: [] });
  });

  it("says in one word how each stands", async () => {
    github["acme/shop"] = [
      pr(1, { isDraft: true, head: checks("FAILURE") }), pr(2, { head: checks("PENDING") }), pr(3, { head: checks("ERROR"), reviewDecision: "CHANGES_REQUESTED" }),
      pr(4, { reviewDecision: "CHANGES_REQUESTED", head: checks("PENDING") }), pr(5), pr(6, { head: checks(null) }), pr(7, { head: checks("EXPECTED") }),
    ];
    expect((await readAgain()).open.map((r) => r.standing)).toEqual(["draft", "running", "failed", "asked", "ready", "ready", "running"]);
  });

  it("holds what was merged in the last seven days apart, however many pages that takes", async () => {
    github["acme/shop"] = [
      pr(1), pr(2, { state: "CLOSED", closedAt: ago(HOUR), updatedAt: ago(HOUR) }), merged(500, 8 * DAY),
      ...Array.from({ length: 60 }, (_, i) => merged(100 + i, (i + 1) * HOUR)),
      // Merged long ago, talked about today.
      merged(501, 90 * DAY, { updatedAt: ago(HOUR) }),
    ];
    const list = await readAgain();
    expect(list.open.map((r) => r.number)).toEqual([1]);
    expect(list.merged).toHaveLength(60);
    expect(list.merged[0]).toMatchObject({ number: 100, standing: null });
    expect(asked.filter((a) => !a.byNumber)).toHaveLength(2);
  });

  it("holds every open one, however many there are", async () => {
    github["acme/shop"] = Array.from({ length: 301 }, (_, i) => pr(i + 1));
    const res = await route.GET(new Request("http://localhost/setup-api/coding-agent/prs", { headers: { Cookie: session.cookie } }));
    const list = await res.json() as { open: { number: number }[]; cut: string[] };
    expect(list.open.map((r) => r.number)).toEqual(Array.from({ length: 301 }, (_, i) => i + 1));
    expect(list.cut).toEqual([]);
    await (await lib.readPullRequests()).kept;
    expect(lines()).toHaveLength(301);
  });

  it("ends at 2000 open ones, and says that there are more", async () => {
    github["acme/shop"] = Array.from({ length: 2001 }, (_, i) => pr(i + 1));
    const { list, kept } = await lib.readPullRequests();
    expect(list.open).toHaveLength(2000);
    expect(list.cut).toEqual(["acme/shop"]);
    await kept;
  });

  it("names a repository that cannot be read and shows the others", async () => {
    project("gone", "https://github.com/globex/gone");
    github["acme/shop"] = [pr(1)];
    const list = await readAgain();
    expect(list.open).toHaveLength(1);
    expect(list.unread).toEqual([{ name: "globex/gone", why: "refused" }]);
  });

  it.each([
    ["no account", { code: 4, stderr: "To get started with GitHub CLI, please run:  gh auth login" }],
    ["an account GitHub no longer takes", { code: 1, stderr: "gh: Bad credentials (HTTP 401)" }],
    ["no gh", { code: null, startFailed: true, startError: "ENOENT" }],
  ])("says that nobody is signed in: %s", async (_what, result) => {
    gh.mockResolvedValue(result);
    expect(await readAgain()).toMatchObject({ signedOut: true, open: [] });
    // Signing in is seen at once, not when the answer has grown old.
    gh.mockImplementation(answer);
    const { list, kept } = await lib.readPullRequests();
    await kept;
    expect(list.signedOut).toBe(false);
  });

  it("names a project whose own git cannot be read, and never takes the repository around it for its own", async () => {
    project("shop/inner", "https://github.com/globex/inner");
    fs.rmSync(path.join(session.root, "projects", "shop", "inner", ".git", "HEAD"));
    project("broken", "https://github.com/globex/broken");
    fs.appendFileSync(path.join(session.root, "projects", "broken", ".git", "config"), "[remote");
    const { originUrl } = await import("@/lib/coding-git");
    expect(await originUrl(path.join(session.root, "projects", "shop", "inner"))).toBeUndefined();
    expect(await readAgain()).toMatchObject({ repos: 1, unread: [{ name: "broken", why: "noAnswer" }] });
  });

  it("asks who is signed in when no project is on GitHub", async () => {
    execFileSync("git", ["-C", path.join(session.root, "projects", "shop"), "remote", "remove", "origin"]);
    expect(await readAgain()).toMatchObject({ repos: 0, signedOut: false, unread: [] });
    gh.mockResolvedValue({ code: 1, stderr: "You are not logged into any GitHub hosts." });
    expect((await readAgain()).signedOut).toBe(true);
  });

  it.each([
    ["a rate limit", { code: 1, stderr: "gh: API rate limit exceeded for user ID 1." }, "rate"],
    ["a timeout", { code: null, timedOut: true, signal: "SIGKILL" as const }, "noAnswer"],
    ["GitHub's own error page", { code: 1, stderr: "invalid character '<' looking for beginning of value" }, "noAnswer"],
    ["an answer cut short", { code: 0, stdout: '{"data":{"repos' }, "noAnswer"],
  ])("never takes %s for an empty list", async (_what, result, why) => {
    gh.mockResolvedValue(result);
    expect(await readAgain()).toMatchObject({ signedOut: false, open: [], unread: [{ name: "acme/shop", why }] });
  });

  it("says signed out, also when the answer about the rate comes after it", async () => {
    project("other", "https://github.com/globex/other");
    gh.mockImplementation(async (args) => {
      if (varOf(args, "owner") === "acme") return { code: 1, stderr: "gh: Bad credentials (HTTP 401)" };
      await new Promise((done) => setTimeout(done, 60));
      return { code: 1, stderr: "gh: API rate limit exceeded for user ID 1." };
    });
    expect((await readAgain()).signedOut).toBe(true);
  });

  it("does not wait on every repository in turn when GitHub does not say a word", async () => {
    for (const n of [1, 2, 3, 4, 5, 6]) project(`p${n}`, `https://github.com/globex/p${n}`);
    gh.mockResolvedValue({ code: null, timedOut: true, signal: "SIGKILL" as const });
    const list = await readAgain();
    // Three are asked at the same time; the others are named without another wait.
    expect(gh.mock.calls.length).toBeLessThanOrEqual(3);
    expect(list.unread).toHaveLength(7);
    expect(list.unread.every((u) => u.why === "noAnswer")).toBe(true);
  });

  it("does not wait on every question of the history in turn either, and has them all the next time", async () => {
    project("other", "https://github.com/globex/other");
    github = { "acme/shop": Array.from({ length: 60 }, (_, i) => pr(i + 1)), "globex/other": [pr(1)] };
    const byNumber = (args: string[]) => varOf(args, "query")?.includes("pullRequest(") === true;
    gh.mockImplementation(async (args) => (byNumber(args) ? { code: null, timedOut: true } : answer(args)));
    await readAgain();
    expect(gh.mock.calls.filter(([args]) => byNumber(args))).toHaveLength(1);
    gh.mockImplementation(answer);
    await readAgain();
    expect(lines()).toHaveLength(61);
  });

  it("gets on with the others when GitHub never answers about some of them", async () => {
    project("other", "https://github.com/globex/other");
    github = { "acme/shop": Array.from({ length: 60 }, (_, i) => pr(i + 1)), "globex/other": [pr(1)] };
    // About number 1 of the shop it never says a word.
    gh.mockImplementation(async (args) => (varOf(args, "repo") === "shop" && varOf(args, "query")?.includes("p1:") ? { code: null, timedOut: true } : answer(args)));
    for (let i = 0; i < 3; i += 1) await readAgain();
    expect(lines().filter((l) => l.repo === "globex/other")).toHaveLength(1);
    // The rest of the shop, without the twenty-five that were asked about together with it.
    expect(lines().filter((l) => l.repo === "acme/shop")).toHaveLength(35);
    gh.mockImplementation(answer);
    await readAgain();
    expect(lines()).toHaveLength(61);
  });

  it("goes on when the clock of the box is put back", async () => {
    github["acme/shop"] = [pr(1)];
    await readAgain();
    vi.setSystemTime(Date.now() - DAY);
    github["acme/shop"] = [pr(1), pr(2)];
    vi.advanceTimersByTime(5 * 60_000);
    const { list, kept } = await lib.readPullRequests();
    await kept;
    expect(list.open).toHaveLength(2);
  });

  it("goes on under the new name of a repository, and knows its runs by the old one", async () => {
    fs.writeFileSync(path.join(data, "coding-agent-runs.json"), JSON.stringify([
      { id: "run-aaaaaaa3", task: "x", directory: path.join(session.root, "projects", "shop"), projectId: null, source: "owner", status: "completed", startedAt: Date.now(), completedAt: Date.now() },
    ]));
    github["acme/shop"] = [pr(1), pr(2)];
    await readAgain();
    // Renamed on GitHub: one project still has the old name, another the new one, which answers last.
    project("again", "https://github.com/acme/store");
    github = { "acme/store": [merged(1, HOUR), pr(2), pr(3, { headRefName: "clawbox/run-aaaaaaa3" })] };
    gh.mockImplementation(async (args) => {
      if (varOf(args, "repo") === "store") await new Promise((done) => setTimeout(done, 60));
      return answer(args.map((a) => (a === "repo=shop" ? "repo=store" : a)));
    });
    await readAgain();
    expect(lines().map((l) => `${l.repo} ${l.number} ${l.state} ${l.run}`).sort()).toEqual([
      "acme/store 1 merged null", "acme/store 1 open null", "acme/store 2 open null", "acme/store 3 open run-aaaaaaa3",
    ]);
  });

  it("does not go on asking once GitHub says it is too much", async () => {
    for (const n of [1, 2, 3, 4, 5, 6]) project(`p${n}`, `https://github.com/globex/p${n}`);
    gh.mockResolvedValue({ code: 1, stderr: "gh: API rate limit exceeded for user ID 1." });
    const list = await readAgain();
    expect(list.unread).toHaveLength(7);
    expect(list.unread.every((u) => u.why === "rate")).toBe(true);
    expect(gh.mock.calls.length).toBeLessThanOrEqual(3);
  });

  it("asks once for two readers and for a minute, each call with a time limit", async () => {
    await Promise.all([lib.readPullRequests(), lib.readPullRequests()]);
    await lib.readPullRequests();
    expect(asked).toHaveLength(1);
    expect(gh.mock.calls[0][1]).toBeLessThanOrEqual(20_000);
    vi.advanceTimersByTime(61_000);
    await (await lib.readPullRequests()).kept;
    expect(asked).toHaveLength(2);
  });

  it("is for somebody signed in to the box, and carries nothing but the list", async () => {
    const url = "http://localhost/setup-api/coding-agent/prs";
    expect((await route.GET(new Request(url))).status).toBe(401);
    expect(asked).toHaveLength(0);
    github["acme/shop"] = [pr(1)];
    const res = await route.GET(new Request(url, { headers: { Cookie: session.cookie } }));
    expect(res.status).toBe(200);
    const body = await res.json() as Json;
    expect(Object.keys(body).sort()).toEqual(["cut", "merged", "open", "repos", "signedOut", "unread"]);
    await (await lib.readPullRequests()).kept;
  });
});

describe("the history", () => {
  it("gets one line for a new one, none while nothing changes, and one per change", async () => {
    github["acme/shop"] = [pr(1, { head: checks("PENDING") }), merged(2, DAY), merged(3, 30 * DAY)];
    await readAgain();
    expect(lines()).toHaveLength(2);
    expect(lines().find((l) => l.number === 1)).toEqual({
      seenAt: expect.any(String), repo: "acme/shop", number: 1, branch: "feat/1", base: "main", head: sha(1), state: "open", draft: false, checks: "running", review: null,
      createdAt: expect.any(String), mergedAt: null, closedAt: null, files: 3, additions: 20, deletions: 5, run: null, team: null,
    });
    expect(lines().find((l) => l.number === 2)).toMatchObject({ state: "merged", checks: "passed", mergedAt: expect.any(String), files: 3 });
    expect(fs.statSync(historyFile()).mode & 0o777).toBe(0o600);
    expect(fs.readFileSync(historyFile(), "utf8")).not.toMatch(/Secret plan|title/i);

    // Somebody wrote a comment: nothing the history holds has changed.
    (github["acme/shop"] as Json[])[0].updatedAt = ago(0);
    asked = [];
    await readAgain();
    expect(lines()).toHaveLength(2);
    expect(asked).toEqual([{ repo: "acme/shop", byNumber: false }]);

    // The same commit changed the same lines, so only the list is asked.
    (github["acme/shop"] as Json[])[0].head = checks("SUCCESS");
    asked = [];
    await readAgain();
    expect(lines()).toHaveLength(3);
    expect(lines()[2]).toMatchObject({ number: 1, checks: "passed", files: 3 });
    expect(asked).toHaveLength(1);

    (github["acme/shop"] as Json[])[0] = merged(1, 0, { headRefOid: sha(77), additions: 40 });
    await readAgain();
    await readAgain();
    expect(lines()).toHaveLength(4);
    expect(lines()[3]).toMatchObject({ number: 1, state: "merged", head: sha(77), additions: 40, checks: "passed" });
  });

  it("learns later what became of one while nobody looked", async () => {
    github["acme/shop"] = [pr(1)];
    await readAgain();
    // Closed weeks ago, behind more ended ones than a read goes back over.
    github["acme/shop"] = [
      pr(1, { state: "CLOSED", closedAt: ago(20 * DAY), updatedAt: ago(20 * DAY) }),
      ...Array.from({ length: 60 }, (_, i) => merged(100 + i, (8 + i / 100) * DAY)),
    ];
    await readAgain();
    await readAgain();
    expect(lines().map((l) => [l.number, l.state])).toEqual([[1, "open"], [1, "closed"]]);
  });

  /** GitHub as it is, but changed by `change` between the list and the question by number. */
  const changedMeanwhile = (change: (one: Json) => void) => gh.mockImplementation((args) => {
    if (varOf(args, "query")?.includes("pullRequest(")) change((github["acme/shop"] as Json[])[0]);
    return answer(args);
  });

  it("says what the list said when one changes in between, and the change at the next read", async () => {
    github["acme/shop"] = [pr(1, { isDraft: true })];
    changedMeanwhile((one) => { one.isDraft = false; });
    expect((await readAgain()).open[0].standing).toBe("draft");
    await readAgain();
    await readAgain();
    expect(lines().map((l) => [l.draft, l.files])).toEqual([[true, 3], [false, 3]]);

    // A push in between: the changed lines are the new commit's, not this line's.
    github["acme/shop"] = [pr(2), pr(1)];
    changedMeanwhile((one) => Object.assign(one, { headRefOid: sha(8), additions: 99 }));
    await readAgain();
    await readAgain();
    expect(lines().slice(2).map((l) => [l.head, l.additions])).toEqual([[sha(2), null], [sha(8), 99]]);
  });

  it("asks again what changed when the base is another one", async () => {
    github["acme/shop"] = [pr(1, { changedFiles: 1, additions: 7 })];
    await readAgain();
    Object.assign((github["acme/shop"] as Json[])[0], { baseRefName: "beta", changedFiles: 5, additions: 81 });
    await readAgain();
    expect(lines().map((l) => [l.base, l.files, l.additions])).toEqual([["main", 1, 7], ["beta", 5, 81]]);
  });

  it("asks how the checks of one that has ended came out", async () => {
    github["acme/shop"] = [pr(1, { head: checks("PENDING") })];
    await readAgain();
    // They passed, then it was merged, and nobody pushed.
    github["acme/shop"] = [merged(1, 0, { head: checks("SUCCESS") })];
    await readAgain();
    expect(lines().map((l) => [l.state, l.checks, l.files])).toEqual([["open", "running", 3], ["merged", "passed", 3]]);
  });

  it("waits for the next read when GitHub does not say what changed", async () => {
    github["acme/shop"] = [pr(1)];
    gh.mockImplementation((args) => (varOf(args, "query")?.includes("pullRequest(") ? { code: 1, stderr: "gh: HTTP 502" } : answer(args)));
    expect((await readAgain()).open).toHaveLength(1);
    expect(lines()).toHaveLength(0);
    gh.mockImplementation(answer);
    await readAgain();
    expect(lines()).toHaveLength(1);
  });

  it("asks again about one GitHub left out of its answer, and writes no half line", async () => {
    github["acme/shop"] = [merged(1, 0), pr(2)];
    gh.mockImplementation((args) => {
      const is = answer(args);
      if (!varOf(args, "query")?.includes("pullRequest(")) return is;
      const said = JSON.parse(is.stdout!) as { data: { repository: Json } };
      said.data.repository.p1 = null;
      return { code: 1, stderr: "gh: Something went wrong", stdout: JSON.stringify(said) };
    });
    await readAgain();
    expect(lines().map((l) => l.number)).toEqual([2]);
    gh.mockImplementation(answer);
    await readAgain();
    await readAgain();
    expect(lines().slice(1).map((l) => [l.number, l.state, l.checks, l.files])).toEqual([[1, "merged", "passed", 3]]);
  });

  it("is not held up by one that is gone from GitHub", async () => {
    github["acme/shop"] = [pr(1)];
    await readAgain();
    github["acme/shop"] = [pr(2)];
    await readAgain();
    expect(lines().map((l) => l.number)).toEqual([1, 2]);
  });

  it("asks about the vanished ones in turn, so that none waits behind those GitHub no longer knows", async () => {
    github["acme/shop"] = Array.from({ length: 101 }, (_, i) => pr(i + 1));
    await readAgain();
    // All are gone from the open list: 100 for good, the last one was closed long ago.
    github["acme/shop"] = [pr(101, { state: "CLOSED", closedAt: ago(8 * DAY), updatedAt: ago(8 * DAY) }), ...Array.from({ length: 50 }, (_, i) => pr(200 + i, { state: "CLOSED", closedAt: ago(8 * DAY), updatedAt: ago(7.5 * DAY) }))];
    await readAgain();
    expect(lines()).toHaveLength(101);
    await readAgain();
    expect(lines().slice(101)).toMatchObject([{ number: 101, state: "closed" }]);
  });

  it("does not write after a Clear what was read before it, a write still waiting its turn included", async () => {
    github["acme/shop"] = [pr(1)];
    await readAgain();
    const { clearPrHistory } = await import("@/lib/coding-run-history");
    github["acme/shop"] = [pr(1), pr(2)];
    let goOn = () => {};
    const held = new Promise<void>((done) => { goOn = done; });
    gh.mockImplementation(async (args) => { if (varOf(args, "query")?.includes("pullRequest(")) await held; return answer(args); });
    vi.advanceTimersByTime(5 * 60_000);
    const first = await lib.readPullRequests();
    vi.advanceTimersByTime(5 * 60_000);
    const second = await lib.readPullRequests();
    clearPrHistory();
    goOn();
    await Promise.all([first.kept, second.kept]);
    expect(fs.existsSync(historyFile())).toBe(false);
    await readAgain();
    expect(lines().map((l) => l.number).sort()).toEqual([1, 2]);
  });

  it("does not bring back what the owner cleared meanwhile", async () => {
    github["acme/shop"] = [pr(1)];
    await readAgain();
    github["acme/shop"] = [pr(1), pr(2)];
    const { clearPrHistory } = await import("@/lib/coding-run-history");
    gh.mockImplementation((args) => { if (varOf(args, "query")?.includes("pullRequest(")) clearPrHistory(); return answer(args); });
    await readAgain();
    expect(fs.existsSync(historyFile())).toBe(false);
    gh.mockImplementation(answer);
    await readAgain();
    expect(lines().map((l) => l.number)).toEqual([1, 2]);
  });

  it("does not take a run for the maker because another repository has a branch of the same name", async () => {
    project("other", "https://github.com/globex/other");
    fs.writeFileSync(path.join(data, "coding-agent-runs.json"), JSON.stringify([
      { id: "run-aaaaaaa2", task: "x", directory: path.join(session.root, "projects", "shop"), projectId: null, source: "owner", status: "completed", startedAt: Date.now(), completedAt: Date.now() },
    ]));
    github = { "acme/shop": [pr(1, { headRefName: "clawbox/run-aaaaaaa2" })], "globex/other": [pr(1, { headRefName: "clawbox/run-aaaaaaa2" })] };
    await readAgain();
    expect(Object.fromEntries(lines().map((l) => [l.repo, l.run]))).toEqual({ "acme/shop": "run-aaaaaaa2", "globex/other": null });
  });

  it("names the run or the team it came from, by record, branch or commit", async () => {
    const run = (id: string, more: Json) => ({ id, task: "x", directory: path.join(session.root, "projects", "shop"), projectId: null, source: "owner", status: "completed", startedAt: Date.now(), completedAt: Date.now(), ...more });
    const base = { phase: "blocked", base: "main", checks: { total: 0, passed: 0, failed: 0, pending: 0 }, detail: null, startedAt: 1, endedAt: 2, reviewOk: true, foundBy: "opened" };
    fs.writeFileSync(path.join(data, "coding-agent-runs.json"), JSON.stringify([
      run("run-aaaaaaa1", { pr: { ...base, number: 1, url: "https://github.com/acme/shop/pull/1", branch: "own/name" } }),
      run("run-aaaaaaa2", {}), run("run-aaaaaaa3", { commit: "abc1234de" }),
      run("run-aaaaaaa5", { commit: "fed9876cb", team: { id: "team-aaaaaaa1", role: "worker", taskId: "t1" } }),
      run("run-aaaaaaa4", { pr: { ...base, number: 5, url: "https://github.com/globex/other/pull/5", branch: "x" } }),
    ]));
    github["acme/shop"] = [
      pr(1), pr(2, { headRefName: "clawbox/run-aaaaaaa2" }),
      // Pushed by hand on a branch of its own, with a later commit on top.
      pr(3, { commits: { nodes: [{ commit: { oid: `abc1234de${"0".repeat(31)}` } }, { commit: { oid: sha(3) } }] } }), pr(4, { headRefName: "clawbox/run-nobody01" }), pr(5),
      // A team's, with its worker's commit in it.
      pr(6, { commits: { nodes: [{ commit: { oid: `fed9876cb${"0".repeat(31)}` } }] } }),
    ];
    await readAgain();
    expect(Object.fromEntries(lines().map((l) => [l.number, l.run]))).toEqual({ 1: "run-aaaaaaa1", 2: "run-aaaaaaa2", 3: "run-aaaaaaa3", 4: null, 5: null, 6: null });
    expect(lines().filter((l) => l.team).map((l) => [l.number, l.team])).toEqual([[6, "team-aaaaaaa1"]]);
  });

  it("follows the owner's setting: the newest thirty that ended, or everything", async () => {
    const old = (n: number) => JSON.stringify({ seenAt: ago(DAY), repo: "acme/shop", number: n, state: "merged", mergedAt: ago((10 + n) * DAY), closedAt: ago((10 + n) * DAY) });
    const many = Array.from({ length: 40 }, (_, i) => old(i + 1)).join("\n");
    config({ coding_agent_history_retention: "everything" });
    // The power went out while the last line was written.
    fs.writeFileSync(historyFile(), `${many}\n{"seenAt":"20`, { mode: 0o600 });
    github["acme/shop"] = [pr(900)];
    await readAgain();
    // That piece is gone, and every line there is can be read.
    expect(lines().map((l) => l.number)).toEqual([...Array.from({ length: 40 }, (_, i) => i + 1), 900]);

    config({ coding_agent_history_retention: "standard" });
    await readAgain();
    expect(lines().map((l) => l.number)).toEqual([...Array.from({ length: 30 }, (_, i) => i + 1), 900]);
    expect(fs.statSync(historyFile()).mode & 0o777).toBe(0o600);
    await readAgain();
    expect(lines()).toHaveLength(31);
  });

  it("goes with the owner's Clear and is in the download", async () => {
    github["acme/shop"] = [pr(1)];
    await readAgain();
    const agent = await import("@/lib/coding-agent");
    expect((await agent.runHistorySummary()).usage).toMatchObject({ pullRequests: fs.statSync(historyFile()).size });
    const files: Record<string, string> = {};
    for await (const f of agent.historyExportAll()) if ("data" in f) files[f.name] = String(f.data);
    expect(files["pull-requests.jsonl"]).toBe(fs.readFileSync(historyFile(), "utf8"));
    fs.writeFileSync(`${historyFile()}.tmp`, "left by a power cut");
    agent.clearFinishedRuns();
    expect(fs.existsSync(historyFile())).toBe(false);
    expect(fs.existsSync(`${historyFile()}.tmp`)).toBe(false);
  });

  it("says that Clear failed when the file cannot go", async () => {
    // A folder in its place is the one thing no permission of the test's user gets round.
    fs.mkdirSync(historyFile());
    const agent = await import("@/lib/coding-agent");
    expect(() => agent.clearFinishedRuns()).toThrow();
  });

  it("never breaks the list when it cannot be written", async () => {
    fs.mkdirSync(historyFile());
    const said = vi.spyOn(console, "error").mockImplementation(() => {});
    github["acme/shop"] = [pr(1)];
    expect((await readAgain()).open).toHaveLength(1);
    expect((await readAgain()).open).toHaveLength(1);
    expect(said.mock.calls.flat().join(" ")).toContain("could not keep the pull request history");
    expect(said.mock.calls.flat().join(" ")).not.toContain("Secret plan");
  });

  it("is kept by the clock at most once an hour, whoever looked last", async () => {
    github["acme/shop"] = [pr(1)];
    await lib.keepPullRequestHistory();
    expect(asked).toHaveLength(0);
    vi.advanceTimersByTime(HOUR);
    await lib.keepPullRequestHistory();
    expect(lines()).toHaveLength(1);
    const before = asked.length;
    vi.advanceTimersByTime(HOUR - 60_000);
    await lib.keepPullRequestHistory();
    expect(asked).toHaveLength(before);
  });
});
