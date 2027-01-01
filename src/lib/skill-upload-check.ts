/**
 * What must not go public with a skill (TASK-4110): the check the server runs
 * over every file before the owner's screen, and again over the bytes it is
 * about to send (src/lib/my-skills.ts).
 *
 * TWO ANSWERS. `secret` stops the upload: a password, a key or a token, by its
 * shape, by the name it stands under, by the command it is given to, or because
 * this box itself holds it.
 * Everything else is pointed out and needs the owner's yes for that file: what
 * only might be a secret (`maybe`), names, mail addresses, phone numbers,
 * internal addresses, paths, account numbers, and a file that is not text
 * (`unreadable`), which nobody can check.
 *
 * It leans towards pointing out. A blocked line can only be fixed by editing
 * the skill, so what is most likely code (`password = os.environ["X"]`) or a
 * placeholder (`<your token>`) is not a `secret`; a yes costs one press.
 *
 * The shapes are the repo's own (prime-radiant/redact.ts, publish-redaction.ts)
 * plus what a skill adds: it is prose and tables in any language, so "Парола: …"
 * and "| password | … |" count as much as `DB_PASSWORD=…`.
 *
 * Pure: no fs, no network. What this box knows (its people, its own names, its
 * own secrets) comes from the caller.
 */
import { API_KEY_RE, EMAIL_RE, PHONE_RES, PRIVATE_KEY_RE, looksLikeGeneratedSecret, redactText } from "./prime-radiant/redact";
import { HOME_PATH_RE, IPV4_RE, IPV6_CANDIDATE_RE, LAN_NAME_RE, isIpv6, isPrivateIpv6 } from "./publish-redaction";

export const SKILL_FINDING_KINDS = ["secret", "maybe", "name", "email", "phone", "address", "path", "account", "unreadable"] as const;
export type SkillFindingKind = (typeof SKILL_FINDING_KINDS)[number];

export interface SkillFinding {
  kind: SkillFindingKind;
  /** 1-based; null when it is in the file's name, or in no one line. */
  line: number | null;
  /** What was found. Never said for a secret, nor for what might be one. */
  text: string | null;
}

/** What the box itself knows, matched word for word. */
export interface KnownHere {
  /** People: the owner's name, the box's users. */
  names: readonly string[];
  /** What this box is called on its network. */
  hosts: readonly string[];
  /** Values this box holds as secrets. */
  secrets: readonly string[];
}

/** Of one kind in one file: past this the owner reads the file, not a list. */
const MAX_PER_KIND = 40;
/** A longer line (minified code) is looked at in pieces, each with the end of the one before. */
const PIECE = 8_000;
const PIECE_OVERLAP = 400;

// ── Secrets ─────────────────────────────────────────────────────────────────

/** Token shapes beside the ones in {@link API_KEY_RE}. */
const TOKEN_RES: readonly RegExp[] = [
  /\bclaw_[A-Za-z0-9._~-]{8,}/g,
  /\bhf_[A-Za-z0-9]{20,}/g,
  /\bnpm_[A-Za-z0-9]{30,}/g,
  /\bpypi-[A-Za-z0-9_-]{20,}/g,
  /\b(?:nvapi|gsk|xai|dop_v1|shpat|shpss|shpca|sq0atp|sq0csp|lin_api|ntn|secret|sbp|dapi|r8|tvly|pplx|fc)[-_][A-Za-z0-9_-]{20,}/g,
  /\bGOCSPX-[A-Za-z0-9_-]{20,}/g,
  /\bya29\.[A-Za-z0-9_-]{20,}/g,
  /\bSG\.[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]{16,}/g,
  /\bkey-[0-9a-f]{32}\b/g,
  /\bxoxe[.-][A-Za-z0-9.-]{10,}/g,
  /\bAGE-SECRET-KEY-1[0-9A-Z]{20,}/g,
  /\bPuTTY-User-Key-File-\d/g,
  // A Telegram bot's token, and the addresses that are a token themselves.
  /(?<!\d)\d{8,10}:[A-Za-z0-9_-]{35}(?![A-Za-z0-9_-])/g,
  /hooks\.slack\.com\/services\/[A-Za-z0-9_/-]{20,}/g,
  /discord(?:app)?\.com\/api\/webhooks\/\d+\/[A-Za-z0-9_-]{20,}/g,
];
const BEARER_RE = /\b(?:Bearer|Basic|Token)\s+([A-Za-z0-9._~+/-]{12,}={0,2})/gi;
const URL_PASSWORD_RE = /\b[a-z][a-z0-9+.-]{1,20}:\/\/[^\s/?#@:]{0,120}:([^\s/?#@]{1,200})@/gi;

const PASSWORD_NAMES = "password|passwd|passphrase|passcode|passwort|kennwort|contraseña|mot de passe|wachtwoord|lösenord|парола(?:та)?|пароль|パスワード|密码|口令";
const PIN_WORDS = "(?:pin|пин)(?:[ -]?(?:code|код(?:ът|а)?))?";
const PASSWORD_WORDS = `${PASSWORD_NAMES}|pass|pwd|pw|${PIN_WORDS}`;
const KEY_NAMES = "(?:api|access|secret|private|auth|licen[cs]e|client|app|bot|service|account)[ _-]?(?:key|token|secret)";
const KEY_WORDS = `${KEY_NAMES}|credentials?|secret|token|key|токен|ключ(?:ът|а)?|schlüssel|clé|clave|chiave|sleutel|nyckel|トークン|キー|密钥|令牌`;
/** Short words that also end ordinary ones ("monkey", "compass"): written small, they count only standing on their own. */
const SHORT_WORD = /^(?:pass|pwd|p[wW]|pin|пин|key|token|secret)$/;
/** A bare "key" is as often a column or a setting as a secret. */
const WEAK_WORD = /^(?:key|ключ(?:ът|а)?|schlüssel|clé|clave|chiave|sleutel|nyckel|キー)$/i;
/** `name: value`, `name = "value"`, `| name | value |`, `name is value`, in the languages the box speaks. What stands before the word is looked up from the match: a prefix in the pattern would be tried at every letter. */
const NAMED_VALUE_RE = new RegExp(
  String.raw`(${PASSWORD_WORDS}|${KEY_WORDS})(?!(?!は|是)\p{L})(?:[_ -]?\d{1,3})?["']?` +
  String.raw`(?:\s*(?::=|=>|[:=|：＝])\s*|\s+(?:is|are|е|са|ist|lautet|es|est|è|är)(?:\s*:)?\s+|\s*(?:は|是)\s*)` +
  String.raw`(?:"([^"\n]{1,200})"|'([^'\n]{1,200})'|([^\s"'|,;，。]{1,300}))`,
  "giu",
);
/** Between a name and its value: `NAME=value`, `"name": "value"`, `name := 'value'`. */
const SIGN_RE = /(?::=|=>|={1,3}|[:＝：](?!\/\/))(?=\s*(?:[bfru]?"([^"\n]{1,300})"|[bfru]?'([^'\n]{1,300})'|([^\s"',;，。|]{1,120})))/giu;
/** Worth a closer look at all. */
const SECRET_WORD_RE = new RegExp(`${PASSWORD_WORDS}|${KEY_WORDS}`, "iu");
/** A name alone on its line, whose value is on the next: a heading, a list item, YAML's `key: >`. */
const NAME_ALONE_RE = new RegExp(String.raw`^[\s#>|-]*(?![\s-])[\p{L}\p{N}_ .-]{0,40}(?:${PASSWORD_WORDS}|${KEY_WORDS})(?:\s*[:=：])?(?:\s*[>|][+-]?)?$`, "iu");

/** A name and its value in two fields of one entry: `- name: DB_PASSWORD` and `value: …`, `{"key": "…", "value": "…"}`. */
const NAME_FIELD = String.raw`(?<![\p{L}\p{N}_-])(?:name|key)["']?\s*[:=]`;
const NAME_IN_IT = String.raw`${NAME_FIELD}\s*(?:["']\s*)?(?!\s)([\p{L}\p{N}_ .-]{2,60})`;
const VALUE_IN_IT = String.raw`(?<![\p{L}\p{N}_-])value["']?\s{0,40}[:=]\s{0,40}(?:"([^"\n]{1,200})"|'([^'\n]{1,200})'|([^\s"',;}]{1,200}))`;
const NAME_AND_VALUE_RE = new RegExp(String.raw`${NAME_IN_IT}(?:(?!${NAME_FIELD}|\n[ \t]*-\s)[^{}]){0,200}?${VALUE_IN_IT}`, "giu");
/** Where the next entry starts: a dash, a `[section]`, an empty line, a brace. */
const NEXT_ENTRY = String.raw`\n[ \t]*(?:-\s|\[|\n)|[{}]`;
/** The same two the other way round. The value whole, never a part of it: tried at every length, a long line takes seconds. */
const VALUE_AND_NAME_RE = new RegExp(String.raw`${VALUE_IN_IT}(?<![^\s"',;}](?=[^\s"',;}]))(?:(?!${NAME_FIELD}|${NEXT_ENTRY})[^]){0,200}?${NAME_IN_IT}`, "giu");
const ENTRY_OR_NAME_RE = new RegExp(`(${NEXT_ENTRY})|${NAME_FIELD}`, "giu");

/** The words that make a name a secret's, wherever they stand in it. Group 1: a password's; "pass" is one after a user or a service only ("backward pass"), and 1Password is a product. */
const SECRET_NAME_RE = new RegExp(String.raw`((?:(?<!1)(?:${PASSWORD_NAMES})|(?<!\p{L})(?:db|database|user|admin|root|sudo|ssh|s?ftp|smtp|imap|mail|mysql|pg|postgres|redis|mongo|vpn|nas|wifi|login|account|app|auth|http|proxy|my) (?:pass|pwd|pw))s?(?!\p{L}))|(?:${KEY_NAMES}|(?<!\p{L})(?:secret|(?:api|access) (?:ключ(?:ът|а)?|токен|schlüssel|sleutel|nyckel|キー|密钥|令牌)|(?:clé|clave|chiave|ключ(?:ът|а)?) (?:de |за |di )?api))s?(?!\p{L})`, "giu");
/** One of these at the end, and the value is about the secret and not the secret: `API_KEY_FILE`, `password_min_length`. */
const ABOUT_IT = new Set("id ids url urls uri link file files filename path paths dir directory folder name names type types kind length len size count limit limits ttl expiry expires expiration expired age date time at header headers field fields env var vars variable variables param parameter prefix suffix hint policy policies rule rules requirement requirements format pattern regex algorithm algo encoding method mode store storage provider manager source location page endpoint route label title description help placeholder example status state required enabled valid validation reset rotation strength min max index scope scopes version ref reference input form prompt usage error errors column table".split(" "));
const FOR_WORDS = /\s*\(|(?:^|\s)(?:for|of|on|to|за|на|от|für|von|vom|pour|de|du|para|del|per|di|voor|van|för|till)(?=\s|$)/iu;
const NO_PART_OF_A_NAME = /(?:^|\s)(?:and|or|then|the|a|is|are|was|were|must|should|can|will|not|if|when|with|from|via|by|in|using|below|above|here|и|или|в|с|und|oder)(?=\s|$)/iu;

/** Whose name it is: `DB_PASSWORD_PROD`, `apiKeyLive`, "API key (production)", "Password for the NAS". */
function secretName(name: string): "password" | "key" | null {
  const words = name.replace(/\p{Ll}(?=\p{Lu})|\p{Lu}(?=\p{Lu}\p{Ll})|\p{L}(?=\d)/gu, "$& ").replace(/[^\p{L}\p{N}(]+/gu, " ").trim();
  const found = [...words.matchAll(SECRET_NAME_RE)].pop();
  if (!found) return null;
  const own = words.slice(found.index + found[0].length).split(FOR_WORDS)[0].trim();
  const rest = own.split(" ").filter((word) => !/^(?:\d*|prod|production|live|test|dev|staging)$/i.test(word));
  if (rest.length > 3 || NO_PART_OF_A_NAME.test(own) || ABOUT_IT.has(rest.at(-1)?.toLowerCase() ?? "")) return null;
  return found[1] ? "password" : "key";
}

/** One word of a command, or a value in a sentence: in quotes, or up to the next space. */
const ARG = String.raw`(?:"([^"\n]{1,200})"|'([^'\n]{1,200})'|((?!-)[^\s"'|;&]{1,200}))`;
/** The same as the shell joins it: `admin:'secret'` is one word. Quotes that start with a space or a comma are the end of a string around it. */
const WORD = String.raw`((?!-)(?:"[^"\n]{1,200}"|'[^'\n]{1,200}'|[^\s"'|;&])(?:[^\s"'|;&]|"(?![\s,;:)\]}])[^"\n]{0,200}"|'(?![\s,;:)\]}])[^'\n]{0,200}'){0,200})`;
const unquoted = (word: string) => word.replace(/(["'])[,;:)\]}.]+$/, "$1").replace(/\\?["']/g, "");
/** A flag that carries a password, after its own program only: "-p" is a port to one, a folder or a process to the next. */
const flagOf = (program: string, flag: string, between = "[^|;&]") => ({ value: new RegExp(String.raw`\s-${flag}${WORD}`, "g"), program: new RegExp(String.raw`(?<![\w-])(?:${program})(?![\w-])${between}*$`), name: new RegExp(String.raw`(?<![\w-])(?:${program})(?![\w-])`) });
const echoedTo = (program: string) => ({ value: new RegExp(String.raw`(?<![\w-])(?:echo|printf)\s+(?:-\w+\s+|["']%s(?:\\n)?["']\s+){0,2}${WORD}\s*\|\s*${program}(?![\w-])`, "g") });
/** What the shell puts a value in for. */
const SUBSTITUTED = String.raw`\$\((?:[^()\n]|\([^()\n]{0,80}\)){0,200}\)|\$\{[^{}\n]{0,200}\}|\x60[^\x60\n]{0,200}\x60`;
/** One argument that is no password: the user, a file. Whole, as the shell joins it: `Home" Net"`, `Home\ Net`, `$(cat name)`. */
const SKIP = String.raw`(?:"(?:[^"\\\n]|\\.){0,200}"|'[^'\n]{0,200}'|\\.|${SUBSTITUTED}|(?!${SUBSTITUTED})[^\s"'\\|;&<>]){1,200}\s+`;
/** How MySQL and MariaDB set a password: `IDENTIFIED BY '…'`, `IDENTIFIED WITH plugin BY '…'`, `IDENTIFIED VIA plugin USING PASSWORD('…')`. */
const IDENTIFIED_BY = String.raw`\s+(?:(?:WITH|VIA)\s+\S{1,80}\s+)?(?:BY|USING)\s+(?:PASSWORD\s*\(?\s*)?(?=\\?["'])${WORD}`;
/** Passwords on a command line; `pair` is what stands between the user and the password where one word holds both. */
const COMMANDS: readonly { value: RegExp; program?: RegExp; name?: RegExp; pair?: string }[] = [
  { value: new RegExp(String.raw`(?<![\w-])sshpass(?:\s+-(?:P\s*)?[^\sp]\S*){0,4}\s+-v?p\s*${WORD}`, "g") },
  flagOf("mysql(?:dump|admin|import|check|show)?|mariadb(?:-dump|-admin)?|7z[az]?", "p"),
  flagOf("(?:un)?rar", "h?p"),
  flagOf("mosquitto_(?:pub|sub|rr)|(?:un)?zip|sqlcmd|ipmitool|isql|bcp", String.raw`\w{0,8}P\s*`),
  flagOf("ldap(?:search|add|modify|delete|passwd|whoami|compare|modrdn)", String.raw`\w{0,8}w\s*`),
  flagOf(String.raw`(?:docker|podman|nerdctl|buildah|skopeo|oc|az|crane\s+auth|helm\s+registry)\s+login|mongo(?:sh|dump|restore|export|import)?|cqlsh|cypher-shell|rabbitmqadmin|rdesktop|ncftp(?:get|put|ls)?|user(?:add|mod)`, String.raw`p\s*`),
  flagOf("redis-cli", String.raw`a\s*`),
  flagOf("ssh-keygen", String.raw`q?[NP]\s*`),
  { ...flagOf("curl", String.raw`(?:\w{0,8}[uU]\s*|-(?:proxy-)?user[\s=]+)`, String.raw`(?:\\[\s\S]|\\$|"[^"\n]*"|'[^'\n]*'|[^|;&"'\\])`), pair: ":" },
  { ...flagOf("https?(?!:)|xhs?", String.raw`(?:a\s*|-auth[\s=]+)`), pair: ":" },
  { ...flagOf("ab", String.raw`[AP]\s*`), pair: ":" },
  { ...flagOf("lftp", String.raw`(?:u\s*|-user[\s=]+)`), pair: "," },
  flagOf("plink|pscp|psftp|putty", String.raw`pw\s+`),
  flagOf("keytool|jarsigner", String.raw`\w{0,9}(?:store|key)pass(?:wd)?\s+`),
  flagOf(String.raw`openssl\s+enc`, String.raw`[kK]\s+`),
  flagOf(String.raw`snmp\w{2,12}`, String.raw`[AX]\s*`),
  flagOf(String.raw`pdf(?:to\w{2,6}|info|images|fonts|detach)`, String.raw`[uo]pw\s+`),
  { ...flagOf(String.raw`(?:x|wl|sdl-?)?freerdp3?`, ""), value: new RegExp(String.raw`\s/p:${WORD}`, "g") },
  { ...flagOf("pdftk", ""), value: new RegExp(String.raw`\s(?:input|user|owner)_pw\s+${WORD}`, "g") },
  // The password stands on its own, at its place among the arguments.
  { value: new RegExp(String.raw`(?<![\w-])(?:htpasswd|mosquitto_passwd)\s+(?=(?:-\w+\s+(?:\d+\s+)?){0,5}-\w*b)(?:-(?:(?!\w*n)\w+\s+(?:\d+\s+)?)){1,6}${SKIP}${SKIP}${WORD}`, "g") },
  { value: new RegExp(String.raw`(?<![\w-])htpasswd\s+(?=(?:-\w+\s+(?:\d+\s+)?){0,5}-\w*b)(?=(?:-\w+\s+(?:\d+\s+)?){0,5}-\w*n)(?:-\w+\s+(?:\d+\s+)?){1,6}${SKIP}${WORD}`, "g") },
  { value: new RegExp(String.raw`(?<![\w-])openssl\s+passwd(?:\s+-(?:salt\s+\S{1,64}|(?!salt|in(?!\w))\w+)){0,4}\s+${WORD}`, "g") },
  { value: new RegExp(String.raw`(?<![\w-])wpa_passphrase\s+${SKIP}${WORD}`, "g") },
  { value: new RegExp(String.raw`(?:wifi-sec|wireless-security)\.psk\s+${WORD}`, "g") },
  { value: new RegExp(String.raw`(?<![\w-])rabbitmqctl\s+(?:add_user|change_password|authenticate_user)\s+${SKIP}${WORD}`, "g") },
  { value: new RegExp(String.raw`(?<![\w-])mc\s+(?:alias\s+set|config\s+host\s+add)\s+${SKIP}${SKIP}${SKIP}${WORD}`, "g") },
  // The user's password, then the owner's: each on its own.
  { value: new RegExp(String.raw`(?<![\w-])qpdf\s[^|;&]{0,200}?--encrypt\s+${WORD}`, "g") },
  { value: new RegExp(String.raw`(?<![\w-])qpdf\s[^|;&]{0,200}?--encrypt\s+(?!-)${SKIP}${WORD}`, "g") },
  { value: new RegExp(String.raw`(?<![\w-])net\s+use\s+(?:[\w*]:?\s+)?\\\\\S{1,200}\s+(?:/user:\S{1,80}\s+)?(?!/)${WORD}`, "gi") },
  { value: new RegExp(String.raw`(?<![\w-])sqlplus\s+(?:-\w+\s+){0,3}(?!/)${WORD}`, "g"), pair: "/" },
  { ...flagOf(String.raw`smbclient|smbget|rpcclient|winexe|net\s+(?:rpc|ads)`, String.raw`(?:U\s*|-user[\s=]+)`), pair: "%" },
  echoedTo(String.raw`sudo(?![\w-])[^|;&]{0,80}?\s(?:-\w*S|--stdin)`),
  { ...echoedTo(String.raw`(?:[\w./-]+\s+){0,4}chpasswd`), pair: ":" },
  echoedTo(String.raw`(?:[^|;&]{0,200}?\s--password-stdin|(?:[\w./-]+\s+){0,4}(?:(?:smb)?passwd(?![\w-])|kinit(?![\w-])|cryptsetup(?![\w-])|su\s[^|;&]{0,80}?-c|gpg2?\s[^|;&]{0,200}?--passphrase-fd|openssl\s[^|;&]{0,200}?-pass(?:in|out)?\s+stdin))`),
  { value: new RegExp(String.raw`(?:\s--password-stdin|(?<![\w-])(?:sudo\s[^|;&<]{0,80}?-\w*S|(?:smb)?passwd|kinit|cryptsetup\s)[^|;&<]{0,200})\s*<<<\s*${WORD}`, "g") },
  // In small letters "identified by" is also a sentence: there the statement, a quoted user or nothing has to stand before it.
  { value: new RegExp(String.raw`(?<![\w-])IDENTIFIED${IDENTIFIED_BY}`, "g") },
  { value: new RegExp(String.raw`(?<![\w-])identified(?<=(?:(?:^|["'\x60])\s{0,40}|(?<![\w-])(?:(?:create|alter)\s{1,9}user|grant)\s[^;\n]{0,300})identified)${IDENTIFIED_BY}`, "gi") },
  { value: new RegExp(String.raw`(?<![\w-])set\s+password\s+for\s[^=;\n]{1,200}=\s*(?:(?:old_)?password\s*\(\s*)?(?=\\?["'])${WORD}`, "gi") },
  // In a script: `auth=("admin", "…")`, `HTTPBasicAuth("admin", "…")`, `server.login("bot", "…")`.
  { value: /(?:(?<![\w-])auth\s{0,9}=\s{0,9}|(?:Basic|Digest)Auth|\.login|\.username_pw_set)\(\s{0,9}(?:[bru]?"[^"\n]{0,200}"|[bru]?'[^'\n]{0,200}'|[^\s"'(),]{1,100})\s{0,9},\s{0,9}(?:password\s{0,9}=\s{0,9})?[bru]?("[^"\n]{1,200}"|'[^'\n]{1,200}')/g },
];
/**
 * The same statements over several lines: SQL needs no "\" where one is cut, so
 * the rules above, which read a line, see half of it. What stands before
 * `identified` may be on an earlier line too, and between `FOR` and the `=` only
 * the account: a comment "set password for the NAS" says nothing about the next line.
 */
const SQL_RES: readonly RegExp[] = [
  new RegExp(String.raw`(?<![\w-])IDENTIFIED${IDENTIFIED_BY}`, "g"),
  new RegExp(String.raw`(?<![\w-])identified(?<=(?:(?:^|["'\x60])\s{0,40}|(?<![\w-])(?:(?:create|alter)\s{1,9}user\s[^;]{0,300}|grant\s[^;]{1,200}\son\s[^;]{1,100}\sto\s{1,40}\S{1,80}\s{1,40}))identified)${IDENTIFIED_BY}`, "gim"),
  new RegExp(String.raw`(?<![\w-])set\s+password\s+for(?:[^\S\n][^=;\n]{1,200}(?:\n\s{0,80})?|\s{1,80}(?:["'\x60]|[\w$.-]{1,64}@)[^=;\n]{1,200}(?:\n\s{0,80})?)=\s*(?:(?:old_)?password\s*\(\s*)?(?=\\?["'])${WORD}`, "gi"),
];
const SQL_LINE_RE = /(?<![\w-])(?:identified|set\s+password)(?![\w-])/i;
/** The ways people write it down: "Login: admin / …", "with password …", "PIN 4512". */
const SAID_RES: readonly RegExp[] = [
  new RegExp(String.raw`(?<![\p{L}\p{N}])(?:log[ -]?in|sign[ -]?in|user(?:name)?|account|credentials?|вход|потребител|акаунт|anmeldung|benutzer(?:name)?|konto|connexion|identifiants?|utilisateur|compte|acceso|usuario|cuenta|accesso|utente|inloggen|gebruiker|inloggning|användare|ログイン|ユーザー|登录|用户|账号)(?:\s*[:=：]\s*|\s+)[^\s/|,:]{1,80}\s*[/|,:]\s*(?!/)${ARG}`, "giu"),
  new RegExp(String.raw`(?<![\p{L}\p{N}])(?:${PASSWORD_NAMES}|${PIN_WORDS}(?=\s+\d{4,8}(?!\d)))\s+(?!https?:)${ARG}`, "giu"),
];
const COOKIE_RE = /(?<![\p{L}\p{N}])cookies?["']?\s*[:=]\s*(.{1,400})/giu;

/** A value that only says where the secret is: a variable, a call, a template. */
const REFERENCE_RE = /^(?:\$(?:[{(]|\w+(?![\w!^*]))|%(?:\w+%|[({sd])|\{\{|<|\[|@[\w./-]+(?:$|\())|^(?:os|process|env|environ|self|this|config|settings|args|opts|options|params|secrets|vars|ctx|context|import|getpass|request|req|data|vault|keyring|op)\b[.([:]|^[A-Za-z_$][\w$.]*[([]|\$\{|\{\{/i;
/** Written like a variable or a call, and as well a password: `$ecret-2026`, `Summer(2026)x`, and with a digit and a sign of a password `Summer(2026)!`, `$ecret@2026`. */
const MAYBE_NO_REFERENCE_RE = /^\$(?=\w*[a-z])(?=.*\d)[\w.-]+$|^[A-Za-z]\w*[([](?=\w*\d)\w*[)\]][\w-]+$|^(?=.*\d)(?=.*[A-Za-z])(?=.*[!@#^&*~])\$?[^\s"'`{}/,;$]+$/;
/** Words a made-up example is written with. */
const PLACEHOLDER_RE = /(?:^|[^a-z])(?:your|my|example|sample|placeholder|dummy|insert|replace|change[-_ ]?me|todo|here|enter|paste|xxx+)(?:$|[^a-z])|^[x*•.…_-]+$|x{4,}|\*{3,}/i;
/** Nothing but a placeholder: no sign of a password in it, and it says so outright or names the secret: `your-api-key`, `paste token here`. "My-Dog-Rex" is none. */
const ONLY_PLACEHOLDER_RE = /^[x*•.…_-]+$|^[a-z]+$|x{4,}|\*{3,}|^(?!.*[!@#$%^&~+?])(?:.*[^a-z])?(?:your|example|placeholder|dummy|insert|replace|change[-_ ]?me|todo|password|passwd|pass|pwd|secret|token|(?:api)?key)(?:$|[^a-z])/i;
const NOT_A_VALUE = new Set(["required", "optional", "none", "null", "nil", "true", "false", "unset", "empty", "string", "str", "text", "number", "bool", "boolean", "undefined", "any", "yes", "no", "password", "pass", "secret", "token", "key"]);

/** Ordinary words and small numbers joined up (`weekly_report_2`), as an identifier is, and no generated value. */
function wordy(value: string): boolean {
  return value.split(/[^\p{L}\p{N}]+/u).filter(Boolean).every((part) => /^(?:\p{Lu}?\p{Ll}{1,19}|\p{Lu}{1,19}|\d{1,4}|v\d{1,3})$/u.test(part));
}

/** Pairs of letters that make up most of what words are made of. */
const WORD_PAIRS = new Set("ab ac ad ag ai al am an ap ar as at au ay bl bo ca ce ch ck cl co cr ct da de di ds ea ec ed ee ef el em en ep er es et ev ew ex fe fi fo ge gi gr ha he ho ic id ie ig il im in io ir is it ke la le li ll lo ls lu ma me mi mo mp na nc nd ne nf ng ni no ns nt nv oa oc od ol om on op or ot ou ov ow pa pe pl po pp pr pt qu ra rc rd re ri rm rn ro rr rs rt sa sc se sh si so sp ss st su ta tc te th ti to tr ts tt tu ue ul un ur us ut va ve vi wa".split(" "));
/**
 * A generated value without a digit: 20 letters or more that make no words.
 * `myApiKeyFromTheSettings` makes some. In one case it has to be one unbroken
 * word: `MAX_RUN_CPU_MS` is a name.
 */
function randomLetters(value: string): boolean {
  if (!/^(?:[a-z]+|[A-Z]+|(?=.*[a-z])(?=.*[A-Z])[A-Za-z+/=_-]+)$/.test(value)) return false;
  const letters = value.replace(/[^A-Za-z]/g, "").toLowerCase();
  if (new Set(letters).size < 8) return false; // "aaaaaaaa…"
  const pairs = Array.from({ length: Math.max(0, letters.length - 1) }, (_, i) => letters.slice(i, i + 2));
  return letters.length >= 20 && pairs.filter((pair) => WORD_PAIRS.has(pair)).length < pairs.length / 2;
}

/** What a value under a secret's name is: a secret, maybe one, or nothing. */
function judge(value: string, how: { password: boolean; weak: boolean; quoted: boolean; prose: boolean }): "secret" | "maybe" | null {
  const v = value.replace(/^[(<]+|(?<![)>.])[)>.]+$/g, "").trim();
  if (v.length < 4 || NOT_A_VALUE.has(v.toLowerCase())) return null;
  if (REFERENCE_RE.test(value)) return !how.weak && MAYBE_NO_REFERENCE_RE.test(value) ? "maybe" : null;
  const digit = /\d/.test(v);
  const letter = /\p{L}/u.test(v);
  if (PLACEHOLDER_RE.test(v) && !digit) return how.prose || (how.quoted && ONLY_PLACEHOLDER_RE.test(v)) ? null : "maybe";
  if (!how.weak && randomLetters(v)) return "secret";
  if (how.password) {
    const symbol = /[^\p{L}\p{N}\s_./:-]/u.test(v);
    // "the password is 12-character" is prose; "password: hunter22" is not.
    if (v.length >= 5 && ((digit && letter) || symbol) && !(how.prose && wordy(v))) return "secret";
    if (how.prose) return /^\d{4,12}$/.test(v) || (digit && letter && symbol) ? "maybe" : null;
    // Letters alone: a passphrase, or the words on a form.
    return how.quoted || digit || v.length >= 12 || /[_/-]/.test(v) ? "maybe" : null;
  }
  if (/\s/.test(v)) return null;
  if (!wordy(v)) {
    if (looksLikeGeneratedSecret(v)) return "secret";
    if (v.length >= 8 && digit && letter) return how.weak ? "maybe" : "secret";
  }
  return v.length >= 16 && (digit || !wordy(v)) && !how.prose ? "maybe" : null;
}

/**
 * Made of words, as far as pairs of letters tell: each part of it, and all of
 * them together. What is written in another alphabet passes for words.
 */
function madeOfWords(value: string): boolean {
  if (/^\d+$/.test(value)) return false;
  const parts = value.toLowerCase().split(/[^a-z]+/).map((part) => ({ part, pairs: Array.from({ length: Math.max(0, part.length - 1) }, (_, i) => part.slice(i, i + 2)) }));
  const good = (pairs: string[], share: number) => pairs.filter((pair) => WORD_PAIRS.has(pair)).length >= pairs.length * share;
  if (new Set(parts.map(({ part }) => part).join("")).size < 8) return true; // "aaaa-bbbb"
  if (parts.some(({ part, pairs }) => part.length >= 12 && !good(pairs, 0.4))) return false;
  const all = parts.flatMap(({ pairs }) => pairs);
  // Short pieces are as often the short words of a name: MAX_RUN_CPU_MS.
  return good(all, parts.every(({ part }) => part.length < 8) ? 0.35 : all.length >= 15 ? 0.5 : 0.45);
}

/** Says where the secret is, and is none: an address, a path. */
const PLACE_RE = /^(?:[a-z][\w+.-]*:\/\/[^\s@]*|(?:~|\.{1,2})?\/[\w./-]*)$/i;
/** A variable of that name (`cloudApiKey`, `settings.apiKey`), or the start of a list or an object: only what stands without quotes. */
const pointsToOne = (v: string) => /^[{([]/.test(v) || (/^[A-Za-z_$][\w$]*(?:\??\.[A-Za-z_$][\w$]*)*$/.test(v) && /(?:key|token|secret|password|passwd|pwd)s?$/i.test(v));

/**
 * A value right under a secret's name. Nothing is said only about what is
 * provably none: a reference, a placeholder, the words of a sentence. What is
 * not made of words is one; all the rest needs a yes.
 */
function underName(kind: "password" | "key", value: string, how: { quoted: boolean; sentence: boolean }): "secret" | "maybe" | null {
  if (!how.quoted) value = value.replace(/(?<![)\]};?:])[)\]};?:]+$/, "");
  const of = (one: string) => judge(one, { password: kind === "password", weak: false, quoted: how.quoted, prose: false });
  if (!how.quoted && /\s/.test(value)) return value.split(/\s+/).some((word) => of(word) === "secret" || (word.length >= 12 && !madeOfWords(word))) ? "maybe" : null;
  const now = of(value);
  const v = value.replace(/^[(<]+|(?<![)>.])[)>.]+$/g, "").trim();
  if (now === null && how.quoted && /^[A-Za-z]\w*\(\d+\)$/.test(value)) return "maybe";
  const words = madeOfWords(v);
  if (words && PLACE_RE.test(v)) return now === "secret" && kind === "password" ? "maybe" : null;
  if (now === "secret" || v.length < 4 || NOT_A_VALUE.has(v.toLowerCase()) || REFERENCE_RE.test(value) || (PLACEHOLDER_RE.test(v) && !/\d/.test(v))) return now;
  if (/\s/.test(v)) return v.split(/\s+/).some((word) => word.length >= 12 && !madeOfWords(word)) ? "maybe" : now;
  if (words && (how.sentence || (!how.quoted && pointsToOne(v)))) return now;
  return v.length >= 12 && !words ? "secret" : "maybe";
}

/** A token by its shape is a secret whatever stands around it, unless it says itself that it is an example. */
const exampleToken = (token: string) => !/\d/.test(token) && PLACEHOLDER_RE.test(token.replace(/[_-]/g, " "));

/** An app password as Google writes it: `abcd efgh ijkl mnop`. */
const APP_PASSWORD_RE = /[:=|：＝]\s*["'(]?[a-z]{4}(?:[ \u00a0][a-z]{4}){3}(?![ \u00a0]?[\p{L}\p{N}])/u;
/**
 * A long value of letters and digits that makes no words. Where the line, or
 * the top of its table, speaks of a key it needs a yes, whatever stands
 * between the two: `| Token |`, `API key 8f3k…`, `set("API_KEY", "8f3k…")`.
 */
const strayValue = (text: string) =>
  APP_PASSWORD_RE.test(text) ||
  [...text.matchAll(/(?<![\w+/=.-])[A-Za-z0-9_-]{16,200}(?![\w+/=-])/g)].some(([v]) => /\d/.test(v) && /[A-Za-z]/.test(v) && (/^[0-9a-f-]+$/i.test(v) || (!wordy(v) && !madeOfWords(v) && !PLACEHOLDER_RE.test(v))));

/** `startOf` gives the command that `line` goes on with, as the rule for that program needs it, when the line before ended with "\". */
function secretIn(line: string, known: KnownHere, startOf: (program?: RegExp) => string = () => ""): "secret" | "maybe" | null {
  if (known.secrets.some((value) => value.length >= 8 && line.includes(value))) return "secret";
  let worst: "maybe" | null = null;
  for (const re of [API_KEY_RE, PRIVATE_KEY_RE, ...TOKEN_RES]) {
    for (const m of line.matchAll(re)) {
      if (!exampleToken(m[0]) && !(TOKEN_RES.includes(re) && wordy(m[0]))) return "secret";
      worst = "maybe";
    }
  }
  for (const m of line.matchAll(BEARER_RE)) if ((/\d/.test(m[1]) ? !wordy(m[1]) : randomLetters(m[1])) && !REFERENCE_RE.test(m[1])) return "secret";
  // Shorter, or without a digit: `Basic` is a user and a password in base64, and what makes no words is no word after "Bearer".
  for (const m of line.matchAll(BEARER_RE)) {
    const said = /^basic/i.test(m[0]) ? Buffer.from(m[1], "base64").toString("latin1") : "";
    const pair = /^[\x20-\x7e]+$/.test(said) && said.slice(1, -1).includes(":");
    if (pair || (!madeOfWords(m[1]) && !PLACEHOLDER_RE.test(m[1]) && !REFERENCE_RE.test(m[1]))) worst = "maybe";
  }
  for (const m of line.matchAll(URL_PASSWORD_RE)) {
    if (REFERENCE_RE.test(m[1])) { if (MAYBE_NO_REFERENCE_RE.test(m[1])) worst = "maybe"; continue; }
    if (!NOT_A_VALUE.has(m[1].toLowerCase()) && !PLACEHOLDER_RE.test(m[1])) return "secret";
    worst = "maybe";
  }
  // Markdown's own marks would hide a value: **Password:** `hunter22`
  const plain = line.replace(/[*`]/g, "");
  // `--password hunter22` says the same as `--password=hunter22`.
  const named = plain.replace(/(?<![\w-])(--[\w-]+)[ \t]+(?=[^\s|-])/g, "$1=");
  // Also as it is written: backticks can be the shell's.
  for (const text of new Set([plain, line])) for (const { value, program, name, pair } of COMMANDS) {
    const start = startOf(program);
    const command = `${start}${text}`;
    for (const m of command.matchAll(value)) {
      const word = unquoted(m[1]);
      if (m.index + m[0].length <= start.length || (pair && !word.includes(pair))) continue;
      if (program && !stillOpen({ program, name }, command.slice(Math.max(0, m.index - 1_000), m.index))) continue;
      const verdict = judge(pair ? word.slice(word.indexOf(pair) + 1) : word, { password: true, weak: false, quoted: true, prose: false });
      if (verdict === "secret") return "secret";
      worst = verdict ?? worst;
    }
  }
  for (const re of SAID_RES) {
    for (const m of plain.matchAll(re)) {
      const value = (m[1] ?? m[2] ?? m[3]).replace(/[,.:!?)…。，]+$/, "");
      if (/[\d!@#$%^&+=]/.test(value) && judge(value, { password: true, weak: false, quoted: false, prose: true })) worst = "maybe";
    }
  }
  for (const m of named.matchAll(COOKIE_RE)) {
    for (const one of m[1].matchAll(/=([^\s;,"']{12,})/g)) if (judge(one[1], { password: false, weak: false, quoted: false, prose: true })) worst = "maybe";
  }
  if (SECRET_WORD_RE.test(named)) {
    const flat = named.replace(/\\(?=["'])/g, "");
    for (const m of flat.matchAll(SIGN_RE)) {
      const before = flat.slice(Math.max(0, m.index - 80), m.index).replace(/["'\]}?!\s]+$/, "");
      const name = before.split(/["',;|{}<>=:!?&+@/#\\]|\.\s|\s--/).pop() ?? "";
      const kind = /^[^()]*\)/.test(name) ? null : secretName(name);
      if (!kind) continue;
      const [sign, dq, sq, bare = ""] = m;
      const rest = flat.slice(m.index + sign.length).trimStart().slice(bare.length, bare.length + 20);
      const verdict = underName(kind, dq ?? sq ?? bare, { quoted: !bare, sentence: /^[:：]/.test(sign) && !!bare && /^\s+[^\s#/(){}\\]/.test(rest) });
      if (verdict === "secret") return "secret";
      worst = verdict ?? worst;
    }
    for (const m of flat.matchAll(/<([\w:.-]{1,60})(?:\s[^<>]{0,200})?>([^<>]{1,300})<\//g)) {
      const kind = secretName(m[1]);
      const verdict = kind && underName(kind, m[2].trim(), { quoted: true, sentence: false });
      if (verdict === "secret") return "secret";
      worst = verdict ?? worst;
    }
  }
  for (const m of named.matchAll(NAMED_VALUE_RE)) {
    const [whole, word, dq, sq, bare] = m;
    const before = /[\p{L}\p{N}_.-]*$/u.exec(named.slice(Math.max(0, m.index - 40), m.index))?.[0] ?? "";
    if (SHORT_WORD.test(word) && /\p{L}$/u.test(before)) continue;
    const password = new RegExp(`^(?:${PASSWORD_WORDS})$`, "iu").test(word);
    const verdict = judge(dq ?? sq ?? bare ?? "", { password, weak: /^-*$/.test(before) && WEAK_WORD.test(word), quoted: bare === undefined, prose: !/[:=|：＝]/.test(whole.slice(word.length, word.length + 6)) });
    if (verdict === "secret") return "secret";
    worst = verdict ?? worst;
  }
  if (worst) return worst;
  // Nothing says what it is, but nobody types it by hand.
  for (const m of plain.matchAll(/(?<![A-Za-z0-9+/_-])[A-Za-z0-9+/_-]{24,}={0,2}(?![A-Za-z0-9+/=_-])/g)) {
    if ((looksLikeGeneratedSecret(m[0]) || (randomLetters(m[0]) && !m[0].includes("/"))) && !wordy(m[0]) && !m[0].includes("//")) return "maybe";
  }
  return null;
}

// ── People ──────────────────────────────────────────────────────────────────

/**
 * Words that are written with a capital and name nobody: how sentences and
 * headings begin, and the products a skill works with. They split a run of
 * capitalised words, so "Ask Ivan Ivanov" still finds the person.
 */
const NOT_A_NAME = new Set((
  "a an and any all are ask as at before after be by call can check click create do each edit every example find first for from get go good how i if in is it its keep last let list look make mark may never new next no not note notes now of on once one only open or our out put read run save see send set she he show so some start step stop such take tell that the their then there these they this those to today two use used using we what when where which while who why with write you your yes " +
  "about access account action activity address agent agents ai alert api app apps area article assistant audio base basic best block board body book bot box browser budget build button calendar card case channel chart chat code command company config content context control copy core cost credit current custom customer daily dashboard data database date day days default deep delivery demo description desktop design desk detail details dev device digital direct doc docs document documents drive drop edge email end engine english error event events excel export fast feature field file files final fix folder form format free full function general group guide header health help high history home hook html hub icon id image import inbox index info input install intelligence interface internal internet invoice issue item items job json key kit lab language learning level library license light limit line link live local log low mac machine mail main manager map market marketing markdown master meeting memory menu message messages meta method mobile mode model models module month monthly more name network news node number office offer online open option order output overview owner page pages parameter part path pay payment pdf people person phone photo plan platform play please plugin point policy pool post power pre price pro process product products profile program project prompt public purchase python quality query quick question quote rate raw reference region release reminder reply report request research response result results return review role root rule rules sales sample schedule script search section security sender server service services session settings setup sheet sheets shop short sign simple site skill skills slide slides smart social software source space speech staff standard state status storage store story studio style subject summary super support system table tag target task tasks team template templates terminal test text time title to tone tool tools top topic total track translate trigger type unit update upload url user users value version video view virtual voice warning web website week weekly white window windows wizard word words work workflow workspace world yaml year zip " +
  "january february march april june july august september october november december monday tuesday wednesday thursday friday saturday sunday " +
  "adobe amazon android anthropic apple azure bing bulgaria bulgarian chrome claude clawbox clawhub cloudflare discord docker dropbox europe european facebook figma firefox french german germany github gitlab gmail google hermes hubspot instagram ios japanese javascript jetson jira kubernetes linkedin linux meet meta microsoft mongo nano north notion nvidia ollama openai openclaw oracle orin outlook paypal playwright postgres powerpoint react reddit safari salesforce shopify signal slack south spanish spotify stripe swedish telegram trello twitter typescript ubuntu united states kingdom union vercel visual vs whatsapp wikipedia wordpress xero youtube zapier zoom east west"
).split(" "));
/** First names that are such a word too. */
const ALSO_A_NAME = new Set(["mark", "april", "june"]);
/** "Ivan", "J.", "Smith-Jones", "McDonald", "O'Brien". */
const NAME_WORD = String.raw`(?:(?:Mc|Mac(?!Book)|[OD]['’])?\p{Lu}\p{Ll}+|\p{Lu}\.)(?:-\p{Lu}\p{Ll}+)?`;
const CAPITALISED_RUN_RE = new RegExp(String.raw`(?<![\p{L}\p{N}_@/#.-])${NAME_WORD}(?:[ \u00a0]${NAME_WORD}){1,5}(?![\p{L}\p{N}_/(])`, "gu");
/** A name with what companies are written with, and a name with a title or an honorific. */
const COMPANY_RE = /(?<![\p{L}\p{N}])\p{Lu}[\p{L}\p{N}&.-]{0,60}(?:[ \u00a0]\p{Lu}[\p{L}\p{N}&.-]{0,60}){0,3},?[ \u00a0](?:Ltd|LLC|Inc|Corp|GmbH|AG|KG|SARL|SAS|SRL|SpA|BV|NV|AB|Oy|EOOD|OOD|EAD|ООД|ЕООД|ЕАД|АД|ЕТ)(?![\p{L}\p{N}])/gu;
const TITLED_RE = /(?<![\p{L}\p{N}])(?:Mr|Mrs|Ms|Dr|Prof|Herr|Frau|г-н|г-жа|д-р|проф|инж|M|Mme|Sr|Sra|Sig)\.?[ \u00a0]\p{Lu}\p{Ll}+/gu;
const CJK_TITLED_RE = /[\p{sc=Han}\p{sc=Katakana}ー]{1,8}(?:さん|様|氏|先生|女士|经理|社長)/gu;

/** How a heading's own words end; in one, every word may be written with a capital. */
const HEADING_WORD_RE = /(?:ing|tion|sion|ment|ness|ity|list|ance|ence|ship|able|ful|less|ous|ive|ical|ally|ware|sheet|line|ers|ies|ts|ns)$/;

/** Looks like a mail address and is none: a clone address on a public Git host (a company's own is pointed out), a picture's "logo@2x.png". */
const NOT_MAIL_RES = [/^git@(?:github\.com|gitlab\.com|bitbucket\.org)$/i, /@\dx\.\w+$/i];

function namesIn(line: string): string[] {
  const out: string[] = [];
  const heading = /^\s{0,3}#{1,6}\s/.test(line);
  for (const re of [COMPANY_RE, TITLED_RE, CJK_TITLED_RE]) for (const m of line.matchAll(re)) out.push(m[0]);
  for (const m of line.matchAll(CAPITALISED_RUN_RE)) {
    let run: string[] = [];
    const end = () => { if (run.filter((word) => !word.endsWith(".")).length > 1 || run.length > 2) out.push(run.join(" ")); run = []; };
    const plain = (word?: string) => !word || NOT_A_NAME.has(word.toLowerCase()) || (heading && HEADING_WORD_RE.test(word));
    const words = m[0].split(/[ \u00a0]/);
    words.forEach((word, at) => {
      if (!plain(word)) return void run.push(word);
      end();
      if (ALSO_A_NAME.has(word.toLowerCase()) && !plain(words[at + 1])) run.push(word);
    });
    end();
  }
  return out;
}

const literal = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
/** Written without spaces between the words. */
const CJK_WORD_RE = /^[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}ー]{2,}$/u;
function wordsRe(words: readonly string[]): RegExp | null {
  const kept = [...new Set(words.map((word) => word.trim()).filter((word) => [...word].length >= 3 || CJK_WORD_RE.test(word)))].sort((a, b) => b.length - a.length);
  return kept.length ? new RegExp(kept.map((word) => (CJK_WORD_RE.test(word) ? word : `(?<![\\p{L}\\p{N}])${literal(word)}(?![\\p{L}\\p{N}])`)).join("|"), "giu") : null;
}

// ── Where things are ────────────────────────────────────────────────────────

/** A folder only this box, this account or this office has. */
const PATH_RES: readonly RegExp[] = [
  HOME_PATH_RE,
  /(?<![\w.~:/-])\/(?:root|mnt|media|srv|nfs|nas|volume\d|Volumes)\/[^\s"'`)<>,;]+/g,
  /(?<![A-Za-z])[A-Za-z]:\\+[^\s"'`<>|]+/g,
  /(?<![\\\w])\\\\[A-Za-z0-9._-]+\\[^\s"'`<>|]+/g,
  /\b(?:smb|nfs|afp|file):\/\/[^\s"'`)<>]+/gi,
];
/** A name only a local network answers for, or the outside address of one box. */
const ADDRESS_RES: readonly RegExp[] = [
  LAN_NAME_RE,
  /(?<![\w.@-])(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+(?:internal|intranet|intra|corp|private|home|ts\.net|trycloudflare\.com|ngrok(?:-free)?\.(?:app|io|dev)|clawbox\.tech)(?![\w-]|\.\w)/gi,
  // One word for a host, whatever ends it: <http://intranet>, "http://nas:5000/x".
  /\b(?:https?|ssh|ftp|wss?|postgres(?:ql)?|mysql|redis|mongodb):\/\/(?:[^\s/@]+@)?(?!localhost\b)[a-z0-9][\w-]*(?![\p{L}\p{N}_@-]|\.[\p{L}\p{N}_])(?::\d+)?/giu,
];

/** One octet over 255, the loopback and the placeholders tell nothing about anybody's network. */
function tellsAnAddress(ip: string): boolean {
  const parts = ip.split(".").map(Number);
  return parts.every((n) => n <= 255) && parts[0] !== 127 && !/^0\.0\.0\.0$|^255\.255\.255\./.test(ip);
}

// ── One file ────────────────────────────────────────────────────────────────

/** A run that could be an IBAN or a card number. */
const ACCOUNT_LIKE_RE = /[A-Z]{2}\d{2}[A-Z0-9 \u00a0]{11,50}|(?<!\d)\d[\d -]{11,40}\d/g;
/** What is open in a command: quotes, `$(…)`, `${…}` and backticks, each in the other, with the place it began. */
interface Open { marks: { mark: string; from: number }[]; tick: number }
const nothingOpen = (): Open => ({ marks: [], tick: -1 });
/** Where the last command of a line starts, as the shell splits it: after `;`, `|` or `&`, not escaped, in `2>&1`, in an address, or inside what is `open`, also over lines. `closed` gets what began and ended in this line, the outer ones only. */
function commandStarts(line: string, open: Open, closed: [number, number][] = []): number {
  const { marks } = open;
  const begin = (mark: string, from: number) => marks.push({ mark, from });
  const end = (to: number) => {
    const { from } = marks.pop()!;
    while (closed.length && closed[closed.length - 1][0] > from) closed.pop();
    closed.push([from, to]);
  };
  let at = 0;
  for (let n = 0; n < line.length; n++) {
    const c = line[n];
    const last = marks[marks.length - 1]?.mark;
    if (last === "'") { if (c === "'") end(n); }
    else if (c === "\\") n++;
    else if (last === "$'") { if (c === "'") end(n); }
    else if (c === "`") {
      // One in another is written "\`", so there is one at most, and its place is known: a search for it at each takes minutes on a long line.
      if (open.tick < 0) open.tick = begin(c, n) - 1;
      else { marks.length = open.tick + 1; open.tick = -1; end(n); }
    }
    else if (c === "$" && (line[n + 1] === "(" || line[n + 1] === "{")) begin(line[++n], n);
    else if (c === '"') { if (last === c) end(n); else begin(c, n); }
    else if (last === '"') continue;
    // In `"${name:-it's}"` it is a letter.
    else if (c === "'") { if (last !== "{" || marks[marks.length - 2]?.mark !== '"') begin(line[n - 1] === "$" ? "$'" : c, n); }
    else if (c === "(") begin(c, n);
    else if ((c === ")" && last === "(") || (c === "}" && last === "{")) end(n);
    else if (marks.length) continue;
    else if (c === ";" || c === "|" || (c === "&" && !/[<>]/.test(line[n - 1] ?? "") && line[n + 1] !== ">" && (/^\s?$/.test(line[n - 1] ?? "") || !/\w/.test(line[n + 1] ?? "")))) at = n + 1;
  }
  return at;
}

/** Nothing before the program itself: a list's or a prompt's sign, `sudo`, `NAME=value`. */
const NO_PROGRAM_YET = /^[\s$>#-]*(?:(?:sudo|env|exec|command|time)\s+|\w+=\S*\s+)*$/;
/** Whether a program's command is still open where `before` ends: no sign of the shell after it, or only one that ends no command (`2>&1`, `"$(a; b)"`). In an argument (`echo "curl; status"`) its name starts nothing; `begins` when `before` starts with the command, and not with a later line of it. */
function stillOpen({ program, name }: { program: RegExp; name?: RegExp }, before: string, begins = true): boolean {
  if (program.test(before)) return true;
  if (!name?.test(before)) return false;
  const closed: [number, number][] = [];
  let at = commandStarts(before, nothingOpen(), closed);
  begins ||= at > 0;
  let own = "";
  for (const [from, to] of closed) {
    if (from < at) continue;
    own += before.slice(at, from);
    own += begins && NO_PROGRAM_YET.test(own) ? before.slice(from, to + 1) : '""';
    at = to + 1;
  }
  return name.test(own + before.slice(at));
}

/** Marks that are not seen on a screen and would split what a rule looks for. */
const INVISIBLE_RE = /[\u00ad\u200b-\u200f\u2028-\u202e\u2060-\u2069\ufeff]/g;

/** The cells of a table's row, or of a line of CSV. */
function cellsOf(row: string, sep: string): string[] {
  const cells = sep === "|" ? row.split("|") : [...`${sep}${row}`.matchAll(sep === "\t" ? /\t("[^"]*"|[^\t]*)/g : sep === ";" ? /;("[^"]*"|[^;]*)/g : /,("[^"]*"|[^,]*)/g)].map((m) => m[1]);
  return cells.map((cell) => cell.trim().replace(/^"(.*)"$/, "$1"));
}

function* pieces(line: string): Generator<string> {
  if (line.length <= PIECE) { yield line; return; }
  for (let at = 0; at < line.length; at += PIECE - PIECE_OVERLAP) yield line.slice(at, at + PIECE);
}

/** Everything in one text that stops the upload or needs a yes, in the order of its lines. */
export function checkSkillText(text: string, here: KnownHere): SkillFinding[] {
  // What this box knows is looked for in the form the text is brought to.
  const same = (value: string) => value.normalize("NFKC").replace(INVISIBLE_RE, "");
  const known: KnownHere = { ...here, names: here.names.map(same), hosts: here.hosts.map(same), secrets: here.secrets.map(same) };
  const found: SkillFinding[] = [];
  const said = new Map<SkillFindingKind, Set<string>>();
  const people = wordsRe(known.names);
  const hosts = wordsRe(known.hosts.filter((host) => !/^(?:localhost|clawbox)$/i.test(host)));
  const add = (kind: SkillFindingKind, line: number, value: string | null) => {
    const seen = said.get(kind) ?? new Set<string>();
    said.set(kind, seen);
    const key = value ?? `line ${line}`;
    if (seen.has(key) || seen.size >= MAX_PER_KIND) return;
    seen.add(key);
    found.push({ kind, line, text: value === null ? null : value.slice(0, 200) });
  };
  const lines = same(text).split(/\r\n|\r|\n/);
  let first = "";
  let start = "";
  // The same two for the command that is still open: `first` and `start` go on over a pipe.
  let ownFirst = "";
  let ownStart = "";
  let open = nothingOpen();
  // The last line on which each program is still open: another one's name in an argument (`-H 'User-Agent: redis-cli' \`) ends no command.
  const opened = new Map<RegExp, string>();
  const startOf = (program?: RegExp) => (program ? opened.get(program) ?? ownStart : start);
  const headOf = (one: string) => `${one.slice(0, 200).replace(/\\$/, "")} `;
  let columns: { sep: string; kinds: ("password" | "key" | null)[] } | null = null;
  let tableOfKeys: string | null = null;
  lines.forEach((full, i) => {
    const line = i + 1;
    const goesOn = i > 0 && lines[i - 1].endsWith("\\");
    if (!goesOn) {
      first = headOf(full);
      ownFirst = "";
      open = nothingOpen();
      opened.clear();
    } else {
      // `cd /srv && \`, `curl https://… \`, `-u name:password`: the command starts where its program stands.
      const last = headOf(lines[i - 1]);
      start = lines[i - 2]?.endsWith("\\") ? first + last : first;
      // An argument of `echo` is none of the `curl` that ended before it.
      const at = commandStarts(lines[i - 1], open);
      if (at) opened.clear();
      const own = headOf(lines[i - 1].slice(at));
      const begins = at > 0 || !ownFirst.trim();
      if (begins) ownFirst = ownStart = own;
      else ownStart = ownFirst + own;
      for (const { program, name } of COMMANDS) if (program && stillOpen({ program, name }, own, begins)) opened.set(program, own);
    }
    // A table, and a CSV file, says once, on top, what stands in its columns; a row can say it itself.
    const flat = full.replace(/[*`]/g, "");
    const named = SECRET_WORD_RE.test(flat);
    const ruled = (row = "") => /^[\s|:-]*$/.test(row) && row.includes("--");
    let inTable = null as "secret" | "maybe" | null;
    const under = (kind: "password" | "key" | null, cell: string) => {
      const verdict = kind && !/^[:-]*$/.test(cell) ? underName(kind, cell, { quoted: false, sentence: false }) : null;
      // Several words are a sentence about the key as often as a key.
      if (verdict && inTable !== "secret") inTable = /\s/.test(cell) ? "maybe" : verdict;
    };
    const sep = columns?.sep ?? (flat.includes("|") ? "|" : ["\t", ";", ","].find((one) => flat.includes(one)));
    const cells = sep && (columns || named) ? cellsOf(flat, sep) : [];
    const names = cells.map((cell) => (/^[\p{L}\p{N}_ .()/-]{2,40}$/u.test(cell) && !NO_PART_OF_A_NAME.test(cell) ? secretName(cell) ?? (/^(?:pass|pwd)$/i.test(cell) && /user|login|host|server|account|mail/i.test(flat) ? "password" : null) : null));
    if (columns && (cells.length < 2 || (sep !== "|" && cells.length !== columns.kinds.length))) columns = null;
    if (columns) columns.kinds.forEach((kind, n) => under(kind, cells[n] ?? ""));
    else if (sep && names.some(Boolean) && (sep === "|" ? ruled(lines[i + 1]) : cells.every((cell) => /^[\p{L}\p{N}_ .()/-]{1,40}$/u.test(cell)) && cellsOf(lines[i + 1] ?? "", sep).length === cells.length)) columns = { sep, kinds: names };
    else if (sep === "|" && /^\s*\|/.test(flat) && !ruled(lines[i + 1])) {
      const kind = names.find(Boolean) ?? null;
      if (kind) cells.forEach((cell, n) => { if (!names[n]) under(kind, cell); });
    }
    if (named) tableOfKeys = sep && (lines[i + 1] ?? "").includes(sep) ? sep : null;
    else if (tableOfKeys && !flat.includes(tableOfKeys)) tableOfKeys = null;
    if (!inTable && (named || tableOfKeys) && strayValue(flat)) inTable = "maybe";
    if (!full.trim()) return;
    for (const piece of pieces(full)) {
      const secret = inTable === "secret" ? inTable : secretIn(piece, known, goesOn ? startOf : undefined) ?? inTable;
      if (secret) add(secret, line, null);
      // Only what could be one goes to redactText: its rules for keys are slow on a long run of joined words.
      for (const m of piece.matchAll(ACCOUNT_LIKE_RE)) {
        const { kinds } = redactText(piece.slice(Math.max(0, m.index - 2), m.index + m[0].length + 2), { maskEmails: false, maskPhones: false });
        if (kinds.includes("IBAN") || kinds.includes("CARD")) add("account", line, null);
      }
      for (const m of piece.matchAll(EMAIL_RE)) if (!NOT_MAIL_RES.some((re) => re.test(m[0]))) add("email", line, m[0]);
      for (const re of PHONE_RES) {
        for (const m of piece.matchAll(re)) {
          const digits = m[0].replace(/\D/g, "");
          if (digits.length >= 8 && digits.length <= 15) add("phone", line, m[0].trim());
        }
      }
      // Written the way it is at home: 0888 123 456, 089 1234567.
      for (const m of piece.matchAll(/(?<![\p{L}\p{N}.,:/-])0\d{1,4}[ /-]?\d{2,4}(?:[ -]?\d{2,4}){1,3}(?![\p{L}\p{N}.,:/-]\d|[\p{L}\p{N}])/gu)) {
        const digits = m[0].replace(/\D/g, "");
        if (digits.length >= 9 && digits.length <= 12) add("phone", line, m[0]);
      }
      for (const re of PATH_RES) for (const m of piece.matchAll(re)) add("path", line, m[0]);
      for (const re of ADDRESS_RES) for (const m of piece.matchAll(re)) add("address", line, m[0]);
      for (const m of piece.matchAll(IPV4_RE)) if (tellsAnAddress(m[0])) add("address", line, m[0]);
      for (const m of piece.matchAll(IPV6_CANDIDATE_RE)) {
        const ip = m[0].replace(/(?<!:):$/, "");
        // Private, or one machine on the internet (2000::/3); 2001:db8:: is for examples.
        if (isPrivateIpv6(ip) || (isIpv6(ip) && /^(?!2001:0?db8:)[23][\da-f]{3}:/i.test(ip))) add("address", line, ip);
      }
      if (hosts) for (const m of piece.matchAll(hosts)) add("address", line, m[0]);
      if (people) for (const m of piece.matchAll(people)) add("name", line, m[0]);
      for (const name of namesIn(piece)) add("name", line, name);
    }
    const tail = full.slice(-PIECE_OVERLAP);
    if (SQL_LINE_RE.test(tail)) {
      const before = lines.slice(Math.max(0, i - 6), i).map((one) => `${one.slice(-PIECE_OVERLAP)}\n`).join("");
      const statement = [before + tail, ...lines.slice(i + 1, i + 7).map((one) => one.slice(0, PIECE_OVERLAP))].join("\n");
      for (const re of SQL_RES) for (const m of statement.matchAll(re)) {
        if (m.index < before.length || m.index >= before.length + tail.length) continue;
        const verdict = judge(unquoted(m[1]), { password: true, weak: false, quoted: true, prose: false });
        if (verdict) add(verdict, line + m[0].split("\n").length - 1, null);
      }
    }
    if (named) {
      for (const m of [flat, ...lines.slice(i + 1, i + 4)].join("\n").matchAll(NAME_AND_VALUE_RE)) {
        if (m.index >= flat.length) break;
        const kind = secretName(m[1]);
        const verdict = kind && underName(kind, m[2] ?? m[3] ?? m[4], { quoted: m[4] === undefined, sentence: false });
        if (verdict) add(verdict, line + m[0].split("\n").length - 1, null);
      }
      const before = ["", ...lines.slice(Math.max(0, i - 3), i), ""].join("\n");
      const entry = before + flat;
      // Gone through once, along with the values: a long line has thousands of them.
      const marks = entry.matchAll(ENTRY_OR_NAME_RE);
      let mark = marks.next();
      let hasName = false;
      for (const m of entry.matchAll(VALUE_AND_NAME_RE)) {
        for (; !mark.done && mark.value.index + mark.value[0].length <= m.index; mark = marks.next()) hasName = mark.value[1] === undefined;
        // The name on this line, and no other one before the value in its entry.
        if (m.index + m[0].length <= before.length || hasName) continue;
        const kind = secretName(m[4]);
        const verdict = kind && underName(kind, m[1] ?? m[2] ?? m[3], { quoted: m[3] === undefined, sentence: false });
        if (verdict) add(verdict, line - before.slice(m.index).split("\n").length + 1, null);
      }
    }
    // `--password \`, `DB_PASSWORD=\`: the value on the next line is still in the same command.
    const cut = named && /(--(?![\w-]*stdin)[\w-]{1,60}|[\w.-]{1,60}[=:])[ \t]*\\$/.exec(flat.slice(-200));
    const word = cut && /^\s*("[^"]{1,200}"|'[^']{1,200}'|(?!-)[^\s"']{1,200})/.exec(lines[i + 1] ?? "")?.[1].replace(/\\$/, "");
    const passed = word && secretIn(`${cut[1].replace(/([^=:])$/, "$1=")}${word}`, known);
    if (passed) add(passed, line + 1, null);
    // `password:` here and its value on the next line.
    if (!named || /^\s*pass\s*$/.test(full)) return; // Python's
    const alone = flat.replace(/#/g, "").replace(/(?<![\s:=：|>+-])[\s:=：|>+-]+$/, "").trim();
    const trimmed = flat.trimEnd();
    const ends = NAME_ALONE_RE.test(trimmed);
    const says = ends || /[:：]\s*[>|]?[+-]?$/.test(trimmed);
    if (ends || (/^[\p{L}\p{N}_ .()"'<-]{2,60}$/u.test(alone) && !/=\s*$/.test(flat) && secretName(alone))) {
      const at = [i + 1, i + 2, i + 3].find((n) => lines[n]?.trim() && !/^\s*(?:```|~~~)/.test(lines[n])) ?? -1;
      const value = at < 0 ? "" : lines[at].replace(/[*`]/g, "").replace(/^\s*(?:[-+]\s+)?/, "").trim();
      if (value && !/\s/.test(value)) {
        const verdict = secretIn(`${full.replace(/(?<![\s:=：>|+*`-])[\s:=：>|+*`-]+$/, "")}: ${value}`, known);
        if (verdict === "secret" || (verdict && says)) add(verdict, at + 1, null);
      }
    }
  });
  return found;
}

/** The text of a file, or null when it is not one. */
export function skillFileText(bytes: Uint8Array): string | null {
  const encoding = bytes[0] === 0xff && bytes[1] === 0xfe ? "utf-16le" : bytes[0] === 0xfe && bytes[1] === 0xff ? "utf-16be" : "utf-8";
  try {
    const text = new TextDecoder(encoding, { fatal: true }).decode(bytes);
    return text.includes("\0") ? null : text;
  } catch {
    return null;
  }
}

/** One file as it would go public: its name counts as much as what is in it. */
export function checkSkillFile(file: { path: string; bytes: Uint8Array; text: string | null }, known: KnownHere): SkillFinding[] {
  const inName = checkSkillText(file.path, known).map((one) => ({ ...one, line: null }));
  // "clients/Ivan_Petrov/contract.md" names somebody as much as a sentence does.
  for (const name of file.path.split("/").flatMap((part) => namesIn(part.replace(/[_-]+/g, " ")))) {
    if (!inName.some((one) => one.kind === "name" && one.text === name)) inName.push({ kind: "name", line: null, text: name });
  }
  if (file.text !== null) return [...inName, ...checkSkillText(file.text, known)];
  // A picture or an archive: only what stands in it as it is can be seen, so it always needs a yes too.
  const raw = Buffer.from(file.bytes).toString("latin1");
  const plainSecret = known.secrets.some((value) => value.length >= 8 && raw.includes(value))
    || [API_KEY_RE, PRIVATE_KEY_RE, ...TOKEN_RES].some((re) => [...raw.matchAll(re)].some((m) => !exampleToken(m[0]) && !(TOKEN_RES.includes(re) && wordy(m[0]))))
    // Text in an older encoding: Latin-1 as it is, and windows-1251, whose letters stand in one block. Bun has no decoder for it.
    || (!raw.includes("\0") && [raw, raw.replace(/[\xc0-\xff]/g, (one) => String.fromCharCode(one.charCodeAt(0) + 0x350))].some((text) => checkSkillText(text, known).some((one) => one.kind === "secret")));
  return [...inName, { kind: "unreadable", line: null, text: null }, ...(plainSecret ? [{ kind: "secret" as const, line: null, text: null }] : [])];
}
