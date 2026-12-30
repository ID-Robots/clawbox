/**
 * Centralized OAuth provider credentials.
 * All providers use public client IDs embedded in open-source CLIs.
 */

// ── Auth-code (browser redirect) flow ──

export interface OAuthProviderConfig {
  clientId: string;
  clientSecret?: string;
  redirectUri: string;
  tokenEndpoint: string;
}

export interface OAuthAuthorizeConfig extends OAuthProviderConfig {
  scopes: string;
  authorizeUrl: string;
  extraParams?: Record<string, string>;
}

// ── OpenAI constants (used in multiple configs below) ──

export const OPENAI_CLIENT_ID = "app_EMoamEEZ73f0CkXaXp7hrann";
export const OPENAI_ISSUER = "https://auth.openai.com";
export const OPENAI_DEVICE_TOKEN_URL = `${OPENAI_ISSUER}/api/accounts/deviceauth/token`;
export const OPENAI_REDIRECT_URI = `${OPENAI_ISSUER}/deviceauth/callback`;
export const OPENAI_TOKEN_URL = `${OPENAI_ISSUER}/oauth/token`;

// ── Google Gemini CLI public credentials ──
// Installed-app client — secret is not confidential per Google's OAuth docs.
// Source: https://github.com/google-gemini/gemini-cli (packages/core/src/code_assist/oauth2.ts)
// Loaded from env vars (set by install.sh from .env.example).
export const GOOGLE_CLIENT_ID = process.env.GOOGLE_OAUTH_CLIENT_ID ?? "";
export const GOOGLE_CLIENT_SECRET = process.env.GOOGLE_OAUTH_CLIENT_SECRET ?? "";
export const isGoogleConfigured = !!(GOOGLE_CLIENT_ID && GOOGLE_CLIENT_SECRET);
const GOOGLE_SCOPES =
  "https://www.googleapis.com/auth/cloud-platform https://www.googleapis.com/auth/userinfo.email https://www.googleapis.com/auth/userinfo.profile";

// ── ClawBox's own Google client ("Connect Google": Calendar + Drive) ──
// A SEPARATE client from the Gemini CLI one above: other scopes, its own consent
// screen and its own Google verification. It is not an AI-model provider, so it
// stays out of OAUTH_PROVIDERS below — the ai-models oauth routes cannot reach
// it. The client id and secret come from the box's .env (the file install.sh and
// the portal provision), never from this repo, and are read at call time.
// docs/agents/google-connect.md has the whole flow and the relay contract.

/** The only scopes "Connect Google" asks for. No Gmail scope, anywhere. */
export const GOOGLE_CONNECT_SCOPES = [
  "https://www.googleapis.com/auth/calendar.readonly",
  "https://www.googleapis.com/auth/calendar.events",
  "https://www.googleapis.com/auth/drive.file",
] as const;

/**
 * Where Google sends the browser after consent: the clawbox.com relay, which
 * bounces it back to the box the sign-in started on. A box is reached on a LAN
 * address or its tunnel, neither of which a Google client can list.
 */
export const GOOGLE_CONNECT_DEFAULT_RELAY = "https://clawbox.com/oauth/google/callback";

type Env = Record<string, string | undefined>;

export interface GoogleConnectOAuthConfig extends OAuthAuthorizeConfig {
  clientSecret: string;
  /** Google's revoke endpoint. */
  revokeEndpoint: string;
  /** The origin of the Google APIs the account's email is read from. */
  apiOrigin: string;
}

/** A loopback http(s) origin, or null: the client secret never goes to another host. */
function loopbackOrigin(raw: string | undefined): string | null {
  if (!raw?.trim()) return null;
  try {
    const url = new URL(raw.trim());
    const loopback = url.hostname === "127.0.0.1" || url.hostname === "localhost" || url.hostname === "[::1]";
    return loopback && (url.protocol === "http:" || url.protocol === "https:") ? url.origin : null;
  } catch {
    return null;
  }
}

/**
 * ClawBox's Google client, or null while the box has none provisioned.
 * CLAWBOX_GOOGLE_API_ORIGIN replaces every Google host (token, revoke, the
 * APIs) — for an on-device test against a loopback stand-in only.
 */
export function googleConnectOAuth(env: Env = process.env): GoogleConnectOAuthConfig | null {
  const clientId = env.CLAWBOX_GOOGLE_CLIENT_ID?.trim() ?? "";
  const clientSecret = env.CLAWBOX_GOOGLE_CLIENT_SECRET?.trim() ?? "";
  if (!clientId || !clientSecret) return null;
  let redirectUri = GOOGLE_CONNECT_DEFAULT_RELAY;
  const relay = env.CLAWBOX_GOOGLE_REDIRECT_URI?.trim();
  if (relay) {
    try {
      if (new URL(relay).protocol === "https:") redirectUri = relay;
    } catch {
      // Not a URL: the default relay rather than an address Google refuses.
    }
  }
  const stub = loopbackOrigin(env.CLAWBOX_GOOGLE_API_ORIGIN);
  return {
    clientId,
    clientSecret,
    redirectUri,
    tokenEndpoint: stub ? `${stub}/token` : "https://oauth2.googleapis.com/token",
    revokeEndpoint: stub ? `${stub}/revoke` : "https://oauth2.googleapis.com/revoke",
    apiOrigin: stub || "https://www.googleapis.com",
    scopes: GOOGLE_CONNECT_SCOPES.join(" "),
    authorizeUrl: "https://accounts.google.com/o/oauth2/v2/auth",
    extraParams: {
      // A refresh token every time: the agent's tools refresh on their own.
      access_type: "offline",
      prompt: "consent",
    },
  };
}

// ── ClawBox's own apps at Microsoft and Slack (Settings → Connections) ──
// Not leaked keys: both are the public ids of public clients (PKCE at both,
// and a device code at Microsoft). Each is shown to whoever signs in, and there is no
// secret that belongs to it. The box's .env can name another id, or `off`.
const MICROSOFT_CONNECT_DEFAULT_CLIENT_ID = "abe52861-9f62-4b5c-8bc7-0a0cd43a62a2";
const SLACK_CONNECT_DEFAULT_CLIENT_ID = "4295345919840.13013058614823";

/** The id from .env, the built-in one when that is unset or empty, or null when it is `off`. */
function connectClientId(raw: string | undefined, builtIn: string): string | null {
  const id = raw?.trim() || builtIn;
  return id.toLowerCase() === "off" ? null : id;
}

/** The relay from .env, or the usual one when that is unset or not https. */
function connectRelay(raw: string | undefined, usual: string): string {
  const relay = raw?.trim() ?? "";
  return relay.startsWith("https://") && URL.canParse(relay) ? relay : usual;
}

// ── Microsoft ──
// PKCE instead of a secret, and a device code where the relay cannot send the browser back. docs/agents/connections.md has the whole flow.

/** All that is asked for: no Mail.Send, no Teams. `offline_access` is the refresh token. */
export const MICROSOFT_CONNECT_SCOPES = ["User.Read", "Mail.Read", "Calendars.ReadWrite", "Files.Read", "offline_access"] as const;
const MICROSOFT_CONNECT_DEFAULT_RELAY = "https://clawbox.com/oauth/microsoft/callback";

export interface MicrosoftConnectConfig {
  clientId: string;
  redirectUri: string;
  scopes: string;
  authorizeUrl: string;
  deviceCodeEndpoint: string;
  tokenEndpoint: string;
  /** The origin of Microsoft Graph: mail, calendar and files. */
  graphOrigin: string;
}

/** ClawBox's app at Microsoft, or null when CLAWBOX_MICROSOFT_CLIENT_ID is `off`. CLAWBOX_MICROSOFT_REDIRECT_URI names another relay (https), CLAWBOX_MICROSOFT_API_ORIGIN a loopback stand-in for every Microsoft host this box asks, for tests. */
export function microsoftConnectOAuth(env: Env = process.env): MicrosoftConnectConfig | null {
  const clientId = connectClientId(env.CLAWBOX_MICROSOFT_CLIENT_ID, MICROSOFT_CONNECT_DEFAULT_CLIENT_ID);
  if (!clientId) return null;
  const stub = loopbackOrigin(env.CLAWBOX_MICROSOFT_API_ORIGIN);
  // `common`: work, school and personal accounts alike.
  const page = "https://login.microsoftonline.com/common/oauth2/v2.0";
  const login = stub ? `${stub}/common/oauth2/v2.0` : page;
  return {
    clientId,
    redirectUri: connectRelay(env.CLAWBOX_MICROSOFT_REDIRECT_URI, MICROSOFT_CONNECT_DEFAULT_RELAY),
    scopes: MICROSOFT_CONNECT_SCOPES.join(" "),
    authorizeUrl: `${page}/authorize`,
    deviceCodeEndpoint: `${login}/devicecode`,
    tokenEndpoint: `${login}/token`,
    graphOrigin: stub ?? "https://graph.microsoft.com",
  };
}

// ── Slack ──
// PKCE instead of a secret. docs/agents/connections.md.

/** What the owner's own user token may do; no bot is asked for. Each one is used by a tool in src/lib/connections/slack-actions.ts. */
export const SLACK_CONNECT_SCOPES = ["search:read", "channels:read", "groups:read", "channels:history", "groups:history", "users:read", "chat:write"] as const;
const SLACK_CONNECT_DEFAULT_RELAY = "https://clawbox.com/oauth/slack/callback";

export interface SlackConnectConfig {
  clientId: string;
  redirectUri: string;
  scopes: string;
  authorizeUrl: string;
  /** Slack's methods are `<apiUrl>/<method>`. */
  apiUrl: string;
}

/** ClawBox's app at Slack, or null when CLAWBOX_SLACK_CLIENT_ID is `off`. CLAWBOX_SLACK_REDIRECT_URI names another relay (https), CLAWBOX_SLACK_API_ORIGIN a loopback stand-in for Slack's API, for tests. */
export function slackConnectOAuth(env: Env = process.env): SlackConnectConfig | null {
  const clientId = connectClientId(env.CLAWBOX_SLACK_CLIENT_ID, SLACK_CONNECT_DEFAULT_CLIENT_ID);
  if (!clientId) return null;
  return {
    clientId,
    redirectUri: connectRelay(env.CLAWBOX_SLACK_REDIRECT_URI, SLACK_CONNECT_DEFAULT_RELAY),
    scopes: SLACK_CONNECT_SCOPES.join(","),
    authorizeUrl: "https://slack.com/oauth/v2/authorize",
    apiUrl: `${loopbackOrigin(env.CLAWBOX_SLACK_API_ORIGIN) ?? "https://slack.com"}/api`,
  };
}

export const OAUTH_PROVIDERS: Record<string, OAuthAuthorizeConfig> = {
  anthropic: {
    clientId: "9d1c250a-e61b-44d9-88ed-5944d1962f5e",
    redirectUri: "https://console.anthropic.com/oauth/code/callback",
    tokenEndpoint: "https://console.anthropic.com/v1/oauth/token",
    scopes:
      "org:create_api_key user:profile user:inference user:sessions:claude_code user:mcp_servers",
    authorizeUrl: "https://claude.ai/oauth/authorize",
  },
  openai: {
    clientId: OPENAI_CLIENT_ID,
    redirectUri: "http://localhost:1455/auth/callback",
    tokenEndpoint: OPENAI_TOKEN_URL,
    scopes: "openid profile email offline_access",
    authorizeUrl: "https://auth.openai.com/oauth/authorize",
    extraParams: {
      audience: "https://api.openai.com/v1",
      id_token_add_organizations: "true",
      codex_cli_simplified_flow: "true",
      originator: "codex_cli_rs",
    },
  },
  google: {
    clientId: GOOGLE_CLIENT_ID,
    clientSecret: GOOGLE_CLIENT_SECRET,
    redirectUri: "https://codeassist.google.com/authcode",
    tokenEndpoint: "https://oauth2.googleapis.com/token",
    scopes: GOOGLE_SCOPES,
    authorizeUrl: "https://accounts.google.com/o/oauth2/v2/auth",
    extraParams: {
      access_type: "offline",
      prompt: "consent",
    },
  },
};

// ── Device-code flow (OpenAI) ──

export interface DeviceAuthProviderConfig {
  clientId: string;
  deviceCodeUrl: string;
  verificationUrl?: string;
  scope?: string;
  requestFormat: "json" | "form";
  responseFields: {
    deviceId: string;
    userCode: string;
    interval: string;
  };
}

export const DEVICE_AUTH_PROVIDERS: Record<string, DeviceAuthProviderConfig> = {
  openai: {
    clientId: OPENAI_CLIENT_ID,
    deviceCodeUrl: `${OPENAI_ISSUER}/api/accounts/deviceauth/usercode`,
    verificationUrl: `${OPENAI_ISSUER}/codex/device`,
    requestFormat: "json",
    responseFields: {
      deviceId: "device_auth_id",
      userCode: "user_code",
      interval: "interval",
    },
  },
};

