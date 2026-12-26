"use client";

import "../_current/style.css";
import "./style.css";
import "./colours.css";
import { currentGlyph } from "../_current/tile";
import { flatIcon } from "./tile";
import type { StyleSet } from "../types";

/** Classic (TASK-3907): the new interface as it opens: warm greys, one orange, everything flat, and its own family of flat icons. */
const classic: StyleSet = {
  appIcon: flatIcon,
  glyph: currentGlyph,
  glyphBase: "keycap",
  sounds: {
    open: [{ at: 0, hz: 880, ms: 60, type: "sine", gain: 0.045 }],
    press: [{ at: 0, hz: 660, ms: 45, type: "sine", gain: 0.07 }],
    close: [{ at: 0, hz: 740, to: 587, ms: 70, type: "sine", gain: 0.04 }],
  },
};
export default classic;
