/**
 * Microsoft in Settings → Connections (TASK-4097): the owner's Outlook mail,
 * calendar and OneDrive, signed in through the clawbox.com relay (./relay.ts).
 * Where the relay cannot send the browser back, the device code flow takes its
 * place: the owner types a short code on Microsoft's own page and this box asks
 * Microsoft whether they have. Many companies block that one, so it is only the
 * fallback. docs/agents/connections.md names the pages of Microsoft's that say how.
 */
import { isRelayReturnOrigin } from "@/lib/google-connect";
import type { MicrosoftConnectConfig } from "@/lib/oauth-config";
import { beginRelaySignIn, isRelaySignInOut, takeRelaySignIn } from "./relay";
import type { ConnectionStatus, SignInProblem } from "./status";
import {
  askJson, endsAt, forgetSignIn, form, isAnother, isRecord, lookUp, nonEmpty, oneAtATime, pendingPath, readPrivate, readSignIn, saveSignIn, statusOf, tokensIn, tokensOf, withAccess, withoutTokens, writePrivate,
  ConnectionError, NOT_ACCEPTED, type Renewed,
} from "./store";
import fs from "fs/promises";

/** A sign-in with a code; one through the relay is kept in the same file in its place. */
interface Pending {
  deviceCode: string;
  userCode: string;
  url: string;
  expiresAt: number;
  everyMs: number;
}

async function readPending(): Promise<Pending | null> {
  const raw = await readPrivate(pendingPath("microsoft"));
  const [deviceCode, userCode, url] = [nonEmpty(raw?.deviceCode), nonEmpty(raw?.userCode), nonEmpty(raw?.url)];
  if (!raw || !deviceCode || !userCode || !url || typeof raw.expiresAt !== "number" || typeof raw.everyMs !== "number") return null;
  return { deviceCode, userCode, url, expiresAt: raw.expiresAt, everyMs: raw.everyMs };
}
const clearPending = () => fs.rm(pendingPath("microsoft"), { force: true });

export const microsoftStatus = (config: MicrosoftConnectConfig | null): Promise<ConnectionStatus> => statusOf("microsoft", config !== null, async () => {
  if (await isRelaySignInOut("microsoft")) return {};
  const pending = await readPending();
  if (!pending || pending.expiresAt <= Date.now()) return null;
  const { userCode, url, expiresAt, everyMs } = pending;
  return { code: { userCode, url, expiresAt, everyMs } };
});

/**
 * Why Microsoft said no, by the numbers it puts in `error_codes`
 * (learn.microsoft.com, "Microsoft Entra authentication and authorization
 * error codes") before the name in `error`, which is the same for many of them.
 */
const PROBLEM_OF_CODE: Record<number, SignInProblem> = {
  65001: "admin_needed", 90094: "admin_needed", 90095: "admin_needed",
  50105: "blocked", 53003: "blocked", 530032: "blocked", 530035: "blocked", 530036: "blocked",
  65004: "declined",
  70018: "code_expired", 70019: "code_expired",
  700016: "app_setup", 7000218: "app_setup",
};
const PROBLEM_OF_NAME: Record<string, SignInProblem> = {
  authorization_declined: "declined", access_denied: "declined",
  expired_token: "code_expired", bad_verification_code: "code_expired",
  consent_required: "admin_needed",
  temporarily_unavailable: "no_answer",
  invalid_client: "app_setup", unauthorized_client: "app_setup",
};
function problemOf(body: Record<string, unknown>): SignInProblem {
  const numbers = Array.isArray(body.error_codes) ? body.error_codes : [];
  for (const number of numbers) if (typeof number === "number" && PROBLEM_OF_CODE[number]) return PROBLEM_OF_CODE[number];
  return lookUp(PROBLEM_OF_NAME, body.error) ?? "failed";
}

/** Microsoft's sign-in page for the owner's browser, or no `url`: then the state has a code to type. `origin`: the address they have this box open at, where the relay sends them back to if it may. "already_connected": disconnect first. */
export function startMicrosoft(config: MicrosoftConnectConfig, origin: string): Promise<{ url?: string } | "already_connected" | SignInProblem> {
  return oneAtATime("microsoft", async () => {
    if ((await readSignIn("microsoft"))?.accessToken) return "already_connected";
    if (isRelayReturnOrigin(origin)) {
      return { url: `${config.authorizeUrl}?${new URLSearchParams({
        client_id: config.clientId, response_type: "code", response_mode: "query", redirect_uri: config.redirectUri, scope: config.scopes, prompt: "select_account",
        ...(await beginRelaySignIn("microsoft", origin)),
      })}` };
    }
    const answer = await askJson(config.deviceCodeEndpoint, form({ client_id: config.clientId, scope: config.scopes }));
    if (!answer) return "no_answer";
    const { device_code, user_code, verification_uri, expires_in, interval } = answer.body;
    const [deviceCode, userCode, url, expiresAt] = [nonEmpty(device_code), nonEmpty(user_code), nonEmpty(verification_uri), endsAt(expires_in)];
    // The address becomes a link the owner signs in behind. The device code is what the tokens are given for: never on the page.
    if (answer.status !== 200 || !deviceCode || !userCode || !url?.startsWith("https://") || !expiresAt || `${userCode} ${url}`.includes(deviceCode)) return problemOf(answer.body);
    const everyMs = (typeof interval === "number" && interval > 0 ? interval : 5) * 1000;
    await writePrivate(pendingPath("microsoft"), { deviceCode, userCode, url, expiresAt, everyMs } satisfies Pending);
    return {};
  });
}

/** Microsoft's answer, brought by the relay: the account's name, or why there is none. What Microsoft wrote about it goes no further than its numbers. */
export function finishMicrosoft(config: MicrosoftConnectConfig, query: URLSearchParams): Promise<{ account: string } | SignInProblem> {
  return oneAtATime("microsoft", async () => {
    return await takeRelaySignIn("microsoft", query, async (verifier) => {
      const code = query.get("code");
      if (!code) return problemOf({ error: query.get("error"), error_codes: [...(query.get("error_description") ?? "").matchAll(/AADSTS(\d+)/g)].map(([, number]) => Number(number)) });
      const answer = await askJson(config.tokenEndpoint, form({
        grant_type: "authorization_code", client_id: config.clientId, scope: config.scopes, code, code_verifier: verifier, redirect_uri: config.redirectUri,
      }));
      if (!answer || answer.status === 429 || answer.status >= 500) return "no_answer";
      const tokens = tokensOf(answer.body);
      return answer.status === 200 && tokens ? { account: await keep(config, tokens) } : problemOf(answer.body);
    }) ?? "failed";
  });
}

/** Keep the tokens of a sign-in that is done, and say whose they are. */
async function keep(config: MicrosoftConnectConfig, tokens: Renewed & { accessToken: string }): Promise<string> {
  // Only for the name on the card. The sign-in is done and its code used up: it is not to be lost for that.
  const account = withoutTokens(await accountOf(config, tokens.accessToken) ?? "Microsoft", tokensIn(tokens));
  await saveSignIn("microsoft", { account, ...tokens });
  return account;
}

// Microsoft says how often it may be asked. Every open page asks this box, and
// the box asks Microsoft no sooner than that, whoever asked.
let asked = { deviceCode: "", nextAt: 0, slower: 0 };

/** The code is still good after these. */
const KEEP_WAITING = new Set(["authorization_pending", "slow_down", "temporarily_unavailable"]);

/** Ask Microsoft whether the owner has signed in. The problem, when that ended the sign-in without a connection. */
export function pollMicrosoft(config: MicrosoftConnectConfig): Promise<SignInProblem | "connected" | null> {
  return oneAtATime("microsoft", async () => {
    const pending = await readPending();
    if (!pending) return null;
    if (asked.deviceCode !== pending.deviceCode) asked = { deviceCode: pending.deviceCode, nextAt: 0, slower: 0 };
    // Before the wait: the page is told of a code that ran out by this answer alone.
    if (pending.expiresAt <= Date.now()) {
      await clearPending();
      return "code_expired";
    }
    if (Date.now() < asked.nextAt) return null;
    const answer = await askJson(config.tokenEndpoint, form({
      grant_type: "urn:ietf:params:oauth:grant-type:device_code", client_id: config.clientId, device_code: pending.deviceCode,
    }));
    if (answer?.body.error === "slow_down") asked.slower += 5_000;
    asked.nextAt = Date.now() + pending.everyMs + asked.slower;
    if (!answer || answer.status === 429 || answer.status >= 500 || KEEP_WAITING.has(String(answer.body.error))) return null;
    // The code is used up now, whatever came.
    await clearPending();
    const tokens = tokensOf(answer.body);
    if (answer.status !== 200 || !tokens) return problemOf(answer.body);
    await keep(config, tokens);
    return "connected";
  });
}

/** Microsoft's tokens are not to be read by an app, so the account is asked for. */
async function accountOf(config: MicrosoftConnectConfig, token: string): Promise<string | null> {
  const me = await askJson(`${config.graphOrigin}/v1.0/me?$select=mail,userPrincipalName`, { headers: { Authorization: `Bearer ${token}` } });
  return me?.status === 200 ? nonEmpty(me.body.mail) ?? nonEmpty(me.body.userPrincipalName) : null;
}

/** Microsoft gives a new refresh token with every use and does not end the old one, so a renewal that could not be saved costs nothing. */
async function renew(config: MicrosoftConnectConfig, refreshToken: string): Promise<Renewed | "refused"> {
  const answer = await askJson(config.tokenEndpoint, form({
    grant_type: "refresh_token", client_id: config.clientId, scope: config.scopes, refresh_token: refreshToken,
  }));
  const tokens = answer?.status === 200 ? tokensOf(answer.body) : null;
  if (tokens) return { ...tokens, refreshToken: tokens.refreshToken ?? refreshToken };
  if (answer && answer.status >= 400 && answer.status < 500 && answer.status !== 429 && nonEmpty(answer.body.error) && answer.body.error !== "temporarily_unavailable") return "refused";
  throw new ConnectionError("no_answer");
}

/** Everything kept here goes. Microsoft has no way for an app to take its own permission back, so the page says where the owner does that. False, and nothing goes, when another account than `shown` is connected. */
export const disconnectMicrosoft = (shown: string | null) => oneAtATime("microsoft", async () => {
  if (await isAnother("microsoft", shown)) return false;
  await forgetSignIn("microsoft");
  return true;
});

/** A request to Microsoft Graph as the owner. The answer is OK, or a redirect: nothing here follows one. */
export async function graph(config: MicrosoftConnectConfig | null, address: string, init: { headers?: Record<string, string>; body?: unknown } = {}): Promise<Response> {
  if (!config) throw new ConnectionError("not_connected");
  return withAccess("microsoft", (refreshToken) => renew(config, refreshToken), async (token) => {
    const res = await fetch(`${config.graphOrigin}/v1.0${address}`, {
      method: init.body === undefined ? "GET" : "POST",
      headers: { ...init.headers, ...(init.body === undefined ? {} : { "Content-Type": "application/json" }), Authorization: `Bearer ${token}` },
      ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
      redirect: "manual",
      signal: AbortSignal.timeout(30_000),
    }).catch(() => null);
    if (!res) throw new ConnectionError("no_answer");
    if (res.status === 401) return NOT_ACCEPTED;
    if (res.ok || (res.status >= 300 && res.status < 400)) return res;
    const body: unknown = await res.json().catch(() => null);
    const detail = isRecord(body) && isRecord(body.error) ? body.error.code : null;
    const code = res.status === 404 ? "not_found" : res.status === 429 ? "busy" : res.status === 403 ? "refused" : res.status >= 500 ? "no_answer" : "bad_request";
    throw new ConnectionError(code, detail, res.headers.get("retry-after"));
  });
}

export async function graphJson(config: MicrosoftConnectConfig | null, address: string, init: { headers?: Record<string, string>; body?: unknown } = {}): Promise<Record<string, unknown>> {
  const body: unknown = await (await graph(config, address, init)).json().catch(() => null);
  if (!isRecord(body)) throw new ConnectionError("no_answer");
  return body;
}
