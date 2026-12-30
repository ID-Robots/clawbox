"use strict";
// The owner's proof on a project app's requests under /apps/<id>/
// (src/lib/app-proxy.ts), in CommonJS so the middleware (src/proxy.ts), the
// proxy route and the WebSocket upgrade gate in production-server.js all read
// the same rule.
//
// The app's document is served under a CSP sandbox, so it has an opaque
// origin and every request it makes itself — its assets, its API, a form, a
// socket — carries no cookie. Those requests used to be let through with no
// check at all, which put every app's API on the LAN and the tunnel for
// anyone who knew the address. Now the proxy answers the signed-in document
// request with a redirect to `/apps/<id>/~s/<token>/…`: the token is minted
// from that session, bound to the app id and the session generation, signed
// with the session secret, and short-lived. Everything the document then asks
// for is under that path (the proxy rewrites the app's own `/apps/<id>`
// references to it), so the token rides along where no cookie can. The
// proxy checks it and strips it before the app sees the request.
//
// The token carries the session's own `u`/`sv` claims, so it speaks for the
// same person the cookie did and dies with them: a password change (the
// generation), a removed user or a reset user (the registry's `sv`). An app
// socket opened on it is closed when it runs out (production-server.js).

/* eslint-disable @typescript-eslint/no-require-imports */
const crypto = require("crypto");
const { identityFromClaims } = require("./session-cookie.js");

/** The path segment that introduces a token: `/apps/<id>/~s/<token>/…`. */
const APP_TOKEN_MARK = "~s";
/** How long a token lives at most; never past the session that minted it. */
const APP_TOKEN_TTL_S = 12 * 60 * 60;

const APP_ID_RE = /^[a-zA-Z0-9_-]{1,64}$/;
const TOKEN_RE = /^[A-Za-z0-9_-]{1,1024}\.[A-Za-z0-9_-]{43}$/;
/** What a signature is over: never a bare payload, so a token is never a session cookie or the other way round. */
const DOMAIN = "clawbox-app-token\n";

function sign(secret, payload) {
  return crypto.createHmac("sha256", secret).update(DOMAIN + payload).digest("base64url");
}

/**
 * `/apps/<id>/~s/<token>/rest` → `{ id, token, rest }` (`rest` is "" or
 * starts with "/"); null for a path that carries no token segment.
 *
 * @param {string} pathname
 * @returns {{ id: string, token: string, rest: string } | null}
 */
function splitAppTokenPath(pathname) {
  const m = /^\/apps\/([^/]+)\/~s\/([^/]*)(\/.*)?$/.exec(pathname || "");
  if (!m || !APP_ID_RE.test(m[1])) return null;
  return { id: m[1], token: m[2], rest: m[3] || "" };
}

/**
 * A token for app `appId`, from the VERIFIED claims of the session that opened
 * it. Its expiry is the session's own or APP_TOKEN_TTL_S from now (rounded
 * down to the hour, so a window opened again within the hour gets the same
 * address and the browser's cache of the app's files), whichever comes first.
 *
 * @param {{ secret: string, appId: string, sessionGen: number, claims: Record<string, unknown>, now?: number }} input
 * @returns {string}
 */
function mintAppToken({ secret, appId, sessionGen, claims, now = Date.now() }) {
  const nowS = Math.floor(now / 1000);
  const cap = Math.floor((nowS + APP_TOKEN_TTL_S) / 3600) * 3600;
  const exp = typeof claims.exp === "number" && Number.isFinite(claims.exp) ? Math.min(claims.exp, cap) : cap;
  /** @type {Record<string, unknown>} */
  const body = { a: appId, exp, gen: sessionGen };
  if (typeof claims.u === "string") body.u = claims.u;
  if (typeof claims.sv === "string") body.sv = claims.sv;
  // A paired phone's window dies with its Revoke (TASK-3703), like its cookie.
  if (typeof claims.pd === "string") body.pd = claims.pd;
  const payload = Buffer.from(JSON.stringify(body)).toString("base64url");
  return `${payload}.${sign(secret, payload)}`;
}

/**
 * Who a token speaks for — `{ username, isOwner, exp }`, and `pd` for a
 * paired phone's — or null: a bad
 * signature, another app's token, an expired one, one from before a password
 * change, or one whose user is gone. Never throws.
 *
 * @param {string} token
 * @param {{ secret?: string, appId: string, sessionGen: number, owner: string, users: ReadonlyMap<string, string>, devices?: ReadonlySet<string>, now?: number }} facts
 * @returns {{ username: string, isOwner: boolean, exp: number, pd?: string } | null}
 */
function verifyAppToken(token, facts) {
  try {
    if (!facts.secret || typeof token !== "string" || !TOKEN_RE.test(token)) return null;
    const dot = token.indexOf(".");
    const payload = token.slice(0, dot);
    const given = Buffer.from(token.slice(dot + 1));
    const expected = Buffer.from(sign(facts.secret, payload));
    if (given.length !== expected.length || !crypto.timingSafeEqual(given, expected)) return null;
    const claims = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
    if (typeof claims !== "object" || claims === null) return null;
    if (claims.a !== facts.appId) return null;
    const nowS = Math.floor((facts.now ?? Date.now()) / 1000);
    if (typeof claims.exp !== "number" || claims.exp <= nowS) return null;
    if (claims.gen !== facts.sessionGen) return null;
    const identity = identityFromClaims(claims, facts.owner, facts.users, facts.devices);
    return identity ? { ...identity, exp: claims.exp, pd: claims.pd } : null;
  } catch {
    return null;
  }
}

module.exports = { APP_TOKEN_MARK, APP_TOKEN_TTL_S, splitAppTokenPath, mintAppToken, verifyAppToken };
