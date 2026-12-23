// Helpers the hard tasks' checks share, on top of coding-tasks/_lib/check-kit.mjs
// (re-exported, so a check imports one module).
import fs from "node:fs";
import path from "node:path";
import { listFiles, read, run, sandbox } from "../../coding-tasks/_lib/check-kit.mjs";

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

/**
 * Whether the run's own Python tests (new or changed files under tests/) notice
 * a broken project: `code` is appended to each of `files` in a copy. Skipped or
 * empty tests do not, and neither does a test file that cannot be loaded.
 */
export function pyTestsNotice(work, project, files, code) {
  const dir = sandbox(work);
  for (const f of files) fs.appendFileSync(path.join(dir, f), code);
  const own = listFiles(work).filter((f) => /^tests\/(?:[^/]+\/)*test[^/]*\.py$/.test(f) && read(work, f) !== read(project, f));
  return own.some((f) => {
    const r = run("python3", ["-m", "unittest", "discover", "-s", "tests", "-p", path.basename(f)], { cwd: dir, timeoutMs: 90_000 });
    return /^(FAIL|ERROR): (?!.*_FailedTest)/m.test(r.stdout + r.stderr);
  });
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
