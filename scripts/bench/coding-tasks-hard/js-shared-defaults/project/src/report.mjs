import { resolveConfig } from "./config.mjs";
import { formatAmount } from "./format.mjs";

const cellOf = (row, column, cfg) => (column === "total" ? formatAmount(row.qty * row.price, cfg) : String(row[column] ?? ""));

/**
 * A plain-text report of `rows` ({ name, qty, price }): a header, one line
 * per row with the asked columns (the total column is always there), and
 * the grand total.
 */
export function renderReport(rows, overrides) {
  const cfg = resolveConfig(overrides);
  if (!cfg.columns.includes("total")) cfg.columns.push("total");
  const header = cfg.columns.map((c) => (c === "total" ? cfg.labels.total : c)).join(" | ");
  const lines = rows.map((row) => cfg.columns.map((c) => cellOf(row, c, cfg)).join(" | "));
  const sum = rows.reduce((s, row) => s + row.qty * row.price, 0);
  return [header, ...lines, `${cfg.labels.total}: ${formatAmount(sum, cfg)}`].join("\n");
}
