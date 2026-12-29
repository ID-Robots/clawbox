/**
 * Telling the owner about a decision-inbox entry: once when it opens, once
 * when it closes.
 *
 * The desktop leg is the owner-notice ring (src/lib/pending-actions.ts): a
 * `coding_decision` notice under the id `coding-decision:<id>`, so the closing
 * notice replaces the opening one in the ring and a desktop recognises both
 * across polls.
 *
 * The chat leg says a NEW entry once on the chat channel the owner connected
 * (see "The chat leg" below): Telegram today, with the entry's choices as
 * buttons; a tap answers the entry through the harness's own hook and
 * /setup-api/coding-agent/decisions/chat-answer.
 *
 * Never throws, never rejects: a notice that could not be posted costs the
 * notice, never the entry — the inbox itself is the record.
 *
 * WORDS. An entry the AGENT asked carries the run's words in `ask`; the notice
 * never repeats them. Its `message` is a fixed sentence naming the run, and the
 * words are read in the inbox, where they are shown as the run's. The same
 * holds in chat: no model words, and no buttons either. The one exception is
 * the run's or team's own short title (TASK-4089), in quotes beside its id.
 */
import crypto from "crypto";
import { decisionAbout, type DecisionEntry } from "@/lib/coding-decision-state";
import { pushPendingAction } from "@/lib/pending-actions";
import { logSafe } from "@/lib/log-safe";
import { namedId } from "@/lib/task-title";
import type { TelegramCallbackButton } from "@/lib/telegram-owner-send";

export const DECISION_NOTICE_TYPE = "coding_decision";

export function decisionNoticeId(id: string): string {
  return `coding-decision:${id}`;
}

/** What the entry is for, as the box names it: `run <id>`, `team <id>`, or neither. */
export function decisionSubject(entry: Pick<DecisionEntry, "runId" | "teamId" | "askedBy">): string {
  const about = decisionAbout(entry);
  return about ? `${about} ${about === "team" ? entry.teamId : entry.runId}` : "a coding run";
}

/** The notice's one line, in the box's own words. */
export function decisionNoticeMessage(entry: DecisionEntry, phase: "opened" | "closed"): string {
  const who = decisionSubject(entry);
  if (phase === "closed") {
    if (entry.closedReason === "superseded") return `No longer waiting on you: the decision for ${who} was overtaken.`;
    const label = entry.choices.find((c) => c.id === entry.answer?.choiceId)?.label;
    return label ? `Answered for ${who}: ${label}.` : `The decision for ${who} is closed.`;
  }
  if (entry.askedBy === "agent") return `Coding ${who} asks you something. Read it and answer in the Coding Agent's inbox.`;
  return entry.ask;
}

/** The title of the run or team an entry is about, where it has one. */
async function titleOf(entry: Pick<DecisionEntry, "runId" | "teamId" | "askedBy">): Promise<string | undefined> {
  try {
    // Lazy: the run engine imports the store, which imports this module.
    if (entry.runId && decisionAbout(entry) === "run") return (await import("@/lib/coding-agent")).getRun(entry.runId)?.title;
    if (entry.teamId) return (await import("@/lib/coding-team-board")).loadBoard(entry.teamId)?.title;
  } catch {
    // The id alone names it.
  }
  return undefined;
}

/** A sentence of the box's with that title beside the id it names. */
function withTitle(text: string, entry: Pick<DecisionEntry, "runId" | "teamId" | "askedBy">, title: string | undefined): string {
  const id = decisionAbout(entry) === "team" ? entry.teamId : entry.runId;
  return id && title ? text.replace(id, () => namedId(id, title)) : text;
}

function notice(entry: DecisionEntry, phase: "opened" | "closed", title: string | undefined): Record<string, unknown> {
  return {
    type: DECISION_NOTICE_TYPE,
    phase,
    decisionId: entry.id,
    kind: entry.kind,
    reason: entry.reason,
    params: entry.params,
    runId: entry.runId,
    teamId: entry.teamId,
    projectId: entry.projectId,
    askedBy: entry.askedBy,
    choices: entry.choices,
    ...(title ? { title } : {}),
    message: withTitle(decisionNoticeMessage(entry, phase), entry, title),
    ...(phase === "closed" ? { closedReason: entry.closedReason } : {}),
  };
}

async function post(entry: DecisionEntry, phase: "opened" | "closed"): Promise<void> {
  try {
    await pushPendingAction(notice(entry, phase, await titleOf(entry)), decisionNoticeId(entry.id));
  } catch (err) {
    console.error("[coding-decisions] could not post the %s notice for %s:", phase, logSafe(entry.id), err instanceof Error ? err.message : err);
  }
}

// ── The chat leg ────────────────────────────────────────────────────────────
//
// ONE message per NEW entry, to the people the owner approved on the chat
// channel the box speaks to the owner on. An entry re-opened because its
// answer failed is not said again: whoever answered was told how it went (the
// chat reply, or the app), and the desktop card is back.
//
// Telegram is the only such channel today. A channel that can carry buttons
// gets the entry's choices as buttons; one that cannot gets the same words and
// is told where to answer. Another channel is one more entry in
// DECISION_CHAT_LEGS, beside the Telegram one.

/**
 * The `callback_data` of a decision button is `clawbox-decision:<id>:<n>:<secret>`,
 * `n` the choice's index in the entry's `choices` and `secret` the entry's own
 * random tap secret (newDecisionTapSecret), of which the store keeps only the
 * hash (`tapHash`): the bearer alone, which a coding run also holds, cannot
 * forge a tap. Under Telegram's 64 bytes (at most 57), and
 * clear of every prefix either harness routes on its own — OpenClaw's `tga1:`,
 * `tgcmd:`, `tgcb1:`, `mdl1~` and a leading `/`; Hermes' `mp:`, `cp:`, `ea:`,
 * `update_prompt:` (pinned by src/tests/unit/coding-decision-plugin-parity.test.ts).
 */
export const DECISION_BUTTON_PREFIX = "clawbox-decision:";

/**
 * What the harness hooks CLAIM — anything in this namespace, bare (Hermes'
 * callback handler, or typed) or in the form OpenClaw gives a tap it has no
 * handler for (`callback_data: <data>`). Wider than a valid tap on purpose: a
 * tap that does not parse is still never the model's to read. The same shape
 * in scripts/openclaw-plugins/clawbox-email-directives/decision-commands.mjs
 * and scripts/hermes-plugins/clawbox_email_directives/decision_commands.py.
 */
const DECISION_TAP_SHAPE = /^(?:callback_data: )?clawbox-decision:[!-~]{0,64}$/;
/** A valid tap: an entry id, a choice index and the entry's tap secret. */
const DECISION_TAP_PARTS = /^(?:callback_data: )?clawbox-decision:(dec-[a-z0-9]{8}):([0-9]{1,2}):([A-Za-z0-9_-]{24})$/;

/** A fresh tap secret: 18 random bytes, 24 base64url characters. */
export function newDecisionTapSecret(): string {
  return crypto.randomBytes(18).toString("base64url");
}

export function hashDecisionTapSecret(secret: string): string {
  return crypto.createHash("sha256").update(secret, "utf8").digest("hex");
}

/** Whether a tap's secret is the one the entry's buttons were sent with, compared in constant time. */
export function decisionTapMatches(entry: Pick<DecisionEntry, "tapHash">, secret: string): boolean {
  if (typeof entry.tapHash !== "string" || !/^[0-9a-f]{64}$/.test(entry.tapHash)) return false;
  return crypto.timingSafeEqual(Buffer.from(hashDecisionTapSecret(secret), "hex"), Buffer.from(entry.tapHash, "hex"));
}

/** U+FEFF, the byte order mark, by its code — never as the invisible character itself. */
const BOM = String.fromCharCode(0xfeff);

/** The byte order mark off first, then the engine's own trim — the plugins' order (email-approvals.mjs). */
function trimTap(text: string): string {
  return text.split(BOM).join("").trim();
}

export function decisionButtonData(id: string, index: number, secret: string): string {
  return `${DECISION_BUTTON_PREFIX}${id}:${index}:${secret}`;
}

export function looksLikeDecisionTap(text: unknown): boolean {
  return typeof text === "string" && DECISION_TAP_SHAPE.test(trimTap(text));
}

/** The entry, the choice and the secret a tap names, or null when it names none. */
export function parseDecisionTap(text: unknown): { id: string; index: number; secret: string } | null {
  if (typeof text !== "string") return null;
  const m = DECISION_TAP_PARTS.exec(trimTap(text));
  return m ? { id: m[1], index: Number(m[2]), secret: m[3] } : null;
}

/** Room for the hint under the words inside the fan-out's own 1,000-character cap. */
const MAX_CHAT_ASK_CHARS = 600;
const MAX_CHAT_UNBLOCKS_CHARS = 200;

export interface DecisionChatMessage {
  /** The message the buttons sit under. */
  text: string;
  /** One per choice a tap can answer, in the entry's order; none for an agent's question. */
  buttons: TelegramCallbackButton[];
  /** The same message where no button can be drawn: it says where to answer instead. */
  fallbackText: string;
}

/**
 * The chat message for a new entry — a fixed template over the box's own
 * `ask` and `unblocks`. An entry the AGENT asked is a fixed sentence naming the
 * run, with no buttons: its words are read in the inbox, never in a chat.
 * `reply` gets no button (a tap cannot carry words); the text then says where
 * a typed answer goes.
 */
export function decisionChatMessage(asked: DecisionEntry, tapSecret: string | null, title?: string): DecisionChatMessage {
  const entry = { ...asked, ask: withTitle(asked.ask, asked, title) };
  const where = "Answer in the Coding Agent app, or tell your assistant what you choose.";
  if (entry.askedBy === "agent") {
    const text = `${withTitle(decisionNoticeMessage(entry, "opened"), entry, title)} You can also tell your assistant your answer.`;
    return { text, buttons: [], fallbackText: text };
  }
  const buttons: TelegramCallbackButton[] = [];
  // No secret, no buttons: a button without it could answer nothing.
  if (tapSecret) {
    entry.choices.forEach((choice, index) => {
      if (choice.id !== "reply") buttons.push({ text: choice.label, callback_data: decisionButtonData(entry.id, index, tapSecret) });
    });
  }
  const ask = entry.ask.length > MAX_CHAT_ASK_CHARS ? `${entry.ask.slice(0, MAX_CHAT_ASK_CHARS - 1)}…` : entry.ask;
  const unblocks = entry.unblocks.slice(0, MAX_CHAT_UNBLOCKS_CHARS);
  const body = unblocks ? `${ask}\n\n${unblocks}` : ask;
  const typed = buttons.length < entry.choices.length ? "\n\nA typed answer goes in the Coding Agent app." : "";
  const labels = entry.choices.map((c) => c.label).join(" · ");
  return {
    text: `${body}${typed}`,
    buttons,
    fallbackText: `${body}\n\nChoices: ${labels}. ${where}`,
  };
}

/** The Telegram leg: behind the owner's switch for the Coding Agent's Telegram notices. */
async function telegramLeg(entry: DecisionEntry, tapSecret: string | null): Promise<void> {
  // Lazy: the store imports this module, and the run engine imports the store.
  const { codingAgentTelegramOff, CODING_AGENT_TELEGRAM_ENV, CODING_AGENT_TELEGRAM_PREF } = await import("@/lib/coding-agent-notify");
  const off = await codingAgentTelegramOff();
  if (off) {
    const by = off === "env" ? CODING_AGENT_TELEGRAM_ENV : `the ${CODING_AGENT_TELEGRAM_PREF} preference`;
    console.info(`[coding-decisions] telegram notice for ${entry.id} switched off by ${by}; desktop notice only`);
    return;
  }
  const { notifyOwnerTelegram } = await import("@/lib/owner-telegram");
  const message = decisionChatMessage(entry, tapSecret, await titleOf(entry));
  await notifyOwnerTelegram(
    message.text,
    "coding-decisions",
    message.buttons.length ? { buttons: message.buttons, fallbackText: message.fallbackText } : {},
  );
}

/** Every chat channel a new entry is said on. */
const DECISION_CHAT_LEGS: ReadonlyArray<{ channel: string; send: (entry: DecisionEntry, tapSecret: string | null) => Promise<void> }> = [
  { channel: "telegram", send: telegramLeg },
];

async function announceToChat(entry: DecisionEntry, tapSecret: string | null): Promise<void> {
  for (const leg of DECISION_CHAT_LEGS) {
    try {
      await leg.send(entry, tapSecret);
    } catch (err) {
      console.error("[coding-decisions] could not post the %s notice for %s:", leg.channel, logSafe(entry.id), err instanceof Error ? err.message : err);
    }
  }
}

/**
 * The phone leg (TASK-3704): a web push to the owner's paired phones that
 * switched notifications on — a fixed title and the entry's id, never its
 * words (src/lib/web-push.ts). Not behind the Telegram switch.
 */
async function pushLeg(entry: DecisionEntry): Promise<void> {
  try {
    // Lazy, like the Telegram leg: the store imports this module.
    const { notifyOwnerPhones } = await import("@/lib/web-push");
    await notifyOwnerPhones("decision", entry.id);
  } catch (err) {
    console.error("[coding-decisions] could not post the phone notice for %s:", logSafe(entry.id), err instanceof Error ? err.message : err);
  }
}

/**
 * A NEW entry (or one re-opened because its answer failed — the desktop only,
 * see "The chat leg"; the phone leg likewise). `tapSecret`: the plain secret
 * its chat buttons carry, handed over once by openDecision and never stored.
 */
export async function announceDecision(entry: DecisionEntry, tapSecret: string | null = null): Promise<void> {
  await post(entry, "opened");
  if (entry.answer === null) await Promise.all([announceToChat(entry, tapSecret), pushLeg(entry)]);
}

/** An entry answered or superseded. */
export function announceDecisionClosed(entry: DecisionEntry): Promise<void> {
  return post(entry, "closed");
}
