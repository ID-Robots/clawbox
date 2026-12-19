// Invoices: lines, discounts, tax, totals, and the text and CSV a customer gets.
// Amounts are whole cents everywhere.

export class InvoiceError extends Error {
  constructor(message) {
    super(message);
    this.name = "InvoiceError";
  }
}

export const TAX_RATES = Object.freeze({ standard: 20, reduced: 9, zero: 0 });

const CURRENCIES = ["EUR", "GBP", "USD"];
const SYMBOLS = { EUR: "€", GBP: "£" };

/** A line amount to whole cents. */
function roundHalf(x) {
  return Math.round(x);
}

/** A tax amount to whole cents. */
function round(x) {
  return Number(x.toFixed(0));
}

/** "€1,234.50", "-£0.05", "12.00 USD". */
function money(cents, currency) {
  const sign = cents < 0 ? "-" : "";
  const abs = Math.abs(cents);
  const whole = String(Math.floor(abs / 100)).replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  const amount = `${whole}.${String(abs % 100).padStart(2, "0")}`;
  return SYMBOLS[currency] ? `${sign}${SYMBOLS[currency]}${amount}` : `${sign}${amount} ${currency}`;
}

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
  return roundHalf((line.qty * line.unitCents * (100 - line.discountPct)) / 100);
}

/** The tax on `amountCents` under `rule`, rounded to the cent. */
export function taxFor(amountCents, rule) {
  if (!Object.hasOwn(TAX_RATES, rule)) throw new InvoiceError(`unknown tax rule: ${rule}`);
  return round((amountCents * TAX_RATES[rule]) / 100);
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

const pad = (left, right, width) => left + " ".repeat(Math.max(1, width - left.length - right.length)) + right;

/** The invoice as plain text, `width` columns wide. */
export function formatInvoice(invoice, { width = 40 } = {}) {
  if (!Number.isInteger(width) || width < 24) throw new InvoiceError(`width must be an integer of at least 24, got ${width}`);
  const t = totals(invoice);
  const out = [`Invoice ${invoice.number}`, `Customer: ${invoice.customer}`, ""];
  for (const line of invoice.lines) {
    const label = `${line.qty} x ${line.description}${line.discountPct ? ` (-${line.discountPct}%)` : ""}`;
    const amount = money(lineAmount(line), invoice.currency);
    const room = width - amount.length - 1;
    out.push(pad(label.length > room ? label.slice(0, room - 1) + "…" : label, amount, width));
  }
  out.push("-".repeat(width));
  out.push(pad("Net", money(t.net, invoice.currency), width));
  for (const [rule, tax] of Object.entries(t.taxByRule)) out.push(pad(`Tax ${rule} ${TAX_RATES[rule]}%`, money(tax, invoice.currency), width));
  out.push(pad("Total", money(t.gross, invoice.currency), width));
  return out.join("\n");
}

const csvField = (value, sep) => {
  const s = String(value);
  return s.includes(sep) || s.includes('"') || s.includes("\n") ? `"${s.replace(/"/g, '""')}"` : s;
};

/** One row per line, then the totals; amounts as plain decimals. */
export function toCsv(invoice, sep = ",") {
  if (typeof sep !== "string" || sep.length !== 1 || sep === '"' || sep === "\n") throw new InvoiceError(`bad separator: ${JSON.stringify(sep)}`);
  const plain = (cents) => (cents / 100).toFixed(2);
  const rows = [["description", "qty", "unit", "discount", "tax_rule", "amount"]];
  for (const line of invoice.lines) rows.push([line.description, line.qty, plain(line.unitCents), line.discountPct, line.taxRule, plain(lineAmount(line))]);
  const t = totals(invoice);
  rows.push(["net", "", "", "", "", plain(t.net)], ["tax", "", "", "", "", plain(t.tax)], ["total", "", "", "", "", plain(t.gross)]);
  return rows.map((r) => r.map((v) => csvField(v, sep)).join(sep)).join("\n") + "\n";
}

export default { createInvoice, addLine, lineAmount, taxFor, totals, formatInvoice, toCsv, TAX_RATES, InvoiceError };
