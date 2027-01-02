import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor } from "@/tests/helpers/test-utils";
import ChromeDesktop from "@/app/page";
import { resetHarnessCache } from "@/lib/client-harness";
import { setWakePage } from "@/lib/call/wake-listen";
import { _resetSessionUserForTest } from "@/lib/use-session-user";
import { WHATS_NEW_RELEASE } from "@/lib/whats-new";

/** The desktop listens for the wake phrase, and offers to set it up, only with its flag on (wake-word-switch.ts), whatever this browser has stored. */

vi.mock("@/components/Mascot", () => ({ default: () => null }));
vi.mock("@/components/TimezoneAdopter", () => ({ default: () => null }));
vi.mock("@/components/ChatPopup", () => ({ default: () => null, CHAT_PANEL_GAP: 12 }));
vi.mock("@/components/WakeWord", () => ({ default: () => <div data-testid="wake-word-mounted" />, WAKE_TROUBLE: {}, useWakeTrouble: () => null }));

// Mounts the whole desktop shell per case — see test-timeout-hygiene.test.ts.
vi.setConfig({ testTimeout: 20_000, hookTimeout: 20_000 });

const answer = (body: unknown) => ({ ok: true, status: 200, headers: new Headers(), json: async () => body, text: async () => JSON.stringify(body) });
let me: Record<string, unknown>;
let whatsNew: Record<string, unknown>;
/** ClawBox AI is set up: no card offers it. */
let clawaiConfigured: boolean;
/** What the box takes its time for, before it says whether to offer the setup. */
let wakeRead: Promise<void>;
const asked: string[] = [];
const getUserMedia = vi.fn();

beforeEach(() => {
  resetHarnessCache();
  _resetSessionUserForTest();
  whatsNew = {};
  wakeRead = Promise.resolve();
  clawaiConfigured = true;
  asked.length = 0;
  getUserMedia.mockReset();
  Object.defineProperty(navigator, "mediaDevices", { value: Object.assign(new EventTarget(), { getUserMedia }), configurable: true });
  setWakePage({ on: false });
  window.localStorage.clear();
  window.localStorage.setItem("clawbox-wake-word", "on");
  vi.stubGlobal("fetch", vi.fn(async (input: unknown) => {
    const url = String(input);
    asked.push(url);
    if (url.includes("/setup-api/call/wake-word")) await wakeRead;
    if (url.includes("/setup-api/call/wake-word")) return answer({ phrase: "Hey Rhasspy", version: "1", voice: "v1", samples: [], check: null, setup: true });
    if (url.includes("/setup-api/ai-models/status")) return answer({ clawaiConfigured });
    if (url.includes("/setup-api/whats-new")) return answer(whatsNew);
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
  expect(screen.queryByTestId("wake-setup")).toBeNull();
  expect(asked.some((url) => url.includes("wake-word"))).toBe(false);
});

it("is mounted for the owner with the flag on", async () => {
  me = { username: "clawbox", isOwner: true, wakeWord: true };
  render(<ChromeDesktop />);
  expect(await screen.findByTestId("wake-word-mounted")).toBeInTheDocument();
});

it("offers the owner the setup, outside Settings, and opens no microphone for it", async () => {
  me = { username: "clawbox", isOwner: true, wakeWord: true };
  render(<ChromeDesktop />);
  expect((await screen.findByTestId("wake-setup")).textContent).toContain("“Hey Rhasspy”");
  expect(getUserMedia).not.toHaveBeenCalled();
});

it("offers it to nobody else", async () => {
  // The box tells only the owner of the flag; a user's page does not go by it either.
  me = { username: "maria", isOwner: false, multiUser: true, wakeWord: true };
  render(<ChromeDesktop />);
  await screen.findByTestId("desktop-notice-stack");
  await act(async () => { await new Promise((r) => setTimeout(r, 200)); });
  expect(screen.queryByTestId("wake-setup")).toBeNull();
  expect(asked.some((url) => url.includes("wake-word"))).toBe(false);
});

it("offers it after What's new, not over it", async () => {
  me = { username: "clawbox", isOwner: true, wakeWord: true };
  whatsNew = { show: true, release: WHATS_NEW_RELEASE, version: "4.6.0", edition: "openclaw", cta: { paidFeatures: false, editionSwitch: null }, freeMonthCode: null };
  render(<ChromeDesktop />);
  const card = await screen.findByTestId("whats-new-card");
  await screen.findByTestId("wake-word-mounted");
  await act(async () => { await new Promise((r) => setTimeout(r, 200)); });
  expect(screen.queryByTestId("wake-setup")).toBeNull();
  fireEvent.keyDown(card, { key: "Escape" });
  await waitFor(() => expect(screen.getByTestId("wake-setup")).toBeInTheDocument());
  expect(screen.queryByTestId("whats-new-card")).toBeNull();
});

it("offers it after the notice cards, not over them", async () => {
  me = { username: "clawbox", isOwner: true, wakeWord: true };
  clawaiConfigured = false;
  let answers = () => {};
  wakeRead = new Promise((done) => { answers = done; });
  render(<ChromeDesktop />);
  const stack = await screen.findByTestId("desktop-notice-stack");
  await waitFor(() => expect(stack.querySelector("button")).not.toBeNull());
  await act(async () => { answers(); await new Promise((r) => setTimeout(r, 200)); });
  expect(screen.queryByTestId("wake-setup")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Dismiss ClawBox AI offer" }));
  expect(await screen.findByTestId("wake-setup")).toBeInTheDocument();
});
