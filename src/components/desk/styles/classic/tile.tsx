"use client";

import type { ReactNode } from "react";
import GoogleChromeIcon from "@/components/GoogleChromeIcon";
import { circle, gear, polygon, rect } from "../../shapes";

/**
 * The flat family (TASK-3907): one tile, one plain colour, one sign drawn with
 * one line. No light, no shade, no second tone. The tile is the same rounded
 * square wherever an app stands: on the desktop, in the launcher, on the shelf.
 * Another maker's mark is never redrawn: it stands as it is on a neutral tile.
 */

/** The tiles' colours: earth, all muted to one strength, so no app shouts over another. */
export const TILES = {
  graphite: "#45413d", ink: "#24211f", sand: "#cfc1a3", clay: "#c75f2d", brick: "#934434",
  olive: "#6d6a38", moss: "#4e6a43", teal: "#2f605f", ochre: "#b07f2e",
  /** Under other makers' marks. */
  paper: "#ece7db",
} as const;
type TileName = keyof typeof TILES;

/** The line's weight on the 56 grid; style.css makes it a little heavier where the tile is small. */
const LINE = 3;

/** Every sign stands in the middle 28 of the 56, and is a line: nothing is filled. */
const SIGNS: Readonly<Record<string, readonly [TileName, string]>> = {
  settings: ["graphite", `${gear(28, 28, 13.6, 10.2, 8)}${circle(28, 28, 4.4)}`],
  terminal: ["ink", "M17.5 19.5l8.5 8.5-8.5 8.5M29.5 37.5h10"],
  coding: ["olive", "M20.5 20l-8 8 8 8M35.5 20l8 8-8 8M31 16.5l-6 23"],
  files: ["ochre", "M14.5 36.5V19a2.8 2.8 0 0 1 2.8-2.8h6.4a2.8 2.8 0 0 1 2.1 1l2.6 3h10.3a2.8 2.8 0 0 1 2.8 2.8v13.5a2.8 2.8 0 0 1-2.8 2.8H17.3a2.8 2.8 0 0 1-2.8-2.8z"],
  clawkeep: ["moss", "M28 14l12 4.4v8.8c0 7.4-5 12.6-12 15.4-7-2.8-12-8-12-15.4v-8.8zM22.4 28l4 4 7.2-7.6"],
  "memory-shard": ["brick", "M31.5 13.5L40 25 26.5 42.5 16.5 30zM31.5 13.5L28 28l12-3M28 28l-1.5 14.5M28 28l-11.5 2"],
  "prime-radiant": ["teal", `${polygon(28, 28, 14.5, 6)}M28 13.5l12.55 21.75h-25.1z`],
  system_update: ["teal", "M28 14.5v17M20.5 24.5l7.5 7.5 7.5-7.5M15.5 37.5v1.2a2.8 2.8 0 0 0 2.8 2.8h19.4a2.8 2.8 0 0 0 2.8-2.8v-1.2"],
  vault: ["sand", `${circle(20, 28, 5.8)}M25.8 28H42v5.2M35.4 28v4`],
  store: ["ochre", "M17.2 21.5h21.6l1.8 17.2a2.6 2.6 0 0 1-2.6 2.8H18a2.6 2.6 0 0 1-2.6-2.8zM22.6 25.5v-5.4a5.4 5.4 0 0 1 10.8 0v5.4"],
  browser: ["moss", `${circle(28, 28, 13.5)}M14.5 28h27M28 14.5c-8 7.6-8 19.4 0 27M28 14.5c8 7.6 8 19.4 0 27`],
  web: ["moss", `${circle(28, 28, 13.5)}M33.8 22.2l-3.3 8.3-8.3 3.3 3.3-8.3z`],
  vnc: ["graphite", `${rect(14.5, 16, 27, 18, 2.8)}M28 34v6.5M21.5 40.5h13`],
  screenshot: ["brick", `M15 21.5v-3.7a2.8 2.8 0 0 1 2.8-2.8h3.7M34.5 15h3.7a2.8 2.8 0 0 1 2.8 2.8v3.7M41 34.5v3.7a2.8 2.8 0 0 1-2.8 2.8h-3.7M21.5 41h-3.7a2.8 2.8 0 0 1-2.8-2.8v-3.7${circle(28, 28, 5)}`],
  "live-activity": ["teal", "M13.5 28.5h6l5-12 7 23 4.6-11h6.4"],
  clawdle: ["sand", "M33.6 15.6l6.8 6.8-16.6 16.6-8.6 1.8 1.8-8.6zM29.6 19.6l6.8 6.8"],
  setup: ["graphite", `${rect(16, 15, 24, 26, 2.8)}M22 25.4l3 3 6-6.4M22.4 35h11.2`],
  "hermes-skills": ["brick", "M15.5 20.5h8v-1.7a4.3 4.3 0 1 1 8.6 0v1.7h7.4v7.4h.9a4.3 4.3 0 1 1 0 8.6h-.9v5h-24z"],
};

/** The crab, the ClawBox mark: the same animal as on the mascot (raised pincers, wide shell, short legs), in one colour. */
const CRAB = "M28 24.6c7.7 0 12.9 3.9 12.9 9 0 5.4-5.6 9.4-12.9 9.4s-12.9-4-12.9-9.4c0-5.1 5.2-9 12.9-9z"
  + "M18.6 23.9c-5.7.6-9.9-2.9-9.9-7.7 0-3.6 2.2-6.4 5.6-7.6l-.7 7.4 6-4.3c2.6 3.9 2.7 8.5-1 12.2z"
  + "M37.4 23.9c5.7.6 9.9-2.9 9.9-7.7 0-3.6-2.2-6.4-5.6-7.6l.7 7.4-6-4.3c-2.6 3.9-2.7 8.5 1 12.2z";
const CRAB_LINES = "M17.4 22.6l3 4.4M38.6 22.6l-3 4.4M13.6 35.4l-5 2.2M15.4 40l-3.8 4M42.4 35.4l5 2.2M40.6 40l3.8 4";
const CRAB_EYES = `${circle(23.4, 32.6, 1.9)}${circle(32.6, 32.6, 1.9)}`;

/** Marks that are drawings of their own, on the tile that suits them. */
const MARKS: Readonly<Record<string, readonly [TileName, ReactNode]>> = {
  clawbox: ["clay", <g key="crab" className="crab"><path d={CRAB} fill="currentColor" /><path d={CRAB_LINES} fill="none" stroke="currentColor" strokeWidth={LINE} strokeLinecap="round" /><path d={CRAB_EYES} fill={TILES.clay} /></g>],
  openclaw: ["paper", <image key="openclaw" href="/openclaw-logo.svg" x={11} y={10.5} width={34} height={34} />],
  hermes: ["paper", <svg key="hermes" x={11} y={11} width={34} height={34} viewBox="0 0 34 34"><clipPath id="flat-hermes"><rect width={34} height={34} rx={7} /></clipPath><image href="/hermes-agent.png" width={34} height={34} clipPath="url(#flat-hermes)" /></svg>],
  chrome: ["paper", <svg key="chrome" x={12} y={12} width={32} height={32}><GoogleChromeIcon className="" /></svg>],
};

const has = <T,>(map: Readonly<Record<string, T>>, id: string): T | null => (Object.prototype.hasOwnProperty.call(map, id) ? map[id] : null);
/** On a light tile the sign is dark. */
const PALE: ReadonlySet<TileName> = new Set(["sand", "paper"]);

export function flatIcon(id: string): ReactNode | null {
  const sign = has(SIGNS, id), mark = has(MARKS, id);
  const tile = sign?.[0] ?? mark?.[0];
  if (!tile) return null;
  return (
    <span className="desk-app desk-app-now desk-app-flat" data-app={id} data-tile={tile} aria-hidden="true" style={{ background: TILES[tile], color: PALE.has(tile) ? "#2b2620" : "#fbf6ea" }}>
      <svg viewBox="0 0 56 56" focusable="false">
        <g className="sym">{mark?.[1] ?? <path d={sign?.[1]} fill="none" stroke="currentColor" strokeWidth={LINE} strokeLinecap="round" strokeLinejoin="round" />}</g>
      </svg>
    </span>
  );
}

/** Every app this family draws, for the icon sheet and the tests. */
export const FLAT_APP_IDS: readonly string[] = [...Object.keys(SIGNS), ...Object.keys(MARKS)];
