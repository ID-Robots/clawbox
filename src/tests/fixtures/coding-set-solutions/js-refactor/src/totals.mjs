// The totals both report formats show. Money in cents.
export function computeTotals(orders) {
  let subtotal = 0;
  let items = 0;
  for (const order of orders) {
    for (const line of order.lines) {
      subtotal += line.quantity * line.unitPrice;
      items += line.quantity;
    }
  }
  const discount = subtotal >= 10000 ? Math.round(subtotal * 0.05) : 0;
  const tax = Math.round((subtotal - discount) * 0.2);
  return { orders: orders.length, items, subtotal, discount, tax, total: subtotal - discount + tax };
}
