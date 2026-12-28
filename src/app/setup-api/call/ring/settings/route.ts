import { NextResponse } from "next/server";
import { readRingSettings, writeRingSettings } from "@/lib/call/ring";
import { isRingSettings, ringSettingsFrom } from "@/lib/call/ring-rules";
import { hasOwnerSession } from "@/lib/owner-session";
import { isSameOriginRequest } from "@/lib/same-origin";

export const dynamic = "force-dynamic";

const NO_STORE = { "Cache-Control": "no-store" };
const refuse = (error: string, code: string, status: number) => NextResponse.json({ error, code }, { status, headers: NO_STORE });

async function refusal(request: Request): Promise<NextResponse | null> {
  if (!(await hasOwnerSession(request))) return refuse("Only the owner can change how calls work.", "owner_only", 403);
  return isSameOriginRequest(request) ? null : refuse("Calls only work from this ClawBox's own pages.", "cross_origin", 403);
}

/** GET /setup-api/call/ring/settings → when the assistant may ring the owner (Settings → Voice → Calls). */
export async function GET(request: Request) {
  return (await refusal(request)) ?? NextResponse.json(await readRingSettings(), { headers: NO_STORE });
}

/** POST /setup-api/call/ring/settings: all of them at once. The owner's page only: the assistant cannot give itself leave to ring. */
export async function POST(request: Request) {
  const refused = await refusal(request);
  if (refused) return refused;
  const body: unknown = await request.json().catch(() => null);
  if (!isRingSettings(body)) return refuse("Invalid settings.", "bad_request", 400);
  const settings = ringSettingsFrom(body);
  try {
    await writeRingSettings(settings);
  } catch (err) {
    console.warn("[setup-api/call] could not save the ring settings:", err instanceof Error ? err.name : "unknown");
    return refuse("Could not save how calls work.", "failed", 500);
  }
  return NextResponse.json(settings, { headers: NO_STORE });
}
