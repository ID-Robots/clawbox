"use client";

import "./style.css";
import type { ReactNode } from "react";
import { FOREIGN } from "../../app-icons";
import type { StyleSet } from "../types";
import { PIXEL_GLYPHS } from "./glyphs";

/**
 * Pixel: 16-bit arcade sprites on a true grid. A sprite is 28 x 28 and always
 * shown at exactly twice its size; the shelf has its own of 20 x 20 (`-s`), so a
 * pixel is never stretched by a fraction. The light is from the upper left.
 */
const SPRITES = new Set(["settings", "clawbox", "hermes-skills", "terminal", "coding", "files", "clawkeep", "memory-shard", "prime-radiant", "system_update", "vault", "store", "browser", "web", "vnc", "screenshot", "live-activity", "clawdle", "setup"]);

function Sprite({ art }: { art: string }) {
  return (
    <>
      {/* eslint-disable-next-line @next/next/no-img-element */}
      <img className="big" src={`/desk-styles/pixel/${art}.png`} alt="" draggable={false} />
      {/* eslint-disable-next-line @next/next/no-img-element */}
      <img className="small" src={`/desk-styles/pixel/${art}-s.png`} alt="" draggable={false} />
    </>
  );
}

const ALIAS: Readonly<Record<string, string>> = { language: "public", travel_explore: "public", file_copy: "content_copy", draw: "edit", shield_lock: "shield", downloading: "download", sell: "tab" };

const drawn = new Map<string, string>();
/** Sixteen rows of four hex digits as one path of runs. */
function runs(bits: string): string {
  let d = drawn.get(bits);
  if (d === undefined) {
    d = "";
    for (let y = 0; y < 16; y += 1) {
      const row = parseInt(bits.slice(y * 4, y * 4 + 4), 16);
      for (let x = 0; x < 16; x += 1) {
        if (!((row >> (15 - x)) & 1)) continue;
        const from = x;
        while (x < 16 && (row >> (15 - x)) & 1) x += 1;
        d += `M${from} ${y}h${x - from}v1h${from - x}z`;
      }
    }
    drawn.set(bits, d);
  }
  return d;
}

function glyph(name: string, size: number): ReactNode | null {
  const id = name === "code" && size >= 20 ? "file_code" : ALIAS[name] ?? name;
  if (!Object.prototype.hasOwnProperty.call(PIXEL_GLYPHS, id)) return null;
  const [line, mark, sheet] = PIXEL_GLYPHS[id];
  const px = size >= 30 ? 32 : 16;
  return (
    <svg className="px-glyph" viewBox="0 0 16 16" width={px} height={px} shapeRendering="crispEdges" aria-hidden="true" focusable="false">
      {sheet && <path className="dg-sheet" d={runs(sheet)} />}
      {line && <path d={runs(line)} fill="currentColor" />}
      {mark && <path className="px-mark" d={runs(mark)} />}
    </svg>
  );
}

const pixel: StyleSet = {
  appIcon(id) {
    if (SPRITES.has(id)) return <span className="desk-app desk-app-pixel" data-app={id} aria-hidden="true"><Sprite art={id} /></span>;
    if (!Object.prototype.hasOwnProperty.call(FOREIGN, id)) return null;
    // Another maker's mark, as it is, in an inventory slot.
    return (
      <span className="desk-app desk-app-pixel" data-app={id} data-foreign="" aria-hidden="true">
        <Sprite art="plate" />
        <svg viewBox="2 2 52 52" focusable="false">{FOREIGN[id]}</svg>
      </span>
    );
  },
  glyph,
  glyphBase: "keycap",
  // A cursor's blip, a coin, and a step down: square waves, as on a console.
  sounds: {
    open: [{ at: 0, hz: 523, ms: 40, type: "square", gain: 0.03 }, { at: 0.045, hz: 784, ms: 60, type: "square", gain: 0.03 }],
    press: [{ at: 0, hz: 988, ms: 45, type: "square", gain: 0.035 }, { at: 0.05, hz: 1319, ms: 110, type: "square", gain: 0.03 }],
    close: [{ at: 0, hz: 659, ms: 35, type: "square", gain: 0.025 }, { at: 0.04, hz: 392, ms: 55, type: "square", gain: 0.025 }],
  },
};
export default pixel;
