// The contract between the Screenshot app and the frames it cannot read
// (TASK-3124). A sandboxed web app, a proxied /apps/<id>/ server app and the
// PDF viewer are opaque to the desktop's own renderer (dom-capture.ts), and
// the sandbox that makes them so is never loosened for a picture. Instead:
//
//   1. the frame draws ITSELF — the guest script (frame-capture-guest.ts) the
//      box puts into every web app and every proxied page answers
//      `{ clawboxCapture: { id, width, height, dpr } }` with
//      `{ clawboxCaptureResult: { id, ok, png, complete } }`;
//   2. a frame that does not answer is rendered by the box's own Chrome over
//      DevTools (POST FRAME_PICTURE_URL) — only at a path the desktop itself
//      frames (`desktopFramePath`), never an arbitrary URL;
//   3. what neither could draw stays the "Not captured" tile.
//
// Pure and dependency-free: the desktop, the route and the tests all import it.

/** The host → frame message key. */
export const FRAME_CAPTURE_REQUEST = "clawboxCapture";
/** The frame → host message key. */
export const FRAME_CAPTURE_RESULT = "clawboxCaptureResult";
/**
 * The same bridge's second question (TASK-4062, asked by unsaved-work.ts before
 * the assistant closes a window): `{ clawboxHoldsWords: { id } }` is answered
 * with `{ clawboxHoldsWordsResult: { id, held } }`, whether a field typed in
 * still holds words. A yes or a no, never the words.
 */
export const FRAME_WORDS_REQUEST = "clawboxHoldsWords";
export const FRAME_WORDS_RESULT = "clawboxHoldsWordsResult";
/** How long the desktop waits for a frame to draw itself before asking the box. */
export const FRAME_BRIDGE_TIMEOUT_MS = 3_000;
/**
 * One capture's whole budget for its frames' pictures, the box's renders —
 * one at a time — included: a frame still waiting for the box past it keeps
 * its own incomplete picture, or the tile. The capture itself gives up at 30 s.
 */
export const FRAME_PICTURES_BUDGET_MS = 20_000;
/** The owner-only fallback route: the frame's page drawn by the box's Chrome. */
export const FRAME_PICTURE_URL = "/setup-api/screenshots/frame";
/** A frame's picture larger than this is not a picture of one frame. */
export const MAX_FRAME_PICTURE_BYTES = 32 * 1024 * 1024;
/** The largest frame, in CSS pixels per side, the route draws. */
export const MAX_FRAME_SIDE = 4096;
/** The fallback's pixel budget, the same one the desktop's own capture keeps. */
export const MAX_FRAME_PIXELS = 8_000_000;

const APP_ID = "[A-Za-z0-9_-]{1,64}";
const PROXIED_APP_RE = new RegExp(`^/apps/${APP_ID}(?:/|$)`);
const STANDALONE_APP_RE = new RegExp(`^/app/${APP_ID}$`);
const APP_ID_RE = new RegExp(`^${APP_ID}$`);
/** A PDF only: the viewer is the one file the desktop frames, and any other file opened top-level would be a page on the box's own origin. */
const OWN_FILE_RE = /^\/setup-api\/files\/[^/].*\.pdf$/i;

/**
 * The path and query of `src` when it is a page the desktop itself puts in a
 * frame, on `origin` — else null. These, and nothing else, are what a frame's
 * picture may be asked of the box for:
 *
 *   /apps/<id>/…                    a project's own server, proxied
 *   /app/<id>                       the standalone page of an app
 *   /setup-api/webapps?app=<id>…    a web app's own document
 *   /setup-api/files/<path>.pdf     one of the owner's PDFs (the PDF viewer)
 *
 * The URL is parsed, so dot segments, backslashes and their encodings are
 * resolved BEFORE the shape is checked; another origin, credentials in the
 * URL, or any other path is refused.
 */
export function desktopFramePath(src: string, origin: string): string | null {
  if (typeof src !== "string" || !src) return null;
  let url: URL;
  let base: string;
  try {
    // Normalised, so "http://127.0.0.1:80" and "http://127.0.0.1" are one origin.
    base = new URL(origin).origin;
    url = new URL(src, base);
  } catch {
    return null;
  }
  if (url.origin !== base || url.username || url.password) return null;
  const path = url.pathname;
  if (PROXIED_APP_RE.test(path) || STANDALONE_APP_RE.test(path)) return path + url.search;
  if (path === "/setup-api/webapps" || path === "/setup-api/webapps/") {
    return APP_ID_RE.test(url.searchParams.get("app") ?? "") ? path + url.search : null;
  }
  // A file is its path alone: a query there asks the route for something else (a zip, a listing).
  if (OWN_FILE_RE.test(path) && !url.search) return path;
  return null;
}

/**
 * The size of a PNG from its header, or null when `head` (its first 24 bytes
 * or more) is not one. Read before anything is decoded, so a picture that
 * claims to be 50 000 pixels wide is refused without being unpacked.
 */
export function pngSize(head: Uint8Array): { width: number; height: number } | null {
  const signature = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
  if (head.length < 24 || signature.some((byte, i) => head[i] !== byte)) return null;
  // The first chunk is always IHDR: length (4), type (4), then width and height.
  if (String.fromCharCode(head[12], head[13], head[14], head[15]) !== "IHDR") return null;
  const view = new DataView(head.buffer, head.byteOffset, head.byteLength);
  return { width: view.getUint32(16), height: view.getUint32(20) };
}
