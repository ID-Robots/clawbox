/**
 * The secret store's SHAPE: what a name, a scope and a value may be, what the
 * box keeps for itself, and what a refusal is called.
 *
 * Its own module, and pure — no `fs`, no `crypto`, no config read — for the
 * reason `coding-permission-rules.ts` is: the secrets card in the browser has
 * to reach the same verdict about a typed name as the route does, and a card
 * that imported the store itself would pull the session secret and the
 * filesystem into the desktop bundle. src/lib/project-secrets.ts re-exports
 * every name here, so a server caller has one import.
 */

export const SECRETS_FILE_NAME = "secrets.json";

/**
 * How many entries the owner may keep.
 *
 * A cap, not a limit anybody reaches by working: it exists because this file is
 * read and rewritten whole on every change and merged into a run's environment,
 * and an unbounded list is an unbounded environment block.
 */
export const MAX_SECRETS = 64;

/**
 * How long one value may be. A PEM-encoded key is a few thousand characters and
 * this has to be able to hold one; a multi-megabyte paste is not a secret, it
 * is a file.
 */
export const MAX_SECRET_VALUE_CHARS = 8_192;

/**
 * The SHORTEST value this store will keep, and why it is a number rather than
 * "anything non-empty".
 *
 * It is the redaction floor (`MIN_REDACT_CHARS` in src/lib/secret-redact.ts is
 * this constant). Redaction cannot match a three-character value without
 * turning every `abc` in a run's timeline into a marker — which is both
 * unreadable and a way to read the value off by watching which substrings
 * vanish. So the two have to agree on one number, and the honest place to
 * enforce it is the SAVE: a value the box would inject but could not scrub is a
 * credential it would print, which is exactly what this feature exists to
 * prevent (found in review). Eight characters is below any real credential and
 * above the length at which substring collisions are routine.
 */
export const MIN_SECRET_VALUE_CHARS = 8;

/**
 * ENV_STYLE, and nothing else: the name becomes an environment variable in a
 * run's process, so the alphabet is the one a shell can name. A leading digit
 * is refused (`2FA_TOKEN` is not a variable a shell can read back), and lower
 * case is refused so the list cannot hold two entries a careless reader sees as
 * one.
 */
export const SECRET_NAME_RE = /^[A-Z][A-Z0-9_]{0,63}$/;

/**
 * The scope that means "every run on this box".
 *
 * `@box`, not `box`, and the `@` is the whole point: a project scope is a
 * project id or folder name, and a folder can perfectly well be CALLED `box`.
 * With the plain word as the sentinel, a secret the owner saved for that one
 * project was stored as box-wide and handed to every run on the device — an
 * authorisation hole with no error anywhere, found in review. `@` is outside
 * `SECRET_SCOPE_RE`, so no project scope can ever collide with this one.
 */
export const BOX_SCOPE = "@box";

/**
 * A project scope is a project id or a project folder's name — one path segment
 * out of the alphabet those already use. Never a path: the scope is a label
 * this module compares, and a scope that could hold `/` or `..` would be a path
 * waiting for somebody to join it to something. And never `@`-anything, which
 * is what keeps `BOX_SCOPE` in a namespace of its own.
 */
export const SECRET_SCOPE_RE = /^[A-Za-z0-9_-]{1,64}$/;

/**
 * Names the box keeps for itself, refused at save time so the owner learns at
 * once rather than wondering why a run ignored the entry.
 *
 * Two kinds, and both matter:
 *
 *  - THE DEVICE'S OWN WIRING. `buildRunEnv` writes HOME, PATH, the artifacts
 *    folder and the `CLAUDE_DS_*` variables that decide which account pays for
 *    a run and which model answers. An entry named one of those would either be
 *    silently dropped (the injection never overwrites) or, in a future where it
 *    was not, move a run onto another account. The whole `CLAWBOX_`, `CLAUDE_`
 *    and `ANTHROPIC_` prefixes are reserved for that reason, not only the names
 *    in use today.
 *
 *  - LOADER AND INTERPRETER HOOKS. `LD_PRELOAD`, `BASH_FUNC_*`, `NODE_OPTIONS`,
 *    `PYTHONSTARTUP` and their family are not configuration; they are ways to
 *    run code in every process a run spawns, including ones the device's own
 *    deny rules are there to contain. This store is for credentials, and an
 *    owner who wants to change how a run's shell starts has the permission
 *    rules for it.
 */
const RESERVED_NAMES: ReadonlySet<string> = new Set([
  "HOME", "USER", "LOGNAME", "PATH", "LANG", "TERM", "NO_COLOR", "SHELL", "SHELLOPTS",
  "BASHOPTS", "IFS", "ENV", "PS4", "CDPATH", "PWD", "OLDPWD",
  "NODE_OPTIONS", "NODE_PATH", "PYTHONSTARTUP", "PYTHONPATH", "PERL5OPT", "PERL5LIB",
  "RUBYOPT", "GIT_SSH_COMMAND", "GIT_ASKPASS", "GIT_EXTERNAL_DIFF", "GIT_CONFIG",
  "GIT_CONFIG_GLOBAL", "GIT_CONFIG_SYSTEM", "SSH_ASKPASS",
]);

/** Prefixes reserved for the same reason — see RESERVED_NAMES. */
// `BASH_` whole rather than `BASH_FUNC_` alone: `BASH_ENV` is read and SOURCED
// by a non-interactive bash before it runs a line of its own body, which is a
// way to run code inside `scripts/claude-ds` itself (found in review). The
// prefix covers it, `BASH_FUNC_x` and whatever bash adds next.
const RESERVED_PREFIXES: readonly string[] = ["CLAWBOX_", "CLAUDE_", "ANTHROPIC_", "BASH_", "LD_", "DYLD_"];

/** True when this name is the device's to write, not the owner's. */
export function isReservedSecretName(name: string): boolean {
  if (RESERVED_NAMES.has(name)) return true;
  return RESERVED_PREFIXES.some((prefix) => name.startsWith(prefix));
}

/**
 * The owner's switch for injection.
 *
 * OFF when absent, unlike the coding agent's media and browser preferences:
 * this is a CONSENT, not a preference. Storing a token is one decision, and
 * handing it to an unattended shell that reaches the internet is another — a
 * box that has never been asked must not have said yes.
 */
export const SECRET_INJECT_CONFIG_KEY = "coding_agent_inject_secrets";

export type SecretRefusal =
  | "invalid_name"
  | "reserved_name"
  | "invalid_scope"
  | "invalid_value"
  | "value_too_long"
  | "value_too_short"
  | "full"
  | "not_found"
  /** An import that would replace an entry the owner already has. */
  | "exists"
  /** An import of a name on the assistant's own-wiring denylist. */
  | "not_importable"
  /** An import of a key the assistant does not hold, or holds in a form the store would refuse. */
  | "not_held"
  /** The assistant's own key file could not be read for an import. */
  | "source_unreadable"
  /** An import's expiry that is neither "run" nor a date still to come. */
  | "invalid_expiry"
  | "store_unreadable"
  | "store_unwritable"
  | "key_unavailable";

export class SecretStoreError extends Error {
  constructor(readonly code: SecretRefusal, message: string) {
    super(message);
    this.name = "SecretStoreError";
  }
}

/** What every surface may see: the label, never the value. */
export interface SecretView {
  name: string;
  /** BOX_SCOPE, or the id of the project it belongs to. */
  scope: string;
  createdAt: number;
  updatedAt: number;
  /** Did the owner tick this one for a run's environment? */
  inject: boolean;
  /**
   * False when the row cannot be opened with this box's current key — the
   * session secret was replaced (a factory reset), or the file was carried over
   * from another device. The name is still shown, because the owner's next move
   * is to type the value again under it.
   */
  readable: boolean;
  /** Only on an entry that has one — see SecretExpiry. */
  expiresAt?: SecretExpiry;
  /**
   * Beside `expiresAt` only: true once no run will be handed this entry again —
   * its date has passed, or it was the one run's and that run has had it.
   */
  expired?: boolean;
}

/**
 * How long a COPY from the assistant may reach runs (src/lib/assistant-secrets.ts).
 *
 *  - absent: like a typed entry, until the owner removes it;
 *  - `"run"`: the next run handed it, and no other — the entry is removed when
 *    that run ends (src/lib/coding-agent.ts);
 *  - an ISO-8601 instant: until then, and never after.
 *
 * An optional field on the row, so a row without one — every row an older build
 * wrote — is read exactly as before.
 */
export type SecretExpiry = "run" | string;

export const SECRET_EXPIRY_RUN = "run";

/**
 * A stored expiry, read for a decision: `undefined` for none, `"run"`, or the
 * instant in milliseconds. Anything else a row holds — a hand edit, a format a
 * later build wrote — reads as already over (`-Infinity`): an expiry this build
 * cannot read is one it must not extend.
 */
export function readSecretExpiry(value: unknown): undefined | "run" | number {
  if (value === undefined || value === null) return undefined;
  if (value === SECRET_EXPIRY_RUN) return SECRET_EXPIRY_RUN;
  const at = typeof value === "string" && ISO_INSTANT_RE.test(value) ? Date.parse(value) : NaN;
  return Number.isFinite(at) ? at : -Infinity;
}

/** A full ISO-8601 instant as `Date#toISOString` writes it, or with an offset. */
const ISO_INSTANT_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,3})?)?(Z|[+-]\d{2}:\d{2})$/;

/** True when an entry with this expiry may no longer reach any run but the one that has it. */
export function isSecretExpired(expiresAt: unknown, usedBy: unknown, now: number = Date.now()): boolean {
  const expiry = readSecretExpiry(expiresAt);
  if (expiry === undefined) return false;
  if (expiry === SECRET_EXPIRY_RUN) return typeof usedBy === "string" && usedBy.length > 0;
  return expiry <= now;
}

/** True when `scope` is one this store recognises. */
export function isValidSecretScope(scope: string): boolean {
  return scope === BOX_SCOPE || SECRET_SCOPE_RE.test(scope);
}

/**
 * Scopes the DEVICE files its own credentials under, in the same encrypted
 * file and under the same key as the owner's secrets — and nowhere else.
 *
 * The first is the Anthropic account pool (src/lib/anthropic-accounts.ts): an
 * OAuth token or API key per account, which a coding run and the gateway spend
 * but which is not one of the owner's run secrets. So a row in a device scope is
 * DELIBERATELY outside every owner surface: `listSecrets` does not list it, a
 * run's environment never receives it (`resolveSecretsForRun` reads the box and
 * project scopes only), it does not count against `MAX_SECRETS`, and neither
 * `isValidSecretScope` nor `requireSecretScope` accepts the name — so no owner
 * route and no MCP verb can read, overwrite or delete one. `@`-prefixed for the
 * reason `BOX_SCOPE` is: outside `SECRET_SCOPE_RE`, no project can be called it.
 *
 * The second is the owner's OpenAI API key for coding runs
 * (src/lib/coding-openai.ts), under the same rules for the same reasons.
 *
 * The third holds the coding Machines' credentials (src/lib/coding-machines.ts):
 * an SSH host's private key, an EC2 machine's AWS keys. Read only to open one
 * connection; no route, tool or run ever receives one.
 */
export const DEVICE_SECRET_SCOPES = ["@anthropic-accounts", "@openai-coding", "@coding-machines"] as const;

export type DeviceSecretScope = (typeof DEVICE_SECRET_SCOPES)[number];

export function isDeviceSecretScope(scope: unknown): scope is DeviceSecretScope {
  return typeof scope === "string" && (DEVICE_SECRET_SCOPES as readonly string[]).includes(scope);
}

/** How many rows one device scope may hold — a bound, not a budget. */
export const MAX_DEVICE_SECRETS = 32;
