/**
 * The Screenshot window's own state: pictures that wait behind an unsaved one,
 * and the list of what was saved (TASK-3907).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor, within } from "@/tests/helpers/test-utils";
import ScreenshotApp from "@/components/ScreenshotApp";
import { offerImage, registerOverlay, requestCapture, takeImage, type OverlayRegistration } from "@/lib/screenshot/session";

// The shipped English words, with the plainer ones the apps say now.
vi.mock("@/lib/i18n", async () => {
  const words = (await import("@/lib/translations-generated/en")).default as Record<string, string>;
  const t = (key: string, params: Record<string, string | number> = {}) => Object.entries(params).reduce((text, [name, value]) => text.replaceAll(`{${name}}`, String(value)), words[key] ?? key);
  return { useT: () => ({ t, locale: "en" }) };
});

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const NAME = "Screenshot_2026-12-20_10-00-00.png";
const entry = (name = NAME) => ({ name, size: 2048, modified: Date.parse("2026-12-20T10:00:00Z") });

let overlay: OverlayRegistration | null = null;
/** What the box answers to a read of the pictures, and to a delete. */
let list: () => Promise<Response>;
let removed: () => Promise<Response>;
let recordings: () => Response;

beforeEach(() => {
  list = async () => json({ files: [entry()] });
  removed = async () => json({ ok: true });
  recordings = () => json({ files: [] });
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockImplementation(() => ({ drawImage: () => {} }) as never);
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
    if (url.startsWith("/setup-api/screenshots/recordings")) return recordings();
    if (url.startsWith("/setup-api/screenshots")) return init?.method === "DELETE" ? removed() : list();
    return json({}, 404);
  }));
  overlay = registerOverlay("desktop");
});
afterEach(() => {
  overlay?.release();
  overlay = null;
  takeImage();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function take(width: number) {
  const bitmap = document.createElement("canvas");
  bitmap.width = width;
  bitmap.height = 100;
  act(() => { offerImage({ kind: "capture", bitmap, engine: "dom", skipped: [], regionApplied: true }); });
}
const size = () => screen.getByTestId("screenshot-size").textContent;

describe("pictures that wait", () => {
  it("keeps the unsaved one when the waiting one is looked at, and every one that was taken", async () => {
    take(111);
    render(<ScreenshotApp />);
    await screen.findByTestId("screenshot-editor");
    take(222);
    take(333);
    expect(size()).toContain("111");
    expect(screen.getByTestId("screenshot-queued")).toHaveTextContent("2");

    fireEvent.click(screen.getByTestId("screenshot-queued-open"));
    expect(size()).toContain("222");
    // 333 and the first one are still there.
    expect(screen.getByTestId("screenshot-queued")).toHaveTextContent("2");
    fireEvent.click(screen.getByTestId("screenshot-queued-open"));
    expect(size()).toContain("333");
    fireEvent.click(screen.getByTestId("screenshot-queued-open"));
    expect(size()).toContain("111");
  });

  it("asks before a picture nobody saved is left, then shows the next one", async () => {
    take(111);
    render(<ScreenshotApp />);
    await screen.findByTestId("screenshot-editor");
    take(222);
    fireEvent.click(screen.getByTestId("screenshot-back"));
    fireEvent.click(await screen.findByTestId("screenshot-discard-yes"));
    expect(size()).toContain("222");
    expect(screen.queryByTestId("screenshot-queued")).toBeNull();
  });
});

describe("the saved pictures", () => {
  it("a read asked before a delete does not bring the picture back", async () => {
    render(<ScreenshotApp />);
    const grid = await screen.findByTestId("screenshot-recent");
    let answer: (response: Response) => void = () => {};
    // The slow one is that read alone: asked again after the delete, the box has none.
    list = () => { list = async () => json({ files: [] }); return new Promise((resolve) => { answer = resolve; }); };
    fireEvent.click(screen.getAllByRole("button", { name: "Refresh" })[0]);
    fireEvent.click(within(grid).getByTestId("screenshot-delete"));
    fireEvent.click(await screen.findByTestId("screenshot-delete-confirm"));
    await screen.findByTestId("screenshot-recent-empty");
    await act(async () => answer(json({ files: [entry()] })));
    expect(screen.queryByTestId("screenshot-recent")).toBeNull();
  });

  it("still shows the others that a read overtaken by a delete would have brought", async () => {
    render(<ScreenshotApp />);
    const grid = await screen.findByTestId("screenshot-recent");
    const other = entry("Screenshot_2026-12-21_10-00-00.png");
    list = () => { list = async () => json({ files: [other] }); return new Promise(() => {}); };
    fireEvent.click(screen.getAllByRole("button", { name: "Refresh" })[0]);
    fireEvent.click(within(grid).getByTestId("screenshot-delete"));
    fireEvent.click(await screen.findByTestId("screenshot-delete-confirm"));
    expect(await screen.findByTitle(other.name)).toBeInTheDocument();
  });

  it("lets a second user open a picture of their own", async () => {
    list = async () => json({ error: "Only the owner can do this.", code: "owner_only" }, 403);
    render(<ScreenshotApp />);
    await screen.findByTestId("screenshot-not-yours");
    const picker = vi.spyOn(screen.getByTestId("screenshot-file-input"), "click").mockImplementation(() => {});
    fireEvent.click(screen.getByTestId("screenshot-open-image"));
    expect(picker).toHaveBeenCalled();
  });

  it("forgets that a file did not open once a picture is taken", async () => {
    // jsdom loads no pictures: this one says at once that it cannot be read.
    vi.stubGlobal("Image", class { onerror?: () => void; set src(_: string) { queueMicrotask(() => this.onerror?.()); } });
    vi.stubGlobal("URL", Object.assign(URL, { createObjectURL: () => "blob:a", revokeObjectURL: () => {} }));
    render(<ScreenshotApp />);
    await screen.findByTestId("screenshot-recent");
    fireEvent.change(screen.getByTestId("screenshot-file-input"), { target: { files: [new File(["x"], "a.png", { type: "image/png" })] } });
    const words = (await import("@/lib/translations-generated/en")).default as Record<string, string>;
    expect(await screen.findByText(words["screenshot.openFailed"])).toBeInTheDocument();
    take(111);
    fireEvent.click(await screen.findByTestId("screenshot-back"));
    fireEvent.click(await screen.findByTestId("screenshot-discard-yes"));
    await screen.findByTestId("screenshot-recent");
    expect(screen.queryByText(words["screenshot.openFailed"])).toBeNull();
  });

  it("goes on counting down to the picture asked for while another one opens, on a page of its own", async () => {
    overlay?.release();
    render(<ScreenshotApp />);
    await screen.findByTestId("screenshot-recent");
    act(() => { requestCapture({ mode: "full", delay: 5, engine: "dom", hide: null }); });
    expect(await screen.findByRole("timer")).toBeInTheDocument();
    take(111);
    await screen.findByTestId("screenshot-editor");
    expect(screen.getByRole("timer")).toBeInTheDocument();
  });

  it("tells a second user whose the pictures are, instead of asking them to try again", async () => {
    recordings = () => json({ error: "Only the owner can do this.", code: "owner_only" }, 403);
    list = async () => recordings();
    render(<ScreenshotApp />);
    expect(await screen.findByTestId("screenshot-not-yours")).toHaveTextContent("Only the owner keeps pictures on this box");
    expect(screen.queryByText("The pictures could not be read from the box.")).toBeNull();
    expect(screen.queryByRole("button", { name: /Try again/ })).toBeNull();
    expect(screen.queryByTestId("screenshot-recordings-section")).toBeNull();
  });

  it("says that it could not be read also when older ones are on screen, and that a delete did not work", async () => {
    render(<ScreenshotApp />);
    const grid = await screen.findByTestId("screenshot-recent");
    list = async () => json({}, 500);
    fireEvent.click(screen.getAllByRole("button", { name: "Refresh" })[0]);
    expect(await screen.findByText("The pictures could not be read from the box.")).toBeInTheDocument();
    removed = async () => json({}, 500);
    fireEvent.click(within(grid).getByTestId("screenshot-delete"));
    fireEvent.click(await screen.findByTestId("screenshot-delete-confirm"));
    expect(await screen.findByText("The picture could not be deleted.")).toBeInTheDocument();
    await waitFor(() => expect(screen.queryByTestId("screenshot-delete-confirm")).toBeNull());
    expect(screen.getByTestId("screenshot-recent")).toBeInTheDocument();
  });
});
