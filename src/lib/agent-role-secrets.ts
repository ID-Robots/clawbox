/**
 * Does a file of an agent role hold a credential (TASK-3711)? Such a file is
 * not put into the folder an uninstall keeps (src/lib/agent-role-files.ts).
 * SERVER ONLY. Judged by its name (also of a copy: `tokens.json.bak`), its
 * folder and the first MiB of its text: a private key, a key of a known
 * provider, a sign-in in an address, or a key, token or password filled in. A
 * brief that only writes about one, a template with nothing filled in and
 * program text without one are the owner's.
 */

import { promises as fsp, constants } from "fs";
import path from "@/lib/runtime-path";
import { isProtectedResolvedPath } from "@/lib/file-guard";

/** Names that hold a key, a token or a sign-in, without their ending: `google_token`, `credentials`, `id_ed25519`, … */
const SECRET_NAME_RES = [
  /\.env([._-].*)?$|^\.envrc$/i,
  /^client_secret/i,
  /(^|[\s._-])(tokens?|secrets?|credentials?|creds|passwords?|passwd|passphrases?|oauth2?|log-?ins?|sign-?ins?|(api|private|access|secret)[\s._-]?keys?|auth(-profiles)?)$/i,
  /^id_(rsa|dsa|ecdsa|ed25519)(_sk)?$/i,
  /^[._]?(netrc|npmrc|pypirc|pgpass|htpasswd|dockercfg|git-credentials)$/i,
];
/** A browser's or a tool's saved sign-in, a key store: by the whole name. */
const SECRET_FILE_RE = /(^|[\s._-])(cookies|storage[._-]?state)(\.(json|txt|sqlite\d?|db|jar|ya?ml))?$|\.(p12|pfx|ppk|jks|keystore|kdbx?|session)$/i;
/** A template to fill in: its name says nothing, what is filled in does. */
const TEMPLATE_RE = /\.(example|sample|template|dist)$|(^|[._-])(example|sample|template)\.[a-z0-9]+$/i;
const PROGRAM_RE = /\.(tsx?|jsx?|mjs|cjs|py|rb|go|rs|java|kt|php|cs?|cc|cpp|h|swift|sh|css|scss|sass|less|html?|vue|svelte|svg)$/i;
const DESIGN_TOKENS_RE = /^design[._-]tokens\./i;
/** Written texts: a brief may be titled after a password or a token, so more is asked of them. */
const PROSE_RE = /\.(md|docx?|pdf|odt|rtf|pptx?)$/i;
/** What a copy of a file has after its name: `~`, `.bak`, ` (1)`, `-backup`, `-2026-12-23`, … */
const COPY_MARK_RE = /(~|\.(bak|backup|old|orig|save|swp|tmp|copy|gz|zip|gpg|asc|enc|\d+)|[\s._-]*\(\d+\)|[\s._-]+(copy|backup|bak|old|orig|\d[\d\s._-]*))$/i;
/** Folders whose whole content is taken for credentials. */
const SECRET_FOLDER_RE = /^\.?(secrets?|credentials?|creds|passwords?|private[._-]?keys?|oauth2?|(mcp|access|api|auth)[._-]tokens?)$/i;
/** A bare text in a folder of tokens; a design system's `tokens/` holds JSON and program text. */
const IN_TOKENS_RE = /(^|\/)\.?tokens?\/(.*\/)?[^/.]+(\.(txt|csv|bin|pickle))?$/i;

/** A private key itself, wherever it stands (a key file, a service account's JSON), not a text that names its header. */
const PRIVATE_KEY_RE = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY( BLOCK)?-----(\\[rn]|\s)*(Proc-Type|Version|[A-Za-z0-9+/=]{8})/;
/** Keys and tokens whose shape says what they are: Anthropic/OpenAI, Stripe, GitHub, GitLab, Slack, AWS, Google, a signed web token. */
const KNOWN_KEY_RE = /(?<![A-Za-z0-9_-])(sk-(ant|proj|or|svcacct)-[A-Za-z0-9_-]{20,}|sk-[A-Za-z0-9]{32,}|[rs]k_live_[A-Za-z0-9]{16,}|gh[opsur]_[A-Za-z0-9]{30,}|github_pat_\w{30,}|glpat-[\w-]{20,}|xox[abeoprs]-[\w-]{10,}|AKIA[A-Z0-9]{16}|AIza[\w-]{35}|ya29\.[\w-]{20,}|eyJ[\w-]{10,}\.eyJ[\w-]{10,}\.[\w-]{10,})/;
/** `https://name:password@host`. */
const ADDRESS_SIGN_IN_RE = /[a-z][a-z0-9+.-]{0,20}:\/\/[^\s/:@"'<>{}$]+:(?!(password|pass|pwd)@)[^\s/@"'<>{}$]+@/i;
/** `Authorization: Bearer x`, in a request, a script or settings. */
const AUTH_HEADER_RE = /\bauthorization["']?\s*[:=]\s*["'`]?(?:bearer|basic|token)\s+(?=[^\s"'`<>{}$]*[\d=])([^\s"'`<>{}$]{8,})/gi;
const SETTINGS_FILE_RE = /\.(json|jsonl|ya?ml|toml|ini|cfg|conf|config|properties|plist|xml)$/i;
const SECRET_FIELD = "(?:access|refresh|id|auth|bearer|session|bot|api)[_-]?token|token|(?:client[_-]?)?secret|(?:secret[_-]?)?(?:api|access|private|secret|encryption|signing)[_-]?key|passwd|password|passphrase|passcode|pass|pwd|psk";
/** `password: x`, `"apiKey": "x"`, `<password>x</password>`, in a file of settings. */
const SETTING_RE = new RegExp(`(?<![A-Za-z0-9])(${SECRET_FIELD})["']?(?:\\s*[:=]|</key>\\s*<string>|>)[^\\S\\r\\n]*(?:"([^"\\r\\n]+)"|'([^'\\r\\n]+)'|([^\\s"',;<>{}[\\]$]+))`, "gi");
/** `requirepass x`, in a file whose fields end at a space. */
const SPACED_SETTING_RE = /^[^\S\r\n]*(?:[\w.-]*[_.-])?(requirepass|passwd|password|passphrase|api[_-]?key|token|secret)[^\S\r\n]+["']?([^\s"'#;=:]+)["']?[^\S\r\n]*$/gim;
/** Fewer in a text: "Secret: garlic" is a recipe. */
const TEXT_FIELD = "(?:access|refresh|auth|bearer|session|bot|api)[ _-]?token|client[ _-]?secret|(?:secret[ _-]?)?(?:api|access|private|secret)[ _-]?key|passwd|password|passphrase|passcode|pwd";
/** The same in a text: a line of its own, `- Password: x`, `export API_KEY=x`. What stands before the field reads in one way only: a long line of dashes would hold the server up. */
const TEXT_SETTING_RE = new RegExp(`^[ \\t>*_-]*(?![>*_-])(?:[\\w.-]+ ){0,3}(?:[\\w.-]*[_-])?(${TEXT_FIELD})[*_]*\\s*[:=][*_]*[^\\S\\r\\n]*[\`"']?([^\\s\`"']+)[\`"']?[^\\S\\r\\n]*$`, "gim");
/** The same in program text: a quoted value with a digit in it, looked for first: a long one with no closing quote is read once. */
const PROGRAM_SETTING_RE = new RegExp(`(?<![A-Za-z0-9])(${SECRET_FIELD})["']?\\s*[:=]\\s*(?:"(?=[^"\\s\\d]*\\d)([^"\\s]*)"|'(?=[^'\\s\\d]*\\d)([^'\\s]*)')`, "gi");
/** `smtp_password = "words"` there too; with a colon it may be a form's label. */
const PROGRAM_PASSWORD_RE = /(?<![A-Za-z0-9])(passwd|password|passphrase)\s*=\s*(?:"([^"\s]{8,})"|'([^'\s]{8,})')/gi;
/** A value that is none: a word of the format, a name of an environment variable, a blank to fill in. */
const NO_VALUE_RE = /^(true|false|null|none|nil|undefined|string|text|number|boolean|object|required|optional|yes|no|n\/a|unknown)$|^(your|<|\$|%|x{3,}|\*{3,}|\.{3})|^(process|os|env|config|settings)\./i;
const VARIABLE_NAME_RE = /^[A-Z][A-Z0-9]*(_[A-Z0-9]+)*_(KEY|TOKEN|SECRET|PASS|PASSWORD|PWD)$/;
const BLANK_IN_TEMPLATE_RE = /^(change|replace|insert|enter|example|placeholder|todo|dummy|my[_-])/i;
/** A table with a column of passwords and at least one row. */
const PASSWORD_COLUMN_RE = /^(?:[^\r\n]*[,;\t])?\s*"?(?:password|passwd|passphrase|passcode|pwd|api[ _-]?key|access[ _-]?token|secret)"?\s*(?:[,;\t][^\r\n]*)?\r?\n\s*\S/i;
/** How much of a file is read for one: far more than a file that holds a key has. */
const KEY_SCAN_BYTES = 1024 * 1024;

/** `name` without the marks of a copy, and that without its ending(s): `tokens.json.bak` is `tokens`, `credentials (1).csv` is `credentials`. */
function namesOf(name: string): string[] {
  const names = [name];
  for (let at = name; ; ) {
    const next = at.replace(COPY_MARK_RE, "") || at;
    const shorter = next !== at ? next : at.replace(/(?<=.)\.[a-z0-9]{1,10}$/i, "");
    if (shorter === at) return names;
    names.push((at = shorter));
  }
}

function secretName(names: readonly string[]): boolean {
  if (names.some((n) => TEMPLATE_RE.test(n) || PROGRAM_RE.test(n) || DESIGN_TOKENS_RE.test(n))) return false;
  const named = names.some((n) => SECRET_NAME_RES.some((re) => re.test(n)));
  if (names.some((n) => PROSE_RE.test(n))) {
    return named && /^(my[\s._-])?[a-z0-9]+$/i.test(names.at(-1)!.replace(/(api|private|access|secret)[\s._-]key/i, "$1key"));
  }
  return named || names.some((n) => SECRET_FILE_RE.test(n) || isProtectedResolvedPath(`/${n}`));
}

/** Is a value of `field` filled in? A bare number is one only for a password. */
function filledIn(field: string, value: string | undefined, bare: boolean, template: boolean): boolean {
  if (!value || NO_VALUE_RE.test(value) || VARIABLE_NAME_RE.test(value) || value.toLowerCase() === field.toLowerCase()) return false;
  if (template && BLANK_IN_TEMPLATE_RE.test(value)) return false;
  return !bare || !/^[\d.]+$/.test(value) || /^(passw|passcode|pwd)/i.test(field);
}

function secretText(names: readonly string[], text: string): boolean {
  if (PRIVATE_KEY_RE.test(text) || KNOWN_KEY_RE.test(text) || ADDRESS_SIGN_IN_RE.test(text)) return true;
  if (names.some((n) => DESIGN_TOKENS_RE.test(n))) return false;
  // `smtpPassword` reads as `smtp_Password`.
  const words = text.replace(/([a-z0-9])([A-Z])/g, "$1_$2");
  const template = names.some((n) => TEMPLATE_RE.test(n));
  if ([...text.matchAll(AUTH_HEADER_RE)].some((m) => filledIn("token", m[1], false, template))) return true;
  if (names.some((n) => PROGRAM_RE.test(n) && !/\.sh$/i.test(n))) {
    return [...words.matchAll(PROGRAM_SETTING_RE), ...words.matchAll(PROGRAM_PASSWORD_RE)].some((m) => filledIn(m[1], m[2] ?? m[3], false, template));
  }
  if (names.some((n) => SETTINGS_FILE_RE.test(n) || /^\.env/i.test(n))) {
    return [...words.matchAll(SETTING_RE)].some((m) => filledIn(m[1], m[2] ?? m[3] ?? m[4], m[4] !== undefined, template))
      || (names.some((n) => /\.(conf|cfg|config)$/i.test(n)) && [...words.matchAll(SPACED_SETTING_RE)].some((m) => filledIn(m[1], m[2], true, template)));
  }
  if (names.some((n) => /\.(csv|tsv)$/i.test(n)) && PASSWORD_COLUMN_RE.test(text)) return true;
  return [...words.matchAll(TEXT_SETTING_RE)].some((m) => filledIn(m[1], m[2], true, template));
}

/** Is a folder that `rel` is in one of credentials? */
function inSecretFolder(rel: string): boolean {
  const dir = path.dirname(rel);
  return dir !== "." && (isSecretFolder(dir) || inSecretFolder(dir));
}

/** Is all that is in the folder `rel` taken for credentials? */
function isSecretFolder(rel: string): boolean {
  return isProtectedResolvedPath(`/${rel}`) || SECRET_FOLDER_RE.test(path.basename(rel));
}

/** Is the file `rel` taken for a credential by its name or its folder's alone? */
function isSecretByName(rel: string): boolean {
  const names = namesOf(path.basename(rel));
  if (inSecretFolder(rel) || secretName(names) || IN_TOKENS_RE.test(rel)) return true;
  return isProtectedResolvedPath(`/${rel}`) && !names.some((n) => TEMPLATE_RE.test(n));
}

/** Does the regular file `rel` in `home` hold a credential, by its name, its folder's or its text? Read only when no name says so. */
export async function holdsSecret(home: string, rel: string): Promise<boolean> {
  if (isSecretByName(rel)) return true;
  const handle = await fsp.open(path.join(home, rel), constants.O_RDONLY | constants.O_NOFOLLOW);
  let text: string;
  try {
    const { buffer, bytesRead } = await handle.read({ buffer: Buffer.alloc(Math.min((await handle.stat()).size, KEY_SCAN_BYTES)) });
    text = buffer.toString("latin1", 0, bytesRead);
  } finally {
    await handle.close();
  }
  if (/(^|\/)\.git\/(.*\/)?config$/i.test(rel) && /extraheader|https?:\/\/[^\s/]+@/i.test(text)) return true;
  return secretText(namesOf(path.basename(rel)), text);
}
