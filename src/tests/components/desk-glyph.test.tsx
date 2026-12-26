import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import DeskGlyph, { useDeskMenu } from "@/components/DeskGlyph";
import { setDesktopStylePack } from "@/lib/desktop-style";

const span = <span className="material-symbols-rounded text-white/60" style={{ fontSize: 18 }} aria-hidden="true">settings</span>;

beforeEach(() => act(() => setDesktopStylePack(null)));
afterEach(cleanup);

describe("DeskGlyph", () => {
  it("with no direction on, is the shipped element and nothing more", () => {
    const plain = render(span).container.innerHTML;
    cleanup();
    expect(render(<DeskGlyph>{span}</DeskGlyph>).container.innerHTML).toBe(plain);
    expect(document.documentElement.hasAttribute("data-desk")).toBe(false);
  });

  it("is redrawn when a direction comes on, and put back when it goes", async () => {
    const { activateDesktopStyle } = await import("@/components/desk/pack");
    const { container } = render(<DeskGlyph>{span}</DeskGlyph>);
    const shipped = container.innerHTML;
    act(() => activateDesktopStyle({ style: "cutout", theme: "light" }));
    expect(container.querySelector("svg")).not.toBeNull();
    expect(container.textContent).toBe("");
    expect(container.querySelector(".text-white\\/60")?.getAttribute("aria-hidden")).toBe("true");
    expect(document.documentElement.dataset).toMatchObject({ desk: "cutout", deskTheme: "light" });
    act(() => activateDesktopStyle(null));
    expect(container.innerHTML).toBe(shipped);
    expect(document.documentElement.hasAttribute("data-desk")).toBe(false);
  });
});

function Menu({ open }: { open: boolean }) {
  const ref = useDeskMenu(open);
  return open ? <div ref={ref} data-testid="menu"><button>Open</button><button disabled>Move</button><button>Settings</button></div> : null;
}

describe("useDeskMenu", () => {
  it("leaves the shell's menu alone with no direction on", () => {
    render(<Menu open />);
    expect(screen.getByTestId("menu").hasAttribute("role")).toBe(false);
    expect(document.activeElement).toBe(document.body);
  });

  it("gives it the keyboard under a direction, and the focus back after", async () => {
    const { activateDesktopStyle } = await import("@/components/desk/pack");
    act(() => activateDesktopStyle({ style: "keycap", theme: "dark" }));
    const { rerender } = render(<><button>Icon</button><Menu open={false} /></>);
    const icon = screen.getByText("Icon");
    icon.focus();
    rerender(<><button>Icon</button><Menu open /></>);
    const menu = screen.getByRole("menu");
    expect(document.activeElement).toBe(menu);
    const press = (key: string) => act(() => { document.activeElement?.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true })); });
    press("ArrowDown");
    expect(document.activeElement?.textContent).toBe("Open");
    press("ArrowDown"); // past the disabled one
    expect(document.activeElement?.textContent).toBe("Settings");
    press("Home");
    expect(document.activeElement?.textContent).toBe("Open");
    rerender(<><button>Icon</button><Menu open={false} /></>);
    expect(document.activeElement).toBe(icon);
  });
});
