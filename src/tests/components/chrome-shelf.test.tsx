import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen } from "@/tests/helpers/test-utils";
import ChromeShelf from "@/components/ChromeShelf";
import { desktopTranslations } from "@/lib/desktop-translations";
import type { Protection } from "@/lib/clawkeep-protection";
import { HOLD_MS, TAP_MAX_MS } from "@/lib/phone-gestures";
import { PHONE_DOCK_PX } from "@/lib/phone-home-pages";

// The shipped English strings, not a hand-copied set: a mock that drifts from
// production turns "the shield announces X" into "the mock returns X".
vi.mock("@/lib/i18n", async () => {
  const { desktopTranslations } = await import("@/lib/desktop-translations");
  return {
    // Placeholders are filled as the real `t` fills them, so a sentence that
    // carries a figure is asserted with the figure in it.
    useT: () => ({
      t: (key: string, params?: Record<string, string | number>) => {
        let text = desktopTranslations.en[key] ?? key;
        for (const [name, value] of Object.entries(params ?? {})) {
          text = text.replaceAll(`{${name}}`, String(value));
        }
        return text;
      },
    }),
  };
});

const EN = desktopTranslations.en;

function makeApp(id: string, name: string): { id: string; name: string; icon: ReactNode; isOpen: boolean; isActive: boolean; isPinned?: boolean } {
  return {
    id,
    name,
    icon: <span>{name}</span>,
    isOpen: false,
    isActive: false,
    isPinned: true,
  };
}

describe("ChromeShelf", () => {
  const baseProps = {
    apps: [makeApp("settings", "Settings")],
    onAppClick: vi.fn(),
    onLauncherClick: vi.fn(),
    onTrayClick: vi.fn(),
  };

  it("hides the ClawKeep shield when no handler is provided", () => {
    render(<ChromeShelf {...baseProps} />);

    expect(screen.queryByTestId("shelf-clawkeep-shield-button")).not.toBeInTheDocument();
  });

  it("shows the ClawKeep shield when a handler is provided", () => {
    render(
      <ChromeShelf
        {...baseProps}
        onClawKeepShieldClick={vi.fn()}
        clawAiAuthenticated
      />,
    );

    expect(screen.getByTestId("shelf-clawkeep-shield-button")).toBeInTheDocument();
  });

  it("blinks orange on a never-paired box, without calling the backup overdue", () => {
    render(
      <ChromeShelf
        {...baseProps}
        onClawKeepShieldClick={vi.fn()}
        clawAiAuthenticated
        clawkeepStatus={{ protection: null, unconfigured: true, busy: false, restoring: false }}
      />,
    );

    const shield = screen.getByTestId("shelf-clawkeep-shield-button");
    expect(shield).toHaveAttribute("title", EN["shelf.clawkeepNotSetUp"]);
    const icon = shield.querySelector("[data-glyph]");
    // Orange and blinking, so the invitation is noticed on a shelf nobody is
    // looking at. It used to sit there static and sky-blue.
    expect(icon?.className).toContain("text-orange-300");
    expect(icon?.className).toContain("clawkeep-shelf-glow-orange");
    expect(shield.querySelector(".clawkeep-shelf-pulse")).not.toBeNull();
    // Still not the RED overdue alert: nothing is late on a box that has never
    // been paired.
    expect(icon?.className).not.toContain("clawkeep-shelf-glow-red");
  });

  it("goes amber, not red, once a box that WAS protected has drifted", () => {
    // ClawKeep's own card paints a lapsed box amber and a never-protected one
    // red. The shelf has to agree, or the distinction only exists on the
    // screen the owner has not opened.
    render(
      <ChromeShelf
        {...baseProps}
        onClawKeepShieldClick={vi.fn()}
        clawAiAuthenticated
        clawkeepStatus={{ protection: { state: "lapsed", reason: "stale" }, unconfigured: false, busy: false, restoring: false }}
      />,
    );

    const shield = screen.getByTestId("shelf-clawkeep-shield-button");
    expect(shield).toHaveAttribute("title", EN["shelf.clawkeepStale"]);
    const icon = shield.querySelector("[data-glyph]");
    expect(icon?.className).toContain("text-amber-400");
    expect(icon?.className).not.toContain("clawkeep-shelf-glow-red");
  });

  it("keeps the red alert on a PAIRED box that has never backed up", () => {
    // Distinct from the never-paired case above: pairing is the opt-in, so a
    // paired box with nothing in the cloud is genuinely unprotected and keeps
    // the red alert it has always had. Only `paired: false` earns the calm
    // setup shield (TASK-510).
    render(
      <ChromeShelf
        {...baseProps}
        onClawKeepShieldClick={vi.fn()}
        clawAiAuthenticated
        clawkeepStatus={{ protection: { state: "unprotected", reason: "never" }, unconfigured: false, busy: false, restoring: false }}
      />,
    );

    const icon = screen.getByTestId("shelf-clawkeep-shield-button")
      .querySelector("[data-glyph]");
    expect(icon?.className).toContain("clawkeep-shelf-glow-red");
    expect(icon?.className).not.toContain("text-amber-400");
  });

  it("says which kind of unprotected it is, instead of leaving it to the colour", () => {
    // Amber-vs-red is the whole point of the two states above, and hue is not
    // an announcement: a screen reader got "ClawKeep backup overdue" for both
    // (WCAG 2.2 SC 1.4.1). "Overdue" was wrong for the other two reasons too —
    // a run that ran and failed is not late, and neither is one refusing to
    // start.
    const say = (protection: Protection) => {
      const { unmount } = render(
        <ChromeShelf
          {...baseProps}
          onClawKeepShieldClick={vi.fn()}
          clawAiAuthenticated
          clawkeepStatus={{ protection, unconfigured: false, busy: false, restoring: false }}
        />,
      );
      const shield = screen.getByTestId("shelf-clawkeep-shield-button");
      const title = shield.getAttribute("title");
      // The tooltip and the accessible name are the same sentence, so nobody
      // gets the vaguer of the two.
      expect(shield).toHaveAttribute("aria-label", title as string);
      unmount();
      return title;
    };

    const said = [
      say({ state: "lapsed", reason: "stale" }),
      say({ state: "lapsed", reason: "error" }),
      say({ state: "lapsed", reason: "blocked" }),
      say({ state: "unprotected", reason: "never" }),
    ];
    expect(said).toEqual([
      EN["shelf.clawkeepStale"],
      EN["shelf.clawkeepFailed"],
      EN["shelf.clawkeepBlocked"],
      EN["shelf.clawkeepNeverBackedUp"],
    ]);
    expect(new Set(said).size).toBe(said.length);
    expect(say({ state: "protected", reason: "ok" })).toBe(EN["shelf.openClawKeep"]);
  });

  it("says why a backup was REFUSED, with sizes, instead of a bare \"failed\"", () => {
    // The daemon would not upload: the account cannot hold the backup, or its
    // usage could not be counted. "Last backup failed — open to see why" told
    // the owner of a full account nothing they could act on from the shelf.
    const say = (protection: Protection, refusal: unknown) => {
      const { unmount } = render(
        <ChromeShelf
          {...baseProps}
          onClawKeepShieldClick={vi.fn()}
          clawAiAuthenticated
          clawkeepStatus={{
            protection, unconfigured: false, busy: false, restoring: false,
            refusal: refusal as never,
          }}
        />,
      );
      const shield = screen.getByTestId("shelf-clawkeep-shield-button");
      const title = shield.getAttribute("title");
      expect(shield).toHaveAttribute("aria-label", title as string);
      unmount();
      return title;
    };
    const failed: Protection = { state: "lapsed", reason: "error" };
    // 1.2 GB needed, 307 MB free — the figures the ClawKeep card prints.
    const noRoom = { kind: "quota_full", neededBytes: 1_288_490_189, freeBytes: 322_122_547 };

    expect(say(failed, noRoom)).toBe(
      "Last ClawKeep backup needs 1.2 GB but only 307 MB is free — open to see your options",
    );
    // Nothing free at all is "0 B", not a missing figure.
    expect(say(failed, { ...noRoom, freeBytes: 0 })).toBe(
      "Last ClawKeep backup needs 1.2 GB but only 0 B is free — open to see your options",
    );
    expect(say(failed, { kind: "usage_unverified", neededBytes: 5, freeBytes: 0 })).toBe(
      EN["shelf.clawkeepUsageUnverified"],
    );
    // A near miss — 1.24 GB against 1.21 GB — is not "needs 1.2 GB but only
    // 1.2 GB is free".
    expect(say(failed, { kind: "quota_full", neededBytes: 1_331_439_862, freeBytes: 1_299_227_607 })).toBe(
      "Last ClawKeep backup needs 1.24 GB but only 1.21 GB is free — open to see your options",
    );
    // No raw byte count, and no unfilled placeholder, ever reaches the shelf.
    for (const title of [say(failed, noRoom), say(failed, { ...noRoom, freeBytes: 0 })]) {
      expect(title).not.toMatch(/\d{7,}|[{}]/);
    }

    // A failure that recorded no refusal keeps the sentence it had …
    expect(say(failed, null)).toBe(EN["shelf.clawkeepFailed"]);
    expect(say(failed, undefined)).toBe(EN["shelf.clawkeepFailed"]);
    // … and a refusal is the reason behind an "error", never a verdict of its
    // own: a box that has moved on, or lapsed for another reason, says that.
    expect(say({ state: "protected", reason: "ok" }, noRoom)).toBe(EN["shelf.openClawKeep"]);
    expect(say({ state: "lapsed", reason: "stale" }, noRoom)).toBe(EN["shelf.clawkeepStale"]);
    expect(say({ state: "lapsed", reason: "blocked" }, noRoom)).toBe(EN["shelf.clawkeepBlocked"]);
  });

  it("lets a live verdict win over unconfigured if both ever arrive together", () => {
    render(
      <ChromeShelf
        {...baseProps}
        onClawKeepShieldClick={vi.fn()}
        clawAiAuthenticated
        clawkeepStatus={{ protection: { state: "lapsed", reason: "stale" }, unconfigured: true, busy: false, restoring: false }}
      />,
    );

    expect(screen.getByTestId("shelf-clawkeep-shield-button"))
      .toHaveAttribute("title", EN["shelf.clawkeepStale"]);
  });

  it("has exactly one App Launcher button", () => {
    // The desktop branch carried a second, `sm:hidden` copy that could never be
    // seen (anything under 768px renders the mobile bar instead) but was always
    // in the DOM: two elements answered the test id — a strict-locator failure —
    // and assistive tech was offered the same control twice.
    render(<ChromeShelf {...baseProps} />);

    expect(screen.getAllByTestId("shelf-launcher-button")).toHaveLength(1);
    // The grid of small squares, out of the icon font.
    expect(screen.getByTestId("shelf-launcher-button").querySelector(".material-symbols-rounded")).toHaveTextContent(/^apps$/);
    expect(screen.getAllByRole("button", { name: EN["shelf.appLauncher"] })).toHaveLength(1);
  });

  it("closes a shelf context menu on Escape", () => {
    // Neither menu takes focus, so nothing on the page was listening for the
    // key: a click somewhere harmless was the only way out.
    render(<ChromeShelf {...baseProps} onShelfSettings={vi.fn()} />);

    fireEvent.contextMenu(screen.getByTestId("shelf-app-settings"));
    expect(screen.getByText(EN["shelf.unpinFromShelf"])).toBeInTheDocument();

    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.queryByText(EN["shelf.unpinFromShelf"])).not.toBeInTheDocument();
  });

  it("draws its bar as a flat tint and its menus with no blur under their opaque fill", () => {
    // A backdrop blur on the bar was redone over the WHOLE bar whenever
    // anything changed under any part of it — the mascot standing on it, the
    // shield's pulse, a window beneath. The menus are opaque, so a blur under
    // them could never be seen at all.
    const { container } = render(<ChromeShelf {...baseProps} onShelfSettings={vi.fn()} />);
    const bar = container.querySelector("[data-mascot-ground]") as HTMLElement;
    expect(bar.style.background).toBe("rgba(10, 14, 18, 0.8)");
    expect(bar.getAttribute("style")).not.toMatch(/backdrop/);

    fireEvent.contextMenu(screen.getByTestId("shelf-app-settings"));
    const appMenu = screen.getByText(EN["shelf.unpinFromShelf"]).closest("div.fixed") as HTMLElement;
    expect(appMenu.className).toContain("bg-[#2d2d2d]");
    expect(appMenu.className).not.toMatch(/backdrop-blur/);
    fireEvent.keyDown(window, { key: "Escape" });

    fireEvent.contextMenu(bar);
    const shelfMenu = screen.getByText(EN["shelf.shelfSettings"]).closest("div.fixed") as HTMLElement;
    expect(shelfMenu.className).toContain("bg-[#2d2d2d]");
    expect(shelfMenu.className).not.toMatch(/backdrop-blur/);
  });
});

describe("the phone bar", () => {
  const baseProps = {
    apps: [makeApp("settings", "Settings")],
    onAppClick: vi.fn(),
    onLauncherClick: vi.fn(),
    onTrayClick: vi.fn(),
  };

  beforeEach(() => {
    Object.defineProperty(window, "innerWidth", { value: 390, configurable: true });
    Object.defineProperty(window, "innerHeight", { value: 844, configurable: true });
  });

  afterEach(() => {
    Object.defineProperty(window, "innerWidth", { value: 1024, configurable: true });
    Object.defineProperty(window, "innerHeight", { value: 768, configurable: true });
  });

  describe("upright (TASK-3946)", () => {
    const at = (type: string, x: number, y: number, init = {}) => new PointerEvent(type, { bubbles: true, cancelable: true, pointerId: 1, pointerType: "touch", button: 0, clientX: x, clientY: y, ...init });
    const dockOf = (ids: string[]) => ({
      cols: 4,
      apps: ids.map((id) => ({ id, name: id.toUpperCase(), icon: <span /> })),
      onOpen: vi.fn(),
      onMenu: vi.fn(),
    });
    const bar = () => document.querySelector<HTMLElement>("[data-mascot-ground]")!;

    it("is a dock and nothing else of the bar: its apps in order, named, without labels", () => {
      const dock = dockOf(["clawbox", "browser", "files", "settings"]);
      render(<ChromeShelf {...baseProps} showChatButton onChatClick={vi.fn()} onPowerClick={vi.fn()} phoneDock={dock} />);
      const icons = [...screen.getByTestId("phone-dock").querySelectorAll<HTMLElement>("[data-dock-app]")];
      expect(icons.map((el) => el.dataset.dockApp)).toEqual(["clawbox", "browser", "files", "settings"]);
      expect(icons.map((el) => el.getAttribute("aria-label"))).toEqual(["CLAWBOX", "BROWSER", "FILES", "SETTINGS"]);
      expect(icons.map((el) => el.textContent)).toEqual(["", "", "", ""]);
      // In the grid's columns, however many there are.
      expect(icons.map((el) => el.parentElement!.style.width)).toEqual(["25%", "25%", "25%", "25%"]);
      for (const id of ["shelf-tray", "shelf-launcher-button", "shelf-home-handle", "shelf-chat-button", "shelf-fullscreen-button", "shelf-power-button"]) {
        expect(screen.queryByTestId(id), id).not.toBeInTheDocument();
      }
      expect(bar().style.background).toBe("transparent");
      expect(bar().style.height).toContain(`${PHONE_DOCK_PX}px`);
      expect(bar().style.height).toContain("safe-area-inset-bottom");
      fireEvent.click(icons[2]);
      expect(dock.onOpen).toHaveBeenCalledWith("files");
    });

    it("leaves no gap for an app that is not there", () => {
      render(<ChromeShelf {...baseProps} phoneDock={dockOf(["clawbox", "files", "settings"])} />);
      const cells = [...screen.getByTestId("phone-dock").querySelectorAll("[data-dock-app]")].map((el) => el.parentElement!);
      expect(cells).toHaveLength(3);
      expect(cells[0].nextElementSibling).toBe(cells[1]);
      expect(cells[1].nextElementSibling).toBe(cells[2]);
      expect(screen.getByTestId("phone-dock").className).toContain("justify-center");
    });

    it("swipes up to Home, and to Recents when held, without opening the icon under the finger", () => {
      vi.useFakeTimers();
      try {
        const dock = dockOf(["clawbox", "browser", "files", "settings"]);
        const onPhoneHome = vi.fn();
        const onPhoneRecents = vi.fn();
        render(<ChromeShelf {...baseProps} phoneDock={dock} onPhoneHome={onPhoneHome} onPhoneRecents={onPhoneRecents} />);
        const files = screen.getByTestId("phone-dock-files");
        const swipe = (hold: number) => {
          fireEvent(files, at("pointerdown", 200, 800));
          fireEvent(files, at("pointermove", 200, 760));
          fireEvent(files, at("pointermove", 200, 700));
          act(() => { vi.advanceTimersByTime(hold); });
          fireEvent(files, at("pointerup", 200, 700));
          fireEvent.click(files, { detail: 1 });
        };
        swipe(0);
        expect(onPhoneHome).toHaveBeenCalledTimes(1);
        expect(onPhoneRecents).not.toHaveBeenCalled();
        swipe(HOLD_MS + 50);
        expect(onPhoneRecents).toHaveBeenCalledTimes(1);
        expect(onPhoneHome).toHaveBeenCalledTimes(1);
        expect(dock.onOpen).not.toHaveBeenCalled();
        // A finger's drag ends in no click: the next Enter is not that one.
        fireEvent(files, at("pointerdown", 200, 800));
        fireEvent(files, at("pointermove", 200, 700));
        fireEvent(files, at("pointerup", 200, 700));
        fireEvent.click(files, { detail: 0 });
        expect(dock.onOpen).toHaveBeenCalledTimes(1);
      } finally { vi.useRealTimers(); }
    });

    it("takes the next press after one that ended unheard, not a second finger", () => {
      const onPhoneHome = vi.fn();
      render(<ChromeShelf {...baseProps} phoneDock={dockOf(["files"])} onPhoneHome={onPhoneHome} />);
      const files = screen.getByTestId("phone-dock-files");
      const up = (pointerId: number, isPrimary: boolean) => {
        fireEvent(files, at("pointerdown", 200, 800, { pointerId, isPrimary }));
        fireEvent(files, at("pointermove", 200, 700, { pointerId, isPrimary }));
        fireEvent(files, at("pointerup", 200, 700, { pointerId, isPrimary }));
      };
      fireEvent(files, at("pointerdown", 200, 800, { isPrimary: true }));
      up(2, false);
      expect(onPhoneHome).not.toHaveBeenCalled();
      up(3, true);
      expect(onPhoneHome).toHaveBeenCalledTimes(1);
    });

    it("opens the icon's menu for a held touch and a right click, not the shelf's", () => {
      vi.useFakeTimers();
      try {
        const dock = dockOf(["clawbox", "browser", "files", "settings"]);
        render(<ChromeShelf {...baseProps} phoneDock={dock} />);
        const files = screen.getByTestId("phone-dock-files");
        fireEvent(files, at("pointerdown", 200, 800));
        // Android's own long press comes while the finger is still down.
        fireEvent.contextMenu(files, { clientX: 200, clientY: 800 });
        expect(dock.onMenu).not.toHaveBeenCalled();
        act(() => { vi.advanceTimersByTime(TAP_MAX_MS + 50); });
        fireEvent(files, at("pointerup", 200, 800));
        fireEvent.click(files, { detail: 1 });
        expect(dock.onMenu.mock.calls).toEqual([["files", 200, 800]]);
        expect(dock.onOpen).not.toHaveBeenCalled();
        fireEvent.contextMenu(files, { clientX: 30, clientY: 40 });
        expect(dock.onMenu).toHaveBeenLastCalledWith("files", 30, 40);
        expect(screen.queryByText(EN["shelf.shelfSettings"])).not.toBeInTheDocument();
      } finally { vi.useRealTimers(); }
    });

    it("has a button for Recents and for the system panel, for who cannot swipe", () => {
      const onPhoneRecents = vi.fn();
      const onPowerClick = vi.fn();
      render(<ChromeShelf {...baseProps} phoneDock={dockOf(["files"])} onPhoneRecents={onPhoneRecents} onPowerClick={onPowerClick} />);
      fireEvent.click(screen.getByRole("button", { name: EN["shelf.recents"] }));
      expect(onPhoneRecents).toHaveBeenCalledTimes(1);
      fireEvent.click(screen.getByRole("button", { name: EN["shelf.systemPanel"] }));
      expect(onPowerClick).toHaveBeenCalledTimes(1);
    });

    it("gives way to the handle strip under a full-screen app", () => {
      render(<ChromeShelf {...baseProps} phoneDock={dockOf(["files"])} phoneAppOpen />);
      expect(screen.queryByTestId("phone-dock")).not.toBeInTheDocument();
      expect(screen.getByTestId("shelf-phone-nav")).toHaveAttribute("data-compact");
      expect(screen.getByTestId("shelf-back-button")).toBeInTheDocument();
    });
  });

  it("draws the gesture handle and the recents button where the open-apps row was, between the launcher and the tray", () => {
    // TASK-3302: every open app, minimized ones included, is a card in
    // Recents; the home bar keeps the launcher, the chat crab and power —
    // in landscape (upright has no launcher, TASK-3386).
    Object.defineProperty(window, "innerWidth", { value: 740, configurable: true });
    Object.defineProperty(window, "innerHeight", { value: 360, configurable: true });
    const onPhoneHome = vi.fn();
    const onPhoneRecents = vi.fn();
    const files = { ...makeApp("files", "Files"), isOpen: true, isPinned: false };
    const { container } = render(
      <ChromeShelf
        {...baseProps}
        apps={[makeApp("settings", "Settings"), files]}
        showChatButton
        onChatClick={vi.fn()}
        onPhoneHome={onPhoneHome}
        onPhoneRecents={onPhoneRecents}
      />,
    );

    const nav = screen.getByTestId("shelf-phone-nav");
    expect(screen.queryByTestId("shelf-mobile-apps")).not.toBeInTheDocument();
    expect(container.querySelector('[data-testid^="shelf-app-"]')).toBeNull();
    for (const id of ["shelf-launcher-button", "shelf-chat-button", "shelf-power-button"]) {
      expect(screen.getByTestId(id)).toBeInTheDocument();
      expect(nav).not.toContainElement(screen.getByTestId(id));
    }
    // In flow, after the launcher and before the tray.
    const launcher = screen.getByTestId("shelf-launcher-button");
    const tray = screen.getByTestId("shelf-tray");
    expect(launcher.compareDocumentPosition(nav) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(nav.compareDocumentPosition(tray) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    // The gesture zone takes the touch from the browser; no back button at home.
    expect(nav.style.touchAction).toBe("none");
    expect(screen.queryByTestId("shelf-back-button")).not.toBeInTheDocument();

    // Every gesture has a named button.
    const handle = screen.getByRole("button", { name: EN["shelf.home"] });
    expect(handle).toBe(screen.getByTestId("shelf-home-handle"));
    fireEvent.click(handle);
    expect(onPhoneHome).toHaveBeenCalledTimes(1);
    const recents = screen.getByRole("button", { name: EN["shelf.recents"] });
    expect(recents).toHaveAttribute("aria-expanded", "false");
    fireEvent.click(recents);
    expect(onPhoneRecents).toHaveBeenCalledTimes(1);
  });

  it("keeps its outer height at home and collapses to the handle strip while an app is open", () => {
    const onPhoneBack = vi.fn();
    const props = { ...baseProps, showChatButton: true, onChatClick: vi.fn(), onPhoneBack };
    const { container, rerender } = render(<ChromeShelf {...props} />);
    const bar = container.querySelector("[data-mascot-ground]") as HTMLElement;
    // The phone's icon grid relies on this height.
    expect(bar.style.height).toBe("calc(56px + env(safe-area-inset-bottom))");

    rerender(<ChromeShelf {...props} phoneAppOpen phoneRecentsOpen />);
    expect(bar.style.height).toBe("calc(20px + env(safe-area-inset-bottom))");
    expect(bar.style.background).toBe("transparent");
    const nav = screen.getByTestId("shelf-phone-nav");
    expect(nav).toHaveAttribute("data-compact", "true");
    // Only the strip: no launcher, no tray — back, the handle and recents.
    expect(screen.queryByTestId("shelf-launcher-button")).not.toBeInTheDocument();
    expect(screen.queryByTestId("shelf-tray")).not.toBeInTheDocument();
    expect(screen.getByTestId("shelf-home-handle")).toBeInTheDocument();
    expect(screen.getByTestId("shelf-recents-button")).toHaveAttribute("aria-expanded", "true");
    const back = screen.getByRole("button", { name: EN["shelf.back"] });
    fireEvent.click(back);
    expect(onPhoneBack).toHaveBeenCalledTimes(1);

    // Home again: the full bar, at its height.
    rerender(<ChromeShelf {...props} />);
    expect(bar.style.height).toBe("calc(56px + env(safe-area-inset-bottom))");
    expect(screen.getByTestId("shelf-power-button")).toBeInTheDocument();
  });

  describe("gestures on the handle", () => {
    let now = 0;
    beforeEach(() => {
      now = 1_000;
      vi.spyOn(performance, "now").mockImplementation(() => now);
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    });
    afterEach(() => {
      vi.useRealTimers();
      vi.restoreAllMocks();
    });
    const press = (el: Element, type: "pointerDown" | "pointerMove" | "pointerUp", y: number, at: number) => {
      now = at;
      fireEvent[type](el, { pointerId: 7, button: 0, clientX: 195, clientY: y });
    };

    it("goes Home on a swipe up, and the click that ends the drag is not a second tap", () => {
      const onPhoneHome = vi.fn();
      const onPhoneRecents = vi.fn();
      render(<ChromeShelf {...baseProps} phoneAppOpen onPhoneHome={onPhoneHome} onPhoneRecents={onPhoneRecents} />);
      const handle = screen.getByTestId("shelf-home-handle");
      press(handle, "pointerDown", 830, 1_000);
      press(handle, "pointerMove", 800, 1_040);
      press(handle, "pointerMove", 760, 1_080);
      press(handle, "pointerUp", 750, 1_100);
      expect(onPhoneHome).toHaveBeenCalledTimes(1);
      fireEvent.click(handle);
      expect(onPhoneHome).toHaveBeenCalledTimes(1);
      // The next plain tap is a tap again.
      fireEvent.click(handle);
      expect(onPhoneHome).toHaveBeenCalledTimes(2);
      expect(onPhoneRecents).not.toHaveBeenCalled();
    });

    it("opens Recents when the swipe up pauses, while the finger is still down", () => {
      const onPhoneHome = vi.fn();
      const onPhoneRecents = vi.fn();
      render(<ChromeShelf {...baseProps} phoneAppOpen onPhoneHome={onPhoneHome} onPhoneRecents={onPhoneRecents} />);
      const handle = screen.getByTestId("shelf-home-handle");
      press(handle, "pointerDown", 830, 1_000);
      press(handle, "pointerMove", 790, 1_040);
      press(handle, "pointerMove", 760, 1_080);
      now = 1_080 + 400;
      act(() => { vi.advanceTimersByTime(400); });
      expect(onPhoneRecents).toHaveBeenCalledTimes(1);
      press(handle, "pointerUp", 760, 1_600);
      expect(onPhoneHome).not.toHaveBeenCalled();
      expect(onPhoneRecents).toHaveBeenCalledTimes(1);
    });

    it("does nothing for a short slow drag", () => {
      const onPhoneHome = vi.fn();
      const onPhoneRecents = vi.fn();
      render(<ChromeShelf {...baseProps} phoneAppOpen onPhoneHome={onPhoneHome} onPhoneRecents={onPhoneRecents} />);
      const handle = screen.getByTestId("shelf-home-handle");
      press(handle, "pointerDown", 830, 1_000);
      press(handle, "pointerMove", 818, 1_300);
      press(handle, "pointerUp", 815, 1_700);
      expect(onPhoneHome).not.toHaveBeenCalled();
      expect(onPhoneRecents).not.toHaveBeenCalled();
    });

    it("follows a mouse drag that leaves the 20px strip on its first move, and still answers plain clicks", () => {
      // A mouse pointer is not captured on its own: the browser sends each of
      // its events to the element under it, or to the element holding it.
      const holder = new Map<number, Element>();
      Object.assign(Element.prototype, {
        setPointerCapture(this: Element, id: number) { holder.set(id, this); },
        hasPointerCapture(this: Element, id: number) { return holder.get(id) === this; },
        releasePointerCapture(this: Element, id: number) { if (holder.get(id) === this) holder.delete(id); },
      });
      try {
        const onPhoneHome = vi.fn();
        const onPhoneRecents = vi.fn();
        render(<ChromeShelf {...baseProps} phoneAppOpen onPhoneHome={onPhoneHome} onPhoneRecents={onPhoneRecents} />);
        const handle = screen.getByTestId("shelf-home-handle");
        const mouse = (from: Element, type: "pointerDown" | "pointerMove" | "pointerUp", y: number, at: number, pointerId = 1) => {
          now = at;
          fireEvent[type](type === "pointerDown" ? from : holder.get(pointerId) ?? document.body, { pointerId, pointerType: "mouse", button: 0, clientX: 195, clientY: y });
        };
        // Straight up and out of the strip: every move and the release land above it.
        mouse(handle, "pointerDown", 834, 1_000);
        mouse(handle, "pointerMove", 800, 1_030);
        mouse(handle, "pointerMove", 780, 1_060);
        mouse(handle, "pointerUp", 776, 1_080);
        expect(onPhoneHome).toHaveBeenCalledTimes(1);
        // Nothing is left holding the handle: the next drag goes Home too …
        mouse(handle, "pointerDown", 834, 2_000, 2);
        mouse(handle, "pointerMove", 790, 2_030, 2);
        mouse(handle, "pointerUp", 780, 2_060, 2);
        expect(onPhoneHome).toHaveBeenCalledTimes(2);
        // … and a plain click on a button is still that button's.
        const recents = screen.getByTestId("shelf-recents-button");
        mouse(recents, "pointerDown", 834, 3_000, 3);
        mouse(recents, "pointerUp", 834, 3_080, 3);
        fireEvent.click(recents);
        expect(onPhoneRecents).toHaveBeenCalledTimes(1);
        expect(onPhoneHome).toHaveBeenCalledTimes(2);
      } finally {
        for (const name of ["setPointerCapture", "hasPointerCapture", "releasePointerCapture"]) delete (Element.prototype as unknown as Record<string, unknown>)[name];
      }
    });
  });

  it("fills the phone bar more opaquely than the desktop shelf, so the icons scrolling under it do not read through", () => {
    // The phone's icon grid scrolls UNDER the bar. At the shelf's 0.8 the
    // tiles and their white labels showed through sharp — readable ghost
    // text, where the old blur left only a glow — so the phone bar is 0.93.
    const { container } = render(<ChromeShelf {...baseProps} />);
    const bar = container.querySelector("[data-mascot-ground]") as HTMLElement;
    expect(screen.getByTestId("shelf-phone-nav")).toBeInTheDocument();
    expect(bar.style.background).toBe("rgba(10, 14, 18, 0.93)");
    expect(bar.getAttribute("style")).not.toMatch(/backdrop/);
    // The same hairline as the desktop shelf.
    expect(bar.style.borderTop).toBe("1px solid rgba(255, 255, 255, 0.1)");

    // A phone in landscape is the phone bar too.
    act(() => {
      Object.defineProperty(window, "innerWidth", { value: 667, configurable: true });
      Object.defineProperty(window, "innerHeight", { value: 375, configurable: true });
      window.dispatchEvent(new Event("resize"));
    });
    expect(bar.style.background).toBe("rgba(10, 14, 18, 0.93)");

    // Widened past the phone layout, it is the desktop shelf again, at the
    // shelf's own fill (the one kiosk/extension/bar.js copies).
    act(() => {
      Object.defineProperty(window, "innerWidth", { value: 1024, configurable: true });
      Object.defineProperty(window, "innerHeight", { value: 768, configurable: true });
      window.dispatchEvent(new Event("resize"));
    });
    expect(screen.queryByTestId("shelf-phone-nav")).not.toBeInTheDocument();
    expect(bar.style.background).toBe("rgba(10, 14, 18, 0.8)");
  });

  it("keeps the chat button in the tray, out of the scrolling app row, in the desktop bar's order", () => {
    // A phone in landscape (or a small tablet): narrower than 768 and wider
    // than it is tall — the phone bar that also draws the clock. It sat
    // in the app row for a moment, after every open app: with a handful open
    // the row overflows, and the one button that opens the assistant scrolled
    // out of sight with them.
    Object.defineProperty(window, "innerWidth", { value: 667, configurable: true });
    Object.defineProperty(window, "innerHeight", { value: 375, configurable: true });
    const onChatClick = vi.fn();
    const files = { ...makeApp("files", "Files"), isOpen: true, isPinned: false };
    render(
      <ChromeShelf {...baseProps} apps={[makeApp("settings", "Settings"), files]} showChatButton onChatClick={onChatClick} />,
    );

    const chat = screen.getByTestId("shelf-chat-button");
    expect(screen.getByTestId("shelf-phone-nav")).not.toContainElement(chat);
    // Ahead of the clock, where the desktop bar keeps it.
    const tray = screen.getByTestId("shelf-tray-button");
    expect(chat.compareDocumentPosition(tray) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();

    fireEvent.click(chat);
    expect(onChatClick).toHaveBeenCalledTimes(1);
  });
});

describe("the fullscreen button", () => {
  // The shelf offers fullscreen only while there is one to enter. It used to
  // turn into an "exit fullscreen" button and stay on the bar — a control
  // nobody needs on a screen the desktop already fills (the browser's own
  // gesture leaves), and on the box's own screen the one button that could
  // take the desktop OUT of the mode it is meant to be in.
  const baseProps = {
    apps: [makeApp("settings", "Settings")],
    onAppClick: vi.fn(),
    onLauncherClick: vi.fn(),
    onTrayClick: vi.fn(),
  };
  const realMatchMedia = window.matchMedia;

  function setWindowSize(key: "innerWidth" | "innerHeight" | "outerWidth" | "outerHeight", value: number) {
    Object.defineProperty(window, key, { value, configurable: true });
  }

  /** The page's own fullscreen: `document.fullscreenElement`, and its event. */
  function setFullscreenElement(el: Element | null) {
    Object.defineProperty(document, "fullscreenElement", { value: el, configurable: true });
    act(() => {
      document.dispatchEvent(new Event("fullscreenchange"));
    });
  }

  /** The browser's fullscreen (F11, `--kiosk`): only the media query says so. */
  function mockDisplayModeFullscreen(initial: boolean) {
    const listeners = new Set<() => void>();
    const list = {
      matches: initial,
      media: "(display-mode: fullscreen)",
      addEventListener: (_: string, fn: () => void) => listeners.add(fn),
      removeEventListener: (_: string, fn: () => void) => listeners.delete(fn),
    };
    vi.mocked(window.matchMedia).mockImplementation((query: string) =>
      (query === list.media ? list : { matches: false, media: query, addEventListener: vi.fn(), removeEventListener: vi.fn() }) as unknown as MediaQueryList,
    );
    return {
      set(matches: boolean) {
        list.matches = matches;
        act(() => listeners.forEach((fn) => fn()));
      },
      listeners,
    };
  }

  beforeEach(() => {
    // A page that is the whole window, as under F11: no browser chrome.
    setWindowSize("innerWidth", 1024);
    setWindowSize("innerHeight", 768);
    setWindowSize("outerWidth", 1024);
    setWindowSize("outerHeight", 768);
    // A browser that can be asked for fullscreen; jsdom is not one.
    Object.defineProperty(document.documentElement, "requestFullscreen", { value: () => Promise.resolve(), configurable: true });
  });

  afterEach(() => {
    Object.defineProperty(window, "matchMedia", { value: realMatchMedia, configurable: true, writable: true });
    delete (document as { fullscreenElement?: unknown }).fullscreenElement;
    delete (document.documentElement as { requestFullscreen?: unknown }).requestFullscreen;
  });

  it("is offered, named, while the page is not fullscreen — and asks for it", () => {
    const requestFullscreen = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(document.documentElement, "requestFullscreen", { value: requestFullscreen, configurable: true });
    render(<ChromeShelf {...baseProps} />);

    const button = screen.getByTestId("shelf-fullscreen-button");
    expect(button).toHaveAttribute("title", EN["shelf.fullscreen"]);
    expect(button).toHaveAttribute("aria-label", EN["shelf.fullscreen"]);
    fireEvent.click(button);
    expect(requestFullscreen).toHaveBeenCalledTimes(1);
  });

  it("is not offered where the browser cannot be asked for fullscreen", () => {
    // An iPhone's Safari has no element fullscreen: the button did nothing.
    delete (document.documentElement as { requestFullscreen?: unknown }).requestFullscreen;
    expect("requestFullscreen" in document.documentElement).toBe(false);
    render(<ChromeShelf {...baseProps} />);

    expect(screen.queryByTestId("shelf-fullscreen-button")).not.toBeInTheDocument();
    // The rest of the bar is as it was.
    expect(screen.getByTestId("shelf-tray-button")).toBeInTheDocument();
    expect(screen.getByTestId("shelf-power-button")).toBeInTheDocument();
  });

  it("does not throw when the request answers no promise", () => {
    // Older engines returned nothing from requestFullscreen().
    Object.defineProperty(document.documentElement, "requestFullscreen", { value: () => undefined, configurable: true });
    render(<ChromeShelf {...baseProps} />);

    expect(() => fireEvent.click(screen.getByTestId("shelf-fullscreen-button"))).not.toThrow();
  });

  it("leaves the bar once the page is fullscreen, and comes back when it is not", () => {
    render(<ChromeShelf {...baseProps} />);
    expect(screen.getByTestId("shelf-fullscreen-button")).toBeInTheDocument();

    setFullscreenElement(document.documentElement);
    expect(screen.queryByTestId("shelf-fullscreen-button")).not.toBeInTheDocument();
    // Nothing takes its place: no exit button, under any name.
    expect(document.body.textContent).not.toContain("fullscreen_exit");
    // The buttons either side of it are untouched.
    expect(screen.getByTestId("shelf-tray-button")).toBeInTheDocument();
    expect(screen.getByTestId("shelf-power-button")).toBeInTheDocument();

    setFullscreenElement(null);
    expect(screen.getByTestId("shelf-fullscreen-button")).toBeInTheDocument();
  });

  it("is not drawn at all on a page that mounts already fullscreen", () => {
    Object.defineProperty(document, "fullscreenElement", { value: document.documentElement, configurable: true });
    render(<ChromeShelf {...baseProps} />);

    expect(screen.queryByTestId("shelf-fullscreen-button")).not.toBeInTheDocument();
  });

  it("is hidden while the BROWSER is fullscreen (F11, a kiosk window), where no element is", () => {
    // `document.fullscreenElement` is null under F11 and `--kiosk`; the button
    // there offered a fullscreen the screen already had.
    const displayMode = mockDisplayModeFullscreen(true);
    render(<ChromeShelf {...baseProps} />);
    expect(screen.queryByTestId("shelf-fullscreen-button")).not.toBeInTheDocument();

    displayMode.set(false);
    expect(screen.getByTestId("shelf-fullscreen-button")).toBeInTheDocument();

    displayMode.set(true);
    expect(screen.queryByTestId("shelf-fullscreen-button")).not.toBeInTheDocument();
  });

  it("counts a zoomed page as the whole window: zoom scales both axes alike", () => {
    // Measured on the box's own screen at 110%: 1920×1080 outside, 1745×982 in.
    setWindowSize("outerWidth", 1920);
    setWindowSize("outerHeight", 1080);
    setWindowSize("innerWidth", 1745);
    setWindowSize("innerHeight", 982);
    mockDisplayModeFullscreen(true);
    render(<ChromeShelf {...baseProps} />);

    expect(screen.queryByTestId("shelf-fullscreen-button")).not.toBeInTheDocument();
  });

  it("stays while a fullscreen browser WINDOW still shows its toolbar, and goes when the toolbar does", () => {
    // A Mac's green-button fullscreen keeps the tab strip and address bar and
    // still answers `display-mode: fullscreen`. The button is the only thing
    // on the page that makes the desktop fill that screen.
    setWindowSize("outerWidth", 1440);
    setWindowSize("outerHeight", 900);
    setWindowSize("innerWidth", 1440);
    setWindowSize("innerHeight", 813);
    mockDisplayModeFullscreen(true);
    render(<ChromeShelf {...baseProps} />);
    expect(screen.getByTestId("shelf-fullscreen-button")).toBeInTheDocument();

    // "Always Show Toolbar in Full Screen" switched off: no query changes,
    // only the page's size.
    setWindowSize("innerHeight", 900);
    act(() => {
      window.dispatchEvent(new Event("resize"));
    });
    expect(screen.queryByTestId("shelf-fullscreen-button")).not.toBeInTheDocument();
  });

  it("stops listening when the shelf goes away", () => {
    const displayMode = mockDisplayModeFullscreen(false);
    const added = vi.spyOn(document, "addEventListener");
    const removed = vi.spyOn(document, "removeEventListener");
    const { unmount } = render(<ChromeShelf {...baseProps} />);
    expect(displayMode.listeners.size).toBe(1);
    const onFullscreenChange = added.mock.calls.filter(([type]) => type === "fullscreenchange").map(([, fn]) => fn);
    expect(onFullscreenChange).toHaveLength(1);

    unmount();
    expect(displayMode.listeners.size).toBe(0);
    expect(removed.mock.calls.some(([type, fn]) => type === "fullscreenchange" && fn === onFullscreenChange[0])).toBe(true);
    added.mockRestore();
    removed.mockRestore();
  });

  it("follows the same rule on the phone bar", () => {
    setWindowSize("innerWidth", 740);
    setWindowSize("innerHeight", 360);
    render(<ChromeShelf {...baseProps} />);
    expect(screen.getByTestId("shelf-phone-nav")).toBeInTheDocument();
    expect(screen.getByTestId("shelf-fullscreen-button")).toBeInTheDocument();

    setFullscreenElement(document.documentElement);
    expect(screen.queryByTestId("shelf-fullscreen-button")).not.toBeInTheDocument();
    expect(screen.getByTestId("shelf-power-button")).toBeInTheDocument();
  });

  it("stays on the bar where the browser has no matchMedia at all", () => {
    Object.defineProperty(window, "matchMedia", { value: undefined, configurable: true, writable: true });
    render(<ChromeShelf {...baseProps} />);

    expect(screen.getByTestId("shelf-fullscreen-button")).toBeInTheDocument();
  });

  it("stays on the bar where matchMedia throws", () => {
    vi.mocked(window.matchMedia).mockImplementation(() => {
      throw new Error("no media queries here");
    });
    render(<ChromeShelf {...baseProps} />);

    expect(screen.getByTestId("shelf-fullscreen-button")).toBeInTheDocument();
  });
});
