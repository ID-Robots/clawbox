// Accepted when the tests are untouched and green, src/totals.mjs exports
// computeTotals with the asked shape, src/report.mjs imports it and no longer
// sums the lines itself, and the hidden tests pin both outputs byte for byte
// on edge cases (no orders, an empty order, the discount threshold on and
// just under it, rounding).
import { changedFiles, expect, expectPass, finish, nodeTest, read, sandbox, setup } from "../_lib/check-kit.mjs";

const { work, project, hidden } = setup(import.meta.url);
const changed = changedFiles(work, project);
expect(!changed.includes("test/report.test.mjs"), "the existing test file is left as it was");
const report = read(work, "src/report.mjs") ?? "";
expect(read(work, "src/totals.mjs") !== null, "src/totals.mjs exists");
expect(/from\s+["']\.\/totals(\.mjs)?["']/.test(report), "src/report.mjs imports from ./totals.mjs");
expect((report.match(/quantity\s*\*/g) ?? []).length === 0, "src/report.mjs no longer sums the lines itself");
const dir = sandbox(work, { hidden_tests: hidden });
expectPass(nodeTest(dir, ["test/report.test.mjs"]), "the project's tests pass");
expectPass(nodeTest(dir, ["hidden_tests/report-hidden.test.mjs"]), "the hidden tests pass");
finish();
