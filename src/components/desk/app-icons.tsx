"use client";

import type { ReactNode } from "react";
import GoogleChromeIcon from "@/components/GoogleChromeIcon";
import { circle, gear, polygon, rect } from "./shapes";

/**
 * The built-in apps' icons, one drawing per app and direction, on a 56 grid.
 *
 * Keycap and Drafting stand on a tile the stylesheet draws (desk.css), so their
 * drawings keep to the middle 30 units; Cutout has no tile and uses the whole
 * square. Another maker's mark (Google Chrome, OpenClaw, Hermes) is never
 * redrawn: it is set, as it is, in the direction's tile.
 */

const P = ({ d, c, f, w, o, r }: { d: string; c?: string; f?: string; w?: number; o?: number; r?: boolean }) => (
  <path d={d} className={c} fill={f ?? (w ? "none" : undefined)} strokeWidth={w} opacity={o} fillRule={r ? "evenodd" : undefined} />
);

/** A crab seen from the front: the ClawBox mark, reduced to its silhouette. */
const CRAB_BODY = "M14.5 31.5c0-6.4 5.6-10.3 13.5-10.3s13.5 3.9 13.5 10.3c0 5.6-5.7 9.7-13.5 9.7s-13.5-4.1-13.5-9.7z";
const CLAW_L = "M12.6 25.5C8 23.4 6.5 18.6 8.6 14.4c1-2 2.5-3.3 4.3-4l-.6 7.2 6-4.2c1.3 3.3.6 7-1.7 9.4z";
const CLAW_R = "M43.4 25.5c4.6-2.1 6.1-6.9 4-11.1-1-2-2.5-3.3-4.3-4l.6 7.2-6-4.2c-1.3 3.3-.6 7 1.7 9.4z";
const LEGS = "M15 35.5l-5 2.5M17 39l-3.5 4.5M41 35.5l5 2.5M39 39l3.5 4.5";

/* ── Keycap: solid legends, one part inlaid in the accent ───────────────── */
// `i` is the inlay, `l` a legend fill, `s` a legend stroke, `x` a cut back to the key.
const KEYCAP: Readonly<Record<string, ReactNode>> = {
  settings: <><P c="l" r d={`${gear(28, 28, 15.5, 11.8, 8)}${circle(28, 28, 6.6)}`} /><P c="i" d={circle(28, 28, 3.6)} /></>,
  clawbox: <><P c="is" w={2.6} d={LEGS} /><P c="i" d={`${CRAB_BODY}${CLAW_L}${CLAW_R}`} /><P c="x" d={`${circle(23.2, 29.6, 2.3)}${circle(32.8, 29.6, 2.3)}`} /></>,
  "hermes-skills": <><P c="l" d="M14 19h8v-1.6a4.4 4.4 0 1 1 8.8 0V19H38v8h1.6a4.4 4.4 0 1 1 0 8.8H38V42H14z" /><P c="i" d={rect(20, 26.5, 9, 9, 2)} /></>,
  terminal: <><P c="s" w={4} d="M16 19.5l9 8.5-9 8.5" /><P c="i" d={rect(28, 34, 13, 4.4, 1.6)} /></>,
  coding: <><P c="s" w={3} d="M28 20v-4.5" /><P c="i" d={circle(28, 13.8, 2.8)} /><P c="l" d={`${rect(14.5, 19.5, 27, 20.5, 7)}${rect(10, 26, 3, 8, 1.5)}${rect(43, 26, 3, 8, 1.5)}`} /><P c="x" d={rect(18.5, 24, 19, 11, 4.5)} /><P c="i" d={`${circle(23.8, 29.5, 2)}${circle(32.2, 29.5, 2)}`} /></>,
  files: <><P c="i" d="M13 17.5a2.5 2.5 0 0 1 2.5-2.5h7.7l3.6 4H13z" /><P c="l" d="M13 20.8h27.5a2.5 2.5 0 0 1 2.5 2.5v14.2a2.5 2.5 0 0 1-2.5 2.5h-25a2.5 2.5 0 0 1-2.5-2.5z" /></>,
  clawkeep: <><P c="l" d="M28 12.5l13.5 5v9.3c0 8-5.3 13.7-13.5 16.7-8.2-3-13.5-8.7-13.5-16.7v-9.3z" /><P c="is" w={3.8} d="M21.5 27.5l4.8 4.8 8.4-9" /></>,
  "memory-shard": <><P c="l" d="M19.5 14h7l-4.3 9.8H13zM29.5 14h7L43 23.8h-9.2zM13.4 26.3h9l4 14.7zM33.6 26.3h9L29.6 41z" /><P c="i" d="M28 15.2l4 8.6h-8zM24.6 26.3h6.8L28 39z" /></>,
  "prime-radiant": <><P c="s" w={2.6} d={`${polygon(28, 28, 15.5, 6)}M28 12.5v7M41.4 20.2l-6 3.5M41.4 35.8l-6-3.5M28 43.5v-7M14.6 35.8l6-3.5M14.6 20.2l6 3.5`} /><P c="i" d={polygon(28, 28, 6.4, 6)} /></>,
  system_update: <><P c="s" w={3.6} d="M38.5 18a14 14 0 1 1-21 0" /><P c="l" d={rect(26, 11.5, 4, 12, 1.6)} /><P c="i" d="M20 23h16L28 33.5z" /></>,
  vault: <><P c="l" d={`${circle(14.8, 29, 3.6)}${circle(24, 29, 3.6)}`} /><P c="i" d="M36.3 38.5v-5.2a7.8 7.8 0 0 1-2.3-9.9c.9-1.7 2.2-2.9 3.7-3.5l.3 8 4.2-8.2c3.5 1.8 5 6 3.3 9.7a7 7 0 0 1-2.6 3v6.1z" /></>,
  store: <><P c="l" d="M15 28.5h26V41H31.5v-7.5h-7V41H15z" /><P c="i" d="M16.5 14.5h23l3.8 7.7c0 2.3-1.7 3.9-3.8 3.9s-3.8-1.6-3.8-3.9c0 2.3-1.7 3.9-3.8 3.9S28 24.5 28 22.2c0 2.3-1.8 3.9-3.9 3.9s-3.8-1.6-3.8-3.9c0 2.3-1.7 3.9-3.8 3.9s-3.8-1.6-3.8-3.9z" /></>,
  browser: <><P c="s" w={2.8} d={`${circle(28, 28, 14.5)}M13.5 28h29M28 13.5c-8.5 8-8.5 21 0 29M28 13.5c8.5 8 8.5 21 0 29`} /><P c="i" d="M29.4 15.8c4 4 5.6 7.4 5.9 10.8h-5.9z" /></>,
  web: <><P c="s" w={3} d={circle(28, 28, 14.5)} /><P c="i" d="M36.5 19.5 31 31l-6-6z" /><P c="l" d="M19.5 36.5 25 25l6 6z" /></>,
  vnc: <><P c="l" r d={`${rect(12, 14, 32, 22, 3)}${rect(15.5, 17.5, 25, 15, 1)}`} /><P c="l" d={rect(21, 38.5, 14, 3.4, 1.6)} /><P c="i" d="M24.5 19.5l11 5-4.7 1.7-1.7 4.7z" /></>,
  screenshot: <><P c="s" w={3.6} d="M14.5 22v-7.5H22M34 14.5h7.5V22M41.5 34v7.5H34M22 41.5h-7.5V34" /><P c="i" d={circle(28, 28, 5.6)} /></>,
  "live-activity": <><P c="s" w={3.6} d="M12 30h6.5l4-12.5L29 39l4-13 2.5 4h4" /><P c="i" d={circle(42, 30, 3.3)} /></>,
  clawdle: <><P c="s" w={3.4} d="M13.5 38c3-7 7.5-9 8.5-5.5s-3 6.5 1 7 6-3 9-3" /><P c="i" d="M27.5 29 38 14.5l5 3.7-10.5 14.5-6 2.3z" /></>,
  setup: <><P c="s" w={3.4} d="M27 18.5h14M27 28h14M27 37.5h14" /><P c="is" w={3.4} d="M14.5 18.5l2.6 2.6 4.6-5M14.5 28l2.6 2.6 4.6-5" /><P c="s" w={3.4} d="M16.5 37.5h3" /></>,
};

/* ── Cutout: flat planes, no tile ───────────────────────────────────────── */
const O = "#ff6a13", OD = "#d84f00", N = "#1d3768", W = "#ffffff", B = "#2f6bff", BD = "#1b48c8";
const S = "#54c6ff", T = "#14b89c", TD = "#0b8670", Y = "#ffc73a", R = "#f0413e", RD = "#c42a2c", G = "#a3b2ca", GD = "#7487a6";
// `paper` and `paper2` are the white planes: tinted in the light theme, where the ground is white too.
const CUTOUT: Readonly<Record<string, ReactNode>> = {
  settings: <><P f={G} d={gear(28, 28, 25, 19, 8)} /><path d={gear(28, 28, 25, 19, 8)} fill={GD} style={{ clipPath: "inset(0 0 0 50%)" }} /><P f={W} d={circle(28, 28, 10)} /><P f={O} d="M28 18a10 10 0 0 1 0 20z" /></>,
  clawbox: <><g stroke={OD} fill="none"><P w={4} d="M12 38l-8 4M15.5 43l-6 7M44 38l8 4M40.5 43l6 7" /></g><P f={O} d="M7 34C7 24.5 16 19 28 19s21 5.5 21 15c0 8.5-9 14-21 14S7 42.5 7 34z" /><P f={OD} d="M28 19c12 0 21 5.5 21 15 0 8.5-9 14-21 14z" /><P f={O} d="M10 25C2.5 22.5.5 14.5 4 8.5 5.6 5.7 8 4 10.5 3.5L10 14l9-7c2.5 5 1.5 11.5-2 15.5z" /><P f={OD} d="M46 25c7.5-2.5 9.5-10.5 6-16.5C50.4 5.7 48 4 45.5 3.5L46 14l-9-7c-2.5 5-1.5 11.5 2 15.5z" /><P f={W} d={`${circle(20.5, 31, 4.6)}${circle(35.5, 31, 4.6)}`} /><P f={N} d={`${circle(21.5, 31.5, 2.2)}${circle(34.5, 31.5, 2.2)}`} /></>,
  "hermes-skills": <><P f={T} d="M4 16h13v-3a7.5 7.5 0 0 1 11-6.6V52H4z" /><P f={TD} d="M28 6.4A7.5 7.5 0 0 1 32 13v3h12v11h2a7.5 7.5 0 1 1 0 15h-2v10H28z" /><P f={Y} d={circle(22, 34, 6)} /></>,
  terminal: <><P f={N} d={rect(3, 7, 50, 42)} /><P f={S} d={rect(3, 7, 50, 9)} /><P f={B} d="M28 7h25v9H28z" /><g fill="none" stroke={W}><P w={5} d="M11 23.5l9 8-9 8" /></g><P f={Y} d={rect(26, 37, 18, 5.5)} /></>,
  coding: <><P f={Y} d={`${circle(28, 6.5, 4.5)}${rect(26, 9, 4, 8)}`} /><P f={T} d={`${rect(1, 26, 8, 15)}`} /><P f={TD} d={rect(47, 26, 8, 15)} /><P c="paper" d="M7 16h21v35H13a6 6 0 0 1-6-6z" /><P c="paper2" d="M28 16h21v29a6 6 0 0 1-6 6H28z" /><P f={N} d={rect(12.5, 22.5, 31, 19)} /><P f={T} d={`${circle(21, 30, 3.7)}${circle(35, 30, 3.7)}`} /><P f={T} d="M22 35.5h12a6 4 0 0 1-12 0z" /></>,
  files: <><P f={OD} d="M3 9h18l5 7h27v32H3z" /><P f={W} d={rect(10, 13, 36, 20)} /><P c="paper2" d={rect(28, 13, 18, 20)} /><P f={O} d="M3 24h50v26H3z" /><P f="#ff8a45" d="M3 24h50L3 50z" /></>,
  clawkeep: <><P f={T} d="M28 3v50C13 47 5 37.5 5 24.5V11z" /><P f={TD} d="M28 3l23 8v13.5C51 37.5 43 47 28 53z" /><g fill="none" stroke={W}><P w={6} d="M16.5 27.5l8.5 8.5 15-16.5" /></g></>,
  "memory-shard": <><P f={S} d="M14 7h14l-9 15H3z" /><P f="#c4ecff" d="M28 7l9 15H19z" /><P f={B} d="M28 7h14l11 15H37z" /><P f={B} d="M3 22h16l9 29z" /><P f={S} d="M19 22h18l-9 29z" /><P f={BD} d="M37 22h16L28 51z" /></>,
  "prime-radiant": <>{[S, B, BD, N, BD, B].map((fill, i) => { const a = (k: number) => `${28 + 25 * Math.cos(((k * 60 - 90) * Math.PI) / 180)} ${28 + 25 * Math.sin(((k * 60 - 90) * Math.PI) / 180)}`; return <path key={i} fill={fill} d={`M28 28L${a(i)}L${a(i + 1)}z`} />; })}<P f={W} d={polygon(28, 28, 13, 6)} /><P f={Y} d={polygon(28, 28, 8.5, 6)} /></>,
  system_update: <><P f={S} d={circle(28, 28, 25)} /><P f={B} d="M28 3a25 25 0 0 1 0 50z" /><P f={W} d="M23 12h10v15h10L28 44 13 27h10z" /></>,
  vault: <><P f={O} d={rect(3, 3, 50, 50)} /><P f={OD} d="M53 3v50H3z" /><P f={W} d={`${circle(13, 29, 4.7)}${circle(25, 29, 4.7)}`} /><P f={W} d="M37 41.5v-7a9.5 9.5 0 0 1-3-12.3c1.1-2.1 2.7-3.5 4.5-4.2l.5 9.7 5-9.9c4.3 2.2 6 7.3 4 11.8a8.5 8.5 0 0 1-3 3.6v8.3z" /></>,
  store: <><P c="paper" d={rect(7, 26, 42, 26)} /><P c="paper2" d={rect(28, 26, 21, 26)} /><P f={TD} d={rect(12, 34, 12, 18)} /><P f={S} d={rect(30, 34, 14, 10)} /><P f={T} d="M9 5h9.5l-3.6 15v6a6.5 6.5 0 0 1-12.9-1V20z" /><P c="paper" d="M18.5 5H28v20a6.6 6.6 0 0 1-13.1 1v-6z" /><P f={T} d="M28 5h9.5l3.6 15v6A6.6 6.6 0 0 1 28 25z" /><P c="paper" d="M37.5 5H47l7 15v5a6.5 6.5 0 0 1-12.9 1v-6z" /></>,
  browser: <><P f={T} d={circle(28, 28, 25)} /><P f={B} d="M28 3a25 25 0 0 1 0 50z" /><P f={S} d="M28 3c-14 14-14 36 0 50 14-14 14-36 0-50z" /><P f="#8fe0c9" d="M10.5 10.2h35A25 25 0 0 0 10.5 10.2z" /><P f={BD} d="M10.5 45.8h35a25 25 0 0 1-35 0z" /><P f={W} o={0.92} d={rect(3.2, 26.2, 49.6, 3.6)} /></>,
  web: <><P c="paper" d={circle(28, 28, 25)} /><P c="paper2" d="M28 3a25 25 0 0 1 0 50z" /><P f={R} d="M42 14 32.5 32.5l-9-9z" /><P f={N} d="M14 42l9.5-18.5 9 9z" /></>,
  vnc: <><P f={GD} d="M22 40h12l3 13H19z" /><P f={N} d={rect(2, 5, 52, 37)} /><P f={S} d={rect(7, 10, 42, 27)} /><P f={B} d="M49 10v27H7z" /><P f={Y} d="M18 14l20 9.5-8.5 3L26.5 35z" /></>,
  screenshot: <><P f={R} d="M4 4h16v8h-8v8H4zM36 4h16v16h-8v-8h-8z" /><P f={RD} d="M4 36h8v8h8v8H4zM44 36h8v16H36v-8h8z" /><P c="paper" d={circle(28, 28, 12)} /><P f={S} d={circle(28, 28, 7)} /><P f={B} d="M28 21a7 7 0 0 1 0 14z" /></>,
  "live-activity": <><P f={T} d={circle(28, 28, 25)} /><P f={TD} d="M28 3a25 25 0 0 1 0 50z" /><g fill="none" stroke={W}><P w={5} d="M6 30h10.5l5-13.5 8 24 5.5-15 2.5 4.5H44" /></g><P f={Y} d={circle(44.5, 30, 5)} /></>,
  clawdle: <><g fill="none" stroke={B}><P w={6.5} d="M5 47c4-12 11-15 13-9.5s-4 11 3 11.5 10-5.5 17-5.5" /></g><P f={Y} d="M36.5 6 24 28.5l6 3.4L42.5 9.4z" /><P f="#e09a00" d="M42.5 9.4 30 31.9l6 3.4L48.5 12.8z" /><P f={R} d="M39.5.7l12 6.7-3 5.4-12-6.7z" /><P f={W} d="M24 28.5l12 6.8-12.5 8z" /><P f={N} d="M23.8 36.5l4.5 3.2-4.8 3.6z" /></>,
  setup: <><P f={O} d={rect(6, 8, 22, 45)} /><P f={OD} d={rect(28, 8, 22, 45)} /><P f={W} d={rect(12, 15, 32, 32)} /><P f={GD} d={rect(18, 3, 20, 10)} /><P f={T} d={rect(17, 21, 6, 6)} /><P f={T} d={rect(17, 33, 6, 6)} /><P f={N} d={`${rect(27, 22, 13, 4)}${rect(27, 34, 13, 4)}`} /></>,
};

/* ── Drafting: 1.5 line, construction lines, one solid datum ────────────── */
// `d` is a drawn line, `g` a construction line, `m` the datum.
const D = ({ d }: { d: string }) => <path d={d} className="d" pathLength={1} />;
const DRAFTING: Readonly<Record<string, ReactNode>> = {
  settings: <><P c="g" d={`${circle(28, 28, 17)}M28 9v38M9 28h38`} /><D d={gear(28, 28, 15, 11.5, 12)} /><D d={circle(28, 28, 7)} /><P c="m" d={circle(28, 28, 2.6)} /></>,
  clawbox: <><P c="g" d="M28 8v40M8 31.5h40" /><D d={CRAB_BODY} /><D d={CLAW_L} /><D d={CLAW_R} /><D d={LEGS} /><P c="m" d={`${rect(21, 28, 3.6, 3.6)}${rect(31.4, 28, 3.6, 3.6)}`} /></>,
  "hermes-skills": <><P c="g" d="M26 8v40M8 30.5h40" /><D d="M13 19h9v-2a4 4 0 0 1 8 0v2h9v8h2a4 4 0 0 1 0 8h-2v8H13z" /><P c="m" d={rect(23.5, 28, 5, 5)} /></>,
  terminal: <><P c="g" d="M8 22h40M28 8v40" /><D d={rect(12, 15, 32, 26)} /><D d="M17.5 26.5l5 4.5-5 4.5" /><P c="m" d={rect(26, 34, 10, 2.2)} /></>,
  coding: <><P c="g" d="M28 8v40M8 30h40" /><D d={rect(14, 20, 28, 21)} /><D d="M28 20v-5M10.5 27v7M45.5 27v7M23 36h10" /><D d={circle(28, 12.5, 2.5)} /><P c="m" d={`${rect(20, 26.5, 4, 4)}${rect(32, 26.5, 4, 4)}`} /></>,
  files: <><P c="g" d="M8 24h40M22 8v40" /><D d="M12 41V15h12l4 5h16v21z" /><D d="M12 24h32" /><P c="m" d="M12 15h12l4 5H12z" /></>,
  clawkeep: <><P c="g" d="M28 8v41M8 26h40" /><D d="M28 11.5l14 5v10c0 8-5.5 14-14 17.5-8.5-3.5-14-9.5-14-17.5v-10z" /><D d="M25 28.5h6v6.5h-6z" /><P c="m" d={circle(28, 25, 3.2)} /></>,
  "memory-shard": <><P c="g" d="M28 8v40M8 22.5h40" /><D d="M19 13h18l7 9.5L28 44 12 22.5z" /><D d="M12 22.5h32M19 13l3.5 9.5L28 44l5.5-21.5L37 13" /><P c="m" d="M28 13l5.5 9.5h-11z" /></>,
  "prime-radiant": <><P c="g" d={circle(28, 28, 18)} /><D d={polygon(28, 28, 16.5, 6)} /><D d={polygon(28, 28, 9.5, 6, 90)} /><D d="M28 11.5v7M42.3 19.7l-6 3.5M42.3 36.2l-6-3.5M28 44.5v-7M13.7 36.2l6-3.5M13.7 19.7l6 3.5" /><P c="m" d={polygon(28, 28, 3.8, 6)} /></>,
  system_update: <><P c="g" d="M28 8v40M8 28h40" /><D d={circle(28, 28, 15.5)} /><D d="M28 17v11M21 38h14" /><P c="m" d="M22.5 27h11L28 34.5z" /></>,
  vault: <><P c="g" d="M28 8v40M8 28h40" /><D d={rect(12, 12, 32, 32)} /><D d={circle(28, 28, 9.5)} /><D d="M28 18.5v-3M28 40.5v-3M37.5 28h3M15.5 28h3M44 18.5h3v5h-3M44 32.5h3v5h-3" /><P c="m" d={rect(26.5, 22, 3, 7.5)} /></>,
  store: <><P c="g" d="M28 8v40M8 24h40" /><D d="M14 27.5V43h28V27.5M23.5 43V33h9v10" /><D d="M15.5 13h25l4 9.5v3h-33v-3zM21.5 13l-2 12.5M28 13v12.5M34.5 13l2 12.5" /><P c="m" d="M21.5 13H28v12.5h-8.5z" /></>,
  browser: <><P c="g" d="M8 28h40M28 8v40" /><D d={circle(28, 28, 16)} /><D d="M12 28h32M28 12c-9 9-9 23 0 32M28 12c9 9 9 23 0 32M15 19.5h26M15 36.5h26" /><P c="m" d="M28 12c3.3 3.3 5.4 5.4 6.2 7.5H28z" /></>,
  web: <><P c="g" d="M8 28h40M28 8v40" /><D d={circle(28, 28, 16)} /><D d="M28 12v3M28 41v3M12 28h3M41 28h3" /><D d="M19 37l5.5-12.5 7 7z" /><P c="m" d="M37 19l-5.5 12.5-7-7z" /></>,
  vnc: <><P c="g" d="M28 8v40M8 26h40" /><D d={rect(11, 14, 34, 23)} /><D d="M28 37v5M19.5 42h17" /><P c="m" d="M23 19l12 5.5-5.2 1.8L28 31.5z" /></>,
  screenshot: <><P c="g" d="M8 28h40M28 8v40" /><D d="M13 21v-8h8M35 13h8v8M43 35v8h-8M21 43h-8v-8" /><D d={circle(28, 28, 7.5)} /><P c="m" d={circle(28, 28, 2.6)} /></>,
  "live-activity": <><P c="g" d="M8 18h40M8 28h40M8 38h40M18 8v40M38 8v40" /><D d="M10 28h9l3.5-11 6 23L33 24l2 4h6" /><P c="m" d={rect(41, 25.8, 4.4, 4.4)} /></>,
  clawdle: <><P c="g" d="M8 44h40M12 8v40" /><D d="M13 41c3-9 8-11 9.5-7s-3 8 1.5 8.5 7-4 12-4" /><D d="M27.5 31.5 39 13l5.5 3.5L33 35l-6.5 2.5z" /><P c="m" d="M27.5 31.5 33 35l-6.5 2.5z" /></>,
  setup: <><P c="g" d="M22 8v40M8 28h40" /><D d={rect(13, 12, 30, 32)} /><D d="M26 20h12M26 28h12M26 36h12" /><D d={`${rect(17, 34, 4, 4)}`} /><P c="m" d={`${rect(17, 18, 4, 4)}${rect(17, 26, 4, 4)}`} /></>,
};

/** Another maker's mark, as it is. */
export const FOREIGN: Readonly<Record<string, ReactNode>> = {
  openclaw: <image href="/openclaw-logo.svg" x={11} y={11} width={34} height={34} />,
  hermes: <image href="/hermes-agent.png" x={11} y={11} width={34} height={34} />,
  chrome: <svg x={12} y={12} width={32} height={32}><GoogleChromeIcon className="" /></svg>,
};

export type FirstStyleId = "keycap" | "cutout" | "drafting";
const SETS: Record<FirstStyleId, Readonly<Record<string, ReactNode>>> = { keycap: KEYCAP, cutout: CUTOUT, drafting: DRAFTING };

/** Every app a direction draws, for the icon sheet and the tests. */
export const DESK_APP_IDS: readonly string[] = [...Object.keys(KEYCAP), ...Object.keys(FOREIGN)];

export function deskAppIcon(style: FirstStyleId, id: string): ReactNode | null {
  const own = Object.prototype.hasOwnProperty.call(SETS[style], id) ? SETS[style][id] : undefined;
  const foreign = Object.prototype.hasOwnProperty.call(FOREIGN, id) ? FOREIGN[id] : undefined;
  if (!own && !foreign) return null;
  return (
    <svg className={`desk-app desk-app-${style}`} data-app={id} data-foreign={foreign ? "" : undefined} viewBox="0 0 56 56" aria-hidden="true" focusable="false">
      {/* Cutout has no tile: another maker's mark gets a plain white one. */}
      {foreign && style === "cutout" && <path d={rect(3, 3, 50, 50)} fill="#ffffff" />}
      {own ?? foreign}
    </svg>
  );
}
