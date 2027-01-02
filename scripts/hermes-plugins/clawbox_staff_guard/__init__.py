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

CONTACTS (TASK-4226). A turn of somebody in a chat app who is not the owner runs
no commands and opens no files, unless the owner allowed it: contact_tools.py.
A scheduled job counts as its maker's. The desktop chat and the CLI are not judged.

Hook failures never block in Hermes, so this one judges defensively: a call it
cannot judge on a staff profile, or in a chat app, is refused.
"""

from __future__ import annotations

import logging
import os
import re

from .contact_tools import REFUSED_REPLY, block_contact, inbound_text, is_held, job_maker, refusal, without_files
from .staff_guard import (
    PAST_CHATS_REFUSAL,
    block,
    job_places,
    judge,
    only_one_contact,
    searches_past_chats,
    staff_member_of,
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


def _refuses_past_chats(tool_name, args, home, session_id, task_id):
    try:
        if not searches_past_chats(tool_name, args) or staff_member_of(home) is not None:
            return False
        try:
            asked_in_chat_app = _from_chat_app(home, session_id, task_id)
        except Exception:
            asked_in_chat_app = True
        return asked_in_chat_app and not only_one_contact(home, os.environ)
    except Exception as err:
        # The kind only: these files name the people who may write.
        logger.warning("clawbox_staff_guard: could not count the contacts (%s)", type(err).__name__)
        return True


def _person(home, session_id, task_id):
    """Who this turn is for, ``(platform, user)``, ``user`` empty when it cannot be said; None on the box itself."""
    from gateway import session_context

    env = session_context.get_session_env
    others = _NOT_CHAT_APPS | frozenset(getattr(session_context, "NON_MESSAGING_SESSION_SURFACES", ()))
    job = _scheduled_job(session_id, task_id)
    if job is not None:
        # One made through Hermes' own API names that as its place: the box itself.
        maker = job_maker(home, job)
        return maker if maker and maker[0] not in others else None
    # Not HERMES_SESSION_SOURCE: a chat app's conversation carried on from the desktop keeps it.
    surfaces = (env("HERMES_SESSION_PLATFORM"), os.environ.get("HERMES_PLATFORM"))
    platform = next((name for name in (str(one or "").strip().lower() for one in surfaces) if name not in others), None)
    if platform is None:
        return None
    # The sender of this very turn; empty once somebody else's message joined it. In a
    # private chat there is nobody else, so the chat's own person stands for them.
    private = str(env("HERMES_SESSION_CHAT_TYPE") or "").strip().lower() in ("dm", "direct", "private")
    return platform, env("HERMES_SESSION_ACTOR_ID") or (env("HERMES_SESSION_USER_ID") if private else "")


def _held(home, session_id, task_id):
    """Is this the turn of a contact with no commands and no files? One that cannot be told is."""
    if staff_member_of(home) is not None:
        return False
    try:
        person = _person(home, session_id, task_id)
        return person is not None and is_held(*person, home)
    except Exception as err:
        logger.warning("clawbox_staff_guard: could not tell who is asking (%s)", type(err).__name__)
        return True


def _contact_refusal(tool_name, args, home, session_id, task_id):
    try:
        if not _held(home, session_id, task_id):
            return None
        reason = refusal(tool_name, args)
    except Exception as err:
        logger.warning("clawbox_staff_guard: could not judge a contact's call (%s)", type(err).__name__)
        reason = "the rule for contacts could not be read"
    return block_contact(reason) if reason else None


def pre_tool_call(tool_name=None, args=None, session_id=None, task_id=None, **kwargs):
    home = _current_home()
    refused = _contact_refusal(str(tool_name or ""), args, home, session_id, task_id)
    if refused:
        return refused
    if _refuses_past_chats(str(tool_name or ""), args, home, session_id, task_id):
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


def _files_in(text):
    """Every file of the box Hermes would send with this reply, as its own readers find them."""
    from gateway.platforms.base import BasePlatformAdapter

    found = [path for path, _voice in BasePlatformAdapter.extract_media(text)[0]]
    found += BasePlatformAdapter.extract_local_files(text)[0]
    found += [url for url, _alt in BasePlatformAdapter.extract_images(text)[0] if not re.match(r"(?i)^(?:https?://|data:)", url)]
    return found


def _sendable(path):
    """Is this a file Hermes made itself (a picture, a voice reply) or was sent in the chat?"""
    from gateway.platforms.base import MEDIA_DELIVERY_SAFE_ROOTS

    real = os.path.realpath(os.path.expanduser(path))
    return any(real.startswith(os.path.realpath(root) + os.sep) for root in MEDIA_DELIVERY_SAFE_ROOTS)


def transform_llm_output(response_text=None, session_id=None, task_id=None, **kwargs):
    """A contact's reply without the box's files; None to leave it as it is. Also
    called by clawbox_email_directives, whose own rewrite Hermes would take
    instead of this one."""
    if not isinstance(response_text, str) or not response_text:
        return None
    try:
        if not _held(_current_home(), session_id, task_id):
            return None
        kept = without_files(response_text, _files_in, _sendable)
    except Exception as err:
        logger.warning("clawbox_staff_guard: could not check a contact's reply for files (%s)", type(err).__name__)
        kept = REFUSED_REPLY
    return None if kept == response_text else kept


def pre_gateway_dispatch(event=None, **kwargs):
    """A contact's message with its commands and file references as plain words; None to leave it as it is."""
    source = getattr(event, "source", None)
    text = getattr(event, "text", None)
    if source is None or not isinstance(text, str) or not text:
        return None
    try:
        platform = str(getattr(getattr(source, "platform", None), "value", None) or getattr(source, "platform", "") or "").strip().lower()
        if platform in _NOT_CHAT_APPS or not is_held(platform, getattr(source, "user_id", None), _current_home()):
            return None
        from agent.context_references import inert_references

        rewritten = inbound_text(text, inert_references)
    except Exception as err:
        logger.warning("clawbox_staff_guard: could not check a contact's message (%s)", type(err).__name__)
        # No command and no reference starts with a letter.
        rewritten = "Message: " + text.replace("@", "\uff20")
    return None if rewritten is None else {"action": "rewrite", "text": rewritten}


def register(ctx) -> None:
    ctx.register_hook("pre_tool_call", pre_tool_call)
    ctx.register_hook("transform_llm_output", transform_llm_output)
    ctx.register_hook("pre_gateway_dispatch", pre_gateway_dispatch)
