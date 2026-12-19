import { NextResponse } from "next/server";
import { recordAudit } from "@/lib/audit-log";
import { listPairedDevices, revokePairedDevice } from "@/lib/phone-pairing";
import { sessionIdentity } from "@/lib/route-auth";

export const dynamic = "force-dynamic";

/**
 * The phones paired by QR code (TASK-3703, src/lib/phone-pairing.ts), for
 * Settings → Remote Control. A person sees and revokes their own; the owner
 * every one. Revoke (`DELETE ?id=`) ends that phone's session: its next
 * request is signed out.
 */

const NO_STORE = { "cache-control": "no-store" } as const;

export async function GET(request: Request): Promise<Response> {
  const who = await sessionIdentity(request);
  if (!who) return NextResponse.json({ error: "Authentication required" }, { status: 401, headers: NO_STORE });
  return NextResponse.json({ devices: await listPairedDevices(who) }, { headers: NO_STORE });
}

export async function DELETE(request: Request): Promise<Response> {
  const who = await sessionIdentity(request);
  if (!who) return NextResponse.json({ error: "Authentication required" }, { status: 401, headers: NO_STORE });
  const id = new URL(request.url).searchParams.get("id") ?? "";
  if (!(await revokePairedDevice(who, id))) {
    return NextResponse.json({ error: "No such device." }, { status: 404, headers: NO_STORE });
  }
  await recordAudit({ event: "logout", actor: who.username, detail: { via: "device_revoke" } }, request).catch(() => undefined);
  return NextResponse.json({ ok: true }, { headers: NO_STORE });
}
