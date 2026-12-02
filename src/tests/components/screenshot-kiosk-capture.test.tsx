/**
 * The kiosk takes Chrome's real pixels (TASK-2960): in the kiosk the "dom"
 * engine first asks /setup-api/kiosk/screenshot, before `onRead` (so the
 * overlay and the hidden windows are still out of the picture), and crops a
 * region at png width / viewport width. Any failure — and every page outside
 * the kiosk — is the built-in renderer exactly as before.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({ kiosk: true, order: [] as string[] }));

vi.mock("@/lib/kiosk-tabs-client", () => ({ inKiosk: () => h.kiosk }));

const domCanvas = { width: 1, height: 1, tag: "dom" };
const captureDocument = vi.fn(async (opts: { onRead?: () => void }) => {
  h.order.push("dom");
  opts.onRead?.();
  return { bitmap: domCanvas, scale: 1, skipped: [{ rect: { x: 0, y: 0, width: 5, height: 5 }, label: "x" }] };
});
vi.mock("@/components/screenshot/dom-capture", async (orig) => ({
  ...(await orig<typeof import("@/components/screenshot/dom-capture")>()),
  captureDocument: (opts: { onRead?: () => void }) => captureDocument(opts),
}));
const cropBitmap = vi.fn((_bitmap: unknown, area: unknown) => ({ cropped: area }));
vi.mock("@/components/screenshot/render", () => ({ cropBitmap: (b: unknown, a: unknown) => cropBitmap(b, a) }));

import { captureScreen, KIOSK_SCREENSHOT_URL } from "@/components/screenshot/capture";

const fetchMock = vi.fn();
const drawImage = vi.fn();

beforeEach(() => {
  h.kiosk = true;
  h.order = [];
  captureDocument.mockClear();
  cropBitmap.mockClear();
  fetchMock.mockReset();
  drawImage.mockClear();
  vi.stubGlobal("fetch", fetchMock);
  // A 2x kiosk frame of jsdom's 1024 x 768 viewport.
  vi.stubGlobal("createImageBitmap", vi.fn(async () => ({ width: 2048, height: 1536, close: () => {} })));
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockImplementation(() => ({ drawImage }) as never);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const png = () => new Response(new Uint8Array([0x89, 0x50, 0x4e, 0x47]), { headers: { "Content-Type": "image/png" } });
const onRead = () => h.order.push("read");

describe("captureScreen in the kiosk", () => {
  it("uses the kiosk's own picture, read before onRead, with nothing skipped", async () => {
    fetchMock.mockImplementation(async () => {
      h.order.push("kiosk");
      return png();
    });
    const shot = await captureScreen({ engine: "dom", blockedLabel: "Not captured", onRead });
    expect(fetchMock).toHaveBeenCalledWith(KIOSK_SCREENSHOT_URL, expect.objectContaining({ method: "POST" }));
    expect(h.order).toEqual(["kiosk", "read"]);
    expect(captureDocument).not.toHaveBeenCalled();
    expect(shot).toMatchObject({ engine: "dom", skipped: [], regionApplied: true });
    expect(shot.bitmap).toBeInstanceOf(HTMLCanvasElement);
    expect([shot.bitmap.width, shot.bitmap.height]).toEqual([2048, 1536]);
    expect(drawImage).toHaveBeenCalledOnce();
  });

  it("crops a region at png width / viewport width", async () => {
    fetchMock.mockResolvedValue(png());
    const shot = await captureScreen({ engine: "dom", region: { x: 10, y: 20, width: 100, height: 50 }, blockedLabel: "x" });
    expect(cropBitmap).toHaveBeenCalledOnce();
    expect(cropBitmap.mock.calls[0][1]).toEqual({ x: 20, y: 40, width: 200, height: 100 });
    expect(shot).toMatchObject({ skipped: [], regionApplied: true });
  });

  it("draws a frame past the pixel budget down to it, and crops at the drawn width", async () => {
    // The 7680 x 2160 kiosk: 16.6 MP at full size, a PNG too large to save.
    vi.stubGlobal("createImageBitmap", vi.fn(async () => ({ width: 7680, height: 2160, close: () => {} })));
    fetchMock.mockImplementation(async () => png());
    const shot = await captureScreen({ engine: "dom", blockedLabel: "x" });
    expect([shot.bitmap.width, shot.bitmap.height]).toEqual([5333, 1500]);
    expect(drawImage).toHaveBeenCalledWith(expect.anything(), 0, 0, 5333, 1500);

    await captureScreen({ engine: "dom", region: { x: 0, y: 0, width: 1024, height: 100 }, blockedLabel: "x" });
    expect(cropBitmap.mock.calls[0][1]).toMatchObject({ x: 0, y: 0, width: 5333 });
  });

  it.each([
    ["a 404 (no kiosk)", async () => new Response(JSON.stringify({ available: false }), { status: 404, headers: { "Content-Type": "application/json" } })],
    ["a 503 (kiosk dark)", async () => new Response(JSON.stringify({ available: false }), { status: 503 })],
    ["a network failure", async () => { throw new TypeError("fetch failed"); }],
  ])("falls back to the built-in renderer on %s", async (_name, impl) => {
    fetchMock.mockImplementation(impl);
    const shot = await captureScreen({ engine: "dom", blockedLabel: "Not captured", onRead });
    expect(captureDocument).toHaveBeenCalledOnce();
    expect(h.order).toEqual(["dom", "read"]);
    expect(shot.bitmap).toBe(domCanvas);
    expect(shot.skipped).toHaveLength(1);
  });

  it("falls back when the viewport changed while the picture was taken", async () => {
    const width = window.innerWidth;
    fetchMock.mockImplementation(async () => {
      Object.defineProperty(window, "innerWidth", { configurable: true, value: width + 200 });
      return png();
    });
    try {
      const shot = await captureScreen({ engine: "dom", blockedLabel: "x" });
      expect(captureDocument).toHaveBeenCalledOnce();
      expect(shot.bitmap).toBe(domCanvas);
      expect(shot.skipped).toHaveLength(1);
    } finally {
      Object.defineProperty(window, "innerWidth", { configurable: true, value: width });
    }
  });

  it("falls back when the PNG cannot be decoded", async () => {
    fetchMock.mockResolvedValue(png());
    vi.stubGlobal("createImageBitmap", vi.fn(async () => { throw new Error("bad image"); }));
    const shot = await captureScreen({ engine: "dom", blockedLabel: "x" });
    expect(shot.bitmap).toBe(domCanvas);
  });
});

describe("captureScreen outside the kiosk", () => {
  it("never asks the route", async () => {
    h.kiosk = false;
    const shot = await captureScreen({ engine: "dom", blockedLabel: "Not captured", onRead });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(shot.bitmap).toBe(domCanvas);
    expect(h.order).toEqual(["dom", "read"]);
  });
});
