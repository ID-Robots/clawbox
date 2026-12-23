/**
 * The state of a thing as a cut stone, seen from above: emerald = all well,
 * amber = something waits for you, ruby = broken, sapphire = still looking.
 * One light from the upper left; every facet is shaded by where it faces.
 * Never the only sign: the words beside it say the same.
 */
export type GemTone = "good" | "warn" | "bad" | "busy";

/** Its four colours are the palette's own (`--k-gem-*` in kit.css), so the stone goes with the theme. */
const stone = (tone: GemTone) => ["-deep", "", "-lit", "-glow"].map((part) => `var(--k-gem-${tone}${part})`);
const at = (radius: number, turn: number) => { const a = (turn / 16) * Math.PI * 2 - Math.PI / 2; return [50 + radius * Math.cos(a), 50 + radius * Math.sin(a)] as const; };
const path = (...points: (readonly [number, number])[]) => `M${points.map(([x, y]) => `${x.toFixed(2)} ${y.toFixed(2)}`).join("L")}Z`;
/** How much light a facet facing this way takes, 0 to 1; neighbours break it up, as they do in a stone. */
const light = (turn: number, tilt: number, spark: number) => Math.max(0.03, Math.min(1, 0.5 + 0.5 * tilt * Math.cos(((turn - 14) / 16) * Math.PI * 2) + spark));

const FACETS = Array.from({ length: 8 }, (_, i) => {
  const c = i * 2; // the middle of this eighth
  const spark = [0.16, -0.14, 0.08, -0.2, 0.18, -0.06, 0.12, -0.16][i];
  return [
    { d: path(at(27, c - 1), at(27, c + 1), at(37, c)), l: light(c, 0.72, spark) }, // star
    { d: path(at(27, c + 1), at(37, c), at(46, c + 1), at(37, c + 2)), l: light(c + 1, 0.94, -spark * 0.8) }, // kite
    { d: path(at(37, c), at(48, c), at(46, c + 1)), l: light(c + 0.5, 1, spark * 0.9 - 0.1) }, // girdle
    { d: path(at(37, c), at(48, c), at(46, c - 1)), l: light(c - 0.5, 1, 0.08 - spark * 0.5) },
  ];
}).flat();
const TABLE = path(...Array.from({ length: 8 }, (_, i) => at(27, i * 2 + 1)));

export default function Gem({ tone, size = 88 }: { tone: GemTone; size?: number }) {
  const [deep, body, lit, glow] = stone(tone);
  const shade = (l: number) => (l < 0.5 ? `color-mix(in oklab, ${body} ${Math.round(l * 200)}%, ${deep})` : `color-mix(in oklab, ${lit} ${Math.round((l - 0.5) * 150)}%, ${body})`);
  const id = `gem-${tone}`;
  return (
    <svg width={size} height={size} viewBox="0 0 100 100" aria-hidden="true" data-gem={tone} style={{ flex: "none", overflow: "visible", filter: `drop-shadow(0 ${size / 11}px ${size / 5}px color-mix(in srgb, ${glow} 48%, transparent))` }}>
      <defs>
        <linearGradient id={`${id}-t`} x1="0.15" y1="0" x2="0.8" y2="1"><stop offset="0" style={{ stopColor: lit }} /><stop offset="0.36" style={{ stopColor: body }} /><stop offset="0.72" style={{ stopColor: deep }} /><stop offset="1" style={{ stopColor: body }} /></linearGradient>
        <radialGradient id={`${id}-g`} cx="0.62" cy="0.78" r="0.5"><stop offset="0" style={{ stopColor: glow }} stopOpacity="0.95" /><stop offset="1" style={{ stopColor: glow }} stopOpacity="0" /></radialGradient>
      </defs>
      {FACETS.map((facet, i) => <path key={i} d={facet.d} style={{ fill: shade(facet.l), stroke: lit }} strokeOpacity="0.2" strokeWidth="0.35" strokeLinejoin="round" />)}
      <path d={TABLE} fill={`url(#${id}-t)`} /><path d={TABLE} fill={`url(#${id}-g)`} />
      <path d={path(at(27, 13), at(27, 15), at(27, 1), at(9, 2), at(16, 13))} style={{ fill: "var(--k-gem-shine)" }} opacity="0.26" />
      <path d={TABLE} fill="none" style={{ stroke: lit }} strokeOpacity="0.75" strokeWidth="0.6" strokeLinejoin="round" />
    </svg>
  );
}
