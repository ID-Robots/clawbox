import type { ReactNode } from "react";

/** One note of a sound: when, how high, sliding to where, how long, how loud. */
export interface Note { at: number; hz: number; to?: number; ms: number; type: OscillatorType; gain: number }

/** What a second-round style brings (TASK-3837); its colours and shapes are in its own style.css. */
export interface StyleSet {
  /** A built-in app's whole icon, tile included, filling its box. Null: the shipped one. */
  appIcon(appId: string): ReactNode | null;
  /** A shell glyph of its own by its Material Symbols name. Null: the one `glyphBase` draws. */
  glyph?(name: string, size: number): ReactNode | null;
  /** The first-round direction whose glyph parts it borrows: strokes, planes or hairlines. */
  glyphBase: "keycap" | "cutout" | "drafting";
  sounds: Record<"open" | "press" | "close", readonly Note[]>;
}
