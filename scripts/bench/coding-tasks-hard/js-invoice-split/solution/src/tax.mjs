import { InvoiceError } from "./errors.mjs";
import { roundTax } from "./money.mjs";

export const TAX_RATES = Object.freeze({ standard: 20, reduced: 9, zero: 0 });

/** The tax on `amountCents` under `rule`, rounded to the cent. */
export function taxFor(amountCents, rule) {
  if (!Object.hasOwn(TAX_RATES, rule)) throw new InvoiceError(`unknown tax rule: ${rule}`);
  return roundTax((amountCents * TAX_RATES[rule]) / 100);
}
