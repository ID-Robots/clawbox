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
import { act, fireEvent, render, screen, waitFor, within } from "@/tests/helpers/test-utils";
import ClawdleApp from "@/components/ClawdleApp";
import { drawnSoFar } from "@/components/clawdle/draw-in";
import { apps } from "@/lib/desktop-apps";
import { blankDoc, type AppliedOp, type ClawdleDoc, type ClawdleObject } from "@/lib/clawdle/model";
import { CLAWDLE_TOOLS } from "@/lib/clawdle/tools";
import { OPEN_APP_EVENT, type OpenAppDetail } from "@/lib/ui-events";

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
    expect(apps[apps.length - 1].id).toBe("clawdle");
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
});
