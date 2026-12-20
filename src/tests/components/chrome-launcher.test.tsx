import { afterEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor, within } from "@/tests/helpers/test-utils";
import ChromeLauncher from "@/components/ChromeLauncher";
import { DESKTOP_LAYERS } from "@/lib/window-snap";
import { setDeskScreens } from "@/lib/desktop-screens";
import { KIOSK_BAR_VAR } from "@/lib/kiosk-bar-inset";
import { setTrialBannerInset } from "@/lib/trial-banner";
import { OPEN_APP_EVENT, type OpenAppDetail } from "@/lib/ui-events";
import { openInKiosk } from "@/lib/kiosk-tabs-client";

vi.mock("@/lib/i18n", async () => {
  const { desktopTranslations } = await import("@/lib/desktop-translations");
  return { useT: () => ({ t: (key: string) => desktopTranslations.en[key] ?? key }) };
});

vi.mock("@/lib/kiosk-tabs-client", () => ({ openInKiosk: vi.fn() }));

afterEach(() => {
  vi.unstubAllGlobals();
  vi.mocked(openInKiosk).mockClear();
});

/**
 * The launcher is a MODAL — a full-screen backdrop with a grid on top — and it
 * has to behave like one: above everything else on the desktop, dismissed by
 * Escape wherever the focus went, and out of the way once its action is done.
 */

function apps(n: number) {
  return Array.from({ length: n }, (_, i) => ({
    id: `app-${i}`,
    name: `App ${i}`,
    color: "#f97316",
    icon: <span>{`A${i}`}</span>,
  }));
}

function launcher(overrides: Partial<React.ComponentProps<typeof ChromeLauncher>> = {}) {
  const props = {
    apps: apps(9),
    isOpen: true,
    onClose: vi.fn(),
    onAppClick: vi.fn(),
    ...overrides,
  };
  return { ...render(<ChromeLauncher {...props} />), props };
}

describe("ChromeLauncher", () => {
  it("opens above the chat instead of behind it", () => {
    // At 9998/9999 against the chat's 10010 the chat painted over the grid:
    // nine of twelve tiles were unclickable and a click on one landed in the
    // chat's composer.
    launcher();
    const panel = Number(screen.getByTestId("app-launcher").style.zIndex);
    const backdrop = Number(screen.getByTestId("app-launcher-backdrop").style.zIndex);
    expect(backdrop).toBeGreaterThan(DESKTOP_LAYERS.chat);
    expect(panel).toBeGreaterThan(backdrop);
  });

  it("closes on Escape when the focus has left the panel", async () => {
    // The key handler used to ride on the panel div, so as soon as a tile's
    // context menu or an action took the focus away, Escape did nothing and the
    // only way out was to find the backdrop and click it.
    const { props } = launcher();
    document.body.focus();
    fireEvent.keyDown(window, { key: "Escape" });
    await waitFor(() => expect(props.onClose).toHaveBeenCalled());
  });

  it("closes ONCE for one Escape with the focus inside the panel", async () => {
    // Two handlers answered the same key: the panel's own onKeyDown and the
    // window listener. Both called handleClose, so one Escape armed two 200ms
    // timers and fired onClose twice — the desktop closed the launcher and
    // then whatever it had put in its place.
    vi.useFakeTimers();
    try {
      const { props } = launcher();
      fireEvent.keyDown(screen.getByTestId("app-launcher"), { key: "Escape" });
      act(() => { vi.advanceTimersByTime(400); });
      expect(props.onClose).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("leaves the launcher open when Escape dismisses a tile's context menu", async () => {
    // The panel branch knew nothing about the open menu, so Escape over one
    // took the whole launcher down with it.
    vi.useFakeTimers();
    try {
      const { props } = launcher({ onAddToDesktop: vi.fn() });
      fireEvent.contextMenu(screen.getByText("App 0"));
      expect(screen.getByText("Add to desktop")).toBeInTheDocument();
      fireEvent.keyDown(screen.getByTestId("app-launcher"), { key: "Escape" });
      act(() => { vi.advanceTimersByTime(400); });
      expect(screen.queryByText("Add to desktop")).toBeNull();
      expect(props.onClose).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("closes itself after Add to desktop, which happens behind it", async () => {
    const onAddToDesktop = vi.fn();
    const { props } = launcher({ onAddToDesktop });
    fireEvent.contextMenu(screen.getByText("App 0"));
    fireEvent.click(screen.getByText("Add to desktop"));
    expect(onAddToDesktop).toHaveBeenCalledWith("app-0");
    await waitFor(() => expect(props.onClose).toHaveBeenCalled());
  });

  it("stays within the room above the shelf and scrolls under its search bar", () => {
    // The panel grew with its result groups and, on a short screen, pushed the
    // search box off the top.
    const box = () => screen.getByTestId("app-launcher").firstElementChild as HTMLElement;
    const { unmount } = launcher();
    expect(box().style.maxHeight).toBe("calc(100dvh - 56px)");
    // Up and down only, and a tile that focus scrolls to stops below the bar.
    expect(box()).toHaveClass("overflow-y-auto", "overflow-x-hidden", "scroll-pt-[72px]");
    expect(box().firstElementChild).toHaveClass("sticky", "top-0");
    expect(box().firstElementChild).toContainElement(screen.getByPlaceholderText(/^Search apps/));
    unmount();

    // The kiosk bar and a trial banner, fixed over the top, take their room too.
    document.documentElement.style.setProperty(KIOSK_BAR_VAR, "40px");
    setTrialBannerInset(32);
    try {
      const strips = launcher();
      expect(box().style.maxHeight).toBe(`calc(100dvh - ${56 + 40 + 32}px)`);
      strips.unmount();
    } finally {
      document.documentElement.style.removeProperty(KIOSK_BAR_VAR);
      setTrialBannerInset(0);
    }

    // Spread over two monitors: the room on the MAIN one, above its shelf.
    const vh = window.innerHeight;
    setDeskScreens([
      { id: "top", label: "Top", main: false, x: 0, y: 0, width: 1024, height: 100 },
      { id: "main", label: "Main", main: true, x: 0, y: 100, width: 1024, height: vh - 200 },
    ]);
    try {
      launcher();
      expect(box().style.maxHeight).toBe(`calc(100dvh - ${56 + 100 + 100}px)`);
    } finally {
      act(() => setDeskScreens(null));
    }
  });

  it("pages the grid with the wheel only while the panel has nothing to scroll", () => {
    launcher();
    const box = screen.getByTestId("app-launcher").firstElementChild as HTMLElement;
    const grid = screen.getByRole("group", { name: "Apps" });
    const current = () => screen.getAllByRole("button", { name: /^Page \d$/ }).findIndex((d) => d.getAttribute("aria-current") === "true");
    // A short screen: the wheel scrolls the panel and leaves the page alone.
    Object.defineProperty(box, "scrollHeight", { configurable: true, value: 600 });
    Object.defineProperty(box, "clientHeight", { configurable: true, value: 300 });
    fireEvent.wheel(grid, { deltaY: 100 });
    expect(current()).toBe(0);
    // Room for all of it: the wheel pages, as before.
    Object.defineProperty(box, "scrollHeight", { configurable: true, value: 300 });
    fireEvent.wheel(grid, { deltaY: 100 });
    expect(current()).toBe(1);
  });

  it("names its page dots, which have no text of their own", () => {
    launcher();
    const dots = screen.getAllByRole("button", { name: /^Page \d$/ });
    expect(dots.length).toBeGreaterThan(1);
    expect(dots[0]).toHaveAttribute("aria-current", "true");
    expect(dots[1]).not.toHaveAttribute("aria-current");
  });
});

/**
 * One search box, three groups: apps by name (instant), files by name and
 * documents by content (from the box). A group the box cannot answer is left
 * out without a word — an OpenClaw box refuses the content search with 409.
 */
describe("ChromeLauncher search", () => {
  const FILES = {
    files: [
      { name: "lease.pdf", type: "file", size: 2048, modified: "2026-01-02T00:00:00.000Z", path: "Documents/contracts/lease.pdf" },
      { name: "leases", type: "directory", size: null, modified: "2026-01-02T00:00:00.000Z", path: "Documents/leases" },
    ],
    search: "lease",
    truncated: false,
    stoppedBy: null,
  };
  const DOCUMENTS = {
    results: [
      { path: "Documents/contracts/lease.pdf", snippet: "Acme Ltd lets the unit to Globex Corp", score: 0.9 },
      { path: "Documents/contracts/lease.pdf", snippet: "the second passage of the same lease", score: 0.8 },
    ],
  };

  type Answer = { status: number; body: unknown };
  const ok = (body: unknown): Answer => ({ status: 200, body });

  /** fetch, answered per URL (a promise is an answer still on its way); anything unexpected is a 404. */
  function mockBox(answers: { files?: Answer | Promise<Answer>; documents?: Answer | Promise<Answer>; sources?: Answer; resolve?: Answer; folder?: Answer }) {
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      let answer: Answer | Promise<Answer> | undefined;
      if (url.startsWith("/setup-api/files?dir=&search=")) answer = answers.files;
      else if (url.startsWith("/setup-api/clawkeep/memory/search?")) answer = answers.documents;
      else if (url === "/setup-api/clawkeep/memory/sources") answer = answers.sources;
      else if (url === "/setup-api/files?dir=" && init?.method === "POST") answer = answers.resolve;
      else if (url.startsWith("/setup-api/files?dir=")) answer = answers.folder;
      const { status, body } = (await answer) ?? { status: 404, body: { error: "Not found" } };
      return { ok: status >= 200 && status < 300, status, json: async () => body } as Response;
    });
    vi.stubGlobal("fetch", fetchMock);
    return fetchMock;
  }

  function searchApps() {
    return [
      { id: "lease-tracker", name: "Lease Tracker", color: "#0ea5e9", icon: <span /> },
      { id: "terminal", name: "Terminal", color: "#111827", icon: <span /> },
    ];
  }

  function openedApps() {
    const opened: OpenAppDetail[] = [];
    const listener = (e: Event) => opened.push((e as CustomEvent<OpenAppDetail>).detail);
    window.addEventListener(OPEN_APP_EVENT, listener);
    return { opened, stop: () => window.removeEventListener(OPEN_APP_EVENT, listener) };
  }

  const type = (value: string) => fireEvent.change(screen.getByPlaceholderText(/^Search apps/), { target: { value } });

  it("lists apps, files and documents for one query, asking the box once it pauses", async () => {
    const fetchMock = mockBox({ files: ok(FILES), documents: ok(DOCUMENTS) });
    launcher({ apps: searchApps() });
    expect(fetchMock).not.toHaveBeenCalled();

    type("le");
    type("lease");

    const apps = screen.getByRole("group", { name: "Apps" });
    expect(within(apps).getByRole("button", { name: /Lease Tracker/ })).toBeInTheDocument();
    expect(within(apps).queryByRole("button", { name: /Terminal/ })).toBeNull();

    const files = await screen.findByRole("group", { name: "Files" });
    expect(within(files).getByRole("button", { name: /lease\.pdf/ })).toBeInTheDocument();
    expect(within(files).getByRole("button", { name: /leases/ })).toBeInTheDocument();
    const documents = await screen.findByRole("group", { name: "Documents" });
    // Two passages of one file are one row.
    expect(within(documents).getAllByRole("button")).toHaveLength(1);
    expect(within(documents).getByText("Acme Ltd lets the unit to Globex Corp")).toBeInTheDocument();

    // The typing paused once, at "lease": one request per group, none for "le".
    const urls = fetchMock.mock.calls.map(([input]) => String(input));
    expect(urls).toEqual(expect.arrayContaining([
      "/setup-api/files?dir=&search=lease",
      "/setup-api/clawkeep/memory/search?q=lease&limit=5",
    ]));
    expect(urls).toHaveLength(2);
  });

  it("shows apps and files without a word about documents on a box that answers 409 edition", async () => {
    const fetchMock = mockBox({
      files: ok(FILES),
      documents: { status: 409, body: { error: "This box's memory index belongs to OpenClaw; ClawBox does not search it.", code: "edition" } },
    });
    launcher({ apps: searchApps() });
    type("lease");

    const files = await screen.findByRole("group", { name: "Files" });
    expect(within(files).getAllByRole("button")).toHaveLength(2);
    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith("/setup-api/clawkeep/memory/search?q=lease&limit=5", expect.anything()));
    await act(async () => {});
    expect(screen.getByRole("group", { name: "Apps" })).toBeInTheDocument();
    expect(screen.queryByRole("group", { name: "Documents" })).toBeNull();
    expect(screen.queryByText(/OpenClaw/)).toBeNull();
  });

  it("opens the first app on Enter", async () => {
    mockBox({ files: ok(FILES), documents: ok(DOCUMENTS) });
    const { props } = launcher({ apps: searchApps() });
    type("lease");
    fireEvent.keyDown(screen.getByPlaceholderText(/^Search apps/), { key: "Enter" });
    await waitFor(() => expect(props.onAppClick).toHaveBeenCalledWith("lease-tracker"));
    expect(openInKiosk).not.toHaveBeenCalled();
  });

  it("asks the box nothing more once a pick has started closing the launcher", async () => {
    // Enter on an app inside the typing pause: that query's file and document
    // searches are not sent during the close.
    const fetchMock = mockBox({ files: ok(FILES), documents: ok(DOCUMENTS) });
    const { props } = launcher({ apps: searchApps() });
    type("lease");
    fireEvent.keyDown(screen.getByPlaceholderText(/^Search apps/), { key: "Enter" });
    await act(async () => { await new Promise((done) => setTimeout(done, 450)); });
    expect(props.onAppClick).toHaveBeenCalledWith("lease-tracker");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("opens the first file's folder on Enter when no app matches", async () => {
    mockBox({ files: ok(FILES), documents: ok(DOCUMENTS) });
    const { opened, stop } = openedApps();
    try {
      const { props } = launcher({ apps: searchApps() });
      type("lease.pdf");
      await screen.findByRole("group", { name: "Files" });
      fireEvent.keyDown(screen.getByPlaceholderText(/^Search apps/), { key: "Enter" });
      await waitFor(() => expect(opened).toEqual([{ appId: "files", forceNew: true, meta: { path: "Documents/contracts" } }]));
      expect(props.onClose).toHaveBeenCalled();
      expect(props.onAppClick).not.toHaveBeenCalled();
      expect(openInKiosk).not.toHaveBeenCalled();
    } finally {
      stop();
    }
  });

  it("searches the store on Enter only once the box has found nothing", async () => {
    let documentsAnswer: (a: Answer) => void = () => {};
    const fetchMock = mockBox({
      files: ok({ ...FILES, files: [] }),
      documents: new Promise<Answer>((done) => { documentsAnswer = done; }),
    });
    launcher({ apps: searchApps() });
    type("weather");
    const input = screen.getByPlaceholderText(/^Search apps/);
    // Typed ahead of the file search's answer: nothing yet.
    fireEvent.keyDown(input, { key: "Enter" });
    expect(openInKiosk).not.toHaveBeenCalled();
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
    await act(async () => {});
    // Files found nothing, Documents has not answered: still nothing.
    fireEvent.keyDown(input, { key: "Enter" });
    expect(openInKiosk).not.toHaveBeenCalled();
    await act(async () => { documentsAnswer(ok({ results: [] })); });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(openInKiosk).toHaveBeenCalledWith("https://clawbox.com/store?q=weather");
  });

  it("does not search the store on Enter when Files stopped at its scan cap", async () => {
    const fetchMock = mockBox({
      files: ok({ ...FILES, files: [], truncated: true, stoppedBy: "scanned" }),
      documents: ok({ results: [] }),
    });
    launcher({ apps: searchApps() });
    type("weather");
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
    await act(async () => {});
    fireEvent.keyDown(screen.getByPlaceholderText(/^Search apps/), { key: "Enter" });
    await act(async () => {});
    expect(openInKiosk).not.toHaveBeenCalled();
  });

  it("does not open an older query's file on Enter", async () => {
    mockBox({ files: ok(FILES), documents: ok(DOCUMENTS) });
    const { opened, stop } = openedApps();
    try {
      const { props } = launcher({ apps: searchApps() });
      type("lease.pdf");
      await screen.findByRole("group", { name: "Files" });
      // A new query, Enter before its search has even started: the old rows
      // stay on screen, and Enter opens none of them.
      type("weather");
      fireEvent.keyDown(screen.getByPlaceholderText(/^Search apps/), { key: "Enter" });
      expect(screen.getByRole("group", { name: "Files" })).toBeInTheDocument();
      await act(async () => { await new Promise((done) => setTimeout(done, 250)); });
      expect(opened).toEqual([]);
      expect(props.onClose).not.toHaveBeenCalled();
      expect(openInKiosk).not.toHaveBeenCalled();
    } finally {
      stop();
    }
  });

  it("does not open a document on Enter before Files has answered, then opens the file first", async () => {
    let filesAnswer: (a: Answer) => void = () => {};
    const fetchMock = mockBox({
      files: new Promise<Answer>((done) => { filesAnswer = done; }),
      documents: ok(DOCUMENTS),
      sources: ok({ paths: ["/data/Documents"] }),
      resolve: ok({ relPath: "Documents/contracts" }),
      folder: ok({ files: [] }),
    });
    const { opened, stop } = openedApps();
    try {
      const { props } = launcher({ apps: searchApps() });
      type("lease.pdf");
      await screen.findByRole("group", { name: "Documents" });
      const input = screen.getByPlaceholderText(/^Search apps/);
      fireEvent.keyDown(input, { key: "Enter" });
      await act(async () => { await new Promise((done) => setTimeout(done, 250)); });
      expect(opened).toEqual([]);
      expect(props.onClose).not.toHaveBeenCalled();

      await act(async () => { filesAnswer(ok(FILES)); });
      await screen.findByRole("group", { name: "Files" });
      fireEvent.keyDown(input, { key: "Enter" });
      await waitFor(() => expect(opened).toEqual([{ appId: "files", forceNew: true, meta: { path: "Documents/contracts" } }]));
      // The file's row, not the document's: no folder had to be looked up.
      expect(fetchMock.mock.calls.some(([, init]) => init?.method === "POST")).toBe(false);
    } finally {
      stop();
    }
  });

  it("opens a file hit at its folder, and a folder hit at itself, in a Files window of its own", async () => {
    mockBox({ files: ok(FILES), documents: ok(DOCUMENTS) });
    const { opened, stop } = openedApps();
    try {
      launcher({ apps: searchApps() });
      type("lease");
      const files = await screen.findByRole("group", { name: "Files" });
      fireEvent.click(within(files).getByRole("button", { name: /lease\.pdf/ }));
      await waitFor(() => expect(opened).toEqual([{ appId: "files", forceNew: true, meta: { path: "Documents/contracts" } }]));
      fireEvent.click(within(files).getByRole("button", { name: /leases/ }));
      await waitFor(() => expect(opened[1]).toEqual({ appId: "files", forceNew: true, meta: { path: "Documents/leases" } }));
    } finally {
      stop();
    }
  });

  it("opens a document at its folder in Files, and Memory Shard when the folder is not there", async () => {
    const fetchMock = mockBox({
      files: ok({ ...FILES, files: [] }),
      documents: ok(DOCUMENTS),
      sources: ok({ paths: ["/data/Work", "/data/Documents/"] }),
      resolve: ok({ relPath: "Documents/contracts" }),
      folder: ok({ files: [] }),
    });
    const { opened, stop } = openedApps();
    try {
      const first = launcher({ apps: searchApps() });
      type("globex");
      const documents = await screen.findByRole("group", { name: "Documents" });
      fireEvent.click(within(documents).getByRole("button"));
      await waitFor(() => expect(opened).toEqual([{ appId: "files", forceNew: true, meta: { path: "Documents/contracts" } }]));
      const resolve = fetchMock.mock.calls.find(([, init]) => init?.method === "POST");
      // The indexed folder the name stands for, not whatever Files has under that name.
      expect(JSON.parse(String(resolve?.[1]?.body))).toEqual({ action: "resolve", filePath: "/data/Documents/contracts" });
      expect(first.props.onAppClick).not.toHaveBeenCalled();
      first.unmount();

      mockBox({ files: ok({ ...FILES, files: [] }), documents: ok(DOCUMENTS), sources: ok({ paths: ["/data/Documents"] }), resolve: ok({ relPath: "Documents/contracts" }), folder: { status: 404, body: { error: "Directory not found" } } });
      const second = launcher({ apps: searchApps() });
      type("globex");
      fireEvent.click(within(await screen.findByRole("group", { name: "Documents" })).getByRole("button"));
      await waitFor(() => expect(second.props.onAppClick).toHaveBeenCalledWith("memory-shard"));
      expect(opened).toHaveLength(1);
      second.unmount();

      // Two indexed folders of that name: which one is not known, so Memory Shard.
      const third = mockBox({ files: ok({ ...FILES, files: [] }), documents: ok(DOCUMENTS), sources: ok({ paths: ["/data/Documents", "/mnt/usb/Documents"] }), resolve: ok({ relPath: "Documents/contracts" }), folder: ok({ files: [] }) });
      const thirdLauncher = launcher({ apps: searchApps() });
      type("globex");
      fireEvent.click(within(await screen.findByRole("group", { name: "Documents" })).getByRole("button"));
      await waitFor(() => expect(thirdLauncher.props.onAppClick).toHaveBeenCalledWith("memory-shard"));
      expect(third.mock.calls.some(([, init]) => init?.method === "POST")).toBe(false);
      expect(opened).toHaveLength(1);
    } finally {
      stop();
    }
  });
});
