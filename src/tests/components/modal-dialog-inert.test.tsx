import { useState } from "react";
import { describe, expect, it } from "vitest";
import { fireEvent, render, screen } from "@/tests/helpers/test-utils";
import { useModalDialog } from "@/hooks/useModalDialog";
import { MobileBackSuspended } from "@/lib/mobile-back";

/**
 * Where `inert` / `aria-hidden` may and may not be applied.
 *
 * `getByRole` resolves against the ACCESSIBILITY TREE, not the DOM. A control
 * inside an `inert` or `aria-hidden` subtree stays perfectly visible to a CSS
 * selector and disappears from every role-based query — so a mistake here is
 * invisible on screen and total for a screen-reader user.
 *
 * The dangerous version is applying it on MOUNT rather than on OPEN: several of
 * these dialogs stay mounted all the time and are gated by an `open` prop, so
 * that would poison the whole app's accessibility tree permanently, with
 * nothing looking wrong.
 */

function Harness({ open, onClose = () => {} }: { open: boolean; onClose?: () => void }) {
  const panelRef = useModalDialog<HTMLDivElement>({ open, onClose });
  return (
    <div>
      <button type="button">background control</button>
      {open && (
        <div className="backdrop">
          <div ref={panelRef} role="dialog" aria-modal="true" aria-label="Confirm">
            <button type="button">dialog control</button>
          </div>
        </div>
      )}
    </div>
  );
}

/** A dialog that stays mounted and self-gates, like ClawBoxLoginModal. */
function ToggleHarness() {
  const [open, setOpen] = useState(false);
  return (
    <div>
      <button type="button" onClick={() => setOpen(true)}>
        open it
      </button>
      <Harness open={open} onClose={() => setOpen(false)} />
    </div>
  );
}

describe("useModalDialog — background inerting", () => {
  it("leaves the page alone while the dialog is closed", () => {
    render(<Harness open={false} />);

    // The whole point: a mounted-but-closed dialog must not touch anything.
    // If this regresses, every getByRole in the app starts failing while the
    // screen still looks correct.
    expect(screen.getByRole("button", { name: "background control" })).toBeInTheDocument();
    expect(document.querySelectorAll("[inert]")).toHaveLength(0);
    expect(document.querySelectorAll('[aria-hidden="true"]')).toHaveLength(0);
  });

  it("hides the page only once the dialog actually opens, and gives it back on close", () => {
    render(<ToggleHarness />);

    expect(screen.getByRole("button", { name: "background control" })).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "open it" }));

    // Open: the background control is gone from the accessibility tree.
    expect(screen.getByRole("dialog")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "background control" })).toBeNull();
    expect(document.querySelectorAll("[inert]").length).toBeGreaterThan(0);

    // Escape really closes here — `onClose` flips the state — so this also
    // asserts the marking is handed back rather than left on the page.
    fireEvent.keyDown(document, { key: "Escape" });

    expect(screen.queryByRole("dialog")).toBeNull();
    expect(screen.getByRole("button", { name: "background control" })).toBeInTheDocument();
    expect(document.querySelectorAll("[inert]")).toHaveLength(0);
    expect(document.querySelectorAll('[aria-hidden="true"]')).toHaveLength(0);
  });

  it("never marks the dialog's own subtree", () => {
    render(<Harness open />);

    const panel = screen.getByRole("dialog");
    expect(panel).not.toHaveAttribute("inert");
    expect(panel).not.toHaveAttribute("aria-hidden");
    // The control inside the dialog has to stay reachable by role, or the
    // dialog is as unusable as the page it is covering.
    expect(screen.getByRole("button", { name: "dialog control" })).toBeInTheDocument();
  });

  // TASK-3385: a Files window kept mounted off screen on the phone keeps its
  // dialog open, but must not keep the shelf inert or trap Tab meanwhile.
  it("lets go of the page while its window is kept off screen, and takes it back when shown", () => {
    const tree = (offScreen: boolean, onClose: () => void) => (
      <div>
        <button type="button">shelf control</button>
        <MobileBackSuspended value={offScreen}>
          <Harness open onClose={onClose} />
        </MobileBackSuspended>
      </div>
    );
    let closed = 0;
    const onClose = () => { closed++; };
    const { rerender } = render(tree(false, onClose));
    const shelf = screen.getByText("shelf control");
    expect(shelf).toHaveAttribute("inert");

    rerender(tree(true, onClose));
    expect(shelf).not.toHaveAttribute("inert");
    expect(shelf).not.toHaveAttribute("aria-hidden");
    // Still open, its state kept — but Escape is not its to take.
    expect(document.querySelector('[role="dialog"]')).toBeInTheDocument();
    fireEvent.keyDown(document, { key: "Escape" });
    expect(closed).toBe(0);
    shelf.focus();
    fireEvent.keyDown(document, { key: "Tab" });
    expect(document.activeElement).toBe(shelf);

    rerender(tree(false, onClose));
    expect(shelf).toHaveAttribute("inert");
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "dialog control" }));
    fireEvent.keyDown(document, { key: "Escape" });
    expect(closed).toBe(1);
  });

  // A kept phone window's `inert` is React's (page.tsx): one hidden when the
  // dialog opened and brought back on screen under it must not be made inert
  // again when the dialog closes.
  it("leaves alone a sibling whose marking changed while it was open", () => {
    const { rerender } = render(
      <div>
        <div data-testid="kept" inert>kept window</div>
        <Harness open />
      </div>,
    );
    const kept = screen.getByTestId("kept");
    expect(kept).toHaveAttribute("aria-hidden", "true");
    kept.removeAttribute("inert");
    rerender(
      <div>
        <div data-testid="kept" inert>kept window</div>
        <Harness open={false} />
      </div>,
    );
    expect(kept).not.toHaveAttribute("inert");
    expect(kept).not.toHaveAttribute("aria-hidden");
  });
});
