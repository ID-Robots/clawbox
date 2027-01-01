/**
 * The sign-ins of Settings → Connections at rest (TASK-3709): one file a
 * service in data/, 0600, and one more while a sign-in is under way. Tokens
 * leave this box only towards the service they are for; nothing here is logged.
 */
import { AsyncLocalStorage } from "async_hooks";
import crypto from "crypto";
import fs from "fs/promises";

import { DATA_DIR } from "@/lib/config-store";
import path, { untraced } from "@/lib/runtime-path";
import { knownDetail } from "./details";
import type { ConnectionStatus } from "./status";

export type Service = "microsoft" | "slack";

export interface SignIn {
  /** The account as the service names it: an address, or a name and its workspace. */
  account: string;
  /** null: the service refused this sign-in, and the owner has to make a new one. */
  accessToken: string | null;
  /** When the access token ends; null for one that does not. */
  accessExpiresAt: number | null;
  refreshToken: string | null;
}

export type ConnectionErrorCode =
  | "not_connected" | "sign_in_needed" | "no_answer" | "refused" | "not_found" | "busy" | "bad_request" | "unreadable" | "too_large";

/** What went wrong with a service, in words that never hold what was sent to it. */
export class ConnectionError extends Error {
  readonly detail: string | null;
  /** `busy`: after how many seconds the service takes the next request, when it said so. */
  readonly seconds: number | null;
  constructor(readonly code: ConnectionErrorCode, detail?: unknown, retryAfter?: string | null) {
    super(`connection: ${code}`);
    this.name = "ConnectionError";
    // The service's own short name for it ("not_in_channel"), when it is a known one.
    this.detail = knownDetail(detail);
    this.seconds = retryAfter && /^\d{1,6}$/.test(retryAfter) ? Number(retryAfter) : null;
  }
}

export const signInPath = (service: Service) => path.join(DATA_DIR, `${service}-connect.json`);
export const pendingPath = (service: Service) => path.join(DATA_DIR, `${service}-connect-state.json`);

export function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}
/** What a table says of a name that a service wrote: only what is really in the table, never `constructor`. */
export const lookUp = <T>(table: Record<string, T>, name: unknown): T | undefined => (typeof name === "string" && Object.hasOwn(table, name) ? table[name] : undefined);
export function nonEmpty(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

/** Written beside the file at 0600, on the disk before it takes the file's place: the old sign-in is there until the new one is. */
export async function writePrivate(file: string, value: unknown): Promise<void> {
  await fs.mkdir(path.dirname(file), { recursive: true });
  const tmp = untraced(`${file}.${crypto.randomBytes(6).toString("hex")}.tmp`);
  try {
    const handle = await fs.open(tmp, "wx", 0o600);
    try {
      await handle.writeFile(`${JSON.stringify(value)}\n`);
      await handle.sync();
    } finally {
      await handle.close();
    }
    await fs.rename(tmp, file);
  } catch (err) {
    await fs.rm(tmp, { force: true }).catch(() => {});
    throw err;
  }
}

/** The file's object; null when there is none, or none that can be used. */
export async function readPrivate(file: string): Promise<Record<string, unknown> | null> {
  try {
    const value: unknown = JSON.parse(await fs.readFile(file, "utf-8"));
    return isRecord(value) ? value : null;
  } catch {
    return null;
  }
}

export async function readSignIn(service: Service): Promise<SignIn | null> {
  const raw = await readPrivate(signInPath(service));
  const account = nonEmpty(raw?.account);
  if (!raw || !account) return null;
  return {
    account,
    accessToken: nonEmpty(raw.accessToken),
    accessExpiresAt: typeof raw.accessExpiresAt === "number" ? raw.accessExpiresAt : null,
    refreshToken: nonEmpty(raw.refreshToken),
  };
}
export const saveSignIn = (service: Service, signIn: SignIn) => writePrivate(signInPath(service), signIn);

/** What the card is told. `waiting` looks for a sign-in that is out; without a client id none can be. */
export async function statusOf(service: Service, configured: boolean, waiting: () => Promise<Pick<ConnectionStatus, "code"> | null>): Promise<ConnectionStatus> {
  // Looked for first: a sign-in that ends between the two looks is kept by the second.
  const out = configured ? await waiting() : null;
  const signIn = await readSignIn(service);
  const base = { configured, account: signIn?.account ?? null };
  if (signIn?.accessToken) return { ...base, state: "connected" };
  return out ? { ...base, state: "waiting", ...out } : { ...base, state: signIn ? "expired" : "none" };
}

/** Whether another account is connected than `shown`, the one a page named when it asked to disconnect it. */
export async function isAnother(service: Service, shown: string | null): Promise<boolean> {
  const signIn = await readSignIn(service);
  return shown !== null && signIn !== null && signIn.account !== shown;
}

/** Everything kept of a service is gone after this, a sign-in under way included, and what a write left that the power went out on. */
export async function forgetSignIn(service: Service): Promise<void> {
  await fs.rm(pendingPath(service), { force: true });
  await fs.rm(signInPath(service), { force: true });
  for (const name of await fs.readdir(DATA_DIR)) {
    if (name.startsWith(`${service}-connect`) && name.endsWith(".tmp")) await fs.rm(untraced(path.join(DATA_DIR, name)), { force: true });
  }
}

// One sign-in, renewal or disconnect of a service at a time, whichever route
// asks: a refresh token that changes with every use is used once, and a
// disconnect is never undone by a renewal that was still out. On `globalThis`,
// because every route bundle has its own copy of this module.
const CHAINS = Symbol.for("clawbox.connections");
const chains = ((globalThis as unknown as Record<symbol, Partial<Record<Service, Promise<unknown>>> | undefined>)[CHAINS] ??= {});
export function oneAtATime<T>(service: Service, run: () => Promise<T>): Promise<T> {
  const turn = (chains[service] ?? Promise.resolve()).then(run, run);
  chains[service] = turn.catch(() => {});
  return turn;
}

export type Renewed = Pick<SignIn, "accessToken" | "accessExpiresAt" | "refreshToken">;
/** The tokens in a service's answer, or null. */
export function tokensOf(answer: unknown): (Renewed & { accessToken: string }) | null {
  if (!isRecord(answer)) return null;
  const [accessToken, refreshToken, accessExpiresAt] = [nonEmpty(answer.access_token), nonEmpty(answer.refresh_token), endsAt(answer.expires_in)];
  return accessToken ? { accessToken, refreshToken, accessExpiresAt } : null;
}
/** The service's answer to the refresh token: new tokens, or "refused". Throws when it did not answer. */
export type Renew = (refreshToken: string) => Promise<Renewed | "refused">;

const inUse = new AsyncLocalStorage<Set<string>>();
/** Do `work` and remember the tokens it uses, so that `withoutTokens` can take them out of what comes of it. */
export const watchingTokens = <T>(work: () => Promise<T>): Promise<T> => inUse.run(new Set(), work);
export const tokensIn = ({ accessToken, refreshToken }: Renewed): string[] => [accessToken, refreshToken].filter((token) => token !== null);
/** What a service wrote, without the tokens it was sent: it may repeat them, in a link as well. */
export function withoutTokens(text: string, tokens: Iterable<string> = inUse.getStore() ?? []): string {
  // The longest first, should one be a part of another.
  const forms = [...new Set([...tokens].flatMap((token) => [token, encodeURIComponent(token), JSON.stringify(token).slice(1, -1)]))].sort((a, b) => b.length - a.length);
  return forms.reduce((left, form) => left.replaceAll(form, "[removed]"), text);
}

/** Renewed this long before its end, so that it still holds when it arrives. */
const EARLY_MS = 60_000;

interface Access { token: string; account: string }
/** The access token to use now, renewed when it is ending or when the service has just refused `refused`: then only that account's, never one connected since. */
function accessNow(service: Service, renew: Renew, refused?: Access): Promise<Access> {
  return oneAtATime(service, async () => {
    const signIn = await readSignIn(service);
    if (!signIn) throw new ConnectionError("not_connected");
    for (const token of tokensIn(signIn)) inUse.getStore()?.add(token);
    const { account } = signIn;
    if (refused && refused.account !== account) throw new ConnectionError("refused", "account_changed");
    if (!signIn.accessToken) throw new ConnectionError("sign_in_needed");
    if (signIn.accessToken !== refused?.token && (signIn.accessExpiresAt === null || signIn.accessExpiresAt - Date.now() > EARLY_MS)) return { token: signIn.accessToken, account };
    const renewed = signIn.refreshToken ? await renew(signIn.refreshToken) : "refused";
    if (renewed === "refused" || !renewed.accessToken) {
      await dropTokens(service, signIn);
      throw new ConnectionError("sign_in_needed");
    }
    for (const token of tokensIn(renewed)) inUse.getStore()?.add(token);
    await saveSignIn(service, { ...signIn, ...renewed });
    return { token: renewed.accessToken, account };
  });
}

/** What is left is the account's name, so the page can say who has to sign in again. Nothing asks the service with these tokens any more. */
const dropTokens = (service: Service, signIn: SignIn) =>
  saveSignIn(service, { ...signIn, accessToken: null, accessExpiresAt: null, refreshToken: null });

/** A `use` answers this when the service did not accept the token. */
export const NOT_ACCEPTED = Symbol("not accepted");

/** Use the service: with a token that holds, once more with a new one if it did not, and then never again without the owner. */
export async function withAccess<T>(service: Service, renew: Renew, use: (token: string) => Promise<T | typeof NOT_ACCEPTED>): Promise<T> {
  let access: Access | undefined;
  for (let turn = 0; turn < 2; turn++) {
    access = await accessNow(service, renew, access);
    const answer = await use(access.token);
    if (answer !== NOT_ACCEPTED) return answer;
  }
  await oneAtATime(service, async () => {
    const signIn = await readSignIn(service);
    if (signIn && signIn.accessToken === access?.token) await dropTokens(service, signIn);
  });
  throw new ConnectionError("sign_in_needed");
}

/** The answer to a request to a service: its status and its JSON object; null when nothing usable came. Never follows a redirect: what was sent is a secret. */
export async function askJson(url: string, init: RequestInit): Promise<{ status: number; body: Record<string, unknown> } | null> {
  try {
    const res = await fetch(url, { ...init, redirect: "error", signal: AbortSignal.timeout(20_000) });
    const body: unknown = await res.json();
    return isRecord(body) ? { status: res.status, body } : null;
  } catch {
    return null;
  }
}
export const form = (values: Record<string, string>): RequestInit => ({
  method: "POST",
  headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
  body: new URLSearchParams(values).toString(),
});
/** When a token given for `seconds` ends; null when the service named no end. */
export const endsAt = (seconds: unknown): number | null => (typeof seconds === "number" && seconds > 0 ? Date.now() + seconds * 1000 : null);
