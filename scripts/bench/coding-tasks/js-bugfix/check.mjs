// Accepted when the project's own tests pass unchanged and the hidden tests
// (every unit adds up, a repeated unit, invalid input still throws, round
// trip with formatDuration) pass too.
import { changedFiles, expect, expectPass, finish, nodeTest, sandbox, setup } from "../_lib/check-kit.mjs";

const { work, project, hidden } = setup(import.meta.url);
const changed = changedFiles(work, project);
expect(!changed.includes("test/duration.test.mjs"), "the existing test file is left as it was");
expect(changed.includes("src/duration.mjs"), "the fix is in src/duration.mjs");
const dir = sandbox(work, { hidden_tests: hidden });
expectPass(nodeTest(dir, ["test/duration.test.mjs"]), "the project's tests pass");
expectPass(nodeTest(dir, ["hidden_tests/duration-hidden.test.mjs"]), "the hidden tests pass");
finish();
