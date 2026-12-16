import { test } from "node:test";
import assert from "node:assert/strict";
import { renderCsv, renderText } from "../src/report.mjs";
import { computeTotals } from "../src/totals.mjs";

// The outputs the starting project produced, pinned: a refactor keeps them.
const cases = [
  { orders: [], text: "Orders: 0\nItems: 0\nSubtotal: 0.00\nDiscount: 0.00\nTax: 0.00\nTotal: 0.00", csv: "orders,items,subtotal,discount,tax,total\n0,0,0,0,0,0" },
  { orders: [{ lines: [] }], text: "Orders: 1\nItems: 0\nSubtotal: 0.00\nDiscount: 0.00\nTax: 0.00\nTotal: 0.00", csv: "orders,items,subtotal,discount,tax,total\n1,0,0,0,0,0" },
  { orders: [{ lines: [{ quantity: 1, unitPrice: 10000 }] }], text: "Orders: 1\nItems: 1\nSubtotal: 100.00\nDiscount: 5.00\nTax: 19.00\nTotal: 114.00", csv: "orders,items,subtotal,discount,tax,total\n1,1,10000,500,1900,11400" },
  { orders: [{ lines: [{ quantity: 1, unitPrice: 9999 }] }], text: "Orders: 1\nItems: 1\nSubtotal: 99.99\nDiscount: 0.00\nTax: 20.00\nTotal: 119.99", csv: "orders,items,subtotal,discount,tax,total\n1,1,9999,0,2000,11999" },
  { orders: [{ lines: [{ quantity: 3, unitPrice: 333 }, { quantity: 7, unitPrice: 1429 }] }, { lines: [{ quantity: 1, unitPrice: 1 }] }], text: "Orders: 2\nItems: 11\nSubtotal: 110.03\nDiscount: 5.50\nTax: 20.91\nTotal: 125.44", csv: "orders,items,subtotal,discount,tax,total\n2,11,11003,550,2091,12544" },
];

test("both outputs are byte for byte what they were", () => {
  for (const c of cases) {
    assert.equal(renderText(c.orders), c.text);
    assert.equal(renderCsv(c.orders), c.csv);
  }
});

test("computeTotals returns the numbers", () => {
  assert.deepEqual(computeTotals(cases[4].orders), { orders: 2, items: 11, subtotal: 11003, discount: 550, tax: 2091, total: 12544 });
  assert.deepEqual(computeTotals([]), { orders: 0, items: 0, subtotal: 0, discount: 0, tax: 0, total: 0 });
});
