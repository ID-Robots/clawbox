/**
 * The upload routes whose big bodies skip src/proxy.ts (TASK-4279).
 *
 * Next copies every request body that passes the proxy into memory, without
 * backpressure, and hands the route only the first 10 MB of it
 * (next/dist/server/body-streams.js): a 12 MB upload landed cut and was
 * answered `ok`. Raising that limit would hold whole uploads in RAM, so a body
 * that can pass it is left out of the proxy's matcher for these paths
 * (`config.matcher` in src/proxy.ts) and streams straight to the route.
 *
 * EVERY method of a route named there is exported through `behindProxy`, which
 * runs the same `proxy()` first: the Host allow-list, the session, the MCP
 * bearer, the non-owner rules and the update lock answer as they do in front
 * of any other route. SERVER ONLY.
 */
import { NextRequest } from "next/server";
import { proxy } from "@/proxy";

/** A body handed on as it is asked for; what the route leaves unread is `drain`ed, never cancelled. */
function readThrough(body: ReadableStream<Uint8Array>) {
  const reader = body.getReader();
  const drain = async () => {
    try {
      while (!(await reader.read()).done);
    } catch { /* the client went away */ }
  };
  const stream = new ReadableStream<Uint8Array>({
    async pull(controller) {
      const { done, value } = await reader.read();
      if (done) controller.close();
      else controller.enqueue(value);
    },
    // Cancelling the request's own body closes the connection, and the browser
    // would see a network error instead of the refusal.
    cancel: () => void drain(),
  }, { highWaterMark: 0 });
  return { stream, drain };
}

/** `handler` with src/proxy.ts applied to the request first. */
export function behindProxy(handler: (req: NextRequest) => Promise<Response>) {
  return async (req: NextRequest): Promise<Response> => {
    const body = req.body ? readThrough(req.body) : null;
    try {
      const verdict = await proxy(req);
      if (verdict.headers.get("x-middleware-next") !== "1") return verdict;
      const res = await handler(body ? new NextRequest(req, { body: body.stream, duplex: "half" }) : req);
      verdict.headers.forEach((value, name) => {
        if (!name.startsWith("x-middleware-")) res.headers.set(name, value);
      });
      return res;
    } finally {
      // The answer waits for the rest of the body, as it does behind the proxy:
      // one sent in the middle of an upload can reach the client as a reset.
      await body?.drain();
    }
  };
}
