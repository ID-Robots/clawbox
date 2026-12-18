/**
 * The OpenClaw half of a provider sign-out (src/lib/provider-sign-out.ts):
 * every copy of one provider's credential the gateway and `openclaw.json`
 * hold, and nothing of any other provider's.
 *
 *  1. The gateway's auth profiles, NATIVELY: `openclaw models auth logout
 *     <id> --yes` for every profile the row is made of — each one filed in
 *     `auth.profiles` under the provider and each one the gateway's store
 *     holds for it (an API key, a sign-in, the Anthropic pool's mirrored
 *     `anthropic:clawbox-<id>` accounts; ClawBox AI's `deepseek:default`).
 *     Logout drops a profile from the store, from `auth.profiles` and from
 *     every `auth.order` (docs/cli/models.md, the pinned core), and the CLI
 *     tells the running gateway.
 *  2. What logout leaves, with `config unset`: an `auth.profiles` entry with
 *     no store row behind it, the row's `auth.order`, and the key INLINE in
 *     `models.providers.<p>.apiKey` (OpenRouter, Google and an Anthropic key
 *     ride there as well as in the store — `credentialedProviders` counts
 *     either, so a sign-out that left one would leave the row connected). A
 *     ClawBox AI key in the `openai` slot (its image route) is ClawBox AI's,
 *     not OpenAI's, and is left to that sign-out. For ClawBox AI every other
 *     copy of its key in the file goes too: the image provider's `litellm`
 *     slot, the legacy `openai` image slot, the memory search's remote
 *     embedder and the cloud voice the boot script arms with the token
 *     (`tts.providers.openai`, stamped `clawboxManaged`, whole — a voice
 *     pointed at the proxy with no key is no voice; `messages.tts` on an
 *     older core), which it never withdraws once the token is gone.
 *  3. The key's copies in the config's own backups (src/lib/credential-
 *     copies.ts), once the writes above have rotated them.
 *  4. The copies core keeps of what its store held (TASK-3457, measured on
 *     2026.12.6): the legacy `auth-profiles.json` it archived on import
 *     (`agents/<id>/agent/auth-profiles.json.migrated-*`, and ClawBox's own
 *     `.failed-*`), its doctor's database copies (`.pre-startup-migration-*`
 *     full and scoped, `.doctor-cron-*`), an update's `.convergence` copies
 *     and its capture's payload (`<state-dir>.update-captures/<run>/payload`,
 *     SQLite or JSON by the file's header) lose the values (a capture's
 *     manifest then no longer matches it; core's doctor took a scrubbed one
 *     without a word and retired it like any superseded capture). The state
 *     database keeps the removed rows in its old pages and its WAL, which
 *     only core's own compaction (`doctor --state-sqlite
 *     compact`: VACUUM, the WAL truncated, integrity checked before and after)
 *     clears — and core refuses it while a gateway owns the state, so the
 *     gateway is stopped for it and started again, which is then the apply.
 *     In the same window each agent's database loses what it holds of them:
 *     core's model-catalog cache rows (`cache_entries`, scope
 *     `plugin-model-catalog-v1` — a provider's definition, inline key and
 *     all) are deleted, core rebuilds them, and core's own `doctor
 *     --session-sqlite compact` clears the old pages. Proven on a board
 *     before it was written: core's seal on the agent database takes it, the
 *     gateway starts, the chat answers, doctor is clean.
 *     The values are the ones this sign-out removed, read before it ran —
 *     each also as JSON escapes it, of any length a scan can look for (only
 *     the text replace keeps its plain-key limit, and a copy it cannot
 *     rewrite is named). A sign-out that does not end clean keeps their
 *     fingerprints (PENDING_KEY), so its retry finds the same copies again
 *     after the live stores have forgotten them, a restart included. A
 *     value too short to keep one of is searched to the end by its own
 *     sign-out: where a copy may still hold it, the record says only that,
 *     and every retry names those copies as not checked.
 *
 * The provider DEFINITIONS stay, and so does the default: the sign-out never
 * re-routes the chat (src/lib/provider-sign-out.ts refuses the default of
 * anything but ClawBox AI, and ClawBox AI's chat answers a turn with "Sign in
 * to ClawBox AI again" rather than a provider it cannot find).
 *
 * NOT TOUCHED: credentials another setting holds for the same vendor — the
 * cloud voice's own key (Settings → Voice), the coding agent's OpenAI key and
 * ChatGPT sign-in (its own CODEX_HOME) and its Anthropic accounts (the pool
 * itself, `anthropic_accounts`, whose mirror the gateway only carries while the
 * chat is on Claude). Those are other features' sign-ins with their own
 * controls, and an owner's key is never removed because it looks like one.
 *
 * SERVER ONLY.
 */

import fs from "node:fs/promises";
import { logoutOpenclawAuthProfiles, providerOfProfileId, withOpenclawGatewayStopped } from "@/lib/openclaw-auth-ops";
import path from "@/lib/runtime-path";
import { gatewayAuthPaths } from "@/lib/anthropic-gateway-auth";
import { profileProviderId } from "@/lib/chatgpt-subscription";
import { isClawboxAiToken } from "@/lib/clawai-token";
import { CLAWBOX_AI_PROVIDER } from "@/lib/clawbox-ai-models";
import { getKnown, setMany } from "@/lib/config-store";
import {
  canFingerprint,
  copiesHolding,
  copyFingerprint,
  isCopyFingerprint,
  isScrubbableSecret,
  isSearchableSecret,
  listCopies,
  scrubCopies,
  scrubSqliteCopies,
  sqliteCopiesWithout,
  stillLive,
  valuesByFingerprint,
  type CopyFingerprint,
} from "@/lib/credential-copies";
import { awaitGatewayHotApply, diffConfigPaths, readGatewayConfigBaseline, restartGatewayAnsweringEarly } from "@/lib/gateway-hot-apply";
import { logSafe } from "@/lib/log-safe";
import { readGatewayAuthProfile, readGatewayProviderAuth, readGatewayStoreSecrets } from "@/lib/openclaw-auth-store";
import {
  CONFIG_PATH,
  flushConfigWrites,
  openclawSkillsAgentArgs,
  readConfig,
  readConfigStrict,
  runOpenclawConfigUnset,
  spawnOpenclawCli,
  type OpenClawConfig,
} from "@/lib/openclaw-config";
import { withExternalGatewaySupervisor } from "@/lib/openclaw-doctor-ownership";
import { openSqlite } from "@/lib/openclaw-session-store";
import { credentialedProviders, normalizeProviderId } from "@/lib/provider-status";
import type { HarnessSignOut } from "@/lib/provider-sign-out-types";

const CLAWBOX_UID = process.getuid?.() ?? 1000;
const CLAWBOX_GID = process.getgid?.() ?? 1000;

const CLAWAI_ROW = "clawai";

/**
 * The wire ids a row's profiles are filed under besides the ones its
 * `auth.profiles` entries name: ClawBox AI is `deepseek` on the wire, and the
 * ChatGPT sign-in has been filed as `openai-codex` by older cores.
 */
const ROW_WIRES: Readonly<Record<string, readonly string[]>> = {
  clawai: [CLAWBOX_AI_PROVIDER],
  openai: ["openai", "openai-codex"],
};

/** A path segment `config unset` can name: a profile id carries a colon, never a dot. */
const SAFE_SEGMENT = /^[A-Za-z0-9_-]+$/;
const SAFE_PROFILE_ID = /^[A-Za-z0-9_@+][A-Za-z0-9_@+-]*(:[A-Za-z0-9_@+-]+)?$/;

/** The rotating copies `openclaw.json` keeps beside itself. */
const CONFIG_COPY_NAME = /^openclaw\.json\.(bak(\.\d+)?|last-good)$/;

/**
 * JSON copies of the legacy auth file in an agent's folder: core's import
 * archive, and ClawBox's own rolled-back sign-in (the configure route's
 * `.failed-<stamp>`).
 */
const AUTH_ARCHIVE_NAME = /^auth-profiles\.json\.(?:migrated|failed)-.+$/;
/**
 * SQLite copies beside a database: core doctor's pre-migration backups (full
 * and `.scoped`), its cron-repair backup, and an update's convergence copy.
 */
const DB_COPY_NAME = /^openclaw(?:-agent)?\.sqlite\.(?:pre-startup-migration-.+\.bak|doctor-cron-\d+-[0-9a-f-]+\.bak|pre-.+\.convergence)$/;
/** An update capture's payload (`<state-dir>.update-captures/<run>/payload/<n>`): whole copies of the databases and of openclaw.json. */
const CAPTURE_PAYLOAD_NAME = /^\d+$/;
/** Core's model-catalog cache in an agent's database: a provider's definition, inline key and all. */
const CATALOG_SCOPE = "plugin-model-catalog-v1";

interface AgentDb { agentId: string; db: string }

/** Bound on core's compaction: a CLI start (10-12 s on a Jetson) and a VACUUM of the state database. */
const COMPACT_TIMEOUT_MS = 180_000;

/** A SQLite file, by its header. */
async function isSqliteFile(file: string): Promise<boolean> {
  try {
    const handle = await fs.open(file, "r");
    try {
      const head = Buffer.alloc(16);
      await handle.read(head, 0, 16, 0);
      return head.toString("latin1") === "SQLite format 3\0";
    } finally {
      await handle.close();
    }
  } catch {
    return false;
  }
}

/**
 * Core's copies, by kind: the JSON archives and the SQLite copies in the state
 * folder, every agent's folder and every update capture (a capture's payload
 * by its header), the live state database with its WAL, and every agent's
 * database. `unlisted` when a folder that is there could not be listed;
 * `agentDbsUnchecked` when the agents' folder, or an agent's database in it,
 * could not be looked at (only a missing one is none).
 */
async function coreCopies(): Promise<{ archives: string[]; backups: string[]; stateDb: string[]; agentDbs: AgentDb[]; agentDbsUnchecked: boolean; unlisted: boolean }> {
  const { agentsDir, sharedDb } = gatewayAuthPaths();
  const agents = await listCopies(agentsDir, /^[^.]/);
  const runs = await listCopies(`${path.dirname(path.dirname(sharedDb))}.update-captures`, /^[^.]/);
  const lists = [agents, runs];
  const archives: string[] = [];
  const backups: string[] = [];
  for (const dir of [path.dirname(sharedDb), ...agents.files.map((agent) => path.join(agent, "agent"))]) {
    const json = await listCopies(dir, AUTH_ARCHIVE_NAME);
    const db = await listCopies(dir, DB_COPY_NAME);
    lists.push(json, db);
    archives.push(...json.files);
    backups.push(...db.files);
  }
  for (const run of runs.files) {
    const payload = await listCopies(path.join(run, "payload"), CAPTURE_PAYLOAD_NAME);
    lists.push(payload);
    for (const file of payload.files) (await isSqliteFile(file) ? backups : archives).push(file);
  }
  const agentDbs: AgentDb[] = [];
  let agentDbsUnchecked = agents.unlisted;
  for (const agent of agents.files) {
    if (!SAFE_SEGMENT.test(path.basename(agent))) continue;
    const db = path.join(agent, "agent", "openclaw-agent.sqlite");
    try {
      if ((await fs.stat(db)).isFile()) agentDbs.push({ agentId: path.basename(agent), db });
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code !== "ENOENT" && code !== "ENOTDIR") agentDbsUnchecked = true;
    }
  }
  return {
    archives,
    backups,
    stateDb: [sharedDb, `${sharedDb}-wal`],
    agentDbs,
    agentDbsUnchecked,
    unlisted: lists.some((list) => list.unlisted),
  };
}

/** A value as it is, and as JSON writes it inside a string — the two shapes a copy may hold it in. */
function asWritten(value: string): string[] {
  return [value, JSON.stringify(value).slice(1, -1)];
}

/** Every copy file the sign-out looks in: openclaw.json's backups, core's copies, and the live databases. */
async function everyCopy(copiesDir: string): Promise<string[]> {
  const { files } = await listCopies(copiesDir, CONFIG_COPY_NAME);
  const core = await coreCopies();
  return [...files, ...core.archives, ...core.backups, ...core.stateDb, ...core.agentDbs.flatMap(({ db }) => [db, `${db}-wal`])];
}

/**
 * Where an unfinished sign-out keeps what it could not clear, per harness and
 * row (`openclaw:<row>`), across a restart: the fingerprints of the values it
 * removed (src/lib/credential-copies.ts, never a value), so the retry the
 * refusal asks for can find their copies again once the live stores have
 * forgotten them — and never answers success only because they have. With
 * them the copies it could not prove clean (paths, never contents): a
 * database copy it could not verify, a database it had to compact and could
 * not. The retry tries them again, and names them until it proves them. And
 * `unprinted` when a copy may still hold a removed value too short to keep a
 * fingerprint of (credential-copies.ts): no retry can look for it, so each
 * names the copies that may hold it as not checked while there are any.
 */
const PENDING_KEY = "provider_sign_out_pending";

/** The last write of the record queued: each waits for the one before. */
let pendingWrites: Promise<void> = Promise.resolve();

const isPlainObject = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value);

/**
 * The whole record, or null when data/config.json could not be read: then
 * what an earlier sign-out left is not known. `malformed` when a record is
 * there and is none: not known either, though it may be written over.
 */
async function readPending(): Promise<{ record: Record<string, unknown>; malformed: boolean } | null> {
  const read = await getKnown(PENDING_KEY).catch(() => ({ value: undefined, known: false }));
  if (!read.known) return null;
  const value = read.value;
  if (value === undefined) return { record: {}, malformed: false };
  return isPlainObject(value) ? { record: { ...value }, malformed: false } : { record: {}, malformed: true };
}

interface PendingSlot { prints: CopyFingerprint[]; unproven: string[]; unprinted: boolean }

/**
 * One row's slot of the record (the first shape kept only the fingerprints);
 * empty when there is none, null when one is there and is not what this
 * module writes. A fingerprint that is not one is dropped, and its value
 * becomes one no retry can look for (`unprinted`): never a success.
 */
function slotOf(raw: unknown): PendingSlot | null {
  if (raw === undefined) return { prints: [], unproven: [], unprinted: false };
  const slot = Array.isArray(raw) ? { prints: raw } : isPlainObject(raw) ? raw : null;
  // Only a field that is absent is empty: a null one is not what this module writes.
  const prints = slot?.prints === undefined ? [] : slot.prints;
  const unproven = slot?.unproven === undefined ? [] : slot.unproven;
  const unprinted = slot?.unprinted === undefined ? false : slot.unprinted;
  if (!Array.isArray(prints) || typeof unprinted !== "boolean") return null;
  // Only ever compared with the copies listed now: a path that is none of them names nothing.
  if (!Array.isArray(unproven) || !unproven.every((file) => typeof file === "string")) return null;
  const kept = prints.filter(isCopyFingerprint);
  return slot ? { prints: kept, unproven, unprinted: unprinted || kept.length < prints.length } : null;
}

/**
 * The catalog cache rows of an agent's database that hold one of `values`:
 * counted, or with `drop` deleted (core rebuilds its cache; only while no
 * gateway runs). Null when the database could not be asked.
 */
function catalogRows(db: string, values: readonly string[], drop: boolean): number | null {
  try {
    const handle = openSqlite(db, !drop);
    try {
      if (!handle.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'cache_entries'").get()) return 0;
      if (drop) handle.exec("PRAGMA secure_delete = ON");
      let rows = 0;
      for (const value of values) {
        rows += drop
          ? Number(handle.prepare("DELETE FROM cache_entries WHERE scope = ? AND instr(value_json, ?) > 0").run(CATALOG_SCOPE, value).changes)
          : Number((handle.prepare("SELECT count(*) AS n FROM cache_entries WHERE scope = ? AND instr(value_json, ?) > 0").get(CATALOG_SCOPE, value) as { n: number }).n);
      }
      return rows;
    } finally {
      handle.close();
    }
  } catch {
    return null;
  }
}

/** Core's own compaction of an agent's database (`doctor --session-sqlite compact`): VACUUM, the WAL truncated, integrity checked. Refused while a gateway owns the state. */
async function compactAgentDatabase(agentId: string): Promise<void> {
  await spawnOpenclawCli(["doctor", "--session-sqlite", "compact", "--session-sqlite-agent", agentId], { timeoutMs: COMPACT_TIMEOUT_MS, env: withExternalGatewaySupervisor() });
}

/** Core's own compaction of the state database (see the file header, 4). Refused by core while a gateway owns the state. */
async function compactStateDatabase(): Promise<void> {
  await spawnOpenclawCli(["doctor", "--state-sqlite", "compact"], { timeoutMs: COMPACT_TIMEOUT_MS, env: withExternalGatewaySupervisor() });
}

async function readConfigOrNull(): Promise<OpenClawConfig | null> {
  try {
    return await readConfig();
  } catch {
    return null;
  }
}

/** `node[key]` when it is a plain object, else null. */
function child(node: unknown, key: string): Record<string, unknown> | null {
  const next = node && typeof node === "object" && !Array.isArray(node) ? (node as Record<string, unknown>)[key] : undefined;
  return next && typeof next === "object" && !Array.isArray(next) ? next as Record<string, unknown> : null;
}

/** A ClawBox AI key: the box's token, or any portal token (`claw_`, the shape `provider-status.ts` counts). */
function isClawaiKey(value: unknown, token: string | null): boolean {
  return typeof value === "string" && (value === token || isClawboxAiToken(value));
}

/** The `auth.profiles` ids filed under the row's provider. */
function configProfileIds(rowId: string, config: OpenClawConfig | null): string[] {
  const ids: string[] = [];
  for (const [profileId, entry] of Object.entries(config?.auth?.profiles ?? {})) {
    if (normalizeProviderId(profileProviderId(profileId, entry as { provider?: string })) === rowId) ids.push(profileId);
  }
  return ids;
}

/** Every wire id the gateway's store may file the row's profiles under. */
function wiresFor(rowId: string, config: OpenClawConfig | null): string[] {
  const wires = new Set<string>(ROW_WIRES[rowId] ?? [rowId]);
  for (const [profileId, entry] of Object.entries(config?.auth?.profiles ?? {})) {
    const wire = profileProviderId(profileId, entry as { provider?: string });
    if (wire && normalizeProviderId(wire) === rowId) wires.add(wire);
  }
  return [...wires];
}

/**
 * Every ClawBox AI key in the file outside `models.providers.deepseek`: walked
 * through plain objects (an array element cannot be named as a dotted path),
 * in the file's own order. Our own stamped voice entry goes whole; a key of
 * ours in any other entry goes alone, and the entry stays.
 */
function clawaiKeyCopies(config: OpenClawConfig | null, token: string | null): string[] {
  const paths: string[] = [];
  const walk = (node: Record<string, unknown>, at: string[], depth: number) => {
    if (depth > 8) return;
    if (at.length > 0 && isClawaiKey(node.apiKey, token)) {
      const here = at.join(".");
      // models.providers.deepseek.apiKey is taken whatever it holds, below.
      if (here !== `models.providers.${CLAWBOX_AI_PROVIDER}`) {
        paths.push(node.clawboxManaged === true ? here : `${here}.apiKey`);
        if (node.clawboxManaged === true) return;
      }
    }
    for (const key of Object.keys(node)) {
      if (!SAFE_SEGMENT.test(key)) continue;
      const next = child(node, key);
      if (next) walk(next, [...at, key], depth + 1);
    }
  };
  if (config) walk(config as Record<string, unknown>, [], 0);
  return paths;
}

/** The config paths that still hold the row's credential once logout has run — see the file header. */
export function openclawLeftoverPaths(rowId: string, config: OpenClawConfig | null, token: string | null): string[] {
  const paths: string[] = [];
  for (const profileId of configProfileIds(rowId, config)) {
    if (SAFE_PROFILE_ID.test(profileId)) paths.push(`auth.profiles.${profileId}`);
  }
  const order = child(child(config, "auth"), "order") ?? {};
  for (const wire of Object.keys(order)) {
    if (SAFE_SEGMENT.test(wire) && normalizeProviderId(wire) === rowId) paths.push(`auth.order.${wire}`);
  }
  const providers = child(child(config, "models"), "providers") ?? {};
  for (const id of Object.keys(providers)) {
    // An id that is not a plain word cannot be named as a dotted path.
    if (!SAFE_SEGMENT.test(id)) continue;
    const apiKey = child(providers, id)?.apiKey;
    if (apiKey === undefined) continue;
    const ours = rowId === CLAWAI_ROW
      ? id === CLAWBOX_AI_PROVIDER || isClawaiKey(apiKey, token)
      // A ClawBox AI key in another provider's slot is ClawBox AI's.
      : normalizeProviderId(id) === rowId && !isClawaiKey(apiKey, token);
    if (ours) paths.push(`models.providers.${id}.apiKey`);
  }
  if (rowId === CLAWAI_ROW) {
    for (const copy of clawaiKeyCopies(config, token)) {
      if (!paths.includes(copy)) paths.push(copy);
    }
  }
  return paths;
}

/** The string values at `paths` (and inside a whole entry): what the backups must lose too. */
function valuesAt(config: OpenClawConfig | null, paths: readonly string[]): string[] {
  const values: string[] = [];
  for (const dotted of paths) {
    const node = dotted.split(".").reduce<unknown>((at, key) => (at && typeof at === "object" ? (at as Record<string, unknown>)[key] : undefined), config);
    const value = node && typeof node === "object" ? (node as Record<string, unknown>).apiKey : node;
    if (isScrubbableSecret(value)) values.push(value);
  }
  return values;
}

/** The profiles the gateway's store holds for the row, or null when it could not be read. */
function storeProfileIds(wires: readonly string[]): string[] | null {
  const ids: string[] = [];
  for (const wire of wires) {
    const read = readGatewayProviderAuth(wire);
    if (read.kind === "unreadable") return null;
    if (read.kind === "present") ids.push(...read.profiles.map((p) => p.profileId));
  }
  return ids;
}

/**
 * Read what the row holds on OpenClaw and say what its sign-out is. `token`
 * is ClawBox AI's own, for recognising its copies; `active` is whether this
 * harness answers the chat — an inactive one (the other half of a dual box) is
 * cleaned and read back, never applied.
 */
export async function prepareOpenclawSignOut(rowId: string, token: string | null, active: boolean): Promise<HarnessSignOut> {
  const before = await readConfigOrNull();
  const wires = wiresFor(rowId, before);
  const stored = storeProfileIds(wires);
  // The store could not be listed: what the config names is still tried, and
  // the read-back says the store could not be checked.
  const profileIds = [...new Set([...(stored ?? []), ...configProfileIds(rowId, before)])];
  // Each id the store holds, read on its own too: the listing and the one-id
  // reader are the gateway's two views, and a profile either shows is held.
  const storeHeld = (stored?.length ?? 0) > 0
    || profileIds.some((id) => readGatewayAuthProfile(id).kind === "present");
  const leftovers = openclawLeftoverPaths(rowId, before, token);
  // What the store holds at the profiles this sign-out removes: the values its
  // copies are found by (see the file header, 4).
  // Null when the store could not be read for them: the read-back says so.
  const storeRead = profileIds.length > 0 ? readGatewayStoreSecrets(profileIds) : [];
  // Each value as it is, and as JSON writes it inside a string (a quote or a
  // backslash escaped) — how the store and every copy of it hold it — of any
  // length a scan can look for: only a text replace needs a plain key shape.
  const storeSecrets = [...new Set((storeRead ?? []).flatMap(asWritten))].filter(isSearchableSecret);
  // A value too short to look for: its copies cannot be checked, never called clean.
  const storeUnsearchable = (storeRead ?? []).some((value) => !isSearchableSecret(value));
  // An earlier sign-out of the row that could not clear every copy: its
  // values, read back out of the copies that still hold them.
  const pendingRead = await readPending();
  const pendingAll = pendingRead?.record ?? {};
  const pendingSlot = `openclaw:${rowId}`;
  const slot = slotOf(pendingAll[pendingSlot]);
  // A record that could not be read, or is not one: an earlier sign-out's
  // copies are not known, so this one is never called clean (the read-back
  // says so).
  const pendingUnread = pendingRead === null || pendingRead.malformed || slot === null;
  const { prints: pending, unproven: carried, unprinted: earlierUnprinted } = slot ?? { prints: [], unproven: [], unprinted: false };
  const copiesDir = path.dirname(CONFIG_PATH);
  const recovered = pending.length > 0 ? (await valuesByFingerprint(await everyCopy(copiesDir), pending)).values : [];
  const recoveredPrints = new Set(recovered.map((value) => copyFingerprint(value).sha256));
  const pendingUnfound = pending.filter((print) => !recoveredPrints.has(print.sha256));
  // The earlier sign-out's database copies it could not prove clean are proven
  // by a scrub only when every value it removed is known again.
  const everyEarlierValueKnown = pending.length > 0 && pendingUnfound.length === 0 && !earlierUnprinted;
  const stateDbFile = gatewayAuthPaths().sharedDb;
  // A state database that is gone, its WAL too, holds nothing: only one that is there, or cannot be looked at, is compacted again.
  const carriedState = carried.includes(stateDbFile) && (await Promise.all([stateDbFile, `${stateDbFile}-wal`].map((file) => fs.stat(/* turbopackIgnore: true */ file).then(
    () => true,
    (err: NodeJS.ErrnoException) => err?.code !== "ENOENT" && err?.code !== "ENOTDIR",
  )))).some(Boolean);
  const held = storeHeld || profileIds.length > 0 || leftovers.length > 0 || recovered.length > 0 || carried.length > 0;
  const secrets = [...new Set([...valuesAt(before, leftovers), ...(rowId === CLAWAI_ROW && isScrubbableSecret(token) ? [token] : []), ...storeSecrets, ...recovered])];
  const baseline = held && active ? await readGatewayConfigBaseline() : null;

  // Set when the whole store could not be read after the removal to say which
  // values another profile still holds: then none is called gone.
  let liveStoreUnread = false;
  // The removed values only another profile's longer live value still holds,
  // and those live values: never cut out of them, but looked for beside them
  // in the copies by the read-back.
  let heldInside: string[] = [];
  let holdersLive: string[] = [];
  /**
   * The removed values nothing live holds any more: not openclaw.json, not
   * the store under another profile.
   */
  const goneSecrets = async (): Promise<string[]> => {
    const live = await stillLive([CONFIG_PATH], secrets);
    const inStore = secrets.length > 0 ? readGatewayStoreSecrets(null) : [];
    liveStoreUnread = inStore === null;
    heldInside = [];
    holdersLive = [];
    if (inStore === null) return [];
    // Inside another live value too, as the config is read: never cut out of it.
    const liveInStore = inStore.flatMap(asWritten);
    const free = secrets.filter((secret) => !live.has(secret));
    heldInside = free.filter((secret) => !liveInStore.includes(secret) && liveInStore.some((value) => value.includes(secret)));
    holdersLive = liveInStore.filter((value) => heldInside.some((secret) => value.includes(secret)));
    return free.filter((secret) => !liveInStore.some((value) => value.includes(secret)));
  };
  // A fence's real tokens are not known here, and its old rows may hold them.
  const rows = profileIds.map((id) => readGatewayAuthProfile(id));
  const fenced = rows.some((row) => row.kind === "present" && row.fenced === true);
  // The main agent's database held a removed profile: the store itself, or its own copy over the shared one.
  const agentCopyHeld = rows.some((row) => row.kind === "present" && (row.store === "agent" || row.sharedCopy !== undefined));
  /**
   * May the state database still hold a removed value? A store value taken out
   * always leaves old rows behind, a fence's unknown ones may, one an earlier
   * sign-out could not compact may, and otherwise its bytes say so. A value
   * another live key still holds inside it counts too: its own old rows are
   * cleared only by the compaction.
   */
  const stateDbMust = (gone: string[]): boolean => carriedState || fenced || storeUnsearchable
    || [...gone, ...heldInside].some((secret) => storeSecrets.includes(secret));
  const stateDbHolds = async (gone: string[]): Promise<boolean> =>
    stateDbMust(gone) || (await copiesHolding((await coreCopies()).stateDb, gone)).holding.length > 0;
  // Set once core's compaction of the state database has run to its end.
  let stateCompacted = false;
  const compactState = async () => {
    await compactStateDatabase();
    stateCompacted = true;
  };
  /**
   * The agents' databases that may still hold a removed value: a catalog
   * cache row that holds one, their bytes, the main agent's when its copy
   * of the store held a removed profile, or one an earlier sign-out could not
   * compact.
   */
  const agentDbsHolding = async (gone: string[]): Promise<AgentDb[]> => {
    const holding: AgentDb[] = [];
    for (const agent of (await coreCopies()).agentDbs) {
      if (carried.includes(agent.db)
        || (agent.agentId === "main" && agentCopyHeld && stateDbMust(gone))
        || (catalogRows(agent.db, gone, false) ?? 0) > 0
        || (await copiesHolding([agent.db, `${agent.db}-wal`], gone)).holding.length > 0) holding.push(agent);
    }
    return holding;
  };
  // The agents' databases this sign-out had to clear, and those core compacted.
  let agentsDue: AgentDb[] = [];
  const agentsCompacted = new Set<string>();
  // The database copies that could not be verified clean (scrubSqliteCopies).
  let backupsUnverified: string[] = [];
  /**
   * The databases' own copies, with no gateway running: the state database
   * compacted, and each agent's catalog rows that hold a removed value
   * deleted (core rebuilds its cache) and its database compacted. Each step
   * that fails is logged and left to the read-back.
   */
  const clearDatabases = async (gone: string[], state: boolean, agents: AgentDb[]) => {
    agentsDue = agents;
    if (state) {
      await compactState().catch((err) => {
        console.warn("[provider-sign-out] could not compact the gateway's state database:", err instanceof Error ? logSafe(err.message) : err);
      });
    }
    for (const agent of agents) {
      try {
        catalogRows(agent.db, gone, true);
        await compactAgentDatabase(agent.agentId);
        agentsCompacted.add(agent.db);
      } catch (err) {
        console.warn(`[provider-sign-out] could not clear agent ${agent.agentId}'s database:`, err instanceof Error ? logSafe(err.message) : err);
      }
    }
  };

  /**
   * Keep the fingerprints of this sign-out's values for the retry when it did
   * not end clean, with the earlier ones it could not find, and the copies it
   * could not prove clean; forget them when it did (see PENDING_KEY). A record
   * that cannot be read or written is logged and never written over: the
   * answer is already the read-back's. One sign-out's read and write at a
   * time (pendingWrites): another's never writes over a slot it did not read.
   */
  const rememberUnfinished = (unfinished: boolean, unproven: readonly string[], unprinted: boolean): Promise<void> => {
    const turn = pendingWrites.then(() => rememberNow(unfinished, unproven, unprinted));
    pendingWrites = turn.catch(() => undefined);
    return turn;
  };
  const rememberNow = async (unfinished: boolean, unproven: readonly string[], unprinted: boolean): Promise<void> => {
    const prints = new Map<string, CopyFingerprint>();
    if (unfinished) {
      for (const print of [...pending, ...secrets.filter(canFingerprint).map(copyFingerprint)]) prints.set(print.sha256, print);
    }
    // (A record that is not one is written over, once it has been named; one
    // that kept a fingerprint now dropped is written without it.)
    if (unfinished ? prints.size === 0 && unproven.length === 0 && !unprinted && !pendingUnread && !earlierUnprinted : !Object.hasOwn(pendingAll, pendingSlot)) return;
    try {
      const read = await readPending();
      if (read === null) throw new Error("data/config.json could not be read");
      const { record } = read;
      if (unfinished) {
        // What a record this sign-out could not read kept for the row stays kept.
        const keptSlot = pendingUnread ? slotOf(record[pendingSlot]) : null;
        // One that is not a record: what it kept is not known, so no retry calls a copy clean for it.
        const lost = pendingUnread && (keptSlot === null || read.malformed);
        const kept = keptSlot ?? { prints: [], unproven: [], unprinted: false };
        for (const print of kept.prints) prints.set(print.sha256, print);
        record[pendingSlot] = {
          prints: [...prints.values()],
          unproven: [...new Set([...unproven, ...kept.unproven])],
          ...(unprinted || kept.unprinted || lost ? { unprinted: true } : {}),
        };
      } else {
        delete record[pendingSlot];
      }
      await setMany({ [PENDING_KEY]: Object.keys(record).length > 0 ? record : undefined });
    } catch (err) {
      console.warn("[provider-sign-out] could not record the copies left to clear:", err instanceof Error ? err.message : err);
    }
  };

  return {
    harness: "openclaw",
    held,
    async remove() {
      // 1. The gateway's auth profiles, natively.
      // Per provider, through the running gateway's `models.authLogout`
      // (OpenClaw 2026.11.3 refuses the CLI's logout while the gateway owns
      // the state); the CLI only when no gateway answers. The same agent as
      // the configure route's paste and its take-over, named only when several
      // are configured (the core refuses the logout without one then).
      const byProvider = new Map<string, string[]>();
      // Never a profile whose values could not be read first: once it is gone
      // nothing would find their copies again. The read-back says so.
      for (const profileId of storeRead === null ? [] : profileIds) {
        // Never an argument the CLI could read as a flag; what is left is read back.
        if (!SAFE_PROFILE_ID.test(profileId)) continue;
        const provider = providerOfProfileId(profileId);
        byProvider.set(provider, [...(byProvider.get(provider) ?? []), profileId]);
      }
      for (const [provider, ids] of byProvider) {
        try {
          const [, agentId] = await openclawSkillsAgentArgs();
          await logoutOpenclawAuthProfiles(provider, ids, agentId);
        } catch (err) {
          // Not the answer: what is still there is removed below, and read back.
          console.warn(`[provider-sign-out] signing ${ids.join(", ")} out failed:`, err instanceof Error ? logSafe(err.message) : err);
        }
      }
      // 2. What logout leaves behind.
      for (const configPath of openclawLeftoverPaths(rowId, await readConfigOrNull(), token)) {
        try {
          await runOpenclawConfigUnset(configPath, { uid: CLAWBOX_UID, gid: CLAWBOX_GID });
        } catch (err) {
          console.warn(`[provider-sign-out] could not unset ${configPath}:`, err instanceof Error ? logSafe(err.message) : err);
        }
      }
      await flushConfigWrites().catch(() => undefined);
    },
    async apply() {
      // The gateway, onto the change: hot-applied and confirmed, else restarted.
      if (!held || !active) return { restarting: false, refused: false };
      // The state database's old pages: compacted with the gateway stopped,
      // and the start after it is the apply. A window that could not run, or a
      // start that did not answer, falls through to the confirmation below.
      const gone = await goneSecrets();
      const state = await stateDbHolds(gone);
      const agents = await agentDbsHolding(gone);
      if (state || agents.length > 0) {
        try {
          await withOpenclawGatewayStopped(() => clearDatabases(gone, state, agents));
          return { restarting: false, refused: false };
        } catch (err) {
          console.warn("[provider-sign-out] could not compact the gateway's state database:", err instanceof Error ? logSafe(err.message) : err);
        }
      }
      const after = await readConfigOrNull();
      const hot = await awaitGatewayHotApply({
        baseline,
        configChanged: diffConfigPaths(before ?? {}, after ?? {}).length > 0,
        credentialsWritten: storeHeld,
      });
      if (hot.applied) return { restarting: false, refused: false };
      if (hot.why === "gateway-restarting") return { restarting: true, refused: false };
      console.log(`[provider-sign-out] restarting the gateway: it did not confirm the sign-out (${hot.why})`);
      try {
        await restartGatewayAnsweringEarly();
        return { restarting: true, refused: false };
      } catch (err) {
        console.error("[provider-sign-out] the gateway restart was refused:", err instanceof Error ? logSafe(err.message) : err);
        return { restarting: false, refused: true };
      }
    },
    async scrubCopies() {
      const gone = await goneSecrets();
      // The inactive half's databases: no gateway of its own runs to stop
      // (core refuses the compaction if one does, and the read-back says so).
      // Asked whatever the known values are: a fence's are not known.
      if (!active) await clearDatabases(gone, await stateDbHolds(gone), await agentDbsHolding(gone));
      const core = await coreCopies();
      // An earlier sign-out's database copies it could not verify stay
      // unverified, unless this scrub knows every value that one removed, or
      // each is proven, cell by cell, to hold none of them (never for a value
      // too short to keep a fingerprint of). While a folder cannot be listed,
      // one it may hold stays kept.
      const proving = everyEarlierValueKnown && recovered.every((value) => gone.includes(value));
      const carriedBackups = proving ? [] : carried.filter((file) => core.backups.includes(file));
      const proven = earlierUnprinted ? [] : await sqliteCopiesWithout(carriedBackups, pending);
      const unlistedKept = proving || !core.unlisted ? [] : carried.filter((file) => !core.backups.includes(file) && !core.stateDb.includes(file));
      backupsUnverified = [...carriedBackups.filter((file) => !proven.includes(file)), ...unlistedKept];
      if (gone.length === 0) return;
      const { files } = await listCopies(copiesDir, CONFIG_COPY_NAME);
      await scrubCopies(files, gone);
      await scrubCopies(core.archives, gone);
      const { unverified } = await scrubSqliteCopies(core.backups, gone);
      backupsUnverified = [...new Set([...backupsUnverified, ...unverified])];
    },
    async readBack() {
      // The readers that say when they could not read: never a success over a
      // credential that is still here, or one nobody could check.
      const left: string[] = [];
      const unread: string[] = [];
      let storeLeft = false;
      let storeUnread = stored === null || storeRead === null;
      for (const profileId of profileIds) {
        const row = readGatewayAuthProfile(profileId);
        if (row.kind === "present") storeLeft = true;
        else if (row.kind === "unreadable") storeUnread = true;
      }
      const relisted = storeProfileIds(wires);
      if (relisted === null) storeUnread = true;
      else if (relisted.length > 0) storeLeft = true;
      const gone = await goneSecrets();
      if (storeLeft && storeRead !== null) left.push("the gateway's auth store");
      else if (storeUnread || liveStoreUnread) unread.push("the gateway's auth store");
      try {
        const config = await readConfigStrict();
        // Our own leftovers, and the row's own reader: a credential this file
        // still holds in a shape the plan did not name is still a sign-in.
        if (openclawLeftoverPaths(rowId, config, token).length > 0 || credentialedProviders(config).has(rowId)) left.push("openclaw.json");
      } catch {
        unread.push("openclaw.json");
      }
      // The record lives in data/config.json: the ClawBox config store.
      if (pendingUnread) unread.push("the ClawBox config store");
      // The agents' databases that had to be compacted — for this sign-out, or
      // for an earlier one (see PENDING_KEY) — and were not.
      const core = await coreCopies();
      const agents = core.agentDbs;
      const agentsUnproven = [...new Set([...agentsDue.map((agent) => agent.db), ...agents.map((agent) => agent.db).filter((db) => carried.includes(db))])]
        .filter((db) => !agentsCompacted.has(db));
      // A removed value another live key holds inside it: a copy that holds it
      // beside that key is left, never scrubbed (that would cut the live key).
      // The live databases are not copies: their old rows are their compactions'.
      const inside = heldInside;
      const insideHolding = (files: readonly string[], values: readonly string[] = inside) => copiesHolding(files, values, holdersLive);
      const insideShort = inside.filter((value) => !canFingerprint(value));
      const looking = gone.length > 0 || inside.length > 0 || pendingUnfound.length > 0 || storeUnsearchable || carried.length > 0 || agentsUnproven.length > 0 || earlierUnprinted;
      // The removed values too short to keep a fingerprint of: searched to the
      // end here, as no retry can look for them. Set when a copy may still
      // hold one, or one too short to look for at all (see PENDING_KEY).
      const unprintable = gone.filter((value) => !canFingerprint(value));
      let unprintedLeft = false;
      if (looking) {
        const { files, unlisted } = await listCopies(copiesDir, CONFIG_COPY_NAME);
        // Place, its files, whether its folder could be listed, and whether a
        // value too short to look for may be in it unseen.
        const places: Array<[string, string[], boolean, boolean]> = [
          ["openclaw.json's backups", files, unlisted, earlierUnprinted],
          ["OpenClaw's archived auth-profiles.json", core.archives, core.unlisted, storeUnsearchable || earlierUnprinted],
          ["OpenClaw's database backups", core.backups, core.unlisted, storeUnsearchable || earlierUnprinted],
          ["OpenClaw's state database", core.stateDb, false, false],
        ];
        for (const [place, placeFiles, placeUnlisted, unseen] of places) {
          const copies = await copiesHolding(placeFiles, gone);
          const earlier = await valuesByFingerprint(placeFiles, pendingUnfound);
          // Not the live state database: it holds the live key itself, its
          // pages may split it, and its old rows are its compaction's.
          const beside = await insideHolding(placeFiles === core.stateDb ? [] : placeFiles);
          if (copies.holding.length > 0 || earlier.holding.length > 0 || beside.holding.length > 0) left.push(place);
          else if (placeUnlisted || copies.unreadable.length > 0 || earlier.unreadable.length > 0 || beside.unreadable.length > 0
            || backupsUnverified.some((file) => placeFiles.includes(file))
            || (unseen && placeFiles.length > 0)) unread.push(place);
          if (unseen && (placeUnlisted || placeFiles.length > 0)) unprintedLeft = true;
          if (insideShort.length > 0 && (placeUnlisted || beside.unreadable.length > 0
            || (beside.holding.length > 0 && (await insideHolding(beside.holding, insideShort)).holding.length > 0))) unprintedLeft = true;
          // The state database is proven by its compaction, whatever the value.
          if (unprintable.length === 0 || placeFiles === core.stateDb) continue;
          const short = copies.holding.length > 0 ? await copiesHolding(placeFiles, unprintable) : copies;
          if (short.holding.length > 0 || copies.unreadable.length > 0 || placeUnlisted
            || backupsUnverified.some((file) => placeFiles.includes(file))) unprintedLeft = true;
        }
      }
      // A value split over an overflow page is invisible to the byte scan:
      // a state database that had to be compacted and was not still holds it.
      const stateUnproven = stateDbMust(gone) && !stateCompacted;
      if (stateUnproven && !left.includes("OpenClaw's state database")) left.push("OpenClaw's state database");
      // The agents' databases: their catalog rows, their bytes, and one that had to be compacted and was not.
      if (looking) {
        const agentFiles = agents.flatMap((agent) => [agent.db, `${agent.db}-wal`]);
        const rows = agents.map((agent) => catalogRows(agent.db, gone, false));
        const bytes = await copiesHolding(agentFiles, gone);
        const earlier = await valuesByFingerprint(agentFiles, pendingUnfound);
        // Their catalog rows are found only by the value (their pages are proven by a compaction).
        const unprintedRows = unprintable.length > 0 ? agents.map((agent) => catalogRows(agent.db, unprintable, false)) : [];
        const unprintedHere = earlierUnprinted && (agents.length > 0 || core.agentDbsUnchecked);
        if (unprintedHere || unprintedRows.some((n) => n !== 0) || (unprintable.length > 0 && core.agentDbsUnchecked)) unprintedLeft = true;
        if (rows.some((n) => (n ?? 0) > 0) || bytes.holding.length > 0 || earlier.holding.length > 0
          || agentsUnproven.length > 0) left.push("OpenClaw's agent databases");
        else if (core.agentDbsUnchecked || rows.some((n) => n === null) || bytes.unreadable.length > 0 || earlier.unreadable.length > 0
          || unprintedHere) unread.push("OpenClaw's agent databases");
      }
      // What the retry must try again and name until it proves it: never a
      // success only because the live stores have forgotten the values.
      await rememberUnfinished(left.length > 0 || unread.length > 0, [...backupsUnverified, ...(stateUnproven ? [stateDbFile] : []), ...agentsUnproven], unprintedLeft);
      return { left, unread };
    },
  };
}
