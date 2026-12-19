export const dynamic = "force-dynamic";

import fs from "fs";
import { NextResponse } from "next/server";
import { requireSession } from "@/lib/route-auth";
import { isSameOriginRequest } from "@/lib/same-origin";
import { APP_ID_RE, webappPath } from "@/lib/code-projects";
import { APP_AI_BASE_PATH, issueAppKey } from "@/lib/local-ai-app-keys";

/**
 * `POST { app }` → `{ key, baseUrl }`: a desktop web app's key to the box's
 * local AI (TASK-3509), asked by the page that frames it
 * (src/lib/webapp-ai-bridge.ts) with the signed-in person's session — the
 * sandboxed app has none. Only for an app deployed on this box; 409 `revoked`
 * once the owner revoked its key, which this route never undoes.
 */
export async function POST(request: Request) {
  const unauthorized = await requireSession(request);
  if (unauthorized) return unauthorized;
  if (!isSameOriginRequest(request)) {
    return NextResponse.json({ error: "App keys are handed out only to this ClawBox's own pages.", code: "cross_origin" }, { status: 403 });
  }
  let body: { app?: unknown };
  try {
    body = (await request.json()) as typeof body;
  } catch {
    return NextResponse.json({ error: "The request body must be JSON.", code: "bad_request" }, { status: 400 });
  }
  const app = body?.app;
  if (typeof app !== "string" || !APP_ID_RE.test(app)) {
    return NextResponse.json({ error: "Invalid app id.", code: "invalid_app" }, { status: 400 });
  }
  const deployed = await fs.promises.stat(webappPath(app)).then((s) => s.isDirectory(), () => false);
  if (!deployed) return NextResponse.json({ error: "No such app on this box.", code: "unknown_app" }, { status: 404 });

  let key: string | null;
  try {
    key = await issueAppKey(app);
  } catch {
    return NextResponse.json({ error: "The app's key could not be made.", code: "issue_failed" }, { status: 500 });
  }
  if (key === null) {
    return NextResponse.json({ error: "The owner revoked this app's key to the box's local AI.", code: "revoked" }, { status: 409 });
  }
  return NextResponse.json({ key, baseUrl: APP_AI_BASE_PATH }, { headers: { "Cache-Control": "no-store" } });
}
