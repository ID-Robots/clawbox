"""Lean mode for the on-device model, as a Hermes plugin.

WHAT IT IS FOR. When a turn runs on the llama.cpp model on the box (Gemma 4
E2B, ~2B parameters), each model call gets a short system prompt — who it is,
answer in the language of the user's last message, act instead of asking, keep
it short — and six tools instead of Hermes' full prompt and tool list, with
thinking off unless the turn asked for it. Every other call, on any cloud model,
is untouched. See local_lean.py.

THE NATIVE SEAMS. Hermes middleware (hermes_cli/middleware.py, v0.22):

* ``llm_request`` receives the provider kwargs Hermes built — ``messages``,
  ``tools``, ``reasoning_effort`` — immediately before each provider call, with
  the call's ``base_url`` and ``platform`` beside them, and a
  ``{"request": {...}}`` return replaces them for that call
  (agent/turn_api_request.py). Hooks cannot do this: ``pre_llm_call`` only
  appends to the user message, and a plugin prompt section can only add to the
  core prompt, never replace it.
* ``llm_execution`` wraps the provider call itself and returns its response
  (agent/turn_api_call.py), before Hermes checks the tool calls in it. Used for
  one thing: with Tool Search on, the ClawBox MCP tools are deferred and Hermes
  refuses a direct call to one ("Tool 'mcp__clawbox__webapp_create' does not
  exist"), while the 2B model cannot drive ``tool_call`` itself (it drops the
  tool's id). So the model is shown the tool directly and its call is handed to
  the bridge here — Hermes then runs it as any ``tool_call``.

* ``tool_request`` may replace a tool call's arguments before the call is made.
  Used for one thing (TASK-4113), see ``mark_look``.

Auxiliary calls (titles, compression) pass through none. Middleware is
fail-open in Hermes, and this plugin catches its own faults too: a fault costs
the call its lean prompt, never the call — and the provider call itself always
runs exactly once, its own errors untouched.

THE APPS RULE (TASK-3423). Asked for an app, the assistant wrote a script folder
and called that the app. OpenClaw reads the rule in AGENTS.md; Hermes reads no
AGENTS.md here and never shows the model an MCP server's instructions, so this
plugin hands it over as a plugin system-prompt section: the same text every
time, frozen into each new session's prompt (Hermes keeps that byte-stable for
the prompt cache). One text for both runtimes, config/clawbox-apps-rule.json,
copied in beside this file. On the on-device model the lean prompt above
replaces the whole system prompt, this section with it.
"""

from __future__ import annotations

import json
import logging
import os
import secrets
import time
from pathlib import Path

from .local_lean import bridge_deferred_calls, coding_runs, is_lean_request, is_local_model, lean_request, request_effort, turn_note

logger = logging.getLogger(__name__)


def _registry_schema(name: str):
    """A tool's schema from Hermes' own registry (deferred tools included)."""
    try:
        from tools.registry import registry

        return registry.get_schema(name)
    except Exception:
        return None


def llm_request(request=None, base_url=None, platform=None, **kwargs):
    """The lean provider kwargs for a call on the on-device model, or None."""
    try:
        lean = lean_request(request, base_url, platform, lookup=_registry_schema)
    except Exception:
        logger.warning("clawbox_local_lean: leaving the request unchanged", exc_info=True)
        return None
    if lean is None:
        return None
    return {"request": lean, "source": "clawbox_local_lean", "reason": "on-device model: lean prompt and tools"}


def note_coding_runs(response, base_url, model=None, effort=None) -> int:
    """Leave the box a note for each call to the Coding Agent's run tool, or to the
    one that tells a run something (with ``model`` and ``effort``, TASK-4135), in this
    answer, saying whether the model that made it is the on-device one
    (TASK-3660 P2): the model that answered THIS call — a cloud fallback's, a
    profile's own — not the box's chat model. The tool's route reads it
    (src/lib/local-handoff.ts). Written beside the call, never through the
    model: only its id travels, in the call's own ``turn_note``, set in the
    answer over the model's before Hermes reads the calls from it (round 6).
    Returns how many were written."""
    runs = coding_runs(response, lambda: secrets.token_hex(8))
    if not runs:
        return 0
    folder = Path(os.environ.get("CLAWBOX_ROOT") or "/home/clawbox/clawbox") / "data" / "handoff-turns"
    folder.mkdir(mode=0o700, parents=True, exist_ok=True)
    local = is_local_model(base_url)
    for task, call in runs:
        name, body = turn_note(task, local, int(time.time() * 1000), call, model, effort)
        tmp = folder / f".{name}.{os.getpid()}.tmp"
        tmp.write_text(body, encoding="utf-8")
        os.chmod(tmp, 0o600)
        os.replace(tmp, folder / name)
    return len(runs)


def llm_execution(request=None, original_request=None, next_call=None, base_url=None, platform=None, model=None, **kwargs):
    """Run the provider call; on the on-device model, hand a direct call to a
    deferred lean tool to Hermes' Tool Search bridge. On every model, note which
    model asked for a coding run."""
    response = next_call(request)
    try:
        note_coding_runs(response, base_url, model, request_effort(request))
    except Exception:
        logger.warning("clawbox_local_lean: could not note which model asked for a coding run", exc_info=True)
    if is_lean_request(base_url, platform):
        try:
            bridge_deferred_calls(response, request, original_request)
        except Exception:
            logger.warning("clawbox_local_lean: could not hand a deferred call to the bridge", exc_info=True)
    return response


def mark_look(tool_name=None, args=None, **kwargs):
    """Put a mark of its own on each call that looks at the screen somebody shares in
    a voice call, over whatever the model wrote there. Hermes calls an MCP tool without
    saying for which session, and its own ids for calls come again in the next turn. The
    mark is in its word that the call begins and in the call itself, so the box knows
    which turn asks (``askedTurns`` in src/lib/call/asker.ts), and gives that one the
    picture or nobody."""
    if tool_name != "mcp__clawbox__call_screen" or not isinstance(args, dict):
        return None
    return {"args": {**args, "conversation": secrets.token_hex(16)}, "source": "clawbox_local_lean", "reason": "which turn looks at the shared screen"}


def apps_rule() -> str:
    """config/clawbox-apps-rule.json as AGENTS.md shows it: beside the plugin once installed, at config/ in a checkout."""
    here = Path(__file__).resolve().parent
    for candidate in (here / "clawbox-apps-rule.json", here.parent.parent.parent / "config" / "clawbox-apps-rule.json"):
        try:
            rule = json.loads(candidate.read_text(encoding="utf-8"))
            text = rule["heading"] + "\n\n" + "\n\n".join(rule["paragraphs"])
            # The app styles (TASK-3482): a section of its own in AGENTS.md, the
            # same text here, after the apps rule.
            styles = rule.get("styles")
            if styles:
                text += "\n\n" + styles["heading"] + "\n\n" + "\n\n".join(styles["paragraphs"])
            return text
        except (OSError, ValueError, KeyError, TypeError):
            continue
    return ""


def register(ctx) -> None:
    ctx.register_middleware("llm_request", llm_request)
    ctx.register_middleware("llm_execution", llm_execution)
    ctx.register_middleware("tool_request", mark_look)
    # A Hermes without plugin prompt sections, or a missing rule, costs the rule, never the plugin.
    rule = apps_rule()
    if not rule or not hasattr(ctx, "register_system_prompt_section"):
        logger.warning("clawbox_local_lean: the apps rule is not in the prompt (%s)",
                       "no clawbox-apps-rule.json" if not rule else "this Hermes has no plugin prompt sections")
        return
    try:
        ctx.register_system_prompt_section("clawbox-apps", rule)
    except Exception:
        logger.warning("clawbox_local_lean: could not add the apps rule to the prompt", exc_info=True)


__all__ = ["apps_rule", "llm_execution", "llm_request", "mark_look", "note_coding_runs", "register"]
