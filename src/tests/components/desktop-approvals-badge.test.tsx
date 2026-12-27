import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, render, screen, waitFor } from "@/tests/helpers/test-utils";
import ChromeDesktop from "@/app/page";
import { ApprovalsBadge, APPROVALS_POLL_MS, useApprovalsCount } from "@/components/ApprovalsApp";
import { resetHarnessCache } from "@/lib/client-harness";
import { _resetSessionUserForTest } from "@/lib/use-session-user";
import { notifyCodingDecisionChanged } from "@/lib/ui-events";

// The count on the desktop's Approvals icon (TASK-3701): the open entries of
// the decision inbox and the other agents' approvals, from GET
// /setup-api/coding-agent/decisions?status=open&approvals=1, read on the
// Approvals app's own beat — every 30 s while the page is shown, never while
// it is hidden, and whenever the inbox moves. Hidden at 0, the number in its
// label; on the owner's desktop only (the app is the owner's).

vi.mock("@/components/Mascot", () => ({ default: () => null }));
vi.mock("@/components/ChatPopup", () => ({
  default: () => null,
  CHAT_PANEL_GAP: 12,
}));
vi.mock("@/components/TimezoneAdopter", () => ({ default: () => null }));
vi.mock("@/components/CodingAgentApp", () => ({ default: () => <div data-testid="coding-agent-app-mock" /> }));

// Mounts the whole desktop shell per case — see test-timeout-hygiene.test.ts.
vi.setConfig({ testTimeout: 20_000, hookTimeout: 20_000 });

const OWNER = { username: "clawbox", isOwner: true, multiUser: false };
const NOW = Date.now();

const OPEN_ENTRY = {
  id: "dec-merge001",
  key: "review:run-k3x9q2ab",
  kind: "merge",
  reason: "reviewClean",
  params: { prNumber: 12 },
  runId: "run-k3x9q2ab",
  teamId: null,
  taskId: null,
  projectId: null,
  ask: "Pull request #12 of run run-k3x9q2ab is green. Merge it now?",
  unblocks: "Merging lands the run's work on its base branch.",
  askedBy: "box",
  choices: [{ id: "mergeNow", label: "Merge now", recommended: true }, { id: "leave", label: "Leave it open" }],
  freeText: false,
  status: "open",
  createdAt: NOW - 60_000,
  closedAt: null,
  closedReason: null,
  answer: null,
  outcome: null,
  effect: "reviewLoop",
};
const EXEC = { source: "openclaw-exec", id: "appr-0f1e2d3c", agent: "main", action: "npm run build", detail: null, createdAt: NOW - 30_000, expiresAt: null };
const MAIL = { source: "email-send", id: "mail-7a6b5c4d", agent: "main", action: "To a friend: Friday", detail: null, createdAt: NOW - 20_000, expiresAt: null };

/** What GET …/decisions?…approvals=1 answers. */
let view: { decisions: unknown[]; approvals?: unknown[]; approvalsFailed?: unknown[] } = { decisions: [] };
let me: Record<string, unknown> = OWNER;

function reply(body: unknown, statusCode = 200) {
  return {
    ok: statusCode >= 200 && statusCode < 300,
    status: statusCode,
    headers: new Headers(),
    json: async () => body,
    text: async () => JSON.stringify(body),
  };
}

const isCountRead = (input: unknown) => String(input).includes("/setup-api/coding-agent/decisions?status=open&approvals=1");

function installFetch() {
  vi.stubGlobal("fetch", vi.fn(async (input: unknown) => {
    const url = String(input);
    if (isCountRead(url)) return reply(view);
    if (url.includes("/setup-api/kv?key=ui:pending-actions")) return reply({ value: "[]" });
    if (url.includes("/setup-api/users/me")) return reply(me);
    if (url.includes("/setup-api/setup/status")) return reply({ setup_complete: true });
    if (url.includes("/setup-api/harness/active")) return reply({ active: "openclaw", edition: "openclaw", activeKnown: true });
    return reply({});
  }));
  fetchStub = vi.mocked(fetch);
}

// The desktop wraps `fetch` while it is mounted (src/lib/session-expiry.ts),
// so the stub is read through its own reference.
let fetchStub = vi.mocked(fetch);

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
let visibility: DocumentVisibilityState = "visible";

beforeEach(() => {
  resetHarnessCache();
  _resetSessionUserForTest();
  view = { decisions: [] };
  me = OWNER;
  visibility = "visible";
  Object.defineProperty(document, "visibilityState", { configurable: true, get: () => visibility });
  localStorage.clear();
  installFetch();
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
  vi.useRealTimers();
  // The preference writer's debounced flush, so it lands in this case.
  await wait(650);
  vi.unstubAllGlobals();
  delete (document as { visibilityState?: unknown }).visibilityState;
});

const approvalsIcon = () => document.querySelector('[data-desktop-icon-id="desktop-approvals"]');

describe("the Approvals icon's badge on the desktop", () => {
  it("counts the open decisions and the approvals, with the number in its label", async () => {
    view = { decisions: [OPEN_ENTRY], approvals: [EXEC, MAIL], approvalsFailed: [] };
    render(<ChromeDesktop />);
    await waitFor(() => expect(approvalsIcon()).not.toBeNull());
    const badge = await waitFor(() => {
      const el = approvalsIcon()!.querySelector('[data-testid="desktop-approvals-badge"]');
      expect(el).not.toBeNull();
      return el as HTMLElement;
    });
    expect(badge).toHaveTextContent("3");
    // The words arrive with the language's lazily loaded chunk (translation-chunks.ts), which a busy run can draw after the count.
    await waitFor(() => expect(badge.getAttribute("aria-label")).toBe("3 waiting on you"));
    // On the icon that opens the app, named as the app.
    expect(approvalsIcon()).toHaveTextContent("Approvals");
  });

  it("is hidden while nothing waits", async () => {
    view = { decisions: [], approvals: [], approvalsFailed: [] };
    render(<ChromeDesktop />);
    await waitFor(() => expect(approvalsIcon()).not.toBeNull());
    await waitFor(() => expect(fetchStub.mock.calls.some(([input]) => isCountRead(input))).toBe(true));
    await wait(50);
    expect(screen.queryByTestId("desktop-approvals-badge")).toBeNull();
  });

  it("is not on a desktop of a signed-in user who is not the owner: neither the icon nor its read", async () => {
    me = { username: "alice", isOwner: false, multiUser: true };
    view = { decisions: [OPEN_ENTRY], approvals: [EXEC], approvalsFailed: [] };
    render(<ChromeDesktop />);
    await waitFor(() => expect(document.querySelector('[data-desktop-icon-id="desktop-files"] button')).not.toBeNull());
    await waitFor(() => expect(approvalsIcon()).toBeNull());
    fetchStub.mockClear();
    await wait(100);
    expect(screen.queryByTestId("desktop-approvals-badge")).toBeNull();
    expect(fetchStub.mock.calls.some(([input]) => isCountRead(input))).toBe(false);
  });
});

/** The hook alone, on a stub of its own, for the beat. */
function Counter({ enabled = true }: { enabled?: boolean }) {
  const count = useApprovalsCount(enabled);
  return (
    <div data-testid="counter" data-count={count} style={{ position: "relative" }}>
      <ApprovalsBadge count={count} />
    </div>
  );
}

const countReads = () => fetchStub.mock.calls.filter(([input]) => isCountRead(input)).length;

describe("the badge's beat", () => {
  it("reads on mount, every 30 s while the page is shown, not while it is hidden, again the moment it is shown, and when the inbox moves", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    view = { decisions: [OPEN_ENTRY], approvals: [], approvalsFailed: [] };
    render(<Counter />);
    await waitFor(() => expect(screen.getByTestId("counter").getAttribute("data-count")).toBe("1"));
    expect(countReads()).toBe(1);

    view = { decisions: [OPEN_ENTRY], approvals: [EXEC, MAIL], approvalsFailed: [] };
    await act(async () => { vi.advanceTimersByTime(APPROVALS_POLL_MS); });
    await waitFor(() => expect(screen.getByTestId("counter").getAttribute("data-count")).toBe("3"));
    expect(countReads()).toBe(2);
    expect(screen.getByTestId("desktop-approvals-badge")).toHaveTextContent("3");

    // Hidden: no read, however long.
    visibility = "hidden";
    await act(async () => { document.dispatchEvent(new Event("visibilitychange")); });
    await act(async () => { vi.advanceTimersByTime(APPROVALS_POLL_MS * 4); });
    expect(countReads()).toBe(2);

    // Shown again: read at once, then on the beat.
    view = { decisions: [], approvals: [MAIL], approvalsFailed: [] };
    visibility = "visible";
    await act(async () => { document.dispatchEvent(new Event("visibilitychange")); });
    await waitFor(() => expect(screen.getByTestId("counter").getAttribute("data-count")).toBe("1"));
    expect(countReads()).toBe(3);

    // An entry moved (or an answer was given): read now.
    view = { decisions: [], approvals: [], approvalsFailed: [] };
    await act(async () => { notifyCodingDecisionChanged(); });
    await waitFor(() => expect(screen.getByTestId("counter").getAttribute("data-count")).toBe("0"));
    expect(countReads()).toBe(4);
    expect(screen.queryByTestId("desktop-approvals-badge")).toBeNull();
  });

  it("never lets an older read that lands late put back a count a newer read replaced", async () => {
    view = { decisions: [OPEN_ENTRY], approvals: [EXEC], approvalsFailed: [] };
    render(<Counter />);
    await waitFor(() => expect(screen.getByTestId("counter").getAttribute("data-count")).toBe("2"));
    // A read is on its way with the old count when an answer triggers another …
    let releaseOld: () => void = () => {};
    const stale = { decisions: [OPEN_ENTRY], approvals: [EXEC], approvalsFailed: [] };
    fetchStub.mockImplementationOnce(() => new Promise<Response>((resolve) => { releaseOld = () => resolve(reply(stale) as unknown as Response); }));
    await act(async () => { notifyCodingDecisionChanged(); });
    view = { decisions: [], approvals: [], approvalsFailed: [] };
    await act(async () => { notifyCodingDecisionChanged(); });
    await waitFor(() => expect(screen.getByTestId("counter").getAttribute("data-count")).toBe("0"));
    // … and the older one lands last.
    await act(async () => { releaseOld(); });
    await wait(20);
    expect(screen.getByTestId("counter").getAttribute("data-count")).toBe("0");
  });

  it("keeps the last count of a source that could not be read, while the others count on", async () => {
    const counted = async (next: typeof view, count: string) => {
      view = next;
      await act(async () => { notifyCodingDecisionChanged(); });
      await waitFor(() => expect(screen.getByTestId("counter").getAttribute("data-count")).toBe(count));
    };
    view = { decisions: [OPEN_ENTRY], approvals: [EXEC, MAIL], approvalsFailed: [] };
    render(<Counter />);
    await waitFor(() => expect(screen.getByTestId("counter").getAttribute("data-count")).toBe("3"));
    // The exec was answered, and the e-mail queue could not be read: its one still counts.
    await counted({ decisions: [OPEN_ENTRY], approvals: [], approvalsFailed: ["email-send"] }, "2");
    // Nothing else left: still not hidden.
    await counted({ decisions: [], approvals: [], approvalsFailed: ["email-send"] }, "1");
    expect(screen.getByTestId("desktop-approvals-badge")).toHaveTextContent("1");
    // Read again: what it says counts.
    await counted({ decisions: [], approvals: [], approvalsFailed: [] }, "0");
  });

  it("keeps the last count when a read fails, and reads nothing while it is off", async () => {
    view = { decisions: [OPEN_ENTRY], approvals: [EXEC], approvalsFailed: [] };
    const { unmount } = render(<Counter />);
    await waitFor(() => expect(screen.getByTestId("counter").getAttribute("data-count")).toBe("2"));
    fetchStub.mockImplementationOnce(async () => reply({ error: "down" }, 500) as unknown as Response);
    await act(async () => { notifyCodingDecisionChanged(); });
    await wait(20);
    expect(screen.getByTestId("counter").getAttribute("data-count")).toBe("2");
    unmount();

    fetchStub.mockClear();
    render(<Counter enabled={false} />);
    await wait(20);
    expect(countReads()).toBe(0);
    expect(screen.queryByTestId("desktop-approvals-badge")).toBeNull();
  });
});
