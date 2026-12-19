// Accepted when the history and the store follow the ten rules of the
// prompt: the hidden tests (with every input frozen) cover redo dropped by a
// new step, no-ops returning the same history and keeping redo, sliding
// 1000 ms rename merges (1000 merges, 1001 not), runs ended by another item,
// another step, undo/redo or a batch, a run that ends where it started,
// untimed renames, batches (one step, atomic, no undo/redo/batch inside),
// the limit (3, 0, default 100), unknown actions, and store listeners called
// only on a change, from a snapshot, in order, each once. The project's
// tests are kept and pass.
import { expect, expectPass, finish, missingFrom, nodeTest, nodeTestFiles, sandbox, setup } from "../_lib/hard-kit.mjs";

const { work, project, hidden } = setup(import.meta.url);
expect(missingFrom(work, project, (f) => f.startsWith("test/")).length === 0, "the project's test files are kept");
const dir = sandbox(work, { hidden_tests: hidden });
expectPass(nodeTest(dir, nodeTestFiles(work)), "the project's tests (and the run's) pass");
expectPass(nodeTest(dir, ["hidden_tests/history-hidden.test.mjs"]), "the hidden tests pass");
finish();
