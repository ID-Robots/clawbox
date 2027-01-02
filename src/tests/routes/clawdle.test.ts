/**
 * /setup-api/clawdle/** (TASK-2881) over a real store in a temp CLAWBOX_ROOT
 * per case: the canvas list and `current`, one canvas, ops, assets, the
 * server PNG, generated pictures and present. Every route answers
 * requireSession first, every write refuses another site, the agent's bearer
 * writes without an Origin, ids are rebuilt (a hostile one is 404, never a
 * path), and the caps answer with their codes. The live stream is in
 * clawdle-events.test.ts.
 */
import fs from "fs";
import os from "os";
import path from "path";
import sharp from "sharp";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { NextResponse } from "next/server";

const auth = vi.hoisted(() => ({ requireSession: vi.fn(), sessionIdentity: vi.fn() }));
vi.mock("@/lib/route-auth", () => auth);
const bearer = vi.hoisted(() => ({ verifyMcpBearer: vi.fn((h: string | null) => h === "Bearer test-assistant-bearer") }));
vi.mock("@/lib/mcp-token", () => bearer);
const ring = vi.hoisted(() => ({ pushPendingAction: vi.fn(async (a: Record<string, unknown>) => ({ ...a, id: "n1", ts: 1 })) }));
vi.mock("@/lib/pending-actions", () => ring);
const images = vi.hoisted(() => ({ generate: vi.fn() }));
vi.mock("@/lib/harness/clawai-images", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/harness/clawai-images")>()),
  generateClawaiImageBytes: (prompt: string) => images.generate(prompt),
}));

import { GET as listGET, POST as createPOST } from "@/app/setup-api/clawdle/route";
import { DELETE as canvasDELETE, GET as canvasGET } from "@/app/setup-api/clawdle/[id]/route";
import { POST as opsPOST } from "@/app/setup-api/clawdle/[id]/ops/route";
import { GET as eventsGET } from "@/app/setup-api/clawdle/[id]/events/route";
import { POST as assetsPOST } from "@/app/setup-api/clawdle/[id]/assets/route";
import { GET as assetGET } from "@/app/setup-api/clawdle/[id]/assets/[asset]/route";
import { GET as snapshotGET } from "@/app/setup-api/clawdle/[id]/snapshot/route";
import { POST as generatePOST } from "@/app/setup-api/clawdle/[id]/generate/route";
import { POST as presentPOST } from "@/app/setup-api/clawdle/[id]/present/route";
import { ClawaiImageError } from "@/lib/harness/clawai-images";
import { MAX_ASSET_BYTES, MAX_CANVASES, createCanvas, currentCanvasId } from "@/lib/clawdle/store";
import { MAX_OBJECTS, MAX_OPS_PER_CALL } from "@/lib/clawdle/model";
import { z } from "zod";
import { registerClawdleTools } from "../../../mcp/tools/clawdle";
import { captureRegistrar } from "../helpers/mcp-registrar";

vi.setConfig({ testTimeout: 30_000 });

const ORIGIN = "http://clawbox.local";
const API = `${ORIGIN}/setup-api/clawdle`;
/** The MCP server's headers: the bearer and no Origin (it is no browser). */
const AGENT = { authorization: "Bearer test-assistant-bearer", origin: "" };
const EVIL = { origin: "https://evil.example.com" };

const base = fs.mkdtempSync(path.join(os.tmpdir(), "clawdle-routes-"));
const prevRoot = process.env.CLAWBOX_ROOT;
let n = 0;
let root: string;

function req(url: string, method = "GET", body: BodyInit | null = null, headers: Record<string, string> = {}) {
  const all = Object.fromEntries(Object.entries({ origin: ORIGIN, ...headers }).filter(([, v]) => v !== ""));
  return new Request(url, { method, body, headers: all, duplex: "half" } as RequestInit);
}
const jsonReq = (url: string, method: string, body: unknown, headers: Record<string, string> = {}) =>
  req(url, method, JSON.stringify(body), { "content-type": "application/json", ...headers });
const params = (id: string) => ({ params: Promise.resolve({ id }) });

const list = async () => (await listGET(req(API))).json();
const create = async (body: unknown = {}) => (await createPOST(jsonReq(API, "POST", body))).json();
const getDoc = async (id: string) => (await canvasGET(req(`${API}/${id}`), params(id))).json();
const ops = (id: string, body: unknown, headers: Record<string, string> = {}) =>
  opsPOST(jsonReq(`${API}/${id}/ops`, "POST", body, headers), params(id));
const upload = (id: string, bytes: Uint8Array, headers: Record<string, string> = {}) =>
  assetsPOST(req(`${API}/${id}/assets`, "POST", bytes as BodyInit, { "content-length": String(bytes.length), ...headers }), params(id));
const generate = (id: string, body: unknown, headers: Record<string, string> = {}) =>
  generatePOST(jsonReq(`${API}/${id}/generate`, "POST", body, headers), params(id));
const present = (id: string, body: unknown, headers: Record<string, string> = {}) =>
  presentPOST(jsonReq(`${API}/${id}/present`, "POST", body, headers), params(id));

const rect = (id?: string, extra: Record<string, unknown> = {}) =>
  ({ op: "add", object: { ...(id ? { id } : {}), type: "rect", rect: { x: 10, y: 10, width: 100, height: 50 }, ...extra } });

const png = (width: number, height: number, color = "#ff0000") =>
  sharp({ create: { width, height, channels: 3, background: color } }).png().toBuffer();

beforeEach(() => {
  root = path.join(base, `case-${++n}`);
  fs.mkdirSync(root, { recursive: true });
  process.env.CLAWBOX_ROOT = root;
  auth.requireSession.mockReset().mockResolvedValue(null);
  auth.sessionIdentity.mockReset().mockResolvedValue(null);
  ring.pushPendingAction.mockClear();
  images.generate.mockReset();
});

afterAll(() => {
  if (prevRoot === undefined) delete process.env.CLAWBOX_ROOT;
  else process.env.CLAWBOX_ROOT = prevRoot;
  fs.rmSync(base, { recursive: true, force: true });
});

/** The assistant's tool over these routes; the desktop answers that it did what was asked. */
const desktopAsked: Record<string, unknown>[] = [];
vi.mock("../../../mcp/lib/api", () => {
  const api = async (url: string, opts: { method?: string; body?: unknown } = {}) => {
    if (url === "/setup-api/desktop/act") {
      desktopAsked.push(opts.body as Record<string, unknown>);
      return { ok: true, did: "Clawdle is open and in front.", desktop: "Chrome", others: [] };
    }
    const [, id, sub] = url.slice("/setup-api".length).split("/").filter(Boolean);
    const answer = await (!id ? listGET(req(API, "GET", null, AGENT))
      : !sub ? canvasGET(req(`${API}/${id}`, "GET", null, AGENT), params(id))
        : present(id, opts.body, AGENT));
    if (!answer.ok) throw new Error(`${answer.status} for ${url}`);
    return answer.json();
  };
  return { api, apiPost: (url: string, body: unknown) => api(url, { method: "POST", body }), apiBytes: vi.fn(), apiUpload: vi.fn() };
});

describe("the assistant's present mode", () => {
  it("goes in, points at three parts and leaves, and the saved canvas and its undo history are as they were", async () => {
    const id = (await create({ title: "Plan" })).doc.id;
    await ops(id, { ops: [rect("a")] });
    await ops(id, { ops: [rect("b", { rect: { x: 600, y: 400, width: 200, height: 100 } })] });
    await ops(id, { ops: [{ op: "undo" }] });
    const before = await getDoc(id);
    expect(before).toMatchObject({ canUndo: true, canRedo: true });
    const file = path.join(root, "data", "clawdle", id, "canvas.json");
    const saved = fs.readFileSync(file, "utf8");

    const h = captureRegistrar("hermes");
    registerClawdleTools(h.reg);
    const open = async (args: Record<string, unknown>) => {
      const outcome = await h.call("clawdle_open", z.object(h.get("clawdle_open").shape).parse(args));
      if (outcome.isError) throw new Error(JSON.stringify(outcome.error));
    };
    await open({ mode: "present" });
    await open({ mode: "present", point: ["a"] });
    await open({ mode: "present", point: ["600 400 200 100"], point_style: "frame" });
    await open({ mode: "present", canvas: id, point: ["a", "0 0 50 50"] });
    await open({ mode: "window" });
    expect(desktopAsked).toHaveLength(5);

    // Not a byte of the canvas's file, on the way in, there, or on the way out.
    expect(fs.readFileSync(file, "utf8")).toBe(saved);
    expect(await getDoc(id)).toEqual(before);
    expect((await (await ops(id, { ops: [{ op: "redo" }] })).json()).applied[0]).toMatchObject({ op: "redo" });
    expect((await getDoc(id)).doc.objects.map((o: { id: string }) => o.id)).toEqual(["a", "b"]);
  });
});

describe("auth", () => {
  it("answers whatever requireSession answers, on every route, before touching anything", async () => {
    auth.requireSession.mockResolvedValue(NextResponse.json({ error: "Authentication required" }, { status: 401 }));
    const id = "c0123456789ab";
    const answers = [
      await listGET(req(API)),
      await createPOST(jsonReq(API, "POST", {})),
      await canvasGET(req(`${API}/${id}`), params(id)),
      await canvasDELETE(req(`${API}/${id}`, "DELETE"), params(id)),
      await ops(id, { ops: [rect()] }),
      await eventsGET(req(`${API}/${id}/events`), params(id)),
      await upload(id, await png(4, 4)),
      await assetGET(req(`${API}/${id}/assets/x`), { params: Promise.resolve({ id, asset: "x" }) }),
      await snapshotGET(req(`${API}/${id}/snapshot`), params(id)),
      await generate(id, { prompt: "a cat" }),
      await present(id, { surface: "window" }),
    ];
    for (const res of answers) expect(res.status).toBe(401);
    expect(fs.existsSync(path.join(root, "data", "clawdle"))).toBe(false);
    expect(images.generate).not.toHaveBeenCalled();
  });

  it("refuses another site riding the owner's cookie on every write, changing nothing", async () => {
    const { current } = await list();
    const answers = [
      await createPOST(jsonReq(API, "POST", {}, EVIL)),
      await canvasDELETE(req(`${API}/${current}`, "DELETE", null, EVIL), params(current)),
      await ops(current, { ops: [rect()] }, EVIL),
      await upload(current, await png(4, 4), EVIL),
      await generate(current, { prompt: "a cat" }, EVIL),
      await present(current, { surface: "window" }, EVIL),
    ];
    for (const res of answers) {
      expect(res.status).toBe(403);
      expect(await res.json()).toEqual({ error: "Cross-origin request refused.", code: "cross_origin" });
    }
    const after = await list();
    expect(after.canvases).toHaveLength(1);
    expect((await getDoc(current)).doc.rev).toBe(0);
    expect(images.generate).not.toHaveBeenCalled();
    expect(ring.pushPendingAction).not.toHaveBeenCalled();
  });

  it("lets the agent's bearer write with no Origin at all", async () => {
    const { current } = await list();
    const res = await ops(current, { ops: [rect("a")] }, AGENT);
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ rev: 1 });
  });
});

describe("the canvases", () => {
  it("gives a fresh box one blank white canvas on its first read, which `current` names", async () => {
    const first = await list();
    expect(first.canvases).toEqual([{ id: first.current, title: "Untitled", rev: 0, createdAt: expect.any(Number), updatedAt: expect.any(Number), presented: null }]);
    expect((await list()).current).toBe(first.current);
    const res = await canvasGET(req(`${API}/current`), params("current"));
    expect(res.headers.get("cache-control")).toBe("no-store");
    const view = await res.json();
    expect(view).toMatchObject({ canUndo: false, canRedo: false, presented: null });
    expect(view.doc).toEqual({ id: first.current, title: "Untitled", width: 1600, height: 1000, objects: [], rev: 0 });
    const dir = path.join(root, "data", "clawdle");
    expect(JSON.parse(fs.readFileSync(path.join(dir, "current.json"), "utf8"))).toEqual({ id: first.current });
    expect(fs.existsSync(path.join(dir, first.current, "canvas.json"))).toBe(true);
  });

  it("makes a blank canvas on POST, sized and named as asked, which becomes current", async () => {
    const before = (await list()).current;
    const res = await createPOST(jsonReq(API, "POST", { title: "Login flow", width: 800, height: 600 }));
    expect(res.status).toBe(201);
    const made = await res.json();
    expect(made.doc).toMatchObject({ title: "Login flow", width: 800, height: 600, objects: [], rev: 0 });
    expect(made.doc.id).not.toBe(before);
    expect((await list()).current).toBe(made.doc.id);
    // No body at all is a default canvas too.
    expect((await createPOST(req(API, "POST"))).status).toBe(201);
    for (const body of [{ title: "" }, { width: 0 }, { height: 99999 }, { width: "800" }]) {
      const bad = await createPOST(jsonReq(API, "POST", body));
      expect(bad.status).toBe(400);
    }
    expect((await createPOST(req(API, "POST", "[1]", { "content-type": "application/json" }))).status).toBe(400);
  });

  it("deletes a canvas, its files with it, and moves current to the newest one left", async () => {
    const a = (await create({ title: "A" })).doc.id;
    const b = (await create({ title: "B" })).doc.id;
    const res = await canvasDELETE(req(`${API}/current`, "DELETE"), params("current"));
    expect(await res.json()).toEqual({ ok: true, current: a });
    expect(fs.existsSync(path.join(root, "data", "clawdle", b))).toBe(false);
    expect((await canvasGET(req(`${API}/${b}`), params(b))).status).toBe(404);
    expect((await canvasDELETE(req(`${API}/${b}`, "DELETE"), params(b))).status).toBe(404);
    expect(await (await canvasDELETE(req(`${API}/${a}`, "DELETE"), params(a))).json()).toEqual({ ok: true, current: null });
    // The next read makes a blank one again.
    const again = await list();
    expect(again.canvases).toHaveLength(1);
    expect(again.current).not.toBe(a);
  });

  it(`keeps at most ${MAX_CANVASES} canvases`, async () => {
    for (let i = 0; i < MAX_CANVASES; i++) expect((await createPOST(jsonReq(API, "POST", {}))).status).toBe(201);
    const res = await createPOST(jsonReq(API, "POST", {}));
    expect(res.status).toBe(409);
    expect((await res.json()).code).toBe("too_many_canvases");
  });
});

describe("POST ops", () => {
  it("applies a call whole, one rev per op, and keeps it on disk", async () => {
    const { current } = await list();
    const res = await ops(current, { ops: [rect("a"), { op: "add", object: { type: "text", at: { x: 5, y: 5 }, text: "hi" } }] });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toMatchObject({ rev: 2, canUndo: true, canRedo: false });
    expect(body.applied.map((op: { object: { id: string } }) => op.object.id)).toEqual(["a", "o2"]);
    const stored = JSON.parse(fs.readFileSync(path.join(root, "data", "clawdle", current, "canvas.json"), "utf8"));
    expect(stored.doc.rev).toBe(2);
    expect(stored.doc.objects).toHaveLength(2);
    expect(fs.readdirSync(path.join(root, "data", "clawdle", current)).filter((f) => f.endsWith(".tmp"))).toEqual([]);
  });

  it("refuses a bad call whole, naming the op, and changes nothing", async () => {
    const { current } = await list();
    const res = await ops(current, { ops: [rect("a"), rect("b", { color: "url(#x)" })] });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: "color must be a hex colour such as #ef4444.", code: "bad_color", index: 1 });
    expect((await getDoc(current)).doc).toMatchObject({ rev: 0, objects: [] });
  });

  it("holds every cap with its code", async () => {
    const { current } = await list();
    const tooMany = await ops(current, { ops: Array.from({ length: 501 }, () => ({ op: "clear" })) });
    expect(tooMany.status).toBe(413);
    expect((await tooMany.json()).code).toBe("too_many_ops");
    const huge = await opsPOST(req(`${API}/${current}/ops`, "POST", JSON.stringify({ ops: [{ op: "rename", title: "x".repeat(3 * 1024 * 1024) }] })), params(current));
    expect(huge.status).toBe(413);
    expect((await huge.json()).code).toBe("too_large");
    expect((await (await ops(current, { ops: [rect()], clientId: "../x" })).json()).code).toBe("bad_client_id");
    expect((await (await ops(current, [rect()])).json()).code).toBe("invalid_body");
    expect((await (await ops(current, { ops: "clear" })).json()).code).toBe("bad_ops");
    expect((await getDoc(current)).doc.rev).toBe(0);
  });

  it("shares one undo timeline: the agent undoes the owner's drawing, the owner redoes it", async () => {
    const { current } = await list();
    await ops(current, { ops: [rect("mine")] });
    const undone = await ops(current, { ops: [{ op: "undo" }] }, AGENT);
    expect(await undone.json()).toMatchObject({ rev: 2, canUndo: false, canRedo: true });
    expect((await getDoc(current)).doc.objects).toEqual([]);
    await ops(current, { ops: [{ op: "redo" }] });
    expect((await getDoc(current)).doc.objects.map((o: { id: string }) => o.id)).toEqual(["mine"]);
    const nothing = await ops(current, { ops: [{ op: "redo" }] }, AGENT);
    expect(nothing.status).toBe(409);
    expect((await nothing.json()).code).toBe("nothing_to_redo");
  });
});

describe("hostile ids", () => {
  const HOSTILE = ["..", "../../etc", "a/b", "%2e%2e", "C1", "x".repeat(41), "c1\u0000", "c1.json", " c1"];

  it.each(HOSTILE)("answers %j with 404 on every route and writes nothing", async (id) => {
    await list();
    const answers = [
      await canvasGET(req(`${API}/x`), params(id)),
      await canvasDELETE(req(`${API}/x`, "DELETE"), params(id)),
      await ops(id, { ops: [rect()] }),
      await eventsGET(req(`${API}/x/events`), params(id)),
      await upload(id, await png(4, 4)),
      await assetGET(req(`${API}/x/assets/y`), { params: Promise.resolve({ id, asset: `${"a".repeat(32)}.png` }) }),
      await snapshotGET(req(`${API}/x/snapshot`), params(id)),
      await generate(id, { prompt: "a cat" }),
      await present(id, { surface: "window" }),
    ];
    for (const res of answers) {
      expect(res.status).toBe(404);
      expect((await res.json()).code).toBe("not_found");
    }
    expect(images.generate).not.toHaveBeenCalled();
    expect(fs.readdirSync(base).every((name) => name.startsWith("case-"))).toBe(true);
    expect(fs.readdirSync(path.join(root, "data", "clawdle")).sort()).toHaveLength(2);
  });

  it.each(["../canvas.json", "x.png", `${"a".repeat(32)}.svg`, `${"a".repeat(32)}.png/../../canvas.json`])(
    "answers asset %j with 404",
    async (asset) => {
      const { current } = await list();
      const res = await assetGET(req(`${API}/${current}/assets/x`), { params: Promise.resolve({ id: current, asset }) });
      expect(res.status).toBe(404);
    },
  );
});

describe("assets", () => {
  it("stores a picture by its bytes, serves it back, and lets an image object use it", async () => {
    const { current } = await list();
    const bytes = await png(64, 32);
    const res = await upload(current, bytes);
    expect(res.status).toBe(201);
    const saved = await res.json();
    expect(saved).toEqual({ asset: expect.stringMatching(/^[0-9a-f]{32}\.png$/), bytes: bytes.length, mime: "image/png", width: 64, height: 32 });
    expect((await (await upload(current, bytes, AGENT)).json()).asset).toBe(saved.asset);
    const served = await assetGET(req(`${API}/${current}/assets/${saved.asset}`), { params: Promise.resolve({ id: current, asset: saved.asset }) });
    expect(served.headers.get("content-type")).toBe("image/png");
    expect(served.headers.get("x-content-type-options")).toBe("nosniff");
    expect(Buffer.from(await served.arrayBuffer()).equals(bytes)).toBe(true);
    // The upload alone drew nothing.
    expect((await getDoc(current)).doc.objects).toEqual([]);
    const placed = await ops(current, { ops: [{ op: "add", object: { type: "image", asset: saved.asset, rect: { x: 0, y: 0, width: 64, height: 32 } } }] });
    expect(placed.status).toBe(200);
    const unknown = await ops(current, { ops: [{ op: "add", object: { type: "image", asset: `${"0".repeat(32)}.png`, rect: { x: 0, y: 0, width: 4, height: 4 } } }] });
    expect(unknown.status).toBe(409);
    expect((await unknown.json()).code).toBe("no_such_asset");
  });

  it("takes PNG, JPEG and WebP by their signature, and nothing else", async () => {
    const { current } = await list();
    const jpeg = await sharp({ create: { width: 8, height: 8, channels: 3, background: "#00ff00" } }).jpeg().toBuffer();
    const webp = await sharp({ create: { width: 8, height: 8, channels: 3, background: "#0000ff" } }).webp().toBuffer();
    expect((await (await upload(current, jpeg)).json()).asset).toMatch(/\.jpg$/);
    expect((await (await upload(current, webp)).json()).asset).toMatch(/\.webp$/);
    const svg = new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>');
    const refused = await upload(current, svg, { "content-type": "image/png" });
    expect(refused.status).toBe(415);
    expect((await refused.json()).code).toBe("unsupported_type");
    expect((await upload(current, new Uint8Array(0))).status).toBe(400);
  });

  it("refuses a picture over the cap before reading it", async () => {
    const { current } = await list();
    const res = await assetsPOST(
      req(`${API}/${current}/assets`, "POST", new Uint8Array(16) as BodyInit, { "content-length": String(MAX_ASSET_BYTES + 1) }),
      params(current),
    );
    expect(res.status).toBe(413);
    expect((await res.json()).code).toBe("too_large");
  });

  it("refuses a picture of no declared length that may have been cut at 10 MB (TASK-4279)", async () => {
    const { current } = await list();
    const bytes = new Uint8Array(MAX_ASSET_BYTES - 100);
    bytes.set(await png(8, 8));
    const res = await upload(current, bytes, { "content-length": "" });
    expect(res.status).toBe(400);
    expect((await res.json()).code).toBe("incomplete");
  });
});

describe("GET snapshot", () => {
  it("draws the canvas on the server as a PNG fitted to max, under 700,000 bytes", async () => {
    const { current } = await list();
    const { asset } = await (await upload(current, await png(40, 40, "#0000ff"))).json();
    await ops(current, {
      ops: [
        { op: "add", object: { type: "line", from: { x: 0, y: 500 }, to: { x: 1600, y: 500 }, color: "#ff0000", strokeWidth: 60 } },
        { op: "add", object: { type: "image", asset, rect: { x: 1200, y: 0, width: 400, height: 250 } } },
      ],
    }, AGENT);
    const res = await snapshotGET(req(`${API}/current/snapshot?max=400`), params("current"));
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("image/png");
    expect(res.headers.get("x-clawdle-rev")).toBe("2");
    const bytes = Buffer.from(await res.arrayBuffer());
    expect(bytes.length).toBeLessThanOrEqual(700_000);
    expect(bytes.subarray(0, 8).toString("hex")).toBe("89504e470d0a1a0a");
    const { data, info } = await sharp(bytes).removeAlpha().raw().toBuffer({ resolveWithObject: true });
    expect(info).toMatchObject({ width: 400, height: 250 });
    const at = (x: number, y: number) => [...data.subarray((y * info.width + x) * 3, (y * info.width + x) * 3 + 3)];
    expect(at(100, 125)).toEqual([255, 0, 0]);
    expect(at(380, 20)).toEqual([0, 0, 255]);
    expect(at(100, 20)).toEqual([255, 255, 255]);
  });

  it("answers 503 renderer_unavailable when sharp cannot load", async () => {
    const { current } = await list();
    vi.doMock("sharp", () => {
      throw new Error("Could not load the sharp module");
    });
    vi.resetModules();
    try {
      const { GET } = await import("@/app/setup-api/clawdle/[id]/snapshot/route");
      const res = await GET(req(`${API}/${current}/snapshot`), params(current));
      expect(res.status).toBe(503);
      expect((await res.json()).code).toBe("renderer_unavailable");
    } finally {
      vi.doUnmock("sharp");
      vi.resetModules();
    }
  });
});

describe("POST generate", () => {
  it("stores the picture and places it through the ops path, fitted into 60% of the page", async () => {
    const { current } = await list();
    images.generate.mockResolvedValue({ bytes: await png(512, 256, "#00ff00"), extension: "png" });
    const res = await generate(current, { prompt: "  a green field  " }, AGENT);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(images.generate).toHaveBeenCalledWith("a green field");
    expect(body).toEqual({
      asset: expect.stringMatching(/^[0-9a-f]{32}\.png$/),
      object: { id: "o1", type: "image", asset: body.asset, rect: { x: 320, y: 260, width: 960, height: 480 } },
      rev: 1,
    });
    expect((await getDoc(current)).doc.objects).toEqual([body.object]);
    const served = await assetGET(req(`${API}/${current}/assets/${body.asset}`), { params: Promise.resolve({ id: current, asset: body.asset }) });
    expect(served.status).toBe(200);
  });

  it("puts it where the rect says", async () => {
    const { current } = await list();
    images.generate.mockResolvedValue({ bytes: await png(16, 16), extension: "png" });
    const body = await (await generate(current, { prompt: "dot", rect: { x: 1, y: 2, width: 30, height: 40 } })).json();
    expect(body.object.rect).toEqual({ x: 1, y: 2, width: 30, height: 40 });
  });

  it("passes the image module's status and sentence through, with a code", async () => {
    const { current } = await list();
    images.generate.mockRejectedValueOnce(new ClawaiImageError(429, "Today's pictures are used up."));
    const spent = await generate(current, { prompt: "a cat" });
    expect(spent.status).toBe(429);
    expect(await spent.json()).toEqual({ error: "Today's pictures are used up.", code: "allowance" });
    images.generate.mockRejectedValueOnce(Object.assign(new ClawaiImageError(409, "Local-only AI is on."), { code: "cloud_ai_locked" }));
    const locked = await generate(current, { prompt: "a cat" });
    expect(locked.status).toBe(409);
    expect(await locked.json()).toEqual({ error: "Local-only AI is on.", code: "cloud_ai_locked" });
    expect((await getDoc(current)).doc.rev).toBe(0);
  });

  it("checks the prompt and the rect before paying for a picture", async () => {
    const { current } = await list();
    for (const body of [{}, { prompt: "   " }, { prompt: "x".repeat(2001) }]) {
      const res = await generate(current, body);
      expect(res.status).toBe(400);
      expect((await res.json()).code).toBe("bad_prompt");
    }
    const bad = await generate(current, { prompt: "a cat", rect: { x: 0, y: 0, width: -5, height: 5 } });
    expect(bad.status).toBe(400);
    expect((await bad.json()).code).toBe("out_of_range");
    expect(images.generate).not.toHaveBeenCalled();
  });

  it("refuses a full canvas before paying for a picture, with a rect or without", async () => {
    const { current } = await list();
    for (let i = 0; i < MAX_OBJECTS; i += MAX_OPS_PER_CALL) {
      const batch = Array.from({ length: MAX_OPS_PER_CALL }, (_, k) => rect(`r${i + k}`));
      expect((await ops(current, { ops: batch })).status).toBe(200);
    }
    for (const body of [{ prompt: "a cat" }, { prompt: "a cat", rect: { x: 0, y: 0, width: 50, height: 50 } }]) {
      const res = await generate(current, body);
      expect(res.status).toBe(413);
      expect((await res.json()).code).toBe("too_many_objects");
    }
    expect(images.generate).not.toHaveBeenCalled();
  });
});

describe("the current canvas, kept honest", () => {
  it("passes over a pointed canvas whose file no longer opens", async () => {
    const good = (await create({ title: "Good" })).doc.id;
    const dir = path.join(root, "data", "clawdle");
    fs.mkdirSync(path.join(dir, "cbroken"), { recursive: true });
    fs.writeFileSync(path.join(dir, "cbroken", "canvas.json"), "{ not json");
    fs.writeFileSync(path.join(dir, "current.json"), JSON.stringify({ id: "cbroken" }));
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      expect(await currentCanvasId()).toBe(good);
      const { current, canvases } = await list();
      expect(current).toBe(good);
      expect(canvases.map((c: { id: string }) => c.id)).toEqual([good]);
      expect((await canvasGET(req(`${API}/current`), params("current"))).status).toBe(200);
    } finally {
      warn.mockRestore();
    }
  });

  it("leaves no canvas behind when making it current fails", async () => {
    const dir = path.join(root, "data", "clawdle");
    // current.json as a folder that is not empty: the rename over it fails.
    fs.mkdirSync(path.join(dir, "current.json", "x"), { recursive: true });
    await expect(createCanvas({ title: "Half" })).rejects.toThrow();
    expect(fs.readdirSync(dir).filter((name) => name !== "current.json")).toEqual([]);
  });
});

describe("POST present", () => {
  it("records the surface, makes the canvas current and rings the desktop ONCE to open it", async () => {
    const first = (await create({ title: "First" })).doc.id;
    await create({ title: "Second" });
    const res = await present(first, { surface: "window" }, AGENT);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, id: first, presented: { surface: "window", ts: expect.any(Number) } });
    expect(ring.pushPendingAction).toHaveBeenCalledTimes(1);
    expect(ring.pushPendingAction).toHaveBeenCalledWith({ type: "open_app", appId: "clawdle", target: { canvasId: first, mode: "window" } });
    const after = await list();
    expect(after.current).toBe(first);
    expect(after.canvases.find((c: { id: string }) => c.id === first).presented).toMatchObject({ surface: "window" });
    // Presenting is not an edit.
    expect((await getDoc(first)).doc.rev).toBe(0);
  });

  it("opens the mini mode the same way, and rings nothing for the chat", async () => {
    const { current } = await list();
    await present(current, { surface: "mini" });
    expect(ring.pushPendingAction).toHaveBeenLastCalledWith({ type: "open_app", appId: "clawdle", target: { canvasId: current, mode: "mini" } });
    ring.pushPendingAction.mockClear();
    const chat = await (await present("current", { surface: "chat" })).json();
    expect(chat).toMatchObject({ id: current, presented: { surface: "chat" } });
    expect(ring.pushPendingAction).not.toHaveBeenCalled();
    expect((await getDoc(current)).presented).toMatchObject({ surface: "chat" });
  });

  it("rings no desktop when the assistant has opened the window itself (ask: false), and records it all the same", async () => {
    const { current } = await list();
    for (const surface of ["window", "mini"]) {
      const res = await present(current, { surface, ask: false }, AGENT);
      expect(await res.json()).toMatchObject({ ok: true, id: current, presented: { surface } });
      expect((await list()).canvases[0].presented).toMatchObject({ surface });
    }
    expect(ring.pushPendingAction).not.toHaveBeenCalled();
    await present(current, { surface: "window" }, AGENT);
    expect(ring.pushPendingAction).toHaveBeenCalledTimes(1);
  });

  it("makes a canvas current for present mode and leaves its record alone, on the way out too, and only then", async () => {
    const first = (await create({ title: "First" })).doc.id;
    await present(first, { surface: "chat" });
    const { presented } = await getDoc(first);
    await create({ title: "Second" });
    for (const surface of ["present", "window"]) {
      expect(await (await present(first, { surface, ask: false }, AGENT)).json()).toEqual({ ok: true, id: first, presented });
      expect((await list()).current).toBe(first);
      expect((await getDoc(first)).presented).toEqual(presented);
    }
    // Out of it: a window is a window again.
    await present(first, { surface: "window", ask: false }, AGENT);
    expect((await getDoc(first)).presented).toMatchObject({ surface: "window" });
  });

  it("records a window opened on another canvas after present mode was left by hand", async () => {
    const { current: first } = await list();
    const second = (await create({ title: "Two" })).doc.id;
    await present(second, { surface: "chat" });
    await present(first, { surface: "present", ask: false }, AGENT);
    await present(second, { surface: "window", ask: false }, AGENT);
    expect((await getDoc(second)).presented).toMatchObject({ surface: "window" });
  });

  it("leaves both records alone when two desktops present two canvases at once", async () => {
    const { current: first } = await list();
    const second = (await create({ title: "Two" })).doc.id;
    for (const surface of ["present", "window"]) for (const id of [first, second]) await present(id, { surface, ask: false }, AGENT);
    for (const id of [first, second]) expect((await getDoc(id)).presented).toBeNull();
  });

  it("refuses a surface it does not know", async () => {
    const { current } = await list();
    const res = await present(current, { surface: "fullscreen" });
    expect(res.status).toBe(400);
    expect((await res.json()).code).toBe("bad_surface");
    expect(ring.pushPendingAction).not.toHaveBeenCalled();
  });
});
