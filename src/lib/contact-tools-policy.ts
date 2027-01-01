// What the assistant may do for a contact in a chat app who is not the owner, as
// an OpenClaw setting (TASK-4226, docs/agents/contacts.md). The table is
// config/contact-tools.json, which names its other two readers. Pure: no `fs`.

import { isDeepStrictEqual } from "node:util";
import table from "../../config/contact-tools.json";

/** What one contact may use: nothing of the box, everything, a setting made by hand, or they are the owner. */
export type ContactTools = "off" | "on" | "custom" | "owner";

/** A contact's `tools.toolsBySender` entry when commands and files are off for them. */
export const CONTACT_TOOLS_OFF = Object.freeze({ allow: Object.freeze([...table.openclaw.allow]) });
/** And when the owner has allowed them: an entry, so that a later start does not take it back. */
export const CONTACT_TOOLS_ON = Object.freeze({});

/**
 * One person's id, however it is written: `telegram:123`, `discord:user:123` and
 * `123` are one, as are `+359…`, `359…` and `359…@s.whatsapp.net`.
 */
export function bareContactId(entry: unknown): string {
  return String(entry ?? "").trim().toLowerCase().replace(/^(?:[a-z]+:)+/, "").replace(/^[+@]/, "").replace(/(?::\d+)?@s\.whatsapp\.net$/, "");
}

/** The key ClawBox writes for a contact. WhatsApp names a sender by an id of its own as well as by number, so the number is the key there. */
export function contactToolsKey(channel: string, entry: unknown): string {
  const id = bareContactId(entry);
  return channel === "whatsapp" ? `e164:+${id}` : `channel:${channel}:${id}`;
}

/**
 * The entry OpenClaw uses for this contact, in its own order: channel and id, id,
 * phone number, `"*"`. Undefined when there is none. Telegram and Discord number
 * their people themselves: the same digits in a phone number are somebody else.
 */
export function contactToolsEntry(entries: unknown, channel: string, contact: unknown): unknown {
  if (!entries || typeof entries !== "object" || Array.isArray(entries)) return undefined;
  const id = bareContactId(contact);
  const byKey = Object.entries(entries as Record<string, unknown>);
  for (const kind of [`channel:${channel}:`, "id:", ...(channel === "telegram" || channel === "discord" ? [] : ["e164:"])]) {
    const found = byKey.find(([key]) => {
      const name = key.trim().toLowerCase();
      return name.startsWith(kind) && bareContactId(name.slice(kind.length)) === id;
    });
    if (found) return found[1];
  }
  return (entries as Record<string, unknown>)["*"];
}

/** What an entry of {@link contactToolsEntry} means for the contact. None at all is off: the guard plugin holds them to the same table. */
export function contactToolsOf(entry: unknown): Exclude<ContactTools, "owner"> {
  if (entry === undefined || isDeepStrictEqual(entry, { allow: [...CONTACT_TOOLS_OFF.allow] })) return "off";
  return isDeepStrictEqual(entry, {}) ? "on" : "custom";
}

/** Does `commands.ownerAllowFrom`, OpenClaw's own record of the owner, name this contact? */
export function isCommandOwner(ownerAllowFrom: unknown, channel: string, contact: unknown): boolean {
  if (!Array.isArray(ownerAllowFrom)) return false;
  const id = bareContactId(contact);
  return ownerAllowFrom.some((one) => {
    const value = String(one ?? "").trim().toLowerCase();
    if (value === "*") return true;
    const parts = value.split(":");
    // `account:<channel>:<account>:<id>`, `<channel>:<id>`, or the id alone.
    const account = parts[0] === "account";
    const named = account ? parts[1] : parts.length > 1 ? parts[0] : "";
    return id !== "" && (!named || named === channel) && bareContactId(account ? parts.slice(3).join(":") : value) === id;
  });
}
