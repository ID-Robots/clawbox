// What every /setup-api/clawdle route shares (TASK-2881): the refusal shape
// ({error, code}, never cached), who is acting, the canvas id of the URL and
// a capped raw body. Server only — the routes import it, mcp/ does not.

import { NextResponse } from "next/server";
import { boundedBody } from "@/lib/bounded-body";
import { uncutBody } from "@/lib/cut-body";
import { verifyMcpBearer } from "@/lib/mcp-token";
import { SnapshotUnavailableError } from "./snapshot";
import { ClawdleError, resolveCanvasId, type ClawdleActor } from "./store";

export const NO_STORE = { "cache-control": "no-store" } as const;

export function refuse(error: string, code: string, status: number, extra: Record<string, unknown> = {}): NextResponse {
  return NextResponse.json({ ...extra, error, code }, { status, headers: NO_STORE });
}

export function crossOrigin(): NextResponse {
  return refuse("Cross-origin request refused.", "cross_origin", 403);
}

export function noSuchCanvas(): NextResponse {
  return refuse("No such canvas.", "not_found", 404);
}

/** A thrown error as the route's answer: the store's and the renderer's refusals keep their code. */
export function failure(err: unknown, what: string): NextResponse {
  if (err instanceof ClawdleError) {
    return refuse(err.message, err.code, err.status, err.index === null ? {} : { index: err.index });
  }
  if (err instanceof SnapshotUnavailableError) return refuse(err.message, err.code, err.status);
  console.error(`[clawdle] ${what} failed:`, err instanceof Error ? err.message : err);
  return refuse("The canvas could not be read or saved.", "failed", 500);
}

/**
 * Decided here, never taken from the body: the MCP bearer is the agent,
 * anything else that passed requireSession (a person's session) the owner.
 */
export function actorOf(request: Request): ClawdleActor {
  const header = request.headers.get("authorization");
  return header && verifyMcpBearer(header) ? "agent" : "owner";
}

/** The URL's `[id]`, with `current` resolved; null when it names no canvas this box could have. */
export async function canvasIdOf(ctx: { params: Promise<{ id: string }> }): Promise<string | null> {
  return resolveCanvasId((await ctx.params).id);
}

/** A raw body read under `limit` bytes; a refusal when it is empty, too large or cut short. */
export async function readRawBody(request: Request, limit: number): Promise<Uint8Array | NextResponse> {
  const body = uncutBody(request);
  if (!body) return refuse("The picture is empty.", "empty", 400);
  const declared = Number.parseInt(request.headers.get("content-length") ?? "", 10);
  if (Number.isFinite(declared) && declared > limit) return refuse("The picture is too large for a canvas.", "too_large", 413);
  const bounded = boundedBody(body, { limit });
  const chunks: Uint8Array[] = [];
  try {
    const reader = bounded.stream.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
    }
  } catch {
    if (bounded.overflowed()) return refuse("The picture is too large for a canvas.", "too_large", 413);
    return refuse("The picture did not arrive whole.", "incomplete", 400);
  }
  const total = bounded.bytes();
  if (Number.isFinite(declared) && declared !== total) return refuse("The picture did not arrive whole.", "incomplete", 400);
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}
