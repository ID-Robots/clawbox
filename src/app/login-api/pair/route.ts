import { NextResponse } from "next/server";
import { createSessionCookie, getSessionSigningSecret } from "@/lib/auth";
import { recordAudit } from "@/lib/audit-log";
import { isTunnelRequest } from "@/lib/host-allowlist";
import type { Locale } from "@/lib/i18n";
import { cookieClaims } from "@/lib/owner-session";
import { createPairingToken, PAIRED_SESSION_SECONDS, PAIRING_RATE_WINDOW_MS, redeemPairingToken } from "@/lib/phone-pairing";
import { sessionIdentity } from "@/lib/route-auth";
import { translations } from "@/lib/translations";
import { getTunnelStatus } from "@/lib/tunnel";

export const dynamic = "force-dynamic";

/**
 * Pair a phone by scanning a QR code (TASK-3703, src/lib/phone-pairing.ts).
 *
 * POST — a signed-in person asks for a one-time code: the box's Remote Access
 *        address with the token, for Settings to draw as a QR code, and the
 *        code's id, which the phone's device row names once it is used. 403
 *        from a paired phone (its codes would outlive its Revoke), 409 while
 *        Remote Access is off, 429 past the per-person limit.
 * GET  — `?t=<token>`, the phone opening that address. Public like the rest of
 *        /login-api: the token is the credential. Spent on first use; the phone
 *        gets the normal session cookie of the person who made the code, bound
 *        to a new paired device, and lands on the desktop (chat-first on a
 *        phone), which invites "Add to Home Screen". A used, expired or unknown
 *        code gets one plain page that says no more than that.
 */

const HEADERS = {
  "cache-control": "no-store",
  "referrer-policy": "no-referrer",
  "x-robots-tag": "noindex, nofollow",
  "x-content-type-options": "nosniff",
} as const;

/** Same as /login's: Secure only over HTTPS (the tunnel), or the cookie never comes back. */
function requestIsHttps(req: Request): boolean {
  const xfp = req.headers.get("x-forwarded-proto")?.split(",")[0]?.trim();
  if (xfp) return xfp === "https";
  try {
    return new URL(req.url).protocol === "https:";
  } catch {
    return false;
  }
}

function escapeHtml(text: string): string {
  return text.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
}

/** The browser's first language this app has, else English. */
function localeOf(req: Request): Locale {
  for (const part of (req.headers.get("accept-language") ?? "").split(",")) {
    const lang = part.trim().slice(0, 2).toLowerCase();
    if (lang && Object.prototype.hasOwnProperty.call(translations, lang)) return lang as Locale;
  }
  return "en";
}

function refused(req: Request): Response {
  const t = translations[localeOf(req)];
  const title = t["remoteControl.pair.invalidTitle"];
  const body = t["remoteControl.pair.invalidBody"];
  const html = `<!doctype html>
<html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(title)}</title></head>
<body style="font-family:system-ui,sans-serif;background:#111;color:#eee;display:flex;min-height:90vh;align-items:center;justify-content:center">
<main style="max-width:28rem;padding:1.5rem;text-align:center" data-result="refused">
<h1 style="font-size:1.25rem">${escapeHtml(title)}</h1>
<p style="opacity:.8">${escapeHtml(body)}</p>
</main>
</body></html>
`;
  return new Response(html, { status: 410, headers: { "content-type": "text/html; charset=utf-8", ...HEADERS } });
}

export async function GET(request: Request): Promise<Response> {
  let token = "";
  try {
    const values = new URL(request.url).searchParams.getAll("t");
    token = values.length === 1 ? values[0] : "";
  } catch {
    // below: no token, no sign-in
  }
  let secret: string;
  try {
    secret = await getSessionSigningSecret();
  } catch {
    return refused(request);
  }
  // No sign-in could be made: the token is not spent.
  if (!secret) return refused(request);
  const now = Date.now();
  const paired = await redeemPairingToken(token, request.headers.get("user-agent"), now).catch(() => null);
  if (!paired) return refused(request);
  // Signed with the generation redemption checked, never a separate read — and
  // to end PAIRED_SESSION_SECONDS from the instant its device row was paired,
  // the one clock read its Max-Age counts from too (TASK-3792).
  const cookie = createSessionCookie(PAIRED_SESSION_SECONDS, secret, paired.gen, {
    u: paired.username,
    ...(paired.sv ? { sv: paired.sv } : {}),
    pd: paired.deviceId,
  }, Math.floor(now / 1000) + PAIRED_SESSION_SECONDS);
  await recordAudit(
    { event: "login", actor: paired.username, detail: { remote: isTunnelRequest(request.headers), via: "phone_pairing" } },
    request,
  ).catch(() => undefined);
  // Relative, so it never names the host the standalone server sees instead of the one the phone opened.
  const res = new NextResponse(null, { status: 302, headers: { Location: "/?notice=paired", ...HEADERS } });
  res.cookies.set("clawbox_session", cookie, {
    httpOnly: true,
    sameSite: "lax",
    path: "/",
    maxAge: PAIRED_SESSION_SECONDS,
    secure: requestIsHttps(request),
  });
  return res;
}

/** A HEAD (a link preview, a scanner) must never spend the token GET would. */
export async function HEAD(): Promise<Response> {
  return new Response(null, { status: 405, headers: { allow: "GET, POST", ...HEADERS } });
}

export async function POST(request: Request): Promise<Response> {
  const who = await sessionIdentity(request);
  if (!who) return NextResponse.json({ error: "Authentication required" }, { status: 401, headers: HEADERS });
  // A paired phone pairs no more phones: those would stay signed in after it
  // is revoked. Claims that cannot be re-read are refused like a missing session.
  const claims = await cookieClaims(request);
  if (!claims) return NextResponse.json({ error: "Authentication required" }, { status: 401, headers: HEADERS });
  if (claims.pd !== undefined) {
    return NextResponse.json(
      { error: "A paired phone cannot pair another one.", code: "paired_device" },
      { status: 403, headers: HEADERS },
    );
  }
  const tunnel = await getTunnelStatus().catch(() => null);
  let origin: string | null = null;
  try {
    origin = tunnel?.running && tunnel.tunnelUrl ? new URL(tunnel.tunnelUrl).origin : null;
  } catch {
    origin = null;
  }
  if (!origin || !origin.startsWith("https://")) {
    return NextResponse.json({ error: "Remote Access is off.", code: "remote_off" }, { status: 409, headers: HEADERS });
  }
  // Bound to the generation this cookie was verified at (readSessionClaims
  // counts a cookie without one as 0) and the session version sessionIdentity
  // verified (null for the owner): a password change since makes no code.
  const made = await createPairingToken(
    who,
    Date.now(),
    typeof claims.gen === "number" ? claims.gen : 0,
    who.isOwner ? null : typeof claims.sv === "string" ? claims.sv : "",
  );
  if (!made.ok) {
    return made.code === "rate_limited"
      ? NextResponse.json(
        { error: "Too many pairing codes. Try again in a few minutes.", code: "rate_limited" },
        { status: 429, headers: { ...HEADERS, "retry-after": String(PAIRING_RATE_WINDOW_MS / 1000) } },
      )
      : NextResponse.json({ error: "Authentication required" }, { status: 401, headers: HEADERS });
  }
  return NextResponse.json(
    { url: `${origin}/login-api/pair?t=${made.token}`, id: made.id, expiresAt: made.expiresAt },
    { headers: HEADERS },
  );
}
