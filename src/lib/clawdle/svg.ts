// A Clawdle canvas as one SVG document (TASK-2881): what the server's PNG
// snapshot (snapshot.ts) rasterises, so the agent can SEE the canvas with no
// desktop open. Pure: images arrive as data URIs through `imageHref`, nothing
// here reads a file.
//
// Drawn to look like the window's canvas (src/components/screenshot/render.ts
// for the vectors), with three approximations: blur and pixelate are a
// Gaussian blur of everything beneath them clipped to their area (pixelate a
// stronger one), and an emoji is text in whatever emoji font the box has.
//
// Every string that reaches the markup is escaped, and the model already
// holds colours to hex and texts free of control characters; lone surrogates
// are replaced here because they would make the document unparseable.
//
// Relative imports only: mcp/ may import this file.

import {
  CALLOUT_PADDING,
  TEXT_LINE_HEIGHT,
  boxAnchor,
  calloutBox,
  contrastColor,
  effectStrengthFor,
  highlighterWidthFor,
  textLines,
} from "../screenshot/annotations";
import { normalizeRect, rectCenter } from "../screenshot/geometry";
import { PAGE_COLOR, type CanvasContent, type ClawdleObject, type ImageObject } from "./model";

export const SVG_TEXT_FONT = "DejaVu Sans, Noto Sans, Liberation Sans, Arial, sans-serif";
export const SVG_EMOJI_FONT = "Noto Color Emoji, Apple Color Emoji, Segoe UI Emoji, sans-serif";

export interface SvgOptions {
  /** Output size in pixels; the page's own size when absent. */
  width?: number;
  height?: number;
  /** The data URI to draw an image object with; null draws a placeholder. */
  imageHref?: (object: ImageObject) => string | null;
}

/** A number as SVG wants it: finite, at most two decimals, no exponent. */
function n(value: number): string {
  if (!Number.isFinite(value)) return "0";
  const rounded = Math.round(value * 100) / 100;
  return Object.is(rounded, -0) ? "0" : String(rounded);
}

const XML_INVALID_RE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\ufffe\uffff]|[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/g;

/** Text or an attribute value, safe inside double quotes or between tags. */
export function escapeXml(value: string): string {
  return value
    .replace(XML_INVALID_RE, "\ufffd")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

const a = escapeXml;

function arrowMarkup(o: Extract<ClawdleObject, { type: "arrow" | "line" }>): string {
  const { from, to, strokeWidth } = o;
  const stroke = `stroke="${a(o.color)}" stroke-width="${n(strokeWidth)}" stroke-linecap="round" stroke-linejoin="round"`;
  const dx = to.x - from.x;
  const dy = to.y - from.y;
  const length = Math.hypot(dx, dy);
  if (o.type === "line" || length < 1) {
    return `<line x1="${n(from.x)}" y1="${n(from.y)}" x2="${n(to.x)}" y2="${n(to.y)}" ${stroke}/>`;
  }
  // The same head as the window draws (render.ts drawArrow).
  const ux = dx / length;
  const uy = dy / length;
  const head = Math.min(length, Math.max(12, strokeWidth * 4));
  const half = Math.max(6, strokeWidth * 2);
  const baseX = to.x - ux * head;
  const baseY = to.y - uy * head;
  const inset = Math.min(head / 2, strokeWidth);
  return (
    `<line x1="${n(from.x)}" y1="${n(from.y)}" x2="${n(baseX + ux * inset)}" y2="${n(baseY + uy * inset)}" ${stroke}/>`
    + `<polygon points="${n(to.x)},${n(to.y)} ${n(baseX - uy * half)},${n(baseY + ux * half)} ${n(baseX + uy * half)},${n(baseY - ux * half)}" fill="${a(o.color)}"/>`
  );
}

function strokeMarkup(o: Extract<ClawdleObject, { type: "pen" | "highlighter" }>): string {
  const points = o.points;
  const highlighter = o.type === "highlighter";
  const width = highlighter ? highlighterWidthFor(o.strokeWidth) : o.strokeWidth;
  // A marker tints what is under it instead of painting over it.
  const tint = highlighter ? ` opacity="0.4" style="mix-blend-mode:multiply"` : "";
  if (points.length === 1) {
    const p = points[0];
    return highlighter
      ? `<rect x="${n(p.x - width / 2)}" y="${n(p.y - width / 2)}" width="${n(width)}" height="${n(width)}" fill="${a(o.color)}"${tint}/>`
      : `<circle cx="${n(p.x)}" cy="${n(p.y)}" r="${n(width / 2)}" fill="${a(o.color)}"/>`;
  }
  // Curves through the midpoints, as the window draws it.
  let d = `M${n(points[0].x)} ${n(points[0].y)}`;
  for (let i = 1; i < points.length - 1; i++) {
    const mx = (points[i].x + points[i + 1].x) / 2;
    const my = (points[i].y + points[i + 1].y) / 2;
    d += `Q${n(points[i].x)} ${n(points[i].y)} ${n(mx)} ${n(my)}`;
  }
  const last = points[points.length - 1];
  d += `L${n(last.x)} ${n(last.y)}`;
  const cap = highlighter ? "butt" : "round";
  return `<path d="${d}" fill="none" stroke="${a(o.color)}" stroke-width="${n(width)}" stroke-linecap="${cap}" stroke-linejoin="round"${tint}/>`;
}

function textBlockMarkup(text: string, x: number, y: number, fontSize: number, color: string, outline: boolean): string {
  const lineHeight = fontSize * TEXT_LINE_HEIGHT;
  const halo = outline
    ? ` stroke="${contrastColor(color) === "#000000" ? "rgba(0,0,0,0.55)" : "rgba(255,255,255,0.7)"}" stroke-width="${n(Math.max(2, fontSize / 7))}" stroke-linejoin="round" paint-order="stroke"`
    : "";
  return textLines(text)
    .map((line, i) =>
      `<text x="${n(x)}" y="${n(y + lineHeight * (i + 0.5))}" font-family="${a(SVG_TEXT_FONT)}" font-size="${n(fontSize)}" font-weight="600" dominant-baseline="central" xml:space="preserve" fill="${a(color)}"${halo}>${a(line)}</text>`)
    .join("");
}

function calloutMarkup(o: Extract<ClawdleObject, { type: "callout" }>): string {
  const box = calloutBox(o);
  const anchor = boxAnchor(box, o.tip);
  const centre = rectCenter(box);
  let out = "";
  const dx = o.tip.x - centre.x;
  const dy = o.tip.y - centre.y;
  const length = Math.hypot(dx, dy);
  if (length > 0 && (anchor.x !== o.tip.x || anchor.y !== o.tip.y)) {
    const half = Math.max(6, Math.min(box.width, box.height) / 4);
    const nx = -dy / length;
    const ny = dx / length;
    out += `<polygon points="${n(o.tip.x)},${n(o.tip.y)} ${n(centre.x + nx * half)},${n(centre.y + ny * half)} ${n(centre.x - nx * half)},${n(centre.y - ny * half)}" fill="${a(o.color)}"/>`;
  }
  const radius = Math.max(0, Math.min(8, box.width / 2, box.height / 2));
  out += `<rect x="${n(box.x)}" y="${n(box.y)}" width="${n(box.width)}" height="${n(box.height)}" rx="${n(radius)}" fill="${a(o.color)}"/>`;
  out += textBlockMarkup(o.text, box.x + CALLOUT_PADDING, box.y + CALLOUT_PADDING, o.fontSize, contrastColor(o.color), false);
  return out;
}

function stepMarkup(o: Extract<ClawdleObject, { type: "step" }>): string {
  const label = String(o.number);
  const size = o.radius * (label.length > 2 ? 0.8 : label.length > 1 ? 1 : 1.2);
  const ink = contrastColor(o.color);
  return (
    `<circle cx="${n(o.at.x)}" cy="${n(o.at.y)}" r="${n(o.radius)}" fill="${a(o.color)}" stroke="${ink}" stroke-width="${n(Math.max(2, o.radius / 7))}"/>`
    + `<text x="${n(o.at.x)}" y="${n(o.at.y + size * 0.04)}" font-family="${a(SVG_TEXT_FONT)}" font-size="${n(size)}" font-weight="700" text-anchor="middle" dominant-baseline="central" fill="${ink}">${a(label)}</text>`
  );
}

function imageMarkup(o: ImageObject, href: string | null): string {
  const r = normalizeRect(o.rect);
  const box = `x="${n(r.x)}" y="${n(r.y)}" width="${n(r.width)}" height="${n(r.height)}"`;
  if (!href) {
    // The bytes are gone or unreadable: show where the picture was.
    return `<rect ${box} fill="#e5e7eb" stroke="#9ca3af" stroke-width="2" stroke-dasharray="8 6"/>`;
  }
  return `<image ${box} preserveAspectRatio="none" href="${a(href)}" xlink:href="${a(href)}"/>`;
}

type EffectObject = Extract<ClawdleObject, { type: "blur" | "pixelate" }>;

function isEffect(o: ClawdleObject): o is EffectObject {
  return o.type === "blur" || o.type === "pixelate";
}

function objectMarkup(o: Exclude<ClawdleObject, EffectObject>, opts: SvgOptions): string {
  switch (o.type) {
    case "arrow":
    case "line":
      return arrowMarkup(o);
    case "rect": {
      const r = normalizeRect(o.rect);
      return `<rect x="${n(r.x)}" y="${n(r.y)}" width="${n(r.width)}" height="${n(r.height)}" fill="none" stroke="${a(o.color)}" stroke-width="${n(o.strokeWidth)}" stroke-linejoin="round"/>`;
    }
    case "ellipse": {
      const r = normalizeRect(o.rect);
      return `<ellipse cx="${n(r.x + r.width / 2)}" cy="${n(r.y + r.height / 2)}" rx="${n(r.width / 2)}" ry="${n(r.height / 2)}" fill="none" stroke="${a(o.color)}" stroke-width="${n(o.strokeWidth)}"/>`;
    }
    case "pen":
    case "highlighter":
      return strokeMarkup(o);
    case "text":
      return textBlockMarkup(o.text, o.at.x, o.at.y, o.fontSize, o.color, true);
    case "callout":
      return calloutMarkup(o);
    case "step":
      return stepMarkup(o);
    case "emoji":
      return `<text x="${n(o.at.x)}" y="${n(o.at.y + o.size * 0.04)}" font-family="${a(SVG_EMOJI_FONT)}" font-size="${n(o.size * 0.86)}" text-anchor="middle" dominant-baseline="central">${a(o.emoji)}</text>`;
    case "image":
      return imageMarkup(o, opts.imageHref?.(o) ?? null);
  }
}

/**
 * The canvas as a standalone SVG document. `width`/`height` set the pixel
 * size it rasterises at; the viewBox is always the page.
 */
export function docToSvg(doc: CanvasContent, opts: SvgOptions = {}): string {
  const outW = Math.max(1, Math.round(opts.width ?? doc.width));
  const outH = Math.max(1, Math.round(opts.height ?? doc.height));
  const defs: string[] = [];
  // Chunks, not one string: an effect wraps everything drawn so far into a
  // group it can reuse, and growing an array keeps that linear in bytes.
  const body: string[] = [`<rect x="0" y="0" width="${n(doc.width)}" height="${n(doc.height)}" fill="${PAGE_COLOR}"/>`];
  doc.objects.forEach((o, i) => {
    if (!isEffect(o)) {
      body.push(objectMarkup(o, opts));
      return;
    }
    const r = normalizeRect(o.rect);
    const strength = effectStrengthFor(o.strokeWidth);
    const deviation = o.type === "pixelate" ? strength * 0.9 : strength / 2;
    defs.push(
      `<clipPath id="cl-c${i}"><rect x="${n(r.x)}" y="${n(r.y)}" width="${n(r.width)}" height="${n(r.height)}"/></clipPath>`,
      `<filter id="cl-f${i}" x="0" y="0" width="1" height="1"><feGaussianBlur stdDeviation="${n(deviation)}" edgeMode="duplicate"/></filter>`,
    );
    body.unshift(`<g id="cl-l${i}">`);
    body.push("</g>", `<g clip-path="url(#cl-c${i})"><use href="#cl-l${i}" xlink:href="#cl-l${i}" filter="url(#cl-f${i})"/></g>`);
  });
  return (
    `<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" width="${outW}" height="${outH}" viewBox="0 0 ${n(doc.width)} ${n(doc.height)}" preserveAspectRatio="none">`
    + (defs.length ? `<defs>${defs.join("")}</defs>` : "")
    + body.join("")
    + "</svg>"
  );
}
