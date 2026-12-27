import type { ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, waitFor, act } from "@/tests/helpers/test-utils";
import VNCApp, { type VNCHandle } from "@/components/VNCApp";
import { createRef, StrictMode } from "react";
import { getTrackedVncKey } from "@/lib/vnc-keys";
import { SETUP_AUTH_EXPIRED_MESSAGE } from "@/lib/fetch-setup-json";

type RfbListener = (event?: Event | CustomEvent) => void;

class MockRFB {
  target: HTMLElement;
  canvas: HTMLCanvasElement;
  listeners = new Map<string, RfbListener[]>();
  // The real viewer takes its picture out of the window at once (rfb.js, _disconnect).
  disconnect = vi.fn(() => { this.canvas.parentElement?.remove(); });
  sendKey = vi.fn();
  focus = vi.fn(() => {
    this.canvas.focus();
  });
  blur = vi.fn(() => {
    this.canvas.blur();
  });
  addEventListener = vi.fn((type: string, listener: RfbListener) => {
    const next = this.listeners.get(type) ?? [];
    next.push(listener);
    this.listeners.set(type, next);
  });
  removeEventListener = vi.fn((type: string, listener: RfbListener) => {
    const current = this.listeners.get(type) ?? [];
    this.listeners.set(type, current.filter((entry) => entry !== listener));
  });
  scaleViewport = false;
  resizeSession = false;
  clipViewport = false;
  showDotCursor = false;
  focusOnClick = true;
  qualityLevel = 0;
  compressionLevel = 0;

  constructor(target: HTMLElement) {
    this.target = target;
    const screen = document.createElement("div");
    this.canvas = document.createElement("canvas");
    this.canvas.tabIndex = -1;
    screen.appendChild(this.canvas);
    target.appendChild(screen);
    mockRfbInstances.push(this);
  }

  emit(type: string, detail?: unknown) {
    const event = new CustomEvent(type, { detail });
    for (const listener of this.listeners.get(type) ?? []) {
      listener(event);
    }
  }
}

const mockRfbInstances: MockRFB[] = [];

vi.mock("@/lib/i18n", () => ({
  useT: () => ({
    t: (key: string) => key,
  }),
  I18nProvider: ({ children }: { children: ReactNode }) => <>{children}</>,
}));

vi.mock("@novnc/novnc", () => ({
  default: MockRFB,
}));

/** Held back by a test that needs the viewer to load slowly. */
let viewerLoaded: Promise<void> = Promise.resolve();
vi.mock("@/components/remote-screen/viewer", () => ({
  loadViewer: async () => { await viewerLoaded; return MockRFB; },
}));

describe("VNCApp", () => {
  beforeEach(() => {
    mockRfbInstances.length = 0;
    viewerLoaded = Promise.resolve();
    vi.stubGlobal("fetch", vi.fn(async () => ({
      ok: true,
      json: async () => ({ available: true, wsPort: 6080 }),
    })));
  });

  it("shows a sign-in prompt instead of parsing a 401 response", async () => {
    const fetchMock = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => {
      void _input;
      void _init;
      return {
        ok: false,
        status: 401,
        redirected: false,
        url: "https://example.test/setup-api/vnc",
        json: vi.fn(),
      } as unknown as Response;
    });
    vi.stubGlobal("fetch", fetchMock);

    const { getByRole, queryByText } = render(<VNCApp />);

    await waitFor(() => {
      expect(getByRole("button", { name: "vnc.refreshSignIn" })).toBeInTheDocument();
    });
    // Said in the owner's language, not as the English sentence of the fetch helper.
    expect(queryByText("vnc.why.signedOut")).toBeInTheDocument();
    expect(queryByText(SETUP_AUTH_EXPIRED_MESSAGE)).not.toBeInTheDocument();
    expect(queryByText("vnc.repairButton")).not.toBeInTheDocument();
    expect(new Headers(fetchMock.mock.calls[0][1]?.headers).get("Accept")).toBe("application/json");
  });

  it("stops the repair flow when authentication expires", async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        redirected: false,
        url: "https://example.test/setup-api/vnc",
        json: async () => ({ available: false, error: "No VNC server detected" }),
      })
      .mockResolvedValueOnce({
        ok: false,
        status: 401,
        redirected: false,
        url: "https://example.test/setup-api/install/run-step",
        json: vi.fn(),
      });
    vi.stubGlobal("fetch", fetchMock);

    const { findByRole, getByRole, getByTestId } = render(<VNCApp />);
    fireEvent.click(await findByRole("button", { name: /vnc\.repairButton/ }));
    // It restarts the whole box, so it is asked first.
    expect(fetchMock).toHaveBeenCalledTimes(1);
    fireEvent.click(getByTestId("vnc-repair-confirm"));

    await waitFor(() => {
      expect(getByRole("button", { name: "vnc.refreshSignIn" })).toBeInTheDocument();
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock.mock.calls[1][0]).toBe("/setup-api/install/run-step");
  });

  it("forwards keyboard events to the RFB connection when focus drifts off the noVNC canvas", async () => {
    const { queryByText } = render(
      <div data-chrome-window-content="true">
        <VNCApp />
      </div>,
    );

    await waitFor(() => {
      expect(mockRfbInstances).toHaveLength(1);
    });

    const rfb = mockRfbInstances[0];
    rfb.emit("connect");

    await waitFor(() => {
      expect(rfb.focus).toHaveBeenCalled();
    });
    await waitFor(() => {
      expect(queryByText("vnc.connectingDesktop")).not.toBeInTheDocument();
    });

    fireEvent.pointerDown(rfb.target);
    fireEvent.keyDown(document.body, { key: "a", code: "KeyA" });
    fireEvent.keyUp(document.body, { key: "a", code: "KeyA" });

    await waitFor(() => {
      expect(rfb.sendKey).toHaveBeenCalledWith(97, "KeyA");
    });
  });

  it("forwards canvas key events that bubble out unhandled by noVNC", async () => {
    const { queryByText } = render(
      <div data-chrome-window-content="true">
        <VNCApp />
      </div>,
    );

    await waitFor(() => {
      expect(mockRfbInstances).toHaveLength(1);
    });

    const rfb = mockRfbInstances[0];
    rfb.emit("connect");

    await waitFor(() => {
      expect(rfb.focus).toHaveBeenCalled();
    });
    await waitFor(() => {
      expect(queryByText("vnc.connectingDesktop")).not.toBeInTheDocument();
    });

    fireEvent.pointerDown(rfb.target);
    fireEvent.keyDown(rfb.canvas, { key: "a", code: "KeyA" });
    fireEvent.keyUp(rfb.canvas, { key: "a", code: "KeyA" });

    await waitFor(() => {
      expect(rfb.sendKey).toHaveBeenCalledWith(97, "KeyA");
    });
  });

  it("does not leave printable keys stuck when keyup never reaches the fallback handler", async () => {
    const { queryByText } = render(
      <div data-chrome-window-content="true">
        <VNCApp />
      </div>,
    );

    await waitFor(() => {
      expect(mockRfbInstances).toHaveLength(1);
    });

    const rfb = mockRfbInstances[0];
    rfb.emit("connect");

    await waitFor(() => {
      expect(rfb.focus).toHaveBeenCalled();
    });
    await waitFor(() => {
      expect(queryByText("vnc.connectingDesktop")).not.toBeInTheDocument();
    });

    fireEvent.pointerDown(rfb.target);
    fireEvent.keyDown(document.body, { key: "a", code: "KeyA" });
    fireEvent.keyDown(document.body, { key: "b", code: "KeyB" });

    await waitFor(() => {
      expect(rfb.sendKey).toHaveBeenCalledWith(97, "KeyA");
      expect(rfb.sendKey).toHaveBeenCalledWith(98, "KeyB");
    });
  });

  it("does not duplicate key events that noVNC already consumed on the canvas", async () => {
    render(
      <div data-chrome-window-content="true">
        <VNCApp />
      </div>,
    );

    await waitFor(() => {
      expect(mockRfbInstances).toHaveLength(1);
    });

    const rfb = mockRfbInstances[0];
    rfb.emit("connect");

    await waitFor(() => {
      expect(rfb.focus).toHaveBeenCalled();
    });

    fireEvent.pointerDown(rfb.target);

    const consumed = new KeyboardEvent("keydown", {
      key: "a",
      code: "KeyA",
      bubbles: true,
      cancelable: true,
    });
    rfb.canvas.addEventListener("keydown", (event) => {
      event.preventDefault();
      event.stopPropagation();
    }, { once: true });

    rfb.canvas.dispatchEvent(consumed);

    await waitFor(() => {
      expect(rfb.sendKey).not.toHaveBeenCalledWith(97, "KeyA", true);
    });
  });

  it("maps non-Latin printable keys to standard Unicode X11 keysyms", () => {
    expect(getTrackedVncKey({ key: "\u044f", code: "KeyZ" })).toEqual({
      code: "KeyZ",
      keysym: 0x0100044f,
    });
  });

  it("maps one astral Unicode code point instead of rejecting its surrogate pair", () => {
    expect(getTrackedVncKey({ key: "😀", code: "Unidentified" })).toEqual({
      code: null,
      keysym: 0x0101f600,
    });
  });

  it("re-focuses the VNC canvas after the window content stops suppressing pointer events", async () => {
    render(
      <div data-chrome-window-content="true">
        <VNCApp />
      </div>,
    );

    await waitFor(() => {
      expect(mockRfbInstances).toHaveLength(1);
    });

    const rfb = mockRfbInstances[0];
    rfb.emit("connect");

    const interactionHost = rfb.target.closest("[data-chrome-window-content]") as HTMLDivElement | null;
    expect(interactionHost).not.toBeNull();

    fireEvent.pointerDown(rfb.target);
    const focusCallsBeforeToggle = rfb.focus.mock.calls.length;

    interactionHost!.style.pointerEvents = "none";
    interactionHost!.style.pointerEvents = "";

    await waitFor(() => {
      expect(rfb.focus.mock.calls.length).toBeGreaterThan(focusCallsBeforeToggle);
    });
  });

  it("re-focuses the VNC surface after blur when the user left-clicks back into it", async () => {
    render(
      <div data-chrome-window-content="true">
        <VNCApp />
      </div>,
    );

    await waitFor(() => {
      expect(mockRfbInstances).toHaveLength(1);
    });

    const rfb = mockRfbInstances[0];
    rfb.emit("connect");
    const focusCallsBeforeBlur = rfb.focus.mock.calls.length;

    fireEvent(window, new Event("blur"));
    fireEvent.mouseDown(rfb.target);

    await waitFor(() => {
      expect(rfb.focus.mock.calls.length).toBeGreaterThan(focusCallsBeforeBlur);
    });
  });

  it("releases stale modifier keys when VNC focus is restored", async () => {
    render(
      <div data-chrome-window-content="true">
        <VNCApp />
      </div>,
    );

    await waitFor(() => {
      expect(mockRfbInstances).toHaveLength(1);
    });

    const rfb = mockRfbInstances[0];
    rfb.emit("connect");

    fireEvent.pointerDown(rfb.target);
    fireEvent.keyDown(document.body, { key: "Control", code: "ControlLeft" });
    fireEvent(window, new Event("blur"));

    const sendKeyCallsBeforeRestore = rfb.sendKey.mock.calls.length;

    fireEvent.mouseDown(rfb.target);

    await waitFor(() => {
      expect(rfb.sendKey.mock.calls.length).toBeGreaterThan(sendKeyCallsBeforeRestore);
    });

    expect(rfb.sendKey).toHaveBeenCalledWith(0xffe3, "ControlLeft", false);
  });

  it("view-only: tells the connection, draws no paste button, and keeps keys local", async () => {
    const { queryByTitle } = render(<VNCApp viewOnly />);
    await waitFor(() => expect(mockRfbInstances).toHaveLength(1));
    const rfb = mockRfbInstances[0];
    expect((rfb as unknown as { viewOnly?: boolean }).viewOnly).toBe(true);
    expect(rfb.focusOnClick).toBe(false);
    rfb.emit("connect");
    await waitFor(() => expect(queryByTitle("vnc.pasteToRemote")).toBeNull());

    fireEvent.pointerDown(rfb.target);
    fireEvent.keyDown(document.body, { key: "a", code: "KeyA" });
    fireEvent.keyUp(document.body, { key: "a", code: "KeyA" });
    await new Promise((r) => setTimeout(r, 20));
    // Focus still releases stale modifiers (harmless key-ups); the typed
    // key itself never reaches the guest.
    expect(rfb.sendKey.mock.calls.filter((c) => c[1] === "KeyA")).toEqual([]);
    expect(rfb.sendKey.mock.calls.filter((c) => c[2] !== false)).toEqual([]);
  });

  it("view-only: the handle opens no paste dialog, and the paste shortcut sends nothing", async () => {
    const ref = createRef<VNCHandle>();
    const fetchMock = vi.fn(async (..._args: unknown[]) => ({ ok: true, json: async () => ({ available: true, wsPort: 6080 }) }));
    vi.stubGlobal("fetch", fetchMock);
    const { queryByRole } = render(<VNCApp ref={ref} viewOnly />);
    await waitFor(() => expect(mockRfbInstances).toHaveLength(1));
    const rfb = mockRfbInstances[0];
    rfb.emit("connect");
    act(() => { ref.current?.openPaste(); });
    expect(queryByRole("dialog")).toBeNull();
    fireEvent.pointerDown(rfb.target);
    fireEvent.keyDown(document.body, { key: "v", code: "KeyV", ctrlKey: true });
    await new Promise((r) => setTimeout(r, 20));
    expect(fetchMock.mock.calls.some((call) => String(call[0]).includes("/setup-api/vnc/clipboard"))).toBe(false);
    expect(queryByRole("dialog")).toBeNull();
  });

  it("view-only from now on: the paste shortcut opens no dialog on a screen that had the keyboard", async () => {
    const { rerender, queryByRole } = render(<VNCApp />);
    await waitFor(() => expect(mockRfbInstances).toHaveLength(1));
    const rfb = mockRfbInstances[0];
    act(() => { rfb.emit("connect"); });
    fireEvent.pointerDown(rfb.target);
    rerender(<VNCApp viewOnly />);
    fireEvent.keyDown(rfb.target, { key: "v", code: "KeyV", ctrlKey: true });
    await new Promise((r) => setTimeout(r, 20));
    expect(queryByRole("dialog")).toBeNull();
  });

  it("lets a host hide the paste button and open the dialog through the handle", async () => {
    const ref = createRef<VNCHandle>();
    const { queryByTitle, findByRole } = render(<VNCApp ref={ref} pasteButton="hidden" />);
    await waitFor(() => expect(mockRfbInstances).toHaveLength(1));
    mockRfbInstances[0].emit("connect");
    await waitFor(() => expect(queryByTitle("vnc.pasteToRemote")).toBeNull());
    act(() => { ref.current?.openPaste(); });
    expect(await findByRole("dialog")).toBeInTheDocument();
  });

  it("gives the keyboard back to what had it when the paste dialog closes", async () => {
    const { getByTitle, findByRole, getByRole, queryByRole } = render(<VNCApp />);
    await waitFor(() => expect(mockRfbInstances).toHaveLength(1));
    mockRfbInstances[0].emit("connect");
    const button = await waitFor(() => getByTitle("vnc.pasteToRemote"));
    button.focus();
    fireEvent.click(button);
    await findByRole("dialog");
    expect(getByRole("textbox")).toHaveFocus();
    fireEvent.click(getByRole("button", { name: "cancel" }));
    await waitFor(() => expect(queryByRole("dialog")).toBeNull());
    expect(button).toHaveFocus();
  });

  it("copies what the remote desktop copied without a toast, and offers the toast only when the browser refuses", async () => {
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => ({
      ok: true,
      json: async () => (String(input).includes("/setup-api/vnc/clipboard") ? { text: "copied in Chromium" } : { available: true, wsPort: 6080 }),
    })));
    const writeText = vi.fn<(text: string) => Promise<void>>(async () => {});
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
    const exec = document.execCommand;
    document.execCommand = vi.fn(() => false) as unknown as typeof document.execCommand;
    try {
      const { queryByText, findByText } = render(<VNCApp />);
      await waitFor(() => expect(mockRfbInstances).toHaveLength(1));
      const rfb = mockRfbInstances[0];
      rfb.emit("connect");

      rfb.emit("clipboard");
      await waitFor(() => expect(writeText).toHaveBeenCalledWith("copied in Chromium"));
      await new Promise((r) => setTimeout(r, 20));
      expect(queryByText("copied in Chromium")).toBeNull();
      expect(queryByText("copied")).toBeNull();

      writeText.mockRejectedValueOnce(new Error("denied"));
      rfb.emit("clipboard");
      expect(await findByText("vnc.copyToast.fromRemote")).toBeInTheDocument();
      expect(queryByText("copied in Chromium")).toBeInTheDocument();
    } finally {
      document.execCommand = exec;
      delete (navigator as { clipboard?: unknown }).clipboard;
    }
  });

  it("prevents local wheel default so VNC scrolling is not hijacked by page zoom", async () => {
    const { queryByText } = render(
      <div data-chrome-window-content="true">
        <VNCApp />
      </div>,
    );

    await waitFor(() => {
      expect(mockRfbInstances).toHaveLength(1);
    });

    const rfb = mockRfbInstances[0];
    rfb.emit("connect");

    await waitFor(() => {
      expect(rfb.focus).toHaveBeenCalled();
    });
    await waitFor(() => {
      expect(queryByText("vnc.connectingDesktop")).not.toBeInTheDocument();
    });

    const event = new WheelEvent("wheel", { bubbles: true, cancelable: true, deltaY: 120 });
    rfb.canvas.dispatchEvent(event);

    expect(event.defaultPrevented).toBe(true);
  });

  it("draws one picture when the box answers again while the viewer is still loading", async () => {
    // Two pictures in one window took the focus from each other for ever.
    let load = () => {};
    viewerLoaded = new Promise<void>((done) => { load = done; });
    const answers: Array<() => void> = [];
    vi.stubGlobal("fetch", vi.fn(() => new Promise((done) => {
      answers.push(() => done({ ok: true, json: async () => ({ available: true, wsPort: 6080 }) }));
    })));

    render(<StrictMode><VNCApp /></StrictMode>);
    expect(answers).toHaveLength(2);
    await act(async () => { answers[0](); });
    await act(async () => { answers[1](); });
    await act(async () => { load(); await viewerLoaded; });
    await waitFor(() => { expect(mockRfbInstances.length).toBeGreaterThan(0); });
    await act(async () => { await new Promise((done) => setTimeout(done, 20)); });

    expect(mockRfbInstances).toHaveLength(1);
    act(() => { mockRfbInstances[0].emit("connect"); });
    expect(document.querySelectorAll("canvas")).toHaveLength(1);
  });

  it("the end of a replaced connection does not mark the new one as lost", async () => {
    const { findByRole } = render(<VNCApp />);
    await waitFor(() => { expect(mockRfbInstances).toHaveLength(1); });
    const first = mockRfbInstances[0];
    act(() => { first.emit("disconnect", { clean: false }); });
    fireEvent.click(await findByRole("button", { name: "vnc.reconnect" }));
    await waitFor(() => { expect(mockRfbInstances).toHaveLength(2); });
    expect(document.querySelectorAll("canvas")).toHaveLength(1);
    act(() => { mockRfbInstances[1].emit("connect"); });
    act(() => { first.emit("disconnect", { clean: false }); });

    expect(document.body.textContent).not.toContain("vnc.why.lost");
  });

  it("lets a refused person ask again, without the button that restarts the box", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => ({ ok: false, status: 403, redirected: false, url: "https://example.test/setup-api/vnc", json: async () => ({ error: "no" }) })));
    const { findByRole, queryByRole } = render(<VNCApp />);
    expect(await findByRole("button", { name: "vnc.retryConnection" })).toBeEnabled();
    expect(queryByRole("button", { name: "vnc.repairButton" })).toBeNull();
  });

  it.each([
    ["that it failed", { ok: false, status: 500, url: "https://example.test/setup-api/vnc", json: async () => ({ error: "late" }) }],
    ["that the sign-in is over", { ok: false, status: 401, url: "https://example.test/setup-api/vnc", json: async () => ({ error: "Authentication required" }) }],
  ])("a check that was given up for another one says nothing over the picture, not even %s", async (_what, late) => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      const answers: Array<(answer: unknown) => void> = [];
      vi.stubGlobal("fetch", vi.fn(() => new Promise((done) => { answers.push(done); })));
      const { findByRole } = render(<VNCApp />);
      expect(answers).toHaveLength(1);
      await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
      fireEvent.click(await findByRole("button", { name: /vnc\.(retryConnection|reconnect)/ }));
      await act(async () => { answers[1]({ ok: true, json: async () => ({ available: true, wsPort: 6080 }) }); });
      await waitFor(() => { expect(mockRfbInstances).toHaveLength(1); });
      act(() => { mockRfbInstances[0].emit("connect"); });
      await act(async () => { answers[0]({ redirected: false, ...late }); });
      expect(document.body.textContent).toContain("vnc.connected");
      expect(document.body.textContent).not.toContain("vnc.why.");
    } finally { vi.useRealTimers(); }
  });
});
