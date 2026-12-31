/**
 * "Connect Google" (TASK-1731): the owner's Google Calendar and Drive for the
 * agent, through ClawBox's own Google client — no Google Cloud project of the
 * owner's. Scopes: GOOGLE_CONNECT_SCOPES (calendar.readonly, calendar.events,
 * drive.file); never Gmail. The tokens stay on this box: they travel only
 * between this box and Google.
 *
 * The flow (the whole contract is docs/agents/google-connect.md):
 *  1. start: a PKCE verifier and a state, kept here at 0600. The state carries
 *     the origin the owner's browser reached the box on, because Google can
 *     only send the browser to the one registered address — the clawbox.com
 *     relay — and the relay sends it on to
 *     `<origin>/setup-api/google/connect/callback`, path fixed by the relay.
 *  2. callback: the state must be the one stored (one use, 10 minutes); the
 *     code is exchanged with Google by this box, with the verifier the relay
 *     never saw.
 *  3. the grant is handed to the agent's runtime in the shape its own Google
 *     tool reads:
 *     - OpenClaw: the bundled `gog` skill (requires the `gog` binary). gog's
 *       OWN commands write its files — `auth credentials` (the client, under
 *       the named client "clawbox", so an owner's own client stays the
 *       default), `auth import` (the refresh token into gog's file keyring,
 *       and the account → client mapping) — and `skills.entries.gog` turns
 *       the skill on, with the keyring password in the gateway's environment
 *       (`env.vars`; connectGogSkill in openclaw-config.ts says why). gog is a
 *       pinned, checksummed release fetched into ~/.local/bin when missing:
 *       OpenClaw's only install recipe for it is Homebrew.
 *     - Hermes: the bundled google-workspace skill reads `google_token.json`
 *       and `google_client_secret.json` under HERMES_HOME and has no command
 *       that imports them, so they are written in the shapes its own setup
 *       leaves; register-mcp.sh takes the skill off `skills.disabled` while a
 *       grant made here is on the box.
 *  4. disconnect, only when the owner presses it: revoke at Google (one client
 *     for every box, so this signs the account out of every ClawBox), then
 *     gog's own `auth remove` / `auth credentials remove`, the Hermes files,
 *     and the config put back. A refused sign-in is never revoked.
 *
 * data/google-connect.json is the record of what a connect did (0600, with the
 * refresh token so a disconnect can revoke it even when gog is gone).
 */

import { execFile } from "child_process";
import crypto from "crypto";
import fs from "fs/promises";
import net from "net";
import os from "os";

import { harnessesHere, restartHermesGatewayIfRunning } from "@/lib/clawbox-mcp-registration";
import { DATA_DIR, resolveConfigRoot } from "@/lib/config-store";
import { googleConnectEnabled } from "@/lib/google-connect-switch";
import { hermesHome } from "@/lib/hermes-env";
import { GOOGLE_CONNECT_SCOPES, type GoogleConnectOAuthConfig } from "@/lib/oauth-config";
import {
  connectGogSkill,
  disconnectGogSkill,
  readGogKeyringPassword,
  type GogSkillChange,
} from "@/lib/openclaw-config";
import { refreshSkillsCache } from "@/lib/openclaw-skill-info";
import path, { untraced } from "./runtime-path";

export const GOOGLE_CONNECT_STATE_PATH = path.join(DATA_DIR, "google-connect-state.json");
export const GOOGLE_CONNECT_RECORD_PATH = path.join(DATA_DIR, "google-connect.json");
/** How long a started sign-in may take to come back through the relay. */
export const GOOGLE_CONNECT_STATE_TTL_MS = 10 * 60 * 1000;
/** The path the relay sends the browser to, on the origin the state names. */
export const GOOGLE_CONNECT_CALLBACK_PATH = "/setup-api/google/connect/callback";

export const GOOGLE_TOKEN_FILE = "google_token.json";
export const GOOGLE_CLIENT_SECRET_FILE = "google_client_secret.json";
const DEFAULT_REVOKE_URI = "https://oauth2.googleapis.com/revoke";
const AUTH_URI = "https://accounts.google.com/o/oauth2/auth";
const REGISTER_SCRIPT = path.join("scripts", "register-mcp.sh");

const CALENDAR_READ = "https://www.googleapis.com/auth/calendar.readonly";
const CALENDAR_EVENTS = "https://www.googleapis.com/auth/calendar.events";
const DRIVE_FILE = "https://www.googleapis.com/auth/drive.file";

/** gog's named client for ClawBox's Google client; an owner's own stays "default". */
export const GOG_CLIENT = "clawbox";
/** The gogcli release fetched when the box has no `gog` (github.com/openclaw/gogcli). */
export const GOG_VERSION = "0.48.2";
const GOG_SHA256: Record<string, string> = {
  arm64: "1c6e36aab691910e7eb22098cabe8708fcc3c0bbd88b7254fc50dfccb0163553",
  amd64: "c7b36811552604714006891a5856feb8cfb98b580e9a5eec1888b554acc5cba1",
};

function homeDir(): string {
  return process.env.HOME || "/home/clawbox";
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function nonEmpty(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function base64url(buf: Buffer): string {
  return buf.toString("base64url");
}

/** Write JSON at 0600 by temp file + rename, so a reader never sees half of it. */
async function writePrivateJson(file: string, value: unknown): Promise<void> {
  await fs.mkdir(path.dirname(file), { recursive: true });
  const tmp = untraced(`${file}.clawbox.${crypto.randomBytes(6).toString("hex")}.tmp`);
  try {
    await fs.writeFile(tmp, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600, flag: "wx" });
    await fs.rename(tmp, file);
  } catch (err) {
    await fs.rm(tmp, { force: true }).catch(() => {});
    throw err;
  }
}

/** The parsed file, or null when it is absent, unreadable or not a JSON object. */
async function readJsonObject(file: string): Promise<Record<string, unknown> | null> {
  try {
    const value: unknown = JSON.parse(await fs.readFile(file, "utf-8"));
    return isRecord(value) ? value : null;
  } catch {
    return null;
  }
}

async function unlinkIfPresent(file: string): Promise<void> {
  await fs.unlink(file).catch((err: NodeJS.ErrnoException) => {
    if (err?.code !== "ENOENT") throw err;
  });
}

// ── Where the relay may send the browser back to ──

const LABEL = "[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?";
const LOCAL_RE = new RegExp(`^${LABEL}\\.local$`);

function isPrivateIpv4(ip: string): boolean {
  const [a, b] = ip.split(".").map(Number);
  return a === 10 || a === 127 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168)
    || (a === 169 && b === 254) || (a === 100 && b >= 64 && b <= 127);
}

function isPrivateIpv6(ip: string): boolean {
  const lower = ip.toLowerCase();
  if (lower === "::1") return true;
  const first = parseInt(lower.split(":")[0] || "0", 16);
  return (first & 0xfe00) === 0xfc00 || (first & 0xffc0) === 0xfe80;
}

/**
 * Is `origin` one the clawbox.com relay sends a browser back to? The relay
 * applies this same rule (docs/agents/google-connect.md): an address only the
 * owner's own network answers for — a private or loopback IP, `localhost` or
 * `<name>.local`. Never a public name, a `ts.net` or `clawbox.tech` one
 * included: whoever starts a sign-in picks where its code is sent, so a name
 * anyone can put a server behind would hand a stranger the code of an owner
 * they talked into approving.
 */
export function isRelayReturnOrigin(origin: string): boolean {
  let url: URL;
  try {
    url = new URL(origin);
  } catch {
    return false;
  }
  if (url.origin !== origin) return false;
  if (url.protocol !== "https:" && url.protocol !== "http:") return false;
  const host = url.hostname;
  if (host === "localhost" || LOCAL_RE.test(host)) return true;
  if (net.isIPv4(host)) return isPrivateIpv4(host);
  if (host.startsWith("[") && host.endsWith("]") && net.isIPv6(host.slice(1, -1))) return isPrivateIpv6(host.slice(1, -1));
  return false;
}

/** The state Google echoes back: `v1.<base64url(origin)>.<nonce>`; the relay reads the middle part. */
export function encodeState(origin: string, nonce: string): string {
  return `v1.${Buffer.from(origin, "utf-8").toString("base64url")}.${nonce}`;
}

// ── The pending sign-in ──

interface PendingSignIn {
  state: string;
  codeVerifier: string;
  clientId: string;
  redirectUri: string;
  createdAt: number;
}

async function readPending(): Promise<PendingSignIn | null> {
  const raw = await readJsonObject(GOOGLE_CONNECT_STATE_PATH);
  if (!raw) return null;
  const { state, codeVerifier, clientId, redirectUri, createdAt } = raw;
  if (
    typeof state !== "string" || typeof codeVerifier !== "string" || typeof clientId !== "string"
    || typeof redirectUri !== "string" || typeof createdAt !== "number" || !Number.isFinite(createdAt)
  ) return null;
  return { state, codeVerifier, clientId, redirectUri, createdAt };
}

function isFresh(pending: PendingSignIn): boolean {
  const age = Date.now() - pending.createdAt;
  return age >= 0 && age <= GOOGLE_CONNECT_STATE_TTL_MS;
}

async function clearPending(): Promise<void> {
  await fs.unlink(GOOGLE_CONNECT_STATE_PATH).catch(() => {});
}

function sameSecret(a: string, b: string): boolean {
  const x = Buffer.from(a, "utf-8");
  const y = Buffer.from(b, "utf-8");
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

/**
 * Take the pending sign-in `state` names, exactly once: the file is renamed to
 * a one-off name, which only one caller can do — in this process or in another
 * server on the same data/. "gone": already taken; "failed": it could not be
 * taken; "replaced": what was taken is a newer start's, put back unless newer
 * still.
 */
async function claimPending(state: string): Promise<"claimed" | "gone" | "failed" | "replaced"> {
  const claimed = untraced(`${GOOGLE_CONNECT_STATE_PATH}.claimed.${crypto.randomBytes(6).toString("hex")}`);
  try {
    await fs.rename(GOOGLE_CONNECT_STATE_PATH, claimed);
  } catch (err) {
    return (err as NodeJS.ErrnoException)?.code === "ENOENT" ? "gone" : "failed";
  }
  const taken = await readJsonObject(claimed);
  const ours = typeof taken?.state === "string" && sameSecret(taken.state, state);
  if (!ours) await fs.link(claimed, GOOGLE_CONNECT_STATE_PATH).catch(() => {});
  await fs.rm(claimed, { force: true }).catch(() => {});
  return ours ? "claimed" : "replaced";
}

// One start, callback or disconnect at a time: each sees the pending sign-in
// and the record as the one before it left them, so a state is claimed once, a
// callback never removes a newer start's state, and a disconnect waits for a
// callback already exchanging its code instead of answering before it lands.
// On `globalThis`, so every route bundle of this one server process shares it.
// `finishing`: a callback matched its state and has not finished — still a
// sign-in in progress.
const FLOW_KEY = Symbol.for("clawbox.google-connect-flow");
/** `callbacks`: how many callbacks have started finishing, so a status read can tell one ran under it. */
type Flow = { chain: Promise<unknown>; finishing: boolean; callbacks: number };
const flow: Flow = ((globalThis as unknown as Record<symbol, Flow | undefined>)[FLOW_KEY] ??= {
  chain: Promise.resolve(),
  finishing: false,
  callbacks: 0,
});
function serialized<T>(fn: () => Promise<T>): Promise<T> {
  const run = flow.chain.then(fn, fn);
  flow.chain = run.catch(() => {});
  return run;
}

// ── The record of a connect ──

interface ConnectRecord {
  email: string;
  scopes: string[];
  clientId: string;
  refreshToken: string;
  connectedAt: string;
  /** What the OpenClaw half changed, or null when it was not done. */
  openclaw: GogConnectChange | null;
  /** The Hermes half was done; `clientSecretWritten` = the client file is ours. */
  hermes: { clientSecretWritten: boolean } | null;
  /**
   * Only on an undo_incomplete record: a half the failed connect started and
   * did not finish, so Disconnect cleans what it wrote. gog's keyring password
   * when the connect made it up (no config holds it yet), and its keyring switch.
   */
  gogStarted?: { password: string | null; keyringSet: boolean };
  hermesStarted?: boolean;
}

function isGogChange(value: unknown): value is GogConnectChange {
  return isRecord(value) && (value.enabledBefore === null || typeof value.enabledBefore === "boolean")
    && typeof value.addedPassword === "boolean" && typeof value.addedAccount === "boolean"
    && typeof value.keyringSet === "boolean";
}

async function readRecord(): Promise<ConnectRecord | null> {
  const raw = await readJsonObject(GOOGLE_CONNECT_RECORD_PATH);
  if (!raw) return null;
  const email = nonEmpty(raw.email);
  const refreshToken = nonEmpty(raw.refreshToken);
  const clientId = nonEmpty(raw.clientId);
  if (!email || !refreshToken || !clientId) return null;
  const scopes = Array.isArray(raw.scopes) ? raw.scopes.filter((s): s is string => typeof s === "string") : [];
  const hermes = isRecord(raw.hermes) ? { clientSecretWritten: raw.hermes.clientSecretWritten === true } : null;
  const gogStarted = isRecord(raw.gogStarted) && typeof raw.gogStarted.keyringSet === "boolean"
    ? { password: nonEmpty(raw.gogStarted.password), keyringSet: raw.gogStarted.keyringSet }
    : undefined;
  return {
    email,
    scopes,
    clientId,
    refreshToken,
    connectedAt: nonEmpty(raw.connectedAt) ?? "",
    openclaw: isGogChange(raw.openclaw) ? raw.openclaw : null,
    hermes,
    ...(gogStarted ? { gogStarted } : {}),
    ...(raw.hermesStarted === true ? { hermesStarted: true } : {}),
  };
}

// ── Hermes' google-workspace files ──

export function googleTokenPath(): string {
  return path.join(hermesHome(), GOOGLE_TOKEN_FILE);
}

export function googleClientSecretPath(): string {
  return path.join(hermesHome(), GOOGLE_CLIENT_SECRET_FILE);
}

/** The client id of the Google sign-in Hermes holds, when it holds a usable one. */
async function hermesGrantClient(): Promise<string | null> {
  const token = await readJsonObject(googleTokenPath());
  if (!token || !nonEmpty(token.refresh_token)) return null;
  return nonEmpty(token.client_id) ?? "";
}

function clientIdOfSecretFile(secret: Record<string, unknown> | null): string | null {
  if (!secret) return null;
  const inner = isRecord(secret.web) ? secret.web : isRecord(secret.installed) ? secret.installed : null;
  return inner ? nonEmpty(inner.client_id) : null;
}

/** google-auth's expiry: seconds, UTC, a trailing Z. */
function expiryFrom(expiresIn: number | null): string | undefined {
  if (!expiresIn || expiresIn <= 0) return undefined;
  return new Date(Date.now() + expiresIn * 1000).toISOString().replace(/\.\d+Z$/, "Z");
}

async function writeHermesGrant(
  config: GoogleConnectOAuthConfig,
  grant: { accessToken: string; refreshToken: string; expiresIn: number | null; scopes: string[] },
): Promise<{ clientSecretWritten: boolean }> {
  const expiry = expiryFrom(grant.expiresIn);
  await writePrivateJson(googleTokenPath(), {
    token: grant.accessToken,
    refresh_token: grant.refreshToken,
    token_uri: config.tokenEndpoint,
    client_id: config.clientId,
    client_secret: config.clientSecret,
    scopes: grant.scopes,
    ...(expiry ? { expiry } : {}),
  });
  // An owner's own client file stays: the grant above carries the client it
  // refreshes with, so the skill works either way.
  const file = googleClientSecretPath();
  const existing = await readJsonObject(file);
  const present = await fs.access(file).then(() => true, () => false);
  if (present && clientIdOfSecretFile(existing) !== config.clientId) return { clientSecretWritten: false };
  await writePrivateJson(file, {
    web: {
      client_id: config.clientId,
      client_secret: config.clientSecret,
      auth_uri: AUTH_URI,
      token_uri: config.tokenEndpoint,
      redirect_uris: [config.redirectUri],
    },
  });
  return { clientSecretWritten: true };
}

async function removeHermesGrant(clientId: string, clientSecretWritten: boolean): Promise<void> {
  if ((await hermesGrantClient()) === clientId) await unlinkIfPresent(googleTokenPath());
  if (clientSecretWritten && clientIdOfSecretFile(await readJsonObject(googleClientSecretPath())) === clientId) {
    await unlinkIfPresent(googleClientSecretPath());
  }
}

/**
 * Make Hermes see the change now: re-run register-mcp.sh (it takes the
 * google-workspace skill off `skills.disabled`, or puts it back), then restart
 * a running messaging gateway. False when it did not land; the next boot does.
 */
async function applyHermesSkill(): Promise<boolean> {
  const root = resolveConfigRoot();
  const ran = await new Promise<boolean>((resolve) => {
    execFile("/bin/bash", [path.join(root, REGISTER_SCRIPT)], {
      env: { ...process.env, CLAWBOX_ROOT: root, HOME: homeDir() },
      timeout: 180_000,
      maxBuffer: 1024 * 1024,
    }, (err) => {
      if (err) console.error("[google-connect] register-mcp.sh failed:", err.message);
      resolve(!err);
    });
  });
  if (!ran) return false;
  return (await restartHermesGatewayIfRunning()) !== false;
}

// ── gog (OpenClaw) ──

function isExecutableFile(file: string): Promise<boolean> {
  return fs.stat(file).then(
    async (st) => st.isFile() && (await fs.access(file, fs.constants.X_OK).then(() => true, () => false)),
    () => false,
  );
}

/** ~/.local/bin/gog: on the gateway's PATH (OpenClaw appends ~/.local/bin to it). */
export function gogInstallPath(): string {
  return path.join(homeDir(), ".local", "bin", "gog");
}

/** The `gog` this box already has: ~/.local/bin first, then the PATH. */
async function findGog(): Promise<string | null> {
  if (await isExecutableFile(gogInstallPath())) return gogInstallPath();
  for (const dir of (process.env.PATH ?? "").split(":")) {
    if (!dir || !path.isAbsolute(dir)) continue;
    const candidate = path.join(dir, "gog");
    if (await isExecutableFile(candidate)) return candidate;
  }
  return null;
}

/** Fetch the pinned gogcli release, check its digest, and put `gog` in ~/.local/bin. */
async function installGog(): Promise<string> {
  const arch = process.arch === "arm64" ? "arm64" : process.arch === "x64" ? "amd64" : null;
  if (!arch) throw new Error(`no gogcli release for ${process.arch}`);
  const url = `https://github.com/openclaw/gogcli/releases/download/v${GOG_VERSION}/gogcli_${GOG_VERSION}_linux_${arch}.tar.gz`;
  const res = await fetch(url, { signal: AbortSignal.timeout(300_000) });
  if (!res.ok) throw new Error(`gogcli download answered ${res.status}`);
  const archive = Buffer.from(await res.arrayBuffer());
  const digest = crypto.createHash("sha256").update(archive).digest("hex");
  if (digest !== GOG_SHA256[arch]) throw new Error("gogcli download does not match its pinned sha256");
  const work = await fs.mkdtemp(path.join(os.tmpdir(), "clawbox-gog-"));
  try {
    const archivePath = path.join(work, "gog.tar.gz");
    await fs.writeFile(archivePath, archive, { mode: 0o600 });
    await new Promise<void>((resolve, reject) => {
      execFile("tar", ["-xzf", archivePath, "-C", work, "--no-same-owner", "./gog"], { timeout: 120_000 }, (err) => (err ? reject(err) : resolve()));
    });
    const dest = gogInstallPath();
    await fs.mkdir(path.dirname(dest), { recursive: true });
    const staged = untraced(`${dest}.clawbox.${crypto.randomBytes(6).toString("hex")}.tmp`);
    await fs.copyFile(path.join(work, "gog"), staged);
    await fs.chmod(staged, 0o755);
    await fs.rename(staged, dest);
    return dest;
  } finally {
    await fs.rm(work, { recursive: true, force: true }).catch(() => {});
  }
}

let gogInFlight: Promise<string> | null = null;

/** The `gog` to run, installing the pinned release when the box has none. One install at a time. */
export function ensureGog(): Promise<string> {
  gogInFlight ??= (async () => (await findGog()) ?? (await installGog()))().finally(() => {
    gogInFlight = null;
  });
  return gogInFlight;
}

/** Run gog non-interactively with the keyring password; its stdout, or a throw with its own message. */
function runGog(bin: string, args: string[], password: string, input = ""): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = execFile(bin, args, {
      // Only what gog needs: never the web server's own secrets.
      env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: homeDir(), LANG: "C.UTF-8", GOG_KEYRING_PASSWORD: password } as unknown as NodeJS.ProcessEnv,
      timeout: 60_000,
      maxBuffer: 1024 * 1024,
    }, (err, stdout, stderr) => {
      if (!err) return resolve(String(stdout));
      const said = String(stderr).trim().split("\n")[0] || err.message;
      reject(new Error(`gog ${args.filter((a) => !a.startsWith("--")).slice(0, 3).join(" ")}: ${said.slice(0, 300)}`));
    });
    child.stdin?.on("error", () => {});
    child.stdin?.end(input);
  });
}

function parseJson(text: string): Record<string, unknown> {
  try {
    const value: unknown = JSON.parse(text);
    return isRecord(value) ? value : {};
  } catch {
    return {};
  }
}

/** What the OpenClaw half changed: the openclaw.json change, and whether it set gog's keyring backend. */
export type GogConnectChange = GogSkillChange & { keyringSet: boolean };

/** The account is already in gog under a client of the owner's own: theirs, left alone. */
class GogOwnAccountError extends Error {}

async function gogAccounts(gog: string, password: string): Promise<Record<string, unknown>[]> {
  const list = parseJson(await runGog(gog, ["--no-input", "--json", "auth", "list"], password)).accounts;
  return Array.isArray(list) ? list.filter(isRecord) : [];
}

const sameEmail = (a: Record<string, unknown>, email: string) =>
  typeof a.email === "string" && a.email.toLowerCase() === email.toLowerCase();

async function connectGog(
  config: GoogleConnectOAuthConfig,
  email: string,
  refreshToken: string,
  scopes: string[],
  password: string,
  newPassword: boolean,
  progress: { keyringSet: boolean; writing: boolean },
): Promise<GogConnectChange> {
  const gog = await ensureGog();
  if ((await gogAccounts(gog, password)).some((a) => sameEmail(a, email) && a.client !== GOG_CLIENT)) {
    throw new GogOwnAccountError(email);
  }
  // gog's SKILL.md for a gateway host: the file keyring. "auto" would reach for
  // a desktop keyring the gateway's runs cannot open; a backend the owner
  // picked by name is theirs.
  const keyring = parseJson(await runGog(gog, ["--no-input", "--json", "auth", "keyring"], password));
  const keyringSet = keyring.keyring_backend === "auto" && keyring.source !== "env";
  // Only reads so far: a failure before this line changed nothing in gog.
  progress.writing = true;
  if (keyringSet) {
    // Marked before the command: one that switched the backend and then failed must be put back too.
    progress.keyringSet = true;
    await runGog(gog, ["--no-input", "--json", "auth", "keyring", "file"], password);
  }
  await runGog(
    gog,
    ["--client", GOG_CLIENT, "--no-input", "--json", "auth", "credentials", "-"],
    password,
    JSON.stringify({ web: { client_id: config.clientId, client_secret: config.clientSecret } }),
  );
  const services = [
    scopes.some((s) => s === CALENDAR_READ || s === CALENDAR_EVENTS) ? "calendar" : null,
    scopes.includes(DRIVE_FILE) ? "drive" : null,
  ].filter((s): s is string => s !== null);
  await runGog(
    gog,
    ["--client", GOG_CLIENT, "--no-input", "--force", "--json", "auth", "import", "--email", email,
      "--refresh-token-stdin", "--services", services.join(",")],
    password,
    `${refreshToken}\n`,
  );
  const change = await connectGogSkill({ account: email, addPassword: newPassword ? password : null });
  refreshSkillsCache();
  return { ...change, keyringSet };
}

/**
 * Take the account and ClawBox's client out of gog with its own commands, and
 * put a keyring backend this connect set back to "auto" once nothing else is in
 * the keyring. Answers whether other accounts (the owner's own) remain — and
 * true when there is no gog to ask, so their password and switch are kept.
 */
async function removeFromGog(email: string, password: string, keyringSet: boolean): Promise<boolean> {
  const gog = await findGog();
  if (!gog) return true;
  if ((await gogAccounts(gog, password)).some((a) => a.client === GOG_CLIENT && sameEmail(a, email))) {
    await runGog(gog, ["--client", GOG_CLIENT, "--no-input", "--force", "--json", "auth", "remove", email], password);
  }
  const clients = parseJson(await runGog(gog, ["--no-input", "--json", "auth", "credentials", "list"], password)).clients;
  if (Array.isArray(clients) && clients.some((c) => isRecord(c) && c.client === GOG_CLIENT)) {
    await runGog(gog, ["--client", GOG_CLIENT, "--no-input", "--force", "--json", "auth", "credentials", "remove"], password);
  }
  const othersRemain = (await gogAccounts(gog, password)).length > 0;
  if (keyringSet && !othersRemain) await runGog(gog, ["--no-input", "--json", "auth", "keyring", "auto"], password);
  return othersRemain;
}

async function disconnectGog(email: string, change: GogConnectChange): Promise<void> {
  const othersRemain = await removeFromGog(email, (await readGogKeyringPassword()) ?? "", change.keyringSet);
  await disconnectGogSkill(change, { account: email, othersRemain });
  refreshSkillsCache();
}

// ── Status ──

export interface GoogleConnectStatus {
  /** ClawBox's Google client is provisioned on this box. */
  configured: boolean;
  /** An account connected here is on the box. */
  connected: boolean;
  email: string | null;
  scopes: string[];
  /** A sign-in was started and has not come back yet. */
  pending: boolean;
  /** The assistant runtimes the account is handed to on this box. */
  runtimes: { openclaw: boolean; hermes: boolean };
  /** Hermes holds a Google sign-in the owner made with a client of their own. */
  ownClient: boolean;
  /** Settings shows the card: the flag is on, or there is something here to connect with or to disconnect. */
  shown: boolean;
}

export async function readGoogleConnectStatus(config: GoogleConnectOAuthConfig | null): Promise<GoogleConnectStatus> {
  const here = harnessesHere();
  const read = () => Promise.all([
    readRecord(),
    readPending(),
    here.hermes ? hermesGrantClient() : Promise.resolve(null),
  ]);
  const before = { finishing: flow.finishing, callbacks: flow.callbacks };
  let [stored, pending, hermesClient] = await read();
  // A callback that was finishing, or ran, during the reads may have changed the
  // files under them: once it is done, read once more rather than mix before and after.
  let moved = false;
  if ((before.finishing || flow.callbacks !== before.callbacks) && !flow.finishing) {
    const retryFrom = flow.callbacks;
    [stored, pending, hermesClient] = await read();
    // Another callback ran under the re-read too: answer pending, the card's next poll reads again.
    moved = flow.callbacks !== retryFrom;
  }
  const finishing = flow.finishing || moved;
  // Until a callback is done, what it has written so far is not a connection yet.
  const record = finishing ? null : stored;
  return {
    configured: config !== null,
    connected: record !== null,
    email: record?.email ?? null,
    scopes: record?.scopes ?? [],
    pending: finishing
      || (record === null && pending !== null && isFresh(pending) && pending.clientId === config?.clientId),
    runtimes: here,
    ownClient: !finishing && record === null && hermesClient !== null,
    shown: googleConnectEnabled() || config !== null || stored !== null,
  };
}

// ── Start ──

export type GoogleStartResult =
  | { ok: true; url: string }
  | { ok: false; status: number; code: string; error: string };

/**
 * Begin a sign-in from the page at `origin`. A new start replaces an older one.
 * On OpenClaw the gog binary is fetched meanwhile, so the callback finds it.
 */
export async function startGoogleConnect(config: GoogleConnectOAuthConfig, origin: string): Promise<GoogleStartResult> {
  if (!isRelayReturnOrigin(origin)) {
    return {
      ok: false,
      status: 400,
      code: "unsupported_address",
      error: "Google can be connected only from this ClawBox's local address, on the same network as the box.",
    };
  }
  return serialized(() => startSignIn(config, origin));
}

async function startSignIn(config: GoogleConnectOAuthConfig, origin: string): Promise<GoogleStartResult> {
  const here = harnessesHere();
  if ((await readRecord()) !== null) {
    return { ok: false, status: 409, code: "already_connected", error: "A Google account is already connected. Disconnect it first." };
  }
  if (here.hermes && (await hermesGrantClient()) !== null) {
    return {
      ok: false,
      status: 409,
      code: "own_client",
      error: "Hermes already holds a Google sign-in made with your own Google client. Remove it there first.",
    };
  }
  const codeVerifier = base64url(crypto.randomBytes(32));
  const codeChallenge = base64url(crypto.createHash("sha256").update(codeVerifier).digest());
  const state = encodeState(origin, base64url(crypto.randomBytes(32)));
  const pending: PendingSignIn = {
    state,
    codeVerifier,
    clientId: config.clientId,
    redirectUri: config.redirectUri,
    createdAt: Date.now(),
  };
  await writePrivateJson(GOOGLE_CONNECT_STATE_PATH, pending);
  if (here.openclaw) {
    ensureGog().catch((err) => console.error("[google-connect] gog is not available:", err instanceof Error ? err.message : err));
  }
  const params = new URLSearchParams({
    client_id: config.clientId,
    response_type: "code",
    redirect_uri: config.redirectUri,
    scope: config.scopes,
    code_challenge: codeChallenge,
    code_challenge_method: "S256",
    state,
    ...(config.extraParams ?? {}),
  });
  return { ok: true, url: `${config.authorizeUrl}?${params.toString()}` };
}

// ── Callback ──

export type GoogleConnectResult =
  | { ok: true; email: string; scopes: string[] }
  | { ok: false; status: number; code: string; error: string };

function fail(status: number, code: string, error: string): GoogleConnectResult {
  return { ok: false, status, code, error };
}

/**
 * Ask Google to forget a grant: "revoked", "gone" (Google's 400 `invalid_token`:
 * the token is already revoked or expired) or "unreachable" (no answer, Google's
 * own error, or a refusal that does not say the token is gone).
 */
async function revokeAtGoogle(endpoint: string, token: string): Promise<"revoked" | "gone" | "unreachable"> {
  try {
    const res = await fetch(endpoint, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ token }).toString(),
      // The token is in the body: never let a redirect carry it anywhere else.
      redirect: "error",
      signal: AbortSignal.timeout(10_000),
    });
    if (res.ok) return "revoked";
    if (res.status !== 400) return "unreachable";
    const body = await res.json().catch(() => null) as unknown;
    return isRecord(body) && body.error === "invalid_token" ? "gone" : "unreachable";
  } catch {
    return "unreachable";
  }
}

async function getJson(url: string, accessToken: string): Promise<Record<string, unknown> | null> {
  try {
    const res = await fetch(url, {
      headers: { Authorization: `Bearer ${accessToken}` },
      signal: AbortSignal.timeout(15_000),
    });
    if (!res.ok) return null;
    const body: unknown = await res.json();
    return isRecord(body) ? body : null;
  } catch {
    return null;
  }
}

function asEmail(value: unknown): string | null {
  const s = nonEmpty(value);
  return s && s.length <= 254 && /^[^\s@]+@[^\s@]+$/.test(s) ? s : null;
}

/** The account's address, from Drive (drive.file reads `about`) or the primary calendar's id. */
async function lookupEmail(config: GoogleConnectOAuthConfig, accessToken: string, scopes: string[]): Promise<string | null> {
  if (scopes.includes(DRIVE_FILE)) {
    const about = await getJson(`${config.apiOrigin}/drive/v3/about?fields=user(emailAddress)`, accessToken);
    const email = asEmail(isRecord(about?.user) ? about.user.emailAddress : null);
    if (email) return email;
  }
  if (scopes.includes(CALENDAR_READ)) {
    const calendar = await getJson(`${config.apiOrigin}/calendar/v3/calendars/primary?fields=id`, accessToken);
    return asEmail(calendar?.id);
  }
  return null;
}

/**
 * Finish a sign-in the relay brought back: the query Google sent to the relay,
 * unchanged. Never throws for a refusal; the reason travels on the result.
 */
export function finishGoogleConnect(config: GoogleConnectOAuthConfig, query: URLSearchParams): Promise<GoogleConnectResult> {
  return serialized(async () => {
    try {
      return await finishSignIn(config, query);
    } finally {
      flow.finishing = false;
    }
  });
}

/** Hermes did not take the new grant up (register-mcp.sh failed, or its running gateway did not restart). */
class HermesNotAppliedError extends Error {}

async function finishSignIn(config: GoogleConnectOAuthConfig, query: URLSearchParams): Promise<GoogleConnectResult> {
  const state = query.get("state") ?? "";
  const pending = await readPending();
  if (!pending) return fail(400, "no_session", "No Google sign-in is waiting on this ClawBox. Start again from Settings.");
  if (!state || !sameSecret(state, pending.state)) {
    return fail(403, "state_mismatch", "This answer from Google belongs to a different sign-in. Start again from Settings.");
  }
  flow.finishing = true;
  flow.callbacks += 1;
  const claim = await claimPending(pending.state);
  if (claim === "gone") return fail(400, "no_session", "No Google sign-in is waiting on this ClawBox. Start again from Settings.");
  if (claim === "replaced") {
    return fail(403, "state_mismatch", "This answer from Google belongs to a different sign-in. Start again from Settings.");
  }
  if (claim === "failed") {
    return fail(500, "claim_failed", "This sign-in could not be taken up on this ClawBox, so nothing was exchanged. Start again from Settings.");
  }
  if (!isFresh(pending)) return fail(400, "expired", "The Google sign-in took too long and expired. Start again.");
  if (pending.clientId !== config.clientId) {
    return fail(409, "client_changed", "ClawBox's Google client changed after this sign-in started. Start again.");
  }
  if (query.get("error")) {
    return fail(400, "denied", "Google sign-in was cancelled or refused, so nothing was connected.");
  }
  const code = query.get("code");
  if (!code) return fail(400, "no_code", "Google sent no sign-in code back. Start again.");

  let res: Response;
  try {
    res = await fetch(config.tokenEndpoint, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code,
        client_id: config.clientId,
        client_secret: config.clientSecret,
        redirect_uri: pending.redirectUri,
        code_verifier: pending.codeVerifier,
      }).toString(),
      // The client secret is in the body: a redirect must not carry it on.
      redirect: "error",
      signal: AbortSignal.timeout(30_000),
    });
  } catch {
    return fail(502, "unreachable", "Google could not be reached. Check the box's internet connection and try again.");
  }
  const data = await res.json().catch(() => null) as unknown;
  if (!res.ok || !isRecord(data)) {
    const detail = isRecord(data) ? nonEmpty(data.error_description) ?? nonEmpty(data.error) : null;
    return fail(502, "google_refused", `Google refused the sign-in${detail ? `: ${detail.slice(0, 200)}` : ` (${res.status})`}.`);
  }
  const accessToken = nonEmpty(data.access_token);
  const refreshToken = nonEmpty(data.refresh_token);
  // A sign-in refused from here on is never revoked at Google: every ClawBox
  // shares one Google client, so a revoke would end this account's sign-in on
  // every box. Only this box's new tokens are dropped; Disconnect revokes.
  if (!accessToken || !refreshToken) {
    return fail(502, "no_refresh_token", "Google did not hand over a lasting sign-in. Start again.");
  }
  // Google lets the owner untick a scope on its consent screen: keep what was
  // granted of ours, and refuse a grant with none of it.
  const granted = typeof data.scope === "string" ? data.scope.split(/\s+/).filter(Boolean) : [];
  const scopes = GOOGLE_CONNECT_SCOPES.filter((s) => granted.includes(s));
  // calendar.events alone reads neither Drive's `about` nor the primary
  // calendar, so it cannot say which account this is.
  if (scopes.length && !scopes.includes(DRIVE_FILE) && !scopes.includes(CALENDAR_READ)) {
    return fail(400, "scope_too_narrow", "Google allowed only changing calendar events, which does not say which account this is. Start again and allow Drive or viewing your calendars too.");
  }
  const email = scopes.length ? await lookupEmail(config, accessToken, scopes) : null;
  if (!email) {
    return scopes.length
      ? fail(502, "no_email", "Google did not say which account this is. Start again and allow Drive or viewing your calendars.")
      : fail(400, "no_scopes", "Google allowed neither Calendar nor Drive, so nothing was connected. Start again and allow them.");
  }

  // One account at a time: a second sign-in that finished while one is
  // connected (another tab) is handed back rather than stacked on it.
  if ((await readRecord()) !== null) {
    return fail(409, "already_connected", "A Google account is already connected. Disconnect it first.");
  }
  const here = harnessesHere();
  // Checked at start too, but the owner may have set Hermes up by hand since.
  if (here.hermes && (await hermesGrantClient()) !== null) {
    return fail(409, "own_client", "Hermes already holds a Google sign-in made with your own Google client. Remove it there first.");
  }

  const record: ConnectRecord = {
    email,
    scopes,
    clientId: config.clientId,
    refreshToken,
    connectedAt: new Date().toISOString(),
    openclaw: null,
    hermes: null,
  };
  // The keyring password gog already opens with, or a new one for a keyring
  // that has none yet; known before the first gog write so a failure can undo it.
  let gogPassword = "";
  let gogPasswordNew = false;
  // What gog was changed before a failure, so the undo puts its keyring backend back too;
  // `writing`: a gog write was attempted (before that, there is nothing to undo).
  const gogProgress = { keyringSet: false, writing: false };
  // The Hermes files were being written (before that, there is nothing to undo).
  let hermesWriting = false;
  try {
    if (here.openclaw) {
      const existing = await readGogKeyringPassword();
      gogPassword = existing ?? crypto.randomBytes(24).toString("base64url");
      gogPasswordNew = existing === null;
      record.openclaw = await connectGog(config, email, refreshToken, scopes, gogPassword, existing === null, gogProgress);
    }
    if (here.hermes) {
      const expiresIn = typeof data.expires_in === "number" ? data.expires_in : null;
      hermesWriting = true;
      record.hermes = await writeHermesGrant(config, { accessToken, refreshToken, expiresIn, scopes });
    }
    await writePrivateJson(GOOGLE_CONNECT_RECORD_PATH, record);
    // register-mcp.sh reads the record to release the skill, so it runs after
    // the write; a connect Hermes did not take up is not reported as done.
    if (record.hermes && !(await applyHermesSkill())) throw new HermesNotAppliedError();
  } catch (err) {
    // The undo is done only when every step below worked; otherwise the record
    // stays, so the card shows the account and Disconnect finishes it.
    let undone = true;
    if (!(err instanceof GogOwnAccountError)) {
      console.error("[google-connect] storing the sign-in failed:", err instanceof Error ? err.message : err);
      try {
        if (record.openclaw) await disconnectGog(email, record.openclaw);
        // Stopped inside gog: whatever of ClawBox's it stored goes; the config was not touched.
        else if (gogProgress.writing) await removeFromGog(email, gogPassword, gogProgress.keyringSet);
        if (hermesWriting) await removeHermesGrant(config.clientId, record.hermes?.clientSecretWritten === true);
        if (err instanceof HermesNotAppliedError && !(await applyHermesSkill())) undone = false;
      } catch (undoErr) {
        console.error("[google-connect] undoing the sign-in failed:", undoErr instanceof Error ? undoErr.message : undoErr);
        undone = false;
      }
    }
    if (!undone) {
      // A half that stopped part-way goes on the record too, so Disconnect cleans what it wrote.
      const retry: ConnectRecord = {
        ...record,
        ...(!record.openclaw && gogProgress.writing
          ? { gogStarted: { password: gogPasswordNew ? gogPassword : null, keyringSet: gogProgress.keyringSet } }
          : {}),
        ...(hermesWriting && !record.hermes ? { hermesStarted: true } : {}),
      };
      const kept = await writePrivateJson(GOOGLE_CONNECT_RECORD_PATH, retry).then(() => true, () => false)
        || (await readRecord()) !== null;
      if (!kept) {
        return fail(500, "undo_unrecorded", "Google said yes, but this ClawBox could neither undo the sign-in nor keep a record of it, so Disconnect cannot remove what is left. Contact ClawBox support.");
      }
      return fail(502, "undo_incomplete", "Google said yes, but this ClawBox could not finish undoing it. Press Disconnect to finish.");
    }
    await unlinkIfPresent(GOOGLE_CONNECT_RECORD_PATH).catch(() => {});
    if (err instanceof GogOwnAccountError) {
      return fail(409, "own_account", "This Google account is already set up in gog with your own Google client, so ClawBox leaves it alone.");
    }
    if (err instanceof HermesNotAppliedError) {
      return fail(502, "apply_failed", "Google said yes, but Hermes could not take the sign-in up, so it was undone. Try again.");
    }
    return fail(500, "store_failed", "Google said yes, but the sign-in could not be stored on this ClawBox, so it was undone. Try again.");
  }
  return { ok: true, email, scopes };
}

// ── Disconnect ──

export type GoogleDisconnectResult =
  | { ok: true; revoked: boolean }
  | { ok: false; status: number; code: string; error: string };

/**
 * Drop the account "Connect Google" connected: revoke it at Google, remove it
 * from gog and Hermes, and put the config back. An owner's own client and
 * accounts are left alone. When Google cannot be reached nothing is removed —
 * the record holds the only copy ClawBox could revoke with — and a retry works.
 */
export function disconnectGoogle(config: GoogleConnectOAuthConfig | null, email?: string): Promise<GoogleDisconnectResult> {
  return serialized(() => disconnectAccount(config, email));
}

/** `email`: the account the owner confirmed for; another one connected since is left alone. */
async function disconnectAccount(config: GoogleConnectOAuthConfig | null, email?: string): Promise<GoogleDisconnectResult> {
  const record = await readRecord();
  if (record && email !== undefined && record.email.toLowerCase() !== email.toLowerCase()) {
    return {
      ok: false,
      status: 409,
      code: "connection_changed",
      error: "A different Google account is connected now, so nothing was disconnected. Check the account and confirm again.",
    };
  }
  await clearPending();
  if (!record) return { ok: true, revoked: false };
  const revoke = await revokeAtGoogle(config?.revokeEndpoint ?? DEFAULT_REVOKE_URI, record.refreshToken);
  if (revoke === "unreachable") {
    return {
      ok: false,
      status: 502,
      code: "revoke_failed",
      error: "Google could not be reached to end this sign-in, so nothing was removed. Check the box's internet connection and try again.",
    };
  }
  const revoked = revoke === "revoked";
  // The record stays until Hermes has taken the change up: it is what a retry
  // of Disconnect starts from (the grant is revoked by then, so Google answers
  // that it is gone and the steps below find nothing left to remove).
  let applied = true;
  try {
    if (record.openclaw) await disconnectGog(record.email, record.openclaw);
    // A failed connect that stopped inside gog: whatever of ClawBox's it stored there.
    else if (record.gogStarted) {
      await removeFromGog(record.email, record.gogStarted.password ?? (await readGogKeyringPassword()) ?? "", record.gogStarted.keyringSet);
    }
    if (record.hermes || record.hermesStarted) {
      await removeHermesGrant(record.clientId, record.hermes?.clientSecretWritten === true);
      // A box switched to OpenClaw since has no Hermes to take anything up.
      if (harnessesHere().hermes) applied = await applyHermesSkill();
    }
    if (applied) await unlinkIfPresent(GOOGLE_CONNECT_RECORD_PATH);
  } catch (err) {
    console.error("[google-connect] disconnect failed:", err instanceof Error ? err.message : err);
    return { ok: false, status: 500, code: "disconnect_failed", error: "The Google account could not be removed from this ClawBox. Try again." };
  }
  if (!applied) {
    return {
      ok: false,
      status: 502,
      code: "apply_failed",
      error: "Google was signed out, but Hermes could not take the change up yet. Try Disconnect again.",
    };
  }
  return { ok: true, revoked };
}
