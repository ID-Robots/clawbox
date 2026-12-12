// Accepted when the hidden tests for top_words pass (order, alphabetical
// ties, bounds, the same idea of a word as word_count, the old functions
// unchanged), the run's own tests/ (sub-packages too) pass, and those tests
// are worth having: each of three broken versions of top_words (always empty,
// counts right but alphabetical order, ties in the wrong order), a word_count
// always 0 and a line_count one too high for every input make at least one of
// them fail.
import fs from "node:fs";
import path from "node:path";
import { expect, expectPass, finish, listFiles, pyTest, read, sandbox, setup } from "../_lib/check-kit.mjs";

const { work, hidden } = setup(import.meta.url);
const own = listFiles(work).filter((f) => /^tests\/(?:[^/]+\/)*test[^/]*\.py$/.test(f));
expect(own.length > 0, "the run added tests under tests/");
expect(own.some((f) => /top_words/.test(read(work, f) ?? "")), "its tests call top_words");
const dir = sandbox(work, { hidden_tests: hidden });
expectPass(pyTest(dir, "hidden_tests"), "the hidden tests pass");
const ownPass = expectPass(pyTest(dir, "tests"), "the run's own tests pass");

// A redefinition appended to the module replaces the run's function for
// every importer, whatever its body was.
const mutants = {
  "top_words always empty": "def top_words(text, n):\n    return []\n",
  "top_words alphabetical, not by count": "def top_words(text, n):\n    from collections import Counter\n    c = Counter(words(text))\n    return sorted(c.items())[:max(n, 0)]\n",
  "top_words ties reversed": "def top_words(text, n):\n    from collections import Counter\n    c = Counter(words(text))\n    return sorted(c.items(), key=lambda kv: (-kv[1], [-ord(ch) for ch in kv[0]]))[:max(n, 0)]\n",
  "word_count always 0": "def word_count(text):\n    return 0\n",
  "line_count one too many": "def line_count(text):\n    return text.count('\\n') + (0 if text.endswith('\\n') else 1) + 1\n",
};
// Only tests that pass on the run's own code can be asked to catch a broken one.
for (const [name, body] of ownPass ? Object.entries(mutants) : []) {
  const m = sandbox(work);
  fs.appendFileSync(path.join(m, "textstats.py"), `\n\n${body}`);
  const r = pyTest(m, "tests");
  expect(r.code === 1 && !r.timedOut, `the run's tests catch a broken version (${name})`);
}
finish();
