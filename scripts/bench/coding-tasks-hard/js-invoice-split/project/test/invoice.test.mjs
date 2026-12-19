import { test } from "node:test";
import assert from "node:assert/strict";
import invoicing, { addLine, createInvoice, formatInvoice, InvoiceError, toCsv, totals } from "../src/index.mjs";

const inv = () => {
  let i = createInvoice({ number: "INV-0042", customer: "Ada" });
  i = addLine(i, { description: "Consulting", qty: 3, unitCents: 12000 });
  i = addLine(i, { description: "Book", qty: 1, unitCents: 2599, discountPct: 10, taxRule: "reduced" });
  return i;
};

test("totals", () => {
  assert.deepEqual(totals(inv()), { net: 38339, tax: 7411, gross: 45750, taxByRule: { standard: 7200, reduced: 211 } });
});

test("text", () => {
  assert.equal(formatInvoice(inv()), [
    "Invoice INV-0042",
    "Customer: Ada",
    "",
    "3 x Consulting                   €360.00",
    "1 x Book (-10%)                   €23.39",
    "----------------------------------------",
    "Net                              €383.39",
    "Tax standard 20%                  €72.00",
    "Tax reduced 9%                     €2.11",
    "Total                            €457.50",
  ].join("\n"));
});

test("csv", () => {
  assert.equal(toCsv(inv()).split("\n")[2], "Book,1,25.99,10,reduced,23.39");
});

test("errors", () => {
  assert.throws(() => createInvoice({ number: "42", customer: "Ada" }), InvoiceError);
  assert.equal(invoicing.createInvoice, createInvoice);
});
