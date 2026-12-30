/**
 * How long something took or has run, in the words of the page's language:
 * "6 days, 4 hours", "6 дни и 4 часа". The box says it as "6d 4h 12m" or as a
 * number of seconds; the browser knows the words, so there is nothing to translate.
 * At most the two biggest parts. What is not a duration comes back as it was sent.
 */
const UNITS = [["day", 86_400, "d"], ["hour", 3_600, "h"], ["minute", 60, "m"], ["second", 1, "s"]] as const;

export function durationWords(value: string | number, locale: string, length: "long" | "short" = "long"): string {
  let seconds: number;
  if (typeof value === "number") seconds = value;
  else {
    if (!/^\s*(?:\d+\s*[dhms]\s*)+$/.test(value)) return value;
    seconds = [...value.matchAll(/(\d+)\s*([dhms])/g)].reduce((sum, [, n, unit]) => sum + Number(n) * UNITS.find((one) => one[2] === unit)![1], 0);
  }
  if (!Number.isFinite(seconds) || seconds < 0) return String(value);
  let left = Math.round(seconds);
  const parts: string[] = [];
  let first = -1;
  UNITS.forEach(([unit, size], i) => {
    const n = Math.floor(left / size);
    left -= n * size;
    if (n > 0 && first < 0) first = i;
    // The next one down is still worth saying; "3 days and 12 seconds" is not.
    if (n > 0 && i - first < 2) parts.push(say(n, unit, locale, length));
  });
  if (parts.length === 0) return say(0, typeof value === "number" ? "second" : "minute", locale, length);
  return new Intl.ListFormat(locale, { type: "unit", style: length }).format(parts);
}
const say = (n: number, unit: string, locale: string, unitDisplay: "long" | "short") => new Intl.NumberFormat(locale, { style: "unit", unit, unitDisplay }).format(n);
