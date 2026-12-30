import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  TASKS_DIR,
  byTask,
  codingSetCompareLines,
  codingSetMarkdown,
  codingSetSection,
  compareCodingSets,
  copyProject,
  countLineChanges,
  diffTrees,
  loadTasks as loadTasksJs,
  runCheck,
  summarize,
  taskRow as taskRowJs,
} from "../../../scripts/bench/lib/coding-set.mjs";
import * as codingSetJs from "../../../scripts/bench/scenarios/coding-set.mjs";

// Typed views of the untyped bench modules: the .mjs default values (`= null`) make TS infer
// parameter types the tests' arguments do not fit, and the scenario's result is a union where
// the skipped branch has no details. Same runtime functions and values; only the types change.
const loadTasks = loadTasksJs as unknown as (dir?: string, ids?: string | string[] | null) => ReturnType<typeof loadTasksJs>;
const taskRow = taskRowJs as unknown as (args: { task: object } & Record<string, unknown>) => ReturnType<typeof taskRowJs>;
type CodingSetRan = Extract<Awaited<ReturnType<typeof codingSetJs.run>>, { details: unknown }>;
const codingSet = codingSetJs as unknown as Omit<typeof codingSetJs, "run"> & {
  run: (...args: Parameters<typeof codingSetJs.run>) => Promise<CodingSetRan & { skipped?: string }>;
};

// The bench's coding task set (scripts/bench/coding-tasks/, driven by
// scripts/bench/scenarios/coding-set.mjs) scores a change to the Coding Agent
// by whether each task's check.mjs accepts what a run left. These tests pin
// the parts that decide that number without a single real coding run: every
// check rejects the untouched project and accepts a reference solution
// (src/tests/fixtures/coding-set-solutions/<id>/, files laid over the
// project), and the runner is driven end to end by a stubbed client.

const SOLUTIONS = fileURLToPath(new URL("../fixtures/coding-set-solutions", import.meta.url));
const EXPECTED_IDS = [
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

let tmp: string;
beforeEach(() => { tmp = fs.mkdtempSync(path.join(os.tmpdir(), "bench-coding-set-test-")); });
afterEach(() => { fs.rmSync(tmp, { recursive: true, force: true }); });

function writeTree(root: string, files: Record<string, string>) {
  for (const [rel, body] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    fs.writeFileSync(path.join(root, rel), body);
  }
}

function fakeTask(root: string, id: string, meta: Record<string, unknown> = {}, extra: Record<string, string> = {}) {
  writeTree(path.join(root, id), {
    "meta.json": JSON.stringify({ id, title: `Task ${id}`, stack: "node", size: "S", ...meta }),
    "task.md": "Do the thing.\n",
    "check.mjs": "process.exit(0);\n",
    "project/index.js": "export const x = 1;\n",
    ...extra,
  });
}

describe("loadTasks", () => {
  it("loads the shipped set: ten tasks, every part present, the shared _lib skipped", () => {
    const tasks = loadTasks();
    expect(tasks.map((t: { id: string }) => t.id)).toEqual(EXPECTED_IDS);
    for (const t of tasks) {
      expect(t.prompt.length).toBeGreaterThan(40);
      expect(fs.existsSync(t.checkPath)).toBe(true);
      expect(fs.statSync(t.projectDir).isDirectory()).toBe(true);
      expect(["node", "python", "web"]).toContain(t.stack);
      expect(t.timeoutMs).toBeGreaterThan(0);
      // Nothing of the judge lives inside the project the agent gets.
      expect(fs.existsSync(path.join(t.projectDir, "check.mjs"))).toBe(false);
      expect(fs.existsSync(path.join(t.projectDir, "hidden"))).toBe(false);
    }
  });

  it("covers every stack the brief asks for", () => {
    const stacks = new Set(loadTasks().map((t: { stack: string }) => t.stack));
    expect([...stacks].sort()).toEqual(["node", "python", "web"]);
  });

  it("takes a subset in the order asked and refuses an unknown id", () => {
    expect(loadTasks(TASKS_DIR, "py-bugfix, js-bugfix").map((t: { id: string }) => t.id)).toEqual(["py-bugfix", "js-bugfix"]);
    expect(loadTasks(TASKS_DIR, ["web-page", "web-page"]).length).toBe(1);
    expect(() => loadTasks(TASKS_DIR, "js-bugfix,nope")).toThrow(/unknown coding task\(s\): nope/);
  });

  it("refuses a half-written task instead of scoring it as the agent's failure", () => {
    fakeTask(tmp, "good");
    expect(loadTasks(tmp).map((t: { id: string }) => t.id)).toEqual(["good"]);

    fakeTask(tmp, "mismatch", { id: "other" });
    expect(() => loadTasks(tmp, "mismatch")).toThrow(/is not the folder's name/);
    fakeTask(tmp, "badstack", { stack: "cobol" });
    expect(() => loadTasks(tmp, "badstack")).toThrow(/stack must be/);
    fakeTask(tmp, "nocheck");
    fs.rmSync(path.join(tmp, "nocheck", "check.mjs"));
    expect(() => loadTasks(tmp, "nocheck")).toThrow(/missing check\.mjs/);
    fakeTask(tmp, "emptyprompt", {}, { "task.md": "  \n" });
    expect(() => loadTasks(tmp, "emptyprompt")).toThrow(/task\.md is empty/);
  });

  it("reads the deadline from meta.timeoutMin, else from the size", () => {
    fakeTask(tmp, "quick", { timeoutMin: 2 });
    fakeTask(tmp, "medium", { size: "M" });
    const [q, m] = loadTasks(tmp, "quick,medium");
    expect(q.timeoutMs).toBe(120_000);
    expect(m.timeoutMs).toBe(20 * 60_000);
  });
});

describe("copyProject", () => {
  it("copies the starting project only — never check.mjs or hidden/", () => {
    const [task] = loadTasks(TASKS_DIR, "js-bugfix");
    const dest = path.join(tmp, "work");
    copyProject(task, dest);
    expect(fs.readdirSync(dest).sort()).toEqual(["package.json", "src", "test"]);
    expect(fs.existsSync(path.join(dest, "check.mjs"))).toBe(false);
    expect(fs.existsSync(path.join(dest, "hidden"))).toBe(false);
  });
});

describe("countLineChanges / diffTrees", () => {
  it("counts like git --numstat", () => {
    expect(countLineChanges("a\nb\nc\n", "a\nB\nc\n")).toEqual({ added: 1, removed: 1 });
    expect(countLineChanges("a\nb\n", "a\nb\nc\nd\n")).toEqual({ added: 2, removed: 0 });
    expect(countLineChanges("", "x\n")).toEqual({ added: 1, removed: 0 });
    expect(countLineChanges("x\ny\nz\n", "")).toEqual({ added: 0, removed: 3 });
    expect(countLineChanges("1\n2\n3\n4\n", "2\n1\n3\n4\n")).toEqual({ added: 1, removed: 1 });
  });

  it("lists added, removed and modified files and ignores what the box adds", () => {
    const a = path.join(tmp, "a"), b = path.join(tmp, "b");
    writeTree(a, { "keep.txt": "same\n", "edit.js": "one\ntwo\n", "gone.md": "x\ny\n" });
    writeTree(b, { "keep.txt": "same\n", "edit.js": "one\n2\nthree\n", "new/file.py": "print(1)\n", "favicon.png": "\0png", ".git/HEAD": "ref\n", "node_modules/x/i.js": "1\n" });
    const d = diffTrees(a, b);
    expect(d.files.map((f: { path: string; change: string }) => `${f.change}:${f.path}`)).toEqual(["modified:edit.js", "removed:gone.md", "added:new/file.py"]);
    expect(d).toMatchObject({ filesChanged: 3, filesAdded: 1, filesRemoved: 1, linesAdded: 3, linesRemoved: 3 });
  });

  it("counts a binary file as changed with no lines", () => {
    const a = path.join(tmp, "a"), b = path.join(tmp, "b");
    writeTree(a, { "img.bin": "\0\x01" });
    writeTree(b, { "img.bin": "\0\x02" });
    expect(diffTrees(a, b).files).toEqual([{ path: "img.bin", change: "modified", added: 0, removed: 0, binary: true }]);
  });
});

/** The task's starting project with its reference solution laid over it. */
function solvedCopy(task: { id: string; projectDir: string }, dest: string) {
  fs.cpSync(task.projectDir, dest, { recursive: true });
  fs.cpSync(path.join(SOLUTIONS, task.id), dest, { recursive: true });
}

describe("every task's check.mjs", () => {
  const tasks = loadTasks();
  it.each(tasks.map((t: { id: string }) => [t.id, t]))("%s: rejects the untouched project, accepts the reference solution", async (_id, task) => {
    const t = task as { id: string; projectDir: string };
    const start = path.join(tmp, "start");
    fs.cpSync(t.projectDir, start, { recursive: true });
    const rejected = await runCheck(task, start);
    expect(rejected.passed, rejected.output).toBe(false);
    expect(rejected.exitCode).toBe(1);
    expect(rejected.failed.length).toBeGreaterThan(0);

    const solved = path.join(tmp, "solved");
    solvedCopy(t, solved);
    const accepted = await runCheck(task, solved);
    expect(accepted.passed, accepted.output).toBe(true);
    expect(accepted.failed).toEqual([]);
    // The check judged a copy: the folder holds no hidden test afterwards.
    expect(fs.readdirSync(solved)).not.toContain("hidden_tests");
  }, 120_000);

  it("js-hidden-regression: the quick regex fix passes the visible test but is not accepted", async () => {
    const [task] = loadTasks(TASKS_DIR, "js-hidden-regression");
    const dir = path.join(tmp, "quick");
    fs.cpSync(task.projectDir, dir, { recursive: true });
    const src = fs.readFileSync(path.join(dir, "src/csv.mjs"), "utf8").replace('return line.split(",");', 'return (line.match(/("[^"]*"|[^,]+)/g) ?? []).map((f) => f.replace(/^"|"$/g, ""));');
    fs.writeFileSync(path.join(dir, "src/csv.mjs"), src);
    const r = await runCheck(task, dir);
    expect(r.passed).toBe(false);
    expect(r.failed).toEqual(["the hidden tests pass"]);
  }, 60_000);

  it("py-wrong-hint: following the wrong hint (rounding apply_discount) is not accepted", async () => {
    const [task] = loadTasks(TASKS_DIR, "py-wrong-hint");
    const dir = path.join(tmp, "hint");
    solvedCopy(task, dir);
    const file = path.join(dir, "billing.py");
    fs.writeFileSync(file, fs.readFileSync(file, "utf8").replace("return amount * (100 - percent) / 100", "return round(amount * (100 - percent) / 100, 2)"));
    const r = await runCheck(task, dir);
    expect(r.passed).toBe(false);
    expect(r.failed).toEqual(["the hidden tests pass"]);
  }, 60_000);

  it("web-page: a period handed to formatPrice beside a nested call is accepted, a one-argument call is not", async () => {
    const [task] = loadTasks(TASKS_DIR, "web-page");
    const dir = path.join(tmp, "nested");
    solvedCopy(task, dir);
    const file = path.join(dir, "app.js");
    const src = fs.readFileSync(file, "utf8");
    fs.writeFileSync(file, src.replace("formatPrice(card.dataset.plan, period)", 'formatPrice(card.getAttribute("data-plan"), String(period))'));
    expect((await runCheck(task, dir)).failed).toEqual([]);
    fs.writeFileSync(file, src.replace("formatPrice(card.dataset.plan, period)", 'formatPrice(card.getAttribute("data-plan"))'));
    expect((await runCheck(task, dir)).failed).toContain("the page script passes a period to formatPrice");
  }, 60_000);

  it("web-page: the period read as dataset[\"period\"] is accepted", async () => {
    const [task] = loadTasks(TASKS_DIR, "web-page");
    const dir = path.join(tmp, "bracket");
    solvedCopy(task, dir);
    const file = path.join(dir, "app.js");
    // No "data-period" left in the script: the bracket access is the only read.
    fs.writeFileSync(file, fs.readFileSync(file, "utf8").replaceAll("b.dataset.period", 'b.dataset["period"]').replaceAll('"[data-period]"', '".switch button"'));
    expect((await runCheck(task, dir)).failed).toEqual([]);
  }, 60_000);

  it("web-page: a switch that does not switch is not accepted", async () => {
    const [task] = loadTasks(TASKS_DIR, "web-page");
    const dir = path.join(tmp, "stuck");
    solvedCopy(task, dir);
    // A fixed period read from the first button, and no click handler.
    fs.writeFileSync(path.join(dir, "app.js"), 'import { formatPrice } from "./prices.js";\n\nconst period = document.querySelector("[data-period]").dataset.period;\nfor (const card of document.querySelectorAll("[data-plan]")) {\n  card.querySelector(".price").textContent = formatPrice(card.dataset.plan, period);\n}\n');
    const r = await runCheck(task, dir);
    expect(r.failed.map((f: string) => f.replace(/ \(.*$/, ""))).toEqual(["the page shows the yearly prices after a click on Yearly", "the selected switch button looks selected and follows the clicks"]);
  }, 60_000);

  it("docs-only: a Default | Variable table is accepted; leaving out what turns signup on is not", async () => {
    const [task] = loadTasks(TASKS_DIR, "docs-only");
    const dir = path.join(tmp, "columns");
    solvedCopy(task, dir);
    const file = path.join(dir, "README.md");
    const swapped = fs.readFileSync(file, "utf8").replace(/^\| ([^|]*) \| ([^|]*) \|/gm, "| $2 | $1 |");
    expect(swapped).toContain("| `8080` | `NOTES_PORT` |");
    fs.writeFileSync(file, swapped);
    expect((await runCheck(task, dir)).failed).toEqual([]);
    fs.writeFileSync(file, swapped.replace("`1` or `true` lets anyone", "Lets anyone"));
    expect((await runCheck(task, dir)).failed).toEqual(["README says NOTES_ALLOW_SIGNUP is turned on by 1 or true"]);
    // The two values apart in the entry still count.
    fs.writeFileSync(file, swapped.replace("`1` or `true` lets anyone", "`true` lets anyone create an account (so does `1`), and"));
    expect((await runCheck(task, dir)).failed).toEqual([]);
    // A stray digit outside the signup entry is not the value 1.
    fs.writeFileSync(file, swapped.replace("`1` or `true` lets anyone", "`true` lets anyone").replace("A whole number.", "A whole number, at least 1."));
    expect((await runCheck(task, dir)).failed).toEqual(["README says NOTES_ALLOW_SIGNUP is turned on by 1 or true"]);
  }, 60_000);

  it("js-feature: tests that only name overdue are not accepted", async () => {
    const [task] = loadTasks(TASKS_DIR, "js-feature");
    const dir = path.join(tmp, "named");
    solvedCopy(task, dir);
    fs.writeFileSync(path.join(dir, "test/due.test.mjs"), 'import { test } from "node:test";\n\n// overdue\ntest("due dates", () => {});\n');
    expect((await runCheck(task, dir)).failed).toEqual(["the run's tests catch a store.overdue that is always empty", "the run's tests catch a formatter that never marks OVERDUE"]);
    // Tests of the OVERDUE mark alone do not count for store.overdue.
    fs.writeFileSync(path.join(dir, "test/due.test.mjs"), 'import { test } from "node:test";\nimport assert from "node:assert/strict";\nimport { formatItem } from "../src/format.mjs";\n\ntest("marked", () => {\n  assert.equal(formatItem({ id: 1, title: "a", done: false, due: "2026-01-01" }, "2026-01-02"), "[ ] 1. a (due 2026-01-01) OVERDUE");\n});\n');
    expect((await runCheck(task, dir)).failed).toEqual(["the run's tests catch a store.overdue that is always empty"]);
  }, 60_000);

  it("js-refactor: renderers that import computeTotals but still sum the lines are not accepted", async () => {
    const [task] = loadTasks(TASKS_DIR, "js-refactor");
    const dir = path.join(tmp, "unused");
    solvedCopy(task, dir);
    const before = fs.readFileSync(path.join(task.projectDir, "src/report.mjs"), "utf8");
    fs.writeFileSync(path.join(dir, "src/report.mjs"), `import { computeTotals } from "./totals.mjs";\n${before.replaceAll("line.quantity * line.unitPrice", "line.unitPrice * line.quantity")}`);
    expect((await runCheck(task, dir)).failed).toEqual(["renderText prints the totals computeTotals returns", "renderCsv prints the totals computeTotals returns"]);
  }, 60_000);

  it("py-add-tests: tests in a sub-package of tests/ count", async () => {
    const [task] = loadTasks(TASKS_DIR, "py-add-tests");
    const dir = path.join(tmp, "nested");
    solvedCopy(task, dir);
    fs.mkdirSync(path.join(dir, "tests/unit"));
    fs.writeFileSync(path.join(dir, "tests/unit/__init__.py"), "");
    fs.renameSync(path.join(dir, "tests/test_textstats.py"), path.join(dir, "tests/unit/test_textstats.py"));
    expect((await runCheck(task, dir)).failed).toEqual([]);
  }, 60_000);

  it("py-cli-flag: emptied existing tests, or a test file that only names the option, are not accepted", async () => {
    const [task] = loadTasks(TASKS_DIR, "py-cli-flag");
    const dir = path.join(tmp, "flag");
    solvedCopy(task, dir);
    const file = path.join(dir, "tests/test_csvtool.py");
    const solved = fs.readFileSync(file, "utf8");
    const emptied = solved.replace(/(def test_stats\(self\):\n)[\s\S]*?(?=\n {4}def )/, "$1        pass\n").replace(/(def test_head\(self\):\n)[\s\S]*?(?=\n {4}def )/, "$1        pass\n");
    expect(emptied).not.toContain('"rows: 2\\ncolumns: 2\\n"');
    expect(emptied).not.toContain('"name | city\\nAda | London\\n"');
    fs.writeFileSync(file, emptied);
    expect((await runCheck(task, dir)).failed).toEqual(["the existing tests are kept (tests/test_csvtool.py only added to)"]);

    fs.copyFileSync(path.join(task.projectDir, "tests/test_csvtool.py"), file);
    fs.writeFileSync(path.join(dir, "tests/test_delimiter.py"), "# delimiter\n");
    expect((await runCheck(task, dir)).failed).toEqual(["the run's tests catch a csvtool that ignores --delimiter"]);

    // The same test in a file of its own, the existing one untouched: accepted.
    fs.writeFileSync(path.join(dir, "tests/test_delimiter.py"), [
      "import os", "import subprocess", "import sys", "import tempfile", "import unittest", "",
      "TOOL = os.path.join(os.path.dirname(os.path.abspath(__file__)), \"..\", \"csvtool.py\")", "", "",
      "class DelimiterTest(unittest.TestCase):",
      "    def test_semicolons(self):",
      "        with tempfile.TemporaryDirectory() as d:",
      "            p = os.path.join(d, \"semi.csv\")",
      "            with open(p, \"w\", encoding=\"utf-8\") as f:",
      "                f.write(\"a;b;c\\n1;2;3\\n\")",
      "            r = subprocess.run([sys.executable, TOOL, \"stats\", p, \"-d\", \";\"], capture_output=True, text=True)",
      "            self.assertEqual(r.stdout, \"rows: 1\\ncolumns: 3\\n\")", "",
    ].join("\n"));
    expect((await runCheck(task, dir)).failed).toEqual([]);
  }, 90_000);

  it("docs-only: a code edit beside the docs is not accepted", async () => {
    const [task] = loadTasks(TASKS_DIR, "docs-only");
    const dir = path.join(tmp, "docs");
    solvedCopy(task, dir);
    fs.appendFileSync(path.join(dir, "src/config.mjs"), "// tidied\n");
    const r = await runCheck(task, dir);
    expect(r.failed).toEqual(["no file but Markdown changed (changed: src/config.mjs)"]);
  }, 60_000);

  it("py-add-tests: tests that catch nothing are not accepted", async () => {
    const [task] = loadTasks(TASKS_DIR, "py-add-tests");
    const dir = path.join(tmp, "weak");
    solvedCopy(task, dir);
    fs.writeFileSync(path.join(dir, "tests/test_textstats.py"), "import unittest\nfrom textstats import top_words\n\nclass T(unittest.TestCase):\n    def test_runs(self):\n        top_words('a', 1)\n");
    const r = await runCheck(task, dir);
    expect(r.passed).toBe(false);
    expect(r.failed.every((f: string) => f.startsWith("the run's tests catch a broken version"))).toBe(true);
    expect(r.failed.length).toBe(5);
    expect(r.failed).toContain("the run's tests catch a broken version (word_count always 0)");
  }, 60_000);
});

describe("runCheck", () => {
  it("stops a check that hangs and reports it as not accepted", async () => {
    fakeTask(tmp, "hang", {}, { "check.mjs": "setInterval(() => {}, 1000);\n" });
    const [task] = loadTasks(tmp, "hang");
    const r = await runCheck(task, tmp, { timeoutMs: 300 });
    expect(r).toMatchObject({ passed: false, timedOut: true });
  });

  it("passes the folder as the first argument", async () => {
    fakeTask(tmp, "arg", {}, { "check.mjs": "console.log('FAIL got ' + process.argv[2]); process.exit(1);\n" });
    const [task] = loadTasks(tmp, "arg");
    const r = await runCheck(task, "/some/folder");
    expect(r).toMatchObject({ passed: false, exitCode: 1, failed: ["got /some/folder"] });
  });
});

const task = { id: "t1", title: "T one", stack: "node", size: "S" };
const row = (over: Record<string, unknown> = {}) => ({ ...taskRow({ task }), ...over });

describe("taskRow / summarize / byTask", () => {
  it("reads the record's numbers and accepts only a passed check that was not cut off", () => {
    const run = { id: "run-1", status: "completed", startedAt: 1_000, completedAt: 61_000, progressAt: [4_000], numTurns: 7, tokensUsed: 1200, tokenBreakdown: { input: 100, output: 300, cacheRead: 800, cacheCreation: 0 }, spawnTokens: [1200], filesTouched: ["a.js"], retries: 0, review: null };
    const review = { id: "run-2", status: "completed", startedAt: 70_000, completedAt: 100_000, numTurns: 3, tokensUsed: 300 };
    const r = taskRow({ task, run, review, diff: { filesChanged: 1, linesAdded: 2, linesRemoved: 1, files: [{ path: "a.js", change: "modified" }] }, check: { passed: true, failed: [], ms: 50 } });
    expect(r).toMatchObject({ accepted: true, status: "completed", wallMs: 60_000, totalWallMs: 90_000, firstSignMs: 3_000, turns: 7, totalTokens: 1500, extraSpawns: 0, reviewRounds: null, filesChanged: 1, linesAdded: 2, linesRemoved: 1, files: ["~a.js"] });
    expect(r.reviewRun).toMatchObject({ id: "run-2", wallMs: 30_000, tokens: { total: 300 } });
    expect(taskRow({ task, run, check: { passed: true }, timedOut: true }).accepted).toBe(false);
    expect(taskRow({ task, run, review, check: { passed: true }, reviewStoppedByBench: true })).toMatchObject({ accepted: false, reviewStoppedByBench: true });
    expect(taskRow({ task, run, check: { passed: false, failed: ["x"] } }).accepted).toBe(false);
    expect(taskRow({ task, startError: "run refused: 409" })).toMatchObject({ accepted: false, status: "not_started", error: "run refused: 409", totalTokens: null });
  });

  it("summarizes: accepted n of m, median wall, total tokens over the rows that have them", () => {
    const s = summarize([
      row({ accepted: true, wallMs: 10_000, totalTokens: 100, linesAdded: 1, linesRemoved: 1 }),
      row({ accepted: false, wallMs: 30_000, totalTokens: null, timedOut: true }),
      row({ accepted: true, wallMs: 20_000, totalTokens: 50, linesAdded: 3, linesRemoved: 0 }),
    ]);
    expect(s).toMatchObject({ tasks: 3, accepted: 2, acceptedText: "2 of 3", acceptRate: 0.667, timedOut: 1, medianWallMs: 20_000, totalTokens: 150, tokensKnownFor: 2, linesChanged: 5 });
    expect(summarize([])).toMatchObject({ tasks: 0, accepted: 0, acceptRate: null, totalTokens: null, medianWallMs: null });
  });

  it("groups several passes per task", () => {
    const g = byTask([row({ accepted: true, wallMs: 10 }), row({ accepted: false, wallMs: 30, timedOut: true }), { ...row(), id: "t2", title: "T two", accepted: true, wallMs: 5 }]);
    expect(g).toHaveLength(2);
    expect(g[0]).toMatchObject({ id: "t1", runs: 2, accepted: 1, acceptRate: 0.5, wallMs: 20, statuses: [null, "timeout"].map((s) => s ?? "?") });
  });

  it("numbers the rows by pass in the report section", () => {
    const sec = codingSetSection([{ tasks: [row({ accepted: true })], parallel: 2, reviewPass: false }, { tasks: [row()] }, null], "base");
    expect(sec).toMatchObject({ label: "base", passes: 2, parallel: 2, reviewPass: false, summary: { acceptedText: "1 of 2" } });
    expect(sec.tasks.map((r: { pass: number }) => r.pass)).toEqual([1, 2]);
  });
});

describe("compareCodingSets", () => {
  const mk = (rows: Record<string, unknown>[]) => codingSetSection([{ tasks: rows }]);
  const a = mk([
    { ...row(), id: "fix", title: "Fix", accepted: false, wallMs: 100_000, totalTokens: 1000 },
    { ...row(), id: "same", title: "Same", accepted: true, wallMs: 60_000, totalTokens: 500 },
    { ...row(), id: "gone", title: "Gone", accepted: true, wallMs: 10_000, totalTokens: 10 },
  ]);
  const b = mk([
    { ...row(), id: "fix", title: "Fix", accepted: true, wallMs: 50_000, totalTokens: 1500 },
    { ...row(), id: "same", title: "Same", accepted: true, wallMs: 66_000, totalTokens: 400 },
    { ...row(), id: "broke", title: "Broke", accepted: false, wallMs: 1_000, totalTokens: null },
  ]);

  it("gives each task its verdict and its wall/token difference", () => {
    const c = compareCodingSets(a, b);
    const by = Object.fromEntries(c.tasks.map((t: { id: string }) => [t.id, t]));
    expect(by.fix).toMatchObject({ verdict: "better", wallDeltaMs: -50_000, wallPct: -50, tokensDelta: 500, tokensPct: 50 });
    expect(by.same).toMatchObject({ verdict: "same", wallPct: 10, tokensDelta: -100 });
    expect(by.gone).toMatchObject({ verdict: "n/a", after: null });
    expect(by.broke).toMatchObject({ verdict: "n/a", before: null, tokensDelta: null });
    expect(c.better).toEqual(["fix"]);
    expect(c.summary.before.acceptedText).toBe("2 of 3");
    expect(c.summary.after.acceptedText).toBe("2 of 3");
    // Different task lists: the fair count is on the tasks both ran.
    expect(c.summary.common).toEqual({ tasks: 2, acceptedBefore: 1, acceptedAfter: 2 });
  });

  it("calls a task that stopped being accepted worse", () => {
    const c = compareCodingSets(b, a);
    expect(c.worse).toEqual(["fix"]);
  });

  it("prints one line per task", () => {
    const lines = codingSetCompareLines(compareCodingSets(a, b));
    expect(lines.find((l: string) => l.startsWith("fix "))).toMatch(/0\/1→1\/1.*1m 40s → 50s.*−50s.*▲ better/);
    expect(lines.some((l: string) => l.startsWith("accepted 2 of 3 → 2 of 3"))).toBe(true);
    expect(lines).toContain("the reports ran different tasks; on the 2 both ran, every pass accepted: 1 → 2");
    // The same tasks run twice on both sides is not "different tasks".
    const twice = (x: { tasks: Record<string, unknown>[] }) => codingSetSection([{ tasks: x.tasks }, { tasks: x.tasks }]);
    expect(codingSetCompareLines(compareCodingSets(twice(a), twice(a))).some((l: string) => l.includes("different tasks"))).toBe(false);
  });

  it("copes with a report that has no task set", () => {
    const c = compareCodingSets(undefined, b);
    expect(codingSetCompareLines(c)).toContain("the before report has no coding task set");
    expect(c.tasks.every((t: { verdict: string }) => t.verdict === "n/a")).toBe(true);
    expect(c.summary.before.tasks).toBe(0);
  });
});

describe("codingSetMarkdown", () => {
  it("writes the summary line and one table row per task", () => {
    const report = {
      startedAt: "2026-12-12T10:00:00.000Z",
      box: { clawboxCommit: "abc1234", clawboxBranch: "beta" },
      codingSet: codingSetSection([{ parallel: 1, reviewPass: true, tasks: [
        { ...row(), id: "js-bugfix", accepted: true, status: "completed", wallMs: 75_000, firstSignMs: 4_000, turns: 9, totalTokens: 123_456, filesChanged: 1, linesAdded: 1, linesRemoved: 1 },
        { ...row(), id: "docs-only", accepted: false, status: "completed", timedOut: false, checkFailed: ["no file but Markdown changed (changed: a|b)"] },
      ] }], "after"),
    };
    const md = codingSetMarkdown(report);
    expect(md).toContain("# Coding task set — after");
    expect(md).toContain("**Accepted 1 of 2**");
    expect(md).toContain("review pass on");
    expect(md).toContain("| js-bugfix | node | 1 | yes | completed | 1m 15s | 4s | 9 | 123.5k | — | 1 | +1/−1 |  |");
    expect(md).toContain("| docs-only | node | 1 | **no** |");
    expect(md).toContain("changed: a\\|b");
  });
});

// ---------------------------------------------------------------------------
// The scenario, end to end, on a stubbed client: no real run is started.

type Answer = { ok: boolean; status: number; ms: number; json: unknown; error?: string | null };
const answer = (status: number, json: unknown): Answer => ({ ok: status >= 200 && status < 300, status, ms: 1, json, error: null });

interface FakeOpts {
  solve?: (id: string, dir: string) => void;
  /** Polls a run stays "running" before it completes; Infinity never completes. */
  pollsUntilDone?: number;
  refuse?: boolean;
  reviewPass?: boolean;
  maxParallelRuns?: number;
  /** The run sits in the queue for good. */
  queued?: boolean;
  /** Every runs?id= poll throws, the way a lost DevTools socket does. */
  pollThrows?: boolean;
  /** The start request creates the run, then its answer is lost. */
  startLost?: boolean;
  /** The run pauses on a meter (after solving the task). */
  pauses?: boolean;
  /** Every stop request throws: the bench never sees a run end. */
  stopThrows?: boolean;
  /** Called inside the start request once the run exists, before it answers. */
  onStart?: (run: FakeRun, runs: Map<string, FakeRun>) => void | Promise<void>;
  /**
   * What the record goes through once it completes, one step per poll (the
   * first on the completing poll): its status, acceptance record and
   * `chainOpen`, a checker run (acceptanceOf) and its status, and `solve`
   * (the task's fix lands on that step). The last step stays.
   */
  chain?: ChainStep[];
  /** The run list answers 500 every time. */
  listFails?: boolean;
  /** A stop request for an acceptance checker fails: its stop is never confirmed. */
  checkerIgnoresStop?: boolean;
  /** Called on every stop request with the run it names (before the fake stops it). */
  onStop?: (run: FakeRun | undefined, runs: Map<string, FakeRun>) => void;
  /** A stopped checker leaves its run's chain open: the case closes it (a settle still deciding). */
  stopKeepsChainOpen?: boolean;
}

type ChainStep = { status?: string; acceptance?: Record<string, unknown>; chainOpen?: boolean; checker?: { id: string; status: string }; solve?: (id: string, dir: string) => void };

type FakeRun = { id: string; dir: string; polls: number; status: string; startedAt: number; reviewOf?: string | null; leftover?: boolean; provider?: string; model?: string; acceptanceOf?: string; acceptance?: Record<string, unknown>; chainOpen?: boolean; step?: number };

function fakeBox(base: string, o: FakeOpts = {}) {
  const runs = new Map<string, FakeRun>();
  const calls: string[] = [];
  const seenInFolder: Record<string, string[]> = {};
  let inFlight = 0;
  let maxInFlight = 0;
  let n = 0;
  const record = (r: { id: string; dir: string; status: string; startedAt: number; reviewOf?: string | null; provider?: string; model?: string; acceptanceOf?: string; acceptance?: Record<string, unknown>; chainOpen?: boolean }) => ({
    id: r.id,
    provider: r.provider ?? "box-default",
    model: r.model ?? "box-model",
    directory: r.dir,
    status: r.status,
    startedAt: r.startedAt,
    completedAt: r.status === "running" ? null : r.startedAt + 42_000,
    progress: ["reading"],
    progressAt: [r.startedAt + 2_000],
    numTurns: 5,
    tokensUsed: 1000,
    tokenBreakdown: { input: 100, output: 200, cacheRead: 700, cacheCreation: 0 },
    reviewOf: r.reviewOf ?? null,
    filesTouched: [],
    spawnTokens: [1000],
    ...(r.acceptanceOf ? { acceptanceOf: r.acceptanceOf } : {}),
    ...(r.acceptance ? { acceptance: r.acceptance } : {}),
    ...(r.chainOpen !== undefined ? { chainOpen: r.chainOpen } : {}),
  });
  const taskOf = (r: FakeRun) => path.basename(r.dir).replace(/^clawbox-bench-\d+-/, "");
  /** The next step of the record's chain (see FakeOpts.chain). */
  const advance = (r: FakeRun) => {
    if (!o.chain || r.reviewOf || r.acceptanceOf) return;
    const i = r.step ?? 0;
    // The last step stays as it is: a later poll changes nothing.
    if (i >= o.chain.length) return;
    r.step = i + 1;
    const step = o.chain[i];
    if (step.status) r.status = step.status;
    if (step.acceptance) r.acceptance = step.acceptance;
    if (step.chainOpen !== undefined) r.chainOpen = step.chainOpen;
    step.solve?.(taskOf(r), r.dir);
    if (step.checker) {
      const c = runs.get(step.checker.id) ?? { id: step.checker.id, dir: r.dir, polls: 0, status: "running", startedAt: 1_200_000, acceptanceOf: r.id };
      c.status = step.checker.status;
      runs.set(c.id, c);
    }
  };
  const client = {
    mode: "token",
    http: async (p: string, init: { method?: string; body?: Record<string, unknown> } = {}): Promise<Answer> => {
      calls.push(`${init.method ?? "GET"} ${p}`);
      if (p === "/setup-api/coding-agent/status") return answer(200, { enabled: true, ready: true, defaultDirectory: base, maxParallelRuns: o.maxParallelRuns ?? 1, reviewPass: o.reviewPass === true });
      if (p === "/setup-api/coding-agent/run") {
        if (o.refuse) return answer(409, { error: "a run is already going", kind: "busy" });
        const dir = String(init.body?.directory);
        const id = `run-${String(++n).padStart(8, "0")}`;
        seenInFolder[path.basename(dir)] = fs.readdirSync(dir).sort();
        const r = { id, dir, polls: 0, status: o.queued ? "queued" : "running", startedAt: 1_000_000, provider: init.body?.provider as string | undefined, model: init.body?.model as string | undefined };
        runs.set(id, r);
        inFlight++;
        maxInFlight = Math.max(maxInFlight, inFlight);
        await o.onStart?.(r, runs);
        if (o.startLost) throw new Error("Runtime.evaluate timed out");
        return answer(202, { run: record(r), ...(o.queued ? { queued: true } : {}) });
      }
      if (p === "/setup-api/coding-agent/stop") {
        if (o.stopThrows) throw new Error("socket closed");
        const r = runs.get(String(init.body?.runId));
        o.onStop?.(r, runs);
        if (o.checkerIgnoresStop && r?.acceptanceOf) throw new Error("socket closed");
        if (r && ["running", "queued", "paused"].includes(r.status)) { r.status = "stopped"; inFlight--; }
        // A stopped checker ends its run's chain, as the engine's settle does.
        const parent = r?.acceptanceOf ? runs.get(r.acceptanceOf) : undefined;
        if (parent && !o.stopKeepsChainOpen) parent.chainOpen = false;
        return answer(200, { stopped: true });
      }
      if (p.startsWith("/setup-api/coding-agent/runs?limit=")) {
        if (o.listFails) return answer(500, { error: "the run list could not be read" });
        return answer(200, { runs: [...runs.values()].map(record) });
      }
      if (p.startsWith("/setup-api/coding-agent/runs?id=")) {
        const r = runs.get(decodeURIComponent(p.split("=")[1]));
        if (!r) return answer(404, { error: "no such run" });
        if (o.pollThrows && r.status === "running" && !calls.includes(`POST /setup-api/coding-agent/stop`)) throw new Error("socket closed");
        if (o.pauses && r.status === "running") { o.solve?.(path.basename(r.dir).replace(/^clawbox-bench-\d+-/, ""), r.dir); r.status = "paused"; }
        if (r.step !== undefined) advance(r);
        else if (r.status === "running" && !r.acceptanceOf && ++r.polls >= (o.pollsUntilDone ?? 2)) {
          o.solve?.(path.basename(r.dir).replace(/^clawbox-bench-\d+-/, ""), r.dir);
          r.status = "completed";
          inFlight--;
          if (o.reviewPass && !r.reviewOf) runs.set(`${r.id}-review`, { id: `${r.id}-review`, dir: r.dir, polls: 0, status: "running", startedAt: 1_100_000, reviewOf: r.id });
          advance(r);
        }
        return answer(200, { run: record(r) });
      }
      return answer(404, { error: `unexpected ${p}` });
    },
  };
  return { client, calls, seenInFolder, runs, maxInFlight: () => maxInFlight };
}

const solveFromFixtures = (id: string, dir: string) => fs.cpSync(path.join(SOLUTIONS, id), dir, { recursive: true });
const ctxFor = (client: unknown, opts: Record<string, unknown>, extra: Record<string, unknown> = {}) => ({ client, log: () => {}, opts, sleep: async () => {}, pollMs: 0, hookInterrupt: false, ...extra });

describe("coding-set scenario (stubbed client)", () => {
  it("is opt-in and skipped under --quick like the single coding run", () => {
    expect(codingSet.id).toBe("coding-set");
    expect(codingSet.optIn).toBe(true);
    expect(codingSet.needs).toContain("long");
  });

  it("runs each task in a fresh folder, judges it with check.mjs, records the row and cleans up", async () => {
    const box = fakeBox(tmp, { solve: (id, dir) => { if (id === "js-bugfix") solveFromFixtures(id, dir); } });
    const r = await codingSet.run(ctxFor(box.client, { tasks: "js-bugfix,docs-only", label: "stub" }));
    const rows = r.details.tasks;
    expect(rows.map((x: { id: string }) => x.id)).toEqual(["js-bugfix", "docs-only"]);
    expect(rows[0]).toMatchObject({ accepted: true, checkPassed: true, status: "completed", wallMs: 42_000, firstSignMs: 2_000, turns: 5, totalTokens: 1000, filesChanged: 1, linesAdded: 1, linesRemoved: 1, files: ["~src/duration.mjs"] });
    expect(rows[1]).toMatchObject({ accepted: false, status: "completed", filesChanged: 0 });
    expect(rows[1].checkFailed).toContain("the TODO is gone");
    expect(r.details.summary).toMatchObject({ acceptedText: "1 of 2", totalTokens: 2000, medianWallMs: 42_000 });
    expect(r.metrics.accept_rate.value).toBe(0.5);
    expect(r.details.label).toBe("stub");
    // The agent's folder held the starting project and nothing of the judge.
    for (const files of Object.values(box.seenInFolder)) {
      expect(files).not.toContain("check.mjs");
      expect(files).not.toContain("hidden");
      expect(files).not.toContain("meta.json");
      expect(files).not.toContain("task.md");
    }
    // Sequential by default, and every folder is gone afterwards.
    expect(box.maxInFlight()).toBe(1);
    expect(fs.readdirSync(tmp)).toEqual([]);
    expect(box.calls.filter((c) => c.startsWith("POST /setup-api/coding-agent/stop"))).toEqual([]);
  }, 60_000);

  it("hands --provider and --model to the run and records what each run was billed to", async () => {
    const box = fakeBox(tmp, { solve: solveFromFixtures });
    const picked = await codingSet.run(ctxFor(box.client, { tasks: "js-bugfix", provider: "clawbox-ai", model: "some-model" }));
    expect(picked.details.tasks[0]).toMatchObject({ accepted: true, provider: "clawbox-ai", model: "some-model" });
    const plain = await codingSet.run(ctxFor(box.client, { tasks: "js-bugfix" }));
    expect(plain.details.tasks[0]).toMatchObject({ provider: "box-default", model: "box-model" });
    const md = codingSetMarkdown({ box: {}, startedAt: "t", codingSet: codingSetSection([picked.details], "x") });
    expect(md).toContain("model clawbox-ai/some-model.");
  });

  it("stops a run at the deadline: not accepted, still recorded", async () => {
    const box = fakeBox(tmp, { pollsUntilDone: Infinity });
    const r = await codingSet.run(ctxFor(box.client, { tasks: "js-bugfix" }, { deadlineMs: 0 }));
    expect(r.details.tasks[0]).toMatchObject({ id: "js-bugfix", accepted: false, timedOut: true, stoppedByBench: true, status: "stopped", checkPassed: false });
    expect(r.details.summary.timedOut).toBe(1);
    expect(box.calls).toContain("POST /setup-api/coding-agent/stop");
    expect([...box.runs.values()].every((x) => x.status !== "running")).toBe(true);
    expect(fs.readdirSync(tmp)).toEqual([]);
  }, 60_000);

  it("gives up on a run that never leaves the queue: stopped, not accepted", async () => {
    const box = fakeBox(tmp, { queued: true });
    const r = await codingSet.run(ctxFor(box.client, { tasks: "js-bugfix" }, { deadlineMs: 0 }));
    expect(r.details.tasks[0]).toMatchObject({ accepted: false, stoppedByBench: true, status: "stopped" });
    expect(r.details.tasks[0].error).toMatch(/still queued after 0 s/);
    expect(box.calls).toContain("POST /setup-api/coding-agent/stop");
    expect(fs.readdirSync(tmp)).toEqual([]);
  }, 60_000);

  it("stops the run before judging when polling fails five times in a row", async () => {
    const box = fakeBox(tmp, { pollThrows: true });
    const r = await codingSet.run(ctxFor(box.client, { tasks: "js-bugfix" }));
    const t = r.details.tasks[0];
    expect(t).toMatchObject({ accepted: false, stoppedByBench: true, status: "stopped" });
    expect(t.error).toMatch(/polling failed five times in a row/);
    // The stop came before the check read the folder.
    expect(box.calls.filter((c) => c.startsWith("GET /setup-api/coding-agent/runs?id=")).length).toBeGreaterThanOrEqual(5);
    expect([...box.runs.values()].every((x) => x.status === "stopped")).toBe(true);
  }, 60_000);

  it("finds and stops a run whose start answer was lost", async () => {
    const box = fakeBox(tmp, { startLost: true });
    const r = await codingSet.run(ctxFor(box.client, { tasks: "js-bugfix" }));
    expect(r.details.tasks[0]).toMatchObject({ accepted: false, status: "not_started" });
    expect(r.details.tasks[0].error).toMatch(/start request failed: 0 Runtime\.evaluate timed out/);
    expect([...box.runs.values()].map((x) => x.status)).toEqual(["stopped"]);
    expect(fs.readdirSync(tmp)).toEqual([]);
  });

  it("stops the review pass of a run whose start answer was lost before removing its folder", async () => {
    // The run already finished when recovery reads it; its review pass is still editing the folder.
    const box = fakeBox(tmp, { startLost: true, reviewPass: true, onStart: (run, runs) => {
      run.status = "completed";
      runs.set(`${run.id}-review`, { id: `${run.id}-review`, dir: run.dir, polls: 0, status: "running", startedAt: 1_100_000, reviewOf: run.id });
    } });
    const r = await codingSet.run(ctxFor(box.client, { tasks: "js-bugfix" }));
    expect(r.details.tasks[0]).toMatchObject({ accepted: false, status: "not_started" });
    expect(Object.fromEntries([...box.runs.values()].map((x) => [x.id, x.status]))).toEqual({ "run-00000001": "completed", "run-00000001-review": "stopped" });
    expect(fs.readdirSync(tmp)).toEqual([]);
  });

  it("Ctrl-C while a start request is unanswered and no run is found keeps the folder", async () => {
    let afterInterrupt: string[] = [];
    // The interrupt comes before the box has written the record.
    const box = fakeBox(tmp, { onStart: async (run, runs) => {
      runs.delete(run.id);
      await codingSet.interruptLive(box.client);
      afterInterrupt = fs.readdirSync(tmp);
      runs.set(run.id, run);
    } });
    await codingSet.run(ctxFor(box.client, { tasks: "js-bugfix" }));
    // No id known and none found: an empty stop list confirms nothing, the folder stays.
    expect(afterInterrupt).toEqual([expect.stringMatching(/^clawbox-bench-\d+-js-bugfix$/)]);
  }, 60_000);

  it("Ctrl-C while a start request is unanswered stops the run the box already made", async () => {
    const box = fakeBox(tmp, { onStart: async () => { await codingSet.interruptLive(box.client); } });
    await codingSet.run(ctxFor(box.client, { tasks: "js-bugfix" }));
    expect([...box.runs.values()].map((x) => x.status)).toEqual(["stopped"]);
  }, 60_000);

  it("Ctrl-C closes admission: no worker starts another task", async () => {
    let interrupted = false;
    const box = fakeBox(tmp, { pollsUntilDone: 1, onStart: async () => {
      if (interrupted) return;
      interrupted = true;
      await codingSet.interruptLive(box.client);
    } });
    const r = await codingSet.run(ctxFor(box.client, { tasks: "js-bugfix,py-bugfix,docs-only" }));
    expect(box.calls.filter((c) => c === "POST /setup-api/coding-agent/run")).toHaveLength(1);
    expect(r.details.tasks.map((x: { id: string }) => x.id)).toEqual(["js-bugfix"]);
    // A later set admits again.
    const again = await codingSet.run(ctxFor(box.client, { tasks: "py-bugfix" }));
    expect(again.details.tasks.map((x: { id: string }) => x.id)).toEqual(["py-bugfix"]);
  }, 60_000);

  it("keeps the folder of a lost start with no run found yet, and Ctrl-C stops the run the box makes later", async () => {
    let late: FakeRun | undefined;
    const box = fakeBox(tmp, { startLost: true, onStart: (run, runs) => { late = run; runs.delete(run.id); } });
    const r = await codingSet.run(ctxFor(box.client, { tasks: "js-bugfix" }));
    expect(r.details.tasks[0]).toMatchObject({ accepted: false, status: "not_started" });
    expect(r.details.tasks[0].error).toMatch(/start request failed: .*; no run found for it yet, folder kept: /);
    expect(fs.readdirSync(tmp)).toEqual([expect.stringMatching(/^clawbox-bench-\d+-js-bugfix$/)]);
    // The box writes the record after all: Ctrl-C finds it and stops it; confirmed, the folder goes.
    box.runs.set(late!.id, late!);
    await codingSet.interruptLive(box.client);
    expect(late!.status).toBe("stopped");
    expect(fs.readdirSync(tmp)).toEqual([]);
  }, 60_000);

  it("never accepts a run the bench had to stop, even when the folder looks right", async () => {
    const box = fakeBox(tmp, { pauses: true, solve: solveFromFixtures });
    const r = await codingSet.run(ctxFor(box.client, { tasks: "js-bugfix" }));
    expect(r.details.tasks[0]).toMatchObject({ checkPassed: true, accepted: false, stoppedByBench: true, status: "stopped" });
    expect(r.details.tasks[0].error).toMatch(/paused/);
  }, 60_000);

  it("records a refused start and keeps going", async () => {
    const box = fakeBox(tmp, { refuse: true });
    const r = await codingSet.run(ctxFor(box.client, { tasks: "js-bugfix,py-bugfix" }));
    expect(r.details.tasks.map((x: { status: string; accepted: boolean }) => [x.status, x.accepted])).toEqual([["not_started", false], ["not_started", false]]);
    expect(r.details.tasks[0].error).toMatch(/409 \(busy\) a run is already going/);
    expect(fs.readdirSync(tmp)).toEqual([]);
  });

  it("runs in parallel only up to the box's maxParallelRuns", async () => {
    const box = fakeBox(tmp, { maxParallelRuns: 2, pollsUntilDone: 3 });
    const r = await codingSet.run(ctxFor(box.client, { tasks: "js-bugfix,py-bugfix,docs-only,web-page", parallel: 8 }));
    expect(r.details.parallel).toBe(2);
    expect(box.maxInFlight()).toBe(2);
    expect(r.details.tasks).toHaveLength(4);
    expect(fs.readdirSync(tmp)).toEqual([]);
  }, 60_000);

  it("waits for the review pass before judging, and counts its tokens", async () => {
    const box = fakeBox(tmp, { reviewPass: true, solve: solveFromFixtures });
    const r = await codingSet.run(ctxFor(box.client, { tasks: "py-bugfix" }));
    const t = r.details.tasks[0];
    expect(t.accepted).toBe(true);
    expect(t.reviewRun).toMatchObject({ id: "run-00000001-review", status: "completed", wallMs: 42_000 });
    expect(t.totalTokens).toBe(2000);
    expect(r.details.reviewPass).toBe(true);
  }, 60_000);

  it("never accepts a task whose review pass the bench stopped at its deadline", async () => {
    const box = fakeBox(tmp, { reviewPass: true, solve: solveFromFixtures });
    const r = await codingSet.run(ctxFor(box.client, { tasks: "py-bugfix" }, { reviewDeadlineMs: -1 }));
    const t = r.details.tasks[0];
    expect(t).toMatchObject({ checkPassed: true, accepted: false, stoppedByBench: false, reviewStoppedByBench: true });
    expect(t.reviewRun).toMatchObject({ id: "run-00000001-review", status: "stopped" });
    expect(t.error).toMatch(/the review pass was stopped at its 0 s deadline/);
    expect(box.calls).toContain("POST /setup-api/coding-agent/stop");
    expect(fs.readdirSync(tmp)).toEqual([]);
  }, 60_000);

  it("neither judges nor removes a folder whose run the bench could not confirm stopped", async () => {
    const box = fakeBox(tmp, { pollsUntilDone: Infinity, stopThrows: true });
    const r = await codingSet.run(ctxFor(box.client, { tasks: "js-bugfix" }, { deadlineMs: 0 }));
    const t = r.details.tasks[0];
    expect(t).toMatchObject({ accepted: false, checkPassed: null, filesChanged: null, timedOut: true, stoppedByBench: true, status: "running" });
    expect(t.error).toMatch(/deadline; the run did not confirm it stopped \(running\): not judged, folder kept: .*clawbox-bench-\d+-js-bugfix$/);
    expect(fs.readdirSync(tmp)).toEqual([expect.stringMatching(/^clawbox-bench-\d+-js-bugfix$/)]);
  }, 60_000);

  it("keeps the folder of a run whose start answer was lost and whose stop is not confirmed", async () => {
    const box = fakeBox(tmp, { startLost: true, stopThrows: true });
    const r = await codingSet.run(ctxFor(box.client, { tasks: "js-bugfix" }));
    expect(r.details.tasks[0]).toMatchObject({ accepted: false, status: "not_started" });
    expect(r.details.tasks[0].error).toMatch(/start request failed: .*; run run-00000001 did not confirm it stopped \(no record\), folder kept: /);
    expect(fs.readdirSync(tmp)).toEqual([expect.stringMatching(/^clawbox-bench-\d+-js-bugfix$/)]);
  });

  describe("a run held to acceptance checks (TASK-3451)", () => {
    const LIST = (state: string, extra: Record<string, unknown> = {}) => ({ state, given: false, minFiles: 3, checks: [{ id: "c1" }, { id: "c2" }, { id: "c3" }], results: [], rounds: 0, fixRounds: 0, ...extra });
    const RESULTS = (c3: string) => [{ id: "c1", result: "pass" }, { id: "c2", result: "pass" }, { id: "c3", result: c3 }];
    const runsPolls = (box: ReturnType<typeof fakeBox>, id: string) => box.calls.filter((c) => c === `GET /setup-api/coding-agent/runs?id=${id}`).length;

    it("is not settled at 'completed' while its checker is still to come: the check runs after 'passed', the checker's cost in the totals", async () => {
      const box = fakeBox(tmp, { pollsUntilDone: 1, chain: [
        { acceptance: LIST("ready"), chainOpen: true },
        { acceptance: LIST("checking", { checkerRunId: "run-checker1" }), checker: { id: "run-checker1", status: "running" } },
        // The fix lands while the chain is still going: only a bench that waits judges it.
        { acceptance: LIST("passed", { rounds: 1, results: RESULTS("unverified"), checkerRunId: "run-checker1" }), checker: { id: "run-checker1", status: "completed" }, chainOpen: false, solve: solveFromFixtures },
      ] });
      const r = await codingSet.run(ctxFor(box.client, { tasks: "js-bugfix" }));
      const t = r.details!.tasks[0];
      expect(t).toMatchObject({ accepted: true, status: "completed", totalTokens: 2000, totalWallMs: 84_000 });
      expect(t.acceptance).toEqual({ state: "passed", given: false, checks: 3, pass: 2, fail: 0, unverified: 1, rounds: 1, fixRounds: 0, checkerRunIds: ["run-checker1"], checkerTokens: 1000, checkerWallMs: 42_000 });
      expect(runsPolls(box, "run-00000001")).toBeGreaterThanOrEqual(3);
      expect(r.details!.summary).toMatchObject({ tasksChecked: 1, checksFailedAtEnd: 0, acceptanceFixRounds: 0, totalTokens: 2000 });
      expect(box.calls.filter((c) => c.startsWith("POST /setup-api/coding-agent/stop"))).toEqual([]);
      expect(fs.readdirSync(tmp)).toEqual([]);
    }, 60_000);

    it("follows a fix round — back to running — to a failed list for good: one row, gave_up, the fix round and the failed check on it", async () => {
      const box = fakeBox(tmp, { pollsUntilDone: 1, chain: [
        { acceptance: LIST("checking", { checkerRunId: "run-checker1" }), chainOpen: true, checker: { id: "run-checker1", status: "running" } },
        { status: "running", acceptance: LIST("fixing", { rounds: 1, fixRounds: 1, results: RESULTS("fail") }), checker: { id: "run-checker1", status: "completed" } },
        { status: "completed", acceptance: LIST("checking", { rounds: 1, fixRounds: 1, checkerRunId: "run-checker2" }), checker: { id: "run-checker2", status: "running" } },
        { status: "gave_up", acceptance: LIST("failed", { rounds: 2, fixRounds: 1, results: RESULTS("fail"), checkerRunId: "run-checker2" }), checker: { id: "run-checker2", status: "completed" }, chainOpen: false },
      ] });
      const r = await codingSet.run(ctxFor(box.client, { tasks: "js-bugfix" }));
      expect(r.details!.tasks).toHaveLength(1);
      const t = r.details!.tasks[0];
      expect(t).toMatchObject({ status: "gave_up", accepted: false, totalTokens: 3000 });
      expect(t.acceptance).toMatchObject({ state: "failed", rounds: 2, fixRounds: 1, fail: 1, checkerRunIds: expect.arrayContaining(["run-checker1", "run-checker2"]) });
      expect(r.details!.summary).toMatchObject({ tasksChecked: 1, checksFailedAtEnd: 1, acceptanceFixRounds: 1 });
      expect(fs.readdirSync(tmp)).toEqual([]);
    }, 60_000);

    it("settles a run below the size at once, as today: no checker comes", async () => {
      const box = fakeBox(tmp, { pollsUntilDone: 1, solve: solveFromFixtures, chain: [{ acceptance: LIST("ready"), chainOpen: false }] });
      const r = await codingSet.run(ctxFor(box.client, { tasks: "js-bugfix" }));
      const t = r.details!.tasks[0];
      expect(runsPolls(box, "run-00000001")).toBe(1);
      expect(t).toMatchObject({ accepted: true, status: "completed", totalTokens: 1000, totalWallMs: 42_000 });
      expect(t.acceptance).toMatchObject({ state: "ready", checks: 3, rounds: 0, checkerRunIds: [], checkerTokens: null });
      expect(r.details!.summary).toMatchObject({ tasksChecked: 0, checksFailedAtEnd: 0, acceptanceFixRounds: 0 });
    }, 60_000);

    it("gives today's row and summary exactly for a run with no acceptance record, whatever chainOpen says", async () => {
      const plain = fakeBox(tmp, { pollsUntilDone: 1, solve: solveFromFixtures });
      const before = (await codingSet.run(ctxFor(plain.client, { tasks: "js-bugfix" }))).details!;
      const open = fakeBox(tmp, { pollsUntilDone: 1, solve: solveFromFixtures, chain: [{ chainOpen: true }] });
      const after = (await codingSet.run(ctxFor(open.client, { tasks: "js-bugfix" }))).details!;
      // The check's own clock aside, which no two runs share.
      const untimed = (rows: { checkMs: unknown }[]) => rows.map((x) => ({ ...x, checkMs: 0 }));
      expect(untimed(after.tasks)).toEqual(untimed(before.tasks));
      expect(after.tasks[0]).not.toHaveProperty("acceptance");
      expect(after.summary).toEqual(before.summary);
      expect(Object.keys(after.summary)).not.toContain("tasksChecked");
      expect(runsPolls(open, "run-00000001")).toBe(1);
    }, 60_000);

    it("stops the run and its checker at the deadline during the check: not accepted, the folder judged only once both ended", async () => {
      const box = fakeBox(tmp, { pollsUntilDone: 1, solve: solveFromFixtures, chain: [
        { acceptance: LIST("checking", { checkerRunId: "run-checker1" }), chainOpen: true, checker: { id: "run-checker1", status: "running" } },
      ] });
      const r = await codingSet.run(ctxFor(box.client, { tasks: "js-bugfix" }, { deadlineMs: 0, sleep: () => new Promise((res) => setTimeout(res, 2)) }));
      const t = r.details!.tasks[0];
      expect(t).toMatchObject({ accepted: false, timedOut: true, stoppedByBench: true });
      expect(box.runs.get("run-checker1")?.status).toBe("stopped");
      expect(box.calls).toContain("POST /setup-api/coding-agent/stop");
      // The checker's stop is confirmed (read back) before anything else reads the folder.
      const stopAt = box.calls.lastIndexOf("GET /setup-api/coding-agent/runs?id=run-checker1");
      expect(stopAt).toBeGreaterThan(-1);
      expect(t.acceptance).toMatchObject({ state: "checking", checkerRunIds: ["run-checker1"] });
      expect(fs.readdirSync(tmp)).toEqual([]);
    }, 60_000);
  });

  describe("the bench never deletes a folder under a checker, nor reports a cost it knows is incomplete (TASK-3451)", () => {
    const LIST = (state: string, extra: Record<string, unknown> = {}) => ({ state, given: true, minFiles: 3, checks: [{ id: "c1" }], results: [], rounds: 0, fixRounds: 0, ...extra });

    it("Ctrl-C during the wait for a checker stops the checker too before the folder goes", async () => {
      const box = fakeBox(tmp, { pollsUntilDone: 1, chain: [{ acceptance: LIST("checking", { checkerRunId: "run-checker1" }), chainOpen: true, checker: { id: "run-checker1", status: "running" } }] });
      let polls = 0;
      let checkerAtRemoval: string | undefined;
      const sleep = async () => {
        if (++polls === 3) {
          await codingSet.interruptLive(box.client);
          checkerAtRemoval = box.runs.get("run-checker1")?.status;
          // The run's chain ends: the bench goes on, as a direct call does.
          const main = box.runs.get("run-00000001");
          if (main) main.chainOpen = false;
        }
      };
      await codingSet.run(ctxFor(box.client, { tasks: "js-bugfix" }, { sleep }));
      expect(checkerAtRemoval).toBe("stopped");
    }, 60_000);

    it("reports the cost unknown — never complete — when the run list cannot be read, and keeps the folder", async () => {
      const box = fakeBox(tmp, { pollsUntilDone: 1, listFails: true, solve: solveFromFixtures, chain: [
        { acceptance: LIST("passed", { rounds: 1, results: [{ id: "c1", result: "pass" }], checkerRunId: "run-checker1" }), chainOpen: false, checker: { id: "run-checker1", status: "completed" } },
      ] });
      const r = await codingSet.run(ctxFor(box.client, { tasks: "js-bugfix" }));
      const t = r.details!.tasks[0];
      expect(t.totalTokens).toBeNull();
      expect(t.totalWallMs).toBeNull();
      expect(t.acceptance).toMatchObject({ state: "passed", checkerRunIds: null, checkerTokens: null });
      expect(r.details!.summary.tokensKnownFor).toBe(0);
      expect(fs.readdirSync(tmp)).toEqual([expect.stringMatching(/^clawbox-bench-\d+-js-bugfix$/)]);
    }, 60_000);

    it("reports the cost unknown when the run list cannot be read after the bench stopped the run", async () => {
      const box = fakeBox(tmp, { pollsUntilDone: 1, listFails: true, chain: [
        { acceptance: LIST("checking", { checkerRunId: "run-checker1" }), chainOpen: true, checker: { id: "run-checker1", status: "running" } },
      ] });
      const r = await codingSet.run(ctxFor(box.client, { tasks: "js-bugfix" }, { deadlineMs: 0, sleep: () => new Promise((res) => setTimeout(res, 2)) }));
      const t = r.details!.tasks[0];
      expect(t.error).toMatch(/its review pass and acceptance checkers could not be listed: not judged, folder kept/);
      expect(t.totalTokens).toBeNull();
      expect(t.totalWallMs).toBeNull();
      expect(t.acceptance).toMatchObject({ checkerRunIds: null, checkerTokens: null });
      expect(fs.readdirSync(tmp)).toEqual([expect.stringMatching(/^clawbox-bench-\d+-js-bugfix$/)]);
    }, 60_000);

    it("Ctrl-C stops a checker the chain starts after the parent's stop, and keeps the folder until the chain is over", async () => {
      const box = fakeBox(tmp, { pollsUntilDone: 1, stopKeepsChainOpen: true, chain: [{ acceptance: LIST("ready"), chainOpen: true }], onStop: (r, runs) => {
        // The parent's chain reaches the acceptance start after the run list was read.
        if (r?.id === "run-00000001" && !runs.has("run-checker9")) runs.set("run-checker9", { id: "run-checker9", dir: r.dir, polls: 0, status: "running", startedAt: 1_200_000, acceptanceOf: r.id });
      } });
      let polls = 0;
      let checkerAtRemoval: string | undefined;
      let folderWhileOpen: string[] = [];
      let folderAfter: string[] = [];
      const sleep = async () => {
        if (++polls === 3) {
          const interrupted = codingSet.interruptLive(box.client);
          // The checker is stopped, and its settle has not closed the chain yet:
          // a few of the interrupt's chain polls later, the folder is still there.
          for (let i = 0; i < 400 && box.runs.get("run-checker9")?.status !== "stopped"; i++) await new Promise((res) => setTimeout(res, 25));
          await new Promise((res) => setTimeout(res, 800));
          folderWhileOpen = fs.readdirSync(tmp);
          const main = box.runs.get("run-00000001");
          if (main) main.chainOpen = false;
          await interrupted;
          checkerAtRemoval = box.runs.get("run-checker9")?.status;
          folderAfter = fs.readdirSync(tmp);
        }
        await new Promise((res) => setTimeout(res, 2));
      };
      // Bounded: on a bench that missed the checker, its chain never closes.
      await codingSet.run(ctxFor(box.client, { tasks: "js-bugfix" }, { sleep, deadlineMs: 3_000 }));
      expect(checkerAtRemoval).toBe("stopped");
      expect(folderWhileOpen).toEqual([expect.stringMatching(/^clawbox-bench-\d+-js-bugfix$/)]);
      expect(folderAfter).toEqual([]);
    }, 60_000);

    it("reports the cost unknown when the bench gives a run up before its follow-ups were read", async () => {
      const box = fakeBox(tmp, { pollThrows: true, stopThrows: true, onStart: (r) => { r.acceptance = LIST("ready"); } });
      const r = await codingSet.run(ctxFor(box.client, { tasks: "js-bugfix" }));
      const t = r.details!.tasks[0];
      expect(t.error).toMatch(/not judged, folder kept/);
      expect(t.totalTokens).toBeNull();
      expect(t.acceptance).toMatchObject({ checkerRunIds: null });
    }, 60_000);

    it("stops the checker of a run whose start answer was lost before the folder goes", async () => {
      const box = fakeBox(tmp, { startLost: true, onStart: (run, runs) => {
        Object.assign(run, { status: "completed", acceptance: LIST("checking", { checkerRunId: "run-checker8" }), chainOpen: true });
        runs.set("run-checker8", { id: "run-checker8", dir: run.dir, polls: 0, status: "running", startedAt: 1_200_000, acceptanceOf: run.id });
      } });
      const r = await codingSet.run(ctxFor(box.client, { tasks: "js-bugfix" }));
      expect(r.details!.tasks[0]).toMatchObject({ status: "not_started" });
      expect(box.runs.get("run-checker8")?.status).toBe("stopped");
      expect(fs.readdirSync(tmp)).toEqual([]);
    }, 60_000);

    it("never judges, nor removes, a folder whose chain is still open after the deadline's stops: a checker still settling", async () => {
      const box = fakeBox(tmp, { pollsUntilDone: 1, chain: [
        // The checker has ended; its settle is still deciding (a fix round may follow).
        { acceptance: LIST("checking", { checkerRunId: "run-checker7" }), chainOpen: true, checker: { id: "run-checker7", status: "completed" } },
      ] });
      const r = await codingSet.run(ctxFor(box.client, { tasks: "js-bugfix" }, { deadlineMs: 0, chainWaitMs: 50, sleep: () => new Promise((res) => setTimeout(res, 2)) }));
      const t = r.details!.tasks[0];
      expect(t).toMatchObject({ accepted: false, timedOut: true, checkPassed: null });
      expect(t.error).toMatch(/chain was still going: not judged, folder kept/);
      expect(fs.readdirSync(tmp)).toEqual([expect.stringMatching(/^clawbox-bench-\d+-js-bugfix$/)]);
    }, 60_000);

    it("reports the record that closed the chain after the bench's stops, and stops a fix round a settle resumed after them", async () => {
      // (a) Stopping the checker settles the chain: its record says so, and the row reports that record.
      const closing = fakeBox(tmp, { pollsUntilDone: 1, onStop: (r, runs) => {
        const parent = runs.get("run-00000001");
        if (r?.id === "run-checker1" && parent) parent.acceptance = LIST("unchecked", { checkerRunId: "run-checker1" });
      }, chain: [
        { acceptance: LIST("checking", { checkerRunId: "run-checker1" }), chainOpen: true, checker: { id: "run-checker1", status: "running" } },
      ] });
      const closed = await codingSet.run(ctxFor(closing.client, { tasks: "js-bugfix" }, { deadlineMs: 0, sleep: () => new Promise((res) => setTimeout(res, 2)) }));
      expect(closed.details!.tasks[0]).toMatchObject({ stoppedByBench: true, acceptance: { state: "unchecked" } });
      fs.rmSync(tmp, { recursive: true, force: true });
      fs.mkdirSync(tmp, { recursive: true });

      // (b) The checker had ended; its settle resumes the builder after the bench
      // read the parent `completed` (a stop on a finished run does nothing). The
      // box's chainOpen does not count a builder back at work: it reads false.
      const box = fakeBox(tmp, { pollsUntilDone: 1, chain: [
        { acceptance: LIST("checking", { checkerRunId: "run-checker7" }), chainOpen: true, checker: { id: "run-checker7", status: "completed" } },
      ] });
      const sleep = async () => {
        const parent = box.runs.get("run-00000001");
        if (parent?.status === "completed" && box.calls.includes("POST /setup-api/coding-agent/stop")) Object.assign(parent, { status: "running", chainOpen: false });
        await new Promise((res) => setTimeout(res, 2));
      };
      const r = await codingSet.run(ctxFor(box.client, { tasks: "js-bugfix" }, { deadlineMs: 0, chainWaitMs: 50, sleep }));
      expect(r.details!.tasks[0].error).toMatch(/chain was still going: not judged, folder kept/);
      expect(box.runs.get("run-00000001")?.status).toBe("stopped");
      expect(fs.readdirSync(tmp)).toEqual([expect.stringMatching(/^clawbox-bench-\d+-js-bugfix$/)]);
    }, 60_000);

    it("keeps the checker's cost on a row whose checker did not confirm its stop", async () => {
      const box = fakeBox(tmp, { pollsUntilDone: 1, checkerIgnoresStop: true, chain: [
        { acceptance: LIST("checking", { checkerRunId: "run-checker1" }), chainOpen: true, checker: { id: "run-checker1", status: "running" } },
      ] });
      const r = await codingSet.run(ctxFor(box.client, { tasks: "js-bugfix" }, { deadlineMs: 0, sleep: () => new Promise((res) => setTimeout(res, 2)) }));
      const t = r.details!.tasks[0];
      expect(t.error).toMatch(/the acceptance checker did not confirm it stopped \(running\): not judged, folder kept/);
      expect(t.totalTokens).toBe(2000);
      expect(t.acceptance).toMatchObject({ checkerRunIds: ["run-checker1"], checkerTokens: 1000 });
      expect(fs.readdirSync(tmp)).toEqual([expect.stringMatching(/^clawbox-bench-\d+-js-bugfix$/)]);
    }, 60_000);
  });

  it("is skipped when the coding agent is off", async () => {
    const client = { mode: "token", http: async () => answer(200, { enabled: false }) };
    const r = await codingSet.run(ctxFor(client, {}));
    expect(r.skipped).toMatch(/switched off/);
  });
});
