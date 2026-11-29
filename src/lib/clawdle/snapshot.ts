// The canvas as a PNG, drawn on the SERVER (TASK-2881): the agent sees what
// is on the canvas with no desktop open. svg.ts writes the document, sharp
// (already a dependency, loaded lazily as webapp-icon.ts does) rasterises it.
//
// Fitted inside `max` pixels on its longer edge (never enlarged) and held
// under SNAPSHOT_MAX_BYTES: an oversized PNG is tried again as a palette PNG,
// then smaller, until it fits. Each picture on the canvas is first shrunk to
// the size it is drawn at, so a phone photo costs the snapshot what its
// rectangle on the canvas costs, not its megabytes.

import { docToSvg } from "./svg";
import { normalizeRect, rectsIntersect } from "../screenshot/geometry";
import type { CanvasContent, ImageObject } from "./model";

export const SNAPSHOT_MAX_BYTES = 700_000;
export const SNAPSHOT_DEFAULT_EDGE = 1024;
export const SNAPSHOT_MIN_EDGE = 32;
export const SNAPSHOT_MAX_EDGE = 2048;

/** sharp's native binding would not load on this box: there is nothing to draw with. */
export class SnapshotUnavailableError extends Error {
  readonly code = "renderer_unavailable";
  readonly status = 503;
  constructor() {
    super("This ClawBox cannot draw the canvas as a picture right now.");
    this.name = "SnapshotUnavailableError";
  }
}

/** `?max=` as an edge length: a whole number inside the bounds, the default when absent or unreadable. */
export function snapshotEdge(raw: string | null | undefined): number {
  const asked = raw ? Number.parseInt(raw, 10) : NaN;
  if (!Number.isFinite(asked)) return SNAPSHOT_DEFAULT_EDGE;
  return Math.min(SNAPSHOT_MAX_EDGE, Math.max(SNAPSHOT_MIN_EDGE, asked));
}

/** The output size: the page fitted inside `edge` on its longer side, never enlarged. */
export function fitSize(page: { width: number; height: number }, edge: number): { width: number; height: number; scale: number } {
  const scale = Math.min(1, edge / Math.max(page.width, page.height));
  return {
    width: Math.max(1, Math.round(page.width * scale)),
    height: Math.max(1, Math.round(page.height * scale)),
    scale,
  };
}

type Sharp = (typeof import("sharp"))["default"];

async function loadSharp(): Promise<Sharp> {
  try {
    const { default: sharp } = await import("sharp");
    return sharp;
  } catch {
    throw new SnapshotUnavailableError();
  }
}

/** An asset's bytes, or null when it cannot be read. */
export type AssetReader = (asset: string) => Promise<Buffer | null>;

/**
 * What the pictures of one snapshot may add up to as data URIs in the SVG,
 * every placement counted. Past it the rest are drawn as placeholders: one
 * picture placed many times must not cost the box a copy for each before the
 * size check can run.
 */
export const SNAPSHOT_MAX_EMBEDDED_CHARS = 32 * 1024 * 1024;
/** svg.ts writes a picture's data URI twice per placement: as `href` and as `xlink:href`. */
const URI_COPIES = 2;
/**
 * What one snapshot may spend resizing pictures: each distinct placement size
 * is a read, a decode and a resize, so they are bounded in number (a canvas
 * holds at most 64 pictures) and in the pixels drawn into them. Past either,
 * the rest are placeholders.
 */
export const SNAPSHOT_MAX_EMBEDS = 64;
export const SNAPSHOT_MAX_EMBED_PIXELS = 32 * 1024 * 1024;

/** Each picture (by object id) as a data URI at the size it is drawn; null for one that cannot be read. */
async function embedImages(
  sharp: Sharp,
  doc: CanvasContent,
  scale: number,
  readAsset: AssetReader,
): Promise<Map<string, string | null>> {
  const byObject = new Map<string, string | null>();
  const bySize = new Map<string, string | null>();
  const page = { x: 0, y: 0, width: doc.width, height: doc.height };
  let embedded = 0;
  let encodes = 0;
  let pixels = 0;
  for (const o of doc.objects) {
    if (o.type !== "image") continue;
    // Wholly off the page: not in the picture, so never read or shrunk.
    if (!rectsIntersect(normalizeRect(o.rect), page)) continue;
    const w = Math.min(SNAPSHOT_MAX_EDGE, Math.max(1, Math.ceil(Math.abs(o.rect.width) * scale)));
    const h = Math.min(SNAPSHOT_MAX_EDGE, Math.max(1, Math.ceil(Math.abs(o.rect.height) * scale)));
    const key = `${o.asset}@${w}x${h}`;
    if (!bySize.has(key)) {
      let href: string | null = null;
      const affordable = embedded < SNAPSHOT_MAX_EMBEDDED_CHARS && encodes < SNAPSHOT_MAX_EMBEDS
        && pixels + w * h <= SNAPSHOT_MAX_EMBED_PIXELS;
      if (affordable) {
        encodes += 1;
        pixels += w * h;
      }
      try {
        const bytes = affordable ? await readAsset(o.asset) : null;
        if (bytes) {
          const png = o.asset.endsWith(".png");
          const shrunk = sharp(bytes).resize(w, h, { fit: "fill" });
          const out = png ? await shrunk.png().toBuffer() : await shrunk.jpeg({ quality: 85 }).toBuffer();
          href = `data:image/${png ? "png" : "jpeg"};base64,${out.toString("base64")}`;
        }
      } catch {
        href = null;
      }
      // One that does not fit now never will (the budget only fills): not kept.
      bySize.set(key, href && embedded + href.length * URI_COPIES <= SNAPSHOT_MAX_EMBEDDED_CHARS ? href : null);
    }
    // Charged per placement, before it goes in, so the SVG never holds more than the budget.
    const href = bySize.get(key) ?? null;
    const cost = (href?.length ?? 0) * URI_COPIES;
    if (href && embedded + cost <= SNAPSHOT_MAX_EMBEDDED_CHARS) {
      embedded += cost;
      byObject.set(o.id, href);
    } else {
      byObject.set(o.id, null);
    }
  }
  return byObject;
}

/**
 * The canvas as PNG bytes, at most `edge` pixels on its longer side and at
 * most SNAPSHOT_MAX_BYTES. Throws SnapshotUnavailableError when sharp cannot load.
 */
export async function renderSnapshot(doc: CanvasContent, readAsset: AssetReader, edge = SNAPSHOT_DEFAULT_EDGE): Promise<Buffer> {
  const sharp = await loadSharp();
  let size = fitSize(doc, edge);
  // Embedded once, at the first (largest) size: a smaller retry only scales them down.
  const hrefs = await embedImages(sharp, doc, size.scale, readAsset);
  const imageHref = (o: ImageObject) => hrefs.get(o.id) ?? null;
  const draw = (palette: boolean) => {
    const svg = Buffer.from(docToSvg(doc, { width: size.width, height: size.height, imageHref }));
    // The document is our own and its pictures were shrunk above; `unlimited`
    // lifts libxml's 10 MB text-node guard a large data URI would trip.
    return sharp(svg, { density: 72, unlimited: true })
      .flatten({ background: "#ffffff" })
      .png(palette ? { compressionLevel: 9, palette: true, quality: 90 } : { compressionLevel: 9 })
      .toBuffer();
  };
  for (let attempt = 0; attempt < 6; attempt++) {
    const full = await draw(false);
    if (full.length <= SNAPSHOT_MAX_BYTES) return full;
    const reduced = await draw(true);
    if (reduced.length <= SNAPSHOT_MAX_BYTES) return reduced;
    const shrink = Math.sqrt(SNAPSHOT_MAX_BYTES / reduced.length) * 0.9;
    size = fitSize(doc, Math.max(SNAPSHOT_MIN_EDGE, Math.floor(Math.max(size.width, size.height) * shrink)));
  }
  // Six rounds did not fit (a page of noise): the smallest picture always does.
  size = fitSize(doc, SNAPSHOT_MIN_EDGE);
  return draw(true);
}
