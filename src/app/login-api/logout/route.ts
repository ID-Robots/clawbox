import { NextResponse } from "next/server";
import { auditActorOf, recordAudit } from "@/lib/audit-log";
import { cookieClaims } from "@/lib/owner-session";
import { endPairedSession } from "@/lib/phone-pairing";

export const dynamic = "force-dynamic";

export async function POST(request?: Request) {
  // Only a sign-out of a session this box still honours is a line in the
  // audit log: anyone may ask this route to clear a cookie they do not have.
  if (request) {
    const actor = await auditActorOf(request);
    if (actor) await recordAudit({ event: "logout", actor }, request);
    // A paired phone's session ends here, not with its cookie alone: a renewal
    // still being answered sets that cookie again (TASK-3923).
    await endPairedSession(await cookieClaims(request)).catch((err) => console.error("[logout] ending the paired session failed:", err));
  }
  const res = NextResponse.json({ success: true });
  // Match the Secure attribute to how the request arrived so the clear reliably
  // removes a cookie that login set Secure over HTTPS (tunnel). On plain-HTTP
  // LAN access Secure must stay off or the browser would reject it.
  const xfp = request?.headers.get("x-forwarded-proto")?.split(",")[0]?.trim();
  let isHttps = xfp === "https";
  if (!xfp && request) {
    try { isHttps = new URL(request.url).protocol === "https:"; } catch { isHttps = false; }
  }
  res.cookies.set("clawbox_session", "", {
    httpOnly: true,
    sameSite: "lax",
    path: "/",
    maxAge: 0,
    secure: isHttps,
  });
  return res;
}
