"use client";

import "./style.css";
import { deskAppIcon } from "../../app-icons";
import type { StyleSet } from "../types";

const sticker: StyleSet = {
  appIcon: (id) => deskAppIcon("cutout", id),
  glyphBase: "keycap",
  sounds: { open: [], press: [], close: [] },
};
export default sticker;
