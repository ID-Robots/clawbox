/** How the full-screen phone chat comes and goes: one short slide each way, never past its edge. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, render, screen } from "@/tests/helpers/test-utils";
import ChatPopup, { PHONE_SLIDE_MS } from "@/components/ChatPopup";
import { resetHarnessCache } from "@/lib/client-harness";

vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });

const motion = (reduced: boolean) => vi.stubGlobal("matchMedia", (query: string) => ({ matches: reduced && query.includes("reduce"), media: query, addEventListener() {}, removeEventListener() {} }));

beforeEach(() => {
  resetHarnessCache();
  window.localStorage.clear();
  motion(false);
  vi.stubGlobal("WebSocket", class { close() {} send() {} addEventListener() {} removeEventListener() {} });
  vi.stubGlobal("fetch", vi.fn(async (input: unknown) => ({ ok: true, json: async () => (String(input).includes("/harness/active") ? { active: "hermes", edition: "hermes" } : String(input).includes("/hermes/models") ? { provider: "openrouter", current: "", reasoning: "medium", providers: [], models: [] } : {}) })));
});
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); resetHarnessCache(); });

async function opened(mobile: boolean) {
  const view = render(<ChatPopup isOpen onClose={() => {}} mobile={mobile} />);
  await vi.waitFor(() => expect(screen.getByTestId("chat-popup").style.transform).toBe("scale(1) translateY(0)"));
  return { ...view, close: () => view.rerender(<ChatPopup isOpen={false} onClose={() => {}} mobile={mobile} />), open: () => view.rerender(<ChatPopup isOpen onClose={() => {}} mobile={mobile} />) };
}

describe("the phone chat's slide", () => {
  it("comes up whole, on a curve that stays inside its ends", async () => {
    render(<ChatPopup isOpen onClose={() => {}} mobile />);
    const { style } = screen.getByTestId("chat-popup");
    expect(style.transform).toBe("translateY(100%)");
    expect(style.opacity).toBe("1");
    const [, y1, , y2] = /cubic-bezier\(([^)]*)\)/.exec(style.transition)![1].split(",").map(Number);
    for (const y of [y1, y2]) { expect(y).toBeGreaterThanOrEqual(0); expect(y).toBeLessThanOrEqual(1); }
  });

  it("goes down the same way, out of reach while it does, and is gone after", async () => {
    const chat = await opened(true);
    vi.useFakeTimers();
    chat.close();
    const popup = screen.getByTestId("chat-popup");
    expect(popup.style.transform).toBe("translateY(100%)");
    expect(popup).toHaveAttribute("inert");
    act(() => { vi.advanceTimersByTime(PHONE_SLIDE_MS); });
    expect(screen.queryByTestId("chat-popup")).toBeNull();
  });

  it("comes back when it is opened again on its way down", async () => {
    const chat = await opened(true);
    chat.close();
    chat.open();
    expect(screen.getByTestId("chat-popup")).not.toHaveAttribute("inert");
    await act(() => new Promise((done) => setTimeout(done, PHONE_SLIDE_MS + 40)));
    expect(screen.getByTestId("chat-popup").style.transform).toBe("scale(1) translateY(0)");
  });

  it("is simply gone with reduced motion, and on the desktop", async () => {
    motion(true);
    (await opened(true)).close();
    expect(screen.queryByTestId("chat-popup")).toBeNull();
    motion(false);
    (await opened(false)).close();
    expect(screen.queryByTestId("chat-popup")).toBeNull();
  });
});
