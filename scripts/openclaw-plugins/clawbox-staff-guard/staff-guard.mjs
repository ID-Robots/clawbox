// The rules of clawbox-staff-guard, pure enough to test: no I/O beyond reading
// the policy table once and resolving symlinks on the paths a call names.
//
// A member of staff's agent (`clawbox-staff-<name>`, src/lib/org-staff-agents.ts)
// already has the staff allow-list as its own tool policy, which the core
// applies before a model is offered a tool. This is the second lock and the
// one the core cannot express:
//
//   * ANY tool the table does not allow is refused here too — a widened entry,
//     a plugin tool the policy was not taught, a model calling a tool it was
//     never offered;
//   * the file tools are held to the member's OWN FOLDER (their workspace,
//     `<OpenClaw home>/staff/<name>`): `write`, `edit` and `apply_patch` may
//     touch nothing else, so no other member's memory, no owner's MEMORY.md,
//     no openclaw.json; `read`, `pdf` and `view_image` may also open the
//     chat's staged attachments THAT ARE THEIRS — the record ClawBox keeps of
//     whose upload each staged file is (src/lib/chat-media-owners.ts), so one
//     member who learns another's attachment path still cannot open it — and
//     nothing on the web.
//
//   * an MCP tool reaches a member's agent only through a server the owner
//     GRANTED to that member (TASK-2377, src/lib/staff-mcp.ts): ClawBox writes
//     one relay entry per member and server (`cbstaff-…`) and records which
//     entries each staff agent may call in `staff-mcp-grants.json` beside this
//     plugin. A call to any other server — `clawbox__*` above all — is
//     refused; a grants file that is missing or unreadable grants nothing.
//
// On a HOME box the same plugin holds each person's own agent
// (`clawbox-person-<name>`, TASK-4317) to the wider list of the table's
// `personOpenclaw`: web, pictures, voice, files, their memory, skills and the
// ClawBox tools named there — see `personToolCallDenyReason`.
//
// Every other agent — the owner's above all — is not this plugin's business,
// with one exception: a call to a member's relay entry (which carries THAT
// member's token) is refused to anyone but that member's agent.

import { closeSync, existsSync, fstatSync, lstatSync, openSync, readFileSync, readlinkSync, realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import os from "node:os";
import path from "node:path";

let table;
/** config/org-staff-policy.json: beside the plugin once installed, at config/ in a checkout. */
export function staffPolicyTable() {
  if (table) return table;
  for (const url of [
    new URL("./org-staff-policy.json", import.meta.url),
    new URL("../../../config/org-staff-policy.json", import.meta.url),
  ]) {
    try {
      const parsed = JSON.parse(readFileSync(url, "utf-8"));
      if (typeof parsed?.agentPrefix === "string" && Array.isArray(parsed?.openclaw?.allow) && Array.isArray(parsed?.personOpenclaw?.allow)) {
        table = parsed;
        return table;
      }
    } catch {
      // the other layout
    }
  }
  throw new Error("clawbox-staff-guard: config/org-staff-policy.json is missing or unreadable");
}

/**
 * Where ClawBox keeps whose upload each staged attachment is
 * (`<CLAWBOX_ROOT>/data/chat-media-owners.json`), as gateway-pre-start.sh
 * recorded it beside the installed plugin; the gateway does not know where
 * ClawBox keeps its data. Undefined when it was not recorded: then no staged
 * file is a member's (fail closed).
 */
const mediaOwnersFile = () => recordedPath("mediaOwners");

/** A path gateway-pre-start.sh recorded beside the plugin: `mediaOwners`, or `checkout`, ClawBox's own folder. */
function recordedPath(name) {
  try {
    const paths = JSON.parse(readFileSync(new URL("./clawbox-paths.json", import.meta.url), "utf-8"));
    return typeof paths?.[name] === "string" && paths[name] ? paths[name] : undefined;
  } catch {
    return undefined;
  }
}

let ownersCache = { file: "", ino: -1, mtimeMs: -1, size: -1, owners: {} };
/**
 * `{ realpath: username }`, re-read when the file changes; `{}` when it cannot
 * be read. ONE open: the stat and the read are both of that descriptor, so
 * what is judged is the file that was looked at, never a path read twice.
 * ClawBox replaces the record by rename (chat-media-owners.ts `writeOwners`),
 * so each write is a new inode, whatever the clock's granularity.
 */
function readMediaOwners(file) {
  let fd;
  try {
    fd = openSync(file, "r");
    const { ino, mtimeMs, size } = fstatSync(fd);
    if (ownersCache.file === file && ownersCache.ino === ino && ownersCache.mtimeMs === mtimeMs && ownersCache.size === size) return ownersCache.owners;
    const parsed = JSON.parse(readFileSync(fd, "utf-8"));
    const owners = parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
    ownersCache = { file, ino, mtimeMs, size, owners };
    return owners;
  } catch {
    return {};
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/**
 * Is `real`, a resolved path below the staging root `rootReal`, recorded as
 * `username`'s upload? The file itself or a folder it sits in below the root
 * (a dropped folder is recorded once, by its root) — the rule of
 * src/lib/chat-media-owners.ts `isMediaOwnedBy`. A file with no record is
 * nobody's to a member.
 */
export function stagedFileOwnedBy(username, real, rootReal, ownersFile) {
  if (!ownersFile) return false;
  const owners = readMediaOwners(ownersFile);
  let current = real;
  for (;;) {
    const rel = path.relative(rootReal, current);
    if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) return false;
    const owner = owners[current];
    if (typeof owner === "string") return owner === username;
    current = path.dirname(current);
  }
}

let grantsCache = { file: "", ino: -1, mtimeMs: -1, size: -1, agents: null };
/**
 * `{ agentId: [entry, …] }` from the grants file, re-read when it changes; null
 * when it cannot be read (then nothing is granted). The same one-descriptor
 * read as the media owners.
 */
export function readStaffMcpGrants(file) {
  let fd;
  try {
    fd = openSync(file, "r");
    const { ino, mtimeMs, size } = fstatSync(fd);
    if (grantsCache.file === file && grantsCache.ino === ino && grantsCache.mtimeMs === mtimeMs && grantsCache.size === size) return grantsCache.agents;
    const parsed = JSON.parse(readFileSync(fd, "utf-8"));
    const agents = parsed && typeof parsed.agents === "object" && !Array.isArray(parsed.agents) ? parsed.agents : null;
    grantsCache = { file, ino, mtimeMs, size, agents };
    return agents;
  } catch {
    return null;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/**
 * Where the grants file may be, in order: in the installed plugin's folder
 * under OpenClaw's state directory — where ClawBox writes it — and beside
 * this module. The state directory comes first because the gateway may load
 * a plugin from a snapshot of its folder taken at start (its plugin
 * "generations"), which a file ClawBox writes later never reaches.
 */
function defaultGrantsFiles(opts) {
  const home = opts.home ?? os.homedir();
  const stateDir = opts.openclawHome ?? process.env.OPENCLAW_STATE_DIR ?? path.join(home, ".openclaw");
  const files = [path.join(stateDir, "extensions", "clawbox-staff-guard", "staff-mcp-grants.json")];
  try {
    files.push(fileURLToPath(new URL("./staff-mcp-grants.json", import.meta.url)));
  } catch {
    // not a file URL
  }
  return [...new Set(files)];
}

/**
 * The MCP server a tool id names, or "" for a tool that is not an MCP tool:
 * `<server>__<tool>` (OpenClaw's own name), or Tool Search's `mcp:<server>:<tool>`.
 */
export function mcpServerOf(toolId) {
  if (typeof toolId !== "string") return "";
  const id = toolId.trim();
  const colon = /^mcp:([^:]+):(.+)$/.exec(id);
  if (colon) return colon[1];
  const at = id.indexOf("__");
  return at > 0 ? id.slice(0, at) : "";
}

const USERNAME_RE = /^[a-z_][a-z0-9_-]{0,31}$/;
/** `personOpenclaw.agentPrefix` of the table, for a call judged while the table cannot be read (pinned by a test). */
export const PERSON_PREFIX = "clawbox-person-";

/** The agent a session key names (`agent:<id>:…`), lower-cased, or "". */
function agentOfKey(key) {
  const m = typeof key === "string" ? /^agent:([^:]+):/.exec(key.trim()) : null;
  return m ? m[1].toLowerCase() : "";
}

/**
 * The member of staff whose agent is making this call, or null for every
 * other agent. The context's `agentId` first; the session key when the host
 * did not fill it in.
 */
export function staffMemberOf(ctx) {
  const prefix = staffPolicyTable().agentPrefix;
  const agentId = callingAgent(ctx);
  if (!agentId.startsWith(prefix)) return null;
  const name = agentId.slice(prefix.length);
  return USERNAME_RE.test(name) ? name : null;
}

function callingAgent(ctx) {
  return typeof ctx?.agentId === "string" && ctx.agentId ? ctx.agentId.toLowerCase() : agentOfKey(ctx?.sessionKey);
}

/** The person whose own agent (home box) is making this call, "" when its name is no username, or null for every other agent. */
function personOf(ctx) {
  const prefix = staffPolicyTable().personOpenclaw.agentPrefix;
  const agentId = callingAgent(ctx);
  if (!agentId.startsWith(prefix)) return null;
  const name = agentId.slice(prefix.length);
  return USERNAME_RE.test(name) ? name : "";
}

/** The real path of `p`, or of its nearest existing ancestor with the rest re-attached. */
function realish(p) {
  let head = path.resolve(p);
  const tail = [];
  for (;;) {
    if (existsSync(head)) {
      try {
        return path.join(realpathSync(head), ...tail.reverse());
      } catch {
        return path.join(head, ...tail.reverse());
      }
    }
    const parent = path.dirname(head);
    if (parent === head) return path.join(head, ...tail.reverse());
    tail.push(path.basename(head));
    head = parent;
  }
}

function inside(child, parent) {
  const rel = path.relative(parent, child);
  return rel === "" || (!!rel && !rel.startsWith("..") && !path.isAbsolute(rel));
}

const URL_RE = /^[a-z][a-z0-9+.-]*:\/\//i;

/** A path a tool was handed, as an absolute path — or `{ url }` when it is not a local file. */
function resolveCandidate(raw, folder, home) {
  // The core's file tools drop an `@` in front of a path before they open it.
  let value = raw.trim().replace(/^@/, "");
  if (/^file:\/\//i.test(value)) {
    try {
      value = decodeURIComponent(new URL(value).pathname);
    } catch {
      return { url: raw };
    }
  } else if (/^data:/i.test(value)) {
    // Inline content (a pasted picture): nothing is fetched and no file is named.
    return { inline: true };
  } else if (URL_RE.test(value)) {
    return { url: raw };
  }
  if (value === "~") value = home;
  else if (value.startsWith("~/")) value = path.join(home, value.slice(2));
  return { path: path.isAbsolute(value) ? value : path.join(folder, value) };
}

/** The keys a file tool names its target under in the pinned core, plus the media tools' own. */
const PATH_KEYS = new Set(["path", "paths", "file_path", "filePath", "file", "files", "target", "destination", "pdf", "pdfs", "image", "images", "url", "urls", "src", "source"]);

function pathParams(params) {
  const out = [];
  if (!params || typeof params !== "object") return out;
  for (const [key, value] of Object.entries(params)) {
    if (!PATH_KEYS.has(key)) continue;
    if (typeof value === "string" && value.trim()) out.push(value);
    if (Array.isArray(value)) for (const item of value) if (typeof item === "string" && item.trim()) out.push(item);
  }
  return out;
}

/** The files an `apply_patch` envelope names, read from its own headers. */
function patchPaths(params) {
  const out = [];
  if (!params || typeof params !== "object") return out;
  for (const value of Object.values(params)) {
    if (typeof value !== "string") continue;
    for (const line of value.split("\n")) {
      const m = /^\*\*\* (?:Add|Update|Delete) File: (.+)$/.exec(line.trim()) || /^\*\*\* Move to: (.+)$/.exec(line.trim());
      if (m) out.push(m[1].trim());
    }
  }
  return out;
}

/**
 * Why a member of staff's tool call is refused, or null to let it run (and
 * null for any agent that is not a member of staff's).
 *
 * `opts.openclawHome` is OpenClaw's state directory; the folder and the
 * attachment directory hang off it. `opts.mediaOwners` is the attachment
 * owner record (default: the one recorded beside the installed plugin).
 */
/**
 * Tool Search's controls (docs/tools/tool-search.md in the pinned core): with
 * `tools.toolSearch` on, a deferred tool — memory search among them — is
 * reached only through these. The catalog they search and describe is already
 * the agent's policy-filtered one, and the final call returns to OpenClaw's
 * normal policy and hooks; the dispatcher is judged here by the tool it names
 * too. OpenClaw 2026.11.3 named the dispatcher `dispatch_action` (its hook sees
 * that name; `tool_call` is its old name, kept for an older core), and the
 * dispatcher itself is force-allowed past an agent's `tools.allow`, so this
 * guard is the only place a member of staff's dispatch is judged.
 */
const TOOL_SEARCH_READS = new Set(["tool_search", "tool_describe"]);
const TOOL_SEARCH_CALLS = new Set(["dispatch_action", "tool_call"]);
/** The dispatcher's own keys: what it names and where the target's arguments sit. */
const DISPATCH_KEYS = new Set(["id", "toolId", "name", "args", "input"]);

/**
 * The id a dispatch names, as given (`openclaw:core:memory_search`,
 * `mcp:docs:search`), or "". Read in the core's own order (`id`, then
 * `toolId`, then `name`) so the guard judges the tool the core will run.
 */
function calledToolId(params) {
  const id = params && typeof params === "object" ? params.id ?? params.toolId ?? params.name : undefined;
  return typeof id === "string" ? id.trim() : "";
}

/**
 * The arguments a dispatch hands its target, as the core reads them: `args`,
 * else `input`, else the keys flattened beside the id (the core repairs those
 * from small models); dotted `args.<key>` entries land on top.
 */
function dispatchedArgs(params) {
  const outer = params && typeof params === "object" ? params : {};
  const isObject = (v) => v && typeof v === "object" && !Array.isArray(v);
  const base = isObject(outer.args) ? { ...outer.args }
    : isObject(outer.input) ? { ...outer.input }
    : Object.fromEntries(Object.entries(outer).filter(([k]) => !DISPATCH_KEYS.has(k) && !k.startsWith("args.")));
  for (const [k, v] of Object.entries(outer)) if (k.startsWith("args.") && k.length > 5) base[k.slice(5)] = v;
  return base;
}

/** The tool a dispatch names (`openclaw:core:memory_search` → `memory_search`), or "". */
function calledTool(params) {
  const id = calledToolId(params);
  if (!id) return "";
  const parts = id.split(":");
  return parts[parts.length - 1];
}

/**
 * The verdict on an MCP tool call (TASK-2377): undefined when the call is not
 * an MCP tool's, null to let it run, a reason to refuse it. `username` is the
 * calling member of staff, or null for any other agent.
 */
function staffMcpVerdict(toolId, username, ctx, opts) {
  const server = mcpServerOf(toolId);
  if (!server) return undefined;
  const prefix = staffPolicyTable().mcpEntryPrefix || "cbstaff-";
  const isRelayEntry = server.toLowerCase().startsWith(prefix);
  if (!username) {
    // The owner's agents: a member's relay entry carries that member's token.
    return isRelayEntry ? `\`${toolId}\` belongs to a member of staff's own assistant` : undefined;
  }
  if (server.toLowerCase() === "clawbox" || !isRelayEntry) return `\`${toolId}\` is not available to members of staff`;
  const files = "mcpGrants" in opts ? [opts.mcpGrants].filter(Boolean) : defaultGrantsFiles(opts);
  let agents = null;
  for (const file of files) {
    agents = readStaffMcpGrants(file);
    if (agents) break;
  }
  const agentId = `${staffPolicyTable().agentPrefix}${username}`;
  const granted = agents && Array.isArray(agents[agentId]) ? agents[agentId] : [];
  return granted.includes(server) ? null : `\`${toolId}\` is not granted to this member of staff`;
}

export function staffToolCallDenyReason(event, ctx, opts = {}) {
  const person = personOf(ctx);
  if (person !== null) return personToolCallDenyReason(event, person, opts);
  const username = staffMemberOf(ctx);
  const outerName = typeof event?.toolName === "string" ? event.toolName : "";
  const dispatching = TOOL_SEARCH_CALLS.has(outerName);
  const outerMcp = staffMcpVerdict(dispatching ? calledToolId(event?.params) : outerName, username, ctx, opts);
  if (!username) return outerMcp ?? null;
  if (outerMcp !== undefined) return outerMcp;
  const policy = staffPolicyTable().openclaw;
  let toolName = outerName;
  if (TOOL_SEARCH_READS.has(toolName)) return null;
  let params = event?.params;
  if (dispatching) {
    const inner = calledTool(params);
    if (!inner) return `\`${outerName}\` without a tool it names`;
    toolName = inner;
    params = dispatchedArgs(params);
    event = { ...event, toolName, params, derivedPaths: undefined };
  }
  if (!policy.allow.includes(toolName)) return `\`${toolName || "this tool"}\` is not available to members of staff`;

  const home = opts.home ?? os.homedir();
  const openclawHome = opts.openclawHome ?? path.join(home, ".openclaw");
  const folder = path.join(openclawHome, "staff", username);
  const folderReal = realish(folder);
  const attachmentsReal = realish(path.join(openclawHome, "media", "chat-attachments"));

  const writing = policy.writeTools.includes(toolName);
  const reading = policy.readTools.includes(toolName);
  if (!writing && !reading) return null;

  let candidates;
  if (writing) {
    const derived = Array.isArray(event?.derivedPaths) ? event.derivedPaths.filter((p) => typeof p === "string" && p.trim()) : [];
    candidates = derived.length > 0 ? derived : toolName === "apply_patch" ? patchPaths(params) : pathParams(params);
    // A write whose target cannot be read off the call is not one this guard
    // can vouch for.
    if (candidates.length === 0) return `\`${toolName}\` without a file it names`;
  } else {
    candidates = pathParams(params);
    // A read whose source cannot be read off the call is not one this guard
    // can vouch for either.
    if (candidates.length === 0) return `\`${toolName}\` without a file it names`;
  }

  for (const raw of candidates) {
    const resolved = resolveCandidate(raw, folder, home);
    if (resolved.inline) continue;
    if (resolved.url !== undefined) return `\`${toolName}\` on ${resolved.url.slice(0, 120)} (nothing on the web)`;
    const real = realish(resolved.path);
    if (inside(real, folderReal)) continue;
    if (reading && inside(real, attachmentsReal)) {
      const ownersFile = "mediaOwners" in opts ? opts.mediaOwners : mediaOwnersFile();
      if (stagedFileOwnedBy(username, real, attachmentsReal, ownersFile)) continue;
      return `\`${toolName}\` on ${raw.slice(0, 200)}, a chat attachment that is not theirs`;
    }
    return `\`${toolName}\` on ${raw.slice(0, 200)}, outside their own folder (${folder})`;
  }
  return null;
}

// ── A person's own agent on a home box (TASK-4317) ──────────────────────────

/** A path with every link on the way followed, also one whose target is not there yet; null when it goes round in circles. */
function followLinks(p) {
  let real = realish(p);
  for (let hop = 0; hop < 40; hop += 1) {
    // `realish` stops at a link that leads to nothing; a write would make the file it names.
    let link = null;
    for (let at = real; path.dirname(at) !== at; at = path.dirname(at)) {
      try {
        if (lstatSync(at).isSymbolicLink()) link = at;
      } catch {
        // nothing there
      }
    }
    if (!link) return real;
    real = realish(path.join(path.resolve(path.dirname(link), readlinkSync(link)), path.relative(link, real)));
  }
  return null;
}

/** The visible folders of ClawBox's own checkout that are everybody's: the projects made in chat, and what it serves anyway. */
const CHECKOUT_SHARED = [path.join("data", "code-projects")];
const CHECKOUT_READABLE = ["public", "docs"];
/** ClawBox's own visible folder in the home: copies of the assistants' state. */
const HARNESS_BACKUPS = "clawbox-harness-backups";

/**
 * May a person's assistant open this file? Theirs: their own folder, and to
 * read, what the chat's media holds that is recorded as theirs. Shared: every
 * folder of the box's home that is not hidden. Never OpenClaw's state, never
 * ClawBox's data. `whole`: the tool walks the folder, so it may not sit above
 * either of those. Judged on the real path.
 */
function personMayOpen(target, { username, writing, whole, home, openclawHome, opts }) {
  const real = followLinks(target);
  if (real === null) return false;
  if (inside(real, realish(path.join(openclawHome, "person", username)))) return true;
  const state = realish(openclawHome);
  if (inside(real, state)) {
    const media = realish(path.join(openclawHome, "media"));
    return !writing && stagedFileOwnedBy(username, real, media, "mediaOwners" in opts ? opts.mediaOwners : mediaOwnersFile());
  }
  const recorded = "checkout" in opts ? opts.checkout : recordedPath("checkout");
  // Without it ClawBox's data could not be told from a shared folder.
  if (!recorded) return false;
  const checkout = realish(recorded);
  const homeReal = realish(home);
  const visibleBelow = (root) => inside(real, root) && !path.relative(root, real).split(path.sep).some((part) => part.startsWith("."));
  if (inside(real, checkout)) {
    return visibleBelow(checkout)
      && [...CHECKOUT_SHARED, ...(writing ? [] : CHECKOUT_READABLE)].some((part) => inside(real, path.join(checkout, part)));
  }
  if (whole && (inside(state, real) || inside(checkout, real))) return false;
  return visibleBelow(homeReal) && !inside(real, path.join(homeReal, HARNESS_BACKUPS));
}

/** The files an `apply_patch` names, or null when a header of it is not one this guard knows. */
function personPatchPaths(params) {
  for (const value of Object.values(params ?? {})) {
    if (typeof value !== "string") continue;
    for (const line of value.split("\n")) {
      if (line.startsWith("***") && !/^\*\*\* (?:(?:Add|Update|Delete) File: \S|Move to: \S|Begin Patch\s*$|End Patch\s*$|End of File\s*$)/.test(line)) return null;
    }
  }
  return patchPaths(params);
}

/** `mcp:clawbox:vault_list` and `clawbox__vault_list` alike as the second; any other id as its last part. */
function dispatchedToolName(params) {
  const mcp = /^mcp:([^:]+):(.+)$/.exec(calledToolId(params));
  return mcp ? `${mcp[1]}__${mcp[2]}` : calledTool(params);
}

/** Why a person's tool call is refused, or null to let it run. */
function personToolCallDenyReason(event, username, opts) {
  if (!username) return "this assistant's person could not be told";
  const policy = staffPolicyTable().personOpenclaw;
  let toolName = typeof event?.toolName === "string" ? event.toolName : "";
  if (TOOL_SEARCH_READS.has(toolName)) return null;
  let params = event?.params;
  let derived = Array.isArray(event?.derivedPaths) ? event.derivedPaths.filter((p) => typeof p === "string" && p.trim()) : [];
  if (TOOL_SEARCH_CALLS.has(toolName)) {
    const inner = dispatchedToolName(params);
    if (!inner) return `\`${toolName}\` without a tool it names`;
    toolName = inner;
    params = dispatchedArgs(params);
    derived = [];
  }
  const ours = toolName.startsWith("clawbox__") ? toolName.slice("clawbox__".length) : null;
  if (!(ours === null ? policy.allow.includes(toolName) : policy.mcpTools.includes(ours))) {
    return `\`${toolName || "this tool"}\` is not available to this person's assistant`;
  }

  const home = opts.home ?? os.homedir();
  const openclawHome = opts.openclawHome ?? path.join(home, ".openclaw");
  const writing = ours === null && policy.writeTools.includes(toolName);
  let candidates;
  if (ours !== null) {
    const named = policy.pathArgs[ours];
    if (!named) return null;
    candidates = named.flatMap((key) => params?.[key] ?? []).filter((value) => typeof value === "string" && value.trim());
  } else if (writing) {
    const patched = toolName === "apply_patch" ? personPatchPaths(params) : pathParams(params);
    candidates = patched && [...patched, ...derived];
    if (!candidates?.length) return `\`${toolName}\` without a file it names`;
  } else if (policy.readTools.includes(toolName)) {
    candidates = [...pathParams(params), ...derived];
    // A new picture is drawn from words alone, and a folder is listed from the person's own.
    if (candidates.length === 0 && (toolName === "read" || toolName === "view_image" || toolName === "pdf")) return `\`${toolName}\` without a file it names`;
  } else {
    return null;
  }

  // ClawBox's own tools read a relative path from the home, as the Files app does; the core's from the workspace.
  const base = ours === null ? path.join(openclawHome, "person", username) : home;
  for (const raw of candidates) {
    const resolved = resolveCandidate(raw, base, home);
    if (resolved.inline) continue;
    if (resolved.url !== undefined) {
      if (ours === null && policy.urlTools.includes(toolName) && /^@?https?:\/\//i.test(resolved.url.trim())) continue;
      return `\`${toolName}\` on ${raw.slice(0, 200)}, which is no file of theirs`;
    }
    const whole = ours !== null && policy.folderTools.includes(ours);
    if (!personMayOpen(resolved.path, { username, writing, whole, home, openclawHome, opts })) {
      return `\`${toolName}\` on ${raw.slice(0, 200)}, which is neither a shared folder nor theirs`;
    }
  }
  return null;
}

/** The office documents the chat stages with their text beside them (src/lib/office-documents.ts). */
const OFFICE_EXTENSIONS = new Set([".docx", ".xlsx", ".pptx", ".odt", ".ods"]);

/**
 * A member's `read` of an office document THEY attached in chat, pointed at
 * the text ClawBox took out of it when it was staged (`<file>.txt`, written by
 * src/app/setup-api/chat/attachments/route.ts and recorded as theirs). The
 * core's `read` refuses a .docx or .xlsx as a binary document and asks for a
 * converter; the owner's agent has its shell for that, a member's has none.
 * The new params, or null to leave the call as it is. Only for a call
 * `staffToolCallDenyReason` let through, and only when the document and its
 * text are both recorded as this member's own upload.
 */
export function staffOfficeReadParams(event, ctx, opts = {}) {
  const person = personOf(ctx);
  const username = person ?? staffMemberOf(ctx);
  const params = event?.params;
  if (!username || event?.toolName !== "read" || !params || typeof params !== "object") return null;
  const key = ["path", "file_path", "filePath", "file"].find((k) => typeof params[k] === "string" && params[k].trim());
  if (!key) return null;
  const home = opts.home ?? os.homedir();
  const openclawHome = opts.openclawHome ?? path.join(home, ".openclaw");
  const resolved = resolveCandidate(params[key], path.join(openclawHome, person === null ? "staff" : "person", username), home);
  if (!resolved.path || !OFFICE_EXTENSIONS.has(path.extname(resolved.path).toLowerCase())) return null;
  const real = realish(resolved.path);
  const text = `${real}.txt`;
  const attachmentsReal = realish(path.join(openclawHome, "media", "chat-attachments"));
  const ownersFile = "mediaOwners" in opts ? opts.mediaOwners : mediaOwnersFile();
  try {
    if (!lstatSync(text).isFile()) return null;
  } catch {
    return null;
  }
  if (!stagedFileOwnedBy(username, real, attachmentsReal, ownersFile) || !stagedFileOwnedBy(username, text, attachmentsReal, ownersFile)) return null;
  return { ...params, [key]: text };
}

/** The refusal the agent is handed: what to tell the member of staff, or on a home box the person. */
export function staffDenyMessage(reason, ctx) {
  if (callingAgent(ctx).startsWith(PERSON_PREFIX)) {
    return (
      `Blocked by ClawBox: ${reason}. This assistant belongs to one person on a shared ClawBox. It can `
      + `search the web, make pictures, speak, keep its own memory, use its skills, and work with the shared `
      + `folders and its own folder. It has no shell, browser control, sub-agents, automations, box `
      + `passwords or other people's files. Do not retry or look for another way; tell the user plainly `
      + `that this is not available to them here and that the owner of this ClawBox can do it.`
    );
  }
  return (
    `Blocked by ClawBox: ${reason}. On this organisation's ClawBox a member of staff's assistant `
    + `answers questions, reads the files they attach, keeps their own memory and writes files only `
    + `into their own folder; it has no web, browser, shell, messages, automations, sub-agents or `
    + `system settings. Do not retry or look for another way; tell the user plainly that this is not `
    + `available to them here and that their administrator can do it.`
  );
}
