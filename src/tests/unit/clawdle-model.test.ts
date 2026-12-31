/**
 * Clawdle's document model (TASK-2881): the one op vocabulary the owner, the
 * agent and undo share, `applyOps` checking every op (all or nothing), the
 * shared undo timeline (one call = one step), replay on a client from the
 * applied ops alone, and the ids that may reach a path.
 */
import { describe, expect, it } from "vitest";
import {
  MAX_OBJECTS,
  MAX_OPS_PER_CALL,
  areaOf,
  applyOps,
  blankDoc,
  canRedo,
  canUndo,
  pointedPart,
  cleanDoc,
  replayOps,
  safeAssetId,
  safeCanvasId,
  safeObjectId,
  type ApplyResult,
  type ClawdleDoc,
  type ClawdleOp,
  type History,
  type CanvasContent,
} from "@/lib/clawdle/model";

const ASSET = `${"ab".repeat(16)}.png`;

function ok(result: ApplyResult) {
  if (!result.ok) throw new Error(`refused: ${result.code} ${result.error}`);
  return result;
}

/** Applies calls one after the other, as the store does: doc and history carried on. */
function session(start: ClawdleDoc = blankDoc("c1")) {
  let doc = start;
  let history: History<CanvasContent> | undefined;
  return {
    call(ops: unknown) {
      const result = applyOps(doc, ops, { history });
      if (result.ok) {
        doc = result.doc;
        history = result.history;
      }
      return result;
    },
    get doc() {
      return doc;
    },
    get history() {
      return history!;
    },
  };
}

const rect = (id: string, x = 10) => ({ op: "add", object: { id, type: "rect", rect: { x, y: 10, width: 100, height: 50 } } }) as const;

describe("a new canvas", () => {
  it("is a blank white page", () => {
    const doc = blankDoc("c1");
    expect(doc).toEqual({ id: "c1", title: "Untitled", width: 1600, height: 1000, objects: [], rev: 0 });
  });
});

describe("applyOps", () => {
  it("adds every annotation type and an image, filling the defaults, one rev per op", () => {
    const result = ok(applyOps(blankDoc("c1"), [
      { op: "add", object: { id: "a", type: "arrow", from: { x: 0, y: 0 }, to: { x: 50, y: 50 } } },
      { op: "add", object: { id: "l", type: "line", from: { x: 0, y: 0 }, to: { x: 50, y: 0 }, color: "#EF4444" } },
      rect("r"),
      { op: "add", object: { id: "e", type: "ellipse", rect: { x: 0, y: 0, width: 20, height: 10 } } },
      { op: "add", object: { id: "p", type: "pen", points: [{ x: 1, y: 1 }, { x: 2, y: 3 }] } },
      { op: "add", object: { id: "h", type: "highlighter", points: [{ x: 1, y: 1 }] } },
      { op: "add", object: { id: "t", type: "text", at: { x: 5, y: 5 }, text: "Hello\r\nworld" } },
      { op: "add", object: { id: "co", type: "callout", at: { x: 5, y: 5 }, tip: { x: 90, y: 90 }, text: "Here" } },
      { op: "add", object: { id: "s1", type: "step", at: { x: 5, y: 5 } } },
      { op: "add", object: { id: "s2", type: "step", at: { x: 9, y: 9 } } },
      { op: "add", object: { id: "b", type: "blur", rect: { x: 0, y: 0, width: 20, height: 20 } } },
      { op: "add", object: { id: "px", type: "pixelate", rect: { x: 0, y: 0, width: 20, height: 20 } } },
      { op: "add", object: { id: "em", type: "emoji", at: { x: 5, y: 5 }, emoji: "👍" } },
      { op: "add", object: { id: "i", type: "image", asset: ASSET, rect: { x: 0, y: 0, width: 64, height: 48 } } },
    ]));
    expect(result.doc.rev).toBe(14);
    expect(result.doc.objects.map((o) => o.type)).toEqual([
      "arrow", "line", "rect", "ellipse", "pen", "highlighter", "text", "callout", "step", "step", "blur", "pixelate", "emoji", "image",
    ]);
    const byId = Object.fromEntries(result.doc.objects.map((o) => [o.id, o]));
    expect(byId.a).toMatchObject({ color: "#111827", strokeWidth: 4 });
    expect(byId.l).toMatchObject({ color: "#ef4444" });
    expect(byId.t).toMatchObject({ text: "Hello\nworld", fontSize: 24 });
    expect(byId.s1).toMatchObject({ number: 1, radius: 16 });
    expect(byId.s2).toMatchObject({ number: 2 });
    expect(byId.em).toMatchObject({ size: 48 });
    expect(byId.i).toEqual({ id: "i", type: "image", asset: ASSET, rect: { x: 0, y: 0, width: 64, height: 48 } });
    // The applied ops carry the objects as stored, defaults and all.
    expect(result.applied[0]).toEqual({ op: "add", object: byId.a });
  });

  it("makes an id for an add that has none, unique on the canvas", () => {
    const s = session();
    ok(s.call([{ op: "add", object: { type: "rect", rect: { x: 0, y: 0, width: 5, height: 5 } } }]));
    ok(s.call([rect("o3")]));
    const third = ok(s.call([{ op: "add", object: { type: "rect", rect: { x: 0, y: 0, width: 5, height: 5 } } }]));
    expect(s.doc.objects.map((o) => o.id)).toEqual(["o1", "o3", "o3-1"]);
    expect(third.applied[0]).toMatchObject({ op: "add", object: { id: "o3-1" } });
  });

  it("refuses the whole call when any op is bad, naming it, and leaves the doc as it was", () => {
    const doc = blankDoc("c1");
    const result = applyOps(doc, [rect("a"), { op: "add", object: { id: "b", type: "rect", rect: { x: 0, y: 0, width: Infinity, height: 1 } } }]);
    expect(result).toMatchObject({ ok: false, code: "bad_number", status: 400, index: 1 });
    expect(doc.objects).toEqual([]);
  });

  it.each([
    ["an unknown type", { op: "add", object: { type: "star", at: { x: 0, y: 0 } } }, "bad_type"],
    ["an unknown field", { op: "add", object: { type: "rect", rect: { x: 0, y: 0, width: 1, height: 1 }, fill: "#fff" } }, "bad_field"],
    ["a colour that is not hex", { op: "add", object: { type: "rect", rect: { x: 0, y: 0, width: 1, height: 1 }, color: "red\" onload=\"x" } }, "bad_color"],
    ["a coordinate far off the page", { op: "add", object: { type: "line", from: { x: 1e9, y: 0 }, to: { x: 0, y: 0 } } }, "out_of_range"],
    ["a string for a number", { op: "add", object: { type: "line", from: { x: "1", y: 0 }, to: { x: 0, y: 0 } } }, "bad_number"],
    ["a zero stroke", { op: "add", object: { type: "rect", rect: { x: 0, y: 0, width: 1, height: 1 }, strokeWidth: 0 } }, "out_of_range"],
    ["control characters in text", { op: "add", object: { type: "text", at: { x: 0, y: 0 }, text: "a\u0000b" } }, "bad_text"],
    ["an empty text", { op: "add", object: { type: "text", at: { x: 0, y: 0 }, text: "   " } }, "bad_text"],
    ["a text past the cap", { op: "add", object: { type: "text", at: { x: 0, y: 0 }, text: "x".repeat(2001) } }, "too_long"],
    ["a stroke past the cap", { op: "add", object: { type: "pen", points: Array.from({ length: 4001 }, (_, i) => ({ x: i, y: 0 })) } }, "too_long"],
    ["a stroke with no points", { op: "add", object: { type: "pen", points: [] } }, "bad_object"],
    ["a hostile id", { op: "add", object: { id: "../x", type: "rect", rect: { x: 0, y: 0, width: 1, height: 1 } } }, "bad_id"],
    ["an image with no size", { op: "add", object: { type: "image", asset: ASSET, rect: { x: 0, y: 0, width: 0, height: 5 } } }, "out_of_range"],
    ["an image naming a path", { op: "add", object: { type: "image", asset: "../../etc/passwd", rect: { x: 0, y: 0, width: 5, height: 5 } } }, "bad_asset"],
    ["a fractional step number", { op: "add", object: { type: "step", at: { x: 0, y: 0 }, number: 1.5 } }, "bad_number"],
    ["an unknown op", { op: "paint" }, "bad_op"],
    ["an op that is not an object", "add", "bad_op"],
  ])("refuses %s", (_what, op, code) => {
    expect(applyOps(blankDoc("c1"), [op])).toMatchObject({ ok: false, code, index: 0 });
  });

  it("refuses a call that is not a list, is empty, or holds too many ops", () => {
    expect(applyOps(blankDoc("c1"), { op: "clear" })).toMatchObject({ ok: false, code: "bad_ops", index: null });
    expect(applyOps(blankDoc("c1"), [])).toMatchObject({ ok: false, code: "bad_ops" });
    const many = Array.from({ length: MAX_OPS_PER_CALL + 1 }, () => ({ op: "clear" }));
    expect(applyOps(blankDoc("c1"), many)).toMatchObject({ ok: false, code: "too_many_ops", status: 413 });
  });

  it("holds a canvas to MAX_OBJECTS", () => {
    const full: ClawdleDoc = {
      ...blankDoc("c1"),
      objects: Array.from({ length: MAX_OBJECTS }, (_, i) => ({ id: `r${i}`, type: "rect", color: "#000000", strokeWidth: 1, rect: { x: 0, y: 0, width: 1, height: 1 } })),
    };
    expect(applyOps(full, [rect("one-more")])).toMatchObject({ ok: false, code: "too_many_objects", status: 413 });
  });

  it("refuses a duplicate id and an image whose asset was never uploaded", () => {
    const s = session();
    ok(s.call([rect("a")]));
    expect(s.call([rect("a")])).toMatchObject({ ok: false, code: "duplicate_id", status: 409 });
    const image = { op: "add", object: { type: "image", asset: ASSET, rect: { x: 0, y: 0, width: 5, height: 5 } } };
    expect(applyOps(s.doc, [image], { assetExists: () => false })).toMatchObject({ ok: false, code: "no_such_asset", status: 409 });
    expect(applyOps(s.doc, [image], { assetExists: (a) => a === ASSET }).ok).toBe(true);
  });

  it("updates by id: fields merged, id and type fixed, the derived size following a new width", () => {
    const s = session();
    ok(s.call([rect("r"), { op: "add", object: { id: "t", type: "text", at: { x: 0, y: 0 }, text: "hi" } }]));
    const moved = ok(s.call([{ op: "update", id: "r", patch: { rect: { x: 50, y: 60, width: 10, height: 10 }, color: "#22c55e" } }]));
    expect(s.doc.objects[0]).toMatchObject({ id: "r", type: "rect", color: "#22c55e", rect: { x: 50, y: 60, width: 10, height: 10 }, strokeWidth: 4 });
    expect(moved.applied[0]).toEqual({ op: "update", id: "r", patch: s.doc.objects[0] });
    ok(s.call([{ op: "update", id: "t", patch: { strokeWidth: 10 } }]));
    expect(s.doc.objects[1]).toMatchObject({ strokeWidth: 10, fontSize: 42 });
    ok(s.call([{ op: "update", id: "t", patch: { strokeWidth: 2, fontSize: 99 } }]));
    expect(s.doc.objects[1]).toMatchObject({ strokeWidth: 2, fontSize: 99 });
    expect(s.call([{ op: "update", id: "r", patch: { type: "ellipse" } }])).toMatchObject({ ok: false, code: "bad_patch" });
    expect(s.call([{ op: "update", id: "r", patch: { id: "other" } }])).toMatchObject({ ok: false, code: "bad_patch" });
    expect(s.call([{ op: "update", id: "nope", patch: { color: "#000" } }])).toMatchObject({ ok: false, code: "no_such_object", status: 409 });
    expect(s.call([{ op: "update", id: "r", patch: { points: [] } }])).toMatchObject({ ok: false, code: "bad_field" });
  });

  it("removes, reorders (clamped) and clears", () => {
    const s = session();
    ok(s.call([rect("a"), rect("b"), rect("c")]));
    const top = ok(s.call([{ op: "reorder", id: "a", index: 99 }]));
    expect(top.applied[0]).toEqual({ op: "reorder", id: "a", index: 2 });
    expect(s.doc.objects.map((o) => o.id)).toEqual(["b", "c", "a"]);
    ok(s.call([{ op: "reorder", id: "a", index: -5 }]));
    expect(s.doc.objects.map((o) => o.id)).toEqual(["a", "b", "c"]);
    ok(s.call([{ op: "remove", id: "b" }]));
    expect(s.doc.objects.map((o) => o.id)).toEqual(["a", "c"]);
    expect(s.call([{ op: "remove", id: "b" }])).toMatchObject({ ok: false, code: "no_such_object" });
    ok(s.call([{ op: "clear" }]));
    expect(s.doc.objects).toEqual([]);
    expect(s.doc.width).toBe(1600);
  });

  it("crops the page: whole pixels inside it, objects moved with it, those wholly outside dropped", () => {
    const s = session();
    ok(s.call([rect("in", 100), rect("out", 1400), { op: "add", object: { id: "i", type: "image", asset: ASSET, rect: { x: 90, y: 0, width: 50, height: 50 } } }]));
    const cropped = ok(s.call([{ op: "crop", rect: { x: 80.4, y: -20, width: 400.2, height: 300 } }]));
    expect(cropped.applied[0]).toEqual({ op: "crop", rect: { x: 80, y: 0, width: 400, height: 280 } });
    expect(s.doc).toMatchObject({ width: 400, height: 280 });
    expect(s.doc.objects.map((o) => o.id)).toEqual(["in", "i"]);
    expect(s.doc.objects[0]).toMatchObject({ rect: { x: 20, y: 10 } });
    expect(s.doc.objects[1]).toMatchObject({ rect: { x: 10, y: 0, width: 50, height: 50 } });
    expect(s.call([{ op: "crop", rect: { x: 5000, y: 5000, width: 10, height: 10 } }])).toMatchObject({ ok: false, code: "empty_crop" });
  });

  it("resizes the page with its objects scaled, or the page alone", () => {
    const s = session();
    ok(s.call([rect("a", 100)]));
    ok(s.call([{ op: "resize", width: 800, height: 500 }]));
    expect(s.doc).toMatchObject({ width: 800, height: 500 });
    expect(s.doc.objects[0]).toMatchObject({ rect: { x: 50, y: 5, width: 50, height: 25 }, strokeWidth: 2 });
    const page = ok(s.call([{ op: "resize", width: 1000, height: 1000, scale: false }]));
    expect(page.applied[0]).toEqual({ op: "resize", width: 1000, height: 1000, scale: false });
    expect(s.doc.objects[0]).toMatchObject({ rect: { x: 50, y: 5, width: 50, height: 25 } });
    expect(s.call([{ op: "resize", width: 0, height: 10 }])).toMatchObject({ ok: false, code: "out_of_range" });
    expect(s.call([{ op: "resize", width: 99999, height: 10 }])).toMatchObject({ ok: false, code: "out_of_range" });
  });

  it("scales an object off the page along with the page, and keeps it", () => {
    const s = session({ ...blankDoc("c1"), width: 100, height: 100 });
    ok(s.call([{ op: "add", object: { id: "off", type: "image", asset: ASSET, rect: { x: 150, y: 0, width: 10, height: 10 } } }]));
    ok(s.call([{ op: "resize", width: 200, height: 200 }]));
    expect(s.doc.objects).toEqual([{ id: "off", type: "image", asset: ASSET, rect: { x: 300, y: 0, width: 20, height: 20 } }]);
    // One so far off that scaling carries it past the range: refused, saying how to get it done.
    ok(s.call([{ op: "add", object: { id: "far", type: "image", asset: ASSET, rect: { x: 90_000, y: 0, width: 10, height: 10 } } }]));
    const refused = s.call([{ op: "resize", width: 400, height: 400 }]);
    expect(refused).toMatchObject({ ok: false, code: "out_of_range", index: 0 });
    expect(!refused.ok && refused.error).toContain("or resize with scale: false");
    expect(s.doc.width).toBe(200);
  });

  it("refuses a field an op does not take, the whole call with it, and replays undo's content", () => {
    const s = session();
    const result = s.call([rect("a"), { op: "resize", width: 800, height: 600, scaler: false }]);
    expect(result).toMatchObject({ ok: false, code: "bad_field", index: 1 });
    expect(s.doc.objects).toEqual([]);
    expect(applyOps(blankDoc("c1"), [{ op: "clear", all: true }])).toMatchObject({ ok: false, code: "bad_field", index: 0 });
    // The server's undo takes no content; a replayed one carries it.
    expect(applyOps(blankDoc("c1"), [{ op: "undo", content: { width: 1, height: 1, objects: [] } }])).toMatchObject({ ok: false, code: "bad_field" });
    expect(replayOps(blankDoc("c1"), [{ op: "undo", content: { width: 10, height: 10, objects: [] } }])).toMatchObject({ ok: true, doc: { width: 10 } });
  });

  it("renames, one clean line, without an undo step", () => {
    const s = session();
    const renamed = ok(s.call([{ op: "rename", title: "  Login\n flow  " }]));
    expect(renamed.applied[0]).toEqual({ op: "rename", title: "Login flow" });
    expect(s.doc.title).toBe("Login flow");
    expect(canUndo(s.history)).toBe(false);
    expect(s.call([{ op: "rename", title: "   " }])).toMatchObject({ ok: false, code: "bad_title" });
    expect(s.call([{ op: "rename", title: "x".repeat(121) }])).toMatchObject({ ok: false, code: "bad_title" });
  });
});

describe("undo and redo: one shared timeline", () => {
  it("undoes a whole call as one step, whoever made it, and redoes it", () => {
    const s = session();
    ok(s.call([rect("owner")]));
    ok(s.call([rect("a1"), rect("a2"), rect("a3")])); // the agent's diagram, one call
    expect(canUndo(s.history)).toBe(true);
    const undone = ok(s.call([{ op: "undo" }]));
    expect(s.doc.objects.map((o) => o.id)).toEqual(["owner"]);
    expect(s.doc.rev).toBe(5);
    // The frame carries what it restored, so a client needs no history.
    expect(undone.applied[0]).toMatchObject({ op: "undo", content: { width: 1600, height: 1000, objects: [{ id: "owner" }] } });
    expect(canRedo(s.history)).toBe(true);
    ok(s.call([{ op: "redo" }]));
    expect(s.doc.objects.map((o) => o.id)).toEqual(["owner", "a1", "a2", "a3"]);
    ok(s.call([{ op: "undo" }, { op: "undo" }]));
    expect(s.doc.objects).toEqual([]);
    expect(s.call([{ op: "undo" }])).toMatchObject({ ok: false, code: "nothing_to_undo", status: 409 });
  });

  it("drops the redo future on a new change, and undoes a crop with its objects", () => {
    const s = session();
    ok(s.call([rect("a", 10), rect("b", 1500)]));
    ok(s.call([{ op: "crop", rect: { x: 0, y: 0, width: 500, height: 500 } }]));
    ok(s.call([{ op: "undo" }]));
    expect(s.doc).toMatchObject({ width: 1600, height: 1000 });
    expect(s.doc.objects.map((o) => o.id)).toEqual(["a", "b"]);
    ok(s.call([rect("c")]));
    expect(s.call([{ op: "redo" }])).toMatchObject({ ok: false, code: "nothing_to_redo" });
  });

  it("keeps at most the history limit of steps", () => {
    let doc = blankDoc("c1");
    let history: History<CanvasContent> | undefined;
    for (let i = 0; i < 5; i++) {
      const r = ok(applyOps(doc, [rect(`r${i}`)], { history, historyLimit: 3 }));
      doc = r.doc;
      history = r.history;
    }
    expect(history!.past).toHaveLength(3);
  });

  it("starts a new step after an undo inside the same call", () => {
    const s = session();
    ok(s.call([rect("a")]));
    ok(s.call([{ op: "undo" }, rect("b"), rect("c")]));
    expect(s.doc.objects.map((o) => o.id)).toEqual(["b", "c"]);
    ok(s.call([{ op: "undo" }]));
    expect(s.doc.objects).toEqual([]);
  });
});

describe("replayOps: a client's copy from the applied ops alone", () => {
  it("reaches the server's doc op by op, undo included", () => {
    const s = session();
    const start = s.doc;
    const calls: ClawdleOp[][] = [
      [rect("a"), { op: "add", object: { type: "text", at: { x: 1, y: 1 }, text: "hi" } }],
      [{ op: "update", id: "a", patch: { strokeWidth: 8 } }, { op: "reorder", id: "a", index: 5 }],
      [{ op: "crop", rect: { x: 0, y: 0, width: 300, height: 200 } }, { op: "rename", title: "Sketch" }],
      [{ op: "undo" }],
      [{ op: "resize", width: 600, height: 400 }],
      [{ op: "remove", id: "a" }],
    ];
    const applied = calls.flatMap((ops) => ok(s.call(ops)).applied);
    let copy = start;
    for (const op of applied) copy = ok(replayOps(copy, [JSON.parse(JSON.stringify(op))])).doc;
    expect(copy).toEqual(s.doc);
  });

  it("checks what it replays", () => {
    expect(replayOps(blankDoc("c1"), [{ op: "undo", content: { width: 10, height: 10, objects: [{ type: "nope" }] } }]))
      .toMatchObject({ ok: false, code: "bad_type" });
    expect(replayOps(blankDoc("c1"), [{ op: "add", object: { type: "rect", rect: { x: 0, y: 0, width: 1, height: 1 } } }]))
      .toMatchObject({ ok: false, code: "bad_id" });
  });
});

describe("ids that reach a path are rebuilt from the alphabet", () => {
  it.each(["..", "../x", "a/b", "a\\b", "C1", "ｃ1", "", "x".repeat(41), "c1\u0000", "%2e%2e"])("refuses canvas id %j", (id) => {
    expect(safeCanvasId(id)).toBeNull();
  });

  it("answers a fresh copy of a good one", () => {
    const raw = "c0123abcd";
    const safe = safeCanvasId(raw);
    expect(safe).toBe(raw);
    expect(safeCanvasId(42)).toBeNull();
    expect(safeObjectId("a1-B_2")).toBe("a1-B_2");
    expect(safeObjectId("a.b")).toBeNull();
  });

  it("takes an asset id as 32 hex and a known extension only", () => {
    expect(safeAssetId(ASSET)).toBe(ASSET);
    expect(safeAssetId(`${"a".repeat(32)}.jpg`)).not.toBeNull();
    expect(safeAssetId(`${"a".repeat(32)}.svg`)).toBeNull();
    expect(safeAssetId(`${"A".repeat(32)}.png`)).toBeNull();
    expect(safeAssetId(`${"a".repeat(31)}.png`)).toBeNull();
    expect(safeAssetId(`../${"a".repeat(29)}.png`)).toBeNull();
    expect(safeAssetId(`${"a".repeat(32)}.png/..`)).toBeNull();
  });
});

describe("cleanDoc", () => {
  it("reads back what applyOps wrote, and nothing that is not a canvas", () => {
    const s = session();
    ok(s.call([rect("a"), { op: "rename", title: "Kept" }]));
    expect(cleanDoc(JSON.parse(JSON.stringify(s.doc)))).toEqual(s.doc);
    expect(cleanDoc({ ...s.doc, id: "../x" })).toBeNull();
    expect(cleanDoc({ ...s.doc, rev: -1 })).toBeNull();
    expect(cleanDoc({ ...s.doc, objects: [{ type: "rect" }] })).toBeNull();
    expect(cleanDoc("nope")).toBeNull();
  });
});

describe("what present mode points at", () => {
  const page = { width: 1600, height: 1000, objects: [{ id: "o1", type: "blur", color: "#111827", strokeWidth: 4, rect: { x: 100, y: 100, width: 200, height: 100 } }] } as CanvasContent;

  it("is the box round the objects and areas named, with a little air, inside the page", () => {
    expect(pointedPart(page, "o1")).toEqual({ x: 84, y: 84, width: 232, height: 132 });
    expect(pointedPart(page, "o1,1500 900 200 200")).toEqual({ x: 84, y: 84, width: 1516, height: 916 });
    // One that is gone is left out; with none left there is nothing to point at.
    expect(pointedPart(page, "o1,gone")).toEqual(pointedPart(page, "o1"));
    expect(pointedPart(page, "gone")).toBeNull();
    expect(pointedPart(page, "3000 3000 10 10")).toBeNull();
    // Just past the edge, and two past opposite edges: the air and the union reach the page, the parts do not.
    expect(pointedPart(page, "1601 100 10 10")).toBeNull();
    expect(pointedPart(page, "-100 100 50 50,1700 100 50 50")).toBeNull();
    expect(pointedPart(page, "o1,1700 900 50 50")).toEqual(pointedPart(page, "o1"));
  });

  it("reads an area as four numbers with a size, and nothing else", () => {
    expect(areaOf("10 20 30.5 40")).toEqual({ x: 10, y: 20, width: 30.5, height: 40 });
    for (const entry of ["", "o1", "10 20 30", "10 20 0 40", "10 20 30 forty", "1 2 3 4 5"]) expect(areaOf(entry)).toBeNull();
  });
});
