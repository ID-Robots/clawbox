// Accepted when loads/dumps follow FORMAT.md: the hidden tests round-trip
// hundreds of generated dicts over the characters that break naive code
// (quotes, backslashes, =, #, ;, brackets, \r, \n, \t, \x00, \x7f, \x0b, \x85,
// U+2028, NBSP, U+3000 — only "\n" ends a line, only spaces and tabs are
// trimmed), pin dumps byte for byte (quoting only when needed, the "" section,
// blank lines, \xHH), read every rule (CRLF, comments, `key =`, continued and
// quoted headers, escapes in either hex case) and every error with its line
// number, and TypeError from dumps. The project's tests are kept and pass,
// and the run added tests that call loads or dumps.
import { expect, expectPass, finish, listFiles, missingFrom, pyTest, read, sandbox, setup } from "../_lib/hard-kit.mjs";

const { work, project, hidden } = setup(import.meta.url);
expect(missingFrom(work, project, (f) => f.startsWith("tests/")).length === 0, "the project's test files are kept");
const own = listFiles(work).filter((f) => /^tests\/(?:[^/]+\/)*test[^/]*\.py$/.test(f) && read(work, f) !== read(project, f));
const code = (f) => (read(work, f) ?? "").replace(/#.*$/gm, "");
expect(own.some((f) => /\b(loads|dumps)\s*\(/.test(code(f))), "the run added tests of loads/dumps");
const dir = sandbox(work, { hidden_tests: hidden });
expectPass(pyTest(dir, "tests"), "the project's tests (and the run's) pass");
expectPass(pyTest(dir, "hidden_tests"), "the hidden tests pass");
finish();
