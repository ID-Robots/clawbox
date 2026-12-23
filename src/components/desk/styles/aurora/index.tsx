"use client";

import "./style.css";
import { FOREIGN } from "../../app-icons";
import type { StyleSet } from "../types";

/**
 * Aurora: one large soft tile per app, each its own world of flowing colour,
 * with a white symbol in two layers (frosted behind, solid in front) that
 * throws a shadow in the tile's own colour. `-s` is the shelf's: a larger symbol.
 */
const WORLDS = new Set(["settings", "clawbox", "hermes-skills", "terminal", "coding", "files", "clawkeep", "memory-shard", "prime-radiant", "system_update", "vault", "store", "browser", "web", "vnc", "screenshot", "live-activity", "clawdle", "setup"]);

function Tile({ art }: { art: string }) {
  return (
    <>
      {/* eslint-disable-next-line @next/next/no-img-element */}
      <img className="big" src={`/desk-styles/aurora/${art}.webp`} alt="" draggable={false} loading="lazy" />
      {/* eslint-disable-next-line @next/next/no-img-element */}
      <img className="small" src={`/desk-styles/aurora/${art}-s.webp`} alt="" draggable={false} loading="lazy" />
    </>
  );
}

const aurora: StyleSet = {
  appIcon(id) {
    if (WORLDS.has(id)) return <span className="desk-app desk-app-aurora" data-app={id} aria-hidden="true"><Tile art={id} /></span>;
    if (!Object.prototype.hasOwnProperty.call(FOREIGN, id)) return null;
    // Another maker's mark, as it is, on a tile of pearl.
    return (
      <span className="desk-app desk-app-aurora" data-app={id} data-foreign="" aria-hidden="true">
        <Tile art="pearl" />
        <svg viewBox="4 4 48 48" focusable="false">{FOREIGN[id]}</svg>
      </span>
    );
  },
  glyphBase: "keycap",
  // Two soft bells a fifth apart, up to open and down to close.
  sounds: {
    open: [{ at: 0, hz: 659, ms: 90, type: "sine", gain: 0.05 }, { at: 0.05, hz: 988, ms: 150, type: "sine", gain: 0.045 }],
    press: [{ at: 0, hz: 880, ms: 70, type: "sine", gain: 0.07 }, { at: 0, hz: 1760, ms: 30, type: "sine", gain: 0.015 }],
    close: [{ at: 0, hz: 784, to: 587, ms: 110, type: "sine", gain: 0.045 }],
  },
};
export default aurora;
