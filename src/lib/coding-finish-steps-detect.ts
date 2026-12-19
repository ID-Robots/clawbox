/**
 * Which finish steps a project folder answers to (./coding-finish-steps.ts).
 *
 * Common shapes only, read from the top of the folder — never a crawl:
 *
 *   - a Makefile with `lint`, `test` or `check` targets: the project's own
 *     entry point, so a `make lint` / `make test` stands in for the other
 *     stacks' lint / test steps (a Makefile's target usually calls them);
 *   - package.json scripts `lint`, `typecheck`, `build` — through bun when the
 *     project is locked with bun, through npm otherwise;
 *   - tests: the coding team's own suite detection (./coding-team-suite.ts) —
 *     python unittest, a real `test` script, `bun test` — plus `cargo test`
 *     and `go test ./...`;
 *   - Python lint: ruff, else flake8, only where the project configures it;
 *   - Cargo: `cargo fmt --check`, `cargo clippy`, `cargo test`;
 *   - Go: `go vet ./...`, `go test ./...`.
 *
 * Whether a step's tool is installed is NOT asked here: that is the box's
 * answer at run time, in the run's own environment, and a missing tool is a
 * step not judged there rather than a step the owner never gets to see.
 *
 * A step this knows how to limit to a run's changed files carries its
 * `scope` (TASK-3760): an eslint (or `next lint`) lint script, ruff, flake8,
 * a vitest or jest test script, `bun test`, unittest.
 */

import fs from "fs/promises";
import path from "@/lib/runtime-path";
import type { DetectedFinishStep, FinishStepScope } from "@/lib/coding-finish-steps";
import { detectSuites } from "@/lib/coding-team-suite";

const MAKEFILES = ["GNUmakefile", "makefile", "Makefile"];
/** The head of a file is enough to find a target, a script or a tool's section. */
const READ_CHARS = 64_000;

async function readHead(file: string): Promise<string | null> {
  try {
    const handle = await fs.open(file, "r");
    try {
      const buf = Buffer.alloc(READ_CHARS);
      const { bytesRead } = await handle.read(buf, 0, buf.length, 0);
      return buf.toString("utf8", 0, bytesRead);
    } finally {
      await handle.close().catch(() => undefined);
    }
  } catch {
    return null;
  }
}

/** A manifest is read whole — a prefix of JSON parses as nothing — but never one past this size. */
const MANIFEST_MAX_BYTES = 1024 * 1024;

async function readManifest(file: string): Promise<string | null> {
  try {
    // One handle for the size and the read: the file measured is the file read.
    const handle = await fs.open(file, "r");
    try {
      const stat = await handle.stat();
      if (!stat.isFile() || stat.size > MANIFEST_MAX_BYTES) return null;
      return await handle.readFile("utf8");
    } finally {
      await handle.close().catch(() => undefined);
    }
  } catch {
    return null;
  }
}

/** The Makefile targets this cares about, from the first Makefile make itself would read. */
export function makeTargets(makefile: string): Set<string> {
  const found = new Set<string>();
  // A rule line names one target or several (`lint check:`) before its colon
  // (or two); `x := y` and `x ::= y` are variables, not rules. The names stay
  // on their own line, and nothing here can match one stretch two ways: a long
  // line costs its length, once.
  for (const m of makefile.matchAll(/^([^\s:#=][^:#=\n]*)::?(?!:?=)/gm)) {
    for (const name of m[1].split(/\s+/)) if (name === "lint" || name === "test" || name === "check") found.add(name);
  }
  // `.PHONY: lint test` alone is not a target, but a rule line is: matched above.
  return found;
}

function scriptsOf(pkg: unknown): Record<string, string> {
  const scripts = pkg && typeof pkg === "object" ? (pkg as { scripts?: unknown }).scripts : null;
  if (!scripts || typeof scripts !== "object") return {};
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(scripts as Record<string, unknown>)) {
    if (typeof v === "string" && v.trim()) out[k] = v;
  }
  return out;
}

/**
 * The words a script may carry beside its tool and still be swapped for the
 * scoped command: none changes which files are judged or how. Anything else —
 * `--config`, `--preload`, `--max-warnings=0`, a path, a second command — the
 * scoped command would drop, so that script is left unscoped (cheap or not judged).
 */
const PLAIN_SCRIPT_WORDS = new Set([".", "run", "--run", "--ci", "--passWithNoTests", "--silent"]);

/** The same for ESLint, which reads `run` as a path to lint, not a subcommand. */
const PLAIN_LINT_WORDS = new Set([...PLAIN_SCRIPT_WORDS].filter((word) => word !== "run"));

/** A script that is that tool alone (past an `npx` / `bunx` in front of it), with only `words` beside it. */
function scriptRuns(script: string | undefined, tool: RegExp, words: ReadonlySet<string> = PLAIN_SCRIPT_WORDS): boolean {
  const m = script ? new RegExp(`^(?:npx\\s+|bunx\\s+)?(?:${tool.source})(?:\\s+([\\s\\S]*))?$`).exec(script.trim()) : null;
  return !!m && (m[1] ?? "").split(/\s+/).filter(Boolean).every((word) => words.has(word));
}

/** How a `test` script's runner is limited to the run's changed files, if it is one this knows. */
function testScriptScope(script: string | undefined): FinishStepScope | undefined {
  if (scriptRuns(script, /vitest/)) return "vitest";
  if (scriptRuns(script, /jest/)) return "jest";
  if (scriptRuns(script, /bun\s+test/)) return "bun-test";
  return undefined;
}

/** The suite command's step: its id, its name, the tool it needs and how it is limited to the run's changed files. */
function suiteStep(command: string, testScript: string | undefined, both: boolean): DetectedFinishStep {
  if (command === "python3 -m unittest discover -s tests") return { id: "python-unittest-tests", name: "Tests (unittest, tests/)", command, phase: "test", tool: "python3", scope: "unittest-tests" };
  if (command.startsWith("python3 ")) return { id: "python-unittest", name: "Tests (unittest)", command, phase: "test", tool: "python3", scope: both ? "unittest-top" : "unittest" };
  if (command === "bun test") return { id: "bun-test", name: "Tests (bun)", command, phase: "test", tool: "bun", scope: "bun-test" };
  const scope = testScriptScope(testScript);
  return { id: "node-test", name: "Tests", command, phase: "test", tool: command.startsWith("bun ") ? "bun" : "npm", ...(scope ? { scope } : {}) };
}

/**
 * The finish steps the project at `directory` answers to, lint first, then
 * tests, then typecheck and build. Empty when it answers to none — which is
 * the behaviour before finish steps existed. Never throws.
 */
export async function detectFinishSteps(directory: string): Promise<DetectedFinishStep[]> {
  let names: string[];
  try {
    names = (await fs.readdir(directory, { withFileTypes: true })).filter((e) => e.isFile()).map((e) => e.name);
  } catch {
    return [];
  }
  const has = (name: string) => names.includes(name);
  const steps: DetectedFinishStep[] = [];

  const makefile = MAKEFILES.find(has);
  const make = makefile ? makeTargets((await readHead(path.join(directory, makefile))) ?? "") : new Set<string>();

  let scripts: Record<string, string> = {};
  if (has("package.json")) {
    try {
      scripts = scriptsOf(JSON.parse((await readManifest(path.join(directory, "package.json"))) ?? ""));
    } catch {
      scripts = {};
    }
  }
  const bun = has("bun.lock") || has("bun.lockb");
  const run = (script: string) => (bun ? `bun run ${script}` : `npm run ${script}`);
  const runner = bun ? "bun" : "npm";
  const cargo = has("Cargo.toml");
  const go = has("go.mod");

  // ── Format / lint ──
  if (make.has("lint")) {
    steps.push({ id: "make-lint", name: "Lint (make)", command: "make lint", phase: "lint", tool: "make" });
  } else {
    if (scripts.lint) {
      steps.push({ id: "node-lint", name: "Lint", command: run("lint"), phase: "lint", tool: runner, ...(scriptRuns(scripts.lint, /eslint|next\s+lint/, PLAIN_LINT_WORDS) ? { scope: "eslint" as const } : {}) });
    }
    const python = await pythonLinter(directory, has);
    if (python) steps.push(python);
    if (cargo) {
      steps.push({ id: "cargo-fmt", name: "Format (cargo fmt)", command: "cargo fmt --check", phase: "lint", tool: "cargo" });
      steps.push({ id: "cargo-clippy", name: "Lint (clippy)", command: "cargo clippy", phase: "lint", tool: "cargo" });
    }
    if (go) steps.push({ id: "go-vet", name: "Vet (go)", command: "go vet ./...", phase: "lint", tool: "go" });
  }

  // ── Tests ──
  if (make.has("test")) {
    steps.push({ id: "make-test", name: "Tests (make)", command: "make test", phase: "test", tool: "make" });
  } else {
    const suites = await detectSuites(directory).catch(() => [] as string[]);
    const both = suites.includes("python3 -m unittest discover -s tests") && suites.includes("python3 -m unittest discover");
    for (const command of suites) steps.push(suiteStep(command, scripts.test, both));
    if (cargo) steps.push({ id: "cargo-test", name: "Tests (cargo)", command: "cargo test", phase: "test", tool: "cargo" });
    if (go) steps.push({ id: "go-test", name: "Tests (go)", command: "go test ./...", phase: "test", tool: "go" });
  }

  // ── Typecheck / build ──
  if (scripts.typecheck) steps.push({ id: "node-typecheck", name: "Typecheck", command: run("typecheck"), phase: "build", tool: runner });
  if (scripts.build) steps.push({ id: "node-build", name: "Build", command: run("build"), phase: "build", tool: runner });
  if (make.has("check")) steps.push({ id: "make-check", name: "Check (make)", command: "make check", phase: "build", tool: "make" });

  return steps;
}

/** ruff where the project configures it, else flake8 where it does; null otherwise. */
async function pythonLinter(directory: string, has: (name: string) => boolean): Promise<DetectedFinishStep | null> {
  const section = async (file: string, re: RegExp) => has(file) && re.test((await readHead(path.join(directory, file))) ?? "");
  if (has("ruff.toml") || has(".ruff.toml") || (await section("pyproject.toml", /^\[tool\.ruff[\].]/m))) {
    return { id: "python-ruff", name: "Lint (ruff)", command: "ruff check .", phase: "lint", tool: "ruff", scope: "ruff" };
  }
  if (has(".flake8") || (await section("setup.cfg", /^\[flake8\]/m)) || (await section("tox.ini", /^\[flake8\]/m))) {
    return { id: "python-flake8", name: "Lint (flake8)", command: "flake8", phase: "lint", tool: "flake8", scope: "flake8" };
  }
  return null;
}
