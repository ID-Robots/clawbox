/**
 * How old this ClawBox is, in calendar terms (TASK-3940): the days are the
 * box's own ("YYYY-MM-DD" in its time zone, worked out by
 * src/lib/system-birthday.ts), so nothing here reads a clock.
 *
 * Client-safe: Settings > About and the birthday toast format with it.
 */

export interface SystemAge {
  years: number;
  months: number;
  days: number;
}

const DAY_MS = 86_400_000;

function utcDay(day: string): number {
  return Date.parse(`${day}T00:00:00Z`);
}

/** The day `count` months after `day`; a day that month does not have is its last one (29 February + 12 = 28 February). */
function addMonths(day: string, count: number): number {
  const [y, m, d] = day.split("-").map(Number);
  const lastDay = new Date(Date.UTC(y, m + count, 0)).getUTCDate();
  return Date.UTC(y, m - 1 + count, Math.min(d, lastDay));
}

/** Whole years, months and days from `since` to `today`; null when `today` is before it. */
export function ageBetween(since: string, today: string): SystemAge | null {
  const now = utcDay(today);
  if (!(now >= utcDay(since))) return null;
  const [y1, m1] = since.split("-").map(Number);
  const [y2, m2] = today.split("-").map(Number);
  let months = (y2 - y1) * 12 + (m2 - m1);
  if (addMonths(since, months) > now) months -= 1;
  return {
    years: Math.floor(months / 12),
    months: months % 12,
    days: Math.round((now - addMonths(since, months)) / DAY_MS),
  };
}

/** "10 months, 23 days" in the language `tag`, without the units that are 0; "today" on the first day. */
export function formatAge(age: SystemAge, tag: string): string {
  const units = ([["year", age.years], ["month", age.months], ["day", age.days]] as const).filter(([, n]) => n > 0);
  if (units.length === 0) return new Intl.RelativeTimeFormat(tag, { numeric: "auto" }).format(0, "day");
  return new Intl.ListFormat(tag, { type: "unit", style: "long" }).format(
    units.map(([unit, n]) => new Intl.NumberFormat(tag, { style: "unit", unit, unitDisplay: "long" }).format(n)),
  );
}

/** "1 February 2026" in the language `tag`. */
export function formatDay(day: string, tag: string): string {
  return new Date(utcDay(day)).toLocaleDateString(tag, { dateStyle: "long", timeZone: "UTC" });
}
