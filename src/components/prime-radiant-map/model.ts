import type { VaultGraph } from "@/lib/prime-radiant/graph";
import type { GraphInsights } from "@/lib/prime-radiant/graph-communities";
import { isRelatedWeight, LINK_WEIGHT } from "@/lib/prime-radiant/graph-weights";
import { quietLook } from "@/lib/quiet-look";
import type { CameraState, MapKind } from "./view";

/** The Map's data and what it keeps between visits; what is drawn from it is in PrimeRadiantMap.tsx. */

export type Mode = MapKind | "none";

export interface Model {
  revision: string | null;
  truncated: boolean;
  n: number;
  ids: string[];
  titles: string[];
  /** Title and path, lower-cased, for the search. */
  haystack: string[];
  index: Map<string, number>;
  /** Legend order: most pages first; "" is "no domain". */
  domains: string[];
  domainSize: number[];
  domainOf: Uint16Array;
  degree: Float32Array;
  sources: Uint16Array;
  sizes: Float32Array;
  ends: Uint32Array;
  weights: Float32Array;
  links: number;
  /** Related hints (a shared topic or domain): drawn, never counted as links. */
  related: number;
  offsets: Int32Array;
  adj: Int32Array;
  /** The most connected pages, which keep a label. */
  hubs: number[];
  /** Each page's place by connections, busiest first: the density slider keeps the front of the line. */
  rank: Int32Array;
}

export interface Analysis {
  communities: Int32Array;
  insights: GraphInsights;
}

/**
 * Domain and community colours, biggest first: ClawBox orange and a soft grey
 * lead, with warm and clear accents between them — all readable on the dark
 * ground. Past twelve, golden-angle hues.
 */
const PALETTE = [
  "#f97316", // ClawBox orange
  "#38bdf8", // sky
  "#fbbf24", // amber
  "#a8a29e", // warm grey
  "#2dd4bf", // teal
  "#fb7185", // rose
  "#a3e635", // lime
  "#a78bfa", // violet
  "#fdba74", // light orange
  "#d4d4d8", // light grey
  "#f0abfc", // fuchsia
  "#94a3b8", // slate grey
];
/** Pages with no domain, and communities of one: a quieter grey than the palette's. */
const GREY: [number, number, number] = [100, 106, 118];
/** The same in the new look: earth tones a step apart in lightness as well as hue, and warm grey for no group. */
const EARTH_PALETTE = ["#e08a5c", "#8fb3ad", "#d9b56e", "#b5afa3", "#a3b886", "#c97f6c", "#bdb878", "#6f9791", "#e9d5ae", "#8f8a7e", "#a56a45", "#7d9565"];
const WARM_GREY: [number, number, number] = [118, 113, 104];
export const noGroup = (): [number, number, number] => (quietLook() ? WARM_GREY : GREY);
export const HUB_LABELS = 20;
/** Search matches that get a label of their own (more would be a wall of text). */
export const MATCH_LABELS = 12;
export const LIST_LIMIT = 300;
export const CHIPS = 6;
/**
 * The density slider (0–100) on a log scale: the far left keeps the 50 most
 * connected pages, the far right every page, the middle about √(50 · pages).
 */
export const DENSITY_FEWEST = 50;
export const DENSITY_KEY = "clawbox.primeRadiant.mapDensity";
export const SPIN_KEY = "clawbox.primeRadiant.mapSpin";

/** The Map's slider and turn, remembered on this browser. */
export function remembered(key: string): string | null {
  try {
    return window.localStorage.getItem(key);
  } catch {
    return null;
  }
}

export function remember(key: string, value: string): void {
  try {
    window.localStorage.setItem(key, value);
  } catch {
    // Storage refused (a private window): the choice lasts this visit.
  }
}

/** Colour k: the palette, then golden-angle hues (the earth tones come round again instead). */
export function rgb(k: number): [number, number, number] {
  const quiet = quietLook();
  if (quiet || k < PALETTE.length) {
    const h = quiet ? EARTH_PALETTE[k % EARTH_PALETTE.length] : PALETTE[k];
    return [parseInt(h.slice(1, 3), 16), parseInt(h.slice(3, 5), 16), parseInt(h.slice(5, 7), 16)];
  }
  const hue = (20 + k * 137.508) % 360;
  const f = (x: number) => {
    const a = 0.55 * Math.min(0.65, 1 - 0.65);
    const t = (x + hue / 30) % 12;
    return Math.round(255 * (0.65 - a * Math.max(-1, Math.min(t - 3, 9 - t, 1))));
  };
  return [f(0), f(8), f(4)];
}

export const css = (c: [number, number, number]) => `rgb(${c[0]},${c[1]},${c[2]})`;

/** The route's JSON as typed arrays and lookups. O(nodes + edges). */
export function toModel(g: VaultGraph): Model {
  const n = g.nodes.length;
  const count = new Map<string, number>();
  for (const node of g.nodes) count.set(node.domain ?? "", (count.get(node.domain ?? "") ?? 0) + 1);
  const domains = [...count.keys()].sort((a, b) => (a === "" ? 1 : b === "" ? -1 : count.get(b)! - count.get(a)! || a.localeCompare(b)));
  const domainIndex = new Map(domains.map((d, i) => [d, i]));
  const domainOf = new Uint16Array(n);
  const degree = new Float32Array(n);
  const sources = new Uint16Array(n);
  const sizes = new Float32Array(n);
  const index = new Map<string, number>();
  g.nodes.forEach((node, i) => {
    index.set(node.id, i);
    domainOf[i] = domainIndex.get(node.domain ?? "")!;
    degree[i] = node.degree;
    sources[i] = Math.min(65535, node.sources);
    sizes[i] = Math.min(16, 2.4 + 1.5 * Math.sqrt(node.degree));
  });
  const valid = g.edges.filter(([a, b]) => a >= 0 && b >= 0 && a < n && b < n && a !== b);
  const m = valid.length;
  const ends = new Uint32Array(m * 2);
  const weights = new Float32Array(m);
  const offsets = new Int32Array(n + 1);
  let links = 0;
  let related = 0;
  valid.forEach(([a, b, w], e) => {
    ends[e * 2] = a;
    ends[e * 2 + 1] = b;
    weights[e] = w;
    if (w >= LINK_WEIGHT) links++;
    else if (isRelatedWeight(w)) related++;
    offsets[a + 1]++;
    offsets[b + 1]++;
  });
  for (let i = 0; i < n; i++) offsets[i + 1] += offsets[i];
  const fill = offsets.slice(0, n);
  const adj = new Int32Array(m * 2);
  for (let e = 0; e < m; e++) {
    adj[fill[ends[e * 2]]++] = ends[e * 2 + 1];
    adj[fill[ends[e * 2 + 1]]++] = ends[e * 2];
  }
  const order = Array.from({ length: n }, (_, i) => i).sort((a, b) => degree[b] - degree[a] || a - b);
  const rank = new Int32Array(n);
  order.forEach((i, k) => (rank[i] = k));
  const hubs = order.filter((i) => degree[i] > 0).slice(0, HUB_LABELS);
  return {
    revision: g.revision,
    truncated: g.truncated,
    n,
    ids: g.nodes.map((x) => x.id),
    titles: g.nodes.map((x) => x.title),
    haystack: g.nodes.map((x) => `${x.title}\n${x.id}`.toLowerCase()),
    index,
    domains,
    domainSize: domains.map((d) => count.get(d)!),
    domainOf,
    degree,
    sources,
    sizes,
    ends,
    weights,
    links,
    related,
    offsets,
    adj,
    hubs,
    rank,
  };
}

/**
 * What the Map keeps between visits (one vault, so one entry): a reopened tab
 * on the same revision draws at once, where it was left, without laying out
 * again; a newer revision starts its known pages where they were.
 */
export interface Kept {
  revision: string | null;
  kind: MapKind;
  ids: string[];
  positions: Float32Array;
  settled: boolean;
  camera: CameraState;
  analysis: Analysis | null;
  /** The page picked out when the Map was left (opening it in Browse and coming back keeps it). */
  selectedId: string | null;
}
let kept: Kept | null = null;
export const keptMap = (): Kept | null => kept;
export function keepMap(next: Kept): void {
  kept = next;
}

export function warmStart(model: Model, kind: MapKind) {
  if (!kept || kept.kind !== kind) return null;
  if (kept.revision === model.revision && kept.ids.length === model.n) {
    return { positions: kept.positions, known: new Uint8Array(model.n).fill(1), settled: kept.settled };
  }
  const positions = new Float32Array(model.n * 3);
  const known = new Uint8Array(model.n);
  kept.ids.forEach((id, j) => {
    const i = model.index.get(id);
    if (i === undefined || !kept) return;
    positions.set(kept.positions.subarray(j * 3, j * 3 + 3), i * 3);
    known[i] = 1;
  });
  return { positions, known, settled: false };
}

/**
 * The card's page summaries (`GET pages/<path>?view=summary`), per revision
 * and page: a page picked again says it at once. Oldest out past the cap.
 */
export const summaries = new Map<string, string | null>();
const SUMMARY_CACHE = 500;
export const summaryKey = (revision: string | null, id: string) => `${revision ?? ""}\n${id}`;

/** The verified pages of one vault revision (the page list reads the whole vault): once per revision, kept between visits. */
export interface VerifiedPages { revision: string | null; ids: ReadonlySet<string> }
let verifiedKept: VerifiedPages | null = null;
export const keptVerified = (): VerifiedPages | null => verifiedKept;
export function keepVerified(next: VerifiedPages): VerifiedPages {
  return (verifiedKept = next);
}

export function keepSummary(key: string, text: string | null): void {
  summaries.delete(key);
  summaries.set(key, text);
  if (summaries.size > SUMMARY_CACHE) summaries.delete(summaries.keys().next().value!);
}
