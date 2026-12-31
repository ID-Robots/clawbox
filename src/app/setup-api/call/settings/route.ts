import { NextResponse } from "next/server";
import { hasOwnerSession } from "@/lib/owner-session";
import { isSameOriginRequest } from "@/lib/same-origin";
import { isCallVoice } from "@/lib/call/engine";
import { isCallEnginePreference } from "@/lib/call/pick";
import { readCallSettings, writeCallEngine, writeCallSilence, writeCallVoice } from "@/lib/call/settings";
import { isCallSilenceMinutes } from "@/lib/call/silence";

export const dynamic = "force-dynamic";

const NO_STORE = { "Cache-Control": "no-store" };

function refuse(error: string, code: string, status: number) {
  return NextResponse.json({ error, code }, { status, headers: NO_STORE });
}

/**
 * POST /setup-api/call/settings {engine?, voice?, silenceMinutes?} → the owner's call
 * engine, call voice and pause after silence (Settings → Voice).
 */
export async function POST(request: Request) {
  if (!(await hasOwnerSession(request))) return refuse("Only the owner can change how calls work.", "owner_only", 403);
  if (!isSameOriginRequest(request)) return refuse("Calls only work from this ClawBox's own pages.", "cross_origin", 403);
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return refuse("Invalid request body", "bad_request", 400);
  }
  const { engine, voice, silenceMinutes } = (body && typeof body === "object" ? body : {}) as { engine?: unknown; voice?: unknown; silenceMinutes?: unknown };
  if (engine === undefined && voice === undefined && silenceMinutes === undefined) return refuse("Nothing to change.", "bad_request", 400);
  if (engine !== undefined && !isCallEnginePreference(engine)) return refuse("Unknown call engine.", "bad_engine", 400);
  if (voice !== undefined && !isCallVoice(voice)) return refuse("Unknown call voice.", "bad_voice", 400);
  if (silenceMinutes !== undefined && !isCallSilenceMinutes(silenceMinutes)) return refuse("Unknown pause after silence.", "bad_silence", 400);
  try {
    if (engine !== undefined) await writeCallEngine(engine);
    if (voice !== undefined) await writeCallVoice(voice);
    if (silenceMinutes !== undefined) await writeCallSilence(silenceMinutes);
    return NextResponse.json(await readCallSettings(), { headers: NO_STORE });
  } catch (err) {
    console.warn("[setup-api/call] could not save the call settings:", err instanceof Error ? err.name : "unknown");
    return refuse("Could not save how calls work.", "failed", 500);
  }
}
