"use client";

import "../_current/style.css";
import "./style.css";
import { currentGlyph, currentIcon } from "../_current/tile";
import type { StyleSet } from "../types";

/** Noir: near-black satin tiles; the symbol alone carries the app's colour, and a faint glow of it. */
const noir: StyleSet = {
  appIcon: currentIcon("noir"),
  glyph: currentGlyph,
  glyphBase: "keycap",
  sounds: {
    open: [{ at: 0, hz: 330, ms: 70, type: "sine", gain: 0.06 }],
    press: [{ at: 0, hz: 247, to: 165, ms: 50, type: "triangle", gain: 0.11 }],
    close: [{ at: 0, hz: 294, to: 220, ms: 80, type: "sine", gain: 0.05 }],
  },
};
export default noir;
