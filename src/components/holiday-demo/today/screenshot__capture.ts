// One capture of the desktop, by whichever engine was asked for, optionally
// cut down to a region. The Screenshot overlay calls this; it knows nothing of
// how the picture is made.

import { inKiosk } from "@/lib/kiosk-tabs-client";
import { type Rect, captureScale, rectsIntersect, toPixelRect, translateRect } from "@/lib/screenshot/geometry";
import { type SkippedSurface, CaptureError, captureDocument } from "./screenshot__dom-capture";
import { captureDisplay } from "./screenshot__display-capture";
import { cropBitmap } from "@/components/screenshot/render";

export const KIOSK_SCREENSHOT_URL = "/setup-api/kiosk/screenshot";
/** The route gives Chrome ~5 s; past this the desktop draws the picture itself. */
const KIOSK_FETCH_TIMEOUT_MS = 8_000;
/** A picture's pixel budget, whichever way it is made: past it a PNG outgrows what Save takes. */
const MAX_CAPTURE_PIXELS = 8_000_000;

/** "dom": the built-in renderer, everywhere. "display": the browser's screen capture, secure contexts only. */
export type CaptureEngine = "dom" | "display";

export interface ScreenCapture {
  bitmap: HTMLCanvasElement;
  engine: CaptureEngine;
  /** Surfaces drawn as a "not captured" tile, in the picture's own CSS-pixel space. */
  skipped: SkippedSurface[];
  /** False when a region was asked for but the browser shared something other than this tab. */
  regionApplied: boolean;
}

export interface CaptureOptions {
  engine: CaptureEngine;
  /** In viewport CSS pixels; absent for the whole screen. */
  region?: Rect | null;
  blockedLabel: string;
  /** Called as soon as the screen has been read, before the picture is finished. */
  onRead?: () => void;
}

/** The scale the built-in renderer draws at for this viewport — also what the region readout shows. */
export function currentCaptureScale(): number {
  if (typeof window === "undefined") return 1;
  return captureScale(
    {
      width: document.documentElement.clientWidth || window.innerWidth,
      height: document.documentElement.clientHeight || window.innerHeight,
    },
    window.devicePixelRatio || 1,
    MAX_CAPTURE_PIXELS,
  );
}

export async function captureScreen(options: CaptureOptions): Promise<ScreenCapture> {
  const region = options.region ?? null;
  if (options.engine === "display") {
    let shot: Awaited<ReturnType<typeof captureDisplay>>;
    try {
      shot = await captureDisplay();
    } finally {
      options.onRead?.();
    }
    if (!region || shot.scale === null) {
      return { bitmap: shot.bitmap, engine: "display", skipped: [], regionApplied: !region };
    }
    const area = toPixelRect(region, shot.scale, shot.bitmap);
    if (area.width < 1 || area.height < 1) throw new CaptureError("render", "The selected area is empty.");
    return { bitmap: cropBitmap(shot.bitmap, area), engine: "display", skipped: [], regionApplied: true };
  }

  if (inKiosk()) {
    // The viewport the picture is taken of: a resize while it was taken would
    // cut the region at the wrong scale, so that picture is not used.
    const viewportWidth = window.innerWidth || document.documentElement.clientWidth;
    const shot = await captureKiosk();
    const kiosk = shot && (window.innerWidth || document.documentElement.clientWidth) === viewportWidth ? shot : null;
    if (kiosk) {
      options.onRead?.();
      if (!region) return { bitmap: kiosk, engine: "dom", skipped: [], regionApplied: true };
      const area = toPixelRect(region, kiosk.width / viewportWidth, kiosk);
      if (area.width < 1 || area.height < 1) throw new CaptureError("render", "The selected area is empty.");
      return { bitmap: cropBitmap(kiosk, area), engine: "dom", skipped: [], regionApplied: true };
    }
  }

  const shot = await captureDocument({
    scale: currentCaptureScale(),
    blockedLabel: options.blockedLabel,
    onRead: options.onRead,
  });
  if (!region) return { bitmap: shot.bitmap, engine: "dom", skipped: shot.skipped, regionApplied: true };
  const area = toPixelRect(region, shot.scale, shot.bitmap);
  if (area.width < 1 || area.height < 1) throw new CaptureError("render", "The selected area is empty.");
  return {
    bitmap: cropBitmap(shot.bitmap, area),
    engine: "dom",
    // Only what the region actually shows is worth telling the owner about.
    skipped: shot.skipped
      .filter((surface) => rectsIntersect(surface.rect, region))
      .map((surface) => ({ ...surface, rect: translateRect(surface.rect, -region.x, -region.y) })),
    regionApplied: true,
  };
}

/**
 * The kiosk's real pixels (TASK-2960): Chrome's own picture of this tab, taken
 * by the server over the kiosk's DevTools port, so sandboxed and opaque-origin
 * frames (every web app, every proxied /apps/<id>/ server app) come out as
 * they look instead of as "Not captured" tiles. Taken while the overlay draws
 * nothing and the hidden windows are still hidden (`onRead` comes after).
 * Null on any failure: the built-in renderer then draws it as before.
 */
async function captureKiosk(): Promise<HTMLCanvasElement | null> {
  try {
    const res = await fetch(KIOSK_SCREENSHOT_URL, {
      method: "POST",
      cache: "no-store",
      signal: AbortSignal.timeout(KIOSK_FETCH_TIMEOUT_MS),
    });
    if (!res.ok || res.headers.get("content-type") !== "image/png") return null;
    const image = await createImageBitmap(await res.blob());
    // Drawn within the renderer's budget: a 7680 × 2160 kiosk at full size is
    // a PNG Save turns down as too large.
    const fit = Math.min(1, Math.sqrt(MAX_CAPTURE_PIXELS / Math.max(1, image.width * image.height)));
    const canvas = document.createElement("canvas");
    canvas.width = Math.round(image.width * fit);
    canvas.height = Math.round(image.height * fit);
    const ctx = canvas.getContext("2d");
    if (!ctx || canvas.width < 1 || canvas.height < 1) return null;
    ctx.imageSmoothingQuality = "high";
    ctx.drawImage(image, 0, 0, canvas.width, canvas.height);
    image.close();
    return canvas;
  } catch {
    return null;
  }
}
