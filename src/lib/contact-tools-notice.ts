/**
 * The one notice the owner gets after the update that took commands and files
 * from their contacts (TASK-4226, docs/agents/contacts.md). A notice is on the
 * desktop for a minute, so this one waits for a desktop to be open: the notice
 * ring's route (setup-api/kv) says when one asks.
 *
 * SERVER ONLY.
 */

import { get as configGet, set as configSet } from "@/lib/config-store";
import { notifyOwner } from "@/lib/email-notify";
import { personSession } from "@/lib/owner-session";
import { isPreferenceLanguage, PREFERENCE_KEY_PREFIX } from "@/lib/preference-schema";
import { processStore } from "@/lib/process-store";

/** "due" until a desktop showed it, then "done"; "done" at once on a box with nobody to limit. */
const NOTICE_KEY = "contact_tools_notice";
type NoticeChannel = "telegram" | "discord" | "whatsapp";

const waiting = processStore("contact-tools-notice", () => ({ channel: null as NoticeChannel | null, showing: false }));

/** `channel`: where the first contact without commands and files is, null when there is none. Decides once per box. */
export async function planContactToolsNotice(channel: string | null): Promise<void> {
  const state = await configGet(NOTICE_KEY);
  if (state === "done") return;
  if (!channel) {
    if (state !== "due") await configSet(NOTICE_KEY, "done");
    return;
  }
  if (state !== "due") await configSet(NOTICE_KEY, "due");
  waiting.channel = channel === "discord" || channel === "whatsapp" ? channel : "telegram";
}

/** A desktop is open and asks for its notices. Only the owner's own uses this one up: not another person's, nor a tool with the box's bearer. */
export async function desktopAsksForNotices(req: Request): Promise<void> {
  if (!waiting.channel || !(await personSession(req))?.isOwner) return;
  const { channel } = waiting;
  // One at a time: the check every minute may ask for it again while it is being shown.
  if (!channel || waiting.showing) return;
  waiting.channel = null;
  waiting.showing = true;
  try {
    if (await configGet(NOTICE_KEY) === "done") return;
    const { loadLocaleTable } = await import("@/lib/translation-chunks");
    const lang = await configGet(`${PREFERENCE_KEY_PREFIX}ui_language`);
    const words = await loadLocaleTable(isPreferenceLanguage(lang) ? lang : "en");
    await notifyOwner(words["set.contactTools.notice"], { open: "settings", section: channel });
    await configSet(NOTICE_KEY, "done");
  } catch (err) {
    waiting.channel = channel;
    console.error("[contact-tools] the notice could not be shown:", err instanceof Error ? err.message : err);
  } finally {
    waiting.showing = false;
  }
}
