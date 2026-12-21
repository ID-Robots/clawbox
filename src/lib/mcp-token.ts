import fs from "fs";
import path from "./runtime-path";
import crypto from "crypto";

/**
 * Per-install bearer token used to authenticate the ClawBox MCP server
 * back to its own Next.js API at `/setup-api/*`.
 *
 * The MCP server (`mcp/clawbox-mcp.ts`) runs as a stdio subprocess of
 * openclaw and has no session cookie. Once the setup wizard finishes,
 * `src/proxy.ts` gates every `/setup-api/*` request on a valid
 * HMAC-signed session cookie, so without this carve-out every tool
 * call from a Codex / Claude agent gets 307'd to `/login` — POSTs
 * surface as 405 (the login route is GET-only), GETs receive the
 * login HTML page that `JSON.parse` chokes on with "Failed to parse
 * JSON".
 *
 * Token semantics mirror `src/lib/local-ai-token.ts` exactly: a
 * per-install secret persisted to `data/.mcp-token`, env-overridable
 * for tests via `CLAWBOX_MCP_TOKEN`, lazy creation on first read so
 * `production-server.js` doesn't have to be the only seeder. No
 * legacy sentinels — this is a fresh capability with no upgrade
 * compatibility window to maintain.
 *
 * PRECEDENCE, and it is not symmetric. `CLAWBOX_MCP_TOKEN` wins when
 * the value is first resolved — that is what makes it a test override
 * and what lets `production-server.js` seed it before the first
 * request. But the FILE is the rotation's authority: it is what
 * `mcp/lib/api.ts` presents and what `scripts/gateway-pre-start.sh`
 * rewrites. So the env value holds only until the FIRST bearer check
 * that fails against it: that check re-reads the file and adopts what
 * it finds, whether or not anything rotated, and the env value stops
 * being accepted from then on. Said plainly because it is easy to read
 * the rate limit as "only on a rotation" — `lastReadFileId` starts
 * null, so the first failed check of the process always reads.
 *
 * In production that is inert: the only setter of the variable is
 * `production-server.js`, and it sets it to this same file's contents,
 * so the adoption is a no-op until a real rotation. An operator who
 * pins the variable to something else should expect the file to win.
 *
 * Verification is constant-time via `crypto.timingSafeEqual` to keep
 * the bearer check robust against timing oracles.
 */

const DATA_ROOT = process.env.CLAWBOX_ROOT
  || (process.env.NODE_ENV === "development" ? process.cwd() : "/home/clawbox/clawbox");
const TOKEN_PATH = path.join(DATA_ROOT, "data", ".mcp-token");

let cached: string | null = null;
/**
 * Identity of the token file the last time a FAILED bearer check re-read it:
 * `dev:ino:mtimeMs`.
 *
 * The failure path is the one an unauthenticated caller controls, so the
 * re-read has to be bounded — but NOT by a wall clock. A time slot is a shared
 * resource an attacker can consume: at more than one bad bearer per interval,
 * the flood takes every slot and the legitimate rotated bearer keeps being
 * rejected, which re-opens the very defect the re-read closes. Gating on the
 * file itself makes the bound exact: the file is read at most ONCE per
 * rotation no matter how many checks fail, and a flood costs one `statSync`
 * per request rather than one read.
 *
 * `mtimeMs` alone is not that identity, and the two rotation shapes are why
 * both halves are needed. `scripts/gateway-pre-start.sh` REPLACES the file
 * (`mv` over it), so the inode changes and the timestamp need not: `mtimeMs`
 * resolution is the filesystem's, and two replacements inside one tick report
 * the same value — the second is then never read, and the bearer the MCP
 * subprocess is now sending stays rejected until something rotates the file a
 * third time. `production-server.js` and `readOrCreateToken` below instead
 * rewrite it IN PLACE, keeping the inode and moving the mtime. Neither field
 * covers both, and together they cost nothing: the `statSync` was already
 * being made.
 */
let lastReadFileId: string | null = null;

/**
 * A coding run's OWN bearer, `data/.mcp-run-token` (TASK-3780). A run's MCP
 * server is pointed at this file by its environment (`CLAWBOX_MCP_TOKEN_FILE`,
 * a path, never a value: argv and --mcp-config are world-readable in /proc)
 * and never reads `data/.mcp-token`. `verifyMcpBearer` takes it like the
 * assistant's, so a run keeps every tool it has; the routes that ANSWER a
 * decision-inbox entry do not (`isMcpRunBearer`, `verifyAssistantMcpBearer`):
 * an answer is the owner's, or the assistant's on the owner's word, and a run
 * is neither.
 *
 * The FILE is the authority, cached by its identity (one `statSync` per check,
 * a read only when it changed): this module is loaded more than once in one
 * server — the proxy's bundle and the routes' — and every copy must take the
 * same token. Minted by a run's spawn (`ensureMcpRunTokenFile`), never by a
 * check: a box that never ran a coding run has none and accepts none.
 */
const RUN_TOKEN_PATH = path.join(DATA_ROOT, "data", ".mcp-run-token");
let runToken: { fileId: string; token: string } | null = null;

function readTokenFile(file: string = TOKEN_PATH): string | null {
  try {
    const raw = fs.readFileSync(file, "utf-8").trim();
    if (raw && raw.length >= 16) return raw;
  } catch {
    // absent, or unreadable to this uid
  }
  return null;
}

function readOrCreateToken(): string {
  const fromEnv = process.env.CLAWBOX_MCP_TOKEN;
  if (fromEnv && fromEnv.length >= 16) return fromEnv;

  const onDisk = readTokenFile();
  if (onDisk) return onDisk;

  const fresh = crypto.randomBytes(32).toString("hex");
  try {
    fs.mkdirSync(path.dirname(TOKEN_PATH), { recursive: true });
    fs.writeFileSync(TOKEN_PATH, fresh, { mode: 0o600 });
  } catch {
    // Disk write failed (read-only fs in tests, permission). The token
    // is still valid for this process; we just can't share it back to
    // the MCP subprocess. Caller surfaces a 401 if the MCP sends a
    // stale (or missing) credential.
  }
  return fresh;
}

export function getMcpToken(): string {
  if (!cached) cached = readOrCreateToken();
  return cached;
}

function matches(presented: string, expected: string): boolean {
  const presentedBuf = Buffer.from(presented);
  const expectedBuf = Buffer.from(expected);
  return (
    presentedBuf.byteLength === expectedBuf.byteLength
    && crypto.timingSafeEqual(presentedBuf, expectedBuf)
  );
}

function presentedBearer(headerValue: string | null): string | null {
  if (!headerValue) return null;
  const match = headerValue.match(/^Bearer\s+(.+)$/i);
  if (!match) return null;
  return match[1].trim() || null;
}

function readRunToken(): string | null {
  let fileId: string;
  try {
    const st = fs.statSync(RUN_TOKEN_PATH, { throwIfNoEntry: false });
    if (!st) return null;
    // The size too: a rewrite in place inside one timestamp tick keeps the
    // inode and the mtime (see lastReadFileId).
    fileId = `${st.dev}:${st.ino}:${st.mtimeMs}:${st.size}`;
  } catch {
    return null;
  }
  if (runToken?.fileId === fileId) return runToken.token;
  const token = readTokenFile(RUN_TOKEN_PATH);
  runToken = token ? { fileId, token } : null;
  return token;
}

/**
 * The run token's file, minted when there is none: what a run's MCP config
 * names (coding-agent.ts runClawboxServer). Created whole — a 0600 temp file
 * linked into place — so a spawn beside it either wins or reads the winner's,
 * and nobody reads half a token. Never throws: a box that cannot write it gets
 * a run whose server has no bearer, never the assistant's.
 */
export function ensureMcpRunTokenFile(): string {
  if (readRunToken()) return RUN_TOKEN_PATH;
  const tmp = `${RUN_TOKEN_PATH}.${process.pid}.${crypto.randomBytes(6).toString("hex")}`;
  try {
    fs.mkdirSync(path.dirname(RUN_TOKEN_PATH), { recursive: true });
    fs.writeFileSync(tmp, crypto.randomBytes(32).toString("hex"), { mode: 0o600, flag: "wx" });
    try {
      fs.linkSync(tmp, RUN_TOKEN_PATH);
    } catch {
      // Another spawn's token is there: it stands. What is there and is not a
      // token (empty, cut short), or a filesystem without links, is replaced whole.
      if (!readRunToken()) fs.renameSync(tmp, RUN_TOKEN_PATH);
    }
  } catch {
    // Unwritable: the run's server finds no token and its calls answer 401.
  } finally {
    try { fs.unlinkSync(tmp); } catch { /* linked and unlinked, or renamed away */ }
  }
  return RUN_TOKEN_PATH;
}

/** Whether the header carries a coding run's own token (above) — refused by the decision inbox's answers. */
export function isMcpRunBearer(headerValue: string | null): boolean {
  const presented = presentedBearer(headerValue);
  const token = presented ? readRunToken() : null;
  return presented !== null && token !== null && matches(presented, token);
}

/** The MCP bearer of a caller: the assistant's, or a coding run's own (see RUN_TOKEN_PATH). */
export function verifyMcpBearer(headerValue: string | null): boolean {
  return isMcpRunBearer(headerValue) || verifyAssistantMcpBearer(headerValue);
}

/** The ASSISTANT's bearer only (`data/.mcp-token`), never a coding run's. */
export function verifyAssistantMcpBearer(headerValue: string | null): boolean {
  const presented = presentedBearer(headerValue);
  if (!presented) return false;

  if (matches(presented, getMcpToken())) return true;

  // The token on disk can be ROTATED under a running web server:
  // scripts/gateway-pre-start.sh replaces it when the gateway can neither read
  // nor re-harden it, and the reconcile it runs afterwards reaches the MCP
  // subprocess only. This process is the verifier, and it holds its own copy —
  // `cached` above, seeded from CLAWBOX_MCP_TOKEN which production-server.js
  // pins at Next.js boot. Nothing orders clawbox-setup.service against
  // clawbox-gateway.service, so a gateway restart mid-uptime (a model/config
  // change, or Restart=always after a crash) used to 401 every /setup-api/*
  // call from the agent's device tools until clawbox-setup happened to restart.
  //
  // Re-read the file, once per rotation, and only on a check that already
  // failed. This widens nothing: data/.mcp-token is 0600 under a directory this
  // uid owns and it is the source `cached` was read from in the first place —
  // the stale value is what has no authority, not the file. TASK-657.
  let fileId: string;
  try {
    const st = fs.statSync(TOKEN_PATH);
    fileId = `${st.dev}:${st.ino}:${st.mtimeMs}`;
  } catch {
    // No file to reconcile against; the cached value is all there is.
    return false;
  }
  if (fileId === lastReadFileId) return false;

  const onDisk = readTokenFile();
  // Spend the rotation's one allowed read only on a read that RETURNED. Stamping
  // the mtime on the attempt let a single transient failure — an EMFILE or ENOMEM
  // on a loaded server, a momentary EACCES inside the rotation window — record
  // this mtime forever, so the rotated token was never adopted until the file
  // changed AGAIN: the 401s this re-read exists to end, re-opened permanently by
  // one unlucky syscall. A file that is genuinely unreadable now costs one failed
  // `open()` per bad bearer, the same order as the `statSync` above it.
  if (!onDisk) return false;
  lastReadFileId = fileId;
  if (onDisk === cached) return false;

  // Adopt on the ROTATION, not on a caller presenting the new value. Making the
  // adoption conditional on `matches(presented, onDisk)` reintroduces the
  // starvation this mtime bound exists to remove: the first failed check after
  // a rotation consumes the one read that mtime allows, and if that check came
  // from a bad bearer the new value is never adopted, so the legitimate one
  // keeps failing until the file is rotated AGAIN. Reading the file is what
  // settles the question — whoever wrote it already holds the credential, and
  // `getMcpToken` would return exactly this value in a process that started now.
  //
  // Only `cached` is written: `process.env.CLAWBOX_MCP_TOKEN` is the value this
  // process STARTED from, and overwriting it would leave a rotated secret in the
  // environment of everything spawned afterwards for no gain — `getMcpToken`
  // consults the env only while `cached` is null.
  cached = onDisk;
  return matches(presented, onDisk);
}

export function _resetMcpTokenCacheForTests(): void {
  cached = null;
  lastReadFileId = null;
  runToken = null;
}
