/**
 * Screenshot keeps capturing; drawing on a capture is Clawdle's (TASK-2881).
 * A capture arrives in the Screenshot window with its ways out (save, copy,
 * download) and Edit, which makes a Clawdle canvas the size of the picture
 * (POST /setup-api/clawdle), uploads the picture to it (…/assets), adds it as
 * an image object (…/ops) and opens the Clawdle window on that canvas.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@/tests/helpers/test-utils";
import ScreenshotApp from "@/components/ScreenshotApp";
import { offerImage, registerOverlay, takeImage, type OverlayRegistration } from "@/lib/screenshot/session";
import { OPEN_APP_EVENT, type OpenAppDetail } from "@/lib/ui-events";

const ASSET = `${"0123456789abcdef".repeat(2)}.png`;
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

let calls: Array<{ url: string; method: string; body: unknown }> = [];
let opened: OpenAppDetail[] = [];
let overlay: OverlayRegistration | null = null;
const onOpen = (e: Event) => opened.push((e as CustomEvent<OpenAppDetail>).detail);

let uploadFails = false;

beforeEach(() => {
  calls = [];
  opened = [];
  uploadFails = false;
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockImplementation(() => ({ drawImage: () => {} }) as never);
  vi.spyOn(HTMLCanvasElement.prototype, "toBlob").mockImplementation(function (this: HTMLCanvasElement, done: BlobCallback, type?: string) {
    done(new Blob([new Uint8Array([137, 80, 78, 71])], { type: type ?? "image/png" }));
  });
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      const method = init?.method ?? "GET";
      const body = typeof init?.body === "string" ? JSON.parse(init.body) : init?.body;
      calls.push({ url, method, body });
      if (method === "POST" && url === "/setup-api/clawdle") {
        return json({ doc: { id: "c9", title: "Screenshot", width: 640, height: 360, objects: [], rev: 0 }, canUndo: false, canRedo: false }, 201);
      }
      if (method === "POST" && url === "/setup-api/clawdle/c9/assets") {
        return uploadFails ? json({ error: "The box is out of room." }, 507) : json({ asset: ASSET, bytes: 4, mime: "image/png", width: 640, height: 360 }, 201);
      }
      if (method === "DELETE" && url === "/setup-api/clawdle/c9") return json({ ok: true, current: null });
      if (method === "POST" && url === "/setup-api/clawdle/c9/ops") return json({ rev: 1, applied: [], canUndo: true, canRedo: false });
      if (url.startsWith("/setup-api/screenshots")) return json({ files: [] });
      return json({}, 404);
    }),
  );
  window.addEventListener(OPEN_APP_EVENT, onOpen);
  // On the desktop: its overlay is up, so the window has other apps to open.
  overlay = registerOverlay("desktop");
});

afterEach(() => {
  window.removeEventListener(OPEN_APP_EVENT, onOpen);
  overlay?.release();
  overlay = null;
  takeImage();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function capture(width = 640, height = 360) {
  const bitmap = document.createElement("canvas");
  bitmap.width = width;
  bitmap.height = height;
  offerImage({ kind: "capture", bitmap, engine: "dom", skipped: [], regionApplied: true });
}

describe("Screenshot's Edit", () => {
  it("shows a capture with its ways out, and no drawing tools of its own", async () => {
    capture();
    render(<ScreenshotApp />);
    await screen.findByTestId("screenshot-editor");
    for (const id of ["screenshot-edit", "screenshot-save-png", "screenshot-save-jpg", "screenshot-download", "screenshot-copy"]) {
      expect(screen.getByTestId(id)).toBeInTheDocument();
    }
    expect(screen.queryByRole("toolbar")).toBeNull();
  });

  it("makes a canvas the size of the picture, puts the picture on it and opens Clawdle there", async () => {
    capture(640, 360);
    render(<ScreenshotApp />);
    fireEvent.click(await screen.findByTestId("screenshot-edit"));

    await waitFor(() => expect(opened).toEqual([{ appId: "clawdle", meta: { canvasId: "c9" } }]));
    const clawdle = calls.filter((c) => c.url.startsWith("/setup-api/clawdle"));
    expect(clawdle.map((c) => `${c.method} ${c.url}`)).toEqual([
      "POST /setup-api/clawdle",
      "POST /setup-api/clawdle/c9/assets",
      "POST /setup-api/clawdle/c9/ops",
    ]);
    expect(clawdle[0].body).toMatchObject({ width: 640, height: 360 });
    expect(clawdle[1].body).toBeInstanceOf(Blob);
    expect(clawdle[2].body).toEqual({
      ops: [{ op: "add", object: { type: "image", asset: ASSET, rect: { x: 0, y: 0, width: 640, height: 360 } } }],
    });

    // Handed over: leaving the view asks nothing about an unsaved capture.
    fireEvent.click(screen.getByTestId("screenshot-back"));
    expect(screen.queryByTestId("screenshot-discard")).toBeNull();
  });

  it("takes the new canvas away again when the picture never reached it, so a retry leaves no blank one", async () => {
    uploadFails = true;
    capture(640, 360);
    render(<ScreenshotApp />);
    fireEvent.click(await screen.findByTestId("screenshot-edit"));
    await waitFor(() => expect(calls.map((c) => `${c.method} ${c.url}`)).toContain("DELETE /setup-api/clawdle/c9"));
    expect(calls.some((c) => c.url.endsWith("/ops"))).toBe(false);
    expect(opened).toEqual([]);
  });
});
