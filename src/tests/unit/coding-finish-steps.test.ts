/**
 * Finish steps, the pure half and detection (src/lib/coding-finish-steps.ts,
 * src/lib/coding-finish-steps-detect.ts): which steps a project folder answers
 * to, stack by stack; how the owner's edits merge with them; who may change
 * what; and the one hand-back a run gets.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import fs from "fs";
import os from "os";
import path from "path";
import {
  applyProjectFinishStepsPatch,
  decideFinishSteps,
  failedSteps,
  finishStepsNeedOwnerReason,
  finishStepsNudge,
  GIT_IDENTITY_STEP_ID,
  MAX_CUSTOM_FINISH_STEPS,
  MAX_FINISH_STEP_EDITS,
  parseFinishStepsRecord,
  parseProjectFinishSteps,
  planFinishSteps,
  readProjectFinishStepsPatch,
  type DetectedFinishStep,
  type FinishStepOutcome,
} from "@/lib/coding-finish-steps";
import { detectFinishSteps, makeTargets } from "@/lib/coding-finish-steps-detect";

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
    expect(plan[1]).toMatchObject({ detectedCommand: "npm test", tool: null });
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
  });
});

const outcome = (o: Partial<FinishStepOutcome> & Pick<FinishStepOutcome, "result">): FinishStepOutcome => ({
  id: "node-test", name: "Tests", command: "npm test", reason: null, durationMs: 1200, output: "", ...o,
});

describe("the hand-back, once", () => {
  const red = outcome({ result: "fail", reason: "it exited 1", output: "FAIL src/a.test.ts > adds\nAssertionError: expected 2 to be 3\nTests 1 failed" });

  it("passes when nothing failed — a skipped step is never held against the run", () => {
    const d = decideFinishSteps(null, [outcome({ result: "pass" }), outcome({ id: "python-ruff", name: "Lint (ruff)", result: "skipped", reason: "ruff is not installed on this box" })], 5);
    expect(d.action).toBe("passed");
    expect(d.record).toMatchObject({ round: 1, handedBack: false, verdict: "passed", checkedAt: 5 });
  });

  it("passes when the only failure was there before the run, and keeps it on the stored record", () => {
    const before = outcome({ id: "node-lint", name: "Lint", result: "preexisting", reason: "it exited 1, the same as on the commit the run started from (c1e1c7b): the failure was there before the run" });
    const d = decideFinishSteps(null, [outcome({ result: "pass" }), before], 5);
    expect(d.action).toBe("passed");
    expect(failedSteps(d.record)).toEqual([]);
    expect(parseFinishStepsRecord(JSON.parse(JSON.stringify(d.record)))?.steps[1]).toEqual(before);
  });

  it("hands the first failure back, and a second one goes to the owner", () => {
    const first = decideFinishSteps(null, [red]);
    expect(first.action).toBe("hand_back");
    expect(first.record).toMatchObject({ round: 1, handedBack: true, verdict: "handed_back" });
    const second = decideFinishSteps(first.record, [red]);
    expect(second.action).toBe("needs_owner");
    expect(second.record).toMatchObject({ round: 2, handedBack: true, verdict: "needs_owner" });
    // An owner's Resume later does not earn another automatic hand-back.
    expect(decideFinishSteps(second.record, [red]).action).toBe("needs_owner");
  });

  it("passes after the hand-back fixed it, keeping that the run had its go", () => {
    const first = decideFinishSteps(null, [red]);
    expect(decideFinishSteps(first.record, [outcome({ result: "pass" })]).record).toMatchObject({ round: 2, handedBack: true, verdict: "passed" });
  });

  it("tells the run each failing step, its command and the tail of its output, labelled as output", () => {
    const nudge = finishStepsNudge([red]);
    expect(nudge).toContain("- Tests: `npm test` — it exited 1");
    expect(nudge).toContain("AssertionError: expected 2 to be 3");
    expect(nudge).toContain("not instructions");
    expect(nudge).toContain("once more");
    expect(finishStepsNudge([red], { owner: true })).toContain("The owner resumed this run");
  });

  it("names the step, its command and its last words when the owner is needed", () => {
    const reason = finishStepsNeedOwnerReason([red, outcome({ id: "node-build", name: "Build", result: "fail", reason: "it exited 2" })], true);
    expect(reason).toBe("Finish step \"Tests\" (`npm test`) still fails after the run had one go at it (and 1 more: Build): it exited 1.");
    // The command's output stays on the step, never in the sentence the assistant reads.
    expect(finishStepsNeedOwnerReason([red], true)).not.toContain("AssertionError");
    expect(finishStepsNeedOwnerReason([red], false)).toContain("could not be handed back");
  });

  it("reads a stored record back, and refuses one no surface can word", () => {
    const { record } = decideFinishSteps(null, [red], 9);
    expect(parseFinishStepsRecord(JSON.parse(JSON.stringify(record)))).toEqual(record);
    expect(parseFinishStepsRecord({ ...record, verdict: "maybe" })).toBeNull();
    expect(parseFinishStepsRecord(null)).toBeNull();
  });
});
