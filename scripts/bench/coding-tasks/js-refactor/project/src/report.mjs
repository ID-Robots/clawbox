// Order reports in two formats. Prices are in cents.

export function renderText(orders) {
  let subtotal = 0;
  let items = 0;
  for (const order of orders) {
    for (const line of order.lines) {
      subtotal += line.quantity * line.unitPrice;
      items += line.quantity;
    }
  }
  let discount = 0;
  if (subtotal >= 10000) discount = Math.round(subtotal * 0.05);
  const tax = Math.round((subtotal - discount) * 0.2);
  const total = subtotal - discount + tax;
  const money = (c) => (c / 100).toFixed(2);
  return [
    `Orders: ${orders.length}`,
    `Items: ${items}`,
    `Subtotal: ${money(subtotal)}`,
    `Discount: ${money(discount)}`,
    `Tax: ${money(tax)}`,
    `Total: ${money(total)}`,
  ].join("\n");
}

export function renderCsv(orders) {
  let subtotal = 0;
  let items = 0;
  for (const order of orders) {
    for (const line of order.lines) {
      subtotal += line.quantity * line.unitPrice;
      items += line.quantity;
    }
  }
  let discount = 0;
  if (subtotal >= 10000) discount = Math.round(subtotal * 0.05);
  const tax = Math.round((subtotal - discount) * 0.2);
  const total = subtotal - discount + tax;
  return ["orders,items,subtotal,discount,tax,total", [orders.length, items, subtotal, discount, tax, total].join(",")].join("\n");
}
