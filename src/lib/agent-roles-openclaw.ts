/**
 * An agent role on OpenClaw (TASK-3711): one more agent in the roster.
 * SERVER ONLY. The template is a member of staff's agent
 * (src/lib/org-staff-agents.ts), with the owner's tools instead of the staff
 * policy.
 *
 *   * The entry: `agents.entries["clawbox-role-<id>"] = { name, workspace,
 *     skills }` — the persona's name, `<OpenClaw home>/roles/<id>` (under the
 *     state directory, outside the Files carve-out), and the role's skills the
 *     box HAS (a per-agent skill allow-list; a missing one is named in SOUL.md
 *     instead). A legacy `agents.list` roster gets the entry appended instead
 *     (and the owner's entry first, in the same write, when it has none).
 *     While any member of staff holds an MCP relay entry the role's entry
 *     carries the same `cbstaff-*` deny every owner agent carries.
 *   * The roster: a second agent makes a fleet, and the core then routes
 *     nothing to an agent it was not told about. So the first role pins the
 *     owner's agent when that is absent, exactly as planStaffRoster does: its
 *     entry with the workspace it already has, `agents.ownership: "explicit"`,
 *     `agents.defaults.systemAgent.agentId`. Never taken back: they name the
 *     agent and workspace the core already resolved.
 *   * The workspace is seeded (0700) BEFORE the entry is written: USER.md from
 *     the owner's workspace (without one the core starts its first-
 *     conversation ritual), IDENTITY.md (the persona's name) and SOUL.md (the
 *     instructions plus "What you need").
 *   * An agent the roster does not hold is created by the core's own
 *     `agents.create` (the pins written before it): `agents.delete` leaves a
 *     tombstone for the id, and the core refuses a plain config write of it
 *     until `agents.create` claims that, so a role installs again after its
 *     uninstall. The entry's own fields, and everything when the gateway
 *     cannot be asked, are written hot with runOpenclawConfigSetBatch
 *     (`agents.*` is hot in the core's reload table): no restart. When
 *     `agents.create`/`agents.delete` answers UNAVAILABLE with the change saved
 *     (`applied-restart-required`, seen on a box's first role), the gateway is
 *     restarted to apply it, and the install or uninstall is done only once it
 *     answers again: a restart that was refused, or not confirmed, is
 *     {@link RoleNotLiveError} (saved, not live). The restart stays owed
 *     (the device store's `agent_roles_restart_pending`) until one is
 *     confirmed, so asking again restarts again although the roster is
 *     already right.
 *   * Uninstall goes through the core's own `agents.delete` (files kept, then
 *     removed here), a config edit only when the gateway cannot be asked,
 *     then the role workspace and `<OpenClaw home>/agents/<agentId>` go —
 *     after the restart a withdrawal needed has been confirmed, never before,
 *     and after the files the role or the owner made in the workspace (or
 *     changed: see `RoleSeedRecord`) were put in the owner's Documents
 *     (src/lib/agent-role-files.ts). When they cannot be, nothing is removed.
 *     Nothing else is touched: the
 *     owner's agent, skills, staff agents and other roles stay as they are.
 */

import fs from "fs";
import { promises as fsp } from "fs";
import { isDeepStrictEqual } from "node:util";
import path from "@/lib/runtime-path";
import { get, set } from "@/lib/config-store";
import { roleAgentId, isRoleAgentId, safeRoleId, type AgentRole, type AgentRoleNeeds } from "@/lib/agent-roles";
import { findAgentRole, roleSoulMarkdown } from "@/lib/agent-roles-server";
import { fileHash, keepRoleFiles, setAsideChanged } from "@/lib/agent-role-files";
import { resolveDefaultAgentId, rosterWorkspace } from "@/lib/openclaw-default-agent";
import { isPersonAgentId, isStaffAgentId, STAFF_MCP_ENTRY_PREFIX } from "@/lib/org-staff-policy";

type Json = Record<string, unknown>;

function isRecord(value: unknown): value is Json {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** One write of a plan: a set (`value`) or an unset (`value` undefined). */
export interface RoleRosterWrite {
  path: string;
  value?: unknown;
}

export interface RoleInstallPlan {
  writes: RoleRosterWrite[];
  /** What the plan pins around the role because it was absent (logged; never taken back). */
  pinned: { ownerEntry: string | null; ownership: boolean; systemAgent: string | null };
}

/** A config path segment, bracket-quoted: agent ids carry `-`. */
function entryPath(id: string): string {
  return `agents.entries[${JSON.stringify(id)}]`;
}

/** A role's workspace: `<OpenClaw home>/roles/<id>`. */
export function roleWorkspaceDir(openclawHome: string, id: string): string {
  const safe = safeRoleId(id);
  if (!safe) throw new Error(`Not an agent role id: ${JSON.stringify(id)}`);
  return path.join(openclawHome, "roles", safe);
}

/** The deny every owner agent carries while a member of staff has an MCP relay entry (org-staff-agents.ts STAFF_MCP_DENY_GLOB). */
const STAFF_MCP_DENY_GLOB = `${STAFF_MCP_ENTRY_PREFIX}*`;

function hasStaffMcpEntries(config: unknown): boolean {
  const mcp = isRecord(config) && isRecord(config.mcp) ? config.mcp : {};
  const servers = isRecord(mcp.servers) ? mcp.servers : {};
  return Object.keys(servers).some((name) => name.toLowerCase().startsWith(STAFF_MCP_ENTRY_PREFIX));
}

/** The roster entry of a role's agent. */
export function roleAgentEntry(openclawHome: string, role: AgentRole, skills: readonly string[], staffMcpDeny = false): Json {
  return {
    name: role.persona.name,
    workspace: roleWorkspaceDir(openclawHome, role.id),
    skills: [...skills],
    ...(staffMcpDeny ? { tools: { deny: [STAFF_MCP_DENY_GLOB] } } : {}),
  };
}

interface RosterView {
  shape: "none" | "entries" | "list";
  ids: string[];
  entryOf(id: string): Json | null;
}

function viewRoster(config: unknown): RosterView {
  const agents = isRecord(config) && isRecord(config.agents) ? config.agents : null;
  if (agents && agents.entries !== undefined) {
    const entries = isRecord(agents.entries) ? agents.entries : {};
    return {
      shape: "entries",
      ids: Object.keys(entries).map((id) => id.toLowerCase()),
      entryOf: (id) => {
        for (const [key, value] of Object.entries(entries)) if (key.toLowerCase() === id && isRecord(value)) return value;
        return null;
      },
    };
  }
  if (agents && Array.isArray(agents.list)) {
    const list = agents.list.filter(isRecord);
    return {
      shape: "list",
      ids: list.map((entry) => String(entry.id ?? "").toLowerCase()).filter(Boolean),
      entryOf: (id) => list.find((entry) => String(entry.id ?? "").toLowerCase() === id) ?? null,
    };
  }
  return { shape: "none", ids: [], entryOf: () => null };
}

/** The owner's agents: every roster id that is no member of staff's, no other person's and no role's. */
function ownerIds(view: RosterView): string[] {
  return view.ids.filter((id) => !isStaffAgentId(id) && !isPersonAgentId(id) && !isRoleAgentId(id));
}

/** The owner's agent: the core's default, never a member of staff's or a role's. Pure. */
export function ownerAgentOf(config: unknown): string {
  const resolved = resolveDefaultAgentId(config);
  if (!isStaffAgentId(resolved) && !isPersonAgentId(resolved) && !isRoleAgentId(resolved)) return resolved;
  return ownerIds(viewRoster(config))[0] ?? "main";
}

/** The owner's agent's workspace: its roster entry's, else the box's default. */
export function ownerWorkspaceOf(config: unknown, fallback: string): string {
  return rosterWorkspace(config, ownerAgentOf(config)) ?? fallback;
}

export interface RoleInstallInput {
  role: AgentRole;
  /** The role's skills the box has (presentRoleSkills). */
  skills: readonly string[];
  /** Where OpenClaw keeps its state (`~/.openclaw`). */
  openclawHome: string;
  /** The owner's agent's workspace as the gateway resolves it today. */
  ownerWorkspace: string;
}

/**
 * The writes that put a role's agent in `config`'s roster, with the owner's
 * agent pinned where the roster did not name it yet. Pure; a second run on the
 * result writes nothing.
 */
export function planRoleInstall(config: unknown, input: RoleInstallInput): RoleInstallPlan {
  const view = viewRoster(config);
  const agents = isRecord(config) && isRecord(config.agents) ? config.agents : {};
  const defaults = isRecord(agents.defaults) ? agents.defaults : {};
  const agentId = roleAgentId(input.role.id);
  const entry = roleAgentEntry(input.openclawHome, input.role, input.skills, hasStaffMcpEntries(config));
  const owner = ownerAgentOf(config);
  const writes: RoleRosterWrite[] = [];
  const pinned: RoleInstallPlan["pinned"] = { ownerEntry: null, ownership: false, systemAgent: null };

  if (view.shape === "list") {
    // A legacy roster is one array: rewritten whole, every other entry as it is.
    const list = agents.list as unknown[];
    let found = false;
    const next = list.map((item) => {
      if (isRecord(item) && String(item.id ?? "").toLowerCase() === agentId) {
        found = true;
        return { id: agentId, ...entry };
      }
      return item;
    });
    if (!found) next.push({ id: agentId, ...entry });
    if (ownerIds(view).length === 0) {
      // The roster did not name the owner's agent: pinned first in the same
      // write, or the role would be the roster's only agent and so its default.
      next.unshift({ id: owner, workspace: input.ownerWorkspace, ...(entry.tools ? { tools: entry.tools } : {}) });
      pinned.ownerEntry = owner;
    }
    if (!isDeepStrictEqual(next, list)) writes.push({ path: "agents.list", value: next });
  } else {
    if (!isDeepStrictEqual(view.entryOf(agentId), entry)) writes.push({ path: entryPath(agentId), value: entry });
    if (view.shape === "none" || ownerIds(view).length === 0) {
      // The roster did not name the owner's agent: pinned first, its workspace where it is.
      writes.unshift({ path: entryPath(owner), value: { workspace: input.ownerWorkspace, ...(entry.tools ? { tools: entry.tools } : {}) } });
      pinned.ownerEntry = owner;
    }
    if (agents.ownership === undefined) {
      writes.push({ path: "agents.ownership", value: "explicit" });
      pinned.ownership = true;
    }
  }
  const systemAgentNow = isRecord(defaults.systemAgent) ? defaults.systemAgent.agentId : undefined;
  if (systemAgentNow === undefined) {
    writes.push({ path: "agents.defaults.systemAgent.agentId", value: owner });
    pinned.systemAgent = owner;
  }
  return { writes, pinned };
}

/**
 * The config edit that takes a role's agent out of the roster, used only when
 * the gateway cannot be asked: its entry unset, or the legacy list rewritten
 * without it. Nothing else. Pure; empty when the roster does not hold it.
 */
export function planRoleUninstall(config: unknown, agentId: string): RoleRosterWrite[] {
  if (!isRoleAgentId(agentId)) return [];
  const view = viewRoster(config);
  if (!view.ids.includes(agentId)) return [];
  if (view.shape === "list") {
    const agents = (config as { agents: Json }).agents;
    const next = (agents.list as unknown[]).filter((item) => !(isRecord(item) && String(item.id ?? "").toLowerCase() === agentId));
    return [{ path: "agents.list", value: next }];
  }
  const agents = (config as { agents: Json }).agents;
  const key = Object.keys(agents.entries as Json).find((k) => k.toLowerCase() === agentId) ?? agentId;
  return [{ path: entryPath(key) }];
}

/** Does `config`'s roster hold `agentId`? */
export function rosterHolds(config: unknown, agentId: string): boolean {
  return viewRoster(config).ids.includes(agentId.toLowerCase());
}

async function writeFile0600(file: string, content: string): Promise<void> {
  await fsp.writeFile(file, content, { mode: 0o600 });
  await fsp.chmod(file, 0o600).catch(() => undefined);
}

/**
 * Seed a role's workspace: USER.md from the owner's (once: the role's own
 * afterwards), IDENTITY.md and SOUL.md from the role (rewritten on every
 * install, so a new version of the role lands; a changed one is set aside
 * first, `setAsideChanged`). 0700.
 */
export async function seedRoleWorkspace(dir: string, role: AgentRole, needs: AgentRoleNeeds, ownerWorkspace: string): Promise<void> {
  await fsp.mkdir(dir, { recursive: true, mode: 0o700 });
  await fsp.chmod(dir, 0o700).catch(() => undefined);
  const userMd = path.join(dir, "USER.md");
  try {
    await fsp.copyFile(path.join(ownerWorkspace, "USER.md"), userMd, fs.constants.COPYFILE_EXCL);
    await fsp.chmod(userMd, 0o600).catch(() => undefined);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === "ENOENT") {
      // The owner's workspace has none yet: a short one of our own, so the
      // core still sees a workspace that is not brand new.
      await fsp
        .writeFile(userMd, "# USER.md\n\n- The owner of this ClawBox. This assistant works for them.\n", { mode: 0o600, flag: "wx" })
        .catch((e: NodeJS.ErrnoException) => {
          if (e?.code !== "EEXIST") throw e;
        });
    } else if (code !== "EEXIST") {
      throw err;
    }
  }
  await writeFile0600(
    path.join(dir, "IDENTITY.md"),
    `# IDENTITY.md\n\n- **Name:** ${role.persona.name}\n- **Role:** ${role.name} — ${role.tagline}\n`,
  );
  await writeFile0600(path.join(dir, "SOUL.md"), roleSoulMarkdown(role, needs));
}

/**
 * What the install wrote into a role's workspace, `<OpenClaw home>/roles/.<id>.json`
 * beside it: each file's sha256, so the uninstall can tell a template nobody
 * changed from one that is the owner's or the role's by now; and the folder an
 * uninstall is putting their files in (`kept`), for one that was cut short.
 */
interface RoleSeedRecord {
  files: Record<string, string>;
  kept?: string;
}

function seedRecordFile(openclawHome: string, id: string): string {
  return path.join(openclawHome, "roles", `.${id}.json`);
}

/** The record, or an empty one when it is not there or not readable: every file then counts as the owner's. */
async function readSeedRecord(openclawHome: string, id: string): Promise<RoleSeedRecord> {
  try {
    const raw: unknown = JSON.parse(await fsp.readFile(seedRecordFile(openclawHome, id), "utf-8"));
    const files = isRecord(raw) && isRecord(raw.files) ? raw.files : {};
    return {
      files: Object.fromEntries(Object.entries(files).filter((e): e is [string, string] => typeof e[1] === "string")),
      ...(isRecord(raw) && typeof raw.kept === "string" ? { kept: raw.kept } : {}),
    };
  } catch {
    return { files: {} };
  }
}

/** The names in a role's workspace; none when it is not there yet. */
async function workspaceNames(dir: string): Promise<string[]> {
  return fsp.readdir(dir).catch((err: NodeJS.ErrnoException) => {
    if (err?.code === "ENOENT") return [];
    throw err;
  });
}

/** The files an install, or the core at `agents.create`, may write into a role's workspace. */
const TEMPLATE_RE = /^(AGENTS|SOUL|IDENTITY|USER|TOOLS|HEARTBEAT|BOOTSTRAP)\.md$/;

/** Record what this install wrote: the role's files, and the templates that came since `before`; never a file a running role made meanwhile. */
async function recordSeeded(openclawHome: string, id: string, before: readonly string[]): Promise<void> {
  const { files } = await readSeedRecord(openclawHome, id);
  const dir = roleWorkspaceDir(openclawHome, id);
  for (const name of await workspaceNames(dir)) {
    const ours = name === "IDENTITY.md" || name === "SOUL.md" || (TEMPLATE_RE.test(name) && !before.includes(name));
    const file = path.join(dir, name);
    if (ours && (await fsp.lstat(file)).isFile()) files[name] = await fileHash(file);
  }
  await writeFile0600(seedRecordFile(openclawHome, id), JSON.stringify({ files }));
}

/** Thrown when OpenClaw is not on this box. */
export class RoleRuntimeUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RoleRuntimeUnavailableError";
  }
}

/** How long `agents.create` may take: the core prepares the agent's runtime before it answers. */
const AGENT_CREATE_TIMEOUT_MS = 60_000;

/**
 * `agents.create` / `agents.delete` answered UNAVAILABLE after the core SAVED
 * the change (`applied-restart-required`: the running gateway did not apply
 * it, and answers every later `agents.*` call the same until it restarts).
 * As with a config write that answered UNAVAILABLE, the file says: true when
 * it holds the change.
 */
async function savedButNotApplied(err: unknown, saved: (config: unknown) => boolean): Promise<boolean> {
  const { GatewayRpcError } = await import("@/lib/openclaw-gateway-ws");
  if (!(err instanceof GatewayRpcError) || err.code !== "UNAVAILABLE") return false;
  const { readConfigStrict } = await import("@/lib/openclaw-config");
  return saved(await readConfigStrict().catch(() => null));
}

/** The device-store key that says a saved roster change still waits for a gateway restart that came back. */
const RESTART_PENDING_KEY = "agent_roles_restart_pending";

/** The roster change is saved, but the gateway restart that applies it was refused or did not come back: not live (TASK-3711). */
export class RoleNotLiveError extends Error {
  constructor(agentId: string) {
    super(`${agentId} is saved in the roster, but the gateway did not confirm the restart that applies it.`);
    this.name = "RoleNotLiveError";
  }
}

/**
 * Out of "restart required": only a restart applies the saved roster. True
 * once the gateway answers again, and the restart no longer owed; a refusal or
 * an answer that does not come is logged and false, and the restart stays owed.
 */
async function restartForSavedRoster(agentId: string): Promise<boolean> {
  console.log(`[agent-roles] the gateway saved ${agentId} but needs a restart to apply it; restarting it`);
  let live = false;
  try {
    const { restartGatewayAnsweringEarly } = await import("@/lib/gateway-hot-apply");
    live = await (await restartGatewayAnsweringEarly()).back;
  } catch (err) {
    console.error("[agent-roles] gateway restart after the roster change failed:", err instanceof Error ? err.message : err);
  }
  if (live) await set(RESTART_PENDING_KEY, false);
  else console.error(`[agent-roles] the gateway did not confirm the restart that applies ${agentId}; asking again restarts it again`);
  return live;
}

/**
 * Create one agent the way the core creates agents (`agents.create`). An
 * earlier `agents.delete` of the same id leaves a tombstone, and the core
 * refuses a plain config write of that id until `agents.create` claims it. False
 * when the gateway could not be asked — the caller then writes the config
 * itself; "restart-required" when the core saved it but only a restart applies
 * it; a refusal throws.
 */
async function createAgentThroughGateway(agentId: string, name: string, workspace: string): Promise<boolean | "restart-required"> {
  const { gatewayWsCall, GatewayWsUnavailableError } = await import("@/lib/openclaw-gateway-ws");
  try {
    await gatewayWsCall("agents.create", { agentId, name, workspace }, { timeoutMs: AGENT_CREATE_TIMEOUT_MS });
    return true;
  } catch (err) {
    if (err instanceof GatewayWsUnavailableError) return false;
    if (await savedButNotApplied(err, (config) => rosterHolds(config, agentId))) return "restart-required";
    throw err;
  }
}

/**
 * Install (or re-install) a role's agent on OpenClaw: the workspace first;
 * then, for an agent the roster does not hold, the owner's pins and the
 * core's `agents.create` (a config write of the entry when the gateway cannot
 * be asked); then the role's entry as the role has it, in one hot batch.
 * Throws when it could not.
 */
export async function installRoleOnOpenclaw(role: AgentRole, needs: AgentRoleNeeds, skills: readonly string[]): Promise<{ agentId: string }> {
  const { OPENCLAW_HOME, openclawIsAbsent, readConfigStrict, runOpenclawConfigSetBatch } = await import("@/lib/openclaw-config");
  if (openclawIsAbsent()) throw new RoleRuntimeUnavailableError("OpenClaw is not installed on this ClawBox.");
  const { openclawWorkspaceDir } = await import("@/lib/language-persona");
  const config: unknown = await readConfigStrict();
  const ownerWorkspace = ownerWorkspaceOf(config, openclawWorkspaceDir());
  const agentId = roleAgentId(role.id);
  const workspace = roleWorkspaceDir(OPENCLAW_HOME, role.id);
  const input: RoleInstallInput = { role, skills, openclawHome: OPENCLAW_HOME, ownerWorkspace };
  const setBatch = async (writes: readonly RoleRosterWrite[]) => {
    if (writes.length > 0) await runOpenclawConfigSetBatch(writes.map((w) => [w.path, JSON.stringify(w.value), "--json"]));
  };
  const before = await workspaceNames(workspace);
  const { files: seeded } = await readSeedRecord(OPENCLAW_HOME, role.id);
  for (const name of ["IDENTITY.md", "SOUL.md"]) await setAsideChanged(path.join(workspace, name), seeded[name]);
  await seedRoleWorkspace(workspace, role, needs, ownerWorkspace);
  await recordSeeded(OPENCLAW_HOME, role.id, before);
  const plan = planRoleInstall(config, input);
  let writes = plan.writes;
  let created: boolean | "restart-required" = false;
  if (!rosterHolds(config, agentId)) {
    const isRoleWrite = (w: RoleRosterWrite) => w.path === entryPath(agentId) || w.path === "agents.list";
    // The pins first: the core never holds a fleet whose owner it was not told.
    // A legacy list's owner entry is one of them: that list, without the role.
    const pins = plan.writes.filter((w) => !isRoleWrite(w));
    const list = plan.pinned.ownerEntry ? plan.writes.find((w) => w.path === "agents.list") : undefined;
    if (list) pins.unshift({ path: "agents.list", value: (list.value as unknown[]).filter((e) => !(isRecord(e) && e.id === agentId)) });
    await setBatch(pins);
    writes = plan.writes.filter(isRoleWrite);
    created = await createAgentThroughGateway(agentId, role.persona.name, workspace);
  }
  // The core saved the agent but only a restart applies it: owed from now on,
  // also when this run is cut short — a retry meets a roster that is already right.
  if (created === "restart-required") await set(RESTART_PENDING_KEY, true);
  const restart = (await get(RESTART_PENDING_KEY)) === true;
  let live = true;
  try {
    if (created) {
      // The core wrote an IDENTITY.md of its own: the role's again. Then the
      // entry the core made, as the role has it (its skills, the staff deny).
      await seedRoleWorkspace(workspace, role, needs, ownerWorkspace);
      await recordSeeded(OPENCLAW_HOME, role.id, before);
      writes = planRoleInstall(await readConfigStrict(), input).writes;
    }
    await setBatch(writes);
  } finally {
    // Also when the rest failed.
    if (restart) live = await restartForSavedRoster(agentId);
  }
  if (!live) throw new RoleNotLiveError(agentId);
  const pins = [
    plan.pinned.ownerEntry ? `the owner's agent ${plan.pinned.ownerEntry}` : "",
    plan.pinned.ownership ? "agents.ownership" : "",
    plan.pinned.systemAgent ? "the system agent" : "",
  ].filter(Boolean);
  console.log(`[agent-roles] installed ${agentId} on OpenClaw${pins.length ? ` (pinned ${pins.join(", ")})` : ""}`);
  return { agentId };
}

/**
 * Remove one agent the way the core removes agents (`agents.delete`), its
 * files kept. False when the gateway could not be asked — the caller then
 * edits the config instead; "restart-required" when the core saved it but
 * only a restart applies it; a refusal throws.
 */
async function deleteAgentThroughGateway(agentId: string): Promise<boolean | "restart-required"> {
  const { gatewayWsCall, GatewayWsUnavailableError } = await import("@/lib/openclaw-gateway-ws");
  try {
    await gatewayWsCall("agents.delete", { agentId, deleteFiles: false });
    return true;
  } catch (err) {
    if (err instanceof GatewayWsUnavailableError) return false;
    if (await savedButNotApplied(err, (config) => config !== null && !rosterHolds(config, agentId))) return "restart-required";
    throw err;
  }
}

/** One edit of the roster, as the config's own. */
async function writeToRoster(write: RoleRosterWrite): Promise<void> {
  const { runOpenclawConfigSetBatch } = await import("@/lib/openclaw-config");
  await runOpenclawConfigSetBatch([[write.path, JSON.stringify(write.value), "--json"]]);
}

/**
 * Put a role's agent that was just taken out of the roster back as `config`, the
 * one read before that, has it: through the gateway, which refuses a plain write
 * of an id it deleted, and with the IDENTITY.md the core then writes over put
 * back. Never throws: the failure that led here is the one to report.
 */
async function putBackInRoster(config: unknown, agentId: string, workspace: string): Promise<void> {
  try {
    const { readConfigStrict } = await import("@/lib/openclaw-config");
    const agents = (config as { agents: { list?: unknown; entries?: Json } }).agents;
    const isIts = (item: unknown) => isRecord(item) && String(item.id ?? "").toLowerCase() === agentId;
    const listed = Array.isArray(agents.list) ? agents.list.find(isIts) : undefined;
    const key = Object.keys(agents.entries ?? {}).find((k) => k.toLowerCase() === agentId) ?? agentId;
    const entry = listed ?? agents.entries?.[key];
    const identity = path.join(workspace, "IDENTITY.md");
    const theirs = await fsp.readFile(identity).catch(() => null);
    const created = await createAgentThroughGateway(agentId, isRecord(entry) && typeof entry.name === "string" ? entry.name : agentId, workspace);
    if (created && theirs) await fsp.writeFile(identity, theirs, { mode: 0o600 });
    // Applied by the restart the next install or uninstall begins with.
    if (created === "restart-required") await set(RESTART_PENDING_KEY, true);
    const now: unknown = await readConfigStrict();
    const list = isRecord(now) && isRecord(now.agents) && Array.isArray(now.agents.list) ? now.agents.list : [];
    const write = listed ? { path: "agents.list", value: [...list.filter((item) => !isIts(item)), listed] } : { path: entryPath(key), value: entry };
    await writeToRoster(write);
    console.log(`[agent-roles] put ${agentId} back into the roster: its files could not be kept`);
  } catch (err) {
    console.error(`[agent-roles] could not put ${agentId} back into the roster:`, err instanceof Error ? err.message : err);
  }
}

/**
 * Remove a role's agent from OpenClaw: through the gateway (a config edit
 * when it cannot be asked), then its workspace and agent directory. Throws
 * when the roster could not be changed; nothing else is touched. Answers the
 * folder the files made in the workspace were put in, when there were any:
 * before the roster is changed, so a failure leaves the role as it was. Looked
 * at once more when nothing writes there any more, for a file made or changed
 * since; when that one cannot be kept, the role is put back into the roster.
 * `confirmed`: the files the owner confirmed are deleted (`RoleFilesToConfirmError`).
 */
export async function uninstallRoleFromOpenclaw(id: string, confirmed: readonly string[] = []): Promise<string | undefined> {
  const safe = safeRoleId(id);
  if (!safe) throw new Error(`Not an agent role id: ${JSON.stringify(id)}`);
  const { OPENCLAW_HOME, openclawIsAbsent, readConfigStrict, runOpenclawConfigUnset } = await import("@/lib/openclaw-config");
  if (openclawIsAbsent()) throw new RoleRuntimeUnavailableError("OpenClaw is not installed on this ClawBox.");
  const agentId = roleAgentId(safe);
  const config: unknown = await readConfigStrict();
  const name = (await findAgentRole(safe))?.name ?? safe;
  const keep = async () => {
    const { files, kept } = await readSeedRecord(OPENCLAW_HOME, safe);
    return keepRoleFiles({
      id: safe,
      name,
      home: roleWorkspaceDir(OPENCLAW_HOME, safe),
      installed: files,
      // The core's own state in a workspace.
      skip: (rel) => rel === ".openclaw" || rel === "openclaw-workspace-state.json",
      alsoRemoved: [path.join(OPENCLAW_HOME, "agents", agentId)],
      confirmed,
      kept,
      note: (folder) => writeFile0600(seedRecordFile(OPENCLAW_HOME, safe), JSON.stringify({ files, kept: folder })),
    });
  };
  const listed = rosterHolds(config, agentId);
  if (listed) await keep();
  const deleted = listed ? await deleteAgentThroughGateway(agentId) : true;
  if (deleted === "restart-required") await set(RESTART_PENDING_KEY, true);
  if (!deleted) {
    for (const write of planRoleUninstall(config, agentId)) {
      if (write.value === undefined) await runOpenclawConfigUnset(write.path);
      else await writeToRoster(write);
    }
  }
  // A withdrawal the running gateway has not applied is not live yet: the role's
  // files stay until a restart that came back says it is.
  if ((await get(RESTART_PENDING_KEY)) === true && !(await restartForSavedRoster(agentId))) throw new RoleNotLiveError(agentId);
  const kept = await keep().catch(async (err: unknown) => {
    if (listed) await putBackInRoster(config, agentId, roleWorkspaceDir(OPENCLAW_HOME, safe));
    throw err;
  });
  await fsp.rm(roleWorkspaceDir(OPENCLAW_HOME, safe), { recursive: true, force: true });
  await fsp.rm(path.join(OPENCLAW_HOME, "agents", agentId), { recursive: true, force: true });
  // Last: what an uninstall asked again after a cut goes by.
  await fsp.rm(seedRecordFile(OPENCLAW_HOME, safe), { force: true });
  console.log(`[agent-roles] removed ${agentId} from OpenClaw`);
  return kept;
}
