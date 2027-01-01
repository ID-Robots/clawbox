import { NextResponse } from "next/server";
import { loginWallpaper } from "@/lib/login-wallpaper";

export const dynamic = "force-dynamic";

/**
 * Is there a wallpaper on the sign-in screen, and how is it drawn (TASK-4249).
 *
 * Anonymous by design: /login asks before anyone has signed in, and /login-api
 * is a public prefix in middleware. So nothing in the request is looked at, and
 * the answer is `null` unless the owner ticked the checkbox; then it is how to
 * draw the chosen one (src/lib/login-screen.ts) and not which one it is.
 */
export async function GET() {
  return NextResponse.json({ wallpaper: await loginWallpaper().catch(() => null) }, { headers: { "Cache-Control": "no-store" } });
}
