import { NextResponse } from "next/server";
import { getActiveHarness } from "@/lib/harness";
import { mayUseChatKey } from "@/lib/chat-scope";
import { transcriptKeyIsSafe } from "@/lib/harness/transcript-key";
import { personSession } from "@/lib/owner-session";
import { replySuggestionsFor, replySuggestionsOffered } from "@/lib/reply-suggestions-server";
import { isSameOriginRequest } from "@/lib/same-origin";

export const dynamic = "force-dynamic";

const NO_STORE = { "Cache-Control": "private, no-store" };

// GET /setup-api/chat/suggestions → { enabled: boolean }
//
// Whether a chat on this box can have suggestions: switched on, and on an
// account the call may use. With `false` the page asks nothing and keeps no room.
export async function GET(request: Request) {
  if (!(await personSession(request))) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  return NextResponse.json({ enabled: await replySuggestionsOffered(await getActiveHarness()) }, { headers: NO_STORE });
}

// POST /setup-api/chat/suggestions { sessionKey?: string, answerId: string } → { suggestions: ReplySuggestion[] }
//
// The suggested replies for the newest finished answer of one chat
// (src/lib/reply-suggestions-server.ts); no key is the caller's main chat.
// `answerId` names the answer the page shows: with a newer one in the chat, or
// no name, there are none. The page asks once an answer is finished and the
// chat is on screen, and aborts the request when the owner sends something
// first. A POST because it can cost a model call. "None" and "could not" are
// the same empty list.
export async function POST(request: Request) {
  if (!isSameOriginRequest(request)) {
    return NextResponse.json({ error: "This can only be done from this ClawBox's own pages.", code: "cross_origin" }, { status: 403 });
  }
  // A person at a page: the agent's own bearer has no chat on screen to suggest for.
  const principal = await personSession(request);
  if (!principal) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  const body = (await request.json().catch(() => null)) as { sessionKey?: unknown; answerId?: unknown } | null;
  const sessionKey = body?.sessionKey ?? null;
  const harness = await getActiveHarness();
  if (!body || (sessionKey !== null && (typeof sessionKey !== "string" || !sessionKey || sessionKey.length > 200
    || (harness === "hermes" && !transcriptKeyIsSafe(sessionKey))))) {
    return NextResponse.json({ error: "Invalid session key" }, { status: 400 });
  }
  if (sessionKey !== null && !mayUseChatKey(principal, sessionKey)) {
    return NextResponse.json({ error: "That conversation belongs to someone else on this ClawBox.", code: "not_your_chat" }, { status: 403 });
  }
  const suggestions = await replySuggestionsFor(harness, principal, sessionKey, typeof body.answerId === "string" ? body.answerId : "", request.signal);
  return NextResponse.json({ suggestions }, { headers: NO_STORE });
}
