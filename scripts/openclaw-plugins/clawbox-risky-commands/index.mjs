// The question before a risky command, as an OpenClaw plugin (TASK-4322).
//
// WHAT IT IS FOR. On OpenClaw the assistant's shell runs with full permission.
// A risky command (risky-commands.mjs) now waits for the owner's "allow once";
// an ordinary one runs without a question.
//
// IT HELPS AGAINST ACCIDENTS; IT IS NOT A WALL. A command is judged as text, so
// a script on disk or a few lines of Python get past it. The hard refusals stay
// with the path guard and the staff guard, whose hooks run before this one.
//
// HARNESS FIRST. OpenClaw's `tools.exec.mode: ask` asks about every command not
// on an allowlist, and `auto` lets a model judge, which costs tokens. Its
// `before_tool_call` hook may answer `requireApproval`: the run waits, the
// question appears where OpenClaw shows its approvals, and "no", no answer in
// time or no place to ask all mean that the command does not run.
//
// WHO IS ASKED. The owner only. In another person's chat the command is refused.
//
// WHEN SOMETHING FAILS. A command that cannot be read counts as risky, and a
// question that cannot be made refuses the command.

import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { riskOf } from "./risky-commands.mjs";
import { TEXTS } from "./texts.mjs";

/** The plugin id, which must match `openclaw.plugin.json` and the config key. */
const PLUGIN_ID = "clawbox-risky-commands";

/** OpenClaw's shell (Codex's own arrives under the same name), and ClawBox's, directly or through MCP. */
const SHELL_TOOL = /^(?:exec|bash)$|(?:^|__)clawbox__bash$/;

/** The longest OpenClaw waits for an answer, and the most text it shows. */
const ANSWER_MS = 600_000;
const MAX_DESCRIPTION = 512;

/** Another person's chat (scripts/chat-scope.js) or a member of staff's agent (src/lib/org-staff-agents.ts). */
const OTHER_KEY = /^agent:(?:clawbox-staff-|[^:]+:clawbox-(?:user|utab)-)/i;
const STAFF_AGENT = /^clawbox-staff-/i;

/** How many runs and sub-agents of other people are remembered. */
const MAX_REMEMBERED = 2_000;

const NOT_THE_OWNER = "Blocked by ClawBox: this is a risky command, and only the owner of this device can allow one, in their own chat. "
  + "Do not try it again in another way. Tell the person that it was not run and why.";
const NOT_ASKED = "Blocked by ClawBox: this is a risky command and the owner could not be asked about it. "
  + "Do not try it again in another way. Tell the user that it was not run and why.";
const NO_ANSWER = "Nobody answered the question about this command, so it was not run. "
  + "Do not run it again by yourself. Tell the user that it was not run and why.";

/** The desktop's language, from ClawBox's store; English when it cannot be told. */
function boxLocale(env = process.env) {
  try {
    const root = env.CLAWBOX_ROOT || path.join(env.CLAWBOX_HOME_DIR || homedir(), "clawbox");
    const locale = JSON.parse(readFileSync(path.join(root, "data", "config.json"), "utf-8"))["pref:ui_language"];
    return Object.hasOwn(TEXTS, locale) ? locale : "en";
  } catch {
    return "en";
  }
}

/** Why, and the command: whole when it fits, else its start and a line that says so. Characters that hide are spelled out. */
export function describeCommand(why, command, locale) {
  const texts = TEXTS[locale];
  const shown = (from, room) => {
    let text = "";
    for (const c of from.slice(0, MAX_DESCRIPTION)) {
      const next = /[^\P{C}\n\t]/u.test(c) ? `\\u{${c.codePointAt(0).toString(16)}}` : c;
      if (text.length + next.length > room) break;
      text += next;
    }
    return text;
  };
  const head = `${texts[why]}\n\n`;
  const whole = command.length <= MAX_DESCRIPTION ? shown(command, Infinity) : null;
  if (whole !== null && head.length + whole.length <= MAX_DESCRIPTION) return head + whole;
  const cutHead = `${texts[why]}\n${texts.cut}\n\n`;
  return cutHead + shown(command, MAX_DESCRIPTION - cutHead.length);
}

export function createHooks() {
  /** Runs and sub-agent chats of other people, for the calls whose context does not name the person. */
  const others = new Set();
  const remember = (id) => {
    if (typeof id !== "string" || !id) return;
    others.delete(id);
    others.add(id);
    if (others.size > MAX_REMEMBERED) others.delete(others.values().next().value);
  };

  const isOther = (ctx) => {
    const { agentId, sessionKey, runId, requester } = ctx ?? {};
    return STAFF_AGENT.test(agentId ?? "")
      || OTHER_KEY.test(sessionKey ?? "")
      || others.has(sessionKey)
      || others.has(runId)
      // Somebody who writes to the assistant in a channel, and is not its owner.
      || Boolean(requester?.senderId && requester.senderIsOwner !== true && requester.channel !== "webchat");
  };

  function onBeforeToolCall(event, ctx) {
    let other = null; // null: it could not be told
    try {
      other = isOther(ctx);
      if (other) remember(ctx.runId);
      else if (!ctx?.sessionKey) other = null;
    } catch {
      // A risky command is refused below.
    }

    const command = event?.params?.command;
    if (!SHELL_TOOL.test(event?.toolName ?? "") || event.toolKind === "code_mode_exec" || command === undefined) return undefined;
    let why;
    try {
      why = typeof command === "string" ? riskOf(command, event.params.workdir ?? event.params.cwd) : "unreadable";
    } catch {
      why = "unreadable";
    }
    if (!why) return undefined;

    if (other) return { block: true, blockReason: NOT_THE_OWNER };
    try {
      if (other === null) throw new Error("whose chat this is could not be told");
      const locale = boxLocale();
      return {
        requireApproval: {
          title: TEXTS[locale].title,
          description: describeCommand(why, typeof command === "string" ? command : JSON.stringify(command), locale),
          severity: "warning",
          timeoutMs: ANSWER_MS,
          timeoutReason: NO_ANSWER,
          allowedDecisions: ["allow-once", "deny"],
        },
      };
    } catch {
      return { block: true, blockReason: NOT_ASKED };
    }
  }

  /** What another person's chat starts is theirs too. */
  function onSubagentSpawned(_event, ctx) {
    const { requesterSessionKey, childSessionKey } = ctx ?? {};
    if (isOther({ sessionKey: requesterSessionKey, runId: ctx?.runId })) remember(childSessionKey);
  }

  return { onBeforeToolCall, onSubagentSpawned };
}

const clawboxRiskyCommandsPlugin = {
  id: PLUGIN_ID,
  name: "ClawBox risky commands",
  description: "Asks the owner before the assistant runs a risky command, and refuses one in anybody else's chat.",
  register(api) {
    const { onBeforeToolCall, onSubagentSpawned } = createHooks();
    // After the path guard and the staff guard (priority 0): a refusal of theirs ends the matter.
    api.on("before_tool_call", onBeforeToolCall, { priority: -10 });
    api.on("subagent_spawned", onSubagentSpawned);
  },
};

// The loader follows only the `default` export, which must have `register`.
export default clawboxRiskyCommandsPlugin;
