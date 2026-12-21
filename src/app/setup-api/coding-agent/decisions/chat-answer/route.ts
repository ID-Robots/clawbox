// /setup-api/coding-agent/decisions/chat-answer — a tap on a decision-inbox
// button in the owner's Telegram chat, handed over by the harness's own hook.
//
//   POST { senderId, chatId?, isGroup?, text, channel, harness } -> { handled, outcome? }
//
// WHO CALLS THIS. Not the agent, and not a tool. ClawBox's own plugins inside
// the two harnesses, beside the ones that carry /update and the update
// notice's button to /setup-api/update/chat-command:
//
//   scripts/openclaw-plugins/clawbox-email-directives/decision-commands.mjs
//       `before_dispatch`: OpenClaw turns a tap it has no handler for into a
//       synthetic `callback_data: clawbox-decision:<id>:<n>:<secret>` message
//   scripts/hermes-plugins/clawbox_email_directives/decision_commands.py
//       a Telegram callback handler scoped to `clawbox-decision:` (Hermes
//       drops callback data it does not know)
//
// The button is sent by the chat leg of src/lib/coding-decision-notify.ts:
// `<n>` is the choice's index in the entry's `choices`, `<secret>` the entry's
// tap secret — random per entry, only its hash on the entry (`tapHash`).
//
// AUTHORIZATION — the rules of update/chat-command, for the same reasons:
//
//   1. THE BEARER IS REQUIRED EXPLICITLY. Every real caller is a harness
//      process with no browser session, so a page the owner visits cannot
//      reach this with his cookie. The assistant's bearer: a coding run's own
//      token (mcp-token.ts) is refused like no bearer at all.
//   2. THE GATE IS THE SENDER. `senderId` is checked against the approved
//      Telegram users of the harness named in the body — the bot the tap
//      arrived on — in a private chat only. A tap is the owner's answer, so
//      a stranger and a group are claimed and refused, never answered.
//   3. THE TAP CARRIES THE ENTRY'S SECRET. The bearer is not enough: any
//      process on the box running as this user can read its file, and could
//      name the owner's sender id itself. Only the button the box sent carries the
//      secret, compared with the stored hash in constant time
//      (`decisionTapMatches`); a tap without it is claimed and refused — the
//      email approval codes' rule (email/chat-reply/route.ts).
//   4. ONE ANSWER PER ENTRY. `answerDecision` claims the entry in one
//      read-modify-write; a second tap gets who answered and when, and
//      changes nothing.
//
// ANSWERS FAST, WORKS AFTER. The hook is waiting, and what an answer does (a
// merge, a resumed run) can take a while. So the route claims or declines at
// once, and the answer and the reply in the chat run after the response.
// Every tap in the button's namespace is CLAIMED: none may reach the model.

import { NextResponse } from "next/server";
import { verifyAssistantMcpBearer } from "@/lib/mcp-token";
import { checkRateLimit } from "@/lib/rate-limit";
import { logSafe } from "@/lib/log-safe";
import { decisionSubject, decisionTapMatches, looksLikeDecisionTap, parseDecisionTap } from "@/lib/coding-decision-notify";
import { DecisionError, answerDecision, getDecision } from "@/lib/coding-decisions";
import type { DecisionAnswerVia, DecisionEntry } from "@/lib/coding-decision-state";
import { TELEGRAM_CHAT_ID_RE, sendOwnerTelegramButtons, sendOwnerTelegramText } from "@/lib/telegram-owner-send";

export const dynamic = "force-dynamic";

const TAG = "[coding-decisions/chat-answer]";

/** The only surface whose sender ids the Telegram allowlist can weigh. */
const ANSWER_CHANNEL = "telegram";

type Harness = "openclaw" | "hermes";
const HARNESSES: ReadonlySet<string> = new Set(["openclaw", "hermes"]);

/** A few ids, a short message, two names — a few hundred bytes. */
const MAX_BODY_BYTES = 4_096;

/**
 * How often a tap may be answered at all, per sender. Not the security
 * property (the sender check is); it keeps a loop or a stranger hammering the
 * button from turning into a stream of outbound messages. Far above what a
 * person taps.
 */
const ANSWER_BUDGET = { windowMs: 10 * 60 * 1000, max: 30 } as const;

const MAX_DETAIL_CHARS = 300;

interface ChatAnswerBody {
  senderId?: unknown;
  chatId?: unknown;
  isGroup?: unknown;
  text?: unknown;
  channel?: unknown;
  harness?: unknown;
}

function id(value: unknown): string {
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  return typeof value === "string" ? value.trim() : "";
}

/** One line of text, bounded: what the box puts in a chat reply from a stored value. */
function oneLine(value: string, max: number): string {
  const line = value.replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim();
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
}

/** The people who may answer on this harness's bot — the list claimUpdateChatCommand weighs. */
async function owners(harness: Harness): Promise<string[]> {
  try {
    // Lazy: email-approval sits in the approval poller's import cycle.
    const { ownerChatIds } = await import("@/lib/email-approval");
    return (await ownerChatIds(harness)).filter((owner) => TELEGRAM_CHAT_ID_RE.test(owner));
  } catch (err) {
    console.warn(`${TAG} could not read who may talk to the bot:`, err instanceof Error ? err.message : err);
    return [];
  }
}

/** The name the box knows for an approved sender, recorded on the answer; null when none. */
async function senderName(harness: Harness, senderId: string): Promise<string | null> {
  try {
    if (harness === "hermes") {
      const { readHermesApprovedUsers } = await import("@/lib/hermes-telegram");
      const user = (await readHermesApprovedUsers()).find((u) => u.id === senderId);
      if (user?.name) return oneLine(user.name, 80) || null;
    }
    const { readApprovedTelegramNames } = await import("@/lib/owner-telegram");
    const names = await readApprovedTelegramNames();
    return Object.hasOwn(names, senderId) ? oneLine(names[senderId], 80) || null : null;
  } catch {
    return null;
  }
}

/** Said in the chat the tap came from, on the bot it came in on. Never throws. */
async function reply(chatId: string, text: string, harness: Harness): Promise<void> {
  try {
    if (await sendOwnerTelegramText(chatId, text, { harness })) return;
    // `hermes send` is a CLI of its own that can fail where the bot works; the
    // same bot through the Bot API with Hermes' own token is the path the
    // decision message itself took (update-notice.ts does the same).
    if (harness === "hermes" && (await sendOwnerTelegramButtons(chatId, text, [], { harness }))) return;
  } catch (err) {
    console.warn(`${TAG} the reply failed:`, err instanceof Error ? err.message : err);
    return;
  }
  console.warn(`${TAG} a reply in the owner's chat was not delivered`);
}

function when(at: number | null): string {
  if (typeof at !== "number") return "";
  try {
    return ` on ${new Date(at).toLocaleString("en-GB", { day: "numeric", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit", hour12: false })}`;
  } catch {
    return "";
  }
}

const VIA_WORDS: Record<DecisionAnswerVia, string> = {
  app: "in the Coding Agent app",
  desktop: "on the desktop",
  telegram: "in Telegram",
  assistant: "through the assistant",
};

function labelOf(entry: DecisionEntry, choiceId: string | undefined): string {
  return entry.choices.find((c) => c.id === choiceId)?.label ?? choiceId ?? "an answer";
}

/** A tap on an entry that was closed already: who closed it, and when. */
function alreadyAnsweredText(entry: DecisionEntry): string {
  const who = decisionSubject(entry);
  if (entry.closedReason === "superseded") {
    return `The decision for ${who} no longer waits on you: it was overtaken${when(entry.closedAt)}. Your tap changed nothing.`;
  }
  const answer = entry.answer;
  if (!answer) return `The decision for ${who} is already closed. Your tap changed nothing.`;
  const by = answer.name ? ` by ${answer.name}` : answer.by === "assistant" ? " by the assistant" : "";
  return `The decision for ${who} was already answered${by} ${VIA_WORDS[answer.via] ?? ""}${when(answer.at)}: "${labelOf(entry, answer.choiceId)}". Your tap changed nothing.`
    .replace(/ {2,}/g, " ");
}

/** This tap's answer, and what it did. */
function answeredText(entry: DecisionEntry): string {
  const who = decisionSubject(entry);
  const chose = `You chose "${labelOf(entry, entry.answer?.choiceId)}" for ${who}.`;
  const detail = entry.outcome?.detail ? oneLine(entry.outcome.detail, MAX_DETAIL_CHARS) : "";
  if (entry.outcome && !entry.outcome.ok) {
    const why = detail ? ` It did not go through: ${detail.replace(/\.$/, "")}.` : " It did not go through.";
    return entry.status === "open"
      ? `${chose}${why} The decision is open again in the Coding Agent's inbox.`
      : `${chose}${why}`;
  }
  return detail ? `${chose} ${detail}` : chose;
}

/** The answer itself, after the hook has had its response. Never throws. */
async function answerTap(text: string, senderId: string, harness: Harness): Promise<void> {
  const tap = parseDecisionTap(text);
  if (!tap) {
    console.error(`${TAG} a tap in the decision buttons' namespace that is not one of them; refused`);
    return reply(senderId, "That button is not one this ClawBox knows. Open the Coding Agent app to answer.", harness);
  }
  const entry = getDecision(tap.id);
  // Not the button the box sent for this entry: claimed, never answered.
  if (entry && !decisionTapMatches(entry, tap.secret)) {
    console.error(`${TAG} a decision tap without its entry's secret; refused`);
    return reply(senderId, "That button is not one this ClawBox sent for that decision. Open the Coding Agent app to answer.", harness);
  }
  const choice = entry?.choices[tap.index];
  // Log lines name the entry by the id the store holds, never by the tap's own copy of it.
  const logged = entry ? logSafe(entry.id) : "a decision not in the inbox";
  const name = await senderName(harness, senderId);
  try {
    const { entry: final, already } = await answerDecision(
      tap.id,
      { choiceId: choice?.id ?? null },
      { by: "owner", via: "telegram", name },
    );
    console.log("%s %s %s", TAG, logSafe(final.id), already ? "was already closed; the tap changed nothing" : `answered "${logSafe(String(final.answer?.choiceId))}" via ${harness}`);
    return reply(senderId, already ? alreadyAnsweredText(final) : answeredText(final), harness);
  } catch (err) {
    if (err instanceof DecisionError) {
      console.warn("%s %s: %s", TAG, logged, err.code);
      const words: Record<string, string> = {
        not_found: "That decision is no longer in the Coding Agent's inbox.",
        text_required: "That answer needs your own words: type it in the Coding Agent app, or tell your assistant.",
      };
      return reply(senderId, words[err.code] ?? "That button is no longer one of this decision's choices. Open the Coding Agent app to answer.", harness);
    }
    console.error("%s answering %s failed:", TAG, logged, err instanceof Error ? logSafe(err.message) : err);
    return reply(senderId, "ClawBox could not record that answer. Open the Coding Agent app to answer.", harness);
  }
}

function spend(harness: Harness, senderId: string): boolean {
  if (checkRateLimit("coding-decision-chat-answer", `${harness}:${senderId}`, ANSWER_BUDGET)) return true;
  console.error(`${TAG} budget exhausted; claimed without an answer`);
  return false;
}

export async function POST(request: Request) {
  if (!verifyAssistantMcpBearer(request.headers.get("authorization"))) {
    return NextResponse.json({ handled: false }, { status: 403 });
  }

  const declared = Number(request.headers.get("content-length") ?? "");
  if (Number.isFinite(declared) && declared > MAX_BODY_BYTES) {
    return NextResponse.json({ handled: false, error: "Body too large" }, { status: 413 });
  }

  let body: ChatAnswerBody;
  try {
    const raw = await request.text();
    if (raw.length > MAX_BODY_BYTES) {
      return NextResponse.json({ handled: false, error: "Body too large" }, { status: 413 });
    }
    body = JSON.parse(raw) as ChatAnswerBody;
  } catch {
    return NextResponse.json({ handled: false, error: "Expected a JSON body" }, { status: 400 });
  }
  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    return NextResponse.json({ handled: false, error: "Expected a JSON object" }, { status: 400 });
  }

  const senderId = id(body.senderId);
  const text = typeof body.text === "string" ? body.text : "";
  if (!senderId || !text) {
    return NextResponse.json({ handled: false, error: "senderId and text are required" }, { status: 400 });
  }

  const channel = typeof body.channel === "string" ? body.channel.trim().toLowerCase() : "";
  if (channel !== ANSWER_CHANNEL) return NextResponse.json({ handled: false });
  const named = typeof body.harness === "string" ? body.harness.trim().toLowerCase() : "";
  if (!HARNESSES.has(named)) return NextResponse.json({ handled: false });
  const harness = named as Harness;

  // Ordinary conversation costs nothing: no budget, no lookup.
  if (!looksLikeDecisionTap(text)) return NextResponse.json({ handled: false });

  try {
    const chatId = id(body.chatId);
    const privateChat = body.isGroup !== true && (!chatId || chatId === senderId);
    if (!(await owners(harness)).includes(senderId)) {
      console.error(`${TAG} a decision button was tapped by a user who is not on the owner allowlist; refused`);
      if (privateChat && TELEGRAM_CHAT_ID_RE.test(senderId) && spend(harness, senderId)) {
        void reply(senderId, "Only the owner of this ClawBox can answer its decisions.", harness);
      }
      return NextResponse.json({ handled: true, outcome: "not_owner" });
    }
    if (!privateChat) {
      console.warn(`${TAG} a decision button was tapped outside the owner's private chat; refused`);
      if (spend(harness, senderId)) {
        void reply(senderId, "Decisions are answered only in your private chat with this bot, or in the Coding Agent app.", harness);
      }
      return NextResponse.json({ handled: true, outcome: "group" });
    }
    if (spend(harness, senderId)) {
      void answerTap(text, senderId, harness).catch((err) =>
        console.error(`${TAG} answering failed:`, err instanceof Error ? err.message : err));
    }
    return NextResponse.json({ handled: true, outcome: "answer" });
  } catch (err) {
    // Still CLAIMED: a tap in this namespace is never the model's to read.
    console.error(`${TAG} failed:`, err instanceof Error ? err.message : err);
    return NextResponse.json({ handled: true, outcome: "error" });
  }
}
