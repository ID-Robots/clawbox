"use client";

import { useId, type ReactNode } from "react";
import GoogleChromeIcon from "@/components/GoogleChromeIcon";
import PrimeRadiantIcon from "@/components/PrimeRadiantIcon";
import { deskGlyph } from "../../glyphs";
import { circle } from "../../shapes";
import { HUES, INKS, LIGHTS, type Hue } from "./hues";
import { SYMBOLS } from "./symbols";

/**
 * Today's tile, better made (TASK-3837): the same square, the same place and
 * the same symbol for every app, drawn in vectors on a 56 grid. What the four
 * looks change is the material and where the colour lives, nothing else.
 * Every tile is drawn twice, square and round, because the shelf and the
 * launcher stand their apps on discs; _current/style.css shows the one its box asks for.
 */
export type Look = "polish" | "jewel" | "noir" | "porcelain";
type Stop = readonly [at: number, colour: string, opacity?: number];

const n = (v: number) => String(Math.round(v * 100) / 100);
/** A square whose corners turn gradually (a continuous curve), at the shipped tile's radius. */
function smoothSquare(inset: number, radius: number): string {
  const s = 56 - 2 * inset, r = radius - inset, rad = (d: number) => (d * Math.PI) / 180;
  const arc = Math.sin(rad(18)) * r * Math.SQRT2, c = r * Math.tan(rad(13.5)) * Math.cos(rad(27)), d = c * Math.tan(rad(27));
  const b = (1.6 * r - arc - c - d) / 3, a = 2 * b, p = 1.6 * r;
  const A = `a${n(r)} ${n(r)} 0 0 1`;
  return `M${n(inset + s - p)} ${n(inset)}c${n(a)} 0 ${n(a + b)} 0 ${n(a + b + c)} ${n(d)}${A} ${n(arc)} ${n(arc)}c${n(d)} ${n(c)} ${n(d)} ${n(b + c)} ${n(d)} ${n(a + b + c)}`
    + `V${n(inset + s - p)}c0 ${n(a)} 0 ${n(a + b)} ${n(-d)} ${n(a + b + c)}${A} ${n(-arc)} ${n(arc)}c${n(-c)} ${n(d)} ${n(-b - c)} ${n(d)} ${n(-a - b - c)} ${n(d)}`
    + `H${n(inset + p)}c${n(-a)} 0 ${n(-a - b)} 0 ${n(-a - b - c)} ${n(-d)}${A} ${n(-arc)} ${n(-arc)}c${n(-d)} ${n(-c)} ${n(-d)} ${n(-b - c)} ${n(-d)} ${n(-a - b - c)}`
    + `V${n(inset + p)}c0 ${n(-a)} 0 ${n(-a - b)} ${n(d)} ${n(-a - b - c)}${A} ${n(arc)} ${n(-arc)}c${n(c)} ${n(-d)} ${n(b + c)} ${n(-d)} ${n(a + b + c)} ${n(-d)}z`;
}
const SQUARE = smoothSquare(0, 16), SQUARE_IN = smoothSquare(0.5, 16);
const DISC = circle(28, 28, 28), DISC_IN = circle(28, 28, 27.5);

/** The same paint on both outlines. */
const Coat = ({ fill, rim, width = 1, className = "" }: { fill?: string; rim?: string; width?: number; className?: string }) => (
  <>
    <path className={`sq ${className}`} d={rim ? SQUARE_IN : SQUARE} fill={fill ?? "none"} stroke={rim} strokeWidth={rim ? width : undefined} />
    <path className={`ci ${className}`} d={rim ? DISC_IN : DISC} fill={fill ?? "none"} stroke={rim} strokeWidth={rim ? width : undefined} />
  </>
);
const stops = (list: readonly Stop[]) => list.map(([at, colour, opacity]) => <stop key={at} offset={at} stopColor={colour} stopOpacity={opacity} />);
const Down = ({ id, list, from = 0, to = 56, lean = 0 }: { id: string; list: readonly Stop[]; from?: number; to?: number; lean?: number }) => (
  <linearGradient id={id} gradientUnits="userSpaceOnUse" x1={28 - lean} y1={from} x2={28 + lean} y2={to}>{stops(list)}</linearGradient>
);
const Round = ({ id, list, cx = 28, cy, r, flat = 1 }: { id: string; list: readonly Stop[]; cx?: number; cy: number; r: number; flat?: number }) => (
  <radialGradient id={id} gradientUnits="userSpaceOnUse" cx={0} cy={0} r={r} gradientTransform={`translate(${cx} ${cy}) scale(1 ${flat})`}>{stops(list)}</radialGradient>
);

/** The Vault's own mark: three password dots and the claw, from its artwork. */
const VAULT = `${circle(-13.5, 0, 3.45)}${circle(-5.35, 0, 3.45)}${circle(2.8, 0, 3.45)}M10.5-5.39c-.72 .17-1.68 1.27-2.24 2.54-.78 1.79-.42 4.11 .9 5.68 .26 .32 .26 .32 .21 .72-.13 1 .09 1.69 .63 1.89 .32 .12 4.84 .04 5.05-.09 .48-.3 .67-1.12 .46-1.97-.05-.2-.05-.2 .21-.51 1.29-1.53 1.67-3.55 1.02-5.46-.56-1.67-2.15-3.2-2.79-2.7-.13 .1-.13 .1-.13 1.18 0 .97-.01 1.12-.1 1.46-.21 .84-.55 1.64-.94 2.23-.09 .13-.17 .27-.19 .32-.1 .26-.42-.12-.86-1.01-.56-1.16-.64-1.53-.64-2.95 0-1.22 0-1.21-.26-1.32-.15-.06-.15-.06-.33-.02z`;
/** Room each symbol takes, for one weight across the set: a wide folder and a round gear at one size do not look the same size. */
const ROOM: Readonly<Record<string, number>> = { settings: 1.34, files: 1.32, clawkeep: 1.34, "memory-shard": 1.38, system_update: 1.2, vnc: 1.28, screenshot: 1.28, "live-activity": 1.32, clawdle: 1.22, store: 1.32, "hermes-skills": 1.3, terminal: 1.36, web: 1.3, setup: 1.4, vault: 1.15 };
/** Seen middle against measured middle. */
const NUDGE: Readonly<Record<string, readonly [number, number]>> = { "memory-shard": [0, 1], store: [0, -0.4], "hermes-skills": [0.8, -0.8], clawkeep: [0, 0.3] };

const picture = (href: string, w: number, y = 0) => <image href={href} x={28 - w / 2} y={28 - w / 2 + y} width={w} height={w} />;
const crisp = (src: string, w: number, y = 0) => picture(src, w, y);
/** The apps drawn as artwork today keep it. */
function art(id: string, look: Look): ReactNode | null {
  switch (id) {
    case "clawbox": return crisp("/clawbox-crab.png", 41);
    case "coding": return picture("/coding-agent.png", 40, -1.5);
    case "browser": return picture("/agent-browser-flat-globe.png", look === "noir" ? 50 : 52);
    case "openclaw": return <image href="/openclaw-logo.svg" x={10.5} y={10} width={35} height={35} />;
    case "hermes": return <svg x={11} y={11} width={34} height={34} viewBox="0 0 34 34"><clipPath id="dk-hermes"><rect width={34} height={34} rx={8} /></clipPath><image href="/hermes-agent.png" width={34} height={34} clipPath="url(#dk-hermes)" /></svg>;
    case "chrome": return <svg x={11} y={11} width={34} height={34}><GoogleChromeIcon className="" /></svg>;
    case "prime-radiant": return <svg className="pr" x={9.5} y={9.5} width={37} height={37}><PrimeRadiantIcon className="" /></svg>;
    default: return null;
  }
}
const PALE = new Set(["browser", "chrome"]);

/** The tile's material: its gradients, and the coats laid one over the other. */
function material(look: Look, id: string, g: string): { defs: ReactNode; coats: ReactNode } {
  const [pale, bright, body, deep, shade] = HUES[id];
  const [, lightBright, lightBody] = LIGHTS[id] ?? HUES[id];
  const u = (k: string) => `url(#${g}${k})`;
  const light = PALE.has(id);
  if (look === "polish") {
    return {
      defs: <>
        <Down id={`${g}b`} lean={7} list={light ? [[0, "#ffffff"], [0.55, body], [1, deep]] : [[0, bright], [0.48, body], [1, deep]]} />
        <Round id={`${g}g`} cy={-4} r={40} flat={0.86} list={[[0, "#ffffff", 0.34], [0.55, "#ffffff", 0.09], [1, "#ffffff", 0]]} />
        <Round id={`${g}w`} cy={60} r={34} flat={0.6} list={[[0, id === "clawbox" ? "#ff6a13" : id === "openclaw" ? "#ff3b3b" : light ? "#ffffff" : bright, id === "clawbox" || id === "openclaw" ? 0.62 : 0.5], [1, body, 0]]} />
        <Down id={`${g}r`} list={[[0, "#ffffff", light ? 1 : 0.78], [0.22, "#ffffff", 0.24], [0.6, "#ffffff", 0.05], [1, "#ffffff", 0.2]]} />
      </>,
      coats: <><Coat fill={u("b")} /><Coat fill={u("g")} className="fine" /><Coat fill={u("w")} className="fine" /><Coat rim={u("r")} /></>,
    };
  }
  if (look === "jewel") {
    const ember = id === "clawbox" || id === "openclaw" || id === "terminal" || id === "hermes";
    const core: readonly Stop[] = light
      ? [[0, "#ffffff"], [0.5, "#e6f1ff"], [0.8, "#9fc3f2"], [1, "#4f7fc4"]]
      : ember ? [[0, lightBody], [0.3, deep], [0.75, shade], [1, "#020308"]] : [[0, bright], [0.36, body], [0.72, deep], [1, shade]];
    return {
      defs: <>
        <Round id={`${g}b`} cy={33} r={36} list={core} />
        <Round id={`${g}g`} cy={57} r={34} flat={0.5} list={[[0, light ? "#ffffff" : lightBright, 0.95], [0.4, light ? "#ffffff" : lightBody, 0.6], [1, light ? "#ffffff" : lightBody, 0]]} />
        <Round id={`${g}w`} cy={-3} r={34} flat={0.4} list={[[0, light ? "#ffffff" : lightBright, 0.6], [0.5, lightBright, 0.18], [1, lightBright, 0]]} />
        <Down id={`${g}r`} list={[[0, light ? "#ffffff" : ember ? "#ffffff" : pale, 1], [0.3, ember ? lightBright : bright, 0.62], [0.65, ember ? lightBody : body, 0.55], [1, ember ? lightBright : pale, 0.9]]} />
      </>,
      coats: <><Coat fill={u("b")} /><Coat fill={u("g")} className="fine" /><Coat fill={u("w")} className="fine" /><Coat rim={u("r")} width={0.8} /></>,
    };
  }
  if (look === "noir") {
    return {
      defs: <>
        <Down id={`${g}b`} lean={5} list={[[0, "#33363f"], [0.4, "#191b21"], [1, "#08090c"]]} />
        <Round id={`${g}g`} cy={30} r={29} list={[[0, lightBody, 0.46], [0.55, lightBody, 0.16], [1, lightBody, 0]]} />
        <Down id={`${g}r`} list={[[0, "#ffffff", 0.5], [0.2, "#ffffff", 0.17], [0.7, "#ffffff", 0.07], [1, "#ffffff", 0.13]]} />
      </>,
      coats: <><Coat fill={u("b")} /><Coat fill={u("g")} /><Coat rim={u("r")} /></>,
    };
  }
  return {
    defs: <>
      <Down id={`${g}b`} lean={5} list={[[0, "#ffffff"], [0.5, "#f5f7fb"], [1, "#d8dfeb"]]} />
      <Round id={`${g}g`} cy={58} r={34} flat={0.62} list={[[0, lightBright, 0.42], [1, lightBright, 0]]} />
      <Down id={`${g}r`} list={[[0, "#ffffff"], [0.5, "#ffffff", 0.8], [1, "#aab6cb", 0.75]]} />
    </>,
    coats: <><Coat fill={u("b")} /><Coat fill={u("g")} className="fine" /><Coat rim={u("r")} /></>,
  };
}

/** From what to what a symbol is coloured. */
function ink(look: Look, id: string): readonly Stop[] {
  const [pale] = HUES[id];
  const [lPale, lBright, lBody] = LIGHTS[id] ?? HUES[id];
  if (look === "polish") return [[0, "#ffffff"], [0.45, "#ffffff"], [1, pale]];
  if (look === "jewel") return [[0, "#ffffff"], [0.5, "#ffffff"], [1, id === "terminal" ? lBright : pale]];
  if (look === "noir") return [[0, lPale], [0.3, lBright], [1, lBody]];
  const [, iBright, iBody, iDeep] = INKS[id] ?? LIGHTS[id] ?? HUES[id];
  return [[0, iBright], [0.42, iBody], [1, iDeep]];
}

function Tile({ id, look }: { id: string; look: Look }) {
  const g = `dk${useId().replace(/\W/g, "")}`;
  const { defs, coats } = material(look, id, g);
  const own = art(id, look);
  const d = id === "vault" ? VAULT : SYMBOLS[id];
  const [nx, ny] = NUDGE[id] ?? [0, 0];
  const light: Hue = LIGHTS[id] ?? HUES[id];
  return (
    <span className="desk-app desk-app-now" data-app={id} data-art={own ? "" : undefined} aria-hidden="true" style={{ "--h2": light[1], "--h3": light[2], "--h4": PALE.has(id) ? "#1d3a66" : HUES[id][3], "--h5": HUES[id][4], "--l4": light[3] } as React.CSSProperties}>
      <svg viewBox="0 0 56 56" focusable="false">
        <defs>{defs}{!own && <linearGradient id={`${g}i`} gradientUnits="userSpaceOnUse" x1={-3} y1={-9} x2={3} y2={look === "noir" ? 12 : 9}>{stops(ink(look, id))}</linearGradient>}</defs>
        {coats}
        <g className="sym">{own ?? <path transform={`translate(${28 + nx} ${28 + ny}) scale(${n(ROOM[id] * (look === "noir" && id !== "vault" ? 1.1 : 1))})`} d={d} fill={`url(#${g}i)`} />}</g>
      </svg>
    </span>
  );
}

export function currentIcon(look: Look) {
  return function icon(id: string): ReactNode | null {
    return Object.prototype.hasOwnProperty.call(HUES, id) ? <Tile id={id} look={look} /> : null;
  };
}

/** The shell's glyphs stay the ones it has: the same Material Symbols, in the look's ink. */
export function currentGlyph(name: string, size: number): ReactNode | null {
  // "open" is the shell's own name for a play sign: the font has no such glyph and would write the word.
  return deskGlyph("keycap", name, size) ? <span className="material-symbols-rounded" style={{ fontSize: size }}>{name === "open" ? "play_arrow" : name}</span> : null;
}
