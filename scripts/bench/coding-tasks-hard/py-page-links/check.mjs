// Accepted when the hidden tests pass — page_links on every rule of the
// prompt (no pages, one or two pages, the window sliding inwards at both
// ends, a one-page gap shown as the page, two gaps, window 0, TypeError
// (bool included) before ValueError, invariants over every small case),
// render_nav built on it (arrows, "…", empty line, window argument, its
// errors) and cli.py --window (both forms, default 2, bad values exit 2) —
// the project's tests are kept and pass, and the run added tests of
// page_links that pass.
import { expect, expectPass, finish, listFiles, missingFrom, pyTest, pyTestsNotice, read, sandbox, setup } from "../_lib/hard-kit.mjs";

const { work, project, hidden } = setup(import.meta.url);
expect(missingFrom(work, project, (f) => f.startsWith("tests/")).length === 0, "the project's test files are kept");
const own = listFiles(work).filter((f) => /^tests\/test[^/]*\.py$/.test(f));
const code = (f) => (read(work, f) ?? "").split("\n").map((l) => l.replace(/#.*$/, "")).join("\n");
expect(own.some((f) => /\bpage_links\s*\(/.test(code(f))), "the run's tests (tests/test*.py) call page_links");
// Skipped or empty tests would still pass on a page_links that is always wrong.
const notice = pyTestsNotice(work, project, ["pages.py"], "\n\ndef page_links(*args, **kwargs):\n    return [-1]\n");
expect(notice, "the run's tests fail on a broken page_links");
const dir = sandbox(work, { hidden_tests: hidden });
expectPass(pyTest(dir, "tests"), "the project's tests (and the run's) pass");
expectPass(pyTest(dir, "hidden_tests"), "the hidden tests pass");
finish();
