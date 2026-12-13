// Accepted when the existing tests still pass, the run added tests that
// exercise the new behaviour (they pass, and fail against a broken overdue:
// store.overdue always empty and nothing marked OVERDUE), and the hidden tests
// pass: due kept / null, impossible dates refused (2026-02-30 too), overdue
// order and edges (due today, done items), the exact formatted lines with and
// without `today`, and records without a `due` field.
import { changedFiles, expect, expectPass, finish, listFiles, nodeTest, nodeTestFiles, read, replaceModule, sandbox, setup } from "../_lib/check-kit.mjs";

const { work, project, hidden } = setup(import.meta.url);
const changed = changedFiles(work, project);
expect(changed.includes("src/store.mjs") && changed.includes("src/format.mjs"), "both src/store.mjs and src/format.mjs changed");
const testFiles = nodeTestFiles(work);
expect(["test/store.test.mjs", "test/format.test.mjs"].every((f) => listFiles(work).includes(f)), "the existing test files are still there");
const dir = sandbox(work, { hidden_tests: hidden });
const ownPass = expectPass(nodeTest(dir, testFiles), "the project's tests (old and new) pass");
expectPass(nodeTest(dir, ["hidden_tests/due-hidden.test.mjs"]), "the hidden tests pass");

// Tests for overdue must run it, not just name it: with overdue broken (the
// starting tests never touch it) at least one of the run's tests fails — once
// with only store.overdue broken, once with only the formatter broken, so one
// cannot stand in for the other. Only tests that pass on the run's own code
// can be asked to catch a broken one.
if (ownPass && read(work, "src/store.mjs") !== null && read(work, "src/format.mjs") !== null) {
  const m = sandbox(work);
  replaceModule(m, "src/store.mjs", [
    'import * as real from "REAL";',
    "const noOverdue = (s) => {",
    // A frozen store: a stand-in that inherits all of it (class methods too) but overdue.
    "  try { Object.defineProperty(s, \"overdue\", { value: () => [], configurable: true, writable: true }); return s; } catch { return Object.create(s, { overdue: { value: () => [] } }); }",
    "};",
    "export function createStore(...args) { return noOverdue(real.createStore(...args)); }",
    "",
  ].join("\n"));
  const r = nodeTest(m, testFiles);
  expect(r.code !== 0 && !r.timedOut, "the run's tests catch a store.overdue that is always empty");
  // Without `today` nothing is marked overdue.
  const f = sandbox(work);
  replaceModule(f, "src/format.mjs", 'import * as real from "REAL";\nexport function formatItem(item) { return real.formatItem(item); }\nexport function formatList(items) { return real.formatList(items); }\n');
  const rf = nodeTest(f, testFiles);
  expect(rf.code !== 0 && !rf.timedOut, "the run's tests catch a formatter that never marks OVERDUE");
}
finish();
