import { NextResponse } from "next/server";
import { readJsonObject } from "@/lib/bounded-json";
import { listMySkills, previewSkill, SkillError, uploadSkill, type SkillRefusal } from "@/lib/my-skills";
import { hasOwnerSession } from "@/lib/owner-session";
import { hasValidSession, ownerOnlyResponse, sessionRequiredResponse } from "@/lib/route-auth";
import { isSameOriginRequest } from "@/lib/same-origin";
import { publishFailure } from "@/lib/store-publish";

export const dynamic = "force-dynamic";

/**
 * "My skills" in the Store app (src/lib/my-skills.ts, TASK-4110).
 *
 *   GET             the skills made on this box, and why uploading is off (`off`)
 *   GET ?id=<id>    exactly what an upload of that skill would make public
 *   POST { id, digest, version, slug, confirmed: [path] }   upload it
 *
 * THE OWNER'S BROWSER AND NOTHING ELSE. A skill holds what the owner's company
 * does, and an upload is public. Another ClawBox user is refused, and so is the
 * assistant: the MCP bearer opens every other route of the box, and a person's
 * yes that the assistant can give is none (src/lib/owner-session.ts).
 */
async function refused(request: Request): Promise<NextResponse | null> {
  if (!(await hasOwnerSession(request))) return (await hasValidSession(request)) ? ownerOnlyResponse() : sessionRequiredResponse();
  if (!isSameOriginRequest(request)) return NextResponse.json({ ok: false, code: "cross_origin" }, { status: 403 });
  return null;
}

/** Up to 256 names of files. */
const MAX_BODY_BYTES = 256 * 1024;

const STATUS: Partial<Record<SkillRefusal["code"], number>> = {
  not_found: 404, too_large: 413, unreadable: 503, no_description: 400, name_too_long: 400, slug: 400, slug_taken: 409,
  secret: 422, changed: 409, confirm: 409, skills_not_taken: 409, unanswered: 502,
};

function answer(body: unknown, status = 200): NextResponse {
  return NextResponse.json(body, { status, headers: { "Cache-Control": "no-store" } });
}

function failed(err: unknown): NextResponse {
  if (err instanceof SkillError) {
    const { refusal } = err;
    const status = STATUS[refusal.code] ?? publishFailure(refusal.code as Parameters<typeof publishFailure>[0]).status;
    return answer({ ok: false, ...refusal }, status);
  }
  console.error("[apps/my-skills]", err instanceof Error ? err.message : err);
  return answer({ ok: false, code: "failed" }, 500);
}

export async function GET(request: Request) {
  const no = await refused(request);
  if (no) return no;
  try {
    const id = new URL(request.url).searchParams.get("id");
    return answer(id === null ? { ok: true, ...(await listMySkills()) } : { ok: true, screen: await previewSkill(id) });
  } catch (err) {
    return failed(err);
  }
}

export async function POST(request: Request) {
  const no = await refused(request);
  if (no) return no;
  const parsed = await readJsonObject(request, MAX_BODY_BYTES);
  const body: Record<string, unknown> = parsed.ok ? parsed.body : {};
  const { id, digest, version, slug, confirmed } = body;
  if (typeof id !== "string" || typeof digest !== "string" || typeof version !== "string" || typeof slug !== "string"
    || !Array.isArray(confirmed) || !confirmed.every((one) => typeof one === "string")) return answer({ ok: false, code: "invalid" }, 400);
  try {
    const done = await uploadSkill({ id, digest, version, slug: slug.trim(), confirmed });
    return answer({ ok: true, ...done }, done.created ? 201 : 200);
  } catch (err) {
    return failed(err);
  }
}
