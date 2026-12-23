"use client";

import "./style.css";
import { FOREIGN } from "../../app-icons";
import type { StyleSet } from "../types";

/** The apps drawn for this style: public/desk-styles/sticker/<app>.webp, and <app>-s.webp for the shelf and the menus. */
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
        <img key={size} className={`stk-art${size}`} src={`/desk-styles/sticker/${name}${size}.webp`} alt="" draggable={false} />
      ))}
    </>
  );
}

function appIcon(id: string) {
  const mark = Object.prototype.hasOwnProperty.call(FOREIGN, id) ? FOREIGN[id] : null;
  if (!mark && !DRAWN.has(id)) return null;
  return (
    <span className="desk-app stk" data-app={id} data-foreign={mark ? "" : undefined} aria-hidden="true">
      <Art name={mark ? "plate" : id} />
      {/* Another maker's mark, as it is, on a blank sticker. */}
      {mark && <svg className="stk-mark" viewBox="0 0 56 56" focusable="false">{mark}</svg>}
    </span>
  );
}

const sticker: StyleSet = {
  appIcon,
  glyphBase: "keycap",
  // Vinyl coming off its sheet: up, and pressed down.
  sounds: {
    open: [{ at: 0, hz: 480, to: 900, ms: 70, type: "sine", gain: 0.08 }, { at: 0.02, hz: 2600, to: 3400, ms: 30, type: "triangle", gain: 0.012 }],
    press: [{ at: 0, hz: 700, to: 420, ms: 45, type: "sine", gain: 0.13 }],
    close: [{ at: 0, hz: 760, to: 400, ms: 60, type: "sine", gain: 0.07 }],
  },
};
export default sticker;
