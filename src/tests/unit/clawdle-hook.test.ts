// @vitest-environment jsdom
/**
 * useClawdleCanvas (src/lib/clawdle/use-clawdle-canvas.ts) over a fake
 * EventSource and a stubbed fetch: the doc frame first, everyone else's ops
 * applied strictly in rev order (a gap refetches), this client's own ops
 * shown at once and never applied twice when their frames come back, a
 * refusal taken back, undo left to the server, and a reconnect starting over.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, renderHook, waitFor } from "@testing-library/react";
import { CLAWDLE_READ_MS, CLAWDLE_RECONNECT_MS, CLAWDLE_WRITE_MS, useClawdleCanvas } from "@/lib/clawdle/use-clawdle-canvas";
import { blankDoc, type AppliedOp, type ClawdleDoc, type ClawdleObject } from "@/lib/clawdle/model";

class FakeEventSource {
  static instances: FakeEventSource[] = [];
  readyState = 0;
  onerror: ((e: Event) => void) | null = null;
  private listeners = new Map<string, Array<(e: MessageEvent) => void>>();
  constructor(readonly url: string) {
    FakeEventSource.instances.push(this);
  }
  addEventListener(type: string, fn: (e: MessageEvent) => void) {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), fn]);
  }
  close() {
    this.readyState = 2;
  }
  emit(type: string, data: unknown) {
    this.readyState = 1;
    for (const fn of this.listeners.get(type) ?? []) fn(new MessageEvent(type, { data: JSON.stringify(data) }));
  }
  fail(closed: boolean) {
    this.readyState = closed ? 2 : 0;
    this.onerror?.(new Event("error"));
  }
}

const last = () => FakeEventSource.instances[FakeEventSource.instances.length - 1];

function deferred<T>() {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => { resolve = r; });
  return { promise, resolve };
}

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

const box = (id: string, x = 0): ClawdleObject => ({ id, type: "rect", color: "#111827", strokeWidth: 4, rect: { x, y: 0, width: 10, height: 10 } });
const add = (rev: number, object: ClawdleObject, clientId: string | null = null, actor = "agent") =>
  ({ rev, op: { op: "add", object } as AppliedOp, actor, clientId, canUndo: true, canRedo: false });

let fetchMock: ReturnType<typeof vi.fn>;
const doc0: ClawdleDoc = blankDoc("c1");

beforeEach(() => {
  FakeEventSource.instances = [];
  vi.stubGlobal("EventSource", FakeEventSource);
  fetchMock = vi.fn();
  vi.stubGlobal("fetch", fetchMock);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

async function connected(id = "current", doc = doc0) {
  const hook = renderHook(() => useClawdleCanvas(id));
  expect(hook.result.current.status).toBe("loading");
  expect(last().url).toBe(`/setup-api/clawdle/${id}/events`);
  act(() => last().emit("doc", { doc, canUndo: false, canRedo: false }));
  expect(hook.result.current.status).toBe("live");
  return hook;
}

describe("useClawdleCanvas", () => {
  it("shows the doc the stream starts with", async () => {
    const { result } = await connected();
    expect(result.current.doc).toEqual(doc0);
    expect(result.current.canUndo).toBe(false);
  });

  it("applies everyone else's ops in rev order and refetches when a rev is missing", async () => {
    const { result } = await connected();
    act(() => last().emit("op", add(1, box("a"))));
    expect(result.current.doc?.objects.map((o) => o.id)).toEqual(["a"]);
    expect(result.current.canUndo).toBe(true);
    // An op already in the copy changes nothing.
    act(() => last().emit("op", add(1, box("a"))));
    expect(result.current.doc?.rev).toBe(1);

    const refetch = deferred<Response>();
    fetchMock.mockImplementationOnce(() => refetch.promise);
    act(() => last().emit("op", add(3, box("c"))));
    expect(fetchMock).toHaveBeenCalledWith("/setup-api/clawdle/c1", expect.objectContaining({ cache: "no-store" }));
    act(() => last().emit("op", add(4, box("d"))));
    // Nothing is applied over a gap.
    expect(result.current.doc?.rev).toBe(1);
    await act(async () => {
      refetch.resolve(json({ doc: { ...doc0, rev: 3, objects: [box("a"), box("b"), box("c")] }, canUndo: true, canRedo: false }));
    });
    await waitFor(() => expect(result.current.doc?.rev).toBe(4));
    expect(result.current.doc?.objects.map((o) => o.id)).toEqual(["a", "b", "c", "d"]);
  });

  it("shows its own ops at once and never applies them twice", async () => {
    const { result } = await connected();
    const post = deferred<Response>();
    fetchMock.mockImplementationOnce(() => post.promise);
    let answer!: Promise<unknown>;
    act(() => {
      answer = result.current.apply([{ op: "add", object: { type: "rect", rect: { x: 5, y: 5, width: 20, height: 20 } } }]);
    });
    expect(result.current.doc?.objects).toHaveLength(1);
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    // Posted to the canvas's own id, not `current`.
    expect(url).toBe("/setup-api/clawdle/c1/ops");
    const body = JSON.parse(String(init.body));
    const sent = body.ops[0].object;
    expect(sent.id).toMatch(/^[A-Za-z0-9_-]+$/);
    expect(result.current.doc?.objects[0].id).toBe(sent.id);
    expect(body.clientId).toMatch(/^[A-Za-z0-9_-]+$/);

    // Its own frame comes back before the POST answers: still one object.
    const stored = { ...sent, color: "#111827", strokeWidth: 4 };
    act(() => last().emit("op", add(1, stored, body.clientId, "owner")));
    expect(result.current.doc?.objects).toHaveLength(1);
    await act(async () => {
      post.resolve(json({ rev: 1, applied: [{ op: "add", object: stored }], canUndo: true, canRedo: false }));
      await answer;
    });
    expect(await answer).toMatchObject({ ok: true, rev: 1 });
    expect(result.current.doc?.objects).toHaveLength(1);
    act(() => last().emit("op", add(2, box("agent"))));
    expect(result.current.doc?.objects.map((o) => o.id)).toEqual([sent.id, "agent"]);
  });

  it("sends its calls one at a time, in order", async () => {
    const { result } = await connected();
    const first = deferred<Response>();
    fetchMock.mockImplementationOnce(() => first.promise).mockImplementationOnce(async () => json({ rev: 2, applied: [] }));
    act(() => {
      void result.current.apply([{ op: "add", object: { id: "x", type: "rect", rect: { x: 0, y: 0, width: 5, height: 5 } } }]);
      void result.current.apply([{ op: "remove", id: "x" }]);
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    // Both laid over the confirmed doc: added, then removed.
    expect(result.current.doc?.objects).toEqual([]);
    await act(async () => { first.resolve(json({ rev: 1, applied: [] })); });
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
    expect(JSON.parse(String((fetchMock.mock.calls[1] as [string, RequestInit])[1].body)).ops).toEqual([{ op: "remove", id: "x" }]);
  });

  it("takes back a refused call and says why", async () => {
    const { result } = await connected("c1");
    fetchMock.mockImplementationOnce(async () => json({ error: "No object with id zz is on the canvas.", code: "no_such_object" }, 409));
    let answer: unknown;
    await act(async () => {
      answer = await result.current.apply([{ op: "add", object: { id: "y", type: "rect", rect: { x: 0, y: 0, width: 5, height: 5 } } }]);
    });
    expect(answer).toEqual({ ok: false, error: "No object with id zz is on the canvas.", code: "no_such_object" });
    expect(result.current.doc?.objects).toEqual([]);
    expect(result.current.error).toEqual({ error: "No object with id zz is on the canvas.", code: "no_such_object" });
  });

  it("leaves undo to the server and shows what its frame restored", async () => {
    const { result } = await connected("current", { ...doc0, rev: 1, objects: [box("a")] });
    fetchMock.mockImplementationOnce(async () => json({ rev: 2, applied: [], canUndo: false, canRedo: true }));
    await act(async () => { await result.current.undo(); });
    expect(JSON.parse(String((fetchMock.mock.calls[0] as [string, RequestInit])[1].body)).ops).toEqual([{ op: "undo" }]);
    expect(result.current.doc?.objects).toHaveLength(1);
    act(() => last().emit("op", {
      rev: 2, op: { op: "undo", content: { width: 1600, height: 1000, objects: [] } }, actor: "owner", clientId: null, canUndo: false, canRedo: true,
    }));
    expect(result.current.doc?.objects).toEqual([]);
    expect(result.current).toMatchObject({ canUndo: false, canRedo: true });
  });

  it("starts over from the doc a reconnect brings", async () => {
    const { result } = await connected();
    act(() => last().emit("op", add(1, box("a"))));
    act(() => last().fail(false));
    expect(result.current.status).toBe("reconnecting");
    expect(result.current.doc?.rev).toBe(1);
    act(() => last().emit("doc", { doc: { ...doc0, rev: 7, objects: [box("z")] }, canUndo: true, canRedo: false }));
    expect(result.current.status).toBe("live");
    expect(result.current.doc).toMatchObject({ rev: 7, objects: [{ id: "z" }] });
  });

  it("opens a stream the server closed again later, and reports a deleted canvas", async () => {
    vi.useFakeTimers();
    const { result } = await connected("c1");
    fetchMock.mockImplementationOnce(async () => json({ doc: doc0 }));
    act(() => last().fail(true));
    expect(FakeEventSource.instances).toHaveLength(1);
    await act(async () => { await vi.advanceTimersByTimeAsync(2_000); });
    expect(FakeEventSource.instances).toHaveLength(2);
    act(() => last().emit("doc", { doc: doc0 }));
    expect(result.current.status).toBe("live");
    act(() => last().emit("deleted", { id: "c1" }));
    expect(result.current.status).toBe("missing");
    expect(last().readyState).toBe(2);
  });

  it("closes its stream when it unmounts", async () => {
    const { unmount } = await connected();
    unmount();
    expect(last().readyState).toBe(2);
  });

  it("keeps the newer doc when a reconnect overtakes a refetch", async () => {
    const { result } = await connected();
    const refetch = deferred<Response>();
    fetchMock.mockImplementationOnce(() => refetch.promise);
    act(() => last().emit("op", add(2, box("b"))));
    expect(fetchMock).toHaveBeenCalledTimes(1);
    act(() => last().emit("doc", { doc: { ...doc0, rev: 8, objects: [box("new")] }, canUndo: true, canRedo: false }));
    await act(async () => {
      refetch.resolve(json({ doc: { ...doc0, rev: 7, objects: [box("old")] }, canUndo: true, canRedo: false }));
      await new Promise((r) => setTimeout(r, 20));
    });
    expect(result.current.doc).toMatchObject({ rev: 8, objects: [{ id: "new" }] });
    expect(result.current.status).toBe("live");
  });

  it("gives up on a write whose answer stalls, reads the canvas, and sends what waited behind it", async () => {
    vi.useFakeTimers();
    const { result } = await connected("c1");
    // An answer whose body never comes, until the request is aborted (as a browser's fetch does).
    fetchMock.mockImplementationOnce(async (_url: string, init: RequestInit) => new Response(new ReadableStream({
      start(c) { init.signal?.addEventListener("abort", () => c.error(new DOMException("aborted", "AbortError"))); },
    })));
    fetchMock.mockImplementationOnce(async () => json({ doc: { ...doc0, rev: 1, objects: [box("x")] }, canUndo: true, canRedo: false }));
    fetchMock.mockImplementationOnce(async () => json({ rev: 2, applied: [] }));
    let first!: Promise<unknown>;
    act(() => {
      first = result.current.apply([{ op: "add", object: { id: "x", type: "rect", rect: { x: 0, y: 0, width: 5, height: 5 } } }]);
      void result.current.apply([{ op: "remove", id: "x" }]);
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await act(async () => { await vi.advanceTimersByTimeAsync(CLAWDLE_WRITE_MS); });
    expect(await first).toMatchObject({ ok: false, code: "offline" });
    // The truth read again, not the timed-out call sent again; then the next call goes out.
    expect(fetchMock.mock.calls[1]).toEqual(["/setup-api/clawdle/c1", expect.objectContaining({ cache: "no-store" })]);
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(JSON.parse(String((fetchMock.mock.calls[2] as [string, RequestInit])[1].body)).ops).toEqual([{ op: "remove", id: "x" }]);
  });

  it("gives up on a refetch that stalls, says it is reconnecting, and starts the stream over", async () => {
    vi.useFakeTimers();
    const { result } = await connected("c1");
    // A read whose answer never comes, until the request is aborted (as a browser's fetch does).
    fetchMock.mockImplementationOnce((_url: string, init: RequestInit) => new Promise<Response>((_, reject) => {
      init.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")));
    }));
    act(() => last().emit("op", add(2, box("b"))));
    act(() => last().emit("op", add(3, box("c"))));
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(result.current.doc?.rev).toBe(0);
    const first = last();
    await act(async () => { await vi.advanceTimersByTimeAsync(CLAWDLE_READ_MS); });
    // Not left showing a stale canvas as live.
    expect(result.current.status).toBe("reconnecting");
    expect(first.readyState).toBe(2);
    // The stream opens again, and its first frame is the canvas as it is.
    fetchMock.mockImplementationOnce(async () => json({ doc: { ...doc0, rev: 3 } }));
    await act(async () => { await vi.advanceTimersByTimeAsync(CLAWDLE_RECONNECT_MS); });
    expect(last()).not.toBe(first);
    act(() => last().emit("doc", { doc: { ...doc0, rev: 3, objects: [box("a"), box("b"), box("c")] }, canUndo: true, canRedo: false }));
    expect(result.current.status).toBe("live");
    expect(result.current.doc?.objects.map((o) => o.id)).toEqual(["a", "b", "c"]);
  });

  it("tries again when the check before a reconnect stalls, and then reconnects", async () => {
    vi.useFakeTimers();
    const { result } = await connected("c1");
    // The check that comes before reopening the stream never answers, until it is aborted.
    fetchMock.mockImplementationOnce((_url: string, init: RequestInit) => new Promise<Response>((_, reject) => {
      init.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")));
    }));
    const first = last();
    act(() => first.fail(true));
    expect(result.current.status).toBe("reconnecting");
    await act(async () => { await vi.advanceTimersByTimeAsync(CLAWDLE_RECONNECT_MS); });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(FakeEventSource.instances).toHaveLength(1);
    // Past the deadline it is tried again a beat later; that one answers, and the stream reopens.
    fetchMock.mockImplementationOnce(async () => json({ doc: doc0 }));
    await act(async () => { await vi.advanceTimersByTimeAsync(CLAWDLE_READ_MS + CLAWDLE_RECONNECT_MS); });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(last()).not.toBe(first);
    act(() => last().emit("doc", { doc: { ...doc0, rev: 4 } }));
    expect(result.current.status).toBe("live");
    expect(result.current.doc?.rev).toBe(4);
  });

  it("with no stream to bring a write's result, reads the canvas after it", async () => {
    vi.stubGlobal("EventSource", undefined);
    fetchMock
      .mockImplementationOnce(async () => json({ doc: { ...doc0, rev: 1, objects: [box("a")] }, canUndo: true, canRedo: false }))
      .mockImplementationOnce(async () => json({ rev: 2, applied: [], canUndo: false, canRedo: true }))
      .mockImplementationOnce(async () => json({ doc: { ...doc0, rev: 2, objects: [] }, canUndo: false, canRedo: true }));
    const { result } = renderHook(() => useClawdleCanvas("c1"));
    await waitFor(() => expect(result.current.doc?.rev).toBe(1));
    await act(async () => { await result.current.undo(); });
    await waitFor(() => expect(result.current.doc?.rev).toBe(2));
    expect(result.current.doc?.objects).toEqual([]);
    expect(result.current).toMatchObject({ canUndo: false, canRedo: true });
  });
});
