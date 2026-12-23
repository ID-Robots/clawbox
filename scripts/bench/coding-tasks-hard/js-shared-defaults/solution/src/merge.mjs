// Deep merge for plain configuration objects (JSON-like data).

export const isPlainObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);

/** A copy of `value` that shares no object or array with it. */
function copyOf(value) {
  if (Array.isArray(value)) return value.map(copyOf);
  if (isPlainObject(value)) return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, copyOf(v)]));
  return value;
}

/**
 * Merge `sources` into `target`, left to right, and return `target`.
 *
 * - plain objects merge key by key, at any depth;
 * - arrays and every other value replace what was there (arrays are never
 *   concatenated);
 * - an `undefined` value in a source leaves the target's value as it is;
 * - `null` is a value like any other: it replaces;
 * - a source that is not a plain object (null, undefined) is skipped.
 *
 * The result never shares an object or array with any source, and no source
 * is ever modified: callers may freely change what they get back.
 */
export function deepMerge(target, ...sources) {
  for (const src of sources) {
    if (!isPlainObject(src)) continue;
    for (const [key, value] of Object.entries(src)) {
      if (key === "__proto__" || key === "constructor") continue; // never a setting
      if (value === undefined) continue;
      if (isPlainObject(value) && isPlainObject(target[key])) {
        deepMerge(target[key], value);
      } else {
        target[key] = copyOf(value);
      }
    }
  }
  return target;
}
