// Approving a queued email from the chat the owner is already in.
//
// ─────────────────────────────────────────────────────────────────────────────
// WHAT THIS IS ALLOWED TO BE, AND WHAT IT MUST NEVER BECOME
//
// src/lib/owner-session.ts explains why the approval queue answers to a browser
// session cookie and refuses the MCP bearer: the agent holds that bearer, and
// "a prompt-injected agent would queue a draft and approve it in the next tool
// call, and the owner would see nothing but a sent message."
//
// This file adds a SECOND owner-authenticated path. It does not widen the
// first. In particular there is no tool, no MCP verb and no route the agent can
// call that ends in a send — the agent cannot approve by asking, and it cannot
// approve by reporting that the owner said "I approve". The only thing that
// sends a draft from here is a callback_query that Telegram delivered to a bot
// ClawBox owns exclusively, from a user id that is already on the owner
// allowlist for this device.
//
// If a future change adds a way for the agent to reach applyApprovalCallback()
// — a tool, an unauthenticated route, a "simulate tap" debug verb — the gate is
// gone. See email-approval-telegram.ts for why the bot has to be a separate
// one, which is the part that makes the inbound stream unreachable from the
// agent.
//
// ─────────────────────────────────────────────────────────────────────────────
// WHAT IS FROZEN AT THE MOMENT THE QUESTION IS ASKED
//
// One prompt names ONE draft id and the fingerprint that draft had when the
// question was posted — the mechanism the desktop batch card uses (#498), not a
// parallel one. A draft the agent queues while the owner is reading has a
// different id, is in no prompt, and cannot ride along on a tap. A draft whose
// content changed no longer matches the fingerprint and is refused rather than
// sent. There is deliberately no "approve everything waiting" button;
// email-pending.ts:129 explains why that shortcut must not exist.
//
// ─────────────────────────────────────────────────────────────────────────────
// THE FULL TEXT, OR NO BUTTON AT ALL
//
// The reading is the safety mechanism: it is what lets a person catch an
// injected instruction before it is mailed to a stranger. So the question
// carries the whole draft — every recipient, the subject and the entire body.
// When that does not fit in one Telegram message the feature STANDS DOWN for
// that draft and says so; it never offers a one-tap send for text the owner was
// only shown part of.

import { MAX_APPROVAL_ACTION_CHARS, MAX_APPROVAL_DETAIL_CHARS, shownWhole, type ApprovalAnswer, type ApprovalChoice, type ApprovalRow } from "@/lib/coding-decision-state";
import { getEmailCredentials, toSmtpConfig } from "@/lib/email-config";
import {
  claimPendingIfUnchanged,
  draftFingerprint,
  getPending,
  holdWhileSending,
  listPending,
  rejectWhileSending,
  restorePending,
  twinSentSince,
  type PendingEmail,
  type PendingEmailView,
} from "@/lib/email-pending";
import type { OpenDraftApproval } from "@/lib/mail-draft-approval";
import type { DraftView } from "@/lib/mail-draft-backend";
import type { SessionIdentity } from "@/lib/session-identity";
// A tap is a THIRD approval surface, not a special one: it writes the same
// receipt and resolves the same duplicates as the desktop panel and the chat
// card, so all three agree about what is still waiting.
import { emailStoresCleared, forgetFailedOutcome, getOutcome, outcomeKindFor, recordOutcome, resolveSent, stillConnectedAs } from "@/lib/email-outcomes";
import {
  advanceOffset,
  claimPrompt,
  countKeyboardPrompts,
  createPrompt,
  listPrompts,
  readOffset,
  recordPromptMessage,
  removePromptsForDraft,
  type ApprovalPrompt,
} from "@/lib/email-approval-prompts";
import {
  answerCallback,
  CHAT_ID_RE,
  clearApprovalKeyboard,
  fetchApprovalUpdates,
  replyInChat,
  safeBotToken,
  sendApprovalMessage,
  TelegramApiError,
  type TelegramCallbackQuery,
  type TelegramUpdate,
} from "@/lib/email-approval-telegram";
import { get as configGet, getKnown as configGetKnown } from "@/lib/config-store";
import { getActiveHarness } from "@/lib/harness";
import { readHermesApprovedUsers } from "@/lib/hermes-telegram";
import { readTelegramAllowFrom } from "@/lib/openclaw-config";
import { sendMail, SmtpError } from "@/lib/smtp-client";
import { applyPowerApprovalCallback, powerKeyboardPending } from "@/lib/power-approval";

/** Config keys. Both are owner-only to write; see the chat-approval route. */
export const CHAT_APPROVAL_ENABLED_KEY = "email_chat_approval";
export const CHAT_APPROVAL_TOKEN_KEY = "email_approval_bot_token";

/**
 * OFF unless the owner turned it on. The device that has never been configured
 * behaves exactly as it does today: the draft waits in Settings → Email.
 */
export const CHAT_APPROVAL_DEFAULT = false;

/**
 * How many chats one question is POSTED to. A delivery cap, deliberately not an
 * authorization cap: mirrors coding-agent-notify, where a notice to the
 * household is not a mailing list.
 *
 * It is applied at the fan-out and NOWHERE ELSE. Using it to trim the list that
 * decides who may press the button would make authorization depend on the order
 * the harness happens to list paired users in, and would answer a sixth owner
 * with "this ClawBox does not take approvals from this account" — which reads
 * like a pairing failure rather than the cap it is.
 */
const MAX_PROMPT_CHATS = 5;

/**
 * Telegram's hard limit is 4096 characters for a message. The margin is for the
 * header lines this file adds around the draft; a draft that only fits because
 * the header was short is a draft one edit away from being silently truncated.
 *
 * Exported because email-approval-reply.ts asks the same question of a message
 * built from the same `buildPromptText`, and two numbers would mean one surface
 * standing down where the other did not.
 */
export const MAX_PROMPT_CHARS = 3_800;

const APPROVE_PREFIX = "ea:";
const REJECT_PREFIX = "er:";

/** Telegram's own ceiling for callback_data. Nothing longer can be one of ours. */
const MAX_CALLBACK_DATA = 64;

/** What a tap did, for the log and for the tests. Never surfaced to the agent. */
export type CallbackOutcome =
  | "power_handled"
  | "sent"
  | "rejected"
  | "not_owner"
  | "unknown_button"
  | "expired"
  | "gone"
  | "changed"
  | "unconfigured"
  | "send_failed";

export type PromptOutcome =
  | { kind: "sent"; chats: number }
  /**
   * A question about this draft is already outstanding and it is NOT this
   * bot's. The reply path creates prompts too (email-approval-reply.ts), and
   * those carry no `messages` — so the old `{ kind: "sent", chats: 0 }` told
   * the agent an Approve button had been posted when none had, and sent the
   * owner looking for it.
   */
  | { kind: "asked_elsewhere" }
  | { kind: "off" }
  | { kind: "unconfigured" }
  | { kind: "no_owner_chat" }
  | { kind: "too_long" }
  | { kind: "failed"; error: string };

// ── Is this device using chat approval at all? ───────────────────────────────

/**
 * The approvals bot's own token, and whether ClawBox's store could be read.
 *
 * Tri-state for the same reason the harness readers are: `data/config.json` is
 * a file that can be mid-write, root-owned or on a full disk, and the plain
 * read answers `{}` to all of that. A caller checking whether two bots collide
 * has to tell "there is no approvals bot" from "we could not look" — see
 * /setup-api/telegram/configure, which refuses rather than skipping its guard.
 */
export async function readApprovalBotToken(): Promise<{ token: string | null; known: boolean }> {
  const { value, known } = await configGetKnown(CHAT_APPROVAL_TOKEN_KEY);
  return { token: safeBotToken(value), known };
}

export async function approvalBotToken(): Promise<string | null> {
  return (await readApprovalBotToken()).token;
}

/**
 * Enabled means BOTH switched on AND holding a usable token. A toggle with no
 * bot behind it would queue drafts nobody is ever asked about, which is worse
 * than the feature being off — the owner would be waiting for a message that
 * cannot arrive.
 */
export async function chatApprovalEnabled(): Promise<boolean> {
  const flag = await configGet(CHAT_APPROVAL_ENABLED_KEY);
  const on = typeof flag === "boolean" ? flag : CHAT_APPROVAL_DEFAULT;
  if (!on) return false;
  return (await approvalBotToken()) !== null;
}

/**
 * Who may press the button. THE WHOLE allowlist, never a truncation of it.
 *
 * Read from the HARNESS's own allowlist, not from a list this feature keeps:
 * the people allowed to talk to this ClawBox over Telegram are already written
 * down, by the pairing flow the owner has already been through, and a second
 * list would be a second thing to get out of step. A Telegram user id is global
 * — the same number identifies the owner to every bot — so the ids the main bot
 * has approved are exactly the ids that may approve mail here.
 */
export async function ownerChatIds(harnessOverride?: "openclaw" | "hermes"): Promise<string[]> {
  // THE HARNESS THE QUESTION CAME FROM, not necessarily the active one. On the
  // dual SKU both inbound hooks are installed, so a reply can arrive on either
  // bot — and the list that decides whether its sender is the owner belongs to
  // the harness whose bot he typed to. Asking the ACTIVE one there would refuse
  // a paired owner, or accept one paired only on the other side.
  const harness = harnessOverride ?? (await getActiveHarness());
  const raw =
    harness === "hermes"
      ? (await readHermesApprovedUsers()).map((u) => u.id)
      : await readTelegramAllowFrom();
  const seen = new Set<string>();
  const ids: string[] = [];
  for (const id of raw) {
    const trimmed = typeof id === "string" ? id.trim() : "";
    if (!CHAT_ID_RE.test(trimmed) || seen.has(trimmed)) continue;
    seen.add(trimmed);
    ids.push(trimmed);
  }
  return ids;
}

// ── Asking ───────────────────────────────────────────────────────────────────

/**
 * The question, in full.
 *
 * Exported so a test can pin what it contains — and, more to the point, what it
 * must not omit. Every recipient and the entire body are here because a person
 * approving a message they have only seen the first line of is not consenting
 * to it.
 */
export function buildPromptText(draft: PendingEmail): string {
  const to = draft.to.join(", ");
  return [
    "ClawBox wants to send an email on your behalf.",
    "",
    `To: ${to}`,
    `Subject: ${draft.subject}`,
    "",
    draft.body,
    "",
    "Approve only if you recognise this message.",
  ].join("\n");
}

/**
 * Ask the owner, in chat, about one freshly-queued draft.
 *
 * Never throws. A question that could not be delivered must not turn a
 * successfully-queued draft into a failed send — the draft is on disk either
 * way and Settings → Email still works. The RESULT is returned rather than
 * swallowed so the send route can tell the agent the truth about whether the
 * owner was actually asked.
 */
export async function sendApprovalPrompt(draft: PendingEmail): Promise<PromptOutcome> {
  try {
    const token = await approvalBotToken();
    if (!token || !(await chatApprovalEnabled())) return { kind: "off" };

    const text = buildPromptText(draft);
    if (text.length > MAX_PROMPT_CHARS) {
      // Deliberately not truncated. See the header: no one-tap send for text
      // the owner was shown only part of.
      return { kind: "too_long" };
    }

    // The cap lives here, at the fan-out, and only here.
    const chats = (await ownerChatIds()).slice(0, MAX_PROMPT_CHATS);
    if (chats.length === 0) return { kind: "no_owner_chat" };

    const created = createPrompt({ draftId: draft.id, fingerprint: draftFingerprint(draft) });
    if (!created) return { kind: "failed", error: "Too many approval requests are already waiting." };
    // Already asked. Asking again would leave two live buttons for one email —
    // but only a prompt with MESSAGES has buttons at all, and the reply path
    // makes prompts that have none. Reporting `sent` over one of those is the
    // same false success this file's `nextStep` copy exists to avoid.
    if (!created.created) {
      return created.prompt.messages.length > 0
        ? { kind: "sent", chats: created.prompt.messages.length }
        : { kind: "asked_elsewhere" };
    }
    const prompt = created.prompt;

    let delivered = 0;
    let lastError = "";
    for (const chatId of chats) {
      try {
        const messageId = await sendApprovalMessage(token, chatId, text, [
          { text: "Approve & send", callback_data: `${APPROVE_PREFIX}${prompt.handle}` },
          { text: "Delete draft", callback_data: `${REJECT_PREFIX}${prompt.handle}` },
        ]);
        recordPromptMessage(prompt.handle, { chatId, messageId });
        delivered += 1;
      } catch (err) {
        // Telegram's own words, which is what tells an owner they have not
        // pressed Start on the approvals bot yet. Never the token.
        lastError = err instanceof TelegramApiError ? err.message : "Could not reach Telegram";
      }
    }

    if (delivered === 0) {
      // Nobody was asked, so nothing is outstanding. Leaving the prompt behind
      // would keep the poller awake for a button that exists nowhere.
      removePromptsForDraft(draft.id);
      return { kind: "failed", error: lastError || "Could not reach Telegram" };
    }

    startApprovalPoller();
    return { kind: "sent", chats: delivered };
  } catch (err) {
    console.error("[email/approval] could not ask in chat:", err instanceof Error ? err.message : err);
    return { kind: "failed", error: "Could not ask in chat" };
  }
}

/**
 * A draft was decided somewhere else — the desktop panel, the chat card, a
 * reject. Take its buttons out of the chat so the owner is not left holding a
 * control whose only possible answer is "that is no longer waiting".
 *
 * Best effort and never throws: this is tidying, and a failure here must not
 * fail an approval that has already happened.
 */
export async function retireChatPrompt(draftId: string): Promise<void> {
  try {
    const prompts = removePromptsForDraft(draftId);
    if (prompts.length === 0) return;
    const token = await approvalBotToken();
    if (!token) return;
    for (const prompt of prompts) {
      for (const message of prompt.messages) {
        await clearApprovalKeyboard(token, message.chatId, message.messageId).catch(() => undefined);
      }
    }
  } catch {
    // best-effort
  }
}

/**
 * Take every outstanding question out of the chat.
 *
 * For the moment the mail account is disconnected: the drafts go, so the
 * buttons have to go with them, and they can only be found while the store
 * still holds the chat and message ids. Clearing the records first would leave
 * live controls in the owner's Telegram whose only possible answer is an error.
 */
export async function retireAllChatPrompts(): Promise<void> {
  try {
    const outstanding = listPrompts();
    for (const prompt of outstanding) await retireChatPrompt(prompt.draftId);
  } catch {
    // best-effort
  }
}

// ── Answering ────────────────────────────────────────────────────────────────

/**
 * What to tell the owner about a draft his tap no longer applies to.
 *
 * "It was already sent or deleted" was the honest answer while nothing
 * remembered which — and it is the ambiguity the receipts store exists to end:
 * the difference between "it went out" and "you threw it away" is the whole
 * question the person tapping is asking. The store is one lookup away, so it is
 * asked, and the vague sentence is kept only for a draft it has no word about
 * (a receipt older than a day, or a build older than the store).
 */
function staleTapAnswer(draftId: string): string {
  const receipt = getOutcome(draftId);
  switch (receipt?.kind) {
    case "sent":
      return "That message has already been sent.";
    case "rejected":
      return "That draft was deleted. Nothing was sent.";
    case "duplicate":
      return "An identical message was sent, so that copy was resolved and not sent again.";
    case "failed":
      return `That message was not sent: ${receipt.error || "the mail server refused it"}.`;
    case "unconfirmed":
      return "That message was handed to the mail server and the answer never came back — check your Sent folder before sending it again.";
    default:
      return "That draft is no longer waiting — it was already sent or deleted.";
  }
}

/**
 * One tap.
 *
 * THE ORDER OF THE CHECKS IS THE SECURITY PROPERTY, so it is spelled out:
 *
 *   1. The button has to be one of ours. An unknown payload is answered and
 *      dropped without touching any state.
 *   2. The presser has to be the owner. This is checked BEFORE the prompt is
 *      claimed, so a stranger who somehow learns a handle cannot burn the
 *      owner's question by pressing it — they get a refusal and the button
 *      stays live for the person it was meant for.
 *   3. The prompt is claimed — read-and-removed in one synchronous step, so a
 *      double tap finds nothing the second time.
 *   4. What is left — the freeze check, the send and the receipt — is
 *      `settlePrompt`, shared with the reply path so the two surfaces cannot
 *      write different records for the same decision.
 */
export async function applyApprovalCallback(query: TelegramCallbackQuery): Promise<CallbackOutcome> {
  if (await applyPowerApprovalCallback(query)) return "power_handled";
  const token = await approvalBotToken();
  const data = typeof query.data === "string" ? query.data : "";
  const approve = data.startsWith(APPROVE_PREFIX);
  const reject = data.startsWith(REJECT_PREFIX);

  const say = async (text: string): Promise<void> => {
    if (!token) return;
    await answerCallback(token, query.id, text).catch(() => undefined);
  };

  // The length bound is Telegram's own: callback_data may not exceed 64 bytes,
  // so anything longer did not come from a button we posted and is not worth
  // carrying into a file lookup.
  if ((!approve && !reject) || data.length > MAX_CALLBACK_DATA) {
    await say("That button is not one this ClawBox is waiting on.");
    return "unknown_button";
  }
  const handle = data.slice((approve ? APPROVE_PREFIX : REJECT_PREFIX).length);

  // (2) — before (3), on purpose.
  const owners = await ownerChatIds();
  const presser = String(query.from.id);
  if (!owners.includes(presser)) {
    // Logged without the handle: this is the one line that survives a refused
    // tap, and it should say that a stranger pressed, not which draft.
    console.error("[email/approval] refused a tap from a user who is not on the owner allowlist");
    await say("This ClawBox does not take approvals from this account.");
    return "not_owner";
  }

  const prompt = claimPrompt(handle);
  if (!prompt) {
    await say("That approval request has already been answered or has expired.");
    return "expired";
  }

  const settled = await settlePrompt(prompt, !reject);
  await say(settled.answer);
  await settle(token, prompt, settled.note);
  return settled.outcome;
}

/**
 * What one settled question leaves behind: a verdict for the log and two
 * sentences for the owner.
 *
 * TWO sentences and not one because the button path says them in two places —
 * a `answerCallbackQuery` toast, which is short and disappears, and a reply
 * posted under the question, which stays. The reply path posts `note` only.
 */
export interface PromptSettlement {
  outcome: CallbackOutcome;
  /** The short answer. */
  answer: string;
  /** The lasting one, under the question. */
  note: string;
}

/**
 * DECIDE ONE CLAIMED PROMPT — the step every approval surface shares.
 *
 * It starts AFTER the two checks that differ per surface: the prompt has been
 * claimed (read-and-removed, so one question answers once) and the person
 * asking has been recognised. What is left is the same on all of them, and it
 * has to be, because they write the records the chat card and Settings → Email
 * both render: the freeze check, the send, and the receipt.
 *
 * THE ORDER IS THE CONTRACT, and it is the one applyApprovalCallback documents:
 * the draft is claimed with the fingerprint recorded when the question was
 * posted (so a draft queued during the reading pause cannot ride along, and one
 * whose text changed is refused rather than sent), then — and only then — the
 * SMTP client is handed anything, and the "sent" receipt is written after that
 * call has come back. Nothing here may report a send before it happened; the
 * one case this device genuinely cannot know either way is `unconfirmed`, and
 * both the receipt and the sentence say so in the same words.
 */
export async function settlePrompt(prompt: ApprovalPrompt, approve: boolean): Promise<PromptSettlement> {
  if (!approve) {
    // The same rule the approve path uses, and for the same reason: a draft
    // whose text changed is not the draft the owner read, and throwing away
    // words they never agreed to lose is not ours to do. There is no edit path
    // today; the point is that the day one arrives, both buttons already mean
    // "this exact message".
    const dropped = claimPendingIfUnchanged(prompt.draftId, prompt.fingerprint);
    if (!dropped.ok) {
      // Gone may be an Approvals send still on the wire: kept, so a refusal does not put it back.
      if (dropped.reason === "gone") rejectWhileSending(prompt.draftId, prompt.fingerprint);
      const text =
        dropped.reason === "gone"
          ? staleTapAnswer(prompt.draftId)
          : "That draft changed after this message was posted, so it was NOT deleted. Handle it in Settings → Chat apps and email → Email.";
      return { outcome: dropped.reason === "gone" ? "gone" : "changed", answer: text, note: text };
    }
    recordOutcome(dropped.draft, "rejected");
    return {
      outcome: "rejected",
      answer: "Draft deleted. Nothing was sent.",
      note: "Deleted. This message was not sent.",
    };
  }

  const settings = await getEmailCredentials();
  if (!settings) {
    return {
      outcome: "unconfigured",
      answer: "This ClawBox has no email account connected.",
      note: "Not sent: this ClawBox has no email account connected.",
    };
  }

  // The authoritative claim. A mismatch leaves the draft IN the queue — it has
  // not been consented to, and deleting text the owner never agreed to lose is
  // not ours to do.
  const claim = claimPendingIfUnchanged(prompt.draftId, prompt.fingerprint);
  if (!claim.ok) {
    const text =
      claim.reason === "gone"
        ? staleTapAnswer(prompt.draftId)
        : "That draft changed after this message was posted, so it was NOT sent. Approve it in Settings → Chat apps and email → Email.";
    return { outcome: claim.reason === "gone" ? "gone" : "changed", answer: text, note: text };
  }

  const draft = claim.draft;
  const cleared = emailStoresCleared();
  try {
    await sendMail(toSmtpConfig(settings), {
      from: settings.address,
      fromName: settings.fromName || "ClawBox",
      to: draft.to,
      subject: draft.subject,
      text: draft.body,
    });
    // Past the wire. Any exact copy still queued has now been delivered, so it
    // is resolved rather than left with a live button in Settings or in chat —
    // which is what the owner met: one request, two identical drafts, one of
    // them still asking to be sent after the other had gone.
    // Not when the account changed meanwhile: the queue is the next account's.
    const twins = (await stillConnectedAs(settings.address, cleared)) ? resolveSent(draft) : [];
    for (const twin of twins) await retireChatPrompt(twin.id);
    return {
      outcome: "sent",
      answer: "Sent.",
      note: `Sent to ${draft.to.length} recipient(s).`,
    };
  } catch (err) {
    const kind = err instanceof SmtpError ? err.kind : "network";
    // Never the recipient, never the subject, never a line of the body — the
    // same rule the pending route's log follows.
    console.error(`[email/approval] approved send failed: kind=${kind} host=${settings.smtpHost}`);
    const reason = err instanceof SmtpError ? err.message : "Could not send the message.";
    // Nothing is covered by a send that did not happen, so no twin is touched.
    // What the receipt may CLAIM depends on which failure it was: a refusal the
    // mail server spoke is "not sent", a dropped connection is something this
    // process cannot know either way — and "not sent" there is how an owner is
    // talked into sending the same message twice.
    const ending = outcomeKindFor(err);
    if (await stillConnectedAs(settings.address, cleared)) recordOutcome(draft, ending, { error: reason });
    // AND THE SAME JUDGEMENT IN THE WORDS HE READS. The receipt has said
    // `unconfirmed` since this feature shipped; the sentence in the owner's own
    // chat still said "Not sent", two lines under the comment above explaining
    // why it must not.
    const verdict =
      ending === "unconfirmed"
        ? "Handed to the mail server, and the answer never came back — check your Sent folder before sending it again."
        : `Not sent: ${reason}`;
    // The draft was claimed before the send and is out of the queue — the same
    // trade the desktop path makes, for the same reason (never send twice). It
    // is not lost: the message above this reply still holds the whole draft,
    // which is exactly why the question is never overwritten with its verdict.
    return { outcome: "send_failed", answer: verdict, note: `${verdict} The draft above is no longer queued.` };
  }
}

/**
 * Take the buttons off a prompt already IN HAND.
 *
 * `retireChatPrompt` looks a draft up in the store, which is right for a draft
 * decided somewhere else and useless for one whose prompt has just been claimed
 * — `claimPrompt` removes the record, so there is nothing left to find. The
 * reply path holds the claimed prompt, so it clears that prompt's own
 * keyboards. Best effort and never throws: this is tidying, and a failure here
 * must not fail an approval that has already happened.
 */
export async function retireClaimedPrompt(prompt: ApprovalPrompt): Promise<void> {
  try {
    if (prompt.messages.length === 0) return;
    const token = await approvalBotToken();
    if (!token) return;
    for (const message of prompt.messages) {
      await clearApprovalKeyboard(token, message.chatId, message.messageId).catch(() => undefined);
    }
  } catch {
    // best-effort
  }
}

/** Retire the buttons and post the verdict under the question. Best effort. */
async function settle(token: string | null, prompt: ApprovalPrompt, verdict: string): Promise<void> {
  if (!token) return;
  for (const message of prompt.messages) {
    await clearApprovalKeyboard(token, message.chatId, message.messageId).catch(() => undefined);
    await replyInChat(token, message.chatId, verdict, message.messageId).catch(() => undefined);
  }
}

// ── The Approvals view ───────────────────────────────────────────────────────
//
// One inbox for every action an agent waits on. Each e-mail source keeps its
// own store and its own decide path; these two functions only list it and
// answer through that path. Rows are read live from the stores, so a draft
// answered on Telegram, in the chat card or in Settings → Email is gone from
// the next list, and answering it here then says `already`.
//
// A ROW'S ID CARRIES THE VERSION IT SHOWED: `<draft id>.<fingerprint>` for the
// SMTP queue, `<card id>.<content hash>` for a mailbox draft (the card's short
// id, since a mailbox's own draft ids run to hundreds of characters). The view
// sends back only an id, and an answer must be about the text the owner read —
// the freeze `approve_batch` keeps — not about whatever the draft says by the
// time the click lands.
//
// A MAILBOX DRAFT THE VIEW COULD NOT READ is listed with `.unread` after that
// id and `approvable: false`: the owner saw no recipients and no body, so it
// may be kept (Reject) but never sent from that row — a matching hash says the
// draft did not change, not that anyone read it.
//
// No auth here: the route that calls these admits the owner's session only.

const SEND_REF_RE = /^(.+)\.([0-9a-f]{32})$/;
const DRAFT_REF_RE = /^([A-Za-z0-9_-]{22})\.([0-9a-f]{64})(\.unread)?$/;
const UNREAD_SUFFIX = ".unread";

function oneLine(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

function refused(status: number, code: string, error: string): ApprovalAnswer {
  return { ok: false, status, code, error };
}

/** Said in the row of a queued e-mail longer than the view shows, and when one is approved anyway. */
const TOO_LONG_NOTE = "This e-mail is too long to show here in full: read and approve it in Settings → Chat apps and email → Email, or reject it here.";

/** The whole message as the row shows it. */
function sendDetail(draft: Pick<PendingEmailView, "to" | "subject" | "body">): string {
  return [`To: ${draft.to.join(", ")}`, `Subject: ${draft.subject}`, "", draft.body].join("\n");
}

function sendRow(draft: PendingEmailView): ApprovalRow {
  const to = draft.to.join(", ");
  const detail = sendDetail(draft);
  const whole = shownWhole(detail, MAX_APPROVAL_DETAIL_CHARS);
  return {
    source: "email-send",
    id: `${draft.id}.${draft.fingerprint}`,
    agent: "assistant",
    action: oneLine(`Send e-mail to ${to} — ${draft.subject}`),
    // The whole message, never a preview: the reading is what lets the owner
    // catch an injected instruction (see "THE FULL TEXT" above).
    detail: whole ? detail : `${TOO_LONG_NOTE}\n${detail}`,
    detailOpen: true,
    createdAt: draft.createdAt,
    expiresAt: null,
    ...(whole ? {} : { approvable: false as const }),
  };
}

/** Said in the row of a mailbox draft longer than the view shows, and when one is approved anyway. */
const DRAFT_TOO_LONG_NOTE = "This draft is too long to show here in full, so it cannot be sent from here: send it from your mail app, or reject it here.";

/** Leads the row of a draft an earlier Send of which lost its answer: approving it may mail it twice. */
const EARLIER_SEND_LOST_NOTE = "An earlier send of this draft lost the mail service's answer, so it may have gone out already. Check your Sent folder before you approve it.";

const draftAction = (view: DraftView) => oneLine(`Send e-mail draft to ${view.to.join(", ")} — ${view.subject}`);

/** The whole draft as the row shows it: everyone it goes to, and all it says. */
function draftDetail(view: DraftView, earlierSendLost: boolean): string {
  const list = (label: string, values: readonly string[]) => (values.length ? [`${label}: ${values.join(", ")}`] : []);
  return [
    ...(earlierSendLost ? [EARLIER_SEND_LOST_NOTE, ""] : []),
    ...(view.from ? [`From: ${view.from}`] : []),
    ...list("To", view.to),
    ...list("Cc", view.cc),
    ...list("Bcc", view.bcc),
    ...list("Reply-To", view.replyTo),
    `Subject: ${view.subject}`,
    ...list("Attachments", view.attachments.map((file) => file.name)),
    "",
    view.body,
  ].join("\n");
}

/** Whether the row shows all of the draft: the mailbox's preview cut nothing, and neither does this view. */
function draftShownWhole(view: DraftView, earlierSendLost: boolean): boolean {
  return !view.bodyTruncated && !view.headerTruncated
    && shownWhole(draftAction(view), MAX_APPROVAL_ACTION_CHARS)
    && shownWhole(draftDetail(view, earlierSendLost), MAX_APPROVAL_DETAIL_CHARS);
}

function draftRow(entry: OpenDraftApproval): ApprovalRow {
  const view = entry.view;
  const whole = view !== null && draftShownWhole(view, entry.earlierSendLost);
  return {
    source: "email-draft",
    id: `${entry.cardId}.${entry.hash}${view ? "" : UNREAD_SUFFIX}`,
    agent: "assistant",
    action: view ? draftAction(view) : "Send an e-mail draft",
    // Unfolded: a Cc or Bcc is named nowhere else, and Approve mails them too.
    detailOpen: true,
    detail: view
      ? `${whole ? "" : `${DRAFT_TOO_LONG_NOTE}\n`}${draftDetail(view, entry.earlierSendLost)}`
      : "ClawBox could not read this draft from the mail service just now, so it cannot be sent from here. Open Approvals again to read it.",
    createdAt: entry.createdAt,
    expiresAt: entry.expiresAt,
    // No preview, or one too long to show whole: Reject only.
    ...(whole ? {} : { approvable: false as const }),
  };
}

/** The SMTP queue (`email-send`): this box's own file, never held up by the mailbox below. */
export async function listQueuedEmailApprovals(): Promise<ApprovalRow[]> {
  return listPending().map(sendRow);
}

/**
 * The mailbox drafts this person has an undecided card for (`email-draft`,
 * empty while that feature is off). Throws when the draft settings or ledger
 * cannot be read.
 */
export async function listDraftEmailApprovals(identity: SessionIdentity): Promise<ApprovalRow[]> {
  // Loaded here: the draft-card module pulls the session secret in behind it,
  // and every Telegram and chat path that imports this file would pay for it.
  const { listOpenDraftApprovals } = await import("@/lib/mail-draft-approval");
  return (await listOpenDraftApprovals(identity)).map(draftRow);
}

/** Every e-mail waiting on the owner: both of the above. Throws when the drafts cannot be read. */
export async function listEmailApprovals(identity: SessionIdentity): Promise<ApprovalRow[]> {
  return [...(await listQueuedEmailApprovals()), ...(await listDraftEmailApprovals(identity))];
}

/**
 * Approve or reject one row, through its source's own decide path:
 *
 *   email-send   approve = `approveQueuedDraft`, the frozen step `approve_batch`
 *                takes; reject = `reject_batch`'s step — the same frozen claim,
 *                a `rejected` receipt, the chat button retired.
 *   email-draft  `mintCard`, then `decideCard` — Send, or Keep as a draft.
 *
 * Decided elsewhere first → `{ ok: true, already: true }`, nothing done.
 */
export async function answerEmailApproval(
  source: "email-send" | "email-draft",
  id: string,
  choice: ApprovalChoice,
  identity: SessionIdentity,
  signal?: AbortSignal,
): Promise<ApprovalAnswer> {
  if (choice !== "approve" && choice !== "reject") return refused(400, "invalid_choice", "The answer must be approve or reject.");
  if (source === "email-send") return answerQueuedDraft(id, choice, signal);
  if (source === "email-draft") return answerDraftCard(id, choice, identity);
  return refused(400, "invalid_source", "That is not an e-mail approval.");
}

async function answerQueuedDraft(id: string, choice: ApprovalChoice, signal?: AbortSignal): Promise<ApprovalAnswer> {
  const ref = typeof id === "string" ? SEND_REF_RE.exec(id) : null;
  if (!ref) return refused(400, "invalid_id", "That is not an e-mail approval id.");
  const entry = { id: ref[1], fingerprint: ref[2] };

  if (choice === "reject") {
    const claim = claimPendingIfUnchanged(entry.id, entry.fingerprint);
    if (!claim.ok) {
      if (claim.reason === "changed") return refused(409, "changed", "That draft changed after it was shown, so it was not deleted.");
      // Gone may be an approve still on the wire: kept, so a refusal does not put it back.
      rejectWhileSending(entry.id, entry.fingerprint);
      return { ok: true, already: true };
    }
    // Not resolveSent's duplicate sweep: nothing was delivered, so nothing is
    // covered, and a twin the owner did not name is still theirs.
    recordOutcome(claim.draft, "rejected");
    await retireChatPrompt(claim.draft.id);
    return { ok: true, already: false };
  }

  const queued = getPending(entry.id);
  if (queued && !shownWhole(sendDetail(queued), MAX_APPROVAL_DETAIL_CHARS)) return refused(409, "too_long_to_show", TOO_LONG_NOTE);
  const settings = await getEmailCredentials();
  if (!settings) return refused(409, "unconfigured", "This device has no email account connected.");
  const cleared = emailStoresCleared();
  // Loaded here: that module imports this one for the chat button it retires.
  const { approveQueuedDraft } = await import("@/lib/email-pending-settle");
  // Held from before the claim until the put-back below is decided: a Reject
  // that finds the draft out of the queue meanwhile is kept, not lost.
  const sending = holdWhileSending(entry.id, entry.fingerprint);
  const claimedAt = Date.now();
  try {
    const settled = await approveQueuedDraft(entry, settings, signal);
    switch (settled.kind) {
      case "sent":
        return { ok: true, already: false };
      case "gone":
        // An earlier send lost its answer: not "answered", its ending is unknown.
        if (getOutcome(entry.id)?.kind === "unconfirmed") return refused(409, "earlier_send_lost", `Nothing was sent now. ${staleTapAnswer(entry.id)}`);
        return { ok: true, already: true };
      case "changed":
        return refused(409, "changed", "That draft changed after it was shown, so it was not sent.");
      case "aborted":
        return refused(503, "aborted", "Nothing was sent. Try again.");
      case "send_failed":
        // Never the recipient, never the subject, never a line of the body.
        console.error(`[email/approvals] approved send failed: kind=${settled.smtpKind} host=${settings.smtpHost}`);
        if (settled.ending === "unconfirmed") {
          // Never put back: the server may have taken it, and a second send mails it twice.
          // Its text goes on the receipt instead — out of the queue, so nothing can send
          // it again — because this view hands back no draft, as the batch route does.
          const kept = await stillConnectedAs(settings.address, cleared)
            && recordOutcome(settled.draft, "unconfirmed", { error: settled.error, body: settled.draft.body });
          return refused(502, "send_unconfirmed", `Handed to the mail server, and the answer never came back — check your Sent folder before sending it again.${kept ? "" : " This ClawBox could not keep a copy of its text: copy it from here before you close this view."}`);
        }
        // Disconnected, or another account connected, while it was on the wire: the
        // queue now belongs to that state, and this draft does not go back into it.
        if (!(await stillConnectedAs(settings.address, cleared))) {
          // Its text is nowhere else now, so the view keeps the row to copy from (`send_not_kept`).
          return refused(502, "send_not_kept", `Not sent: ${settled.error} The e-mail account was disconnected or changed meanwhile, so the draft was not put back in the queue: copy its text from here before you close this view.`);
        }
        // Rejected while it was on the wire, and that Reject was answered: the
        // owner's last word, so it stays out of the queue and its receipt says so.
        // Checked with no await before the put-back, so no Reject can slip between.
        if (sending.rejected) {
          recordOutcome(settled.draft, "rejected");
          return refused(502, "send_failed", `Not sent: ${settled.error} It was rejected meanwhile, so the draft was not put back in the queue.`);
        }
        // An identical retry the queue took while this draft was out of it, sent
        // meanwhile: the same words went out, so it is covered, not offered again.
        const sentAs = twinSentSince(settled.draft, claimedAt);
        if (sentAs) {
          recordOutcome(settled.draft, "duplicate", { sentAs });
          return refused(502, "send_failed", `Not sent: ${settled.error} An identical e-mail was sent meanwhile, so the draft was not put back in the queue.`);
        }
        // The mail server said no, so nothing went out: back in the queue,
        // unchanged, so its text is not lost with this answer (this view hands
        // back no draft, as the batch route does) and the owner can send it again
        // from Approvals or Settings. Its chat button was retired before the send
        // and is not posted again.
        const saved = restorePending(settled.draft);
        // Waiting again, so no ending: Settings would show it as both queued and "Not sent".
        forgetFailedOutcome(settled.draft.id);
        return refused(502, "send_failed", `Not sent: ${settled.error} The draft is back in the queue.${saved ? "" : " This ClawBox could not save it there, so a restart would lose it: free some storage, or copy its text now."}`);
    }
  } finally {
    sending.release();
  }
}

async function answerDraftCard(id: string, choice: ApprovalChoice, identity: SessionIdentity): Promise<ApprovalAnswer> {
  const ref = typeof id === "string" ? DRAFT_REF_RE.exec(id) : null;
  if (!ref) return refused(400, "invalid_id", "That is not an e-mail approval id.");
  // Served without a preview: Keep still works, Send never does from this row.
  if (ref[3] && choice === "approve") {
    return refused(409, "no_preview", "ClawBox could not show this draft, so it was not sent. Open Approvals again to read it first.");
  }
  const { cardDraft, decideCard, mintCard } = await import("@/lib/mail-draft-approval");
  const refusedBy = (answer: { status: number; body: Record<string, unknown> }) =>
    refused(
      answer.status,
      typeof answer.body.kind === "string" ? answer.body.kind : "refused",
      typeof answer.body.error === "string" ? answer.body.error : "ClawBox could not answer this draft.",
    );

  let shown: ReturnType<typeof cardDraft>;
  try {
    shown = cardDraft(identity, ref[1]);
  } catch {
    return refused(503, "unavailable", "ClawBox could not check this approval right now. Nothing was sent.");
  }
  // A card the ledger no longer holds was answered and aged out long ago.
  if (!shown) return { ok: true, already: true };

  // The card for the version this row showed, and no other: a draft the
  // assistant revised since is refused as `changed` before any card is made.
  const card = await mintCard(identity, shown.draftId, { expectHash: ref[2] });
  // 404 is the mailbox saying the draft is not there: sent or deleted already.
  if (card.status === 404) return { ok: true, already: true };
  if (card.status !== 200) return refusedBy(card);
  // Lost in sending, and nobody has asked again since: whether it went out is
  // unknown, so an approve is told that, not "answered". No card was made, so
  // the draft is not listed here again.
  if (choice === "approve" && card.body.state === "uncertain") {
    return refused(409, "earlier_send_lost", `Nothing was sent now. ${EARLIER_SEND_LOST_NOTE} To send it after that, use Review again on its card in the chat.`);
  }
  // Sent, being sent, lost in sending (a reject), kept or sent back for changes: answered.
  if (card.body.state !== "open" || typeof card.body.token !== "string") return { ok: true, already: true };
  // A click on a row older than its approval sends nothing, as on the card
  // itself: the card made above lists the draft again, to be read first.
  if (choice === "approve" && shown.expired) {
    return refused(410, "expired", "This approval expired, so nothing was sent. The draft is listed here again: read it, then approve it.");
  }
  // Nor does a click on a row from before a Send of this draft lost its answer:
  // the card made above may be another tab's, given out after that warning,
  // and this click's row did not carry it. Read again here: the loss may be
  // newer than the first read. One after this read stops the card itself.
  try {
    shown = cardDraft(identity, ref[1]) ?? shown;
  } catch {
    return refused(503, "unavailable", "ClawBox could not check this approval right now. Nothing was sent.");
  }
  if (choice === "approve" && shown.lostSince) {
    return refused(409, "earlier_send_lost", `Nothing was sent now. ${EARLIER_SEND_LOST_NOTE} It is listed here again.`);
  }
  // The row's own rule, asked again: this view's room is smaller than the card's.
  if (choice === "approve" && !draftShownWhole(card.body.draft as DraftView, shown.earlierSendLost)) return refused(409, "too_long_to_show", DRAFT_TOO_LONG_NOTE);

  const decided = await decideCard(identity, card.body.token, choice === "approve" ? "send" : "keep");
  if (decided.status === 200) return { ok: true, already: false };
  // Gone from the mailbox, or answered from another card in the meantime.
  if (decided.status === 404 || decided.body.kind === "reused") return { ok: true, already: true };
  return refusedBy(decided);
}

// ── The poller ───────────────────────────────────────────────────────────────
//
// It runs ONLY while a question is outstanding. A box with the feature switched
// on and nothing queued makes no requests to Telegram at all — there is nothing
// for anyone to answer, so there is nothing to listen for.

const RETRY_MIN_MS = 5_000;
const RETRY_MAX_MS = 60_000;

/**
 * The shortest a poll cycle may take.
 *
 * getUpdates is a LONG poll: it is supposed to hold the connection open for
 * POLL_TIMEOUT_S and hand back nothing. When it does not — a proxy that closes
 * idle connections early, a Telegram edge that answers at once, a stub in a
 * test — a loop with no floor becomes a tight one, and a tight loop against
 * Telegram is how a bot gets rate-limited off the network. One second costs a
 * tap nothing: the long poll is what makes it fast, and this only applies when
 * the long poll did not happen.
 */
const MIN_CYCLE_MS = 1_000;

let running = false;
let stopRequested = false;
/** Aborts the long poll that is in flight right now, if there is one. */
let pollAbort: AbortController | null = null;

export function approvalPollerRunning(): boolean {
  return running;
}

/**
 * Start listening, if a question is outstanding and nothing is listening yet.
 *
 * Idempotent: called after every prompt is posted and once at boot, and a
 * second caller must not open a second long poll against the same bot — two
 * pollers on one token is the exact conflict that made a shared bot impossible
 * in the first place.
 */
export function startApprovalPoller(): void {
  if (running) return;
  running = true;
  stopRequested = false;
  // pollLoop clears the flag on every exit path of its own; this is the
  // backstop for a throw that escapes it entirely.
  void pollLoop().finally(() => {
    running = false;
  });
}

/**
 * For shutdown and for the tests.
 *
 * Aborting matters as much as the flag. Without it the loop stays parked in a
 * long poll for up to POLL_TIMEOUT_S after being told to stop — which at
 * shutdown is an open TLS request on an embedded board, and in a test is a
 * cycle that can still write to a CLAWBOX_ROOT the teardown has deleted.
 */
export function stopApprovalPoller(): void {
  stopRequested = true;
  pollAbort?.abort();
  pollAbort = null;
}

/** A sleep that never keeps the process alive on its own. */
function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    // Never hold the process open for a poll that nobody is waiting on.
    if (typeof timer === "object" && "unref" in timer) timer.unref();
  });
}

/** The long-poll cycle. Runs while a question is outstanding, and not otherwise. */
async function pollLoop(): Promise<void> {
  let backoff = RETRY_MIN_MS;
  while (!stopRequested) {
    let token: string | null = null;
    try {
      token = await approvalBotToken();
      // Release the slot in the SAME turn as the decision to stop. Leaving it
      // to the .finally() below puts a microtask between "this loop is going to
      // exit" and "running is false", and a startApprovalPoller() landing in
      // that window declines to start — leaving a question outstanding with
      // nothing listening for its answer.
      if (!token || !(await chatApprovalEnabled()) || (countKeyboardPrompts() === 0 && !powerKeyboardPending())) {
        running = false;
        return;
      }
    } catch {
      running = false;
      return;
    }

    const startedAt = Date.now();
    pollAbort = new AbortController();
    try {
      const updates = await fetchApprovalUpdates(token, readOffset(), pollAbort.signal);
      backoff = RETRY_MIN_MS;
      for (const update of updates) {
        // Advance FIRST. A tap that throws while being handled must not be
        // replayed on the next poll: the draft may already be on the wire, and
        // "send it again to be sure" is the one outcome this feature may never
        // produce.
        advanceOffset(update.update_id + 1);
        await handleUpdate(update);
      }
      const elapsed = Date.now() - startedAt;
      if (elapsed < MIN_CYCLE_MS) await delay(MIN_CYCLE_MS - elapsed);
    } catch (err) {
      // A stop request aborts the request in flight, and the failure it causes
      // is not news. Leave without waiting out a backoff nobody is waiting for.
      if (stopRequested) break;
      console.error("[email/approval] poll failed:", err instanceof Error ? err.message : err);
      await delay(backoff);
      backoff = Math.min(backoff * 2, RETRY_MAX_MS);
    } finally {
      pollAbort = null;
    }
  }
  running = false;
}

/** One update off the wire. A throw here must not take the loop down with it. */
async function handleUpdate(update: TelegramUpdate): Promise<void> {
  if (!update.callback_query) return;
  try {
    await applyApprovalCallback(update.callback_query);
  } catch (err) {
    console.error("[email/approval] could not handle a tap:", err instanceof Error ? err.message : err);
  }
}
