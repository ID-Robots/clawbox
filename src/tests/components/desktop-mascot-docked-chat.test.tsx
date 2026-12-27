import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor } from "@/tests/helpers/test-utils";
import ChromeDesktop from "@/app/page";
import { resetHarnessCache } from "@/lib/client-harness";
import { _resetSessionUserForTest } from "@/lib/use-session-user";

// TASK-3907: in the new look the mascot leaves the desktop while the chat is
// docked to a side, and comes back when it is undocked or closed. The owner's
// own switch (`ui_mascot_hidden`) is neither read nor written by that. The
// chat is stubbed the way ChatPopup reports itself; the mascot is stubbed and
// counts how often it was put on the page, so a flash on reload would show.

const PANEL = 420;
let mounts = 0;
/** What the assistant had the mascot do, and the ring and the answers in between. */
const moves: string[] = [];
let ring: Array<Record<string, unknown>> = [];
const answers: Array<{ key: string; value: string }> = [];
/** The box's own KV route, where a test keeps what is written. */
let device: ((body: { key: string; value: string }) => void) | null = null;
let kvStore: Record<string, string> = {};

let newLook = true;
vi.mock("@/lib/look", async (original) => ({ ...(await original<typeof import("@/lib/look")>()), get newLook() { return newLook; } }));
vi.mock("@/lib/client-kv", async (original) => ({
  ...(await original<typeof import("@/lib/client-kv")>()),
  get: (key: string) => kvStore[key] ?? null,
  set: (key: string, value: string) => { kvStore[key] = value; },
  remove: (key: string) => { delete kvStore[key]; },
}));
vi.mock("@/components/Mascot", async () => {
  const { useEffect } = await import("react");
  const kv = await import("@/lib/client-kv");
  return {
    default: function MascotStub({ onTap }: { onTap?: () => void }) {
      useEffect(() => { mounts += 1; }, []);
      useEffect(() => {
        const onMove = (e: Event) => {
          if (kv.get("clawbox-mascot-hidden") === "1") return;
          const detail = (e as CustomEvent<{ to: string; answer?: string }>).detail;
          moves.push(detail.to);
          detail.answer = "done";
        };
        window.addEventListener("clawbox-mascot-move", onMove);
        return () => window.removeEventListener("clawbox-mascot-move", onMove);
      }, []);
      return kv.get("clawbox-mascot-hidden") === "1" ? null : <button data-mascot="crab" data-testid="mascot-stub" onClick={onTap}>crab</button>;
    },
  };
});
vi.mock("@/components/ChatPopup", async () => {
  const { useEffect, useRef } = await import("react");
  return {
    CHAT_PANEL_GAP: 12,
    default: function ChatStub(props: { isOpen: boolean; onClose: () => void; windowSession?: string; initialPanelWidth?: number; onDockSideChange?: (side: "left" | "right") => void; onPanelModeChange?: (width: number) => void }) {
      const { isOpen, onPanelModeChange, initialPanelWidth = 0 } = props;
      const kept = useRef(0);
      // As ChatPopup does: closing hands the strip back and remembers it, opening takes it again.
      useEffect(() => {
        if (!isOpen && initialPanelWidth > 0) { kept.current = initialPanelWidth; onPanelModeChange?.(0); }
        if (isOpen && initialPanelWidth === 0 && kept.current > 0) { onPanelModeChange?.(kept.current); kept.current = 0; }
      }, [isOpen, initialPanelWidth, onPanelModeChange]);
      if (props.windowSession) return null;
      return (
        <div data-testid="chat-main-stub" data-open={isOpen}>
          <button onClick={() => { props.onDockSideChange?.("left"); onPanelModeChange?.(PANEL); }}>dock left</button>
          <button onClick={() => { props.onDockSideChange?.("right"); onPanelModeChange?.(PANEL); }}>dock right</button>
          <button onClick={() => onPanelModeChange?.(0)}>undock</button>
          <button onClick={props.onClose}>close the chat</button>
        </div>
      );
    },
  };
});
vi.mock("@/components/TimezoneAdopter", () => ({ default: () => null }));
vi.mock("@/components/FilesApp", () => ({ default: () => null }));
vi.mock("@/components/SettingsApp", () => ({ default: () => null }));

// Mounts the whole desktop shell per case — see test-timeout-hygiene.test.ts.
vi.setConfig({ testTimeout: 20_000, hookTimeout: 20_000 });

function answer(body: unknown) {
  return { ok: true, status: 200, headers: new Headers(), json: async () => body, text: async () => JSON.stringify(body) };
}

let prefs: Record<string, unknown> = {};
const prefWrites: Array<Record<string, unknown>> = [];
/** Held shut, the saved layout is not known yet. */
let letPrefsThrough: Promise<void> = Promise.resolve();

beforeEach(() => {
  prefs = { desktop_apps: ["settings", "files"] };
  prefWrites.length = 0;
  mounts = 0;
  moves.length = 0;
  ring = [];
  answers.length = 0;
  device = null;
  kvStore = {};
  letPrefsThrough = Promise.resolve();
  resetHarnessCache();
  _resetSessionUserForTest();
  window.localStorage.clear();
  Object.defineProperty(window, "innerWidth", { value: 1600, configurable: true });
  Object.defineProperty(window, "innerHeight", { value: 1000, configurable: true });
  vi.stubGlobal("fetch", vi.fn(async (input: unknown, init?: RequestInit) => {
    const url = String(input);
    if (url.includes("/setup-api/kv")) {
      if ((init?.method ?? "GET").toUpperCase() === "GET") return answer({ value: JSON.stringify(ring) });
      const body = JSON.parse(String(init?.body)) as { key: string; value: string };
      answers.push(body);
      device?.(body);
      return answer({ ok: true });
    }
    if (url.includes("/setup-api/desktop/state")) return answer({ user: "clawbox", state: null });
    if (url.includes("/setup-api/preferences")) {
      if ((init?.method ?? "GET").toUpperCase() === "GET") { await letPrefsThrough; return answer(prefs); }
      prefWrites.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
      return answer({ ok: true });
    }
    if (url.includes("/setup-api/users/me")) return answer({ username: "clawbox", isOwner: true, multiUser: false });
    if (url.includes("/setup-api/setup/status")) return answer({ setup_complete: true });
    if (url.includes("/setup-api/harness/active")) return answer({ active: "openclaw", edition: "openclaw", activeKnown: true });
    return answer({});
  }));
  vi.stubGlobal("matchMedia", (query: string) => ({
    matches: false, media: query, onchange: null,
    addListener: () => {}, removeListener: () => {}, addEventListener: () => {}, removeEventListener: () => {}, dispatchEvent: () => false,
  }));
});

afterEach(() => {
  newLook = true;
  vi.unstubAllGlobals();
});

const crab = () => screen.queryByTestId("mascot-stub");
/** The desktop up, the crab on it, and the chat opened by a tap on the crab. */
async function chatting() {
  render(<ChromeDesktop />);
  fireEvent.click(await screen.findByTestId("mascot-stub"));
  await waitFor(() => expect(screen.getByTestId("chat-main-stub")).toHaveAttribute("data-open", "true"));
}
const hiddenWrites = () => prefWrites.filter((write) => write.ui_mascot_hidden === 1);

describe("the mascot and a docked chat, in the new look", () => {
  it.each(["dock left", "dock right"])("leaves on %s, deaf to a press from the first moment", async (dock) => {
    await chatting();
    expect(crab()).toBeInTheDocument();
    fireEvent.click(screen.getByText(dock));
    expect(crab() === null || crab()!.closest("[inert]") !== null).toBe(true);
    await waitFor(() => expect(crab()).toBeNull());
    expect(hiddenWrites()).toEqual([]);
    expect(kvStore["clawbox-mascot-hidden"]).toBeUndefined();
  });

  it("comes back when the chat is undocked", async () => {
    await chatting();
    fireEvent.click(screen.getByText("dock right"));
    await waitFor(() => expect(crab()).toBeNull());
    fireEvent.click(screen.getByText("undock"));
    await waitFor(() => expect(crab()).toBeInTheDocument());
    expect(crab()?.closest("[inert]")).toBeNull();
  });

  it("comes back when the docked chat is closed, and leaves again when it opens docked", async () => {
    await chatting();
    fireEvent.click(screen.getByText("dock left"));
    await waitFor(() => expect(crab()).toBeNull());
    fireEvent.click(screen.getByText("close the chat"));
    await waitFor(() => expect(crab()).toBeInTheDocument());
    fireEvent.click(crab()!);
    await waitFor(() => expect(crab()).toBeNull());
  });

  it("is never put on the page when a reload finds the chat docked, not even before the layout is read", async () => {
    prefs = { ...prefs, ui_chat_panel_width: PANEL, ui_chat_dock_side: "left" };
    let open = () => {};
    letPrefsThrough = new Promise((go) => { open = go; });
    render(<ChromeDesktop />);
    await screen.findByTestId("chat-main-stub");
    expect(mounts).toBe(0);
    await act(async () => { open(); });
    await waitFor(() => expect(screen.getByTestId("chat-main-stub")).toHaveAttribute("data-open", "true"));
    await act(async () => { await new Promise((go) => setTimeout(go, 300)); });
    expect(mounts).toBe(0);
    fireEvent.click(screen.getByText("undock"));
    await waitFor(() => expect(crab()).toBeInTheDocument());
  });

  it("stays away when the owner has switched it off, whatever the chat does", async () => {
    prefs = { ...prefs, ui_mascot_hidden: 1, ui_chat_panel_width: PANEL };
    kvStore["clawbox-mascot-hidden"] = "1";
    render(<ChromeDesktop />);
    await waitFor(() => expect(screen.getByTestId("chat-main-stub")).toHaveAttribute("data-open", "true"));
    fireEvent.click(screen.getByText("undock"));
    await waitFor(() => expect(mounts).toBe(1));
    expect(crab()).toBeNull();
    fireEvent.click(screen.getByText("dock right"));
    fireEvent.click(screen.getByText("close the chat"));
    await act(async () => { await new Promise((go) => setTimeout(go, 300)); });
    expect(crab()).toBeNull();
    expect(kvStore["clawbox-mascot-hidden"]).toBe("1");
    expect(prefWrites.filter((write) => write.ui_mascot_hidden === 0)).toEqual([]);
  });

  it("keeps the owner's switch when it is moved while the mascot is away", async () => {
    await chatting();
    fireEvent.click(screen.getByText("dock right"));
    await waitFor(() => expect(crab()).toBeNull());
    act(() => { window.dispatchEvent(new Event("clawbox-hide-mascot")); });
    fireEvent.click(screen.getByText("undock"));
    await waitFor(() => expect(mounts).toBe(2));
    expect(crab()).toBeNull();
  });

  it("goes at once with reduced motion", async () => {
    vi.stubGlobal("matchMedia", (query: string) => ({
      matches: query.includes("reduced-motion"), media: query, onchange: null,
      addListener: () => {}, removeListener: () => {}, addEventListener: () => {}, removeEventListener: () => {}, dispatchEvent: () => false,
    }));
    await chatting();
    fireEvent.click(screen.getByText("dock right"));
    expect(crab()).toBeNull();
  });

  it("stands where it stood in every other look", async () => {
    newLook = false;
    await chatting();
    fireEvent.click(screen.getByText("dock right"));
    await act(async () => { await new Promise((go) => setTimeout(go, 300)); });
    expect(crab()).toBeInTheDocument();
    expect(mounts).toBe(1);
  });
});

describe("the assistant's ui_mascot_move, on an open desktop (TASK-4068)", () => {
  const send = (to: string, ts = Date.now()) => { ring = [{ id: `id-${to}`, ts, type: "mascot_move", to, cmd: "c1" }]; };
  const answered = () => answers.filter((a) => a.key === "ui:pending-action").map((a) => JSON.parse(a.value));

  it("hands it to the mascot and answers once it was taken", async () => {
    send("left");
    render(<ChromeDesktop />);
    await screen.findByTestId("mascot-stub");
    await waitFor(() => expect(answered()).toHaveLength(1));
    // The ring may be read before the mascot is on the page: then it says so.
    if (moves.length === 0) { answers.length = 0; ring = [{ ...ring[0], id: "again" }]; await waitFor(() => expect(answered()).toHaveLength(1), { timeout: 5000 }); }
    expect(moves).toEqual(["left"]);
    expect(answered()).toEqual([{ type: "mascot_moved", cmd: "c1", why: "done" }]);
  });

  it("keeps the answer to each of two moves it took in one poll", async () => {
    // As /setup-api/kv does: the pending action goes on the ring, any other key holds its last value.
    const kept: Record<string, string> = {};
    device = ({ key, value }) => {
      if (key === "ui:pending-action") ring = [...ring, { ...JSON.parse(value), id: `r${ring.length}`, ts: Date.now() }];
      else kept[key] = value;
    };
    render(<ChromeDesktop />);
    await screen.findByTestId("mascot-stub");
    const ts = Date.now();
    ring = [{ id: "a", ts, type: "mascot_move", to: "left", cmd: "first" }, { id: "b", ts, type: "mascot_move", to: "stop", cmd: "second" }];
    await waitFor(() => expect(moves).toEqual(["left", "stop"]), { timeout: 5000 });
    await act(async () => { await new Promise((r) => setTimeout(r, 50)); });
    const readable = JSON.stringify([ring.filter((a) => a.type !== "mascot_move"), kept]);
    expect(readable).toContain("first");
    expect(readable).toContain("second");
  });

  it("answers hidden when the owner switched it off", async () => {
    kvStore["clawbox-mascot-hidden"] = "1";
    send("right");
    render(<ChromeDesktop />);
    await waitFor(() => expect(answered()).toEqual([{ type: "mascot_moved", cmd: "c1", why: "hidden" }]), { timeout: 5000 });
    expect(moves).toEqual([]);
  });

  it("answers absent while a docked chat stands in its place", async () => {
    await chatting();
    fireEvent.click(screen.getByText("dock right"));
    await waitFor(() => expect(crab()).toBeNull());
    send("middle");
    await waitFor(() => expect(answered()).toEqual([{ type: "mascot_moved", cmd: "c1", why: "absent" }]), { timeout: 5000 });
    expect(moves).toEqual([]);
  });

  it("leaves one the tool has given up on", async () => {
    send("left", Date.now() - 6_000);
    render(<ChromeDesktop />);
    await screen.findByTestId("mascot-stub");
    await act(async () => { await new Promise((r) => setTimeout(r, 2500)); });
    expect(moves).toEqual([]);
    expect(answered()).toEqual([]);
  });
});
