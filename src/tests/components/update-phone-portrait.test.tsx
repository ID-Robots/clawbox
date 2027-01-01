import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, within } from "@/tests/helpers/test-utils";
import { UpdateRunView, type RunNotice } from "@/components/UpdateRunView";
import { RESTART_STEP_ID } from "@/lib/update-constants";
import { releasePageUrl, UPDATE_WHATS_NEW_ENDPOINT } from "@/lib/update-whats-new";
import type { StepState, UpdateState } from "@/lib/updater";
import { WHATS_NEW_HIGHLIGHTS, WHATS_NEW_RELEASE } from "@/lib/whats-new";

/**
 * The update screen on a phone held upright: the progress and What's new on
 * the first screen, in that order, and the feature's clip full screen on a tap.
 */

// The catalogue did not load (the box is down mid-update): every text is its English floor.
vi.mock("@/lib/i18n", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/i18n")>()),
  useT: () => ({ locale: "en", tableLocale: "en", localeResolved: true, setLocale: () => {}, t: (key: string) => key }),
}));

const TARGET = `${WHATS_NEW_RELEASE}.0`;
const POWER = "Don't power off until this finishes.";
const LABELS: [string, string][] = [
  ["apt_update", "Updating system packages"],
  ["openclaw_install", "Updating OpenClaw"],
  [RESTART_STEP_ID, "Updating ClawBox and restarting"],
  ["gateway_health", "Verifying gateway health"],
];

function steps(done: number, at: StepState["status"] = "running"): StepState[] {
  return LABELS.map(([id, label], index) => ({ id, label, status: index < done ? "completed" : index === done ? at : "pending" }));
}
const running = (done: number) => ({ phase: "running", currentStepIndex: done, steps: steps(done) }) as UpdateState;
const COMPLETED = { phase: "completed", currentStepIndex: -1, steps: steps(4) } as UpdateState;
const FAILED = { phase: "failed", currentStepIndex: -1, error: "no mirror", steps: steps(1, "failed") } as UpdateState;

/** `matchMedia` of a `width`×`height` viewport; turning it tells the page. */
let viewport = { width: 390, height: 844 };
const listeners = new Set<() => void>();
function matches(query: string): boolean {
  return query.split(",").some((part) => part.split(" and ").every((term) => {
    const [, name, value] = /\(\s*([\w-]+):\s*([\w.-]+)\s*\)/.exec(term) ?? [];
    const size = Number.parseFloat(value);
    if (name === "orientation") return value === (viewport.height >= viewport.width ? "portrait" : "landscape");
    if (name === "max-width") return viewport.width <= size;
    if (name === "min-width") return viewport.width >= size;
    if (name === "max-height") return viewport.height <= size;
    if (name === "min-height") return viewport.height >= size;
    return false;
  }));
}
function turnTo(width: number, height: number) {
  viewport = { width, height };
  act(() => { for (const listener of [...listeners]) listener(); });
}

function view(state: UpdateState, { notice, fill = true }: { notice?: RunNotice; fill?: boolean } = {}) {
  const status = state.phase === "failed" ? "failed" : state.phase === "completed" ? "completed" : "updating";
  return (
    <UpdateRunView
      fill={fill}
      status={status}
      state={state}
      error={null}
      versions={null}
      channel={null}
      heading="h1"
      headline={status === "failed" ? "Update failed" : status === "completed" ? "Update complete" : "Updating your device"}
      lede="The lede"
      notice={notice}
      onDismiss={() => {}}
    />
  );
}

async function mount(...args: Parameters<typeof view>) {
  const { rerender } = render(view(...args));
  // What's new is asked of the box.
  await act(async () => { await vi.advanceTimersByTimeAsync(0); });
  return (...next: Parameters<typeof view>) => rerender(view(...next));
}

const show = () => screen.getByTestId("whats-new-showcase");
const stage = () => within(show()).getByTestId("whats-new-showcase-stage");
const viewer = () => screen.queryByTestId("whats-new-lightbox");
const above = (first: HTMLElement, second: HTMLElement) => !!(first.compareDocumentPosition(second) & Node.DOCUMENT_POSITION_FOLLOWING);

function touch(element: Element, from: number, to = from) {
  fireEvent.touchStart(element, { touches: [{ clientX: from, clientY: 300 }] });
  return fireEvent.touchEnd(element, { touches: [], changedTouches: [{ clientX: to, clientY: 300 }] });
}

beforeEach(() => {
  vi.useFakeTimers();
  viewport = { width: 390, height: 844 };
  listeners.clear();
  window.matchMedia = ((query: string) => ({
    get matches() { return matches(query); },
    media: query,
    addEventListener: (_: string, listener: () => void) => { listeners.add(listener); },
    removeEventListener: (_: string, listener: () => void) => { listeners.delete(listener); },
  })) as unknown as typeof window.matchMedia;
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => new Response(JSON.stringify(
    String(input) === UPDATE_WHATS_NEW_ENDPOINT
      ? { version: TARGET, channel: null, source: "none", highlights: [], releaseUrl: releasePageUrl(TARGET) }
      : {},
  ))));
  vi.spyOn(HTMLMediaElement.prototype, "play").mockImplementation(async () => {});
  vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => {});
  vi.spyOn(HTMLMediaElement.prototype, "load").mockImplementation(() => {});
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("the update screen on a phone held upright", () => {
  it.each([true, false])("says what is happening, how far it is and not to power off, then What's new, then the rest (fill %s)", async (fill) => {
    await mount(running(2), { fill });
    const now = screen.getByTestId("update-run-now");
    expect(within(now).getByRole("heading", { name: "Updating your device" })).toBeInTheDocument();
    expect(now).toHaveTextContent("Updating ClawBox and restarting");
    expect(within(now).getByRole("progressbar")).toHaveAttribute("aria-valuenow", "2");
    expect(now).toHaveTextContent("50%");
    expect(now).toHaveTextContent(POWER);
    const list = screen.getByTestId("update-steps-panel");
    expect(above(now, show())).toBe(true);
    expect(above(show(), list)).toBe(true);
    // Said once each, and still all there.
    expect(screen.getAllByRole("progressbar")).toHaveLength(1);
    expect(screen.getAllByText(POWER)).toHaveLength(1);
    expect(within(list).getByTestId("update-log-toggle")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Read the full release notes" })).toBeInTheDocument();
    expect(above(list, screen.getByText(/briefly go offline while restarting/))).toBe(true);
    // Under the clip its title, the chips, then the text.
    expect(above(within(show()).getByRole("tablist"), within(show()).getByTestId("whats-new-showcase-body"))).toBe(true);
  });

  it("is never at 100% before the run is finished", async () => {
    const update = await mount({ ...running(3), steps: steps(4) });
    expect(screen.getByTestId("update-run-percent")).toHaveTextContent("99%");
    update(COMPLETED);
    expect(screen.getByTestId("update-run-percent")).toHaveTextContent("100%");
  });

  it("puts a warning, a notice that needs the owner and a finished run above What's new", async () => {
    const warned = { ...running(2), warnings: [{ code: "repin-failed", message: "The pin was missing." }] } as UpdateState;
    const press = vi.fn();
    const notice: RunNotice = { icon: "pending_actions", tone: "warn", title: "Waiting for 1 agent run…", action: { label: "Update anyway", onClick: press } };
    const update = await mount(warned, { notice });
    expect(above(screen.getByTestId("update-warning-repin-failed"), show())).toBe(true);
    const action = screen.getByRole("button", { name: "Update anyway" });
    expect(above(action, show())).toBe(true);
    fireEvent.click(action);
    expect(press).toHaveBeenCalledTimes(1);
    expect(screen.getByText(POWER)).toBeInTheDocument();

    update(COMPLETED, { notice: { icon: "task_alt", title: "Update complete. Returning to the desktop…" } });
    expect(above(screen.getByText("Update complete. Returning to the desktop…"), show())).toBe(true);
    expect(above(screen.getByRole("button", { name: "Dismiss" }), show())).toBe(true);
    expect(screen.queryByText(POWER)).toBeNull();
  });

  it("keeps a failed run's reason above What's new", async () => {
    await mount({ ...FAILED, warnings: [{ code: "repin-failed", message: "The pin was missing." }] } as UpdateState);
    const whatsNew = screen.getByTestId("update-whats-new");
    expect(above(screen.getByTestId("update-error-panel"), whatsNew)).toBe(true);
    expect(above(screen.getByTestId("update-warning-repin-failed"), whatsNew)).toBe(true);
    expect(screen.queryByTestId("update-run-now")).toBeNull();
  });

  it("folds a feature's text to two lines, and holds the show while it is open", async () => {
    vi.spyOn(HTMLElement.prototype, "scrollHeight", "get").mockReturnValue(120);
    vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(40);
    await mount(running(2));
    const more = screen.getByRole("button", { name: "Show more" });
    expect(more).toHaveAttribute("aria-expanded", "false");
    const text = document.getElementById(more.getAttribute("aria-controls")!)!;
    expect(text).toHaveClass("line-clamp-2");
    // A tap gives the button the focus, in Chrome on Android too.
    act(() => more.focus());
    fireEvent.click(more);
    expect(text).not.toHaveClass("line-clamp-2");
    expect(show()).toHaveAttribute("data-paused", "true");
    fireEvent.click(screen.getByRole("button", { name: "Show less" }));
    expect(show()).toHaveAttribute("data-paused", "false");
  });

  it("folds the text again when the feature changes, so the show is not left waiting", async () => {
    vi.spyOn(HTMLElement.prototype, "scrollHeight", "get").mockReturnValue(120);
    vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(40);
    await mount(running(2));
    const more = screen.getByRole("button", { name: "Show more" });
    act(() => more.focus());
    fireEvent.click(more);
    expect(show()).toHaveAttribute("data-paused", "true");
    fireEvent.click(screen.getAllByTestId("whats-new-showcase-chip")[1]);
    expect(show()).toHaveAttribute("data-index", "1");
    expect(screen.queryByRole("button", { name: "Show less" })).toBeNull();
    expect(show()).toHaveAttribute("data-paused", "false");
  });

  it("folds the text again when the show itself goes on while the phone is turned", async () => {
    vi.spyOn(HTMLElement.prototype, "scrollHeight", "get").mockReturnValue(120);
    vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(40);
    await mount(running(2));
    fireEvent.click(screen.getByRole("button", { name: "Show more" }));
    turnTo(844, 390);
    const clip = show().querySelector("video")!;
    fireEvent.loadedData(clip);
    fireEvent.ended(clip);
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(show()).toHaveAttribute("data-index", "1");
    turnTo(390, 844);
    expect(screen.queryByRole("button", { name: "Show less" })).toBeNull();
    expect(show()).toHaveAttribute("data-paused", "false");
  });

  it.each([
    ["a desktop", 1440, 900],
    ["a small tablet held upright", 744, 1133],
    ["a phone held sideways", 844, 390],
  ])("leaves %s as it was", async (_, width, height) => {
    viewport = { width, height };
    await mount(running(2));
    expect(screen.queryByTestId("update-run-now")).toBeNull();
    expect(above(screen.getByTestId("update-steps-panel"), show())).toBe(true);
    expect(screen.getByTestId("update-run-notice")).toHaveTextContent(POWER);
    expect(within(show()).getByTestId("whats-new-showcase-logo")).toBeInTheDocument();
    expect(screen.queryByTestId("whats-new-showcase-expand")).toBeNull();
    touch(stage(), 150);
    fireEvent.click(stage());
    expect(viewer()).toBeNull();
  });
});

describe("the clip full screen on a phone", () => {
  it("opens on a tap, a click and its button, and closes back on the same feature with the focus on the button", async () => {
    await mount(running(2));
    fireEvent.click(within(show()).getAllByRole("tab")[1]);
    // The tap is the showcase's own: no click after it, which would close the viewer again.
    expect(touch(stage(), 150)).toBe(false);
    expect(viewer()).toHaveAttribute("aria-label", expect.stringMatching(/^Screenshot: /));
    expect(screen.getByTestId("whats-new-lightbox-video")).toHaveAttribute("src", WHATS_NEW_HIGHLIGHTS[1].video);
    expect(show()).toHaveAttribute("data-held", "false");
    act(() => { vi.advanceTimersByTime(60_000); });
    fireEvent.keyDown(window, { key: "Escape" });
    expect(viewer()).toBeNull();
    expect(show()).toHaveAttribute("data-index", "1");
    const expand = screen.getByRole("button", { name: "View screenshot full screen" });
    expect(document.activeElement).toBe(expand);
    // The focus on it does not hold the show.
    expect(show()).toHaveAttribute("data-paused", "false");

    fireEvent.click(expand);
    fireEvent.click(screen.getByRole("button", { name: "Close full screen" }));
    expect(viewer()).toBeNull();
    fireEvent.click(stage());
    expect(viewer()).not.toBeNull();
  });

  it("leaves the sound and pause buttons their own job", async () => {
    await mount(running(2));
    for (const mark of ["[data-clip-sound]", "[data-clip-pause]"]) {
      const button = show().querySelector(mark)!;
      touch(button, 150);
      fireEvent.click(button);
      expect(viewer(), mark).toBeNull();
    }
    expect(show().querySelector("[data-clip-sound]")).toHaveAttribute("aria-pressed", "true");
    expect(screen.getByRole("button", { name: "Play the video" })).toBeInTheDocument();
  });

  it("turns one feature per swipe, and the show under it with it", async () => {
    await mount(running(2));
    touch(stage(), 150);
    touch(viewer()!, 300, 200);
    expect(viewer()).toHaveAttribute("data-slide", "1");
    expect(show()).toHaveAttribute("data-index", "1");
    touch(viewer()!, 200, 300);
    expect(show()).toHaveAttribute("data-index", "0");
  });

  it("stays open while the update goes on, and when the phone is turned", async () => {
    const update = await mount(running(1));
    touch(stage(), 150);
    update(running(2));
    expect(viewer()).not.toBeNull();
    const before = show();
    turnTo(844, 390);
    expect(viewer()).not.toBeNull();
    expect(show()).toBe(before);
    expect(screen.queryByTestId("update-run-now")).toBeNull();
  });

  it("goes on when the viewer is closed after the phone was turned", async () => {
    await mount(running(2));
    touch(stage(), 150);
    turnTo(844, 390);
    fireEvent.keyDown(window, { key: "Escape" });
    expect(viewer()).toBeNull();
    expect(show()).toHaveAttribute("data-paused", "false");
  });

  it("shows the picture when the clip fails full screen, and closes when that is gone too", async () => {
    await mount(running(2));
    touch(stage(), 150);
    fireEvent.error(screen.getByTestId("whats-new-lightbox-video"));
    expect(screen.getByTestId("whats-new-lightbox-image")).toHaveAttribute("src", WHATS_NEW_HIGHLIGHTS[0].fullImage);
    fireEvent.error(within(show()).getByTestId("update-whats-new-image"));
    expect(viewer()).toBeNull();
    expect(screen.queryByTestId("whats-new-showcase-expand")).toBeNull();
    // The next feature has its clip, and does not open by itself.
    fireEvent.click(within(show()).getAllByRole("tab")[1]);
    expect(viewer()).toBeNull();
    expect(screen.getByTestId("whats-new-showcase-expand")).toBeInTheDocument();
  });

  it.each<[string, Parameters<typeof view>]>([
    ["fails", [FAILED]],
    ["finishes", [COMPLETED]],
    ["needs the owner", [running(2), { notice: { icon: "pending_actions", tone: "warn", title: "Waiting for 1 agent run…" } }]],
    ["has a warning", [{ ...running(2), warnings: [{ code: "repin-failed", message: "The pin was missing." }] } as UpdateState]],
  ])("closes when the update %s", async (_, next) => {
    const update = await mount(running(2));
    touch(stage(), 150);
    expect(viewer()).not.toBeNull();
    update(...next);
    expect(viewer()).toBeNull();
  });

  it("hands the focus to the failure's heading when the update fails under it, and only then", async () => {
    const update = await mount(running(2));
    touch(stage(), 150);
    expect(viewer()).toContainElement(document.activeElement as HTMLElement);
    update(FAILED);
    expect(screen.getByRole("heading", { name: "Update failed" })).toHaveFocus();
    cleanup();
    const closed = await mount(running(2));
    closed(FAILED);
    expect(screen.getByRole("heading", { name: "Update failed" })).not.toHaveFocus();
  });

  it("stays open when a notice clears and an older warning remains", async () => {
    const warned = { ...running(2), warnings: [{ code: "repin-failed", message: "The pin was missing." }] } as UpdateState;
    const update = await mount(warned, { notice: { icon: "pending_actions", tone: "warn", title: "Waiting for 1 agent run…" } });
    touch(stage(), 150);
    expect(viewer()).not.toBeNull();
    update(warned);
    expect(viewer()).not.toBeNull();
  });
});
