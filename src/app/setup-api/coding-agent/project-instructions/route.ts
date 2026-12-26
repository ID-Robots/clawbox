export const dynamic = "force-dynamic";

import { NextResponse } from "next/server";

import { readJsonObject } from "@/lib/bounded-json";
import { hasPersonSession } from "@/lib/owner-session";
import { MAX_PROJECT_INSTRUCTIONS_CHARS, ProjectInstructionsError, readProjectInstructions, setProjectInstructions } from "@/lib/project-instructions";
import { requireSession } from "@/lib/route-auth";
import { isSameOriginRequest } from "@/lib/same-origin";

/**
 * /setup-api/coding-agent/project-instructions — what the owner wants from
 * every run in a project (src/lib/project-instructions.ts).
 *
 * GET ?project=<id>              → { project, instructions, maxChars }
 * PUT { project, instructions }  → the same, saved whole; "" removes them
 *
 * The gates are the run notes' (../run-notes): reading takes a session, writing
 * a PERSON's — never the MCP bearer. The text is in every future run's system
 * prompt, so a prompt-injected agent must not be able to write orders there.
 */

/** The longest text in the widest letters, escaped, and a project's name. */
const MAX_BODY_BYTES = 64 * 1024;

function refuse(status: number, code: string, error: string): NextResponse {
  return NextResponse.json({ error, code }, { status, headers: { "Cache-Control": "no-store" } });
}

function answer(project: string, instructions: string): NextResponse {
  return NextResponse.json({ project, instructions, maxChars: MAX_PROJECT_INSTRUCTIONS_CHARS }, { headers: { "Cache-Control": "no-store" } });
}

function refusal(err: unknown): NextResponse {
  if (err instanceof ProjectInstructionsError) return refuse(err.code === "store_unreadable" ? 500 : 400, err.code, err.message);
  console.error("[coding-agent/project-instructions] the settings file could not be written:", err instanceof Error ? err.message : err);
  return refuse(500, "write_failed", "The instructions could not be saved: the ClawBox settings file could not be written. Nothing was changed.");
}

export async function GET(request: Request) {
  const unauthorized = await requireSession(request);
  if (unauthorized) return unauthorized;
  const project = new URL(request.url).searchParams.get("project") ?? "";
  try {
    return answer(project, await readProjectInstructions(project));
  } catch (err) {
    return refusal(err);
  }
}

export async function PUT(request: Request) {
  if (!isSameOriginRequest(request)) return refuse(403, "cross_origin", "This can only be done from this ClawBox's own pages.");
  if (!(await hasPersonSession(request))) return refuse(403, "owner_only", "Changing a project's instructions needs a signed-in browser session.");
  const read = await readJsonObject(request, MAX_BODY_BYTES);
  if (!read.ok) return read.reason === "too_long" ? refuse(413, "too_long", "The instructions are too long to save.") : refuse(400, "invalid", "Send { project, instructions }.");
  const { project, instructions } = read.body;
  if (typeof instructions !== "string") return refuse(400, "invalid", "Send the instructions as text: { project, instructions }.");
  try {
    return answer(project as string, await setProjectInstructions(project, instructions));
  } catch (err) {
    return refusal(err);
  }
}
