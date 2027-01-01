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
import { cleanup, renderHook } from "@testing-library/react";
import { act, fireEvent, render, screen, waitFor, within } from "@/tests/helpers/test-utils";
import { stubLocation } from "@/tests/helpers/session-switch";
import ClawdleApp from "@/components/ClawdleApp";
import PopoutWindow from "@/components/PopoutWindow";
import { useModalDialog } from "@/hooks/useModalDialog";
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

/** The visible area: the default page and its 16 px of air fit in it at 100%. */
let area = { width: 1632, height: 1032 };
/** Places the canvas so that, at 100%, a point of the page is that point of the screen. */
const pageAtOrigin = (canvas: HTMLElement) =>
  vi.spyOn(canvas, "getBoundingClientRect").mockReturnValue({ left: -16, top: -16, width: 1632, height: 1032, right: 1616, bottom: 1016, x: -16, y: -16, toJSON: () => ({}) });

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
  area = { width: 1632, height: 1032 };
  window.localStorage.clear();
  vi.spyOn(Element.prototype, "clientWidth", "get").mockImplementation(() => area.width);
  vi.spyOn(Element.prototype, "clientHeight", "get").mockImplementation(() => area.height);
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
    pageAtOrigin(canvas);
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

describe("present mode", () => {
  const drawn: ClawdleDoc = { ...doc0, rev: 1, objects: [box("b1")] };
  const stage = () => screen.queryByTestId("clawdle-presenting");
  const pointAt = () => {
    const el = screen.getByTestId("clawdle-point");
    const at = (side: "left" | "top" | "width" | "height") => `${Number(parseFloat(el.style[side]).toFixed(3))}%`;
    return { way: el.dataset.way, left: at("left"), top: at("top"), width: at("width"), height: at("height") };
  };
  /** Everything sent that is no read. */
  const writes = () => fetchMock.mock.calls.filter(([, init]) => ((init as RequestInit | undefined)?.method ?? "GET") !== "GET");
  const three = (canvasId = "c1") => fetchMock.mockImplementation(async (url: string) => (url === "/setup-api/clawdle"
    ? json({ current: canvasId, canvases: ["c3", "c1", "c2"].map((id) => ({ id, title: id, rev: 0, createdAt: Number(id[1]), updatedAt: 9, presented: null })) })
    : json({ error: "not found" }, 404)));

  it("shows the drawing alone from its button, live, and leaves by the corner button and by Escape", async () => {
    await openWindow(drawn);
    fireEvent.click(screen.getByTestId("clawdle-present"));
    const shown = within(stage()!);
    expect(stage()!.parentElement).toBe(document.body);
    expect(shown.queryByTestId("clawdle-toolbar")).toBeNull();
    expect(shown.queryByTestId("clawdle-switcher")).toBeNull();
    expect(shown.getAllByRole("button").map((b) => b.dataset.testid)).toEqual(["clawdle-present-leave"]);

    act(() => last().emit("op", frame(2, { op: "add", object: box("b2") })));
    expect(shown.getByTestId("clawdle-present-canvas")).toHaveAttribute("data-objects", "2");
    // One stream feeds both.
    expect(FakeEventSource.instances).toHaveLength(1);

    fireEvent.click(shown.getByTestId("clawdle-present-leave"));
    expect(stage()).toBeNull();
    fireEvent.click(screen.getByTestId("clawdle-present"));
    fireEvent.keyDown(stage()!, { key: "Escape" });
    expect(stage()).toBeNull();
    expect(screen.getByTestId("clawdle-toolbar")).toBeInTheDocument();
  });

  it("points at three parts and leaves, with nothing sent to the canvas", async () => {
    const { rerender } = await openWindow(drawn, { canvasId: "c1", present: "dim" });
    expect(pointAt()).toMatchObject({ way: undefined });
    // The box, its line's half and a hundredth of the page round it.
    rerender(<ClawdleApp meta={{ canvasId: "c1", present: "dim", point: "b1" }} />);
    expect(pointAt()).toEqual({ way: "dim", left: "0%", top: "0.2%", width: "20.5%", height: "23.6%" });
    rerender(<ClawdleApp meta={{ canvasId: "c1", present: "frame", point: "800 500 400 250" }} />);
    expect(pointAt()).toEqual({ way: "frame", left: "49%", top: "48.4%", width: "27%", height: "28.2%" });
    rerender(<ClawdleApp meta={{ canvasId: "c1", present: "dim", point: "b1,800 500 400 250" }} />);
    expect(pointAt()).toMatchObject({ way: "dim", left: "0%", width: "76%" });
    // The editor's keys are not this mode's: no undo, nothing deleted.
    fireEvent.keyDown(stage()!, { key: "z", ctrlKey: true });
    fireEvent.keyDown(stage()!, { key: "Delete" });
    // What it points at goes with the object.
    act(() => last().emit("op", frame(2, { op: "remove", id: "b1" })));
    expect(pointAt()).toMatchObject({ way: "dim", left: "49%" });
    rerender(<ClawdleApp meta={{ canvasId: "c1" }} />);
    expect(stage()).toBeNull();
    expect(writes()).toEqual([]);
  });

  it("goes to the next canvas and back, in the order they were made, by key, button and finger", async () => {
    three();
    await openWindow({ ...drawn, id: "c1" }, { canvasId: "c1", present: "frame", point: "b1" });
    await screen.findByTestId("clawdle-present-next");
    expect(screen.getByTestId("clawdle-present-back")).toHaveAttribute("aria-disabled", "true");
    const load = (id: string) => act(() => last().emit("doc", { doc: { ...drawn, id }, canUndo: false, canRedo: false }));

    fireEvent.keyDown(stage()!, { key: "ArrowRight" });
    expect(last().url).toBe("/setup-api/clawdle/c2/events");
    load("c2");
    // The part was the last canvas's.
    expect(pointAt().way).toBeUndefined();
    fireEvent.click(screen.getByTestId("clawdle-present-next"));
    expect(last().url).toBe("/setup-api/clawdle/c3/events");
    load("c3");
    fireEvent.keyDown(stage()!, { key: "ArrowRight" });
    expect(last().url).toBe("/setup-api/clawdle/c3/events");

    const swipe = (from: number, to: number) => {
      fireEvent.pointerDown(stage()!, { pointerType: "touch", isPrimary: true, clientX: from, clientY: 300 });
      fireEvent.pointerUp(stage()!, { pointerType: "touch", isPrimary: true, clientX: to, clientY: 310 });
    };
    swipe(100, 130);
    expect(last().url).toBe("/setup-api/clawdle/c3/events");
    swipe(100, 260);
    expect(last().url).toBe("/setup-api/clawdle/c2/events");
    expect(writes()).toEqual([]);
  });

  it("is carried out once: a window put away and brought back is only a window", async () => {
    const meta = { canvasId: "c1", present: "dim" };
    const first = await openWindow(drawn, meta);
    expect(stage()).toBeInTheDocument();
    first.unmount();
    expect(stage()).toBeNull();
    await openWindow(drawn, meta);
    expect(stage()).toBeNull();
  });

  it("ends when another window comes in front", async () => {
    const meta = { canvasId: "c1", present: "dim" };
    const { rerender } = render(<ClawdleApp meta={meta} front />);
    expect(stage()).toBeInTheDocument();
    rerender(<ClawdleApp meta={meta} front={false} />);
    expect(stage()).toBeNull();
  });

  it("ends for a dialog that opens over it, which can then be answered", async () => {
    function Upgrade() {
      const ref = useModalDialog<HTMLDivElement>({ onClose: () => {} });
      return <div ref={ref} role="dialog" aria-label="Upgrade"><button type="button">Not now</button></div>;
    }
    const page = (dialog: boolean) => <div><ClawdleApp meta={meta} front />{dialog && <Upgrade />}</div>;
    const meta = { canvasId: "c1", present: "dim" };
    const { rerender } = render(page(false));
    expect(stage()).toBeInTheDocument();
    rerender(page(true));
    await waitFor(() => expect(stage()).toBeNull());
    // By role: nothing round the dialog is inert any more.
    expect(screen.getByRole("button", { name: "Not now" })).toBeInTheDocument();
    expect(screen.getByRole("dialog", { name: "Upgrade" })).toContainElement(document.activeElement as HTMLElement);
  });

  it("ends for a pop-out window that opens over the desktop", async () => {
    await openWindow(drawn);
    fireEvent.click(screen.getByTestId("clawdle-present"));
    expect(stage()).toBeInTheDocument();
    render(<PopoutWindow title="Planner" appId="planner" onClose={() => {}}>plan</PopoutWindow>);
    await waitFor(() => expect(stage()).toBeNull());
  });

  it("leaves the covered editor unpainted, and paints it again on the way out", async () => {
    const painted: HTMLCanvasElement[] = [];
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockImplementation(function (this: HTMLCanvasElement) { painted.push(this); return fakeContext() as never; });
    const { canvas } = await openWindow(drawn);
    await waitFor(() => expect(painted).toContain(canvas));
    fireEvent.click(screen.getByTestId("clawdle-present"));
    painted.length = 0;
    act(() => last().emit("op", frame(2, { op: "add", object: box("b2") })));
    await act(async () => { await new Promise((done) => setTimeout(done, 60)); });
    expect(painted).toContain(screen.getByTestId("clawdle-present-canvas"));
    expect(painted).not.toContain(canvas);
    fireEvent.click(screen.getByTestId("clawdle-present-leave"));
    await waitFor(() => expect(painted).toContain(canvas));
  });

  it("does not end another window's full screen with an answer that comes late", async () => {
    let full: Element | null = null;
    const answers: Array<() => void> = [];
    const change = () => document.dispatchEvent(new Event("fullscreenchange"));
    const exit = vi.fn(async () => { full = null; change(); });
    Object.defineProperty(document, "fullscreenElement", { configurable: true, get: () => full });
    Object.assign(document.documentElement, { requestFullscreen: () => new Promise<void>((done) => { answers.push(() => { full = document.documentElement; change(); done(); }); }) });
    Object.assign(document, { exitFullscreen: exit });
    try {
      const first = await openWindow(drawn);
      fireEvent.click(screen.getByTestId("clawdle-present"));
      first.unmount();
      await openWindow(drawn);
      fireEvent.click(screen.getByTestId("clawdle-present"));
      await act(async () => { answers[1](); });
      await act(async () => { answers[0](); });
      expect(exit).not.toHaveBeenCalled();
      expect(stage()).toBeInTheDocument();
    } finally {
      for (const [on, key] of [[document, "fullscreenElement"], [document, "exitFullscreen"], [document.documentElement, "requestFullscreen"]] as const) Reflect.deleteProperty(on, key);
    }
  });

  it("asks for the whole screen on the owner's click alone, gives it back, and ends with it", async () => {
    let full: Element | null = null;
    const change = () => document.dispatchEvent(new Event("fullscreenchange"));
    const enter = vi.fn(async () => { full = document.documentElement; change(); });
    const exit = vi.fn(async () => { full = null; change(); });
    Object.defineProperty(document, "fullscreenElement", { configurable: true, get: () => full });
    Object.assign(document.documentElement, { requestFullscreen: enter });
    Object.assign(document, { exitFullscreen: exit });
    try {
      const { rerender } = await openWindow(drawn, { canvasId: "c1", present: "dim" });
      expect(enter).not.toHaveBeenCalled();
      rerender(<ClawdleApp meta={{ canvasId: "c1" }} />);
      expect(exit).not.toHaveBeenCalled();

      await act(async () => { fireEvent.click(screen.getByTestId("clawdle-present")); });
      expect(enter).toHaveBeenCalledTimes(1);
      await act(async () => { fireEvent.click(screen.getByTestId("clawdle-present-leave")); });
      expect(exit).toHaveBeenCalledTimes(1);

      await act(async () => { fireEvent.click(screen.getByTestId("clawdle-present")); });
      // Escape in full screen: the browser ends it and says so.
      act(() => { full = null; change(); });
      expect(stage()).toBeNull();
    } finally {
      for (const [on, key] of [[document, "fullscreenElement"], [document, "exitFullscreen"], [document.documentElement, "requestFullscreen"]] as const) Reflect.deleteProperty(on, key);
    }
  });
});

describe("zooming and moving around the page (TASK-4224)", () => {
  /** The canvas at the screen's corner: a point of the screen is that point of the visible area. */
  async function openView(doc: ClawdleDoc = doc0) {
    const opened = await openWindow(doc);
    vi.spyOn(opened.canvas, "getBoundingClientRect").mockImplementation(() => ({ left: 0, top: 0, width: area.width, height: area.height, right: area.width, bottom: area.height, x: 0, y: 0, toJSON: () => ({}) }));
    return { ...opened, canvas: opened.canvas as HTMLCanvasElement, ground: screen.getByTestId("clawdle-viewport") };
  }
  const level = () => screen.getByTestId("clawdle-zoom-level").textContent;
  /** Where the page is in the visible area. */
  const paper = () => {
    const { left, top, width, height } = screen.getByTestId("clawdle-canvas").parentElement!.style;
    return { left: parseFloat(left), top: parseFloat(top), width: parseFloat(width), height: parseFloat(height) };
  };
  const plus = (times: number) => { for (let i = 0; i < times; i++) fireEvent.click(screen.getByTestId("clawdle-zoom-in")); };
  const pan = (ground: HTMLElement, from: [number, number], to: [number, number], init: object = { button: 1 }) => {
    fireEvent.pointerDown(ground, { clientX: from[0], clientY: from[1], pointerId: 9, pointerType: "mouse", ...init });
    fireEvent.pointerMove(ground, { clientX: to[0], clientY: to[1], pointerId: 9, pointerType: "mouse" });
    fireEvent.pointerUp(ground, { clientX: to[0], clientY: to[1], pointerId: 9, pointerType: "mouse" });
  };
  /** 400%, moved by a drag: the page's corner then lies at -2184, -1584. */
  async function at400(doc?: ClawdleDoc) {
    const opened = await openView(doc);
    plus(4);
    expect(level()).toBe("400%");
    pan(opened.ground, [800, 500], [1000, 400]);
    expect(paper()).toEqual({ left: -2184, top: -1584, width: 6400, height: 4000 });
    return opened;
  }
  const finger = (pointerId: number, clientX: number, clientY: number, isPrimary = pointerId === 1) => ({ pointerId, pointerType: "touch", isPrimary, clientX, clientY, button: 0 });
  const wait = (ms: number) => act(async () => { await new Promise((r) => setTimeout(r, ms)); });
  const writes = () => fetchMock.mock.calls.filter(([, init]) => ((init as RequestInit | undefined)?.method ?? "GET") !== "GET");

  it("puts a stroke at 400% on the page where the pen was", async () => {
    const { canvas } = await at400();
    fireEvent.click(screen.getByTestId("clawdle-tool-pen"));
    fireEvent.pointerDown(canvas, { clientX: 816, clientY: 516, button: 0, pointerId: 1, pointerType: "mouse" });
    fireEvent.pointerMove(canvas, { clientX: 818, clientY: 516, pointerId: 1 });
    fireEvent.pointerMove(canvas, { clientX: 856, clientY: 556, pointerId: 1 });
    fireEvent.pointerMove(canvas, { clientX: 896, clientY: 516, pointerId: 1 });
    fireEvent.pointerUp(canvas, { clientX: 896, clientY: 516, pointerId: 1 });
    await waitFor(() => expect(posted).toHaveLength(1));
    // Half a page pixel apart is two on screen: kept, where the page at 100% would have thinned it out.
    expect(posted[0].body.ops).toEqual([{
      op: "add",
      object: { id: expect.any(String), type: "pen", color: "#111827", strokeWidth: 4, points: [{ x: 750, y: 525 }, { x: 750.5, y: 525 }, { x: 760, y: 535 }, { x: 770, y: 525 }] },
    }]);
  });

  it("picks and moves at 400% what is under the pointer, with the same slack on screen", async () => {
    const mark: ClawdleObject = { ...box("b1"), rect: { x: 700, y: 500, width: 100, height: 50 } } as ClawdleObject;
    const { canvas } = await at400({ ...doc0, rev: 1, objects: [mark] });
    fireEvent.click(screen.getByTestId("clawdle-tool-select"));
    const editor = screen.getByTestId("clawdle-editor");
    // The box's left line is 616 px in and 8 px either way; 6 px more is slack.
    fireEvent.pointerDown(canvas, { clientX: 600, clientY: 496, button: 0, pointerId: 1, pointerType: "mouse" });
    fireEvent.pointerUp(canvas, { clientX: 600, clientY: 496, pointerId: 1 });
    fireEvent.keyDown(editor, { key: "Delete" });
    expect(posted).toEqual([]);
    fireEvent.pointerDown(canvas, { clientX: 603, clientY: 496, button: 0, pointerId: 1, pointerType: "mouse" });
    fireEvent.pointerMove(canvas, { clientX: 643, clientY: 516, pointerId: 1 });
    fireEvent.pointerUp(canvas, { clientX: 643, clientY: 516, pointerId: 1 });
    await waitFor(() => expect(posted).toHaveLength(1));
    expect(posted[0].body.ops).toEqual([{ op: "update", id: "b1", patch: { rect: { x: 710, y: 505, width: 100, height: 50 } } }]);
    // Its frame is 4 px off the box on screen: 1 on the page. (The stub server never moved the box, so it is back where it was.)
    await waitFor(() => expect(paints).toContain("strokeRect(697,497,106,56)"));
  });

  it("opens the text box on the words it edits, and a new one where it was pressed", async () => {
    const words: ClawdleObject = { id: "t1", type: "text", color: "#111827", strokeWidth: 4, at: { x: 700, y: 500 }, text: "Draft", fontSize: 24 };
    const { canvas } = await at400({ ...doc0, rev: 1, objects: [words] });
    fireEvent.click(screen.getByTestId("clawdle-tool-select"));
    fireEvent.doubleClick(canvas, { clientX: 640, clientY: 440 });
    const input = await screen.findByTestId("clawdle-text-input");
    expect(input).toHaveStyle({ left: "2800px", top: "2000px", fontSize: "96px" });
    fireEvent.keyDown(input, { key: "Escape" });
    fireEvent.click(screen.getByTestId("clawdle-tool-text"));
    fireEvent.pointerDown(canvas, { clientX: 816, clientY: 516, button: 0, pointerId: 1, pointerType: "mouse" });
    fireEvent.change(await screen.findByTestId("clawdle-text-input"), { target: { value: "Here" } });
    fireEvent.blur(screen.getByTestId("clawdle-text-input"));
    await waitFor(() => expect(posted).toHaveLength(1));
    expect(posted[0].body.ops).toMatchObject([{ op: "add", object: { type: "text", at: { x: 750, y: 525 }, text: "Here" } }]);
  });

  it("moves the page by Space + drag and by the middle button, whatever the tool, and sends nothing", async () => {
    const { canvas, ground } = await openView({ ...doc0, rev: 1, objects: [box("b1")] });
    const editor = screen.getByTestId("clawdle-editor");
    for (const tool of ["pen", "select", "text", "eraser"]) {
      fireEvent.click(screen.getByTestId(`clawdle-tool-${tool}`));
      const before = paper();
      // From the box's own line, where each of these tools would do something.
      pan(canvas, [26, 100], [66, 130]);
      expect(paper()).toMatchObject({ left: before.left + 40, top: before.top + 30 });
      expect(fireEvent.keyDown(editor, { key: " " })).toBe(false);
      expect(ground).toHaveStyle({ cursor: "grab" });
      fireEvent.pointerDown(canvas, { clientX: 66, clientY: 130, button: 0, pointerId: 1, pointerType: "mouse" });
      expect(canvas).toHaveStyle({ cursor: "grabbing" });
      fireEvent.pointerMove(canvas, { clientX: 26, clientY: 100, pointerId: 1, pointerType: "mouse" });
      fireEvent.pointerUp(canvas, { clientX: 26, clientY: 100, pointerId: 1, pointerType: "mouse" });
      fireEvent.keyUp(editor, { key: " " });
      expect(paper()).toMatchObject({ left: before.left, top: before.top });
      expect(canvas.style.cursor).not.toMatch(/grab/);
      expect(screen.queryByTestId("clawdle-text-input")).toBeNull();
      // Nothing was selected: there is nothing for Delete to take.
      fireEvent.keyDown(editor, { key: "Delete" });
    }
    await wait(20);
    expect(writes()).toEqual([]);
    expect(canvas).toHaveAttribute("data-objects", "1");
  });

  it("types a space in a text box, and presses a button reached from the keyboard", async () => {
    const { canvas, ground } = await openView();
    fireEvent.click(screen.getByTestId("clawdle-tool-text"));
    fireEvent.pointerDown(canvas, { clientX: 500, clientY: 400, button: 0, pointerId: 1, pointerType: "mouse" });
    const input = await screen.findByTestId("clawdle-text-input");
    expect(fireEvent.keyDown(input, { key: " " })).toBe(true);
    expect(fireEvent.keyDown(screen.getByTestId("clawdle-switcher"), { key: " " })).toBe(true);
    expect(ground.style.cursor).toBe("");
    const undo = screen.getByTestId("clawdle-tool-undo");
    // The pointer is over the page: Space is the hand, though Undo was pressed last.
    fireEvent.pointerMove(ground, { clientX: 500, clientY: 400, pointerId: 1, pointerType: "mouse" });
    expect(fireEvent.keyDown(undo, { key: " " })).toBe(false);
    fireEvent.keyUp(undo, { key: " " });
    fireEvent.keyDown(undo, { key: "Tab" });
    expect(fireEvent.keyDown(undo, { key: " " })).toBe(true);
  });

  it("presses the crop's own buttons with Space, though they float over the page", async () => {
    const picture: ClawdleObject = { id: "p1", type: "image", asset: `${"a".repeat(32)}.png`, rect: { x: 0, y: 0, width: 400, height: 300 } };
    const { ground } = await openView({ ...doc0, rev: 1, objects: [picture] });
    fireEvent.click(screen.getByTestId("clawdle-tool-crop"));
    const cancel = within(screen.getByTestId("clawdle-crop-panel")).getAllByRole("button").at(-1)!;
    fireEvent.pointerMove(ground, { clientX: 500, clientY: 400, pointerId: 1, pointerType: "mouse" });
    expect(fireEvent.keyDown(cancel, { key: " " })).toBe(true);
    expect(ground.style.cursor).toBe("");
  });

  it("ends a pan whose pointer is lost, or whose window is left", async () => {
    const { ground } = await openView();
    for (const end of [() => fireEvent.lostPointerCapture(ground, { pointerId: 9 }), () => fireEvent.blur(window)]) {
      fireEvent.pointerDown(ground, { clientX: 500, clientY: 400, button: 1, pointerId: 9, pointerType: "mouse" });
      fireEvent.pointerMove(ground, { clientX: 520, clientY: 400, pointerId: 9, pointerType: "mouse" });
      end();
      const there = paper();
      fireEvent.pointerMove(ground, { clientX: 900, clientY: 700, pointerId: 9, pointerType: "mouse" });
      expect(paper()).toEqual(there);
      expect(ground.style.cursor).toBe("");
    }
  });

  it("zooms with the wheel at the cursor, and keeps it from the browser", async () => {
    const { ground } = await openView();
    const was = paper();
    const point = { x: 400 - was.left, y: 300 - was.top };
    for (const init of [{ deltaY: -240 }, { deltaY: -60, ctrlKey: true }, { deltaY: -240 }]) {
      expect(fireEvent.wheel(ground, { clientX: 400, clientY: 300, ...init })).toBe(false);
    }
    const zoom = paper().width / 1600;
    expect(zoom).toBeGreaterThan(2);
    expect(Math.abs(paper().left + point.x * zoom - 400)).toBeLessThanOrEqual(0.5);
    expect(Math.abs(paper().top + point.y * zoom - 300)).toBeLessThanOrEqual(0.5);
    // At the end of the zoom it is still the browser's no more.
    plus(20);
    expect(level()).toBe("1000%");
    expect(screen.getByTestId("clawdle-zoom-in")).toHaveAttribute("aria-disabled", "true");
    expect(fireEvent.wheel(ground, { clientX: 400, clientY: 300, deltaY: -240 })).toBe(false);
    expect(level()).toBe("1000%");
    for (let i = 0; i < 20; i++) fireEvent.click(screen.getByTestId("clawdle-zoom-out"));
    expect(level()).toBe("10%");
    expect(screen.getByTestId("clawdle-zoom-out")).toHaveAttribute("aria-disabled", "true");
    fireEvent.click(screen.getByTestId("clawdle-zoom-reset"));
    expect(level()).toBe("100%");
  });

  it("keeps the page point under the cursor at the window's edge too, and brings that view back", async () => {
    const { ground } = await openView();
    // All but the page's last 64 px pushed off to the left.
    pan(ground, [1580, 516], [44, 516]);
    expect(paper()).toMatchObject({ left: -1520, width: 1600 });
    for (let i = 0; i < 6; i++) fireEvent.wheel(ground, { clientX: 16, clientY: 516, deltaY: 120 });
    const now = paper();
    expect(now.width).toBeLessThan(400);
    expect(now.left + now.width * (1536 / 1600)).toBeCloseTo(16, 3);
    cleanup();
    await openView();
    expect(paper()).toEqual(now);
  });

  it("makes a pinch of a second finger, and nothing of the stroke the first one began", async () => {
    const { canvas } = await openView({ ...doc0, rev: 1, objects: [box("b1")] });
    fireEvent.click(screen.getByTestId("clawdle-more"));
    fireEvent.click(screen.getByTestId("clawdle-tool-step"));
    for (const tool of ["step", "pen", "rect", "eraser", "text"]) {
      if (tool !== "step") fireEvent.click(screen.getByTestId(`clawdle-tool-${tool}`));
      fireEvent.click(screen.getByTestId("clawdle-zoom-fit"));
      fireEvent.pointerDown(canvas, finger(1, 300, 120));
      fireEvent.pointerMove(canvas, finger(1, 320, 130));
      fireEvent.pointerDown(canvas, finger(2, 520, 130));
      // Opened to twice as far, and carried 50 px down.
      fireEvent.pointerMove(canvas, finger(1, 220, 180));
      fireEvent.pointerMove(canvas, finger(2, 620, 180));
      expect(level(), tool).toBe("200%");
      // What lay between them, 404,114 on the page, still does.
      expect(paper()).toMatchObject({ left: 420 - 404 * 2, top: 180 - 114 * 2 });
      fireEvent.pointerUp(canvas, finger(2, 620, 180));
      // The finger that stays draws nothing.
      fireEvent.pointerMove(canvas, finger(1, 400, 300));
      fireEvent.pointerUp(canvas, finger(1, 400, 300));
      expect(screen.queryByTestId("clawdle-text-input"), tool).toBeNull();
    }
    await wait(20);
    expect(writes()).toEqual([]);

    // One finger draws as before.
    fireEvent.click(screen.getByTestId("clawdle-zoom-fit"));
    fireEvent.click(screen.getByTestId("clawdle-tool-rect"));
    fireEvent.pointerDown(canvas, finger(1, 116, 116));
    fireEvent.pointerMove(canvas, finger(1, 216, 166));
    fireEvent.pointerUp(canvas, finger(1, 216, 166));
    await waitFor(() => expect(posted).toHaveLength(1));
    expect(posted[0].body.ops).toMatchObject([{ op: "add", object: { type: "rect", rect: { x: 100, y: 100, width: 100, height: 50 } } }]);
  });

  it("stamps as a finger lifts, and leaves the selection and the crop a pinch found", async () => {
    const picture: ClawdleObject = { id: "p1", type: "image", asset: `${"a".repeat(32)}.png`, rect: { x: 0, y: 0, width: 400, height: 300 } };
    const { canvas } = await openView({ ...doc0, rev: 1, objects: [picture] });
    const pinch = () => {
      fireEvent.pointerDown(canvas, finger(1, 900, 700));
      fireEvent.pointerDown(canvas, finger(2, 1000, 700));
      fireEvent.pointerUp(canvas, finger(1, 900, 700));
      fireEvent.pointerUp(canvas, finger(2, 1000, 700));
    };
    fireEvent.click(screen.getByTestId("clawdle-tool-crop"));
    fireEvent.pointerDown(canvas, { clientX: 116, clientY: 116, button: 0, pointerId: 5, pointerType: "mouse" });
    fireEvent.pointerMove(canvas, { clientX: 316, clientY: 216, pointerId: 5 });
    fireEvent.pointerUp(canvas, { clientX: 316, clientY: 216, pointerId: 5 });
    pinch();
    expect(screen.getByTestId("clawdle-crop-panel")).toHaveTextContent("200 × 100");

    fireEvent.click(screen.getByTestId("clawdle-tool-select"));
    fireEvent.pointerDown(canvas, { clientX: 116, clientY: 116, button: 0, pointerId: 5, pointerType: "mouse" });
    fireEvent.pointerUp(canvas, { clientX: 116, clientY: 116, pointerId: 5 });
    pinch();
    fireEvent.keyDown(screen.getByTestId("clawdle-editor"), { key: "Delete" });
    await waitFor(() => expect(posted).toHaveLength(1));
    expect(posted[0].body.ops).toEqual([{ op: "remove", id: "p1" }]);

    fireEvent.click(screen.getByTestId("clawdle-more"));
    fireEvent.click(screen.getByTestId("clawdle-tool-step"));
    fireEvent.pointerDown(canvas, finger(1, 516, 416));
    await wait(0);
    expect(posted).toHaveLength(1);
    fireEvent.pointerUp(canvas, finger(1, 516, 416));
    await waitFor(() => expect(posted).toHaveLength(2));
    expect(posted[1].body.ops).toMatchObject([{ op: "add", object: { type: "step", at: { x: 500, y: 400 } } }]);
  });

  it("opens fitted and follows the window, until it is zoomed or moved; Fit to Screen follows it again", async () => {
    const resized: Array<() => void> = [];
    vi.stubGlobal("ResizeObserver", class { constructor(private readonly said: () => void) {} observe() { resized.push(() => this.said()); } unobserve() {} disconnect() {} });
    const resize = (width: number, height: number) => act(() => { area = { width, height }; resized.forEach((say) => say()); });
    const { ground } = await openView();
    expect(level()).toBe("100%");
    resize(832, 1032);
    expect(level()).toBe("50%");
    expect(paper()).toEqual({ left: 16, top: 266, width: 800, height: 500 });
    // A click of the wheel that moved nothing is no pan.
    fireEvent.pointerDown(ground, { clientX: 400, clientY: 400, button: 1, pointerId: 9, pointerType: "mouse" });
    fireEvent.pointerUp(ground, { clientX: 400, clientY: 400, pointerId: 9, pointerType: "mouse" });
    resize(1632, 1032);
    expect(level()).toBe("100%");

    plus(1);
    resize(832, 1032);
    expect(level()).toBe("150%");
    // The middle of the page is still in the middle of the window.
    expect(paper()).toMatchObject({ left: 416 - 1200, top: 516 - 750 });

    fireEvent.click(screen.getByTestId("clawdle-zoom-fit"));
    expect(level()).toBe("50%");
    resize(1632, 1032);
    expect(level()).toBe("100%");
    // And that is what is remembered.
    cleanup();
    await openView();
    resize(832, 1032);
    expect(level()).toBe("50%");
  });

  it("brings each canvas back at its own zoom and place, also after the window was closed", async () => {
    const open = async (id: string) => {
      const { ground } = await openView({ ...doc0, id });
      return ground;
    };
    plusAndPan(await open("c1"), 2, [60, -40]);
    const one = paper();
    expect(level()).toBe("200%");
    cleanup();
    const ground = await open("c2");
    expect(level()).toBe("100%");
    plusAndPan(ground, 1, [-30, 10]);
    const two = paper();
    cleanup();
    await open("c1");
    expect(level()).toBe("200%");
    expect(paper()).toEqual(one);
    cleanup();
    await open("c2");
    expect(level()).toBe("150%");
    expect(paper()).toEqual(two);
    expect(writes()).toEqual([]);

    function plusAndPan(on: HTMLElement, times: number, [x, y]: [number, number]) {
      plus(times);
      pan(on, [800, 500], [800 + x, 500 + y]);
    }
  });

  it("writes the view down once it rests, not at every step, and does without storage", async () => {
    const set = vi.spyOn(Storage.prototype, "setItem");
    const { ground } = await openView();
    for (let i = 0; i < 5; i++) fireEvent.wheel(ground, { clientX: 400, clientY: 300, deltaY: -40 });
    expect(set).not.toHaveBeenCalled();
    await waitFor(() => expect(set).toHaveBeenCalledTimes(1));
    cleanup();
    expect(set).toHaveBeenCalledTimes(1);

    set.mockImplementation(() => { throw new Error("full"); });
    vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => { throw new Error("blocked"); });
    await openView();
    expect(level()).toBe("100%");
    plus(1);
    cleanup();
  });

  it("paints into a canvas of the visible area's device pixels, once a frame, and only what is in view", async () => {
    vi.stubGlobal("devicePixelRatio", 2);
    const far: ClawdleObject = { ...box("far"), rect: { x: 1500, y: 900, width: 50, height: 50 } } as ClawdleObject;
    const mid: ClawdleObject = { ...box("mid"), rect: { x: 790, y: 490, width: 20, height: 20 } } as ClawdleObject;
    const { canvas, ground } = await openView({ ...doc0, rev: 1, objects: [far, mid] });
    await waitFor(() => expect(paints).toContain("strokeRect(1500,900,50,50)"));
    expect([canvas.width, canvas.height]).toEqual([3264, 2064]);
    plus(20);
    expect(level()).toBe("1000%");
    await wait(40);
    expect([canvas.width, canvas.height]).toEqual([3264, 2064]);
    paints = [];
    for (let i = 0; i < 6; i++) fireEvent.wheel(ground, { clientX: 816, clientY: 516, deltaY: 5 });
    await waitFor(() => expect(paints).toContain("strokeRect(790,490,20,20)"));
    expect(paints.filter((p) => p === "fillRect(0,0,1600,1000)")).toHaveLength(1);
    expect(paints).not.toContain("strokeRect(1500,900,50,50)");
  });

  it("stays on the page when someone else crops or undoes it", async () => {
    const { ground } = await openView({ ...doc0, rev: 1, objects: [box("b1")] });
    plus(4);
    pan(ground, [800, 500], [700, 450]);
    const was = paper();
    // A crop: what is left of the page does not move on screen.
    act(() => last().emit("op", frame(2, { op: "crop", rect: { x: 700, y: 400, width: 300, height: 200 } })));
    expect(paper()).toEqual({ left: was.left + 2800, top: was.top + 1600, width: 1200, height: 800 });
    expect(level()).toBe("400%");
    // A crop to a part that was not on screen: the page comes back to the middle of it.
    act(() => last().emit("op", frame(3, { op: "crop", rect: { x: 0, y: 0, width: 20, height: 20 } })));
    const now = paper();
    expect(now.left).toBeLessThanOrEqual(816);
    expect(now.left + now.width).toBeGreaterThanOrEqual(816);
    expect(now.top).toBeLessThanOrEqual(516);
    expect(now.top + now.height).toBeGreaterThanOrEqual(516);
  });

  it("keeps the page where it is on screen through a crop, and when the crop is refused", async () => {
    const picture: ClawdleObject = { id: "p1", type: "image", asset: `${"a".repeat(32)}.png`, rect: { x: 0, y: 0, width: 400, height: 300 } };
    const { canvas } = await at400({ ...doc0, rev: 1, objects: [picture] });
    const answer = fetchMock.getMockImplementation() as (url: string, init?: RequestInit) => unknown;
    let refuse = () => {};
    fetchMock.mockImplementation((url: string, init?: RequestInit) => (String(url).endsWith("/ops")
      ? new Promise((resolve) => { refuse = () => resolve(json({ error: "no", code: "refused" }, 409)); })
      : answer(url, init)));
    const was = paper();
    fireEvent.click(screen.getByTestId("clawdle-tool-crop"));
    fireEvent.pointerDown(canvas, { clientX: 616, clientY: 416, button: 0, pointerId: 1, pointerType: "mouse" });
    fireEvent.pointerMove(canvas, { clientX: 1016, clientY: 816, pointerId: 1 });
    fireEvent.pointerUp(canvas, { clientX: 1016, clientY: 816, pointerId: 1 });
    fireEvent.click(screen.getByTestId("clawdle-crop-apply"));
    await waitFor(() => expect(paper()).toEqual({ left: 616, top: 416, width: 400, height: 400 }));
    await act(async () => refuse());
    await waitFor(() => expect(paper()).toEqual(was));
  });
});

describe("the editor, with someone else drawing too", () => {
  it("moves an object by its geometry alone, so a colour changed meanwhile stays", async () => {
    const { canvas } = await openWindow({ ...doc0, rev: 1, objects: [box("b1")] });
    pageAtOrigin(canvas);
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
    pageAtOrigin(canvas);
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
    pageAtOrigin(canvas);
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
    pageAtOrigin(canvas);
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
