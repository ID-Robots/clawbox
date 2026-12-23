import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { typeAheadIndex, useDeskMenu } from "@/lib/use-desk-menu";

const Glyph = ({ name }: { name: string }) => <span className="material-symbols-rounded">{name}</span>;

function Menu({ open, link = false }: { open: { x: number } | null; link?: boolean }) {
  const ref = useDeskMenu(open);
  return open && (
    <div ref={ref} className="desk-menu">
      <button><Glyph name="open_in_new" /> Open</button>
      <button disabled>Move</button>
      <div className="border-t" />
      {link && <button>Copy link</button>}
      <button><Glyph name="settings" /> Settings</button>
      <button>Store</button>
    </div>
  );
}
const Desk = ({ open, link }: { open: { x: number } | null; link?: boolean }) => <><button>Icon</button><Menu open={open} link={link} /></>;
const press = (key: string) => act(() => { document.activeElement?.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true })); });
const on = () => (document.activeElement?.lastChild?.textContent ?? "").trim();

afterEach(cleanup);

describe("a context menu of the shell", () => {
  it("is a menu to a screen reader, its glyph names left out of the rows' names", () => {
    render(<Desk open={{ x: 1 }} />);
    expect(screen.getByRole("menu")).toBe(document.activeElement);
    expect(screen.getAllByRole("menuitem").map((row) => row.textContent)).toHaveLength(4);
    expect(screen.getByRole("menuitem", { name: "Open" })).toBeTruthy();
    expect(screen.getByRole("separator")).toBeTruthy();
  });

  it("is walked with the arrows, Home, End and a typed letter, past a disabled row and round the ends", () => {
    render(<Desk open={{ x: 1 }} />);
    press("ArrowDown"); expect(on()).toBe("Open");
    press("ArrowDown"); expect(on()).toBe("Settings");
    press("End"); expect(on()).toBe("Store");
    press("ArrowDown"); expect(on()).toBe("Open");
    press("ArrowUp"); expect(on()).toBe("Store");
    press("Home"); expect(on()).toBe("Open");
    // By the label, not by the glyph's own name before it.
    press("s"); expect(on()).toBe("Settings");
    press("s"); expect(on()).toBe("Store");
  });

  it("gives the focus back when it closes", () => {
    const open = { x: 1 };
    const { rerender } = render(<Desk open={null} />);
    const icon = screen.getByText("Icon");
    icon.focus();
    rerender(<Desk open={open} />);
    press("ArrowDown");
    rerender(<Desk open={null} />);
    expect(document.activeElement).toBe(icon);
  });

  it("leaves the focus alone if something else took it before the menu closed", () => {
    const { rerender } = render(<><Desk open={null} /><input aria-label="Dialog" /></>);
    screen.getByText("Icon").focus();
    rerender(<><Desk open={{ x: 1 }} /><input aria-label="Dialog" /></>);
    const dialog = screen.getByLabelText("Dialog");
    dialog.focus();
    rerender(<><Desk open={null} /><input aria-label="Dialog" /></>);
    expect(document.activeElement).toBe(dialog);
  });

  it("takes in a row that arrives while it is open", () => {
    const open = { x: 1 };
    const { rerender } = render(<Desk open={open} />);
    rerender(<Desk open={open} link />);
    expect(screen.getByRole("menuitem", { name: "Copy link" }).tabIndex).toBe(-1);
  });

  it("asks for Escape on Tab, so whoever opened it closes it", () => {
    render(<Desk open={{ x: 1 }} />);
    const keys: string[] = [];
    const hear = (e: KeyboardEvent) => keys.push(e.key);
    window.addEventListener("keydown", hear);
    press("Tab");
    window.removeEventListener("keydown", hear);
    expect(keys).toContain("Escape");
  });
});

describe("typeAheadIndex", () => {
  const rows = ["Open", "Settings", "Store", "Screenshot"];
  it("finds a word from where it stands, and walks a repeated letter through its matches", () => {
    expect(typeAheadIndex(rows, "st", 0)).toBe(2);
    expect(typeAheadIndex(rows, "s", 1)).toBe(2);
    expect(typeAheadIndex(rows, "ss", 2)).toBe(3);
    expect(typeAheadIndex(rows, "s", 3)).toBe(1);
    expect(typeAheadIndex(rows, "x", 0)).toBe(-1);
  });
});
