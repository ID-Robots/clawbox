// A tap on a Coding Agent decision button — the choices under a "waiting on
// you" message in the owner's Telegram chat — taken off the wire before the
// model sees it.
//
// SAME SEAM AS update-commands.mjs: `before_dispatch`. OpenClaw turns an
// inline-button tap it has no handler for into a synthetic message from the
// presser — `callback_data: clawbox-decision:<id>:<n>:<secret>` — after its own sender
// authorization, so by the time it reaches this hook the tap is text.
//
// WHAT IT DOES NOT DECIDE. Not who the owner is, not which entry or choice the
// tap names, not whether the entry is still open: it matches the namespace,
// hands the message to /setup-api/coding-agent/decisions/chat-answer and
// claims it. Every gate is on the ClawBox side, which also answers the owner
// in the chat.
//
// FAIL CLOSED. Everything in the button's namespace is claimed, whatever
// ClawBox answers or whether it can be asked at all: a decision tap is the
// owner's answer to the box, never a message for the model.

import { API_BASE, TOKEN_RE, apiToken, channelOf, contentOf, forgetApiToken, senderOf } from "./email-approvals.mjs";

/** `DECISION_BUTTON_PREFIX` in src/lib/coding-decision-notify.ts. */
export const DECISION_BUTTON_PREFIX = "clawbox-decision:";

/**
 * The namespace, identical to `looksLikeDecisionTap` (pinned by
 * src/tests/unit/coding-decision-plugin-parity.test.ts): the bare data, or the
 * form OpenClaw gives a tap. Printable ASCII only, so the two languages read
 * the same characters the same way.
 */
const TAP_SHAPE = /^(?:callback_data: )?clawbox-decision:[!-~]{0,64}$/;

/** U+FEFF, the byte order mark, by its code — never as the invisible character itself. */
const BOM = String.fromCharCode(0xfeff);

export function looksLikeDecisionTap(text) {
  if (typeof text !== "string") return false;
  // The byte order mark off, then the engine's own trim (email-approvals.mjs).
  return TAP_SHAPE.test(text.split(BOM).join("").trim());
}

/** ClawBox answers before it carries the answer out, so this is a loopback round trip. */
const TIMEOUT_MS = 15_000;

/** Said in the chat when ClawBox could not be asked — and nothing else happens. */
export const UNAVAILABLE_TEXT = "ClawBox could not take that answer just now. Try the button again in a minute, or answer in the Coding Agent app.";

/** Said when the namespace turns up on a channel the box does not send decisions on. */
export const OTHER_CHANNEL_TEXT = "Decision buttons are answered in Telegram or in the Coding Agent app.";

async function ask(token, body) {
  const matched = TOKEN_RE.exec(token.trim());
  if (!matched) return { status: 0, handled: false };
  const res = await fetch(`${API_BASE}/setup-api/coding-agent/decisions/chat-answer`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${matched[1]}` },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  if (!res.ok) return { status: res.status, handled: false };
  const answer = await res.json().catch(() => null);
  return { status: res.status, handled: !!answer && answer.handled === true };
}

/**
 * `{ handled: true }` when ClawBox took the tap (it answers the owner itself,
 * on the same bot); `{ handled: true, text }` when it could not be asked;
 * `undefined` for everything outside the button's namespace.
 */
export async function onDecisionTap(event, ctx) {
  const text = contentOf(event);
  if (!looksLikeDecisionTap(text)) return undefined;
  if (channelOf(event, ctx) !== "telegram") return { handled: true, text: OTHER_CHANNEL_TEXT };
  const senderId = senderOf(event, ctx);
  if (!senderId) return { handled: true, text: UNAVAILABLE_TEXT };

  const body = {
    senderId,
    text,
    channel: "telegram",
    harness: "openclaw",
    // As update-commands.mjs: the event carries `isGroup`; in a private chat
    // the chat IS the sender, so this is the whole question.
    isGroup: event?.isGroup === true || ctx?.isGroup === true,
  };
  try {
    const token = apiToken();
    if (!token) return { handled: true, text: UNAVAILABLE_TEXT };
    let answer = await ask(token, body);
    if (answer.status === 401 || answer.status === 403) {
      // A stale cached bearer: read the file once more, as the email hook does.
      forgetApiToken();
      const fresh = apiToken();
      if (fresh && fresh !== token) answer = await ask(fresh, body);
    }
    return answer.handled ? { handled: true } : { handled: true, text: UNAVAILABLE_TEXT };
  } catch {
    return { handled: true, text: UNAVAILABLE_TEXT };
  }
}
