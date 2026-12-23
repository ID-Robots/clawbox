"use client";

import { useId, type CSSProperties, type ReactNode } from "react";
import GoogleChromeIcon from "@/components/GoogleChromeIcon";
import PrimeRadiantIcon from "@/components/PrimeRadiantIcon";
import { APP_HUES, APP_LIGHTS, APP_SYMBOLS } from "@/lib/desktop-app-art";

/**
 * A built-in app's icon, tile included: deep lacquer lit from inside and dark
 * at the edge, a hair-thin bright rim, and the app's symbol in white
 * (TASK-3837). Vector on a 56 grid, filling the box it is put in; the shadow
 * and the coloured glow under it are `.app-icon` in src/app/desktop.css.
 *
 * The shape is where it stands: a square `tile` on the desktop, a disc in the
 * `launcher` and on the `shelf`, a `small` square on a Recents card, and the
 * bare `mark` in a menu row.
 */
export type AppIconShape = "tile" | "launcher" | "shelf" | "small" | "mark";

type Stop = readonly [at: number, colour: string, opacity?: number];

/** The tile: a 56 square whose corners turn gradually, and the same half a unit in, for the rim. */
const SQUARE = "M30.4 0c8.96 0 13.44 0 16.86 1.74a16 16 0 0 1 6.99 6.99c1.74 3.42 1.74 7.9 1.74 16.86V30.4c0 8.96 0 13.44-1.74 16.86a16 16 0 0 1-6.99 6.99c-3.42 1.74-7.9 1.74-16.86 1.74H25.6c-8.96 0-13.44 0-16.86-1.74a16 16 0 0 1-6.99-6.99c-1.74-3.42-1.74-7.9-1.74-16.86V25.6c0-8.96 0-13.44 1.74-16.86a16 16 0 0 1 6.99-6.99c3.42-1.74 7.9-1.74 16.86-1.74z";
const SQUARE_RIM = "M30.7 0.5c8.68 0 13.02 0 16.34 1.69a15.5 15.5 0 0 1 6.77 6.77c1.69 3.32 1.69 7.66 1.69 16.34V30.7c0 8.68 0 13.02-1.69 16.34a15.5 15.5 0 0 1-6.77 6.77c-3.32 1.69-7.66 1.69-16.34 1.69H25.3c-8.68 0-13.02 0-16.34-1.69a15.5 15.5 0 0 1-6.77-6.77c-1.69-3.32-1.69-7.66-1.69-16.34V25.3c0-8.68 0-13.02 1.69-16.34a15.5 15.5 0 0 1 6.77-6.77c3.32-1.69 7.66-1.69 16.34-1.69z";
const DISC = "M0 28a28 28 0 1 0 56 0a28 28 0 1 0-56 0z";
const DISC_RIM = "M0.5 28a27.5 27.5 0 1 0 55 0a27.5 27.5 0 1 0-55 0z";

/** The Vault's own mark, from its artwork: three password dots and a claw. */
const VAULT = "M-16.95 0a3.45 3.45 0 1 0 6.9 0a3.45 3.45 0 1 0-6.9 0zM-8.8 0a3.45 3.45 0 1 0 6.9 0a3.45 3.45 0 1 0-6.9 0zM-0.65 0a3.45 3.45 0 1 0 6.9 0a3.45 3.45 0 1 0-6.9 0zM10.5-5.39c-.72 .17-1.68 1.27-2.24 2.54-.78 1.79-.42 4.11 .9 5.68 .26 .32 .26 .32 .21 .72-.13 1 .09 1.69 .63 1.89 .32 .12 4.84 .04 5.05-.09 .48-.3 .67-1.12 .46-1.97-.05-.2-.05-.2 .21-.51 1.29-1.53 1.67-3.55 1.02-5.46-.56-1.67-2.15-3.2-2.79-2.7-.13 .1-.13 .1-.13 1.18 0 .97-.01 1.12-.1 1.46-.21 .84-.55 1.64-.94 2.23-.09 .13-.17 .27-.19 .32-.1 .26-.42-.12-.86-1.01-.56-1.16-.64-1.53-.64-2.95 0-1.22 0-1.21-.26-1.32-.15-.06-.15-.06-.33-.02z";
/** One weight across the set: a wide folder and a round gear drawn at one size do not look the same size. */
const SCALE: Readonly<Record<string, number>> = { settings: 1.34, files: 1.32, clawkeep: 1.34, "memory-shard": 1.38, system_update: 1.2, vnc: 1.28, screenshot: 1.28, "live-activity": 1.32, clawdle: 1.22, store: 1.32, "hermes-skills": 1.3, terminal: 1.36, web: 1.3, setup: 1.4, vault: 1.15 };
/** Where a symbol looks centred, against where its box is. */
const NUDGE: Readonly<Record<string, readonly [number, number]>> = { "memory-shard": [0, 1], store: [0, -0.4], "hermes-skills": [0.8, -0.8], clawkeep: [0, 0.3] };

/**
 * OpenClaw's crab, still. Its file, public/openclaw-logo.svg, is the same
 * drawing afloat: as an image it moves for as long as it is on the page, and
 * one such icon on the desktop cost 60 style recalcs a second at rest.
 */
const Crab = ({ paint }: { paint: string }) => (
  <svg x={10.5} y={10} width={35} height={35} viewBox="0 0 120 120" fill="none">
    <linearGradient id={paint} x1="0%" y1="0%" x2="100%" y2="100%"><stop offset="0%" stopColor="#ff4d4d" /><stop offset="100%" stopColor="#991b1b" /></linearGradient>
    <g fill={`url(#${paint})`}>
      <path d="M60 10C30 10 15 35 15 55C15 75 30 95 45 100L45 110L55 110L55 100C55 100 60 102 65 100L65 110L75 110L75 100C90 95 105 75 105 55C105 35 90 10 60 10Z" />
      <path d="M20 45C5 40 0 50 5 60C10 70 20 65 25 55C28 48 25 45 20 45Z" />
      <path d="M100 45C115 40 120 50 115 60C110 70 100 65 95 55C92 48 95 45 100 45Z" />
    </g>
    <path d="M45 15Q35 5 30 8M75 15Q85 5 90 8" stroke="#ff4d4d" strokeWidth="3" strokeLinecap="round" />
    <g fill="#050810"><circle cx="45" cy="35" r="6" /><circle cx="75" cy="35" r="6" /></g>
    <g fill="#00e5cc"><circle cx="46" cy="34" r="2.5" /><circle cx="76" cy="34" r="2.5" /></g>
  </svg>
);

/** The apps drawn as artwork keep it; `own` is an id of this copy's. */
function artwork(id: string, own: string): ReactNode | null {
  switch (id) {
    case "clawbox": return <image href="/clawbox-crab.png" x={7.5} y={7.5} width={41} height={41} />;
    case "coding": return <image href="/coding-agent.png" x={8} y={6.5} width={40} height={40} />;
    case "browser": return <image href="/agent-browser-flat-globe.png" x={2} y={2} width={52} height={52} />;
    case "openclaw": return <Crab paint={own} />;
    case "hermes": return <><clipPath id={own}><rect x={11} y={11} width={34} height={34} rx={8} /></clipPath><image href="/hermes-agent.png" x={11} y={11} width={34} height={34} clipPath={`url(#${own})`} /></>;
    case "chrome": return <svg x={11} y={11} width={34} height={34}><GoogleChromeIcon className="" /></svg>;
    case "prime-radiant": return <svg x={9.5} y={9.5} width={37} height={37}><PrimeRadiantIcon className="" /></svg>;
    default: return null;
  }
}

/** The apps on a white tile, and those on a near-black one, whose colour is all in the light. */
const WHITE = new Set(["browser", "chrome"]);
const EMBER = new Set(["clawbox", "openclaw", "terminal", "hermes"]);

const stops = (list: readonly Stop[]) => list.map(([at, colour, opacity]) => <stop key={at} offset={at} stopColor={colour} stopOpacity={opacity} />);
const Glow = ({ id, cy, r, flat = 1, list }: { id: string; cy: number; r: number; flat?: number; list: readonly Stop[] }) => (
  <radialGradient id={id} gradientUnits="userSpaceOnUse" cx={0} cy={0} r={r} gradientTransform={`translate(28 ${cy}) scale(1 ${flat})`}>{stops(list)}</radialGradient>
);

export default function DesktopAppIcon({ id, shape }: { id: string; shape: AppIconShape }) {
  // Every icon is on the page several times over: gradient ids of its own.
  const g = `app-icon-${useId().replace(/\W/g, "")}`;
  if (!Object.prototype.hasOwnProperty.call(APP_HUES, id)) return null;
  const [pale, bright, body, deep, shade] = APP_HUES[id];
  const light = APP_LIGHTS[id] ?? APP_HUES[id];
  const white = WHITE.has(id);
  const ember = EMBER.has(id);
  const [, lit, litBody] = white ? ["", "#ffffff", "#ffffff"] : light;
  const url = (part: string) => `url(#${g}${part})`;
  const round = shape === "launcher" || shape === "shelf";
  const outline = round ? DISC : SQUARE;
  const drawn = artwork(id, `${g}art`);
  const [dx, dy] = NUDGE[id] ?? [0, 0];
  return (
    <span className="app-icon" data-app={id} data-shape={shape} aria-hidden="true" style={{ "--app-glow": light[2], "--app-lift": light[1], "--app-shade": shade } as CSSProperties}>
      <svg viewBox="0 0 56 56" focusable="false">
        <defs>
          {shape !== "mark" && <>
            <Glow id={`${g}core`} cy={33} r={36} list={white
              ? [[0, "#ffffff"], [0.5, "#e6f1ff"], [0.8, "#9fc3f2"], [1, "#4f7fc4"]]
              : ember ? [[0, litBody], [0.3, deep], [0.75, shade], [1, "#020308"]] : [[0, bright], [0.36, body], [0.72, deep], [1, shade]]} />
            <linearGradient id={`${g}rim`} gradientUnits="userSpaceOnUse" x1={28} y1={0} x2={28} y2={56}>{stops([
              [0, white || ember ? "#ffffff" : pale], [0.3, ember ? lit : bright, 0.62], [0.65, ember ? litBody : body, 0.55], [1, ember ? lit : pale, 0.9],
            ])}</linearGradient>
          </>}
          {/* The light from below and from above: too fine to read on a small tile. */}
          {(shape === "tile" || round) && <>
            <Glow id={`${g}low`} cy={57} r={34} flat={0.5} list={[[0, lit, 0.95], [0.4, litBody, 0.6], [1, litBody, 0]]} />
            <Glow id={`${g}high`} cy={-3} r={34} flat={0.4} list={[[0, lit, 0.6], [0.5, light[1], 0.18], [1, light[1], 0]]} />
          </>}
          {!drawn && <linearGradient id={`${g}ink`} gradientUnits="userSpaceOnUse" x1={-3} y1={-9} x2={3} y2={9}>{stops([[0, "#ffffff"], [0.5, "#ffffff"], [1, id === "terminal" ? light[1] : pale]])}</linearGradient>}
        </defs>
        {shape !== "mark" && <path d={outline} fill={url("core")} />}
        {(shape === "tile" || round) && <><path d={outline} fill={url("low")} /><path d={outline} fill={url("high")} /></>}
        {shape !== "mark" && <path d={round ? DISC_RIM : SQUARE_RIM} fill="none" stroke={url("rim")} strokeWidth={0.8} />}
        <g className="app-icon-symbol">
          {drawn ?? <path transform={`translate(${28 + dx} ${28 + dy}) scale(${SCALE[id]})`} d={id === "vault" ? VAULT : APP_SYMBOLS[id]} fill={url("ink")} />}
        </g>
      </svg>
    </span>
  );
}
