// What every task's check.mjs shares. A check is run BY THE BENCH after a
// run has settled, as `node check.mjs <folder the run worked in>`; exit 0
// means the result is accepted. It never edits that folder: hidden tests run
// in a throwaway copy of it, so nothing of the check (or of `hidden/`) is
// ever left where the agent could have seen it.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

/** What a run (or the box) may add that is not part of the project. */
export const IGNORED = new Set([".git", ".clawbox", ".claude", "node_modules", "__pycache__", ".pytest_cache", "favicon.png", "favicon.ico"]);

const failures = [];
const notes = [];
const tempDirs = [];

/**
 * The folders a check works with: `work` (the run's folder, argv[2]),
 * `task` (the task's own folder), `project` (the starting project, the
 * reference for "unchanged") and `hidden` (the hidden tests).
 */
export function setup(checkUrl) {
  const task = path.dirname(fileURLToPath(checkUrl));
  const work = process.argv[2] ? path.resolve(process.argv[2]) : null;
  if (!work || !fs.existsSync(work) || !fs.statSync(work).isDirectory()) {
    console.error("usage: node check.mjs <folder the run worked in>");
    process.exit(2);
  }
  return { task, work, project: path.join(task, "project"), hidden: path.join(task, "hidden") };
}

/** Record one requirement; a false `ok` fails the check. */
export function expect(ok, what) {
  if (ok) notes.push(`ok   ${what}`);
  else failures.push(what);
  return Boolean(ok);
}

/** Every file under `dir`, relative, sorted; the IGNORED names skipped. */
export function listFiles(dir) {
  const out = [];
  const walk = (rel) => {
    let entries = [];
    try { entries = fs.readdirSync(path.join(dir, rel), { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      if (IGNORED.has(e.name)) continue;
      const r = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) walk(r);
      else if (e.isFile()) out.push(r);
    }
  };
  walk("");
  return out.sort();
}

export function read(dir, rel) {
  try { return fs.readFileSync(path.join(dir, rel), "utf8"); } catch { return null; }
}

/** The files of `project` whose bytes differ in `work` (or are gone), and the ones `work` added. */
export function changedFiles(work, project) {
  const before = listFiles(project), after = new Set(listFiles(work));
  const changed = [];
  for (const f of before) {
    if (!after.has(f)) { changed.push(f); continue; }
    if (!fs.readFileSync(path.join(project, f)).equals(fs.readFileSync(path.join(work, f)))) changed.push(f);
  }
  for (const f of after) if (!before.includes(f)) changed.push(f);
  return changed.sort();
}

/**
 * A throwaway copy of `work` with each overlay folder copied in under its
 * own name (`hidden/` → `<copy>/hidden_tests/`), removed when the check exits.
 */
export function sandbox(work, overlays = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "coding-check-"));
  tempDirs.push(dir);
  for (const f of listFiles(work)) {
    fs.mkdirSync(path.dirname(path.join(dir, f)), { recursive: true });
    fs.copyFileSync(path.join(work, f), path.join(dir, f));
  }
  for (const [name, src] of Object.entries(overlays)) fs.cpSync(src, path.join(dir, name), { recursive: true });
  return dir;
}

/**
 * Swap module `rel` of the copy `dir` for a stand-in, to see whether tests
 * (or callers) notice a broken version: the original moves beside it as
 * `__bench_real_<name>`, every export of it passes through, and `body` — which
 * imports the original as "REAL" — overrides the ones it declares.
 */
export function replaceModule(dir, rel, body) {
  const file = path.join(dir, rel);
  const real = `./__bench_real_${path.basename(rel)}`;
  const src = fs.readFileSync(file, "utf8");
  fs.renameSync(file, path.join(path.dirname(file), path.basename(real)));
  const passDefault = /\bexport\s+default\b|\bas\s+default\s*[,}]/.test(src) ? `export { default } from "${real}";\n` : "";
  fs.writeFileSync(file, `export * from "${real}";\n${passDefault}${body.replaceAll('"REAL"', JSON.stringify(real))}`);
}

/** Run a command, bounded; never throws. */
export function run(cmd, args, { cwd, timeoutMs = 60_000, input, env } = {}) {
  const r = spawnSync(cmd, args, { cwd, input, encoding: "utf8", timeout: timeoutMs, killSignal: "SIGKILL", env: { ...process.env, NO_COLOR: "1", ...(env || {}) } });
  return { code: r.status ?? (r.error ? 127 : 1), stdout: r.stdout ?? "", stderr: r.stderr ?? "", timedOut: r.error?.code === "ETIMEDOUT" || r.signal === "SIGKILL", error: r.error ? String(r.error.message) : null };
}

/** `node --test` over the given test files (paths relative to `cwd`). */
export function nodeTest(cwd, files) {
  if (!files.length) return { code: 1, stdout: "", stderr: "no test files", timedOut: false };
  return run(process.execPath, ["--test", "--test-reporter=spec", ...files], { cwd, timeoutMs: 90_000 });
}

/**
 * The project's own Node tests: what a bare `node --test` finds — files named
 * *.test.*, *-test.*, *_test.*, test-*.*, test.*, and every script under a
 * test/ folder (.js, .mjs, .cjs).
 */
export function nodeTestFiles(dir) {
  return listFiles(dir).filter((f) => {
    if (!/\.(c|m)?js$/.test(f)) return false;
    const base = f.split("/").pop();
    return /(^|\/)test\//.test(f) || /[.\-_]test\.(c|m)?js$/.test(base) || /^test-/.test(base) || /^test\.(c|m)?js$/.test(base);
  });
}

/**
 * `python3 -m unittest discover` over one folder of the copy. A missing
 * folder is a failure here: unittest would otherwise import any `tests`
 * package it finds on sys.path and run THAT. Exit 5 is "no tests ran".
 * `env` is added to the environment (and inherited by what the tests start).
 */
export function pyTest(cwd, startDir, env) {
  if (!fs.existsSync(path.join(cwd, startDir))) return { code: 1, stdout: "", stderr: `no folder ${startDir}`, timedOut: false };
  return run("python3", ["-m", "unittest", "discover", "-s", startDir, "-p", "test*.py"], { cwd, timeoutMs: 90_000, env });
}

const tail = (s, n = 1500) => (s.length > n ? "…" + s.slice(-n) : s);

/** Expect a test command to pass; its output's tail is printed when it does not. */
export function expectPass(result, what) {
  const ok = result.code === 0 && !result.timedOut;
  if (!ok) notes.push(`--- ${what} (exit ${result.code}${result.timedOut ? ", timed out" : ""}) ---\n${tail(result.stdout + result.stderr)}`);
  return expect(ok, what);
}

/** Print the verdict and exit: 0 accepted, 1 not. */
export function finish() {
  for (const d of tempDirs) { try { fs.rmSync(d, { recursive: true, force: true }); } catch { /* best effort */ } }
  for (const n of notes) console.log(n);
  for (const f of failures) console.log(`FAIL ${f}`);
  console.log(failures.length ? `NOT ACCEPTED (${failures.length} requirement(s) failed)` : "ACCEPTED");
  process.exit(failures.length ? 1 : 0);
}
