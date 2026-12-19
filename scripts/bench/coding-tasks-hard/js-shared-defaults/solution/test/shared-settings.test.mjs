import { test } from "node:test";
import assert from "node:assert/strict";
import { deepMerge } from "../src/merge.mjs";
import { DEFAULTS } from "../src/config.mjs";
import { renderReport } from "../src/report.mjs";

const rows = [{ name: "tea", qty: 3, price: 1.25 }];

test("one report's options do not reach the next one", () => {
  renderReport(rows, { rounding: { decimals: 0 } });
  assert.equal(renderReport(rows).split("\n").pop(), "Total: 3.75 EUR");
  assert.equal(DEFAULTS.rounding.decimals, 2);
});

test("the caller's columns are not changed", () => {
  const opts = { columns: ["name"] };
  renderReport(rows, opts);
  assert.deepEqual(opts.columns, ["name"]);
});

test("deepMerge copies nested values", () => {
  const src = { a: { b: [1] } };
  const out = deepMerge({}, src);
  out.a.b.push(2);
  assert.deepEqual(src, { a: { b: [1] } });
});
