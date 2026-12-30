// One open Prime Radiant question for the person who is chatting, as an
// OpenClaw plugin.
//
// WHAT IT IS FOR. The box's wiki keeps questions only a person can answer.
// When the owner turned it on (Prime Radiant → Test questions), the page's owner is
// asked one a day, inside a chat they already have: the question rides along
// in a turn THEY started, as context for the agent. ClawBox decides whether
// there is one and for whom (src/lib/prime-radiant/person-question.ts); this
// plugin only knows which turns may carry it. Nothing is ever sent for a
// question.
//
// HARNESS FIRST. The pinned core's seam for "add context to a turn" is the
// typed `before_prompt_build` hook (docs/plugins/hooks/prompt-and-session.md),
// as in clawbox-user-language: `appendSystemContext` is rebuilt with the system
// prompt on every turn and never lands in the transcript, so the question is
// never read as the person's words.
//
// A non-bundled plugin's `before_prompt_build` needs
// `plugins.entries.<id>.hooks.allowConversationAccess: true`; gateway-pre-start.sh
// writes it when it installs this plugin. The handlers look at how the message
// begins, to leave out the box's own notices, and at whether the last message
// is an answer, and send none of it anywhere.

import { askBox, promptContext, tellBox, tellOwed, turnEnded } from "./person-question.mjs";

/** The plugin id, which must match `openclaw.plugin.json` and the config key. */
const PLUGIN_ID = "clawbox-prime-radiant-question";

const clawboxPrimeRadiantQuestionPlugin = {
  id: PLUGIN_ID,
  name: "ClawBox Prime Radiant question",
  description: "Gives the agent at most one open Prime Radiant question a day to ask a person in their own desktop chat, when the owner turned that on.",
  register(api) {
    const carried = new Map();
    // How turns ended that the box did not take: it hears them before it is asked again.
    const owed = new Map();
    // The box hears how the last turn ended before it is asked for the next one.
    let told = Promise.resolve();
    // Total: a fault here costs this turn its question, never the turn.
    api.on("before_prompt_build", async (event, ctx) => {
      try {
        return await promptContext(event, ctx, async (turn) => {
          await told;
          await tellOwed(tellBox, owed);
          // While it is owed this chat's ending, the box believes a question asked here that was not.
          return owed.has(turn.sessionKey) ? null : askBox(turn);
        }, carried);
      } catch {
        return undefined;
      }
    });
    api.on("agent_end", async (event, ctx) => {
      // Only that it is over: a kept result would keep the one before it, and so every one there was.
      told = Promise.allSettled([told, turnEnded(event, ctx, tellBox, carried, owed)]).then(() => undefined);
      await told;
    });
  },
};

// The loader follows only the `default` and `module` export keys, and its one
// hard requirement is that `register` is a function.
export default clawboxPrimeRadiantQuestionPlugin;
