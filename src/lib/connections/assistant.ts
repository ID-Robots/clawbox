import { NextResponse } from "next/server";

import { readJsonObject } from "@/lib/bounded-json";
import { verifyAssistantMcpBearer } from "@/lib/mcp-token";
import { checkRateLimit } from "@/lib/rate-limit";
import { ownerAsks } from "./owner";
import { ConnectionError, nonEmpty, watchingTokens, withoutTokens, type ConnectionErrorCode, type Service } from "./store";

/** The assistant's way to a connected service: one route a service, `{action, …}`, for the assistant's bearer and the owner's conversations only. */

export type Input = Record<string, unknown>;
export interface Action {
  /** Changes something at the service: only with `confirm: true`, and only so often. */
  write?: boolean;
  run: (input: Input) => Promise<Record<string, unknown>>;
}

const BODY_LIMIT = 64 * 1024;
const HOUR_MS = 60 * 60 * 1000;
const WRITES_AN_HOUR = 20;
const READS_A_MINUTE = 60;

const STATUS: Record<ConnectionErrorCode, number> = {
  not_connected: 409, sign_in_needed: 409, no_answer: 502, refused: 422, not_found: 404, busy: 429, bad_request: 400, unreadable: 415, too_large: 413,
};

/** Every answer goes through here, and none holds a token that was used for it. */
const answer = (body: Record<string, unknown>, status = 200) =>
  new NextResponse(withoutTokens(JSON.stringify(body)), { status, headers: { "Cache-Control": "no-store", "Content-Type": "application/json" } });
const refuse = (code: string, status: number, more: Pick<ConnectionError, "detail" | "seconds"> = { detail: null, seconds: null }) => answer({
  error: `The request was refused: ${code}.`, code, ...(more.detail ? { detail: more.detail } : {}), ...(more.seconds ? { retry_after: more.seconds } : {}),
}, status);

export async function answerAssistant(request: Request, service: Service, actions: Record<string, Action>): Promise<Response> {
  const authorization = request.headers.get("authorization") ?? "";
  if (!verifyAssistantMcpBearer(authorization)) return refuse("assistant_only", 403);
  const read = await readJsonObject(request, BODY_LIMIT);
  if (!read.ok) return refuse("bad_request", read.reason === "too_long" ? 413 : 400);
  if (!(await ownerAsks(read.body.conversation, authorization))) return refuse("owner_only", 403);
  const name = nonEmpty(read.body.action) ?? "";
  const action = Object.hasOwn(actions, name) ? actions[name] : null;
  if (!action) return refuse("bad_request", 400);
  if (action.write && read.body.confirm !== true) return refuse("confirm_required", 400);
  const budget = action.write ? { windowMs: HOUR_MS, max: WRITES_AN_HOUR } : { windowMs: 60_000, max: READS_A_MINUTE };
  if (!checkRateLimit(`connections-${action.write ? "write" : "read"}`, service, budget)) return refuse("box_limit", 429);
  return watchingTokens(async () => {
    try {
      return answer(await action.run(read.body));
    } catch (err) {
      if (err instanceof ConnectionError) return refuse(err.code, STATUS[err.code], err);
      // The name alone: a message may quote what was sent.
      console.error(`[connections] ${service} ${name} failed: ${err instanceof Error ? err.name : "unknown"}`);
      return refuse("failed", 500);
    }
  });
}

export function textOf(value: unknown, max: number): string {
  const text = nonEmpty(value);
  if (!text || text.length > max) throw new ConnectionError("bad_request");
  return text;
}
export const optionalTextOf = (value: unknown, max: number) => (value === undefined || value === null || value === "" ? null : textOf(value, max));
export function countOf(value: unknown, max: number, usual: number): number {
  return typeof value === "number" && Number.isInteger(value) ? Math.min(Math.max(value, 1), max) : usual;
}

/** Long text is handed out in parts of this many characters. */
const PART_CHARS = 10_000;
export function partOf(whole: string, value: unknown): { part: number; parts: number; text: string } {
  // Before it is cut: half a token would not be found.
  const text = withoutTokens(whole);
  const parts = Math.max(1, Math.ceil(text.length / PART_CHARS));
  const part = countOf(value, parts, 1);
  return { part, parts, text: text.slice((part - 1) * PART_CHARS, part * PART_CHARS) };
}
