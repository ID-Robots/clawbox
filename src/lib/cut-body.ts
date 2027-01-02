/**
 * For a route that hands a request body on, or stores one of up to 10 MB (TASK-4279). Next keeps the first
 * 10 MB of a body that passes src/proxy.ts and drops the rest without telling
 * the route, so the server behind it would take the cut body for a whole one.
 * Such a route refuses what it can only pass on cut; src/lib/behind-proxy.ts is
 * the way for one that must take more. SERVER ONLY.
 */
const KEPT_BYTES = 10 * 1024 * 1024;
/** The read that crosses the limit is dropped whole, and Node reads a socket 64 KB at a time. */
const READ_BYTES = 64 * 1024;

export const CUT_BODY_MESSAGE = "This request is over 10 MB, more than the ClawBox passes on.";

/** Has this request declared more than reaches the route? Answer 413 then. */
export function bodyIsCut(request: Request): boolean {
  return Number(request.headers.get("content-length")) > KEPT_BYTES;
}

/** The body to hand on: one that declared no length fails at its end when it may have been cut there. */
export function uncutBody(request: Request): ReadableStream<Uint8Array> | null {
  if (!request.body || request.headers.has("content-length")) return request.body;
  let total = 0;
  return request.body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      total += chunk.byteLength;
      controller.enqueue(chunk);
    },
    flush(controller) {
      if (total > KEPT_BYTES - READ_BYTES) controller.error(new Error(CUT_BODY_MESSAGE));
    },
  }));
}
