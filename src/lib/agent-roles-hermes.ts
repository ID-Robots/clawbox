/**
 * An agent role on Hermes (TASK-3711): a profile of its own,
 * `~/.hermes/profiles/clawbox-role-<id>`. SERVER ONLY. The template is a
 * member of staff's profile (src/lib/hermes-staff-profile.ts), but with the
 * owner's full tools and MCP servers: a role is the owner's assistant in
 * another role, not a limited one.
 *
 *   * config.yaml is the owner's, plus `gateway.standalone: true` — out of the
 *     messaging multiplexer, so the owner's Telegram/Discord/e-mail adapters
 *     are never started a second time for it (`.env` is the owner's). It is
 *     rewritten from the owner's on every install.
 *   * `.env` and `auth.json` are links to the owner's: the box's provider keys
 *     and sign-ins serve the role without a copy that could go stale.
 *   * SOUL.md is the persona plus the generated "What you need" section.
 *   * `skills/` links the owner's installed skill folders the role uses and
 *     the box has (Hermes skills live in $HERMES_HOME/skills, per profile).
 *   * `plugins/` links the owner's enabled plugins: Hermes keeps one plugin
 *     manager per profile home and scans only `<home>/plugins` for it.
 *   * `.clawbox-role.json` is the marker: the uninstall removes the folder only
 *     when the marker names that role, and removes every link without touching
 *     what it points at.
 *   * The profile is also where the role WRITES: Hermes opens a named profile's
 *     session in the profile's own folder unless the owner's config names a
 *     `terminal.cwd` (tui_gateway/session_workdir.py `_profile_default_cwd`), so
 *     a relative path in a file tool, `memories/` and `cron/output/` all land
 *     here, beside Hermes' own state. The uninstall puts those files, and a
 *     SOUL.md that was changed, in the owner's Documents before it removes
 *     anything (src/lib/agent-role-files.ts); {@link isHermesState} is what is not theirs.
 *
 * The dashboard hosts a named profile per session (`profile` on
 * session.create / session.resume / slash.exec, `--profile` on the CLI), which
 * is how hermes/chat runs an owner turn with `agent: clawbox-role-<id>` on it.
 * Note that src/lib/job-alerts-sources.ts reads every `profiles/*`, so a job a
 * role makes is listed with the owner's.
 */

import { spawn } from "child_process";
import fs from "fs";
import { promises as fsp } from "fs";
import { createHash, randomUUID } from "crypto";
import yaml from "js-yaml";
import path from "@/lib/runtime-path";
import { hermesHome } from "@/lib/hermes-env";
import { roleAgentId, safeRoleId, safeRoleSkillName, type AgentRole, type AgentRoleNeeds } from "@/lib/agent-roles";
import { findAgentRole, holdRoleTurn, installedRoleRecord, roleSoulMarkdown, withRoleLock } from "@/lib/agent-roles-server";

type Json = Record<string, unknown>;

function isRecord(value: unknown): value is Json {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** The marker that says a profile folder is a role's, and whose. */
export const ROLE_MARKER_FILE = ".clawbox-role.json";

export interface RoleHermesProfile {
  /** The profile name the dashboard is handed: `clawbox-role-<id>`. */
  profile: string;
  /** The profile's HERMES_HOME. */
  home: string;
}

/** Where a role's profile lives, or null for an id that is not a role id. */
export function roleHermesProfilePaths(id: string, root: string = hermesHome()): RoleHermesProfile | null {
  const safe = safeRoleId(id);
  if (!safe) return null;
  const profile = roleAgentId(safe);
  return { profile, home: path.join(root, "profiles", profile) };
}

/** A role profile's config.yaml: the owner's, out of the messaging multiplexer. Pure. */
export function roleHermesConfig(ownerConfig: unknown): Json {
  const cfg: Json = isRecord(ownerConfig) ? structuredClone(ownerConfig) : {};
  cfg.gateway = { ...(isRecord(cfg.gateway) ? cfg.gateway : {}), standalone: true };
  return cfg;
}

/** The role profile's SOUL.md: who it is, its instructions and what it needs. Pure. */
export function roleHermesSoul(role: AgentRole, needs: AgentRoleNeeds): string {
  return `# ${role.persona.name}\n\nYour name is ${role.persona.name}. You are the ${role.name} assistant of this ClawBox's owner: ${role.tagline}\n\n${roleSoulMarkdown(role, needs)}`;
}

/** `plugins.enabled` as a list of names: a YAML list, or the JSON text `hermes config set` leaves. */
function pluginNames(value: unknown): string[] {
  let names: unknown = value;
  if (typeof value === "string") {
    try {
      names = JSON.parse(value);
    } catch {
      names = null;
    }
  }
  return Array.isArray(names) ? names.filter((n): n is string => typeof n === "string") : [];
}

/** The owner's enabled plugins, each rebuilt as one safe path segment. */
export function enabledPluginNames(ownerConfig: unknown): string[] {
  const plugins = isRecord(ownerConfig) && isRecord(ownerConfig.plugins) ? ownerConfig.plugins : {};
  const disabled = new Set(pluginNames(plugins.disabled));
  const out: string[] = [];
  for (const name of pluginNames(plugins.enabled)) {
    const safe = safeRoleSkillName(name);
    if (safe && !disabled.has(name) && !out.includes(safe)) out.push(safe);
  }
  return out;
}

const SKILL_WALK_DEPTH = 4;

/**
 * The owner's skill folders by name: every folder under `<root>/skills` that
 * holds a SKILL.md (a skill folder is a leaf), dot folders skipped, the last
 * of a name kept, as the listing that says a skill is present does
 * (`enumerateInstalledSkills`). Links are not followed. A folder that is there and cannot be
 * read throws: its skills would read as gone, and their links be removed.
 */
export async function ownerSkillDirs(root: string): Promise<Map<string, string>> {
  const found = new Map<string, string>();
  const walk = async (dir: string, depth: number): Promise<void> => {
    if (depth > SKILL_WALK_DEPTH) return;
    let entries: fs.Dirent[];
    try {
      if (depth > 0 && !(await fsp.lstat(dir)).isDirectory()) throw new Error(`${dir} is not a folder any more`);
      entries = await fsp.readdir(dir, { withFileTypes: true });
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") throw err;
      return;
    }
    if (depth > 0 && entries.some((e) => e.isFile() && e.name === "SKILL.md")) {
      found.set(path.basename(dir), dir);
      return;
    }
    for (const e of entries) {
      if (e.isDirectory() && !e.name.startsWith(".")) await walk(path.join(dir, e.name), depth + 1);
    }
  };
  await walk(path.join(root, "skills"), 0);
  return found;
}

/**
 * Point `link` at `target`, replacing what is there (a link is never followed).
 * Also when the target is not there yet: the owner's first sign-in makes
 * auth.json, and a role installed before it reads it from then on.
 */
async function linkTo(link: string, target: string): Promise<void> {
  let current: string | null = null;
  try {
    current = await fsp.readlink(link);
  } catch {
    current = null;
  }
  if (current === target) return;
  if (current !== null) await fsp.unlink(link);
  else await fsp.rm(link, { force: true, recursive: true });
  await fsp.symlink(target, link);
}

/** Make `dir`'s links exactly `wanted` (name → target): stale links go, real files and folders stay. A `dir` that is a link is made a folder: what it points at is not the role's. */
async function syncLinks(dir: string, wanted: ReadonlyMap<string, string>): Promise<void> {
  if ((await fsp.lstat(dir).catch(() => null))?.isSymbolicLink()) await fsp.unlink(dir);
  await fsp.mkdir(dir, { recursive: true, mode: 0o700 });
  const real = new Set<string>();
  for (const entry of await fsp.readdir(dir, { withFileTypes: true })) {
    if (!entry.isSymbolicLink()) real.add(entry.name);
    else if (!wanted.has(entry.name)) await fsp.unlink(path.join(dir, entry.name));
  }
  for (const [name, target] of wanted) if (!real.has(name)) await linkTo(path.join(dir, name), target);
}

async function writeIfChanged(file: string, content: string): Promise<void> {
  let current: string | null = null;
  try {
    current = await fsp.readFile(file, "utf-8");
  } catch {
    current = null;
  }
  if (current === content) return;
  const temp = `${file}.tmp-${process.pid}-${randomUUID()}`;
  try {
    await fsp.writeFile(temp, content, { mode: 0o600 });
    await fsp.rename(temp, file);
  } finally {
    await fsp.rm(temp, { force: true }).catch(() => undefined);
  }
}

interface RoleMarker {
  roleId: string;
  agentId: string;
  version: number;
  /** The files the install wrote that the role or the owner may change, with their sha256. */
  files?: Record<string, string>;
  /** The folder an uninstall is putting the role's own files in: for one that was cut short. */
  kept?: string;
}

/** The marker in `home`, or null (none, unreadable, or not a role's). */
async function readMarker(home: string): Promise<RoleMarker | null> {
  try {
    const raw = JSON.parse(await fsp.readFile(path.join(home, ROLE_MARKER_FILE), "utf-8")) as unknown;
    if (!isRecord(raw) || typeof raw.roleId !== "string" || typeof raw.agentId !== "string") return null;
    return {
      roleId: raw.roleId,
      agentId: raw.agentId,
      version: typeof raw.version === "number" ? raw.version : 1,
      ...(isRecord(raw.files) ? { files: raw.files as Record<string, string> } : {}),
      ...(typeof raw.kept === "string" ? { kept: raw.kept } : {}),
    };
  } catch {
    return null;
  }
}

async function writeMarker(home: string, marker: RoleMarker): Promise<void> {
  await writeIfChanged(path.join(home, ROLE_MARKER_FILE), `${JSON.stringify(marker, null, 2)}\n`);
}

/**
 * The files Hermes keeps for itself at the top of a profile, credentials among
 * them: the pinned version's own lists (hermes_cli/profiles.py
 * `PROFILE_CREDENTIAL_PATHS` and `DEFAULT_EXPORT_EXCLUDE_ROOT`,
 * hermes_cli/home_data_layout.py) and the state files its modules name.
 */
const HERMES_STATE = new Set([
  "config.yaml", "npmrc", "profile.yaml", "desktop.json", "prefill.json", "relay-plugins.toml", "honcho.json", "mem0.json",
  "webhook_subscriptions.json", "teams_pipeline_store.json", "feishu_comment_pairing.json", "photon-sidecar.json", "slack_tokens.json",
  "processes.json", "channel_directory.json", "channel_aliases.json", "telephony_state.json", "modal_snapshots.json",
  "vercel_sandbox_snapshots.json", "import-sync.json", "active_profile", "ESTOP", "backend_migration.json", "serve_restart_pending",
  "a2a_audit.jsonl", "desktop-build-stamp.json", "desktop-installed-apps.json", "slack-manifest.json", "gateway.parked", "gateway.sock.path",
  "log_hash_salt",
]);
const HERMES_STATE_RES = [
  // Its databases, sign-ins and settings with their sidecars and the copies it leaves of them, its caches, its locks.
  /^((state|shared-state|hermes_state|response_store|runs_idempotency|kanban|projects|verification_evidence)\.db|auth\.json|config\.yaml)([-.](journal|wal|shm|corrupt|malformed|notadb|zeroed|replaced|retired|pre-update-emergency|quarantine|fts_rebuild|repair|good|bak|backup)([-._].*)?)?$/,
  // skills/productivity/google-workspace (`_secure_storage.py` names the temporary file), plugins/platforms/google_chat/oauth.py.
  /^google_(token|client_secret|oauth|oauth_pending|chat_user_(token|client_secret|oauth_pending))(\.json|\.tmp\.\d+\.[0-9a-f]{8})$/,
  /^gateway(\.(json|pid|lock|sock)|-starts\.log|_(state|voice_mode|migration)\.json|-connections?(-tokens)?\.json(\..+)?)$/,
  /^telegram_flood_cooldown_\d+\.json$/,
  /^((bws|op)_cache(\.enc)?|(models_dev|provider_models|ollama_cloud_models|sticker|mcp_schema)_cache)\.json$|^context_length_cache\.yaml$/,
];
/**
 * What it leaves beside any file of its own, at every depth but in `home/` and `skills/`: a process's id or
 * socket, and the lock of a file, named after the whole file
 * (`interrupted_turns.json.lock`) or hidden. A project's `yarn.lock` is none.
 */
const HERMES_LOCK_RE = /\.(pid|sock)$|^\.(.+\.)?lock$|\.[a-z]+\.lock$/i;
/** What stands in one: nothing or a mark, a process's id and start, or a record with its id. Anything else is work under such a name. */
const HERMES_LOCK_TEXT_RE = /^[\s\0\d.]*$|^\s*\S\s*$|^\s*\{[^]*"pid"\s*:/;
/** Locks and sockets that are its own by their whole path, whatever is in them. */
const HERMES_LOCKS_RE = /^(\.mcp-discovery\.lock|(config|context_length_cache)\.yaml\.lock|cron\/\.(jobs|tick|fire-[0-9a-f]{32})\.lock|logs\/update_receipts\/\.pm-write\.lock|runtime\/bot_live_delivery\/\.lock|memories\/(MEMORY|USER)\.md\.lock|cache\/scratch\/hermes-ssh\/[0-9a-f]{16}\.sock)$/;
/** The locks it has at the top of a profile under a name of their own. */
const HERMES_TOP_LOCK_RE = /^(auth|gateway|active_sessions|vault|wake-word|clarify|pm|start|install|run|owner|prepare|port-claim)\.lock$/;

/** What npm and pnpm keep in a `node_modules` beside the packages. */
const NODE_MODULES_OWN_RE = /^\.(bin\/[\w-]+(\.(cmd|ps1))?|(cache|pnpm)\/.+|package-lock\.json|modules\.yaml|yarn-integrity|pnpm-workspace-state[\w-]*\.json)$/;
/**
 * What the tools Hermes runs (shells, git, gh, ssh, npm, pip, uv, …) keep in the home it gives them, by each tool's own
 * layout down to the file: histories, settings and sign-ins, then caches; the programs and packages in them are
 * {@link PROGRAM_FOLDERS} and {@link pythonPackages}'. Any other file there is not theirs for certain, nor is a setting
 * that is written by hand (`.ssh/config`, `.pgpass`).
 */
const HOME_FILES = [
  /^\.(((ba|z|fi)?sh|python|node_repl|psql|mysql|sqlite|rediscli)_history|lesshst|viminfo|wget-hsts|gitconfig|git-credentials|netrc|npmrc|xurl|modal\.toml|claude\.json(\.backup)?)$/,
  /^\.(ssh\/(known_hosts(\.old)?|id_(rsa|dsa|ecdsa|ed25519)(_sk)?(\.pub)?)|aws\/(config|credentials|(sso|cli)\/cache\/[0-9a-f]{40}\.json)|docker\/config\.json|kube\/config|codex\/(auth\.json|config\.toml)|claude\/(\.credentials|settings)\.json|cloudflared\/cert\.pem)$/,
  /^\.gnupg\/((pubring|trustdb)\.(kbx|gpg)~?|random_seed|private-keys-v1\.d\/[0-9A-F]{40}\.key|openpgp-revocs\.d\/[0-9A-F]{40}\.rev)$/,
  /^\.config\/(gh\/(config|hosts)\.yml|git\/(config|credentials)|rclone\/rclone\.conf|configstore\/update-notifier-[\w@.-]+\.json)$/,
  /^\.config\/gcloud\/((access_tokens|credentials|default_configs)\.db|active_config|config_sentinel|gce|\.last_[\w.]+|application_default_credentials\.json|configurations\/config_[\w-]+|logs\/\d{4}\.\d\d\.\d\d\/[\d.]+\.log)$/,
  /^\.local\/state\/(gh\/(state\.yml|device-id)|pnpm\/pnpm-state\.json)$/,
  // npm, and the packages npx ran.
  /^\.npm\/(_cacache\/((content-v2\/\w+|index-v5)\/[0-9a-f]{2}\/[0-9a-f]{2}\/[0-9a-f]+|tmp\/[0-9a-f]{8,})|_npx\/[0-9a-f]{16}\/(package(-lock)?\.json|node_modules\/\.package-lock\.json)|_prebuilds\/[0-9a-f]{6}-[\w.-]+\.tar\.gz|_logs\/[\dTZ_-]+-debug-\d+\.log|_update-notifier-last-checked)$/,
  // pip and uv.
  /^\.cache\/pip\/(http(-v2)?\/([0-9a-f]\/){5}[0-9a-f]+(\.body)?|wheels\/([0-9a-f]{2}\/){3}[0-9a-f]+\/([\w.+!]+(-[\w.+!]+){2,}\.whl|origin\.json)|selfcheck\/[0-9a-f]+|selfcheck\.json|CACHEDIR\.TAG)$/,
  /^\.cache\/uv\/(CACHEDIR\.TAG|\.gitignore|\.lock|[a-z-]+-v\d+\/\.(git|gitignore|lock)|interpreter-v\d+\/[0-9a-f]{16}\/[0-9a-f]{16}\.msgpack|flat-index-v\d+\/(html|json|file)\/[0-9a-f]{16}\.msgpack|git-v\d+\/locks\/[0-9a-f]{16})$/,
  /^\.cache\/uv\/(simple-v\d+\/(pypi|index\/[0-9a-f]{16})\/[\w.-]+\.rkyv|wheels-v\d+\/(pypi|(index|url)\/[0-9a-f]{16})\/[\w.-]+\/\d[\w.+!]*-[\w.-]+\.(http|rev|msgpack)|sdists-v\d+\/(pypi|(index|url|path|editable)\/[0-9a-f]{16})\/([\w.-]+\/\d[\w.+!-]*\/)?(\.lock|revision\.(http|rev)|[\w-]{18,24}\/(metadata\.msgpack|[\w.+!]+(-[\w.+!]+){2,}\.whl)))$/,
  /^\.(cache\/uv\/(archive|environments)-v\d+\/[\w-]+|local\/share\/uv\/tools\/[\w.-]+)\/(pyvenv\.cfg|uv-receipt\.toml|CACHEDIR\.TAG|\.gitignore|\.lock|bin\/(activate(\.(bat|csh|fish|nu|ps1))?|activate_this\.py|(deactivate|pydoc)\.bat)|lib\/python3\.\d+\/site-packages\/_virtualenv\.(py|pth))$|^\.local\/share\/uv\/(tools|python)\/\.(gitignore|lock)$/,
  // pnpm, bun, corepack, Playwright.
  /^\.(cache\/pnpm|local\/share\/pnpm)\/(v\d+\/)?(metadata[\w.-]*\/[\w-]+(\.[\w-]+)+(\+\d+)?\/(@[\w.-]+\/)?[\w.-]+\.jsonl?|store\/v\d+\/(files\/[0-9a-f]{2}\/[0-9a-f]{40,}(-exec|-index\.json)?|index\/[0-9a-f]{2}\/[0-9a-f]{40,}-[\w@+.-]+\.json|index\.db(-(journal|wal|shm))?)|(dlx\/[0-9a-z]{26,}\/[\w-]+|global\/\d+|\.tools\/[^/]+\/\d[\w.-]*)\/(package\.json|pnpm-lock\.yaml|node_modules\/\.(modules\.yaml|pnpm\/lock\.yaml|pnpm-workspace-state[\w-]*\.json)))$/,
  /^\.(bun\/install\/(cache\/[0-9a-f]{16}\.npm|global\/(package\.json|bun\.lockb?))|cache\/node\/corepack\/lastKnownGood\.json|cache\/ms-playwright\/\.links\/[0-9a-f]{40})$/,
  // Models, Go, Rust, pictures and gh.
  /^\.cache\/huggingface\/(hub\/(version\.txt|CACHEDIR\.TAG|\.locks\/(models|datasets|spaces)--[\w.-]+\/[0-9a-f]{40,64}\.lock|(models|datasets|spaces)--[\w.-]+\/(blobs\/[0-9a-f]{40,64}(\.incomplete)?|refs\/(main|[0-9a-f]{40}|refs\/pr\/\d+)))|xet\/([\w.-]+\/)?(chunk|shard)[-_]cache\/([\w=-]{1,2}\/)?[\w=-]{32,}(\.mdb)?)$/,
  /^\.(cache\/(go-build\/([0-9a-f]{2}\/[0-9a-f]+-[ad]|README|trim\.txt|testexpire\.txt)|matplotlib\/fontlist-v\d+\.json|fontconfig\/[0-9a-f-]+\.cache-\d+|gh\/([0-9a-f]{2}\/)?[0-9a-f]{60,64}|gh\/run-log-\d+-\d+\.zip)|cargo\/registry\/(index\/[\w.-]+-[0-9a-f]{16}\/(config\.json|\.last-updated|\.cache\/([\w-]{1,2}\/){1,2}[\w-]+)|cache\/[\w.-]+-[0-9a-f]{16}\/[\w-]+-\d[\w.+-]*\.crate|CACHEDIR\.TAG)|rustup\/(settings\.toml|update-hashes\/(stable|beta|nightly|\d[\d.]+)-[\w-]+|downloads\/[0-9a-f]{64}(\.partial)?))$/,
];
/** A home of its tools: the profile's, or a sandbox's. */
const TOOL_HOME = String.raw`(?:sandboxes\/[^/]+\/[^/]+\/)?home\/\.`;
/**
 * Folders that are one program or package with files of any kind, each with what its maker always leaves in it. They are
 * fetched again on use, npm's from the package.json that stays. A folder without that is not one, whatever it is called.
 */
const PROGRAM_FOLDERS: [RegExp, string][] = [
  // The profile's own `node_modules`, Hermes' three, and those npx, pnpm and bun make in a home.
  [/^(lsp\/|photon\/sidecar\/|cache\/mcp-npx\/[0-9a-f]{16}\/)?node_modules\/(@[^/]+\/)?[^/@]+$/, "package.json"],
  [new RegExp(String.raw`^${TOOL_HOME}(npm\/_npx\/[0-9a-f]{16}|cache\/pnpm\/dlx\/[0-9a-z]{26,}\/[\w-]+|local\/share\/pnpm\/(global\/\d+|\.tools\/[^/]+\/\d[\w.-]*)|bun\/install\/global)\/(node_modules\/\.pnpm\/[^/]+\/)?node_modules\/(@[^/]+\/)?[^/@.][^/]*$`), "package.json"],
  [new RegExp(String.raw`^${TOOL_HOME}bun\/install\/cache\/(@[^/]+\/)?[\w.-]+@\d[\w.+-]*(@@@\d+)?$`), "package.json"],
  [new RegExp(String.raw`^${TOOL_HOME}cache\/uv\/sdists-v\d+\/(pypi|(index|url)\/[0-9a-f]{16})\/([\w.-]+\/\d[\w.+!-]*\/)?[\w-]{18,24}\/src$`), "PKG-INFO"],
  [new RegExp(String.raw`^${TOOL_HOME}cache\/uv\/git-v\d+\/checkouts\/[0-9a-f]{16}\/[0-9a-f]{7,40}$`), ".git"],
  [new RegExp(String.raw`^${TOOL_HOME}(cache\/uv\/git-v\d+\/db\/[0-9a-f]{16}|cargo\/git\/db\/[\w.-]+-[0-9a-f]{16})$`), "objects"],
  [new RegExp(String.raw`^${TOOL_HOME}local\/share\/uv\/python\/(cpython|pypy|graalpy)-\d[\w.+-]*$`), "bin/python3"],
  [new RegExp(String.raw`^${TOOL_HOME}cache\/node-gyp\/\d+\.\d+\.\d+$`), "installVersion"],
  [new RegExp(String.raw`^${TOOL_HOME}cache\/node\/corepack\/(v\d+\/)?(npm|pnpm|yarn)\/\d[\w.+-]*$`), ".corepack"],
  [new RegExp(String.raw`^${TOOL_HOME}cache\/ms-playwright\/(chromium|firefox|webkit|ffmpeg)[a-z_-]*-\d+$`), "INSTALLATION_COMPLETE"],
  [new RegExp(String.raw`^${TOOL_HOME}cargo\/(registry\/src\/[\w.-]+-[0-9a-f]{16}\/[\w-]+-\d[\w.+-]*|git\/checkouts\/[\w.-]+-[0-9a-f]{16}\/[0-9a-f]{7,40})$`), ".cargo-ok"],
  [new RegExp(String.raw`^${TOOL_HOME}rustup\/toolchains\/(stable|beta|nightly|\d[\d.]+)-[\w-]+$`), "lib/rustlib"],
  // tools/skills_hub_install.py `quarantine_bundle`: a skill it fetched to look through, in a folder with a name given by chance.
  [/^skills\/\.hub\/quarantine\/([^/]+)-\w{8}\/\1$/, "SKILL.md"],
];
/** Where any tool keeps its settings, data and sign-ins in that home: nothing there is ever put aside. */
const HOME_SETTINGS_RE = /^home\/\.((config|local\/(share|state)|ssh|aws|azure|docker|kube|gnupg|pki|password-store|codex|claude|gemini|qwen|grok|cursor|openhands|opencode|honcho|minimax|herenow|box|cloudflared|wrangler)\/|[\w-]*(rc|profile|login|logout)$)/;

/** An id Hermes gives a session (session_rules/session_ids.py `SESSION_ID_RECOGNIZERS`). */
const SID = String.raw`(\d{8}_\d{6}_[\w-]+|cron_[\w.-]+_\d{8}_\d{6}|bg_(\d{6}_)?[0-9a-f]{6}|room_[0-9a-f]{32}|api_\d{9,}_[0-9a-f]{8}|api-[0-9a-f]{16}|run_[0-9a-f]{32}|[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12})`;

/**
 * The files Hermes itself writes in each folder of a profile, by their path in
 * that folder; the module of the pinned version that writes them is named. The
 * role works in the same profile, so any other file there is its own or the
 * owner's, whatever the folder is called.
 */
const HERMES_FILES = new Map<string, RegExp[]>(Object.entries({
  // hermes_logging.py, hermes_cli/logs.py, hermes_cli/web_server_gateway.py `_ACTION_LOG_FILES` and the gateway's and updater's own.
  logs: [
    /^(agent|errors|gui|desktop|update|hermes-update|desktop-update-handoff|mcp-stderr|tool_calls|tui_gateway_crash|managed-worker|scratch-prune|default-plugins|container-boot|detached-restart|dashboard-(auth|restart)|launchd-reload|llama-server|backend-migration(-respawn)?)\.log(\.\d+)?$/,
    /^gateway(\.error|_faulthandler|-(stdio|exit-diag|shutdown-diag|shutdown-watchdog|startup-watchdog|update-resume|restart|start|stop|migrate))?\.log(\.\d+)?$/,
    /^((action-)?(doctor|security-audit|backup|import|checkpoints-prune|skills-(install|uninstall|update)|curator-run|prompt-size|dump|config-migrate|tools-post-setup)\.(log|action_id)|(gateway-(restart|start|stop|migrate)|hermes-update)\.action_id|subagent-timeout-(sa-\d+-[0-9a-f]{8}|idx\d+)-\d{8}_\d{6}\.log|request_dump_.+_\d{8}_\d{6}_\d+\.json|(image|web|vision)_tools_debug_[0-9a-f-]{36}\.json)$/,
    // agent/curator.py, hermes_cli/update_receipt.py, pm/receipt.py, terminal_backends/process_registry_*.py.
    /^(curator\/\d{8}-\d{6}(-\d+)?\/(run\.json|REPORT\.md)|update_receipts\/(update_\d{8}_\d{6}_\d+_[\w-]+|pm_\d{8}T\d{6}Z-[\w-]+-\d+-[0-9a-f]{32}|latest(-update)?)\.json|process-(output|results)\/proc_[0-9a-f]+\.(log|exit|json))$/,
  ],
  // gateway/lifecycle_ledger.py, shutdown_watchdog.py, scale_to_zero.py, rich_sent_store.py, tui_gateway/host_supervisor.py, plugins/image_gen/xai/storage.py.
  state: [/^(gateway\.(heartbeat|lifecycle\.json|start-attestation\.json|loop-tick\.\d+\.sock)|dashboard_clients\.heartbeat|dashboard-compute-host\.json|rich_sent_index\.json|(image|video)_gen_xai_storage_notice_seen)$/],
  // hermes_cli/active_sessions.py, speech/wake_word/listener.py, bots/live_delivery.py, providers/plugin_reload.py.
  runtime: [/^((active_sessions|photon-sidecar)\.json|(active_sessions|wake-word)\.lock|bot_live_delivery\/[0-9a-f]{32,64}\.json|provider-plugins\/(owned|unswept)-[^/]+\/.+)$/],
  // gateway/restart_loop_guard.py, dead_targets.py, plugins/platforms/discord.
  gateway: [/^(dead_targets|restart_loop|lifecycle_notice_loop|discord_command_sync_state)\.json$|^discord_message_recovery\.db(-(journal|wal|shm))?$/],
  // cron/: jobs.py, executions.py, delivery_queue.py, notepad.py, suggestions.py, scheduler.py, …; what a job wrote (`output/`) stays.
  cron: [/^((jobs|suggestions)\.json|ticker_(heartbeat|last_success|last_error)|catch_up_occurrences|(executions|deliveries|notepad)\.db(-(journal|wal|shm))?|(usage_audit|inflight_forced_releases)\.jsonl|\.[a-z]+_\w{8}(\.tmp)?|(admissions|bot_chat_pending)\/[0-9a-f]{64}\.json|cancels\/[0-9a-f]{32}\.cancel|external-workers\/[0-9a-f]{32}\.(json|ready|stderr))$/],
  // tui_gateway/turn_marker.py: the turns its dashboard has open, written by every chat.
  desktop: [/^(interrupted_turns\.json|\.interrupted_turns_\w{8}\.tmp)$/],
  // approval/write_approval.py; gateway/shutdown_flush.py; tui_gateway/methods_complete.py and hermes_cli/debug.py.
  pending: [/^(memory|skills)\/[0-9a-f]{8}\.json$/],
  pending_messages: [/^(pending-[0-9a-f]{32}\.json(\.bad)?|\.pending-[0-9a-f]{32}_\w{8}\.tmp)$/],
  pastes: [/^(paste_\d+_\d{6}\.txt|pending\.json)$/],
  // agent/hook_output_spill.py; tools/code_execution_tool.py; agent/runtime_session_store.py; agent/moa_trace.py; tui_gateway/server.py; hermes_cli/terminal_breadcrumbs.py.
  hook_outputs: [/^[^/]+\/[0-9a-f]{32}\.txt$/],
  exec_spill: [/^stdout-[0-9a-f]{12}\.txt$/],
  "worker-outboxes": [/^[\w-]+\/(pending\.json|owner\.lock)$/],
  "moa-traces": [new RegExp(`^(${SID}|unknown-session)\\.jsonl$`)],
  "spawn-trees": [/^[\w-]+\/(_index\.jsonl|\d{8}T\d{6}\.json)$/],
  "terminal-sessions": [/^(tty-dev-(pts-\d+|tty\w*)|(zellij_pane_id|tmux_pane|kitty_window_id|wezterm_pane)--?\d+|(term_session_id|wt_session)-[\w-]*[0-9A-Fa-f-]{36})$/],
  // plugins/disk-cleanup; hermes_cli/source_check.py; hermes_cli/plugins_cadence.py.
  "disk-cleanup": [/^(tracked\.json(\.bak)?|cleanup\.log)$/],
  "source-checks": [/^([0-9a-f]{16}|release-runtime)\.json$/],
  "plugin-update-checks": [/^(last-run|results\.json)$/],
  // agent/checkpoints/manager.py: a bare git repository with its indexes and ledgers.
  checkpoints: [/^(\.last_prune|(store|legacy-[^/]+\/[0-9a-f]+)\/(HEAD|FETCH_HEAD|ORIG_HEAD|HERMES_WORKDIR|config|description|index|packed-refs|shallow|gc\.log|hooks\/[\w-]+\.sample|info\/(exclude|refs|attributes)|objects\/([0-9a-f]{2}\/([0-9a-f]{38}|[0-9a-f]{62}|tmp_obj_\w+)|info\/(packs|commit-graph)|pack\/(pack|tmp|multi-pack-index)[\w.-]*)|(logs\/)?(HEAD|refs\/(hermes\/[0-9a-f]{16}|heads\/(main|master)))|(indexes|ledgers|projects)\/[0-9a-f]{16}(\.json)?))$/],
  // hermes_cli/kanban_db.py: its boards, not the workspaces and attachments of their tasks.
  kanban: [/^(current|board-exports\/[\w-]+-\d{8}-\d{6}\.tar\.gz|(boards\/[^/]+\/)?(board\.json|kanban\.db(\.corrupt\.[0-9a-f]{16}\.bak)?(-(journal|wal|shm))?|logs\/t_[0-9a-f]{8}\.log(\.\d+)?))$/],
  bot_relay: [/^(roster\.json|(outbox|claimed|replies)\/[0-9a-f]{32}\.json|locks\/[\w.-]+\.lock)$/],
  // Programs it fetched, its Windows start scripts and its installer.
  bin: [/^(uvx?|lightpanda)(\.exe)?$/],
  "gateway-service": [/^Hermes[\w-]*\.(cmd|vbs)$/],
  "bootstrap-cache": [/^install-[\w.-]+\.(ps1|sh)$/],
  // agent/lsp/install.py: the language servers it installs.
  lsp: [/^(package(-lock)?\.json|pnpm-lock\.yaml|yarn\.lock|bin\/(ty|pyright-langserver|tsrs|typescript-language-server|vue-language-server|svelteserver|astro-ls|yaml-language-server|bash-language-server|intelephense|docker-langserver|gopls|rust-analyzer|clangd|lua-language-server|laravel-lsp)(\.(cmd|exe|bat))?)$/],
  // plugins/platforms/photon/sidecar_paths.py: what it copies there is a program.
  photon: [/^sidecar\/((index|patch-spectrum-mixed-attachments|send-format|stream-staleness)\.mjs|package(-lock)?\.json|README\.md|\.npmrc|\.gitignore|\.photon-npm-error\.log)$/],
  // node_modules' own; the packages in it are {@link PROGRAM_FOLDERS}.
  node_modules: [NODE_MODULES_OWN_RE],
  // plugins/plugin_storage.py and its one user; hermes_cli/observability/shared_metrics_*.py.
  "plugin-data": [/^[^/]+\/(data|state)\.(db(-(journal|wal|shm))?|json)$|^hermes-achievements\/scan_(snapshot|checkpoint)\.json$/],
  telemetry: [/^shared_metrics\/(metrics\.sqlite3(-(journal|wal|shm))?|(process|provider_setup)_markers\/[\w-]+-\d+(-\d+)?\.json[\w.-]*|(pending|recorded)_(installs|updates)\/[\w-]*[0-9a-f]{12}(\.json[\w.-]*)?)$/],
  // The home its commands run in, when there is one (hermes_constants.py `get_subprocess_home`).
  home: HOME_FILES,
  // hermes_cli/backup.py, config_backups.py: archives and settings of the profile, sign-ins and sessions in them.
  backups: [/^((hermes-backup|pre-(update|migration|transfer))-\d{4}-\d\d-\d\d(-\d{6})?(-[0-9a-f]{6})?(\.incomplete)?\.zip|\..+\.zip\.\d+-\d+\.partial|config\/config\.yaml\.[\w-]+\.\d{8}-\d{6})$/],
  // hermes_cli/profiles.py `PROFILE_CREDENTIAL_PATHS`: the Google Meet plugin's sign-in; the rest of `workspace` is the role's.
  workspace: [/^meetings\/node_token\.json$/],
  // gateway/webapp_listener.py, hermes_cli/webapp_sign_in.py, webapp_access.py.
  webapp: [/^(session-token|native-sign-in-tokens\.json|sign-in-registration\.json|port-claim\.lock)$/],
  // Its bookkeeping: tools/skill_usage.py, skill_ledger.py, skill_manager_tool.py, skills_hub*.py, skills_guard.py; agent/curator.py,
  // curator_backup.py. The text it ships for a category is {@link bundledSkills}', the skills it fetched to look through are {@link PROGRAM_FOLDERS}. The skills it only moved away (`.archive`, `.restore-backups`) stay.
  skills: [
    /^\.(bundled_manifest|usage\.json(\.lock)?|curator_(state|suppressed)|curator_ledger\.jsonl(\.(trim|compact)\.tmp)?|termux_bundled_sync_stamp|(bundled_manifest|usage|curator_suppressed|curator_state|tmp)_\w{8}\.tmp|locks\/(([0-9a-f]{64}|ledger)\.lock|curator-run(\.guard)?))$/,
    /^\.curator_backups\/\d{4}-\d\d-\d\dT\d\d-\d\d-\d\dZ(-\d\d)?\/(manifest\.json|cron-jobs\.json|skills\.tar\.gz)$/,
    /^\.hub\/((lock|taps)\.json(\.lock)?|install\.lock|audit\.log|\.ignore|\.lock_\w{8}\.tmp|scan-cache\/[0-9a-f]{64}-[0-9a-f]{16}\.json)$/,
    /^\.hub\/index-cache\/(hermes-index|lobehub_index|browse_sh_catalog|official_optional_dirs|clawhub_(catalog_v1|search_(listing|catalog)_v1_[0-9a-f]{32}(_\d+)?)|skills_sh_(sitemap_v1|featured|(search|detail)_[0-9a-f]{32})|well_known_index_[0-9a-f]{32})\.json$/,
  ],
  // The pictures and videos it made or was sent (images, videos, generated) stay; the rest of the cache is made again on use.
  cache: [
    /^((banner_snapshot|bws_cache(\.enc)?|op_cache|discord_capabilities|endpoint_model_metadata|image_token_costs|local_endpoint_probes|mcp_schema_cache|model_catalog|nous_recommended_cache|oauth_heal_clean|openrouter_(curated_catalog|model_metadata)|plugin-catalog|plugin_toolset_keys|prompt_cache_routes|reasoning_caps|router_catalog|schema_columns|worktree_merge_verdicts)\.json|platform-ca-bundle\.pem|left-core(\.(placed|installing|said)-[\w-]+|-[\w-]+\.failed|-notices\.jsonl)|default-plugins\.(pass|(placed|installing)-[\w-]+|result-[\w-]+\.json))$/,
    // tools/vision_tools*.py, computer_use/tool.py: copies it looks at; gateway/platforms/base.py, tools/tts_tool.py; tools/web_*.py; agent/subagents; tools/results.py; terminal_backends/environment_output.py; approval/floors.py.
    /^(vision\/(temp_image|inline|converted|computer_use)_[0-9a-f-]{32,36}\.\w+|video\/(temp|terminal)_video_[0-9a-f-]{36}(\.\w+)?|audio\/(audio_[0-9a-f]{12}|tts_\d{8}_\d{6}(_\d+)?)\.\w+|documents\/doc_[0-9a-f]{12}_[^/]+|web\/(extract-index\.json|[\w.-]+-([0-9a-f]{10}|[0-9a-f]{16}\.cache)\.md)|exec\/stdout-[0-9a-f]{12}\.txt|computer_use\/elements_[0-9a-f]{32}\.json)$/,
    /^(delegation\/(subagent-summary-\d+-\d{8}_\d{6}_\d+\.txt|live\/[^/]+\/task-\d+\.log)|terminal-output\/out-\d+-\d+-[0-9a-f]+\.log|blocked-scripts\/blocked-\d+-[0-9a-f]{8}\.sh|pruned\/.+_\d{8}T\d{6}Z_.+\.(txt|json))$/,
    // tools/results.py: a result it put aside, by the id of the tool call. Its own stand-ins, and the ids the models' servers give; one it had to change ends in a hash.
    /^(spillover|(scratch|terminal)\/hermes-results)\/(tool_result|budget_\d+|call(_\d+)*|call_(?=[a-z]*\d)[a-z0-9]{8}|call_([0-9a-f]{12,}|[\w-]{20,})|(toolu|tooluse|fc)_[\w-]{16,}|chatcmpl-tool-[0-9a-f]+|function-call-\d+|(?=[a-zA-Z]*\d)[A-Za-z0-9]{32}|(?=\w*\d)(?=\w*[a-z])(?=\w*[A-Z])(?!\w*[a-z]{4})[A-Za-z0-9]{9}|[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}|[\w.-]+_[0-9a-f]{12})(_part\d+)?\.txt$/,
    // What a program downloads, by its own layout: the tools' modules, pm/packages.py, pm/paths.py.
    /^(browser\/chromium-records\/(\.holders\.lock|[0-9a-f]{16}-\d+[\w.-]*)|browser-use\/lightpanda\/(http-cache\/.+|[\w-]+\.(json|log))|pet-gen\/[0-9a-f]{12}\/(draft-\d+|reference)\.(png|jpe?g|webp|gif)|connectors\/[0-9a-f]{16}\/[0-9a-f]{16}\/[\w-]+\.json|project_skill_scans\/[0-9a-f]{16,64}-[\w.-]+\.json|mcp-npx\/[0-9a-f]{16}\/package(-lock)?\.json|plugin_host\/model-providers\/[\w.-]+-[0-9a-f]{12}\.json)$/,
    /^(piper-voices\/[\w-]+\.onnx(\.json)?|whisper\.cpp\/ggml-[\w.-]+\.bin[\w.-]*|wakewords\/sherpa-onnx-kws-[^/]+(\/.+)?|partials\/[0-9a-f]{32,64}[\w.-]*|uv\/(archive-v\d+\/[\w-]{18,24}\/.+|(wheels|simple|sdists|builds|git|interpreter|environments|binaries|flat-index)-v\d+\/.+|CACHEDIR\.TAG|\.gitignore|\.lock)|pnpm\/(store|cache|state)\/(v\d+|dlx|metadata[\w.-]*|pnpm-state\.json)(\/.+)?)$/,
    // The TMPDIR of its commands (hermes_constants.py `get_scratch_dir`, terminal_backends/local.py): its own temporary files, and folders and files with a name a program was given by chance.
    /^(scratch|terminal)\/(\.last_prune|shot\.png|hermes-(snap|cwd)-[0-9a-f]{12}\.(sh|txt)|hermes_bg_proc_[0-9a-f]+\.(log|exit)|hermes(-relay)?-dm-[\w-]+\.txt|hermes-bu-owntab-[\w-]+|hermes_voice\/(tts|tts_reply|recording|ack)_[0-9a-f_]+\.\w+|hermes_rpc\/(req|res)_\d+(\.tmp)?|uv-[0-9a-f]{16}\.lock|node-compile-cache\/.+|tmp(?=[a-z]*[0-9_])[a-z0-9_]{8}([./].*)?|tmp\.(?=[A-Za-z]*\d)\w{10}(\/.+)?|npm-\d+-[0-9a-f]+(\/.+)?|go-build\d+\/.+|\.(org\.chromium|com\.google)\..+)$/,
    /^(scratch|terminal)\/(hermes[-_](kernel|save|prompt|shrink|sudo|kws|dist_[a-z]+|buzz-media|caf|checkpoint|cmd-stt-[\w-]+|completion|custody|iron-signature|local-stt|npm-cache|plugin-[a-z]+|profile-export|proxy-ca|pty-active|reply|room-input|silk|skills-safe|ssh-bulk|stt(-split|-trim)?|syntax-check|sync-push|tg-(cover|flood)|validate)|pdf_attach|voice_transcode|vc_listen|relay_media|skill_batch|pip-[a-z-]+|matplotlib)[-_.](?=[A-Za-z]*[0-9_])\w{8,10}([./].*)?$/,
  ],
  // Sign-ins, sessions and conversations, in the folders of {@link SIGN_IN_FOLDERS}: hermes_cli/home_data_layout.py `CREDENTIAL_STORE_DIRS`.
  auth: [/^google_oauth\.json$/],
  sessions: [new RegExp(`^(sessions\\.json|(session_)?${SID}\\.jsonl?|request_dump_.+_\\d{8}_\\d{6}_\\d+\\.json|saved\\/hermes_conversation_\\d{8}_\\d{6}\\.json)$`)],
  a2a_conversations: [/^[\w-]+\.jsonl$/],
  "state-snapshots": [/^\.?\d{8}-\d{6}[^/]*\/(manifest\.json|config\.yaml|\.env|((state|projects|response_store|memory_store|verification_evidence|kanban)|cron\/executions|gateway\/discord_message_recovery)\.db(-(journal|wal|shm))?|(auth|cron\/jobs|gateway_state|channel_directory|channel_aliases|processes|feishu_comment_pairing)\.json|(platforms\/)?pairing\/[\w-]+\.json)$/],
  "mcp-tokens": [/^[^/]+\.(json(\.bak)?|cimd-off)$/],
  vault: [/^vault\.(json\.enc|key|keyref)$/],
  // gateway/pairing.py; plugins/platforms/matrix, whatsapp (its bridge's session store) and whatsapp_cloud.
  pairing: [/^([\w-]+-(pending|approved)|_rate_limits|_declined)\.json$/],
  matrix: [/^store\/(crypto\.db(-(journal|wal|shm))?|crypto_store\.pickle|sync_token\.json)$/],
  whatsapp: [
    /^(bridge_port|bridge\.log(\.1)?)$/,
    /^session\/((creds|pre-key-\d+|(session|sender-key(-memory)?|lid-mapping|device-list|identity-key|tctoken)-\d[\w.@:+-]*|app-state-sync-(key|version)-[\w.=+-]+)\.json|bridge\.env-fingerprint|\.bridge-token)$/,
  ],
  whatsapp_cloud: [/^media\/\d+\.\w+$/],
  weixin: [/^accounts\/[^/]+\.json$/],
  // agent/proxy_sources/iron_proxy.py, hermes_cli/proxy_cli.py; hermes_cli/gateway_migrate_backends_*.py; hermes_cli/windows_ssh_runtime.py; plugins/platforms/google_chat/oauth.py.
  proxy: [/^(proxy\.yaml|mappings\.json(\.rotated-\d{8}T\d{6})?|(iron-proxy|audit)\.log|ca\.(crt|key)|management\.token|iron-proxy\.nonce)$/],
  backend_migration: [/^((config\.yaml|env)\.bak|launcher-(argv|env)\.json|detach(-ack-[\w-]+|ed-refused)\.json|run\.lock|legacy-[\w@.-]+\.service|[\w@.-]+\.\d+\.migrate)$/],
  "desktop-ssh": [/^[0-9a-f]{32}\/([0-9a-f]{16}\.(token|log)|backend\.lock\.json)$/],
  google_chat_user_tokens: [/^[^/]+\.json$/],
  google_chat_user_oauth_pending: [/^[^/]+\.json$/],
  // bots/desktop/runtime.py, lease.py, install.py, sandbox_host.py: the screen of a bot; its settings are Xfce's; its browser's profile is {@link isChromeFile}'s.
  "bot-desktop": [/^(launcher\.log|env(\.tmp)?|display|activity|Xauthority|idle-watch\.out|(sandbox|lease)\.json|(start|install|lease)\.lock)$/, /^xdg\/(\.cache\/.+|user-dirs\.(dirs|locale)|mimeapps\.list|(xfce4|autostart|menus|dconf|gtk-\d\.0|Thunar|pulse|\.local-share(?!\/Trash))\/([^/]+\/)*(user|bookmarks|cookie|[^/]+\.(xml|rc|desktop|ini|scm|conf|xbel|menu|list|tdb)))$/],
}));
/** Folders that hold sign-ins, sessions or a browser's profile (hermes_cli/profiles.py `PROFILE_CREDENTIAL_PATHS`): nothing in them is ever put aside. */
const SIGN_IN_FOLDERS = new Set([
  "auth", "sessions", "session-exports", "a2a_conversations", "state-snapshots", "mcp-tokens", "vault", "pairing", "platforms", "matrix",
  "whatsapp", "whatsapp_cloud", "weixin", "proxy", "backend_migration", "desktop-ssh", "google_chat_user_tokens", "google_chat_user_oauth_pending",
  "bot-desktop", "browser-profile", "browser-profiles", "browser_profiles", "browser_auth", "chrome-debug", "webapp",
]);
/** Is this path in one of {@link SIGN_IN_FOLDERS}, among the settings in a home of its tools, or in a profile the browser tool makes for one use (browser/launcher.py)? */
const inSignIns = (rel: string) => SIGN_IN_FOLDERS.has(rel.split("/")[0]) || /^cache\/browser(\/|$)/.test(rel) || HOME_SETTINGS_RE.test(sandboxHome(rel));
/** terminal_backends/docker.py: a sandbox's home is one as {@link HOME_FILES}' is; the rest of a sandbox is the role's. */
const sandboxHome = (rel: string) => rel.replace(/^sandboxes\/[^/]+\/[^/]+\/home\//, "home/");
/** In these a name is a server's, an account's or a chat's, so any: a record is Hermes' own by the keys the writing module always gives it, one of these sets. */
const HERMES_RECORDS = new Map([
  // tools/mcp/auth/storage.py: tokens, client, server.
  ["mcp-tokens", [["access_token", "token_type"], ["client_id", "redirect_uris"], ["issuer", "authorization_endpoint"]]],
  // gateway/pairing.py: by user, or by code.
  ["pairing", [["user_name", "approved_at"], ["hash", "salt", "created_at"]]],
  ["weixin", [["token", "base_url"]]],
  // plugins/platforms/google_chat/oauth.py, a2a/protocol.py.
  ["google_chat_user_tokens", [["refresh_token", "token_uri"]]],
  ["google_chat_user_oauth_pending", [["state", "code_verifier", "redirect_uri"]]],
  ["a2a_conversations", [["ts", "role", "text", "task_id"]]],
  // approval/write_approval.py; only for an id that could be a date.
  ["pending", [["subsystem", "origin", "payload"]]],
]);

/** Is the JSON in `file`, or the first line of it, a record with one of these sets of keys, or a table or list of such? Nothing in it is nothing to keep. */
async function isRecordOf(file: string, sets: string[][]): Promise<boolean> {
  const text = (await fsp.readFile(file, "utf-8")).trim();
  if (text === "") return true;
  const has = (value: unknown) => isRecord(value) && sets.some((keys) => keys.every((key) => key in value));
  for (const json of [text, text.split("\n", 1)[0]]) {
    try {
      const value: unknown = JSON.parse(json);
      return has(value) || ((isRecord(value) || Array.isArray(value)) && Object.values(value).every(has));
    } catch {
      // A log has a record in each line.
    }
  }
  return false;
}

/** Where a browser has its profile (`--user-data-dir`): hermes_cli/browser_connect.py, browser/desktop_profile.py, browser/launcher.py. */
const CHROME_ROOT_RE = /^(?:(?:browser-profile|browser-profiles|browser_profiles|cache\/browser\/chromium)\/[^/]+|home\/\.(?:config|cache)\/(?:google-chrome|chromium)|bot-desktop\/browser-profile|chrome-debug)\/(.+)$/;
/** Its files with no ending at the top of a profile, and of an extension's storage in it. */
const CHROME_NAMES = String.raw`(Account Web Data|AccountBookmarks|Affiliation Database|BookmarkMergedSurfaceOrdering|Bookmarks|BrowsingTopicsState|Consent To Send Stats|Cookies|CrashpadMetrics|DIPS|DevToolsActivePort|DownloadMetadata|EncryptedBookmarks\d*|Extension Cookies|Favicons|First Run|History|LOCK|LOG|Last Browser|Last Version|Local State|Login Data|Login Data For Account|Network Action Predictor|Network Persistent State|Preferences|PreferredApps|QuotaManager|README|Reporting and NEL|SCT Auditing Pending Reports|Safe Browsing Cookies|Secure Preferences|ServerCertificate|SharedStorage|Shortcuts|Top Sites|TransportSecurity|Trust Tokens|Variations|VariationsSafeSeedV2|VariationsSeedV2|Visited Links|Web Data)(-(journal|wal|shm))?(\.(bak|bad|old|tmp))?`;
/** Its folder of a store: a name of words, or one of these. */
const CHROME_STORE = String.raw`([A-Z][^/]*|blob_storage|databases|[a-z_]+_db|[a-z]+_crx_cache|optimization_guide_\w+|segmentation_platform)\/([^/]+\/)*`;
/** Any other name with no ending it may give: its own unless there is text in the file, for its own texts are in {@link CHROME_NAMES}. */
const CHROME_UNENDED_RE = new RegExp(`^(${CHROME_STORE})?(?=[^/]*[A-Z0-9])[^./]+$`);
/** What Chrome puts in it, by the layout Chrome 159 left. */
const CHROME_FILES = [
  // Beside each other: its databases, settings and markers.
  new RegExp(`^(Storage\\/([^/]+\\/)*)?${CHROME_NAMES}$`),
  /^((declarative_performance_observer|first_party_sets|heavy_ad_intervention_opt_out)\.db(-(journal|wal|shm))?|[\w-]+\.pma|[0-9a-f-]{36}\.tmp|passkey_enclave_state|trusted_vault\.pb|chrome_shutdown_ms\.txt|Custom Dictionary\.txt(\.backup)?|Google Profile Picture\.png)$/,
  // Its stores: numbered or coded files with no ending, or with one of its own.
  new RegExp(String.raw`^${CHROME_STORE}(CURRENT|LOCK|LOG|MANIFEST-\d+|data_\d+|f_[0-9a-f]{6}|\d+|[0-9a-f]{8,}(_[0-9a-z]+)?|[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}|(Session|Tabs)_\d+|(the-real-|temp-)?index|([a-z]+_)*db(-(journal|wal|shm))?|latest-component-updated-widevine-cdm|\d{6}\.(log|ldb)|LOG\.old|(cache|Databases|declarative_performance_observer)\.db(-(journal|wal|shm))?|[^/]+\.(pb|binarypb|tflite|bdic|hyb|journal|baj|baf|dmp|pma|tmp)|[A-Z]\w+\.(bin|store(\.\w+)?))$`),
  /^([a-z]+_crx_cache\/metadata\.json|optimization_guide_model_store\/\d+\/[0-9A-F]+\/[0-9A-F]+\/.+|([^/]+\/)*CacheStorage\/([0-9a-f]{40}\/)?index\.txt|NativeMessagingHosts\/\w+(\.\w+){2,}\.json|Avatars\/avatar_\w+\.png|Web Applications\/([^/]+\/)*Icons[^/]*\/[^/]+\.png)$/,
  // The components it downloads, by version, and its extensions: programs, with files of any kind.
  /^((ActorSafetyLists|AmountExtractionHeuristicRegexes|AutofillStates|CaptchaProviders|CertificateRevocation|CookieReadinessList|Crowd Deny|FileTypePolicies|FirstPartySetsPreloaded|hyphen-data|IwaKeyDistribution|MaskedDomainListPreloaded|MEIPreload|OnDeviceHeadSuggestModel|OpenCookieDatabase|OptGuide\w+|OptGuidePredictionModels\/\w+|OptimizationGuideModelsManifest|OptimizationHints|OriginTrials|PKIMetadata|PlusAddressBlocklist|PrivacySandboxAttestationsPreloaded|ProbabilisticRevealTokenRegistry|RecoveryImproved|SafetyTips|SODA|SODALanguagePacks\/[\w-]+|SSLErrorAssistant|Subresource Filter\/Unindexed Rules|TpcdMetadata|TranslateKit(\/\w+)?|TrustTokenKeyCommitments|WasmTtsEngine|WidevineCdm|ZxcvbnData|screen_ai)|Extensions\/[a-p]{32})\/\d[\d._]*\/.+$/,
  /^[A-Z][^/]*\/([^/]+\/)?\d[\d._]*\/(manifest\.fingerprint|_metadata\/verified_contents\.json|LICENSE(\.txt)?)$/,
  // What it adds in use, seen in profiles of months: a file it was still writing when it was stopped, quota marks, a site's blobs, crash reports.
  /^([^/]+\/)*\.(com\.google\.Chrome|org\.chromium\.Chromium)(\.[A-Z][\w ]*)?\.\w{6}$/,
  /^(File System\/\d+\/[tp]\/\.usage|WebStorage\/\d+\/FileSystem\/[tp]\/\.usage|IndexedDB\/[^/]+\.indexeddb\.blob\/[0-9a-f]+\/[0-9a-f]{2}\/[0-9a-f]+|DNR Extension Rules\/[a-p]{32}\/rules\.(json|fbs)|Web Applications\/Manifest Resources\/[a-p]{32}\/Shortcuts Menu Icons\/(Monochrome\/)?\d+\/\d+\.png|Crash Reports\/(settings\.dat|(new|pending|completed)\/[0-9a-f-]{36}\.meta)|CdmStorage\.db(-journal)?|Search Logos\/((dark_)?logo|metadata)|engine_allowlist\.bf|feedv\d+\/streamdb\/(LOCK|LOG(\.old)?|CURRENT|MANIFEST-\d+|\d{6}\.(log|ldb)))$/,
];

/** Is `file`, at `rel` in a browser's profile, one of the browser's own? */
async function isChromeFile(file: string, rel: string): Promise<boolean> {
  const inner = rel.replace(/^(Default|Profile \d+|Guest Profile|System Profile)\//, "");
  if (CHROME_FILES.some((re) => re.test(inner))) return true;
  // A component that is not listed: by the key every manifest of Chrome's has.
  if (/^[A-Z][^/]*\/([^/]+\/)?\d[\d._]*\/manifest\.json$/.test(inner)) return isRecordOf(file, [["manifest_version"]]);
  if (!CHROME_UNENDED_RE.test(inner)) return false;
  const handle = await fsp.open(file, "r");
  const { buffer, bytesRead } = await handle.read(Buffer.alloc(4096), 0, 4096, 0).finally(() => handle.close());
  const head = buffer.subarray(0, bytesRead);
  // An office file, a PDF or a picture that lost its ending is not Chrome's either.
  return bytesRead === 0 || (head.includes(0) && !/^(PK\x03\x04|%PDF|\xd0\xcf|\x89PNG|\xff\xd8\xff)/.test(head.toString("latin1")));
}

/**
 * The hidden files Hermes keeps at the top of a profile, by the names the pinned version writes; any other is the
 * role's or the owner's (`.git/`, `.github/`, `.gitignore`). Its sign-ins: hermes_cli/home_data_layout.py
 * `HOME_ENV_FILES` (hermes_cli/config.py `_write_env_lines` and profiles.py `_STORE_COPY_RE` for their copies),
 * agent/anthropic_credentials.py, gateway/hosted_room_peer.py. Its marks and histories: gateway/run*.py, status.py,
 * slash_commands.py, drain_control.py, chat_mute.py, restart_notice.py; hermes_cli/config.py, prune_advisor.py,
 * update_cmd_git.py, backup_keep_host.py, data_cleanup.py; agent/prompt_builder.py. And the marker of ours.
 */
const HERMES_HIDDEN_RE = new RegExp(`^\\.(${[
  String.raw`env(\.bak([-.][\dtz.-]+)?|_\w{8}\.tmp)?|op\.env|anthropic_oauth\.json(\.hermes-spent-rotations\.json)?|copilot_jwt\.json|room-link-grant-secret`,
  String.raw`hermes_history|skills_prompt_snapshot\.json|no-bundled-skills|install_method|container-mode|managed|chat_mutes\.json|clean_shutdown|drain_request\.json`,
  String.raw`gateway-(launchd-unsupported|planned-stop\.json|takeover\.json)|restart_(failure_counts|(last_processed|notify|pending)\.json)|multiplex_opt_out_rewritten`,
  String.raw`update_(check|exit_code|output\.txt|pending(\.claimed)?\.json|prompt\.json|response)|skip_upstream_prompt|hermes-(update-in-progress|data-removed|owner-handback)|hermes-runtime\/.+`,
  String.raw`auto_prune_(estimate|prompt)\.json|codex_gpt55_autoraise_notice|scratch_tip_shown|config\.yaml\.keep-host|keep-host-profiles\.json|SOUL\.md\.\w{8}\.seed`,
  // tools/skill_ledger.py: what a skill was before a change.
  String.raw`curator_backups\/blobs\/(\.tmp-[0-9a-f]{8}-)?[0-9a-f]{64}`,
  String.raw`clawbox-role\.json(\.tmp-.+)?`,
].join("|")})$`, "i");

async function isLock(file: string): Promise<boolean> {
  // One read of one open file: a longer one is no lock.
  const handle = await fsp.open(file, "r");
  const { buffer, bytesRead } = await handle.read(Buffer.alloc(4097), 0, 4097, 0).finally(() => handle.close());
  return bytesRead <= 4096 && HERMES_LOCK_TEXT_RE.test(buffer.toString("utf-8", 0, bytesRead));
}

/** Is `rel`, a file or a `folder` in the role's profile `home`, Hermes' own rather than one the role or the owner made? A folder: with all it holds. */
async function isHermesState(home: string, rel: string, folder: boolean): Promise<boolean> {
  if (folder) return PROGRAM_FOLDERS.some(([re, left]) => re.test(rel) && fs.existsSync(path.join(home, rel, left)));
  if (PYC_RE.test(rel) || HERMES_HIDDEN_RE.test(rel) || HERMES_LOCKS_RE.test(rel)) return true;
  // The role works in its home and writes its skills: a lock there is only one that is listed, or an empty one among a tool's settings.
  const inWork = /^(home|skills)\//.test(sandboxHome(rel));
  if (HERMES_LOCK_RE.test(path.basename(rel)) && (inWork ? inSignIns(rel) && (await fsp.lstat(path.join(home, rel))).size === 0 : await isLock(path.join(home, rel)))) return true;
  if (!rel.includes("/")) return HERMES_STATE.has(rel) || HERMES_TOP_LOCK_RE.test(rel) || HERMES_STATE_RES.some((re) => re.test(rel));
  // Some it has in two places, an older version's too: `audio_cache/` is `cache/audio/`, `platforms/pairing/` is `pairing/` (hermes_constants.py `get_hermes_dir`).
  const [top, ...rest] = sandboxHome(rel)
    .replace(/^document_cache\//, "cache/documents/")
    .replace(/^(audio|web|delegation|computer_use)_cache\//, "cache/$1/")
    .replace(/^platforms\/(?=(pairing|matrix|whatsapp|whatsapp_cloud)\/)/, "")
    .split("/");
  const at = rest.join("/");
  // tools/skills_hub_github.py `_tap_cache_key`: named after any repository and folder, so by what every entry of such a list has.
  if (/^skills\/\.hub\/index-cache\/[\w.-]+_[\w.-]+_[\w.-]*\.json$/.test(rel) && !HERMES_FILES.get(top)?.some((re) => re.test(at))) {
    return isRecordOf(path.join(home, rel), [["name", "source", "identifier", "trust_level"]]);
  }
  const inModules = /^(?:lsp|photon\/sidecar|cache\/mcp-npx\/[0-9a-f]{16})\/node_modules\/(.+)$/.exec(rel)?.[1];
  if (inModules) return NODE_MODULES_OWN_RE.test(inModules);
  if (!HERMES_FILES.get(top)?.some((re) => re.test(at))) {
    const inChrome = CHROME_ROOT_RE.exec(rel)?.[1];
    return inChrome !== undefined && isChromeFile(path.join(home, rel), inChrome);
  }
  const known = /^_(rate_limits|declined)\.json$|\.cimd-off$|^(memory|skills)\/\d*[a-f]/.test(at);
  const sets = known ? undefined : HERMES_RECORDS.get(top);
  return !sets || isRecordOf(path.join(home, rel), sets);
}

/** What Python compiled a program to, beside it. */
const PYC_RE = /(^|\/)__pycache__\/[^/]+\.pyc(\.\d+)?$/;

/** Where pip and uv put packages in a home, and the programs of them. */
const PYTHON_RE = new RegExp(String.raw`^(${TOOL_HOME}(?:cache\/uv|local\/(?:lib|bin|share\/uv)))\/`);

/**
 * Whether a file is one of a Python package pip or uv put in a home: every package comes with the list of its files
 * (`<name>.dist-info/RECORD`), and a file no list there names is not a package's, wherever it is.
 */
function pythonPackages(home: string): (rel: string) => Promise<boolean> {
  const lists = new Map<string, Promise<Set<string>>>();
  const read = async (dir: string) => {
    const files = new Set<string>();
    for (const at of await fsp.readdir(path.join(home, dir), { recursive: true }).catch(() => [])) {
      if (!at.endsWith(`.dist-info${path.sep}RECORD`)) continue;
      const packages = path.join(dir, at, "..", "..");
      for (const line of (await fsp.readFile(path.join(home, dir, at), "utf-8")).split(/\r?\n/)) {
        // A path with a comma in it is in quotes, with its own quotes doubled.
        const file = /^"((?:[^"]|"")+)"/.exec(line)?.[1].replaceAll('""', '"') ?? line.split(",", 1)[0];
        if (file) files.add(path.join(packages, file));
      }
      for (const file of ["RECORD", "INSTALLER", "REQUESTED", "direct_url.json", "uv_cache.json", "uv_build.json"]) files.add(path.join(dir, at, "..", file));
    }
    return files;
  };
  return async (rel) => {
    // A program of a package is in `.local/bin`, the list with it in `.local/lib`.
    const dir = PYTHON_RE.exec(rel)?.[1].replace(/local\/bin$/, "local/lib");
    if (!dir) return false;
    if (!lists.has(dir)) lists.set(dir, read(dir));
    return (await lists.get(dir)!).has(rel);
  };
}

/**
 * Whether a folder under `skills/` is a skill Hermes itself put there, unchanged:
 * its hash is one `skills/.bundled_manifest` records (`<name>:<md5>`, computed as
 * the pinned tools/skills_sync.py `dir_hash` does). A changed one is the role's.
 * And whether a category's DESCRIPTION.md is the text Hermes ships for it, as its
 * program in `agentDir` has it; where that ships none, the file is as any other there.
 */
async function bundledSkills(home: string, agentDir: string): Promise<(rel: string) => Promise<boolean>> {
  const manifest = await fsp.readFile(path.join(home, "skills", ".bundled_manifest"), "utf-8").catch(() => "");
  const hashes = new Set(manifest.split("\n").map((l) => l.slice(l.indexOf(":") + 1).trim()).filter((h) => /^[0-9a-f]{32}$/.test(h)));
  return async (rel) => {
    const category = /^skills\/([^/.][^/]*)\/DESCRIPTION\.md$/.exec(rel)?.[1];
    if (category) {
      const [shipped, here] = await Promise.all([agentDir, home].map((dir) => fsp.readFile(path.join(dir, rel)).catch(() => null)));
      return shipped !== null && here !== null && here.equals(shipped);
    }
    const dir = path.join(home, rel);
    if (hashes.size === 0 || !rel.startsWith("skills/") || !fs.existsSync(path.join(dir, "SKILL.md"))) return false;
    const files = (await fsp.readdir(dir, { recursive: true, withFileTypes: true }))
      .filter((e) => e.isFile())
      .map((e) => path.relative(dir, path.join(e.parentPath, e.name)).split(path.sep))
      .filter((parts) => !PYC_RE.test(parts.join("/")))
      .sort((a, b) => {
        const at = a.findIndex((part, i) => part !== b[i]);
        return b[at] === undefined || a[at] > b[at] ? 1 : -1;
      });
    const hash = createHash("md5");
    for (const parts of files) {
      hash.update(parts.join("/"));
      for await (const chunk of fs.createReadStream(path.join(dir, ...parts))) hash.update(chunk as Buffer);
    }
    return hashes.has(hash.digest("hex"));
  };
}

/** Thrown when the profile folder is there and is not this role's: nothing is written into it. */
export class RoleProfileConflictError extends Error {
  constructor(profile: string) {
    super(`The Hermes profile ${profile} exists and was not made for this role.`);
    this.name = "RoleProfileConflictError";
  }
}

/**
 * Is nothing of anyone's at a role's profile path: no folder, an empty one, or
 * only a marker write that never finished (an install cut short before its marker)?
 */
export async function roleProfileUnclaimed(id: string, root: string = hermesHome()): Promise<boolean> {
  const paths = roleHermesProfilePaths(id, root);
  if (!paths) return false;
  if (!fs.existsSync(paths.home)) return true;
  const names = await fsp.readdir(paths.home).catch(() => null);
  return names?.every((name) => name.startsWith(`${ROLE_MARKER_FILE}.tmp-`)) ?? false;
}

/**
 * Install (or re-install) a role's profile. `skills` are the role's Hermes
 * skills the box has (presentRoleSkills). Throws when it could not.
 * `afterRemoval`: the role is recorded as being removed (or a refresh of it was
 * cut short), so the dashboard may still hold files that are gone and would
 * refuse the new ones: it is let go of first, as the removal would have done —
 * `RoleNotLiveError` while that restart is not confirmed.
 */
export async function installRoleOnHermes(
  role: AgentRole,
  needs: AgentRoleNeeds,
  skills: readonly string[],
  root: string = hermesHome(),
  afterRemoval = false,
): Promise<RoleHermesProfile> {
  const paths = roleHermesProfilePaths(role.id, root);
  if (!paths) throw new Error(`Not an agent role id: ${JSON.stringify(role.id)}`);
  if ((await readMarker(paths.home))?.roleId !== role.id && !(await roleProfileUnclaimed(role.id, root))) {
    throw new RoleProfileConflictError(paths.profile);
  }
  if (afterRemoval) await letGoOfProfile(paths.profile, await dashboardHoldsProfile(paths.home).catch(() => false));
  await fsp.mkdir(paths.home, { recursive: true, mode: 0o700 });
  await fsp.chmod(paths.home, 0o700).catch(() => undefined);
  const { setAsideChanged } = await import("@/lib/agent-role-files");
  await setAsideChanged(path.join(paths.home, "SOUL.md"), (await readMarker(paths.home))?.files?.["SOUL.md"]);
  // The marker first: an install cut short is still one the uninstall can take back.
  const soul = roleHermesSoul(role, needs);
  await writeMarker(paths.home, {
    roleId: role.id,
    agentId: paths.profile,
    version: role.version,
    files: { "SOUL.md": createHash("sha256").update(soul).digest("hex") },
  });
  await fsp.mkdir(path.join(paths.home, "memories"), { recursive: true, mode: 0o700 });

  let owner: unknown = {};
  try {
    owner = yaml.load(await fsp.readFile(path.join(root, "config.yaml"), "utf-8"));
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") throw err;
  }
  await writeIfChanged(
    path.join(paths.home, "config.yaml"),
    `# Written by ClawBox for the agent role ${role.id} (src/lib/agent-roles-hermes.ts).\n# The owner's config with gateway.standalone; rewritten from it on every install.\n${yaml.dump(roleHermesConfig(owner), { noRefs: true, lineWidth: -1 })}`,
  );
  await linkTo(path.join(paths.home, ".env"), path.join(root, ".env"));
  await linkTo(path.join(paths.home, "auth.json"), path.join(root, "auth.json"));
  await writeIfChanged(path.join(paths.home, "SOUL.md"), soul);

  const dirs = await ownerSkillDirs(root);
  const wantedSkills = new Map<string, string>();
  for (const name of skills) {
    const safe = safeRoleSkillName(name);
    const dir = safe ? dirs.get(safe) : undefined;
    if (safe && dir) wantedSkills.set(safe, dir);
    else console.error(`[agent-roles] ${paths.profile}: no skill folder ${JSON.stringify(name)} under ${path.join(root, "skills")}; not linked`);
  }
  await syncLinks(path.join(paths.home, "skills"), wantedSkills);

  const wantedPlugins = new Map<string, string>();
  for (const name of enabledPluginNames(owner)) {
    const target = path.join(root, "plugins", name);
    if (fs.existsSync(target)) wantedPlugins.set(name, target);
  }
  await syncLinks(path.join(paths.home, "plugins"), wantedPlugins);
  console.log(`[agent-roles] installed ${paths.profile} on Hermes (${wantedSkills.size} skill(s), ${wantedPlugins.size} plugin(s) linked)`);
  return paths;
}

/** A role's profile when it is installed (the folder is there and its marker names the role), else null. */
export async function installedRoleHermesProfile(id: string, root: string = hermesHome()): Promise<RoleHermesProfile | null> {
  const paths = roleHermesProfilePaths(id, root);
  if (!paths) return null;
  const marker = await readMarker(paths.home);
  return marker && marker.roleId === safeRoleId(id) && marker.agentId === paths.profile ? paths : null;
}

/** A role's Hermes install, read, proven and held for one request (TASK-3711). */
export interface AdmittedRole extends RoleHermesProfile {
  /** The install's identity (its record's `installedAt`): what a role tab's reset and Stop must name. */
  install: number;
  /** Gives the hold back, once however often it is called. */
  release: () => void;
}

/**
 * Admit one request of a role's chat on Hermes: the role's record and profile
 * are read and proven, and its install held (`holdRoleTurn`), in one section of
 * the role lock — so no install or uninstall falls between them, and none runs
 * until the caller `release`s: they answer 409 `role_busy`. Null when the role
 * is not installed on Hermes (or is being removed).
 */
export async function admitRoleOnHermes(id: string): Promise<AdmittedRole | null> {
  return withRoleLock(async () => {
    const record = await installedRoleRecord(id, "hermes");
    const paths = record ? await installedRoleHermesProfile(id) : null;
    return record && paths ? { ...paths, install: record.installedAt, release: holdRoleTurn(id) } : null;
  });
}

/**
 * Does the running Hermes dashboard hold a file in `home`? Its main process and
 * that process's children, read from /proc (the dashboard runs as the box's own
 * account, so its descriptors are readable). False whenever it cannot be told.
 */
export async function dashboardHoldsProfile(home: string): Promise<boolean> {
  const { hermesDashboardMainPid } = await import("@/lib/hermes-dashboard-control");
  const main = await hermesDashboardMainPid().catch(() => null);
  if (!main?.pid) return false;
  const pids = [main.pid];
  try {
    for (const tid of await fsp.readdir(`/proc/${main.pid}/task`)) {
      const children = await fsp.readFile(`/proc/${main.pid}/task/${tid}/children`, "utf-8").catch(() => "");
      for (const pid of children.split(/\s+/)) if (/^\d+$/.test(pid)) pids.push(Number(pid));
    }
  } catch {
    // No children list here: the main process alone.
  }
  const prefix = `${home}${path.sep}`;
  for (const pid of pids) {
    let fds: string[];
    try {
      fds = await fsp.readdir(`/proc/${pid}/fd`);
    } catch {
      continue;
    }
    for (const fd of fds) {
      const target = await fsp.readlink(`/proc/${pid}/fd/${fd}`).catch(() => "");
      if (target.startsWith(prefix)) return true;
    }
  }
  return false;
}

/** Unlink every link directly in `dir` (never what it points at; a `dir` that is a link itself is not looked into). */
async function unlinkLinksIn(dir: string): Promise<void> {
  let entries: fs.Dirent[];
  try {
    if (!(await fsp.lstat(dir)).isDirectory()) return;
    entries = await fsp.readdir(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) if (entry.isSymbolicLink()) await fsp.unlink(path.join(dir, entry.name));
}

/** A scheduled job of the role is running: nothing was removed, and the uninstall can be asked again. */
export class RoleJobRunningError extends Error {
  constructor(profile: string) {
    super(`A scheduled job of ${profile} is running.`);
    this.name = "RoleJobRunningError";
  }
}

/** The role's scheduled jobs could not be read or removed: nothing else was removed, and the uninstall can be asked again. */
export class RoleJobsNotReadError extends Error {
  constructor(profile: string, cause: unknown) {
    super(`The scheduled jobs of ${profile} could not be read or removed: ${cause instanceof Error ? cause.message : cause}`);
    this.name = "RoleJobsNotReadError";
  }
}

/** Hermes' own bound for the claim of a run, which it renews every minute (cron/constants.py `FIRE_CLAIM_TTL_SECONDS`): an older one is a run that died. */
const JOB_CLAIM_MS = 300_000;

/** Is the role's `cron` folder a link? Then the jobs behind it are not the role's, and only the link goes. */
const cronIsLink = async (home: string): Promise<boolean> =>
  (await fsp.lstat(path.join(home, "cron")).catch(() => null))?.isSymbolicLink() ?? false;

/**
 * The role's scheduled jobs as `cron/jobs.json` has them now, "" for none.
 * Hermes' gateway runs every profile's, with no turn of the role's chat, and
 * marks each run there from before it starts until its output is written
 * (cron/jobs.py `claim_job_for_fire`, `mark_job_run`): throws while one runs.
 * Read as latin1, which keeps every byte, for {@link withdrawJobs}.
 */
async function idleJobs({ profile, home }: RoleHermesProfile): Promise<string> {
  if (await cronIsLink(home)) return "";
  const text = await fsp.readFile(path.join(home, "cron", "jobs.json"), "latin1").catch((err: unknown) => {
    if (["ENOENT", "ENOTDIR"].includes((err as NodeJS.ErrnoException)?.code ?? "")) return "";
    throw new RoleJobsNotReadError(profile, err);
  });
  let jobs: unknown;
  try {
    jobs = JSON.parse(text);
  } catch {
    return text;
  }
  if (isRecord(jobs)) jobs = jobs.jobs;
  for (const job of Array.isArray(jobs) ? jobs : []) {
    const at = isRecord(job) && isRecord(job.fire_claim) ? Date.parse(String(job.fire_claim.at)) : NaN;
    if (Date.now() - at < JOB_CLAIM_MS) throw new RoleJobRunningError(profile);
  }
  return text;
}

/**
 * Remove `cron/jobs.json` when it is still `jobs`, so that no job starts any
 * more. Both under the lock Hermes marks a run's start and end with
 * (cron/jobs.py `_jobs_lock`), so no job can run unseen in between. False, with
 * nothing removed, when it changed.
 */
async function withdrawJobs({ profile, home }: RoleHermesProfile, jobs: string): Promise<boolean> {
  if (await cronIsLink(home)) return true;
  const file = path.join(home, "cron", "jobs.json");
  if (!jobs) return !fs.existsSync(file) || (await fsp.stat(file)).size === 0;
  const code = await new Promise<number | null>((resolve, reject) => {
    const child = spawn("flock", ["-w", "10", "-E", "75", path.join(home, "cron", ".jobs.lock"), "sh", "-c", 'cmp -s - "$1"; c=$?; [ $c = 0 ] && exec rm -f -- "$1"; exit $((c + 10))', "sh", file], { stdio: ["pipe", "ignore", "ignore"] });
    child.on("error", (err) => reject(new RoleJobsNotReadError(profile, err)));
    child.on("close", resolve);
    child.stdin.on("error", () => {}); // cmp stops reading at the first difference
    child.stdin.end(jobs, "latin1");
  });
  if (code === 75) throw new RoleJobRunningError(profile);
  if (code === 0 || code === 11 || !fs.existsSync(file)) return code === 0;
  throw new RoleJobsNotReadError(profile, `flock ended with ${code}`);
}

/**
 * Remove a role's profile: only when its marker names that role. The files the
 * role or the owner made in it are put aside first (`keepRoleFiles`; when they
 * cannot be, or one of them that would be deleted is not `confirmed`, it throws
 * and nothing is removed). While a scheduled job of the role runs it throws too
 * ({@link RoleJobRunningError}): what the job writes would be deleted. The links
 * go next, each as a link, so nothing they point at is touched. Answers
 * whether the role's profile is gone: the folder its files are kept in, or true
 * when it had none, once it is removed or when nothing
 * is at its path; false when something is there that its marker (missing,
 * unreadable or another role's) does not prove is that role's — left as it is.
 * The one exception is an EMPTY folder: this removal takes the marker last, and
 * one cut short between the marker and the folder leaves exactly that, which
 * holds nothing of anyone's and is finished here. A folder that holds anything
 * is never removed without its marker.
 *
 * A dashboard that served the role keeps its profile's state.db open after the
 * folder is gone, and refuses that profile for good once a reinstall puts a new
 * state.db at the same path ("state.db was replaced underneath the gateway",
 * measured on a board): the role could not answer again until the dashboard
 * restarted. So when the dashboard held a file in the profile, it is restarted
 * (the shared bounce) once the profile's files are gone, before its marker goes.
 */
export async function uninstallRoleFromHermes(id: string, root: string = hermesHome(), confirmed: readonly string[] = []): Promise<boolean | string> {
  const paths = await installedRoleHermesProfile(id, root);
  if (!paths) {
    const at = roleHermesProfilePaths(id, root);
    if (!at) return false;
    // The dashboard may still hold what a removal cut short already deleted:
    // asked again, it is let go of here, as it would have been there.
    let held = false;
    try {
      const found = await fsp.lstat(at.home);
      if (!found.isDirectory() || (await fsp.readdir(at.home)).length > 0) return false;
      held = await dashboardHoldsProfile(at.home).catch(() => false);
      await fsp.rmdir(at.home);
      console.log(`[agent-roles] finished the removal of ${at.profile} from Hermes that was cut short`);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code !== "ENOENT" && code !== "ENOTDIR") return false;
      held = await dashboardHoldsProfile(at.home).catch(() => false);
    }
    await letGoOfProfile(at.profile, held);
    return true;
  }
  const held = await dashboardHoldsProfile(paths.home).catch(() => false);
  const bundled = await bundledSkills(paths.home, process.env.HERMES_AGENT_DIR || path.join(root, "hermes-agent"));
  const packaged = pythonPackages(paths.home);
  const { keepRoleFiles } = await import("@/lib/agent-role-files");
  let jobs: string;
  let kept: string | undefined;
  // Again when a job ran meanwhile: what it wrote came after the files were read.
  do {
    jobs = await idleJobs(paths);
    const marker = (await readMarker(paths.home))!;
    kept = await keepRoleFiles({
      id: marker.roleId,
      name: (await findAgentRole(marker.roleId))?.name ?? marker.roleId,
      home: paths.home,
      installed: marker.files ?? {},
      skip: async (rel, folder) => (await isHermesState(paths.home, rel, folder)) || (!folder && (await packaged(rel))) || (await bundled(rel)),
      signIns: inSignIns,
      confirmed,
      kept: marker.kept,
      note: (folder) => writeMarker(paths.home, { ...marker, kept: folder }),
    });
  } while (!(await withdrawJobs(paths, jobs)));
  await fsp.rm(path.join(paths.home, "cron"), { recursive: true, force: true });
  await unlinkLinksIn(path.join(paths.home, "skills"));
  await unlinkLinksIn(path.join(paths.home, "plugins"));
  await unlinkLinksIn(paths.home);
  // The marker last: a removal cut short keeps it, so the uninstall can be asked again.
  // After the restart: a dashboard that stops while it holds a stopped turn's
  // session writes that back into the folder, and it has to go too.
  for (const name of await fsp.readdir(paths.home)) {
    if (name !== ROLE_MARKER_FILE) await fsp.rm(path.join(paths.home, name), { recursive: true, force: true });
  }
  await letGoOfProfile(paths.profile, held);
  await fsp.rm(paths.home, { recursive: true, force: true });
  console.log(`[agent-roles] removed ${paths.profile} from Hermes`);
  return kept ?? true;
}

/**
 * Restart the dashboard (the shared bounce) when it held a file in the profile
 * whose files are gone now. The bounce never throws, so its answer is read: one
 * that is not confirmed is `RoleNotLiveError`, as on OpenClaw. The role stays
 * recorded as being removed, and asked again the removal looks at the dashboard anew.
 */
async function letGoOfProfile(profile: string, held: boolean): Promise<void> {
  if (!held) return;
  const { bounceHermesDashboardShared } = await import("@/lib/hermes-bounce-claim");
  const outcome = await bounceHermesDashboardShared(`agent role ${profile} uninstalled while the dashboard held its files`);
  if (outcome !== "restarted") {
    throw Object.assign(new Error(`${profile} is not removed yet: the Hermes dashboard held its files and did not confirm the restart (${outcome}).`), { name: "RoleNotLiveError" });
  }
  console.log(`[agent-roles] restarted the Hermes dashboard to let go of ${profile}`);
}
