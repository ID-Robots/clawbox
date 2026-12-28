"use strict";
/* eslint-disable @typescript-eslint/no-require-imports */

// The OpenClaw half of src/lib/chat-scope.ts, for production-server.js's
// gateway relay (scripts/gateway-user-relay.js), which runs as plain CommonJS
// before Next.js and cannot import the TypeScript module. The key shapes and
// the reasoning behind them are in that file; src/tests/unit/chat-scope.test.ts
// runs both copies over the same table so they cannot drift.
//
//   main  agent:<agentId>:clawbox-user-<name>
//   tab   agent:<agentId>:clawbox-utab-<12 hex>-<name>

const crypto = require("crypto");

const NAME = "[a-z_][a-z0-9_-]{0,31}";
const TAB_ID = "[0-9a-f]{12}";
const AGENT = "[a-z0-9][a-z0-9_-]{0,63}";

const USER_MAIN_RE = new RegExp(`^agent:(${AGENT}):clawbox-user-(${NAME})$`);
const USER_TAB_RE = new RegExp(`^agent:(${AGENT}):clawbox-utab-${TAB_ID}-(${NAME})$`);
const NAME_RE = new RegExp(`^${NAME}$`);

/** The agent a gateway key belongs to (`agent:<id>:…`), `main` for a bare key. */
function agentIdOfKey(key) {
  const m = /^agent:([^:]+):/.exec(String(key));
  return (m ? m[1] : "main").toLowerCase();
}

/** A user's main conversation, under the agent the gateway's own main key names. */
function openclawUserMainKey(gatewayMainKey, username) {
  if (typeof username !== "string" || !NAME_RE.test(username)) {
    throw new Error(`Not a ClawBox username: ${JSON.stringify(username)}`);
  }
  return `agent:${agentIdOfKey(gatewayMainKey)}:clawbox-user-${username}`;
}

/** The user an OpenClaw key belongs to, or null for a key in the owner's space. */
function chatKeyUser(key) {
  if (typeof key !== "string") return null;
  const k = key.trim().toLowerCase();
  const m = USER_MAIN_RE.exec(k) || USER_TAB_RE.exec(k);
  return m ? m[2] : null;
}

/** May `username` (never the owner: the relay is only for other users) use the session behind `key`? */
function userMayUseKey(username, key) {
  if (typeof key !== "string" || !key.trim()) return false;
  return chatKeyUser(key) === username;
}

// ── Whose conversation a live call's secret was made for ────────────────────
//
// A call's SDP offer names no conversation, only the one-use secret the
// gateway made for it. The relay notes here which of a user's keys each secret
// belongs to, and the offer route asks (callSecretKey). Hashed, never the
// secret itself; on `globalThis` because the relay and the Next routes are one
// process with a copy of this module each, as in scripts/user-limits.js.

const CALL_SECRETS_KEY = Symbol.for("clawbox.callSecrets");
/** Longer than the minute the gateway takes one for: it is the gateway that calls a secret expired. */
const CALL_SECRET_MS = 2 * 60_000;

/** @returns {Map<string, { sessionKey: string, at: number }>} */
function callSecrets() {
  const g = /** @type {Record<symbol, any>} */ (/** @type {unknown} */ (globalThis));
  return (g[CALL_SECRETS_KEY] ??= new Map());
}

/** @param {string} secret */
const hashOf = (secret) => crypto.createHash("sha256").update(secret).digest("hex");

/**
 * @param {string} secret
 * @param {string} sessionKey
 */
function noteCallSecret(secret, sessionKey) {
  const secrets = callSecrets();
  const now = Date.now();
  for (const [hash, made] of secrets) if (now - made.at > CALL_SECRET_MS) secrets.delete(hash);
  secrets.set(hashOf(secret), { sessionKey, at: now });
}

/**
 * The user's conversation `secret` was made for, or null for one the relay
 * never handed out: the owner's, whose chat is not relayed.
 * @param {string} secret
 * @returns {string | null}
 */
function callSecretKey(secret) {
  const made = callSecrets().get(hashOf(secret));
  return made && Date.now() - made.at <= CALL_SECRET_MS ? made.sessionKey : null;
}

module.exports = { agentIdOfKey, openclawUserMainKey, chatKeyUser, userMayUseKey, noteCallSecret, callSecretKey };
