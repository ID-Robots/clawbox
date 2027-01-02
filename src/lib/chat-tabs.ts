/**
 * The chat's tab inventory — which side conversations the owner has open
 * beside the main one — as ONE list for every browser that signs in to the box.
 *
 * Client-safe on purpose (no `fs`): the popup and the route share the record
 * shape, the key rule and the merge, so what a phone sends and what the desktop
 * is handed back cannot drift apart. The disk half is `chat-tab-store.ts`.
 *
 * WHY THIS EXISTS (TASK-1159). The list used to live in each browser's own
 * localStorage. The SESSIONS behind the tabs were always on the box — the
 * gateway files one per `agent:<id>:clawbox-…` key, the Hermes transcript store
 * one file per `desktop-…` key — but nothing ever asked the box which ones
 * existed. A conversation started on the phone was therefore invisible on the
 * desktop, which showed its own (empty) list and the main "ClawBox" tab, and
 * vice versa. No server response was filtering anything: there was no server
 * response to filter.
 *
 * WHY A MERGE AND NOT A SAVED LIST. Two browsers writing "the list" whole would
 * each overwrite the other's newest tab. Every change here is monotonic
 * instead — a tab is added, a placeholder name becomes a real one, a closed key
 * is remembered as closed — so the order two devices' requests land in cannot
 * lose either one's change, and a device that was offline for a week can send
 * its whole cached list without resurrecting a tab closed elsewhere meanwhile.
 */

import { isEarlierUserMainKey, isUserTabKey } from "@/lib/chat-scope";
import { roleAgentId, roleIdFromAgentId } from "@/lib/agent-roles";

/** One side conversation, as the strip shows it and the box keeps it. */
export interface ChatTabRecord {
  /** The session key as the transport minted it — see `HarnessAdapter.newSessionKey`. */
  key: string;
  label: string;
  createdAt: number;
  /** Still carrying its "Chat N" placeholder: the first thing the owner
   *  types becomes the label, once. */
  autoLabel?: boolean;
  /** The N its placeholder was minted with; the next tab takes max+1, so
   *  closing "Chat 2" while "Chat 3" lives can never mint a second "Chat 3". */
  seq?: number;
  /**
   * The agent role this conversation talks to, `clawbox-role-<id>` (TASK-3711,
   * src/lib/agent-roles.ts). Only a Hermes tab needs it: its `desktop-…` key
   * names no agent, so every turn sends this one. An OpenClaw tab's key
   * carries its agent already (`agent:clawbox-role-<id>:clawbox-…`).
   */
  agent?: string;
}

/** A key closed on some device, and when — so no stale cache can bring it back. */
export interface ClosedChatTab {
  key: string;
  at: number;
}

/**
 * The conversation the owner last sent a turn in, on any device (TASK-1364).
 *
 * The strip was one list everywhere, but which tab was OPEN stayed each
 * browser's own: a conversation started on the desktop was on the phone's
 * strip and the phone opened main anyway, so "carry on from the phone" meant
 * finding the right tab by hand — and nothing said which one it was. This is
 * the one fact a device needs to open where the owner left off.
 *
 * `key` null is the main conversation, whose key each harness names for itself
 * (the gateway's hello, the transcript store's desktop key). `at` is the BOX's
 * clock, never a device's: two devices' clocks disagree, and this is only ever
 * compared with another `at` the box handed out.
 */
export interface ChatActiveRecord {
  key: string | null;
  at: number;
}

/** Everything the box keeps about the strip. */
export interface ChatTabInventory {
  tabs: ChatTabRecord[];
  closed: ClosedChatTab[];
  /** Absent until the owner has sent a turn from a build that records it. */
  active?: ChatActiveRecord;
  /**
   * The newest `at` ever handed out. Kept apart from `active` because closing
   * the recorded tab clears the record, and the next one must still come after
   * every `at` a device has already stored as seen — or, on a box whose clock
   * is behind, no device would follow it until the clock caught up.
   */
  activeAt?: number;
}

export const CHAT_TABS_ROUTE = "/setup-api/chat/tabs";

/** How long an auto-label may be before it is cut with an ellipsis. */
export const TAB_LABEL_MAX = 24;

/**
 * Bounds on what the box will keep. A strip past a few dozen conversations is
 * unusable long before it reaches the first; the second is what lets a close
 * made on one device win over a cached copy on another for a long while — each
 * entry is a key and a timestamp, so 500 of them are ~30 KB.
 */
export const MAX_TABS = 64;
export const MAX_CLOSED = 500;
/** A stored label: the auto-label is 25 characters, a translated placeholder a few more. */
const MAX_LABEL_CHARS = 80;

/**
 * The two key shapes a tab can have, and nothing else.
 *
 *   - OpenClaw: `agent:<agentId>:clawbox-<id>` — `newSessionKey` in
 *     openclaw-gateway-adapter.ts. Lowercase, because the gateway lowercases
 *     every key it files.
 *   - Hermes: `desktop-<id>` — the desktop transcript's key plus a suffix, a
 *     bare filename because the transcript store turns it into one.
 *
 * The inventory is narrower than "any session key" on purpose: it is what the
 * chat strip SHOWS, so a key the popup could never have minted — `agent:main:main`,
 * a Telegram or cron session, a coding run's — has no business in it, whoever
 * asked.
 *
 * The agent id takes OpenClaw's own bound (up to 64 of `[a-z0-9_-]`): the
 * adapter mints the tab under whatever agent the gateway names as the default,
 * and a narrower rule here would refuse every tab on a box whose agent has a
 * long name — the strip would silently go back to being one browser's. The
 * Hermes shape stays well inside the transcript key's 64-character filename
 * bound by construction.
 */
const OPENCLAW_TAB_KEY_RE = /^agent:[a-z0-9][a-z0-9_-]{0,63}:clawbox-[a-z0-9]{1,24}$/;
const HERMES_TAB_KEY_RE = /^desktop-[a-z0-9]{1,24}$/;

/** An owner's tab (the two shapes above): never one of another ClawBox user's. */
export function isOwnerChatTabKey(key: unknown): key is string {
  return typeof key === "string"
    && (OPENCLAW_TAB_KEY_RE.test(key) || HERMES_TAB_KEY_RE.test(key));
}

/**
 * Any tab the popup can mint: the owner's two shapes, or a ClawBox user's
 * (`clawbox-utab-…` / `desktop-utab-…`, src/lib/chat-scope.ts) — and the one
 * it cannot, a user's earlier main conversation, which the box lists for them
 * to read (TASK-4317). WHOSE it is is the route's question — each person's
 * inventory holds their own alone.
 */
export function isChatTabKey(key: unknown): key is string {
  return isOwnerChatTabKey(key) || isUserTabKey(key) || isEarlierUserMainKey(key);
}

/**
 * The chat a coding run or team was asked for from, as its record keeps it
 * (`originSessionKey`, TASK-3059): an owner's tab key, or this word for their
 * main conversation, whose key each harness names for itself. No tab key is
 * ever `main`. The chat's cards show only the work whose key is the chat's own.
 */
export const MAIN_CHAT_ORIGIN = "main";

/** A chat origin as a record may carry one: the main conversation or an owner's tab. */
export function isChatOriginKey(key: unknown): key is string {
  return key === MAIN_CHAT_ORIGIN || isOwnerChatTabKey(key);
}

/**
 * A record as anyone but the owner reads it from the runs and teams routes:
 * without the owner's chat it names (TASK-3060). Only the owner's own chat
 * filters on it; a ClawBox user's chat draws none of this work anyway.
 */
export function withoutChatOrigin<T extends object>(record: T): T {
  if (!Object.hasOwn(record, "originSessionKey")) return record;
  const copy = { ...record } as Record<string, unknown>;
  delete copy.originSessionKey;
  return copy as T;
}

/** The origin key of the chat showing `tabKey` (null: the main conversation). */
export function chatOriginKey(tabKey: string | null): string {
  return tabKey ?? MAIN_CHAT_ORIGIN;
}

/**
 * Characters a label may not carry: C0/C1 controls, DEL, the line and
 * paragraph separators, the bidi embeddings, overrides and isolates, and the
 * BOM. A label is shown in the strip on every device; none of these has a
 * reason to be in a tab name, and the bidi ones would let one name read as
 * another.
 */
const LABEL_STRIP_RE = /[\u0000-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069\ufeff]/g;

/** A label as the box stores it: stripped, one line, bounded. Empty means none. */
export function cleanTabLabel(value: unknown): string {
  if (typeof value !== "string") return "";
  const text = value.replace(LABEL_STRIP_RE, " ").replace(/\s+/g, " ").trim();
  return text.length > MAX_LABEL_CHARS ? text.slice(0, MAX_LABEL_CHARS).trimEnd() : text;
}

/**
 * The name a tab takes from the first thing the owner said in it, or null when
 * there is nothing to name it by. The attachment line the composer prefixes
 * (`📎 name`) is not what the owner said, so it is dropped first.
 *
 * Shared by the popup (a tab named live) and the store (a conversation found on
 * the box with no name recorded), so both spell it the same.
 */
export function tabLabelFromText(text: unknown): string | null {
  if (typeof text !== "string") return null;
  const clean = text.replace(/^📎 .*$/gm, "").replace(/\s+/g, " ").trim();
  if (!clean) return null;
  const label = clean.length > TAB_LABEL_MAX ? `${clean.slice(0, TAB_LABEL_MAX).trimEnd()}…` : clean;
  return cleanTabLabel(label) || null;
}

/**
 * One record out of an untrusted value — a request body, a JSON file, a
 * localStorage entry — or null. `now` bounds `createdAt`: a clock a day ahead
 * of the box's would sort a tab after every tab made after it.
 */
export function parseTabRecord(value: unknown, now = Date.now()): ChatTabRecord | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const row = value as Record<string, unknown>;
  if (!isChatTabKey(row.key)) return null;
  const label = cleanTabLabel(row.label);
  const createdAt = typeof row.createdAt === "number" && Number.isFinite(row.createdAt)
    && row.createdAt > 0 && row.createdAt <= now + 24 * 60 * 60 * 1000
    ? Math.floor(row.createdAt)
    : now;
  const seq = typeof row.seq === "number" && Number.isInteger(row.seq) && row.seq >= 2 && row.seq <= 10_000
    ? row.seq
    : undefined;
  // A tab with no name to show is a placeholder, whatever it claimed.
  const autoLabel = row.autoLabel === true || !label;
  // Rebuilt from the role id's alphabet, and the owner's alone: only the owner
  // may talk to an agent role, so a user's tab never carries one.
  const roleId = isOwnerChatTabKey(row.key) ? roleIdFromAgentId(row.agent) : null;
  return {
    key: row.key,
    label,
    createdAt,
    ...(autoLabel ? { autoLabel: true } : {}),
    ...(seq !== undefined ? { seq } : {}),
    ...(roleId ? { agent: roleAgentId(roleId) } : {}),
  };
}

/**
 * The agent role a tab talks to (`clawbox-role-<id>`), or null: the agent its
 * OpenClaw key names when that is a role's, else the Hermes tab's `agent`.
 */
export function tabRoleAgentId(tab: Pick<ChatTabRecord, "key" | "agent">): string | null {
  const parts = tab.key.split(":");
  const fromKey = parts[0] === "agent" ? roleIdFromAgentId(parts[1]) : null;
  if (fromKey) return roleAgentId(fromKey);
  const fromRecord = roleIdFromAgentId(tab.agent);
  return fromRecord ? roleAgentId(fromRecord) : null;
}

/** A list of records out of an untrusted value: the valid ones, first of each key. */
export function parseTabList(value: unknown, now = Date.now()): ChatTabRecord[] {
  if (!Array.isArray(value)) return [];
  const out: ChatTabRecord[] = [];
  const seen = new Set<string>();
  for (const entry of value) {
    const record = parseTabRecord(entry, now);
    if (!record || seen.has(record.key)) continue;
    seen.add(record.key);
    out.push(record);
  }
  return out;
}

/**
 * An active record out of an untrusted value — the file, a route's answer — or
 * null. Main (null) or a tab-shaped key, and a real time.
 */
export function parseActiveRecord(value: unknown): ChatActiveRecord | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const { key, at } = value as Record<string, unknown>;
  if (key !== null && !isChatTabKey(key)) return null;
  if (typeof at !== "number" || !Number.isFinite(at) || at <= 0) return null;
  return { key, at: Math.floor(at) };
}

/**
 * The activity a device reports, out of a request body: `{ key }`, main as
 * null. `undefined` when there is none; `false` when it is not that shape.
 */
export function parseActivity(value: unknown): { key: string | null } | undefined | false {
  if (value === undefined) return undefined;
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const { key } = value as Record<string, unknown>;
  if (key === null || isChatTabKey(key)) return { key };
  return false;
}

/** The inventory out of an untrusted value (the file on disk). Never throws. */
export function parseTabInventory(value: unknown, now = Date.now()): ChatTabInventory {
  if (!value || typeof value !== "object" || Array.isArray(value)) return { tabs: [], closed: [] };
  const row = value as Record<string, unknown>;
  const closed: ClosedChatTab[] = [];
  const seenClosed = new Set<string>();
  if (Array.isArray(row.closed)) {
    for (const entry of row.closed) {
      if (!entry || typeof entry !== "object") continue;
      const { key, at } = entry as Record<string, unknown>;
      if (!isChatTabKey(key) || seenClosed.has(key)) continue;
      seenClosed.add(key);
      closed.push({ key, at: typeof at === "number" && Number.isFinite(at) ? at : 0 });
    }
  }
  // A key both open and closed is closed: the close is the later fact.
  const tabs = parseTabList(row.tabs, now).filter((tab) => !seenClosed.has(tab.key));
  // And a record naming a conversation the strip no longer has names nothing.
  const active = parseActiveRecord(row.active);
  const activeHolds = active !== null && (active.key === null || tabs.some((tab) => tab.key === active.key));
  const storedAt = typeof row.activeAt === "number" && Number.isFinite(row.activeAt) && row.activeAt > 0 ? Math.floor(row.activeAt) : 0;
  const activeAt = Math.max(storedAt, active?.at ?? 0);
  return {
    tabs: sortTabs(tabs),
    closed,
    ...(activeHolds ? { active } : {}),
    ...(activeAt > 0 ? { activeAt } : {}),
  };
}

/** The strip's order: oldest first, which is the order the + appended them in. */
export function sortTabs(tabs: ChatTabRecord[]): ChatTabRecord[] {
  return [...tabs].sort((a, b) => a.createdAt - b.createdAt || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
}

/** The N the next placeholder takes: one past every N in use (main is 1). */
export function nextTabSeq(tabs: readonly Pick<ChatTabRecord, "seq">[]): number {
  return tabs.reduce((max, tab) => Math.max(max, tab.seq ?? 1), 1) + 1;
}

export interface TabInventoryChange {
  /** Tabs a device holds. Added when new, and a placeholder name is replaced by a real one. */
  upsert?: readonly ChatTabRecord[];
  /** Keys a device closed. */
  close?: readonly string[];
  /** The owner just sent a turn in this conversation (null: the main one). */
  activity?: { key: string | null };
}

/**
 * Apply one device's change to the inventory. Pure: returns the next
 * inventory and whether anything moved (so the store can skip the write).
 *
 * The rules are the whole cross-device contract:
 *   - a closed key stays closed: an upsert of it is ignored, which is what
 *     stops a stale cache from bringing a closed conversation back;
 *   - a key already listed keeps its place and its date; only a placeholder
 *     name may change, and only to a real one (no rename UI exists, so the
 *     first name any device gives a tab is its name everywhere); likewise a
 *     tab with no `agent` takes the first one a device names, and keeps it;
 *   - a new placeholder whose N another tab already holds takes the next free
 *     N, so two devices that each opened "Chat 2" offline end with a "Chat 2"
 *     and a "Chat 3", not two of one;
 *   - past MAX_TABS nothing new is added; past MAX_CLOSED the oldest closes
 *     are forgotten;
 *   - an activity names the conversation the owner is in now, stamped with
 *     the box's clock and never earlier than any record before it (a box
 *     that boots before its clock is set must not send the record back in
 *     time). It is applied after the upserts, so a tab opened and spoken in
 *     within one request is listed by the time it is named; a key the strip
 *     does not hold — closed, or past MAX_TABS — is not recorded. Closing the
 *     recorded conversation clears the record: nothing is left to carry on.
 */
export function mergeTabInventory(
  inventory: ChatTabInventory,
  change: TabInventoryChange,
  now = Date.now(),
): { inventory: ChatTabInventory; changed: boolean } {
  let changed = false;
  const closedAt = new Map(inventory.closed.map((entry) => [entry.key, entry.at] as const));
  let tabs = inventory.tabs.map((tab) => ({ ...tab }));

  for (const key of change.close ?? []) {
    if (!isChatTabKey(key)) continue;
    if (!closedAt.has(key)) {
      closedAt.set(key, now);
      changed = true;
    }
    const before = tabs.length;
    tabs = tabs.filter((tab) => tab.key !== key);
    if (tabs.length !== before) changed = true;
  }

  for (const raw of change.upsert ?? []) {
    const incoming = parseTabRecord(raw, now);
    if (!incoming || closedAt.has(incoming.key)) continue;
    const existing = tabs.find((tab) => tab.key === incoming.key);
    if (existing) {
      if (existing.autoLabel && !incoming.autoLabel && incoming.label) {
        existing.label = incoming.label;
        delete existing.autoLabel;
        changed = true;
      }
      // A role tab adopted from its transcript before the device that opened
      // it synced has no agent yet: the first one named is its agent, as the
      // first real name is its name. Never changed once set.
      if (!existing.agent && incoming.agent) {
        existing.agent = incoming.agent;
        changed = true;
      }
      continue;
    }
    if (tabs.length >= MAX_TABS) continue;
    const taken = new Set(tabs.map((tab) => tab.seq).filter((seq): seq is number => seq !== undefined));
    const record: ChatTabRecord = { ...incoming };
    if (record.autoLabel && (record.seq === undefined || taken.has(record.seq))) {
      record.seq = nextTabSeq(tabs);
    }
    tabs.push(record);
    changed = true;
  }

  let active = inventory.active;
  // The floor every new record clears, whether or not a record still stands.
  const floorAt = Math.max(inventory.activeAt ?? 0, inventory.active?.at ?? 0);
  if (active && active.key !== null && !tabs.some((tab) => tab.key === active?.key)) {
    active = undefined;
    changed = true;
  }
  const activity = change.activity;
  if (activity && (activity.key === null || (isChatTabKey(activity.key) && tabs.some((tab) => tab.key === activity.key)))) {
    active = { key: activity.key, at: Math.max(Math.floor(now), floorAt + 1) };
    changed = true;
  }

  let closed = [...closedAt].map(([key, at]) => ({ key, at }));
  if (closed.length > MAX_CLOSED) {
    closed = closed.sort((a, b) => b.at - a.at).slice(0, MAX_CLOSED);
    changed = true;
  }
  const activeAt = Math.max(floorAt, active?.at ?? 0);
  return {
    inventory: { tabs: sortTabs(tabs), closed, ...(active ? { active } : {}), ...(activeAt > 0 ? { activeAt } : {}) },
    changed,
  };
}

/**
 * Which conversation a device should move to, and what it has now seen of the
 * box's record — the whole "open where the owner left off" decision, pure.
 *
 * A device follows the record only when the record is NEWER than everything
 * this browser has already accounted for (`seenAt`): its own turns, the record
 * it last followed, and any record that was current when the owner picked a
 * tab here by hand. That is what keeps the two devices from fighting — a
 * desktop the owner is using is never moved by its own last turn, and a tab
 * chosen on purpose is not undone by an older turn — while a turn sent on the
 * OTHER device since is exactly a newer record.
 *
 * A record this device cannot open (a key its transport does not own: a dual
 * box that switched harness; a tab it does not list) is counted as seen and
 * not followed, so it is not asked again. Returns `follow: null` when there is
 * nothing to do; `seenAt` is what the caller stores either way.
 */
export function conversationToFollow(input: {
  record: ChatActiveRecord | null;
  seenAt: number;
  /** The session key on screen now. */
  current: string;
  /** The main conversation's session key on this device. */
  main: string;
  /** Whether this device can open `key` — listed here or on the box, and minted by its transport. */
  canOpen: (key: string) => boolean;
}): { follow: string | null; seenAt: number } {
  const { record, seenAt } = input;
  if (!record || record.at <= seenAt || !input.main) return { follow: null, seenAt };
  const target = record.key ?? input.main;
  if (record.key !== null && !input.canOpen(record.key)) return { follow: null, seenAt: record.at };
  if (target === input.current) return { follow: null, seenAt: record.at };
  return { follow: target, seenAt: record.at };
}
