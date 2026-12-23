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
 * holds a SKILL.md (a skill folder is a leaf), dot folders skipped, the first
 * of a name kept. Links are not followed. A folder that is there and cannot be
 * read throws: its skills would read as gone, and their links be removed.
 */
export async function ownerSkillDirs(root: string): Promise<Map<string, string>> {
  const found = new Map<string, string>();
  const walk = async (dir: string, depth: number): Promise<void> => {
    if (depth > SKILL_WALK_DEPTH) return;
    let entries: fs.Dirent[];
    try {
      entries = await fsp.readdir(dir, { withFileTypes: true });
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") throw err;
      return;
    }
    if (depth > 0 && entries.some((e) => e.isFile() && e.name === "SKILL.md")) {
      const name = path.basename(dir);
      if (!found.has(name)) found.set(name, dir);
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
 * What Hermes keeps for itself at the top of a profile, credentials and
 * sessions among it: the pinned version's own lists (hermes_cli/profiles.py
 * `PROFILE_CREDENTIAL_PATHS` and `DEFAULT_EXPORT_EXCLUDE_ROOT`,
 * hermes_cli/home_data_layout.py) and the state files its modules name.
 */
const HERMES_STATE = new Set([
  "config.yaml", "auth", "npmrc", "profile.yaml", "desktop.json", "prefill.json", "relay-plugins.toml", "honcho.json", "mem0.json",
  "webhook_subscriptions.json", "teams_pipeline_store.json", "feishu_comment_pairing.json", "photon-sidecar.json", "slack_tokens.json",
  "sessions", "session-exports", "a2a_conversations", "logs", "state", "state-snapshots", "checkpoints", "sandboxes", "runtime",
  "bin", "node_modules", "lsp", "pycache", "telemetry", "source-checks", "plugin-data", "kanban", "gateway", "gateway-service",
  "processes.json", "channel_directory.json", "channel_aliases.json", "telephony_state.json", "modal_snapshots.json",
  "vercel_sandbox_snapshots.json", "import-sync.json", "active_profile", "ESTOP", "pending", "pending_messages", "pastes", "terminal-sessions",
  "spawn-trees", "moa-traces", "helper-invocations", "bot_relay", "bot-desktop", "browser-profile", "browser-profiles", "browser_profiles",
  "browser_auth", "chrome-debug", "vault", "pairing", "platforms", "mcp-tokens", "whatsapp", "whatsapp_cloud", "matrix", "weixin",
  "photon", "proxy", "backend_migration", "backend_migration.json", "serve_restart_pending",
  "hook_outputs", "exec_spill", "a2a_audit.jsonl", "worker-outboxes", "disk-cleanup", "bootstrap-cache", "bundled-plugins", "desktop-ssh",
  "desktop-build-stamp.json", "desktop-installed-apps.json", "slack-manifest.json", "gateway.parked", "gateway.sock.path",
  "google_chat_user_tokens", "google_chat_user_oauth_pending",
]);
const HERMES_STATE_RES = [
  // Its databases with their sidecars, the copies it leaves of its stores, its caches, its locks.
  /^(state|shared-state|hermes_state|response_store|runs_idempotency|kanban|projects|verification_evidence)\.db/,
  /^(auth\.json|config\.yaml)/,
  /^google_(token|client_secret|oauth|oauth_pending|chat_\w+)\.json/,
  /^gateway[._-].*\.(json|pid|log|sock|lock)$/,
  /^telegram_flood_cooldown_.*\.json$/,
  /_cache(\.enc)?(\.(json|yaml))?$/,
];
/**
 * What it leaves beside any file of its own, at every depth: a process's id or
 * socket, and the lock of a file, named after the whole file
 * (`interrupted_turns.json.lock`) or hidden. A project's `yarn.lock` is none.
 */
const HERMES_LOCK_RE = /\.(pid|sock)$|^\..+\.lock$|\.[a-z]+\.lock$/i;
/** The locks it has at the top of a profile under a name of their own. */
const HERMES_TOP_LOCK_RE = /^(auth|gateway|active_sessions|vault|wake-word|clarify|pm|start|install|run|owner|prepare|port-claim)\.lock$/;

/** Is `rel`, a path in a role's profile, Hermes' own rather than a file the role or the owner made? */
function isHermesState(rel: string): boolean {
  const [top, second] = rel.split("/");
  const name = path.basename(rel);
  if (name === "__pycache__" || HERMES_LOCK_RE.test(name) || top.startsWith(".") || HERMES_STATE.has(top) || HERMES_STATE_RES.some((re) => re.test(top))) return true;
  if (second === undefined) return HERMES_TOP_LOCK_RE.test(top);
  switch (top) {
    // The turns its dashboard has open (tui_gateway/turn_marker.py), written by every chat; a folder of that name may be the role's too.
    case "desktop": return /^\.?interrupted_turns[._]/.test(second);
    // The pictures and videos it made stay; the rest of the cache is made again on use.
    case "cache": return second !== "images" && second !== "videos";
    // What its scheduled jobs wrote, not the scheduler's state.
    case "cron": return second !== "output";
    // The home its commands run in, when there is one: dot entries are the tools' own settings and sign-ins.
    case "home": return second.startsWith(".");
    // Archives of the profile, sign-ins and sessions in them; and its web app's sign-in.
    case "backups": return /^(hermes-|pre-).*\.zip/.test(second);
    case "webapp": return second === "session-token";
    // Hermes' bookkeeping, and the texts it ships for each category.
    case "skills": return second.startsWith(".") || /^skills\/[^/]+\/DESCRIPTION\.md$/.test(rel);
    default: return false;
  }
}

/**
 * Whether a folder under `skills/` is a skill Hermes itself put there, unchanged:
 * its hash is one `skills/.bundled_manifest` records (`<name>:<md5>`, computed as
 * the pinned tools/skills_sync.py `dir_hash` does). A changed one is the role's.
 */
async function bundledSkills(home: string): Promise<(rel: string) => Promise<boolean>> {
  const manifest = await fsp.readFile(path.join(home, "skills", ".bundled_manifest"), "utf-8").catch(() => "");
  const hashes = new Set(manifest.split("\n").map((l) => l.slice(l.indexOf(":") + 1).trim()).filter((h) => /^[0-9a-f]{32}$/.test(h)));
  return async (rel) => {
    const dir = path.join(home, rel);
    if (hashes.size === 0 || !rel.startsWith("skills/") || !fs.existsSync(path.join(dir, "SKILL.md"))) return false;
    const files = (await fsp.readdir(dir, { recursive: true, withFileTypes: true }))
      .filter((e) => e.isFile())
      .map((e) => path.relative(dir, path.join(e.parentPath, e.name)).split(path.sep))
      .filter((parts) => !parts.includes("__pycache__"))
      .sort((a, b) => {
        const at = a.findIndex((part, i) => part !== b[i]);
        return b[at] === undefined || a[at] > b[at] ? 1 : -1;
      });
    const hash = createHash("md5");
    for (const parts of files) hash.update(parts.join("/")).update(await fsp.readFile(path.join(dir, ...parts)));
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

/**
 * Remove a role's profile: only when its marker names that role. The files the
 * role or the owner made in it are put aside first (`keepRoleFiles`; when they
 * cannot be, or one of them that would be deleted is not `confirmed`, it throws
 * and nothing is removed). The links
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
  const marker = (await readMarker(paths.home))!;
  const bundled = await bundledSkills(paths.home);
  const { keepRoleFiles } = await import("@/lib/agent-role-files");
  const kept = await keepRoleFiles({
    id: marker.roleId,
    name: (await findAgentRole(marker.roleId))?.name ?? marker.roleId,
    home: paths.home,
    installed: marker.files ?? {},
    skip: async (rel) => isHermesState(rel) || (await bundled(rel)),
    confirmed,
    kept: marker.kept,
    note: (folder) => writeMarker(paths.home, { ...marker, kept: folder }),
  });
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
