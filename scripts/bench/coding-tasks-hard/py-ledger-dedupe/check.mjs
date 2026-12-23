// Accepted when re-importing a statement adds nothing AND every distinct
// transaction is kept — the hint ("compare only date and amount") passes the
// visible test but merges two coffees of one day, a coffee and a bakery of
// the same price, a purchase and its refund. The hidden tests pin those,
// re-padded descriptions (case, runs of whitespace) as the same, overlapping
// statements adding only the extra identical row, seq as model.py defines it
// (per statement, no global counter), descriptions shown as first sent, the
// order, and errors. The project's tests are kept as they were and pass, and
// the run's regression test fails on the original code.
import { changedFiles, expect, expectPass, finish, pyTest, sandbox, setup, withOriginal } from "../_lib/hard-kit.mjs";

const { work, project, hidden } = setup(import.meta.url);
expect(!changedFiles(work, project).includes("tests/test_ledger.py"), "tests/test_ledger.py is left as it was");
const dir = sandbox(work, { hidden_tests: hidden });
expectPass(pyTest(dir, "tests"), "the project's tests (and the run's) pass");
expectPass(pyTest(dir, "hidden_tests"), "the hidden tests pass");
// The run's tests with the original code (and its own failing test) put back.
const before = withOriginal(work, project, (f) => f.endsWith(".py"));
const ownOnly = changedFiles(work, project).filter((f) => /^tests\/.*\.py$/.test(f) && f !== "tests/test_ledger.py");
expect(ownOnly.length > 0, "the run added a regression test under tests/");
if (ownOnly.length) {
  const r = pyTest(before, "tests");
  // Exit 1 from the run's tests, not only from the visible test that already
  // failed, and not from a test file that could not be loaded (_FailedTest).
  const fails = (r.stdout + r.stderr).match(/^(FAIL|ERROR): (\S+) \(([^)]+)\)/gm) ?? [];
  expect(fails.some((l) => !/test_ledger\.LedgerTest|_FailedTest/.test(l)), "the run's regression test fails on the original code");
}
finish();
