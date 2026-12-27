import { formatBytes as formatByteCount } from "@/lib/format-bytes";

// The System page's figures take the UI locale: a German desktop read
// "5.8 GB", "56.1°C" and "Load 2.69" between German words (locale sweep
// DE-11, 2026-09-07). Fraction digits are pinned at both ends and grouping is
// off, so the English figures are exactly what `toFixed` printed before — it
// never grouped, and a grouped "1.010" is a fraction to a German reader.
export function localeFixed(n: number, digits: number, locale: string): string {
  return n.toLocaleString(locale, { minimumFractionDigits: digits, maximumFractionDigits: digits, useGrouping: false });
}

// The stats route hands the disk figures over as `df -h` printed them —
// "391G", "5.8G": the English decimal point, and a unit style ("G") the
// memory line above it does not use ("GB"). Read the figure back into bytes
// (`-h` is binary: K, M, G, T… are powers of 1024, at most one decimal) and
// print it through the UI locale like every other size on the page. A string
// df wrote some other way — "-" for a pseudo filesystem — is shown as sent.
const DF_HUMAN_UNITS = "KMGTPE";

export function diskFigure(raw: string, locale: string): string {
  const m = /^(\d+(?:[.,]\d+)?)([KMGTPE])?$/.exec(raw.trim());
  if (!m) return raw;
  const bytes = Number(m[1].replace(",", ".")) * 1024 ** (m[2] ? DF_HUMAN_UNITS.indexOf(m[2]) + 1 : 0);
  return formatByteCount(bytes, locale) ?? "0 B";
}

export function formatBytes(b: number, locale: string): string {
  if (!b) return "0 B";
  const u = ["B", "KB", "MB", "GB", "TB"];
  const i = Math.floor(Math.log(b) / Math.log(1024));
  return localeFixed(b / Math.pow(1024, i), 1, locale) + " " + u[i];
}

/** The stats route sends load averages as `toFixed(2)` strings; a value that
 *  is not a number is shown as sent rather than as "NaN". */
export function formatLoad(load: string | number, locale: string): string {
  const n = Number(load);
  return Number.isFinite(n) ? localeFixed(n, 2, locale) : String(load);
}

/** A share of something, on its bar: red from 90, orange from 70, yellow from 50, cyan below. */
export function barColor(percent: number): string {
  return percent >= 90 ? "#ef4444" : percent >= 70 ? "#f97316" : percent >= 50 ? "#eab308" : "#06b6d4";
}

/** The temperature's bar: red over 80 °C, orange over 60 °C, cyan below. */
export function temperatureColor(celsius: number): string {
  return celsius > 80 ? "#ef4444" : celsius > 60 ? "#f97316" : "#22d3ee";
}
