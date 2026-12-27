/**
 * The Clawdle window (src/components/ClawdleApp.tsx, TASK-2881) over a fake
 * EventSource and a stubbed fetch: it opens the server's current canvas — a
 * blank white page — in a normal window; its one-row toolbar is the
 * manifest's essentials, the picture tools only once the canvas holds a
 * picture; a drawn shape is an op posted to the ops route; an op someone else
 * made appears as its frame arrives; the mini mode is the same canvas small,
 * with a way to the full window. And the agent's drawing grows in.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { renderHook } from "@testing-library/react";
import { act, fireEvent, render, screen, waitFor, within } from "@/tests/helpers/test-utils";
import { stubLocation } from "@/tests/helpers/session-switch";
import ClawdleApp from "@/components/ClawdleApp";
import { ASSET_RETRY_MS, loadCanvasImages, useCanvasImages } from "@/components/clawdle/assets";
import { DRAW_IN_MS, MAX_LAG_MS, drawnSoFar, useDrawIn } from "@/components/clawdle/draw-in";
import { apps } from "@/lib/desktop-apps";
import { blankDoc, type AppliedOp, type ClawdleDoc, type ClawdleObject } from "@/lib/clawdle/model";
import { CLAWDLE_TOOLS } from "@/lib/clawdle/tools";
import { NEW_APP_EVENT, OPEN_APP_EVENT, type OpenAppDetail } from "@/lib/ui-events";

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
}

const last = () => FakeEventSource.instances[FakeEventSource.instances.length - 1];
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

/** Every 2D call a canvas got, as text: enough to tell a white page and a drawn box apart. */
let paints: string[] = [];
function fakeContext(): CanvasRenderingContext2D {
  const state: Record<string, unknown> = {};
  return new Proxy(state, {
    get(target, prop: string) {
      if (prop in target) return target[prop];
      if (prop === "measureText") return (text: string) => ({ width: text.length * 8 });
      return (...args: unknown[]) => {
        paints.push(`${prop}(${args.map((a) => (typeof a === "number" ? Math.round(a) : typeof a)).join(",")})`);
      };
    },
    set(target, prop: string, value) {
      target[prop] = value;
      if (prop === "fillStyle" || prop === "strokeStyle") paints.push(`${prop}=${String(value)}`);
      return true;
    },
  }) as unknown as CanvasRenderingContext2D;
}

let fetchMock: ReturnType<typeof vi.fn>;
let posted: Array<{ url: string; body: Record<string, unknown> }> = [];
let opened: OpenAppDetail[] = [];
const onOpen = (e: Event) => opened.push((e as CustomEvent<OpenAppDetail>).detail);

const doc0: ClawdleDoc = blankDoc("c1");
const box = (id: string): ClawdleObject => ({ id, type: "rect", color: "#ef4444", strokeWidth: 4, rect: { x: 10, y: 20, width: 300, height: 200 } });
const frame = (rev: number, op: AppliedOp, actor = "agent") => ({ rev, op, actor, clientId: null, canUndo: true, canRedo: false });

beforeEach(() => {
  FakeEventSource.instances = [];
  paints = [];
  posted = [];
  opened = [];
  vi.stubGlobal("EventSource", FakeEventSource);
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockImplementation(() => fakeContext() as never);
  fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
    if (init?.method === "POST" && url.endsWith("/ops")) {
      const body = JSON.parse(String(init.body)) as Record<string, unknown>;
      posted.push({ url, body });
      return json({ rev: 1, applied: [], canUndo: true, canRedo: false });
    }
    if (url === "/setup-api/clawdle") return json({ current: "c1", canvases: [{ id: "c1", title: "Untitled", rev: 0, updatedAt: 1, presented: null }] });
    return json({ error: "not found" }, 404);
  });
  vi.stubGlobal("fetch", fetchMock);
  window.addEventListener(OPEN_APP_EVENT, onOpen);
});

afterEach(() => {
  window.removeEventListener(OPEN_APP_EVENT, onOpen);
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

async function openWindow(doc: ClawdleDoc = doc0, meta?: Record<string, string>) {
  const view = render(<ClawdleApp meta={meta} />);
  act(() => last().emit("doc", { doc, canUndo: false, canRedo: false }));
  const canvas = await screen.findByTestId("clawdle-canvas");
  return { ...view, canvas };
}

function toolbarIds(): string[] {
  const toolbar = screen.getByTestId("clawdle-toolbar");
  return Array.from(toolbar.querySelectorAll<HTMLElement>("[data-testid^='clawdle-tool-']")).map((el) => el.dataset.testid!.slice("clawdle-tool-".length));
}

const ids = (group: string) => CLAWDLE_TOOLS.filter((t) => t.group === group).map((t) => t.id);

describe("ClawdleApp", () => {
  it("opens the server's current canvas, a blank white page, in a normal window", async () => {
    const { canvas } = await openWindow();
    expect(FakeEventSource.instances[0].url).toBe("/setup-api/clawdle/current/events");
    expect(canvas).toHaveAttribute("data-objects", "0");
    await waitFor(() => expect(paints).toContain("fillRect(0,0,1600,1000)"));
    const white = paints.lastIndexOf("fillStyle=#ffffff");
    expect(white).toBeGreaterThanOrEqual(0);
    expect(paints.indexOf("fillRect(0,0,1600,1000)", white)).toBeGreaterThan(white);
    expect(paints.some((p) => p.startsWith("strokeRect") || p.startsWith("drawImage"))).toBe(false);

    const entry = apps.find((a) => a.id === "clawdle");
    expect(entry).toMatchObject({ name: "app.clawdle", type: "clawdle", pinned: false });
    // Last of the apps that existed before it; only the Approvals app (TASK-3701) came after.
    expect(apps.slice(apps.findIndex((a) => a.id === "clawdle") + 1).map((a) => a.id)).toEqual(["approvals"]);
    expect(entry).not.toHaveProperty("maximize");
  });

  it("draws exactly the manifest's essentials in one row, and the picture tools only once a picture is on the canvas", async () => {
    await openWindow();
    expect(toolbarIds()).toEqual(ids("essential"));
    for (const id of ids("picture")) expect(screen.queryByTestId(`clawdle-tool-${id}`)).toBeNull();
    expect(within(screen.getByTestId("clawdle-toolbar")).getByTestId("clawdle-more")).toBeInTheDocument();

    const picture: ClawdleObject = { id: "p1", type: "image", asset: `${"a".repeat(32)}.png`, rect: { x: 0, y: 0, width: 400, height: 300 } };
    act(() => last().emit("op", frame(1, { op: "add", object: picture }, "owner")));
    await waitFor(() => expect(toolbarIds()).toEqual([...ids("essential"), ...ids("picture")]));

    // The rest sit behind the one overflow button.
    fireEvent.click(screen.getByTestId("clawdle-more"));
    const panel = screen.getByTestId("clawdle-panel-more");
    for (const id of ids("more")) expect(within(panel).getByTestId(`clawdle-tool-${id}`)).toBeInTheDocument();
  });

  it("takes a tool's name away on Escape, until the pointer comes to it again", async () => {
    await openWindow();
    const tool = screen.getByTestId("clawdle-tool-rect");
    fireEvent.pointerEnter(tool);
    expect(tool).not.toHaveAttribute("data-quiet");
    fireEvent.keyDown(document.body, { key: "Escape" });
    expect(tool).toHaveAttribute("data-quiet");
    fireEvent.pointerLeave(tool);
    fireEvent.pointerEnter(tool);
    expect(tool).not.toHaveAttribute("data-quiet");
  });

  it("keeps an open panel under its button when the window changes size, and inside the window", async () => {
    const seen: Array<() => void> = [];
    vi.stubGlobal("ResizeObserver", class { constructor(private readonly said: () => void) {} observe() { seen.push(() => this.said()); } unobserve() {} disconnect() {} });
    await openWindow();
    const button = screen.getByTestId("clawdle-more");
    const box = (left: number, bottom: number, width = 40) => () => ({ left, right: left + width, top: 0, bottom, width, height: bottom, x: left, y: 0, toJSON: () => ({}) });
    vi.spyOn(button.closest(".cd")!, "getBoundingClientRect").mockImplementation(box(0, 400, 900));
    vi.spyOn(button.closest(".cd-top")!, "getBoundingClientRect").mockImplementation(box(0, 52, 900));
    const at = vi.spyOn(button, "getBoundingClientRect").mockImplementation(box(300, 46));
    fireEvent.click(button);
    const panel = screen.getByTestId("clawdle-panel-more");
    expect(panel).toHaveStyle({ top: "52px", maxHeight: "340px" });
    // The tools now stand in two rows, and the button in the second.
    at.mockImplementation(box(40, 88));
    act(() => seen.forEach((say) => say()));
    expect(panel).toHaveStyle({ top: "94px", left: "48px", maxHeight: "298px" });
  });

  it("posts a drawn rectangle as one add op", async () => {
    const { canvas } = await openWindow();
    vi.spyOn(canvas, "getBoundingClientRect").mockReturnValue({ left: 0, top: 0, width: 1600, height: 1000, right: 1600, bottom: 1000, x: 0, y: 0, toJSON: () => ({}) });
    fireEvent.click(screen.getByTestId("clawdle-tool-rect"));
    fireEvent.pointerDown(canvas, { clientX: 100, clientY: 120, button: 0, pointerId: 1 });
    fireEvent.pointerMove(canvas, { clientX: 300, clientY: 270, pointerId: 1 });
    fireEvent.pointerUp(canvas, { clientX: 300, clientY: 270, pointerId: 1 });

    await waitFor(() => expect(posted).toHaveLength(1));
    expect(posted[0].url).toBe("/setup-api/clawdle/c1/ops");
    expect(posted[0].body.clientId).toEqual(expect.any(String));
    expect(posted[0].body.ops).toEqual([
      {
        op: "add",
        object: { id: expect.any(String), type: "rect", color: "#111827", strokeWidth: 4, rect: { x: 100, y: 120, width: 200, height: 150 } },
      },
    ]);
    // Shown at once, before the server's frame comes back.
    expect(canvas).toHaveAttribute("data-objects", "1");
  });

  it("shows an op made elsewhere as its frame arrives, without reading the canvas again", async () => {
    const { canvas } = await openWindow();
    const reads = fetchMock.mock.calls.filter(([url]) => String(url).startsWith("/setup-api/clawdle/")).length;
    act(() => last().emit("op", frame(1, { op: "add", object: box("b1") }, "owner")));
    await waitFor(() => expect(canvas).toHaveAttribute("data-objects", "1"));
    await waitFor(() => expect(paints).toContain("strokeRect(10,20,300,200)"));
    expect(fetchMock.mock.calls.filter(([url]) => String(url).startsWith("/setup-api/clawdle/")).length).toBe(reads);
    expect(FakeEventSource.instances).toHaveLength(1);
  });

  it("opens the mini mode on the canvas it was given, live, with a way to the full window", async () => {
    const onClose = vi.fn();
    render(<ClawdleApp meta={{ mode: "mini", canvasId: "c1" }} onClose={onClose} />);
    expect(last().url).toBe("/setup-api/clawdle/c1/events");
    act(() => last().emit("doc", { doc: doc0, canUndo: false, canRedo: false }));
    const mini = screen.getByTestId("clawdle-mini");
    expect(within(mini).getByTestId("clawdle-view-canvas")).toBeInTheDocument();
    expect(screen.queryByTestId("clawdle-toolbar")).toBeNull();

    act(() => last().emit("op", frame(1, { op: "add", object: box("b1") }, "owner")));
    await waitFor(() => expect(paints).toContain("strokeRect(10,20,300,200)"));

    fireEvent.click(screen.getByTestId("clawdle-expand"));
    expect(opened).toEqual([{ appId: "clawdle", meta: { canvasId: "c1" } }]);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("moves to the canvas a later open asks for", async () => {
    const { rerender } = await openWindow();
    rerender(<ClawdleApp meta={{ canvasId: "c2" }} />);
    await waitFor(() => expect(last().url).toBe("/setup-api/clawdle/c2/events"));
  });

  it("goes back to a canvas asked for again after the owner picked another, and keeps the pick when only raised", async () => {
    fetchMock.mockImplementation(async (url: string) => (url === "/setup-api/clawdle"
      ? json({ current: "c1", canvases: [{ id: "c1", title: "One", rev: 0, updatedAt: 2, presented: null }, { id: "c2", title: "Two", rev: 0, updatedAt: 1, presented: null }] })
      : json({ error: "not found" }, 404)));
    const meta = { canvasId: "c1" };
    const { rerender } = await openWindow(doc0, meta);
    const switcher = screen.getByTestId("clawdle-switcher") as HTMLSelectElement;
    await within(switcher).findByText("Two");
    fireEvent.change(switcher, { target: { value: "c2" } });
    await waitFor(() => expect(last().url).toBe("/setup-api/clawdle/c2/events"));
    // Raised, no new request: the desktop keeps the same meta, and the pick stays.
    rerender(<ClawdleApp meta={meta} />);
    expect(last().url).toBe("/setup-api/clawdle/c2/events");
    // A card's Open asks for c1 again: a new request, so the window goes back to it.
    rerender(<ClawdleApp meta={{ canvasId: "c1" }} />);
    await waitFor(() => expect(last().url).toBe("/setup-api/clawdle/c1/events"));
  });

  it("shows the canvas on screen in the switcher, though `current` moved to another meanwhile", async () => {
    fetchMock.mockImplementation(async (url: string) => (url === "/setup-api/clawdle"
      ? json({ current: "c2", canvases: [{ id: "c2", title: "Two", rev: 0, updatedAt: 2, presented: null }, { id: "c1", title: "One", rev: 0, updatedAt: 1, presented: null }] })
      : json({ error: "not found" }, 404)));
    await openWindow();
    expect(last().url).toBe("/setup-api/clawdle/current/events");
    const switcher = screen.getByTestId("clawdle-switcher") as HTMLSelectElement;
    await within(switcher).findByText("Two");
    expect(switcher.value).toBe("c1");
  });

  it("opens the canvas the standalone page's address names", () => {
    const location = stubLocation("/app/clawdle?canvas=c7");
    try {
      render(<ClawdleApp />);
      expect(last().url).toBe("/setup-api/clawdle/c7/events");
    } finally {
      location.restore();
    }
  });

  it("hands on the canvas on screen, not whatever `current` names by the time", async () => {
    const ideas: unknown[] = [];
    const onIdea = (e: Event) => ideas.push((e as CustomEvent).detail);
    window.addEventListener(NEW_APP_EVENT, onIdea);
    try {
      await openWindow();
      expect(last().url).toBe("/setup-api/clawdle/current/events");
      fireEvent.click(screen.getByTestId("clawdle-app-idea"));
      expect(ideas).toEqual([{ canvasId: "c1" }]);
      fireEvent.click(screen.getByTestId("clawdle-ask-chat"));
      await waitFor(() => expect(fetchMock.mock.calls.some(([url]) => url === "/setup-api/clawdle/c1/snapshot")).toBe(true));
    } finally {
      window.removeEventListener(NEW_APP_EVENT, onIdea);
    }
  });
});

describe("the editor, with someone else drawing too", () => {
  const pageRect = (canvas: HTMLElement) =>
    vi.spyOn(canvas, "getBoundingClientRect").mockReturnValue({ left: 0, top: 0, width: 1600, height: 1000, right: 1600, bottom: 1000, x: 0, y: 0, toJSON: () => ({}) });

  it("moves an object by its geometry alone, so a colour changed meanwhile stays", async () => {
    const { canvas } = await openWindow({ ...doc0, rev: 1, objects: [box("b1")] });
    pageRect(canvas);
    fireEvent.click(screen.getByTestId("clawdle-tool-select"));
    fireEvent.pointerDown(canvas, { clientX: 12, clientY: 100, button: 0, pointerId: 1 });
    fireEvent.pointerMove(canvas, { clientX: 52, clientY: 130, pointerId: 1 });
    fireEvent.pointerUp(canvas, { clientX: 52, clientY: 130, pointerId: 1 });
    await waitFor(() => expect(posted).toHaveLength(1));
    expect(posted[0].body.ops).toEqual([{ op: "update", id: "b1", patch: { rect: { x: 50, y: 50, width: 300, height: 200 } } }]);
  });

  it("writes nothing back for a text whose box closed untouched, though the agent changed it meanwhile", async () => {
    const draft: ClawdleObject = { id: "t1", type: "text", color: "#111827", strokeWidth: 4, at: { x: 100, y: 100 }, text: "Draft", fontSize: 24 };
    const { canvas } = await openWindow({ ...doc0, rev: 1, objects: [draft] });
    pageRect(canvas);
    fireEvent.click(screen.getByTestId("clawdle-tool-select"));
    fireEvent.pointerDown(canvas, { clientX: 110, clientY: 110, button: 0, pointerId: 1 });
    fireEvent.pointerUp(canvas, { clientX: 110, clientY: 110, pointerId: 1 });
    fireEvent.doubleClick(canvas, { clientX: 110, clientY: 110 });
    const input = (await screen.findByTestId("clawdle-text-input")) as HTMLTextAreaElement;
    expect(input.value).toBe("Draft");
    act(() => last().emit("op", frame(2, { op: "update", id: "t1", patch: { ...draft, text: "Final" } })));
    fireEvent.blur(input);
    await act(async () => { await new Promise((r) => setTimeout(r, 20)); });
    expect(posted).toEqual([]);
    expect(screen.queryByTestId("clawdle-text-input")).toBeNull();
  });

  it("keeps a stroke to the pointer that started it", async () => {
    const { canvas } = await openWindow();
    pageRect(canvas);
    fireEvent.click(screen.getByTestId("clawdle-tool-pen"));
    fireEvent.pointerDown(canvas, { clientX: 100, clientY: 100, button: 0, pointerId: 1 });
    fireEvent.pointerMove(canvas, { clientX: 120, clientY: 130, pointerId: 1 });
    // A second finger lands, moves and lifts: none of it is the stroke's.
    fireEvent.pointerDown(canvas, { clientX: 900, clientY: 900, button: 0, pointerId: 2 });
    fireEvent.pointerMove(canvas, { clientX: 950, clientY: 950, pointerId: 2 });
    fireEvent.pointerUp(canvas, { clientX: 950, clientY: 950, pointerId: 2 });
    expect(posted).toEqual([]);
    fireEvent.pointerMove(canvas, { clientX: 160, clientY: 170, pointerId: 1 });
    fireEvent.pointerUp(canvas, { clientX: 160, clientY: 170, pointerId: 1 });
    await waitFor(() => expect(posted).toHaveLength(1));
    const [op] = posted[0].body.ops as Array<{ object: { points: Array<{ x: number; y: number }> } }>;
    expect(op.object.points.length).toBeGreaterThan(1);
    expect(op.object.points.every((p) => p.x < 500)).toBe(true);
  });

  it("picks what is painted: an object still waiting to draw in is not the one selected", async () => {
    vi.spyOn(performance, "now").mockReturnValue(10_000);
    const { canvas } = await openWindow({ ...doc0, rev: 1, objects: [box("b1")] });
    pageRect(canvas);
    // The agent draws two; the second lies exactly over b1 and waits its turn to draw in.
    const elsewhere: ClawdleObject = { id: "a1", type: "rect", color: "#ef4444", strokeWidth: 4, rect: { x: 1000, y: 600, width: 50, height: 50 } };
    act(() => last().emit("op", frame(2, { op: "add", object: elsewhere })));
    act(() => last().emit("op", frame(3, { op: "add", object: box("a2") })));
    fireEvent.click(screen.getByTestId("clawdle-tool-select"));
    fireEvent.pointerDown(canvas, { clientX: 12, clientY: 100, button: 0, pointerId: 1 });
    fireEvent.pointerUp(canvas, { clientX: 12, clientY: 100, pointerId: 1 });
    fireEvent.keyDown(screen.getByTestId("clawdle-editor"), { key: "Delete" });
    await waitFor(() => expect(posted).toHaveLength(1));
    expect(posted[0].body.ops).toEqual([{ op: "remove", id: "b1" }]);
  });

  it("takes the focus into a panel it opens, and back to its button on Escape", async () => {
    await openWindow();
    const colour = screen.getByTestId("clawdle-tool-color");
    fireEvent.click(colour);
    const panel = screen.getByTestId("clawdle-panel-color");
    await waitFor(() => expect(panel.contains(document.activeElement)).toBe(true));
    fireEvent.keyDown(document, { key: "Escape" });
    expect(screen.queryByTestId("clawdle-panel-color")).toBeNull();
    expect(document.activeElement).toBe(colour);
  });
});

class FakeImage {
  static all: FakeImage[] = [];
  onload: (() => void) | null = null;
  onerror: (() => void) | null = null;
  decoding = "";
  /** How many times a load was asked for. */
  sets = 0;
  private errorListeners: Array<() => void> = [];
  constructor() {
    FakeImage.all.push(this);
  }
  set src(_url: string) {
    this.sets += 1;
  }
  addEventListener(type: string, fn: () => void) {
    if (type === "error") this.errorListeners.push(fn);
  }
  fail() {
    this.onerror?.();
    const fns = this.errorListeners;
    this.errorListeners = [];
    for (const fn of fns) fn();
  }
  load() {
    this.onload?.();
  }
}

describe("the canvas's pictures", () => {
  const picture = (asset: string): ClawdleObject => ({ id: `i${asset.slice(0, 4)}`, type: "image", asset, rect: { x: 0, y: 0, width: 10, height: 10 } });
  const asset = (digit: string) => `${digit.repeat(32)}.png`;

  beforeEach(() => {
    FakeImage.all = [];
    vi.stubGlobal("Image", FakeImage);
  });

  it("asks again for a picture that failed while it is on screen, and not once nothing shows it", async () => {
    vi.useFakeTimers();
    try {
      const shown = renderHook(() => useCanvasImages("ca", [picture(asset("1"))]));
      expect(FakeImage.all).toHaveLength(1);
      act(() => FakeImage.all[0].fail());
      await act(async () => { await vi.advanceTimersByTimeAsync(ASSET_RETRY_MS); });
      expect(FakeImage.all[0].sets).toBe(2);
      act(() => FakeImage.all[0].load());
      expect(shown.result.current.imageFor(asset("1"))).toBe(FakeImage.all[0]);
      shown.unmount();

      const gone = renderHook(() => useCanvasImages("cb", [picture(asset("2"))]));
      act(() => FakeImage.all[1].fail());
      gone.unmount();
      await act(async () => { await vi.advanceTimersByTimeAsync(ASSET_RETRY_MS * 5); });
      expect(FakeImage.all[1].sets).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps a picture's next try for an export still waiting when the last view closes", async () => {
    vi.useFakeTimers();
    try {
      const shown = renderHook(() => useCanvasImages("ce", [picture(asset("5"))]));
      act(() => FakeImage.all[0].fail());
      // An export joins the picture while its next try is due; then the window closes.
      const pending = loadCanvasImages("ce", [picture(asset("5"))]);
      shown.unmount();
      await act(async () => { await vi.advanceTimersByTimeAsync(ASSET_RETRY_MS); });
      expect(FakeImage.all[0].sets).toBe(2);
      FakeImage.all[0].load();
      expect((await pending)(asset("5"))).toBe(FakeImage.all[0]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("fails an export whose picture cannot load, rather than save a placeholder", async () => {
    const pending = loadCanvasImages("cc", [picture(asset("3"))]);
    FakeImage.all[0].fail();
    await expect(pending).rejects.toThrow();
  });

  it("lets a canvas's pictures go when its last view closes, and not before", () => {
    const first = renderHook(() => useCanvasImages("cd", [picture(asset("4"))]));
    const second = renderHook(() => useCanvasImages("cd", [picture(asset("4"))]));
    expect(FakeImage.all).toHaveLength(1);
    act(() => FakeImage.all[0].load());
    first.unmount();
    expect(second.result.current.imageFor(asset("4"))).toBe(FakeImage.all[0]);
    second.unmount();
    renderHook(() => useCanvasImages("cd", [picture(asset("4"))])).unmount();
    expect(FakeImage.all).toHaveLength(2);
  });
});

describe("the agent's draw-in", () => {
  it("grows a stroke, a line, a box and a text in, and leaves the finished object alone", () => {
    const pen: ClawdleObject = { id: "p", type: "pen", color: "#111827", strokeWidth: 4, points: [{ x: 0, y: 0 }, { x: 1, y: 1 }, { x: 2, y: 2 }, { x: 3, y: 3 }] };
    expect(drawnSoFar(pen, 0)).toBeNull();
    expect(drawnSoFar(pen, 0.5)).toMatchObject({ points: pen.points.slice(0, 2) });
    expect(drawnSoFar(pen, 1)).toBe(pen);
    const line: ClawdleObject = { id: "l", type: "arrow", color: "#111827", strokeWidth: 4, from: { x: 0, y: 0 }, to: { x: 100, y: 50 } };
    expect(drawnSoFar(line, 0.5)).toMatchObject({ from: { x: 0, y: 0 }, to: { x: 50, y: 25 } });
    expect(drawnSoFar(box("b"), 0.5)).toMatchObject({ rect: { x: 10, y: 20, width: 150, height: 100 } });
    const text: ClawdleObject = { id: "t", type: "text", color: "#111827", strokeWidth: 4, at: { x: 0, y: 0 }, text: "abcd", fontSize: 20 };
    expect(drawnSoFar(text, 0.5)).toMatchObject({ text: "ab" });
  });

  it("never falls far behind a fast agent: past the lag, what arrives draws in together", () => {
    vi.spyOn(performance, "now").mockReturnValue(5_000);
    const { result } = renderHook(() => useDrawIn());
    const shapes = Array.from({ length: 20 }, (_, i) => box(`q${i}`));
    act(() => {
      shapes.forEach((object, i) => result.current.onOp({ rev: i + 1, op: { op: "add", object }, actor: "agent", own: false }));
    });
    expect(result.current.frame(shapes, 5_000 + MAX_LAG_MS + DRAW_IN_MS).objects).toEqual(shapes);
  });
});
