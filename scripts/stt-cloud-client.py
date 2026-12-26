#!/usr/bin/env python3
"""Transcribe one voice note with ClawBox AI.

The channel half of the "ClawBox cloud" transcription engine (TASK-3997).
OpenClaw runs this as a `type: "cli"` row of `tools.media.models` for every
channel voice note (Telegram and friends) and reads the transcript from stdout,
as it does for `stt-endpoint-client.py`; the chat microphone asks the same
endpoint from src/app/setup-api/chat/transcribe/route.ts.

It is not an `openai` provider row naming the `deepseek:default` profile any
more: OpenClaw refuses a profile of another provider ("not compatible with the
resolved model endpoint"), and a ChatGPT sign-in on a custom endpoint.

The token is read for each voice note from where the box keeps it, the ClawBox
AI provider in openclaw.json, else `clawai_token` in the device store
(`resolveClawaiEntitlementToken`, src/lib/harness/credentials.ts). It is sent to
that provider's own address and is never an argument, printed or stored.

THE LOCAL-ONLY AI LOCK is the last thing asked before the upload, by the rule of
`cloudAiLockOn` (src/lib/feature-engine.ts): on, or a store that cannot be read,
sends nothing.

Exit 0 with the transcript on stdout; anything else is a failure, and OpenClaw
goes on to the next engine. Standard library only, like its sibling.
"""

import json
import mimetypes
import os
import sys
import urllib.error
import urllib.parse
import urllib.request
import uuid

APP_ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
STORE = os.environ.get("CLAWBOX_DEVICE_STORE") or os.path.join(APP_ROOT, "data", "config.json")
OPENCLAW_CONFIG = os.environ.get("OPENCLAW_CONFIG_PATH") or os.path.join(
    os.environ.get("HOME") or "/home/clawbox", ".openclaw", "openclaw.json"
)
DEFAULT_PROXY = os.environ.get("CLAWBOX_AI_PROXY_URL", "").strip() or "https://clawbox.com/api/ai"
# TRANSCRIBE_MODEL in src/lib/stt-preference.ts; keep the two in step.
MODEL = os.environ.get("CLAWBOX_AI_TRANSCRIBE_MODEL", "").strip() or "gpt-4o-mini-transcribe"
TIMEOUT_S = 110  # under the row's own timeoutSeconds (120)
MAX_ANSWER = 1024 * 1024
# `KEY_MODES` in src/lib/auth-profile-mode.ts; keep the two in step.
KEY_PROFILE_MODES = ("token", "api_key", "api-key")


def fail(msg):
    sys.stderr.write("stt-cloud-client: %s\n" % msg)
    sys.exit(1)


def read_json(path):
    """The object in `path`, {} when there is no such file, None when it cannot be read."""
    try:
        with open(path, encoding="utf-8") as fh:
            value = json.load(fh)
    except FileNotFoundError:
        return {}
    except Exception:  # noqa: BLE001 — whatever it is, it is not known
        return None
    return value if isinstance(value, dict) else None


def cloud_ai_locked():
    store = read_json(STORE)
    # The mode by name as well: a box updated with it on has no lock stored until the web server is up (TASK-4000).
    return store is None or store.get("ai_cloud_lock") in (True, "pinned") or store.get("local_only_mode") is True


def text(value):
    return value.strip() if isinstance(value, str) else ""


def entry(node, *keys):
    """The object under `keys`, {} where there is none."""
    for key in keys:
        node = node.get(key)
        if not isinstance(node, dict):
            return {}
    return node


def credential():
    """(address, token) of this box's ClawBox AI, or a failure when it has none."""
    config = read_json(OPENCLAW_CONFIG)
    if config is None:  # caught half-written: whose key and which address is not known
        fail("openclaw.json could not be read; nothing was sent")
    node = entry(config, "models", "providers", "deepseek")
    base, token = text(node.get("baseUrl")), text(node.get("apiKey"))
    if token:
        # `cloudTranscribeProblem` (src/lib/stt-preference.ts), for a row not withdrawn yet.
        if text(entry(config, "auth", "profiles", "deepseek:default").get("mode")).lower() not in KEY_PROFILE_MODES:
            fail("the ClawBox AI sign-in is not recorded as a key; nothing was sent")
    else:
        base, token = "", text((read_json(STORE) or {}).get("clawai_token"))
    # An owner's own DeepSeek key sits in the same slot and is not ours to send.
    if not token.startswith("claw_"):
        fail("this box holds no ClawBox AI credential; nothing was sent")
    base = base or DEFAULT_PROXY
    parsed = urllib.parse.urlsplit(base)
    if parsed.scheme != "https" and not (parsed.scheme == "http" and parsed.hostname in ("127.0.0.1", "localhost", "::1")):
        fail("the ClawBox AI address is not https; nothing was sent")
    return base.rstrip("/"), token


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):  # the token goes to one address only
        return None


def transcribe(audio_path):
    with open(audio_path, "rb") as fh:
        audio = fh.read()
    base, token = credential()
    name = (os.path.basename(audio_path) or "voice.ogg").replace('"', "")
    kind = mimetypes.guess_type(name)[0] or "application/octet-stream"
    if audio[:4] == b"OggS":
        # The proxy goes by the name and answers 400 to ".oga", Telegram's own, and ".opus".
        name, kind = "voice.ogg", "audio/ogg"
    boundary = "clawbox-%s" % uuid.uuid4().hex
    body = (
        "--%s\r\nContent-Disposition: form-data; name=\"model\"\r\n\r\n%s\r\n"
        "--%s\r\nContent-Disposition: form-data; name=\"file\"; filename=\"%s\"\r\nContent-Type: %s\r\n\r\n"
        % (boundary, MODEL, boundary, name, kind)
    ).encode() + audio + ("\r\n--%s--\r\n" % boundary).encode()
    req = urllib.request.Request(base + "/audio/transcriptions", data=body, method="POST", headers={
        "Authorization": "Bearer %s" % token,
        "Content-Type": "multipart/form-data; boundary=%s" % boundary,
        "Accept": "application/json",
        "User-Agent": "ClawBox",
    })
    if cloud_ai_locked():
        fail("local-only AI is on, or its setting could not be read; nothing was sent")
    # Plain http is this machine only (`credential`), so it goes through no proxy of the environment.
    direct = [urllib.request.ProxyHandler({})] if base.lower().startswith("http:") else []
    with urllib.request.build_opener(_NoRedirect, *direct).open(req, timeout=TIMEOUT_S) as res:
        return json.loads(res.read(MAX_ANSWER).decode("utf-8"))["text"].strip()


def main():
    if len(sys.argv) != 2:
        fail("usage: stt-cloud-client.py <audio file>")
    try:
        transcript = transcribe(sys.argv[1])
    except urllib.error.HTTPError as exc:
        fail("ClawBox AI answered HTTP %d" % exc.code)
    except Exception as exc:  # noqa: BLE001 — the type only: a message can quote the request, token included
        fail("no transcript from ClawBox AI (%s)" % type(exc).__name__)
    sys.stdout.write(transcript + "\n")


if __name__ == "__main__":
    main()
