/**
 * The background colours of generated app icons (TASK-4313): the one source of
 * both sets, for the prompt and the choice (src/lib/webapp-icon.ts) and for the
 * "Change icon" dialog. Safe in the browser.
 *
 * `id` is also the end of the colour's name key, `desktop.changeIcon.color.<id>`.
 */
export const ICON_COLOR_SETS = {
  /** The set the box picks from when nobody named a colour. */
  vivid: [
    { id: "orange", hex: "#C2410C" },
    { id: "crimson", hex: "#BE123C" },
    { id: "magenta", hex: "#C026D3" },
    { id: "violet", hex: "#7C3AED" },
    { id: "blue", hex: "#2563EB" },
    { id: "cyan", hex: "#0E7490" },
    { id: "green", hex: "#15803D" },
    { id: "gold", hex: "#A16207" },
  ],
  light: [
    { id: "peach", hex: "#FDBA74" },
    { id: "pink", hex: "#F9A8D4" },
    { id: "lilac", hex: "#C4B5FD" },
    { id: "sky", hex: "#93C5FD" },
    { id: "aqua", hex: "#67E8F9" },
    { id: "mint", hex: "#86EFAC" },
    { id: "lemon", hex: "#FDE047" },
    { id: "pearl", hex: "#E5E7EB" },
  ],
} as const;

export type IconColorSet = keyof typeof ICON_COLOR_SETS;

const LIGHT_GLYPH = "#FFFFFF";
const DARK_GLYPH = "#111827";

export function isIconColor(value: unknown): value is string {
  return typeof value === "string" && /^#[0-9a-fA-F]{6}$/.test(value);
}

/** WCAG relative luminance of a `#rrggbb` colour. */
function luminance(hex: string): number {
  const [r, g, b] = [1, 3, 5].map((at) => {
    const c = parseInt(hex.slice(at, at + 2), 16) / 255;
    return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

/** White or near-black, whichever stands out more on this background: white on all of Vivid, dark on all of Light. */
export function glyphColorFor(background: string): string {
  const back = luminance(background) + 0.05;
  return (luminance(LIGHT_GLYPH) + 0.05) / back >= back / (luminance(DARK_GLYPH) + 0.05) ? LIGHT_GLYPH : DARK_GLYPH;
}
