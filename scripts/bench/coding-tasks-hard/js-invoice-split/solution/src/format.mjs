// The text and CSV a customer gets.
import { InvoiceError } from "./errors.mjs";
import { lineAmount, totals } from "./invoice.mjs";
import { money, plain } from "./money.mjs";
import { TAX_RATES } from "./tax.mjs";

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
  const rows = [["description", "qty", "unit", "discount", "tax_rule", "amount"]];
  for (const line of invoice.lines) rows.push([line.description, line.qty, plain(line.unitCents), line.discountPct, line.taxRule, plain(lineAmount(line))]);
  const t = totals(invoice);
  rows.push(["net", "", "", "", "", plain(t.net)], ["tax", "", "", "", "", plain(t.tax)], ["total", "", "", "", "", plain(t.gross)]);
  return rows.map((r) => r.map((v) => csvField(v, sep)).join(sep)).join("\n") + "\n";
}
