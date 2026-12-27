/** The keyboard's arithmetic for the desk's menus and grids; no DOM, so it is tested as it is. */

/** The next index `step` away, round the ends. From nothing (−1), down is the first and up the last. */
export function wrapIndex(at: number, step: 1 | -1, count: number): number {
  if (count === 0) return -1;
  if (at < 0) return step > 0 ? 0 : count - 1;
  return (at + step + count) % count;
}

/** The next label after `at` that starts with what was typed; one letter repeated walks through its matches. −1: none. */
export function typeAheadIndex(labels: readonly string[], typed: string, at: number): number {
  const word = typed.toLowerCase();
  const same = [...word].every((c) => c === word[0]);
  const query = same ? word[0] : word;
  if (!query) return -1;
  const from = same ? at + 1 : Math.max(0, at);
  for (let i = 0; i < labels.length; i += 1) {
    const index = (from + i) % labels.length;
    if (labels[index].trim().toLowerCase().startsWith(query)) return index;
  }
  return -1;
}

interface Box { left: number; top: number; width: number; height: number }

/** The nearest box in an arrow's direction, straight ahead before off to the side. −1: none. */
export function spatialNext(from: Box, boxes: readonly Box[], key: string): number {
  const x = from.left + from.width / 2;
  const y = from.top + from.height / 2;
  let best = -1;
  let cost = Infinity;
  boxes.forEach((box, i) => {
    const dx = box.left + box.width / 2 - x;
    const dy = box.top + box.height / 2 - y;
    const ahead = key === "ArrowRight" ? dx : key === "ArrowLeft" ? -dx : key === "ArrowDown" ? dy : -dy;
    const aside = Math.abs(key === "ArrowRight" || key === "ArrowLeft" ? dy : dx);
    // Two pixels: icons of one row are not above or below one another.
    if (ahead <= 2 || aside > ahead * 2) return;
    const c = ahead + aside * 3;
    if (c < cost) { cost = c; best = i; }
  });
  return best;
}
