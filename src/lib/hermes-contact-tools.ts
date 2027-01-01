/**
 * Which contacts in the chat apps may have the assistant use commands and files,
 * on Hermes (TASK-4226, docs/agents/contacts.md).
 *
 * Hermes has no tool setting per sender and no record of its owner, so ClawBox
 * keeps both in data/hermes-contacts.json and the clawbox_staff_guard plugin
 * enforces them (scripts/hermes-plugins/clawbox_staff_guard/contact_tools.py).
 * The plugin reads the file at every call; while it is not there, everybody who
 * writes from a chat app is held.
 *
 * SERVER ONLY.
 */

import { createHash } from "crypto";
import { promises as fs } from "fs";
import path, { untraced } from "@/lib/runtime-path";
import type { ContactTools } from "@/lib/contact-tools-policy";
import { restartHermesGatewayIfRunning } from "@/lib/clawbox-mcp-registration";
import { DATA_DIR } from "@/lib/config-store";
import { DISCORD_ENV_ALLOWED_USERS, parseDiscordAllowedUsers } from "@/lib/hermes-discord";
import { hermesHome, readHermesEnv } from "@/lib/hermes-env";
import { readHermesPairingApprovals } from "@/lib/hermes-telegram";
import { pairedIdentityAllowlistEntries, parseAllowedUsers, readPairedWhatsappIdentity, WHATSAPP_ENV_ALLOWED_USERS } from "@/lib/hermes-whatsapp";
import { createSerialLock } from "@/lib/serial-lock";

const CHANNELS = ["telegram", "discord", "whatsapp"] as const;
/** The installed files whose change a running messaging gateway has not loaded. */
const GUARD_FILES = [
  "clawbox_staff_guard/__init__.py",
  "clawbox_staff_guard/staff_guard.py",
  "clawbox_staff_guard/contact_tools.py",
  "clawbox_staff_guard/contact-tools.json",
  "clawbox_email_directives/__init__.py",
];
const GUARD_RETRY_MS = 30 * 60_000;

interface Person {
  channel: string;
  id: string;
}

interface ContactRecord {
  /** Set once and then kept, so that taking the owner's approval back makes nobody else the owner. */
  owner?: Person;
  allowed: Person[];
  /** The {@link GUARD_FILES} the messaging gateway was last restarted for. */
  guard?: string;
}

const recordFile = () => path.join(DATA_DIR, "hermes-contacts.json");
const withRecord = createSerialLock();
let guardRetryAt = 0;

const isPerson = (value: unknown): value is Person =>
  typeof value === "object" && value !== null
  && typeof (value as Person).channel === "string" && typeof (value as Person).id === "string" && (value as Person).id !== "";

const same = (a: Person, b: Person) => a.channel === b.channel && a.id === b.id;

/** The plugin's `_whatsapp_id`: a number, or a LID, without "+", device or domain. */
const contactId = (channel: string, id: string) =>
  channel === "whatsapp" ? id.trim().replace("+", "").split(":")[0].split("@")[0] : id.trim();

/** A file that is not there, or is damaged, names nobody. One that cannot be READ throws, so nothing is written over it. */
async function readRecord(): Promise<ContactRecord> {
  let text: string;
  try {
    text = await fs.readFile(recordFile(), "utf-8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === "ENOENT") return { allowed: [] };
    throw err;
  }
  try {
    const { owner, allowed, guard } = JSON.parse(text) as Record<string, unknown>;
    return {
      ...(isPerson(owner) ? { owner } : {}),
      allowed: Array.isArray(allowed) ? allowed.filter(isPerson) : [],
      ...(typeof guard === "string" ? { guard } : {}),
    };
  } catch {
    console.warn("[hermes-contacts] data/hermes-contacts.json is damaged; every contact is without commands and files until it is written again");
    return { allowed: [] };
  }
}

async function writeRecord(record: ContactRecord): Promise<void> {
  const tmp = untraced(`${recordFile()}.${process.pid}.tmp`);
  await fs.mkdir(DATA_DIR, { recursive: true });
  await fs.writeFile(tmp, `${JSON.stringify(record, null, 2)}\n`, { mode: 0o600, flush: true });
  await fs.rename(tmp, recordFile());
}

interface Contact extends Person {
  name?: string;
  approvedAt?: number;
}

/** Everybody Hermes lets write to the assistant: approved by pairing, or on an app's own list. */
async function readContacts(): Promise<Contact[]> {
  const contacts = new Map<string, Contact>();
  const add = (channel: string, rawId: string, more: Omit<Contact, keyof Person> = {}) => {
    const id = contactId(channel, rawId);
    if (id && !contacts.has(`${channel}:${id}`)) contacts.set(`${channel}:${id}`, { channel, id, ...more });
  };
  for (const channel of CHANNELS) {
    for (const { id, name, approvedAt } of await readHermesPairingApprovals(channel)) add(channel, id, { name, approvedAt });
  }
  const env = await readHermesEnv();
  (env.TELEGRAM_ALLOWED_USERS ?? "").split(",").filter((id) => /^\s*\d+\s*$/.test(id)).forEach((id) => add("telegram", id));
  parseDiscordAllowedUsers(env[DISCORD_ENV_ALLOWED_USERS]).forEach((id) => add("discord", id));
  parseAllowedUsers(env[WHATSAPP_ENV_ALLOWED_USERS]).forEach((id) => add("whatsapp", id));
  return [...contacts.values()];
}

/**
 * The one approved first: the rule OpenClaw has for its owner. Two at the same
 * moment say nothing, nor does anybody let in with no time on record (an app's
 * own list): they may be the owner, and the first approved somebody else.
 */
function firstApproved(contacts: Contact[]): Person | undefined {
  const [first, second] = [...contacts].sort((a, b) => (a.approvedAt ?? 0) - (b.approvedAt ?? 0));
  if (!first?.approvedAt || first.approvedAt === second?.approvedAt) return undefined;
  return { channel: first.channel, id: first.id };
}

/** Records who the owner is when the box has somebody approved and nobody on record yet. */
export async function recordHermesOwner(): Promise<void> {
  await withRecord(async () => {
    const record = await readRecord();
    // A linked WhatsApp is the owner's already; whether the first approved is that person too, nobody can say.
    if (record.owner || await readPairedWhatsappIdentity()) return;
    const owner = firstApproved(await readContacts());
    if (owner) await writeRecord({ ...record, owner });
  });
}

/** Every contact and what they may use (Settings, and the notice after an update). */
export async function readHermesContactTools(): Promise<Array<Person & { name?: string; tools: ContactTools }>> {
  await recordHermesOwner();
  const [record, contacts, linked] = await Promise.all([readRecord(), readContacts(), readPairedWhatsappIdentity()]);
  // Only the linked phone itself writes as its own number: that is the owner.
  const owners = linked ? pairedIdentityAllowlistEntries(linked).map((id) => contactId("whatsapp", id)) : [];
  return contacts.map(({ channel, id, name }) => {
    const owner = (record.owner && same(record.owner, { channel, id })) || (channel === "whatsapp" && owners.includes(id));
    return { channel, id, ...(name ? { name } : {}), tools: owner ? "owner" : record.allowed.some((one) => same(one, { channel, id })) ? "on" : "off" };
  });
}

/** The owner allows one contact commands and files, or takes that back. False when there is no such contact. */
export async function setHermesContactTools(channel: string, rawId: string, allowed: boolean): Promise<boolean> {
  const person = { channel, id: contactId(channel, rawId) };
  const contact = (await readHermesContactTools()).find((c) => same(c, person));
  if (!contact || contact.tools === "owner") return false;
  await withRecord(async () => {
    const record = await readRecord();
    const others = record.allowed.filter((one) => !same(one, person));
    await writeRecord({ ...record, allowed: allowed ? [...others, person] : others });
  });
  return true;
}

/**
 * Restarts the messaging gateway once when the guard it runs is not the one
 * installed: an update that leaves the Hermes version alone restarts only the
 * web server, and Hermes loads a plugin when it starts.
 */
export async function reloadHermesContactGuard(now = Date.now()): Promise<void> {
  const hash = createHash("sha256");
  try {
    for (const file of GUARD_FILES) hash.update(await fs.readFile(path.join(hermesHome(), "plugins", file)));
  } catch {
    return; // Not installed (yet): scripts/register-mcp.sh says so in the log.
  }
  const guard = hash.digest("hex");
  if ((await readRecord()).guard === guard || now < guardRetryAt) return;
  // null: no gateway is running, and the next one loads what is installed.
  if (await restartHermesGatewayIfRunning() === false) {
    guardRetryAt = now + GUARD_RETRY_MS;
    console.error("[hermes-contacts] the messaging gateway could not be restarted: until it is, contacts keep commands and files");
    return;
  }
  await withRecord(async () => writeRecord({ ...await readRecord(), guard }));
}
