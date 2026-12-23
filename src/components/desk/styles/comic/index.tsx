"use client";

import "./style.css";
import { FOREIGN } from "../../app-icons";
import type { StyleSet } from "../types";

/** The apps drawn for this style: public/desk-styles/comic/<app>.webp, and <app>-s.webp for the shelf and the menus. */
const DRAWN: ReadonlySet<string> = new Set([
  "settings", "clawbox", "hermes-skills", "terminal", "coding", "files", "clawkeep", "memory-shard", "prime-radiant", "system_update",
  "vault", "store", "browser", "web", "vnc", "screenshot", "live-activity", "clawdle", "setup",
]);

/** Both sizes are in the page; the stylesheet shows the one its tile is made for. */
function Art({ name }: { name: string }) {
  return (
    <>
      {["", "-s"].map((size) => (
        // Never a drag source, like the shipped icons: a held touch on a draggable picture ends the desktop's own long press.
        // eslint-disable-next-line @next/next/no-img-element
        <img key={size} className={`cm-art${size}`} src={`/desk-styles/comic/${name}${size}.webp`} alt="" draggable={false} />
      ))}
    </>
  );
}

/** The halftone burst behind an icon: a turned grid of round-capped points, smaller the further out, one path per size. */
const BURST = (() => {
  const step = 2.8, sizes = new Map<number, string>();
  for (let i = -13; i <= 13; i += 1) for (let j = -13; j <= 13; j += 1) {
    if ((i + j) % 2) continue;
    const width = Math.round(9.4 * Math.min(1, Math.max(0, (35 - Math.hypot(i, j) * step) / 17))) / 2;
    if (width >= 1) sizes.set(width, `${sizes.get(width) ?? ""}M${(28 + i * step).toFixed(1)} ${(28 + j * step).toFixed(1)}h0`);
  }
  return [...sizes].map(([width, d]) => <path key={width} strokeWidth={width} d={d} />);
})();

function appIcon(id: string) {
  const mark = Object.prototype.hasOwnProperty.call(FOREIGN, id) ? FOREIGN[id] : null;
  if (!mark && !DRAWN.has(id)) return null;
  return (
    <span className="desk-app cm" data-app={id} data-foreign={mark ? "" : undefined} aria-hidden="true">
      <svg className="cm-burst" viewBox="0 0 56 56" focusable="false">{BURST}</svg>
      <Art name={mark ? "plate" : id} />
      {/* Another maker's mark, as it is, on a blank panel. */}
      {mark && <svg className="cm-mark" viewBox="0 0 56 56" focusable="false">{mark}</svg>}
    </span>
  );
}

const comic: StyleSet = {
  appIcon,
  glyphBase: "keycap",
  // A flick of paper, a small "pop".
  sounds: {
    open: [{ at: 0, hz: 320, to: 760, ms: 60, type: "triangle", gain: 0.1 }],
    press: [{ at: 0, hz: 620, to: 180, ms: 55, type: "triangle", gain: 0.16 }, { at: 0, hz: 1900, to: 700, ms: 12, type: "square", gain: 0.015 }],
    close: [{ at: 0, hz: 520, to: 240, ms: 55, type: "triangle", gain: 0.08 }],
  },
};
export default comic;
