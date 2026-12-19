import { test } from "node:test";
import assert from "node:assert/strict";
import { renderReport } from "../src/report.mjs";

const rows = [{ name: "tea", qty: 3, price: 1.25 }, { name: "cake", qty: 1, price: 2.5 }];

test("default report", () => {
  assert.equal(renderReport(rows), "name | qty | Total\ntea | 3 | 3.75 EUR\ncake | 1 | 2.50 EUR\nTotal: 6.25 EUR");
});

test("whole numbers", () => {
  assert.equal(renderReport(rows, { rounding: { decimals: 0 } }).split("\n").pop(), "Total: 6 EUR");
});

test("the total column is always shown", () => {
  assert.equal(renderReport(rows, { columns: ["name"] }).split("\n")[0], "name | Total");
});
