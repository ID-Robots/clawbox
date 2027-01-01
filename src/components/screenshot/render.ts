// Canvas rendering for the Screenshot editor: draws annotations over a base
// bitmap. The same code paints the editor and the export, so what is saved is
// what was on screen. Browser-only (needs a 2D canvas); the model it draws is
// in annotations.ts.

import {
  type Annotation,
  type CalloutAnnotation,
  type EffectAnnotation,
  type TextMeasurer,
  CALLOUT_PADDING,
  TEXT_LINE_HEIGHT,
  annotationBounds,
  boxAnchor,
  calloutBox,
  contrastColor,
  effectStrengthFor,
  highlighterWidthFor,
  textLines,
} from "@/lib/screenshot/annotations";
import { type Rect, type Size, clampRect, expandRect, normalizeRect, rectCenter, rectsIntersect } from "@/lib/screenshot/geometry";

export type Bitmap = HTMLCanvasElement;

export const TEXT_FONT_FAMILY = 'system-ui, -apple-system, "Segoe UI", Roboto, "Noto Sans", sans-serif';
export const EMOJI_FONT_FAMILY = '"Apple Color Emoji", "Segoe UI Emoji", "Noto Color Emoji", sans-serif';

export function textFont(fontSize: number): string {
  return `600 ${fontSize}px ${TEXT_FONT_FAMILY}`;
}

export function createBitmap(width: number, height: number): Bitmap {
  const canvas = document.createElement("canvas");
  canvas.width = Math.max(1, Math.round(width));
  canvas.height = Math.max(1, Math.round(height));
  return canvas;
}

function context(canvas: HTMLCanvasElement): CanvasRenderingContext2D {
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("2D canvas is not available");
  return ctx;
}

/** Text width as the canvas will really draw it, so hit boxes match the glyphs. */
export function canvasMeasurer(ctx: CanvasRenderingContext2D): TextMeasurer {
  return (text, fontSize) => {
    ctx.save();
    ctx.font = textFont(fontSize);
    const width = ctx.measureText(text).width;
    ctx.restore();
    return width;
  };
}

let sharedMeasureCtx: CanvasRenderingContext2D | null = null;

/** A measurer that needs no canvas of the caller's own — for hit testing outside a paint. */
export function sharedMeasurer(): TextMeasurer {
  if (!sharedMeasureCtx) sharedMeasureCtx = context(createBitmap(1, 1));
  return canvasMeasurer(sharedMeasureCtx);
}

function drawArrow(ctx: CanvasRenderingContext2D, a: Extract<Annotation, { type: "arrow" | "line" }>) {
  const { from, to, strokeWidth } = a;
  const dx = to.x - from.x;
  const dy = to.y - from.y;
  const length = Math.hypot(dx, dy);
  ctx.strokeStyle = a.color;
  ctx.fillStyle = a.color;
  ctx.lineWidth = strokeWidth;
  ctx.lineCap = "round";
  ctx.lineJoin = "round";
  if (a.type === "line" || length < 1) {
    ctx.beginPath();
    ctx.moveTo(from.x, from.y);
    ctx.lineTo(to.x, to.y);
    ctx.stroke();
    return;
  }
  const ux = dx / length;
  const uy = dy / length;
  const head = Math.min(length, Math.max(12, strokeWidth * 4));
  const half = Math.max(6, strokeWidth * 2);
  // The shaft stops inside the head so its round cap does not blunt the point.
  const baseX = to.x - ux * head;
  const baseY = to.y - uy * head;
  ctx.beginPath();
  ctx.moveTo(from.x, from.y);
  ctx.lineTo(baseX + ux * Math.min(head / 2, strokeWidth), baseY + uy * Math.min(head / 2, strokeWidth));
  ctx.stroke();
  ctx.beginPath();
  ctx.moveTo(to.x, to.y);
  ctx.lineTo(baseX - uy * half, baseY + ux * half);
  ctx.lineTo(baseX + uy * half, baseY - ux * half);
  ctx.closePath();
  ctx.fill();
}

function drawStroke(ctx: CanvasRenderingContext2D, a: Extract<Annotation, { type: "pen" | "highlighter" }>) {
  const points = a.points;
  if (points.length === 0) return;
  const highlighter = a.type === "highlighter";
  const width = highlighter ? highlighterWidthFor(a.strokeWidth) : a.strokeWidth;
  if (highlighter) {
    ctx.globalAlpha = 0.4;
    // A marker tints what is under it instead of painting it over.
    ctx.globalCompositeOperation = "multiply";
  }
  ctx.strokeStyle = a.color;
  ctx.fillStyle = a.color;
  ctx.lineWidth = width;
  ctx.lineCap = highlighter ? "butt" : "round";
  ctx.lineJoin = "round";
  if (points.length === 1) {
    ctx.beginPath();
    if (highlighter) ctx.rect(points[0].x - width / 2, points[0].y - width / 2, width, width);
    else ctx.arc(points[0].x, points[0].y, width / 2, 0, Math.PI * 2);
    ctx.fill();
    return;
  }
  ctx.beginPath();
  ctx.moveTo(points[0].x, points[0].y);
  // Curves through the midpoints: the stroke bends instead of cornering at every sample.
  for (let i = 1; i < points.length - 1; i++) {
    const midX = (points[i].x + points[i + 1].x) / 2;
    const midY = (points[i].y + points[i + 1].y) / 2;
    ctx.quadraticCurveTo(points[i].x, points[i].y, midX, midY);
  }
  const last = points[points.length - 1];
  ctx.lineTo(last.x, last.y);
  ctx.stroke();
}

function drawTextBlock(
  ctx: CanvasRenderingContext2D,
  text: string,
  x: number,
  y: number,
  fontSize: number,
  color: string,
  outline: boolean,
) {
  ctx.font = textFont(fontSize);
  ctx.textBaseline = "middle";
  ctx.textAlign = "left";
  const lineHeight = fontSize * TEXT_LINE_HEIGHT;
  const lines = textLines(text);
  for (let i = 0; i < lines.length; i++) {
    const lineY = y + lineHeight * (i + 0.5);
    if (outline) {
      // A thin halo keeps the words readable on a background of their own colour.
      ctx.lineJoin = "round";
      ctx.lineWidth = Math.max(2, fontSize / 7);
      ctx.strokeStyle = contrastColor(color) === "#000000" ? "rgba(0,0,0,0.55)" : "rgba(255,255,255,0.7)";
      ctx.strokeText(lines[i], x, lineY);
    }
    ctx.fillStyle = color;
    ctx.fillText(lines[i], x, lineY);
  }
}

function roundedRectPath(ctx: CanvasRenderingContext2D, r: Rect, radius: number) {
  const rad = Math.max(0, Math.min(radius, r.width / 2, r.height / 2));
  ctx.beginPath();
  ctx.moveTo(r.x + rad, r.y);
  ctx.arcTo(r.x + r.width, r.y, r.x + r.width, r.y + r.height, rad);
  ctx.arcTo(r.x + r.width, r.y + r.height, r.x, r.y + r.height, rad);
  ctx.arcTo(r.x, r.y + r.height, r.x, r.y, rad);
  ctx.arcTo(r.x, r.y, r.x + r.width, r.y, rad);
  ctx.closePath();
}

function drawCallout(ctx: CanvasRenderingContext2D, a: CalloutAnnotation, measure: TextMeasurer) {
  const box = calloutBox(a, measure);
  const anchor = boxAnchor(box, a.tip);
  const centre = rectCenter(box);
  ctx.fillStyle = a.color;
  // The tail: a wedge from the bubble towards what it points at.
  const dx = a.tip.x - centre.x;
  const dy = a.tip.y - centre.y;
  const length = Math.hypot(dx, dy);
  if (length > 0 && (anchor.x !== a.tip.x || anchor.y !== a.tip.y)) {
    const half = Math.max(6, Math.min(box.width, box.height) / 4);
    const nx = -dy / length;
    const ny = dx / length;
    ctx.beginPath();
    ctx.moveTo(a.tip.x, a.tip.y);
    ctx.lineTo(centre.x + nx * half, centre.y + ny * half);
    ctx.lineTo(centre.x - nx * half, centre.y - ny * half);
    ctx.closePath();
    ctx.fill();
  }
  roundedRectPath(ctx, box, 8);
  ctx.fill();
  drawTextBlock(ctx, a.text, box.x + CALLOUT_PADDING, box.y + CALLOUT_PADDING, a.fontSize, contrastColor(a.color), false);
}

/** The whole pixels of the page an effect covers. */
function effectArea(a: EffectAnnotation, page: Size): Rect {
  const area = normalizeRect(a.rect);
  return clampRect(
    {
      x: Math.floor(area.x),
      y: Math.floor(area.y),
      width: Math.ceil(area.width),
      height: Math.ceil(area.height),
    },
    page,
  );
}

/** What an effect shows in its area `r`, out of that part of what lies beneath it: `r` of `base`, or a copy of it (`of`). */
function effectPicture(a: EffectAnnotation, base: Bitmap, r: Rect, of: Rect = r): Bitmap {
  const strength = effectStrengthFor(a.strokeWidth);
  const cols = Math.max(1, Math.ceil(r.width / strength));
  const rows = Math.max(1, Math.ceil(r.height / strength));
  let current = shrink(base, of, cols, rows);
  if (a.type === "pixelate") return current;
  // Grown back in doublings: each pass smooths the last, which reads as a blur
  // rather than as the soft squares one big stretch would leave.
  while (current.width < of.width || current.height < of.height) {
    const w = Math.min(of.width, current.width * 2);
    const h = Math.min(of.height, current.height * 2);
    const next = createBitmap(w, h);
    const nctx = context(next);
    nctx.imageSmoothingEnabled = true;
    nctx.imageSmoothingQuality = "high";
    nctx.drawImage(current, 0, 0, current.width, current.height, 0, 0, w, h);
    current = next;
  }
  return current;
}

function putEffect(ctx: CanvasRenderingContext2D, a: EffectAnnotation, picture: Bitmap, r: Rect) {
  ctx.imageSmoothingEnabled = a.type !== "pixelate";
  ctx.drawImage(picture, 0, 0, picture.width, picture.height, r.x, r.y, r.width, r.height);
  ctx.imageSmoothingEnabled = true;
}

/** Destructive by construction: the detail is thrown away when the area is shrunk, not merely covered. */
function drawEffect(ctx: CanvasRenderingContext2D, a: EffectAnnotation, base: Bitmap) {
  const r = effectArea(a, base);
  if (r.width >= 1 && r.height >= 1) putEffect(ctx, a, effectPicture(a, base, r), r);
}

/** `area` of `base` averaged down to cols × rows, by halving so every source pixel counts. */
function shrink(base: Bitmap, area: Rect, cols: number, rows: number): Bitmap {
  let current = createBitmap(area.width, area.height);
  context(current).drawImage(base, area.x, area.y, area.width, area.height, 0, 0, area.width, area.height);
  while (current.width > cols || current.height > rows) {
    const w = Math.max(cols, Math.ceil(current.width / 2));
    const h = Math.max(rows, Math.ceil(current.height / 2));
    const next = createBitmap(w, h);
    const nctx = context(next);
    nctx.imageSmoothingEnabled = true;
    nctx.imageSmoothingQuality = "high";
    nctx.drawImage(current, 0, 0, current.width, current.height, 0, 0, w, h);
    current = next;
  }
  return current;
}

export function drawAnnotation(
  ctx: CanvasRenderingContext2D,
  a: Annotation,
  base: Bitmap,
  measure: TextMeasurer = canvasMeasurer(ctx),
): void {
  ctx.save();
  switch (a.type) {
    case "arrow":
    case "line":
      drawArrow(ctx, a);
      break;
    case "rect": {
      const r = normalizeRect(a.rect);
      ctx.strokeStyle = a.color;
      ctx.lineWidth = a.strokeWidth;
      ctx.lineJoin = "round";
      ctx.strokeRect(r.x, r.y, r.width, r.height);
      break;
    }
    case "ellipse": {
      const r = normalizeRect(a.rect);
      ctx.strokeStyle = a.color;
      ctx.lineWidth = a.strokeWidth;
      ctx.beginPath();
      ctx.ellipse(r.x + r.width / 2, r.y + r.height / 2, r.width / 2, r.height / 2, 0, 0, Math.PI * 2);
      ctx.stroke();
      break;
    }
    case "pen":
    case "highlighter":
      drawStroke(ctx, a);
      break;
    case "text":
      drawTextBlock(ctx, a.text, a.at.x, a.at.y, a.fontSize, a.color, true);
      break;
    case "callout":
      drawCallout(ctx, a, measure);
      break;
    case "step": {
      ctx.beginPath();
      ctx.arc(a.at.x, a.at.y, a.radius, 0, Math.PI * 2);
      ctx.fillStyle = a.color;
      ctx.fill();
      ctx.lineWidth = Math.max(2, a.radius / 7);
      ctx.strokeStyle = contrastColor(a.color);
      ctx.stroke();
      ctx.fillStyle = contrastColor(a.color);
      const label = String(a.number);
      const size = a.radius * (label.length > 2 ? 0.8 : label.length > 1 ? 1 : 1.2);
      ctx.font = `700 ${size}px ${TEXT_FONT_FAMILY}`;
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      ctx.fillText(label, a.at.x, a.at.y + size * 0.04);
      break;
    }
    case "emoji":
      ctx.font = `${a.size * 0.86}px ${EMOJI_FONT_FAMILY}`;
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      ctx.fillStyle = "#000000";
      ctx.fillText(a.emoji, a.at.x, a.at.y + a.size * 0.04);
      break;
    case "blur":
    case "pixelate":
      drawEffect(ctx, a, base);
      break;
  }
  ctx.restore();
}

/** What a Clawdle page holds (src/lib/clawdle/model.ts): annotations and pictures, bottom to top. */
export interface PageImageObject {
  id: string;
  type: "image";
  asset: string;
  rect: Rect;
}

export interface PageContent {
  width: number;
  height: number;
  objects: readonly (Annotation | PageImageObject)[];
}

/** The part of a page on screen: `scale` bitmap pixels a page pixel, the page's corner at `x`,`y` of a bitmap `width` × `height`. */
export interface PageView extends Rect {
  scale: number;
}

const inkBoxes = new WeakMap<object, Rect>();

/** Where an object can leave ink, with room for halos, tails and glyphs that reach past their box. An object never changes, so once is enough. */
function inkBox(o: PageContent["objects"][number], measure: TextMeasurer): Rect {
  const known = inkBoxes.get(o);
  if (known) return known;
  const box = o.type === "image" ? normalizeRect(o.rect) : annotationBounds(o, measure);
  const ink = expandRect(box, 8 + Math.max(box.width, box.height) / 10);
  inkBoxes.set(o, ink);
  return ink;
}

/** The most pixels painted of what lies beneath one effect; a larger area is painted smaller, which its blur hides. */
const MAX_BENEATH_PIXELS = 1_000_000;
const effectPictures = new WeakMap<EffectAnnotation, { page: PageContent; imageFor: unknown; picture: Bitmap }>();

/**
 * The effect `page.objects[index]` for a view, which holds only what is on
 * screen and not at the page's own size: what lies beneath is painted for it,
 * as the page would be. Kept until that changes, so moving the view costs nothing.
 */
function viewEffectPicture(a: EffectAnnotation, r: Rect, page: PageContent, index: number, imageFor: (asset: string) => CanvasImageSource | null): Bitmap {
  const beneath: PageContent = { width: page.width, height: page.height, objects: page.objects.slice(0, index) };
  const known = effectPictures.get(a);
  if (
    known && known.imageFor === imageFor && known.page.width === page.width && known.page.height === page.height &&
    known.page.objects.length === index && known.page.objects.every((o, i) => o === beneath.objects[i])
  ) return known.picture;
  const scale = Math.min(1, Math.sqrt(MAX_BENEATH_PIXELS / (r.width * r.height)));
  const base = createBitmap(r.width * scale, r.height * scale);
  renderPage(base, beneath, imageFor, undefined, { scale, x: -r.x * scale, y: -r.y * scale, width: base.width, height: base.height });
  const picture = effectPicture(a, base, r, { x: 0, y: 0, width: base.width, height: base.height });
  effectPictures.set(a, { page: beneath, imageFor, picture });
  return picture;
}

/**
 * Paints a Clawdle canvas: a white page, then every object in its order — a
 * picture stretched into its rect (a light placeholder while its bytes are not
 * loaded yet), a blur or pixelate over whatever lies beneath it so far.
 * `alphaOf` fades an object (the window's draw-in of the agent's work).
 * With `view` the bitmap is that part of the page, zoomed, and nothing round
 * the page; the context is left in page pixels for what the caller adds.
 */
export function renderPage(
  target: HTMLCanvasElement,
  page: PageContent,
  imageFor: (asset: string) => CanvasImageSource | null,
  alphaOf?: (id: string) => number,
  view?: PageView,
): void {
  const size: Size = view ?? page;
  if (target.width !== size.width) target.width = size.width;
  if (target.height !== size.height) target.height = size.height;
  const ctx = target.getContext("2d");
  if (!ctx) return;
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.globalAlpha = 1;
  ctx.globalCompositeOperation = "source-over";
  if (view) {
    ctx.clearRect(0, 0, view.width, view.height);
    ctx.setTransform(view.scale, 0, 0, view.scale, view.x, view.y);
    ctx.save();
    ctx.beginPath();
    ctx.rect(0, 0, page.width, page.height);
    ctx.clip();
    // A large picture shrunk to the window would be jagged otherwise.
    ctx.imageSmoothingQuality = "medium";
  }
  ctx.fillStyle = "#ffffff";
  ctx.fillRect(0, 0, page.width, page.height);
  const measure = canvasMeasurer(ctx);
  const seen = view && { x: -view.x / view.scale, y: -view.y / view.scale, width: view.width / view.scale, height: view.height / view.scale };
  for (const [index, o] of page.objects.entries()) {
    const alpha = alphaOf ? Math.max(0, Math.min(1, alphaOf(o.id))) : 1;
    if (alpha <= 0) continue;
    if (seen && !rectsIntersect(inkBox(o, measure), seen)) continue;
    if (o.type !== "image") {
      ctx.save();
      ctx.globalAlpha = alpha;
      if (view && (o.type === "blur" || o.type === "pixelate")) {
        const r = effectArea(o, page);
        if (r.width >= 1 && r.height >= 1) putEffect(ctx, o, viewEffectPicture(o, r, page, index, imageFor), r);
      } else drawAnnotation(ctx, o, target, measure);
      ctx.restore();
      continue;
    }
    const r = normalizeRect(o.rect);
    const image = imageFor(o.asset);
    ctx.save();
    ctx.globalAlpha = alpha;
    if (image) {
      ctx.drawImage(image, r.x, r.y, r.width, r.height);
    } else {
      ctx.fillStyle = "#f1f5f9";
      ctx.fillRect(r.x, r.y, r.width, r.height);
      ctx.strokeStyle = "#cbd5e1";
      ctx.lineWidth = 2;
      ctx.strokeRect(r.x, r.y, r.width, r.height);
    }
    ctx.restore();
  }
  if (view) ctx.restore();
}

export function cropBitmap(source: CanvasImageSource & Size, rect: Rect): Bitmap {
  const area = clampRect(
    { x: Math.round(rect.x), y: Math.round(rect.y), width: Math.round(rect.width), height: Math.round(rect.height) },
    source,
  );
  const out = createBitmap(Math.max(1, area.width), Math.max(1, area.height));
  context(out).drawImage(source, area.x, area.y, out.width, out.height, 0, 0, out.width, out.height);
  return out;
}

export function resizeBitmap(source: Bitmap, size: Size): Bitmap {
  const out = createBitmap(size.width, size.height);
  const ctx = context(out);
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = "high";
  ctx.drawImage(source, 0, 0, source.width, source.height, 0, 0, out.width, out.height);
  return out;
}

export type ImageFormat = "png" | "jpg";

export function mimeFor(format: ImageFormat): "image/png" | "image/jpeg" {
  return format === "jpg" ? "image/jpeg" : "image/png";
}

/** The canvas encoded as a file. JPEG has no transparency, so it is laid on white first. */
export function bitmapToBlob(bitmap: Bitmap, format: ImageFormat, quality = 0.92): Promise<Blob> {
  let source = bitmap;
  if (format === "jpg") {
    source = createBitmap(bitmap.width, bitmap.height);
    const ctx = context(source);
    ctx.fillStyle = "#ffffff";
    ctx.fillRect(0, 0, source.width, source.height);
    ctx.drawImage(bitmap, 0, 0);
  }
  return new Promise((resolve, reject) => {
    source.toBlob(
      (blob) => (blob ? resolve(blob) : reject(new Error("The image could not be encoded"))),
      mimeFor(format),
      format === "jpg" ? quality : undefined,
    );
  });
}

/** Decodes an image file into a bitmap the editor can draw on. */
export async function blobToBitmap(blob: Blob): Promise<Bitmap> {
  const url = URL.createObjectURL(blob);
  try {
    const img = new Image();
    img.decoding = "async";
    await new Promise<void>((resolve, reject) => {
      img.onload = () => resolve();
      img.onerror = () => reject(new Error("The image could not be decoded"));
      img.src = url;
    });
    const out = createBitmap(img.naturalWidth || 1, img.naturalHeight || 1);
    context(out).drawImage(img, 0, 0);
    return out;
  } finally {
    URL.revokeObjectURL(url);
  }
}
