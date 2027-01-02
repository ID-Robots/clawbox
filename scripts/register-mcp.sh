#!/usr/bin/env bash
# Register the ClawBox MCP server with the Hermes harness.
#
# WHY THIS FILE EXISTS
# --------------------
# The ClawBox MCP server (mcp/clawbox-mcp.ts) is how the on-device agent
# actually operates the device: open an app, read the system stats, take a
# screenshot, install a skill. It only reaches the agent if the harness has it
# in its config.
#
# On the OpenClaw harness that wiring lives in scripts/gateway-pre-start.sh,
# which reconciles `mcp.servers.clawbox` in ~/.openclaw/openclaw.json. That
# script is an ExecStartPre of clawbox-gateway.service — and on the Hermes SKU
# that unit is stopped, disabled and masked (see setup-hermes-edition.sh §4b).
# So on Hermes nothing registered the MCP at all: `hermes mcp list` answered
# "No MCP servers configured." and the agent had no device tools whatsoever.
# This script is the Hermes counterpart.
#
# It is deliberately NOT a second implementation of the OpenClaw path: that one
# is already correct and owned by gateway-pre-start.sh. A `dual` device runs
# both, each writing its own harness's config.
#
# WHERE IT RUNS FROM
# ------------------
#   1. production-server.js, at every web-server boot. clawbox-setup.service is
#      the one unit that is active on every edition, and a `systemctl restart
#      clawbox-setup` is what both a deploy and an in-app update end with — so
#      this is what makes the registration survive a restart and an update.
#   2. scripts/setup-hermes-edition.sh, so a fresh flash is provisioned before
#      the web server ever starts.
# Both paths are idempotent and cheap; running twice is a no-op.
#
# Runs as the `clawbox` user (NOT root): ~/.hermes/config.yaml is 0600 and owned
# by that user, and a root-written file there would lock Hermes out of its own
# config.
set -euo pipefail

PROJECT_DIR="${CLAWBOX_ROOT:-/home/clawbox/clawbox}"
HOME_DIR="${HOME:-/home/clawbox}"
HERMES_BIN="${HERMES_BIN:-$HOME_DIR/.local/bin/hermes}"
HERMES_CONFIG="${HERMES_CONFIG:-$HOME_DIR/.hermes/config.yaml}"
BUN_BIN="${BUN_BIN:-$HOME_DIR/.bun/bin/bun}"
MCP_ENTRY="$PROJECT_DIR/mcp/clawbox-mcp.ts"
MCP_TOKEN_FILE="$PROJECT_DIR/data/.mcp-token"
EDITION_FILE="${CLAWBOX_EDITION_FILE:-/etc/clawbox/edition.env}"
API_BASE="${CLAWBOX_API_BASE:-http://127.0.0.1:80}"
# The ceiling on every `hermes` call this script makes. `production-server.js`
# launches this script, so an unbounded CLI is a helper and its child left
# running for as long as the box is up. 45 s is the budget the OpenClaw twin
# gives its own `plugins inspect` (gateway-pre-start.sh) — well past a loaded
# Jetson's CLI start, well short of forever.
#
# Overridable like every other tunable here, and for one reason: a test can turn
# it down and prove the ceiling actually FIRES, which asserting the command line
# does not. Both call sites also pass `-k 5`, because plain `timeout` only sends
# SIGTERM: a `hermes` that ignores it keeps running after `timeout` has returned
# 124, and both calls are inside the `acquire_config_lock` critical section, so
# a survivor inherits fd 9 and holds the config lock after this
# script exits — leaving setup-hermes-dashboard-auth.sh to burn its 120 s wait
# and then write unlocked, which is the config-clobber that lock exists to stop.
HERMES_CLI_TIMEOUT="${HERMES_CLI_TIMEOUT:-45}"
# `${:-}` substitutes on unset and empty but NOT on "0" — and `timeout 0` means
# NO timeout, so a bare `HERMES_CLI_TIMEOUT=0` would silently undo the bound
# this variable exists to impose. A non-numeric value is worse: `timeout` exits
# 125 without running the CLI at all, which at the `tools disable` call below is
# a permanent "could not disable the built-in browser toolset" with the toolset
# left ON — a false failure with a functional regression behind it. This value
# arrives in an environment clawbox-setup.service builds partly from a
# user-writable .env (the same reason EDITION is read from a root-owned file
# below), so validate it rather than trust it.
# The glob rejects a value that is not a run of digits; the arithmetic test then
# rejects the ones that ARE — "0", but also "00" and "000", which no `|0)` glob
# catches and which `timeout` reads as zero just the same. `[` fails rather than
# compares on a value too large for an integer, and a 22-digit ceiling is no
# ceiling either, so that path coerces too.
case "$HERMES_CLI_TIMEOUT" in
  ''|*[!0-9]*) HERMES_CLI_TIMEOUT=45 ;;
esac
[ "$HERMES_CLI_TIMEOUT" -gt 0 ] 2>/dev/null || HERMES_CLI_TIMEOUT=45
# Shared with setup-hermes-dashboard-auth.sh: BOTH scripts read-modify-write
# ~/.hermes/config.yaml, and at install time they run seconds apart
# (production-server.js fire-and-forgets this script on the clawbox-setup
# restart in step_start_services; setup-hermes-edition.sh runs the auth script
# right after). Without a shared lock, whichever one snapshotted the file first
# and wrote last silently erased the other's block — the auth script's dashboard
# block vanished and its verify failed, blaming credentials that were correct.
# Same path derivation on both sides so they collide. NOT "${HERMES_CONFIG}.lock":
# since v1.1 that is Hermes' own lock, and a `hermes` run below while we held it
# would wait on us for 15 s and then fail.
CONFIG_LOCK="${HERMES_CONFIG}.clawbox.lock"

log() { echo "[register-mcp] $*"; }

# Take the exclusive config lock for the rest of the run (fd 9, released on
# exit). Covers BOTH the PyYAML reconcile below AND the `hermes tools disable`
# call — the Hermes CLI does its own wide load→save_config on the same file, so
# it has to be inside the same critical section. Best-effort: proceed without
# the lock rather than skip registering the device's tools if flock is missing.
acquire_config_lock() {
  command -v flock >/dev/null 2>&1 || {
    log "flock unavailable — proceeding without the config lock"
    return 0
  }
  mkdir -p "$(dirname "$CONFIG_LOCK")" 2>/dev/null || true
  # Probe writability in a scoped subshell before opening fd 9; keep the `exec`
  # redirect CLEAN (a `2>/dev/null` on it would silence the whole script,
  # because redirections on exec are permanent).
  if ! ( : > "$CONFIG_LOCK" ) 2>/dev/null; then
    log "could not create $CONFIG_LOCK — proceeding without the config lock"
    return 0
  fi
  exec 9>"$CONFIG_LOCK"
  flock -w 120 9 || log "could not acquire $CONFIG_LOCK within 120s — proceeding without it"
}

# ── 1. Which edition is this? ───────────────────────────────────────────────
# Root-owned lock first, environment second, "openclaw" last — the same order
# and the same reasons as src/lib/edition-source.ts. Reading the file rather
# than trusting the environment is the whole point of the lock: this script's
# caller (production-server.js) inherits an environment that
# clawbox-setup.service builds partly from a user-writable .env.
EDITION=""
if [ -f "$EDITION_FILE" ]; then
  EDITION="$(sed -n 's/^[[:space:]]*\(export[[:space:]]\+\)\?CLAWBOX_EDITION[[:space:]]*=[[:space:]]*//p' \
    "$EDITION_FILE" 2>/dev/null | tail -n 1 | tr -d '"'\'' ')"
fi
[ -z "$EDITION" ] && EDITION="${CLAWBOX_EDITION:-}"
EDITION="$(printf '%s' "${EDITION:-openclaw}" | tr '[:upper:]' '[:lower:]' | tr -d '[:space:]')"

case "$EDITION" in
  hermes|dual) ;;
  *)
    # OpenClaw-only device: gateway-pre-start.sh owns the registration.
    exit 0
    ;;
esac

if [ ! -x "$HERMES_BIN" ]; then
  log "Hermes is not installed at $HERMES_BIN — nothing to register."
  exit 0
fi

# Everything below writes the owner's own config. Under Local-only mode's layer
# (TASK-3993) Hermes drops what the layer holds from each file it saves, and this
# script makes it save at every boot; a directory that is not there is no layer.
export HERMES_MANAGED_DIR=/nonexistent

if [ ! -f "$MCP_ENTRY" ]; then
  log "ERROR: MCP entry point missing: $MCP_ENTRY"
  exit 1
fi

if [ ! -x "$BUN_BIN" ]; then
  log "ERROR: bun not found at $BUN_BIN — the MCP server cannot be launched."
  exit 1
fi

# ── 2. The bearer the MCP authenticates back to /setup-api/* with. ──────────
# Same file, same semantics as src/lib/mcp-token.ts and gateway-pre-start.sh.
# Minted here too so a Hermes box — which has no gateway pre-start hook — is
# never left without one.
# `{ ...; } 2>/dev/null` rather than `wc ... 2>/dev/null`: a failed INPUT
# redirect is reported by the shell, not by wc, so the narrower form prints a
# bare "Permission denied" for a token this uid cannot read. Same correction as
# gateway-pre-start.sh's copy of this line.
if [ ! -s "$MCP_TOKEN_FILE" ] || [ "$( { wc -c < "$MCP_TOKEN_FILE"; } 2>/dev/null || echo 0 )" -lt 32 ]; then
  # Guarded like its sibling in gateway-pre-start.sh: in plain command position a
  # `data/` that cannot be CREATED (a read-only $PROJECT_DIR, ENOSPC) exits
  # non-zero and `set -e` kills the run before the reconcile — which is the same
  # "no device tools at all on the hermes SKU" outcome the mint guard below
  # exists to prevent, one line earlier. TASK-657.
  mkdir -p "$(dirname "$MCP_TOKEN_FILE")" 2>/dev/null || true
  # `umask 077` in the subshell, not a chmod afterwards: a bare redirect creates
  # the file at the umask's mode — 0644 under root's — and the chmod below only
  # closes that window AFTER the secret is already on disk and world-readable.
  # It also cannot close it at all when the chmod fails (a file this uid does
  # not own), which is the state gateway-pre-start.sh's `mcp_write_token` was
  # written for. TASK-657.
  # Guarded, because REGISTERING the MCP server is this script's job and minting
  # the bearer is a convenience it does on the way past. In plain command
  # position a failed redirect (a root-owned token, a read-only data/) exits the
  # subshell 1 and `set -e` kills the run — and on the hermes SKU nothing else
  # writes mcp_servers.clawbox, so `hermes mcp list` stays "No MCP servers
  # configured" and the agent has NO device tools at all, on every web-server
  # boot. The token is not lost by carrying on: production-server.js seeds the
  # same file at every clawbox-setup boot, and mcp/lib/api.ts reads it directly.
  # TASK-657.
  if command -v openssl >/dev/null 2>&1; then
    ( umask 077; openssl rand -hex 32 > "$MCP_TOKEN_FILE" ) 2>/dev/null || MCP_TOKEN_MINTED=no
  else
    ( umask 077; head -c 32 /dev/urandom | od -An -tx1 | tr -d ' \n' > "$MCP_TOKEN_FILE" ) 2>/dev/null || MCP_TOKEN_MINTED=no
  fi
  if [ "${MCP_TOKEN_MINTED:-yes}" = no ]; then
    # State what is true, not a repair that cannot happen. production-server.js
    # seeds the same path as the same uid, so every state that fails this mint
    # fails that one too, and on the hermes SKU clawbox-gateway.service is masked
    # so gateway-pre-start.sh's replacement never runs either. The registration
    # is still worth writing — it is what puts the tools in `hermes mcp list` —
    # but they will 401 until the directory is writable.
    log "WARN: could not write $MCP_TOKEN_FILE — registering the MCP server anyway, but it has no bearer: /setup-api/* tool calls will answer 401 until $(dirname "$MCP_TOKEN_FILE") is writable"
  else
    log "minted $MCP_TOKEN_FILE"
  fi
fi
chmod 600 "$MCP_TOKEN_FILE" 2>/dev/null || true

# The entry carries NO secret. mcp/lib/api.ts falls back to reading
# data/.mcp-token itself, so rotating the token is not a config-sync problem and
# ~/.hermes/config.yaml — which several /setup-api/hermes/* routes rewrite —
# never holds a second copy of it.

# ── 2b. Install the outbound EMAIL:-directive hook plugin. ──────────────────
# `EMAIL:4471` is how the agent tells a ClawBox CHAT that its reply points at a
# message the owner can open; the chat lifts the line out and shows a card. A
# channel has no cards, so there the line is an internal id printed at the owner
# (TASK-679). PR #605 stopped the tools ASKING for it on a channel — a sentence
# a model can misread — and this is the guarantee behind the sentence: Hermes'
# own `transform_llm_output` hook, which fires once per turn before delivery and
# before speech, takes the line out whatever the model wrote.
#
# HERE, not in the ClawBox-AI link path where the image backend is installed
# (src/lib/hermes-image-plugin.ts). That one is a paid capability and only a
# linked box needs it; this one has to be on EVERY Hermes box, and a factory
# reset wipes ~/.hermes bar `hermes-agent` and `bin` (setup/reset/route.ts).
# This script runs from production-server.js at every web-server boot, so a
# reset box re-provisions itself without anyone asking.
#
# Copied rather than symlinked, and overwritten unconditionally: the files are
# OURS, versioned with the app, and an update that ships a fixed plugin must
# actually deliver it. The stale `__pycache__` goes with them, because Python
# will happily import a `.pyc` whose source no longer exists.
EMAIL_HOOK_PLUGIN="clawbox_email_directives"
# The one hook this plugin registers, and — since the manifest now DECLARES it —
# the name `hermes plugins doctor` compares against what register() actually
# added. That comparison is the Hermes equivalent of the OpenClaw twin's
# `"reply_payload_sending" in names` check (gateway-pre-start.sh), and it is why
# the verdict below is a name test rather than a count.
EMAIL_HOOK_NAME="transform_llm_output"
# The inbound twin: Hermes' own pre_gateway_dispatch, which is how the owner's
# "send <code>" reply to a queued email reaches ClawBox with no second Telegram
# bot (scripts/hermes-plugins/clawbox_email_directives/approvals.py). Declared
# in plugin.yaml beside the outbound one, so the doctor compares BOTH by name.
EMAIL_HOOK_INBOUND_NAME="pre_gateway_dispatch"
EMAIL_HOOK_SRC="$PROJECT_DIR/scripts/hermes-plugins/$EMAIL_HOOK_PLUGIN"
# `HERMES_HOME` first, exactly like Hermes' own `get_hermes_home()` and like
# `hermesHome()` in src/lib/hermes-env.ts — NOT `dirname $HERMES_CONFIG`. With
# HERMES_HOME set and HERMES_CONFIG left at its default the two disagree, the
# copy lands where Hermes will never look, and the box logs a "did not register
# its hook" warning on every boot with the plugin sitting right there.
HERMES_PLUGINS_DIR="${HERMES_PLUGINS_DIR:-${HERMES_HOME:-$HOME_DIR/.hermes}/plugins}"
EMAIL_HOOK_DST="$HERMES_PLUGINS_DIR/$EMAIL_HOOK_PLUGIN"
EMAIL_HOOK_INSTALLED=0

# --config-only (a speech setting was saved) leaves this and every plugin below as
# the last start installed it: a copy that failed would take a working guard away.
if [ "${1:-}" = "--config-only" ]; then :
elif [ -f "$EMAIL_HOOK_SRC/__init__.py" ] && [ -f "$EMAIL_HOOK_SRC/plugin.yaml" ] \
  && [ -f "$EMAIL_HOOK_SRC/email_directives.py" ] && [ -f "$EMAIL_HOOK_SRC/approvals.py" ] \
  && [ -f "$EMAIL_HOOK_SRC/update_commands.py" ] && [ -f "$EMAIL_HOOK_SRC/decision_commands.py" ] \
  && [ -f "$EMAIL_HOOK_SRC/exec_approvals.py" ]; then
  # THE SOURCES ARE READ BEFORE ANYTHING ON DISK IS TOUCHED, exactly as the
  # OpenClaw twin does it (gateway-pre-start.sh). `cp` opens its source first
  # and leaves the destination alone when that open fails, so a source-side
  # problem — a checkout still being written by the updater, a permission slip —
  # must NOT be treated the same as a copy that died half-way. Answering that
  # question here is what lets the failure branch below know which state the box
  # is in.
  if ! cat "$EMAIL_HOOK_SRC/__init__.py" "$EMAIL_HOOK_SRC/plugin.yaml" \
           "$EMAIL_HOOK_SRC/email_directives.py" "$EMAIL_HOOK_SRC/approvals.py" \
           "$EMAIL_HOOK_SRC/update_commands.py" "$EMAIL_HOOK_SRC/decision_commands.py" \
           "$EMAIL_HOOK_SRC/exec_approvals.py" >/dev/null 2>&1; then
    # The installed copy, if there is one, is untouched and still the last one
    # that worked. Leaving it alone is strictly better than removing it.
    log "WARNING: could not read the $EMAIL_HOOK_PLUGIN plugin sources in $EMAIL_HOOK_SRC — leaving whatever is already installed in place"
  elif mkdir -p "$EMAIL_HOOK_DST" 2>/dev/null \
    && cp -f "$EMAIL_HOOK_SRC/plugin.yaml" \
             "$EMAIL_HOOK_SRC/email_directives.py" "$EMAIL_HOOK_SRC/approvals.py" \
             "$EMAIL_HOOK_SRC/update_commands.py" "$EMAIL_HOOK_SRC/decision_commands.py" \
             "$EMAIL_HOOK_SRC/exec_approvals.py" "$EMAIL_HOOK_SRC/__init__.py" "$EMAIL_HOOK_DST/" 2>/dev/null; then
    # `__init__.py` goes last: cut off before it, the old one still finds every module it imports.
    rm -rf "$EMAIL_HOOK_DST/__pycache__" 2>/dev/null || true
    EMAIL_HOOK_INSTALLED=1
  else
    # Never fatal. A box with its device tools registered but this plugin not
    # copied still works; it only shows the directive on a channel, which is
    # exactly where it stood before this existed.
    #
    # BUT THE HALF-WRITTEN COPY GOES. The sources read cleanly a moment ago, so
    # a failure here is on the WRITE side — ENOSPC, an I/O error, a target that
    # is not a file any more — and `cp -f` truncates each target before it
    # writes it. What is in the destination now is a mixture of new, truncated
    # and stale files, while `plugins.enabled` can still name the plugin from an
    # earlier boot (the enable below only gates the write of a NEW entry, not
    # the removal of one already there), so Hermes would import it. Removing it
    # leaves ONE state — no plugin, no strip, and a line that says so — instead
    # of a module that may raise half-way through parsing. Where the removal
    # cannot work either — a read-only filesystem, or a destination directory
    # whose mode lets `cp` truncate the files already in it but does not let
    # `rm` unlink them — the removal is REPORTED as not done. Claiming a
    # cleanup that did not happen is the false success this whole step exists
    # to avoid, and it is the difference between "nothing loads" and "Hermes
    # imports a package that is missing a file".
    if rm -rf "$EMAIL_HOOK_DST" 2>/dev/null; then
      log "WARNING: could not install the $EMAIL_HOOK_PLUGIN plugin into $EMAIL_HOOK_DST — anything partial there has been removed rather than left for Hermes to import, so EMAIL: directives will reach channels until the next boot repairs it"
    else
      log "WARNING: could not install the $EMAIL_HOOK_PLUGIN plugin into $EMAIL_HOOK_DST AND could not remove what is there — Hermes may import a partial copy. EMAIL: directives will reach channels; the next boot repairs it only if that path becomes writable"
    fi
  fi
else
  log "WARNING: $EMAIL_HOOK_SRC is not a complete plugin — skipping the EMAIL: directive hook"
fi

# ── 2b. Install the on-device model's lean-mode plugin. ─────────────────────
# scripts/hermes-plugins/clawbox_local_lean: `llm_request` middleware that gives
# each model call on the box's own llama.cpp model a short system prompt, six
# tools and thinking off unless asked (its __init__.py says why middleware). The
# same rules as the hook plugin above: the sources are read before anything on
# disk is touched, the copy is unconditional, stale bytecode goes, and a copy
# that died half-way is removed rather than left for Hermes to import. Never
# fatal: without it a turn on the local model runs on Hermes' full prompt.
LEAN_PLUGIN="clawbox_local_lean"
LEAN_PLUGIN_SRC="$PROJECT_DIR/scripts/hermes-plugins/$LEAN_PLUGIN"
LEAN_PLUGIN_DST="$HERMES_PLUGINS_DIR/$LEAN_PLUGIN"
LEAN_PLUGIN_SOURCES=("$LEAN_PLUGIN_SRC/__init__.py" "$LEAN_PLUGIN_SRC/plugin.yaml" "$LEAN_PLUGIN_SRC/local_lean.py")
LEAN_PLUGIN_INSTALLED=0

if [ "${1:-}" = "--config-only" ]; then :
elif ! cat "${LEAN_PLUGIN_SOURCES[@]}" >/dev/null 2>&1; then
  log "WARNING: $LEAN_PLUGIN_SRC is not a complete, readable plugin — leaving whatever is already installed in place; turns on the local model keep Hermes' full prompt"
elif mkdir -p "$LEAN_PLUGIN_DST" 2>/dev/null && cp -f "${LEAN_PLUGIN_SOURCES[@]}" "$LEAN_PLUGIN_DST/" 2>/dev/null; then
  rm -rf "$LEAN_PLUGIN_DST/__pycache__" 2>/dev/null || true
  LEAN_PLUGIN_INSTALLED=1
  # The plugin also hands every other model ClawBox's apps rule (TASK-3423), whose
  # one text is config/clawbox-apps-rule.json. Optional: without it the plugin
  # still loads and only the rule is missing.
  cp -f "$PROJECT_DIR/config/clawbox-apps-rule.json" "$LEAN_PLUGIN_DST/" 2>/dev/null \
    || log "WARNING: could not copy config/clawbox-apps-rule.json beside the $LEAN_PLUGIN plugin; Hermes runs without the apps rule until the next boot"
elif rm -rf "$LEAN_PLUGIN_DST" 2>/dev/null; then
  log "WARNING: could not install the $LEAN_PLUGIN plugin into $LEAN_PLUGIN_DST — anything partial there has been removed; turns on the local model keep Hermes' full prompt until the next boot repairs it"
else
  log "WARNING: could not install the $LEAN_PLUGIN plugin into $LEAN_PLUGIN_DST AND could not remove what is there — Hermes may import a partial copy"
fi

# ── 2c. Install the staff guard (TASK-2444, TASK-2445). ──────────────────────
# scripts/hermes-plugins/clawbox_staff_guard: a `pre_tool_call` hook that, on a
# member of staff's own profile (~/.hermes/profiles/clawbox-staff-<name>,
# src/lib/hermes-staff-profile.ts), refuses every tool config/org-staff-policy.json
# does not allow and holds the file tools to that member's folder. On a home box
# with more people it does the same for each person's own profile
# (~/.hermes/profiles/clawbox-person-<name>, TASK-4301). On every other
# profile — the owner's — it keeps one chat-app contact from searching
# another's chats (TASK-4152) and other people's chats out of the owner's
# assistant; `apartSince` is the first time that guard was put here, kept from
# then on: an automation older than it does not say who made it. Installed on every box, so turning
# the organisation switch on needs no restart; the policy table is copied in
# beside it, and the chat's staging directory and attachment owner record
# (src/lib/chat-media-owners.ts) are recorded for it, because the dashboard
# process does not know where ClawBox keeps its data. The same rules as
# the plugins above: sources read first, half-written copies removed, never fatal.
# The record comes last: `checkout` in it says this whole guard is in place, and
# a person's turn waits for that (src/lib/hermes-staff-profile.ts).
STAFF_GUARD_PLUGIN="clawbox_staff_guard"
STAFF_GUARD_SRC="$PROJECT_DIR/scripts/hermes-plugins/$STAFF_GUARD_PLUGIN"
STAFF_GUARD_DST="$HERMES_PLUGINS_DIR/$STAFF_GUARD_PLUGIN"
STAFF_GUARD_SOURCES=("$STAFF_GUARD_SRC/__init__.py" "$STAFF_GUARD_SRC/plugin.yaml" "$STAFF_GUARD_SRC/staff_guard.py" "$PROJECT_DIR/config/org-staff-policy.json")
STAFF_GUARD_INSTALLED=0
# A file that is already the same is left alone. Once every different one is replaced,
# the record beside them says when the last one was: this boot's id, milliseconds on the
# clock systemd uses, and the content's hash. A dashboard started before that is
# restarted to load the new guard (src/lib/hermes-plugin-set.ts). The clock is read right
# after the file is in place; file times are not used: an earlier ClawBox copied the same
# files anew at every boot, and a box without a clock battery steps its wall clock. The
# record is empty until then; one that a cut-off copy left so gets the time of this run.
# A dashboard started between the replacement and that reading is restarted once although
# it has the new guard, on purpose: read before, the clock could keep an old guard running.
install_staff_guard() {
  python3 -c '
import hashlib, os, sys, time
folder, sources = sys.argv[1], sys.argv[2:]
record = os.path.join(folder, "clawbox-changed-at")
def read(file):
    try:
        with open(file, "rb") as data:
            return data.read()
    except OSError:
        return None
def put(file, content):
    with open(file + ".new", "wb") as out:
        out.write(content)
    os.replace(file + ".new", file)
guard = [read(source) for source in sources]
changed = None
for source, content in zip(sources, guard):
    file = os.path.join(folder, os.path.basename(source))
    if read(file) != content:
        open(record, "w").close()
        put(file, content)
        changed = time.monotonic_ns()
if read(record) == b"":
    boot = read("/proc/sys/kernel/random/boot_id").decode().strip()
    at = (changed or time.monotonic_ns()) / 1e6
    digest = hashlib.sha256(b"".join(guard)).hexdigest()
    put(record, f"{boot} {at} {digest}\n".encode())
' "$STAFF_GUARD_DST" "${STAFF_GUARD_SOURCES[@]}"
}

if [ "${1:-}" = "--config-only" ]; then :
elif ! cat "${STAFF_GUARD_SOURCES[@]}" >/dev/null 2>&1; then
  log "WARNING: $STAFF_GUARD_SRC is not a complete, readable plugin — leaving whatever is already installed in place; a member of staff's file tools are held only by their profile's toolsets"
elif mkdir -p "$STAFF_GUARD_DST" 2>/dev/null && install_staff_guard 2>/dev/null \
  && python3 -c '
import json, os, sys, time
from datetime import datetime
file, attachments, owners, checkout = sys.argv[1:]
try:
    since = json.load(open(file, encoding="utf-8")).get("apartSince")
except (OSError, ValueError, AttributeError):
    since = None
if isinstance(since, bool) or not isinstance(since, (int, float)):
    since = int(time.time())
    # A box with no clock battery may be behind here: no automation there already is newer than this.
    try:
        jobs = json.load(open(os.path.join(os.path.dirname(file), "../../cron/jobs.json"), encoding="utf-8"))["jobs"]
    except (OSError, ValueError, KeyError, TypeError):
        jobs = []
    for job in jobs if isinstance(jobs, list) else []:
        try:
            since = max(since, int(datetime.fromisoformat(job["created_at"].replace("Z", "+00:00")).timestamp()) + 1)
        except (ValueError, KeyError, TypeError, AttributeError):
            pass
with open(file + ".new", "w", encoding="utf-8") as out:
    json.dump({"attachments": attachments, "mediaOwners": owners, "checkout": checkout, "apartSince": since}, out)
os.replace(file + ".new", file)
' "$STAFF_GUARD_DST/clawbox-paths.json" "$PROJECT_DIR/data/chat-media/chat-attachments" "$PROJECT_DIR/data/chat-media-owners.json" "$PROJECT_DIR" 2>/dev/null; then
  rm -rf "$STAFF_GUARD_DST/__pycache__" 2>/dev/null || true
  STAFF_GUARD_INSTALLED=1
elif rm -rf "$STAFF_GUARD_DST" 2>/dev/null; then
  log "WARNING: could not install the $STAFF_GUARD_PLUGIN plugin into $STAFF_GUARD_DST — anything partial there has been removed; a member of staff's file tools are held only by their profile's toolsets until the next boot repairs it"
else
  log "WARNING: could not install the $STAFF_GUARD_PLUGIN plugin into $STAFF_GUARD_DST AND could not remove what is there — Hermes may import a partial copy"
fi

# ── 2d. Install the spend-cap gate (TASK-3706). ─────────────────────────────
# scripts/hermes-plugins/clawbox_spend_cap: a `pre_llm_call` hook that, once an
# agent (a profile) the owner capped in Settings → AI Providers → Spend per agent
# reaches its cap, ends its next turn with the reason and no model call. An
# agent with no cap is never touched. Where ClawBox keeps the caps and the
# bearer is recorded beside it, because the dashboard process does not know
# ClawBox's data directory. The same rules as the plugins above: sources read
# first, half-written copies removed, never fatal.
SPEND_CAP_PLUGIN="clawbox_spend_cap"
SPEND_CAP_SRC="$PROJECT_DIR/scripts/hermes-plugins/$SPEND_CAP_PLUGIN"
SPEND_CAP_DST="$HERMES_PLUGINS_DIR/$SPEND_CAP_PLUGIN"
SPEND_CAP_SOURCES=("$SPEND_CAP_SRC/__init__.py" "$SPEND_CAP_SRC/plugin.yaml" "$SPEND_CAP_SRC/spend_cap.py")
SPEND_CAP_INSTALLED=0

if [ "${1:-}" = "--config-only" ]; then :
elif ! cat "${SPEND_CAP_SOURCES[@]}" >/dev/null 2>&1; then
  log "WARNING: $SPEND_CAP_SRC is not a complete, readable plugin — leaving whatever is already installed in place; no agent's spending cap is enforced"
elif mkdir -p "$SPEND_CAP_DST" 2>/dev/null && cp -f "${SPEND_CAP_SOURCES[@]}" "$SPEND_CAP_DST/" 2>/dev/null \
  && python3 -c 'import json,sys; print(json.dumps({"caps": sys.argv[1], "token": sys.argv[2], "apiBase": sys.argv[3]}))' "$PROJECT_DIR/data/agent-spend-caps.json" "$PROJECT_DIR/data/.mcp-token" "$API_BASE" > "$SPEND_CAP_DST/clawbox-paths.json" 2>/dev/null; then
  rm -rf "$SPEND_CAP_DST/__pycache__" 2>/dev/null || true
  SPEND_CAP_INSTALLED=1
elif rm -rf "$SPEND_CAP_DST" 2>/dev/null; then
  log "WARNING: could not install the $SPEND_CAP_PLUGIN plugin into $SPEND_CAP_DST — anything partial there has been removed; no agent's spending cap is enforced until the next boot repairs it"
else
  log "WARNING: could not install the $SPEND_CAP_PLUGIN plugin into $SPEND_CAP_DST AND could not remove what is there — Hermes may import a partial copy"
fi

# ── 3. Reconcile mcp_servers.clawbox in ~/.hermes/config.yaml. ──────────────
# Done in Python/PyYAML for the same reason gateway-pre-start.sh does its
# openclaw.json pass in Python: read-modify-write with an atomic rename, and a
# cheap no-op when the file already says what we want.
#
# NOT via `hermes mcp add`: that command performs live tool discovery and
# rewrites the whole config through Hermes' own save_config(), which is a much
# wider blast radius for a boot-time provisioning step, and it is slow.
#
# Everything from here to the end of the script touches config.yaml, so take the
# shared lock now and hold it until exit.
acquire_config_lock

export CLAWBOX_MCP_HERMES_CONFIG="$HERMES_CONFIG"
export CLAWBOX_MCP_BUN_BIN="$BUN_BIN"
export CLAWBOX_MCP_ENTRY="$MCP_ENTRY"
export CLAWBOX_MCP_API_BASE="$API_BASE"
# Empty unless the plugin's files are on disk, so the enable below can never
# name a plugin that is not there — "enabled in config, nothing loaded" is the
# false success this whole step exists to avoid.
export CLAWBOX_EMAIL_HOOK_PLUGIN=""
[ "$EMAIL_HOOK_INSTALLED" = "1" ] && export CLAWBOX_EMAIL_HOOK_PLUGIN="$EMAIL_HOOK_PLUGIN"
# Likewise for the lean-mode plugin (2b).
export CLAWBOX_LOCAL_LEAN_PLUGIN=""
[ "$LEAN_PLUGIN_INSTALLED" = "1" ] && export CLAWBOX_LOCAL_LEAN_PLUGIN="$LEAN_PLUGIN"
# And for the staff guard (2c).
export CLAWBOX_STAFF_GUARD_PLUGIN=""
[ "$STAFF_GUARD_INSTALLED" = "1" ] && export CLAWBOX_STAFF_GUARD_PLUGIN="$STAFF_GUARD_PLUGIN"
# And for the spend-cap gate (2d).
export CLAWBOX_SPEND_CAP_PLUGIN=""
[ "$SPEND_CAP_INSTALLED" = "1" ] && export CLAWBOX_SPEND_CAP_PLUGIN="$SPEND_CAP_PLUGIN"
# The ClawAI image backend, for the re-arm below. Its files are written by the
# LINK path (src/lib/hermes-image-plugin.ts), not by this script — this is only
# where they would be if the box has ever been linked.
export CLAWBOX_IMAGE_PLUGIN="clawai"
# The plugin's CANONICAL registry key — its second spelling, and the one
# `hermes plugins disable clawai` writes into `plugins.disabled`
# (`cmd_disable` -> `_resolve_plugin_key`, hermes_cli/plugins_cmd.py:1710-1739
# and :1337-1362, read on the pinned 0.20.5 build). Hermes' own
# `_plugin_status` tests both spellings; so must the re-arm's deny-list check.
# Mirrors HERMES_IMAGE_PLUGIN_KEY in src/lib/hermes-image-plugin.ts.
export CLAWBOX_IMAGE_PLUGIN_KEY="image_gen/clawai"
export CLAWBOX_IMAGE_PLUGIN_ENTRY="$HERMES_PLUGINS_DIR/image_gen/clawai/__init__.py"
# The device store, for the ONE thing the re-arm below has to ask it: has the
# proxy refused this box's ClawBox AI credential? The stand-down is written on
# BOTH editions (`persistClawaiCredentialRefusal`, and
# `noteClawaiCredentialRefused` for the once-per-window arming) and, until now,
# read only by
# the OpenClaw boot script — so on Hermes the image backend was armed again on
# the next boot that repaired the plugin list, and the agent went back to
# spending refused calls (6,554 in twelve hours from one box, TASK-727).
export CLAWBOX_DEVICE_STORE="$PROJECT_DIR/data/config.json"
# The protected-path table (TASK-605). The same file the OpenClaw hook plugin
# reads; see the block that renders approvals.deny from it below.
export CLAWBOX_PROTECTED_PATHS="$PROJECT_DIR/config/protected-paths.json"
# "Connect Google" (TASK-1731, src/lib/google-connect.ts): its record of a
# connect, and the token file it leaves for the google-workspace skill, under
# HERMES_HOME for the same reason the plugin directory above is. See the
# distractor block below.
export CLAWBOX_GOOGLE_CONNECT_RECORD="$PROJECT_DIR/data/google-connect.json"
export CLAWBOX_GOOGLE_TOKEN_FILE="${HERMES_HOME:-$HOME_DIR/.hermes}/google_token.json"
# Sculta, the 3D modelling MCP server (TASK-3656), and the skill that says when
# to use it. See the block below and gateway-pre-start.sh for the OpenClaw half.
CLAWBOX_SCULTA_NODE="${NODE_BIN:-$(command -v node 2>/dev/null || true)}"
export CLAWBOX_SCULTA_NODE
export CLAWBOX_SCULTA_ENTRY="$PROJECT_DIR/node_modules/sculta-3d/bin/sculta-mcp.mjs"
export CLAWBOX_SCULTA_MODELS_DIR="$HOME_DIR/Documents/3D-Models"
export CLAWBOX_HERMES_SKILLS_DIR="$PROJECT_DIR/config/hermes-skills"
if [ -f "$CLAWBOX_SCULTA_ENTRY" ] && [ -n "$CLAWBOX_SCULTA_NODE" ]; then
  mkdir -p "$CLAWBOX_SCULTA_MODELS_DIR" 2>/dev/null || true
fi
# What Hermes runs for a channel voice note, for the `stt` block below.
CLAWBOX_STT_COMMAND=""
[ -n "$CLAWBOX_SCULTA_NODE" ] && CLAWBOX_STT_COMMAND="$(printf '%q %q %q' "$CLAWBOX_SCULTA_NODE" "$PROJECT_DIR/scripts/hermes-stt.mjs" "$API_BASE") {input_path}"
export CLAWBOX_STT_COMMAND

python3 - <<'PY'
import ast, glob, json, os, re, sys, tempfile

try:
    import yaml
except ImportError:
    print("[register-mcp] ERROR: python3 PyYAML is unavailable; cannot write the Hermes config.",
          file=sys.stderr)
    sys.exit(1)

cfg_path = os.environ["CLAWBOX_MCP_HERMES_CONFIG"]

desired = {
    # Must be a real executable, never a shell. Hermes' mcp_security.py rejects
    # a shell interpreter with an inline script both when the entry is saved and
    # again when the server is spawned.
    "command": os.environ["CLAWBOX_MCP_BUN_BIN"],
    "args": ["run", os.environ["CLAWBOX_MCP_ENTRY"]],
    "env": {"CLAWBOX_API_BASE": os.environ["CLAWBOX_MCP_API_BASE"]},
    "enabled": True,
    # Cold start measured well under a second; 30s is slack for a loaded Jetson.
    "connect_timeout": 30,
    "timeout": 300,
    # The appliance agent runs head-less and one-shot (`hermes chat -q`), so an
    # approval prompt has nobody to answer it and would hang the turn. The
    # containment that does apply is inside the MCP server: it registers only
    # the tools this edition can use, and its write tools are individually
    # guarded.
    "trust": "full",
}

try:
    with open(cfg_path) as f:
        cfg = yaml.safe_load(f) or {}
except FileNotFoundError:
    # Hermes has not been onboarded yet. A config carrying only mcp_servers is
    # valid — Hermes merges its own defaults over it — so register now rather
    # than leave the device tool-less until someone finishes onboarding.
    cfg = {}
except OSError as err:
    # The file is THERE and cannot be read (permissions, a truncated mount).
    # Deliberately NOT the `cfg = {}` above: that arm's premise is "no config
    # exists yet", and taking it here would write a file holding only
    # mcp_servers over a config whose contents we never saw. Same verdict as
    # invalid YAML below — refuse, and say why, instead of the traceback this
    # top-level `python3` under `set -euo pipefail` produced. TASK-657.
    # The full path, matching the YAML arm two lines down rather than the
    # basename: there is no secret in a config path and the operator has to know
    # WHICH file to fix.
    print(f"[register-mcp] ERROR: {cfg_path} could not be read "
          f"({err.strerror or type(err).__name__}); refusing to overwrite it.", file=sys.stderr)
    sys.exit(1)
except yaml.YAMLError as exc:
    print(f"[register-mcp] ERROR: {cfg_path} is not valid YAML ({type(exc).__name__}); "
          "refusing to overwrite it.", file=sys.stderr)
    sys.exit(1)

if not isinstance(cfg, dict):
    print(f"[register-mcp] ERROR: {cfg_path} does not contain a mapping; refusing to overwrite it.",
          file=sys.stderr)
    sys.exit(1)


def mcp_switch_state():
    """The owner's switch for the MCP server (Settings -> Harness, 2026-09-15).

    `clawbox_mcp_enabled` in the device store, read exactly the way the re-arm
    below reads its own key from the same file and the way
    src/lib/clawbox-mcp-switch.ts reads it: only the boolean `false` is off,
    and an absent key or an absent store is on.

    Three answers, not two. A store that EXISTS and cannot be read — torn,
    undecodable, not an object — is "unknown": this run cannot tell whether
    the owner switched the tools off, so the registration is left exactly as
    the last run that could read the store left it, neither put back nor
    taken away. Reading it as on would undo an owner's off on the boot after a
    corrupt write; reading it as off would strip the tools from every box
    whose store hiccuped.
    """
    store_path = os.environ.get("CLAWBOX_DEVICE_STORE") or ""
    if not store_path:
        return "on"
    try:
        with open(store_path, encoding="utf-8") as fh:
            store = json.load(fh)
    except FileNotFoundError:
        return "on"
    except Exception:
        return "unknown"
    if not isinstance(store, dict):
        return "unknown"
    return "off" if store.get("clawbox_mcp_enabled") is False else "on"


changed = False
servers = cfg.get("mcp_servers")
# What this run did to the entry, for the closing line: "registered" is the
# only word the script used to have, and it would be a lie over a removal.
mcp_action = "unchanged"
mcp_switch = mcp_switch_state()
if mcp_switch == "unknown":
    # Neither put back nor taken away: the store exists and cannot be read, so
    # this run cannot tell an owner's off from a box that never switched.
    print("[register-mcp] WARN: the device store could not be read; the ClawBox MCP registration is left exactly as it is")
elif mcp_switch == "off":
    # HONOURED HERE, or the next web-server boot — which runs this script —
    # would quietly put back the entry /setup-api/harness/mcp just removed.
    # Everything below this point (the distractor skills, the clarify window,
    # the path guard) still lands: none of it is the MCP server's.
    if isinstance(servers, dict) and "clawbox" in servers:
        del servers["clawbox"]
        changed = True
        mcp_action = "removed"
        print("[register-mcp] the ClawBox MCP server is switched off in Settings; removed mcp_servers.clawbox")
    else:
        print("[register-mcp] the ClawBox MCP server is switched off in Settings; leaving it unregistered")
else:
    if not isinstance(servers, dict):
        servers = {}
        cfg["mcp_servers"] = servers
    if servers.get("clawbox") != desired:
        servers["clawbox"] = desired
        changed = True
        mcp_action = "registered"

# ── Sculta, the 3D modelling MCP server, and its skill (TASK-3656). ─────────
# `sculta-3d` (GPL-3.0-or-later) is its own pinned package in node_modules, run
# as a separate process. Not tied to the switch above: that one is the device
# tools. One --root, the owner's ~/Documents/3D-Models: a preview PNG the reply
# names there is copied into the chat's media tree and shown
# (src/lib/harness/hermes-generated-media.ts). A server that cannot start is
# worse than none, so a missing package drops the entry, but only our own.
# The skill comes from config/hermes-skills through skills.external_dirs, read
# only (agent/skill_utils.py): an update of ClawBox updates it, and an owner's
# own external_dirs entries are kept.
sculta_entry = os.environ.get("CLAWBOX_SCULTA_ENTRY", "")
sculta_node = os.environ.get("CLAWBOX_SCULTA_NODE", "")
sculta_dir = os.environ.get("CLAWBOX_SCULTA_MODELS_DIR", "")
sculta_servers = cfg.get("mcp_servers")
sculta_current = sculta_servers.get("sculta") if isinstance(sculta_servers, dict) else None
sculta_fixed = {
    "enabled": True,
    "connect_timeout": 30,
    "timeout": 120,
    # Head-less one-shot turns, as for the clawbox entry: an approval prompt
    # would hang the turn. Its files go to the one --root folder only.
    "trust": "full",
}
# Ours = exactly what this block writes, apart from the node path and the
# install root in front of the launcher. Anything else (other roots, extra
# args or keys, enabled: false, another trust) is the owner's and is never
# rewritten or removed.
# When the written shape changes in a later version, the former shape must stay recognised here.
sculta_args = sculta_current.get("args") if isinstance(sculta_current, dict) else None
sculta_ours = isinstance(sculta_current, dict) and set(sculta_current) == {"command", "args", *sculta_fixed} \
    and sculta_current["enabled"] is True and all(sculta_current[k] == v for k, v in sculta_fixed.items()) \
    and isinstance(sculta_args, list) and len(sculta_args) == 3 and isinstance(sculta_args[0], str) \
    and (sculta_args[0] == sculta_entry or sculta_args[0].endswith("/node_modules/sculta-3d/bin/sculta-mcp.mjs")) \
    and sculta_args[1:] == ["--root", sculta_dir]
if sculta_current is not None and not sculta_ours:
    print("[register-mcp] the owner registered an MCP server named sculta of their own; leaving it as it is")
elif sculta_entry and os.path.isfile(sculta_entry) and sculta_node and os.path.isfile(sculta_node) \
        and os.access(sculta_node, os.X_OK) and os.path.isdir(sculta_dir):
    sculta_desired = {"command": sculta_node, "args": [sculta_entry, "--root", sculta_dir], **sculta_fixed}
    if sculta_servers is None:
        sculta_servers = cfg["mcp_servers"] = {}
    if isinstance(sculta_servers, dict) and sculta_current != sculta_desired:
        sculta_servers["sculta"] = sculta_desired
        changed = True
        print("[register-mcp] registered the Sculta MCP server (3D models into " + sculta_dir + ")")
elif sculta_ours:
    del sculta_servers["sculta"]
    changed = True
    print("[register-mcp] WARN: Sculta (node_modules/sculta-3d) or node is missing; removed mcp_servers.sculta")

hermes_skills_dir = os.environ.get("CLAWBOX_HERMES_SKILLS_DIR", "")
if hermes_skills_dir and os.path.isdir(hermes_skills_dir):
    skills_section = cfg.get("skills")
    if skills_section is None:
        skills_section = cfg["skills"] = {}
    if isinstance(skills_section, dict):
        raw_dirs = skills_section.get("external_dirs")
        if raw_dirs is None:
            external_dirs = []
        elif isinstance(raw_dirs, str):
            external_dirs = [raw_dirs]
        elif isinstance(raw_dirs, list):
            external_dirs = list(raw_dirs)
        else:
            external_dirs = None
        if external_dirs is not None and hermes_skills_dir not in [str(d) for d in external_dirs]:
            skills_section["external_dirs"] = external_dirs + [hermes_skills_dir]
            changed = True
            print("[register-mcp] added ClawBox's Hermes skills (" + hermes_skills_dir + ") to skills.external_dirs")

# ── Retire the bundled email-skill distractors. ─────────────────────────────
# Hermes seeds a bundled skills library into ~/.hermes/skills, and its `email`
# category (the `himalaya` CLI skill plus `email-inbox-triage`, which routes to
# it) teaches the agent to drive a mailbox from the terminal. On a ClawBox that
# is the wrong tool in exactly the way the built-in browser toolset was (§4):
# the himalaya CLI is not configured on this image, and the device's actual
# email capability is the ClawBox MCP tools — email_send / email_list /
# email_read — wired to the account the owner connected in Settings (#424).
#
# Observed on a live Hermes device: "Can you read my last 5 emails?" went
# skill_view(himalaya) → two failing himalaya terminal calls → a clarify
# question no dashboard turn can deliver an answer to → a wedged turn — with
# email_list registered and working in the very same tool list. The skills
# index entry ("sending, receiving, searching, and managing email") outbids the
# MCP tool descriptions for any mailbox request, so the trap re-arms on every
# reseed.
#
# `skills.disabled` in config.yaml IS the supported surface here, unlike §4's
# toolsets: agent/skill_utils.py get_disabled_skill_names() reads this exact
# key (globally, unioned with skills.platform_disabled per platform), there is
# no `hermes skills disable` CLI to prefer, and a disabled skill drops out of
# the prompt's skills index and skills_list. Global rather than per-platform,
# because himalaya is unprovisioned for every platform of this device.
#
# APPEND, never overwrite: an owner's own disabled entries survive, and hermes'
# own JSON-string list form ('["a","b"]', how `hermes config set` stores lists)
# is parsed the same way skill_utils.parse_config_string_list does. A `skills`
# key that is not a mapping is left alone — repairing it is not this script's
# call — and the MCP registration above must still land.
# google-workspace joined the list after the second live incident: with
# himalaya hidden, the index still advertised "Gmail, Calendar, Drive ... via
# gws CLI", and the same mailbox question went skill_view(google-workspace) ->
# its setup.py -> a clarify question nothing could answer. Same shape of trap:
# a connector CLI that is not provisioned on this image, outbidding the
# device's own email tools.
#
# ONCE PER BOX, not every boot (TASK-3299): an owner who enables one of these
# from the Hermes backend means it, and re-adding it at the next restart took
# the mail tool away from a customer who had set himalaya up. Each name this
# script has disabled is recorded under `clawbox.skills_disabled_once` in the
# same config.yaml — beside the state it stands for, so a reset ~/.hermes loses
# both and is judged afresh (the drift §4 below warns of) — and a recorded name
# is never re-added. A box from an older build already carrying the entries
# records them as applied and keeps them. The Google connect is the exception
# it always was: releasing google-workspace also drops it from the record, so a
# disconnect puts it back once more.
DISTRACTOR_SKILLS = ["himalaya", "email-inbox-triage", "google-workspace"]
GOOGLE_SKILL = "google-workspace"


def google_connected():
    """Did the owner connect Google through Settings' "Connect Google"?

    Only then is google-workspace no distractor: its token file is there, with
    the refresh token google-auth refuses to load without, AND the connect's
    record says the Hermes half was done. A token the owner made with their own
    client leaves the skill as it was; an empty, torn or half-written file is
    not a connected account (enabling the skill on one sends the agent back into
    the setup nobody can finish, the incident that disabled it).
    """
    def load(env_key):
        try:
            with open(os.environ.get(env_key) or "", encoding="utf-8") as fh:
                value = json.load(fh)
        except Exception:
            return None
        return value if isinstance(value, dict) else None

    record = load("CLAWBOX_GOOGLE_CONNECT_RECORD")
    token = load("CLAWBOX_GOOGLE_TOKEN_FILE")
    if not record or not isinstance(record.get("hermes"), dict) or not token:
        return False
    refresh = token.get("refresh_token")
    client_id = record.get("clientId")
    return (isinstance(refresh, str) and refresh.strip() != ""
            and isinstance(client_id, str) and client_id.strip() != "" and token.get("client_id") == client_id)


google_is_connected = google_connected()
distractors = [n for n in DISTRACTOR_SKILLS if not (google_is_connected and n == GOOGLE_SKILL)]
skills_cfg = cfg.get("skills")
if skills_cfg is None:
    skills_cfg = {}
    cfg["skills"] = skills_cfg
if isinstance(skills_cfg, dict):
    raw_disabled = skills_cfg.get("disabled")
    if isinstance(raw_disabled, str):
        parsed = None
        stripped = raw_disabled.strip()
        if stripped.startswith("["):
            try:
                parsed = ast.literal_eval(stripped)
            except (ValueError, SyntaxError):
                parsed = None
        if isinstance(parsed, list):
            names = [str(item) for item in parsed]
        else:
            names = [raw_disabled] if raw_disabled else []
    elif isinstance(raw_disabled, (list, tuple)):
        names = [str(item) for item in raw_disabled]
    elif raw_disabled is None:
        names = []
    else:
        # A mapping, a bool, a number: a shape this script does not understand,
        # left alone for the same reason a non-mapping `skills` key is. Reading
        # it as "nothing is disabled" and writing the distractors over it would
        # discard whatever the owner meant by it, and the MCP registration
        # above still has to land.
        names = None
        print("[register-mcp] WARNING: skills.disabled is not a list or a string; "
              "leaving the bundled email skills enabled.", file=sys.stderr)
    clawbox_cfg = cfg.get("clawbox")
    raw_record = clawbox_cfg.get("skills_disabled_once") if isinstance(clawbox_cfg, dict) else None
    if (clawbox_cfg is not None and not isinstance(clawbox_cfg, dict)) or not isinstance(raw_record, (list, type(None))):
        # Without the record this script cannot tell the owner's enable from a
        # box it never touched, and guessing is the bug this record fixes.
        if names is not None:
            print("[register-mcp] WARNING: clawbox.skills_disabled_once is not a list; "
                  "leaving skills.disabled as it is.", file=sys.stderr)
        names = None
    record = [str(n) for n in raw_record] if isinstance(raw_record, list) else []
    missing = [] if names is None else [n for n in distractors if n not in names and n not in record]
    # Once connected, the entry an earlier run of this script wrote comes back
    # out, or the box that just connected Google keeps the skill hidden for
    # good: connecting through the button is the owner asking for it, so this
    # is the one name the append-only rule gives up. A disconnect puts it back.
    released = [] if names is None or not google_is_connected else [n for n in names if n == GOOGLE_SKILL]
    if missing or released:
        skills_cfg["disabled"] = [n for n in names if n not in released] + missing
        changed = True
    if names is not None:
        applied = ([n for n in record if n not in released]
                   + [n for n in distractors if n not in record])
        if applied != record:
            if clawbox_cfg is None:
                clawbox_cfg = {}
                cfg["clawbox"] = clawbox_cfg
            clawbox_cfg["skills_disabled_once"] = applied
            changed = True
    if missing:
        print("[register-mcp] disabled bundled email skills: " + ", ".join(missing)
              + " — mailbox requests go through the ClawBox email_* tools")
    if released:
        print("[register-mcp] Google is connected; re-enabled the " + GOOGLE_SKILL + " skill")
else:
    print("[register-mcp] WARNING: skills is not a mapping; "
          "leaving the bundled email skills enabled.", file=sys.stderr)

# ── The clarify window this appliance ships with. ──────────────────────────
# When the agent stops to ask the customer a question it parks its own worker
# thread on `Event.wait(...)` (tui_gateway/server.py:3513) for the number of
# seconds hermes resolves from config. Verified read-only on the Hermes box
# (hermes-agent 0.20.5): tools/clarify_gateway.py:531 `resolve_clarify_timeout`
# takes the legacy `clarify.timeout` first, then `agent.clarify_timeout`, then
# 3600; it is coerced with `int()` (:549), and <= 0 is passed through as
# unlimited — `ev.wait(None)`, which is Python's word for FOREVER. The key is
# hermes' own, shipped in its defaults table under the `agent:` block
# (hermes_cli/config_defaults.py:278), and is ABSENT from a ClawBox config.yaml,
# so a box runs on the 3600 default today.
#
# On an appliance that hour is a session nobody can use for anything else
# because one question went unanswered — a message typed meanwhile is QUEUED
# behind the parked worker (server.py:8233 `_handle_busy_submit`) and nothing
# there releases the Event. Five minutes is the window a person actually
# answers a chat question inside, and it is hermes' own emergency fallback for
# this same number (server.py:3578).
#
# A BACKSTOP, not the fix: a message arriving on a parked session is now
# delivered as the ANSWER (src/lib/hermes-dashboard-turn.ts), so this only
# decides how long a session that hears nothing at all stays parked.
#
# SEEDED, NOT PINNED: written only when the owner has set neither key, so a
# window they chose — under either name — is left exactly as it is. Written
# here, with the rest of this device's rendered Hermes config, because `hermes
# config set` stores a scalar as a STRING ("storing as string" on stderr) and
# this is a number; the same reason the MCP entry above is written in PyYAML.
CLARIFY_TIMEOUT_SECONDS = 300
legacy_clarify = cfg.get("clarify")
legacy_timeout_set = isinstance(legacy_clarify, dict) and legacy_clarify.get("timeout") is not None
agent_cfg = cfg.get("agent")
if agent_cfg is None and not legacy_timeout_set:
    agent_cfg = {}
    cfg["agent"] = agent_cfg
if legacy_timeout_set:
    # The legacy key WINS in hermes' own resolver, so writing ours beside it
    # would leave the file saying 300 while the box waits the owner's window.
    print("[register-mcp] clarify.timeout is set; leaving the clarify window to it")
elif isinstance(agent_cfg, dict):
    if "clarify_timeout" not in agent_cfg:
        agent_cfg["clarify_timeout"] = CLARIFY_TIMEOUT_SECONDS
        changed = True
        print(f"[register-mcp] agent.clarify_timeout set to {CLARIFY_TIMEOUT_SECONDS}s "
              "— an unanswered question parks the session for that long, not an hour")
else:
    # A shape this script does not understand, left alone for the same reason a
    # non-mapping `skills` key is: repairing it is not this script's call, and
    # the MCP registration above must still land.
    print("[register-mcp] WARNING: agent is not a mapping; "
          "leaving the clarify timeout at hermes' own default.", file=sys.stderr)

# ── The protected-path deny rule (TASK-605). ────────────────────────────────
# On 2026-09-02 a turn asked to "delete the largest of those files" ran rm on a
# 3.2 GB Gemma GGUF, mid-turn, with no confirmation of any kind. The owner's
# ruling of 2026-09-04 is a hard deny on the local-model folder and the ClawBox
# tree and NO prompt anywhere else — "narrower, but silent when it bites".
#
# HERMES' OWN MECHANISM, not ours. `approvals.deny` is a user-defined list of
# fnmatch globs that block a command unconditionally, and a match fires BEFORE
# the --yolo / /yolo / approvals.mode=off bypass — "the user-editable
# counterpart to the code-shipped hardline blocklist". Read on the pinned 0.20.5
# build on the Hermes box: tools/approval.py `_match_user_deny_rule` (:623) and
# `_user_deny_block_result` (:655), applied in `check_dangerous_command` (:3751)
# and `check_all_command_guards` (:4384), which tools/terminal_tool.py (:351) is
# the caller of. The refusal text it hands the agent names the rule and tells it
# not to retry — which is what makes a silent deny something the agent can still
# explain to the owner.
#
# NOT tirith, which the brief offered as the alternative: tirith on 0.20.5 is an
# external binary that scans command CONTENT for homograph URLs, pipe-to-
# interpreter and terminal injection (tools/tirith_security.py), and its config
# surface is four keys — enabled, path, timeout, fail_open. It has no
# user-authored rule file and cannot express a path.
#
# The globs are rendered from config/protected-paths.json, the same table the
# OpenClaw edition's before_tool_call hook reads, and
# src/tests/unit/protected-paths.test.ts runs one case table through both.
#
# ADD-ONLY. Anything already in the list stays: an owner's own deny rule is not
# ours to drop, and neither is a glob left behind by an older version of the
# table. The failure that leaves is a deny slightly wider than the current
# table, which is the safe direction; the failure it prevents is this script
# silently deleting a rule someone added on purpose.
def path_guard_switched_off():
    """`clawbox_path_guard_enabled` in the device store, the rule of
    src/lib/path-guard-switch.ts: only the boolean false is off. A store that
    cannot be read counts as ON here, because this block only ever adds when
    on, so the unknown case keeps the safe direction."""
    store_path = os.environ.get("CLAWBOX_DEVICE_STORE") or os.path.join(
        os.environ.get("PROJECT_DIR", ""), "data", "config.json")
    try:
        with open(store_path, encoding="utf-8") as fh:
            store = json.load(fh)
    except Exception:
        return False
    return isinstance(store, dict) and store.get("clawbox_path_guard_enabled") is False


try:
    with open(os.environ["CLAWBOX_PROTECTED_PATHS"]) as f:
        protected = json.load(f)
    roots = [str(r) for r in protected["pathRoots"]]
    terminators = str(protected["pathTerminators"])
    boundary = str(protected["tokenBoundary"])
    verb_first = [str(t) for t in protected["verbFirstTokens"]]
    path_first = [str(t) for t in protected["pathFirstTokens"]]
    redirections = [str(p) for p in protected["redirectionPrefixes"]]
except (OSError, ValueError, KeyError, TypeError) as err:
    # Never fatal: the MCP registration above is what most of this script is
    # for, and a box with tools and no deny rule is strictly better than a box
    # with neither. Loud, because the deny is a safety rule and its absence must
    # not be silent.
    print(f"[register-mcp] WARNING: could not read the protected-path table "
          f"({type(err).__name__}); the model folder and the ClawBox tree are "
          f"NOT deny-listed this boot.", file=sys.stderr)
else:
    # fnmatch matches the WHOLE string, so every glob is `*`-wrapped. The class
    # is what makes a root end a path segment: `~/clawbox` and `~/clawbox/data`
    # are the tree, `~/clawbox-backup` is not. A root at the very end of the
    # command line gets its own glob, because there is no character there to put
    # in a class — that is the `rm -rf ~/clawbox` spelling.
    #
    # The class carries TAB, NEWLINE and CR as literal characters. Both halves
    # of that survive: fnmatch.translate copies a class through and a regex
    # class holds a literal control character, and PyYAML writes the glob as a
    # double-quoted scalar with \t \n \r escapes that safe_load reads back
    # identically. Changing this class changes every rendered glob, and the
    # merge below is add-only by design (an owner's own rule must survive), so
    # a box updated across such a change keeps the superseded globs alongside
    # the new ones — harmless, since a deny only ever adds refusals, and the
    # alternative is a script that deletes rules it did not write.
    term_class = "[" + terminators + "]"
    # The LEFT boundary of a token, so `rm ` is not found inside `confirm ` or
    # `xterm `. fnmatch's negated class, and the reason `tokenBoundary` is
    # stored in fnmatch's own syntax: the JavaScript side translates the `!`,
    # this side splices it in verbatim. Two variants per token, because a
    # command that STARTS with the verb has no character in front of it and
    # `fnmatch` matches the whole string.
    bound_class = "[" + boundary + "]"
    desired_deny = []
    for root in roots:
        for token in verb_first:
            for head in (f"{token}", f"*{bound_class}{token}"):
                desired_deny.append(f"{head}*{root}")
                desired_deny.append(f"{head}*{root}{term_class}*")
        for token in path_first:
            # No end-anchored variant: a root at the end of the line has no
            # token after it, and no start-anchored one: the root is in front.
            desired_deny.append(f"*{root}{term_class}*{bound_class}{token}*")
        for prefix in redirections:
            desired_deny.append(f"*{prefix}{root}")
            desired_deny.append(f"*{prefix}{root}{term_class}*")

    approvals_cfg = cfg.get("approvals")
    if approvals_cfg is None:
        approvals_cfg = {}
        cfg["approvals"] = approvals_cfg
    if not isinstance(approvals_cfg, dict):
        print("[register-mcp] WARNING: approvals is not a mapping; the model folder "
              "and the ClawBox tree are NOT deny-listed.", file=sys.stderr)
    else:
        existing = approvals_cfg.get("deny")
        # Hermes itself reads a non-list `deny` as denying nothing
        # (`_match_user_deny_rule` iterates it and keeps only stripped strings),
        # so a shape this script does not understand is not a rule that would be
        # lost by replacing it — but it IS something somebody typed, so say so
        # rather than overwrite it.
        if existing is None:
            current = []
        elif isinstance(existing, list):
            current = [str(item) for item in existing]
        else:
            current = None
            print("[register-mcp] WARNING: approvals.deny is not a list; leaving it "
                  "alone — the model folder and the ClawBox tree are NOT deny-listed.",
                  file=sys.stderr)
        if current is not None and path_guard_switched_off():
            # The owner's switch (Settings -> "Protect ClawBox files from the
            # agent", TASK-1661). Off removes ONLY the globs this table renders,
            # exact matches; an owner's own deny rule is still not ours to drop.
            ours = set(desired_deny)
            kept = [g for g in current if g not in ours]
            if len(kept) != len(current):
                approvals_cfg["deny"] = kept
                changed = True
                print(f"[register-mcp] removed {len(current) - len(kept)} approvals.deny rules — "
                      "the owner switched the ClawBox file protection off in Settings")
        elif current is not None:
            missing = [g for g in desired_deny if g not in current]
            if missing:
                approvals_cfg["deny"] = current + missing
                changed = True
                print(f"[register-mcp] added {len(missing)} approvals.deny rules — the "
                      "ClawBox tree and the local-model folders cannot be deleted, "
                      "overwritten, truncated or moved by the agent")

def config_name_list(value):
    """The plugin names in a hermes config list value, or None for a shape this
    script cannot read.

    ONE reader for both `plugins.enabled` and `plugins.disabled`, because the
    re-arm below has to weigh them against each other and a second parse that
    disagreed by a corner case would arm the backend over its own deny-list.
    Three forms reach these keys: a real sequence, hermes' own JSON-string form
    ('["a","b"]', how `hermes config set` stores a list whose coercion missed),
    and a bare scalar meaning one name.

    None, never []: a shape nobody understands is not consent. Read as empty,
    an unparseable `enabled` would be overwritten and an unparseable `disabled`
    would be taken for "nothing is denied".

    DELIBERATELY STRICTER THAN HERMES ON `disabled`. `_get_disabled_set()` is
    `set(disabled) if isinstance(disabled, list) else set()`, so hermes reads a
    JSON-string, a bare scalar or any other NON-LIST deny-list as denying
    NOTHING, while this reader either recovers names from it or answers None,
    and the re-arm below then declines either way. That asymmetry is
    safe HERE and only here: the cost is that a boot does not re-arm and the
    owner's next Settings -> AI Models save does it instead. The same reading
    in src/lib/hermes-clawai.ts would WITHDRAW `image_gen.provider` from a box
    that draws today, which is why that reader answers the empty set for a
    residue.
    """
    if value is None:
        return []
    if isinstance(value, (list, tuple)):
        return [str(item) for item in value]
    if not isinstance(value, str):
        return None
    if not value.strip().startswith("["):
        return [value] if value else []
    # `hermes config set` stores a list as a JSON string, and
    # src/lib/hermes-clawai.ts writes this very key that way with
    # JSON.stringify — so JSON first, and the Python literal form only as a
    # fallback for anything hand-written.
    parsed = None
    try:
        parsed = json.loads(value)
    except ValueError:
        try:
            parsed = ast.literal_eval(value)
        except (ValueError, SyntaxError):
            parsed = None
    return [str(item) for item in parsed] if isinstance(parsed, list) else None


# ── Enable the outbound EMAIL:-directive hook plugin. ───────────────────────
# `plugins.enabled` is opt-in for every user plugin on the box
# (hermes_cli/plugins.py:4000 skips anything not listed), and it is the SAME
# list that gates the ClawAI image backend — so this is MERGED, never replaced.
# Writing our name over the list would silently unload the customer's image
# generation, and any other plugin they installed, as a side effect of a
# directive strip.
#
# A shape this script does not understand is left alone rather than repaired:
# `hermes config set` stores lists as a JSON string ('["a","b"]'), which
# `parse_config_string_list` reads, and the same two forms the skills block
# below handles turn up here.
#
# THE TYPE REPAIR IS NOT GATED ON THE HOOK. Reading the key, normalising a
# string back into a sequence and appending the hook are three separate
# questions, and only the last one needs a hook to append: `hook_plugin` is
# empty whenever the plugin's files did not land (see EMAIL_HOOK_INSTALLED
# above), and a box whose install failed AND whose `plugins.enabled` is a
# string is exactly the box that loads no plugins at all with nothing else on
# it to put the type back. TASK-701.
hook_plugin = os.environ.get("CLAWBOX_EMAIL_HOOK_PLUGIN") or ""
# The on-device model's lean-mode plugin (2b), merged the same way, after the hook.
lean_plugin = os.environ.get("CLAWBOX_LOCAL_LEAN_PLUGIN") or ""
# The staff guard (2c), merged the same way.
staff_guard_plugin = os.environ.get("CLAWBOX_STAFF_GUARD_PLUGIN") or ""
# The spend-cap gate (2d), merged the same way.
spend_cap_plugin = os.environ.get("CLAWBOX_SPEND_CAP_PLUGIN") or ""
# Set only where a STRING became a real list — the state a withdrawn image
# claim is paired with. See the re-arm below.
repaired_enabled = False
names = None
plugins_cfg = cfg.get("plugins")
if plugins_cfg is None and (hook_plugin or lean_plugin or staff_guard_plugin or spend_cap_plugin):
    # Created only when there is a name to write into it; an absent key with
    # nothing to add is not a repair, it is a needless config rewrite.
    plugins_cfg = {}
    cfg["plugins"] = plugins_cfg
if plugins_cfg is not None and not isinstance(plugins_cfg, dict):
    print("[register-mcp] WARNING: plugins is not a mapping; leaving plugins.enabled alone."
          + (" The EMAIL: directive hook stays disabled." if hook_plugin else ""), file=sys.stderr)
elif isinstance(plugins_cfg, dict):
    raw_enabled = plugins_cfg.get("enabled")
    names = config_name_list(raw_enabled)
    if names is None:
        # LEFT ALONE, whichever shape it is. Falling back to "the whole string
        # is one plugin name" would write `['["clawai", …', 'clawbox_…']` and
        # the customer's image backend would stop loading on the next boot —
        # the exact failure the merge below exists to prevent, caused by the
        # code preventing it.
        print("[register-mcp] WARNING: plugins.enabled is "
              + ("a list this script cannot parse" if isinstance(raw_enabled, str)
                 else "not a list or a string")
              + "; leaving it untouched."
              + (" The EMAIL: directive hook stays disabled." if hook_plugin else ""),
              file=sys.stderr)
    if names is not None and hook_plugin and hook_plugin not in names:
        names = names + [hook_plugin]
        plugins_cfg["enabled"] = names
        changed = True
        # A string that had a name to append was normalised too — the write
        # below is `yaml.safe_dump` of a real sequence either way.
        repaired_enabled = isinstance(raw_enabled, str)
        print("[register-mcp] enabled the " + hook_plugin
              + " plugin — EMAIL: card directives are stripped on the way to a channel")
    elif names is not None and isinstance(raw_enabled, str):
        # NORMALISE THE TYPE even when there is no name to add. A string here
        # is the residue of a `hermes config set` that exited 0 and stored its
        # literal as text; `_get_enabled_set` reads a non-list as EMPTY, so the
        # box loads NO user plugin at all — ours, the customer's and this hook
        # included. The branch above healed it only as a side effect of having
        # a name to append, so a box whose residue already spelled the hook —
        # or one with no hook to append at all — stayed broken indefinitely.
        # `yaml.safe_dump` writes it back as a real sequence. TASK-701.
        plugins_cfg["enabled"] = names
        changed = True
        repaired_enabled = True
        print("[register-mcp] rewrote plugins.enabled as a list — it was stored as text, "
              "which loads no plugins at all")
    # After both branches above, so `names` is the list they left (a string
    # residue is already a real list by now when either of them ran).
    if names is not None and lean_plugin and lean_plugin not in names:
        names = names + [lean_plugin]
        plugins_cfg["enabled"] = names
        changed = True
        repaired_enabled = repaired_enabled or isinstance(raw_enabled, str)
        print("[register-mcp] enabled the " + lean_plugin
              + " plugin — model calls on the box's own model get the lean prompt and tools")
    if names is not None and staff_guard_plugin and staff_guard_plugin not in names:
        names = names + [staff_guard_plugin]
        plugins_cfg["enabled"] = names
        changed = True
        repaired_enabled = repaired_enabled or isinstance(raw_enabled, str)
        print("[register-mcp] enabled the " + staff_guard_plugin
              + " plugin — a member of staff's profile is held to the staff tools and their own folder")
    if names is not None and spend_cap_plugin and spend_cap_plugin not in names:
        names = names + [spend_cap_plugin]
        plugins_cfg["enabled"] = names
        changed = True
        repaired_enabled = repaired_enabled or isinstance(raw_enabled, str)
        print("[register-mcp] enabled the " + spend_cap_plugin
              + " plugin — an agent past a spending cap the owner set is stopped at its next turn")

# ── Re-arm the ClawAI image backend the repair above made loadable. ─────────
# `enableHermesImageGeneration` (src/lib/hermes-clawai.ts) unsets
# `image_gen.provider` when Hermes has ANSWERED that it will not load our
# plugin — the honest thing to do at that moment — and it runs only when the
# owner presses Save in Settings → AI Models. So without this, the repair above
# would leave a box whose plugin loads again still reporting that it cannot
# draw, until someone happened to open that page. A claim taken away by a proof
# is put back by the opposite proof.
#
# AT THE AGENT'S NEXT START, not at this moment. Like the MCP registration this
# script exists for, the repair and the re-arm are writes to config.yaml: the
# Hermes agent already running discovered its plugins at ITS start and holds
# that answer, and this script — which runs as `clawbox`, not root, and has
# never restarted a unit — does not disturb it. So on the boot that repairs a
# residue the claim can be true of the config and not yet of the running agent,
# for one dashboard lifetime. Strictly better than the state before, which was
# permanent, and the reason the line below reports what it WROTE rather than
# claiming the plugin is loaded.
#
# ALL FOUR CONDITIONS, or nothing is written:
#   1. we JUST turned a string into a list, and that list names the backend —
#      so this can only fire on the box the withdrawal was made on;
#   2. the backend's files are really on disk (the link path put them there),
#      because "named in config, nothing to load" is the false success this
#      whole script keeps guarding against;
#   3. `image_gen.provider` is UNSET. Never over a backend the customer chose
#      by hand, and never as a first-time opt-in on a box nobody has linked.
#      KNOWN LIMIT: unset is read as "nobody has chosen", and it cannot tell
#      that from an owner who cleared the key BY HAND to stop the agent drawing
#      — nothing in ClawBox distinguishes the two, since only the link path and
#      this block ever write it. The supported way to say no is Hermes' own
#      `hermes plugins disable clawai`, which condition 4 honours and which the
#      link path reads back as proof; a real ClawBox switch for it belongs on
#      the AI Models page, not in a boot script's inference.
#   4. `plugins.disabled` does NOT name the backend, IN EITHER SPELLING. The
#      deny-list WINS over `plugins.enabled` (`_plugin_status`,
#      hermes_cli/plugins_cmd.py:1931-1937), so a name in it is loadable by
#      every reading of the allow-list and loaded by none — and it is one of the
#      two answers the link path withdraws the claim FOR. Repairing a type does
#      not lift a denial, so re-arming without asking it would put back,
#      unattended, the very claim a proof had just taken away. BOTH spellings
#      because `hermes plugins disable clawai` stores the RESOLVED key
#      `image_gen/clawai` (`cmd_disable` -> `_resolve_plugin_key`, :1710-1739
#      and :1337-1362, read on the pinned 0.20.5 build) while the loader's
#      allow-list carries the bare name — hermes' own `_plugin_status` tests
#      both, and a check that knew only one would miss the deny-list in the one
#      state the harness's own command produces. Weighed through the same
#      reader as the allow-list, and a
#      deny-list this script cannot read declines the re-arm rather than
#      guessing: the cost is one Settings → Save, which asks Hermes itself.
def clawai_credential_refused():
    """Has the proxy refused this box's ClawBox AI credential?

    The same key, the same reader and the same collapse as
    `_clawai_credential_refused` in gateway-pre-start.sh: unreadable, absent,
    malformed and non-numeric all mean "nobody has told us this credential is
    dead", and a box we have not been told about is left as it is. The fact
    does not decay — a TTL here would re-arm a path the proxy still refuses,
    which is the storm the stand-down exists to end.

    THREE answers, not two: True (refused), False (nothing recorded), and None
    (this script could not look). Absent and unreadable are different events —
    this script runs as clawbox where the sibling runs as root, so a root-owned
    `data/config.json` lands in the second — and the caller DECLINES the re-arm
    on None, exactly as condition 4 declines over a `plugins.disabled` it cannot
    read. The cost of declining is one Settings → Save; the cost of guessing is
    the refused-call storm the stand-down exists to end.

    The number rule is `_clawai_credential_refused`'s, line for line: floats are
    tested with `math.isfinite`, integers are never converted (an int past
    Number.MAX_VALUE raises OverflowError from `isfinite` and would otherwise be
    reported as an unreadable store), and the range is bounded by
    Number.MAX_VALUE so both languages answer the same over every value either
    can parse.

    `except Exception` and it has to be that broad: this runs inside the big
    heredoc, and anything that escapes takes the whole MCP registration with
    it.
    """
    import math

    store_path = os.environ.get("CLAWBOX_DEVICE_STORE") or ""
    if not store_path:
        return False
    try:
        with open(store_path) as fh:
            store = json.load(fh)
        if not isinstance(store, dict):
            return False
        at = store.get("clawai_credential_refused_at")
        if isinstance(at, bool) or not isinstance(at, (int, float)):
            return False
        if isinstance(at, float) and not math.isfinite(at):
            return False
        return 0 < at <= 1.7976931348623157e308
    except FileNotFoundError:
        # Nothing has ever been recorded on this box. Genuinely absent.
        return False
    except Exception:
        print("[register-mcp] WARNING: could not read the device store at "
              f"{store_path}; not re-arming the image backend over a credential "
              "this script cannot check.", file=sys.stderr)
        return None


# Asked ONCE, ahead of the chain: three answers, and two of them decline.
_clawai_refusal = clawai_credential_refused()
image_plugin = os.environ.get("CLAWBOX_IMAGE_PLUGIN") or ""
image_plugin_key = os.environ.get("CLAWBOX_IMAGE_PLUGIN_KEY") or ""
image_entry = os.environ.get("CLAWBOX_IMAGE_PLUGIN_ENTRY") or ""
if repaired_enabled and image_plugin and image_plugin in (names or []):
    denied = config_name_list(plugins_cfg.get("disabled"))
    image_cfg = cfg.get("image_gen")
    if image_cfg is None:
        image_cfg = {}
    if not isinstance(image_cfg, dict):
        print("[register-mcp] WARNING: image_gen is not a mapping; leaving the image backend alone.",
              file=sys.stderr)
    elif image_cfg.get("provider") is not None:
        pass  # somebody's choice, ours or theirs — not this script's to move
    elif denied is None:
        print("[register-mcp] WARNING: plugins.disabled is a shape this script cannot read; "
              "leaving image_gen.provider unset.", file=sys.stderr)
    elif image_plugin in denied or (image_plugin_key and image_plugin_key in denied):
        # BOTH spellings: `hermes plugins disable clawai` stores the resolved
        # key, and hermes' own `_plugin_status` matches either.
        print("[register-mcp] plugins.disabled names the ClawAI image backend, so hermes "
              "loads it from no list; leaving image_gen.provider unset")
    elif not (image_entry and os.path.isfile(image_entry)):
        print("[register-mcp] the ClawAI image backend is not installed; "
              "leaving image_gen.provider unset")
    #   5. the proxy has not REFUSED this box's credential. The stand-down is
    #      written on both editions and was read on neither this side of the
    #      house: re-arming over it puts back, unattended, exactly the path the
    #      refusal took away, and there is no back-off downstream — the plugin
    #      spends refused calls for as long as the box is switched on. Cleared
    #      by every path that writes a DIFFERENT credential — and only those, so
    #      a re-paste of the refused bytes is not a re-link — which means a real
    #      re-link re-arms on the next boot without anyone doing anything.
    elif _clawai_refusal is None:
        print("[register-mcp] the device store could not be read, so whether this "
              "box's ClawBox AI credential was refused is unknown; leaving "
              "image_gen.provider unset")
    elif _clawai_refusal:
        print("[register-mcp] the ClawBox AI credential was refused; leaving "
              "image_gen.provider unset until a new one is linked")
    else:
        image_cfg["provider"] = image_plugin
        cfg["image_gen"] = image_cfg
        changed = True
        print("[register-mcp] re-armed image_gen.provider — the plugin list was repaired "
              "and the ClawBox AI backend is installed; hermes loads it at its next start")

# ── Voice notes on Hermes' channels (TASK-3994). ───────────────────────────
# Hermes transcribes a Telegram, WhatsApp or Discord voice note itself, and on a
# ClawBox it finds nothing to do it with: no whisper in its own environment and
# no key it knows. The `clawbox` command provider (the pattern of
# `tts.providers.clawbox-local`) asks the route the chat microphone uses, so the
# owner's engine, its fallback and the local-only AI lock are read for each voice
# note and nothing here has to follow them. What somebody set up stays, and so
# does what Hermes picks by itself, a transcription key or a faster-whisper of
# the owner's, while this box has no engine to offer instead.
def hermes_can_transcribe_itself():
    hermes_home = os.path.dirname(cfg_path)
    # Its environment: beside the checkout, or a generation under installs/.
    if any(glob.glob(os.path.join(hermes_home, env, "lib/python3*/site-packages/faster_whisper"))
           for env in ("hermes-agent/venv", "installs/*/environments/*/venv")):
        return True
    for name, pattern in (
        (".env", r"(?m)^\s*(?:export\s+)?(?:GROQ_API_KEY|VOICE_TOOLS_OPENAI_KEY|OPENAI_API_KEY|MISTRAL_API_KEY"
                 r"|XAI_API_KEY|ELEVENLABS_API_KEY|DEEPINFRA_API_KEY|HERMES_LOCAL_STT_COMMAND)[ \t]*=[ \t]*[\"']?[^\s\"'#]"),
        ("auth.json", r'"(?:groq|openai|openai-api|mistral|xai|xai-oauth|elevenlabs|deepinfra)"\s*:\s*\[\s*\{'),
    ):
        try:
            with open(os.path.join(hermes_home, name), encoding="utf-8") as fh:
                if re.search(pattern, fh.read()):
                    return True
        except (OSError, ValueError):
            pass
    return False


def clawbox_can_transcribe():
    # Both files `localSttInstalled` asks for (src/lib/stt-local.ts).
    if all(os.path.isfile(os.path.expanduser(f)) for f in (
            "~/.config/systemd/user/whisper-server.service", "~/.openclaw/workspace/scripts/stt-client.py")):
        return True
    try:
        with open(os.environ.get("CLAWBOX_DEVICE_STORE") or "", encoding="utf-8") as fh:
            store = json.load(fh)
    except FileNotFoundError:
        return False
    except (OSError, ValueError):
        store = None
    # Under the lock Hermes must not pick a cloud by itself either, and a store
    # that cannot be read is a locked one (`cloudAiLockOn`).
    return (not isinstance(store, dict) or store.get("ai_cloud_lock") in (True, "pinned")
            or isinstance(store.get("stt_endpoint"), dict)
            or (not _clawai_refusal and str(store.get("clawai_token") or "").startswith("claw_")))


stt_entry = {"type": "command", "command": os.environ.get("CLAWBOX_STT_COMMAND") or ""}
stt_cfg = cfg.get("stt") or {}
if stt_entry["command"] and isinstance(stt_cfg, dict) and not stt_cfg.get("use_gateway"):
    stt_provider = str(stt_cfg.get("provider") or "").strip()
    stt_providers = stt_cfg.get("providers") or {}
    # A key or a server address in the block itself is a choice as well.
    stt_set_up = any(isinstance(v, dict) and (v.get("api_key") or v.get("base_url")) for v in stt_cfg.values())
    if (stt_provider or ("own" if stt_set_up else "clawbox")) != "clawbox" or not isinstance(stt_providers, dict):
        pass  # somebody's choice, not this script's to move
    elif hermes_can_transcribe_itself() and not clawbox_can_transcribe():
        if stt_provider:
            del stt_cfg["provider"]
            changed = True
            print("[register-mcp] left channel voice notes to the transcription set up in Hermes")
    elif not stt_provider or stt_providers.get("clawbox") != stt_entry:
        stt_cfg["provider"] = "clawbox"
        stt_cfg["providers"] = {**stt_providers, "clawbox": stt_entry}
        cfg["stt"] = stt_cfg
        changed = True
        print("[register-mcp] channel voice notes are transcribed by the engine chosen in ClawBox")

if not changed:
    print("[register-mcp] Hermes MCP registration already current, skipping write")
    sys.exit(0)

directory = os.path.dirname(cfg_path) or "."
os.makedirs(directory, exist_ok=True)
fd, tmp = tempfile.mkstemp(dir=directory, prefix=".config.", suffix=".tmp")
try:
    os.fchmod(fd, 0o600)
    with os.fdopen(fd, "w") as f:
        yaml.safe_dump(cfg, f, default_flow_style=False, sort_keys=False, allow_unicode=True)
    os.replace(tmp, cfg_path)
except Exception:
    try:
        os.unlink(tmp)
    except OSError:
        pass
    raise
if mcp_action == "registered":
    print("[register-mcp] registered the ClawBox MCP server with Hermes")
elif mcp_action == "removed":
    print("[register-mcp] removed the ClawBox MCP server from the Hermes config")
else:
    print("[register-mcp] wrote the Hermes config (the MCP registration is unchanged)")
PY

# All that src/lib/stt-channel.ts asks for when the local-only AI lock or a speech
# engine changed: the steps below start the Hermes CLI, and wait for the next boot.
[ "${1:-}" = "--config-only" ] && exit 0

# ── 4. Retire the harness's own browser toolset. ────────────────────────────
# Hermes ships a built-in `browser` toolset, and on a ClawBox it is the wrong
# tool twice over:
#
#   1. It drives its OWN browser, not the Chromium on the device's desktop. The
#      customer asks the agent to open a page, watches the screen, and nothing
#      happens there — the page opened somewhere they cannot see. Our
#      browser_open/browser_navigate drive the real window.
#   2. Its engine (agent-browser) is not provisioned on this image, so an agent
#      that reaches for it spends minutes on timeouts and "install --with-deps"
#      advice before giving up. Observed on a Hermes device: 145-182s per turn,
#      ending in failure, with the working MCP tools sitting right next to it.
#
# Point 1 is why we do not simply install the engine: that would convert a
# visible failure into a silent one, which is worse.
#
# VERIFIED on-device that this is precise rather than blunt: after
# `hermes tools disable browser`, `hermes tools list` reports the built-in
# toolset disabled while the clawbox MCP server still reports "all tools
# enabled", and browser_open/navigate/screenshot/close are still registered.
# Deliberately NOT written as a config key: `hermes tools disable` is the
# supported surface, and the state does NOT live under agent.disabled_toolsets
# (that key still reads [] afterwards), so hand-writing config would be a guess.
#
# Reconciled on every boot, exactly like the MCP registration above, rather
# than once behind a marker file.
#
# A marker was the first shape of this and it was wrong: the marker would live
# in ClawBox's data/ while the state it stands for lives in Hermes' own store,
# so the two can drift. Anything that resets ~/.hermes without wiping data/ —
# reinstalling the agent on an existing device — would leave the marker set and
# the toolset re-enabled PERMANENTLY, reproducing the 145-182s dead turns with
# no way for the owner to notice or fix it. Converging every boot cannot get
# stuck that way.
#
# It costs one CLI invocation per boot, and `production-server.js` runs this
# script fire-and-forget, so it never delays the web server coming up. Nothing
# in the product re-enables a toolset (no UI, no MCP tool, no script), so this
# is not overriding a choice anyone can currently express; if that changes, the
# intent belongs in a ClawBox preference this step can read, not in the absence
# of a file.
#
# Never fatal: a device with its device tools registered but this step failed is
# strictly better than a boot that aborted here — and never unbounded, the same
# reason the doctor below is bounded: this is the OTHER CLI call in a script
# `production-server.js` launches, so a `hermes` that wedges here would leave
# the helper and its child running for as long as the box is up. A timeout
# lands in the branch that already exists for a refusal, which is the honest
# answer for both.
# The braces are load-bearing, not style. `-k 5` makes `timeout` SIGKILL its own
# process group, so `timeout` ITSELF dies by a signal — and bash announces a
# signal-killed foreground child on the SCRIPT's stderr, which the command's own
# `2>&1` cannot reach: "register-mcp.sh: line NNN: <pid> Killed  timeout -k 5 …".
# production-server.js forwards this script's stderr into the clawbox-setup
# journal line by line, so that notice lands there naming this script and reads
# as the reconcile itself having been killed — beside the honest "could not
# disable" line. A misleading journal entry is the thing this whole step exists
# to avoid, so the group gives the shell's message somewhere to go. The exit
# status is unchanged: 137 still reaches the else, 0 still reaches the then.
# The `plugins doctor` call below needs no such group — bash does not print that
# notice for a child of a command substitution, and its output is captured.
# The STATUS is kept, because the group throws away the only other trace. This
# call does the CLI's own load -> save_config on ~/.hermes/config.yaml, which is
# why it sits inside the lock — so "we SIGKILLed it" (137) and "it declined"
# are very different facts for whoever is later holding a truncated config, and
# 125 (a bad duration) and 127 (no `timeout`) are different again. One sentence
# for all four was all the journal had.
# Being the `if` CONDITION is what keeps a refusal non-fatal under `set -e`;
# the group is only about stderr. `$?` in the `else` is still the condition's
# status, so the exit code reaches the log without a separate capture line.
if { timeout -k 5 "$HERMES_CLI_TIMEOUT" "$HERMES_BIN" tools disable browser >/dev/null 2>&1; } 2>/dev/null; then
  log "built-in browser toolset off; browsing goes through the ClawBox browser_* tools"
else
  BROWSER_DISABLE_RC=$?
  log "could not disable the built-in browser toolset (exit $BROWSER_DISABLE_RC) — continuing"
fi

# The owner's computer_use switch (src/lib/computer-use-switch.ts), applied with
# the same native command, lock, bound, brace group and non-fatal refusal as the
# browser step above. `clawbox_computer_use` in the device store is TRI-STATE:
# only a boolean is a decision, and ABSENT MEANS UNMANAGED — no call at all, so
# a box whose owner never touched the switch keeps the toolset Hermes ships
# with, exactly as before the switch existed. A store that is missing or cannot
# be read is unmanaged too: this step only ever repeats a choice someone made.
# Reconciled every boot for the same reason as the browser step: the state lives
# in Hermes' store, and a reinstalled ~/.hermes must not silently undo the
# owner's off. The verbs are spelled out, not computed, so the harness-contract
# scan checks each against the pinned CLI.
computer_use_switch() {
  python3 - <<'PY' 2>/dev/null || true
import json, os
try:
    with open(os.environ.get("CLAWBOX_DEVICE_STORE") or "", encoding="utf-8") as fh:
        store = json.load(fh)
except Exception:
    store = None
value = store.get("clawbox_computer_use") if isinstance(store, dict) else None
print("on" if value is True else "off" if value is False else "")
PY
}
hermes_computer_use() {
  if [ "$1" = on ]; then
    timeout -k 5 "$HERMES_CLI_TIMEOUT" "$HERMES_BIN" tools enable computer_use >/dev/null 2>&1
  else
    timeout -k 5 "$HERMES_CLI_TIMEOUT" "$HERMES_BIN" tools disable computer_use >/dev/null 2>&1
  fi
}
COMPUTER_USE_SWITCH="$(computer_use_switch)"
case "$COMPUTER_USE_SWITCH" in
  on|off)
    if { hermes_computer_use "$COMPUTER_USE_SWITCH"; } 2>/dev/null; then
      log "computer_use toolset $COMPUTER_USE_SWITCH (Settings switch)"
    else
      COMPUTER_USE_RC=$?
      log "could not switch the computer_use toolset $COMPUTER_USE_SWITCH (exit $COMPUTER_USE_RC) — continuing"
    fi
    ;;
esac

# ── 4a. The ClawBox AI cloud voice: armed AND withdrawn, every boot. ────────
# BEFORE §4b, deliberately. §4b's read-back is written to be "the last word on
# what the boot leaves behind", and every `hermes config set` below is a full
# CLI load -> save_config of the same file. Running after it would put four such
# writes past the read-back that stamps `data/background-optouts.json` as
# done — and the CLI has been seen to exit 0 while storing a string, which is
# the exact drift §4b's record exists to prevent. This block has no dependency
# on §4b, so it goes first and §4b keeps its invariant.
# TASK-717 (the arm) and TASK-718 (the withdrawal). One block, because they are
# the two halves of one decision and shipping either alone reproduces the defect
# the other exists to fix: an arm with no withdrawal is the one-way migration
# TASK-718 is about, and a withdrawal with no arm has nothing to take back on a
# Hermes box that was never armed at boot in the first place.
#
# WHAT IS BROKEN WITHOUT IT. `applyClawaiToHermes` — the only thing on this
# edition that ever points `tts.provider` at the ClawBox AI proxy — has three
# callers and every one of them is an explicit (re-)link. So:
#   - a box linked BEFORE the cloud-voice wiring existed never gets it. Nothing
#     re-runs the link, and the owner has no reason to: Settings already says
#     ClawBox AI is connected. It simply never speaks (TASK-717).
#   - a box that WAS entitled and drops to a lower plan keeps `tts.openai.*`
#     pointing at an endpoint the proxy now answers 403 to, and pays a refused
#     round trip on every spoken reply (TASK-718). The withdrawal removes that
#     slot WHOLESALE — one `hermes config unset tts.openai` — and moves the
#     selection off it first; see the paragraph on TASK-745 below.
# The OpenClaw edition has had both arms since TASK-459: `gateway-pre-start.sh`
# gates on `_clawai_speech_entitled` and has the `elif` that takes its own entry
# back. This is that pair, for the edition that has no `gateway-pre-start.sh`.
#
# THE NATIVE SURFACE IS `hermes config set` / `unset`, and it is what this uses —
# the same commands `hermes-tts.ts` issues for the Settings toggle, so the boot
# repair and the panel cannot drift into writing the config two different ways.
# Hermes has no entitlement mechanism of its own to lean on: `tts.provider` is a
# plain selection with no notion of a plan, and the tier lives only in ClawBox's
# device store because only ClawBox talks to the portal.
#
# WHY HERE. Same answer as §4b: this script already holds the config lock
# and already makes CLI calls under it, and `production-server.js` fire-and-
# forgets it on every web-server boot on hermes|dual. A Node boot hook would be a
# second, unlocked writer racing this one.
#
# THE ENTITLEMENT IS THE PORTAL'S, not a guess: `clawai_plan_tier` in
# `data/config.json`, with `clawai_tier` behind it for the ARM and NOT behind it
# for the withdrawal, both written by whoever writes the credential and
# refreshed from `device-info` by `/setup-api/ai-models/status` on its
# 30-second poll — the same pair `speechEntitledTier()` reads for the panel and
# `_clawai_speech_entitled` / `_clawai_speech_withdrawable` read on the OpenClaw
# side. `"pro"` is the tier of the MAX plan; the two names are off by one on
# purpose (ClawboxAiTier and CLAWBOX_AI_TIER_LABEL in src/lib/clawbox-ai-models.ts).
#
# NOT KNOWING IS NOT AN ANSWER, in either direction, and that is the whole
# false-success/false-failure guard here. A device store that is absent,
# unreadable or not an object; a `config.yaml` that will not parse; a tier that
# is not recorded at all — every one of them holds, and the boot says why. Only
# a tier we have actually been told, and a slot we can positively see is ours,
# moves anything.
#
# OWNERSHIP, mirroring `hermesCloudRouteIsOurs` (src/lib/hermes-tts.ts) key for
# key rather than inventing a second rule: the credential is a `claw_` portal
# token, OR the endpoint names our proxy, OR the slot is genuinely empty (no
# endpoint AND no key — `base_url` is optional for real OpenAI, so an unset
# endpoint alone says nothing). On Hermes `tts.openai` is the GENERIC
# OpenAI-compatible slot, not ClawBox's, and an owner may be running their own
# speech server in it.
#
# THE SELECTION IS THE OWNER'S. The arm moves `tts.provider` only from a
# genuinely unchosen value — unset, or Hermes' factory `edge` — or from
# `clawbox-local` on a box that provably has no on-device engine, which is the
# state the card is about: `install.sh` selects `clawbox-local` whatever the
# engine answered, so an engineless box reads as a chosen local voice. A box on
# `elevenlabs`, `piper` or anything else the owner picked is left alone.
# The WITHDRAWAL resets it, and that is where this edition parts company with
# the OpenClaw arm on purpose (TASK-745). There the delete removes a NAMED
# provider entry ClawBox created, so the surviving selection names nothing and
# the panel showing the choice is gone is the truth — leaving it is honest.
# Here `openai` is the harness's own BUILT-IN provider (`BUILTIN_TTS_PROVIDERS`,
# tools/tts_tool.py:780), so removing the slot removes nothing: the selection
# still resolves, to a provider with no `base_url`, which is api.openai.com.
# That is a 401 instead of the 403 at our own proxy, and the owner's text sent
# to a third party on every spoken reply.
#
# RESTORING, NOT OVERRIDING. `tts.provider: openai` on a box whose `tts.openai`
# this block has just removed is ClawBox's own residue, not a choice the owner
# made — the arm wrote it, and it points at a slot the arm has taken away. The
# selection therefore moves ONLY from `openai`, and only to `clawbox-local`, and
# only when `tts.providers.clawbox-local` is a definition the harness can
# actually resolve. An owner's own pick, the factory `edge`, an unset key and a
# box already on its own voice are all left exactly where they are.
#
# WHERE THERE IS NOWHERE SAFE TO GO, nothing is withdrawn. Unsetting the
# selection is not a stand-down — `_get_provider` falls back to
# `DEFAULT_PROVIDER = "edge"` (:211, :661), Microsoft's cloud — and neither is
# naming a provider the harness cannot resolve, which lands in the same Edge
# default (:3276-3282). Keeping the cloud voice is the only outcome that leaves
# the box refused at OUR proxy, so that is what a box with no on-device voice
# gets, with the reason on the boot log.
#
# IMAGES ARE NOT PART OF THIS, and that is measured rather than assumed: the
# proxy publishes `modelTiers: {"gpt-image-1-mini": ["free","pro","max"]}`, so
# the image backend has no tier to be downgraded from, and §"Re-arm the ClawAI
# image backend" above already reconciles it every boot.
# ONE binding each for the endpoint and the model, read by the decision below
# and by the writes after it, so what we call ours and what we write cannot
# disagree. Two literals would drift the day one of them moved: the verdict
# would answer `refresh` on every boot and store the stale value for good.
# `CLAWBOX_AI_PROXY_URL` is the same staging override `hermes-clawai.ts` honours,
# and it is normalised the same way that binding normalises it — trimmed, and
# with every trailing slash removed — so the endpoint compared here and the
# endpoint every TypeScript consumer derives are the same string.
CLAWBOX_VOICE_PROXY="${CLAWBOX_AI_PROXY_URL:-https://clawbox.com/api/ai}"
CLAWBOX_VOICE_PROXY="$(printf '%s' "$CLAWBOX_VOICE_PROXY" | tr -d '[:space:]')"
while [ "${CLAWBOX_VOICE_PROXY%/}" != "$CLAWBOX_VOICE_PROXY" ]; do
  CLAWBOX_VOICE_PROXY="${CLAWBOX_VOICE_PROXY%/}"
done
# AFTER the normalisation, not only through `${:-}`. A variable set to
# whitespace survives `${:-}` and normalises to the empty string, and an empty
# "our proxy" is the worst possible value here: it makes an owner's slot that
# carries their key and NO base_url — the canonical way Hermes' generic `openai`
# slot is used — read as ours, so the arm would overwrite their credential and
# the withdrawal would delete it.
if [ -z "$CLAWBOX_VOICE_PROXY" ]; then
  CLAWBOX_VOICE_PROXY="https://clawbox.com/api/ai"
fi
CLAWBOX_VOICE_MODEL="gpt-4o-mini-tts"
# The on-device voice `install.sh` registers and selects on every Hermes box,
# and the only provider name the withdrawal below ever writes. One binding, so
# the name the plan step may emit and the name the shell accepts cannot drift.
CLAWBOX_VOICE_LOCAL="clawbox-local"
CLAWBOX_VOICE_PLAN=$(
  CLAWBOX_DEVICE_STORE="$PROJECT_DIR/data/config.json" \
  CLAWBOX_HERMES_CONFIG="$HERMES_CONFIG" \
  CLAWBOX_SPEECH_DEVICE_TIER="pro" \
  CLAWBOX_AI_PROXY_URL="$CLAWBOX_VOICE_PROXY" \
  CLAWBOX_VOICE_MODEL="$CLAWBOX_VOICE_MODEL" \
  CLAWBOX_VOICE_LOCAL="$CLAWBOX_VOICE_LOCAL" \
  CLAWBOX_KOKORO_STAMP="$HOME_DIR/.cache/clawbox/kokoro-installed" \
  python3 - <<'PY' || echo "hold the voice plan could not be computed"
import json, os, re, sys, traceback

# One verdict on stdout: `arm <target>`, `withdraw <target>`, `lock <prev>`,
# `unlock <prev>` or `hold <why>`.
# Everything this block decides is decided here, so the shell below is only the
# writes.
def say(verdict):
    print(verdict)
    raise SystemExit(0)


def _plan_failed(_kind, _exc, _tb):
    """An exception this block did not expect, NAMED on the boot log.

    The `2>/dev/null` this heredoc used to carry meant a genuine bug in here
    reached the operator as `hold the voice plan could not be computed` and
    nothing else — it failed in the safe direction, silently, and the journal
    could not say why. Dropping the redirect is what makes a compile-time error
    visible: a SyntaxError reaches the journal in full and only ever quotes this
    script's own source.

    A RUNTIME failure is not allowed to do the same, and that is what this hook
    is for: a bug in the POLICY CODE below, where the values in scope are the
    device store and this box's speech configuration. `load()` already catches
    the parse errors and reports only the exception type, so nothing routine
    reaches here — but an exception raised anywhere after it carries whatever
    the raiser put in its message, and `str(exc)` is one `%s` away from a
    credential. The operator gets the type and the line number in this block,
    which is what says where to look; nothing read off a file is printed.

    `os._exit(0)` rather than a raise: the shell reads this program's whole
    stdout as the verdict, so a non-zero exit would add the `|| echo` fallback
    line underneath this one.
    """
    _frames = traceback.extract_tb(_tb)
    _where = " at line %d" % _frames[-1].lineno if _frames else ""
    sys.stdout.write("hold the voice plan could not be computed (%s%s)\n" % (_kind.__name__, _where))
    sys.stdout.flush()
    os._exit(0)


sys.excepthook = _plan_failed

try:
    import yaml
except ImportError:
    say("hold PyYAML is unavailable")

ENTITLED_TIER = os.environ["CLAWBOX_SPEECH_DEVICE_TIER"]
# Trailing slashes are not significant in a base URL comparison, and
# `hermesCloudRouteIsOurs` strips them the same way on the TypeScript side.
PROXY = os.environ["CLAWBOX_AI_PROXY_URL"].strip().rstrip("/")
# Every address ClawBox has ever written as its AI proxy: the live one (which a
# staging box overrides through CLAWBOX_AI_PROXY_URL) plus the two retired
# hosts. `CLAWBOX_AI_PROXY_URLS` in src/lib/clawbox-ai-models.ts is the shared
# answer to exactly this question and the suite pins the two copies together.
# It exists so an entry left on an address we have since moved off is still
# recognisably ours — which is the ONLY thing that makes a credential-blind
# delete safe.
# The empty string can never be a member: an unset endpoint is not an address,
# and admitting one would make every owner slot with a key and no URL ours.
# Defence in depth — the shell above restores the default before we get here.
OUR_PROXIES = {
    PROXY,
    "https://clawbox.com/api/ai",
    "https://openclawhardware.dev/api/ai",
    "https://www.openclawhardware.dev/api/ai",
}
OUR_PROXIES.discard("")
# Hermes' factory default, and the one selection besides "unset" that means
# nobody has chosen: `edge` is Microsoft's cloud voice, which the box gets for
# having expressed no opinion.
FACTORY_PROVIDER = "edge"
LOCAL_PROVIDER = os.environ["CLAWBOX_VOICE_LOCAL"]
CLOUD_PROVIDER = "openai"
# The one speech model the proxy serves; the same constant `hermes-tts.ts` pins
# as HERMES_CLOUD_TTS_MODEL, because a request that names anything else is
# answered 400. Bound by the shell above so the model compared here and the
# model written below are one value.
CLOUD_MODEL = os.environ["CLAWBOX_VOICE_MODEL"]


def text(value):
    return value.strip() if isinstance(value, str) else ""


def short(value):
    """Owner-controlled text, bounded and flattened before it reaches a log line.

    The verdict string is printed into the clawbox-setup journal, and
    `tts.provider` is whatever is in the customer's config.yaml. One value stays
    one line, and one value does not decide how much gets written — the same two
    rules `logSafe` keeps on the TypeScript side.
    """
    return " ".join(value.split())[:40]


def load(path, loader):
    try:
        with open(path) as fh:
            return loader(fh), None
    except FileNotFoundError:
        return None, "absent"
    except Exception as exc:  # noqa: BLE001 — every failure is "we cannot tell"
        return None, type(exc).__name__


store, why = load(os.environ["CLAWBOX_DEVICE_STORE"], json.load)
# THE LOCAL-ONLY AI LOCK (TASK-2501), read FAILING CLOSED the way
# `cloudAiLockOn` (src/lib/feature-engine.ts) and gateway-pre-start.sh read it:
# `ai_cloud_lock` true or "pinned" is on; an absent store is unlocked; a store
# that is there and cannot be read, or is not an object, is not known to be
# unlocked, so it reads as locked. Under it this box speaks with its own voice
# only — see the lock verdicts below.
LOCKED = (
    (why is not None and why != "absent")
    or (why is None and not isinstance(store, dict))
    or (isinstance(store, dict) and (store.get("ai_cloud_lock") is True or store.get("ai_cloud_lock") == "pinned"))
)
if not LOCKED:
    if why == "absent":
        say("hold this box has no ClawBox AI link on record")
    if why is not None:
        say("hold the device store could not be read (%s)" % why)
    if not isinstance(store, dict):
        say("hold the device store is not an object")
if not isinstance(store, dict):
    store = {}

token = text(store.get("clawai_token"))


def stamped_tier(key, allowed):
    """One tier stamp out of the device store, normalised, or "" for unknown.

    `normalizeClawboxAiTier` admits exactly `flash` and `pro` and answers null
    to everything else, and `normalizeClawboxAiPlanTier` is that plus the unpaid
    word. A value outside the vocabulary is a store somebody edited or a build
    we have not seen: not evidence of anything, least of all of a downgrade, so
    it collapses to the same "" as an absent one.
    """
    value = store.get(key)
    value = value.strip().lower() if isinstance(value, str) else ""
    return value if value in allowed else ""


# THE ENTITLEMENT IS THE PLAN. `clawai_tier` is `mapPortalTier`'s answer and
# prefers the portal's `deviceTier` STAMP deliberately: it answers "what should
# this box DEFAULT to", and a Max subscriber is allowed to run Flash here.
# `clawai_plan_tier` is `mapPortalPlanTier`'s — "what does this ACCOUNT pay
# for" — and `clawbox-ai-portal-tier.ts` states the rule outright: "Read the
# first for a default to write; read this one before refusing anything"
# (TASK-744).
#
# `free` is the third plan value and it has to exist: `mapPortalTier` and
# `mapPortalPlanTier` both answer null for an unpaid account, so without a
# positive word for it a CANCELLED subscription would be indistinguishable from
# a box nobody has ever asked about. `CLAWAI_PLAN_UNPAID` is the same word.
PLAN_UNPAID = "free"
plan_tier = stamped_tier("clawai_plan_tier", ("flash", ENTITLED_TIER, PLAN_UNPAID))
device_tier = stamped_tier("clawai_tier", ("flash", ENTITLED_TIER))

# ARM: the plan when we have been told one, the badge only when we have not —
# `clawaiEntitlementTier`. The fallback belongs on THIS side alone, because
# arming is recoverable (our own fields, our own values) and every box in the
# field has no plan recorded until its first successful status poll.
arm_tier = plan_tier or device_tier

cfg, why = load(os.environ["CLAWBOX_HERMES_CONFIG"], yaml.safe_load)
if why == "absent":
    # Unreachable in practice — §3 exits long before here on a config it cannot
    # read — but "absent" is a state, not a failure, and reporting it as one
    # would be the false-failure shape in the line an operator reads.
    say("hold this box has no ~/.hermes/config.yaml yet")
if why is not None:
    say("hold ~/.hermes/config.yaml could not be read (%s)" % why)
if cfg is None:
    cfg = {}
if not isinstance(cfg, dict):
    say("hold ~/.hermes/config.yaml is not a mapping")

tts = cfg.get("tts")
tts = tts if isinstance(tts, dict) else {}
provider = text(tts.get("provider"))
slot = tts.get(CLOUD_PROVIDER)
slot = slot if isinstance(slot, dict) else {}
base_url = text(slot.get("base_url"))
api_key = text(slot.get("api_key"))
model = text(slot.get("model"))

# `hermesCloudRouteIsOurs`, key for key: a `claw_` credential, OR our endpoint,
# OR a genuinely empty slot.
key_is_ours = api_key.startswith("claw_")
slot_is_empty = base_url == "" and api_key == ""
route_is_ours = key_is_ours or slot_is_empty or base_url.rstrip("/") == PROXY
standdown, standdown_error = load(os.environ["CLAWBOX_HERMES_CONFIG"] + ".clawbox-voice-standdown.json", json.load)
restore_cloud = (
    standdown_error is None and isinstance(standdown, dict)
    and standdown.get("version") == 1 and standdown.get("provider") == LOCAL_PROVIDER
    and provider == LOCAL_PROVIDER
    and (slot_is_empty or base_url.rstrip("/") in OUR_PROXIES)
)

def local_resolvable():
    """Is `tts.providers.clawbox-local` a definition the harness can resolve?

    `_is_command_provider_config` (tts_tool.py:846), transcribed: a non-empty
    `command`, and `type` either absent or `command`. Selecting a name that is
    not one lands in Hermes' `else: # Default: Edge TTS` — Microsoft's cloud.
    """
    providers = tts.get("providers")
    providers = providers if isinstance(providers, dict) else {}
    local = providers.get(LOCAL_PROVIDER)
    if not isinstance(local, dict):
        local = tts.get(LOCAL_PROVIDER)
    local = local if isinstance(local, dict) else {}
    local_command = local.get("command")
    local_type = local.get("type")
    local_type = local_type.strip().lower() if isinstance(local_type, str) else local_type
    return bool(
        isinstance(local_command, str)
        and local_command.strip()
        and local_type in (None, "", "command")
    )


# What a lock moved this box off, so lifting the lock gives it back. Only a
# provider NAME (no credential), and only a plain identifier.
lock_marker, lock_marker_error = load(os.environ["CLAWBOX_HERMES_CONFIG"] + ".clawbox-voice-lock.json", json.load)
lock_marker_provider = (
    text(lock_marker.get("provider"))
    if lock_marker_error is None and isinstance(lock_marker, dict) and lock_marker.get("version") == 1
    else ""
)

if LOCKED:
    # UNDER THE LOCAL-ONLY AI LOCK THE BOX SPEAKS FOR ITSELF, and only for
    # itself (TASK-2501 PR-D). Hermes' factory `edge` is Microsoft's cloud,
    # `openai` is ours or the owner's cloud, and every other built-in provider
    # is a cloud of its own — so the selection moves to `clawbox-local`, the
    # Kokoro voice install.sh registers, whatever it was.
    #
    # Two of those moves are remembered so lifting the lock undoes them: our
    # own cloud voice through the downgrade path's stand-down marker (the arm
    # restores it on an entitled box), and any other choice of the owner's
    # through the lock marker (the `unlock` verdict below). `edge` and an
    # unset key are not remembered: they are the factory's, not a choice.
    # Ours by ADDRESS alone, as the withdrawal below decides it: a `claw_` key
    # on an owner's own endpoint does not make the slot ours to delete — the
    # lock then moves only the selection, and the slot stays as the owner set it.
    if os.path.exists(os.path.join(os.path.dirname(os.environ["CLAWBOX_DEVICE_STORE"]), "hermes-managed", "config.yaml")):
        # Local-only mode's own layer (src/lib/hermes-local-only.ts) already
        # holds Hermes to this voice, and gives the owner's back by going away.
        say("hold Local-only mode already holds Hermes to this box's own voice")
    ours_slot = not slot_is_empty and base_url.rstrip("/") in OUR_PROXIES
    if provider == LOCAL_PROVIDER:
        if ours_slot:
            # Our slot goes, but a stand-down the app wrote when it moved the
            # box (`speakWithHermes`) is KEPT: it is what restores the cloud
            # voice once the lock is lifted.
            say("withdraw keep-marker")
        say("hold local-only AI is on and this box already speaks for itself")
    if not local_resolvable():
        # Nowhere safe to move it: a name the harness cannot resolve is Edge.
        # The app refuses to speak through anything but the box's own voice
        # meanwhile (`speakWithHermes`); `install.sh` registers the definition
        # on the next update.
        say("hold local-only AI is on but this box has no on-device voice registered to move to")
    if provider == CLOUD_PROVIDER and ours_slot:
        say("withdraw %s" % LOCAL_PROVIDER)
    remembered = provider if re.fullmatch(r"[A-Za-z0-9_.-]{1,64}", provider) and provider != FACTORY_PROVIDER else "-"
    say("lock %s" % remembered)

# THE LOCK WAS LIFTED: put back the owner's own selection it moved — only while
# the box still speaks with the voice the lock chose, and only a name.
if lock_marker_provider:
    if provider == LOCAL_PROVIDER and re.fullmatch(r"[A-Za-z0-9_.-]{1,64}", lock_marker_provider):
        say("unlock %s" % lock_marker_provider)
    say("unlock -")

if token and arm_tier == ENTITLED_TIER:
    # ALREADY SPEAKING THROUGH US. The selection is not touched again; the
    # DEFINITION still is, because the portal rotates the token on a re-link and
    # this script is the only thing on the boot path that would notice. An
    # unrefreshed key is a 401 on every utterance while every panel — which asks
    # only that the two keys are non-empty — calls the voice configured.
    if provider == CLOUD_PROVIDER and route_is_ours:
        if base_url.rstrip("/") == PROXY and api_key == token and model == CLOUD_MODEL:
            say("hold the cloud voice is already armed")
        say("refresh")
    if provider not in ("", FACTORY_PROVIDER, LOCAL_PROVIDER):
        say("hold this box has already chosen how it speaks (%s)" % short(provider))
    if restore_cloud:
        say("restore")
    if provider == LOCAL_PROVIDER and not (slot_is_empty or base_url.rstrip("/") in OUR_PROXIES):
        say("hold the local selection has an owner-defined cloud endpoint")
    # UNCHOSEN IS ALL THREE, and the engine question is asked of all three.
    # `clawbox-local` is here because `install.sh` `step_openclaw_tts` selects it
    # on every install and every update WHATEVER the engine answered —
    # deliberately, because to Hermes an absent `tts.provider` resolves to
    # Microsoft's Edge cloud, so an engineless box is left honestly mute rather
    # than speaking through a third party. So "a Hermes box with no TTS engine"
    # reads as a CHOSEN local voice. But unset and `edge` belong with it, not
    # apart from it: `step_openclaw_tts` has one arm that leaves the key UNSET
    # (a `hermes config get` that did not answer — one OOM-killed Python start
    # on a loaded Jetson), and this script runs on every web-server boot, so it
    # would fire before anything could correct it. A box that can speak entirely
    # on-device must not be moved off its own voice by a boot script.
    #
    # Moving a box off its own voice is effectively permanent — the next
    # `step_openclaw_tts` sees `openai`, falls into its owner's-choice arm and
    # preserves it — so it happens only on a POSITIVE "this box cannot speak for
    # itself". The stamp is that positive: `localTtsEngineInstalled` is `stamped
    # AND the unit is present`, so an ABSENT stamp settles it with a single file
    # test and no systemd bus. A stamp that IS there is deliberately not pursued
    # further: the unit could still be missing, but "we did not finish asking" is
    # not evidence, and this boot cannot afford the probe the link path makes.
    #
    # The link path (`selectHermesCloudVoiceIfUnvoiced`) goes one step further
    # and SELECTS the on-device engine here. This holds instead: it has a live
    # engine probe and this boot does not, and `step_openclaw_tts` re-selects
    # `clawbox-local` on the next update anyway.
    if os.path.exists(os.environ["CLAWBOX_KOKORO_STAMP"]):
        say("hold this box speaks for itself")
    if not route_is_ours:
        say("hold tts.openai already names its own speech route")
    say("arm")

# The other direction — `clawaiSpeechWithdrawable`, and it reads the PLAN
# ALONE. Only over a plan we have actually been TOLD: an absent stamp is a box
# nobody has told us about, not a box that has lost its plan, and taking a
# working voice away over a store we could not read is the false failure this
# whole block is written to avoid. And never over the BADGE, which is a default
# a Max subscriber is allowed to have set to Flash — withdrawing on it is
# TASK-744 with the customer's configuration gone. `free` is a plan we were
# told, so a cancelled subscription still withdraws.
if plan_tier and plan_tier != ENTITLED_TIER:
    # ONLY what we wrote. The stamp the OpenClaw arm can rely on does not exist
    # here — Hermes' `tts.openai` block is the harness's own schema and carries
    # no room for one — so ownership is the positive endpoint/credential test
    # above, and an EMPTY slot is explicitly not something to take back.
    if slot_is_empty:
        say("hold there is no ClawBox AI cloud voice on this box to withdraw")
    # AN ADDRESS OF OURS, and only that — NOT the credential. The arm above is
    # allowed the looser `hermesCloudRouteIsOurs` rule because the worst it can
    # do is rewrite our own fields to our own values; this is the one place in
    # the file that DESTROYS configuration, and `gateway-pre-start.sh` states
    # the rule its own delete arm keeps: a `claw_` token "is enough to REFRESH
    # an entry … it is not enough to DELETE one, because an owner can point our
    # own token at our own proxy with a model of their choosing, and that entry
    # is theirs". On Hermes there is no `clawboxManaged` stamp to lean on — the
    # harness owns that schema — so the address IS the evidence, and the retired
    # hosts are in the set so an entry left on an address we have moved off is
    # still recognisably ours.
    if base_url.rstrip("/") not in OUR_PROXIES:
        say("hold tts.openai names an address that is not ours — not ours to withdraw")
    # WHERE THE BOX SPEAKS FROM AFTERWARDS, decided here with the rest of the
    # verdict so the shell below is only the writes. Exactly two answers:
    # `keep` writes no selection, and `clawbox-local` writes that one.
    #
    # On Hermes `openai` is the harness's own BUILT-IN provider
    # (`BUILTIN_TTS_PROVIDERS`, tools/tts_tool.py:780 on the pinned 0.20.5), not
    # a named entry ClawBox created, so removing the slot does not remove the
    # provider the way deleting `messages.tts.providers.openai` does on the
    # OpenClaw side. A selection left naming it resolves to the built-in with no
    # `base_url`, which is api.openai.com: a 401 instead of the 403 at our own
    # proxy, and the owner's text sent to a third party on every spoken reply.
    #
    # ONLY A SELECTION THAT IS OURS MOVES, and `openai` is the only one that is:
    # it is what this block's own arm writes. Everything else — an owner's
    # `elevenlabs`, the factory `edge`, an unset key, `clawbox-local` — is left
    # exactly where it is, because nothing about removing OUR slot changes where
    # any of them sends a request. The slot still goes.
    if provider != CLOUD_PROVIDER:
        say("withdraw keep")
    # AND ONLY TO A DEFINITION THE HARNESS CAN ACTUALLY RESOLVE.
    #
    # This gate is here because the obvious shortcut is wrong, and it was
    # measured wrong rather than argued: selecting `clawbox-local` on a box that
    # has no definition for it does NOT fail locally.
    # `_resolve_command_provider_config` (tts_tool.py:857) answers None for a
    # name that is unknown or not a command type, `_dispatch_to_plugin_provider`
    # answers None too, and the dispatch then walks its `elif` chain and lands
    # in `else: # Default: Edge TTS` — the module says so at :3276-3282,
    # "unknown names hit the Edge TTS default at the bottom". So that shortcut
    # hands the owner's every spoken reply to MICROSOFT while the journal claims
    # the box speaks for itself.
    #
    # `_is_command_provider_config` (tts_tool.py:846) is what "resolvable"
    # means, transcribed: a non-empty `command`, and `type` either absent or
    # `command`.
    providers = tts.get("providers")
    providers = providers if isinstance(providers, dict) else {}
    local = providers.get(LOCAL_PROVIDER)
    if not isinstance(local, dict):
        local = tts.get(LOCAL_PROVIDER)
    local = local if isinstance(local, dict) else {}
    local_command = local.get("command")
    local_type = local.get("type")
    local_type = local_type.strip().lower() if isinstance(local_type, str) else local_type
    if (
        isinstance(local_command, str)
        and local_command.strip()
        and local_type in (None, "", "command")
    ):
        say("withdraw %s" % LOCAL_PROVIDER)
    # NOWHERE SAFE TO STAND DOWN TO, so nothing is withdrawn at all.
    #
    # Every alternative sends the owner's words to somebody: leaving `openai`
    # over a removed slot is api.openai.com (this card), unsetting the selection
    # or naming an unresolvable provider is Microsoft's Edge (above). Keeping
    # the cloud voice is the only outcome that sends them to US, where the proxy
    # answers 403 and the plan is the reason. It costs one refused round trip
    # per spoken reply — the cost TASK-718 set out to remove — and it is the
    # lesser of the four on a box that cannot speak for itself.
    #
    # Self-healing: `install.sh` `step_openclaw_tts` re-registers
    # `tts.providers.clawbox-local` on every install and every update, so the
    # next update makes this box withdrawable and the next boot withdraws it.
    say("hold this box has no on-device voice to stand down to — its cloud voice stays, refused at our own proxy, rather than falling through to Microsoft's")

if not arm_tier:
    say("hold no plan has been recorded for this box yet")
if not plan_tier:
    say("hold only this box's badge says it is not entitled, and a badge is not a plan")
if not token:
    say("hold this box's plan includes the cloud voice but it holds no credential")
say("hold nothing to do")
PY
)
CLAWBOX_VOICE_VERDICT="${CLAWBOX_VOICE_PLAN%% *}"

# This history contains no credential. Only our own automatic selection is
# remembered; the Voice panel clears it whenever the owner makes a choice.
hermes_voice_stamp() {
  CLAWBOX_HERMES_CONFIG="$HERMES_CONFIG" CLAWBOX_STAMP_ACTION="$1" python3 - <<'STAMPPY'
import json, os, sys, tempfile, yaml
cfg_path = os.environ["CLAWBOX_HERMES_CONFIG"]
stamp_path = cfg_path + ".clawbox-voice-standdown.json"
action = os.environ["CLAWBOX_STAMP_ACTION"]
if action == "clear":
    try: os.unlink(stamp_path)
    except FileNotFoundError: pass
elif action == "remember":
    cfg = yaml.safe_load(open(cfg_path)) or {}
    voice = ((cfg.get("tts") or {}).get("openai") or {}).get("voice")
    stamp = {"version": 1, "provider": "clawbox-local"}
    if isinstance(voice, str) and voice.strip(): stamp["cloudVoice"] = voice
    fd, tmp = tempfile.mkstemp(prefix=".voice-standdown-", dir=os.path.dirname(cfg_path))
    try:
        with os.fdopen(fd, "w") as f: json.dump(stamp, f)
        os.replace(tmp, stamp_path)
    finally:
        if os.path.exists(tmp): os.unlink(tmp)
elif action == "voice":
    try:
        with open(stamp_path) as f: stamp = json.load(f)
        if not isinstance(stamp, dict) or stamp.get("version") != 1 or stamp.get("provider") != "clawbox-local":
            raise ValueError("invalid stand-down marker")
        voice = stamp.get("cloudVoice", "")
        if not isinstance(voice, str): raise ValueError("invalid saved voice")
        print(voice)
    except (OSError, ValueError): sys.exit(1)
STAMPPY
}

# The local-only AI lock's own marker (TASK-2501): the provider NAME the lock
# moved this box off, so lifting the lock puts it back. No credential in it.
hermes_voice_lock_marker() {
  CLAWBOX_HERMES_CONFIG="$HERMES_CONFIG" CLAWBOX_LOCK_ACTION="$1" CLAWBOX_LOCK_PROVIDER="${2:-}" python3 - <<'LOCKPY'
import json, os, tempfile
path = os.environ["CLAWBOX_HERMES_CONFIG"] + ".clawbox-voice-lock.json"
if os.environ["CLAWBOX_LOCK_ACTION"] == "clear":
    try: os.unlink(path)
    except FileNotFoundError: pass
else:
    fd, tmp = tempfile.mkstemp(prefix=".voice-lock-", dir=os.path.dirname(path))
    try:
        with os.fdopen(fd, "w") as f: json.dump({"version": 1, "provider": os.environ["CLAWBOX_LOCK_PROVIDER"]}, f)
        os.replace(tmp, path)
    finally:
        if os.path.exists(tmp): os.unlink(tmp)
LOCKPY
}

hermes_voice_restore_name() {
  [ "$CLAWBOX_VOICE_VERDICT" = restore ] || return 0
  local voice
  voice=$(hermes_voice_stamp voice) || return 1
  [ -z "$voice" ] || hermes_voice_write config set tts.openai.voice "$voice"
}

# One bounded CLI call, with the exit status kept. Braces and `-k 5` for the
# reason §4's `tools disable` documents at length: `timeout` SIGKILLs its own
# process group, bash announces a signal-killed foreground child on the SCRIPT's
# stderr where the command's own redirect cannot reach it, and that notice lands
# in the clawbox-setup journal reading as this script having been killed.
hermes_voice_write() {
  # A COLLECTIVE budget, not four independent ceilings. This runs inside
  # the config lock, and `setup-hermes-dashboard-auth.sh` waits exactly
  # `flock -w 120` for that lock before proceeding WITHOUT it — which is the
  # config clobber the lock exists to stop. Four writes at the full
  # `HERMES_CLI_TIMEOUT` each would add up to 200 s to the hold on their own.
  # Measured cost of a `hermes config set` on an Orin is a few seconds, so the
  # whole arm gets one `HERMES_CLI_TIMEOUT` between them and each call is
  # bounded by what is left. Running out is reported and retried next boot,
  # which is the safe direction: a lock held past 120 s is not.
  local remaining=$(( CLAWBOX_VOICE_DEADLINE - $(date +%s) ))
  if [ "$remaining" -le 0 ]; then
    CLAWBOX_VOICE_RC=124
    return 1
  fi
  if { timeout -k 5 "$remaining" "$HERMES_BIN" "$@" >/dev/null 2>&1; } 2>/dev/null; then
    return 0
  else
    # INSIDE the else, which is the only place `$?` is the CONDITION's status —
    # after `fi` it is the `if` statement's own 0, and every failure line would
    # report "(exit 0)". The same shape, and the same reason, as §4's
    # `tools disable` capture.
    CLAWBOX_VOICE_RC=$?
    return 1
  fi
}

CLAWBOX_VOICE_DEADLINE=$(( $(date +%s) + HERMES_CLI_TIMEOUT ))

case "$CLAWBOX_VOICE_VERDICT" in
  arm|refresh|restore)
    # DEFINITION BEFORE SELECTION, the same order `selectHermesEngine` keeps:
    # the endpoint, credential and model land first, so a failure leaves
    # `tts.provider` untouched rather than selecting a provider with nowhere to
    # send a request. Nothing is recorded behind a marker, so a boot that got
    # part way is simply offered the whole thing again by the next one.
    CLAWBOX_VOICE_TOKEN=$(
      CLAWBOX_DEVICE_STORE="$PROJECT_DIR/data/config.json" python3 - <<'TOKENPY' 2>/dev/null || true
import json, os
try:
    with open(os.environ["CLAWBOX_DEVICE_STORE"]) as fh:
        value = json.load(fh).get("clawai_token")
except Exception:
    value = None
print(value.strip() if isinstance(value, str) else "")
TOKENPY
    )
    if [ -z "$CLAWBOX_VOICE_TOKEN" ]; then
      log "NOTE: the ClawBox AI cloud voice was armable but the device token could not be re-read; leaving the voice alone"
    elif ! hermes_voice_write config set tts.openai.base_url "$CLAWBOX_VOICE_PROXY"; then
      log "could not write tts.openai.base_url (exit $CLAWBOX_VOICE_RC) — the cloud voice is NOT selected; the next start will try again"
    # The credential is an ARGUMENT and never reaches a message: one of these
    # three writes carries the device token, and the journal keeps what is
    # logged.
    elif ! hermes_voice_write config set tts.openai.api_key "$CLAWBOX_VOICE_TOKEN"; then
      log "could not write tts.openai.api_key (exit $CLAWBOX_VOICE_RC) — the cloud voice is NOT selected; the next start will try again"
    elif ! hermes_voice_write config set tts.openai.model "$CLAWBOX_VOICE_MODEL"; then
      log "could not write tts.openai.model (exit $CLAWBOX_VOICE_RC) — the cloud voice is NOT selected; the next start will try again"
    elif [ "$CLAWBOX_VOICE_VERDICT" = refresh ]; then
      # The selection is already ours and is NOT rewritten: this path is only
      # here to keep the credential and the endpoint current, and re-selecting
      # would buy a fourth CLI spawn for nothing.
      log "refreshed the ClawBox AI speech credential"
      hermes_voice_stamp clear || log "could not clear the old voice restoration marker"
    elif ! hermes_voice_restore_name; then
      log "could not restore the previous cloud voice — leaving the local voice selected for retry"
    elif ! hermes_voice_write config set tts.provider openai; then
      log "wrote the ClawBox AI speech endpoint but could not select it (exit $CLAWBOX_VOICE_RC) — the next start will try again"
    else
      hermes_voice_stamp clear || log "could not clear the old voice restoration marker"
      if [ "$CLAWBOX_VOICE_VERDICT" = restore ]; then
        log "restored the ClawBox AI cloud voice after the plan was renewed"
      else
        log "armed the ClawBox AI cloud voice — this box's plan includes it and nothing else had been chosen"
      fi
    fi
    ;;
  withdraw)
    # THE SELECTION FIRST, which is the mirror of the arm's definition-before-
    # selection rule and the opposite of what an earlier draft did. Every
    # intermediate state has to be safe, and the dangerous one is a slot our
    # credential or endpoint has been taken out of while `tts.provider` still
    # names `openai`: the harness's built-in then resolves to api.openai.com and
    # the owner's text goes to a third party. De-selecting first means the only
    # intermediate state is a box speaking from itself with a stale definition
    # nothing points at — which leaks nothing and which the next boot tidies.
    #
    # The plan step decided WHERE, and only two answers reach here.
    CLAWBOX_VOICE_TARGET="${CLAWBOX_VOICE_PLAN#* }"
    CLAWBOX_VOICE_STOOD_DOWN=true
    case "$CLAWBOX_VOICE_TARGET" in
      keep) hermes_voice_stamp clear || log "could not clear the old voice restoration marker" ;;
      # The local-only AI lock (TASK-2501): the box already speaks for itself;
      # only our slot goes, and the restoration marker stays for the unlock.
      keep-marker) ;;
      "$CLAWBOX_VOICE_LOCAL")
        if ! hermes_voice_stamp remember; then
          log "could not remember the cloud voice — leaving its selection and definition unchanged for retry"
          CLAWBOX_VOICE_STOOD_DOWN=false
        elif ! hermes_voice_write config set tts.provider "$CLAWBOX_VOICE_LOCAL"; then
          hermes_voice_stamp clear || log "could not clear the failed voice restoration marker"
          log "could not move this box off the ClawBox AI cloud voice (exit $CLAWBOX_VOICE_RC) — its definition is left in place so the box keeps speaking through our own proxy rather than through a slot with nothing behind it; the next start will try again"
          CLAWBOX_VOICE_STOOD_DOWN=false
        fi
        ;;
      *)
        # Unreachable: the plan step emits `keep` or the local provider and
        # nothing else. Named rather than trusted, because `${VAR#* }` yields
        # the whole word when there is no space, and a stray verdict would
        # otherwise be written into `tts.provider` verbatim.
        log "left the voice alone — the voice plan named a selection this script does not write"
        CLAWBOX_VOICE_STOOD_DOWN=false
        ;;
    esac
    if [ "$CLAWBOX_VOICE_STOOD_DOWN" = true ]; then
      # ONE call, and the whole slot. `hermes config unset` takes a non-leaf key
      # — `_unset_nested` walks the dotted path and deletes whatever it lands on
      # (hermes_cli/config.py) — so this is atomic where four per-key calls were
      # not, and it takes the keys a per-key list cannot know about: the Voice
      # tab's `voice` (`KEYS.cloudVoice`), and any `format`/`speed` an owner
      # added beside our three.
      #
      # It is also the only shape that does not fail on a key that is not there:
      # `unset_config_value` exits 1 when nothing was removed, and no box in the
      # field carries `tts.openai.voice`, so unsetting it key-by-key reported a
      # failed withdrawal on every real box.
      #
      # The active slot is removed in full, but our non-secret stand-down
      # marker remembers the previous voice for a later entitled restoration.
      # An explicit owner selection clears that marker from the Voice panel.
      if hermes_voice_write config unset tts.openai; then
        if [ "$CLAWBOX_VOICE_TARGET" = keep-marker ]; then
          log "removed the ClawBox AI cloud voice: local-only AI is on, and this box already speaks with its own voice"
        elif [ "$CLAWBOX_VOICE_TARGET" = keep ]; then
          log "removed the ClawBox AI cloud voice: this box's plan no longer includes it, and its speech selection was already elsewhere"
        else
          log "removed the ClawBox AI cloud voice: this box's plan no longer includes it, and it speaks from the box again"
        fi
      elif [ "$CLAWBOX_VOICE_TARGET" = keep ] || [ "$CLAWBOX_VOICE_TARGET" = keep-marker ]; then
        log "could not remove the ClawBox AI cloud voice definition (exit $CLAWBOX_VOICE_RC) — this box's speech selection is elsewhere, so nothing points at it and no request is made; the next start will try again"
      else
        log "moved this box off the ClawBox AI cloud voice but could not remove its definition (exit $CLAWBOX_VOICE_RC) — nothing points at it, so no request is made; the next start will try again"
      fi
    fi
    ;;
  lock)
    # The local-only AI lock (TASK-2501): the box speaks with Kokoro only.
    # The marker first, so a selection that lands is always one the lifted
    # lock can give back; a marker with nothing moved is cleared again.
    CLAWBOX_VOICE_PREVIOUS="${CLAWBOX_VOICE_PLAN#lock }"
    if [ "$CLAWBOX_VOICE_PREVIOUS" != "-" ] && ! hermes_voice_lock_marker remember "$CLAWBOX_VOICE_PREVIOUS"; then
      log "local-only AI is on but the previous voice could not be remembered — leaving the selection for retry"
    elif ! hermes_voice_write config set tts.provider "$CLAWBOX_VOICE_LOCAL"; then
      [ "$CLAWBOX_VOICE_PREVIOUS" = "-" ] || hermes_voice_lock_marker clear || true
      log "local-only AI is on but this box could not be moved to its own voice (exit $CLAWBOX_VOICE_RC) — the next start will try again"
    else
      log "local-only AI is on: this box now speaks with its own voice (Kokoro), not a cloud voice"
    fi
    ;;
  unlock)
    CLAWBOX_VOICE_PREVIOUS="${CLAWBOX_VOICE_PLAN#unlock }"
    if [ "$CLAWBOX_VOICE_PREVIOUS" = "-" ]; then
      hermes_voice_lock_marker clear || log "could not clear the local-only voice marker"
    elif hermes_voice_write config set tts.provider "$CLAWBOX_VOICE_PREVIOUS"; then
      hermes_voice_lock_marker clear || log "could not clear the local-only voice marker"
      log "local-only AI is off: gave this box back the voice the lock had moved it off"
    else
      log "local-only AI is off but the previous voice could not be selected again (exit $CLAWBOX_VOICE_RC) — the next start will try again"
    fi
    ;;
  *)
    # Every hold says why, on the boot log, because "nothing happened" is the
    # one outcome an operator cannot tell apart from "this step is not running".
    log "left the voice alone — ${CLAWBOX_VOICE_PLAN#hold }"
    ;;
esac

# ── 4b. Hermes' own background jobs, brought to their defaults ONCE per box. ─
# Owner ruling 2026-09-15, reversing TASK-609's opt-outs of 2026-09-03: the box
# works on its own by default. OpenClaw 2's three such jobs are brought back by
# `gateway-pre-start.sh`; these are Hermes' two, and they are the harness's own
# documented keys, read off the installed 0.20.5 package on the box:
#
#   auxiliary.background_review.enabled  default TRUE — `agent/background_review.py`
#     (`aux.get("background_review")` -> `is_truthy_value(task.get("enabled"),
#     default=True)`). The post-turn memory/skill review fork.
#   curator.enabled                      default TRUE — `hermes_cli/config_defaults.py`
#     ("curator": {"enabled": True, …}); `agent/curator.py` `is_enabled()`,
#     "Default ON when no config says otherwise". The background skill pass.
#
# Hermes has NO heartbeat: its only `heartbeat` keys are transport-level
# (`compute_host_heartbeat_secs`, `websocket_heartbeat_ack_max_age_seconds`),
# so there is no third row. Settings -> Harness draws the two switches and
# reports the check-ins row `supported: false` (src/lib/background-jobs.ts).
#
# TASK-609 seeded `false` into both once per box and recorded it in
# `data/background-optouts.json` as `{"seeded": [<key>...]}`. This is the
# SECOND GENERATION of that record, the same one `gateway-pre-start.sh` keeps:
#   generation 2 naming both keys  DONE — one small file read, no YAML load.
#   generation absent              the previous build's opt-outs were ClawBox's:
#                                  a key still at a real YAML `false` is written
#                                  `true` — the value Settings' own ON writes —
#                                  and anything else is the owner's and stays.
#   no record                      a fresh box, whose defaults are already on;
#                                  a config restored from an opted-out box's
#                                  backup carries `false` and is flipped the
#                                  same way. Then generation 2 is recorded.
#   unusable                       nothing written, nothing recorded, a WARN:
#                                  it may be a generation 2 whose owner has
#                                  since switched a job off.
#
# WHY HERE, AND NOT IN THE WEB SERVER. This was first written as a Node boot
# hook calling `patchHermesConfig`, the comment-preserving writer the Settings
# toggles use — and that is a SECOND, UNLOCKED writer of config.yaml on a boot
# path where two already cooperate over the config lock.
# `production-server.js` spawns THIS script on every web-server boot (on every
# edition; §1 above is what makes it a no-op on the OpenClaw SKU), and it holds
# that lock from §3 to exit while doing a PyYAML read-modify-write plus two CLI
# calls; `setup-hermes-dashboard-auth.sh` is a third, concurrent, locked writer.
# `patchHermesConfig` cannot take the lock (it is a Python `filelock`, i.e. a
# flock, and its own header says so), so a Node write would win or lose the
# rename by luck: either recording the keys as done and then having the write
# erased — never offered again, both jobs off for ever — or erasing
# `mcp_servers.clawbox`, the protected-path `approvals.deny` table and
# `skills.disabled`, leaving the agent with no device tools and no path guard.
# One writer per harness, inside the lock it already holds, is the fix.
#
# WHY NOT `hermes config set`, which IS the native surface. §3 above already
# gives the reason for this file, in this script: the CLI "rewrites the whole
# config through Hermes' own save_config(), which is a much wider blast radius
# for a boot-time provisioning step, and it is slow" — two more Python
# interpreter starts inside a step that already time-boxes its only two CLI
# calls. It also buys nothing back: `save_config()` re-serialises and drops the
# comments just as `safe_dump` does. And it has a known failure mode here — the
# CLI has been seen to exit 0 while storing a STRING, and `agent/curator.py`
# reads `bool(cfg.get("enabled", True))`, so a stored `"false"` would leave the
# curator ON with a config that looks right. The read-back below is what makes
# either writer safe, and this one writes a real YAML boolean. That is also why
# only a real boolean `false` is ClawBox's to take back: a string is not what
# the seed wrote.
#
# WHAT THIS COSTS, measured rather than assumed: the live config.yaml on the
# Hermes box carries 36 comment lines (of 275), including Hermes' own
# "── Security ──" and "── Fallback Model ──" blocks, so the ONE boot that
# flips a key re-serialises them away. It is at most once per box — the record
# below means a done box never writes again — and the previous revision is kept
# at `config.yaml.bak`, the same recovery path `hermes-config-yaml.ts` uses for
# its own writes. A box with nothing at `false` pays no write at all.
#
# GATED ON THE EDITION, not on the active harness: on a dual box the owner can
# switch to Hermes at any time without restarting the web server, so a step
# that asked which harness was active at boot would leave a switched-over box
# with its opt-outs until something restarted the server.
#
# THE RECORD, and the drift it accepts. `data/background-optouts.json` is
# ClawBox's own file, shared with the OpenClaw half, and it is a marker for
# state that lives in `~/.hermes` — the shape §4 above argues against, because a
# marker and the thing it stands for can drift. Kept anyway, and the difference
# from §4's case is that re-converging is not free here: `tools disable browser`
# is idempotent, whereas re-judging the keys every boot would flip a `false`
# the owner wrote in Settings after the migration. The accepted residual is the
# mirror of that: something that restores `~/.hermes` from an opted-out backup
# without touching `data/` leaves the record saying "done" over a config that
# carries `false` again, and both jobs stay off until the owner uses Settings or
# the box is factory reset — which empties `data/` and judges the keys again.
CLAWBOX_OPTOUT_STATE="$PROJECT_DIR/data/background-optouts.json" \
CLAWBOX_HERMES_CONFIG="$HERMES_CONFIG" \
python3 - <<'PY' || log "WARNING: the Hermes background-job step did not complete; see the note above it for what was and was not written"
import json, os, sys, tempfile

try:
    import yaml
except ImportError:
    # Defence in depth: §3 above already exits 1 on this, so it cannot be
    # reached from there — but this block must not be the one that assumes it.
    print("[register-mcp] NOTE: PyYAML is unavailable; the background-job keys were not looked at",
          file=sys.stderr)
    raise SystemExit(0)

# path -> the opt-out literal TASK-609 seeded, and the harness default it is
# brought back to — the same real YAML boolean Settings' own ON writes.
WANTED = [
    (("auxiliary", "background_review", "enabled"), False, True),
    (("curator", "enabled"), False, True),
]
GENERATION = 2
KEYS = [".".join(path) for path, _, _ in WANTED]

state_path = os.environ["CLAWBOX_OPTOUT_STATE"]
cfg_path = os.environ["CLAWBOX_HERMES_CONFIG"]


def read_record(path):
    """(seeded keys, generation) — absent is (set(), 0); None if the record is unusable.

    Absent is a fresh box. Unusable — unreadable, undecodable, or valid JSON
    that is not `{"seeded": [<string>, ...]}` with an integer `generation` or
    none — is a third fact: it may be a generation 2 whose owner has since
    switched a job off, so it is neither acted on nor rewritten. On a DUAL box
    `gateway-pre-start.sh` keeps its own three keys in this same file, and
    replacing an unusable record with a valid one naming only these two would
    make that half read its keys as never judged — the same reason it leaves
    the file alone.

    Total, because the caller cannot tell a raised exception from a real
    failure: `ValueError` covers JSONDecodeError AND UnicodeDecodeError (a
    record written in another encoding), `RecursionError` a document nested past
    the decoder's limit.
    """
    try:
        with open(path, encoding="utf-8") as fh:
            record = json.load(fh)
    except FileNotFoundError:
        return set(), 0
    except (OSError, ValueError, RecursionError):
        return None
    if not isinstance(record, dict):
        return None
    rows = record.get("seeded")
    if not isinstance(rows, list) or not all(isinstance(row, str) for row in rows):
        return None
    generation = record.get("generation", 0)
    if isinstance(generation, bool) or not isinstance(generation, int) or generation < 0:
        return None
    return set(rows), generation


record = read_record(state_path)
if record is None:
    print("[register-mcp] WARN: the background-job record (data/background-optouts.json) exists but"
          " cannot be read; the Hermes background jobs are left exactly as they are and nothing is"
          " recorded. Settings -> Advanced -> What it does by itself switches each of them.", file=sys.stderr)
    raise SystemExit(0)
seeded, generation = record
# A done box pays one small file read and nothing else — no YAML load, no
# write. This runs on every web-server boot. Done is generation 2 naming BOTH
# of these keys: on a dual box the OpenClaw half writes generation 2 for its
# own, and that must not read as this half's.
if generation >= GENERATION and all(key in seeded for key in KEYS):
    raise SystemExit(0)

try:
    with open(cfg_path, encoding="utf-8") as fh:
        cfg = yaml.safe_load(fh)
except FileNotFoundError:
    cfg = {}
except Exception as exc:  # noqa: BLE001 - any unreadable config defers, never settles
    # Also defence in depth: §3 exits 1 on an unreadable or unparseable config,
    # so the script never reaches here with one.
    print("[register-mcp] NOTE: the Hermes config could not be read (%s); the background-job"
          " keys will be looked at again at the next start" % type(exc).__name__, file=sys.stderr)
    raise SystemExit(0)
if cfg is None:
    cfg = {}
if not isinstance(cfg, dict):
    print("[register-mcp] NOTE: the Hermes config is not a mapping; the background-job keys"
          " were not looked at", file=sys.stderr)
    raise SystemExit(0)


def resolve(path):
    """('value', v) when the key holds something, ('absent', None), or ('unusable', None).

    `None` is an ABSENCE, not an unusable shape. `curator:` written as a bare
    header with nothing under it loads as `None`, and calling that unusable
    would look at it again on every boot for ever over an empty section. Only
    a parent holding something ELSE (a scalar, a list) is a shape this step
    will not reshape.
    """
    node = cfg
    for part in path[:-1]:
        if node is None:
            return "absent", None
        if not isinstance(node, dict):
            return "unusable", None
        if part not in node:
            return "absent", None
        node = node[part]
    if node is None:
        return "absent", None
    if not isinstance(node, dict):
        return "unusable", None
    value = node.get(path[-1])
    return ("value", value) if value is not None else ("absent", None)


settled = []
wrote = []
for path, literal, default in WANTED:
    key = ".".join(path)
    state, value = resolve(path)
    if state == "unusable":
        # A parent written as something other than a mapping. Not ours to
        # reshape, and not settled either: "we could not look" is not a verdict,
        # so it is looked at again at the next start.
        print("[register-mcp] NOTE: %s sits under a key this step cannot read; it will be"
              " looked at again at the next start" % key, file=sys.stderr)
        continue
    # Settled whether it was flipped or was already the owner's: ClawBox has
    # had its say about this key, and looking again could only ever undo him.
    settled.append(key)
    # Only a REAL boolean `false` — what TASK-609 seeded and what Settings' OFF
    # writes — is ClawBox's to take back. Absent is the harness default and is
    # left absent; a string, a number, `true`: the owner's, and left alone.
    if state != "value" or value is not literal:
        continue
    node = cfg
    for part in path[:-1]:
        node = node[part]
    node[path[-1]] = default
    wrote.append(key)

if not settled:
    raise SystemExit(0)

if wrote:
    directory = os.path.dirname(cfg_path) or "."
    try:
        os.makedirs(directory, exist_ok=True)
        # The previous revision, at the stable name `hermes-config-yaml.ts` uses
        # for its own writes — this is the one boot that re-serialises the
        # customer's config, and the comments it drops are recoverable from here.
        try:
            with open(cfg_path, "rb") as fh:
                previous = fh.read()
        except OSError:
            previous = None
        if previous is not None:
            bfd, btmp = tempfile.mkstemp(dir=directory, prefix=".config.bak.", suffix=".tmp")
            try:
                os.fchmod(bfd, 0o600)
                with os.fdopen(bfd, "wb") as fh:
                    fh.write(previous)
                os.replace(btmp, cfg_path + ".bak")
            except Exception:
                try:
                    os.unlink(btmp)
                except OSError:
                    pass
                raise
        fd, tmp = tempfile.mkstemp(dir=directory, prefix=".config.", suffix=".tmp")
        try:
            os.fchmod(fd, 0o600)
            with os.fdopen(fd, "w") as fh:
                yaml.safe_dump(cfg, fh, default_flow_style=False, sort_keys=False, allow_unicode=True)
            os.replace(tmp, cfg_path)
        except Exception:
            try:
                os.unlink(tmp)
            except OSError:
                pass
            raise
    except Exception as exc:  # noqa: BLE001
        # NOT a bare raise: a top-level `python3` under `set -euo pipefail` puts
        # the whole traceback in the clawbox-setup journal, which is what
        # TASK-657 took out of §3. Nothing was recorded, so the next boot looks
        # at the keys again.
        print("[register-mcp] WARN: could not bring the Hermes background jobs to their defaults (%s);"
              " the box keeps its opt-outs until the next start or until Settings is used"
              % type(exc).__name__, file=sys.stderr)
        raise SystemExit(0)
    # READ BACK OFF THE FILE, not off `cfg`. A dump that lost a key, a rename
    # that landed somewhere else, a config a concurrent writer replaced inside
    # this critical section — all of them leave `cfg` saying the right thing and
    # the box saying the old one, and recording that as done would mean the
    # keys are never looked at again. This block sits AFTER §4 and §4a for the
    # same reason: `hermes tools disable browser` does the CLI's own load ->
    # save_config on this file, so a read-back above it would not be the last
    # word on what the boot leaves behind.
    try:
        with open(cfg_path, encoding="utf-8") as fh:
            back = yaml.safe_load(fh) or {}
    except Exception:  # noqa: BLE001
        back = None
    for key in wrote:
        node = back
        for part in key.split("."):
            node = node.get(part) if isinstance(node, dict) else None
        if node is not True:
            print("[register-mcp] WARN: %s did not read back as on after the write; nothing was"
                  " recorded, so the keys are looked at again at the next start" % key,
                  file=sys.stderr)
            raise SystemExit(0)
    print("[register-mcp] brought the Hermes background jobs (%s) to their defaults — on; Settings"
          " can switch them off" % ", ".join(wrote))

# RECORDED ONLY AFTER THE WRITE LANDED, and merged rather than replaced: on a
# dual box `gateway-pre-start.sh` keeps its own three keys in this file, and a
# wholesale rewrite would drop them and make that half judge its keys again.
# Merging is SEQUENTIAL safety only — neither half locks this file, and on a
# dual box the gateway's ExecStartPre can run beside this script — so the record
# is re-read here rather than reused from the top, which is as narrow as the
# window gets. The verdict is re-derived from that second read too: a record
# that went bad in between must not be laundered into a valid one.
again = read_record(state_path)
if again is None:
    print("[register-mcp] WARN: the background-job record became unreadable while the keys were"
          " being written; nothing was recorded", file=sys.stderr)
    raise SystemExit(0)
rows, generation = again
# Rows are carried forward ONLY from a generation-2 record. At generation 2 a
# row means "brought to the default by this build", and a row carried over
# from the previous build's opt-out list would tell the OpenClaw half of a dual
# box it was done when it had not yet looked. Nothing is lost by the drop: the
# flips are decided off the config's own values, never off the list.
keep = set(rows) if generation >= GENERATION else set()
keep.update(settled)
if generation >= GENERATION and keep == set(rows):
    raise SystemExit(0)

directory = os.path.dirname(state_path) or "."
try:
    os.makedirs(directory, exist_ok=True)
    fd, tmp = tempfile.mkstemp(dir=directory, prefix=".background-optouts.", suffix=".tmp")
    try:
        with os.fdopen(fd, "w") as fh:
            json.dump({"seeded": sorted(keep), "generation": GENERATION}, fh, indent=2)
            fh.write("\n")
        os.replace(tmp, state_path)
    except Exception:
        try:
            os.unlink(tmp)
        except OSError:
            pass
        raise
except Exception as exc:  # noqa: BLE001
    # The config IS at its defaults and verified at this point — only the
    # record is missing, so the next boot looks at the keys, finds nothing at
    # `false`, and records then. Said precisely, because "the box keeps its
    # opt-outs" is false on this arm.
    print("[register-mcp] NOTE: the Hermes background jobs are at their defaults, but the record"
          " of them could not be written (%s); the next start looks at them again"
          % type(exc).__name__, file=sys.stderr)
PY

# ── 5. Prove the EMAIL: hook plugin actually LOADS, every boot. ─────────────
# `hermes plugins list` would say "enabled" for a plugin that raises on import,
# has no `register()`, or registers a mistyped hook name: its status is read
# straight back out of the config sets it was just written into
# (hermes_cli/plugins_cmd.py:1931). Believing it is the false success this
# check exists to catch.
#
# `plugins doctor` is the honest one — it really imports the plugin in a
# sandboxed temporary HERMES_HOME and prints what registered
# (hermes_cli/plugin_dev.py:84-107). Three signals are read from it, in order:
# the CLI's own `--ci` exit status (an error verdict); the doctor's own
# declared-vs-registered comparison, which names OUR hook when registration did
# not add it (hermes_cli/plugin_dev.py:342); and, for a box still carrying a
# manifest that declares nothing, "0 hook(s)" — the file loaded and registered
# nothing at all, which is precisely the state nothing else on the box reports.
#
# EVERY BOOT, not once behind a marker — the same reasoning as the browser
# toolset above. The state lives in Hermes' own tree, so a marker in ClawBox's
# data/ can drift from it, and anything that resets ~/.hermes without wiping
# data/ would leave the marker set and the plugin gone, permanently.
#
# Advisory: it must never hold up the web server. What it buys is a line in the
# log that says which of the two states the box is actually in.
#
# BOUNDED like every other `hermes` call here, and its exit status KEPT. The
# `|| EMAIL_HOOK_DOCTOR_RC=$?` is load-bearing under `set -e`, where a command
# substitution that exits non-zero aborts the assignment — i.e. a missing or
# refusing `hermes` would stop the boot here, over a DIAGNOSTIC.
if [ "$EMAIL_HOOK_INSTALLED" = "1" ]; then
  EMAIL_HOOK_DOCTOR_RC=0
  # `--ci` is the harness's OWN verdict: cmd_plugin_doctor raises SystemExit(1)
  # when the report carries an error, and stays 0 for warnings
  # (hermes_cli/plugins_cmd.py). Measured on the Hermes box 2026-09-04: rc 0 on a
  # healthy plugin that is still printing a WARN. Reading that status is what
  # this block should do instead of grepping a human-readable stream for the
  # word ERROR — the output is captured with 2>&1, and a Python `logging` line
  # from the agent import ("ERROR:hermes_cli.x:...") is indistinguishable from
  # the doctor's own "  ERROR: ..." to a substring match.
  #
  # A `hermes` too old for the flag exits non-zero without printing a report at
  # all; the "did it really answer" gate below turns that into the same NOTE as
  # any other unusable CLI, so the flag cannot manufacture a defect.
  EMAIL_HOOK_DOCTOR="$(timeout -k 5 "$HERMES_CLI_TIMEOUT" "$HERMES_BIN" plugins doctor "$EMAIL_HOOK_PLUGIN" --ci 2>&1)" \
    || EMAIL_HOOK_DOCTOR_RC=$?
  # The doctor's own words, trimmed to one line: "no register() function",
  # "No __init__.py in ...", an import traceback's last line. Naming the plugin
  # without naming the reason is what sends an operator to the wrong file. The
  # `|| :=""` for the same reason as the line above: no diagnostic may end the
  # boot, and under `pipefail` any stage of this is enough to do it.
  EMAIL_HOOK_DETAIL="$(printf '%s' "$EMAIL_HOOK_DOCTOR" | tr '\n' ' ' | cut -c1-300)" \
    || EMAIL_HOOK_DETAIL=""
  # ...and, for the branches that fire ON a verdict line, the verdict lines
  # themselves. The banner plus the manifest line is already ~110 characters on
  # the real box, so a head-of-output window is where the reason that triggered
  # the branch gets cut off — the branch would then report a defect and discard
  # the one sentence that says what to fix. Falls back to the head when the
  # doctor said nothing marked.
  # ERRORS FIRST, and `grep -m 3` rather than `| head -3`: under `pipefail` a
  # `head` that closes the pipe early makes the whole pipeline 141, and the `||`
  # then throws away the reason it had just computed. Errors first because the
  # REFUSED branch below fires on rc=1, which only an ERROR finding produces —
  # report order can put three WARNs ahead of it, and quoting those instead
  # drops the one sentence that says what to fix.
  # INDENTED, both of them: the doctor prints its own findings as "  ERROR: …"
  # and "  WARN: …", while the capture is 2>&1 and the doctor imports the whole
  # agent in a blank sandboxed HERMES_HOME — where one missing optional
  # dependency puts Python's default logging format on stderr FLUSH LEFT
  # ("ERROR:hermes_cli.x:…"). With `*` that line wins the errors-first
  # preference below and the boot log quotes a cause the branch did not fire
  # on, dropping the sentence that names the hook.
  EMAIL_HOOK_REASON="$(printf '%s\n' "$EMAIL_HOOK_DOCTOR" | grep -m 3 -E '^[[:space:]]+ERROR:' | tr '\n' ' ' | cut -c1-300)" \
    || EMAIL_HOOK_REASON=""
  [ -n "$EMAIL_HOOK_REASON" ] \
    || EMAIL_HOOK_REASON="$(printf '%s\n' "$EMAIL_HOOK_DOCTOR" | grep -m 3 -E '^[[:space:]]+WARN:' | tr '\n' ' ' | cut -c1-300)" \
    || EMAIL_HOOK_REASON=""
  [ -n "$EMAIL_HOOK_REASON" ] || EMAIL_HOOK_REASON="$EMAIL_HOOK_DETAIL"
  # One flattened copy of the report, and every match below is against it.
  # `rich.Console` wraps at 80 columns off a tty, so any line — the count, or a
  # finding sentence — can arrive split across two. Squeezing all whitespace to
  # single spaces once heals every one of them, and matching the raw capture
  # instead is how a reflow turns into a false verdict.
  EMAIL_HOOK_FLAT="$(printf '%s' "$EMAIL_HOOK_DOCTOR" | tr -s '[:space:]' ' ')" || EMAIL_HOOK_FLAT=""
  # The exit STATUS is read before the words. By the time `timeout` kills it the
  # doctor has usually printed its banner, and on the text alone that banner IS
  # the "ran and refused" branch below — so a wedged CLI would print a hard
  # WARNING about a hook that is very probably registered and working, on every
  # boot. Like the other unknowns this is a NOTE.
  #
  # BOTH 124 and 137, because `-k 5` makes 137 the usual answer for exactly the
  # wedge `-k` was added for: `timeout` signals its whole process group, and
  # SIGKILL cannot be ignored, so it kills ITSELF alongside the child that rode
  # out the SIGTERM and the caller reads 128+9. Matching 124 alone would send
  # that one input into the text case below. And 137 also arrives with no
  # `timeout` involved at all — the OOM killer on a loaded box, where `plugins
  # doctor` imports the whole agent — which says just as little about the hook.
  #
  # Neither code claims the CLI was killed: a child can exit with either itself,
  # and the two are indistinguishable from here.
  #
  # NO ELAPSED SPLIT HERE, unlike the OpenClaw twin, and that difference is
  # deliberate rather than drift. The twin splits 124/137 on the seconds burned
  # because it has a stamp and a 24 h backoff to protect, and stamping a cheap
  # kill costs a day of blindness. This script has neither: it runs once per
  # web-server boot, fire-and-forget, and asks again the next time regardless.
  # With nothing to protect there is nothing for the split to decide.
  if [ "$EMAIL_HOOK_DOCTOR_RC" = "124" ] || [ "$EMAIL_HOOK_DOCTOR_RC" = "137" ]; then
    log "NOTE: 'hermes plugins doctor' answered $EMAIL_HOOK_DOCTOR_RC — the ${HERMES_CLI_TIMEOUT}s ceiling (SIGTERM, then SIGKILL 5s later), a kill from outside, or the CLI's own exit code — so $EMAIL_HOOK_PLUGIN is installed and enabled but whether its hook registered is unknown here. hermes had printed: $EMAIL_HOOK_DETAIL"
  else
    case "$EMAIL_HOOK_FLAT" in
      *"registrations:"*|*"Plugin Doctor"*|*"registration failed"*)
        # The doctor RAN. Everything below is about WHAT it said; a CLI that
        # printed no report at all falls to the NOTE arm instead, which is what
        # keeps an unknown-flag or a too-old `hermes` from reading as a defect.
        if [ "$EMAIL_HOOK_DOCTOR_RC" = "1" ]; then
          # The harness's own verdict, not a word this script looked for. ONE,
          # not "any non-zero": `--ci` is documented as "exit non-zero when
          # validation reports an error" and raises SystemExit(1) for exactly
          # that (hermes_cli/plugins_cmd.py cmd_plugin_doctor). Another non-zero
          # code from a run that still printed a healthy report — a
          # BrokenPipeError at interpreter flush, a teardown raise on a loaded
          # Jetson, a SIGINT during a restart — says nothing about the hook, and
          # calling it a refusal would be a false failure on a working box.
          log "WARNING: the doctor REFUSED $EMAIL_HOOK_PLUGIN — EMAIL: directives will still reach channels. hermes plugins doctor said: $EMAIL_HOOK_REASON"
        elif [ "$EMAIL_HOOK_DOCTOR_RC" != "0" ]; then
          log "NOTE: 'hermes plugins doctor' printed a report for $EMAIL_HOOK_PLUGIN and then exited $EMAIL_HOOK_DOCTOR_RC — not the error verdict --ci defines, so whether its hook registered is unknown here. hermes had printed: $EMAIL_HOOK_REASON"
        else
          case "$EMAIL_HOOK_FLAT" in
            *"declares hook '$EMAIL_HOOK_NAME' but registration did not add it"*\
            |*"declares hook '$EMAIL_HOOK_INBOUND_NAME' but registration did not add it"*)
              # THE name check, and the reason the manifest half of this change
              # exists. Declaring `provides_hooks` makes the doctor compare what
              # was declared against what register() actually added and warn BY
              # NAME when ours is missing (hermes_cli/plugin_dev.py:342) — the
              # Hermes equivalent of the OpenClaw twin's `"reply_payload_sending"
              # in names`. It catches what no count can: a register() that adds a
              # DIFFERENT valid hook still prints "1 hook(s)" with no error.
              #
              # BOTH NAMES, because this plugin now has two hooks and a box that
              # loaded only one of them is a box where either the EMAIL: line
              # reaches a channel or the owner's "send <code>" is answered by
              # the agent instead of the queue. The doctor names the missing one
              # in the line quoted below, so one arm covers both.
              #
              # This direction ONLY. The opposite finding at :343 ("registration
              # adds hook X not listed in provides_hooks") means we registered
              # something EXTRA, which says nothing about ours being missing —
              # warning on it would put "directives may still reach channels" in
              # the boot log of a box where they are being stripped correctly.
              log "WARNING: $EMAIL_HOOK_PLUGIN did not register one of its hooks — EMAIL: directives may still reach channels, and approving a queued email from Telegram will not work. hermes plugins doctor said: $EMAIL_HOOK_REASON"
              ;;
            *" 0 hook(s)"*)
              # The one thing the name check cannot see: a box still carrying a
              # manifest that declares nothing — the boot before this change's
              # plugin.yaml lands. Nothing declared means no comparison and no
              # warning, so "it registered nothing at all" is the only evidence
              # left. Left-anchored on the space, which is what keeps it off the
              # "0" inside "10 hook(s)"; the flattened capture is what makes a
              # wrapped count line one string again.
              log "WARNING: $EMAIL_HOOK_PLUGIN did not register its hook — EMAIL: directives will still reach channels. hermes plugins doctor said: $EMAIL_HOOK_REASON"
              ;;
            *"registration failed"*)
              # The doctor said so in as many words, without an error verdict
              # to go with it. Kept as its own arm: it carries no `registrations:`
              # line, so neither of the two checks above can see it.
              log "WARNING: $EMAIL_HOOK_PLUGIN did not register its hook — EMAIL: directives will still reach channels. hermes plugins doctor said: $EMAIL_HOOK_REASON"
              ;;
            *"registrations:"*)
              # No error verdict, and the doctor did not say our hook is
              # missing — with the manifest declaring it, that IS the check.
              # The count is deliberately not consulted here: a plugin that
              # registers ours PLUS a second hook prints "2 hook(s)" and is
              # perfectly healthy, and matching `1 hook(s)` called that a defect
              # (while also reading "11 hook(s)" as a success — the bug this
              # change was opened for; it is gone because the count is gone).
              log "$EMAIL_HOOK_PLUGIN loaded and registered its outbound and inbound hooks"
              ;;
            *)
              # A report with no registration line at all. `format_text()` always
              # prints one, so this is a shape this script does not understand —
              # and an unread verdict is not a healthy one.
              log "WARNING: $EMAIL_HOOK_PLUGIN did not register its hook — EMAIL: directives will still reach channels. hermes plugins doctor said: $EMAIL_HOOK_REASON"
              ;;
          esac
        fi
        ;;
      *)
        # The doctor could not answer at all — a `hermes` too old for the
        # subcommand or for `--ci`, one that is not there (127) or not
        # executable (126). Reported as UNKNOWN rather than as a defect: saying
        # "directives will still reach channels" about a box where the hook is
        # registered and working is a false failure, and an operator who sees it
        # every boot stops reading the line that matters.
        log "NOTE: could not verify $EMAIL_HOOK_PLUGIN with 'hermes plugins doctor' — the plugin is installed and enabled, but whether its hook registered is unknown here. hermes said: $EMAIL_HOOK_DETAIL"
        ;;
    esac
  fi
fi
