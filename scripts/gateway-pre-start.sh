#!/usr/bin/env bash
# Ensure gateway config is valid before OpenClaw gateway starts.
#
# Previous versions of this script invoked `openclaw config set` once per
# key (7 keys × ~10 s CLI startup on Jetson = ~70 s of dead time between
# systemd "starting" and the gateway actually listening on LAN). During
# that window, the desktop's OpenClaw iframe polls gateway endpoints,
# gets refused, and renders a "Reload gateway" prompt. Clicking it
# worked because the delay had elapsed by then — user-hostile but
# functional.
#
# Now we do a single read-modify-write on openclaw.json in Python.
# Values that already match what the gateway expects don't get touched
# (so `meta.lastTouchedAt` doesn't flap on every restart), and the
# whole script completes in < 1 s. This shaves ~70 s off every gateway
# restart — not just first boot, but skill install/uninstall, Telegram
# reconfigure, AI-provider change, Local-only toggle, chat model
# switch, and crash-triggered restart.
set -euo pipefail
# When this pre-start began: one reading of /proc/uptime, the monotonic clock
# the step timings and the time budgets below are counted on (clawbox_now_ms
# says why not bash's own). Empty where it cannot be read, which then times
# from the first step.
read -r CLAWBOX_PRESTART_T0_UPTIME _ 2>/dev/null </proc/uptime || CLAWBOX_PRESTART_T0_UPTIME=""

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

CLAWBOX_HOME_DIR="${CLAWBOX_HOME_DIR:-${HOME:-/home/clawbox}}"
CLAWBOX_ROOT="${CLAWBOX_ROOT:-$CLAWBOX_HOME_DIR/clawbox}"
CLAWBOX_PORT="${CLAWBOX_PORT:-80}"
OPENCLAW_BIN="${OPENCLAW_BIN:-$CLAWBOX_HOME_DIR/.npm-global/bin/openclaw}"
# Every `openclaw` below that reads the config goes through this: the core
# refuses such a command while another process holds its state for offline
# maintenance and says to retry when it finishes (see the script). A call site
# spells it "${OPENCLAW_RETRY:-/usr/bin/env}", so a block run on its own still runs.
OPENCLAW_RETRY="$SCRIPT_DIR/openclaw-maintenance-retry.sh"
[ -x "$OPENCLAW_RETRY" ] || OPENCLAW_RETRY=/usr/bin/env
OPENCLAW_CONFIG="${OPENCLAW_CONFIG:-${CLAWBOX_OPENCLAW_HOME:-${OPENCLAW_HOME:-$CLAWBOX_HOME_DIR/.openclaw}}/openclaw.json}"
# Every `openclaw` below, and the scripts this one launches, must read and
# write THAT file. The CLI does not look at OPENCLAW_CONFIG: it takes
# OPENCLAW_CONFIG_PATH / OPENCLAW_STATE_DIR when set and otherwise derives
# its tree from OPENCLAW_HOME — which it reads as the ACCOUNT home, so the
# state lands in `$OPENCLAW_HOME/.openclaw`. ClawBox has always used that
# name for the .openclaw directory itself, and the updater exported it into
# this script: the CLI then built a second tree at ~/.openclaw/.openclaw/ and
# wrote the memory-search switch there while the real config stayed
# half-written (2026-09-04). The two canonical overrides win over
# OPENCLAW_HOME, and the misread name is dropped from the environment so no
# child can inherit it. Neither reaches the gateway: ExecStartPre's
# environment ends with it.
export OPENCLAW_CONFIG_PATH="$OPENCLAW_CONFIG"
# Assigned apart from the export: `export X="$(cmd)"` answers with export's
# own status, so a dirname that failed would have handed every child an EMPTY
# state dir behind a clean exit. As a plain assignment the substitution's
# status is the line's, and `set -e` stops this ExecStartPre on it instead.
OPENCLAW_STATE_DIR="$(dirname "$OPENCLAW_CONFIG")"
export OPENCLAW_STATE_DIR
# Doctor repairs STATE here, never the service: the gateway this script is the
# ExecStartPre of is ClawBox's own system unit, and systemd is mid-start of it.
# The pinned core's `doctor --fix` refuses maintenance outright unless it can
# account for the gateway's service itself, which on this box it cannot — see
# OPENCLAW_SERVICE_REPAIR_POLICY in install.sh for the whole of why. 2026.9.3
# brought the gate; the published 2026.9.4 tarball still reads the same
# variable (`dist/doctor-service-repair-policy-*.mjs`), so the escape still
# exists and is still the one this box needs. Exported
# rather than placed on the one call below because every `openclaw` this script
# runs is on the same footing.
export OPENCLAW_SERVICE_REPAIR_POLICY="external"
unset OPENCLAW_HOME
HOSTNAME_ENV="${HOSTNAME_ENV:-$CLAWBOX_ROOT/data/hostname.env}"

# ── The directories the core insists are private ───────────────────────────
# OpenClaw 2026.12.x refuses to start when a directory above its private temp
# root is writable by group or others and has no sticky bit: it tries the state
# fallback, then dies with "No safe directory is available" and the box shows
# nothing but the login page. Boxes provisioned with `umask 002` were left with
# ~/.cache and ~/.openclaw/tmp at 775 from the day they were installed, so the
# upgrade to 2026.12.6 bricked them: no gateway, the agent-database migration
# stopped at "1 of 2", and every later update refused with "recorded the
# migration as incomplete (degraded)". A customer cannot repair that from the
# UI, and the mode is not a preference — it is the mode the core requires. So
# it is corrected here, before the gateway starts, and said out loud once.
CLAWBOX_PRIVATE_DIRS=(
  "$CLAWBOX_HOME_DIR"
  "$CLAWBOX_HOME_DIR/.cache"
  "$OPENCLAW_STATE_DIR"
  "$OPENCLAW_STATE_DIR/tmp"
  # The core's preferred temp root. The override exists so the test suite can
  # point this at its own directory instead of the runner's /tmp.
  "${CLAWBOX_OPENCLAW_TMP_ROOT:-/tmp/openclaw}"
)
for _pdir in "${CLAWBOX_PRIVATE_DIRS[@]}"; do
  [ -d "$_pdir" ] || continue
  # A symlinked dir is followed by the core; chmod would change the link's
  # target under a name the core never checked.
  if [ -L "$_pdir" ]; then continue; fi
  _pmode="$(stat -c %a -- "$_pdir" 2>/dev/null || true)"
  case "$_pmode" in ''|*[!0-7]*) continue ;; esac
  # Group/other write with no sticky bit is exactly what the core rejects.
  if [ "$(( 0$_pmode & 0022 ))" -ne 0 ] && [ "$(( 0$_pmode & 01000 ))" -eq 0 ]; then
    if chmod go-w -- "$_pdir" 2>/dev/null; then
      echo "  Permissions: $_pdir was $_pmode, now $(stat -c %a -- "$_pdir" 2>/dev/null || echo unknown) — the gateway only starts where the group cannot write"
    else
      echo "  WARN: $_pdir is group-writable ($_pmode) and could not be changed; the gateway will refuse to start" >&2
    fi
  fi
done
unset _pdir _pmode
# ── End of the private-directory check ─────────────────────────────────────

# Pinned OpenClaw target — external plugins (e.g. @openclaw/codex) must stay
# locked to the same version as the core, or they drift ahead via @latest and
# crash at runtime against the pinned core. Read from the repo pin file, same
# source install.sh and updater.ts use. Empty = pin unknown, fall back to the
# unpinned alias (preserves old behaviour rather than risk skipping a repair).
OPENCLAW_TARGET=""
OPENCLAW_PIN_FILE="${OPENCLAW_PIN_FILE:-$CLAWBOX_ROOT/config/openclaw-target.txt}"
if [ -n "${OPENCLAW_PIN_VERSION:-}" ]; then
  OPENCLAW_TARGET="${OPENCLAW_PIN_VERSION}"
elif [ -f "$OPENCLAW_PIN_FILE" ]; then
  # `|| true`: the file exists, but a read can still fail (permissions, a
  # truncated mount), and under `set -euo pipefail` a failed pipeline in an
  # assignment aborts this ExecStartPre — which means no gateway at all. An
  # empty target is already a defined state here (see above); an aborted boot
  # is not. TASK-657.
  OPENCLAW_TARGET=$(head -1 "$OPENCLAW_PIN_FILE" 2>/dev/null | awk '{print $1}' || true)
  if [ -z "$OPENCLAW_TARGET" ]; then
    # Say it, for the same reason the two installer copies of this read do — and
    # here the empty value is not merely a missing pin. It also switches OFF the
    # codex version-skew guard below and turns CODEX_SPEC into the bare `codex`
    # alias, which this file's own comment says makes every Codex chat crash
    # with `createDiagnosticTraceContextFromActiveScope is not a function`.
    # Reaching a defined-but-costly state through a NEW silent route is what
    # needs the line.
    echo "  WARN: $OPENCLAW_PIN_FILE is empty or could not be read — continuing with no pinned OpenClaw target" >&2
  fi
fi

if [ ! -x "$OPENCLAW_BIN" ]; then
  exit 0
fi

# OpenClaw 2 (>= 2026.8) renamed the config homes this script writes:
# messages.tts -> tts, agents.defaults.imageGenerationModel ->
# agents.defaults.mediaModels.image, tools.media.audio.models ->
# tools.media.models (rows carry capabilities: ["audio"]), and retired
# gateway.controlUi.allowInsecureAuth / dangerouslyDisableDeviceAuth.
# v2 also REFUSES a config carrying the legacy keys once its own loader
# migration has produced the new ones, so writing the old names against a
# v2 gateway does not degrade politely — it kept this gateway from ever
# reporting ready. The INSTALLED core is the authority and the ONLY source:
# it is the process that will parse what this script writes. The pinned
# target is deliberately NOT a fallback — a partially failed update (repo
# synced, npm install not yet done) leaves pin=2026.8.1 with a 2026.7 core,
# and that is exactly the state in which the core cannot be read, so a pin
# fallback would fire precisely when it is wrong: v2 keys a v1 gateway
# refuses, and the controlUi auth switches v1 still needs deleted.
#
# Read from the core's own package.json -- the file the binary IS -- rather than
# by RUNNING it. Two reasons, and the second is TASK-657:
#
#   1. `openclaw --version` costs ~10 s on a Jetson (measured on a shipped Orin:
#      7904 ms and 8044 ms; the package.json read is 53 ms) and this is a
#      BLOCKING ExecStartPre. Both siblings that ask this same question already
#      refuse the CLI for exactly that reason and say so in writing --
#      scripts/ensure-local-embeddings.sh and src/lib/memory-shard.ts.
#   2. The old pipeline FAILED whenever the CLI could not answer: `grep -oE`
#      exits 1 on no match, a crashed binary or a node engine mismatch exits
#      non-zero, and `pipefail` carried either into the assignment, which under
#      `set -e` aborted the WHOLE pre-start. That box got no gateway and no chat
#      at all, with the only trace in the unit's failure -- while the paragraph
#      above was already written as though an empty result was what happened.
CLAWBOX_OPENCLAW_PKG="$(dirname "$OPENCLAW_BIN")/../lib/node_modules/openclaw/package.json"
CLAWBOX_OPENCLAW_EFFECTIVE="$(python3 - "$CLAWBOX_OPENCLAW_PKG" <<'PY' 2>/dev/null || true
import json, sys
try:
    v = json.load(open(sys.argv[1])).get("version")
except Exception:
    v = None
print(v if isinstance(v, str) else "")
PY
)"
# The manifest read accepted any non-empty string while the fallback below
# applied this regex, so the stricter of the two was the one almost never
# reached: a core whose version is not 20YY.M.P -- a dev or nightly build, a
# fork, an `npm i -g <git url>` install, a vendor rebuild -- yielded a non-empty
# value that sailed past the "write nothing" guard and picked v1 semantics for a
# core that may well be v2, whose loader then refuses the legacy names this
# script would write. A version that is not a date says nothing about the
# generation, so it must read as "unknown".
#
# ANCHORED, and the two sources are deliberately NOT graded alike. This one is
# a version FIELD, so the whole string has to be the version. The CLI fallback
# below reads a BANNER, where the version is one token among words this script
# does not control, so it can only extract -- which means a `--version` that
# happens to mention any other 20YY.M.P (a "built from" note, a schema warning
# on its own line) is taken at face value there. Tightening that arm needs the
# real banner of a shipped core measured on a box, not a guess: an anchor that
# is wrong by one space turns every healthy fallback into "cannot identify the
# core" and skips the whole pre-start fleet-wide, which is worse than the state
# it would close. Recorded rather than guessed at; the manifest is the source
# that answers on every ordinary box, and it is the one that is strict.
CLAWBOX_OPENCLAW_EFFECTIVE="$(printf '%s' "$CLAWBOX_OPENCLAW_EFFECTIVE" | grep -oE '^20[0-9]{2}\.[0-9]+\.[0-9]+' || true)"
# Second source, and time-boxed. `|| true` only rescues a CLI that RETURNS: a
# wedged `--version` (an import that never resolves, an fs stall, a SQLite lock)
# would hold ExecStartPre until TimeoutStartSec killed the unit, and
# Restart=always would then spend StartLimitBurst on a box that never comes up.
# 45 s, justified on this call's OWN measurement rather than on any precedent:
# `openclaw --version` costs 7.9-8.0 s on a shipped Orin, a cold first boot is
# the slow case, so the bound has to leave several multiples of that as headroom
# or it cuts off a HEALTHY core and makes the fallback useless exactly when it is
# needed. It also has to stay far inside the unit's own TimeoutStartSec=600, and
# running out of time here means skipping the whole pre-start (below), not
# aborting. `-k 5` because plain `timeout` sends SIGTERM only: a `--version` that
# ignores it would hold this ExecStartPre for the unit's entire start budget,
# which is precisely the outcome the bound exists to prevent.
if [ -z "$CLAWBOX_OPENCLAW_EFFECTIVE" ]; then
  CLAWBOX_OPENCLAW_EFFECTIVE="$(timeout -k 5 45 "$OPENCLAW_BIN" --version 2>/dev/null | grep -oE '20[0-9]{2}\.[0-9]+\.[0-9]+' | head -1 || true)"
fi
# And if the installed core cannot be identified at all, WRITE NOTHING. The pin
# is deliberately not a fallback here: a partially failed update (repo synced,
# npm install unfinished) is precisely the state in which the core cannot answer,
# and it is also the state in which the pin is ahead of the binary -- so guessing
# from it would write v2 keys a v1 gateway refuses AND permanently delete
# commands.ownerDisplay, gateway.tailscale.resetOnExit and
# agents.defaults.compaction.reserveTokensFloor, which nothing on the boot path
# re-adds. The config on disk booted this box before; leaving it alone is the
# only option here that cannot make a working box stop working. A box with no
# core at all already exited 0 a few lines above.
# An explicit CLAWBOX_OPENCLAW_V2 in the environment wins — the unit tests
# pin BOTH generations of this script against fixture configs, and they must
# not follow whatever the box's own pin file happens to say. It has to be
# checked BEFORE the give-up below, not after: with the `exit 0` above it, a
# pinned generation became a silent no-op on any box whose core could not be
# identified, while the comment here still said it wins.
if [ -z "${CLAWBOX_OPENCLAW_V2:-}" ]; then
  if [ -z "$CLAWBOX_OPENCLAW_EFFECTIVE" ]; then
    # Not a small skip. Everything below this line is skipped, and most of it is
    # not generation-sensitive at all, so the WARN has to name what this boot
    # does NOT re-apply rather than sound like "one rewrite was left out".
    echo "  WARN: cannot tell which OpenClaw generation is installed ($CLAWBOX_OPENCLAW_PKG carries no usable version and $OPENCLAW_BIN did not answer)." >&2
    echo "  WARN: leaving openclaw.json exactly as it is and starting the gateway on it." >&2
    echo "  WARN: this boot therefore does NOT re-apply the gateway auth token, the messaging-channel security pass, the gateway.controlUi.allowedOrigins rebuild (a changed LAN IP is not picked up), the @openclaw/codex plugin install and repair, the deepseek catalog patch, the CLAWBOX.md workspace guide, the MCP token seeding or the MCP registration reconcile." >&2
    exit 0
  fi
  CLAWBOX_OPENCLAW_V2=0
  if [ "$(printf '%s\n' 2026.8 "$CLAWBOX_OPENCLAW_EFFECTIVE" | sort -V | head -1)" = "2026.8" ]; then
    CLAWBOX_OPENCLAW_V2=1
  fi
fi
export CLAWBOX_OPENCLAW_V2

# ── Step timings, and the checks a start may take on trust ──────────────────
#
# Every gateway (re)start waits for this whole script, and a box log showed
# ~36 s of it on a start whose every check answered "already current" — the
# one a provider sign-in causes. Two things follow from that, both here:
#
# TIMINGS. Each step below is opened with `"${CLAWBOX_STEP:-:}" "<name>"`,
# which logs how long the step before it took ("  Timing: <step> <ms> ms"),
# and the EXIT trap logs the last one and the total. Called through the
# variable on purpose: the test suites run single sections of this file on
# their own, and in such a slice the call is `:` and does nothing.
#
# STAMPS. The checks that cost a CLI cold start whenever they run, whatever
# their answer — the Codex plugin's registry dependencies, the registry's "no
# Codex" on a Jetson with no Codex payload, the core's plugin-consent report and
# the Claude Code version report — ask
# scripts/gateway-pre-start-stamps.py whether the answer the last full check
# recorded still holds, and skip the CLI when it does. That helper says yes
# only when nothing the check reads has changed, the record is under a day
# old, this start is not systemd restarting the gateway after a failure, and
# the previous start reached `gateway ready` (its docstring has the whole
# list). A miss is today's full check, never a failure. CLAWBOX_PRESTART_FULL=1
# turns every reuse off.
CLAWBOX_STAMPS_PY="$SCRIPT_DIR/gateway-pre-start-stamps.py"
CLAWBOX_STAMPS_FILE="$CLAWBOX_ROOT/data/gateway-pre-start-stamps.json"
CLAWBOX_STAMPS_GUARD="$CLAWBOX_ROOT/data/openclaw-start-guard.json"
CLAWBOX_STAMPS_READY=0
if [ -f "$CLAWBOX_STAMPS_PY" ] && command -v python3 >/dev/null 2>&1; then
  CLAWBOX_STAMPS_READY=1
fi
# What the stamps let this start skip, for the closing timing line.
CLAWBOX_STAMPS_REUSED=""
CLAWBOX_STAMP_KEY=""
CLAWBOX_STAMP_VALUE=""
CLAWBOX_STAMP_WHY=""

# Ask whether a check may be skipped: `clawbox_stamp_check <step> <kind>
# [key inputs...]`. 0 = reuse CLAWBOX_STAMP_VALUE; 1 = run the full check, and
# remember its answer under CLAWBOX_STAMP_KEY (empty when there is no key).
clawbox_stamp_check() {
  local step="$1" kind="$2" out state reuse=()
  shift 2
  CLAWBOX_STAMP_KEY=""
  CLAWBOX_STAMP_VALUE=""
  CLAWBOX_STAMP_WHY=""
  [ "${CLAWBOX_STAMPS_READY:-0}" = "1" ] || return 1
  [ "${CLAWBOX_PRESTART_FULL:-0}" = "1" ] && reuse=(--no-reuse)
  out="$(timeout -k 5 20 python3 -I "$CLAWBOX_STAMPS_PY" check --step "$step" --kind "$kind" \
    --record "$CLAWBOX_STAMPS_FILE" --guard "$CLAWBOX_STAMPS_GUARD" \
    --script "$SCRIPT_DIR/gateway-pre-start.sh" \
    --core-pkg "$(dirname "$OPENCLAW_BIN")/../lib/node_modules/openclaw/package.json" \
    "${reuse[@]}" "$@" 2>/dev/null)" || return 1
  state="${out%%$'\t'*}"
  out="${out#*$'\t'}"
  CLAWBOX_STAMP_KEY="${out%%$'\t'*}"
  [ "$CLAWBOX_STAMP_KEY" = "-" ] && CLAWBOX_STAMP_KEY=""
  case "$out" in *$'\t'*) out="${out#*$'\t'}" ;; *) out="" ;; esac
  if [ "$state" = "hit" ]; then
    CLAWBOX_STAMP_VALUE="$out"
    CLAWBOX_STAMPS_REUSED="${CLAWBOX_STAMPS_REUSED:+$CLAWBOX_STAMPS_REUSED, }$step"
    return 0
  fi
  CLAWBOX_STAMP_WHY="$out"
  return 1
}

# Record a full check's answer: `clawbox_stamp_remember <step> <key> [value]`.
# Never fails the boot; a record that cannot be written is the next full check.
# The updater's run outside the unit (CLAWBOX_PRESTART_OUTSIDE_UNIT=1) records
# nothing: no gateway comes up on its answer, `doctor --fix` runs after it, and
# the unit's next start would take it on the proof of an older start.
clawbox_stamp_remember() {
  [ "${CLAWBOX_STAMPS_READY:-0}" = "1" ] && [ -n "${2:-}" ] || return 0
  [ "${CLAWBOX_PRESTART_OUTSIDE_UNIT:-0}" = "1" ] && return 0
  if ! timeout -k 5 20 python3 -I "$CLAWBOX_STAMPS_PY" remember --step "$1" --key "$2" --value "${3:-}" \
      --record "$CLAWBOX_STAMPS_FILE" >/dev/null 2>&1; then
    echo "  WARN: could not record the $1 check in $CLAWBOX_STAMPS_FILE; the next start runs it in full" >&2
  fi
  return 0
}

# A Jetson: the marker install.sh keys on and install-x64.sh refuses on. The x64
# desktop and the DGX Spark run this same script, and a check only a Jetson may
# take on trust (the registry's "no Codex") asks this first, so every other host
# runs it in full as before. CLAWBOX_TEGRA_RELEASE moves the marker for tests.
clawbox_jetson_appliance() {
  [ -f "${CLAWBOX_TEGRA_RELEASE:-/etc/nv_tegra_release}" ]
}

# Milliseconds on the box's MONOTONIC clock, into CLAWBOX_NOW_MS: /proc/uptime
# (CLOCK_BOOTTIME, "12345.67 …", so in 10 ms steps; `read` is a builtin, so no
# fork), or the reading of it given as $1. Not bash's SECONDS or EPOCHREALTIME,
# which are wall clock: the box has no battery-backed RTC, boots on the clock it
# saved at shutdown, and timesyncd steps it forward — half a day after a night
# off — while this script runs. On those, one cold boot logged a 12-hour "pre-start
# total" and handed both time budgets below 0 s, though systemd, which counts
# the unit's TimeoutStartSec on a monotonic clock, had used 40 s of it. Without
# /proc/uptime the wall clock is all there is.
#
# ONE clock per run, latched by the first reading in CLAWBOX_CLOCK: a run that
# began on the wall clock stays on it, and a run that began on /proc/uptime and
# then gets a reading it cannot use carries on from its last uptime reading by
# the wall clock (CLAWBOX_CLOCK_OFFSET_MS). Subtracting one clock from the
# other is off by the whole epoch, about 1.8e12 ms.
CLAWBOX_CLOCK=""
CLAWBOX_CLOCK_OFFSET_MS=0
clawbox_now_ms() {
  local up="${1:-}" rest wall us="${EPOCHREALTIME:-}"
  if [ -n "$us" ]; then
    us="${us/[.,]/}"
    wall=$(( 10#$us / 1000 ))
  else
    wall=$(( SECONDS * 1000 ))
  fi
  if [ "$CLAWBOX_CLOCK" != "wall" ]; then
    [ -n "$up" ] || read -r up rest 2>/dev/null </proc/uptime || up=""
    if [[ "$up" =~ ^[0-9]+\.[0-9]+$ ]]; then
      rest="${up#*.}00"
      CLAWBOX_NOW_MS=$(( 10#${up%%.*} * 1000 + 10#${rest:0:3} ))
      CLAWBOX_CLOCK=uptime
      CLAWBOX_CLOCK_OFFSET_MS=$(( CLAWBOX_NOW_MS - wall ))
      return 0
    fi
    [ -n "$CLAWBOX_CLOCK" ] || CLAWBOX_CLOCK=wall
  fi
  CLAWBOX_NOW_MS=$(( wall + CLAWBOX_CLOCK_OFFSET_MS ))
}
CLAWBOX_STEP_NAME="startup and version probe"
clawbox_now_ms "${CLAWBOX_PRESTART_T0_UPTIME:-}"
CLAWBOX_PRESTART_STARTED_MS="$CLAWBOX_NOW_MS"
CLAWBOX_STEP_STARTED_MS="$CLAWBOX_PRESTART_STARTED_MS"

# Whole seconds this pre-start has run on that clock, into
# CLAWBOX_PRESTART_ELAPSED_S: what the time budgets below take off the unit's
# ceiling. Called as "${CLAWBOX_ELAPSED:-:}", like the step marks, so a section
# run on its own counts none.
clawbox_prestart_elapsed() {
  clawbox_now_ms
  CLAWBOX_PRESTART_ELAPSED_S=$(( (CLAWBOX_NOW_MS - CLAWBOX_PRESTART_STARTED_MS) / 1000 ))
}
CLAWBOX_ELAPSED=clawbox_prestart_elapsed

# Close the step that is open and open the next one (an empty name opens none).
clawbox_step_mark() {
  clawbox_now_ms
  if [ -n "$CLAWBOX_STEP_NAME" ]; then
    echo "  Timing: $CLAWBOX_STEP_NAME $(( CLAWBOX_NOW_MS - CLAWBOX_STEP_STARTED_MS )) ms"
  fi
  CLAWBOX_STEP_NAME="${1:-}"
  CLAWBOX_STEP_STARTED_MS="$CLAWBOX_NOW_MS"
}
CLAWBOX_STEP=clawbox_step_mark

# The closing lines, on every exit. `set +e` first: under `set -e` a command
# failing inside an EXIT trap replaces the script's own exit status, and a
# timing line must never turn a good start into a failed one (or hide a bad one).
clawbox_prestart_finish() {
  local rc="$1"
  set +e
  clawbox_step_mark ""
  echo "  Timing: pre-start total $(( CLAWBOX_NOW_MS - CLAWBOX_PRESTART_STARTED_MS )) ms (exit $rc); reused instead of re-checked: ${CLAWBOX_STAMPS_REUSED:-nothing}"
  return 0
}
trap 'clawbox_prestart_finish "$?"' EXIT

# OpenClaw 2026.10 or later. What this script drives for the agent databases —
# the memory-index defaults (`memory.search.rememberAcrossConversations`,
# `memory.search.sources`), the DeepSeek `contextTokens` cap and the offline
# `doctor --session-sqlite/--state-sqlite compact` maintenance — is verified
# against the 2026.10 core and NOT against older ones, and a config key an older
# core does not know is a refused gateway, which the repair above (doctor --fix
# drops unknown keys) and the next pass (writes them again) would turn into a
# loop. A box can run this script on an older core: an update whose disk
# pre-flight refused the new core leaves the new ClawBox on the old one. Same
# precedence as CLAWBOX_OPENCLAW_V2: an explicit value wins; an unknown core is 0.
if [ -z "${CLAWBOX_OPENCLAW_2026_10:-}" ]; then
  CLAWBOX_OPENCLAW_2026_10=0
  if [ -n "${CLAWBOX_OPENCLAW_EFFECTIVE:-}" ] \
     && [ "$(printf '%s\n' 2026.10 "$CLAWBOX_OPENCLAW_EFFECTIVE" | sort -V | head -1)" = "2026.10" ]; then
    CLAWBOX_OPENCLAW_2026_10=1
  fi
fi
export CLAWBOX_OPENCLAW_2026_10

# OpenClaw 2026.11.5 RETIRED the heartbeat config: `agents.defaults.heartbeat`
# and `agents.entries.*.heartbeat` are no longer keys (a config that still holds
# one is invalid until `openclaw doctor --fix` has turned the monitor into an
# ordinary automation job and removed it), and a `config set` or `config unset`
# of them is refused. Same precedence as the two flags above: an explicit value
# wins; an unknown core is 0, which keeps the old behaviour.
if [ -z "${CLAWBOX_OPENCLAW_2026_11_5:-}" ]; then
  CLAWBOX_OPENCLAW_2026_11_5=0
  if [ -n "${CLAWBOX_OPENCLAW_EFFECTIVE:-}" ] \
     && [ "$(printf '%s\n' 2026.11.5 "$CLAWBOX_OPENCLAW_EFFECTIVE" | sort -V | head -1)" = "2026.11.5" ]; then
    CLAWBOX_OPENCLAW_2026_11_5=1
  fi
fi
export CLAWBOX_OPENCLAW_2026_11_5

# OpenClaw 2026.11.10 MOVED the self-learning settings: Skill Workshop is a
# bundled plugin, `skills.workshop` is no longer a key (a config that still holds
# it is invalid until `openclaw doctor --fix` has moved it to
# `plugins.entries.skill-workshop.config`), so the mode is read and written
# there. Same precedence as the flags above.
if [ -z "${CLAWBOX_OPENCLAW_2026_11_10:-}" ]; then
  CLAWBOX_OPENCLAW_2026_11_10=0
  if [ -n "${CLAWBOX_OPENCLAW_EFFECTIVE:-}" ] \
     && [ "$(printf '%s\n' 2026.11.10 "$CLAWBOX_OPENCLAW_EFFECTIVE" | sort -V | head -1)" = "2026.11.10" ]; then
    CLAWBOX_OPENCLAW_2026_11_10=1
  fi
fi
export CLAWBOX_OPENCLAW_2026_11_10

"${CLAWBOX_STEP:-:}" "start-loop recovery"

# ── Start-loop recovery: a database the core refuses at every start ─────────
#
# One session row the core refused in the default agent's database kept a box's
# gateway from starting, and `Restart=always` restarted it a dozen times in
# eight minutes with nothing in between ever changing. This is the in between:
# when the unit has restarted itself three times running and the gateway's own
# output names a database it refused, scripts/openclaw-db-maintenance.py
# (`start-guard`) runs the core's own repair (`doctor --fix`, then `doctor
# --session-sqlite recover`); if the next start still fails over a database it
# puts back that database's newest pre-update copy, setting the refused one
# aside. Nothing is deleted, and data/openclaw-start-guard.json says what was
# done, for the owner. On every other start it only records the start, and
# whether the last run reached `gateway ready` — which the rollback-copy
# clean-up at the end of this script waits for.
#
# FIRST, before anything else here touches the state, and with most of the
# unit's 600 s: a repair on a few GB of database takes minutes. 150 s are held
# back for the rest of this script on a box whose config the core already
# accepts. Every failure is a WARN: this never stops a start.
CLAWBOX_START_GUARD="$SCRIPT_DIR/openclaw-db-maintenance.py"
if [ "${CLAWBOX_OPENCLAW_2026_10:-0}" = "1" ] && [ -x "$OPENCLAW_BIN" ] && [ -f "$CLAWBOX_START_GUARD" ] \
  && command -v python3 >/dev/null 2>&1; then
  _sg_unit="${CLAWBOX_GATEWAY_UNIT:-clawbox-gateway.service}"
  # systemd's own count of automatic restarts since the unit was last started
  # by hand; anything that is not a number counts as none.
  _sg_restarts="$(systemctl show "$_sg_unit" -p NRestarts --value 2>/dev/null || true)"
  [[ "$_sg_restarts" =~ ^[0-9]+$ ]] || _sg_restarts=0
  _sg_ceiling="${CLAWBOX_PRESTART_CEILING_S:-600}"
  [[ "$_sg_ceiling" =~ ^[0-9]+$ ]] || _sg_ceiling=600
  "${CLAWBOX_ELAPSED:-:}"
  _sg_budget=$(( _sg_ceiling - 150 - ${CLAWBOX_PRESTART_ELAPSED_S:-0} ))
  if [ "$_sg_budget" -lt 0 ]; then _sg_budget=0; fi
  # The updater runs this script itself, outside the unit, and no gateway
  # starts from that run (CLAWBOX_PRESTART_OUTSIDE_UNIT=1): recorded as such,
  # so the unit's next start does not take it for the start before it.
  _sg_where=()
  [ "${CLAWBOX_PRESTART_OUTSIDE_UNIT:-0}" = "1" ] && _sg_where=(--outside-unit)
  _sg_rc=0
  timeout -k 10 "$(( _sg_budget + 30 ))" python3 -I "$CLAWBOX_START_GUARD" start-guard \
    --state-dir "$OPENCLAW_STATE_DIR" \
    --config "$OPENCLAW_CONFIG" \
    --data-dir "$CLAWBOX_ROOT/data" \
    --openclaw-bin "$OPENCLAW_BIN" \
    --unit "$_sg_unit" \
    --restarts "$_sg_restarts" \
    --budget-seconds "$_sg_budget" \
    "${_sg_where[@]}" || _sg_rc=$?
  if [ "$_sg_rc" -ne 0 ]; then
    echo "  WARN: start-loop recovery stopped (exit $_sg_rc); the gateway starts as it is" >&2
  fi
fi

"${CLAWBOX_STEP:-:}" "config check"

# ── First boot on a NEW OpenClaw core: make the config loadable again ───────
#
# THE INCIDENT (TASK-737). A customer box was dark for 25 hours after the
# 2026.7.1 → 2026.8.1 core upgrade. OpenClaw 2026.8 does not migrate a 2026.7
# config on load: its startup guard runs the preflight with
# `migrateLegacyConfig: false` and exits 78 with `Unrecognized keys`. The
# migrations exist (`LEGACY_CONFIG_MIGRATIONS`, "applied by doctor") but only
# `openclaw doctor --fix` performs them, and nothing on the boot path ran it
# for THIS reason — the auth-profile block below is gated on its own sentinel,
# and the updater's call happens after the gateway has already failed.
#
# HARNESS FIRST, TWICE OVER. The question "will the core load this?" is asked
# of the core in its own machine-readable form — `openclaw config validate
# --json` answers `{valid, path, issues[]}` — and the repair is the core's own
# `doctor --fix`. No rename table lives here: the moves the 2026.8 core makes
# are its business, and a table in this file would be a second, staler copy of
# it. The human `config validate` output is NOT parsed: it goes to stderr and
# marks each issue with a themed `×` that any `FORCE_COLOR` in the environment
# repaints, so it is presentation, not a contract.
#
# AND THE THING THAT BLOCKS THE REPAIR. Measured against 2026.8.1 on
# 2026-09-06: with a legacy `exec-approvals.json` in the state directory,
# `doctor --fix` exits 1 having migrated NOTHING, and its last line is `Legacy
# exec approvals exist at … Run \`openclaw doctor --fix\`` — advice for the
# command that just ran. The core's gate throws on the file's mere PRESENCE,
# so its contents do not matter to it; move the file aside and the same
# command exits 0 and migrates everything. It is therefore cleared FIRST, and
# only when it provably holds no decision of the owner's.
#
# COST. Gated on a fingerprint of the config the core last ACCEPTED and the
# core that accepted it, so a steady box pays nothing; a core bump or a
# rewrite of openclaw.json costs one `config validate`. The stamp is written
# only on an accepted config, so a failed repair is retried next boot rather
# than remembered as done.
#
# BUDGET. This is a blocking ExecStartPre under `TimeoutStartSec=600`
# (config/clawbox-gateway.service) and the rest of this script's own bounds
# already add up to well over half of it — the version probe, two plugin
# installs, the codex install and enable, the deepseek installs and the
# auth-profile doctor below. What this block adds is 65 + 180 + 65 = 310 s ONCE
# THE DOCTOR EXITS, plus TASK-754's 25 + 35 + 65 = 125 s post-migration check —
# 435 s in all — and only on a box whose config the core actually refuses; an
# accepted config costs one probe. That check is answered ONCE per config, both
# ways, so a `Restart=always` unit on a box in either state pays it on one boot
# rather than on every five seconds.
# The two validate bounds carry a 5 s `-k` grace each, like every other CLI
# bound in this file, because plain `timeout` sends SIGTERM only and a validator
# that ignored it would hold this ExecStartPre for the unit's whole start budget.
# The doctor bound is SIGTERM-only, deliberately: a SIGKILL mid-import is how a
# half-finished `exec-approvals.json.doctor-importing` claim gets left behind,
# which blocks every later doctor exactly as the original file does. So 435 s is
# not an upper bound on the doctor arm — `TimeoutStartSec=600` is its real
# ceiling, and that is the trade taken on purpose. A killed ExecStartPre is a
# unit START failure, which `RestartPreventExitStatus=78` does not cover, which
# is why the 125 s is bounded on each of its three legs and remembered after the
# first boot that spends it.
CLAWBOX_CONFIG_VALIDATED_STAMP="$CLAWBOX_ROOT/data/openclaw-config-validated"
# What the core still refuses AFTER its own migrations, remembered against the
# same fingerprint the stamp uses — see `clawbox_core_residual_issues`.
CLAWBOX_POST_MIGRATION_ISSUES="$CLAWBOX_ROOT/data/openclaw-post-migration-issues"
# The two names the core's gate refuses on, in ONE place because three things
# read them: the clearing loop below, the blocker test, and the sentence that
# names the file to the owner. doctor renames the file to the
# `.doctor-importing` claim for the duration of an import, so a killed import
# leaves one behind that refuses every later doctor exactly as the original does.
CLAWBOX_EXEC_APPROVALS_FILE="$OPENCLAW_STATE_DIR/exec-approvals.json"
CLAWBOX_EXEC_APPROVALS_CLAIM="$CLAWBOX_EXEC_APPROVALS_FILE.doctor-importing"

# Does this approvals file hold a decision of the OWNER's?
# 0 = provably none, 1 = yes, 2 = cannot tell. Only 0 may lead to a move.
clawbox_exec_approvals_hold_a_decision() {
  python3 - "$1" <<'PY'
import json, sys
try:
    raw = open(sys.argv[1], "rb").read()
except Exception:
    sys.exit(2)
# A zero-byte file is what a power cut mid-write leaves. It carries no
# approval, and the core's gate refuses to migrate while it exists — so it is
# the one shape that must not be left alone.
if raw.strip() == b"":
    sys.exit(0)
try:
    doc = json.loads(raw)
except Exception:
    sys.exit(2)
if not isinstance(doc, dict):
    sys.exit(2)
# `socket` is MACHINE state, not a decision: the core fills socket.path and a
# fresh socket.token into every file it persists, with no owner involvement,
# and regenerates both on its next write. Reading that as an approval is what
# would make this repair decline to fire on the shape a real box carries.
socket = doc.get("socket")
if socket is not None and not isinstance(socket, dict):
    sys.exit(2)
if isinstance(socket, dict) and set(socket) - {"path", "token"}:
    sys.exit(1)
# These two are where a decision can live.
for key in ("defaults", "agents"):
    node = doc.get(key)
    if node in (None, {}, []):
        continue
    sys.exit(1)
# Anything the core added that this predicate does not understand is content.
if set(doc) - {"version", "socket", "defaults", "agents"}:
    sys.exit(1)
sys.exit(0)
PY
}

# Which approvals file is still blocking `openclaw doctor`, if any.
#
# Read from the FILESYSTEM rather than remembered from the clearing loop above:
# every file that loop could clear is gone by the time this is asked, so what is
# left is exactly what stops doctor — whether it holds a real approval or could
# not be read at all. Echoes the first blocking path; exit 1 when there is none.
clawbox_exec_approvals_blocker() {
  local f
  for f in "$CLAWBOX_EXEC_APPROVALS_FILE" "$CLAWBOX_EXEC_APPROVALS_CLAIM"; do
    if [ -e "$f" ]; then
      printf '%s' "$f"
      return 0
    fi
  done
  return 1
}

# What the core says about this config, in the core's own words.
# Echoes `accepted`, `refused<TAB><issues>` or `unknown<TAB><why>`.
#
# `$1` asks about ANOTHER file — the migration preview below has the core judge
# a copy without openclaw.json being touched. With no argument the box's own
# config is the subject, which is every other caller.
clawbox_core_config_verdict() {
  local out rc=0
  out="$(OPENCLAW_CONFIG_PATH="${1:-$OPENCLAW_CONFIG}" timeout -k 5 60 "${OPENCLAW_RETRY:-/usr/bin/env}" "$OPENCLAW_BIN" config validate --json 2>/dev/null)" || rc=$?
  # EXIT 0 IS ACCEPTANCE unless the core's own payload contradicts it
  # (TASK-741). Requiring stdout to parse as JSON on TOP of a zero exit made a
  # core that exits 0 with empty, banner-prefixed or non-JSON output answer
  # `unknown` — which skips the stamp and puts every single gateway start of a
  # healthy box through a `config validate` and a WARN, for ever. Latent rather
  # than live (measured on 2026.8.1, a valid config gives 75 bytes of pure
  # JSON), and the shell parser below is stricter than the TypeScript one, which
  # slices between the first `{` and the last `}`.
  #
  # But NOT "exit 0 and never look": this stamp is durable, so a core exiting 0
  # while printing `{"valid": false}` would be recorded as accepted and never
  # asked again — a false success that outlives the boot. The payload is read on
  # both exits and an explicit `valid: false` wins, whatever the exit code said.
  #
  # Anything other than 0 or 1 (124 the bound fired, 126/127 nothing to run, a
  # crash) is NOT an answer about the config, and reporting one as a refusal
  # would spend 180 s of doctor on every start of a box whose config is fine.
  case "$rc" in
    0|1) ;;
    # The retry wrapper's own answer: the core was still finishing maintenance
    # on its state at the end of its window. Busy, not a verdict.
    75) printf 'unknown\tOpenClaw was still finishing maintenance on its state\n'; return 0 ;;
    *) printf 'unknown\tthe validator did not answer (exit %s)\n' "$rc"; return 0 ;;
  esac
  CLAWBOX_VERDICT_JSON="$out" CLAWBOX_VERDICT_RC="$rc" python3 <<'PY'
import json, os, re, sys

# Exit 0 with no readable verdict is still acceptance: the exit code IS the
# answer, and a banner is not a contradiction. Exit 1 with no readable verdict
# is `unknown` — a refusal we cannot state is not one worth spending 180 s of
# doctor on, and the gateway's own exit 78 remains the authority either way.
_accepted_on_zero = os.environ.get("CLAWBOX_VERDICT_RC") == "0"


def _no_verdict(why):
    print("accepted" if _accepted_on_zero else "unknown\t" + why)
    sys.exit(0)


try:
    doc = json.loads(os.environ.get("CLAWBOX_VERDICT_JSON") or "")
except Exception:
    _no_verdict("the validator did not answer in JSON")
if not isinstance(doc, dict) or "valid" not in doc:
    _no_verdict("the validator's answer carried no verdict")
if doc.get("valid") is not False:
    # A zero exit with a positive verdict is the ordinary healthy answer. A
    # NON-zero exit whose payload says the config is valid is the CLI
    # contradicting itself, and neither half is worth a stamp or a doctor run:
    # say so and ask again next boot.
    _no_verdict("the validator's exit code and its verdict disagree")
# The core's maintenance refusal arrives as `valid: false` on `<root>` ("read
# failed … undergoing offline maintenance; retry when it finishes"). It says who
# holds the state, not what is wrong with the config: no verdict, never a
# refusal worth 180 s of doctor.
if any(
    isinstance(issue, dict)
    and re.search(r"retry (?:when it|after maintenance) finishes", str(issue.get("message", "")), re.I)
    for issue in doc.get("issues") or []
):
    print("unknown\tOpenClaw's state was under offline maintenance")
    sys.exit(0)
parts = []
for issue in doc.get("issues") or []:
    if not isinstance(issue, dict):
        continue
    text = ": ".join(str(x) for x in (issue.get("path"), issue.get("message")) if x)
    if text:
        parts.append(text)
print("refused\t" + ("; ".join(parts) or "the core gave no reason"))
PY
}

# A stamp is a record of a FILE this core accepted, so a later rewrite of that
# file — this script's own python pass below, or a boot on a core one
# generation back that writes the legacy names again — invalidates it and the
# next boot asks again.
clawbox_config_fingerprint() {
  printf '%s %s' "$CLAWBOX_OPENCLAW_EFFECTIVE" \
    "$(stat -c '%s %Y' "$OPENCLAW_CONFIG" 2>/dev/null || echo 'unknown')"
}

clawbox_stamp_read() {
  [ -f "$CLAWBOX_CONFIG_VALIDATED_STAMP" ] || return 0
  head -n1 "$CLAWBOX_CONFIG_VALIDATED_STAMP" 2>/dev/null || true
}

# The node this box runs the core with, found the way the bundle is found.
#
# The bundle is located relative to `$OPENCLAW_BIN`, and the interpreter has to
# be located the same way or the two disagree about which install is meant.
# `config/clawbox-gateway.service` sets its PATH to systemd's default
# (`/usr/local/sbin:…:/bin`) plus ~/.local/bin for the Codex CLI — and an nvm or
# tool-cache node, the layout where `node` and `openclaw` share ONE bin
# directory, is not on it. Measured 2026-09-07: the CI runner for this repo is
# bun-only and has no `/usr/bin/node` at all, which made this whole arm a silent
# no-op there while it worked on the box.
#
# Order: the node beside the core's own bin, then the interpreter its entry
# point names when that is a real path rather than `/usr/bin/env node`, then the
# PATH. Echoes nothing and exits 1 when there is none — the caller says so.
clawbox_node_bin() {
  local sibling entry shebang interp
  sibling="$(dirname "$OPENCLAW_BIN")/node"
  if [ -x "$sibling" ]; then
    printf '%s' "$sibling"
    return 0
  fi
  entry="$(readlink -f "$OPENCLAW_BIN" 2>/dev/null || printf '%s' "$OPENCLAW_BIN")"
  shebang="$(head -n1 "$entry" 2>/dev/null || true)"
  case "$shebang" in
    "#!"/*)
      interp="${shebang#\#!}"
      interp="${interp%% *}"
      case "$interp" in
        */node)
          if [ -x "$interp" ]; then
            printf '%s' "$interp"
            return 0
          fi
          ;;
      esac
      ;;
  esac
  command -v node 2>/dev/null || return 1
}

# WHAT THE CORE STILL REFUSES AFTER IT HAS DONE EVERYTHING IT KNOWS (TASK-754).
#
# THE 25-HOUR OUTAGE WAS A DIAGNOSIS PROBLEM, not a missing repair. Measured on
# 2026.8.1, in throwaway homes, with a legacy `exec-approvals.json` holding a
# real approval present throughout:
#
#   * a 2026.7 config whose migrated form VALIDATES — `openclaw gateway run`
#     migrates it ITSELF and reaches `ready`. The core's own automatic startup
#     config repair (`planStartupConfigRepair` / `commitStartupConfigRepair`)
#     does it, and the approvals file does not stop it, because it is not doctor.
#   * a 2026.7 config whose migrated form does NOT validate — exit 78, config
#     untouched, with or without the approvals file.
#
# So there is nothing for this script to carry across: where that would help,
# the core has already done it; where it would not, running the same table
# produces the same refusal. What NOBODY on the box does is say which key is
# actually in the way. The gateway names the PRE-migration keys —
# `agents.defaults: Unrecognized keys: "memorySearch", "imageGenerationModel"`,
# `messages: Unrecognized key: "tts"` — every one of which the core would have
# handled, while the one that really blocks it (`tts.voiceId`, which arrives at
# the top level verbatim because `voiceId` is renamed only inside provider
# scopes) is never mentioned. The incident's manual repair had to work that out
# by hand, and the box was dark for 25 hours.
#
# So this asks the core, with the core's own migrations, and reports the
# REMAINDER. It reads openclaw.json and writes nothing beside it: the preview it
# builds lives in a private directory under TMPDIR, removed on every path here
# and by the OS if this process is killed.
#
# It also answers the OTHER question that decides what to say. When the core
# ACCEPTS what its own migrations make of the file, the gateway is not going to
# exit 78 at all — its startup repair applies them — so the caller must not
# print the refusal sentence or ask the owner to move his approvals file aside.
# That is a distinct answer (exit 2), not an absence of one.
#
# HARNESS FIRST. `applyLegacyDoctorMigrations` is read out of the INSTALLED
# bundle and RUN — the same function `planStartupConfigRepair` and
# `migrateLegacyConfig` call — found by its own declaration text and picked out
# of the chunk by function name, because a bundle renames the export binding
# (`applyLegacyDoctorMigrations as A`) and not the declaration. No rename table
# lives in this file: a copy of the moves here would be a second, staler one.
# A bundle that cannot be read reports nothing.
#
# WHAT IT IS NOT. Not doctor: `doctor --fix` runs these migrations and THEN
# strips the keys the v2 schema does not recognise (`stripUnknownConfigKeys`,
# with the active auth profile protected) — measured, it reported removing
# `tts.voiceId` on the incident's own shape. Naming a key of the owner's and
# deleting it are different decisions, and this only names it.
#
# COST. Only on a box the core refuses and doctor did not repair — which
# includes a box the core is about to repair by itself at gateway start, since
# nothing knows that until this asks — and once per config: BOTH answers are
# remembered against the same fingerprint the acceptance stamp uses, so a
# `Restart=always` unit does not pay 25 + 35 + 65 = 125 s a boot for ever, while
# the sentence is still printed on every boot. Any rewrite of the file or a core
# bump asks again.
#
# `$include`: stood down, the way the core's own startup repair stands down —
# the file on disk is not the whole config, so a preview built from it alone
# would name keys an included file may already answer for.
clawbox_core_residual_issues() {
  local node_bin core_dist core_chunks preview_dir preview preview_why verdict remembered fingerprint child_rc child_why

  fingerprint="$(clawbox_config_fingerprint)"
  remembered="$(head -n1 "$CLAWBOX_POST_MIGRATION_ISSUES" 2>/dev/null || true)"
  case "$remembered" in
    "$fingerprint$(printf '\t')"*)
      remembered="${remembered#*$'\t'}"
      case "$remembered" in
        accepted) return 2 ;;
        refused"$(printf '\t')"*) printf '%s' "${remembered#*$'\t'}"; return 0 ;;
      esac
      ;;
  esac

  # A cheap pre-filter only — the AUTHORITATIVE test is in the node child
  # below, which tests the DECODED key the way the core's own
  # `containsConfigIncludeDirective` does. JSON may spell the same key
  # `"\u0024include"`, which no grep over the raw bytes can see.
  if grep -qF '"$include"' "$OPENCLAW_CONFIG" 2>/dev/null; then
    return 1
  fi
  node_bin="$(clawbox_node_bin || true)"
  if [ -z "$node_bin" ]; then
    # Said, not swallowed, and FAIL CLOSED: nothing is written and the caller's
    # honest refusal line still stands. A diagnosis that disappears silently is
    # one nobody knows to ask for.
    echo "  NOTE: no node beside $OPENCLAW_BIN and none on PATH, so what the core still refuses AFTER its own migrations could not be worked out here" >&2
    return 1
  fi
  # Same derivation as the package.json read at the top of this file: the bin is
  # npm's symlink into `../lib/node_modules/openclaw`.
  core_dist="$(dirname "$OPENCLAW_BIN")/../lib/node_modules/openclaw/dist"
  # `grep -rl` rather than a chunk name: every one of them is content-hashed and
  # changes with each core build. Bounded, and a SIGPIPE from `head` closing the
  # pipe is not a failure to report.
  #
  # BOTH module extensions, because which one a chunk gets is the bundler's
  # decision and it has already changed once. Counted over the whole `dist/`
  # tree: 2026.8.1 is 7,219 `*.js` and 1 `*.mjs`; 2026.9.3 is 1,731 `*.js` and
  # 5,383 `*.mjs`; the 2026.9.4 pin is 1,784 `*.js` and 5,477 `*.mjs` — and on
  # both 9.x cores this declaration is in no `*.js` file at all (counted on the
  # published tarballs, TASK-1088). Still an allow-list rather than every file,
  # so a `.d.ts` declaration or a `.map` carrying the same text as DATA is never
  # a candidate to import.
  #
  # A LIST, not a first hit, because the declaration is in TWO files on both
  # cores: the library chunk that exports it, and `dist/worker/worker.mjs` — a
  # 44 MB worker ENTRY POINT that exports nothing and runs the worker at import
  # (it exits non-zero on a closed stdin and blocks on an open one). With
  # `--include='*.js'` alone that file was out of reach by accident of its
  # extension; now that both extensions are searched, which of the two `grep`
  # emits first is filesystem traversal order — inode and readdir, changed by
  # any reinstall, rsync, image copy or restore — so a first-hit pick would be
  # a coin toss between the answer and a 30 s timeout, on 2026.8.1 as much as on
  # 2026.9.3. The child below settles it by what a module actually EXPORTS and
  # tries the smallest file first, so an entry point is never imported while a
  # library chunk can answer.
  core_chunks=""
  if [ -d "$core_dist" ]; then
    core_chunks="$(timeout -k 5 20 grep -rlF --include='*.js' --include='*.mjs' 'function applyLegacyDoctorMigrations(' "$core_dist" 2>/dev/null | head -n 5 || true)"
  fi
  if [ -z "$core_chunks" ]; then
    echo "  NOTE: the installed core's own migration table could not be read from $core_dist, so what it still refuses AFTER those migrations could not be worked out here" >&2
    return 1
  fi

  # OUTSIDE THE STATE DIRECTORY, deliberately. The preview is never renamed into
  # place — it exists only to be read — so it does not need to share a
  # filesystem with openclaw.json, and putting it beside openclaw.json means a
  # SIGTERM in the ~100 s this function can take (TimeoutStartSec firing, a
  # `systemctl stop`, a reboot) leaves a full copy of the config in the state
  # directory that only a boot with the same pid would ever clear. A private
  # 0700 directory under TMPDIR is removed on every path here and by the OS if
  # this process is killed before any of them.
  preview_dir="$(mktemp -d "${TMPDIR:-/tmp}/clawbox-config-preview-XXXXXX" 2>/dev/null)" || return 1
  preview="$preview_dir/openclaw.json"
  # `cp -p`, so the preview carries the config's own mode: it holds the same
  # secrets for as long as it exists.
  cp -p "$OPENCLAW_CONFIG" "$preview" 2>/dev/null || { rm -rf "$preview_dir"; return 1; }
  # Why the child could not answer, written by the child INSIDE the same 0700
  # directory and removed with it. Two outcomes are deliberately wordless (exit
  # 3): a `$include`, and migrations that changed nothing — both are this arm
  # standing down over a box that is not broken. Everything else that stops the
  # table from RUNNING is a thing nobody would otherwise know to ask about.
  preview_why="$preview_dir/why"
  child_rc=0
  CLAWBOX_PREVIEW_CHUNKS="$core_chunks" \
    CLAWBOX_PREVIEW_IN="$OPENCLAW_CONFIG" \
    CLAWBOX_PREVIEW_OUT="$preview" \
    CLAWBOX_PREVIEW_WHY="$preview_why" \
    timeout -k 5 30 env -u OPENCLAW_HOME -u OPENCLAW_CONFIG_PATH -u OPENCLAW_STATE_DIR \
    "$node_bin" --input-type=module -e '
    import { readFileSync, statSync, writeFileSync } from "node:fs";
    import { pathToFileURL } from "node:url";
    const why = (text) => {
      try {
        writeFileSync(process.env.CLAWBOX_PREVIEW_WHY, String(text).replace(/\s+/g, " ").slice(0, 400));
      } catch { /* the NOTE degrades to a bare one; the exit code still stands */ }
    };
    // SMALLEST FILE FIRST, and the pick settled by what a module EXPORTS rather
    // than by the order the filesystem handed the candidates back. The library
    // chunk that exports the function is kilobytes; the worker entry point that
    // merely inlines it is tens of megabytes and runs the worker when imported,
    // so this order means it is never imported while a real chunk can answer,
    // and a chunk that does not export it is skipped instead of ending the run.
    const candidates = (process.env.CLAWBOX_PREVIEW_CHUNKS || "")
      .split("\n")
      .filter(Boolean)
      .map((file) => {
        let size = Number.POSITIVE_INFINITY;
        try { size = statSync(file).size; } catch { /* unreadable: try it last */ }
        return { file, size };
      })
      .sort((a, b) => a.size - b.size);
    let apply;
    const rejected = [];
    for (const candidate of candidates) {
      try {
        const mod = await import(pathToFileURL(candidate.file).href);
        const found = Object.values(mod).find(
          (value) => typeof value === "function" && value.name === "applyLegacyDoctorMigrations",
        );
        if (found) { apply = found; break; }
        rejected.push(candidate.file + ": exports no applyLegacyDoctorMigrations");
      } catch (error) {
        rejected.push(candidate.file + ": " + ((error && error.message) || String(error)));
      }
    }
    if (!apply) {
      why("no candidate chunk could be run: " + rejected.join("; "));
      process.exit(1);
    }
    // Read APART from the arm below, so a config that is not JSON is never
    // reported as the core migration table throwing: it never ran. (No
    // apostrophes anywhere in this child: it is a single-quoted shell string,
    // and one would end it mid-program.)
    let raw;
    try {
      raw = JSON.parse(readFileSync(process.env.CLAWBOX_PREVIEW_IN, "utf8"));
    } catch (error) {
      why("the config could not be read as JSON: " + ((error && error.message) || String(error)));
      process.exit(1);
    }
    try {
      // The same test `containsConfigIncludeDirective` makes in the core, on
      // the DECODED document: a `$include` may be written `"\u0024include"` in
      // JSON, which the shell pre-filter cannot see, and a preview built from
      // one file alone would name keys an included file may already answer for.
      const hasInclude = (value) => {
        if (Array.isArray(value)) return value.some(hasInclude);
        if (!value || typeof value !== "object") return false;
        if (Object.hasOwn(value, "$include")) return true;
        return Object.values(value).some(hasInclude);
      };
      if (hasInclude(raw)) process.exit(3);
      const result = apply(raw, { authoredRaw: raw, resolvedRaw: raw });
      // `{next: null, changes: []}` is the core saying it changed NOTHING, and
      // it says it in no other case. A preview built from the file anyway would
      // be byte-identical to the one the core has just refused, so its verdict
      // can only repeat the issues the caller printed one line earlier — a
      // second, longer copy of the sentence this whole arm exists to shorten,
      // bought with another 65 s of a blocking ExecStartPre.
      if (!result || !result.next) process.exit(3);
      writeFileSync(process.env.CLAWBOX_PREVIEW_OUT, JSON.stringify(result.next, null, 2) + "\n");
      // Exited explicitly rather than by letting the loop drain: this imports a
      // real bundle chunk and everything it pulls in, and the day one of those
      // registers a timer at module scope the bound above would fire over an
      // answer that was already written.
      process.exit(0);
    } catch (error) {
      why("the core migration table threw: " + ((error && error.message) || String(error)));
      process.exit(1);
    }
  ' >/dev/null 2>&1 || child_rc=$?
  if [ "$child_rc" -ne 0 ]; then
    if [ "$child_rc" -ne 3 ]; then
      child_why="$(head -c 400 "$preview_why" 2>/dev/null | tr '\n\t' '  ' || true)"
      # `timeout` kills the child before it can write a reason, and that case is
      # the one worth naming out of all of them: it is what an entry point or a
      # chunk that blocks at module scope looks like from out here.
      case "$child_rc" in
        124|137) child_why="${child_why:-killed after 30 s without answering}" ;;
      esac
      echo "  NOTE: the installed core's own migration table could not be run${child_why:+ ($child_why)}, so what it still refuses AFTER those migrations could not be worked out here" >&2
    fi
    rm -rf "$preview_dir"
    return 1
  fi

  verdict="$(clawbox_core_config_verdict "$preview")"
  rm -rf "$preview_dir"
  case "$verdict" in
    # THE CORE WOULD LOAD THE MIGRATED FILE, so its own automatic startup repair
    # will produce it when the gateway starts — measured. There is no remainder,
    # and the caller must not say the gateway will exit 78 over a box that is
    # about to come up. Answered apart from "could not tell", because those two
    # lead to opposite sentences.
    accepted*) clawbox_remember_residual "$fingerprint" "accepted"; return 2 ;;
    refused"$(printf '\t')"*) ;;
    # A validator that could not run says nothing about the config, and is not
    # remembered: it is a fact about this boot, not about this file.
    *) return 1 ;;
  esac
  # Collapsed to one line before it is remembered: the record is read back with
  # `head -n1`, so an issue message carrying a newline would be replayed as its
  # first fragment on every later boot.
  verdict="$(printf '%s' "${verdict#*$'\t'}" | tr '\n\t' '  ')"
  clawbox_remember_residual "$fingerprint" "refused$(printf '\t')$verdict"
  printf '%s' "$verdict"
}

# The answer above, kept against the fingerprint that produced it.
#
# Both outcomes are remembered, not only the refusal: a box whose config the
# core would migrate on its own must not pay 125 s of grep, node and validate on
# every restart of a `Restart=always` unit to be told the same thing.
#
# NOT remembered when the core could not be identified — `clawbox_config_fingerprint`
# then carries an empty version, and two boots that both failed the version probe
# across a core bump would share a key. And the answer depends on the PLUGIN set
# as well as the file (`config validate` validates with plugins), which this key
# does not cover: the codex and deepseek installs further down this script can
# make a key valid that was named here on an earlier boot. A stale sentence is
# the cost; it is corrected by the next write of openclaw.json, which this same
# script performs on any boot that changes anything.
clawbox_remember_residual() {
  case "$1" in ""|" "*) return 0 ;; esac
  mkdir -p "$(dirname "$CLAWBOX_POST_MIGRATION_ISSUES")" 2>/dev/null || true
  if ! printf '%s\t%s\n' "$1" "$2" > "$CLAWBOX_POST_MIGRATION_ISSUES" 2>/dev/null; then
    echo "  WARN: could not record $CLAWBOX_POST_MIGRATION_ISSUES — this boot's post-migration check will be repeated on every gateway start" >&2
  fi
}

clawbox_stamp_write() {
  mkdir -p "$(dirname "$CLAWBOX_CONFIG_VALIDATED_STAMP")" 2>/dev/null || true
  if ! printf '%s\n' "$(clawbox_config_fingerprint)" > "$CLAWBOX_CONFIG_VALIDATED_STAMP" 2>/dev/null; then
    # Not fatal, but not silent either: without the stamp every gateway start
    # pays for a `config validate` it did not need, and "a steady box pays
    # nothing" quietly stops being true with nothing in the log to say why.
    echo "  WARN: could not record $CLAWBOX_CONFIG_VALIDATED_STAMP — this boot's config validation will be repeated on every gateway start" >&2
  fi
}

# THE APPROVALS BLOCKER IS CLEARED ON EVERY BOOT, not only on a core bump
# (TASK-741). It used to live inside the config-fingerprint gate below, and the
# two are gated on different facts: the blocker is an AUTH/STATE problem and the
# stamp is a record about the CONFIG. A box whose config is already stamped —
# every box that has booted once since its core bump — therefore kept its
# blocker for ever, silently, and every later `doctor --fix` on that box (the
# auth-profile migration below, `install.sh`'s, the updater's, the AI-models
# configure route's) exited 1 having migrated nothing. Two `[ -e ]` tests is
# what a box with no blocker pays for this.
if [ "$CLAWBOX_OPENCLAW_V2" = "1" ] && [ -x "$OPENCLAW_BIN" ]; then
  # Both names block the core's gate — see where they are defined above.
  for _ea_file in "$CLAWBOX_EXEC_APPROVALS_FILE" "$CLAWBOX_EXEC_APPROVALS_CLAIM"
  do
    [ -e "$_ea_file" ] || continue
    # Captured, not read from `$?` after a bare call: under `set -e` a bare
    # call answering "holds a decision" (exit 1) would abort the whole
    # pre-start, which is the opposite of leaving the owner's file alone.
    _ea_verdict=0
    clawbox_exec_approvals_hold_a_decision "$_ea_file" || _ea_verdict=$?
    case "$_ea_verdict" in
      0)
        # `-$$` and `mv -n`, because the stamp is only second-resolution: two
        # moves inside one second would otherwise silently overwrite the first
        # copy. The pid makes the name unique per boot, `-n` refuses to clobber
        # even so, and the test is whether the file is GONE rather than what mv
        # exited with — an `mv -n` that declined is a success code over a move
        # that did not happen, which is the false-success shape this file is
        # full of guards against.
        _ea_moved="$_ea_file.legacy-$(date +%Y%m%d-%H%M%S)-$$"
        if mv -n "$_ea_file" "$_ea_moved" 2>/dev/null && [ ! -e "$_ea_file" ]; then
          echo "  Moved a legacy exec approvals file aside ($_ea_moved): it holds no approval of yours, and its presence stops openclaw doctor before it migrates anything"
        else
          echo "  WARN: could not move $_ea_file aside; openclaw doctor will refuse to migrate this config while it is there" >&2
        fi
        ;;
      1)
        echo "  NOTE: $_ea_file holds exec approvals, and openclaw doctor refuses every config migration while it exists. Nothing here will move it: review it, move it aside by hand, and restart the gateway." >&2
        ;;
      *)
        echo "  WARN: could not read $_ea_file — leaving it alone; openclaw doctor will refuse to migrate this config while it is there" >&2
        ;;
    esac
  done

fi

if [ "$CLAWBOX_OPENCLAW_V2" = "1" ] \
  && [ -x "$OPENCLAW_BIN" ] \
  && [ -f "$OPENCLAW_CONFIG" ] \
  && [ "$(clawbox_stamp_read)" != "$(clawbox_config_fingerprint)" ]
then
  _cfg_verdict="$(clawbox_core_config_verdict)"
  _cfg_state="${_cfg_verdict%%$'\t'*}"
  _cfg_detail=""
  case "$_cfg_verdict" in *"$(printf '\t')"*) _cfg_detail="${_cfg_verdict#*$'\t'}" ;; esac

  case "$_cfg_state" in
    accepted)
      clawbox_stamp_write
      ;;
    refused)
      echo "  The installed OpenClaw core ($CLAWBOX_OPENCLAW_EFFECTIVE) refuses this config; running its own migrations..."
      echo "  refused: $_cfg_detail" >&2
      # Named for the core, and never overwritten. A timestamped copy would
      # leave one file per boot on a box whose repair keeps failing — and
      # `Restart=always` means that is a lot of boots — while the copy anyone
      # would want is the FIRST one, taken before anything touched the file.
      _pre_migration_backup="$OPENCLAW_CONFIG.pre-$CLAWBOX_OPENCLAW_EFFECTIVE-migration"
      if [ ! -e "$_pre_migration_backup" ]; then
        cp -p "$OPENCLAW_CONFIG" "$_pre_migration_backup" 2>/dev/null \
          || echo "  WARN: could not back up $OPENCLAW_CONFIG before migrating it" >&2
      fi
      # SIGTERM only, no `-k`: see BUDGET above.
      if ! timeout 180 "$OPENCLAW_BIN" doctor --fix --non-interactive </dev/null; then
        echo "  WARN: openclaw doctor --fix did not complete" >&2
      fi
      _cfg_verdict="$(clawbox_core_config_verdict)"
      _cfg_state="${_cfg_verdict%%$'\t'*}"
      _cfg_detail=""
      case "$_cfg_verdict" in *"$(printf '\t')"*) _cfg_detail="${_cfg_verdict#*$'\t'}" ;; esac
      if [ "$_cfg_state" = "accepted" ]; then
        echo "  Config migrated to the $CLAWBOX_OPENCLAW_EFFECTIVE layout"
        clawbox_stamp_write
      else
        # Not fatal: everything below still runs on a config the core will
        # refuse, exactly as it did before this block existed, and the
        # gateway's own exit 78 stays the authority. What changes is that the
        # keys are named HERE, in the boot log, instead of only in a gateway
        # journal nobody reads until an owner calls.
        # WHICH OF THOSE KEYS IS ACTUALLY IN THE WAY (TASK-754), asked BEFORE
        # anything is said. Every key the core named above is one its own
        # migrations would handle; the key that blocks the gateway usually is
        # not among them, because it only exists AFTER those migrations have
        # run. And the same question answers whether the gateway is going to
        # come up at all — the core's own startup repair applies those
        # migrations when it starts — so it is asked first and the sentence
        # follows the answer, rather than the other way round.
        #
        # Only over a REFUSAL. An `unknown` verdict is a validator that could
        # not run, and telling the owner to move a file of his over a config
        # nothing has a verdict on is the class this block's own `*)` arm below
        # exists to prevent.
        _cfg_residual=""
        _cfg_residual_rc=0
        if [ "$_cfg_state" = "refused" ]; then
          _cfg_residual="$(clawbox_core_residual_issues)" || _cfg_residual_rc=$?
        fi
        if [ "$_cfg_residual_rc" = "2" ]; then
          # MEASURED: the core accepts what its own migrations make of this
          # file, and `openclaw gateway run` applies them itself and reaches
          # ready — with a legacy exec-approvals file present throughout,
          # because that gate is doctor's and the startup repair is not doctor.
          # Saying "the gateway will exit 78" here, or asking the owner to move
          # a file holding his own approvals, would be wrong on the one box that
          # was never broken.
          echo "  The core refuses this config as it stands and accepts what its own migrations make of it; it applies them itself when the gateway starts, so nothing here needs doing by hand."
        else
          # Not fatal, and unchanged: everything below still runs on a config
          # the core will refuse, and the gateway's own exit 78 stays the
          # authority.
          echo "  ERROR: the core still refuses this config — the gateway will exit 78 until this is fixed: ${_cfg_detail:-$_cfg_state}" >&2
          if [ -n "$_cfg_residual" ]; then
            # The short list, and deriving it by hand is what cost the incident
            # its 25 hours.
            echo "  ERROR: after the core's own migrations these remain, and they are what to fix: $_cfg_residual" >&2
          fi
          # The one manual step, where there is one. `openclaw doctor --fix` is
          # what would strip the keys above, and it refuses to start while this
          # file is here; nothing in ClawBox moves a file that holds approvals
          # of the owner's.
          if [ "$_cfg_state" = "refused" ]; then
            _ea_blocker="$(clawbox_exec_approvals_blocker || true)"
            if [ -n "$_ea_blocker" ]; then
              echo "  ERROR: openclaw doctor --fix is the command that would repair this, and it refuses to start while $_ea_blocker exists. Review that file, move it aside by hand, and restart the gateway." >&2
            fi
          fi
        fi
      fi
      ;;
    *)
      # A validator that could not be run says nothing about the config.
      # Claiming a refusal here would put every boot of a healthy box through
      # a 180 s doctor run, permanently.
      echo "  WARN: could not ask the installed core whether it will load this config (${_cfg_detail:-no reason given}) — leaving it exactly as it is" >&2
      ;;
  esac
fi
"${CLAWBOX_STEP:-:}" "hostname and allowed origins"
# Resolve configured mDNS hostname (defaults to "clawbox" if unset/invalid)
CONFIGURED_HOSTNAME="clawbox"
if [ -f "$HOSTNAME_ENV" ]; then
  # Parse HOSTNAME=... without executing the file (avoid arbitrary code execution).
  # `|| true` for the same reason as the pin read above: `sed` exits non-zero on
  # a file it cannot open, and an unreadable hostname file must cost this box its
  # configured mDNS name, never its gateway. The regex below already rejects the
  # empty result and keeps the "clawbox" default. TASK-657.
  _h=$(sed -n 's/^[[:space:]]*HOSTNAME[[:space:]]*=[[:space:]]*//p' "$HOSTNAME_ENV" | head -n1 || true)
  _h="${_h%\"}"; _h="${_h#\"}"
  _h="${_h%\'}"; _h="${_h#\'}"
  # The 1..63-character bound is an explicit length test, never a bounded repeat
  # `{0,61}`: `[[ =~ ]]` is glibc regex, which expands one into an NFA state per
  # permitted repetition. Cheap at 61 (~0.5 MB) next to the 260 MB `{32,4096}`
  # cost TASK-1066 took out of scripts/run-tunnel.sh, but it is the same
  # construct, and src/tests/unit/shell-regex-hygiene.test.ts now keeps every
  # script free of it. Same accepted and rejected names as before.
  if [ -n "$_h" ] && [ "${#_h}" -le 63 ] && [[ "$_h" =~ ^[a-z0-9]([a-z0-9-]*[a-z0-9])?$ ]]; then
    CONFIGURED_HOSTNAME="$_h"
  else
    # Not silent: this name feeds gateway.controlUi.allowedOrigins below, so a
    # boot that falls back here rebuilds that list around "clawbox.local" and
    # drops the configured one — which is the "origin not allowed" failure the
    # comment further down exists to prevent.
    echo "  WARN: no usable HOSTNAME in $HOSTNAME_ENV — using the default mDNS name \"clawbox\"" >&2
  fi
fi

# Build the dynamic part of the allowedOrigins list — one entry per IPv4
# currently assigned to a real network interface on this host so any
# client hitting us via the device's LAN IP (http://192.168.x.y,
# http://10.0.x.y, etc.) is accepted. Without this, Windows clients
# hitting the IP directly — because `clawbox.local` resolution is still
# warming up — get an "origin not allowed" gateway rejection, the
# Control UI silently falls back to the secondary (cloud) model, and
# local chat with Gemma quietly stops working.
LAN_IPS=()
if command -v ip >/dev/null 2>&1; then
  while read -r ip4; do
    case "$ip4" in
      127.*|169.254.*|"") continue ;;
    esac
    LAN_IPS+=("http://${ip4}")
  done < <(ip -o -4 addr show 2>/dev/null | awk '{print $4}' | cut -d/ -f1)
fi

# One Python pass: read → update only the fields that differ → atomic
# rename. Skips every `openclaw config set` call if the file on disk
# already matches the target state. The CLI calls below (gateway
# restart + MCP server) are guarded by their own idempotency checks.
export CLAWBOX_HOSTNAME="$CONFIGURED_HOSTNAME"
export CLAWBOX_PORT
# The migrations below resolve $CLAWBOX_ROOT/.env and the local-AI token from
# this value; without the export python falls back to the compiled-in default
# and the two disagree on any box whose root is not /home/clawbox/clawbox.
export CLAWBOX_ROOT
# Serialize the LAN_IPS bash array into an env var Python can parse —
# newline-separated is bash-safe (IPv4s contain no newlines).
if [ ${#LAN_IPS[@]} -gt 0 ]; then
  printf -v CLAWBOX_LAN_IPS '%s\n' "${LAN_IPS[@]}"
else
  CLAWBOX_LAN_IPS=""
fi
export CLAWBOX_LAN_IPS

# Trusted control UI origins — a narrow escape hatch for genuinely
# cross-origin/custom-origin Control UI deployments (see README and
# scripts/gateway_origins.py). Same-origin access via the box's own hostname —
# bare (`http://clawbox/`) or `<hostname>.local` — a `.ts.net` name, or a private
# LAN IP already works without any entry here.
# Loaded from CLAWBOX_CONTROL_UI_ORIGINS_FILE (or the module's default
# path) via scripts/gateway_origins.py. Missing helper module or missing
# config file both fall through to "no extras" — defaults still boot.
CLAWBOX_EXTRA_ORIGINS="$(CLAWBOX_GATEWAY_ORIGINS_SCRIPT_DIR="$SCRIPT_DIR" python3 - <<'PY'
import os, sys

script_dir = os.environ.get("CLAWBOX_GATEWAY_ORIGINS_SCRIPT_DIR", "")
if script_dir:
    sys.path.insert(0, script_dir)

try:
    import gateway_origins
except Exception as exc:
    print(
        "  WARN: trusted control UI origins helper unavailable "
        f"({type(exc).__name__}); using defaults only",
        file=sys.stderr,
    )
    sys.exit(0)

try:
    path = gateway_origins.resolve_origins_path()
    origins, warnings = gateway_origins.load_configured_origins(path)
except Exception as exc:
    print(
        "  WARN: trusted control UI origins helper failed "
        f"({type(exc).__name__}); using defaults only",
        file=sys.stderr,
    )
    sys.exit(0)
for warning in warnings:
    print(f"  WARN: {warning}", file=sys.stderr)
for origin in origins:
    print(origin)
PY
)"
if [ -n "$CLAWBOX_EXTRA_ORIGINS" ]; then
  while IFS= read -r origin; do
    [ -n "$origin" ] && echo "  Trusted control UI origin: $origin"
  done <<<"$CLAWBOX_EXTRA_ORIGINS"
fi
export CLAWBOX_EXTRA_ORIGINS

"${CLAWBOX_STEP:-:}" "config pass"

# The device store the Next app writes (`data/config.json`), not openclaw.json.
# The cloud-voice migration below needs the portal-confirmed plan stamp that
# lives there, and only there. Exported rather than passed as a second argv so
# the block keeps the single-argument shape every other python heredoc here has.
export CLAWBOX_DEVICE_STORE="$CLAWBOX_ROOT/data/config.json"
# Where the memory-index block below asks for the one rebuild a change of the
# index's identity needs (scripts/openclaw-db-maintenance.py memory-rebuild).
export CLAWBOX_MEMORY_REBUILD_RECORD="$CLAWBOX_ROOT/data/openclaw-memory-rebuild.json"
# Which on-device tool list (tools.byProvider.llamacpp) ClawBox wrote, recorded
# by the block that writes it: its provenance, kept out of openclaw.json.
export CLAWBOX_LOCAL_LEAN_TOOLS_RECORD="$CLAWBOX_ROOT/data/openclaw-local-lean-tools.json"
# What that block reads the agent databases with (read-only; see its
# keyword-only check): the housekeeping script's own inventory and reader.
export CLAWBOX_DB_MAINTENANCE_PY="$SCRIPT_DIR/openclaw-db-maintenance.py"

python3 - "$OPENCLAW_CONFIG" <<'PY'
import json, os, re, sys, tempfile, secrets, shutil, time

# OpenClaw 2 config homes — see the bash block that computes this.
CLAWBOX_OPENCLAW_V2 = os.environ.get("CLAWBOX_OPENCLAW_V2") == "1"
# OpenClaw 2026.10+: the keys the agent-database work writes (see the bash block).
CLAWBOX_OPENCLAW_2026_10 = os.environ.get("CLAWBOX_OPENCLAW_2026_10") == "1"
# OpenClaw 2026.11.5+: the retired heartbeat key, the on-device model's tool list.
CLAWBOX_OPENCLAW_2026_11_5 = os.environ.get("CLAWBOX_OPENCLAW_2026_11_5") == "1"

# Gateway auth token gates LAN access to the agent's privileged tools
# (run_command / file_write / system_power). Earlier builds wrote the public
# literal "clawbox" — documented in the open-source history — so any device
# carrying it is an unauthenticated-LAN-access risk. A strong per-device token
# must be PRESERVED once set: the configure route's random hex, a `${ENV}`
# interpolation, or a SecretRef object are all legitimate strong values we
# must not clobber back to the literal.
LEGACY_GATEWAY_TOKEN = "clawbox"
MIN_GATEWAY_TOKEN_LENGTH = 32

def is_strong_gateway_token(v):
    # SecretRef object — managed externally. OpenClaw stores canonical refs as
    # {source, provider, id}. Reject legacy key-style, providerless, partial,
    # and extra-key objects: current OpenClaw rejects all of those shapes.
    if isinstance(v, dict):
        source = v.get("source")
        ref_id = v.get("id")
        if source in ("env", "file", "exec") and isinstance(ref_id, str) and ref_id.strip():
            provider = v.get("provider")
            if set(v) == {"source", "provider", "id"} and isinstance(provider, str) and provider.strip():
                return True
        return False
    if isinstance(v, str):
        # `${VAR}` interpolation (non-empty body) resolves from env at runtime.
        if v.startswith("${") and v.endswith("}") and len(v) > 3:
            return True
        return v != LEGACY_GATEWAY_TOKEN and len(v) >= MIN_GATEWAY_TOKEN_LENGTH
    return False

cfg_path = sys.argv[1]
hostname = os.environ.get("CLAWBOX_HOSTNAME", "clawbox")
lan_ips = [line for line in os.environ.get("CLAWBOX_LAN_IPS", "").split("\n") if line]
extra_origins = [line for line in os.environ.get("CLAWBOX_EXTRA_ORIGINS", "").split("\n") if line]

allowed_origins = [
    f"http://{hostname}.local",
    "http://localhost",
    "http://127.0.0.1",
    "http://10.42.0.1",
    "http://10.43.0.1",
    *lan_ips,
]
port = os.environ.get("CLAWBOX_PORT", "80").strip()
if port and port != "80":
    allowed_origins.extend([
        f"http://{hostname}.local:{port}",
        f"http://localhost:{port}",
        f"http://127.0.0.1:{port}",
        *(f"{origin}:{port}" for origin in lan_ips),
    ])
# Merge already-validated extra origins (scripts/gateway_origins.py) into the
# generated defaults, deterministically and before the set comparison below —
# defaults first, extras appended in file order, de-duplicated.
for _extra in extra_origins:
    if _extra not in allowed_origins:
        allowed_origins.append(_extra)

try:
    with open(cfg_path) as f:
        cfg = json.load(f)
except FileNotFoundError:
    cfg = {}
except OSError as err:
    # The file EXISTS and could not be opened (a mode, an ACL, an I/O error).
    # Neither of the two obvious answers is safe here. Letting it escape aborts
    # this ExecStartPre under `set -e`, so the box gets no gateway at all, on
    # every boot, until someone with shell access fixes the mode -- and
    # openclaw.json is clawbox-owned, so an agent can reach that from a chat
    # turn. Answering {} is worse: that object is written back below, and a
    # config that merely could not be READ would lose every provider, auth
    # profile and channel. PermissionError is not a FileNotFoundError, so the
    # arm above never covered this. Leave the file alone and boot on it, the
    # same policy the generation probe settles on further up.
    # `err.strerror` rather than `err`: str(OSError) carries the full path, which
    # the basename above was chosen to keep out of the line.
    print(
        f"  WARN: {os.path.basename(cfg_path)} could not be read "
        f"({err.strerror or type(err).__name__}); leaving it exactly as it is "
        f"and starting the gateway on it",
        file=sys.stderr,
    )
    # Not a small skip, and the same understatement the generation give-up was
    # corrected for further up: SystemExit ends this whole program, so this boot
    # also does NOT re-apply the gateway auth token, the messaging-channel
    # security pass, the gateway.controlUi.allowedOrigins rebuild (a changed LAN
    # IP is not picked up), the model catalog or the provider blocks.
    #
    # The MCP registration reconcile is named too, and it is the one that is
    # SILENT rather than skipped: the shell carries on past this program and runs
    # it, but that block's own `except (OSError, json.JSONDecodeError)` exits 0
    # on the same unreadable file, so its `if !` guard prints nothing and the
    # registration no-ops without a word. Say it here, where the cause is known.
    print(
        "  WARN: this boot therefore does NOT re-apply the gateway auth token, "
        "the messaging-channel security pass, the gateway.controlUi.allowedOrigins "
        "rebuild (a changed LAN IP is not picked up), the model catalog, the "
        "provider blocks or the MCP server registration.",
        file=sys.stderr,
    )
    raise SystemExit(0)
except (json.JSONDecodeError, UnicodeDecodeError) as err:
    # UnicodeDecodeError is a ValueError, NOT a JSONDecodeError and NOT an
    # OSError, so a config holding bytes that are not valid UTF-8 escaped all
    # three arms and took the ExecStartPre down with a traceback -- on every
    # boot, until someone with shell access fixed the file. That is the same
    # class as the arm above, one exception type over, and it is reached by the
    # same event this backup exists for: a power loss mid-write on a Jetson
    # leaves arbitrary bytes here, not a truncated but decodable string.
    # "Corrupt" is the right verdict for both, and the .corrupt-<utc> copy below
    # preserves the bytes either way.
    #
    # Corrupt file — start from an empty object and let the gateway re-seed on
    # first write; the alternative is refusing to boot. But that {} is written
    # back below, and until it was copied first the write replaced every
    # provider, auth profile and channel with an allowedOrigins-only file and
    # logged "Updated gateway config" — the same fragment overwrite the setup
    # writers refuse in src/lib/openclaw-config.ts. So the previous contents
    # are kept beside the file as openclaw.json.corrupt-<utc> BEFORE anything
    # replaces them. (src/tests/unit/gateway-pre-start-corrupt-config.test.ts
    # extracts this block by its first and last lines.)
    backup = f"{cfg_path}.corrupt-{time.strftime('%Y%m%dT%H%M%SZ', time.gmtime())}"
    try:
        shutil.copy2(cfg_path, backup)
        kept = f"previous contents kept at {backup}"
    except OSError as copy_err:
        kept = f"previous contents could NOT be copied aside ({copy_err})"
    print(
        f"  WARN: {os.path.basename(cfg_path)} is not valid JSON ({err}); "
        f"re-seeding from an empty object, {kept}",
        file=sys.stderr,
    )
    cfg = {}

changed = False

# The Agent Browser, ON where nothing has decided it (TASK-3481).
#
# Settings → Agent browser's switch (src/app/setup-api/browser/manage/route.ts)
# is `tools.profile: "full"` + `tools.web.search.enabled: true` for on and
# `tools.profile: "coding"` for off, and the owner's answer is also kept in the
# device store (`sqlite-kv:browser:integration-enabled`, which the route reads
# first). A box where neither was ever written — a new one, a factory-reset
# one, a trial clone — gets the switch's ON written here, before the gateway
# that reads it starts: no restart of its own. Either one written, whichever
# way, is the owner's and is kept; so is a `tools.web.search.enabled` already
# there. A device store that exists but cannot be read is never overruled.
# Hermes never runs this script: its browser tools are always on.
_AB_STORE_KEY = "sqlite-kv:browser:integration-enabled"


def _agent_browser_decided():
    _path = os.environ.get("CLAWBOX_DEVICE_STORE") or ""
    if not _path:
        return True
    try:
        with open(_path) as _fh:
            _store = json.load(_fh)
    except FileNotFoundError:
        return False
    except Exception:
        return True
    return not isinstance(_store, dict) or _store.get(_AB_STORE_KEY) is not None


_ab_tools = cfg.get("tools")
if (
    (_ab_tools is None or (isinstance(_ab_tools, dict) and "profile" not in _ab_tools))
    and not _agent_browser_decided()
):
    if _ab_tools is None:
        _ab_tools = {}
        cfg["tools"] = _ab_tools
    _ab_tools["profile"] = "full"
    _ab_web = _ab_tools.setdefault("web", {})
    _ab_search = _ab_web.setdefault("search", {}) if isinstance(_ab_web, dict) else None
    if isinstance(_ab_search, dict) and "enabled" not in _ab_search:
        _ab_search["enabled"] = True
    changed = True
    print("  Turned the Agent Browser on (tools.profile full, web search on): nothing on this box had decided it")
# --- end agent browser default ---

# OpenClaw 2 moved/retired these v1 state and tuning fields. Doctor normally
# removes them, but plugin-verification failures can make doctor exit before
# it writes the repaired config, leaving the gateway in a permanent loop.
# They remain valid on v1, so never run this cleanup there.
if CLAWBOX_OPENCLAW_V2:
    meta = cfg.get("meta")
    if isinstance(meta, dict) and "lastTouchedAt" in meta:
        del meta["lastTouchedAt"]
        changed = True
    commands = cfg.get("commands")
    if isinstance(commands, dict) and "ownerDisplay" in commands:
        del commands["ownerDisplay"]
        changed = True
    tailscale = (cfg.get("gateway") or {}).get("tailscale") if isinstance(cfg.get("gateway"), dict) else None
    if isinstance(tailscale, dict) and "resetOnExit" in tailscale:
        del tailscale["resetOnExit"]
        changed = True

# Strip invalid agent keys that prevent gateway from starting.
# `agents` and `agents.defaults` are not guaranteed to be objects either: a
# hand-edited or half-written config leaves a scalar or a null there, and
# `setdefault` returns it rather than a dict — every `.get` below then raises
# AttributeError, which under `set -euo pipefail` aborts ExecStartPre and the
# gateway never reaches ExecStart at all. Same coercion, same reasoning, as the
# `models` containers further down.
_agents_block = cfg.get("agents")
if not isinstance(_agents_block, dict):
    if _agents_block is not None:
        print("  WARN: agents was not an object; replacing it — OpenClaw's schema requires one")
        changed = True
    _agents_block = {}
    cfg["agents"] = _agents_block
agents_defaults = _agents_block.get("defaults")
if not isinstance(agents_defaults, dict):
    if agents_defaults is not None:
        print("  WARN: agents.defaults was not an object; replacing it")
        changed = True
    agents_defaults = {}
    _agents_block["defaults"] = agents_defaults
for k in ("tools", "systemPromptSuffix"):
    if k in agents_defaults:
        del agents_defaults[k]
        changed = True
if CLAWBOX_OPENCLAW_V2:
    compaction = agents_defaults.get("compaction")
    if isinstance(compaction, dict) and "reserveTokensFloor" in compaction:
        del compaction["reserveTokensFloor"]
        changed = True

# Model migration: some early ClawBox images/configs can leave the active
# primary on Anthropic's retired May 2025 Sonnet id. New OpenClaw builds no
# longer recognize it, so every chat turn fails before the agent can reply.
# Move only those known-dead defaults back to the bundled local model; a user
# can still re-authorize ClawBox AI / ChatGPT afterward.
model_defaults = agents_defaults.get("model")
if not isinstance(model_defaults, dict):
    if model_defaults is not None:
        print("  WARN: agents.defaults.model was not an object; replacing it")
        changed = True
    model_defaults = {}
    agents_defaults["model"] = model_defaults
primary_model = model_defaults.get("primary")
if isinstance(primary_model, str) and primary_model.lower() in (
    "anthropic/claude-sonnet-4-20250514",
    "claude-cli/claude-sonnet-4-20250514",
):
    model_defaults["primary"] = "llamacpp/gemma4-e2b-it-q4_0"
    changed = True

# Migration: a local model id saved with its provider prefix TWICE (TASK-1076).
# ai-models/configure prepended `llamacpp/` (or `ollama/`) to a `model` field
# that already carried it — the `<provider>/<id>` form every cloud provider
# sends there — and one save left
#
#   agents.defaults.model.primary           llamacpp/llamacpp/gemma4-e2b-it-q4_0
#   models.providers.llamacpp.models[].id   llamacpp/gemma4-e2b-it-q4_0
#
# OpenClaw strips a self-provider prefix off the ref and its row lookup forgives
# one on the row, so the model resolves once; the runtime-plan materializer then
# compares the row it got back with the requested id VERBATIM, and every turn
# that carries the `llamacpp:default` profile ends "Unable to rematerialize
# llamacpp/gemma4-e2b-it-q4_0 for its resolved auth profile." (2026.9.3 and
# 2026.9.4 alike; the ollama plugin declares no catalog-id normaliser either).
# The route no longer writes it (`bareLocalModelId`); this heals a box that
# saved it before, so the owner does not have to find the setting and save again.
#
# Only each provider's OWN prefix comes off. The core strips it from every ref
# before looking anything up, so no model id that begins with it was reachable
# and no working configuration changes; every other id (an Ollama namespace
# such as `hf.co/org/model:tag`) is left exactly as written. A ref that is
# nothing BUT prefixes collapses to a bare `llamacpp/`, which the migration below
# already refuses to register (an empty row id fails the whole config), and a row
# whose id would come out empty is not touched. Runs first so that migration
# sees the corrected refs.
_LOCAL_SELF_PREFIXED = ("llamacpp", "ollama")


def _local_bare_model_id(provider, model_id):
    prefix = provider + "/"
    bare = model_id.strip()
    while bare.lower().startswith(prefix):
        bare = bare[len(prefix):].strip()
    return bare


def _local_collapse_ref(ref):
    """`llamacpp/llamacpp/x` -> `llamacpp/x`; None when there is nothing to do."""
    if not isinstance(ref, str) or "/" not in ref:
        return None
    provider, _, rest = ref.strip().partition("/")
    provider = provider.strip().lower()
    if provider not in _LOCAL_SELF_PREFIXED:
        return None
    bare = _local_bare_model_id(provider, rest)
    if bare == rest.strip():
        return None
    return provider + "/" + bare


_local_collapsed = []
_ref = model_defaults.get("primary")
_collapsed = _local_collapse_ref(_ref)
if _collapsed:
    model_defaults["primary"] = _collapsed
    _local_collapsed.append("agents.defaults.model.primary")
_refs = model_defaults.get("fallbacks")
if isinstance(_refs, list):
    _fixed = []
    for _ref in _refs:
        _collapsed = _local_collapse_ref(_ref)
        if _collapsed:
            _local_collapsed.append("agents.defaults.model.fallbacks")
        _fixed.append(_collapsed or _ref)
    if "agents.defaults.model.fallbacks" in _local_collapsed:
        # Collapsing can make two entries equal; keep the first of each.
        _deduped = []
        for _ref in _fixed:
            if not (isinstance(_ref, str) and _ref in _deduped):
                _deduped.append(_ref)
        model_defaults["fallbacks"] = _deduped
_allow = agents_defaults.get("models")
if isinstance(_allow, dict):
    for _key in list(_allow.keys()):
        _collapsed = _local_collapse_ref(_key)
        if not _collapsed:
            continue
        _entry = _allow.pop(_key)
        _kept = _allow.get(_collapsed)
        if isinstance(_kept, dict) and isinstance(_entry, dict):
            # The correctly-keyed entry wins; the doubled one only adds.
            _allow[_collapsed] = {**_entry, **_kept}
        elif _collapsed not in _allow:
            _allow[_collapsed] = _entry
        _local_collapsed.append("agents.defaults.models")
_models_block = cfg.get("models")
_providers_block = _models_block.get("providers") if isinstance(_models_block, dict) else None
for _provider in _LOCAL_SELF_PREFIXED:
    _entry = _providers_block.get(_provider) if isinstance(_providers_block, dict) else None
    _rows = _entry.get("models") if isinstance(_entry, dict) else None
    if not isinstance(_rows, list):
        continue
    _bare_ids = {
        _row["id"].strip()
        for _row in _rows
        if isinstance(_row, dict) and isinstance(_row.get("id"), str)
    }
    _fixed = []
    _touched = False
    for _row in _rows:
        _row_id = _row.get("id") if isinstance(_row, dict) else None
        _bare = _local_bare_model_id(_provider, _row_id) if isinstance(_row_id, str) else ""
        if not _bare or _bare == _row_id.strip():
            _fixed.append(_row)
            continue
        _touched = True
        if _bare in _bare_ids:
            # A row already answers to the bare id, and it is the one the core
            # matches first: this one could only shadow it.
            continue
        _row = dict(_row)
        _row["id"] = _bare
        _name = _row.get("name")
        if not isinstance(_name, str) or _local_bare_model_id(_provider, _name) == _bare:
            _row["name"] = _bare
        _bare_ids.add(_bare)
        _fixed.append(_row)
    if _touched:
        _entry["models"] = _fixed
        _local_collapsed.append("models.providers." + _provider + ".models")
if _local_collapsed:
    changed = True
    print(
        "  Collapsed a doubled local-model provider prefix in "
        + ", ".join(sorted(set(_local_collapsed)))
        + " (OpenClaw cannot re-materialize a self-prefixed row id)"
    )

# Migration: a primary (or fallback) that names `llamacpp/<model>` while
# `models.providers.llamacpp` is absent. OpenClaw ships an `ollama` plugin but
# NO llamacpp one, so `llamacpp/*` resolves ONLY through an explicit provider
# entry. Without it every chat turn dies before the agent can reply:
#
#   [model-fallback/decision] decision=candidate_failed
#       requested=llamacpp/gemma4-e2b-it-q4_0 reason=model_not_found next=none
#   Embedded agent failed before reply: Unknown model: llamacpp/gemma4-e2b-it-q4_0
#
# Measured on a freshly-provisioned Orin Nano: `models.providers` was `{}` from
# the install onward, and the dead-Anthropic migration directly above then moved
# `primary` onto the local model — swapping one unresolvable id for another and
# leaving the box just as mute. The device's OWN status route reports the model
# `available: true` the whole time (it reads the llamacpp runtime, which is
# genuinely installed and answers on its proxy), so nothing surfaces the gap.
#
# `ai-models/configure` writes this entry on the local-AI path, but a box that
# reaches llamacpp through the migration above — or through an image that
# pre-set `primary` — never runs that route. Same shape, and the same fix, as
# the OpenRouter provider-def migration further down.
#
# Keep in step with the isLlamaCpp branch of
# src/app/setup-api/ai-models/configure/route.ts and the constants in
# src/lib/llamacpp.ts; a shell migration cannot import them.
_llamacpp_refs = []
_primary_now = model_defaults.get("primary")
if isinstance(_primary_now, str):
    _llamacpp_refs.append(_primary_now)
_fallbacks_now = model_defaults.get("fallbacks")
if isinstance(_fallbacks_now, list):
    _llamacpp_refs.extend([f for f in _fallbacks_now if isinstance(f, str)])
# The runtime trims the ref before it checks the prefix, so " llamacpp/x " starts
# the local runtime but would skip this repair and still fail model resolution.
_wants_llamacpp = [r.strip() for r in _llamacpp_refs if r.strip().startswith("llamacpp/")]

# One row per DISTINCT id, in the order they are configured. Registering only
# the first left a second llamacpp id among the fallbacks resolving to "Unknown
# model" — the very failure this migration exists to remove. An EMPTY id (a bare
# "llamacpp/") is dropped rather than written: ModelDefinitionSchema requires
# id.min(1), so a row of {"id": "", "name": ""} makes the WHOLE openclaw.json
# fail validation, and a box that merely could not answer ends up with a gateway
# that cannot load its config at all.
_llamacpp_model_ids = []
for _ref in _wants_llamacpp:
    _model_id = _ref[len("llamacpp/"):].strip()
    if _model_id and _model_id not in _llamacpp_model_ids:
        _llamacpp_model_ids.append(_model_id)

_models_now = cfg.get("models")
_providers_now = _models_now.get("providers") if isinstance(_models_now, dict) else None
_llamacpp_entry = _providers_now.get("llamacpp") if isinstance(_providers_now, dict) else None

# PRESENT is not the same as USABLE, and "usable" means exactly what OpenClaw's
# own schema means by it — read off the installed package rather than guessed:
#
#   ModelProvidersSchema.superRefine  a non-built-in provider id (llamacpp is
#                                     not in BUILT_IN_MODEL_PROVIDER_OVERLAY_IDS)
#                                     needs a truthy `baseUrl` and an array
#                                     `models`. `api` and `apiKey` are optional.
#   ModelDefinitionSchema             every row needs `id` AND `name`, both
#                                     .min(1).
#
# Key presence alone treated an existing `{}` as a deliberate operator choice,
# but such an entry fails validation outright — strictly worse than the "Unknown
# model" this migration exists to fix. So fill exactly what the schema is
# missing and nothing else: an entry OpenClaw already accepts is never touched,
# and `api`/`apiKey` are not invented on one that chose to omit them.
_llamacpp_gaps = []
_llamacpp_rows = []
_llamacpp_dropped_rows = 0
_llamacpp_named_rows = 0
_llamacpp_trimmed_rows = 0
if _wants_llamacpp:
    _entry_now = _llamacpp_entry if isinstance(_llamacpp_entry, dict) else {}
    _base_url_now = _entry_now.get("baseUrl")
    if not (isinstance(_base_url_now, str) and _base_url_now.strip()):
        _llamacpp_gaps.append("baseUrl")
    _entry_models = _entry_now.get("models")
    if isinstance(_entry_models, list):
        # Keep the operator's rows and repair them in place. A row with an id
        # and no `name` fails the schema exactly as an empty id does, and is
        # trivially completable; a row naming no model at all cannot be
        # repaired into one, so it is dropped and counted.
        #
        # The id is TRIMMED into the kept row, not only into the comparison
        # below. `_llamacpp_have_ids` strips before matching, so a padded id
        # satisfies the "this row already exists" test and nothing is appended —
        # while the row that stays in the file keeps its padding, and the
        # harness matches a row id with a strict `==` against a ref it has
        # already normalised. The migration would print "Completed", the gateway
        # would start, and every turn would still end "Unknown model", which is
        # the exact failure this block exists to remove. Counted for the same
        # reason `_llamacpp_named_rows` is: on an entry whose baseUrl is already
        # usable nothing else makes `models` a gap, so an uncounted correction
        # is computed and never written.
        for _row in _entry_models:
            _row_id = _row.get("id") if isinstance(_row, dict) else None
            if not (isinstance(_row_id, str) and _row_id.strip()):
                _llamacpp_dropped_rows += 1
                continue
            _row = dict(_row)
            if _row["id"] != _row_id.strip():
                _row["id"] = _row_id.strip()
                _llamacpp_trimmed_rows += 1
            _row_name = _row.get("name")
            if not (isinstance(_row_name, str) and _row_name.strip()):
                _row["name"] = _row_id.strip()
                _llamacpp_named_rows += 1
            _llamacpp_rows.append(_row)
    # Missing rows are APPENDED, never a replacement: an entry that lists one
    # model while `primary`/`fallbacks` name another left the box mute with
    # "Unknown model" and said nothing, because the entry looked complete.
    _llamacpp_have_ids = {_r["id"] for _r in _llamacpp_rows}
    _llamacpp_missing_ids = [i for i in _llamacpp_model_ids if i not in _llamacpp_have_ids]
    if (
        not isinstance(_entry_models, list)
        or _llamacpp_missing_ids
        or _llamacpp_dropped_rows
        or _llamacpp_named_rows
        or _llamacpp_trimmed_rows
    ):
        _llamacpp_gaps.append("models")

_clawbox_root = os.environ.get("CLAWBOX_ROOT", "/home/clawbox/clawbox")

# The tuning below lives in $CLAWBOX_ROOT/.env (install.sh and
# install-x64.sh both write it with ensure_env_setting) and NEITHER
# gateway unit loads that file: clawbox-gateway.service takes
# network.env and discord.env, the x64 unit only Environment= lines.
# (Other units do read .env — clawbox-setup, clawbox-embed,
# clawbox-browser — which is exactly why llama-server, started under
# clawbox-setup, ran at the configured size while this repair, reading
# os.environ alone, ALWAYS wrote the 131072 default: OpenClaw believed
# 131k, compaction never fired, and a long session died with
# context-exceeded.) Reading the few keys we need is deliberately
# narrower than adding `EnvironmentFile=-.../.env` to the gateway unit,
# which would hand every key in a clawbox-writable file to the
# long-running gateway process, CLAWBOX_TEST_MODE included.
#
# Read for the repair below AND for the window reconciliation after it,
# which needs the server's real size on a box whose entry is complete.
#
# errors="replace" and a bare except: .env is clawbox-writable and one
# latin-1 byte in an operator's key would otherwise raise
# UnicodeDecodeError out of this heredoc, fail ExecStartPre under
# `set -euo pipefail`, and leave the box with no gateway at all.
_llamacpp_dotenv = {}
try:
    with open(os.path.join(_clawbox_root, ".env"), encoding="utf-8", errors="replace") as _ef:
        for _line in _ef:
            _line = _line.strip()
            if not _line or _line.startswith("#") or "=" not in _line:
                continue
            _key, _, _value = _line.partition("=")
            _key = _key.strip()
            if _key.startswith("export "):
                _key = _key[len("export "):].strip()
            _value = _value.strip()
            if len(_value) >= 2 and _value[0] == _value[-1] and _value[0] in ("'", '"'):
                _value = _value[1:-1]
            _llamacpp_dotenv[_key] = _value
except Exception:
    _llamacpp_dotenv = {}

def _llamacpp_setting(_name):
    """The process environment first, then the shipped .env."""
    _from_env = (os.environ.get(_name) or "").strip()
    return _from_env if _from_env else _llamacpp_dotenv.get(_name, "").strip()

def _llamacpp_int(_raw, _minimum, _default):
    """Number() semantics, not int(): see src/lib/llamacpp.ts.

    int() raises on "32768.0" and "1e5" — both of which the TypeScript
    side accepts and llama-server is genuinely started with — and the
    except swallowed it, so the provider silently got the default while
    the server ran at the configured size. A non-numeric override must
    still not abort gateway pre-start: this migration runs on the path
    that repairs a mute box, so raising here would turn a bad env var
    into a box that never starts at all.
    """
    try:
        _value = int(float(_raw))
    except (TypeError, ValueError, OverflowError):
        return _default
    return _value if _value >= _minimum else _default

# Keep the two defaults in step with DEFAULT_LLAMACPP_CONTEXT_WINDOW and
# DEFAULT_LLAMACPP_MAX_TOKENS in src/lib/llamacpp.ts, and the output cap no
# larger than the window, as getLlamaCppMaxTokens() keeps it.
_ctx = _llamacpp_int(_llamacpp_setting("LLAMACPP_CONTEXT_WINDOW"), 16384, 32768)
_max_tokens = min(_llamacpp_int(_llamacpp_setting("LLAMACPP_MAX_TOKENS"), 1, 8192), _ctx)

# Thinking on the on-device model: per request, off unless asked. The row
# declares binary reasoning (every enabled level clamps to `high`, `off` is sent
# as `none`, which the ClawBox proxy turns into enable_thinking) and the model's
# own default is `off`, because a reasoning row otherwise defaults to `medium`.
# Keys of a 2026.10+ core. Keep in step with LLAMACPP_REASONING_COMPAT in
# src/lib/llamacpp.ts.
_LLAMACPP_REASONING_COMPAT = {"supportedReasoningEfforts": ["none", "high"], "reasoningEffortMap": {"off": "none"}}
_llamacpp_reasoning = bool(globals().get("CLAWBOX_OPENCLAW_2026_10", False))

if _wants_llamacpp and _llamacpp_gaps and not _llamacpp_model_ids:
    print(
        "  Skipped llamacpp provider repair: "
        + _wants_llamacpp[0]
        + " names no model id, and a provider row with an empty id fails"
        + " OpenClaw's schema for the whole config."
    )
elif _wants_llamacpp and _llamacpp_gaps:
    # The proxy authenticates openclaw -> Next.js with a per-install bearer
    # (src/lib/local-ai-token.ts). Writing OUR baseUrl WITHOUT it would trade
    # "Unknown model" for a 401 on every turn, which is not an improvement, so a
    # box with no token file is left alone and told why. The guard keys on
    # whether we are about to point the entry at our proxy, NOT on whether
    # `apiKey` happens to be absent: an entry naming the operator's own
    # llama-server needs no token from us, and refusing there would leave their
    # config invalid over a credential it never wanted.
    _llamacpp_takes_proxy = "baseUrl" in _llamacpp_gaps
    # Strict utf-8, and a decode failure is an unreadable file — same reasoning
    # as the reconciliation further down, which shares this file: without an
    # explicit encoding a stray byte raises UnicodeDecodeError (not an OSError)
    # out of the heredoc and ExecStartPre dies under `set -euo pipefail`, and a
    # token quietly mangled by errors="replace" is one we would go on to write.
    # Empty falls into the guard below, which refuses the repair and says why.
    _token_path = os.path.join(_clawbox_root, "data", ".local-ai-token")
    try:
        with open(_token_path, encoding="utf-8") as _tf:
            _local_ai_token = _tf.read().strip()
    except (OSError, UnicodeDecodeError):
        _local_ai_token = ""

    if _llamacpp_takes_proxy and len(_local_ai_token) < 16:
        print(
            "  Skipped llamacpp provider repair: "
            + _wants_llamacpp[0]
            + " is configured but "
            + _token_path
            + " is missing or too short, so the proxy would reject every call."
            + " The entry still has no models.providers.llamacpp.baseUrl, which"
            + " OpenClaw's schema requires for this provider, so the gateway"
            + " will refuse this config until that file is restored."
        )
    else:
        # Touch models/providers only on the repair path. A malformed scalar must
        # not crash ExecStartPre, and an unrelated config must not gain an empty
        # models key merely because some other migration changed the file. A
        # value that IS discarded is named, never dropped in silence — the
        # OpenRouter repair further down says the same thing about the same two
        # containers, and the two are deliberately not factored into one helper
        # because each region is extracted and executed on its own by its
        # regression suite.
        if not isinstance(_models_now, dict):
            if _models_now is not None:
                print("  WARN: models was not an object; replacing it — OpenClaw's schema requires one")
            _models_now = {}
            cfg["models"] = _models_now
        if not isinstance(_providers_now, dict):
            if _providers_now is not None:
                print("  WARN: models.providers was not an object; replacing it")
            _providers_now = {}
            _models_now["providers"] = _providers_now

        # The port is in the unit environment on both installers (this script
        # defaults and exports it; the x64 unit sets Environment=CLAWBOX_PORT),
        # and no installer writes it to .env — so it is read from the process
        # environment alone, unlike the tuning above.
        _proxy_port = (os.environ.get("CLAWBOX_PORT") or os.environ.get("PORT") or "80").strip()
        if not _proxy_port.isdigit() or not 1 <= int(_proxy_port) <= 65535:
            _proxy_port = "80"
        _proxy_default = "http://127.0.0.1" + (
            "" if _proxy_port == "80" else ":" + _proxy_port
        )
        _proxy_root = (
            _llamacpp_setting("CLAWBOX_LOCAL_AI_PROXY_BASE_URL") or _proxy_default
        ).rstrip("/")
        _repaired_entry = dict(_llamacpp_entry) if isinstance(_llamacpp_entry, dict) else {}
        if "models" in _llamacpp_gaps:
            _repaired_entry["models"] = _llamacpp_rows + [dict({
                "id": _mid,
                "name": _mid,
                "reasoning": _llamacpp_reasoning,
                "input": ["text"],
                "cost": {"input": 0, "output": 0, "cacheRead": 0, "cacheWrite": 0},
                "contextWindow": _ctx,
                "maxTokens": _max_tokens,
            }, **({"compat": json.loads(json.dumps(_LLAMACPP_REASONING_COMPAT))} if _llamacpp_reasoning else {}))
                for _mid in _llamacpp_missing_ids]
        # The bearer we are about to write is PROVIDER-WIDE. OpenClaw resolves a
        # row's endpoint as `model.baseUrl ?? provider.baseUrl` and has no
        # per-model credential slot, so completing this entry while a row keeps
        # its own baseUrl ON ANOTHER HOST sends this box's local-AI token to
        # that host on every turn of the row. Such an entry is one we did not
        # build: leave it, and say what leaving it costs.
        #
        # ANOTHER HOST, not merely a row-level baseUrl. There is no ownership
        # marker on a llamacpp row the way `isOurImageRow` has one for an image
        # row, so ownership is decided by host: loopback and the proxy's own
        # authority are this box, and everything else — including a URL that
        # will not parse, because guessing permissively is the wrong way to be
        # wrong about a credential — is not. Refusing over a row that points AT
        # US would cost a gateway for nothing: the entry we decline to complete
        # still has no provider baseUrl, which OpenClaw's schema requires for
        # llamacpp (it is not a bundled overlay), so ExecStart refuses the whole
        # config. Rows are the ones that SURVIVE the repair — a row without an
        # id is dropped above and `ModelDefinitionSchema` rejects it anyway, so
        # it can never route a turn.
        _llamacpp_foreign_row = False
        if _llamacpp_takes_proxy:
            import urllib.parse as _lc_url

            def _lc_host(_raw):
                try:
                    return (_lc_url.urlsplit(_raw).hostname or "").lower() or None
                except ValueError:
                    return None

            _lc_ours = {"127.0.0.1", "localhost", "::1"}
            _lc_proxy_host = _lc_host(_proxy_root)
            if _lc_proxy_host:
                _lc_ours.add(_lc_proxy_host)
            for _r in (_repaired_entry.get("models") or []):
                if not isinstance(_r, dict):
                    continue
                _rid = _r.get("id")
                if not (isinstance(_rid, str) and _rid.strip()):
                    continue
                _rb = _r.get("baseUrl")
                if not (isinstance(_rb, str) and _rb.strip()):
                    continue
                if _lc_host(_rb.strip()) not in _lc_ours:
                    _llamacpp_foreign_row = True
                    break

        if _llamacpp_foreign_row:
            # The URL itself is never printed: an owner-configured endpoint can
            # carry user-info or query credentials, and the journal keeps what
            # it is given.
            print(
                "  Skipped llamacpp provider repair: a model row under"
                " models.providers.llamacpp names its own baseUrl on another"
                " host, and this box's local-AI token would be the bearer for"
                " it. The entry still has no models.providers.llamacpp.baseUrl,"
                " which OpenClaw's schema requires for this provider, so the"
                " gateway will refuse this config until you set one or remove"
                " that row's baseUrl."
            )
        if _llamacpp_takes_proxy and not _llamacpp_foreign_row:
            _repaired_entry["baseUrl"] = _proxy_root + "/setup-api/local-ai/llamacpp/v1"
            # The key travels WITH the baseUrl or not at all: our proxy accepts
            # only our bearer, so leaving a foreign apiKey beside it would be
            # the 401-per-turn the guard above exists to prevent.
            if _repaired_entry.get("apiKey") != _local_ai_token:
                if isinstance(_repaired_entry.get("apiKey"), str) and _repaired_entry["apiKey"].strip():
                    print("  Replaced models.providers.llamacpp.apiKey: the entry now points at this box's local-AI proxy, which accepts only its own bearer")
                _repaired_entry["apiKey"] = _local_ai_token
        if not isinstance(_llamacpp_entry, dict) and not _llamacpp_foreign_row:
            # Only on a FRESH entry. `api` is optional in the schema, and an
            # entry an operator deliberately left api-less routes as
            # openai-compatible anyway, so injecting it would change nothing but
            # their file.
            _repaired_entry["api"] = "openai-completions"
        if not _llamacpp_foreign_row:
            _providers_now["llamacpp"] = _repaired_entry
            changed = True
            if isinstance(_llamacpp_entry, dict):
                print(
                    "  Completed models.providers.llamacpp ("
                    + ", ".join(_llamacpp_gaps)
                    + "): OpenClaw's schema requires them"
                    + (
                        " — dropped " + str(_llamacpp_dropped_rows) + " model row(s) naming no id"
                        if _llamacpp_dropped_rows
                        else ""
                    )
                    # A value CHANGED is named for the same reason a value
                    # discarded is: an id corrected in place is otherwise an
                    # invisible edit to the operator's own file.
                    + (
                        " — trimmed whitespace from " + str(_llamacpp_trimmed_rows) + " model row id(s)"
                        if _llamacpp_trimmed_rows
                        else ""
                    )
                )
            else:
                print(
                    "  Repaired models.providers.llamacpp for "
                    + ", ".join(_llamacpp_model_ids)
                )

# Reconciliation: the llamacpp rows' window vs the window llama-server runs.
#
# ai-models/configure writes a row's contextWindow/maxTokens from .env once,
# when Local AI is turned on, and the repair above only fills rows that are
# missing. So when .env moves (install.sh migrates the shipped 131072 to 32768)
# the server restarts at the new size while the row goes on claiming the old
# one, and OpenClaw sizes prompts and compaction for a window the server does
# not have — a long session ends in "context exceeded". A row may claim LESS
# than the server (harmless, and maybe an operator's choice), never MORE.
#
# Only on an entry routed through this box's own proxy (whose server is the one
# .env describes) and only on rows without a baseUrl of their own.
_lc_entry_now = _providers_now.get("llamacpp") if isinstance(_providers_now, dict) else None
_lc_base_now = _lc_entry_now.get("baseUrl") if isinstance(_lc_entry_now, dict) else None
if (
    isinstance(_lc_base_now, str)
    and _lc_base_now.strip().rstrip("/").endswith("/setup-api/local-ai/llamacpp/v1")
    and isinstance(_lc_entry_now.get("models"), list)
):
    def _lc_number(_v):
        return isinstance(_v, (int, float)) and not isinstance(_v, bool) and _v > 0

    _lc_resized = []
    for _row in _lc_entry_now["models"]:
        if not isinstance(_row, dict) or not isinstance(_row.get("id"), str):
            continue
        if isinstance(_row.get("baseUrl"), str) and _row["baseUrl"].strip():
            continue
        _row_ctx = _row.get("contextWindow")
        _row_max = _row.get("maxTokens")
        # A row that states no window is not one ai-models/configure wrote,
        # and OpenClaw resolves it its own way: left as it is.
        if not _lc_number(_row_ctx):
            continue
        if _row_ctx > _ctx:
            _row["contextWindow"] = _ctx
            # The output cap was sized for the window being replaced.
            _row["maxTokens"] = _max_tokens
            _lc_resized.append(_row["id"])
        elif _lc_number(_row_max) and _row_max > _row_ctx:
            _row["maxTokens"] = min(_max_tokens, int(_row_ctx))
            _lc_resized.append(_row["id"])
    if _lc_resized:
        changed = True
        print(
            "  Resized models.providers.llamacpp row(s) "
            + ", ".join(_lc_resized)
            + " to the window llama-server runs ("
            + str(_ctx)
            + " tokens, answers up to "
            + str(_max_tokens)
            + ")"
        )

    # The same rows, thinking per request (see _LLAMACPP_REASONING_COMPAT): a
    # row in the shape ClawBox wrote before — `reasoning: false`, no compat —
    # takes the declaration, and every reasoning row's model gets an `off`
    # default unless one is set. An owner's own compat is left as it is.
    if _llamacpp_reasoning:
        _lc_thinking = []
        _lc_defaults_models = None
        for _row in _lc_entry_now["models"]:
            if not isinstance(_row, dict) or not isinstance(_row.get("id"), str) or not _row["id"].strip():
                continue
            if isinstance(_row.get("baseUrl"), str) and _row["baseUrl"].strip():
                continue
            if _row.get("reasoning") is False and "compat" not in _row:
                _row["reasoning"] = True
                _row["compat"] = json.loads(json.dumps(_LLAMACPP_REASONING_COMPAT))
                _lc_thinking.append(_row["id"])
            if _row.get("reasoning") is not True:
                continue
            _agents_now = cfg.get("agents")
            _defaults_now = _agents_now.get("defaults") if isinstance(_agents_now, dict) else None
            if not isinstance(_defaults_now, dict):
                continue
            _lc_defaults_models = _defaults_now.get("models")
            if _lc_defaults_models is None:
                _lc_defaults_models = {}
                _defaults_now["models"] = _lc_defaults_models
            if not isinstance(_lc_defaults_models, dict):
                continue
            _ref = "llamacpp/" + _row["id"].strip()
            _entry = _lc_defaults_models.get(_ref)
            if _entry is None:
                _entry = {}
                _lc_defaults_models[_ref] = _entry
            if not isinstance(_entry, dict):
                continue
            _params = _entry.get("params")
            if _params is None:
                _params = {}
                _entry["params"] = _params
            if isinstance(_params, dict) and "thinking" not in _params:
                _params["thinking"] = "off"
                if _row["id"] not in _lc_thinking:
                    _lc_thinking.append(_row["id"])
        if _lc_thinking:
            changed = True
            print(
                "  Thinking on demand for models.providers.llamacpp row(s) "
                + ", ".join(_lc_thinking)
                + ": off by default, on when a chat or a message asks for it"
            )

# Reconciliation: models.providers.{llamacpp,ollama}.apiKey vs data/.local-ai-token.
#
# The repair above fires only on a SCHEMA GAP — no `baseUrl`, or a `models` list
# OpenClaw would reject. An entry that is complete and merely STALE has no gap,
# so until now nothing re-pointed its bearer, and a rebuilt board came up mute:
# `data/.local-ai-token` is minted at first boot (same second as `.mcp-token`
# and `.session-secret`) while the openclaw.json restored beside it still
# carries the token of the image it was built from. The proxy validates
# `Authorization` against that file (verifyLocalAiBearer, src/lib/local-ai-token.ts)
# and answers 401 to everything else, so EVERY agent turn on the local model
# dies before the model is ever reached and the web chat shows an
# authentication error. Re-saving the provider through
# POST /setup-api/ai-models/configure repaired it by hand, because that route
# writes getLocalAiToken(); nothing did it on boot.
#
# This is for the two local providers exactly what the `mcp.servers.clawbox`
# block near MCP_TOKEN_FILE is for the MCP bearer: a rotated secret cannot be
# allowed to leave the config pointing at the previous one. Unlike the repair
# above it runs on EVERY boot and does not care whether the entry is otherwise
# complete — staleness is the whole failure mode.
#
# Bounded tightly on purpose, and only ever narrower than the repair above:
#
#   * ONLY an entry already pointing at THIS box's local-AI proxy. That is the
#     one endpoint for which this file is the credential; an operator's own
#     llama-server or ollama on loopback keeps the key they gave it. A baseUrl
#     is never written here — a wrong endpoint is the repair's business.
#   * NEVER over a missing or too-short token file. Writing "" would turn a key
#     that might still be working into one that certainly is not.
#   * NEVER onto an entry carrying a model row on another host: `apiKey` is
#     PROVIDER-WIDE (OpenClaw resolves a row as `model.baseUrl ?? provider.baseUrl`
#     and has no per-model credential slot), so such a row would be mailed this
#     box's token on every turn. Same rule, same reason, as the repair above.
#
# Self-contained rather than sharing the repair's helpers: each of these regions
# is extracted and executed on its own by its regression suite, which is also
# why the OpenRouter repair further down repeats what it repeats.
import urllib.parse as _lai_url

_LAI_PROVIDERS = ("llamacpp", "ollama")


def _lai_host(_raw):
    try:
        return (_lai_url.urlsplit(_raw).hostname or "").lower() or None
    except ValueError:
        return None


def _lai_proxy_hosts():
    """Loopback, plus the authority of an explicitly configured proxy root.

    CLAWBOX_LOCAL_AI_PROXY_BASE_URL lives in $CLAWBOX_ROOT/.env, and NEITHER
    gateway unit loads that file (see the longer note in the repair above), so
    reading the process environment alone would miss it — and a box with a
    custom proxy root would go on drifting with nothing said. One key is read,
    never the whole file into the gateway's environment. The bare except is the
    same precaution the repair takes: .env is clawbox-writable, and one
    undecodable byte in it must not fail ExecStartPre under `set -euo pipefail`.
    """
    _hosts = {"127.0.0.1", "localhost", "::1"}
    _root = (os.environ.get("CLAWBOX_LOCAL_AI_PROXY_BASE_URL") or "").strip()
    if not _root:
        try:
            with open(os.path.join(_clawbox_root, ".env"), encoding="utf-8", errors="replace") as _lai_ef:
                for _lai_line in _lai_ef:
                    _lai_line = _lai_line.strip()
                    if _lai_line.startswith("export "):
                        _lai_line = _lai_line[len("export "):].strip()
                    _lai_key, _, _lai_value = _lai_line.partition("=")
                    if _lai_key.strip() != "CLAWBOX_LOCAL_AI_PROXY_BASE_URL":
                        continue
                    _lai_value = _lai_value.strip()
                    if (
                        len(_lai_value) >= 2
                        and _lai_value[0] == _lai_value[-1]
                        and _lai_value[0] in ("'", '"')
                    ):
                        _lai_value = _lai_value[1:-1]
                    _root = _lai_value.strip()
        except Exception:
            _root = ""
    if _root:
        _root_host = _lai_host(_root)
        if _root_host:
            _hosts.add(_root_host)
    return _hosts


def _lai_is_our_proxy(_base_url, _provider_id, _hosts):
    """OUR proxy for THIS provider — not merely something on loopback.

    getLocalAiProxyBaseUrl() writes `<root>/setup-api/local-ai/<provider>` for
    ollama and the same with a `/v1` suffix for llamacpp, so the path is what
    separates our proxy from the operator's own `http://127.0.0.1:8080/v1`. The
    segment boundary stops `/setup-api/local-ai/ollama-of-theirs` from passing
    as `ollama`.
    """
    if _lai_host(_base_url) not in _hosts:
        return False
    try:
        _path = _lai_url.urlsplit(_base_url).path or ""
    except ValueError:
        return False
    _prefix = "/setup-api/local-ai/" + _provider_id
    return _path == _prefix or _path.startswith(_prefix + "/")


def _lai_row_on_another_host(_entry, _hosts):
    # A row without an id is skipped: ModelDefinitionSchema requires a non-empty
    # one, so it can never route a turn and can never receive the bearer. A URL
    # that will not parse counts as foreign — guessing permissively is the wrong
    # way to be wrong about a credential.
    _rows = _entry.get("models")
    for _lai_row in _rows if isinstance(_rows, list) else []:
        if not isinstance(_lai_row, dict):
            continue
        _lai_rid = _lai_row.get("id")
        if not (isinstance(_lai_rid, str) and _lai_rid.strip()):
            continue
        _lai_rb = _lai_row.get("baseUrl")
        if not (isinstance(_lai_rb, str) and _lai_rb.strip()):
            continue
        if _lai_host(_lai_rb.strip()) not in _hosts:
            return True
    return False


# Containers are READ, never created: a box with no `models.providers` has no
# local provider to reconcile, and adding an empty one would be an edit to a
# config this block was not asked to change.
_lai_models = cfg.get("models")
_lai_providers = _lai_models.get("providers") if isinstance(_lai_models, dict) else None
if isinstance(_lai_providers, dict):
    # STRICT utf-8, and a decode failure is an unreadable file rather than a
    # repaired one. `open()` would otherwise decode by the boot locale — LANG is
    # unset under systemd, so ascii — and one stray byte in a truncated or
    # half-written token file would raise UnicodeDecodeError, which is NOT an
    # OSError, straight out of this heredoc: ExecStartPre fails under
    # `set -euo pipefail` and the box gets no gateway at all over a credential
    # it could simply have declined to use. errors="replace" is deliberately NOT
    # the answer here as it is for .env below: a token silently repaired into a
    # different string is one this block would then WRITE into the config. An
    # empty value falls into the short-token guard, which refuses and says why.
    _lai_token_file = os.path.join(_clawbox_root, "data", ".local-ai-token")
    try:
        with open(_lai_token_file, encoding="utf-8") as _lai_tf:
            _lai_token = _lai_tf.read().strip()
    except (OSError, UnicodeDecodeError):
        _lai_token = ""
    _lai_hosts = _lai_proxy_hosts()

    for _lai_provider in _LAI_PROVIDERS:
        _lai_entry = _lai_providers.get(_lai_provider)
        if not isinstance(_lai_entry, dict):
            continue
        _lai_base = _lai_entry.get("baseUrl")
        if not (isinstance(_lai_base, str) and _lai_base.strip()):
            continue
        if not _lai_is_our_proxy(_lai_base.strip(), _lai_provider, _lai_hosts):
            continue
        if _lai_entry.get("apiKey") == _lai_token:
            continue
        # A key that RESOLVES ELSEWHERE is not drift, and is not ours to flatten
        # into a literal. OpenClaw accepts a SecretRef object
        # ({source, provider, id}) and a `${VAR}` interpolation as credentials —
        # is_strong_gateway_token() at the top of this file already decides the
        # same question the same way for the gateway token — and this block can
        # resolve neither, so it cannot tell a stale one from a current one.
        #
        # Overwriting would be worse than an invisible edit to the operator's
        # file. getLocalAiToken() (src/lib/local-ai-token.ts) prefers
        # process.env.LOCAL_AI_TOKEN over the token FILE and returns before ever
        # writing it, so on a box that sets it `${LOCAL_AI_TOKEN}` is the
        # CORRECT key while data/.local-ai-token may hold a stale one — and
        # replacing the first with the second would cause the exact 401 this
        # block exists to remove. Checked BEFORE the token-file guard below so a
        # correctly-referenced key never draws a warning, and silent: a
        # resolvable reference is a working configuration, not a fault.
        _lai_key_now = _lai_entry.get("apiKey")
        if not (_lai_key_now is None or isinstance(_lai_key_now, str)):
            continue
        if (
            isinstance(_lai_key_now, str)
            and _lai_key_now.startswith("${")
            and _lai_key_now.endswith("}")
            and len(_lai_key_now) > 3
        ):
            continue
        # The token itself is never printed, here or in the warning below: the
        # journal keeps what it is given, and this is the credential the whole
        # local-AI path turns on.
        if len(_lai_token) < 16:
            print(
                "  WARN: models.providers." + _lai_provider + " points at this"
                " box's local-AI proxy but " + _lai_token_file + " is missing or"
                " too short to be a token this box wrote, so the configured key"
                " is left as it is — the proxy will answer 401 to every turn of"
                " the local model until that file is restored."
            )
            continue
        if _lai_row_on_another_host(_lai_entry, _lai_hosts):
            print(
                "  Skipped the models.providers." + _lai_provider + ".apiKey"
                " reconciliation: a model row under it names its own baseUrl on"
                " another host, and this entry's key is the bearer for every row"
                " of the entry. Remove that row's baseUrl, or give it one on this"
                " box, to have the key refreshed on boot."
            )
            continue
        _lai_entry["apiKey"] = _lai_token
        changed = True
        print(
            "  Reconciled models.providers." + _lai_provider + ".apiKey with"
            " data/.local-ai-token: the entry points at this box's local-AI"
            " proxy, which accepts only the current bearer."
        )

# Reconciliation: the external AI engine (TASK-2376).
#
# Settings -> Local AI -> External engine makes an OpenAI-compatible endpoint
# the owner runs the box's Local AI: `models.providers.clawext` in this file,
# the primary through chat/model, and a record in the device store
# (`external_engine`: base URL, model, window, output cap, image input, reasoning — the
# key in its own 0600 file, data/.external-engine-key). Nothing above touches a
# provider it does not own, so a start keeps the entry as it is; this block is
# the half that PUTS IT BACK when the store says an engine is selected and the
# entry is gone or differs — a dual box that ran Hermes when the engine was
# saved, a doctor pass, a config restored from an older backup. Only ClawBox's
# own keys are written (an owner's extra header on the entry survives), the
# primary and fallbacks are never touched, and nothing starts llama.cpp or
# Ollama: while an engine is selected the Local AI proxy refuses to.
# No record (the appliance default) → nothing happens, whatever the file holds.
_ext_store_path = os.environ.get("CLAWBOX_DEVICE_STORE") or os.path.join(_clawbox_root, "data", "config.json")
_ext_record = None
try:
    with open(_ext_store_path) as _ext_f:
        _ext_store = json.load(_ext_f)
    if isinstance(_ext_store, dict) and isinstance(_ext_store.get("external_engine"), dict):
        _ext_record = _ext_store["external_engine"]
except Exception:
    _ext_record = None

def _ext_pos_int(v):
    return v if isinstance(v, int) and not isinstance(v, bool) and v > 0 else None

def _ext_host_refused(base):
    # The same rule as refusedEngineHost (src/lib/external-engine-shared.ts):
    # never a link-local / cloud-metadata or unspecified target; loopback, LAN
    # and public hosts are the feature.
    # (Imported as whole modules on purpose: other test suites slice this
    # script starting at the first line that imports urlsplit by name.)
    try:
        import ipaddress as _ext_ip
        import urllib.parse as _ext_urlparse
        host = (_ext_urlparse.urlsplit(base).hostname or "").rstrip(".").lower()
    except Exception:
        return True
    if host in ("metadata.google.internal", "metadata.goog", "metadata"):
        return True
    try:
        ip = _ext_ip.ip_address(host.split("%")[0])
    except ValueError:
        return False
    mapped = getattr(ip, "ipv4_mapped", None)
    if mapped is not None:
        ip = mapped
    if ip.version == 6 and ip in _ext_ip.ip_network("64:ff9b::/96"):
        ip = _ext_ip.ip_address(int(ip) & 0xFFFFFFFF)
    if ip.version == 4 and ip in _ext_ip.ip_network("0.0.0.0/8"):
        return True
    return ip.is_link_local or ip.is_unspecified

if _ext_record is not None:
    _ext_base = _ext_record.get("baseUrl")
    _ext_model = _ext_record.get("modelId")
    _ext_ctx = _ext_pos_int(_ext_record.get("contextWindow"))
    _ext_max = _ext_pos_int(_ext_record.get("maxTokens"))
    _ext_valid = (
        isinstance(_ext_base, str) and re.match(r"^https?://[^\s/?#@]+(/[^\s?#]*)?$", _ext_base) is not None
        and "/setup-api/" not in _ext_base
        and not _ext_host_refused(_ext_base)
        and isinstance(_ext_model, str) and re.match(r"^[A-Za-z0-9][A-Za-z0-9_./:-]*$", _ext_model) is not None
        and _ext_ctx is not None and _ext_max is not None
    )
    if not _ext_valid:
        print("  External engine record in the device store is malformed; models.providers.clawext left as it is.")
    else:
        _ext_key = None
        try:
            with open(os.path.join(_clawbox_root, "data", ".external-engine-key")) as _ext_kf:
                _ext_key = _ext_kf.read().strip() or None
        except Exception:
            _ext_key = None
        if not isinstance(cfg.get("models"), dict):
            cfg["models"] = {}
        if not isinstance(cfg["models"].get("providers"), dict):
            cfg["models"]["providers"] = {}
        _ext_providers = cfg["models"]["providers"]
        _ext_entry = _ext_providers.get("clawext")
        _ext_entry = dict(_ext_entry) if isinstance(_ext_entry, dict) else {}
        if _ext_key is None:
            # No key file: keep whatever key the entry already carries.
            _ext_key = _ext_entry.get("apiKey") if isinstance(_ext_entry.get("apiKey"), str) and _ext_entry.get("apiKey") else "none"
        _ext_name = [p for p in _ext_model.split("/") if p][-1]
        # TASK-2497: a reasoning engine keeps `reasoning: true` and its effort
        # contract (EXTERNAL_ENGINE_REASONING_COMPAT in src/lib/external-engine.ts:
        # Off sent as `none`, low/medium/high as they are); anything but an
        # explicit true in the record — a record from before the switch — is off.
        _ext_reasoning = _ext_record.get("reasoning") is True
        _ext_model_entry = {
            "id": _ext_model,
            "name": _ext_name,
            "reasoning": _ext_reasoning,
            "input": ["text", "image"] if _ext_record.get("imageInput") is True else ["text"],
            "cost": {"input": 0, "output": 0, "cacheRead": 0, "cacheWrite": 0},
            "contextWindow": _ext_ctx,
            "maxTokens": min(_ext_max, _ext_ctx),
        }
        if _ext_reasoning:
            _ext_model_entry["compat"] = {
                "supportedReasoningEfforts": ["none", "low", "medium", "high"],
                "reasoningEffortMap": {"off": "none"},
            }
        _ext_want = {
            "baseUrl": _ext_base,
            "api": "openai-completions",
            "apiKey": _ext_key,
            "models": [_ext_model_entry],
        }
        _ext_merged = dict(_ext_entry)
        _ext_merged.update(_ext_want)
        if _ext_merged != _ext_entry:
            _ext_providers["clawext"] = _ext_merged
            changed = True
            print(
                "  Restored models.providers.clawext (the external AI engine selected as"
                " Local AI) from the device store: model " + _ext_model + " at " + _ext_base + "."
            )

# Model migration: legacy ChatGPT-subscription devices can have their active
# model — or a fallback — stored as `openai/<gpt>` from before the setup UI
# routed ChatGPT picks through Codex. On a device with ChatGPT (Codex OAuth)
# auth and NO OpenAI API key, that id resolves to api.openai.com, which 401s
# with "Missing bearer or basic authentication in header": either on the
# active turn, or — more often — only once the OAuth token first refreshes
# and the failover chain reaches the keyless `openai/*` fallback, which
# surfaces as a FailoverError days into use. The chat-model pick route already
# rewrites `openai/<gpt>` -> `codex/<gpt>`, but only when the user re-picks the
# model; existing configs never re-pick, so migrate primary + fallbacks here on
# gateway start.
#
# Deliberately still a hand-kept copy, while the app derives its ChatGPT surface
# from the installed core's own `extensions/openai` manifest
# (src/lib/chatgpt-surface.ts): the one consumer below is the OpenClaw 1 branch,
# and an OpenClaw 1 box's core predates every model the derivation would add. So
# this mirrors the app's FALLBACK list, which is what
# src/tests/unit/gateway-pre-start-codex-models.test.ts pins it against.
# Mirrors CODEX_MODELS in src/lib/provider-models.ts,
# the one list src/lib/subscription-surface.ts also reads, and hasOpenAiApiKeyProfile /
# hasCodexOauthProfile in src/app/setup-api/chat/model/route.ts. Guarded on
# "codex OAuth present AND no OpenAI API key" so dual-auth / API-key boxes,
# where openai/* is a valid keyed route, are left untouched.
_CODEX_SUPPORTED = (
    "gpt-5.6-sol", "gpt-5.6-terra", "gpt-5.6-luna",
    "gpt-5.5", "gpt-5.4", "gpt-5.4-mini",
    "gpt-5.3-codex-spark", "gpt-6.3-astra",
)

def _auth_profiles():
    _auth = cfg.get("auth")
    _profiles = _auth.get("profiles") if isinstance(_auth, dict) else None
    return _profiles.values() if isinstance(_profiles, dict) else []

def _has_openai_api_key_profile():
    for _entry in _auth_profiles():
        if not isinstance(_entry, dict):
            continue
        _p = str(_entry.get("provider", "")).strip().lower()
        _m = str(_entry.get("mode", "")).strip().lower()
        if _p == "openai" and _m in ("token", "api_key", "api-key"):
            return True
    return False

def _has_openai_oauth_profile():
    # The OpenClaw 2 shape: the ChatGPT sign-in is an OAuth profile of the
    # OPENAI provider (src/lib/chatgpt-subscription.ts), beside the API-key one.
    for _entry in _auth_profiles():
        if not isinstance(_entry, dict):
            continue
        _p = str(_entry.get("provider", "")).strip().lower()
        _m = str(_entry.get("mode", "")).strip().lower()
        if _p == "openai" and _m == "oauth":
            return True
    return False

def _has_codex_oauth_profile():
    for _entry in _auth_profiles():
        if not isinstance(_entry, dict):
            continue
        _p = str(_entry.get("provider", "")).strip().lower()
        _m = str(_entry.get("mode", "")).strip().lower()
        if _p == "codex" and _m == "oauth":
            return True
    return False

def _openai_gpt_to_codex(model_id):
    # `openai/<codex-supported gpt>` -> `codex/<gpt>`; otherwise None (leave as-is).
    if not isinstance(model_id, str):
        return None
    _m = model_id.strip()
    if not _m.lower().startswith("openai/"):
        return None
    _bare = _m[len("openai/"):]
    return "codex/" + _bare if _bare.lower() in _CODEX_SUPPORTED else None

# OpenClaw 2 migrates every codex/* reference to openai/* itself (doctor
# --fix, "retaining Codex runtime intent") — rewriting the other way here
# would fight that migration on every boot. Bound via globals() because the
# unit tests run this block extracted from the file.
_clawbox_v2_codex = bool(globals().get("CLAWBOX_OPENCLAW_V2", False))
if (not _clawbox_v2_codex) and _has_codex_oauth_profile() and not _has_openai_api_key_profile():
    _migrated_primary = _openai_gpt_to_codex(model_defaults.get("primary"))
    if _migrated_primary:
        model_defaults["primary"] = _migrated_primary
        changed = True
    _fallbacks = model_defaults.get("fallbacks")
    if isinstance(_fallbacks, list):
        for _i, _fb in enumerate(_fallbacks):
            _migrated_fb = _openai_gpt_to_codex(_fb)
            if _migrated_fb and _migrated_fb != _fallbacks[_i]:
                _fallbacks[_i] = _migrated_fb
                changed = True

# agentRuntime routing for codex models.
#
# `agents.defaults.models["codex/*"].agentRuntime = {"id": "codex"}` is what
# sends a codex turn through the Codex app-server harness. WITHOUT it core
# falls back to its generic HTTP responses transport, which posts to
# https://chatgpt.com/backend-api/responses -- a browser endpoint Cloudflare
# managed-challenges -- and every turn dies with "the provider returned an HTML
# error page". The real Codex API is /backend-api/codex/responses, and only the
# app-server addresses it correctly. Proven on a live box 2026-07-28: with the
# key, `CODEX OK`; remove the key, restart, same box, HTML challenge. See #280.
#
# ClawBox used to delete this key unconditionally, because
# @openclaw/codex >= 2026.5.27 writes it and an older *pinned* core rejected it
# in strict config validation, bricking the AI provider page. That is still
# worth guarding on v1. OpenClaw 2 natively uses this key to retain runtime
# intent while migrating codex/* references to openai/*, so deleting it there
# erases the only signal that the migrated model still requires Codex.
#
# Also seed the entry for any codex model the box is actually configured to
# use, so picking one in the UI works after the next gateway start rather than
# needing the key added by hand.
agents_models = agents_defaults.get("models")
if not isinstance(agents_models, dict):
    agents_models = {}

def _is_codex_ref(model_id):
    return isinstance(model_id, str) and model_id.strip().lower().startswith("codex/")

# OpenClaw 2 references the ChatGPT subscription as `openai/<id>` and keeps the
# Codex runtime on THAT entry (src/lib/chatgpt-subscription.ts), so a seed that
# only recognises the retired namespace restores nothing on the core ClawBox
# pins — and the arm is the one thing standing between a ChatGPT turn and the
# Cloudflare-challenged browser endpoint.
#
# Widened, but only where the reference cannot be anything else: a box holding
# the sign-in and NO OpenAI API key. On a box with both credentials an
# `openai/<id>` is ambiguous at boot, and arming it would push an API-key turn
# through the Codex app-server with no ChatGPT account behind it. That one is
# decided by the chat route, which knows the row the owner picked.
_v2_chatgpt_only = (
    _clawbox_v2_codex
    and _has_openai_oauth_profile()
    and not _has_openai_api_key_profile()
)

def _needs_codex_runtime(model_id):
    if _is_codex_ref(model_id):
        return True
    return (
        _v2_chatgpt_only
        and isinstance(model_id, str)
        and model_id.strip().lower().startswith("openai/")
    )

_codex_refs = set()
if _needs_codex_runtime(model_defaults.get("primary")):
    _codex_refs.add(model_defaults["primary"].strip())
for _fb in model_defaults.get("fallbacks") or []:
    if _needs_codex_runtime(_fb):
        _codex_refs.add(_fb.strip())
for _model_key in list(agents_models.keys()):
    if _needs_codex_runtime(_model_key):
        _codex_refs.add(_model_key)

# The OTHER side of the seed, and the only remover on the box. On v1 the rule
# was "an agentRuntime outside the codex/ namespace is stale", which the
# namespace made safe. On v2 the namespace says nothing — both OpenAI lanes are
# `openai/<id>` — so this fires only on POSITIVE evidence that the arm is
# stale: the box holds an OpenAI API key and NO ChatGPT sign-in of any kind.
# There is then no account for the arm to route to and every turn on that model
# dies on the Cloudflare-challenged browser endpoint — the recovery for a box
# whose sign-in was removed while the arm stayed.
#
# Absence of evidence is not evidence: a config with no auth block at all is an
# unconfigured or half-read box, and `doctor --fix` writes exactly this arm
# when it migrates a `codex/<id>` reference, so stripping there would fight the
# core's own migration. And where a sign-in DOES exist the reference is
# ambiguous at boot — the chat and configure routes own that one, and both now
# write AND clear it from the row the owner picked.
def _has_any_chatgpt_signin():
    for _entry in _auth_profiles():
        if not isinstance(_entry, dict):
            continue
        _p = str(_entry.get("provider", "")).strip().lower()
        _m = str(_entry.get("mode", "")).strip().lower()
        if _m == "oauth" and _p in ("openai", "codex", "openai-codex"):
            return True
    return False

_v2_no_chatgpt = (
    _clawbox_v2_codex
    and _has_openai_api_key_profile()
    and not _has_any_chatgpt_signin()
)

def _armed_codex(entry):
    _rt = entry.get("agentRuntime")
    if not isinstance(_rt, dict):
        return False
    return str(_rt.get("id", "")).strip().lower() == "codex"

for _model_key, _model_val in list(agents_models.items()):
    if not isinstance(_model_val, dict):
        continue
    _stale_v1 = (not _clawbox_v2_codex) and not _is_codex_ref(_model_key)
    _stale_v2 = _v2_no_chatgpt and _armed_codex(_model_val)
    if (_stale_v1 or _stale_v2) and "agentRuntime" in _model_val:
        del _model_val["agentRuntime"]
        changed = True

for _ref in sorted(_codex_refs):
    _entry = agents_models.get(_ref)
    if not isinstance(_entry, dict):
        _entry = {}
        agents_models[_ref] = _entry
        changed = True
    if _entry.get("agentRuntime") != {"id": "codex"}:
        _entry["agentRuntime"] = {"id": "codex"}
        changed = True

if _codex_refs or agents_models:
    agents_defaults["models"] = agents_models

# Security migration: older ClawBox versions silently wrote
# channels.telegram.dmPolicy="open" + allowFrom=["*"] at bot-token setup,
# which opened the bot — and the agent's shell/file/system_power tools —
# to any Telegram user who found the handle. Strip those keys on every
# gateway start so updated devices re-secure themselves without needing
# a bot-token reconfigure or factory reset. No-op on already-safe configs.
#
# Discord gets the same treatment for the same reason, with two differences.
#
# First, ClawBox now writes `channels.discord.allowFrom` itself, holding ONLY the
# numeric ids of the servers' owners (setDiscordToken/setDiscordAccess), so the
# person who connected the bot can DM it without a pairing code. Those specific
# ids survive; "*", names and every other shape are still stripped.
#
# Second, `channels.discord.dmPolicy: "allowlist"` can be an INTENTIONAL, owned
# value rather than inherited drift. When the owner picks the allowlist over the
# pairing default (ClawBox never writes it), deleting it on every boot undid
# that choice at each start, and an owner who re-applies it fought the boot over
# the same key. So a discord `allowlist` is preserved here;
# legacy "open", "pairing" and any other shape are still removed, which keeps
# older devices self-securing.
channels = cfg.get("channels")
if isinstance(channels, dict):
    for _channel_name in ("telegram", "discord"):
        _channel = channels.get(_channel_name)
        if not isinstance(_channel, dict):
            continue
        if "dmPolicy" in _channel:
            _owned_allowlist = _channel_name == "discord" and _channel.get("dmPolicy") == "allowlist"
            if not _owned_allowlist:
                del _channel["dmPolicy"]
                changed = True
        if "allowFrom" in _channel:
            _kept = []
            if _channel_name == "discord" and isinstance(_channel["allowFrom"], list):
                _kept = [
                    _id for _id in _channel["allowFrom"]
                    if isinstance(_id, str) and re.fullmatch(r"[0-9]{15,25}", _id)
                ]
            if not _kept:
                del _channel["allowFrom"]
                changed = True
            elif _kept != _channel["allowFrom"]:
                _channel["allowFrom"] = _kept
                changed = True
        # An allowlist policy with no senders is not a secure default, it is a
        # broken one: OpenClaw treats it as a config problem and drops every
        # inbound DM, so the box reads "channel active" while nothing arrives and
        # no pairing prompt is ever offered. Sanitation above can empty the list
        # on its own (only numeric ids survive), so the preserved discord
        # allowlist has to be conditional on the list it depends on: drop the
        # policy when it has nothing left to allow, and fall back to the pairing
        # default, which at least reaches the owner.
        if _channel.get("dmPolicy") == "allowlist" and not _channel.get("allowFrom"):
            del _channel["dmPolicy"]
            changed = True
        # Config-validity migration: a bot set up on an older OpenClaw can carry
        # a channels.<name>.groupPolicy value the current schema no longer
        # accepts (allowed: open, disabled, allowlist). One invalid value makes
        # the WHOLE config invalid, so the gateway loads nothing and the bot goes
        # silent ("channel active" but never replies). Reset unknown values to
        # the secure default so the device self-heals on the next gateway start
        # — ClawBox exposes no group-chat UI, so "disabled" (bot ignores group
        # chats; owner DMs still work) is the safe choice.
        if _channel.get("groupPolicy") not in (None, "open", "disabled", "allowlist"):
            _channel["groupPolicy"] = "disabled"
            changed = True

# One conversation per contact. OpenClaw's `session.dmScope` default, "main",
# keeps the direct messages of every contact in the agent's main conversation:
# right for a box only its owner writes to. With more than one contact it is set
# to "per-channel-peer", so each approved contact gets a conversation of their
# own. ClawBox sets it before it approves a second contact
# (needsContactConversations in src/lib/openclaw-config.ts, which counts the same
# way); this is for boxes that have several already, and for contacts approved
# with `openclaw pairing approve`. Counted after the channel cleanup above: what
# it removed lets nobody in any more. A value already there is left alone.
# With it goes `tools.sessions.visibility`: "tree" keeps the assistant's session
# tools to the conversation they are used in. Set where it is unset or "all"; a
# narrower value is left alone. Each of the two is decided by itself.
def _several_contacts():
    import glob, shutil, sqlite3, tempfile, urllib.parse
    _contacts = set()
    _many = False
    _entries = []
    for _name, _root in (channels.items() if isinstance(channels, dict) else ()):
        if not isinstance(_root, dict):
            continue
        _accounts = _root.get("accounts")
        _blocks = [_root] + (list(_accounts.values()) if isinstance(_accounts, dict) else [])
        # `dm` is where older configs keep `policy` and `allowFrom`; OpenClaw still reads it.
        _blocks += [_b.get("dm") for _b in _blocks if isinstance(_b, dict)]
        for _block in _blocks:
            if not isinstance(_block, dict):
                continue
            if "open" in (_block.get("dmPolicy"), _block.get("policy")):
                _many = True
            if isinstance(_block.get("allowFrom"), list):
                _entries += [(_name, _entry) for _entry in _block["allowFrom"]]
    _home = os.path.dirname(cfg_path)
    _db_path = os.path.join(_home, "state", "openclaw.sqlite")
    try:
        if os.path.exists(_db_path):
            def _approved(_path, _mode):
                _db = sqlite3.connect("file:" + urllib.parse.quote(_path) + "?mode=" + _mode, uri=True, timeout=2)
                try:
                    # As connect_ro in openclaw-db-maintenance.py: skip a schema entry this SQLite cannot parse.
                    _db.execute("PRAGMA writable_schema = ON")
                    return _db.execute("SELECT channel_key, entry FROM channel_pairing_allow_entries").fetchall()
                finally:
                    _db.close()

            def _files():
                _seen = {}
                for _suffix in ("", "-wal", "-journal"):
                    try:
                        _stat = os.stat(_db_path + _suffix)
                        _seen[_suffix] = (_stat.st_ino, _stat.st_size, _stat.st_mtime_ns)
                    except FileNotFoundError:
                        pass
                return _seen

            for _try in range(4):
                try:
                    _entries += _approved(_db_path, "ro")
                    break
                except sqlite3.OperationalError as _err:
                    if "no such table" in str(_err):
                        raise
                    _locked = _err
                # Something holds it locked: read a copy, with its log or its
                # journal, taken while none of them changed. SQLite recovers that
                # as after a crash, to what is committed; hence opened for writing.
                with tempfile.TemporaryDirectory(dir=_home) as _copy_dir:
                    _copy = os.path.join(_copy_dir, "openclaw.sqlite")
                    _before = _files()
                    try:
                        for _suffix in _before:
                            shutil.copyfile(_db_path + _suffix, _copy + _suffix)
                    except FileNotFoundError:
                        continue
                    if _files() == _before:
                        _entries += _approved(_copy, "rw")
                        break
            else:
                raise _locked
        else:
            # Not migrated to the database yet: one `<channel>-<account>-allowFrom.json` each.
            for _file in glob.glob(os.path.join(glob.escape(_home), "credentials", "*-allowFrom.json")):
                try:
                    with open(_file) as _fh:
                        _entries += [(os.path.basename(_file).split("-")[0], _entry) for _entry in json.load(_fh).get("allowFrom") or []]
                except Exception as _err:
                    print(f"  WARN: {os.path.basename(_file)} could not be read ({type(_err).__name__}); counting the other contacts")
    except Exception as _err:
        print(f"  WARN: the approved contacts could not be read ({type(_err).__name__}); counting the configured ones alone")
    for _name, _entry in _entries:
        _id = str(_entry or "").strip().lower()
        if _id == "*" or _id.startswith("accessgroup:"):
            _many = True
        elif _id:
            # `tg:123`, `telegram:123` and `123` are one sender, as are `+359…` and `359…`.
            _contacts.add((_name, re.sub(r"^\+", "", re.sub(r"^(?:[a-z]+:)+", "", _id))))
    return _many or len(_contacts) > 1

_session = {} if cfg.get("session") is None else cfg["session"]
_tools = {} if cfg.get("tools") is None else cfg["tools"]
_session_tools = ({} if _tools.get("sessions") is None else _tools["sessions"]) if isinstance(_tools, dict) else None
_set_scope = isinstance(_session, dict) and _session.get("dmScope") is None
_set_visibility = isinstance(_session_tools, dict) and _session_tools.get("visibility") in (None, "all")
if (_set_scope or _set_visibility) and _several_contacts():
    if _set_scope:
        cfg["session"] = {**_session, "dmScope": "per-channel-peer"}
        print("  More than one contact can write to the assistant: each gets a conversation of their own (session.dmScope)")
    if _set_visibility:
        cfg["tools"] = {**_tools, "sessions": {**_session_tools, "visibility": "tree"}}
        print("  More than one contact can write to the assistant: its session tools keep to the conversation they are used in (tools.sessions.visibility)")
    changed = True

# OpenClaw 2 split some formerly bundled channels into consent-gated external
# plugins. A legacy config can retain plugins.entries.<channel>.enabled=true
# even when that channel is explicitly disabled; core then tries to repair the
# absent plugin, blocks on capability consent, and refuses gateway readiness.
# Remove only that contradictory stale enablement. An enabled channel, or a
# plugin entry the owner explicitly disabled, is preserved.
#
# WHATSAPP JOINED THE LIST WITH THE 2026.9.3 PIN (TASK-788), and unlike slack the
# state is ours rather than a legacy config: `/whatsapp/unpair` writes
# `channels.whatsapp.enabled = false` and leaves `plugins.entries.whatsapp`
# saying true, which is exactly this contradiction. 2026.9.1 also stopped LOADING
# a plugin whose channel is off (measured, both cores), so the entry describes a
# plugin the core will not load however often it is asked — and the re-link path
# that needs it back writes it itself (`ensureChannelPlugin`).
plugin_entries = (cfg.get("plugins") or {}).get("entries") if isinstance(cfg.get("plugins"), dict) else None
if isinstance(plugin_entries, dict) and isinstance(channels, dict):
    for _channel_name in ("slack", "whatsapp"):
        _entry = plugin_entries.get(_channel_name)
        _channel = channels.get(_channel_name)
        if (
            isinstance(_entry, dict)
            and _entry.get("enabled") is True
            and isinstance(_channel, dict)
            and _channel.get("enabled") is False
        ):
            del plugin_entries[_channel_name]
            changed = True

# Migration: devices that configured OpenRouter before the provider-def
# fix have `auth.profiles.openrouter:default` set but no
# `models.providers.openrouter` entry, so OpenClaw's runtime has no
# baseUrl to call and every chat turn silently returns `usage: 0/0/0`.
# Fix those in place on gateway start. The configure route now writes the
# provider def on new setups, so only legacy devices will hit this branch.
# The `models` array is UI-only — OpenClaw routes any `openrouter/<slug>`
# through the same baseUrl, so listing just the current default is enough.
auth_profiles = cfg.get("auth", {}).get("profiles", {}) if isinstance(cfg.get("auth"), dict) else {}
has_openrouter_auth = isinstance(auth_profiles, dict) and "openrouter:default" in auth_profiles
# `models` and `models.providers` are not guaranteed to be objects. A hand-edited
# or half-written config can leave a scalar in either, and `.setdefault` on a str
# — or `.get` on the None a `"providers": null` yields — raises AttributeError.
# This line runs on EVERY config, not only on OpenRouter boxes, and under
# `set -euo pipefail` an exception here aborts ExecStartPre: the gateway never
# reaches ExecStart at all. Repair the containers instead, the way the llamacpp
# repair above already does, and say so rather than silently discarding a value.
_models_block = cfg.get("models")
if not isinstance(_models_block, dict):
    if _models_block is not None:
        print("  WARN: models was not an object; replacing it — OpenClaw's schema requires one")
        # Persisted deliberately: the value on disk fails validation as it
        # stands, so writing the object form IS the repair. Left unpersisted it
        # would warn on every boot and be undone by the next writer.
        changed = True
    _models_block = {}
    cfg["models"] = _models_block
models_providers = _models_block.get("providers")
if not isinstance(models_providers, dict):
    if models_providers is not None:
        print("  WARN: models.providers was not an object; replacing it")
        changed = True
    models_providers = {}
    _models_block["providers"] = models_providers
if has_openrouter_auth and not models_providers.get("openrouter"):
    primary = (cfg.get("agents", {}).get("defaults", {}).get("model", {}) or {}).get("primary", "")
    # The runtime trims the ref before it checks the prefix, and a bare
    # "openrouter/" leaves an EMPTY id — which ModelDefinitionSchema rejects
    # (id.min(1)), failing validation for the whole openclaw.json. OpenRouter
    # routes any `openrouter/<slug>` through the same baseUrl and this list is
    # UI-only, so falling back to the bundled default is both safe and honest.
    default_model = ""
    if isinstance(primary, str) and primary.strip().startswith("openrouter/"):
        default_model = primary.strip()[len("openrouter/"):].strip()
    if not default_model:
        default_model = "moonshotai/kimi-k2-0905"
    models_providers["openrouter"] = {
        "baseUrl": "https://openrouter.ai/api/v1",
        "api": "openai-completions",
        "apiKey": "openrouter-ref",
        "models": [{
            "id": default_model,
            "name": default_model,
            "input": ["text"],
            "contextWindow": 131072,
            "maxTokens": 8192,
            "cost": {"input": 0, "output": 0, "cacheRead": 0, "cacheWrite": 0},
        }],
    }
    changed = True

gateway = cfg.setdefault("gateway", {})
control_ui = gateway.setdefault("controlUi", {})
auth = gateway.setdefault("auth", {})

def set_if(obj, key, value):
    global changed
    if obj.get(key) != value:
        obj[key] = value
        changed = True

_clawbox_v2 = bool(globals().get("CLAWBOX_OPENCLAW_V2", False))
if not _clawbox_v2:
    # Retired on OpenClaw 2: the control UI pairs through the normal device
    # flow, and a config still carrying either key fails validation outright.
    set_if(control_ui, "allowInsecureAuth", True)
    set_if(control_ui, "dangerouslyDisableDeviceAuth", True)
else:
    for _retired in ("allowInsecureAuth", "dangerouslyDisableDeviceAuth"):
        if _retired in control_ui:
            del control_ui[_retired]
            changed = True
# Compare allowedOrigins as sets since ordering shouldn't force a
# rewrite — the gateway doesn't care about the order, and the LAN IP
# enumeration can reorder entries between boots.
if set(control_ui.get("allowedOrigins", []) or []) != set(allowed_origins):
    control_ui["allowedOrigins"] = allowed_origins
    changed = True

# Normalize bind to "lan" if missing or set to something the gateway
# would reject (e.g. an invalid value the user hand-edited in).
valid_binds = ("auto", "lan", "loopback", "custom", "tailnet")
if gateway.get("bind") not in valid_binds:
    gateway["bind"] = "lan"
    changed = True

set_if(gateway, "mode", "local")
set_if(auth, "mode", "token")
# Preserve a strong token; only (re)generate when missing or the weak legacy
# literal. The service no longer passes --token, so the gateway resolves this
# config value at runtime (same value gateway-proxy.ts injects into the SPA) —
# one source of truth, no service↔UI drift (issues #149, #150).
if not is_strong_gateway_token(auth.get("token")):
    auth["token"] = secrets.token_hex(32)
    changed = True

# Backfill `compat.supportedReasoningEfforts: ["off", "high", "xhigh"]` onto any
# DeepSeek V4 models the configure route wrote before this declaration was
# added. Without it, the gateway's catalogSupportsXHigh() returns false for
# the configured deepseek provider and sessions.patch rejects xhigh ("use
# off|minimal|low|medium|high"), even though the upstream translation layer
# maps OpenClaw xhigh → DeepSeek reasoning_effort: "max" correctly. New
# configurations get the field from configure/route.ts; this branch handles
# devices that were configured before that landed.
# Each level checked: a null or non-object one must not raise here, under set -e.
_ds_providers = cfg["models"].get("providers") if isinstance(cfg.get("models"), dict) else None
deepseek_provider = _ds_providers.get("deepseek") if isinstance(_ds_providers, dict) else None
ds_models = deepseek_provider.get("models") if isinstance(deepseek_provider, dict) else None
# These two are LEGACY values on purpose: they are what a box paired before the
# clawbox.com move still has written in its config, and matching them is the
# whole point of the branch. Do not "update" them to the current domain — that
# turns the retarget into a no-op that rewrites the config to itself (and sets
# `changed` on every boot) while leaving field devices pointed at the old host.
if isinstance(deepseek_provider, dict) and deepseek_provider.get("baseUrl") in (
    "https://openclawhardware.dev/api/ai",
    "https://www.openclawhardware.dev/api/ai",
):
    deepseek_provider["baseUrl"] = "https://clawbox.com/api/ai"
    changed = True

# Migration: ClawBox AI is ONE model (TASK-2261).
#
# The proxy answers every ClawBox AI id with the same upstream model, DeepSeek
# V4.1 Flash, on every plan, so `deepseek-v4-flash` is the only ClawBox AI chat
# model a box names. On 2026-11-07 it also read pictures (text, photos,
# screenshots, two pictures in one turn, 2048-pixel images, streamed or not,
# with tools or without) — but upstream can take that away without telling the
# box, so whether Flash SEES is asked here at every gateway start, never
# assumed: Flash is shown a tiny red square and asked its colour.
#
#   Flash sees      the Flash row takes `image` (a picture reaches the chat
#                   model directly) and `agents.defaults.imageModel` — the slot
#                   OpenClaw's `image` tool resolves when a turn's own chat
#                   model cannot see (TASK-417) — names Flash.
#   it does not     Flash is text-only, and pictures go to the vision fallback
#                   (`gpt-5.6-luna`, a describe-only row) if THAT sees.
#   neither does    no picture slot of ours is armed; the chat refuses an
#                   attached picture with a plain sentence
#                   (src/lib/clawbox-ai-vision-route.ts).
#   no answer       (network, 5xx, refused credential) the box keeps what it has.
#
# Boxes in the field never re-run the configure route, so the repair happens
# here, on every gateway start — and every update ends with one. Mirrors
# buildClawboxAiProviderDefinition() and the imageModel write in
# src/app/setup-api/ai-models/configure/route.ts, probeClawboxAiVision() in
# src/lib/clawbox-ai-vision.ts and migrateRetiredClawboxAiOpenclawAgents() in
# src/lib/clawbox-ai-retired-models.ts; src/tests/unit/gateway-pre-start-clawai-one-model.test.ts
# runs these exact bytes out of the shipped .sh and pins the ids below to the
# TypeScript ones (a shell migration cannot import them).
#
# Beside the picture slot, every string under `agents` that is exactly a
# retired ref under ClawBox AI's own provider becomes the Flash ref in the same
# shape: the primary and its fallbacks, per-agent models, `compaction.model`,
# `modelPolicy.allow`, a key of `agents.defaults.models`. A list that ends up
# naming Flash twice keeps the first; a map key yields to a Flash key already
# there. The retired provider rows go.
#
# `deepseek/…` counts as ClawBox AI's only while that provider IS the proxy (a
# `claw_` token, or the proxy's address): install.sh's raw-key branch points it
# at api.deepseek.com, where `deepseek/deepseek-v4-pro` is DeepSeek's own model
# and the owner's. `clawai/…` is ClawBox AI's spelling and always ours.
#
# CLAWBOX_VISION_PROBE=flash|fallback|none|unknown forces the verdict (the unit
# test runs these bytes without a network). A lab board can point the question
# at a stub with `clawai_vision_probe_url` in data/config.json — never written
# by the product.
CLAWBOX_AI_FLASH_ID = "deepseek-v4-flash"
CLAWBOX_AI_RETIRED_CHAT_IDS = ("deepseek-v4-pro",)
CLAWBOX_AI_RETIRED_VISION_IDS = ("deepseek-v4-flash-vision-exp",)
CLAWBOX_AI_VISION_FALLBACK_ID = (os.environ.get("CLAWBOX_AI_VISION_FALLBACK_MODEL_ID") or "").strip() or "gpt-5.6-luna"
CLAWBOX_AI_VISION_FALLBACK_NAME = "ClawBox AI Vision"
CLAWBOX_AI_VISION_FALLBACK_MAX_TOKENS = 128000
CLAWBOX_AI_VISION_PROBE_PNG = "iVBORw0KGgoAAAANSUhEUgAAACAAAAAgCAIAAAD8GO2jAAAAKklEQVR42mO4ICBAU8QwasGoBaMWjFowasGoBaMWjFowasGoBaMWDBULAGFgwC4HDqGmAAAAAElFTkSuQmCC"
_one_model_token = deepseek_provider.get("apiKey") if isinstance(deepseek_provider, dict) else None
_one_model_base = deepseek_provider.get("baseUrl") if isinstance(deepseek_provider, dict) else None
_deepseek_is_clawai = isinstance(deepseek_provider, dict) and (
    (isinstance(_one_model_token, str) and _one_model_token.startswith("claw_"))
    or (isinstance(_one_model_base, str) and _one_model_base.strip().rstrip("/") == "https://clawbox.com/api/ai")
)


def _one_model_parse(value):
    # (provider, id, suffix) of a ClawBox AI ref, or None for anything else.
    if not isinstance(value, str):
        return None
    ref = value.strip()
    suffix_match = re.search(r"\[[^\]]*\]$", ref)
    suffix = suffix_match.group(0) if suffix_match else ""
    if suffix:
        ref = ref[: -len(suffix)]
    provider, slash, model_id = ref.partition("/")
    if not slash:
        return None
    provider = provider.lower()
    if provider != "clawai" and not (provider == "deepseek" and _deepseek_is_clawai):
        return None
    return provider, model_id, suffix


def _one_model_target(value):
    # The Flash ref for a retired ClawBox AI ref, in the shape it came in
    # (provider prefix and a `[1m]`-style context suffix kept), or None.
    parsed = _one_model_parse(value)
    if parsed is None:
        return None
    provider, model_id, suffix = parsed
    if model_id in CLAWBOX_AI_RETIRED_CHAT_IDS:
        return provider + "/" + CLAWBOX_AI_FLASH_ID + suffix
    if not suffix and model_id in CLAWBOX_AI_RETIRED_VISION_IDS:
        return provider + "/" + CLAWBOX_AI_FLASH_ID
    return None


_one_model_moved = []


def _one_model_walk(node, path):
    # In place: later blocks hold references into this tree.
    if path == "agents.defaults.imageModel":
        # The picture slot is the vision check's, below.
        return
    if isinstance(node, list):
        kept = []
        moved_to = set()
        for index, item in enumerate(node):
            if isinstance(item, str):
                target = _one_model_target(item)
                if target is not None:
                    _one_model_moved.append(path)
                    moved_to.add(target)
                    item = target
                if item in moved_to and item in kept:
                    continue
                kept.append(item)
                continue
            _one_model_walk(item, path + "." + str(index))
            kept.append(item)
        if kept != node:
            node[:] = kept
    elif isinstance(node, dict):
        for key in list(node.keys()):
            child = node[key]
            if isinstance(child, str):
                target = _one_model_target(child)
                if target is not None and path + "." + key != "agents.defaults.imageModel":
                    node[key] = target
                    _one_model_moved.append(path + "." + key)
            else:
                _one_model_walk(child, path + "." + key)
            key_target = _one_model_target(key)
            if key_target is not None:
                _one_model_moved.append(path + "." + key)
                value = node.pop(key)
                if key_target not in node:
                    node[key_target] = value


_one_model_walk(_agents_block, "agents")
if _one_model_moved:
    changed = True
    print(
        "  Moved retired ClawBox AI models to " + CLAWBOX_AI_FLASH_ID + " in "
        + ", ".join(sorted(set(_one_model_moved)))
    )


def _clawai_vision_ask(model, token, base):
    # One showing of the probe picture: ("sees" | "blind" | "unknown" | "empty", why).
    import urllib.request
    import urllib.error

    payload = json.dumps({
        "model": model,
        # Room for the thought AND the word: Flash reasons before it answers
        # (25-94 tokens measured), and a 64-token budget came back empty.
        "max_tokens": 1024,
        "messages": [{
            "role": "user",
            "content": [
                {"type": "text", "text": "What colour is this square? Answer with one word."},
                {"type": "image_url", "image_url": {"url": "data:image/png;base64," + CLAWBOX_AI_VISION_PROBE_PNG}},
            ],
        }],
    }).encode()
    req = urllib.request.Request(
        base.rstrip("/") + "/chat/completions",
        data=payload,
        headers={"Content-Type": "application/json", "Authorization": "Bearer " + token},
        method="POST",
    )
    try:
        with urllib.request.urlopen(req, timeout=8) as resp:
            body = json.loads(resp.read().decode("utf-8", "replace"))
    except urllib.error.HTTPError as err:
        return ("blind" if err.code in (400, 404, 415, 422) else "unknown"), "HTTP " + str(err.code)
    except Exception as err:
        return "unknown", type(err).__name__
    try:
        text = body["choices"][0]["message"]["content"]
    except Exception:
        text = None
    if not isinstance(text, str) or not text.strip():
        return "empty", "empty answer"
    said = "said " + json.dumps(text.strip()[:24])
    # Naming the colour is a sighting unless it says it could not look ("not red").
    sees = re.search(r"\b(red|crimson|scarlet|maroon)\b", text, re.I) and not re.search(
        r"\b(not|no|cannot|unable|can[\u2019']t|don[\u2019']t|doesn[\u2019']t)\b", text, re.I
    )
    return ("sees" if sees else "blind"), said


_clawai_vision_why = []


def _clawai_vision_look(model, token, base):
    # "sees" | "blind" | "unknown". Asked again past an EMPTY answer (a
    # reasoning model can spend its budget thinking and say nothing) and past a
    # "blind" one: a single refusal can be the proxy's moment, and moving every
    # picture on the box is not something one answer should decide: two blinds
    # in a row are an answer, a blind and an empty one are not.
    blind = False
    for _attempt in range(2):
        look, why = _clawai_vision_ask(model, token, base)
        _clawai_vision_why.append(model + ": " + why)
        if look in ("sees", "unknown"):
            return look
        if look == "blind":
            if blind:
                return "blind"
            blind = True
    return "unknown"


def _clawai_vision_probe_url():
    _store_path = os.environ.get("CLAWBOX_DEVICE_STORE") or ""
    if _store_path:
        try:
            with open(_store_path) as _fh:
                _store = json.load(_fh)
        except FileNotFoundError:
            _store = {}
        except Exception:
            _store = None
        # Nothing is asked of the cloud under the local-only AI lock, which
        # `_clawbox_cloud_ai_locked` further down reads by the same rule: a
        # store that cannot be read is a locked one.
        if not isinstance(_store, dict) or _store.get("ai_cloud_lock") in (True, "pinned") or _store.get("local_only_mode") is True:
            _clawai_vision_why.append("not asked: local-only AI is on")
            return None
        _override = _store.get("clawai_vision_probe_url")
        if isinstance(_override, str) and re.match(r"^https?://", _override.strip(), re.I):
            return _override.strip()
    return _one_model_base if isinstance(_one_model_base, str) and _one_model_base.strip() else "https://clawbox.com/api/ai"


_one_model_rows = deepseek_provider.get("models") if isinstance(deepseek_provider, dict) else None
_flash_row = next(
    (row for row in _one_model_rows if isinstance(row, dict) and row.get("id") == CLAWBOX_AI_FLASH_ID),
    None,
) if isinstance(_one_model_rows, list) else None
if _deepseek_is_clawai and isinstance(_one_model_rows, list):
    _retired_ids = CLAWBOX_AI_RETIRED_CHAT_IDS + CLAWBOX_AI_RETIRED_VISION_IDS
    _kept_rows = [
        row for row in _one_model_rows
        if not (isinstance(row, dict) and row.get("id") in _retired_ids)
    ]
    if len(_kept_rows) != len(_one_model_rows):
        # In place: `ds_models` above is this same list.
        _one_model_rows[:] = _kept_rows
        changed = True
        print("  Removed the retired ClawBox AI models from the deepseek provider")

if _deepseek_is_clawai and _flash_row is not None and isinstance(_one_model_token, str) and _one_model_token.startswith("claw_"):
    # The picture slot as it stands, coerced the way the core coerces it (a bare
    # string IS a model there, TASK-755).
    _image_slot = agents_defaults.get("imageModel")
    _image_primary = (
        _image_slot if isinstance(_image_slot, str)
        else _image_slot.get("primary") if isinstance(_image_slot, dict) else None
    )
    _image_primary = _image_primary.strip() if isinstance(_image_primary, str) else ""
    _image_fallbacks = _image_slot.get("fallbacks") if isinstance(_image_slot, dict) else None
    _has_image_model = bool(_image_primary) or (
        isinstance(_image_fallbacks, list) and any(isinstance(ref, str) and ref.strip() for ref in _image_fallbacks)
    )
    _image_parsed = _one_model_parse(_image_primary)
    _image_ours = _image_parsed is not None and not _image_parsed[2] and _image_parsed[1] in (
        (CLAWBOX_AI_FLASH_ID, CLAWBOX_AI_VISION_FALLBACK_ID) + CLAWBOX_AI_RETIRED_CHAT_IDS + CLAWBOX_AI_RETIRED_VISION_IDS
    )

    _forced = (os.environ.get("CLAWBOX_VISION_PROBE") or "").strip()
    if _forced in ("flash", "fallback", "none", "unknown"):
        _vision_verdict = _forced
        _flash_look = "blind" if _forced in ("fallback", "none") else ("sees" if _forced == "flash" else "unknown")
    else:
        _probe_base = _clawai_vision_probe_url()
        _flash_look = _clawai_vision_look(CLAWBOX_AI_FLASH_ID, _one_model_token, _probe_base) if _probe_base else "unknown"
        if _flash_look == "sees":
            _vision_verdict = "flash"
        elif _flash_look == "unknown":
            # Not asked is not blind: only a definite "blind" moves pictures.
            _vision_verdict = "unknown"
        else:
            _fallback_look = _clawai_vision_look(CLAWBOX_AI_VISION_FALLBACK_ID, _one_model_token, _probe_base)
            if _fallback_look == "sees":
                _vision_verdict = "fallback"
            elif _fallback_look == "blind":
                _vision_verdict = "none"
            else:
                _vision_verdict = "unknown"

    if _vision_verdict == "flash":
        _vision_model = CLAWBOX_AI_FLASH_ID
    elif _vision_verdict == "fallback":
        _vision_model = CLAWBOX_AI_VISION_FALLBACK_ID
    elif _vision_verdict == "none":
        _vision_model = None
    elif _flash_look == "blind":
        _vision_model = CLAWBOX_AI_VISION_FALLBACK_ID
    elif _image_ours and _image_parsed[1] in (CLAWBOX_AI_FLASH_ID, CLAWBOX_AI_VISION_FALLBACK_ID):
        _vision_model = _image_parsed[1]
    elif _image_ours or not _has_image_model:
        # A check that could not be asked keeps the box as it is: Flash
        # declared text-only is the fallback while its row is there, and NO
        # picture model while there is neither a row nor a slot of ours — what
        # a "none" verdict left, kept through a boot before the network is up.
        _flash_input = _flash_row.get("input")
        _flash_text_only = isinstance(_flash_input, list) and "image" not in _flash_input
        if _flash_text_only and any(
            isinstance(row, dict) and row.get("id") == CLAWBOX_AI_VISION_FALLBACK_ID for row in _one_model_rows
        ):
            _vision_model = CLAWBOX_AI_VISION_FALLBACK_ID
        elif _flash_text_only and not _image_ours:
            _vision_model = None
        else:
            _vision_model = CLAWBOX_AI_FLASH_ID
    else:
        # The owner's own picture model; Flash keeps whatever it declared.
        _flash_input = _flash_row.get("input")
        _vision_model = CLAWBOX_AI_FLASH_ID if isinstance(_flash_input, list) and "image" in _flash_input else None
    print(
        "  ClawBox AI vision check: " + _vision_verdict + " (pictures go to " + (_vision_model or "nothing")
        + ("; " + "; ".join(_clawai_vision_why) if _clawai_vision_why else "") + ")"
    )

    _want_input = ["text", "image"] if _vision_model == CLAWBOX_AI_FLASH_ID else ["text"]
    if _flash_row.get("input") != _want_input:
        _flash_row["input"] = _want_input
        changed = True
    _fallback_rows = [row for row in _one_model_rows if isinstance(row, dict) and row.get("id") == CLAWBOX_AI_VISION_FALLBACK_ID]
    if _vision_model == CLAWBOX_AI_VISION_FALLBACK_ID:
        if not _fallback_rows:
            _one_model_rows.append({
                "id": CLAWBOX_AI_VISION_FALLBACK_ID,
                "name": CLAWBOX_AI_VISION_FALLBACK_NAME,
                "input": ["text", "image"],
                "maxTokens": CLAWBOX_AI_VISION_FALLBACK_MAX_TOKENS,
                "cost": {"input": 0, "output": 0, "cacheRead": 0, "cacheWrite": 0},
            })
            changed = True
        else:
            for row in _fallback_rows:
                if not isinstance(row.get("input"), list) or "image" not in row.get("input"):
                    row["input"] = ["text", "image"]
                    changed = True
    elif _fallback_rows:
        _one_model_rows[:] = [row for row in _one_model_rows if not (isinstance(row, dict) and row.get("id") == CLAWBOX_AI_VISION_FALLBACK_ID)]
        changed = True

    _vision_ref = "deepseek/" + _vision_model if _vision_model else None
    if not _has_image_model:
        if _vision_ref:
            agents_defaults["imageModel"] = {"primary": _vision_ref}
            changed = True
    elif _image_ours and _image_primary != _vision_ref:
        # Ours to move — and over a dict ONLY `primary` changes, so fallbacks
        # the owner added ride along. With no model that can see, our primary
        # goes, and an emptied slot goes with it.
        _rest = dict(_image_slot) if isinstance(_image_slot, dict) else {}
        _rest.pop("primary", None)
        if _vision_ref:
            _rest["primary"] = _vision_ref
        if _rest:
            agents_defaults["imageModel"] = _rest
        else:
            agents_defaults.pop("imageModel", None)
        changed = True

# Set by the image-generation migration below, on the one path where it decides
# the `openai` provider slot is ours to write. The speech-to-text migration
# after it is gated on exactly that fact: it points channel audio at our proxy,
# and that proxy is reached with whatever key sits on that provider.
_clawai_openai_route_is_ours = False
_clawai_proxy_base_url = ""

# Migration: ClawBox AI image generation.
#
# OpenClaw only registers its `image_generate` tool when an image-generation
# provider is configured, and ClawBox provisioning configured none — so every
# box paired before this change cannot produce a picture even though the
# subscription includes 5/50/200 of them a month. Boxes already in the field
# never re-run the configure route, so the repair has to happen here.
#
# Mirrors configureClawboxAiImages() in
# src/app/setup-api/ai-models/configure/route.ts; the two must stay in step.
# See that function for why each field is shaped the way it is. The short
# version: the per-model `baseUrl` retargets exactly one model (a provider-wide
# one would point OpenAI's whole built-in chat catalog at a proxy that does not
# speak it), the absent `api` NARROWS where the entry is offered as a chat
# model but does not hide it — OpenClaw skips that gate under
# `models.mode: "replace"`, and its picker exempts every configured row anyway,
# so its own surfaces can still offer our image model (see the docblock in
# src/lib/clawbox-ai-models.ts for the measurement and the two source paths);
# ClawBox's own surfaces are closed separately. `name` is required or the
# config will not validate, and the IMAGE-GENERATION SLOT write is what
# actually makes the tool appear — `agents.defaults.mediaModels.image` on a v2
# core, the legacy `agents.defaults.imageGenerationModel` on a v1 one, and on a
# box still carrying the legacy key under v2 neither, because the block stands
# down there (see the guard's own note). `imageModel` is a different key again
# and selects the model that looks at a picture.
#
# The model id is duplicated from CLAWBOX_AI_IMAGE_MODEL_ID in
# src/lib/clawbox-ai-models.ts because a shell migration cannot import it. It
# must name a model production allows: the proxy matches the bare id and
# answers 400 "Model not allowed" on a miss.
CLAWBOX_IMAGE_MODEL_ID = "gpt-image-1-mini"
# The provider the image endpoint is registered under, and the one it used to
# be. `litellm` is the core's bundled OpenAI-compatible image provider: it takes
# its bearer from `models.providers.litellm.apiKey` and its endpoint from that
# entry's `baseUrl`, and posts `POST {baseUrl}/images/generations`. `openai` is
# now FORBIDDEN as a home for this credential — on the pinned core a literal
# apiKey there makes the runtime auth planner infer an api-key route requirement
# for the whole provider and filter every subscription profile out of it, so a
# ChatGPT (Codex) sign-in on the same box is never even considered and its turns
# 401 against api.openai.com. See CLAWBOX_AI_IMAGE_PROVIDER in
# src/lib/clawbox-ai-models.ts for the measured chain — and, above
# CLAWBOX_AI_PROXY_URLS in the same file, the residual this move does NOT close:
# the bundled litellm plugin publishes a chat catalog on this id too, so
# OpenClaw's own pickers offer `litellm/*` as a chat model once the credential
# here arms the plugin.
CLAWBOX_IMAGE_PROVIDER = "litellm"
CLAWBOX_LEGACY_IMAGE_PROVIDER = "openai"
CLAWBOX_IMAGE_MODEL_REF = CLAWBOX_IMAGE_PROVIDER + "/" + CLAWBOX_IMAGE_MODEL_ID
CLAWBOX_LEGACY_IMAGE_MODEL_REF = CLAWBOX_LEGACY_IMAGE_PROVIDER + "/" + CLAWBOX_IMAGE_MODEL_ID

# Where a request that names no host of its own goes, per provider. `openai` is
# resolveConfiguredOpenAIBaseUrl (dist/shared-BdJp-xt6.js:11 on 2026.7.1-2);
# `litellm` is LITELLM_BASE_URL in extensions/litellm/onboard.ts. Used only to
# answer "where would a row with no baseUrl send our token".
OPENAI_DEFAULT_BASE_URL = "https://api.openai.com/v1"
LITELLM_DEFAULT_BASE_URL = "http://localhost:4000"

# Imported here rather than at the top of the block so this migration stays a
# self-contained slice: src/tests/unit/gateway-pre-start-clawai-images.test.ts
# runs these exact bytes out of the shipped .sh.
from urllib.parse import urlsplit


# The scheme's default port, which `new URL(u).host` omits on the TypeScript
# side. Spelling it out here is what keeps the two normalisers agreeing on
# `https://clawbox.com:443/api/ai` — the route called that row ours while this
# script called the same row foreign and backed the whole migration off.
_DEFAULT_PORTS = {"http": 80, "https": 443, "ws": 80, "wss": 443, "ftp": 21}


def _url_host(_url):
    """Lowercased host[:port] of a URL, or None when it is not a usable URL.

    Deliberately excludes any userinfo, and matches what `new URL(u).host`
    returns on the TypeScript side so the two guards agree on the same string —
    including the default port, which `URL.host` drops and `urlsplit` keeps.
    """
    try:
        _parts = urlsplit(_url if isinstance(_url, str) else "")
        if not _parts.scheme or not _parts.hostname:
            return None
        _port = _parts.port
    except ValueError:
        return None
    if _port is not None and _DEFAULT_PORTS.get(_parts.scheme.lower()) == _port:
        _port = None
    return _parts.hostname.lower() + (":" + str(_port) if _port is not None else "")


# Every host ClawBox has ever written as the ClawBox AI proxy: the live one off
# the deepseek entry (so a staging box names its staging host), plus the two
# retired ones the retarget above still recognises. Hoisted here because both
# questions below — "is this row mine to repair" and "would my token leave the
# building" — have to be asked with the same set.
#
# The live value must only count when the deepseek entry is a ClawBox AI one:
# install.sh's CLAWBOX_AI_API_KEY branch provisions a RAW DeepSeek key at
# api.deepseek.com, and admitting that host would make a genuine third party
# "not foreign". Here that is already true without a test of its own — every
# reader of this set (`_is_our_image_row`, `_is_foreign`, `_clawai_host_is_ours`)
# sits inside the `claw_` gate below — the speech migration through
# `_clawai_openai_route_is_ours`, which is only set there — so on a raw-DeepSeek
# box the set is never consulted.
# clawboxProxyHosts() in src/app/setup-api/ai-models/configure/route.ts DOES
# test it, because its call site is not gated; the two therefore agree on
# every box. If a reader of this set is ever moved ABOVE that gate, the
# `claw_` test has to come with it.
_clawai_image_base_url = deepseek_provider.get("baseUrl") if isinstance(deepseek_provider, dict) else None
if not isinstance(_clawai_image_base_url, str) or not _clawai_image_base_url.strip():
    _clawai_image_base_url = "https://clawbox.com/api/ai"
_clawbox_proxy_hosts = set()
for _known in (
    _clawai_image_base_url,
    "https://clawbox.com/api/ai",
    "https://openclawhardware.dev/api/ai",
    "https://www.openclawhardware.dev/api/ai",
):
    _known_host = _url_host(_known)
    if _known_host:
        _clawbox_proxy_hosts.add(_known_host)


def _is_our_image_row(_row):
    """Is this models[] row the one WE wrote?

    The id cannot answer it on its own. `gpt-image-1-mini` is a real OpenAI
    model id, so an owner running their own image endpoint — Azure OpenAI,
    LiteLLM, vLLM, any self-hosted OpenAI-compatible gateway — can carry a row
    of exactly that id. Claiming it repoints their route at our proxy,
    overwrites their `api`, and puts the portal token on the provider block as
    the credential for a route we do not own.

    So ownership is POSITIVE: the row's own `baseUrl` must name a host ClawBox
    itself has written. "Not api.openai.com" is the wrong test — api.openai.com
    is the least likely place for a power user's private row. The set includes
    the retired hosts, so the retarget of an entry left on an old proxy still
    recognises it as ours.

    A row with no `baseUrl` of its own is not ours either: ClawBox has always
    written one, and an inherited provider-level URL is the owner's choice.

    Mirrors isOurImageRow() in src/app/setup-api/ai-models/configure/route.ts.
    """
    if not isinstance(_row, dict) or _row.get("id") != CLAWBOX_IMAGE_MODEL_ID:
        return False
    _row_base_url = _row.get("baseUrl")
    if not isinstance(_row_base_url, str) or not _row_base_url.strip():
        return False
    return _url_host(_row_base_url) in _clawbox_proxy_hosts


# Device-store key holding "the proxy has refused this box's ClawBox AI
# credential", written by `/setup-api/ai-models/status` on the same 30-second
# poll that stamps `clawai_tier`, from the portal's own `invalid_token` /
# `missing_token` verdict — and cleared by every path that writes a new
# credential (`forgetClawaiCredentialRefusal`). The stamp is a millisecond
# timestamp so an operator reading data/config.json can see WHEN, but nothing
# here reads the value beyond "is it a positive number": the fact does not
# decay, and a TTL in the boot script would re-arm a path the proxy still
# refuses, which is the storm this stand-down exists to end.
CLAWBOX_CREDENTIAL_REFUSED_KEY = "clawai_credential_refused_at"


def _clawai_credential_refused():
    """Has the proxy refused this box's ClawBox AI credential?

    Unreadable, absent, malformed and non-numeric all collapse to False on
    purpose, exactly as `_clawai_tier_stamps()` collapses them to None: every
    one of them means "nobody has told us this credential is dead", and a box
    we have not been told about is left armed. Failing the other way would take
    the picture button off every box whose Next app has never written a
    setting.

    `except Exception`, and it has to be that broad — the same width as the
    sibling reader. This call is inside the big unguarded heredoc, under
    `set -euo pipefail`, so anything that escapes aborts the ExecStartPre and
    the box gets NO GATEWAY. A narrower `(OSError, json.JSONDecodeError)` misses
    `UnicodeDecodeError`, which is what one non-UTF-8 byte in
    `data/config.json` — a torn write after a power cut — raises: a corrupt byte
    in a hint file would have stopped the box from booting.
    """
    import math

    _store_path = os.environ.get("CLAWBOX_DEVICE_STORE") or ""
    if not _store_path:
        return False
    try:
        with open(_store_path) as _fh:
            _store = json.load(_fh)
    except Exception:
        return False
    if not isinstance(_store, dict):
        return False
    _at = _store.get(CLAWBOX_CREDENTIAL_REFUSED_KEY)
    # THE SAME ANSWER AS `isRecordedRefusal`, over every value either language
    # can parse — not only over the ones ClawBox writes.
    #
    # Nothing here can produce a value this predicate would meet: `JSON.stringify`
    # maps a non-finite number to `null`. A hand-edited `data/config.json` can,
    # and this predicate runs inside the one python heredoc invoked bare under
    # `set -euo pipefail`, so an exception escaping it leaves the box with NO
    # gateway. Two shapes matter and neither is exotic:
    #   - `Infinity` / `NaN`, which Python's `json` accepts and `JSON.parse` does
    #     not, and which `Number.isFinite` rejects;
    #   - an integer too large for a double. Python parses it exactly, JS reads
    #     the same bytes as `Infinity`, and `math.isfinite()` on it raises
    #     OverflowError rather than answering.
    # So: floats are tested with `math.isfinite`, integers are never converted,
    # and the range is bounded by `Number.MAX_VALUE` — an int/float comparison
    # in Python is exact and cannot overflow.
    if isinstance(_at, bool) or not isinstance(_at, (int, float)):
        return False
    if isinstance(_at, float) and not math.isfinite(_at):
        return False
    return 0 < _at <= 1.7976931348623157e308


# Only boxes that actually have ClawBox AI get an image provider — the token is
# the entitlement. Read it from where the configure route already put it rather
# than re-reading data/config.json, and take the proxy URL off the same entry so
# a box provisioned against a staging proxy (CLAWBOX_AI_PROXY_URL) keeps
# talking to that staging proxy for images too.
_clawai_token = deepseek_provider.get("apiKey") if isinstance(deepseek_provider, dict) else None
if isinstance(_clawai_token, str) and _clawai_token.startswith("claw_"):
    _image_base_url = _clawai_image_base_url

    def _key_is_claw_or_empty(_key):
        """Is this provider-entry apiKey ours to write or remove?

        Absent, blank, or a `claw_` portal token. A literal key that is none of
        those is the owner's own credential for that provider — ClawBox has
        never written one — so it is neither overwritten nor removed. A
        non-string is refused for the same reason: we cannot say what it is.
        Mirrors canOwnClawboxAiImageApiKey() in the configure route.
        """
        return _key is None or (
            isinstance(_key, str) and (not _key.strip() or _key.startswith("claw_"))
        )

    # ------------------------------------------------------------------
    # LEGACY CLEANUP: take the ClawBox AI image setup off `models.providers.openai`.
    #
    # THE POINT OF THIS MIGRATION, not housekeeping, and it runs BEFORE and
    # INDEPENDENTLY of everything below — before the ownership and foreign-route
    # tests for the new provider, and outside the credential-refusal gate. A box
    # that keeps this key cannot run its own ChatGPT sign-in whatever else is
    # true of it: on the pinned core `prepareAgentRuntimeAuth` reads
    # `models.providers.openai.apiKey`, infers `selectedConfiguredAuthMode =
    # "api-key"` from its mere presence — no `auth: "api-key"` field required —
    # and `selectProviderModelRouteAuth` then keeps only profiles whose mode maps
    # to the api-key route. An OAuth profile maps to `subscription`, so
    # `openai:chatgpt` is filtered out of its own provider and the portal token
    # goes to api.openai.com instead: 401, then a silent failover to the fallback
    # model. (The same filter is why an explicit
    # `auth.order.openai: ["openai:chatgpt"]` answers "Explicit auth order for
    # openai has no usable profiles" rather than repairing it.)
    #
    # Only what is OURS: the apiKey when `_key_is_claw_or_empty`, and rows
    # `_is_our_image_row` positively claims. An owner's own OpenAI key and an
    # owner's own row of the same id are left exactly as they are — and a box
    # like that never had our image setup on this provider to begin with.
    #
    # An entry with nothing left is REMOVED rather than left empty: a present
    # `models.providers.openai` is still a provider entry the core reads, and
    # `resolveMergedModelProviderConfig` answering it is what decides whether the
    # codex runtime may use its own native auth on a single route.
    # ------------------------------------------------------------------
    _legacy_provider = models_providers.get(CLAWBOX_LEGACY_IMAGE_PROVIDER)
    if isinstance(_legacy_provider, dict) and _key_is_claw_or_empty(_legacy_provider.get("apiKey")):
        _legacy_changed = False
        _legacy_key = _legacy_provider.get("apiKey")
        if isinstance(_legacy_key, str) and _legacy_key.strip():
            del _legacy_provider["apiKey"]
            _legacy_changed = True
        _legacy_models = _legacy_provider.get("models")
        if isinstance(_legacy_models, list):
            _legacy_kept = [_m for _m in _legacy_models if not _is_our_image_row(_m)]
            if len(_legacy_kept) != len(_legacy_models):
                # An explicitly empty `models` is not the same statement to the
                # core as an absent one, and this migration is what created the
                # list on most boxes.
                if _legacy_kept:
                    _legacy_provider["models"] = _legacy_kept
                else:
                    del _legacy_provider["models"]
                _legacy_changed = True
        if _legacy_changed:
            if not _legacy_provider:
                del models_providers[CLAWBOX_LEGACY_IMAGE_PROVIDER]
            print(
                "  Moved the ClawBox AI image provider off models.providers."
                + CLAWBOX_LEGACY_IMAGE_PROVIDER
                + ": an apiKey there pins that provider to API-key auth and hides a ChatGPT sign-in"
            )
            changed = True

    image_provider = models_providers.get(CLAWBOX_IMAGE_PROVIDER)
    if not isinstance(image_provider, dict):
        image_provider = {}

    # A literal key we did not write is someone's own credential for this
    # provider — an owner running a real LiteLLM proxy. Leave it, and the image
    # half of the migration, alone rather than overwrite it. The legacy cleanup
    # above has already run, so such a box still gets its ChatGPT lane back.
    _existing_key = image_provider.get("apiKey")
    _key_is_ours = _key_is_claw_or_empty(_existing_key)

    # The apiKey we are about to write is provider-wide, not image-only: nothing
    # in OpenClaw scopes it to one model. So before writing it we have to know
    # that every route already configured under this provider id stays on our
    # own proxy. Two configured shapes send it off-proxy, and both are the
    # owner's own work (ClawBox writes neither):
    #   - a models[] row, whose endpoint resolves as
    #     `row.baseUrl or provider.baseUrl or <provider default>`;
    #   - a provider-level baseUrl, the fallback for every row without one —
    #     on `litellm` that is a real LiteLLM proxy the owner runs.
    # Either means a setup we did not build, so back the image write off rather
    # than half-configure it. An unparseable URL counts as foreign: we cannot
    # say where it points. Mirrors foreignImageProviderRoute() in
    # src/app/setup-api/ai-models/configure/route.ts, and asks it with the SAME
    # `_clawbox_proxy_hosts` set `_is_our_image_row` uses, so the two questions
    # this block asks cannot disagree about a host.
    def _is_foreign(_url):
        _host = _url_host(_url)
        return _host is None or _host not in _clawbox_proxy_hosts

    _provider_base_url = image_provider.get("baseUrl")
    if not isinstance(_provider_base_url, str) or not _provider_base_url.strip():
        _provider_base_url = ""
    _foreign_route = _provider_base_url if (_provider_base_url and _is_foreign(_provider_base_url)) else None
    if _foreign_route is None:
        for _row in (image_provider.get("models") if isinstance(image_provider.get("models"), list) else []):
            if not isinstance(_row, dict) or _is_our_image_row(_row):
                continue
            _row_base_url = _row.get("baseUrl")
            if not isinstance(_row_base_url, str) or not _row_base_url.strip():
                _row_base_url = _provider_base_url or LITELLM_DEFAULT_BASE_URL
            if _is_foreign(_row_base_url):
                _foreign_route = _row_base_url
                break

    if not _key_is_ours:
        print(
            "  Skipped ClawBox AI image provider: models.providers."
            + CLAWBOX_IMAGE_PROVIDER
            + ".apiKey holds a non-ClawBox key we will not overwrite"
        )

    if _key_is_ours and _foreign_route is not None:
        print(
            # The host only, like the TypeScript sibling: an owner-configured
            # URL can carry user-info or query credentials, and the journal
            # keeps what is logged.
            "  Skipped ClawBox AI image provider: models.providers."
            + CLAWBOX_IMAGE_PROVIDER
            + " already routes to "
            + (_url_host(_foreign_route) or "an unparseable URL")
            + ", and the apiKey we would write there is the credential for that route too"
        )

    if _key_is_ours and _foreign_route is None:
        # Named for the openai entry it used to live on, and still read by the
        # channel-audio and cloud-voice migrations below as "the ClawBox AI
        # proxy is ours to configure on this box". That fact is unchanged by the
        # move; only where the image credential lives changed, and it is true of
        # a refused box too — neither of those migrations reads the refusal.
        _clawai_openai_route_is_ours = True
        _clawai_proxy_base_url = _image_base_url
        # Asked ONCE, and before the write rather than after it. Arming the
        # entry and then taking it back in the same pass left `changed` true
        # over a config nothing had actually changed — and `changed` is what
        # makes the boot script rewrite openclaw.json, so every boot of a
        # refused box would rewrite it.
        _image_refused = _clawai_credential_refused()
        if not _image_refused:
            models_providers[CLAWBOX_IMAGE_PROVIDER] = image_provider
            if image_provider.get("apiKey") != _clawai_token:
                image_provider["apiKey"] = _clawai_token
                changed = True
            # Provider-level, not a per-model row: the generic OpenAI-compatible
            # image provider reads `models.providers.<id>.baseUrl` and passes
            # `req.model` through untouched, so the row the `openai` entry needed
            # has no job here, and writing one would add a SECOND chat row on an
            # id that already carries one. Writing none does NOT close the
            # chat-picker exposure — the bundled litellm plugin registers a chat
            # provider beside the image one and ships its own catalog row
            # (`claude-opus-4-6`), which the core's pickers offer with `Auth:
            # yes` once this credential is here. See the residual recorded above
            # CLAWBOX_AI_PROXY_URLS in src/lib/clawbox-ai-models.ts; ClawBox
            # refuses the whole provider id on its own surfaces.
            if image_provider.get("baseUrl") != _image_base_url:
                image_provider["baseUrl"] = _image_base_url
                changed = True

        # Resolved before EITHER arm below, because both ask the same question
        # of the slot: the upsert claims only an empty one, and the stand-down
        # takes back only one still holding exactly what it wrote into an empty
        # one.
        #
        # Only claim the slot when it is empty. A box whose owner pointed image
        # generation at their own provider keeps that choice.
        #
        # "Empty" has to mean what OpenClaw means by it, which is neither a
        # primary NOR a usable fallback: hasToolModelConfig()
        # (dist/model-config.helpers-BS3FWcoO.js:25 on 2026.7.1-2) returns true
        # for `primary?.trim() || fallbacks.some(non-empty)`, so a
        # fallbacks-only entry is a working, deliberate configuration. Testing
        # `primary` alone would replace the whole object below and take the
        # owner's fallbacks with it — the exact outcome the paragraph above
        # says must not happen.
        _clawbox_v2 = bool(globals().get("CLAWBOX_OPENCLAW_V2", False))
        if _clawbox_v2:
            # v2: the same object lives at agents.defaults.mediaModels.image
            # (the loader migration moves imageGenerationModel there verbatim).
            _media_models = agents_defaults.get("mediaModels")
            if not isinstance(_media_models, dict):
                _media_models = {}
            # An owner's pick still sitting in the LEGACY key (the loader
            # migration has not run yet on this file) is a configured model,
            # not an empty slot to claim.
            _image_model_cfg = _media_models.get("image")
            if _image_model_cfg is None:
                _image_model_cfg = agents_defaults.get("imageGenerationModel")
        else:
            _image_model_cfg = agents_defaults.get("imageGenerationModel")
        _image_model_fallbacks = (
            _image_model_cfg.get("fallbacks") if isinstance(_image_model_cfg, dict) else None
        )

        def _slot_is_ours(_cfg):
            """Is this slot the one WE wrote into an empty one?

            Exactly `{"primary": <our ref>}` and nothing else, or the bare
            string the core resolves as a model. An owner who added fallbacks
            beside our primary OWNS the object now, and rewriting it would take
            their fallbacks with it.

            BOTH refs, which is what makes this the migration's claim as well as
            the take-back's: every box in the field names
            `openai/gpt-image-1-mini` here, a box that has already migrated names
            the new one, so re-running is a no-op rather than a second claim.
            Mirrors imageSlotIsOurs() in the configure route.
            """
            if isinstance(_cfg, str):
                return _cfg.strip() in (CLAWBOX_IMAGE_MODEL_REF, CLAWBOX_LEGACY_IMAGE_MODEL_REF)
            return (
                isinstance(_cfg, dict)
                and set(_cfg.keys()) == {"primary"}
                and _cfg.get("primary") in (CLAWBOX_IMAGE_MODEL_REF, CLAWBOX_LEGACY_IMAGE_MODEL_REF)
            )
        # A BARE STRING IS A MODEL (TASK-755). The core reaches this slot through
        # `hasExplicitToolModelConfig`, which COERCES the value first
        # (`coerceFactoryToolModelConfig` -> `resolvePrimaryStringValue`, which
        # answers a bare string with itself) and only then applies the
        # primary/fallbacks test mirrored below. Measured on 2026.8.1:
        # `mediaModels.image: "replicate/flux-pro"` is `valid:true` with no
        # warnings. Reading it as an empty slot is how an owner-authored model
        # was replaced on a boot that had nothing to do with image generation —
        # and it is the rule the take-back arm below already applies to a
        # string, so the two halves now agree about what a string means.
        # OURS IS NOT OCCUPIED. A slot naming the ref this box was provisioned
        # with is the one we wrote into an empty slot, and repointing it at the
        # new provider is the migration; only a value the OWNER put here is left
        # alone. Without this a field box would keep `openai/gpt-image-1-mini` in
        # the slot for ever while the row behind it had been removed.
        _has_image_model = (not _slot_is_ours(_image_model_cfg)) and bool(
            (isinstance(_image_model_cfg, str) and _image_model_cfg.strip())
            or (
                isinstance(_image_model_cfg, dict)
                and (
                    (isinstance(_image_model_cfg.get("primary"), str) and _image_model_cfg.get("primary").strip())
                    or (
                        isinstance(_image_model_fallbacks, list)
                        and any(isinstance(ref, str) and ref.strip() for ref in _image_model_fallbacks)
                    )
                )
            )
        )
        # STAND DOWN on the image SLOT while the core's own migration still owes
        # this box a move — the same shape #751 gave the cloud voice, on the key
        # this file's own header names first (`agents.defaults.imageGenerationModel`
        # -> `agents.defaults.mediaModels.image`), and link 1 of the incident
        # TASK-737 is about.
        #
        # WHAT THIS BUYS, stated exactly, because the first draft of this
        # comment claimed more and the core contradicts it. Measured against
        # 2026.8.1 (`migrateFinalLayoutRenames`, dist/legacy-*.js): the core's
        # migration deletes the legacy key on BOTH branches — it moves the value
        # into `mediaModels.image` when that home is empty and merely REMOVES it
        # when the home is taken. So writing the v2 home here does not strand a
        # box, and it does not cause the exit 78: `agents.defaults` is
        # `.strict()`, so the legacy key ALONE is already
        # `agents.defaults: Unrecognized key: "imageGenerationModel"` and the
        # gateway was refusing this config before this block ran.
        #
        # What the write DOES cost is the owner's own value. On the shapes
        # `_has_image_model` reads as empty — `{}`, `{"primary": ""}`,
        # `{"fallbacks": []}`, a JSON `null`, and a bare string, which the core
        # resolves as a model even though the test above does not — claiming the
        # v2 home first means the core's migration finds it taken and discards
        # what the owner had. Standing down leaves the one shape the core can
        # carry across, and makes one fewer write into a config it refuses.
        #
        # ON THE KEY, NOT ON ITS CONTENTS: `in` rather than
        # `.get() is not None`, because a key whose value is `null` is present
        # and is refused just the same.
        #
        # IT DOES NOT RESCUE THE BLOCKED BOX, and nothing here should be read as
        # claiming it does. The only box that reaches this guard is one whose
        # `doctor --fix` did not run the migration — the block at the top of this
        # script runs it whenever the core refuses the config, and a non-empty
        # legacy `exec-approvals.json` is what stops it. That box stays refused
        # with this guard and without it; performing the move here instead is a
        # real option and a decision for its own card.
        #
        # NARROWER THAN #751's GUARD, deliberately. There the whole block wrote
        # ONE object into one of two homes, so standing down had to mean writing
        # nothing. Here the block writes two independent things: the `models[]`
        # ROW, which has one home on both cores and whose repair keeps a box
        # bootable, and the SLOT, which is the half with two homes. Only the
        # slot stands down; the row is still written and repaired, so the boot
        # after the migration lands has nothing left to do.
        _image_move_in_flight = _clawbox_v2 and "imageGenerationModel" in agents_defaults

        if _image_refused:
            # THE OTHER DIRECTION, and it has to exist or this migration is
            # one-way — the same shape the cloud voice below already has, and
            # for a sharper reason. There is no back-off anywhere downstream of
            # this file: the pinned core's `openai` extension declares an image
            # provider with nothing beside it but `authSignals`, and
            # `authSignals` is a static availability gate (it asks whether a
            # credential is CONFIGURED, never what a response said); the request
            # is the bundled OpenAI SDK's, whose `shouldRetry` covers
            # 408/409/429/5xx and is false for 401 and 403. So the only lever
            # the harness gives us is whether the path is declared at all, and
            # a box left armed over a refused credential spends refused calls
            # for as long as it is switched on (6,554 in twelve hours from one
            # box, TASK-727).
            #
            # Take back ONLY what we wrote, and nothing that has since become
            # somebody's configuration:
            #   - the slot, when it still holds exactly the one key we write
            #     into an empty one. An owner who added fallbacks beside our
            #     primary owns the object now, and deleting the key would take
            #     their fallbacks with it.
            #   - the provider entry itself, which since the move to
            #     `models.providers.litellm` is the ClawBox AI IMAGE path and
            #     nothing else. It used to be `models.providers.openai`, which
            #     could not be removed because the channel-audio and cloud-voice
            #     migrations below took their bearer from that same field; on its
            #     own provider id there is nothing else to take down with it, so
            #     the take-back is finally complete. The audio row carries its own
            #     `profile` now (see the speech-to-text migration below) and the
            #     cloud voice has always carried its own `apiKey`, so neither is
            #     touched. Ownership of the slot is unchanged by a dead
            #     credential, so `_clawai_openai_route_is_ours` stays true.
            #
            # SCOPE, stated plainly rather than implied: this arm covers the
            # IMAGE path only. Neither of those two migrations reads the
            # refusal — the cloud voice gates on the tier stamps
            # (`clawai_plan_tier`, then `clawai_tier`), which a box with a dead
            # credential can never refresh because only a portal-ANSWERED poll
            # writes them — so a refused Max box still buys one refused round
            # trip per spoken reply and per voice note. Lower volume than the
            # image storm by orders of magnitude, and its own change.
            # EACH HOME ON ITS OWN, not the one `_image_model_cfg` resolved to.
            # A v2 box carrying both — a doctor pass, a hand edit, a loader
            # migration that copied rather than moved — would otherwise keep the
            # legacy key naming a row we had just deleted, and the core's own
            # migration re-creates `mediaModels.image` from it on the next load:
            # the stand-down undone, pointing at a model that is gone.
            _legacy_is_ours = _slot_is_ours(agents_defaults.get("imageGenerationModel"))
            _v2_is_ours = _clawbox_v2 and _slot_is_ours(_media_models.get("image"))

            def _slot_holds_a_decision(_cfg):
                """Has the owner put something here the CORE would resolve?

                THE SAME RULE `_has_image_model` now applies, and it was not
                always: this arm accepted a bare string — the core coerces one —
                while the upsert read it as an empty slot and overwrote it. That
                asymmetry was the defect, not the design (TASK-755), and both
                now answer the core's own question: a non-blank string, or a
                dict with a non-blank primary or fallback.

                NARROWER than `is not None`, which is what it replaces. That
                test read `{}`, `{"primary": ""}`, `{"fallbacks": []}` and `[]`
                as the owner's configuration, so a leftover empty key vetoed the
                whole take-back and a box whose credential the proxy had
                permanently refused kept the image path declared — the TASK-727
                storm — for as long as that key survived.
                """
                if isinstance(_cfg, str):
                    return bool(_cfg.strip())
                if not isinstance(_cfg, dict):
                    return False
                _fallbacks = _cfg.get("fallbacks")
                return bool(
                    (isinstance(_cfg.get("primary"), str) and _cfg.get("primary").strip())
                    or (
                        isinstance(_fallbacks, list)
                        and any(isinstance(_ref, str) and _ref.strip() for _ref in _fallbacks)
                    )
                )

            # Anything in either home that is NOT ours and NAMES a model is the
            # owner's image configuration, and it may well name our row — so the
            # rows stay too.
            _slot_is_theirs = (
                (not _legacy_is_ours and _slot_holds_a_decision(agents_defaults.get("imageGenerationModel")))
                or (_clawbox_v2 and not _v2_is_ours and _slot_holds_a_decision(_media_models.get("image")))
            )
            if not _slot_is_theirs:
                _stood_down = False
                if _legacy_is_ours:
                    del agents_defaults["imageGenerationModel"]
                    _stood_down = True
                if _v2_is_ours:
                    del _media_models["image"]
                    _stood_down = True
                # The whole entry, and only when nothing but ours is in it: the
                # credential and the endpoint we just wrote, and no `models[]` of
                # anyone else's. A box that got this far past `_key_is_ours` and
                # `_foreign_route` has no foreign route here, so a leftover row
                # can only be one of ours from an older build.
                _registered = models_providers.get(CLAWBOX_IMAGE_PROVIDER)
                if isinstance(_registered, dict):
                    _image_rows = _registered.get("models")
                    _image_rows_are_ours = not isinstance(_image_rows, list) or all(
                        _is_our_image_row(_m) for _m in _image_rows
                    )
                    if _image_rows_are_ours:
                        if set(_registered.keys()) <= {"apiKey", "baseUrl", "models"}:
                            del models_providers[CLAWBOX_IMAGE_PROVIDER]
                            _stood_down = True
                        else:
                            # The owner has added their own settings to the entry
                            # (`request`, say): those stay, and only the credential,
                            # the endpoint and our rows go — leaving the refused key
                            # in place would keep the bundled plugin offering chat
                            # rows on it.
                            for _key in ("apiKey", "baseUrl", "models"):
                                if _key in _registered:
                                    del _registered[_key]
                                    _stood_down = True
                if _stood_down:
                    print(
                        "  Removed the ClawBox AI image model: the proxy has refused this box's credential"
                    )
                    changed = True
        else:
            # Our own leftover rows from the `openai` era have no home on this
            # provider — the generic image provider reads the entry's baseUrl and
            # never a row — and a row here would be a second chat row on an id
            # the bundled plugin already publishes one for. Ours only, by
            # `_is_our_image_row`; anything else on this entry was refused as a
            # foreign route long before here.
            _image_rows = image_provider.get("models")
            if isinstance(_image_rows, list):
                _kept = [_m for _m in _image_rows if not _is_our_image_row(_m)]
                if len(_kept) != len(_image_rows):
                    if _kept:
                        image_provider["models"] = _kept
                    else:
                        del image_provider["models"]
                    changed = True

            if not _has_image_model:
                if _image_move_in_flight:
                    print(
                        "  Skipped the ClawBox AI image model: a legacy"
                        " agents.defaults.imageGenerationModel key is still waiting for the core's own migration"
                    )
                else:
                    # `_has_image_model` is false for an empty slot AND for one
                    # still holding our own legacy ref, so this write is both the
                    # claim and the migration — and it has to report a change
                    # only when it makes one, or the boot after the migration
                    # would rewrite openclaw.json for ever.
                    _slot = {"primary": CLAWBOX_IMAGE_MODEL_REF}
                    if _clawbox_v2:
                        if _media_models.get("image") != _slot:
                            _media_models["image"] = _slot
                            agents_defaults["mediaModels"] = _media_models
                            changed = True
                    elif agents_defaults.get("imageGenerationModel") != _slot:
                        agents_defaults["imageGenerationModel"] = _slot
                        changed = True

# Migration: ClawBox AI speech to text.
#
# A voice note arriving over a chat channel — Telegram is the one v4 ships — is
# transcribed through OpenClaw's media-understanding surface, and that surface
# is not a models[] row and never reads one: it has its own ordered list of
# engines. ClawBox AI is a CLI row there, running scripts/stt-cloud-client.py,
# which sends the voice note to the proxy with this box's own token.
#
# It was a provider row until TASK-3997: `openai` with our proxy as
# `tools.media.audio.baseUrl` and `deepseek:default` as its bearer. The pinned
# core (OpenClaw 2026.12.6) refuses a profile whose provider does not fit the
# row's, so every voice note was lost, and it had already refused the row beside
# a ChatGPT sign-in. The block below replaces that row in place and takes our
# endpoint back: nothing reads it any more, and a provider the owner adds would
# send its own key there.
#
# The device chat microphone does not come through here — it posts to the proxy
# itself from src/app/setup-api/chat/transcribe/route.ts — which is exactly why
# this stayed invisible until a channel voice note was tried on real hardware.
#
# The model id is duplicated from TRANSCRIBE_MODEL in src/lib/stt-preference.ts
# for the same reason the image id is duplicated above: a shell migration cannot
# import a TS constant. Here it only recognises the provider row of an earlier
# release.
CLAWBOX_TRANSCRIBE_MODEL_ID = "gpt-4o-mini-transcribe"


def _clawbox_cloud_ai_locked():
    """Is the local-only AI lock on (TASK-2501)? FAILING CLOSED.

    The device-store key `ai_cloud_lock`: `true` or `"pinned"` is on. An
    absent store is a box that never wrote a setting, so unlocked; a store that
    is there and cannot be read or parsed is not known to be unlocked, so it
    reads as LOCKED — `cloudAiLockOn` in src/lib/feature-engine.ts, the rule
    the web server reads it by; keep the two in step. The lock's own module
    (PR-A, `ai-cloud-lock.ts`) replaces both readers once it is on beta.

    Under the lock the speech migrations below write no cloud row and take
    back the ones ClawBox wrote: the transcription row and its endpoint, and
    the stamped cloud voice. `except Exception`, as wide as the sibling store
    readers, because this runs inside the unguarded heredoc under `set -e`.
    """
    import os

    _store_path = os.environ.get("CLAWBOX_DEVICE_STORE") or ""
    if not _store_path:
        return False
    try:
        with open(_store_path) as _fh:
            _store = json.load(_fh)
    except FileNotFoundError:
        return False
    except Exception:
        return True
    if not isinstance(_store, dict):
        return True
    _lock = _store.get("ai_cloud_lock")
    # Local-only mode holds the lock too (TASK-4000). Asked by name as well: a
    # box updated with the mode on starts this gateway before, or after, the
    # web server stores the lock for it (`adoptLocalOnlyLock`).
    return _lock is True or _lock == "pinned" or _store.get("local_only_mode") is True
# end of the local-only AI lock reader


_clawbox_ai_locked = _clawbox_cloud_ai_locked()
# Set by EVERY change this start makes because the lock is on — a cloud
# transcription row or endpoint taken back, a locked seed, the audio switch
# turned off, ClawBox's own cloud voice withdrawn, cloud voices held aside. The
# config on disk still lets that cloud leg run, so the gateway config write
# below must not start the gateway on it if the write fails.
_clawbox_lock_applied = False
# The auth profile a ClawBox AI sign-in records (CLAWBOX_AI_PROFILE_KEY in the
# ai-models configure route), read by `_clawai_transcribe_profile_problem`.
# Duplicated from TRANSCRIBE_AUTH_PROFILE in src/lib/stt-preference.ts; keep the
# two in step.
CLAWBOX_TRANSCRIBE_AUTH_PROFILE = "deepseek:default"
# The provider rows earlier releases wrote for ClawBox AI, with the profile and
# without. Recognised as OURS so the migration replaces them in place instead of
# calling them the owner's own transcription setup and standing down.
CLAWBOX_LEGACY_CLOUD_AUDIO_MODELS = (
    {
        "provider": "openai",
        "model": CLAWBOX_TRANSCRIBE_MODEL_ID,
        "profile": CLAWBOX_TRANSCRIBE_AUTH_PROFILE,
    },
    {"provider": "openai", "model": CLAWBOX_TRANSCRIBE_MODEL_ID},
)
# What a box with no audio config gets: the on-box engine first when it is
# installed here (`_clawbox_local_stt_row`), then the cloud row while a
# ClawBox AI credential backs it — the order `resolveSttPrimary` in
# src/lib/stt-preference.ts gives a box nobody has chosen for. The on-box
# engine is a `type: "cli"` row running the workspace's stt-client.py. The
# script name is duplicated from src/lib/stt-local.ts; an existing row is
# matched by name rather than full path because HOME is the script's to
# resolve, and a path check here would call a moved workspace foreign.
CLAWBOX_STT_CLIENT_SCRIPT = "stt-client.py"
# The owner's own speech server (TASK-2501 PR-D): a CLI row running the app's
# scripts/stt-endpoint-client.py, which reads `stt_endpoint` and its key from
# the device store and keeps the private-address rule. Ours like the on-box
# row; `buildAudioModels` (src/lib/stt-preference.ts) writes it field for field.
CLAWBOX_STT_ENDPOINT_SCRIPT = "stt-endpoint-client.py"
# ClawBox AI (STT_CLOUD_CLIENT_SCRIPT in src/lib/stt-preference.ts).
CLAWBOX_STT_CLOUD_SCRIPT = "stt-cloud-client.py"
CLAWBOX_STT_SCRIPTS = (CLAWBOX_STT_CLIENT_SCRIPT, CLAWBOX_STT_ENDPOINT_SCRIPT, CLAWBOX_STT_CLOUD_SCRIPT)
# The modes `isKeyModeProfile` (src/lib/auth-profile-mode.ts) reads as a
# key of the profile's own; anything else — `oauth` above all — is not.
CLAWBOX_KEY_PROFILE_MODES = ("token", "api_key", "api-key")
# v2 keeps baseUrl under tools.media.audio; the model list moved to
# tools.media.models with capabilities: ["audio"] per row. Bound via
# globals() because the unit tests run this block extracted from the file.
_clawbox_v2 = bool(globals().get("CLAWBOX_OPENCLAW_V2", False))


def _runs_clawbox_stt_script(_entry, _scripts):
    """Does a CLI row name one of these scripts of ours, as its command or an argument?"""
    _args = _entry.get("args")
    return any(
        isinstance(_v, str) and _v.endswith(_scripts)
        for _v in [_entry.get("command")] + (_args if isinstance(_args, list) else [])
    )


def _is_clawbox_audio_model(_entry):
    """Is one models[] row one ClawBox itself writes, or wrote?

    v2 rows carry capabilities: ["audio"]; the field says where the row may
    be used, not whose it is, so it is ignored for the ownership question.
    """
    if not isinstance(_entry, dict):
        return False
    if list(_entry.get("capabilities") or []) in ([], ["audio"]):
        _entry = {k: v for k, v in _entry.items() if k != "capabilities"}
    if _entry.get("type") == "cli":
        return _runs_clawbox_stt_script(_entry, CLAWBOX_STT_SCRIPTS)
    return _entry in CLAWBOX_LEGACY_CLOUD_AUDIO_MODELS


def _is_clawbox_cloud_audio_model(_entry):
    """Is one row of OURS the ClawBox AI one, in today's shape or an earlier one?"""
    return _entry.get("type") != "cli" or _runs_clawbox_stt_script(_entry, CLAWBOX_STT_CLOUD_SCRIPT)


def _clawbox_cloud_stt_row():
    """The ClawBox AI row `buildAudioModels` (src/lib/stt-preference.ts) writes, field for field."""
    import os

    return {
        "type": "cli",
        "command": "/usr/bin/python3",
        "args": [
            os.path.join(os.environ.get("CLAWBOX_ROOT") or "/home/clawbox/clawbox", "scripts", CLAWBOX_STT_CLOUD_SCRIPT),
            "{{MediaPath}}",
        ],
        "timeoutSeconds": 120,
    }


def _clawai_transcribe_profile_problem(_cfg):
    """Why this box's ClawBox AI sign-in cannot transcribe, or None when it can.

    ClawBox records CLAWBOX_TRANSCRIBE_AUTH_PROFILE in openclaw.json's
    `auth.profiles` as `{provider: "deepseek", mode: "api_key"}` with every
    ClawBox AI sign-in. A release that signed in by subscription recorded
    `mode: "oauth"`: a sign-in that is out of date. No record at all says the
    sign-in was never ours.

    `transcribeProfileProblem` in src/lib/stt-preference.ts is this rule over
    the same field, and src/lib/stt-channel.ts withholds the row on it; keep
    the two in step, or each boot undoes the other.
    """
    _auth = _cfg.get("auth") if isinstance(_cfg, dict) else None
    _profiles = _auth.get("profiles") if isinstance(_auth, dict) else None
    _entry = _profiles.get(CLAWBOX_TRANSCRIBE_AUTH_PROFILE) if isinstance(_profiles, dict) else None
    if not _entry:
        return "the %s auth profile is not recorded" % CLAWBOX_TRANSCRIBE_AUTH_PROFILE
    _mode = _entry.get("mode") if isinstance(_entry, dict) else None
    if isinstance(_mode, str) and _mode.strip().lower() in CLAWBOX_KEY_PROFILE_MODES:
        return None
    return (
        "the %s auth profile is not an API key (a ClawBox AI sign-in left over as OAuth)"
        % CLAWBOX_TRANSCRIBE_AUTH_PROFILE
    )


def _clawbox_local_stt_row():
    """The on-box engine's CLI row when it is installed here, else None.

    The three checks `localSttInstalled` (src/lib/stt-local.ts) makes: the
    client script in the workspace, the whisper-server unit, and faster-whisper
    on python3's path — LOCATED rather than imported, so a gateway start does
    not load the engine's libraries to learn it is there. The row is the one
    `buildAudioModels` (src/lib/stt-preference.ts) writes, field for field, so
    the web server's own pass finds it already in force.
    """
    import importlib.util
    import os

    _home = os.environ.get("HOME") or "/home/clawbox"
    _script = os.path.join(_home, ".openclaw", "workspace", "scripts", CLAWBOX_STT_CLIENT_SCRIPT)
    _unit = os.path.join(_home, ".config", "systemd", "user", "whisper-server.service")
    if not (os.path.exists(_script) and os.path.exists(_unit)):
        return None
    try:
        if importlib.util.find_spec("faster_whisper") is None:
            return None
    except (ImportError, ValueError):
        return None
    return {
        "type": "cli",
        "command": "/usr/bin/python3",
        "args": [_script, "{{MediaPath}}"],
        "timeoutSeconds": 120,
    }


def _clawbox_endpoint_stt_row():
    """The owner's own speech server's CLI row when it is the chosen engine, else None.

    Chosen means `stt_primary` is `endpoint` and an `stt_endpoint` record with
    an http(s) base URL and a model is saved — `resolveSttPrimary` and
    `sttEndpointFromValue` (src/lib/stt-preference.ts, src/lib/stt-endpoint.ts)
    say the rest. Unreadable reads as not chosen: the seed then falls back to
    the box's own engine, and the web server's boot pass writes the list from
    the same store a moment later.
    """
    import os

    _store_path = os.environ.get("CLAWBOX_DEVICE_STORE") or ""
    if not _store_path:
        return None
    try:
        with open(_store_path) as _fh:
            _store = json.load(_fh)
    except Exception:
        return None
    if not isinstance(_store, dict) or _store.get("stt_primary") != "endpoint":
        return None
    _record = _store.get("stt_endpoint")
    if not isinstance(_record, dict):
        return None
    _base = _record.get("baseUrl")
    _model = _record.get("model")
    if not (isinstance(_base, str) and _base.startswith(("http://", "https://")) and isinstance(_model, str) and _model.strip()):
        return None
    _root = os.environ.get("CLAWBOX_ROOT") or os.path.dirname(os.path.dirname(_store_path))
    return {
        "type": "cli",
        "command": "/usr/bin/python3",
        "args": [os.path.join(_root, "scripts", CLAWBOX_STT_ENDPOINT_SCRIPT), "{{MediaPath}}"],
        "timeoutSeconds": 120,
    }


def _is_clawbox_audio_models(_models):
    """Could src/lib/stt-preference.ts have built this whole list?

    Cloud only, [cloud, on-box] or [on-box, cloud]: the ORDER is the owner's
    speech-to-text preference, saved from Settings, and this migration has no
    say in it. It matches row by row rather than the list against one fixed
    shape so that preference survives the next boot. Anything else — an empty
    list, a foreign model, a CLI row naming some other script — is the owner's
    own transcription setup.
    """
    return (
        isinstance(_models, list)
        and len(_models) > 0
        and all(_is_clawbox_audio_model(_entry) for _entry in _models)
    )


# ── Pictures, and the owner's own transcription, under the lock (TASK-4000) ──
#
# The core looks at a picture or a PDF with `imageModel` / `pdfModel`, and with
# any provider it has a key for while the picture slot is unset; the rows of
# `tools.media.models` are asked before either. So under the local-only AI lock
# the slots name this box's own model, and the cloud rows that are not ClawBox's
# (the transcription migration below takes those out) leave the list. What was
# there waits in a file beside the gateway config and comes back when the lock
# goes, but never over a later pick of the owner's.
CLAWBOX_LOCAL_AI_PROVIDERS = ("llamacpp", "ollama", "clawlocal", "clawext")  # LOCAL_AI_PROVIDER_IDS, src/lib/ai-cloud-lock-shared.ts
CLAWBOX_CLOUD_AI_TOOLS = ("image_generate", "video_generate", "music_generate", "x_search")  # CLOUD_AI_TOOLS, clawbox-spend-cap/spend-cap.mjs
# The transcription CLIs the core knows that run on the box itself (docs/nodes/audio.md); `gemini` is a cloud one.
CLAWBOX_LOCAL_MEDIA_CLIS = ("whisper", "whisper-cli", "sherpa-onnx-offline")
# Removed after the gateway config write, as `_clawbox_tts_held_to_remove`.
_clawbox_media_held_to_remove = None


def _clawbox_url_is_local(_url):
    """`isLocalAiBaseUrl` (src/lib/ai-cloud-lock-shared.ts); keep the two in step."""
    import ipaddress
    import re as _re
    import urllib.parse

    try:
        _host = (urllib.parse.urlsplit(_url.strip()).hostname or "").lower()
    except (AttributeError, ValueError):
        return False
    try:
        _ip = ipaddress.ip_address(_host)
    except ValueError:
        # A bare number is an address written another way (134744072 is 8.8.8.8), not a name.
        return not _re.search(r"^(0x[0-9a-f]*|[0-9]+)$", _host) and bool(_re.search(r"^[a-z0-9-]+$|\.(localhost|local|lan|internal|home\.arpa)$", _host))
    return any(_ip in ipaddress.ip_network(_net) for _net in (
        "10.0.0.0/8", "127.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16", "169.254.0.0/16", "100.64.0.0/10",
        "::1/128", "fe80::/10", "fc00::/7",
    ))


def _clawbox_model_refs(_slot):
    """The refs of a model slot, which is one ref or `{primary, fallbacks}`."""
    _all = [_slot]
    if isinstance(_slot, dict):
        _all = [_slot.get("primary")] + (_slot["fallbacks"] if isinstance(_slot.get("fallbacks"), list) else [])
    return [_ref.strip() for _ref in _all if isinstance(_ref, str) and _ref.strip()]


def _clawbox_model_is_local(_ref):
    """By the provider's name, and by the address the config gives the model, else the provider."""
    _id, _, _model = _ref.partition("/")
    if _id not in CLAWBOX_LOCAL_AI_PROVIDERS:
        return False
    _providers = cfg["models"].get("providers") if isinstance(cfg.get("models"), dict) else None
    _entry = _providers.get(_id) if isinstance(_providers, dict) else None
    _entry = _entry if isinstance(_entry, dict) else {}
    _models = _entry["models"] if isinstance(_entry.get("models"), list) else []
    _urls = [_row.get("baseUrl") for _row in _models if isinstance(_row, dict) and _row.get("id") == _model] + [_entry.get("baseUrl")]
    _url = next((_url for _url in _urls if _url), None)
    return not _url or _clawbox_url_is_local(_url)


def _clawbox_sync_dir(_path):
    """A renamed file has its name on the disk only once its folder is written through."""
    import os

    _fd = os.open(_path or ".", os.O_RDONLY)
    try:
        os.fsync(_fd)
    finally:
        os.close(_fd)


def _clawbox_media_lock_pass():
    import os, time

    global changed, _clawbox_lock_applied, _clawbox_media_held_to_remove
    _store_path = os.environ.get("CLAWBOX_DEVICE_STORE") or ""
    if not _store_path:
        return
    _held_path = os.path.join(os.path.dirname(os.path.abspath(sys.argv[1])), ".media-local-only-held.json")
    try:
        with open(_held_path) as _fh:
            _held = json.load(_fh)
        if not isinstance(_held, dict):
            raise ValueError("not an object")
    except FileNotFoundError:
        _held = {}
    except Exception as _exc:
        # The only copy of what the lock took out: set aside, never written over.
        _held = {}
        _aside = "%s.damaged-%d" % (_held_path, int(time.time()))
        try:
            os.replace(_held_path, _aside)
        except OSError:
            _aside = _held_path
        print("  WARNING: the picture and transcription models Local-only AI held aside could not be read (%s); they are kept in %s" % (_exc, _aside), file=sys.stderr)
    _defaults = cfg["agents"].get("defaults") if isinstance(cfg.get("agents"), dict) else None
    _defaults = _defaults if isinstance(_defaults, dict) else {}
    _media = cfg["tools"].get("media") if isinstance(cfg.get("tools"), dict) else None
    _media = _media if isinstance(_media, dict) else {}
    _rows = _media.get("models") if isinstance(_media.get("models"), list) else []
    _audio = _media.get("audio") if isinstance(_media.get("audio"), dict) else {}
    _base = _audio.get("baseUrl")
    _owner_base = bool(_base) and not str(_base).rstrip("/") == str(globals().get("_clawai_proxy_base_url")).rstrip("/")

    def _stays(_row, _all):
        if not isinstance(_row, dict):
            return True
        if _row.get("provider") in CLAWBOX_LOCAL_AI_PROVIDERS:
            return _clawbox_url_is_local(_row["baseUrl"]) if _row.get("baseUrl") else _clawbox_model_is_local("%s/%s" % (_row["provider"], _row.get("model")))
        # Ours goes with the migration below, which takes it only out of a list that is all ours.
        if _is_clawbox_audio_models(_all) and globals().get("_clawai_openai_route_is_ours") and not _owner_base:
            return True
        if _row.get("type") == "cli" or _row.get("command"):
            # Another command may well be a cloud service's own, and one of ours is ClawBox AI's.
            if _is_clawbox_audio_model(_row):
                return not _is_clawbox_cloud_audio_model(_row)
            return os.path.basename(str(_row.get("command"))) in CLAWBOX_LOCAL_MEDIA_CLIS
        if _row.get("baseUrl"):
            return _clawbox_url_is_local(_row["baseUrl"])
        # Without its own, each kind of media it takes goes to that kind's.
        _caps = _row.get("capabilities") if isinstance(_row.get("capabilities"), list) else []
        _kinds = [_media.get(_cap) if isinstance(_cap, str) else None for _cap in _caps]
        return bool(_kinds) and all(isinstance(_kind, dict) and _clawbox_url_is_local(_kind.get("baseUrl")) for _kind in _kinds)

    if not globals().get("_clawbox_ai_locked"):
        if not _held:
            return
        for _key in ("imageModel", "pdfModel"):
            _record = _held.get(_key)
            if not isinstance(_record, dict) or not _defaults.get(_key) or _defaults[_key] not in (_record.get("now"), _record.get("before")):
                continue
            _was = _record.get("was")
            if _key == "imageModel" and "_vision_ref" in globals() and (_clawbox_model_refs(_was) or [""])[0] in ["deepseek/" + _id for _id in (
                (CLAWBOX_AI_FLASH_ID, CLAWBOX_AI_VISION_FALLBACK_ID) + CLAWBOX_AI_RETIRED_CHAT_IDS + CLAWBOX_AI_RETIRED_VISION_IDS
            )]:
                # ClawBox AI's own: back as the vision check above answered now.
                _was = {_k: _v for _k, _v in _was.items() if _k != "primary"} if isinstance(_was, dict) else {}
                if _vision_ref:
                    _was["primary"] = _vision_ref
            if _was:
                _defaults[_key] = _was
            else:
                _defaults.pop(_key, None)
        _list = _held.get("models")
        if isinstance(_list, list):
            # Without what stayed and the owner took out or changed since, with what
            # they added; ClawBox's own rows are its to write.
            _out = _held.get("out") if isinstance(_held.get("out"), list) else []
            _list = [_row for _row in _list if _row in _rows or _row in _out]
            _media["models"] = _list + [_row for _row in _rows if _row not in _list and not _is_clawbox_audio_model(_row)]
            # The section may have gone meanwhile, and these are the only copy.
            if not isinstance(cfg.get("tools"), dict):
                cfg["tools"] = {}
            cfg["tools"]["media"] = _media
        _tools = cfg.get("tools")
        if isinstance(_tools, dict) and isinstance(_tools.get("deny"), list) and _held.get("deny"):
            _tools["deny"] = [_tool for _tool in _tools["deny"] if _tool not in _held["deny"]]
            if not _tools["deny"]:
                del _tools["deny"]
        changed = True
        _clawbox_media_held_to_remove = _held_path
        print("  Local-only AI is off: the picture and transcription models it held aside are back")
        return

    _next = dict(_held)
    _moved = False
    # This box's own model: the one the chat answers with, else the Local AI one.
    _own = _clawbox_model_refs(_defaults.get("model"))[:1]
    if not (_own and _clawbox_model_is_local(_own[0])):
        try:
            with open(_store_path) as _fh:
                _own = [_ref for _ref in _clawbox_model_refs(json.load(_fh).get("local_ai_model")) if _clawbox_model_is_local(_ref)]
        except Exception:
            _own = []
    if not _own:
        # A local name no engine answers to: an empty slot would go to any provider with a key.
        # The chat's own model is the switch's to move and not this pass's.
        _own = ["llamacpp/not-set-up"]
        print("  WARNING: local-only AI is on, but this box has no model of its own set up: pictures are not read until it has one", file=sys.stderr)
    for _key in ("imageModel", "pdfModel"):
        _now = _defaults.get(_key)
        _refs = _clawbox_model_refs(_now)
        # `before`: what this pass had put there last, should the config write after it have failed.
        _set_by_lock = isinstance(_held.get(_key), dict) and _now in (_held[_key].get("now"), _held[_key].get("before"))
        if not _refs and _key == "pdfModel":
            continue
        if _refs and all(_clawbox_model_is_local(_ref) for _ref in _refs) and not _set_by_lock:
            continue
        _want = {"primary": _own[0]}
        if _now == _want:
            continue
        _next[_key] = {"was": _held[_key].get("was"), "now": _want, "before": _now} if _set_by_lock else {"was": _now, "now": _want}
        cfg.setdefault("agents", {}).setdefault("defaults", {})[_key] = _want
        _moved = True

    if not all(_stays(_row, _rows) for _row in _rows):
        _list = _held.get("models") if isinstance(_held.get("models"), list) else []
        _next["models"] = _rows + [_row for _row in _list if _row not in _rows]
        # What was taken out, by name: what a row's address is by then may differ.
        _out = _held.get("out") if isinstance(_held.get("out"), list) else []
        _next["out"] = _out + [_row for _row in _rows if _row not in _out and not _stays(_row, _rows)]
        _media["models"] = [_row for _row in _rows if _stays(_row, _rows)]
        _moved = True
    # The tools whose model is always a cloud one, out in the core's own list: the
    # clawbox-spend-cap plugin says why in words, and may fail to load.
    _tools = cfg.setdefault("tools", {})
    if isinstance(_tools, dict) and isinstance(_tools.get("deny", []), list):
        _deny = _tools.get("deny", [])
        _added = [_tool for _tool in CLAWBOX_CLOUD_AI_TOOLS if _tool not in _deny]
        if _added:
            _tools["deny"] = _deny + _added
            _next["deny"] = [_tool for _tool in _held.get("deny") or [] if _tool not in _added] + _added
            _moved = True
    if not _moved:
        return
    try:
        with os.fdopen(os.open(_held_path + ".tmp", os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600), "w") as _fh:
            json.dump(_next, _fh)
            # On the disk before the config goes on without them: a power cut must not leave this one empty.
            _fh.flush()
            os.fsync(_fh.fileno())
        os.replace(_held_path + ".tmp", _held_path)
        _clawbox_sync_dir(os.path.dirname(_held_path))
    except OSError as _exc:
        # Taking them out would lose them, leaving them in would break the lock:
        # no start, as when the gateway config itself cannot be written (below).
        print("  ERROR: local-only AI is on and the picture and transcription models it takes out could not be kept for later (%s); the gateway is not started on them" % _exc, file=sys.stderr)
        sys.exit(1)
    changed = True
    _clawbox_lock_applied = True
    print("  Local-only AI is on: cloud picture and transcription models held aside")


_clawbox_media_lock_pass()


def _same_endpoint(_a, _b):
    """Do two configured endpoints name the same route?

    The WHOLE endpoint, not just its host. An owner who pointed transcription
    at https://clawbox.com/their-own-route chose that path deliberately, and a
    host-only match would stamp over it while reporting success. One trailing
    slash is the only difference that means nothing; stripping every slash
    would also treat an owner's deliberate `.../api/ai//` route as ours and
    stamp over it.

    Module level rather than nested in the guard below because the cloud-voice
    migration after it asks the same question of the same proxy and must give
    the same answer. Two copies of this rule would be two rules.
    """
    def _without_one_trailing_slash(_value):
        return _value[:-1] if _value.endswith("/") else _value

    return _without_one_trailing_slash(_a) == _without_one_trailing_slash(_b)


def _clawai_host_is_ours(_url):
    """Does this address name a host CLAWBOX ITSELF has written?

    The same `_clawbox_proxy_hosts` the image row's ownership test uses — the
    live proxy (so a staging box names its staging host) plus the retired ones —
    rather than a second list, so "is this row mine to repair" and "is this
    speech route mine" cannot drift into two answers.

    Host, not full address, and deliberately: the arms below that ask this one
    are looking for a route of OURS that has MOVED, and a move is exactly the
    case an equality test cannot see. The arms that need the precise address
    still ask `_same_endpoint`.

    Same gate caveat as the set it reads: every caller must sit inside the
    `claw_` test above it, or a raw-DeepSeek box would admit api.deepseek.com as
    ours. This one does — the speech migration runs only when
    `_clawai_openai_route_is_ours`, which is set inside that gate.
    """
    return _url_host(_url) in _clawbox_proxy_hosts if isinstance(_url, str) else False


def _clawai_route_is_ours(_base_url, _api_key, _stamped, _proxy_base_url):
    """Is a configured media route OURS — ours to refresh, ours to take back?

    THE CURRENT PROXY URL IS NOT THE QUESTION, and asking it as though it were
    is what this replaces. `CLAWBOX_AI_PROXY_URL` is env-overridable and moves
    between releases, so a box we linked under a previous address carries an
    entry we wrote, pointing at an endpoint that has since been retired — and
    an equality test reads that as the OWNER'S own speech server and skips it,
    while the chat provider and the image row are repaired in the same boot.
    The customer's transcription and voice stay pointed at a dead host and
    nothing says so: the false-failure class.

    Ownership needs POSITIVE evidence, in the four shapes below. The Hermes half
    (`hermesCloudRouteIsOurs`, src/lib/hermes-tts.ts — TASK-726 is this half of
    it) asks the same question with the arms IT has: it writes no stamp, so it
    has three. Its looser reading — our own `claw_` token at an address of the
    owner's counts as OURS there and as THEIRS here — used to rest on Hermes
    having no destructive path at all. That premise is gone as of TASK-718:
    `scripts/register-mcp.sh` §4a now withdraws the cloud voice on a box that
    has left the entitled tier. So the DELETE on that edition is held to this
    rule rather than to the refresh rule beside it — it requires a positive
    ADDRESS of ours (the current proxy or one of the retired hosts) and never
    the credential alone, exactly as the arm below does. The divergence that
    remains is only in what may be REFRESHED, where the worst case is our own
    fields rewritten to our own values.

      - our own stamp on the entry (`clawboxManaged`);
      - or a `claw_` portal token on it, which is what survives the proxy URL
        moving;
      - or the endpoint names our proxy, or a host of ours it has moved from;
      - or the slot is genuinely EMPTY — no endpoint AND no key. An unset
        endpoint alone says nothing: the canonical way an owner uses the
        generic `openai` slot is their key with no URL at all.

    FOREIGN EVIDENCE IS ASKED FIRST, and it comes in two kinds. A host that is
    none of ours is decisive on its own: no stamp and no token of ours outranks
    it. Their CREDENTIAL is weighed against the address rather than over it — an
    `sk-` key on one of our own addresses still reads as ours, which is what beta
    did and what this deliberately does not change (see the delete arm below).

    The key was the only evidence this asked for at first. But a speech server on
    the LAN needs no key at all, so on the shape an owner is most likely to run,
    THE ADDRESS IS THE ONLY THING THAT SPEAKS FOR IT. This is
    the only generic OpenAI-compatible speech slot OpenClaw has, so an owner who
    wants their own speech server has to edit the entry we already wrote — which
    `openclaw config set` does in place, leaving our `clawboxManaged` key behind
    on a route that is now theirs. Trusting a stamp on its own would overwrite
    their server, their key and their model at the next gateway start, and
    DELETE the whole entry on a downgrade. `hermesCloudRouteIsOurs` refuses that
    same entry, and so did the rule this replaces.

    ONE WIDENING, recorded rather than hidden: an entry carrying our stamp or our
    token on a DIFFERENT PATH of one of our own hosts (`clawbox.com/api/ai-2025`)
    reads as ours here, where the equality test called it theirs. That is the
    card — it is how an entry we wrote under a moved proxy is recognised — and it
    needs TWO pieces of our-ness at once, which a customer serving from their own
    machine cannot produce. It does sit against the premise
    gateway-pre-start-clawai-audio.test.ts:167 pins for the transcription block,
    where another route on our own host IS the owner's; the difference is that
    that block has no stamp and no credential to ask about.

    The transcription block above deliberately does NOT use this: nothing it
    writes carries a stamp or a credential, so its endpoint really is the only
    evidence it has, and treating its seeded model list as one would claim an
    owner's own route on our host that happens to serve the same model (two
    cases in gateway-pre-start-clawai-audio.test.ts pin exactly that). Stamping
    what it writes, so the same repair becomes possible there, is its own card.
    """
    _key = _api_key.strip() if isinstance(_api_key, str) else ""
    _has_endpoint = isinstance(_base_url, str) and bool(_base_url.strip())
    if _key and not _key.startswith("claw_"):
        # Somebody else's credential on the entry: only the endpoint can still
        # say it is ours, and a stale stamp cannot.
        return _has_endpoint and _same_endpoint(_base_url, _proxy_base_url)
    if _has_endpoint and not _clawai_host_is_ours(_base_url):
        # Somebody else's HOST. The same kind of evidence as somebody else's
        # key, and the only kind a KEYLESS speech server ever produces — a
        # Kokoro or a Piper on the LAN has no credential to speak for it, and
        # asking only about the key claimed it, overwrote it, and deleted it on
        # a downgrade. Retired addresses of ours are still ours, so this costs
        # the repair below nothing.
        return False
    if _stamped or _key.startswith("claw_"):
        return True
    if not _has_endpoint:
        return not _key
    return _same_endpoint(_base_url, _proxy_base_url)


if _clawai_openai_route_is_ours:
    # Anything already under tools.media.audio that is not what we would write
    # is the owner's own transcription setup: a self-hosted Whisper, a Deepgram
    # key, a different model on our own proxy. Leave all of it alone. A
    # half-applied migration that keeps their endpoint and swaps their model is
    # worse than none, and sending our token to their host is the failure this
    # whole block exists to stop.
    # A non-dict at any of these paths is config the gateway cannot read at
    # all, so it is replaced rather than respected — the same call the `compat`
    # migration below makes, for the same reason.
    _tools = cfg.get("tools")
    if not isinstance(_tools, dict):
        _tools = {}
    _media = _tools.get("media")
    if not isinstance(_media, dict):
        _media = {}
    _audio = _media.get("audio")
    if not isinstance(_audio, dict):
        _audio = {}

    _audio_base_url = _audio.get("baseUrl")
    # v2 keeps baseUrl under tools.media.audio but the model list moved up to
    # tools.media.models (one list for every media capability; audio rows are
    # tagged capabilities: ["audio"]).
    _audio_models = _media.get("models") if _clawbox_v2 else _audio.get("models")
    _audio_models_move_in_flight = False
    # ON THE KEY, like the image guard above and for the same measured reason: a
    # `tools.media.audio.models: null` is PRESENT and is refused
    # (`tools.media.audio: Unrecognized key: "models"` on 2026.8.1), while
    # `.get("models") is not None` reads it as absent — and the `elif` below
    # then seeds the v2 home beside a legacy key that is still there, which is
    # the write this whole shape exists to avoid (TASK-743).
    if _clawbox_v2 and _audio_models is None and "models" in _audio:
        # A legacy tools.media.audio.models list the loader migration has not
        # moved yet. Seeding the v2 home beside it would duplicate the rows the
        # moment the migration runs, so the LIST is left exactly as it is and
        # the next boot sees it migrated.
        #
        # Not the whole surface, which this comment used to claim (TASK-739
        # review): `baseUrl` lives at the same address in both generations and
        # is still written below. Harmless — the core refuses this config on
        # `tools.media.audio: Unrecognized key: "models"` until doctor moves the
        # list anyway — but the sentence has to match the code under it.
        _audio_models = _audio.get("models")
        _audio_models_move_in_flight = True
    _audio_has_base_url = isinstance(_audio_base_url, str) and bool(_audio_base_url.strip())
    # Asked once: the seed and the repair below both stand down on it. The
    # reason why, or None while a ClawBox AI credential backs the cloud row.
    _audio_cloud_refused = (
        # The local-only AI lock first (TASK-2501): no cloud row is seeded or
        # kept, and the withdrawal below takes ours and our endpoint back.
        "local-only AI is on, so no recording is sent to a cloud transcription engine"
        if _clawbox_ai_locked
        else _clawai_transcribe_profile_problem(cfg)
    )
    _audio_route_taken = bool(
        (_audio_has_base_url and not _same_endpoint(_audio_base_url, _clawai_proxy_base_url))
        or (_audio_models is not None and not _is_clawbox_audio_models(_audio_models))
    )
    # A box with no list at all gets one, and the box's own engine leads it
    # once it is installed: see CLAWBOX_STT_CLIENT_SCRIPT. Never where the
    # LEGACY key is still present, whatever it holds — a
    # `tools.media.audio.models: null` leaves `_audio_models` None, and seeding
    # the v2 home beside a key the core refuses is the dual-home write the
    # image guard in this file stands down over (TASK-743).
    _audio_seed = None
    if not _audio_route_taken and _audio_models is None and not _audio_models_move_in_flight:
        _audio_local_row = _clawbox_local_stt_row()
        # The owner's own speech server leads when it is the chosen engine
        # (`sttEngineOrder("endpoint")`); under the lock it is the whole list,
        # as is the box's own engine without one (`lockedSttOrder`).
        _audio_endpoint_row = _clawbox_endpoint_stt_row()
        _audio_seed = ([_audio_endpoint_row] if _audio_endpoint_row else []) + (
            [_audio_local_row] if _audio_local_row else []
        ) + ([] if _audio_cloud_refused else [_clawbox_cloud_stt_row()])
        if _clawbox_ai_locked:
            _audio_seed = _audio_seed[:1]
        if _audio_endpoint_row:
            print("  Channel voice notes go to the owner's own speech server first")
        elif _audio_local_row:
            print("  Channel voice notes try the Whisper engine installed on this box first")

    def _audio_write_seed(_rows):
        _rows = [dict(_row) for _row in _rows]
        if _clawbox_v2:
            for _row in _rows:
                _row["capabilities"] = ["audio"]
            _media["models"] = _rows
        else:
            _audio["models"] = _rows
        if _audio or "audio" in _media or not _clawbox_v2:
            _media["audio"] = _audio
        _tools["media"] = _media
        cfg["tools"] = _tools

    if _audio_route_taken:
        # A list this migration does not recognise is the owner's own route —
        # UNLESS it is the legacy list above, which is a migration in flight and
        # not a decision of his. Same skip either way; different sentence,
        # because the first is a state to leave alone and the second is a state
        # that clears itself on the next boot.
        print(
            "  Skipped ClawBox AI speech to text: %s"
            % (
                "a legacy tools.media.audio.models list is still waiting for the core's own migration"
                if _audio_models_move_in_flight
                else "tools.media.audio already names its own transcription route"
            )
        )
    elif _audio_seed:
        _audio_write_seed(_audio_seed)
        changed = True
        if _clawbox_ai_locked:
            # On disk there is no list, so the core auto-detects one.
            _clawbox_lock_applied = True

    # REPLACE the row a box in the field already carries: the seed above only
    # ever runs where there is no list, and the core refuses the provider row of
    # an earlier release on every voice note (see the top of this migration).
    #
    # OURS only, by the same `_is_clawbox_audio_models` test the skip above uses,
    # so a list the owner wrote is never touched; the ORDER is his speech-to-text
    # preference and is preserved row for row. Idempotent: today's row is left
    # alone, so the next boot writes nothing.
    #
    # WITHDRAWN instead once ClawBox AI may not transcribe here: the local-only
    # AI lock, or a sign-in that is out of date. src/lib/stt-channel.ts leaves the
    # row out on the same rule, so this never puts back what Settings left out.
    # Only OUR rows and OUR endpoint go; the on-box CLI row stays, in its
    # place, and is then the first thing a voice note tries.
    if not _audio_route_taken:
        if isinstance(_audio_models, list) and _is_clawbox_audio_models(_audio_models):
            if _audio_cloud_refused:
                _audio_kept = [_row for _row in _audio_models if not _is_clawbox_cloud_audio_model(_row)]
            else:
                _audio_kept = [
                    _row if _row.get("type") == "cli"
                    else {
                        **_clawbox_cloud_stt_row(),
                        **({"capabilities": _row["capabilities"]} if "capabilities" in _row else {}),
                    }
                    for _row in _audio_models
                ]
            if _audio_kept != _audio_models:
                _audio_models[:] = _audio_kept
                print(
                    "  Withdrew the ClawBox AI transcription row: %s" % _audio_cloud_refused
                    if _audio_cloud_refused
                    else "  Channel voice notes now reach ClawBox AI through scripts/%s" % CLAWBOX_STT_CLOUD_SCRIPT
                )
                changed = True
                if _clawbox_ai_locked:
                    _clawbox_lock_applied = True
        if _audio_has_base_url:
            # Past the test above, so ours.
            del _audio["baseUrl"]
            print("  Removed the ClawBox AI transcription endpoint: no row reads it")
            changed = True
            if _clawbox_ai_locked:
                _clawbox_lock_applied = True


# THE LOCAL-ONLY AI LOCK AND AUDIO AUTO-DETECTION (TASK-2501 PR-D).
#
# With no audio row at all the core AUTO-DETECTS a transcription engine — the
# reply model, then any provider holding a key for a transcription API (OpenAI,
# Groq, Deepgram …), then local CLIs (OpenClaw docs/nodes/audio.md). On a
# locked box with no engine of its own that would send a voice note to
# whichever cloud it finds, so the switch is turned off; once there is a row
# again, or the lock is lifted, the switch ClawBox turned off — and only that
# one, marked by `data/.channel-audio-lock-off` — is turned back on.
# `syncChannelAudio` (src/lib/stt-channel.ts) keeps the same switch and the
# same mark. An endpoint of the owner's own with no rows is their route and is
# left as it is. Outside the `claw_` gate on purpose: a locked box with no
# ClawBox AI link at all is the one this is most for.
def _clawbox_audio_lock_off_marker():
    import os

    _store_path = os.environ.get("CLAWBOX_DEVICE_STORE") or ""
    return os.path.join(os.path.dirname(_store_path), ".channel-audio-lock-off") if _store_path else ""


# The mark, removed only once the config it switched back on is written (the
# gateway config write, as `_clawbox_tts_held_to_remove`): a write that fails
# leaves it, so the next start switches the audio back on again.
_clawbox_audio_mark_to_remove = None


def _clawbox_audio_lock_switch():
    import os

    global changed, _clawbox_lock_applied, _clawbox_audio_mark_to_remove
    _marker = _clawbox_audio_lock_off_marker()
    _tools = cfg.get("tools") if isinstance(cfg.get("tools"), dict) else {}
    _media = _tools.get("media") if isinstance(_tools.get("media"), dict) else {}
    _audio = _media.get("audio") if isinstance(_media.get("audio"), dict) else {}
    if bool(globals().get("CLAWBOX_OPENCLAW_V2", False)):
        _list = _media.get("models")
        _rows = [
            _r for _r in (_list if isinstance(_list, list) else [])
            if isinstance(_r, dict) and "audio" in (_r.get("capabilities") or [])
        ]
    else:
        _list = _audio.get("models")
        _rows = list(_list) if isinstance(_list, list) else []
    _base = _audio.get("baseUrl")
    _proxy = globals().get("_clawai_proxy_base_url") or ""
    # The owner's own server, on the box or their network: under the lock no
    # key is tried at a public one (TASK-4000).
    _owner_route = _clawbox_url_is_local(_base) and not (_proxy and _base.strip().rstrip("/") == _proxy.rstrip("/"))
    if globals().get("_clawbox_ai_locked") and not _rows and not _owner_route:
        if _audio.get("enabled") is not False:
            if _marker:
                try:
                    with open(_marker, "w") as _fh:
                        _fh.write("")
                except OSError:
                    print("  WARNING: could not mark the audio switch as ClawBox's; turning it off anyway")
            _audio["enabled"] = False
            _media["audio"] = _audio
            _tools["media"] = _media
            cfg["tools"] = _tools
            changed = True
            _clawbox_lock_applied = True
            print("  Channel transcription off: local-only AI is on and this box has no engine of its own")
    elif _marker and os.path.exists(_marker):
        if _audio.get("enabled") is False:
            del _audio["enabled"]
            changed = True
            _clawbox_audio_mark_to_remove = _marker
            print("  Channel transcription back on: the switch local-only AI turned off is no longer needed")
        else:
            # Nothing of ours to switch back on, so nothing to write first: a
            # mark kept now would one day turn on a switch the owner set.
            try:
                os.unlink(_marker)
            except OSError:
                pass


_clawbox_audio_lock_switch()


# Migration: ClawBox AI cloud voice (text to speech).
#
# The mirror image of the block above, and it went wrong the same way. Cloud
# TTS shipped to production on 2026-08-22 (clawbox-website PR #523), so
# ClawBox AI genuinely serves speech now — but nothing on the device was ever
# told, and `messages.tts.providers` on a paired box carries only the local
# CLI entry. So `cloudCredentialIsUnusable` (src/lib/voice-output.ts) read a
# claw_ token with no speech endpoint behind it, correctly concluded it was
# unusable, and every box printed "ClawBox AI does not serve the voice yet" —
# a confident statement about the product that had stopped being true.
# Reproduced on both loop boxes on beta ddd168e through the real Settings UI;
# see TASK-490.
#
# All three fields are load-bearing, measured against the live proxy from .65
# on 2026-08-22 (`openclaw capability tts convert`, 50,688 bytes of real MPEG
# in 1.96 s against 27.7 s for the on-device voice):
#   - `baseUrl`, or OpenClaw sends /audio/speech to api.openai.com and the
#     claw_ token comes back 401. Same shape as the audio baseUrl above: the
#     provider root, with OpenClaw appending /audio/speech.
#   - `model`, or the request carries OpenClaw's own default and the proxy
#     answers 400 — it serves exactly one speech model.
#   - `apiKey`, because the documented fallback for the OpenAI TTS provider is
#     the OPENAI_API_KEY environment variable, which a ClawBox does not set.
#     `models.providers.openai.apiKey` is not consulted for speech.
#
# THE TIER GATE. Cloud speech is Max-only on the proxy (SPEECH_MODEL_TIERS),
# which answers 403 to Free and Pro. Pointing a Pro box at it would be worse
# than leaving it alone: the panel would call the cloud voice configured, Auto
# would move the primary onto it, and every spoken reply would pay a failed
# round trip before falling back to the voice the box already had. So the
# stamp the status route persists from a live portal answer is the gate —
# `clawai_plan_tier`, the PLAN, with `clawai_tier` behind it for a box the poll
# has not answered for yet, and the PLAN alone for the delete below (see
# `_clawai_speech_entitled` and `_clawai_speech_withdrawable`). "pro" is the
# tier of the MAX plan; the two names are off by one on purpose (see
# ClawboxAiTier and CLAWBOX_AI_TIER_LABEL in src/lib/clawbox-ai-models.ts). Anything else means
# we have not been told this box is entitled, and an unentitled box is left
# exactly as it was. A customer who upgrades gets the cloud voice at the next
# gateway start, once the status route has refreshed the stamp.
#
# The customer-facing "your plan speaks locally, Max speaks in the cloud" line
# is TASK-486 and deliberately not written here.
CLAWBOX_SPEECH_MODEL_ID = "gpt-4o-mini-tts"
CLAWBOX_SPEECH_DEVICE_TIER = "pro"
# Stamped on the entry we write, and the ONLY thing that authorises removing
# one later. Ownership of `models.providers.openai` is decided upstream by the
# image migration, but that says nothing about who wrote
# `messages.tts.providers.openai`, and the downgrade path below is the one
# irreversible action in this file. Matching on the proxy URL alone would let
# it delete a hand-written entry that happens to point at the same host.
# Verified harmless on a real box on 2026-08-22: an unknown key on a speech
# provider entry survives `openclaw config set`, is not stripped, does not
# upset `openclaw doctor`, and the entry still synthesises.
CLAWBOX_SPEECH_MANAGED_KEY = "clawboxManaged"
# v2 moved messages.tts to a top-level tts object; same inner shape. Bound
# via globals() because the unit tests run this block extracted from the file.
_clawbox_v2 = bool(globals().get("CLAWBOX_OPENCLAW_V2", False))

# "The portal answered and this account has no paid plan" — the third value
# `clawai_plan_tier` can hold, and it has to exist. `mapPortalTier` and
# `mapPortalPlanTier` both answer null for an unpaid account, so without a
# positive word for it a CANCELLED subscription would be indistinguishable from
# a box nobody has ever asked about, and the withdrawal below could never fire
# on the commoner of the two downgrade paths. `CLAWAI_PLAN_UNPAID` in
# src/lib/clawai-plan-tier.ts is the same word; the suite pins the two.
CLAWBOX_PLAN_UNPAID = "free"


def _clawai_tier_stamps():
    """(plan, device) out of the device store, normalised, or (None, None).

    ONE read for the pair, because they are one fact about one account: the
    status route writes them in the same store write, and a boot that read them
    across two `open()`s could see a new badge beside an old plan.

    Unreadable, absent and malformed all collapse to None on purpose: every one
    of them means "nobody has told us", which is what the two gates below have
    to be able to tell apart from "we were told, and the answer is no".
    """
    _store_path = os.environ.get("CLAWBOX_DEVICE_STORE") or ""
    if not _store_path:
        return None, None
    try:
        with open(_store_path) as _fh:
            _store = json.load(_fh)
    except Exception:
        return None, None
    if not isinstance(_store, dict):
        return None, None

    def _one(_key, _allowed):
        _tier = _store.get(_key)
        _tier = _tier.strip().lower() if isinstance(_tier, str) else ""
        # `normalizeClawboxAiTier` admits exactly `flash` and `pro` and answers
        # null to everything else, and `normalizeClawboxAiPlanTier` is that plus
        # the unpaid word. A value outside the vocabulary is a store somebody
        # edited or a build we have not seen: not evidence of anything, and
        # least of all of a downgrade.
        return _tier if _tier in _allowed else None

    return (
        _one("clawai_plan_tier", ("flash", CLAWBOX_SPEECH_DEVICE_TIER, CLAWBOX_PLAN_UNPAID)),
        _one("clawai_tier", ("flash", CLAWBOX_SPEECH_DEVICE_TIER)),
    )


# THE ENTITLEMENT IS THE PLAN. `clawai_tier` is `mapPortalTier`'s answer, and
# that function prefers the portal's `deviceTier` STAMP deliberately: it answers
# "what should this box DEFAULT to", and a Max subscriber is allowed to run
# Flash here. `clawai_plan_tier` is `mapPortalPlanTier`'s — "what does this
# ACCOUNT pay for" — and `clawbox-ai-portal-tier.ts` states the rule in as many
# words: "Read the first for a default to write; read this one before refusing
# anything" (TASK-744).
_clawai_plan_tier, _clawai_device_tier = _clawai_tier_stamps()

# ARM: the plan when we have been told one, the badge only when we have not —
# `clawaiEntitlementTier` in src/lib/clawai-plan-tier.ts, transcribed because a
# shell cannot import it and the suite pins the two together. The fallback
# belongs on THIS side alone: arming is recoverable (our own fields, our own
# values, taken back by the next boot once the plan is on record), and every box
# in the field has no plan recorded until its first successful status poll.
#
# A TRIAL ClawBox (a cloud VM with /etc/clawbox/trial.env, TASK-3380) is
# entitled whatever tier word its claim carried and never withdrawn: the trial
# is sold as Pro with a usage cap, its claim's token is what the portal serves
# speech to, and a VM has no voice of its own to fall back to. The same rule
# as `facts.trial` in src/lib/clawai-cloud-defaults-state.ts and
# `readClawaiSpeechWithdrawable`. The path is a binding so the suite can point
# it at a temporary file; the shell never sets it.
_clawai_trial_box = os.path.exists(globals().get("CLAWBOX_TRIAL_ENV_PATH", "/etc/clawbox/trial.env"))
_clawai_speech_entitled = _clawai_trial_box or (
    _clawai_plan_tier or _clawai_device_tier
) == CLAWBOX_SPEECH_DEVICE_TIER

# WITHDRAW: the PLAN alone, and never the badge — `clawaiSpeechWithdrawable`.
# This is the one irreversible act in this file, and the badge is a DEFAULT a
# Max subscriber is allowed to have set to Flash: deleting on it is TASK-744
# with the customer's configuration gone. A box whose plan is not on record
# keeps what it has. The cost of holding is a refused round trip per spoken
# reply until the next poll; the cost of deleting is a Max subscriber's voice.
_clawai_speech_withdrawable = not _clawai_trial_box and bool(
    _clawai_plan_tier and _clawai_plan_tier != CLAWBOX_SPEECH_DEVICE_TIER
)

# THE LOCAL-ONLY AI LOCK (TASK-2501) overrides the plan in both directions: a
# locked box is never armed, and the cloud voice ClawBox stamped is withdrawn
# by the arm below — the same delete a downgrade gets, so lifting the lock on
# an entitled box arms it again at the next start. `tts.provider` is left as
# it is, for the downgrade's reason: with our entry gone the gateway falls
# through to the voice on the box. The reader is the transcription block's.
_clawai_speech_locked = bool(globals().get("_clawbox_cloud_ai_locked", lambda: False)())

if _clawai_openai_route_is_ours and _clawai_speech_entitled and not _clawai_speech_locked:
    _messages = cfg.get("messages")
    if not isinstance(_messages, dict):
        _messages = {}
    # v2 moved the whole block from messages.tts to a top-level tts object,
    # inner shape unchanged (the loader migration carries clawboxManaged
    # through, so ownership stamps survive the move).
    _tts = (cfg.get("tts") if _clawbox_v2 else _messages.get("tts"))
    # STAND DOWN while the core's own migration still owes this box a move
    # (TASK-739). A `messages.tts` key with no v2 home yet is a migration in
    # flight: `openclaw doctor --fix` moves the whole block, and seeding the v2
    # home beside it would leave two speech configs racing that move.
    #
    # THIS USED TO BE A REBINDING, AND THAT WAS THE BUG. It set
    # `_tts = _legacy_tts` — the SAME dict object as `cfg["messages"]["tts"]` —
    # and then fell through into the body below, which mutates that dict and
    # assigns it to `cfg["tts"]`. The written config then carried the block
    # under BOTH homes, which is `messages: Unrecognized key: "tts"`: one of
    # the four keys OpenClaw 2026.8 refuses outright with exit 78, and one of
    # the four that kept a customer box dark for 25 hours (TASK-737). Standing
    # down has to mean writing nothing, so the whole body is guarded rather
    # than the variable reassigned.
    #
    # ON THE KEY, NOT ON ITS CONTENTS. Measured against 2026.8.1: `messages.tts`
    # is refused for existing at all — `{}`, `{"provider": …}` and
    # `{"providers": {}}` each give `messages: Unrecognized key: "tts"`, exit 1.
    # A discriminator that asked whether the block had providers in it would
    # have gone on writing the v2 home beside the three shapes that do not, and
    # `messages.tts = {"provider": "tts-local-cli"}` — the selection written and
    # the providers map never wired, the state install.sh already has an error
    # message for — is a shape real boxes carry.
    #
    # STANDING DOWN IS NEVER PERMANENT. The block at the top of this script asks
    # the core whether it will load this config and runs its `doctor --fix` when
    # it will not, BEFORE this python program — so the next boot sees the key
    # moved and writes the cloud voice then. The only box that stays stood down
    # is one whose doctor is blocked, and that box is refusing to start anyway.
    #
    # Nested rather than ANDed into the condition above so the write half of
    # this migration stays textually paired with the guard that owns it. An
    # ANDed condition would hand an entitled box in this state to the `elif`
    # below — the downgrade half — which is inert here today only by accident of
    # it reading the same v2 home the guard has just proved is absent.
    _tts_move_in_flight = _clawbox_v2 and not isinstance(_tts, dict) and "tts" in _messages
    if _tts_move_in_flight:
        print(
            "  Skipped ClawBox AI cloud voice: a legacy messages.tts key is still waiting for the core's own migration"
        )
    else:
        if not isinstance(_tts, dict):
            _tts = {}
        _tts_providers = _tts.get("providers")
        if not isinstance(_tts_providers, dict):
            _tts_providers = {}
        _speech = _tts_providers.get("openai")
        if not isinstance(_speech, dict):
            _speech = {}

        # Whose entry is this? `_clawai_route_is_ours` above holds the whole rule —
        # a foreign credential takes the slot back whatever else says, then our own
        # stamp or a `claw_` token claims it wherever it points, then the endpoint,
        # then an empty slot. An entry that is not ours is the owner's own
        # OpenAI-compatible voice — a self-hosted Kokoro, an OpenAI key of their
        # own, a different route on our host — and every field of it is left alone.
        # The endpoint arm keeps the one-trailing-slash rule the transcription
        # migration uses: `.../api/ai//` is a deliberate route, not a typo to tidy.
        _speech_base_url = _speech.get("baseUrl")
        _speech_route_taken = not _clawai_route_is_ours(
            _speech_base_url,
            _speech.get("apiKey"),
            _speech.get(CLAWBOX_SPEECH_MANAGED_KEY) is True,
            _clawai_proxy_base_url,
        )
        if _speech_route_taken:
            print(
                "  Skipped ClawBox AI cloud voice: %s.providers.openai already names its own speech route"
                % ("tts" if _clawbox_v2 else "messages.tts")
            )
        else:
            _speech_before = dict(_speech)
            _speech["baseUrl"] = _clawai_proxy_base_url
            _speech["model"] = CLAWBOX_SPEECH_MODEL_ID
            _speech["apiKey"] = _clawai_token
            # Adopt and normalise an unmarked entry that is ours by any of the other
            # arms — a hand repair, one written before this stamp existed, or one
            # still naming an address we have since retired — rather than leave a
            # box with a half-configured voice. Writing is recoverable and
            # deleting is not, which is why only the delete below insists on it.
            _speech[CLAWBOX_SPEECH_MANAGED_KEY] = True
            if _speech != _speech_before:
                _tts_providers["openai"] = _speech
                _tts["providers"] = _tts_providers
                if _clawbox_v2:
                    cfg["tts"] = _tts
                else:
                    _messages["tts"] = _tts
                    cfg["messages"] = _messages
                changed = True

elif _clawai_openai_route_is_ours and (_clawai_speech_withdrawable or _clawai_speech_locked):
    # ONLY OVER A PLAN WE HAVE ACTUALLY BEEN TOLD. This condition used to be
    # `_clawai_openai_route_is_ours` alone, so every reading that was not a
    # positive "pro" reached the delete: a device store that was absent, or
    # unreadable, or carrying only the DEFAULT badge, took a working cloud voice
    # away — not knowing read as a downgrade, and a Max subscriber running Flash
    # on this box read as one too (TASK-744). Both are the false failure this
    # file warns about everywhere else.
    #
    # A CANCELLED subscription still withdraws, and that is what the third plan
    # value is for: the portal answering "no paid plan" is recorded as `free`,
    # which is a plan we were told and is below the entitlement.
    #
    # The other direction, and it has to exist or this migration is one-way.
    # A box that was Max and is not any more keeps an entry pointing at an
    # endpoint that now answers 403, so every spoken reply buys a refused round
    # trip before falling back — and the panel calls the cloud voice configured
    # while it does it. Take back only what we wrote: our own STAMP — whatever
    # address it names, which is the half this fixes — and not an entry the
    # owner has since re-aimed with a credential of their own. An entry
    # pointing at this host that we did not stamp is somebody's hand-written
    # config, and this is the one place in the file that destroys
    # configuration. An owner's own voice is theirs whatever their ClawBox AI
    # plan says.
    #
    # `messages.tts.provider` is deliberately NOT touched here either. If the
    # customer had explicitly chosen the cloud voice, the panel's job is to show
    # them that their choice is no longer available and that the box is speaking
    # locally instead — which is precisely what it does once the entry is gone.
    # Silently rewriting their pick would hide the downgrade.
    #
    # BOTH HOMES on v2, not the one the arming half writes (TASK-743). A box
    # that was Max under a v1 core wrote its stamped entry into `messages.tts`,
    # and a v2 core whose loader migration has not run yet — or whose
    # `doctor --fix` aborted before its state migrations, which is how the
    # legacy image key survives one link earlier in this same file — still has
    # it sitting there. Reading only `cfg["tts"]` left exactly that box holding
    # our own dead entry for good, buying a refused round trip per spoken reply
    # while the panel called the cloud voice configured: the case this arm
    # exists for, and the one it could not see. Deleting from the legacy home is
    # safe where WRITING to it would not be — a removal cannot create the
    # dual-home shape the guard above stands down over, and it leaves the core's
    # own migration less to move, not more.
    _messages = cfg.get("messages")
    _legacy_tts = _messages.get("tts") if isinstance(_messages, dict) else None
    _tts_homes = ([cfg.get("tts"), _legacy_tts] if _clawbox_v2 else [_legacy_tts])
    for _tts in _tts_homes:
        _tts_providers = _tts.get("providers") if isinstance(_tts, dict) else None
        _speech = _tts_providers.get("openai") if isinstance(_tts_providers, dict) else None
        if not isinstance(_speech, dict):
            continue
        _speech_base_url = _speech.get("baseUrl")
        # The STAMP is the authorisation, not the address. Requiring the
        # current proxy URL as well left a downgraded box that had been linked
        # under a previous address holding our own dead entry for good — every
        # spoken reply buying a refused round trip, and the panel calling the
        # cloud voice configured while it did. The stamp still has to be there:
        # this is the one place in the file that destroys configuration, and an
        # unstamped entry is somebody's hand-written config whatever it points
        # at.
        # THE STAMP, and only the stamp, opens this door — narrower than the
        # adopt path above on purpose, and the difference is that this one
        # cannot be undone. A `claw_` token is enough to REFRESH an entry
        # because the worst case is our own fields rewritten to our own values;
        # it is not enough to DELETE one, because an owner can point our own
        # token at our own proxy with a model of their choosing, and that entry
        # is theirs (the suite pins it).
        #
        # `_clawai_route_is_ours` is still asked, for its FOREIGN arms: a
        # stamped entry the owner has since re-aimed is not ours to take,
        # whatever the stamp says — and it is re-aimed whether or not they put a
        # credential of their own on it. The address has to still be one of
        # OURS, because this is the one place in the file that destroys
        # configuration.
        #
        # Residual, and unchanged either way by this rule: a FOREIGN credential
        # sitting on our own CURRENT proxy address still reads as ours, so such
        # an entry is still overwritten and, here, deleted. Narrowing that is a
        # behaviour change beyond this card.
        if (
            _speech.get(CLAWBOX_SPEECH_MANAGED_KEY) is True
            and isinstance(_speech_base_url, str)
            and _speech_base_url.strip()
            and _clawai_route_is_ours(
                _speech_base_url,
                _speech.get("apiKey"),
                True,
                _clawai_proxy_base_url,
            )
        ):
            del _tts_providers["openai"]
            if _clawai_speech_locked:
                # Withdrawn for the lock: the config on disk still speaks
                # through it, and the pass below may find nothing more to move.
                _clawbox_lock_applied = True
            print(
                "  Removed the ClawBox AI cloud voice: %s"
                % (
                    "local-only AI is on, so this box speaks with its own voice only"
                    if _clawai_speech_locked
                    else "this box's plan no longer includes it"
                )
            )
            changed = True



# THE GATEWAY'S OWN VOICES UNDER THE LOCAL-ONLY AI LOCK (TASK-2501 PR-D).
#
# The arm above stands down and our stamped entry is withdrawn, but the gateway
# speaks a channel reply with `tts.provider` and falls through EVERY other
# configured speech provider (`resolveTtsProviderOrder`), so an owner's own
# ElevenLabs or OpenAI entry — or Microsoft's Edge switched on — would still be
# a cloud leg. Under the lock the box speaks with its own voice only:
#   - every speech provider that is not on the box is HELD: moved out of the
#     config into `data/.tts-local-only-held.json` (0600; it can carry the
#     owner's own key, like the other key files beside it), Microsoft's switch
#     turned off, and a cloud `provider` pointed at the on-box one;
#   - lifting the lock puts back exactly what was held, and the selection only
#     where it still names the voice the lock chose.
# The held file is written BEFORE the config moves. A box whose held file cannot
# be written (or read) still FAILS CLOSED, and still loses nothing: each cloud
# entry is held IN PLACE, renamed to `clawbox-held--<id>` under the same
# `providers` record — a key no speech plugin registers, so it is out of the
# gateway's chain, with every value kept for the next unlock — and the previous
# selection beside them as `clawbox-held--provider`. An owner's key is never
# lost to a lock, and no cloud voice speaks under it.
# "Local" is `isLocalProviderId` (src/lib/voice-output.ts), transcribed.
CLAWBOX_TTS_LOCAL_PROVIDER_ID = "tts-local-cli"
CLAWBOX_TTS_HELD_PREFIX = "clawbox-held--"
# The held file, removed only once the config it was restored into is written.
_clawbox_tts_held_to_remove = None
# Holding cloud voices aside sets `_clawbox_lock_applied` (defined beside the
# lock reader, and already set when the arm above withdrew our own voice): the
# config on disk still lets them speak, so it must not be started on if the
# write fails. Never reset here, or a withdrawal with nothing left to hold
# would start on the cloud config.


def _clawbox_tts_is_local(_id):
    import re as _re

    _id = str(_id).strip().lower()
    return _id == CLAWBOX_TTS_LOCAL_PROVIDER_ID or bool(
        _re.search(r"(?:^|[-_.])(local|cli|piper|kokoro)(?:$|[-_.])", _id)
    )


def _clawbox_tts_lock_pass():
    import os

    global changed
    _store_path = os.environ.get("CLAWBOX_DEVICE_STORE") or ""
    if not _store_path:
        return
    _held_path = os.path.join(os.path.dirname(_store_path), ".tts-local-only-held.json")
    _v2 = bool(globals().get("CLAWBOX_OPENCLAW_V2", False))
    _messages = cfg.get("messages") if isinstance(cfg.get("messages"), dict) else {}
    _homes = []
    if _v2 and isinstance(cfg.get("tts"), dict):
        _homes.append(("tts", cfg.get("tts")))
    if isinstance(_messages.get("tts"), dict):
        _homes.append(("messages.tts", _messages.get("tts")))
    _held_unreadable = False
    try:
        with open(_held_path) as _fh:
            _held = json.load(_fh)
    except FileNotFoundError:
        _held = None
    except Exception:
        # Never written over (it may hold an owner's key), never trusted.
        _held = None
        _held_unreadable = True
    _held_foreign = False
    if not (isinstance(_held, dict) and _held.get("version") == 1 and isinstance(_held.get("homes"), dict)):
        # A file there in a shape ClawBox did not write is left alone too,
        # never written over: the lock then holds in place.
        _held_foreign = _held is not None
        _held = None

    if globals().get("_clawai_speech_locked"):
        _next = _held if _held is not None else {"version": 1, "homes": {}}
        _moves = []
        for _name, _home in _homes:
            _providers = _home.get("providers")
            if not isinstance(_providers, dict):
                continue
            _record = _next["homes"].setdefault(_name, {"providers": {}})
            _locals = [_id for _id in _providers if _clawbox_tts_is_local(_id) and not str(_id).startswith(CLAWBOX_TTS_HELD_PREFIX)]
            for _id, _entry in list(_providers.items()):
                # Already held in place by an earlier locked start.
                if _clawbox_tts_is_local(_id) or str(_id).startswith(CLAWBOX_TTS_HELD_PREFIX):
                    continue
                if _id == "microsoft":
                    _cur = _entry.get("enabled") if isinstance(_entry, dict) else None
                    if _cur is not False:
                        _record.setdefault("microsoft", {"enabled": _cur} if isinstance(_entry, dict) and "enabled" in _entry else {})
                        _moves.append((_providers, _id, "off"))
                    continue
                _record["providers"][_id] = _entry
                _moves.append((_providers, _id, "hold"))
            _provider = _home.get("provider")
            if isinstance(_provider, str) and _provider.strip() and not _clawbox_tts_is_local(_provider) and _locals:
                _chosen = CLAWBOX_TTS_LOCAL_PROVIDER_ID if CLAWBOX_TTS_LOCAL_PROVIDER_ID in _locals else _locals[0]
                _record.setdefault("provider", _provider)
                # The voice the lock chose, so the unlock gives the owner's
                # selection back only over that one, never over a later pick.
                _record["selected"] = _chosen
                _moves.append((_home, _chosen, "select"))
        if not _moves:
            return
        _in_file = not (_held_unreadable or _held_foreign)
        if _in_file:
            try:
                _tmp = _held_path + ".tmp"
                _fd = os.open(_tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
                with os.fdopen(_fd, "w") as _fh:
                    json.dump(_next, _fh)
                    # On the disk before the config goes on without them, as the media rows are.
                    _fh.flush()
                    os.fsync(_fh.fileno())
                os.replace(_tmp, _held_path)
                _clawbox_sync_dir(os.path.dirname(_held_path))
            except OSError:
                _in_file = False
        for _target, _key, _how in _moves:
            if _how == "hold":
                if not _in_file:
                    _target.setdefault(CLAWBOX_TTS_HELD_PREFIX + _key, _target[_key])
                del _target[_key]
            elif _how == "off":
                _entry = _target.get(_key) if isinstance(_target.get(_key), dict) else {}
                if not _in_file:
                    _target.setdefault(CLAWBOX_TTS_HELD_PREFIX + _key, {"enabled": _entry["enabled"]} if "enabled" in _entry else {})
                _entry["enabled"] = False
                _target[_key] = _entry
            else:
                if not _in_file and isinstance(_target.get("providers"), dict):
                    _target["providers"].setdefault(CLAWBOX_TTS_HELD_PREFIX + "provider", {"provider": _target.get("provider"), "selected": _key})
                _target["provider"] = _key
        changed = True
        global _clawbox_lock_applied
        _clawbox_lock_applied = True
        if _in_file:
            print("  Local-only AI is on: the gateway speaks with this box's own voice only (cloud voices held aside)")
        else:
            print("  WARNING: local-only AI is on and the held speech providers file could not be "
                  + ("read" if _held_unreadable else "used (it is not one ClawBox wrote)" if _held_foreign else "written")
                  + "; the cloud voices are held in place in the gateway config instead (out of its speech chain, nothing lost)")
        return

    _clawbox_tts_restore_in_place(_homes)

    if _held is None:
        if _held_unreadable:
            print("  WARNING: the held speech providers could not be read; leaving them for the next start")
        elif os.path.exists(_held_path):
            print("  WARNING: the held speech providers file is not one ClawBox wrote; leaving it")
        return
    for _name, _record in _held["homes"].items():
        if not isinstance(_record, dict):
            continue
        if _name == "tts":
            _home = cfg.get("tts") if isinstance(cfg.get("tts"), dict) else None
            if _home is None and _v2:
                _home = {}
                cfg["tts"] = _home
        else:
            _home = _messages.get("tts") if isinstance(_messages.get("tts"), dict) else None
        if _home is None:
            continue
        _providers = _home.get("providers") if isinstance(_home.get("providers"), dict) else {}
        for _id, _entry in (_record.get("providers") or {}).items():
            if _id not in _providers:
                _providers[_id] = _entry
        _ms = _record.get("microsoft")
        if isinstance(_ms, dict) and isinstance(_providers.get("microsoft"), dict) and _providers["microsoft"].get("enabled") is False:
            if "enabled" in _ms:
                _providers["microsoft"]["enabled"] = _ms["enabled"]
            else:
                del _providers["microsoft"]["enabled"]
        _home["providers"] = _providers
        _clawbox_tts_restore_selection(_home, _record.get("provider"), _record.get("selected"))
    # Removed only after the config these entries went back into is written
    # (below, after the gateway config write): a failed write keeps them here.
    global _clawbox_tts_held_to_remove
    _clawbox_tts_held_to_remove = _held_path
    changed = True
    print("  Local-only AI is off: the speech providers it held aside are back")


def _clawbox_tts_restore_selection(_home, _prev, _selected):
    """The owner's selection back, only over the voice the lock chose: an owner
    who picked another voice while locked keeps it. A record from before the
    lock remembered its choice falls back to any voice on the box."""
    _now = _home.get("provider")
    if not (isinstance(_prev, str) and isinstance(_now, str)):
        return
    if (_now == _selected) if isinstance(_selected, str) else _clawbox_tts_is_local(_now):
        _home["provider"] = _prev


def _clawbox_tts_restore_in_place(_homes):
    """Unlocked: put back what a lock held IN PLACE (see the header above)."""
    global changed
    _restored = False
    for _name, _home in _homes:
        _providers = _home.get("providers")
        if not isinstance(_providers, dict):
            continue
        for _key in [k for k in list(_providers) if isinstance(k, str) and k.startswith(CLAWBOX_TTS_HELD_PREFIX)]:
            _id = _key[len(CLAWBOX_TTS_HELD_PREFIX):]
            _val = _providers.pop(_key)
            _restored = True
            if _id == "provider":
                if isinstance(_val, dict):
                    _clawbox_tts_restore_selection(_home, _val.get("provider"), _val.get("selected"))
            elif _id == "microsoft":
                _ms = _providers.get("microsoft")
                if isinstance(_val, dict) and isinstance(_ms, dict) and _ms.get("enabled") is False:
                    if "enabled" in _val:
                        _ms["enabled"] = _val["enabled"]
                    else:
                        del _ms["enabled"]
            elif _id and _id not in _providers:
                _providers[_id] = _val
    if _restored:
        changed = True
        print("  Local-only AI is off: the speech providers it held in place are back")


_clawbox_tts_lock_pass()

# --- memory index defaults ---
# The memory-search index lives in each agent's database
# (agents/<id>/agent/openclaw-agent.sqlite). On a customer box with ~10 GB agent
# databases it was 82 % of a 9.4 GB file — embedding cache, chunks and
# 3,072-dimension vectors, ~155 KB a chunk — growing ~710 KB a request, and at
# least 95 % of that growth was the index of SESSION TRANSCRIPTS:
# `memory.search.rememberAcrossConversations` defaults ON for a personal
# install and, on, adds `sessions` to the indexed sources, so `sources:
# ["memory"]` alone does not stop it (OpenClaw's memory-config reference says
# so). The box's defaults, written only where the key is ABSENT, so an owner who
# asked for transcript recall keeps it:
#   - rememberAcrossConversations: false, sources: ["memory"] — the index holds
#     MEMORY.md, USER.md and memory/*.md, not every conversation again;
#   - the ClawBox AI cloud embedder on text-embedding-3-small (1,536
#     dimensions) instead of text-embedding-3-large (3,072): ONCE, and only the
#     value the box itself wrote (the ClawBox AI token is the key) — see
#     OPENCLAW_CLOUD_EMBEDDING_MODEL in src/lib/clawai-cloud-embeddings.ts.
# OpenClaw has no index size cap to set (2026.10.6, like 2026.10.3, has no memory.search cap key).
#
# Any of these changes the index's IDENTITY, and OpenClaw then pauses vector
# search rather than re-embedding everything — there is no storm to fear from
# the change itself, but there is a dead vector search until a rebuild. So a
# change that lands asks for exactly one, recorded in CLAWBOX_MEMORY_REBUILD_RECORD
# and run after the gateway starts (`memory reset` + `memory index --force`):
# the old rows — 3,072-d vectors, transcript chunks, their embedding cache — are
# dropped by the reset, only the memory files are embedded again, and the pages
# they leave are compacted at the next gateway start.
_memory_index_changes = []
_memory_rebuild_record = os.environ.get("CLAWBOX_MEMORY_REBUILD_RECORD") or ""


def _memory_rebuild_state():
    if not _memory_rebuild_record:
        return {}
    try:
        with open(_memory_rebuild_record, "r", encoding="utf-8") as _fh:
            _state = json.load(_fh)
        return _state if isinstance(_state, dict) else {}
    except FileNotFoundError:
        return {}
    except Exception:
        # Unreadable: claim the one-shot model move has happened, so a record
        # this pass cannot read never repeats it.
        return {"modelMigrated": True}


def _record_memory_rebuild(changes, note=None, extra=None):
    """Ask for the rebuild — only once the config these changes are in landed."""
    if not changes or not _memory_rebuild_record:
        return False
    _state = _memory_rebuild_state()
    _state.update({
        "pending": True,
        "reasons": sorted(set(list(_state.get("reasons") or []) + list(changes)) if _state.get("pending") else sorted(set(changes))),
        "requestedAt": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
        "attempts": 0,
    })
    _state.pop("resetAt", None)
    _state.pop("doneAt", None)
    _state.pop("lastError", None)
    if "model" in changes:
        _state["modelMigrated"] = True
    _state.update(extra or {})
    _tmp = _memory_rebuild_record + ".tmp"
    try:
        os.makedirs(os.path.dirname(_memory_rebuild_record), exist_ok=True)
        with open(_tmp, "w", encoding="utf-8") as _fh:
            json.dump(_state, _fh, indent=2, sort_keys=True)
        os.replace(_tmp, _memory_rebuild_record)
        print(note or "  Memory index: settings changed (%s); one rebuild runs after the gateway starts" % ", ".join(sorted(set(changes))))
        return True
    except Exception as exc:
        print("  WARN: could not record the memory index rebuild (%s: %s)" % (type(exc).__name__, exc), file=sys.stderr)
        return False


# --- a memory index built keyword-only ---
# The first-boot rebuild above runs before the box has set any embedder (the
# ClawBox AI cloud is wired by the web server minutes later, the on-device one
# only once it is installed), and for an unset provider the core's documented
# creation-time fallback indexes TEXT ONLY: `memory_index_meta` says model
# `fts-only`, provider `none`, and no vector table exists. Once `memory.search`
# names an embedder the core pauses vector search over that index and
# re-embeds nothing by itself, so the agent's memory search matched words only
# until somebody forced a rebuild — on a box whose Memory Shard was never
# switched on, nobody did (a lab board, for nine hours). A box swapped to Hermes
# and back comes up on the same index: nothing rebuilds it while Hermes runs.
#
# So: an index built keyword-only, under a config that names an embedder now,
# asks for the same one rebuild (`keyword_only`, no reset: there are no
# vectors to drop). ONCE per embedder setting — `keywordOnlyFor` remembers the
# setting it was asked for — so a provider that falls back instead of failing
# (`local`) costs one rebuild, not one at every gateway start.
#
# Read from the agent databases directly, READ-ONLY, through the helper the
# post-start rebuild reads them with (scripts/openclaw-db-maintenance.py, the
# same agent inventory, `agents.entries.<id>.agentDir` included): the core's own
# reading (`openclaw memory status`) boots the whole CLI, 8-10 s on a Jetson,
# and has no place inside a pre-start that runs before the gateway. The row is
# the one the pinned core writes; a core without it, or a helper that cannot be
# loaded, reads as "not keyword-only", which asks for nothing.
#
# THE KEY IS PART OF THE SETTING. A rebuild against a key the endpoint refuses
# fails its attempts and stops; correcting the key changes neither provider,
# model nor endpoint, so `keywordOnlyFor` alone would never ask again. The key
# is compared through a salted digest in its own 0600 file beside the record —
# never in the record, which is plain JSON other tools read.
_NO_EMBEDDER = ("", "auto", "none")


def _embedder_setting(search):
    """`provider/model` and a digest of where it embeds, or None when no embedder is named."""
    import hashlib
    if not isinstance(search, dict):
        return None
    _provider = search.get("provider")
    if not isinstance(_provider, str) or _provider.strip().lower() in _NO_EMBEDDER:
        return None
    _model = search.get("model") if isinstance(search.get("model"), str) else ""
    _remote = search.get("remote") if isinstance(search.get("remote"), dict) else {}
    _base = _remote.get("baseUrl") if isinstance(_remote.get("baseUrl"), str) else ""
    _label = "%s/%s" % (_provider.strip(), _model.strip() or "its default model")
    _key = hashlib.sha256(json.dumps([_provider.strip(), _model.strip(), _base.strip()]).encode("utf-8")).hexdigest()[:16]
    return _label, _key, _remote.get("apiKey")


def _agent_index_keyword_only():
    """Does any agent's memory index say it was built with no embeddings?"""
    _helper = os.environ.get("CLAWBOX_DB_MAINTENANCE_PY") or ""
    if not _helper:
        return False
    try:
        import importlib.util
        _spec = importlib.util.spec_from_file_location("clawbox_db_maintenance", _helper)
        _dbm = importlib.util.module_from_spec(_spec)
        # No __pycache__ left in the checkout: it runs as a script everywhere else.
        _bytecode = sys.dont_write_bytecode
        sys.dont_write_bytecode = True
        try:
            _spec.loader.exec_module(_dbm)
        finally:
            sys.dont_write_bytecode = _bytecode
        _state_dir = os.environ.get("OPENCLAW_STATE_DIR") or os.path.dirname(cfg_path)
        return bool(_dbm.keyword_only_agent_dbs(_state_dir, cfg_path))
    except Exception as exc:
        print("  WARN: could not read how the memory index was built (%s: %s)" % (type(exc).__name__, exc), file=sys.stderr)
        return False


def _credential_file():
    return os.path.join(os.path.dirname(_memory_rebuild_record), "openclaw-memory-rebuild.credential")


def _credential_digest(api_key, salt):
    import hashlib
    return hashlib.sha256((salt + json.dumps(api_key, sort_keys=True)).encode("utf-8")).hexdigest()


def _credential_unchanged(api_key):
    """Is this the key the last keyword-only rebuild was asked for under? No record of one reads as changed."""
    try:
        with open(_credential_file(), "r", encoding="utf-8") as _fh:
            _kept = json.load(_fh)
        return isinstance(_kept, dict) and _kept.get("digest") == _credential_digest(api_key, str(_kept.get("salt") or ""))
    except Exception:
        return False


def _remember_credential(api_key):
    _path = _credential_file()
    _salt = secrets.token_hex(16)
    _tmp = _path + ".tmp"
    try:
        _fd = os.open(_tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
        with os.fdopen(_fd, "w", encoding="utf-8") as _fh:
            json.dump({"salt": _salt, "digest": _credential_digest(api_key, _salt)}, _fh)
        os.chmod(_tmp, 0o600)
        os.replace(_tmp, _path)
    except Exception as exc:
        print("  WARN: could not record which key the memory index rebuild was asked for under (%s: %s)" % (type(exc).__name__, exc), file=sys.stderr)


_keyword_only_rebuild = None


def _record_keyword_only_rebuild():
    if not _keyword_only_rebuild:
        return
    _label, _key, _api_key = _keyword_only_rebuild
    if _record_memory_rebuild(
        ["keyword_only"],
        note="  Memory index: built keyword-only (no embeddings); %s is set now, so one rebuild runs after the gateway starts" % _label,
        extra={"keywordOnlyFor": _key},
    ):
        _remember_credential(_api_key)


# Read through globals() like the other migrations here, so a suite that runs a
# neighbouring block verbatim without the flag gets a no-op, not a NameError.
if bool(globals().get("CLAWBOX_OPENCLAW_2026_10", False)):
    _memory_block = cfg.get("memory")
    if _memory_block is None:
        _memory_block = {}
        cfg["memory"] = _memory_block
    _memory_search = _memory_block.get("search") if isinstance(_memory_block, dict) else None
    if isinstance(_memory_block, dict) and _memory_search is None:
        _memory_search = {}
        _memory_block["search"] = _memory_search
    if isinstance(_memory_search, dict):
        if "rememberAcrossConversations" not in _memory_search:
            _memory_search["rememberAcrossConversations"] = False
            _memory_index_changes.append("rememberAcrossConversations")
        if "sources" not in _memory_search:
            _memory_search["sources"] = ["memory"]
            _memory_index_changes.append("sources")
        _memory_remote = _memory_search.get("remote")
        _memory_key = _memory_remote.get("apiKey") if isinstance(_memory_remote, dict) else None
        if (
            _memory_search.get("model") == "text-embedding-3-large"
            and _memory_search.get("provider") == "openai-compatible"
            and isinstance(_memory_key, str)
            and _memory_key.startswith("claw_")
            and not _memory_rebuild_state().get("modelMigrated")
        ):
            _memory_search["model"] = "text-embedding-3-small"
            _memory_index_changes.append("model")
        _setting = _embedder_setting(_memory_search)
        if (
            _setting
            and (
                _memory_rebuild_state().get("keywordOnlyFor") != _setting[1]
                or not _credential_unchanged(_setting[2])
            )
            and _agent_index_keyword_only()
        ):
            _keyword_only_rebuild = _setting
    if _memory_index_changes:
        changed = True
# --- end memory index defaults ---

# The on-device model's six tools, by config (OpenClaw 2026.11.5+).
#
# clawbox-local-lean narrows a turn on the llamacpp model to six tools with the
# `before_prompt_build` hook's `toolsAllow`. Up to 2026.11.3 that took the other
# tools off the turn. 2026.11.5 keeps every tool of the agent's catalog active,
# narrows only which ones may be called, and sizes the turn (its pre-prompt
# context check and the compaction budget) from that whole catalog. With Tool
# Search off, as the ~2B model needs it (below), that is ~84k estimated tokens
# against Gemma's 32768-token window: every turn on the on-device model ended
# "Context overflow: the system prompt, injected context, or tool definitions
# exceed the model's context window" before the model was asked (measured on a
# lab board, 68-local-ai-chat). HARNESS FIRST: the core's own per-provider tool
# policy, `tools.byProvider.<provider>.allow`, applies when the tools are built,
# before anything is sized; with it the same turn is a ~1.4k-token prompt and
# answers. It narrows only the llamacpp provider's turns, so it does not follow
# the primary. ClawBox writes exactly {"allow": [the six]} where the provider has
# no entry and removes only that exact value (on an older core, which narrows
# through the hook alone); an owner's own entry is never touched. Keep the list
# in step with LEAN_TOOLS in scripts/openclaw-plugins/clawbox-local-lean/local-lean.mjs.
# The Coding Agent's tools joined the six (TASK-3583).
#
# Which entry is ours (TASK-3660): exactly {"allow": X}, where X is the list
# ClawBox recorded in CLAWBOX_LOCAL_LEAN_TOOLS_RECORD when it wrote the entry or
# last saw it as its own, or one of the lists it wrote before that record
# existed (_LOCAL_LEAN_TOOLS_BEFORE; the nine-tool one ran on lab boards only).
# Ours is replaced by the current list on this core and removed on an older one.
# FROZEN: never add a list to _LOCAL_LEAN_TOOLS_BEFORE. A list written after
# the record existed is ours only through the record, never by equality.
_LOCAL_LEAN_TOOLS = ["read", "write", "clawbox__webapp_create", "web_fetch", "web_search", "clawbox__browser_open", "clawbox__coding_agent_run", "clawbox__coding_agent_status"]
_LOCAL_LEAN_TOOLS_BEFORE = [
    ["read", "write", "clawbox__webapp_create", "web_fetch", "web_search", "clawbox__browser_open"],
    ["read", "write", "clawbox__webapp_create", "web_fetch", "web_search", "clawbox__browser_open", "clawbox__code_project_init", "clawbox__coding_agent_run", "clawbox__coding_agent_status"],
    ["read", "write", "clawbox__webapp_create", "web_fetch", "web_search", "clawbox__browser_open", "clawbox__coding_agent_run", "clawbox__coding_agent_status"],
]
_lt_record = os.environ.get("CLAWBOX_LOCAL_LEAN_TOOLS_RECORD") or ""
try:
    with open(_lt_record, "r", encoding="utf-8") as _fh:
        _lt_recorded = json.load(_fh).get("allow")
except Exception:
    _lt_recorded = None
# Set when this pass writes the entry: it is recorded once the config landed.
_lt_written = False


def _record_local_lean_tools():
    if not _lt_record or _lt_recorded == _LOCAL_LEAN_TOOLS:
        return
    try:
        os.makedirs(os.path.dirname(_lt_record), exist_ok=True)
        _lt_tmp = "%s.%d.tmp" % (_lt_record, os.getpid())
        try:
            with open(_lt_tmp, "w", encoding="utf-8") as _fh:
                json.dump({"allow": _LOCAL_LEAN_TOOLS}, _fh)
            os.replace(_lt_tmp, _lt_record)
        finally:
            if os.path.exists(_lt_tmp):
                os.unlink(_lt_tmp)
    except Exception as exc:
        print("  WARN: could not record the on-device model's tool list (%s: %s)" % (type(exc).__name__, exc), file=sys.stderr)


_lt_tools = cfg.get("tools")
_lt_by = _lt_tools.get("byProvider") if isinstance(_lt_tools, dict) else None
_lt_value = _lt_by.get("llamacpp") if isinstance(_lt_by, dict) else None
_lt_ours = (
    isinstance(_lt_value, dict)
    and list(_lt_value.keys()) == ["allow"]
    and (_lt_value["allow"] in _LOCAL_LEAN_TOOLS_BEFORE or (isinstance(_lt_recorded, list) and _lt_value["allow"] == _lt_recorded))
)
if bool(globals().get("CLAWBOX_OPENCLAW_2026_11_5", False)):
    if (
        (_lt_tools is None or isinstance(_lt_tools, dict))
        and (_lt_by is None or (isinstance(_lt_by, dict) and ("llamacpp" not in _lt_by or (_lt_ours and _lt_value["allow"] != _LOCAL_LEAN_TOOLS))))
    ):
        if _lt_tools is None:
            _lt_tools = {}
            cfg["tools"] = _lt_tools
        if _lt_by is None:
            _lt_by = {}
            _lt_tools["byProvider"] = _lt_by
        _lt_by["llamacpp"] = {"allow": list(_LOCAL_LEAN_TOOLS)}
        changed = True
        _lt_written = True
        print("  Narrowed the on-device model's tools to its own by config (tools.byProvider.llamacpp): OpenClaw 2026.11.5 sizes a turn from every active tool")
    elif _lt_ours:
        # Ours and already the current list: nothing has to land first.
        _record_local_lean_tools()
elif _lt_ours:
    del _lt_by["llamacpp"]
    if not _lt_by:
        del _lt_tools["byProvider"]
    changed = True
    print("  Removed the on-device model's config tool list: this core narrows its turns through the lean hook alone")

# Reconciliation: OpenClaw's Tool Search vs a primary on the on-device model.
#
# Off while the primary is `llamacpp/*`, OpenClaw's default otherwise — the
# rule src/lib/local-tool-search.ts applies when a route moves the primary,
# applied here on every boot for a box that was already on the local model
# before this shipped and for the migrations above, which move the primary
# themselves. The ~2B on-device model cannot drive tool_search/tool_call (it
# sent tool_call with no id and claimed success), and the core's switch is
# global, so it follows the primary. ClawBox writes {"enabled": false} and
# removes only that exact value: an owner's own setting is never touched.
# After every migration that moves the primary, so it sees the one they left
# (only the DeepSeek V4 row defaults below follow, and they never move it).
_LOCAL_TOOL_SEARCH_OFF = {"enabled": False}
_ts_agents = cfg.get("agents") if isinstance(cfg.get("agents"), dict) else {}
_ts_defaults = _ts_agents.get("defaults") if isinstance(_ts_agents.get("defaults"), dict) else {}
_ts_model = _ts_defaults.get("model")
_ts_primary = _ts_model if isinstance(_ts_model, str) else (
    _ts_model.get("primary") if isinstance(_ts_model, dict) else None
)
_ts_on_device = isinstance(_ts_primary, str) and _ts_primary.strip().startswith("llamacpp/")
_ts_tools = cfg.get("tools")
_ts_value = _ts_tools.get("toolSearch") if isinstance(_ts_tools, dict) else None
_ts_ours = (
    isinstance(_ts_value, dict)
    and list(_ts_value.keys()) == ["enabled"]
    and _ts_value["enabled"] is False
)
if _ts_on_device and (_ts_tools is None or (isinstance(_ts_tools, dict) and "toolSearch" not in _ts_tools)):
    # 2026.10+ only: a key an older core's strict schema could refuse.
    if bool(globals().get("CLAWBOX_OPENCLAW_2026_10", False)):
        if _ts_tools is None:
            _ts_tools = {}
            cfg["tools"] = _ts_tools
        _ts_tools["toolSearch"] = dict(_LOCAL_TOOL_SEARCH_OFF)
        changed = True
        print("  Turned OpenClaw's Tool Search off: the primary is the on-device model, which needs its few tools as direct schemas")
elif not _ts_on_device and _ts_ours:
    del _ts_tools["toolSearch"]
    changed = True
    print("  Restored OpenClaw's Tool Search default: the primary is no longer the on-device model")

if isinstance(ds_models, list):
    target_efforts = ["off", "high", "xhigh"]
    for model in ds_models:
        if not isinstance(model, dict):
            continue
        if model.get("id") != "deepseek-v4-flash":
            continue
        compat = model.setdefault("compat", {}) if isinstance(model.get("compat"), dict) or "compat" not in model else None
        if compat is None:
            # `compat` exists but isn't a dict — replace it; the gateway
            # only reads it as an object and a stray scalar would crash.
            compat = {}
            model["compat"] = compat
        if compat.get("supportedReasoningEfforts") != target_efforts:
            compat["supportedReasoningEfforts"] = target_efforts
            changed = True
        if compat.get("supportsReasoningEffort") is not True:
            compat["supportsReasoningEffort"] = True
            changed = True

        # Context/output/modality backfill. A configured provider entry
        # overrides OpenClaw's bundled catalog outright, so a model that
        # omits contextWindow does not inherit V4's real 1M window — it
        # silently resolves to the generic 200,000 default. Boxes shipped
        # before this fix are in one of three states: absent, an old
        # explicit 128000, or the 200000 fallback written back by a
        # previous run. All three are wrong and all three are corrected.
        #
        # Only those three values are touched. A number we did not ship
        # is left alone: someone capped it deliberately (a small-RAM box,
        # a cost experiment) and stamping over that would be the migration
        # picking a fight with its operator. Same reason input is only
        # written when absent or empty.
        if model.get("contextWindow") in (None, 128000, 131072, 200000):
            model["contextWindow"] = 1000000
            changed = True
        # contextTokens: the ACTIVE-input cap, OpenClaw's own key for it
        # (models.providers.*.models[].contextTokens, explicit wins over the
        # catalog). Its compaction threshold is the active window minus the
        # built-in reserve, so with only the native 1M window a long session
        # was never trimmed early: input per request grew from 0.7M to 1.4M
        # tokens with session age on a box measured for this. 131,072 makes
        # it compact near 128K. The native window above stays 1M: the cap
        # limits what OpenClaw sends, it does not misdescribe the model.
        # Written only when absent — a cap someone set is theirs, larger or
        # smaller. Mirrors CLAWBOX_AI_CONTEXT_TOKENS in
        # src/app/setup-api/ai-models/configure/route.ts.
        # 2026.10+ only (CLAWBOX_OPENCLAW_2026_10): not a key to hand an older core.
        if bool(globals().get("CLAWBOX_OPENCLAW_2026_10", False)) and model.get("contextTokens") is None:
            model["contextTokens"] = 131072
            changed = True
        # maxTokens: filled in when absent, and corrected when it holds a
        # number this migration itself put there. 384000 shipped first and is
        # 9,216 short of the ceiling the upstream enforces (393216 = 384*1024,
        # measured against the live proxy), so a box carrying it is carrying
        # our rounding, not its owner's decision. Any other value is left
        # alone — a box told to cap output at 8K meant it.
        if model.get("maxTokens") in (None, 384000):
            model["maxTokens"] = 393216
            changed = True
        # Text when absent: whether Flash also takes pictures is the vision
        # check's to say (the ONE-model block above), never assumed here.
        if not isinstance(model.get("input"), list) or not model.get("input"):
            model["input"] = ["text"]
            changed = True

if changed:
    # Atomic write so a crash mid-rewrite can't leave a half-written
    # file where the gateway would refuse to boot.
    #
    # WARN and carry on, never raise. This heredoc is invoked bare, and the
    # script runs under `set -euo pipefail` as the gateway unit's
    # ExecStartPre= with no `-` prefix (config/clawbox-gateway.service) -- so
    # an exception here fails the unit, and Restart=always then spends
    # StartLimitBurst: no gateway and no chat, on every boot. An unwritable
    # ~/.openclaw or a full disk must cost this boot its config migration, not
    # the box its gateway; the gateway starts on the config already on disk,
    # which is the state it was in a moment ago. Same call as the deepseek
    # plugin patch and the MCP registration further down, both already guarded
    # this way. TASK-657.
    #
    # `mkstemp` is INSIDE the guard, and that is the half that was missing: it
    # is the call that raises PermissionError on a directory this uid cannot
    # write and OSError on ENOSPC, and it sat outside the `try` that existed
    # to contain exactly those.
    tmp_path = None
    # Whether the config itself landed: the bookkeeping after it is inside the
    # same `try`, and its failure is not a failed config write.
    cfg_written = False
    try:
        tmp_fd, tmp_path = tempfile.mkstemp(dir=os.path.dirname(cfg_path), prefix=".openclaw.", suffix=".tmp")
        with os.fdopen(tmp_fd, "w") as f:
            json.dump(cfg, f, indent=2)
            if globals().get("_clawbox_media_held_to_remove") or globals().get("_clawbox_tts_held_to_remove"):
                f.flush()
                os.fsync(f.fileno())
        os.replace(tmp_path, cfg_path)
        cfg_written = True
        print("  Updated gateway config")
        # Read through globals(): the block is also run on its own (tests).
        if globals().get("_clawbox_tts_held_to_remove"):
            try:
                # Not before the config that has them back is on the disk itself.
                _clawbox_sync_dir(os.path.dirname(cfg_path))
                os.unlink(globals()["_clawbox_tts_held_to_remove"])
            except OSError:
                pass
        if globals().get("_clawbox_audio_mark_to_remove"):
            try:
                os.unlink(globals()["_clawbox_audio_mark_to_remove"])
            except OSError:
                pass
        if globals().get("_clawbox_media_held_to_remove"):
            try:
                # As above.
                _clawbox_sync_dir(os.path.dirname(cfg_path))
                os.unlink(globals()["_clawbox_media_held_to_remove"])
            except OSError:
                pass
        if globals().get("_lt_written"):
            _record_local_lean_tools()
        _record_memory_rebuild(_memory_index_changes)
        _record_keyword_only_rebuild()
    except Exception as exc:
        if tmp_path is not None and not cfg_written:
            try:
                os.unlink(tmp_path)
            except Exception:
                pass
        if cfg_written:
            # The config is on disk, lock and all; only the rebuild bookkeeping
            # after it failed. That never stops a start.
            print(
                "  WARN: the gateway config was written but its follow-up bookkeeping failed (%s: %s)"
                % (type(exc).__name__, exc),
                file=sys.stderr,
            )
        elif globals().get("_clawbox_lock_applied"):
            # The one exception to "carry on" above: under the local-only AI
            # lock (TASK-2501) this start took a cloud leg out (a voice, a
            # transcription row, audio auto-detection) and the config on disk
            # still has it, so starting on it would break the lock. Failing closed
            # costs the gateway its start: systemd retries until its start
            # limit, and past it the gateway stays down until a start can
            # write the config (a restart once there is room, or the next
            # boot). Under the lock that is the chosen trade: no chat rather
            # than a cloud voice.
            print(
                "  ERROR: local-only AI is on and the gateway config that keeps its cloud legs out could not be written (%s: %s); the gateway is not started on the old config"
                % (type(exc).__name__, exc),
                file=sys.stderr,
            )
            sys.exit(1)
        else:
            print(
                "  WARN: could not write the gateway config (%s: %s); the gateway starts on the config already on disk"
                % (type(exc).__name__, exc),
                file=sys.stderr,
            )
else:
    print("  Gateway config already correct, skipping write")
    # It changes nothing in the config, so it needs no write to land first.
    _record_keyword_only_rebuild()
PY

"${CLAWBOX_STEP:-:}" "legacy auth sweep"
# OpenClaw 2 refuses to start while any legacy auth-profiles.json remains,
# even when the credentials were already copied into SQLite. Provider setup
# normally runs doctor before restarting, but an interrupted configure or a
# late writer from an older x64 install can recreate the file after that pass.
# Repair only when the sentinel file exists, so normal boots pay no CLI cost.
if [ "$CLAWBOX_OPENCLAW_V2" = "1" ]; then
  LEGACY_AUTH_PROFILE="$(find "$(dirname "$OPENCLAW_CONFIG")/agents" -mindepth 3 -maxdepth 3 -name auth-profiles.json -type f -print -quit 2>/dev/null || true)"
  if [ -n "$LEGACY_AUTH_PROFILE" ]; then
    echo "  Migrating legacy auth profiles into OpenClaw 2 SQLite state..."
    # Doctor exits non-zero over a legacy exec-approvals file having done
    # nothing at all — measured against 2026.8.1, 2026-09-06, and the reason
    # the block at the top of this script clears one first. That is not a
    # failed auth-profile migration, and failing this ExecStartPre over it is
    # STRICTLY WORSE than letting the gateway start and refuse: exit 78 is
    # covered by RestartPreventExitStatus (config/clawbox-gateway.service), a
    # failed pre-start is not, so it burns StartLimitBurst=20 and leaves the
    # box with no gateway and no way back without a console.
    _authdoc_rc=0
    _authdoc_out="$(timeout 180 "$OPENCLAW_BIN" doctor --fix --non-interactive </dev/null 2>&1)" || _authdoc_rc=$?
    printf '%s\n' "$_authdoc_out"
    # A here-string, not `printf | grep -q`: printf still writing the lines
    # after the match when grep exits is SIGPIPE, a false "not blocked" under
    # pipefail, and that fails this boot in the elif below.
    if grep -q 'Legacy exec approvals exist at' <<<"$_authdoc_out"; then
      echo "  WARN: openclaw doctor is blocked by a legacy exec approvals file, so the auth profiles were NOT migrated; starting the gateway anyway rather than failing this boot" >&2
    elif [ "$_authdoc_rc" -ne 0 ]; then
      echo "  ERROR: OpenClaw 2 auth-profile migration failed" >&2
      exit 1
    elif find "$(dirname "$OPENCLAW_CONFIG")/agents" -mindepth 3 -maxdepth 3 -name auth-profiles.json -type f -print -quit 2>/dev/null | grep -q .; then
      echo "  ERROR: OpenClaw doctor left a legacy auth-profiles.json in place" >&2
      exit 1
    fi
  fi
fi

"${CLAWBOX_STEP:-:}" "provider plugin payload and local AI auth"

# ── Where the DeepSeek provider plugin's payload lives (TASK-1302) ──────────
#
# Two registries, two places — measured with the 2026.9.4 CLI against a scratch
# state directory: a ClawHub install writes <home>/extensions/deepseek/, an npm
# one <home>/npm/projects/<package>-<hash>[__openclaw-generation__g-<gen>]/
# node_modules/@openclaw/deepseek-provider/ (flat under <home>/npm/node_modules/
# on older cores, as the codex block records). The install block further down
# falls back to npm when ClawHub has no build of the core's release, so the
# xhigh patch below and that block's "already installed?" guard both look in
# both. A guard that looked only at the first read an npm payload as missing on
# every boot, and the reinstall it then ran refuses ("plugin already exists")
# and boots WITHOUT the plugin it had just installed.

# Every deepseek plugin manifest under <home>, one per line; nothing when none.
clawbox_deepseek_plugin_manifests() {
  local manifest
  for manifest in "$1/extensions/deepseek/openclaw.plugin.json" \
    "$1"/npm/node_modules/@openclaw/deepseek-provider/openclaw.plugin.json \
    "$1"/npm/projects/*/node_modules/@openclaw/deepseek-provider/openclaw.plugin.json; do
    if [ -f "$manifest" ]; then printf '%s\n' "$manifest"; fi
  done
}

# Succeeds when <home> holds a payload the running core can load. The ClawHub
# one keeps the rule it always had — present is present. An npm one counts only
# when it is the core's own release ($CLAWBOX_OPENCLAW_EFFECTIVE, or a republish
# of it; any at all when that is unknown): npm payloads are keyed to the core
# generation, so one an older core left behind is on disk yet unreachable
# (TASK-602), and treating it as installed would skip the one install that
# brings the plugin back. `deepseekPluginOnDisk` in
# src/lib/openclaw-deepseek-plugin.ts is the configure route's twin.
clawbox_deepseek_plugin_on_disk() {
  local manifest version
  [ ! -f "$1/extensions/deepseek/openclaw.plugin.json" ] || return 0
  for manifest in "$1"/npm/node_modules/@openclaw/deepseek-provider/openclaw.plugin.json \
    "$1"/npm/projects/*/node_modules/@openclaw/deepseek-provider/openclaw.plugin.json; do
    [ -f "$manifest" ] || continue
    [ -n "${CLAWBOX_OPENCLAW_EFFECTIVE:-}" ] || return 0
    version="$(python3 -c 'import json, sys; v = json.load(open(sys.argv[1])).get("version"); print(v if isinstance(v, str) else "")' \
      "${manifest%/openclaw.plugin.json}/package.json" 2>/dev/null || true)"
    case "$version" in
      "$CLAWBOX_OPENCLAW_EFFECTIVE"|"$CLAWBOX_OPENCLAW_EFFECTIVE"-*|"$CLAWBOX_OPENCLAW_EFFECTIVE"+*) return 0 ;;
    esac
  done
  return 1
}

# Patch the installed openclaw deepseek plugin JSON to declare that the
# DeepSeek V4 Flash model ClawBox AI serves accepts `off` and `xhigh`
# reasoning efforts. The shipped plugin
# only sets `supportsReasoningEffort: true`, but `catalogSupportsXHigh()`
# in openclaw's thinking.ts reads the optional `supportedReasoningEfforts`
# array — without it, sessions.patch rejects `xhigh` for deepseek-v4-flash
# and the chat popup's effort picker errors with "use off|minimal|low|
# medium|high". The provider-stream-shared translation layer already maps
# OpenClaw `xhigh` → DeepSeek's upstream `reasoning_effort: "max"`, so the
# only thing missing was the catalog declaration.
#
# Re-running on every gateway start is necessary because `npm install -g
# openclaw@latest` overwrites this file and the patch needs to survive
# system updates. Idempotent: skips the rewrite if the field already
# matches the target.
DEEPSEEK_PLUGIN_JSONS="$(dirname "$OPENCLAW_BIN")/../lib/node_modules/openclaw/dist/extensions/deepseek/openclaw.plugin.json"
if [ ! -f "$DEEPSEEK_PLUGIN_JSONS" ]; then
  # OpenClaw 2 unbundled the provider: the manifest lives with the installed
  # plugin, not in the core dist. Same patch, same idempotence — without this
  # the xhigh declaration silently stopped landing and the effort picker
  # refused xhigh for deepseek on every 2026.8 box. From either registry
  # (TASK-1302): the npm 2026.9.4 manifest declares no efforts either, and the
  # core's payload verification checks the package's files are there, not what
  # they say, so a patched npm payload still loads (measured on 2026.9.4).
  DEEPSEEK_PLUGIN_JSONS="$(clawbox_deepseek_plugin_manifests "$(dirname "$OPENCLAW_CONFIG")")"
fi
while IFS= read -r DEEPSEEK_PLUGIN_JSON; do
  [ -f "$DEEPSEEK_PLUGIN_JSON" ] || continue
  # Guarded, like the guide seeding further down and for the same reason: this
  # is a bare top-level command in a script under `set -e`, its write `raise`s
  # on failure, and a read-only rootfs or a full disk would turn a cosmetic
  # "declare xhigh reasoning effort" patch into a box with no gateway.
  if ! python3 - "$DEEPSEEK_PLUGIN_JSON" <<'PY'
import json, os, sys, tempfile

path = sys.argv[1]
target = ["off", "high", "xhigh"]
try:
    with open(path) as f:
        cfg = json.load(f)
except (OSError, json.JSONDecodeError):
    sys.exit(0)

models = cfg.get("modelCatalog", {}).get("providers", {}).get("deepseek", {}).get("models", [])
changed = False
for model in models:
    if not isinstance(model, dict):
        continue
    if model.get("id") != "deepseek-v4-flash":
        continue
    compat = model.setdefault("compat", {})
    if compat.get("supportedReasoningEfforts") != target:
        compat["supportedReasoningEfforts"] = target
        changed = True

if changed:
    tmp_fd, tmp_path = tempfile.mkstemp(dir=os.path.dirname(path), prefix=".plugin.", suffix=".tmp")
    try:
        with os.fdopen(tmp_fd, "w") as f:
            json.dump(cfg, f, indent=2)
        os.replace(tmp_path, path)
    except Exception:
        try:
            os.unlink(tmp_path)
        except Exception:
            pass
        raise
    print("  Patched deepseek plugin JSON with xhigh reasoning effort")
else:
    print("  Deepseek plugin JSON already declares xhigh, skipping write")
PY
  then
    echo "  WARN: could not patch the deepseek plugin JSON with xhigh reasoning effort; the gateway starts without it" >&2
  fi
  # TASK-3433: the plugin's usage hook reads api.deepseek.com/user/balance with
  # whatever key provider `deepseek` holds and ignores its baseUrl, so on a
  # ClawBox AI box OpenClaw's Usage panel and `openclaw status --usage` showed
  # "DeepSeek — HTTP 401" and sent the claw_ device key to DeepSeek on every
  # read (measured on 2026.12.6; the hook is the same through
  # 2026.12.12-beta.1). A plugin of ours cannot own the usage hooks for
  # `deepseek` (the core refuses a second registration: "provider already
  # registered: deepseek") and no setting turns one provider's usage off, so
  # the hook is guarded where it lives: a provider pointed anywhere but
  # api.deepseek.com, or a claw_ key, answers `{ handled: true }`, which is no
  # row and no request (no key at all too: the core's generic fallback would
  # only look again where the plugin looked). A DeepSeek key on
  # api.deepseek.com keeps its balance row. The guard reads the live config on
  # every call, so a provider switch the gateway hot-applies is followed
  # without a restart. Like the patch above: idempotent, a hook in any other
  # form is left as shipped, and a failure warns instead of stopping the
  # gateway.
  if ! python3 - "$(dirname "$DEEPSEEK_PLUGIN_JSON")/dist/index.js" <<'PY'
import os, re, stat, sys, tempfile

path = sys.argv[1]
try:
    with open(path, encoding="utf-8") as f:
        src = f.read()
except OSError:
    sys.exit(0)  # not an OpenClaw 2 payload (a core-bundled plugin): nothing to guard

marker = "clawbox-usage-guard"
shipped = "resolveUsageAuth: (ctx) => resolveProviderUsageApiKeyAuth(ctx, [ctx.env.DEEPSEEK_API_KEY]),"
guarded = (
    "resolveUsageAuth: async (ctx) => { /* " + marker + " (ClawBox) */ "
    "const base = ctx.config?.models?.providers?.deepseek?.baseUrl; "
    r"if (typeof base === 'string' && base.trim() && !/^https:\/\/api\.deepseek\.com(?::443)?(?:[\/?#]|$)/i.test(base.trim())) return { handled: true }; "
    "const auth = await resolveProviderUsageApiKeyAuth(ctx, [ctx.env.DEEPSEEK_API_KEY]); "
    "return !auth || auth.token?.startsWith('claw_') ? { handled: true } : auth; },"
)
# The hook is one line: as shipped, or guarded by this block (an earlier
# guard is replaced by the current one, as the manifest patch above rewrites a
# value that differs from its target).
hooks = re.findall(r"resolveUsageAuth: [^\n]*", src)
if len(hooks) != 1 or (hooks[0] != shipped and marker not in hooks[0]):
    print("  NOTE: the DeepSeek plugin's usage hook is not in the form this guard knows; left as shipped", file=sys.stderr)
    sys.exit(0)
if hooks[0] == guarded:
    print("  DeepSeek usage hook already guarded, skipping write")
    sys.exit(0)

tmp_fd, tmp_path = tempfile.mkstemp(dir=os.path.dirname(path), prefix=".index.", suffix=".tmp")
try:
    with os.fdopen(tmp_fd, "w", encoding="utf-8") as f:
        f.write(src.replace(hooks[0], guarded))
    os.chmod(tmp_path, stat.S_IMODE(os.stat(path).st_mode))
    os.replace(tmp_path, path)
except Exception:
    try:
        os.unlink(tmp_path)
    except Exception:
        pass
    raise
print("  Guarded the DeepSeek usage hook: no DeepSeek balance read for a ClawBox AI provider")
PY
  then
    echo "  WARN: could not guard the DeepSeek plugin's usage hook; the gateway starts without it" >&2
  fi
done <<DEEPSEEK_PLUGIN_JSONS_EOF
$DEEPSEEK_PLUGIN_JSONS
DEEPSEEK_PLUGIN_JSONS_EOF

# Reconciliation, second half: the `llamacpp:default` / `ollama:default` AUTH
# PROFILES vs data/.local-ai-token (TASK-1196). The Python pass above re-points
# `models.providers.<provider>.apiKey`; setup also stores the same token as the
# provider's `<provider>:default` profile in core's credential store, and core
# tries that profile FIRST. Nothing re-pointed it, so an updated box whose store
# still held an older key opened every local-model turn with a 401 from the
# proxy and a failover to another profile. scripts/sync-local-ai-auth-profiles.js
# compares fingerprints read-only and re-saves only a stale profile, through the
# same `models auth paste-api-key` setup uses (token on stdin, never printed) —
# so a box already in sync pays one sqlite read and no CLI start. Here rather
# than inside the Python pass because it needs the config that pass wrote and
# the store the OpenClaw 2 legacy auth-profile migration above has settled.
# Never fatal: the script exits 0, and the ceiling covers two pastes with room
# to spare.
LOCAL_AI_AUTH_SYNC="$SCRIPT_DIR/sync-local-ai-auth-profiles.js"
if [ -f "$LOCAL_AI_AUTH_SYNC" ]; then
  _lai_node="$(clawbox_node_bin || true)"
  if [ -n "$_lai_node" ]; then
    CLAWBOX_ROOT="$CLAWBOX_ROOT" CLAWBOX_OPENCLAW_V2="$CLAWBOX_OPENCLAW_V2" \
      timeout -k 5 180 "$_lai_node" "$LOCAL_AI_AUTH_SYNC" "$(dirname "$OPENCLAW_CONFIG")" "$OPENCLAW_BIN" </dev/null \
      || echo "  WARN: the local-AI auth profile check did not finish; the gateway starts on the profiles as they are" >&2
  else
    echo "  NOTE: no node beside $OPENCLAW_BIN and none on PATH, so the local-AI auth profiles were not checked against data/.local-ai-token" >&2
  fi
fi

# One-time config migration for devices updating from OpenClaw <=2026.5.x:
# the ChatGPT-subscription provider id was renamed `openai-codex` -> `codex`
# in 2026.6.x, so a device configured on the old version still has
# `model.primary = openai-codex/<model>` stored — which 2026.6.x rejects with
# "Unknown model: openai-codex/..." until the user re-picks the model. Rewrite
# the stored primary to `codex/<model>` so the update self-heals (the auth side
# is covered by the ~/.codex synthesis below, which reads the legacy
# openai-codex:default profile).
#
# OpenClaw 2 ONLY, gated like its sibling above (`_clawbox_v2_codex`): on the
# pinned core BOTH `openai-codex/*` and `codex/*` are retired and the canonical
# reference is `openai/<id>`, which `doctor --fix` writes itself. Unguarded,
# this ran `config set ... codex/<id>` on every boot of a v2 box, the core
# refused it, and the WARN below steered the owner at a namespace that no
# longer exists.
if [ "$CLAWBOX_OPENCLAW_V2" != "1" ]; then
# TOTAL, like the reader in the background-job block below and the two
# assignments above: this is a BLOCKING ExecStartPre under `set -euo
# pipefail`, so an unhandled shape here is not a bad answer, it is NO
# GATEWAY. The `except` list catches what was foreseen — and a config whose
# bytes are not UTF-8 raises `UnicodeDecodeError`, a `ValueError` that is NOT
# a `json.JSONDecodeError`, so it escapes. The fallback is this site's own
# documented default, the one its except-branch already prints.
LEGACY_CODEX_PRIMARY="$(python3 - "$OPENCLAW_CONFIG" <<'PY'
import json, sys
try:
    cfg = json.load(open(sys.argv[1]))
except (OSError, json.JSONDecodeError):
    print(""); sys.exit(0)
primary = (((cfg.get("agents") or {}).get("defaults") or {}).get("model") or {}).get("primary") or ""
print(primary if isinstance(primary, str) and primary.lower().startswith("openai-codex/") else "")
PY
)" || LEGACY_CODEX_PRIMARY=""
if [ -n "$LEGACY_CODEX_PRIMARY" ]; then
  NEW_CODEX_PRIMARY="codex/${LEGACY_CODEX_PRIMARY#*/}"
  if "${OPENCLAW_RETRY:-/usr/bin/env}" "$OPENCLAW_BIN" config set agents.defaults.model.primary "$NEW_CODEX_PRIMARY" >/dev/null 2>&1; then
    echo "  Migrated primary model $LEGACY_CODEX_PRIMARY -> $NEW_CODEX_PRIMARY (openai-codex provider renamed to codex in OpenClaw 2026.6.x)"
  else
    echo "  WARN: failed to migrate $LEGACY_CODEX_PRIMARY -> $NEW_CODEX_PRIMARY; Codex chats may fail with 'Unknown model'"
  fi
fi
fi

# Ensure @openclaw/codex runtime plugin is installed if any agent uses
# the codex provider (`openai-codex` on OpenClaw <=2026.5.x, renamed to
# `codex` in 2026.6.x — we detect both). OpenClaw split the codex harness
# out of the core gateway into a separate npm package and only auto-
# installs it during `openclaw onboard --auth-choice codex…`.
# Our configure route writes openclaw.json directly (see the schema-
# drift note in src/app/setup-api/ai-models/configure/route.ts), so
# devices that pick a Codex model never trigger the install and the
# gateway logs `Requested agent harness "codex" is not registered` on
# every chat attempt. Detect the codex provider in config and install
# the plugin idempotently here — mirrors OpenClaw's own
# `modelSelectionShouldEnsureCodexPlugin` detection logic.
# Derive the plugin directory from $OPENCLAW_CONFIG instead of hard-
# coding `/home/clawbox/...` so the script works for non-default
# clawbox users / per-user installs. `dirname $OPENCLAW_CONFIG`
# resolves to `~/.openclaw`, the same root OpenClaw's own plugin
# installer writes under (`<openclaw-home>/npm/node_modules/...`).
OPENCLAW_HOME_DIR="$(dirname "$OPENCLAW_CONFIG")"
# ── Booting WITHOUT a plugin that could not be made loadable ────────────────
#
# TASK-606, owner ruling 2026-09-03 (option a). OpenClaw 2 refuses gateway
# readiness for ANY enabled plugin whose declared surface has not been consented
# to, and for a configured provider with no plugin behind it. Every install and
# consent below used to end its failure branch with "gateway will still start",
# which was not true: the gateway came up, refused readiness, was restarted by
# `Restart=always`, and burned the unit's `StartLimitBurst=20` in about fifteen
# minutes — measured on a box as 46 minutes with no agent and no Telegram, and
# nothing running as `clawbox` clears a start limit at boot. The pre-v2 contract,
# "a degraded provider is better than a dead box", had quietly become false.
#
# So a step that fails now switches the entry OFF and records why, and the box
# boots without that provider or channel. The record is
# `data/plugin-repair.json`, which Settings reads to show a "Needs repair" row
# with the reason and a Retry (src/lib/plugin-repair.ts).
#
# HARNESS FIRST. The switch-off is the core's own `openclaw config set` against
# its own `plugins.entries.<id>.enabled` key — not a hand-written JSON patch —
# and the Retry is nothing but `openclaw plugins install` / `plugins enable` run
# again. `openclaw plugins list --json` is the native answer to "is this plugin
# installed and consented", and it is what the Retry confirms with; it is not
# what Settings polls, because that CLI is a full Node program that loads the
# gateway SDK on every run (~8-10 s on an Orin). This file is the boot script's
# record of what IT could not do, written by the only process that was there.
CLAWBOX_PLUGIN_REPAIR_FILE="$CLAWBOX_ROOT/data/plugin-repair.json"

# Run ONE read-modify-write of that file holding its cross-process lock,
# `plugin-repair.json.lock` — the same lock `src/lib/plugin-repair.ts` takes
# (TASK-1088). This script is not the file's only writer while it runs: the
# restart it runs under can belong to the owner's Retry or the updater's
# after-update retry, both of which stamp and clear the very rows this script
# re-files, and without the lock the last writer won and a row was lost.
#
# THE SAME PROTOCOL as the Node side, or the two would not exclude each other:
# the lock is created exclusively (`noclobber` opens with `O_EXCL`) holding an
# owner token and removed only while the token is still ours; one older than
# 10 s — every holder keeps it for milliseconds — was left by a writer that
# died, and is taken over under a `.reclaim` guard directory so two waiters
# cannot take it over in turn. No lock inside about 15 s answers 1, which every
# caller already reports as a WARN: never fatal, exactly like the write.
CLAWBOX_PLUGIN_REPAIR_LOCK_STALE_S=10
clawbox_plugin_repair_locked() {
  local lock="$CLAWBOX_PLUGIN_REPAIR_FILE.lock" guard="$CLAWBOX_PLUGIN_REPAIR_FILE.lock.reclaim"
  local token="$$.$RANDOM$RANDOM" tries=0 seen guard_mtime rc=0
  mkdir -p "$(dirname "$lock")" 2>/dev/null || true
  until ( set -o noclobber; : >"$lock" ) 2>/dev/null; do
    seen="$(stat -c '%d:%i:%Y' "$lock" 2>/dev/null || true)"
    if [ -z "$seen" ]; then
      # Released between the two looks — or a directory nothing can write,
      # which no amount of waiting fixes.
      [ -w "$(dirname "$lock")" ] || return 1
    elif [ $(( $(date +%s) - ${seen##*:} )) -ge "$CLAWBOX_PLUGIN_REPAIR_LOCK_STALE_S" ]; then
      if mkdir "$guard" 2>/dev/null; then
        # Still the SAME dead lock — not one a live writer made since the look.
        if [ "$(stat -c '%d:%i:%Y' "$lock" 2>/dev/null || true)" = "$seen" ]; then
          rm -f "$lock" 2>/dev/null || true
        fi
        rmdir "$guard" 2>/dev/null || true
      else
        guard_mtime="$(stat -c %Y "$guard" 2>/dev/null || date +%s)"
        if [ $(( $(date +%s) - guard_mtime )) -ge "$CLAWBOX_PLUGIN_REPAIR_LOCK_STALE_S" ]; then
          rmdir "$guard" 2>/dev/null || true
        fi
      fi
    fi
    tries=$((tries + 1))
    [ "$tries" -lt 300 ] || return 1
    sleep 0.05
  done
  # Created, and ours — but the token goes in a write of its own. On a full
  # `data/` an empty file still fits where the token may not, and a lock left
  # behind without one is waited out by every writer, this one included.
  if ! printf '%s\n' "$token" >|"$lock" 2>/dev/null; then
    rm -f "$lock" 2>/dev/null || true
    return 1
  fi
  "$@" || rc=$?
  if [ "$(cat "$lock" 2>/dev/null || true)" = "$token" ]; then
    rm -f "$lock" 2>/dev/null || true
  fi
  return "$rc"
}

# `plugins.entries["<id>"].enabled` — bracket notation always, because the ids
# include `@openclaw/discord`, which dot notation would split.
clawbox_plugin_enabled_path() {
  printf 'plugins.entries["%s"].enabled' "$1"
}

# Is this plugin's entry present and enabled in openclaw.json? Answers 1/0, and
# 0 for a config it cannot read — there is nothing to switch off in a file this
# script cannot parse, and the marker below still records the failure.
clawbox_plugin_entry_enabled() {
  CLAWBOX_PLUGIN_ID="$1" python3 - "$OPENCLAW_CONFIG" <<'PY' 2>/dev/null || echo 0
import json, os, sys
try:
    with open(sys.argv[1], encoding="utf-8") as fh:
        entries = (json.load(fh).get("plugins") or {}).get("entries") or {}
except (OSError, json.JSONDecodeError):
    print("0"); raise SystemExit(0)
entry = entries.get(os.environ["CLAWBOX_PLUGIN_ID"]) if isinstance(entries, dict) else None
print("1" if isinstance(entry, dict) and entry.get("enabled") is True else "0")
PY
}

# Switch it off through the core's own config writer, and PROVE it landed.
#
# The CLI exit code is not the answer on its own: this is an ExecStartPre with a
# timeout, and a spawn killed at its deadline may still have written the file —
# reporting that as a failure would leave a marker saying "still enabled" over a
# config that says otherwise. Answers 0 only when the file itself now says
# `enabled: false`.
clawbox_plugin_disable() {
  local id="$1"
  timeout -k 5 60 "${OPENCLAW_RETRY:-/usr/bin/env}" "$OPENCLAW_BIN" config set "$(clawbox_plugin_enabled_path "$id")" false --strict-json \
    >/dev/null 2>&1 || true
  CLAWBOX_PLUGIN_ID="$id" python3 - "$OPENCLAW_CONFIG" <<'PY' 2>/dev/null
import json, os, sys
try:
    with open(sys.argv[1], encoding="utf-8") as fh:
        entries = (json.load(fh).get("plugins") or {}).get("entries") or {}
except (OSError, json.JSONDecodeError):
    raise SystemExit(1)
entry = entries.get(os.environ["CLAWBOX_PLUGIN_ID"]) if isinstance(entries, dict) else None
raise SystemExit(0 if isinstance(entry, dict) and entry.get("enabled") is False else 1)
PY
}

# The mirror of `clawbox_plugin_disable`, and PROVED the same way.
#
# `openclaw plugins install` deliberately leaves an entry whose
# `plugins.entries.<id>.enabled` is explicitly `false` alone — its config
# enablement short-circuits on exactly that — so a successful install is NOT yet
# a plugin that loads when a previous boot switched the entry off. Answers 0 only
# when the file itself now says `enabled: true`.
clawbox_plugin_reenable() {
  local id="$1"
  timeout -k 5 60 "${OPENCLAW_RETRY:-/usr/bin/env}" "$OPENCLAW_BIN" config set "$(clawbox_plugin_enabled_path "$id")" true --strict-json \
    >/dev/null 2>&1 || true
  CLAWBOX_PLUGIN_ID="$id" python3 - "$OPENCLAW_CONFIG" <<'PY' 2>/dev/null
import json, os, sys
try:
    with open(sys.argv[1], encoding="utf-8") as fh:
        entries = (json.load(fh).get("plugins") or {}).get("entries") or {}
except (OSError, json.JSONDecodeError):
    raise SystemExit(1)
entry = entries.get(os.environ["CLAWBOX_PLUGIN_ID"]) if isinstance(entries, dict) else None
raise SystemExit(0 if isinstance(entry, dict) and entry.get("enabled") is True else 1)
PY
}

# Ids THIS RUN of the script has already filed a repair row for.
#
# One run, not one boot, and the distinction is real: `systemctl restart
# clawbox-gateway` runs this ExecStartPre again without rebooting, and a row an
# earlier run wrote is then a fair candidate again.
#
# The re-attempt block far below is for what an earlier run switched off, and
# nothing enforced the "earlier": every `clawbox_plugin_boot_without` in this
# script runs before that block, so a plugin the managed loop had just failed
# and disabled was fed straight back in and its `plugins enable` re-run seconds
# later. It learnt nothing — the same verb, the same core, the same config —
# and it OVERWROTE the row the managed loop had just written, replacing "the
# payload is missing and could not be reinstalled" with "not installed on this
# core" and losing the fact that the pinned `install --force` had already been
# tried. Collected HERE because every writer in this script goes through this
# one function, so no new call site can forget it.
CLAWBOX_REPAIR_MARKED_THIS_RUN=""

# Record — or update — one plugin's repair row. Never fatal: a box that cannot
# write this file still boots without the plugin, it just cannot explain itself
# in Settings, and the boot log says so.
clawbox_plugin_repair_mark() {
  local id="$1" stage="$2" disabled="$3" reason="$4" spec="${5:-}"
  # Before the write, not after: an id whose row could not be written is still
  # one this run has just tried and failed, and re-attempting it below would
  # repeat that failure inside the same startup.
  CLAWBOX_REPAIR_MARKED_THIS_RUN="$CLAWBOX_REPAIR_MARKED_THIS_RUN $id"
  if ! CLAWBOX_REPAIR_ID="$id" CLAWBOX_REPAIR_STAGE="$stage" \
    CLAWBOX_REPAIR_DISABLED="$disabled" CLAWBOX_REPAIR_REASON="$reason" \
    CLAWBOX_REPAIR_SPEC="$spec" \
    clawbox_plugin_repair_locked python3 - "$CLAWBOX_PLUGIN_REPAIR_FILE" <<'PY'
import json, os, sys, tempfile, time

path = sys.argv[1]


def salvage(text):
    """The rows a DAMAGED store still holds (TASK-1198): every top-level member,
    in order, up to the first that does not parse, keeping the object-valued
    ones. The same prefix `salvagePluginRepairRows` in src/lib/plugin-repair.ts
    recovers, so neither writer undoes the other's recovery. A prefix on
    purpose: a torn write is a cut-off end, and guessing where a row resumes
    after garbage could only invent a row, which here is a Retry that installs
    something."""
    decoder = json.JSONDecoder()
    found = {}
    i = text.find("{")
    if i < 0 or text[:i].strip("\ufeff \t\r\n"):
        return found
    i += 1
    n = len(text)
    while True:
        while i < n and text[i] in " \t\r\n":
            i += 1
        if i < n and text[i] == ",":
            i += 1
            while i < n and text[i] in " \t\r\n":
                i += 1
        if i >= n or text[i] != '"':
            return found
        try:
            key, i = decoder.raw_decode(text, i)
        except ValueError:
            return found
        while i < n and text[i] in " \t\r\n":
            i += 1
        if i >= n or text[i] != ":":
            return found
        i += 1
        while i < n and text[i] in " \t\r\n":
            i += 1
        try:
            value, i = decoder.raw_decode(text, i)
        except ValueError:
            return found
        if isinstance(key, str) and isinstance(value, dict):
            found[key] = value


try:
    with open(path, "rb") as fh:
        data = fh.read()
except FileNotFoundError:
    data = None
# A file that EXISTS and cannot be read is not an empty file: rewriting it would
# discard rows for other plugins that are still broken.
except OSError as err:
    print(f"  WARN: could not read {path} ({err.strerror or type(err).__name__}); "
          "the Settings panel will not explain this failure", file=sys.stderr)
    raise SystemExit(1)

rows = {}
if data is not None:
    # Decoded the way the server's writer decodes it — a byte that is not
    # UTF-8 becomes U+FFFD — so the two recover the same rows from one file.
    raw = data.decode("utf-8", errors="replace")
    try:
        rows = json.loads(raw)
    except ValueError:
        rows = None
    if not isinstance(rows, dict):
        # DAMAGED IS NOT EMPTY (TASK-1198). This used to start the file over,
        # so one torn write left a store holding only the row being filed and
        # every other plugin ClawBox had switched off lost its record. Keep what
        # still parses, keep the damaged file beside the store — byte for byte —
        # and say so.
        rows = salvage(raw)
        kept = path + ".corrupt"
        try:
            with open(kept, "wb") as fh:
                fh.write(data)
            os.chmod(kept, 0o600)
            note = f"the damaged file is kept as {kept}"
        except OSError as err:
            note = f"the damaged file could not be kept ({err.strerror or type(err).__name__})"
        print(f"  WARN: {path} is damaged; recovered {len(rows)} row(s) from it and {note}",
              file=sys.stderr)

plugin_id = os.environ["CLAWBOX_REPAIR_ID"]
existing = rows.get(plugin_id)
previous_spec = ""
if isinstance(existing, dict) and isinstance(existing.get("spec"), str):
    previous_spec = existing["spec"]
rows[plugin_id] = {
    "id": plugin_id,
    "stage": os.environ["CLAWBOX_REPAIR_STAGE"],
    "reason": os.environ["CLAWBOX_REPAIR_REASON"],
    "atMs": int(time.time() * 1000),
    "disabled": os.environ["CLAWBOX_REPAIR_DISABLED"] == "1",
    # THE SPEC THIS SCRIPT ACTUALLY INSTALLS, not the short id. `codex` is
    # installed as `@openclaw/codex@<pinned core>` and the DeepSeek provider as
    # `clawhub:@openclaw/deepseek-provider@<release>`; a Retry that ran
    # `plugins install codex` would resolve @latest, drift ahead of the pinned
    # runtime and crash every Codex chat — the exact bug the pin exists for.
    # AN EMPTY SPEC NEVER ERASES ONE THE ROW ALREADY CARRIES (TASK-785). Every
    # writer used to state the whole row, which was safe while each id had one
    # writer; the boot re-attempt added a second, and a caller that cannot build
    # the spec — the ClawHub `deepseek` one, whose scheme only its own block
    # knows — would otherwise wipe the string the Retry needs. Same package
    # either way: a re-file changes the stage, never which package it is.
    "spec": os.environ.get("CLAWBOX_REPAIR_SPEC") or previous_spec,
}
# THE UPDATER'S AFTER-UPDATE RETRY IS KEPT the same way (TASK-1088):
# `retriedCore` records the core release that retry was already spent on, and a
# boot that fails the same row again has not given it that retry — dropping the
# field would buy the row a second one on the same core. The updater's
# in-progress stamp is the opposite and is NOT carried: a re-file is the end of
# an attempt, and a row that went on saying "Repairing…" would be a lie.
if isinstance(existing, dict) and isinstance(existing.get("retriedCore"), str) and existing["retriedCore"]:
    rows[plugin_id]["retriedCore"] = existing["retriedCore"]
directory = os.path.dirname(path) or "."
os.makedirs(directory, exist_ok=True)
fd, tmp = tempfile.mkstemp(dir=directory, prefix=".plugin-repair.", suffix=".tmp")
try:
    with os.fdopen(fd, "w") as fh:
        json.dump(rows, fh, indent=2)
        fh.write("\n")
    os.replace(tmp, path)
except Exception:
    try:
        os.unlink(tmp)
    except OSError:
        pass
    raise
PY
  then
    echo "  WARN: could not record the $id plugin repair in $CLAWBOX_PLUGIN_REPAIR_FILE; Settings will show the row as simply not connected" >&2
  fi
}

# Remove a plugin's row after the same step has just worked.
#
# THE OTHER HALF OF THE RULE, and the one that is easy to forget: a marker that
# is only ever written turns into a permanent "Needs repair" badge on a plugin
# that has been fine for weeks — a false failure, and the shape this codebase
# keeps producing. Every success branch below calls this.
clawbox_plugin_repair_clear() {
  # No file, nothing to clear — AND nothing to re-enable from, which is the one
  # gap this pairing does not close: a box whose `clawbox_plugin_repair_mark`
  # could not write (unwritable `data/`, the deliberately non-fatal WARN above)
  # ends the boot with the entry off, no row and no way to know we did it. That
  # is why the mark's failure is a WARN on stderr rather than a silent skip:
  # the boot log is the only record left of it.
  [ -f "$CLAWBOX_PLUGIN_REPAIR_FILE" ] || return 0
  # PUT THE ENTRY BACK BEFORE THE BADGE GOES, and only for a row that says WE
  # switched it off.
  #
  # Every caller here reaches this line off a successful `plugins install` or
  # `plugins enable`. `enable` flips an explicit `false`; `install` does not —
  # it leaves an entry that is explicitly `false` exactly as it found it. So on
  # the install paths the payload came back and the entry stayed OFF, and
  # deleting the row there left the plugin dead with nothing on screen to say
  # so: for DeepSeek permanently, because the install block's own on-disk guard
  # stops it re-running and the managed consent loop only visits entries that
  # are already enabled. Pairing the two here rather than at each success branch
  # is what makes that impossible to forget at the next call site.
  #
  # `disabled: false` means ClawBox recorded a failure and changed nothing —
  # an entry the OWNER turned off is his, and stays off.
  #
  # EXCEPT CLAWBOX AI'S OWN PLUGIN WHILE ITS ROW IS ON FILE (TASK-1302, from the
  # board). The row a 4.1 boot filed for `deepseek` says `disabled: false` —
  # there was no entry to switch off yet — and the entry can still end up
  # explicitly `false` before the install that finally works: `openclaw plugins
  # uninstall deepseek` leaves exactly `{"enabled": false}` behind (measured,
  # 2026.9.4, although it prints "Removed: plugin settings"). The install keeps
  # that `false`, so clearing here removed the badge over ClawBox AI switched
  # off, with nothing left on screen to say so. The ROW is the reason to put it
  # on: it records that ClawBox AI needs this plugin and does not have it. With
  # no row, an entry that is off stays the owner's, as above. Only while the
  # entry is not already on, so the consent loop's clears cost no extra write.
  #
  # WHAT THIS COSTS, because this runs inside a blocking ExecStartPre: one
  # python read per clear, and on a row we did switch off one `openclaw config
  # set` cold start (`timeout -k 5 60`) plus the read-back. Only on a box that
  # is actually recovering from a failed plugin — a healthy box has no rows and
  # pays the `[ -f ]` above — but a new call site added to this helper inherits
  # that, so count it against the same budget the managed loop rations.
  if [ "$(CLAWBOX_REPAIR_ID="$1" python3 - "$CLAWBOX_PLUGIN_REPAIR_FILE" "$OPENCLAW_CONFIG" <<'PY' 2>/dev/null || echo 0
import json, os, sys
plugin_id = os.environ["CLAWBOX_REPAIR_ID"]
try:
    with open(sys.argv[1], encoding="utf-8") as fh:
        rows = json.load(fh)
except (OSError, json.JSONDecodeError):
    print("0"); raise SystemExit(0)
row = rows.get(plugin_id) if isinstance(rows, dict) else None
if not isinstance(row, dict):
    print("0"); raise SystemExit(0)
if row.get("disabled") is True:
    print("1"); raise SystemExit(0)
if plugin_id != "deepseek":
    print("0"); raise SystemExit(0)
try:
    with open(sys.argv[2], encoding="utf-8") as fh:
        entries = (json.load(fh).get("plugins") or {}).get("entries") or {}
except (OSError, ValueError, AttributeError):
    entries = {}
entry = entries.get(plugin_id) if isinstance(entries, dict) else None
print("0" if isinstance(entry, dict) and entry.get("enabled") is True else "1")
PY
)" = "1" ]; then
    if ! clawbox_plugin_reenable "$1"; then
      # The badge STAYS. It is the only true thing left on the screen: the
      # plugin is installed and still switched off, and the Retry the badge
      # offers is the owner's way to try the same write again.
      echo "  WARN: could not switch the $1 plugin back on after repairing it; leaving the repair record in place" >&2
      return 0
    fi
    echo "  Switched the $1 plugin back on after repairing it"
  fi
  # SAID, not swallowed. A clear that fails leaves a "Needs repair" badge on a
  # row that is working — a false failure the owner cannot act on, because the
  # Retry it offers will succeed and change nothing he can see.
  if ! CLAWBOX_REPAIR_ID="$1" clawbox_plugin_repair_locked python3 - "$CLAWBOX_PLUGIN_REPAIR_FILE" <<'PY' 2>/dev/null
import json, os, sys, tempfile

path = sys.argv[1]
try:
    with open(path, encoding="utf-8") as fh:
        rows = json.load(fh)
except (OSError, json.JSONDecodeError):
    raise SystemExit(0)
if not isinstance(rows, dict) or os.environ["CLAWBOX_REPAIR_ID"] not in rows:
    raise SystemExit(0)
del rows[os.environ["CLAWBOX_REPAIR_ID"]]
directory = os.path.dirname(path) or "."
fd, tmp = tempfile.mkstemp(dir=directory, prefix=".plugin-repair.", suffix=".tmp")
try:
    with os.fdopen(fd, "w") as fh:
        json.dump(rows, fh, indent=2)
        fh.write("\n")
    os.replace(tmp, path)
except Exception:
    try:
        os.unlink(tmp)
    except OSError:
        pass
    raise
PY
  then
    echo "  WARN: could not clear the $1 plugin repair record; Settings will go on offering a repair for something that now works" >&2
  fi
}

# Is this entry OFF because an earlier run of this script switched it off?
#
# Answers 1 only when BOTH say so: the entry is explicitly `enabled: false` and
# the repair row on file for this exact key says `disabled: true`. 0 for
# anything else, including a config or a record this cannot read.
clawbox_plugin_still_switched_off_by_us() {
  CLAWBOX_PLUGIN_ID="$1" python3 - "$OPENCLAW_CONFIG" "$CLAWBOX_PLUGIN_REPAIR_FILE" <<'PY' 2>/dev/null || echo 0
import json, os, sys
plugin_id = os.environ["CLAWBOX_PLUGIN_ID"]
try:
    with open(sys.argv[1], encoding="utf-8") as fh:
        entries = (json.load(fh).get("plugins") or {}).get("entries") or {}
    with open(sys.argv[2], encoding="utf-8") as fh:
        rows = json.load(fh)
except (OSError, ValueError, AttributeError):
    print("0"); raise SystemExit(0)
entry = entries.get(plugin_id) if isinstance(entries, dict) else None
row = rows.get(plugin_id) if isinstance(rows, dict) else None
print("1" if isinstance(entry, dict) and entry.get("enabled") is False
      and isinstance(row, dict) and row.get("disabled") is True else "0")
PY
}

# The whole "boot without it" move: switch the entry off if there is one to
# switch off, record why, and say it in the boot log.
#
# A SWITCH-OFF ON RECORD STAYS OURS (TASK-1088). The codex and DeepSeek install
# blocks retry on every boot while their payload is missing or skewed, and each
# failure lands here again — with the entry ALREADY off, because a previous boot
# switched it off. Reading "is it enabled?" alone then answered no, and the row
# was re-filed `disabled: false`: "ClawBox changed nothing, the owner turned it
# off". That one bit is what every repair reads to decide it may put the entry
# back — `clawbox_plugin_repair_clear` here, `clawboxDisabledEntryId` and the
# updater's after-update retry — so the first failed retry handed a plugin
# ClawBox had switched off to the owner for good, and the NEXT successful
# install took the badge away over an entry that stayed off: ClawBox AI, or
# ChatGPT, "connected" and not running. `clawbox_plugin_reattempt_failed` below
# already asserts the same thing for the re-attempt block; this is that rule
# for every other writer.
clawbox_plugin_boot_without() {
  local id="$1" stage="$2" reason="$3" spec="${4:-}" disabled=0
  if [ "$(clawbox_plugin_entry_enabled "$id")" = "1" ]; then
    if clawbox_plugin_disable "$id"; then
      disabled=1
      echo "  Switched the $id plugin off so the gateway can start; Settings shows it as needing repair"
    else
      echo "  WARN: could not switch the $id plugin off — the gateway may refuse readiness until it is repaired" >&2
    fi
  elif [ "$(clawbox_plugin_still_switched_off_by_us "$id")" = "1" ]; then
    disabled=1
    echo "  Leaving the $id plugin switched off; Settings shows it as needing repair"
  fi
  clawbox_plugin_repair_mark "$id" "$stage" "$disabled" "$reason" "$spec"
}

# Run one `openclaw` call under a ceiling and capture what it said.
#
# THROUGH A FILE, not `out="$(timeout … 2>&1)"`. This script already documents
# why: `timeout -k 5` kills the direct child, but a surviving grandchild keeps a
# command substitution's pipe open, and bash completes the assignment when the
# SURVIVOR dies rather than when `timeout` returns — measured on a box as 60 s of
# wall clock against a 2 s ceiling, and that stall is the gateway's start time
# and then the unit's failure. `openclaw` is a Node program that spawns
# children, and `clawbox_consent_states_load` reads its report through a file
# for exactly this reason.
#
# Sets `CLAWBOX_CLI_OUT` and returns the call's own status. A box with no
# writable temp directory still makes the call — it just cannot quote it.
clawbox_run_openclaw_capture() {
  local secs="$1" file="" rc=0
  shift
  CLAWBOX_CLI_OUT=""
  file="$(mktemp 2>/dev/null)" || file=""
  if [ -z "$file" ]; then
    timeout -k 5 "$secs" "${OPENCLAW_RETRY:-/usr/bin/env}" "$OPENCLAW_BIN" "$@" </dev/null >/dev/null 2>&1 || rc=$?
    return "$rc"
  fi
  timeout -k 5 "$secs" "${OPENCLAW_RETRY:-/usr/bin/env}" "$OPENCLAW_BIN" "$@" </dev/null >"$file" 2>&1 || rc=$?
  # `cat` has no grandchildren, so this substitution cannot stall the way the
  # one above would.
  CLAWBOX_CLI_OUT="$(cat "$file" 2>/dev/null || true)"
  rm -f "$file" 2>/dev/null || true
  return "$rc"
}

# The mirror of `clawbox_plugin_boot_without` for a re-attempt that did not work.
#
# TASK-785. `boot_without` reads the config to decide what it changed, and that
# is exactly the wrong question after a re-attempt: the entry was ALREADY off,
# and the `plugins enable` that has just failed may or may not have flipped it
# back on before failing (it writes `plugins.entries.<id>.enabled` first and
# only then loads the gateway SDK). Using `boot_without` there would write
# `disabled: false` over a row that is ClawBox's own switch-off — which is the
# one bit the updater reads to decide it may repair this plugin at all, and the
# one this block reads to decide it may re-attempt it again.
#
# So the switch-off is asserted rather than reported: put the entry back off if
# the failed verb turned it on, and record `disabled: true` — which is a
# statement about WHOSE switch-off this is, not about whether the last write
# landed. A failed write is said in the boot log, never by handing the entry
# back to the owner: `disabled: false` means "ClawBox changed nothing, the entry
# is off because he said so" to every reader (`plugin-repair.ts`,
# `clawboxDisabledEntryId`, `updater.ts`), and writing it here would stop the
# Retry switching an unloadable plugin back off and stop the next boot
# re-attempting the row at all.
#
# It also owns the sentence about the outcome, so a caller cannot announce
# "leaving it switched off" over a disable that did not work.
clawbox_plugin_reattempt_failed() {
  local id="$1" stage="$2" reason="$3" spec="${4:-}"
  if [ "$(clawbox_plugin_entry_enabled "$id")" != "1" ] || clawbox_plugin_disable "$id"; then
    echo "  Leaving the $id plugin switched off; Settings shows it as needing repair"
  else
    echo "  WARN: could not switch the $id plugin off again — the gateway may refuse readiness until it is repaired" >&2
  fi
  clawbox_plugin_repair_mark "$id" "$stage" 1 "$reason" "$spec"
}

# The npm package ClawBox itself installs for a managed plugin, pinned to the
# core that is on the box — or NOTHING for one it does not own.
#
# One definition for two callers: the payload reinstall below, which needs it to
# run the install, and the repair record, which needs the SAME string so the
# Settings Retry re-runs what this script would have run. `plugins install
# discord` would resolve `@latest`, drift ahead of the pinned runtime and crash
# the channel — the bug the pin exists to prevent — so a spec is either the
# pinned one or absent, never the bare alias.
#
# Empty for `deepseek` (ClawHub, its own block below) and for
# `clawbox-email-directives` (copied out of the checkout, not a registry
# package): an `@openclaw/<id>` guess would name a package that is not the
# plugin. The list is the same one as OFFICIAL_CHANNEL_PLUGINS in
# src/lib/openclaw-channels.ts, which
# gateway-pre-start-managed-plugin-payload.test.ts holds it to. Measured against
# the core's own answer on a box: `openclaw plugins inspect discord --json`
# reports `install.spec: @openclaw/discord@2026.8.1` under core 2026.8.1, which
# is the string this builds.
clawbox_managed_plugin_spec() {
  local key="${1#@openclaw/}"
  key="${key#openclaw-}"
  case "$key" in
    discord|whatsapp) ;;
    *) return 0 ;;
  esac
  if [ -n "${CLAWBOX_OPENCLAW_EFFECTIVE:-}" ]; then
    printf '@openclaw/%s@%s' "$key" "$CLAWBOX_OPENCLAW_EFFECTIVE"
  else
    printf '@openclaw/%s' "$key"
  fi
}

# The spec for a REPAIR ROW: the pinned one, or nothing at all.
#
# NOT the same question the install path asks. That one falls back to the
# unpinned `@openclaw/<id>` when the core's release could not be read at all,
# because one bare install is better than a box with no gateway, and
# `gateway-pre-start-managed-plugin-payload.test.ts` pins that fallback. A ROW
# is read LATER, by a Retry that would resolve `@latest`, drift ahead of the
# runtime and crash the channel — the exact bug the pin exists to prevent — and
# a re-attempt that finds the payload gone can escalate the row to an `install`
# stage, where that spec is what runs. So `plugin-repair.ts` states the field's
# contract as the pinned spec or absent, never the bare alias, and this is
# where that holds. The codex consent row already does the same with its own
# `OPENCLAW_TARGET` pin.
#
# Empty costs nothing: `clawbox_plugin_repair_mark` keeps whatever spec the row
# already carried rather than erasing it.
clawbox_managed_plugin_row_spec() {
  [ -n "${CLAWBOX_OPENCLAW_EFFECTIVE:-}" ] || return 0
  clawbox_managed_plugin_spec "$1"
}

# The core's own words about a refusal, as ONE line to append to a repair reason.
#
# TASK-785. A row on a box read "The plugin is installed but its capabilities
# could not be accepted…" and nothing else — the CONSEQUENCE, with no cause —
# for three days, over a failure that turned out to be transient. The CLI's
# answer is the only thing on the device that can tell "the registry was locked"
# from "the payload is gone" from "the verb was killed at its deadline", and it
# was being thrown away (`>/dev/null 2>&1`) at every one of these call sites.
#
# TRIMMED HARD, because Settings renders the reason verbatim beside a Retry
# link in an 11px row: escape sequences and control characters out, whitespace
# collapsed, one line, 160 characters. Emitted with a leading space so a caller
# can concatenate it onto its own sentence, and empty output is answered with
# the exit code alone rather than a dangling colon.
#
# THE SIBLING ROUTE MAKES THE OPPOSITE CALL ON PURPOSE:
# `src/app/setup-api/plugins/repair/route.ts` will not put the CLI's stderr in
# its HTTP answer, because the owner's next move is the same whatever it says.
# This is the other case — the boot script is the only witness there was, the
# row outlives the boot, and a row that named no cause is what TASK-785 is.
clawbox_plugin_cli_cause() {
  local cmd="$1" rc="$2" out="$3" script
  script="$(cat <<'CAUSEPY'
import os, re, sys

text = sys.stdin.read()
# ANSI first, so a colour code cannot survive as stray letters in the message.
text = re.sub(r"\x1b\[[0-9;]*[A-Za-z]", "", text)
text = re.sub(r"[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]", " ", text)
lines = [" ".join(line.split()) for line in text.splitlines()]
lines = [line for line in lines if line]

# The LAST line that reads like a refusal, because a CLI prints progress first
# and its verdict last; the last line of any kind when none of them do.
picked = ""
for line in lines:
    if re.search(r"error|failed|cannot|not found|denied|refus|permission", line, re.I):
        picked = line
if not picked and lines:
    picked = lines[-1]

cmd = os.environ["CLAWBOX_CAUSE_CMD"]
rc = os.environ["CLAWBOX_CAUSE_RC"]
# 124 is `timeout` at the ceiling and 137 the SIGKILL `timeout -k` sends after it —
# neither is the core saying no, and the row must not read as though it were.
head = f"{cmd} was killed at its deadline" if rc in ("124", "137") else f"{cmd} exited {rc}"
if not picked:
    print(f" {head} and said nothing.")
else:
    if len(picked) > 160:
        picked = picked[:159].rstrip() + "\u2026"
    print(f" {head}: {picked}")
CAUSEPY
)"
  # Never fatal and never noisy: a reason that could not be enriched is still a
  # reason, and this runs on the path where something has already gone wrong.
  printf '%s' "$out" \
    | CLAWBOX_CAUSE_CMD="$cmd" CLAWBOX_CAUSE_RC="$rc" python3 -c "$script" 2>/dev/null \
    || true
}

# ── What a capability-consent attempt actually PROVED ───────────────────────
#
# TASK-606 follow-up. `timeout -k 5 60 openclaw plugins enable <id>
# --accept-capabilities` has one failure that says nothing about whether the
# consent was recorded: the kill at the deadline. The verb writes
# `plugins.entries.<id>.enabled` FIRST and only then spends seconds loading the
# gateway SDK, so on a cold Jetson the consent lands and the process is still
# killed at 60 s. Reading that as a refusal switched the entry OFF — and the box
# then booted without a channel its owner had correctly consented, permanently,
# because these loops only ever visit entries that are still `enabled: true`.
#
# Re-reading `enabled` cannot separate the two: it is already `true` before the
# call. NEITHER CAN `plugins inspect --runtime`'s `status`/`activated`, which is
# the trap this block exists to avoid — in 2026.8.1 both fields are the config's
# own enablement decision under another name (`status: enabled ? "loaded" :
# "disabled"` in the loader, `activated: source !== "disabled"` in the
# activation resolver), and no loader or status module consults the consent
# record at all. They are true BEFORE the verb runs and stay true when it never
# landed, so clearing a repair marker on them would be a false success.
#
# The core does publish the real answer, from the persisted install record and
# without loading any plugin runtime: a `diagnostics` entry, emitted for every
# enabled non-bundled plugin whose accepted surface is not current, reading
# `Plugin "<id>" requires capability consent; …`. That is the same sentence the
# updater greps out of the gateway journal (PLUGIN_CAPABILITY_CONSENT_RE), and
# `plugins inspect --all --json` carries it WITHOUT `--runtime` — so this costs
# a CLI start and not a module load of every enabled plugin.
#
# BUT SILENCE IS NOT CONSENT. `collectPluginCapabilityConsentDiagnostics`
# (2026.8.1) walks the INSTALLED index and skips a plugin that is bundled,
# index-disabled, or has no install owner and record; a plugin the index does
# not list at all is never walked. So "no diagnostic names this id" is a
# statement about consent only for an id the core actually adjudicated, and
# reading it as one for the rest is the false success this block exists to
# remove: on a payload stranded by a core generation bump (TASK-602) it would
# leave an unloadable plugin enabled and clear its repair badge, which IS the
# TASK-606 outage.
#
# So the report is asked what it POSITIVELY says about the id, and there are
# three answers rather than two:
#
#   * adjudicated (the entry carries the install record the `--all` branch
#     attaches) and not named by a consent diagnostic -> the consent is
#     recorded: clear the marker, leave the plugin on;
#   * named by a consent diagnostic -> still unconsented: the existing refusal
#     path, unchanged;
#   * the report does not name the id, or names it in a state the core would
#     not load -> nothing was proved and the plugin cannot be relied on to
#     load: the same refusal path, because leaving it enabled is the outage.
#
# WHAT THIS DELIBERATELY DOES NOT DO: it never leaves a plugin the core would
# refuse to load enabled. A gateway that refuses readiness burns
# `StartLimitBurst=20` inside `StartLimitIntervalSec=3600` and the unit is then
# FAILED, not retried — the measured TASK-606 outage — and nothing running as
# `clawbox` clears a start limit at boot.
#
# The one case that changes nothing either way is a plugin the report names but
# keeps NO install record for — `clawbox-email-directives` is exactly that on a
# box today: copied out of the checkout by the block below, so it sits in
# `~/.openclaw/extensions/` with nothing in the installed index to own it.
# (`deepseek` lives in the same directory and is NOT this case — its ClawHub
# install does write a record, and the box's own report says `consented`. The
# directory is not the test; the install record is.)
#
# WHY IT IS SAFE TO LEAVE THAT ONE ENABLED, and the reason is the install record
# and nothing else. It is NOT `status: "loaded"` — that field is read here only
# to withhold evidence, never to grant it, for exactly the reason fifteen lines
# above. It is that every mechanism in 2026.8.1 which can refuse gateway
# readiness over a plugin is gated on an install record: both consent emitters
# (`collectPluginCapabilityConsentDiagnostics`, and the management service's
# `ownership.ok && installRecord`) and the startup payload verification, which
# is driven entirely by `loadInstalledPluginIndexInstallRecords`. A plugin the
# core keeps no record for can therefore neither have its consent reported nor
# block readiness — so switching it off would be a false failure over a plugin
# that cannot be the problem, and calling it accepted/current a false success.
# The boot says which of the two it is in one line and leaves the entry and any
# existing marker exactly as it found them, for the next boot or the Settings
# Retry to resolve.

# Query the core BEFORE replaying an expensive, normally idempotent enable.
# One snapshot serves all managed ids until a payload install invalidates it.
# Only the core's positive installed-record verdict skips consent; a named
# unindexed plugin is left untouched (not declared accepted), as above.
# Unknown, pending and failed reports still take the existing repair path.
#
# Consent writes only ADD consent, so reusing an earlier snapshot after enable
# can conservatively miss a newly accepted surface, but cannot invent one.
# A payload install CAN change a surface: invalidate the snapshot before that
# operation so a later id never uses an answer from before the install.
#
# ACROSS BOOTS, only through the `plugin-consent` stamp (see "the checks a
# start may take on trust" near the top): the first ask of a boot may take the
# report the last full check recorded, when nothing the report depends on has
# changed and the last start came up. A report that still had a consent
# PENDING is never recorded, and a report taken on trust only ever settles a
# plugin it names as consented or unrecorded — for any other answer the core
# is asked again, then and there (`clawbox_plugin_consent_state`).
CLAWBOX_CONSENT_STATES=""
CLAWBOX_CONSENT_STATES_READY=0
CLAWBOX_CONSENT_POSTWRITE_READY=0
# 1 while CLAWBOX_CONSENT_STATES is the recorded report rather than the core's
# answer this boot; the key the core's first answer this boot is recorded under.
CLAWBOX_CONSENT_FROM_STAMP=0
CLAWBOX_CONSENT_STAMP_ASKED=0
CLAWBOX_CONSENT_STAMP_KEY=""

# `@openclaw/discord`, `openclaw-discord` and `discord` are one plugin: the
# registry answers to all three and `ensureChannelPlugin` enables whichever one
# it found, while the core's reports always key on the bare id. Same rule as
# `canonical()` in the managed-plugin reader below, and without it an
# alias-keyed entry would match nothing in the report and be switched off on
# every killed verb.
clawbox_plugin_canonical_id() {
  # The FIRST matching prefix only, because the reader's `canonical()` below
  # returns on its first match too: stripping both here would answer `discord`
  # for `@openclaw/openclaw-discord` where python answers `openclaw-discord`,
  # and two functions written in one commit to implement one rule must not
  # disagree about it.
  case "$1" in
    @openclaw/*) printf '%s' "${1#@openclaw/}" ;;
    openclaw-*) printf '%s' "${1#openclaw-}" ;;
    *) printf '%s' "$1" ;;
  esac
}

# What the core's own report says about each plugin, as ` <state>:<id> ` tokens
# for a substring test. Answers 1 when the question could be asked at all, 2
# when it could not.
clawbox_consent_states_load() {
  local rc=0 file=""
  [ "$CLAWBOX_CONSENT_STATES_READY" = "0" ] || return "$CLAWBOX_CONSENT_STATES_READY"
  CLAWBOX_CONSENT_FROM_STAMP=0
  if [ "${CLAWBOX_CONSENT_STAMP_ASKED:-0}" = "0" ] && [ "${CLAWBOX_STAMPS_READY:-0}" = "1" ]; then
    CLAWBOX_CONSENT_STAMP_ASKED=1
    if clawbox_stamp_check plugin-consent plugins --config "$OPENCLAW_CONFIG" --openclaw-home "$OPENCLAW_HOME_DIR" \
        --global-modules "$(dirname "$OPENCLAW_BIN")/../lib/node_modules"; then
      case "$CLAWBOX_STAMP_VALUE" in
        ok|"ok "*)
          CLAWBOX_CONSENT_STAMP_KEY="$CLAWBOX_STAMP_KEY"
          CLAWBOX_CONSENT_STATES=" ${CLAWBOX_STAMP_VALUE#ok} "
          CLAWBOX_CONSENT_STATES_READY=1
          CLAWBOX_CONSENT_FROM_STAMP=1
          echo "  Plugin consent: nothing the core's report depends on changed since the last full check; reusing that report instead of asking again"
          return 1
          ;;
      esac
    fi
    CLAWBOX_CONSENT_STAMP_KEY="${CLAWBOX_STAMP_KEY:-}"
    [ -z "${CLAWBOX_STAMP_WHY:-}" ] || echo "  Plugin consent: asking the core (${CLAWBOX_STAMP_WHY})"
  fi
  # THROUGH A FILE, not through the environment. Measured on a box: this answer
  # is 285 KB for 65 plugin reports, and Linux caps a single environment string
  # at MAX_ARG_STRLEN (131 072), so the `VAR="$out" python3 -` idiom the rest of
  # this script uses for small payloads dies here with E2BIG. A command
  # substitution would hold it in the shell too; the reader gets a path.
  file="$(mktemp 2>/dev/null)" || { CLAWBOX_CONSENT_STATES_READY=2; return 2; }
  # `--all --json` and NOT `--runtime`: the consent diagnostics are on the
  # snapshot path as well, and the runtime flag only adds the hook/tool/service
  # data this question never reads — it is the module load of every enabled
  # plugin that makes that call cost tens of seconds on an Orin. One CLI start
  # answers for every id, which is what keeps this affordable in a blocking
  # ExecStartPre.
  timeout -k 5 60 "${OPENCLAW_RETRY:-/usr/bin/env}" "$OPENCLAW_BIN" plugins inspect --all --json </dev/null >"$file" 2>/dev/null || rc=$?
  if [ "$rc" != "0" ]; then
    rm -f "$file" 2>/dev/null || true
    CLAWBOX_CONSENT_STATES_READY=2
    return 2
  fi
  # The reader prints `ok` and then the states, so an answer that could not be
  # parsed is NOT read as "every plugin is consented" — that would be the exact
  # false success this whole block exists to remove.
  CLAWBOX_CONSENT_STATES="$(python3 - "$file" <<'PY' 2>/dev/null || true
import json, sys

try:
    with open(sys.argv[1], encoding="utf-8") as fh:
        data = json.load(fh)
except Exception:
    raise SystemExit(1)


def canonical(name):
    for prefix in ("@openclaw/", "openclaw-"):
        if name.startswith(prefix):
            return name[len(prefix):]
    return name


# A consent diagnostic is only ever raised against an id the core adjudicated,
# so collecting them wherever they sit in the document is safe. What the states
# below decide is what their ABSENCE is allowed to mean.
def collect_pending(node, out):
    if isinstance(node, dict):
        for entry in node.get("diagnostics") or []:
            if not isinstance(entry, dict):
                continue
            pid = entry.get("pluginId")
            if isinstance(pid, str) and "requires capability consent" in str(entry.get("message") or ""):
                out.add(canonical(pid))
        for value in node.values():
            collect_pending(value, out)
    elif isinstance(node, list):
        for value in node:
            collect_pending(value, out)


pending = set()
collect_pending(data, pending)

# `--all` answers with a LIST of per-plugin reports (65 of them on a real box);
# a single `inspect <id>` answers with one object.
if isinstance(data, list):
    reports = [item for item in data if isinstance(item, dict)]
elif isinstance(data, dict):
    reports = [data]
else:
    reports = []

states = {}
for report in reports:
    plugin = report.get("plugin")
    if not isinstance(plugin, dict):
        continue
    pid = plugin.get("id")
    if not isinstance(pid, str) or not pid:
        continue
    pid = canonical(pid)
    # `status` is NOT evidence of a consent — it is the config's own enablement
    # bit under another name — and is read here only to WITHHOLD one: a plugin
    # the core would not load must never be left enabled on a "cannot tell".
    if plugin.get("status") != "loaded":
        continue
    # `install` is the install record the `--all` branch attaches per plugin,
    # and it is absent exactly when the core could not resolve an install owner
    # for it — one of the gates in front of every consent diagnostic. Without
    # one the core CANNOT have an opinion on this plugin's consent, so its
    # silence is not one.
    install = report.get("install")
    states[pid] = "consented" if isinstance(install, dict) and install else "seen"

# LAST, so it overrides: a diagnostic is the core speaking, and it outranks
# anything read off the same plugin's own entry — including an entry the report
# does not carry at all.
for pid in pending:
    states[pid] = "pending"

print(" ".join(["ok"] + sorted(f"{state}:{pid}" for pid, state in states.items())))
PY
  )"
  rm -f "$file" 2>/dev/null || true
  case "$CLAWBOX_CONSENT_STATES" in
    ok|"ok "*)
      # Recorded for the next start once, under the key taken before this
      # boot's first ask — and never with a consent still pending, which the
      # enable below is about to change.
      if [ -n "${CLAWBOX_CONSENT_STAMP_KEY:-}" ]; then
        case " $CLAWBOX_CONSENT_STATES " in
          *" pending:"*) ;;
          *) clawbox_stamp_remember plugin-consent "$CLAWBOX_CONSENT_STAMP_KEY" "$CLAWBOX_CONSENT_STATES" ;;
        esac
        CLAWBOX_CONSENT_STAMP_KEY=""
      fi
      CLAWBOX_CONSENT_STATES=" ${CLAWBOX_CONSENT_STATES#ok} "
      CLAWBOX_CONSENT_STATES_READY=1
      return 1
      ;;
  esac
  CLAWBOX_CONSENT_STATES=""
  CLAWBOX_CONSENT_STATES_READY=2
  return 2
}

# What the core's report positively says about one plugin's consent.
#   0  it adjudicated the plugin and raised no consent diagnostic — recorded
#   1  it says the plugin still requires consent
#   2  it names the plugin but keeps no install record for it — the question
#      cannot be answered, and cannot arise either (nothing that refuses
#      readiness applies to a plugin with no record)
#   3  it does not name the plugin, names it in a state it would not load, or
#      could not be asked at all
clawbox_plugin_consent_state() {
  local id ready=0 state=3 again=0
  id="$(clawbox_plugin_canonical_id "$1")"
  clawbox_consent_states_load || ready=$?
  [ "$ready" = "1" ] || return 3
  case "$CLAWBOX_CONSENT_STATES" in
    *" pending:$id "*) state=1 ;;
    *" consented:$id "*) state=0 ;;
    *" seen:$id "*) state=2 ;;
  esac
  # The last full check's report, taken on trust, settles a plugin only when
  # it says consented or unrecorded. Anything else may be what has changed, so
  # the core is asked now, before an enable is spent on a stale answer.
  if [ "$state" != "0" ] && [ "$state" != "2" ] && [ "${CLAWBOX_CONSENT_FROM_STAMP:-0}" = "1" ]; then
    echo "  Plugin consent: the recorded report does not settle $id; asking the core"
    CLAWBOX_CONSENT_FROM_STAMP=0
    CLAWBOX_CONSENT_STATES=""
    CLAWBOX_CONSENT_STATES_READY=0
    clawbox_plugin_consent_state "$1" || again=$?
    return "$again"
  fi
  return "$state"
}

# Set by clawbox_plugin_consent_outcome for its caller's own message.
CLAWBOX_CONSENT_DETAIL=""

# The verdict on one consent attempt.
#   0  consented, or already current — clear any repair marker
#   1  not established — the caller's existing refusal path, unchanged
#   2  cannot be established, and the plugin is one the core keeps no install
#      record for — change nothing at all and say so
#
# Only a kill at the deadline asks the second question, and only a definite
# "the core has the consent recorded" changes the answer. 124 is `timeout`
# firing at the ceiling; 137 is the SIGKILL `-k 5` sends five seconds later,
# and is also what the OOM killer sends. Both are asked about rather than
# assumed, so a CLI that chose 124 as its own exit code is not mis-read either.
clawbox_plugin_consent_outcome() {
  local id="$1" rc="$2" state=0
  CLAWBOX_CONSENT_DETAIL=""
  if [ "$rc" = "0" ]; then
    return 0
  fi
  case "$rc" in
    124|137)
      # The preflight predates this write. Refresh once after the first killed
      # enable, so a newly recorded consent is not mistaken for a refusal.
      # Further killed verbs share that answer, retaining the bounded fallback
      # cost on overloaded hardware (one preflight + one post-write report).
      if [ "$CLAWBOX_CONSENT_POSTWRITE_READY" = "0" ]; then
        CLAWBOX_CONSENT_STATES=""
        CLAWBOX_CONSENT_STATES_READY=0
        CLAWBOX_CONSENT_POSTWRITE_READY=1
      fi
      clawbox_plugin_consent_state "$id" || state=$?
      case "$state" in
        0)
          CLAWBOX_CONSENT_DETAIL=" (the consent verb was killed at its deadline, and the core reports the consent as recorded)"
          return 0
          ;;
        2)
          return 2
          ;;
      esac
      ;;
  esac
  return 1
}

# ── ClawBox AI's own plugin, on disk, off, and still "Repair needed" ────────
#
# TASK-1302, found on the board. A Retry (or a boot) installs the DeepSeek
# provider for the running core, and the entry stays `enabled: false`: `plugins
# install` keeps an explicit `false` exactly as it finds it, and `plugins
# uninstall deepseek` leaves one behind (measured, 2026.9.4). From then on NO
# block here looked at it again. The install block's guard sees the payload and
# skips, the managed consent loop visits only entries that are already on, and
# the re-attempt block takes only rows that say `disabled: true`, which the row
# a 4.1 boot filed does not. So the gateway came up with ClawBox AI off, under
# the row's old "Version not found on ClawHub", on every boot, for good.
#
# The ROW is the reason to switch it on, as in `clawbox_plugin_repair_clear`:
# it says ClawBox AI needs this plugin and does not have it. No row, no
# change: an entry that is off without one is the owner's.
#
# `plugins enable --accept-capabilities` rather than a bare `config set`,
# because nobody here knows how this payload got onto the disk or whether its
# surface was ever accepted. Then proven against a report taken AFTER the
# write, exactly like the re-attempt block, because this turns a plugin ON and
# must never leave one the core refuses enabled. A failure puts the entry back
# where it was found and files the row again with what is wrong NOW, so Settings
# stops showing a refusal that is no longer in the way.
#
# Its own bound, like the re-attempt block's: at most one `plugins enable`
# (60 s) and one `plugins inspect --all --json` (60 s) per start, and only on a
# box whose row is on file and whose entry is off. A healthy box pays the
# `[ -f ]` and one python read. Nothing for a row this run has just filed.

# Answers 1 when a `deepseek` row is on file and its entry is not `enabled:
# true`; 0 for anything else, including a file or a config it cannot read.
clawbox_deepseek_row_needs_switch_on() {
  # The file outlives its last row as `{}`: a healthy box answers here, without
  # starting python.
  grep -q '"deepseek"' "$CLAWBOX_PLUGIN_REPAIR_FILE" 2>/dev/null || { echo 0; return 0; }
  python3 - "$CLAWBOX_PLUGIN_REPAIR_FILE" "$OPENCLAW_CONFIG" <<'PY' 2>/dev/null || echo 0
import json, sys
try:
    with open(sys.argv[1], encoding="utf-8") as fh:
        rows = json.load(fh)
    with open(sys.argv[2], encoding="utf-8") as fh:
        entries = (json.load(fh).get("plugins") or {}).get("entries") or {}
except (OSError, ValueError, AttributeError):
    print("0"); raise SystemExit(0)
row = rows.get("deepseek") if isinstance(rows, dict) else None
entry = entries.get("deepseek") if isinstance(entries, dict) else None
print("1" if isinstance(row, dict) and not (isinstance(entry, dict) and entry.get("enabled") is True) else "0")
PY
}

clawbox_deepseek_switch_on_for_row() {
  local rc=0 verdict=0 state=0 out="" detail="" stage="consent" lead=""
  case " $CLAWBOX_REPAIR_MARKED_THIS_RUN " in
    *" deepseek "*) return 0 ;;
  esac
  echo "  Switching the deepseek plugin on: its payload for this core is on disk and ClawBox AI's repair record is still open"
  # The report any earlier block took predates this write.
  CLAWBOX_CONSENT_STATES=""
  CLAWBOX_CONSENT_STATES_READY=0
  CLAWBOX_CONSENT_POSTWRITE_READY=0
  CLAWBOX_CONSENT_DETAIL=""
  clawbox_run_openclaw_capture 60 plugins enable deepseek --accept-capabilities || rc=$?
  out="$CLAWBOX_CLI_OUT"
  clawbox_plugin_consent_outcome deepseek "$rc" || verdict=$?
  if [ "$verdict" = "0" ]; then
    CLAWBOX_CONSENT_STATES=""
    CLAWBOX_CONSENT_STATES_READY=0
    clawbox_plugin_consent_state deepseek || state=$?
    if [ "$state" = "0" ]; then
      echo "  deepseek plugin switched on and its capabilities accepted$CLAWBOX_CONSENT_DETAIL"
      clawbox_plugin_repair_clear deepseek
      return 0
    fi
    if [ "$state" = "1" ]; then
      detail=" The core still reports it as requiring capability consent after it was switched on."
    else
      detail=" The core could not confirm that it loads after it was switched on."
    fi
  else
    detail="$(clawbox_plugin_cli_cause "openclaw plugins enable" "$rc" "$out")"
  fi
  case "$out" in
    *"Plugin not found"*)
      stage="install"
      lead="The DeepSeek provider plugin, which ClawBox AI runs on, is on disk but the core cannot find it, so it has to be installed again."
      ;;
    *)
      lead="The DeepSeek provider plugin, which ClawBox AI runs on, is installed but could not be switched on."
      ;;
  esac
  echo "  WARN: could not switch the deepseek plugin on for its repair record" >&2
  # Off again if the verb had switched it on (it writes the entry first), and
  # the row's own `disabled` otherwise — `boot_without` reads which it is.
  clawbox_plugin_boot_without deepseek "$stage" "$lead$detail"
}

"${CLAWBOX_STEP:-:}" "Codex plugin check"
# A `.openclaw` INSIDE the state directory is what the CLI leaves behind when
# it was run with OPENCLAW_HOME pointing at the state directory (see the pin
# near the top): a second config, a second empty index, nothing the gateway
# reads. OpenClaw never nests its own tree, so the only question is whether a
# person could have put something there — a real home always carries a
# workspace and a credentials directory, and one with neither is removed.
remove_stray_state_tree() {
  # Only ever the literal nesting `.openclaw/.openclaw`: a state directory
  # under any other name is not the shape this bug produces, and a fresh
  # home may not have its workspace yet.
  [ "$(basename "$1")" = ".openclaw" ] || return 0
  local stray="$1/.openclaw"
  [ -d "$stray" ] || return 0
  if [ -d "$stray/workspace" ] || [ -d "$stray/credentials" ]; then
    echo "  WARN: $stray looks like a real OpenClaw home, leaving it alone"
    return 0
  fi
  if rm -rf "$stray" 2>/dev/null; then
    echo "  Removed the stray OpenClaw state tree at $stray (left by an update that ran the CLI under OPENCLAW_HOME)"
  else
    echo "  WARN: could not remove the stray OpenClaw state tree at $stray"
  fi
}
remove_stray_state_tree "$OPENCLAW_HOME_DIR"
# OpenClaw's plugin install layout changed across versions: older cores wrote
# the plugin flat under <home>/npm/node_modules/@openclaw/codex, while current
# cores (2026.7.x) isolate each plugin in its own project dir under
# <home>/npm/projects/<hash>/node_modules/@openclaw/codex. Hard-coding only the
# flat path made the "is it installed?" check below read the plugin as ALWAYS
# missing on newer cores, so pre-start reinstalled codex on EVERY boot (slow,
# and — before this fix — an unbounded npm install on the blocking boot path,
# a prime "gateway won't start after update" trigger). Resolve to whichever
# layout actually holds the package.json; keep the flat path as the default so
# a first-time install still has a well-known destination.
CODEX_PLUGIN_DIR="$OPENCLAW_HOME_DIR/npm/node_modules/@openclaw/codex"
CODEX_PLUGIN_LAYOUT="flat-managed"
if [ ! -f "$CODEX_PLUGIN_DIR/package.json" ]; then
  CODEX_PLUGIN_DIR_FOUND="$(ls -d "$OPENCLAW_HOME_DIR"/npm/projects/*/node_modules/@openclaw/codex 2>/dev/null | head -1 || true)"
  if [ -n "$CODEX_PLUGIN_DIR_FOUND" ]; then
    CODEX_PLUGIN_DIR="$CODEX_PLUGIN_DIR_FOUND"
    CODEX_PLUGIN_LAYOUT="project-managed"
  fi
fi
# A historical/global install can be visible to OpenClaw's registry without
# living in either managed-home layout above. That is the main→v2 upgrade
# shape: the gateway loads Codex and requires consent, while a filesystem-only
# check sees no package and silently skips the entire repair path. Ask the
# pinned CLI for the root it will actually load, time-bounded because this is
# ExecStartPre, and accept it only when it contains the expected package file.
#
# On a Jetson that answer may be the last full check's. A box with no Codex
# anywhere paid this cold start (2.4-2.8 s on an 8 GB Jetson) on every start to
# hear "no Codex" again, so a well-formed "no Codex" is recorded (`codex-absent`)
# and taken on trust while none of the inputs its key reads has changed (the
# stamps helper's docstring lists them, and what it does not read).
# Workspace-origin plugins stay disabled unless `plugins.entries` or
# `plugins.allow` names them (OpenClaw 2026.10.9 docs/tools/plugin.md), and both
# are keyed. That key and the record's 24 h age are what bound a stale "no
# Codex". What one would skip is the Codex install-and-consent step below, for a
# Codex the registry would have found outside the managed layouts, which is
# exactly the outcome of this CLI failing or timing out today: nothing after this
# block reads CODEX_PLUGIN_DIR_FOUND or CODEX_PLUGIN_LAYOUT, and every later
# reader tests "$CODEX_PLUGIN_DIR/package.json". Every other host asks on every
# start, as before.
_codex_absent_key=""
_codex_absent_reused=0
if [ "$CLAWBOX_OPENCLAW_V2" = "1" ] && [ ! -f "$CODEX_PLUGIN_DIR/package.json" ] \
  && [ "${CLAWBOX_STAMPS_READY:-0}" = "1" ] && clawbox_jetson_appliance; then
  if clawbox_stamp_check codex-absent plugins --config "$OPENCLAW_CONFIG" --openclaw-home "$OPENCLAW_HOME_DIR" \
      --global-modules "$(dirname "$OPENCLAW_BIN")/../lib/node_modules" \
      --plugin-index "$OPENCLAW_HOME_DIR/state/openclaw.sqlite" \
    && [ "$CLAWBOX_STAMP_VALUE" = "absent" ]; then
    _codex_absent_reused=1
    echo "  Codex plugin: the core's registry listed no Codex at the last full check and nothing it reads has changed; not asked again"
  else
    _codex_absent_key="${CLAWBOX_STAMP_KEY:-}"
    [ -z "${CLAWBOX_STAMP_WHY:-}" ] || echo "  Codex plugin: asking the core's registry (${CLAWBOX_STAMP_WHY})"
  fi
fi
# `-k 5` is what makes "time-bounded" true. Plain `timeout` sends SIGTERM and
# then goes on WAITING for the child, and an `openclaw` that ignores it — or any
# surviving grandchild — keeps this command substitution's pipe open through the
# `python3` stage, which reads stdin to EOF. Bash completes the assignment when
# the SURVIVOR dies, not when `timeout` returns: measured 60 s of wall clock
# against a 2 s ceiling. This is an ExecStartPre with no leading `-`, so that
# stall is the gateway's start time and then the unit's failure — with no agent
# on the box — over the codex plugin-repair probe.
if [ ! -f "$CODEX_PLUGIN_DIR/package.json" ] && [ "$_codex_absent_reused" = "0" ]; then
  CODEX_PLUGIN_DIR_FOUND="$(
    timeout -k 5 20 "${OPENCLAW_RETRY:-/usr/bin/env}" "$OPENCLAW_BIN" plugins list --json 2>/dev/null |
      python3 -c 'import json, os, sys
try:
    data = json.load(sys.stdin)
except (json.JSONDecodeError, OSError):
    raise SystemExit(0)
plugins = data.get("plugins") if isinstance(data, dict) else None
if not isinstance(plugins, list):
    raise SystemExit(0)
for plugin in plugins:
    if not isinstance(plugin, dict) or plugin.get("id") != "codex":
        continue
    root = plugin.get("rootDir")
    source = plugin.get("source")
    if not isinstance(root, str) and isinstance(source, str):
        parent = os.path.dirname(source)
        root = os.path.dirname(parent) if os.path.basename(parent) == "dist" else parent
    if isinstance(root, str):
        print(root)
    break
else:
    # "-": the CLI answered in its own shape and listed no Codex, the one answer
    # a later start may take on trust: every entry an object that names its
    # plugin id, as the stamps helper asks of the core index. An entry without
    # one could be a Codex this reader cannot see, and an empty list is no
    # answer at all (the pinned core always lists the plugins it bundles), so
    # any other shape prints nothing.
    if plugins and all(isinstance(plugin, dict) and isinstance(plugin.get("id"), str) and plugin["id"]
                       for plugin in plugins):
        print("-")'
  )" || CODEX_PLUGIN_DIR_FOUND=""
  # Recorded only from a CLI that exited 0 (pipefail sends any other exit to
  # the empty branch above), and never by the updater's run outside the unit
  # (clawbox_stamp_remember refuses that).
  if [ "$CODEX_PLUGIN_DIR_FOUND" = "-" ]; then
    CODEX_PLUGIN_DIR_FOUND=""
    if [ -n "$_codex_absent_key" ]; then
      clawbox_stamp_remember codex-absent "$_codex_absent_key" absent
    fi
  fi
  if [ -n "$CODEX_PLUGIN_DIR_FOUND" ] && [ -f "$CODEX_PLUGIN_DIR_FOUND/package.json" ]; then
    CODEX_PLUGIN_DIR="$CODEX_PLUGIN_DIR_FOUND"
    CODEX_PLUGIN_LAYOUT="registry"
  fi
fi
# OpenClaw's registry resolves dependencies through parent/global node_modules,
# not only the plugin's direct nested folder. Its requiredInstalled verdict is
# therefore authoritative when available; a missing direct peer file can still
# be a completely healthy global/project install. Retain the filesystem check
# as the fallback for older CLIs or malformed registry output.
CODEX_REGISTRY_DEPS_OK=0
_codex_registry_key=""
if [ "$CLAWBOX_OPENCLAW_V2" = "1" ] && [ -f "$CODEX_PLUGIN_DIR/package.json" ] \
  && [ "${CLAWBOX_STAMPS_READY:-0}" = "1" ] \
  && clawbox_stamp_check codex-registry plugins --config "$OPENCLAW_CONFIG" --openclaw-home "$OPENCLAW_HOME_DIR" \
    --global-modules "$(dirname "$OPENCLAW_BIN")/../lib/node_modules" \
  && [ "$CLAWBOX_STAMP_VALUE" = "1" ]; then
  # A CLI cold start on every boot for an answer that cannot have changed:
  # only a POSITIVE dependency verdict is ever recorded here, and only reused
  # while nothing it reads has changed and the last start came up (see "the
  # checks a start may take on trust" near the top).
  CODEX_REGISTRY_DEPS_OK=1
  echo "  Codex plugin dependencies: nothing they depend on changed since the last full check, which the core's registry passed; not asked again"
elif [ "$CLAWBOX_OPENCLAW_V2" = "1" ] && [ -f "$CODEX_PLUGIN_DIR/package.json" ]; then
  _codex_registry_key="${CLAWBOX_STAMP_KEY:-}"
  [ -z "${CLAWBOX_STAMP_WHY:-}" ] || echo "  Codex plugin dependencies: asking the core's registry (${CLAWBOX_STAMP_WHY})"
  # `-k 5` for the reason spelled out above the sibling call: without it the
  # ceiling is not one, because a survivor holds this substitution's pipe.
  CODEX_REGISTRY_DEPS_OK="$(
    timeout -k 5 20 "${OPENCLAW_RETRY:-/usr/bin/env}" "$OPENCLAW_BIN" plugins list --json 2>/dev/null |
      python3 -c 'import json, sys
try:
    data = json.load(sys.stdin)
except (json.JSONDecodeError, OSError):
    print("0"); raise SystemExit(0)
plugins = data.get("plugins", []) if isinstance(data, dict) else []
for plugin in plugins:
    if not isinstance(plugin, dict) or plugin.get("id") != "codex":
        continue
    deps = plugin.get("dependencyStatus")
    print("1" if isinstance(deps, dict) and deps.get("requiredInstalled") is True else "0")
    break
else:
    print("0")'
  )" || CODEX_REGISTRY_DEPS_OK=0
  if [ "$CODEX_REGISTRY_DEPS_OK" = "1" ] && [ -n "$_codex_registry_key" ]; then
    clawbox_stamp_remember codex-registry "$_codex_registry_key" 1
  fi
fi
# TOTAL, like the reader in the background-job block below and the two
# assignments above: this is a BLOCKING ExecStartPre under `set -euo
# pipefail`, so an unhandled shape here is not a bad answer, it is NO
# GATEWAY. The `except` list catches what was foreseen — and a config whose
# bytes are not UTF-8 raises `UnicodeDecodeError`, a `ValueError` that is NOT
# a `json.JSONDecodeError`, so it escapes. The fallback is this site's own
# documented default, the one its except-branch already prints.
NEEDS_CODEX_PLUGIN="$(python3 - "$OPENCLAW_CONFIG" <<'PY'
import json, sys
try:
    with open(sys.argv[1]) as f:
        cfg = json.load(f)
except (OSError, json.JSONDecodeError):
    print("0"); sys.exit(0)
agents = cfg.get("agents")
defaults = agents.get("defaults", {}) if isinstance(agents, dict) else {}
model_selection = defaults.get("model", {}) if isinstance(defaults, dict) else {}
primary = model_selection.get("primary") if isinstance(model_selection, dict) else ""
models_raw = defaults.get("models", {}) if isinstance(defaults, dict) else {}
models = models_raw if isinstance(models_raw, dict) else {}
# Defensive: `cfg["auth"]` may be missing, `None`, or a corrupted
# scalar on a hand-edited config. Match the same isinstance pattern
# used at line 131 for openrouter so a malformed auth block doesn't
# crash pre-start and silently skip the codex install.
auth = cfg.get("auth")
profiles_raw = auth.get("profiles", {}) if isinstance(auth, dict) else {}
profiles = profiles_raw if isinstance(profiles_raw, dict) else {}
uses_codex = (
    isinstance(primary, str)
    and (primary.lower().startswith("codex/") or primary.lower().startswith("openai-codex/"))
) or any(
    isinstance(settings, dict)
    and isinstance(settings.get("agentRuntime"), dict)
    and str(settings["agentRuntime"].get("id", "")).lower() == "codex"
    for settings in models.values()
) or any(
    (isinstance(k, str)
     and (k.lower().startswith("codex:") or k.lower().startswith("openai-codex:"))) or
    (isinstance(v, dict) and isinstance(v.get("provider"), str)
     and v["provider"].lower() in ("codex", "openai-codex"))
    for k, v in profiles.items()
)
print("1" if uses_codex else "0")
PY
)" || NEEDS_CODEX_PLUGIN=0
# OpenClaw 2 loads an installed plugin by default when its config entry is
# absent. That default-enabled state must participate in BOTH the package
# health/version checks and capability consent below; otherwise a migrated
# 2026.7 package can be consented but remain broken against a 2026.8 core.
CODEX_PLUGIN_ENABLED=0
if [ "$CLAWBOX_OPENCLAW_V2" = "1" ] && [ -f "$CODEX_PLUGIN_DIR/package.json" ]; then
  # TOTAL, like the reader in the background-job block below and the two
  # assignments above: this is a BLOCKING ExecStartPre under `set -euo
  # pipefail`, so an unhandled shape here is not a bad answer, it is NO
  # GATEWAY. The `except` list catches what was foreseen — and a config whose
  # bytes are not UTF-8 raises `UnicodeDecodeError`, a `ValueError` that is NOT
  # a `json.JSONDecodeError`, so it escapes. The fallback is this site's own
  # documented default, the one its except-branch already prints.
  CODEX_PLUGIN_ENABLED="$(python3 - "$OPENCLAW_CONFIG" <<'PY'
import json, sys
try:
    with open(sys.argv[1]) as f:
        cfg = json.load(f)
except (OSError, json.JSONDecodeError):
    print("1"); sys.exit(0)
plugins = cfg.get("plugins")
entries = plugins.get("entries", {}) if isinstance(plugins, dict) else {}
codex = entries.get("codex") if isinstance(entries, dict) else None
print("0" if isinstance(codex, dict) and codex.get("enabled") is False else "1")
PY
)" || CODEX_PLUGIN_ENABLED=1
fi
"${CLAWBOX_STEP:-:}" "background job defaults"
# ── OpenClaw 2's three background jobs, brought to their defaults ONCE ─────
#
# Owner ruling 2026-09-15, reversing TASK-609's opt-outs of 2026-09-03: the box
# WORKS ON ITS OWN by default. OpenClaw 2 arrives with three such jobs on, and
# each is the core's own documented key:
#
#   heartbeat        `agents.defaults.heartbeat.every` — a recurring agent turn,
#                    30 m by default (1 h on Anthropic OAuth), whose alerts go to
#                    the operator's DM.
#   dreaming         `plugins.entries.memory-core.config.dreaming.enabled` —
#                    background memory consolidation on the DEFAULT model. The
#                    core logs "[plugins] memory-core: created managed dreaming
#                    cron job." the first time it runs.
#   self-learning    `skills.workshop.autonomous.mode` — `auto` by default, and
#                    the core's own table says `auto` "also enables weekly
#                    collection review" (up to 2026.10.3; 2026.10.6 retired that
#                    cron, and `auto` is background review plus archiving learned
#                    skills unused for 30 days). From 2026.11.10 the same mode
#                    is `plugins.entries.skill-workshop.config.autonomous.mode`
#                    (CLAWBOX_OPENCLAW_2026_11_10, above).
#
# TASK-609 seeded the OPT-OUTS once per box — `0m`, `false`, `off` — and
# recorded it in `data/background-optouts.json` as `{"seeded": [<key>...]}`.
# This is the SECOND GENERATION of that record: the direction flips, a box is
# brought to all three ON once, and from then on the harness keys are the
# owner's for ever — Settings → Harness switches each of them either way.
#
# WHAT ONE BOOT DOES, by what the record says:
#   generation 2       DONE. One small file read and nothing else — this is a
#                      blocking ExecStartPre and a CLI cold start is 10-12 s on
#                      a Jetson. (Plus a read of `.env` while the record does
#                      not name the single-engine rows, and one pass for them
#                      on a single-engine box: see A SINGLE-ENGINE BOX below.)
#   generation absent  the previous build's record, so the opt-outs were
#                      ClawBox's: every key still AT its opt-out literal is
#                      flipped ON — check-ins by REMOVING the key, dreaming to
#                      `true`, the mode to `auto` — and a key whose value is
#                      anything else is the owner's own and is left exactly
#                      there. Then generation 2 is recorded.
#   no record          a fresh box, whose core defaults are already on, so
#                      nothing is seeded into the config — but a config
#                      restored from a backup of an opted-out box carries the
#                      literals, and those are flipped exactly as above. Then
#                      generation 2 is recorded.
#   unusable           there and unreadable: nothing is written to the config,
#                      nothing is recorded, and the WARN says so. That record
#                      may be a generation 2 whose owner has since switched a
#                      job off, and flipping it would undo him.
#
# CLAWBOX MUST NEVER WRITE `0m` HERE. Switching check-ins ON in the panel
# REMOVES `agents.defaults.heartbeat.every` — the core's default cadence is
# 30 m, or an hour on Anthropic OAuth, and that distinction applies only while
# the key is unset, so ClawBox has no business freezing it — and that write is
# followed by a gateway restart whose ExecStartPre is THIS SCRIPT. A boot that
# re-seeded `0m` into the absent key would undo the owner's ON before the
# gateway even started: switch on, panel says on, reload Settings and it is
# off again, for ever. The flip goes the other way for the same reason: an
# absent key is already the core's default and is left absent.
#
# The record stays ClawBox's own file rather than a key in the harness's config,
# because it is a fact about what CLAWBOX did — and a factory reset empties
# `data/`, so a wiped box is judged again as a fresh one, which is right.
# `seeded` keeps its name and shape so every reader of the file — this block,
# `register-mcp.sh`'s Hermes half on a dual box, an older build mid-upgrade —
# still parses it; at generation 2 it lists the keys each half has brought to
# the default, and a half is done only when a generation-2 record names ITS
# keys, because on a dual box each half must judge its own harness: a single
# "done" flag written by whichever half finished first would tell the other it
# had nothing to do.
#
# HARNESS FIRST: the two explicit values go through the core's own `config set
# --batch-json`, which validates against the schema and applies the whole
# batch or none of it; the check-ins key is REMOVED with `config unset` — the
# same verb the panel's ON uses (`runOpenclawConfigUnset`) — because a batch
# entry must carry a value and the CLI has no batch form that removes one. At
# most two CLI starts, and only on the one boot that migrates.
#
# A SINGLE-ENGINE BOX (TASK-2387) is the one exception to "on by default".
# `CLAWBOX_SINGLE_ENGINE=1` in `.env` (process environment first, then
# `$CLAWBOX_ROOT/.env`, read like the Local AI repair's reader above — no gateway
# unit loads that file; install-x64.sh seeds it on a workstation-class host)
# says every chat on the box shares ONE local or cluster engine, and a
# background review or a dreaming sweep is a turn on the engine every user is
# waiting on. On such a box:
#   - self-learning and dreaming are NEVER flipped on here — not off->auto, not
#     false->true — whatever the record says; the check-ins flip is unchanged;
#   - ONCE PER BOX each of the two keys is judged: an ABSENT key (the core's
#     default, ON) gets the off value, `off` / `false`, and either way the row
#     `single-engine:<key>` is added to `seeded`. A key that is already there
#     — an owner's explicit `auto`, a restored `off` — is left exactly as it is.
#     From then on the keys are the owner's: Settings → Harness switches them
#     on, and no boot takes that back, because the row is the "done".
#   - a generation-2 box (done before the flag was set) gets ONE more pass for
#     the two rows, and on that pass nothing of the generation-2 migration is
#     redone — a check-in or a job the owner switched off since stays off.
# Hermes keys are not touched: `register-mcp.sh` judges its own harness and
# keeps the rows it does not know.
CLAWBOX_OPTOUT_STATE="$CLAWBOX_ROOT/data/background-optouts.json"
if [ "$CLAWBOX_OPENCLAW_V2" = "1" ]; then
  CLAWBOX_JOBS_PLAN="$(CLAWBOX_OPTOUT_STATE="$CLAWBOX_OPTOUT_STATE" CLAWBOX_DOTENV="$CLAWBOX_ROOT/.env" \
    python3 - "$OPENCLAW_CONFIG" <<'SEEDPY' || true
import json, os, sys

# path -> the opt-out literal TASK-609 seeded, and what brings the key to the
# core's default. `None` means REMOVE the key: the only honest ON for the
# cadence, because the core's default depends on the auth mode and applies
# only while the key is unset (see the block comment).
WANTED = [
    (("agents", "defaults", "heartbeat", "every"), "0m", None),
    (("plugins", "entries", "memory-core", "config", "dreaming", "enabled"), False, True),
    (("skills", "workshop", "autonomous", "mode"), "off", "auto"),
]
GENERATION = 2
KEYS = [".".join(path) for path, _, _ in WANTED]

# TASK-2387: path -> the value a SINGLE-ENGINE box seeds into the key once,
# only while it is absent. Keys of OpenClaw 2026.10.9 (the version the
# installers pin): `docs/reference/memory-config.md` and the memory-core
# plugin's own configSchema (`dreaming.enabled`, boolean, default true), and
# `docs/tools/self-learning.md` (`auto` | `off`).
SINGLE_ENGINE_OFF = [
    (("plugins", "entries", "memory-core", "config", "dreaming", "enabled"), False),
    (("skills", "workshop", "autonomous", "mode"), "off"),
]
SINGLE_ENGINE_ROW = "single-engine:"
SINGLE_ENGINE_KEYS = {".".join(path) for path, _ in SINGLE_ENGINE_OFF}
SINGLE_ENGINE_ROWS = [SINGLE_ENGINE_ROW + ".".join(path) for path, _ in SINGLE_ENGINE_OFF]


def setting(name):
    """`name` from the process environment, else from `$CLAWBOX_ROOT/.env`.

    The process decides whenever it HAS the variable, empty included — an
    empty value there is "off", as it is for `isSingleEngineBox` in
    `src/lib/background-jobs.ts`, which reads only its process — and `.env` is
    read only when it does not. `.env` is read the way the Local AI repair's
    reader reads it: `export ` stripped, the last assignment wins. Whichever
    source answered, one pair of matching quotes is stripped, as the panel
    strips them, so the two never disagree about the same value.
    errors="replace" and a broad except for the reason that reader gives:
    `.env` is clawbox-writable, and a stray byte must not cost a blocking
    ExecStartPre its gateway — an unreadable file is simply no setting.
    """
    if name in os.environ:
        value = os.environ[name]
    else:
        value = ""
        try:
            with open(os.environ.get("CLAWBOX_DOTENV") or "", encoding="utf-8", errors="replace") as fh:
                for line in fh:
                    line = line.strip()
                    if not line or line.startswith("#") or "=" not in line:
                        continue
                    key, _, raw = line.partition("=")
                    key = key.strip()
                    if key.startswith("export "):
                        key = key[len("export "):].strip()
                    if key == name:
                        value = raw
        except Exception:
            return ""
    value = value.strip()
    if len(value) >= 2 and value[0] == value[-1] and value[0] in ("'", '"'):
        value = value[1:-1]
    return value.strip()


def single_engine():
    return setting("CLAWBOX_SINGLE_ENGINE").lower() in ("1", "true", "yes", "on")


def read_record(path):
    """(seeded keys, generation) — absent is (set(), 0); None if the record is unusable.

    THREE DIFFERENT FACTS. An ABSENT record is a fresh box. A record that is
    THERE but cannot be used — unreadable, undecodable, or valid JSON that is
    not `{"seeded": [<string>, ...]}` with an integer `generation` or none — is
    neither: reading it as "fresh" could flip a job the owner switched off
    after a migration this box has forgotten. So: say so, and change nothing.

    The membership test also has to be TOTAL, because the caller's `|| true`
    swallows anything raised here and the box then neither acts nor explains
    itself. `set()` raises on a list of unhashable elements and `sorted()`
    raises on mixed types, so the rows must be strings all the way down.
    """
    try:
        with open(path, encoding="utf-8") as fh:
            record = json.load(fh)
    except FileNotFoundError:
        return set(), 0
    # ValueError covers json.JSONDecodeError AND UnicodeDecodeError — a record
    # written in another encoding is unusable, not absent — and RecursionError
    # covers a document nested past the decoder's limit.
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


record = read_record(os.environ["CLAWBOX_OPTOUT_STATE"])
if record is None:
    # Says what happens on THIS boot and every later one, because nothing here
    # repairs the file: a record this block cannot read is left for a person.
    print("  WARN: the background-job record (data/background-optouts.json) exists but cannot be read;"
          " the OpenClaw 2 background jobs are left exactly as they are and nothing is recorded."
          " Settings → Advanced → What it does by itself switches each of them.", file=sys.stderr)
    print("")
    raise SystemExit(0)
seeded, generation = record
# The generation-2 migration of THESE keys has happened: from here they are the
# owner's, and a later pass (the single-engine one) must not flip any of them.
migrated = generation >= GENERATION and all(key in seeded for key in KEYS)
# Done. This is the cost of every boot after the first, and it has to stay
# small file reads — the record, and `.env` unless the record already names
# the single-engine rows: nothing below either exit is reached.
if migrated and all(row in seeded for row in SINGLE_ENGINE_ROWS):
    print("")
    raise SystemExit(0)
quiet = single_engine()
if migrated and not quiet:
    print("")
    raise SystemExit(0)

try:
    with open(sys.argv[1], encoding="utf-8") as fh:
        cfg = json.load(fh)
except (OSError, ValueError, RecursionError):
    # No config, or one this script cannot read: writing into it is not this
    # step's business, and the blocks above have already reported on it.
    print("")
    raise SystemExit(0)


def current(path):
    node = cfg
    for part in path:
        if not isinstance(node, dict) or part not in node:
            return None
        node = node[part]
    return node


def absent(path):
    """True only when the walk ends at an object that lacks the next key.

    The single-engine seed writes into an ABSENT key and nowhere else. A path
    that runs into something that is not an object (`"config": null`, a
    `workshop` that is a string) is a shape ClawBox did not write and the core's
    schema rejects: `config set` would have to replace it to land the key, so
    it is left for the owner exactly as it is.
    """
    node = cfg
    for part in path:
        if not isinstance(node, dict):
            return False
        if part not in node:
            return True
        node = node[part]
    return False


def at_optout(value, literal):
    # The panel's own reading of each key: a cadence is off at `0m`, the mode
    # at `off` (case aside), dreaming at a real JSON `false` — never at `0`,
    # `null` or an absence, none of which ClawBox ever wrote.
    if isinstance(literal, str):
        return isinstance(value, str) and value.strip().lower() == literal
    return value is literal


# Only a key still AT the literal ClawBox seeded is ClawBox's to take back.
# Anything else — absent (the core's default, already on), the owner's own
# cadence, `propose` (up to 2026.10.3; 2026.10.6's doctor moves it to `off`) —
# is the owner's and is left exactly where it is. The seeded list
# is deliberately NOT the gate: a fresh box's config restored from an opted-out
# backup carries the same literals with no record at all, and the two cases
# want the same answer.
batch = []
unset_heartbeat = False
flipped = []
# OpenClaw 2026.11.5 retired the heartbeat key (the exported flag is set by the
# core's own version, above): there is nothing at the opt-out literal to take
# back, and a `config unset` of it would be refused. The monitor is an
# automation job there, and the Settings switch drives that job.
#
# WHAT THIS GIVES UP, on purpose: a box still holding a generation-1 record
# (seeded off by a build from before the 2026-09-15 ruling and never booted
# since) that reaches a 2026.11.5 core keeps its monitor as Doctor converted it,
# disabled. By the time this plan runs, Doctor has already turned the monitor
# into a job and removed the key (the update's own `openclaw doctor --fix`,
# which install.sh runs right after installing the core, and this script's
# start-guard for a config the core still refuses at boot; measured on a lab
# board), so the `0m` this row looks for is gone with or without this skip, and
# once converted a seeded-off job cannot be told from one the owner switched
# off: enabling it here would undo a choice that may be theirs. Settings ->
# Harness switches it on.
HEARTBEAT_RETIRED = os.environ.get("CLAWBOX_OPENCLAW_2026_11_5") == "1"
# OpenClaw 2026.11.10 keeps the self-learning mode in the Skill Workshop
# plugin's config (the flag is set by the core's own version, above). The row
# keeps its name in the record, which names the job, not where it is kept.
WORKSHOP_MOVED = os.environ.get("CLAWBOX_OPENCLAW_2026_11_10") == "1"


def where(path):
    if WORKSHOP_MOVED and path == ("skills", "workshop", "autonomous", "mode"):
        return ("plugins", "entries", "skill-workshop", "config", "autonomous", "mode")
    return path


for path, literal, default in WANTED:
    if default is None and HEARTBEAT_RETIRED:
        continue
    # A box whose generation 2 is recorded is here only for the single-engine
    # rows: its three keys are the owner's, and a check-in they switched off since
    # must not be switched back on by a pass that came for something else.
    if migrated:
        break
    # A single-engine box never has these two switched ON by ClawBox.
    if quiet and ".".join(path) in SINGLE_ENGINE_KEYS:
        continue
    if not at_optout(current(where(path)), literal):
        continue
    flipped.append(".".join(path))
    if default is None:
        unset_heartbeat = True
    else:
        batch.append({"path": ".".join(where(path)), "value": default})

# The single-engine seed: once per box, into an absent key only. The row is
# recorded whatever the key held — the box has been judged, and an `auto` the
# owner sets later (or a key they remove) is theirs — and a row already there is
# never acted on again.
quieted = []
settled = list(KEYS)
if quiet:
    for (path, value), row in zip(SINGLE_ENGINE_OFF, SINGLE_ENGINE_ROWS):
        settled.append(row)
        if row in seeded or not absent(where(path)):
            continue
        quieted.append(".".join(path))
        batch.append({"path": ".".join(where(path)), "value": value})
print(json.dumps({"batch": batch, "unsetHeartbeat": unset_heartbeat, "flipped": flipped,
                  "quieted": quieted, "settled": settled}))
SEEDPY
)"
  if [ -n "$CLAWBOX_JOBS_PLAN" ]; then
    # Non-fatal like every other CLI call here: this is a blocking ExecStartPre,
    # and a box that keeps its opt-outs one more boot is far better than one
    # with no gateway. The next boot tries again, because nothing is recorded
    # until the writes land.
    #
    # GUARDED like every other Python call in this block (SEEDPY with `|| true`,
    # STATEPY inside an `if !`): under `set -euo pipefail` a failing reader here
    # aborted gateway-pre-start.sh outright, which as a blocking ExecStartPre
    # means NO GATEWAY — the one outcome this block's own policy refuses.
    #
    # The `|| true` alone is not enough. It removes the invariant that this
    # variable is `json.dumps` output, and a reader that fails can still have
    # written to stdout — a `sitecustomize` that prints leaves the banner in the
    # variable and an emptiness test does not fire. So the SHAPE is what is
    # checked, not the length: anything that is not a JSON array is "cannot tell
    # what to write", nothing is recorded, and the next boot tries again.
    CLAWBOX_JOBS_WRITES="$(printf %s "$CLAWBOX_JOBS_PLAN" | python3 -c 'import json,sys; print(json.dumps(json.load(sys.stdin)["batch"]))' || true)"
    case "$CLAWBOX_JOBS_WRITES" in
      "["*"]") ;;
      *) CLAWBOX_JOBS_WRITES="" ;;
    esac
    # The one key that is brought to its default by REMOVAL travels as a flag,
    # never as text: the path is a literal in the `config unset` below, so a
    # reader that failed with a banner on its stdout cannot hand the config
    # writer a path of its own making. Anything but the two spellings is the
    # same "cannot tell" as a malformed batch.
    CLAWBOX_JOBS_UNSET="$(printf %s "$CLAWBOX_JOBS_PLAN" | python3 -c 'import json,sys; print("1" if json.load(sys.stdin)["unsetHeartbeat"] is True else "0")' || true)"
    case "$CLAWBOX_JOBS_UNSET" in
      0|1) ;;
      *) CLAWBOX_JOBS_WRITES="" ;;
    esac
    if [ -z "$CLAWBOX_JOBS_WRITES" ]; then
      echo "  WARN: could not read the background-job plan; leaving the harness keys alone this boot" >&2
    else
      # The batch first, then the removal, each only when there is one; a boot
      # that lands one and not the other records nothing, and the next boot
      # finds the landed key no longer at its literal and retries only the rest.
      CLAWBOX_JOBS_OK=1
      if [ "$CLAWBOX_JOBS_WRITES" != "[]" ] \
        && ! timeout -k 5 90 "${OPENCLAW_RETRY:-/usr/bin/env}" "$OPENCLAW_BIN" config set --batch-json "$CLAWBOX_JOBS_WRITES" >/dev/null 2>&1; then
        CLAWBOX_JOBS_OK=0
      fi
      if [ "$CLAWBOX_JOBS_OK" = "1" ] && [ "$CLAWBOX_JOBS_UNSET" = "1" ] \
        && ! timeout -k 5 90 "${OPENCLAW_RETRY:-/usr/bin/env}" "$OPENCLAW_BIN" config unset agents.defaults.heartbeat.every >/dev/null 2>&1; then
        CLAWBOX_JOBS_OK=0
      fi
      if [ "$CLAWBOX_JOBS_OK" != "1" ]; then
        echo "  WARN: could not bring the OpenClaw 2 background jobs to their defaults; the box keeps its opt-outs until the next boot or until Settings is used" >&2
      else
        # What the writes WERE, for the log only: a batch can now carry a
        # single-engine box's `off` as well as a flip's `on`, and the line that
        # says "on" must not be printed over a write that switched things off.
        # Read off the plan like the two above and checked by shape; a reader
        # that fails says nothing rather than something untrue.
        CLAWBOX_JOBS_SAY="$(printf %s "$CLAWBOX_JOBS_PLAN" | python3 -c 'import json,sys; p=json.load(sys.stdin); print(("on" if p["flipped"] else "") + ("off" if p["quieted"] else "") or "none")' || true)"
        case "$CLAWBOX_JOBS_SAY" in
          on|onoff)
            echo "  Brought the OpenClaw 2 background jobs ClawBox had switched off back to their defaults — on; Settings → Advanced → What it does by itself switches any of them off"
            ;;
        esac
        case "$CLAWBOX_JOBS_SAY" in
          off|onoff)
            echo "  Single-engine box (CLAWBOX_SINGLE_ENGINE): self-learning's background review and memory dreaming are off by default — every chat shares one AI engine; Settings → Advanced → What it does by itself switches them on"
            ;;
        esac
        # RECORDED ONLY AFTER THE WRITES LANDED, and merged with what is there:
        # a flip that failed must be tried again next boot, and on a dual box
        # `register-mcp.sh` keeps its own keys in this file.
        if ! CLAWBOX_JOBS_PLAN="$CLAWBOX_JOBS_PLAN" \
          CLAWBOX_OPTOUT_STATE="$CLAWBOX_OPTOUT_STATE" python3 - <<'STATEPY'
import json, os, tempfile

path = os.environ["CLAWBOX_OPTOUT_STATE"]
GENERATION = 2
# RE-READ rather than reused from SEEDPY: on a dual box `register-mcp.sh`
# writes this file too, and neither half locks it, so the window is kept as
# narrow as it gets. TOTAL for the reason the reader is: this runs after writes
# that landed, and a record that cannot be used must not stop the recording of
# them, or the same flips are offered at every boot for ever.
try:
    with open(path, encoding="utf-8") as fh:
        record = json.load(fh)
except (OSError, ValueError, RecursionError):
    record = None
rows = record.get("seeded") if isinstance(record, dict) else None
generation = record.get("generation") if isinstance(record, dict) else None
# Rows are carried forward ONLY from a generation-2 record. At generation 2 the
# list means "brought to the default by this build", and a row carried over
# from the previous build's opt-out list would tell the other half of a dual
# box it was done when it had not yet looked. Nothing is lost by the drop: the
# flips are decided off the config's own values, never off the list.
keep = set()
if (isinstance(rows, list) and isinstance(generation, int)
        and not isinstance(generation, bool) and generation >= GENERATION):
    keep = {row for row in rows if isinstance(row, str)}
keep.update(json.loads(os.environ["CLAWBOX_JOBS_PLAN"])["settled"])

directory = os.path.dirname(path) or "."
os.makedirs(directory, exist_ok=True)
fd, tmp = tempfile.mkstemp(dir=directory, prefix=".background-optouts.", suffix=".tmp")
try:
    with os.fdopen(fd, "w") as fh:
        json.dump({"seeded": sorted(keep), "generation": GENERATION}, fh, indent=2)
        fh.write("\n")
    os.replace(tmp, path)
except Exception:
    try:
        os.unlink(tmp)
    except OSError:
        pass
    raise
STATEPY
        then
          echo "  WARN: could not record the background-job defaults; the next boot looks at the keys again (a switch the owner turns off meanwhile is judged as his)" >&2
        fi
      fi
    fi
  fi
fi

"${CLAWBOX_STEP:-:}" "Codex install and consent"
CODEX_SHOULD_LOAD="$NEEDS_CODEX_PLUGIN"
if [ "$CLAWBOX_OPENCLAW_V2" = "1" ] && [ "$CODEX_PLUGIN_ENABLED" = "1" ]; then
  CODEX_SHOULD_LOAD=1
fi
# Also check the nested peer-dep symlink. `openclaw plugins install
# codex` writes `<codex>/node_modules/openclaw -> <global openclaw>`
# alongside the package.json; if that symlink is missing or dangling
# (partial install, openclaw upgrade that cleared the nested
# node_modules, manual cleanup) the codex plugin loads but its
# top-level imports fail at runtime with:
#   Error: Cannot find package 'openclaw' imported from
#   .../@openclaw/codex/dist/shared-client-…js
# Checking only the package.json misses that broken state. `-e`
# follows symlinks, so it catches both "missing" and "dangling".
# `--force` on install rebuilds the symlink without reinstalling
# unnecessary content when the package directory is already there.
CODEX_PEER_DEP="$CODEX_PLUGIN_DIR/node_modules/openclaw/package.json"
CODEX_NEEDS_INSTALL=0
CODEX_INSTALL_REASON=""
if [ "$CODEX_SHOULD_LOAD" = "1" ]; then
  # The direct nested peer symlink is only one valid resolution shape. Trust a
  # positive registry dependency verdict across managed, project, and global
  # layouts; treating a healthy parent-resolved plugin as broken launches a
  # needless reinstall in ExecStartPre, which an updater restart can kill
  # mid-transaction and leave SQLite locked.
  if [ ! -f "$CODEX_PLUGIN_DIR/package.json" ] || {
    [ "$CODEX_REGISTRY_DEPS_OK" != "1" ] && [ ! -e "$CODEX_PEER_DEP" ];
  }; then
    CODEX_NEEDS_INSTALL=1
    CODEX_INSTALL_REASON="missing or peer-dep broken"
  elif [ -n "$OPENCLAW_TARGET" ]; then
    # Version-skew guard. Older builds ran `plugins install codex`, which
    # resolves @latest — so the codex plugin drifts ahead of the pinned core
    # and every Codex chat crashes with "_diagnosticRuntime.
    # createDiagnosticTraceContextFromActiveScope is not a function" (the
    # newer plugin calls a runtime API the pinned core doesn't expose).
    # Reinstall only when the BASE version actually differs.
    #
    # Republish-tolerant compare: npm republishes the SAME release with a
    # -N / -beta.N build suffix (2026.7.1 -> 2026.7.1-1 -> 2026.7.1-2). Those
    # share the same runtime API as their base version, so an exact-string
    # `!=` compare would flag `2026.7.1-1` vs pinned `2026.7.1` as a skew and
    # reinstall the plugin — synchronously, on the gateway boot path — on
    # EVERY boot. On a Jetson with slow/blocked npm that stalls startup and
    # the gateway never comes online ("Update failed / gateway still offline").
    # Strip the build suffix and compare only MAJOR.MINOR.PATCH: a real
    # API-skew (plugin 2026.7.2 vs core 2026.7.1) still triggers a reinstall,
    # a mere republish does not.
    CODEX_INSTALLED_VER=$(python3 -c "import json; print(json.load(open('$CODEX_PLUGIN_DIR/package.json')).get('version',''))" 2>/dev/null || echo "")
    CODEX_INSTALLED_BASE="${CODEX_INSTALLED_VER%%-*}"
    OPENCLAW_TARGET_BASE="${OPENCLAW_TARGET%%-*}"
    if [ "$CODEX_INSTALLED_BASE" != "$OPENCLAW_TARGET_BASE" ]; then
      CODEX_NEEDS_INSTALL=1
      CODEX_INSTALL_REASON="base version $CODEX_INSTALLED_VER != core target $OPENCLAW_TARGET"
    fi
  fi
fi
if [ "$CODEX_NEEDS_INSTALL" = "1" ]; then
  echo "  Installing/repairing @openclaw/codex runtime plugin ($CODEX_INSTALL_REASON)…"
  # Pin to the core target via the full scoped npm spec; fall back to the
  # bare alias only when the pin is unknown, so a needed repair still happens.
  # `npm:` names the registry: the core resolves a bare `@openclaw/codex@<v>` on
  # ClawHub only, which has no 2026.11.12 build while npm does.
  CODEX_SPEC="codex"
  [ -n "$OPENCLAW_TARGET" ] && CODEX_SPEC="npm:@openclaw/codex@$OPENCLAW_TARGET"
  CODEX_CAPABILITY_ARGS=()
  if [ "$CLAWBOX_OPENCLAW_V2" = "1" ]; then
    CODEX_CAPABILITY_ARGS=(--accept-capabilities)
  fi
  # Hard time-box this install. gateway-pre-start.sh runs as a BLOCKING
  # ExecStartPre for clawbox-gateway.service, so an npm install that hangs
  # (slow/blocked/offline registry on a Jetson) would keep the gateway from
  # ever reaching "listening" — which is exactly the "gateway won't start
  # after update" failure. Best-effort: if the install fails OR times out we
  # log a warning and let the gateway start anyway. Codex is one provider;
  # a degraded Codex is far better than a dead box, and the next boot (or a
  # manual `openclaw plugins install`) can still repair it.
  #
  # CAPTURED, not discarded (TASK-1088), exactly as the consent arm below has
  # been since TASK-785. The row this arm files said "the device may be offline"
  # on a box whose install had in fact been refused by a core that could not
  # open its own state store — a guess, sitting where the owner reads the cause,
  # over a failure the core had named. `clawbox_run_openclaw_capture` also adds
  # the `-k 5` every other timed CLI call here has.
  CODEX_INSTALL_RC=0
  clawbox_run_openclaw_capture 120 plugins install "$CODEX_SPEC" --force "${CODEX_CAPABILITY_ARGS[@]}" \
    || CODEX_INSTALL_RC=$?
  if [ "$CODEX_INSTALL_RC" = "0" ]; then
    echo "  Codex runtime plugin installed/repaired ($CODEX_SPEC)"
    clawbox_plugin_repair_clear codex
  else
    # NOT "gateway will still start" any more — see the "Booting WITHOUT a
    # plugin" block above for why that sentence was false under OpenClaw 2.
    CODEX_INSTALL_CAUSE="$(clawbox_plugin_cli_cause "openclaw plugins install" "$CODEX_INSTALL_RC" "$CLAWBOX_CLI_OUT")"
    echo "  WARN: 'openclaw plugins install $CODEX_SPEC' failed or timed out; booting without Codex.$CODEX_INSTALL_CAUSE"
    clawbox_plugin_boot_without codex install \
      "The ChatGPT (Codex) plugin could not be installed. The device may be offline, or the package registry unreachable.$CODEX_INSTALL_CAUSE" \
      "$CODEX_SPEC"
  fi
elif [ "$CLAWBOX_OPENCLAW_V2" = "1" ] && [ "$CODEX_SHOULD_LOAD" = "1" ]; then
  # OpenClaw 2 added declared-capability consent to managed plugins. A plugin
  # migrated from 2026.7 may already have the right package, peer dependency,
  # and version — so every repair check above passes — while its install record
  # has no accepted surface hash. The gateway then refuses readiness with
  # "Plugin codex requires capability consent" forever. `enable` is the
  # idempotent local operation for this exact state: it records the current
  # reviewed surface when needed and otherwise leaves an already-enabled,
  # already-consented plugin unchanged. Time-box because this is ExecStartPre.
  # A v1 install can leave Codex enabled even after the owner switches primary
  # auth to another provider. V2 verifies every enabled/default-enabled plugin
  # before opening its port, so consent it even when no Codex model is selected.
  # `-k 5` like every other timed CLI call here: plain `timeout` only sends
  # SIGTERM, and an `openclaw` that ignores it keeps running past the ceiling.
  # It is also what makes 137 reachable, which the classifier below reads the
  # same way as 124.
  CODEX_CONSENT_VERDICT=0
  CLAWBOX_CONSENT_DETAIL=""
  clawbox_plugin_consent_state codex || CODEX_CONSENT_VERDICT=$?
  if [ "$CODEX_CONSENT_VERDICT" = "0" ]; then
    CLAWBOX_CONSENT_DETAIL=" (the core already reports current consent; skipped enable)"
  elif [ "$CODEX_CONSENT_VERDICT" != "2" ]; then
    CODEX_CONSENT_RC=0
    # CAPTURED, not discarded (TASK-785): the core's own refusal is the only
    # thing that can tell the owner which failure this was, and the repair row
    # below is where he reads it.
    clawbox_run_openclaw_capture 60 plugins enable codex --accept-capabilities \
      || CODEX_CONSENT_RC=$?
    CODEX_CONSENT_OUT="$CLAWBOX_CLI_OUT"
    CODEX_CONSENT_VERDICT=0
    clawbox_plugin_consent_outcome codex "$CODEX_CONSENT_RC" || CODEX_CONSENT_VERDICT=$?
  fi
  if [ "$CODEX_CONSENT_VERDICT" = "0" ]; then
    echo "  Codex runtime plugin capabilities accepted/current$CLAWBOX_CONSENT_DETAIL"
    clawbox_plugin_repair_clear codex
  elif [ "$CODEX_CONSENT_VERDICT" = "2" ]; then
    # The core names the plugin but keeps no install record for it, so it can
    # neither report the consent nor refuse readiness over it — see the block
    # above for why that, and not anything `status` says, is what makes leaving
    # it enabled safe. Nothing is switched off and nothing is cleared: an
    # existing repair row is still the truest thing on the screen, and the next
    # boot or the Retry it offers resolves this.
    echo "  Codex runtime plugin capabilities are still unknown (the core keeps no consent record for this plugin); leaving it as it is"
  else
    echo "  WARN: could not confirm Codex plugin capabilities; booting without Codex"
    # The spec is the PINNED one or nothing, never the bare `codex` alias the
    # install arm above falls back to: a Retry that resolved `@latest` would
    # drift ahead of the runtime and crash every Codex chat. Codex pins to
    # `OPENCLAW_TARGET` (the release this box is being brought to) rather than
    # to `CLAWBOX_OPENCLAW_EFFECTIVE`, which is why it does not share the
    # channel plugins' spec builder.
    CODEX_CONSENT_SPEC=""
    [ -n "${OPENCLAW_TARGET:-}" ] && CODEX_CONSENT_SPEC="npm:@openclaw/codex@$OPENCLAW_TARGET"
    clawbox_plugin_boot_without codex consent \
      "The ChatGPT (Codex) plugin is installed but its capabilities could not be accepted, so the gateway would refuse to start with it enabled.$(clawbox_plugin_cli_cause "openclaw plugins enable" "${CODEX_CONSENT_RC:-}" "${CODEX_CONSENT_OUT:-}")" \
      "$CODEX_CONSENT_SPEC"
  fi
fi

"${CLAWBOX_STEP:-:}" "managed plugin consent"

# ── Capability consent for the OTHER ClawBox-managed plugins ────────────────
#
# The block above is the codex half of this, and has been here since OpenClaw 2
# added declared-capability consent. The gateway refuses readiness for ANY
# enabled plugin whose declared surface has not been consented to, and ClawBox
# installs four more: deepseek (the provider ClawBox AI rides on), discord and
# whatsapp (installed by the Settings panel when the owner asks for that
# channel) and clawbox-email-directives (ours, copied out of the checkout
# below). The other ClawBox plugin copied out of the checkout below —
# clawbox-path-guard — is deliberately NOT on the list under `MANAGED`: a
# plugin with no install record can never raise a capability-consent
# diagnostic, so there is nothing here to repair for it.
#
# WHY IT MATTERS THAT THIS IS THE BOOT PATH. src/lib/updater.ts repairs the same
# state from the gateway's journal, but only during an update. A box that is
# already down — the 2026-09-01 outage was exactly this, on discord — gets a
# reboot from its owner long before it gets an update, and every boot runs this
# script. Without this block the reboot changed nothing and the gateway came
# back to the same refusal (TASK-603).
#
# `enable` is the idempotent consent verb, as for codex: it records the current
# reviewed surface when needed and leaves an already-consented plugin alone.
# Only for entries openclaw.json ALREADY says to load, so this can never switch
# a channel on — a plugin the owner disabled stays disabled, and one he never
# asked for is never enabled by a boot script. Time-boxed and non-fatal,
# because this is a blocking ExecStartPre.
if [ "$CLAWBOX_OPENCLAW_V2" = "1" ]; then
  MANAGED_ENABLED_PLUGINS="$(python3 - "$OPENCLAW_CONFIG" <<'MANAGEDPY' || true
import json, sys
MANAGED = ("deepseek", "discord", "whatsapp", "clawbox-email-directives")


def canonical(name):
    """`@openclaw/discord` and `openclaw-discord` are the same plugin as `discord`.

    The registry keys a plugin under any of the three and `ensureChannelPlugin`
    enables it under whichever one it found, so matching the literal key would
    skip an enabled alias and leave the gateway blocked on its consent refusal.
    """
    for prefix in ("@openclaw/", "openclaw-"):
        if name.startswith(prefix):
            return name[len(prefix):]
    return name


try:
    with open(sys.argv[1], encoding="utf-8") as fh:
        entries = (json.load(fh).get("plugins") or {}).get("entries") or {}
except (OSError, json.JSONDecodeError):
    raise SystemExit(0)
if not isinstance(entries, dict):
    raise SystemExit(0)
# The CONFIGURED key is what `plugins enable` is given — the alias is the name
# the registry answers to — while MANAGED is matched on the canonical one.
for key, entry in entries.items():
    if not isinstance(key, str) or canonical(key) not in MANAGED:
        continue
    if isinstance(entry, dict) and entry.get("enabled") is True:
        print(key)
MANAGEDPY
)"
  for MANAGED_PLUGIN in $MANAGED_ENABLED_PLUGINS; do
    MANAGED_PLUGIN_VERDICT=0
    CLAWBOX_CONSENT_DETAIL=""
    clawbox_plugin_consent_state "$MANAGED_PLUGIN" || MANAGED_PLUGIN_VERDICT=$?
    if [ "$MANAGED_PLUGIN_VERDICT" = "0" ]; then
      CLAWBOX_CONSENT_DETAIL=" (the core already reports current consent; skipped enable)"
    elif [ "$MANAGED_PLUGIN_VERDICT" != "2" ]; then
      MANAGED_PLUGIN_RC=0
      clawbox_run_openclaw_capture 60 plugins enable "$MANAGED_PLUGIN" --accept-capabilities \
        || MANAGED_PLUGIN_RC=$?
      MANAGED_PLUGIN_OUT="$CLAWBOX_CLI_OUT"
      MANAGED_PLUGIN_VERDICT=0
      clawbox_plugin_consent_outcome "$MANAGED_PLUGIN" "$MANAGED_PLUGIN_RC" || MANAGED_PLUGIN_VERDICT=$?
    fi
    if [ "$MANAGED_PLUGIN_VERDICT" = "0" ]; then
      echo "  $MANAGED_PLUGIN plugin capabilities accepted/current$CLAWBOX_CONSENT_DETAIL"
      clawbox_plugin_repair_clear "$MANAGED_PLUGIN"
      continue
    fi
    if [ "$MANAGED_PLUGIN_VERDICT" = "2" ]; then
      # Same as the codex arm above: the core names this plugin but keeps no
      # install record for it — `clawbox-email-directives`, the one this script
      # copies out of the checkout rather than installing, is exactly this on a
      # box today — so the core can neither report its consent nor refuse
      # readiness over it. Change nothing, clear nothing, say which of the two
      # it is.
      echo "  $MANAGED_PLUGIN plugin capabilities are still unknown (the core keeps no consent record for this plugin); leaving it as it is"
      continue
    fi
    # The consent is not established — either `enable` refused outright, or it
    # was killed and the core does not report the consent as recorded. WHY it
    # said no decides what happens next, and the exit code alone cannot: it is
    # also non-zero for a config lock, a registry hiccup and the kill above,
    # none of which a 120 s npm install repairs. `Plugin not found: <id>`
    # is the core's own wording for the package not being on disk (verified
    # against the installed 2026.8.1 CLI), which is the state a core upgrade
    # leaves behind: plugin payloads live in npm project directories keyed to
    # the core GENERATION, so a bump strands everything installed under the old
    # one (TASK-602). The codex block above asks the same question of the
    # filesystem rather than of an exit code, for the same reason.
    #
    # TWO CARDS MEET HERE, and both of their answers are needed. TASK-602 says
    # a stranded payload is reinstalled from ClawBox's own pinned npm package;
    # TASK-606 says a plugin that still cannot be made loadable is switched off
    # so the gateway can start at all. So: try the reinstall when — and only
    # when — the refusal is the missing payload, and fall through to booting
    # without the plugin whenever that reinstall fails or the refusal was
    # something else. Keeping only one of the two would put back the failure the
    # other card exists to end.
    case "$MANAGED_PLUGIN_OUT" in
      *"Plugin not found"*)
        # The payload is gone, and only ClawBox's own npm packages may be
        # replaced here — which is the whole question `clawbox_managed_plugin_spec`
        # answers, and where the list of them lives.
        MANAGED_PLUGIN_SPEC="$(clawbox_managed_plugin_spec "$MANAGED_PLUGIN")"
        if [ -z "$MANAGED_PLUGIN_SPEC" ]; then
          # NOT switched off here: the block that owns this plugin runs later in
          # this same script and installs it properly, and it has its own
          # boot-without on failure. Disabling it now would have that block
          # write `enabled: true` back over a marker saying otherwise.
          echo "  WARN: the $MANAGED_PLUGIN payload is missing and ClawBox has no npm package of its own for it; its own installer owns that repair"
          continue
        fi
        # `clawbox_managed_plugin_spec` pins to the INSTALLED core, like the
        # deepseek block below and unlike the codex one above: this script never
        # installs the core, so on a box that pulled new ClawBox code before its
        # core update landed the pin file names a release the running runtime
        # cannot load. This is a BLOCKING ExecStartPre, so ONE 120 s install per
        # plugin is the whole budget — at most 6 minutes for the two ids above,
        # and only on a box whose gateway would not come up at all.
        CLAWBOX_CONSENT_STATES=""
        CLAWBOX_CONSENT_STATES_READY=0
        CLAWBOX_CONSENT_POSTWRITE_READY=0
        MANAGED_REINSTALL_RC=0
        clawbox_run_openclaw_capture 120 plugins install "$MANAGED_PLUGIN_SPEC" --force --accept-capabilities \
          || MANAGED_REINSTALL_RC=$?
        if [ "$MANAGED_REINSTALL_RC" = "0" ]; then
          echo "  $MANAGED_PLUGIN plugin payload reinstalled ($MANAGED_PLUGIN_SPEC)"
          clawbox_plugin_repair_clear "$MANAGED_PLUGIN"
          continue
        fi
        # The reinstall was the repair and it did not work, so readiness would
        # stay blocked on this entry. The marker carries the SPEC this script
        # tried, so the Settings Retry re-runs the pinned install rather than
        # resolving @latest — and, since TASK-1088, the install's own refusal,
        # which was thrown away here while the consent arm below kept its.
        echo "  WARN: could not reinstall the $MANAGED_PLUGIN plugin payload ($MANAGED_PLUGIN_SPEC); booting without it"
        clawbox_plugin_boot_without "$MANAGED_PLUGIN" install \
          "The plugin payload is missing and could not be reinstalled, so the gateway would refuse to start with it enabled.$(clawbox_plugin_cli_cause "openclaw plugins install" "$MANAGED_REINSTALL_RC" "$CLAWBOX_CLI_OUT")" \
          "$MANAGED_PLUGIN_SPEC"
        continue
        ;;
    esac
    if [ "$MANAGED_PLUGIN" = "clawbox-email-directives" ]; then
      # NOT switched off, and not marked. This one is OURS: it is copied out of
      # the checkout by the block ~450 lines below, which then writes
      # `enabled: true` unconditionally — so a disable here would be undone in
      # the same script run, leaving a marker that says `disabled: true` over a
      # config that says otherwise. It is also not a registry package: there is
      # nothing for a Retry to install. (Settings CAN render a row for a plugin
      # that is neither a provider nor a channel since TASK-738 — that half of
      # the old reason is gone; the two above are the ones that hold.)
      echo "  WARN: could not confirm $MANAGED_PLUGIN plugin capabilities; EMAIL: directives may reach channels" >&2
      continue
    fi
    # The 2026-09-01 outage was this branch, on discord: readiness refused,
    # `Restart=always`, and the start limit gone in a quarter of an hour.
    echo "  WARN: could not confirm $MANAGED_PLUGIN plugin capabilities; booting without it"
    # WITH THE CAUSE AND THE SPEC (TASK-785). The generic sentence explains the
    # consequence and is what the owner needs first; the core's own refusal is
    # what tells him — and the next person reading the row — whether this was a
    # locked registry, a missing payload or a verb killed at its deadline. The
    # spec is recorded for a consent row too: the row is the only description of
    # this failure that survives the boot, and an empty one made the row unable
    # to escalate to the install its own `Plugin not found` implies.
    clawbox_plugin_boot_without "$MANAGED_PLUGIN" consent \
      "The plugin is installed but its capabilities could not be accepted, so the gateway would refuse to start with it enabled.$(clawbox_plugin_cli_cause "openclaw plugins enable" "${MANAGED_PLUGIN_RC:-}" "${MANAGED_PLUGIN_OUT:-}")" \
      "$(clawbox_managed_plugin_row_spec "$MANAGED_PLUGIN")"
  done
fi

"${CLAWBOX_STEP:-:}" "plugin repair retry"

# ── Re-attempting a plugin a PREVIOUS boot switched off ─────────────────────
#
# TASK-785, and the half of TASK-606 that was missing. Every loop above visits
# only entries openclaw.json ALREADY says to load — which is exactly what a
# boot-without has just stopped being true. Measured on the OpenClaw box:
# `data/plugin-repair.json` held discord at `stage: consent`, `disabled: true`,
# written on 2026-09-06; the box was rebooted eighteen times and not one of
# those boots re-attempted it, while every boot happily consented the plugins
# that were still enabled. The owner's Retry then repaired it on the FIRST
# press — so a transient failure had been showing as "Needs repair" for three
# days, and the only thing standing between the box and its own repair was a
# click nobody knew to make. Probe-once, over a whole plugin.
#
# HARNESS FIRST, and there is no harness answer to borrow. Measured read-only
# against the pinned core (`OpenClaw 2026.8.1 (ea80657)`):
#   * `openclaw plugins enable <id> --accept-capabilities` — "Accept the
#     plugin's declared capabilities". THE consent verb, and what runs below.
#   * `openclaw plugins inspect <id> --json` — the report. For the stale row it
#     answered `status: disabled`, `activated: false`, with
#     `install.spec: @openclaw/discord@2026.8.1`.
#   * `openclaw plugins doctor` — "Report plugin load issues", and its only
#     option is `--json`. It diagnoses; it cannot consent or re-attempt.
#   * `openclaw plugins update --accept-capabilities` — accepts a WIDENED
#     surface while updating an installed plugin. A different operation, and it
#     would move the version this script pins.
# So nothing in the core retries a failed consent of its own accord: the
# re-attempt is ClawBox's to own, and it runs the CORE'S verb rather than
# writing consent by hand.
#
# ONLY WHAT CLAWBOX SWITCHED OFF, which `disabled: true` is the only record of.
# The updater already draws this exact line (`pluginConsentRepairIsAllowed` /
# `clawboxSwitchedPluginOff` in src/lib/updater.ts): an entry that is explicitly
# `false` is indistinguishable from a person running `openclaw plugins disable
# discord`, and a boot script that guessed would switch a channel on in its
# owner's name. A row with `disabled: false` records a failure over which this
# script changed nothing — the entry is off because he said so, and it stays off.
#
# ONE ROW PER BOOT, the one attempted longest ago. That is the whole bound, and
# it is what keeps this affordable in a blocking ExecStartPre under
# `TimeoutStartSec=600`: at most one `plugins enable` (60 s), one
# `plugins inspect --all --json` (60 s) and one `openclaw config set` write-back
# (60 s) — about 195 s of ceiling, seconds in practice, and nothing at all on a
# healthy box, where the reader prints nothing and the loop never runs. Ordering
# on `atMs` is also what stops a permanently broken row starving the others:
# every attempt, successful or not, restamps the row, so the next boot picks a
# different one. No payload reinstall here either — a re-attempt that hits
# `Plugin not found` re-files the row as the `install` it needs, with the pinned
# spec, and leaves that 120 s repair to the Retry and the updater, which have
# the budget for it. (The updater's half is `plugin-repair-after-update.ts`
# since TASK-1088: once per core it installs, for Codex and the DeepSeek
# provider — the journal-driven repair never saw a plugin this script had
# switched off, because the gateway does not refuse one that is off.)
#
# WEAKER PROOF THAN THE RETRY'S, on purpose and worth naming: this verifies
# against the cheap `plugins inspect --all --json` snapshot, while
# `src/app/setup-api/plugins/repair/route.ts` module-loads the plugin with
# `--runtime` and also demands `activated: true`. A plugin that loads but fails
# to activate for a reason that is not consent would be re-enabled here. That
# call costs tens of seconds on an Orin because it loads every enabled plugin,
# which a person waiting on a button can afford and an ExecStartPre cannot.
if [ "$CLAWBOX_OPENCLAW_V2" = "1" ]; then
  # Asked here, with the install block's own guard, so the reader below agrees
  # with that block about where a DeepSeek payload counts as present (see the
  # deepseek arm in it). Only while the record mentions deepseek at all, under
  # any spelling: a healthy box pays one grep.
  CLAWBOX_REPAIR_DEEPSEEK_ON_DISK=0
  if grep -q 'deepseek' "$CLAWBOX_PLUGIN_REPAIR_FILE" 2>/dev/null \
    && clawbox_deepseek_plugin_on_disk "$OPENCLAW_HOME_DIR"; then
    CLAWBOX_REPAIR_DEEPSEEK_ON_DISK=1
  fi
  CLAWBOX_REPAIR_REATTEMPT="$(CLAWBOX_REPAIR_MARKED_THIS_RUN="$CLAWBOX_REPAIR_MARKED_THIS_RUN" \
    CLAWBOX_REPAIR_DEEPSEEK_ON_DISK="$CLAWBOX_REPAIR_DEEPSEEK_ON_DISK" \
    python3 - "$OPENCLAW_CONFIG" "$CLAWBOX_PLUGIN_REPAIR_FILE" <<'REATTEMPTPY' || true
import json, os, sys

# `clawbox-email-directives` is deliberately NOT here, unlike the loop above:
# nothing can file a repairable row for it (its own arm returns before the
# boot-without) and `install_clawbox_hook_plugin` further down this script
# writes `enabled: true` over it unconditionally, so a re-attempt would be
# racing this same script run.
REATTEMPTABLE = ("deepseek", "discord", "whatsapp")
# `not-installed` is excluded on purpose. It records an entry an older core
# BUNDLED and this one does not, and the repair for it is installing a package
# nothing on this box has ever installed — which means accepting a plugin's
# declared capabilities for an owner who never chose it. That one waits for his
# press; see src/app/setup-api/plugins/repair/route.ts.
REATTEMPTABLE_STAGES = ("install", "consent")


def canonical(name):
    for prefix in ("@openclaw/", "openclaw-"):
        if name.startswith(prefix):
            return name[len(prefix):]
    return name


try:
    with open(sys.argv[1], encoding="utf-8") as fh:
        entries = (json.load(fh).get("plugins") or {}).get("entries") or {}
except (OSError, json.JSONDecodeError):
    raise SystemExit(0)
if not isinstance(entries, dict):
    raise SystemExit(0)
try:
    with open(sys.argv[2], encoding="utf-8") as fh:
        rows = json.load(fh)
except (OSError, json.JSONDecodeError):
    raise SystemExit(0)
if not isinstance(rows, dict):
    raise SystemExit(0)

# What THIS RUN has already filed a row for. Those failures are seconds old, not
# an earlier run's, and the verb that produced them has just been tried.
marked_this_run = {
    canonical(name)
    for name in os.environ.get("CLAWBOX_REPAIR_MARKED_THIS_RUN", "").split()
    if name
}

candidates = []
for key, row in rows.items():
    if not isinstance(row, dict):
        continue
    # The RECORD's own id wins over the map key, the same rule the TypeScript
    # reader uses: it is the spelling openclaw.json carries and the one the
    # config writes have to address.
    plugin_id = row.get("id")
    if not isinstance(plugin_id, str) or not plugin_id.strip():
        plugin_id = key
    if not isinstance(plugin_id, str) or canonical(plugin_id) not in REATTEMPTABLE:
        continue
    if canonical(plugin_id) in marked_this_run:
        continue
    # A DEEPSEEK ROW WITH NO PAYLOAD ON DISK IS THE INSTALL BLOCK'S (TASK-1206).
    # `plugins enable` cannot load a plugin that is not there — the core answers
    # "Plugin not found" every time — and it writes `enabled: true` before it
    # finds that out, so a box whose install kept failing (offline, or both
    # registries down) switched ClawBox AI's plugin on, watched it fail and
    # switched it off again on every start, a CLI cold start for nothing. The
    # deepseek install block further down is what brings the payload back, and
    # its success switches the entry on and clears this row itself (TASK-1302).
    # "On disk" is that block's own guard, `clawbox_deepseek_plugin_on_disk`:
    # a ClawHub payload, or an npm one of the running core's release.
    if canonical(plugin_id) == "deepseek" and os.environ.get("CLAWBOX_REPAIR_DEEPSEEK_ON_DISK") != "1":
        continue
    if row.get("disabled") is not True:
        continue
    stage = row.get("stage")
    if stage not in REATTEMPTABLE_STAGES:
        continue
    # The entry has to BE there and BE off. A row whose entry the owner has
    # since deleted is stale, and `plugins enable` would resurrect an entry he
    # removed; one that is already `true` is the enabled loop's, not this one's.
    #
    # FOUND BY THE CANONICAL ID, like the allowlist above and like every other
    # reader of this record (`clearPluginRepair`, `clawboxDisabledEntryId`,
    # `pluginConsentRepairIsAllowed`): `plugins.entries` can be keyed
    # `openclaw-discord` where the row says `discord`, and an exact lookup would
    # answer "no entry" and skip the row for ever without saying why.
    # THE EXACT KEY FIRST, the canonical scan only as a fallback. Every writer
    # files the row under the key `plugins.entries` carries, so an exact match
    # IS the intended entry — and a config that somehow held both spellings
    # would otherwise be resolved by whichever one JSON happened to list first,
    # which is not a rule anybody chose.
    entry_key = plugin_id if plugin_id in entries else None
    if entry_key is None:
        for entry_name in entries:
            if isinstance(entry_name, str) and canonical(entry_name) == canonical(plugin_id):
                entry_key = entry_name
                break
    if entry_key is None:
        continue
    entry = entries[entry_key]
    if not isinstance(entry, dict) or entry.get("enabled") is not False:
        continue
    # AND ADDRESSABLE UNDER ONE NAME. Everything downstream takes a single id
    # and uses it for both halves of the repair: `plugins enable` and the
    # `config set` write-back address the CONFIGURED key (this script's own rule
    # — "the CONFIGURED key is what `plugins enable` is given", above), while
    # `clawbox_plugin_repair_clear` deletes the record row by its exact key. On
    # every writer today those are the same string. If they ever diverge,
    # enabling by the row id would write a SECOND entry under the other
    # spelling, so this says so and leaves the row for the Retry, which
    # canonicalises both sides itself.
    if entry_key != plugin_id:
        print(
            f"  WARN: the {plugin_id} repair row and its config entry {entry_key} are keyed "
            "differently; leaving this one to the Retry in Settings",
            file=sys.stderr,
        )
        continue
    at_ms = row.get("atMs")
    candidates.append(((at_ms if isinstance(at_ms, (int, float)) else 0), plugin_id, stage))

# OLDEST FIRST, and only one: the bound and the anti-starvation rule in one
# line. `plugin_id` breaks a tie so two boots of the same box agree.
if candidates:
    candidates.sort(key=lambda row: (row[0], row[1]))
    print(f"{candidates[0][2]} {candidates[0][1]}")
REATTEMPTPY
)"
  # `<stage> <id>`, or nothing at all. Split with `read` rather than `set --`,
  # which would clobber this script's own positional parameters.
  REPAIR_STAGE=""
  REPAIR_PLUGIN=""
  read -r REPAIR_STAGE REPAIR_PLUGIN <<< "$CLAWBOX_REPAIR_REATTEMPT"
  if [ -n "$REPAIR_PLUGIN" ]; then
    echo "  Re-attempting the $REPAIR_PLUGIN plugin a previous boot switched off…"
    REPAIR_RC=0
    clawbox_run_openclaw_capture 60 plugins enable "$REPAIR_PLUGIN" --accept-capabilities \
      || REPAIR_RC=$?
    REPAIR_OUT="$CLAWBOX_CLI_OUT"
    REPAIR_VERDICT=0
    CLAWBOX_CONSENT_DETAIL=""
    clawbox_plugin_consent_outcome "$REPAIR_PLUGIN" "$REPAIR_RC" || REPAIR_VERDICT=$?
    if [ "$REPAIR_VERDICT" = "0" ]; then
      # AN EXIT CODE IS NOT THE OUTCOME, and it matters more here than anywhere
      # else in this script: the loops above only consent a plugin that was
      # ALREADY enabled, while this one turns one back ON. A `plugins enable`
      # that exited 0 without the consent landing would hand the gateway the
      # readiness refusal the previous boot switched this entry off to avoid.
      #
      # So the core is asked again, against a snapshot taken AFTER the write —
      # the preflight's predates it and describes a plugin that was still
      # disabled. That also means this verification depends on `plugins enable`
      # having written `plugins.entries.<id>.enabled` first: the states reader
      # skips a plugin the report does not call `loaded`, and `status` is the
      # config's own enablement bit under another name. It does write it, and
      # first — the "PROVED" block above is built on that same ordering — and if
      # a core ever stopped, this answers "could not confirm" and changes
      # nothing, which is the safe direction.
      CLAWBOX_CONSENT_STATES=""
      CLAWBOX_CONSENT_STATES_READY=0
      REPAIR_STATE=0
      clawbox_plugin_consent_state "$REPAIR_PLUGIN" || REPAIR_STATE=$?
      if [ "$REPAIR_STATE" != "0" ]; then
        # ONE answer succeeds — the core's own "adjudicated, and no consent
        # diagnostic" — and every other one puts the plugin back where the
        # previous boot left it. That is this file's existing rule ("never
        # leaves an unresolved plugin enabled": a readiness refusal burns
        # StartLimitBurst=20 and the unit is then FAILED, not retried), and it
        # binds hardest here because this is the only block that turns a plugin
        # ON. Nothing is lost by the strictness: the box ends the boot exactly
        # as it started it, the badge still says the true thing, and the next
        # boot asks again.
        if [ "$REPAIR_STATE" = "1" ]; then
          REPAIR_DETAIL="The core still reports it as requiring capability consent after a fresh attempt."
        else
          REPAIR_DETAIL="The core could not confirm the consent after a fresh attempt."
        fi
        # The row keeps its own stage, so the sentence has to match it: an
        # `install` row re-filed with "the plugin is installed" would contradict
        # itself, over a Retry that is about to reinstall the payload.
        if [ "$REPAIR_STAGE" = "install" ]; then
          REPAIR_LEAD="The plugin could not be made loadable, so the gateway would refuse to start with it enabled."
        else
          REPAIR_LEAD="The plugin is installed but its capabilities could not be accepted, so the gateway would refuse to start with it enabled."
        fi
        echo "  WARN: could not confirm $REPAIR_PLUGIN plugin capabilities after the re-attempt" >&2
        clawbox_plugin_reattempt_failed "$REPAIR_PLUGIN" "$REPAIR_STAGE" \
          "$REPAIR_LEAD $REPAIR_DETAIL" \
          "$(clawbox_managed_plugin_row_spec "$REPAIR_PLUGIN")"
      else
        # `clawbox_plugin_repair_clear` is the whole repair from here: the row
        # says ClawBox switched this entry off, so it writes `enabled: true`
        # back, PROVES it against the file, and only then removes the badge.
        echo "  $REPAIR_PLUGIN plugin capabilities accepted on the re-attempt$CLAWBOX_CONSENT_DETAIL"
        clawbox_plugin_repair_clear "$REPAIR_PLUGIN"
      fi
    else
      # It still will not consent. `plugins enable` writes
      # `plugins.entries.<id>.enabled` BEFORE it loads the gateway SDK and can
      # fail, so the entry may now be ON over a plugin that does not load —
      # which is the readiness refusal the previous boot switched it off to
      # avoid. `clawbox_plugin_reattempt_failed` puts the box back exactly where
      # that boot left it and refreshes the row with this attempt's own cause.
      #
      # THE STAGE IS THE ROW'S, not this branch's. Only `Plugin not found` — the
      # core's own wording for a payload that is not on disk — licenses changing
      # it, and only ever upwards: a row filed as `install` that were rewritten
      # `consent` would send every future Retry to `plugins enable`
      # (route.ts branches on the stage) instead of the `plugins install --force`
      # that is its repair, and the badge could then never clear.
      case "$REPAIR_OUT" in
        *"Plugin not found"*)
          REPAIR_STAGE=install
          REPAIR_DETAIL="The plugin payload is not installed on this core, so the gateway would refuse to start with it enabled."
          ;;
        *)
          # THE SENTENCE FOLLOWS THE STAGE THE ROW KEEPS, the same rule as the
          # verification arm above. An `install` row re-filed as "the plugin is
          # installed but its capabilities could not be accepted" contradicts
          # itself on the one screen the owner reads, over a Retry that is about
          # to reinstall the payload.
          if [ "$REPAIR_STAGE" = "install" ]; then
            REPAIR_DETAIL="The plugin could not be made loadable, so the gateway would refuse to start with it enabled."
          else
            REPAIR_DETAIL="The plugin is installed but its capabilities could not be accepted, so the gateway would refuse to start with it enabled."
          fi
          ;;
      esac
      echo "  WARN: could not confirm $REPAIR_PLUGIN plugin capabilities on the re-attempt" >&2
      clawbox_plugin_reattempt_failed "$REPAIR_PLUGIN" "$REPAIR_STAGE" \
        "$REPAIR_DETAIL$(clawbox_plugin_cli_cause "openclaw plugins enable" "$REPAIR_RC" "$REPAIR_OUT")" \
        "$(clawbox_managed_plugin_row_spec "$REPAIR_PLUGIN")"
    fi
  fi
fi

"${CLAWBOX_STEP:-:}" "Codex auth mirror"
# Codex reads its ChatGPT session from a Codex CLI-style auth.json. Without
# one the app-server falls back to api.openai.com with no bearer -> 401
# "Missing bearer or basic authentication in header", which is what users hit
# as "codex is unusable" on a ChatGPT-subscription box. Two things have to
# line up, and on current cores neither did:
#
#   1. WHERE the app-server reads it. Codex 2026.6.x used the shared
#      ~/.codex. OpenClaw 2026.7.x spawns the app-server with
#      CODEX_HOME=<agentDir>/codex-home (confirmed from the live process
#      environment), so a credential that exists only in ~/.codex is never
#      seen. Mirror it into every agent's codex-home.
#   2. WHERE we read the profile from. The tokens used to live in
#      agents/<id>/agent/auth-profiles.json; on 2026.7.x they moved into the
#      auth_profile_store table of openclaw-agent.sqlite, so the old
#      JSON-only lookup silently found nothing and wrote no credential at all.
#
# THE MIRRORS MUST NOT CARRY refresh_token. ChatGPT OAuth refresh tokens are
# single-use and rotating: the whole family dies the moment two holders each
# present one ("refresh_token has already been used", HTTP 401
# refresh_token_reused). 3.1.11 shipped the mirrors WITH the refresh token,
# which gave the box two independent rotators — core (owner of the OAuth flow,
# persists to openclaw-agent.sqlite) and the Codex app-server binary, which
# rotates whatever sits in its CODEX_HOME. Boxes worked for a few hours and
# then died. See #278.
#
# So: core stays the single rotator, and the mirrors are access-token-only,
# read-only copies. They are REWRITTEN on every boot (not write-if-missing)
# so they track core's current token instead of decaying, and so boxes already
# poisoned by 3.1.11 self-heal on the next restart. Between boots
# clawbox-codex-auth-sync.timer keeps them fresh -- an access token expires in
# about an hour, far short of a reboot interval.
#
# A user-supplied OPENAI_API_KEY in ~/.codex/auth.json is preserved: that is
# the API-key path, which core reads from this file and which has no rotation
# problem.
if [ "$NEEDS_CODEX_PLUGIN" = "1" ]; then
  # Credentials written by the setup wizard can land only in the legacy
  # <agentDir>/auth-profiles.json, while core 2026.7.x resolves auth from the
  # auth_profile_store table of openclaw-agent.sqlite. When that happens core
  # attaches no profile (`profile=-` in the log), sends no bearer, and every
  # turn 401s while the UI still shows the provider as connected. Migrate
  # first, so the mirror below reads a populated store.
  AUTH_PROFILE_MIGRATION="$CLAWBOX_ROOT/scripts/migrate-auth-profiles.js"
  # v1 only: the script copies legacy auth-profiles.json entries into the
  # auth_profile_store table of openclaw-agent.sqlite — a table OpenClaw 2
  # retired (state/openclaw.sqlite's config_machine_state records
  # auth.sharedStore = state-db, and migration_sources shows the move).
  # Writing it on a gen-2 box recreates exactly the legacy state doctor
  # migrates away from; core owns its own store there.
  if [ "$CLAWBOX_OPENCLAW_V2" != "1" ] && [ -f "$AUTH_PROFILE_MIGRATION" ]; then
    node "$AUTH_PROFILE_MIGRATION" "$OPENCLAW_HOME_DIR" || true
  fi

  CODEX_AUTH_MIRROR="$CLAWBOX_ROOT/scripts/codex-auth-mirror.js"
  if [ -f "$CODEX_AUTH_MIRROR" ]; then
    node "$CODEX_AUTH_MIRROR" "$OPENCLAW_HOME_DIR" "$HOME/.codex/auth.json" || true
  else
    echo "  WARN: $CODEX_AUTH_MIRROR missing; Codex credential mirrors not synced"
  fi
fi

"${CLAWBOX_STEP:-:}" "embeddings and memory helpers"
# Semantic memory embeddings default. OpenClaw's memory search defaults to
# OpenAI embeddings, which need an OPENAI_API_KEY many boxes don't have
# (ChatGPT-OAuth / DeepSeek users) — surfacing after updates as
# "Semantic memory search is still offline ... missing OpenAI provider
# auth/API-key access", and on the boxes that do have a key it means every
# indexed note is embedded by a third party. scripts/ensure-local-embeddings.sh
# fetches the local model if it is missing, points memory.search at the
# embedder behind the web server's local-AI proxy (only when the provider is
# unset/"auto"/the old ollama one/already ours, so a deliberate remote setup
# stays), and forces the reindex the provider change requires.
#
# Launched DETACHED on purpose: this is a blocking ExecStartPre, and the script
# waits for the web server's proxy, which may still be starting beside this
# gateway. The script takes its own lock, so overlapping restarts do not stack
# up. `--no-download`, since 2026-09-15: the 639 MB GGUF is the owner's click
# in Settings → Local AI, and a gateway start wires memory search to a model
# that is already on the box or leaves it alone — it fetched the model on its
# own before, mid-update at 15:10:41 on the day this was measured.
#
# And NOT AT ALL while an in-app update owns the box. The updater marks that
# on DISK — `update_in_progress` (src/lib/update-lock.ts) for the run, and
# `update_needs_continuation` (src/lib/updater.ts) across the reboot it
# performs — precisely so a process that is not the updater's can read it, and
# this one is not: the gateway is restarted several times inside an update,
# and a helper detached from each of those starts raced the update's own
# `openclaw config set` for the config file. A grep, not a JSON parse: the
# store is `"key": value` from JSON.stringify, and a python start on every
# gateway boot for one boolean is not worth it. A store that cannot be read
# answers "no update" — the helper is harmless on a box with no update.
update_owns_box() {
  local store="${CLAWBOX_DEVICE_STORE:-$CLAWBOX_ROOT/data/config.json}"
  [ -r "$store" ] || return 1
  grep -Eq '"update_in_progress"[[:space:]]*:[[:space:]]*true' "$store" && return 0
  grep -Eq '"update_needs_continuation"[[:space:]]*:[[:space:]]*"[^"]+"' "$store"
}
# --- rebuild the memory index while nothing owns it -------------------------
# A write that changes the embedding identity leaves the existing index foreign
# and search fail-closed, and the rebuild needs exclusive offline state: it can
# only run here, in ExecStartPre, before the gateway starts. The detached
# post-start helper can never own it — it tried three times on 2026-12-05,
# failed three times, and left the marker set for a hand-run sudo rebuild.
# A few minutes of slower boot, once, beats a box whose memory search answers
# nothing until someone notices. TimeoutStartSec is raised by drop-in 30-memory-reindex.conf.
MEMORY_STATE="$CLAWBOX_ROOT/data/local-embeddings.state"
MEMORY_REINDEX_LOG="$CLAWBOX_ROOT/data/memory-reindex.log"
if [ -f "$MEMORY_STATE" ] && ! update_owns_box && grep -Eq '^reindex_pending=1$' "$MEMORY_STATE"; then
  # 25 min, not the unit's full 30: the rebuild is one step of a long ExecStartPre
  # and systemd's TimeoutStartSec is the whole thing's budget, not this step's.
  # At equal values systemd SIGKILLs the pre-start at the deadline before `timeout`
  # can return 124 and let the run finish its warn-and-continue path, so a slow
  # rebuild took the gateway down with it instead of leaving it up and
  # fail-closed. The 5 minutes left over cover the rest of pre-start and the kill
  # window.
  # And never past what the unit really allows: a unit without the raise (an x64
  # PC installed before it, whose updates do not rewrite the unit, or a Jetson
  # whose drop-in step failed) still kills ExecStartPre at 600 s, and a rebuild
  # bounded past that would die with it on every restart while the marker stays
  # set. Under a minute left, the marker stays set for a start that has room.
  _mr_unit_s=0
  for _mr_t in $(systemctl show "${CLAWBOX_GATEWAY_UNIT:-clawbox-gateway.service}" -p TimeoutStartUSec --value 2>/dev/null); do
    if [ "$_mr_t" = infinity ]; then _mr_unit_s=86400
    elif [[ "$_mr_t" =~ ^([0-9]+)(h|min|s)$ ]]; then
      case "${BASH_REMATCH[2]}" in h) _mr_mul=3600 ;; min) _mr_mul=60 ;; *) _mr_mul=1 ;; esac
      _mr_unit_s=$(( _mr_unit_s + 10#${BASH_REMATCH[1]} * _mr_mul ))
    fi
  done
  [ "$_mr_unit_s" -gt 0 ] || _mr_unit_s=600
  "${CLAWBOX_ELAPSED:-:}"
  _mr_budget=$(( _mr_unit_s - 300 - ${CLAWBOX_PRESTART_ELAPSED_S:-0} ))
  [ "$_mr_budget" -le 1500 ] || _mr_budget=1500
  # The marker is read, rebuilt and cleared only under the embeddings helper's
  # own lock (ensure-local-embeddings.sh, fd 9 + flock -n). The helper sets it
  # BEFORE it writes the new provider config and reads it again after: a clear
  # from here in between rebuilds the old provider's index and tells the helper
  # nothing is owed. Lock busy: the marker stays for a later start. The rebuild
  # does not inherit fd 9, and the lock is let go before the helper is started
  # below.
  if [ "$_mr_budget" -lt 60 ]; then
    echo "  memory index rebuild owed, but the gateway's ${_mr_unit_s}s start budget has no room for it; it stays pending for a later start"
  elif ! { exec 9>>"$MEMORY_STATE.lock"; } 2>/dev/null || ! flock -n 9; then
    echo "  memory index rebuild owed, but the local embeddings lock ($MEMORY_STATE.lock) is busy or cannot be taken; it stays pending for a later start"
  elif ! grep -Eq '^reindex_pending=1$' "$MEMORY_STATE"; then
    echo "  memory index rebuild no longer owed: it was rebuilt before this start took the lock"
  # Only through the box's own embedder. The helper sets the marker BEFORE it
  # writes the local settings and keeps it when that write fails or does not
  # land, so a marker alone does not say what the config embeds with: a forced
  # rebuild would send every note to whatever it names (an unset provider that
  # resolves to a cloud one, or one the owner chose since). The helper itself
  # answers (--check-only, its own read-back, of the file this rebuild reads);
  # no answer is a no. Then nothing is rebuilt or counted and the marker stays.
  elif ! OPENCLAW_CONFIG="$OPENCLAW_CONFIG" "$SCRIPT_DIR/ensure-local-embeddings.sh" --check-only </dev/null >/dev/null 2>&1 9>&-; then
    echo "  memory index rebuild owed, but the memory-search settings are not on the local embedder yet; the embeddings helper finishes it"
  # Two attempts that did not finish and a store that needs longer than the
  # budget would cost every later start (reboot, Restart=always) the same wait,
  # forever: from then on starts skip it. The count lives in the state file and
  # is cleared by a successful rebuild. The helper's state_write rewrites that
  # file whole, so every marker it sets drops the count: a new marker is owed
  # two attempts of its own.
  elif _mr_fails=$(sed -n 's/^reindex_prestart_failures=\([0-9]\{1,4\}\)$/\1/p' "$MEMORY_STATE" | head -1); [ "${_mr_fails:-0}" -ge 2 ]; then
    echo "  memory index rebuild owed, but skipped: it did not finish in $_mr_fails earlier starts (failed, timed out or cut off). Memory search stays fail-closed until a rebuild succeeds. To rebuild by hand, stop the gateway and run as $(id -un 2>/dev/null || echo clawbox): env -u OPENCLAW_HOME OPENCLAW_CONFIG_PATH=$OPENCLAW_CONFIG OPENCLAW_STATE_DIR=$OPENCLAW_STATE_DIR $OPENCLAW_BIN memory index --force, then set reindex_pending=0 in $MEMORY_STATE; or delete its reindex_prestart_failures line and the next start tries again"
  else
    # Counted before it runs and cleared only by a success, so a start cut off
    # mid-rebuild (a power cut or a stop during the long boot) counts as well.
    # $a before the delete: the old count is often the last line, and d ends its cycle.
    _mr_fails=$(( 10#${_mr_fails:-0} + 1 ))
    sed -i -e "\$a reindex_prestart_failures=$_mr_fails" -e '/^reindex_prestart_failures=/d' "$MEMORY_STATE" 2>/dev/null \
      || echo "  WARN: this rebuild attempt could not be counted in $MEMORY_STATE"
    echo "  memory index rebuild owed: rebuilding before the gateway takes state (attempt $_mr_fails, up to ${_mr_budget}s, log: $MEMORY_REINDEX_LOG)"
    if ! timeout -k 10 "$_mr_budget" "${OPENCLAW_RETRY:-/usr/bin/env}" "$OPENCLAW_BIN" memory index --force </dev/null >>"$MEMORY_REINDEX_LOG" 2>&1 9>&-; then
      echo "  WARN: memory index rebuild failed (attempt $_mr_fails; after 2, later starts skip it); memory search stays fail-closed until a rebuild succeeds (log: $MEMORY_REINDEX_LOG)"
    elif sed -i -e 's/^reindex_pending=.*/reindex_pending=0/' -e '/^reindex_prestart_failures=/d' "$MEMORY_STATE" 2>/dev/null; then
      echo "  memory index rebuilt"
    else
      echo "  WARN: memory index rebuilt, but reindex_pending could not be cleared in $MEMORY_STATE; the next start rebuilds it again"
    fi
  fi
  exec 9>&-
fi
LOCAL_EMBEDDINGS="$SCRIPT_DIR/ensure-local-embeddings.sh"
LOCAL_EMBEDDINGS_LOG="$CLAWBOX_ROOT/data/local-embeddings.log"
if update_owns_box; then
  echo "  Local embeddings check skipped: an update owns this box (the next gateway start after it runs the check)"
elif [ -x "$LOCAL_EMBEDDINGS" ]; then
  mkdir -p "$(dirname "$LOCAL_EMBEDDINGS_LOG")" 2>/dev/null || true
  # It runs while this gateway starts: told so, it writes the config only once
  # the gateway has started (a write inside startup admission is exit 78).
  CLAWBOX_AFTER_GATEWAY_START=1 setsid nohup "$LOCAL_EMBEDDINGS" --no-download >>"$LOCAL_EMBEDDINGS_LOG" 2>&1 &
  echo "  Local embeddings check running in the background (see $LOCAL_EMBEDDINGS_LOG)"
else
  echo "  WARN: $LOCAL_EMBEDDINGS missing; semantic memory keeps whatever embeddings provider is configured"
fi

# After a start-loop recovery (the start-guard at the top of this script) the
# core's restart-loop breaker holds channel auto-start back on the recovered
# start — the failed starts before it were unclean boots — so Telegram, Discord
# and the rest stay silent while chat in the app works. The core lifts it itself
# once the gateway has run through the breaker's window. `breaker-watch` follows
# that in the gateway's own output after this start, records in
# data/openclaw-start-guard.json whether channels are still held back (the
# owner's notice says so), and only if the core has not lifted it in time starts
# them with the core's own manual override (`openclaw gateway call
# channels.start`). Detached for the same reason as the rebuild below, so it dies
# with this unit's cgroup when the gateway is stopped; the next start looks
# again for as long as the record asks (`"watch": true`).
CLAWBOX_START_GUARD_RECORD="$CLAWBOX_ROOT/data/openclaw-start-guard.json"
BREAKER_WATCH_LOG="$CLAWBOX_ROOT/data/openclaw-breaker-watch.log"
if [ "${CLAWBOX_OPENCLAW_2026_10:-0}" = "1" ] && [ -f "$CLAWBOX_START_GUARD_RECORD" ] \
   && grep -Eq '"watch"[[:space:]]*:[[:space:]]*true' "$CLAWBOX_START_GUARD_RECORD" \
   && [ -f "$SCRIPT_DIR/openclaw-db-maintenance.py" ]; then
  mkdir -p "$(dirname "$BREAKER_WATCH_LOG")" 2>/dev/null || true
  setsid nohup python3 -I "$SCRIPT_DIR/openclaw-db-maintenance.py" breaker-watch \
    --data-dir "$CLAWBOX_ROOT/data" \
    --config "$OPENCLAW_CONFIG" \
    --openclaw-bin "$OPENCLAW_BIN" \
    --unit "${CLAWBOX_GATEWAY_UNIT:-clawbox-gateway.service}" \
    --gateway-port "${GATEWAY_PORT:-18789}" >>"$BREAKER_WATCH_LOG" 2>&1 &
  echo "  Restart-loop breaker watch running in the background once the gateway is up (see $BREAKER_WATCH_LOG)"
fi

# The one memory-index rebuild the defaults block in the config pass above asked
# for (CLAWBOX_MEMORY_REBUILD_RECORD): `openclaw memory reset --yes`, then
# `openclaw memory index --force`, once, after this gateway has started. Detached
# for the same reason as the embeddings check above, and it waits on its own
# while an update owns the box rather than being skipped — every gateway start
# inside an update would otherwise skip it, and vector search stays paused until
# it runs. It is niced, takes the embeddings check's lock (so the two forced
# reindexes never overlap), bounds each command, and dies with this unit's
# cgroup if the gateway is stopped; an unfinished rebuild stays pending for the
# next start.
CLAWBOX_DB_MAINTENANCE="$SCRIPT_DIR/openclaw-db-maintenance.py"
MEMORY_REBUILD_LOG="$CLAWBOX_ROOT/data/openclaw-memory-rebuild.log"
if [ "${CLAWBOX_OPENCLAW_2026_10:-0}" = "1" ] && [ -f "$CLAWBOX_MEMORY_REBUILD_RECORD" ] \
   && grep -Eq '"pending"[[:space:]]*:[[:space:]]*true' "$CLAWBOX_MEMORY_REBUILD_RECORD" \
   && [ -f "$CLAWBOX_DB_MAINTENANCE" ]; then
  mkdir -p "$(dirname "$MEMORY_REBUILD_LOG")" 2>/dev/null || true
  setsid nohup python3 -I "$CLAWBOX_DB_MAINTENANCE" memory-rebuild \
    --data-dir "$CLAWBOX_ROOT/data" \
    --state-dir "$OPENCLAW_STATE_DIR" \
    --config "$OPENCLAW_CONFIG" \
    --openclaw-bin "$OPENCLAW_BIN" \
    --device-store "$CLAWBOX_DEVICE_STORE" \
    --gateway-port "${GATEWAY_PORT:-18789}" >>"$MEMORY_REBUILD_LOG" 2>&1 &
  echo "  Memory index rebuild running in the background once the gateway is up (see $MEMORY_REBUILD_LOG)"
fi

"${CLAWBOX_STEP:-:}" "MCP registration"
# Ensure the per-install MCP bearer token exists and is wired into the
# openclaw MCP server registration. The token lets the MCP subprocess
# (mcp/clawbox-mcp.ts) authenticate back to /setup-api/* on port 80 —
# without it, proxy.ts 307s every tool call to /login: POSTs
# surface as 405 ("Method Not Allowed" on the GET-only login route)
# and GETs receive the login HTML page that JSON.parse chokes on
# ("Failed to parse JSON"). See src/lib/mcp-token.ts for the matching
# verifier. production-server.js also seeds this file at Next.js boot;
# we mirror that here so the gateway can register the MCP server even
# if it comes up before clawbox-setup on a fresh boot.
MCP_TOKEN_FILE="$CLAWBOX_ROOT/data/.mcp-token"
# One writer, used by the seed below and by the re-harden beneath it, so the two
# cannot drift on entropy source or on mode. `umask 077` rather than a chmod
# afterwards: the file must never exist readable, and on the re-harden path
# chmod is precisely what has just failed.
mcp_write_token() {
  if command -v openssl >/dev/null 2>&1; then
    ( umask 077; openssl rand -hex 32 > "$1" ) 2>/dev/null
  else
    ( umask 077; head -c 32 /dev/urandom | od -An -tx1 | tr -d ' \n' > "$1" ) 2>/dev/null
  fi
}
# `{ ...; } 2>/dev/null` rather than `wc ... 2>/dev/null`: a failed INPUT
# redirect is reported by the shell, not by wc, so the narrower form printed a
# bare "Permission denied" into the journal for a token this uid cannot read --
# a line that reads like the boot failing, immediately before the block below
# repairs it.
if [ ! -s "$MCP_TOKEN_FILE" ] || [ "$( { wc -c < "$MCP_TOKEN_FILE"; } 2>/dev/null || echo 0 )" -lt 32 ]; then
  # Every write here is guarded so a full or read-only filesystem cannot abort
  # the boot. Nothing is lost by falling through: the token's readability and
  # length are checked below, and that check is the deliberate hard failure.
  mkdir -p "$(dirname "$MCP_TOKEN_FILE")" 2>/dev/null || true
  mcp_write_token "$MCP_TOKEN_FILE" || true
fi
# Re-harden mode unconditionally: chmod only ran on the regeneration
# path before, so a file with drifted permissions (manual edit, upgrade
# from a pre-0600 build) would keep being trusted as-is. The bearer
# is the sole /setup-api/* credential.
# Guarded: this runs on EVERY boot, and the file is also seeded by
# production-server.js. One created under another uid (a root update step, a
# manual repair) makes chmod return EPERM, and an unguarded failure here cost
# the box its gateway on every boot from then on. TASK-657.
chmod 600 "$MCP_TOKEN_FILE" 2>/dev/null || true
# But the MODE is the outcome, not chmod's exit code -- and the outcome has two
# halves, both of which grading the literal string "600" got wrong:
#
#   * can anyone ELSE read it? A file this uid cannot chmod whose mode carries
#     group/other bits hands the sole /setup-api/* credential to every local
#     user on the box. 0644 is what root's umask gives a bare
#     `openssl rand > file`.
#   * can THIS uid read it? Every shipped writer that can create the file as
#     root leaves it 0600 -- scripts/register-mcp.sh mints under `umask 077`,
#     production-server.js writes `{ mode: 0o600 }` -- so root:root 0600 is the
#     state the fleet actually produces, and it is unreadable to
#     User=clawbox. A `case` keyed on "600"
#     declined to touch exactly that file, and the `[ ! -r ]` check below then
#     exited 1: ExecStartPre fails, no gateway, on every boot.
#
# So grade on `-r` plus the permission bits, never on a literal. The corollary
# matters as much: a mode with no group/other bits that this uid CAN read (0400,
# 0600) is exposed to nobody, and rotating it would be pure cost -- see the
# second WARN below for what a rotation costs.
#
# Replacing it is the only remedy available here that is neither exposure nor a
# brick. The DIRECTORY is clawbox's own (install.sh chowns $PROJECT_DIR/data),
# and a rename is governed by the directory, not by the file's owner -- so a
# file this uid can neither chmod nor read can still be swapped for one it owns
# at 0600. One boot rotates; every boot after it the file is ours and chmod
# succeeds.
MCP_TOKEN_MODE="$(stat -c '%a' "$MCP_TOKEN_FILE" 2>/dev/null || echo unknown)"
# `stat -c %a` prints three or four octal digits (setuid/setgid/sticky make it
# four). Anything else is a box that cannot report a mode at all -- not a reason
# to rotate a working token on its own. `-r` backstops the UNREADABLE half of
# that state; there is no backstop for the exposed half, so say so rather than
# be silent about a bearer nothing could grade.
mcp_mode_is_exposed() {
  case "${1:-}" in
    ''|*[!0-7]*) return 1 ;;
  esac
  [ "$(( 8#$1 & 8#077 ))" -ne 0 ]
}
# `unknown` is never "exposed", so this needs no second call to say so: a mode
# that could not be read on a file that CAN be read is the one state nothing
# below grades, and it passes through silently unless it is said here.
if [ "$MCP_TOKEN_MODE" = unknown ] && [ -r "$MCP_TOKEN_FILE" ]; then
  echo "  WARN: could not read the mode of $MCP_TOKEN_FILE; using it as it stands without checking whether other local users can read it" >&2
fi
if [ ! -r "$MCP_TOKEN_FILE" ] || mcp_mode_is_exposed "$MCP_TOKEN_MODE"; then
  # State the STATE, never a cause this shell cannot establish. The earlier
  # wording asserted "it belongs to another user" for a file that does not exist
  # (the seeding above could not create it, because data/ is not writable) and
  # for a 0644 file this uid owns perfectly well -- the same "a message
  # asserting a cause it cannot know" the pin WARN was corrected for. The
  # outcome sentences below carry the verbs; this carries the fact.
  if [ ! -e "$MCP_TOKEN_FILE" ]; then
    MCP_TOKEN_WHY="does not exist and could not be created"
  elif [ ! -r "$MCP_TOKEN_FILE" ]; then
    MCP_TOKEN_WHY="is mode $MCP_TOKEN_MODE, which this gateway cannot read"
  else
    MCP_TOKEN_WHY="is mode $MCP_TOKEN_MODE, which other local users can read"
  fi
  MCP_TOKEN_TMP="$(mktemp "$(dirname "$MCP_TOKEN_FILE")/.mcp-token.XXXXXX" 2>/dev/null || true)"
  if [ -n "$MCP_TOKEN_TMP" ] && mcp_write_token "$MCP_TOKEN_TMP" \
    && mv -f "$MCP_TOKEN_TMP" "$MCP_TOKEN_FILE" 2>/dev/null; then
    echo "  WARN: $MCP_TOKEN_FILE $MCP_TOKEN_WHY; replaced it with a fresh 0600 token this boot owns." >&2
    # What a rotation costs, and who pays it. The reconcile below republishes
    # the new bearer to the MCP SUBPROCESS only -- it rewrites openclaw.json
    # from whatever the file now holds. It does NOT reach the VERIFIER:
    # src/lib/mcp-token.ts caches in module state and production-server.js pins
    # the value into CLAWBOX_MCP_TOKEN at Next.js boot, and nothing orders
    # clawbox-setup.service against this unit. The verifier now re-reads the
    # file when a bearer check fails, so this heals itself on the next call --
    # but say it, because a device tool that 401s once after a rotation should
    # have a line in the journal explaining itself.
    echo "  WARN: the web server re-reads the rotated bearer on its next /setup-api/* check; restart clawbox-setup.service if device tools keep answering 401." >&2
  else
    if [ -n "$MCP_TOKEN_TMP" ]; then rm -f "$MCP_TOKEN_TMP" 2>/dev/null || true; fi
    echo "  WARN: $MCP_TOKEN_FILE $MCP_TOKEN_WHY, and could be neither re-hardened nor replaced (is $(dirname "$MCP_TOKEN_FILE") writable?) — the MCP bearer for /setup-api/* is left exactly as it stands" >&2
  fi
fi

# Always reconcile the MCP server registration in openclaw.json with
# the current token. Done in Python so the atomic-rename pattern used
# elsewhere in this script applies — and so we can detect a no-op
# update (token already current) without paying the ~10 s cost of
# `openclaw config set`.
#
# Validate explicitly before exporting. `set -euo pipefail` doesn't
# catch a non-failing-but-empty `cat` (the file exists but is empty,
# or the read returned no bytes), and `export VAR="$(cmd)"` masks
# command-substitution exit codes entirely. Without this guard the
# Python block would `sys.exit(0)` on an empty token and silently
# skip the openclaw.json reconcile — leaving the MCP subprocess
# with a stale or missing CLAWBOX_MCP_TOKEN and every tool call
# 307'd to /login again.
#
# WARN and skip, never `exit 1`. This was the last unguarded step in the block,
# and it made every guard above it decorative: when the seeding AND the
# replacement both fail -- `data/` not writable, or ENOSPC on a box whose token
# was never seeded -- control fell out of the "left exactly as it stands" WARN
# straight into an `exit 1` here. `ExecStartPre=` carries no `-` prefix
# (config/clawbox-gateway.service), so that fails the unit, and Restart=always
# then spends StartLimitBurst: no gateway and no chat, on every boot. It is not
# even privileged: `data/` is clawbox-owned at 0755, so any process running as
# clawbox -- a coding-agent run, the in-UI terminal, an ssh session -- reaches it
# by removing the token and chmod-ing the directory. TASK-657, and the same
# outcome the block was rewritten to remove.
#
# A missing bearer costs this boot its MCP tools, exactly like a failed
# registration write below, which has always been a WARN. It must not also cost
# the box its gateway, its chat, the CLAWBOX.md seeding or the deepseek catalog
# pass that follow. The empty value is carried deliberately: the reconcile's
# python `sys.exit(0)`s on it, so openclaw.json keeps whatever it already had.
CLAWBOX_MCP_TOKEN_VAL=""
if [ ! -r "$MCP_TOKEN_FILE" ]; then
  echo "  WARN: MCP token file is not readable ($MCP_TOKEN_FILE); skipping the MCP server registration — the ClawBox MCP tools are unavailable this boot" >&2
else
  CLAWBOX_MCP_TOKEN_VAL="$(cat "$MCP_TOKEN_FILE" 2>/dev/null || true)"
  if [ -z "$CLAWBOX_MCP_TOKEN_VAL" ]; then
    echo "  WARN: MCP token file is empty ($MCP_TOKEN_FILE); skipping the MCP server registration — the ClawBox MCP tools are unavailable this boot" >&2
  elif [ "${#CLAWBOX_MCP_TOKEN_VAL}" -lt 32 ]; then
    # The same threshold the seeding gate above uses, and for the same reason.
    # That gate re-seeds anything under 32 bytes, so a shorter file can only be
    # one whose write did not finish -- an ENOSPC part way through `openssl rand
    # -hex 32 > "$1"`, on the boot where the seed itself failed and `|| true`
    # swallowed it. The length check ran BEFORE that write, so nothing between
    # there and here looks at the value again, and a truncated bearer would be
    # published to openclaw.json as if it were a token this box generated.
    #
    # Refusing it costs the same as an empty one: the MCP tools, for this boot,
    # and the file is re-seeded on the next. Keeping it costs more than it
    # looks. Under 16 characters src/lib/mcp-token.ts's readTokenFile() rejects
    # it outright, the verifier mints its own value instead, and every tool call
    # 307s to /login with nothing in the journal to say why. Between 16 and 31
    # it WORKS -- and that is the bad case, because the box then runs on a
    # bearer with a fraction of the intended entropy and nothing ever says so.
    #
    # 32 rather than a 64-hex literal on purpose: three writers seed this file
    # (mcp_write_token's two branches and production-server.js) and all three
    # produce 64 hex characters today, but the gate above is the one that
    # decides what counts as seeded, and the two must not be able to disagree.
    echo "  WARN: MCP token file holds only ${#CLAWBOX_MCP_TOKEN_VAL} characters ($MCP_TOKEN_FILE), too short to be a token this box wrote; skipping the MCP server registration — the ClawBox MCP tools are unavailable this boot" >&2
    CLAWBOX_MCP_TOKEN_VAL=""
  fi
fi
export CLAWBOX_MCP_TOKEN_VAL
export CLAWBOX_BUN_BIN="${CLAWBOX_BUN_BIN:-$CLAWBOX_HOME_DIR/.bun/bin/bun}"
export CLAWBOX_MCP_ENTRY="${CLAWBOX_MCP_ENTRY:-$CLAWBOX_ROOT/mcp/clawbox-mcp.ts}"
export CLAWBOX_API_BASE="${CLAWBOX_API_BASE:-http://127.0.0.1:$CLAWBOX_PORT}"
# Guarded for the same reason as the deepseek patch above: a bare heredoc whose
# write `raise`s, in a script under `set -e`. A full disk must cost this boot
# its MCP registration, never its gateway.
if ! python3 - "$OPENCLAW_CONFIG" <<'PY'
import json, os, sys, tempfile

cfg_path = sys.argv[1]


def write_atomically(cfg):
    tmp_fd, tmp_path = tempfile.mkstemp(dir=os.path.dirname(cfg_path), prefix=".openclaw.", suffix=".tmp")
    try:
        with os.fdopen(tmp_fd, "w") as f:
            json.dump(cfg, f, indent=2)
        os.replace(tmp_path, cfg_path)
    except Exception:
        try:
            os.unlink(tmp_path)
        except Exception:
            pass
        raise


def mcp_switch_state():
    """The owner's switch for the MCP server (Settings -> Harness, 2026-09-15).

    `clawbox_mcp_enabled` in the device store (data/config.json), read the way
    the other device-store readers in this script read it: never sourced, and
    the SAME rule as src/lib/clawbox-mcp-switch.ts — only the boolean `false`
    is off, and an absent key or an absent store is on, because the tools are
    the box's default capability.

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


try:
    with open(cfg_path) as f:
        cfg = json.load(f)
except (OSError, json.JSONDecodeError):
    sys.exit(0)

# THE SWITCH IS HONOURED BEFORE THE TOKEN IS LOOKED AT: an owner's off holds
# whether or not this boot has a bearer, and it is what stops the next gateway
# start from quietly putting the tools back after /setup-api/harness/mcp
# removed them. One line either way, so the journal says why the entry is gone.
switch = mcp_switch_state()
if switch == "unknown":
    print("  WARN: the device store could not be read; the ClawBox MCP registration is left exactly as it is")
    sys.exit(0)
if switch == "off":
    mcp_cfg = cfg.get("mcp")
    servers = mcp_cfg.get("servers") if isinstance(mcp_cfg, dict) else None
    if isinstance(servers, dict) and "clawbox" in servers:
        del servers["clawbox"]
        write_atomically(cfg)
        print("  The ClawBox MCP server is switched off in Settings; removed its registration")
    else:
        print("  The ClawBox MCP server is switched off in Settings; leaving it unregistered")
    sys.exit(0)

token = os.environ.get("CLAWBOX_MCP_TOKEN_VAL", "")
if not token:
    sys.exit(0)

desired = {
    "command": os.environ["CLAWBOX_BUN_BIN"],
    "args": ["run", os.environ["CLAWBOX_MCP_ENTRY"]],
    "env": {
        "CLAWBOX_API_BASE": os.environ["CLAWBOX_API_BASE"],
        "CLAWBOX_MCP_TOKEN": token,
    },
}
mcp_cfg = cfg.setdefault("mcp", {})
mcp_servers = mcp_cfg.setdefault("servers", {})
# TASK-2938: OpenClaw keeps one MCP session runtime (client, schemas, tool
# catalog) per chat session for as long as the gateway lives unless
# mcp.sessionIdleTtlMs is set; it defaults to 0, no idle sweep, and the
# gateway heap grows with every session ever opened. 15 minutes, written only
# when the key is absent: an owner's own value, 0 included, is kept.
ttl_added = "sessionIdleTtlMs" not in mcp_cfg
if ttl_added:
    mcp_cfg["sessionIdleTtlMs"] = 900000
registration_current = mcp_servers.get("clawbox") == desired
if registration_current and not ttl_added:
    print("  MCP server registration already current, skipping write")
    sys.exit(0)
mcp_servers["clawbox"] = desired
write_atomically(cfg)
if not registration_current:
    print("  Updated MCP server registration with bearer token")
if ttl_added:
    print("  Set mcp.sessionIdleTtlMs to 900000 (idle MCP session runtimes are closed after 15 min)")
PY
then
  echo "  WARN: could not write the MCP server registration; the ClawBox MCP tools are unavailable this boot" >&2
fi
unset CLAWBOX_MCP_TOKEN_VAL

"${CLAWBOX_STEP:-:}" "Sculta MCP server"

# ── Sculta, the 3D modelling MCP server (TASK-3656) ─────────────────────────
# `sculta-3d` (GPL-3.0-or-later, github.com/wrong-nebula/sculta) is a package of
# its own in node_modules, pinned in package.json, and runs as a separate
# process: nothing of it is copied into or linked with this tree. Its server
# reads and writes only under its --root folders: the owner's
# ~/Documents/3D-Models (first, so a bare file name lands there) and
# <state>/media/3d-previews, the chat's media tree, where a preview PNG must be
# for the chat to show it (src/app/setup-api/chat/media/route.ts). The
# make-3d-models default skill tells the agent which goes where. Both folders
# must exist before the server starts: it refuses a root it cannot resolve.
# Not tied to the ClawBox MCP switch above: that switch is the device tools.
CLAWBOX_SCULTA_ENTRY="${CLAWBOX_SCULTA_ENTRY:-$CLAWBOX_ROOT/node_modules/sculta-3d/bin/sculta-mcp.mjs}"
CLAWBOX_SCULTA_NODE="${CLAWBOX_SCULTA_NODE:-$(clawbox_node_bin 2>/dev/null || true)}"
CLAWBOX_SCULTA_MODELS_DIR="$CLAWBOX_HOME_DIR/Documents/3D-Models"
CLAWBOX_SCULTA_PREVIEW_DIR="$OPENCLAW_STATE_DIR/media/3d-previews"
export CLAWBOX_SCULTA_ENTRY CLAWBOX_SCULTA_NODE CLAWBOX_SCULTA_MODELS_DIR CLAWBOX_SCULTA_PREVIEW_DIR
if [ -f "$CLAWBOX_SCULTA_ENTRY" ] && [ -n "$CLAWBOX_SCULTA_NODE" ]; then
  mkdir -p "$CLAWBOX_SCULTA_MODELS_DIR" "$CLAWBOX_SCULTA_PREVIEW_DIR" 2>/dev/null || true
fi
if ! python3 - "$OPENCLAW_CONFIG" <<'PY'
import json, os, sys, tempfile

cfg_path = sys.argv[1]
entry = os.environ["CLAWBOX_SCULTA_ENTRY"]
node = os.environ.get("CLAWBOX_SCULTA_NODE", "")
roots = [os.environ["CLAWBOX_SCULTA_MODELS_DIR"], os.environ["CLAWBOX_SCULTA_PREVIEW_DIR"]]
try:
    with open(cfg_path) as f:
        cfg = json.load(f)
except (OSError, json.JSONDecodeError):
    sys.exit(0)
if not isinstance(cfg, dict):
    sys.exit(0)
mcp_cfg = cfg.get("mcp")
servers = mcp_cfg.get("servers") if isinstance(mcp_cfg, dict) else None
current = servers.get("sculta") if isinstance(servers, dict) else None
# Ours = exactly what this block writes, apart from the node path and the
# install root in front of the launcher. Anything else (other roots, extra
# args or keys) is the owner's and is never rewritten or removed.
# When the written shape changes in a later version, the former shape must stay recognised here.
args = current.get("args") if isinstance(current, dict) else None
ours = isinstance(current, dict) and set(current) == {"command", "args"} \
    and isinstance(args, list) and len(args) == 5 and isinstance(args[0], str) \
    and (args[0] == entry or args[0].endswith("/node_modules/sculta-3d/bin/sculta-mcp.mjs")) \
    and args[1:] == ["--root", roots[0], "--root", roots[1]]
if current is not None and not ours:
    print("  The owner registered an MCP server named sculta of their own; leaving it as it is")
    sys.exit(0)
if os.path.isfile(entry) and node and os.path.isfile(node) and os.access(node, os.X_OK) \
        and all(os.path.isdir(r) for r in roots):
    desired = {"command": node, "args": [entry, "--root", roots[0], "--root", roots[1]]}
    if current == desired:
        print("  Sculta MCP server registration already current, skipping write")
        sys.exit(0)
    if mcp_cfg is None:
        mcp_cfg = cfg["mcp"] = {}
    if not isinstance(mcp_cfg, dict):
        sys.exit(0)
    if servers is None:
        servers = mcp_cfg["servers"] = {}
    if not isinstance(servers, dict):
        sys.exit(0)
    servers["sculta"] = desired
    message = "  Registered the Sculta MCP server (3D models into " + roots[0] + ")"
else:
    # The package, node or a folder is missing: a server that cannot start is
    # worse than none.
    print("  WARN: Sculta (node_modules/sculta-3d), node or its folders are missing; the 3D modelling tools are unavailable this boot")
    if not ours:
        sys.exit(0)
    del servers["sculta"]
    message = "  Removed the Sculta MCP server registration"
tmp_fd, tmp_path = tempfile.mkstemp(dir=os.path.dirname(cfg_path), prefix=".openclaw.", suffix=".tmp")
try:
    with os.fdopen(tmp_fd, "w") as f:
        json.dump(cfg, f, indent=2)
    os.replace(tmp_path, cfg_path)
except Exception:
    try:
        os.unlink(tmp_path)
    except Exception:
        pass
    raise
print(message)
PY
then
  echo "  WARN: could not write the Sculta MCP server registration; the 3D modelling tools are unavailable this boot" >&2
fi

"${CLAWBOX_STEP:-:}" "ClawBox hook plugins"

# ── Installing a ClawBox hook plugin into ~/.openclaw/extensions ────────────
#
# ONE INSTALLER FOR BOTH of the plugins ClawBox ships (the protected-path deny
# of TASK-605 below, and the EMAIL:-directive strip after it). It was one
# plugin's worth of straight-line script until the second arrived; a copy of it
# would have been two places for the partial-write handling to drift apart, and
# every failure this function reports was learned the hard way once already.
#
# Arguments: <plugin id> <destination dir> <consequence sentence> <source file>...
# Sets CLAWBOX_HOOK_PLUGIN_READY to 1 only when the files are on disk AND the
# config says the gateway may load them.
#
# The sources are absolute paths rather than names under one directory, because
# the path guard's table lives in `config/` beside the rest of the product's
# rendered configuration and is read by the Hermes edition too.
install_clawbox_hook_plugin() {
  local plugin_id="$1" dst="$2" consequence="$3"
  shift 3
  local sources=("$@")
  local src

  CLAWBOX_HOOK_PLUGIN_READY=0

  for src in "${sources[@]}"; do
    if [ ! -f "$src" ]; then
      echo "  WARNING: $src is missing, so $plugin_id is not a complete plugin — $consequence" >&2
      return 0
    fi
  done

  # THE SOURCES ARE READ BEFORE ANYTHING ON DISK IS TOUCHED. `cp` opens its
  # source first and leaves the destination alone when that open fails, so a
  # source-side problem — a checkout still being written by the updater, a
  # permission slip — must NOT be treated the same as a copy that died half-way.
  # Answering that question here rather than after the fact is what lets the
  # failure branch below know which state the box is in.
  if ! cat "${sources[@]}" > /dev/null 2>&1; then
    # The installed copy, if there is one, is untouched and still the last one
    # that worked. Leaving it alone is strictly better than removing it.
    echo "  WARNING: could not read the $plugin_id plugin sources — leaving whatever is already installed in place" >&2
    return 0
  fi

  # Overwritten unconditionally: the files are OURS and versioned with the app,
  # so an update that ships a fixed plugin has to actually deliver it. There is
  # no customer edit here to preserve.
  if mkdir -p "$dst" 2>/dev/null && cp -f "${sources[@]}" "$dst/" 2>/dev/null; then
    CLAWBOX_HOOK_PLUGIN_READY=1
  else
    # Never fatal. Without the plugin the box behaves exactly as it did before
    # this existed; a gateway that refuses to start would be strictly worse.
    #
    # BUT THE HALF-WRITTEN COPY GOES. The sources read cleanly a moment ago, so
    # a failure here is on the WRITE side — ENOSPC, an I/O error, a target that
    # is not a file any more — and `cp -f` truncates each target before it
    # writes it. Whatever is in the destination now is a mixture of new files,
    # truncated files and stale ones, and `plugins.entries.<id>.enabled` (true
    # from an earlier boot) still tells the gateway to import it. Removing it
    # leaves ONE state instead of that — no plugin, no hook, and a line that
    # says so — rather than a module that may throw halfway through parsing.
    # Where the removal cannot work either — a read-only filesystem, or a
    # destination directory whose mode lets `cp` truncate the files already in
    # it but does not let `rm` unlink them — the removal is REPORTED as not
    # done. Claiming a cleanup that did not happen is the false success this
    # step exists to avoid, and it is the difference between "nothing loads" and
    # "the gateway imports a plugin that is missing a file".
    if rm -rf "$dst" 2>/dev/null; then
      echo "  WARNING: could not install the $plugin_id plugin into $dst — anything partial there has been removed rather than left for the gateway to import, so $consequence until the next boot repairs it" >&2
    else
      echo "  WARNING: could not install the $plugin_id plugin into $dst AND could not remove what is there — the gateway may import a partial copy. $consequence; the next boot repairs it only if that path becomes writable" >&2
    fi
    return 0
  fi

  # Enabled only once the files are on disk, so the config can never name a
  # plugin that is not there. `plugins.entries.<id>.enabled` is the core's own
  # load-permission key; the manifest's `activation.onStartup` is what makes a
  # HOOK-ONLY plugin load at all (a plugin with no tool, provider or channel has
  # no other reason to be constructed) — the two together are the documented
  # startup intent.
  #
  # `if !` rather than a bare call: this script is an ExecStartPre with no
  # leading `-`, under `set -euo pipefail`, so an unwritable ~/.openclaw (a full
  # disk, a partition remounted read-only after an unclean shutdown) would
  # otherwise re-raise out of the write below, fail the unit, and leave the box
  # with no agent at all — over a hook this very block calls optional.
  #
  # CLAWBOX_HOOK_PLUGIN_WANT (on|off|unknown, default on) is the owner's switch
  # for a plugin that has one (the path guard, TASK-1661): off writes
  # `enabled: false` so the files stay installed but the gateway does not load
  # them, unknown (a device store that exists and cannot be read) leaves the
  # entry exactly as the last readable boot left it.
  #
  # CLAWBOX_HOOK_PLUGIN_CONVERSATION_ACCESS=1 also writes the core's own grant
  # `plugins.entries.<id>.hooks.allowConversationAccess: true`, without which a
  # non-bundled plugin's prompt hooks (`before_prompt_build` among them) are
  # not dispatched (docs/plugins/hooks.md, "Permissions and scope"). Only the
  # plugin that needs it asks; the others' entries are untouched.
  #
  # CLAWBOX_HOOK_PLUGIN_MODEL_REQUEST=1 also writes
  # `plugins.entries.<id>.hooks.allowModelRequest: true`, the core's opt-in for
  # `before_model_request`, which is off for every plugin until it is set
  # (docs/plugins/hooks/prompt-and-session.md, "Final model request policy").
  if ! CLAWBOX_HOOK_PLUGIN_ID="$plugin_id" CLAWBOX_HOOK_PLUGIN_WANT="${CLAWBOX_HOOK_PLUGIN_WANT:-on}" \
    CLAWBOX_HOOK_PLUGIN_CONVERSATION_ACCESS="${CLAWBOX_HOOK_PLUGIN_CONVERSATION_ACCESS:-0}" \
    CLAWBOX_HOOK_PLUGIN_MODEL_REQUEST="${CLAWBOX_HOOK_PLUGIN_MODEL_REQUEST:-0}" python3 - "$OPENCLAW_CONFIG" <<'PY'
import json, os, sys, tempfile

cfg_path = sys.argv[1]
plugin_id = os.environ["CLAWBOX_HOOK_PLUGIN_ID"]
want = os.environ.get("CLAWBOX_HOOK_PLUGIN_WANT", "on")
conversation_access = os.environ.get("CLAWBOX_HOOK_PLUGIN_CONVERSATION_ACCESS") == "1"
model_request = os.environ.get("CLAWBOX_HOOK_PLUGIN_MODEL_REQUEST") == "1"
try:
    with open(cfg_path) as f:
        cfg = json.load(f)
except (FileNotFoundError, json.JSONDecodeError, OSError):
    # A config this script could not read is one the blocks above already
    # reported on; writing a fresh one from here would discard it.
    #
    # NON-ZERO, so the caller reports it and clears READY. Exiting 0 here made
    # the function's own contract false — "READY=1 means the files are on disk
    # AND the config says the gateway may load them" — on the one box where it
    # matters: a corrupt openclaw.json left the plugin installed, unenabled, and
    # the boot log silent, so the operator saw a clean start on a device whose
    # guard the gateway would never load.
    sys.exit(1)

plugins = cfg.get("plugins")
if not isinstance(plugins, dict):
    plugins = {}
    cfg["plugins"] = plugins
entries = plugins.get("entries")
if not isinstance(entries, dict):
    entries = {}
    plugins["entries"] = entries
entry = entries.get(plugin_id)
if not isinstance(entry, dict):
    entry = {}
    entries[plugin_id] = entry

if want == "unknown":
    print(f"  WARN: the device store could not be read; {plugin_id} is left exactly as it is")
    sys.exit(0)
desired = want != "off"

changed = []
if entry.get("enabled") is not desired:
    entry["enabled"] = desired
    changed.append("enabled" if desired else "disabled (owner switch)")
if conversation_access:
    hooks = entry.get("hooks")
    if not isinstance(hooks, dict):
        hooks = {}
        entry["hooks"] = hooks
    if hooks.get("allowConversationAccess") is not True:
        hooks["allowConversationAccess"] = True
        changed.append("hooks.allowConversationAccess")
if model_request:
    hooks = entry.get("hooks")
    if not isinstance(hooks, dict):
        hooks = {}
        entry["hooks"] = hooks
    if hooks.get("allowModelRequest") is not True:
        hooks["allowModelRequest"] = True
        changed.append("hooks.allowModelRequest")

if not changed:
    print(f"  {plugin_id} already {'enabled' if desired else 'disabled by the owner'}, skipping write")
    sys.exit(0)
tmp_fd, tmp_path = tempfile.mkstemp(dir=os.path.dirname(cfg_path), prefix=".openclaw.", suffix=".tmp")
try:
    with os.fdopen(tmp_fd, "w") as f:
        json.dump(cfg, f, indent=2)
    os.replace(tmp_path, cfg_path)
except Exception:
    try:
        os.unlink(tmp_path)
    except Exception:
        pass
    raise
print(f"  {plugin_id}: wrote {', '.join(changed)}")
PY
  then
    echo "  WARNING: could not enable the $plugin_id plugin in $OPENCLAW_CONFIG — $consequence" >&2
    CLAWBOX_HOOK_PLUGIN_READY=0
  fi
  return 0
}

# ── The protected-path deny hook ───────────────────────────────────────────
#
# TASK-605: a turn asked to "delete the largest of those files" ran rm on a
# 3.2 GB local-model GGUF. The owner's ruling of 2026-09-04 is a hard deny on
# the local-model folder and the ClawBox tree, with no confirmation prompt
# anywhere — "narrower, but silent when it bites".
#
# HARNESS FIRST, AND WHAT OPENCLAW ACTUALLY OWNS. There is no path-scoped deny
# to configure on 2026.8.1: `tools.exec.mode` is `deny|allowlist|ask|auto|full`
# over ALL host exec, an approvals allowlist entry is a glob over the BINARY,
# and tool policy is per tool, not per path. The core's own advice is
# all-or-nothing ("To hard-block host exec, set approvals security to `deny` or
# deny the `exec` tool via tool policy", docs/tools/exec-approvals.md), which
# would take the shell away from the agent entirely. The seam that CAN express a
# path is the typed `before_tool_call` hook — "Block a tool or request
# approval", `{ block: true, blockReason }`, docs/plugins/hooks.md — so the deny
# is a plugin, installed exactly like the EMAIL: one above. The Hermes edition
# uses its own native `approvals.deny` globs instead (scripts/register-mcp.sh);
# both read config/protected-paths.json and one test holds them to one answer.
CLAWBOX_PATH_GUARD_ID="clawbox-path-guard"
CLAWBOX_PATH_GUARD_SRC="$CLAWBOX_ROOT/scripts/openclaw-plugins/$CLAWBOX_PATH_GUARD_ID"
CLAWBOX_PATH_GUARD_DST="$OPENCLAW_HOME_DIR/extensions/$CLAWBOX_PATH_GUARD_ID"
CLAWBOX_PATH_GUARD_TABLE="$CLAWBOX_ROOT/config/protected-paths.json"
# The owner's switch (Settings -> "Protect ClawBox files from the agent",
# TASK-1661): `clawbox_path_guard_enabled` in the device store, the same rule
# as src/lib/path-guard-switch.ts — only the boolean false is off, an absent
# key or store is on, and a store that exists but cannot be read is unknown.
# The plugin is installed either way; the switch only decides
# plugins.entries.<id>.enabled.
CLAWBOX_PATH_GUARD_WANT="$(CLAWBOX_DEVICE_STORE="${CLAWBOX_DEVICE_STORE:-}" python3 -c '
import json, os
p = os.environ.get("CLAWBOX_DEVICE_STORE") or ""
if not p:
    print("on"); raise SystemExit
try:
    with open(p, encoding="utf-8") as fh:
        store = json.load(fh)
except FileNotFoundError:
    print("on"); raise SystemExit
except Exception:
    print("unknown"); raise SystemExit
if not isinstance(store, dict):
    print("unknown")
else:
    print("off" if store.get("clawbox_path_guard_enabled") is False else "on")
' 2>/dev/null || echo unknown)"
CLAWBOX_HOOK_PLUGIN_WANT="$CLAWBOX_PATH_GUARD_WANT" install_clawbox_hook_plugin "$CLAWBOX_PATH_GUARD_ID" "$CLAWBOX_PATH_GUARD_DST" \
  "the ClawBox tree and the local-model folders are NOT protected from the agent's tool calls" \
  "$CLAWBOX_PATH_GUARD_SRC/openclaw.plugin.json" \
  "$CLAWBOX_PATH_GUARD_SRC/package.json" \
  "$CLAWBOX_PATH_GUARD_SRC/index.mjs" \
  "$CLAWBOX_PATH_GUARD_SRC/path-guard.mjs" \
  "$CLAWBOX_PATH_GUARD_TABLE"

# PROVE THE COPY IS A WORKING GUARD, not just five files with the right names.
#
# Cheap on purpose — one `node` start against the INSTALLED copy, tens of
# milliseconds, no `openclaw` CLI and no module-load of the other 40-odd
# plugins. It answers the two questions a file list cannot: does the module
# import (the table is the one thing it reads, and a truncated or absent
# protected-paths.json is exactly what a half-finished cp leaves), and does the
# rule it loaded still refuse the command that opened this task.
#
# This is NOT the same claim `openclaw plugins inspect --runtime` makes for the
# EMAIL: plugin below — it does not prove the gateway imported the extension —
# but it removes every failure this install can cause on its own, at a cost the
# boot budget in this file's header can afford.
CLAWBOX_PATH_GUARD_NODE="$(command -v node 2>/dev/null || true)"
if [ "$CLAWBOX_HOOK_PLUGIN_READY" != "1" ]; then
  :
elif [ "$CLAWBOX_PATH_GUARD_WANT" = "off" ]; then
  echo "  NOTE: the owner switched $CLAWBOX_PATH_GUARD_ID off in Settings — the ClawBox tree and the local-model folders are NOT protected from the agent's tool calls" >&2
elif [ -z "$CLAWBOX_PATH_GUARD_NODE" ]; then
  echo "  NOTE: no node on PATH, so the installed $CLAWBOX_PATH_GUARD_ID plugin was not exercised here — it is installed and enabled, and the gateway loads it with its own node" >&2
else
  if ! CLAWBOX_PATH_GUARD_DST="$CLAWBOX_PATH_GUARD_DST" "$CLAWBOX_PATH_GUARD_NODE" --input-type=module -e '
    const dir = process.env.CLAWBOX_PATH_GUARD_DST;
    const plugin = (await import(`${dir}/index.mjs`)).default;
    const hooks = [];
    plugin.register({ on: (name) => hooks.push(name) });
    if (!hooks.includes("before_tool_call")) throw new Error("no before_tool_call hook");
    const { toolCallDenyReason } = await import(`${dir}/path-guard.mjs`);
    const denied = toolCallDenyReason(
      { toolName: "exec", params: { command: "rm ~/clawbox/data/llamacpp/models/x.gguf" } },
      "/home/clawbox",
    );
    if (!denied) throw new Error("the installed rule does not refuse a model-folder delete");
  ' 2>&1; then
    echo "  WARNING: the installed $CLAWBOX_PATH_GUARD_ID plugin did not load or did not refuse a model-folder delete — the ClawBox tree and the local-model folders are NOT protected from the agent's tool calls" >&2
  fi
fi

# ── The staff guard (TASK-2444, TASK-2445) ──────────────────────────────────
#
# On an organisation box every member of staff talks to an agent of their own
# (`clawbox-staff-<name>`, src/lib/org-staff-agents.ts) whose tool policy is the
# staff allow-list of config/org-staff-policy.json. This hook is the half of
# the rule the core's tool policy cannot express — a member's file tools write
# only inside their own folder and read only there or in the chat's staged
# attachments — and a second refusal of every tool the table does not name.
# It has an opinion only on a staff agent's calls; the owner's agent is never
# looked at. Installed and enabled on every box, like the path guard, so the
# owner turning the organisation switch on needs no gateway restart; the table
# is copied in beside it.
CLAWBOX_STAFF_GUARD_ID="clawbox-staff-guard"
CLAWBOX_STAFF_GUARD_SRC="$CLAWBOX_ROOT/scripts/openclaw-plugins/$CLAWBOX_STAFF_GUARD_ID"
CLAWBOX_STAFF_GUARD_DST="$OPENCLAW_HOME_DIR/extensions/$CLAWBOX_STAFF_GUARD_ID"
install_clawbox_hook_plugin "$CLAWBOX_STAFF_GUARD_ID" "$CLAWBOX_STAFF_GUARD_DST" \
  "a member of staff's file tools on an organisation box are held only by their agent's own tool policy" \
  "$CLAWBOX_STAFF_GUARD_SRC/openclaw.plugin.json" \
  "$CLAWBOX_STAFF_GUARD_SRC/package.json" \
  "$CLAWBOX_STAFF_GUARD_SRC/index.mjs" \
  "$CLAWBOX_STAFF_GUARD_SRC/staff-guard.mjs" \
  "$CLAWBOX_ROOT/config/org-staff-policy.json"
# Where ClawBox records whose upload each staged attachment is
# (src/lib/chat-media-owners.ts): a member may open only their own. The gateway
# does not know where ClawBox keeps its data, so it is written beside the
# plugin; when it cannot be, no staged file is a member's (the guard fails closed).
if [ "$CLAWBOX_HOOK_PLUGIN_READY" = "1" ]; then
  python3 -c 'import json,sys; print(json.dumps({"mediaOwners": sys.argv[1]}))' "$CLAWBOX_ROOT/data/chat-media-owners.json" \
    > "$CLAWBOX_STAFF_GUARD_DST/clawbox-paths.json" 2>/dev/null \
    || echo "  WARNING: could not record the attachment owner file for $CLAWBOX_STAFF_GUARD_ID — members of staff cannot open their chat attachments with the read tools" >&2
fi
# The same cheap proof as the path guard's: the INSTALLED copy imports, reads
# its table, refuses a staff agent's write outside its folder and leaves the
# owner's agent alone.
CLAWBOX_STAFF_GUARD_NODE="$(command -v node 2>/dev/null || true)"
if [ "$CLAWBOX_HOOK_PLUGIN_READY" = "1" ] && [ -n "$CLAWBOX_STAFF_GUARD_NODE" ]; then
  if ! CLAWBOX_STAFF_GUARD_DST="$CLAWBOX_STAFF_GUARD_DST" "$CLAWBOX_STAFF_GUARD_NODE" --input-type=module -e '
    const dir = process.env.CLAWBOX_STAFF_GUARD_DST;
    const plugin = (await import(`${dir}/index.mjs`)).default;
    const hooks = [];
    plugin.register({ on: (name) => hooks.push(name) });
    if (!hooks.includes("before_tool_call")) throw new Error("no before_tool_call hook");
    const { staffToolCallDenyReason } = await import(`${dir}/staff-guard.mjs`);
    const opts = { openclawHome: "/nonexistent/.openclaw", home: "/nonexistent" };
    if (!staffToolCallDenyReason({ toolName: "write", params: { path: "/nonexistent/.openclaw/openclaw.json" } }, { agentId: "clawbox-staff-probe" }, opts)) throw new Error("a staff write outside its folder was not refused");
    if (!staffToolCallDenyReason({ toolName: "exec", params: { command: "ls" } }, { agentId: "clawbox-staff-probe" }, opts)) throw new Error("a staff exec was not refused");
    if (staffToolCallDenyReason({ toolName: "exec", params: { command: "ls" } }, { agentId: "main" }, opts)) throw new Error("the owner agent was judged");
    // Staff MCP grants (TASK-2377): only an entry granted to THAT member, read
    // from the grants file; a missing file grants nothing; never clawbox__*;
    // a member relay entry is never the owner agent'"'"'s to call.
    const fs = await import("node:fs");
    const os = await import("node:os");
    const tmp = fs.mkdtempSync(`${os.tmpdir()}/clawbox-staff-guard-probe-`);
    try {
      const grants = `${tmp}/staff-mcp-grants.json`;
      fs.writeFileSync(grants, JSON.stringify({ agents: { "clawbox-staff-probe": ["cbstaff-00000000-docs"] } }));
      const g = { ...opts, mcpGrants: grants };
      if (staffToolCallDenyReason({ toolName: "cbstaff-00000000-docs__search", params: {} }, { agentId: "clawbox-staff-probe" }, g)) throw new Error("a granted staff MCP tool was refused");
      if (!staffToolCallDenyReason({ toolName: "dispatch_action", params: { id: "mcp:cbstaff-00000000-other:search" } }, { agentId: "clawbox-staff-probe" }, g)) throw new Error("an ungranted staff MCP tool behind tool_call was not refused");
      if (!staffToolCallDenyReason({ toolName: "cbstaff-00000000-docs__search", params: {} }, { agentId: "clawbox-staff-other" }, g)) throw new Error("another member could call a granted MCP tool");
      if (!staffToolCallDenyReason({ toolName: "clawbox__system_info", params: {} }, { agentId: "clawbox-staff-probe" }, g)) throw new Error("a staff clawbox__ call was not refused");
      if (!staffToolCallDenyReason({ toolName: "cbstaff-00000000-docs__search", params: {} }, { agentId: "clawbox-staff-probe" }, { ...opts, mcpGrants: `${tmp}/missing.json` })) throw new Error("a missing grants file granted a staff MCP tool");
      if (!staffToolCallDenyReason({ toolName: "cbstaff-00000000-docs__search", params: {} }, { agentId: "main" }, g)) throw new Error("the owner agent could call a member relay entry");
      if (staffToolCallDenyReason({ toolName: "docs__search", params: {} }, { agentId: "main" }, g)) throw new Error("the owner agent was judged on its own MCP server");
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  ' 2>&1; then
    echo "  WARNING: the installed $CLAWBOX_STAFF_GUARD_ID plugin did not load or did not refuse a staff write — a member of staff's file tools are held only by their agent's own tool policy" >&2
  fi
fi

# ── The question before a risky command (TASK-4322) ─────────────────────────
#
# OpenClaw's shell runs with full permission. This hook makes a risky command
# wait for the owner's "allow once" and refuses it in anybody else's chat; an
# ordinary one runs without a question. It runs after the two guards above,
# whose refusals win, and it helps against accidents: it is not a wall.
CLAWBOX_RISKY_COMMANDS_ID="clawbox-risky-commands"
CLAWBOX_RISKY_COMMANDS_SRC="$CLAWBOX_ROOT/scripts/openclaw-plugins/$CLAWBOX_RISKY_COMMANDS_ID"
CLAWBOX_RISKY_COMMANDS_DST="$OPENCLAW_HOME_DIR/extensions/$CLAWBOX_RISKY_COMMANDS_ID"
install_clawbox_hook_plugin "$CLAWBOX_RISKY_COMMANDS_ID" "$CLAWBOX_RISKY_COMMANDS_DST" \
  "the assistant runs risky commands without asking the owner" \
  "$CLAWBOX_RISKY_COMMANDS_SRC/openclaw.plugin.json" \
  "$CLAWBOX_RISKY_COMMANDS_SRC/package.json" \
  "$CLAWBOX_RISKY_COMMANDS_SRC/index.mjs" \
  "$CLAWBOX_RISKY_COMMANDS_SRC/risky-commands.mjs" \
  "$CLAWBOX_RISKY_COMMANDS_SRC/texts.mjs"
# The same cheap proof as the guards': the INSTALLED copy loads, asks about a
# risky command and leaves an ordinary one alone.
CLAWBOX_RISKY_COMMANDS_NODE="$(command -v node 2>/dev/null || true)"
if [ "$CLAWBOX_HOOK_PLUGIN_READY" = "1" ] && [ -n "$CLAWBOX_RISKY_COMMANDS_NODE" ]; then
  if ! CLAWBOX_RISKY_COMMANDS_DST="$CLAWBOX_RISKY_COMMANDS_DST" "$CLAWBOX_RISKY_COMMANDS_NODE" --input-type=module -e '
    const plugin = (await import(`${process.env.CLAWBOX_RISKY_COMMANDS_DST}/index.mjs`)).default;
    const hooks = {};
    plugin.register({ on: (name, run) => { hooks[name] = run; } });
    const answer = (command) => hooks.before_tool_call({ toolName: "exec", params: { command } }, { agentId: "main", sessionKey: "agent:main:main" });
    if (!answer("rm -rf probe")?.requireApproval) throw new Error("a risky command was not asked about");
    if (answer("ls")) throw new Error("an ordinary command was asked about");
  ' 2>&1; then
    echo "  WARNING: the installed $CLAWBOX_RISKY_COMMANDS_ID plugin did not load or did not ask about a risky command — the assistant runs risky commands without asking the owner" >&2
  fi
fi

# ── Field cleanup: retired ClawBox plugins ──────────────────────────────────
#
# Hook plugins ClawBox once shipped and no longer does. An earlier boot copied
# each into ~/.openclaw/extensions and wrote `plugins.entries.<id>.enabled:
# true`; left there, the gateway keeps loading the copy — the plugin outlives
# its own removal — and once the copy is gone the entry names a plugin that is
# not on disk, which the core's own doctor reports as a box needing a repair
# for a plugin nobody wants back. The plugins are gone from the checkout and
# nothing installs them any more; this block is what takes them off a box
# already in the field.
#
#   clawbox-web-taint           TASK-735's approval gate: once a turn had read
#                               a web page, a search result or a mailbox, every
#                               shell and spawner tool in that turn raised an
#                               approval card in the chat. Retired by the
#                               owner's decision of 2026-09-15 — "we want the
#                               coding agent to just work, no warnings and
#                               pop-ups".
#   clawbox-prime-radiant-core  The Prime Radiant "core block": the wiki's
#                               most-linked pages as system context in the
#                               owner's main agent's every session, read from
#                               <data>/prime-radiant/core-context.json. Retired
#                               with that feature; its leftover file goes too
#                               (after the plugins, below).
#
# HARNESS FIRST, AND WHY NOT ITS UNINSTALL. The pinned core's own remover,
# `openclaw plugins uninstall <id>`, works from the core's install records,
# and these copies have none: install_clawbox_hook_plugin placed them in the
# extensions root and wrote the one config key, so undoing exactly that — the
# folder and the key — is the whole removal. It would also cost a CLI cold
# start on every boot, which the header of this file exists to avoid.
#
# Idempotent and cheap: one existence test per plugin on a directory that is
# absent on every box after its first boot on this build, and one python read
# of openclaw.json per plugin that writes only when the file still names it.
# It prints ONE line per plugin it removed something of and nothing otherwise,
# and — like the MCP reconcile above — a failure costs one WARN line, never the
# boot: this is an ExecStartPre under `set -euo pipefail`, so the `rm` and the
# python are both under `if`, and a config that cannot be read is left exactly
# as it is (the blocks above have already reported on it).
retire_clawbox_plugin() {
  local plugin_id="$1"
  local dst="$OPENCLAW_HOME_DIR/extensions/$plugin_id"
  local dir_removed=0
  if [ -e "$dst" ] || [ -L "$dst" ]; then
    if rm -rf "$dst" 2>/dev/null; then
      dir_removed=1
    else
      echo "  WARN: could not remove the retired $plugin_id plugin at $dst — the gateway may still load it" >&2
    fi
  fi
  if ! CLAWBOX_RETIRED_PLUGIN_ID="$plugin_id" \
    CLAWBOX_RETIRED_PLUGIN_DST="$dst" \
    CLAWBOX_RETIRED_PLUGIN_DIR_REMOVED="$dir_removed" \
    python3 - "$OPENCLAW_CONFIG" <<'PY'
import json, os, sys, tempfile

cfg_path = sys.argv[1]
plugin_id = os.environ["CLAWBOX_RETIRED_PLUGIN_ID"]
# The one line printed for this plugin names everything it took away, the directory
# the shell half removed included, so the journal says what changed in one
# place.
removed = []
if os.environ.get("CLAWBOX_RETIRED_PLUGIN_DIR_REMOVED") == "1":
    removed.append(os.environ["CLAWBOX_RETIRED_PLUGIN_DST"])


def report():
    if removed:
        print(f"  Removed the retired {plugin_id} plugin: {', '.join(removed)}")


try:
    with open(cfg_path) as f:
        cfg = json.load(f)
except (FileNotFoundError, json.JSONDecodeError, OSError):
    # Nothing to take out of a file that is not there or cannot be read, and
    # writing a fresh one from here would discard whatever it holds. Exit 0:
    # the read failing is not this block's failure to report, and the
    # directory half above has already done its work.
    report()
    sys.exit(0)

already = len(removed)
plugins = cfg.get("plugins")
if isinstance(plugins, dict):
    # `plugins.entries.<id>` is the only key install_clawbox_hook_plugin ever
    # wrote for it. `plugins.allow` / `plugins.deny` are the core's own lists
    # and ClawBox never put our id in them, but an operator tuning a box by
    # hand may have, and an allow-list naming a plugin that is not on disk is
    # a diagnostic too — so the id comes out of those as well.
    entries = plugins.get("entries")
    if isinstance(entries, dict) and plugin_id in entries:
        del entries[plugin_id]
        removed.append(f"plugins.entries.{plugin_id}")
    for key in ("allow", "deny"):
        names = plugins.get(key)
        if isinstance(names, list) and plugin_id in names:
            plugins[key] = [name for name in names if name != plugin_id]
            removed.append(f"plugins.{key}[{plugin_id}]")

if len(removed) == already:
    # The config never named it: nothing to write, and the file's bytes and
    # mtime stay exactly as they were.
    report()
    sys.exit(0)

tmp_fd, tmp_path = tempfile.mkstemp(dir=os.path.dirname(cfg_path), prefix=".openclaw.", suffix=".tmp")
try:
    with os.fdopen(tmp_fd, "w") as f:
        json.dump(cfg, f, indent=2)
    os.replace(tmp_path, cfg_path)
except Exception:
    try:
        os.unlink(tmp_path)
    except Exception:
        pass
    raise
report()
PY
  then
    echo "  WARN: could not drop the retired $plugin_id plugin from $OPENCLAW_CONFIG — the gateway may still try to load it" >&2
  fi
}
retire_clawbox_plugin clawbox-web-taint
retire_clawbox_plugin clawbox-prime-radiant-core

# The core block's own file, which ClawBox wrote while the owner had the Prime
# Radiant `context` setting on: derived from the vault, and read by nothing
# now. Found where the retired plugin read it — `PRIME_RADIANT_DIR` when that
# is an absolute path, else <ClawBox root>/data/prime-radiant — and removed,
# not kept: the vault it was built from is the copy that matters. Silent when
# there is none; a removal that fails is one WARN, never the boot.
CLAWBOX_RETIRED_PR_DIR="$CLAWBOX_ROOT/data/prime-radiant"
case "${PRIME_RADIANT_DIR:-}" in
  /*) CLAWBOX_RETIRED_PR_DIR="$PRIME_RADIANT_DIR" ;;
esac
CLAWBOX_RETIRED_PR_BLOCK="$CLAWBOX_RETIRED_PR_DIR/core-context.json"
if [ -f "$CLAWBOX_RETIRED_PR_BLOCK" ] || [ -L "$CLAWBOX_RETIRED_PR_BLOCK" ]; then
  if rm -f "$CLAWBOX_RETIRED_PR_BLOCK" 2>/dev/null; then
    echo "  Removed the retired Prime Radiant core block: $CLAWBOX_RETIRED_PR_BLOCK"
  else
    echo "  WARN: could not remove the retired Prime Radiant core block at $CLAWBOX_RETIRED_PR_BLOCK — nothing reads it any more" >&2
  fi
fi

"${CLAWBOX_STEP:-:}" "email directive hook"

# ── The outbound EMAIL:-directive hook plugin ───────────────────────────────
#
# `EMAIL:4471` is how the agent tells a ClawBox CHAT that its reply points at a
# message the owner can open: chat-email-refs.ts lifts the line out and the
# bubble shows a card. Telegram, WhatsApp and Discord have no cards, so there
# the line is an internal id printed at the owner (TASK-679). PR #605 stopped
# the email tools ASKING for it on a channel; that half is a sentence in a tool
# result, and a sentence is something a model can misread. This is the
# guarantee behind it.
#
# THE SEAM IS THE CORE'S OWN: `reply_payload_sending`, the typed outbound hook
# ("Mutate or cancel normalized reply payloads before delivery"). It runs after
# the core has already parsed its own MEDIA: and [[…]] directives out and
# before the channel adapter sends, on every delivery path — and it is
# fail-open with a 15 s ceiling, so a fault in our handler is logged and
# skipped, never a reply that does not arrive.
#
# THE SAME PLUGIN NOW CARRIES THE INBOUND HALF: `before_dispatch`, the core's
# typed inbound CLAIM hook ("Handle an inbound message before the normal model
# dispatch"), which is how the owner's "send <code>" reply to a queued email
# reaches ClawBox without a second Telegram bot — see
# scripts/openclaw-plugins/clawbox-email-directives/email-approvals.mjs and
# src/lib/email-approval-reply.ts. It needs no conversation-access grant (the
# core gates only the prompt/agent hooks), so nothing about the config written
# below changes for it.
#
# THE FIRST PLUGIN CLAWBOX EVER SHIPPED INTO OPENCLAW. The four non-stock
# plugins on a box today (deepseek, codex, discord, whatsapp) are all upstream
# packages installed by npm; this one is ours, so it is copied from the
# checkout instead — no registry, no network, and it moves with the app.
#
# WHY HERE. `~/.openclaw` does not survive a factory reset (setup/reset's
# OPENCLAW_DIR wipe), and this script is an ExecStartPre of the gateway unit,
# so every boot puts the plugin back. Same reason register-mcp.sh owns the
# Hermes twin.
CLAWBOX_HOOK_PLUGIN_ID="clawbox-email-directives"
CLAWBOX_HOOK_PLUGIN_SRC="$CLAWBOX_ROOT/scripts/openclaw-plugins/$CLAWBOX_HOOK_PLUGIN_ID"
CLAWBOX_HOOK_PLUGIN_DST="$OPENCLAW_HOME_DIR/extensions/$CLAWBOX_HOOK_PLUGIN_ID"
CLAWBOX_HOOK_PLUGIN_FILES="openclaw.plugin.json package.json index.mjs email-directives.mjs email-approvals.mjs update-commands.mjs decision-commands.mjs"
install_clawbox_hook_plugin "$CLAWBOX_HOOK_PLUGIN_ID" "$CLAWBOX_HOOK_PLUGIN_DST" \
  "EMAIL: directives will reach channels, and approving a queued email, using /update and the update notice's button, or answering a Coding Agent decision from Telegram will not work" \
  "$CLAWBOX_HOOK_PLUGIN_SRC/openclaw.plugin.json" \
  "$CLAWBOX_HOOK_PLUGIN_SRC/package.json" \
  "$CLAWBOX_HOOK_PLUGIN_SRC/index.mjs" \
  "$CLAWBOX_HOOK_PLUGIN_SRC/email-directives.mjs" \
  "$CLAWBOX_HOOK_PLUGIN_SRC/email-approvals.mjs" \
  "$CLAWBOX_HOOK_PLUGIN_SRC/update-commands.mjs" \
  "$CLAWBOX_HOOK_PLUGIN_SRC/decision-commands.mjs"

if [ "$CLAWBOX_HOOK_PLUGIN_READY" = "1" ]; then

  # PROVE IT LOADS — whenever the answer could have changed.
  #
  # `plugins list` is a cold inventory: it reads the config and the manifests,
  # so it would call this plugin "enabled" while its module throws on import or
  # registers nothing. `inspect --runtime` actually loads the module and
  # reports what registered, and the hook names live in the TOP-LEVEL
  # `typedHooks[]` — `plugin.hookNames` is empty even when `hookCount` is not.
  #
  # BUT IT IS NOT FREE, AND THIS SCRIPT EXISTS TO BE FREE. The header of this
  # file records why: seven `openclaw config set` calls at ~10 s of CLI cold
  # start each put ~70 s between systemd "starting" and the gateway listening,
  # and the desktop's OpenClaw iframe renders "Reload gateway" through all of
  # it. `inspect --runtime` is heavier than any of them — a registry snapshot
  # plus a module load of every enabled plugin — and a gateway restart happens
  # on a skill install, a Telegram reconfigure, a provider change, a chat model
  # switch and every crash. Paying it on all of those would put the delay back.
  #
  # So it is gated on a STAMP of the two things that can change the answer: the
  # bytes of the plugin we just copied, and the pinned core they run against. A
  # normal restart matches the stamp and spends nothing. An update, a factory
  # reset (which takes `~/.openclaw` and the stamp with it) or an edited plugin
  # does not match, and pays once.
  #
  # THE SUCCESS STAMP IS ONLY EVER WRITTEN ON SUCCESS, so a box where the hook
  # did not register keeps asking rather than settling for a marker file that
  # says "checked once" — but it asks at a BOUNDED rate, which the second stamp
  # below is for.
  #
  # Advisory, and time-boxed: this is an ExecStartPre, and a plugin that failed
  # to load must cost the box its directive strip, never its gateway.
  # WHERE THE BOOKKEEPING LIVES. Beside `~/.openclaw`, not inside
  # `extensions/`: that directory is the core's own global plugin root and the
  # loader enumerates it. A dot-prefixed plain file would almost certainly be
  # skipped, and "almost certainly" is not a thing to build on — nor is dropping
  # ClawBox state into a directory the harness owns. `$OPENCLAW_HOME_DIR` keeps
  # both properties the stamp needs (beside the thing it describes, and taken by
  # the factory reset that takes the plugin) and is outside the scan.
  CLAWBOX_HOOK_STAMP_FILE="$OPENCLAW_HOME_DIR/.$CLAWBOX_HOOK_PLUGIN_ID-verified"
  # AND A SECOND STAMP, FOR THE ATTEMPTS THAT DID NOT CONFIRM.
  #
  # The success stamp alone left the two inconclusive verdicts unbounded, and
  # those are the ones most likely to be PERMANENT rather than transient: a
  # build with no `plugins inspect` subcommand, a plugin the CLI cannot resolve,
  # an Orin that cannot module-load 44 plugins inside the 45 s ceiling. Such a
  # box never stamps, so it paid the full CLI cold start on EVERY gateway
  # restart — a skill install, a Telegram reconfigure, a provider change, a chat
  # model switch, every crash — for ever, which is the regression the header of
  # this file exists to prevent.
  #
  # So an attempt is recorded too, with its verdict and the time. Nothing has
  # changed and the last answer is fresh: say what it was and move on. The
  # operator still hears about a broken box on every single boot; they just do
  # not pay 10-45 s for the box to repeat itself.
  CLAWBOX_HOOK_ATTEMPT_FILE="$OPENCLAW_HOME_DIR/.$CLAWBOX_HOOK_PLUGIN_ID-attempted"
  CLAWBOX_HOOK_RETRY_AFTER=86400
  # WHAT THE STAMP HAS TO COVER: everything the answer depends on.
  #
  # The plugin's own bytes and the pinned core are the obvious two. The third is
  # the OTHER ENABLED PLUGINS, because `inspect --runtime` module-loads every one
  # of them — and ClawBox itself changes that set AFTER a good verification
  # (`src/app/setup-api/discord/configure/route.ts` and
  # `src/lib/openclaw-config.ts` both write `plugins.entries`, and the gateway
  # restarts). Without this a plugin installed later that breaks the loader
  # would stop ours registering while the boot log positively claimed
  # "unchanged since it was last verified" — a false success of exactly the kind
  # the readback exists to prevent. One `python3` start (~30 ms) against the
  # 10-45 s this gate is here to save.
  CLAWBOX_HOOK_PLUGIN_SET="$(python3 - "$OPENCLAW_CONFIG" <<'PY' 2>/dev/null
import json, sys
try:
    cfg = json.load(open(sys.argv[1]))
    entries = ((cfg.get("plugins") or {}).get("entries") or {})
    if not isinstance(entries, dict):
        raise ValueError
except Exception:
    # Unreadable is its own value: it must not collide with "no plugins".
    print("unreadable")
else:
    print(",".join(sorted(k for k, v in entries.items() if isinstance(v, dict) and v.get("enabled") is True)))
PY
  )" || CLAWBOX_HOOK_PLUGIN_SET="unreadable"
  CLAWBOX_HOOK_STAMP="$( { (cd "$CLAWBOX_HOOK_PLUGIN_SRC" && cat $CLAWBOX_HOOK_PLUGIN_FILES) \
    && printf 'core=%s\nplugins=%s\n' "${OPENCLAW_TARGET:-unpinned}" "$CLAWBOX_HOOK_PLUGIN_SET"; } 2>/dev/null | sha256sum 2>/dev/null | awk '{print $1}' || true)"
  CLAWBOX_HOOK_NEEDS_VERIFY=1
  CLAWBOX_HOOK_BACKOFF=""
  CLAWBOX_HOOK_BACKED_OFF=0
  # An empty stamp means we could not compute one (no sha256sum): verify every
  # boot rather than skip on a comparison that cannot fail.
  if [ -n "$CLAWBOX_HOOK_STAMP" ] \
    && [ "$(cat "$CLAWBOX_HOOK_STAMP_FILE" 2>/dev/null || true)" = "$CLAWBOX_HOOK_STAMP" ]; then
    CLAWBOX_HOOK_NEEDS_VERIFY=0
  elif [ -n "$CLAWBOX_HOOK_STAMP" ]; then
    CLAWBOX_HOOK_ATTEMPT="$(head -n 1 "$CLAWBOX_HOOK_ATTEMPT_FILE" 2>/dev/null || true)"
    CLAWBOX_HOOK_ATTEMPT_REST="${CLAWBOX_HOOK_ATTEMPT#* }"
    CLAWBOX_HOOK_ATTEMPT_WHEN="${CLAWBOX_HOOK_ATTEMPT_REST%% *}"
    case "$CLAWBOX_HOOK_ATTEMPT_WHEN" in ''|*[!0-9]*) CLAWBOX_HOOK_ATTEMPT_WHEN=0 ;; esac
    # `10#` AND NOT JUST THE ALL-DIGITS GUARD ABOVE. To bash arithmetic a leading
    # zero means OCTAL, so `08` and `0899` are all digits and not valid octal:
    # `$(( ))` raises "value too great for base", which is a non-zero status on
    # an assignment under `set -euo pipefail` in an ExecStartPre with no leading
    # `-`. This file rewrites the attempt stamp on any boot the check does not
    # confirm, so a torn write during a power cut is enough — and the gateway
    # would then burn its start limit and sit failed for the hour, coming back to
    # the same file, over a DIAGNOSTIC. Every other branch here is written to
    # make that impossible; the guard only looked as though it did.
    CLAWBOX_HOOK_AGE=$(( $(date +%s 2>/dev/null || echo 0) - 10#$CLAWBOX_HOOK_ATTEMPT_WHEN ))
    # A negative age is a clock that moved (a box with no RTC): re-verify rather
    # than trust a stamp from the future.
    if [ "${CLAWBOX_HOOK_ATTEMPT%% *}" = "$CLAWBOX_HOOK_STAMP" ] \
      && [ "$CLAWBOX_HOOK_AGE" -ge 0 ] && [ "$CLAWBOX_HOOK_AGE" -lt "$CLAWBOX_HOOK_RETRY_AFTER" ]; then
      CLAWBOX_HOOK_NEEDS_VERIFY=0
      CLAWBOX_HOOK_BACKED_OFF=1
      CLAWBOX_HOOK_BACKOFF="${CLAWBOX_HOOK_ATTEMPT_REST#* }"
    fi
  fi
  # The FLAG and not the text: a recorded verdict that came back empty must
  # never fall through to "unchanged since it was last verified", which would
  # report a box that failed the check as a box that passed it.
  if [ "$CLAWBOX_HOOK_BACKED_OFF" = "1" ]; then
    echo "  WARNING: the last runtime check of the $CLAWBOX_HOOK_PLUGIN_ID plugin did not confirm its hook (${CLAWBOX_HOOK_BACKOFF:-no verdict recorded}) and nothing has changed since — not repeating the check this boot" >&2
  elif [ "$CLAWBOX_HOOK_NEEDS_VERIFY" = "0" ]; then
    echo "  EMAIL: directive hook plugin unchanged since it was last verified, skipping the runtime check"
  else
    # WHY THE EXIT STATUS IS KEPT AND STDERR IS READ. Discarding both made two
    # very different boxes print the same mild line: one where the CLI simply
    # could not be run (an UNKNOWN) and one where the CLI ran and did not know
    # this plugin — which is exactly what an undiscovered `extensions/` copy
    # looks like, and is a DEFECT. They are told apart below and they read
    # differently in the journal.
    #
    # The stderr goes to a temp file rather than `$OPENCLAW_HOME_DIR`, and the
    # file is PROVEN WRITABLE before it is used: a redirection that cannot be
    # opened fails the command before it ever runs, and a `refused exit 1` for a
    # CLI that was never invoked is a false failure — on a full disk, the very
    # box most likely to hit it. `/dev/null` is the honest fallback there: no
    # stderr excerpt, and the exit status still classifies correctly.
    CLAWBOX_HOOK_ERR_FILE="$(mktemp 2>/dev/null || true)"
    if [ -z "$CLAWBOX_HOOK_ERR_FILE" ] || ! : > "$CLAWBOX_HOOK_ERR_FILE" 2>/dev/null; then
      CLAWBOX_HOOK_ERR_FILE=/dev/null
    fi
    CLAWBOX_HOOK_RC=0
    # The `|| CLAWBOX_HOOK_RC=$?` is load-bearing: this script runs under
    # `set -e`, where a command substitution that exits non-zero aborts the
    # assignment — i.e. a missing or wedged `openclaw` would stop the gateway
    # from starting because a DIAGNOSTIC could not run.
    # `-k 5`, the same grace register-mcp.sh's two `hermes` calls carry (only
    # the grace — that script deliberately does not split 124/137 on elapsed
    # time, because it has no stamp to protect; the reason is written out at its
    # own classifier). Plain `timeout`
    # only sends SIGTERM, and an `openclaw` that ignores it — or any surviving
    # grandchild of it — keeps this command substitution's pipe open. Bash
    # blocks reading that pipe until EOF, so the assignment completes when the
    # SURVIVOR dies, not when `timeout` returns 124: measured 20 s of wall clock
    # against a 2 s ceiling. This block is an ExecStartPre with no leading `-`,
    # so that stall is the gateway's start time and then the unit's failure,
    # over a diagnostic this block itself calls advisory.
    # ONE constant, because the classifier below compares the elapsed time
    # against it: two copies of 45 that drift would mis-classify every timeout.
    # Deliberately not an environment knob — the Hermes twin's
    # HERMES_CLI_TIMEOUT has to be validated precisely because a user-writable
    # .env can reach it, and `timeout 0` means no timeout at all.
    CLAWBOX_HOOK_CEILING=45
    # What separates a kill worth backing off from one worth re-asking is COST,
    # which is the ground 126|127 go unstamped on: a failed `execve` answers in
    # microseconds. So the threshold is "was it as cheap as that", NOT "did our
    # ceiling fire" — an OOM kill at 40 s on a memory-tight Orin is expensive
    # whoever sent the signal, and leaving it unstamped puts those 40 s back on
    # EVERY gateway restart for ever, which is the regression this file's header
    # exists to prevent and the reason the attempt stamp was added at all.
    CLAWBOX_HOOK_CHEAP=5
    # MONOTONIC, not wall clock. `SECONDS` is `now - shell start`, so a clock
    # STEP inside the measured interval lands straight in the elapsed time — and
    # the Orin has no battery-backed RTC, so it boots with a stale clock and
    # timesyncd steps it in the same few seconds this ExecStartPre runs. A
    # forward step would stamp a 3-second kill as a 3602-second one; a backward
    # step would leave a real 45 s timeout unstamped. `/proc/uptime` is
    # CLOCK_BOOTTIME and immune to both, and `read` is a builtin, so this still
    # costs no fork.
    clawbox_hook_uptime() {
      local up rest
      read -r up rest < /proc/uptime 2>/dev/null || return 1
      up="${up%%.*}"
      case "$up" in ''|*[!0-9]*) return 1 ;; esac
      printf '%s' "$up"
    }
    CLAWBOX_HOOK_BEGAN="$(clawbox_hook_uptime || true)"
    CLAWBOX_HOOK_JSON="$(timeout -k 5 "$CLAWBOX_HOOK_CEILING" "${OPENCLAW_RETRY:-/usr/bin/env}" "$OPENCLAW_BIN" plugins inspect "$CLAWBOX_HOOK_PLUGIN_ID" --runtime --json 2>"$CLAWBOX_HOOK_ERR_FILE")" \
      || CLAWBOX_HOOK_RC=$?
    CLAWBOX_HOOK_ENDED="$(clawbox_hook_uptime || true)"
    if [ -n "$CLAWBOX_HOOK_BEGAN" ] && [ -n "$CLAWBOX_HOOK_ENDED" ]; then
      CLAWBOX_HOOK_ELAPSED=$(( CLAWBOX_HOOK_ENDED - CLAWBOX_HOOK_BEGAN ))
      CLAWBOX_HOOK_TOOK="after ${CLAWBOX_HOOK_ELAPSED}s"
    else
      # No readable /proc/uptime: we cannot say what it cost, so call it
      # EXPENSIVE and stamp — the same rule the stamp itself uses for a missing
      # sha256sum, which is to act rather than skip on a comparison that cannot
      # be made. Backing off wrongly costs one day of re-checking; not backing
      # off wrongly costs the ceiling on every restart for ever.
      CLAWBOX_HOOK_ELAPSED="$CLAWBOX_HOOK_CHEAP"
      CLAWBOX_HOOK_TOOK="after an unmeasured time"
    fi
    CLAWBOX_HOOK_ERR="$(tr '\n\r' '  ' < "$CLAWBOX_HOOK_ERR_FILE" 2>/dev/null | cut -c1-200 || true)"
    # Never `rm` the fallback.
    [ "$CLAWBOX_HOOK_ERR_FILE" = "/dev/null" ] || rm -f "$CLAWBOX_HOOK_ERR_FILE" 2>/dev/null || true
    case "$CLAWBOX_HOOK_RC" in
      # 127 not found, 126 not executable. The CLI never got to have an opinion
      # about this plugin — and it said so in MICROSECONDS, a failed `execve`.
      # There is nothing to save by not asking again, and these are the most
      # transient states on the box: `openclaw` absent or not yet executable
      # during the first boot after an update (this same script repairs npm
      # packages a few hundred lines above), a moved `$OPENCLAW_BIN`, a
      # mid-update restart. So this verdict is NOT stamped: backing a box off
      # for a day over it would print a daily warning about a plugin that is
      # almost certainly loaded and working, which is the false failure the
      # NOTE below exists to avoid.
      126|127)
        CLAWBOX_HOOK_VERDICT="cli-missing exit $CLAWBOX_HOOK_RC${CLAWBOX_HOOK_ERR:+: $CLAWBOX_HOOK_ERR}"
        ;;
      # 124 is `timeout` killing it at the ceiling; 137 is the SIGKILL `-k 5`
      # sends five seconds later when SIGTERM did not move it — `timeout`
      # signals its whole process group and SIGKILL cannot be ignored, so it
      # kills itself too and the caller reads 128+9.
      #
      # STAMPED ON THE COST, NOT ON THE EXIT CODE. Backing a box off for a day
      # is justified by what the run SPENT: a box that burned the ceiling will
      # usually burn it again on the next restart, and 126/127 go unstamped
      # because a failed `execve` costs microseconds. 137 arrives both ways —
      # our own SIGKILL at the ceiling, and the OOM killer on a loaded box with
      # no `timeout` involved — and so does 124, which a CLI can choose as its
      # own exit code. The exit code therefore says nothing about the cost, and
      # the elapsed time says everything: a kill that answered inside
      # CLAWBOX_HOOK_CHEAP seconds is as cheap to repeat as a 127, and anything
      # slower is stamped whoever sent the signal. Stamping a cheap kill buys a
      # day of warning noise AND a day in which a hook that genuinely stopped
      # registering goes unreported; NOT stamping an expensive one puts those
      # seconds back on every restart, for ever.
      124|137)
        if [ "$CLAWBOX_HOOK_ELAPSED" -ge "$CLAWBOX_HOOK_CHEAP" ]; then
          CLAWBOX_HOOK_VERDICT="cli-unavailable exit $CLAWBOX_HOOK_RC $CLAWBOX_HOOK_TOOK${CLAWBOX_HOOK_ERR:+: $CLAWBOX_HOOK_ERR}"
        else
          CLAWBOX_HOOK_VERDICT="cli-killed exit $CLAWBOX_HOOK_RC $CLAWBOX_HOOK_TOOK${CLAWBOX_HOOK_ERR:+: $CLAWBOX_HOOK_ERR}"
        fi
        ;;
      0)
        # The answer travels in the environment rather than down a pipe, because
        # the reader's own program arrives on stdin (`python3 -` plus a
        # heredoc), and a heredoc replaces the pipe rather than queueing behind
        # it.
        CLAWBOX_HOOK_VERDICT="$(CLAWBOX_HOOK_JSON="$CLAWBOX_HOOK_JSON" python3 - <<'PY'
import json, os

raw = os.environ.get("CLAWBOX_HOOK_JSON") or ""
if not raw.strip():
    # Exit 0 and nothing on stdout is a CLI that answered without answering.
    print("cli-unavailable exit 0 with no output")
    raise SystemExit(0)
try:
    data = json.loads(raw)
except Exception:
    print("unreadable the CLI printed something that is not JSON")
    raise SystemExit(0)
if not isinstance(data, dict):
    print("unreadable the CLI printed JSON that is not an object")
    raise SystemExit(0)
plugin = data.get("plugin") if isinstance(data.get("plugin"), dict) else {}
hooks = data.get("typedHooks") if isinstance(data.get("typedHooks"), list) else []
names = [h.get("name") for h in hooks if isinstance(h, dict)]
# BOTH hooks, by NAME and never by count: this plugin registers an outbound
# strip and an inbound approval claim, and a box that loaded only one of them is
# a box where either the EMAIL: line reaches a channel or the owner's "send
# <code>" is answered by the agent instead of the queue. A count would call that
# healthy the moment the numbers happened to line up.
missing = [want for want in ("reply_payload_sending", "before_dispatch") if want not in names]
if not missing:
    print("ok")
else:
    # The diagnostics are what tell an operator WHICH of the failures this is:
    # a manifest the core rejected, a module that threw, a plugin the config
    # never enabled.
    diagnostics = data.get("diagnostics") if isinstance(data.get("diagnostics"), list) else []
    detail = "; ".join(str(d)[:120] for d in diagnostics[:2])
    print("unregistered status={} missing={} hooks={} {}".format(
        plugin.get("status"), ",".join(missing), names or "none", detail).strip())
PY
        )" || CLAWBOX_HOOK_VERDICT="cli-unavailable the verdict reader could not run"
        ;;
      *)
        # The CLI RAN and refused. `plugins inspect` exits non-zero on an id it
        # cannot resolve, which is precisely what an untracked `extensions/`
        # copy the loader never discovered looks like from here.
        CLAWBOX_HOOK_VERDICT="refused exit $CLAWBOX_HOOK_RC${CLAWBOX_HOOK_ERR:+: $CLAWBOX_HOOK_ERR}"
        ;;
    esac
    case "$CLAWBOX_HOOK_VERDICT" in
      ok)
        echo "  ClawBox email hook plugin loaded (reply_payload_sending and before_dispatch registered)"
        printf '%s\n' "$CLAWBOX_HOOK_STAMP" > "$CLAWBOX_HOOK_STAMP_FILE" 2>/dev/null || true
        rm -f "$CLAWBOX_HOOK_ATTEMPT_FILE" 2>/dev/null || true
        ;;
      cli-missing*)
        # UNKNOWN, not a defect, and free to ask again next boot — so no stamp.
        echo "  NOTE: the openclaw CLI could not be run ($CLAWBOX_HOOK_VERDICT), so whether the $CLAWBOX_HOOK_PLUGIN_ID plugin registered its hook is unknown here — it is installed and enabled, and this will be re-checked on the next start" >&2
        ;;
      cli-killed*)
        # It answered inside the CHEAP window, so this script's `timeout` is NOT
        # what stopped it: a kill from outside (the OOM killer on a loaded box,
        # an operator, a restart) or the CLI's own exit code. UNKNOWN either
        # way, and it cost nothing — so no stamp, exactly like 126/127.
        echo "  NOTE: 'openclaw plugins inspect $CLAWBOX_HOOK_PLUGIN_ID --runtime' answered within ${CLAWBOX_HOOK_CHEAP}s ($CLAWBOX_HOOK_VERDICT) — a kill from outside or the CLI's own exit code, not this script's timeout, and cheap to repeat — so whether the plugin registered its hook is unknown here; it is installed and enabled, and this will be re-checked on the next start" >&2
        ;;
      cli-unavailable*)
        # UNKNOWN, not a defect: telling an operator "directives will still
        # reach channels" about a box where the hook is registered and working
        # is a false failure, and one they see every boot is one they stop
        # reading.
        echo "  NOTE: the openclaw CLI could not be run ($CLAWBOX_HOOK_VERDICT), so whether the $CLAWBOX_HOOK_PLUGIN_ID plugin registered its hook is unknown here — it is installed and enabled" >&2
        printf '%s %s %s\n' "$CLAWBOX_HOOK_STAMP" "$(date +%s 2>/dev/null || echo 0)" "$CLAWBOX_HOOK_VERDICT" \
          > "$CLAWBOX_HOOK_ATTEMPT_FILE" 2>/dev/null || true
        ;;
      refused*|unreadable*)
        # A DEFECT, and the shape an undiscovered plugin makes. Said plainly,
        # because the whole OpenClaw half of this feature does nothing here.
        echo "  WARNING: 'openclaw plugins inspect $CLAWBOX_HOOK_PLUGIN_ID --runtime' did not answer ($CLAWBOX_HOOK_VERDICT) — the plugin may not be discovered at all and EMAIL: directives may still reach channels" >&2
        printf '%s %s %s\n' "$CLAWBOX_HOOK_STAMP" "$(date +%s 2>/dev/null || echo 0)" "$CLAWBOX_HOOK_VERDICT" \
          > "$CLAWBOX_HOOK_ATTEMPT_FILE" 2>/dev/null || true
        ;;
      *)
        echo "  WARNING: the $CLAWBOX_HOOK_PLUGIN_ID plugin did not register both of its hooks — EMAIL: directives may still reach channels, and approving a queued email from Telegram will not work ($CLAWBOX_HOOK_VERDICT)" >&2
        printf '%s %s %s\n' "$CLAWBOX_HOOK_STAMP" "$(date +%s 2>/dev/null || echo 0)" "$CLAWBOX_HOOK_VERDICT" \
          > "$CLAWBOX_HOOK_ATTEMPT_FILE" 2>/dev/null || true
        ;;
    esac
  fi
fi

"${CLAWBOX_STEP:-:}" "DeepSeek provider plugin"
# Seed CLAWBOX.md in the OpenClaw workspace so the agent's session-start
# context includes ClawBox-specific guidance (where user-installed skills
# actually live, how to control the desktop Chromium via the browser_*
# MCP tools, how to install/uninstall skills through the App Store
# instead of manipulating the filesystem directly). Without this, the
# base OpenClaw agent defaults don't know any of those conventions and
# falls back to guessing paths — which has misled it before (e.g.
# checking .npm-global/.../openclaw/skills for user skills and finding
# "nothing", even though the skill is installed at
# <workspace>/skills/) — and, on the box this top-up was written for, into
# queueing an operator-approval proposal for a gateway restart nothing here
# can render (TASK-612).
#
# OpenClaw 2 unbundled the DeepSeek provider into its own plugin
# (@openclaw/deepseek-provider) and refuses gateway readiness while a
# configured provider has no consented plugin behind it. ClawBox AI rides
# the deepseek provider on every paired box, and the configure route writes
# openclaw.json directly (it never runs onboarding), so nothing else
# installs the plugin — the first 2026.8.1 boot on a paired box parked at
# "Plugin \"deepseek\" requires capability consent" until it was installed
# by hand. Heal it here, exactly like the codex plugin above: idempotent
# (the payload check — from either registry since TASK-1302, see
# `clawbox_deepseek_plugin_on_disk`), consent given explicitly, non-fatal — a
# failed install leaves the gateway refusing readiness with its own clear message.
if [ "$CLAWBOX_OPENCLAW_V2" = "1" ] && ! clawbox_deepseek_plugin_on_disk "$OPENCLAW_HOME_DIR"; then
  # TOTAL, like the reader in the background-job block below and the two
  # assignments above: this is a BLOCKING ExecStartPre under `set -euo
  # pipefail`, so an unhandled shape here is not a bad answer, it is NO
  # GATEWAY. The `except` list catches what was foreseen — and a config whose
  # bytes are not UTF-8 raises `UnicodeDecodeError`, a `ValueError` that is NOT
  # a `json.JSONDecodeError`, so it escapes. The fallback is this site's own
  # documented default, the one its except-branch already prints.
  NEEDS_DEEPSEEK_PLUGIN="$(python3 - "$OPENCLAW_CONFIG" <<'PY'
import json, sys
try:
    cfg = json.load(open(sys.argv[1]))
except (OSError, json.JSONDecodeError):
    print("0"); sys.exit(0)
providers = ((cfg.get("models") or {}).get("providers") or {})
deepseek = providers.get("deepseek")
key = deepseek.get("apiKey") if isinstance(deepseek, dict) else None
print("1" if isinstance(key, str) and key.strip() else "0")
PY
)" || NEEDS_DEEPSEEK_PLUGIN=0
  if [ "$NEEDS_DEEPSEEK_PLUGIN" = "1" ]; then
    # Pinned to the INSTALLED core, like @openclaw/codex above. The plugin is
    # cut from the openclaw/openclaw tree with the core's own version number
    # and each release declares the plugin API it needs: the day 2026.8.2
    # shipped, the unpinned spec resolved to a build wanting ">=2026.8.2",
    # the pinned 2026.8.1 runtime refused it ("requires plugin API
    # >=2026.8.2, but this OpenClaw runtime exposes 2026.8.1"), and every
    # fresh install parked at a gateway that would not report ready. The
    # binary decides, not the pin file: it is the process that loads the
    # plugin, and the two disagree mid-update.
    #
    # THREE SPECS, in the order src/lib/openclaw-deepseek-plugin.ts walks them
    # for the configure route and the Settings Retry (TASK-1302): the core's
    # build from ClawHub, the SAME build from npm, and only then the unpinned
    # ClawHub spec, for a core with no plugin build of its own version at all.
    # ClawHub does not carry every release npm does — it has no 2026.9.4, the
    # build the 4.1 core needs ("Version not found on ClawHub"), while npm has
    # 2026.9.1 through 2026.9.6 — and the unpinned spec cannot stand in for it:
    # it resolves `latest`, 2026.9.6, which declares `pluginApi >=2026.9.6` and
    # which the 2026.9.4 runtime refuses. Every 4.1 box parked at "Repair
    # needed" with both registries up. `--force` on the npm spec only: the CLI
    # reads it as the consent to a non-ClawHub source, and this block runs only
    # when no payload for the running core is on disk, so whatever it replaces
    # is stale.
    DEEPSEEK_PLUGIN_SPEC="clawhub:@openclaw/deepseek-provider"
    DEEPSEEK_PLUGIN_PINNED=""
    DEEPSEEK_PLUGIN_NPM_PINNED=""
    if [ -n "$CLAWBOX_OPENCLAW_EFFECTIVE" ]; then
      DEEPSEEK_PLUGIN_PINNED="${DEEPSEEK_PLUGIN_SPEC}@${CLAWBOX_OPENCLAW_EFFECTIVE}"
      DEEPSEEK_PLUGIN_NPM_PINNED="npm:@openclaw/deepseek-provider@${CLAWBOX_OPENCLAW_EFFECTIVE}"
    fi
    echo "  Installing @openclaw/deepseek-provider (OpenClaw 2 unbundled it; ClawBox AI needs it)..."
    # CAPTURED (TASK-1088), like the codex install above: the row below used to
    # say "the device may be offline" whatever the core had actually answered.
    # The LAST refusal is the one kept (TASK-1302): each spec is tried because
    # the one before it failed, so the earlier refusals are already answered,
    # and the 4.1 row kept the pinned spec's "Version not found on ClawHub"
    # while the refusal actually in the way was the fallback's.
    DEEPSEEK_INSTALL_RC=""
    DEEPSEEK_INSTALL_OUT=""
    DEEPSEEK_INSTALLED=""
    DEEPSEEK_CLAWHUB_TIMED_OUT=""
    for DEEPSEEK_TRY_SPEC in $DEEPSEEK_PLUGIN_PINNED $DEEPSEEK_PLUGIN_NPM_PINNED $DEEPSEEK_PLUGIN_SPEC; do
      DEEPSEEK_TRY_RC=0
      case "$DEEPSEEK_TRY_SPEC" in
        npm:*)
          clawbox_run_openclaw_capture 180 plugins install "$DEEPSEEK_TRY_SPEC" --force --accept-capabilities \
            || DEEPSEEK_TRY_RC=$?
          ;;
        *)
          # A ClawHub that let one spec run into its deadline will not answer
          # the next either (the 2026-09-01 clawhub.dev outage burned the full
          # timeout on every attempt). Skipping it keeps this BLOCKING
          # ExecStartPre to the two attempts it spent before the npm step, well
          # inside the unit's TimeoutStartSec.
          if [ -n "$DEEPSEEK_CLAWHUB_TIMED_OUT" ]; then continue; fi
          clawbox_run_openclaw_capture 180 plugins install "$DEEPSEEK_TRY_SPEC" --accept-capabilities \
            || DEEPSEEK_TRY_RC=$?
          case "$DEEPSEEK_TRY_RC" in 124|137) DEEPSEEK_CLAWHUB_TIMED_OUT=1 ;; esac
          ;;
      esac
      if [ "$DEEPSEEK_TRY_RC" = "0" ]; then
        DEEPSEEK_INSTALLED="$DEEPSEEK_TRY_SPEC"
        break
      fi
      DEEPSEEK_INSTALL_RC="$DEEPSEEK_TRY_RC"
      DEEPSEEK_INSTALL_OUT="$CLAWBOX_CLI_OUT"
    done
    if [ -n "$DEEPSEEK_INSTALLED" ]; then
      echo "  DeepSeek provider plugin installed ($DEEPSEEK_INSTALLED)"
      # Switches the entry on first while a row is on file, whatever its
      # `disabled` says (TASK-1302): the install kept an explicit `false`, and
      # its `--accept-capabilities` already recorded the consent — measured on
      # 2026.9.4, `config set` on then answers loaded, activated, and no consent
      # diagnostic. With no row, an entry that is off is the owner's.
      clawbox_plugin_repair_clear deepseek
      if [ "$(clawbox_plugin_entry_enabled deepseek)" != "1" ]; then
        if [ "$(clawbox_deepseek_row_needs_switch_on)" = "1" ]; then
          # The clear kept the row because the entry could not be switched on.
          # Say THAT, not the refusal this install has just got past; a
          # `consent` row, because `plugins enable` is the repair it needs.
          clawbox_plugin_boot_without deepseek consent \
            "The DeepSeek provider plugin, which ClawBox AI runs on, is installed ($DEEPSEEK_INSTALLED) but could not be switched on."
        else
          echo "  The deepseek plugin entry is switched off and no repair record asks for it; leaving it as the owner set it"
        fi
      fi
    else
      DEEPSEEK_INSTALL_CAUSE="$(clawbox_plugin_cli_cause "openclaw plugins install" "${DEEPSEEK_INSTALL_RC:-1}" "$DEEPSEEK_INSTALL_OUT")"
      # STATED PRECISELY, because this one is not fully repairable from here.
      # The readiness refusal for DeepSeek comes from a CONFIGURED PROVIDER with
      # no plugin behind it, not from an enabled plugin entry — so switching an
      # entry off (there may not even be one) does not always clear it, and the
      # only thing that would is removing the provider, which would take ClawBox
      # AI off the box without the owner asking. The marker is what makes the
      # difference visible in Settings instead of leaving a boot loop nobody can
      # read.
      echo "  WARN: could not install @openclaw/deepseek-provider; recording it for repair in Settings.$DEEPSEEK_INSTALL_CAUSE"
      clawbox_plugin_boot_without deepseek install \
        "The DeepSeek provider plugin, which ClawBox AI runs on, could not be installed. The device may be offline, or the package registry unreachable.$DEEPSEEK_INSTALL_CAUSE" \
        "${DEEPSEEK_PLUGIN_PINNED:-$DEEPSEEK_PLUGIN_SPEC}"
    fi
  fi
elif [ "$CLAWBOX_OPENCLAW_V2" = "1" ] && [ "$(clawbox_deepseek_row_needs_switch_on)" = "1" ]; then
  # The payload for this core is on disk, the entry is off, and the row is
  # still open: the state a Retry's install left on the board (TASK-1302).
  # See `clawbox_deepseek_switch_on_for_row`.
  clawbox_deepseek_switch_on_for_row
fi
"${CLAWBOX_STEP:-:}" "workspace and bootstrap"
# Resolve the workspace from agents.defaults.workspace in openclaw.json,
# matching the same logic getSkillsDir() uses on the ClawBox API side —
# falls back to ~/.openclaw/workspace when unset, handles absolute vs
# tilde-relative vs bare-name values, and is safe when the file is
# missing (fresh factory-reset state).
# TOTAL, like the reader in the background-job block below and the two
# assignments above: this is a BLOCKING ExecStartPre under `set -euo
# pipefail`, so an unhandled shape here is not a bad answer, it is NO
# GATEWAY. The `except` list catches what was foreseen — and a config whose
# bytes are not UTF-8 raises `UnicodeDecodeError`, a `ValueError` that is NOT
# a `json.JSONDecodeError`, so it escapes. The fallback is this site's own
# documented default, the one its except-branch already prints.
CLAWBOX_WORKSPACE="$(python3 - "$OPENCLAW_CONFIG" <<'PY'
import json, os, sys
default = os.path.expanduser("~/.openclaw/workspace")
try:
    with open(sys.argv[1]) as f:
        cfg = json.load(f)
    ws = cfg.get("agents", {}).get("defaults", {}).get("workspace")
except (OSError, json.JSONDecodeError, KeyError):
    ws = None
if isinstance(ws, str) and ws.strip():
    ws = os.path.expanduser(ws.strip())
    print(ws if os.path.isabs(ws) else os.path.join(os.path.expanduser("~/.openclaw"), ws))
else:
    print(default)
PY
)" || CLAWBOX_WORKSPACE="$HOME/.openclaw/workspace"
# --- clawbox bootstrap seed ---
# ClawBox's own first-conversation ritual.
#
# OpenClaw arms an introduction ("birth sequence") the first time the agent
# replies in a brand-new workspace: it writes BOOTSTRAP.md, the agent works
# through it and deletes the file, and the workspace is stamped complete so it
# never runs again. The template it would use lives inside the npm package and
# asks what to call the ASSISTANT — it never asks the owner's name. With the
# "Your name" field gone from Settings, that first conversation is the only
# thing on the device that asks, so the script has to be ours. A BOOTSTRAP.md
# that is already on disk is adopted verbatim (upstream seeds it with a
# write-if-missing), so pre-writing ours here is the supported way to ship one
# and it survives a reinstall of the openclaw package, which patching the
# package's own templates would not.
#
# GENUINELY FRESH ONLY. The test is not "there is no BOOTSTRAP.md": on a box
# that has already been introduced, BOOTSTRAP.md is absent precisely BECAUSE
# the ritual finished, and seeding on that test alone would re-run the
# introduction on every ordinary reboot. So every file the first turn would
# have created, and every trace of a working agent, has to be absent too.
#
# This is also the one write in this section that must reach a workspace that
# does not exist yet: factory reset empties ~/.openclaw wholesale, and without
# the directory the gateway would create it on the first turn and seed the
# stock ritual before we ever got a say. An empty workspace directory is not
# itself evidence of a configured agent, so creating it changes nothing else.
#
# NEVER ON A SET-UP BOX (TASK-1528). Once the setup wizard is complete the box
# answers its first chat message like any other: no introductions, no "what
# should I call you". So the seed is for a box whose wizard is still running,
# and on a set-up box this block does the opposite — it RETIRES a ritual that
# is still pending, which is how boxes updated with one armed stop running it.
# The wizard's last step and the five-minute heartbeat do the same from the app
# (retireOnboardingRitual in src/lib/language-persona.ts); this is the boot
# path, and the one that covers a workspace OpenClaw creates after setup — a
# switch from Hermes, a workspace someone emptied.
#
# Retiring is two steps, in this order. USER.md first, if there is none: a
# USER.md that differs from OpenClaw's template is what makes it treat the
# workspace as configured, so taking BOOTSTRAP.md away from a workspace it has
# not seen yet without one would have it seed its STOCK ritual in place of ours.
# Then BOOTSTRAP.md is MOVED, never deleted, into .clawbox-retired/ inside the
# workspace, where OpenClaw injects nothing; with it gone OpenClaw stamps the
# workspace complete. A USER.md that is already there is the agent's and is
# never rewritten. The USER.md written here is byte-for-byte clawboxUserMd() in
# src/lib/language-persona.ts; the onboarding test drives both and compares.
#
# EXCEPT ON A TRIAL VM (TASK-3480). scripts/trial/build-image.sh completes the
# setup when it builds the image and leaves /etc/clawbox/trial-image on it and
# every clone, but the owner of a clone has never met the assistant: there the
# ritual is kept while it is still ahead — armed (BOOTSTRAP.md present, with
# whatever OpenClaw put beside it) or a genuinely fresh workspace, which is
# seeded as on a box still in its wizard. The marker's path is a variable only
# so the suite can point it at a temporary file; the unit never sets it.
# retireOnboardingRitual() keeps the same exception.
CLAWBOX_BOOTSTRAP_SRC="$CLAWBOX_ROOT/config/clawbox-bootstrap.md"
CLAWBOX_BOOTSTRAP_DST="$CLAWBOX_WORKSPACE/BOOTSTRAP.md"
CLAWBOX_SETUP_STORE="${CLAWBOX_DEVICE_STORE:-$CLAWBOX_ROOT/data/config.json}"
CLAWBOX_TRIAL_IMAGE_MARKER="${CLAWBOX_TRIAL_IMAGE_MARKER:-/etc/clawbox/trial-image}"
CLAWBOX_SETUP_DONE=0
# A grep, like update_owns_box: the store is JSON.stringify's `"key": value`.
# A store that cannot be read says "not set up", which keeps today's behaviour.
if [ -r "$CLAWBOX_SETUP_STORE" ] \
  && grep -Eq '"setup_complete"[[:space:]]*:[[:space:]]*true' "$CLAWBOX_SETUP_STORE" 2>/dev/null; then
  CLAWBOX_SETUP_DONE=1
fi
# Nothing the first turn creates and no trace of a working agent: the one
# freshness test, for the seed below and for the trial exception.
CLAWBOX_WORKSPACE_FRESH=0
if [ ! -e "$CLAWBOX_WORKSPACE/USER.md" ] \
  && [ ! -e "$CLAWBOX_WORKSPACE/IDENTITY.md" ] \
  && [ ! -e "$CLAWBOX_WORKSPACE/SOUL.md" ] \
  && [ ! -e "$CLAWBOX_WORKSPACE/AGENTS.md" ] \
  && [ ! -e "$CLAWBOX_WORKSPACE/MEMORY.md" ] \
  && [ ! -d "$CLAWBOX_WORKSPACE/memory" ]; then
  CLAWBOX_WORKSPACE_FRESH=1
fi
CLAWBOX_TRIAL_RITUAL=0
if [ "$CLAWBOX_SETUP_DONE" = 1 ] && [ -f "$CLAWBOX_TRIAL_IMAGE_MARKER" ] \
  && { [ -e "$CLAWBOX_BOOTSTRAP_DST" ] || [ -L "$CLAWBOX_BOOTSTRAP_DST" ] || [ "$CLAWBOX_WORKSPACE_FRESH" = 1 ]; }; then
  CLAWBOX_TRIAL_RITUAL=1
  echo "  Trial VM: the first-conversation ritual stays for the owner's first chat"
fi
# Not while Hermes is the harness in play on a dual box, whose OpenClaw gateway
# keeps running beside it. A USER.md here would have clawbox-identity-sync.sh
# read this workspace as introduced and, with the canonical identity still
# marked provisional, copy it over the USER.md Hermes has been keeping. The
# switch back to OpenClaw retires the ritual from the app (harness/select) —
# this start read the store before that switch was persisted.
if [ "$CLAWBOX_SETUP_DONE" = 1 ] \
  && grep -Eq '"active_harness"[[:space:]]*:[[:space:]]*"hermes"' "$CLAWBOX_SETUP_STORE" 2>/dev/null; then
  echo "  Setup is complete and Hermes is the active harness: the OpenClaw workspace waits for the switch back"
elif [ "$CLAWBOX_SETUP_DONE" = 1 ] && [ "$CLAWBOX_TRIAL_RITUAL" = 0 ]; then
  CLAWBOX_USER_MD="$CLAWBOX_WORKSPACE/USER.md"
  if [ ! -e "$CLAWBOX_USER_MD" ] && [ ! -L "$CLAWBOX_USER_MD" ]; then
    # Written whole to a temporary name and LINKED into place, so a write cut
    # short (a full eMMC) never leaves a fragment under the real name, and a
    # USER.md that appeared in the meantime is never replaced (`ln` refuses).
    CLAWBOX_USER_TMP="$CLAWBOX_USER_MD.clawbox-$$.tmp"
    if mkdir -p "$CLAWBOX_WORKSPACE" 2>/dev/null \
      && CLAWBOX_SETUP_STORE="$CLAWBOX_SETUP_STORE" CLAWBOX_USER_OUT="$CLAWBOX_USER_TMP" python3 - <<'PY_USER'
import json, os, re, unicodedata

# The owner's name, if the agent ever stored one: the setup wizard does not ask.
# Free text that lands in the agent's system prompt, so the same rule as
# personaOwnerName() in src/lib/language-persona.ts — letters, marks, digits,
# spaces and .'- only, and nothing longer than the 64 characters the
# preferences_set tool accepts.
name = None
try:
    with open(os.environ.get("CLAWBOX_SETUP_STORE", ""), encoding="utf-8") as fh:
        raw = json.load(fh).get("pref:ui_user_name")
except (OSError, ValueError, AttributeError):
    raw = None
if isinstance(raw, str):
    # Whitespace by category, not `\s`: Python's and JavaScript's differ, and
    # this must match personaOwnerName() byte for byte.
    cleaned = "".join(
        " " if unicodedata.category(c)[0] == "Z" or c in "\t\n\v\f\r" else c
        for c in raw
    )
    cleaned = "".join(
        c for c in cleaned if unicodedata.category(c)[0] in "LMN" or c in " .'-"
    )
    cleaned = re.sub(r" {2,}", " ", cleaned).strip()
    if cleaned and len(cleaned) <= 64:
        name = cleaned
value = " " + name if name else ""

text = "\n".join([
    "# USER.md - About Your Human",
    "",
    "_ClawBox started this file when the owner finished setting up the box. Fill it in as you learn about them._",
    "",
    "- **Name:**" + value,
    "- **What to call them:**" + value,
    "- **Timezone:**",
    "- **Notes:**",
    "",
    "## Context",
    "",
    "_The owner has already set this box up. Answer their first message like any other: no introductions, and no",
    "asking what to call you or them. When they mention their name or how they like to be addressed, record it here._",
    "",
])
with open(os.environ["CLAWBOX_USER_OUT"], "w", encoding="utf-8") as fh:
    fh.write(text)
PY_USER
    then
      # `mv -n` is the fallback for a filesystem without hard links; it, too,
      # never replaces a file that is already there.
      if ln "$CLAWBOX_USER_TMP" "$CLAWBOX_USER_MD" 2>/dev/null \
        || { [ ! -e "$CLAWBOX_USER_MD" ] && mv -n "$CLAWBOX_USER_TMP" "$CLAWBOX_USER_MD" 2>/dev/null \
          && [ -e "$CLAWBOX_USER_MD" ]; }; then
        echo "  Setup is complete: started USER.md so OpenClaw treats the workspace as configured"
      elif [ ! -e "$CLAWBOX_USER_MD" ]; then
        echo "  WARNING: could not write USER.md; the first-conversation ritual stays until the next start" >&2
      fi
    else
      echo "  WARNING: could not write USER.md; the first-conversation ritual stays until the next start" >&2
    fi
    rm -f "$CLAWBOX_USER_TMP" 2>/dev/null || true
    unset CLAWBOX_USER_TMP
  fi
  if { [ -e "$CLAWBOX_BOOTSTRAP_DST" ] || [ -L "$CLAWBOX_BOOTSTRAP_DST" ]; } \
    && { [ -e "$CLAWBOX_USER_MD" ] || [ -L "$CLAWBOX_USER_MD" ]; }; then
    CLAWBOX_RETIRED_DIR="$CLAWBOX_WORKSPACE/.clawbox-retired"
    CLAWBOX_RETIRED_DST="$CLAWBOX_RETIRED_DIR/BOOTSTRAP.md"
    if [ -e "$CLAWBOX_RETIRED_DST" ] || [ -L "$CLAWBOX_RETIRED_DST" ]; then
      CLAWBOX_RETIRED_DST="$CLAWBOX_RETIRED_DIR/BOOTSTRAP-$(date -u +%Y-%m-%dT%H-%M-%S)-$$.md"
    fi
    # `mv -n`: a move, never a delete, and never over an earlier retired copy.
    if mkdir -p "$CLAWBOX_RETIRED_DIR" 2>/dev/null \
      && mv -n "$CLAWBOX_BOOTSTRAP_DST" "$CLAWBOX_RETIRED_DST" 2>/dev/null \
      && [ ! -e "$CLAWBOX_BOOTSTRAP_DST" ]; then
      echo "  Setup is complete: retired the first-conversation ritual to $CLAWBOX_RETIRED_DST"
    else
      echo "  WARNING: could not retire BOOTSTRAP.md; the first-conversation ritual may still run" >&2
    fi
    unset CLAWBOX_RETIRED_DIR CLAWBOX_RETIRED_DST
  fi
  unset CLAWBOX_USER_MD
elif [ -r "$CLAWBOX_BOOTSTRAP_SRC" ] \
  && [ ! -e "$CLAWBOX_BOOTSTRAP_DST" ] \
  && [ "$CLAWBOX_WORKSPACE_FRESH" = 1 ]; then
  # Guarded like every other write here: config/clawbox-gateway.service runs
  # this script as a bare ExecStartPre under `set -euo pipefail`, so a failure
  # is the unit's failure and the box loses its assistant over a text file.
  if mkdir -p "$CLAWBOX_WORKSPACE" 2>/dev/null \
    && install -m 644 "$CLAWBOX_BOOTSTRAP_SRC" "$CLAWBOX_BOOTSTRAP_DST"; then
    echo "  Seeded ClawBox's BOOTSTRAP.md into a fresh OpenClaw workspace"
  else
    # The same partial-write hole the CLAWBOX.md seed below closes, in the same
    # verb, and its consequence is worse. `install` that stops part way — ENOSPC
    # on a full eMMC, the first-boot and post-factory-reset path — leaves a
    # fragment, and the guard above is `[ ! -e ]`, which a fragment satisfies
    # FOREVER. The script's own rule is that a BOOTSTRAP.md already on disk is
    # adopted verbatim, so OpenClaw would run the birth sequence against a ritual
    # cut off mid-sentence, delete the file when it thinks it is done, and stamp
    # the workspace complete: the owner is never asked their name, permanently,
    # with no second chance. The enclosing `[ ! -e "$CLAWBOX_BOOTSTRAP_DST" ]`
    # proves the file did not exist before this attempt, so removing it destroys
    # nothing and the next boot re-seeds from scratch.
    rm -f "$CLAWBOX_BOOTSTRAP_DST" 2>/dev/null || true
    # Not fatal, and not silent: OpenClaw still runs its own introduction, it
    # just will not ask the owner their name.
    echo "  WARNING: could not seed BOOTSTRAP.md; OpenClaw will use its own ritual" >&2
  fi
fi
unset CLAWBOX_WORKSPACE_FRESH CLAWBOX_TRIAL_RITUAL
# --- end clawbox bootstrap seed ---

# Make sure the workspace skills root exists before the gateway starts.
# OpenClaw's skills watcher (skills.load.watch, on by default) hands each
# configured root to chokidar once, when a turn first builds the skills
# snapshot; a root that does not exist at that moment is simply never watched,
# and it is not re-attached later because the watch target list has not
# changed. Creating the directory up front means the very first skill a
# customer installs lands in an already-watched root, so the running gateway
# notices it without being restarted.
if [ -d "$CLAWBOX_WORKSPACE" ]; then
  mkdir -p "$CLAWBOX_WORKSPACE/skills" 2>/dev/null || true
fi

"${CLAWBOX_STEP:-:}" "language, Prime Radiant and backup hooks"

# ── Each ClawBox user's own language ───────────────────────────────────────
#
# A ClawBox user other than the owner may pick a language of their own in
# Settings → Language. ClawBox keeps it in the device store
# (`ui_language_by_user`), apart from the box default the persona carries
# (src/lib/user-language.ts), so one person's pick never changes the agent's
# language for the owner, another user or a cron run. This plugin hands it to
# the agent in that user's own chat, and nowhere else.
#
# HARNESS FIRST: the core's typed `before_prompt_build` hook returning
# `appendSystemContext` — rebuilt with the system prompt on every turn, never
# written into the transcript, and read again after a pick with no gateway
# restart. A non-bundled plugin's prompt hook needs the core's
# `hooks.allowConversationAccess` grant, which the installer writes for this
# plugin. Installed on every box: with no user picks there is nothing to add.
CLAWBOX_USER_LANG_ID="clawbox-user-language"
CLAWBOX_USER_LANG_SRC="$CLAWBOX_ROOT/scripts/openclaw-plugins/$CLAWBOX_USER_LANG_ID"
CLAWBOX_USER_LANG_DST="$OPENCLAW_HOME_DIR/extensions/$CLAWBOX_USER_LANG_ID"
CLAWBOX_HOOK_PLUGIN_CONVERSATION_ACCESS=1 install_clawbox_hook_plugin "$CLAWBOX_USER_LANG_ID" "$CLAWBOX_USER_LANG_DST" \
  "a ClawBox user's chat answers in the box's language rather than their own" \
  "$CLAWBOX_USER_LANG_SRC/openclaw.plugin.json" \
  "$CLAWBOX_USER_LANG_SRC/package.json" \
  "$CLAWBOX_USER_LANG_SRC/index.mjs" \
  "$CLAWBOX_USER_LANG_SRC/user-language.mjs"

# Cheap proof the installed copy loads, registers its hook, and speaks only in
# a user's own chat — one `node` start, no CLI.
CLAWBOX_USER_LANG_NODE="$(command -v node 2>/dev/null || true)"
if [ "$CLAWBOX_HOOK_PLUGIN_READY" = "1" ] && [ -n "$CLAWBOX_USER_LANG_NODE" ]; then
  if ! CLAWBOX_USER_LANG_DST="$CLAWBOX_USER_LANG_DST" "$CLAWBOX_USER_LANG_NODE" --input-type=module -e '
    const dir = process.env.CLAWBOX_USER_LANG_DST;
    const plugin = (await import(`${dir}/index.mjs`)).default;
    const hooks = [];
    plugin.register({ on: (name) => hooks.push(name), config: {} });
    if (!hooks.includes("before_prompt_build")) throw new Error("no before_prompt_build hook");
    const { promptContext } = await import(`${dir}/user-language.mjs`);
    const languages = async () => new Map([["alice", "de"]]);
    if (!(await promptContext({ sessionKey: "agent:main:clawbox-user-alice" }, languages))) throw new Error("a user chat would not get its language");
    if (await promptContext({ sessionKey: "agent:main:main" }, languages)) throw new Error("the owner chat would get a user language");
  ' 2>&1; then
    echo "  WARNING: the installed $CLAWBOX_USER_LANG_ID plugin did not load or did not register its hook — a ClawBox user's chat answers in the box's language rather than their own" >&2
  fi
fi

# ── Lean mode for the on-device model ─────────────────────────────────────
#
# scripts/openclaw-plugins/clawbox-local-lean: a turn on the llamacpp model
# gets a short system prompt and six tools; every cloud turn keeps OpenClaw's
# full prompt and tools. HARNESS FIRST: the core's typed `before_prompt_build`
# hook, which may return `systemPrompt` and `toolsAllow` for one turn and names
# the attempt's provider — the core has no per-model prompt setting. Its prompt
# hook needs the `hooks.allowConversationAccess` grant: it reads the current
# message to tell which language to answer in.
CLAWBOX_LOCAL_LEAN_ID="clawbox-local-lean"
CLAWBOX_LOCAL_LEAN_SRC="$CLAWBOX_ROOT/scripts/openclaw-plugins/$CLAWBOX_LOCAL_LEAN_ID"
CLAWBOX_LOCAL_LEAN_DST="$OPENCLAW_HOME_DIR/extensions/$CLAWBOX_LOCAL_LEAN_ID"
CLAWBOX_HOOK_PLUGIN_CONVERSATION_ACCESS=1 install_clawbox_hook_plugin "$CLAWBOX_LOCAL_LEAN_ID" "$CLAWBOX_LOCAL_LEAN_DST" \
  "the on-device model gets OpenClaw's full system prompt and tool catalog, which a ~2B model cannot follow" \
  "$CLAWBOX_LOCAL_LEAN_SRC/openclaw.plugin.json" \
  "$CLAWBOX_LOCAL_LEAN_SRC/package.json" \
  "$CLAWBOX_LOCAL_LEAN_SRC/index.mjs" \
  "$CLAWBOX_LOCAL_LEAN_SRC/local-lean.mjs"

CLAWBOX_LOCAL_LEAN_NODE="$(command -v node 2>/dev/null || true)"
if [ "$CLAWBOX_HOOK_PLUGIN_READY" = "1" ] && [ -n "$CLAWBOX_LOCAL_LEAN_NODE" ]; then
  if ! CLAWBOX_LOCAL_LEAN_DST="$CLAWBOX_LOCAL_LEAN_DST" "$CLAWBOX_LOCAL_LEAN_NODE" --input-type=module -e '
    const dir = process.env.CLAWBOX_LOCAL_LEAN_DST;
    const plugin = (await import(`${dir}/index.mjs`)).default;
    const handlers = {};
    plugin.register({ on: (name, fn) => { handlers[name] = fn; }, config: {} });
    const hook = handlers.before_prompt_build;
    if (typeof hook !== "function") throw new Error("no before_prompt_build hook");
    const local = await hook({ prompt: "hi" }, { modelProviderId: "llamacpp" });
    if (!local?.systemPrompt || !Array.isArray(local.toolsAllow)) throw new Error("a local turn would not get the lean prompt");
    if (await hook({ prompt: "hi" }, { modelProviderId: "deepseek" })) throw new Error("a cloud turn would lose the full prompt");
  ' 2>&1; then
    echo "  WARNING: the installed $CLAWBOX_LOCAL_LEAN_ID plugin did not load or did not register its hook — the on-device model gets OpenClaw's full system prompt and tool catalog" >&2
  fi
fi

# ── Prime Radiant's one question for the person who is chatting ─────────────
#
# What neither the night nor the assistant could settle in the box's wiki is
# asked of the page's owner, at most one question a day, inside a chat they
# already have and are writing in — only while the owner's switch in Prime
# Radiant → Test questions is on (off by default). ClawBox decides
# (src/lib/prime-radiant/person-question.ts); this plugin names the turns that
# may carry one: a person's own, on the desktop, never a messaging channel, a
# group, a cron run or a coding session. HARNESS FIRST: the same
# `before_prompt_build` + `appendSystemContext` seam as the language plugin
# above, with the same `hooks.allowConversationAccess` grant, and `agent_end`
# for how the turn ended: a question whose turn failed was not asked.
CLAWBOX_PR_QUESTION_ID="clawbox-prime-radiant-question"
CLAWBOX_PR_QUESTION_SRC="$CLAWBOX_ROOT/scripts/openclaw-plugins/$CLAWBOX_PR_QUESTION_ID"
CLAWBOX_PR_QUESTION_DST="$OPENCLAW_HOME_DIR/extensions/$CLAWBOX_PR_QUESTION_ID"
CLAWBOX_HOOK_PLUGIN_CONVERSATION_ACCESS=1 install_clawbox_hook_plugin "$CLAWBOX_PR_QUESTION_ID" "$CLAWBOX_PR_QUESTION_DST" \
  "Prime Radiant's questions stay in its app and are not asked in chat" \
  "$CLAWBOX_PR_QUESTION_SRC/openclaw.plugin.json" \
  "$CLAWBOX_PR_QUESTION_SRC/package.json" \
  "$CLAWBOX_PR_QUESTION_SRC/index.mjs" \
  "$CLAWBOX_PR_QUESTION_SRC/person-question.mjs"

# Cheap proof the installed copy loads, registers its hook, and keeps to a
# person's own desktop chat — one `node` start, no CLI.
CLAWBOX_PR_QUESTION_NODE="$(command -v node 2>/dev/null || true)"
if [ "$CLAWBOX_HOOK_PLUGIN_READY" = "1" ] && [ -n "$CLAWBOX_PR_QUESTION_NODE" ]; then
  if ! CLAWBOX_PR_QUESTION_DST="$CLAWBOX_PR_QUESTION_DST" "$CLAWBOX_PR_QUESTION_NODE" --input-type=module -e '
    const dir = process.env.CLAWBOX_PR_QUESTION_DST;
    const plugin = (await import(`${dir}/index.mjs`)).default;
    const hooks = [];
    plugin.register({ on: (name) => hooks.push(name), config: {} });
    for (const name of ["before_prompt_build", "agent_end"]) if (!hooks.includes(name)) throw new Error(`no ${name} hook`);
    const { personsTurn } = await import(`${dir}/person-question.mjs`);
    const message = { currentUserMessage: "hello", currentUserMessageId: "m1" };
    const ctx = { trigger: "user", channel: "webchat", sessionKey: "agent:main:main" };
    if (!personsTurn(message, ctx)) throw new Error("the desktop chat would never be asked");
    if (personsTurn(message, { ...ctx, channel: "telegram" })) throw new Error("a messaging channel would be asked");
  ' 2>&1; then
    echo "  WARNING: the installed $CLAWBOX_PR_QUESTION_ID plugin did not load or did not register its hook — Prime Radiant's questions stay in its app and are not asked in chat" >&2
  fi
fi

# ── Per-agent spending caps (TASK-3706) ─────────────────────────────────────
#
# scripts/openclaw-plugins/clawbox-spend-cap: once an agent the owner capped in
# Settings → AI Providers → Spend per agent reaches its cap, its next model call
# is refused with the reason in its chat. HARNESS FIRST: the core's typed
# `before_model_request` hook, which every provider request of an agent passes
# (a thrown error withholds it), and `before_agent_reply`, which answers a turn
# that starts over the cap without a model call. Both need the
# `hooks.allowConversationAccess` grant, and the first also the core's own
# opt-in `hooks.allowModelRequest`. An agent with no cap is never touched.
# Never fatal: without the plugin no cap is enforced, which is how every box
# behaved before it.
CLAWBOX_SPEND_CAP_ID="clawbox-spend-cap"
CLAWBOX_SPEND_CAP_SRC="$CLAWBOX_ROOT/scripts/openclaw-plugins/$CLAWBOX_SPEND_CAP_ID"
CLAWBOX_SPEND_CAP_DST="$OPENCLAW_HOME_DIR/extensions/$CLAWBOX_SPEND_CAP_ID"
CLAWBOX_HOOK_PLUGIN_CONVERSATION_ACCESS=1 CLAWBOX_HOOK_PLUGIN_MODEL_REQUEST=1 install_clawbox_hook_plugin "$CLAWBOX_SPEND_CAP_ID" "$CLAWBOX_SPEND_CAP_DST" \
  "no agent's spending cap is enforced" \
  "$CLAWBOX_SPEND_CAP_SRC/openclaw.plugin.json" \
  "$CLAWBOX_SPEND_CAP_SRC/package.json" \
  "$CLAWBOX_SPEND_CAP_SRC/index.mjs" \
  "$CLAWBOX_SPEND_CAP_SRC/spend-cap.mjs"

CLAWBOX_SPEND_CAP_NODE="$(command -v node 2>/dev/null || true)"
if [ "$CLAWBOX_HOOK_PLUGIN_READY" = "1" ] && [ -n "$CLAWBOX_SPEND_CAP_NODE" ]; then
  if ! CLAWBOX_SPEND_CAP_DST="$CLAWBOX_SPEND_CAP_DST" "$CLAWBOX_SPEND_CAP_NODE" --input-type=module -e '
    const dir = process.env.CLAWBOX_SPEND_CAP_DST;
    const plugin = (await import(`${dir}/index.mjs`)).default;
    const handlers = {};
    plugin.register({ on: (name, fn) => { handlers[name] = fn; }, config: {} });
    for (const name of ["before_agent_reply", "before_model_request", "before_tool_call"]) {
      if (typeof handlers[name] !== "function") throw new Error(`no ${name} hook`);
    }
  ' 2>&1; then
    echo "  WARNING: the installed $CLAWBOX_SPEND_CAP_ID plugin did not load or did not register its hooks — no agent's spending cap is enforced, and Local-only mode does not hold back the cloud AI tools" >&2
  fi
fi

# ── What a backup can leave out ─────────────────────────────────────────────
#
# `clawbox-backup-scope`, a manifest-only plugin whose `backupResources` mark
# the state dir's `backups/` `regenerable` — the box's own archives — and the
# two folders `openclaw doctor` moves the owner's originals into
# (`backups/tools-md-migration`, `backups/heartbeat-migration`) `include`:
# `openclaw backup create` — ClawKeep's snapshot, the pre-update archive —
# leaves the archives out by itself and keeps those. Nothing else is named:
# only paths the pinned core writes. HARNESS FIRST: the core has no exclude
# flag or config key; this
# manifest field is its own way to say it (scripts/openclaw-plugins/
# clawbox-backup-scope/index.mjs has the measurement). 2026.10 cores only: the
# field arrived with them, and an older core is not handed a manifest it may
# not read. Never fatal: without it a snapshot is only bigger.
CLAWBOX_BACKUP_SCOPE_ID="clawbox-backup-scope"
CLAWBOX_BACKUP_SCOPE_SRC="$CLAWBOX_ROOT/scripts/openclaw-plugins/$CLAWBOX_BACKUP_SCOPE_ID"
CLAWBOX_BACKUP_SCOPE_DST="$OPENCLAW_HOME_DIR/extensions/$CLAWBOX_BACKUP_SCOPE_ID"
if [ "${CLAWBOX_OPENCLAW_2026_10:-0}" = "1" ]; then
  install_clawbox_hook_plugin "$CLAWBOX_BACKUP_SCOPE_ID" "$CLAWBOX_BACKUP_SCOPE_DST" \
    "backups carry the box's own archives in backups/" \
    "$CLAWBOX_BACKUP_SCOPE_SRC/openclaw.plugin.json" \
    "$CLAWBOX_BACKUP_SCOPE_SRC/package.json" \
    "$CLAWBOX_BACKUP_SCOPE_SRC/index.mjs"
else
  echo "  $CLAWBOX_BACKUP_SCOPE_ID: not installed — the core predates 2026.10 (no backupResources)"
fi


"${CLAWBOX_STEP:-:}" "default skills and cron alerts"

# ── Default skills (TASK-1639): ClawBox's own first-party skills, seeded ────
#
# config/default-skills/<id>/ holds a small reviewed set (the ClawBox handbook
# plus everyday-work skills: leads, email outreach, inbox triage, documents,
# reminders, research). No third-party ClawHub skills are shipped by default.
#
# Each skill is copied into <workspace>/skills/<id>/ ONCE, and the record
# data/default-skills.json remembers what was seeded and the sha256 of the
# SKILL.md that was written:
#   not in the record, not on disk  copy it, record it
#   not in the record, on disk      the owner's own skill of that name: left
#                                   alone, recorded so it is never overwritten
#   in the record, missing on disk  the owner removed it: NOT re-added
#   in the record, unchanged on disk and the shipped copy changed
#                                   refreshed to the shipped copy (an update)
#   in the record, edited on disk   the owner's edit: left alone
# An unreadable record means nothing is written. This is a blocking
# ExecStartPre, so the step is total: any failure is a WARN, never a stop, and
# a boot with nothing to do is one small file read per skill.
CLAWBOX_DEFAULT_SKILLS_SRC="$CLAWBOX_ROOT/config/default-skills"
CLAWBOX_DEFAULT_SKILLS_STATE="$CLAWBOX_ROOT/data/default-skills.json"
if [ -d "$CLAWBOX_DEFAULT_SKILLS_SRC" ] && [ -d "$CLAWBOX_WORKSPACE/skills" ]; then
  python3 - "$CLAWBOX_DEFAULT_SKILLS_SRC" "$CLAWBOX_WORKSPACE/skills" "$CLAWBOX_DEFAULT_SKILLS_STATE" <<'SKILLSPY' || echo "  WARN: default skills not seeded this boot" >&2
import hashlib, json, os, shutil, sys, tempfile

src_root, dst_root, state_path = sys.argv[1:4]


def sha(path):
    try:
        with open(path, "rb") as fh:
            return hashlib.sha256(fh.read()).hexdigest()
    except OSError:
        return None


try:
    with open(state_path, encoding="utf-8") as fh:
        state = json.load(fh)
    if not isinstance(state, dict) or not isinstance(state.get("skills"), dict):
        raise ValueError("shape")
except FileNotFoundError:
    state = {"skills": {}}
except (OSError, ValueError, RecursionError):
    print("  WARN: data/default-skills.json cannot be read; default skills left as they are", file=sys.stderr)
    raise SystemExit(0)

skills = state["skills"]
changed, seeded, refreshed = False, [], []
for sid in sorted(os.listdir(src_root)):
    src = os.path.join(src_root, sid)
    src_md = os.path.join(src, "SKILL.md")
    if sid.startswith(".") or not os.path.isfile(src_md):
        continue
    dst = os.path.join(dst_root, sid)
    dst_md = os.path.join(dst, "SKILL.md")
    want = sha(src_md)
    row = skills.get(sid)
    written = row.get("sha256") if isinstance(row, dict) else None
    try:
        if row is None:
            if os.path.exists(dst):
                skills[sid] = {"sha256": None, "owner": True}
            else:
                tmp = tempfile.mkdtemp(prefix="." + sid + ".", dir=dst_root)
                shutil.copytree(src, os.path.join(tmp, sid))
                os.rename(os.path.join(tmp, sid), dst)
                os.rmdir(tmp)
                skills[sid] = {"sha256": want}
                seeded.append(sid)
            changed = True
        elif written and os.path.isfile(dst_md) and sha(dst_md) == written and want != written:
            shutil.copytree(src, dst, dirs_exist_ok=True)
            skills[sid] = {"sha256": want}
            refreshed.append(sid)
            changed = True
    except OSError as exc:
        print(f"  WARN: could not seed default skill {sid}: {exc}", file=sys.stderr)

if changed:
    try:
        os.makedirs(os.path.dirname(state_path), exist_ok=True)
        tmp = state_path + ".tmp"
        with open(tmp, "w", encoding="utf-8") as fh:
            json.dump(state, fh, indent=2, sort_keys=True)
        os.replace(tmp, state_path)
    except OSError as exc:
        print(f"  WARN: could not record default skills: {exc}", file=sys.stderr)
if seeded:
    print("  Seeded default skills: " + ", ".join(seeded))
if refreshed:
    print("  Refreshed default skills: " + ", ".join(refreshed))
SKILLSPY
fi

# ── Cron failure alerts to the owner's chat, ONCE (TASK-1639) ───────────────
#
# A reminder or digest the owner set up from chat that starts failing should
# say so in that chat, not only in the Control UI. The core's own key
# `cron.failureAlert` (schema-validated, written through `config set
# --batch-json`) is set to enabled, announce, channel "last" (the channel the
# owner last talked on), with the core's own threshold and cooldown — only when
# the key is ABSENT, and only once: the attempt is recorded under "config" in
# data/default-skills.json, so an owner who later removes or changes it is
# never overridden. One CLI start on the one boot that seeds it.
if [ "$CLAWBOX_OPENCLAW_V2" = "1" ] && [ -f "$OPENCLAW_CONFIG" ]; then
  CLAWBOX_ALERT_NEEDED="$(python3 - "$OPENCLAW_CONFIG" "$CLAWBOX_DEFAULT_SKILLS_STATE" <<'ALERTPY' || echo 0
import json, sys
try:
    with open(sys.argv[2], encoding="utf-8") as fh:
        state = json.load(fh)
except FileNotFoundError:
    state = {}
except (OSError, ValueError, RecursionError):
    print("0"); raise SystemExit(0)
done = state.get("config", []) if isinstance(state, dict) else []
if not isinstance(done, list) or "cron.failureAlert" in done:
    print("0"); raise SystemExit(0)
try:
    with open(sys.argv[1], encoding="utf-8") as fh:
        cfg = json.load(fh)
except (OSError, ValueError, RecursionError):
    print("0"); raise SystemExit(0)
cron = cfg.get("cron") if isinstance(cfg, dict) else None
print("2" if isinstance(cron, dict) and "failureAlert" in cron else "1")
ALERTPY
)"
  CLAWBOX_ALERT_OK=0
  if [ "$CLAWBOX_ALERT_NEEDED" = "1" ]; then
    if timeout -k 5 90 "${OPENCLAW_RETRY:-/usr/bin/env}" "$OPENCLAW_BIN" config set --batch-json \
      '[{"path":"cron.failureAlert","value":{"enabled":true,"mode":"announce","channel":"last"}}]' >/dev/null 2>&1; then
      echo "  Enabled cron failure alerts to the owner's last chat (cron.failureAlert)"
      CLAWBOX_ALERT_OK=1
    else
      echo "  WARN: could not enable cron failure alerts; will retry next boot" >&2
    fi
  fi
  # Recorded when it landed, or when the owner already had his own value.
  if [ "$CLAWBOX_ALERT_OK" = "1" ] || [ "$CLAWBOX_ALERT_NEEDED" = "2" ]; then
    python3 - "$CLAWBOX_DEFAULT_SKILLS_STATE" <<'ALERTREC' || echo "  WARN: could not record the cron failure-alert seed" >&2
import json, os, sys
path = sys.argv[1]
try:
    with open(path, encoding="utf-8") as fh:
        state = json.load(fh)
except FileNotFoundError:
    state = {}
if not isinstance(state, dict):
    raise SystemExit(1)
done = state.setdefault("config", [])
if not isinstance(done, list):
    raise SystemExit(1)
if "cron.failureAlert" not in done:
    done.append("cron.failureAlert")
state.setdefault("skills", {})
os.makedirs(os.path.dirname(path), exist_ok=True)
with open(path + ".tmp", "w", encoding="utf-8") as fh:
    json.dump(state, fh, indent=2, sort_keys=True)
os.replace(path + ".tmp", path)
ALERTREC
  fi
fi

"${CLAWBOX_STEP:-:}" "workspace guide"
CLAWBOX_GUIDE_SRC="$CLAWBOX_ROOT/config/clawbox-workspace-guide.md"
CLAWBOX_GUIDE_DST="$CLAWBOX_WORKSPACE/CLAWBOX.md"
# Topping an existing CLAWBOX.md up, section by section.
#
# Seeding is deliberately seed-if-MISSING, so an owner's or the agent's edits
# survive a gateway start — and the cost of that was measured on the OpenClaw
# dev box (2026-09-03, TASK-706): its CLAWBOX.md is dated Aug 13 and carries
# five headings, so it has NEVER received "## Coding agent (delegate a whole
# task)", which is how the agent learns that coding_agent_run /
# coding_agent_status / coding_agent_stop exist and what to say when they are
# not offered. Every box set up before that section landed is in the same state,
# silently, and TASK-612's rule reached the field only because someone added a
# marker for it BY HAND.
#
# One marker per section does not scale, so there is no marker list any more:
# every `## ` heading in the shipped template that the box's file does not carry
# is appended, in template order. The heading IS the marker, which is why every
# comparison below is a WHOLE-LINE one (modulo a CR) rather than a substring —
# a guide that says "## Skills and other things" must not satisfy "## Skills".
#
# The trade this takes, deliberately and per the card: an owner who DELETED a
# section gets it back on the next gateway start. The alternative is what the
# box has today — sections that never arrive at all, with nothing that says so.
# Whole-line matching cuts the same way in both directions, and both are the
# trade: `## Skills and other things` no longer satisfies `## Skills` (the old
# substring match said it did, and would have withheld that section forever),
# and a heading the agent DEMOTED to `### Skills` no longer satisfies it either,
# so such a box gets one copy of the section back — once, because the appended
# copy is found on the next boot.
#
# Values reach awk through the environment rather than `-v`, which runs them
# through escape processing: a heading that ever grew a backslash would quietly
# stop matching and the section would go missing with no warning.

# ONE fence rule, shared by the three helpers below.
#
# Prepended to each awk program, so `text[i]` is every line with trailing
# whitespace and a CR trimmed and `clawbox_fences()` marks in `hidden[i]` the
# lines a fence encloses, and sets `unbalanced` when one never closed. Trailing
# whitespace is trimmed in one place for all three: a heading that differs from
# the template's only by a trailing space would otherwise be judged absent by
# one helper and found by another, and the section appended a second time,
# permanently.
#
# Fenced `## ` lines do not count. This template is markdown that documents
# markdown and shell, and the destinations are the owner's and the agent's to
# edit: a ``` block quoting a heading would otherwise be enumerated as a phantom
# section on the source side, and read as the section already being present on
# the destination side.
#
# A delimiter is a ``` or ~~~ line indented by AT MOST THREE spaces, which is
# how CommonMark defines one — an opener and a closer alike. Matching only at
# column 0 is not a stricter rule, it is a WRONG one: an indented closing fence
# then goes unseen, the next opener is paired with the previous opener, and the
# prose between two examples is marked as fenced. Measured on a COPY of this
# template carrying two two-space-indented closers — which render correctly on
# GitHub and are invisible in review — `## Browser (real Chromium on the
# device)` and `## Apps and UI` were enumerated by nothing and delivered to no
# box, exit 0, not one word on stderr. (A copy: the shipped file has exactly one
# fenced block and it is in the LAST section, so its own closers cannot reach
# those two headings. The shape is what matters, and the day an example lands
# above them it would.) The interval form `{0,3}` is not available: mawk 1.3.4
# does not merely reject it, it aborts with `REcompile() - panic`.
#
# A delimiter also closes only a fence opened with the SAME character, and only
# with a run at least as long — CommonMark again, and the same mis-pairing as
# above one delimiter character over. These files document markdown, so a ```
# block quoting a ~~~ example is an ordinary edit; with both characters in one
# list the ``` opener pairs with the quoted ~~~, the lines between the two
# quoted delimiters fall outside every pair, and a heading the template only
# QUOTES is appended to every box as a section of its own. The run-length half
# is what lets a ```` block quote a ``` one, which is how this template shows
# markdown inside markdown.
#
# CommonMark's THIRD closer rule — that a closer carries no info string, so
# "```md" cannot close "```text" — is applied to the TEMPLATE and not to the
# destinations, and that asymmetry is the point rather than an oversight. It
# changes which delimiter becomes the closer, so it moves the answer in BOTH
# directions depending on the file, and the two files want opposite things:
#
#   The template is OURS — shipped, reviewed, and pinned by a unit test that
#   compares this enumerator against a fence-blind list of every `## ` line. It
#   should be parsed by the book, and anything the book cannot parse cleanly
#   should be REFUSED out loud. Without the rule it is not: a `` ```text ``
#   example closed by a `` ```md `` line (a copy-paste slip that renders
#   correctly on GitHub) pairs opener-with-content, the pairing still comes out
#   even, and `## Real Heading` below it is enumerated by nothing. Measured on
#   exactly that shape: `Appended to CLAWBOX.md: First`, exit 0, not one word on
#   stderr, and the section never reaches a box. That is this card's own defect.
#
#   A destination is the OWNER's and the agent's, edited by hand and by a model,
#   and there the unaffordable outcome is not a wrong parse but an UNBOUNDED
#   one: a heading wrongly hidden is judged missing and re-appended on every
#   boot. Measured with the rule applied there too: a CLAWBOX.md carrying one
#   stray ``` grew 8793 -> 11731 bytes over two boots, because the rule stopped
#   the appended section's own `` ```text `` from closing the stray and let a
#   later bare ``` close it instead — swallowing everything appended in between.
#   Lenient, the same file is unbalanced, read as prose, and stable from boot 1.
#
# So: strict on the file we control, lenient on the files we do not.
#
# And a fence hides only what it CLOSES, which is the whole reason these read
# the file twice instead of toggling as they go. An opener with no closer is
# ordinary damage in a file the owner and the agent both edit, and a naive
# toggle makes it catastrophic in BOTH directions: on the destination every
# heading after the stray delimiter is "missing", the copy this block appends
# lands in the fenced region too, and the file grows by those sections on EVERY
# boot; on the template the headings simply stop being enumerated. Such a file
# is therefore read as prose — nothing is hidden at all, which is what this
# script did before fences were considered — and the two blocks below SAY SO
# rather than leaving it silent, because "read as prose" on the destination
# means a heading quoted inside a fence counts as present and its section is
# withheld.
CLAWBOX_FENCE_AWK='
  function clawbox_fences(   i, j, k, open, pairs, from, to) {
    open = 0; pairs = 0
    for (i = 1; i <= fences; i++) {
      if (!open) { open = i; continue }
      if (fchar[i] != fchar[open] || flen[i] < flen[open]) continue
      if (strict && finfo[i]) continue
      pairs++; from[pairs] = fence[open]; to[pairs] = fence[i]; open = 0
    }
    unbalanced = (open != 0)
    if (unbalanced) return
    for (k = 1; k <= pairs; k++)
      for (j = from[k]; j <= to[k]; j++) hidden[j] = 1
  }
  {
    line = $0; sub(/[ \t\r]+$/, "", line); text[NR] = line
    if (line ~ /^ *(```|~~~)/ && match(line, /^ */) && RLENGTH < 4) {
      mark = substr(line, RLENGTH + 1)
      char = substr(mark, 1, 1)
      run = 1
      while (substr(mark, run + 1, 1) == char) run++
      fences++
      fence[fences] = NR; fchar[fences] = char; flen[fences] = run
      # An info string ("```text"), which an opener may carry and a closer may
      # not. `mark` has already had its trailing whitespace trimmed, so anything
      # past the delimiter run is real text.
      finfo[fences] = (length(mark) > run)
    }
  }
'

# Do this file'"'"'s fences balance? 0 yes, 1 no, 2 could not be read.
#
# Asked once per file rather than folded into the helpers, because the answer is
# a fact about the FILE and the helpers are called once per heading. `$2`
# non-empty asks the STRICT reading, and every caller passes what the helpers
# that go on to read the same file use — the answer must come from the same
# pairing those helpers apply, not a second rule that could drift from it.
clawbox_fences_balanced() {
  [ -r "$1" ] || return 2
  awk -v strict="${2-}" "$CLAWBOX_FENCE_AWK"'
    END { clawbox_fences(); exit(unbalanced ? 1 : 0) }
  ' "$1"
}

# Every `## ` heading in a markdown file, in order. Template-side, so strict.
clawbox_guide_headings() {
  awk -v strict=1 "$CLAWBOX_FENCE_AWK"'
    END {
      clawbox_fences()
      for (i = 1; i <= NR; i++)
        if (!hidden[i] && text[i] ~ /^## +[^ ]/) print text[i]
    }
  ' "$1"
}

# Does this file already carry that heading, as a whole line?
#
# One helper for BOTH destinations — CLAWBOX.md's sections and AGENTS.md's two
# markers — so the two files cannot come to disagree about what "already there"
# means. No `strict`, deliberately: these are the owner's and the agent's files,
# where the lenient closer is the reading that leans toward "unbalanced, so read
# it as prose and hide nothing", and hiding nothing is the only answer that
# cannot make a section be re-appended on every boot. See the rule above. The AGENTS.md blocks used `grep -qF`, a SUBSTRING match, which read
# `### ClawBox integration notes` as the marker and withheld the pointer for
# good; whole-line is the correction. And whole-line is exactly what a bare
# `grep -qxF` cannot do here, because a CRLF file stores the marker as
# `## X\r`: an exact match misses it, the block appends on EVERY boot and the
# file grows without bound — so the CR is normalised on both sides, in one
# place, for both files.
#
# Three answers, not two: 0 present, 1 absent, 2 could not be read. `awk` returns
# 2 for a file it cannot open, and reading that as "absent" is how an unreadable
# destination gets appended to — the defect the readability guard above exists to
# stop, through a door that guard cannot cover once the loop is running.
#
clawbox_file_has_heading() {
  [ -r "$1" ] || return 2
  heading="$2" awk "$CLAWBOX_FENCE_AWK"'
    END {
      clawbox_fences()
      for (i = 1; i <= NR; i++)
        if (!hidden[i] && text[i] == ENVIRON["heading"]) exit 0
      exit 1
    }
  ' "$1"
}

# One section of the template: its heading line and everything up to the NEXT
# `## ` heading.
#
# Bounded by the next heading rather than by the `---` rule that happens to sit
# before it: a rule inside the section would have truncated it, and a CRLF
# template (`---\r`) would have matched no terminator at all and dragged every
# following section along. Trailing blank lines and that closing rule are then
# dropped, because the append supplies its own separator and carrying the
# template's too ends the topped-up guide on a dangling rule.
clawbox_guide_section() {
  heading="$2" awk -v strict=1 "$CLAWBOX_FENCE_AWK"'
    # The only helper that reproduces lines rather than matching them, so it is
    # the only one that keeps a second copy of the file in memory. The shared
    # prologue builds `text[]`, which is trimmed; a section must be appended to
    # the box exactly as it is shipped.
    { raw[NR] = $0 }
    END {
      clawbox_fences()
      for (i = 1; i <= NR && !start; i++)
        if (!hidden[i] && text[i] == ENVIRON["heading"]) start = i
      if (!start) exit 0
      last = NR
      for (i = start + 1; i <= NR && last == NR; i++)
        if (!hidden[i] && text[i] ~ /^## /) last = i - 1
      while (last > start && (text[last] == "" || text[last] == "---")) last--
      for (i = start; i <= last; i++) print raw[i]
    }
  ' "$1"
}

# Append to a file so that a write which stops PART WAY leaves nothing behind.
#
# Every append below writes its HEADING first, and that heading is also the
# marker the next boot greps for to decide whether the append already happened.
# A write that stops half-way — ENOSPC on a full Jetson eMMC is the realistic
# shape — therefore leaves the marker sitting on a fragment: every later gateway
# start finds the heading, appends nothing, and the file stays cut mid-sentence
# FOREVER, while the only warning is a journal line from a boot nobody is
# watching. What is lost is the tail of the section, which is where the
# operator-approval paragraph lives — TASK-612's "never queue one" until
# TASK-704 built the card, and since then the rule about WHEN to raise one.
#
# Rolling the file back to the length it had removes the fragment AND the
# marker, so the next boot retries. Rollback rather than build-a-copy-and-
# rename: these are owner-personalised files with their own mode and owner, and
# the case this exists for is a FULL disk, where a second full copy is the least
# affordable thing to ask for.
#
# NAMED FOR WHAT IT IS, not "atomic", because it is not: it undoes a write that
# FAILED, and nothing it can do covers a shell that DIES between the partial
# write and the rollback — a SIGTERM from `systemctl restart` landing in
# ExecStartPre, an OOM kill, a power cut on the very box whose disk is full.
# That residual window is the price of not writing a second copy of the file,
# and it is a much smaller target than the whole build: temp-file + rename is
# the option that closes it, at the cost of a full copy at peak on the one
# occasion there is no room for one.
#
# The destination must already exist, and that is the CONTRACT rather than a
# case to handle: the seed branch runs only when it does not, and the two
# AGENTS.md blocks test `-f` first. An "it was absent, so remove it" branch was
# tried and removed — it is unreachable from every caller, and the one line in
# it that could run is the only line here able to delete a file the helper did
# not create (`[ -e ]` is false for a DANGLING SYMLINK, `printf >>` follows the
# link and creates its target, and the removal would then take the link and
# orphan the fragment: the opposite of a rollback).
#
# Single-writer, and that is a precondition, not a coincidence: `truncate -s`
# restores a length measured before the write, so anything a second writer
# appended in that window is discarded. Safe here because this runs in
# `ExecStartPre` with the gateway — and therefore the agent and its file tools —
# stopped. A caller that runs while the agent is live must not use it.
# The size of a file in bytes, or "" when it cannot be read.
#
# Two syscall paths, because the number decides whether a rollback happens at
# all: `wc -c` opens and reads, `stat` does not, so a file that is present but
# unopenable (mode 0222) still answers. Note the redirection ORDER — bash
# applies them left to right, so `< "$f" 2>/dev/null` opens BEFORE stderr is
# silenced and a "Permission denied" line reaches the gateway journal on a boot
# where nothing went wrong.
clawbox_file_size() {
  local size=""
  [ -e "$1" ] || return 0
  size="$(wc -c 2>/dev/null < "$1" || true)"
  size="${size//[![:digit:]]/}"
  [ -n "$size" ] || size="$(stat -c %s "$1" 2>/dev/null || true)"
  size="${size//[![:digit:]]/}"
  printf '%s' "$size"
}

clawbox_append_or_rollback() {
  local dest="$1" payload="$2" before="" after=""
  # A no-op append that reports success is the failure mode this whole block
  # goes to lengths to avoid elsewhere ("appending a separator alone would
  # report a success that added nothing, and would do it again on every gateway
  # start"). Refuse it here so no future caller has to remember.
  if [ -z "$payload" ]; then
    echo "  WARNING: refusing to append an empty payload to $dest" >&2
    return 1
  fi
  # Measured BEFORE the write, and a length that could not be read is a length
  # this must never truncate to: with no number the only safe outcome is to
  # leave the file as the failed write left it and say what to do about it.
  before="$(clawbox_file_size "$dest")"
  if printf '%s' "$payload" >> "$dest"; then
    return 0
  fi
  if [ -z "$before" ]; then
    echo "  WARNING: could not measure $dest before a failed append. Check it for a truncated '${payload%%$'\n'*}' section; deleting the file lets the next gateway start rebuild it." >&2
    return 1
  fi
  # A write that failed at OPEN — EACCES on a 0444 file, EROFS on a rootfs
  # remounted read-only — wrote nothing at all, and truncating then fails for
  # the same reason. Warning about a file that is byte-identical to what it was
  # sends an operator triaging a real disk fault to inspect a guide that is
  # fine, on every boot. Ask the file before saying anything about it.
  after="$(clawbox_file_size "$dest")"
  if [ -n "$after" ] && [ "$after" = "$before" ]; then
    return 1
  fi
  # `truncate` is coreutils, which is essential on both rootfs images; python3
  # is the fallback, and it is python rather than `dd` deliberately —
  # `dd of=… seek=N count=0` truncates at the seek offset on GNU coreutils but
  # is not guaranteed to elsewhere, and the one implementation that gets it
  # wrong empties the file this function exists to preserve. `os.truncate` says
  # exactly what is meant, and this script already depends on python3 throughout.
  if ! truncate -s "$before" "$dest" 2>/dev/null \
    && ! python3 -c 'import os,sys; os.truncate(sys.argv[1], int(sys.argv[2]))' "$dest" "$before" 2>/dev/null; then
    echo "  WARNING: could not roll $dest back after a failed append; it may be cut mid-section" >&2
  fi
  return 1
}
# EVERY write in this block — the appends through the helper above included —
# is guarded, and that is a boot requirement rather than a matter of taste:
# config/clawbox-gateway.service runs this script as an
# `ExecStartPre=` with no leading `-`, so under `set -euo pipefail` a failing
# write here is the unit's failure. With Restart=always and RestartSec=5 the
# gateway would burn StartLimitBurst=20 in about a hundred seconds and then sit
# failed for the rest of the StartLimitIntervalSec=3600 window — the box loses
# its assistant over an advisory text file. So each write warns and boots on.
if [ -d "$CLAWBOX_WORKSPACE" ]; then
  # Seed-if-missing rather than overwrite-on-diff. The agent and the
  # user may personalize CLAWBOX.md (add device-specific notes, remove
  # sections that don't apply). Overwriting on every gateway start
  # would clobber those edits. If the shipped template changes and an
  # operator wants to pull it in, they can delete the file; the next
  # gateway start will re-seed.
  #
  # The template is tested with `-r`, HERE rather than in the condition above.
  # It is only ever read, so `-r` covers both the missing file the old enclosing
  # `-f` tested for and the existing-but-unreadable one `-f` waved through into a
  # write that then fails. Testing it inside this chain is what keeps the promise
  # the next block relies on: the AGENTS.md rule needs no template at all, and it
  # is the copy the harness actually injects, so it must still land when the
  # template is missing or unreadable — which the enclosing `-f` silently
  # prevented, with no warning at all.
  if [ ! -r "$CLAWBOX_GUIDE_SRC" ]; then
    echo "  WARNING: could not read $CLAWBOX_GUIDE_SRC; leaving CLAWBOX.md as it is" >&2
  elif [ -e "$CLAWBOX_GUIDE_DST" ] && [ ! -f "$CLAWBOX_GUIDE_DST" ]; then
    # `-f` alone says "seed it" about a DIRECTORY, and `install SRC DIR` copies
    # INTO it: two boots, two "Seeded CLAWBOX.md" success lines, a
    # CLAWBOX.md/clawbox-workspace-guide.md nobody reads, and no guide on the
    # box ever — a success printed on every boot, forever. A socket and a FIFO
    # are the same shape (verified: the FIFO does not hang here either).
    # NOT a dangling symlink: `-e` follows the link and is false, so that case
    # goes to the seed below, where `install` replaces the link with the guide —
    # which is the right outcome and is why this is `-e` rather than `-h`.
    # Nothing here can fix a directory, so it says so instead of reporting work
    # it did not do.
    echo "  WARNING: $CLAWBOX_GUIDE_DST exists and is not a regular file; leaving it as it is" >&2
  elif [ ! -f "$CLAWBOX_GUIDE_DST" ]; then
    if install -m 644 "$CLAWBOX_GUIDE_SRC" "$CLAWBOX_GUIDE_DST"; then
      echo "  Seeded CLAWBOX.md in OpenClaw workspace"
    else
      # The seed has the same partial-write problem as the appends, and it is
      # WORSE: the fragment it leaves already contains the headings that ARE the
      # top-up markers, so the loop below finds them on every later boot, appends
      # nothing, and the box keeps a guide cut mid-sentence for good. The enclosing
      # `elif [ ! -f "$CLAWBOX_GUIDE_DST" ]` proves the file did not exist before
      # this attempt, so removing it destroys nothing and the next boot re-seeds
      # from scratch.
      rm -f "$CLAWBOX_GUIDE_DST" 2>/dev/null || true
      # The first-boot and post-factory-reset path, and the one write in this
      # block that used to be bare: a full rootfs, a filesystem remounted
      # read-only after errors, or the documented "delete CLAWBOX.md to
      # re-seed" step on such a box all land here.
      echo "  WARNING: could not seed CLAWBOX.md in the OpenClaw workspace" >&2
    fi
  elif [ ! -r "$CLAWBOX_GUIDE_DST" ]; then
    # `awk` answers exit 2 on a file it cannot read, which reads as
    # "the heading is not there" — so a 0200 CLAWBOX.md was appended to on EVERY
    # boot, growing without bound, while the file itself could never be checked.
    # A file this block cannot read is a file it must not top up.
    echo "  WARNING: could not read $CLAWBOX_GUIDE_DST; leaving it as it is" >&2
  else
    CLAWBOX_GUIDE_ADDED=""
    CLAWBOX_GUIDE_HEADINGS=""
    # A file whose fences do not balance is read as prose (see the fence rule
    # above), and on each side that costs something different, so each side says
    # so in its own words.
    #
    # The TEMPLATE is ours and a template we cannot parse must not be merged
    # from: every `## ` line quoted inside its examples would be enumerated as a
    # section, extracted from inside the fence to the next such line — so the
    # real section above it is truncated AND a phantom one is appended, to every
    # box, permanently. Refusing is the same call the "no headings at all" arm
    # below already makes about the same kind of half-deployed file.
    CLAWBOX_GUIDE_FENCES=0
    clawbox_fences_balanced "$CLAWBOX_GUIDE_SRC" strict || CLAWBOX_GUIDE_FENCES=$?
    # The DESTINATION is the owner's and the agent's, so it is not refused —
    # only reported. Reading its fences as prose means a heading quoted inside
    # one counts as present and that section is withheld, which is this card's
    # own defect; there is no second guard that would catch it, so the operator
    # gets the sentence instead of silence.
    CLAWBOX_DST_FENCES=0
    clawbox_fences_balanced "$CLAWBOX_GUIDE_DST" || CLAWBOX_DST_FENCES=$?
    if [ "$CLAWBOX_DST_FENCES" = 1 ]; then
      echo "  WARNING: the \`\`\` fences in $CLAWBOX_GUIDE_DST do not balance; a heading quoted inside one will be read as present and its section withheld. Close the fence, or delete the file and the next gateway start re-seeds it" >&2
    fi
    if [ "$CLAWBOX_GUIDE_FENCES" = 1 ]; then
      echo "  WARNING: the \`\`\` fences in $CLAWBOX_GUIDE_SRC do not balance; CLAWBOX.md not topped up (a quoted heading would be appended as a section)" >&2
    elif ! CLAWBOX_GUIDE_HEADINGS="$(clawbox_guide_headings "$CLAWBOX_GUIDE_SRC")"; then
      # An I/O fault on the template, not a renamed heading: the two send an
      # operator to different files, so they are reported apart.
      echo "  WARNING: could not read $CLAWBOX_GUIDE_SRC to top up CLAWBOX.md" >&2
    elif [ -z "$CLAWBOX_GUIDE_HEADINGS" ]; then
      # A readable template with no `## ` headings at all — a truncated or
      # zero-byte file from a half-finished deploy. Silence here would be
      # indistinguishable from "the guide is already complete", which is exactly
      # the shape of the defect this card exists to fix: sections that never
      # arrive, with nothing that says so. This replaces the old code's "the
      # shipped guide no longer carries '<marker>'" warning, which fired on the
      # same input.
      echo "  WARNING: $CLAWBOX_GUIDE_SRC carries no '## ' headings; CLAWBOX.md not topped up" >&2
    else
      while IFS= read -r CLAWBOX_GUIDE_HEADING; do
        [ -n "$CLAWBOX_GUIDE_HEADING" ] || continue
        # `|| var=$?` and not a bare call: a non-zero status from a simple
        # command is the whole shell's failure under `set -e`, and "the heading
        # is absent" is the COMMON answer here, not an error.
        CLAWBOX_GUIDE_SEEN=0
        clawbox_file_has_heading "$CLAWBOX_GUIDE_DST" "$CLAWBOX_GUIDE_HEADING" \
          || CLAWBOX_GUIDE_SEEN=$?
        case "$CLAWBOX_GUIDE_SEEN" in
          0) continue ;;
          1) ;;
          *)
            # The destination stopped being readable mid-loop: EIO on a failing
            # eMMC, the path replaced by a directory, a symlink that went
            # dangling. Judging every remaining section "missing" from that is
            # the same false success the readability guard above prevents.
            echo "  WARNING: could not read $CLAWBOX_GUIDE_DST while topping it up; stopping" >&2
            break
            ;;
        esac
        CLAWBOX_GUIDE_SECTION=""
        if ! CLAWBOX_GUIDE_SECTION="$(clawbox_guide_section "$CLAWBOX_GUIDE_SRC" "$CLAWBOX_GUIDE_HEADING")"; then
          echo "  WARNING: could not read $CLAWBOX_GUIDE_SRC to top up CLAWBOX.md" >&2
          break
        fi
        if [ -z "$CLAWBOX_GUIDE_SECTION" ]; then
          # The heading came out of this same template a moment ago, so an empty
          # extraction is a bug in the extractor, not a renamed section.
          # Appending a separator alone would report a success that added
          # nothing, and would do it again on every gateway start.
          echo "  WARNING: '$CLAWBOX_GUIDE_HEADING' extracted empty from $CLAWBOX_GUIDE_SRC" >&2
          continue
        fi
        # A file that does not end in a newline would otherwise have its last
        # line joined to the separator, making it a setext heading. Re-tested per
        # section, because the previous append in this loop changed the answer.
        CLAWBOX_GUIDE_LEAD=""
        if [ -s "$CLAWBOX_GUIDE_DST" ] && [ "$(tail -c1 "$CLAWBOX_GUIDE_DST")" != "" ]; then
          CLAWBOX_GUIDE_LEAD=$'\n'
        fi
        # Rendered whole first, then handed to the one writer that can undo a
        # partial write. `printf -v` and not a command substitution: `$( )` strips
        # trailing newlines, and the section's final newline is what keeps the
        # next append off the last line of this one.
        #
        # Undoing a partial write matters MORE here than it did for one section:
        # a boot can now append up to seven of them, so a full disk is that many
        # more chances to leave a heading sitting on a fragment.
        printf -v CLAWBOX_GUIDE_APPEND '%s\n---\n\n%s\n' "$CLAWBOX_GUIDE_LEAD" "$CLAWBOX_GUIDE_SECTION"
        if clawbox_append_or_rollback "$CLAWBOX_GUIDE_DST" "$CLAWBOX_GUIDE_APPEND"; then
          CLAWBOX_GUIDE_ADDED="$CLAWBOX_GUIDE_ADDED${CLAWBOX_GUIDE_ADDED:+, }${CLAWBOX_GUIDE_HEADING#\#\# }"
        else
          # The cause is on this shell's stderr already — the helper's failing
          # redirection prints it — so this line names the deliverable, not the
          # errno. The loop carries on: one section that will not fit is no
          # reason to withhold the rest.
          echo "  WARNING: could not append '$CLAWBOX_GUIDE_HEADING' to CLAWBOX.md" >&2
        fi
      done <<< "$CLAWBOX_GUIDE_HEADINGS"
      if [ -n "$CLAWBOX_GUIDE_ADDED" ]; then
        echo "  Appended to CLAWBOX.md: $CLAWBOX_GUIDE_ADDED"
      fi
    fi
  fi

  # Append a one-liner reference to AGENTS.md if it exists and doesn't
  # already mention CLAWBOX.md, so the agent loads our guide as part of
  # its session-start context without us having to overwrite AGENTS.md
  # (which the agent may have personalized).
  CLAWBOX_AGENTS_MD="$CLAWBOX_WORKSPACE/AGENTS.md"
  # Guarded on the pointer's OWN heading, not on the bare "CLAWBOX.md" literal.
  # The rule block below ends "`CLAWBOX.md` has the long form", so a literal
  # guard is satisfied by the rule's own text: the two blocks both landed only
  # because this one happens to be written first. That ordering was
  # load-bearing and stated nowhere — a reorder, or moving the rule into a
  # helper that ran earlier, would have cost every fresh box its pointer with
  # both markers "satisfied" and no warning. Nothing else writes this heading,
  # and every box in the field already carries it verbatim (it has not changed
  # since it was introduced), so no box receives a second copy.
  CLAWBOX_AGENTS_POINTER="## ClawBox integration"
  # One readability test for both blocks, and one `case` over the helper's THREE
  # answers.
  #
  # `! clawbox_file_has_heading …` would collapse them to two, and reading
  # "could not be read" as "the marker is absent" is how this file grew by ~1 KB
  # on every single boot, each one printed as a success — mode 0200 denies the
  # read while PERMITTING the write. `-r` closes that measured door; the `case`
  # closes the rest of them (an EIO on a failing eMMC, `awk` missing from a
  # stripped rootfs, the file losing readability after the test), the way the
  # CLAWBOX.md loop above already does. AGENTS.md is the file the harness
  # injects into every session, under a bootstrap character budget.
  #
  # One warning per fault, not one per marker: both calls below ask about the
  # SAME file for the same reason, so an unreadable AGENTS.md would otherwise
  # put two lines in the journal, and a duplicate reads as two faults to whoever
  # is triaging a failing eMMC. The old code had this property and the hoist
  # into a shared wrapper dropped it.
  CLAWBOX_AGENTS_UNREADABLE=0
  clawbox_agents_append() {
    # `local` for namespace hygiene beside `clawbox_append_or_rollback`, which
    # declares its own: the value is assigned on every call, so nothing leaks
    # between them, but a name this file uses nowhere else should not become a
    # global that a later block could read.
    local CLAWBOX_AGENTS_SEEN=0
    clawbox_file_has_heading "$CLAWBOX_AGENTS_MD" "$1" || CLAWBOX_AGENTS_SEEN=$?
    case "$CLAWBOX_AGENTS_SEEN" in
      0) return 0 ;;
      1) ;;
      *)
        if [ "$CLAWBOX_AGENTS_UNREADABLE" = 0 ]; then
          CLAWBOX_AGENTS_UNREADABLE=1
          echo "  WARNING: could not read $CLAWBOX_AGENTS_MD while looking for its markers; leaving it as it is" >&2
        fi
        return 0
        ;;
    esac
    # Guarded, and not a bare append: a read-only AGENTS.md used to abort
    # pre-start under `set -euo pipefail` and the gateway never started — over a
    # pointer sentence. Advisory text must never hold up the gateway; the next
    # start retries.
    if clawbox_append_or_rollback "$CLAWBOX_AGENTS_MD" "$2"; then
      echo "  $3"
    else
      echo "  WARNING: $4" >&2
    fi
  }
  # The same two sentences CLAWBOX.md gets above, because this is the file the
  # harness injects into EVERY session and a withheld rule here is TASK-612's
  # failure mode returning.
  #
  # Nothing here creates AGENTS.md — the harness owns that — so there is no seed
  # arm and no dangling-symlink case to answer: `-e` is false for a dangling
  # link, which lands on "no AGENTS.md yet", which is correct.
  #
  # OpenClaw creates it on the agent's first run, which on a fresh box comes
  # after this script's last run, so the five-minute heartbeat appends the same
  # sections through the gateway (src/lib/clawbox-agents-sections.ts). Change a
  # section's heading, text or order in BOTH places: the workspace-guide test
  # compares the bytes the two append.
  if [ -e "$CLAWBOX_AGENTS_MD" ] && [ ! -f "$CLAWBOX_AGENTS_MD" ]; then
    # A directory, socket or FIFO in AGENTS.md's place: `-f` alone reads that as
    # "there is no AGENTS.md" and both blocks below are skipped in silence, boot
    # after boot, with the pointer and the rule never delivered.
    echo "  WARNING: $CLAWBOX_AGENTS_MD exists and is not a regular file; leaving it as it is" >&2
  elif [ -f "$CLAWBOX_AGENTS_MD" ] && [ ! -r "$CLAWBOX_AGENTS_MD" ]; then
    echo "  WARNING: could not read $CLAWBOX_AGENTS_MD; leaving it as it is" >&2
  elif [ -f "$CLAWBOX_AGENTS_MD" ]; then
    # An AGENTS.md whose own fences do not balance is read as prose, so a marker
    # QUOTED inside a fence — the agent showing the owner what ClawBox appends —
    # counts as present and its block is withheld for good. Nothing else here
    # would catch it, so the operator gets the sentence instead of silence.
    CLAWBOX_AGENTS_FENCES=0
    clawbox_fences_balanced "$CLAWBOX_AGENTS_MD" || CLAWBOX_AGENTS_FENCES=$?
    if [ "$CLAWBOX_AGENTS_FENCES" = 1 ]; then
      echo "  WARNING: the \`\`\` fences in $CLAWBOX_AGENTS_MD do not balance; a marker quoted inside one will be read as present and its block withheld. Close the fence" >&2
    fi
    printf -v CLAWBOX_AGENTS_POINTER_TEXT '\n\n%s\n\nSee `CLAWBOX.md` for device-specific conventions: where user-installed skills live, how to control the desktop Chromium via `browser_*` tools, how to install/uninstall skills through the App Store, and which system actions are the owner'"'"'s.\n' "$CLAWBOX_AGENTS_POINTER"
    clawbox_agents_append "$CLAWBOX_AGENTS_POINTER" "$CLAWBOX_AGENTS_POINTER_TEXT" \
      "Appended CLAWBOX.md reference to AGENTS.md" \
      "could not append the CLAWBOX.md reference to AGENTS.md"

    # THE RULE ITSELF GOES IN AGENTS.md, not only in CLAWBOX.md.
    #
    # OpenClaw's workspace file map (docs/concepts/agent-workspace.md, verified
    # in the pinned 2026.8.1 package) injects AGENTS.md, SOUL.md, USER.md,
    # IDENTITY.md, BOOT.md, BOOTSTRAP.md and memory/ at the start of every
    # session — and describes AGENTS.md as "operating instructions ... good
    # place for rules". CLAWBOX.md is NOT in that set: it is read only if the
    # agent chooses to open it, prompted by the pointer above. A behavioural
    # prohibition that the model may never load is not a prohibition, which is
    # how TASK-612 could otherwise have shipped green and reproduced unchanged.
    #
    # Its own marker, deliberately not the "CLAWBOX.md" one: that pointer is
    # already present on every box in the field, so anything guarded by it can
    # never be delivered again.
    CLAWBOX_AGENTS_RULE="## System actions on this ClawBox"
    printf -v CLAWBOX_AGENTS_RULE_TEXT '\n\n%s\n\nRestarting the OpenClaw gateway is not yours to do from a chat turn: the gateway hosts this session, so the restart kills the reply before it lands. It is rarely needed either — saving a setting under Settings -> AI, Voice or Chat apps and email restarts it. Say that, and name the setting.\n\nA device restart or shutdown IS yours when the owner asks in their own words: `system_power`, `confirm: true`, with their reason. Their own control is the power menu in the desktop tray, or Settings -> Restart and reset.\n\nNever queue an `operator_approval` proposal for any of this. ClawBox renders no approval card, so a queued proposal is shown to nobody; a parked one is answered with `openclaw approvals pending` / `openclaw approvals resolve` from the Terminal app. `CLAWBOX.md` has the long form.\n' "$CLAWBOX_AGENTS_RULE"
    clawbox_agents_append "$CLAWBOX_AGENTS_RULE" "$CLAWBOX_AGENTS_RULE_TEXT" \
      "Appended the system-actions rule to AGENTS.md" \
      "could not append the system-actions rule to AGENTS.md"

    # WHO UPDATES OPENCLAW. Told "update OpenClaw", the assistant took the
    # core's own updater (the gateway tool's `update.run`); on a pinned box with
    # a large session store it stalled in phase "validating", rewriting the state
    # database in a loop, until it was stopped by hand, and its failed record
    # outlived ClawBox's own move of the core. The pinned core has no setting that
    # denies that one action and leaves the rest of the gateway tool
    # (`tools.gatewayPolicy` is a full allow-list of every tool), so the rule is
    # the instruction. Its own marker, so it lands on every box once, like the
    # rules above, rather than inside the system-actions section, which every box
    # in the field already carries (TASK-2902).
    CLAWBOX_AGENTS_UPDATE_RULE="## OpenClaw updates on this ClawBox"
    printf -v CLAWBOX_AGENTS_UPDATE_RULE_TEXT '\n\n%s\n\nOpenClaw is updated on this ClawBox only by a ClawBox update, which installs the OpenClaw version ClawBox has tested: Settings -> Updates, or `update_check` and then `update_run` when the owner asks you (they confirm it with a button). Never start OpenClaw'"'"'s own updater: not the gateway tool'"'"'s `update.run`, not `openclaw update` in a shell, not even when the owner asks you to update OpenClaw. Offer the ClawBox update instead.\n\nOpenClaw'"'"'s own updater can stall here on a large session store and leave a failed record behind. An `openclaw update status` that says "OpenClaw update failed: abandoned" is such an old record: the box is fine and runs the OpenClaw ClawBox installed. Say so, and do not try to repair it from a chat turn.\n' "$CLAWBOX_AGENTS_UPDATE_RULE"
    clawbox_agents_append "$CLAWBOX_AGENTS_UPDATE_RULE" "$CLAWBOX_AGENTS_UPDATE_RULE_TEXT" \
      "Appended the OpenClaw-updates rule to AGENTS.md" \
      "could not append the OpenClaw-updates rule to AGENTS.md"

    # WHAT TO SAY WHEN A VOICE NOTE COULD NOT BE HEARD. When every engine in
    # `tools.media.models` fails, the core hands the turn on with a bounded
    # model-visible marker in place of a transcript (OpenClaw 2026.10.7
    # docs/nodes/media-understanding.md) and has no setting for what the reply
    # says. Left to itself the model answered a Telegram voice note on a real
    # box with "can't recognise audio, send text" — true, and no help to an
    # owner whose box could transcribe after one install. So the rule names
    # the two ways in, in the words Settings uses. Its own marker, so it lands
    # on every box once, like the rule above.
    CLAWBOX_AGENTS_VOICE_RULE="## Voice notes on this ClawBox"
    printf -v CLAWBOX_AGENTS_VOICE_RULE_TEXT '\n\n%s\n\nA voice note or audio message that reaches you with no transcript (no `[Audio]` block, or a marker that the audio could not be transcribed) means speech-to-text is not available on this ClawBox right now. Do not just ask for text. Say that voice notes cannot be transcribed here yet, and how the owner turns it on: Settings -> AI -> AI on this box -> Whisper -> Install (transcribes on the box itself), or connect ClawBox AI under Settings -> AI for cloud transcription. Then answer anything they also typed, and offer to carry on in text meanwhile.\n' "$CLAWBOX_AGENTS_VOICE_RULE"
    clawbox_agents_append "$CLAWBOX_AGENTS_VOICE_RULE" "$CLAWBOX_AGENTS_VOICE_RULE_TEXT" \
      "Appended the voice-notes rule to AGENTS.md" \
      "could not append the voice-notes rule to AGENTS.md"

    # WHERE THE THINKING LEVEL IS. OpenClaw's system prompt carries
    # `Reasoning=<level>` in its Runtime section, and that is reasoning
    # VISIBILITY (`/reasoning on|off|stream`, off by default), not how hard the
    # model thinks, which the prompt never states: "Reasoning effort travels
    # through provider controls" (OpenClaw 2026.11.5
    # docs/concepts/system-prompt.md). Asked what reasoning it used, the agent
    # read that line and told an owner whose effort pill said High that
    # reasoning was off, and to use /reasoning. The level is on the card of
    # OpenClaw's own `session_status` tool, so the rule sends the agent there.
    # Its own marker, so it lands on every box once, like the rules above.
    CLAWBOX_AGENTS_THINKING_RULE="## Thinking level on this ClawBox"
    printf -v CLAWBOX_AGENTS_THINKING_RULE_TEXT '\n\n%s\n\nHow hard you think is your thinking level. The owner calls it reasoning effort and sets it with the effort pill (brain icon) under the message box in the ClawBox chat. Your prompt does not state it: `Reasoning=` in your Runtime section is only OpenClaw reasoning VISIBILITY (`/reasoning on|off|stream`: whether your thinking is shown as a separate message), and it says nothing about whether or how hard you think.\n\nWhen asked what reasoning, effort or thinking level you use, call `session_status` with `sessionKey: "current"` and no `model` (find it with `tool_search` if it is not among your tools), and report the `think` value on its card. If you cannot read it, say so and never name a level you did not read there. To change the level, point to the effort pill, not to `/reasoning` or `/think`.\n' "$CLAWBOX_AGENTS_THINKING_RULE"
    clawbox_agents_append "$CLAWBOX_AGENTS_THINKING_RULE" "$CLAWBOX_AGENTS_THINKING_RULE_TEXT" \
      "Appended the thinking-level rule to AGENTS.md" \
      "could not append the thinking-level rule to AGENTS.md"

    # THE OWNER'S DECISIONS GO ON THE QUESTION CARD. The ClawBox chat renders
    # OpenClaw's `ask_user` as a card with options and an own-answer box
    # (src/lib/gateway-questions.ts), but nothing told the agent to use it, so
    # it asked in prose. Sparingly: a card for every turn would be noise.
    CLAWBOX_AGENTS_QUESTIONS_RULE="## Questions for the owner on this ClawBox"
    printf -v CLAWBOX_AGENTS_QUESTIONS_RULE_TEXT '\n\n%s\n\nWhen a decision belongs to the owner (picking between real options, spending money, sending something out in their name, or a request you can read more than one way), call `ask_user` (find it with `tool_search` if it is not among your tools) instead of asking in prose: the ClawBox chat shows it as a card. ONE call with 1-3 short questions, each with a short header and 2-4 options. Put the option you recommend first and end its label with " (Recommended)", and give every option a one-line description. The card already has a box for the owner to type their own answer, so add no "Other" option.\n\nAsk sparingly. Never ask what you can find out or decide yourself, and never ask to confirm what the owner already said. No yes/no "shall I proceed" cards, and never two cards in a row. A plain question or task gets a plain answer, with no card. Only if `tool_search` cannot find `ask_user` either, ask in one short message.\n' "$CLAWBOX_AGENTS_QUESTIONS_RULE"
    clawbox_agents_append "$CLAWBOX_AGENTS_QUESTIONS_RULE" "$CLAWBOX_AGENTS_QUESTIONS_RULE_TEXT" \
      "Appended the owner-questions rule to AGENTS.md" \
      "could not append the owner-questions rule to AGENTS.md"

    # APPS GO TO THE TOOLS THAT MAKE ONE (TASK-3423). Asked for an app, the
    # assistant wrote a script folder in its workspace and called that the app.
    # Not in the MCP server's instructions: OpenClaw prints those only while one
    # of the server's tools is directly visible, and behind tool search none is.
    # The text is config/clawbox-apps-rule.json, which Hermes reads too
    # (clawbox_local_lean), rendered the way src/lib/clawbox-agents-sections.ts
    # renders it; the trailing "." keeps $( ) from eating the final newline.
    CLAWBOX_AGENTS_APPS_RULE_SRC="$CLAWBOX_ROOT/config/clawbox-apps-rule.json"
    if CLAWBOX_AGENTS_APPS_RULE_TEXT=$(python3 -c 'import json, sys
r = json.load(open(sys.argv[1], encoding="utf-8"))
sys.stdout.write("\n\n" + r["heading"] + "\n\n" + "\n\n".join(r["paragraphs"]) + "\n.")' "$CLAWBOX_AGENTS_APPS_RULE_SRC" 2>/dev/null); then
      CLAWBOX_AGENTS_APPS_RULE_TEXT=${CLAWBOX_AGENTS_APPS_RULE_TEXT%.}
      CLAWBOX_AGENTS_APPS_RULE=${CLAWBOX_AGENTS_APPS_RULE_TEXT#$'\n\n'}
      CLAWBOX_AGENTS_APPS_RULE=${CLAWBOX_AGENTS_APPS_RULE%%$'\n'*}
      clawbox_agents_append "$CLAWBOX_AGENTS_APPS_RULE" "$CLAWBOX_AGENTS_APPS_RULE_TEXT" \
        "Appended the apps rule to AGENTS.md" \
        "could not append the apps rule to AGENTS.md"
    else
      echo "  WARNING: could not read $CLAWBOX_AGENTS_APPS_RULE_SRC; the apps rule is not in AGENTS.md" >&2
    fi

    # APP STYLES (TASK-3482): the same file's "styles" section, under a heading
    # of its own. A box that ran 4.5.0 already has the apps section above, and
    # a section is appended only while its heading is missing: a sentence added
    # to the apps section would never reach that box, so it is a section.
    if CLAWBOX_AGENTS_STYLES_RULE_TEXT=$(python3 -c 'import json, sys
r = json.load(open(sys.argv[1], encoding="utf-8"))["styles"]
sys.stdout.write("\n\n" + r["heading"] + "\n\n" + "\n\n".join(r["paragraphs"]) + "\n.")' "$CLAWBOX_AGENTS_APPS_RULE_SRC" 2>/dev/null); then
      CLAWBOX_AGENTS_STYLES_RULE_TEXT=${CLAWBOX_AGENTS_STYLES_RULE_TEXT%.}
      CLAWBOX_AGENTS_STYLES_RULE=${CLAWBOX_AGENTS_STYLES_RULE_TEXT#$'\n\n'}
      CLAWBOX_AGENTS_STYLES_RULE=${CLAWBOX_AGENTS_STYLES_RULE%%$'\n'*}
      clawbox_agents_append "$CLAWBOX_AGENTS_STYLES_RULE" "$CLAWBOX_AGENTS_STYLES_RULE_TEXT" \
        "Appended the app-styles rule to AGENTS.md" \
        "could not append the app-styles rule to AGENTS.md"
    else
      echo "  WARNING: could not read $CLAWBOX_AGENTS_APPS_RULE_SRC; the app-styles rule is not in AGENTS.md" >&2
    fi

    # 3D MODELS GO THROUGH THE SKILL (TASK-3656). In a new session the agent
    # found the sculta tools through tool search, never opened the
    # make-3d-models skill, saved half the files and told the owner the preview
    # was "above": the picture a tool returns reaches the model, not the chat.
    # Sculta publishes no MCP instructions, and OpenClaw would print them only
    # while a tool is directly visible (see the apps rule above). Its own marker.
    CLAWBOX_AGENTS_3D_RULE="## 3D models on this ClawBox"
    printf -v CLAWBOX_AGENTS_3D_RULE_TEXT '\n\n%s\n\nA 3D model, a part to print, or an STL, STEP or GLB file is made with the `sculta` MCP tools (find them with `tool_search` if they are not among your tools): read the `make-3d-models` skill first and follow it. The files go to `~/Documents/3D-Models`. A picture a sculta tool returns is seen by you only. The owner sees the preview when you also export the PNG to `~/.openclaw/media/3d-previews/` and end your reply with `MEDIA:` and its full path on a line of its own.\n' "$CLAWBOX_AGENTS_3D_RULE"
    clawbox_agents_append "$CLAWBOX_AGENTS_3D_RULE" "$CLAWBOX_AGENTS_3D_RULE_TEXT" \
      "Appended the 3D-models rule to AGENTS.md" \
      "could not append the 3D-models rule to AGENTS.md"

    # THE CRAB IS NOT THE AGENT (TASK-4068). Told "Crab, go to the right", the
    # agent looked for a crab in its files, found none, and played one ("scuttles
    # sideways") without the tool in about one turn in six. Its own marker.
    CLAWBOX_AGENTS_CRAB_RULE="## The crab on this ClawBox"
    printf -v CLAWBOX_AGENTS_CRAB_RULE_TEXT '\n\n%s\n\nThe crab (or pet) that walks on the owner'\''s desktop is the mascot, not you. When the owner tells it to go left, right or to the middle, or to stop, in a chat or in a call, do it with `ui_mascot_move` (find it with `tool_search` if it is not among your tools) and say what the tool answered. Never act the move out in words instead.\n' "$CLAWBOX_AGENTS_CRAB_RULE"
    clawbox_agents_append "$CLAWBOX_AGENTS_CRAB_RULE" "$CLAWBOX_AGENTS_CRAB_RULE_TEXT" \
      "Appended the crab rule to AGENTS.md" \
      "could not append the crab rule to AGENTS.md"
  fi

  # --- clawbox language re-apply ---
  # Re-apply the owner's chosen UI language to the persona.
  #
  # The Next app no longer writes USER.md/SOUL.md when the language is picked
  # in the setup wizard: doing so before the agent's first reply is what told
  # OpenClaw the workspace was already configured and cost every box its
  # introduction (src/lib/language-persona.ts, personaWritesAllowed). The pick
  # is still stored, in `pref:ui_language` in the device store, and this is one
  # of the two places it is paid back.
  #
  # This one is the BOOT path, not the only one. Nothing restarts the gateway
  # when the introduction ends, so a box left running would wait here for days;
  # the five-minute portal heartbeat drains the same debt through
  # applyDeferredLanguagePersona() (src/lib/language-persona.ts). This block
  # stays because it costs nothing and it covers the box that reboots, or
  # updates, before its first tick lands.
  #
  # Same two conditions the route applies, for the same reasons: USER.md must
  # already exist (creating it is the suppressing act) and BOOTSTRAP.md must
  # not (the ritual is armed and unfinished, and an edit now makes the next
  # turn delete it). A language changed from Settings AFTER the introduction
  # goes straight through the route and does not wait for this.
  #
  # The transformation is byte-for-byte the one writeLanguagePersona() performs
  # — src/tests/unit/gateway-prestart-onboarding.test.ts runs this very block
  # against that function and compares — and it rewrites nothing when the files
  # already say the right thing, so it is a no-op on every reboot after the
  # first.
  if [ -f "$CLAWBOX_WORKSPACE/USER.md" ] && [ ! -e "$CLAWBOX_WORKSPACE/BOOTSTRAP.md" ]; then
    export CLAWBOX_LANG_USER_MD="$CLAWBOX_WORKSPACE/USER.md"
    export CLAWBOX_LANG_SOUL_MD="$CLAWBOX_WORKSPACE/SOUL.md"
    # Guarded and warn-only, under this section's standing rule: this script is
    # a bare ExecStartPre under `set -euo pipefail`, so an unguarded failure
    # here is the gateway's failure.
    if ! python3 - <<'PY_LANG'
import json, os, re

# The locales the desktop ships, with the names that reach the agent's system
# prompt. Kept in step with LANG_NAMES in src/lib/language-persona.ts by the
# test named above, which drives both and diffs the result.
LANG_NAMES = {
    "en": "English", "bg": "Български", "de": "Deutsch", "es": "Español",
    "fr": "Français", "it": "Italiano", "ja": "日本語", "nl": "Nederlands",
    "sv": "Svenska", "zh": "中文",
}

try:
    with open(os.environ["CLAWBOX_DEVICE_STORE"], encoding="utf-8") as fh:
        lang = json.load(fh).get("pref:ui_language")
except (OSError, ValueError):
    # No device store yet, or one that is mid-write: nothing was ever picked,
    # so there is nothing to pay back. Not an error.
    raise SystemExit(0)
# The stored value is validated on the way in, but this reads a file on disk,
# and this string is interpolated into a system prompt — so the closed set is
# checked again here rather than trusted.
if not isinstance(lang, str) or lang not in LANG_NAMES:
    raise SystemExit(0)
name = LANG_NAMES[lang]

line = "- **Language:** %s (%s)" % (name, lang)
if lang != "en":
    line += " — Always respond in %s" % name

SOUL_HEADING = re.compile(r"## Language[ \t]*\r?")
SECTION_END = re.compile(r"#{1,2}[ \t]")


def without_language_section(text):
    # EVERY "## Language" section, from its heading to the next level-one or
    # level-two heading or the end — withoutLanguageSection() in
    # src/lib/language-persona.ts, line for line.
    kept, in_section = [], False
    for row in text.split("\n"):
        if SOUL_HEADING.fullmatch(row):
            in_section = True
            continue
        if in_section and SECTION_END.match(row):
            in_section = False
        if not in_section:
            kept.append(row)
    return "\n".join(kept)


def user_md(text):
    # withLanguageLine() in src/lib/language-persona.ts: every language line
    # out, this one in after the name line, else at the end.
    rows = [row for row in text.split("\n") if not row.startswith("- **Language:**")]
    for i, row in enumerate(rows):
        if row.startswith("- **Name:**"):
            rows.insert(i + 1, line)
            out = "\n".join(rows)
            return out if out.endswith("\n") else out + "\n"
    return "\n".join(rows).rstrip() + "\n" + line + "\n"


def soul_md(text):
    stripped = without_language_section(text)
    if lang == "en":
        # English is the absence of the instruction, not another instruction.
        return stripped.rstrip() + "\n" if stripped != text else text
    return stripped.rstrip() + (
        "\n\n## Language\n\nYou MUST respond in %s. The user's preferred language is %s (%s). "
        "All messages, explanations, and summaries must be in %s. Only use English for code, "
        "technical terms, and tool names.\n" % (name, name, lang, name)
    )


def rewrite(path, transform, default=None):
    try:
        # newline="": no universal-newline translation, so a CRLF file reaches
        # the transforms with its CRs, exactly as fs.readFile hands it to
        # writeLanguagePersona — else this writer alone would turn it into LF.
        with open(path, encoding="utf-8", newline="") as fh:
            before = fh.read()
    except FileNotFoundError:
        # Only the non-English SOUL.md is worth creating; see soul_md above.
        if default is None:
            return
        before = default
    after = transform(before)
    # Idempotence, and the reason a reboot is not a write: the persona is the
    # agent's own file and rewriting it with identical bytes on every gateway
    # start would churn its mtime for nothing.
    if after == before:
        return
    tmp = path + ".clawbox-lang.tmp"
    with open(tmp, "w", encoding="utf-8") as fh:
        fh.write(after)
    os.replace(tmp, path)


rewrite(os.environ["CLAWBOX_LANG_USER_MD"], user_md)
rewrite(os.environ["CLAWBOX_LANG_SOUL_MD"], soul_md,
        None if lang == "en" else "# SOUL.md - Who You Are\n")
PY_LANG
    then
      echo "  WARNING: could not apply the saved UI language to the workspace persona" >&2
    fi
    unset CLAWBOX_LANG_USER_MD CLAWBOX_LANG_SOUL_MD
  fi
  # --- end clawbox language re-apply ---

  # The Settings pages have new names and places (TASK-3907), and a section that
  # is already in the file is never appended again: without this, every box in
  # the field would keep sending its owner to pages that are gone. Only the
  # sentences ClawBox wrote itself, word for word; the owner's and the agent's
  # own lines stay, and a box that has the new names is not written to.
  for CLAWBOX_RENAMED_MD in "$CLAWBOX_GUIDE_DST" "$CLAWBOX_AGENTS_MD"; do
    [ -f "$CLAWBOX_RENAMED_MD" ] && [ -r "$CLAWBOX_RENAMED_MD" ] || continue
    python3 - "$CLAWBOX_RENAMED_MD" <<'PY_RENAMED' || echo "  WARNING: could not bring the Settings names in $CLAWBOX_RENAMED_MD up to date" >&2
import os, shutil, sys

RENAMED = (
    ("saving a setting under Settings -> Providers, Voice or Channels restarts it",
     "saving a setting under Settings -> AI, Voice or Chat apps and email restarts it"),
    ("Their own control is the power menu in the desktop tray, not Settings -> System.",
     "Their own control is the power menu in the desktop tray, or Settings -> Restart and reset."),
    ("the OpenClaw version ClawBox has tested: Settings -> System Update, or `update_check`",
     "the OpenClaw version ClawBox has tested: Settings -> Updates, or `update_check`"),
    ("how the owner turns it on: Settings -> Local AI -> Whisper -> Install (transcribes on the box itself), "
     "or connect ClawBox AI under Settings -> Providers for cloud transcription",
     "how the owner turns it on: Settings -> AI -> AI on this box -> Whisper -> Install (transcribes on the box itself), "
     "or connect ClawBox AI under Settings -> AI for cloud transcription"),
    ("when it is saved (Settings → Providers, Voice, Channels).",
     "when it is saved (Settings → AI, Voice, Chat apps and email)."),
    ("""is the power menu in the desktop tray. What is NOT on Settings → System is any power button — that
tab holds the harness picker, the performance mode, the read-only device stats and the system
password. The update is under Settings → About. The device name is the Local URL card under
Settings → Network, and saving it reboots the box.""",
     """is the power menu in the desktop tray, or Settings → Restart and reset. The harness picker is under
Settings → Advanced → Engine and permissions, the performance mode under Settings → Advanced → Power
and storage, the read-only device stats under Settings → Health and the system password under
Settings → Your password. The update is under Settings → Updates. The device name is “Give the box
another name” under Settings → Internet, and saving it reboots the box."""),
)
path = os.path.realpath(sys.argv[1])
with open(path, "rb") as fh:
    before = fh.read()
after = before
for old, new in RENAMED:
    after = after.replace(old.encode(), new.encode())
if after != before:
    tmp = path + ".clawbox-names.tmp"
    try:
        with open(tmp, "wb") as fh:
            fh.write(after)
        shutil.copymode(path, tmp)
        os.replace(tmp, path)
    except OSError as err:
        if os.path.exists(tmp):
            os.unlink(tmp)
        sys.exit(str(err))
    print("  Brought the Settings names in %s up to date" % os.path.basename(path))
PY_RENAMED
  done
fi
# --- end guide seeding ---

"${CLAWBOX_STEP:-:}" "Claude Code version report"

# ── Report the installed Claude Code to Anthropic ─────────────────────────
#
# On the subscription (OAuth) path the core presents itself to Anthropic as
# Claude Code — `user-agent: claude-cli/<version>` — with a version string
# HARD-CODED in its bundle (`ANTHROPIC_CLAUDE_CODE_VERSION`, 2.1.75 on
# 2026.9.3 and still on 2026.9.4). Anthropic gates its newest models on that
# number: Fable 5.1 answered every turn with HTTP 400 "Claude Code 2.1.75
# does not support this model; version 2.1.251 or newer is required" on a
# box that has Claude Code 2.1.273 installed (2026-09-17). Hermes on the same
# login works because its adapter runs `claude --version` and reports what is
# installed, falling back to a fixed number only when nothing is.
#
# This does the same for the core, on disk, once per boot: when a Claude Code
# is installed and NEWER than the number the bundle carries, the bundle's
# constant is rewritten to the installed version. Nothing is claimed that is
# not on the box — the version reported is one `claude --version` prints
# here. An older or absent Claude Code leaves the core alone (a downgrade
# would be the lie), a core built without the constant is left alone, and a
# core update puts the old number back until the next boot re-applies this.
# Never fails the boot: a failed rewrite means the old number and a chat that
# says so, which is where the box was.

# Every Claude Code binary the version question below would ask, in its order,
# one path per line. The unit's PATH is systemd's; the coding agent installs
# `claude` under the user's own bin dirs, so those are looked in explicitly.
clawbox_claude_code_candidates() {
  local candidate
  for candidate in claude "$HOME/.local/bin/claude" "$HOME/.npm-global/bin/claude" claude-code; do
    case "$candidate" in
      */*) [ -x "$candidate" ] || continue ;;
      *) candidate="$(command -v "$candidate" 2>/dev/null)" || continue ;;
    esac
    printf '%s\n' "$candidate"
  done
}

clawbox_installed_claude_code_version() {
  local candidate out version candidates=()
  mapfile -t candidates < <(clawbox_claude_code_candidates)
  for candidate in "${candidates[@]}"; do
    [ -n "$candidate" ] || continue
    out="$(timeout 5 "$candidate" --version 2>/dev/null | head -n 1)" || continue
    version="${out%% *}"
    if [[ "$version" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]]; then
      printf '%s\n' "$version"
      return 0
    fi
  done
  return 1
}

clawbox_report_installed_claude_code_version() {
  local dist="$1" installed="$2"
  [ -d "$dist" ] || { echo "  Anthropic client version: no core package at $dist; nothing to report"; return 0; }
  python3 - "$dist" "$installed" <<'PY'
import os, re, sys, tempfile

dist, installed = sys.argv[1], sys.argv[2]
# Two copies on a 2026.9.3 box: `dist/worker/worker.mjs` (backtick, minified)
# and `node_modules/@openclaw/ai/dist/host-*.mjs` (double-quoted, the copy the
# Anthropic extension actually imports). Both are rewritten, or the request
# still says 2.1.75 while the worker file says otherwise (seen on a box).
# Unchanged by the 2026.9.4 pin: that tarball still carries the constant in
# `dist/worker/worker.mjs`, still backtick-quoted and still 2.1.75, so this
# rewrite has the same two targets and the same reason to run (TASK-1088).
pattern = re.compile(r"ANTHROPIC_CLAUDE_CODE_VERSION(\s*=\s*)([`\"'])(\d+\.\d+\.\d+)\2")

def tuple_of(v):
    return tuple(int(part) for part in v.split("."))

installed_t = tuple_of(installed)
touched, kept, found = [], [], False
for root, dirs, files in os.walk(dist):
    # Only the core's own code and its @openclaw/* packages carry the constant;
    # the rest of node_modules is hundreds of megabytes nobody needs to read.
    rel_root = os.path.relpath(root, dist)
    if rel_root == "node_modules":
        dirs[:] = [d for d in dirs if d == "@openclaw"]
    elif os.path.basename(root) != "@openclaw" and "node_modules" in rel_root.split(os.sep)[2:]:
        dirs[:] = []
    for name in files:
        if not (name.endswith(".js") or name.endswith(".mjs")):
            continue
        path = os.path.join(root, name)
        try:
            with open(path, encoding="utf-8", errors="surrogateescape") as f:
                text = f.read()
        except OSError:
            continue
        matches = list(pattern.finditer(text))
        if not matches:
            continue
        found = True
        # Decide per OCCURRENCE, not per file: `pattern.sub` rewrites every
        # constant in the file, so judging only the first would let an older
        # first copy drag a newer second one down — the downgrade this block
        # exists to refuse.
        versions = {m.group(3) for m in matches}
        if versions == {installed}:
            continue
        older = sorted((v for v in versions if tuple_of(v) < installed_t), key=tuple_of)
        if not older:
            kept.append((os.path.relpath(path, dist), sorted(versions, key=tuple_of)[0]))
            continue
        current = older[0]

        def bump(m):
            if tuple_of(m.group(3)) >= installed_t:
                return m.group(0)
            return f"ANTHROPIC_CLAUDE_CODE_VERSION{m.group(1)}{m.group(2)}{installed}{m.group(2)}"

        rewritten = pattern.sub(bump, text)
        mode = os.stat(path).st_mode & 0o777
        fd, tmp = tempfile.mkstemp(dir=root, prefix=f".{name}.", suffix=".tmp")
        try:
            with os.fdopen(fd, "w", encoding="utf-8", errors="surrogateescape") as f:
                f.write(rewritten)
            os.chmod(tmp, mode)
            os.replace(tmp, path)
        except Exception:
            try:
                os.unlink(tmp)
            except OSError:
                pass
            raise
        touched.append((os.path.relpath(path, dist), current))

if not found:
    print("  Anthropic client version: the core carries no Claude Code version constant; nothing to report")
for rel, current in touched:
    print(f"  Anthropic client version: the core said Claude Code {current}; now reporting the installed {installed} ({rel})")
for rel, current in kept:
    print(f"  Anthropic client version: the core's Claude Code {current} is not older than the installed {installed}; kept ({rel})")
if found and not touched and not kept:
    print(f"  Anthropic client version: already reporting the installed Claude Code {installed}")
PY
}

# The whole package, not `dist/` alone: the Anthropic extension imports
# `@openclaw/ai` from the package's own node_modules, and that bundle carries
# its own copy of the constant.
CLAWBOX_CORE_DIST="$(dirname "$OPENCLAW_BIN")/../lib/node_modules/openclaw"
# Asking costs a Claude Code start and a read of every bundle file in the core,
# on every boot, for an answer that only a new core or a new Claude Code can
# change — so a box whose core package and Claude Code binaries are both what
# the last full check saw takes that check's answer (see "the checks a start
# may take on trust" near the top).
_ccv_args=()
_ccv_key=""
while IFS= read -r _ccv_candidate; do
  [ -n "$_ccv_candidate" ] && _ccv_args+=(--candidate "$_ccv_candidate")
done < <(clawbox_claude_code_candidates)
CLAWBOX_STAMP_KEY=""
CLAWBOX_STAMP_WHY=""
if [ "${CLAWBOX_STAMPS_READY:-0}" = "1" ] && [ "${#_ccv_args[@]}" -gt 0 ] \
  && clawbox_stamp_check claude-code claude "${_ccv_args[@]}"; then
  echo "  Anthropic client version: the core and Claude Code are unchanged since the last full check (Claude Code ${CLAWBOX_STAMP_VALUE:-as installed}); not asked again"
elif CLAWBOX_INSTALLED_CLAUDE_CODE="$(clawbox_installed_claude_code_version)"; then
  _ccv_key="${CLAWBOX_STAMP_KEY:-}"
  [ -z "${CLAWBOX_STAMP_WHY:-}" ] || echo "  Anthropic client version: checking the core's bundle (${CLAWBOX_STAMP_WHY})"
  if ! clawbox_report_installed_claude_code_version "$CLAWBOX_CORE_DIST" "$CLAWBOX_INSTALLED_CLAUDE_CODE"; then
    echo "  WARN: could not rewrite the core's Claude Code version — Anthropic keeps seeing the core's own number" >&2
  elif [ -n "$_ccv_key" ]; then
    clawbox_stamp_remember claude-code "$_ccv_key" "$CLAWBOX_INSTALLED_CLAUDE_CODE"
  fi
else
  echo "  Anthropic client version: no Claude Code on this box; the core's own number is kept"
fi

"${CLAWBOX_STEP:-:}" "agent databases"

# ── Agent databases: migration status, compaction, migration copies ─────────
#
# The gateway is stopped here, which is the one moment OpenClaw's own offline
# SQLite maintenance may run. scripts/openclaw-db-maintenance.py (`prestart`):
#   - records in data/openclaw-migration-status.json whether every database is
#     on the schema the installed core declares — the web server's health route
#     reads it, so a gateway that starts with its agents degraded by an
#     unfinished migration is reported instead of looking ready;
#   - ONLY when the owner turned nightly maintenance on (Settings → System →
#     Agent databases, `openclaw_db_maintenance.enabled: true` in the device
#     store passed below; OFF until they do): runs `openclaw doctor
#     --session-sqlite compact --session-sqlite-agent <id>` (and `--state-sqlite
#     compact`) for each database whose free pages are over 30 %, or that a
#     schema migration left a rollback copy beside, when the disk has the
#     database's size free — a 9.x -> 10.x migration left ~48 % of a customer
#     box's 9.8 GB agent database as free pages that incremental auto_vacuum
#     never returns (5.0 GB after compaction, 4 min on a Nano);
#   - removes the migration's rollback copies once every database is on the
#     declared schema, the gateway has started on the migrated databases and
#     the database passes a read-only quick_check and foreign_key_check at this
#     start — with the switch off too: that check only reads.
#
# LAST in the script, so it is budgeted against the time the rest of this
# pre-start has already taken: the unit kills ExecStartPre at TimeoutStartSec
# (600 s), and the updater waits for a pre-start no longer than that. A
# database that does not fit what is left is logged and compacted at a later
# start. Every failure is a WARN: the gateway starts on the databases as they are.
CLAWBOX_DB_MAINTENANCE="$SCRIPT_DIR/openclaw-db-maintenance.py"
CLAWBOX_PRESTART_CEILING_S="${CLAWBOX_PRESTART_CEILING_S:-600}"
CLAWBOX_DB_COMPACT_BUDGET_S="${CLAWBOX_DB_COMPACT_BUDGET_S:-360}"
if [ "${CLAWBOX_OPENCLAW_2026_10:-0}" = "1" ] && [ -f "$CLAWBOX_DB_MAINTENANCE" ] && command -v python3 >/dev/null 2>&1; then
  # 90 s held back: 30 s of slack for the helper itself, a minute for systemd
  # and the gateway's own start. Non-numeric overrides fall back to the defaults.
  [[ "$CLAWBOX_PRESTART_CEILING_S" =~ ^[0-9]+$ ]] || CLAWBOX_PRESTART_CEILING_S=600
  [[ "$CLAWBOX_DB_COMPACT_BUDGET_S" =~ ^[0-9]+$ ]] || CLAWBOX_DB_COMPACT_BUDGET_S=360
  "${CLAWBOX_ELAPSED:-:}"
  _dbm_left=$(( CLAWBOX_PRESTART_CEILING_S - 90 - ${CLAWBOX_PRESTART_ELAPSED_S:-0} ))
  _dbm_budget="$CLAWBOX_DB_COMPACT_BUDGET_S"
  if [ "$_dbm_left" -lt "$_dbm_budget" ]; then _dbm_budget="$_dbm_left"; fi
  if [ "$_dbm_budget" -lt 0 ]; then _dbm_budget=0; fi
  echo "  Agent databases: checking (compaction budget ${_dbm_budget}s)"
  _dbm_rc=0
  timeout -k 10 "$(( _dbm_budget + 30 ))" python3 -I "$CLAWBOX_DB_MAINTENANCE" prestart \
    --state-dir "$OPENCLAW_STATE_DIR" \
    --config "$OPENCLAW_CONFIG" \
    --data-dir "$CLAWBOX_ROOT/data" \
    --device-store "$CLAWBOX_ROOT/data/config.json" \
    --openclaw-bin "$OPENCLAW_BIN" \
    --core-pkg "$(dirname "$OPENCLAW_BIN")/../lib/node_modules/openclaw/package.json" \
    --budget-seconds "$_dbm_budget" || _dbm_rc=$?
  if [ "$_dbm_rc" -ne 0 ]; then
    echo "  WARN: agent database housekeeping stopped (exit $_dbm_rc); the gateway starts on the databases as they are" >&2
  fi
fi

# ── End of pre-start ────────────────────────────────────────────────────────
