/**
 * TASK-3124: a frame the desktop cannot read gets its picture by the bridge,
 * in a fixed order — the frame's own complete picture, else the box's
 * rendering (POST /setup-api/screenshots/frame), else the frame's incomplete
 * picture, else nothing (the tile). Both halves of the message exchange are
 * held to their checks here: the desktop takes an answer only from that
 * frame's own window with the id it sent; the guest answers only its parent
 * or top window, from the page's own origin, with a well-formed id.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { askFrame, framePicture, renderOnBox } from "@/components/screenshot/frame-picture";
import { FRAME_BRIDGE_TIMEOUT_MS, FRAME_PICTURES_BUDGET_MS, FRAME_PICTURE_URL } from "@/lib/screenshot/frame-capture";
import { FRAME_CAPTURE_GUEST_SNIPPET } from "@/lib/screenshot/frame-capture-guest";
import { monotonicNow } from "@/lib/monotonic-clock";

/** A PNG header for a `w` × `h` picture, `tag` after it so two pictures differ. */
function png(w: number, h: number, tag: string): Blob {
  const head = new Uint8Array(24);
  head.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52]);
  new DataView(head.buffer).setUint32(16, w);
  new DataView(head.buffer).setUint32(20, h);
  return new Blob([head, tag], { type: "image/png" });
}

async function dataUrlOf(blob: Blob): Promise<string> {
  return new Promise((resolve) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result as string);
    reader.readAsDataURL(blob);
  });
}

const SIZE = { width: 640, height: 480 };
const fetchMock = vi.fn();
let frame: HTMLIFrameElement;
let asked: Array<{ id: string; width: number; height: number; dpr: number }>;

/** What the frame's guest does when asked: `reply(request)` → the message it posts, or nothing. */
function guest(reply: (req: { id: string }) => unknown | null, source: () => Window | null = () => frame.contentWindow) {
  vi.spyOn(frame.contentWindow!, "postMessage").mockImplementation(((message: { clawboxCapture: { id: string; width: number; height: number; dpr: number } }) => {
    asked.push(message.clawboxCapture);
    const data = reply(message.clawboxCapture);
    if (data === null) return;
    setTimeout(() => window.dispatchEvent(new MessageEvent("message", { data, source: source() })), 0);
  }) as never);
}

const answer = (id: string, picture: Blob, complete = true) => ({ clawboxCaptureResult: { id, ok: true, png: picture, complete } });
/** The route's answer as the page's fetch gives it (a Response built from a jsdom Blob would not stream). */
const routeAnswer = (body: Blob, type = "image/png", status = 200) => ({ ok: status < 300, status, headers: new Headers({ "Content-Type": type }), blob: async () => body });
const routePng = (picture: Blob) => routeAnswer(picture);

/** Run `work` to its end with the bridge's timeout elapsed on the way. */
async function pastTimeout<T>(work: Promise<T>): Promise<T> {
  await vi.advanceTimersByTimeAsync(FRAME_BRIDGE_TIMEOUT_MS + 10);
  return work;
}

beforeEach(() => {
  asked = [];
  fetchMock.mockReset();
  vi.stubGlobal("fetch", fetchMock);
  frame = document.createElement("iframe");
  frame.src = "/apps/dashboard/";
  document.body.appendChild(frame);
});

afterEach(() => {
  frame.remove();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("framePicture — the order", () => {
  it("1. takes the frame's own complete picture and never asks the box", async () => {
    const own = png(1280, 960, "own");
    guest((req) => answer(req.id, own));
    const picture = await framePicture(frame, SIZE, 2);
    expect(picture).toBe(await dataUrlOf(own));
    expect(asked).toHaveLength(1);
    expect(asked[0]).toMatchObject({ width: 640, height: 480, dpr: 2 });
    expect(asked[0].id).toMatch(/^[0-9a-f]{32}$/);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("2. asks the box for the frame's page when the frame does not answer", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    guest(() => null);
    const boxes = png(640, 480, "box");
    fetchMock.mockResolvedValue(routePng(boxes));
    const picture = await pastTimeout(framePicture(frame, SIZE, 1.5));
    expect(picture).toBe(await dataUrlOf(boxes));
    expect(fetchMock).toHaveBeenCalledOnce();
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe(FRAME_PICTURE_URL);
    expect(init.method).toBe("POST");
    expect(JSON.parse(init.body)).toEqual({ src: "/apps/dashboard/", width: 640, height: 480, dpr: 1.5 });
  });

  it("2. prefers the box's picture to the frame's incomplete one", async () => {
    guest((req) => answer(req.id, png(640, 480, "partial"), false));
    const boxes = png(640, 480, "box");
    fetchMock.mockResolvedValue(routePng(boxes));
    expect(await framePicture(frame, SIZE, 1)).toBe(await dataUrlOf(boxes));
  });

  it("3. falls back to the frame's incomplete picture when the box has none", async () => {
    const partial = png(640, 480, "partial");
    guest((req) => answer(req.id, partial, false));
    fetchMock.mockResolvedValue(routeAnswer(new Blob(['{"available":false}']), "application/json", 503));
    expect(await framePicture(frame, SIZE, 1)).toBe(await dataUrlOf(partial));
  });

  it("4. answers null — the tile — when neither has a picture", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    guest(() => null);
    fetchMock.mockRejectedValue(new TypeError("network"));
    expect(await pastTimeout(framePicture(frame, SIZE, 1))).toBeNull();
  });

  it("does not ask the PDF viewer (a plugin document runs no guest): straight to the box", async () => {
    const spy = vi.spyOn(frame.contentWindow!, "postMessage");
    frame.src = "/setup-api/files/Documents/report.pdf";
    const boxes = png(640, 480, "pdf");
    fetchMock.mockResolvedValue(routePng(boxes));
    expect(await framePicture(frame, SIZE, 1, true)).toBe(await dataUrlOf(boxes));
    expect(spy).not.toHaveBeenCalled();
    expect(JSON.parse(fetchMock.mock.calls[0][1].body).src).toBe("/setup-api/files/Documents/report.pdf");
  });

  it("asks nothing of a frame the desktop did not put there — a third party's page is the tile", async () => {
    const spy = vi.spyOn(frame.contentWindow!, "postMessage");
    for (const src of ["https://www.youtube.com/embed/abc", "/setup-api/kv", "about:blank"]) {
      frame.src = src;
      expect(await framePicture(frame, SIZE, 1)).toBeNull();
    }
    expect(spy).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("asks the box one frame at a time, so a frame's timeout never runs while it waits behind another", async () => {
    let answerFirst!: (value: unknown) => void;
    fetchMock.mockImplementationOnce(() => new Promise((resolve) => (answerFirst = resolve))).mockResolvedValue(routePng(png(640, 480, "second")));
    const first = renderOnBox("/setup-api/files/a.pdf", SIZE, 1);
    const second = renderOnBox("/setup-api/files/b.pdf", SIZE, 1);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(fetchMock).toHaveBeenCalledOnce();
    answerFirst(routePng(png(640, 480, "first")));
    expect(await first).toBeInstanceOf(Blob);
    expect(await second).toBeInstanceOf(Blob);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(JSON.parse(fetchMock.mock.calls[1][1].body).src).toBe("/setup-api/files/b.pdf");
  });

  it("keeps ONE budget for a whole capture: a frame still waiting for the box past it keeps its own picture, or the tile", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date", "performance"] });
    // The request's own timeout on the faked clock, so the budget can be watched run out.
    const timeouts: number[] = [];
    vi.spyOn(AbortSignal, "timeout").mockImplementation((ms: number) => {
      timeouts.push(ms);
      const gone = new AbortController();
      setTimeout(() => gone.abort(new DOMException("timed out", "TimeoutError")), ms);
      return gone.signal;
    });
    // The box takes 12 s for every picture, unless the request is given up first.
    fetchMock.mockImplementation(
      (_url: string, init: RequestInit) =>
        new Promise((resolve, reject) => {
          const timer = setTimeout(() => resolve(routePng(png(640, 480, "box"))), 12_000);
          init.signal?.addEventListener("abort", () => {
            clearTimeout(timer);
            reject(init.signal?.reason);
          });
        }),
    );
    const pdf = (name: string) => {
      const viewer = document.createElement("iframe");
      viewer.src = `/setup-api/files/Documents/${name}.pdf`;
      document.body.appendChild(viewer);
      return viewer;
    };
    const [first, second] = [pdf("a"), pdf("b")];
    const partial = png(640, 480, "partial");
    guest((req) => answer(req.id, partial, false));
    const deadline = monotonicNow() + FRAME_PICTURES_BUDGET_MS;
    const settled: string[] = [];
    const pictures = [framePicture(first, SIZE, 1, true, deadline), framePicture(second, SIZE, 1, true, deadline), framePicture(frame, SIZE, 1, false, deadline)].map((p, i) =>
      p.then((picture) => {
        settled.push(`frame ${i} at ${FRAME_PICTURES_BUDGET_MS - (deadline - monotonicNow())} ms`);
        return picture;
      }),
    );
    await vi.advanceTimersByTimeAsync(FRAME_PICTURES_BUDGET_MS + 50);
    await vi.advanceTimersByTimeAsync(1);
    expect(settled).toHaveLength(3);
    // The two still waiting for the box are answered when the budget runs out, not a moment later.
    expect(settled.filter((line) => !line.startsWith("frame 0")).sort()).toEqual([`frame 1 at ${FRAME_PICTURES_BUDGET_MS} ms`, `frame 2 at ${FRAME_PICTURES_BUDGET_MS} ms`]);
    const [a, b, c] = await Promise.all(pictures);
    expect(a).toBe(await dataUrlOf(png(640, 480, "box")));
    // The second asked the box with only what was left of the budget, and was given up at its end.
    expect(timeouts).toEqual([15_000, FRAME_PICTURES_BUDGET_MS - 12_000]);
    expect(b).toBeNull();
    // The third's turn came past the budget: the box was never asked, its own picture stands.
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(c).toBe(await dataUrlOf(partial));
    first.remove();
    second.remove();
  });

  it("keeps the budget on the monotonic clock: a step of the wall clock neither spends it nor stretches it", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date", "performance"] });
    fetchMock.mockImplementation(async () => routePng(png(640, 480, "box")));
    // The box has no battery-backed clock: time sync steps it forward a minute while a capture is waiting its turn.
    const stepped = renderOnBox("/setup-api/files/a.pdf", SIZE, 1);
    vi.setSystemTime(Date.now() + 60_000);
    expect(await stepped).not.toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    // Stepped back, the budget still ends when 20 s have really passed.
    const late = monotonicNow() + FRAME_PICTURES_BUDGET_MS;
    await vi.advanceTimersByTimeAsync(FRAME_PICTURES_BUDGET_MS);
    vi.setSystemTime(Date.now() - 120_000);
    expect(await renderOnBox("/setup-api/files/b.pdf", SIZE, 1, late)).toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("takes from the box only a PNG it can size, never JSON or an empty body", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    guest(() => null);
    fetchMock.mockResolvedValue(routeAnswer(new Blob(["<p>login</p>"]), "text/html"));
    expect(await pastTimeout(framePicture(frame, SIZE, 1))).toBeNull();
    guest(() => null);
    fetchMock.mockResolvedValue(routeAnswer(new Blob([])));
    expect(await pastTimeout(framePicture(frame, SIZE, 1))).toBeNull();
  });
});

describe("askFrame — what the desktop accepts as the frame's answer", () => {
  it("ignores an answer from any window but that frame's own, and one with another id", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const other = document.createElement("iframe");
    document.body.appendChild(other);
    // Another frame answering with the right id, and this frame with a wrong one.
    guest((req) => answer(req.id, png(10, 10, "spoof")), () => other.contentWindow);
    expect(await pastTimeout(askFrame(frame, SIZE, 1))).toBeNull();
    guest((req) => answer(`${req.id}0`, png(10, 10, "wrong id")));
    expect(await pastTimeout(askFrame(frame, SIZE, 1))).toBeNull();
    guest(() => answer("guess", png(10, 10, "guess")), () => window);
    expect(await pastTimeout(askFrame(frame, SIZE, 1))).toBeNull();
    other.remove();
  });

  it("takes ok:false or a non-Blob as no picture, at once", async () => {
    guest((req) => ({ clawboxCaptureResult: { id: req.id, ok: false, error: "no canvas" } }));
    expect(await askFrame(frame, SIZE, 1)).toBeNull();
    guest((req) => ({ clawboxCaptureResult: { id: req.id, ok: true, png: "data:image/png;base64,AAAA", complete: true } }));
    expect(await askFrame(frame, SIZE, 1)).toBeNull();
  });

  it("refuses a picture that claims more pixels than any frame has, without decoding it", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    for (const [w, h] of [[50_000, 50_000], [8_000, 8_000]]) {
      guest((req) => answer(req.id, png(w, h, "bomb")));
      fetchMock.mockResolvedValue(routeAnswer(new Blob([]), "application/json", 503));
      expect(await pastTimeout(framePicture(frame, SIZE, 1)), `${w}x${h}`).toBeNull();
    }
  });

  it("stops listening once answered", async () => {
    const remove = vi.spyOn(window, "removeEventListener");
    guest((req) => answer(req.id, png(10, 10, "x")));
    await askFrame(frame, SIZE, 1);
    expect(remove).toHaveBeenCalledWith("message", expect.any(Function));
  });
});

describe("the guest — whom it answers", () => {
  let replies: Array<{ id: string; ok: boolean; png?: unknown; complete?: boolean; error?: string }>;
  const onReply = (event: MessageEvent) => {
    const result = (event.data as { clawboxCaptureResult?: (typeof replies)[number] } | null)?.clawboxCaptureResult;
    if (result) replies.push(result);
  };
  const ask = (data: unknown, init: { origin?: string; source?: Window | null } = {}) =>
    window.dispatchEvent(new MessageEvent("message", { data, origin: init.origin ?? window.location.origin, source: init.source === undefined ? window : init.source }));
  const settle = () => new Promise((resolve) => setTimeout(resolve, 30));
  const ID = "0123456789abcdef";
  let drawn = "";

  beforeEach(() => {
    replies = [];
    window.addEventListener("message", onReply);
    // jsdom draws nothing: an SVG image that loads, a canvas that hands back a PNG.
    vi.stubGlobal(
      "Image",
      class {
        onload: (() => void) | null = null;
        onerror: (() => void) | null = null;
        set src(url: string) {
          drawn = decodeURIComponent(url.slice(url.indexOf(",") + 1));
          setTimeout(() => this.onload?.(), 0);
        }
      },
    );
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockImplementation(() => ({ drawImage: () => {} }) as never);
    vi.spyOn(HTMLCanvasElement.prototype, "toBlob").mockImplementation(function (cb: BlobCallback) {
      cb(png(4, 4, "guest"));
    });
    // Once per window, as on a real page (the guest refuses a second copy of itself).
    if (!(window as { __clawboxCaptureGuest?: boolean }).__clawboxCaptureGuest) new Function(FRAME_CAPTURE_GUEST_SNIPPET.slice(8, -9))();
    document.body.insertAdjacentHTML("beforeend", '<main id="g"><h1>Dashboard</h1><input value="typed"></main>');
  });

  afterEach(() => {
    window.removeEventListener("message", onReply);
    document.getElementById("g")?.remove();
  });

  // TASK-4062: what the desktop asks before it closes the window.
  it("says yes or no to whether a field typed in holds words, and never the words", async () => {
    const words = async (message: unknown = { clawboxHoldsWords: { id: ID } }) => {
      const heard: unknown[] = [];
      const hear = (event: MessageEvent) => { if (event.data?.clawboxHoldsWordsResult) heard.push(event.data); };
      window.addEventListener("message", hear);
      ask(message);
      await settle();
      window.removeEventListener("message", hear);
      return heard;
    };
    const page = document.getElementById("g")!;
    page.insertAdjacentHTML("beforeend", '<textarea id="letter"></textarea><input type="search" id="search"><div id="note" contenteditable="true"></div><div id="plain" contenteditable="plaintext-only"></div>');
    const type = (id: string, value: string) => {
      const box = document.getElementById(id)!;
      if ("value" in box) (box as HTMLInputElement).value = value; else box.textContent = value;
      box.dispatchEvent(new Event("input", { bubbles: true, composed: true }));
    };
    const no = [{ clawboxHoldsWordsResult: { id: ID, held: false } }];
    const yes = [{ clawboxHoldsWordsResult: { id: ID, held: true } }];
    // What the app put there itself, and a search, are nobody's work.
    expect(await words()).toEqual(no);
    type("search", "invoice");
    expect(await words()).toEqual(no);
    type("letter", "Dear Maria");
    expect(await words()).toEqual(yes);
    type("letter", " ");
    expect(await words()).toEqual(no);
    type("note", "half a letter");
    expect(await words()).toEqual(yes);
    document.getElementById("note")!.remove();
    expect(await words()).toEqual(no);
    type("plain", "half a letter");
    expect(await words()).toEqual(yes);
    type("plain", "");
    expect(await words()).toEqual(no);
    expect(await words({ clawboxHoldsWords: { id: "short" } })).toEqual([]);
  });

  it("answers its parent, from its own origin, with its picture and the id it was given", async () => {
    ask({ clawboxCapture: { id: ID, width: 640, height: 480, dpr: 2 } });
    await settle();
    expect(replies).toHaveLength(1);
    expect(replies[0]).toMatchObject({ id: ID, ok: true, complete: true });
    expect(replies[0].png).toBeInstanceOf(Blob);
  });

  it("draws a canvas at its live size even inline — script is off in the picture, so a canvas there has no size of its own", async () => {
    vi.spyOn(HTMLCanvasElement.prototype, "toDataURL").mockReturnValue("data:image/png;base64,CHART");
    document.getElementById("g")!.insertAdjacentHTML("beforeend", '<canvas id="chart" width="460" height="200" style="width:460px;height:200px"></canvas>');
    ask({ clawboxCapture: { id: ID, width: 640, height: 480, dpr: 1 } });
    await settle();
    expect(replies[0]).toMatchObject({ id: ID, ok: true });
    const canvas = /<canvas[^>]*id="chart"[^>]*>/.exec(drawn)?.[0] ?? "";
    expect(canvas).toContain("display:inline-block !important");
    expect(canvas).toContain("width:460px !important");
    expect(canvas).toContain("height:200px !important");
    expect(canvas).toContain("data:image/png;base64,CHART");
  });

  it("says its picture is incomplete when an open shadow root on screen was left out", async () => {
    const g = document.getElementById("g")!;
    g.insertAdjacentHTML("beforeend", '<div id="report"></div><div id="tiny"></div>');
    for (const id of ["report", "tiny"]) document.getElementById(id)!.attachShadow({ mode: "open" }).innerHTML = "<p>Q3 report</p>";
    // Off screen (jsdom's zero box), a shadow host costs the picture nothing.
    ask({ clawboxCapture: { id: ID, width: 640, height: 480, dpr: 1 } });
    await settle();
    expect(replies[0]).toMatchObject({ id: ID, ok: true, complete: true });
    vi.spyOn(document.getElementById("report")!, "getBoundingClientRect").mockReturnValue({ x: 0, y: 0, left: 0, top: 0, right: 400, bottom: 300, width: 400, height: 300, toJSON: () => ({}) });
    ask({ clawboxCapture: { id: ID, width: 640, height: 480, dpr: 1 } });
    await settle();
    expect(replies[1]).toMatchObject({ id: ID, ok: true, complete: false });
  });

  it("says so too when the host has no box of its own (display: contents) and only what its shadow root holds is drawn", async () => {
    document.getElementById("g")!.insertAdjacentHTML("beforeend", '<div id="flat" style="display:contents"></div>');
    const root = document.getElementById("flat")!.attachShadow({ mode: "open" });
    root.innerHTML = "<p>Q3 report</p>";
    const zero = { x: 0, y: 0, left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0, toJSON: () => ({}) };
    // jsdom lays nothing out and has no Range#getBoundingClientRect: the root's content gets the box a browser gives it.
    Object.defineProperty(Range.prototype, "getBoundingClientRect", {
      configurable: true,
      value(this: Range) {
        return this.startContainer === root ? { ...zero, right: 400, bottom: 300, width: 400, height: 300 } : zero;
      },
    });
    try {
      ask({ clawboxCapture: { id: ID, width: 640, height: 480, dpr: 1 } });
      await settle();
      expect(replies[0]).toMatchObject({ id: ID, ok: true, complete: false });
    } finally {
      delete (Range.prototype as { getBoundingClientRect?: unknown }).getBoundingClientRect;
    }
  });

  it("says so however little the shadow root draws: one 12 px line under a host with no box is still left out", async () => {
    document.getElementById("g")!.insertAdjacentHTML("beforeend", '<div id="line" style="display:contents"></div>');
    const root = document.getElementById("line")!.attachShadow({ mode: "open" });
    root.innerHTML = "<small>Q3 total: 4 120</small>";
    const zero = { x: 0, y: 0, left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0, toJSON: () => ({}) };
    let box = { ...zero, left: 5000, right: 5120, bottom: 12, width: 120, height: 12 };
    Object.defineProperty(Range.prototype, "getBoundingClientRect", {
      configurable: true,
      value(this: Range) {
        return this.startContainer === root ? box : zero;
      },
    });
    try {
      // Drawn, but far past the right edge of the page: nothing of it is in the picture.
      ask({ clawboxCapture: { id: ID, width: 640, height: 480, dpr: 1 } });
      await settle();
      expect(replies[0]).toMatchObject({ id: ID, ok: true, complete: true });
      box = { ...zero, right: 120, bottom: 12, width: 120, height: 12 };
      ask({ clawboxCapture: { id: ID, width: 640, height: 480, dpr: 1 } });
      await settle();
      expect(replies[1]).toMatchObject({ id: ID, ok: true, complete: false });
    } finally {
      delete (Range.prototype as { getBoundingClientRect?: unknown }).getBoundingClientRect;
    }
  });

  it("draws a style element's rules as they are now: its text only while it still says the same", async () => {
    document.getElementById("g")!.insertAdjacentHTML("beforeend", '<style id="kept">.kept{color:red}/* as written */</style><style id="edited">.edited{display:none}</style>');
    ((document.getElementById("edited") as HTMLStyleElement).sheet!.cssRules[0] as CSSStyleRule).style.display = "block";
    ask({ clawboxCapture: { id: ID, width: 640, height: 480, dpr: 1 } });
    await settle();
    expect(replies[0]).toMatchObject({ id: ID, ok: true });
    expect(drawn).toContain(".kept{color:red}/* as written */");
    expect(drawn).toContain(".edited { display: block; }");
    expect(drawn).not.toContain("display:none");
    document.getElementById("kept")?.remove();
    document.getElementById("edited")?.remove();
  });

  it("says so when it cannot draw, rather than staying silent", async () => {
    vi.mocked(HTMLCanvasElement.prototype.getContext).mockImplementation(() => null);
    ask({ clawboxCapture: { id: ID, width: 640, height: 480, dpr: 1 } });
    await settle();
    expect(replies).toEqual([{ id: ID, ok: false, error: "no canvas" }]);
  });

  it("answers nobody else: another origin, another window, no window, a bad id, another message", async () => {
    const other = document.createElement("iframe");
    document.body.appendChild(other);
    ask({ clawboxCapture: { id: ID, width: 1, height: 1, dpr: 1 } }, { origin: "http://evil.example" });
    ask({ clawboxCapture: { id: ID, width: 1, height: 1, dpr: 1 } }, { origin: "null" });
    ask({ clawboxCapture: { id: ID, width: 1, height: 1, dpr: 1 } }, { source: other.contentWindow });
    ask({ clawboxCapture: { id: ID, width: 1, height: 1, dpr: 1 } }, { source: null });
    for (const id of ["short", 12345678901, "has spaces in it", "x".repeat(129), null]) {
      ask({ clawboxCapture: { id, width: 1, height: 1, dpr: 1 } });
    }
    ask({ clawboxKv: { id: ID, op: "get" } });
    ask("clawboxCapture");
    await settle();
    expect(replies).toEqual([]);
    other.remove();
  });
});
