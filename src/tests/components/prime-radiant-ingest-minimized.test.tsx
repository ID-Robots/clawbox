import { createElement, type ReactNode } from "react";
import { act, renderHook, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useIngest } from "@/components/prime-radiant/use-ingest";
import { I18nProvider } from "@/lib/i18n";
import { MobileBackSuspended } from "@/lib/mobile-back";

// TASK-4061: Prime Radiant stays mounted while its window is minimized and lets
// go of the job's stream. Back on screen it goes on from where it was, also
// when the job ended in between.

class Stream {
  static open: Stream[] = [];
  closed = false;
  onerror: (() => void) | null = null;
  private heard = new Map<string, (e: unknown) => void>();
  constructor(readonly url: string) { Stream.open.push(this); }
  addEventListener(type: string, run: (e: unknown) => void) { this.heard.set(type, run); }
  close() { this.closed = true; }
  say(type: string, data: unknown) { this.heard.get(type)?.({ data: JSON.stringify(data) }); }
}

const job = (status: string) => ({ id: "job-1", status, folders: [], total: 3, done: 1 });
let answer: { running: string | null; jobs: unknown[] };

afterEach(() => {
  vi.unstubAllGlobals();
  Stream.open = [];
});

describe("a running ingest while the window is minimized (TASK-4061)", () => {
  async function start() {
    answer = { running: "job-1", jobs: [job("running")] };
    vi.stubGlobal("EventSource", Stream);
    vi.stubGlobal("fetch", vi.fn(async () => ({ ok: true, status: 200, headers: new Headers(), json: async () => answer, text: async () => JSON.stringify(answer) })));
    let minimized = false;
    const onChanged = vi.fn();
    const wrapper = ({ children }: { children: ReactNode }) =>
      createElement(I18nProvider, null, createElement(MobileBackSuspended, { value: minimized }, children));
    const hook = renderHook(() => useIngest(onChanged), { wrapper });
    await waitFor(() => expect(Stream.open).toHaveLength(1));
    act(() => Stream.open[0].say("file", { seq: 1, label: "minutes.txt", status: "done" }));
    expect(hook.result.current.lines).toHaveLength(1);
    const setMinimized = (on: boolean) => { minimized = on; hook.rerender(); };
    return { hook, onChanged, setMinimized };
  }

  it("closes the stream, and lists each file once when it is back", async () => {
    const { hook, setMinimized } = await start();
    setMinimized(true);
    expect(Stream.open[0].closed).toBe(true);
    setMinimized(false);
    await waitFor(() => expect(Stream.open).toHaveLength(2));
    // The server tells again what it told before, then what came meanwhile.
    act(() => {
      Stream.open[1].say("file", { seq: 1, label: "minutes.txt", status: "done" });
      Stream.open[1].say("file", { seq: 2, label: "plan.txt", status: "done" });
    });
    expect(hook.result.current.lines.map((l) => l.label)).toEqual(["plan.txt", "minutes.txt"]);
  });

  it("goes on following the job when the first read after it is back fails", async () => {
    const { hook, onChanged, setMinimized } = await start();
    setMinimized(true);
    const works = fetch;
    vi.stubGlobal("fetch", vi.fn(async () => { throw new TypeError("offline"); }));
    setMinimized(false);
    await waitFor(() => expect(hook.result.current.error).not.toBeNull());
    expect(hook.result.current.running).not.toBeNull();
    answer = { running: null, jobs: [job("done")], job: job("done") } as typeof answer;
    vi.stubGlobal("fetch", works);
    await waitFor(() => expect(hook.result.current.running).toBeNull(), { timeout: 4000 });
    expect(onChanged).toHaveBeenCalled();
  });

  it("is not told by an answer from before it was minimized that an ended job runs", async () => {
    const { hook, setMinimized } = await start();
    let arrive = () => {};
    const late = new Promise<void>((go) => { arrive = go; });
    const old = { job: job("running") };
    const asked = vi.fn();
    const works = fetch;
    vi.stubGlobal("fetch", vi.fn(async (url: string) => {
      if (!url.endsWith("/job-1")) throw new TypeError("offline");
      asked();
      await late;
      return { ok: true, status: 200, headers: new Headers(), json: async () => old } as Response;
    }));
    setMinimized(true);
    setMinimized(false);
    await waitFor(() => expect(asked).toHaveBeenCalled(), { timeout: 4000 });
    setMinimized(true);
    answer = { running: null, jobs: [job("done")] };
    vi.stubGlobal("fetch", works);
    setMinimized(false);
    await waitFor(() => expect(hook.result.current.running).toBeNull());
    await act(async () => { arrive(); await new Promise((go) => setTimeout(go, 20)); });
    expect(hook.result.current.running).toBeNull();
  });

  it("shows a job that ended meanwhile as ended", async () => {
    const { hook, onChanged, setMinimized } = await start();
    setMinimized(true);
    answer = { running: null, jobs: [job("done")] };
    setMinimized(false);
    await waitFor(() => expect(hook.result.current.running).toBeNull());
    expect(onChanged).toHaveBeenCalled();
  });

  it("opens no stream for an answer that comes while it is minimized, and follows the job once it is back", async () => {
    const { hook, setMinimized } = await start();
    let arrive = () => {};
    const late = new Promise<void>((go) => { arrive = go; });
    const said = { job: { ...job("running"), id: "job-2" } };
    vi.mocked(fetch).mockImplementationOnce(async () => { await late; return { ok: true, status: 200, headers: new Headers(), json: async () => said } as Response; });
    act(() => { void hook.result.current.retry("job-1"); });
    setMinimized(true);
    await act(async () => { arrive(); await late; });
    await waitFor(() => expect(hook.result.current.running?.id).toBe("job-2"));
    expect(Stream.open).toHaveLength(1);

    answer = { running: "job-2", jobs: [said.job] };
    setMinimized(false);
    await waitFor(() => expect(Stream.open).toHaveLength(2));
    expect(Stream.open[1].url).toContain("job-2");
  });
});
