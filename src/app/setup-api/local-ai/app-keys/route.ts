export const dynamic = "force-dynamic";

import fs from "fs";
import { NextResponse } from "next/server";
import path from "@/lib/runtime-path";
import { requireSession } from "@/lib/route-auth";
import { isSameOriginRequest } from "@/lib/same-origin";
import { APP_ID_RE, webappPath } from "@/lib/code-projects";
import { listAppKeys, revokeAppKey, type AppKeyView } from "@/lib/local-ai-app-keys";

/**
 * Settings → Local AI → App keys (TASK-3509).
 *
 *   GET   every app that has a key to the box's local AI: its name, when the
 *         key was made and revoked, and its usage. Never the key or its hash.
 *   POST  `{ action: "revoke", app }` — the owner's alone, from the box's own
 *         pages (middleware also refuses a non-owner's write:
 *         BOX_AI_SETTINGS_API in src/lib/non-owner-scope.ts).
 *
 * Outside `/setup-api/local-ai/apps`, which middleware lets through without a
 * session. The web bridge's key route is `./issue`.
 */

/** The name the desktop shows for the app, else its id. */
async function appName(app: string): Promise<string> {
  try {
    const raw = await fs.promises.readFile(path.join(webappPath(app), "meta.json"), "utf-8");
    const name = (JSON.parse(raw) as { name?: unknown }).name;
    if (typeof name === "string" && name.trim()) return name.trim();
  } catch {
    // No meta.json (a server app not registered yet): the id is its name.
  }
  return app;
}

export async function GET(request: Request) {
  const unauthorized = await requireSession(request);
  if (unauthorized) return unauthorized;
  let keys: AppKeyView[];
  try {
    keys = await listAppKeys();
  } catch {
    return NextResponse.json({ error: "The app keys could not be read.", code: "keys_unreadable" }, { status: 500 });
  }
  const apps = await Promise.all(
    keys.map(async (k) => ({
      app: k.app,
      name: await appName(k.app),
      createdAt: k.createdAt,
      revokedAt: k.revokedAt,
      usage: k.usage,
    })),
  );
  return NextResponse.json({ apps }, { headers: { "Cache-Control": "no-store" } });
}

export async function POST(request: Request) {
  const unauthorized = await requireSession(request, { ownerOnly: true });
  if (unauthorized) return unauthorized;
  if (!isSameOriginRequest(request)) {
    return NextResponse.json({ error: "App keys can only be changed from this ClawBox's own pages.", code: "cross_origin" }, { status: 403 });
  }
  let body: { action?: unknown; app?: unknown };
  try {
    body = (await request.json()) as typeof body;
  } catch {
    return NextResponse.json({ error: "The request body must be JSON.", code: "bad_request" }, { status: 400 });
  }
  if (body?.action !== "revoke") {
    return NextResponse.json({ error: "Unknown action.", code: "bad_action" }, { status: 400 });
  }
  if (typeof body.app !== "string" || !APP_ID_RE.test(body.app)) {
    return NextResponse.json({ error: "Invalid app id.", code: "invalid_app" }, { status: 400 });
  }
  let revoked: AppKeyView | null;
  try {
    revoked = await revokeAppKey(body.app);
  } catch {
    return NextResponse.json({ error: "The key could not be revoked.", code: "revoke_failed" }, { status: 500 });
  }
  if (!revoked) return NextResponse.json({ error: "That app has no key.", code: "unknown_app" }, { status: 404 });
  return NextResponse.json(
    { ok: true, app: { app: revoked.app, revokedAt: revoked.revokedAt, usage: revoked.usage } },
    { headers: { "Cache-Control": "no-store" } },
  );
}
