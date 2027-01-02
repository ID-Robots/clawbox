"""The spend-cap gate's logic, apart from Hermes so it can be tested on its own.
See __init__.py for what it is for and why this seam."""

from __future__ import annotations

import json
import os
import re
import threading
import time
import urllib.request
from pathlib import Path
from typing import Any, Callable, Optional, Tuple

CAP_FIELDS = ("dailyUsd", "monthlyUsd", "dailyCredits", "monthlyCredits")
#: How long one answer of the box stands for the same agent and model.
ANSWER_TTL_S = 5.0
#: The box gets this long to answer; past it the turn goes.
ASK_TIMEOUT_S = 4.0
#: What a bearer may be made of (it goes into a header: no CR/LF).
TOKEN_RE = re.compile(r"[A-Za-z0-9._~+/=-]{16,512}")
HERE = Path(__file__).resolve().parent


def _paths() -> dict:
    """Where ClawBox keeps the caps and the bearer: register-mcp.sh records them
    beside the plugin (the dashboard does not know ClawBox's data directory);
    CLAWBOX_ROOT, then the shipped root, otherwise."""
    root = os.environ.get("CLAWBOX_ROOT") or "/home/clawbox/clawbox"
    found = {
        "caps": os.path.join(root, "data", "agent-spend-caps.json"),
        "token": os.path.join(root, "data", ".mcp-token"),
        "apiBase": os.environ.get("CLAWBOX_API_BASE") or "http://127.0.0.1:80",
    }
    try:
        with open(HERE / "clawbox-paths.json", encoding="utf-8") as handle:
            recorded = json.load(handle)
        if isinstance(recorded, dict):
            found.update({k: v for k, v in recorded.items() if k in found and isinstance(v, str) and v})
    except (OSError, ValueError):
        pass
    return found


# config/org-staff-policy.json `person.profilePrefix`.
PERSON_PREFIX = "clawbox-person-"


def agent_id_of(home: Any) -> str:
    """The agent a Hermes home is: ``default`` for the root HERMES_HOME, else
    the profile's directory name under ``<HERMES_HOME>/profiles``. A person who
    is not the owner talks to the box's own assistant, only with a store of their
    own (src/lib/hermes-staff-profile.ts): their turns count as ``default``."""
    if not home:
        return "default"
    path = Path(str(home))
    if path.parent.name != "profiles" or not path.name or path.name.startswith(PERSON_PREFIX):
        return "default"
    return path.name


def agent_has_cap(caps_file: Any, agent_id: str) -> bool:
    agents = caps_file.get("runtimes", {}).get("hermes") if isinstance(caps_file, dict) else None
    caps = agents.get(agent_id) if isinstance(agents, dict) else None
    if not isinstance(caps, dict):
        return False
    return any(isinstance(caps.get(f), (int, float)) and not isinstance(caps.get(f), bool) and caps.get(f) > 0 for f in CAP_FIELDS)


class CapsReader:
    """The caps file, re-read only when it changes. Missing or unreadable is no caps."""

    def __init__(self, path: Optional[str] = None) -> None:
        self._path = path
        self._key: Optional[Tuple[float, int]] = None
        self._value: Any = None

    def __call__(self) -> Any:
        path = self._path or _paths()["caps"]
        try:
            st = os.stat(path)
        except OSError:
            self._key, self._value = None, None
            return None
        key = (st.st_mtime, st.st_size)
        if key != self._key:
            try:
                with open(path, encoding="utf-8") as handle:
                    self._value = json.load(handle)
            except (OSError, ValueError):
                self._value = None
            self._key = key
        return self._value


def provider_of(home: Any) -> Tuple[str, str]:
    """``(provider, base_url)`` of the profile's model, from its config.yaml."""
    if not home:
        return "", ""
    try:
        with open(Path(str(home)) / "config.yaml", encoding="utf-8") as handle:
            text = handle.read()
    except OSError:
        return "", ""
    cfg: Any = None
    try:
        # Hermes' own YAML (ruamel): its Python 3.14 runtime ships no PyYAML.
        import hermes_yaml

        cfg = hermes_yaml.safe_load(text)
    except ImportError:
        try:
            import yaml

            cfg = yaml.safe_load(text)
        except Exception:
            return "", ""
    except Exception:
        return "", ""
    cfg = cfg or {}
    model = cfg.get("model") if isinstance(cfg, dict) else None
    if not isinstance(model, dict):
        return "", ""
    provider = str(model.get("provider") or "").strip()
    base_url = str(model.get("base_url") or "").strip()
    providers = cfg.get("providers")
    if not base_url and isinstance(providers, dict) and isinstance(providers.get(provider), dict):
        base_url = str(providers[provider].get("base_url") or "").strip()
    return provider, base_url


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    """A redirect is an error here: urllib would re-send the bearer to wherever it points."""

    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


def ask_box(body: dict) -> Any:
    """POST /setup-api/ai-models/spend-caps/gate with the box's MCP bearer."""
    paths = _paths()
    token = (os.environ.get("CLAWBOX_MCP_TOKEN") or "").strip()
    if not TOKEN_RE.fullmatch(token):
        with open(paths["token"], encoding="utf-8") as handle:
            token = handle.read().strip()
    if not TOKEN_RE.fullmatch(token):
        raise RuntimeError("no MCP bearer on this box")
    request = urllib.request.Request(
        f"{paths['apiBase']}/setup-api/ai-models/spend-caps/gate",
        data=json.dumps(body).encode("utf-8"),
        headers={"Authorization": f"Bearer {token}", "Content-Type": "application/json"},
        method="POST",
    )
    opener = urllib.request.build_opener(_NoRedirect)
    with opener.open(request, timeout=ASK_TIMEOUT_S) as response:  # noqa: S310 - loopback, fixed path
        return json.loads(response.read().decode("utf-8"))


class Gate:
    """``check(agent, provider, model, base_url)`` -> ``(allowed, reason)``. An
    agent the caps file does not cap is allowed at once, without asking the
    box; any fault lets the turn go."""

    def __init__(self, read_caps: Callable[[], Any] = None, ask: Callable[[dict], Any] = ask_box,
                 now: Callable[[], float] = time.monotonic, ttl_s: float = ANSWER_TTL_S) -> None:
        self._read_caps = read_caps or CapsReader()
        self._ask = ask
        self._now = now
        self._ttl = ttl_s
        self._answers: dict = {}
        self._lock = threading.Lock()

    def capped(self, agent_id: str) -> bool:
        return agent_has_cap(self._read_caps(), agent_id)

    def check(self, agent_id: str, provider: str, model: str = "", base_url: str = "") -> Tuple[bool, str]:
        if not provider or not self.capped(agent_id):
            return True, ""
        key = (agent_id, provider, model or "", base_url or "")
        with self._lock:
            hit = self._answers.get(key)
        if hit and self._now() - hit[0] < self._ttl:
            return hit[1]
        answer: Tuple[bool, str] = (True, "")
        try:
            # The runtime whose caps said "ask": the box decides with Hermes' caps and spend.
            body = {"runtime": "hermes", "agentId": agent_id, "provider": provider}
            if model:
                body["model"] = model
            if base_url:
                body["baseUrl"] = base_url
            got = self._ask(body)
            reason = got.get("reason") if isinstance(got, dict) else None
            if isinstance(got, dict) and got.get("allowed") is False and isinstance(reason, str) and reason.strip():
                answer = (False, reason.strip())
        except Exception:
            answer = (True, "")
        with self._lock:
            self._answers[key] = (self._now(), answer)
        return answer
