// Helpers the hard tasks' checks share, on top of coding-tasks/_lib/check-kit.mjs
// (re-exported, so a check imports one module).
import fs from "node:fs";
import path from "node:path";
import { listFiles, pyTest, read, sandbox } from "../../coding-tasks/_lib/check-kit.mjs";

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
 * Whether the run added a Python test that notices a broken project: `code` is
 * appended to each of `files`, and a test must fail that does not fail when
 * tests/ holds the starting project's files only. Skipped or empty tests, a
 * file that cannot be loaded and an edited comment do not count. Read from
 * stderr, where unittest reports; what a test prints goes to stdout.
 */
export function pyTestsNotice(work, project, files, code) {
  const failing = (dir) => {
    for (const f of files) if (read(dir, f) !== null) fs.appendFileSync(path.join(dir, f), code);
    const r = pyTest(dir, "tests");
    if (r.code === 0 || r.timedOut || r.error) return [];
    return [...r.stderr.matchAll(/^(?:FAIL|ERROR): (.+)$/gm)].map((m) => m[1]).filter((t) => !t.includes("_FailedTest"));
  };
  const start = sandbox(work);
  fs.rmSync(path.join(start, "tests"), { recursive: true, force: true });
  fs.cpSync(path.join(project, "tests"), path.join(start, "tests"), { recursive: true });
  const known = new Set(failing(start));
  return failing(sandbox(work)).some((t) => !known.has(t));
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
