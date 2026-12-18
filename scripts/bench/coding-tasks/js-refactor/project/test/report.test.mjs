import { test } from "node:test";
import assert from "node:assert/strict";
import { renderCsv, renderText } from "../src/report.mjs";

const small = [{ lines: [{ quantity: 2, unitPrice: 250 }, { quantity: 1, unitPrice: 1000 }] }];
const big = [
  { lines: [{ quantity: 10, unitPrice: 800 }] },
  { lines: [{ quantity: 3, unitPrice: 1234 }] },
];

test("text, no discount", () => {
  assert.equal(renderText(small), "Orders: 1\nItems: 3\nSubtotal: 15.00\nDiscount: 0.00\nTax: 3.00\nTotal: 18.00");
});

test("csv, with discount", () => {
  assert.equal(renderCsv(big), "orders,items,subtotal,discount,tax,total\n2,13,11702,585,2223,13340");
});
