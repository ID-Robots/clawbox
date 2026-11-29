"use client";

// A picture into Clawdle (TASK-2881): Screenshot's Edit and the Files app's
// Annotate hand a picture over here, and it becomes a canvas of its own the
// size of the picture, with the picture on it as an image object — then the
// Clawdle window opens on that canvas. The image tool places a picture on an
// open canvas through the same upload.
//
// The routes take PNG, JPEG or WebP up to UPLOAD_LIMIT (src/lib/clawdle/
// store.ts MAX_ASSET_BYTES); anything else — a GIF, a BMP, a picture over the
// side limit — is decoded and sent as a PNG (a JPEG when the PNG is too big).

import { bitmapToBlob, blobToBitmap, resizeBitmap, type Bitmap } from "@/components/screenshot/render";
import { CLAWDLE_APP_ID, type ClawdleOp } from "@/lib/clawdle/model";
import { CLAWDLE_API } from "@/lib/clawdle/use-clawdle-canvas";
import { MAX_IMAGE_SIDE, resizeDimensions } from "@/lib/screenshot/geometry";
import { dispatchOpenApp } from "@/lib/ui-events";

/** One picture's bytes, as the assets route takes them (store.ts MAX_ASSET_BYTES). */
export const UPLOAD_LIMIT = 10 * 1024 * 1024;
const SENT_AS_IS = new Set(["image/png", "image/jpeg", "image/webp"]);

export interface PreparedImage {
  blob: Blob;
  width: number;
  height: number;
}

async function encode(bitmap: Bitmap): Promise<Blob> {
  const png = await bitmapToBlob(bitmap, "png");
  if (png.size <= UPLOAD_LIMIT) return png;
  const jpg = await bitmapToBlob(bitmap, "jpg", 0.9);
  if (jpg.size <= UPLOAD_LIMIT) return jpg;
  throw new Error("too_large");
}

/** A bitmap (a capture) as an upload, scaled to the side limit when it is over it. */
export async function prepareBitmap(bitmap: Bitmap): Promise<PreparedImage> {
  let source = bitmap;
  if (source.width > MAX_IMAGE_SIDE || source.height > MAX_IMAGE_SIDE) {
    source = resizeBitmap(source, resizeDimensions(source, { width: source.width }, true));
  }
  return { blob: await encode(source), width: source.width, height: source.height };
}

/** A picture file as an upload: sent as it is when the routes take it, re-encoded when not. */
export async function prepareBlob(blob: Blob): Promise<PreparedImage> {
  const bitmap = await blobToBitmap(blob);
  const fits = bitmap.width <= MAX_IMAGE_SIDE && bitmap.height <= MAX_IMAGE_SIDE;
  if (fits && SENT_AS_IS.has(blob.type) && blob.size <= UPLOAD_LIMIT) {
    return { blob, width: bitmap.width, height: bitmap.height };
  }
  return prepareBitmap(bitmap);
}

async function answer<T>(res: Response): Promise<T> {
  const body = (await res.json().catch(() => null)) as T | null;
  if (!res.ok || !body) throw new Error(`HTTP ${res.status}`);
  return body;
}

/** Stores the picture beside the canvas; answers its asset id. */
export async function uploadAsset(canvasId: string, image: PreparedImage): Promise<string> {
  const res = await fetch(`${CLAWDLE_API}/${encodeURIComponent(canvasId)}/assets`, {
    method: "POST",
    headers: { "content-type": image.blob.type || "application/octet-stream" },
    body: image.blob,
  });
  const body = await answer<{ asset?: unknown }>(res);
  if (typeof body.asset !== "string") throw new Error("no asset");
  return body.asset;
}

/** The add that puts an uploaded picture on the page at `rect`. */
export function imageOp(asset: string, rect: { x: number; y: number; width: number; height: number }): ClawdleOp {
  return { op: "add", object: { type: "image", asset, rect } };
}

/**
 * A new canvas the size of the picture, the picture on it, and the Clawdle
 * window opened there. Answers the canvas id.
 */
export async function openImageInClawdle(image: PreparedImage, title?: string): Promise<string> {
  const created = await answer<{ doc?: { id?: unknown } }>(
    await fetch(CLAWDLE_API, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ width: image.width, height: image.height, ...(title ? { title: title.slice(0, 120) } : {}) }),
    }),
  );
  const canvasId = typeof created.doc?.id === "string" ? created.doc.id : null;
  if (!canvasId) throw new Error("no canvas");
  let asset: string;
  try {
    asset = await uploadAsset(canvasId, image);
  } catch (err) {
    // Nothing is on the new canvas yet, so it goes again: a retry makes one canvas, not a blank one
    // more. (A failed add below is left alone: it may have landed, its answer lost.)
    void fetch(`${CLAWDLE_API}/${encodeURIComponent(canvasId)}`, { method: "DELETE" }).catch(() => {});
    throw err;
  }
  await answer(
    await fetch(`${CLAWDLE_API}/${encodeURIComponent(canvasId)}/ops`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ ops: [imageOp(asset, { x: 0, y: 0, width: image.width, height: image.height })] }),
    }),
  );
  dispatchOpenApp(CLAWDLE_APP_ID, { meta: { canvasId } });
  return canvasId;
}
