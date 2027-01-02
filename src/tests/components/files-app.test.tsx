/**
 * The Files app, at the size it is actually opened at.
 *
 * A Files window is 507 px wide on a 1920 px screen, and every Tailwind
 * `sm:`/`md:` branch in it answered for the SCREEN: the sidebar stayed in
 * flow, the list view's name column was one letter wide and the breadcrumb
 * was squeezed to nothing — and what a squeezed trail clips is the folder the
 * owner is standing in. Pinned here with the window measured, plus the status
 * line's one clock and the rename that has to stay a name.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor, within } from "@/tests/helpers/test-utils";
import userEvent from "@testing-library/user-event";
import { translations } from "@/lib/translations";
import { askUnsaved } from "@/lib/unsaved-work";
import FilesApp from "@/components/FilesApp";

const t = (key: string, params?: Record<string, string | number>) => {
  let str = translations.en[key] ?? key;
  if (params) for (const [k, v] of Object.entries(params)) str = str.replaceAll(`{${k}}`, String(v));
  return str;
};
vi.mock("@/lib/i18n", () => ({
  useT: () => ({ locale: "en", localeResolved: true, setLocale: () => {}, t }),
}));

const ISO = "2026-09-01T10:00:00.000Z";
const HOME = [
  { name: "Projects", type: "directory", size: null, modified: ISO },
  { name: "notes.txt", type: "file", size: 12, modified: ISO },
  { name: ".config", type: "file", size: 3, modified: ISO },
];

/** Every non-GET the app made, in order. */
let writes: Array<{ url: string; method: string; body: Record<string, unknown> | null }>;
/** What the next non-GET is answered with. */
let nextWrite: { ok: boolean; status: number; body: Record<string, unknown> };
/** What a `search=` GET is answered with, when a test runs one. */
let searchAnswer: Record<string, unknown>;

function stubFetch(listing: Array<Omit<(typeof HOME)[number], "size"> & { size: number | null }> = HOME) {
  writes = [];
  nextWrite = { ok: true, status: 200, body: { ok: true } };
  searchAnswer = { files: [], search: "", truncated: false, stoppedBy: null };
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
    const method = init?.method ?? "GET";
    if (method === "GET") {
      const body = url.includes("search=") ? searchAnswer : { files: listing, availableSpace: 1e9 };
      return { ok: true, status: 200, statusText: "OK", json: async () => body };
    }
    writes.push({ url, method, body: init?.body ? JSON.parse(String(init.body)) : null });
    return { ok: nextWrite.ok, status: nextWrite.status, statusText: "", json: async () => nextWrite.body };
  }));
}

/** A window of `width` px, answered the moment the app observes itself. */
function stubWindowWidth(width: number) {
  class RO {
    private cb: ResizeObserverCallback;
    constructor(cb: ResizeObserverCallback) { this.cb = cb; }
    observe(el: Element) { this.cb([{ contentRect: { width } } as ResizeObserverEntry], this as unknown as ResizeObserver); void el; }
    unobserve() {}
    disconnect() {}
  }
  vi.stubGlobal("ResizeObserver", RO);
}

const flush = () => act(async () => { await Promise.resolve(); await Promise.resolve(); await Promise.resolve(); });

beforeEach(() => {
  window.localStorage.clear();
  // These older cases were written against the grid as the starting view.
  window.localStorage.setItem("clawbox.files.viewMode", "grid");
  stubFetch();
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("FilesApp — the toolbar in a window", () => {
  it("opens in list view by default and remembers the last view chosen", async () => {
    window.localStorage.removeItem("clawbox.files.viewMode");
    const { unmount } = render(<FilesApp />);
    await screen.findByTestId("files-list");
    expect(screen.queryByTestId("files-grid")).toBeNull();
    // Toggling to grid both switches the view and persists the choice.
    fireEvent.click(screen.getByTitle(t("files.switchToGrid")));
    await screen.findByTestId("files-grid");
    expect(window.localStorage.getItem("clawbox.files.viewMode")).toBe("grid");
    unmount();
    // A fresh window comes back to the remembered grid, not the default.
    render(<FilesApp />);
    await screen.findByTestId("files-grid");
    expect(screen.queryByTestId("files-list")).toBeNull();
  });

  it("ignores a stored value it does not recognize and falls back to list", async () => {
    window.localStorage.setItem("clawbox.files.viewMode", "tiles");
    render(<FilesApp />);
    await screen.findByTestId("files-list");
  });

  it("keeps the whole trail in a wide window, and lets the ancestors — never the current folder — give way", async () => {
    render(<FilesApp initialPath="Projects/angry-pigs" />);
    const crumbs = await screen.findByTestId("files-breadcrumbs");
    await waitFor(() => expect(within(crumbs).getAllByRole("button")).toHaveLength(3));
    const buttons = within(crumbs).getAllByRole("button");
    expect(buttons.map((b) => b.textContent)).toEqual([t("files.home"), "Projects", "angry-pigs"]);
    // The container may shrink to nothing; the crumbs inside it decide what
    // survives, and the folder the owner is IN is the one that must.
    expect(crumbs.className).toContain("min-w-0");
    expect(buttons[0].parentElement).toHaveClass("shrink");
    expect(buttons[1].parentElement).toHaveClass("shrink");
    expect(buttons[2].parentElement).toHaveClass("shrink-0");
  });

  it("renders wide first on a phone-sized client, and narrows only once it has measured itself", async () => {
    // The server has no `window`, so it always renders the wide layout. Seeding
    // `narrow` from `window.innerWidth` made a phone-sized client's first
    // render disagree with the markup it was hydrating — `data-narrow` set and
    // the columns already dropped — which is a hydration mismatch. The width
    // that matters is the WINDOW's anyway, which only the observer knows.
    const wasWide = window.innerWidth;
    Object.defineProperty(window, "innerWidth", { value: 390, configurable: true });
    try {
      const observers: ResizeObserverCallback[] = [];
      class LateRO {
        constructor(cb: ResizeObserverCallback) { observers.push(cb); }
        observe() {}
        unobserve() {}
        disconnect() {}
      }
      vi.stubGlobal("ResizeObserver", LateRO);

      render(<FilesApp />);
      const root = await screen.findByTestId("files-app");
      expect(root).not.toHaveAttribute("data-narrow");

      act(() => {
        observers[0]([{ contentRect: { width: 390 } } as ResizeObserverEntry], {} as ResizeObserver);
      });
      await waitFor(() => expect(root).toHaveAttribute("data-narrow", "true"));
    } finally {
      // The other tests in this file read `innerWidth` for the sidebar's own
      // initial state; leaving a phone width behind closes it under them.
      Object.defineProperty(window, "innerWidth", { value: wasWide, configurable: true });
    }
  });

  it("folds the ancestors behind one “…” in a narrow window, keeping the current folder whole", async () => {
    stubWindowWidth(390);
    render(<FilesApp initialPath="Projects/angry-pigs" />);
    const crumbs = await screen.findByTestId("files-breadcrumbs");
    await waitFor(() => expect(within(crumbs).getAllByRole("button")).toHaveLength(2));
    const buttons = within(crumbs).getAllByRole("button");
    expect(buttons.map((b) => b.textContent)).toEqual(["…", "angry-pigs"]);
    // The fold still walks up: it stands for the parent folder.
    expect(buttons[0]).toHaveAttribute("title", "Projects");
    fireEvent.click(buttons[0]);
    await waitFor(() =>
      expect(vi.mocked(fetch).mock.calls.some(([url]) => String(url).includes("dir=Projects&") || String(url).endsWith("dir=Projects"))).toBe(true),
    );
  });

  it("gives the files the sidebar's 200 px back in a narrow window, and paints it over them only there", async () => {
    stubWindowWidth(390);
    const { unmount } = render(<FilesApp />);
    await screen.findByTestId("files-app");
    // Narrow: closed on the way in, and the toolbar button is the way back.
    expect(document.querySelector("aside")).toBeNull();
    fireEvent.click(screen.getByTestId("files-sidebar-toggle"));
    const overlaid = document.querySelector("aside")!;
    expect(overlaid.className).toContain("absolute");
    expect(overlaid.className).toContain("z-[6]");
    unmount();

    // Wide: in flow, and with no z-index — positioned above the window's own
    // resize handles it made the left edge of the Files window undraggable.
    stubWindowWidth(1200);
    render(<FilesApp />);
    await screen.findByTestId("files-app");
    const inFlow = document.querySelector("aside")!;
    expect(inFlow.className).not.toContain("absolute");
    expect(inFlow.className).not.toContain("z-[");
  });

  it("drops the Type and Changed columns in a narrow window so the name is readable", async () => {
    stubWindowWidth(390);
    render(<FilesApp />);
    await screen.findByTestId("files-app");
    fireEvent.click(screen.getByTitle(t("files.switchToList")));
    const list = await screen.findByTestId("files-list");
    expect(within(list).getAllByRole("columnheader").map((h) => h.querySelector("button")!.firstChild!.textContent)).toEqual(["Name", "Size"]);
  });

  it("keeps all four columns in a wide window", async () => {
    stubWindowWidth(1200);
    render(<FilesApp />);
    await screen.findByTestId("files-app");
    fireEvent.click(screen.getByTitle(t("files.switchToList")));
    const list = await screen.findByTestId("files-list");
    expect(within(list).getAllByRole("columnheader").map((h) => h.querySelector("button")!.firstChild!.textContent)).toEqual(["Name", "Type", "Size", "Changed"]);
  });
});

describe("FilesApp — sorting the list by its columns (TASK-4240)", () => {
  const MB = 1024 * 1024;
  const file = (name: string, size: number, modified: string) => ({ name, type: "file", size, modified });
  const dir = (name: string, modified: string) => ({ name, type: "directory", size: null, modified });
  const DOWNLOADS = [
    file("11.png", 900 * 1024, "2026-09-01T08:15:00.000Z"),
    file("notes.txt", 2 * MB, "2026-09-01T17:40:00.000Z"),
    file("2.png", 0, "2026-09-02T01:00:00.000Z"),
    file("README", 900 * 1024, "2026-08-31T23:00:00.000Z"),
    file("bill.pdf", 30, "2025-12-31T10:00:00.000Z"),
    dir("Work 10", "2026-09-03T10:00:00.000Z"),
    dir("Work 9", "2026-01-03T10:00:00.000Z"),
  ];
  beforeEach(() => {
    stubFetch(DOWNLOADS);
    window.localStorage.setItem("clawbox.files.viewMode", "list");
    stubWindowWidth(1200);
  });

  const names = () => screen.getAllByTestId("files-entry").map((el) => el.getAttribute("data-name"));
  const column = (name: string) => screen.getByRole("columnheader", { name });
  const press = (name: string) => fireEvent.click(within(column(name)).getByRole("button"));
  const open = async () => { render(<FilesApp />); await screen.findByTestId("files-list"); };

  it("Name: numbers by their value, and folders first both ways", async () => {
    await open();
    expect(names()).toEqual(["Work 9", "Work 10", "2.png", "11.png", "bill.pdf", "notes.txt", "README"]);
    press("Changed");
    press("Name");
    expect(names()).toEqual(["Work 9", "Work 10", "2.png", "11.png", "bill.pdf", "notes.txt", "README"]);
    press("Name");
    expect(names()).toEqual(["Work 10", "Work 9", "README", "notes.txt", "bill.pdf", "11.png", "2.png"]);
  });

  it("Size: by bytes, largest first, and equals by name", async () => {
    await open();
    press("Size");
    expect(names()).toEqual(["Work 9", "Work 10", "notes.txt", "11.png", "README", "bill.pdf", "2.png"]);
    press("Size");
    expect(names()).toEqual(["Work 9", "Work 10", "2.png", "bill.pdf", "11.png", "README", "notes.txt"]);
  });

  it("Changed: by the time itself, newest first, also within one day", async () => {
    await open();
    press("Changed");
    expect(names()).toEqual(["Work 10", "Work 9", "2.png", "notes.txt", "11.png", "README", "bill.pdf"]);
    press("Changed");
    expect(names()).toEqual(["Work 9", "Work 10", "bill.pdf", "README", "11.png", "notes.txt", "2.png"]);
  });

  it("Type: says the ending in capitals, Folder or File, and sorts by that", async () => {
    stubFetch([...DOWNLOADS, file(".profile", 1, "2026-09-01T10:00:00.000Z")]);
    window.localStorage.setItem("clawbox.files.showHidden", "1");
    await open();
    const types = () => screen.getAllByTestId("files-entry").map((el) => `${el.getAttribute("data-name")}: ${el.querySelector(".fl-type")!.textContent}`);
    press("Type");
    expect(types()).toEqual(["Work 9: Folder", "Work 10: Folder", ".profile: File", "README: File", "bill.pdf: PDF", "2.png: PNG", "11.png: PNG", "notes.txt: TXT"]);
    press("Type");
    expect(types()).toEqual(["Work 9: Folder", "Work 10: Folder", "notes.txt: TXT", "2.png: PNG", "11.png: PNG", "bill.pdf: PDF", ".profile: File", "README: File"]);
  });

  it("only the active header says its direction, and the keyboard presses it", async () => {
    const user = userEvent.setup();
    await open();
    const said = () => screen.getAllByRole("columnheader").map((h) => [h.getAttribute("aria-sort"), h.querySelector(".k-i")?.textContent ?? null]);
    const none = [null, null];
    expect(said()).toEqual([["ascending", "arrow_upward"], none, none, none]);
    within(column("Size")).getByRole("button").focus();
    await user.keyboard("{Enter}");
    expect(said()).toEqual([none, none, ["descending", "arrow_downward"], none]);
    await user.keyboard(" ");
    expect(said()).toEqual([none, none, ["ascending", "arrow_upward"], none]);
    await user.tab();
    await user.keyboard("{Enter}");
    expect(said()).toEqual([none, none, none, ["descending", "arrow_downward"]]);
  });

  it("goes by name while a narrow window hides the column it was sorted by", async () => {
    let resize: (width: number) => void = () => {};
    vi.stubGlobal("ResizeObserver", class {
      constructor(cb: ResizeObserverCallback) { resize = (width) => cb([{ contentRect: { width } } as ResizeObserverEntry], this as unknown as ResizeObserver); }
      observe() {}
      disconnect() {}
    });
    await open();
    press("Changed");
    const newest = names();
    act(() => resize(390));
    expect(column("Name")).toHaveAttribute("aria-sort", "ascending");
    expect(names()).toEqual(["Work 9", "Work 10", "2.png", "11.png", "bill.pdf", "notes.txt", "README"]);
    act(() => resize(1200));
    expect(column("Changed")).toHaveAttribute("aria-sort", "descending");
    expect(names()).toEqual(newest);
  });

  it("keeps what is chosen, and Shift-click runs through the order on screen", async () => {
    await open();
    fireEvent.click(screen.getByText("notes.txt"));
    press("Size");
    fireEvent.click(screen.getByText("README"), { shiftKey: true });
    const chosen = screen.getAllByTestId("files-entry").filter((el) => el.getAttribute("aria-selected") === "true").map((el) => el.getAttribute("data-name"));
    expect(chosen).toEqual(["notes.txt", "11.png", "README"]);
  });
});

describe("FilesApp — the status line", () => {
  it("counts through the dictionary and keeps the hidden count off a message", async () => {
    render(<FilesApp />);
    const status = await screen.findByTestId("files-status");
    await waitFor(() => expect(status).toHaveTextContent(t("files.items", { count: 2 })));
    expect(status.textContent).toContain(t("files.hiddenCount", { count: 1 }));
  });

  it("does not let an earlier success's clock wipe the error that replaced it", async () => {
    vi.useFakeTimers();
    render(<FilesApp />);
    await flush();

    const newFolder = async (answer: { ok: boolean; status: number; body: Record<string, unknown> }) => {
      fireEvent.click(screen.getByTitle(t("files.newFolder")));
      fireEvent.change(screen.getByPlaceholderText(t("files.folderName")), { target: { value: "x" } });
      nextWrite = answer;
      fireEvent.click(screen.getByRole("button", { name: t("files.create") }));
      await flush();
    };

    await newFolder({ ok: true, status: 200, body: { ok: true } });
    const status = screen.getByTestId("files-status");
    expect(status).toHaveTextContent("Folder created");
    // A message stands on its own — "Folder created · 1 hidden" was the count
    // of hidden entries riding along behind every transient line.
    expect(status.textContent).not.toContain("hidden");

    // The duplicate lands well inside the first message's 2 s clock.
    act(() => { vi.advanceTimersByTime(500); });
    await newFolder({ ok: false, status: 409, body: { error: "Already exists" } });
    expect(status).toHaveTextContent(t("files.nameTaken"));

    // The moment the earlier clock would have fired, and past it.
    act(() => { vi.advanceTimersByTime(2000); });
    expect(status).toHaveTextContent(t("files.nameTaken"));
  });

  it("drops a clockless message when the owner leaves the folder it answered", async () => {
    // Sweep FT-1: t("files.nameTaken") (no clock — the one message that
    // must outlast a success's 2 s) stayed in the bar through a double-click
    // into another folder, over a listing it said nothing about.
    render(<FilesApp />);
    const status = await screen.findByTestId("files-status");
    await waitFor(() => expect(status).toHaveTextContent(t("files.items", { count: 2 })));

    fireEvent.click(screen.getByTitle(t("files.newFolder")));
    fireEvent.change(screen.getByPlaceholderText(t("files.folderName")), { target: { value: "Projects" } });
    nextWrite = { ok: false, status: 409, body: { error: "Already exists" } };
    fireEvent.click(screen.getByRole("button", { name: t("files.create") }));
    await waitFor(() => expect(status).toHaveTextContent(t("files.nameTaken")));

    fireEvent.doubleClick(screen.getByTitle("Projects"));
    await waitFor(() => expect(screen.getByTestId("files-breadcrumbs")).toHaveTextContent("Projects"));
    await waitFor(() => expect(status).toHaveTextContent(t("files.items", { count: 2 })));
    expect(status.textContent).not.toContain(t("files.nameTaken"));
  });

  it("drops a clockless message when the owner presses Refresh on the folder it answered", async () => {
    // The same folder's reload keeps the line when an ACTION fired it; the
    // Refresh button is the owner asking for the listing again, and the
    // gesture a person reaches for to make a message go.
    render(<FilesApp />);
    const status = await screen.findByTestId("files-status");
    await waitFor(() => expect(status).toHaveTextContent(t("files.items", { count: 2 })));

    fireEvent.click(screen.getByTitle(t("files.newFolder")));
    fireEvent.change(screen.getByPlaceholderText(t("files.folderName")), { target: { value: "Projects" } });
    nextWrite = { ok: false, status: 409, body: { error: "Already exists" } };
    fireEvent.click(screen.getByRole("button", { name: t("files.create") }));
    await waitFor(() => expect(status).toHaveTextContent(t("files.nameTaken")));

    fireEvent.click(screen.getByTitle(t("files.refresh")));
    await waitFor(() => expect(status).toHaveTextContent(t("files.items", { count: 2 })));
    expect(status.textContent).not.toContain(t("files.nameTaken"));
  });

  it("says a search stopped early instead of calling every match it found a first page", async () => {
    render(<FilesApp />);
    await screen.findByTestId("files-app");
    const box = await screen.findByPlaceholderText(t("files.searchPlaceholder"));
    searchAnswer = {
      files: [{ name: "pad.ts", type: "file", size: 2, modified: ISO, path: "proj/src/pad.ts" }],
      search: "pad",
      truncated: true,
      stoppedBy: "scanned",
    };
    fireEvent.change(box, { target: { value: "pad" } });
    fireEvent.keyDown(box, { key: "Enter" });

    const note = await screen.findByTestId("files-search-stopped");
    expect(note).toBeInTheDocument();
    expect(screen.queryByText(new RegExp(t("files.searchTruncated", { count: 1 })))).toBeNull();
  });
});

describe("FilesApp — rename", () => {
  const openRename = async () => {
    render(<FilesApp />);
    const entry = await screen.findByText("notes.txt");
    fireEvent.contextMenu(entry, { clientX: 10, clientY: 10 });
    fireEvent.click(await screen.findByRole("menuitem", { name: t("files.rename") }));
    return screen.getByPlaceholderText(t("files.newName"));
  };

  it("refuses a path in the rename box — a rename may not move the file out of its folder", async () => {
    const box = await openRename();
    fireEvent.change(box, { target: { value: "../escape.txt" } });
    expect(screen.getByTestId("files-rename-invalid")).toBeInTheDocument();
    // The menu's own word is the button's too, so it is asked for in the question.
    const go = within(screen.getByRole("dialog")).getByRole("button", { name: t("files.rename") });
    expect(go).toBeDisabled();
    fireEvent.click(go);
    fireEvent.submit(box.closest("form")!);
    await flush();
    // Nothing was sent, and the dialog is still up with the typed name in it.
    expect(writes).toHaveLength(0);
    expect(screen.getByPlaceholderText(t("files.newName"))).toHaveValue("../escape.txt");
  });

  it("still renames to a plain name", async () => {
    const box = await openRename();
    fireEvent.change(box, { target: { value: "b.txt" } });
    expect(screen.queryByTestId("files-rename-invalid")).toBeNull();
    fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: t("files.rename") }));
    await waitFor(() => expect(writes).toHaveLength(1));
    expect(writes[0].method).toBe("PUT");
    expect(writes[0].body).toEqual({ newName: "b.txt" });
  });
});

// TASK-3907: what used to go wrong in silence, or say it for a moment.
describe("FilesApp — when the box does not play along", () => {
  /** One answer a request, by its address; what is not listed gets the home folder. */
  const answer = (by: (url: string, method: string, init?: RequestInit) => Promise<unknown> | unknown) => vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
    const said = await by(url, init?.method ?? "GET", init);
    return said ?? { ok: true, status: 200, statusText: "OK", json: async () => ({ files: HOME }), text: async () => "first line", headers: new Headers({ "X-File-Version": "v1" }) };
  }));
  const no = (status: number, error: string) => ({ ok: false, status, statusText: "", json: async () => ({ error }) });

  it("keeps the typed text on screen when a save is refused", async () => {
    answer((_url, method) => (method === "PUT" ? no(403, "Permission denied") : null));
    render(<FilesApp />);
    fireEvent.doubleClick(await screen.findByTitle("notes.txt"));
    const editor = await screen.findByRole("textbox", { name: "notes.txt" });
    fireEvent.change(editor, { target: { value: "an hour of writing" } });
    fireEvent.click(screen.getByRole("button", { name: t("files.save") }));
    expect(await screen.findByText(t("files.permissionDenied"))).toBeInTheDocument();
    expect(screen.getByRole("textbox", { name: "notes.txt" })).toHaveValue("an hour of writing");
  });

  // TASK-4061: the file changed after it was opened.
  describe("a save over a newer version", () => {
    let puts: Array<{ version: string | null; body: unknown }>;
    let onDisk: { text: string; version: string } | null;
    /** A box that keeps one file, as the routes do. */
    const box = () => {
      puts = [];
      onDisk = { text: "first line", version: "v1" };
      answer((url, method, init) => {
        if (method === "PUT") {
          const version = new URL(url, "http://box").searchParams.get("version");
          puts.push({ version, body: init?.body });
          if (version !== "*" && version !== onDisk?.version) return { ...no(409, "changed"), json: async () => ({ error: "changed", code: "changed" }) };
          const saved = { text: String(init?.body), version: `saved-${puts.length}` };
          onDisk = saved;
          return { ok: true, status: 200, json: async () => ({ ok: true, version: saved.version }) };
        }
        if (!url.startsWith("/setup-api/files/")) return null;
        if (!onDisk) return no(404, "Not found");
        const { text, version } = onDisk;
        return { ok: true, status: 200, text: async () => text, headers: new Headers({ "X-File-Version": version }) };
      });
    };
    const editor = () => screen.getByRole("textbox", { name: "notes.txt" });
    const write = (text: string) => {
      fireEvent.change(editor(), { target: { value: text } });
      fireEvent.click(screen.getByRole("button", { name: t("files.save") }));
    };
    const openFile = async () => {
      box();
      render(<FilesApp />);
      fireEvent.doubleClick(await screen.findByTitle("notes.txt"));
      await waitFor(() => expect(editor()).toHaveValue("first line"));
    };
    const press = (key: string) => fireEvent.click(screen.getByRole("button", { name: t(key) }));

    it("is a question, and the text typed is still there after it", async () => {
      await openFile();
      onDisk = { text: "newer line", version: "v2" };
      write("mine");
      expect(await screen.findByRole("alertdialog")).toHaveTextContent(t("files.changedAbout", { name: "notes.txt" }));
      fireEvent.click(within(screen.getByRole("alertdialog")).getByRole("button", { name: t("cancel") }));
      expect(editor()).toHaveValue("mine");
      expect(onDisk.text).toBe("newer line");
    });

    it("loads the new version and can bring the typed text back, to be saved over it", async () => {
      await openFile();
      onDisk = { text: "newer line", version: "v2" };
      write("mine");
      await screen.findByRole("alertdialog");
      press("files.loadNewVersion");
      await waitFor(() => expect(editor()).toHaveValue("newer line"));
      expect(screen.queryByRole("alertdialog")).toBeNull();
      // Closing now would lose what was typed: asked first.
      fireEvent.keyDown(screen.getByTestId("files-viewer"), { key: "Escape" });
      fireEvent.click(within(screen.getByRole("alertdialog")).getByRole("button", { name: t("cancel") }));
      press("files.bringBackMine");
      expect(editor()).toHaveValue("mine");
      press("files.save");
      await waitFor(() => expect(onDisk?.text).toBe("mine"));
      expect(screen.queryByRole("alertdialog")).toBeNull();
    });

    it("puts no new version under the question whether to close", async () => {
      await openFile();
      onDisk = { text: "newer line", version: "v2" };
      write("mine");
      await screen.findByRole("alertdialog");
      const real = fetch;
      let arrive = () => {};
      const late = new Promise<void>((go) => { arrive = go; });
      vi.stubGlobal("fetch", vi.fn(async (...args: Parameters<typeof fetch>) => { const said = await real(...args); await late; return said; }));
      press("files.loadNewVersion");
      let closed = false;
      act(() => { askUnsaved(document.body, () => { closed = true; }); });
      await act(async () => { arrive(); await new Promise((go) => setTimeout(go, 20)); });
      expect(screen.getByRole("alertdialog")).toHaveTextContent(t("files.unsavedAbout", { name: "notes.txt" }));
      expect(editor()).toHaveValue("mine");
      press("files.discard");
      expect(closed).toBe(true);
    });

    it("keeps what was typed through a second new version as well", async () => {
      await openFile();
      for (const [n, text] of ["first try", "second try"].entries()) {
        onDisk = { text: `newer ${n}`, version: `w${n}` };
        write(text);
        await screen.findByRole("alertdialog");
        press("files.loadNewVersion");
        await waitFor(() => expect(editor()).toHaveValue(`newer ${n}`));
      }
      press("files.bringBackMine");
      expect(editor()).toHaveValue("second try");
      press("files.bringBackMine");
      expect(editor()).toHaveValue("first try");
      press("files.bringBackMine");
      expect(editor()).toHaveValue("second try");
    });

    it("means only that one save with anyway: the one that waited behind it asks again", async () => {
      await openFile();
      onDisk = { text: "newer line", version: "v2" };
      write("mine");
      await screen.findByRole("alertdialog");
      press("files.saveMineAnyway");
      // The box has it; before its answer is read, someone writes again and Save is pressed again.
      expect(onDisk.text).toBe("mine");
      onDisk = { text: "newest line", version: "v3" };
      fireEvent.change(editor(), { target: { value: "mine, and more" } });
      fireEvent.keyDown(screen.getByTestId("files-viewer"), { key: "s", ctrlKey: true });
      expect(await screen.findByRole("alertdialog")).toHaveTextContent(t("files.changedAbout", { name: "notes.txt" }));
      expect(puts.map((p) => p.version)).toEqual(["v1", "*", "saved-2"]);
      expect(onDisk.text).toBe("newest line");
      expect(editor()).toHaveValue("mine, and more");
    });

    it("waits for the answer, however often Save was pressed", async () => {
      await openFile();
      onDisk = { text: "newer line", version: "v2" };
      write("mine");
      fireEvent.keyDown(screen.getByTestId("files-viewer"), { key: "s", ctrlKey: true });
      await screen.findByRole("alertdialog");
      await flush();
      expect(puts).toHaveLength(1);
    });

    it("keeps the text on screen when there is no new version to load", async () => {
      await openFile();
      onDisk = null;
      write("mine");
      await screen.findByRole("alertdialog");
      press("files.loadNewVersion");
      expect(await screen.findByText(t("files.gone"))).toBeInTheDocument();
      expect(screen.queryByRole("alertdialog")).toBeNull();
      expect(editor()).toHaveValue("mine");
    });

    it("saves mine anyway when told to; and a save after a save asks nothing", async () => {
      await openFile();
      onDisk = { text: "newer line", version: "v2" };
      write("mine");
      await screen.findByRole("alertdialog");
      press("files.saveMineAnyway");
      await waitFor(() => expect(onDisk?.text).toBe("mine"));
      await waitFor(() => expect(screen.getByText(t("files.saved"))).toBeInTheDocument());
      write("mine, twice");
      await waitFor(() => expect(onDisk?.text).toBe("mine, twice"));
      expect(screen.queryByRole("alertdialog")).toBeNull();
      expect(puts.map((p) => p.version)).toEqual(["v1", "*", "saved-2"]);
    });
  });

  it("goes on saying that files did not arrive, until it is read", async () => {
    answer((_url, method) => { if (method === "PUT") throw new TypeError("Failed to fetch"); return null; });
    render(<FilesApp />);
    const grid = await screen.findByTestId("files-grid");
    vi.useFakeTimers();
    fireEvent.drop(grid, { dataTransfer: { types: ["Files"], files: [new File(["x"], "a.txt")], getData: () => "", dropEffect: "" } });
    await flush(); await flush();
    const status = screen.getByTestId("files-status");
    expect(status).toHaveTextContent(t("files.uploadNone"));
    act(() => { vi.advanceTimersByTime(10_000); });
    expect(status).toHaveTextContent(t("files.uploadNone"));
    fireEvent.click(screen.getByRole("button", { name: t("files.dismiss") }));
    expect(status).toHaveTextContent(t("files.items", { count: 2 }));
  });

  it("tries the folder that did not open again, and offers the way back", async () => {
    let shut = true;
    answer((url) => (url.endsWith("dir=Projects") && shut ? no(500, "Failed to read directory") : null));
    render(<FilesApp />);
    fireEvent.doubleClick(await screen.findByTitle("Projects"));
    expect(await screen.findByText(t("files.cannotOpen"))).toBeInTheDocument();
    expect(screen.getByRole("button", { name: t("files.backTo", { folder: t("files.home") }) })).toBeInTheDocument();
    shut = false;
    fireEvent.click(screen.getByRole("button", { name: t("files.retry") }));
    await waitFor(() => expect(screen.getByTestId("files-breadcrumbs")).toHaveTextContent("Projects"));
  });

  it("shows the folder asked for last when the answers cross", async () => {
    let late: (value: unknown) => void = () => {};
    const listing = (name: string) => ({ ok: true, status: 200, statusText: "OK", json: async () => ({ files: [{ name, type: "file", size: 1, modified: ISO }] }) });
    answer((url) => (url.endsWith("dir=Documents") ? new Promise((done) => { late = done; }) : url.endsWith("dir=Downloads") ? listing("new.zip") : null));
    render(<FilesApp />);
    await screen.findByTestId("files-grid");
    fireEvent.click(screen.getByRole("button", { name: t("files.documents") }));
    fireEvent.click(screen.getByRole("button", { name: t("files.downloads") }));
    expect(await screen.findByTitle("new.zip")).toBeInTheDocument();
    await act(async () => { late(listing("old.pdf")); await Promise.resolve(); });
    await flush();
    expect(screen.getByTitle("new.zip")).toBeInTheDocument();
    expect(screen.queryByTitle("old.pdf")).toBeNull();
  });

  it("still goes to the folder asked for when another window's change is read meanwhile", async () => {
    const late: Array<(value: unknown) => void> = [];
    const listing = (name: string) => ({ ok: true, status: 200, statusText: "OK", json: async () => ({ files: [{ name, type: "file", size: 1, modified: ISO }] }) });
    answer((url) => (url.endsWith("dir=Downloads") ? new Promise((done) => { late.push(done); }) : null));
    render(<FilesApp />);
    await screen.findByTestId("files-grid");
    fireEvent.click(screen.getByRole("button", { name: t("files.downloads") }));
    act(() => { window.dispatchEvent(new CustomEvent("clawbox:files-changed", { detail: { source: "another window" } })); });
    await flush();
    await act(async () => { late.forEach((done) => done(listing("new.zip"))); await Promise.resolve(); });
    expect(await screen.findByTitle("new.zip")).toBeInTheDocument();
    expect(screen.getByTestId("files-breadcrumbs")).toHaveTextContent(t("files.downloads"));
  });

  it("sends one save at a time, however often the shortcut is pressed, and what was typed since after it", async () => {
    const puts: unknown[] = [];
    let done: (value: unknown) => void = () => {};
    answer((_url, method, init) => { if (method !== "PUT") return null; puts.push(init?.body); return new Promise((resolve) => { done = resolve; }); });
    render(<FilesApp />);
    fireEvent.doubleClick(await screen.findByTitle("notes.txt"));
    const editor = await screen.findByRole("textbox", { name: "notes.txt" });
    fireEvent.change(editor, { target: { value: "A" } });
    fireEvent.keyDown(screen.getByTestId("files-viewer"), { key: "s", ctrlKey: true });
    fireEvent.change(editor, { target: { value: "AB" } });
    fireEvent.keyDown(screen.getByTestId("files-viewer"), { key: "s", ctrlKey: true });
    expect(puts).toEqual(["A"]);
    await act(async () => { done({ ok: true, status: 200, json: async () => ({}) }); });
    await flush();
    expect(puts).toEqual(["A", "AB"]);
    await act(async () => { done({ ok: true, status: 200, json: async () => ({}) }); });
    await flush();
    expect(puts).toHaveLength(2);
  });

  it("sends nothing more once the editor was closed over unsaved text", async () => {
    const puts: unknown[] = [];
    let done: (value: unknown) => void = () => {};
    answer((_url, method, init) => { if (method !== "PUT") return null; puts.push(init?.body); return new Promise((resolve) => { done = resolve; }); });
    render(<FilesApp />);
    fireEvent.doubleClick(await screen.findByTitle("notes.txt"));
    const editor = await screen.findByRole("textbox", { name: "notes.txt" });
    fireEvent.change(editor, { target: { value: "A" } });
    fireEvent.keyDown(screen.getByTestId("files-viewer"), { key: "s", ctrlKey: true });
    fireEvent.change(editor, { target: { value: "AB" } });
    fireEvent.keyDown(screen.getByTestId("files-viewer"), { key: "s", ctrlKey: true });
    fireEvent.change(editor, { target: { value: "ABC" } });
    fireEvent.keyDown(screen.getByTestId("files-viewer"), { key: "Escape" });
    fireEvent.click(screen.getByRole("button", { name: t("files.discard") }));
    await act(async () => { done({ ok: true, status: 200, json: async () => ({}) }); });
    await flush();
    expect(puts).toEqual(["A"]);
  });

  it("sends nothing more once another person has signed in on this browser", async () => {
    const puts: unknown[] = [];
    let done: (value: unknown) => void = () => {};
    answer((_url, method, init) => { if (method !== "PUT") return null; puts.push(init?.body); return new Promise((resolve) => { done = resolve; }); });
    render(<FilesApp />);
    fireEvent.doubleClick(await screen.findByTitle("notes.txt"));
    const editor = await screen.findByRole("textbox", { name: "notes.txt" });
    fireEvent.change(editor, { target: { value: "A" } });
    fireEvent.keyDown(screen.getByTestId("files-viewer"), { key: "s", ctrlKey: true });
    fireEvent.change(editor, { target: { value: "AB" } });
    fireEvent.keyDown(screen.getByTestId("files-viewer"), { key: "s", ctrlKey: true });
    act(() => { window.dispatchEvent(new Event("clawbox:session-switch")); });
    await act(async () => { done({ ok: true, status: 200, json: async () => ({}) }); });
    await flush();
    expect(puts).toEqual(["A"]);
  });

  it("sends the text of a second press when it was asked for, not what was typed since; and the same text again when the first try failed", async () => {
    const puts: unknown[] = [];
    let done: (value: unknown) => void = () => {};
    answer((_url, method, init) => { if (method !== "PUT") return null; puts.push(init?.body); return new Promise((resolve) => { done = resolve; }); });
    render(<FilesApp />);
    fireEvent.doubleClick(await screen.findByTitle("notes.txt"));
    const editor = await screen.findByRole("textbox", { name: "notes.txt" });
    const press = () => fireEvent.keyDown(screen.getByTestId("files-viewer"), { key: "s", ctrlKey: true });
    const settle = async (ok: boolean) => { await act(async () => { done({ ok, status: ok ? 200 : 503, json: async () => ({}) }); }); await flush(); };
    fireEvent.change(editor, { target: { value: "A" } });
    press(); press();
    await settle(false);
    expect(puts).toEqual(["A", "A"]);
    fireEvent.change(editor, { target: { value: "AB" } });
    press();
    fireEvent.change(editor, { target: { value: "ABC" } });
    await settle(true);
    await settle(true);
    expect(puts).toEqual(["A", "A", "AB"]);
  });

  it("goes on asking about what was typed after the save that has just landed", async () => {
    let done: (value: unknown) => void = () => {};
    answer((_url, method) => (method === "PUT" ? new Promise((resolve) => { done = resolve; }) : null));
    render(<FilesApp />);
    fireEvent.doubleClick(await screen.findByTitle("notes.txt"));
    const editor = await screen.findByRole("textbox", { name: "notes.txt" });
    fireEvent.change(editor, { target: { value: "A" } });
    fireEvent.click(screen.getByRole("button", { name: t("files.save") }));
    fireEvent.change(editor, { target: { value: "AB" } });
    fireEvent.keyDown(screen.getByTestId("files-viewer"), { key: "Escape" });
    expect(screen.getByRole("alertdialog")).toBeInTheDocument();
    await act(async () => { done({ ok: true, status: 200, json: async () => ({}) }); });
    await flush();
    expect(screen.getByRole("alertdialog")).toBeInTheDocument();
  });

  it("says so when a new folder is never answered", async () => {
    answer((_url, method) => { if (method === "POST") throw new TypeError("Failed to fetch"); return null; });
    render(<FilesApp />);
    await screen.findByTestId("files-grid");
    fireEvent.click(screen.getByTitle(t("files.newFolder")));
    fireEvent.change(screen.getByPlaceholderText(t("files.folderName")), { target: { value: "x" } });
    fireEvent.click(screen.getByRole("button", { name: t("files.create") }));
    await waitFor(() => expect(screen.getByTestId("files-status")).toHaveTextContent(t("files.noAnswer")));
  });

  it("opens the way it was left: as a list", async () => {
    const { unmount } = render(<FilesApp />);
    fireEvent.click(await screen.findByTitle(t("files.switchToList")));
    unmount();
    render(<FilesApp />);
    expect(await screen.findByTestId("files-list")).toBeInTheDocument();
  });

  it("leaves Upload where it is when one file is clicked in a narrow window", async () => {
    stubWindowWidth(507);
    render(<FilesApp />);
    fireEvent.click(await screen.findByTitle("notes.txt"));
    expect(await screen.findByTestId("files-detail")).toHaveTextContent("notes.txt");
    expect(screen.getByTestId("files-upload")).toBeEnabled();
    expect(screen.getByTestId("files-select-all")).toBeEnabled();
  });

  it("keeps the field in sight while it filters, when the window gets narrow", async () => {
    let measure: (width: number) => void = () => {};
    class RO {
      constructor(cb: ResizeObserverCallback) { measure = (width) => cb([{ contentRect: { width } } as ResizeObserverEntry], this as unknown as ResizeObserver); }
      observe() { measure(1000); }
      unobserve() {}
      disconnect() {}
    }
    vi.stubGlobal("ResizeObserver", RO);
    render(<FilesApp />);
    await screen.findByTestId("files-grid");
    fireEvent.change(screen.getByRole("searchbox"), { target: { value: "notes" } });
    act(() => measure(400));
    expect(screen.getByTestId("files-app")).toHaveAttribute("data-narrow");
    expect(screen.getByRole("searchbox")).toHaveValue("notes");
    // And the glyph takes it away again, with what it filtered.
    fireEvent.click(screen.getByRole("button", { name: t("files.search") }));
    expect(screen.queryByRole("searchbox")).toBeNull();
    expect(screen.queryByText(t("files.onlyHere"))).toBeNull();
  });

  it("does not tell a second user how much room the whole box has", async () => {
    const free = t("files.freeSpace", { size: "" }).trim();
    stubWindowWidth(507);
    const { unmount } = render(<FilesApp />);
    await screen.findByTestId("files-grid");
    expect(document.body.textContent).toContain(free);
    unmount();
    answer(() => ({ ok: true, status: 200, statusText: "OK", json: async () => ({ view: "member", files: HOME, availableSpace: 1e9 }) }));
    render(<FilesApp />);
    await screen.findByTestId("files-grid");
    expect(document.body.textContent).not.toContain(free);
  });

  it("does not tell a second user that in the details of a wide window either", async () => {
    stubWindowWidth(1200);
    const { unmount } = render(<FilesApp />);
    expect(await screen.findByTestId("files-detail")).toHaveTextContent(t("files.free"));
    unmount();
    answer(() => ({ ok: true, status: 200, statusText: "OK", json: async () => ({ view: "member", files: HOME, availableSpace: 1e9 }) }));
    render(<FilesApp />);
    expect(await screen.findByTestId("files-detail")).not.toHaveTextContent(t("files.free"));
  });
});
