/**
 * Where everything in Settings is (TASK-3907): the pages, their order, the old
 * names that still open them, and the words that find them. No React here.
 */
import type { SettingsKey } from "@/lib/settings-translations";

export const CHANNEL_IDS = ["telegram", "email", "whatsapp", "discord"] as const;
export type ChannelId = (typeof CHANNEL_IDS)[number];

export const PAGE_IDS = [
  "home", "ai", "localAi", "channels", ...CHANNEL_IDS, "connections", "voice", "appearance", "monitors", "wifi", "remote", "people", "password",
  "update", "system", "power", "about", "harness", "jobs", "performance", "cluster", "linkedBoxes",
] as const;
export type PageId = (typeof PAGE_IDS)[number];

/** A name in use before the pages moved, and the page it opens now. */
const OLD_NAMES: Readonly<Record<string, PageId>> = { localModels: "localAi", users: "people", account: "password" };
/** The blocks a link may ask for (`NOTIFY_ACTION_FOCUS`, or the block's own id) that live on another page than they did: the page they were on, and the one they are on now. */
const MOVED_FOCUS: Readonly<Record<string, { from: PageId; to: PageId }>> = {
  jobAlerts: { from: "harness", to: "jobs" },
  "set-google": { from: "channels", to: "connections" },
};

/** A deep link's page: an old name or a new one; null for anything else. */
export function toPage(value: unknown, focus?: unknown): PageId | null {
  if (typeof value !== "string") return null;
  const page = Object.prototype.hasOwnProperty.call(OLD_NAMES, value) ? OLD_NAMES[value] : PAGE_IDS.find((id) => id === value) ?? null;
  const moved = typeof focus === "string" && Object.prototype.hasOwnProperty.call(MOVED_FOCUS, focus) ? MOVED_FOCUS[focus] : null;
  return moved && page === moved.from ? moved.to : page;
}

export const isChannel = (page: PageId): page is ChannelId => (CHANNEL_IDS as readonly string[]).includes(page);
/** Home and the list of chat apps show how every channel is, so they ask for all four. */
export const asksForChannel = (page: PageId, id: ChannelId): boolean => page === id || page === "channels" || page === "home";
/** The row of the list that is lit for a page that has none of its own. */
export const navOf = (page: PageId): PageId => (isChannel(page) ? "channels" : page === "localAi" ? "ai" : page);

export const PAGE_NAME: Readonly<Record<PageId, string>> = {
  home: "set.home", ai: "set.ai", localAi: "set.ai", channels: "set.channels", telegram: "settings.telegram", email: "settings.email", whatsapp: "settings.whatsapp", discord: "settings.discord", connections: "set.connections",
  voice: "set.voice", appearance: "set.look", monitors: "set.monitors", wifi: "set.wifi", remote: "set.remote", people: "set.people", password: "set.password",
  update: "set.update", system: "set.health", power: "set.power", about: "set.about", harness: "set.harness", jobs: "set.jobs", performance: "set.performance", cluster: "set.cluster", linkedBoxes: "set.linkedBoxes",
};
export const PAGE_ICON: Readonly<Record<PageId, string>> = {
  home: "home", ai: "auto_awesome", localAi: "memory", channels: "forum", telegram: "send", email: "mail", whatsapp: "chat", discord: "forum", connections: "link", voice: "record_voice_over", appearance: "palette", monitors: "desktop_windows",
  wifi: "wifi", remote: "travel_explore", people: "group", password: "key", update: "system_update_alt", system: "monitor_heart", power: "power_settings_new", about: "help", harness: "tune", jobs: "schedule", performance: "speed", cluster: "hub", linkedBoxes: "workspaces",
};

/** The list, by what a person wants to do, the most used first; the rare and technical last and shut. */
export const NAV: readonly { id: string; label?: SettingsKey; pages: readonly PageId[]; folded?: boolean }[] = [
  { id: "home", pages: ["home"] },
  { id: "assistant", label: "set.group.assistant", pages: ["ai", "channels", "connections", "voice"] },
  { id: "desktop", label: "set.group.desktop", pages: ["appearance", "monitors"] },
  { id: "connection", label: "set.group.connection", pages: ["wifi", "remote"] },
  { id: "people", label: "set.group.people", pages: ["people", "password"] },
  { id: "box", label: "set.group.box", pages: ["update", "system", "power", "about"] },
  { id: "advanced", label: "set.advanced", pages: ["harness", "jobs", "performance", "cluster", "linkedBoxes"], folded: true },
];

export interface Finding { id: string; page: PageId; label: string; find: SettingsKey; /** `id` of the block on the page to bring into view. */ at?: string; owner?: boolean; /** The edition whose page has no such block. */ notOn?: string }
/** Everything the search knows. `label` is what is shown, `find` the ordinary words (and the old names) that lead there. */
export const FINDINGS: readonly Finding[] = [
  { id: "home", page: "home", label: "set.home", find: "set.find.home" },
  { id: "ai", page: "ai", label: "set.ai.now", find: "set.find.ai" },
  { id: "aiConnect", page: "ai", label: "set.ai.connect", find: "set.find.aiConnect", at: "set-ai-connect" },
  { id: "aiSpend", page: "ai", label: "set.ai.spend", find: "set.find.aiSpend", at: "set-ai-spend", owner: true },
  { id: "localAi", page: "localAi", label: "set.localAi", find: "set.find.localAi" },
  { id: "channels", page: "channels", label: "set.channels", find: "set.find.channels" },
  { id: "telegram", page: "telegram", label: "settings.telegram", find: "set.find.telegram" },
  { id: "email", page: "email", label: "settings.email", find: "set.find.email" },
  { id: "whatsapp", page: "whatsapp", label: "settings.whatsapp", find: "set.find.whatsapp" },
  { id: "discord", page: "discord", label: "settings.discord", find: "set.find.discord" },
  { id: "connections", page: "connections", label: "set.connections", find: "set.find.connections" },
  { id: "google", page: "connections", label: "settings.googleConnect.title", find: "set.find.google", at: "set-google" },
  { id: "microsoft", page: "connections", label: "set.connections.microsoft", find: "set.find.microsoft", at: "set-microsoft" },
  { id: "slack", page: "connections", label: "set.connections.slack", find: "set.find.slack", at: "set-slack" },
  { id: "voice", page: "voice", label: "set.voice", find: "set.find.voice" },
  { id: "calls", page: "voice", label: "call.settings.title", find: "set.find.calls", at: "set-calls" },
  { id: "theme", page: "appearance", label: "settings.theme.label", find: "set.find.theme", at: "set-theme" },
  { id: "language", page: "appearance", label: "settings.language", find: "set.find.language", at: "set-language" },
  { id: "wallpaper", page: "appearance", label: "settings.wallpaper", find: "set.find.wallpaper", at: "set-picture" },
  { id: "loginWallpaper", page: "appearance", label: "set.login.wallpaper", find: "set.find.loginWallpaper", at: "set-login-wallpaper", owner: true },
  { id: "mascot", page: "appearance", label: "set.look.companion", find: "set.find.mascot", at: "set-mascot" },
  { id: "monitors", page: "monitors", label: "set.monitors", find: "set.find.monitors" },
  { id: "wifi", page: "wifi", label: "set.wifi.choose", find: "set.find.wifi", at: "set-wifi-join" },
  { id: "address", page: "wifi", label: "set.wifi.address", find: "set.find.address", at: "set-address" },
  { id: "hotspot", page: "wifi", label: "set.wifi.own", find: "set.find.hotspot", at: "set-hotspot" },
  { id: "remote", page: "remote", label: "set.remote", find: "set.find.remote" },
  { id: "people", page: "people", label: "set.people", find: "set.find.people" },
  { id: "password", page: "password", label: "set.password", find: "set.find.password" },
  { id: "admins", page: "people", label: "users.admin.title", find: "set.find.admins", at: "set-admins", owner: true },
  { id: "twoFactor", page: "password", label: "settings.twoFactor.title", find: "set.find.twoFactor", at: "set-two-factor", owner: true },
  { id: "update", page: "update", label: "set.update", find: "set.find.update" },
  { id: "health", page: "system", label: "set.health", find: "set.find.health" },
  { id: "sessionTime", page: "system", label: "login.duration", find: "set.find.sessionTime", at: "set-session-time", owner: true },
  { id: "restart", page: "power", label: "set.power.restart", find: "set.find.restart" },
  { id: "reset", page: "power", label: "set.power.erase", find: "set.find.reset", at: "set-erase", owner: true },
  { id: "about", page: "about", label: "set.about", find: "set.find.about" },
  { id: "diagnostics", page: "about", label: "settings.downloadDiagnostics", find: "set.find.diagnostics", at: "set-diagnostics", owner: true },
  { id: "harness", page: "harness", label: "set.harness.engine", find: "set.find.harness" },
  { id: "tools", page: "harness", label: "set.harness.may", find: "set.find.tools", at: "set-may" },
  { id: "jobs", page: "jobs", label: "set.jobs", find: "set.find.jobs" },
  { id: "performance", page: "performance", label: "set.performance", find: "set.find.performance" },
  { id: "databases", page: "performance", label: "dbMaintenance.title", find: "set.find.databases", at: "set-databases", notOn: "hermes" },
  { id: "cluster", page: "cluster", label: "set.cluster", find: "set.find.cluster" },
  { id: "linkedBoxes", page: "linkedBoxes", label: "set.linkedBoxes", find: "set.find.linkedBoxes" },
];

/** Words of a question that say nothing about where the answer is. */
const SMALL_WORDS = new Set("a an the is it my i am me to of in on for with how why which what where do does can and or using box от на за в с се си ми е и да не как защо кой коя кое какво къде може искам аз ли кутия кутията".split(" "));
/** What to do with a thing, not which thing: every page can be opened and changed. */
const WEAK_WORDS = new Set("change use turn connect add set open show get see make start stop switch смени промени ползвам ползвай включи изключи свържи добави отвори покажи виж направи".split(" "));
const words = (text: string) => text.toLowerCase().normalize("NFKC").replace(/[‑–—]/g, "-").split(/[^\p{L}\p{N}.-]+/u).filter(Boolean);

/**
 * What a person typed, against every setting's name and words, best first.
 * A whole question works ("why is it slow"): the small words are left out, and
 * a setting is in when it answers at least half as well as the best one does.
 */
export function search(query: string, entries: readonly { finding: Finding; label: string; text: string }[]): Finding[] {
  const typed = words(query);
  const asked = typed.filter((word) => !SMALL_WORDS.has(word));
  const wanted = asked.length ? asked : typed;
  if (!wanted.length) return [];
  const scored = entries.map(({ finding, label, text }, order) => {
    const name = words(label);
    const other = words(text);
    let score = 0;
    for (const word of wanted) {
      // A longer form of a known word ("monitors", "паролата"): the word begins it.
      const longer = (one: string) => word.length > 4 && one.length > 3 && word.startsWith(one);
      const hit = name.includes(word) ? 8
        : name.some((one) => one.startsWith(word) || longer(one)) ? 6
          : other.includes(word) ? 5
            : other.some((one) => one.startsWith(word) || longer(one)) ? 4
              : word.length > 3 && other.some((one) => one.includes(word)) ? 2 : 0;
      score += WEAK_WORDS.has(word) ? hit / 4 : hit;
    }
    return { finding, score, order };
  });
  const best = Math.max(...scored.map((one) => one.score));
  return best === 0 ? [] : scored.filter((one) => one.score >= best / 2).sort((a, b) => b.score - a.score || a.order - b.order).slice(0, 8).map((one) => one.finding);
}
