/**
 * TASK-3124, the renderer's side: a frame the desktop's renderer cannot read
 * is asked for its picture (frame-picture.ts, mocked here) at snapshot time,
 * its picture is laid in where the frame was, and only a frame that still has
 * none becomes a "Not captured" tile named in `skipped`. Chrome's PDF viewer,
 * whose document is readable but empty, counts as the plugin it is.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({ answer: null as string | null, calls: [] as Array<{ src: string; size: unknown; plugin: boolean }> }));
vi.mock("@/components/screenshot/frame-picture", () => ({
  framePicture: vi.fn(async (frame: HTMLIFrameElement, size: unknown, _scale: number, plugin: boolean) => {
    h.calls.push({ src: frame.getAttribute("src") ?? "", size, plugin });
    return h.answer;
  }),
}));

import { captureDocument } from "@/components/screenshot/dom-capture";

const PIXEL = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
let svgMarkup = "";

/** An iframe laid out at 400 × 300 (jsdom lays out nothing), with the document a frame of that kind would expose. */
function frameAt(src: string, doc: Document | null): HTMLIFrameElement {
  const frame = document.createElement("iframe");
  frame.setAttribute("src", src);
  document.body.appendChild(frame);
  Object.defineProperty(frame, "contentDocument", { get: () => doc });
  Object.defineProperty(frame, "clientWidth", { get: () => 400 });
  Object.defineProperty(frame, "clientHeight", { get: () => 300 });
  frame.getBoundingClientRect = () => ({ x: 20, y: 30, left: 20, top: 30, width: 400, height: 300, right: 420, bottom: 330, toJSON: () => ({}) }) as DOMRect;
  return frame;
}

beforeEach(() => {
  h.answer = null;
  h.calls = [];
  svgMarkup = "";
  // jsdom draws nothing: the SVG image "loads", the canvas is readable.
  vi.stubGlobal(
    "Image",
    class {
      onload: (() => void) | null = null;
      set src(url: string) {
        svgMarkup = decodeURIComponent(url.slice(url.indexOf(",") + 1));
        setTimeout(() => this.onload?.(), 0);
      }
    },
  );
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockImplementation(
    () => ({ drawImage: () => {}, getImageData: () => ({}), fillRect: () => {}, strokeRect: () => {}, beginPath: () => {}, moveTo: () => {}, lineTo: () => {}, stroke: () => {}, setLineDash: () => {}, scale: () => {}, fillText: () => {} }) as never,
  );
  vi.spyOn(HTMLCanvasElement.prototype, "toDataURL").mockReturnValue("data:image/png;base64,TILE");
});

afterEach(() => {
  document.body.innerHTML = "";
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("captureDocument and a frame it cannot read", () => {
  it("lays in the frame's own picture and names nothing as skipped", async () => {
    frameAt("/apps/dashboard/", null);
    h.answer = PIXEL;
    const shot = await captureDocument({ scale: 1, blockedLabel: "Not captured" });
    expect(h.calls).toEqual([{ src: "/apps/dashboard/", size: { width: 400, height: 300 }, plugin: false }]);
    expect(shot.skipped).toEqual([]);
    expect(svgMarkup).toContain(PIXEL);
    expect(svgMarkup).not.toContain("data:image/png;base64,TILE");
  });

  it("draws the tile and names the frame only when no picture came", async () => {
    frameAt("/setup-api/webapps?app=notes", null).setAttribute("title", "Notes");
    const shot = await captureDocument({ scale: 1, blockedLabel: "Not captured" });
    expect(h.calls).toHaveLength(1);
    expect(shot.skipped).toEqual([{ kind: "frame", label: "Notes", rect: { x: 20, y: 30, width: 400, height: 300 } }]);
    expect(svgMarkup).toContain("data:image/png;base64,TILE");
  });

  it("takes Chrome's PDF viewer — a readable but EMPTY application/pdf document — for the plugin it is", async () => {
    const pdf = document.implementation.createHTMLDocument("");
    Object.defineProperty(pdf, "contentType", { get: () => "application/pdf" });
    frameAt("/setup-api/files/Documents/report.pdf", pdf);
    h.answer = PIXEL;
    const shot = await captureDocument({ scale: 1, blockedLabel: "Not captured" });
    expect(h.calls).toEqual([{ src: "/setup-api/files/Documents/report.pdf", size: { width: 400, height: 300 }, plugin: true }]);
    expect(shot.skipped).toEqual([]);
  });
});
