// Per-agent spending caps (TASK-3706), as an OpenClaw plugin.
//
// WHAT IT IS FOR. The owner can give an agent a daily and a monthly cap in
// Settings → AI Providers → Spend per agent (src/lib/agent-spend-caps.ts). Once
// the agent's measured spend reaches one, its next model call on that kind of
// model (own key: USD; ClawBox AI: credits) is refused with the reason in its
// chat, until the owner raises the cap or the day or month ends. An agent with
// no cap is never touched: this plugin reads the caps file
// (data/agent-spend-caps.json) and asks the box nothing about it.
//
// HARNESS FIRST. Every model call of an agent passes the core's typed
// `before_model_request` hook (docs/plugins/hooks/prompt-and-session.md,
// "Final model request policy"): once per provider request, each call inside a
// tool loop, compaction and side questions included; a thrown error withholds
// the request and fails the call. That is the gate. A turn that starts with
// the cap already reached is answered by `before_agent_reply` instead — the
// core's claim hook that replies without a model call — so the chat shows the
// reason as the agent's reply rather than as a failed turn.
//
// `before_model_request` is off by default for every plugin: it needs
// `plugins.entries.clawbox-spend-cap.hooks.allowModelRequest: true` and, like
// `before_agent_reply`, `hooks.allowConversationAccess: true`;
// gateway-pre-start.sh writes both when it installs this plugin. Neither cap
// check reads the conversation.
//
// The decision is the box's (POST /setup-api/ai-models/spend-caps/gate, with
// the MCP bearer): it holds the spend reading the Settings card shows. Any
// fault here lets the call go — a timed-out or throwing handler would FAIL the
// call, and a cap that cannot be checked must not stop an agent.

//
// It also refuses the tools that need a cloud AI model while Local-only mode is
// on (TASK-4000), as the Hermes plugin of the same name does: `before_tool_call`,
// which needs no grant. And a voice note or picture the box could not read then
// is answered in plain words from `before_agent_reply`; that one looks at the
// turn's text for the core's own marker and at nothing else.

import { createGate, localOnlyMediaReply, localOnlyRefusal, primaryModelRef } from "./spend-cap.mjs";

/** The plugin id, which must match `openclaw.plugin.json` and the config key. */
const PLUGIN_ID = "clawbox-spend-cap";

/** The config in force now — the runtime snapshot, which follows a config reload — or the one registration saw. */
function currentConfig(api) {
  try {
    return api?.runtime?.config?.current?.() ?? api?.config ?? null;
  } catch {
    return api?.config ?? null;
  }
}

const gate = createGate();

/** The agent a hook context names; the core's default agent when it names none. */
const agentOf = (ctx) => (typeof ctx?.agentId === "string" && ctx.agentId ? ctx.agentId : "main");

const clawboxSpendCapPlugin = {
  id: PLUGIN_ID,
  name: "ClawBox spend caps",
  description: "Refuses an agent's model calls once it reaches a spending cap the owner set in ClawBox.",
  register(api) {
    api.on("before_agent_reply", async (event, ctx) => {
      try {
        const unread = localOnlyMediaReply(event?.cleanedBody);
        if (unread) return { handled: true, reply: { text: unread }, reason: "local-only" };
        const agentId = agentOf(ctx);
        const ref = ctx?.modelProviderId
          ? { provider: ctx.modelProviderId, model: ctx.modelId }
          : primaryModelRef(currentConfig(api), agentId);
        if (!ref) return undefined;
        const answer = await gate.check(agentId, ref.provider, ref.model);
        return answer.allowed ? undefined : { handled: true, reply: { text: answer.reason }, reason: "spend-cap" };
      } catch {
        return undefined;
      }
    });
    api.on("before_model_request", async (event, ctx) => {
      let answer;
      try {
        answer = await gate.check(agentOf(ctx), event?.provider || ctx?.modelProviderId, event?.model || ctx?.modelId);
      } catch {
        return undefined;
      }
      if (!answer.allowed) throw new Error(answer.reason);
      return undefined;
    });
    api.on("before_tool_call", async (event) => {
      const blockReason = localOnlyRefusal(event?.toolName, event?.params, process.env, currentConfig(api));
      return blockReason ? { block: true, blockReason } : undefined;
    });
  },
};

// The loader follows only the `default` and `module` export keys, and its one
// hard requirement is that `register` is a function.
export default clawboxSpendCapPlugin;
