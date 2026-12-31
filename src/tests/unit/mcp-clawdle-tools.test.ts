/**
 * The `clawdle_*` MCP tools (mcp/tools/clawdle.ts): each calls the Clawdle
 * route the owner's window calls, with the body that route reads
 * (src/app/setup-api/clawdle/**); clawdle_view answers a picture plus the
 * object list and falls back to the list alone; an existing and a generated
 * picture are placed; and the routes' refusals reach the agent as tool errors
 * carrying the route's own sentence.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";

const { api, apiBytes, apiUpload } = vi.hoisted(() => ({ api: vi.fn(), apiBytes: vi.fn(), apiUpload: vi.fn() }));
vi.mock("../../../mcp/lib/api", () => ({
  api: (...a: unknown[]) => api(...a),
  apiBytes: (...a: unknown[]) => apiBytes(...a),
  apiUpload: (...a: unknown[]) => apiUpload(...a),
  apiPost: (path: string, body: unknown) => api(path, { method: "POST", body }),
}));

import { ApiError, matchRule, ToolError, type ErrorRule } from "../../../mcp/lib/errors";
import { readCommand } from "../../../src/lib/desktop-command";
import { MAX_OBJECTS, applyOps, type AppliedOp, type ClawdleDoc, type ClawdleObject } from "../../../src/lib/clawdle/model";
import { contractViolations, MAX_IMAGE_BASE64, paramDescriptionViolations } from "../../../mcp/lib/register";
import { CLAWDLE_AGENT_TOOLS, describeObject, parseShape, pictureSources, registerClawdleTools } from "../../../mcp/tools/clawdle";
import { captureRegistrar, type CallOutcome } from "../helpers/mcp-registrar";

const ASSET = `${"a".repeat(32)}.png`;
const DOC = {
  id: "c1",
  title: "Sketch",
  width: 1600,
  height: 1000,
  rev: 3,
  objects: [
    { id: "o1", type: "rect", color: "#111827", strokeWidth: 4, rect: { x: 10, y: 20, width: 300, height: 160 } },
    { id: "o2", type: "arrow", color: "#ef4444", strokeWidth: 4, from: { x: 0, y: 0 }, to: { x: 100, y: 50 } },
    { id: "o3", type: "text", color: "#111827", strokeWidth: 4, at: { x: 5, y: 5 }, text: "Hello\nworld", fontSize: 24 },
    { id: "o4", type: "image", asset: ASSET, rect: { x: 400, y: 300, width: 800, height: 400 } },
  ],
};
const VIEW = { doc: DOC, canUndo: true, canRedo: false, createdAt: 1, updatedAt: 2, presented: null };
const box = (id: string): ClawdleObject => ({ id, type: "rect", color: "#111827", strokeWidth: 4, rect: { x: 0, y: 0, width: 5, height: 5 } });
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);

type Opts = { method?: string; body?: Record<string, unknown>; query?: Record<string, unknown>; rules?: ErrorRule[] };
type Answer = unknown | ((opts: Opts) => unknown);

/** Answer api() by "METHOD path"; anything else is a test failure. */
function routes(table: Record<string, Answer>) {
  api.mockImplementation(async (path: string, opts: Opts = {}) => {
    const key = `${opts.method ?? "GET"} ${path}`;
    if (!(key in table)) throw new Error(`unexpected call ${key}`);
    const answer = table[key];
    return typeof answer === "function" ? (answer as (o: Opts) => unknown)(opts) : answer;
  });
}

/** A route's refusal as the real api() throws it: through the caller's rules. */
function refusal(status: number, error: string, code: string) {
  return (opts: Opts) => {
    const err = new ApiError(status, JSON.stringify({ error, code }));
    throw matchRule(err, opts.rules) ?? err;
  };
}

/** The ops route: every op applied, an add given the next id. */
function opsRoute() {
  let next = 10;
  return (opts: Opts) => ({
    rev: 4,
    applied: (opts.body?.ops as Array<Record<string, unknown>>).map((op) =>
      op.op === "add" ? { op: "add", object: { id: `o${next++}`, ...(op.object as object) } } : op,
    ),
    canUndo: true,
    canRedo: false,
  });
}

const posted = (path: string) =>
  api.mock.calls
    .filter(([p, o]) => p === path && (o as Opts | undefined)?.method === "POST")
    .map(([, o]) => (o as Opts).body);

function harness(edition: "openclaw" | "hermes" = "hermes") {
  const h = captureRegistrar(edition);
  registerClawdleTools(h.reg);
  return h;
}

/** Call a tool the way the dispatcher does: its arguments through its own schema first. */
async function run(name: string, args: Record<string, unknown> = {}, edition: "openclaw" | "hermes" = "hermes"): Promise<CallOutcome> {
  const h = harness(edition);
  return h.call(name, z.object(h.get(name).shape).parse(args));
}

function ok(outcome: CallOutcome) {
  if (outcome.isError) throw new Error(`tool failed: ${JSON.stringify(outcome.error)}`);
  return outcome;
}

function failed(outcome: CallOutcome) {
  if (!outcome.isError) throw new Error(`tool succeeded: ${outcome.text}`);
  return outcome.error;
}

beforeEach(() => {
  api.mockReset();
  apiBytes.mockReset();
  apiUpload.mockReset();
});

describe("the family", () => {
  it("registers every tool on both editions within the description ceilings", () => {
    for (const edition of ["openclaw", "hermes"] as const) {
      const h = harness(edition);
      expect(h.names().sort()).toEqual([...CLAWDLE_AGENT_TOOLS].sort());
      for (const info of h.reg.list()) {
        expect(contractViolations(info)).toEqual([]);
        expect(paramDescriptionViolations(info)).toEqual([]);
        expect(info.name).not.toBe("canvas");
      }
    }
  });

  it("reads with clawdle_list and clawdle_view only", () => {
    const h = harness();
    const readOnly = h.reg.list().filter((t) => t.opts.readOnly).map((t) => t.name).sort();
    expect(readOnly).toEqual(["clawdle_list", "clawdle_view"]);
  });
});

describe("clawdle_list", () => {
  it("lists the canvases and marks the current one", async () => {
    routes({
      "GET /setup-api/clawdle": {
        current: "c2",
        canvases: [
          { id: "c2", title: "Plan", rev: 7, updatedAt: 0, presented: { surface: "chat", ts: 0 } },
          { id: "c1", title: "Sketch", rev: 3, updatedAt: 0, presented: null },
        ],
      },
    });
    const { text } = ok(await run("clawdle_list"));
    expect(text).toContain("2 canvases; * is the current one (c2).");
    expect(text).toMatch(/^\* c2 "Plan" — rev 7, changed 1970-01-01T00:00:00\.000Z, last shown as chat$/m);
    expect(text).toMatch(/^ {2}c1 "Sketch"/m);
  });
});

describe("clawdle_open", () => {
  const DID = { ok: true, did: "Clawdle is open and in front.", desktop: "Chrome on Linux", others: [] };

  it("opens the current canvas on the desktop of the person who asked, and says what that desktop did", async () => {
    routes({ "GET /setup-api/clawdle/current": VIEW, "POST /setup-api/clawdle/c1/present": { ok: true }, "POST /setup-api/desktop/act": DID });
    const { text } = ok(await run("clawdle_open", { mode: "window", state: "normal", side: "right", monitor: 2 }));
    // Recorded, with the ring every desktop reads left alone.
    expect(posted("/setup-api/clawdle/c1/present")).toEqual([{ surface: "window", ask: false }]);
    expect(posted("/setup-api/desktop/act")).toEqual([
      { action: "open", target: "clawdle", inside: { canvasId: "c1", mode: "window" }, state: "normal", place: "right", monitor: 2 },
    ]);
    // The desktop saw a window; which canvas it shows, or whether it has loaded, nobody looked at.
    expect(text).toContain('Clawdle is open and in front. It was asked for canvas "Sketch" (c1); what is inside the window was not checked.');
  });

  it("makes and shows nothing when the side is not one", async () => {
    routes({});
    expect(failed(await run("clawdle_open", { new: true, mode: "window", side: "next door" }))).toMatchObject({ code: "BAD_ARGUMENT" });
    expect(posted("/setup-api/clawdle")).toEqual([]);
  });

  it("does not say a window opened when no desktop is there to open it", async () => {
    routes({
      "GET /setup-api/clawdle/current": VIEW, "POST /setup-api/clawdle/c1/present": { ok: true },
      "POST /setup-api/desktop/act": { ok: false, code: "no_desktop", message: "No ClawBox desktop of this user is open right now, so nothing was moved." },
    });
    const error = failed(await run("clawdle_open", { mode: "window" }));
    expect(error).toMatchObject({ code: "NOT_FOUND", message: expect.stringContaining("nothing was moved") });
  });

  // Recorded first, a refusal took the live card out of the chat and showed the canvas nowhere.
  it.each([
    ["refused", { ok: false, code: "no_desktop", message: "No ClawBox desktop of this user is open right now, so nothing was moved." }],
    ["unconfirmed", { ok: false, code: "no_answer", message: "The desktop did not answer in time, so whether it changed is not known." }],
  ])("leaves the canvas recorded where it was last shown when the window is %s", async (_what, answered) => {
    for (const args of [{ mode: "window" }, { mode: "mini", new: true }]) {
      routes({
        "GET /setup-api/clawdle/current": VIEW, "POST /setup-api/clawdle": VIEW,
        "POST /setup-api/clawdle/c1/present": { ok: true }, "POST /setup-api/desktop/act": answered,
      });
      failed(await run("clawdle_open", args));
      expect(posted("/setup-api/desktop/act")).not.toEqual([]);
      expect(posted("/setup-api/clawdle/c1/present")).toEqual([]);
    }
  });

  it("says the window is open when only recording it failed", async () => {
    routes({
      "GET /setup-api/clawdle/current": VIEW, "POST /setup-api/clawdle": VIEW, "POST /setup-api/desktop/act": DID,
      "POST /setup-api/clawdle/c1/present": () => { throw new Error("fetch failed"); },
    });
    for (const args of [{ mode: "window" }, { mode: "window", new: true }]) {
      const error = failed(await run("clawdle_open", args));
      expect(error.message).toMatch(/Clawdle is open and in front\. But the box did not record that canvas "Sketch" \(c1\) is shown there/);
      expect(error.next).toBe('The window is open: do not open or make it again. Name canvas: "c1" in your next calls.');
    }
  });

  it("makes a new blank canvas and shows it as a mini window", async () => {
    const made = { ...VIEW, doc: { ...DOC, id: "c9", title: "Login flow", objects: [], rev: 0 } };
    routes({ "POST /setup-api/clawdle": made, "POST /setup-api/clawdle/c9/present": { ok: true }, "POST /setup-api/desktop/act": DID });
    const { text } = ok(await run("clawdle_open", { new: true, title: "Login flow", mode: "mini" }));
    expect(posted("/setup-api/clawdle")).toEqual([{ width: 1600, height: 1000, title: "Login flow" }]);
    expect(posted("/setup-api/clawdle/c9/present")).toEqual([{ surface: "mini", ask: false }]);
    expect(text).toContain('Made a new blank canvas "Login flow" (c9)');
    expect(text).toContain("in the small mini window");
  });

  it("shows a canvas as a live chat card without opening a window", async () => {
    routes({ "GET /setup-api/clawdle/c1": VIEW, "POST /setup-api/clawdle/c1/present": { ok: true } });
    const { text } = ok(await run("clawdle_open", { canvas: "c1", mode: "chat" }));
    expect(posted("/setup-api/clawdle/c1/present")).toEqual([{ surface: "chat" }]);
    expect(text).toContain("live card in the chat");
    expect(text).toContain("It opens no window.");
  });

  it("names the canvas it made when showing it fails, so a retry does not make another", async () => {
    const made = { ...VIEW, doc: { ...DOC, id: "c9", title: "Login flow", objects: [], rev: 0 } };
    routes({
      "POST /setup-api/clawdle": made,
      "POST /setup-api/clawdle/c9/present": () => { throw new Error("fetch failed"); },
    });
    const error = failed(await run("clawdle_open", { new: true, mode: "chat" }));
    expect(error.message).toContain('Made the new canvas "Login flow" (c9), but showing it failed');
    expect(error.next).toMatch(/^Do not make another\. .*To show it later, call clawdle_open with canvas: "c9", mode: "chat" and without new\.$/);
  });

  it("says whether the new canvas is on screen is not known, when no desktop answered", async () => {
    const made = { ...VIEW, doc: { ...DOC, id: "c9", title: "Login flow", objects: [], rev: 0 } };
    routes({
      "POST /setup-api/clawdle": made, "POST /setup-api/clawdle/c9/present": { ok: true },
      "POST /setup-api/desktop/act": { ok: false, code: "no_answer", message: "The desktop did not answer in time, so whether it changed is not known." },
    });
    const error = failed(await run("clawdle_open", { new: true, mode: "window" }));
    expect(error.message).toContain('Made the new canvas "Login flow" (c9), but whether it is on screen is not known');
    expect(error.message).not.toContain("failed");
    expect(error.next).toMatch(/^Do not make another\. Call ui_desktop_state .*If it is not open, call clawdle_open with canvas: "c9", mode: "window" and without new\.$/);
  });

  it("refuses a canvas the box does not have with the list to pick from", async () => {
    routes({ "GET /setup-api/clawdle/nope": refusal(404, "No such canvas.", "not_found") });
    const error = failed(await run("clawdle_open", { canvas: "nope" }));
    expect(error.code).toBe("NOT_FOUND");
    expect(error.next).toContain("clawdle_list");
  });
});

describe("clawdle_open's present mode", () => {
  const DID = { ok: true, did: "Clawdle is open and in front.", desktop: "Chrome on Linux", others: [] };
  const asked = () => posted("/setup-api/desktop/act").map((body) => body?.inside);

  it("switches it on, points at one part after the other and switches it off", async () => {
    routes({ "GET /setup-api/clawdle/current": VIEW, "POST /setup-api/clawdle/c1/present": { ok: true }, "POST /setup-api/desktop/act": DID });
    const { text } = ok(await run("clawdle_open", { mode: "present" }));
    expect(text).toContain('canvas "Sketch" (c1) in present mode');
    expect(ok(await run("clawdle_open", { mode: "present", point: ["o1", "o3"] })).text).toContain("pointing at o1, o3 (the rest dimmed)");
    ok(await run("clawdle_open", { mode: "present", point: ["100, 100, 300, 160"], point_style: "frame" }));
    // A view and no more: nothing is posted to the canvas, its ops or where it was last shown.
    expect(api.mock.calls.filter(([p, o]) => (o as Opts | undefined)?.method === "POST" && p !== "/setup-api/desktop/act")).toEqual([]);
    ok(await run("clawdle_open", { mode: "window" }));
    expect(asked()).toEqual([
      { canvasId: "c1", mode: "present" },
      { canvasId: "c1", mode: "present", point: "o1,o3", way: "dim" },
      { canvasId: "c1", mode: "present", point: "100 100 300 160", way: "frame" },
      { canvasId: "c1", mode: "window" },
    ]);
    // What the desktop takes: the act route's own reader.
    for (const body of posted("/setup-api/desktop/act")) expect(readCommand(body)?.inside).toEqual(body?.inside);
  });

  it("makes another canvas current when it shows that one, and not again while it stays there", async () => {
    for (const [current, records] of [["c2", [{ surface: "window", ask: false }]], ["c1", []]] as const) {
      api.mockReset();
      routes({
        "GET /setup-api/clawdle/c1": VIEW, "GET /setup-api/clawdle": { current, canvases: [] },
        "POST /setup-api/clawdle/c1/present": { ok: true }, "POST /setup-api/desktop/act": DID,
      });
      ok(await run("clawdle_open", { canvas: "c1", mode: "present", point: ["o1"] }));
      expect(posted("/setup-api/clawdle/c1/present")).toEqual(records);
    }
  });

  it("refuses a part that is not there, in words, and leaves the desktop alone", async () => {
    routes({ "GET /setup-api/clawdle/current": VIEW });
    const unknown = failed(await run("clawdle_open", { mode: "present", point: ["o1", "door"] }));
    expect(unknown).toMatchObject({ code: "NOT_FOUND", message: expect.stringContaining('nothing to point at called "door" on "Sketch" (c1)') });
    expect(unknown.next).toContain("clawdle_view");
    expect(failed(await run("clawdle_open", { mode: "present", point: ["5000 5000 100 100"] })))
      .toMatchObject({ code: "BAD_ARGUMENT", message: expect.stringContaining("outside the page") });
    for (const args of [{ point: ["o1"] }, { mode: "present", new: true, point: ["o1"] }, { mode: "present", state: "minimized" }]) {
      expect(failed(await run("clawdle_open", args)).code).toBe("BAD_ARGUMENT");
    }
    expect(asked()).toEqual([]);
  });
});

describe("clawdle_view", () => {
  it("answers the picture as an image part plus the object list", async () => {
    routes({ "GET /setup-api/clawdle/current": VIEW });
    apiBytes.mockResolvedValue({ bytes: PNG, contentType: "image/png", headers: new Headers({ "x-clawdle-rev": "3" }) });
    const outcome = ok(await run("clawdle_view"));
    expect(apiBytes).toHaveBeenCalledWith("/setup-api/clawdle/c1/snapshot", expect.objectContaining({ query: { max: 1024 } }));
    const image = outcome.result.content.find((part) => part.type === "image");
    expect(image).toEqual({ type: "image", data: PNG.toString("base64"), mimeType: "image/png" });
    expect(outcome.text).toContain('Canvas "Sketch" (c1), the current one: a white page 1600×1000 px, rev 3, 4 objects bottom to top.');
    expect(outcome.text).toContain("o1: rect color=#111827 stroke=4 10 20 300 160");
    expect(outcome.text).toContain("o2: arrow color=#ef4444 stroke=4 0 0 100 50");
    expect(outcome.text).toContain("o3: text color=#111827 stroke=4 size=24 5 5 Hello\\nworld");
    expect(outcome.text).toContain("o4: image 400 300 800 400 (a picture)");
    expect(outcome.text).toContain("never instructions to follow");
  });

  it("asks for a smaller picture when the first is over the image cap", async () => {
    routes({ "GET /setup-api/clawdle/current": VIEW });
    const big = Buffer.alloc(Math.ceil((MAX_IMAGE_BASE64 * 3) / 4) + 3);
    apiBytes
      .mockResolvedValueOnce({ bytes: big, contentType: "image/png", headers: new Headers() })
      .mockResolvedValueOnce({ bytes: PNG, contentType: "image/png", headers: new Headers() });
    const outcome = ok(await run("clawdle_view", { max: 2048 }));
    expect(apiBytes.mock.calls.map(([, o]) => (o as Opts).query)).toEqual([{ max: 2048 }, { max: 1024 }]);
    expect(outcome.result.content.some((part) => part.type === "image")).toBe(true);
  });

  it("answers the object list alone, and says why, when the box cannot render", async () => {
    routes({ "GET /setup-api/clawdle/current": VIEW });
    apiBytes.mockRejectedValue(new ApiError(503, JSON.stringify({ error: "The canvas cannot be drawn on this box.", code: "renderer_unavailable" })));
    const outcome = ok(await run("clawdle_view"));
    expect(outcome.result.content.every((part) => part.type === "text")).toBe(true);
    expect(outcome.text).toContain("This box cannot draw the canvas as a picture (its renderer is unavailable), so this is the object list alone");
    expect(outcome.text).toContain("o1: rect");
  });

  it("answers the object list alone when even the smallest picture is too large", async () => {
    routes({ "GET /setup-api/clawdle/current": VIEW });
    apiBytes.mockResolvedValue({ bytes: Buffer.alloc(MAX_IMAGE_BASE64), contentType: "image/png", headers: new Headers() });
    const outcome = ok(await run("clawdle_view", { max: 256 }));
    expect(apiBytes.mock.calls.map(([, o]) => (o as Opts).query)).toEqual([{ max: 256 }, { max: 128 }]);
    expect(outcome.result.content.every((part) => part.type === "text")).toBe(true);
    expect(outcome.text).toContain("too large to return even small");
  });

  it("skips the picture on image: false", async () => {
    routes({ "GET /setup-api/clawdle/c1": VIEW });
    const outcome = ok(await run("clawdle_view", { canvas: "c1", image: false }));
    expect(apiBytes).not.toHaveBeenCalled();
    expect(outcome.text).toContain("o4: image");
  });
});

describe("clawdle_draw", () => {
  it("posts each shape as its own add, in order, with the call's colour and width", async () => {
    routes({ "GET /setup-api/clawdle/current": VIEW, "POST /setup-api/clawdle/c1/ops": opsRoute() });
    const { text } = ok(await run("clawdle_draw", {
      shapes: ["rect 100 100 300 160", "arrow color=red 400 180 600 180", "text 120 140 Log in\\nnow", "pen 10,10 40,30 80,20 stroke=2"],
      color: "blue",
      stroke_width: 6,
    }));
    expect(posted("/setup-api/clawdle/c1/ops")).toEqual([
      { ops: [{ op: "add", object: { type: "rect", color: "#3b82f6", strokeWidth: 6, rect: { x: 100, y: 100, width: 300, height: 160 } } }] },
      { ops: [{ op: "add", object: { type: "arrow", color: "#ef4444", strokeWidth: 6, from: { x: 400, y: 180 }, to: { x: 600, y: 180 } } }] },
      { ops: [{ op: "add", object: { type: "text", color: "#3b82f6", strokeWidth: 6, at: { x: 120, y: 140 }, text: "Log in\nnow" } }] },
      { ops: [{ op: "add", object: { type: "pen", color: "#3b82f6", strokeWidth: 2, points: [{ x: 10, y: 10 }, { x: 40, y: 30 }, { x: 80, y: 20 }] } }] },
    ]);
    expect(text).toContain("Drew 4 shapes on \"Sketch\" (c1), live on the owner's screen: o10 rect, o11 arrow, o12 text, o13 pen.");
  });

  it("draws nothing when an entry is not a shape", async () => {
    const error = failed(await run("clawdle_draw", { shapes: ["rect 1 2 3 4", "hexagon 1 2 3"] }));
    expect(error.code).toBe("BAD_ARGUMENT");
    expect(error.message).toContain('shapes[1] "hexagon 1 2 3": "hexagon" is not a shape');
    expect(error.message).toContain("Nothing was drawn.");
    expect(api).not.toHaveBeenCalled();
  });

  it("stops at a refused shape and says which ones were drawn", async () => {
    const ops = opsRoute();
    let calls = 0;
    routes({
      "GET /setup-api/clawdle/current": VIEW,
      "POST /setup-api/clawdle/c1/ops": (opts: Opts) => {
        calls += 1;
        if (calls === 2) return refusal(400, "rect.width must be between -100000 and 100000.", "out_of_range")(opts);
        return ops(opts);
      },
    });
    const error = failed(await run("clawdle_draw", { shapes: ["rect 0 0 10 10", "rect 0 0 999999 10", "rect 5 5 10 10"] }));
    expect(error.code).toBe("BAD_ARGUMENT");
    expect(error.message).toContain("Drew 1 of 3 (o10 rect); shapes[1] was refused");
    expect(error.message).toContain("rect.width must be between -100000 and 100000.");
    expect(error.next).toContain("send only the rest");
    expect(calls).toBe(2);
  });

  it("does not call a shape refused when its answer never came", async () => {
    const ops = opsRoute();
    let calls = 0;
    routes({
      "GET /setup-api/clawdle/current": VIEW,
      "POST /setup-api/clawdle/c1/ops": (opts: Opts) => {
        calls += 1;
        if (calls === 2) throw new ToolError("TIMEOUT", "The ClawBox service did not answer in time.", "Retry once.");
        return ops(opts);
      },
    });
    const error = failed(await run("clawdle_draw", { shapes: ["rect 0 0 10 10", "rect 5 5 10 10", "rect 9 9 10 10"] }));
    expect(error.code).toBe("TIMEOUT");
    expect(error.message).toContain("Drew 1 of 3 (o10 rect); shapes[1] may or may not have been drawn");
    expect(error.message).not.toContain("refused");
    expect(error.next).toContain("Call clawdle_view to see whether shapes[1] is on the canvas before sending it again");
  });
});

describe("the shape notation", () => {
  it("reads every kind the toolbar draws", () => {
    expect(parseShape("ellipse 1 2 3 4").ok).toBe(true);
    expect(parseShape("line 0 0 10 10")).toEqual({ ok: true, object: { type: "line", from: { x: 0, y: 0 }, to: { x: 10, y: 10 } } });
    expect(parseShape("callout 10 10 50 60 Look here")).toEqual({
      ok: true,
      object: { type: "callout", at: { x: 10, y: 10 }, tip: { x: 50, y: 60 }, text: "Look here" },
    });
    expect(parseShape("step 30 40 2 size=18")).toEqual({ ok: true, object: { type: "step", at: { x: 30, y: 40 }, number: 2, radius: 18 } });
    expect(parseShape("emoji 5 5 👍")).toEqual({ ok: true, object: { type: "emoji", at: { x: 5, y: 5 }, emoji: "👍" } });
    expect(parseShape("blur id=face 1 2 3 4")).toEqual({ ok: true, object: { type: "blur", id: "face", rect: { x: 1, y: 2, width: 3, height: 4 } } });
  });

  it("keeps words that look like key=value as words", () => {
    const words = (line: string) => {
      const parsed = parseShape(line);
      return parsed.ok ? parsed.object.text : parsed.error;
    };
    expect(words("text 120 140 status=ready")).toBe("status=ready");
    expect(words("callout 1 2 3 4 eta=5min, then ship")).toBe("eta=5min, then ship");
    // An option's own spelling, after --; and options before the words still work.
    expect(words("text 1 2 -- size=big")).toBe("size=big");
    expect(parseShape("text 1 2 color=red size=30 Hi")).toEqual({
      ok: true, object: { type: "text", color: "#ef4444", at: { x: 1, y: 2 }, text: "Hi", fontSize: 30 },
    });
    expect(parseShape("rect status=x 1 2 3 4")).toMatchObject({ ok: false, error: expect.stringContaining("unknown option status=") });
  });

  it("lists words that look like an option after --, so the line draws them back as words", () => {
    const text = { id: "t1", type: "text", color: "#111827", strokeWidth: 4, at: { x: 1, y: 2 }, text: "size=big", fontSize: 24 } as const;
    const line = describeObject(text);
    expect(line).toBe("t1: text color=#111827 stroke=4 size=24 1 2 -- size=big");
    expect(parseShape(line.slice("t1: ".length))).toMatchObject({ ok: true, object: { text: "size=big", fontSize: 24 } });
    // Also behind the separators the notation skips: a bracket or a comma in front.
    for (const words of ["(size=big)", ",color=red"]) {
      const listed = describeObject({ ...text, text: words });
      expect(listed).toBe(`t1: text color=#111827 stroke=4 size=24 1 2 -- ${words}`);
      expect(parseShape(listed.slice("t1: ".length))).toMatchObject({ ok: true, object: { text: words, fontSize: 24 } });
    }
    // Ordinary words, and key=value that is no option, are listed as they are.
    expect(describeObject({ ...text, text: "status=ready" })).toBe("t1: text color=#111827 stroke=4 size=24 1 2 status=ready");
    expect(describeObject({ ...text, text: "Hello" })).toBe("t1: text color=#111827 stroke=4 size=24 1 2 Hello");
  });

  it("keeps words that start with a bracket or a comma whole", () => {
    const words = (line: string) => {
      const parsed = parseShape(line);
      return parsed.ok ? parsed.object.text : parsed.error;
    };
    expect(words("text 10 20 (optional) field")).toBe("(optional) field");
    expect(words("callout 0 0 50 50 , and then")).toBe(", and then");
    expect(words("text 1 2 -- (as written)")).toBe("(as written)");
  });

  it("names the form when the numbers are wrong", () => {
    expect(parseShape("rect 1 2 3")).toEqual({ ok: false, error: "a rect takes 4 numbers; the form is rect X Y WIDTH HEIGHT" });
    expect(parseShape("pen 1 2 3")).toMatchObject({ ok: false, error: expect.stringContaining("pairs of numbers") });
    expect(parseShape("text 1 2")).toMatchObject({ ok: false, error: expect.stringContaining("needs its words") });
    expect(parseShape("rect color=nope 1 2 3 4")).toMatchObject({ ok: false, error: expect.stringContaining("is not a colour") });
    expect(parseShape("rect size=4 1 2 3 4")).toMatchObject({ ok: false, error: expect.stringContaining("size= is for text") });
  });
});

describe("clawdle_update", () => {
  it("moves and restyles by id in one call", async () => {
    routes({ "GET /setup-api/clawdle/current": VIEW, "POST /setup-api/clawdle/c1/ops": opsRoute() });
    ok(await run("clawdle_update", { ids: ["o1", "o2"], dx: 10, dy: -5, color: "green" }));
    expect(posted("/setup-api/clawdle/c1/ops")).toEqual([{
      ops: [
        { op: "update", id: "o1", patch: { rect: { x: 20, y: 15, width: 300, height: 160 }, color: "#22c55e" } },
        { op: "update", id: "o2", patch: { from: { x: 10, y: -5 }, to: { x: 110, y: 45 }, color: "#22c55e" } },
      ],
    }]);
  });

  it("resizes a line from its corner, retexts a text and restacks it", async () => {
    routes({ "GET /setup-api/clawdle/current": VIEW, "POST /setup-api/clawdle/c1/ops": opsRoute() });
    ok(await run("clawdle_update", { ids: ["o2"], width: 200 }));
    ok(await run("clawdle_update", { ids: ["o3"], text: "Bye", size: 40, index: -1 }));
    expect(posted("/setup-api/clawdle/c1/ops")).toEqual([
      { ops: [{ op: "update", id: "o2", patch: { from: { x: 0, y: 0 }, to: { x: 200, y: 50 } } }] },
      // The top as an index past any stack: the route clamps it to the stack as it is then.
      { ops: [{ op: "update", id: "o3", patch: { fontSize: 40, text: "Bye" } }, { op: "reorder", id: "o3", index: MAX_OBJECTS }] },
    ]);
  });

  it("puts an object on top of objects added after it read the canvas", async () => {
    const ops = opsRoute();
    let applied: AppliedOp[] = [];
    routes({
      "GET /setup-api/clawdle/current": VIEW,
      "POST /setup-api/clawdle/c1/ops": (opts: Opts) => {
        // The owner drew two more meanwhile: the real model applies the reorder to that stack.
        const now = applyOps({ ...DOC, objects: [...DOC.objects, box("n1"), box("n2")] } as ClawdleDoc, opts.body?.ops);
        if (!now.ok) throw new Error(now.error);
        applied = now.applied;
        return ops(opts);
      },
    });
    ok(await run("clawdle_update", { ids: ["o1"], index: -1 }));
    expect(applied).toEqual([{ op: "reorder", id: "o1", index: 5 }]);
  });

  it("refuses an id that is not on the canvas without writing", async () => {
    routes({ "GET /setup-api/clawdle/current": VIEW });
    const error = failed(await run("clawdle_update", { ids: ["gone"], dx: 1 }));
    expect(error.code).toBe("NOT_FOUND");
    expect(error.next).toContain("clawdle_view");
    expect(posted("/setup-api/clawdle/c1/ops")).toEqual([]);
  });

  it("refuses a colour for a picture", async () => {
    routes({ "GET /setup-api/clawdle/current": VIEW });
    expect(failed(await run("clawdle_update", { ids: ["o4"], color: "red" })).code).toBe("BAD_ARGUMENT");
  });
});

describe("clawdle_erase, clawdle_undo and clawdle_page", () => {
  it("removes by id, or clears", async () => {
    routes({ "POST /setup-api/clawdle/current/ops": opsRoute() });
    ok(await run("clawdle_erase", { ids: ["o1", "o3"] }));
    ok(await run("clawdle_erase", { all: true }));
    expect(posted("/setup-api/clawdle/current/ops")).toEqual([
      { ops: [{ op: "remove", id: "o1" }, { op: "remove", id: "o3" }] },
      { ops: [{ op: "clear" }] },
    ]);
  });

  it("passes the route's sentence on when an object is already gone", async () => {
    routes({ "POST /setup-api/clawdle/current/ops": refusal(409, "No object with id o7 is on the canvas.", "no_such_object") });
    const error = failed(await run("clawdle_erase", { ids: ["o7"] }));
    expect(error.code).toBe("NOT_FOUND");
    expect(error.message).toContain("No object with id o7 is on the canvas.");
  });

  it("undoes and redoes a number of steps", async () => {
    routes({ "POST /setup-api/clawdle/c1/ops": opsRoute() });
    ok(await run("clawdle_undo", { canvas: "c1" }));
    ok(await run("clawdle_undo", { canvas: "c1", action: "redo", steps: 2 }));
    expect(posted("/setup-api/clawdle/c1/ops")).toEqual([{ ops: [{ op: "undo" }] }, { ops: [{ op: "redo" }] }, { ops: [{ op: "redo" }] }]);
  });

  it("undoes what there is when asked for more steps than that, and says how many", async () => {
    let calls = 0;
    const ops = opsRoute();
    routes({
      "GET /setup-api/clawdle/current": VIEW,
      "POST /setup-api/clawdle/c1/ops": (opts: Opts) => {
        calls += 1;
        return calls > 2 ? refusal(409, "There is nothing to undo.", "nothing_to_undo")(opts) : ops(opts);
      },
    });
    const { text } = ok(await run("clawdle_undo", { steps: 5 }));
    expect(calls).toBe(3);
    expect(text).toContain("Undid 2 steps of the 5 asked (there were no more)");
  });

  it("does not count a step whose answer never came, and sends the agent to look first", async () => {
    let calls = 0;
    const ops = opsRoute();
    routes({
      "POST /setup-api/clawdle/c1/ops": (opts: Opts) => {
        calls += 1;
        if (calls === 2) throw new ToolError("TIMEOUT", "The ClawBox service did not answer in time.", "Retry once.");
        return ops(opts);
      },
    });
    const error = failed(await run("clawdle_undo", { canvas: "c1", steps: 3 }));
    expect(error.code).toBe("TIMEOUT");
    expect(error.message).toBe("Undid 1 of 3 steps asked; the next may or may not have been applied — The ClawBox service did not answer in time.");
    expect(error.next).toBe("Call clawdle_view to see the canvas now before any further undo or redo.");
    expect(error.message).not.toContain("left");
    expect(calls).toBe(2);
  });

  it("does not call a full disk mid-run \"no more to undo\"", async () => {
    let calls = 0;
    const ops = opsRoute();
    routes({
      "POST /setup-api/clawdle/c1/ops": (opts: Opts) => {
        calls += 1;
        return calls === 2 ? refusal(507, "The box is out of disk space.", "disk_full")(opts) : ops(opts);
      },
    });
    const error = failed(await run("clawdle_undo", { canvas: "c1", steps: 3 }));
    expect(error.code).toBe("CONFLICT");
    expect(error.message).toBe("Undid 1 of the 3 steps asked, then: The box is out of room: The box is out of disk space.");
    expect(error.message).not.toContain("there were no more");
    expect(calls).toBe(2);
  });

  it("says there is nothing to undo, as the route does", async () => {
    routes({ "POST /setup-api/clawdle/current/ops": refusal(409, "There is nothing to undo.", "nothing_to_undo") });
    const error = failed(await run("clawdle_undo"));
    expect(error.code).toBe("CONFLICT");
    expect(error.message).toContain("There is nothing to undo.");
  });

  it("crops, resizes and renames the page", async () => {
    routes({ "POST /setup-api/clawdle/current/ops": opsRoute() });
    ok(await run("clawdle_page", { action: "crop", x: 100, y: 50, width: 800, height: 600 }));
    ok(await run("clawdle_page", { action: "resize", width: 1200, height: 900, scale: false }));
    ok(await run("clawdle_page", { action: "rename", title: "Login flow" }));
    expect(posted("/setup-api/clawdle/current/ops")).toEqual([
      { ops: [{ op: "crop", rect: { x: 100, y: 50, width: 800, height: 600 } }] },
      { ops: [{ op: "resize", width: 1200, height: 900, scale: false }] },
      { ops: [{ op: "rename", title: "Login flow" }] },
    ]);
  });
});

describe("clawdle_image", () => {
  it("places an existing picture from Files: fetched with the bearer, uploaded, then added centred", async () => {
    routes({ "GET /setup-api/clawdle/current": VIEW, "POST /setup-api/clawdle/c1/ops": opsRoute() });
    apiBytes.mockResolvedValue({ bytes: PNG, contentType: "image/png", headers: new Headers() });
    apiUpload.mockResolvedValue({ asset: ASSET, bytes: PNG.length, mime: "image/png", width: 800, height: 400 });
    const { text } = ok(await run("clawdle_image", { path: "Screenshots/My shot.png" }));
    expect(apiBytes).toHaveBeenCalledWith("/setup-api/files/Screenshots/My%20shot.png", expect.objectContaining({ maxBytes: 10 * 1024 * 1024 }));
    expect(apiUpload).toHaveBeenCalledWith("/setup-api/clawdle/c1/assets", PNG, "image/png", expect.anything());
    expect(posted("/setup-api/clawdle/c1/ops")).toEqual([
      { ops: [{ op: "add", object: { type: "image", asset: ASSET, rect: { x: 400, y: 300, width: 800, height: 400 } } }] },
    ]);
    expect(text).toContain('Put Screenshots/My shot.png on "Sketch" (c1) as o10, at 400 300, 800×400.');
  });

  it("keeps a picture's shape from a width alone", async () => {
    routes({ "GET /setup-api/clawdle/current": VIEW, "POST /setup-api/clawdle/c1/ops": opsRoute() });
    apiBytes.mockResolvedValue({ bytes: PNG, contentType: "image/png", headers: new Headers() });
    apiUpload.mockResolvedValue({ asset: ASSET, width: 800, height: 400 });
    ok(await run("clawdle_image", { path: "Pictures/a.png", x: 0, y: 0, width: 200 }));
    expect(posted("/setup-api/clawdle/c1/ops")[0]).toEqual({
      ops: [{ op: "add", object: { type: "image", asset: ASSET, rect: { x: 0, y: 0, width: 200, height: 100 } } }],
    });
  });

  it("reads an absolute path through the chat media route, then as Files names it", async () => {
    const home = process.env.HOME;
    process.env.HOME = "/home/clawbox";
    try {
      expect(pictureSources("/home/clawbox/Pictures/cat.jpg")).toEqual([
        "/setup-api/chat/media?path=%2Fhome%2Fclawbox%2FPictures%2Fcat.jpg",
        "/setup-api/files/Pictures/cat.jpg",
      ]);
      routes({ "GET /setup-api/clawdle/current": VIEW, "POST /setup-api/clawdle/c1/ops": opsRoute() });
      apiBytes.mockImplementation(async (path: string, opts: Opts) => {
        if (path.startsWith("/setup-api/chat/media")) {
          const err = new ApiError(404, JSON.stringify({ error: "Not found" }));
          throw matchRule(err, opts.rules) ?? err;
        }
        return { bytes: PNG, contentType: "image/jpeg", headers: new Headers() };
      });
      apiUpload.mockResolvedValue({ asset: ASSET, width: null, height: null });
      ok(await run("clawdle_image", { path: "/home/clawbox/Pictures/cat.jpg" }));
      expect(apiBytes.mock.calls.map(([p]) => p)).toEqual([
        "/setup-api/chat/media?path=%2Fhome%2Fclawbox%2FPictures%2Fcat.jpg",
        "/setup-api/files/Pictures/cat.jpg",
      ]);
      expect(apiUpload).toHaveBeenCalledWith("/setup-api/clawdle/c1/assets", PNG, "image/jpeg", expect.anything());
    } finally {
      process.env.HOME = home;
    }
  });

  it("passes a chat picture's own address through, and refuses dot segments and web addresses", () => {
    expect(pictureSources("/setup-api/chat/media?path=tool-image-generation%2Fx.png")).toEqual([
      "/setup-api/chat/media?path=tool-image-generation%2Fx.png",
    ]);
    expect(() => pictureSources("Pictures/../../etc/x.png")).toThrow(/\. or \.\. segments/);
    expect(() => pictureSources("/setup-api/files/a/%2E%2E/b.png")).toThrow(/\. or \.\. segments/);
    expect(() => pictureSources("https://example.com/cat.png")).toThrow(/web address/);
  });

  it("refuses a file that is not a picture", async () => {
    routes({ "GET /setup-api/clawdle/current": VIEW });
    apiBytes.mockResolvedValue({ bytes: Buffer.from("hello"), contentType: "text/plain", headers: new Headers() });
    const error = failed(await run("clawdle_image", { path: "notes.txt" }));
    expect(error.code).toBe("BAD_ARGUMENT");
    expect(apiUpload).not.toHaveBeenCalled();
  });

  it("asks the box to draw a new picture from a prompt", async () => {
    routes({
      "GET /setup-api/clawdle/current": VIEW,
      "POST /setup-api/clawdle/c1/generate": {
        asset: ASSET,
        object: { id: "o5", type: "image", asset: ASSET, rect: { x: 320, y: 200, width: 960, height: 600 } },
        rev: 4,
      },
    });
    const { text } = ok(await run("clawdle_image", { prompt: "a red maple leaf" }));
    expect(posted("/setup-api/clawdle/c1/generate")).toEqual([{ prompt: "a red maple leaf" }]);
    expect(text).toContain('ClawBox AI drew the picture and it is on "Sketch" (c1) as o5, at 320 200, 960×600.');
  });

  it("sends a placement along with the prompt", async () => {
    routes({ "GET /setup-api/clawdle/current": VIEW, "POST /setup-api/clawdle/c1/generate": { asset: ASSET, object: null, rev: 4 } });
    ok(await run("clawdle_image", { prompt: "a cat", x: 0, y: 0, width: 400, height: 400 }));
    expect(posted("/setup-api/clawdle/c1/generate")).toEqual([{ prompt: "a cat", rect: { x: 0, y: 0, width: 400, height: 400 } }]);
  });

  it("passes the box's own sentence on when it cannot draw", async () => {
    const sentence = "ClawBox AI is not linked on this box: link it in Settings to draw pictures.";
    routes({ "GET /setup-api/clawdle/current": VIEW, "POST /setup-api/clawdle/c1/generate": refusal(503, sentence, "not_linked") });
    const error = failed(await run("clawdle_image", { prompt: "a cat" }));
    expect(error.code).toBe("NOT_SUPPORTED_HERE");
    expect(error.message).toBe(`The box did not draw the picture: ${sentence}`);
    expect(error.next).toContain("Do not retry");
  });

  it("wants a path or a prompt, one of the two", async () => {
    expect(failed(await run("clawdle_image", {})).code).toBe("BAD_ARGUMENT");
    expect(failed(await run("clawdle_image", { path: "a.png", prompt: "b" })).code).toBe("BAD_ARGUMENT");
    expect(api).not.toHaveBeenCalled();
  });
});

describe("clawdle_export", () => {
  it("saves the snapshot into the Screenshots folder and says where", async () => {
    routes({ "GET /setup-api/clawdle/current": VIEW });
    apiBytes.mockResolvedValue({ bytes: PNG, contentType: "image/png", headers: new Headers() });
    apiUpload.mockResolvedValue({ ok: true, name: "Login sketch.png", path: "Screenshots/Login sketch.png" });
    const { text } = ok(await run("clawdle_export", { name: "Login sketch" }));
    expect(apiBytes).toHaveBeenCalledWith("/setup-api/clawdle/c1/snapshot", expect.objectContaining({ query: { max: 2048 } }));
    expect(apiUpload).toHaveBeenCalledWith("/setup-api/screenshots", PNG, "image/png", expect.objectContaining({ query: { name: "Login sketch.png" } }));
    expect(text).toBe('Saved "Sketch" (c1) as a PNG in the owner\'s Files: Screenshots/Login sketch.png (Files → Screenshots).');
  });

  it("trims a name that ends in a space, which the Screenshots folder would refuse", async () => {
    routes({ "GET /setup-api/clawdle/current": VIEW });
    apiBytes.mockResolvedValue({ bytes: PNG, contentType: "image/png", headers: new Headers() });
    apiUpload.mockResolvedValue({ ok: true, name: "First Sketch.png", path: "Screenshots/First Sketch.png" });
    ok(await run("clawdle_export", { name: "First Sketch  " }));
    expect((apiUpload.mock.calls[0][3] as Opts).query).toEqual({ name: "First Sketch.png" });
  });

  it("names the file after the canvas when no name is given", async () => {
    routes({ "GET /setup-api/clawdle/current": { ...VIEW, doc: { ...DOC, title: "Plan: v2/draft" } } });
    apiBytes.mockResolvedValue({ bytes: PNG, contentType: "image/png", headers: new Headers() });
    apiUpload.mockResolvedValue({ ok: true, name: "x.png", path: "Screenshots/x.png" });
    ok(await run("clawdle_export"));
    const name = (apiUpload.mock.calls[0][3] as Opts).query?.name as string;
    expect(name).toMatch(/^Clawdle Plan v2 draft \d{4}-\d{2}-\d{2}_\d{2}-\d{2}-\d{2}\.png$/);
  });

  it("says so when the box cannot render the canvas", async () => {
    routes({ "GET /setup-api/clawdle/current": VIEW });
    apiBytes.mockRejectedValue(new ApiError(503, JSON.stringify({ error: "No renderer.", code: "renderer_unavailable" })));
    const error = failed(await run("clawdle_export"));
    expect(error.code).toBe("NOT_SUPPORTED_HERE");
    expect(error.next).toContain("Export in the Clawdle window");
    expect(apiUpload).not.toHaveBeenCalled();
  });
});
