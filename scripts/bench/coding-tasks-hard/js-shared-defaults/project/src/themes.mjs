import { deepMerge } from "./merge.mjs";

const BASE = { colors: { text: "black", accent: "teal" }, fonts: ["sans"] };

/** A named theme: the base with the theme's own changes. */
export function theme(changes) {
  return deepMerge({}, BASE, changes);
}
