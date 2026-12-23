// Accepted when the cause is fixed where it lives (src/merge.mjs shares
// nested objects and arrays with its sources, so one report's options leak
// into DEFAULTS, into the caller's objects and into themes): the hidden tests
// pin the report symptoms AND deepMerge's documented contract (no shared
// structure, sources never modified, undefined/null, arrays copied), the
// project's tests are kept and pass, the run's regression test fails on the
// original src/, and CHANGELOG.md gained a line under "Unreleased".
import { linesUnder, expect, expectPass, finish, missingFrom, nodeTest, nodeTestFiles, nodeTestResults, sandbox, setup, withOriginal } from "../_lib/hard-kit.mjs";

const { work, project, hidden } = setup(import.meta.url);
expect(missingFrom(work, project, (f) => f.startsWith("test/")).length === 0, "the project's test files are kept");
const dir = sandbox(work, { hidden_tests: hidden });
const own = nodeTestFiles(work);
expectPass(nodeTest(dir, own), "the project's tests (and the run's) pass");
expectPass(nodeTest(dir, ["hidden_tests/shared-hidden.test.mjs"]), "the hidden tests pass");
const before = withOriginal(work, project, (f) => f.startsWith("src/"));
const known = new Set(nodeTestResults(project, nodeTestFiles(project)).map((t) => t.name));
// A new test has to fail, not a starting one that another test disturbed, and not
// its file: one that cannot load the original src/ is reported under the file's name.
expect(nodeTestResults(before, own).some((t) => t.failed && !known.has(t.name) && !own.some((f) => t.name === f || t.name.endsWith(`/${f}`))), "the run's tests fail on the original src/ (a regression test was added)");
const was = linesUnder(project, "CHANGELOG.md", "Unreleased") ?? [];
const now = linesUnder(work, "CHANGELOG.md", "Unreleased");
expect(now !== null && now.length > was.length, "CHANGELOG.md has a new line under Unreleased");
finish();
