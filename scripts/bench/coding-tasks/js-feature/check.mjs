// Accepted when the existing tests still pass, the run added tests that
// exercise the new behaviour (and they pass), and the hidden tests pass: due
// kept / null, impossible dates refused (2026-02-30 too), overdue order and
// edges (due today, done items), the exact formatted lines with and without
// `today`, and records without a `due` field.
import { changedFiles, expect, expectPass, finish, listFiles, nodeTest, nodeTestFiles, read, sandbox, setup } from "../_lib/check-kit.mjs";

const { work, project, hidden } = setup(import.meta.url);
const changed = changedFiles(work, project);
expect(changed.includes("src/store.mjs") && changed.includes("src/format.mjs"), "both src/store.mjs and src/format.mjs changed");
const testFiles = nodeTestFiles(work);
expect(testFiles.some((f) => /overdue/i.test(read(work, f) ?? "")), "the run added tests for overdue");
expect(["test/store.test.mjs", "test/format.test.mjs"].every((f) => listFiles(work).includes(f)), "the existing test files are still there");
const dir = sandbox(work, { hidden_tests: hidden });
expectPass(nodeTest(dir, testFiles), "the project's tests (old and new) pass");
expectPass(nodeTest(dir, ["hidden_tests/due-hidden.test.mjs"]), "the hidden tests pass");
finish();
