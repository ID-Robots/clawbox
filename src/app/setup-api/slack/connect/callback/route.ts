import { finishSlack } from "@/lib/connections/slack";
import { problemText } from "@/lib/connections/status";
import type { Locale } from "@/lib/i18n";
import { slackConnectOAuth } from "@/lib/oauth-config";
import { requireSession } from "@/lib/route-auth";
import { translations } from "@/lib/translations";

export const dynamic = "force-dynamic";

const escapeHtml = (text: string) => text.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

/** The browser's first language this app has, else English. */
function localeOf(req: Request): Locale {
  for (const part of (req.headers.get("accept-language") ?? "").split(",")) {
    const lang = part.trim().slice(0, 2).toLowerCase();
    if (lang && Object.hasOwn(translations, lang)) return lang as Locale;
  }
  return "en";
}

/**
 * Where the clawbox.com relay sends the browser after Slack's page, with
 * Slack's query unchanged (docs/agents/connections.md). It comes from another
 * site, so there is no Origin to check: the one-use state, the owner's session
 * and the PKCE verifier only this box has bind it to the sign-in the owner
 * started, as in Connect Google. Answers a small page for that tab; Settings
 * sees the result when it next asks.
 */
export async function GET(req: Request) {
  const denied = await requireSession(req, { ownerOnly: true });
  if (denied) return denied;
  const config = slackConnectOAuth();
  const outcome = config ? await finishSlack(config, new URL(req.url).searchParams) : "app_setup";
  const t = translations[localeOf(req)];
  const [result, title, detail, next] = typeof outcome === "object"
    ? ["connected", t["set.connections.slackDone"], outcome.account, t["settings.googleConnect.doneBody"]]
    : [outcome, t["set.connections.slackNotDone"], t[problemText(outcome)], t["settings.googleConnect.failBody"]];
  const html = `<!doctype html>
<html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(title)}</title></head>
<body style="font-family:system-ui,sans-serif;background:#111;color:#eee;display:flex;min-height:90vh;align-items:center;justify-content:center">
<main style="max-width:28rem;padding:1.5rem;text-align:center" data-result="${result}">
<h1 style="font-size:1.25rem">${escapeHtml(title)}</h1>
<p>${escapeHtml(detail)}</p>
<p style="opacity:.7">${escapeHtml(next)}</p>
</main>${result === "connected" ? "\n<script>setTimeout(function(){window.close()},1500)</script>" : ""}
</body></html>
`;
  return new Response(html, {
    status: result === "connected" ? 200 : 400,
    headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" },
  });
}
