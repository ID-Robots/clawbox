import { readFileSync } from "node:fs";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import DeskGlyph, { useDeskMenu } from "@/components/DeskGlyph";

let on = true;
vi.mock("@/lib/look", async (original) => ({ ...(await original<typeof import("@/lib/look")>()), get newLook() { return on; } }));

const span = <span className="material-symbols-rounded text-white/60" style={{ fontSize: 18 }} aria-hidden="true">settings</span>;

afterEach(() => { cleanup(); on = true; });

describe("DeskGlyph", () => {
  it("in a build with the shipped look, is the very element it wraps", () => {
    const plain = render(span).container.innerHTML;
    cleanup();
    on = false;
    expect(render(<DeskGlyph>{span}</DeskGlyph>).container.innerHTML).toBe(plain);
  });

  it("names the sign it draws, and draws one for a menu's emoji", () => {
    const { container } = render(<><DeskGlyph>{span}</DeskGlyph><DeskGlyph name="keep"><span className="text-base">📌</span></DeskGlyph></>);
    const [sign, pin] = container.querySelectorAll("[data-glyph]");
    expect(sign).toHaveAttribute("data-glyph", "settings");
    expect(sign).toHaveAttribute("aria-hidden", "true");
    expect(sign).toHaveClass("text-white/60");
    expect(pin.querySelector(".material-symbols-rounded")).toHaveTextContent(/^keep$/);
    expect(container).not.toHaveTextContent("📌");
  });
});

describe("the signs in the shell's right-click menus", () => {
  // A name the font does not have draws as that word, or as nothing at 18 px.
  const font = readFileSync("src/assets/fonts/material-symbols-rounded.ttf", "latin1");
  it.each(["src/components/ChromeShelf.tsx", "src/components/ChromeLauncher.tsx", "src/components/Mascot.tsx", "src/app/page.tsx"])("are all in the icon font, %s", (file) => {
    const names = [...readFileSync(file, "utf-8").matchAll(/<DeskGlyph name="(\w+)"|>(\w+)<\/span><\/DeskGlyph> \{/g)].map(([, name, ligature]) => name ?? ligature);
    expect(names.length).toBeGreaterThan(1);
    expect(names.filter((name) => !new RegExp(`(^|[^A-Za-z0-9_])${name}([^A-Za-z0-9_]|$)`).test(font))).toEqual([]);
  });
});

function Menu({ open }: { open: boolean }) {
  const ref = useDeskMenu(open);
  return open ? <div ref={ref} data-testid="menu"><button>Open</button><button disabled>Move</button><button>Settings</button></div> : null;
}

describe("useDeskMenu", () => {
  it("leaves the shell's menu alone in a build with the shipped look", () => {
    on = false;
    render(<Menu open />);
    expect(screen.getByTestId("menu").hasAttribute("role")).toBe(false);
    expect(document.activeElement).toBe(document.body);
  });

  it("gives it the keyboard, and the focus back after", () => {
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

  it("finds a row by what it says, not by the name of its glyph", () => {
    function Shelf() {
      const ref = useDeskMenu(true);
      return (
        <div ref={ref} data-testid="menu">
          <button><DeskGlyph name="play_arrow"><span>📂</span></DeskGlyph>Open</button>
          <button><DeskGlyph name="keep"><span>📌</span></DeskGlyph>Pin to shelf</button>
        </div>
      );
    }
    // What a browser's innerText gives: the glyph's name with the label.
    Object.defineProperty(HTMLElement.prototype, "innerText", { configurable: true, get(this: HTMLElement) { return this.textContent; } });
    render(<Shelf />);
    fireEvent.keyDown(screen.getByTestId("menu"), { key: "p" });
    Reflect.deleteProperty(HTMLElement.prototype, "innerText");
    expect(screen.getAllByRole("menuitem")[1]).toHaveFocus();
  });
});
