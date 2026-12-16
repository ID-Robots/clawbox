// Order reports in two formats. Prices are in cents.
import { computeTotals } from "./totals.mjs";

export function renderText(orders) {
  const t = computeTotals(orders);
  const money = (c) => (c / 100).toFixed(2);
  return [
    `Orders: ${t.orders}`,
    `Items: ${t.items}`,
    `Subtotal: ${money(t.subtotal)}`,
    `Discount: ${money(t.discount)}`,
    `Tax: ${money(t.tax)}`,
    `Total: ${money(t.total)}`,
  ].join("\n");
}

export function renderCsv(orders) {
  const t = computeTotals(orders);
  return ["orders,items,subtotal,discount,tax,total", [t.orders, t.items, t.subtotal, t.discount, t.tax, t.total].join(",")].join("\n");
}
