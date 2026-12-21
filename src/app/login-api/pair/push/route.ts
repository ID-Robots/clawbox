import { NextResponse } from "next/server";
import { cookieClaims } from "@/lib/owner-session";
import { listPairedDevices, setPairedDevicePush } from "@/lib/phone-pairing";
import { sessionIdentity } from "@/lib/route-auth";
import { isSameOriginRequest } from "@/lib/same-origin";
import type { SessionIdentity } from "@/lib/session-identity";
import { parsePushSubscription, vapidPublicKey } from "@/lib/web-push";

export const dynamic = "force-dynamic";

/**
 * Notifications on a paired phone (TASK-3704, src/lib/web-push.ts): the
 * switch in Settings → Remote Control. The owner's alone — nobody else gets
 * these notifications — and the device is the one the session cookie names
 * (`pd`, src/lib/phone-pairing.ts), so a browser that was never paired has
 * none to switch (409).
 *
 * GET    — {publicKey, enabled}: the box's VAPID public key to subscribe with,
 *          and whether this phone's notifications are on.
 * POST   — {endpoint, keys:{p256dh, auth}}, the browser's PushSubscription:
 *          on. 400 for an endpoint off the known push services or bad keys.
 * DELETE — off, for this phone; `?id=` for another of the owner's.
 *
 * /login-api is public in src/proxy.ts: the session is checked here.
 */

const NO_STORE = { "cache-control": "no-store" } as const;
const MAX_BODY_CHARS = 4096;

/** The owner and the paired device their cookie names (null for none), or the refusal. */
async function ownerDevice(request: Request): Promise<{ who: SessionIdentity; pd: string | null } | Response> {
  const who = await sessionIdentity(request);
  const claims = who ? await cookieClaims(request) : null;
  if (!who || !claims) return NextResponse.json({ error: "Authentication required" }, { status: 401, headers: NO_STORE });
  if (!who.isOwner) return NextResponse.json({ error: "owner_only" }, { status: 403, headers: NO_STORE });
  return { who, pd: typeof claims.pd === "string" ? claims.pd : null };
}

/** A switch flipped from another site's page rides on the owner's cookie (src/lib/same-origin.ts). */
function crossOrigin(): Response {
  return NextResponse.json(
    { error: "Notifications are switched from this ClawBox's own pages.", code: "cross_origin" },
    { status: 403, headers: NO_STORE },
  );
}

function notPaired(): Response {
  return NextResponse.json(
    { error: "Notifications are switched on from a paired phone.", code: "not_paired" },
    { status: 409, headers: NO_STORE },
  );
}

function noDevice(): Response {
  return NextResponse.json({ error: "No such device." }, { status: 404, headers: NO_STORE });
}

export async function GET(request: Request): Promise<Response> {
  const caller = await ownerDevice(request);
  if (caller instanceof Response) return caller;
  if (!caller.pd) return notPaired();
  let publicKey: string;
  try {
    publicKey = await vapidPublicKey();
  } catch {
    return NextResponse.json({ error: "Notifications are not available on this box." }, { status: 503, headers: NO_STORE });
  }
  // Read after the key: a new pair has just dropped every phone's subscription.
  const device = (await listPairedDevices(caller.who)).find((d) => d.id === caller.pd);
  if (!device) return noDevice();
  return NextResponse.json({ publicKey, enabled: device.push !== undefined }, { headers: NO_STORE });
}

export async function POST(request: Request): Promise<Response> {
  const caller = await ownerDevice(request);
  if (caller instanceof Response) return caller;
  if (!isSameOriginRequest(request)) return crossOrigin();
  if (!caller.pd) return notPaired();
  const text = await request.text().catch(() => "");
  let body: unknown = null;
  try {
    body = text.length <= MAX_BODY_CHARS ? JSON.parse(text) : null;
  } catch {
    body = null;
  }
  const push = parsePushSubscription(body);
  if (!push) {
    return NextResponse.json({ error: "Not a push subscription this box can use.", code: "bad_subscription" }, { status: 400, headers: NO_STORE });
  }
  if (!(await setPairedDevicePush(caller.pd, push))) return noDevice();
  return NextResponse.json({ ok: true, enabled: true }, { headers: NO_STORE });
}

export async function DELETE(request: Request): Promise<Response> {
  const caller = await ownerDevice(request);
  if (caller instanceof Response) return caller;
  if (!isSameOriginRequest(request)) return crossOrigin();
  const id = new URL(request.url).searchParams.get("id") ?? caller.pd;
  if (!id) return notPaired();
  if (!(await setPairedDevicePush(id, null))) return noDevice();
  return NextResponse.json({ ok: true, enabled: false }, { headers: NO_STORE });
}
