"use client";

import type { ReactNode } from "react";
import type { DesktopStyleId } from "@/lib/desktop-style";
import { circle, gear, rect } from "./shapes";

/**
 * The shell's glyphs on a 24 grid, drawn for ClawBox (no third-party set). Each
 * direction draws from its own parts, so a glyph is one entry with up to six:
 *
 *   line   the skeleton: Keycap strokes it 2px round, Drafting 1.25px mitred
 *   mark   the one part Keycap inlays in the accent and Drafting fills solid
 *   solid  Cutout's front plane
 *   soft   Cutout's back plane (the same colour, lighter)
 *   thick  Cutout's cut strokes, for what has no area (a cross, a chevron)
 *   sheet  a file's page, drawn in the page's colour rather than the type's
 */
interface Glyph {
  line?: string;
  mark?: string;
  solid?: string;
  soft?: string;
  thick?: string;
  sheet?: true;
}

const SLASH = "M4 4l16 16";
const EYE = "M2.5 12C5 7.6 8.3 5.5 12 5.5s7 2.1 9.5 6.5c-2.5 4.4-5.8 6.5-9.5 6.5S5 16.4 2.5 12z";
const GLOBE = `${circle(12, 12, 8.5)}M3.5 12h17M12 3.5c-5 4.8-5 12.2 0 17M12 3.5c5 4.8 5 12.2 0 17`;
const LENS = "M12 3c-5.2 5.4-5.2 12.6 0 18 5.2-5.4 5.2-12.6 0-18z";
const FOLDER = "M3 6h6.5l2 2.5H21V19H3z";
const FOLDER_FRONT = "M3 10h18v10H3z";
const FOLDER_BACK = "M3 4.5h7l2 3h9V9H3z";
const PIN = "M8 4h8M9.5 4v6L6.5 14h11l-3-4V4M12 14v6.5";
const PIN_SOLID = "M7 3h10v2.6h-1.5V10l3.5 3.8V16H5v-2.2L8.5 10V5.6H7z";
const SHEET = "M6 3.5h8.5L19 8v12.5H6z";
const SHEET_FOLD = "M14.5 3.5V8H19z";
const MONITOR = rect(3, 4, 18, 13);
const PERSON = `${circle(12, 8, 3.6)}M5 20.5c0-4.2 3-6.6 7-6.6s7 2.4 7 6.6`;
const RING = circle(12, 12, 8.5);

/** A file of a type: the page, and the type's emblem in its colour. */
const file = (emblem: Pick<Glyph, "line" | "mark" | "thick">): Glyph => ({ ...emblem, sheet: true });

const level = (share: number, bolt = false): Glyph => {
  const bar = share > 0 ? rect(4, 9.5, Math.max(1.4, 13 * share), 5) : "";
  const body = `${rect(2, 7.5, 17, 9)}M21.5 10.5v3`;
  if (!bolt) return { line: body, mark: bar, solid: bar, soft: `${rect(1.5, 7, 18, 10)}M20.5 10h2v4h-2z` };
  const flash = "M12 4.5 6.5 13h3.6L9 19.5l5.8-8.6h-3.7z";
  return { line: "M6.5 7.5H2v9h4M14.5 7.5H19v9h-4.5M21.5 10.5v3", mark: flash, solid: flash, soft: `${rect(1.5, 7, 18, 10)}M20.5 10h2v4h-2z` };
};

const GLYPHS: Readonly<Record<string, Glyph>> = {
  open_in_new: { line: "M10.5 5H5v14h14v-5.5M11 13l7-7", mark: "M13.5 4H20v6.5z", soft: rect(4, 7, 13, 13), solid: "M13 3h8v8z", thick: "M10.5 13.5 17.5 6.5" },
  open: { line: "M7 5l12 7-12 7z", mark: "M10 9.8 13.8 12 10 14.2z", solid: "M6 4v16l7-4V8z", soft: "M13 8l7 4-7 4z" },
  new_window: { line: `${rect(4, 9, 11, 11)}M9 9V4h11v11h-5`, mark: rect(4, 9, 11, 3), solid: rect(3, 10, 11, 11), soft: "M9 3h12v12h-6V9H9z" },
  tab: { line: rect(3, 5, 18, 14), mark: rect(12, 5, 9, 4.5), solid: rect(12.5, 4, 8.5, 6), soft: "M3 4h8.5v7H21v9H3z" },
  tab_close: { line: `${rect(3, 5, 18, 14)}M9.5 9.5l5 5M14.5 9.5l-5 5`, soft: rect(3, 4, 18, 16), thick: "M9 9l6 6M15 9l-6 6" },
  keep: { line: PIN, mark: "M7 14h10l-2.5-3.4h-5z", solid: PIN_SOLID, soft: "M11 17h2v5h-2z" },
  keep_off: { line: `${PIN}${SLASH}`, soft: `${PIN_SOLID}M11 17h2v5h-2z`, thick: SLASH },
  close: { line: "M6 6l12 12M18 6 6 18", thick: "M6 6l12 12M18 6 6 18" },
  minimize: { line: "M6 17h12", thick: "M5.5 17h13" },
  crop_square: { line: rect(5.5, 5.5, 13, 13), mark: rect(5.5, 5.5, 13, 3), solid: rect(5, 5, 14, 5), soft: rect(5, 11, 14, 8) },
  filter_none: { line: `${rect(4.5, 9, 10.5, 10.5)}M9 9V4.5h10.5V15H15`, solid: rect(4, 10, 10, 10), soft: "M9 4h11v11h-5V9H9z" },
  delete: { line: "M4 6.5h16M9 6.5V4h6v2.5M6.3 6.5l.9 13.5h9.6l.9-13.5", mark: rect(10.2, 10, 3.6, 6.5), solid: "M6 8.5h12L17 21H7z", soft: "M4 4.8h5V3h6v1.8h5V7H4z" },
  grid_view: { line: `${rect(4, 4, 6.5, 6.5)}${rect(4, 13.5, 6.5, 6.5)}${rect(13.5, 13.5, 6.5, 6.5)}`, mark: rect(13, 3.5, 7.5, 7.5), solid: `${rect(3, 3, 8, 8)}${rect(13, 13, 8, 8)}`, soft: `${rect(13, 3, 8, 8)}${rect(3, 13, 8, 8)}` },
  visibility: { line: EYE, mark: circle(12, 12, 2.8), solid: circle(12, 12, 3.6), soft: EYE },
  visibility_off: { line: `${EYE}${SLASH}`, soft: EYE, thick: SLASH },
  extension: { line: "M4.5 8H9V6.6a2.2 2.2 0 1 1 4.4 0V8H18v4.4h1.2a2.2 2.2 0 1 1 0 4.4H18V20.5H4.5z", mark: rect(8, 12, 4, 4), solid: "M4 8h4.6V6.4a2.6 2.6 0 1 1 5.2 0V8h4.6v12.5H4z", soft: "M18.4 12h.8a2.6 2.6 0 1 1 0 5.2h-.8z" },
  storefront: { line: "M5 11v9h14v-9M3.5 10 5.5 4.5h13l2 5.5zM10 20v-5.5h4V20", mark: rect(10, 14.5, 4, 5.5), solid: "M5 3.5h14l2.5 7h-19z", soft: "M4.5 12h15v9h-5v-5h-5v5h-5z" },
  terminal: { line: `${rect(3, 4.5, 18, 15)}M7 9l3 3-3 3`, mark: rect(12.5, 13.6, 5, 1.8), soft: rect(3, 4, 18, 16), solid: rect(12.5, 13.8, 5.5, 2.6), thick: "M6.5 8.5 10 12l-3.5 3.5" },
  code: { line: "M8.5 7 3.5 12l5 5M15.5 7l5 5-5 5", mark: "M12.7 5.5h1.8l-3.2 13H9.5z", soft: "M12.6 4.5h2.6l-3.8 15H8.8z", thick: "M8 6.5 2.8 12 8 17.5M16 6.5l5.2 5.5L16 17.5" },
  settings: { line: gear(12, 12, 9.4, 6.9, 8), mark: circle(12, 12, 2.7), solid: `${gear(12, 12, 10, 7.4, 8)}${circle(12, 12, 4.6)}`, soft: circle(12, 12, 3) },
  refresh: { line: "M19 12.5a7 7 0 1 1-2.3-5.7", mark: "M20.5 3v6.2h-6.2z", solid: "M21 2.5v7.4h-7.4z", thick: "M18.8 13a7 7 0 1 1-2.6-6.6" },
  public: { line: GLOBE, mark: "M12 3.5c3.3 3.1 4.4 5.7 4.4 8.5H12z", solid: LENS, soft: circle(12, 12, 9) },
  public_off: { line: `${GLOBE}${SLASH}`, soft: circle(12, 12, 9), thick: SLASH },
  lock: { line: `${rect(5.5, 10.5, 13, 10)}M8.5 10.5V7.6a3.5 3.5 0 0 1 7 0v2.9`, mark: rect(11, 13.8, 2, 3.6), solid: rect(5, 11, 14, 10), soft: "M7.5 10V7.6a4.5 4.5 0 0 1 9 0V10H14V7.7a2 2 0 0 0-4 0V10z" },
  lock_open: { line: `${rect(5.5, 10.5, 13, 10)}M8.5 10.5V7.6a3.5 3.5 0 0 1 6.8-1.2`, mark: rect(11, 13.8, 2, 3.6), solid: rect(5, 11, 14, 10), soft: "M7.5 10V7.6a4.5 4.5 0 0 1 8.7-1.6l-2.4.9A2 2 0 0 0 10 7.7V10z" },
  content_copy: { line: `${rect(8.5, 8.5, 11.5, 11.5)}M15.5 8.5V4H4v11.5h4.5`, mark: rect(11.5, 12, 5.5, 1.8), solid: rect(8, 8, 13, 13), soft: "M3 3h13v4H7v9H3z" },
  content_paste: { line: "M9 5H5v15.5h14V5h-4", mark: rect(9, 3, 6, 4), solid: rect(8.5, 2.5, 7, 5), soft: "M4.5 5H8v3.5h8V5h3.5v16h-15z" },
  password: { line: "M3.5 17.5h17", mark: `${circle(6, 11, 1.9)}${circle(12, 11, 1.9)}${circle(18, 11, 1.9)}`, solid: `${circle(5.5, 10.5, 2.4)}${circle(12, 10.5, 2.4)}${circle(18.5, 10.5, 2.4)}`, soft: rect(3, 16, 18, 3) },
  search: { line: `${circle(10.5, 10.5, 6)}M15 15l5.5 5.5`, solid: `${circle(10.5, 10.5, 7.5)}${circle(10.5, 10.5, 4.4)}`, thick: "M15.6 15.6 21 21" },
  search_off: { line: `${circle(10.5, 10.5, 6)}M15 15l5.5 5.5M8.5 8.5l4 4M12.5 8.5l-4 4`, soft: circle(10.5, 10.5, 7.5), thick: "M15.6 15.6 21 21M8 8l5 5M13 8l-5 5" },
  folder: { line: FOLDER, mark: "M3 6h6.5l2 2.5H3z", solid: FOLDER_FRONT, soft: FOLDER_BACK },
  folder_open: { line: "M3 19V6h6.5l2 2.5H19V11M3 19l3-8h15.5l-3 8z", mark: "M3 6h6.5l2 2.5H3z", solid: "M6 11h16.5l-3.2 9H3z", soft: "M3 4.5h7l2 3h7.5V10H5.2L3 16.2z" },
  folder_zip: { line: `${FOLDER}M14.5 8.5v3.5`, mark: rect(13, 12, 3, 4), solid: `${FOLDER_FRONT}${rect(12.8, 12.5, 3.4, 4.5)}`, soft: FOLDER_BACK },
  create_new_folder: { line: `${FOLDER}M12 11v5M9.5 13.5h5`, solid: `${FOLDER_FRONT}M10.8 12h2.4v1.8H15v2.4h-1.8V18h-2.4v-1.8H9v-2.4h1.8z`, soft: FOLDER_BACK },
  drive_file_move: { line: `${FOLDER}M8 13.5h5`, mark: "M12.5 10.5 16.5 13.5l-4 3z", solid: `${FOLDER_FRONT}M12.6 11.6 17 15l-4.4 3.4V16H8.4v-2h4.2z`, soft: FOLDER_BACK },
  description: { line: `${SHEET}M9 12.5h7M9 16h5`, mark: SHEET_FOLD, soft: "M5.5 3H14v6h5.5v12h-14z", solid: "M15 3l4.5 5H15z", thick: "M8.5 13h7M8.5 17h4.5" },
  draft: file({ line: "M9 13h7M9 16.5h4.5", thick: "M9 13h7M9 16.8h4" }),
  article: file({ line: "M9 13h7M9 15.2h7M9 17.4h4.5", mark: rect(9, 8, 3.6, 2.8), thick: "M9 12.4h7M9 15.8h7M9 19h4" }),
  text_snippet: file({ line: "M9 11h4M9 13.6h7M9 16.2h5.5", thick: "M9 11.6h4M9 15h7M9 18.2h5" }),
  picture_as_pdf: file({ mark: rect(8.4, 13, 8.2, 4.4) }),
  table_chart: file({ line: `${rect(8.8, 11.5, 7.6, 6)}M8.8 14.5h7.6M12.6 11.5v6`, mark: rect(8.8, 11.5, 3.8, 3) }),
  slideshow: file({ line: "M8.8 17.6h7.6", mark: `${rect(9, 14, 1.9, 3.4)}${rect(11.7, 11, 1.9, 6.4)}${rect(14.4, 12.6, 1.9, 4.8)}` }),
  image: file({ mark: `M8.4 17.8l3.2-5 2.1 2.8 1.2-1.5 2.1 3.7z${circle(10, 10.6, 1.3)}` }),
  movie: file({ mark: "M10.2 11v6.8l5.6-3.4z" }),
  music_note: file({ line: "M11.6 16.4v-5.6l3.9-1v5.4", mark: `${circle(10.3, 16.5, 1.6)}${circle(14.2, 15.4, 1.6)}` }),
  file_code: file({ line: "M10.6 11.6 8.4 14.4l2.2 2.8M14.4 11.6l2.2 2.8-2.2 2.8", thick: "M10.8 11.4 8.6 14.4l2.2 3M14.2 11.4l2.2 3-2.2 3" }),
  data_object: file({ line: "M10.8 11c-1.6 0-1.3 1-1.3 2 0 .9-.4 1.4-1.1 1.4.7 0 1.1.5 1.1 1.4 0 1-.3 2 1.3 2M14.2 11c1.6 0 1.3 1 1.3 2 0 .9.4 1.4 1.1 1.4-.7 0-1.1.5-1.1 1.4 0 1 .3 2-1.3 2" }),
  apps: { line: [5, 12, 19].flatMap((x) => [5, 12, 19].filter((y) => x !== 12 || y !== 12).map((y) => rect(x - 1.7, y - 1.7, 3.4, 3.4))).join(""), mark: rect(9.8, 9.8, 4.4, 4.4), solid: `${rect(3, 3, 8, 8)}${rect(13, 13, 8, 8)}`, soft: `${circle(17, 7, 4)}M3 21l8-8v8z` },
  fullscreen: { line: "M4.5 9V4.5H9M15 4.5h4.5V9M19.5 15v4.5H15M9 19.5H4.5V15", mark: rect(10.2, 10.2, 3.6, 3.6), solid: "M3 3h7L3 10zM21 21h-7l7-7z", soft: "M14 3h7v7zM3 14l7 7H3z" },
  power_settings_new: { line: "M7.4 6.4a7.4 7.4 0 1 0 9.2 0", mark: rect(11, 3, 2, 8.4), solid: rect(10.4, 2.5, 3.2, 9.5), thick: "M7 6.4a7.3 7.3 0 1 0 10 0" },
  restart_alt: { line: "M12.5 5a7.3 7.3 0 1 1-7 4.2", mark: "M13 1.4v7.2L8 5z", solid: "M13.4.8v8.4L7.2 5z", thick: "M12.6 5a7.2 7.2 0 1 1-7 4.4" },
  screenshot_monitor: { line: `${MONITOR}M8.5 20.5h7M6.5 10V7.5H9M17.5 11v2.5H15`, mark: circle(12, 10.5, 1.7), soft: MONITOR, solid: `${rect(8, 19, 8, 2.4)}${circle(12, 10.5, 2.4)}M5.5 6.5h4L5.5 10.5zM18.5 14.5h-4l4-4z` },
  desktop_windows: { line: `${MONITOR}M8.5 20.5h7M12 17v3.5`, mark: rect(3, 13.6, 18, 3.4), solid: `${rect(3, 13, 18, 4)}${rect(8, 19, 8, 2.4)}`, soft: rect(3, 4, 18, 8) },
  shield: { line: "M12 3 19.5 6v5.5c0 4.7-3 7.8-7.5 9.5-4.5-1.7-7.5-4.8-7.5-9.5V6z", mark: "M12 6.6l4.3 1.7v3.4c0 2.8-1.6 4.7-4.3 5.9z", solid: "M12 2.5v19c-5-1.8-8-5.1-8-10V5.6z", soft: "M12 2.5l8 3.1v5.9c0 4.9-3 8.2-8 10z" },
  battery_0_bar: level(0), battery_1_bar: level(1 / 7), battery_2_bar: level(2 / 7), battery_3_bar: level(3 / 7), battery_4_bar: level(4 / 7),
  battery_5_bar: level(5 / 7), battery_6_bar: level(6 / 7), battery_full: level(1), battery_charging_full: level(1, true),
  switch_account: { line: `${circle(9.5, 8, 3.2)}M3.5 19c0-3.6 2.5-5.6 6-5.6s6 2 6 5.6M15.5 5.2a3.2 3.2 0 0 1 0 5.6M18 14.2c1.6.8 2.5 2.4 2.5 4.8`, solid: `${circle(9, 7.5, 4)}M2 20.5c0-4.6 2.8-7.3 7-7.3s7 2.7 7 7.3z`, soft: "M15 3.8a4 4 0 0 1 0 7.4zM17.2 13.6c3 .8 4.8 3.2 4.8 6.9h-4z" },
  person_add: { line: `${circle(10, 8, 3.4)}M3.5 20c0-4 2.7-6.2 6.5-6.2 1.6 0 3 .4 4 1.1M18.5 14v6M15.5 17h6`, solid: `${circle(9.5, 7.5, 4.2)}M2 20.5c0-4.8 3-7.4 7.5-7.4 1.4 0 2.7.3 3.7.8v6.6z`, thick: "M18.5 13.5v7M15 17h7" },
  groups: { line: `${PERSON}M4.5 11.5a2.6 2.6 0 0 1 1.2-4.9M19.5 11.5a2.6 2.6 0 0 0-1.2-4.9`, solid: `${circle(12, 7.5, 4)}M5 20.5c0-4.6 2.8-7.2 7-7.2s7 2.6 7 7.2z`, soft: `${circle(4.6, 9.6, 2.6)}${circle(19.4, 9.6, 2.6)}` },
  check: { line: "M5 12.6l4.6 4.6L19 7.6", thick: "M4.5 12.4 9.6 17.5 19.5 7.4" },
  task_alt: { line: `${RING}M8 12.3l2.9 2.9L16 9.8`, soft: circle(12, 12, 9.5), thick: "M7.4 12.2 11 15.8l5.8-6.2" },
  notifications: { line: "M5 17.5h14L17.5 15v-4.2a5.5 5.5 0 0 0-11 0V15z", mark: "M9.8 19h4.4a2.2 2.2 0 0 1-4.4 0z", solid: "M4 18l2-3v-4.4a6 6 0 0 1 12 0V15l2 3z", soft: "M9 19.4h6a3 3 0 0 1-6 0z" },
  chevron_right: { line: "M9.5 6l6 6-6 6", thick: "M9 5.5l6.5 6.5L9 18.5" },
  chevron_left: { line: "M14.5 6l-6 6 6 6", thick: "M15 5.5 8.5 12l6.5 6.5" },
  download: { line: "M12 3.5v8M4.5 16v4h15v-4", mark: "M7.5 10.5h9L12 15.8z", solid: "M10.5 3h3v7h4L12 16.4 6.5 10h4z", soft: rect(4, 18, 16, 3) },
  upload: { line: "M12 15.5v-7M4.5 16v4h15v-4", mark: "M7.5 9h9L12 3.6z", solid: "M10.5 16h3V9.6h4L12 3 6.5 9.6h4z", soft: rect(4, 18, 16, 3) },
  upload_file: { line: `${SHEET}M12.5 17.5v-5`, mark: "M9.5 13h6l-3-3.8z", soft: "M5.5 3H14v6h5.5v12h-14z", solid: "M11.4 18h2.6v-4h2.6L12.7 9.6 8.8 14h2.6z" },
  system_update: { line: `${RING}M12 6.5v5`, mark: "M8 11h8l-4 5z", soft: circle(12, 12, 9.5), solid: "M10.6 6h2.8v5h3.6l-5 6-5-6h3.6z" },
  error: { line: `${RING}M12 7.2v5.6`, mark: circle(12, 16, 1.3), soft: circle(12, 12, 9.5), solid: `${rect(10.6, 6.2, 2.8, 7.2)}${circle(12, 16.6, 1.7)}` },
  stop_circle: { line: RING, mark: rect(9, 9, 6, 6), soft: circle(12, 12, 9.5), solid: rect(8.4, 8.4, 7.2, 7.2) },
  check_circle: { line: `${RING}M8 12.3l2.9 2.9L16 9.8`, soft: circle(12, 12, 9.5), thick: "M7.4 12.2 11 15.8l5.8-6.2" },
  cancel: { line: `${RING}M9 9l6 6M15 9l-6 6`, soft: circle(12, 12, 9.5), thick: "M8.6 8.6l6.8 6.8M15.4 8.6l-6.8 6.8" },
  radio_button_unchecked: { line: RING, solid: `${circle(12, 12, 9.5)}${circle(12, 12, 6.6)}` },
  expand_more: { line: "M6 9.5l6 6 6-6", thick: "M5.5 9 12 15.5 18.5 9" },
  block: { line: `${RING}M6 6l12 12`, soft: circle(12, 12, 9.5), thick: "M6 6l12 12" },
  schedule: { line: `${RING}M12 7v5l3.6 2.2`, soft: circle(12, 12, 9.5), thick: "M12 6.4v5.8l4 2.4" },
  smart_toy: { line: `${rect(5, 8, 14, 11)}M12 8V5M3 12v3.5M21 12v3.5M9.8 16h4.4`, mark: `${circle(9.2, 12.4, 1.4)}${circle(14.8, 12.4, 1.4)}${circle(12, 4, 1.4)}`, soft: `${rect(4.5, 7.5, 15, 12.5)}${rect(1.5, 11, 2.2, 5)}${rect(20.3, 11, 2.2, 5)}`, solid: `${circle(9, 12.8, 1.9)}${circle(15, 12.8, 1.9)}${circle(12, 4.4, 2)}${rect(9.4, 16.4, 5.2, 1.8)}` },
  progress_activity: { line: "M12 4a8 8 0 1 1-8 8", thick: "M12 4a8 8 0 1 1-8 8" },
  add: { line: "M12 5v14M5 12h14", thick: "M12 4v16M4 12h16" },
  menu: { line: "M4.5 7h15M4.5 12h15M4.5 17h9", thick: "M4 6.5h16M4 12h16M4 17.5h10" },
  view_list: { line: "M9.5 6.5h10.5M9.5 12h10.5M9.5 17.5h10.5", mark: `${rect(4, 5, 3, 3)}${rect(4, 10.5, 3, 3)}${rect(4, 16, 3, 3)}`, soft: `${rect(9.5, 4.5, 11.5, 4)}${rect(9.5, 10, 11.5, 4)}${rect(9.5, 15.5, 11.5, 4)}`, solid: `${rect(3, 4.5, 4, 4)}${rect(3, 10, 4, 4)}${rect(3, 15.5, 4, 4)}` },
  select_all: { line: "M4 7V4h3M10.5 4h3M17 4h3v3M20 10.5v3M20 17v3h-3M13.5 20h-3M7 20H4v-3M4 13.5v-3", mark: rect(8, 8, 8, 8), solid: rect(8, 8, 8, 8), soft: `${rect(3, 3, 18, 18)}${rect(5.4, 5.4, 13.2, 13.2)}` },
  deselect: { line: "M4 7V4h3M10.5 4h3M17 4h3v3M20 10.5v3M20 17v3h-3M13.5 20h-3M7 20H4v-3M4 13.5v-3M8.5 12h7", soft: `${rect(3, 3, 18, 18)}${rect(5.4, 5.4, 13.2, 13.2)}`, thick: "M8 12h8" },
  edit: { line: "M4.5 19.5l1-4.2L16 4.8l3.2 3.2L8.7 18.5z", mark: "M4.5 19.5l1-4.2 3.2 3.2z", solid: "M7 13.6 16.4 4l3.8 3.8-9.4 9.6z", soft: "M3.4 20.8 5.8 14.8l3.6 3.6z" },
  check_box: { line: `${rect(4.5, 4.5, 15, 15)}M8 12.2l2.8 2.8L16 9.6`, soft: rect(4, 4, 16, 16), thick: "M7.6 12 10.9 15.3l5.5-6" },
  check_box_outline_blank: { line: rect(4.5, 4.5, 15, 15), solid: `${rect(4, 4, 16, 16)}${rect(6.4, 6.4, 11.2, 11.2)}` },
  cleaning_services: { line: "M12 3v8M7 11h10v3H7zM7 14l-1.5 6.5h13L17 14M10.5 17v3.5M14 17v3.5", mark: rect(7, 11, 10, 3), solid: "M10.6 2.5h2.8V10H18v3.6H6V10h4.6z", soft: "M6 14.8h12l1.6 6.7H4.4z" },
  bedtime: { line: "M19 14.6A7.8 7.8 0 1 1 10 4.7a6.2 6.2 0 0 0 9 9.9z", mark: circle(17.5, 6.5, 1.5), solid: "M20 14.6A8.6 8.6 0 1 1 9.8 3.6a6.8 6.8 0 0 0 10.2 11z", soft: circle(17.5, 6, 2) },
  star: { line: "M12 3.8l2.5 5.3 5.8.7-4.3 4 1.1 5.7-5.1-2.8-5.1 2.8L8 13.8l-4.3-4 5.8-.7z", solid: "M12 2.8v14.4l-5.8 3.2 1.3-6.4L2.8 9.5l6.4-.8z", soft: "M12 2.8l2.8 5.9 6.4.8-4.7 4.5 1.3 6.4-5.8-3.2z" },
  home: { line: "M4 11l8-7 8 7M6 9.5V20h12V9.5", mark: rect(10.2, 14, 3.6, 6), solid: "M12 2.5 22 11.4 20.4 13 12 5.8 3.6 13 2 11.4z", soft: "M5.5 13 12 7.6 18.5 13v8h-13z" },
};

const ALIAS: Readonly<Record<string, string>> = {
  language: "public", travel_explore: "public", file_copy: "content_copy", draw: "edit", shield_lock: "shield",
  downloading: "download", sell: "tab",
};

/** Every glyph drawn, for the icon sheet and the tests. */
export const DESK_GLYPH_NAMES: readonly string[] = Object.keys(GLYPHS);

const FOLDERS = new Set(["folder", "folder_open", "folder_zip"]);

export function deskGlyph(style: DesktopStyleId, name: string, size: number): ReactNode | null {
  // `code` is a menu's mark at 16px and a file's type in Files' lists.
  const id = name === "code" && size >= 20 ? "file_code" : ALIAS[name] ?? name;
  const g = Object.prototype.hasOwnProperty.call(GLYPHS, id) ? GLYPHS[id] : undefined;
  if (!g) return null;
  const parts: ReactNode[] = [];
  if (style === "keycap" && size >= 20 && FOLDERS.has(id)) {
    // In Files a folder is a solid thing, like the legend on its key.
    parts.push(<path key="b" className="dg-back" d={FOLDER_BACK} fill="currentColor" />, <path key="a" d={g.solid} fill="currentColor" fillRule="evenodd" />);
  } else if (style === "keycap") {
    if (g.sheet) parts.push(<path key="s" className="dg-sheet" d={SHEET} />, <path key="f" className="dg-fold" d={SHEET_FOLD} />);
    if (g.line) parts.push(<path key="l" d={g.line} fill="none" stroke="currentColor" strokeWidth={g.sheet ? 1.6 : 2} strokeLinecap="round" strokeLinejoin="round" />);
    if (g.mark) parts.push(<path key="m" className="dg-mark" d={g.mark} strokeWidth={0.8} strokeLinejoin="round" />);
  } else if (style === "cutout") {
    if (g.sheet) {
      parts.push(<path key="s" className="dg-sheet" d="M5.5 3H14v6h5.5v12h-14z" />, <path key="f" className="dg-fold" d="M15 3l4.5 5H15z" />);
      if (g.mark) parts.push(<path key="m" d={g.mark} fill="currentColor" />);
      if (g.thick ?? g.line) parts.push(<path key="t" d={g.thick ?? g.line} fill="none" stroke="currentColor" strokeWidth={1.9} />);
    } else {
      if (g.soft) parts.push(<path key="b" className="dg-soft" d={g.soft} fill="currentColor" fillRule="evenodd" />);
      if (g.solid) parts.push(<path key="a" d={g.solid} fill="currentColor" fillRule="evenodd" />);
      if (g.thick) parts.push(<path key="t" d={g.thick} fill="none" stroke="currentColor" strokeWidth={3} />);
    }
  } else {
    const w = size >= 30 ? 0.95 : 1.35;
    if (g.sheet) parts.push(<path key="s" d={`${SHEET}M14.5 3.5V8H19`} fill="none" stroke="currentColor" strokeWidth={w} />);
    if (g.line) parts.push(<path key="l" className="dg-line" d={g.line} fill="none" stroke="currentColor" strokeWidth={w} strokeMiterlimit={8} pathLength={1} />);
    if (g.mark) parts.push(<path key="m" className="dg-datum" d={g.mark} fill="currentColor" />);
  }
  return (
    <svg viewBox="0 0 24 24" width={size} height={size} aria-hidden="true" focusable="false">
      {parts}
    </svg>
  );
}
