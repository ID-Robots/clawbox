import { stableLinkTarget } from "@/lib/public-app-links";

export const dynamic = "force-dynamic";

/**
 * `/l/<id>?k=<token>` — a permanent public link's stable address (TASK-2278),
 * on the box's own hostname. Public: a visitor has no ClawBox session (the
 * middleware lets GET/HEAD of exactly this shape through). It answers a
 * redirect to the link's current quick-tunnel address and nothing else; the
 * app, its password page and every rule of the link are served there, by
 * scripts/public-app-links.js. See stableLinkTarget.
 */
const LINK_ID_RE = /^[a-f0-9]{16}$/;

const HEADERS = {
  "cache-control": "no-store",
  "referrer-policy": "no-referrer",
  "x-robots-tag": "noindex, nofollow",
  "x-content-type-options": "nosniff",
} as const;

function text(status: number, body: string, extra: Record<string, string> = {}): Response {
  return new Response(`${body}\n`, { status, headers: { "content-type": "text/plain; charset=utf-8", ...HEADERS, ...extra } });
}

async function handler(request: Request, { params }: { params: Promise<{ linkId: string }> }): Promise<Response> {
  const { linkId } = await params;
  const offered = new URL(request.url).searchParams.get("k");
  const target = LINK_ID_RE.test(linkId) ? await stableLinkTarget(linkId, offered).catch(() => null) : { kind: "not_found" as const };
  if (target?.kind === "redirect") return new Response(null, { status: 302, headers: { location: target.location, ...HEADERS } });
  if (target?.kind === "starting" || target === null) {
    // The box has just started, or the link's tunnel is restarting: a moment.
    return text(503, "This link is starting. The page reloads by itself in a few seconds.", { "retry-after": "10", refresh: "10" });
  }
  return text(404, "This public link does not exist or has been disabled.");
}

export const GET = handler;
export const HEAD = handler;
