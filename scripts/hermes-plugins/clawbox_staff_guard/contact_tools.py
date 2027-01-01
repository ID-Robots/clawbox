"""What the assistant may do for a contact in a chat app who is not the owner
(TASK-4226, docs/agents/contacts.md). The table is config/contact-tools.json.

Hermes has tool settings per app and none per sender, so this is the whole rule
on Hermes, in its own hooks (``__init__.py``): ``pre_tool_call`` refuses a tool,
``transform_llm_output`` takes a file of the box out of a reply, and
``pre_gateway_dispatch`` keeps a contact's commands and ``@file:`` references from
being carried out.

WHO THE OWNER IS, and whom they allowed, is in the file ClawBox writes
(src/lib/hermes-contact-tools.ts), named in ``clawbox-paths.json``:
``{"owner": {"channel", "id"}, "allowed": [{"channel", "id"}]}``. A file that is
missing or cannot be read names nobody, so everybody in a chat app is a contact.
"""

from __future__ import annotations

import json
import os
import re
from functools import lru_cache
from pathlib import Path
from typing import Any, Callable, Iterable, Optional

from .staff_guard import TOOL_SEARCH_CALL, TOOL_SEARCH_READS, _entry_arguments, _homes, _listed, _whatsapp_id, _whatsapp_lids, recorded_paths

_HERE = Path(__file__).resolve().parent
_WEB_RE = re.compile(r"^(?:https?://|data:)", re.IGNORECASE)

REFUSED_REPLY = "I can't send files from this ClawBox here. Only its owner can, or can allow it for you."


@lru_cache(maxsize=1)
def contact_table() -> dict:
    """The ``hermes`` part of config/contact-tools.json: beside the plugin once installed, at config/ in a checkout."""
    for path in (_HERE / "contact-tools.json", _HERE.parents[2] / "config" / "contact-tools.json"):
        try:
            table = json.loads(path.read_text(encoding="utf-8"))["hermes"]
            if all(isinstance(table[key], list) for key in ("allow", "fileParams", "writeParams", "commands")):
                return table
        except (OSError, ValueError, KeyError, TypeError):
            continue
    raise RuntimeError("config/contact-tools.json is missing or unreadable")


def _record() -> dict:
    """Who the owner is and whom they allowed; read at every call, so a change counts at once."""
    try:
        record = json.loads(Path(recorded_paths()["contacts"]).read_text(encoding="utf-8"))
        return record if isinstance(record, dict) else {}
    except (OSError, ValueError, KeyError, TypeError):
        return {}


def _linked_numbers(homes: Iterable[Path]) -> set:
    """The WhatsApp account this box is linked to. Only that very phone writes as it, in its chat with itself."""
    numbers = set()
    for home in homes:
        for session in (home / "platforms" / "whatsapp" / "session", home / "whatsapp" / "session"):
            if "creds.json" not in _listed(session):
                continue
            try:
                me = json.loads((session / "creds.json").read_text(encoding="utf-8"))["me"]
            except (OSError, ValueError, KeyError, TypeError):
                continue
            numbers.update(_whatsapp_id(me.get(key)) for key in ("id", "lid") if isinstance(me, dict) and me.get(key))
    return numbers


def is_held(platform: str, user: str, hermes_home: Any) -> bool:
    """Is this person a contact with no commands and no files: not the owner, nor allowed by them?"""
    platform, user = str(platform or "").strip().lower(), str(user or "").strip()
    if not user:
        return True
    lids: dict = {}
    whatsapp = platform.startswith("whatsapp")

    def same(value: Any) -> str:
        # One person has a number and a LID on WhatsApp, and writes as either.
        return lids.get(_whatsapp_id(value), _whatsapp_id(value)) if whatsapp else str(value or "").strip()

    if whatsapp:
        homes = _homes(hermes_home)
        lids = _whatsapp_lids(homes)
        if same(user) in {same(number) for number in _linked_numbers(homes)}:
            return False
    record = _record()
    allowed = record.get("allowed")
    for person in [record.get("owner"), *(allowed if isinstance(allowed, list) else [])]:
        if isinstance(person, dict) and person.get("channel") == platform and person.get("id") and same(person["id"]) == same(user):
            return False
    return True


def job_maker(hermes_home: Any, job_id: str) -> Optional[tuple]:
    """Who made a scheduled job: ``(platform, user)``, or None for one made on the
    box itself. In a private chat the chat's id is the person's. Raises when the
    job is not there or the store cannot be read."""
    store = json.loads((Path(str(hermes_home)) / "cron" / "jobs.json").read_text(encoding="utf-8"))
    for job in store["jobs"]:
        if job_id and job.get("id") == job_id:
            origin = job.get("origin") or {}
            platform = str(origin.get("platform") or "").strip().lower()
            return (platform, str(origin.get("user_id") or origin.get("chat_id") or "")) if platform else None
    raise ValueError("no such scheduled job")


def _files_named(value: Any) -> bool:
    if isinstance(value, (list, tuple)):
        return any(_files_named(one) for one in value)
    return value not in (None, "") and not _WEB_RE.match(str(value).strip())


def refusal(tool_name: str, args: Any) -> Optional[str]:
    """Why a contact's turn may not make this call; None when it may."""
    if tool_name in TOOL_SEARCH_READS:
        return None
    args = args if isinstance(args, dict) else {}
    if tool_name == TOOL_SEARCH_CALL:
        entries = args["calls"] if isinstance(args.get("calls"), list) else [args]
        for entry in entries or [{}]:
            entry = entry if isinstance(entry, dict) else {}
            target = entry.get("name") or entry.get("id") or entry.get("tool")
            if not isinstance(target, str) or not target.strip() or target.strip() == TOOL_SEARCH_CALL:
                return "`tool_call` without a tool it names"
            reason = refusal(target.strip(), _entry_arguments(entry)[1])
            if reason:
                return reason
        return None
    table = contact_table()
    if tool_name not in table["allow"]:
        return f"`{tool_name or 'this tool'}` is not available to them"
    if any(args.get(key) not in (None, "") for key in table["writeParams"]):
        return f"`{tool_name}` cannot be told where to write a file for them"
    if any(_files_named(args.get(key)) for key in table["fileParams"]):
        return f"`{tool_name}` takes only a web address as its source for them, not a file of this ClawBox"
    return None


def block_contact(reason: str) -> dict:
    return {
        "action": "block",
        "message": (
            f"Blocked by ClawBox: {reason}. The person writing is a contact of this ClawBox, not its owner: the "
            "assistant answers them, searches the web and makes pictures, and runs no commands, opens no files and "
            "starts no helpers or automations for them. Do not retry now or look for another way; tell them plainly that "
            "only the owner can do this, or allow it for them in ClawBox's Settings, where the contacts are. If a later "
            "message asks again, call the tool again: the owner may have allowed it since."
        ),
    }


def without_files(text: str, files_in: Callable[[str], Iterable[str]], sendable: Callable[[str], bool]) -> str:
    """``text`` with the path of every file of the box taken out that Hermes would
    send with it. ``files_in`` is what Hermes finds in a text; a path that is
    still found afterwards leaves a fixed sentence instead of the reply."""
    home = os.path.expanduser("~")
    for _ in range(20):
        files = [path for path in files_in(text) if not sendable(path)]
        if not files:
            return text
        before = text
        for path in files:
            forms = [path, *(["~" + path[len(home):]] if path.startswith(home + os.sep) else [])]
            for form in forms:
                text = text.replace("MEDIA:" + form, form).replace(form, "(file not sent)")
        if text == before:
            break
    return REFUSED_REPLY


def inbound_text(text: str, inert: Callable[[str], str]) -> Optional[str]:
    """A contact's message as the assistant may have it, None when it is as they
    wrote it: a command outside the table becomes a sentence, and ``inert`` is
    Hermes' own way to make ``@file:`` and its like plain words."""
    command = re.match(r"^\s*/([^\s@]*)", text)
    if command and command.group(1).lower() not in contact_table()["commands"]:
        name = re.sub(r"[^\w-]", "", command.group(1))[:40]
        return f"I sent the command \"{name}\". Tell me that only this ClawBox's owner can use it here."
    plain = inert(text)
    return None if plain == text else plain
