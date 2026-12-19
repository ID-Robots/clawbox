import { deepMerge } from "./merge.mjs";

/** What every report starts from. */
export const DEFAULTS = {
  currency: "EUR",
  rounding: { decimals: 2 },
  columns: ["name", "qty", "total"],
  labels: { total: "Total" },
};

/** The settings of one report: DEFAULTS with the caller's overrides on top. */
export function resolveConfig(overrides = {}) {
  return deepMerge({}, DEFAULTS, overrides);
}
