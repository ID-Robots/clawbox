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
when that cannot be told; the desktop chat and the CLI are not. A scheduled job
counts as a chat app when it was made in one or reports to one: a contact can
approve a job of their own, and change one made elsewhere.

A PERSON WHO IS NOT THE OWNER (TASK-4301). On a home box with more people each
has a profile of their own, and the same hook holds its tools to the table's
``person`` section. Sessions from before that lie in the owner's store: the
``transform_tool_result`` hook takes them out of what the owner's search finds,
and other people's chats out of a file search that starts above their stores.
A scheduled job from before does not say who made it, so on such a box it does
not search past chats; neither does a turn whose profile cannot be told.

Hook failures never block in Hermes, so this one judges defensively: a call it
cannot judge on a staff or a person's profile is refused.
"""

from __future__ import annotations

import json
import logging
import os
import re

from .staff_guard import (
    OLD_JOB_REFUSAL,
    OTHERS_CHATS_REFUSAL,
    PAST_CHATS_REFUSAL,
    UNKNOWN_PERSON_REFUSAL,
    block,
    block_person,
    job_is_the_owners,
    job_places,
    judge,
    only_one_contact,
    person_of,
    searches_files,
    searches_past_chats,
    several_people,
    staff_member_of,
    without_others_files,
    without_others_sessions,
)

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


def _scheduled_job(session_id, task_id):
    """The id of the scheduled job this turn runs, "" when it cannot be told, None in any other turn."""
    try:
        from gateway.session_cron import current_execution

        # (authority, session, job, execution); a helper agent of the job has it too.
        running = current_execution()
        if running:
            return str(running[2] or "")
    except Exception:
        pass
    named = re.match(r"cron:([^:]+):", str(task_id or "")) or re.match(r"cron_(.+)_\d{8}_\d{6}$", str(session_id or ""))
    if named:
        return named.group(1)
    try:
        from gateway.session_context import get_session_env

        in_job = bool(get_session_env("HERMES_CRON_SESSION"))
    except Exception:
        in_job = False
    return "" if in_job or str(session_id or "").startswith("cron_") else None


def _from_chat_app(home, session_id, task_id):
    """Does this turn, or the job it runs, come from a chat app? Raises when Hermes cannot say."""
    from gateway import session_context

    surfaces = [
        os.environ.get("HERMES_PLATFORM"),
        session_context.get_session_env("HERMES_SESSION_PLATFORM"),
        session_context.get_session_env("HERMES_SESSION_SOURCE"),
    ]
    job = _scheduled_job(session_id, task_id)
    if job is not None:
        # Hermes runs a job without the platform it was made in, and knows where
        # it will send the result also when the job names no place.
        surfaces += [*job_places(home, job), session_context.get_session_env("HERMES_CRON_AUTO_DELIVER_PLATFORM")]
    others = _NOT_CHAT_APPS | frozenset(getattr(session_context, "NON_MESSAGING_SESSION_SURFACES", ()))
    return any(str(surface or "").strip().lower() not in others for surface in surfaces)


def _past_chats_refusal(tool_name, args, home, session_id, task_id):
    """Why this turn may not search past chats, or None. What a staff or a person's profile may search is judge()'s."""
    try:
        if not searches_past_chats(tool_name, args):
            return None
        if home is None:
            return UNKNOWN_PERSON_REFUSAL
        if staff_member_of(home) is not None or person_of(home) is not None:
            return None
        job = _scheduled_job(session_id, task_id)
        if job is not None and several_people() and not job_is_the_owners(home, job):
            return OLD_JOB_REFUSAL
        try:
            asked_in_chat_app = _from_chat_app(home, session_id, task_id)
        except Exception:
            asked_in_chat_app = True
        return PAST_CHATS_REFUSAL if asked_in_chat_app and not only_one_contact(home, os.environ) else None
    except Exception as err:
        # The kind only: these files name the people who may write.
        logger.warning("clawbox_staff_guard: could not count the contacts (%s)", type(err).__name__)
        return PAST_CHATS_REFUSAL


def pre_tool_call(tool_name=None, args=None, session_id=None, task_id=None, **kwargs):
    home = _current_home()
    refusal = _past_chats_refusal(str(tool_name or ""), args, home, session_id, task_id)
    if refusal is not None:
        return refusal
    try:
        return judge(str(tool_name or ""), args, home)
    except Exception:
        logger.warning("clawbox_staff_guard: could not judge a tool call", exc_info=True)
        # The table itself may not load; such a profile still looks like one.
        if "clawbox-staff-" in str(home):
            return block("the staff policy could not be applied to this call")
        if "clawbox-person-" in str(home):
            return block_person("the rules for this person's assistant could not be applied to this call")
        return None


def transform_tool_result(tool_name=None, args=None, result=None, **kwargs):
    """The owner's searches without other people's chats: of past chats, what others wrote before each had a
    store of their own; of files, what lies in the stores they have now."""
    past_chats, files = (searches(str(tool_name or ""), args) for searches in (searches_past_chats, searches_files))
    if not past_chats and not files:
        return None
    home = _current_home()
    try:
        if staff_member_of(home) is not None or person_of(home) is not None:
            return None
        kept = without_others_sessions(result, home) if past_chats else None
        found = without_others_files(result if kept is None else kept, home) if files else None
        return kept if found is None else found
    except Exception as err:
        logger.warning("clawbox_staff_guard: could not tell whose the found chats are (%s)", type(err).__name__)
        return json.dumps({"error": OTHERS_CHATS_REFUSAL["message"]})


def register(ctx) -> None:
    ctx.register_hook("pre_tool_call", pre_tool_call)
    ctx.register_hook("transform_tool_result", transform_tool_result)
