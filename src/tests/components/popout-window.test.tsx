/**
 * PopoutWindow (src/components/PopoutWindow.tsx): the desktop window an app or
 * the chat opens beside itself — a run's whole goal, the Create planner.
 *
 * Pinned: it is the desktop's own window (ChromeWindow) with no Minimize; it
 * stands in front of the app windows and the chat; the one pressed last is in
 * front; Escape closes the FRONT one only — when focus is in it or nowhere —
 * stops there so the chat's own Escape never sees it, hands focus back, and
 * leaves a key the content already handled alone; and beside a docked chat it
 * stands centred in the free part of the desktop until the owner moves it.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useState } from "react";
import { fireEvent, render, screen, waitFor, within } from "@/tests/helpers/test-utils";
import CodingTaskDialog from "@/components/CodingTaskDialog";
import PopoutWindow, { DockedChatInsets } from "@/components/PopoutWindow";
import { DESKTOP_GAP, DESKTOP_LAYERS } from "@/lib/window-snap";

afterEach(() => { vi.restoreAllMocks(); });

const zOf = (appId: string) => Number(screen.getByTestId(`chrome-window-${appId}`).style.zIndex);

describe("PopoutWindow", () => {
  it("is a desktop window without a Minimize, in front of the app windows and the chat", () => {
    render(<PopoutWindow title="Task · Fix it" appId="one" onClose={() => {}}><p>body</p></PopoutWindow>);
    const win = screen.getByTestId("chrome-window-one");
    expect(within(win).getByText("Task · Fix it")).toBeInTheDocument();
    expect(within(win).getByText("body")).toBeInTheDocument();
    expect(within(win).queryByLabelText("window.minimize")).toBeNull();
    expect(zOf("one")).toBeGreaterThan(DESKTOP_LAYERS.chat);
    expect(zOf("one")).toBeLessThan(DESKTOP_LAYERS.overlay);
  });

  it("is a named, non-modal dialog that takes focus when nothing inside did", () => {
    render(
      <div>
        <button type="button" data-testid="opener">open</button>
        <PopoutWindow title="Task · Fix it" appId="named" onClose={() => {}}><p>body</p></PopoutWindow>
      </div>,
    );
    const dialog = screen.getByRole("dialog", { name: "Task · Fix it" });
    expect(dialog).not.toHaveAttribute("aria-modal");
    expect(document.activeElement).toBe(dialog);
  });

  it("gives focus back to the opener however it closes, unless something else took it", async () => {
    function Host({ steal }: { steal: boolean }) {
      const [open, setOpen] = useState(false);
      return (
        <div>
          <button type="button" data-testid="opener" onClick={() => setOpen(true)}>open</button>
          <input data-testid="composer" />
          {open && (
            <PopoutWindow title="t" appId="restore" onClose={() => setOpen(false)}>
              <button
                type="button"
                data-testid="done"
                onClick={() => { if (steal) (document.querySelector("[data-testid=composer]") as HTMLElement).focus(); setOpen(false); }}
              >done</button>
            </PopoutWindow>
          )}
        </div>
      );
    }
    const { unmount } = render(<Host steal={false} />);
    const opener = screen.getByTestId("opener");
    opener.focus();
    fireEvent.click(opener);
    screen.getByTestId("done").focus();
    fireEvent.click(screen.getByTestId("done"));
    await waitFor(() => expect(document.activeElement).toBe(opener));
    unmount();

    render(<Host steal />);
    const opener2 = screen.getByTestId("opener");
    opener2.focus();
    fireEvent.click(opener2);
    fireEvent.click(screen.getByTestId("done"));
    await new Promise((r) => setTimeout(r, 5));
    expect(document.activeElement).toBe(screen.getByTestId("composer"));
  });

  it("leaves focus where the content put it", () => {
    render(<PopoutWindow title="t" appId="own-focus" onClose={() => {}}><input data-testid="field" autoFocus /></PopoutWindow>);
    expect(document.activeElement).toBe(screen.getByTestId("field"));
  });

  it("puts the one pressed last in front, and Escape closes only that one", () => {
    const closeA = vi.fn();
    const closeB = vi.fn();
    render(
      <>
        <PopoutWindow title="A" appId="a" onClose={closeA}><p data-testid="in-a">a</p></PopoutWindow>
        <PopoutWindow title="B" appId="b" onClose={closeB}><p>b</p></PopoutWindow>
      </>,
    );
    expect(zOf("b")).toBeGreaterThan(zOf("a"));
    fireEvent.pointerDown(screen.getByTestId("in-a"));
    expect(zOf("a")).toBeGreaterThan(zOf("b"));
    fireEvent.keyDown(document.body, { key: "Escape" });
    expect(closeA).toHaveBeenCalledTimes(1);
    expect(closeB).not.toHaveBeenCalled();
  });

  it("stops the Escape at the document, so the chat's own Escape never sees it", () => {
    const onClose = vi.fn();
    const reachedWindow = vi.fn();
    window.addEventListener("keydown", reachedWindow);
    try {
      render(<PopoutWindow title="t" appId="esc" onClose={onClose}><input data-testid="field" /></PopoutWindow>);
      fireEvent.keyDown(screen.getByTestId("field"), { key: "Escape" });
    } finally {
      window.removeEventListener("keydown", reachedWindow);
    }
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(reachedWindow).not.toHaveBeenCalled();
  });

  it("leaves an Escape typed somewhere else on the desktop, or one its content handled, alone", () => {
    const onClose = vi.fn();
    render(
      <div>
        <input data-testid="elsewhere" />
        <PopoutWindow title="t" appId="alone" onClose={onClose}>
          <input data-testid="menu" onKeyDown={(e) => { if (e.key === "Escape") e.preventDefault(); }} />
        </PopoutWindow>
      </div>,
    );
    fireEvent.keyDown(screen.getByTestId("elsewhere"), { key: "Escape" });
    fireEvent.keyDown(screen.getByTestId("menu"), { key: "Escape" });
    expect(onClose).not.toHaveBeenCalled();
  });

  it("hands focus back to what opened it when Escape closes it, and stops listening once gone", async () => {
    const closed = vi.fn();
    function Host() {
      const [open, setOpen] = useState(false);
      return (
        <div>
          <button type="button" data-testid="opener" onClick={() => setOpen(true)}>+</button>
          {open && (
            <PopoutWindow title="t" appId="focus" onClose={() => { closed(); setOpen(false); }}>
              <input data-testid="inside" autoFocus />
            </PopoutWindow>
          )}
        </div>
      );
    }
    render(<Host />);
    const opener = screen.getByTestId("opener");
    opener.focus();
    fireEvent.click(opener);
    const inside = await screen.findByTestId("inside");
    inside.focus();
    fireEvent.keyDown(inside, { key: "Escape" });
    await waitFor(() => expect(screen.queryByTestId("inside")).toBeNull());
    expect(document.activeElement).toBe(opener);
    fireEvent.keyDown(document.body, { key: "Escape" });
    expect(closed).toHaveBeenCalledTimes(1);
  });
});

// TASK-4058: every pop-out used to be centred on the whole screen, half under the chat.
describe("PopoutWindow — beside a docked chat", () => {
  const W = 1600;
  const was = { width: window.innerWidth, height: window.innerHeight };
  const resizeTo = (width: number, height: number) => {
    Object.defineProperty(window, "innerWidth", { value: width, configurable: true });
    Object.defineProperty(window, "innerHeight", { value: height, configurable: true });
  };
  beforeEach(() => { window.localStorage.clear(); resizeTo(W, 900); });
  afterEach(() => { resizeTo(was.width, was.height); });

  const desk = (left: number, right: number) => (
    <DockedChatInsets value={{ left, right }}>
      <PopoutWindow title="Create app" appId="planner" defaultWidth={760} defaultHeight={560} onClose={() => {}}><p>body</p></PopoutWindow>
    </DockedChatInsets>
  );
  const box = (appId = "planner") => {
    const { left, top, width, height } = screen.getByTestId(`chrome-window-${appId}`).style;
    return { left: parseFloat(left), top: parseFloat(top), width: parseFloat(width), height: parseFloat(height) };
  };
  const drag = (from: HTMLElement, dx: number, dy: number) => {
    fireEvent.mouseDown(from, { clientX: 700, clientY: 200 });
    fireEvent.mouseMove(window, { clientX: 700 + dx, clientY: 200 + dy });
    fireEvent.mouseUp(window, { clientX: 700 + dx, clientY: 200 + dy });
  };

  it.each([
    ["to the right", 0, 500, (W - 500 - 760) / 2],
    ["to the left", 500, 0, 500 + (W - 500 - 760) / 2],
    ["nowhere (closed)", 0, 0, (W - 760) / 2],
  ])("opens centred in the free space with the chat docked %s", (_, left, right, x) => {
    render(desk(left, right));
    expect(box()).toMatchObject({ left: x, width: 760 });
  });

  it("opens narrower when the free space is, and takes its own size back once the chat is gone", () => {
    const { rerender } = render(desk(0, 1000));
    expect(box()).toMatchObject({ left: DESKTOP_GAP, width: 600 - 2 * DESKTOP_GAP });
    rerender(desk(0, 0));
    expect(box()).toMatchObject({ left: (W - 760) / 2, width: 760 });
  });

  it("keeps its controls on the screen beside a chat wider than leaves room for it", () => {
    resizeTo(1024, 768);
    render(desk(771, 0));
    expect(box()).toMatchObject({ left: 1024 - 300, width: 300 });
  });

  it("stays inside a desktop that became smaller than it is", () => {
    render(desk(0, 0));
    resizeTo(700, 400);
    fireEvent(window, new Event("resize"));
    const { left, top, width, height } = box();
    expect({ left, width }).toEqual({ left: 0, width: 700 });
    expect(top).toBe(0);
    expect(height).toBeLessThan(400);
  });

  it("follows the chat as it docks, changes sides and closes, while nobody moved it", () => {
    const { rerender } = render(desk(0, 0));
    rerender(desk(0, 500));
    expect(box().left).toBe((W - 500 - 760) / 2);
    rerender(desk(500, 0));
    expect(box().left).toBe(500 + (W - 500 - 760) / 2);
    // A click on the title bar moves nothing, so it still follows.
    drag(screen.getByText("Create app"), 0, 0);
    rerender(desk(0, 0));
    expect(box().left).toBe((W - 760) / 2);
  });

  it("is never moved again once the owner moved or resized it", () => {
    const { rerender } = render(desk(0, 0));
    drag(screen.getByText("Create app"), -60, 30);
    const moved = box();
    expect(moved.left).toBe((W - 760) / 2 - 60);
    rerender(desk(0, 500));
    rerender(desk(500, 0));
    expect(box()).toEqual(moved);
  });

  it("still follows the chat after a press on an edge that resized nothing", () => {
    const { rerender } = render(desk(0, 0));
    drag(screen.getByTestId("chrome-window-planner").querySelector<HTMLElement>(".cursor-se-resize")!, 0, 0);
    rerender(desk(0, 500));
    expect(box()).toMatchObject({ left: (W - 500 - 760) / 2, width: 760 });
  });

  it("leaves a window the owner resized as it is", () => {
    const { rerender } = render(desk(0, 0));
    const corner = screen.getByTestId("chrome-window-planner").querySelector<HTMLElement>(".cursor-se-resize");
    drag(corner!, -40, -20);
    const sized = box();
    expect(sized.width).not.toBe(760);
    rerender(desk(0, 500));
    expect(box()).toEqual(sized);
  });

  it("is the same for a run's whole goal", () => {
    render(<DockedChatInsets value={{ left: 0, right: 500 }}><CodingTaskDialog title="Fix it" task="Goal" runId="run-1" onClose={() => {}} /></DockedChatInsets>);
    expect(box("coding-task").left).toBe((W - 500 - 760) / 2);
  });
});
