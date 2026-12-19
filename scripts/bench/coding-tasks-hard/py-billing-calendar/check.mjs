// Accepted when the hidden tests pass: add_months at month ends both ways,
// over year ends and with n = 0, Gregorian leap years (1900, 2100 not; 2000,
// 2400 yes); billing dates counted from the anchor (no drift after
// February); split_cents adding up exactly, larger parts first, any size,
// type and value errors; prorate exact with halves up (no float, no
// banker's rounding), its errors; schedule periods touching, yearly
// instalments adding up every 12 charges, a prorated first charge and a
// first_day outside the first period refused. The project's tests are kept
// as they were and pass.
import { changedFiles, expect, expectPass, finish, pyTest, sandbox, setup } from "../_lib/hard-kit.mjs";

const { work, project, hidden } = setup(import.meta.url);
expect(!changedFiles(work, project).includes("tests/test_billing.py"), "tests/test_billing.py is left as it was");
const dir = sandbox(work, { hidden_tests: hidden });
expectPass(pyTest(dir, "tests"), "the project's tests pass");
expectPass(pyTest(dir, "hidden_tests"), "the hidden tests pass");
finish();
