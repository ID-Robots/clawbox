import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { act, render, screen } from "@/tests/helpers/test-utils";
import ChromeDesktop from "@/app/page";
import { resetHarnessCache } from "@/lib/client-harness";
import { _resetSessionUserForTest } from "@/lib/use-session-user";

/** The desktop listens for the wake phrase only with its flag on (wake-word-switch.ts), whatever this browser has stored. */

vi.mock("@/components/Mascot", () => ({ default: () => null }));
vi.mock("@/components/TimezoneAdopter", () => ({ default: () => null }));
vi.mock("@/components/ChatPopup", () => ({ default: () => null, CHAT_PANEL_GAP: 12 }));
vi.mock("@/components/WakeWord", () => ({ default: () => <div data-testid="wake-word-mounted" /> }));

// Mounts the whole desktop shell per case — see test-timeout-hygiene.test.ts.
vi.setConfig({ testTimeout: 20_000, hookTimeout: 20_000 });

const answer = (body: unknown) => ({ ok: true, status: 200, headers: new Headers(), json: async () => body, text: async () => JSON.stringify(body) });
let me: Record<string, unknown>;

beforeEach(() => {
  resetHarnessCache();
  _resetSessionUserForTest();
  window.localStorage.clear();
  window.localStorage.setItem("clawbox-wake-word", "on");
  vi.stubGlobal("fetch", vi.fn(async (input: unknown) => {
    const url = String(input);
    if (url.includes("/setup-api/setup/status")) return answer({ setup_complete: true });
    if (url.includes("/setup-api/users/me")) return answer(me);
    if (url.includes("/setup-api/harness/active")) return answer({ active: "openclaw", edition: "openclaw", activeKnown: true });
    return answer({});
  }));
  vi.stubGlobal("matchMedia", (query: string) => ({
    matches: false, media: query, onchange: null,
    addListener: () => {}, removeListener: () => {}, addEventListener: () => {}, removeEventListener: () => {}, dispatchEvent: () => false,
  }));
});
afterEach(() => vi.unstubAllGlobals());

it("is not mounted with the flag off", async () => {
  me = { username: "clawbox", isOwner: true };
  render(<ChromeDesktop />);
  await screen.findByTestId("desktop-notice-stack");
  await act(async () => { await new Promise((r) => setTimeout(r, 100)); });
  expect(screen.queryByTestId("wake-word-mounted")).toBeNull();
});

it("is mounted for the owner with the flag on", async () => {
  me = { username: "clawbox", isOwner: true, wakeWord: true };
  render(<ChromeDesktop />);
  expect(await screen.findByTestId("wake-word-mounted")).toBeInTheDocument();
});
