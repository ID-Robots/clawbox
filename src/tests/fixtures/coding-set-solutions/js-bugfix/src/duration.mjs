// Parse a human duration like "1h30m", "45s" or "2h 5m 10s" into seconds.
const UNIT_SECONDS = { h: 3600, m: 60, s: 1 };

export function parseDuration(text) {
  if (typeof text !== "string") throw new TypeError("duration must be a string");
  const compact = text.replace(/\s+/g, "").toLowerCase();
  if (!compact || !/^(\d+[hms])+$/.test(compact)) throw new Error(`not a duration: ${text}`);
  let total = 0;
  for (const [, amount, unit] of compact.matchAll(/(\d+)([hms])/g)) {
    total += Number(amount) * UNIT_SECONDS[unit];
  }
  return total;
}

export function formatDuration(seconds) {
  const h = Math.floor(seconds / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  const s = seconds % 60;
  return [h ? `${h}h` : "", m ? `${m}m` : "", s || (!h && !m) ? `${s}s` : ""].join("");
}
