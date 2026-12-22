import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, render, waitFor } from "@/tests/helpers/test-utils";
import ChromeDesktop from "@/app/page";
import { resetHarnessCache } from "@/lib/client-harness";
import { _resetSessionUserForTest } from "@/lib/use-session-user";
import { OPEN_AGENT_ROLE_CHAT_EVENT } from "@/lib/agent-roles";

// The desktop's half of a chat command card (TASK-3218): `clawbox:open-terminal`
// with `paste` opens a NEW Terminal window whose first tab is handed the
// command to put at the prompt unsent (`pasteCommand`), never as the typed-
// and-run `initialCommand`; `command` (the card's Run, the Coding Agent) is
// what it always was.

const { tabsProps, popupProps } = vi.hoisted(() => ({ tabsProps: [] as Array<{ mount: number; props: Record<string, unknown> }>, popupProps: [] as Array<Record<string, unknown>> }));
vi.mock("@/components/TerminalTabs", async () => {
  const { useState } = await import("react");
  let mounts = 0;
  return {
    default: function TerminalTabsProbe(props: Record<string, unknown>) {
      const [mount] = useState(() => ++mounts);
      tabsProps.push({ mount, props });
      return null;
    },
  };
});
vi.mock("@/components/Mascot", () => ({ default: () => null }));
vi.mock("@/components/ChatPopup", () => ({
  default: (props: Record<string, unknown>) => { popupProps.push(props); return null; },
  CHAT_PANEL_GAP: 12,
}));
vi.mock("@/components/TimezoneAdopter", () => ({ default: () => null }));

// Mounts the whole desktop shell per case — see test-timeout-hygiene.test.ts.
vi.setConfig({ testTimeout: 20_000, hookTimeout: 20_000 });

const OWNER = { username: "clawbox", isOwner: true, multiUser: false };
let me: Record<string, unknown> = OWNER;
let fetchStub: ReturnType<typeof vi.fn<(input: unknown, init?: RequestInit) => Promise<unknown>>>;

function answer(body: unknown, statusCode = 200) {
  return {
    ok: statusCode >= 200 && statusCode < 300,
    status: statusCode,
    headers: new Headers(),
    json: async () => body,
    text: async () => JSON.stringify(body),
  };
}

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

beforeEach(() => {
  resetHarnessCache();
  _resetSessionUserForTest();
  tabsProps.length = 0;
  popupProps.length = 0;
  me = OWNER;
  localStorage.clear();
  fetchStub = vi.fn<(input: unknown, init?: RequestInit) => Promise<unknown>>(async (input) => {
    const url = String(input);
    if (url.includes("/setup-api/users/me")) return answer(me);
    if (url.includes("/setup-api/setup/status")) return answer({ setup_complete: true });
    if (url.includes("/setup-api/harness/active")) return answer({ active: "openclaw", edition: "openclaw", activeKnown: true });
    if (url.includes("/setup-api/kv?key=ui:pending-actions")) return answer({ value: "[]" });
    return answer({});
  });
  vi.stubGlobal("fetch", fetchStub);
  vi.stubGlobal("matchMedia", (query: string) => ({
    matches: false,
    media: query,
    onchange: null,
    addListener: () => {},
    removeListener: () => {},
    addEventListener: () => {},
    removeEventListener: () => {},
    dispatchEvent: () => false,
  }));
});

afterEach(async () => {
  // The preference writer's debounced flush, so it lands in this case.
  await wait(650);
  vi.unstubAllGlobals();
});

/** The props each Terminal window's tabs were last handed, oldest window first. */
function windows(): Array<Record<string, unknown>> {
  const last = new Map<number, Record<string, unknown>>();
  for (const { mount, props } of tabsProps) last.set(mount, props);
  return [...last.values()];
}

function openTerminal(detail: Record<string, string>) {
  act(() => { window.dispatchEvent(new CustomEvent("clawbox:open-terminal", { detail })); });
}

describe("the desktop opening a Terminal for a chat command card", () => {
  it("hands Open in Terminal's command to a new window as a paste, never as a command to run; Run's stays a command", async () => {
    render(<ChromeDesktop />);
    await waitFor(() => expect(document.querySelector("[data-desktop-icon-id]")).not.toBeNull());

    openTerminal({ paste: "sudo apt update\nsudo apt install -y htop" });
    await waitFor(() => expect(windows()).toHaveLength(1));
    expect(windows()[0].pasteCommand).toBe("sudo apt update\nsudo apt install -y htop");
    expect(windows()[0].initialCommand).toBeUndefined();

    // Run (and the Coding Agent): a window of its own, typed and run as before.
    openTerminal({ command: "uptime" });
    await waitFor(() => expect(windows()).toHaveLength(2));
    expect(windows()[1].initialCommand).toBe("uptime");
    expect(windows()[1].pasteCommand).toBeUndefined();
  });

  it("hands Run's command to a new window to run ONCE (`runCommand`), never as the window's typed-again `initialCommand`", async () => {
    render(<ChromeDesktop />);
    await waitFor(() => expect(document.querySelector("[data-desktop-icon-id]")).not.toBeNull());
    openTerminal({ run: "uptime" });
    await waitFor(() => expect(windows()).toHaveLength(1));
    expect(windows()[0].runCommand).toBe("uptime");
    expect(windows()[0].initialCommand).toBeUndefined();
    expect(windows()[0].pasteCommand).toBeUndefined();
  });

  it("runs nothing it was asked to Run that Run is not for: such a command is only put at the prompt", async () => {
    render(<ChromeDesktop />);
    await waitFor(() => expect(document.querySelector("[data-desktop-icon-id]")).not.toBeNull());
    openTerminal({ run: "$(printf '\\x73udo') reboot" });
    await waitFor(() => expect(windows()).toHaveLength(1));
    expect(windows()[0].runCommand).toBeUndefined();
    expect(windows()[0].pasteCommand).toBe("$(printf '\\x73udo') reboot");
  });

  it("keeps a card's paste and run out of the saved desktop: the live window has them, localStorage never does", async () => {
    render(<ChromeDesktop />);
    await waitFor(() => expect(document.querySelector("[data-desktop-icon-id]")).not.toBeNull());
    openTerminal({ paste: "echo pasted-once" });
    openTerminal({ run: "echo run-once" });
    await waitFor(() => expect(windows()).toHaveLength(2));
    expect(windows()[0].pasteCommand).toBe("echo pasted-once");
    expect(windows()[1].runCommand).toBe("echo run-once");
    await wait(700);
    const saved = Object.keys(localStorage).map((key) => localStorage.getItem(key) ?? "").join("\n");
    expect(saved).toContain('"appId":"terminal"');
    expect(saved).not.toContain("pasted-once");
    expect(saved).not.toContain("run-once");
    // The desktop-state request went, with the windows and without what they deliver.
    await waitFor(() => expect(fetchStub.mock.calls.some(([url, init]) => String(url).includes("/setup-api/desktop/state") && String(init?.body ?? "").includes('"appId":"terminal"'))).toBe(true), { timeout: 5000 });
    const posted = fetchStub.mock.calls.map(([, init]) => String(init?.body ?? "")).join("\n");
    expect(posted).not.toContain("pasted-once");
    expect(posted).not.toContain("run-once");
  });

  it("tells the chat whether this desktop has a Terminal: an owner's has, a member of staff's has not", async () => {
    const { unmount } = render(<ChromeDesktop />);
    await waitFor(() => expect(popupProps.length).toBeGreaterThan(0));
    await waitFor(() => expect(popupProps[popupProps.length - 1].terminal).toBe(true));
    unmount();
    _resetSessionUserForTest();
    popupProps.length = 0;
    me = { username: "staff", isOwner: false, multiUser: true, orgMode: true };
    render(<ChromeDesktop />);
    await waitFor(() => expect(popupProps.length).toBeGreaterThan(0));
    await waitFor(() => expect(popupProps[popupProps.length - 1].terminal).toBe(false));
  });
});

// An agent role's Chat in the store (TASK-3711) is taken by the desktop only
// while ChatPopup is mounted to open the role's tab; untaken, the store says
// where to chat instead.
describe("the desktop taking an agent role's Chat from the store", () => {
  /** Dispatch it as the store does: true when nothing took it. */
  function roleChat(): boolean {
    let untaken = true;
    act(() => {
      untaken = window.dispatchEvent(new CustomEvent(OPEN_AGENT_ROLE_CHAT_EVENT, { detail: { agentId: "clawbox-role-research" }, cancelable: true }));
    });
    return untaken;
  }

  it("leaves it untaken until the chat is mounted, then takes it", async () => {
    let answerMe = () => {};
    const gate = new Promise<void>((resolve) => { answerMe = resolve; });
    const plain = fetchStub.getMockImplementation();
    fetchStub.mockImplementation(async (input, init) => {
      if (String(input).includes("/setup-api/users/me")) await gate;
      return plain?.(input, init);
    });
    render(<ChromeDesktop />);
    await waitFor(() => expect(fetchStub.mock.calls.some(([url]) => String(url).includes("/setup-api/users/me"))).toBe(true));
    expect(popupProps).toHaveLength(0);
    expect(roleChat()).toBe(true);

    await act(async () => { answerMe(); });
    await waitFor(() => expect(popupProps.length).toBeGreaterThan(0));
    expect(roleChat()).toBe(false);
  });
});
