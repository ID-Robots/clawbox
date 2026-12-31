/**
 * Every GitHub pull request of the owner's projects, in one list (TASK-4158),
 * and what became of each, kept for later.
 *
 * READ ONLY. One question per repository, put to GitHub with the box's own
 * sign-in through the same `gh` as coding-pr.ts; a repository two projects
 * share is asked once. A repository that could not be read is NAMED with the
 * reason, so an empty list always means that there is none.
 *
 * The question is small on purpose: GitHub gives up on an answer after ten
 * seconds, and 100 ended pull requests with their changed lines took longer
 * than that (measured on this product's own repository). The lines are asked
 * for only where the history needs them, and few at a time.
 *
 * THE HISTORY is data/coding-pr-history.jsonl (PR_HISTORY_FILE): a line when a
 * pull request is first seen, and one each time it changed. No title, no text.
 * It is written after the list has been answered, so it can neither hold the
 * list up nor break it.
 */
import fs from "fs";
import { monotonicNow } from "@/lib/monotonic-clock";
import { untraced } from "@/lib/runtime-path";
import { getHistoryPolicy, getRun, listProjects, listRuns, projectDirectoryOf } from "@/lib/coding-agent";
import { githubStatus } from "@/lib/coding-github";
import { originUrl } from "@/lib/coding-git";
import { runBranchName, runGh } from "@/lib/coding-pr";
import { diskSpace, HISTORY_LIVE_RUNS_KEPT, invalidateUsage, isDiskLow, keepsOlderRuns, prHistoryClears, prHistoryPath } from "@/lib/coding-run-history";
import { listBoards } from "@/lib/coding-team-board";
import type { ChildResult } from "@/lib/child-run";
import { githubRepoName } from "@/lib/github-url";
import { processStore } from "@/lib/process-store";

/** How an open pull request stands, in one word. */
export type PrStanding = "draft" | "failed" | "asked" | "running" | "ready";
/** Why a repository is not in the list. */
export type PrUnread = "rate" | "noAnswer" | "refused";

export interface PullRequestRow {
  repo: string;
  number: number;
  title: string;
  url: string;
  /** When it last changed; of a merged one, when it was merged. */
  at: number;
  /** Null once merged. */
  standing: PrStanding | null;
}

export interface PullRequestList {
  signedOut: boolean;
  /** How many repositories the projects belong to. */
  repos: number;
  open: PullRequestRow[];
  /** Merged in the last MERGED_DAYS days. */
  merged: PullRequestRow[];
  /** What could not be read: a repository, or a project whose own could not be told. */
  unread: { name: string; why: PrUnread }[];
  /** Repositories with more than was read: their latest are here. */
  cut: string[];
}

const DAY_MS = 24 * 3600_000;
export const MERGED_DAYS = 7;
/** GitHub gives up after ten seconds; what is not here by then is not coming. */
const ASK_TIMEOUT_MS = 20_000;
const PAGE = 50;
/** Every open one is read: that limit (2000) only keeps a read from never ending. */
const MAX_PAGES = { open: 40, ended: 6 };
/** Pull requests asked about by number in one question. */
const BATCH = 25;
/** Repositories asked at the same time. */
const AT_ONCE = 3;
/** An answer is kept this long, or longer for a box with many repositories: GitHub counts the questions. */
const KEEP_MS = 60_000;
const KEEP_PER_REPO_MS = 3_000;
/** A repository that gave no answer is asked again sooner. */
const KEEP_UNANSWERED_MS = 10_000;
export const HISTORY_EVERY_MS = 3600_000;

// ─── Asking GitHub ───────────────────────────────────────────────────────────

type Checks = "running" | "passed" | "failed";

/** One pull request, as it was read. The times are GitHub's own. */
interface Fact {
  repo: string;
  number: number;
  title: string;
  state: "open" | "merged" | "closed";
  draft: boolean;
  /** Undefined where they were not asked for: on an ended one in the list. */
  checks: Checks | null | undefined;
  review: string | null;
  branch: string | null;
  base: string | null;
  head: string | null;
  createdAt: string | null;
  updatedAt: string | null;
  mergedAt: string | null;
  closedAt: string | null;
  /** Only when it was asked about by number. */
  lines?: { files: number | null; additions: number | null; deletions: number | null };
  commits?: string[];
}

/** `names`: the ones the projects' remotes have for it, which may be old, and its own. */
interface RepoRead { repo: string; names: string[]; facts: Fact[]; cut: boolean }
type Refusal = PrUnread | "signedOut";
/** `hung`: not a word within ASK_TIMEOUT_MS, where GitHub itself gives up sooner. */
interface Refused { refusal: Refusal; hung?: boolean }

const FIELDS = "number,title,state,isDraft,reviewDecision,createdAt,updatedAt,mergedAt,closedAt,headRefName,baseRefName,headRefOid";
const CHECKS = "head:commits(last:1){nodes{commit{statusCheckRollup{state}}}}";
// The open ones by when they were made: one that changes between two pages would leap over the next.
const NEWEST = `first:${PAGE},orderBy:{field:CREATED_AT,direction:DESC}`;
const LATEST = `first:${PAGE},orderBy:{field:UPDATED_AT,direction:DESC}`;
const LIST_QUERY = "query($owner:String!,$repo:String!,$open:String,$ended:String,$wantOpen:Boolean!,$wantEnded:Boolean!){repository(owner:$owner,name:$repo){nameWithOwner,"
  + `open:pullRequests(states:OPEN,after:$open,${NEWEST})@include(if:$wantOpen){pageInfo{hasNextPage,endCursor},nodes{${FIELDS},${CHECKS}}},`
  + `ended:pullRequests(states:[MERGED,CLOSED],after:$ended,${LATEST})@include(if:$wantEnded){pageInfo{hasNextPage,endCursor},nodes{${FIELDS}}}}}`;

/** Why a call gave no list. Only `gh`'s own words are read, never the answer: a title may say anything. */
function refusalOf(r: ChildResult): Refusal {
  // No gh on the box is the settings' to tell, like no account in it.
  if (r.startFailed) return r.startError === "ENOENT" ? "signedOut" : "noAnswer";
  if (r.code === null) return "noAnswer";
  if (/rate limit/i.test(r.stderr)) return "rate";
  if (/gh auth login|HTTP 401|Bad credentials/i.test(r.stderr)) return "signedOut";
  if (/could not resolve to a|not accessible|HTTP 40[34]|SAML/i.test(r.stderr)) return "refused";
  return "noAnswer";
}

type Json = Record<string, unknown>;
const obj = (v: unknown): Json => (v && typeof v === "object" ? v as Json : {});
const text = (v: unknown): string | null => (typeof v === "string" && v ? v : null);
const count = (v: unknown): number | null => (typeof v === "number" ? v : null);
const nodes = (v: unknown): Json[] => { const all = obj(v).nodes; return Array.isArray(all) ? all.map(obj) : []; };

/** GitHub's own word over all the checks of a commit, or null where it has none. */
function checksOf(state: unknown): Checks | null {
  if (state === "SUCCESS") return "passed";
  if (state === "FAILURE" || state === "ERROR") return "failed";
  return state === "PENDING" || state === "EXPECTED" ? "running" : null;
}

function factOf(repo: string, pr: Json): Fact | null {
  if (!Number.isSafeInteger(pr.number) || (pr.number as number) < 1) return null;
  return {
    repo,
    number: pr.number as number,
    title: text(pr.title) ?? "",
    state: pr.state === "MERGED" ? "merged" : pr.state === "CLOSED" ? "closed" : "open",
    draft: pr.isDraft === true,
    checks: "head" in pr ? checksOf(obj(obj(nodes(pr.head)[0]?.commit).statusCheckRollup).state) : undefined,
    review: text(pr.reviewDecision)?.toLowerCase() ?? null,
    branch: text(pr.headRefName),
    base: text(pr.baseRefName),
    head: text(pr.headRefOid),
    createdAt: text(pr.createdAt),
    updatedAt: text(pr.updatedAt),
    mergedAt: text(pr.mergedAt),
    closedAt: text(pr.closedAt),
    ...("changedFiles" in pr ? { lines: { files: count(pr.changedFiles), additions: count(pr.additions), deletions: count(pr.deletions) } } : {}),
    ...("commits" in pr ? { commits: nodes(pr.commits).flatMap((n) => text(obj(n.commit).oid) ?? []) } : {}),
  };
}

const ms = (iso: string | null | undefined): number => (iso ? Date.parse(iso) || 0 : 0);
const endedAt = (is: Pick<Fact, "mergedAt" | "closedAt">): number => ms(is.mergedAt ?? is.closedAt);

/** `repository` of GitHub's answer, or why there is none. `partly`: an answer that lacks something asked for is one too. */
async function ask(query: string, repo: string, args: string[] = [], partly = false): Promise<{ repository: Json } | Refused> {
  const [owner, name] = repo.split("/");
  const r = await runGh(["api", "graphql", "-f", `query=${query}`, "-f", `owner=${owner}`, "-f", `repo=${name}`, ...args], ASK_TIMEOUT_MS);
  if (r.code !== 0 && !partly) return { refusal: refusalOf(r), hung: r.timedOut };
  let repository: unknown = null;
  try { repository = obj(obj(JSON.parse(r.stdout)).data).repository; } catch { if (r.code === 0) return { refusal: "noAnswer" }; }
  return repository ? { repository: obj(repository) } : { refusal: r.code === 0 ? "refused" : refusalOf(r), hung: r.timedOut };
}

/** Every open one, and the ended ones back to `since`. One question, and one more per further page. */
async function readRepo(asked: string, since: number): Promise<RepoRead | Refused> {
  const facts = new Map<number, Fact>();
  let repo = asked;
  const at: Record<"open" | "ended", string | null> = { open: null, ended: null };
  const want = { open: true, ended: true };
  let cut = false;
  for (let page = 1; want.open || want.ended; page += 1) {
    const answer = await ask(LIST_QUERY, asked, [
      "-F", `wantOpen=${want.open}`, "-F", `wantEnded=${want.ended}`,
      ...(at.open ? ["-f", `open=${at.open}`] : []), ...(at.ended ? ["-f", `ended=${at.ended}`] : []),
    ]);
    if ("refusal" in answer) return answer;
    // The name it has now: a remote may still hold an old one.
    repo = githubRepoName(`https://github.com/${text(answer.repository.nameWithOwner) ?? asked}`) ?? asked;
    for (const side of ["open", "ended"] as const) {
      if (!want[side]) continue;
      const list = answer.repository[side], read = nodes(list).flatMap((n) => factOf(repo, n) ?? []);
      for (const fact of read) if (!facts.has(fact.number)) facts.set(fact.number, fact);
      const more = obj(obj(list).pageInfo);
      at[side] = text(more.endCursor);
      // By latest change, and an ended one never changed before it ended: past `since` nothing else ended after it.
      want[side] = more.hasNextPage === true && at[side] !== null && (side === "open" || ms(read.at(-1)?.updatedAt) >= since);
      if (want[side] && page === MAX_PAGES[side]) { want[side] = false; cut = true; }
    }
  }
  return { repo, names: [asked.toLowerCase(), repo.toLowerCase()], facts: [...facts.values()], cut };
}

/** These, by number, with what they changed. Null for one GitHub does not know; nothing at all for the ones it gave no answer about. `hung`: it did not say a word, so nothing more was asked. */
async function readByNumber(repo: string, numbers: readonly number[]): Promise<{ found: Map<number, Fact | null>; hung: boolean }> {
  const found = new Map<number, Fact | null>();
  // What it did not say a word about last time comes last, and apart: it holds up nothing else.
  const late = [...store.hung].flatMap((id) => numbers.filter((n) => idOf({ repo, number: n }) === id));
  const batches = [numbers.filter((n) => !late.includes(n)), late]
    .flatMap((all) => Array.from({ length: Math.ceil(all.length / BATCH) }, (_, i) => all.slice(i * BATCH, (i + 1) * BATCH)));
  for (const some of batches) {
    const each = some.map((n) => `p${n}:pullRequest(number:${n}){${FIELDS},changedFiles,additions,deletions,${CHECKS},commits(last:50){nodes{commit{oid}}}}`);
    // `gh` calls it a failure when one of them is gone from GitHub: the others are in the answer all the same.
    const answer = await ask(`query($owner:String!,$repo:String!){repository(owner:$owner,name:$repo){${each.join(",")}}}`, repo, [], true);
    const ids = some.map((n) => idOf({ repo, number: n }));
    for (const id of ids) store.hung.delete(id);
    if ("refusal" in answer) {
      if (answer.hung) { for (const id of ids) store.hung.add(id); return { found, hung: true }; }
      if (answer.refusal === "noAnswer") continue;
      break;
    }
    for (const n of some) found.set(n, factOf(repo, obj(answer.repository[`p${n}`])));
  }
  return { found, hung: false };
}

/** The repositories the projects belong to, each once, and the projects that could not be asked. */
async function projectRepos(): Promise<{ repos: string[]; unread: PullRequestList["unread"] }> {
  // The folders of a project that has several are projects of this list themselves.
  const { projects } = await listProjects();
  const repos = new Map<string, string>();
  const unread: PullRequestList["unread"] = [];
  await each(projects, async ({ directory, name }) => {
    const url = await originUrl(directory);
    if (url === undefined) unread.push({ name, why: "noAnswer" });
    const repo = githubRepoName(url);
    if (repo) repos.set(repo.toLowerCase(), repo);
  });
  return { repos: [...repos.values()].sort((a, b) => a.localeCompare(b)), unread };
}

async function each<T>(items: readonly T[], work: (item: T) => Promise<void>): Promise<void> {
  const left = [...items];
  await Promise.all(Array.from({ length: AT_ONCE }, async () => { for (let item = left.shift(); item !== undefined; item = left.shift()) await work(item); }));
}

// ─── The list ────────────────────────────────────────────────────────────────

function standingOf(is: Fact): PrStanding {
  if (is.draft) return "draft";
  if (is.checks === "failed") return "failed";
  if (is.review === "changes_requested") return "asked";
  return is.checks === "running" ? "running" : "ready";
}

const rowOf = (is: Fact): PullRequestRow => ({
  repo: is.repo, number: is.number, title: is.title, url: `https://github.com/${is.repo}/pull/${is.number}`,
  at: ms(is.mergedAt ?? is.updatedAt), standing: is.state === "open" ? standingOf(is) : null,
});

export interface PullRequestRead {
  list: PullRequestList;
  /** Settles once the history has what this read found; it never rejects. */
  kept: Promise<void>;
}

interface Store {
  last: (PullRequestRead & { until: number }) | null;
  reading: Promise<PullRequestRead> | null;
  /** When GitHub was last asked, by the page or by the clock. */
  askedAt: number;
  keeping: Promise<void>;
  /** By repository, the last of the vanished ones asked about: the next question goes on after it. */
  goneAt: Map<string, number>;
  /** The pull requests GitHub did not say a word about when asked by number, the latest last. */
  hung: Set<string>;
}
const store = processStore<Store>("clawbox.coding-pr-list", () => ({ last: null, reading: null, askedAt: monotonicNow(), keeping: Promise.resolve(), goneAt: new Map(), hung: new Set() }));

/** The list, from GitHub or as it was read a moment ago. Rejects only when the box could not name its own projects. */
export function readPullRequests(): Promise<PullRequestRead> {
  if (store.last && monotonicNow() < store.last.until) return Promise.resolve(store.last);
  store.reading ??= readNow().finally(() => { store.reading = null; });
  return store.reading;
}

async function readNow(): Promise<PullRequestRead> {
  store.askedAt = monotonicNow();
  const clears = prHistoryClears();
  const since = Date.now() - MERGED_DAYS * DAY_MS;
  const { repos, unread } = await projectRepos();
  const reads = new Map<string, RepoRead>();
  // An answer about the account is the answer for every repository after it, and so is none at all: each would wait as long.
  let stop: Refusal | null = null;
  await each(repos, async (repo) => {
    const read: RepoRead | Refused = stop ? { refusal: stop } : await readRepo(repo, since);
    if (!("refusal" in read)) { reads.set(read.repo, { ...read, names: [...read.names, ...(reads.get(read.repo)?.names ?? [])] }); return; }
    // Signed out is the one to say, whichever of those asked together answers first.
    if (read.refusal === "signedOut" || (!stop && (read.refusal === "rate" || read.hung))) stop = read.refusal;
    if (read.refusal !== "signedOut") unread.push({ name: repo, why: read.refusal });
  });
  let signedOut = (stop as Refusal | null) === "signedOut";
  // With nothing to ask about, nothing above has told whether there is an account.
  if (repos.length === 0) { const is = await githubStatus(); signedOut = !is.connected && is.reason !== "unreachable"; }
  const facts = [...reads.values()].flatMap((r) => r.facts);
  const latest = (rows: Fact[]) => rows.map(rowOf).sort((a, b) => b.at - a.at);
  const list: PullRequestList = {
    signedOut, repos: repos.length,
    open: latest(facts.filter((f) => f.state === "open")),
    merged: latest(facts.filter((f) => f.state === "merged" && ms(f.mergedAt) >= since)),
    unread: unread.sort((a, b) => a.name.localeCompare(b.name)),
    cut: [...reads.values()].filter((r) => r.cut).map((r) => r.repo).sort((a, b) => a.localeCompare(b)),
  };
  store.keeping = store.keeping.then(() => keep([...reads.values()], since, clears)).catch((err) => {
    console.error("[coding-agent] could not keep the pull request history:", err instanceof Error ? err.message : err);
  });
  const read = { list, kept: store.keeping };
  // Somebody who signs in now is not told for another minute that they have not.
  const keepMs = signedOut ? 0 : unread.some((u) => u.why === "noAnswer") ? KEEP_UNANSWERED_MS : Math.max(KEEP_MS, repos.length * KEEP_PER_REPO_MS);
  store.last = { ...read, until: monotonicNow() + keepMs };
  return read;
}

/**
 * The clock's own look, for what changes while nobody has the list open: at
 * most once an hour, counted from the last look of any kind, or from the start
 * of the server. Signed out, it is one `gh` call that never leaves the box.
 */
export async function keepPullRequestHistory(): Promise<void> {
  if (monotonicNow() - store.askedAt < HISTORY_EVERY_MS) return;
  await (await readPullRequests()).kept;
}

// ─── The history ─────────────────────────────────────────────────────────────

/** One line of the file. */
export interface PrHistoryLine {
  seenAt: string;
  repo: string;
  number: number;
  branch: string | null;
  base: string | null;
  head: string | null;
  state: Fact["state"];
  draft: boolean;
  checks: Checks | null;
  review: string | null;
  createdAt: string | null;
  mergedAt: string | null;
  closedAt: string | null;
  files: number | null;
  additions: number | null;
  deletions: number | null;
  run: string | null;
  team: string | null;
}

const idOf = (is: { repo: string; number: number }) => `${is.repo}#${is.number}`;

/** What makes another line. Once it has ended, only how: checks and pushes after that change nothing. */
const changeOf = (is: Fact | PrHistoryLine): string =>
  JSON.stringify(is.state === "open" ? [is.state, is.draft, is.checks, is.review, is.head, is.branch, is.base] : [is.state, is.mergedAt, is.closedAt]);

type Maker = { run: string; team: string | null } | { run: null; team: string };

/** The run or the team a pull request came from: by its own record of it, by its branch, or by a commit of its own that is in it. */
function madeBy(): (is: Fact, names: readonly string[]) => Promise<Maker | null> {
  const runs = listRuns(), teams = listBoards();
  const itself = (pr: { number: number | null; url: string | null } | null, is: Fact, names: readonly string[]) =>
    pr?.number === is.number && names.some((name) => pr.url?.toLowerCase() === `https://github.com/${name}/pull/${is.number}`);
  const origins = new Map<string, Promise<string | null>>();
  // Another repository may have a branch of the same name: its maker's project has to be this one's.
  const inThis = async <T>(all: readonly T[], directoryOf: (one: T) => string, names: readonly string[]): Promise<T | undefined> => {
    for (const one of all) {
      const directory = directoryOf(one);
      if (!origins.has(directory)) origins.set(directory, originUrl(directory).then(githubRepoName));
      const repo = await origins.get(directory);
      if (repo && names.includes(repo.toLowerCase())) return one;
    }
  };
  return async (is, names) => {
    const shas = [...(is.commits ?? []), ...(is.head ? [is.head] : [])];
    // A run that has left the list is still known by the branch the box gave it.
    const named = is.branch?.startsWith(runBranchName("")) ? is.branch.slice(runBranchName("").length) : null;
    const byName = named ? getRun(named) : null;
    const run = runs.find((r) => itself(r.pr, is, names))
      ?? await inThis([...(is.branch ? runs.filter((r) => r.worktree?.branch === is.branch) : []), ...(byName ? [byName] : [])], projectDirectoryOf, names);
    if (run) return { run: run.id, team: run.team?.id ?? null };
    const team = teams.find((b) => itself(b.pr, is, names))
      ?? await inThis(is.branch ? teams.filter((b) => b.pr?.branch === is.branch) : [], (b) => b.directory, names);
    if (team) return { run: null, team: team.id };
    const by = runs.find((r) => r.commit && r.commit.length >= 7 && shas.some((sha) => sha.startsWith(r.commit!)));
    // A worker's commit is its team's, also when the team is on no list any more.
    return !by ? null : by.team ? { run: null, team: by.team.id } : { run: by.id, team: null };
  };
}

/**
 * Add a line for every pull request that is new or has changed since its last
 * one, the ones that left the open list while nobody looked included. A line
 * says what the LIST said; asking by number adds what the list does not hold.
 *
 * Under "standard" the file keeps what the runs list does: beside the open
 * ones and the last week's, the newest HISTORY_LIVE_RUNS_KEPT that ended.
 * Under "everything" nothing goes, and on a nearly full disk nothing is added.
 */
async function keep(reads: readonly RepoRead[], since: number, clears: number): Promise<void> {
  const everything = keepsOlderRuns(await getHistoryPolicy());
  if (everything && isDiskLow(diskSpace())) return;
  const file = prHistoryPath();
  const before = await fs.promises.readFile(file, "utf8").catch((err: NodeJS.ErrnoException) => { if (err.code === "ENOENT") return ""; throw err; });
  const nameNow = new Map(reads.flatMap((r) => r.names.map((name) => [name, r.repo] as const)));
  const old = before.split("\n").flatMap((raw): { raw: string; line: PrHistoryLine }[] => {
    try {
      const line = JSON.parse(raw) as PrHistoryLine;
      if (!line?.repo || !line.number) return [];
      // Its repository has another name on GitHub by now: the line goes on under that one.
      const repo = nameNow.get(line.repo.toLowerCase()) ?? line.repo;
      return [repo === line.repo ? { raw, line } : { raw: JSON.stringify({ ...line, repo }), line: { ...line, repo } }];
    } catch { return []; } // A line the power went out on is no line.
  });
  const last = new Map(old.map(({ line }) => [idOf(line), line]));
  const added: string[] = [];
  let who: ReturnType<typeof madeBy> | null = null;
  // The ones that wait for an answer it did not give come last, for the same reason as in `readByNumber`.
  const waiting = [...store.hung].map((id) => id.slice(0, id.lastIndexOf("#")));
  for (const { repo, names, facts } of [...reads].sort((a, b) => waiting.lastIndexOf(a.repo) - waiting.lastIndexOf(b.repo))) {
    const seen = new Set(facts.map((f) => f.number));
    const due = facts.filter((f) => {
      const was = last.get(idOf(f));
      return was ? changeOf(was) !== changeOf(f) : f.state === "open" || endedAt(f) >= since;
    });
    // Open when last seen and on neither list now: it ended longer ago than this read looked back.
    // So many at a time, each in its turn: one GitHub no longer knows stays among them for good.
    const vanished = [...last.values()].filter((l) => l.repo === repo && l.state === "open" && !seen.has(l.number)).map((l) => l.number).sort((a, b) => a - b);
    const from = store.goneAt.get(repo) ?? 0;
    const gone = [...vanished.filter((n) => n > from), ...vanished.filter((n) => n <= from)].slice(0, 4 * BATCH);
    store.goneAt.set(repo, gone.at(-1) ?? 0);
    // While it is open, the same commit on the same base changed the same lines: they are asked for once.
    const known = (f: Fact) => { const was = last.get(idOf(f)); return f.state === "open" && was && was.head === f.head && was.base === f.base && was.files !== null ? was : null; };
    const { found: read, hung } = await readByNumber(repo, [...due.filter((f) => !known(f)).map((f) => f.number), ...gone]);
    const now = [
      ...due.flatMap((f): Fact[] => {
        const was = known(f), more = read.get(f.number);
        if (was) return [{ ...f, lines: { files: was.files, additions: was.additions, deletions: was.deletions } }];
        // The list has just named it, so no answer by number is a question that failed: the next read asks again.
        if (!more) return [];
        // It may have moved on since the list was read: that is the next read's line, and its numbers are not this one's.
        const same = more.head === f.head && more.base === f.base;
        return [{ ...f, commits: more.commits, ...(same ? { lines: more.lines, checks: f.checks === undefined ? more.checks : f.checks } : {}) }];
      }),
      ...gone.flatMap((n) => read.get(n) ?? []),
    ];
    for (const f of now) {
      const was = last.get(idOf(f));
      if (was && changeOf(was) === changeOf(f)) continue;
      const by = await (who ??= madeBy())(f, names);
      const line: PrHistoryLine = {
        seenAt: new Date().toISOString(), repo, number: f.number, branch: f.branch, base: f.base, head: f.head,
        state: f.state, draft: f.draft, checks: f.checks ?? null, review: f.review,
        createdAt: f.createdAt, mergedAt: f.mergedAt, closedAt: f.closedAt,
        files: f.lines?.files ?? null, additions: f.lines?.additions ?? null, deletions: f.lines?.deletions ?? null,
        run: by ? by.run : was?.run ?? null, team: by ? by.team : was?.team ?? null,
      };
      last.set(idOf(line), line);
      added.push(`${JSON.stringify(line)}\n`);
    }
    // The other repositories would each wait as long: they are the next read's.
    if (hung) break;
  }
  const leaving = new Set(everything ? [] : [...last.values()].filter((l) => l.state !== "open" && endedAt(l) < since)
    .sort((a, b) => endedAt(b) - endedAt(a)).slice(HISTORY_LIVE_RUNS_KEPT).map(idOf));
  // Cleared by the owner since GitHub was asked: what was there does not come back. From here on nothing waits, so no Clear comes in between.
  if (clears !== prHistoryClears()) return;
  // Not the same when the power went out on a line, or a repository has a new name: the file is written anew.
  const whole = old.map(({ raw }) => `${raw}\n`).join("") === before;
  if (leaving.size > 0 || !whole) {
    const tmp = untraced(`${file}.tmp`);
    const kept = [...old.map(({ raw }) => `${raw}\n`), ...added].filter((raw) => !leaving.has(idOf(JSON.parse(raw) as PrHistoryLine)));
    fs.writeFileSync(tmp, kept.join(""), { mode: 0o600 });
    fs.renameSync(tmp, file);
  } else if (added.length > 0) {
    fs.appendFileSync(file, added.join(""), { mode: 0o600 });
    // The mode above is for a file this call made.
    fs.chmodSync(file, 0o600);
  } else return;
  invalidateUsage();
}
