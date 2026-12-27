import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@/tests/helpers/test-utils";
import LiveActivityApp from "@/components/LiveActivityApp";
import type { ActivityRow, LiveActivity } from "@/lib/live-activity";

// The Live activity window (TASK-3702) on a phone's 390 px: the rows, a Stop
// only where the row has a stop path (sent to that kind's existing route),
// the empty state, the "source unavailable" note, and no read while the page
// is hidden. No provider above it, so `t` answers the keys themselves.

const NOW = Date.now();

const chat: ActivityRow = {
  id: "gateway:agent:main:main",
  kind: "chat",
  runtime: "openclaw",
  agent: "main",
  title: "Weather",
  state: "running",
  step: "Searching the web",
  startedAt: NOW - 3 * 60_000,
  stop: { kind: "gateway", sessionKey: "agent:main:main" },
};
const automation: ActivityRow = {
  id: "automation:nightly",
  kind: "automation",
  runtime: "openclaw",
  agent: null,
  title: "Nightly report",
  state: "running",
  step: null,
  startedAt: null,
  stop: null,
};
const job: ActivityRow = {
  id: "task:t1",
  kind: "job",
  runtime: "openclaw",
  agent: "clawbox",
  title: "Installing the local model",
  state: "queued",
  step: null,
  startedAt: NOW - 10_000,
  stop: { kind: "task", taskId: "t1" },
};

let answer: LiveActivity;
let fetchMock: ReturnType<typeof vi.fn>;
let visibility: DocumentVisibilityState = "visible";

function reads(): number {
  return fetchMock.mock.calls.filter(([url, init]) => url === "/setup-api/activity" && !init?.method).length;
}

beforeEach(() => {
  visibility = "visible";
  Object.defineProperty(document, "visibilityState", { configurable: true, get: () => visibility });
  Object.defineProperty(window, "innerWidth", { configurable: true, writable: true, value: 390 });
  window.dispatchEvent(new Event("resize"));
  answer = { runtime: "openclaw", rows: [chat, automation, job], sources: { gateway: "ok", automations: "unavailable" } };
  fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
    if (url === "/setup-api/activity" && !init?.method) return new Response(JSON.stringify(answer), { status: 200 });
    return new Response(JSON.stringify({ ok: true }), { status: 200 });
  });
  vi.stubGlobal("fetch", fetchMock);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("LiveActivityApp at 390 px", () => {
  it("lists every row, with Stop only where the row has a stop path, and says which source is not answering", async () => {
    const { container } = render(<LiveActivityApp />);
    const rows = await screen.findAllByTestId("live-activity-row");
    expect(rows.map((row) => row.getAttribute("data-kind"))).toEqual(["chat", "automation", "job"]);
    expect(screen.getByText("Weather")).toBeInTheDocument();
    expect(screen.getByText("Searching the web")).toBeInTheDocument();
    // "main" is the box's own word for its assistant: it tells a person nothing.
    expect(screen.queryByText("main")).toBeNull();
    expect(screen.getByText("desktop.liveActivity.state.queued")).toBeInTheDocument();
    expect(screen.getAllByText("desktop.liveActivity.startedMinutes")).toHaveLength(1);
    expect(screen.getAllByRole("button", { name: "desktop.liveActivity.stopLabel" })).toHaveLength(2);
    expect(rows[1].querySelector("button")).toBeNull();
    expect(screen.getByTestId("live-activity-unavailable")).toHaveTextContent("desktop.liveActivity.unavailable");
    // Nothing is pinned to a width a phone could not hold.
    expect(container.innerHTML).not.toMatch(/\bw-\[\d+px\]|min-w-\[\d+px\]|width:\s*\d+px/);
  });

  it("sends Stop to the row's own route, holds the button while it is pending, then reads again", async () => {
    let release: (value: Response) => void = () => {};
    fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
      if (url === "/setup-api/activity" && !init?.method) return new Response(JSON.stringify(answer), { status: 200 });
      return new Promise<Response>((resolve) => {
        release = resolve;
      });
    });
    render(<LiveActivityApp />);
    await screen.findAllByTestId("live-activity-row");
    const before = reads();
    const [stopChat] = screen.getAllByRole("button", { name: "desktop.liveActivity.stopLabel" });
    fireEvent.click(stopChat);
    await waitFor(() => expect(stopChat).toBeDisabled());
    expect(stopChat).toHaveTextContent("desktop.liveActivity.stopping");
    const stopCall = fetchMock.mock.calls.find(([, init]) => init?.method === "POST");
    expect(stopCall?.[0]).toBe("/setup-api/activity");
    expect(JSON.parse(String(stopCall?.[1]?.body))).toEqual({ sessionKey: "agent:main:main" });
    answer = { runtime: "openclaw", rows: [job], sources: {} };
    release(new Response(JSON.stringify({ ok: true }), { status: 200 }));
    await waitFor(() => expect(screen.getAllByTestId("live-activity-row")).toHaveLength(1));
    expect(reads()).toBeGreaterThan(before);
  });

  it("names who does it as a person would: a model's name, not its id", async () => {
    answer = { runtime: "openclaw", rows: [job, { ...job, id: "run:r1", kind: "coding", agent: "claude-sonnet-5-6", stop: { kind: "run", runId: "r1" } }], sources: { coding: "ok", tasks: "ok" } };
    render(<LiveActivityApp />);
    expect(await screen.findByText("ClawBox")).toBeInTheDocument();
    expect(screen.queryByText(/claude-sonnet/)).toBeNull();
    expect(screen.getByText(/Sonnet 5\.6/)).toBeInTheDocument();
  });

  it("shows the empty state when nothing runs", async () => {
    answer = { runtime: "hermes", rows: [], sources: { hermes: "ok" } };
    render(<LiveActivityApp />);
    expect(await screen.findByTestId("live-activity-empty")).toHaveTextContent("desktop.liveActivity.empty");
    expect(screen.queryByTestId("live-activity-unavailable")).toBeNull();
  });

  it("says the read failed, not that nothing runs, when the route answers read_failed", async () => {
    answer = { runtime: null, rows: [], sources: {}, error: "read_failed" } as unknown as LiveActivity;
    render(<LiveActivityApp />);
    expect(await screen.findByText("desktop.liveActivity.readFailed")).toBeInTheDocument();
    expect(screen.queryByTestId("live-activity-empty")).toBeNull();
  });

  it("does not read while the page is hidden, and reads the moment it is shown", async () => {
    visibility = "hidden";
    render(<LiveActivityApp />);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(reads()).toBe(0);
    visibility = "visible";
    document.dispatchEvent(new Event("visibilitychange"));
    await screen.findAllByTestId("live-activity-row");
    expect(reads()).toBe(1);
  });
});
