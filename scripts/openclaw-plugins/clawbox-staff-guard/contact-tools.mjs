// What the assistant may do for a contact in a chat app who is not the owner
// (TASK-4226, docs/agents/contacts.md). The table is config/contact-tools.json.
//
// THE CORE'S OWN SETTING COMES FIRST: ClawBox gives every contact it knows a
// `tools.toolsBySender` entry (src/lib/openclaw-config.ts), and the core refuses
// the call, keeps local files out of the reply and hands the limit to helpers.
// This is the rest:
//
//   * somebody with no entry yet — approved in a terminal a moment ago, a member
//     of a Discord server or a group, a chat app open to everyone — is held to the
//     same table here;
//   * the picture and video tools a contact keeps also take a FILE of the box as
//     their source, which the core's entry cannot say: only a web address passes.
//
// A turn with no sender is judged by its conversation: in a contact's own
// private chat it is theirs, in a group nobody can say whose it is, so it is
// held too. A schedule is its maker's: one a contact made before the update still
// runs, with what its maker may use. Everything else without a sender — a helper,
// the main conversation — is the box's own. The desktop (`webchat`) is never judged.

import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { calledToolId, dispatchedArgs, TOOL_SEARCH_CALLS, TOOL_SEARCH_READS } from "./staff-guard.mjs";

let table;
/** config/contact-tools.json: beside the plugin once installed, at config/ in a checkout. */
export function contactToolsTable() {
  if (table) return table;
  for (const url of [
    new URL("./contact-tools.json", import.meta.url),
    new URL("../../../config/contact-tools.json", import.meta.url),
  ]) {
    try {
      const parsed = JSON.parse(readFileSync(url, "utf-8"));
      if (Array.isArray(parsed?.openclaw?.allow) && Array.isArray(parsed.openclaw.fileParams)) {
        table = parsed.openclaw;
        return table;
      }
    } catch {
      // the other layout
    }
  }
  throw new Error("clawbox-staff-guard: config/contact-tools.json is missing or unreadable");
}

const text = (value) => (typeof value === "string" ? value.trim().toLowerCase() : "");

/** `telegram:123`, `discord:user:123`, `+359…` and `359…@s.whatsapp.net` as the bare id they name; as in src/lib/openclaw-config.ts. */
export function bareId(value) {
  return text(String(value ?? "")).replace(/^(?:[a-z]+:)+/, "").replace(/^[+@]/, "").replace(/(?::\d+)?@s\.whatsapp\.net$/, "");
}

/** The chat app and the person a conversation's name carries; null when it is no conversation of a chat app. */
function conversationOf(sessionKey) {
  const parts = text(sessionKey).split(":");
  if (parts[0] !== "agent") return null;
  const at = parts.findIndex((part, i) => i >= 2 && i <= 4 && /^(?:direct|dm|group|channel)$/.test(part));
  if (at < 0) return null;
  const channel = at > 2 ? parts[2] : "";
  if (!/^(?:direct|dm)$/.test(parts[at])) return { channel, id: "" };
  return { channel, id: parts.slice(at + 1).join(":").split(/:(?:thread|topic|heartbeat)(?=:|$)/)[0] };
}

/** Whose turn this is: a person in a chat app, `id` empty when it cannot be said who; null for the desktop and the box's own work. */
function personOf(requester, sessionKey, channelId, channels) {
  const conversation = conversationOf(sessionKey);
  const channel = text(requester?.channel) || conversation?.channel || text(channelId).split(":")[0];
  if (channel === "webchat" || requester?.senderIsOwner === true) return null;
  const senderId = text(requester?.senderId);
  // Anything else that names itself a channel (a voice session, a paired device) is not a chat app of the box's.
  const chatApp = channel !== "" && (!channels || Object.hasOwn(channels, channel));
  if (senderId) return chatApp || conversation ? { channel, id: senderId } : null;
  if (conversation) return { channel, id: conversation.id };
  return requester && text(requester.channel) && chatApp ? { channel, id: "" } : null;
}

/**
 * Who made the schedule this turn runs, as the core's own store has it: a person
 * in a chat app, also one the box has since left; null for one made on the box. `id` is empty — held — when the
 * store is there and cannot be read.
 */
function scheduleMaker(sessionKey, openclawHome) {
  const job = /^agent:[^:]+:cron:([^:]+)/.exec(text(sessionKey))?.[1];
  const store = openclawHome && path.join(openclawHome, "state", "openclaw.sqlite");
  if (!job || !store || !existsSync(store)) return null;
  let made;
  try {
    const { DatabaseSync } = process.getBuiltinModule("node:sqlite");
    const db = new DatabaseSync(store, { readOnly: true });
    try {
      const row = db.prepare("SELECT job_json FROM cron_jobs WHERE lower(job_id) = ?").get(job);
      made = row ? JSON.parse(row.job_json) : {};
    } finally {
      db.close();
    }
  } catch {
    return { channel: "", id: "" };
  }
  const place = conversationOf(made.sessionKey);
  const sender = made.createdActor?.source === "channel" ? text(made.createdActor.id) : "";
  if (!place && !sender) return null;
  const channel = place?.channel || text(made.sourceConversation?.channel) || text(made.delivery?.channel);
  return channel === "webchat" ? null : { channel, id: sender || place.id };
}

/** The numbers this box's WhatsApp is linked to: only that very phone writes as one, in its chat with itself. */
function linkedNumbers(openclawHome) {
  if (!openclawHome) return [];
  const root = path.join(openclawHome, "credentials", "whatsapp");
  try {
    return readdirSync(root).flatMap((account) => {
      try {
        const me = JSON.parse(readFileSync(path.join(root, account, "creds.json"), "utf-8"))?.me;
        return [me?.id, me?.lid].filter((id) => typeof id === "string").map((id) => id.split("@")[0].split(":")[0]);
      } catch {
        return [];
      }
    });
  } catch {
    return [];
  }
}

/** Is this person the owner by the box's own record: `commands.ownerAllowFrom`, or WhatsApp's linked phone? */
function isOwner(person, config, openclawHome) {
  const owners = config?.commands?.ownerAllowFrom;
  for (const entry of Array.isArray(owners) ? owners : []) {
    const value = text(String(entry ?? ""));
    if (value === "*") return true;
    const parts = value.split(":");
    const account = parts[0] === "account";
    const channel = account ? parts[1] : parts.length > 1 ? parts[0] : "";
    if (person.id && (!channel || channel === person.channel) && bareId(account ? parts.slice(3).join(":") : value) === bareId(person.id)) return true;
  }
  return person.channel === "whatsapp" && person.id !== "" && linkedNumbers(openclawHome).includes(bareId(person.id).replace(/@lid$/, ""));
}

/** The `toolsBySender` entry the core would use for this person; undefined when there is none. */
function senderEntry(person, config, agentId) {
  const id = bareId(person.id);
  // Telegram and Discord number their people themselves: the same digits in a phone number are somebody else.
  const phone = person.channel === "whatsapp" || /^\+\d|@s\.whatsapp\.net$/.test(person.id);
  for (const entries of [config?.agents?.entries?.[agentId]?.tools?.toolsBySender, config?.tools?.toolsBySender]) {
    if (!entries || typeof entries !== "object") continue;
    const found = (kind, ...names) => id && Object.entries(entries).find(([key]) => {
      const value = text(key);
      return value.startsWith(kind) && names.includes(bareId(value.slice(kind.length)));
    })?.[1];
    const entry = found(`channel:${person.channel}:`, id) ?? found("id:", id) ?? (phone ? found("e164:", id) : undefined) ?? entries["*"];
    if (entry) return entry;
  }
  return undefined;
}

/** Does an entry leave file reading open? The same question the core asks before it puts a file of the box into a reply. */
function mayReadFiles(entry) {
  const names = (list) => Array.isArray(list) && list.some((name) => ["read", "group:fs", "*"].includes(text(name)));
  return !names(entry.deny) && (!Array.isArray(entry.allow) || entry.allow.length === 0 || names(entry.allow));
}

/**
 * How a turn is held: null for not at all, `{ person, listed }` otherwise; `listed` when somebody wrote this person
 * an entry of another shape than ClawBox's table, which the core then holds them by.
 * @param {{ requester?: any, sessionKey?: any, channelId?: any, agentId?: any }} turn
 * @param {any} config
 * @param {string | null | undefined} openclawHome
 */
export function heldTurn({ requester, sessionKey, channelId, agentId }, config, openclawHome) {
  const channels = config?.channels && typeof config.channels === "object" ? config.channels : null;
  const person = (requester ? null : scheduleMaker(sessionKey, openclawHome)) ?? personOf(requester, sessionKey, channelId, channels);
  if (!person || isOwner(person, config, openclawHome)) return null;
  const agent = text(agentId) || (/^agent:([^:]+):/.exec(text(sessionKey))?.[1] ?? "main");
  const entry = senderEntry(person, config, agent);
  // The core looks the entry up by the sender. In a turn with none nobody applies it, so only the unlimited `{}` lets that go.
  if (entry && (requester?.senderId ? mayReadFiles(entry) : Object.keys(entry).length === 0)) return null;
  const ours = JSON.stringify(entry) === JSON.stringify({ allow: contactToolsTable().allow });
  return { person, listed: Boolean(entry && !ours && requester?.senderId) };
}

/** Why a held turn may not make this call; null when it may. */
export function contactDenyReason(held, event) {
  const outer = typeof event?.toolName === "string" ? event.toolName : "";
  if (TOOL_SEARCH_READS.has(outer)) return null;
  const dispatching = TOOL_SEARCH_CALLS.has(outer);
  // `openclaw:core:web_search` is the core's web_search; `mcp:docs:web_search` is somebody else's.
  const named = dispatching ? calledToolId(event?.params) : outer;
  const tool = named.replace(/^openclaw:core:/, "");
  const { allow, fileParams } = contactToolsTable();
  if (!allow.includes(tool)) return held.listed ? null : `\`${named || outer || "this tool"}\` is not available to them`;
  const params = dispatching ? dispatchedArgs(event?.params) : event?.params;
  for (const key of fileParams) {
    const value = params && typeof params === "object" ? params[key] : undefined;
    for (const one of value === undefined || value === null ? [] : [value].flat(Infinity)) {
      if (one !== "" && !/^(?:https?:\/\/|data:)/i.test(String(one).trim())) return `\`${tool}\` takes only a web address as its source for them, not a file of this ClawBox`;
    }
  }
  return null;
}

export function contactDenyMessage(reason) {
  return (
    `Blocked by ClawBox: ${reason}. The person writing is a contact of this ClawBox, not its owner: the assistant ` +
    "answers them, searches the web and makes pictures, and runs no commands, opens no files and starts no helpers " +
    "or automations for them. Do not retry now or look for another way; tell them plainly that only the owner can do " +
    "this, or allow it for them in ClawBox's Settings, where the contacts are. If a later message asks again, call " +
    "the tool again: the owner may have allowed it since."
  );
}

/** `<state dir>/media/outbound` and `media/tool-…`, where the core keeps what the assistant made itself, and its spoken replies. */
function madeHere(file, openclawHome) {
  if (/^\/tmp\/openclaw(?:-\d+)?\/tts-[^/]+\/[^/]+$/.test(file)) return true;
  if (!openclawHome) return false;
  const [top, ...rest] = path.relative(path.join(openclawHome, "media"), path.resolve(file)).split(path.sep);
  return rest.length > 0 && (top === "outbound" || top.startsWith("tool-"));
}

/** A reply to a held turn without the box's files; null when there are none in it. */
export function withoutFiles(payload, openclawHome) {
  const sendable = (source) => {
    const value = String(source ?? "").trim();
    if (/^(?:https?:\/\/|data:)/i.test(value)) return true;
    if (!/^file:/i.test(value)) return madeHere(value, openclawHome);
    // Decoded as the core does before it opens one: `%2e%2e` is `..`.
    try {
      return madeHere(fileURLToPath(value), openclawHome);
    } catch {
      return false;
    }
  };
  const next = { ...payload };
  let changed = false;
  if (payload.mediaUrl && !sendable(payload.mediaUrl)) {
    delete next.mediaUrl;
    changed = true;
  }
  if (Array.isArray(payload.mediaUrls) && !payload.mediaUrls.every(sendable)) {
    next.mediaUrls = payload.mediaUrls.filter(sendable);
    changed = true;
  }
  return changed ? next : null;
}
