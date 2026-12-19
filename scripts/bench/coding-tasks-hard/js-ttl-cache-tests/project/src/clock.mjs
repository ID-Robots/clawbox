/** A clock for tests: `now()` only moves when told to. */
export function manualClock(start = 0) {
  let t = start;
  return {
    now: () => t,
    advance(ms) { t += ms; },
  };
}
