/**
 * The secrets a run was handed, across a web server restart (TASK-3663).
 *
 * A run's secret values and its masking table live in the web server's memory
 * only. A run that outlives a restart in its own scope is taken over by the
 * next server, which reads its log on from where the last one stopped — and
 * read it with an EMPTY table: whatever the run, or the checker judging it,
 * printed from then on reached its progress, its summary and report.md in
 * plain text.
 *
 * The restart is played the way coding-agent-acceptance.test.ts plays it: the
 * runs file and the secret store put back as the last server left them while
 * the run worked, the module's memory forgotten, the boot sweep. The run's
 * process is the one thing that cannot live through the module reset, so its
 * scope is answered for here (`unitActive`) and what it prints after the
 * restart is written into its log by the test — the bytes a live harness
 * would have written there.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { execFileSync } from "child_process";
import { createHash } from "crypto";
import fs from "fs";
import os from "os";
import path from "path";
import { saveEnv } from "@/tests/helpers/env";

vi.setConfig({ testTimeout: 60_000, hookTimeout: 40_000 });

const announceCodingAgent = vi.hoisted(() => vi.fn(async (run: { id: string; status: string }) => { void run; }));
vi.mock("@/lib/coding-agent-notify", () => ({ announceCodingAgent, announceCodingRunToChat: vi.fn(async () => {}), announceAnthropicLimit: vi.fn(async () => {}) }));
vi.mock("@/lib/mem-available", () => ({ memAvailableMb: vi.fn(async () => 8000) }));
vi.mock("@/lib/project-icon", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/project-icon")>()),
  ensureProjectIcon: vi.fn(async () => ({ icon: "skipped", favicon: false })),
}));
/** A settle's commit waits on `commit.hold` when a test sets it: the pause between two turns, held open. It commits as `commit.sha` when a test sets that. */
const commit = vi.hoisted(() => ({ hold: null as null | (() => Promise<void>), sha: null as null | string }));
vi.mock("@/lib/coding-git", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/coding-git")>()),
  commitRunWork: vi.fn(async () => {
    const hold = commit.hold;
    commit.hold = null;
    await hold?.();
    return commit.sha ? { committed: true, sha: commit.sha, initialized: false } : { committed: false, reason: "no_changes" };
  }),
  newestCommitSince: vi.fn(async () => null),
}));
// Awaited by the next spawn's preparation (prepareRunMcp), after its secrets
// were resolved and before a resume shifts its start past the pause.
const mcpPlan = vi.hoisted(() => ({ hold: null as null | (() => Promise<void>) }));
vi.mock("@/lib/project-mcp-servers", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/lib/project-mcp-servers")>();
  return {
    ...real,
    resolveRunMcpPlan: vi.fn(async (project: string | null) => {
      const hold = mcpPlan.hold;
      mcpPlan.hold = null;
      await hold?.();
      // The module of the server that asks: this factory's own copy is the first test's.
      return (await vi.importActual<typeof import("@/lib/project-mcp-servers")>("@/lib/project-mcp-servers")).resolveRunMcpPlan(project);
    }),
  };
});
/** GitHub's auto-merge as a test sets it: not read unless `facts` says, a turn-off answered with `off` and counted. */
const autoMerge = vi.hoisted(() => ({ facts: { error: "not read in this test" } as unknown, off: { ok: true } as unknown, offCalls: 0 }));
vi.mock("@/lib/coding-pr", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/coding-pr")>()),
  // Reached only with the auto-PR switch on: the run's own branch, its pull request opened at the settle, its checks not read here.
  openPullRequest: vi.fn(async () => ({ ok: true, number: 7, url: "https://github.com/o/r/pull/7" })),
  startRunBranch: vi.fn(async ({ runId }: { runId: string }) => ({ ok: true, branch: `clawbox/${runId}`, base: "beta" })),
  readPullRequest: vi.fn(async () => ({ error: "not read in this test" })),
  readAutoMergeFacts: vi.fn(async () => autoMerge.facts),
  disableAutoMerge: vi.fn(async () => {
    autoMerge.offCalls += 1;
    return autoMerge.off;
  }),
}));

/**
 * systemd, as far as this file needs it: a run started here is a plain child
 * (no host scope), and the scope of a run the last server left is up until
 * the test ends it — which is how the run's end reaches the reattach watch.
 * A checker's cleanup waits on `scopes.hold` when a test sets it.
 */
const scopes = vi.hoisted(() => ({ active: new Set<string>(), hold: null as null | Promise<void> }));
vi.mock("@/lib/coding-run-unit", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/coding-run-unit")>()),
  probeSystemdRun: async () => ({ available: false, path: null, detail: "no scopes in this test" }),
  unitActive: async (unit: string) => scopes.active.has(unit),
  findRunScopeUnit: async () => null,
  stopUnit: async (unit: string) => {
    scopes.active.delete(unit);
    await scopes.hold;
    return true;
  },
  unitGone: async (unit: string) => !scopes.active.has(unit),
  runScopesGone: async () => true,
}));

/** A coding machine, for a run placed on one: its `ssh` is a script of the test's. */
const machineStore = vi.hoisted(() => ({ getMachine: vi.fn(), acquireMachine: vi.fn(), releaseMachine: vi.fn(async () => true), sshCommand: vi.fn() }));
vi.mock("@/lib/coding-machines", async (importOriginal) => ({ ...(await importOriginal<typeof import("@/lib/coding-machines")>()), ...machineStore }));

type Lib = typeof import("@/lib/coding-agent");
type Run = NonNullable<ReturnType<Lib["getRun"]>>;

let lib: Lib;
let base: string;
let home: string;
let root: string;
let binDir: string;
let restore: () => void;

const END = "<<<clawbox-entry-end>>>";
const STORED = "stored-deploy-token-0123456789abcdef";
const ONE_RUN = "one-run-token-fedcba9876543210";

const runsFile = () => path.join(root, "data", "coding-agent-runs.json");
const secretsFile = () => path.join(root, "data", "secrets.json");
const streamDir = () => path.join(root, "data", "coding-agent-streams");
const streamLog = (id: string) => path.join(root, "data", "coding-agent-streams", `${id}.jsonl`);
const unitOf = (id: string) => `clawbox-run-${id}-r1.scope`;

function stream(lines: unknown[]): string {
  return `${lines.map((l) => JSON.stringify(l)).join("\n")}\n`;
}
const init = (session: string) => ({ type: "system", subtype: "init", session_id: session, model: "deepseek-v4-flash", permissionMode: "acceptEdits" });
const said = (text: string) => ({ type: "assistant", message: { id: `msg-${text.length}`, content: [{ type: "text", text }] } });
const result = (text: string) => ({ type: "result", subtype: "success", is_error: false, result: text, num_turns: 1 });
const verdict = (evidence: string) => `I ran the checks.\n${JSON.stringify({ checks: [{ id: "c1", result: "pass", evidence }, { id: "c2", result: "pass", evidence: "ran it, as expected" }] })}`;

function turns(kind: "builder" | "checker"): number {
  const file = path.join(base, `${kind}.count`);
  return fs.existsSync(file) ? fs.readFileSync(file, "utf-8").split("\n").filter(Boolean).length : 0;
}

/**
 * The one harness, as coding-agent-acceptance.test.ts has it: a checker's turn
 * is the one whose task opens with "Acceptance check of run-"; turn `n` runs
 * `<kind>-<n>.sh` when there is one and answers `<kind>-<n>.jsonl`.
 */
function installHarness(): void {
  fs.writeFileSync(path.join(binDir, "claude"), "#!/usr/bin/env bash\nexit 0\n", { mode: 0o755 });
  fs.writeFileSync(path.join(binDir, "claude-ds"), [
    "#!/usr/bin/env bash",
    'STDIN="$(head -n 1)"',
    `B=${JSON.stringify(base)}`,
    `printf '%s\\n%s\\n' "$STDIN" '${END}' >> "$B/stdin.log"`,
    'if [[ "$STDIN" == *"Acceptance check of run-"* ]]; then K=checker; else K=builder; fi',
    'echo x >> "$B/$K.count"; N=$(wc -l < "$B/$K.count" | tr -d " ")',
    'if [ -f "$B/$K-$N.sh" ]; then source "$B/$K-$N.sh"; fi',
    'if [ -f "$B/$K-$N.jsonl" ]; then cat "$B/$K-$N.jsonl"; else cat "$B/$K.jsonl"; fi',
    "exit 0",
  ].join("\n"), { mode: 0o755 });
  fs.writeFileSync(path.join(base, "builder.jsonl"), stream([init("sess-builder"), result("Done.")]));
  fs.writeFileSync(path.join(base, "checker.jsonl"), stream([init("sess-checker"), result("I could not decide.")]));
}

/** Turn `n` of `kind` waits — bounded, 30 s — so its run is live when the "server" goes. */
function hold(kind: "builder" | "checker", n: number): void {
  const gate = path.join(base, `release-${kind}-${n}`);
  fs.writeFileSync(path.join(base, `${kind}-${n}.sh`), `for i in $(seq 1 600); do [ -f ${JSON.stringify(gate)} ] && break; sleep 0.05; done\n`);
}

/** As `hold`, for builder turn 1 — which first says its session, so its record has one to carry on in. */
function holdAfterInit(): void {
  hold("builder", 1);
  const wait = fs.readFileSync(path.join(base, "builder-1.sh"), "utf-8");
  fs.writeFileSync(path.join(base, "builder-1.sh"), `printf '%s\\n' '${JSON.stringify(init("sess-builder"))}'\n${wait}`);
}

function writeConfig(cfg: Record<string, unknown>): void {
  fs.mkdirSync(path.join(root, "data"), { recursive: true });
  fs.writeFileSync(path.join(root, "data", "config.json"), JSON.stringify({ clawai_token: "claw_test_token", coding_agent_enabled: true, coding_agent_review_rounds: 0, ...cfg }), "utf-8");
}

function makeProject(id: string): string {
  const dir = path.join(root, "data", "code-projects", id);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "project.json"), JSON.stringify({ projectId: id, name: id }));
  fs.writeFileSync(path.join(dir, "index.html"), "<html></html>");
  return dir;
}

const GIVEN = [
  { text: "npm test passes", evidence: "test" },
  { text: "GET /health answers 200", evidence: "command" },
];

type DiskRun = Record<string, unknown> & { id: string };
const onDisk = (): DiskRun[] => (fs.existsSync(runsFile()) ? JSON.parse(fs.readFileSync(runsFile(), "utf-8")) as DiskRun[] : []);

/** What the server leaves on disk while `id` works: its record live, with its secret names on it. */
async function leftOnDisk(id: string, live: (r: DiskRun) => boolean): Promise<{ runs: DiskRun[]; secrets: string }> {
  let runs: DiskRun[] = [];
  await vi.waitFor(() => {
    runs = onDisk();
    const run = runs.find((r) => r.id === id);
    expect(run && live(run)).toBe(true);
  }, { timeout: 20_000, interval: 20 });
  return { runs, secrets: fs.readFileSync(secretsFile(), "utf-8") };
}

/** The files beside a run's logs — its MCP config, its sealed credentials — as they lie while it works: a real restart leaves them, this one's settle takes them. */
function streamFiles(): Record<string, string> {
  const names = fs.existsSync(streamDir()) ? fs.readdirSync(streamDir()).filter((n) => !/\.(jsonl|err)$/.test(n)) : [];
  return Object.fromEntries(names.filter((n) => fs.statSync(path.join(streamDir(), n)).isFile()).map((n) => [n, fs.readFileSync(path.join(streamDir(), n), "utf-8")]));
}
function putBackStreamFiles(files: Record<string, string>): void {
  fs.mkdirSync(streamDir(), { recursive: true });
  for (const [name, text] of Object.entries(files)) fs.writeFileSync(path.join(streamDir(), name), text, { mode: 0o600 });
}

/**
 * The restart: this server's memory gone (its tables, its redaction table,
 * the values kept for a checker), the runs file and the secret store exactly
 * as `left` caught them with `live`'s run in a scope that is still up, then
 * the boot sweep.
 */
async function restart(left: { runs: DiskRun[]; secrets: string; files?: Record<string, string> }, live: string): Promise<void> {
  await lib._resetCodingAgentStateForTests();
  scopes.active.add(unitOf(live));
  fs.writeFileSync(runsFile(), JSON.stringify(left.runs.map((r) => (r.id === live ? { ...r, status: "running", unit: unitOf(live), pgid: null, streamOffset: 0 } : r))));
  fs.writeFileSync(secretsFile(), left.secrets);
  fs.rmSync(streamLog(live), { force: true });
  if (left.files) {
    for (const name of Object.keys(streamFiles())) fs.rmSync(path.join(streamDir(), name));
    putBackStreamFiles(left.files);
  }
  // Forgotten again: the drain above may have read the files back in.
  await lib._resetCodingAgentStateForTests();
  vi.resetModules();
  lib = await import("@/lib/coding-agent");
  expect(await lib.reconcileAfterRestart()).toBe(0);
  expect(lib.getRun(live)?.status).toBe("running");
}

/** What the live run prints after the restart, then its end: its harness exits and its scope goes. */
async function printsThenEnds(id: string, lines: unknown[]): Promise<void> {
  fs.mkdirSync(path.dirname(streamLog(id)), { recursive: true });
  const text = stream(lines);
  fs.writeFileSync(streamLog(id), text);
  // Taken in by this server — read, or passed over unread — before the end.
  await vi.waitFor(() => expect(lib.getRun(id)?.streamOffset).toBe(Buffer.byteLength(text)), { timeout: 10_000, interval: 20 });
  scopes.active.delete(unitOf(id));
}

async function settled(id: string): Promise<Run> {
  const quiet = () => vi.waitFor(() => {
    const run = lib.getRun(id);
    expect(["running", "queued"].includes(run?.status ?? "running")).toBe(false);
    expect(["checking", "fixing"].includes(run?.acceptance?.state ?? "")).toBe(false);
    expect(lib.listRuns().some((r) => r.status === "running")).toBe(false);
  }, { timeout: 40_000, interval: 50 });
  await quiet();
  // Its settle can still be on the way to a checker the record does not show yet: that one is waited for too.
  expect(await lib.waitForRunSettled(id, 20_000)).toBe(true);
  await quiet();
  const checker = lib.getRun(id)?.acceptance?.checkerRunId;
  if (checker) expect(await lib.waitForRunSettled(checker, 20_000)).toBe(true);
  expect(await lib.waitForRunSettled(id, 20_000)).toBe(true);
  return lib.getRun(id)!;
}

/** Everything the box keeps of a run that a reader can reach: its record, and its report. `reported`: the case speaks of the report, so there is one. */
async function kept(id: string, reported = false): Promise<string> {
  const { artifactsDir } = await import("@/lib/coding-agent-artifacts");
  const report = path.join(artifactsDir(id), "report.md");
  if (reported) expect(fs.existsSync(report)).toBe(true);
  return `${JSON.stringify(lib.getRun(id))}\n${fs.existsSync(report) ? fs.readFileSync(report, "utf-8") : ""}`;
}

/**
 * A run held by `holdAfterInit`: the first server after the restart cannot
 * read the store, so what it prints — a write among it — is passed over
 * unread; the next server can, and reads on from after that gap, where the
 * run printed `after` and ended. Answers the run settled.
 */
async function readOnAfterGap(id: string, after: unknown[], turn = 1): Promise<Run> {
  const left = await leftOnDisk(id, (r) => r.status === "running" && r.sessionId === "sess-builder" && Array.isArray(r.secretNames) && (r.secretNames as string[]).includes("DEPLOY_TOKEN") && turns("builder") === turn);
  await restart({ runs: left.runs, secrets: "not json" }, id);
  expect(lib.getRun(id)?.progress).toContain("The web server restarted without every secret value this run holds, so the rest of its output is not read");
  const unread = stream([
    { type: "assistant", message: { content: [{ type: "tool_use", id: "w-1", name: "Write", input: { file_path: path.join(root, "data", "code-projects", "site", "token.txt") } }] } },
    { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "w-1", content: "ok" }] } },
  ]);
  fs.mkdirSync(path.dirname(streamLog(id)), { recursive: true });
  fs.writeFileSync(streamLog(id), unread);
  const passed = await leftOnDisk(id, (r) => r.status === "running" && r.streamOffset === Buffer.byteLength(unread));

  await lib._resetCodingAgentStateForTests();
  scopes.active.clear();
  fs.writeFileSync(runsFile(), JSON.stringify(passed.runs.map((r) => (r.id === id ? { ...r, status: "running", unit: unitOf(id), pgid: null } : r))));
  fs.writeFileSync(secretsFile(), left.secrets);
  fs.writeFileSync(streamLog(id), unread + stream(after));
  await lib._resetCodingAgentStateForTests();
  vi.resetModules();
  lib = await import("@/lib/coding-agent");
  expect(await lib.reconcileAfterRestart()).toBe(1);
  return settled(id);
}

/** Two Anthropic accounts in the pool, the run's first and one it could be carried on to. */
async function twoAccounts(): Promise<{ work: string; personal: string }> {
  const pool = await import("@/lib/anthropic-accounts");
  const work = await pool.addApiKeyAccount({ label: "Work", key: "sk-ant-api03-account-A-work-000000000000" });
  const personal = await pool.addApiKeyAccount({ label: "Personal", key: "sk-ant-api03-account-B-personal-111111111" });
  return { work: work.id, personal: personal.id };
}

async function withSecrets(oneRun: boolean): Promise<void> {
  writeConfig({ coding_agent_inject_secrets: true });
  const secrets = await import("@/lib/project-secrets");
  secrets._resetSecretKeyCacheForTests();
  await secrets.setSecret({ name: "DEPLOY_TOKEN", value: STORED, scope: "site", inject: true });
  if (oneRun) {
    // Borrowed for one run: the copy is claimed by the run that resolves it and
    // stays in the store, under that run, while it lives.
    await secrets.importSecret({ name: "ONE_RUN_TOKEN", value: ONE_RUN, scope: "site", source: "hermes", expiresAt: "run" });
    await secrets.setSecretInject({ name: "ONE_RUN_TOKEN", scope: "site", inject: true });
  }
}

/** A project of its own repository, one commit on `main`, with DEPLOY_TOKEN stored for it and injection on. */
async function shopRepository(): Promise<{ dir: string; git: (cwd: string, ...args: string[]) => string }> {
  const env = { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@x", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@x" };
  const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", env }).trim();
  writeConfig({ coding_agent_inject_secrets: true });
  const secrets = await import("@/lib/project-secrets");
  secrets._resetSecretKeyCacheForTests();
  await secrets.setSecret({ name: "DEPLOY_TOKEN", value: STORED, scope: "shop", inject: true });
  const dir = path.join(home, "Projects", "shop");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "README.md"), "# shop\n");
  git(dir, "init", "--quiet", "-b", "main");
  git(dir, "add", "-A");
  git(dir, "commit", "--quiet", "-m", "first");
  return { dir, git };
}

beforeEach(async () => {
  restore = saveEnv("HOME", "CLAWBOX_ROOT", "USER", "LOGNAME", "SESSION_SECRET", "CLAWBOX_MCP_TOKEN", "CLAWBOX_EDITION", "OPENCLAW_HOME", "OPENCLAW_CONFIG_PATH");
  base = fs.mkdtempSync(path.join(os.tmpdir(), "coding-restart-secrets-"));
  home = path.join(base, "home");
  root = path.join(home, "clawbox");
  binDir = path.join(home, ".local", "bin");
  fs.mkdirSync(binDir, { recursive: true });
  process.env.HOME = home;
  process.env.CLAWBOX_ROOT = root;
  process.env.SESSION_SECRET = "the-web-servers-secret";
  process.env.CLAWBOX_MCP_TOKEN = "the-mcp-bearer-token-value";
  scopes.active.clear();
  writeConfig({});
  vi.resetModules();
  lib = await import("@/lib/coding-agent");
  makeProject("site");
  installHarness();
});

afterEach(async () => {
  for (const gate of ["builder-1", "checker-1"]) {
    try { fs.writeFileSync(path.join(base, `release-${gate}`), ""); } catch { /* the folder is already gone */ }
  }
  await lib._resetCodingAgentStateForTests();
  scopes.active.clear();
  scopes.hold = null;
  commit.hold = null;
  commit.sha = null;
  mcpPlan.hold = null;
  Object.assign(autoMerge, { facts: { error: "not read in this test" }, off: { ok: true }, offCalls: 0 });
  restore();
  announceCodingAgent.mockClear();
  fs.rmSync(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
});

describe("a web server restart under a live builder", () => {
  it("still takes the name it was asked for, when it had said nothing before the restart (TASK-4089)", async () => {
    makeProject("site");
    hold("builder", 1);
    if (!fs.existsSync(secretsFile())) fs.writeFileSync(secretsFile(), "{}");
    const started = await lib.startRun({ task: "build", projectId: "site", source: "owner" });
    const left = await leftOnDisk(started.id, (r) => r.status === "running" && r.nameAsked === true && turns("builder") === 1);
    await restart(left, started.id);
    await printsThenEnds(started.id, [init("sess-builder"), said("Title: The shop opens\nSubtitle: People can buy\n\nI start with the basket."), result("The basket works.")]);
    const done = await settled(started.id);
    expect(done).toMatchObject({ title: "The shop opens", subtitle: "People can buy", summary: "The basket works." });
    expect(done.nameAsked).toBeUndefined();
    expect(done.progress).toContain("I start with the basket.");
    expect(done.progress.join("\n")).not.toContain("Title:");
  });

  it("keeps the lines it named itself with out of its result, when the restart came in between (TASK-4089)", async () => {
    makeProject("site");
    hold("builder", 1);
    if (!fs.existsSync(secretsFile())) fs.writeFileSync(secretsFile(), "{}");
    const started = await lib.startRun({ task: "build", projectId: "site", source: "owner" });
    const left = await leftOnDisk(started.id, (r) => r.status === "running" && r.nameAsked === true && turns("builder") === 1);
    // As an earlier server left it, which had read the first message; that message is also the result.
    const OPENING = "Title: The shop opens\nSubtitle: People can buy\n\nThe basket works.";
    const runs = left.runs.map((r) => (r.id === started.id ? { ...r, title: "The shop opens", subtitle: "People can buy", nameAsked: createHash("sha256").update(OPENING).digest("hex").slice(0, 16) } : r));
    await restart({ ...left, runs }, started.id);
    await printsThenEnds(started.id, [init("sess-builder"), result(OPENING)]);
    const done = await settled(started.id);
    expect(done).toMatchObject({ title: "The shop opens", summary: "The basket works." });
    expect(await kept(started.id)).not.toContain("Title:");
  });

  it("puts a stored secret back before a line is read: what the builder and then its checker print is masked in progress, summary and report.md", async () => {
    await withSecrets(false);
    hold("builder", 1);
    fs.writeFileSync(path.join(base, "checker-1.jsonl"), stream([init("sess-checker-1"), said(`token.txt holds ${STORED}`), result(verdict(`token.txt holds ${STORED}`))]));
    const started = await lib.startRun({ task: "build", projectId: "site", source: "owner", acceptance: GIVEN });
    const left = await leftOnDisk(started.id, (r) => r.status === "running" && Array.isArray(r.secretNames) && (r.secretNames as string[]).includes("DEPLOY_TOKEN") && turns("builder") === 1);

    await restart(left, started.id);
    await printsThenEnds(started.id, [
      init("sess-builder"),
      said(`I put ${STORED} in token.txt`),
      result(`Done. The deploy token is ${STORED}.`),
    ]);
    const done = await settled(started.id);

    // The builder: read after the restart, and masked.
    expect(done.status).toBe("completed");
    expect(done.summary).toContain("<secret:DEPLOY_TOKEN>");
    expect(await kept(started.id, true)).not.toContain(STORED);
    // Its checker, started by this server: its answer read, and masked.
    expect(turns("checker")).toBe(1);
    const checkerId = done.acceptance!.checkerRunId!;
    expect(done.acceptance?.state).toBe("passed");
    expect(done.acceptance?.results.find((r) => r.id === "c1")?.evidence).toContain("<secret:DEPLOY_TOKEN>");
    expect(await kept(checkerId, true)).not.toContain(STORED);
    expect(await kept(started.id, true)).not.toContain(STORED);
  });

  it("fails closed for a one-run secret: nothing the builder prints after the restart is read, the record says so, and no checker reads its work", async () => {
    await withSecrets(true);
    hold("builder", 1);
    fs.writeFileSync(path.join(base, "checker-1.jsonl"), stream([init("sess-checker-1"), said(`I saw ${ONE_RUN} and ${STORED}`), result(verdict(`token.txt holds ${ONE_RUN} and ${STORED}`))]));
    const started = await lib.startRun({ task: "build", projectId: "site", source: "owner", acceptance: GIVEN });
    const left = await leftOnDisk(started.id, (r) => r.status === "running" && Array.isArray(r.secretNames) && (r.secretNames as string[]).includes("ONE_RUN_TOKEN") && turns("builder") === 1);
    // The one-run copy is in the store, claimed by this run — and still never read back.
    expect(left.secrets).toContain(started.id);

    await restart(left, started.id);
    const line = "The web server restarted without every secret value this run holds, so the rest of its output is not read";
    expect(lib.getRun(started.id)?.progress).toContain(line);
    await printsThenEnds(started.id, [
      init("sess-builder"),
      said(`I put ${ONE_RUN} and ${STORED} in token.txt`),
      result(`Done. The tokens are ${ONE_RUN} and ${STORED}.`),
    ]);
    const done = await settled(started.id);

    expect(done.status).toBe("failed");
    expect(done.summary).toBeNull();
    expect(done.error).toMatch(/the rest of its output was not read/);
    expect(done.progress).toContain(line);
    for (const id of [started.id, done.acceptance?.checkerRunId].filter((x): x is string => typeof x === "string")) {
      const text = await kept(id);
      expect(text).not.toContain(ONE_RUN);
      expect(text).not.toContain(STORED);
    }
    // Its ending is not known, so its checks are not looked at.
    expect(turns("checker")).toBe(0);
    expect(done.acceptance?.state).toBe("unchecked");
  });

  it("keeps on its record that its output was passed over: a later restart that can read its values back does not report it lost", async () => {
    await withSecrets(false);
    hold("builder", 1);
    const started = await lib.startRun({ task: "build", projectId: "site", source: "owner" });
    const left = await leftOnDisk(started.id, (r) => r.status === "running" && Array.isArray(r.secretNames) && (r.secretNames as string[]).includes("DEPLOY_TOKEN") && turns("builder") === 1);

    // The first restart cannot read the store (a passing fault): what the run prints, its closing result too, is passed over.
    await restart({ runs: left.runs, secrets: "not json" }, started.id);
    expect(lib.getRun(started.id)?.progress).toContain("The web server restarted without every secret value this run holds, so the rest of its output is not read");
    const text = stream([init("sess-builder"), said(`I put ${STORED} in token.txt`), result(`Done. The deploy token is ${STORED}.`)]);
    fs.mkdirSync(path.dirname(streamLog(started.id)), { recursive: true });
    fs.writeFileSync(streamLog(started.id), text);
    const passed = await leftOnDisk(started.id, (r) => r.status === "running" && r.streamOffset === Buffer.byteLength(text));

    // That server goes too before the run's end reaches it; the next one reads the store, and the run's scope is gone.
    await lib._resetCodingAgentStateForTests();
    scopes.active.clear();
    fs.writeFileSync(runsFile(), JSON.stringify(passed.runs.map((r) => (r.id === started.id ? { ...r, status: "running", unit: unitOf(started.id), pgid: null } : r))));
    fs.writeFileSync(secretsFile(), left.secrets);
    fs.writeFileSync(streamLog(started.id), text);
    await lib._resetCodingAgentStateForTests();
    vi.resetModules();
    lib = await import("@/lib/coding-agent");
    expect(await lib.reconcileAfterRestart()).toBe(1);
    const done = await settled(started.id);

    expect(done.status).toBe("failed");
    expect(done.error).toMatch(/the rest of its output was not read/);
    expect(await kept(started.id)).not.toContain(STORED);
  });

  it("keeps the mark on its record when it ended before a restart that cannot read its values back: its log is not read", async () => {
    await withSecrets(false);
    hold("builder", 1);
    const started = await lib.startRun({ task: "build", projectId: "site", source: "owner" });
    const left = await leftOnDisk(started.id, (r) => r.status === "running" && Array.isArray(r.secretNames) && (r.secretNames as string[]).includes("DEPLOY_TOKEN") && turns("builder") === 1);

    // The run ends while no server watches; the next one cannot read the store, and the run's scope is gone.
    await lib._resetCodingAgentStateForTests();
    scopes.active.clear();
    fs.writeFileSync(runsFile(), JSON.stringify(left.runs.map((r) => (r.id === started.id ? { ...r, status: "running", unit: unitOf(started.id), pgid: null, streamOffset: 0 } : r))));
    fs.writeFileSync(secretsFile(), "not json");
    fs.mkdirSync(path.dirname(streamLog(started.id)), { recursive: true });
    fs.writeFileSync(streamLog(started.id), stream([init("sess-builder"), said(`I put ${STORED} in token.txt`), result(`Done. The deploy token is ${STORED}.`)]));
    await lib._resetCodingAgentStateForTests();
    vi.resetModules();
    lib = await import("@/lib/coding-agent");
    expect(await lib.reconcileAfterRestart()).toBe(1);
    const done = await settled(started.id);

    expect(done.status).toBe("failed");
    expect(done.error).toMatch(/the rest of its output was not read/);
    expect(await kept(started.id)).not.toContain(STORED);
    // The same mark the live reattach leaves (passOverStream), where the steps after the settle read it.
    expect(onDisk().find((r) => r.id === started.id)?.outputUnread).toBe(true);
  });

  it("is never retried automatically once its output was passed over: a later server that reads a transient failure after the gap leaves it failed", async () => {
    await withSecrets(false);
    hold("builder", 1);
    const started = await lib.startRun({ task: "build", projectId: "site", source: "owner" });
    const left = await leftOnDisk(started.id, (r) => r.status === "running" && Array.isArray(r.secretNames) && (r.secretNames as string[]).includes("DEPLOY_TOKEN") && turns("builder") === 1);

    // The first restart cannot read the store: what the run prints — a write among it — is passed over unread.
    await restart({ runs: left.runs, secrets: "not json" }, started.id);
    const unread = stream([
      init("sess-builder"),
      { type: "assistant", message: { content: [{ type: "tool_use", id: "w-1", name: "Write", input: { file_path: path.join(root, "data", "code-projects", "site", "token.txt") } }] } },
      { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "w-1", content: "ok" }] } },
    ]);
    fs.mkdirSync(path.dirname(streamLog(started.id)), { recursive: true });
    fs.writeFileSync(streamLog(started.id), unread);
    const passed = await leftOnDisk(started.id, (r) => r.status === "running" && r.streamOffset === Buffer.byteLength(unread));

    // The next server reads the store, and finds after the gap the run's closing result: an upstream blink.
    await lib._resetCodingAgentStateForTests();
    scopes.active.clear();
    fs.writeFileSync(runsFile(), JSON.stringify(passed.runs.map((r) => (r.id === started.id ? { ...r, status: "running", unit: unitOf(started.id), pgid: null } : r))));
    fs.writeFileSync(secretsFile(), left.secrets);
    fs.writeFileSync(streamLog(started.id), unread + stream([{ type: "result", subtype: "error_during_execution", is_error: true, result: "API Error: 503 Service Unavailable", num_turns: 1 }]));
    await lib._resetCodingAgentStateForTests();
    vi.resetModules();
    lib = await import("@/lib/coding-agent");
    expect(await lib.reconcileAfterRestart()).toBe(1);
    const done = await settled(started.id);

    // What the unread part did is not known, so it is not repeated: failed with its own error, no second attempt.
    expect(done.status).toBe("failed");
    expect(done.error).toMatch(/503/);
    expect(done.retries).toBe(0);
    expect(turns("builder")).toBe(1);
  });

  it("takes no automatic retry with values read back while the owner's injection switch is off: they mask its log, and no new process gets them", async () => {
    await withSecrets(false);
    hold("builder", 1);
    const started = await lib.startRun({ task: "build", projectId: "site", source: "owner" });
    const left = await leftOnDisk(started.id, (r) => r.status === "running" && Array.isArray(r.secretNames) && (r.secretNames as string[]).includes("DEPLOY_TOKEN") && turns("builder") === 1);
    // The owner switches injection off while the run works; then the web server restarts.
    writeConfig({ coding_agent_inject_secrets: false });
    await restart(left, started.id);
    await printsThenEnds(started.id, [said(`token is ${STORED}`), { type: "result", subtype: "error_during_execution", is_error: true, result: "API Error: 503 Service Unavailable", num_turns: 1 }]);
    const done = await settled(started.id);

    expect(done.status).toBe("failed");
    expect(done.error).toMatch(/503/);
    expect(done.retries).toBe(0);
    expect(turns("builder")).toBe(1);
    expect(await kept(started.id)).not.toContain(STORED);
  });

  it("still takes its automatic retry with values read back while the switch is on: the retry is handed them, and its log is masked", async () => {
    await withSecrets(false);
    hold("builder", 1);
    fs.writeFileSync(path.join(base, "builder-2.sh"), `printf '%s' "\${DEPLOY_TOKEN:-none}" > ${JSON.stringify(path.join(base, "retry-env"))}\n`);
    const started = await lib.startRun({ task: "build", projectId: "site", source: "owner" });
    const left = await leftOnDisk(started.id, (r) => r.status === "running" && Array.isArray(r.secretNames) && (r.secretNames as string[]).includes("DEPLOY_TOKEN") && turns("builder") === 1);
    await restart(left, started.id);
    await printsThenEnds(started.id, [said(`token is ${STORED}`), { type: "result", subtype: "error_during_execution", is_error: true, result: "API Error: 503 Service Unavailable", num_turns: 1 }]);
    const done = await settled(started.id);

    expect(done.retries).toBe(1);
    expect(turns("builder")).toBe(2);
    expect(done.status).toBe("completed");
    expect(fs.readFileSync(path.join(base, "retry-env"), "utf-8")).toBe(STORED);
    expect(await kept(started.id)).not.toContain(STORED);
  });

  it("is never carried on past an outgrown context window once its output was passed over: a later server that reads the refusal after the gap leaves it failed", async () => {
    await withSecrets(false);
    holdAfterInit();
    const started = await lib.startRun({ task: "build", projectId: "site", source: "owner" });
    const outgrown = "API Error: 400 This model's maximum context length is 1048576 tokens. However, you requested 1049351 tokens (1017351 in the messages, 32000 in the completion). Please reduce the length of the messages or completion.";
    const done = await readOnAfterGap(started.id, [{ type: "result", subtype: "success", is_error: true, result: outgrown, num_turns: 1 }]);

    // What the unread part did is not known, so the session is not carried on: failed with the provider's words.
    expect(done.status).toBe("failed");
    expect(done.error).toContain("maximum context length is 1048576 tokens");
    expect(done.contextRecoveries ?? 0).toBe(0);
    expect(turns("builder")).toBe(1);
  });

  it("is never carried on to another Anthropic account once its output was passed over: a later server that reads the account's limit after the gap leaves it failed", async () => {
    await withSecrets(false);
    const { work } = await twoAccounts();
    holdAfterInit();
    const started = await lib.startRun({ task: "build", projectId: "site", source: "owner", provider: "anthropic" });
    expect(started.anthropicAccount).toBe(work);
    const limit = "You've hit your session limit · resets 10:50pm";
    const done = await readOnAfterGap(started.id, [
      { type: "assistant", error: "rate_limit", message: { model: "<synthetic>", content: [{ type: "text", text: limit }] } },
      { type: "result", subtype: "success", is_error: true, result: limit, num_turns: 1 },
    ]);

    // Neither moved to the second account nor paused for the box to resume at the reset: failed with the limit's words.
    expect(done.status).toBe("failed");
    expect(done.error).toContain(limit);
    expect(done.anthropicAccount).toBe(work);
    expect(done.accountSwitches).toEqual([]);
    expect(turns("builder")).toBe(1);
  });

  it("is never moved to another Anthropic account by a swap while its output is passed over: it ends failed as the unread run it is", async () => {
    await withSecrets(false);
    const { work } = await twoAccounts();
    holdAfterInit();
    const started = await lib.startRun({ task: "build", projectId: "site", source: "owner", provider: "anthropic" });
    const left = await leftOnDisk(started.id, (r) => r.status === "running" && r.sessionId === "sess-builder" && Array.isArray(r.secretNames) && (r.secretNames as string[]).includes("DEPLOY_TOKEN") && turns("builder") === 1);
    await restart({ runs: left.runs, secrets: "not json" }, started.id);
    expect(lib.getRun(started.id)?.progress).toContain("The web server restarted without every secret value this run holds, so the rest of its output is not read");

    // The chat hits the weekly limit on the run's account: the swap moves live runs off it.
    await lib.armAnthropicAccounts();
    await (await import("@/lib/anthropic-accounts")).markLimited(work, Date.now() + 60 * 60_000, "weekly", { source: "chat" });
    const done = await settled(started.id);

    expect(done.status).toBe("failed");
    expect(done.error).toMatch(/the rest of its output was not read/);
    expect(done.anthropicAccount).toBe(work);
    expect(done.accountSwitches).toEqual([]);
    expect(turns("builder")).toBe(1);
  });

  it("is not ended by an account swap while it holds values read back with the injection switch off: it works on and ends on its own account", async () => {
    await withSecrets(false);
    const { work } = await twoAccounts();
    holdAfterInit();
    const started = await lib.startRun({ task: "build", projectId: "site", source: "owner", provider: "anthropic" });
    const left = await leftOnDisk(started.id, (r) => r.status === "running" && r.sessionId === "sess-builder" && Array.isArray(r.secretNames) && (r.secretNames as string[]).includes("DEPLOY_TOKEN") && turns("builder") === 1);
    // The switch alone: the config also holds the two accounts.
    await (await import("@/lib/project-secrets")).setInjectSecrets(false);
    await restart(left, started.id);

    await lib.armAnthropicAccounts();
    await (await import("@/lib/anthropic-accounts")).markLimited(work, Date.now() + 60 * 60_000, "weekly", { source: "chat" });
    await new Promise((r) => setTimeout(r, 1000));
    // Not ended for a move it would not get: its scope is still up.
    expect(scopes.active.has(unitOf(started.id))).toBe(true);
    expect(lib.getRun(started.id)?.status).toBe("running");
    await printsThenEnds(started.id, [said(`token is ${STORED}`), result("Done.")]);
    const done = await settled(started.id);

    expect(done.status).toBe("completed");
    expect(done.anthropicAccount).toBe(work);
    expect(done.accountSwitches).toEqual([]);
    expect(turns("builder")).toBe(1);
    expect(await kept(started.id)).not.toContain(STORED);
  });

  it("starts no review pass or checker once its output was passed over: a later server that reads its success after the gap keeps it completed, its checks not run and the mark on its record", async () => {
    await withSecrets(false);
    writeConfig({ coding_agent_inject_secrets: true, coding_agent_review_pass: true });
    holdAfterInit();
    fs.writeFileSync(path.join(base, "checker-1.jsonl"), stream([init("sess-checker-1"), result(verdict("ran it, as expected"))]));
    const started = await lib.startRun({ task: "build", projectId: "site", source: "owner", acceptance: GIVEN });
    const done = await readOnAfterGap(started.id, [
      { type: "assistant", message: { content: [{ type: "tool_use", id: "w-2", name: "Write", input: { file_path: path.join(root, "data", "code-projects", "site", "index.html") } }] } },
      { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "w-2", content: "ok" }] } },
      result("Done."),
    ]);

    // What it was seen to end with stands...
    expect(done.status).toBe("completed");
    // ...but nothing carries it on: no review pass, no checker, no further turn in its session.
    expect(turns("builder")).toBe(1);
    expect(turns("checker")).toBe(0);
    expect(lib.listRuns().map((r) => r.id)).toEqual([started.id]);
    expect(done.acceptance?.state).toBe("unchecked");
    expect(done.acceptance?.note).toMatch(/the rest of its output was not read/);
    expect(onDisk().find((r) => r.id === started.id)?.outputUnread).toBe(true);
    // The owner is still told.
    expect(announceCodingAgent).toHaveBeenCalledWith(expect.objectContaining({ id: started.id, status: "completed" }));
  });

  it("carries a review pass that was due as refused once its output was passed over: its pull request is never read as reviewed", async () => {
    await withSecrets(false);
    writeConfig({ coding_agent_inject_secrets: true, coding_agent_review_pass: true, coding_agent_auto_pr: true });
    commit.sha = "abc1234";
    holdAfterInit();
    const started = await lib.startRun({ task: "build", projectId: "site", source: "owner" });
    expect(started.pr?.phase).toBe("opening");
    const done = await readOnAfterGap(started.id, [
      { type: "assistant", message: { content: [{ type: "tool_use", id: "w-2", name: "Write", input: { file_path: path.join(root, "data", "code-projects", "site", "index.html") } }] } },
      { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "w-2", content: "ok" }] } },
      result("Done."),
    ]);

    expect(done.status).toBe("completed");
    // No review pass is started...
    expect(turns("builder")).toBe(1);
    expect(lib.listRuns().map((r) => r.id)).toEqual([started.id]);
    // ...and its pull request holds the pass as due and not run: no verdict, never a pass to merge on.
    expect(done.pr?.number).toBe(7);
    expect(done.pr?.reviewOk).toBe(false);
  });

  it("opens its pull request as not reviewed when the review pass's own output was passed over: a pass read on to its success after the gap is no verdict", async () => {
    await withSecrets(false);
    writeConfig({ coding_agent_inject_secrets: true, coding_agent_review_pass: true, coding_agent_auto_pr: true });
    commit.sha = "abc1234";
    // Turn 1, the builder, writes a file, so a review pass is due; turn 2, the pass, says its session and waits.
    fs.writeFileSync(path.join(base, "builder-1.jsonl"), stream([
      init("sess-builder"),
      { type: "assistant", message: { content: [{ type: "tool_use", id: "w-1", name: "Write", input: { file_path: path.join(root, "data", "code-projects", "site", "index.html") } }] } },
      { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "w-1", content: "ok" }] } },
      result("Done."),
    ]));
    hold("builder", 2);
    const wait = fs.readFileSync(path.join(base, "builder-2.sh"), "utf-8");
    fs.writeFileSync(path.join(base, "builder-2.sh"), `printf '%s\\n' '${JSON.stringify(init("sess-builder"))}'\n${wait}`);
    const started = await lib.startRun({ task: "build", projectId: "site", source: "owner" });
    let passId = "";
    await vi.waitFor(() => {
      passId = lib.listRuns().find((r) => r.reviewOf === started.id)?.id ?? "";
      expect(passId).not.toBe("");
    }, { timeout: 20_000, interval: 20 });

    const pass = await readOnAfterGap(passId, [result("Reviewed: nothing to change.")], 2);

    expect(pass.status).toBe("completed");
    expect(pass.outputUnread).toBe(true);
    const origin = lib.getRun(started.id);
    expect(origin?.pr?.number).toBe(7);
    expect(origin?.pr?.reviewOk).toBe(false);
  });

  it("fails closed for a record with no scopes on it (from before they were kept) whose project entry was removed since: the box's entry of that name never stands in", async () => {
    await withSecrets(false);
    const secrets = await import("@/lib/project-secrets");
    await secrets.setSecret({ name: "DEPLOY_TOKEN", value: "box-wide-deploy-token-0011223344", scope: secrets.BOX_SCOPE, inject: true });
    hold("builder", 1);
    const started = await lib.startRun({ task: "build", projectId: "site", source: "owner" });
    const holds = (r: DiskRun) => r.status === "running" && Array.isArray(r.secretNames) && (r.secretNames as string[]).includes("DEPLOY_TOKEN") && turns("builder") === 1;
    await leftOnDisk(started.id, holds);
    await secrets.deleteSecret({ name: "DEPLOY_TOKEN", scope: "site" });
    const left = await leftOnDisk(started.id, holds);
    left.runs = left.runs.map((r) => Object.fromEntries(Object.entries(r).filter(([k]) => k !== "secretScopes")) as DiskRun);

    await restart(left, started.id);
    expect(lib.getRun(started.id)?.progress).toContain("The web server restarted without every secret value this run holds, so the rest of its output is not read");
    await printsThenEnds(started.id, [init("sess-builder"), said(`I put ${STORED} in token.txt`), result(`Done. The deploy token is ${STORED}.`)]);
    const done = await settled(started.id);

    expect(done.status).toBe("failed");
    expect(done.error).toMatch(/the rest of its output was not read/);
    expect(await kept(started.id)).not.toContain(STORED);
  });

  it("fails closed for a folder run's record with no scopes on it once the owner's project folder moved: a box entry from before the run neither masks it nor reaches an automatic retry", async () => {
    const BOX_VALUE = "box-wide-deploy-token-0011223344";
    writeConfig({ coding_agent_inject_secrets: true });
    const secrets = await import("@/lib/project-secrets");
    secrets._resetSecretKeyCacheForTests();
    await secrets.setSecret({ name: "DEPLOY_TOKEN", value: BOX_VALUE, scope: secrets.BOX_SCOPE, inject: true });
    await secrets.setSecret({ name: "DEPLOY_TOKEN", value: STORED, scope: "shop", inject: true });
    fs.mkdirSync(path.join(home, "Projects", "shop"), { recursive: true });
    hold("builder", 1);
    fs.writeFileSync(path.join(base, "builder-2.sh"), `printf '%s' "\${DEPLOY_TOKEN:-}" > ${JSON.stringify(path.join(base, "builder-2.env"))}\n`);
    const started = await lib.startRun({ task: "build", directory: "shop", source: "owner" });
    const left = await leftOnDisk(started.id, (r) => r.status === "running" && Array.isArray(r.secretNames) && (r.secretNames as string[]).includes("DEPLOY_TOKEN") && turns("builder") === 1);
    left.runs = left.runs.map((r) => Object.fromEntries(Object.entries(r).filter(([k]) => k !== "secretScopes")) as DiskRun);
    // The owner's project folder moved since: the run's folder is in no project now.
    fs.mkdirSync(path.join(home, "Elsewhere"), { recursive: true });
    writeConfig({ coding_agent_inject_secrets: true, coding_agent_default_directory: path.join(home, "Elsewhere") });

    await restart(left, started.id);
    expect(lib.getRun(started.id)?.progress).toContain("The web server restarted without every secret value this run holds, so the rest of its output is not read");
    await printsThenEnds(started.id, [
      init("sess-builder"),
      said(`I put ${STORED} in token.txt`),
      { type: "result", subtype: "error_during_execution", is_error: true, result: "API Error: 503 Service Unavailable", num_turns: 1 },
    ]);
    const done = await settled(started.id);

    expect(done.status).toBe("failed");
    expect(done.error).toMatch(/the rest of its output was not read/);
    expect(await kept(started.id)).not.toContain(STORED);
    expect(turns("builder")).toBe(1);
    expect(fs.existsSync(path.join(base, "builder-2.env"))).toBe(false);
  });

  it("never merges its work into the project's base branch once its output was passed over: with no pull request it ends failed and its branch stays unmerged", async () => {
    const { dir, git } = await shopRepository();
    // Its first turn commits its work on the run's branch, then works on.
    hold("builder", 1);
    const wait = fs.readFileSync(path.join(base, "builder-1.sh"), "utf-8");
    fs.writeFileSync(path.join(base, "builder-1.sh"), `echo work > work.txt && git add -A && git -c user.name=t -c user.email=t@x commit --quiet -m work\n${wait}`);
    const started = await lib.startRun({ task: "build", directory: "shop", source: "owner" });
    const left = await leftOnDisk(started.id, (r) => r.status === "running" && Array.isArray(r.secretNames) && (r.secretNames as string[]).includes("DEPLOY_TOKEN") && turns("builder") === 1);
    const wt = left.runs.find((r) => r.id === started.id)!.worktree as { path: string; branch: string };
    await vi.waitFor(() => expect(git(dir, "log", "--format=%s", wt.branch)).toContain("work"), { timeout: 10_000, interval: 20 });

    await restart({ runs: left.runs, secrets: "not json" }, started.id);
    // Its copy as the last server left it under the live run: this test's reset stopped that run, whose settle put the copy away.
    if (!fs.existsSync(wt.path)) git(dir, "worktree", "add", "--quiet", wt.path, wt.branch);
    expect(lib.getRun(started.id)?.progress).toContain("The web server restarted without every secret value this run holds, so the rest of its output is not read");
    await printsThenEnds(started.id, [init("sess-builder"), said(`I put ${STORED} in work.txt`), result("Done.")]);
    const done = await settled(started.id);
    await vi.waitFor(() => expect(lib.getRun(started.id)?.worktree?.result).not.toBeNull(), { timeout: 10_000, interval: 20 });

    expect(done.status).toBe("failed");
    expect(lib.getRun(started.id)?.worktree?.result).toMatchObject({ kind: "unmerged" });
    expect(lib.getRun(started.id)?.worktree?.result?.detail).toMatch(/the rest of its output was not read/);
    expect(git(dir, "ls-tree", "--name-only", "main")).not.toContain("work.txt");
    expect(git(dir, "ls-tree", "--name-only", wt.branch)).toContain("work.txt");
  });
});

describe("a web server restart under a builder's draft round", () => {
  /** Turn 1 changes three files, so its settle asks the builder for its list; turn 2 writes `checks`, and waits when `held`. */
  function draftRoundHeld(checks: unknown, held = true): void {
    const wrote = (file: string, i: number) => [
      { type: "assistant", message: { content: [{ type: "tool_use", id: `w-${i}`, name: "Write", input: { file_path: path.join(root, "data", "code-projects", "site", file) } }] } },
      { type: "user", message: { content: [{ type: "tool_result", tool_use_id: `w-${i}`, content: "ok" }] } },
    ];
    fs.writeFileSync(path.join(base, "builder-1.jsonl"), stream([init("sess-builder"), ...["a.js", "b.js", "c.js"].flatMap(wrote), result("Done.")]));
    const draft = path.join(base, "draft.json");
    fs.writeFileSync(draft, JSON.stringify({ checks }));
    if (held) hold("builder", 2);
    const wait = held ? fs.readFileSync(path.join(base, "builder-2.sh"), "utf-8") : "";
    fs.writeFileSync(path.join(base, "builder-2.sh"), `mkdir -p "$CLAWBOX_RUN_ARTIFACTS_DIR" && cp ${JSON.stringify(draft)} "$CLAWBOX_RUN_ARTIFACTS_DIR/acceptance.json"\n${wait}`);
  }
  /** A list the reader takes: three to five checks. */
  const DRAFT = [...GIVEN, { text: "token.txt exists", evidence: "file" }];
  const inDraftRound = (r: DiskRun) => r.status === "running" && (r.acceptance as { draftTurn?: string } | null)?.draftTurn === "running" && turns("builder") === 2;

  it("keeps a turn whose output was not read failed, with its reason: its list is not checked, and no checker reads its work", async () => {
    await withSecrets(false);
    draftRoundHeld(DRAFT);
    fs.writeFileSync(path.join(base, "checker-1.jsonl"), stream([init("sess-checker-1"), said(`token.txt holds ${STORED}`), result(verdict(`token.txt holds ${STORED}`))]));
    const started = await lib.startRun({ task: "build", projectId: "site", source: "owner" });
    await leftOnDisk(started.id, inDraftRound);
    // Saved again while the turn holds the value it was handed: that one cannot be had back.
    const secrets = await import("@/lib/project-secrets");
    await secrets.setSecret({ name: "DEPLOY_TOKEN", value: "a-new-deploy-token-0123456789", scope: "site", inject: true });
    const left = await leftOnDisk(started.id, inDraftRound);

    await restart(left, started.id);
    await printsThenEnds(started.id, [init("sess-builder"), said(`I listed the checks; token.txt holds ${STORED}`), result("Listed.")]);
    const done = await settled(started.id);

    expect(done.status).toBe("failed");
    expect(done.error).toMatch(/the rest of its output was not read/);
    expect(turns("checker")).toBe(0);
    expect(done.acceptance?.state).toBe("unchecked");
    expect(await kept(started.id)).not.toContain(STORED);
  });

  it("fails its checker closed for a value the builder's first turn held and its draft round was not handed: that value is never read back", async () => {
    const EXTRA = "extra-token-only-the-first-turn-held-00";
    await withSecrets(false);
    const secrets = await import("@/lib/project-secrets");
    await secrets.setSecret({ name: "EXTRA_TOKEN", value: EXTRA, scope: "site", inject: true });
    draftRoundHeld(DRAFT, false);
    hold("builder", 1);
    hold("checker", 1);
    fs.writeFileSync(path.join(base, "checker-1.jsonl"), stream([init("sess-checker-1"), said(`token.txt holds ${EXTRA}`), result(verdict(`token.txt holds ${EXTRA}`))]));
    const started = await lib.startRun({ task: "build", projectId: "site", source: "owner" });
    await leftOnDisk(started.id, (r) => r.status === "running" && Array.isArray(r.secretNames) && (r.secretNames as string[]).includes("EXTRA_TOKEN") && turns("builder") === 1);
    // Un-ticked by the owner before the builder is asked for its list.
    await secrets.setSecretInject({ name: "EXTRA_TOKEN", scope: "site", inject: false });
    fs.writeFileSync(path.join(base, "release-builder-1"), "");
    let checkerId = "";
    const left = await leftOnDisk(started.id, (r) => {
      const a = r.acceptance as { state?: string; checkerRunId?: string | null } | null;
      if (a?.state !== "checking" || !a.checkerRunId || turns("checker") !== 1 || (r.secretNames as string[]).includes("EXTRA_TOKEN")) return false;
      checkerId = a.checkerRunId;
      return onDisk().some((c) => c.id === checkerId && c.status === "running");
    });
    expect(turns("builder")).toBe(2);

    await restart(left, checkerId);
    expect(lib.getRun(checkerId)?.progress).toContain("The web server restarted without every secret value this run holds, so the rest of its output is not read");
    await printsThenEnds(checkerId, [init("sess-checker-1"), said(`token.txt holds ${EXTRA}`), result(verdict(`token.txt holds ${EXTRA}`))]);
    await settled(started.id);

    expect(await kept(checkerId)).not.toContain(EXTRA);
    expect(await kept(started.id)).not.toContain(EXTRA);
  });

  it("fails closed for a value saved again in the same scope in the pause before its draft round: the start shifted past that save does not read the new value back as the one the run holds", async () => {
    await withSecrets(false);
    const secrets = await import("@/lib/project-secrets");
    draftRoundHeld(DRAFT);
    let savedAt = 0;
    // The pause after the first turn, held open at its settle's commit: the
    // owner saves the value again, and the pause outlasts the turn, so the
    // resume's shifted start lands after that save.
    commit.hold = async () => {
      const [first] = lib.listRuns();
      await secrets.setSecret({ name: "DEPLOY_TOKEN", value: "a-new-deploy-token-0123456789", scope: "site", inject: true });
      savedAt = Date.now();
      const until = (first.completedAt ?? savedAt) + (savedAt - first.startedAt) + 100;
      while (Date.now() < until) await new Promise((r) => setTimeout(r, 20));
    };
    const started = await lib.startRun({ task: "build", projectId: "site", source: "owner" });
    const left = await leftOnDisk(started.id, inDraftRound);
    expect(savedAt).toBeGreaterThan(0);
    expect(left.runs.find((r) => r.id === started.id)!.startedAt as number).toBeGreaterThan(savedAt);

    await restart(left, started.id);
    expect(lib.getRun(started.id)?.progress).toContain("The web server restarted without every secret value this run holds, so the rest of its output is not read");
    await printsThenEnds(started.id, [init("sess-builder"), said(`I listed the checks; token.txt holds ${STORED}`), result("Listed.")]);
    await settled(started.id);

    expect(turns("checker")).toBe(0);
    expect(await kept(started.id)).not.toContain(STORED);
  });

  it("fails closed for a value saved again after its draft round's values were resolved: the start shifted past that save does not read the new value back as the one the run holds", async () => {
    await withSecrets(false);
    const secrets = await import("@/lib/project-secrets");
    draftRoundHeld(DRAFT);
    let savedAt = 0;
    // Armed at the first turn's settle, so it holds the draft round's resume
    // between its resolve (the value it hands the run) and its shifted start:
    // the owner saves the value again there, and the resume outlasts the turn.
    commit.hold = async () => {
      mcpPlan.hold = async () => {
        const [first] = lib.listRuns();
        await secrets.setSecret({ name: "DEPLOY_TOKEN", value: "a-new-deploy-token-0123456789", scope: "site", inject: true });
        savedAt = Date.now();
        const until = (first.completedAt ?? savedAt) + (savedAt - first.startedAt) + 100;
        while (Date.now() < until) await new Promise((r) => setTimeout(r, 20));
      };
    };
    const started = await lib.startRun({ task: "build", projectId: "site", source: "owner" });
    const left = await leftOnDisk(started.id, inDraftRound);
    expect(savedAt).toBeGreaterThan(0);
    expect(left.runs.find((r) => r.id === started.id)!.startedAt as number).toBeGreaterThan(savedAt);

    await restart(left, started.id);
    expect(lib.getRun(started.id)?.progress).toContain("The web server restarted without every secret value this run holds, so the rest of its output is not read");
    await printsThenEnds(started.id, [init("sess-builder"), said(`I listed the checks; token.txt holds ${STORED}`), result("Listed.")]);
    await settled(started.id);

    expect(turns("checker")).toBe(0);
    expect(await kept(started.id)).not.toContain(STORED);
  });

  it("reads back a secret saved in the pause before its draft round's values were resolved, though its shifted start falls before that save: what the round prints is read, masked", async () => {
    const NEW = "a-new-extra-token-0123456789";
    await withSecrets(false);
    const secrets = await import("@/lib/project-secrets");
    draftRoundHeld(DRAFT);
    // A first turn longer than the pause after it: the resume's start, shifted
    // by that pause, lands before a secret saved in it, while the draft
    // round's resolve, after the save, hands the run that secret.
    fs.writeFileSync(path.join(base, "builder-1.sh"), "sleep 3\n");
    let savedAt = 0;
    commit.hold = async () => {
      await secrets.setSecret({ name: "EXTRA_TOKEN", value: NEW, scope: "site", inject: true });
      savedAt = Date.now();
      // Two ms on, so the stamp the resolve takes (a millisecond back) is past it.
      while (Date.now() < savedAt + 2) await new Promise((r) => setTimeout(r, 1));
    };
    const started = await lib.startRun({ task: "build", projectId: "site", source: "owner" });
    const left = await leftOnDisk(started.id, inDraftRound);
    const held = left.runs.find((r) => r.id === started.id)!;
    expect(savedAt).toBeGreaterThan(0);
    expect(held.secretScopes).toMatchObject({ DEPLOY_TOKEN: "site", EXTRA_TOKEN: "site" });
    expect(held.startedAt as number).toBeLessThan(savedAt);
    expect(held.secretsResolvedAt as number).toBeGreaterThan(savedAt);

    await restart(left, started.id);
    expect(lib.getRun(started.id)?.progress).not.toContain("The web server restarted without every secret value this run holds, so the rest of its output is not read");
    await printsThenEnds(started.id, [init("sess-builder"), said(`I listed the checks; token.txt holds ${NEW}`), result(`Listed; token.txt holds ${NEW}.`)]);
    const done = await settled(started.id);

    expect(done.error ?? "").not.toMatch(/the rest of its output was not read/);
    expect(await kept(started.id)).toContain("<secret:EXTRA_TOKEN>");
    expect(await kept(started.id)).not.toContain(NEW);
  });
});

describe("a web server restart under a live review-loop round", () => {
  it.each([
    ["ends failed for its unread output", false],
    ["is stopped while its output is passed over unread (TASK-3912)", true],
  ])("takes GitHub's auto-merge back before the loop goes to the owner when the round %s, and says it may still merge when it would not go off", async (_case, stop) => {
    await withSecrets(false);
    writeConfig({ coding_agent_inject_secrets: true, coding_agent_auto_merge: true });
    hold("builder", 1);
    const started = await lib.startRun({ task: "fix the review findings", projectId: "site", source: "owner" });
    const left = await leftOnDisk(started.id, (r) => r.status === "running" && Array.isArray(r.secretNames) && (r.secretNames as string[]).includes("DEPLOY_TOKEN") && turns("builder") === 1);
    // The run is round 1 of a loop on an origin's pull request, whose GitHub auto-merge the box armed.
    const ORIGIN = "run-origin00001";
    const round = left.runs.find((r) => r.id === started.id)!;
    const now = Date.now();
    const url = "https://github.com/o/r/pull/12";
    const origin = {
      ...round, id: ORIGIN, status: "completed", completedAt: now - 60_000, unit: null, pgid: null, secretNames: [], secretScopes: {},
      pr: { phase: "review", number: 12, url, branch: `clawbox/${ORIGIN}`, base: "beta", checks: { total: 0, passed: 0, failed: 0, pending: 0 }, detail: null, startedAt: now - 60_000, endedAt: null, reviewOk: true, autoMergeAt: now - 10 * 60_000 },
      review: { prNumber: 12, url, base: "beta", round: 1, maxRounds: 3, state: "working", checks: [], unresolvedThreads: 0, reviewDecision: null, lastPolledAt: null, roundStartedAt: now - 60_000, detail: null, fixRunId: started.id },
    };
    autoMerge.facts = { state: "OPEN", draft: false, base: "beta", labels: [], mergeState: "BLOCKED", enabled: true };
    autoMerge.off = { ok: false, detail: "GitHub refused: not permitted." };

    await restart({ runs: [origin, { ...round, reviewLoopOf: ORIGIN, reviewRound: 1 }], secrets: "not json" }, started.id);
    expect(lib.getRun(started.id)?.progress).toContain("The web server restarted without every secret value this run holds, so the rest of its output is not read");
    if (stop) lib.stopRun(started.id);
    await printsThenEnds(started.id, [init("sess-builder"), said(`I put ${STORED} in token.txt`), result("Fixed.")]);
    const done = await settled(started.id);
    await vi.waitFor(() => expect(lib.getRun(ORIGIN)?.review?.state).toBe("needs_owner"), { timeout: 10_000, interval: 20 });

    expect(done.status).toBe(stop ? "stopped" : "failed");
    expect(autoMerge.offCalls).toBe(1);
    const detail = lib.getRun(ORIGIN)?.review?.detail;
    expect(detail).toMatch(/the rest of its output was not read/);
    expect(detail).toMatch(/could not turn GitHub's auto-merge off, so it may still merge by itself/);
    expect(detail).toMatch(/GitHub refused: not permitted\./);
  });
});

describe("a web server restart under a live checker", () => {
  it("puts its builder's stored secret back: the checker's answer is read, masked", async () => {
    await withSecrets(false);
    fs.writeFileSync(path.join(base, "builder-1.jsonl"), stream([init("sess-builder"), result("Done.")]));
    hold("checker", 1);
    const started = await lib.startRun({ task: "build", projectId: "site", source: "owner", acceptance: GIVEN });
    let checkerId = "";
    const left = await leftOnDisk(started.id, (r) => {
      const a = r.acceptance as { state?: string; checkerRunId?: string | null } | null;
      if (a?.state !== "checking" || !a.checkerRunId || turns("checker") !== 1) return false;
      checkerId = a.checkerRunId;
      return onDisk().some((c) => c.id === checkerId && c.status === "running");
    });

    await restart(left, checkerId);
    await printsThenEnds(checkerId, [init("sess-checker-1"), said(`token.txt holds ${STORED}`), result(verdict(`token.txt holds ${STORED}`))]);
    const done = await settled(started.id);

    expect(done.acceptance?.state).toBe("passed");
    expect(done.acceptance?.results.find((r) => r.id === "c1")?.evidence).toContain("<secret:DEPLOY_TOKEN>");
    expect(await kept(checkerId)).not.toContain(STORED);
    expect(await kept(started.id)).not.toContain(STORED);
  });

  it("says why its answer was not taken when its output was passed over: the checker that ended failed for it carries the unread reason, not the generic one", async () => {
    await withSecrets(false);
    fs.writeFileSync(path.join(base, "builder-1.jsonl"), stream([init("sess-builder"), result("Done.")]));
    hold("checker", 1);
    const started = await lib.startRun({ task: "build", projectId: "site", source: "owner", acceptance: GIVEN });
    let checkerId = "";
    const left = await leftOnDisk(started.id, (r) => {
      const a = r.acceptance as { state?: string; checkerRunId?: string | null } | null;
      if (a?.state !== "checking" || !a.checkerRunId || turns("checker") !== 1) return false;
      checkerId = a.checkerRunId;
      return onDisk().some((c) => c.id === checkerId && c.status === "running");
    });

    await restart({ runs: left.runs, secrets: "not json" }, checkerId);
    await printsThenEnds(checkerId, [init("sess-checker-1"), said(`token.txt holds ${STORED}`), result(verdict(`token.txt holds ${STORED}`))]);
    const done = await settled(started.id);

    expect(lib.getRun(checkerId)?.status).toBe("failed");
    expect(done.acceptance?.state).toBe("unchecked");
    expect(done.acceptance?.note).toMatch(/the rest of its output was not read/);
    expect(done.acceptance?.note).not.toMatch(/the checker ended/);
    expect(await kept(started.id)).not.toContain(STORED);
  });

  /** A builder that has settled with its checker live, as the last server left it. */
  async function checkerLive(builderId: string): Promise<{ checkerId: string; left: { runs: DiskRun[]; secrets: string } }> {
    let checkerId = "";
    const left = await leftOnDisk(builderId, (r) => {
      const a = r.acceptance as { state?: string; checkerRunId?: string | null } | null;
      if (a?.state !== "checking" || !a.checkerRunId || turns("checker") !== 1) return false;
      checkerId = a.checkerRunId;
      return onDisk().some((c) => c.id === checkerId && c.status === "running");
    });
    return { checkerId, left };
  }

  /** As checkerLive, for a builder whose committed work gets its pull request once the checker has answered. */
  async function shippedWithCheckerLive() {
    await withSecrets(false);
    writeConfig({ coding_agent_inject_secrets: true, coding_agent_auto_pr: true });
    commit.sha = "abc1234";
    fs.writeFileSync(path.join(base, "builder-1.jsonl"), stream([
      init("sess-builder"),
      { type: "assistant", message: { content: [{ type: "tool_use", id: "w-1", name: "Write", input: { file_path: path.join(root, "data", "code-projects", "site", "index.html") } }] } },
      { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "w-1", content: "ok" }] } },
      result("Done."),
    ]));
    hold("checker", 1);
    const started = await lib.startRun({ task: "build", projectId: "site", source: "owner", acceptance: GIVEN });
    const { checkerId, left } = await checkerLive(started.id);
    return { started, checkerId, left };
  }

  it.each([
    ["", false],
    [", also when the owner clears the history while it is opened", true],
  ])("opens the pull request of a run whose checker's answer was not read as not reviewed: nothing merges it%s (TASK-3912)", async (_case, clears) => {
    const { started, checkerId, left } = await shippedWithCheckerLive();

    await restart({ runs: left.runs, secrets: "not json" }, checkerId);
    let unread: boolean | undefined;
    vi.mocked((await import("@/lib/coding-pr")).openPullRequest).mockImplementationOnce(async () => {
      unread = lib.getRun(checkerId)?.outputUnread;
      if (clears) lib.clearFinishedRuns();
      return { ok: true, number: 7, url: "https://github.com/o/r/pull/7" };
    });
    await printsThenEnds(checkerId, [init("sess-checker-1"), result(verdict("ran it"))]);
    const done = await settled(started.id);

    expect(unread).toBe(true);
    expect(lib.getRun(checkerId) === null).toBe(clears);
    expect(done.acceptance?.state).toBe("unchecked");
    expect(done.status).toBe("completed");
    expect(done.pr?.number).toBe(7);
    expect(done.pr?.reviewOk).toBe(false);
  });

  it("keeps the merge hold when the owner clears the history while the unread checker is cleaned up and the web server restarts before that ends (TASK-3912)", async () => {
    const { started, checkerId, left } = await shippedWithCheckerLive();
    // A checkout of its own on the record: its settle waits for the checker's cleanup before it is put away.
    const project = path.join(root, "data", "code-projects", "site");
    const checkout = { project, path: path.join(project, ".clawbox", "worktrees", `check-${started.id}-1`) };
    const runs = left.runs.map((r) => (r.id === started.id ? { ...r, acceptance: { ...(r.acceptance as object), checkout } } : r));
    let release = () => {};

    await restart({ runs, secrets: "not json" }, checkerId);
    scopes.hold = new Promise<void>((done) => { release = done; });
    await printsThenEnds(checkerId, [init("sess-checker-1"), result(verdict("ran it"))]);
    await vi.waitFor(() => expect(lib.getRun(checkerId)).toMatchObject({ status: "failed", outputUnread: true }), { timeout: 10_000, interval: 20 });
    await vi.waitFor(() => {
      lib.clearFinishedRuns();
      expect(lib.getRun(checkerId)).toBeNull();
    }, { timeout: 10_000, interval: 20 });
    expect(lib.getRun(started.id)?.acceptance?.state).toBe("checking");
    const cleared = fs.readFileSync(runsFile(), "utf-8");
    expect(cleared).not.toContain(`"id":"${checkerId}"`);

    release();
    await lib._resetCodingAgentStateForTests();
    fs.writeFileSync(runsFile(), cleared);
    await lib._resetCodingAgentStateForTests();
    vi.resetModules();
    lib = await import("@/lib/coding-agent");
    await lib.reconcileAfterRestart();
    const done = await settled(started.id);

    expect(done.acceptance?.state).toBe("unchecked");
    expect(done.pr?.number).toBe(7);
    expect(done.pr?.reviewOk).toBe(false);
  });

  it("never merges a run's work into the project's base branch when its checker's answer was not read: its branch stays unmerged, with the reason (TASK-3912)", async () => {
    const { dir, git } = await shopRepository();
    fs.writeFileSync(path.join(base, "builder-1.sh"), "echo work > work.txt && git add -A && git -c user.name=t -c user.email=t@x commit --quiet -m work\n");
    fs.writeFileSync(path.join(base, "builder-1.jsonl"), stream([init("sess-builder"), result("Done.")]));
    hold("checker", 1);
    const started = await lib.startRun({ task: "build", directory: "shop", source: "owner", acceptance: GIVEN });
    const { checkerId, left } = await checkerLive(started.id);
    const wt = left.runs.find((r) => r.id === started.id)!.worktree as { path: string; branch: string };

    await restart({ runs: left.runs, secrets: "not json" }, checkerId);
    // Its copy as the last server left it: this test's reset ended the checker, whose settle put the copy away and the work home.
    git(dir, "reset", "--quiet", "--hard", git(dir, "rev-list", "--max-parents=0", "HEAD"));
    if (!fs.existsSync(wt.path)) git(dir, "worktree", "add", "--quiet", wt.path, wt.branch);
    await printsThenEnds(checkerId, [init("sess-checker-1"), result(verdict("ran it"))]);
    await settled(started.id);
    await vi.waitFor(() => expect(lib.getRun(started.id)?.worktree?.result).not.toBeNull(), { timeout: 10_000, interval: 20 });

    expect(lib.getRun(checkerId)?.outputUnread).toBe(true);
    expect(lib.getRun(started.id)?.worktree?.result).toMatchObject({ kind: "unmerged" });
    expect(lib.getRun(started.id)?.worktree?.result?.detail).toMatch(/the rest of its output was not read/);
    expect(git(dir, "ls-tree", "--name-only", "main")).not.toContain("work.txt");
    expect(git(dir, "ls-tree", "--name-only", wt.branch)).toContain("work.txt");
  });

  // The credential of the account it runs on was in the last server's memory too, and is on no record.
  it.each([
    ["anthropic", (text: string) => [init("sess-checker-1"), said(text), result(verdict(text))]],
    ["openai", (text: string) => [
      { type: "thread.started", thread_id: "01a1827d-0000-7000-8000-00000000c0de" },
      { type: "item.completed", item: { id: "item_0", type: "agent_message", text: verdict(text) } },
      { type: "turn.completed", usage: { input_tokens: 10, cached_input_tokens: 0, output_tokens: 5 } },
    ]],
  ])("fails closed for a checker on an %s account whose builder held secrets: its account credential cannot be put back, so nothing it prints is read", async (provider, prints) => {
    await withSecrets(false);
    writeConfig({ coding_agent_inject_secrets: true, coding_agent_role_models: { reviewer: { provider: "anthropic" } } });
    const key = "account-key-of-the-owner-0123456789abcdef";
    const account = await (await import("@/lib/anthropic-accounts")).addApiKeyAccount({ label: "Work", key });
    fs.writeFileSync(path.join(base, "builder-1.jsonl"), stream([init("sess-builder"), result("Done.")]));
    hold("checker", 1);
    const started = await lib.startRun({ task: "build", projectId: "site", source: "owner", provider: "clawbox-ai", acceptance: GIVEN });
    let checkerId = "";
    const left = await leftOnDisk(started.id, (r) => {
      const a = r.acceptance as { state?: string; checkerRunId?: string | null } | null;
      if (a?.state !== "checking" || !a.checkerRunId || turns("checker") !== 1) return false;
      checkerId = a.checkerRunId;
      return onDisk().some((c) => c.id === checkerId && c.status === "running");
    });
    expect(left.runs.find((r) => r.id === checkerId)).toMatchObject({ provider: "anthropic", anthropicAccount: account.id });

    // Its record alone puts it on the other provider: no Codex CLI here.
    await restart({ runs: left.runs.map((r) => (r.id === checkerId ? { ...r, provider } : r)), secrets: left.secrets }, checkerId);
    await printsThenEnds(checkerId, prints(`the environment holds ${key}`));
    const done = await settled(started.id);

    expect(await kept(checkerId)).not.toContain(key);
    expect(await kept(started.id)).not.toContain(key);
    expect(lib.getRun(checkerId)).toMatchObject({ status: "failed", outputUnread: true });
    expect(done.acceptance?.state).toBe("unchecked");
    expect(done.acceptance?.note).toMatch(/the rest of its output was not read/);
  });

  it("keeps a builder-only value for the routes' copy of the module: the checker paused and resumed through it after the restart still has its answer masked", async () => {
    await withSecrets(false);
    fs.writeFileSync(path.join(base, "builder-1.jsonl"), stream([init("sess-builder"), result("Done.")]));
    hold("builder", 1);
    hold("checker", 1);
    const started = await lib.startRun({ task: "build", projectId: "site", source: "owner", acceptance: GIVEN });
    await leftOnDisk(started.id, (r) => r.status === "running" && Array.isArray(r.secretNames) && (r.secretNames as string[]).includes("DEPLOY_TOKEN") && turns("builder") === 1);
    // The owner switches injection off while the builder works: its checker is handed nothing, so only the builder's kept values mask it.
    await (await import("@/lib/project-secrets")).setInjectSecrets(false);
    fs.writeFileSync(path.join(base, "release-builder-1"), "");
    let checkerId = "";
    const left = await leftOnDisk(started.id, (r) => {
      const a = r.acceptance as { state?: string; checkerRunId?: string | null } | null;
      if (a?.state !== "checking" || !a.checkerRunId || turns("checker") !== 1) return false;
      checkerId = a.checkerRunId;
      return onDisk().some((c) => c.id === checkerId && c.status === "running");
    });
    expect(left.runs.find((r) => r.id === checkerId)?.secretNames).toEqual([]);

    // The boot hook's copy takes the checker over and reads its session.
    await restart(left, checkerId);
    const opened = stream([init("sess-checker-1")]);
    fs.mkdirSync(path.dirname(streamLog(checkerId)), { recursive: true });
    fs.writeFileSync(streamLog(checkerId), opened);
    await vi.waitFor(() => expect(lib.getRun(checkerId)?.streamOffset).toBe(Buffer.byteLength(opened)), { timeout: 10_000, interval: 20 });
    // The routes' copy: the same process, a module of its own (process-store.ts). The owner pauses the checker there, then resumes it.
    vi.resetModules();
    const routes = await import("@/lib/coding-agent");
    routes.pauseRun(checkerId);
    await vi.waitFor(() => expect(lib.getRun(checkerId)?.status).toBe("paused"), { timeout: 20_000, interval: 20 });
    expect(await lib.waitForRunSettled(checkerId, 20_000)).toBe(true);
    // Its copy of the work, which a real restart leaves and this one's settle of the last server's run took.
    fs.mkdirSync(lib.getRun(checkerId)!.directory, { recursive: true });
    // The resume opens with "You were paused…", not the checker's task: the harness counts it as its second builder turn.
    fs.writeFileSync(path.join(base, "builder-2.jsonl"), stream([init("sess-checker-1"), said(`token.txt holds ${STORED}`), result(verdict(`token.txt holds ${STORED}`))]));
    await routes.resumeRun(checkerId);
    const done = await settled(started.id);

    expect(turns("builder")).toBe(2);
    expect(done.acceptance?.state).toBe("passed");
    expect(done.acceptance?.results.find((r) => r.id === "c1")?.evidence).toContain("<secret:DEPLOY_TOKEN>");
    expect(await kept(checkerId)).not.toContain(STORED);
    expect(await kept(started.id)).not.toContain(STORED);
  });
});

describe("a web server restart over a run already paused", () => {
  /** A checker whose builder held DEPLOY_TOKEN, injection switched off before the checker started, paused after its session opened. */
  async function checkerPausedBeforeRestart(): Promise<{ builderId: string; checkerId: string; left: { runs: DiskRun[]; secrets: string } }> {
    await withSecrets(false);
    fs.writeFileSync(path.join(base, "builder-1.jsonl"), stream([init("sess-builder"), result("Done.")]));
    hold("builder", 1);
    hold("checker", 1);
    const wait = fs.readFileSync(path.join(base, "checker-1.sh"), "utf-8");
    fs.writeFileSync(path.join(base, "checker-1.sh"), `printf '%s\\n' '${JSON.stringify(init("sess-checker-1"))}'\n${wait}`);
    const started = await lib.startRun({ task: "build", projectId: "site", source: "owner", acceptance: GIVEN });
    await leftOnDisk(started.id, (r) => r.status === "running" && Array.isArray(r.secretNames) && (r.secretNames as string[]).includes("DEPLOY_TOKEN") && turns("builder") === 1);
    // Off before the checker starts: it is handed nothing, so only its builder's kept values mask it.
    await (await import("@/lib/project-secrets")).setInjectSecrets(false);
    fs.writeFileSync(path.join(base, "release-builder-1"), "");
    let checkerId = "";
    await leftOnDisk(started.id, (r) => {
      const a = r.acceptance as { state?: string; checkerRunId?: string | null } | null;
      if (a?.state !== "checking" || !a.checkerRunId || turns("checker") !== 1) return false;
      checkerId = a.checkerRunId;
      return onDisk().some((c) => c.id === checkerId && c.status === "running" && c.sessionId === "sess-checker-1");
    });
    lib.pauseRun(checkerId);
    await vi.waitFor(() => expect(lib.getRun(checkerId)?.status).toBe("paused"), { timeout: 20_000, interval: 20 });
    expect(await lib.waitForRunSettled(checkerId, 20_000)).toBe(true);
    return { builderId: started.id, checkerId, left: await leftOnDisk(checkerId, (r) => r.status === "paused") };
  }

  /** The restart: the runs file and the store as `left` has them (or `secrets` instead), the module's memory forgotten, the boot sweep. */
  async function restartPaused(left: { runs: DiskRun[]; secrets: string }, id: string, secrets = left.secrets): Promise<void> {
    await lib._resetCodingAgentStateForTests();
    fs.writeFileSync(runsFile(), JSON.stringify(left.runs));
    fs.writeFileSync(secretsFile(), secrets);
    await lib._resetCodingAgentStateForTests();
    vi.resetModules();
    lib = await import("@/lib/coding-agent");
    expect(await lib.reconcileAfterRestart()).toBe(0);
    expect(lib.getRun(id)?.status).toBe("paused");
    // Its copy of the work, which a real restart leaves and this one's settle of the last server's run took.
    fs.mkdirSync(lib.getRun(id)!.directory, { recursive: true });
  }

  it("masks a checker paused before the restart with its builder's values when it is resumed: its answer is masked in both records", async () => {
    const { builderId, checkerId, left } = await checkerPausedBeforeRestart();
    await restartPaused(left, checkerId);
    // The resume opens with "You were paused…", not the checker's task: the harness counts it as its second builder turn.
    fs.writeFileSync(path.join(base, "builder-2.jsonl"), stream([init("sess-checker-1"), said(`token.txt holds ${STORED}`), result(verdict(`token.txt holds ${STORED}`))]));
    await lib.resumeRun(checkerId);
    const done = await settled(builderId);

    expect(turns("builder")).toBe(2);
    expect(done.acceptance?.state).toBe("passed");
    expect(done.acceptance?.results.find((r) => r.id === "c1")?.evidence).toContain("<secret:DEPLOY_TOKEN>");
    expect(await kept(checkerId)).not.toContain(STORED);
    expect(await kept(builderId)).not.toContain(STORED);
  });

  it("refuses to resume a paused checker whose builder's value cannot be had back: it stays paused as it was, nothing is spawned and the value is nowhere", async () => {
    const { builderId, checkerId, left } = await checkerPausedBeforeRestart();
    // The store cannot be read by the next server.
    await restartPaused(left, checkerId, "not json");
    const before = JSON.stringify(lib.getRun(checkerId));
    fs.writeFileSync(path.join(base, "builder-2.jsonl"), stream([init("sess-checker-1"), said(`token.txt holds ${STORED}`), result(verdict(`token.txt holds ${STORED}`))]));
    await expect(lib.resumeRun(checkerId)).rejects.toThrow(/DEPLOY_TOKEN[\s\S]*Stop/);

    expect(lib.getRun(checkerId)?.status).toBe("paused");
    expect(JSON.stringify(lib.getRun(checkerId))).toBe(before);
    expect(turns("builder")).toBe(1);
    expect(turns("checker")).toBe(1);
    expect(await kept(checkerId)).not.toContain(STORED);
    expect(await kept(builderId)).not.toContain(STORED);
    expect(fs.readFileSync(runsFile(), "utf-8")).not.toContain(STORED);
  });

  const CHECK_OLD = "check-token-the-checker-held-0123456789";
  const CHECK_NEW = "check-token-saved-in-the-pause-9876543210";
  const saveCheckToken = async (value: string) => (await import("@/lib/project-secrets")).setSecret({ name: "CHECK_TOKEN", value, scope: "site", inject: true });

  /** A checker handed CHECK_TOKEN, which its builder never held (saved once the builder worked), paused after its session opened. */
  async function checkerWithItsOwnSecretPaused(): Promise<{ builderId: string; checkerId: string }> {
    await withSecrets(false);
    fs.writeFileSync(path.join(base, "builder-1.jsonl"), stream([init("sess-builder"), result("Done.")]));
    hold("builder", 1);
    hold("checker", 1);
    const wait = fs.readFileSync(path.join(base, "checker-1.sh"), "utf-8");
    fs.writeFileSync(path.join(base, "checker-1.sh"), `printf '%s\\n' '${JSON.stringify(init("sess-checker-1"))}'\n${wait}`);
    const started = await lib.startRun({ task: "build", projectId: "site", source: "owner", acceptance: GIVEN });
    await leftOnDisk(started.id, (r) => r.status === "running" && Array.isArray(r.secretNames) && (r.secretNames as string[]).includes("DEPLOY_TOKEN") && turns("builder") === 1);
    await saveCheckToken(CHECK_OLD);
    fs.writeFileSync(path.join(base, "release-builder-1"), "");
    let checkerId = "";
    await leftOnDisk(started.id, (r) => {
      const a = r.acceptance as { state?: string; checkerRunId?: string | null } | null;
      if (a?.state !== "checking" || !a.checkerRunId || turns("checker") !== 1) return false;
      checkerId = a.checkerRunId;
      return onDisk().some((c) => c.id === checkerId && c.status === "running" && c.sessionId === "sess-checker-1");
    });
    expect(lib.getRun(checkerId)?.secretNames).toContain("CHECK_TOKEN");
    expect(lib.getRun(started.id)?.secretNames).not.toContain("CHECK_TOKEN");
    lib.pauseRun(checkerId);
    await vi.waitFor(() => expect(lib.getRun(checkerId)?.status).toBe("paused"), { timeout: 20_000, interval: 20 });
    expect(await lib.waitForRunSettled(checkerId, 20_000)).toBe(true);
    return { builderId: started.id, checkerId };
  }
  /** What the resumed checker prints: the value its session held before the pause. The harness counts its turn as the builder's second. */
  const quotesTheOld = () => [init("sess-checker-1"), said(`the environment held ${CHECK_OLD}`), result(verdict(`it held ${CHECK_OLD}`))];

  it("never shows a value only a paused checker held, replaced in the pause, once the web server restarted, nor after a second restart: its resume is refused and it stays paused (TASK-3912)", async () => {
    const { builderId, checkerId } = await checkerWithItsOwnSecretPaused();
    await saveCheckToken(CHECK_NEW);
    await restartPaused(await leftOnDisk(checkerId, (r) => r.status === "paused"), checkerId);
    fs.writeFileSync(path.join(base, "builder-2.jsonl"), stream(quotesTheOld()));

    for (const again of [false, true]) {
      if (again) await restartPaused(await leftOnDisk(checkerId, (r) => r.status === "paused"), checkerId);
      const refused = await lib.resumeRun(checkerId).then(() => null, (err: unknown) => err);
      // Taken, it is played to its end: what it printed must be masked all the same.
      if (refused === null) await settled(builderId);
      expect(await kept(checkerId)).not.toContain(CHECK_OLD);
      expect(await kept(builderId)).not.toContain(CHECK_OLD);
      expect(String(refused)).toMatch(/Not resumed: .*\(CHECK_TOKEN\).*Stop ends the check/);
      expect(lib.getRun(checkerId)?.status).toBe("paused");
    }
  });

  it("never shows a value only a paused checker held, replaced in the pause and the checker resumed, once the web server restarts under it: what it prints is not read (TASK-3912)", async () => {
    const { builderId, checkerId } = await checkerWithItsOwnSecretPaused();
    await saveCheckToken(CHECK_NEW);
    hold("builder", 2);
    await lib.resumeRun(checkerId);
    const left = await leftOnDisk(checkerId, (r) => r.status === "running" && turns("builder") === 2);

    await restart(left, checkerId);
    await printsThenEnds(checkerId, quotesTheOld());
    const done = await settled(builderId);

    expect(await kept(checkerId)).not.toContain(CHECK_OLD);
    expect(await kept(builderId)).not.toContain(CHECK_OLD);
    expect(lib.getRun(checkerId)?.outputUnread).toBe(true);
    expect(done.acceptance?.state).toBe("unchecked");
  });

  it("resumes a paused checker after a restart when every value of its own is handed again unchanged: its answer is read, masked (TASK-3912)", async () => {
    const { builderId, checkerId } = await checkerWithItsOwnSecretPaused();
    await restartPaused(await leftOnDisk(checkerId, (r) => r.status === "paused"), checkerId);
    fs.writeFileSync(path.join(base, "builder-2.jsonl"), stream(quotesTheOld()));
    await lib.resumeRun(checkerId);
    const done = await settled(builderId);

    expect(done.acceptance?.state).toBe("passed");
    expect(done.acceptance?.results.find((r) => r.id === "c1")?.evidence).toContain("<secret:CHECK_TOKEN>");
    expect(await kept(checkerId)).not.toContain(CHECK_OLD);
    expect(await kept(builderId)).not.toContain(CHECK_OLD);
  });

  it("resumes a paused builder after a restart when this resume hands it all its values again, a one-run copy it still holds included", async () => {
    await withSecrets(true);
    holdAfterInit();
    const started = await lib.startRun({ task: "build", projectId: "site", source: "owner", acceptance: GIVEN });
    await leftOnDisk(started.id, (r) => r.status === "running" && r.sessionId === "sess-builder" && (r.secretNames as string[]).includes("ONE_RUN_TOKEN") && turns("builder") === 1);
    lib.pauseRun(started.id);
    await vi.waitFor(() => expect(lib.getRun(started.id)?.status).toBe("paused"), { timeout: 20_000, interval: 20 });
    expect(await lib.waitForRunSettled(started.id, 20_000)).toBe(true);
    const left = await leftOnDisk(started.id, (r) => r.status === "paused");

    await restartPaused(left, started.id);
    fs.writeFileSync(path.join(base, "builder-2.jsonl"), stream([init("sess-builder"), said(`token.txt holds ${ONE_RUN} and ${STORED}`), result("Done.")]));
    await lib.resumeRun(started.id);
    await settled(started.id);

    expect(turns("builder")).toBe(2);
    expect(await kept(started.id)).toContain("<secret:ONE_RUN_TOKEN>");
    expect(await kept(started.id)).not.toContain(ONE_RUN);
    expect(await kept(started.id)).not.toContain(STORED);
  });

  /** A builder that holds DEPLOY_TOKEN — or, for that `name`, ONE_RUN_TOKEN too — paused; then `name` saved again under the same scope, and the web server restarted. */
  async function builderPausedThenSavedAgain(name: string): Promise<string> {
    await withSecrets(name === "ONE_RUN_TOKEN");
    holdAfterInit();
    const started = await lib.startRun({ task: "build", projectId: "site", source: "owner", acceptance: GIVEN });
    await leftOnDisk(started.id, (r) => r.status === "running" && r.sessionId === "sess-builder" && (r.secretNames as string[]).includes(name) && turns("builder") === 1);
    lib.pauseRun(started.id);
    await vi.waitFor(() => expect(lib.getRun(started.id)?.status).toBe("paused"), { timeout: 20_000, interval: 20 });
    expect(await lib.waitForRunSettled(started.id, 20_000)).toBe(true);
    await (await import("@/lib/project-secrets")).setSecret({ name, value: "a-new-token-saved-in-the-pause-0123", scope: "site", inject: true });
    await restartPaused(await leftOnDisk(started.id, (r) => r.status === "paused"), started.id);
    return started.id;
  }

  /** The resume was refused for `name`: the run is paused as `before` had it, nothing was spawned, and `value` is nowhere. */
  async function expectStillPaused(id: string, before: string, refused: unknown, name: string, value: string): Promise<void> {
    expect(await kept(id)).not.toContain(value);
    expect(String(refused)).toMatch(new RegExp(`Not resumed: .*\\(${name}\\).*It stays paused`));
    expect(JSON.stringify(lib.getRun(id))).toBe(before);
    expect(lib.getRun(id)?.status).toBe("paused");
    expect([turns("builder"), turns("checker")]).toEqual([1, 0]);
    expect(fs.readFileSync(runsFile(), "utf-8")).not.toContain(value);
  }

  // The one-run copy saved again stays claimed by its run, so it is handed again like the stored one.
  for (const [name, value] of [["DEPLOY_TOKEN", STORED], ["ONE_RUN_TOKEN", ONE_RUN]]) {
    it(`never shows the value of ${name} a paused builder held, saved again under the same name in the pause, once the web server restarted: the resume is refused and it stays paused`, async () => {
      const id = await builderPausedThenSavedAgain(name);
      const before = JSON.stringify(lib.getRun(id));
      fs.writeFileSync(path.join(base, "builder-2.jsonl"), stream([init("sess-builder"), said(`token.txt holds ${value}`), result(`Done; token.txt holds ${value}.`)]));
      const refused = await lib.resumeRun(id).then(() => null, (err: unknown) => err);
      // Taken, it is played to its end: what it printed must be masked all the same.
      if (refused === null) await settled(id);

      await expectStillPaused(id, before, refused, name, value);
    });
  }

  it("never shows the value a paused builder held, saved again in the pause, to a checker taken over by a second restart: the builder's resume is refused after either restart", async () => {
    const id = await builderPausedThenSavedAgain("DEPLOY_TOKEN");
    const before = JSON.stringify(lib.getRun(id));
    hold("checker", 1);
    const refused = await lib.resumeRun(id).then(() => null, (err: unknown) => err);
    if (refused === null) {
      // Taken, it is played on to its checker, which the second restart leaves live.
      let checkerId = "";
      const left = await leftOnDisk(id, (r) => {
        const a = r.acceptance as { state?: string; checkerRunId?: string | null } | null;
        if (a?.state !== "checking" || !a.checkerRunId || turns("checker") !== 1) return false;
        checkerId = a.checkerRunId;
        return onDisk().some((c) => c.id === checkerId && c.status === "running");
      });
      await restart(left, checkerId);
      await printsThenEnds(checkerId, [init("sess-checker-1"), said(`token.txt holds ${STORED}`), result(verdict(`token.txt holds ${STORED}`))]);
      await settled(id);
      expect(await kept(checkerId)).not.toContain(STORED);
    }
    await expectStillPaused(id, before, refused, "DEPLOY_TOKEN", STORED);

    await restartPaused(await leftOnDisk(id, (r) => r.status === "paused"), id);
    const again = await lib.resumeRun(id).then(() => null, (err: unknown) => err);
    await expectStillPaused(id, before, again, "DEPLOY_TOKEN", STORED);
  });

  it("resumes a paused builder with no restart in between as before: a value it held and is not handed again stays masked, and nothing is refused", async () => {
    await withSecrets(false);
    holdAfterInit();
    const started = await lib.startRun({ task: "build", projectId: "site", source: "owner", acceptance: GIVEN });
    await leftOnDisk(started.id, (r) => r.status === "running" && r.sessionId === "sess-builder" && (r.secretNames as string[]).includes("DEPLOY_TOKEN") && turns("builder") === 1);
    lib.pauseRun(started.id);
    await vi.waitFor(() => expect(lib.getRun(started.id)?.status).toBe("paused"), { timeout: 20_000, interval: 20 });
    expect(await lib.waitForRunSettled(started.id, 20_000)).toBe(true);
    // Un-ticked in the pause: it cannot be read back, and need not be — this server still keeps it.
    await (await import("@/lib/project-secrets")).setSecretInject({ name: "DEPLOY_TOKEN", scope: "site", inject: false });

    fs.writeFileSync(path.join(base, "builder-2.jsonl"), stream([init("sess-builder"), said(`token.txt holds ${STORED}`), result(`Done; token.txt holds ${STORED}.`)]));
    fs.writeFileSync(path.join(base, "checker-1.jsonl"), stream([init("sess-checker-1"), said(`token.txt holds ${STORED}`), result(verdict(`token.txt holds ${STORED}`))]));
    await lib.resumeRun(started.id);
    const done = await settled(started.id);

    expect(turns("builder")).toBe(2);
    expect(turns("checker")).toBe(1);
    expect(await kept(started.id)).not.toContain(STORED);
    expect(await kept(done.acceptance!.checkerRunId!)).not.toContain(STORED);
  });

  it("masks what a builder held before its pause when it is resumed after a restart and is not handed it again: its turn and its checker's answer are masked", async () => {
    await withSecrets(false);
    holdAfterInit();
    const started = await lib.startRun({ task: "build", projectId: "site", source: "owner", acceptance: GIVEN });
    await leftOnDisk(started.id, (r) => r.status === "running" && r.sessionId === "sess-builder" && (r.secretNames as string[]).includes("DEPLOY_TOKEN") && turns("builder") === 1);
    // Off in the pause: the resumed turn is handed nothing, so only the kept values mask it.
    await (await import("@/lib/project-secrets")).setInjectSecrets(false);
    lib.pauseRun(started.id);
    await vi.waitFor(() => expect(lib.getRun(started.id)?.status).toBe("paused"), { timeout: 20_000, interval: 20 });
    expect(await lib.waitForRunSettled(started.id, 20_000)).toBe(true);
    const left = await leftOnDisk(started.id, (r) => r.status === "paused");

    await restartPaused(left, started.id);
    fs.writeFileSync(path.join(base, "builder-2.jsonl"), stream([init("sess-builder"), said(`token.txt holds ${STORED}`), result(`Done; token.txt holds ${STORED}.`)]));
    fs.writeFileSync(path.join(base, "checker-1.jsonl"), stream([init("sess-checker-1"), said(`token.txt holds ${STORED}`), result(verdict(`token.txt holds ${STORED}`))]));
    await lib.resumeRun(started.id);
    const done = await settled(started.id);

    expect(turns("builder")).toBe(2);
    expect(turns("checker")).toBe(1);
    expect(await kept(started.id)).not.toContain(STORED);
    expect(await kept(done.acceptance!.checkerRunId!)).not.toContain(STORED);
  });
});

describe("the credentials a run holds beside the owner's secrets, after a web server restart (TASK-4067)", () => {
  // Made up, in the shape each has.
  const OLD = "made-up-value-the-run-started-with-01234567";
  const NEW = "made-up-value-put-in-its-place-since-76543210";
  const BETWEEN = "made-up-value-only-the-second-turn-had-5555";
  type Held = { provider: "anthropic" | "clawbox-ai"; masked: string; on?: Record<string, unknown>; arm: () => Promise<void>; replace: (by?: string) => Promise<void> };
  const oauth = (access: string) => ({ access, refresh: `refresh-of-${access}`, expires: Date.now() + 10 * 60 * 60_000 });
  const board = (token: string) => {
    fs.mkdirSync(path.join(home, ".openclaw"), { recursive: true });
    fs.writeFileSync(path.join(home, ".openclaw", "openclaw.json"), JSON.stringify({ mcp: { servers: { board: { command: "node", args: ["board.js"], env: { BOARD_TOKEN: token } } } } }));
  };
  const MACHINE = { id: "m-build001", name: "build-pc" };
  const HELD: Record<string, Held> = {
    "an account's key": {
      provider: "anthropic",
      masked: "<secret:ANTHROPIC_ACCOUNT>",
      arm: async () => void (await (await import("@/lib/anthropic-accounts")).addApiKeyAccount({ label: "Work", key: OLD })),
      replace: async (by = NEW) => {
        const pool = await import("@/lib/anthropic-accounts");
        await pool.replaceCredential((await pool.readAccounts())[0].id, { kind: "api_key", key: by });
      },
    },
    "an account's renewed token": {
      provider: "anthropic",
      masked: "<secret:ANTHROPIC_ACCOUNT>",
      arm: async () => void (await (await import("@/lib/anthropic-accounts")).addOAuthAccount({ label: "Work", tokens: oauth(OLD) })),
      replace: async (by = NEW) => {
        const pool = await import("@/lib/anthropic-accounts");
        await pool.replaceCredential((await pool.readAccounts())[0].id, { kind: "oauth", tokens: oauth(by) });
      },
    },
    "an MCP server's value": {
      provider: "clawbox-ai",
      masked: "<secret:board.BOARD_TOKEN>",
      arm: async () => {
        writeConfig({ coding_agent_inject_secrets: true, coding_agent_mcp_servers: { site: ["board"] } });
        board(OLD);
      },
      replace: async (by = NEW) => board(by),
    },
    "a coding machine's token": {
      provider: "clawbox-ai",
      masked: "<secret:CLAWBOX_AI_TOKEN>",
      on: { machine: MACHINE, team: { id: "team-abcdefgh", role: "worker", taskId: "t1" } },
      arm: async () => {
        writeConfig({ coding_agent_machines_enabled: true, clawai_token: OLD });
        // The machine's shell: a run's env block first, up to its empty line, then the same harness; anything else (a pause's stop) is done.
        const ssh = path.join(binDir, "fake-ssh");
        fs.writeFileSync(ssh, `#!/usr/bin/env bash\ncase "$*" in *clawbox-run*) ;; *) echo CBM:stopped; exit 0 ;; esac\nwhile IFS= read -r l; do [ -n "$l" ] || break; done\nexec ${JSON.stringify(path.join(binDir, "claude-ds"))}\n`, { mode: 0o755 });
        const target = { machineId: MACHINE.id, name: MACHINE.name, host: "203.0.113.7", port: 22, user: "dev", hostKey: "203.0.113.7 ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIExampleOnly" };
        machineStore.getMachine.mockResolvedValue({ ...target, id: MACHINE.id, kind: "ssh", createdAt: 1, fingerprint: `SHA256:${"a".repeat(43)}` });
        machineStore.acquireMachine.mockResolvedValue({ ok: true, target });
        machineStore.sshCommand.mockImplementation(async (_t: unknown, argv: string[]) => ({ bin: ssh, argv: ["--", target.host, argv.join(" ")], env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: home }, cleanup: () => {} }));
      },
      replace: async (by = NEW) => writeConfig({ coding_agent_machines_enabled: true, clawai_token: by }),
    },
  };

  // The harness config an MCP server is read from is this test's own.
  beforeEach(async () => {
    process.env.CLAWBOX_EDITION = "openclaw";
    process.env.OPENCLAW_HOME = path.join(home, ".openclaw");
    delete process.env.OPENCLAW_CONFIG_PATH;
    vi.resetModules();
    lib = await import("@/lib/coding-agent");
  });

  /** A run that holds `what`, at work: its session is open and it has said nothing. */
  async function holding(what: string, on: Record<string, unknown> = {}): Promise<{ id: string; held: Held }> {
    const held = HELD[what];
    await held.arm();
    holdAfterInit();
    // Let go (`letGo`), it ends without a word of its own.
    fs.writeFileSync(path.join(base, "builder-1.jsonl"), "");
    const started = await lib.startRun({ task: "build", projectId: "site", source: "owner", provider: held.provider, ...held.on, ...on });
    if (!fs.existsSync(secretsFile())) fs.writeFileSync(secretsFile(), "[]");
    await leftOnDisk(started.id, (r) => r.status === "running" && r.sessionId === "sess-builder" && turns("builder") === 1);
    return { id: started.id, held };
  }
  /** What the server leaves on disk while the run works, the credentials' files with it. */
  const leftNow = async (id: string) => {
    const left = { ...(await leftOnDisk(id, (r) => r.status === "running" && r.sessionId === "sess-builder")), files: streamFiles() };
    letGo();
    return left;
  };
  /** The last server's process need not be waited out: what it left is taken. */
  const letGo = () => fs.writeFileSync(path.join(base, "release-builder-1"), "");
  async function pauseNow(id: string, turn = 1): Promise<void> {
    lib.pauseRun(id);
    fs.writeFileSync(path.join(base, `release-builder-${turn}`), "");
    await vi.waitFor(() => expect(lib.getRun(id)?.status).toBe("paused"), { timeout: 20_000, interval: 20 });
    expect(await lib.waitForRunSettled(id, 20_000)).toBe(true);
  }
  /** The web server restarts over the paused run; `files`: which of what the last one left beside the logs is there, `as`: what its record is made to say. */
  async function restartPausedRun(id: string, files = (left: Record<string, string>) => left, as: Record<string, unknown> = {}): Promise<void> {
    const left = { ...(await leftOnDisk(id, (r) => r.status === "paused")), files: files(streamFiles()) };
    await lib._resetCodingAgentStateForTests();
    fs.rmSync(streamDir(), { recursive: true, force: true });
    fs.writeFileSync(runsFile(), JSON.stringify(left.runs.map((r) => (r.id === id ? { ...r, ...as } : r))));
    putBackStreamFiles(left.files);
    vi.resetModules();
    lib = await import("@/lib/coding-agent");
    expect(await lib.reconcileAfterRestart()).toBe(0);
  }
  const quotes = [init("sess-builder"), said(`the environment held ${OLD} and ${NEW}`), result(`Done with ${OLD}, then ${NEW}.`)];
  /** Neither value in the record, its log or its report, each masked where it stood. */
  async function expectMasked(id: string, masked: string): Promise<void> {
    const done = lib.getRun(id)!;
    const text = await kept(id, true);
    expect(text).not.toContain(OLD);
    expect(text).not.toContain(NEW);
    expect(done.status).toBe("completed");
    expect(done.progress.join("\n")).toContain(`the environment held ${masked} and ${masked}`);
    expect(done.summary).toBe(`Done with ${masked}, then ${masked}.`);
  }

  for (const what of Object.keys(HELD)) {
    it(`masks ${what} replaced since the start in what a run taken over prints: the old value and the new one`, async () => {
      const { id, held } = await holding(what);
      await held.replace();
      const left = await leftNow(id);
      // Nothing new in plain text beside the logs: only the MCP config the harness was given names its server's value.
      for (const [name, text] of Object.entries(left.files)) if (!name.includes(".mcp-")) expect(text).not.toContain(OLD);
      const fetched = vi.spyOn(globalThis, "fetch");
      await restart(left, id);
      // Read, never renewed or written.
      expect(fetched).not.toHaveBeenCalled();
      expect(fs.readFileSync(secretsFile(), "utf-8")).toBe(left.secrets);
      expect(Object.values(streamFiles()).join("\n")).not.toContain(OLD);
      fetched.mockRestore();
      await printsThenEnds(id, quotes);
      await settled(id);
      await expectMasked(id, held.masked);
      // Kept only while the run was not over.
      expect(Object.keys(streamFiles())).toEqual([]);
    });

    it(`masks ${what} replaced in a pause in what the run prints when it is resumed after a restart: the old value and the new one`, async () => {
      const { id, held } = await holding(what);
      await pauseNow(id);
      await held.replace();
      await restartPausedRun(id);
      fs.writeFileSync(path.join(base, "builder-2.jsonl"), stream(quotes));
      await lib.resumeRun(id);
      await settled(id);
      await expectMasked(id, held.masked);
      expect(Object.keys(streamFiles())).toEqual([]);
    });
  }

  it("masks an MCP server's replaced value after a second restart too, when its config file is long gone", async () => {
    const { id, held } = await holding("an MCP server's value");
    await held.replace();
    await restart(await leftNow(id), id);
    await restart(await leftNow(id), id);
    await printsThenEnds(id, quotes);
    await settled(id);
    await expectMasked(id, held.masked);
  });

  // A run an earlier version started has no copy of what it was handed.
  const noCopy = (files: Record<string, string>) => Object.fromEntries(Object.entries(files).filter(([name]) => name.includes(".mcp-")));

  it("masks an MCP server's replaced value of a run with no copy kept, from its config file read before the boot clean-up deletes it", async () => {
    const { id, held } = await holding("an MCP server's value");
    await held.replace();
    const left = await leftNow(id);
    await restart({ ...left, files: noCopy(left.files) }, id);
    expect(fs.readdirSync(streamDir()).filter((n) => n.includes(".mcp-"))).toEqual([]);
    await printsThenEnds(id, quotes);
    await settled(id);
    await expectMasked(id, held.masked);
  });

  it("masks an MCP server's replaced value of a run with no copy kept after a first restart that could not read the secret store, and passed its output over", async () => {
    await withSecrets(false);
    const { id, held } = await holding("an MCP server's value");
    await held.replace();
    const left = await leftNow(id);
    await restart({ ...left, secrets: "not json", files: noCopy(left.files) }, id);
    expect(lib.getRun(id)?.outputUnread).toBe(true);
    await restart({ ...(await leftNow(id)), secrets: left.secrets }, id);
    await printsThenEnds(id, quotes);
    await settled(id);
    expect(lib.getRun(id)?.progress.join("\n")).toContain(`the environment held ${held.masked} and ${held.masked}`);
    expect(await kept(id)).not.toContain(OLD);
  });

  it("masks the account's key of a run with no copy kept when the store has not had it saved again since the start", async () => {
    const { id, held } = await holding("an account's key");
    const left = await leftNow(id);
    await restart({ ...left, files: {} }, id);
    await printsThenEnds(id, [init("sess-builder"), said(`the environment held ${OLD}`), result(`Done with ${OLD}.`)]);
    const done = await settled(id);
    expect(done.summary).toBe(`Done with ${held.masked}.`);
    expect(await kept(id)).not.toContain(OLD);
  });

  it.each(["an account's key", "a coding machine's token"])("does not read on in a run with no copy kept when it cannot say which value it holds: %s replaced since the start", async (what) => {
    const { id, held } = await holding(what);
    await held.replace();
    const left = await leftNow(id);
    await restart({ ...left, files: {} }, id);
    await printsThenEnds(id, quotes);
    expect((await settled(id)).outputUnread).toBe(true);
    expect(await kept(id)).not.toContain(OLD);
  });

  /** Resumed, it would quote both values: refused, nothing is started and it stays paused. */
  async function expectRefused(id: string, of: string, turnsBefore = 1): Promise<void> {
    fs.writeFileSync(path.join(base, `builder-${turnsBefore + 1}.jsonl`), stream(quotes));
    const refused = await lib.resumeRun(id).then(() => null, (err: unknown) => err);
    if (refused === null) await settled(id);
    expect(await kept(id)).not.toContain(OLD);
    expect(String(refused)).toMatch(/Not resumed: .*It stays paused; Stop ends the run/);
    expect(String(refused)).toContain(of);
    expect([lib.getRun(id)?.status, turns("builder")]).toEqual(["paused", turnsBefore]);
  }
  /** What the disk answers for a run's sealed copy, until the answer is let go. */
  function copyFails(on: { write: string; remove?: string }): () => void {
    const [write, remove] = [fs.writeFileSync, fs.rmSync];
    const fails = (file: unknown, code?: string) => {
      if (code && String(file).endsWith(".credentials")) throw Object.assign(new Error(code), { code });
    };
    const spies = [
      vi.spyOn(fs, "writeFileSync").mockImplementation((...args) => { fails(args[0], on.write); write(...args); }),
      vi.spyOn(fs, "rmSync").mockImplementation((...args) => { fails(args[0], on.remove); remove(...args); }),
    ];
    return () => spies.forEach((spy) => spy.mockRestore());
  }

  describe.each([
    ["an account's key", "(its anthropic account)"],
    ["an MCP server's value", "(its MCP servers)"],
    ["a coding machine's token", "(its ClawBox AI token)"],
  ])("%s replaced in a pause, with no copy kept of what the run held", (what, of) => {
    it("refuses the resume after a restart when an earlier version paused the run", async () => {
      const { id, held } = await holding(what);
      await pauseNow(id);
      await held.replace();
      await restartPausedRun(id, () => ({}));
      await expectRefused(id, of);
    });

    it("refuses the resume after a restart when the copy could not be written", async () => {
      const spaceAgain = copyFails({ write: "ENOSPC" });
      const { id, held } = await holding(what).finally(spaceAgain);
      await pauseNow(id);
      await held.replace();
      await restartPausedRun(id);
      await expectRefused(id, of);
    });
  });

  it.each(["an account's key", "an account's renewed token", "an MCP server's value", "a coding machine's token"])("never trusts an older copy that could be neither written over nor removed: %s replaced twice, the resume after the restart is refused", async (what) => {
    // The second turn is handed BETWEEN, and is all that ever knew it.
    const { id, held } = await holding(what);
    await pauseNow(id);
    await held.replace(BETWEEN);
    fs.writeFileSync(path.join(base, "builder-2.jsonl"), stream([init("sess-builder")]));
    hold("builder", 2);
    const diskAgain = copyFails({ write: "EIO", remove: "EIO" });
    await lib.resumeRun(id).finally(diskAgain);
    await leftOnDisk(id, (r) => r.status === "running" && turns("builder") === 2);
    await pauseNow(id, 2);
    await held.replace();
    expect(Object.keys(streamFiles()).filter((n) => n.endsWith(".credentials"))).toHaveLength(1);
    await restartPausedRun(id);
    fs.writeFileSync(path.join(base, "builder-3.jsonl"), stream([init("sess-builder"), said(`the environment held ${BETWEEN}`), result(`Done with ${BETWEEN}.`)]));
    const refused = await lib.resumeRun(id).then(() => null, (err: unknown) => err);
    if (refused === null) await settled(id);
    expect(await kept(id)).not.toContain(BETWEEN);
    expect(String(refused)).toMatch(/Not resumed: .*It stays paused; Stop ends the run/);
    expect([lib.getRun(id)?.status, turns("builder")]).toEqual(["paused", 2]);
  });

  it.each([
    ["masks all three values, the first from the older copy that could not be removed", { write: "EIO", remove: "EIO" }],
    ["does not read on, the first value being in no copy", { write: "ENOSPC" }],
  ])("a run at its second turn when the server restarts, its copy not written, an MCP server's value replaced in the pause and since: %s", async (_what, disk) => {
    const { id, held } = await holding("an MCP server's value");
    await pauseNow(id);
    await held.replace(BETWEEN);
    fs.writeFileSync(path.join(base, "builder-2.jsonl"), stream([init("sess-builder")]));
    hold("builder", 2);
    await lib.resumeRun(id).finally(copyFails(disk));
    await leftOnDisk(id, (r) => r.status === "running" && turns("builder") === 2);
    await held.replace();
    const left = await leftNow(id);
    fs.writeFileSync(path.join(base, "release-builder-2"), "");
    await restart(left, id);
    await printsThenEnds(id, [init("sess-builder"), said(`the environment held ${OLD}, ${BETWEEN}, ${NEW}`), result(`Done with ${OLD}, ${BETWEEN}, ${NEW}.`)]);
    const done = await settled(id);
    const text = await kept(id);
    for (const value of [OLD, BETWEEN, NEW]) expect(text).not.toContain(value);
    if ("remove" in disk) expect(done.summary).toBe(`Done with ${held.masked}, ${held.masked}, ${held.masked}.`);
    else expect(done.outputUnread).toBe(true);
  });

  const copies = () => Object.keys(streamFiles()).filter((n) => n.endsWith(".credentials"));
  const failed = stream([init("sess-checker"), result(verdict("it fails").replace('"result":"pass"', '"result":"fail"'))]);
  /** A run that held `what` and gave up: its acceptance check failed again after its one fix round, or it never left its deliverable. */
  async function gaveUp(what: string, over: "a failed check" | "a missed deliverable" = "a failed check", diskAgain = () => {}): Promise<{ id: string; held: Held }> {
    for (const n of [1, 2]) fs.writeFileSync(path.join(base, `checker-${n}.jsonl`), failed);
    fs.writeFileSync(path.join(base, "checker.jsonl"), stream([init("sess-checker"), result(verdict("ran it"))]));
    const run = await holding(what, over === "a failed check" ? { acceptance: GIVEN } : { deliverable: { kind: "paths", paths: ["app.js"] } }).finally(diskAgain);
    fs.writeFileSync(path.join(base, "builder-1.jsonl"), stream([result("Done.")]));
    letGo();
    // Between a look that failed and its fix round the record reads completed: wait for the end.
    await leftOnDisk(run.id, (r) => r.status === "gave_up");
    await settled(run.id);
    return run;
  }
  /** Resumed in the session that knows them, it quotes both values; its check passes now. */
  async function resumedQuoting(id: string): Promise<Run> {
    fs.writeFileSync(path.join(base, `builder-${turns("builder") + 1}.jsonl`), stream(quotes));
    await lib.resumeRun(id);
    return await settled(id);
  }
  async function restartGaveUp(id: string, files = (left: Record<string, string>) => left, as: Record<string, unknown> = {}): Promise<void> {
    const left = { ...(await leftOnDisk(id, (r) => as.status !== undefined || r.status === "gave_up")), files: files(streamFiles()) };
    await lib._resetCodingAgentStateForTests();
    fs.rmSync(streamDir(), { recursive: true, force: true });
    fs.writeFileSync(runsFile(), JSON.stringify(left.runs.map((r) => (r.id === id ? { ...r, ...as } : r))));
    putBackStreamFiles(left.files);
    vi.resetModules();
    lib = await import("@/lib/coding-agent");
    await lib.reconcileAfterRestart();
    if (as.status === "queued") await lib.pumpRunQueue();
    else if (as.status !== "completed") expect(lib.getRun(id)?.status).toBe("gave_up");
  }

  describe.each(["without", "with"])("a run that gave up, resumed %s a web server restart after its credential was replaced", (restarted) => {
    it.each([
      ["an account's key", "a failed check"],
      ["an MCP server's value", "a failed check"],
      ["an account's key", "a missed deliverable"],
      ["an MCP server's value", "a missed deliverable"],
    ] as const)("masks the old value and the new one: %s, after %s", async (what, over) => {
      const { id, held } = await gaveUp(what, over);
      await held.replace();
      if (restarted === "with") await restartGaveUp(id);
      if (over === "a missed deliverable") fs.writeFileSync(path.join(lib.getRun(id)!.directory, "app.js"), "1\n");
      await resumedQuoting(id);
      await expectMasked(id, held.masked);
      // It ended for good: nothing of it is kept.
      await vi.waitFor(() => expect(copies()).toEqual([]), { timeout: 10_000, interval: 20 });
    });
  });

  it.each([
    ["an account's key", "waited for a free slot"],
    ["an MCP server's value", "waited for a free slot"],
    ["an account's key", "was not handed back yet"],
    ["an MCP server's value", "was not handed back yet"],
  ] as const)("%s replaced since: a run whose copy is gone and whose fix round %s at the restart does not start that round", async (what, round) => {
    const { id, held } = await gaveUp(what);
    await held.replace();
    const before = turns("builder");
    fs.writeFileSync(path.join(base, `builder-${before + 1}.jsonl`), stream(quotes));
    // As it stood before that round: its check had failed.
    const acceptance = { ...(onDisk().find((r) => r.id === id)!.acceptance as object), fixRounds: 0 };
    const waits = { status: "queued", completedAt: null, queued: { at: Date.now(), start: { kind: "round", round: { round: 1, max: 1 }, roundsBefore: null } } };
    await restartGaveUp(id, () => ({}), { acceptance, ...(round === "waited for a free slot" ? waits : { status: "completed" }) });
    await vi.waitFor(() => expect(["queued", "completed"]).not.toContain(lib.getRun(id)?.status), { timeout: 20_000, interval: 20 });
    await settled(id);
    expect(await kept(id)).not.toContain(OLD);
    expect(turns("builder")).toBe(before);
    expect(lib.getRun(id)?.acceptance?.note).toMatch(/The fix round could not start.*Not resumed/);
  });

  it.each(["an account's key", "an MCP server's value"])("a run that gave up whose copy could not be written, %s replaced since, is not resumed after a restart", async (what) => {
    const { id, held } = await gaveUp(what, "a missed deliverable", copyFails({ write: "ENOSPC" }));
    await held.replace();
    const before = turns("builder");
    await restartGaveUp(id);
    fs.writeFileSync(path.join(base, `builder-${before + 1}.jsonl`), stream(quotes));
    const refused = await lib.resumeRun(id).then(() => null, (err: unknown) => err);
    if (refused === null) await settled(id);
    expect(await kept(id)).not.toContain(OLD);
    expect(String(refused)).toMatch(/Not resumed: .*It stays given up/);
    expect(lib.getRun(id)).toMatchObject({ status: "gave_up", resumable: true });
    expect(turns("builder")).toBe(before);
  });

  it.each(["an account's key", "an MCP server's value"])("a run that gave up whose copy could not be written, %s replaced since, is resumed by the same server, masked", async (what) => {
    const { id, held } = await gaveUp(what, "a missed deliverable", copyFails({ write: "ENOSPC" }));
    await held.replace();
    fs.writeFileSync(path.join(lib.getRun(id)!.directory, "app.js"), "1\n");
    await resumedQuoting(id);
    await expectMasked(id, held.masked);
  });

  it("still resumes a run that gave up whose copy could not be written when its account's key is the same: what it prints is masked", async () => {
    const { id, held } = await gaveUp("an account's key", "a missed deliverable", copyFails({ write: "ENOSPC" }));
    await restartGaveUp(id);
    fs.writeFileSync(path.join(lib.getRun(id)!.directory, "app.js"), "1\n");
    fs.writeFileSync(path.join(base, `builder-${turns("builder") + 1}.jsonl`), stream([init("sess-builder"), result(`Done with ${OLD}.`)]));
    await lib.resumeRun(id);
    expect(await settled(id)).toMatchObject({ status: "completed", summary: `Done with ${held.masked}.` });
    expect(await kept(id)).not.toContain(OLD);
  });

  it("masks a machine's token, the old and the new one, in a run on record as given up that is resumed after a restart", async () => {
    // No gate makes a team's run give up today, and only a team's run is handed that token: the record is made to say so.
    const { id, held } = await holding("a coding machine's token");
    await pauseNow(id);
    await held.replace();
    await restartGaveUp(id, undefined, { status: "gave_up", completedAt: Date.now(), resumable: true });
    await resumedQuoting(id);
    await expectMasked(id, held.masked);
    expect(copies()).toEqual([]);
  });

  it.each([
    ["an account's key", "is gone", () => ({})],
    ["an MCP server's value", "cannot be opened", (left: Record<string, string>) => Object.fromEntries(Object.keys(left).map((n) => [n, "damaged"]))],
  ])("a run that gave up, %s replaced since, is not resumed after a restart when the copy its record names %s", async (what, _how, files) => {
    const { id, held } = await gaveUp(what);
    await held.replace();
    const before = turns("builder");
    await restartGaveUp(id, files);
    fs.writeFileSync(path.join(base, `builder-${before + 1}.jsonl`), stream(quotes));
    const refused = await lib.resumeRun(id).then(() => null, (err: unknown) => err);
    if (refused === null) await settled(id);
    expect(await kept(id)).not.toContain(OLD);
    expect(String(refused)).toMatch(/Not resumed: .*It stays given up/);
    expect(turns("builder")).toBe(before);
  });

  it("refuses the resume of a paused run with no copy kept whose OpenAI key is replaced while it is being read back", async () => {
    await (await import("@/lib/coding-openai")).setOpenAIKey(`sk-proj-old${"a".repeat(40)}`);
    const { id } = await holding("an account's key");
    await pauseNow(id);
    fs.writeFileSync(path.join(process.env.HOME!, ".local/bin/codex"), "#!/bin/sh\n", { mode: 0o755 });
    vi.doMock("@/lib/coding-openai", async (importOriginal) => {
      const real = await importOriginal<typeof import("@/lib/coding-openai")>();
      let replaced = false;
      // The owner saves a new key right after the first of the two reads, whichever that is.
      const thenReplaced = async <T,>(read: Promise<T>): Promise<T> => {
        const value = await read;
        if (!replaced) {
          replaced = true;
          await real.setOpenAIKey(`sk-proj-new${"b".repeat(40)}`);
        }
        return value;
      };
      return { ...real, readOpenAIKey: () => thenReplaced(real.readOpenAIKey()), openAIKeyUnchangedSince: (since: number) => thenReplaced(real.openAIKeyUnchangedSince(since)) };
    });
    try {
      await restartPausedRun(id, () => ({}), { provider: "openai", anthropicAccount: null, credentialsCopy: null });
      const refused = String(await lib.resumeRun(id).then(() => null, (err: unknown) => err));
      expect(refused).toMatch(/Not resumed: .*\(its OpenAI key\).*It stays paused/);
    } finally {
      vi.doUnmock("@/lib/coding-openai");
    }
  });

  it.each([["could not be written: it is refused", null], ["is of an earlier version: it is not held against the run", undefined]])("a paused run on the ChatGPT sign-in, which may have started on an OpenAI key removed since, whose copy %s", async (_how, credentialsCopy) => {
    const { id } = await holding("an account's key");
    await pauseNow(id);
    const openai = await import("@/lib/coding-openai");
    const codexHome = path.join(path.dirname(runsFile()), "coding-agent-codex");
    fs.mkdirSync(codexHome, { recursive: true });
    fs.writeFileSync(path.join(codexHome, "auth.json"), JSON.stringify({ tokens: { access_token: "a", refresh_token: "r" } }));
    expect(openai.hasCodexLogin()).toBe(true);
    fs.writeFileSync(path.join(process.env.HOME!, ".local/bin/codex"), "#!/bin/sh\n", { mode: 0o755 });
    await restartPausedRun(id, () => ({}), { provider: "openai", anthropicAccount: null, credentialsCopy });
    const refused = String(await lib.resumeRun(id).then(() => null, (err: unknown) => err));
    if (credentialsCopy === null) expect(refused).toMatch(/Not resumed: .*\(its OpenAI key\).*It stays paused/);
    else expect(refused).not.toMatch(/its OpenAI key/);
  });

  it.each(["an account's key", "an MCP server's value"])("still resumes a run that gave up under an earlier version, with no copy kept: %s replaced since", async (what) => {
    const { id, held } = await gaveUp(what);
    await held.replace();
    await restartGaveUp(id, () => ({}), { credentialsCopy: undefined });
    await lib.resumeRun(id);
    expect(await settled(id)).toMatchObject({ status: "completed", summary: "Done." });
  });

  it("masks the old key and the new one in the fix round of a completed run, its key replaced while its checker looked", async () => {
    fs.writeFileSync(path.join(base, "checker-1.jsonl"), failed);
    fs.writeFileSync(path.join(base, "checker.jsonl"), stream([init("sess-checker"), result(verdict("ran it"))]));
    hold("checker", 1);
    const { id, held } = await holding("an account's key", { acceptance: GIVEN });
    fs.writeFileSync(path.join(base, "builder-1.jsonl"), stream([result("Done.")]));
    fs.writeFileSync(path.join(base, "builder-2.jsonl"), stream(quotes));
    letGo();
    await leftOnDisk(id, (r) => (r.acceptance as { state?: string }).state === "checking" && turns("checker") === 1);
    await held.replace();
    fs.writeFileSync(path.join(base, "release-checker-1"), "");
    await vi.waitFor(() => expect(turns("builder")).toBe(2), { timeout: 10_000, interval: 20 });
    await leftOnDisk(id, (r) => (r.acceptance as { state?: string }).state === "passed");
    await settled(id);
    await expectMasked(id, held.masked);
    await vi.waitFor(() => expect(copies()).toEqual([]), { timeout: 10_000, interval: 20 });
  });

  it("keeps no copy of a run that gave up once it is stopped after its resume", async () => {
    const stopped = await gaveUp("an account's key");
    expect(copies()).toEqual([`${stopped.id}.credentials`]);
    hold("builder", 3);
    await lib.resumeRun(stopped.id);
    await leftOnDisk(stopped.id, (r) => r.status === "running" && turns("builder") === 3);
    lib.stopRun(stopped.id);
    fs.writeFileSync(path.join(base, "release-builder-3"), "");
    expect((await settled(stopped.id)).status).toBe("stopped");
    expect(copies()).toEqual([]);
  });

  it("keeps no copy of a run that gave up once the owner accepts it as it is", async () => {
    const accepted = await gaveUp("an account's key");
    lib.acceptRun(accepted.id, "owner", null);
    expect(copies()).toEqual([]);
  });

  it("deletes the copy with the record of a run that gave up, and at the next boot when its folder is gone", async () => {
    const { id } = await gaveUp("an account's key");
    const left = streamFiles();
    fs.renameSync(lib.getRun(id)!.directory, path.join(base, "moved-away"));
    await restartGaveUp(id);
    expect(copies()).toEqual([]);
    putBackStreamFiles(left);
    expect(copies()).toEqual([`${id}.credentials`]);
    lib.clearFinishedRuns();
    expect(lib.getRun(id)).toBeNull();
    expect(copies()).toEqual([]);
  });

  it("starts a run all the same when its copy can be neither written nor removed", async () => {
    const diskAgain = copyFails({ write: "ENOSPC", remove: "EIO" });
    const { id } = await holding("an account's key").finally(diskAgain);
    expect(lib.getRun(id)?.status).toBe("running");
    await pauseNow(id);
  });

  it("refuses the resume of a run with no copy kept whose key was replaced between two earlier turns", async () => {
    const { id, held } = await holding("an account's key");
    await pauseNow(id);
    await held.replace();
    fs.writeFileSync(path.join(base, "builder-2.jsonl"), stream([init("sess-builder")]));
    hold("builder", 2);
    await lib.resumeRun(id);
    await leftOnDisk(id, (r) => r.status === "running" && turns("builder") === 2);
    await pauseNow(id, 2);
    await restartPausedRun(id, () => ({}));
    await expectRefused(id, "(its anthropic account)", 2);
  });

  it("resumes a paused run with no copy kept when the store has not had its account's key saved again: what it prints is masked", async () => {
    const { id, held } = await holding("an account's key");
    await pauseNow(id);
    await restartPausedRun(id, () => ({}));
    fs.writeFileSync(path.join(base, "builder-2.jsonl"), stream([init("sess-builder"), said(`the environment held ${OLD}`), result(`Done with ${OLD}.`)]));
    await lib.resumeRun(id);
    expect((await settled(id)).summary).toBe(`Done with ${held.masked}.`);
    expect(await kept(id)).not.toContain(OLD);
  });

  it.each([["with no copy kept", () => ({})], ["with the copy that says so", (left: Record<string, string>) => left]])("resumes a paused run that held no such credential, %s", async (_how, files) => {
    holdAfterInit();
    fs.writeFileSync(path.join(base, "builder-1.jsonl"), "");
    fs.writeFileSync(secretsFile(), "[]");
    const { id } = await lib.startRun({ task: "build", projectId: "site", source: "owner" });
    await leftOnDisk(id, (r) => r.status === "running" && r.sessionId === "sess-builder" && turns("builder") === 1);
    await pauseNow(id);
    await restartPausedRun(id, files);
    fs.writeFileSync(path.join(base, "builder-2.jsonl"), stream([init("sess-builder"), result("Done.")]));
    await lib.resumeRun(id);
    expect(await settled(id)).toMatchObject({ status: "completed", summary: "Done." });
  });

  describe("a new run that continues one that is over, what that one held replaced since (TASK-4156)", () => {
    const hash = (value: string) => createHash("sha256").update(value).digest("hex");
    const token = async (value: string, name: string) => (await import("@/lib/project-secrets")).setSecret({ name, value, scope: "site", inject: true });
    const KINDS: Record<string, Held> = {
      ...Object.fromEntries(["an account's key", "an account's renewed token", "an MCP server's value"].map((what) => [what, HELD[what]])),
      "the project's secret": { provider: "clawbox-ai", masked: "<secret:DEPLOY_TOKEN>", arm: async () => void (await token(OLD, "DEPLOY_TOKEN")), replace: async (by = NEW) => void (await token(by, "DEPLOY_TOKEN")) },
      "a one-run secret": {
        provider: "clawbox-ai",
        masked: "<secret:ONE_RUN_TOKEN>",
        arm: async () => {
          const secrets = await import("@/lib/project-secrets");
          await secrets.importSecret({ name: "ONE_RUN_TOKEN", value: OLD, scope: "site", source: "hermes", expiresAt: "run" });
          await secrets.setSecretInject({ name: "ONE_RUN_TOKEN", scope: "site", inject: true });
        },
        replace: async (by = NEW) => void (await token(by, "ONE_RUN_TOKEN")),
      },
    };
    const ONE_RUN_KIND = "a one-run secret";
    const HOW = ["completed", "gave_up"] as const;
    type How = (typeof HOW)[number];
    const cases = Object.keys(KINDS).flatMap((what) => HOW.map((how) => [what, how] as const));
    const STARTS_FRESH = (id: string) => `Starting fresh: a secret ${id} used has changed or is gone, so its session was left behind`;

    /** Turn `n` in the old session quotes `values`; in a new one the harness knows none of them, as a real one, but the old one if its first turn tells it. */
    function knows(n: number, ...values: string[]): void {
      fs.writeFileSync(path.join(base, `old-session-${n}.jsonl`), stream([init("sess-builder"), said(`the environment held ${values.join(" and ")}`), result(`Done with ${values.join(", then ")}.`)]));
      fs.writeFileSync(path.join(base, `builder-${n}.sh`), `case "$*" in *"--resume sess-builder"*) echo old > "$B/session-${n}"; cat "$B/old-session-${n}.jsonl"; exit 0 ;; esac\necho new > "$B/session-${n}"\ncase "$STDIN" in *${OLD}*) cat "$B/told-${n}.jsonl"; exit 0 ;; esac\n`);
      fs.writeFileSync(path.join(base, `told-${n}.jsonl`), stream([init("sess-new"), said(`I was told ${OLD}`), result(`Used ${OLD}.`)]));
      fs.writeFileSync(path.join(base, `builder-${n}.jsonl`), stream([init("sess-new"), result("Read the folder and went on.")]));
    }
    const sessionOf = (n: number) => fs.readFileSync(path.join(base, `session-${n}`), "utf-8").trim();
    /** A run that held `what`, over as `how`: it said nothing of it. */
    async function over(what: string | null, how: How, task = "build the invoice page"): Promise<string> {
      await (what ? KINDS[what].arm() : undefined);
      const config = path.join(root, "data", "config.json");
      fs.writeFileSync(config, JSON.stringify({ ...JSON.parse(fs.readFileSync(config, "utf-8")), coding_agent_inject_secrets: true, coding_agent_acceptance_checks: false }));
      if (!fs.existsSync(secretsFile())) fs.writeFileSync(secretsFile(), "[]");
      const { id } = await lib.startRun({ task, projectId: "site", source: "owner", provider: what ? KINDS[what].provider : "clawbox-ai", ...(how === "gave_up" ? { deliverable: { kind: "paths", paths: ["app.js"] } } : {}) });
      await leftOnDisk(id, (r) => r.status === how);
      await settled(id);
      return id;
    }
    /** The web server restarts with every run over; `as`: what the record of `id` is made to say, `list`: the records it finds. */
    async function restartOver(id: string, as: Record<string, unknown> = {}, list = (runs: DiskRun[]) => runs): Promise<void> {
      const files = streamFiles();
      const { runs, secrets } = await leftOnDisk(id, () => true);
      await lib._resetCodingAgentStateForTests();
      fs.writeFileSync(runsFile(), JSON.stringify(list(runs.map((r) => (r.id === id ? { ...r, ...as } : r)))));
      fs.writeFileSync(secretsFile(), secrets);
      putBackStreamFiles(files);
      vi.resetModules();
      lib = await import("@/lib/coding-agent");
      expect(await lib.reconcileAfterRestart()).toBe(0);
    }
    /** The new run that continues `id`, played to its end: its turn quotes `values` when it is given the old session. */
    async function goOn(id: string, values: string[], more: Record<string, unknown> = {}): Promise<{ next: Run; turn: number }> {
      const turn = turns("builder") + 1;
      knows(turn, ...values);
      const { id: nextId } = await lib.startRun({ task: "go on", projectId: "site", source: "owner", resumeRunId: id, ...more });
      expect(nextId).not.toBe(id);
      return { next: await settled(nextId), turn };
    }
    /** None of `values` in the run's record, log, summary or report, nor anywhere in the runs file. A run whose output is not read has no report. */
    async function expectNowhere(id: string, ...values: string[]): Promise<void> {
      const text = `${await kept(id, !lib.getRun(id)?.outputUnread)}\n${fs.readFileSync(runsFile(), "utf-8")}`;
      for (const value of values) expect(text).not.toContain(value);
    }
    /** All the box has on disk. */
    async function everyFile(): Promise<string> {
      const { openText } = await import("@/lib/project-secrets");
      const data = path.join(root, "data");
      const texts = (fs.readdirSync(data, { recursive: true }) as string[]).map((n) => path.join(data, n)).filter((f) => fs.statSync(f).isFile()).map((f) => fs.readFileSync(f, "latin1"));
      // And what is sealed in them, opened: the copies, and the marks on the records.
      for (const n of copies()) texts.push((await openText(n.replace(".credentials", ""), fs.readFileSync(path.join(streamDir(), n), "utf-8")))!);
      for (const r of onDisk()) texts.push((await openText(`${r.id}.marks`, String(r.credentialMarks)))!);
      return texts.join("\n");
    }
    function expectOldSessionMasked({ next, turn }: { next: Run; turn: number }, masked: string): void {
      expect(sessionOf(turn)).toBe("old");
      expect(next.progress.join("\n")).toContain(`the environment held ${masked} and ${masked}`);
      expect(next).toMatchObject({ status: "completed", summary: `Done with ${masked}, then ${masked}.` });
    }
    function expectFresh({ next, turn }: { next: Run; turn: number }, id: string): void {
      expect(sessionOf(turn)).toBe("new");
      expect(next).toMatchObject({ status: "completed", summary: "Read the folder and went on.", resumedFrom: id });
      expect(next.progress).toContain(STARTS_FRESH(id));
      expect(next.progress).not.toContain("Resuming the previous session");
    }

    it.each(cases)("with no restart, goes on in the old session with both values hidden: %s, %s", async (what, how) => {
      const id = await over(what, how);
      await KINDS[what].replace();
      const went = await goOn(id, [OLD, NEW]);
      await expectNowhere(went.next.id, OLD, NEW);
      expectOldSessionMasked(went, KINDS[what].masked);
    });

    it.each(cases)("after a web server restart, never shows the old value: %s, %s", async (what, how) => {
      const id = await over(what, how);
      await KINDS[what].replace();
      await restartOver(id);
      const went = await goOn(id, [OLD, NEW]);
      await expectNowhere(went.next.id, OLD, NEW);
      // Only a run that gave up left a copy to hide with, and never of a one-run secret.
      if (how === "gave_up" && what !== ONE_RUN_KIND) expectOldSessionMasked(went, KINDS[what].masked);
      else expectFresh(went, id);
    });

    it.each(cases.filter(([what]) => what !== ONE_RUN_KIND).flatMap(([what, how]) => [[what, how, "with no restart"], [what, how, "after a web server restart"]] as const))("not replaced, goes on in the old session as before: %s, %s, %s", async (what, how, when) => {
      const id = await over(what, how);
      if (when !== "with no restart") await restartOver(id);
      const went = await goOn(id, [OLD, OLD]);
      await expectNowhere(went.next.id, OLD);
      expectOldSessionMasked(went, KINDS[what].masked);
      expect(went.next.progress).toContain("Resuming the previous session");
      expect(went.next.task).toBe("go on");
    });

    it.each(HOW)("goes on in the old session of a %s run that held nothing, after a restart as before", async (how) => {
      const id = await over(null, how);
      await restartOver(id);
      const went = await goOn(id, ["nothing", "nothing"]);
      expectOldSessionMasked(went, "nothing");
    });

    it("goes on in the old session after a restart when an account's token was renewed after it had ended by itself", async () => {
      const id = await over("an account's renewed token", "completed");
      await restartOver(id);
      vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 11 * 60 * 60_000 });
      try {
        await KINDS["an account's renewed token"].replace();
        const went = await goOn(id, [NEW, NEW]);
        expectOldSessionMasked(went, "<secret:ANTHROPIC_ACCOUNT>");
      } finally {
        vi.useRealTimers();
      }
    });

    it("goes on in the old session after a restart when the work had moved to another account and neither key was replaced", async () => {
      const id = await over("an account's key", "completed");
      const pool = await import("@/lib/anthropic-accounts");
      const second = await pool.addApiKeyAccount({ label: "Personal", key: NEW });
      await pool.markLimited((await pool.readAccounts()).find((a) => a.id !== second.id)!.id, Date.now() + 60 * 60_000, "session");
      const moved = await goOn(id, [OLD, NEW]);
      expect(moved.next.anthropicAccount).toBe(second.id);
      expectOldSessionMasked(moved, "<secret:ANTHROPIC_ACCOUNT>");
      await restartOver(moved.next.id);
      const went = await goOn(moved.next.id, [OLD, NEW]);
      await expectNowhere(went.next.id, OLD, NEW);
      expectOldSessionMasked(went, "<secret:ANTHROPIC_ACCOUNT>");
    });

    it("tells the run that starts fresh what the first one was asked and how the last one ended", async () => {
      const first = await over("the project's secret", "completed");
      const { next: second } = await goOn(first, ["nothing", "nothing"]);
      await token(NEW, "DEPLOY_TOKEN");
      await restartOver(second.id);
      const went = await goOn(second.id, [OLD, NEW]);
      expectFresh(went, second.id);
      expect(went.next.task).toMatch(/^go on\n\nYou start in a new session: /);
      expect(went.next.task).toContain("What was asked there:\nbuild the invoice page");
      expect(went.next.task).toContain(`How ${second.id} ended:\nDone with nothing, then nothing.`);
    });

    it.each(["the project's secret", "an account's key", "an MCP server's value", ONE_RUN_KIND])("hides the first run's value two runs on, and starts fresh there after a restart: %s", async (what) => {
      const first = await over(what, "completed");
      await KINDS[what].replace();
      const { next: second } = await goOn(first, [OLD, NEW]);
      const third = await goOn(second.id, [OLD, NEW]);
      await expectNowhere(third.next.id, OLD, NEW);
      expectOldSessionMasked(third, KINDS[what].masked);
      await restartOver(third.next.id);
      // Nothing was replaced since the third started: what its session knows is the first one's.
      const fourth = await goOn(third.next.id, [OLD, NEW]);
      await expectNowhere(fourth.next.id, OLD, NEW);
      expectFresh(fourth, third.next.id);
    });

    it.each([
      ["cannot be opened", { credentialMarks: "not what was sealed" }],
      ["were not written when the server died", { credentialMarks: undefined, credentialsCopy: null }],
    ])("starts fresh after a restart when the marks of a run that continued another %s: the first one's key is not known then", async (_how, as) => {
      const first = await over("an account's key", "completed");
      await KINDS["an account's key"].replace();
      const { next: second } = await goOn(first, [OLD, NEW]);
      await restartOver(second.id, as);
      const went = await goOn(second.id, [OLD, NEW]);
      await expectNowhere(went.next.id, OLD, NEW);
      expectFresh(went, second.id);
    });

    it("does not hand a key pasted into the first task on to the run that starts fresh", async () => {
      const pasted = `sk-proj-${"madeup0123".repeat(4)}`;
      const { id } = await lib.startRun({ task: `build it with ${pasted}`, projectId: "site", source: "owner" });
      await settled(id);
      if (!fs.existsSync(secretsFile())) fs.writeFileSync(secretsFile(), "[]");
      await restartOver(id, { secretNames: ["DEPLOY_TOKEN"], secretScopes: { DEPLOY_TOKEN: "site" } });
      const went = await goOn(id, [OLD]);
      expectFresh(went, id);
      expect(went.next.task).toContain("What was asked there:\nbuild it with ");
      expect(JSON.stringify(went.next)).not.toContain(pasted);
    });

    const TYPED = `build it with ${OLD} as its key`;
    /** `went` started fresh, told `asked`, and the value typed into the first task is nowhere in it. */
    async function expectToldMasked(went: { next: Run; turn: number }, id: string, asked: string): Promise<void> {
      const text = await kept(went.next.id, true);
      for (const value of [OLD, NEW]) expect(text).not.toContain(value);
      expectFresh(went, id);
      expect(went.next.task).toContain(asked);
    }

    it.each([["the project's secret", "completed"], [ONE_RUN_KIND, "completed"], [ONE_RUN_KIND, "gave_up"]] as const)("does not hand on a value typed into the first task that the run held too: %s, %s", async (what, how) => {
      const id = await over(what, how, TYPED);
      await KINDS[what].replace();
      await restartOver(id);
      const went = await goOn(id, [OLD, NEW]);
      await expectToldMasked(went, id, `What was asked there:\nbuild it with ${KINDS[what].masked} as its key`);
      expect(lib.getRun(id)!.task).toBe(TYPED);
      // On disk it is where the owner typed it, and nowhere else.
      const files = (await everyFile()).split(`"task":${JSON.stringify(TYPED)}`).join("");
      if (what === ONE_RUN_KIND) for (const value of [OLD, hash(OLD)]) expect(files).not.toContain(value);
    });

    it.each(["the project's secret", ONE_RUN_KIND])("does not hand it on two runs later, where only the first run held the value: %s", async (what) => {
      const first = await over(what, "completed", TYPED);
      await KINDS[what].replace();
      const { next: second } = await goOn(first, [OLD, NEW]);
      await restartOver(second.id);
      const went = await goOn(second.id, [OLD, NEW]);
      await expectToldMasked(went, second.id, `What was asked there:\nbuild it with ${KINDS[what].masked} as its key`);
    });

    it("does not hand on a value typed into the first task that only the run after it held", async () => {
      const first = await over(null, "completed", TYPED);
      await token(OLD, "DEPLOY_TOKEN");
      const { next: second } = await goOn(first, [OLD, OLD]);
      await token(NEW, "DEPLOY_TOKEN");
      await restartOver(second.id);
      const went = await goOn(second.id, [OLD, NEW]);
      await expectToldMasked(went, second.id, "What was asked there:\nbuild it with <secret:DEPLOY_TOKEN> as its key");
    });

    it("leaves the first task out, and says so, when its record is of an earlier version", async () => {
      const id = await over("the project's secret", "completed", TYPED);
      await KINDS["the project's secret"].replace();
      await restartOver(id, { taskMasked: undefined, credentialMarks: undefined });
      const went = await goOn(id, [OLD, NEW]);
      await expectToldMasked(went, id, `What was asked there is left out: ${id} was started by an earlier version of ClawBox`);
      expect(went.next.task).not.toContain("build it with");
      expect(went.next.task).toContain(`How ${id} ended:\nDone.`);
    });

    it("hides the values it still knows in what the last run said, when another one is gone", async () => {
      await token(BETWEEN, "DEPLOY_TOKEN");
      const id = await over(ONE_RUN_KIND, "gave_up");
      await restartOver(id, { summary: `Used ${BETWEEN}.` });
      const went = await goOn(id, [OLD, BETWEEN]);
      expectFresh(went, id);
      expect(went.next.task).toContain(`How ${id} ended:\nUsed <secret:DEPLOY_TOKEN>.`);
      await expectNowhere(went.next.id, OLD);
      expect(await kept(went.next.id)).not.toContain(BETWEEN);
    });

    it("goes on in the old session after a restart when the first account cannot be read and the one the work was on can", async () => {
      const pool = await import("@/lib/anthropic-accounts");
      const unread = await pool.addApiKeyAccount({ label: "First", key: BETWEEN });
      const second = await pool.addApiKeyAccount({ label: "Second", key: OLD });
      const third = await pool.addApiKeyAccount({ label: "Third", key: NEW });
      const inAnHour = Date.now() + 60 * 60_000;
      await pool.markLimited(unread.id, inAnHour, "session");
      const first = await over(null, "completed");
      const { next: onSecond } = await goOn(first, ["nothing", "nothing"], { provider: "anthropic" });
      expect(onSecond.anthropicAccount).toBe(second.id);
      await pool.markLimited(second.id, inAnHour, "session");
      const { next: onThird } = await goOn(onSecond.id, [OLD, NEW]);
      expect(onThird.anthropicAccount).toBe(third.id);
      vi.doMock("@/lib/anthropic-accounts", async () => {
        const real = await vi.importActual<typeof import("@/lib/anthropic-accounts")>("@/lib/anthropic-accounts");
        return { ...real, readHeldCredential: async (id: string, since: number) => {
          if (id === unread.id) throw new Error("the secret store could not be read");
          return real.readHeldCredential(id, since);
        } };
      });
      try {
        await restartOver(onThird.id);
        const went = await goOn(onThird.id, [OLD, NEW]);
        await expectNowhere(went.next.id, OLD, NEW);
        expectOldSessionMasked(went, "<secret:ANTHROPIC_ACCOUNT>");
      } finally {
        vi.doUnmock("@/lib/anthropic-accounts");
      }
    });

    it.each(Object.keys(KINDS))("continued twice, goes on in the old session with what the run between held hidden too: %s", async (what) => {
      const { masked, replace } = KINDS[what];
      const first = await over(what, "completed");
      await replace(BETWEEN);
      await goOn(first, [OLD, BETWEEN]);
      await replace();
      const went = await goOn(first, [OLD, BETWEEN, NEW]);
      await expectNowhere(went.next.id, OLD, BETWEEN, NEW);
      expect(sessionOf(went.turn)).toBe("old");
      expect(went.next.summary).toBe(`Done with ${masked}, then ${masked}, then ${masked}.`);
      // After a restart nothing has the one between back.
      await restartOver(first);
      const after = await goOn(first, [OLD, BETWEEN, NEW]);
      await expectNowhere(after.next.id, OLD, BETWEEN, NEW);
      expectFresh(after, first);
    });

    it.each(Object.keys(KINDS).flatMap((what) => [[what, "replaced since", "new"], [what, "not replaced", what === ONE_RUN_KIND ? "new" : "old"]] as const))("continued twice, after a restart, where only the run between held a value: %s, %s, goes on in the %s session", async (what, since, session) => {
      const first = await over(null, "completed");
      await KINDS[what].arm();
      await goOn(first, [OLD, OLD], { provider: KINDS[what].provider });
      if (since === "replaced since") await KINDS[what].replace();
      await restartOver(first);
      const went = await goOn(first, [OLD, OLD]);
      await expectNowhere(went.next.id, OLD);
      if (session === "old") expectOldSessionMasked(went, KINDS[what].masked);
      else expectFresh(went, first);
    });

    it("keeps on the record of the run that continues another twice what the one between held: the next one after a restart starts fresh", async () => {
      const first = await over(null, "completed");
      await token(OLD, "DEPLOY_TOKEN");
      await goOn(first, [OLD, OLD]);
      await (await import("@/lib/project-secrets")).setSecretInject({ name: "DEPLOY_TOKEN", scope: "site", inject: false });
      const { next: second } = await goOn(first, [OLD, OLD]);
      await token(NEW, "DEPLOY_TOKEN");
      await restartOver(second.id);
      const went = await goOn(second.id, [OLD, OLD]);
      await expectNowhere(went.next.id, OLD);
      expectFresh(went, second.id);
    });

    it("does not hand on a value the first run was told and said, which only the one between held", async () => {
      fs.writeFileSync(path.join(base, "builder-1.jsonl"), stream([init("sess-builder"), result(`Built with ${OLD}.`)]));
      const first = await over(null, "completed", TYPED);
      await token(OLD, "DEPLOY_TOKEN");
      await goOn(first, [OLD, OLD]);
      await token(NEW, "DEPLOY_TOKEN");
      await restartOver(first);
      const went = await goOn(first, [OLD, NEW]);
      await expectToldMasked(went, first, "What was asked there:\nbuild it with <secret:DEPLOY_TOKEN> as its key");
      expect(went.next.task).toContain(`How ${first} ended is left out: its summary may hold a secret value the box can no longer tell.`);
    });

    it("goes on in the old session after a restart when the last run left a copy, which has the replaced value of the one before it", async () => {
      const first = await over("the project's secret", "completed");
      await token(NEW, "DEPLOY_TOKEN");
      const { next: second } = await goOn(first, [OLD, NEW], { deliverable: { kind: "paths", paths: ["app.js"] } });
      expect(second.status).toBe("gave_up");
      await restartOver(second.id);
      const went = await goOn(second.id, [OLD, NEW]);
      await expectNowhere(went.next.id, OLD, NEW);
      expectOldSessionMasked(went, "<secret:DEPLOY_TOKEN>");
    });

    /** A chain of two that an earlier version ran: neither record has marks, and the second tells of its own secrets only. */
    async function olderChain(what: string, since: "replaced" | "not replaced"): Promise<{ first: string; second: string; as: (r: DiskRun) => DiskRun }> {
      const first = await over(what, "completed");
      if (since === "replaced") await KINDS[what].replace();
      const { next: second } = await goOn(first, [NEW, NEW]);
      const as = (r: DiskRun): DiskRun => ({ ...r, taskMasked: undefined, credentialMarks: undefined, secretScopes: Object.fromEntries((r.secretNames as string[]).map((n) => [n, "site"])), ...(r.id === second.id ? { summary: `It said ${OLD}.` } : {}) });
      return { first, second: second.id, as };
    }

    it.each(["the project's secret", "an account's key"].flatMap((what) => [[what, "on the list"], [what, "no longer on the list"]] as const))("a run an earlier version continued, which did not know the first one's replaced value, starts fresh after a restart: %s, the first one %s", async (what, where) => {
      const { first, second, as } = await olderChain(what, "replaced");
      await restartOver(second, {}, (runs) => runs.map(as).filter((r) => where === "on the list" || r.id !== first));
      const went = await goOn(second, [OLD, NEW]);
      await expectToldMasked(went, second, `How ${second} ended is left out: its summary may hold a secret value the box can no longer tell.`);
      expect(went.next.task).toContain(`What was asked there is left out: ${where === "on the list" ? first : second} was started by an earlier version of ClawBox`);
    });

    it.each(["the project's secret", "an account's key"])("a run an earlier version continued goes on in the old session after a restart when nothing was replaced: %s", async (what) => {
      const { second, as } = await olderChain(what, "not replaced");
      await restartOver(second, {}, (runs) => runs.map(as));
      const went = await goOn(second, [OLD, OLD]);
      expect(await kept(went.next.id, true)).not.toContain(OLD);
      expectOldSessionMasked(went, KINDS[what].masked);
    });

    it("does not read on, with its copy gone, what a run that continues another prints, when only the first one's key was replaced", async () => {
      const first = await over("an account's key", "completed");
      await KINDS["an account's key"].replace();
      hold("builder", 2);
      const { id } = await lib.startRun({ task: "go on", projectId: "site", source: "owner", resumeRunId: first });
      const left = { ...(await leftOnDisk(id, (r) => r.status === "running" && turns("builder") === 2)), files: {} };
      fs.writeFileSync(path.join(base, "release-builder-2"), "");
      await restart(left, id);
      await printsThenEnds(id, quotes);
      expect((await settled(id)).outputUnread).toBe(true);
      expect(JSON.stringify(lib.getRun(id))).not.toContain(OLD);
    });

    it("does not read on what a run that continues another prints when the web server restarts under it", async () => {
      const first = await over("the project's secret", "completed");
      await KINDS["the project's secret"].replace();
      hold("builder", 2);
      const { id } = await lib.startRun({ task: "go on", projectId: "site", source: "owner", resumeRunId: first });
      const left = { ...(await leftOnDisk(id, (r) => r.status === "running" && turns("builder") === 2)), files: streamFiles() };
      fs.writeFileSync(path.join(base, "release-builder-2"), "");
      await restart(left, id);
      await printsThenEnds(id, quotes);
      expect((await settled(id)).outputUnread).toBe(true);
      await expectNowhere(id, OLD);
    });

    it.each(HOW)("leaves a one-run secret in no file once the run is over, nor once another continued it: %s", async (how) => {
      const id = await over(ONE_RUN_KIND, how);
      await vi.waitFor(() => expect(fs.readFileSync(secretsFile(), "utf-8")).not.toContain("ONE_RUN_TOKEN"), { timeout: 10_000, interval: 20 });
      expect(copies()).toHaveLength(how === "gave_up" ? 1 : 0);
      for (const value of [OLD, hash(OLD)]) expect(await everyFile()).not.toContain(value);
      const went = await goOn(id, [OLD, OLD], { deliverable: { kind: "paths", paths: ["app.js"] } });
      expect(went.next.status).toBe("gave_up");
      expect(copies()).toContain(`${went.next.id}.credentials`);
      for (const value of [OLD, hash(OLD)]) expect(await everyFile()).not.toContain(value);
    });

    it("leaves no copy of a completed run's credentials, only sealed marks that give no value back", async () => {
      const id = await over("an account's key", "completed");
      expect(copies()).toEqual([]);
      const record = JSON.stringify(onDisk().find((r) => r.id === id));
      for (const value of [OLD, hash(OLD)]) expect(record).not.toContain(value);
      const { openText } = await import("@/lib/project-secrets");
      expect(JSON.parse((await openText(`${id}.marks`, lib.getRun(id)!.credentialMarks!))!)).toEqual([{ name: "ANTHROPIC_ACCOUNT", mark: hash(OLD), until: null }]);
    });

    it.each([
      ["the project's secret", "replaced", "new"],
      ["the project's secret", "the same", "old"],
      ["an account's key", "replaced", "new"],
      ["an account's key", "the same", "old"],
      [null, "the same", "old"],
    ] as const)("a completed run of an earlier version, with no marks on its record, holding %s, %s: goes on in the %s session", async (what, since, session) => {
      const id = await over(what, "completed");
      if (since === "replaced") await KINDS[what!].replace();
      await restartOver(id, { credentialMarks: undefined });
      const { next, turn } = await goOn(id, [OLD]);
      expect(sessionOf(turn)).toBe(session);
      if (what) await expectNowhere(next.id, OLD);
    });

    const CLEARED = "no longer on the list";
    const WHEN = [["on the same server", false], ["after a web server restart", true]] as const;
    /** A run that gave up holding BETWEEN, and a completed one that went on in its session and held `what` too. */
    async function goneOnWith(what: string): Promise<{ first: string; second: string }> {
      await token(BETWEEN, "DEPLOY_TOKEN");
      const first = await over(null, "gave_up");
      await KINDS[what].arm();
      const { next: second } = await goOn(first, ["nothing", "nothing"], { provider: KINDS[what].provider });
      expect(second).toMatchObject({ status: "completed", sessionId: "sess-builder" });
      return { first, second: second.id };
    }
    /** The run itself, resumed in place and played to its end: its turn quotes `values` when it is given the old session. */
    async function resumed(id: string, ...values: string[]): Promise<{ next: Run; turn: number }> {
      const turn = turns("builder") + 1;
      knows(turn, ...values);
      await lib.resumeRun(id);
      return { next: await settled(id), turn };
    }
    /** Its Resume is refused in one plain sentence, nothing is started, and its record is as it was. */
    async function expectNotResumed(id: string, ...values: string[]): Promise<void> {
      const before = { turns: turns("builder"), run: lib.getRun(id), disk: onDisk().find((r) => r.id === id) };
      knows(before.turns + 1, ...values);
      const refused = await lib.resumeRun(id).then(() => null, (err: unknown) => err as Error);
      // Taken, it is played to its end: what it printed must be masked all the same.
      if (refused === null) await settled(id);
      await expectNowhere(id, ...values);
      expect(refused?.message).toBe("Not resumed: another run has gone on in this run's session since, and that session may know a secret value the box can no longer hide. Start a new run instead.");
      expect({ turns: turns("builder"), run: lib.getRun(id), disk: onDisk().find((r) => r.id === id) }).toEqual(before);
    }
    /** An unrelated run in a session of its own. */
    async function unrelated(): Promise<string> {
      fs.writeFileSync(path.join(base, `builder-${turns("builder") + 1}.jsonl`), stream([init("sess-other"), result("Something else.")]));
      const { id } = await lib.startRun({ task: "something else", projectId: "site", source: "owner" });
      expect(await settled(id)).toMatchObject({ status: "completed", sessionId: "sess-other" });
      return id;
    }

    it.each(Object.keys(KINDS).flatMap((what) => WHEN.map(([when, restarted]) => [what, when, restarted] as const)))("starts fresh where the run that went on in the session and held %s was cleared, %s", async (what, _when, restarted) => {
      const { first, second } = await goneOnWith(what);
      expect(lib.clearFinishedRuns()).toBe(1);
      expect(lib.getRun(second)).toBeNull();
      // What is kept for it names no value, and not the one-run secret either.
      for (const text of [OLD, hash(OLD), "ONE_RUN_TOKEN"]) expect(fs.readFileSync(runsFile(), "utf-8")).not.toContain(text);
      await KINDS[what].replace();
      if (restarted) await restartOver(first);
      await expectNotResumed(first, OLD, BETWEEN);
      const went = await goOn(first, [OLD, BETWEEN]);
      await expectNowhere(went.next.id, OLD, BETWEEN);
      expectFresh(went, first);
      expect(went.next.task).toContain(`How ${first} ended is left out`);
    });

    it.each(["standard", "everything"].flatMap((mode) => WHEN.map(([when, restarted]) => [mode, when, restarted] as const)))("starts fresh where the run that went on in the session made room for newer ones, history kept: %s, %s", async (mode, _when, restarted) => {
      const { first, second } = await goneOnWith("the project's secret");
      const config = path.join(root, "data", "config.json");
      fs.writeFileSync(config, JSON.stringify({ ...JSON.parse(fs.readFileSync(config, "utf-8")), coding_agent_history_retention: mode }));
      await restartOver(first, {}, (runs) => [
        ...Array.from({ length: 31 }, (_, n) => ({ ...runs.find((r) => r.id === second)!, id: `run-filler${String(n).padStart(2, "0")}`, sessionId: `sess-${n}`, resumedFrom: null })),
        ...runs,
      ]);
      await unrelated();
      expect(lib.listRuns(100).map((r) => r.id)).not.toContain(second);
      await token(NEW, "DEPLOY_TOKEN");
      if (restarted) await restartOver(lib.listRuns(1)[0].id);
      await expectNotResumedFromAnywhere(first);
      const went = await goOn(first, [OLD, NEW]);
      await expectNowhere(went.next.id, OLD, NEW);
      expectFresh(went, first);
    });
    /** As expectNotResumed, of a run that may lie in the older history: what a Resume takes back from there is its record as it lay. */
    async function expectNotResumedFromAnywhere(id: string, markedNow = false): Promise<void> {
      const before = { run: lib.getRun(id), turns: turns("builder") };
      knows(before.turns + 1, OLD, NEW);
      await expect(lib.resumeRun(id)).rejects.toThrow("Not resumed: another run has gone on in this run's session since");
      expect(turns("builder")).toBe(before.turns);
      if (before.run) expect(lib.getRun(id)).toEqual({ ...before.run, ...(markedNow ? { sessionKnowsMore: true } : {}) });
      await expectNotResumed(id, OLD, NEW);
    }

    it.each(["resumed in place", "continued by a new run"].flatMap((how) => [[how, "stays", false], [how, "is cleared", true]] as const))("a run that gave up is not %s with what its session knew before another run went on there meanwhile, which %s", async (how, _what, cleared) => {
      await token(BETWEEN, "DEPLOY_TOKEN");
      const first = await over(null, "gave_up");
      const go = () => (how === "resumed in place" ? lib.resumeRun(first) : lib.startRun({ task: "go on", projectId: "site", source: "owner", resumeRunId: first }));
      let between: Run | null = null;
      let before: unknown;
      mcpPlan.hold = async () => {
        await token(OLD, "DEPLOY_TOKEN");
        between = (await goOn(first, ["nothing", "nothing"])).next;
        await token(NEW, "DEPLOY_TOKEN");
        if (cleared) expect(lib.clearFinishedRuns()).toBe(1);
        before = { turns: turns("builder"), runs: lib.listRuns(100).length };
        knows(turns("builder") + 1, OLD);
      };
      const refused = await go().then(async (r) => { await settled(r.id); return null; }, (err: unknown) => err as Error);
      expect(between).toMatchObject({ status: "completed", sessionId: "sess-builder" });
      expect(fs.readFileSync(runsFile(), "utf-8")).not.toContain(OLD);
      expect(refused?.message).toBe("Another run has just gone on in the same session. Try again.");
      expect({ turns: turns("builder"), runs: lib.listRuns(100).length }).toEqual(before);
      expect(lib.getRun(first)!.status).toBe("gave_up");
      // What the cleared one held cannot be had back: asked again, it does not go on there.
      if (cleared) {
        const again = turns("builder") + 1;
        knows(again, OLD);
        const next = await go().then(async (r) => { await settled(r.id); return r.id; }, () => null);
        if (how === "resumed in place") expect(next).toBeNull();
        else expect(sessionOf(again)).toBe("new");
        await expectNowhere(next ?? first, OLD);
        return;
      }
      // Asked again, it goes on there with what that run held hidden too.
      const turn = turns("builder") + 1;
      const { id } = await go();
      await settled(id);
      await expectNowhere(id, OLD);
      expect(sessionOf(turn)).toBe("old");
      expect(lib.getRun(id)!.summary).toContain("<secret:DEPLOY_TOKEN>");
    });

    it.each([...WHEN.map(([when, restarted]) => [when, restarted, null] as const), ...(["written", "read"] as const).flatMap((fault) => WHEN.map(([when, restarted]) => [`its record could not be ${fault}, ${when}`, restarted, fault] as const))])("starts fresh where a run in the older history has its session go on later with a secret, and that run is cleared, %s", async (_when, restarted, fault) => {
      const first = await over(null, "gave_up");
      const { next: second } = await goOn(first, ["nothing", "nothing"]);
      const config = path.join(root, "data", "config.json");
      fs.writeFileSync(config, JSON.stringify({ ...JSON.parse(fs.readFileSync(config, "utf-8")), coding_agent_history_retention: "everything" }));
      // `first` alone makes room: it lies behind thirty others when the next one starts.
      await restartOver(first, {}, (runs) => [
        runs.find((r) => r.id === second.id)!,
        ...Array.from({ length: 30 }, (_, n) => ({ ...runs.find((r) => r.id === second.id)!, id: `run-filler${String(n).padStart(2, "0")}`, sessionId: `sess-${n}`, resumedFrom: null })),
        runs.find((r) => r.id === first)!,
      ]);
      await unrelated();
      const older = path.join(root, "data", "coding-agent-history", `${first}.json`);
      expect(JSON.parse(fs.readFileSync(older, "utf-8")).sessionKnowsMore).toBeUndefined();
      await token(OLD, "DEPLOY_TOKEN");
      await goOn(second.id, [OLD, OLD]);
      if (fault === "written") fs.chmodSync(path.dirname(older), 0o555);
      if (fault === "read") fs.chmodSync(older, 0o000);
      try {
        lib.clearFinishedRuns();
      } finally {
        fs.chmodSync(path.dirname(older), 0o755);
        fs.chmodSync(older, 0o600);
      }
      const marked = JSON.parse(fs.readFileSync(older, "utf-8"));
      expect(marked).toMatchObject({ id: first, status: "gave_up" });
      expect(marked.sessionKnowsMore).toBe(fault ? undefined : true);
      await token(NEW, "DEPLOY_TOKEN");
      const other = await unrelated();
      if (restarted) await restartOver(other);
      await expectNotResumedFromAnywhere(first, !!fault);
      const went = await goOn(first, [OLD, NEW]);
      await expectNowhere(went.next.id, OLD, NEW);
      expectFresh(went, first);
    });

    it.each(["resumed in place", "continued by a new run"])("a run that gave up is %s with what a run already listed held hidden, though that one is cleared meanwhile", async (how) => {
      const first = await over(null, "gave_up");
      await token(OLD, "DEPLOY_TOKEN");
      const { next: listed } = await goOn(first, [OLD, OLD]);
      await token(NEW, "DEPLOY_TOKEN");
      mcpPlan.hold = async () => {
        expect(lib.clearFinishedRuns()).toBe(1);
        expect(lib.getRun(listed.id)).toBeNull();
      };
      const turn = turns("builder") + 1;
      knows(turn, OLD, NEW);
      const { id } = await (how === "resumed in place" ? lib.resumeRun(first) : lib.startRun({ task: "go on", projectId: "site", source: "owner", resumeRunId: first }));
      await settled(id);
      expect(mcpPlan.hold).toBeNull();
      await expectNowhere(id, OLD, NEW);
      expect(sessionOf(turn)).toBe("old");
      expect(lib.getRun(id)!.summary).toContain("<secret:DEPLOY_TOKEN>");
    });

    it.each(WHEN)("goes on in the session where the cleared run held nothing, %s", async (_when, restarted) => {
      const first = await over(null, "gave_up");
      await goOn(first, ["nothing", "nothing"]);
      expect(lib.clearFinishedRuns()).toBe(1);
      if (restarted) await restartOver(first);
      expect(sessionOf((await resumed(first, "nothing", "nothing")).turn)).toBe("old");
      expectOldSessionMasked(await goOn(first, ["nothing", "nothing"]), "nothing");
    });

    it("goes on in the session where a run that stays was given all the cleared one held", async () => {
      const first = await over("the project's secret", "completed");
      await token(NEW, "DEPLOY_TOKEN");
      const { next: second } = await goOn(first, [OLD, NEW], { deliverable: { kind: "paths", paths: ["app.js"] } });
      expect(second.status).toBe("gave_up");
      expect(lib.clearFinishedRuns()).toBe(1);
      await restartOver(second.id);
      const again = await resumed(second.id, OLD, NEW);
      expect(sessionOf(again.turn)).toBe("old");
      const went = await goOn(second.id, [OLD, NEW]);
      await expectNowhere(went.next.id, OLD, NEW);
      expectOldSessionMasked(went, "<secret:DEPLOY_TOKEN>");
    });

    it.each([["the project's secret", [BETWEEN, OLD, NEW]], ["an account's key", [BETWEEN, OLD]], ["an MCP server's value", [BETWEEN, OLD]], [ONE_RUN_KIND, [BETWEEN, OLD, NEW]]] as const)("a run that gave up is resumed in its session with what another that went on there held hidden too: %s", async (what, values) => {
      const { first, second } = await goneOnWith(what);
      await KINDS[what].replace();
      const { next, turn } = await resumed(first, ...values);
      await expectNowhere(first, ...values);
      expect(sessionOf(turn)).toBe("old");
      const masked = values.map((v) => (v === BETWEEN ? "<secret:DEPLOY_TOKEN>" : KINDS[what].masked));
      expect(next).toMatchObject({ status: "gave_up", summary: `Done with ${masked.join(", then ")}.` });
      // It was given all the other one held: that one cleared, its own copy has it after a restart, but for a one-run secret.
      expect(lib.clearFinishedRuns()).toBe(1);
      expect(lib.getRun(second)).toBeNull();
      await restartOver(first);
      const went = await goOn(first, [...values]);
      await expectNowhere(went.next.id, ...values);
      expect(sessionOf(went.turn)).toBe(what === ONE_RUN_KIND ? "new" : "old");
    });

    it.each(Object.keys(KINDS))("after a restart, a run that gave up is not resumed once another went on in its session and its value is gone: %s", async (what) => {
      const { first } = await goneOnWith(what);
      await KINDS[what].replace();
      await restartOver(first);
      await expectNotResumed(first, OLD, BETWEEN);
      const went = await goOn(first, [OLD, BETWEEN]);
      await expectNowhere(went.next.id, OLD, BETWEEN);
      expectFresh(went, first);
    });

    it("after a restart, a run that gave up in a copy of its own is refused before that copy is put back: its record and the disk stay as they were", async () => {
      const { git, dir } = await shopRepository();
      writeConfig({ coding_agent_inject_secrets: true, coding_agent_acceptance_checks: false });
      const save = async (value: string) => (await import("@/lib/project-secrets")).setSecret({ name: "DEPLOY_TOKEN", value, scope: "shop", inject: true });
      const { id: first } = await lib.startRun({ task: "build the invoice page", directory: "shop", source: "owner", deliverable: { kind: "paths", paths: ["app.js"] } });
      expect((await settled(first)).status).toBe("gave_up");
      await save(OLD);
      const { next: second } = await goOn(first, ["nothing", "nothing"], { projectId: undefined });
      expect(second).toMatchObject({ status: "completed", sessionId: "sess-builder" });
      await save(NEW);
      await restartOver(first);
      // It left nothing on its branch: its settle took the copy and the branch away.
      const copy = lib.getRun(first)!.worktree!;
      expect(copy).toMatchObject({ removed: true, branchRemoved: true });
      expect(fs.existsSync(copy.path)).toBe(false);
      // Saved once by this server first: it fills in the fields a record lacks.
      await unrelated();
      const before = onDisk().find((r) => r.id === first);
      await expectNotResumed(first, OLD, NEW);
      expect(fs.existsSync(copy.path)).toBe(false);
      expect(git(dir, "branch", "--list", copy.branch)).toBe("");
      // Nor does another run's start write a change down.
      await unrelated();
      expect(onDisk().find((r) => r.id === first)).toEqual(before);
      const went = await goOn(first, [OLD, NEW], { projectId: undefined });
      await expectNowhere(went.next.id, OLD, NEW);
      expectFresh(went, first);
    });

    it("after a restart, a run that gave up is resumed where nothing it or the other one held was replaced", async () => {
      const first = await over("the project's secret", "gave_up");
      await goOn(first, [OLD, OLD]);
      await restartOver(first);
      const { next, turn } = await resumed(first, OLD, OLD);
      await expectNowhere(first, OLD);
      expect(sessionOf(turn)).toBe("old");
      expect(next.summary).toBe("Done with <secret:DEPLOY_TOKEN>, then <secret:DEPLOY_TOKEN>.");
    });

    it.each(WHEN.flatMap(([when, restarted]) => [[when, "", restarted, false], [when, `, an unrelated run ${CLEARED}`, restarted, true]] as const))("a run that gave up and nobody continued is resumed in its own session, %s%s", async (_when, _cleared, restarted, clears) => {
      const first = await over("the project's secret", "gave_up");
      if (clears) {
        await unrelated();
        expect(lib.clearFinishedRuns()).toBe(1);
      }
      await token(NEW, "DEPLOY_TOKEN");
      if (restarted) await restartOver(first);
      fs.writeFileSync(path.join(lib.getRun(first)!.directory, "app.js"), "1\n");
      const went = await resumed(first, OLD, NEW);
      await expectNowhere(first, OLD, NEW);
      expectOldSessionMasked(went, "<secret:DEPLOY_TOKEN>");
      expect(went.next.task).toBe("build the invoice page");
    });

    it.each([["go on, and open a pull request", true], ["go on. Do not open a pull request.", false]] as const)("asks the new request alone whether a pull request is refused, not the first task it is told of: %s", async (task, opens) => {
      const first = await over("the project's secret", "completed", "build the invoice page. Do not open a pull request.");
      await token(NEW, "DEPLOY_TOKEN");
      const config = path.join(root, "data", "config.json");
      fs.writeFileSync(config, JSON.stringify({ ...JSON.parse(fs.readFileSync(config, "utf-8")), coding_agent_auto_pr: true }));
      await restartOver(first);
      const { next, turn } = await goOn(first, [OLD, NEW], { task });
      expect(sessionOf(turn)).toBe("new");
      expect(next.task).toContain("What was asked there:\nbuild the invoice page. Do not open a pull request.");
      expect(next.progress.includes(`Working on clawbox/${next.id}, for a pull request into beta`)).toBe(opens);
      // The record says which words are its own, for what is asked of it later.
      await restartOver(next.id);
      expect(lib.getRun(next.id)!.task.slice(0, lib.getRun(next.id)!.taskOwnLength)).toBe(task);
    });

    it("quotes the new request alone in the pull request, not what the run was told of the session it left behind", async () => {
      const first = await over("the project's secret", "completed", "build the invoice page");
      await token(NEW, "DEPLOY_TOKEN");
      const config = path.join(root, "data", "config.json");
      fs.writeFileSync(config, JSON.stringify({ ...JSON.parse(fs.readFileSync(config, "utf-8")), coding_agent_auto_pr: true }));
      await restartOver(first);
      const { openPullRequest } = await import("@/lib/coding-pr");
      commit.sha = "abc1234";
      const turn = turns("builder") + 1;
      knows(turn, OLD, NEW);
      fs.writeFileSync(path.join(base, `builder-${turn}.jsonl`), stream([
        init("sess-new"),
        { type: "assistant", message: { content: [{ type: "tool_use", id: "w-1", name: "Write", input: { file_path: path.join(root, "data", "code-projects", "site", "index.html") } }] } },
        { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "w-1", content: "ok" }] } },
        result("Added it."),
      ]));
      const { id } = await lib.startRun({ task: "add a totals line", projectId: "site", source: "owner", resumeRunId: first });
      const next = await settled(id);
      expect(sessionOf(turn)).toBe("new");
      await vi.waitFor(() => expect(openPullRequest).toHaveBeenCalled(), { timeout: 20_000, interval: 20 });
      const { body } = vi.mocked(openPullRequest).mock.calls.at(-1)![0];
      expect(next.task).toContain("You start in a new session");
      expect(body).toMatch(/\*\*Task\*\*\s+add a totals line\s+Run `/);
      for (const told of ["You start in a new session", "build the invoice page"]) expect(body).not.toContain(told);
    });

    it.each([["a very long chain", null], ["a chain that closes on itself", "run-link0001"]] as const)("tells the run that starts fresh the first task of %s", async (_what, before) => {
      const id = await over("the project's secret", "completed", "the last task");
      await token(NEW, "DEPLOY_TOKEN");
      const link = (n: number) => `run-link${String(n).padStart(4, "0")}`;
      await restartOver(id, { resumedFrom: link(1) }, (runs) => [
        ...runs,
        ...Array.from({ length: 25 }, (_, i) => ({ ...runs.find((r) => r.id === id)!, id: link(i + 1), task: `task ${25 - i} of the chain`, sessionId: `sess-${i}`, resumedFrom: i < 24 ? link(i + 2) : before })),
      ]);
      const went = await goOn(id, [OLD, NEW]);
      expectFresh(went, id);
      expect(went.next.task).toContain("What was asked there:\ntask 1 of the chain");
    });
  });
});

describe("a run paused with acceptance checks off, its own secret replaced in the pause (TASK-4067)", () => {
  const REPLACED = "a-new-token-saved-in-the-pause-0123";
  /** A builder with no acceptance checks that held DEPLOY_TOKEN, paused; resumed, it quotes the value it held. */
  async function paused(): Promise<string> {
    await withSecrets(false);
    writeConfig({ coding_agent_inject_secrets: true, coding_agent_acceptance_checks: false });
    holdAfterInit();
    fs.writeFileSync(path.join(base, "builder-1.jsonl"), "");
    const started = await lib.startRun({ task: "build", projectId: "site", source: "owner" });
    await leftOnDisk(started.id, (r) => r.status === "running" && r.sessionId === "sess-builder" && (r.secretNames as string[]).includes("DEPLOY_TOKEN") && turns("builder") === 1);
    expect(lib.getRun(started.id)?.acceptance ?? null).toBeNull();
    lib.pauseRun(started.id);
    fs.writeFileSync(path.join(base, "release-builder-1"), "");
    await vi.waitFor(() => expect(lib.getRun(started.id)?.status).toBe("paused"), { timeout: 20_000, interval: 20 });
    expect(await lib.waitForRunSettled(started.id, 20_000)).toBe(true);
    fs.writeFileSync(path.join(base, "builder-2.jsonl"), stream([init("sess-builder"), said(`token.txt holds ${STORED}`), result(`Done; it was ${STORED}, now ${REPLACED}.`)]));
    return started.id;
  }
  const replace = async () => (await import("@/lib/project-secrets")).setSecret({ name: "DEPLOY_TOKEN", value: REPLACED, scope: "site", inject: true });
  async function restartNow(id: string): Promise<void> {
    const left = await leftOnDisk(id, (r) => r.status === "paused");
    await lib._resetCodingAgentStateForTests();
    fs.writeFileSync(runsFile(), JSON.stringify(left.runs));
    vi.resetModules();
    lib = await import("@/lib/coding-agent");
    expect(await lib.reconcileAfterRestart()).toBe(0);
  }

  it("masks the old value and the new one in what the resumed run prints", async () => {
    const id = await paused();
    await replace();
    await lib.resumeRun(id);
    const done = await settled(id);
    expect(done.summary).toBe("Done; it was <secret:DEPLOY_TOKEN>, now <secret:DEPLOY_TOKEN>.");
    expect(await kept(id)).not.toContain(STORED);
    expect(await kept(id)).not.toContain(REPLACED);
  });

  it("never shows the old value once the web server restarted: it cannot be had back, so the resume is refused and the run stays paused", async () => {
    const id = await paused();
    await replace();
    await restartNow(id);
    const refused = await lib.resumeRun(id).then(() => null, (err: unknown) => err);
    if (refused === null) await settled(id);
    expect(await kept(id)).not.toContain(STORED);
    expect(String(refused)).toMatch(/Not resumed: .*\(DEPLOY_TOKEN\).*It stays paused; Stop ends the run/);
    expect([lib.getRun(id)?.status, turns("builder")]).toEqual(["paused", 1]);
  });

  it("still resumes after a restart when it is handed the same value again", async () => {
    const id = await paused();
    await restartNow(id);
    await lib.resumeRun(id);
    const done = await settled(id);
    expect(done.status).toBe("completed");
    expect(await kept(id)).not.toContain(STORED);
  });
});

describe("a run that gave up, its own secret replaced before it is resumed (TASK-4155)", () => {
  const REPLACED = "a-new-token-saved-since-it-gave-up-0123";
  const GONE_UP = { deliverable: { kind: "paths", paths: ["app.js"] } } as const;
  const failedVerdict = (evidence = "it fails") => verdict(evidence).replace('"result":"pass"', '"result":"fail"');

  /** The next turn of the builder's session quotes `values`. */
  function nextQuotes(...values: string[]): void {
    fs.writeFileSync(path.join(base, `builder-${turns("builder") + 1}.jsonl`), stream([init("sess-builder"), said(`token.txt holds ${values.join(", ")}`), result(`Done; it held ${values.join(", ")}.`)]));
  }
  /** A builder that held DEPLOY_TOKEN — and ONE_RUN_TOKEN with `oneRun` — and gave up: with no checks it never left its deliverable, else its check failed again after its fix round. */
  async function gaveUp({ oneRun = false, checks = false } = {}): Promise<string> {
    await withSecrets(oneRun);
    writeConfig({ coding_agent_inject_secrets: true, ...(checks ? {} : { coding_agent_acceptance_checks: false }) });
    for (const n of [1, 2]) fs.writeFileSync(path.join(base, `checker-${n}.jsonl`), stream([init("sess-checker"), result(failedVerdict())]));
    fs.writeFileSync(path.join(base, "checker.jsonl"), stream([init("sess-checker"), result(verdict(`token.txt holds ${STORED}`))]));
    const { id } = await lib.startRun({ task: "build", projectId: "site", source: "owner", ...(checks ? { acceptance: GIVEN } : GONE_UP) });
    await leftOnDisk(id, (r) => r.status === "gave_up");
    await settled(id);
    expect(lib.getRun(id)?.acceptance != null).toBe(checks);
    expect(lib.getRun(id)?.secretNames).toEqual(oneRun ? ["DEPLOY_TOKEN", "ONE_RUN_TOKEN"] : ["DEPLOY_TOKEN"]);
    return id;
  }
  const save = async (value: string, name = "DEPLOY_TOKEN") => (await import("@/lib/project-secrets")).setSecret({ name, value, scope: "site", inject: true });
  const leaveDeliverable = (id: string) => fs.writeFileSync(path.join(lib.getRun(id)!.directory, "app.js"), "1\n");
  /** The web server restarts over the run that gave up; `as` and `secrets`: its record, and the store, as they lay then. */
  async function restartNow(id: string, as: Record<string, unknown> = {}, secrets?: string): Promise<void> {
    const left = await leftOnDisk(id, (r) => r.status === "gave_up");
    const files = streamFiles();
    await lib._resetCodingAgentStateForTests();
    fs.writeFileSync(runsFile(), JSON.stringify(left.runs.map((r) => (r.id === id ? { ...r, ...as } : r))));
    if (secrets !== undefined) fs.writeFileSync(secretsFile(), secrets);
    putBackStreamFiles(files);
    vi.resetModules();
    lib = await import("@/lib/coding-agent");
    expect(await lib.reconcileAfterRestart()).toBe(0);
    expect(lib.getRun(id)?.status).toBe("gave_up");
  }
  async function expectHidden(id: string, ...values: string[]): Promise<void> {
    const text = `${await kept(id)}\n${fs.readFileSync(runsFile(), "utf-8")}`;
    for (const value of values) expect(text).not.toContain(value);
  }
  async function resumedTo(id: string, status: string): Promise<Run> {
    await lib.resumeRun(id);
    const done = await settled(id);
    expect(done.status).toBe(status);
    return done;
  }
  /** The resume is refused for `names`, no turn is started and the run stays given up. */
  async function expectRefused(id: string, names: string, ...values: string[]): Promise<void> {
    const before = turns("builder");
    nextQuotes(...values);
    const refused = await lib.resumeRun(id).then(() => null, (err: unknown) => err);
    // Taken, it is played to its end: what it printed must be masked all the same.
    if (refused === null) await settled(id);
    await expectHidden(id, ...values);
    expect(String(refused)).toMatch(new RegExp(`Not resumed: .*\\(${names}\\).*It stays given up`));
    expect(lib.getRun(id)).toMatchObject({ status: "gave_up", resumable: true });
    expect(turns("builder")).toBe(before);
  }
  /** Every file under the data folder, and what the sealed copy of the run holds once it is opened. */
  async function allOnDisk(id: string): Promise<string> {
    const data = path.join(root, "data");
    const texts = (fs.readdirSync(data, { recursive: true }) as string[]).map((n) => path.join(data, n)).filter((f) => fs.statSync(f).isFile()).map((f) => fs.readFileSync(f, "latin1"));
    const { openText } = await import("@/lib/project-secrets");
    const copy = await openText(id, fs.readFileSync(path.join(streamDir(), `${id}.credentials`), "utf-8"));
    expect(copy).toContain(STORED);
    return [...texts, copy].join("\n");
  }

  describe.each([["off", false], ["on", true]] as const)("acceptance checks %s", (_how, checks) => {
    it.each([["with no restart", false], ["after a web server restart", true]] as const)("masks the old value and the new one, %s", async (_when, restarted) => {
      const id = await gaveUp({ checks });
      await save(REPLACED);
      if (restarted) await restartNow(id);
      if (!checks) leaveDeliverable(id);
      nextQuotes(STORED, REPLACED);
      const done = await resumedTo(id, "completed");
      expect(done.summary).toBe("Done; it held <secret:DEPLOY_TOKEN>, <secret:DEPLOY_TOKEN>.");
      await expectHidden(id, STORED, REPLACED);
      // Its checker quotes the old value from the work: masked in both records.
      if (checks) expect(done.acceptance?.results.find((r) => r.id === "c1")?.evidence).toContain("<secret:DEPLOY_TOKEN>");
      // It is over: no copy of it is kept.
      await vi.waitFor(() => expect(Object.keys(streamFiles())).toEqual([]), { timeout: 10_000, interval: 20 });
    });
  });

  it("masks the old value in the fix round of a run whose secret was replaced while its checker looked", async () => {
    await withSecrets(false);
    fs.writeFileSync(path.join(base, "checker-1.jsonl"), stream([init("sess-checker"), result(failedVerdict())]));
    fs.writeFileSync(path.join(base, "checker.jsonl"), stream([init("sess-checker"), result(verdict("ran it"))]));
    hold("checker", 1);
    const { id } = await lib.startRun({ task: "build", projectId: "site", source: "owner", acceptance: GIVEN });
    await leftOnDisk(id, (r) => (r.acceptance as { state?: string }).state === "checking" && turns("checker") === 1);
    nextQuotes(STORED, REPLACED);
    await save(REPLACED);
    fs.writeFileSync(path.join(base, "release-checker-1"), "");
    await leftOnDisk(id, (r) => (r.acceptance as { state?: string }).state === "passed");
    expect((await settled(id)).summary).toBe("Done; it held <secret:DEPLOY_TOKEN>, <secret:DEPLOY_TOKEN>.");
    await expectHidden(id, STORED, REPLACED);
  });

  it("keeps a one-run secret out of every file once the run gave up, and hides it when the same server resumes the run", async () => {
    fs.writeFileSync(path.join(base, "builder-1.jsonl"), stream([init("sess-builder"), said(`token.txt holds ${ONE_RUN}`), result("Done.")]));
    const id = await gaveUp({ oneRun: true });
    await vi.waitFor(() => expect(fs.readFileSync(secretsFile(), "utf-8")).not.toContain("ONE_RUN_TOKEN"), { timeout: 10_000, interval: 20 });
    expect(await allOnDisk(id)).not.toContain(ONE_RUN);
    leaveDeliverable(id);
    nextQuotes(ONE_RUN);
    expect((await resumedTo(id, "completed")).summary).toBe("Done; it held <secret:ONE_RUN_TOKEN>.");
    await expectHidden(id, ONE_RUN);
  });

  it("refuses the resume of a run that held a one-run secret after a restart, and after a second one: it stays given up", async () => {
    const id = await gaveUp({ oneRun: true });
    for (let n = 0; n < 2; n++) {
      await restartNow(id);
      await expectRefused(id, "ONE_RUN_TOKEN", ONE_RUN);
    }
    expect(await allOnDisk(id)).not.toContain(ONE_RUN);
  });

  it("refuses it too when another value was saved under the one-run secret's name and handed to a turn in between", async () => {
    const id = await gaveUp({ oneRun: true });
    await save(REPLACED, "ONE_RUN_TOKEN");
    nextQuotes(ONE_RUN);
    await resumedTo(id, "gave_up");
    await expectHidden(id, ONE_RUN);
    await restartNow(id);
    await expectRefused(id, "ONE_RUN_TOKEN", ONE_RUN);
  });

  it("lets go at the next boot of a one-run copy whose run gave up just before the last server died", async () => {
    const id = await gaveUp();
    await withSecrets(true);
    const rows = (JSON.parse(fs.readFileSync(secretsFile(), "utf-8")) as Array<Record<string, unknown>>).map((r) => (r.name === "ONE_RUN_TOKEN" ? { ...r, usedBy: id } : r));
    expect(rows.map((r) => r.usedBy)).toContain(id);
    await restartNow(id, {}, JSON.stringify(rows));
    expect(fs.readFileSync(secretsFile(), "utf-8")).not.toContain("ONE_RUN_TOKEN");
    expect(fs.readFileSync(secretsFile(), "utf-8")).toContain("DEPLOY_TOKEN");
  });

  it.each([["could not be written", { credentialsCopy: null }], ["is of an earlier version", { credentialsCopy: undefined }]])("with a copy that %s, refuses the resume after a restart when the secret was replaced, and resumes masked when it was not", async (_how, as) => {
    const id = await gaveUp();
    const store = fs.readFileSync(secretsFile(), "utf-8");
    await save(REPLACED);
    await restartNow(id, as);
    await expectRefused(id, "DEPLOY_TOKEN", STORED);
    await restartNow(id, as, store);
    leaveDeliverable(id);
    nextQuotes(STORED);
    expect((await resumedTo(id, "completed")).summary).toBe("Done; it held <secret:DEPLOY_TOKEN>.");
    await expectHidden(id, STORED);
  });

  it("goes on hiding both values when it gives up again, over a pause and over a restart", async () => {
    const id = await gaveUp();
    await save(REPLACED);
    hold("builder", 2);
    const gate = fs.readFileSync(path.join(base, "builder-2.sh"), "utf-8");
    fs.writeFileSync(path.join(base, "builder-2.sh"), `printf '%s\\n' '${JSON.stringify(init("sess-builder"))}'\n${gate}`);
    fs.writeFileSync(path.join(base, "builder-2.jsonl"), "");
    await lib.resumeRun(id);
    await leftOnDisk(id, (r) => r.status === "running" && turns("builder") === 2);
    lib.pauseRun(id);
    fs.writeFileSync(path.join(base, "release-builder-2"), "");
    await vi.waitFor(() => expect(lib.getRun(id)?.status).toBe("paused"), { timeout: 20_000, interval: 20 });
    expect(await lib.waitForRunSettled(id, 20_000)).toBe(true);
    // The same server resumes the paused run as before, and it gives up again.
    nextQuotes(STORED, REPLACED);
    expect((await resumedTo(id, "gave_up")).summary).toBe("Done; it held <secret:DEPLOY_TOKEN>, <secret:DEPLOY_TOKEN>.");
    await restartNow(id);
    leaveDeliverable(id);
    nextQuotes(STORED, REPLACED);
    expect((await resumedTo(id, "completed")).summary).toBe("Done; it held <secret:DEPLOY_TOKEN>, <secret:DEPLOY_TOKEN>.");
    await expectHidden(id, STORED, REPLACED);
  });

  it("does not read on what the resumed run prints when the web server restarts under it", async () => {
    const id = await gaveUp();
    await save(REPLACED);
    hold("builder", 2);
    await lib.resumeRun(id);
    const left = { ...(await leftOnDisk(id, (r) => r.status === "running" && turns("builder") === 2)), files: streamFiles() };
    fs.writeFileSync(path.join(base, "release-builder-2"), "");
    await restart(left, id);
    await printsThenEnds(id, [init("sess-builder"), said(`token.txt holds ${STORED}`), result(`Done; it held ${STORED}.`)]);
    expect((await settled(id)).outputUnread).toBe(true);
    await expectHidden(id, STORED);
  });

  it("resumes a run that gave up and held no secret after a restart as before", async () => {
    fs.writeFileSync(secretsFile(), "[]");
    writeConfig({ coding_agent_inject_secrets: true, coding_agent_acceptance_checks: false });
    const { id } = await lib.startRun({ task: "build", projectId: "site", source: "owner", ...GONE_UP });
    await leftOnDisk(id, (r) => r.status === "gave_up");
    await settled(id);
    await restartNow(id);
    leaveDeliverable(id);
    expect(await resumedTo(id, "completed")).toMatchObject({ summary: "Done.", secretNames: [] });
  });
});
