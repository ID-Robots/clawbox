"use client";

import "../_current/style.css";
import "./style.css";
import { currentGlyph, currentIcon } from "../_current/tile";
import type { StyleSet } from "../types";

/** Jewel: every tile a deep lacquer, lit from inside and dark at the edge, with a hair-thin bright rim. */
const jewel: StyleSet = {
  appIcon: currentIcon("jewel"),
  glyph: currentGlyph,
  glyphBase: "keycap",
  sounds: {
    open: [{ at: 0, hz: 1175, ms: 110, type: "sine", gain: 0.045 }, { at: 0.04, hz: 1760, ms: 130, type: "sine", gain: 0.025 }],
    press: [{ at: 0, hz: 988, ms: 80, type: "sine", gain: 0.065 }],
    close: [{ at: 0, hz: 1175, to: 880, ms: 100, type: "sine", gain: 0.04 }],
  },
};
export default jewel;
