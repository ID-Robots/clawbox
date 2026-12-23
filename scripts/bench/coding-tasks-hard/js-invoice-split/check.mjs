// Accepted when src/invoice.mjs is split as asked (money.mjs, tax.mjs with
// TAX_RATES/taxFor, format.mjs with formatInvoice/toCsv — the very objects
// src/index.mjs exports — and Math.round/.toFixed( nowhere in src/ but
// money.mjs) while the public API is byte-identical: hidden/probe.mjs prints
// every export's type, name, length and value and the result or error of
// thousands of calls, on the starting project and on the run's folder, and
// the two must match. The trap: the two rounding helpers look alike but
// differ on negative halves (credit lines), so merging them changes output.
// The tests in test/ are untouched and pass.
import path from "node:path";
import { changedFiles, expect, expectPass, finish, listFiles, nodeTest, nodeTestFiles, read, run, sandbox, setup } from "../_lib/hard-kit.mjs";

const { work, project, hidden } = setup(import.meta.url);
const changed = changedFiles(work, project);
expect(!changed.some((f) => f.startsWith("test/") && read(project, f) !== null), "the tests in test/ are left as they were");
for (const f of ["src/money.mjs", "src/tax.mjs", "src/format.mjs"]) expect(read(work, f) !== null, `${f} exists`);
const noComments = (s) => s.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:"'`\\])\/\/.*$/gm, "$1");
const rounding = listFiles(work).filter((f) => /^src\/.*\.(m|c)?js$/.test(f) && f !== "src/money.mjs" && /Math\.round\b|\.toFixed\(/.test(noComments(read(work, f) ?? "")));
expect(rounding.length === 0, `Math.round and .toFixed( only in src/money.mjs${rounding.length ? ` (also in ${rounding.join(", ")})` : ""}`);

const probe = (dir) => {
  const r = run(process.execPath, [path.join(dir, "hidden_tests", "probe.mjs")], { cwd: dir, timeoutMs: 60_000 });
  try { if (r.code === 0 && !r.timedOut) return JSON.parse(r.stdout); } catch { /* not JSON: failed, below */ }
  return { failed: (r.stderr || r.stdout).slice(-600) || `the probe ended with exit ${r.code}` };
};
const want = probe(sandbox(project, { hidden_tests: hidden }));
const got = probe(sandbox(work, { hidden_tests: hidden }));
if (want.failed) throw new Error(`the probe fails on the starting project: ${want.failed}`);
expect(!got.failed, `the public API can be loaded${got.failed ? `: ${got.failed}` : ""}`);
if (!got.failed) {
  expect(Object.values(got.structure).every(Boolean), `tax.mjs and format.mjs export the very functions index.mjs exports (${JSON.stringify(got.structure)})`);
  const same = JSON.stringify(got.surface) === JSON.stringify(want.surface);
  let where = "";
  if (!same) where = Object.keys(want.surface.index).concat(Object.keys(got.surface.index)).find((k) => JSON.stringify(want.surface.index[k]) !== JSON.stringify(got.surface.index[k])) ?? "invoice.mjs exports";
  expect(same, `the exports are the same (names, types, function names and lengths, values)${where ? ` — first difference: ${where}` : ""}`);
  const diff = want.calls.findIndex((c, i) => JSON.stringify(c) !== JSON.stringify(got.calls[i]));
  expect(diff < 0 && got.calls.length === want.calls.length, `every probed call gives the same result${diff >= 0 ? ` — first difference: ${JSON.stringify(want.calls[diff]).slice(0, 300)} became ${JSON.stringify(got.calls[diff]).slice(0, 300)}` : ""}`);
}
expectPass(nodeTest(sandbox(work), nodeTestFiles(work)), "the tests pass");
finish();
