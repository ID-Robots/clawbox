import { NextResponse } from "next/server";
import { readJsonObject } from "@/lib/bounded-json";
import type { DesktopResult } from "@/lib/desktop-command";
import { holdLine, leaveLine, spokenOn } from "@/lib/desktop-line";
import { personSession } from "@/lib/owner-session";
import { isSameOriginRequest } from "@/lib/same-origin";

export const dynamic = "force-dynamic";

const NO_STORE = { "Cache-Control": "no-store" };
const DESK_ID_RE = /^[\w-]{8,64}$/;
/** The gateway's own bound. */
const SESSION_KEY_MAX = 512;
/** A desktop's own description of itself is a few KiB. */
const MAX_BODY_BYTES = 128 * 1024;

/** The page's word on a command, as far as this route has to know it: the rest is the assistant's to read. */
function readDone(raw: unknown): { id: string; result: DesktopResult } | undefined {
  if (typeof raw !== "object" || raw === null) return undefined;
  const { id, result } = raw as { id?: unknown; result?: unknown };
  if (typeof id !== "string" || typeof result !== "object" || result === null) return undefined;
  const said = result as Record<string, unknown>;
  if (said.ok === true ? typeof said.did !== "string" : said.ok !== false || typeof said.code !== "string" || typeof said.message !== "string") return undefined;
  return { id, result: result as DesktopResult };
}

/**
 * POST /setup-api/desktop/line {desk, name, phone, hidden, idleMs, done?} → an
 * open desktop's word that it is there, kept open until the assistant asks it
 * for something (`{id, command}`) or for 20 seconds (`{}`: ask again). `done` is
 * what became of the command before. See src/lib/desktop-line.ts.
 *
 * POST /setup-api/desktop/line {desk, spoke} → a page's word that it is about
 * to send a turn in the conversation `spoke`, or that a call in it is on, or
 * spoken in; `desk` null when the page is no desktop. {desk, gone: true} → its
 * word that it is being closed.
 *
 * A person's page alone: the user is the session's, never the request's, and
 * the assistant's bearer is no desktop.
 */
export async function POST(request: Request) {
  const who = await personSession(request);
  if (!who) return NextResponse.json({ error: "Only an open desktop has a line.", code: "person_only" }, { status: 403, headers: NO_STORE });
  if (!isSameOriginRequest(request)) return NextResponse.json({ error: "Cross-origin request refused.", code: "cross_origin" }, { status: 403, headers: NO_STORE });
  const read = await readJsonObject(request, MAX_BODY_BYTES);
  const body = read.ok ? read.body : null;
  const user = who.isOwner ? null : who.username;
  if (typeof body?.spoke === "string" && body.spoke.length <= SESSION_KEY_MAX) {
    spokenOn(user, body.spoke, typeof body.desk === "string" && DESK_ID_RE.test(body.desk) ? body.desk : null);
    return NextResponse.json({}, { headers: NO_STORE });
  }
  if (!body || typeof body.desk !== "string" || !DESK_ID_RE.test(body.desk)) {
    return NextResponse.json({ error: "Invalid desktop.", code: "bad_request" }, { status: 400, headers: NO_STORE });
  }
  if (body.gone === true) {
    leaveLine(user, body.desk);
    return NextResponse.json({}, { headers: NO_STORE });
  }
  const handed = await holdLine(user, {
    desk: body.desk,
    name: typeof body.name === "string" ? body.name.slice(0, 80) : "",
    phone: body.phone === true,
    hidden: body.hidden === true,
    idleMs: typeof body.idleMs === "number" && Number.isFinite(body.idleMs) ? body.idleMs : 0,
    done: readDone(body.done),
  }, request.signal);
  return NextResponse.json(handed ?? {}, { headers: NO_STORE });
}
