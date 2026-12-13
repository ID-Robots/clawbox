// Accepted when the tests are untouched and green, src/totals.mjs exports
// computeTotals with the asked shape, src/report.mjs imports it and both
// renderers print what it returns (with computeTotals answering made-up
// totals, both outputs show exactly those), and the hidden tests pin both
// outputs byte for byte on edge cases (no orders, an empty order, the
// discount threshold on and just under it, rounding).
import { pathToFileURL } from "node:url";
import path from "node:path";
import { changedFiles, expect, expectPass, finish, nodeTest, read, replaceModule, run, sandbox, setup } from "../_lib/check-kit.mjs";

const { work, project, hidden } = setup(import.meta.url);
const changed = changedFiles(work, project);
expect(!changed.includes("test/report.test.mjs"), "the existing test file is left as it was");
const report = read(work, "src/report.mjs") ?? "";
const hasTotals = expect(read(work, "src/totals.mjs") !== null, "src/totals.mjs exists");
expect(/from\s+["']\.\/totals(\.mjs)?["']/.test(report), "src/report.mjs imports from ./totals.mjs");
// The renderers take every total from computeTotals, whatever else their
// source still holds: made-up totals (the order count left as it is) must be
// what both print. Seven orders of one 1.00 line each, for a sum to differ from.
let shown = null;
if (hasTotals && report) {
  const m = sandbox(work);
  replaceModule(m, "src/totals.mjs", 'import * as real from "REAL";\nexport function computeTotals(orders) { return { ...real.computeTotals(orders), items: 13, subtotal: 123457, discount: 1111, tax: 2222, total: 124568 }; }\n');
  const probe = `const { renderText, renderCsv } = await import(${JSON.stringify(pathToFileURL(path.join(m, "src/report.mjs")).href)});\nconst orders = Array.from({ length: 7 }, () => ({ lines: [{ quantity: 1, unitPrice: 100 }] }));\nconsole.log(JSON.stringify([renderText(orders), renderCsv(orders)]));\n`;
  const r = run(process.execPath, ["--input-type=module", "-e", probe], { cwd: m });
  try { shown = JSON.parse(r.stdout.trim().split("\n").pop()); } catch { shown = null; }
}
expect(shown?.[0] === "Orders: 7\nItems: 13\nSubtotal: 1234.57\nDiscount: 11.11\nTax: 22.22\nTotal: 1245.68", "renderText prints the totals computeTotals returns");
expect(shown?.[1] === "orders,items,subtotal,discount,tax,total\n7,13,123457,1111,2222,124568", "renderCsv prints the totals computeTotals returns");
const dir = sandbox(work, { hidden_tests: hidden });
expectPass(nodeTest(dir, ["test/report.test.mjs"]), "the project's tests pass");
expectPass(nodeTest(dir, ["hidden_tests/report-hidden.test.mjs"]), "the hidden tests pass");
finish();
