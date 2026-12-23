"""Hermes' own pending tool approvals, shown in ClawBox's Approvals view (TASK-3701).

WHERE THEY WAIT. Every approval a person has to give in a Hermes chat — a
dangerous terminal command, an ``execute_code`` run, a plugin's escalation, an
MCP elicitation — goes through ONE wait in the pinned Hermes:
``approval/gateway_wait.py`` ``_await_gateway_decision`` puts an entry in
``approval.gate._gateway_queues[session_key]`` and parks the agent thread until
``/approve`` or ``/deny`` (or a card button) calls
``approval.gate.resolve_gateway_approval``, or until ``approvals.timeout``
(default 300 s) passes. The queue lives in the PROCESS that runs the turn: the
messaging gateway (Telegram and friends) has one, the dashboard has another.

WHY A PLUGIN. Hermes lists and answers them per session only
(``approval.pending`` / ``approval.respond`` need the session a socket is
attached to); nothing lists them box-wide. So this runs where the queue is and
does two things, nothing else:

  * REPORT. On Hermes' own approval observers (``pre_approval_request`` /
    ``post_approval_response``) it sends ClawBox a snapshot of this process's
    queue. ClawBox keeps a mirror and nothing else; the queue stays the truth,
    so an answer given in Telegram or the dashboard takes the row away with the
    next snapshot.
  * ANSWER. The owner's answer from the Approvals view comes back on the reply
    and is carried out with ``resolve_gateway_approval(session_key, choice,
    request_id=…)`` — the call ``/approve`` and ``/deny`` make
    (``gateway/slash_commands.py``), keyed on the exact request so it can never
    answer the next one in the queue. What it did goes back with the answer's
    attempt id and choice, so a late result of an earlier answer can never
    confirm a later, different one.

ONLY ``once`` AND ``deny``. An approval from the view covers the one call it
was asked about. ``session`` and ``always`` widen what later calls may do and
are never carried out from here, whatever the reply says. A command longer
than the view shows (``MAX_COMMAND``) is reported cut and may only be denied
from here — Hermes' own rule for a card that cannot show the whole command
(``card_deny_only`` in ``approval/gateway_wait.py``).

COST. Nothing runs until Hermes raises an approval: the worker thread starts on
the first hook, sleeps on an Event while the queue is empty, and asks ClawBox
every ``POLL_S`` only while something waits.
"""

from __future__ import annotations

import json
import logging
import os
import re
import threading
import time
import urllib.error
import urllib.request
import uuid

from . import approvals

logger = logging.getLogger(__name__)

#: ``src/app/setup-api/hermes/exec-approvals/route.ts``: the MCP bearer AND the reporter secret.
ROUTE = "/setup-api/hermes/exec-approvals"

#: The reporter secret ClawBox mints (``hermesReporterSecret`` in src/lib/hermes-approvals.ts):
#: the bearer alone is held by the assistant's MCP server and coding runs too, so
#: the route also wants this, which only this plugin reads. Read off disk on
#: every report, never cached or put in an environment; ClawBox mints it at the
#: first report that lacks it, and the 403 retry in ``report`` picks it up.
REPORTER_SECRET_FILE = ".hermes-approvals-token"
REPORTER_HEADER = "x-clawbox-hermes-reporter"
REPORTER_SECRET = re.compile(r"[a-f0-9]{64}")

#: A new prompt is reported once it has waited this long. ClawBox's own chat
#: answers the prompts of its turns at once (``hermes-dashboard-turn.ts``), so
#: they are gone again before anything is sent.
SETTLE_S = 1.0

#: While anything waits: refresh the mirror and collect the owner's answers.
POLL_S = 2.0

#: Loopback, and ClawBox answers from memory.
TIMEOUT_S = 10

#: The only answers carried out (see the module docstring).
CHOICES = frozenset({"once", "deny"})

MAX_ROWS = 50
MAX_TEXT = 4000
#: The longest command the Approvals view shows whole (``MAX_COMMAND`` in src/lib/hermes-approvals.ts).
MAX_COMMAND = 8000

#: ``_ApprovalEntry`` mints ``uuid4().hex``; anything else is not ours to answer.
REQUEST_ID = re.compile(r"[A-Za-z0-9_-]{1,64}")

#: The id ClawBox mints for each answer it hands out (``attempt`` in src/lib/hermes-approvals.ts).
#: Echoed with the choice in the result, so ClawBox confirms only the answer that was carried out.
ATTEMPT = re.compile(r"[a-f0-9]{1,64}")

#: This process's mirror: the gateway and the dashboard never replace each other's rows.
ORIGIN = uuid.uuid4().hex

_wake = threading.Event()
_lock = threading.Lock()
_worker: threading.Thread | None = None
#: request_id -> when this process first saw it (the queue keeps no time).
_first_seen: dict[str, float] = {}
#: session_key -> the platform of the turn that raised it, read in that turn's thread.
_platforms: dict[str, str] = {}
_profile = ""


def set_profile(name) -> None:
    global _profile
    _profile = name.strip()[:64] if isinstance(name, str) else ""


def _gate():
    from approval import gate  # Hermes' own module, imported where it is used

    return gate


def _pending() -> list[tuple[str, dict]]:
    """``(session_key, data)`` of every unanswered approval in this process."""
    gate = _gate()
    if not gate.pending_gateway_approval_count():
        return []
    queues = getattr(gate, "_gateway_queues", None)
    if not isinstance(queues, dict):
        return []
    with gate._lock:
        keys = [key for key in queues if isinstance(key, str)]
    return [(key, data) for key in keys for data in gate.list_gateway_approvals(key)]


def _text(value, limit: int = MAX_TEXT) -> str:
    return value[:limit] if isinstance(value, str) else ""


def _complete(data: dict) -> bool:
    """The whole command and Hermes' reason fit the view, so the owner sees what an approval runs, and why it was asked."""
    command, reason = data.get("command"), data.get("description")
    return isinstance(command, str) and len(command) <= MAX_COMMAND and (not isinstance(reason, str) or len(reason) <= MAX_TEXT)


def _session_platform() -> str:
    try:
        from approval.context import _get_session_platform

        platform = _get_session_platform()
    except Exception:  # noqa: BLE001 - the label is cosmetic
        return ""
    return platform.strip().lower()[:40] if isinstance(platform, str) else ""


def snapshot(now: float) -> list[dict]:
    """The rows ClawBox shows, oldest first; forgets what is no longer pending."""
    rows = []
    live_ids, live_keys = set(), set()
    for key, data in _pending():
        request_id = data.get("request_id")
        if not isinstance(request_id, str) or not REQUEST_ID.fullmatch(request_id):
            continue
        live_ids.add(request_id)
        live_keys.add(key)
        with _lock:
            first = _first_seen.setdefault(request_id, now)
            platform = _platforms.get(key, "")
        created = int(first * 1000)
        # The deadline Hermes captured with the request (``timeout_s``), not today's config.
        timeout = data.get("timeout_s")
        expires = (
            created + int(timeout * 1000)
            if isinstance(timeout, (int, float)) and not isinstance(timeout, bool) and timeout > 0
            else None
        )
        rows.append({
            "id": request_id,
            "platform": platform,
            "profile": _profile,
            "command": _text(data.get("command"), MAX_COMMAND),
            "complete": _complete(data),
            "description": _text(data.get("description")),
            "createdAt": created,
            "expiresAt": expires,
        })
    with _lock:
        for request_id in [r for r in _first_seen if r not in live_ids]:
            del _first_seen[request_id]
        for key in [k for k in _platforms if k not in live_keys]:
            del _platforms[key]
    rows.sort(key=lambda row: row["createdAt"])
    return rows[:MAX_ROWS]


def resolve(answers) -> list[dict]:
    """Carry out the owner's answers with Hermes' own resolve; what each one did."""
    if not isinstance(answers, list) or not answers:
        return []
    gate = _gate()
    where = {data.get("request_id"): (key, data) for key, data in _pending()}
    results = []
    for answer in answers[:MAX_ROWS]:
        if not isinstance(answer, dict):
            continue
        request_id, choice, attempt = answer.get("id"), answer.get("choice"), answer.get("attempt")
        if not isinstance(request_id, str) or not REQUEST_ID.fullmatch(request_id):
            continue
        # An answer ClawBox could not tell apart from another one to the same request is never carried out.
        if not isinstance(attempt, str) or not ATTEMPT.fullmatch(attempt):
            continue
        key, data = where.get(request_id, (None, None))
        resolved = False
        if key and isinstance(choice, str) and choice in CHOICES and (choice == "deny" or _complete(data)):
            resolved = gate.resolve_gateway_approval(key, choice, request_id=request_id) > 0
            logger.info("clawbox_email_directives: the owner answered approval %s with %s from the Approvals view (resolved=%s)", request_id, choice, resolved)
        # Which answer this was: kept with the result, also when it is sent again.
        results.append({"id": request_id, "resolved": resolved, "attempt": attempt, "choice": choice if isinstance(choice, str) and choice in CHOICES else None})
    return results


def _reporter_secret() -> str:
    """The reporter secret, or "" when ClawBox has not minted it yet (or it is not secret-shaped)."""
    try:
        with open(os.path.join(approvals.CLAWBOX_ROOT, "data", REPORTER_SECRET_FILE), encoding="utf-8") as handle:
            raw = handle.read().strip()
    except OSError:
        return ""
    # Interpolated into a header, so only the shape ClawBox mints is ever sent.
    return raw if REPORTER_SECRET.fullmatch(raw) else ""


def _post(token: str, secret: str, body: dict):
    matched = approvals.TOKEN_RE.fullmatch(token.strip())
    if not matched:
        return 0, None
    headers = {"content-type": "application/json", "authorization": f"Bearer {matched.group(0)}"}
    if secret:
        headers[REPORTER_HEADER] = secret
    request = urllib.request.Request(
        f"{approvals.API_BASE}{ROUTE}",
        data=json.dumps(body).encode("utf-8"),
        headers=headers,
        method="POST",
    )
    try:
        with urllib.request.urlopen(request, timeout=TIMEOUT_S) as response:  # noqa: S310 - loopback, fixed scheme
            if response.status != 200:
                return response.status, None
            answer = json.loads(response.read().decode("utf-8"))
    except urllib.error.HTTPError as err:
        return err.code, None
    answers = answer.get("answers") if isinstance(answer, dict) else None
    return 200, answers if isinstance(answers, list) else []


def report(rows: list[dict], results: list[dict]):
    """Send the snapshot; the owner's answers waiting for this process, or None when ClawBox was not reached."""
    token = approvals._api_token()
    if not token:
        return None
    secret = _reporter_secret()
    body = {"origin": ORIGIN, "rows": rows, "results": results}
    try:
        status, answers = _post(token, secret, body)
        if status in (401, 403):
            approvals._cached_token = None
            fresh = approvals._api_token()
            fresh_secret = _reporter_secret()  # minted by the refusal, the first time
            if fresh and (fresh != token or fresh_secret != secret):
                status, answers = _post(fresh, fresh_secret, body)
        return answers
    except Exception:  # noqa: BLE001 - ClawBox restarting is an ordinary state; try again next round
        logger.debug("clawbox_email_directives: could not report approvals to ClawBox", exc_info=True)
        return None


def _run() -> None:
    reported = False  # ClawBox holds rows from this process
    results: list[dict] = []
    while True:
        try:
            rows = snapshot(time.time())
            if rows or reported or results:
                answers = report(rows, results)
                if answers is not None:
                    reported = bool(rows)
                    results = resolve(answers)
                    if results:
                        continue  # say at once what the answers did
                else:
                    # Unsent: the next round sends the rows again, and the results
                    # too — those answers were carried out, and ClawBox is still
                    # waiting to hear so (it ignores ids it no longer tracks).
                    reported = True
        except Exception:  # noqa: BLE001 - the reporter must outlive one bad round
            logger.warning("clawbox_email_directives: the approvals reporter failed a round", exc_info=True)
            rows = []
        woke = _wake.wait(POLL_S if rows or reported else None)
        _wake.clear()
        if woke:
            time.sleep(SETTLE_S)


def _ensure_worker() -> None:
    global _worker
    with _lock:
        if _worker is not None and _worker.is_alive():
            return
        _worker = threading.Thread(target=_run, name="clawbox-approvals-reporter", daemon=True)
        _worker.start()


def on_approval(session_key=None, **kwargs) -> None:
    """``pre_approval_request`` / ``post_approval_response``: wake the reporter. Never raises."""
    try:
        if isinstance(session_key, str) and session_key:
            platform = _session_platform()
            if platform:
                with _lock:
                    _platforms[session_key] = platform
        now = time.time()
        for _, data in _pending():
            request_id = data.get("request_id")
            if isinstance(request_id, str):
                with _lock:
                    _first_seen.setdefault(request_id, now)
        _ensure_worker()
        _wake.set()
    except Exception:  # noqa: BLE001 - an observer must never touch the approval itself
        logger.warning("clawbox_email_directives: could not note an approval for ClawBox", exc_info=True)
