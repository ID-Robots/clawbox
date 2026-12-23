"use client";

import type { CSSProperties } from "react";
import "./style.css";
import { FOREIGN } from "../../app-icons";
import type { StyleSet } from "../types";

/** Liquid polished metal, every icon one flowing solid; another maker's mark sits on a polished plate. The pictures are in public/desk-styles/chrome, `-s` the shelf's. */
const DRAWN = new Set(["settings", "clawbox", "hermes-skills", "terminal", "coding", "files", "clawkeep", "memory-shard", "prime-radiant", "system_update", "vault", "store", "browser", "web", "vnc", "screenshot", "live-activity", "clawdle", "setup"]);
const art = (name: string) => `url("/desk-styles/chrome/${name}.webp")`;

const chrome: StyleSet = {
  appIcon: (id) => {
    const foreign = Object.prototype.hasOwnProperty.call(FOREIGN, id) ? FOREIGN[id] : null;
    if (!foreign && !DRAWN.has(id)) return null;
    const name = foreign ? "plate" : id;
    return (
      <span className="desk-app desk-app-chrome" data-app={id} aria-hidden="true" style={{ "--dk-art": art(name), "--dk-art-s": art(`${name}-s`) } as CSSProperties}>
        {foreign && <svg viewBox="0 0 56 56" focusable="false">{foreign}</svg>}
      </span>
    );
  },
  glyphBase: "keycap",
  sounds: {
    open: [{ at: 0, hz: 660, to: 990, ms: 90, type: "sine", gain: 0.06 }, { at: 0, hz: 1660, ms: 60, type: "triangle", gain: 0.015 }],
    press: [{ at: 0, hz: 880, to: 700, ms: 60, type: "triangle", gain: 0.07 }],
    close: [{ at: 0, hz: 740, to: 494, ms: 90, type: "sine", gain: 0.05 }],
  },
};
export default chrome;
