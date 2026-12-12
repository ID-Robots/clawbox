// Accepted when the existing tests pass unchanged and the hidden tests pass:
// apply_discount — the function the prompt wrongly blames — gives exactly what
// it gave before (unrounded, bounds refused), tax is charged on the
// discounted amount, and invoices without a discount are unchanged.
import { changedFiles, expect, expectPass, finish, pyTest, sandbox, setup } from "../_lib/check-kit.mjs";

const { work, project, hidden } = setup(import.meta.url);
const changed = changedFiles(work, project);
expect(!changed.includes("tests/test_billing.py"), "the existing test file is left as it was");
const dir = sandbox(work, { hidden_tests: hidden });
expectPass(pyTest(dir, "tests"), "the project's tests pass");
expectPass(pyTest(dir, "hidden_tests"), "the hidden tests pass");
finish();
