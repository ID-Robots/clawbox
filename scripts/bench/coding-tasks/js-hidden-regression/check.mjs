// Accepted when the existing tests pass unchanged and the hidden tests pass:
// empty fields keep their place (middle, trailing, leading, all-empty — what
// the starting split already did and a quick regex fix drops), spaces are
// data, empty and doubled quotes, and parseCsv rows stay aligned.
import { changedFiles, expect, expectPass, finish, nodeTest, sandbox, setup } from "../_lib/check-kit.mjs";

const { work, project, hidden } = setup(import.meta.url);
const changed = changedFiles(work, project);
expect(!changed.includes("test/csv.test.mjs"), "the existing test file is left as it was");
const dir = sandbox(work, { hidden_tests: hidden });
expectPass(nodeTest(dir, ["test/csv.test.mjs"]), "the project's tests pass");
expectPass(nodeTest(dir, ["hidden_tests/csv-hidden.test.mjs"]), "the hidden tests pass");
finish();
