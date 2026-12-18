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
"""

from __future__ import annotations

import logging

from .spend_cap import Gate, agent_id_of, provider_of

logger = logging.getLogger(__name__)

_gate = Gate()


def _current_home():
    try:
        from hermes_constants import get_hermes_home

        return get_hermes_home()
    except Exception:
        return None


def pre_llm_call(model=None, **kwargs):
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
