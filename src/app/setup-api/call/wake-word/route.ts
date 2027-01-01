import { NextResponse } from "next/server";
import { boundedBody } from "@/lib/bounded-body";
import {
  addWakeSample, deleteWakeVoice, readWakeModel, readWakeSample, readWakeStatus, WAKE_MODEL_FILES, WAKE_SAMPLE_MAX_BYTES, writeWakeCheck,
} from "@/lib/call/wake-store";
import { wakeWordEnabled } from "@/lib/call/wake-word-switch";
import { hasOwnerSession } from "@/lib/owner-session";
import { isSameOriginRequest } from "@/lib/same-origin";

export const dynamic = "force-dynamic";

const NO_STORE = { "Cache-Control": "no-store" };
/** 1,536 weights as JSON are about 20 KB. */
const CHECK_MAX_BYTES = 128 * 1024;

function refuse(error: string, code: string, status: number) {
  return NextResponse.json({ error, code }, { status, headers: NO_STORE });
}

/** The owner's alone, though every user may call: from this ClawBox's own page. With the flag off there is nothing here. */
async function closedTo(request: Request) {
  if (!wakeWordEnabled()) return refuse("Not found", "not_found", 404);
  if (!(await hasOwnerSession(request))) return refuse("Only the owner can use the wake phrase.", "owner_only", 403);
  if (!isSameOriginRequest(request)) return refuse("Calls only work from this ClawBox's own pages.", "cross_origin", 403);
  return null;
}

async function readBody(request: Request, limit: number): Promise<Uint8Array | null> {
  if (!request.body) return new Uint8Array();
  try {
    return new Uint8Array(await new Response(boundedBody(request.body, { limit }).stream).arrayBuffer());
  } catch {
    return null;
  }
}

async function answer(what: string, work: () => Promise<Response>): Promise<Response> {
  try {
    return await work();
  } catch (err) {
    console.warn(`[setup-api/call] could not ${what} for the wake phrase:`, err instanceof Error ? err.name : "unknown");
    return refuse("The wake phrase could not be read or saved.", "failed", 500);
  }
}
const status = async () => NextResponse.json(await readWakeStatus(), { headers: NO_STORE });
const outcome = (code: string) =>
  code === "added" || code === "saved"
    ? status()
    : code === "deleted" ? refuse("The recordings were deleted, or the phrase changed, after this one began.", code, 409)
    : refuse(code === "not_installed" ? "There is no wake phrase on this ClawBox." : "That is not a recording this ClawBox can use.", code, code === "not_installed" ? 404 : 400);

/**
 * GET /setup-api/call/wake-word → the phrase, the recordings and the trained
 * check; `?model=mel|embedding|word` → a model; `?sample=<id>` → a recording.
 */
export async function GET(request: Request) {
  const refused = await closedTo(request);
  if (refused) return refused;
  const query = new URL(request.url).searchParams;
  return answer("read", async () => {
    const model = WAKE_MODEL_FILES.find((one) => one === query.get("model"));
    const sample = query.get("sample");
    if (!model && sample === null) return status();
    const bytes = model ? await readWakeModel(model) : await readWakeSample(sample!);
    if (!bytes) return refuse("Not found", "not_found", 404);
    // The page asks for all three by one version: a set that changed meanwhile would be a mixed one, and it asks again.
    const version = model && query.get("v");
    if (version && version !== (await readWakeStatus()).version) return refuse("The wake phrase was changed.", "changed", 409);
    const cache = version ? "private, max-age=2592000, immutable" : "no-store";
    return new Response(new Uint8Array(bytes), { headers: { "Content-Type": "application/octet-stream", "Cache-Control": cache } });
  });
}

/** POST ?kind=phrase|other&voice=<of the status when it began>, 16-bit mono sound at 16 kHz → one more recording. */
export async function POST(request: Request) {
  const refused = await closedTo(request);
  if (refused) return refused;
  const query = new URL(request.url).searchParams;
  const kind = query.get("kind");
  if (kind !== "phrase" && kind !== "other") return refuse("Unknown kind of recording.", "bad_request", 400);
  return answer("save a recording", async () => {
    const pcm = await readBody(request, WAKE_SAMPLE_MAX_BYTES);
    return pcm ? outcome(await addWakeSample(kind, pcm, query.get("voice"))) : refuse("The recording is too long.", "too_large", 413);
  });
}

/** PUT the check the owner's browser trained from those recordings. */
export async function PUT(request: Request) {
  const refused = await closedTo(request);
  if (refused) return refused;
  return answer("save the training", async () => {
    const body = await readBody(request, CHECK_MAX_BYTES);
    if (!body) return refuse("The training is too large.", "too_large", 413);
    let check: unknown = null;
    try { check = JSON.parse(new TextDecoder().decode(body)); } catch { /* refused below as not a check */ }
    return outcome(await writeWakeCheck(check));
  });
}

/** DELETE → every recording and what was trained from them. */
export async function DELETE(request: Request) {
  const refused = await closedTo(request);
  if (refused) return refused;
  return answer("delete the recordings", async () => {
    await deleteWakeVoice();
    return status();
  });
}
