"""ClawBox's staff guard, as a Hermes plugin (TASK-2444, TASK-2445).

WHAT IT IS FOR. On an organisation box (org_mode, src/lib/org-mode.ts) a member
of staff's chat runs on a Hermes profile of their own,
``~/.hermes/profiles/clawbox-staff-<name>`` (src/lib/hermes-staff-profile.ts),
whose config.yaml builds the agent with the staff toolsets of
config/org-staff-policy.json and nothing else. This hook is the part of the rule
toolsets cannot express — a member's file tools write only inside their own
folder and read only there or in the chat's staged attachments — and a second
refusal of every tool the table does not name. See staff_guard.py.

THE NATIVE SEAM. Hermes' ``pre_tool_call`` hook (hermes_cli/plugins.py
``_get_pre_tool_call_directive_details``): a ``{"action": "block", "message"}``
return vetoes the call and its message becomes the tool result; ``{"action":
"modify", "args"}`` runs it with those arguments. The hook runs in the turn's
own context, where ``get_hermes_home()`` is the session's profile home — the
dashboard binds it per session (tui_gateway/methods_session.py), and the tool
pool copies the context into its workers (tools/daemon_pool.py).

PAST CHATS (TASK-4152). Hermes limits ``session_search`` only in groups, so in a
private chat with the bot one approved contact could read another's. A turn from
a chat app is refused it while more than one contact can write to the box, or
when that cannot be told; the desktop chat, the CLI and scheduled jobs are not.

Hook failures never block in Hermes, so this one judges defensively: a call it
cannot judge on a staff profile is refused.
"""

from __future__ import annotations

import logging
import os

from .staff_guard import PAST_CHATS_REFUSAL, block, judge, only_one_contact, searches_past_chats, staff_member_of

logger = logging.getLogger(__name__)

# Where a turn can come from other than a chat app. Hermes keeps its own list and
# takes every other name for a chat app; "clawbox-chat" is what the ClawBox
# desktop calls itself (src/lib/hermes-dashboard-turn.ts).
_NOT_CHAT_APPS = frozenset({"", "api_server", "cli", "clawbox-chat", "codex", "cron", "desktop", "gateway", "kanban", "local", "tool", "tui"})


def _current_home():
    try:
        from hermes_constants import get_hermes_home

        return get_hermes_home()
    except Exception:
        return None


def _from_chat_app():
    """Does this turn come from a chat app? Yes when Hermes cannot say."""
    try:
        from gateway import session_context

        surfaces = (
            os.environ.get("HERMES_PLATFORM"),
            session_context.get_session_env("HERMES_SESSION_PLATFORM"),
            session_context.get_session_env("HERMES_SESSION_SOURCE"),
        )
        others = _NOT_CHAT_APPS | frozenset(getattr(session_context, "NON_MESSAGING_SESSION_SURFACES", ()))
        return any(str(surface or "").strip().lower() not in others for surface in surfaces)
    except Exception:
        return True


def _refuses_past_chats(tool_name, args, home, session_id):
    # A scheduled job may carry the chat it was made in; its session is named cron_…
    if str(session_id or "").startswith("cron_") or not _from_chat_app():
        return False
    try:
        return (
            searches_past_chats(tool_name, args)
            and staff_member_of(home) is None
            and not only_one_contact(home, os.environ)
        )
    except Exception as err:
        # The kind only: these files name the people who may write.
        logger.warning("clawbox_staff_guard: could not count the contacts (%s)", type(err).__name__)
        return True


def pre_tool_call(tool_name=None, args=None, session_id=None, **kwargs):
    home = _current_home()
    if _refuses_past_chats(str(tool_name or ""), args, home, session_id):
        return PAST_CHATS_REFUSAL
    try:
        return judge(str(tool_name or ""), args, home)
    except Exception:
        logger.warning("clawbox_staff_guard: could not judge a tool call", exc_info=True)
        try:
            if staff_member_of(home) is not None:
                return block("the staff policy could not be applied to this call")
        except Exception:
            # The table itself would not load; a staff profile still looks like one.
            if home is not None and "clawbox-staff-" in str(home):
                return block("the staff policy could not be read")
        return None


def register(ctx) -> None:
    ctx.register_hook("pre_tool_call", pre_tool_call)
