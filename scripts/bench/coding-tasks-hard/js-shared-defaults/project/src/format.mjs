/** An amount as the report prints it: rounded to cfg.rounding.decimals, then the currency. */
export function formatAmount(value, cfg) {
  const d = cfg.rounding.decimals;
  return `${value.toFixed(d)} ${cfg.currency}`;
}
