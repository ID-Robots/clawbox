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
 *   PUT { id, picture, browser } → the box's copy of an uploaded picture, and the browser it is numbered in; picture null: another one is coming
 *   PUT { removed, browser }     → the uploaded picture with that number was removed there
 */

/** A picture as Settings sends it: at most 2560 pixels long, as text. */
const MAX_BODY_BYTES = 16 * 1024 * 1024;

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
  const { seconds, wallpaper, look, id, picture, removed, browser: from } = read.body;
  // None when it is no id: then no number is trusted (removeLoginPicture).
  const browser = typeof from === "string" && /^[0-9a-z]{1,64}$/i.test(from) ? from : undefined;
  try {
    if (isSessionSeconds(seconds)) await set(SESSION_SECONDS_KEY, seconds);
    else if (typeof wallpaper === "boolean") {
      const seen = wallpaper ? seenWallpaper(look) : null;
      if (wallpaper && !seen) return refuse("The tick does not say which wallpaper was seen.", "bad_request", 400);
      await showLoginWallpaper(seen);
    }
    else if (typeof removed === "number" && Number.isSafeInteger(removed) && removed >= 0) await removeLoginPicture(removed, browser);
    else if (typeof id === "string" && picture === null) await dropLoginPicture(id);
    else if (typeof id !== "string" || typeof picture !== "string" || !(await keepLoginPicture(id, picture, browser))) return refuse("That is not a setting of the sign-in screen.", "bad_request", 400);
    return await answer();
  } catch (err) {
    console.error("[login-screen] not saved:", err instanceof Error ? err.message : err);
    return refuse("That could not be saved.", "failed", 500);
  }
}
