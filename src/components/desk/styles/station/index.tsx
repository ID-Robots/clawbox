"use client";

import type { CSSProperties } from "react";
import "./style.css";
import { FOREIGN } from "../../app-icons";
import type { StyleSet } from "../types";

/** Instruments bolted to worn armour plates; another maker's mark is on an empty display. The pictures are in public/desk-styles/station, `-s` the shelf's. */
const DRAWN = new Set(["settings", "clawbox", "hermes-skills", "terminal", "coding", "files", "clawkeep", "memory-shard", "prime-radiant", "system_update", "vault", "store", "browser", "web", "vnc", "screenshot", "live-activity", "clawdle", "setup"]);
const art = (name: string) => `url("/desk-styles/station/${name}.webp")`;

const station: StyleSet = {
  appIcon: (id) => {
    const foreign = Object.prototype.hasOwnProperty.call(FOREIGN, id) ? FOREIGN[id] : null;
    if (!foreign && !DRAWN.has(id)) return null;
    const name = foreign ? "plate" : id;
    return (
      <span className="desk-app desk-app-station" data-app={id} aria-hidden="true" style={{ "--dk-art": art(name), "--dk-art-s": art(`${name}-s`) } as CSSProperties}>
        {foreign && <svg viewBox="0 0 56 56" focusable="false">{foreign}</svg>}
      </span>
    );
  },
  glyphBase: "keycap",
  sounds: {
    open: [{ at: 0, hz: 90, to: 70, ms: 40, type: "square", gain: 0.03 }, { at: 0.03, hz: 1240, ms: 28, type: "square", gain: 0.018 }],
    press: [{ at: 0, hz: 130, to: 60, ms: 36, type: "square", gain: 0.05 }],
    close: [{ at: 0, hz: 620, ms: 26, type: "square", gain: 0.016 }],
  },
};
export default station;
