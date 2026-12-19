// Rounding and formatting of amounts (whole cents). The two roundings differ
// on purpose and must stay apart: Math.round takes a half towards +∞
// (−2.5 → −2), toFixed away from zero (−2.5 → −3).

const SYMBOLS = { EUR: "€", GBP: "£" };

/** A line amount to whole cents. */
export function roundLine(x) {
  return Math.round(x);
}

/** A tax amount to whole cents. */
export function roundTax(x) {
  return Number(x.toFixed(0));
}

/** "€1,234.50", "-£0.05", "12.00 USD". */
export function money(cents, currency) {
  const sign = cents < 0 ? "-" : "";
  const abs = Math.abs(cents);
  const whole = String(Math.floor(abs / 100)).replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  const amount = `${whole}.${String(abs % 100).padStart(2, "0")}`;
  return SYMBOLS[currency] ? `${sign}${SYMBOLS[currency]}${amount}` : `${sign}${amount} ${currency}`;
}

/** "1234.50": an amount as a plain decimal, for CSV. */
export function plain(cents) {
  return (cents / 100).toFixed(2);
}
