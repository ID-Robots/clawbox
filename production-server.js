// production-server.js
// Entry point for production (run via bun). Wraps the Next.js standalone server
// and adds WebSocket upgrade proxy so the OpenClaw gateway UI works through port 80.
// Also serves HTTPS on port 443 with self-signed certs when available.
// Uses a ws-based WSS proxy on the HTTPS server since bun's TLS upgrade piping is broken.
/* eslint-disable @typescript-eslint/no-require-imports */
const net = require("net");
const http = require("http");
const https = require("https");
const fs = require("fs");
const path = require("path");
const WebSocket = require("ws");
const { Transform } = require("stream");
const { attachAccessLog } = require("./scripts/access-log.js");
const { attachProxyPeerGuard } = require("./scripts/proxy-peer.js");
const { isAllowedUpgrade } = require("./scripts/host-allowlist.js");
const {
  USERS_CONFIG_KEY,
  PAIRED_DEVICES_CONFIG_KEY,
  ownerUsername,
  parseUserRegistry,
  adminUsernames,
  pairedDeviceIds,
  sessionFromCookieHeader,
} = require("./scripts/session-cookie.js");
const {
  SESSION_EXPIRED_CLOSE_CODE,
  SESSION_EXPIRED_CLOSE_REASON,
  createUpgradeSessionWatch,
  recheckMsFromEnv,
} = require("./scripts/upgrade-session-watch.js");
const { isChatAdmin, loadOrCreateRelayIdentity, readGatewayToken, relayUserChat, staffReadyReader } = require("./scripts/gateway-user-relay.js");
const { claimReplyMedia } = require("./scripts/chat-reply-media.js");
const { createMediaOwners } = require("./scripts/chat-media-owners.js");
const { staffAgentId } = require("./scripts/org-staff-policy.js");
const { OPENCLAW_SHARED_KEY, USER_CHAT_WS_PATH, openclawSharedFrom } = require("./scripts/openclaw-sharing.js");
const { ORG_MODE_KEY, orgModeFrom, orgModeRefusesUpgrade } = require("./scripts/org-mode.js");
const { MAIN_SCREEN_ID, findScreen } = require("./scripts/vnc-screens.js");
const { USER_LIMITS_KEY, admitChatRequest, userLimitsFrom } = require("./scripts/user-limits.js");

// Same rule as envPort() in src/lib/port-probe.ts, written out because this
// entry point is standalone CommonJS and cannot import the TypeScript helper:
// an integer in 1-65535, or the default. `parseInt` alone yields NaN on a typo
// and lets `-1` / `70000` through, and every one of those makes `net.connect`
// throw ERR_SOCKET_BAD_PORT on the first proxied request rather than falling
// back to the default the `||` promises.
function envPort(value, fallback) {
  const port = Number(value);
  return Number.isInteger(port) && port >= 1 && port <= 65535 ? port : fallback;
}

const GATEWAY_PORT = envPort(process.env.GATEWAY_PORT, 18789);
const TERMINAL_WS_PORT = envPort(process.env.TERMINAL_WS_PORT, 3006);
const NOVNC_WS_PORT = envPort(process.env.NOVNC_WS_PORT, 6080);
const IS_DEV = process.env.NODE_ENV === "development";

// Path prefixes that the production server routes to a non-gateway upstream.
// Keep entries in sync with any new WebSocket-only services added behind :80.
//
//   /terminal-ws  → xterm/PTY WebSocket (scripts/terminal-server.mjs)
//   /novnc-ws     → noVNC / websockify for the remote desktop app; with
//                   `?screen=<id>` (the Agent Browser app, TASK-3885) the
//                   picture of an extra screen registered in
//                   ~/.cache/clawbox/screens, bridged by this process
//   /user-chat-ws → the gateway, for a ClawBox user's OWN chat: always relayed
//                   for a non-owner (see "A ClawBox user's chat" below)
// `requireAuth` gates the raw single-service sockets (terminal PTY, noVNC) on a
// valid ClawBox session cookie. WebSocket upgrades never pass through Next.js
// middleware, so without this check any LAN client could reach the unauth PTY /
// VNC services straight through the port-80 proxy (SEC-1). The gateway route
// (the default, below) is gated the same way: the gateway's own token is not a
// ClawBox session, and with only that check a chat kept working after the
// session that opened the desktop had run out. Every gated socket is then
// closed when its session ends (scripts/upgrade-session-watch.js).
// `sanitizeClose` marks the one upstream that answers a code-less goodbye with
// a status code no browser will accept — see createCloseFrameRewriter below.
//
// Multi-user ClawBox OS: every signed-in ClawBox user gets the owner's
// desktop, the remote desktop included, so both sockets admit any of them.
// `ownerOnly` stays supported for a route that ever needs it. The terminal is
// scoped: `terminal` marks the route that gets the per-boot TERMINAL_TOKEN
// (without it the PTY server refuses the connection, so a local account cannot
// dial 127.0.0.1:3006 for the owner's shell) and, for a non-owner, the
// username the PTY server starts the shell AS (scripts/terminal-server.mjs).
const UPGRADE_ROUTES = [
  { prefix: "/terminal-ws", targetPort: TERMINAL_WS_PORT, stripPrefix: true, requireAuth: true, terminal: true },
  { prefix: "/novnc-ws", targetPort: NOVNC_WS_PORT, stripPrefix: true, requireAuth: true, sanitizeClose: true, screens: true },
  { prefix: USER_CHAT_WS_PATH, targetPort: GATEWAY_PORT, stripPrefix: true, requireAuth: true, gateway: true, userChat: true },
];

// Headers this proxy alone may set on the way to the PTY server. Whatever a
// client sent under these names is dropped before the real values are added.
const TERMINAL_TOKEN_HEADER = "x-clawbox-terminal-token";
const TERMINAL_USER_HEADER = "x-clawbox-terminal-user";
function isTerminalControlHeader(lc) {
  return lc === TERMINAL_TOKEN_HEADER || lc === TERMINAL_USER_HEADER;
}

/** The PTY server's headers for this connection, or {} for any other upstream. */
function terminalHeadersFor(gate, identity) {
  if (!gate.terminal || !identity) return {};
  const headers = { [TERMINAL_TOKEN_HEADER]: process.env.CLAWBOX_TERMINAL_TOKEN || "" };
  if (!identity.isOwner) headers[TERMINAL_USER_HEADER] = identity.username;
  return headers;
}

// A project's own server under /apps/<id>/ (src/lib/app-proxy.ts): the
// port and the project folder are in the app's data/webapps/<id>/meta.json,
// written when the app was registered. Mirrored here in CJS because
// upgrades never reach Next.js. The document that opens the socket has an
// opaque origin and carries no cookie, so the socket is admitted on the app
// token in its path (`/apps/<id>/~s/<token>/…`, scripts/app-proxy-token.js)
// — stripped before the app sees the request — or on a session cookie, the
// middleware's rule for the app's other requests (src/proxy.ts, step 2b).
// And, exactly as the proxy does, the port's LISTENER must be the project's
// own (a process of this user running from inside the project folder) before
// anything is forwarded. The check itself lives in scripts/app-port.js,
// shared with the public app links (scripts/public-app-links.js).
const { resolveRegisteredApp } = require("./scripts/app-port.js");
const { splitAppTokenPath, verifyAppToken } = require("./scripts/app-proxy-token.js");
function resolveAppPort(reqUrl) {
  const m = /^\/apps\/([^/?]+)/.exec(reqUrl);
  if (!m) return null;
  return resolveRegisteredApp(process.env.CLAWBOX_ROOT || __dirname, m[1]);
}

/** The `screen` query of a remote-desktop upgrade: an id, or null for the box's own screen. */
function screenIdOf(reqUrl) {
  try {
    const id = new URL(reqUrl, "http://127.0.0.1").searchParams.get("screen");
    return id === null || id === MAIN_SCREEN_ID ? null : id;
  } catch {
    return null;
  }
}

function resolveUpgradeTarget(reqUrl) {
  const path = reqUrl.split("?")[0];
  const app = resolveAppPort(path);
  if (app) {
    const prefix = `/apps/${app.id}`;
    const tokenPath = splitAppTokenPath(path);
    const appToken = tokenPath && tokenPath.id === app.id ? tokenPath.token : null;
    // The token segment never reaches the app: it sees its own base path.
    const query = reqUrl.slice(path.length);
    const untokened = appToken !== null ? `${prefix}${tokenPath.rest}${query}` : reqUrl;
    const stripped = untokened.slice(prefix.length);
    return { targetPort: app.port, url: app.strip ? (!stripped || stripped.startsWith("?") ? `/${stripped}` : stripped) : untokened, requireAuth: false, appId: app.id, appToken };
  }
  for (const r of UPGRADE_ROUTES) {
    if (path === r.prefix || path.startsWith(r.prefix + "/")) {
      const stripped = reqUrl.slice(r.prefix.length);
      const rewritten = r.stripPrefix
        ? (!stripped || stripped.startsWith("?") ? `/${stripped}` : stripped)
        : reqUrl;
      return {
        targetPort: r.targetPort,
        url: rewritten,
        requireAuth: !!r.requireAuth,
        ownerOnly: !!r.ownerOnly,
        terminal: !!r.terminal,
        sanitizeClose: !!r.sanitizeClose,
        gateway: !!r.gateway,
        userChat: !!r.userChat,
        // The screen a socket asks for, by id only — null for the box's own.
        screen: r.screens ? screenIdOf(reqUrl) : null,
      };
    }
  }
  return { targetPort: GATEWAY_PORT, url: reqUrl, requireAuth: true, gateway: true };
}

// Current session generation and ClawBox users, read from data/config.json
// (mtime-cached), so WS upgrades honor the same password-change revocation —
// and, since TASK-1256, the same removed-user revocation — the Next.js
// middleware enforces (src/proxy.ts). Without this, a revoked cookie would
// still be accepted at the /terminal-ws (root shell) and /novnc-ws gates until
// natural expiry. Defaults to generation 0 and no users on any read error.
const CONFIG_JSON_PATH = path.join(process.env.CLAWBOX_ROOT || __dirname, "data", "config.json");
let sessionConfigCache = null;
function readSessionConfig() {
  try {
    // One descriptor for both the stat and the read, so the mtime cached is the
    // mtime of the bytes parsed (no check-then-use race on the path).
    const fd = fs.openSync(CONFIG_JSON_PATH, "r");
    let stat;
    let raw;
    try {
      stat = fs.fstatSync(fd);
      if (sessionConfigCache && sessionConfigCache.mtimeMs === stat.mtimeMs) return sessionConfigCache.value;
      raw = fs.readFileSync(fd, "utf-8");
    } finally {
      fs.closeSync(fd);
    }
    const parsed = JSON.parse(raw);
    const gen = typeof parsed.session_generation === "number" && Number.isFinite(parsed.session_generation)
      ? parsed.session_generation
      : 0;
    const value = {
      gen,
      users: parseUserRegistry(parsed[USERS_CONFIG_KEY], ownerUsername()),
      admins: adminUsernames(parsed[USERS_CONFIG_KEY], ownerUsername()),
      devices: pairedDeviceIds(parsed[PAIRED_DEVICES_CONFIG_KEY]),
      openclawShared: openclawSharedFrom(parsed[OPENCLAW_SHARED_KEY]),
      orgMode: orgModeFrom(parsed[ORG_MODE_KEY]),
      // The owner's limits for every other user (TASK-2446): the relay counts
      // each user's chat turns against them.
      userLimits: userLimitsFrom(parsed[USER_LIMITS_KEY]),
    };
    sessionConfigCache = { mtimeMs: stat.mtimeMs, value };
    return value;
  } catch {
    const value = { gen: 0, users: new Map(), admins: new Set(), devices: new Set(), openclawShared: false, orgMode: false, userLimits: userLimitsFrom(undefined) };
    sessionConfigCache = { mtimeMs: -1, value };
    return value;
  }
}

// Verify the HMAC-SHA256 `clawbox_session` cookie — the same scheme
// src/proxy.ts uses (payload.sig; sig = HMAC-SHA256(payload, SESSION_SECRET);
// base64url payload carries { exp, gen, u?, sv? }) — and say WHO it speaks for
// (scripts/session-cookie.js, TASK-1256), and when it runs out. Mirrored in CJS
// because upgrades bypass Next.js. Fails closed when the secret is absent.
function upgradeSession(cookieHeader) {
  try {
    const { gen, users, devices } = readSessionConfig();
    return sessionFromCookieHeader(cookieHeader, {
      secret: process.env.SESSION_SECRET,
      sessionGen: gen,
      users,
      devices,
      owner: ownerUsername(),
    });
  } catch {
    return null;
  }
}

/** Who an app socket's token (else its cookie) speaks for, with its expiry; null for nobody. */
function appSocketPerson(key) {
  const { gen, users, devices } = readSessionConfig();
  return (key.token && verifyAppToken(key.token, {
    secret: process.env.SESSION_SECRET,
    appId: key.appId,
    sessionGen: gen,
    owner: ownerUsername(),
    users,
    devices,
  })) || upgradeSession(key.cookie);
}

/**
 * The gate for one upgrade: `{ ok: true, identity }` to proxy it (identity is
 * null on an ungated route), or `{ ok: false, status }` to refuse it.
 */
function authorizeUpgrade(gate, req) {
  if (gate.appId) {
    // A project's own app (/apps/<id>): its sandboxed document carries no
    // cookie, so its socket brings the app token instead. One that carries a
    // member of staff's cookie on an organisation box is refused — their
    // apps are three. Nothing else is let through: no token and no session
    // is a 401, from loopback and the tunnel alike.
    const { orgMode } = readSessionConfig();
    if (req.headers.cookie && orgMode) {
      const who = upgradeSession(req.headers.cookie);
      if (who && !who.isOwner) return { ok: false, status: 403 };
    }
    const key = { appId: gate.appId, token: gate.appToken, cookie: req.headers.cookie };
    const who = appSocketPerson(key);
    if (!who) return { ok: false, status: 401 };
    if (!who.isOwner && orgMode) return { ok: false, status: 403 };
    return { ok: true, identity: null, appSocket: { key, session: who } };
  }
  if (!gate.requireAuth) return { ok: true, identity: null };
  const identity = upgradeSession(req.headers.cookie);
  if (!identity) return { ok: false, status: 401 };
  if (gate.ownerOnly && !identity.isOwner) return { ok: false, status: 403 };
  // An organisation box (scripts/org-mode.js): a member of staff's only socket
  // is their own chat — never the Terminal, the remote desktop or the
  // gateway's Control UI, whether or not the owner shares OpenClaw.
  if (orgModeRefusesUpgrade(gate, identity, readSessionConfig().orgMode)) return { ok: false, status: 403 };
  if (gate.screen !== null && gate.screen !== undefined) {
    // An extra screen: the registry decides, the id never builds a path.
    const screen = findScreen(gate.screen);
    if (!screen) return { ok: false, status: 404 };
    return { ok: true, identity, screen };
  }
  return { ok: true, identity };
}

// ─── A gated socket outlives no session ───
// Every socket the gate above admitted is re-judged on the same rule until it
// closes: at its cookie's expiry and, for a revocation (a password change, a
// removed ClawBox user), every few seconds. The browser then goes to /login
// (src/lib/session-expiry.ts). CLAWBOX_WS_SESSION_RECHECK_MS exists for the
// tests, which cannot wait the default out.
const upgradeSessionWatch = createUpgradeSessionWatch({
  verify: upgradeSession,
  recheckMs: recheckMsFromEnv(process.env.CLAWBOX_WS_SESSION_RECHECK_MS),
});

// A project app's socket holds no longer than what admitted it: the window's
// app token, closed when it runs out, or the session — and either way at the
// next recheck after a password change, a removed user or org mode switched
// on for a member of staff.
const appSocketWatch = createUpgradeSessionWatch({
  verify: (key) => {
    const who = appSocketPerson(key);
    return who && (who.isOwner || !readSessionConfig().orgMode) ? who : null;
  },
  recheckMs: recheckMsFromEnv(process.env.CLAWBOX_WS_SESSION_RECHECK_MS),
});

// A non-owner's socket to the SHARED Control UI (see relayedChatUser) holds
// for as long as the session AND the owner's sharing do: turning the switch
// off closes it on the next recheck, as a revoked session would be.
const sharedGatewayWatch = createUpgradeSessionWatch({
  verify: (cookieHeader) => {
    const session = upgradeSession(cookieHeader);
    if (!session) return null;
    if (session.isOwner) return session;
    const { openclawShared, orgMode } = readSessionConfig();
    return openclawShared && !orgMode ? session : null;
  },
  recheckMs: recheckMsFromEnv(process.env.CLAWBOX_WS_SESSION_RECHECK_MS),
});

// A non-owner's Terminal or remote desktop holds for as long as the session
// AND the box is not an organisation box: the owner turning `org_mode` on
// closes it on the next recheck, as a revoked session would be.
const orgMemberWatch = createUpgradeSessionWatch({
  verify: (cookieHeader) => {
    const session = upgradeSession(cookieHeader);
    if (!session) return null;
    return session.isOwner || !readSessionConfig().orgMode ? session : null;
  },
  recheckMs: recheckMsFromEnv(process.env.CLAWBOX_WS_SESSION_RECHECK_MS),
});

// A paired phone's HTTP answer still being sent — a chat reply, a log — was
// admitted once, like a socket, so it is held to the same watch and cut when
// its session ends (TASK-3923). Paired phones only: a browser's own login is
// not looked at again. A project app's request brings the app token instead.
// A request that arrived whole and has no answer yet is left to answer: it may
// be the one that ends the session (a password change, two-factor turned on, a
// factory reset). It is looked at again, so an answer that then streams is cut.
function attachPairedPhoneWatch(server) {
  server.prependListener("request", (req, res) => {
    const app = splitAppTokenPath((req.url || "").split("?")[0]);
    const key = app ? { appId: app.id, token: app.token, cookie: req.headers.cookie } : req.headers.cookie;
    const session = app ? appSocketPerson(key) : upgradeSession(key);
    if (!session?.pd) return;
    let forget;
    const hold = (current) => {
      forget = (app ? appSocketWatch : upgradeSessionWatch).watch(key, current, () => (req.complete && !res.headersSent ? hold(null) : res.destroy()));
    };
    hold(session);
    res.once("close", () => forget());
  });
}

/** The watch an admitted socket is held to. */
function sessionWatchFor(gate, identity) {
  if (!identity || identity.isOwner) return upgradeSessionWatch;
  if (gate.gateway) return sharedGatewayWatch;
  return gate.userChat ? upgradeSessionWatch : orgMemberWatch;
}

/**
 * Watch a gated `ws` socket: end it with the session-expired close code, which
 * the browser reads as "signed out", and drop it outright if the peer never
 * answers the closing handshake. `onEnd` tears down what it is relayed to.
 * Returns that ending, for a caller that finds the session over first.
 */
function endWsWithSession(clientWs, req, identity, onEnd = () => {}, watcher = upgradeSessionWatch) {
  if (!identity) return undefined;
  const endNow = () => {
    // The browser's close first, so the code it reads is this one and not
    // whatever the upstream's teardown would have closed it with.
    try {
      clientWs.close(SESSION_EXPIRED_CLOSE_CODE, SESSION_EXPIRED_CLOSE_REASON);
    } catch {
      // already closing
    }
    onEnd();
    setTimeout(() => {
      if (clientWs.readyState !== WebSocket.CLOSED) clientWs.terminate();
    }, 2_000).unref();
  };
  const unwatch = watcher.watch(req.headers.cookie, identity, endNow);
  clientWs.once("close", unwatch);
  return endNow;
}

// ─── A ClawBox user's chat (not the owner's) ───
// The owner's chat socket is piped to the gateway, which also checks its own
// token. A cookie that names ANOTHER ClawBox user is different — their chat
// must reach only their own sessions, and their browser is never given the
// token — so that socket ends here and scripts/gateway-user-relay.js speaks to
// the gateway for them.
const OPENCLAW_CONFIG_PATH = `${
  process.env.CLAWBOX_OPENCLAW_HOME
  || process.env.OPENCLAW_HOME
  || `${process.env.HOME || "/home/clawbox"}/.openclaw`
}/openclaw.json`;
const RELAY_IDENTITY_PATH = path.join(process.env.CLAWBOX_ROOT || __dirname, "data", ".gateway-user-relay-device.json");
// Whose chat a media file is (src/lib/chat-media-owners.ts): the relay records
// the files a member of staff's reply names as theirs (TASK-2516), so the
// download card in their chat opens for them and for nobody else.
const chatMediaOwners = createMediaOwners(path.join(process.env.CLAWBOX_ROOT || __dirname, "data", "chat-media-owners.json"));
const OPENCLAW_STATE_DIR = path.dirname(OPENCLAW_CONFIG_PATH);

/** A member of staff's reply named files: record the ones that may be theirs (scripts/chat-reply-media.js). */
function recordStaffReplyMedia(username, claim) {
  const { recorded, refused } = claimReplyMedia({
    username,
    paths: claim.paths,
    since: claim.since,
    until: claim.until,
    // Their own folder only — the staff agent's workspace
    // (src/lib/org-staff-agents.ts staffWorkspaceDir), which nobody else's
    // assistant writes into. A file in the shared media tree is made theirs
    // by the staff MCP relay that ran their tool call (provenance), never by
    // a reply naming it.
    roots: [{ dir: path.join(OPENCLAW_STATE_DIR, "staff", username) }],
    record: chatMediaOwners.recordMediaOwner,
  });
  if (recorded.length > 0 || refused.length > 0) {
    // Counts and reasons only: a path can name a person's document.
    console.log(`[user-chat-relay] a reply's files: ${recorded.length} recorded as the member's, ${refused.length} not (${[...new Set(refused.map((r) => r.reason))].join(", ") || "-"})`);
  }
}
let relayIdentity = null;
const userChatWss = new WebSocket.Server({ noServer: true });

/**
 * The ClawBox user (never the owner) a gateway upgrade's session names, or null.
 *
 * Their own chat (`USER_CHAT_WS_PATH`, what ws-config hands them) is relayed
 * always. The root path is the Control UI's, and is relayed too — unless the
 * owner shares OpenClaw with every user (src/lib/non-owner-scope.ts): then the
 * shared Control UI page carries the gateway token, and its socket is piped to
 * the gateway exactly like the owner's, under `sharedGatewayWatch`.
 */
function relayedChatUser(gate, identity) {
  if (!gate.gateway || !identity || identity.isOwner) return null;
  // An organisation box shares nothing (and refuses the root socket to a user
  // before this is asked — authorizeUpgrade); relaying is the safe reading.
  const { openclawShared, orgMode } = readSessionConfig();
  if (!gate.userChat && openclawShared && !orgMode) return null;
  return identity.username;
}

function relayUserChatUpgrade(req, socket, head, url, identity) {
  userChatWss.handleUpgrade(req, socket, head, (clientWs) => {
    if (!relayIdentity) relayIdentity = loadOrCreateRelayIdentity(RELAY_IDENTITY_PATH);
    // The relay closes its gateway side when the browser's socket closes.
    const endSession = endWsWithSession(clientWs, req, identity);
    // On an organisation box a member of staff talks to their own agent, held
    // to the staff tool policy (scripts/org-staff-policy.js); the socket lasts
    // only as long as the switch, and the owner's admin mark on this user,
    // stay where they were when it opened.
    const config = readSessionConfig();
    const orgMode = config.orgMode;
    const admin = isChatAdmin(config, identity.username);
    const staffAgent = orgMode ? staffAgentId(identity.username) : null;
    if (orgMode && !staffAgent) {
      // A member of staff whose name cannot be an agent id gets no chat at
      // all rather than the home box's relay.
      try { clientWs.close(1008, "This chat is not available."); } catch { /* gone */ }
      return;
    }
    relayUserChat({
      clientWs,
      username: identity.username,
      token: readGatewayToken(OPENCLAW_CONFIG_PATH),
      identity: relayIdentity,
      staffAgent,
      admin,
      staffReady: staffAgent ? staffReadyReader(OPENCLAW_CONFIG_PATH, staffAgent) : undefined,
      stillCurrent: () => {
        // The session itself first: a password change or a removed user ends
        // it before another turn starts, not at the watch's next look.
        if (!upgradeSession(req.headers.cookie)) {
          endSession();
          return false;
        }
        const now = readSessionConfig();
        return now.orgMode === orgMode && isChatAdmin(now, identity.username) === admin;
      },
      // Each turn the user starts is counted against the owner's chat limits
      // for them, read fresh per turn (scripts/user-limits.js); `peek` only asks.
      admitChat: ({ peek = false } = {}) => admitChatRequest(identity.username, readSessionConfig().userLimits, Date.now(), peek),
      onReplyMedia: staffAgent ? (claim) => recordStaffReplyMedia(identity.username, claim) : null,
      connectUpstream: () => new WebSocket(`ws://127.0.0.1:${GATEWAY_PORT}${url}`, {
        // Port-less to satisfy the gateway's strict origin allowlist, as the
        // owner's pipe and the WSS proxy below send it.
        headers: { origin: "http://127.0.0.1", host: `127.0.0.1:${GATEWAY_PORT}` },
      }),
      log: (message) => console.warn(`[user-chat-relay] ${message}`),
    });
  });
}

// An upgrade addressed to a name that is not this box's own (see
// scripts/host-allowlist.js). Checked before the session and before the route,
// on :80 and :443 alike: upgrades never reach the middleware's Host allow-list.
function rejectForeignHostUpgrade(socket) {
  try {
    socket.write("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
  } catch {
    // socket already gone
  }
  socket.destroy();
}

function rejectUpgrade(socket, status = 401) {
  try {
    const line = status === 403 ? "403 Forbidden" : status === 404 ? "404 Not Found" : "401 Unauthorized";
    socket.write(`HTTP/1.1 ${line}\r\nConnection: close\r\n\r\n`);
  } catch {
    // socket already gone
  }
  socket.destroy();
}

// ─── Session secret ───
// Generate or load a persistent secret for signing session cookies.
// Must be set before Next.js server starts so middleware can access it.
const SESSION_SECRET_PATH = path.join(__dirname, "data", ".session-secret");
try {
  let sessionSecret;
  try {
    sessionSecret = fs.readFileSync(SESSION_SECRET_PATH, "utf-8").trim();
  } catch {}
  if (!sessionSecret || sessionSecret.length < 32) {
    sessionSecret = require("crypto").randomBytes(32).toString("hex");
    fs.mkdirSync(path.dirname(SESSION_SECRET_PATH), { recursive: true });
    fs.writeFileSync(SESSION_SECRET_PATH, sessionSecret, { mode: 0o600 });
  }
  process.env.SESSION_SECRET = sessionSecret;
} catch (err) {
  console.warn("[production-server] Failed to set up session secret:", err.message);
}

// ─── Terminal token (TASK-1256) ───
// The PTY server on 127.0.0.1:3006 starts a shell for whoever connects, and
// loopback was the only fence — enough while the box had one human account.
// With ClawBox users every other account on the box is a person who could dial
// that port for the OWNER's shell. So the PTY server refuses any connection
// without this per-boot token, which only this proxy adds, after the session
// check. Set here, before Next boots, so src/instrumentation-node.ts hands it
// to the PTY server it spawns; it never reaches a shell (terminal-server.mjs
// builds each PTY's environment from scratch, and a non-owner's shell starts
// under sudo's env_reset).
if (!process.env.CLAWBOX_TERMINAL_TOKEN) {
  process.env.CLAWBOX_TERMINAL_TOKEN = require("crypto").randomBytes(32).toString("hex");
}

// ─── MCP bearer token ───
// Per-install token the ClawBox MCP server (mcp/clawbox-mcp.ts) uses to
// authenticate back to /setup-api/* — see src/lib/mcp-token.ts. The MCP
// runs as a stdio subprocess of openclaw and has no session cookie, so
// without this every tool call from a Codex / Claude agent gets 307'd
// to /login (POSTs surface as 405, GETs receive the login HTML page).
// Seeded here so proxy.ts can resolve the same value via env on
// the very first request, before src/lib/mcp-token.ts would lazily mint
// one. gateway-pre-start.sh reads the same file to inject the value
// into the MCP server's env when registering it with openclaw.
const MCP_TOKEN_PATH = path.join(__dirname, "data", ".mcp-token");
try {
  let mcpToken;
  try {
    mcpToken = fs.readFileSync(MCP_TOKEN_PATH, "utf-8").trim();
  } catch {}
  if (!mcpToken || mcpToken.length < 32) {
    mcpToken = require("crypto").randomBytes(32).toString("hex");
    fs.mkdirSync(path.dirname(MCP_TOKEN_PATH), { recursive: true });
    fs.writeFileSync(MCP_TOKEN_PATH, mcpToken, { mode: 0o600 });
  }
  // Publish the value FIRST. The re-harden below is a separate concern and it
  // can fail on its own (a root-owned token, a read-only data/); with it inside
  // this try and above this line, an EPERM threw past the assignment and
  // CLAWBOX_MCP_TOKEN was never set — so a permissions hiccup discarded a token
  // that had just been read successfully, and proxy.ts lost the very
  // first-request resolution this block exists to provide. On the Hermes SKU
  // clawbox-gateway.service is masked, so gateway-pre-start.sh's replacement
  // never runs and nothing else repairs it. TASK-657.
  process.env.CLAWBOX_MCP_TOKEN = mcpToken;
  // Re-harden mode on every boot. fs.writeFileSync only applies mode
  // when creating; an existing file from an older install (or one
  // that drifted to broader perms via manual edit) would otherwise
  // stay readable to other local users. The bearer is the sole
  // /setup-api/* credential, so don't trust a reused file's perms.
  // In its own try, because it is the one step here that may fail
  // without costing anything already achieved. The message states the
  // STATE and never a cause: chmod fails with EPERM (another uid owns
  // it), EROFS or EACCES (data/ read-only, or a path component), and
  // no code here can tell which — the same correction the shell copy
  // in scripts/gateway-pre-start.sh got.
  try {
    fs.chmodSync(MCP_TOKEN_PATH, 0o600);
  } catch (err) {
    console.warn(
      `[production-server] Could not re-harden ${MCP_TOKEN_PATH} (${err.code || err.message}); `
        + "if other local users can read it, the MCP bearer for /setup-api/* is exposed on this box.",
    );
  }
} catch (err) {
  console.warn("[production-server] Failed to set up MCP token:", err.message);
}

// ─── Register the MCP server with the agent harness ───
// Having the token is not the same as the agent HAVING the tools: the harness
// only spawns the MCP server if its own config lists it.
//
// On OpenClaw that registration is written by scripts/gateway-pre-start.sh, an
// ExecStartPre of clawbox-gateway.service. On the Hermes SKU that unit is
// masked, so nothing wrote it and `hermes mcp list` answered "No MCP servers
// configured" — the agent had no device tools at all. scripts/register-mcp.sh
// is the Hermes counterpart, and this is where it runs: clawbox-setup.service
// is the one unit active on every edition, and both a deploy and an in-app
// update finish by restarting it.
//
// Fire-and-forget on purpose, and that matters more since TASK-697: the
// reconcile is idempotent, but it is no longer ~200ms. It now also runs
// `hermes plugins doctor`, which imports the plugin in a sandboxed temporary
// HERMES_HOME — seconds on an Orin — on every web-server boot, with no stamp
// and no backoff. The OpenClaw twin (scripts/gateway-pre-start.sh) was given
// both because it runs in an ExecStartPre that the gateway waits on; this one
// blocks nothing, so it pays the cost every time and reports every time.
// It must never delay or block the web server coming up — a device whose UI
// does not start is worse than one whose agent has to wait for the next boot.
try {
  const registerMcp = require("child_process").spawn(
    "/bin/bash",
    [path.join(__dirname, "scripts", "register-mcp.sh")],
    { stdio: ["ignore", "pipe", "pipe"], env: process.env },
  );
  const note = (buf) => {
    const line = buf.toString().trim();
    if (line) console.log(`[production-server] ${line}`);
  };
  registerMcp.stdout.on("data", note);
  registerMcp.stderr.on("data", note);
  registerMcp.on("error", (err) => {
    console.warn("[production-server] MCP registration could not run:", err.message);
  });
} catch (err) {
  console.warn("[production-server] MCP registration could not run:", err.message);
}

// ─── Local-AI bearer token ───
// Per-install token openclaw uses to call our /setup-api/local-ai/* proxy.
// Mirrors the session secret bootstrap so middleware + the proxy route can
// rely on `process.env.LOCAL_AI_TOKEN` being set before any request lands.
// See src/lib/local-ai-token.ts for the verification path.
const LOCAL_AI_TOKEN_PATH = path.join(__dirname, "data", ".local-ai-token");
try {
  let localAiToken;
  try {
    localAiToken = fs.readFileSync(LOCAL_AI_TOKEN_PATH, "utf-8").trim();
  } catch {}
  if (!localAiToken || localAiToken.length < 32) {
    localAiToken = require("crypto").randomBytes(32).toString("hex");
    fs.mkdirSync(path.dirname(LOCAL_AI_TOKEN_PATH), { recursive: true });
    fs.writeFileSync(LOCAL_AI_TOKEN_PATH, localAiToken, { mode: 0o600 });
  }
  process.env.LOCAL_AI_TOKEN = localAiToken;
} catch (err) {
  console.warn("[production-server] Failed to set up local-ai token:", err.message);
}

// ─── Internal-unit token ───
// Per-install credential ClawBox's own systemd units present when they call
// back into this server. clawbox-heartbeat.timer is the first user: its tick
// endpoint is pre-auth (nobody may be logged in) and restarts clawbox-tunnel
// when the advertised hostname has died, so leaving it anonymous handed anyone
// on the LAN — or anyone holding the box's public tunnel URL — a systemd
// restart four times an hour. See src/lib/internal-token.ts.
//
// Written as KEY=value rather than a bare token so systemd can read it with
// `EnvironmentFile=`: PID 1 parses that as root before the unit's ProtectHome
// sandbox applies, which is how a sandboxed unit can present a secret that
// lives under /home.
const INTERNAL_TOKEN_PATH = path.join(__dirname, "data", "internal-token.env");
try {
  let internalToken;
  try {
    const raw = fs.readFileSync(INTERNAL_TOKEN_PATH, "utf-8");
    const match = /^\s*(?:export\s+)?CLAWBOX_INTERNAL_TOKEN=(.*)$/m.exec(raw);
    if (match) internalToken = match[1].trim().replace(/^"(.*)"$/, "$1");
  } catch {}
  if (!internalToken || internalToken.length < 32) {
    internalToken = require("crypto").randomBytes(32).toString("hex");
    fs.mkdirSync(path.dirname(INTERNAL_TOKEN_PATH), { recursive: true });
    fs.writeFileSync(INTERNAL_TOKEN_PATH, `CLAWBOX_INTERNAL_TOKEN=${internalToken}\n`, { mode: 0o600 });
  }
  // Re-harden on every boot: writeFileSync only applies `mode` when creating.
  fs.chmodSync(INTERNAL_TOKEN_PATH, 0o600);
  process.env.CLAWBOX_INTERNAL_TOKEN = internalToken;
} catch (err) {
  console.warn("[production-server] Failed to set up internal token:", err.message);
}

// ─── Honest shutdown ───
// systemd stops this unit with SIGTERM. With no handler the process died on the
// default disposition and systemd recorded
//   `Main process exited, code=exited, status=143/n/a` + `Failed with result 'exit-code'`
// for EVERY clean stop or restart — so `systemctl status clawbox-setup` showed
// red for the rest of the session and the Remote Access panel rendered a
// "failed" alert after a perfectly normal restart. A support engineer cannot
// tell that state apart from a real crash.
//
// Belt and braces with `SuccessExitStatus=143 SIGTERM` in the unit file: this
// makes the exit genuinely 0, the unit line covers the window before this
// handler is installed and any child that still exits 143.
const SHUTDOWN_GRACE_MS = parseInt(process.env.SHUTDOWN_GRACE_MS || "5000", 10);
const managedServers = new Set();
let shuttingDown = false;

function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`[production-server] ${signal} received — closing listeners`);

  // Backstop: a socket that refuses to drain must not turn a clean stop into a
  // SIGKILL (which systemd DOES report as a failure, and rightly).
  const force = setTimeout(() => {
    console.log("[production-server] shutdown grace elapsed — exiting");
    process.exit(0);
  }, SHUTDOWN_GRACE_MS);

  let pending = managedServers.size;
  if (pending === 0) {
    clearTimeout(force);
    process.exit(0);
    return;
  }
  const done = () => {
    if (--pending === 0) {
      clearTimeout(force);
      process.exit(0);
    }
  };
  for (const server of managedServers) {
    try {
      server.close(done);
    } catch {
      done();
    }
  }
}

process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));

// HTTP upgrade proxy — raw TCP pipe (works fine with bun's http.Server).
// Routes by path: UPGRADE_ROUTES entries (e.g. /terminal-ws) go to their
// configured port; everything else goes to the OpenClaw gateway.
//
// We rewrite Origin to `http://127.0.0.1` (no port) so the gateway's
// controlUi.allowedOrigins check passes — the allowlist uses port-less
// entries and a port-suffixed origin would be rejected. Host is rewritten
// to 127.0.0.1:<port> since upstream does need the port for Host routing.
// Forwarded-client headers are DROPPED, not piped through: a request that
// arrives via the Cloudflare tunnel carries the CF forwarded-client set
// (X-Forwarded-For, CF-Connecting-IP, ...), and OpenClaw 2 refuses an
// upgrade that presents proxy attribution from a proxy it has not been
// told to trust - 403 "Proxy client attribution is required. Configure
// gateway.trustedProxies narrowly and make the proxy overwrite or safely
// rebuild forwarded client headers." (reproduced over a live quick tunnel
// on 2026.8.1; this strip is that overwrite). Every proxied upgrade then
// looks like the clean loopback client it is - exactly what LAN requests
// already look like - which also keeps the gateway loopback device-pairing
// auto-approval working for tunnel browsers.
// The x-forwarded-* FAMILY is matched by prefix at the call site — OpenClaw 2
// treats any of them (x-forwarded-user included) as forwarded-client
// evidence; this set carries the attribution headers that do not share the
// prefix.
const FORWARDED_CLIENT_HEADERS = new Set([
  "x-real-ip", "forwarded", "true-client-ip", "cdn-loop",
  "cf-connecting-ip", "cf-connecting-ipv6", "cf-ipcountry", "cf-visitor", "cf-ray", "cf-warp-tag-id",
]);

// ─── A close frame the browser will accept ───────────────────────────────────
//
// noVNC says goodbye with `WebSocket.close()` and no arguments, so the browser
// sends a close frame with an EMPTY payload — no status code, which is legal.
// Python websockify fills the gap in: it records 1005 ("No close status code
// specified by peer") and echoes THAT back on the wire. 1005 is one of the
// codes RFC 6455 reserves for the API and forbids in a frame, so Chromium
// refuses it — `WebSocket connection to 'ws://…/novnc-ws' failed: Received a
// broken close frame containing a reserved status code` on every close of the
// Remote Desktop and of the Browser app, which embeds the same view. Nothing
// was broken except the goodbye, and nothing in the console said so.
//
// The proxy below is a byte pipe, so the repair belongs here: on the route
// that names `sanitizeClose`, the upstream half is walked frame by frame and a
// close frame carrying a code that must not be sent is replaced by an empty
// one — which is precisely what "no status code" looks like on the wire, and
// what the browser itself sent. Everything else is forwarded untouched, and
// the moment a stream stops making sense the rest of it is passed through raw:
// a proxy that cannot parse a frame must still deliver it.

/** The close codes RFC 6455 allows in a FRAME: 1005/1006/1015 are API-only and 1004 is undefined. */
function isSendableCloseCode(code) {
  if (code >= 3000 && code <= 4999) return true;
  return code >= 1000 && code <= 1014 && code !== 1004 && code !== 1005 && code !== 1006;
}

/**
 * One upstream→client stream's rewriter: hand it a chunk, write back what it
 * returns. Stateful, so one per connection.
 */
function createCloseFrameRewriter() {
  const EMPTY = Buffer.alloc(0);
  const CLOSE = 0x8;
  // "headers" — the upstream's 101 response, which is not framed at all;
  // "frames" — parsing; "raw" — forward everything, whatever it is.
  let phase = "headers";
  let held = EMPTY;
  let payloadLeft = 0;

  const join = (parts) => (parts.length === 0 ? EMPTY : parts.length === 1 ? parts[0] : Buffer.concat(parts));

  /** A close frame, or an empty one in its place when its code may not travel. */
  const repairClose = (frame, header, length, masked) => {
    if (length < 2) return frame;
    const code = masked
      ? ((frame[header] ^ frame[header - 4]) << 8) | (frame[header + 1] ^ frame[header - 3])
      : frame.readUInt16BE(header);
    // The reason string goes with the code: websockify's is about the code it
    // invented, and there is no honest way to keep it once the code is gone.
    return isSendableCloseCode(code) ? frame : Buffer.from([0x88, 0x00]);
  };

  return function rewrite(chunk) {
    if (phase === "raw") return chunk;
    // The framebuffer case — mid-payload with nothing held back. VNC pixels
    // must reach the socket without being copied through a parser.
    if (phase === "frames" && held.length === 0 && payloadLeft >= chunk.length) {
      payloadLeft -= chunk.length;
      return chunk;
    }
    let data = held.length ? Buffer.concat([held, chunk]) : chunk;
    held = EMPTY;
    const out = [];

    if (phase === "headers") {
      const end = data.indexOf("\r\n\r\n");
      if (end < 0) {
        // A 101 response's headers are a few hundred bytes; this much without
        // an end of headers is not a handshake we should be reading.
        if (data.length > 16384) { phase = "raw"; return data; }
        held = Buffer.from(data);
        return EMPTY;
      }
      out.push(data.subarray(0, end + 4));
      // Anything but a 101 is an ordinary HTTP body (a 401, a 404) — not frames.
      phase = /^HTTP\/1\.[01] 101/.test(data.subarray(0, 32).toString("latin1")) ? "frames" : "raw";
      data = data.subarray(end + 4);
      if (phase === "raw") { out.push(data); return join(out); }
    }

    for (;;) {
      if (payloadLeft > 0) {
        const take = payloadLeft < data.length ? payloadLeft : data.length;
        if (take > 0) {
          out.push(data.subarray(0, take));
          data = data.subarray(take);
          payloadLeft -= take;
        }
        if (payloadLeft > 0) break;
      }
      if (data.length < 2) { held = Buffer.from(data); break; }
      const opcode = data[0] & 0x0f;
      const masked = (data[1] & 0x80) !== 0;
      let length = data[1] & 0x7f;
      let header = 2 + (masked ? 4 : 0);
      if (length === 126) {
        header += 2;
        if (data.length < 4) { held = Buffer.from(data); break; }
        length = data.readUInt16BE(2);
      } else if (length === 127) {
        header += 8;
        if (data.length < 10) { held = Buffer.from(data); break; }
        const big = data.readBigUInt64BE(2);
        // Past 2^53 the byte counting below stops being exact, and a proxy
        // that miscounts truncates the app's data. Stop parsing instead.
        if (big > BigInt(Number.MAX_SAFE_INTEGER)) { phase = "raw"; out.push(data); return join(out); }
        length = Number(big);
      }
      if (data.length < header) { held = Buffer.from(data); break; }
      if (opcode === CLOSE) {
        // A control frame is never fragmented and never carries more than 125
        // bytes; one that does is a stream this parser no longer understands.
        if (length > 125) { phase = "raw"; out.push(data); return join(out); }
        if (data.length < header + length) { held = Buffer.from(data); break; }
        out.push(repairClose(data.subarray(0, header + length), header, length, masked));
        data = data.subarray(header + length);
        continue;
      }
      out.push(data.subarray(0, header));
      data = data.subarray(header);
      payloadLeft = length;
    }
    return join(out);
  };
}

/** The rewriter as a stream, for the pipe. A throw inside it forwards the chunk rather than dropping the connection. */
function closeFrameSanitizer() {
  const rewrite = createCloseFrameRewriter();
  return new Transform({
    transform(chunk, _encoding, done) {
      let out;
      try {
        out = rewrite(chunk);
      } catch {
        out = chunk;
      }
      done(null, out.length ? out : undefined);
    },
  });
}

// ─── An extra screen's picture (TASK-3885) ───
// The Agent Browser app watches the screens registered in
// ~/.cache/clawbox/screens (scripts/vnc-screens.js). Each is a plain VNC
// server on a loopback port with no websockify in front of it, so this process
// does websockify's one job: a WebSocket on the browser's side, the VNC stream
// as raw bytes on the other. The browser names only the screen's id; the port
// is the registry's, resolved by authorizeUpgrade under the Remote Desktop's
// own rule, and the picture ends with the session like every gated socket
// (and with organisation mode, for a member of staff). A screen's password is
// not handled here: it never touches this socket, noVNC answers the server's
// challenge itself with the password the page was handed over the gated route.
const screenWss = new WebSocket.Server({ noServer: true, maxPayload: 4 * 1024 * 1024 });
/** What may wait in memory for a side that reads slower than the other one sends. */
const SCREEN_MAX_BUFFERED = 4 * 1024 * 1024;

function bridgeScreenSocket(req, socket, head, gate, auth) {
  screenWss.handleUpgrade(req, socket, head, (clientWs) => {
    const vnc = net.connect(auth.screen.vncPort, "127.0.0.1");
    // A VNC server speaks first, with "RFB ": until it has, nothing from the
    // browser goes through, so a registry port that is some other service (the
    // browser's DevTools port, say) is never reached. Ten seconds of silence
    // end the picture too.
    let spoken = false;
    let greeting = Buffer.alloc(0);
    const silent = setTimeout(() => vnc.destroy(), 10_000);
    const end = () => { clearTimeout(silent); vnc.destroy(); };
    endWsWithSession(clientWs, req, auth.identity, end, sessionWatchFor(gate, auth.identity));
    vnc.on("data", (chunk) => {
      if (!spoken) {
        // TCP may deliver the greeting in pieces: judged once four bytes are here.
        greeting = Buffer.concat([greeting, chunk]);
        if (greeting.length < 4) return;
        if (greeting.toString("latin1", 0, 4) !== "RFB ") return clientWs.terminate();
        spoken = true;
        clearTimeout(silent);
        chunk = greeting;
      }
      if (clientWs.readyState !== WebSocket.OPEN) return;
      clientWs.send(chunk, { binary: true }, () => {
        if (clientWs.bufferedAmount <= SCREEN_MAX_BUFFERED) vnc.resume();
      });
      if (clientWs.bufferedAmount > SCREEN_MAX_BUFFERED) vnc.pause();
    });
    vnc.on("close", () => {
      clearTimeout(silent);
      if (clientWs.readyState === WebSocket.OPEN) clientWs.close();
    });
    // The VNC server went away or never answered: the picture ends, the app says so.
    vnc.on("error", () => clientWs.terminate());
    clientWs.on("message", (data) => {
      if (!spoken) return;
      // A VNC server that stopped reading: the picture ends. Pausing the browser's
      // side instead would also hide its close.
      if (vnc.writableLength > SCREEN_MAX_BUFFERED) return clientWs.terminate();
      vnc.write(data);
    });
    clientWs.on("close", end);
    clientWs.on("error", end);
  });
}

function attachUpgradeProxy(server) {
  server.on("upgrade", (req, socket, head) => {
    if (!isAllowedUpgrade(req)) {
      return rejectForeignHostUpgrade(socket);
    }
    const gate = resolveUpgradeTarget(req.url);
    const { targetPort, url, sanitizeClose } = gate;
    const auth = authorizeUpgrade(gate, req);
    if (!auth.ok) {
      return rejectUpgrade(socket, auth.status);
    }
    if (relayedChatUser(gate, auth.identity)) {
      return relayUserChatUpgrade(req, socket, head, url, auth.identity);
    }
    if (auth.screen) return bridgeScreenSocket(req, socket, head, gate, auth);
    const extraHeaders = terminalHeadersFor(gate, auth.identity);
    const upstream = net.connect(targetPort, "127.0.0.1", () => {
      const hostHeader = `127.0.0.1:${targetPort}`;
      const originHeader = "http://127.0.0.1";
      let raw = `${req.method} ${url} HTTP/${req.httpVersion}\r\n`;
      for (let i = 0; i < req.rawHeaders.length; i += 2) {
        const name = req.rawHeaders[i];
        const lc = name.toLowerCase();
        if (lc.startsWith("x-forwarded-") || FORWARDED_CLIENT_HEADERS.has(lc) || isTerminalControlHeader(lc)) continue;
        const value =
          lc === "origin" ? originHeader :
          lc === "host" ? hostHeader :
          req.rawHeaders[i + 1];
        raw += `${name}: ${value}\r\n`;
      }
      for (const [name, value] of Object.entries(extraHeaders)) {
        raw += `${name}: ${value}\r\n`;
      }
      raw += "\r\n";
      upstream.write(raw);
      if (head.length) upstream.write(head);
      socket.pipe(upstream);
      if (sanitizeClose) {
        const filter = closeFrameSanitizer();
        filter.on("error", () => socket.destroy());
        upstream.pipe(filter).pipe(socket);
      } else {
        upstream.pipe(socket);
      }
    });
    upstream.on("error", () => socket.destroy());
    socket.on("error", () => upstream.destroy());
    // A byte pipe has no frame boundary to put a close frame on, so a session
    // that ends cuts both halves; the browser's reconnect then meets the 401s
    // of the gate above and of /setup-api, and src/lib/session-expiry.ts
    // takes it to /login.
    if (auth.identity) {
      const unwatch = sessionWatchFor(gate, auth.identity).watch(req.headers.cookie, auth.identity, () => {
        upstream.destroy();
        socket.destroy();
      });
      socket.once("close", unwatch);
    }
    if (auth.appSocket) {
      const unwatch = appSocketWatch.watch(auth.appSocket.key, auth.appSocket.session, () => {
        upstream.destroy();
        socket.destroy();
      });
      socket.once("close", unwatch);
    }
  });
}

// ─── HTTPS + WSS server ───
const CERT_DIR = path.join(__dirname, "data", "certs");
const HTTPS_PORT = parseInt(process.env.HTTPS_PORT || "443", 10);

function startHttpsServer(httpServer) {
  const certPath = path.join(CERT_DIR, "cert.pem");
  const keyPath = path.join(CERT_DIR, "key.pem");

  if (!fs.existsSync(certPath) || !fs.existsSync(keyPath)) {
    console.log("[production-server] No SSL certs found at", CERT_DIR, "— HTTPS disabled.");
    return;
  }

  try {
    const tlsOptions = {
      cert: fs.readFileSync(certPath),
      key: fs.readFileSync(keyPath),
    };

    // HTTPS server for regular requests — proxy to the HTTP server's handler
    const httpsServer = https.createServer(tlsOptions, (req, res) => {
      httpServer.emit("request", req, res);
    });

    // WSS proxy using the ws library — handles WebSocket upgrades on HTTPS
    const wss = new WebSocket.Server({ noServer: true });

    httpsServer.on("upgrade", (req, socket, head) => {
      if (!isAllowedUpgrade(req)) {
        return rejectForeignHostUpgrade(socket);
      }
      const gate = resolveUpgradeTarget(req.url || "/");
      const auth = authorizeUpgrade(gate, req);
      if (!auth.ok) {
        return rejectUpgrade(socket, auth.status);
      }
      if (relayedChatUser(gate, auth.identity)) {
        return relayUserChatUpgrade(req, socket, head, gate.url, auth.identity);
      }
      if (auth.screen) return bridgeScreenSocket(req, socket, head, gate, auth);
      wss.handleUpgrade(req, socket, head, (clientWs) => {
        const { targetPort, url } = gate;
        const upstreamUrl = `ws://127.0.0.1:${targetPort}${url}`;
        const upstream = new WebSocket(upstreamUrl, {
          headers: {
            // Port-less to satisfy the gateway's strict origin allowlist.
            origin: "http://127.0.0.1",
            host: `127.0.0.1:${targetPort}`,
            ...terminalHeadersFor(gate, auth.identity),
          },
        });
        endWsWithSession(clientWs, req, auth.identity, () => upstream.terminate(), sessionWatchFor(gate, auth.identity));
        if (auth.appSocket) {
          const unwatch = appSocketWatch.watch(auth.appSocket.key, auth.appSocket.session, () => {
            try {
              clientWs.close(SESSION_EXPIRED_CLOSE_CODE, SESSION_EXPIRED_CLOSE_REASON);
            } catch {
              // already closing
            }
            upstream.terminate();
          });
          clientWs.once("close", unwatch);
        }

        // Close clientWs if upstream fails before "open" — without these the
        // client would hang forever waiting for a relay that will never start.
        upstream.on("error", (err) => {
          console.warn("[wss-proxy] upstream error:", err.message);
          if (clientWs.readyState === WebSocket.OPEN) clientWs.close();
        });
        upstream.on("close", () => {
          if (clientWs.readyState === WebSocket.OPEN) clientWs.close();
        });

        upstream.on("open", () => {
          // Relay messages bidirectionally
          clientWs.on("message", (data, isBinary) => {
            if (upstream.readyState === WebSocket.OPEN) {
              upstream.send(data, { binary: isBinary });
            }
          });

          upstream.on("message", (data, isBinary) => {
            if (clientWs.readyState === WebSocket.OPEN) {
              clientWs.send(data, { binary: isBinary });
            }
          });
        });

        clientWs.on("close", () => upstream.close());
        clientWs.on("error", () => upstream.close());
      });
    });

    managedServers.add(httpsServer);
    httpsServer.listen(HTTPS_PORT, "0.0.0.0", () => {
      console.log(`[production-server] HTTPS server listening on port ${HTTPS_PORT}`);
    });

    httpsServer.on("error", (err) => {
      if (err.code === "EACCES") {
        console.warn(`[production-server] Cannot bind HTTPS to port ${HTTPS_PORT} (permission denied). HTTPS disabled.`);
      } else {
        console.warn("[production-server] HTTPS server error:", err.message);
      }
    });
  } catch (err) {
    console.warn("[production-server] Failed to start HTTPS:", err.message);
  }
}

// Monkey-patch http.Server.prototype.listen to capture the server instance
const originalListen = http.Server.prototype.listen;
http.Server.prototype.listen = function (...args) {
  managedServers.add(this);
  // Attached here, on the ONE server Next actually creates, before it starts
  // accepting. HTTPS requests are re-emitted onto this same server (see
  // startHttpsServer), so this single call covers :80 and :443 both.
  //
  // The peer guard goes on FIRST (it prepends, so it runs ahead of Next's
  // handler and ahead of the access log): a request from anywhere but loopback
  // has its CF-Connecting-IP / CF-Connecting-IPv6 / True-Client-IP deleted
  // before the login route can key a lockout bucket on a value the client
  // chose, and before the access line records it as the client's address. The
  // only honest source of those headers on this box is cloudflared, which
  // arrives from 127.0.0.1 — see scripts/proxy-peer.js for what trusting
  // loopback also trusts.
  attachProxyPeerGuard(this);
  attachPairedPhoneWatch(this);
  if (attachAccessLog(this)) {
    console.log("[production-server] HTTP access log enabled");
  }
  if (IS_DEV) {
    attachUpgradeProxy(this);
  } else {
    const MAX_WAIT = 10000;
    const POLL_INTERVAL = 50;
    let elapsed = 0;

    const poll = setInterval(() => {
      elapsed += POLL_INTERVAL;
      if (this.listenerCount("upgrade") > 0 || elapsed >= MAX_WAIT) {
        clearInterval(poll);
        this.removeAllListeners("upgrade");
        attachUpgradeProxy(this);
        if (elapsed >= MAX_WAIT) {
          console.warn("[production-server] Timed out waiting for Next.js upgrade listeners; proxy attached anyway.");
        }
        // Start HTTPS server after HTTP is ready
        startHttpsServer(this);
      }
    }, POLL_INTERVAL);
  }

  http.Server.prototype.listen = originalListen;
  return originalListen.apply(this, args);
};

// A build parked by an update that was killed OUTRIGHT is the box's only build,
// and until here nothing ever looked for it.
//
// install.sh's do_rebuild renames the serving build to `.next-old` before it
// builds and renames it back when the build fails — but only if that shell
// survives to do it. An OOM kill that picks the shell (TASK-709: three in one
// night, `next-build` at 2.1 GB against ollama's 2.3 GB), a power cut or a
// Ctrl-C leaves no `.next` at all and a perfectly good build under a gitignored
// directory. install.sh's own `promote_parked_build` cannot help: it runs
// inside an update, and an update needs THIS server to be up. So the box
// crash-looped on the missing entry with its build sitting on disk, and every
// recovery was by hand.
//
// Deliberately the last thing before the require, and deliberately narrow: it
// does nothing at all unless the entry is already missing — i.e. unless this
// process is about to throw anyway. Everything is best-effort; a failure here
// must never be the reason the server does not start, and the throw below stays
// the real error. clawbox-setup runs as the `clawbox` user, which owns both
// directories (the rename in do_rebuild preserves the inode), and its
// `Restart=always` means a lost race just tries again in three seconds.
try {
  const buildEntry = path.join(__dirname, ".next", "standalone", "server.js");
  const parkedDir = path.join(__dirname, ".next-old");
  const parkedEntry = path.join(parkedDir, "standalone", "server.js");
  // `lstatSync`, not `existsSync`: for the nested standalone layout `postbuild`
  // supports, this path is a symlink into `.next` that DANGLES while the tree is
  // parked, and `existsSync` would call the box's only build absent.
  const present = (p) => { try { fs.lstatSync(p); return true; } catch { return false; } };
  const nextDir = path.join(__dirname, ".next");
  // BOTH transients are private per process. The mutex is the atomic rename of
  // the SOURCE (`.next-old`); sharing a destination buys nothing for that and
  // costs a latch — a stray shared `.next-claim` beside an existing `.next-old`
  // made every later claim fail ENOTEMPTY, here and in install.sh, for ever.
  const claimDir = path.join(__dirname, `.next-claim.${process.pid}`);
  const discardDir = path.join(__dirname, `.next-discard.${process.pid}`);
  /**
   * A rename that answers WHY it failed instead of throwing.
   *
   * The distinction matters at the claim below: ENOENT means the other
   * reclaimer took the parked tree, which is a normal outcome and not a
   * problem; anything else — EROFS, EACCES, ENOSPC — is a real failure an
   * operator has to see, and reporting it as "someone else got there first"
   * would be a false cause in the one line they triage from.
   */
  const renameQuiet = (from, to) => {
    try { fs.renameSync(from, to); return null; } catch (err) { return err; }
  };

  // The drain, and install.sh's `drain_build_transients` is its twin — keep the
  // two in step. A process killed mid-claim leaves the box's only build under a
  // private name nothing else looks at, so every orphan is dealt with before
  // either reclaimer decides anything: junk goes, a build is adopted under the
  // parked name by a rename (safe against a LIVE owner, whose placement then
  // fails and which stands down), and a build that would displace a parked one
  // is reported and left rather than destroyed.
  const hasEntry = (dir) => present(path.join(dir, "standalone", "server.js"));
  for (const name of fs.readdirSync(__dirname)) {
    if (!name.startsWith(".next-claim.") && !name.startsWith(".next-discard.")) continue;
    const orphan = path.join(__dirname, name);
    if (!hasEntry(orphan)) {
      fs.rmSync(orphan, { recursive: true, force: true });
      continue;
    }
    if (renameQuiet(orphan, parkedDir) === null) {
      console.warn(`[production-server] Adopted a build left behind by an interrupted reclaim (${name}).`);
      continue;
    }
    // A rename onto a non-empty destination fails whatever is in it, so "it
    // failed" is not "there is a build there". An entry-less but non-empty
    // `.next-old` — an interrupted `rm -rf` in set_previous_build_aside leaves
    // exactly that — is worth nothing and must not strand a real build for ever.
    //
    // CLAIMED before it is destroyed, never probed and then deleted: those are
    // two syscalls apart and a concurrent set_previous_build_aside can rename a
    // real build into `.next-old` in between, which a check-then-delete would
    // destroy. The claim is a rename to the private discard name — the same
    // mutex the whole reclaim rests on — and what was claimed is asked again
    // before anything is removed.
    if (!hasEntry(parkedDir)) {
      if (renameQuiet(parkedDir, discardDir) === null) {
        if (hasEntry(discardDir)) {
          // It gained a build between the probe and the claim. Put it back and
          // leave the orphan for the next run.
          renameQuiet(discardDir, parkedDir);
          console.warn(`[production-server] ${name} holds a build and .next-old gained one — leaving it for the next run.`);
          continue;
        }
        fs.rmSync(discardDir, { recursive: true, force: true });
      }
      if (renameQuiet(orphan, parkedDir) === null) {
        console.warn(`[production-server] Adopted a build left behind by an interrupted reclaim (${name}).`);
      } else {
        console.warn(`[production-server] Could not adopt ${name} into .next-old.`);
      }
      continue;
    }
    console.warn(`[production-server] ${name} holds a build and .next-old already does — leaving it for the next run.`);
  }


  // …and "no entry, a parked one exists" is not on its own the killed rebuild
  // this block repairs. It is ALSO the normal state of a rebuild in flight, for
  // the whole length of the build: install.sh's do_rebuild renames `.next` to
  // `.next-old` and `next build` writes the standalone entry last. This process
  // was started inside that window as a matter of routine — clawbox-gateway.service
  // carried `Wants=clawbox-setup.service`, so every gateway (re)start started the
  // service do_rebuild had just stopped (e2e-install run 33971129750: four
  // seconds after the stop). That line is gone (TASK-728), which removes the
  // routine trigger and not the case: `install.sh --step rebuild` run by hand, a
  // box where the gateway unit was never installed so gateway_setup is skipped,
  // and an operator (or the sudoers grant) restarting clawbox-setup all still
  // land inside the window. Reclaiming
  // there `rm -rf`s the half-written build
  // out from under `next build` and renames the previous one on top of it, and
  // the box comes back on the build the update was replacing.
  //
  // So the rebuild says so: set_previous_build_aside stamps the tree it parks
  // with its PID, the boot id, and that process's start time. Only a stamp that
  // can be PROVEN to name a running rebuild refuses the reclaim — anything
  // else, absent (every build parked before this existed) or of another shape
  // or from another boot or naming a process that is gone, leaves this block
  // behaving exactly as it did before the stamp existed. That is the safe
  // direction to fail in: a mid-build reclaim costs one failed update, while a
  // stamp wrongly believed live costs a crash-looping box with its only build
  // on disk — the state this whole block was added to end.
  //
  // All three fields, because none of them identifies a process on its own. A
  // PID means nothing across boots, and within a boot it is REUSED: a number
  // that has been handed to something unrelated would hold the reclaim off for
  // as long as that process lives, which is the brick this exists to prevent.
  // Start time (field 22 of /proc/<pid>/stat) is what pins the number to one
  // process. Reading /proc is also how liveness is answered — the entry is
  // world-readable, so this needs no permission over root's rebuild shell.
  const OWNER_STAMP = ".rebuild-pid";
  const stampPath = path.join(parkedDir, OWNER_STAMP);
  const readTrimmed = (p) => { try { return fs.readFileSync(p, "utf-8").trim(); } catch { return ""; } };
  /** Field 22 of /proc/<pid>/stat, or "" if that process is not there. */
  const startTimeOf = (pid) => {
    const stat = readTrimmed(`/proc/${pid}/stat`);
    // Field 2 is the command, parenthesised and free to contain spaces and
    // parens of its own, so read from after the LAST ") ": field 3 is then
    // index 0 and field 22 is index 19.
    const cut = stat.lastIndexOf(") ");
    if (cut < 0) return "";
    return stat.slice(cut + 2).split(" ")[19] ?? "";
  };
  const rebuildOwnerPid = () => {
    // Exactly three fields, and a PID that is nothing but digits.
    // `Number.parseInt` accepts "123junk" and destructuring ignores extra
    // fields, so either would let a stamp this file cannot vouch for refuse the
    // reclaim — the expensive direction, per the paragraph above.
    const fields = readTrimmed(stampPath).split(/\s+/);
    if (fields.length !== 3 || !/^[1-9][0-9]*$/.test(fields[0])) return 0;
    const [rawPid, stampBootId, stampStartTime] = fields;
    const pid = Number(rawPid);
    if (!Number.isSafeInteger(pid)) return 0;
    const bootId = readTrimmed("/proc/sys/kernel/random/boot_id");
    if (!bootId || bootId !== stampBootId) return 0;
    if (!stampStartTime || startTimeOf(pid) !== stampStartTime) return 0;
    return pid;
  };

  if (!present(buildEntry) && present(parkedEntry)) {
    const owner = rebuildOwnerPid();
    if (owner) {
      console.warn(`[production-server] No .next build yet — a rebuild is in progress (pid ${owner}), leaving .next-old alone.`);
    } else {
      // Said out loud when a stamp is there but proves nothing — stale, from
      // another boot, or unreadable. Reclaiming is right in all three cases,
      // but a guard that is silently inoperative (a future UMask on the
      // root-update unit would do it) must not look like one that never fired.
      if (present(stampPath)) {
        console.warn("[production-server] .next-old carries a rebuild stamp that names no live rebuild — treating the parked build as abandoned.");
      }
      console.warn("[production-server] No .next build, but .next-old holds one — an update was killed mid-rebuild. Putting it back.");

      // THE CLAIM, and the whole of TASK-729's fix. There are two reclaimers of
      // these directories — this one and install.sh's promote_parked_build —
      // with no lock between them, and both used to run the same non-atomic
      // pair, `rm -rf .next` then `mv .next-old .next`. Whichever arrived
      // second deleted what the first had just restored and then failed its own
      // rename into this file's best-effort catch, leaving the box with NEITHER
      // tree: the exact outcome the park exists to prevent.
      //
      // A rename is atomic and has exactly one winner, so the claim goes first
      // and nothing is destroyed before it. The loser returns having touched
      // nothing, which is the whole point.
      const claimErr = renameQuiet(parkedDir, claimDir);
      if (claimErr && claimErr.code === "ENOENT") {
        console.warn("[production-server] Another reclaim took the parked build first — leaving it to finish.");
      } else if (claimErr) {
        // Not a lost race: the tree is still there and this box could not move
        // it. Same sentence the outer catch used to produce, because it is the
        // line an operator triages from.
        console.warn("[production-server] Could not reclaim a parked build:", claimErr.message);
      } else {
        // Everything from here destroys only PRIVATE names. `.next` is moved
        // aside rather than deleted, so even if "it has no build entry" was
        // raced by the other reclaimer placing a good one, nothing is lost.
        // The move-aside's result is the difference between "somebody took our
        // claim" and "this filesystem will not let us move a directory".
        // Discarded, an EACCES/EROFS/EBUSY here left `.next` in place, made the
        // placement fail ENOTEMPTY, and was then reported as a lost race while
        // the build stayed under the claim — a false cause on a process that is
        // about to crash-loop for want of an entry.
        const asideErr = renameQuiet(nextDir, discardDir);
        if (asideErr && present(nextDir)) {
          console.warn(
            `[production-server] Could not move .next aside (${asideErr.message}) — the parked build stays claimed at ${path.basename(claimDir)}.`,
          );
        } else if (!renameQuiet(claimDir, nextDir)) {
          fs.rmSync(discardDir, { recursive: true, force: true });
          console.warn("[production-server] Restored the parked build. Run the update again to get the new one.");
          // Its own try, deliberately: the reclaim is already done by the lines
          // above, and `force` swallows ENOENT but not EACCES or EIO. Letting
          // one reach the catch below would report "Could not reclaim a parked
          // build" over a reclaim that succeeded — a false failure in the line
          // an operator triages from.
          try {
            fs.rmSync(path.join(nextDir, OWNER_STAMP), { force: true });
          } catch {
            // A stale stamp inside the restored tree is inert: the next park
            // overwrites it, and nothing else reads it there.
          }
        } else {
          // Our claim was folded back by the other reclaimer, which means it is
          // placing this same build. Return what we moved aside and get out of
          // its way; the tree is not lost, it is in the other one's hands.
          if (renameQuiet(discardDir, nextDir)) {
            fs.rmSync(discardDir, { recursive: true, force: true });
          }
          console.warn("[production-server] Another reclaim claimed the parked build mid-flight — leaving it to finish.");
        }
      }
    }
  }
} catch (err) {
  console.warn("[production-server] Could not reclaim a parked build:", err.message);
}

require("./.next/standalone/server.js");

// After Next has started: the title Next gave this process is ours again
// (scripts/process-title.js says why — a run's `pkill -f next-server` took
// the box down on 2026-09-05).
require("./scripts/process-title.js").guardProcessTitle();

// Public app links (TASK-1478): one loopback listener and one quick tunnel per
// app the owner published from the desktop, each serving that app and nothing
// else. Best-effort: a failure here never takes the desktop down.
try {
  const publicLinks = require("./scripts/public-app-links.js").startPublicAppLinks({
    root: process.env.CLAWBOX_ROOT || __dirname,
  });
  process.on("exit", () => publicLinks.stop());
} catch (err) {
  console.warn("[production-server] Public app links did not start:", err.message);
}
