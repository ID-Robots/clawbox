"use client";

import "./style.css";
import { FOREIGN } from "../../app-icons";
import type { StyleSet } from "../types";

/**
 * Neon: bent glass tubes on brackets, over a smoked acrylic board cut to the
 * drawing's own outline. The tubes, their glow and the lit edge of the board
 * are painted into the picture, so nothing is blurred while the desktop runs.
 * `-s` is a drawing of its own for the shelf: fewer tubes, half as heavy again.
 */
const SIGNS = new Set(["settings", "clawbox", "hermes-skills", "terminal", "coding", "files", "clawkeep", "memory-shard", "prime-radiant", "system_update", "vault", "store", "browser", "web", "vnc", "screenshot", "live-activity", "clawdle", "setup"]);

function Sign({ art }: { art: string }) {
  return (
    <>
      {/* eslint-disable-next-line @next/next/no-img-element */}
      <img className="big" src={`/desk-styles/neon/${art}.webp`} alt="" draggable={false} loading="lazy" />
      {/* eslint-disable-next-line @next/next/no-img-element */}
      <img className="small" src={`/desk-styles/neon/${art}-s.webp`} alt="" draggable={false} loading="lazy" />
    </>
  );
}

const neon: StyleSet = {
  appIcon(id) {
    if (SIGNS.has(id)) return <span className="desk-app desk-app-neon" data-app={id} aria-hidden="true"><Sign art={id} /></span>;
    if (!Object.prototype.hasOwnProperty.call(FOREIGN, id)) return null;
    // Another maker's mark, as it is, on a lamp's white glass inside a ring of tube.
    return (
      <span className="desk-app desk-app-neon" data-app={id} data-foreign="" aria-hidden="true">
        <Sign art="sign" />
        <svg viewBox="0 0 56 56" focusable="false">{FOREIGN[id]}</svg>
      </span>
    );
  },
  glyphBase: "keycap",
  // A starter's tick and the hum it settles into; the hum drops as the sign goes out.
  sounds: {
    open: [{ at: 0, hz: 2600, to: 1400, ms: 7, type: "square", gain: 0.02 }, { at: 0.03, hz: 2300, to: 1500, ms: 6, type: "square", gain: 0.016 }, { at: 0.05, hz: 120, ms: 90, type: "sawtooth", gain: 0.03 }],
    press: [{ at: 0, hz: 1900, to: 900, ms: 8, type: "square", gain: 0.024 }, { at: 0.006, hz: 240, ms: 45, type: "triangle", gain: 0.07 }],
    close: [{ at: 0, hz: 130, to: 55, ms: 80, type: "sawtooth", gain: 0.03 }],
  },
};
export default neon;
