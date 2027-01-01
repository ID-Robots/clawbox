"""ClawBox's outbound guard for ``EMAIL:`` card directives, as a Hermes plugin.

WHAT IT IS FOR. ``EMAIL:4471`` is how the agent tells a ClawBox CHAT that its
reply refers to a message the owner can open: ``chat-email-refs.ts`` lifts the
line out and the bubble shows a card. Telegram, WhatsApp, Discord and every
other channel have no cards, so there the line is an internal id printed at the
owner — the 2026-09-03 screenshot behind TASK-679.

PR #605 fixed the half ClawBox owns: the email tools now ask for the directive
only on the two ClawBox chat surfaces. That half is a SENTENCE in a tool result,
and a sentence is something a model can misread. This is the other half: the
strip happens on the way out, whatever the model wrote.

THE NATIVE SEAM. ``transform_llm_output`` — Hermes' own plugin hook, fired once
per turn after the tool loop and BEFORE delivery and speech
(``agent/turn_finalizer.py:592-613`` in the 0.20.5 checkout on the box). A
non-empty ``str`` return replaces the reply; ``None`` leaves it alone; the
dispatcher catches every exception (``hermes_cli/plugins.py:5140``,
``turn_finalizer.py:612``), so a fault here can never block a reply.

WHY THE RULE IS "KEEP ON A NAMED SET, STRIP OTHERWISE" AND NEVER A CHANNEL
DENY-LIST. ``Platform._missing_`` (``gateway/config.py:349``) mints a platform
member for any channel a plugin adapter brings, so a deny-list of channel names
would silently miss the next channel anyone installs. The keep-list is closed
and knowable; everything outside it is a surface where a card cannot render.
"""

from __future__ import annotations

import logging
import sys

from .approvals import pre_gateway_dispatch as approvals_pre_gateway_dispatch
from .decision_commands import register_telegram_handlers as register_decision_telegram_handlers
from .email_directives import strip_draft_directives, strip_email_directives
from .exec_approvals import on_approval as exec_approvals_on_approval
from .exec_approvals import set_profile as exec_approvals_set_profile
from .update_commands import pre_gateway_dispatch as update_pre_gateway_dispatch
from .update_commands import register_telegram_handlers

logger = logging.getLogger(__name__)

#: Surfaces that KEEP the directive.
#:
#: ``clawbox-chat`` is ClawBox's own label: its dashboard chat names itself in
#: the ``session.create``/``session.resume`` params (``src/lib/
#: hermes-dashboard-turn.ts``), Hermes stores it as the session ``source``
#: (``tui_gateway/methods_session.py:35,106``) and hands it to the agent as
#: ``platform`` (``tui_gateway/server.py:7199`` → ``agent/agent_init.py:654``).
#: Nothing but ClawBox produces that string, and it is the surface that renders
#: the card — so the directive has to survive there.
#:
#: The rest is Hermes' OWN definition of a surface with a person at the machine,
#: copied from ``agent/coding_context.py:72``
#: (``INTERACTIVE_CODING_PLATFORMS = {"cli", "tui", "acp", "desktop", ""}``)
#: rather than invented here. ``cli`` is deliberately among them and carries its
#: own weight twice: it is ClawBox's chat spawn fallback (``/setup-api/hermes/
#: chat`` runs ``hermes chat -q``, which sets ``platform="cli"``), and on that
#: path a REPLACING transform would make the CLI print
#: "[Response transformed after streaming]" above the whole answer
#: (``cli.py:3502-3518``) — a banner ClawBox's route would capture as part of
#: the reply. Keeping ``cli`` means this plugin never fires there.
#:
#: ``subagent`` and ``curator`` are here for a different reason: they are not
#: SURFACES at all. A delegated turn's answer is consumed by the PARENT AGENT
#: (``tools/delegate_tool.py:1955``, ``agent/curator.py:1949``), so a strip there
#: deletes something the parent still needs rather than something a person
#: cannot use — the owner asks the chat to read their mail, the mailbox work is
#: delegated, and the parent comes back with a summary whose ids are already
#: gone and no cards to render. ``cron`` and ``api_server`` are deliberately NOT
#: here: their output does end up in front of somebody.
KEEP_PLATFORMS = frozenset(
    {"", "cli", "tui", "acp", "desktop", "clawbox-chat", "subagent", "curator"}
)

#: What a reply that was NOTHING BUT directives becomes.
#:
#: The hook cannot say "send nothing": ``turn_finalizer.py:607`` accepts a
#: replacement only when it is a non-empty ``str``, and the shipped docs say so
#: outright ("an empty string is not accepted as a replacement"). So the choice
#: on this harness is between delivering the internal ids and delivering
#: something that carries none. This is the second. It cannot be mistaken for
#: an answer, it is the same in every language, and it is unreachable unless the
#: model both ignored the tool instruction AND wrote no prose at all.
#:
#: THE OPENCLAW TWIN ANSWERS THIS DIFFERENTLY, and deliberately: there the hook
#: returns an empty text and the core suppresses the message outright
#: (`empty_after_reply_payload_sending_hook`), which is the better outcome and
#: is simply not available here. The divergence is the harnesses', not a
#: decision taken twice — see
#: `scripts/openclaw-plugins/clawbox-email-directives/index.mjs`.
EMPTY_REPLY_PLACEHOLDER = "…"


def _without_box_files(text, platform, kwargs):
    """What clawbox_staff_guard takes out of a contact's reply (TASK-4226). Hermes
    keeps the first plugin's rewrite alone and this plugin is loaded first, so a
    reply with an `EMAIL:` line would pass by the guard."""
    guard = sys.modules.get(__name__.replace("clawbox_email_directives", "clawbox_staff_guard"))
    kept = guard.transform_llm_output(response_text=text, platform=platform, **kwargs) if guard else None
    return text if kept is None else kept


def transform_llm_output(response_text=None, platform=None, **kwargs):
    """The reply without its `EMAIL:` directives, or `None` to leave it alone.

    `None` on every "nothing to do" path, because that is the return Hermes
    reads as "unchanged" — an unnecessary replacement would set
    `response_transformed`, which makes the gateway re-send or edit an already
    streamed message (`gateway/run.py:29745`, `:29804`) for no reason.
    """
    try:
        if not isinstance(response_text, str) or not response_text:
            return None
        if (platform or "").strip().lower() in KEEP_PLATFORMS:
            return None
        # `EMAIL:` lines first, then `EMAIL_DRAFT:` lines: the order the chat applies them in.
        stripped = strip_draft_directives(strip_email_directives(response_text))
        if stripped == response_text:
            return None
        return _without_box_files(stripped, platform, kwargs) or EMPTY_REPLY_PLACEHOLDER
    except Exception:
        # Belt AND braces: Hermes already catches this (plugins.py:5140), and
        # catching it here too keeps the failure attributable to this plugin in
        # the log instead of to the hook name. Either way the turn continues
        # with the reply as the model wrote it — a directive read by the owner
        # is a blemish, a reply that never arrives is a broken box.
        logger.warning("clawbox_email_directives: leaving the reply unchanged", exc_info=True)
        return None


def pre_gateway_dispatch(event=None, **kwargs):
    """The one inbound hook, two disjoint shapes.

    /update (``update_commands.py``) first, then the owner's emailed-draft reply
    (``approvals.py``). Neither shape can match what the other claims, so the
    order only decides which regex runs first; ``None`` from both is ordinary
    conversation, left to the agent.
    """
    claimed = update_pre_gateway_dispatch(event=event, **kwargs)
    if claimed is not None:
        return claimed
    return approvals_pre_gateway_dispatch(event=event, **kwargs)


def register(ctx) -> None:
    ctx.register_hook("transform_llm_output", transform_llm_output)
    # The inbound half. See approvals.py and update_commands.py: it claims ONLY
    # a message that is exactly a verb and a code, or /update, so every other
    # message reaches the agent untouched.
    ctx.register_hook("pre_gateway_dispatch", pre_gateway_dispatch)
    # The weekly update notice's button. Hermes drops callback data it has no
    # handler for, so the tap needs a scoped handler of its own; a Hermes that
    # cannot take one still answers /update.
    register_telegram_handlers(ctx)
    # The Coding Agent's decision buttons, the same way and for the same
    # reason (decision_commands.py); without a handler a tap is dropped, never
    # passed to the model, and the decision is answered in the app.
    register_decision_telegram_handlers(ctx)
    # Hermes' pending tool approvals, mirrored into ClawBox's Approvals view and
    # answered there with Hermes' own resolve (exec_approvals.py). Observers: an
    # approval is never changed by them, only reported.
    try:
        exec_approvals_set_profile(getattr(ctx, "profile_name", ""))
    except Exception:  # noqa: BLE001 - the profile is only a label
        pass
    ctx.register_hook("pre_approval_request", exec_approvals_on_approval)
    ctx.register_hook("post_approval_response", exec_approvals_on_approval)


__all__ = ["pre_gateway_dispatch", "register", "transform_llm_output"]
