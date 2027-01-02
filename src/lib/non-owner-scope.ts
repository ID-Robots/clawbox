// What a signed-in ClawBox user who is NOT the owner may reach.
//
// EVERYTHING THE OWNER GETS, with four exceptions. Every ClawBox user signs
// in with their own Linux password and gets the same desktop as the owner:
// every built-in and installed app, Files, the browser, the coding agent, the
// app store, the remote desktop, Prime Radiant, Memory Shard — and Settings.
// What stays the owner's:
//
//   1. The owner's chat. Each user has their own main conversation, tabs and
//      history instead (src/lib/chat-scope.ts) — scoped in the chat routes,
//      and on the gateway socket by production-server.js's relay
//      (scripts/gateway-user-relay.js). The harnesses' own consoles list every
//      conversation on the box, so they stay the owner's: the gateway's
//      Control UI and its HTTP trees (`/api`, `/assets`, `/__openclaw__`,
//      `/avatar`, the catch-all pages), and the Hermes dashboard (its own
//      proxy, scripts/hermes-dashboard-proxy.js). A user's chat still reaches
//      the pictures the agent sent in THEIR conversation
//      (`/api/chat/media/outgoing/<their key>/…`), and the offer of their own
//      voice call goes to ClawBox's own route at `/plugins/openai/realtime/calls`,
//      which checks whose call it is.
//   2. Secrets in clear. The gateway's shared token is never handed to a user
//      (`/setup-api/gateway` injects it into the Control UI page;
//      `gateway/ws-config` answers a user without it), and the routes that
//      would show a key, token or password show it masked to them.
//   3. The owner's account itself: its password and the factory reset that
//      wipes it. Removing the owner is refused for everyone
//      (src/lib/clawbox-users.ts).
//   4. The box's AI settings. Which model the whole box chats on, its
//      providers and their sign-ins, its assistant, its local AI engines, its
//      cloud defaults, its voice and its transcription are ONE setting for
//      everybody on the box, so a user reads them like the owner — the
//      desktop and Settings show them — and only the owner changes them: a
//      user's WRITE to `BOX_AI_SETTINGS_API` answers 403. A user's first
//      desktop load used to move the owner's chat model, because the chat's
//      own model migration posted `/setup-api/chat/model` for them. Their own
//      chat, its spoken replies and the local engines' inference stay theirs.
//      FOLLOWING THE CLAWBOX AI PLAN is not one of these settings: the plan is
//      the account's, recorded from the portal by whichever signed-in page
//      polls `/setup-api/ai-models/status`, and the box follows it exactly as
//      it would for the owner's own poll (src/lib/clawai-plan-follow.ts).
//
// THE BOX'S SWITCHES are the owner's to change as well (TASK-4318): the
// assistant's tools, the protection of ClawBox's files, what the box does by
// itself, and stopping the work Settings started (`BOX_SWITCHES_API`). Each
// holds for everybody on the box, so a user reads them and a WRITE answers 403.
//
// THE OWNER'S CLUSTER is the owner's too (TASK-2670): Settings → System →
// Cluster, which reads a Workstation's other Sparks over ssh, answers a user 403
// on every method (`OWNER_CLUSTER_API`) and is not drawn for them.
//
// A DENY-list now, where it used to be an allow-list of the four per-user
// surfaces a non-owner had: the exceptions are what is named, and a route
// added later is the owner's desktop for every user, like everything else.
//
// UPDATES ARE THE OWNER'S. "Update available", the update itself and every
// action around it (the dismissal, the OpenClaw-only update, the weekly
// check, the update branch, the System Update app) answer a user 403 on every
// box: an update rebuilds and reboots the whole box as root. The one read left
// to them is `update/status`, which the lock screen every user is sent to
// during an update polls (src/app/updating).
//
// AN ORGANISATION BOX (`org_mode`, src/lib/org-mode.ts) narrows all of this to
// an ALLOW-list: a member of staff gets Chat, Files and their own Settings,
// and nothing the owner shares (OpenClaw included) reaches them.
//
// THE OWNER MAY SHARE OPENCLAW. "Share OpenClaw with all users" (Settings →
// Users, `OPENCLAW_SHARED_KEY`, off unless the owner turns it on) hands the
// first exception's OpenClaw half to every signed-in user: its desktop app,
// its Control UI pages and HTTP trees, and the gateway token those pages carry.
// The owner is told as much beside the switch. Each user's own ClawBox chat
// stays theirs either way — it goes on through the relay on its own socket
// path (`USER_CHAT_WS_PATH`) — and the Hermes dashboard and the owner's
// account are never shared.
//
// Pure (no `fs`, no Next) so middleware.test.ts and non-owner-scope.test.ts
// judge exactly the table middleware uses.

import { CALL_OFFER_PATH } from "./call/engine";
import { mayUseChatKey } from "./chat-scope";
import { LIVE_WALLPAPERS } from "./live-wallpapers";
import { orgMemberVerdict } from "./org-mode";

/** The older installed Vault app: a webapp whose window is the same page as the built-in `vault`. */
export const INSTALLED_VAULT_APP_ID = "clawbox-vault";

/**
 * Desktop apps that are the owner's alone: the harnesses' own consoles, which
 * list (and open) every conversation on the box, System Update (updating the
 * box is the owner's call), ClawBox Vault (the owner's passwords, built in and
 * as the older installed app), Live
 * activity (every run on the box, with Stop; its route is the owner's too)
 * and Approvals (every agent's waiting exec and e-mail, answered as the owner).
 * Every other app is every signed-in user's — on a home box; an organisation
 * box narrows that (src/lib/org-mode.ts).
 */
export const OWNER_ONLY_APP_IDS: readonly string[] = ["openclaw", "hermes", "system_update", "vault", INSTALLED_VAULT_APP_ID, "live-activity", "approvals"];

/**
 * Where the web server proxies ClawBox Vault's own app (src/lib/vault-proxy.ts,
 * src/app/apps/clawbox-vault). The owner's on every box, page and API alike:
 * `/apps` is otherwise every user's, so this tree is named before that rule.
 * The route refuses anyone but the owner as well; this is the same answer one
 * step earlier, with the desktop's notice for a person who typed the address.
 */
export const VAULT_APP_TREE = "/apps/clawbox-vault";

/** The one owner-only app the owner can share (see the header). */
export const SHAREABLE_OPENCLAW_APP_ID = "openclaw";

/**
 * The owner's "Share OpenClaw with all users" switch in data/config.json.
 * Mirrored in production-server.js, which reads config.json itself because
 * socket upgrades never reach Next (a unit test pins the two together).
 */
export const OPENCLAW_SHARED_KEY = "openclaw_shared_with_users";

/**
 * The socket path of a ClawBox user's own chat: always relayed, so it reaches
 * only their own conversations whether or not the owner shares OpenClaw (the
 * root path is then the shared Control UI's). Mirrored in production-server.js.
 */
export const USER_CHAT_WS_PATH = "/user-chat-ws";

/** Only a literal `true` shares: anything else — absent, a string, a corrupt file — is the owner's. */
export function openclawSharedFrom(value: unknown): boolean {
  return value === true;
}

/** The owner-only apps a non-owner's desktop hides, given the owner's switch. */
export function ownerOnlyAppIds(openclawShared: boolean): readonly string[] {
  return openclawShared ? OWNER_ONLY_APP_IDS.filter((id) => id !== SHAREABLE_OPENCLAW_APP_ID) : OWNER_ONLY_APP_IDS;
}

/** Every update action is the owner's (the header): this tree and the update branch it pulls from. */
const UPDATE_API_TREE = "/setup-api/update";
const UPDATE_API_PATHS: ReadonlySet<string> = new Set(["/setup-api/system/update-branch"]);
/** The one update read left to a user: the lock screen's progress poll. */
const UPDATE_STATUS_API = "/setup-api/update/status";

/** The owner's account: its password, its two-factor sign-in, and the factory reset that wipes it. */
const OWNER_ACCOUNT_API: ReadonlySet<string> = new Set([
  "/setup-api/system/credentials",
  "/setup-api/system/credentials/verify",
  "/setup-api/system/two-factor",
  "/setup-api/setup/reset",
]);

/**
 * The owner's cluster (TASK-2670): Settings → System → Cluster reads a
 * Workstation's other Sparks over ssh. Not a secret and not an AI setting — the
 * owner's view of THEIR hardware, which a user's System page does not draw —
 * and refused to a user on every method, so a user's browser never makes the
 * request and a hand-typed one is not answered.
 */
const OWNER_CLUSTER_API: ReadonlySet<string> = new Set(["/setup-api/system/cluster"]);

/** Routes whose answer IS a secret only the owner holds: the Control UI page with the gateway token in it. */
const OWNER_SECRET_API: ReadonlySet<string> = new Set([
  "/setup-api/gateway",
]);

/**
 * The box's AI settings (the header's fourth exception): a WRITE to one of
 * these is the owner's; reading them is everybody's. Exact paths, so the local
 * engines' inference (`/setup-api/local-ai/<engine>/…`) and the speech a
 * user's chat plays (`/setup-api/tts/speak`, `/sample`, `/warm`) stay theirs.
 */
const BOX_AI_SETTINGS_API: ReadonlySet<string> = new Set([
  "/setup-api/chat/model",
  "/setup-api/harness/swap",
  "/setup-api/harness/select",
  "/setup-api/hermes/provider-key",
  "/setup-api/hermes/models",
  "/setup-api/hermes/clawai",
  "/setup-api/local-ai",
  "/setup-api/local-ai/exclusive",
  // Revoking an app's key to the local AI (TASK-3509). Its `/issue` sibling
  // stays every user's: it hands a web app on their desktop its key.
  "/setup-api/local-ai/app-keys",
  "/setup-api/local-models",
  "/setup-api/ollama/pull",
  "/setup-api/ollama/delete",
  "/setup-api/llamacpp/models",
  "/setup-api/llamacpp/install",
  "/setup-api/embed/install",
  "/setup-api/whisper",
  "/setup-api/ai-cloud-defaults",
  "/setup-api/tts",
  "/setup-api/tts/install",
  "/setup-api/stt",
  "/setup-api/stt/endpoint",
]);

/** The box's switches (the header): a WRITE is the owner's; reading them is everybody's. */
const BOX_SWITCHES_API: ReadonlySet<string> = new Set([
  "/setup-api/harness/mcp",
  "/setup-api/settings/path-guard",
  "/setup-api/background-jobs",
  "/setup-api/background-jobs/tasks",
]);

/** Trees where every write is one of the box's AI settings: model and provider config, sign-ins, account pools. */
const BOX_AI_SETTINGS_PREFIXES = [
  "/setup-api/ai-models",
  "/setup-api/providers",
  "/setup-api/anthropic",
  "/setup-api/hermes/oauth",
];

/** Standalone pages of the owner-only apps above; an installed app's carries the `installed-` prefix. */
const OWNER_ONLY_PAGES: ReadonlySet<string> = new Set([...OWNER_ONLY_APP_IDS, `installed-${INSTALLED_VAULT_APP_ID}`].map((id) => `/app/${id}`));

/**
 * Where a non-owner's navigation to an owner page lands: the desktop, told why
 * (src/app/page.tsx reads the `notice` and shows `users.ownerOnlyPage`).
 */
export const OWNER_ONLY_NOTICE = "owner-only";
export const NON_OWNER_HOME = `/?notice=${OWNER_ONLY_NOTICE}`;

/** The gateway's own trees: the owner's however the file ends. */
const GATEWAY_PREFIXES = ["/api", "/assets", "/__openclaw__", "/avatar"];
const CHAT_MEDIA_OUTGOING_PREFIX = "/api/chat/media/outgoing/";

/**
 * ClawBox's own pages. Any other page address is the gateway's catch-all
 * (src/app/[...gateway]) — its Control UI — and is the owner's.
 */
const CLAWBOX_PAGE_PREFIXES = ["/login", "/setup", "/updating", "/portal", "/app", "/apps"];

/**
 * Files out of public/ the desktop draws or installs: media by extension,
 * and the web app's own manifest and service worker. Any other file at the
 * root falls through to the gateway's catch-all, which is the owner's.
 */
const STATIC_MEDIA_RE = /\.(?:png|jpe?g|gif|webp|avif|svg|ico|woff2?|ttf|otf|mp3|wav|ogg|webm|mp4)$/i;
const CLAWBOX_PUBLIC_FILES: ReadonlySet<string> = new Set(["/manifest.json", "/sw.js", ...LIVE_WALLPAPERS.map((id) => `/live-wallpapers/${id}.html`)]);

export type NonOwnerVerdict = "allow" | "deny" | "redirect-home";

/**
 * What a request says it wants back:
 *   - `navigation` — a page load or a frame (a person typing an address);
 *   - `fetch` — code asking for data or a subresource (fetch/XHR, an <img>, the
 *     Next router's RSC requests);
 *   - `unknown` — the request does not say (curl, a script, a browser that
 *     sends no Fetch Metadata — which is every browser on the box's plain-HTTP
 *     LAN address, since `Sec-Fetch-*` is only sent to secure origins).
 */
export type RequestIntent = "navigation" | "fetch" | "unknown";

const NAVIGATION_DESTS = new Set(["document", "iframe", "frame", "embed", "object"]);

/** Read a request's intent from its headers — Fetch Metadata first, then the Next router's marks, then Accept. */
export function requestIntent(headers: Headers): RequestIntent {
  const dest = headers.get("sec-fetch-dest");
  if (dest) return NAVIGATION_DESTS.has(dest) ? "navigation" : "fetch";
  if (headers.get("rsc") === "1" || headers.has("next-router-prefetch") || headers.has("next-action")) return "fetch";
  const accept = (headers.get("accept") ?? "").toLowerCase();
  if (accept.includes("text/html")) return "navigation";
  if (accept.includes("application/json")) return "fetch";
  return "unknown";
}

export interface NonOwnerRequest {
  /** The RAW pathname — the string the router will route, not a case-folded copy. */
  pathname: string;
  method: string;
  searchParams: URLSearchParams;
  /** See `requestIntent`. */
  intent: RequestIntent;
  /** Who is asking: the media of their own chat is theirs. */
  username: string;
  /** The owner shares OpenClaw (`OPENCLAW_SHARED_KEY`); absent is not shared. */
  openclawShared?: boolean;
  /** An organisation box (`ORG_MODE_KEY`, src/lib/org-mode.ts); absent is a home box. */
  orgMode?: boolean;
}

const SHARED_OPENCLAW_PAGE = `/app/${SHAREABLE_OPENCLAW_APP_ID}`;

function underPrefix(pathname: string, prefix: string): boolean {
  return pathname === prefix || pathname.startsWith(prefix + "/");
}

/** `/settings`, `/app/files` — a page address, as opposed to `/config.json` or `/x.js`. */
function looksLikePage(pathname: string): boolean {
  const last = pathname.slice(pathname.lastIndexOf("/") + 1);
  return !last.includes(".");
}

/** A picture the agent sent in one of THIS user's own conversations. */
function isOwnChatMedia(pathname: string, username: string): boolean {
  if (!pathname.startsWith(CHAT_MEDIA_OUTGOING_PREFIX)) return false;
  let key: string;
  try {
    key = decodeURIComponent(pathname.slice(CHAT_MEDIA_OUTGOING_PREFIX.length).split("/")[0] ?? "");
  } catch {
    return false;
  }
  return mayUseChatKey({ username, isOwner: false }, key);
}

/** The answer for an owner-only page: the desktop for a person, a 403 for code. */
function ownerPage(req: NonOwnerRequest): NonOwnerVerdict {
  const method = req.method.toUpperCase();
  if (method !== "GET" && method !== "HEAD") return "deny";
  if (req.intent === "navigation") return "redirect-home";
  // A page address asked for without saying what is wanted is treated as the
  // navigation it almost always is: the redirect serves nothing either way, and
  // a raw JSON 403 in a browser tab is no answer for a person.
  return req.intent === "unknown" ? "redirect-home" : "deny";
}

/**
 * The path as a router may still resolve it: escapes decoded, case folded,
 * repeated and trailing slashes dropped. The exceptions are matched on THIS,
 * so none of them is dodged by spelling — middleware judges API paths as
 * typed and never strips their trailing slash (`/setup-api/gateway/` reaches
 * the same handler as `/setup-api/gateway`). Null for a path that does not
 * decode, which is refused.
 */
function canonicalPath(pathname: string): string | null {
  let path: string;
  try {
    path = decodeURIComponent(pathname);
  } catch {
    return null;
  }
  path = path.toLowerCase().replace(/\/{2,}/g, "/");
  return path.length > 1 ? path.replace(/\/+$/, "") || "/" : path;
}

/** A path with a `.` or `..` segment once decoded: never one the allow-list grants. */
function hasDotSegment(canon: string): boolean {
  return canon.split("/").some((seg) => seg === "." || seg === "..");
}

/**
 * A member of staff on an organisation box (src/lib/org-mode.ts), after the
 * exceptions every user is held to. Nothing is shared with them: the
 * gateway's trees give them their own chat's pictures and nothing else.
 */
function orgMember(req: NonOwnerRequest, canon: string, method: string, isRead: boolean): NonOwnerVerdict {
  // An allow-list must not be reached by spelling: `files%2f..%2fterminal`
  // decodes under an allowed tree, so a dot segment is refused outright.
  if (hasDotSegment(canon)) return "deny";
  if (GATEWAY_PREFIXES.some((p) => underPrefix(canon, p))) {
    return isRead && isOwnChatMedia(req.pathname, req.username) ? "allow" : "deny";
  }
  if (underPrefix(canon, "/setup-api")) return orgMemberVerdict(canon, method) === "allow" ? "allow" : "deny";
  if (STATIC_MEDIA_RE.test(req.pathname) || CLAWBOX_PUBLIC_FILES.has(req.pathname)) return isRead ? "allow" : "deny";
  if (orgMemberVerdict(canon, method) === "allow") return "allow";
  if (!looksLikePage(req.pathname)) return "deny";
  return ownerPage(req);
}

export function nonOwnerVerdict(req: NonOwnerRequest): NonOwnerVerdict {
  const { pathname } = req;
  const method = req.method.toUpperCase();
  const isRead = method === "GET" || method === "HEAD";
  const canon = canonicalPath(pathname);
  if (canon === null) return "deny";
  const shared = req.openclawShared === true;

  // The exceptions first, on the canonical path.
  if (OWNER_ACCOUNT_API.has(canon) || OWNER_CLUSTER_API.has(canon)) return "deny";
  if (!isRead && (BOX_SWITCHES_API.has(canon) || BOX_AI_SETTINGS_API.has(canon) || BOX_AI_SETTINGS_PREFIXES.some((p) => underPrefix(canon, p)))) {
    return "deny";
  }
  if ((underPrefix(canon, UPDATE_API_TREE) || UPDATE_API_PATHS.has(canon)) && !(isRead && canon === UPDATE_STATUS_API)) {
    return "deny";
  }
  // The owner's passwords: before the org split and before `/apps` is opened
  // to every user below. The page sends a person home; anything else is 403.
  if (underPrefix(canon, VAULT_APP_TREE)) return canon === VAULT_APP_TREE ? ownerPage(req) : "deny";
  if (req.orgMode === true) return orgMember(req, canon, method, isRead);
  // The Control UI page with the token in it: shared with the rest of OpenClaw.
  if (OWNER_SECRET_API.has(canon)) return shared ? "allow" : "deny";
  // API trees answer code, so they answer 403 JSON however they are asked.
  if (GATEWAY_PREFIXES.some((p) => underPrefix(canon, p))) {
    if (shared) return "allow";
    return isRead && isOwnChatMedia(pathname, req.username) ? "allow" : "deny";
  }
  if (OWNER_ONLY_PAGES.has(canon)) return shared && canon === SHARED_OPENCLAW_PAGE ? "allow" : ownerPage(req);

  if (underPrefix(pathname, "/setup-api")) return "allow";
  // As typed: another spelling is the gateway's catch-all, not ClawBox's route.
  if (pathname === CALL_OFFER_PATH && method === "POST") return "allow";

  if (pathname === "/" || CLAWBOX_PAGE_PREFIXES.some((p) => underPrefix(pathname, p))) return "allow";

  // What is left is a file out of public/, or the gateway's catch-all — its
  // Control UI's pages and files, which are the owner's.
  if (STATIC_MEDIA_RE.test(pathname) || CLAWBOX_PUBLIC_FILES.has(pathname)) return isRead ? "allow" : "deny";
  // The catch-all IS the Control UI, so a shared one is the user's like the rest.
  if (shared) return "allow";
  if (!looksLikePage(pathname)) return "deny";
  return ownerPage(req);
}
