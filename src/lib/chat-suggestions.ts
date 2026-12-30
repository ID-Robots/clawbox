/**
 * The ideas an empty chat offers (TASK-4116). A press sends one at once, so each
 * is a whole message the assistant can answer. Its words are `chat.suggest.<id>`.
 */
export interface ChatSuggestion {
  id: string;
  group: "start" | "everyday" | "talk" | "apps" | "care" | "privacy";
  icon: string;
  fallback: string;
  /** Another user's chat cannot do it, or only the owner can act on the answer. */
  owner?: boolean;
  /** Only where OpenClaw runs. */
  openclaw?: boolean;
}

// "What is on my calendar today?" belongs in `everyday` once boxes ship with a
// Google or Microsoft client id: until then nobody can connect a calendar.
export const CHAT_SUGGESTIONS: readonly ChatSuggestion[] = [
  { id: "abilities", group: "start", icon: "explore", fallback: "What can you do on this box?" },
  { id: "examples", group: "start", icon: "lightbulb", fallback: "Show me three things people use ClawBox for" },
  { id: "phone", group: "start", icon: "smartphone", fallback: "How do I use you from my phone?", owner: true },
  { id: "setup", group: "start", icon: "checklist", fallback: "What should I set up first?", owner: true },
  { id: "mail", group: "everyday", icon: "mail", fallback: "Summarise my unread email", owner: true },
  { id: "remind", group: "everyday", icon: "alarm", fallback: "Remind me of something tomorrow morning", owner: true },
  { id: "briefing", group: "everyday", icon: "newspaper", fallback: "Can you write me a morning briefing every day?", owner: true },
  { id: "telegram", group: "talk", icon: "send", fallback: "Connect me to Telegram", owner: true },
  { id: "telegramCheck", group: "talk", icon: "troubleshoot", fallback: "My Telegram bot does not answer, check it", owner: true },
  { id: "voice", group: "talk", icon: "mic", fallback: "How do I talk to you by voice?" },
  { id: "whatsapp", group: "talk", icon: "chat", fallback: "Can you read my WhatsApp messages?", owner: true },
  { id: "app", group: "apps", icon: "widgets", fallback: "Build me a small app", owner: true },
  { id: "installApps", group: "apps", icon: "apps", fallback: "Which apps can I install?", owner: true, openclaw: true },
  { id: "webpage", group: "apps", icon: "web", fallback: "Make me a web page about my hobby", owner: true },
  { id: "codingAgent", group: "apps", icon: "smart_toy", fallback: "What can the Coding Agent do for me?", owner: true },
  { id: "health", group: "care", icon: "monitor_heart", fallback: "Is this box healthy?", owner: true },
  { id: "update", group: "care", icon: "system_update_alt", fallback: "Is there an update for my ClawBox?", owner: true },
  { id: "backup", group: "care", icon: "backup", fallback: "Back up my box", owner: true },
  { id: "login", group: "care", icon: "key", fallback: "How do I change my password?" },
  { id: "model", group: "privacy", icon: "neurology", fallback: "Which AI model are you using?" },
  { id: "offline", group: "privacy", icon: "wifi_off", fallback: "Can you work without the internet?", owner: true },
  // Every user of a home box talks to the assistant that remembers the owner.
  { id: "memory", group: "privacy", icon: "psychology", fallback: "What do you remember about me?", owner: true },
  { id: "privacy", group: "privacy", icon: "lock", fallback: "What stays private on this box?" },
];

const SHOWN_AT_ONCE = 4;
const SHOWN_STORAGE_KEY = "clawbox-chat-suggestions-shown";

/**
 * Four of `allowed`, each from a group of its own, new ones before any of
 * `shown`. Once all were shown it starts over. The group with most left goes
 * first: that way four groups last until nothing new is left.
 */
export function pickSuggestions(
  allowed: readonly ChatSuggestion[],
  shown: readonly string[],
  random: () => number = Math.random,
): { picked: ChatSuggestion[]; shown: string[] } {
  let seen = new Set(shown);
  const picked: ChatSuggestion[] = [];
  while (picked.length < SHOWN_AT_ONCE) {
    if (allowed.every((s) => seen.has(s.id))) seen = new Set(picked.map((s) => s.id));
    const open = allowed.filter((s) => !picked.some((p) => p.group === s.group));
    if (open.length === 0) break;
    const fresh = open.filter((s) => !seen.has(s.id));
    const from = fresh.length > 0 ? fresh : open;
    const left = (s: ChatSuggestion) => from.filter((other) => other.group === s.group).length;
    const most = Math.max(...from.map(left));
    const best = from.filter((s) => left(s) === most);
    const next = best[Math.floor(random() * best.length)];
    picked.push(next);
    seen.add(next.id);
  }
  return { picked: allowed.filter((s) => picked.includes(s)), shown: allowed.filter((s) => seen.has(s.id)).map((s) => s.id) };
}

/** What each empty chat of this page shows, so a reconnect or a look at another tab does not change it. */
const held = new Map<string, { who: string; picked: ChatSuggestion[] }>();

/** What was shown, per user, while the browser refuses to store it: then for this page alone. */
const unstored = new Map<string, string[]>();

/** The four of the empty conversation `chat`; what was shown is kept in this browser, per user. */
export function suggestionsFor(chat: string, { user, owner, hermes }: { user: string | null; owner: boolean; hermes: boolean }): ChatSuggestion[] {
  const who = JSON.stringify([user, owner, hermes]);
  const now = held.get(chat);
  if (now?.who === who) return now.picked;
  // The owner's key is the bare one, as for the chat's tabs (tabsStorageKeyFor).
  const storageKey = user ? `${SHOWN_STORAGE_KEY}:user:${user}` : SHOWN_STORAGE_KEY;
  let shown = unstored.get(storageKey) ?? [];
  if (!unstored.has(storageKey)) {
    try {
      const stored: unknown = JSON.parse(window.localStorage.getItem(storageKey) ?? "[]");
      if (Array.isArray(stored)) shown = stored.filter((id) => typeof id === "string");
    } catch { /* private mode, or not ours: start over */ }
  }
  const may = (s: ChatSuggestion) => (owner || !s.owner) && !(hermes && s.openclaw);
  const next = pickSuggestions(CHAT_SUGGESTIONS.filter(may), shown);
  // What is not on offer now (the other runtime's) keeps its mark for when it is.
  const keep = [...CHAT_SUGGESTIONS.filter((s) => !may(s) && shown.includes(s.id)).map((s) => s.id), ...next.shown];
  try {
    window.localStorage.setItem(storageKey, JSON.stringify(keep));
    unstored.delete(storageKey);
  } catch { unstored.set(storageKey, keep); }
  held.set(chat, { who, picked: next.picked });
  return next.picked;
}

/** The conversation has begun: the next empty one in its place gets others. */
export function endSuggestions(chat: string): void {
  held.delete(chat);
}

/** The composer with a suggestion that cannot go out now: under the words already there, once. */
export function draftWithSuggestion(draft: string, text: string): string {
  if (!draft.trim()) return text;
  return draft === text || draft.endsWith(`\n\n${text}`) ? draft : `${draft}\n\n${text}`;
}
