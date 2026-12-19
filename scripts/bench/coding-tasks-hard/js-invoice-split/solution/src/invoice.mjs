// Invoices: lines, discounts and totals. Amounts are whole cents everywhere.
// Tax rules live in tax.mjs, rounding and amounts in money.mjs, the text and
// CSV in format.mjs; everything is exported from here as before.
import { InvoiceError } from "./errors.mjs";
import { roundLine } from "./money.mjs";
import { TAX_RATES, taxFor } from "./tax.mjs";
import { formatInvoice, toCsv } from "./format.mjs";

export { InvoiceError, TAX_RATES, taxFor, formatInvoice, toCsv };

const CURRENCIES = ["EUR", "GBP", "USD"];

export function createInvoice({ number, customer, currency = "EUR", taxRule = "standard" } = {}) {
  if (typeof number !== "string" || !/^INV-\d{4,}$/.test(number)) throw new InvoiceError(`bad invoice number: ${number}`);
  if (typeof customer !== "string" || !customer.trim()) throw new InvoiceError("customer is required");
  if (!CURRENCIES.includes(currency)) throw new InvoiceError(`unsupported currency: ${currency}`);
  if (!Object.hasOwn(TAX_RATES, taxRule)) throw new InvoiceError(`unknown tax rule: ${taxRule}`);
  return { number, customer: customer.trim(), currency, taxRule, lines: [] };
}

export function addLine(invoice, { description, qty, unitCents, discountPct = 0, taxRule }) {
  if (typeof description !== "string" || !description) throw new InvoiceError("description is required");
  if (!Number.isInteger(qty) || qty === 0) throw new InvoiceError(`qty must be a non-zero integer, got ${qty}`);
  if (!Number.isInteger(unitCents) || unitCents < 0) throw new InvoiceError(`unitCents must be a whole number of cents, got ${unitCents}`);
  if (typeof discountPct !== "number" || !(discountPct >= 0 && discountPct <= 100)) throw new InvoiceError(`discountPct must be 0-100, got ${discountPct}`);
  const rule = taxRule ?? invoice.taxRule;
  if (!Object.hasOwn(TAX_RATES, rule)) throw new InvoiceError(`unknown tax rule: ${rule}`);
  return { ...invoice, lines: [...invoice.lines, { description, qty, unitCents, discountPct, taxRule: rule }] };
}

/** What a line costs: qty × unit price, less its discount, rounded to the cent. */
export function lineAmount(line) {
  return roundLine((line.qty * line.unitCents * (100 - line.discountPct)) / 100);
}

/** Net, tax and gross; tax is charged per tax rule on the sum of its lines. */
export function totals(invoice) {
  const byRule = new Map();
  for (const line of invoice.lines) byRule.set(line.taxRule, (byRule.get(line.taxRule) ?? 0) + lineAmount(line));
  const taxByRule = {};
  let net = 0;
  let tax = 0;
  for (const [rule, amount] of byRule) {
    net += amount;
    taxByRule[rule] = taxFor(amount, rule);
    tax += taxByRule[rule];
  }
  return { net, tax, gross: net + tax, taxByRule };
}

export default { createInvoice, addLine, lineAmount, taxFor, totals, formatInvoice, toCsv, TAX_RATES, InvoiceError };
