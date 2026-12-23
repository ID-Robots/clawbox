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
 *
 * The dashboard hosts a named profile per session (`profile` on
 * session.create / session.resume / slash.exec, `--profile` on the CLI), which
 * is how hermes/chat runs an owner turn with `agent: clawbox-role-<id>` on it.
 * Note that src/lib/job-alerts-sources.ts reads every `profiles/*`, so a job a
 * role makes is listed with the owner's.
 */

import fs from "fs";
import { promises as fsp } from "fs";
import { randomUUID } from "crypto";
import yaml from "js-yaml";
import path from "@/lib/runtime-path";
import { hermesHome } from "@/lib/hermes-env";
import { roleAgentId, safeRoleId, safeRoleSkillName, type AgentRole, type AgentRoleNeeds } from "@/lib/agent-roles";
import { holdRoleTurn, installedRoleRecord, roleSoulMarkdown, withRoleLock } from "@/lib/agent-roles-server";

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

/** Make `dir`'s links exactly `wanted` (name → target): stale links go, real files and folders stay. */
async function syncLinks(dir: string, wanted: ReadonlyMap<string, string>): Promise<void> {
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
}

/** The marker in `home`, or null (none, unreadable, or not a role's). */
async function readMarker(home: string): Promise<RoleMarker | null> {
  try {
    const raw = JSON.parse(await fsp.readFile(path.join(home, ROLE_MARKER_FILE), "utf-8")) as unknown;
    if (!isRecord(raw) || typeof raw.roleId !== "string" || typeof raw.agentId !== "string") return null;
    return { roleId: raw.roleId, agentId: raw.agentId, version: typeof raw.version === "number" ? raw.version : 1 };
  } catch {
    return null;
  }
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
  // The marker first: an install cut short is still one the uninstall can take back.
  await writeIfChanged(
    path.join(paths.home, ROLE_MARKER_FILE),
    `${JSON.stringify({ roleId: role.id, agentId: paths.profile, version: role.version }, null, 2)}\n`,
  );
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
  await writeIfChanged(path.join(paths.home, "SOUL.md"), roleHermesSoul(role, needs));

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

/** Unlink every link directly in `dir` (never what it points at). */
async function unlinkLinksIn(dir: string): Promise<void> {
  let entries: fs.Dirent[];
  try {
    entries = await fsp.readdir(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) if (entry.isSymbolicLink()) await fsp.unlink(path.join(dir, entry.name));
}

/**
 * Remove a role's profile: only when its marker names that role. The links
 * go first, each as a link, so nothing they point at is touched. Answers
 * whether the role's profile is gone: true once it is removed or when nothing
 * is at its path, false when something is there that its marker (missing,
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
export async function uninstallRoleFromHermes(id: string, root: string = hermesHome()): Promise<boolean> {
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
  return true;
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
