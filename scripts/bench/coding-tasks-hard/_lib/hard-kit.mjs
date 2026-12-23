// Helpers the hard tasks' checks share, on top of coding-tasks/_lib/check-kit.mjs
// (re-exported, so a check imports one module).
import fs from "node:fs";
import path from "node:path";
import { listFiles, pyTest, read, run, sandbox } from "../../coding-tasks/_lib/check-kit.mjs";

export * from "../../coding-tasks/_lib/check-kit.mjs";

/**
 * A throwaway copy of `work` with the starting project's own files put back
 * wherever `pick(rel)` says so: the run's tests against the code as it was.
 */
export function withOriginal(work, project, pick) {
  const dir = sandbox(work);
  for (const f of listFiles(project).filter(pick)) {
    fs.mkdirSync(path.dirname(path.join(dir, f)), { recursive: true });
    fs.copyFileSync(path.join(project, f), path.join(dir, f));
  }
  return dir;
}

const REPORTER = `data:text/javascript,${encodeURIComponent(`export default async function* (events) {
  for await (const { type, data } of events) {
    if (type !== "test:pass" && type !== "test:fail") continue;
    const error = data.details?.error ?? {};
    if (error.failureType === "subtestsFailed") continue; // the subtest is reported itself
    if ("exitCode" in error) continue; // a file that ended badly, not a test
    yield JSON.stringify({ name: data.name, failed: type === "test:fail" && data.todo === undefined }) + "\\n";
  }
}`)}`;

/** Every test of the Node test `files` as { name, failed } (a todo never counts as failed); [] when the run did not finish. */
export function nodeTestResults(cwd, files) {
  const out = path.join(sandbox(cwd), "bench-results.jsonl");
  const r = run(process.execPath, ["--test", `--test-reporter=${REPORTER}`, `--test-reporter-destination=${out}`, ...files], { cwd, timeoutMs: 90_000 });
  if (r.timedOut || r.error || !fs.existsSync(out)) return [];
  return fs.readFileSync(out, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
}

/**
 * Whether a test the run wrote fails in `result` (a pyTest result). A test is
 * known by its class and method, so a starting test does not count when it is
 * edited or copied to another file (the task texts ask for new names). Nor does a test file that cannot be loaded
 * or a run that did not finish. Read from stderr, where unittest reports; what
 * a test prints goes to stdout.
 */
export function newTestFails(project, result) {
  if (result.code === 0 || result.timedOut || result.error) return false;
  const known = new Set();
  for (const f of listFiles(project).filter((f) => /^tests\/.*\.py$/.test(f))) {
    let cls = "";
    for (const [, c, m] of read(project, f).matchAll(/^class (\w+)|^\s+def (test\w*)/gm)) {
      if (c) cls = c;
      else known.add(`${cls}.${m}`);
    }
  }
  // "FAIL: test_x (test_mod.Class.test_x)"; before Python 3.11 "(test_mod.Class)".
  return [...result.stderr.matchAll(/^(?:FAIL|ERROR): (\w+) \(([\w.]+)\)/gm)].some(([, method, id]) => {
    const parts = id.split(".");
    if (parts.at(-1) === method) parts.pop();
    return parts.at(-1) !== "_FailedTest" && !known.has(`${parts.at(-1)}.${method}`);
  });
}

/** Whether a test the run wrote fails once `code` is appended to each of `files`. */
export function pyTestsNotice(work, project, files, code) {
  const dir = sandbox(work);
  for (const f of files) if (read(dir, f) !== null) fs.appendFileSync(path.join(dir, f), code);
  return newTestFails(project, pyTest(dir, "tests"));
}

/** The files of the starting project that `work` no longer has. */
export function missingFrom(work, project, pick = () => true) {
  const have = new Set(listFiles(work));
  return listFiles(project).filter(pick).filter((f) => !have.has(f));
}

/** The non-blank lines of the `## <heading>` section of a Markdown file. */
export function linesUnder(dir, rel, heading) {
  const text = read(dir, rel);
  if (text === null) return null;
  const lines = text.split(/\r?\n/);
  const at = lines.findIndex((l) => new RegExp(`^##\\s+\\[?${heading}\\]?\\s*$`, "i").test(l.trim()));
  if (at < 0) return null;
  const out = [];
  for (const l of lines.slice(at + 1)) {
    if (/^##\s/.test(l.trim())) break;
    if (l.trim()) out.push(l.trim());
  }
  return out;
}
