import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor } from "@/tests/helpers/test-utils";
import SystemTray, { type PhonePanel } from "@/components/SystemTray";
import { _resetSessionUserForTest } from "@/lib/use-session-user";
import { CAPTURE_REQUEST_EVENT, registerOverlay } from "@/lib/screenshot/session";

// TASK-3946: held upright the phone has no bar, so its tray carries what the
// bar did. Everywhere else the tray is the power menu it was.

vi.mock("next/image", () => ({ default: () => null }));
vi.mock("@/lib/i18n", () => ({ useT: () => ({ t: (key: string) => key }) }));

const phone = (over: Partial<PhonePanel> = {}): PhonePanel => ({
  top: 0,
  clawkeepStatus: { protection: { state: "protected", reason: "ok" } as never, busy: false, restoring: false },
  clawAiAuthenticated: true,
  onClawKeep: vi.fn(),
  ...over,
});
let request: ReturnType<typeof vi.fn>;

beforeEach(() => {
  _resetSessionUserForTest();
  request = vi.fn(() => Promise.resolve());
  Object.defineProperty(document.documentElement, "requestFullscreen", { value: request, configurable: true });
  vi.stubGlobal("fetch", vi.fn(async (input: unknown) => {
    const url = String(input);
    const body = url.includes("/users/me") ? { username: "clawbox", isOwner: true, multiUser: false }
      : url.includes("/system/battery") ? { available: true, percent: 64, state: "discharging", minutesLeft: null }
      : { online: true, latencyMs: 9 };
    return { ok: true, status: 200, json: async () => body };
  }));
});
afterEach(() => {
  vi.unstubAllGlobals();
  delete (document.documentElement as { requestFullscreen?: unknown }).requestFullscreen;
});

describe("SystemTray on a phone held upright", () => {
  it("adds the account, the battery, ClawKeep and fullscreen to the power menu", async () => {
    render(<SystemTray isOpen onClose={vi.fn()} phone={phone()} />);
    expect(screen.getByRole("dialog", { name: "shelf.systemPanel" })).toBeInTheDocument();
    expect(await screen.findByTestId("tray-session-user")).toHaveTextContent("clawbox");
    expect(await screen.findByTestId("shelf-battery")).toHaveTextContent("64%");
    expect(screen.getByTestId("tray-clawkeep")).toHaveTextContent("clawkeep.status.protected");
    for (const name of [/shelf\.fullscreen$/, /tray\.restart$/, /tray\.shutDown$/]) expect(screen.getByRole("button", { name })).toBeInTheDocument();
  });

  it("closes, then opens ClawKeep or asks for fullscreen in the same click", () => {
    const onClose = vi.fn();
    const props = phone();
    render(<SystemTray isOpen onClose={onClose} phone={props} />);
    fireEvent.click(screen.getByTestId("tray-clawkeep"));
    expect(props.onClawKeep).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByTestId("tray-fullscreen"));
    expect(request).toHaveBeenCalledTimes(1);
    expect(onClose).toHaveBeenCalledTimes(2);
  });

  it("takes a screenshot only where the desktop can answer it", () => {
    const asked = vi.fn();
    window.addEventListener(CAPTURE_REQUEST_EVENT, asked);
    const { rerender } = render(<SystemTray isOpen onClose={vi.fn()} phone={phone()} />);
    expect(screen.queryByTestId("tray-screenshot")).not.toBeInTheDocument();
    let release = () => {};
    act(() => { release = registerOverlay("desktop").release; });
    rerender(<SystemTray isOpen onClose={vi.fn()} phone={phone()} />);
    fireEvent.click(screen.getByTestId("tray-screenshot"));
    expect(asked).toHaveBeenCalledTimes(1);
    act(() => release());
    window.removeEventListener(CAPTURE_REQUEST_EVENT, asked);
  });

  it("says what is wrong with ClawKeep, and has no row for a member of staff", () => {
    const { rerender } = render(<SystemTray isOpen onClose={vi.fn()} phone={phone({ clawkeepStatus: { protection: { state: "lapsed", reason: "stale" } as never, busy: false, restoring: false } })} />);
    expect(screen.getByTestId("tray-clawkeep")).toHaveTextContent("shelf.clawkeepStale");
    rerender(<SystemTray isOpen onClose={vi.fn()} phone={phone({ clawAiAuthenticated: false })} />);
    expect(screen.getByTestId("tray-clawkeep")).toHaveTextContent("shelf.connectClawBoxAI");
    rerender(<SystemTray isOpen onClose={vi.fn()} phone={phone({ onClawKeep: undefined })} />);
    expect(screen.queryByTestId("tray-clawkeep")).not.toBeInTheDocument();
  });

  it("is the same power menu as before everywhere else", async () => {
    render(<SystemTray isOpen onClose={vi.fn()} />);
    await waitFor(() => expect(screen.getByText(/tray\.internet/)).toBeInTheDocument());
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    for (const id of ["tray-session-user", "tray-clawkeep", "tray-fullscreen", "tray-screenshot", "tray-close", "shelf-battery"]) expect(screen.queryByTestId(id), id).not.toBeInTheDocument();
    expect(screen.getByTestId("system-tray").className).toContain("bottom-16 right-2 w-72");
  });
});
