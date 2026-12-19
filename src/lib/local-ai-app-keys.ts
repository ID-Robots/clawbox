/**
 * Per-app keys for the box's local AI endpoint (TASK-3509).
 *
 * Every app on the box — a server app the box starts, a web app on the
 * desktop — calls the box's local model at ONE OpenAI-style address
 * (`/setup-api/local-ai/apps/v1`, src/lib/local-ai-app-route.ts) with a key of
 * its own, so its use is counted under its name and the owner can revoke it.
 *
 * THE KEY is derived, never stored: `clawbox-app-` + an HMAC-SHA256 of the app
 * id and the record's generation, keyed with the Local AI token — the way
 * `localCodingToken` (src/lib/local-anthropic-route.ts) is. A server app gets
 * the same key at every start, and no plaintext key is on disk: the store
 * holds its SHA-256 only. The key opens the app route and nothing else — the
 * shared OpenClaw token's routes (src/lib/local-ai-token.ts) compare against
 * that token alone.
 *
 * A KEY IS ATTRIBUTION AND REVOCATION, NOT ISOLATION: every app runs as the
 * box's one user, so an app that reads another's environment or this box's
 * data folder can use another's key. What a key gives is a name on every
 * request and a switch that turns one app off.
 *
 * THE STORE is `data/local-ai-app-keys.json` (0600, written whole through a
 * temporary file and a rename, one write at a time). A store that exists and
 * cannot be read issues nothing and verifies nothing: overwriting it would
 * hand a revoked app a fresh key.
 *
 * SERVER ONLY. Nothing here logs a key or its hash.
 */

import crypto from "crypto";
import fs from "fs";
import path, { untraced } from "@/lib/runtime-path";
import { APP_ID_RE } from "@/lib/code-projects";
import { DATA_DIR } from "@/lib/config-store";
import { getLocalAiToken } from "@/lib/local-ai-token";

/** What a key is derived for: a change here retires every key handed out before. */
const APP_KEY_CONTEXT = "clawbox local ai app key v1";
export const APP_KEY_PREFIX = "clawbox-app-";
/** Where an app asks the box's local model, on the box's own origin. */
export const APP_AI_BASE_PATH = "/setup-api/local-ai/apps/v1";

const STORE_PATH = path.join(DATA_DIR, "local-ai-app-keys.json");
const STORE_VERSION = 1;

export interface AppKeyUsage {
  requests: number;
  promptTokens: number;
  completionTokens: number;
  lastUsedAt: string | null;
}

export interface AppKeyRecord {
  app: string;
  generation: number;
  /** SHA-256 of the key, hex. Never answered. */
  keyHash: string;
  createdAt: string;
  revokedAt: string | null;
  usage: AppKeyUsage;
}

/** A record as it may be shown: everything but the key's hash. */
export type AppKeyView = Omit<AppKeyRecord, "keyHash">;

export type AppKeyVerdict =
  | { ok: true; record: AppKeyView }
  | { ok: false; reason: "unknown" | "revoked" | "unavailable" };

export interface AppUsageDelta {
  requests?: number;
  promptTokens?: number;
  completionTokens?: number;
}

function deriveAppKey(app: string, generation: number): string {
  const mac = crypto
    .createHmac("sha256", getLocalAiToken())
    .update(`${APP_KEY_CONTEXT}\n${app}\n${generation}`)
    .digest("hex");
  return `${APP_KEY_PREFIX}${mac}`;
}

function hashKey(key: string): string {
  return crypto.createHash("sha256").update(key).digest("hex");
}

function view(record: AppKeyRecord): AppKeyView {
  return {
    app: record.app,
    generation: record.generation,
    createdAt: record.createdAt,
    revokedAt: record.revokedAt,
    usage: { ...record.usage },
  };
}

function count(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? Math.floor(value) : 0;
}

function isoOrNull(value: unknown): string | null {
  return typeof value === "string" && value ? value : null;
}

/** One stored record, or null for anything that is not one. */
function parseRecord(raw: unknown): AppKeyRecord | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  if (typeof r.app !== "string" || !APP_ID_RE.test(r.app)) return null;
  if (typeof r.generation !== "number" || !Number.isInteger(r.generation) || r.generation < 1) return null;
  if (typeof r.keyHash !== "string" || !/^[0-9a-f]{64}$/.test(r.keyHash)) return null;
  const usage = r.usage && typeof r.usage === "object" ? (r.usage as Record<string, unknown>) : {};
  return {
    app: r.app,
    generation: r.generation,
    keyHash: r.keyHash,
    createdAt: isoOrNull(r.createdAt) ?? new Date(0).toISOString(),
    revokedAt: isoOrNull(r.revokedAt),
    usage: {
      requests: count(usage.requests),
      promptTokens: count(usage.promptTokens),
      completionTokens: count(usage.completionTokens),
      lastUsedAt: isoOrNull(usage.lastUsedAt),
    },
  };
}

/** The records on disk; none when the file is not there. Throws when it is there and unreadable. */
async function readStore(): Promise<AppKeyRecord[]> {
  let raw: string;
  try {
    raw = await fs.promises.readFile(STORE_PATH, "utf-8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw err;
  }
  const parsed: unknown = JSON.parse(raw);
  const store = parsed && typeof parsed === "object" ? (parsed as { version?: unknown; keys?: unknown }) : undefined;
  if (store?.version !== STORE_VERSION || !Array.isArray(store.keys)) {
    throw new Error("The local AI app key store is not in a known shape.");
  }
  const records: AppKeyRecord[] = [];
  for (const entry of store.keys) {
    // A record not in a known shape could be a revocation: written back without
    // it, the store would forget it. So the whole store is unreadable.
    const record = parseRecord(entry);
    if (!record) throw new Error("The local AI app key store holds a record that is not in a known shape.");
    // One record per app: the first one wins, as it would have for every lookup.
    if (!records.some((r) => r.app === record.app)) records.push(record);
  }
  return records;
}

async function writeStore(records: AppKeyRecord[]): Promise<void> {
  await fs.promises.mkdir(path.dirname(STORE_PATH), { recursive: true });
  const tmp = untraced(`${STORE_PATH}.${process.pid}.${crypto.randomBytes(6).toString("hex")}.tmp`);
  try {
    // On disk before the rename: a power cut must not leave an empty store,
    // which would refuse every key.
    const file = await fs.promises.open(tmp, "w", 0o600);
    try {
      await file.writeFile(`${JSON.stringify({ version: STORE_VERSION, keys: records }, null, 2)}\n`);
      await file.sync();
    } finally {
      await file.close();
    }
    await fs.promises.rename(tmp, STORE_PATH);
    // And the rename itself: until the directory is synced, a power cut can
    // bring back the previous store, with a revoked key still active in it.
    // A sync that fails fails the write: it is not reported as durable.
    const dir = await fs.promises.open(path.dirname(STORE_PATH), "r");
    try {
      await dir.sync();
    } finally {
      await dir.close();
    }
  } catch (err) {
    await fs.promises.rm(tmp, { force: true }).catch(() => undefined);
    throw err;
  }
}

// One write at a time, for every copy of this module in the server process
// (each route bundle loads its own): the queue lives on globalThis.
const QUEUE = Symbol.for("clawbox.localAiAppKeys.queue");
type QueueHolder = typeof globalThis & { [QUEUE]?: Promise<unknown> };

function serialized<T>(task: () => Promise<T>): Promise<T> {
  const holder = globalThis as QueueHolder;
  const previous = holder[QUEUE] ?? Promise.resolve();
  const run = previous.then(task, task);
  holder[QUEUE] = run.catch(() => undefined);
  return run;
}

function assertAppId(app: string): void {
  if (typeof app !== "string" || !APP_ID_RE.test(app)) throw new Error("Invalid app id.");
}

/**
 * The app's key, made the first time it is asked for, or null when the owner
 * revoked it. Revocation sticks: the next start of the app gets null too. The
 * same app gets the same key every time (unless the Local AI token itself
 * changes, when the stored hash follows the new key, or `retireAppKey` moved
 * the app to its next key).
 */
export async function issueAppKey(app: string): Promise<string | null> {
  assertAppId(app);
  return serialized(async () => {
    const records = await readStore();
    let record = records.find((r) => r.app === app);
    if (record?.revokedAt) return null;
    if (!record) {
      record = {
        app,
        generation: 1,
        keyHash: "",
        createdAt: new Date().toISOString(),
        revokedAt: null,
        usage: { requests: 0, promptTokens: 0, completionTokens: 0, lastUsedAt: null },
      };
      records.push(record);
    }
    const key = deriveAppKey(app, record.generation);
    const keyHash = hashKey(key);
    if (record.keyHash !== keyHash) {
      record.keyHash = keyHash;
      await writeStore(records);
    }
    return key;
  });
}

/**
 * Whose key this is. Compared by hash in constant time against every record;
 * a store that cannot be read verifies nothing (`unavailable`).
 */
export async function verifyAppKey(presented: string | null | undefined): Promise<AppKeyVerdict> {
  if (typeof presented !== "string" || !presented) return { ok: false, reason: "unknown" };
  let records: AppKeyRecord[];
  try {
    records = await readStore();
  } catch {
    return { ok: false, reason: "unavailable" };
  }
  const presentedHash = Buffer.from(hashKey(presented), "hex");
  let match: AppKeyRecord | null = null;
  for (const record of records) {
    const stored = Buffer.from(record.keyHash, "hex");
    if (stored.byteLength === presentedHash.byteLength && crypto.timingSafeEqual(stored, presentedHash) && !match) {
      match = record;
    }
  }
  if (!match) return { ok: false, reason: "unknown" };
  if (match.revokedAt) return { ok: false, reason: "revoked" };
  // Only the key derived NOW opens the route: one made under another context
  // or Local AI token is retired, though its hash stays on record until the
  // app asks again (a server app at its next start).
  let current: Buffer;
  try {
    current = Buffer.from(hashKey(deriveAppKey(match.app, match.generation)), "hex");
  } catch {
    return { ok: false, reason: "unavailable" };
  }
  if (!crypto.timingSafeEqual(current, presentedHash)) return { ok: false, reason: "unknown" };
  return { ok: true, record: view(match) };
}

/** Add to an app's counts. An app with no record is left alone. */
export async function recordAppUsage(app: string, delta: AppUsageDelta): Promise<void> {
  assertAppId(app);
  await serialized(async () => {
    const records = await readStore();
    const record = records.find((r) => r.app === app);
    if (!record) return;
    record.usage.requests += count(delta.requests);
    record.usage.promptTokens += count(delta.promptTokens);
    record.usage.completionTokens += count(delta.completionTokens);
    record.usage.lastUsedAt = new Date().toISOString();
    await writeStore(records);
  });
}

/** Every app that has a key, oldest first. Never the key or its hash. Throws when the store cannot be read. */
export async function listAppKeys(): Promise<AppKeyView[]> {
  const records = await readStore();
  return records.map(view);
}

/** Revoke an app's key for good; the record (and its usage) stays. Null when the app has none. */
export async function revokeAppKey(app: string): Promise<AppKeyView | null> {
  assertAppId(app);
  return serialized(async () => {
    const records = await readStore();
    const record = records.find((r) => r.app === app);
    if (!record) return null;
    if (!record.revokedAt) record.revokedAt = new Date().toISOString();
    // Written even when already revoked: a revocation whose directory sync
    // failed is on disk but not yet durable, and a retry must not report it done.
    await writeStore(records);
    return view(record);
  });
}

/**
 * Retire the key the app was handed WITHOUT turning the app off, as revoking
 * would: the record moves to its next generation, so that key opens nothing
 * from now on and the app's next ask gets a new one. Its usage stays. A
 * revoked app stays revoked; an app with no record is left alone.
 */
export async function retireAppKey(app: string): Promise<void> {
  assertAppId(app);
  await serialized(async () => {
    const records = await readStore();
    const record = records.find((r) => r.app === app);
    if (!record || record.revokedAt) return;
    record.generation += 1;
    record.keyHash = hashKey(deriveAppKey(app, record.generation));
    await writeStore(records);
  });
}
