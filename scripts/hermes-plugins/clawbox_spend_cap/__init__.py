"""Per-agent spending caps (TASK-3706), as a Hermes plugin.

WHAT IT IS FOR. The owner can give an agent — a Hermes profile: ``default``
for the root HERMES_HOME, else the profile's directory name — a daily and a
monthly cap in Settings → AI Providers → Spend per agent
(src/lib/agent-spend-caps.ts). Once the agent's measured spend reaches one, its
next turn on that kind of model (own key: USD; ClawBox AI: credits) is refused
with the reason as the agent's reply, until the owner raises the cap or the day
or month ends. An agent with no cap is never touched: the plugin reads the caps
file and asks the box nothing about it.

THE NATIVE SEAM. Hermes' ``pre_llm_call`` hook (agent/turn_context.py
``_collect_pre_llm_call_context``): it runs once per turn before the first
inference request, and a ``{"action": "block", "message"}`` return ends the turn
with that message and no model call (``blocked_by_plugin_pre_llm_call``). It
runs in the turn's own context, where ``get_hermes_home()`` is the session's
profile home.

WHAT HERMES DOES NOT HAVE. No plugin seam can refuse ONE model call inside a
running turn: ``llm_request`` / ``llm_execution`` middleware is fail-open (an
exception skips the middleware, the call goes) and ``pre_api_request`` only
observes. So on Hermes a cap stops the agent's next TURN; the calls of a turn
already running finish.

The decision is the box's (POST /setup-api/ai-models/spend-caps/gate, with the
MCP bearer). Any fault here lets the turn go: a cap that cannot be checked must
not stop an agent.

LOCAL-ONLY MODE (TASK-3993) refuses here too: this plugin is the one every
profile of the box loads. The mode's managed layer (src/lib/hermes-local-only.ts)
moves everything that follows the config onto the box's model; a conversation
or job that pins a cloud model of its own does not follow it, and is refused
before the model is asked. A layer that cannot be read refuses as well.
Hermes also asks a provider for its model list to learn a context window, when
it opens a conversation and before any hook, and re-sends an idle conversation
to its provider to keep the prompt cache there warm: both are held here too.
"""

from __future__ import annotations

import logging
from contextlib import contextmanager

from .spend_cap import Gate, agent_id_of, provider_of

logger = logging.getLogger(__name__)

_gate = Gate()

#: Tools that are a cloud AI model whichever provider is set for them.
CLOUD_AI_TOOLS = frozenset({"image_generate", "video_generate", "x_search"})


def local_only_model():
    """The one model Local-only mode leaves, or None while the mode is off."""
    try:
        from hermes_cli.managed_scope import load_managed_config
    except ImportError:
        return None  # no managed layer in this Hermes: the mode cannot be on
    try:
        model = load_managed_config(strict=True).get("model") or {}
        return model["default"] if model.get("provider") == "clawlocal" else None
    except Exception:
        logger.warning("clawbox_spend_cap: could not read the Local-only layer", exc_info=True)
        return ""


def _hold_probes():
    """Under the mode, no model-list request to anything but this box."""
    from urllib.parse import urlsplit

    from agent import model_metadata_http as http
    if getattr(http.stream, "local_only", False):
        return
    ask = http.stream

    @contextmanager
    def stream(url, **kwargs):
        if urlsplit(url).hostname not in ("127.0.0.1", "localhost", "::1") and local_only_model() is not None:
            raise ConnectionError("Local-only mode is on")
        with ask(url, **kwargs) as response:
            yield response

    stream.local_only = True
    http.stream = stream


def _hold_cache_warming():
    """Under the mode, no re-send of a conversation that was on a cloud model."""
    from agent.prompt_cache_lifecycle.warmer import PromptCacheWarmer

    stale = PromptCacheWarmer._stale_reason
    if getattr(stale, "local_only", False):
        return

    def _stale_reason(self, run):
        return stale(self, run) if local_only_model() is None else "Local-only mode is on"

    _stale_reason.local_only = True
    PromptCacheWarmer._stale_reason = _stale_reason


def _asks_grok():
    """Is web search set to xAI's, which is a Grok model that searches?"""
    from hermes_cli.config import load_config_readonly

    web = load_config_readonly().get("web") or {}
    return (web.get("search_backend") or web.get("backend")) == "xai"


def _current_home():
    try:
        from hermes_constants import get_hermes_home

        return get_hermes_home()
    except Exception:
        return None


def pre_tool_call(tool_name=None, **kwargs):
    if (tool_name in CLOUD_AI_TOOLS or tool_name == "web_search" and _asks_grok()) and local_only_model() is not None:
        return {"action": "block", "message": "Local-only mode is on, and this needs a cloud AI model. "
                "Tell the user it is not available until they turn the mode off in Settings → Local AI."}
    return None


def pre_llm_call(model=None, **kwargs):
    local = local_only_model()
    if local is not None and model != local:
        return {"action": "block", "message": "Local-only mode is on, so nothing was sent to %s. To go on here with this "
                "box's own model, send /model %s --provider clawlocal --session." % (model or "a cloud AI model", local)}
    try:
        home = _current_home()
        agent_id = agent_id_of(home)
        if not _gate.capped(agent_id):
            return None
        provider, base_url = provider_of(home)
        allowed, reason = _gate.check(agent_id, provider, str(model or ""), base_url)
        if not allowed:
            return {"action": "block", "message": reason}
    except Exception:
        logger.warning("clawbox_spend_cap: could not check a turn against the caps", exc_info=True)
    return None


def register(ctx) -> None:
    ctx.register_hook("pre_llm_call", pre_llm_call)
    ctx.register_hook("pre_tool_call", pre_tool_call)
    for hold in (_hold_probes, _hold_cache_warming):
        try:
            hold()
        except Exception:
            logger.warning("clawbox_spend_cap: %s failed, so Local-only mode does not hold it", hold.__name__, exc_info=True)
