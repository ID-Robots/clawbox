// Lean mode for the on-device model, as an OpenClaw plugin.
//
// WHAT IT IS FOR. When a turn runs on the llama.cpp model on the box (Gemma 4
// E2B, ~2B parameters), it gets a short system prompt — who it is, answer in the
// language of the user's last message, act instead of asking, keep it short —
// and six tools instead of OpenClaw's full prompt and catalog. Every other turn,
// on any cloud model, is untouched, so switching back to a cloud model restores
// the full prompt and tool set with no config change. See local-lean.mjs.
//
// HARNESS FIRST. The pinned core has no per-model prompt setting: the prompt
// mode is chosen per run and is not user-facing config. Its documented seam for
// "replace or narrow the prompt and tools of one turn" is the typed
// `before_prompt_build` hook, which may return `systemPrompt` and `toolsAllow`
// (docs/plugins/hooks/prompt-and-session.md), and whose context names the
// attempt's own provider (`modelProviderId`) — the same hook the user-language
// and Prime Radiant core plugins ride. `tools.byProvider` could narrow the tools
// alone, but the prompt names the exact tools it teaches, so both come from one
// place. From OpenClaw 2026.11.5 the hook's `toolsAllow` only narrows which
// tools may be CALLED (the core still sizes the turn from its whole catalog, and
// a 32k-window turn overflowed before the model was asked), so
// gateway-pre-start.sh also writes LEAN_TOOLS as `tools.byProvider.llamacpp`.
// OpenClaw's Tool Search stays as it is: it is global, and turning it off
// for the local model would turn it off for every cloud model too.
//
// A non-bundled plugin's `before_prompt_build` needs
// `plugins.entries.<id>.hooks.allowConversationAccess: true`; gateway-pre-start.sh
// writes it when it installs this plugin. The handler reads the current message
// only to tell which language it is in.

import { createHash, createHmac, randomBytes } from "node:crypto";
import { mkdir, rename, writeFile } from "node:fs/promises";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { codingOffered, codingRunTask, isGuest, isLeanTurn, promptBuild, turnNote, turnProvider, withConversation, withTurnNote } from "./local-lean.mjs";

/** The plugin id, which must match `openclaw.plugin.json` and the config key. */
const PLUGIN_ID = "clawbox-local-lean";

/** The config in force now — the runtime snapshot, which follows a config reload — or the one registration saw. */
function currentConfig(api) {
  try {
    return api?.runtime?.config?.current?.() ?? api?.config ?? null;
  } catch {
    return api?.config ?? null;
  }
}

/** The assistant's MCP bearer, as the MCP server reads it. */
function mcpToken() {
  const root = process.env.CLAWBOX_ROOT || "/home/clawbox/clawbox";
  return (process.env.CLAWBOX_MCP_TOKEN || readFileSync(join(root, "data", ".mcp-token"), "utf8")).trim();
}

/**
 * Who each run is from, by run id. The model calls an MCP tool through
 * OpenClaw's dispatcher: that call names the requester, and the one it makes to
 * the tool itself does not. A run a guest had a word in stays a guest's: a
 * call of theirs may still be on its way. Bounded: the oldest go first.
 */
const requesters = new Map();
function requesterOf(ctx) {
  const kept = requesters.get(ctx?.runId);
  if (!ctx?.requester || !ctx.runId) return ctx?.requester ?? kept;
  const requester = kept && isGuest(kept, ctx.sessionKey, ctx.channelId) ? kept : ctx.requester;
  requesters.delete(ctx.runId);
  requesters.set(ctx.runId, requester);
  if (requesters.size > 200) requesters.delete(requesters.keys().next().value);
  return requester;
}

/**
 * When each run of a live call (`talk-…`) began, by run id. One that began right behind another may have waited for it since an
 * earlier call, and nothing says so: it counts from when that other one did. Bounded: the oldest go first.
 */
const talkBegan = new Map();
/** The last run of each conversation, and of all live calls (`talk-`): the two queues a live call's run waits in. */
const lastRuns = new Map();
/** Ten times what a run that waited takes to begin once the one before it is over, as measured on a device: OpenClaw promises no limit. */
const WAITED_MS = 10_000;
/** OpenClaw's own limit for a run (`agents.defaults.timeoutSeconds`): one this old without an end was never heard to end. */
const RUN_MAX_MS = 48 * 3_600_000;
function noteBegan(runId, sessionKey) {
  if (!runId || talkBegan.has(runId)) return;
  const live = String(runId).startsWith("talk-");
  const queues = [sessionKey, live && "talk-"].filter(Boolean);
  const now = Date.now();
  const before = queues.map((queue) => lastRuns.get(queue)).filter((run) => run && (run.ended === undefined ? now - run.at < RUN_MAX_MS : now - run.ended < WAITED_MS));
  // `before` has the run itself when a fallback begins it anew.
  const run = { runId, at: now, began: Math.min(now, ...before.map((one) => one.began)), ended: undefined };
  for (const queue of queues) { lastRuns.delete(queue); lastRuns.set(queue, run); }
  if (live) talkBegan.set(runId, run.began);
  if (talkBegan.size > 200) talkBegan.delete(talkBegan.keys().next().value);
  // Never one that still counts for the next, as `before` has it: another may be waiting for it.
  if (lastRuns.size > 200) lastRuns.delete([...lastRuns].find(([, one]) => now - (one.ended ?? one.at + RUN_MAX_MS) >= WAITED_MS)?.[0]);
}
function noteEnded(runId) {
  for (const run of lastRuns.values()) if (run.runId === runId) run.ended = Date.now();
}

/** A conversation's name with the box's own mark on it, as `call/end` checks it; empty, and so unnamed, without the bearer. */
function signedConversation(sessionKey) {
  try {
    return `${createHmac("sha256", mcpToken()).update(`call_end ${sessionKey}`).digest("hex")} ${sessionKey}`;
  } catch {
    return "";
  }
}

/** How long one reading of the Coding Agent's status stands: a lean turn asks it at most this often. */
const CODING_STATUS_TTL_MS = 60_000;
let codingReading = { at: 0, offered: false };

/**
 * Are the Coding Agent's tools offered on this box (TASK-3583)? Asked of the
 * box's own server with the MCP bearer, as the MCP server asks it, and kept
 * for a minute. Anything that fails reads as "not offered": the lean prompt
 * then leaves the hand-off out rather than teach a tool that is not there.
 */
async function codingToolsOffered() {
  if (Date.now() - codingReading.at < CODING_STATUS_TTL_MS) return codingReading.offered;
  let offered = false;
  try {
    const token = mcpToken();
    const res = await fetch(`${process.env.CLAWBOX_API_BASE || "http://127.0.0.1:80"}/setup-api/coding-agent/status`, {
      headers: { Authorization: `Bearer ${token}` },
      redirect: "manual",
      signal: AbortSignal.timeout(3_000),
    });
    if (res.ok) offered = codingOffered(await res.json());
  } catch {
    offered = false;
  }
  codingReading = { at: Date.now(), offered };
  return offered;
}

/** The conversations whose latest message carries a thinking level of its own ("/think:low do this"), which holds for that message alone. */
const ownLevel = new Set();
const OWN_LEVEL = /(?:^|\s)\/(?:thinking|think|t)(?=$|\s|:)/i;

/**
 * How hard an attempt thinks (TASK-4135). No hook says it, so it is read as the
 * core settles it: the conversation's own level, else the default configured
 * for its agent and model. Undefined wherever that could be another than the
 * one in force: a level the model does not have (the core takes one near it),
 * a default of "off" (also the core's word for a model it knows nothing of),
 * a schedule, a live call and a message with a level of its own. Never rejects.
 */
async function attemptThinking(api, ctx, cfg) {
  try {
    const agent = api.runtime.agent;
    const { agentId, sessionKey, modelProviderId: provider, modelId: model } = ctx;
    if (!sessionKey || !provider || !model || ctx.trigger === "cron" || String(ctx.runId).startsWith("talk-") || ownLevel.has(sessionKey)) return undefined;
    const own = agent.normalizeThinkingLevel((await agent.session.getSessionEntryAsync({ agentId, sessionKey }))?.thinkingLevel);
    const level = own ?? agent.resolveThinkingDefault({ cfg, agentId, provider, model });
    if (!own && level === "off") return undefined;
    return agent.resolveThinkingPolicy({ provider, model }).levels.some((one) => one.id === level) ? level : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Each run's latest model attempt, by run id (else session key): its provider,
 * its model and how hard it thinks (a promise, which holds up no turn), from
 * `before_prompt_build`, which the core calls for every attempt with
 * that attempt's own provider: a fallback attempt replaces the primary's.
 * Bounded: the oldest go first.
 */
const attempts = new Map();
const MAX_ATTEMPTS_KEPT = 200;
function noteAttempt(key, provider, model, effort) {
  if (typeof key !== "string" || !key || typeof provider !== "string" || !provider.trim()) return;
  attempts.delete(key);
  attempts.set(key, { provider: provider.trim().toLowerCase(), model, effort });
  while (attempts.size > MAX_ATTEMPTS_KEPT) attempts.delete(attempts.keys().next().value);
}

/**
 * Leave the box the note that says which model is calling the Coding Agent's
 * run tool (TASK-3660 P2), or telling a run something (TASK-4135): the model that answered THIS turn — its attempt's
 * provider, a cloud fallback's or an agent's own — not the box's chat model.
 * The tool's route reads it (src/lib/local-handoff.ts). Written beside the call,
 * never through the model: only its id `call` travels, in the call's own
 * `turn_note`, which the hook sets over the model's.
 */
async function noteCodingRun(event, ctx, cfg, call) {
  const task = codingRunTask(event?.toolName, event?.params);
  if (!task) return;
  const runId = typeof event?.runId === "string" && event.runId ? event.runId : ctx?.runId;
  const attempt = attempts.get(runId) ?? attempts.get(ctx?.sessionKey);
  const provider = attempt?.provider ?? turnProvider({ agentId: ctx?.agentId }, cfg);
  if (!provider) return;
  const note = turnNote(task, provider, Date.now(), (text) => createHash("sha256").update(text, "utf8").digest("hex"), call, { model: attempt?.model, effort: await attempt?.effort });
  const dir = join(process.env.CLAWBOX_ROOT || "/home/clawbox/clawbox", "data", "handoff-turns");
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const tmp = join(dir, `.${note.name}.${process.pid}.tmp`);
  await writeFile(tmp, note.body, { mode: 0o600 });
  await rename(tmp, join(dir, note.name));
}

const clawboxLocalLeanPlugin = {
  id: PLUGIN_ID,
  name: "ClawBox local lean mode",
  description: "Gives turns on the on-device llama.cpp model a short system prompt and a small tool set.",
  register(api) {
    // Total: a fault here costs the turn its lean prompt (it runs with
    // OpenClaw's full one), never the turn.
    api.on("before_prompt_build", async (event, ctx) => {
      try {
        noteBegan(ctx?.runId, ctx?.sessionKey);
        const cfg = currentConfig(api);
        noteAttempt(ctx?.runId ?? ctx?.sessionKey, turnProvider(ctx, cfg), ctx?.modelId, attemptThinking(api, ctx, cfg));
        const coding = isLeanTurn(ctx, cfg) ? await codingToolsOffered() : false;
        return promptBuild(event, ctx, cfg, new Date(), coding);
      } catch {
        return undefined;
      }
    });
    try {
      api.on("message_received", (event, ctx) => {
        const key = ctx?.sessionKey ?? event?.sessionKey;
        if (!key) return;
        if (OWN_LEVEL.test(event?.content ?? "")) ownLevel.add(key);
        else ownLevel.delete(key);
      });
    } catch {
      // A core without the hook: such a message then shows the conversation's level.
    }
    try {
      api.on("agent_end", (event, ctx) => noteEnded(ctx?.runId ?? event?.runId));
    } catch {
      // A core without the hook: a live call's run then counts from the first one in its queue, and may see nothing.
    }
    // The note of which model calls the Coding Agent's run tool (TASK-3660 P2) or tells a run something, bound to the call: the
    // hook's `params` rewrite (docs/plugins/hooks/tool-policy.md) sets the note's id in the call's
    // `turn_note` over anything the model wrote there. A core without the hook costs the note, never
    // the lean prompt registered above.
    try {
      api.on("before_tool_call", async (event, ctx) => {
        const ending = withConversation(event?.toolName, event?.params, ctx?.sessionKey, signedConversation, requesterOf(ctx), ctx?.channelId, ctx?.runId, talkBegan.get(ctx?.runId));
        if (ending) return { params: ending };
        let params = null;
        const call = randomBytes(8).toString("hex");
        try {
          params = withTurnNote(event?.toolName, event?.params, call);
          if (params) await noteCodingRun(event, ctx, currentConfig(api), call);
        } catch {
          // Only a note lost: the id then names no note, and the route's guard runs. The call itself is never held up.
        }
        return params ? { params } : undefined;
      });
    } catch {
      // The route then reads the box's chat model, as before.
    }
  },
};

// The loader follows only the `default` and `module` export keys, and its one
// hard requirement is that `register` is a function.
export default clawboxLocalLeanPlugin;
