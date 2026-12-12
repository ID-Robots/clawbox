// Accepted when the existing tests pass unchanged, the run added a test that
// uses the option, and the hidden tests pass: --delimiter / -d / --delimiter=
// on stats and head, a quoted field holding the delimiter, the option before
// the file, the comma default unchanged, an empty or multi-character
// delimiter a usage error (exit 2), and both subcommands' --help naming it.
import { changedFiles, expect, expectPass, finish, listFiles, pyTest, read, sandbox, setup } from "../_lib/check-kit.mjs";

const { work, project, hidden } = setup(import.meta.url);
const changed = changedFiles(work, project);
const oldTests = read(work, "tests/test_csvtool.py") ?? "";
expect(!changed.includes("tests/test_csvtool.py") || (/def test_stats\b/.test(oldTests) && /def test_head\b/.test(oldTests)), "the existing tests are kept");
expect(listFiles(work).some((f) => /^tests\/test[^/]*\.py$/.test(f) && /delimiter|"-d"|'-d'/.test(read(work, f) ?? "")), "the run added a test for the option");
const dir = sandbox(work, { hidden_tests: hidden });
expectPass(pyTest(dir, "tests"), "the project's tests pass");
expectPass(pyTest(dir, "hidden_tests"), "the hidden tests pass");
finish();
