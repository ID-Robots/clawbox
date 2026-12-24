"use client";

import { applyOps, blankDoc, canRedo, canUndo, type CanvasContent, type ClawdleDoc, type ClawdleOp, type History, type NewObject } from "@/lib/clawdle/model";
import { loadCanvasImages } from "@/components/clawdle/assets";
import { bitmapToBlob, createBitmap, renderPage } from "@/components/screenshot/render";
import { json, wait, type AppAsk, type AppBox } from "./app-boxes";

const API = "/setup-api/clawdle";

interface Canvas { doc: ClawdleDoc; history?: History<CanvasContent>; updatedAt: number; watchers: Set<ReadableStreamDefaultController<Uint8Array>> }

/** Pictures put on a canvas here, by their address: an `<img>` asks past `fetch` (see heldAddress). */
const pictures = new Map<string, string>();
export const canvasPicture = (path: string): string | undefined => pictures.get(path);

/** The pretend box's answers for Clawdle: real canvases kept in memory, with the box's own rules for every change. */
export function clawdleBox({ state, locale }: AppAsk): AppBox {
  const bg = locale === "bg";
  const say = (en: string, inBg: string) => (bg ? inBg : en);
  const canvases = new Map<string, Canvas>();
  let current = "";
  let made = 0;
  const make = (title: string, width?: number, height?: number, ops: ClawdleOp[] = [], age = 0): Canvas => {
    const id = `canvas-${(made += 1)}`;
    let doc = blankDoc(id, { title, width, height });
    const drawn = ops.length > 0 ? applyOps(doc, ops) : null;
    if (drawn?.ok) doc = drawn.doc;
    const canvas: Canvas = { doc, updatedAt: Date.now() - age, watchers: new Set() };
    canvases.set(id, canvas);
    current = id;
    return canvas;
  };
  const add = (object: NewObject): ClawdleOp => ({ op: "add", object });
  const plan: ClawdleOp[] = [
    add({ type: "rect", rect: { x: 180, y: 220, width: 620, height: 420 }, color: "#111827", strokeWidth: 6 }),
    add({ type: "rect", rect: { x: 860, y: 220, width: 360, height: 420 }, color: "#16a34a", strokeWidth: 6 }),
    add({ type: "text", at: { x: 380, y: 400 }, text: say("Kitchen", "Кухня"), color: "#111827", fontSize: 56 }),
    add({ type: "text", at: { x: 900, y: 400 }, text: say("Greenhouse", "Оранжерия"), color: "#16a34a", fontSize: 48 }),
    add({ type: "arrow", from: { x: 760, y: 730 }, to: { x: 870, y: 610 }, color: "#ef4444", strokeWidth: 8 }),
    add({ type: "text", at: { x: 470, y: 740 }, text: say("a door here?", "врата тук?"), color: "#ef4444", fontSize: 44 }),
    add({ type: "pen", points: [[200, 170], [330, 140], [470, 172], [610, 142], [780, 168]].map(([x, y]) => ({ x, y })), color: "#3b82f6", strokeWidth: 5 }),
  ];
  if (state !== "new") { make(say("Shopping list", "Списък за пазар"), 1200, 800, [], 3 * 86_400_000); make(say("Garden plan", "План на градината"), 1400, 900, plan, 7_200_000); } else make(say("Untitled", "Без име"));

  const encoder = new TextEncoder();
  const send = (to: ReadableStreamDefaultController<Uint8Array>, event: string, data: unknown) => { try { to.enqueue(encoder.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`)); } catch { /* that window is gone */ } };
  const view = (canvas: Canvas) => ({ doc: canvas.doc, canUndo: !!canvas.history && canUndo(canvas.history), canRedo: !!canvas.history && canRedo(canvas.history) });

  return async ({ method, url, body, raw }) => {
    if (url.pathname === API) {
      await wait(120);
      if (method === "POST") {
        const side = (value: unknown) => (typeof value === "number" ? Math.round(value) : undefined);
        const canvas = make(typeof body.title === "string" ? body.title : say("Untitled", "Без име"), side(body.width), side(body.height));
        return json({ ...view(canvas), presented: null }, 201);
      }
      return json({ current, canvases: [...canvases.values()].sort((a, b) => b.updatedAt - a.updatedAt).map(({ doc, updatedAt }) => ({ id: doc.id, title: doc.title, updatedAt, width: doc.width, height: doc.height, objects: doc.objects.length, presented: null })) });
    }
    const [, id = "", what = "", asset = ""] = new RegExp(`^${API}/([^/]+)(?:/([^/]+))?(?:/([^/]+))?$`).exec(url.pathname) ?? [];
    const canvas = canvases.get(id === "current" ? current : decodeURIComponent(id));
    // A canvas the chat's own pretend box drew is that box's to answer for.
    if (!canvas) return null;
    if (what === "events") {
      let own: ReadableStreamDefaultController<Uint8Array>;
      return new Response(new ReadableStream<Uint8Array>({
        start(to) { own = to; canvas.watchers.add(to); send(to, "doc", view(canvas)); },
        cancel() { canvas.watchers.delete(own); },
      }), { headers: { "content-type": "text/event-stream" } });
    }
    if (what === "ops" && method === "POST") {
      await wait(60);
      const done = applyOps(canvas.doc, body.ops, { history: canvas.history });
      if (!done.ok) return json({ error: done.error, code: done.code, index: done.index }, done.status);
      Object.assign(canvas, { doc: done.doc, history: done.history, updatedAt: Date.now() });
      const { canUndo: undo, canRedo: redo } = view(canvas);
      const first = done.doc.rev - done.applied.length + 1;
      done.applied.forEach((op, i) => canvas.watchers.forEach((to) => send(to, "op", { rev: first + i, op, actor: "owner", clientId: body.clientId ?? null, canUndo: undo, canRedo: redo })));
      return json({ rev: done.doc.rev, applied: done.applied, canUndo: undo, canRedo: redo });
    }
    if (what === "assets" && method === "POST" && raw instanceof Blob) {
      await wait(300);
      // Named as the box names them: 32 hexadecimal digits and the kind.
      const name = `${crypto.randomUUID().replaceAll("-", "")}.${raw.type === "image/jpeg" ? "jpg" : raw.type === "image/webp" ? "webp" : "png"}`;
      pictures.set(`${API}/${canvas.doc.id}/assets/${name}`, URL.createObjectURL(raw));
      return json({ asset: name, bytes: raw.size, mime: raw.type }, 201);
    }
    if (what === "assets" && asset) {
      const held = pictures.get(url.pathname);
      return held ? new Response(await (await fetch(held)).blob()) : json({ error: "No such picture.", code: "not_found" }, 404);
    }
    if (what === "snapshot") {
      const { width, height, objects, id: name } = canvas.doc;
      const picture = createBitmap(width, height);
      renderPage(picture, { width, height, objects }, await loadCanvasImages(name, objects));
      return new Response(await bitmapToBlob(picture, "png"), { headers: { "content-type": "image/png" } });
    }
    if (!what && method === "DELETE") {
      canvases.delete(canvas.doc.id);
      canvas.watchers.forEach((to) => send(to, "deleted", { id: canvas.doc.id }));
      if (canvases.size === 0) make(say("Untitled", "Без име"));
      current = [...canvases.keys()].pop()!;
      return json({ ok: true, current });
    }
    return what ? null : json(view(canvas));
  };
}
