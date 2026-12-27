/**
 * Agent roles (TASK-3711): ready assistants the owner installs in one click —
 * a persona, the skills it needs, the connections it works best with and a
 * first task. Client-safe: no Node imports. This header is THE CONTRACT the
 * role files, the installers, the routes and the store section share.
 *
 * ── A role file: config/agent-roles/<id>.json, one role per file ──────────────
 *
 *   {
 *     "id": "customer-support",        // a-z0-9 with inner dashes, 1-40; = the file name
 *     "version": 1,                    // integer >= 1; raise it when the role changes
 *     "name": "Customer support",      // the store card's title (1-60, one line)
 *     "tagline": "Answers customers…", // one line under the title (1-120)
 *     "description": "…",              // the detail page's text (1-1000, may hold new lines)
 *     "icon": "support_agent",         // a Material Symbols name: a-z0-9 and _, 1-64
 *     "persona": {
 *       "name": "Sam",                 // what the agent calls itself (1-60, one line)
 *       "instructions": "…"            // markdown, the agent's SOUL (1-8000)
 *     },
 *     "skills": [                      // 0-20; each names the skill on one runtime or both
 *       { "openclaw": "himalaya", "hermes": "himalaya", "why": "reads and drafts e-mail", "optional": true }
 *     ],
 *     "connections": [                 // 0-10; ids from CONNECTION_IDS, each once
 *       { "id": "email", "why": "to read and answer the support inbox" }
 *     ],
 *     "firstTask": "…"                 // the first chat message the owner is offered (1-500)
 *   }
 *
 * Parsed strictly by {@link parseAgentRole}: an unknown key, a wrong type, a
 * value out of bounds or a duplicate is an error, never repaired. A skill name
 * follows the skill folder alphabet (`A-Za-z0-9_.-`, 1-64, no leading `.` or
 * `-`); `why` is one line of 1-300. A skill without `optional: true` is one the
 * role relies on. A role never PROMISES a skill or a connection: what the box
 * lacks is named in the agent's own instructions ("What you need") and in the
 * store's `needs`, and the agent says so when asked for it.
 *
 * ── The API (owner only; 403 owner_only, never 401; POST same-origin) ─────────
 *
 *   GET  /setup-api/agent-roles
 *     → { runtime: "openclaw" | "hermes", roles: AgentRoleListing[] }
 *   POST /setup-api/agent-roles/install   { id }
 *     → { ok: true, id, agentId, needs: AgentRoleNeeds }
 *   POST /setup-api/agent-roles/uninstall { id, deleteFiles?, runtime?, install? }
 *     → { ok: true, id, removed: true, kept? } — `kept` names the folder (as the
 *     Files app shows it, under {@link KEPT_ROLE_FILES_DIR}) the files the role
 *     or the owner made in the role's folder were put in; absent when there were none
 *   Failure: { ok: false, code, error, retryable } — 400 invalid_role_id,
 *   404 unknown_role, 409 not_installed, 503 runtime_unavailable; also
 *   403 owner_only / cross_origin, 409 profile_conflict (Hermes: a profile of
 *   that name exists that ClawBox did not make — on uninstall, one whose
 *   marker no longer names the role: nothing removed, the record kept),
 *   409 role_busy (Hermes: a turn of the role's chat, or on uninstall a
 *   scheduled job of the role, is running; retryable),
 *   409 files_to_confirm (uninstall: `files`, by their path in the role's folder,
 *   seem to hold a credential (by name, folder or text) and would be deleted:
 *   nothing was removed; asked again with exactly those in `deleteFiles` it goes
 *   on, and a list that changed since is answered the same way), 409 role_changed
 *   (uninstall: another install or runtime is there than the `runtime` and
 *   `install` of the listing the confirmation was shown for),
 *   500 files_not_kept (those files could not be put aside: none was removed;
 *   retryable), 500 install_failed /
 *   uninstall_failed / list_failed (retryable).
 *   `installed` is true when the role is recorded as installed on the ACTIVE
 *   runtime; a role installed on the other runtime of a dual box reads false
 *   there and is uninstalled from that runtime.
 *
 * ── The agent a role becomes ──────────────────────────────────────────────────
 *
 *   agentId = roleAgentId(id) = "clawbox-role-<id>", on both runtimes:
 *   OpenClaw `agents.entries["clawbox-role-<id>"]` (workspace
 *   <OpenClaw home>/roles/<id>); Hermes the profile
 *   ~/.hermes/profiles/clawbox-role-<id>.
 *
 * ── A role chat ───────────────────────────────────────────────────────────────
 *
 *   The store asks the desktop to open one with a window event:
 *   `window.dispatchEvent(new CustomEvent(OPEN_AGENT_ROLE_CHAT_EVENT, { detail }))`,
 *   detail {@link OpenAgentRoleChatDetail} = { agentId, roleId, name, firstTask }.
 *   It opens as a tab of the owner's chat (ChatPopup):
 *   - OpenClaw: a gateway session minted from `agent:clawbox-role-<id>:main`
 *     (`agent:clawbox-role-<id>:clawbox-<tab>`) — the gateway routes an
 *     `agent:<id>:…` key to that agent; no ClawBox route.
 *   - Hermes: the tab's key is minted from the main chat's like any tab's
 *     (`desktop-<tab>`), and the tab carries `agent: "clawbox-role-<id>"`; its
 *     turns are POST /setup-api/hermes/chat with that `sessionKey` and `agent`
 *     (the owner's turns only): the turn runs on the role's profile, created
 *     and resumed there. A role that is not
 *     installed is answered 404 `role_not_installed`; `agent` from anyone but
 *     the owner 403 `owner_only`; an `agent` that is no role id 400 `invalid_agent`.
 *     The tab reads the identity of the install it talks to from the listing
 *     (`install`, the record's `installedAt`: kept by an Update, new for an
 *     install after an uninstall) and sends it as `install` with every turn and
 *     with its Stop (DELETE …/hermes/chat?agent=…&install=…). A typed /new or
 *     /reset and a Stop that name another install, or none, are answered 409
 *     `role_changed` before anything is stopped or cleared: a page that was
 *     open before the role was installed again never acts on its replacement.
 *     The transcript DELETE of its reset and close (DELETE /setup-api/chat/history)
 *     carries the same two, and is refused the same way.
 */

/** A connection a role can suggest. The first five the box can check; the rest it has no integration for, so they always read missing. */
export const CONNECTION_IDS = [
  "email",
  "google",
  "telegram",
  "whatsapp",
  "discord",
  "github",
  "shopify",
  "slack",
  "hubspot",
  "salesforce",
  "linkedin",
  "x",
  "instagram",
  "facebook",
  "notion",
  "quickbooks",
  "xero",
  "stripe",
  "home-assistant",
  "zoom",
] as const;

export type ConnectionId = (typeof CONNECTION_IDS)[number];

/** The connections ClawBox can tell connected from missing; every other id always reads missing. */
export const CHECKABLE_CONNECTION_IDS: readonly ConnectionId[] = ["email", "google", "telegram", "whatsapp", "discord", "github"];

/** The prefix of every agent (OpenClaw) and profile (Hermes) a role becomes. */
export const ROLE_AGENT_PREFIX = "clawbox-role-";

/** Where an uninstall puts the files a role made for the owner, as the Files app shows it (src/lib/agent-role-files.ts). */
export const KEPT_ROLE_FILES_DIR = "Documents/Agent roles";

/** The window event that opens a role's chat. */
export const OPEN_AGENT_ROLE_CHAT_EVENT = "clawbox:open-agent-role-chat";

export interface OpenAgentRoleChatDetail {
  agentId: string;
  roleId: string;
  /** The role's display name (the persona's name is the agent's own). */
  name: string;
  firstTask: string;
}

export interface AgentRoleSkill {
  openclaw?: string;
  hermes?: string;
  why: string;
  optional?: boolean;
}

export interface AgentRoleConnection {
  id: ConnectionId;
  why: string;
}

export interface AgentRole {
  id: string;
  version: number;
  name: string;
  tagline: string;
  description: string;
  icon: string;
  persona: { name: string; instructions: string };
  skills: AgentRoleSkill[];
  connections: AgentRoleConnection[];
  firstTask: string;
}

export interface AgentRoleSkillNeed {
  /** The skill's name on the active runtime; a skill the role names only for the other runtime is listed by that name, missing. */
  name: string;
  why: string;
  present: boolean;
  optional: boolean;
}

export interface AgentRoleConnectionNeed {
  id: ConnectionId;
  why: string;
  connected: boolean;
}

export interface AgentRoleNeeds {
  skills: AgentRoleSkillNeed[];
  connections: AgentRoleConnectionNeed[];
}

/** One row of GET /setup-api/agent-roles. */
export interface AgentRoleListing extends AgentRole {
  agentId: string;
  installed: boolean;
  /** The identity of the install recorded on the active runtime (TASK-3711), while `installed`: what a role tab names in its reset and Stop. */
  install?: number;
  /** While `installed`: its removal or refresh was cut short, so it cannot be chatted with until Update or Uninstall finishes it. */
  removing?: boolean;
  needs: AgentRoleNeeds;
}

export type AgentRoleRuntime = "openclaw" | "hermes";

export type ParseAgentRoleResult = { role: AgentRole; errors?: undefined } | { role?: undefined; errors: string[] };

export const ROLE_ID_MAX = 40;
export const PERSONA_INSTRUCTIONS_MAX = 8000;
const MAX_SKILLS = 20;
const MAX_CONNECTIONS = 10;

const ROLE_ID_ALPHABET = "abcdefghijklmnopqrstuvwxyz0123456789-";
const SKILL_NAME_ALPHABET = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789_.-";

/**
 * A role id REBUILT from its alphabet (a-z, 0-9, inner single dashes, 1-40),
 * or null. Every id that reaches a path is this function's output, never the
 * caller's string (CodeQL js/path-injection).
 */
export function safeRoleId(value: unknown): string | null {
  if (typeof value !== "string" || value.length < 1 || value.length > ROLE_ID_MAX) return null;
  let safe = "";
  for (const ch of value) {
    const at = ROLE_ID_ALPHABET.indexOf(ch);
    if (at < 0) return null;
    safe += ROLE_ID_ALPHABET[at];
  }
  if (safe.startsWith("-") || safe.endsWith("-") || safe.includes("--")) return null;
  return safe;
}

/** A skill name rebuilt from the skill folder alphabet, or null. */
export function safeRoleSkillName(value: unknown): string | null {
  if (typeof value !== "string" || value.length < 1 || value.length > 64) return null;
  if (value[0] === "." || value[0] === "-") return null;
  let safe = "";
  for (const ch of value) {
    const at = SKILL_NAME_ALPHABET.indexOf(ch);
    if (at < 0) return null;
    safe += SKILL_NAME_ALPHABET[at];
  }
  return safe;
}

/** The agent (OpenClaw) and profile (Hermes) id of a role: `clawbox-role-<id>`. Throws on an id that is not a role id. */
export function roleAgentId(id: string): string {
  const safe = safeRoleId(id);
  if (!safe) throw new Error(`Not an agent role id: ${JSON.stringify(id)}`);
  return `${ROLE_AGENT_PREFIX}${safe}`;
}

/** The role id an agent or profile id names (`clawbox-role-<id>`), rebuilt from the alphabet, or null. */
export function roleIdFromAgentId(agentId: unknown): string | null {
  if (typeof agentId !== "string" || !agentId.startsWith(ROLE_AGENT_PREFIX)) return null;
  return safeRoleId(agentId.slice(ROLE_AGENT_PREFIX.length));
}

/** Is this one of ClawBox's role agents/profiles? */
export function isRoleAgentId(agentId: unknown): boolean {
  return roleIdFromAgentId(agentId) !== null;
}

function isConnectionId(value: unknown): value is ConnectionId {
  return typeof value === "string" && (CONNECTION_IDS as readonly string[]).includes(value);
}

type Json = Record<string, unknown>;

function isRecord(value: unknown): value is Json {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

// Control characters: none at all on one line; a multi-line text keeps \n and \t.
const CONTROL_ANY = /[\u0000-\u001f\u007f]/;
const CONTROL_MULTILINE = /[\u0000-\u0008\u000b-\u001f\u007f]/;

/**
 * A role file's content as an {@link AgentRole}, or every reason it is not one.
 * Strict: nothing is repaired, unknown keys are errors.
 */
export function parseAgentRole(value: unknown): ParseAgentRoleResult {
  const errors: string[] = [];
  if (!isRecord(value)) return { errors: ["the role must be a JSON object"] };

  const unknownKeys = (obj: Json, allowed: readonly string[], where: string) => {
    for (const key of Object.keys(obj)) if (!allowed.includes(key)) errors.push(`${where}${key}: unknown key`);
  };
  const text = (obj: Json, key: string, where: string, max: number, multiline: boolean): string => {
    const v = obj[key];
    if (typeof v !== "string") {
      errors.push(`${where}${key}: must be a string`);
      return "";
    }
    if (!v.trim()) errors.push(`${where}${key}: must not be empty`);
    else if (v.length > max) errors.push(`${where}${key}: at most ${max} characters`);
    else if ((multiline ? CONTROL_MULTILINE : CONTROL_ANY).test(v)) errors.push(`${where}${key}: ${multiline ? "control characters are not allowed" : "must be one line"}`);
    return v;
  };

  unknownKeys(value, ["id", "version", "name", "tagline", "description", "icon", "persona", "skills", "connections", "firstTask"], "");

  const id = safeRoleId(value.id);
  if (!id) errors.push("id: a-z and 0-9 with single inner dashes, 1-40 characters");
  const version = value.version;
  if (typeof version !== "number" || !Number.isInteger(version) || version < 1) errors.push("version: an integer of at least 1");
  const name = text(value, "name", "", 60, false);
  const tagline = text(value, "tagline", "", 120, false);
  const description = text(value, "description", "", 1000, true);
  const icon = value.icon;
  if (typeof icon !== "string" || !/^[a-z0-9_]{1,64}$/.test(icon)) errors.push("icon: a Material Symbols name (a-z, 0-9 and _)");

  let persona: AgentRole["persona"] = { name: "", instructions: "" };
  if (!isRecord(value.persona)) {
    errors.push("persona: must be an object with name and instructions");
  } else {
    unknownKeys(value.persona, ["name", "instructions"], "persona.");
    persona = {
      name: text(value.persona, "name", "persona.", 60, false),
      instructions: text(value.persona, "instructions", "persona.", PERSONA_INSTRUCTIONS_MAX, true),
    };
  }

  const skills: AgentRoleSkill[] = [];
  if (!Array.isArray(value.skills)) {
    errors.push("skills: must be a list");
  } else {
    if (value.skills.length > MAX_SKILLS) errors.push(`skills: at most ${MAX_SKILLS}`);
    const seen = { openclaw: new Set<string>(), hermes: new Set<string>() };
    value.skills.forEach((raw, i) => {
      const where = `skills[${i}].`;
      if (!isRecord(raw)) {
        errors.push(`skills[${i}]: must be an object`);
        return;
      }
      unknownKeys(raw, ["openclaw", "hermes", "why", "optional"], where);
      const skill: AgentRoleSkill = { why: text(raw, "why", where, 300, false) };
      for (const runtime of ["openclaw", "hermes"] as const) {
        if (raw[runtime] === undefined) continue;
        const safe = safeRoleSkillName(raw[runtime]);
        if (!safe) {
          errors.push(`${where}${runtime}: a skill name (A-Z, a-z, 0-9, _ . -; 1-64; no leading . or -)`);
          continue;
        }
        if (seen[runtime].has(safe)) errors.push(`${where}${runtime}: ${safe} is listed twice`);
        seen[runtime].add(safe);
        skill[runtime] = safe;
      }
      if (raw.openclaw === undefined && raw.hermes === undefined) errors.push(`skills[${i}]: name the skill for openclaw, hermes or both`);
      if (raw.optional !== undefined) {
        if (typeof raw.optional !== "boolean") errors.push(`${where}optional: must be true or false`);
        else if (raw.optional) skill.optional = true;
      }
      skills.push(skill);
    });
  }

  const connections: AgentRoleConnection[] = [];
  if (!Array.isArray(value.connections)) {
    errors.push("connections: must be a list");
  } else {
    if (value.connections.length > MAX_CONNECTIONS) errors.push(`connections: at most ${MAX_CONNECTIONS}`);
    const seen = new Set<string>();
    value.connections.forEach((raw, i) => {
      const where = `connections[${i}].`;
      if (!isRecord(raw)) {
        errors.push(`connections[${i}]: must be an object`);
        return;
      }
      unknownKeys(raw, ["id", "why"], where);
      const why = text(raw, "why", where, 300, false);
      if (!isConnectionId(raw.id)) {
        errors.push(`${where}id: one of ${CONNECTION_IDS.join(", ")}`);
        return;
      }
      if (seen.has(raw.id)) errors.push(`${where}id: ${raw.id} is listed twice`);
      seen.add(raw.id);
      connections.push({ id: raw.id, why });
    });
  }

  const firstTask = text(value, "firstTask", "", 500, true);

  if (errors.length > 0 || !id) return { errors };
  return {
    role: {
      id,
      version: version as number,
      name,
      tagline,
      description,
      icon: icon as string,
      persona,
      skills,
      connections,
      firstTask,
    },
  };
}
