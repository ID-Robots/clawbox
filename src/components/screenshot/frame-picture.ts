// The host half of the frame-capture bridge (TASK-3124): the picture of one
// frame the desktop's renderer cannot look inside — a sandboxed web app, a
// proxied /apps/<id>/ server app, the PDF viewer. The contract is in
// src/lib/screenshot/frame-capture.ts and the frame's half in
// src/lib/screenshot/frame-capture-guest.ts.
//
// In order, the first that gives a picture wins:
//   1. the frame draws itself (the guest answers within FRAME_BRIDGE_TIMEOUT_MS)
//      and says the picture is complete;
//   2. the box draws the frame's page with its own Chrome (FRAME_PICTURE_URL);
//   3. the frame's own picture, incomplete as it said it was;
//   4. nothing — dom-capture.ts draws the "Not captured" tile and names it.
// Only a frame at a path the desktop itself frames is asked anything at all:
// a third party's frame (a YouTube card) goes straight to the tile.

import {
  FRAME_BRIDGE_TIMEOUT_MS,
  FRAME_CAPTURE_REQUEST,
  FRAME_CAPTURE_RESULT,
  FRAME_PICTURE_URL,
  FRAME_PICTURES_BUDGET_MS,
  MAX_FRAME_PICTURE_BYTES,
  MAX_FRAME_PIXELS,
  desktopFramePath,
  pngSize,
} from "@/lib/screenshot/frame-capture";
import { monotonicNow } from "@/lib/monotonic-clock";
import { MAX_IMAGE_SIDE, type Size } from "@/lib/screenshot/geometry";

/** The route answers within its own ~10 s; past this the tile is drawn. */
const FRAME_PICTURE_FETCH_TIMEOUT_MS = 15_000;

interface GuestPicture {
  png: Blob;
  complete: boolean;
}

function requestId(): string {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

function blobToDataUrl(blob: Blob): Promise<string | null> {
  return new Promise((resolve) => {
    const reader = new FileReader();
    reader.onload = () => resolve(typeof reader.result === "string" ? reader.result : null);
    reader.onerror = () => resolve(null);
    reader.readAsDataURL(blob);
  });
}

/**
 * The PNG as a data URL, or null when it is not one, or is larger than a
 * picture of one frame can be. The size is read from the header: nothing is
 * decoded on the way, so a frame cannot make the desktop unpack a bomb.
 */
async function pictureDataUrl(png: Blob): Promise<string | null> {
  if (png.size === 0 || png.size > MAX_FRAME_PICTURE_BYTES) return null;
  const size = pngSize(new Uint8Array(await png.slice(0, 24).arrayBuffer()));
  if (!size || size.width < 1 || size.height < 1 || size.width > MAX_IMAGE_SIDE || size.height > MAX_IMAGE_SIDE) return null;
  // Both makers keep the capture's pixel budget (rounding aside): more is not a picture of one frame.
  if (size.width * size.height > MAX_FRAME_PIXELS * 1.1) return null;
  return blobToDataUrl(png.type === "image/png" ? png : new Blob([png], { type: "image/png" }));
}

/**
 * Ask the frame to draw itself. The answer is taken ONLY from that frame's
 * own window (`event.source`, the one identity a sandboxed frame cannot
 * forge) and only with the id this request carried; anything else on the
 * channel is ignored, and silence past the timeout is null.
 */
export function askFrame(frame: HTMLIFrameElement, size: Size, scale: number, timeoutMs = FRAME_BRIDGE_TIMEOUT_MS): Promise<GuestPicture | null> {
  const target = frame.contentWindow;
  if (!target) return Promise.resolve(null);
  const id = requestId();
  return new Promise((resolve) => {
    let settled = false;
    const done = (answer: GuestPicture | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      window.removeEventListener("message", onMessage);
      resolve(answer);
    };
    const onMessage = (event: MessageEvent) => {
      if (!event.source || event.source !== target) return;
      const result = (event.data as Record<string, unknown> | null)?.[FRAME_CAPTURE_RESULT] as
        | { id?: unknown; ok?: unknown; png?: unknown; complete?: unknown }
        | undefined;
      if (!result || typeof result !== "object" || result.id !== id) return;
      done(result.ok === true && result.png instanceof Blob ? { png: result.png, complete: result.complete === true } : null);
    };
    const timer = setTimeout(() => done(null), timeoutMs);
    window.addEventListener("message", onMessage);
    try {
      // "*": the frame's origin is opaque and cannot be named. The request
      // carries nothing but its id and the size; the answer is scoped above.
      target.postMessage({ [FRAME_CAPTURE_REQUEST]: { id, width: size.width, height: size.height, dpr: scale } }, "*");
    } catch {
      done(null);
    }
  });
}

let renderQueue: Promise<unknown> = Promise.resolve();

/**
 * The frame's page drawn by the box's own Chrome (owner-only route), or null.
 * One request at a time: the box draws one picture at a time, and a request
 * sent beside others would spend its own timeout waiting in the box's queue.
 * Never past `deadline` (the capture's, on `monotonicNow`'s clock: a step of
 * the wall clock neither spends the budget nor stretches it): a turn that
 * comes after it asks nothing, and a request still out at it is given up.
 */
export function renderOnBox(path: string, size: Size, scale: number, deadline = monotonicNow() + FRAME_PICTURES_BUDGET_MS): Promise<Blob | null> {
  const run = renderQueue.then(() => {
    const left = Math.ceil(deadline - monotonicNow());
    return left > 0 ? renderOnBoxNow(path, size, scale, Math.min(FRAME_PICTURE_FETCH_TIMEOUT_MS, left)) : null;
  });
  renderQueue = run;
  return run;
}

async function renderOnBoxNow(path: string, size: Size, scale: number, timeoutMs: number): Promise<Blob | null> {
  try {
    const res = await fetch(FRAME_PICTURE_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ src: path, width: Math.round(size.width), height: Math.round(size.height), dpr: scale }),
      cache: "no-store",
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok || res.headers.get("content-type") !== "image/png") return null;
    return await res.blob();
  } catch {
    return null;
  }
}

/**
 * A picture of `frame` as a data URL, by the order above, or null for the tile.
 * `plugin`: the frame is the PDF viewer (or another plugin document), which
 * runs no script of ours and is not asked. `deadline`: the capture's, shared
 * by all its frames (FRAME_PICTURES_BUDGET_MS from its start).
 */
export async function framePicture(
  frame: HTMLIFrameElement,
  size: Size,
  scale: number,
  plugin = false,
  deadline = monotonicNow() + FRAME_PICTURES_BUDGET_MS,
): Promise<string | null> {
  const path = desktopFramePath(frame.src, window.location.origin);
  if (!path) return null;
  let partial: string | null = null;
  if (!plugin) {
    const answer = await askFrame(frame, size, scale);
    const picture = answer ? await pictureDataUrl(answer.png) : null;
    if (picture && answer?.complete) return picture;
    partial = picture;
  }
  const rendered = await renderOnBox(path, size, scale, deadline);
  const picture = rendered ? await pictureDataUrl(rendered) : null;
  return picture ?? partial;
}
