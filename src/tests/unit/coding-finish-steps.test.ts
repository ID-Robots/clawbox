/**
 * Finish steps, the pure half and detection (src/lib/coding-finish-steps.ts,
 * src/lib/coding-finish-steps-detect.ts): which steps a project folder answers
 * to, stack by stack; how the owner's edits merge with them; who may change
 * what; how a step is limited to the run's own change; and the advisory
 * record a round leaves (TASK-3760).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { execFileSync } from "child_process";
import fs from "fs";
import os from "os";
import path from "path";
import {
  applyProjectFinishStepsPatch,
  finishStepsRecord,
  GIT_IDENTITY_STEP_ID,
  MAX_CUSTOM_FINISH_STEPS,
  MAX_FINISH_STEP_EDITS,
  MAX_SCOPED_FILES,
  parseFinishStepsRecord,
  parseProjectFinishSteps,
  planFinishSteps,
  readProjectFinishStepsPatch,
  scopedPassReason,
  scopeFinishStep,
  type DetectedFinishStep,
  type FinishStepOutcome,
} from "@/lib/coding-finish-steps";
import { detectFinishSteps, makeTargets } from "@/lib/coding-finish-steps-detect";

// One test starts a real python3 under a loaded CI runner: both ceilings.
vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });

let dir: string;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "finish-steps-"));
});

afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

function write(files: Record<string, string>): void {
  for (const [name, body] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
    fs.writeFileSync(path.join(dir, name), body);
  }
}

const pkg = (scripts: Record<string, string>, extra: Record<string, unknown> = {}) => JSON.stringify({ name: "app", scripts, ...extra });
const ids = (steps: DetectedFinishStep[]) => steps.map((s) => s.id);
const commands = (steps: DetectedFinishStep[]) => steps.map((s) => s.command);

describe("detection, per stack", () => {
  it("finds nothing in a folder that answers to nothing — no steps, today's behaviour", async () => {
    write({ "README.md": "# hi", "index.html": "<html></html>", "package.json": pkg({ start: "node ." }) });
    expect(await detectFinishSteps(dir)).toEqual([]);
    expect(await detectFinishSteps(path.join(dir, "missing"))).toEqual([]);
  });

  it("package.json through npm: lint, then tests, then typecheck and build", async () => {
    write({ "package.json": pkg({ build: "tsc -p .", lint: "eslint .", typecheck: "tsc --noEmit", test: "vitest run" }), "package-lock.json": "{}" });
    const steps = await detectFinishSteps(dir);
    expect(ids(steps)).toEqual(["node-lint", "node-test", "node-typecheck", "node-build"]);
    expect(commands(steps)).toEqual(["npm run lint", "npm test", "npm run typecheck", "npm run build"]);
    expect(steps.map((s) => s.phase)).toEqual(["lint", "test", "build", "build"]);
    expect(steps.every((s) => s.tool === "npm")).toBe(true);
    // eslint and vitest are limited to a run's changed files; a typecheck and a build cannot be.
    expect(steps.map((s) => s.scope ?? null)).toEqual(["eslint", "vitest", null, null]);
  });

  it("limits a lint script only when it is eslint or next lint, and a test script only for a runner it knows", async () => {
    write({ "package.json": pkg({ lint: "next lint", test: "jest --ci" }) });
    expect((await detectFinishSteps(dir)).map((s) => s.scope ?? null)).toEqual(["eslint", "jest"]);
    write({ "package.json": pkg({ lint: "biome check .", test: "mocha" }) });
    expect((await detectFinishSteps(dir)).map((s) => s.scope ?? null)).toEqual([null, null]);
  });

  it("leaves a script unscoped when the scoped command would drop its options, paths or other commands", async () => {
    for (const [lint, test] of [
      ["eslint . --max-warnings=0", "vitest run --config config/vitest.unit.ts"],
      ["next lint --dir src", "jest --config jest.ci.js"],
      ["eslint src", "bun test --preload ./setup.ts"],
      ["eslint . && prettier --check .", "vitest run src/unit"],
    ]) {
      write({ "package.json": pkg({ lint, test }) });
      expect((await detectFinishSteps(dir)).map((s) => s.scope ?? null)).toEqual([null, null]);
    }
    write({ "package.json": pkg({ lint: "npx eslint .", test: "bun test" }) });
    expect((await detectFinishSteps(dir)).map((s) => s.scope ?? null)).toEqual(["eslint", "bun-test"]);
  });

  it("reads `run` beside eslint as the path it lints, so that script is left unscoped; beside vitest it is the subcommand", async () => {
    write({ "package.json": pkg({ lint: "eslint run", test: "vitest run" }) });
    expect((await detectFinishSteps(dir)).map((s) => s.scope ?? null)).toEqual([null, "vitest"]);
  });

  it("reads a package.json past 64 KB whole, and none past 1 MB", async () => {
    write({ "package.json": pkg({ lint: "eslint ." }, { description: "x".repeat(70_000) }) });
    expect(ids(await detectFinishSteps(dir))).toEqual(["node-lint"]);
    write({ "package.json": pkg({ lint: "eslint ." }, { description: "x".repeat(1_100_000) }) });
    expect(await detectFinishSteps(dir)).toEqual([]);
  });

  it("package.json through bun when the project is locked with bun; npm's placeholder test is no test", async () => {
    write({ "package.json": pkg({ lint: "eslint .", test: "echo \"Error: no test specified\" && exit 1" }), "bun.lock": "" });
    const steps = await detectFinishSteps(dir);
    expect(commands(steps)).toEqual(["bun run lint"]);
    expect(steps[0].tool).toBe("bun");
  });

  it("a Makefile's lint / test / check targets stand in for the other stacks' lint and tests", async () => {
    write({
      Makefile: "LINT := ruff\n.PHONY: lint test check\nlint:\n\truff check .\ntest: build\n\tpython3 -m unittest\ncheck:\n\tmake test\n",
      "package.json": pkg({ lint: "eslint .", test: "vitest run", build: "vite build" }),
      "pyproject.toml": "[tool.ruff]\nline-length = 100\n",
    });
    const steps = await detectFinishSteps(dir);
    expect(ids(steps)).toEqual(["make-lint", "make-test", "node-build", "make-check"]);
    expect(steps.find((s) => s.id === "make-test")?.tool).toBe("make");
  });

  it("reads a Makefile's rules, not its variables", () => {
    expect([...makeTargets("lint := x\ntest ?= y\ncheck:\n\ttrue\n")]).toEqual(["check"]);
    // A rule with several targets defines each of them; a double-colon rule is a rule; `::=` is a variable.
    expect([...makeTargets("lint check: deps\n\truff check .\ntest::\n\tmake -C t\nlint ::= x\n.PHONY: lint check test\n")].sort()).toEqual(["check", "lint", "test"]);
    expect([...makeTargets("lint ::= ruff\nCHECK = a:b\n\tlint: in a recipe\n")]).toEqual([]);
    // A line with no colon does not borrow one from the recipe line under it.
    expect([...makeTargets("include rules.mk\n\tlint: in a recipe\nendif\n\ttest: too\n")]).toEqual([]);
    expect([...makeTargets(`a${" ".repeat(60_000)}\ncheck:\n`)]).toEqual(["check"]);
  });

  it("Python: ruff where pyproject configures it, the unittest suite in tests/", async () => {
    write({ "pyproject.toml": "[project]\nname='x'\n\n[tool.ruff.lint]\nselect=['E']\n", "tests/test_calc.py": "import unittest\n" });
    const steps = await detectFinishSteps(dir);
    expect(ids(steps)).toEqual(["python-ruff", "python-unittest-tests"]);
    expect(commands(steps)).toEqual(["ruff check .", "python3 -m unittest discover -s tests"]);
    expect(steps.map((s) => s.tool)).toEqual(["ruff", "python3"]);
    expect(steps.map((s) => s.scope)).toEqual(["ruff", "unittest-tests"]);
  });

  it("Python: flake8 where setup.cfg configures it, and no linter where nothing does", async () => {
    write({ "setup.cfg": "[metadata]\nname = x\n\n[flake8]\nmax-line-length = 100\n", "test_app.py": "" });
    expect(ids(await detectFinishSteps(dir))).toEqual(["python-flake8", "python-unittest"]);
    fs.rmSync(path.join(dir, "setup.cfg"));
    expect(ids(await detectFinishSteps(dir))).toEqual(["python-unittest"]);
  });

  it("Cargo: fmt --check and clippy, then cargo test", async () => {
    write({ "Cargo.toml": "[package]\nname = \"x\"\n" });
    const steps = await detectFinishSteps(dir);
    expect(commands(steps)).toEqual(["cargo fmt --check", "cargo clippy", "cargo test"]);
    expect(steps.every((s) => s.tool === "cargo")).toBe(true);
  });

  it("Go: vet, then test", async () => {
    write({ "go.mod": "module example.com/x\n\ngo 1.22\n" });
    expect(commands(await detectFinishSteps(dir))).toEqual(["go vet ./...", "go test ./..."]);
  });
});

const detected: DetectedFinishStep[] = [
  { id: "node-build", name: "Build", command: "npm run build", phase: "build", tool: "npm" },
  { id: "node-test", name: "Tests", command: "npm test", phase: "test", tool: "npm" },
  { id: "node-lint", name: "Lint", command: "npm run lint", phase: "lint", tool: "npm" },
];

describe("the plan: detection and the owner's edits merged", () => {
  it("orders lint, tests, build; then custom steps; then the identity check when one is set", () => {
    const stored = parseProjectFinishSteps({
      steps: { "node-test": { command: "npm run test:ci" }, "node-build": { off: true } },
      custom: [{ id: "custom-smoke", name: "Smoke", command: "./smoke.sh" }],
    });
    const plan = planFinishSteps(detected, stored, { identity: "Ada <ada@example.com>" });
    expect(plan.map((s) => [s.id, s.command, s.enabled, s.source])).toEqual([
      ["node-lint", "npm run lint", true, "detected"],
      ["node-test", "npm run test:ci", true, "detected"],
      ["node-build", "npm run build", false, "detected"],
      ["custom-smoke", "./smoke.sh", true, "custom"],
      [GIT_IDENTITY_STEP_ID, "commits authored as Ada <ada@example.com>", true, "builtin"],
    ]);
    // An edited command remembers what was detected, and is run as given.
    expect(plan[1]).toMatchObject({ detectedCommand: "npm test", tool: null, scope: null });
  });

  it("carries a detected step's scope, and the project's mark that a step is cheap enough to run whole", () => {
    const plan = planFinishSteps([{ ...detected[2], scope: "eslint" }, detected[0]], parseProjectFinishSteps({ steps: { "node-build": { cheap: true } } }), { identity: null });
    expect(plan.map((s) => [s.id, s.scope, s.cheap])).toEqual([["node-lint", "eslint", false], ["node-build", null, true]]);
  });

  it("is empty for a project with nothing detected, no custom step and no identity", () => {
    expect(planFinishSteps([], parseProjectFinishSteps(null), { identity: null })).toEqual([]);
  });

  it("keeps at most 32 stored step changes per project", () => {
    const stored = parseProjectFinishSteps({ steps: Object.fromEntries(Array.from({ length: 40 }, (_, i) => [`step-${i}`, { off: true }])) });
    expect(Object.keys(stored.steps)).toHaveLength(MAX_FINISH_STEP_EDITS);
  });

  it("drops a stored command the box would not run, falling back to the detected one", () => {
    const stored = parseProjectFinishSteps({
      steps: { "node-test": { command: "npm test; pkill -f next-server" }, "BAD ID": { off: true } },
      custom: [{ id: "custom-x", name: "X", command: "killall node" }, { id: "nope", name: "Y", command: "true" }],
    });
    expect(stored.steps).toEqual({});
    expect(stored.custom).toEqual([]);
  });
});

describe("changing a project's steps", () => {
  it("lets anyone allowed switch a step off and on, and keeps commands for the owner", () => {
    expect(readProjectFinishStepsPatch({ project: "site", steps: { "node-build": { off: true } } }, false)).toEqual({ ok: true, patch: { steps: { "node-build": { off: true } } } });
    const edit = readProjectFinishStepsPatch({ steps: { "node-test": { command: "npm run test:ci" } } }, false);
    expect(edit).toMatchObject({ ok: false, ownerOnly: true });
    expect(readProjectFinishStepsPatch({ custom: [{ name: "Smoke", command: "./smoke.sh" }] }, false)).toMatchObject({ ok: false, ownerOnly: true });
    expect(readProjectFinishStepsPatch({ steps: { "node-test": { command: "npm run test:ci" } } }, true)).toEqual({ ok: true, patch: { steps: { "node-test": { command: "npm run test:ci" } } } });
    // Marking a step cheap makes the box run a whole build: the owner's alone.
    expect(readProjectFinishStepsPatch({ steps: { "node-build": { cheap: true } } }, false)).toMatchObject({ ok: false, ownerOnly: true });
    expect(readProjectFinishStepsPatch({ steps: { "node-build": { cheap: true } } }, true)).toEqual({ ok: true, patch: { steps: { "node-build": { cheap: true } } } });
  });

  it("refuses a command that kills by name, a multi-line command, a bad id and too many custom steps", () => {
    expect(readProjectFinishStepsPatch({ steps: { "node-test": { command: "pkill -f server" } } }, true)).toMatchObject({ ok: false, error: expect.stringMatching(/kills processes by name/) });
    expect(readProjectFinishStepsPatch({ custom: [{ name: "A", command: "true\nrm -rf x" }] }, true)).toMatchObject({ ok: false });
    expect(readProjectFinishStepsPatch({ steps: { "../x": { off: true } } }, true)).toMatchObject({ ok: false });
    const many = Array.from({ length: MAX_CUSTOM_FINISH_STEPS + 1 }, (_, i) => ({ name: `S${i}`, command: "true" }));
    expect(readProjectFinishStepsPatch({ custom: many }, true)).toMatchObject({ ok: false });
    expect(readProjectFinishStepsPatch({ steps: { [GIT_IDENTITY_STEP_ID]: { command: "true" } } }, true)).toMatchObject({ ok: false });
    expect(readProjectFinishStepsPatch({}, true)).toMatchObject({ ok: false });
  });

  it("applies an edit, a reset to the detected command, custom steps with stable ids and their switches", () => {
    let stored = parseProjectFinishSteps(null);
    stored = applyProjectFinishStepsPatch(stored, { steps: { "node-test": { command: "npm run test:ci" }, "node-build": { off: true } } });
    expect(stored.steps).toEqual({ "node-test": { command: "npm run test:ci" }, "node-build": { off: true } });
    stored = applyProjectFinishStepsPatch(stored, { custom: [{ name: "Smoke test", command: "./smoke.sh" }, { name: "Smoke test", command: "./smoke2.sh" }] });
    expect(stored.custom.map((c) => c.id)).toEqual(["custom-smoke-test", "custom-smoke-test-2"]);
    stored = applyProjectFinishStepsPatch(stored, { steps: { "custom-smoke-test-2": { off: true }, "node-test": { command: null }, "node-build": { off: false } } });
    expect(stored.steps).toEqual({});
    expect(stored.custom[1]).toMatchObject({ id: "custom-smoke-test-2", off: true });
    // A list given again keeps the ids it names; a step left out is gone.
    stored = applyProjectFinishStepsPatch(stored, { custom: [{ id: "custom-smoke-test-2", name: "Smoke 2", command: "./smoke2.sh" }] });
    expect(stored.custom).toEqual([{ id: "custom-smoke-test-2", name: "Smoke 2", command: "./smoke2.sh" }]);
    // The cheap mark is stored like the other changes, and goes when it is taken off.
    stored = applyProjectFinishStepsPatch(stored, { steps: { "node-typecheck": { cheap: true } } });
    expect(parseProjectFinishSteps(JSON.parse(JSON.stringify(stored))).steps).toEqual({ "node-typecheck": { cheap: true } });
    expect(applyProjectFinishStepsPatch(stored, { steps: { "node-typecheck": { cheap: false } } }).steps).toEqual({});
  });
});

const outcome = (o: Partial<FinishStepOutcome> & Pick<FinishStepOutcome, "result">): FinishStepOutcome => ({
  id: "node-test", name: "Tests", command: "npm test", reason: null, durationMs: 1200, output: "", ...o,
});

describe("the record: advisory, one round (TASK-3760)", () => {
  const red = outcome({ result: "fail", reason: "it exited 1", output: "FAIL src/a.test.ts > adds" });

  it("reads failed when a step failed, passed otherwise — a step not judged or skipped never fails the round", () => {
    expect(finishStepsRecord([outcome({ result: "pass" }), outcome({ id: "python-ruff", result: "not_judged", reason: "ruff is not installed on this box" }), outcome({ result: "skipped" })], 5))
      .toEqual({ verdict: "passed", steps: expect.any(Array), checkedAt: 5 });
    expect(finishStepsRecord([outcome({ result: "pass" }), red]).verdict).toBe("failed");
  });

  it("reads a stored record back — a step not judged included — and refuses one no surface can word", () => {
    const record = finishStepsRecord([red, outcome({ id: "node-build", result: "not_judged", reason: "it cannot be limited to the files the run changed" })], 9);
    expect(parseFinishStepsRecord(JSON.parse(JSON.stringify(record)))).toEqual(record);
    expect(parseFinishStepsRecord({ ...record, verdict: "maybe" })).toBeNull();
    expect(parseFinishStepsRecord(null)).toBeNull();
  });

  it("still reads a record written while a failing step was handed back: handed_back and needs_owner were a step that failed", () => {
    const old = { round: 2, handedBack: true, steps: [{ ...red }, { ...outcome({ id: "python-ruff", result: "skipped", reason: "ruff is not installed on this box" }) }], checkedAt: 3 };
    expect(parseFinishStepsRecord({ ...old, verdict: "needs_owner" })).toEqual({ verdict: "failed", steps: old.steps, checkedAt: 3 });
    expect(parseFinishStepsRecord({ ...old, verdict: "handed_back" })?.verdict).toBe("failed");
    expect(parseFinishStepsRecord({ ...old, verdict: "passed" })?.steps.map((s) => s.result)).toEqual(["fail", "skipped"]);
  });
});

describe("limited to the run's own change (TASK-3760)", () => {
  it("lints only the changed files of its kind, each one shell word that no file can turn into an option", () => {
    const changed = ["src/a.ts", "README.md", "src/it's.tsx", "-rf.js", "app.py"];
    expect(scopeFinishStep("eslint", changed)).toEqual({ command: "node_modules/.bin/eslint './src/a.ts' './src/it'\\''s.tsx' './-rf.js'", files: 3 });
    expect(scopeFinishStep("ruff", changed)).toEqual({ command: "ruff check --force-exclude './app.py'", files: 1 });
    expect(scopeFinishStep("flake8", ["README.md"])).toEqual({ result: "skipped", reason: "the run changed no Python files" });
  });

  it("runs only the tests related to the changed files, on two workers — never the whole suite", () => {
    expect(scopeFinishStep("vitest", ["src/lib/x.ts"])).toEqual({ command: "node_modules/.bin/vitest related --run --passWithNoTests --maxWorkers=2 './src/lib/x.ts'", files: 1 });
    expect(scopeFinishStep("jest", ["src/x.js"])).toMatchObject({ command: "node_modules/.bin/jest --ci --passWithNoTests --maxWorkers=2 --findRelatedTests './src/x.js'" });
    // bun and unittest take the changed test files themselves.
    expect(scopeFinishStep("bun-test", ["src/x.ts", "src/x.test.ts"])).toEqual({ command: "bun test './src/x.test.ts'", files: 1 });
    expect(scopeFinishStep("unittest", ["app.py", "tests/test_calc.py"])).toEqual({ command: "python3 -m unittest './tests/test_calc.py'", files: 1 });
    expect(scopeFinishStep("unittest-top", ["test_top.py", "tests/test_calc.py"])).toEqual({ command: "python3 -m unittest './test_top.py'", files: 1 });
    expect(scopeFinishStep("unittest-tests", ["tests/unit/test_calc.py", "test_top.py"])).toEqual({ command: `python3 -c 'import sys; sys.path.insert(0, "tests"); import unittest; unittest.main(module=None)' 'unit.test_calc'`, files: 1 });
    expect(scopeFinishStep("unittest", ["app.py"])).toEqual({ result: "skipped", reason: "the run changed no test files" });
  });

  it("loads a changed tests/ module from tests/, not a same-named one at the top, with the top still importable", () => {
    write({
      "test_calc.py": "import unittest\nclass T(unittest.TestCase):\n    def test_wrong(self): self.fail('the top-level module loaded')\n",
      "calc.py": "X = 1\n",
      "tests/helper.py": "Y = 1\n",
      "tests/test_calc.py": "import unittest, calc, helper\nclass T(unittest.TestCase):\n    def test_right(self): self.assertEqual(calc.X + helper.Y, 2)\n",
    });
    const scoped = scopeFinishStep("unittest-tests", ["tests/test_calc.py"]);
    if (!("command" in scoped)) throw new Error("not scoped");
    expect(execFileSync("/bin/bash", ["-c", `${scoped.command} 2>&1`], { cwd: dir, encoding: "utf8" })).toMatch(/Ran 1 test[\s\S]*OK/);
  });

  it("is not judged past the files it will name one by one", () => {
    const many = Array.from({ length: MAX_SCOPED_FILES + 1 }, (_, i) => `src/f${i}.ts`);
    expect(scopeFinishStep("eslint", many)).toMatchObject({ result: "not_judged", reason: expect.stringContaining(`more than ${MAX_SCOPED_FILES}`) });
  });

  it("says what a scoped pass did not look at", () => {
    expect(scopedPassReason("eslint", 2)).toBe("checked the 2 changed files only; problems elsewhere are pre-existing, not in changed files");
    expect(scopedPassReason("vitest", 1)).toBe("ran the tests related to the 1 changed file only");
  });
});
