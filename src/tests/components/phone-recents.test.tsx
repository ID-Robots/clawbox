import { useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, within } from "@/tests/helpers/test-utils";
import PhoneRecents, { CARD_LEAVE_MS, phoneWindowRef, resetPhoneSnapshotsForTests } from "@/components/PhoneRecents";
import { desktopTranslations } from "@/lib/desktop-translations";

vi.mock("@/lib/i18n", async () => {
  const { desktopTranslations } = await import("@/lib/desktop-translations");
  return {
    useT: () => ({
      t: (key: string, params?: Record<string, string | number>) => {
        let text = desktopTranslations.en[key] ?? key;
        for (const [name, value] of Object.entries(params ?? {})) text = text.replaceAll(`{${name}}`, String(value));
        return text;
      },
    }),
  };
});

const EN = desktopTranslations.en;

const win = (id: string, title: string) => ({ id, title, icon: <span data-testid={`icon-${id}`}>{title[0]}</span> });

/** A stand-in for the phone's one window, mounted through the same ref page.tsx uses. */
function FakeWindow({ id, children }: { id: string; children: React.ReactNode }) {
  return (
    <div ref={phoneWindowRef(id)} data-testid="mobile-app-window" className="mobile-app-window fixed inset-0">
      {children}
    </div>
  );
}

let now = 0;
beforeEach(() => {
  resetPhoneSnapshotsForTests();
  Object.defineProperty(window, "innerWidth", { value: 390, configurable: true });
  Object.defineProperty(window, "innerHeight", { value: 844, configurable: true });
  now = 1_000;
  vi.spyOn(performance, "now").mockImplementation(() => now);
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  Object.defineProperty(window, "innerWidth", { value: 1024, configurable: true });
  Object.defineProperty(window, "innerHeight", { value: 768, configurable: true });
});

const noop = () => {};

describe("the phone's Recents overview", () => {
  it("draws nothing while closed", () => {
    render(<PhoneRecents open={false} windows={[win("a", "Files")]} onSwitch={noop} onClose={noop} onDismiss={noop} />);
    expect(screen.queryByTestId("phone-recents")).not.toBeInTheDocument();
  });

  it("says so when nothing is open, and a tap anywhere leaves it", () => {
    const onDismiss = vi.fn();
    render(<PhoneRecents open windows={[]} onSwitch={noop} onClose={noop} onDismiss={onDismiss} />);
    const overview = screen.getByRole("dialog", { name: EN["shelf.recents"] });
    expect(screen.getByTestId("phone-recents-empty")).toHaveTextContent(EN["shelf.recentsEmpty"]);
    expect(screen.queryByTestId("phone-recents-card")).not.toBeInTheDocument();
    fireEvent.click(overview);
    expect(onDismiss).toHaveBeenCalledTimes(1);
  });

  it("draws one card per window in the order given (newest first), each with the app's icon and name", () => {
    render(
      <PhoneRecents open windows={[win("w3", "Terminal"), win("w2", "Files"), win("w1", "Settings")]} onSwitch={noop} onClose={noop} onDismiss={noop} />,
    );
    const cards = screen.getAllByTestId("phone-recents-card");
    expect(cards.map((c) => c.getAttribute("data-window-id"))).toEqual(["w3", "w2", "w1"]);
    expect(within(cards[0]).getAllByText("Terminal").length).toBeGreaterThan(0);
    expect(within(cards[0]).getAllByTestId("icon-w3").length).toBeGreaterThan(0);
    // A strip that scrolls sideways and snaps a card to the middle.
    const strip = screen.getByTestId("phone-recents-strip");
    expect(strip.className).toContain("overflow-x-auto");
    expect(strip.style.scrollSnapType).toBe("x mandatory");
    expect(cards[0].style.scrollSnapAlign).toBe("center");
    // The card takes vertical drags; sideways is the strip's scroll.
    expect(cards[0].style.touchAction).toBe("pan-x");
  });

  it("switches to a window on a tap and closes one with its named close button", () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const onSwitch = vi.fn();
    const onClose = vi.fn();
    render(<PhoneRecents open windows={[win("w2", "Files"), win("w1", "Settings")]} onSwitch={onSwitch} onClose={onClose} onDismiss={noop} />);

    fireEvent.click(screen.getByRole("button", { name: "Switch to Settings" }));
    expect(onSwitch).toHaveBeenCalledWith("w1");

    fireEvent.click(screen.getByRole("button", { name: "Close Files" }));
    // The card flies off first, then the window closes.
    expect(onClose).not.toHaveBeenCalled();
    act(() => { vi.advanceTimersByTime(CARD_LEAVE_MS); });
    expect(onClose).toHaveBeenCalledWith("w2");
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("closes a window whose card is swiped up, and not one dragged a little or sideways", () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const onClose = vi.fn();
    const onSwitch = vi.fn();
    render(<PhoneRecents open windows={[win("w2", "Files"), win("w1", "Settings")]} onSwitch={onSwitch} onClose={onClose} onDismiss={noop} />);
    const [files, settings] = screen.getAllByTestId("phone-recents-card");
    const at = (el: Element, type: "pointerDown" | "pointerMove" | "pointerUp", x: number, y: number, t: number) => {
      now = t;
      fireEvent[type](el, { pointerId: 3, button: 0, clientX: x, clientY: y });
    };

    // A short slow lift: it springs back.
    at(settings, "pointerDown", 200, 500, 1_000);
    at(settings, "pointerMove", 200, 480, 1_200);
    expect(settings.style.transform).toBe("translateY(-20px)");
    at(settings, "pointerUp", 200, 470, 1_600);
    expect(settings.style.transform).toBe("translateY(0px)");
    // Sideways is the strip's: the card does not move.
    at(settings, "pointerDown", 200, 500, 2_000);
    at(settings, "pointerMove", 120, 495, 2_100);
    expect(settings.style.transform).toBe("translateY(0px)");
    at(settings, "pointerUp", 60, 495, 2_200);
    act(() => { vi.advanceTimersByTime(CARD_LEAVE_MS * 2); });
    expect(onClose).not.toHaveBeenCalled();

    // Swiped up: closed — and the click that ends the drag switches to nothing.
    at(files, "pointerDown", 200, 600, 3_000);
    at(files, "pointerMove", 200, 560, 3_100);
    at(files, "pointerMove", 200, 400, 3_300);
    at(files, "pointerUp", 200, 380, 3_400);
    fireEvent.click(within(files).getByTestId("phone-recents-switch"));
    expect(onSwitch).not.toHaveBeenCalled();
    act(() => { vi.advanceTimersByTime(CARD_LEAVE_MS); });
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(onClose).toHaveBeenCalledWith("w2");
  });

  it("leaves on Escape and on a tap beside the cards, but not on a tap on one", () => {
    const onDismiss = vi.fn();
    render(<PhoneRecents open windows={[win("w1", "Files")]} onSwitch={noop} onClose={noop} onDismiss={onDismiss} />);
    fireEvent.click(screen.getByTestId("phone-recents-card"));
    expect(onDismiss).not.toHaveBeenCalled();
    fireEvent.click(screen.getByTestId("phone-recents-strip"));
    expect(onDismiss).toHaveBeenCalledTimes(1);
    fireEvent.keyDown(window, { key: "Escape" });
    expect(onDismiss).toHaveBeenCalledTimes(2);
  });

  it("shows the window on screen as an inert copy, without remounting it", () => {
    let mounts = 0;
    function Live() {
      const [n] = useState(() => ++mounts);
      return (
        <div>
          <h1 id="title">Files {n}</h1>
          <input name="pick" type="radio" defaultChecked data-testid="live-radio" />
          <iframe title="embedded" src="about:blank" />
        </div>
      );
    }
    function Desktop({ open }: { open: boolean }) {
      return (
        <>
          <FakeWindow id="w1"><Live /></FakeWindow>
          <PhoneRecents open={open} windows={[win("w1", "Files")]} onSwitch={noop} onClose={noop} onDismiss={noop} />
        </>
      );
    }
    const view = render(<Desktop open={false} />);
    view.rerender(<Desktop open />);

    const card = screen.getByTestId("phone-recents-card");
    const copy = card.querySelector(".mobile-app-window") as HTMLElement;
    expect(copy).not.toBeNull();
    expect(copy).toHaveTextContent("Files 1");
    expect(copy).toHaveAttribute("inert");
    expect(copy).toHaveAttribute("aria-hidden", "true");
    // Nothing in the copy answers for the window: no ids, test ids or names,
    // and no frame that would load again.
    expect(copy.querySelector("[id], [data-testid], [name]")).toBeNull();
    expect(copy.querySelector("iframe")).toBeNull();
    expect(screen.getAllByTestId("mobile-app-window")).toHaveLength(1);
    expect(screen.queryByTestId("phone-recents-placeholder")).not.toBeInTheDocument();
    // The live radio was not unchecked by its copy.
    expect(screen.getByTestId("live-radio")).toBeChecked();

    view.rerender(<Desktop open={false} />);
    expect(screen.getByTestId("mobile-app-window")).toHaveTextContent("Files 1");
    expect(mounts).toBe(1);
  });

  it("keeps the picture of a window that left the screen, and the icon and name for one never shown", () => {
    function Desktop({ shown, open, ids }: { shown: boolean; open: boolean; ids: string[] }) {
      return (
        <>
          {shown && <FakeWindow id="w1"><p>Folder listing</p></FakeWindow>}
          <PhoneRecents open={open} windows={ids.map((id) => win(id, id === "w1" ? "Files" : "Notes"))} onSwitch={noop} onClose={noop} onDismiss={noop} />
        </>
      );
    }
    const view = render(<Desktop shown open={false} ids={["w1", "w2"]} />);
    // Switched away (minimized): it is no longer mounted.
    view.rerender(<Desktop shown={false} open={false} ids={["w1", "w2"]} />);
    view.rerender(<Desktop shown={false} open ids={["w1", "w2"]} />);

    const [files, notes] = screen.getAllByTestId("phone-recents-card");
    expect(files).toHaveTextContent("Folder listing");
    expect(within(files).queryByTestId("phone-recents-placeholder")).not.toBeInTheDocument();
    const placeholder = within(notes).getByTestId("phone-recents-placeholder");
    expect(placeholder).toHaveTextContent("Notes");

    // Closed since: its picture is let go.
    view.rerender(<Desktop shown={false} open={false} ids={["w2"]} />);
    view.rerender(<Desktop shown={false} open ids={["w1", "w2"]} />);
    expect(within(screen.getAllByTestId("phone-recents-card")[0]).getByTestId("phone-recents-placeholder")).toBeInTheDocument();
  });

  it("draws a window kept mounted off screen, hidden, as a visible picture (TASK-3385)", () => {
    render(
      <>
        <div ref={phoneWindowRef("w1")} inert className="mobile-app-window fixed inset-0" style={{ visibility: "hidden", opacity: 0 }}>
          <p>Unsaved draft</p>
        </div>
        <PhoneRecents open windows={[win("w1", "Files")]} onSwitch={noop} onClose={noop} onDismiss={noop} />
      </>,
    );
    const copy = screen.getByTestId("phone-recents-card").querySelector(".mobile-app-window") as HTMLElement;
    expect(copy).toHaveTextContent("Unsaved draft");
    expect(copy.style.visibility).toBe("");
    expect(copy.style.opacity).toBe("");
    expect(copy).toHaveAttribute("inert");
  });

  it("takes the focus as it opens, keeps Tab on its cards and the bar's navigation, and gives the focus back as it closes", () => {
    function Phone() {
      const [open, setOpen] = useState(false);
      return (
        <>
          <FakeWindow id="w1"><button type="button">Save</button></FakeWindow>
          <div data-phone-nav="">
            <button type="button">Back</button>
            <button type="button" onClick={() => setOpen((o) => !o)}>Recents</button>
          </div>
          <PhoneRecents open={open} windows={[win("w1", "Files")]} onSwitch={noop} onClose={noop} onDismiss={() => setOpen(false)} />
        </>
      );
    }
    render(<Phone />);
    const opener = screen.getByRole("button", { name: "Recents" });
    opener.focus();
    fireEvent.click(opener);
    const overview = screen.getByRole("dialog", { name: EN["shelf.recents"] });
    expect(overview).toHaveFocus();

    const tab = (shiftKey = false) => {
      fireEvent.keyDown(document.activeElement ?? document.body, { key: "Tab", shiftKey });
      return (document.activeElement as HTMLElement | null)?.getAttribute("aria-label") ?? document.activeElement?.textContent;
    };
    // Round the card and the bar's buttons; never the app underneath, nor the
    // inert copy of it on the card.
    expect([tab(), tab(), tab(), tab(), tab()]).toEqual(["Close Files", "Switch to Files", "Back", "Recents", "Close Files"]);
    expect(tab(true)).toBe("Recents");

    fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" });
    expect(screen.queryByTestId("phone-recents")).not.toBeInTheDocument();
    expect(opener).toHaveFocus();
  });
});
