"use strict";

// The organisation box's staff rules for production-server.js's user relay
// (scripts/gateway-user-relay.js): a CommonJS entry point cannot import
// TypeScript, so this mirrors src/lib/org-staff-policy.ts over the same table,
// config/org-staff-policy.json, and src/tests/unit/org-staff-policy.test.ts runs
// one case table through both.

const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const table = require("../config/org-staff-policy.json");
const person = table.personOpenclaw;

const STAFF_AGENT_PREFIX = table.agentPrefix;
const STAFF_SLASH_COMMANDS = Object.freeze([...table.slashCommands]);
const USERNAME_RE = /^[a-z_][a-z0-9_-]{0,31}$/;
const COMMAND_WORD_RE = /(?<!\S)\/([A-Za-z][\w-]*)(?=$|[\s:])/g;
const BANG_COMMAND_RE = /^!/;
const RESETS = ["new", "reset"];

/** The OpenClaw agent of one member of staff, or null for a name that is not a username. */
function staffAgentId(username) {
  return typeof username === "string" && USERNAME_RE.test(username) ? `${STAFF_AGENT_PREFIX}${username}` : null;
}

/** The OpenClaw agent of one person on a home box (TASK-4317), or null for a name that is not a username. */
function personAgentId(username) {
  return typeof username === "string" && USERNAME_RE.test(username) ? `${person.agentPrefix}${username}` : null;
}

/** Is this id a person's own agent on a home box? */
function isPersonAgentId(agentId) {
  return typeof agentId === "string" && agentId.startsWith(person.agentPrefix);
}

/** May a member of staff send this chat message? See src/lib/org-staff-policy.ts. */
function staffMessageVerdict(message, options) {
  if (typeof message !== "string") return { ok: true };
  const text = message.trim();
  if (BANG_COMMAND_RE.test(text)) return { ok: false, command: "!" };
  const words = [...text.matchAll(COMMAND_WORD_RE)];
  if (words.length === 0) return { ok: true };
  const leading = text.startsWith("/") ? words[0] : null;
  if (leading) {
    const name = leading[1].toLowerCase();
    if (!STAFF_SLASH_COMMANDS.includes(name)) return { ok: false, command: `/${leading[1]}` };
    if (name === "new" && text.length > leading[0].length) return { ok: false, command: "/new <model>" };
  }
  if (!options || !options.inline) return { ok: true };
  for (const word of words) {
    if (word === leading) continue;
    return { ok: false, command: `/${word[1]}` };
  }
  return { ok: true };
}

function staffCommandRefusal(command) {
  return `${command} is not available on this organisation's ClawBox — ask your administrator. You can use /new and /reasoning.`;
}

function isStaffCatalogueCommand(name) {
  if (typeof name !== "string") return false;
  return STAFF_SLASH_COMMANDS.includes(name.trim().replace(/^\//, "").toLowerCase());
}

/**
 * May a person on a home box send this chat message? A command may only be one
 * of their list, and so may what follows `/new` and `/reset`, which the relay
 * sends on by itself. Read as the core reads it: `[…]` before a command is
 * skipped, and its name ends at white space, `:` or `@`. `/a/path` is no command.
 */
function personMessageVerdict(message) {
  if (typeof message !== "string") return { ok: true };
  let rest = message;
  // What follows a second `/new` is never sent on by the relay: two looks are all there is to judge.
  for (let look = 0; look < 2; look += 1) {
    const text = rest.trim().replace(/^(?:\[[^\]\n]*\]\s*)+/, "");
    if (BANG_COMMAND_RE.test(text)) return { ok: false, command: "!" };
    const match = /^\/([^\s@:]+)/.exec(text);
    if (!match || match[1].includes("/")) return { ok: true };
    const name = match[1].toLowerCase();
    if (!person.slashCommands.includes(name) || (look > 0 && RESETS.includes(name))) return { ok: false, command: `/${match[1]}` };
    if (!RESETS.includes(name)) return { ok: true };
    rest = text.slice(match[0].length).replace(/^(?:@\S*)?\s*:?/, "");
  }
  return { ok: true };
}

// What a person reads when the relay refuses them. src/lib/chat-error-text.ts
// (`ownAssistantRefusal`) knows these sentences and says them in the chat's language.
const SETTING_UP_SENTENCE = "Your assistant is being set up on this ClawBox. Try again in a minute.";
const EARLIER_CHAT_SENTENCE = "This is an earlier conversation. You can read it, but not go on in it. Open a new chat to continue.";
function personCommandRefusal(command) {
  return `${command.slice(0, 40)} is not available in your chat on this ClawBox. Type /help to see what you can use.`;
}

function isPersonCatalogueCommand(name) {
  return typeof name === "string" && person.slashCommands.includes(name.trim().replace(/^\//, "").toLowerCase());
}

/**
 * Is `agentId` configured as a staff agent (or, with the person's lists, as a
 * person's own agent) in this openclaw.json — present in
 * the roster (keyed `agents.entries`, or a legacy `agents.list`) WITH the staff
 * tool allow-list? The relay sends a member's turn only to an agent that
 * passes: a key on an agent the gateway does not have, or one whose policy
 * someone widened, must not run with the core's defaults (every tool).
 */
function staffAgentConfigured(config, agentId) {
  const agents = config && typeof config === "object" ? config.agents : null;
  if (!agents || typeof agents !== "object") return false;
  let entry = null;
  if (agents.entries !== undefined) {
    const entries = agents.entries;
    if (entries && typeof entries === "object" && !Array.isArray(entries)) {
      for (const [id, value] of Object.entries(entries)) {
        if (typeof id === "string" && id.toLowerCase() === agentId) entry = value;
      }
    }
  } else if (Array.isArray(agents.list)) {
    entry = agents.list.find((item) => item && typeof item === "object" && typeof item.id === "string" && item.id.toLowerCase() === agentId) || null;
  }
  if (!entry || typeof entry !== "object") return false;
  const tools = entry.tools;
  if (!tools || typeof tools !== "object" || !Array.isArray(tools.allow)) return false;
  const forPerson = isPersonAgentId(agentId);
  const allowed = new Set(forPerson ? [...person.allow, ...person.mcpTools.map((tool) => `clawbox__${tool}`)] : table.openclaw.allow);
  // Never more than the table names — but for this member's OWN MCP relay
  // entries (TASK-2377, src/lib/staff-mcp.ts `staffEntryName`): a
  // hand-widened allow-list is not staff.
  const mine = staffMcpAllowPrefix(agentId);
  const own = (tool) => mine !== null && tool.startsWith(mine) && /^[a-z0-9_-]+__\*$/.test(tool.slice(mine.length));
  if (!tools.allow.every((tool) => typeof tool === "string" && (allowed.has(tool) || own(tool)))) return false;
  // The entry pins `profile: "full"` so the allow-list is the selection; no
  // `alsoAllow` may widen it.
  if (tools.profile !== "full" || tools.alsoAllow !== undefined) return false;
  const deny = Array.isArray(tools.deny) ? new Set(tools.deny) : new Set();
  return (forPerson ? person : table.openclaw).deny.every((tool) => deny.has(tool));
}

/** The OpenClaw plugin that holds a staff agent's file tools to the member's folder. */
/**
 * The start of every MCP relay entry of one member's agent in its allow-list:
 * `<mcpEntryPrefix><8 hex of the username>-` — src/lib/staff-mcp.ts
 * `userTag`, pinned to it by org-staff-policy.test.ts. Null for an id that is
 * not a staff agent's.
 */
function staffMcpAllowPrefix(agentId) {
  if (typeof agentId !== "string" || !agentId.startsWith(STAFF_AGENT_PREFIX)) return null;
  const name = agentId.slice(STAFF_AGENT_PREFIX.length);
  if (!USERNAME_RE.test(name)) return null;
  const tag = crypto.createHash("sha256").update(`clawbox-staff-mcp:${name}`).digest("hex").slice(0, 8);
  return `${table.mcpEntryPrefix}${tag}-`;
}

const STAFF_GUARD_PLUGIN_ID = "clawbox-staff-guard";

/**
 * Does this openclaw.json load the staff guard? The relay sends a member's
 * turn only while it does: without it the file tools the staff policy allows
 * would reach past the member's folder.
 */
function staffGuardEnabled(config) {
  const entry = config && config.plugins && config.plugins.entries ? config.plugins.entries[STAFF_GUARD_PLUGIN_ID] : null;
  return !!entry && typeof entry === "object" && entry.enabled === true;
}

/** What the guard needs to load and to judge, as gateway-pre-start.sh installs it. */
const STAFF_GUARD_FILES = ["openclaw.plugin.json", "package.json", "index.mjs", "staff-guard.mjs", "org-staff-policy.json"];
/**
 * Beside them, the fingerprint of the copy that passed gateway-pre-start.sh's
 * check (it loads, and refuses a person what it must). The relay starts a
 * person's turn only while the installed files still have it.
 */
const STAFF_GUARD_MARKER = "clawbox-guard-checked";

/** The fingerprint of the guard installed in `dir`; throws when a file of it is missing. */
function staffGuardFingerprint(dir) {
  const sha = (data) => crypto.createHash("sha256").update(data).digest("hex");
  return sha(STAFF_GUARD_FILES.map((name) => sha(fs.readFileSync(path.join(dir, name)))).join("\n"));
}

module.exports = {
  STAFF_GUARD_PLUGIN_ID,
  STAFF_GUARD_MARKER,
  staffGuardEnabled,
  staffGuardFingerprint,
  STAFF_AGENT_PREFIX,
  STAFF_SLASH_COMMANDS,
  staffAgentId,
  staffMessageVerdict,
  staffCommandRefusal,
  isStaffCatalogueCommand,
  staffAgentConfigured,
  staffMcpAllowPrefix,
  SETTING_UP_SENTENCE,
  EARLIER_CHAT_SENTENCE,
  personAgentId,
  isPersonAgentId,
  personMessageVerdict,
  personCommandRefusal,
  isPersonCatalogueCommand,
};
