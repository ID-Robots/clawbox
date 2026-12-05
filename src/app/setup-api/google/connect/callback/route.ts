import { finishGoogleConnect, type GoogleConnectResult } from "@/lib/google-connect";
import type { Locale } from "@/lib/i18n";
import { googleConnectOAuth } from "@/lib/oauth-config";
import { requireSession } from "@/lib/route-auth";
import { translations } from "@/lib/translations";

export const dynamic = "force-dynamic";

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

/**
 * Where the clawbox.com relay sends the browser after Google's consent, with
 * Google's query unchanged (docs/agents/google-connect.md). A top-level
 * navigation from another site, so there is no Origin to check: the one-use
 * state this box stored, the owner's session (a lax cookie rides along) and
 * the PKCE verifier only this box holds are what bind it to the sign-in the
 * owner started. Answers a small page for that tab; Settings sees the result
 * through its own status poll.
 */
export async function GET(req: Request) {
  const denied = await requireSession(req, { ownerOnly: true });
  if (denied) return denied;
  const config = googleConnectOAuth();
  const result: GoogleConnectResult = config
    ? await finishGoogleConnect(config, new URL(req.url).searchParams)
    : { ok: false, status: 404, code: "not_configured", error: "ClawBox's Google sign-in is not set up on this box." };

  const t = translations[localeOf(req)];
  const title = t[result.ok ? "settings.googleConnect.doneTitle" : "settings.googleConnect.failTitle"];
  const body = t[result.ok ? "settings.googleConnect.doneBody" : "settings.googleConnect.failBody"];
  const detail = result.ok
    ? result.email
    : result.code === "undo_incomplete" ? t["settings.googleConnect.undoIncomplete"] : result.error;
  const html = `<!doctype html>
<html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(title)}</title></head>
<body style="font-family:system-ui,sans-serif;background:#111;color:#eee;display:flex;min-height:90vh;align-items:center;justify-content:center">
<main style="max-width:28rem;padding:1.5rem;text-align:center" data-result="${result.ok ? "connected" : escapeHtml(result.code)}">
<h1 style="font-size:1.25rem">${escapeHtml(title)}</h1>
<p>${escapeHtml(detail)}</p>
<p style="opacity:.7">${escapeHtml(body)}</p>
</main>${result.ok ? "\n<script>setTimeout(function(){window.close()},1500)</script>" : ""}
</body></html>
`;
  return new Response(html, {
    status: result.ok ? 200 : result.status,
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store",
      "Referrer-Policy": "no-referrer",
    },
  });
}
