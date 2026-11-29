/**
 * GET /setup-api/clawdle/<id>/events — one canvas, live, as Server-Sent Events.
 *
 *   event: doc      data: {doc, canUndo, canRedo, presented}   first, always
 *   event: op       data: {rev, op, actor, clientId, canUndo, canRedo}
 *                   one per APPLIED op, in rev order — a call that drew ten
 *                   shapes arrives as ten frames, revs doc.rev+1, +2, …
 *   event: deleted  data: {id}                                 then the end
 *
 * The doc and the subscription are taken in the same tick (store.ts
 * subscribeCanvas), so every op after the doc frame is on the stream and
 * none before it is. A client that misses a rev — or reconnects, which
 * starts with a fresh `doc` — refetches. A comment line every 15 s keeps
 * proxies from closing an idle stream.
 *
 * A stream opened on a person's session ends when that session does,
 * re-judged every SESSION_RECHECK_MS (the prime-radiant ingest stream's
 * rule); the agent's bearer is never re-judged. A client that goes away is
 * unsubscribed at once.
 */
import { requireSession, sessionIdentity } from "@/lib/route-auth";
import { canvasIdOf, failure, noSuchCanvas } from "@/lib/clawdle/route-helpers";
import { MAX_DOC_BYTES, readCanvas, subscribeCanvas, type CanvasEvent, type CanvasView } from "@/lib/clawdle/store";

export const dynamic = "force-dynamic";

const HEARTBEAT_MS = 15_000;
const SESSION_RECHECK_MS = 5_000;
const HIGH_WATER_BYTES = 64 * 1024;
/**
 * How far past the high-water mark a connection's unread frames may pile up
 * before it is dropped: a few of the largest frame there is (an undo carries
 * the whole canvas, up to MAX_DOC_BYTES), so a reader that is only slow keeps
 * its stream.
 */
const MAX_QUEUED_BYTES = 4 * MAX_DOC_BYTES;

function frame(event: string, data: unknown): string {
  return `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
}

function docFrame(view: CanvasView) {
  return { doc: view.doc, canUndo: view.canUndo, canRedo: view.canRedo, presented: view.presented };
}

export async function GET(request: Request, ctx: { params: Promise<{ id: string }> }) {
  const denied = await requireSession(request);
  if (denied) return denied;
  // Only a person's cookie runs out mid-stream; the assistant's bearer and the
  // test harness were let in without one. Judged now, before the read below:
  // a cookie that runs out during it still gets the re-check.
  const onSession = (await sessionIdentity(request)) !== null;
  let id: string | null;
  try {
    id = await canvasIdOf(ctx);
    if (!id || !(await readCanvas(id))) return noSuchCanvas();
  } catch (err) {
    return failure(err, "events");
  }
  const canvasId = id;

  const encoder = new TextEncoder();
  let cleanup = () => {};
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      let closed = false;
      const send = (text: string) => {
        if (closed) return;
        if ((controller.desiredSize ?? 0) < -MAX_QUEUED_BYTES) {
          // A reader that stopped reading: its connection goes (and what was
          // queued for it) rather than every frame piling up here. It comes
          // back to a fresh doc frame, so it misses nothing.
          closed = true;
          cleanup();
          controller.error(new Error("the stream's reader fell too far behind"));
          return;
        }
        try {
          controller.enqueue(encoder.encode(text));
        } catch {
          close();
        }
      };
      const close = () => {
        if (closed) return;
        closed = true;
        cleanup();
        try {
          controller.close();
        } catch {
          /* already closed */
        }
      };

      const onEvent = (e: CanvasEvent) => {
        if (e.type === "deleted") {
          send(frame("deleted", { id: e.id }));
          close();
          return;
        }
        send(frame("op", { rev: e.rev, op: e.op, actor: e.actor, clientId: e.clientId, canUndo: e.canUndo, canRedo: e.canRedo }));
      };
      const sub = subscribeCanvas(canvasId, onEvent);
      if (!sub) {
        // Deleted between the read above and the subscription.
        send(frame("deleted", { id: canvasId }));
        close();
        return;
      }
      send(frame("doc", docFrame(sub.view)));

      const heartbeat = setInterval(() => send(": ping\n\n"), HEARTBEAT_MS);
      heartbeat.unref?.();
      const sessionCheck = onSession
        ? setInterval(() => {
          void sessionIdentity(request).then((who) => { if (!who) close(); }, () => {});
        }, SESSION_RECHECK_MS)
        : null;
      sessionCheck?.unref?.();
      const onAbort = () => close();
      request.signal.addEventListener("abort", onAbort, { once: true });
      cleanup = () => {
        clearInterval(heartbeat);
        if (sessionCheck) clearInterval(sessionCheck);
        sub.unsubscribe();
        request.signal.removeEventListener("abort", onAbort);
      };
      if (closed) cleanup();
      // Gone during the read above: its abort fired before anyone listened.
      else if (request.signal.aborted) close();
    },
    cancel() {
      cleanup();
    },
  }, { highWaterMark: HIGH_WATER_BYTES, size: (chunk) => chunk?.byteLength ?? 0 });

  return new Response(stream, {
    status: 200,
    headers: {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-store",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    },
  });
}
