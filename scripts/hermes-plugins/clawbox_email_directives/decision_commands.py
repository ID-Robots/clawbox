"""A tap on a Coding Agent decision button — the choices under a "waiting on
you" message in the owner's Telegram chat.

ONE SEAM ON THIS HARNESS: the tap is a ``callback_query``, and Hermes'
Telegram adapter dispatches callback data on a fixed prefix table (``mp:``,
``cp:``, ``ea:``, ``update_prompt:`` …) and DROPS anything else — it never
becomes a message, so the model never sees it and no inbound hook can either.
So, like the update notice's button (``update_commands.py``), a PTB
``CallbackQueryHandler`` registered through ``ctx.register_telegram_handler``
and scoped with ``pattern=`` to exactly this button's namespace, so every core
button flow keeps working. OpenClaw instead turns an unknown tap into a
synthetic ``callback_data: clawbox-decision:…`` message, which its twin
(``decision-commands.mjs``) claims in ``before_dispatch``.

WHAT IT DOES NOT DECIDE. Not who the owner is (the handler runs before Hermes'
own auth), not which entry or choice the tap names, not whether the entry is
still open. It acknowledges the tap, hands the presser and the data to
``/setup-api/coding-agent/decisions/chat-answer``, and retires the buttons once
ClawBox took it. Every gate is on the ClawBox side, which also answers the
owner in the chat.
"""

from __future__ import annotations

import asyncio
import json
import logging
import re
import urllib.error
import urllib.request

from . import approvals

logger = logging.getLogger(__name__)

#: ``DECISION_BUTTON_PREFIX`` in src/lib/coding-decision-notify.ts.
DECISION_BUTTON_PREFIX = "clawbox-decision:"

#: The namespace, identical to ``looksLikeDecisionTap`` (pinned by
#: src/tests/unit/coding-decision-plugin-parity.test.ts): the bare data, or the
#: form OpenClaw gives a tap. Printable ASCII only, so the two languages read
#: the same characters the same way.
TAP_SHAPE = re.compile(r"(?:callback_data: )?clawbox-decision:[!-~]{0,64}")

#: The handler's scope: this button's namespace and nothing a core flow uses.
CALLBACK_PATTERN = r"^clawbox-decision:"

#: ClawBox answers before it carries the answer out, so this is a loopback round trip.
TIMEOUT_S = 15

#: The byte order mark, and every character JavaScript's ``String.prototype.trim``
#: removes — named by code, so this copy trims EXACTLY what the TypeScript and
#: OpenClaw copies do (``str.strip()`` alone would also take U+001C–U+001F and
#: U+0085, which JavaScript keeps).
_BOM = chr(0xFEFF)
_JS_TRIM = "".join(
    chr(code)
    for code in (
        0x09, 0x0A, 0x0B, 0x0C, 0x0D, 0x20, 0xA0, 0x1680,
        *range(0x2000, 0x200B),
        0x2028, 0x2029, 0x202F, 0x205F, 0x3000, 0xFEFF,
    )
)


def looks_like_decision_tap(text) -> bool:
    """``fullmatch`` on the BOM-free, JavaScript-trimmed text."""
    if not isinstance(text, str):
        return False
    return TAP_SHAPE.fullmatch(text.replace(_BOM, "").strip(_JS_TRIM)) is not None


def _post(token: str, body: dict) -> tuple[int, bool]:
    matched = approvals.TOKEN_RE.fullmatch(token.strip())
    if not matched:
        return 0, False
    request = urllib.request.Request(
        f"{approvals.API_BASE}/setup-api/coding-agent/decisions/chat-answer",
        data=json.dumps(body).encode("utf-8"),
        headers={"content-type": "application/json", "authorization": f"Bearer {matched.group(0)}"},
        method="POST",
    )
    try:
        with urllib.request.urlopen(request, timeout=TIMEOUT_S) as response:  # noqa: S310 - loopback, fixed scheme
            if response.status != 200:
                return response.status, False
            answer = json.loads(response.read().decode("utf-8"))
    except urllib.error.HTTPError as err:
        return err.code, False
    return 200, isinstance(answer, dict) and answer.get("handled") is True


def ask_clawbox(body: dict) -> bool:
    """True when ClawBox took the tap. Never raises."""
    token = approvals._api_token()
    if not token:
        return False
    try:
        status, handled = _post(token, body)
        if status in (401, 403):
            approvals._cached_token = None
            fresh = approvals._api_token()
            if fresh and fresh != token:
                _, handled = _post(fresh, body)
        return handled
    except Exception:  # noqa: BLE001 - a handler must never raise into the adapter
        logger.warning("clawbox_email_directives: ClawBox could not be asked about a decision button", exc_info=True)
        return False


def _str_id(value) -> str:
    if isinstance(value, bool):
        return ""
    if isinstance(value, int):
        return str(value)
    return value.strip() if isinstance(value, str) else ""


async def on_decision_button(update, context=None) -> None:
    """A decision button's tap: acknowledge it, hand the presser to ClawBox, retire the buttons."""
    query = getattr(update, "callback_query", None)
    data = getattr(query, "data", None) if query is not None else None
    if not isinstance(data, str) or not data.startswith(DECISION_BUTTON_PREFIX):
        return
    try:
        await query.answer()
    except Exception:  # noqa: BLE001 - a spinner left on the button is cosmetic
        pass
    try:
        message = getattr(query, "message", None)
        chat = getattr(message, "chat", None)
        chat_type = getattr(chat, "type", None)
        body = {
            "senderId": _str_id(getattr(getattr(query, "from_user", None), "id", None)),
            "chatId": _str_id(getattr(chat, "id", None)),
            "isGroup": isinstance(chat_type, str) and chat_type.strip().lower() != "private",
            "text": data,
            "channel": "telegram",
            "harness": "hermes",
        }
        if not body["senderId"]:
            return
        if await asyncio.to_thread(ask_clawbox, body):
            # One message, one answer — ClawBox says in the chat what it did.
            try:
                await query.edit_message_reply_markup(reply_markup=None)
            except Exception:  # noqa: BLE001
                pass
        else:
            logger.warning("clawbox_email_directives: a decision button's tap could not be handed to ClawBox")
    except Exception:  # noqa: BLE001
        logger.warning("clawbox_email_directives: the decision button handler failed", exc_info=True)


def telegram_handler_factory(native, adapter=None) -> None:
    """``register_telegram_handler``'s factory: one handler, scoped to the decision buttons only."""
    from telegram.ext import CallbackQueryHandler  # the adapter's own dependency, imported where it is used

    native.add_handler(CallbackQueryHandler(on_decision_button, pattern=CALLBACK_PATTERN))


def register_telegram_handlers(ctx) -> bool:
    """Wire the decision buttons where this Hermes can; True when it did. Never raises.

    A Hermes without ``register_telegram_handler`` drops the tap unanswered —
    never to the model — and the decision is still answered in the Coding
    Agent app. The warning below is what says so.
    """
    register = getattr(ctx, "register_telegram_handler", None)
    if not callable(register):
        logger.warning("clawbox_email_directives: this Hermes cannot register Telegram handlers; Coding Agent decision buttons will not answer (answer in the Coding Agent app)")
        return False
    try:
        register(telegram_handler_factory)
        return True
    except Exception:  # noqa: BLE001
        logger.warning("clawbox_email_directives: could not wire the decision buttons", exc_info=True)
        return False
