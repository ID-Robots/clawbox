/**
 * The new look's own colours for what is coloured from code (TASK-3907), not
 * from a stylesheet: an app's tile, the window's frame, a file's icon. Only
 * while `<html data-desk-colours="classic">` is set; every other look, and the
 * shipped desktop, gets back exactly what it gave.
 */

import { useDesktopStylePack } from "@/lib/desktop-style";

/** The earth tones the flat icons stand on (src/components/desk/styles/classic/tile.tsx). */
export const EARTH = {
  graphite: "#45413d",
  brick: "#934434",
  clay: "#b55320",
  ochre: "#936a20",
  olive: "#6d6a38",
  moss: "#4e6a43",
  teal: "#2f605f",
} as const;

export const quietLook = (): boolean =>
  typeof document !== "undefined" && document.documentElement.dataset.deskColours === "classic";

/** The same as a hook: whoever paints from code is drawn again when the look changes under an open window. */
export const useQuietLook = (): boolean => useDesktopStylePack()?.style === "classic";

/** The earth tone nearest in meaning to an app's own colour: its hue decides, and a near grey stays grey. Blue and purple have no place in the family: they go to graphite and olive. */
export function earthTile(colour: string): string {
  const hex = /^#(?:([0-9a-f]{3})[0-9a-f]?|([0-9a-f]{6})(?:[0-9a-f]{2})?)$/i.exec(colour);
  if (!hex) return EARTH.graphite;
  const full = hex[2] ?? [...hex[1]].map((c) => c + c).join("");
  const [r, g, b] = [0, 2, 4].map((at) => parseInt(full.slice(at, at + 2), 16));
  const most = Math.max(r, g, b);
  const spread = most - Math.min(r, g, b);
  if (spread < 40) return EARTH.graphite;
  const sixth = most === r ? ((g - b) / spread + 6) % 6 : most === g ? (b - r) / spread + 2 : (r - g) / spread + 4;
  const hue = sixth * 60;
  if (hue < 20) return EARTH.brick;
  if (hue < 38) return EARTH.clay;
  if (hue < 62) return EARTH.ochre;
  if (hue < 100) return EARTH.olive;
  if (hue < 165) return EARTH.moss;
  if (hue < 215) return EARTH.teal;
  if (hue < 250) return EARTH.graphite;
  if (hue < 300) return EARTH.olive;
  return EARTH.brick;
}

/** An installed app's tile: its own colour, or in the new look the earth tone for it. */
export function useAppTile(): (colour: string) => string {
  return useQuietLook() ? earthTile : (colour) => colour;
}
