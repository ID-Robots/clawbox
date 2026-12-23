"use client";

import type { CSSProperties } from "react";
import "./style.css";
import { FOREIGN } from "../../app-icons";
import type { StyleSet } from "../types";

/** Thick clear glass with a coloured light inside; another maker's mark lies behind an empty slab. The pictures are in public/desk-styles/glass, `-s` the shelf's. */
const DRAWN = new Set(["settings", "clawbox", "hermes-skills", "terminal", "coding", "files", "clawkeep", "memory-shard", "prime-radiant", "system_update", "vault", "store", "browser", "web", "vnc", "screenshot", "live-activity", "clawdle", "setup"]);
const art = (name: string) => `url("/desk-styles/glass/${name}.webp")`;

const glass: StyleSet = {
  appIcon: (id) => {
    const foreign = Object.prototype.hasOwnProperty.call(FOREIGN, id) ? FOREIGN[id] : null;
    if (!foreign && !DRAWN.has(id)) return null;
    const name = foreign ? "plate" : id;
    return (
      <span className="desk-app desk-app-glass" data-app={id} aria-hidden="true" style={{ "--dk-art": art(name), "--dk-art-s": art(`${name}-s`) } as CSSProperties}>
        {foreign && <svg viewBox="0 0 56 56" focusable="false">{foreign}</svg>}
      </span>
    );
  },
  glyphBase: "keycap",
  sounds: {
    open: [{ at: 0, hz: 1318, ms: 120, type: "sine", gain: 0.05 }, { at: 0.03, hz: 1976, ms: 160, type: "sine", gain: 0.03 }],
    press: [{ at: 0, hz: 2093, ms: 90, type: "sine", gain: 0.06 }, { at: 0, hz: 5274, ms: 30, type: "sine", gain: 0.02 }],
    close: [{ at: 0, hz: 1318, to: 1175, ms: 110, type: "sine", gain: 0.04 }],
  },
};
export default glass;
