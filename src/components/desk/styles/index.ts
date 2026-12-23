import glass from "./glass";
import clay from "./clay";
import chrome from "./chrome";
import station from "./station";
import neon from "./neon";
import pixel from "./pixel";
import aurora from "./aurora";
import comic from "./comic";
import sticker from "./sticker";
import shell from "./shell";
import polish from "./polish";
import jewel from "./jewel";
import noir from "./noir";
import porcelain from "./porcelain";
import classic from "./classic";
import type { SecondStyleId } from "@/lib/desktop-style";
import type { StyleSet } from "./types";

export const SECOND_STYLES: Readonly<Record<SecondStyleId, StyleSet>> = { glass, clay, chrome, station, neon, pixel, aurora, comic, sticker, shell, polish, jewel, noir, porcelain, classic };

export function secondStyle(id: string): StyleSet | null {
  return Object.prototype.hasOwnProperty.call(SECOND_STYLES, id) ? SECOND_STYLES[id as SecondStyleId] : null;
}
