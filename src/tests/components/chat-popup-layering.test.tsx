// Where the chat stands among the other desktop surfaces, and where its
// composer's pills stand in the row they share with four 36px buttons.
//
//   - The floating popup was pinned at z 10010 against a window's 100-and-up,
//     so a window opened while the chat was up had its minimize, maximize and
//     close buttons underneath it — the owner had to close the chat to reach
//     the window they had just asked for.
//   - The top-right notice cards stand in the corner the popup floats and
//     docks in. They no longer step aside (TASK-2129): a press inside the chat
//     raises it over them, the same `onFocus` that raises it over a window —
//     see src/tests/components/desktop-notice-layer.test.tsx.
//   - PANEL mode ignored `mobile` entirely: a docked width chosen on a desktop
//     was drawn on a 390px phone at its desktop geometry, off the left edge.
//   - At the docked default width the three pills read "Cla…", "Ma…", "M…".
import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@/tests/helpers/test-utils";
import ChatPopup from "@/components/ChatPopup";
import { installHermesBox } from "@/tests/helpers/hermes-chat-box";
import { resetHarnessCache } from "@/lib/client-harness";
import { DESKTOP_LAYERS } from "@/lib/window-snap";

// A jsdom mount of `ChatPopup` — the fake gateway handshake, the model seed,
// the transcript — costs seconds under a full parallel run, and a case does it
// once and then waits on several sub-5 s `waitFor`s in series. Every component
// suite that mounts it declares both ceilings; `test-timeout-hygiene.test.ts`
// is the rule, and says there why 5 s is the wrong budget here and 30 s still
// fails a test that has genuinely hung.
vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });


const css = fs.readFileSync(path.join(process.cwd(), "src/app/globals.css"), "utf-8");

const VIEWPORT = { w: 1440, h: 900 };

beforeEach(() => {
  resetHarnessCache();
  window.localStorage.clear();
  window.innerWidth = VIEWPORT.w;
  window.innerHeight = VIEWPORT.h;
  // jsdom has no layout engine, so the transcript's auto-scroll has nothing to
  // call. Unrelated to the geometry under test.
  Element.prototype.scrollIntoView = vi.fn();
  installHermesBox();
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  resetHarnessCache();
});

describe("the floating chat's place in the stacking order", () => {
  it("takes the layer the desktop gives it instead of standing over every window", async () => {
    render(<ChatPopup isOpen onClose={() => {}} floatingZIndex={137} />);
    const popup = await screen.findByTestId("chat-popup");
    // 137 is a window-band value: the window focused after the chat covers it,
    // which is the whole point — 10010 could not be covered by anything.
    expect(popup.style.zIndex).toBe("137");
    expect(Number(popup.style.zIndex)).toBeLessThan(DESKTOP_LAYERS.chat);
  });

  it("keeps the docked panel above the windows beside it", async () => {
    render(<ChatPopup isOpen onClose={() => {}} initialPanelWidth={420} floatingZIndex={137} />);
    const popup = await screen.findByTestId("chat-popup");
    // Windows reserve the docked strip rather than overlapping it, so the panel
    // is not part of the focus order and must not drop into the window band.
    await waitFor(() => expect(popup.style.width).toBe("420px"));
    expect(popup.style.zIndex).toBe(String(DESKTOP_LAYERS.chat));
  });

  it("falls back to the chat layer when the desktop names none", async () => {
    render(<ChatPopup isOpen onClose={() => {}} />);
    const popup = await screen.findByTestId("chat-popup");
    expect(popup.style.zIndex).toBe(String(DESKTOP_LAYERS.chat));
  });

  it("stays above the phone's full-screen window", async () => {
    render(<ChatPopup isOpen onClose={() => {}} floatingZIndex={137} mobile />);
    const popup = await screen.findByTestId("chat-popup");
    // On a phone both surfaces fill the screen and the window is drawn at
    // z 200 — above the whole window band — so a chat taking its turn in the
    // focus order would be opened and never seen. Under the bar all the same,
    // whose handle strip is the way out of it (TASK-3949).
    expect(popup.style.zIndex).toBe(String(DESKTOP_LAYERS.phoneChat));
  });

  it("asks to be raised on a press anywhere inside it", async () => {
    const onFocus = vi.fn();
    render(<ChatPopup isOpen onClose={() => {}} floatingZIndex={110} onFocus={onFocus} />);
    // The header starts a drag and the composer's controls stop their own
    // pointer events, so the desktop is told on the CAPTURE phase or not at all.
    fireEvent.pointerDown(await screen.findByTestId("chat-header"));
    expect(onFocus).toHaveBeenCalled();

    onFocus.mockClear();
    fireEvent.pointerDown(screen.getByTestId("chat-composer-row"));
    expect(onFocus).toHaveBeenCalled();
  });
});

describe("the mark a new window is placed beside (TASK-4312)", () => {
  it.each([
    ["the floating chat", {}, true],
    ["a docked chat", { initialPanelWidth: 420 }, false],
    ["a tablet's chat", { tabletPanelWidth: 420 }, false],
    ["a phone's chat", { mobile: true }, false],
    ["a chat tab in a window of its own", { windowSession: "agent:main:clawbox-abcdefabcdef" }, false],
  ])("%s", async (_, props, marked) => {
    render(<ChatPopup isOpen onClose={() => {}} {...props} />);
    const popup = await screen.findByTestId("chat-popup");
    await waitFor(() => expect(popup.hasAttribute("data-chat-floating")).toBe(marked));
  });
});

describe("a docked chat on a phone", () => {
  it("is drawn full-screen instead of at its desktop geometry", async () => {
    render(<ChatPopup isOpen onClose={() => {}} initialPanelWidth={765} mobile />);
    const popup = await screen.findByTestId("chat-popup");
    // The panel is a right-anchored column: at 765px on a 390px screen it was
    // drawn at x=-381, with the header and every way back off the left edge.
    expect(popup.style.left).toBe("0px");
    expect(popup.style.right).toBe("0px");
    expect(popup.style.top).toBe("0px");
    expect(popup.style.bottom).toBe("0px");
    expect(popup.style.width).not.toBe("765px");
  });

  it("keeps the width, so widening the window docks it again", async () => {
    const { rerender } = render(
      <ChatPopup isOpen onClose={() => {}} initialPanelWidth={765} mobile />,
    );
    await screen.findByTestId("chat-popup");
    rerender(<ChatPopup isOpen onClose={() => {}} initialPanelWidth={765} mobile={false} />);
    await waitFor(() => expect(screen.getByTestId("chat-popup").style.width).toBe("765px"));
  });

  it("does not hand the desktop a strip to reserve while it is a phone", async () => {
    const onPanelModeChange = vi.fn();
    // Docked, then closed on a desktop: the width is remembered for the reopen.
    const { rerender } = render(
      <ChatPopup isOpen onClose={() => {}} initialPanelWidth={420} onPanelModeChange={onPanelModeChange} />,
    );
    await waitFor(() => expect(screen.getByTestId("chat-popup").style.width).toBe("420px"));
    rerender(
      <ChatPopup isOpen={false} onClose={() => {}} initialPanelWidth={420} onPanelModeChange={onPanelModeChange} />,
    );
    await waitFor(() => expect(onPanelModeChange).toHaveBeenLastCalledWith(0));

    // Reopened at phone width: full-screen, and the desktop is not told to keep
    // a 426px strip clear on a 390px screen.
    onPanelModeChange.mockClear();
    rerender(
      <ChatPopup isOpen onClose={() => {}} initialPanelWidth={0} mobile onPanelModeChange={onPanelModeChange} />,
    );
    await screen.findByTestId("chat-popup");
    expect(onPanelModeChange).not.toHaveBeenCalledWith(420);

    // Back on a desktop, the layout the owner chose is still theirs.
    rerender(
      <ChatPopup isOpen onClose={() => {}} initialPanelWidth={0} mobile={false} onPanelModeChange={onPanelModeChange} />,
    );
    await waitFor(() => expect(onPanelModeChange).toHaveBeenLastCalledWith(420));
  });
});

describe("the composer's pill row", () => {
  it("is laid out by the stylesheet, not by an inline style it cannot express", async () => {
    render(<ChatPopup isOpen onClose={() => {}} />);
    const row = await screen.findByTestId("chat-composer-row");
    expect(row.className).toContain("chat-composer-row");
  });

  it("lets the pills take a line of their own before their labels truncate", () => {
    const row = css.match(/\.chat-composer-row\s*\{[^}]*\}/)?.[0] ?? "";
    // Without the wrap the pills share the line with the composer's 36px
    // buttons — five of them at the 420px docked default since the
    // spoken-replies toggle — leaving the three pills reading "Cla…", "Ma…",
    // "M…", which names neither the provider nor the model.
    expect(row).toMatch(/flex-wrap:\s*wrap/);

    const pills = css.match(/\.chat-header-pills\s*\{[^}]*\}/)?.[0] ?? "";
    // The basis is what decides WHEN the row breaks; `flex: 1 1 auto` never
    // breaks it, because auto shrinks to nothing first.
    const basis = pills.match(/flex:\s*1\s+1\s+(\d+)px/)?.[1];
    expect(Number(basis)).toBeGreaterThanOrEqual(260);
    // …and a threshold only: on the line it lands on it may still shrink,
    // rather than pushing the send button off a 340px chat.
    expect(pills).toMatch(/min-width:\s*0/);
  });

  it("breaks in front of the pills AND the send button, never between them", () => {
    // WHAT THIS CANNOT DO: jsdom performs no layout, so nothing here can catch
    // an orphaned send button by looking at the rendered row — only by reading
    // the rules that decide it. The rule is that the pills and send share ONE
    // flex child, so the line breaks in front of the pair or not at all. With
    // the basis on the pills alone there was a band of chat widths (484-527px
    // at four buttons, and the floating chat's default is 520) where the pills
    // still fitted beside the buttons and send did not, and send dropped alone
    // to the next line. Every button added or removed slides that band by 44px.
    const tail = css.match(/\.chat-composer-tail\s*\{[^}]*\}/)?.[0] ?? "";
    expect(tail).toMatch(/display:\s*flex/);
    expect(tail).toMatch(/min-width:\s*0/);
    const tailBasis = Number(tail.match(/flex:\s*1\s+1\s+(\d+)px/)?.[1]);
    const pillsBasis = Number(
      (css.match(/\.chat-header-pills\s*\{[^}]*\}/)?.[0] ?? "").match(/flex:\s*1\s+1\s+(\d+)px/)?.[1],
    );
    const rowGap = Number((css.match(/\.chat-composer-row\s*\{[^}]*\}/)?.[0] ?? "").match(/gap:\s*(\d+)px/)?.[1]);
    // The pair's basis is the pills' plus the gap plus the 36px button: any
    // less and the row could still break between them.
    expect(tailBasis).toBe(pillsBasis + rowGap + 36);
  });

  it("keeps the send button inside that pair in the markup", async () => {
    // The CSS above is only true of the DOM that carries it: send has to be a
    // sibling of the pills inside `.chat-composer-tail`, not of the buttons.
    render(<ChatPopup isOpen onClose={() => {}} />);
    const row = await screen.findByTestId("chat-composer-row");
    const tail = row.querySelector(".chat-composer-tail");
    expect(tail).not.toBeNull();
    expect(tail?.querySelector(".chat-header-pills")).not.toBeNull();
    // The last child of the pair is the send (or stop) button, and it is not a
    // direct child of the wrapping row.
    const send = tail?.lastElementChild as HTMLElement | null;
    expect(send?.tagName).toBe("BUTTON");
    expect(send?.parentElement).toBe(tail);
  });
});
