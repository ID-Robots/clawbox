/**
 * THE ANTHROPIC ACCOUNT POOL — more than one Anthropic account on one box, in
 * the owner's order, and the one that answers next.
 *
 * WHY. One Claude subscription has a five-hour session window and a weekly
 * cap. On 2026-09-18 the overnight coding queue spent account #1's window at
 * 22:27 and every run and review round failed until 22:50. With a second
 * account in the pool the run that hit the limit is moved to it and resumed in
 * place (src/lib/coding-agent.ts), and account #1 is simply the first usable
 * account again once its limit is over — preference order, never round-robin.
 * The arithmetic of that is src/lib/anthropic-limit.ts; this module is the
 * state and the credentials.
 *
 * THREE KINDS OF ACCOUNT.
 *  - `oauth`: a Claude Pro/Max account connected through the box's EXISTING
 *    Anthropic OAuth flow (`/setup-api/ai-models/oauth/start` → the owner pastes
 *    the code → `…/exchange`, which leaves the tokens in the 0600 handoff file).
 *    The pool takes the tokens from there, and from then on this box is the one
 *    holder that refreshes them: two holders refreshing one refresh token race,
 *    and the loser is signed out.
 *  - `api_key`: an Anthropic API key, pasted here or in the Coding Agent app.
 *  - `login`: the `claude` sign-in the owner made in the Terminal app. Listed so
 *    it can be ordered with the others; its credential stays Claude Code's own —
 *    never read, never copied (src/lib/claude-login.ts).
 *
 * WHERE THINGS ARE. The credentials — an OAuth token set, an API key — are in
 * the owner secret store (src/lib/project-secrets.ts), encrypted, under the
 * device scope `@anthropic-accounts` that no owner surface lists, no run is
 * injected from and no route can reach. NEVER in data/config.json, a log line,
 * a run record or a pull request. What IS in config.json, under
 * `anthropic_accounts`, is the pool's state: labels, emails, the order, which
 * account is limited until when. Nothing in that key is a secret.
 *
 * MIGRATION. A box that predates the pool had at most one Anthropic credential
 * of its own — `anthropic_api_key` in config.json, which the wrapper read — and
 * possibly the owner's `claude` sign-in. The first read of the pool moves the
 * key into the secret store as account #1 and deletes it from the config, adds
 * the sign-in after it, and records that it did so. No owner action, and a
 * migration that could not complete (no session secret yet, a store that would
 * not write) leaves the key where it was and is tried again at the next read.
 *
 * ONE ACTIVE ACCOUNT FOR THE WHOLE BOX (TASK-1260). The pool also records
 * WHICH account is in use — `activeId` — and that is the one source of truth
 * every Claude consumer re-reads: coding runs, review passes and team workers
 * (src/lib/coding-agent.ts), the OpenClaw gateway's order over the pool's
 * Claude accounts and its crons (src/lib/anthropic-gateway.ts). It is settled
 * on every read and every write (`settleActive`), so a limit, a refused
 * credential, a reset, a removal or the owner's new order all move it through
 * the same few lines; each move is handed to the listeners (`onActiveChange`)
 * once the write has landed, and src/lib/anthropic-swap.ts fans it out to the
 * consumers and records what each did as `lastSwap`.
 *
 * THE PICK. When the active account has to move, the next one is the first
 * usable one in the owner's order (`pickMode: "order"`, the default), or —
 * the owner's choice, `most-room` — the subscription whose fullest usage
 * window has the most room, an API key never ahead of a subscription
 * (src/lib/anthropic-limit.ts). Anthropic's windows are read only then, just
 * before the move or a spawn's pick, at most every ten minutes per account
 * (`readRoom`), never on a timer; the gateway learns the pick only as the
 * account its order leads with. "Return to the first account" and the
 * owner's reorder are the owner's order, whatever the pick.
 */

import crypto from "crypto";
import fs from "fs";
import path from "@/lib/runtime-path";
import { DATA_DIR, get as configGet, set as configSet } from "@/lib/config-store";
import { anthropicLoginChangedAt, anthropicLoginEmail, hasAnthropicLogin } from "@/lib/claude-login";
import { ANTHROPIC_API_KEY_CONFIG_KEY } from "@/lib/coding-provider";
import { OAUTH_PROVIDERS } from "@/lib/oauth-config";
import { processStore } from "@/lib/process-store";
import { createSerialLock, type SerialLock } from "@/lib/serial-lock";
import {
  deleteDeviceSecret,
  deviceSecretUnchangedSince,
  listDeviceSecretNames,
  readDeviceSecret,
  setDeviceSecret,
} from "@/lib/project-secrets";
import {
  ANTHROPIC_ACCOUNT_STATUSES,
  ANTHROPIC_LIMIT_KINDS,
  activeModelLimits,
  effectiveStatus,
  isUsable,
  isUsableFor,
  modelLimitedUntil,
  pickAccount,
  pickForSpawn,
  poolHealth,
  resolveActiveAccount,
  type AnthropicAccountStatus,
  type AnthropicLimitKind,
  type ModelLimit,
  type PickMode,
  type PoolHealth,
} from "@/lib/anthropic-limit";
import { fetchAnthropicUsage, usageForModel, type AnthropicUsageReading } from "@/lib/anthropic-usage";

// ── the record ──────────────────────────────────────────────────────────────

export const ANTHROPIC_ACCOUNT_KINDS = ["oauth", "api_key", "login"] as const;
export type AnthropicAccountKind = (typeof ANTHROPIC_ACCOUNT_KINDS)[number];

const LIMIT_KINDS = ANTHROPIC_LIMIT_KINDS;

export interface AnthropicAccount {
  /** Eight lowercase hex characters. Stable for the account's life; the secret's name derives from it. */
  id: string;
  /** What the owner calls it. */
  label: string;
  /** The account's handle, when the box knows it. A label, never a key. */
  email: string | null;
  kind: AnthropicAccountKind;
  /** As last recorded — read it through `effectiveStatus`, which ends a limit whose time has come. */
  status: AnthropicAccountStatus;
  /** When a `limited` account is expected back (ms since the epoch). */
  limitedUntil: number | null;
  /** Which cap it hit, for the owner's list. */
  limitKind: AnthropicLimitKind | null;
  /**
   * The limit on record was taken from Anthropic's usage reading alone
   * (TASK-2515) — one of the account's own windows read spent — and no
   * refusal has confirmed it since: a later reading that shows room lifts it.
   * Absent: none, or a refusal recorded it, and only its time (or the owner's
   * clear) ends it.
   */
  limitFromUsage?: true;
  addedAt: number;
  lastUsedAt: number | null;
  lastLimitedAt: number | null;
  /** An `oauth` account's access-token expiry — not a secret, and what the refresh is timed on. */
  expiresAt: number | null;
  /**
   * When Anthropic last refused this account's credential (TASK-1260). For the
   * `claude` sign-in it is what tells a refusal from the owner having signed in
   * again since: a credential file written after it lifts the refusal.
   */
  authFailedAt: number | null;
  /**
   * The model weeks spent on it (TASK-2141, `weekly_scoped`): runs on such a
   * model are kept off it until each one's `until`, every other use goes on —
   * `status` stays `ok` and the active account does not move. Absent: none.
   */
  modelLimits?: ModelLimit[];
}

/** Why the active account moved — said to the owner, and what decides which consumers act. */
export const SWAP_CAUSES = ["limit", "auth", "reset", "owner", "removed", "added", "renewed"] as const;
export type SwapCause = (typeof SWAP_CAUSES)[number];

/** Where the failure that moved it was seen. */
export const SWAP_SOURCES = ["coding", "chat", "cron", "owner", "box"] as const;
export type SwapSource = (typeof SWAP_SOURCES)[number];

/** The consumers a swap is fanned out to (src/lib/anthropic-swap.ts). */
export const SWAP_CONSUMERS = ["coding", "gateway", "retries"] as const;
export type SwapConsumerName = (typeof SWAP_CONSUMERS)[number];

/**
 * What one consumer did about a swap. `code` is a fixed word the owner's card
 * says in the owner's language (never free text from a process); `count` is
 * how many things it moved, resumed or retried.
 */
export interface SwapConsumerOutcome {
  status: "ok" | "skipped" | "failed" | "pending";
  code: string | null;
  count: number | null;
}

/** The most recent move of the active account, and what each consumer did about it. */
export interface SwapEvent {
  id: string;
  at: number;
  fromId: string | null;
  fromLabel: string | null;
  /** Null: no account could answer — every one limited or needing the owner. */
  toId: string | null;
  toLabel: string | null;
  cause: SwapCause;
  source: SwapSource;
  limitKind: AnthropicLimitKind | null;
  /** When the account it moved AWAY from is expected back (a limit), or null. */
  limitedUntil: number | null;
  /** With no account left: the earliest time one comes back by itself. */
  nextResetAt: number | null;
  consumers: Partial<Record<SwapConsumerName, SwapConsumerOutcome>>;
}

/**
 * Where the chat stands on the pool, as this box last left the gateway
 * (src/lib/anthropic-gateway.ts): every Claude account is a gateway profile of
 * its own, and `accountId` is the one the gateway's order LEADS with — the
 * active account, unless it is one the gateway cannot hold. `fingerprint` is a
 * truncated SHA-256 of that account's access token as put in, useless for
 * anything else. Never the token. Null: the chat does not run on the pool.
 */
export interface GatewayMirror {
  accountId: string;
  fingerprint: string;
  expiresAt: number | null;
  /** Since when the order has led with `accountId`. */
  at: number;
  /**
   * Something the last pass asked of core did not land — a token, a removal,
   * the order. The keeper tries again; until then the gateway is not counted
   * as being on the active account.
   */
  pending: boolean;
}

interface PoolFile {
  /** 2 since TASK-1260 added the active account; a file still at 1 adopts one silently. */
  version: 2;
  /** The single legacy credential has been moved in (see the header). */
  migrated: boolean;
  /** The owner took the `claude` sign-in OUT of the pool; do not put it back by itself. */
  loginDismissed: boolean;
  /** In priority order: the first usable one answers. */
  accounts: AnthropicAccount[];
  /** The account every consumer uses now; null when none can answer (or there is none). */
  activeId: string | null;
  /** The owner's preference: back to the first account in the order once it can answer again. */
  returnToPrimary: boolean;
  /** How the next account is picked when the active one has to move (src/lib/anthropic-limit.ts); `order` unless the owner chose otherwise. */
  pickMode: PickMode;
  lastSwap: SwapEvent | null;
  gateway: GatewayMirror | null;
}

/** The config-store key the pool's STATE lives under. Never a credential. */
export const ANTHROPIC_ACCOUNTS_CONFIG_KEY = "anthropic_accounts";

/** The secret-store scope every account credential is filed under. */
export const ANTHROPIC_ACCOUNTS_SCOPE = "@anthropic-accounts" as const;

/** How many accounts one box holds. Enough for a household; a bound on a list the owner scrolls. */
export const MAX_ANTHROPIC_ACCOUNTS = 8;

export const MAX_ACCOUNT_LABEL_CHARS = 60;

const ID_RE = /^[0-9a-f]{8}$/;

function secretName(id: string): string {
  return `ACCOUNT_${id.toUpperCase()}`;
}

function newId(taken: readonly AnthropicAccount[]): string {
  for (;;) {
    const id = crypto.randomBytes(4).toString("hex");
    if (!taken.some((a) => a.id === id)) return id;
  }
}

function cleanLabel(raw: unknown, fallback: string): string {
  // Control characters out (a label is drawn in the owner's list and said in a
  // chat notice), runs of whitespace folded, then bounded.
  const text = typeof raw === "string" ? raw.replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim() : "";
  return (text || fallback).slice(0, MAX_ACCOUNT_LABEL_CHARS);
}

function cleanEmail(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const email = raw.trim();
  return email.length > 3 && email.length <= 254 && /^[^\s@]+@[^\s@]+$/.test(email) ? email : null;
}

/** One Claude account, however the sign-in happened to case its email. */
function sameEmail(a: string | null, b: string | null): boolean {
  return a !== null && b !== null && a.toLowerCase() === b.toLowerCase();
}

const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);

/** One account off disk, or null — a hand-edited row the pool cannot trust is dropped, not guessed at. */
function normalizeAccount(raw: unknown): AnthropicAccount | null {
  if (typeof raw !== "object" || raw === null) return null;
  const v = raw as Record<string, unknown>;
  if (typeof v.id !== "string" || !ID_RE.test(v.id)) return null;
  if (!(ANTHROPIC_ACCOUNT_KINDS as readonly unknown[]).includes(v.kind)) return null;
  const status = (ANTHROPIC_ACCOUNT_STATUSES as readonly unknown[]).includes(v.status) ? (v.status as AnthropicAccountStatus) : "ok";
  const limitedUntil = num(v.limitedUntil);
  const modelLimits = normalizeModelLimits(v.modelLimits);
  return {
    id: v.id,
    label: cleanLabel(v.label, "Anthropic account"),
    email: cleanEmail(v.email),
    kind: v.kind as AnthropicAccountKind,
    // A limit with no time on it could never end by itself; read it as over.
    status: status === "limited" && limitedUntil === null ? "ok" : status,
    limitedUntil: status === "limited" ? limitedUntil : null,
    limitKind: (LIMIT_KINDS as readonly unknown[]).includes(v.limitKind) ? (v.limitKind as AnthropicLimitKind) : null,
    ...(status === "limited" && limitedUntil !== null && v.limitFromUsage === true ? { limitFromUsage: true as const } : {}),
    addedAt: num(v.addedAt) ?? 0,
    lastUsedAt: num(v.lastUsedAt),
    lastLimitedAt: num(v.lastLimitedAt),
    expiresAt: num(v.expiresAt),
    authFailedAt: num(v.authFailedAt),
    ...(modelLimits.length > 0 ? { modelLimits } : {}),
  };
}

const FAMILY_RE = /^[a-z][a-z0-9]{2,30}$/;

/** The model weeks off disk: one per family, each with its end; anything else is dropped. */
function normalizeModelLimits(raw: unknown): ModelLimit[] {
  if (!Array.isArray(raw)) return [];
  const out: ModelLimit[] = [];
  for (const entry of raw.slice(0, 16)) {
    if (typeof entry !== "object" || entry === null) continue;
    const v = entry as Record<string, unknown>;
    const until = num(v.until);
    if (typeof v.family !== "string" || !FAMILY_RE.test(v.family) || until === null || out.some((l) => l.family === v.family)) continue;
    out.push({ family: v.family, name: cleanLabel(v.name, v.family), until, ...(v.fromUsage === true ? { fromUsage: true as const } : {}) });
  }
  return out;
}

const str = (v: unknown): string | null => (typeof v === "string" && v ? v : null);

function normalizeOutcome(raw: unknown): SwapConsumerOutcome | null {
  if (typeof raw !== "object" || raw === null) return null;
  const v = raw as Record<string, unknown>;
  if (v.status !== "ok" && v.status !== "skipped" && v.status !== "failed" && v.status !== "pending") return null;
  const code = typeof v.code === "string" && /^[a-z_]{1,40}$/.test(v.code) ? v.code : null;
  const count = typeof v.count === "number" && Number.isInteger(v.count) && v.count >= 0 ? v.count : null;
  return { status: v.status, code, count };
}

/** The last swap off disk, or null — a hand-edited one the card cannot trust is dropped. */
function normalizeSwapEvent(raw: unknown): SwapEvent | null {
  if (typeof raw !== "object" || raw === null) return null;
  const v = raw as Record<string, unknown>;
  const at = num(v.at);
  if (at === null || !(SWAP_CAUSES as readonly unknown[]).includes(v.cause)) return null;
  const consumers: SwapEvent["consumers"] = {};
  const rawConsumers = (typeof v.consumers === "object" && v.consumers !== null ? v.consumers : {}) as Record<string, unknown>;
  for (const name of SWAP_CONSUMERS) {
    const outcome = normalizeOutcome(rawConsumers[name]);
    if (outcome) consumers[name] = outcome;
  }
  const id = (x: unknown) => (typeof x === "string" && ID_RE.test(x) ? x : null);
  return {
    id: typeof v.id === "string" && /^[0-9a-f]{12}$/.test(v.id) ? v.id : crypto.randomBytes(6).toString("hex"),
    at,
    fromId: id(v.fromId),
    fromLabel: str(v.fromLabel) ? cleanLabel(v.fromLabel, "Anthropic account") : null,
    toId: id(v.toId),
    toLabel: str(v.toLabel) ? cleanLabel(v.toLabel, "Anthropic account") : null,
    cause: v.cause as SwapCause,
    source: (SWAP_SOURCES as readonly unknown[]).includes(v.source) ? (v.source as SwapSource) : "box",
    limitKind: (LIMIT_KINDS as readonly unknown[]).includes(v.limitKind) ? (v.limitKind as AnthropicLimitKind) : null,
    limitedUntil: num(v.limitedUntil),
    nextResetAt: num(v.nextResetAt),
    consumers,
  };
}

function normalizeMirror(raw: unknown): GatewayMirror | null {
  if (typeof raw !== "object" || raw === null) return null;
  const v = raw as Record<string, unknown>;
  if (typeof v.accountId !== "string" || !ID_RE.test(v.accountId)) return null;
  if (typeof v.fingerprint !== "string" || !/^[0-9a-f]{16}$/.test(v.fingerprint)) return null;
  return { accountId: v.accountId, fingerprint: v.fingerprint, expiresAt: num(v.expiresAt), at: num(v.at) ?? 0, pending: v.pending === true };
}

function normalizePool(raw: unknown): PoolFile {
  const v = (typeof raw === "object" && raw !== null ? raw : {}) as Record<string, unknown>;
  const seen = new Set<string>();
  const accounts: AnthropicAccount[] = [];
  for (const entry of Array.isArray(v.accounts) ? v.accounts : []) {
    const account = normalizeAccount(entry);
    if (!account || seen.has(account.id)) continue;
    seen.add(account.id);
    accounts.push(account);
    if (accounts.length >= MAX_ANTHROPIC_ACCOUNTS) break;
  }
  const activeId = typeof v.activeId === "string" && seen.has(v.activeId) ? v.activeId : null;
  const gateway = normalizeMirror(v.gateway);
  return {
    version: 2,
    migrated: v.migrated === true,
    loginDismissed: v.loginDismissed === true,
    accounts,
    activeId,
    returnToPrimary: v.returnToPrimary === true,
    pickMode: v.pickMode === "most-room" ? "most-room" : "order",
    lastSwap: normalizeSwapEvent(v.lastSwap),
    // A mirror of an account that is no longer on the list is no mirror at all.
    gateway: gateway && seen.has(gateway.accountId) ? gateway : null,
  };
}

/** A pool written before TASK-1260 has no active account on record: it adopts one without calling it a swap. */
function isLegacyPool(raw: unknown): boolean {
  return typeof raw !== "object" || raw === null || (raw as Record<string, unknown>).version !== 2;
}

// ── errors ──────────────────────────────────────────────────────────────────

export type AnthropicAccountRefusal =
  | "not_found"
  | "invalid"
  | "full"
  | "duplicate"
  | "wrong_account"
  | "store_unavailable";

export class AnthropicAccountError extends Error {
  /**
   * `details`: the facts a refusal's message is built from (emails, a label),
   * so the owner's card can say it in the owner's language rather than show
   * the English `message`. Labels and emails only — never a credential.
   */
  constructor(readonly code: AnthropicAccountRefusal, message: string, readonly details?: Readonly<Record<string, string>>) {
    super(message);
    this.name = "AnthropicAccountError";
  }
}

// ── the state, serialised ───────────────────────────────────────────────────

/**
 * What moved the active account, handed to every `onActiveChange` listener
 * once the write that moved it has landed. Labels are taken at the moment of
 * the move, so a removed account can still be named.
 */
export interface ActiveChange {
  fromId: string | null;
  fromLabel: string | null;
  toId: string | null;
  toLabel: string | null;
  cause: SwapCause;
  source: SwapSource;
  /** The coding run whose failure moved it, when one did. */
  runId: string | null;
  limitKind: AnthropicLimitKind | null;
  /** When the account it moved away from is back (a limit). */
  limitedUntil: number | null;
  health: PoolHealth;
  at: number;
}

/** What a mutation knows about why it might move the active account. */
interface ChangeContext {
  source?: SwapSource;
  runId?: string | null;
  limitKind?: AnthropicLimitKind | null;
  limitedUntil?: number | null;
  /** The label of an account the mutation took off the list. */
  fromLabel?: string | null;
  /** What the mutation turned out to be, when that is only known inside it. */
  cause?: SwapCause;
  /** The work found nothing to change (a usage reading that agrees with the record): no settle, no write. */
  unchanged?: boolean;
}

/**
 * Everything this module keeps between calls, ONE per process.
 *
 * Next compiles the boot hook and the routes as two copies of this file inside
 * one web server (src/lib/process-store.ts). As plain module state, each copy
 * had its own write chain over the one config key, its own per-account refresh
 * lock — two copies could spend one single-use refresh token between them —
 * and its own reset timer, with the runner's listener on only one of them. So
 * the state lives in the process store, keyed by the data folder it caches.
 */
interface PoolRuntime {
  /**
   * The last pool this process read or wrote. The runner's settle path is
   * synchronous and has to know, in the same tick, whether ANOTHER account can
   * take a run over — this is that answer. Every read and every write
   * refreshes it; nothing but this module assigns it.
   */
  snapshot: PoolFile | null;
  /** Every change runs after the previous one: a read-modify-write of one config key, reachable from two tabs and the runner. */
  chain: Promise<unknown>;
  credentialLocks: Map<string, SerialLock>;
  /** Per account, the refused-credential probe in flight — every caller awaits the one (probeAccountCredential). */
  probes: Map<string, CredentialProbeInFlight>;
  wakeListeners: Set<() => void>;
  changeListeners: Set<(change: ActiveChange) => void>;
  wakeTimer: ReturnType<typeof setTimeout> | null;
  wakeAt: number | null;
  /**
   * Per account, Anthropic's last answer about its usage windows and when it
   * was taken (readRoom, readAccountUsage); `reading` null: no answer.
   * `askedAt`: the last ask, answered or not — what the next ask waits on.
   */
  room: Map<string, { reading: AnthropicUsageReading | null; at: number; askedAt?: number }>;
  /** Per account (and `:quiet` for one that does not record), the usage ask in flight (readAccountUsage): every like caller meanwhile awaits that one. */
  usageAsks: Map<string, Promise<AnthropicUsageReading | null>>;
  /** The last readRoom pass: each waits for the one before it. */
  roomRead: Promise<void>;
}

function runtime(): PoolRuntime {
  return processStore<PoolRuntime>(`anthropic-accounts:${DATA_DIR}`, () => ({
    snapshot: null,
    chain: Promise.resolve(),
    credentialLocks: new Map(),
    probes: new Map(),
    wakeListeners: new Set(),
    changeListeners: new Set(),
    wakeTimer: null,
    wakeAt: null,
    room: new Map(),
    roomRead: Promise.resolve(),
    usageAsks: new Map(),
  }));
}

function serialised<T>(work: () => Promise<T>): Promise<T> {
  const state = runtime();
  const next = state.chain.then(work, work);
  state.chain = next.then(() => undefined, () => undefined);
  return next;
}

async function writePool(file: PoolFile): Promise<void> {
  await configSet(ANTHROPIC_ACCOUNTS_CONFIG_KEY, file);
  runtime().snapshot = file;
  armWake(file);
}

/**
 * Move the active account if it has to move, and say how. The ONE place
 * `activeId` changes (besides the silent adoption of a pre-TASK-1260 pool).
 *
 * Sticky unless the owner prefers the first account (`returnToPrimary`) or has
 * just put a different one first (`reselect`) — see `resolveActiveAccount`.
 * An active account that is no longer on the list is a removal, whatever the
 * caller said.
 */
function settleActive(file: PoolFile, now: number, fallbackCause: SwapCause, ctx: ChangeContext = {}, reselect = false): ActiveChange | null {
  const cause = ctx.cause ?? fallbackCause;
  const previous = file.activeId;
  const stillListed = previous !== null && file.accounts.some((a) => a.id === previous);
  const next = resolveActiveAccount(file.accounts, stillListed ? previous : null, now, {
    returnToPrimary: file.returnToPrimary,
    reselect,
    mode: file.pickMode,
    fullness: roomNow(now),
  })?.id ?? null;
  if (next === previous) return null;
  file.activeId = next;
  const labelOf = (id: string | null) => (id ? file.accounts.find((a) => a.id === id)?.label ?? null : null);
  return {
    fromId: previous,
    fromLabel: labelOf(previous) ?? ctx.fromLabel ?? null,
    toId: next,
    toLabel: labelOf(next),
    cause: previous !== null && !stillListed ? "removed" : cause,
    source: ctx.source ?? (cause === "owner" || cause === "removed" || cause === "added" || cause === "renewed" ? "owner" : "box"),
    runId: ctx.runId ?? null,
    limitKind: ctx.limitKind ?? null,
    limitedUntil: ctx.limitedUntil ?? null,
    health: poolHealth(file.accounts, now),
    at: now,
  };
}

/** Hand the moves to the listeners — after the write, outside the chain, never awaited. */
function emit(change: ActiveChange | null): void {
  if (!change) return;
  const listeners = [...runtime().changeListeners];
  if (listeners.length === 0) return;
  queueMicrotask(() => {
    for (const listener of listeners) {
      try {
        listener({ ...change, health: { ...change.health } });
      } catch (err) {
        console.error("[anthropic-accounts] an active-account listener failed:", err instanceof Error ? err.message : err);
      }
    }
  });
}

/**
 * Keep the `claude` sign-in's row in step with the files: added when it
 * appears (unless the owner took it out), `expired` when it is gone, back to
 * `ok` when it returns — and a sign-in Anthropic REFUSED (TASK-1260) back to
 * `ok` only once the credential file has been written since, which is the
 * owner signing in again. Answers whether anything changed.
 */
function syncLogin(file: PoolFile, now: number): boolean {
  const present = hasAnthropicLogin();
  const email = present ? anthropicLoginEmail() : null;
  const row = file.accounts.find((a) => a.kind === "login");
  if (!row) {
    if (!present || file.loginDismissed || file.accounts.length >= MAX_ANTHROPIC_ACCOUNTS) return false;
    file.accounts.push(blankAccount(newId(file.accounts), "login", "Claude Code sign-in", email, now));
    return true;
  }
  let changed = false;
  if (!present && row.status === "ok") {
    row.status = "expired";
    changed = true;
  } else if (present && row.status === "expired") {
    row.status = "ok";
    changed = true;
  } else if (present && row.status === "revoked") {
    const writtenAt = anthropicLoginChangedAt();
    if (writtenAt !== null && row.authFailedAt === null) {
      // A refusal with no time on it (a hand-edited pool): the file as it is
      // now is the one that was refused, and only a later write lifts it.
      row.authFailedAt = Math.ceil(writtenAt);
      changed = true;
    } else if (writtenAt !== null && row.authFailedAt !== null && writtenAt > row.authFailedAt) {
      row.status = "ok";
      row.authFailedAt = null;
      changed = true;
    }
  }
  if (present && email && row.email !== email) {
    row.email = email;
    changed = true;
  }
  return changed;
}

/**
 * The one-time move of the single legacy credential into account #1.
 *
 * The key is written to the secret store FIRST and taken out of config.json
 * LAST, after the pool that names it has landed: a failure anywhere in between
 * leaves the key where the wrapper can still read it, and the next read tries
 * again. Throws (and so leaves `migrated` false) when the store cannot take it.
 */
async function migrateLegacy(file: PoolFile, now: number): Promise<string | null> {
  const raw = await configGet(ANTHROPIC_API_KEY_CONFIG_KEY);
  const key = typeof raw === "string" ? raw.trim() : "";
  if (!key) return null;
  const id = newId(file.accounts);
  await setDeviceSecret({ scope: ANTHROPIC_ACCOUNTS_SCOPE, name: secretName(id), value: key });
  file.accounts.unshift(blankAccount(id, "api_key", "API key", null, now));
  return id;
}

/**
 * Read the pool, migrating and syncing the sign-in as needed, and settle the
 * active account against the clock — a limit that has run out is how the box
 * leaves "every account limited" (or, with `returnToPrimary`, goes back to #1).
 * Inside the chain; the move, if any, is emitted once it is on disk.
 */
async function loadLocked(): Promise<PoolFile> {
  const now = Date.now();
  const raw = await configGet(ANTHROPIC_ACCOUNTS_CONFIG_KEY);
  const file = normalizePool(raw);
  let dirty = false;
  let migratedKey = false;
  if (!file.migrated) {
    try {
      migratedKey = (await migrateLegacy(file, now)) !== null;
      file.migrated = true;
      dirty = true;
    } catch (err) {
      console.error("[anthropic-accounts] could not move the stored API key into the secret store yet:", err instanceof Error ? err.message : err);
    }
  }
  const hadNone = file.activeId === null && file.accounts.length === 0;
  if (syncLogin(file, now)) dirty = true;
  let change: ActiveChange | null = null;
  if (isLegacyPool(raw)) {
    // A pool from before the active account existed: the account it would have
    // used is simply the one in use. Not a swap — nothing moved.
    file.activeId = resolveActiveAccount(file.accounts, null, now, { returnToPrimary: file.returnToPrimary })?.id ?? null;
    dirty = true;
  } else {
    change = settleActive(file, now, hadNone ? "added" : "reset");
    if (change) dirty = true;
  }
  if (dirty) await writePool(file);
  else {
    runtime().snapshot = file;
    armWake(file);
  }
  // Out of config.json only once the pool that names it is on disk.
  if (migratedKey) {
    await configSet(ANTHROPIC_API_KEY_CONFIG_KEY, undefined);
    console.error("[anthropic-accounts] moved the stored Anthropic API key into the secret store as account #1");
  }
  emit(change);
  return file;
}

interface MutateOptions {
  /** Why this change might move the active account. */
  cause?: SwapCause;
  /** The owner changed the order: the first usable account is the one they mean. */
  reselect?: boolean;
}

/**
 * One change to the pool, after every earlier one. `work` may fill `ctx` with
 * what it learned (the limit's end, the run that hit it) for the move it may
 * cause; the move is settled after `work`, written with it, and emitted once
 * the write has landed.
 */
async function mutate<T>(work: (file: PoolFile, now: number, ctx: ChangeContext) => Promise<T> | T, opts: MutateOptions = {}): Promise<T> {
  const moved: { change: ActiveChange | null } = { change: null };
  const result = await serialised(async () => {
    const file = await loadLocked();
    const ctx: ChangeContext = {};
    const out = await work(file, Date.now(), ctx);
    if (ctx.unchanged) return out;
    moved.change = settleActive(file, Date.now(), opts.cause ?? "reset", ctx, opts.reselect === true);
    await writePool(file);
    return out;
  });
  emit(moved.change);
  return result;
}

/** The pool, in priority order. Copies — changing them changes nothing. */
export async function readAccounts(): Promise<AnthropicAccount[]> {
  const file = await serialised(loadLocked);
  return file.accounts.map((a) => ({ ...a }));
}

/** The last pool this process saw, without touching the disk. Null before the first read. */
export function accountsSnapshot(): AnthropicAccount[] | null {
  const { snapshot } = runtime();
  return snapshot ? snapshot.accounts.map((a) => ({ ...a })) : null;
}

/** The whole state the swap and the owner's card need, as copies. Never a credential. */
export interface PoolState {
  accounts: AnthropicAccount[];
  activeId: string | null;
  returnToPrimary: boolean;
  pickMode: PickMode;
  lastSwap: SwapEvent | null;
  gateway: GatewayMirror | null;
  health: PoolHealth;
}

function stateOf(file: PoolFile, now: number): PoolState {
  return {
    accounts: file.accounts.map((a) => ({ ...a })),
    activeId: file.activeId,
    returnToPrimary: file.returnToPrimary,
    pickMode: file.pickMode,
    lastSwap: file.lastSwap ? { ...file.lastSwap, consumers: { ...file.lastSwap.consumers } } : null,
    gateway: file.gateway ? { ...file.gateway } : null,
    health: poolHealth(file.accounts, now),
  };
}

export async function readPoolState(): Promise<PoolState> {
  const file = await serialised(loadLocked);
  return stateOf(file, Date.now());
}

/** The active account as this process last saw it, synchronously. Null before the first read or when none can answer. */
export function activeAccountSnapshot(): AnthropicAccount | null {
  const { snapshot } = runtime();
  const active = snapshot?.activeId ? snapshot.accounts.find((a) => a.id === snapshot.activeId) : undefined;
  return active ? { ...active } : null;
}

/**
 * Be told every time the active account moves (src/lib/anthropic-swap.ts is
 * the one listener that matters). Called after the write, outside the pool's
 * chain; a listener may read and write the pool again.
 */
export function onActiveChange(listener: (change: ActiveChange) => void): () => void {
  const listeners = runtime().changeListeners;
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function find(file: PoolFile, id: unknown): AnthropicAccount {
  const account = typeof id === "string" ? file.accounts.find((a) => a.id === id) : undefined;
  if (!account) throw new AnthropicAccountError("not_found", "There is no Anthropic account with that id on this ClawBox.");
  return account;
}

// ── the owner's changes ─────────────────────────────────────────────────────

export interface OAuthTokens {
  access: string;
  refresh: string | null;
  /** ms since the epoch, or null when the exchange did not say. */
  expires: number | null;
}

function oauthSecret(tokens: OAuthTokens): string {
  return JSON.stringify({ access: tokens.access, refresh: tokens.refresh, expires: tokens.expires });
}

function parseOAuthSecret(value: string): OAuthTokens | null {
  try {
    const v = JSON.parse(value) as Record<string, unknown>;
    if (typeof v.access !== "string" || !v.access) return null;
    return {
      access: v.access,
      refresh: typeof v.refresh === "string" && v.refresh ? v.refresh : null,
      expires: num(v.expires),
    };
  } catch {
    return null;
  }
}

async function storeCredential(id: string, value: string): Promise<void> {
  try {
    await setDeviceSecret({ scope: ANTHROPIC_ACCOUNTS_SCOPE, name: secretName(id), value });
  } catch (err) {
    throw new AnthropicAccountError("store_unavailable", `This ClawBox could not save the account in its secret store: ${err instanceof Error ? err.message : String(err)}`);
  }
}

function requireRoom(file: PoolFile): void {
  if (file.accounts.length >= MAX_ANTHROPIC_ACCOUNTS) {
    throw new AnthropicAccountError("full", `This ClawBox keeps at most ${MAX_ANTHROPIC_ACCOUNTS} Anthropic accounts. Remove one first.`);
  }
}

function blankAccount(id: string, kind: AnthropicAccountKind, label: string, email: string | null, now: number): AnthropicAccount {
  return {
    id,
    label,
    email,
    kind,
    status: "ok",
    limitedUntil: null,
    limitKind: null,
    addedAt: now,
    lastUsedAt: null,
    lastLimitedAt: null,
    expiresAt: null,
    authFailedAt: null,
  };
}

/**
 * Add a Claude account connected through the OAuth flow — at the END of the
 * order, so connecting a spare never moves the owner's preferred account.
 *
 * The same email twice is not a second account: it is the owner signing the
 * first one in again (a revoked grant, say), so its credential is replaced and
 * its place in the order is kept.
 */
export async function addOAuthAccount(input: { label?: unknown; email?: unknown; tokens: OAuthTokens }): Promise<AnthropicAccount> {
  if (typeof input.tokens?.access !== "string" || !input.tokens.access.trim()) {
    throw new AnthropicAccountError("invalid", "The sign-in did not return a token. Start it again.");
  }
  const email = cleanEmail(input.email);
  return mutate(async (file, now, ctx) => {
    const same = email ? file.accounts.find((a) => a.kind === "oauth" && sameEmail(a.email, email)) : undefined;
    ctx.cause = same ? "renewed" : "added";
    if (same) {
      await storeCredential(same.id, oauthSecret(input.tokens));
      same.expiresAt = input.tokens.expires;
      if (same.status === "expired" || same.status === "revoked") same.status = "ok";
      same.authFailedAt = null;
      if (typeof input.label === "string" && input.label.trim()) same.label = cleanLabel(input.label, same.label);
      return { ...same };
    }
    requireRoom(file);
    const id = newId(file.accounts);
    await storeCredential(id, oauthSecret(input.tokens));
    const account = blankAccount(id, "oauth", cleanLabel(input.label, email ?? `Claude account ${file.accounts.length + 1}`), email, now);
    account.expiresAt = input.tokens.expires;
    file.accounts.push(account);
    return { ...account };
  });
}

/** Add an API-key account at the end of the order. The shape is the caller's to check (`looksLikeAnthropicKey`). */
export async function addApiKeyAccount(input: { label?: unknown; key: string; first?: boolean }): Promise<AnthropicAccount> {
  return mutate(async (file, now) => {
    requireRoom(file);
    const id = newId(file.accounts);
    await storeCredential(id, input.key.trim());
    const account = blankAccount(id, "api_key", cleanLabel(input.label, "API key"), null, now);
    if (input.first) file.accounts.unshift(account);
    else file.accounts.push(account);
    return { ...account };
  }, { cause: "added" });
}

/**
 * New credential, same account: the owner re-authenticated (OAuth) or pasted a
 * rotated key. Its place in the order and its limit stay — a limit belongs to
 * the ACCOUNT, and signing in again does not lift it.
 *
 * "Same account" is checked, not assumed, for a sign-in: the caller only names
 * the ROW, and the sign-in is what says whose tokens these are. One for another
 * Claude account (the browser was signed in as someone else) is refused —
 * `wrong_account` against the row's own email, `duplicate` when it is another
 * row's. Filing it here would turn "Work" into a second copy of "Personal",
 * and a limited run would then "switch" onto the subscription that just ran
 * out. Nothing is stored on a refusal.
 */
export async function replaceCredential(id: unknown, credential: { kind: "oauth"; tokens: OAuthTokens; email?: unknown } | { kind: "api_key"; key: string }): Promise<AnthropicAccount> {
  return mutate(async (file) => {
    const account = find(file, id);
    if (account.kind !== credential.kind) {
      throw new AnthropicAccountError("invalid", account.kind === "login"
        ? "The Claude Code sign-in is renewed in the Terminal app (`claude`), not here."
        : "That account was connected another way; re-authenticate it the same way it was added.");
    }
    if (credential.kind === "oauth") {
      const email = cleanEmail(credential.email);
      if (email && account.email && !sameEmail(email, account.email)) {
        throw new AnthropicAccountError(
          "wrong_account",
          `That sign-in is ${email}, not ${account.email}. Sign in as ${account.email} to renew "${account.label}", or connect ${email} as an account of its own.`,
          { signedIn: email, expected: account.email, label: account.label },
        );
      }
      const twin = email ? file.accounts.find((a) => a.id !== account.id && a.kind === "oauth" && sameEmail(a.email, email)) : undefined;
      if (email && twin) {
        throw new AnthropicAccountError(
          "duplicate",
          `That sign-in is ${email}, which is already on the list as "${twin.label}".`,
          { signedIn: email, label: twin.label },
        );
      }
      await storeCredential(account.id, oauthSecret(credential.tokens));
      account.expiresAt = credential.tokens.expires;
      if (email) account.email = email;
    } else {
      await storeCredential(account.id, credential.key.trim());
    }
    if (account.status === "expired" || account.status === "revoked") account.status = "ok";
    account.authFailedAt = null;
    return { ...account };
  }, { cause: "renewed" });
}

/** Take an account out of the pool, and its credential out of the store. A `claude` sign-in is only UNLISTED: it is not this box's to end. */
export async function removeAccount(id: unknown): Promise<void> {
  await mutate(async (file, _now, ctx) => {
    const account = find(file, id);
    ctx.fromLabel = account.label;
    file.accounts = file.accounts.filter((a) => a.id !== account.id);
    if (account.kind === "login") file.loginDismissed = true;
    await deleteDeviceSecret({ scope: ANTHROPIC_ACCOUNTS_SCOPE, name: secretName(account.id) }).catch((err: unknown) => {
      // The row is already off the list, and the sweep below takes an orphan
      // at the next removal; said rather than swallowed.
      console.error("[anthropic-accounts] could not delete a removed account's credential:", err instanceof Error ? err.message : err);
    });
  }, { cause: "removed" });
  void sweepOrphanCredentials();
}

/** Put the `claude` sign-in back on the list after the owner took it off. */
export async function relistLogin(): Promise<AnthropicAccount> {
  return mutate((file, now) => {
    const existing = file.accounts.find((a) => a.kind === "login");
    if (existing) return { ...existing };
    if (!hasAnthropicLogin()) {
      throw new AnthropicAccountError("invalid", "There is no Claude Code sign-in on this ClawBox. Sign in with `claude` in the Terminal app first.");
    }
    requireRoom(file);
    file.loginDismissed = false;
    syncLogin(file, now);
    const row = file.accounts.find((a) => a.kind === "login");
    if (!row) throw new AnthropicAccountError("invalid", "The Claude Code sign-in could not be added.");
    return { ...row };
  }, { cause: "added" });
}

/**
 * The owner's new order: every id exactly once. The order is also the owner's
 * word on WHICH account to use (TASK-1260): the first usable one in the new
 * order becomes the active one — moving an account to the top is how the
 * owner switches to it by hand.
 */
export async function reorderAccounts(ids: unknown): Promise<AnthropicAccount[]> {
  return mutate((file) => {
    if (!Array.isArray(ids) || ids.length !== file.accounts.length || new Set(ids).size !== ids.length) {
      throw new AnthropicAccountError("invalid", "The new order must name every account exactly once.");
    }
    file.accounts = ids.map((id) => find(file, id));
    return file.accounts.map((a) => ({ ...a }));
  }, { cause: "owner", reselect: true });
}

export async function renameAccount(id: unknown, label: unknown): Promise<AnthropicAccount> {
  return mutate((file) => {
    const account = find(file, id);
    account.label = cleanLabel(label, account.label);
    return { ...account };
  });
}

// ── limits ──────────────────────────────────────────────────────────────────

export interface LimitRecorded {
  account: AnthropicAccount;
  /** False when the account was already known to be limited — nothing new to tell anyone. */
  newlyLimited: boolean;
  /** True when this limit is the one that left no account able to answer. */
  becameAllLimited: boolean;
  health: PoolHealth;
}

/**
 * Record that an account hit its cap and is expected back at `until`.
 *
 * A later `until` than the one on record wins (a weekly cap reported after a
 * session one); an earlier one does not shorten a limit the box already knows
 * about, because the account that refused is the evidence and it refused now.
 */
/** Who saw the failure a mark records: the swap's event says where it came from. */
export interface FailureContext {
  source?: SwapSource;
  runId?: string | null;
}

export async function markLimited(id: unknown, until: number, kind: AnthropicLimitKind, context: FailureContext = {}): Promise<LimitRecorded> {
  if (typeof id === "string") await readRoom(new Set([id]));
  return mutate((file, now, ctx) => {
    const before = poolHealth(file.accounts, now);
    const account = find(file, id);
    const wasLimited = setLimited(account, until, kind, now, false);
    ctx.source = context.source ?? "box";
    ctx.runId = context.runId ?? null;
    ctx.limitKind = kind;
    ctx.limitedUntil = account.limitedUntil;
    const after = poolHealth(file.accounts, now);
    return { account: { ...account }, newlyLimited: !wasLimited, becameAllLimited: !before.allLimited && after.allLimited, health: after };
  }, { cause: "limit" });
}

/**
 * markLimited's write, and a usage reading's (TASK-2515): the account is
 * `limited` until `until`. A refusal's limit only ever grows — the account
 * that refused is the evidence — and wins over a reading's (`fromUsage`
 * false drops the mark). A limit only a reading set follows the readings: the
 * next one's reset replaces it, as the next one's room lifts it
 * (recordUsageReading). Answers whether the account was limited before.
 */
function setLimited(account: AnthropicAccount, until: number, kind: AnthropicLimitKind, now: number, fromUsage: boolean): boolean {
  const wasLimited = effectiveStatus(account, now) === "limited";
  const followsReading = fromUsage && (!wasLimited || account.limitFromUsage === true);
  account.status = "limited";
  account.limitedUntil = wasLimited && account.limitedUntil !== null && !followsReading ? Math.max(account.limitedUntil, until) : until;
  account.limitKind = kind;
  // A reading that only moves a running limit's end is not a new limit.
  if (!fromUsage || !wasLimited) account.lastLimitedAt = now;
  if (followsReading) account.limitFromUsage = true;
  else delete account.limitFromUsage;
  return wasLimited;
}

/**
 * Record that one MODEL's own week is spent on an account (TASK-2141,
 * Anthropic's `weekly_scoped` meter), until `until`. Runs on that model are
 * kept off the account (pickForSpawn with the run's model); the account stays
 * `ok` for every other model and for the gateway, so the active account does
 * not move and no swap is announced. A later `until` wins, as in markLimited.
 */
export async function markModelLimited(id: unknown, week: { family: string; name: string }, until: number, context: FailureContext = {}): Promise<LimitRecorded> {
  return mutate((file, now) => {
    const account = find(file, id);
    const family = FAMILY_RE.test(week.family) ? week.family : null;
    if (!family) throw new AnthropicAccountError("invalid", "That is not a model this box can tell apart.");
    const running = activeModelLimits(account, now);
    const same = running.find((l) => l.family === family);
    // A refusal: no `fromUsage` — a week a reading set is confirmed, and only its time ends it now.
    const next: ModelLimit = { family, name: cleanLabel(week.name, family), until: same ? Math.max(same.until, until) : until };
    account.modelLimits = [...running.filter((l) => l.family !== family), next];
    account.lastLimitedAt = now;
    console.error(`[anthropic-accounts] account ${account.id}: the ${family} week is spent until ${new Date(next.until).toISOString()}${context.runId ? ` (run ${context.runId})` : ""}; other models keep the account`);
    const health = poolHealth(file.accounts, now);
    return { account: { ...account, modelLimits: [...account.modelLimits] }, newlyLimited: !same, becameAllLimited: false, health };
  });
}

/** Take a recorded limit back (the owner knows better, or a test is over) — the model weeks with it. */
export async function clearLimit(id: unknown): Promise<AnthropicAccount> {
  return mutate((file) => {
    const account = find(file, id);
    if (account.status === "limited") account.status = "ok";
    account.limitedUntil = null;
    account.limitKind = null;
    delete account.limitFromUsage;
    delete account.modelLimits;
    return { ...account };
  }, { cause: "renewed" });
}

/**
 * An account's credential needs the owner (`revoked`) or a renewal (`expired`).
 * `spent`: the refresh token of the grant that was refused — nothing is marked
 * when a sign-in has replaced that grant since (false; true when marked).
 */
export async function markCredentialProblem(id: unknown, status: "expired" | "revoked", context: FailureContext = {}, spent: string | null = null): Promise<boolean> {
  if (typeof id === "string") await readRoom(new Set([id]));
  return mutate(async (file, now, ctx) => {
    const account = find(file, id);
    if (spent !== null && (await grantReplaced(account.id, spent))) {
      ctx.unchanged = true;
      return false;
    }
    // A limit outranks a credential problem only while it runs: the owner
    // should learn about a dead credential without waiting for a reset.
    account.status = status;
    account.limitedUntil = null;
    delete account.limitFromUsage;
    // For the `claude` sign-in, never earlier than its credential file as it
    // is NOW: only a LATER write of that file (the owner signing in again)
    // lifts the refusal, and a file clock and this process's clock must not
    // be compared to the millisecond.
    const writtenAt = account.kind === "login" ? anthropicLoginChangedAt() : null;
    account.authFailedAt = writtenAt !== null ? Math.max(now, Math.ceil(writtenAt)) : now;
    ctx.source = context.source ?? "box";
    ctx.runId = context.runId ?? null;
    return true;
  }, { cause: "auth" });
}

/**
 * The owner's preference (TASK-1260): back to the first account in the order
 * the moment it can answer again, instead of staying on the account the box
 * moved to. Turning it on applies it at once.
 */
export async function setReturnToPrimary(on: boolean): Promise<void> {
  await mutate((file) => {
    file.returnToPrimary = on === true;
  }, { cause: "owner" });
}

/**
 * The owner's pick (src/lib/anthropic-limit.ts): `order`, the default, or
 * `most-room`. Moves nothing by itself — the box is sticky either way — and
 * decides the next time the active account has to move.
 */
export async function setPickMode(mode: PickMode): Promise<void> {
  await mutate((file) => {
    file.pickMode = mode === "most-room" ? "most-room" : "order";
  }, { cause: "owner" });
}

// ── room ────────────────────────────────────────────────────────────────────

/** A usage reading is good for ten minutes: not asked again sooner, and not used later. */
const ROOM_TTL_MS = 10 * 60_000;

/**
 * How full each account's fullest window is, from the readings younger than
 * ROOM_TTL_MS: the session and the account's week, and — for a pick for one
 * model (TASK-2141) — that model's own week; 100 for one that is spent. Works
 * on the answer of 2026-11 with `five_hour: null`: the windows read are the
 * ones ranked (usageForModel).
 */
function roomNow(now: number, model?: string | null): Map<string, number> {
  const room = new Map<string, number>();
  for (const [id, entry] of runtime().room) {
    if (!entry.reading || now - entry.at >= ROOM_TTL_MS) continue;
    const fullness = usageForModel(entry.reading, model).fullness;
    if (fullness !== null) room.set(id, fullness);
  }
  return room;
}

/** One `oauth` account's usage, asked with the access token the pool holds — never renewed for it. Null: no answer. */
async function askUsage(account: AnthropicAccount): Promise<AnthropicUsageReading | null> {
  if (account.kind !== "oauth") return null;
  const stored = await readDeviceSecret({ scope: ANTHROPIC_ACCOUNTS_SCOPE, name: secretName(account.id) });
  const tokens = stored.found ? parseOAuthSecret(stored.value) : null;
  if (!tokens || (tokens.expires !== null && tokens.expires <= Date.now())) return null;
  return fetchAnthropicUsage(tokens.access);
}

/**
 * What one fresh usage reading changes on an account's record (TASK-2515).
 *
 * Before it, a reading went to the owner's view and the "most room" ranking
 * only: an account whose week Anthropic read at 100 % stayed `ok` until a run
 * or the chat was refused on it, so the card said "can answer" beside a spent
 * week, and the owner's order moved the box onto it to fail once. Now:
 *  - one of the ACCOUNT's own windows spent (`exhausted`, parseAnthropicUsage's
 *    rule — the session at 90 % counts only when nothing is full) with a reset
 *    still ahead: the account is limited until that reset, as markLimited
 *    would — and when it is the active one, the box moves;
 *  - a model's own week spent (`weekly_scoped`): that model's limit only, as
 *    markModelLimited would; the account stays `ok`;
 *  - a reset Anthropic did not give, or one already past: nothing is invented
 *    and the record stays as it is;
 *  - room again (the limit's own window READ, none spent) where only a
 *    reading had set a limit: it is lifted. A limit a refusal recorded is never lifted by a
 *    reading, only extended by a later reset (and the owner's clearLimit
 *    stays theirs).
 * Null: nothing to change. An account that needs the owner is left alone.
 */
interface ReadingPlan {
  limit: { until: number; kind: "session" | "weekly" } | null;
  lift: boolean;
  weeks: { family: string; name: string; until: number }[];
  liftWeeks: string[];
}

function readingPlan(account: AnthropicAccount, reading: AnthropicUsageReading, now: number): ReadingPlan | null {
  if (account.kind !== "oauth") return null;
  const status = effectiveStatus(account, now);
  if (status === "expired" || status === "revoked") return null;
  const onlyRead = status === "limited" && account.limitFromUsage === true;
  let limit: ReadingPlan["limit"] = null;
  let lift = false;
  if (reading.exhausted) {
    const until = reading.resetsAt;
    if (until !== null && until > now) {
      const changes = status !== "limited"
        || (onlyRead ? account.limitedUntil !== until || account.limitKind !== reading.kind : (account.limitedUntil ?? 0) < until);
      if (changes) limit = { until, kind: reading.kind };
    }
  } else if (onlyRead && (reading.windows ?? []).some((w) => w.kind === account.limitKind)) {
    // Room only when the answer READ the window the limit is on (none of the
    // account's is spent here): a 200 with no window (`{}`, an error
    // envelope), or one without the week a weekly limit is on, says nothing —
    // lifting on it would hand the account out to be refused and limited again.
    lift = true;
  }
  const weeks: ReadingPlan["weeks"] = [];
  const liftWeeks: string[] = [];
  const models = reading.models ?? [];
  const running = activeModelLimits(account, now);
  const families = new Set(models.map((m) => m.family).filter((f): f is string => f !== null && FAMILY_RE.test(f)));
  for (const family of families) {
    const read = models.filter((m) => m.family === family);
    const same = running.find((l) => l.family === family);
    const spent = read.filter((m) => m.spent);
    if (spent.length === 0) {
      if (same?.fromUsage) liftWeeks.push(family);
      continue;
    }
    const resets = spent.map((m) => m.resetsAt).filter((at): at is number => at !== null && at > now);
    if (resets.length === 0) continue;
    const until = Math.max(...resets);
    if (!same || (same.fromUsage ? same.until !== until : same.until < until)) weeks.push({ family, name: spent[0].name, until });
  }
  return limit || lift || weeks.length > 0 || liftWeeks.length > 0 ? { limit, lift, weeks, liftWeeks } : null;
}

/** A reading's plan, written into the pool's own copy of the account (inside the chain). */
function applyReadingPlan(account: AnthropicAccount, plan: ReadingPlan, now: number, ctx: ChangeContext): void {
  if (plan.limit) {
    setLimited(account, plan.limit.until, plan.limit.kind, now, true);
    // The same move a recorded limit makes (settleActive): this is a limit, seen by the box itself.
    ctx.cause = "limit";
    ctx.source = "box";
    ctx.runId = null;
    ctx.limitKind = account.limitKind;
    ctx.limitedUntil = account.limitedUntil;
    console.error(`[anthropic-accounts] account ${account.id}: Anthropic's usage reading has its ${plan.limit.kind} window spent; limited until ${new Date(account.limitedUntil ?? plan.limit.until).toISOString()}`);
  } else if (plan.lift) {
    account.status = "ok";
    account.limitedUntil = null;
    account.limitKind = null;
    delete account.limitFromUsage;
    ctx.cause = "reset";
    console.error(`[anthropic-accounts] account ${account.id}: Anthropic's usage reading shows room again; the limit only a reading had set is lifted`);
  }
  if (plan.weeks.length === 0 && plan.liftWeeks.length === 0) return;
  let running = activeModelLimits(account, now).filter((l) => !(l.fromUsage && plan.liftWeeks.includes(l.family)));
  for (const week of plan.weeks) {
    const same = running.find((l) => l.family === week.family);
    // A week a refusal recorded only grows; one a reading set follows the readings.
    const next: ModelLimit = same && !same.fromUsage
      ? { ...same, until: Math.max(same.until, week.until) }
      : { family: week.family, name: cleanLabel(week.name, week.family), until: week.until, fromUsage: true };
    if (!same) account.lastLimitedAt = now;
    running = [...running.filter((l) => l.family !== week.family), next];
    console.error(`[anthropic-accounts] account ${account.id}: Anthropic's usage reading has the ${week.family} week spent until ${new Date(next.until).toISOString()}; other models keep the account`);
  }
  for (const family of plan.liftWeeks) {
    console.error(`[anthropic-accounts] account ${account.id}: Anthropic's usage reading shows the ${family} week with room again; lifted`);
  }
  if (running.length > 0) account.modelLimits = running;
  else delete account.modelLimits;
}

/**
 * Write what a fresh reading says about one account (readingPlan), through the
 * pool's one chain and its one settle — so the status, the health, the pick,
 * `lastSwap` and the gateway's order (which follows the move) all agree.
 * Decided IN the chain, on the pool as the writes queued before it left it (a
 * spent reading still queued, then one with room: the room wins); nothing to
 * change is no write. Synchronous up to its place in the chain, so a pick
 * queued after it sees it. A lift wakes what waits on a reset (wakeNow), once
 * it has landed. Never awaited under a lock; the promise never rejects.
 */
function recordUsageReading(id: string, reading: AnthropicUsageReading): Promise<void> {
  return mutate((file, now, ctx) => {
    const account = file.accounts.find((a) => a.id === id);
    const plan = account ? readingPlan(account, reading, now) : null;
    if (!account || !plan) {
      ctx.unchanged = true;
      return false;
    }
    applyReadingPlan(account, plan, now, ctx);
    return plan.lift || plan.liftWeeks.length > 0;
  }).then((lifted) => {
    if (lifted) wakeNow();
  }).catch((err: unknown) => {
    console.error(`[anthropic-accounts] could not record what account ${id}'s usage reading says:`, err instanceof Error ? err.message : err);
  });
}

/**
 * Anthropic's answer about one account's usage windows, NOW (TASK-2141) —
 * for a run that stopped on a limit, to learn which window it was and when it
 * resets instead of guessing, and for the owner's view. Kept as the account's
 * room reading too. Null: not an `oauth` account, or Anthropic could not be
 * asked or would not say. `maxAgeMs`: an answer younger than this is used as
 * it is (0, the default: always ask). Never throws.
 *
 * What the answer says is recorded on the account before it is handed back
 * (TASK-2515, readingPlan): a spent account is `limited` until its reset, and
 * the box moves off it when it is the active one. `record: false` is for a
 * caller about to record the limit itself, with the run that hit it
 * (src/lib/coding-agent.ts) — the move is then announced with that run's id.
 */
export function readAccountUsage(id: string, maxAgeMs = 0, opts: { record?: boolean } = {}): Promise<AnthropicUsageReading | null> {
  const state = runtime();
  const cached = state.room.get(id);
  if (maxAgeMs > 0 && cached && Date.now() - cached.at < maxAgeMs) return Promise.resolve(cached.reading);
  // Callers share an ask only when they record alike: one that records must
  // not hand back a reading it never wrote, and a `record: false` one must
  // not have its run's limit written first under the box's name.
  const key = opts.record === false ? `${id}:quiet` : id;
  const inFlight = state.usageAsks.get(key);
  if (inFlight) return inFlight;
  const ask = (async () => {
    try {
      const account = (state.snapshot ?? (await serialised(loadLocked))).accounts.find((a) => a.id === id);
      if (!account || account.kind !== "oauth") return null;
      const at = Date.now();
      const reading = await askUsage(account).catch(() => null);
      // No answer leaves the last good one in place, until it is too old to use.
      const previous = state.room.get(id);
      state.room.set(id, reading || !previous ? { reading, at, askedAt: at } : { ...previous, askedAt: at });
      if (reading && opts.record !== false) {
        const plan = readingPlan(account, reading, Date.now());
        // A move it may cause is picked as markLimited's is: on fresh readings of the others ("most room").
        if (plan?.limit) await readRoom(new Set([id]));
        await recordUsageReading(id, reading);
      }
      return reading;
    } catch {
      return null;
    }
  })().finally(() => {
    if (state.usageAsks.get(key) === ask) state.usageAsks.delete(key);
  });
  state.usageAsks.set(key, ask);
  return ask;
}

/**
 * Under the owner's "most room" pick, just before the active account moves
 * or a spawn picks one (`leaving`: the account that is about to stop
 * answering, or the ones a spawn has seen refuse): Anthropic's usage windows
 * for every `oauth` account that could be picked and was not asked within
 * ROOM_TTL_MS, all at once. A pool that is not about to move asks nothing,
 * and nothing asks on a timer; with "return to the first account" on, the
 * owner's order decides and nothing is asked either. Read with the access
 * token the pool holds — never renewed for it: one at its end has no
 * reading, and the pick takes it in the owner's order. One read at a time,
 * so a move just behind another one finds its readings. Never throws.
 * `model`: a spawn's run model — an active account whose week for it is spent
 * is about to be passed over too (TASK-2141).
 */
function readRoom(leaving: ReadonlySet<string>, model?: string | null): Promise<void> {
  const state = runtime();
  const next = state.roomRead.then(() => readRoomNow(leaving, model)).catch(() => {});
  state.roomRead = next;
  return next;
}

async function readRoomNow(leaving: ReadonlySet<string>, model?: string | null): Promise<void> {
  const state = runtime();
  const file = state.snapshot ?? (await serialised(loadLocked));
  if (file.pickMode !== "most-room" || file.returnToPrimary) return;
  const now = Date.now();
  const active = file.activeId ? file.accounts.find((a) => a.id === file.activeId) : undefined;
  if (active && !leaving.has(active.id) && isUsableFor(active, now, model)) return;
  const due = file.accounts.filter((a) => {
    const asked = state.room.get(a.id)?.at;
    return a.kind === "oauth" && !leaving.has(a.id) && isUsableFor(a, now, model) && (asked === undefined || now - asked >= ROOM_TTL_MS);
  });
  await Promise.all(due.map(async (account) => {
    // Asked once per window, whatever the answer: a failure is not asked again at once.
    state.room.set(account.id, { reading: null, at: now });
    try {
      const reading = await askUsage(account);
      if (reading) {
        state.room.set(account.id, { reading, at: now });
        // An account read spent is limited, not merely ranked last (TASK-2515).
        // Queued in the chain here — never awaited inside this pass, which
        // markLimited itself waits on — and so ahead of the pick it is read for.
        void recordUsageReading(account.id, reading);
      }
    } catch {
      // No reading: the pick takes this account in the owner's order.
    }
  }));
}

/** File the swap the listeners are fanning out, so the card can show it while it happens. */
export async function recordSwapEvent(event: SwapEvent): Promise<void> {
  await mutate((file) => {
    file.lastSwap = { ...event, consumers: { ...event.consumers } };
  });
}

/** What one consumer did about the swap on record — ignored once a newer swap has taken its place. */
export async function updateSwapConsumer(eventId: string, name: SwapConsumerName, outcome: SwapConsumerOutcome): Promise<void> {
  await mutate((file) => {
    if (file.lastSwap?.id !== eventId) return;
    file.lastSwap.consumers = { ...file.lastSwap.consumers, [name]: { ...outcome } };
  });
}

/**
 * A chat sign-in (TASK-3422) added `accountId` and then put the chat on it in
 * the same gesture. The swap the add recorded said the chat was not affected
 * (`not_subscription`): at that instant the chat was still on another
 * provider. Its final outcome is "switched". Only a swap to that account
 * recorded since the sign-in began (`since`), and only that recorded skip: a
 * later "Use these accounts for the chat too" leaves an older swap's line
 * alone, because the chat really was not affected by that swap.
 */
export async function noteChatJoinedSwap(accountId: string, since: number): Promise<void> {
  await mutate((file, _now, ctx) => {
    const swap = file.lastSwap;
    const seen = swap?.consumers.gateway;
    if (!swap || swap.toId !== accountId || swap.at < since || seen?.status !== "skipped" || seen.code !== "not_subscription") {
      ctx.unchanged = true;
      return;
    }
    swap.consumers = { ...swap.consumers, gateway: { status: "ok", code: "switched", count: null } };
  });
}

/**
 * Where the chat stands on the pool (src/lib/anthropic-gateway.ts); null when it does not run on it.
 *
 * It is also the swap's FINAL word for the chat (TASK-3422): a gateway pass
 * that failed — the account was added while the gateway was restarting — is
 * followed by the keeper's next pass, which puts the account in. Once the
 * gateway leads with the swap's account and nothing is owed, the "could not be
 * switched" the fan-out recorded is history, and the card says it switched.
 * `leads`: the mirror names the account the gateway's order really leads
 * with — the only proof of that switch. The marker written while the owner's
 * own sign-in leads names an account that is not serving the chat.
 */
export async function setGatewayMirror(mirror: GatewayMirror | null, leads = false): Promise<void> {
  await mutate((file) => {
    file.gateway = mirror && file.accounts.some((a) => a.id === mirror.accountId) ? { ...mirror } : null;
    const swap = file.lastSwap;
    const seen = swap?.consumers.gateway;
    if (leads && swap && seen && (seen.status === "failed" || seen.status === "pending") && file.gateway && !file.gateway.pending && file.gateway.accountId === swap.toId) {
      swap.consumers = { ...swap.consumers, gateway: { status: "ok", code: "switched", count: null } };
    }
  });
}

async function noteUsed(id: string): Promise<void> {
  await mutate((file, now) => {
    const account = file.accounts.find((a) => a.id === id);
    if (account) account.lastUsedAt = now;
  }).catch(() => {});
}

/** Credentials in the store that no account names any more — what an interrupted removal or migration leaves. */
async function sweepOrphanCredentials(): Promise<void> {
  try {
    const [names, accounts] = await Promise.all([listDeviceSecretNames(ANTHROPIC_ACCOUNTS_SCOPE), readAccounts()]);
    const wanted = new Set(accounts.map((a) => secretName(a.id)));
    for (const name of names) {
      if (!wanted.has(name)) await deleteDeviceSecret({ scope: ANTHROPIC_ACCOUNTS_SCOPE, name });
    }
  } catch {
    // Housekeeping; a store that cannot be read now is read again at the next removal.
  }
}

// ── the credential a run gets ───────────────────────────────────────────────

export type AnthropicCredential =
  | { kind: "api_key"; secret: string }
  | { kind: "oauth"; secret: string }
  | { kind: "login"; secret: null };

export interface PreparedAccount {
  account: AnthropicAccount;
  credential: AnthropicCredential;
}

/**
 * Refresh an OAuth access token this long before it expires. A run is handed a
 * bare access token (Claude Code cannot refresh a token it was given in the
 * environment), so it has to start with enough life in it for a long run.
 */
export const OAUTH_REFRESH_MARGIN_MS = 3 * 60 * 60_000;

const REFRESH_TIMEOUT_MS = 20_000;

type RefreshResult =
  | { ok: true; tokens: OAuthTokens }
  | { ok: false; reason: "rejected" | "unreachable" };

/**
 * What makes a refused renewal Anthropic refusing the GRANT itself: OpenClaw's
 * own list (`classifyOAuthRefreshFailureReason`, 2026.10.2), which is how its
 * core decides the same question for the profiles it renews.
 */
const GRANT_REFUSED_SIGNALS = [
  "refresh_token_reused",
  "refresh_token_expired",
  "invalid_grant",
  "token_invalidated",
  "sign_in_again",
  "signing in again",
  "sign in again",
  "log in again",
  "invalid_refresh_token",
  "invalid refresh token",
  "revoked",
];

/**
 * Did Anthropic's OAuth error body say the grant is dead? Read only out of a
 * JSON body (RFC 6749's `error` / `error_description`, or the API's nested
 * `error.type` / `error.message`): a status alone is not a verdict, because a
 * proxy's or a CDN's challenge page answers 403 too.
 */
async function grantRefused(res: Response): Promise<boolean> {
  let body: unknown;
  try {
    body = JSON.parse(await res.text());
  } catch {
    return false;
  }
  if (!body || typeof body !== "object") return false;
  const b = body as Record<string, unknown>;
  const nested = b.error && typeof b.error === "object" ? (b.error as Record<string, unknown>) : null;
  const words = [b.error, b.error_description, nested?.type, nested?.message]
    .filter((v): v is string => typeof v === "string")
    .join(" ")
    .toLowerCase();
  return GRANT_REFUSED_SIGNALS.some((signal) => words.includes(signal));
}

/** The same token endpoint and client the box's sign-in uses — nothing parallel. */
export async function refreshOAuthTokens(refresh: string, now: number = Date.now()): Promise<RefreshResult> {
  const config = OAUTH_PROVIDERS.anthropic;
  try {
    const res = await fetch(config.tokenEndpoint, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ grant_type: "refresh_token", refresh_token: refresh, client_id: config.clientId }),
      signal: AbortSignal.timeout(REFRESH_TIMEOUT_MS),
    });
    if (!res.ok) return { ok: false, reason: res.status >= 400 && res.status < 500 && await grantRefused(res) ? "rejected" : "unreachable" };
    const body = await res.json() as { access_token?: unknown; refresh_token?: unknown; expires_in?: unknown };
    if (typeof body.access_token !== "string" || !body.access_token) return { ok: false, reason: "unreachable" };
    return {
      ok: true,
      tokens: {
        access: body.access_token,
        // A server that rotates answers a new refresh token; one that does not
        // leaves the old one valid.
        refresh: typeof body.refresh_token === "string" && body.refresh_token ? body.refresh_token : refresh,
        expires: typeof body.expires_in === "number" && body.expires_in > 0 ? now + body.expires_in * 1000 : null,
      },
    };
  } catch {
    return { ok: false, reason: "unreachable" };
  }
}

/**
 * One credential read-and-renew at a time PER ACCOUNT.
 *
 * Anthropic's refresh tokens are single-use: a renewal answers a new pair and
 * retires the refresh token it was given. Two runs starting together (a coding
 * team's workers, a limit moving several runs at once) would each read the same
 * pair from the store and both spend its refresh token. The second is refused,
 * and with a token that has ten minutes left or less, that refusal marked a
 * healthy account `revoked`. Under the lock the second caller reads the store
 * only AFTER the first has written the renewed pair, finds it good, and hands
 * it out with no request of its own.
 *
 * In-process is enough: this server is the only thing that renews. The wrapper
 * and the CLI are handed an access token and never see the refresh token — and
 * so is the gateway's mirror (src/lib/anthropic-gateway.ts). The locks are the
 * PROCESS's (see PoolRuntime), not one module copy's: the boot hook's copy and
 * a route's copy renewing the same account would otherwise race exactly as two
 * runs did. The lock never waits on the pool's own `mutate` chain while that
 * chain waits on it, because nothing inside `mutate` takes a credential lock
 * (a renewal's commit reads the store there, under no lock: `grantReplaced`).
 */
function credentialLock(id: string): SerialLock {
  const locks = runtime().credentialLocks;
  let lock = locks.get(id);
  if (!lock) {
    lock = createSerialLock();
    locks.set(id, lock);
  }
  return lock;
}

/**
 * The credential for ONE account, renewed if it is an OAuth token near its end.
 * Null when it cannot answer — with the account marked only when the account
 * itself is at fault, never for a renewal that could not be made.
 */
function credentialFor(account: AnthropicAccount, now: number): Promise<AnthropicCredential | null> {
  return credentialLock(account.id)(() => readCredential(account, now));
}

/**
 * `credentialFor`'s body, run under that account's lock: every read of the store here is fresh.
 *
 * `opts` are gatewayCredentialFor's. `renewBefore`: an OAuth token that ends
 * before it is renewed now, ahead of the margin; one that could not be renewed
 * is handed out as it is — it has life in it, and the margin's renewal is
 * still to come. `renew: false`: nothing is renewed, and a token with a grant
 * behind it is handed out whatever its end — the caller renews it itself, and
 * it is not expired for want of asking.
 */
async function readCredential(account: AnthropicAccount, now: number, opts: { renewBefore?: number; renew?: boolean } = {}): Promise<AnthropicCredential | null> {
  if (account.kind === "login") {
    if (hasAnthropicLogin()) return { kind: "login", secret: null };
    await markCredentialProblem(account.id, "expired").catch(() => {});
    return null;
  }
  const stored = await readDeviceSecret({ scope: ANTHROPIC_ACCOUNTS_SCOPE, name: secretName(account.id) });
  if (!stored.found) {
    // "unavailable" is the whole store, not this account: nothing is marked,
    // and the caller has no credential to hand out this time.
    if (stored.reason !== "unavailable") await markCredentialProblem(account.id, "revoked").catch(() => {});
    return null;
  }
  if (account.kind === "api_key") return { kind: "api_key", secret: stored.value };
  const tokens = parseOAuthSecret(stored.value);
  if (!tokens) {
    await markCredentialProblem(account.id, "revoked").catch(() => {});
    return null;
  }
  const stillGood = tokens.expires === null || tokens.expires > now + 10 * 60_000;
  const wantsRefresh = opts.renew !== false && tokens.refresh !== null && tokens.expires !== null
    && (tokens.expires - now < OAUTH_REFRESH_MARGIN_MS || (opts.renewBefore !== undefined && tokens.expires < opts.renewBefore));
  if (!wantsRefresh) {
    if (stillGood || (opts.renew === false && tokens.refresh !== null)) return { kind: "oauth", secret: tokens.access };
    await markCredentialProblem(account.id, "expired").catch(() => {});
    return null;
  }
  const refreshed = await refreshOAuthTokens(tokens.refresh!, now);
  if (refreshed.ok) {
    const replaced = await commitRenewal(account.id, tokens.refresh!, refreshed.tokens);
    return { kind: "oauth", secret: (replaced ?? refreshed.tokens).access };
  }
  // The token the box already holds is still worth a run when it has life in
  // it — a refresh that failed for want of a network is not the account's fault.
  if (stillGood) return { kind: "oauth", secret: tokens.access };
  // Only Anthropic refusing the GRANT takes the account out. A renewal that
  // could not be made — offline, DNS not up yet after a boot, a timeout, a
  // challenge page in Anthropic's place — leaves the account as it is: marked
  // `expired` it was never asked again, and every grant on a box that booted
  // before its network had to be signed in again by hand.
  if (refreshed.reason === "rejected" && !(await markCredentialProblem(account.id, "revoked", {}, tokens.refresh).catch(() => true))) {
    // A sign-in replaced the refused grant meanwhile: its token is the fresh one.
    const held = await readDeviceSecret({ scope: ANTHROPIC_ACCOUNTS_SCOPE, name: secretName(account.id) });
    const current = held.found ? parseOAuthSecret(held.value) : null;
    if (current) return { kind: "oauth", secret: current.access };
  }
  return null;
}

/**
 * The secret one account holds right now, for a run's redaction table after a
 * web server restart (coding-agent.ts). READ ONLY, unlike `prepareAccount`: no
 * renewal, nothing marked, the pool not written. `unchanged`: it is what the
 * account held at `since` too. A Claude Code sign-in has no secret of the box's.
 */
export async function readHeldCredential(id: string, since: number): Promise<{ secret: string | null; unchanged: boolean }> {
  const account = normalizePool(await configGet(ANTHROPIC_ACCOUNTS_CONFIG_KEY)).accounts.find((a) => a.id === id);
  if (!account) return { secret: null, unchanged: false };
  if (account.kind === "login") return { secret: null, unchanged: true };
  const row = { scope: ANTHROPIC_ACCOUNTS_SCOPE, name: secretName(id) };
  const stored = await readDeviceSecret(row);
  if (!stored.found) return { secret: null, unchanged: false };
  return {
    secret: account.kind === "oauth" ? parseOAuthSecret(stored.value)?.access ?? null : stored.value,
    unchanged: await deviceSecretUnchangedSince({ ...row, since }),
  };
}

/**
 * The tokens the store holds for `id` when they are no longer the grant whose
 * refresh token was `spent` — a sign-in for the same account replaced them
 * while the renewal was out — else null. Asked INSIDE `mutate`, where a
 * sign-in's own store runs, so nothing lands between this compare and the
 * write after it. It reads the store and takes no credential lock.
 */
async function grantReplaced(id: string, spent: string): Promise<OAuthTokens | null> {
  const stored = await readDeviceSecret({ scope: ANTHROPIC_ACCOUNTS_SCOPE, name: secretName(id) });
  const tokens = stored.found ? parseOAuthSecret(stored.value) : null;
  return tokens && tokens.refresh !== spent ? tokens : null;
}

/**
 * A renewal of the grant `spent`, committed — the secret and the row's end —
 * unless a sign-in replaced that grant meanwhile: then nothing is written,
 * and the tokens it installed are answered as the fresh ones.
 */
async function commitRenewal(id: string, spent: string, renewed: OAuthTokens): Promise<OAuthTokens | null> {
  let stored = false;
  try {
    return await mutate(async (file, _now, ctx) => {
      const replaced = await grantReplaced(id, spent);
      if (replaced) {
        ctx.unchanged = true;
        return replaced;
      }
      await storeCredential(id, oauthSecret(renewed));
      stored = true;
      const row = file.accounts.find((a) => a.id === id);
      if (row) row.expiresAt = renewed.expires;
      return null;
    });
  } catch (err) {
    // The renewal is stored; only the row's end could not be written.
    if (stored) return null;
    throw err;
  }
}

/**
 * What asking Anthropic about one account's credential answered (TASK-1260):
 * `ok` — it works (an OAuth grant renewed, a key accepted); `dead` — refused,
 * and the account is now marked so; `unknown` — Anthropic could not be asked,
 * and nothing was marked.
 */
export type CredentialProbe = "ok" | "dead" | "unknown";

export type KeyCheck = (key: string) => Promise<"ok" | "rejected" | "unreachable">;

/**
 * A consumer saw a 401 on this account: is the account's credential really
 * dead, or was the token that process held merely stale?
 *
 * Asked the one way that costs no run: an OAuth grant is RENEWED (the pool is
 * its only holder, so spending the refresh token here is safe, and a renewal
 * that succeeds is proof the grant is alive — the stale token is replaced with
 * it); an API key is checked the way the key form checks it (`verifyKey`, the
 * caller's, since that check lives above this module). The `claude` sign-in
 * cannot be asked — this box never reads it — and a refusal that reached a
 * run is one Claude Code could not renew its way out of, so it is marked.
 *
 * ONE PROBE PER ACCOUNT AT A TIME, and every caller that asks while it runs
 * awaits that one's answer (TASK-2139). On 2026-11-03 a burst of refusals on
 * one account reached several runs within seconds, and each asked on its own:
 * every probe renewed the grant again, so each run was handed a token the next
 * renewal had already replaced, was refused again, and asked again — until all
 * of them had failed. `held` is the credential the caller was refused with:
 * when the store already holds a different one (another probe, or a spawn,
 * renewed it since), that one is the fresh copy and nothing is spent on asking.
 *
 * A run that joins a probe another consumer started (the chat, the swap) is
 * named on the mark if it comes to one: the swap counts the run it names as
 * moved (applyCodingSwap), and a mark naming no run would leave this one out.
 */
export function probeAccountCredential(id: string, verifyKey: KeyCheck, context: FailureContext = {}, held: string | null = null): Promise<CredentialProbe> {
  const probes = runtime().probes;
  const inFlight = probes.get(id);
  if (inFlight) {
    if (context.runId && !inFlight.context.runId) inFlight.context = { ...context };
    return inFlight.answer;
  }
  const entry: CredentialProbeInFlight = { answer: Promise.resolve("unknown"), context: { ...context } };
  entry.answer = askAboutCredential(id, verifyKey, entry, held).finally(() => {
    if (probes.get(id) === entry) probes.delete(id);
  });
  probes.set(id, entry);
  return entry.answer;
}

/** One account's probe in flight, and the context its mark (if any) is recorded with. */
interface CredentialProbeInFlight {
  answer: Promise<CredentialProbe>;
  context: FailureContext;
}

/** `probeAccountCredential`'s body: the one probe in flight for this account. */
async function askAboutCredential(id: string, verifyKey: KeyCheck, probe: CredentialProbeInFlight, held: string | null): Promise<CredentialProbe> {
  const account = (await readAccounts()).find((a) => a.id === id);
  if (!account) return "unknown";
  return credentialLock(account.id)(async (): Promise<CredentialProbe> => {
    const dead = async (status: "expired" | "revoked"): Promise<CredentialProbe> => {
      // Read when the mark is made: a run may have joined since this began.
      await markCredentialProblem(account.id, status, probe.context).catch(() => {});
      return "dead";
    };
    if (account.kind === "login") return dead(hasAnthropicLogin() ? "revoked" : "expired");
    const stored = await readDeviceSecret({ scope: ANTHROPIC_ACCOUNTS_SCOPE, name: secretName(account.id) });
    if (!stored.found) return stored.reason === "unavailable" ? "unknown" : dead("revoked");
    if (account.kind === "api_key") {
      // The owner put another key in since the refused one was handed out.
      if (held && stored.value !== held) return "ok";
      const verdict = await verifyKey(stored.value).catch(() => "unreachable" as const);
      if (verdict === "rejected") return dead("revoked");
      return verdict === "ok" ? "ok" : "unknown";
    }
    const tokens = parseOAuthSecret(stored.value);
    if (!tokens) return dead("revoked");
    const now = Date.now();
    // Renewed since the refused copy was handed out, and still good: that
    // renewal is the answer. Renewing AGAIN would only replace the token other
    // runs have just been handed.
    if (held && tokens.access !== held && (tokens.expires === null || tokens.expires > now)) return "ok";
    if (!tokens.refresh) {
      // Nothing to renew with: a token past its end is dead, one with life in
      // it cannot be told apart from a stale copy without spending a request.
      return tokens.expires !== null && tokens.expires <= now ? dead("expired") : "unknown";
    }
    const refreshed = await refreshOAuthTokens(tokens.refresh, now);
    if (!refreshed.ok) {
      if (refreshed.reason !== "rejected") return "unknown";
      // A sign-in that replaced the refused grant meanwhile is the answer.
      return (await markCredentialProblem(account.id, "revoked", probe.context, tokens.refresh).catch(() => true)) ? "dead" : "ok";
    }
    await commitRenewal(account.id, tokens.refresh, refreshed.tokens);
    return "ok";
  });
}

/**
 * A Claude account's ACCESS token and when it ends, renewed first when it is
 * near that end — what the gateway's copy of the active account is written
 * from (src/lib/anthropic-gateway.ts). Never the refresh token: the pool stays
 * the grant's only holder, so nothing else can spend it. Null for any other
 * kind of account, or one that cannot answer.
 *
 * `renewBefore`: renew a token that ends before this moment even though it is
 * not near its end yet — the gateway's writer asks for it so that every
 * account's token ends together (see `syncLocked` there). Anthropic refuses
 * the token a renewal replaced, so this is asked only for a token the caller
 * is about to write over. `renew: false`: the token the pool holds, renewed
 * by nobody here — for the same writer, which renews it once the gateway is
 * stopped rather than while it is still answering on the old one.
 */
export async function gatewayCredentialFor(id: string, opts: { renewBefore?: number; renew?: boolean } = {}): Promise<{ access: string; expires: number | null } | null> {
  const account = (await readAccounts()).find((a) => a.id === id);
  if (!account || account.kind !== "oauth") return null;
  return credentialLock(account.id)(async () => {
    const credential = await readCredential(account, Date.now(), opts);
    if (!credential || credential.kind !== "oauth") return null;
    const stored = await readDeviceSecret({ scope: ANTHROPIC_ACCOUNTS_SCOPE, name: secretName(account.id) });
    const tokens = stored.found ? parseOAuthSecret(stored.value) : null;
    return { access: credential.secret, expires: tokens && tokens.access === credential.secret ? tokens.expires : null };
  });
}

/**
 * The account a run should use now, with its credential in hand.
 *
 * The ACTIVE account (TASK-1260) — else the first usable one in the owner's
 * order — skipping any in `exclude` (the one that has just refused) and any
 * whose credential turns out not to work — those are marked on the way past,
 * so the owner's list says why, and marking one moves the active account.
 * `model` is the run's (TASK-2141): an account whose week for THAT model is
 * spent is passed over — and handed to runs on any other model as before —
 * and "most room" counts that model's week (roomNow).
 *
 * `fallback` answers the question "and if NONE can answer?": the runner still
 * has to spawn something on a path that has already committed to a spawn, and
 * the honest thing to spawn is the preferred account, which will refuse with
 * its limit — and that refusal is what pauses the run until the reset.
 *
 * `prefer` is tried first when it can answer and is not excluded: the account
 * a run was refused on whose credential turned out only stale (TASK-2139) —
 * the run goes back on IT, with the credential read again from the store,
 * rather than on whichever account happens to be active. Only on a FRESHER
 * credential, though: when the store still holds `refused` — the very copy the
 * run was refused with — nothing has changed that could make the next try go
 * any differently, so the pick goes on past it as if it had not been preferred.
 */
export async function prepareAccount(opts: { exclude?: ReadonlySet<string>; fallback?: boolean; prefer?: { id: string; refused: string | null } | null; model?: string | null } = {}): Promise<{ prepared: PreparedAccount | null; health: PoolHealth }> {
  const tried = new Set(opts.exclude ?? []);
  const prefer = opts.prefer ?? null;
  await readRoom(tried, opts.model);
  for (;;) {
    const now = Date.now();
    const file = await serialised(loadLocked);
    const accounts = file.accounts.map((a) => ({ ...a }));
    const preferred = prefer && !tried.has(prefer.id) ? accounts.find((a) => a.id === prefer.id && isUsableFor(a, now, opts.model)) : undefined;
    const next = preferred ?? pickForSpawn(accounts, file.activeId, now, tried, file.returnToPrimary ? { model: opts.model } : { mode: file.pickMode, fullness: roomNow(now, opts.model), model: opts.model });
    if (!next) {
      if (opts.fallback) {
        for (const account of accounts) {
          // Never one the run gave up on after refusals (TASK-2139): an
          // account still "ok" whose week for the run's model is spent would
          // otherwise be handed straight back.
          if (opts.exclude?.has(account.id)) continue;
          const status = effectiveStatus(account, now);
          if (status !== "limited" && !(status === "ok" && modelLimitedUntil(account, opts.model, now) !== null)) continue;
          const credential = await credentialFor(account, now).catch(() => null);
          if (credential) return { prepared: { account, credential }, health: poolHealth(await readAccounts(), now) };
        }
      }
      return { prepared: null, health: poolHealth(accounts, now) };
    }
    tried.add(next.id);
    const credential = await credentialFor(next, now).catch(() => null);
    if (!credential) continue;
    if (next === preferred && prefer?.refused && credential.secret === prefer.refused) continue;
    void noteUsed(next.id);
    return { prepared: { account: next, credential }, health: poolHealth(accounts, now) };
  }
}

/**
 * Could an account OTHER than `excludeId` take a run over, as far as this
 * process knows right now? Synchronous, off the snapshot — for the runner's
 * settle path. `null` means "not known yet" (nothing read since boot): the
 * caller then asks the slow way. `model`: the run's — an account whose week
 * for it is spent cannot take it over (TASK-2141).
 */
export function anotherAccountLikely(excludeId: string | null, now: number = Date.now(), model: string | null = null): boolean | null {
  const { snapshot } = runtime();
  if (!snapshot) return null;
  return pickAccount(snapshot.accounts, now, new Set(excludeId ? [excludeId] : []), { model }) !== null;
}

// ── handing a credential to the wrapper ─────────────────────────────────────

/**
 * Where a spawn's credential waits for `scripts/claude-ds` to pick it up.
 *
 * A FILE, and never the environment the web server hands the child or its
 * argv: the wrapper has always read its credential itself, right before exec,
 * and that stays true. The file is 0600 in a 0700 folder under data/ (which
 * every run is denied), carries one credential for one spawn, and is deleted by
 * the wrapper the moment it has read it — and by the runner when the spawn
 * settles, and by the boot sweep, for a wrapper that never got that far.
 */
const HANDOFF_DIR = path.join(DATA_DIR, ".anthropic-handoff");

/** How old an unread handoff may get before the sweep takes it. */
const HANDOFF_MAX_AGE_MS = 10 * 60_000;

const RUN_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;

/** Write one spawn's credential for the wrapper; answers the path to put in `CLAUDE_DS_ANTHROPIC_CREDENTIAL_FILE`. Synchronous — the spawn is. */
export function writeCredentialHandoff(runId: string, credential: AnthropicCredential): string {
  if (!RUN_ID_RE.test(runId)) throw new Error("invalid run id for a credential handoff");
  fs.mkdirSync(HANDOFF_DIR, { recursive: true, mode: 0o700 });
  fs.chmodSync(HANDOFF_DIR, 0o700);
  const file = path.join(HANDOFF_DIR, `${runId}-${crypto.randomBytes(6).toString("hex")}.cred`);
  // `wx`: never over the top of something already there.
  fs.writeFileSync(file, `${credential.kind}\n${credential.secret ?? ""}\n`, { mode: 0o600, flag: "wx" });
  return file;
}

/** Remove whatever this run's spawns left unread. */
export function removeCredentialHandoffs(runId: string): void {
  if (!RUN_ID_RE.test(runId)) return;
  let names: string[];
  try {
    names = fs.readdirSync(HANDOFF_DIR);
  } catch {
    return;
  }
  for (const name of names) {
    if (name.startsWith(`${runId}-`)) fs.rmSync(path.join(HANDOFF_DIR, name), { force: true });
  }
}

/** Remove every handoff older than a spawn could plausibly take to read it. */
export function sweepCredentialHandoffs(now: number = Date.now()): void {
  let names: string[];
  try {
    names = fs.readdirSync(HANDOFF_DIR);
  } catch {
    return;
  }
  for (const name of names) {
    const file = path.join(HANDOFF_DIR, name);
    try {
      if (now - fs.statSync(file).mtimeMs > HANDOFF_MAX_AGE_MS) fs.rmSync(file, { force: true });
    } catch {
      // gone already
    }
  }
}

// ── the reset wake ──────────────────────────────────────────────────────────

/**
 * Something that wants to know the moment a limited account is back — the
 * runner, which resumes the runs that were waiting for it. The timer lives
 * here because the pool is what knows the times; it is rebuilt from the pool on
 * every read, so a restart re-arms it at the first read after boot. ONE timer
 * per process (PoolRuntime): the read it ends with is what settles the active
 * account against the reset, and so what moves every consumer back to work.
 */

/** A small margin past the reset, so the account is really back when the wake runs. */
const WAKE_MARGIN_MS = 20_000;

export function onLimitReset(listener: () => void): () => void {
  const listeners = runtime().wakeListeners;
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function armWake(file: PoolFile): void {
  const state = runtime();
  const now = Date.now();
  // A model week's end wakes the runs waiting for it too (TASK-2141).
  const ends = [poolHealth(file.accounts, now).nextResetAt, ...file.accounts.flatMap((a) => activeModelLimits(a, now).map((l) => l.until))]
    .filter((t): t is number => t !== null);
  const next = ends.length > 0 ? Math.min(...ends) : null;
  const at = next === null ? null : next + WAKE_MARGIN_MS;
  if (at === state.wakeAt && state.wakeTimer) return;
  if (state.wakeTimer) clearTimeout(state.wakeTimer);
  state.wakeTimer = null;
  state.wakeAt = at;
  if (at === null) return;
  // setTimeout's own ceiling is ~24.8 days; a longer wait re-arms on the way.
  const delay = Math.min(Math.max(at - now, 1_000), 2_147_000_000);
  state.wakeTimer = setTimeout(() => {
    state.wakeTimer = null;
    state.wakeAt = null;
    wakeNow();
    // Re-read: it settles the active account against the reset (and emits the
    // move), and the next limit in line (if any) arms the next wake.
    void readAccounts().catch(() => {});
  }, delay);
  state.wakeTimer.unref?.();
}

/**
 * Tell the reset listeners a limit is over: the runs waiting for one
 * (src/lib/coding-agent.ts) and the gateway's order. The wake timer's call, and
 * a usage reading's that lifted a limit (TASK-2515) — which also takes that
 * limit's end off the timer, so nothing else would. Outside the chain.
 */
function wakeNow(): void {
  for (const listener of [...runtime().wakeListeners]) {
    try {
      listener();
    } catch (err) {
      console.error("[anthropic-accounts] a limit-reset listener failed:", err instanceof Error ? err.message : err);
    }
  }
}

/** At boot: read the pool (which migrates and arms the wake) and clear stale handoffs. */
export async function startAnthropicAccounts(): Promise<void> {
  sweepCredentialHandoffs();
  await readAccounts();
}

// ── what surfaces see ───────────────────────────────────────────────────────

export interface AnthropicAccountView {
  id: string;
  label: string;
  email: string | null;
  kind: AnthropicAccountKind;
  /** As of now: a limit whose time has come reads `ok`. */
  status: AnthropicAccountStatus;
  limitedUntil: number | null;
  limitKind: AnthropicLimitKind | null;
  /** 1-based place in the owner's order. */
  priority: number;
  /** The account a run starting now would use. */
  active: boolean;
  addedAt: number;
  lastUsedAt: number | null;
  lastLimitedAt: number | null;
  /**
   * The model weeks spent on it (TASK-2141): runs on those models wait for
   * `until`, everything else goes on — the account is NOT `limited` for them.
   */
  modelLimits?: { family: string; name: string; until: number }[];
  /** Anthropic's last answer about its windows, when one is fresh (readAccountUsage); null for none. */
  usage?: AccountUsageView | null;
}

/**
 * One account's usage as Anthropic last gave it (TASK-2141) — percents and
 * resets only. `weeklyPercent` is the account's own week (`weekly_all`, or
 * `seven_day` of the old shape); `models` every model week
 * (`weekly_scoped`), each only for runs on that model.
 */
export interface AccountUsageView {
  at: number;
  sessionPercent: number | null;
  weeklyPercent: number | null;
  weeklyResetsAt: number | null;
  models: { name: string; family: string | null; percent: number; resetsAt: number | null; spent: boolean }[];
  extraUsage: { enabled: boolean; spendLimitReached: boolean } | null;
}

function usageView(entry: { reading: AnthropicUsageReading | null; at: number } | undefined, now: number): AccountUsageView | null {
  if (!entry?.reading || now - entry.at >= ROOM_TTL_MS) return null;
  const { reading } = entry;
  // The account's own week first: the old shape's Opus and Sonnet weeks are in `windows` too, and can be fuller.
  const week = reading.accountWeek ?? (reading.windows ?? []).filter((w) => w.kind === "weekly").sort((a, b) => b.percent - a.percent)[0] ?? null;
  return {
    at: entry.at,
    sessionPercent: reading.utilization.fiveHour,
    weeklyPercent: reading.utilization.sevenDay ?? week?.percent ?? null,
    weeklyResetsAt: week?.resetsAt ?? null,
    models: (reading.models ?? []).map((m) => ({ name: m.name, family: m.family, percent: m.percent, resetsAt: m.resetsAt, spent: m.spent })),
    extraUsage: reading.extraUsage ? { ...reading.extraUsage } : null,
  };
}

/**
 * Ask Anthropic about every `oauth` account whose last answer is older than
 * ROOM_TTL_MS, for the owner's view (TASK-2141) — at most `budgetMs` waited
 * for: what lands later is in the next view. An account that needs the owner
 * is not asked. Never throws.
 */
export async function refreshPoolUsage(budgetMs = 4_000): Promise<void> {
  try {
    const state = runtime();
    const now = Date.now();
    const file = state.snapshot ?? (await serialised(loadLocked));
    const due = file.accounts.filter((a) => {
      const status = effectiveStatus(a, now);
      const entry = state.room.get(a.id);
      const asked = entry ? entry.askedAt ?? entry.at : undefined;
      return a.kind === "oauth" && status !== "expired" && status !== "revoked" && (asked === undefined || now - asked >= ROOM_TTL_MS);
    });
    if (due.length === 0) return;
    const reads = Promise.all(due.map((a) => readAccountUsage(a.id)));
    const budget = new Promise<void>((resolve) => {
      setTimeout(resolve, budgetMs).unref?.();
    });
    await Promise.race([reads, budget]);
  } catch {
    // The view goes without: an unreadable pool is said by describePool itself.
  }
}

export interface AnthropicPoolView {
  accounts: AnthropicAccountView[];
  health: PoolHealth;
  /** The account every Claude consumer on the box uses now (TASK-1260); null when none can answer. */
  activeAccountId: string | null;
  /** Can a `claude` sign-in be put (back) on the list? */
  loginAvailable: boolean;
  /** The owner's preference: back to the first account once its limit is over. */
  returnToPrimary: boolean;
  /** How the next account is picked when the active one has to move: the owner's order, or the most room. */
  pickMode: PickMode;
  /** The most recent move of the active account and what each consumer did about it — labels and times only. */
  lastSwap: SwapEvent | null;
  /** Whether the chat runs on the pool's Claude accounts, and which one the gateway's order leads with. */
  gateway: { following: boolean; accountId: string | null; label: string | null; since: number | null };
  now: number;
}

/** The pool as a route and the MCP tool may show it: labels and states, never a credential. */
export async function describePool(): Promise<AnthropicPoolView> {
  const now = Date.now();
  const file = await serialised(loadLocked);
  const accounts = file.accounts;
  const active = file.activeId ? accounts.find((a) => a.id === file.activeId) ?? null : null;
  const mirrored = file.gateway ? accounts.find((a) => a.id === file.gateway?.accountId) ?? null : null;
  return {
    accounts: accounts.map((a, i) => ({
      id: a.id,
      label: a.label,
      email: a.email,
      kind: a.kind,
      status: effectiveStatus(a, now),
      limitedUntil: effectiveStatus(a, now) === "limited" ? a.limitedUntil : null,
      limitKind: effectiveStatus(a, now) === "limited" ? a.limitKind : null,
      priority: i + 1,
      active: active?.id === a.id,
      addedAt: a.addedAt,
      lastUsedAt: a.lastUsedAt,
      lastLimitedAt: a.lastLimitedAt,
      modelLimits: activeModelLimits(a, now).map((l) => ({ family: l.family, name: l.name, until: l.until })),
      usage: usageView(runtime().room.get(a.id), now),
    })),
    health: poolHealth(accounts, now),
    activeAccountId: active?.id ?? null,
    loginAvailable: !accounts.some((a) => a.kind === "login") && hasAnthropicLogin(),
    returnToPrimary: file.returnToPrimary,
    pickMode: file.pickMode,
    lastSwap: file.lastSwap ? { ...file.lastSwap, consumers: { ...file.lastSwap.consumers } } : null,
    gateway: {
      following: mirrored !== null,
      accountId: mirrored?.id ?? null,
      label: mirrored?.label ?? null,
      since: mirrored ? file.gateway?.at ?? null : null,
    },
    now,
  };
}

/** Is there any account a run could authenticate with at all (limited or not)? For readiness. */
export async function poolHasCredential(): Promise<{ any: boolean; hasKey: boolean; hasLogin: boolean; hasOAuth: boolean; first: AnthropicAccountKind | null }> {
  const accounts = await readAccounts();
  const now = Date.now();
  // Neither `expired` nor `revoked` is ever handed to a run (see isUsable):
  // counted as live, an account that needs the owner read as "connected".
  const live = accounts.filter((a) => a.status !== "revoked" && a.status !== "expired");
  const usable = pickAccount(accounts, now) ?? live[0] ?? null;
  return {
    any: live.length > 0,
    hasKey: live.some((a) => a.kind === "api_key"),
    hasLogin: live.some((a) => a.kind === "login"),
    hasOAuth: live.some((a) => a.kind === "oauth"),
    first: usable?.kind ?? null,
  };
}

/** Test seam: forget the snapshot, the wake, the chain and every listener. */
export function _resetAnthropicAccountsForTests(): void {
  const state = runtime();
  state.snapshot = null;
  state.chain = Promise.resolve();
  state.credentialLocks.clear();
  state.probes.clear();
  if (state.wakeTimer) clearTimeout(state.wakeTimer);
  state.wakeTimer = null;
  state.wakeAt = null;
  state.wakeListeners.clear();
  state.changeListeners.clear();
  state.room.clear();
  state.roomRead = Promise.resolve();
  state.usageAsks.clear();
}

export { isUsable };
