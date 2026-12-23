"use client";

import "./style.css";
import { FOREIGN } from "../../app-icons";
import type { StyleSet } from "../types";

/** The apps drawn for this style: public/desk-styles/shell/<app>.webp, and <app>-s.webp for the shelf and the menus. */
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
        <img key={size} className={`shl-art${size}`} src={`/desk-styles/shell/${name}${size}.webp`} alt="" draggable={false} />
      ))}
    </>
  );
}

function appIcon(id: string) {
  const mark = Object.prototype.hasOwnProperty.call(FOREIGN, id) ? FOREIGN[id] : null;
  if (!mark && !DRAWN.has(id)) return null;
  return (
    <span className="desk-app shl" data-app={id} data-foreign={mark ? "" : undefined} aria-hidden="true">
      <Art name={mark ? "plate" : id} />
      {/* Another maker's mark, as it is, on a blank mother-of-pearl plate. */}
      {mark && <svg className="shl-mark" viewBox="0 0 56 56" focusable="false">{mark}</svg>}
    </span>
  );
}

const shell: StyleSet = {
  appIcon,
  glyphBase: "keycap",
  // Two hard shells touching.
  sounds: {
    open: [{ at: 0, hz: 1250, to: 1100, ms: 22, type: "sine", gain: 0.08 }, { at: 0.035, hz: 1650, to: 1500, ms: 26, type: "sine", gain: 0.06 }],
    press: [{ at: 0, hz: 1400, to: 950, ms: 26, type: "sine", gain: 0.12 }, { at: 0, hz: 240, to: 160, ms: 30, type: "triangle", gain: 0.08 }],
    close: [{ at: 0, hz: 1100, to: 850, ms: 28, type: "sine", gain: 0.07 }],
  },
};
export default shell;
