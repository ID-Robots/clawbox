/**
 * Agent roles, server side (TASK-3711): the role files, what each role needs
 * on the ACTIVE runtime, and the record of what is installed. SERVER ONLY.
 * The format and the API are src/lib/agent-roles.ts's header.
 *
 *   * The roles are config/agent-roles/<id>.json under the app root, read on
 *     every ask (a handful of small files). A file that does not parse, or
 *     whose id is not its file name, is skipped and logged — one bad file
 *     never hides the others.
 *   * NEEDS are computed, never promised: a skill is present when the active
 *     runtime has it and can run it (OpenClaw: `openclaw skills list` says
 *     eligible, src/lib/openclaw-skill-info.ts; Hermes: installed, enabled and
 *     made for this OS, the source behind hermes/skills/installed); a
 *     connection is connected when the box's own state says so (channels.md,
 *     email.md, google-connect.md). Ids the box has no integration for
 *     (shopify, …) always read missing. A probe that fails reads missing.
 *   * What is installed is recorded in the device store under `agent_roles`,
 *     per runtime, so a dual-runtime box keeps both:
 *     `{ <roleId>: { openclaw?: rec, hermes?: rec } }`, rec `{ runtime,
 *     agentId, version, installedAt, removing? }`. The older one-record shape
 *     `{ <roleId>: rec }` still reads as that rec's runtime.
 */

import fs from "fs";
import { promises as fsp } from "fs";
import { NextResponse } from "next/server";
import path from "@/lib/runtime-path";
import { get, getKnown, resolveConfigRoot, set } from "@/lib/config-store";
import { googleConnectOffered } from "@/lib/google-connect-switch";
import { personSession } from "@/lib/owner-session";
import { isSameOriginRequest } from "@/lib/same-origin";
import { processStore } from "@/lib/process-store";
import { createSerialLock } from "@/lib/serial-lock";
import {
  CHECKABLE_CONNECTION_IDS,
  parseAgentRole,
  roleAgentId,
  safeRoleId,
  type AgentRole,
  type AgentRoleNeeds,
  type AgentRoleRuntime,
  type ConnectionId,
} from "@/lib/agent-roles";

/** The device-store key recording the installed roles. */
export const AGENT_ROLES_KEY = "agent_roles";

export interface InstalledRoleRecord {
  runtime: AgentRoleRuntime;
  agentId: string;
  version: number;
  /**
   * When the install was made, and so ITS identity (TASK-3711): kept by an
   * Update of the same Hermes profile, new for every install after an uninstall.
   * A role tab names it in its reset and Stop; the uninstall's re-read names it too.
   */
  installedAt: number;
  /** An uninstall has started taking it apart, or a Hermes refresh changing it: no longer installed for its consumers; a retry finishes it. */
  removing?: true;
}

/** Per role id, the record of each runtime it is installed on. */
export type InstalledRoles = Record<string, Partial<Record<AgentRoleRuntime, InstalledRoleRecord>>>;

type Json = Record<string, unknown>;

function isRecord(value: unknown): value is Json {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** Where the role files live: config/agent-roles under the app root, resolved per call. */
export function agentRolesDir(): string {
  return path.join(resolveConfigRoot(), "config", "agent-roles");
}

async function readRoleFile(file: string, expectedId: string): Promise<AgentRole | null> {
  let raw: unknown;
  try {
    raw = JSON.parse(await fsp.readFile(file, "utf-8"));
  } catch (err) {
    console.error(`[agent-roles] skipped ${expectedId}.json: ${err instanceof Error ? err.message : String(err)}`);
    return null;
  }
  const parsed = parseAgentRole(raw);
  if (parsed.errors) {
    console.error(`[agent-roles] skipped ${expectedId}.json: ${parsed.errors.slice(0, 5).join("; ")}`);
    return null;
  }
  if (parsed.role.id !== expectedId) {
    console.error(`[agent-roles] skipped ${expectedId}.json: its id is ${parsed.role.id}`);
    return null;
  }
  return parsed.role;
}

/** Every valid role, by name. An unreadable folder is no roles. */
export async function loadAgentRoles(dir: string = agentRolesDir()): Promise<AgentRole[]> {
  let names: string[];
  try {
    names = await fsp.readdir(dir);
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") {
      console.error("[agent-roles] could not read the role folder:", err instanceof Error ? err.message : err);
    }
    return [];
  }
  const roles: AgentRole[] = [];
  for (const name of names.sort()) {
    if (!name.endsWith(".json")) continue;
    const id = safeRoleId(name.slice(0, -".json".length));
    if (!id) {
      console.error(`[agent-roles] skipped ${JSON.stringify(name)}: not a role id`);
      continue;
    }
    const role = await readRoleFile(path.join(dir, `${id}.json`), id);
    if (role) roles.push(role);
  }
  return roles.sort((a, b) => a.name.localeCompare(b.name));
}

/** One role by id, or null (unknown, or an invalid file). */
export async function findAgentRole(id: string, dir: string = agentRolesDir()): Promise<AgentRole | null> {
  const safe = safeRoleId(id);
  if (!safe) return null;
  try {
    await fsp.access(path.join(dir, `${safe}.json`));
  } catch {
    return null;
  }
  return readRoleFile(path.join(dir, `${safe}.json`), safe);
}

// ─── The record of installed roles ──────────────────────────────────────────

function readRecord(raw: unknown): InstalledRoleRecord | null {
  if (!isRecord(raw)) return null;
  const runtime = raw.runtime === "openclaw" || raw.runtime === "hermes" ? raw.runtime : null;
  if (!runtime || typeof raw.agentId !== "string") return null;
  return {
    runtime,
    agentId: raw.agentId,
    version: typeof raw.version === "number" ? raw.version : 1,
    installedAt: typeof raw.installedAt === "number" ? raw.installedAt : 0,
    ...(raw.removing === true ? { removing: true as const } : {}),
  };
}

/**
 * The installed roles as recorded, per runtime; entries with an id that is no
 * role id are dropped. An entry in the older one-record shape reads as
 * installed on that record's runtime. A store that cannot be read is no roles,
 * or, `strict`, throws.
 */
export async function readInstalledRoles(strict = false): Promise<InstalledRoles> {
  const { value: raw, known } = strict ? await getKnown(AGENT_ROLES_KEY) : { value: await get(AGENT_ROLES_KEY), known: true };
  if (!known) throw new Error("The installed agent roles could not be read.");
  const out: InstalledRoles = Object.create(null);
  if (!isRecord(raw)) return out;
  for (const [id, value] of Object.entries(raw)) {
    const safe = safeRoleId(id);
    if (!safe) continue;
    const old = readRecord(value);
    const records: Json = old ? { [old.runtime]: old } : isRecord(value) ? value : {};
    for (const runtime of ["openclaw", "hermes"] as const) {
      const record = readRecord(records[runtime]);
      if (record?.runtime === runtime && record.agentId === roleAgentId(safe)) out[safe] = { ...out[safe], [runtime]: record };
    }
  }
  return out;
}

/** `id`'s record on `runtime` while it is installed there, and not being removed; else null. */
export async function installedRoleRecord(id: string, runtime: AgentRoleRuntime): Promise<InstalledRoleRecord | null> {
  const safe = safeRoleId(id);
  if (!safe) return null;
  const record = (await readInstalledRoles())[safe]?.[runtime];
  return record && !record.removing ? record : null;
}

/** Is `id` installed on `runtime` by the record, and not being removed? */
export async function roleInstalledOn(id: string, runtime: AgentRoleRuntime): Promise<boolean> {
  return (await installedRoleRecord(id, runtime)) !== null;
}

/** Record `id` installed on `record.runtime`; its record on the other runtime stays. Throws when the store cannot be read: what it holds is never written over as none. */
export async function recordRoleInstalled(id: string, record: InstalledRoleRecord): Promise<void> {
  const all = await readInstalledRoles(true);
  await set(AGENT_ROLES_KEY, { ...all, [id]: { ...all[id], [record.runtime]: record } });
}

/** Drop `id`'s record on `runtime` only; its record on the other runtime stays. Throws when the store cannot be read. */
export async function recordRoleRemoved(id: string, runtime: AgentRoleRuntime): Promise<void> {
  const all = await readInstalledRoles(true);
  if (!all[id]?.[runtime]) return;
  const rest: InstalledRoles = { ...all, [id]: { ...all[id] } };
  delete rest[id][runtime];
  if (Object.keys(rest[id]).length === 0) delete rest[id];
  await set(AGENT_ROLES_KEY, rest);
}

/**
 * One install or uninstall at a time (process-local): two clicks never
 * interleave their writes. Per process, not per module instance, like the
 * turns below: the chat route takes it too (src/lib/process-store.ts).
 */
export const withRoleLock = processStore("agent-roles.lock", createSerialLock);

/** How many chat turns of each role are running, by role id (process-local: a restart ends the turns). */
function roleTurns(): Map<string, number> {
  return processStore("agent-roles.turns", () => new Map<string, number>());
}

/**
 * Hold `id`'s install for one running chat turn (TASK-3711), taken inside
 * `withRoleLock` with the read that admitted the turn: until it is given back
 * the role's Hermes install and uninstall answer 409 `role_busy`. The release
 * gives it back once, however often it is called.
 */
export function holdRoleTurn(id: string): () => void {
  roleTurns().set(id, (roleTurns().get(id) ?? 0) + 1);
  let held = true;
  return () => {
    if (!held) return;
    held = false;
    const left = (roleTurns().get(id) ?? 1) - 1;
    if (left > 0) roleTurns().set(id, left);
    else roleTurns().delete(id);
  };
}

/**
 * How long a role's install stays held after a command it dispatched outlived
 * ClawBox's wait (`HermesSlashResult.stillRunning`). ClawBox waited 120 s
 * (`COMMAND_TIMEOUT_MS`, already far past Hermes' own 45 s worker limit), so
 * the command is a long one still working in the role's profile and nothing says
 * when it ends: the install is held as long again, then given back — an Update
 * or Uninstall answers 409 `role_busy`, retryable, for that long and never longer.
 */
export const TIMED_OUT_COMMAND_HOLD_MS = 120_000;

/** `release`, given back only after {@link TIMED_OUT_COMMAND_HOLD_MS}: for a command ClawBox stopped waiting for while it ran. */
export function releaseAfterTimedOutCommand(release: () => void): () => void {
  return () => {
    setTimeout(release, TIMED_OUT_COMMAND_HOLD_MS).unref?.();
  };
}

/** Is a chat turn of `id` running? */
export function roleTurnRunning(id: string): boolean {
  return roleTurns().has(id);
}

// ─── Needs ──────────────────────────────────────────────────────────────────

/** What a role needs on `runtime`, given the skills present and the connections connected there. Pure. */
export function computeRoleNeeds(
  role: AgentRole,
  runtime: AgentRoleRuntime,
  presentSkills: ReadonlySet<string>,
  connected: ReadonlySet<ConnectionId>,
): AgentRoleNeeds {
  const other: AgentRoleRuntime = runtime === "openclaw" ? "hermes" : "openclaw";
  return {
    skills: role.skills.map((skill) => {
      const here = skill[runtime];
      return {
        name: here ?? skill[other] ?? "",
        why: skill.why,
        present: here !== undefined && presentSkills.has(here),
        optional: skill.optional === true,
      };
    }),
    connections: role.connections.map((c) => ({ id: c.id, why: c.why, connected: connected.has(c.id) })),
  };
}

/** The skill names a role's agent is given on `runtime`: the ones present. Pure. */
export function presentRoleSkills(role: AgentRole, runtime: AgentRoleRuntime, presentSkills: ReadonlySet<string>): string[] {
  const names = role.skills.map((s) => s[runtime]).filter((n): n is string => n !== undefined && presentSkills.has(n));
  return [...new Set(names)];
}

/**
 * The agent's SOUL: the role's instructions, then a generated "What you need"
 * section naming every missing skill and connection and telling the agent to
 * say so rather than pretend. Google is not offered while Settings has no card
 * for it (`googleOffered`).
 */
export function roleSoulMarkdown(role: AgentRole, needs: AgentRoleNeeds, googleOffered = googleConnectOffered()): string {
  const lines = [role.persona.instructions.trim(), "", "## What you need", ""];
  const missingSkills = needs.skills.filter((s) => !s.present);
  const missingConnections = needs.connections.filter((c) => !c.connected);
  if (missingSkills.length === 0 && missingConnections.length === 0) {
    lines.push("Everything this role uses is set up on this ClawBox.");
  } else {
    lines.push(
      "Some of what this role uses is not set up on this ClawBox yet. Never pretend to have it or to have used it.",
      "When a request needs one of these, say plainly that it is not set up yet and what it is for, and that the owner can add it on clawbox.local (skills in the App Store, connections in Settings). Then help as far as you can without it.",
      "",
    );
    for (const s of missingSkills) lines.push(`- Skill \`${s.name}\`${s.optional ? " (optional)" : ""}: not installed — ${s.why}`);
    for (const c of missingConnections) {
      // The role's own instructions name Google among what Settings adds, so this takes that back.
      const state = c.id === "google" && !googleOffered
        ? "not available on this ClawBox yet. Settings has nothing to connect it with, whatever is said above: never offer it and never send the owner there for it"
        : "not connected";
      lines.push(`- Connection ${c.id}: ${state} — ${c.why}`);
    }
  }
  const present = needs.skills.filter((s) => s.present).map((s) => `\`${s.name}\``);
  const connectedIds = needs.connections.filter((c) => c.connected).map((c) => c.id);
  if (present.length > 0 || connectedIds.length > 0) {
    lines.push("");
    if (present.length > 0) lines.push(`Ready to use: skills ${present.join(", ")}.`);
    if (connectedIds.length > 0) lines.push(`Connected: ${connectedIds.join(", ")}.`);
  }
  return `${lines.join("\n")}\n`;
}

/**
 * The skills the active runtime has and can run. A listing that fails is none
 * (every skill then reads missing) — or, `strict` (an install), throws: a role
 * is never written with no skills because the listing failed.
 */
export async function readPresentSkills(runtime: AgentRoleRuntime, strict = false): Promise<Set<string>> {
  try {
    if (runtime === "openclaw") {
      const { listSkills } = await import("@/lib/openclaw-skill-info");
      return new Set((await listSkills()).filter((s) => s.eligible).map((s) => s.name));
    }
    const { enumerateInstalledSkills } = await import("@/lib/hermes-skills-server");
    const names = new Set<string>();
    for (const s of await enumerateInstalledSkills({ strict })) {
      if (s.enabled === false || s.incompatible) continue;
      // The folder name only: it is what the installer links the role's skills by.
      names.add(s.id);
    }
    return names;
  } catch (err) {
    if (strict) throw err;
    console.error(`[agent-roles] could not list the ${runtime} skills; every skill reads missing:`, err instanceof Error ? err.message : err);
    return new Set();
  }
}

const PROBE_TIMEOUT_MS = 5_000;

function bounded(probe: () => Promise<boolean>): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    probe().catch(() => false),
    new Promise<boolean>((resolve) => {
      timer = setTimeout(() => resolve(false), PROBE_TIMEOUT_MS);
    }),
  ]).finally(() => clearTimeout(timer));
}

async function probeConnection(id: ConnectionId, runtime: AgentRoleRuntime): Promise<boolean> {
  switch (id) {
    case "email": {
      const { getEmailCredentials } = await import("@/lib/email-config");
      return (await getEmailCredentials()) !== null;
    }
    case "google": {
      const { readGoogleConnectStatus } = await import("@/lib/google-connect");
      return (await readGoogleConnectStatus(null)).connected;
    }
    case "telegram": {
      const { readActiveTelegramBot } = await import("@/lib/telegram-bot-identity");
      return (await readActiveTelegramBot()).token !== null;
    }
    case "whatsapp": {
      if (runtime === "hermes") {
        const { readHermesWhatsappStatus } = await import("@/lib/hermes-whatsapp");
        return (await readHermesWhatsappStatus()).paired;
      }
      const { readOpenclawWhatsappStatus } = await import("@/lib/openclaw-whatsapp");
      return (await readOpenclawWhatsappStatus()).paired;
    }
    case "discord": {
      if (runtime === "hermes") {
        const [{ readHermesEnv }, { DISCORD_TOKEN_ENV_VAR }] = await Promise.all([import("@/lib/hermes-env"), import("@/lib/hermes-discord")]);
        return Boolean((await readHermesEnv())[DISCORD_TOKEN_ENV_VAR]?.trim());
      }
      const { readConfigStrict } = await import("@/lib/openclaw-config");
      const config: unknown = await readConfigStrict();
      const channels = isRecord(config) && isRecord(config.channels) ? config.channels : {};
      const discord = isRecord(channels.discord) ? channels.discord : {};
      return typeof discord.token === "string" && discord.token.trim() !== "" && discord.enabled !== false;
    }
    case "github": {
      const { githubStatus } = await import("@/lib/coding-github");
      return (await githubStatus()).connected;
    }
    default:
      // No integration on the box: always missing.
      return false;
  }
}

/** Which of `ids` the box has connected, each probe bounded; a probe that fails or times out reads missing. */
export async function readConnectedConnections(runtime: AgentRoleRuntime, ids: Iterable<ConnectionId>): Promise<Set<ConnectionId>> {
  const wanted = [...new Set(ids)].filter((id) => CHECKABLE_CONNECTION_IDS.includes(id));
  const answers = await Promise.all(wanted.map((id) => bounded(() => probeConnection(id, runtime))));
  return new Set(wanted.filter((_, i) => answers[i]));
}

/** A role's needs on `runtime`, read from the box now, and the skills its agent is given; throws when the skills could not be listed. */
export async function readRoleState(role: AgentRole, runtime: AgentRoleRuntime): Promise<{ needs: AgentRoleNeeds; skills: string[] }> {
  const [present, connected] = await Promise.all([
    readPresentSkills(runtime, true),
    readConnectedConnections(runtime, role.connections.map((c) => c.id)),
  ]);
  return { needs: computeRoleNeeds(role, runtime, present, connected), skills: presentRoleSkills(role, runtime, present) };
}

// ─── What the routes share ──────────────────────────────────────────────────

/** The active runtime when it is on this box (OpenClaw installed; Hermes' home there), else null. */
export async function availableRoleRuntime(runtime: AgentRoleRuntime): Promise<AgentRoleRuntime | null> {
  if (runtime === "openclaw") {
    const { openclawIsAbsent } = await import("@/lib/openclaw-config");
    return openclawIsAbsent() ? null : "openclaw";
  }
  const { hermesHome } = await import("@/lib/hermes-env");
  return fs.existsSync(hermesHome()) ? "hermes" : null;
}

const NO_STORE = { "Cache-Control": "no-store" };

/** A route failure in the roles API's one shape. */
export function roleFailure(status: number, code: string, error: string, retryable: boolean, more: Record<string, unknown> = {}): NextResponse {
  return NextResponse.json({ ok: false, code, error, retryable, ...more }, { status, headers: NO_STORE });
}

/** A route success, never cached. */
export function roleAnswer(body: Record<string, unknown>): NextResponse {
  return NextResponse.json(body, { headers: NO_STORE });
}

/**
 * The owner's own browser only: anyone else (another user, the agent's
 * bearer) 403 `owner_only` — never 401, which the desktop reads as signed
 * out — and a write from another site 403 `cross_origin`.
 */
export async function roleOwnerRefusal(req: Request, write: boolean): Promise<NextResponse | null> {
  const who = await personSession(req);
  if (!who?.isOwner) return roleFailure(403, "owner_only", "Only the owner of this ClawBox can manage agent roles.", false);
  if (write && !isSameOriginRequest(req)) return roleFailure(403, "cross_origin", "Agent roles can only be changed from this ClawBox's own pages.", false);
  return null;
}

/** The body's `id`, rebuilt from the role id alphabet, or null. */
export async function roleIdOfBody(req: Request): Promise<string | null> {
  try {
    const body: unknown = await req.json();
    return isRecord(body) ? safeRoleId(body.id) : null;
  } catch {
    return null;
  }
}
