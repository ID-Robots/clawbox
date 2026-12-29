/**
 * Slack in Settings → Connections (TASK-4098): the owner's own Slack, through a
 * user token. OAuth with PKCE and without a client secret: Slack sends the
 * owner's browser to the clawbox.com relay, the relay sends it on to this box,
 * and this box exchanges the code with the verifier that only it has.
 * docs/agents/connections.md has the relay's contract and names the pages of
 * Slack's that say how.
 */
import crypto from "crypto";
import fs from "fs/promises";

import { encodeState, isRelayReturnOrigin } from "@/lib/google-connect";
import type { SlackConnectConfig } from "@/lib/oauth-config";
import type { ConnectionStatus, SignInProblem } from "./status";
import {
  askJson, forgetSignIn, form, isAnother, isRecord, lookUp, nonEmpty, oneAtATime, pendingPath, readPrivate, readSignIn, saveSignIn, statusOf, tokensIn, tokensOf, withAccess, withoutTokens, writePrivate,
  ConnectionError, NOT_ACCEPTED, type ConnectionErrorCode, type Renewed,
} from "./store";

/** How long the owner has at Slack. */
const SIGN_IN_MS = 10 * 60 * 1000;

interface Pending { state: string; verifier: string; expiresAt: number }

async function readPending(): Promise<Pending | null> {
  const raw = await readPrivate(pendingPath("slack"));
  const [state, verifier] = [nonEmpty(raw?.state), nonEmpty(raw?.verifier)];
  return state && verifier && typeof raw?.expiresAt === "number" && raw.expiresAt > Date.now() ? { state, verifier, expiresAt: raw.expiresAt } : null;
}

export const slackStatus = (config: SlackConnectConfig | null): Promise<ConnectionStatus> =>
  statusOf("slack", config !== null, async () => ((await readPending()) ? {} : null));

/** Slack's sign-in page for the owner's browser. `origin`: the address they have this box open at, where the relay sends them back to. */
export async function startSlack(config: SlackConnectConfig, origin: string): Promise<{ url: string } | "already_connected" | SignInProblem> {
  if (!isRelayReturnOrigin(origin)) return "unsupported_address";
  return oneAtATime("slack", async () => {
    if ((await readSignIn("slack"))?.accessToken) return "already_connected";
    const verifier = crypto.randomBytes(32).toString("base64url");
    const state = encodeState(origin, crypto.randomBytes(32).toString("base64url"));
    await writePrivate(pendingPath("slack"), { state, verifier, expiresAt: Date.now() + SIGN_IN_MS } satisfies Pending);
    return { url: `${config.authorizeUrl}?${new URLSearchParams({
      client_id: config.clientId, scope: "", user_scope: config.scopes, redirect_uri: config.redirectUri, state,
      code_challenge: crypto.createHash("sha256").update(verifier).digest("base64url"), code_challenge_method: "S256",
    })}` };
  });
}

function sameText(a: string, b: string): boolean {
  const [one, two] = [Buffer.from(a), Buffer.from(b)];
  return one.length === two.length && crypto.timingSafeEqual(one, two);
}

const PROBLEM_OF: Record<string, SignInProblem> = {
  access_denied: "declined",
  invalid_client_id: "app_setup", bad_client_secret: "app_setup", bad_redirect_uri: "app_setup", oauth_authorization_url_mismatch: "app_setup",
  pkce_not_allowed: "app_setup", no_scopes: "app_setup",
  accesslimited: "blocked", org_login_required: "blocked", team_access_not_granted: "blocked", no_permission: "blocked",
  ratelimited: "no_answer", rate_limited: "no_answer", internal_error: "no_answer", fatal_error: "no_answer", service_unavailable: "no_answer", request_timeout: "no_answer",
};

/** Slack's answer, brought by the relay: the account's name, or why there is none. */
export function finishSlack(config: SlackConnectConfig, query: URLSearchParams): Promise<{ account: string } | SignInProblem> {
  return oneAtATime("slack", async () => {
    const pending = await readPending();
    // An answer to another sign-in leaves the one that is waiting alone.
    if (!pending || !sameText(query.get("state") ?? "", pending.state)) return "failed";
    // Once: whatever comes now, this state opens nothing again.
    await fs.rm(pendingPath("slack"), { force: true });
    const code = query.get("code");
    if (!code) return lookUp(PROBLEM_OF, query.get("error")) ?? "failed";
    const answer = await askJson(`${config.apiUrl}/oauth.v2.access`, form({ client_id: config.clientId, code, code_verifier: pending.verifier, redirect_uri: config.redirectUri }));
    if (!answer) return "no_answer";
    const tokens = answer.body.ok === true ? tokensOf(answer.body.authed_user) : null;
    if (!tokens) return lookUp(PROBLEM_OF, answer.body.error) ?? "failed";
    // Only for the name on the card. Without it the ids Slack has just given do: the permission is there, and is not to be lost.
    const me = (await askJson(`${config.apiUrl}/auth.test`, withToken(tokens.accessToken)))?.body ?? {};
    const { authed_user, team: given } = answer.body;
    const user = nonEmpty(me.user) ?? (isRecord(authed_user) ? nonEmpty(authed_user.id) : null) ?? "Slack";
    const team = nonEmpty(me.team) ?? (isRecord(given) ? nonEmpty(given.name) : null);
    const account = withoutTokens(team ? `${user} (${team})` : user, tokensIn(tokens));
    await saveSignIn("slack", { account, ...tokens });
    return { account };
  });
}

function withToken(token: string, values: Record<string, string> = {}): RequestInit {
  const init = form(values);
  return { ...init, headers: { ...init.headers, Authorization: `Bearer ${token}` } };
}

/** Only when Slack gave a refresh token, which it does with token rotation on: one that is good for one use and 30 days. No secret here either. */
async function renew(config: SlackConnectConfig, refreshToken: string): Promise<Renewed | "refused"> {
  const answer = await askJson(`${config.apiUrl}/oauth.v2.access`, form({ grant_type: "refresh_token", client_id: config.clientId, refresh_token: refreshToken }));
  const tokens = answer?.body.ok === true ? tokensOf(answer.body.authed_user) ?? tokensOf(answer.body) : null;
  if (tokens) return { ...tokens, refreshToken: tokens.refreshToken ?? refreshToken };
  if (answer && answer.status !== 429 && answer.status < 500 && nonEmpty(answer.body.error) && lookUp(PROBLEM_OF, answer.body.error) !== "no_answer") return "refused";
  throw new ConnectionError("no_answer");
}

/** What Slack says of a token it does not take, now or ever again. */
const TOKEN_REFUSED = new Set(["invalid_auth", "not_authed", "token_revoked", "token_expired", "account_inactive"]);
const CODE_OF: Record<string, ConnectionErrorCode> = {
  channel_not_found: "not_found", thread_not_found: "not_found", user_not_found: "not_found",
  invalid_arguments: "bad_request", invalid_cursor: "bad_request", no_text: "bad_request", msg_too_long: "bad_request",
  internal_error: "no_answer", fatal_error: "no_answer", service_unavailable: "no_answer", request_timeout: "no_answer",
  ratelimited: "busy", rate_limited: "busy",
};

/** One of Slack's methods, as the owner. Slack says no with a 200 and `ok: false`, and with a 429 that it was asked too often: that is passed on, never waited for. */
export async function slackCall(config: SlackConnectConfig | null, method: string, values: Record<string, string>): Promise<Record<string, unknown>> {
  if (!config) throw new ConnectionError("not_connected");
  return withAccess("slack", (refreshToken) => renew(config, refreshToken), async (token) => {
    const res = await fetch(`${config.apiUrl}/${method}`, { ...withToken(token, values), redirect: "error", signal: AbortSignal.timeout(30_000) }).catch(() => null);
    if (res?.status === 429) throw new ConnectionError("busy", null, res.headers.get("retry-after"));
    const body: unknown = await res?.json().catch(() => null);
    if (!isRecord(body)) throw new ConnectionError("no_answer");
    if (body.ok === true) return body;
    if (TOKEN_REFUSED.has(String(body.error))) return NOT_ACCEPTED;
    throw new ConnectionError(lookUp(CODE_OF, body.error) ?? "refused", body.error);
  });
}

/** Everything kept here goes, whatever Slack says. Whether Slack ended its side too, which it says of an access token alone: a refresh token may outlive it there. null when there was nothing to end. "another", and nothing goes, when another account than `shown` is connected. */
export async function disconnectSlack(config: SlackConnectConfig | null, shown: string | null): Promise<boolean | null | "another"> {
  // In turn, so a sign-in that is being finished is ended too, and one that comes back from Slack after this finds nothing to finish.
  const signIn = await oneAtATime("slack", async () => {
    if (await isAnother("slack", shown)) return "another";
    await fs.rm(pendingPath("slack"), { force: true });
    return readSignIn("slack");
  });
  if (signIn === "another") return signIn;
  const revoked = signIn?.accessToken
    // A token Slack takes no more is one that has ended.
    ? await slackCall(config, "auth.revoke", {}).then((answer) => answer.revoked === true && !signIn.refreshToken, (err: unknown) => err instanceof ConnectionError && err.code === "sign_in_needed")
    : null;
  await oneAtATime("slack", () => forgetSignIn("slack"));
  return revoked;
}
