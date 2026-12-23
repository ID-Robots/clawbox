"use client";

import "../_current/style.css";
import "./style.css";
import { currentGlyph, currentIcon } from "../_current/tile";
import type { StyleSet } from "../types";

/** Porcelain: pearl-white tiles with vivid symbols, over dark, quiet menus. */
const porcelain: StyleSet = {
  appIcon: currentIcon("porcelain"),
  glyph: currentGlyph,
  glyphBase: "keycap",
  sounds: {
    open: [{ at: 0, hz: 1568, ms: 70, type: "sine", gain: 0.035 }],
    press: [{ at: 0, hz: 1319, ms: 45, type: "sine", gain: 0.055 }],
    close: [{ at: 0, hz: 1397, to: 1175, ms: 70, type: "sine", gain: 0.03 }],
  },
};
export default porcelain;
