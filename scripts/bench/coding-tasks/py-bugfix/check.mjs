// Accepted when the project's own tests pass unchanged and the hidden tests
// (every page in order, the last partial page, a page past the end is empty,
// page 0 still refused, the default page size) pass too.
import { changedFiles, expect, expectPass, finish, pyTest, sandbox, setup } from "../_lib/check-kit.mjs";

const { work, project, hidden } = setup(import.meta.url);
const changed = changedFiles(work, project);
expect(!changed.includes("tests/test_pager.py"), "the existing test file is left as it was");
expect(changed.includes("pager.py"), "the fix is in pager.py");
const dir = sandbox(work, { hidden_tests: hidden });
expectPass(pyTest(dir, "tests"), "the project's tests pass");
expectPass(pyTest(dir, "hidden_tests"), "the hidden tests pass");
finish();
