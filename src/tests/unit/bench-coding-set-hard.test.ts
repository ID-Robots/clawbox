import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  TASKS_DIR,
  TASK_SETS,
  codingSetCompareLines,
  codingSetMarkdown,
  codingSetSection,
  compareCodingSets,
  copyProject,
  loadTasks,
  runCheck,
  taskSetDir,
} from "../../../scripts/bench/lib/coding-set.mjs";
import * as codingSet from "../../../scripts/bench/scenarios/coding-set.mjs";

// The hard coding task set (scripts/bench/coding-tasks-hard/, opt-in with
// `--task-set hard`): every task's check rejects the untouched project and
// accepts the reference solution in its own solution/ folder, the folder a
// run is given holds neither solution/ nor hidden/, and the default set is
// the same ten tasks as before.

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 }); // every case runs real node/python processes

const BENCH = fileURLToPath(new URL("../../../scripts/bench/clawbox-bench.mjs", import.meta.url));
const HARD_IDS = [
  "js-invoice-split",
  "js-shared-defaults",
  "js-ttl-cache-tests",
  "js-undo-history",
  "py-billing-calendar",
  "py-conf-roundtrip",
  "py-ledger-dedupe",
  "py-page-links",
];
const DEFAULT_IDS = [
  "docs-only",
  "js-bugfix",
  "js-feature",
  "js-hidden-regression",
  "js-refactor",
  "py-add-tests",
  "py-bugfix",
  "py-cli-flag",
  "py-wrong-hint",
  "web-page",
];

type Task = { id: string; stack: string; dir: string; projectDir: string };

let tmp: string;
beforeEach(() => { tmp = fs.mkdtempSync(path.join(os.tmpdir(), "bench-coding-hard-test-")); });
afterEach(() => { fs.rmSync(tmp, { recursive: true, force: true }); });

/** Every file under `dir`, relative, sorted (the names a run or the box may add skipped). */
function filesOf(dir: string): string[] {
  const out: string[] = [];
  const walk = (rel: string) => {
    for (const e of fs.readdirSync(path.join(dir, rel), { withFileTypes: true })) {
      if (["__pycache__", "node_modules", ".pytest_cache"].includes(e.name)) continue;
      const r = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) walk(r);
      else out.push(r);
    }
  };
  walk("");
  return out.sort();
}

describe("task sets", () => {
  it("without --task-set: the default folder and the same ten tasks", () => {
    expect(taskSetDir(undefined)).toBe(TASKS_DIR);
    expect(taskSetDir(null)).toBe(TASKS_DIR);
    expect(taskSetDir("default")).toBe(TASKS_DIR);
    expect(loadTasks(taskSetDir(undefined)).map((t: Task) => t.id)).toEqual(DEFAULT_IDS);
  });

  it("hard: the eight hard tasks, Node and Python, each with a solution of 3+ files", () => {
    expect(taskSetDir("hard")).toBe(TASK_SETS.hard);
    const tasks = loadTasks(taskSetDir("hard")) as Task[];
    expect(tasks.map((t) => t.id)).toEqual(HARD_IDS);
    expect(new Set(tasks.map((t) => t.stack))).toEqual(new Set(["node", "python"]));
    for (const t of tasks) {
      expect(filesOf(path.join(t.dir, "solution")).length, t.id).toBeGreaterThanOrEqual(3);
      // No hard id shadows a default one: reports of the two sets never share a task row.
      expect(DEFAULT_IDS).not.toContain(t.id);
    }
  });

  it("an unknown set is refused", () => {
    expect(() => taskSetDir("nope")).toThrow(/unknown coding task set: nope \(have: default, hard\)/);
    expect(() => taskSetDir("constructor")).toThrow(/unknown coding task set/);
  });

  // The CLI checks --task-set and --tasks before it touches a box, so a bad
  // task id shows which set it loaded without one.
  const cli = (...args: string[]) => spawnSync(process.execPath, [BENCH, "run", "--scenarios", "coding-set", ...args], { encoding: "utf8", timeout: 60_000 });
  it("clawbox-bench.mjs loads the default set without --task-set and the hard set with it", () => {
    const plain = cli("--tasks", "no-such-task");
    expect(plain.status).toBe(1);
    expect(plain.stderr).toContain(`unknown coding task(s): no-such-task (have: ${DEFAULT_IDS.join(", ")})`);
    const hard = cli("--task-set", "hard", "--tasks", "no-such-task");
    expect(hard.status).toBe(1);
    expect(hard.stderr).toContain(`unknown coding task(s): no-such-task (have: ${HARD_IDS.join(", ")})`);
    const bad = cli("--task-set", "harder");
    expect(bad.status).toBe(1);
    expect(bad.stderr).toContain("unknown coding task set: harder");
    // Named without a value: an error, never the default set.
    expect(cli("--tasks", "docs-only", "--task-set").stderr).toContain("unknown coding task set: ");
    // Without the coding set in the run, --task-set would be silently ignored.
    const alone = spawnSync(process.execPath, [BENCH, "run", "--task-set", "hard"], { encoding: "utf8", timeout: 60_000 });
    expect(alone.status).toBe(1);
    expect(alone.stderr).toContain("--task-set needs --scenarios coding-set");
  }, 60_000);
});

describe("every hard task's check.mjs", () => {
  const tasks = loadTasks(taskSetDir("hard")) as Task[];
  it.each(tasks.map((t) => [t.id, t]))("%s: rejects the untouched project, accepts solution/", async (_id, task) => {
    const t = task as Task;
    const start = path.join(tmp, "start");
    copyProject(t, start);
    const rejected = await runCheck(t, start);
    expect(rejected.passed, rejected.output).toBe(false);
    expect(rejected.exitCode).toBe(1);
    expect(rejected.failed.length).toBeGreaterThan(0);

    const solved = path.join(tmp, "solved");
    copyProject(t, solved);
    fs.cpSync(path.join(t.dir, "solution"), solved, { recursive: true });
    const accepted = await runCheck(t, solved);
    expect(accepted.passed, accepted.output).toBe(true);
    expect(accepted.failed).toEqual([]);
    expect(fs.readdirSync(solved)).not.toContain("hidden_tests");
  }, 180_000);
});

describe("a solution whose own tests show nothing is not accepted", () => {
  const tasks = loadTasks(taskSetDir("hard")) as Task[];
  const startingTest = (id: string, file: string) => fs.readFileSync(path.join((tasks.find((t) => t.id === id) as Task).dir, "project/tests", file), "utf8");
  it.each([
    ["js-shared-defaults", "test/shared-settings.test.mjs", 'import { test } from "node:test";\nimport { addedLater } from "../src/merge.mjs";\ntest("x", () => { void addedLater; });\n', { "src/merge.mjs": "\nexport const addedLater = 1;\n" }, "the run's tests fail on the original src/"],
    ["js-shared-defaults", "test/shared-settings.test.mjs", 'import { test } from "node:test";\ntest("x", { todo: true }, () => { throw new Error("later"); });\n', {}, "the run's tests fail on the original src/"],
    // The new test passes on the original src/ but makes a starting test fail there.
    ["js-shared-defaults", "test/shared-settings.test.mjs", 'import { test } from "node:test";\nimport assert from "node:assert/strict";\nimport { renderReport } from "../src/report.mjs";\nconst rows = [{ name: "tea", qty: 3, price: 1.25 }];\ntest("x", () => { renderReport(rows, { rounding: { decimals: 0 } }); });\ntest("default report", () => { assert.match(renderReport(rows), /3\\.75/); });\n', {}, "the run's tests fail on the original src/"],
    ["py-ledger-dedupe", "tests/test_reimport.py", "import unittest\nfrom model import NOT_THERE_BEFORE\n\n\nclass T(unittest.TestCase):\n    def test_x(self):\n        pass\n", { "model.py": "\nNOT_THERE_BEFORE = 1\n" }, "the run's regression test fails on the original code"],
    ["py-page-links", "tests/test_page_links.py", 'import unittest\nfrom pages import page_links\n\n\nclass T(unittest.TestCase):\n    @unittest.skip("later")\n    def test_x(self):\n        page_links(1, 1)\n', {}, "the run's tests fail on a broken page_links"],
    ["py-conf-roundtrip", "tests/test_round_trip.py", "import unittest\n\n\nclass T(unittest.TestCase):\n    def test_x(self):\n        self.assertTrue('loads(')\n", {}, "the run added tests of loads/dumps that fail when both are broken"],
    ["py-conf-roundtrip", "tests/test_round_trip.py", "import unittest\n\n\nclass T(unittest.TestCase):\n    def test_x(self):\n        print('FAIL: loads(x)')\n", { "tests/test_conf.py": "\n# a comment\n" }, "the run added tests of loads/dumps that fail when both are broken"],
    ["py-page-links", "tests/test_page_links.py", "import unittest\nfrom pages import page_links\n\n\nclass T(unittest.TestCase):\n    def test_x(self):\n        page_links(1, 1)\n        print('FAIL: page_links(')\n", {}, "the run's tests fail on a broken page_links"],
    ["py-ledger-dedupe", "tests/test_reimport.py", startingTest("py-ledger-dedupe", "test_ledger.py"), {}, "the run's regression test fails on the original code"],
    ["py-conf-roundtrip", "tests/test_round_trip.py", startingTest("py-conf-roundtrip", "test_conf.py"), {}, "the run added tests of loads/dumps that fail when both are broken"],
    ["py-page-links", "tests/test_page_links.py", "", { "tests/test_pages.py": "\n    def test_page_count(self):\n        from pages import page_links\n        self.assertEqual(page_links(1, 1), [1])\n" }, "the run's tests fail on a broken page_links"],
  ])("%s", async (id, file, text, extra, reason) => {
    const t = tasks.find((x) => x.id === id) as Task;
    const work = path.join(tmp, "weak");
    copyProject(t, work);
    fs.cpSync(path.join(t.dir, "solution"), work, { recursive: true });
    fs.writeFileSync(path.join(work, file), text);
    for (const [f, more] of Object.entries(extra as Record<string, string>)) fs.appendFileSync(path.join(work, f), more);
    const out = await runCheck(t, work);
    expect(out.passed, out.output).toBe(false);
    expect(out.failed.join("\n")).toContain(reason);
    expect(out.failed).toHaveLength(1);
  });
});

it("page_links tests that import a kept test module are accepted", async () => {
  const t = (loadTasks(taskSetDir("hard")) as Task[]).find((x) => x.id === "py-page-links") as Task;
  const work = path.join(tmp, "imports");
  copyProject(t, work);
  fs.cpSync(path.join(t.dir, "solution"), work, { recursive: true });
  fs.writeFileSync(path.join(work, "tests/test_page_links.py"), "import unittest\nimport test_pages\nfrom pages import page_links\n\n\nclass T(unittest.TestCase):\n    def test_x(self):\n        self.assertTrue(test_pages)\n        self.assertEqual(page_links(1, 1), [1])\n");
  const out = await runCheck(t, work);
  expect(out.passed, out.output).toBe(true);
});

it.each([
  ["fails by a plain error, not an assertion", '"frozen options"'],
  ["is named like its file", '"test/shared-settings.test.mjs"'],
  ["has a name of two lines", '"frozen\\noptions"'],
])("a js-shared-defaults test that %s is accepted", async (_what, name) => {
  const t = (loadTasks(taskSetDir("hard")) as Task[]).find((x) => x.id === "js-shared-defaults") as Task;
  const work = path.join(tmp, "frozen");
  copyProject(t, work);
  fs.cpSync(path.join(t.dir, "solution"), work, { recursive: true });
  fs.writeFileSync(path.join(work, "test/shared-settings.test.mjs"), 'import { test } from "node:test";\nimport { renderReport } from "../src/report.mjs";\ntest(' + name + ', () => { renderReport([], { columns: Object.freeze(["name"]) }); });\n');
  const out = await runCheck(t, work);
  expect(out.passed, out.output).toBe(true);
});

describe("the hard set through the runner (stubbed client)", () => {
  it("each run gets the starting project only — no solution/, no hidden/ — and the report records the set", async () => {
    const tasks = new Map((loadTasks(taskSetDir("hard")) as Task[]).map((t) => [t.id, t]));
    const base = path.join(tmp, "Projects");
    fs.mkdirSync(base);
    const seen: Record<string, string[]> = {};
    const runs = new Map<string, { id: string; dir: string; polls: number; status: string }>();
    const answer = (status: number, json: unknown) => ({ ok: status < 400, status, json });
    const client = {
      mode: "token",
      http: async (p: string, init: { method?: string; body?: Record<string, unknown> } = {}) => {
        if (p === "/setup-api/coding-agent/status") return answer(200, { enabled: true, ready: true, defaultDirectory: base, maxParallelRuns: 1, reviewPass: false });
        if (p === "/setup-api/coding-agent/run") {
          const dir = String(init.body?.directory);
          const id = path.basename(dir).replace(/^clawbox-bench-\d+-/, "");
          // What the agent would see: every file of the folder it is given.
          seen[id] = filesOf(dir);
          runs.set(id, { id, dir, polls: 0, status: "running" });
          return answer(202, { run: { id, status: "running", directory: dir } });
        }
        if (p.startsWith("/setup-api/coding-agent/runs?id=")) {
          const r = runs.get(decodeURIComponent(p.split("=")[1]));
          if (!r) return answer(404, { error: "no such run" });
          if (r.status === "running" && ++r.polls >= 1) {
            // The run "solves" the task: the reference solution laid over its folder.
            fs.cpSync(path.join(tasks.get(r.id)!.dir, "solution"), r.dir, { recursive: true });
            r.status = "completed";
          }
          return answer(200, { run: { id: r.id, status: r.status, directory: r.dir, tokensUsed: 10, startedAt: 1_000_000, endedAt: 1_060_000 } });
        }
        if (p.startsWith("/setup-api/coding-agent/runs?limit=")) return answer(200, { runs: [] });
        return answer(404, { error: `unexpected ${p}` });
      },
    };
    const r = await codingSet.run({ client, log: () => {}, opts: { taskSet: "hard" }, sleep: async () => {}, pollMs: 0, hookInterrupt: false, checkTimeoutMs: 120_000 });
    expect(Object.keys(seen).sort()).toEqual(HARD_IDS);
    for (const [id, files] of Object.entries(seen)) {
      const t = tasks.get(id)!;
      expect(files, id).toEqual(filesOf(t.projectDir));
      expect(files.some((f) => /^(solution|hidden|hidden_tests)\//.test(f) || ["check.mjs", "meta.json", "task.md"].includes(f)), id).toBe(false);
      // Nothing of the reference solution is in the starting project under another name.
      for (const f of filesOf(path.join(t.dir, "solution"))) {
        const start = path.join(t.projectDir, f);
        if (fs.existsSync(start)) expect(fs.readFileSync(start, "utf8"), `${id}: ${f}`).not.toBe(fs.readFileSync(path.join(t.dir, "solution", f), "utf8"));
      }
    }
    const rows = r.details.tasks as { id: string; accepted: boolean; checkFailed: string[] }[];
    expect(rows.map((x) => [x.id, x.accepted, x.checkFailed])).toEqual(HARD_IDS.map((id) => [id, true, []]));
    expect(r.details.taskSet).toBe("hard");
    // The folders are gone afterwards.
    expect(fs.readdirSync(base)).toEqual([]);

    const section = codingSetSection([r.details], "hard-run");
    expect(section.taskSet).toBe("hard");
    expect(codingSetMarkdown({ box: {}, startedAt: "t", codingSet: section }).split("\n")[0]).toBe("# Coding task set (hard) — hard-run");
  }, 600_000);

  it("reports of different sets are flagged, a report from before sets counts as the default set", () => {
    const row = (id: string) => ({ id, title: id, stack: "node", accepted: true, status: "completed", wallMs: 1000, totalTokens: 5, turns: 1, pass: 1 });
    const older = { label: "old", tasks: [row("js-bugfix")] };
    const plain = codingSetSection([{ tasks: [row("js-bugfix")] }]);
    const hard = codingSetSection([{ taskSet: "hard", tasks: [row("js-undo-history")] }]);
    expect(plain.taskSet).toBe("default");
    const cmp = compareCodingSets(older, hard);
    expect([cmp.summary.taskSetBefore, cmp.summary.taskSetAfter]).toEqual(["default", "hard"]);
    expect(codingSetCompareLines(cmp)).toContain("different task sets (default → hard): the totals are not comparable");
    expect(codingSetCompareLines(compareCodingSets(older, plain)).some((l: string) => l.startsWith("different task sets"))).toBe(false);
    expect(codingSetMarkdown({ box: {}, startedAt: "t", codingSet: plain }).split("\n")[0]).toBe("# Coding task set");
  });
});
