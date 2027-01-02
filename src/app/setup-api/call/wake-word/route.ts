import { NextResponse } from "next/server";
import { boundedBody } from "@/lib/bounded-body";
import { isWakePhrase, type WakePhrase } from "@/lib/call/wake-phrases";
import {
  addWakeSample, deleteWakeVoice, endWakeSetup, offersWakeSetup, readWakeModel, readWakePhrase, readWakeSample, readWakeStatus, WAKE_MODEL_FILES, WAKE_SAMPLE_MAX_BYTES, writeWakeCheck, writeWakePhrase,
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
const status = async (phrase: WakePhrase) => NextResponse.json(await readWakeStatus(phrase), { headers: NO_STORE });

/** The phrase the request names, else the owner's choice; null for one there is not. */
async function phraseOf(query: URLSearchParams): Promise<WakePhrase | null> {
  const named = query.get("phrase");
  return named === null ? readWakePhrase() : isWakePhrase(named) ? named : null;
}
const unknownPhrase = () => refuse("There is no such wake phrase.", "bad_phrase", 400);

/**
 * GET /setup-api/call/wake-word → the owner's phrase, the recordings, the
 * trained check, and whether the desktop may offer the setup; `?model=mel|embedding|word` → a model; `?sample=<id>` → a
 * recording. `?phrase=` asks about another phrase, here and in DELETE.
 */
export async function GET(request: Request) {
  const refused = await closedTo(request);
  if (refused) return refused;
  const query = new URL(request.url).searchParams;
  return answer("read", async () => {
    const phrase = await phraseOf(query);
    if (!phrase) return unknownPhrase();
    const model = WAKE_MODEL_FILES.find((one) => one === query.get("model"));
    const sample = query.get("sample");
    if (!model && sample === null) return NextResponse.json({ ...(await readWakeStatus(phrase)), setup: await offersWakeSetup() }, { headers: NO_STORE });
    const bytes = model ? await readWakeModel(phrase, model) : await readWakeSample(phrase, sample!);
    if (!bytes) return refuse("Not found", "not_found", 404);
    // The page asks for all three by one version: a set that changed meanwhile would be a mixed one, and it asks again.
    const version = model && query.get("v");
    if (version && version !== (await readWakeStatus(phrase)).version) return refuse("The wake phrase was changed.", "changed", 409);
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
    if (!pcm) return refuse("The recording is too long.", "too_large", 413);
    const added = await addWakeSample(kind, pcm, query.get("voice"));
    if (added === "deleted") return refuse("The recordings were deleted after this one began.", added, 409);
    return added === "bad_sample" ? refuse("That is not a recording this ClawBox can use.", added, 400) : status(added);
  });
}

/** PUT ?phrase=, the check the owner's browser trained from the recordings of that phrase. */
export async function PUT(request: Request) {
  const refused = await closedTo(request);
  if (refused) return refused;
  return answer("save the training", async () => {
    // Always named: looking up the owner's choice here would let one training overtake another.
    const phrase = new URL(request.url).searchParams.get("phrase");
    if (!isWakePhrase(phrase)) return unknownPhrase();
    const body = await readBody(request, CHECK_MAX_BYTES);
    if (!body) return refuse("The training is too large.", "too_large", 413);
    let check: unknown = null;
    try { check = JSON.parse(new TextDecoder().decode(body)); } catch { /* refused below as not a check */ }
    return (await writeWakeCheck(phrase, check)) ? status(phrase) : refuse("That is not a training this ClawBox can use.", "bad_check", 400);
  });
}

/** PATCH ?phrase= → the owner's choice. Not one whose models are not on the box: the last one goes on. `?setup=over` → the desktop no longer offers the setup. */
export async function PATCH(request: Request) {
  const refused = await closedTo(request);
  if (refused) return refused;
  return answer("save the phrase", async () => {
    const query = new URL(request.url).searchParams;
    if (query.get("setup") === "over") {
      await endWakeSetup();
      return status(await readWakePhrase());
    }
    const phrase = query.get("phrase");
    if (!isWakePhrase(phrase)) return unknownPhrase();
    const held = await readWakeStatus(phrase, true);
    if (!held.version) return refuse("The files of this wake phrase are not on this ClawBox.", "no_model", 409);
    await writeWakePhrase(phrase);
    return NextResponse.json(held, { headers: NO_STORE });
  });
}

/** DELETE → every recording of the phrase and what was trained from them. */
export async function DELETE(request: Request) {
  const refused = await closedTo(request);
  if (refused) return refused;
  return answer("delete the recordings", async () => {
    const phrase = await phraseOf(new URL(request.url).searchParams);
    if (!phrase) return unknownPhrase();
    await deleteWakeVoice(phrase);
    return status(phrase);
  });
}
