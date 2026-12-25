import { NextResponse } from "next/server";
import { hasOwnerSession } from "@/lib/owner-session";
import { isSameOriginRequest } from "@/lib/same-origin";
import { isCallVoice } from "@/lib/call/engine";
import { isCallEnginePreference } from "@/lib/call/pick";
import { readCallSettings, writeCallEngine, writeCallVoice } from "@/lib/call/settings";

export const dynamic = "force-dynamic";

const NO_STORE = { "Cache-Control": "no-store" };

function refuse(error: string, code: string, status: number) {
  return NextResponse.json({ error, code }, { status, headers: NO_STORE });
}

/**
 * POST /setup-api/call/settings {engine?, voice?} → the owner's call engine and
 * call voice (Settings → Voice). An engine that is not built yet is refused
 * like any other unknown word.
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
  const { engine, voice } = (body && typeof body === "object" ? body : {}) as { engine?: unknown; voice?: unknown };
  if (engine === undefined && voice === undefined) return refuse("Nothing to change.", "bad_request", 400);
  if (engine !== undefined && !isCallEnginePreference(engine)) return refuse("Unknown call engine.", "bad_engine", 400);
  if (voice !== undefined && !isCallVoice(voice)) return refuse("Unknown call voice.", "bad_voice", 400);
  try {
    if (engine !== undefined) await writeCallEngine(engine);
    if (voice !== undefined) await writeCallVoice(voice);
    return NextResponse.json(await readCallSettings(), { headers: NO_STORE });
  } catch (err) {
    console.warn("[setup-api/call] could not save the call settings:", err instanceof Error ? err.name : "unknown");
    return refuse("Could not save how calls work.", "failed", 500);
  }
}
