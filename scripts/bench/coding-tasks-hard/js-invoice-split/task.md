src/invoice.mjs has grown too big. Split it up:

- src/money.mjs: everything that rounds or formats amounts. After the split, `Math.round` and `.toFixed(` appear nowhere in src/ except in this file.
- src/tax.mjs: `TAX_RATES` and `taxFor`.
- src/format.mjs: `formatInvoice` and `toCsv`.
- src/invoice.mjs keeps creating invoices, lines and totals, and still exports everything it exports today (re-exporting is fine).

This is a pure refactor and the public API must stay byte-identical: src/index.mjs and src/invoice.mjs export the same names (the default export too), every function keeps its name and its `length`, and every call gives exactly the same result as today — the same text, the same numbers, the same errors with the same messages — for every input, not only the ones the tests use. Customers diff our output. Keep the tests in test/ as they are and green (`node --test`). No packages.
