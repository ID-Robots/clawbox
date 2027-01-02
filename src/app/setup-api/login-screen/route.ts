import { NextResponse } from "next/server";
import { readJsonObject } from "@/lib/bounded-json";
import { set } from "@/lib/config-store";
import { isSessionSeconds, SESSION_SECONDS_KEY } from "@/lib/login-screen";
import { dropLoginPicture, keepLoginPicture, loginScreenSettings, removeLoginPicture, seenWallpaper, showLoginWallpaper } from "@/lib/login-wallpaper";
import { requireSession } from "@/lib/route-auth";
import { isSameOriginRequest } from "@/lib/same-origin";

export const dynamic = "force-dynamic";

/**
 * The owner's settings of the sign-in screen (TASK-4249): one set for the whole
 * box, so nobody else reads or changes them, another ClawBox user and the
 * agent's token included.
 *
 *   GET                  → LoginScreenSettings (src/lib/login-screen.ts)
 *   PUT { seconds }      → how long a new sign-in lasts
 *   PUT { wallpaper: true, look } → the wallpaper is shown there: the one the owner sees on the page (SeenWallpaper)
 *   PUT { wallpaper: false } → it is not
 *   PUT { id, picture, print, count } → the box's copy of an uploaded picture, what its browser calls it, and the count its page was
 *                          answered: one that comes too late changes nothing. picture null: another one is coming
 *   PUT { removed }      → the uploaded picture its browser calls that was removed
 */

/** A picture as Settings sends it: at most 2560 pixels long, as text. */
const MAX_BODY_BYTES = 16 * 1024 * 1024;

const isPrint = (one: unknown): one is string => typeof one === "string" && /^[0-9a-z]{1,64}$/.test(one);
const refuse = (error: string, code: string, status: number) => NextResponse.json({ error, code }, { status });
const answer = async () => NextResponse.json(await loginScreenSettings(), { headers: { "Cache-Control": "no-store" } });

export async function GET(request: Request) {
  return (await requireSession(request, { ownerOnly: true })) ?? (await answer());
}

export async function PUT(request: Request) {
  const refused = await requireSession(request, { ownerOnly: true });
  if (refused) return refused;
  if (!isSameOriginRequest(request)) return refuse("The sign-in screen can only be changed from this ClawBox's own pages.", "cross_origin", 403);

  const read = await readJsonObject(request, MAX_BODY_BYTES);
  if (!read.ok) return refuse("That could not be read.", "bad_request", read.reason === "too_long" ? 413 : 400);
  const { seconds, wallpaper, look, id, picture, removed, count } = read.body;
  const print = isPrint(read.body.print) ? read.body.print : undefined;
  try {
    if (isSessionSeconds(seconds)) await set(SESSION_SECONDS_KEY, seconds);
    else if (typeof wallpaper === "boolean") {
      const seen = wallpaper ? seenWallpaper(look) : null;
      if (wallpaper && !seen) return refuse("The tick does not say which wallpaper was seen.", "bad_request", 400);
      await showLoginWallpaper(seen);
    }
    else if (isPrint(removed)) await removeLoginPicture(removed);
    else if (typeof id === "string" && typeof count === "number" && picture === null) await dropLoginPicture(id, print, count);
    else if (typeof id !== "string" || typeof count !== "number" || typeof picture !== "string" || !(await keepLoginPicture(id, picture, print, count))) return refuse("That is not a setting of the sign-in screen.", "bad_request", 400);
    return await answer();
  } catch (err) {
    console.error("[login-screen] not saved:", err instanceof Error ? err.message : err);
    return refuse("That could not be saved.", "failed", 500);
  }
}
