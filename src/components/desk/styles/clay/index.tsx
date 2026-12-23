"use client";

import type { CSSProperties } from "react";
import "./style.css";
import { FOREIGN } from "../../app-icons";
import type { StyleSet } from "../types";

/** Hand-made clay figures with no tile; another maker's mark is pressed on a cushion. The pictures are in public/desk-styles/clay, `-s` the shelf's. */
const DRAWN = new Set(["settings", "clawbox", "hermes-skills", "terminal", "coding", "files", "clawkeep", "memory-shard", "prime-radiant", "system_update", "vault", "store", "browser", "web", "vnc", "screenshot", "live-activity", "clawdle", "setup"]);
const art = (name: string) => `url("/desk-styles/clay/${name}.webp")`;

const clay: StyleSet = {
  appIcon: (id) => {
    const foreign = Object.prototype.hasOwnProperty.call(FOREIGN, id) ? FOREIGN[id] : null;
    if (!foreign && !DRAWN.has(id)) return null;
    const name = foreign ? "plate" : id;
    return (
      <span className="desk-app desk-app-clay" data-app={id} aria-hidden="true" style={{ "--dk-art": art(name), "--dk-art-s": art(`${name}-s`) } as CSSProperties}>
        {foreign && <svg viewBox="0 0 56 56" focusable="false">{foreign}</svg>}
      </span>
    );
  },
  glyphBase: "cutout",
  sounds: {
    open: [{ at: 0, hz: 180, to: 260, ms: 70, type: "sine", gain: 0.14 }],
    press: [{ at: 0, hz: 230, to: 120, ms: 60, type: "sine", gain: 0.2 }],
    close: [{ at: 0, hz: 240, to: 150, ms: 70, type: "sine", gain: 0.12 }],
  },
};
export default clay;
