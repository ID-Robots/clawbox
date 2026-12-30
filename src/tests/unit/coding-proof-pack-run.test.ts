/**
 * The proof pack, the side-effecting half (src/lib/coding-proof-pack-run.ts):
 * the per-project store beside the finish steps', the diff read from git, the
 * project's proof command — bounded in time, in output and in the files it
 * may attach, and never fatal — the builder that ties them together, and the
 * atomic writer.
 *
 * The sandbox is a stand-in that runs the command directly (`env`), the way
 * coding-finish-steps-run's tests substitute it: what is under test is what
 * the box makes of the command, not setpriv.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { execFileSync } from "child_process";
import fs from "fs";
import os from "os";
import path from "path";

vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });

const config = vi.hoisted(() => new Map<string, unknown>());
vi.mock("@/lib/config-store", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/config-store")>()),
  get: vi.fn(async (key: string) => config.get(key)),
  getKnown: vi.fn(async (key: string) => ({ value: config.get(key), known: true })),
  set: vi.fn(async (key: string, value: unknown) => { config.set(key, JSON.parse(JSON.stringify(value))); }),
}));
// The real child runner, watched: which argv each git look got.
vi.mock("@/lib/child-run", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/child-run")>();
  return { ...actual, runChild: vi.fn(actual.runChild) };
});
// The writer's temporary-name suffix, watched: a test that needs to know the name says so.
vi.mock("crypto", async (importOriginal) => {
  const actual = await importOriginal<typeof import("crypto")>();
  return { ...actual, randomBytes: vi.fn(actual.randomBytes) };
});
// Each test's evidence folders, and the box's own copies of the packs, in a temporary root of its own.
const evidence = vi.hoisted(() => ({ root: "", packs: "" }));
vi.mock("@/lib/coding-agent-artifacts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/coding-agent-artifacts")>()),
  artifactsDir: (runId: string) => `${evidence.root}/${runId}`,
  proofPacksDir: () => evidence.packs,
}));

import { randomBytes } from "crypto";
import { runChild } from "@/lib/child-run";
import { get as configGet, getKnown as configGetKnown, set as configSet } from "@/lib/config-store";
import type { DeliverableSandbox } from "@/lib/coding-deliverable-check";
import { MAX_PROOF_COMMITS, PROOF_PACK_FILE, PROOF_PACK_MD_FILE, PROOF_OUTPUT_CHARS, type ProofPack } from "@/lib/coding-proof-pack";
import {
  collectProofPack,
  deleteProjectProofPack,
  NO_PROOF_PACK_REASON,
  PROJECT_PROOF_PACK_KEY,
  proofDiff,
  PROOF_SCREENS_DEADLINE_MS,
  proofPackView,
  publicProofSections,
  readProjectProofPack,
  readProofPack,
  runProofCommand,
  setProjectProofPack,
  writeProofPack,
  type ProofPackRun,
  type ProofProject,
} from "@/lib/coding-proof-pack-run";

const RUN = "run-proof001";
/** The folder project most tests are about; no code project has its name. */
const SITE: ProofProject = { kind: "folder", name: "site", shared: false };
const DEFAULTS = { publish: "summary", screens: true, command: null, timeoutSec: 300 };
let base: string;

/** Runs the command as it is: the sandbox is not what is under test. */
const SANDBOX: DeliverableSandbox = { bin: "/usr/bin/env", args: [], env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: os.tmpdir() } };
const sandbox = async () => SANDBOX;
const keep = (text: string) => text;

const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-C", cwd, ...args], {
  encoding: "utf8",
  env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.com" },
}).trim();

beforeEach(() => {
  config.clear();
  base = fs.mkdtempSync(path.join(os.tmpdir(), "proof-pack-"));
  evidence.root = path.join(base, "evidence");
  evidence.packs = path.join(base, "packs");
  fs.mkdirSync(evidence.root, { recursive: true });
});

afterEach(() => {
  fs.rmSync(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
});

describe("the store", () => {
  it("answers the defaults for a project nobody touched, and for no project", async () => {
    expect(await readProjectProofPack(SITE)).toEqual(DEFAULTS);
    expect(await readProjectProofPack(null)).toEqual(DEFAULTS);
  });

  it("keeps only what differs from the defaults, keyed by project, and drops the row put back", async () => {
    const other: ProofProject = { kind: "codeProject", name: "other", shared: false };
    await setProjectProofPack(SITE, { command: "make proof", publish: "detailed" });
    await setProjectProofPack(other, { screens: false });
    expect(config.get(PROJECT_PROOF_PACK_KEY)).toEqual({ "folder:site": { command: "make proof", publish: "detailed" }, "code:other": { screens: false } });
    expect(await readProjectProofPack(SITE)).toEqual({ publish: "detailed", screens: true, command: "make proof", timeoutSec: 300 });
    await setProjectProofPack(SITE, { command: null, publish: "summary" });
    expect(config.get(PROJECT_PROOF_PACK_KEY)).toEqual({ "code:other": { screens: false } });
    await deleteProjectProofPack(other);
    expect(config.get(PROJECT_PROOF_PACK_KEY)).toEqual({});
  });

  it("keeps a code project's settings and a folder project's of the same name apart (CodeRabbit 5008677408)", async () => {
    const code: ProofProject = { kind: "codeProject", name: "site", shared: true };
    const folder: ProofProject = { kind: "folder", name: "site", shared: true };
    await setProjectProofPack(code, { command: "make proof", publish: "detailed" });
    expect(await readProjectProofPack(folder)).toEqual(DEFAULTS);
    await setProjectProofPack(folder, { screens: false, publish: "none" });
    expect(await readProjectProofPack(code)).toEqual({ publish: "detailed", screens: true, command: "make proof", timeoutSec: 300 });
    expect(await readProjectProofPack(folder)).toEqual({ publish: "none", screens: false, command: null, timeoutSec: 300 });
  });

  it("reads a row from before the kind was kept as its project's while no project of the other kind has the name, and as nobody's once one does", async () => {
    config.set(PROJECT_PROOF_PACK_KEY, { site: { command: "make proof" } });
    const alone: ProofProject = { kind: "codeProject", name: "site", shared: false };
    expect((await readProjectProofPack(alone)).command).toBe("make proof");
    expect((await readProjectProofPack({ ...alone, shared: true })).command).toBeNull();
    expect((await readProjectProofPack({ kind: "folder", name: "site", shared: true })).command).toBeNull();
    // Written once, it is under the project's own key, and the bare one is gone.
    await setProjectProofPack(alone, { screens: false });
    expect(config.get(PROJECT_PROOF_PACK_KEY)).toEqual({ "code:site": { command: "make proof", screens: false } });
  });

  it.each([
    { what: "a change to one project", write: () => setProjectProofPack(SITE, { screens: false }) },
    { what: "a removed project's cleanup", write: () => deleteProjectProofPack(SITE) },
  ])("leaves every project's settings as they are when $what meets one failed read of the settings file (TASK-3883)", async ({ write }) => {
    // The real store over a real file: the read that fails is one read(2), and the next one works.
    const was = process.env.CLAWBOX_ROOT;
    const file = path.join(base, "box", "data", "config.json");
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const saved = JSON.stringify({ clawai_tier: "pro", [PROJECT_PROOF_PACK_KEY]: { "folder:site": { command: "echo mine" }, "folder:alpha": { publish: "none" }, "code:beta": { command: "echo beta", publish: "detailed" } } });
    fs.writeFileSync(file, saved);
    process.env.CLAWBOX_ROOT = path.join(base, "box");
    vi.resetModules();
    const real = await vi.importActual<typeof import("@/lib/config-store")>("@/lib/config-store");
    const mocks = [vi.mocked(configGet), vi.mocked(configGetKnown), vi.mocked(configSet)] as const;
    const before = mocks.map((m) => m.getMockImplementation()!);
    mocks[0].mockImplementation(real.get);
    mocks[1].mockImplementation(real.getKnown);
    mocks[2].mockImplementation(real.set);
    const readFile = fs.readFileSync;
    let failing = true;
    const read = vi.spyOn(fs, "readFileSync").mockImplementation(((...args: Parameters<typeof fs.readFileSync>) => {
      if (args[0] !== file || !failing) return readFile(...args);
      failing = false;
      throw Object.assign(new Error("EIO: i/o error, read"), { code: "EIO" });
    }) as typeof fs.readFileSync);
    try {
      await expect(write()).rejects.toThrow("could not be read");
      expect(failing).toBe(false);
      expect(readFile(file, "utf-8")).toBe(saved);
      // The same write once the file reads again changes that one project's row alone.
      await write();
      const rows = JSON.parse(readFile(file, "utf-8") as string)[PROJECT_PROOF_PACK_KEY];
      expect(rows).toMatchObject({ "folder:alpha": { publish: "none" }, "code:beta": { command: "echo beta", publish: "detailed" } });
      expect(rows["folder:site"]).not.toEqual({ command: "echo mine" });
    } finally {
      read.mockRestore();
      mocks.forEach((m, i) => m.mockImplementation(before[i] as never));
      if (was === undefined) delete process.env.CLAWBOX_ROOT;
      else process.env.CLAWBOX_ROOT = was;
    }
  });

  it("never hands a refused command to a shell, however it got into the file", async () => {
    config.set(PROJECT_PROOF_PACK_KEY, { site: { command: "pkill -f next-server", timeoutSec: 99999 }, "../x": { command: "make" } });
    expect(await readProjectProofPack(SITE)).toEqual(DEFAULTS);
    await expect(setProjectProofPack({ ...SITE, name: "../x" }, { screens: false })).rejects.toThrow();
  });
});

describe("proofDiff", () => {
  let repo: string;
  let start: string;

  beforeEach(() => {
    repo = path.join(base, "repo");
    fs.mkdirSync(repo);
    fs.writeFileSync(path.join(repo, "README.md"), "one\ntwo\nthree\n");
    git(repo, "init", "--quiet", "-b", "main");
    git(repo, "add", "-A");
    git(repo, "commit", "--quiet", "-m", "first");
    start = git(repo, "rev-parse", "--short", "HEAD");
    fs.writeFileSync(path.join(repo, "README.md"), "one\nTWO\nthree\nfour\n");
    fs.mkdirSync(path.join(repo, "src"));
    fs.writeFileSync(path.join(repo, "src", "page.tsx"), "export const a = 1;\n");
    git(repo, "add", "-A");
    git(repo, "commit", "--quiet", "-m", "change the readme and add a page");
    fs.writeFileSync(path.join(repo, "logo.bin"), Buffer.from([0, 1, 2, 3, 0, 255]));
    git(repo, "add", "-A");
    git(repo, "commit", "--quiet", "-m", "add a picture");
  });

  it("names each changed file with its lines, and the commits newest first", async () => {
    const diff = await proofDiff({ base: start, directory: repo });
    expect("status" in diff).toBe(false);
    if ("status" in diff) return;
    expect(diff.files).toEqual(expect.arrayContaining([
      { path: "README.md", added: 2, removed: 1 },
      { path: "src/page.tsx", added: 1, removed: 0 },
      { path: "logo.bin", added: 0, removed: 0 },
    ]));
    expect(diff.files).toHaveLength(3);
    expect(diff.commits.map((c) => c.subject)).toEqual(["add a picture", "change the readme and add a page"]);
    expect(diff.commitCount).toBe(2);
  });

  it("reads the branch in the project once the run's folder is gone", async () => {
    git(repo, "branch", "work");
    const diff = await proofDiff({ base: start, directory: path.join(base, "gone"), worktree: { project: repo, branch: "work" } });
    expect("status" in diff ? diff : diff.files.length).toBe(3);
  });

  it("never runs a textconv driver the run's own git config names", async () => {
    const marker = path.join(base, "textconv-ran");
    const helper = path.join(base, "textconv.sh");
    fs.writeFileSync(helper, `#!/bin/sh\ntouch '${marker}'\ncat "$1"\n`, { mode: 0o755 });
    fs.writeFileSync(path.join(repo, ".gitattributes"), "*.md diff=evil\n");
    git(repo, "config", "diff.evil.textconv", helper);
    vi.mocked(runChild).mockClear();
    const diff = await proofDiff({ base: start, directory: repo });
    expect("status" in diff).toBe(false);
    expect(fs.existsSync(marker)).toBe(false);
    // Whatever this git does for numstat: the diff look asks for no textconv and no external diff.
    const look = vi.mocked(runChild).mock.calls.map((c) => c[1] as string[]).find((args) => args.includes("--numstat"));
    expect(look).toEqual(expect.arrayContaining(["--no-textconv", "--no-ext-diff"]));
  });

  it("reads the tip once: the file list, the commits and the count all describe that one commit", async () => {
    vi.mocked(runChild).mockClear();
    const diff = await proofDiff({ base: start, directory: repo });
    expect("status" in diff ? diff : diff.commitCount).toBe(2);
    const looks = vi.mocked(runChild).mock.calls.map((c) => c[1] as string[]);
    const tip = git(repo, "rev-parse", "HEAD");
    expect(looks[0]).toEqual(expect.arrayContaining(["rev-parse", "--verify", "HEAD^{commit}"]));
    for (const verb of ["diff", "log", "rev-list"]) {
      expect(looks.find((args) => args.includes(verb))).toContain(`${start}..${tip}`);
    }
  });

  it("does not give a capped commit list as the count when git could not count", async () => {
    for (let n = 0; n < MAX_PROOF_COMMITS; n += 1) git(repo, "commit", "--quiet", "--allow-empty", "-m", `empty ${n}`);
    const real = vi.mocked(runChild).getMockImplementation()!;
    vi.mocked(runChild).mockImplementation((bin, args, opts) => (args.includes("rev-list")
      ? Promise.resolve({ code: 128, stdout: "", stderr: "", signal: null, timedOut: false, startFailed: false, startError: null })
      : real(bin, args, opts)));
    try {
      const diff = await proofDiff({ base: start, directory: repo });
      if ("status" in diff) throw new Error(diff.reason);
      expect(diff.commits).toHaveLength(MAX_PROOF_COMMITS);
      expect(diff.reason).toBe(`git could not count the run's commits: at least ${MAX_PROOF_COMMITS}`);
      // A whole list is its own count.
      const few = await proofDiff({ base: git(repo, "rev-parse", "--short", "HEAD~2"), directory: repo });
      expect(few).toMatchObject({ commitCount: 2, reason: null });
    } finally {
      vi.mocked(runChild).mockImplementation(real);
    }
  });

  it("keeps the last listed commit when its subject is empty: a capped list is still at least 50", async () => {
    // 51 commits: the oldest, one with no message (the 50th listed), then 49 more.
    const from = git(repo, "rev-parse", "--short", "HEAD~1");
    git(repo, "commit", "--quiet", "--allow-empty", "--allow-empty-message", "-m", "");
    for (let n = 1; n < MAX_PROOF_COMMITS; n += 1) git(repo, "commit", "--quiet", "--allow-empty", "-m", `empty ${n}`);
    const real = vi.mocked(runChild).getMockImplementation()!;
    vi.mocked(runChild).mockImplementation((bin, args, opts) => (args.includes("rev-list")
      ? Promise.resolve({ code: 128, stdout: "", stderr: "", signal: null, timedOut: false, startFailed: false, startError: null })
      : real(bin, args, opts)));
    try {
      const diff = await proofDiff({ base: from, directory: repo });
      if ("status" in diff) throw new Error(diff.reason);
      expect(diff.commits).toHaveLength(MAX_PROOF_COMMITS);
      expect(diff.commits[MAX_PROOF_COMMITS - 1]).toEqual({ sha: git(repo, "rev-parse", "--short", `HEAD~${MAX_PROOF_COMMITS - 1}`), subject: "" });
      expect(diff.commitCount).toBe(MAX_PROOF_COMMITS);
      expect(diff.reason).toBe(`git could not count the run's commits: at least ${MAX_PROOF_COMMITS}`);
    } finally {
      vi.mocked(runChild).mockImplementation(real);
    }
  });

  it("is missing, with the reason, where there is nothing to compare", async () => {
    expect(await proofDiff({ base: null, directory: repo })).toEqual({ status: "missing", reason: expect.stringContaining("commit the run started from is not known") });
    expect(await proofDiff({ base: start, directory: repo, multiFolder: true })).toEqual({ status: "missing", reason: expect.stringContaining("multi-folder") });
    expect(await proofDiff({ base: start, directory: path.join(base, "gone") })).toEqual({ status: "missing", reason: "the run's folder and its branch are gone" });
    const plain = path.join(base, "plain");
    fs.mkdirSync(plain);
    expect(await proofDiff({ base: start, directory: plain })).toMatchObject({ status: "missing", reason: expect.stringContaining("git") });
  });
});

describe("runProofCommand", () => {
  let folder: string;
  beforeEach(() => {
    folder = path.join(base, "work");
    fs.mkdirSync(folder);
  });

  it("is bounded in time: a command past its time box is ended, and says so", async () => {
    const started = Date.now();
    const out = await runProofCommand(folder, "echo started; sleep 30", { runId: RUN, sandbox, timeoutSec: 1, scrub: keep });
    expect(Date.now() - started).toBeLessThan(15_000);
    expect(out).toMatchObject({ timedOut: true, reason: expect.stringContaining("did not finish within 1 s"), output: "started" });
  });

  it("is bounded in size: the output's tail, at most five regular files of at most 5 MB, no link", async () => {
    const cmd = [
      "head -c 20000 /dev/zero | tr '\\0' x; echo; echo LAST-LINE",
      'for i in 1 2 3 4 5 6 7; do echo "file $i" > "$CLAWBOX_PROOF_DIR/r$i.txt"; done',
      'head -c 6000000 /dev/zero > "$CLAWBOX_PROOF_DIR/big.bin"',
      'ln -s /etc/passwd "$CLAWBOX_PROOF_DIR/a-link"',
      'mkdir "$CLAWBOX_PROOF_DIR/sub"',
      "exit 3",
    ].join("; ");
    const out = await runProofCommand(folder, cmd, { runId: RUN, sandbox, timeoutSec: 30, scrub: keep });
    expect("status" in out).toBe(false);
    if ("status" in out) return;
    expect(out.exitCode).toBe(3);
    expect(out.output.length).toBeLessThanOrEqual(PROOF_OUTPUT_CHARS);
    expect(out.output.endsWith("LAST-LINE")).toBe(true);
    // Sorted by name: a-link (a link), big.bin (too large), r1…r5 kept, r6, r7, sub left out.
    expect(out.files).toEqual(["proof-file-r1.txt", "proof-file-r2.txt", "proof-file-r3.txt", "proof-file-r4.txt", "proof-file-r5.txt"]);
    expect(out.reason).toContain("it exited 3");
    expect(out.reason).toContain("5 of its files were not kept");
    const dir = path.join(evidence.root, RUN);
    expect(fs.readFileSync(path.join(dir, "proof-file-r1.txt"), "utf-8")).toBe("file 1\n");
    // Nothing else of it is left: the dot-folder went, and no link reached the top.
    expect(fs.readdirSync(dir).sort()).toEqual(out.files);
  });

  it("scrubs the run's secrets out of the output, and replaces the previous pack's files", async () => {
    const dir = path.join(evidence.root, RUN);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "proof-file-old.txt"), "old");
    const out = await runProofCommand(folder, "echo the value is s3cr3t-v4lue", { runId: RUN, sandbox, timeoutSec: 30, scrub: (t) => t.replaceAll("s3cr3t-v4lue", "[REDACTED]") });
    expect(out).toMatchObject({ exitCode: 0, output: "the value is [REDACTED]", reason: null, files: [] });
    expect(fs.existsSync(path.join(dir, "proof-file-old.txt"))).toBe(false);
  });

  it("is never fatal: no sandbox, or no folder, is a missing section with its reason", async () => {
    expect(await runProofCommand(folder, "true", { runId: RUN, sandbox: async () => null, timeoutSec: 30, scrub: keep })).toEqual({ status: "missing", reason: expect.stringContaining("no sandbox") });
    expect(await runProofCommand(path.join(base, "gone"), "true", { runId: RUN, sandbox, timeoutSec: 30, scrub: keep })).toEqual({ status: "missing", reason: "the run's folder is gone" });
  });
});

describe("collectProofPack, the writer and the reader", () => {
  let repo: string;
  let run: ProofPackRun;

  beforeEach(() => {
    repo = path.join(base, "site");
    fs.mkdirSync(repo);
    fs.writeFileSync(path.join(repo, "index.html"), "<p>hi</p>\n");
    git(repo, "init", "--quiet", "-b", "main");
    git(repo, "add", "-A");
    git(repo, "commit", "--quiet", "-m", "first");
    const start = git(repo, "rev-parse", "--short", "HEAD");
    fs.writeFileSync(path.join(repo, "index.html"), "<p>hello</p>\n");
    git(repo, "commit", "--quiet", "-am", "say hello");
    run = { id: RUN, directory: repo, headAtStart: start, worktree: null, pr: null, finishSteps: null, acceptance: null };
  });

  const heavy = (capture?: (req: { changedFiles: string[] }) => Promise<{ shots: { name: string; page: string; viewport: string }[]; reason: string | null }>) =>
    ({ sandbox, scrub: keep, previewScript: "scripts/clawbox-preview.mjs", captureScreens: capture ?? null });

  it("marks what the project did not set as not applicable, and a screenshot the box cannot take as missing", async () => {
    const pack = await collectProofPack(run, { complete: true, project: SITE, heavy: heavy() });
    expect(pack.diff).toMatchObject({ status: "present", totals: { files: 1, added: 1, removed: 1, commits: 1 } });
    expect(pack.finishSteps).toMatchObject({ status: "missing", reason: expect.any(String) });
    expect(pack.acceptance).toMatchObject({ status: "not_applicable", reason: expect.any(String) });
    expect(pack.custom).toMatchObject({ status: "not_applicable", reason: "the project set no proof command" });
    expect(pack.screens).toMatchObject({ status: "missing", reason: "this box does not take screenshots for proof packs" });
  });

  it("runs the project's command once and asks the screenshot taker for the changed pages", async () => {
    config.set(PROJECT_PROOF_PACK_KEY, { site: { command: "echo proved" } });
    const capture = vi.fn(async (req: { changedFiles: string[] }) => ({ shots: [{ name: "shot-1.png", page: `/${req.changedFiles[0]}`, viewport: "1280x800" }], reason: null }));
    const pack = await collectProofPack(run, { complete: true, project: SITE, heavy: heavy(capture) });
    expect(pack.custom).toMatchObject({ status: "present", command: "echo proved", exitCode: 0, output: "proved" });
    expect(capture).toHaveBeenCalledTimes(1);
    expect(capture.mock.calls[0][0]).toMatchObject({ runId: RUN, directory: repo, changedFiles: ["index.html"] });
    expect(pack.screens).toEqual({ status: "present", reason: null, shots: [{ name: "shot-1.png", page: "/index.html", viewport: "1280x800" }] });
  });

  it("keeps the shots already saved when the camera's cleanup outlasts the pack's wait", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      let called!: () => void;
      const reached = new Promise<void>((resolve) => { called = resolve; });
      const shot = { name: "proof-screen-1-desktop.png", page: "/", viewport: "desktop" };
      // The desktop picture saved, then a camera that never answers (its cleanup hangs).
      const capture = vi.fn((req: { changedFiles: string[]; onShot?: (s: typeof shot) => void }) => {
        req.onShot?.(shot);
        called();
        return new Promise<never>(() => undefined);
      });
      const packing = collectProofPack(run, { complete: true, project: SITE, heavy: heavy(capture) });
      await reached;
      await vi.advanceTimersByTimeAsync(PROOF_SCREENS_DEADLINE_MS + 15_000);
      expect((await packing).screens).toEqual({ status: "present", shots: [shot], reason: "the screenshots were not finished within 3 minutes" });
    } finally {
      vi.useRealTimers();
    }
  });

  it("takes neither when this write does not, and says why", async () => {
    config.set(PROJECT_PROOF_PACK_KEY, { site: { command: "echo proved" } });
    const pack = await collectProofPack(run, { complete: false, reason: "chain going", project: SITE, heavy: { status: "missing", reason: "not taken yet" } });
    expect(pack).toMatchObject({ complete: false, reason: "chain going" });
    expect(pack.custom).toMatchObject({ status: "missing", reason: "not taken yet" });
    expect(pack.screens).toMatchObject({ status: "missing", reason: "not taken yet" });
  });

  it("takes neither when a project's settings cannot be read, and says why: its default takes screenshots (CodeRabbit review 6451400010, 5011668359)", async () => {
    // The real store, over a config file that is no JSON: a read that failed, not a project with no row.
    const was = process.env.CLAWBOX_ROOT;
    const box = path.join(base, "box");
    fs.mkdirSync(path.join(box, "data"), { recursive: true });
    fs.writeFileSync(path.join(box, "data", "config.json"), '{"coding_agent_project_proof_pack": {"site": {"screens": fal');
    process.env.CLAWBOX_ROOT = box;
    vi.resetModules();
    const real = await vi.importActual<typeof import("@/lib/config-store")>("@/lib/config-store");
    const mockedGet = vi.mocked(configGet).getMockImplementation()!;
    const mockedGetKnown = vi.mocked(configGetKnown).getMockImplementation()!;
    vi.mocked(configGet).mockImplementation(real.get);
    vi.mocked(configGetKnown).mockImplementation(real.getKnown);
    try {
      const capture = vi.fn(async () => ({ shots: [], reason: null }));
      const pack = await collectProofPack(run, { complete: true, project: SITE, heavy: heavy(capture) });
      expect(capture).not.toHaveBeenCalled();
      expect(pack.screens).toMatchObject({ status: "missing", reason: "not taken: the project's proof pack settings could not be read" });
      expect(pack.custom).toMatchObject({ status: "missing", reason: "not taken: the project's proof pack settings could not be read" });
      // A store that reads, with no row for the project: the defaults.
      fs.writeFileSync(path.join(box, "data", "config.json"), "{}");
      expect(await readProjectProofPack(SITE)).toEqual(DEFAULTS);
    } finally {
      vi.mocked(configGet).mockImplementation(mockedGet);
      vi.mocked(configGetKnown).mockImplementation(mockedGetKnown);
      if (was === undefined) delete process.env.CLAWBOX_ROOT;
      else process.env.CLAWBOX_ROOT = was;
    }
  });

  it("respects the project's switch, and a change with no page in it", async () => {
    config.set(PROJECT_PROOF_PACK_KEY, { site: { screens: false } });
    expect((await collectProofPack(run, { complete: true, project: SITE, heavy: heavy() })).screens).toMatchObject({ status: "not_applicable", reason: expect.stringContaining("switched off") });
    config.clear();
    fs.writeFileSync(path.join(repo, "lib.py"), "x = 1\n");
    git(repo, "add", "-A");
    git(repo, "commit", "--quiet", "-m", "python");
    const libOnly = { ...run, headAtStart: git(repo, "rev-parse", "--short", "HEAD~1") };
    expect((await collectProofPack(libOnly, { complete: true, project: SITE, heavy: heavy() })).screens).toMatchObject({ status: "not_applicable", reason: "no file the run changed shows on a screen" });
  });

  it("writes both files over whatever the run left there, and reads the pack back", async () => {
    const dir = path.join(evidence.root, RUN);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, PROOF_PACK_FILE), "{\"the agent\": \"wrote this\"}");
    const pack = await collectProofPack(run, { complete: true, project: SITE, heavy: heavy() });
    expect(writeProofPack(pack)).toBe(true);
    expect(readProofPack(RUN)).toEqual(pack);
    expect(fs.readFileSync(path.join(dir, PROOF_PACK_MD_FILE), "utf-8")).toContain(`# Proof pack — ${RUN}`);
    // No temporary file is left beside them.
    expect(fs.readdirSync(dir).sort()).toEqual([PROOF_PACK_FILE, PROOF_PACK_MD_FILE]);
  });

  it("reads back, shows and publishes only the box's own copy: a pack in the evidence folder is an export the run can write (CodeRabbit 4990274480)", async () => {
    const dir = path.join(evidence.root, RUN);
    fs.mkdirSync(dir, { recursive: true });
    const pack = await collectProofPack(run, { complete: true, project: SITE, heavy: heavy() });
    const forged: ProofPack = { ...pack, diff: { ...pack.diff, totals: { ...pack.diff.totals, files: 99 } } };
    // A pack the run wrote itself, before the box wrote one: not the box's.
    fs.writeFileSync(path.join(dir, PROOF_PACK_FILE), JSON.stringify(forged));
    expect(readProofPack(RUN)).toBeNull();
    expect(proofPackView({ id: RUN, status: "completed" })).toEqual({ complete: false, reason: NO_PROOF_PACK_REASON });
    expect(await publicProofSections([RUN], SITE)).toEqual([]);
    // The box's write: its own copy beside the run records, and the export.
    expect(writeProofPack(pack)).toBe(true);
    expect(fs.readdirSync(evidence.packs)).toEqual([`${RUN}.json`]);
    expect(JSON.parse(fs.readFileSync(path.join(dir, PROOF_PACK_FILE), "utf-8"))).toEqual(pack);
    // The run overwrites the export after the box: what is read and published is still the box's.
    fs.writeFileSync(path.join(dir, PROOF_PACK_FILE), JSON.stringify(forged));
    expect(readProofPack(RUN)).toEqual(pack);
    const [summary] = await publicProofSections([RUN], SITE);
    expect(summary).toContain("- Diff: 1 file changed, +1 −1, 1 commit");
    expect(summary).not.toContain("99 files");
  });

  it("never writes through a link at its own temporary name: the exclusive create fails, the target and the link stay (CodeRabbit 4990274496)", async () => {
    const dir = path.join(evidence.root, RUN);
    fs.mkdirSync(dir, { recursive: true });
    const victim = path.join(base, "config.json");
    fs.writeFileSync(victim, "{\"the owner's\": true}");
    const pack = await collectProofPack(run, { complete: true, project: SITE, heavy: heavy() });
    // The writer's temporary names known in advance, and a link planted at each in the evidence folder.
    const suffix = Buffer.alloc(8, 0xab);
    vi.mocked(randomBytes).mockReturnValue(suffix as never);
    const links = [PROOF_PACK_MD_FILE, PROOF_PACK_FILE].map((name) => path.join(dir, `.${name}.${process.pid}-${suffix.toString("hex")}.tmp`));
    for (const link of links) fs.symlinkSync(victim, link);
    try {
      expect(writeProofPack(pack)).toBe(false);
    } finally {
      vi.mocked(randomBytes).mockReset();
    }
    expect(fs.readFileSync(victim, "utf-8")).toBe("{\"the owner's\": true}");
    for (const link of links) expect(fs.readlinkSync(link)).toBe(victim);
    expect(fs.existsSync(path.join(dir, PROOF_PACK_MD_FILE))).toBe(false);
  });

  it("leaves no temporary file behind when a write fails after its file was created (disk full)", async () => {
    const pack = await collectProofPack(run, { complete: true, project: SITE, heavy: heavy() });
    const real = fs.writeFileSync;
    const full = vi.spyOn(fs, "writeFileSync").mockImplementation(((file: unknown, ...rest: unknown[]) => {
      if (typeof file === "number") throw Object.assign(new Error("ENOSPC: no space left on device"), { code: "ENOSPC" });
      return (real as (...a: unknown[]) => void)(file, ...rest);
    }) as typeof fs.writeFileSync);
    try {
      expect(writeProofPack(pack)).toBe(false);
    } finally {
      full.mockRestore();
    }
    expect(fs.readdirSync(path.join(evidence.root, RUN)).filter((n) => n.endsWith(".tmp"))).toEqual([]);
    expect(fs.readdirSync(evidence.packs).filter((n) => n.endsWith(".tmp"))).toEqual([]);
  });

  it("answers the route: null while live, the pack once settled, and a reason where there is none", async () => {
    expect(proofPackView({ id: RUN, status: "running" })).toBeNull();
    expect(proofPackView({ id: RUN, status: "finishing" })).toBeNull();
    expect(proofPackView({ id: RUN, status: "completed" })).toEqual({ complete: false, reason: NO_PROOF_PACK_REASON });
    writeProofPack(await collectProofPack(run, { complete: true, project: SITE, heavy: heavy() }));
    expect((proofPackView({ id: RUN, status: "completed" }) as ProofPack).runId).toBe(RUN);
  });

  it("gives a pull request the public part as the project publishes it", async () => {
    writeProofPack(await collectProofPack(run, { complete: true, project: SITE, heavy: heavy() }));
    const [summary] = await publicProofSections([RUN, "run-nopack00"], SITE);
    expect(summary).toContain(`\`${RUN}\``);
    expect(summary).toContain("- Diff: 1 file changed, +1 −1, 1 commit");
    expect(summary).not.toContain("index.html");
    config.set(PROJECT_PROOF_PACK_KEY, { site: { publish: "none" } });
    expect(await publicProofSections([RUN], SITE)).toEqual([]);
  });
});
