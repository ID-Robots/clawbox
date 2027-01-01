import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ComponentProps } from "react";
import { act, fireEvent, render, screen, within } from "@/tests/helpers/test-utils";
import ChromeShelf from "@/components/ChromeShelf";

// TASK-4193: the bar of a phone held upright is a dock of four app icons with
// a thin row under it. This is the bar alone; the page's side of it (which apps,
// the menu of a grid icon, what is saved) is desktop-phone-dock.test.tsx.

vi.mock("@/lib/i18n", () => ({ useT: () => ({ t: (key: string) => key }) }));

const app = (id: string) => ({ id, name: id, icon: <i /> });
const DOCK = { cols: 4, apps: [app("clawbox"), app("settings"), null, app("store")] };

let now = 0;
beforeEach(() => {
  Object.defineProperty(window, "innerWidth", { value: 412, configurable: true });
  Object.defineProperty(window, "innerHeight", { value: 915, configurable: true });
  now = 1_000;
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  Object.defineProperty(window, "innerWidth", { value: 1024, configurable: true });
  Object.defineProperty(window, "innerHeight", { value: 768, configurable: true });
});

type Props = ComponentProps<typeof ChromeShelf>;
const shelf = (props: Partial<Props> = {}) => (
  <ChromeShelf apps={[]} onAppClick={vi.fn()} onLauncherClick={vi.fn()} onTrayClick={vi.fn()} showChatButton phoneDock={DOCK} {...props} />
);
const bar = () => document.querySelector<HTMLElement>('[data-desk-part="shelf"]')!;

describe("the phone's dock", () => {
  it("is the icons over a thin row: Recents left, the home line in the middle, power right, no crab and no launcher", () => {
    render(shelf());
    expect(within(screen.getByTestId("phone-dock")).getAllByRole("button").map((b) => b.getAttribute("aria-label"))).toEqual(["clawbox", "settings", "store"]);
    // The empty place keeps its room.
    expect(screen.getByTestId("phone-dock").children).toHaveLength(4);
    const row = screen.getByTestId("shelf-phone-nav");
    expect(row).not.toHaveAttribute("data-compact");
    expect(row.className).toContain("grid-cols-[minmax(0,1fr)_auto_minmax(0,1fr)]");
    const [left, middle, right] = [...row.children].map((el) => (el.matches("button") ? [el] : [...el.querySelectorAll("button")]).map((b) => b.getAttribute("data-testid")));
    expect(left).toEqual(["shelf-recents-button"]);
    expect(middle).toEqual(["shelf-home-handle"]);
    // The clock is there from a 512px bar up, as in the tray.
    expect(right).toEqual(["shelf-tray-button", "shelf-power-button"]);
    expect(screen.getByTestId("shelf-tray-button").className).toContain("@max-[32rem]:hidden");
    expect(row.className).toContain("[&_button]:min-w-11");
    expect(screen.queryByTestId("shelf-chat-button")).toBeNull();
    expect(screen.queryByTestId("shelf-launcher-button")).toBeNull();
    expect(bar().style.height).toBe("116px");
  });

  it("keeps what else the tray had: fullscreen, the signed-in user, the repair, the shield, the clock", () => {
    document.documentElement.requestFullscreen = vi.fn(async () => {});
    Object.defineProperty(document, "fullscreenEnabled", { value: true, configurable: true });
    try {
      const onPowerClick = vi.fn();
      render(shelf({
        onPowerClick, onClawKeepShieldClick: vi.fn(), sessionUser: { username: "mira", isOwner: false },
        clawkeepStatus: { protection: null, busy: false, restoring: false, repairRunning: true },
      }));
      const row = within(screen.getByTestId("shelf-phone-nav"));
      for (const id of ["shelf-fullscreen-button", "shelf-repair-spinner", "shelf-clawkeep-shield-button", "shelf-tray-button"]) expect(row.getByTestId(id)).toBeInTheDocument();
      fireEvent.click(row.getByTestId("shelf-user-badge"));
      expect(onPowerClick).toHaveBeenCalledTimes(1);
    } finally {
      delete (document.documentElement as Partial<HTMLElement>).requestFullscreen;
      Reflect.deleteProperty(document, "fullscreenEnabled");
    }
  });

  it("answers taps: an icon, Recents, the home line, power", () => {
    const props = { onDockAppClick: vi.fn(), onPhoneRecents: vi.fn(), onPhoneHome: vi.fn(), onPowerClick: vi.fn() };
    render(shelf(props));
    fireEvent.click(screen.getByTestId("phone-dock-app-store"));
    expect(props.onDockAppClick).toHaveBeenCalledExactlyOnceWith("store");
    fireEvent.click(screen.getByTestId("shelf-recents-button"));
    fireEvent.click(screen.getByTestId("shelf-home-handle"));
    fireEvent.click(screen.getByTestId("shelf-power-button"));
    for (const fn of [props.onPhoneRecents, props.onPhoneHome, props.onPowerClick]) expect(fn).toHaveBeenCalledTimes(1);
  });

  it("takes a swipe up anywhere on the thin row as Home, and the click that ends it presses nothing", () => {
    const props = { onPhoneHome: vi.fn(), onPowerClick: vi.fn() };
    vi.spyOn(performance, "now").mockImplementation(() => now);
    render(shelf(props));
    const power = screen.getByTestId("shelf-power-button");
    const at = (type: "pointerDown" | "pointerMove" | "pointerUp", y: number, t: number) => {
      now = t;
      fireEvent[type](power, { pointerId: 1, button: 0, clientX: 380, clientY: y });
    };
    at("pointerDown", 880, 1_000);
    at("pointerMove", 800, 1_100);
    at("pointerUp", 790, 1_150);
    fireEvent.click(power);
    expect(props.onPhoneHome).toHaveBeenCalledTimes(1);
    expect(props.onPowerClick).not.toHaveBeenCalled();
    fireEvent.click(power);
    expect(props.onPowerClick).toHaveBeenCalledTimes(1);
  });

  it("opens an icon's menu on a long press, not the app, and Remove from dock is in it", () => {
    vi.useFakeTimers();
    const props = { onDockAppClick: vi.fn(), onDockRemove: vi.fn() };
    render(shelf(props));
    const files = screen.getByTestId("phone-dock-app-settings");
    // A finger that moves off is no long press.
    fireEvent.pointerDown(files, { pointerId: 1, button: 0, clientX: 150, clientY: 820 });
    fireEvent.pointerMove(files, { pointerId: 1, clientX: 170, clientY: 820 });
    act(() => { vi.advanceTimersByTime(1_000); });
    expect(screen.queryByTestId("phone-dock-menu")).toBeNull();

    fireEvent.pointerDown(files, { pointerId: 1, button: 0, clientX: 150, clientY: 820 });
    act(() => { vi.advanceTimersByTime(500); });
    const menu = screen.getByTestId("phone-dock-menu");
    fireEvent.pointerUp(files, { pointerId: 1 });
    fireEvent.click(files, { detail: 1 });
    expect(props.onDockAppClick).not.toHaveBeenCalled();
    expect(menu).toBeInTheDocument();
    fireEvent.click(within(menu).getByText("shelf.removeFromDock"));
    expect(props.onDockRemove).toHaveBeenCalledExactlyOnceWith("settings");
    expect(screen.queryByTestId("phone-dock-menu")).toBeNull();
  });

  it("drops an open icon menu when the dock goes away, so it does not come back with it", () => {
    vi.useFakeTimers();
    const { rerender } = render(shelf());
    fireEvent.pointerDown(screen.getByTestId("phone-dock-app-settings"), { pointerId: 1, button: 0, clientX: 150, clientY: 820 });
    act(() => { vi.advanceTimersByTime(500); });
    expect(screen.getByTestId("phone-dock-menu")).toBeInTheDocument();
    rerender(shelf({ phoneDock: undefined }));
    rerender(shelf());
    expect(screen.getByTestId("phone-dock")).toBeInTheDocument();
    expect(screen.queryByTestId("phone-dock-menu")).toBeNull();
  });

  it("collapses to the handle under an app, and without a dock (landscape) the bar is the one it was", () => {
    const { rerender } = render(shelf({ phoneAppOpen: true }));
    expect(screen.queryByTestId("phone-dock")).toBeNull();
    expect(screen.getByTestId("shelf-phone-nav")).toHaveAttribute("data-compact", "true");
    expect(bar().style.height).toBe("calc(20px + env(safe-area-inset-bottom))");

    Object.defineProperty(window, "innerWidth", { value: 740, configurable: true });
    Object.defineProperty(window, "innerHeight", { value: 360, configurable: true });
    fireEvent(window, new Event("resize"));
    rerender(shelf({ phoneDock: undefined }));
    expect(bar()).not.toHaveAttribute("data-dock");
    expect(bar().style.height).toBe("calc(56px + env(safe-area-inset-bottom))");
    expect([...bar().querySelectorAll("button")].map((b) => b.dataset.testid))
      .toEqual(["shelf-launcher-button", "shelf-home-handle", "shelf-recents-button", "shelf-chat-button", "shelf-tray-button", "shelf-power-button"]);
  });
});
