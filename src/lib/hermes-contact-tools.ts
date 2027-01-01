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
import yaml from "js-yaml";
import path, { untraced } from "@/lib/runtime-path";
import type { ContactTools } from "@/lib/contact-tools-policy";
import { restartHermesGatewayIfRunning } from "@/lib/clawbox-mcp-registration";
import { DATA_DIR, get as configGet, set as configSet } from "@/lib/config-store";
import { DISCORD_ENV_ALLOWED_USERS, parseDiscordAllowedUsers } from "@/lib/hermes-discord";
import { hermesHome, parseHermesEnv, readHermesEnv } from "@/lib/hermes-env";
import { readHermesGatewayStatus, readHermesPairingApprovals } from "@/lib/hermes-telegram";
import { pairedIdentityAllowlistEntries, parseAllowedUsers, readPairedWhatsappIdentity, WHATSAPP_ENV_ALLOWED_USERS } from "@/lib/hermes-whatsapp";
import { processStore } from "@/lib/process-store";
import { createSerialLock } from "@/lib/serial-lock";

const CHANNELS = ["telegram", "discord", "whatsapp"] as const;
const GUARD = "clawbox_staff_guard";
/** The installed files whose change a running messaging gateway has not loaded. */
const GUARD_FILES = [
  "clawbox_staff_guard/__init__.py",
  "clawbox_staff_guard/staff_guard.py",
  "clawbox_staff_guard/contact_tools.py",
  "clawbox_staff_guard/contact-tools.json",
  "clawbox_email_directives/__init__.py",
];
const GUARD_RETRY_MS = 30 * 60_000;
/** The {@link GUARD_FILES} the messaging gateway was last restarted for. */
const GUARD_KEY = "hermes_contact_guard";
/** `{ guard, pids }`: the gateway started by hand that was running when this guard came, and so has an older one. */
const BY_HAND_KEY = "hermes_contact_guard_by_hand";
/** The settings that let people in, as scripts/hermes-plugins/clawbox_staff_guard/staff_guard.py knows them. */
const LISTS_PEOPLE = /^([A-Z0-9_]+?)_(?:GROUP_)?ALLOWED_USERS$/;
const LETS_A_CROWD_IN = /^(?:[A-Z0-9_]+_ALLOW_ALL_USERS|DISCORD_ALLOWED_(?:ROLES|CHANNELS)|[A-Z0-9_]+_GROUP_ALLOWED_CHATS)$/;
const CONFIG_LETS_IN = /^[^#\n]*?\b(?:(?:\w+_)?(?:allow_?from|allowed_(?:users|roles|channels|chats)|allow_all_users)["']?[ \t]*:(?![ \t]*(?:\[[ \t]*\]|""|''|null|~|false)[ \t]*(?:#.*)?$)|(?:dm|group)_policy["']?[ \t]*:[ \t]*["']?open\b)/im;

interface Person {
  channel: string;
  id: string;
}

interface ContactRecord {
  /** Set once and then kept, so that taking the owner's approval back makes nobody else the owner. */
  owner?: unknown;
  /** People, and what somebody else may have written by hand: it stays as it is. */
  allowed: unknown[];
  /** The file says something that cannot be read as the above: only the owner's own yes or no writes over it. */
  damaged?: boolean;
}

const recordFile = () => path.join(DATA_DIR, "hermes-contacts.json");
/** Of the process: the sweep and Settings each load a copy of this module. */
const withRecord = processStore("hermes-contacts.lock", createSerialLock);
let guardRetryAt = 0;
let ownerError = "";
let saidNotEnabled = false;

const isPerson = (value: unknown): value is Person =>
  typeof value === "object" && value !== null
  && typeof (value as Person).channel === "string" && typeof (value as Person).id === "string" && (value as Person).id !== "";

/** The plugin's `_whatsapp_id`: a number, or a LID, without "+", device or domain. */
const contactId = (channel: string, id: string) =>
  channel === "whatsapp" ? id.trim().replace("+", "").split(":")[0].split("@")[0] : id.trim();

/** Does an entry of the record name this person, on WhatsApp by number or by LID? The plugin's rule (contact_tools.py, is_held). */
async function readSamePerson(): Promise<(entry: unknown, person: Person) => boolean> {
  const numbers = new Map<string, string>();
  for (const session of (await hermesHomes()).flatMap(whatsappSessions)) {
    for (const file of await fs.readdir(session).catch(() => [])) {
      const lid = /^lid-mapping-(\d+)_reverse\.json$/.exec(file)?.[1];
      if (!lid) continue;
      // A pair that cannot be read leaves two people, each with a switch.
      const number: unknown = await fs.readFile(path.join(session, file), "utf-8").then(JSON.parse).catch(() => null);
      if (typeof number === "string" && number) numbers.set(lid, contactId("whatsapp", number));
    }
  }
  const known = (channel: string, id: string) => (channel === "whatsapp" && numbers.get(contactId(channel, id))) || contactId(channel, id);
  return (entry, { channel, id }) => isPerson(entry) && entry.channel === channel && known(channel, entry.id) === known(channel, id);
}

/**
 * A file that is not there, or is damaged, names nobody. One that cannot be READ
 * throws, so nothing is written over it. An id written by hand may be a number,
 * as the plugin takes it: it is quoted before it is parsed, for a Discord id is
 * longer than a number holds in JavaScript and would come out as somebody else's.
 */
async function readRecord(): Promise<ContactRecord> {
  let text: string;
  try {
    text = await fs.readFile(recordFile(), "utf-8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === "ENOENT") return { allowed: [] };
    throw err;
  }
  try {
    const record = JSON.parse(text.replace(/("id"\s*:\s*)(\d+)(?=\s*[,}])/g, '$1"$2"')) as Record<string, unknown>;
    const { owner, allowed = [] } = record;
    return { ...record, allowed: Array.isArray(allowed) ? allowed : [], damaged: !Array.isArray(allowed) || (owner != null && !isPerson(owner)) };
  } catch {
    console.warn("[hermes-contacts] data/hermes-contacts.json is damaged; every contact is without commands and files until it is put right, or the owner allows somebody in Settings");
    return { allowed: [], damaged: true };
  }
}

async function writeRecord({ damaged: _, ...record }: ContactRecord): Promise<void> {
  const tmp = untraced(`${recordFile()}.${process.pid}.tmp`);
  await fs.mkdir(DATA_DIR, { recursive: true });
  await fs.writeFile(tmp, `${JSON.stringify(record, null, 2)}\n`, { mode: 0o600, flush: true });
  await fs.rename(tmp, recordFile());
}

interface Contact extends Person {
  name?: string;
}

/** Everybody Hermes lets write to the assistant: approved by pairing, or on an app's own list. */
async function readContacts(): Promise<Contact[]> {
  const contacts = new Map<string, Contact>();
  const add = (channel: string, rawId: string, name?: string) => {
    const id = contactId(channel, rawId);
    if (id && !contacts.has(`${channel}:${id}`)) contacts.set(`${channel}:${id}`, { channel, id, name });
  };
  for (const channel of CHANNELS) {
    for (const { id, name } of await readHermesPairingApprovals(channel)) add(channel, id, name);
  }
  const env = await readHermesEnv();
  (env.TELEGRAM_ALLOWED_USERS ?? "").split(",").filter((id) => /^\s*\d+\s*$/.test(id)).forEach((id) => add("telegram", id));
  parseDiscordAllowedUsers(env[DISCORD_ENV_ALLOWED_USERS]).forEach((id) => add("discord", id));
  parseAllowedUsers(env[WHATSAPP_ENV_ALLOWED_USERS]).forEach((id) => add("whatsapp", id));
  return [...contacts.values()];
}

/** The file's text, undefined when it is not there. Throws when it is there and cannot be read. */
async function readIfThere(file: string): Promise<string | undefined> {
  return fs.readFile(file, "utf-8").catch(notThere);
}

const listIfThere = async (dir: string) => (await fs.readdir(dir).catch(notThere)) ?? [];

function notThere(err: NodeJS.ErrnoException): undefined {
  if (err.code !== "ENOENT" && err.code !== "ENOTDIR") throw err;
}

/** Hermes' main home and every profile's. */
async function hermesHomes(): Promise<string[]> {
  const home = hermesHome();
  const above = path.dirname(home);
  // HERMES_HOME may name a profile, as in the plugin's `_homes`.
  const main = path.basename(above) === "profiles" ? path.dirname(above) : home;
  return [main, ...(await listIfThere(path.join(main, "profiles"))).map((name) => path.join(main, "profiles", name))];
}

const whatsappSessions = (home: string) => [path.join(home, "platforms", "whatsapp", "session"), path.join(home, "whatsapp", "session")];

/**
 * The one approved first, over Hermes' main home and every profile's: the rule
 * OpenClaw has for its owner. Undefined while that is in doubt, and the doubt is
 * anybody let in with no time on record, who may be the owner when the first
 * approved is somebody else: on an app's own list, in a crowd an app lets in, or
 * the phone WhatsApp is linked to. They are the ways in that staff_guard.py's
 * only_one_contact counts. Throws when one of them is there and cannot be read.
 */
async function firstApproved(): Promise<Person | undefined> {
  const homes = await hermesHomes();
  const approved = new Map<string, Person & { at: number }>();
  for (const dir of homes.flatMap((home) => [path.join(home, "platforms", "pairing"), path.join(home, "pairing")])) {
    for (const file of (await listIfThere(dir)).filter((name) => name.endsWith("-approved.json"))) {
      const people: unknown = JSON.parse(await readIfThere(path.join(dir, file)) ?? "{}");
      if (typeof people !== "object" || people === null || Array.isArray(people)) throw new Error(`${file} is not a list of approved senders`);
      const channel = file.slice(0, -"-approved.json".length);
      for (const [rawId, raw] of Object.entries(people)) {
        const id = contactId(channel, rawId);
        const time = (raw as { approved_at?: unknown } | null)?.approved_at;
        const times = [approved.get(`${channel}:${id}`)?.at, time].filter((at): at is number => typeof at === "number" && at > 0);
        approved.set(`${channel}:${id}`, { channel, id, at: times.length ? Math.min(...times) : 0 });
      }
    }
  }
  const people = [...approved.values()].sort((a, b) => a.at - b.at);
  const [first, second] = people;
  if (!first?.at || first.at === second?.at) return undefined;

  for (const home of homes) {
    const env = home === hermesHome() ? await readHermesEnv() : parseHermesEnv(await readIfThere(path.join(home, ".env")) ?? "");
    for (const [key, value] of Object.entries(env)) {
      if (LETS_A_CROWD_IN.test(key) && !/^\s*(?:false|0|no|off)?\s*$/i.test(value)) return undefined;
      const app = LISTS_PEOPLE.exec(key)?.[1].toLowerCase();
      if (!app) continue;
      for (const entry of value.split(",").filter((one) => one.trim())) {
        if (!people.some((one) => (app === "gateway" || one.channel === app) && one.id === contactId(one.channel, entry))) return undefined;
      }
    }
    if (CONFIG_LETS_IN.test(await readIfThere(path.join(home, "config.yaml")) ?? "")) return undefined;
    for (const session of whatsappSessions(home)) {
      const creds = JSON.parse(await readIfThere(path.join(session, "creds.json")) ?? "{}") as { me?: unknown } | null;
      if (creds?.me) return undefined;
    }
  }
  return { channel: first.channel, id: first.id };
}

/** Records who the owner is when the box has somebody approved and nobody on record yet. A list that cannot be read names nobody: the next check tries again. */
export async function recordHermesOwner(): Promise<void> {
  await withRecord(async () => {
    const record = await readRecord();
    if (record.owner || record.damaged) return;
    try {
      const owner = await firstApproved();
      if (owner) await writeRecord({ ...record, owner });
      ownerError = "";
    } catch (err) {
      // Said once per fault, not at every check.
      const message = err instanceof Error ? err.message : String(err);
      if (message !== ownerError) console.error("[hermes-contacts] the owner is not recorded yet, and has no commands and files in a chat app until then:", message);
      ownerError = message;
    }
  });
}

/** Every contact and what they may use (Settings, and the notice after an update). */
export async function readHermesContactTools(): Promise<Array<Person & { name?: string; tools: ContactTools }>> {
  await recordHermesOwner();
  const [record, contacts, linked, same] = await Promise.all([readRecord(), readContacts(), readPairedWhatsappIdentity(), readSamePerson()]);
  // Only the linked phone itself writes as its own number: that is the owner.
  const owners = linked ? pairedIdentityAllowlistEntries(linked).map((id) => contactId("whatsapp", id)) : [];
  return contacts.map(({ channel, id, name }) => {
    const owner = same(record.owner, { channel, id }) || (channel === "whatsapp" && owners.includes(id));
    return { channel, id, ...(name ? { name } : {}), tools: owner ? "owner" : record.allowed.some((one) => same(one, { channel, id })) ? "on" : "off" };
  });
}

/** The owner allows one contact commands and files, or takes that back. False when there is no such contact. */
export async function setHermesContactTools(channel: string, rawId: string, allowed: boolean): Promise<boolean> {
  const person = { channel, id: contactId(channel, rawId) };
  const contact = (await readHermesContactTools()).find((c) => c.channel === channel && c.id === person.id);
  if (!contact || contact.tools === "owner") return false;
  const same = await readSamePerson();
  await withRecord(async () => {
    const record = await readRecord();
    const others = record.allowed.filter((one) => !same(one, person));
    await writeRecord({ ...record, allowed: allowed ? [...others, person] : others });
  });
  return true;
}

/** Is one of these processes still there? One of another user's is. */
const anyRuns = (pids: number[]) => pids.some((pid) => {
  try {
    return process.kill(pid, 0);
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
});

/** Does Hermes load the guard? It loads what the list `plugins.enabled` names, and nothing `plugins.disabled` names too. */
async function guardIsEnabled(): Promise<boolean> {
  const config = yaml.load(await fs.readFile(path.join(hermesHome(), "config.yaml"), "utf-8")) as { plugins?: { enabled?: unknown; disabled?: unknown } } | undefined;
  const { enabled, disabled } = config?.plugins ?? {};
  return Array.isArray(enabled) && enabled.includes(GUARD) && !(Array.isArray(disabled) && disabled.includes(GUARD));
}

/**
 * Has the messaging gateway loaded the guard that is installed? It is restarted
 * once when not: an update that leaves the Hermes version alone restarts only the
 * web server, and Hermes loads a plugin when it starts.
 *
 * So is one with no service, which ensureHermesGateway leaves alone. It may refuse,
 * or finish a turn first: its process is remembered, so that the next check knows
 * when it is gone. Whatever runs then has loaded this guard.
 */
export async function reloadHermesContactGuard(now = Date.now()): Promise<boolean> {
  const hash = createHash("sha256");
  try {
    for (const file of GUARD_FILES) hash.update(await fs.readFile(path.join(hermesHome(), "plugins", file)));
    // An older ClawBox in between put its own guard in place, and the gateway may have started with that one.
    hash.update(String((await fs.stat(path.join(hermesHome(), "plugins", GUARD_FILES[0]))).mtimeMs));
  } catch {
    return false; // Not installed (yet): scripts/register-mcp.sh says so in the log.
  }
  if (!await guardIsEnabled()) {
    if (!saidNotEnabled) console.error(`[hermes-contacts] the ${GUARD} plugin is not enabled in Hermes' config.yaml (or is on plugins.disabled): contacts keep commands and files until \`hermes plugins enable ${GUARD}\``);
    saidNotEnabled = true;
    // Enabled again, it needs a restart to be loaded.
    if (await configGet(GUARD_KEY)) await configSet(GUARD_KEY, undefined);
    if (await configGet(BY_HAND_KEY)) await configSet(BY_HAND_KEY, undefined);
    return false;
  }
  saidNotEnabled = false;
  const guard = hash.digest("hex");
  if (await configGet(GUARD_KEY) === guard) return true;
  const byHand = await configGet(BY_HAND_KEY) as { guard?: string; pids?: number[] } | undefined;
  const older = byHand?.guard === guard && byHand.pids?.length ? byHand.pids : null;
  if (!older || anyRuns(older)) {
    if (now < guardRetryAt) return false;
    const { value, answered, text = "" } = await readHermesGatewayStatus();
    // Also beside a service that is stopped, and one of another Hermes version: to the parsed answer neither runs.
    if (answered && !(value.installed && value.running) && /Gateway (?:process )?is running/i.test(text)) {
      const pids = (/(?:\(PID|PID\(s\)): ([\d, ]+)/.exec(text)?.[1].match(/\d+/g) ?? []).map(Number);
      await configSet(BY_HAND_KEY, { guard, pids });
      const { restartHermesGatewayWithoutService } = await import("@/lib/hermes-local-only");
      if (!await restartHermesGatewayWithoutService().catch(() => false) || anyRuns(pids)) {
        guardRetryAt = now + GUARD_RETRY_MS;
        console.error("[hermes-contacts] the messaging gateway was started by hand, still has the guard from before the update and did not restart: contacts keep commands and files until it does. End it where it was started (or `hermes gateway stop`) and start it again");
        return false;
      }
    } else if ((await restartHermesGatewayIfRunning() ?? answered) === false) {
      // null: no gateway is running, and the next one loads what is installed. Only when the question above was
      // answered: one started by hand counts as not running there.
      guardRetryAt = now + GUARD_RETRY_MS;
      console.error("[hermes-contacts] the messaging gateway could not be restarted: until it is, contacts keep commands and files");
      return false;
    }
  }
  await configSet(GUARD_KEY, guard);
  return true;
}
