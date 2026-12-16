import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@/tests/helpers/test-utils";
import PhoneGestureLayer from "@/components/PhoneGestureLayer";
import { BACK_COMMIT_PX, EDGE_ZONE_PX } from "@/lib/phone-gestures";
import { DESKTOP_LAYERS } from "@/lib/window-snap";

vi.mock("@/lib/i18n", () => ({ useT: () => ({ t: (key: string) => key }) }));

let now = 0;
beforeEach(() => {
  Object.defineProperty(window, "innerWidth", { value: 390, configurable: true });
  now = 1_000;
  vi.spyOn(performance, "now").mockImplementation(() => now);
});

afterEach(() => {
  vi.restoreAllMocks();
  Object.defineProperty(window, "innerWidth", { value: 1024, configurable: true });
});

const drag = (el: Element, type: "pointerDown" | "pointerMove" | "pointerUp", x: number, y: number, t: number) => {
  now = t;
  fireEvent[type](el, { pointerId: 1, button: 0, clientX: x, clientY: y });
};

describe("the phone's edge-swipe Back", () => {
  it("is two thin strips at the screen's edges that keep the touch from the browser, above the full-screen chat", () => {
    render(<PhoneGestureLayer onBack={vi.fn()} />);
    for (const side of ["left", "right"] as const) {
      const strip = screen.getByTestId(`phone-back-edge-${side}`);
      expect(strip.style.width).toBe(`${EDGE_ZONE_PX}px`);
      expect(strip.style[side]).toBe("0px");
      expect(strip.style.touchAction).toBe("none");
      expect(strip).toHaveAttribute("aria-hidden", "true");
      expect(Number(strip.style.zIndex)).toBeGreaterThan(DESKTOP_LAYERS.chat);
      expect(Number(strip.style.zIndex)).toBeGreaterThan(DESKTOP_LAYERS.overlay);
      expect(Number(strip.style.zIndex)).toBeLessThan(DESKTOP_LAYERS.modal);
    }
  });

  it("goes Back on release past the threshold, with an indicator that follows the finger", () => {
    const onBack = vi.fn();
    render(<PhoneGestureLayer onBack={onBack} />);
    const strip = screen.getByTestId("phone-back-edge-left");
    drag(strip, "pointerDown", 4, 300, 1_000);
    expect(screen.queryByTestId("phone-back-indicator")).not.toBeInTheDocument();
    drag(strip, "pointerMove", 30, 320, 1_200);
    const indicator = screen.getByTestId("phone-back-indicator");
    expect(indicator).toHaveAttribute("data-side", "left");
    expect(indicator.style.top).toBe(`${320 - 22}px`);
    expect(indicator).not.toHaveAttribute("data-armed");
    drag(strip, "pointerMove", 4 + BACK_COMMIT_PX + 10, 360, 1_500);
    expect(screen.getByTestId("phone-back-indicator").style.top).toBe(`${360 - 22}px`);
    expect(screen.getByTestId("phone-back-indicator")).toHaveAttribute("data-armed", "true");
    expect(onBack).not.toHaveBeenCalled();
    drag(strip, "pointerUp", 4 + BACK_COMMIT_PX + 12, 360, 1_700);
    expect(onBack).toHaveBeenCalledTimes(1);
    expect(screen.queryByTestId("phone-back-indicator")).not.toBeInTheDocument();
  });

  it("works from the right edge too", () => {
    const onBack = vi.fn();
    render(<PhoneGestureLayer onBack={onBack} />);
    const strip = screen.getByTestId("phone-back-edge-right");
    drag(strip, "pointerDown", 386, 500, 1_000);
    drag(strip, "pointerMove", 340, 500, 1_200);
    expect(screen.getByTestId("phone-back-indicator")).toHaveAttribute("data-side", "right");
    drag(strip, "pointerUp", 386 - BACK_COMMIT_PX - 4, 500, 1_500);
    expect(onBack).toHaveBeenCalledTimes(1);
  });

  it("cancels when let go below the threshold", () => {
    const onBack = vi.fn();
    render(<PhoneGestureLayer onBack={onBack} />);
    const strip = screen.getByTestId("phone-back-edge-left");
    drag(strip, "pointerDown", 3, 400, 1_000);
    drag(strip, "pointerMove", 3 + BACK_COMMIT_PX + 20, 400, 1_300);
    drag(strip, "pointerMove", 24, 400, 1_800);
    drag(strip, "pointerUp", 22, 400, 2_100);
    expect(onBack).not.toHaveBeenCalled();
    expect(screen.queryByTestId("phone-back-indicator")).not.toBeInTheDocument();
  });

  it("hands a plain tap on a strip to what lies under it", () => {
    const onBack = vi.fn();
    const onClick = vi.fn();
    render(
      <>
        <button type="button" onClick={onClick}>Under the edge</button>
        <PhoneGestureLayer onBack={onBack} />
      </>,
    );
    const target = screen.getByRole("button", { name: "Under the edge" });
    const strip = screen.getByTestId("phone-back-edge-left");
    const hits: string[] = [];
    Object.defineProperty(document, "elementFromPoint", {
      configurable: true,
      value: (x: number, y: number) => {
        // The strip steps aside while the tap is looked up.
        hits.push(`${x},${y},${strip.style.pointerEvents}`);
        return target;
      },
    });
    drag(strip, "pointerDown", 6, 200, 1_000);
    drag(strip, "pointerUp", 7, 201, 1_080);
    expect(onClick).toHaveBeenCalledTimes(1);
    expect(onBack).not.toHaveBeenCalled();
    expect(hits).toEqual(["7,201,none"]);
    expect(strip.style.pointerEvents).toBe("");
    delete (document as { elementFromPoint?: unknown }).elementFromPoint;
  });
});
