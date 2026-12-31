import { NextResponse } from "next/server";
import { readJsonObject } from "@/lib/bounded-json";
import { MAX_ICON_PROMPT_CHARS } from "@/lib/desktop-apps";
import { OWN_LIVE_WALLPAPER_CSP } from "@/lib/live-wallpapers";
import { ownLiveWallpaperPage } from "@/lib/own-live-wallpaper-page";
import { keepOwnLiveWallpaper, listOwnLiveWallpapers, LiveWallpaperError, makeOwnLiveWallpaper, ownDrawing, ownPicture, removeOwnLiveWallpaper, type LiveWallpaperRefusal } from "@/lib/own-live-wallpapers";
import { requireSession } from "@/lib/route-auth";
import { isSameOriginRequest } from "@/lib/same-origin";
import { safeAppId } from "@/lib/webapp-icon";

export const dynamic = "force-dynamic";

/**
 * The owner's own live wallpapers ("Make your own", src/lib/own-live-wallpapers.ts).
 *
 *   GET                     → { wallpapers: [{ id, name }] }
 *   GET ?id=                → the page that draws it, a draft's too (framed sandboxed)
 *   GET ?id=&picture=1      → its still picture
 *   POST { description }    → has the AI write one: { id } of the draft
 *   PUT { id, picture }     → keeps the draft, and the new list
 *   DELETE { id }           → the new list
 *
 * All of it is the owner's, because writing one spends the box's AI allowance;
 * only the page itself is for everybody signed in, whose desktop shows it too.
 */

const STATUS: Record<LiveWallpaperRefusal, number> = { not_linked: 503, local_only: 409, allowance: 429, busy: 429, full: 409, gone: 404, stopped: 499, failed: 502 };

function refuse(error: string, code: string, status: number): NextResponse {
  return NextResponse.json({ error, code }, { status });
}

/** The reason only, never the description. */
function refusalOf(err: unknown): NextResponse {
  const code = err instanceof LiveWallpaperError ? err.code : "failed";
  if (code === "failed") console.warn("[live-wallpapers] failed:", err instanceof Error ? err.message : err);
  return refuse("The live wallpaper could not be made or saved.", code, STATUS[code]);
}

/** The still picture (400,000 characters at most, own-live-wallpapers.ts) and what is around it. */
const MAX_BODY_BYTES = 512 * 1024;

async function readBody(request: Request): Promise<Record<string, unknown>> {
  const read = await readJsonObject(request, MAX_BODY_BYTES);
  return read.ok ? read.body : {};
}

/** The owner, from this box's own pages. */
async function refuseWrite(request: Request): Promise<Response | null> {
  const refused = await requireSession(request, { ownerOnly: true });
  if (refused) return refused;
  return isSameOriginRequest(request) ? null : refuse("The live wallpapers can only be changed from this ClawBox's own pages.", "cross_origin", 403);
}

const list = async () => NextResponse.json({ wallpapers: await listOwnLiveWallpapers() }, { headers: { "Cache-Control": "no-store" } });

export async function GET(request: Request) {
  const params = new URL(request.url).searchParams;
  // The desktop's look is one for the whole box: everybody signed in sees the wallpaper that is on.
  const refused = await requireSession(request, { ownerOnly: !params.has("id") || params.has("picture") });
  if (refused) return refused;

  if (!params.has("id")) return list();
  const id = safeAppId(params.get("id")) ?? "";
  if (params.has("picture")) {
    const picture = await ownPicture(id);
    if (!picture) return refuse("There is no such live wallpaper.", "gone", 404);
    // An id is never used twice, so its picture never changes.
    return new NextResponse(picture, { headers: { "Content-Type": "image/webp", "Cache-Control": "private, max-age=31536000, immutable" } });
  }
  const drawing = await ownDrawing(id);
  // Gone: an empty page, because this one is looked at in the wallpaper's place.
  return new NextResponse(drawing === null ? "" : ownLiveWallpaperPage(drawing), {
    status: drawing === null ? 404 : 200,
    headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff", "Content-Security-Policy": OWN_LIVE_WALLPAPER_CSP },
  });
}

export async function POST(request: Request) {
  const refused = await refuseWrite(request);
  if (refused) return refused;

  const { description } = await readBody(request);
  const said = typeof description === "string" ? description.trim() : "";
  if (!said || said.length > MAX_ICON_PROMPT_CHARS) {
    return refuse(`Describe the wallpaper in at most ${MAX_ICON_PROMPT_CHARS} characters.`, "bad_description", 400);
  }
  try {
    return NextResponse.json({ id: await makeOwnLiveWallpaper(said, request.signal) });
  } catch (err) {
    return refusalOf(err);
  }
}

export async function PUT(request: Request) {
  const refused = await refuseWrite(request);
  if (refused) return refused;

  const { id, picture } = await readBody(request);
  try {
    await keepOwnLiveWallpaper(safeAppId(id) ?? "", picture);
    return await list();
  } catch (err) {
    return refusalOf(err);
  }
}

export async function DELETE(request: Request) {
  const refused = await refuseWrite(request);
  if (refused) return refused;

  try {
    await removeOwnLiveWallpaper(safeAppId((await readBody(request)).id) ?? "");
    return await list();
  } catch (err) {
    return refusalOf(err);
  }
}
