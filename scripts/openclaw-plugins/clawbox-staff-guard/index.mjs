// ClawBox's staff guard, as an OpenClaw plugin (TASK-2444, TASK-2445).
//
// WHAT IT IS FOR. On an organisation box (org_mode, src/lib/org-mode.ts) every
// member of staff talks to an agent of their own, `clawbox-staff-<name>`
// (src/lib/org-staff-agents.ts), whose tool policy is the staff allow-list of
// config/org-staff-policy.json. That policy is the core's and comes first; this
// hook is the part of the rule the core's policy cannot say — a file tool may
// write only inside the member's own folder, and read only there or in the
// chat's staged attachments — and a second refusal of every tool the table
// does not name, so a policy someone widened by hand is still not a way out.
//
// THE SEAM IS THE CORE'S OWN, the same as clawbox-path-guard's:
// `before_tool_call`, `{ block: true, blockReason }` (docs/plugins/hooks/
// tool-policy.md in the pinned core), with `ctx.agentId` / `ctx.sessionKey`
// saying whose agent is calling. Installed and enabled by gateway-pre-start.sh
// beside the other hook plugins, with the policy table copied in beside it.
//
// Every agent that is not a member of staff's — the owner's — gets "no
// opinion" from that rule.
//
// CONTACTS (TASK-4226). On every box, a turn of somebody in a chat app who is not
// the owner runs no commands and opens no files, unless the owner allowed it. The
// core does that by its own setting per person; contact-tools.mjs is for people
// with no setting yet, and for what the setting cannot say.

import { fileURLToPath } from "node:url";
import path from "node:path";
import { contactDenyMessage, contactDenyReason, heldTurn, withoutFiles } from "./contact-tools.mjs";
import { staffDenyMessage, staffOfficeReadParams, staffToolCallDenyReason } from "./staff-guard.mjs";

const PLUGIN_ID = "clawbox-staff-guard";

/**
 * OpenClaw's state directory: the plugin is installed at
 * `<state dir>/extensions/clawbox-staff-guard/`, so it is two levels up —
 * whatever HOME or OPENCLAW_HOME the gateway was started with.
 */
function openclawHomeOf(moduleUrl) {
  const here = path.dirname(fileURLToPath(moduleUrl));
  return path.basename(path.dirname(here)) === "extensions" ? path.dirname(path.dirname(here)) : undefined;
}

const OPENCLAW_HOME = openclawHomeOf(import.meta.url);

/**
 * The hook. Never throws: a guard that throws is skipped by the dispatcher
 * (fail-open), so every failure to judge a staff call is a refusal instead.
 */
export function onBeforeToolCall(event, ctx) {
  let reason;
  try {
    reason = staffToolCallDenyReason(event, ctx, OPENCLAW_HOME ? { openclawHome: OPENCLAW_HOME } : {});
  } catch (err) {
    // Only a staff call can get here with a table that would not load, and
    // a member's call that cannot be judged is not run.
    reason = `the staff policy could not be read (${err instanceof Error ? err.message : String(err)})`;
    const agent = typeof ctx?.agentId === "string" ? ctx.agentId : String(ctx?.sessionKey ?? "");
    if (!agent.toLowerCase().includes("clawbox-staff-")) return undefined;
  }
  if (reason) return { block: true, blockReason: staffDenyMessage(reason) };
  // A member's own office upload is read as the text ClawBox took out of it.
  try {
    const params = staffOfficeReadParams(event, ctx, OPENCLAW_HOME ? { openclawHome: OPENCLAW_HOME } : {});
    return params ? { params } : undefined;
  } catch {
    return undefined;
  }
}

/**
 * How each run is held, by run id. The model reaches most tools through the
 * core's dispatcher: that call names who asked, the one it makes to the tool
 * itself does not. A run a contact had a word in stays held: a call of theirs may
 * still be on its way. Bounded: the oldest go first.
 */
const runs = new Map();

function heldRun(ctx, config) {
  const known = ctx?.runId ? runs.get(ctx.runId) : undefined;
  if (known?.held || (known && !ctx.requester)) return known.held;
  const held = heldTurn(ctx ?? {}, config, OPENCLAW_HOME);
  if (ctx?.runId && ctx.requester) {
    runs.set(ctx.runId, { held });
    if (runs.size > 200) runs.delete(runs.keys().next().value);
  }
  return held;
}

/** The hook for contacts. `readConfig` throws when the gateway has no config to give. */
export function onContactToolCall(event, ctx, readConfig) {
  let reason;
  try {
    const held = heldRun(ctx, readConfig());
    reason = held && contactDenyReason(held, event);
  } catch (err) {
    // Who is asking could not be looked up: held in a chat app, never on the desktop.
    const asker = ctx?.requester;
    const inChatApp = asker?.channel ? asker.channel !== "webchat" : /^agent:[^:]+:(?:[^:]+:){0,2}(?:direct|dm|group|channel):/i.test(ctx?.sessionKey ?? "");
    if (!inChatApp || asker?.senderIsOwner === true) return undefined;
    reason = `who is asking could not be checked (${err instanceof Error ? err.message : String(err)})`;
  }
  return reason ? { block: true, blockReason: contactDenyMessage(reason) } : undefined;
}

/** A reply to a contact carries no file of the box, whoever wrote its path into the text. */
export function onContactReply(event, ctx, readConfig) {
  const channelId = String(ctx?.channelId ?? "").split(":")[0];
  const payload = event?.payload;
  if (!payload || event.channel === "webchat" || (channelId || event.channel || "webchat") === "webchat") return undefined;
  let held;
  try {
    const requester = ctx?.senderId ? { channel: channelId || event.channel, senderId: ctx.senderId } : undefined;
    held = heldTurn({ requester, sessionKey: ctx?.sessionKey ?? event.sessionKey, channelId }, readConfig(), OPENCLAW_HOME);
  } catch {
    held = true;
  }
  const next = held ? withoutFiles(payload, OPENCLAW_HOME) : null;
  return next ? { payload: next } : undefined;
}

const clawboxStaffGuardPlugin = {
  id: PLUGIN_ID,
  name: "ClawBox staff guard",
  description: "On an organisation ClawBox, holds a member of staff's agent to the staff tool allow-list and its file tools to that member's own folder; on every ClawBox, keeps commands and files from chat-app contacts the owner has not allowed them.",
  register(api) {
    api.on("before_tool_call", onBeforeToolCall);
    const readConfig = () => api.runtime?.config?.current?.() ?? api.config;
    api.on("before_tool_call", (event, ctx) => onContactToolCall(event, ctx, readConfig));
    api.on("reply_payload_sending", (event, ctx) => onContactReply(event, ctx, readConfig));
  },
};

export default clawboxStaffGuardPlugin;
