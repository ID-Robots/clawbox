import { NextResponse } from "next/server";
import { OWN_LIVE_WALLPAPER_CSP } from "@/lib/live-wallpapers";
import { loginWallpaperFile } from "@/lib/login-wallpaper";

export const dynamic = "force-dynamic";

/**
 * The one file the sign-in screen may have: the chosen wallpaper, while the
 * owner shows it there (src/lib/login-wallpaper.ts). Anonymous, so the request
 * is not looked at at all: whatever it asks for, this box decides what is sent.
 *
 * A live one is a page with a script. Its policy keeps it in an origin of its
 * own wherever it is opened, and reaches the wire from next.config.ts.
 */
export async function GET() {
  const file = await loginWallpaperFile().catch(() => null);
  return new NextResponse(file?.body ?? "", {
    status: file ? 200 : 404,
    headers: { "Content-Type": file?.type ?? "text/plain; charset=utf-8", "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff", "Content-Security-Policy": OWN_LIVE_WALLPAPER_CSP },
  });
}
