/**
 * A Files window kept mounted off screen on a phone (TASK-3385): a pending
 * Delete is cancelled and a playing preview is paused when it goes off
 * screen, and neither comes back on return.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@/tests/helpers/test-utils";
import { translations } from "@/lib/translations";
import { MobileBackSuspended } from "@/lib/mobile-back";
import FilesApp from "@/components/FilesApp";

const t = (key: string) => translations.en[key] ?? key;
vi.mock("@/lib/i18n", () => ({
  useT: () => ({ locale: "en", localeResolved: true, setLocale: () => {}, t }),
}));

const ISO = "2026-09-01T10:00:00.000Z";
const HOME = [
  { name: "a.txt", type: "file", size: 5, modified: ISO },
  { name: "clip.mp4", type: "file", size: 1000, modified: ISO },
];

let writes: string[];

beforeEach(() => {
  writes = [];
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
    if ((init?.method ?? "GET") !== "GET") writes.push(`${init?.method} ${url}`);
    return { ok: true, status: 200, statusText: "OK", json: async () => ({ files: HOME, availableSpace: 1e12 }), text: async () => "" };
  }));
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const entry = (name: string) => screen.getAllByTestId("files-entry").find((el) => el.getAttribute("data-name") === name)!;

async function open(offScreen: boolean) {
  const view = render(<MobileBackSuspended value={offScreen}><FilesApp /></MobileBackSuspended>);
  await waitFor(() => expect(screen.getAllByTestId("files-entry")).toHaveLength(2));
  return (next: boolean) => view.rerender(<MobileBackSuspended value={next}><FilesApp /></MobileBackSuspended>);
}

describe("FilesApp kept off screen", () => {
  it("cancels a pending Delete, which stays gone on return", async () => {
    const setOffScreen = await open(false);
    fireEvent.click(entry("a.txt"));
    fireEvent.keyDown(screen.getByTestId("files-app"), { key: "Delete" });
    expect(await screen.findByTestId("files-delete-body")).toBeInTheDocument();

    setOffScreen(true);
    await waitFor(() => expect(screen.queryByTestId("files-delete-body")).toBeNull(), { timeout: 2000 });
    setOffScreen(false);
    expect(screen.queryByTestId("files-delete-body")).toBeNull();
    expect(screen.queryByRole("button", { name: t("files.delete") })).toBeNull();
    expect(writes).toEqual([]);
  });

  it("pauses a playing preview and does not resume it on return", async () => {
    const pause = vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => {});
    const play = vi.spyOn(HTMLMediaElement.prototype, "play").mockImplementation(async () => {});
    const setOffScreen = await open(false);
    fireEvent.doubleClick(entry("clip.mp4"));
    const video = await waitFor(() => {
      const el = document.querySelector("video");
      expect(el).not.toBeNull();
      return el!;
    });
    expect(pause).not.toHaveBeenCalled();

    setOffScreen(true);
    await waitFor(() => expect(pause.mock.contexts).toContain(video), { timeout: 2000 });
    setOffScreen(false);
    expect(play).not.toHaveBeenCalled();
    expect(document.querySelector("video")).toBe(video);
  });
});
