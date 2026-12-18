// Accepted when the existing tests are kept (tests/test_csvtool.py only added
// to) and still pass as they were, the run added a test that runs the option
// (its tests fail against a csvtool that ignores --delimiter / -d), and the
// hidden tests pass: --delimiter / -d / --delimiter=
// on stats and head, a quoted field holding the delimiter, the option before
// the file, the comma default unchanged, an empty or multi-character
// delimiter a usage error (exit 2), and both subcommands' --help naming it.
import fs from "node:fs";
import path from "node:path";
import { expect, expectPass, finish, pyTest, read, sandbox, setup } from "../_lib/check-kit.mjs";

const { work, project, hidden } = setup(import.meta.url);
// A test for the option may go into the existing file, but nothing of what
// was there may go: every line of it is still there, in the same order.
const keepsLines = (before, after) => {
  const lines = after.split("\n").map((l) => l.trimEnd());
  let i = 0;
  for (const line of before.split("\n").map((l) => l.trimEnd())) {
    i = lines.indexOf(line, i);
    if (i < 0) return false;
    i++;
  }
  return true;
};
const oldTests = read(work, "tests/test_csvtool.py");
expect(oldTests !== null && keepsLines(read(project, "tests/test_csvtool.py") ?? "", oldTests), "the existing tests are kept (tests/test_csvtool.py only added to)");
const dir = sandbox(work, { hidden_tests: hidden, original_tests: path.join(project, "tests") });
const ownPass = expectPass(pyTest(dir, "tests"), "the project's tests pass");
expectPass(pyTest(dir, "original_tests"), "the existing tests pass as they were");
expectPass(pyTest(dir, "hidden_tests"), "the hidden tests pass");

// A test for the option must run it: with every --delimiter / -d (any form,
// abbreviations too) dropped before argparse sees it, at least one of the run's
// tests fails. The starting tests never use it. Patched through sitecustomize,
// so the csvtool the tests start as a subprocess is the broken one too.
const IGNORE_DELIMITER = `import argparse
import sys

_real = argparse.ArgumentParser.parse_known_args


def _strip(args):
    out, skip = [], False
    for a in args:
        if skip:
            skip = False
            continue
        if isinstance(a, str):
            name = a.split("=", 1)[0]
            if a == "-d" or (name.startswith("--d") and "--delimiter".startswith(name)):
                skip = "=" not in a
                continue
            if a.startswith("-d") and not a.startswith("--"):
                continue
        out.append(a)
    return out


def _parse_known_args(self, args=None, namespace=None):
    return _real(self, _strip(sys.argv[1:] if args is None else list(args)), namespace)


argparse.ArgumentParser.parse_known_args = _parse_known_args
`;
if (ownPass) {
  const m = sandbox(work);
  const site = path.join(m, "_bench_site");
  fs.mkdirSync(site);
  fs.writeFileSync(path.join(site, "sitecustomize.py"), IGNORE_DELIMITER);
  const r = pyTest(m, "tests", { PYTHONPATH: site });
  expect(r.code === 1 && !r.timedOut, "the run's tests catch a csvtool that ignores --delimiter");
}
finish();
