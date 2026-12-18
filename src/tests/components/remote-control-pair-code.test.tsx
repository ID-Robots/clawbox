/**
 * Settings → Remote Control → Pair a phone (TASK-3703): a code still being
 * made when Remote Access changes its address is dropped, so no QR for the old
 * address appears; a code made with no change in between is shown.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor } from "@/tests/helpers/test-utils";
import RemoteControlPanel from "@/components/RemoteControlPanel";

// One `t` for every render: the panel's status poll restarts whenever `t`
// changes, and a new one per render would poll without pause.
vi.mock("@/lib/i18n", () => {
  const t = (key: string) => key;
  return { useT: () => ({ t }) };
});

vi.mock("@/lib/clipboard", () => ({ copyToClipboard: vi.fn(async () => true) }));

const ADDRESS_A = "https://first-address-words.trycloudflare.com";
const ADDRESS_B = "https://second-address-words.trycloudflare.com";

let address = ADDRESS_A;
/** The device-list answer makeCode waits for, released by the test. */
let releaseDevices: (() => void) | null = null;
let holdDevices = false;

function json(body: unknown): Response {
  return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
}

beforeEach(() => {
  // The status poll runs every 15 s once an address shows; the test steps it.
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"], shouldAdvanceTime: true });
  address = ADDRESS_A;
  holdDevices = false;
  releaseDevices = null;
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url.startsWith("/login-api/pair/devices")) {
      if (holdDevices) {
        await new Promise<void>((resolve) => { releaseDevices = resolve; });
      }
      return json({ devices: [] });
    }
    if (url === "/login-api/pair" && init?.method === "POST") {
      return json({ url: `${address}/login-api/pair?t=${"a".repeat(64)}`, id: "0123456789abcdef", expiresAt: Date.now() + 300_000 });
    }
    return json({
      tunnel: { installed: true, service: "active", url: address, history: [] },
      portalAddDeviceUrl: "https://clawbox.com/addDevice",
      portalWeb: "https://clawbox.com",
    });
  }));
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

async function showCode() {
  render(<RemoteControlPanel />);
  const button = await screen.findByRole("button", { name: "remoteControl.pair.show" });
  holdDevices = true;
  fireEvent.click(button);
  await waitFor(() => expect(releaseDevices).not.toBeNull());
}

describe("Pair a phone — a code made across an address change", () => {
  it("is dropped: no QR for the old address once Remote Access moved", async () => {
    await showCode();
    // The tunnel comes back on another address while the code is being made.
    address = ADDRESS_B;
    await act(async () => { await vi.advanceTimersByTimeAsync(15_000); });
    expect(await screen.findByText(ADDRESS_B)).toBeInTheDocument();
    await act(async () => { releaseDevices!(); });
    await act(async () => { await new Promise((r) => setTimeout(r, 50)); });
    expect(screen.queryByTestId("pair-phone-qr")).toBeNull();
  });

  it("is shown when nothing changed while it was made", async () => {
    await showCode();
    await act(async () => { releaseDevices!(); });
    expect(await screen.findByTestId("pair-phone-qr")).toBeInTheDocument();
  });
});
