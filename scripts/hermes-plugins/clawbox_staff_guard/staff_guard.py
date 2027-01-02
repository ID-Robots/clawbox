"""The rules of clawbox_staff_guard, kept free of Hermes imports so they can be
tested on their own.

A member of staff on an organisation box runs on a Hermes profile of their own,
``~/.hermes/profiles/clawbox-staff-<name>`` (src/lib/hermes-staff-profile.ts),
whose config.yaml already builds their agent with the staff toolsets only. This
is the second lock, and the part toolsets cannot say:

* any tool config/org-staff-policy.json does not allow is refused here too;
* ``write_file`` and ``patch`` may touch only the member's own folder
  (``<profile>/workspace``); ``read_file``, ``search_files`` and
  ``vision_analyze`` may also open the chat's staged attachments THAT ARE
  THEIRS — by the record ClawBox keeps of whose upload each staged file is
  (src/lib/chat-media-owners.ts), so a member who learns another's
  attachment path still cannot open it — and nothing on the web;
* a relative path is made absolute INSIDE the folder (a ``modify``), so the
  file the tool opens is the one that was checked, whatever its working
  directory;
* an MCP tool runs only when it belongs to a relay entry the owner granted
  THIS member (TASK-2516): ClawBox writes each member's entries
  (``cbstaff-<8 hex>-<server>``, src/lib/staff-mcp.ts) into their profile's
  ``mcp_servers`` and lists them per profile in ``staff-mcp-grants.json``
  beside this plugin; missing or unreadable grants nothing.

A PERSON WHO IS NOT THE OWNER on a home box has a profile of their own too,
``~/.hermes/profiles/clawbox-person-<name>`` (TASK-4301), so their sessions,
search and memory hold only their own chats. The table's ``person`` section says
what it may call: nothing that runs a program, and the file tools reach the
box's shared files and that person's own chat files, never a hidden folder or
the one ClawBox keeps its data in (``_judge_person``).

Every other profile — the owner's — gets no opinion, except that it never
calls a member's relay entry (it carries that member's relay token), never opens
another person's chats (``_judge_owner``; nothing is checked while there is no
other person), and that a turn from a chat app, or a scheduled job made in or
reporting to one, never searches past chats while more than one contact can
write to the box (``only_one_contact`` below).
"""

from __future__ import annotations

import json
import os
import re
import sqlite3
from datetime import datetime
from pathlib import Path
from typing import Any, Optional
from urllib.parse import quote

_HERE = Path(__file__).resolve().parent
_USERNAME_RE = re.compile(r"^[a-z_][a-z0-9_-]{0,31}$")
_URL_RE = re.compile(r"^[a-z][a-z0-9+.-]*://", re.IGNORECASE)
# Every header of a patch envelope that names a file, as loosely as Hermes reads them.
_PATCH_FILE_RE = re.compile(r"^\*{3}\s*(?:(?:Add|Update|Delete|Move)\s+File|Move\s+to)\s*:\s*(.+)$", re.IGNORECASE)
_PATCH_PLAIN_RE = re.compile(r"^\*{3}\s*(?:Begin\s+Patch|End\s+Patch|End\s+of\s+File)\s*$", re.IGNORECASE)
# The keys a Hermes file or vision tool names its target under.
PATH_KEYS = ("path", "file_path", "image_url", "url", "image", "target")

_table: Optional[dict] = None


def policy_table() -> dict:
    """config/org-staff-policy.json: beside the plugin once installed, at config/ in a checkout."""
    global _table
    if _table is not None:
        return _table
    for candidate in (_HERE / "org-staff-policy.json", _HERE.parent.parent.parent / "config" / "org-staff-policy.json"):
        try:
            parsed = json.loads(candidate.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            continue
        if isinstance(parsed, dict) and isinstance(parsed.get("hermes"), dict):
            _table = parsed
            return parsed
    raise RuntimeError("clawbox_staff_guard: config/org-staff-policy.json is missing or unreadable")


def recorded_paths() -> dict:
    """What register-mcp.sh recorded beside the plugin (clawbox-paths.json), as
    the dashboard process does not know where ClawBox keeps its data:
    ``attachments`` (the chat's staging directory), ``mediaOwners`` (whose
    upload each staged file is, ``{realpath: username}``,
    src/lib/chat-media-owners.ts), ``checkout`` (ClawBox itself, its data in
    ``data/``) and ``apartSince`` (when each person's chats were first kept apart
    here, in seconds). ``{}`` when it cannot be read: then no staged file is a
    member's, and a person's file tools open nothing (fail closed)."""
    try:
        paths = json.loads((_HERE / "clawbox-paths.json").read_text(encoding="utf-8"))
        return paths if isinstance(paths, dict) else {}
    except (OSError, ValueError):
        return {}


def _path_of(paths: dict, key: str) -> Optional[Path]:
    value = paths.get(key)
    return Path(value) if isinstance(value, str) and value else None


def staged_file_owned_by(username: str, real: Path, root_real: Path, owners_file: Optional[Path]) -> bool:
    """Is ``real``, a resolved path below the staging root ``root_real``,
    recorded as ``username``'s upload? The file itself or a folder it sits in
    below the root (a dropped folder is recorded once, by its root) — the rule
    of chat-media-owners.ts ``isMediaOwnedBy``. No record: nobody's."""
    if owners_file is None:
        return False
    try:
        owners = json.loads(owners_file.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return False
    if not isinstance(owners, dict):
        return False
    current = real
    while _inside(current, root_real) and current != root_real:
        owner = owners.get(str(current))
        if isinstance(owner, str):
            return owner == username
        current = current.parent
    return False


def staff_mcp_grants(paths: Optional[dict] = None) -> dict:
    """``{agent id: [entry names]}`` from ``staff-mcp-grants.json`` beside the
    plugin (``paths["staffMcpGrants"]`` stands in for it in tests). ``{}`` when it
    cannot be read: then no relay entry is anyone's (fail closed)."""
    if paths is not None and "staffMcpGrants" in paths:
        raw = paths.get("staffMcpGrants")
    else:
        try:
            raw = json.loads((_HERE / "staff-mcp-grants.json").read_text(encoding="utf-8"))
        except (OSError, ValueError):
            return {}
    agents = raw.get("agents") if isinstance(raw, dict) else None
    if not isinstance(agents, dict):
        return {}
    return {k: [n for n in v if isinstance(n, str)] for k, v in agents.items() if isinstance(k, str) and isinstance(v, list)}


def _mcp_name_component(value: str) -> str:
    """An MCP server name as Hermes puts it into a tool's registry name."""
    return re.sub(r"[^A-Za-z0-9_]", "_", value)


def _mcp_tool_prefixes(entry: str) -> tuple:
    """The registry-name prefixes of a server's tools: ``mcp__<server>__`` (current
    Hermes) and ``mcp_<server>_`` (earlier releases)."""
    s = _mcp_name_component(entry)
    return (f"mcp__{s}__", f"mcp_{s}_")


def is_staff_relay_tool(tool_name: str) -> bool:
    """Does this tool belong to a member's relay entry (``cbstaff-…``)?"""
    prefix = _mcp_name_component(policy_table().get("mcpEntryPrefix", "cbstaff-")).lower()
    name = tool_name.lower()
    return name.startswith(f"mcp__{prefix}") or name.startswith(f"mcp_{prefix}")


def granted_relay_tool(username: str, tool_name: str, paths: Optional[dict] = None) -> bool:
    """Is ``tool_name`` a tool of a relay entry granted to ``username``'s profile?"""
    agent = policy_table()["agentPrefix"] + username
    for entry in staff_mcp_grants(paths).get(agent, []):
        for prefix in _mcp_tool_prefixes(entry):
            # The rest must be a tool name, not more of a LONGER entry's name
            # (`doc` granted, `doc-` not: both sanitise to a trailing `_`).
            if tool_name.startswith(prefix) and tool_name[len(prefix):] and not tool_name[len(prefix):].startswith("_"):
                return True
    return False


def staff_member_of(hermes_home: Any) -> Optional[str]:
    """The member of staff whose profile this home is, or None for every other profile."""
    if not hermes_home:
        return None
    home = Path(str(hermes_home))
    prefix = policy_table()["agentPrefix"]
    if home.parent.name != "profiles" or not home.name.startswith(prefix):
        return None
    name = home.name[len(prefix):]
    return name if _USERNAME_RE.match(name) else None


def _real(path: Path) -> Path:
    """The real path, symlinks resolved as far as the path exists."""
    try:
        return path.resolve(strict=False)
    except (OSError, RuntimeError):
        return Path(os.path.abspath(path))


def _inside(child: Path, parent: Path) -> bool:
    try:
        child.relative_to(parent)
        return True
    except ValueError:
        return False


def _patch_files(text: str) -> list[str]:
    """The files a patch envelope names; a move names two, ``from -> to``."""
    out = []
    for line in text.splitlines():
        match = _PATCH_FILE_RE.match(line.strip())
        if match:
            out.extend(part.strip() for part in match.group(1).split("->") if part.strip())
    return out


def _candidates(tool_name: str, args: dict) -> list[tuple[str, str]]:
    """``(key, value)`` for every path the call names; key ``""`` for one read out of a patch envelope."""
    out: list[tuple[str, str]] = []
    for key in PATH_KEYS:
        value = args.get(key)
        if isinstance(value, str) and value.strip():
            out.append((key, value))
    if tool_name == "patch":
        for value in args.values():
            if isinstance(value, str):
                out.extend(("", name) for name in _patch_files(value))
    return out


# Tool Search's controls: with tool search on, a deferred tool (session_search
# and todo_list on a staff profile) is reached only through these. What they
# search and describe is the profile's own tool list, already the staff one; a
# tool_call is judged by the tool it names, its own arguments rewritten in place.
TOOL_SEARCH_READS = ("tool_search", "tool_describe")
TOOL_SEARCH_CALL = "tool_call"


def judge(tool_name: str, args: Any, hermes_home: Any, user_home: Optional[str] = None, paths: Optional[dict] = None) -> Optional[dict]:
    """The pre_tool_call directive for one call: ``None`` to let it run,
    ``{"action": "block", "message"}`` to refuse it, or ``{"action": "modify",
    "args"}`` to run it with its relative paths made absolute inside the folder.
    ``paths`` stands in for clawbox-paths.json (tests)."""
    person = person_of(hermes_home)
    if person is not None:
        return _judge_person(person, tool_name, args, hermes_home, user_home, paths)
    username = staff_member_of(hermes_home)
    if username is None:
        # The owner's (or any other) profile never calls a member's relay
        # entry: it carries that member's relay token.
        refusal = {"action": "block", "message": "Blocked by ClawBox: this MCP server belongs to a member of staff's assistant."}
        if is_staff_relay_tool(tool_name):
            return refusal
        if tool_name == TOOL_SEARCH_CALL:
            outer = args if isinstance(args, dict) else {}
            entries = outer["calls"] if isinstance(outer.get("calls"), list) else [outer]
            for entry in entries:
                target = (entry.get("name") or entry.get("id") or entry.get("tool")) if isinstance(entry, dict) else None
                if isinstance(target, str) and is_staff_relay_tool(target.strip().split(":")[-1]):
                    return refusal
        return _judge_owner(tool_name, args, hermes_home, user_home, paths)
    if tool_name in TOOL_SEARCH_READS:
        return None
    if tool_name == TOOL_SEARCH_CALL:
        return _judge_tool_call(args, hermes_home, user_home, paths)
    policy = policy_table()["hermes"]
    if tool_name not in policy["allowTools"]:
        # A tool of an MCP server the owner granted this member (TASK-2516):
        # the relay behind it holds its tools to the owner's grant.
        if is_staff_relay_tool(tool_name) and granted_relay_tool(username, tool_name, paths):
            return None
        return block(f"`{tool_name}` is not available to members of staff")
    if tool_name in PAST_CHAT_TOOLS and _names_other_profile(args, hermes_home):
        return block(f"`{tool_name}` on another profile's chats")
    writing = tool_name in policy["writeTools"]
    reading = tool_name in policy["readTools"]
    if not writing and not reading:
        return None
    args = args if isinstance(args, dict) else {}
    folder = Path(str(hermes_home)) / "workspace"
    folder_real = _real(folder)
    recorded = recorded_paths() if paths is None else paths
    attachments = _path_of(recorded, "attachments")
    attachments_real = _real(attachments) if attachments else None
    home = user_home or os.path.expanduser("~")

    candidates = _candidates(tool_name, args)
    modified: dict = {}
    if not candidates:
        if writing:
            return block(f"`{tool_name}` without a file it names")
        # A search with no path searches the working directory: make that the folder.
        if tool_name == "search_files":
            modified["path"] = str(folder)
        return {"action": "modify", "args": modified} if modified else None

    for key, raw in candidates:
        value = raw.strip()
        # A file a patch envelope names relative to the working directory is
        # not rewritten (it is inside the patch text), so it is not run either.
        if not key and not os.path.isabs(value):
            return block(f"`{tool_name}` on {raw[:200]}, a relative path in a patch (name the file inside {folder})")
        if value.lower().startswith("file://"):
            value = value[len("file://"):]
        elif _URL_RE.match(value) or value.lower().startswith("data:"):
            return block(f"`{tool_name}` on {raw[:120]} (nothing on the web)")
        if value == "~" or value.startswith("~/"):
            value = os.path.join(home, value[2:]) if value != "~" else home
        absolute = Path(value) if os.path.isabs(value) else folder / value
        if not os.path.isabs(raw.strip()) and key:
            modified[key] = str(absolute)
        real = _real(absolute)
        if _inside(real, folder_real):
            continue
        if reading and attachments_real is not None and _inside(real, attachments_real):
            if staged_file_owned_by(username, real, attachments_real, _path_of(recorded, "mediaOwners")):
                continue
            return block(f"`{tool_name}` on {raw[:200]}, a chat attachment that is not theirs")
        return block(f"`{tool_name}` on {raw[:200]}, outside their own folder ({folder})")
    return {"action": "modify", "args": modified} if modified else None


def _entry_arguments(entry: dict) -> tuple[Optional[str], dict]:
    """``(key, arguments)`` of one tool_call entry: Hermes' own ``arguments``
    (a dict, or JSON text), an ``args`` dict, or — flat — the entry's other fields."""
    for key in ("arguments", "args"):
        value = entry.get(key)
        if isinstance(value, str):
            try:
                value = json.loads(value)
            except ValueError:
                value = None
        if isinstance(value, dict):
            return key, value
    return None, {k: v for k, v in entry.items() if k not in ("name", "id", "tool")}


def _judge_tool_call(args: Any, hermes_home: Any, user_home: Optional[str], paths: Optional[dict] = None) -> Optional[dict]:
    """A Tool Search ``tool_call`` judged by the tool(s) it names: Hermes takes
    ``{"name", "arguments"}`` or a batch under ``calls`` (tools/tool_labels.py),
    and a small model may send the target's fields flat. Any refused entry refuses
    the whole call; relative paths are rewritten inside each entry."""
    outer = args if isinstance(args, dict) else {}
    batched = isinstance(outer.get("calls"), list)
    entries = outer["calls"] if batched else [outer]
    rewritten = []
    changed = False
    for raw in entries:
        entry = raw if isinstance(raw, dict) else {}
        target = entry.get("name") or entry.get("id") or entry.get("tool")
        if not isinstance(target, str) or not target.strip():
            refuse = block_person if person_of(hermes_home) is not None else block
            return refuse("`tool_call` without a tool it names")
        key, inner = _entry_arguments(entry)
        verdict = judge(target.strip().split(":")[-1], inner, hermes_home, user_home, paths)
        if verdict is not None and verdict.get("action") == "block":
            return verdict
        if verdict is not None and verdict.get("action") == "modify":
            changed = True
            entry = {**entry, key: {**inner, **verdict["args"]}} if key else {**entry, **verdict["args"]}
        rewritten.append(entry)
    if not changed:
        return None
    return {"action": "modify", "args": {**outer, "calls": rewritten} if batched else rewritten[0]}


def block(reason: str) -> dict:
    return {
        "action": "block",
        "message": (
            f"Blocked by ClawBox: {reason}. On this organisation's ClawBox a member of staff's assistant "
            "answers questions, reads the files they attach, keeps their own memory and writes files only "
            "into their own folder; it has no web, browser, shell, messages, automations, sub-agents or "
            "system settings. Do not retry or look for another way; tell the user plainly that this is not "
            "available to them here and that their administrator can do it."
        ),
    }


# ─── A person who is not the owner, on a home box (TASK-4301) ────────────────

# A stored conversation as Hermes names one; anything more names a profile with it.
_SESSION_NAME_RE = re.compile(r"^[A-Za-z0-9_.-]*$")
# The media ClawBox and Hermes keep of a profile's own chat.
_OWN_MEDIA_FOLDERS = ("cache", "image_cache", "audio_cache", "web_cache")
# Folders that show in the home folder and are the owner's alone: copies of the
# runtimes' stores (src/lib/harness-downgrade-backup.ts) and the screen
# recordings, which Files shows nobody else (src/lib/files-scope.ts `ownerScope`).
_OWNER_FOLDERS = ("clawbox-harness-backups", "Recordings")


def person_of(hermes_home: Any) -> Optional[str]:
    """The person whose profile this home is, or None for every other profile."""
    if not hermes_home:
        return None
    home = Path(str(hermes_home))
    prefix = policy_table()["person"]["profilePrefix"]
    if home.parent.name != "profiles" or not home.name.startswith(prefix):
        return None
    name = home.name[len(prefix):]
    # A name ClawBox never gives is still no owner's: it owns no file here.
    return name if _USERNAME_RE.match(name) else "?"


def block_person(reason: str) -> dict:
    return {
        "action": "block",
        "message": (
            f"Blocked by ClawBox: {reason}. On this ClawBox each person's assistant opens only that person's "
            "own chats, and commands, the browser, automations, sub-agents and coding runs can be started only "
            "from the owner's chat. Do not retry or look for another way; tell the user plainly that this is "
            "not available in their chat. They can use the apps on the desktop themselves."
        ),
    }


def _clawbox_tool(tool_name: str) -> Optional[str]:
    """The ClawBox MCP tool a registry name is, or None for any other tool."""
    for prefix in _mcp_tool_prefixes("clawbox"):
        if tool_name.startswith(prefix):
            return tool_name[len(prefix):]
    return None


def _names_other_profile(args: Any, hermes_home: Any) -> bool:
    """Does a search of past chats name a conversation or a profile that is not this home's?"""
    args = args if isinstance(args, dict) else {}
    own = Path(str(hermes_home)).name
    profile = args.get("profile")
    if profile and profile != own:
        return True
    session = args.get("session_id")
    if not session:
        return False
    if not isinstance(session, str):
        return True
    name = session.strip()
    for start in (f"@session:{own}/", f"{own}/"):
        if name.startswith(start):
            name = name[len(start):]
            break
    return not _SESSION_NAME_RE.match(name)


def _visible_inside(real: Path, root: Path) -> bool:
    """Below ``root`` (or ``root`` itself) with no hidden name on the way."""
    return _inside(real, root) and not any(part.startswith(".") for part in real.relative_to(root).parts)


def _person_may_open(real: Path, person: str, hermes_home: Any, home: Path, recorded: dict, writing: bool, whole_folder: bool) -> bool:
    """May this person's file tool open ``real``? The box's shared files are
    what the Files app shows from the home folder; hidden folders hold the
    runtimes' stores and ClawBox's own folder holds its data, and neither is
    opened but for the app projects, the public pages and the manual."""
    checkout = _path_of(recorded, "checkout")
    if checkout is None:
        return False
    checkout = _real(checkout)
    if not writing:
        if any(_inside(real, _real(Path(str(hermes_home)) / folder)) for folder in _OWN_MEDIA_FOLDERS):
            return True
        attachments = _path_of(recorded, "attachments")
        if attachments is not None:
            media = _real(attachments).parent
            if _inside(real, media):
                return staged_file_owned_by(person, real, media, _path_of(recorded, "mediaOwners"))
        if any(_visible_inside(real, checkout / folder) for folder in ("public", "docs")):
            return True
    if _inside(real, checkout):
        return _visible_inside(real, checkout / "data" / "code-projects")
    root = _real(_root_home(hermes_home))
    if _inside(real, root):
        return False
    # A search reaches everything below where it starts.
    if whole_folder and (_inside(checkout, real) or _inside(root, real)):
        return False
    return _visible_inside(real, home) and not any(_inside(real, home / name) for name in _OWNER_FOLDERS)


def _shared_folders(home: Path, checkout: Optional[Path]) -> str:
    """A few folders a search may start in, to name them in a refusal."""
    names = []
    for name in sorted(_listed(home)):
        folder = home / name
        if not name.startswith(".") and name not in _OWNER_FOLDERS and folder.is_dir() and not (checkout is not None and _inside(_real(checkout), _real(folder))):
            names.append(str(folder))
    return ", ".join(names[:12])


def _judge_person(person: str, tool_name: str, args: Any, hermes_home: Any, user_home: Optional[str], paths: Optional[dict]) -> Optional[dict]:
    if tool_name in TOOL_SEARCH_READS:
        return None
    if tool_name == TOOL_SEARCH_CALL:
        return _judge_tool_call(args, hermes_home, user_home, paths)
    policy = policy_table()["person"]
    own = _clawbox_tool(tool_name)
    if tool_name not in policy["allowTools"] and own not in policy["mcpTools"]:
        return block_person(f"`{tool_name}` is not available to this person")
    name = own or tool_name
    args = args if isinstance(args, dict) else {}
    if name in PAST_CHAT_TOOLS:
        return block_person("that is not one of this person's own chats") if _names_other_profile(args, hermes_home) else None
    if name == "skill_view":
        # A skill is named, and a file inside it: never a way up.
        named = [str(args.get(key) or "") for key in ("name", "file_path")]
        if any(value.startswith(("/", "~")) or ".." in Path(value).parts for value in named):
            return block_person("a skill is opened by its name")
        return None
    writing = name in policy["writeFiles"]
    keys = policy["writeFiles"].get(name) or policy["readFiles"].get(name)
    if keys is None or (own is not None and name in policy["allowTools"]):
        return None

    recorded = recorded_paths() if paths is None else paths
    home = Path(user_home or os.path.expanduser("~"))
    home_real = _real(home)
    whole_folder = name in policy["searchTools"]
    checkout = _path_of(recorded, "checkout")

    def checked(raw: Any, may_rewrite: bool) -> str:
        """The value to run with, or a ValueError that says why not."""
        if not isinstance(raw, str):
            raise ValueError("a file it does not name as text")
        value = raw.strip()
        if value.lower().startswith("file://"):
            value = value[len("file://"):]
        elif value.lower().startswith(("http://", "https://", "data:")):
            if name in policy["urlTools"]:
                return raw
            raise ValueError("a web address")
        elif _URL_RE.match(value):
            raise ValueError("an address it cannot open")
        if value == "~" or value.startswith("~/"):
            value = str(home) + value[1:]
        if not os.path.isabs(value):
            if not may_rewrite or value.startswith("~"):
                raise ValueError(f"{raw[:200]} (name the file with its full path, inside {home})")
            value = str(home / value)
        if not _person_may_open(_real(Path(value)), person, hermes_home, home_real, recorded, writing, whole_folder):
            if whole_folder and _real(Path(value)) == home_real:
                raise ValueError(f"the whole home folder (name one folder in it: {_shared_folders(home_real, checkout)})")
            raise ValueError(f"{raw[:200]}, which is not one of the box's shared files or this person's own chat files")
        return value

    modified: dict = {}
    named = 0
    try:
        # A file under a name Hermes does not read today is not checked below. `target` is how search_files searches.
        for key in PATH_KEYS if own is None else ():
            if args.get(key) and key not in keys and (name, key) != ("search_files", "target"):
                raise ValueError(f"a file named as `{key}` (name it as `{keys[0]}`)")
        for key in keys:
            raw = args.get(key)
            if raw is None or raw == "" or raw == []:
                continue
            if isinstance(raw, str) and raw.lstrip().startswith("["):
                # Hermes reads a list sent as text.
                try:
                    raw = json.loads(raw)
                except ValueError:
                    pass
            named += 1
            value = [checked(item, True) for item in raw] if isinstance(raw, list) else checked(raw, True)
            if value != args.get(key):
                modified[key] = value
        if name == "patch" and args.get("patch"):
            envelope = args["patch"]
            if not isinstance(envelope, str):
                raise ValueError("a patch it cannot read")
            for line in envelope.splitlines():
                if line.startswith("***") and not _PATCH_FILE_RE.match(line.strip()) and not _PATCH_PLAIN_RE.match(line.strip()):
                    raise ValueError("a patch it cannot read")
            for file in _patch_files(envelope):
                named += 1
                checked(file, False)
        if not named:
            if name == "search_files":
                checked(str(home), True)
            if name in ("write_file", "patch", "read_file"):
                raise ValueError("no file it names")
    except ValueError as err:
        return block_person(f"`{name}` on {err}")
    return {"action": "modify", "args": modified} if modified else None


# ─── The owner's assistant, towards the other people ─────────────────────────

OTHERS_CHATS_REFUSAL = {
    "action": "block",
    "message": (
        "Blocked by ClawBox: that belongs to another person on this ClawBox, and each person's chats stay with "
        "them. Do not retry or look for another way; tell the user plainly that the assistant opens only their own chats."
    ),
}
# The transcripts and tab lists ClawBox keeps of people who are not the owner (src/lib/chat-scope.ts).
_OTHERS_TRANSCRIPT_RE = re.compile(r"^desktop-(?:user|utab)-")


def _root_home(hermes_home: Any) -> Path:
    root = Path(str(hermes_home))
    return root.parent.parent if root.parent.name == "profiles" else root


def _others_stores(hermes_home: Any, recorded: dict) -> list:
    """Every file or folder on this box that holds another person's chats, by
    where it is now. Empty on a box with one person."""
    root = _root_home(hermes_home)
    prefixes = (policy_table()["person"]["profilePrefix"], policy_table()["agentPrefix"])
    stores = [root / "profiles" / name for name in _listed(root / "profiles") if name.startswith(prefixes)]
    checkout = _path_of(recorded, "checkout")
    if checkout is not None:
        data = checkout / "data"
        transcripts = data / "chat-transcripts"
        stores += [transcripts / name for name in _listed(transcripts) if _OTHERS_TRANSCRIPT_RE.match(name)]
        stores += [data / "chat-tabs" / name for name in _listed(data / "chat-tabs")]
    return stores


def _judge_owner(tool_name: str, args: Any, hermes_home: Any, user_home: Optional[str], paths: Optional[dict]) -> Optional[dict]:
    """Another person's chats stay closed to the owner's assistant too. The file
    tools and the search of past chats are held to it; a command line can only be
    read for the name of such a place, which is no lock (docs/agents/multi-user.md)."""
    if not hermes_home:
        return None
    recorded = recorded_paths() if paths is None else paths
    stores = _others_stores(hermes_home, recorded)
    if not stores:
        return None
    if tool_name == TOOL_SEARCH_CALL:
        outer = args if isinstance(args, dict) else {}
        for entry in outer["calls"] if isinstance(outer.get("calls"), list) else [outer]:
            target = (entry.get("name") or entry.get("id") or entry.get("tool")) if isinstance(entry, dict) else None
            if isinstance(target, str) and _judge_owner(target.strip().split(":")[-1], _entry_arguments(entry)[1], hermes_home, user_home, paths):
                return OTHERS_CHATS_REFUSAL
        return None
    args = args if isinstance(args, dict) else {}
    hermes = policy_table()["hermes"]
    if tool_name in hermes["writeTools"] or tool_name in hermes["readTools"]:
        home = Path(user_home or os.path.expanduser("~"))
        real_stores = [_real(store) for store in stores]
        root = _real(_root_home(hermes_home))
        checkout = _path_of(recorded, "checkout")
        kept = [root, *([_real(checkout) / "data"] if checkout is not None else [])]
        for key, raw in _candidates(tool_name, args):
            if key == "target":
                continue
            value = raw.strip()
            if value.lower().startswith("file://"):
                value = value[len("file://"):]
            real = _real(Path(str(home) + value[1:] if value == "~" or value.startswith("~/") else home / value))
            if any(_inside(real, store) for store in real_stores):
                return OTHERS_CHATS_REFUSAL
            # A search that starts inside the stores' own folder walks into them.
            if tool_name == "search_files" and any(_inside(real, folder) for folder in kept) and any(_inside(store, real) for store in real_stores):
                return OTHERS_CHATS_REFUSAL
        return None
    text = json.dumps(args, ensure_ascii=False).lower()
    names = {store.name.lower().removesuffix(".jsonl") for store in stores if store.parent.name != "chat-tabs"}
    return OTHERS_CHATS_REFUSAL if any(name in text for name in names) else None


def _names_store(found: Any, stores: list, home: Path) -> bool:
    """Is the path a file search gives one in another person's store? A path that
    is not a full one is relative to a folder the hook is not told, so it is
    compared with the end of each store's own path."""
    if not isinstance(found, str) or not found:
        return False
    if found.startswith(("/", "~/")):
        real = _real(Path(str(home) + found[1:] if found[0] == "~" else found))
        return any(_inside(real, _real(store)) for store in stores)
    parts = [part for part in Path(os.path.normpath(found)).parts if part != ".."]
    for store in stores:
        # A tab list is named after the person alone, as any file may be.
        shortest = 2 if store.parent.name == "chat-tabs" else 1
        for own in {store.parts, _real(store).parts}:
            if any(own[-n:] == tuple(parts[:n]) for n in range(shortest, min(len(own), len(parts)) + 1)):
                return True
    return False


def _found_without(found: dict, theirs: Any, named: Any) -> dict:
    """One answer of ``search_files`` (Hermes' SearchResult) without the files ``theirs``
    says are another person's, and without a note that names one (``named``)."""
    out, gone = {}, 0
    for key, value in found.items():
        kept, count = value, 0
        if key == "matches_text" and isinstance(value, str):
            # A path on its own line, then its rows, each indented.
            rows, hidden = [], False
            for line in value.split("\n"):
                row = line.startswith("  ")
                hidden = hidden if row else theirs(line)
                count += hidden and row
                if not hidden:
                    rows.append(line)
            kept = "\n".join(rows)
        elif isinstance(value, list):
            kept = [item for item in value if not theirs(item.get("path") if isinstance(item, dict) else item)]
            count = len(value) - len(kept)
        elif isinstance(value, dict):
            kept = {path: n for path, n in value.items() if not theirs(path)}
            count = sum(n for path, n in value.items() if path not in kept and isinstance(n, int))
        elif isinstance(value, str) and named(value):
            if key != "error":
                continue
            kept = OTHERS_CHATS_REFUSAL["message"]
        out[key] = kept
        gone = max(gone, count)
    if gone:
        # Its count of files is of all of them.
        out.pop("complete", None)
        if isinstance(out.get("total_count"), int):
            out["total_count"] = max(0, out["total_count"] - gone)
    if out.get("matches_text") == "":
        del out["matches_text"]
        out.pop("matches_format", None)
    return out


def without_others_files(result: Any, hermes_home: Any, user_home: Optional[str] = None, recorded: Optional[dict] = None) -> Optional[str]:
    """A file search's result without other people's chats: a search may start
    above their stores and walk into them. None when it holds none."""
    stores = _others_stores(hermes_home, recorded_paths() if recorded is None else recorded) if hermes_home else []
    if not stores:
        return None
    home = Path(user_home or os.path.expanduser("~"))
    names = {f"chat-tabs/{store.name}".lower() if store.parent.name == "chat-tabs" else store.name.lower().removesuffix(".jsonl") for store in stores}

    def named(text: str) -> bool:
        return any(name in text.lower() for name in names)

    def kept(node: Any) -> Any:
        if isinstance(node, dict):
            if "total_count" in node:
                return _found_without(node, lambda path: _names_store(path, stores, home), named)
            return {key: OTHERS_CHATS_REFUSAL["message"] if key == "error" and isinstance(value, str) and named(value) else kept(value) for key, value in node.items()}
        if isinstance(node, list):
            return [kept(item) for item in node]
        if isinstance(node, str) and node.lstrip()[:1] in ("{", "["):
            try:
                inner = json.loads(node)
            except ValueError:
                # Not the answer this Hermes gives: shown only when it names none of them.
                return json.dumps({"error": OTHERS_CHATS_REFUSAL["message"]}) if named(node) else node
            left = kept(inner)
            return node if left == inner else json.dumps(left, ensure_ascii=False)
        return node

    text = result if isinstance(result, str) else json.dumps(result, ensure_ascii=False)
    if text.lstrip()[:1] not in ("{", "["):
        return json.dumps({"error": OTHERS_CHATS_REFUSAL["message"]}) if named(text) else None
    left = kept(text)
    return None if left == text else left


def several_people(recorded: Optional[dict] = None) -> bool:
    """Has this box, or had it, a person besides the owner? Yes too when ClawBox's record cannot be read."""
    checkout = _path_of(recorded_paths() if recorded is None else recorded, "checkout")
    if checkout is None:
        return True
    try:
        config = json.loads((checkout / "data" / "config.json").read_text(encoding="utf-8"))
        users = config.get("clawbox_users")
    except FileNotFoundError:
        users = None
    except (OSError, ValueError, AttributeError):
        return True
    if isinstance(users, str):
        try:
            users = json.loads(users)
        except ValueError:
            return True
    try:
        return bool(users) or bool(_recorded_sessions(checkout))
    except (OSError, ValueError):
        return True


def job_is_the_owners(hermes_home: Any, job_id: str, recorded: Optional[dict] = None) -> bool:
    """Was this scheduled job made since each person's chats are kept apart? Only
    the owner's chat makes one since; an older one does not say who made it."""
    since = (recorded_paths() if recorded is None else recorded).get("apartSince")
    if not job_id or isinstance(since, bool) or not isinstance(since, (int, float)):
        return False
    try:
        store = json.loads((Path(str(hermes_home)) / "cron" / "jobs.json").read_text(encoding="utf-8"))
        job = next(job for job in store["jobs"] if job.get("id") == job_id)
        return datetime.fromisoformat(str(job["created_at"]).replace("Z", "+00:00")).timestamp() > since
    except (OSError, ValueError, KeyError, TypeError, AttributeError, StopIteration):
        return False


def _recorded_sessions(checkout: Path) -> set:
    """The Hermes sessions ClawBox opened for people who are not the owner
    (src/lib/chat-scope-server.ts). None without a record; raises when it is there but cannot be read."""
    try:
        record = json.loads((checkout / "data" / "hermes-chat-sessions.json").read_text(encoding="utf-8"))
    except FileNotFoundError:
        return set()
    if not isinstance(record, dict):
        raise ValueError("the record of sessions is not one")
    return set(record)


def others_sessions(hermes_home: Any, recorded: Optional[dict] = None) -> set:
    """The sessions of other people that lie in the owner's own store, from before
    each person had theirs, with every session one continued as."""
    checkout = _path_of(recorded_paths() if recorded is None else recorded, "checkout")
    if checkout is None:
        raise ValueError("where ClawBox keeps its data is not recorded")
    ids = _recorded_sessions(checkout)
    store = Path(str(hermes_home)) / "state.db"
    if not ids or not store.exists():
        return ids
    db = sqlite3.connect(f"file:{quote(str(store))}?mode=ro", uri=True, timeout=5)
    try:
        links = db.execute("SELECT id, parent_session_id FROM sessions WHERE parent_session_id IS NOT NULL").fetchall()
    finally:
        db.close()
    grew = True
    while grew:
        found = {name for link in links if link[0] in ids or link[1] in ids for name in link}
        grew = not found <= ids
        ids |= found
    return ids


_GONE = object()


def _without(node: Any, ids: set) -> Any:
    if isinstance(node, dict):
        if any(isinstance(node.get(key), str) and node[key] in ids for key in ("session_id", "parent_session_id", "id")):
            return _GONE
        out = {}
        for key, value in node.items():
            kept = _without(value, ids)
            if kept is _GONE:
                return _GONE
            out[key] = kept
        if isinstance(out.get("count"), int) and isinstance(out.get("results"), list):
            out["count"] = len(out["results"])
        return out
    if isinstance(node, list):
        return [kept for kept in (_without(item, ids) for item in node) if kept is not _GONE]
    if isinstance(node, str) and node.lstrip()[:1] in ("{", "["):
        try:
            inner = json.loads(node)
        except ValueError:
            return node
        kept = _without(inner, ids)
        return _GONE if kept is _GONE else node if kept == inner else json.dumps(kept, ensure_ascii=False)
    return node


def without_others_sessions(result: Any, hermes_home: Any, recorded: Optional[dict] = None) -> Optional[str]:
    """A past-chat search's result without other people's sessions; None when it holds none."""
    ids = others_sessions(hermes_home, recorded)
    if not ids:
        return None
    text = result if isinstance(result, str) else json.dumps(result, ensure_ascii=False)
    try:
        json.loads(text)
    except ValueError:
        # Not the answer this Hermes gives: shown only when it names none of them.
        return json.dumps({"error": OTHERS_CHATS_REFUSAL["message"]}) if any(name in text for name in ids) else None
    kept = _without(text, ids)
    if kept is _GONE:
        return json.dumps({"error": OTHERS_CHATS_REFUSAL["message"]})
    return None if kept == text else kept


# Hermes' search over every stored conversation, under both names it goes by.
PAST_CHAT_TOOLS = ("session_search", "chat_history_lookup")
FILE_SEARCH_TOOLS = ("search_files",)
PAST_CHATS_REFUSAL = {
    "action": "block",
    "message": (
        "Blocked by ClawBox: past chats cannot be searched from a chat app when more than one person can "
        "write to this ClawBox, or when ClawBox cannot tell. Do not retry or look for another way; tell the "
        "user plainly that past chats can be searched from the chat on the ClawBox desktop."
    ),
}
UNKNOWN_PERSON_REFUSAL = {
    "action": "block",
    "message": (
        "Blocked by ClawBox: past chats are not searched when ClawBox cannot tell whose turn this is. Do not "
        "retry or look for another way; tell the user plainly."
    ),
}
OLD_JOB_REFUSAL = {
    "action": "block",
    "message": (
        "Blocked by ClawBox: more than one person uses this ClawBox, and this automation is from before each "
        "person's chats were kept apart, so ClawBox cannot tell whose it is and it does not search past chats. Do "
        "not retry or look for another way; say plainly that the owner can make the automation again in their chat."
    ),
}

_ALLOWED_USERS_RE = re.compile(r"^([A-Z0-9_]+?)_(?:GROUP_)?ALLOWED_USERS$")
_ALLOW_ALL_RE = re.compile(r"^[A-Z0-9_]+_ALLOW_ALL_USERS$")
# Settings that let in everyone with a role, or everyone in a group.
_ALLOWED_CROWD_RE = re.compile(r"^(?:DISCORD_ALLOWED_ROLES|[A-Z0-9_]+_GROUP_ALLOWED_CHATS)$")
# A setting in config.yaml that lets people in, unless it is empty or off. ClawBox
# writes none; Hermes takes them in more places and forms than can be counted here.
_CONFIG_ACCESS_RE = re.compile(
    r"""^[^#\n]*?\b(?:(?:\w+_)?(?:allow_?from|allowed_(?:users|roles|channels|chats)|allow_all_users)["']?[ \t]*:"""
    r"""(?![ \t]*(?:\[[ \t]*\]|""|''|null|~|false)[ \t]*(?:\#.*)?$)|(?:dm|group)_policy["']?[ \t]*:[ \t]*["']?open\b)""",
    re.IGNORECASE | re.MULTILINE,
)
# A quoted .env value: what follows the closing quote is at most a comment, with or without a space.
_QUOTED_RE = re.compile(r"""^(?:"((?:\\.|[^"\\])*)"|'([^']*)')\s*(?:#.*)?$""")
_LID_FILE_RE = re.compile(r"^lid-mapping-(\d+)_reverse\.json$")


def searches_past_chats(tool_name: str, args: Any) -> bool:
    """Is this call, or any call a ``tool_call`` carries, a search of past chats?"""
    return _names_tool(args if tool_name == TOOL_SEARCH_CALL else tool_name, PAST_CHAT_TOOLS)


def searches_files(tool_name: str, args: Any) -> bool:
    """The same of a search of the box's files."""
    return _names_tool(args if tool_name == TOOL_SEARCH_CALL else tool_name, FILE_SEARCH_TOOLS)


def _names_tool(value: Any, tools: tuple) -> bool:
    """Whichever form the ``tool_call`` has (one call, a batch, JSON text, any
    key for the name), the tool's name is a whole string somewhere in it."""
    if isinstance(value, str):
        text = value.strip()
        if text[:1] in ("[", "{"):
            try:
                return _names_tool(json.loads(text), tools)
            except ValueError:
                # Hermes may repair what json cannot read.
                return any(name in text.lower() for name in tools)
        return text.split(":")[-1].lower() in tools
    if isinstance(value, dict):
        return any(_names_tool(v, tools) for v in value.values())
    return isinstance(value, (list, tuple)) and any(_names_tool(v, tools) for v in value)


def _listed(folder: Path) -> list:
    """The names in a folder; none when there is no such folder. Any other error is the caller's."""
    try:
        return os.listdir(folder)
    except (FileNotFoundError, NotADirectoryError):
        return []


def _env_file(file: Path) -> dict:
    """``.env`` as Hermes reads it (parseHermesEnv in src/lib/hermes-env.ts).
    Raises on an allow setting whose quoting cannot be read."""
    try:
        text = file.read_text(encoding="utf-8-sig", errors="replace")
    except (FileNotFoundError, NotADirectoryError):
        return {}
    out = {}
    for line in text.splitlines():
        key, _, value = re.sub(r"^export\s+", "", line.strip()).partition("=")
        key, value = key.strip(), value.strip()
        if value[:1] in ("'", '"'):
            quoted = _QUOTED_RE.match(value)
            if quoted:
                value = quoted.group(1) if quoted.group(1) is not None else quoted.group(2)
            elif "_ALLOW" in key and not key.startswith("#"):
                raise ValueError("an allow setting in .env cannot be read")
        else:
            value = re.sub(r"\s+#.*$", "", value)
        out[key] = value
    return out


def _config_lets_people_in(file: Path) -> bool:
    try:
        return bool(_CONFIG_ACCESS_RE.search(file.read_text(encoding="utf-8-sig", errors="replace")))
    except (FileNotFoundError, NotADirectoryError):
        return False


def _whatsapp_id(value: Any) -> str:
    """Hermes' normalize_whatsapp_identifier: the number without "+", device or domain."""
    return str(value or "").strip().replace("+", "", 1).split(":")[0].split("@")[0]


def _whatsapp_lids(homes: list) -> dict:
    """``{LID: phone number}`` from the WhatsApp bridge's session: one person has
    both, and ClawBox allows the owner under both (src/lib/hermes-whatsapp.ts).
    A pair that cannot be read leaves two contacts, so it only ever refuses."""
    lids = {}
    for home in homes:
        for session in (home / "platforms" / "whatsapp" / "session", home / "whatsapp" / "session"):
            for name in _listed(session):
                match = _LID_FILE_RE.match(name)
                if not match and name != "creds.json":
                    continue
                try:
                    data = json.loads((session / name).read_text(encoding="utf-8"))
                    lid, phone = (match.group(1), data) if match else (data["me"]["lid"], data["me"]["id"])
                except (OSError, ValueError, KeyError, TypeError):
                    continue
                if _whatsapp_id(lid) and _whatsapp_id(phone):
                    lids[_whatsapp_id(lid)] = _whatsapp_id(phone)
    return lids


def _homes(hermes_home: Any) -> list:
    """The main home and every profile's."""
    if not hermes_home:
        raise ValueError("no Hermes home")
    root = Path(str(hermes_home))
    if root.parent.name == "profiles":
        root = root.parent.parent
    return [root, *(root / "profiles" / name for name in _listed(root / "profiles"))]


def job_places(hermes_home: Any, job_id: str) -> list:
    """The app a scheduled job was made in and those it reports to; "" is none.
    Hermes runs a job in the home it is stored in. Raises when it is not there or
    the store cannot be read."""
    store = json.loads((Path(str(hermes_home)) / "cron" / "jobs.json").read_text(encoding="utf-8"))
    for job in store["jobs"]:
        if job_id and job.get("id") == job_id:
            deliver = job.get("deliver") or ""
            targets = deliver.split(",") if isinstance(deliver, str) else deliver
            names = [str(target).split(":")[0].strip().lower() for target in targets]
            return [
                str((job.get("origin") or {}).get("platform") or ""),
                *(name for name in names if name not in ("origin", "local", "inbox", "bot-chat")),
            ]
    raise ValueError("no such scheduled job")


def only_one_contact(hermes_home: Any, environ: Any) -> bool:
    """Can exactly one contact write to this box from a chat app? Read afresh at
    every call, so a contact approved a moment ago counts: the approved senders
    of Hermes' pairing store and its allowed-user settings (the process's own and
    ``.env``), over the main home and every profile. Access given in a config.yaml
is not counted and never one. Raises when a list is there
    but cannot be read; no contact at all is not one either (the way in is
    unknown)."""
    homes = _homes(hermes_home)
    if any(_config_lets_people_in(home / "config.yaml") for home in homes):
        return False

    people = set()
    for settings in (environ, *(_env_file(home / ".env") for home in homes)):
        discord_users = discord_channels = False
        for key, value in settings.items():
            entries = [entry.strip() for entry in value.split(",") if entry.strip()]
            users = _ALLOWED_USERS_RE.match(key)
            if users and "*" in entries:
                return False
            if _ALLOW_ALL_RE.match(key) and value.strip().lower() in ("true", "1", "yes", "on"):
                return False
            if _ALLOWED_CROWD_RE.match(key) and entries:
                return False
            if users:
                people.update((users.group(1).lower(), entry) for entry in entries)
            discord_users = discord_users or (key == "DISCORD_ALLOWED_USERS" and bool(entries))
            discord_channels = discord_channels or (key == "DISCORD_ALLOWED_CHANNELS" and bool(entries))
        # A bot's channel list with no user list of its own lets in everyone in the channel.
        if discord_channels and not discord_users:
            return False
    for home in homes:
        for folder in (home / "platforms" / "pairing", home / "pairing"):
            for name in _listed(folder):
                if name.endswith("-approved.json"):
                    approved = json.loads((folder / name).read_text(encoding="utf-8"))
                    if not isinstance(approved, dict):
                        raise ValueError(f"{name} is not a list of approved senders")
                    people.update((name[: -len("-approved.json")].lower(), user) for user in approved)

    if any(platform.startswith("whatsapp") for platform, _ in people):
        lids = _whatsapp_lids(homes)
        people = {
            (platform, lids.get(_whatsapp_id(user), _whatsapp_id(user)) if platform.startswith(("whatsapp", "gateway")) else user)
            for platform, user in people
        }
    # GATEWAY_ALLOWED_USERS names no platform: an id a platform has too is the same contact.
    known = {user for platform, user in people if platform != "gateway"}
    return len({(platform, user) for platform, user in people if platform != "gateway" or user not in known}) == 1
