#!/usr/bin/env bash
# Restart an OpenClaw gateway that is alive but has stopped answering HTTP.
#
# Installed ROOT-OWNED at /usr/local/libexec/clawbox/gateway-watchdog.sh by
# install.sh and run once a minute by clawbox-gateway-watchdog.timer (TASK-2490).
# Root runs it, so it must never be executed out of the clawbox-writable
# checkout — the same rule, and the same reason, as every file in that
# directory (TASK-445).
#
# WHY THIS EXISTS. A customer box (v4.3.0, OpenClaw 2026.10.9) showed "OpenClaw
# is not running" in Settings > Harness for more than seven hours, and nothing
# recovered it until a manual reboot. The gateway's log shows the process never
# exited: it stopped answering HTTP and stayed that way. `Restart=always` on
# clawbox-gateway.service only acts when the process EXITS, so systemd had
# nothing to catch, and the UI's probe (harnessHealthy in src/lib/harness.ts) can
# only report, not repair.
#
# THE PROBE is harnessHealthy's: a GET of the gateway's base URL on 127.0.0.1,
# where ANY HTTP answer — whatever its status — means the server is up, retried
# a few times with a short gap so one slow answer under load is not a failure.
# Only a refused, reset, empty or timed-out connection counts; a probe that
# could not run at all (no curl) counts for nothing. The per-attempt timeout
# is longer than the UI's (5 s against 2.5 s): this probe's verdict restarts
# something, the UI's only paints a badge.
#
# WHAT IT NEVER RESTARTS. Slow model calls do not reach this probe: a turn waits
# on its provider asynchronously, and the gateway's HTTP server keeps answering
# while DeepSeek takes 48 s to fail or llama.cpp generates on the CPU. Even so a
# restart needs a SUSTAINED outage — FAILURES consecutive failed runs, a minute
# apart, spanning at least MIN_OUTAGE seconds — and a fresh gateway gets
# STARTUP_GRACE seconds before it is probed at all. One answered probe clears
# the record. On top of that a cap: at most MAX_RESTARTS restarts in any
# RESTART_WINDOW, so a gateway that hangs again the moment it is back is
# restarted twice an hour, not sixty times.
#
# AND IT STANDS DOWN — clearing whatever it had counted — whenever the gateway
# is not this watchdog's to judge:
#
#   * the unit is not `loaded` (the Hermes edition MASKS it; an edition not yet
#     chosen has none). The same question the NetworkManager waiter asks (#1111),
#     answered by the same function in gateway-unit-guard.sh;
#   * the unit is not active+running: stopped by the owner, by the updater, by a
#     reset or `doctor --fix` (every ClawBox path that takes the gateway down does
#     it with `systemctl stop`), still in its ExecStartPre, restarting, frozen, or
#     with a job queued on it. The restart is `try-restart` with
#     `--job-mode=fail`, so even a stop that lands between the look and the act
#     is never replaced by a start (TASK-2200's "Job canceled" shape);
#   * setup is not complete (data/config.json `setup_complete`);
#   * an update owns the box (data/config.json `update_in_progress`, the flag the
#     updater keeps for the middleware, with its heartbeat) or any
#     clawbox-root-update@ step is running — post_update, a rebuild, the harness
#     swap and the edition choice all run as one of those;
#   * a harness swap or edition choice was requested in the last hour
#     (data/harness-swap.env, data/edition-select.env);
#   * the gateway maintenance guard is up (/run/clawbox-gateway-maintenance,
#     config/clawbox-gateway-maintenance.sh).
#
# IT ALSO RECYCLES A BLOATED GATEWAY ON AN IDLE BOX (TASK-2938). On an 8 GB
# Jetson the gateway grows over days (a customer box: 3.6 GB RSS after 2.5
# days) until MemAvailable is under the 2,300 MB the memory embedder needs to
# wake (DEFAULT_EMBED_WAKE_MIN_AVAILABLE_MB, src/lib/local-ai-runtime.ts), and
# every memory search answers 502. So a gateway that ANSWERS the probe is
# restarted — same stand-downs, same try-restart — only when all of: the box is
# short of memory, the gateway is the one holding it, it has been up for hours,
# nobody is using the box (see box_idle below), and it was not already recycled
# for memory in the last MEM_RECYCLE_WINDOW (a cap of its own, apart from the
# hang restarts'). One journal line per recycle, and one per episode when it
# waits for the box to be idle or is refused by its cap.
#
# Every restart decision — a failed probe counted, a restart asked for, one
# refused by the cap or by systemd, an outage that cleared on its own — is one
# line in the journal under the tag clawbox-gateway-watchdog, and so is each
# stand-down: once when its reason begins (and whenever it clears a count), and
# once when the watchdog judges again. A healthy box writes nothing.
#
# State is kept in the root-owned tmpfs (/run/clawbox), never in the
# clawbox-writable data/ directory: this runs as root and writes there, and /run
# is cleared on boot, which a count of consecutive failures wants anyway.
#
# Exit status is always 0: a watchdog that fails its own unit every minute is
# noise in `systemctl --failed`, and every outcome is in the journal.
set -u

LOG_TAG="clawbox-gateway-watchdog"
log() { logger -t "$LOG_TAG" -- "$*" 2>/dev/null || true; }

UNIT="${CLAWBOX_GATEWAY_UNIT:-clawbox-gateway.service}"
ROOT="${CLAWBOX_ROOT:-/home/clawbox/clawbox}"
RUN_DIR="${CLAWBOX_RUN_DIR:-/run/clawbox}"
STATE_FILE="$RUN_DIR/gateway-watchdog.state"
RESTARTS_FILE="$RUN_DIR/gateway-watchdog.restarts"
# Why the last run stood down, so each reason is said once when it starts and
# once when it ends, not once a minute.
STANDDOWN_FILE="$RUN_DIR/gateway-watchdog.standdown"
# When this boot first saw an update flag it could not date (see below).
UPDATE_SEEN_FILE="$RUN_DIR/gateway-watchdog.update-seen"
MAINTENANCE_GUARD="${CLAWBOX_GATEWAY_MAINTENANCE_GUARD:-/run/clawbox-gateway-maintenance}"

GUARD="${CLAWBOX_GATEWAY_GUARD:-$(dirname "${BASH_SOURCE[0]}")/gateway-unit-guard.sh}"
# shellcheck source=scripts/gateway-unit-guard.sh
if ! { [ -f "$GUARD" ] && . "$GUARD"; }; then
  log "ERROR: $GUARD missing or unreadable — cannot judge $UNIT; not probing"
  exit 0
fi

# The port the gateway listens on is the one its own unit gives it: harness.ts
# reads GATEWAY_PORT from the web server's environment, and a unit that sets it
# (install-x64.sh's does) sets the gateway's OPENCLAW_GATEWAY_PORT beside it. A
# root oneshot inherits neither, so it asks the unit (below, once the unit is
# known to be there); a unit that names no port runs on 18789, the Jetson
# unit's. An explicit GATEWAY_PORT (the tests) wins. A unit whose environment
# cannot be READ is not a unit on 18789: probing a guessed port could restart a
# healthy gateway listening elsewhere, so that stands down.
unit_port() {
  local env word
  env="$(systemctl show -p Environment --value "$UNIT" 2>/dev/null)" || return 1
  for word in $env; do
    case "$word" in
      OPENCLAW_GATEWAY_PORT=*|GATEWAY_PORT=*) printf '%s' "${word#*=}"; return 0 ;;
    esac
  done
  return 0
}
PORT="" PROBE_URL=""
PROBE_TIMEOUT="$(positive_int "${CLAWBOX_WATCHDOG_PROBE_TIMEOUT:-}" 5)"
PROBE_ATTEMPTS="$(positive_int "${CLAWBOX_WATCHDOG_PROBE_ATTEMPTS:-}" 3)"
FAILURES="$(positive_int "${CLAWBOX_WATCHDOG_FAILURES:-}" 5)"
MIN_OUTAGE="$(positive_int "${CLAWBOX_WATCHDOG_MIN_OUTAGE:-}" 240)"
# A record whose last failure is older than this is not part of the same run of
# failures: the timer was held (an update, a stop) or the box was suspended.
STALE_AFTER="$(positive_int "${CLAWBOX_WATCHDOG_STALE_AFTER:-}" 300)"
# A cold Jetson's gateway answers HTTP a minute or more after its ExecStart;
# a restart's own start must never read as the outage continuing.
STARTUP_GRACE="$(positive_int "${CLAWBOX_WATCHDOG_STARTUP_GRACE:-}" 300)"
MAX_RESTARTS="$(positive_int "${CLAWBOX_WATCHDOG_MAX_RESTARTS:-}" 2)"
RESTART_WINDOW="$(positive_int "${CLAWBOX_WATCHDOG_RESTART_WINDOW:-}" 3600)"
# The updater refreshes its lock at every step boundary (src/lib/update-lock.ts,
# a 20-minute heartbeat; a llama.cpp compile can hold one step for ~20 more). A
# lock older than this belongs to a run that died, and the boot-time check will
# release it — it must not switch this watchdog off until then.
UPDATE_LOCK_MAX_AGE="$(positive_int "${CLAWBOX_WATCHDOG_UPDATE_LOCK_MAX_AGE:-}" 7200)"
# The harness-swap route's request is an intent with a time on it; install.sh
# reads one older than an hour as stale, and so does this.
REQUEST_MAX_AGE=3600

# The memory recycle (TASK-2938). Measured in a 48 h heavy-load soak on beta
# with MALLOC_ARENA_MAX=2 and the MCP idle TTL in place: gateway RSS 1,750 MB
# at 0.5 h -> 2,652 MB at 48 h, MemAvailable 4,403 -> 2,016 MB, under the
# embedder's 2,300 MB bar first at 17.7 h. A fresh gateway sits at 1.2-1.7 GB.
#   MEM_AVAILABLE_MB    2,600: the embedder's 2,300 MB bar plus a margin, so the
#                       recycle comes before the 502s, not after them.
#   MEM_GATEWAY_MB      2,000 (RSS + swap of the main process): above any fresh
#                       gateway, so a box short of memory for another reason (a
#                       local model, a build) never has its gateway restarted.
#   MEM_MIN_UPTIME      6 h: a gateway younger than that has not grown; the soak
#                       crossed the bar at 17.7 h.
#   MEM_RECYCLE_WINDOW  12 h: at most two memory recycles a day, whatever the
#                       readings say; a recycled gateway needs far longer than
#                       that to grow back (+25 MB/h at 3-12 h in the soak).
#   IDLE_FOR            30 min with no chat or agent turn and no Coding Agent
#                       activity before the box counts as idle.
#   CRON_LOOKAHEAD      10 min: a cron job or heartbeat due that soon counts as
#                       busy — a restart takes the gateway a minute or two.
MEM_AVAILABLE_MB="$(positive_int "${CLAWBOX_WATCHDOG_MEM_AVAILABLE_MB:-}" 2600)"
MEM_GATEWAY_MB="$(positive_int "${CLAWBOX_WATCHDOG_MEM_GATEWAY_MB:-}" 2000)"
MEM_MIN_UPTIME="$(positive_int "${CLAWBOX_WATCHDOG_MEM_MIN_UPTIME:-}" 21600)"
MEM_RECYCLE_WINDOW="$(positive_int "${CLAWBOX_WATCHDOG_MEM_RECYCLE_WINDOW:-}" 43200)"
IDLE_FOR="$(positive_int "${CLAWBOX_WATCHDOG_IDLE_FOR:-}" 1800)"
CRON_LOOKAHEAD="$(positive_int "${CLAWBOX_WATCHDOG_CRON_LOOKAHEAD:-}" 600)"
# When the last memory recycle was asked for (monotonic seconds), and what was
# last said about one, so a wait or a refusal is said once, not once a minute.
MEM_RECYCLED_FILE="$RUN_DIR/gateway-watchdog.memory-recycled"
MEM_SAID_FILE="$RUN_DIR/gateway-watchdog.memory-said"
# Where the readings come from; overridable only so the tests can fake them.
PROC_DIR="${CLAWBOX_WATCHDOG_PROC:-/proc}"
OPENCLAW_STATE_DIR="${CLAWBOX_OPENCLAW_STATE_DIR:-$(dirname "$ROOT")/.openclaw}"

# The monotonic clock, overridable only so the tests can move time.
now_mono() {
  if [ -n "${CLAWBOX_WATCHDOG_CLOCK:-}" ]; then
    printf '%s' "$CLAWBOX_WATCHDOG_CLOCK"
    return 0
  fi
  monotonic_seconds
}

NOW="$(now_mono)" || NOW=""
case "$NOW" in
  ''|*[!0-9]*)
    log "ERROR: no monotonic clock (/proc/uptime) — cannot measure an outage; not probing"
    exit 0
    ;;
esac

mkdir -p "$RUN_DIR" 2>/dev/null || true

# ── the record ──────────────────────────────────────────────────────────────
# One line: <invocation id> <first failure> <last failure> <count> <cap said>
# Staged and renamed, so a half-written line never reads as a count.
REC_INVOCATION="" REC_FIRST="" REC_LAST="" REC_COUNT=0 REC_CAPPED=0
read_record() {
  REC_INVOCATION="" REC_FIRST="" REC_LAST="" REC_COUNT=0 REC_CAPPED=0
  [ -f "$STATE_FILE" ] || return 1
  read -r REC_INVOCATION REC_FIRST REC_LAST REC_COUNT REC_CAPPED _ < "$STATE_FILE" 2>/dev/null || true
  case "$REC_FIRST$REC_LAST$REC_COUNT$REC_CAPPED" in
    ''|*[!0-9]*) REC_INVOCATION="" REC_FIRST="" REC_LAST="" REC_COUNT=0 REC_CAPPED=0; return 1 ;;
  esac
  [ -n "$REC_INVOCATION" ]
}
write_record() {
  if ! { printf '%s %s %s %s %s\n' "$1" "$2" "$3" "$4" "$5" > "$STATE_FILE.new" 2>/dev/null \
         && mv -f "$STATE_FILE.new" "$STATE_FILE" 2>/dev/null; }; then
    rm -f "$STATE_FILE.new" 2>/dev/null || true
    log "WARN: could not record the failed probe in $STATE_FILE — the outage cannot be counted, so it will not be restarted"
  fi
}

# Stand down: stand_down KEY MESSAGE. A count in progress is cleared, because a
# deliberate stop, an update or a swap in the middle of an outage is a different
# story from the outage carrying on. Said in the journal when it clears a count,
# and otherwise once per reason (KEY) — when it begins, not every minute it lasts;
# the run that judges again says that too.
stand_down() {
  local key="$1" msg="$2" last=""
  read -r last _ < "$STANDDOWN_FILE" 2>/dev/null || true
  if read_record; then
    log "Not judging $UNIT: $msg — cleared ${REC_COUNT} failed probe(s) counted since $(( NOW - REC_FIRST ))s ago"
  elif [ "$last" != "$key" ]; then
    log "Not judging $UNIT: $msg"
  fi
  [ "$last" = "$key" ] || printf '%s\n' "$key" > "$STANDDOWN_FILE" 2>/dev/null || true
  rm -f "$STATE_FILE" 2>/dev/null || true
  exit 0
}

# ── whose gateway is it right now ───────────────────────────────────────────
load_rc=0
gateway_unit_load_state "$UNIT" >/dev/null || load_rc=$?
case "$load_rc" in
  0) ;;
  # Hermes, or no gateway installed: nothing here, every minute, so silent.
  1) rm -f "$STATE_FILE" "$STANDDOWN_FILE" 2>/dev/null || true; exit 0 ;;
  *) stand_down no-systemd "systemctl did not answer for its load state" ;;
esac

[ -e "$MAINTENANCE_GUARD" ] && stand_down maintenance "the gateway maintenance guard is up ($MAINTENANCE_GUARD)"

# Any root step in flight: post_update, a rebuild, harness_swap, edition_select,
# gateway_setup… all run as clawbox-root-update@<step>.service, a oneshot that is
# `activating` for exactly as long as it works.
# Asked on its own, so a systemctl that FAILS is not read as "no step running":
# an empty list is only evidence when the question was answered.
steps_out="$(systemctl list-units --plain --no-legend --no-pager --all \
  --state=activating,deactivating,reloading,active 'clawbox-root-update@*' 2>/dev/null)" \
  || stand_down no-root-steps "systemctl could not say whether a root step is running"
busy_steps="$(printf '%s\n' "$steps_out" | awk 'NF { print $1 }' | paste -sd' ' -)"
[ -n "$busy_steps" ] && stand_down root-step "a root step is running ($busy_steps)"

# data/config.json, read by a parser and never sourced: it is written by the
# web server, i.e. by the clawbox user, and this runs as root. A link, a
# directory or a FIFO in its place is not the store the web server writes.
config_facts() {
  local cfg="$ROOT/data/config.json"
  if [ -L "$cfg" ] || [ ! -f "$cfg" ]; then
    printf 'unknown'
    return 0
  fi
  timeout 10 python3 -I - "$cfg" <<'PY' 2>/dev/null || printf 'unknown'
import datetime, json, sys, time
try:
    with open(sys.argv[1], encoding="utf-8") as fh:
        cfg = json.load(fh)
    if not isinstance(cfg, dict):
        raise ValueError
except Exception:
    print("unknown")
    sys.exit(0)
setup = cfg.get("setup_complete") is True
updating = cfg.get("update_in_progress") is True
age = "-"
if updating:
    holder = cfg.get("update_lock_holder")
    at = holder.get("at") if isinstance(holder, dict) else None
    try:
        when = datetime.datetime.fromisoformat(str(at).replace("Z", "+00:00"))
        if when.tzinfo is None:
            when = when.replace(tzinfo=datetime.timezone.utc)
        age = str(int(time.time() - when.timestamp()))
    except Exception:
        age = "-"
print("%d %d %s" % (setup, updating, age))
PY
}
facts="$(config_facts)"
case "$facts" in
  unknown|'') stand_down no-config "data/config.json could not be read, so setup cannot be shown complete" ;;
esac
read -r setup_done updating lock_age _ <<<"$facts"
[ "$setup_done" = "1" ] || stand_down setup "setup is not complete"
# The updater's flag. Its holder record says when the run last moved; a record
# younger than UPDATE_LOCK_MAX_AGE is an update in progress. A flag this cannot
# date — no holder (a build that predates it), no parseable time, or one dated
# more than five minutes ahead — is timed from when THIS boot first saw it, so a
# flag a dead run left behind still stops silencing the watchdog after the same
# two hours instead of never.
if [ "$updating" = "1" ]; then
  dated=1
  case "$lock_age" in ''|-|*[!0-9-]*) dated=0 ;; esac
  if [ "$dated" = 1 ] && [ "$lock_age" -lt -300 ]; then dated=0; fi
  if [ "$dated" = 1 ]; then
    rm -f "$UPDATE_SEEN_FILE" 2>/dev/null || true
    [ "$lock_age" -le "$UPDATE_LOCK_MAX_AGE" ] \
      && stand_down update "an update is in progress (lock refreshed ${lock_age}s ago)"
  else
    seen=""
    read -r seen _ < "$UPDATE_SEEN_FILE" 2>/dev/null || true
    case "$seen" in
      ''|*[!0-9]*) seen="$NOW"; printf '%s\n' "$NOW" > "$UPDATE_SEEN_FILE" 2>/dev/null || true ;;
    esac
    [ "$seen" -gt "$NOW" ] && { seen="$NOW"; printf '%s\n' "$NOW" > "$UPDATE_SEEN_FILE" 2>/dev/null || true; }
    lock_age="$(( NOW - seen ))"
    [ "$lock_age" -le "$UPDATE_LOCK_MAX_AGE" ] \
      && stand_down update-undated "an update is in progress (its lock carries no usable time; seen for ${lock_age}s)"
  fi
  # Older than any step: a run that died. Said once per run of failures below,
  # by the probe line, and judged as a box that is not updating.
else
  rm -f "$UPDATE_SEEN_FILE" 2>/dev/null || true
fi

# A request file the swap / edition routes write, with REQUESTED_AT inside the
# last hour (five minutes forward is clock skew). Parsed, never sourced.
fresh_request() {
  local req="$1" line at now
  [ -f "$req" ] && [ ! -L "$req" ] || return 1
  # Bounded: the shape checks above leave a moment for a FIFO to be swapped in.
  line="$(timeout 5 grep -m1 -E '^[[:space:]]*(export[[:space:]]+)?REQUESTED_AT=' "$req" 2>/dev/null)" || return 1
  at="${line#*=}"
  at="${at//\"/}"
  at="${at//\'/}"
  case "$at" in ''|*[!0-9]*) return 1 ;; esac
  [ "${#at}" -le 12 ] || return 1
  now="$(date +%s)"
  [ "$at" -le $(( now + 300 )) ] && [ "$at" -ge $(( now - REQUEST_MAX_AGE )) ]
}
for req in harness-swap.env edition-select.env; do
  fresh_request "$ROOT/data/$req" && stand_down "request-$req" "a harness change was requested (data/$req)"
done

# The unit itself. Only a unit that is up, running and has nothing queued is
# one whose silence means something.
unit_props="$(systemctl show -p ActiveState -p SubState -p MainPID -p InvocationID \
  -p ActiveEnterTimestampMonotonic -p FreezerState "$UNIT" 2>/dev/null)"
prop() { printf '%s\n' "$unit_props" | sed -n "s/^$1=//p" | head -n 1; }
active_state="$(prop ActiveState)"
sub_state="$(prop SubState)"
main_pid="$(prop MainPID)"
invocation="$(prop InvocationID)"
entered_us="$(prop ActiveEnterTimestampMonotonic)"
freezer="$(prop FreezerState)"

[ "$active_state" = "active" ] && [ "$sub_state" = "running" ] \
  || stand_down "state-${active_state:-unknown}" "it is ${active_state:-unknown}/${sub_state:-unknown}, not running — stopped on purpose, starting or restarting"
case "$freezer" in ''|running) ;; *) stand_down frozen "its cgroup is $freezer" ;; esac
case "$main_pid" in ''|0|*[!0-9]*) stand_down no-pid "it has no main process" ;; esac
[ -n "$invocation" ] || stand_down no-invocation "systemctl did not name its invocation"
# The unit's queued jobs; fails when systemctl could not be asked, which is
# never read as "none".
unit_jobs() {
  local out
  out="$(systemctl list-jobs --plain --no-legend --no-pager "$UNIT" 2>/dev/null)" || return 1
  printf '%s\n' "$out" | awk 'NF'
}
jobs_now="$(unit_jobs)" || stand_down no-jobs "systemctl could not list the jobs queued for it"
[ -n "$jobs_now" ] && stand_down job "a job is already queued for it"
if [ -n "${GATEWAY_PORT:-}" ]; then
  PORT="$(positive_int "$GATEWAY_PORT" 18789)"
else
  unit_port_value="$(unit_port)" || stand_down no-port "systemctl could not read its environment, so the port it listens on is unknown"
  PORT="$(positive_int "$unit_port_value" 18789)"
fi
PROBE_URL="http://127.0.0.1:${PORT}/"

# A fresh gateway is still binding its port. ActiveEnterTimestampMonotonic is
# CLOCK_MONOTONIC in microseconds, /proc/uptime is CLOCK_BOOTTIME: the same
# count on a box that has never suspended (an appliance does not), and after a
# suspend boot time runs ahead, so the grace ends early by the time slept — which
# only starts the count sooner; a restart still needs the sustained window.
case "$entered_us" in
  ''|*[!0-9]*) stand_down no-start-time "systemctl did not say when it started" ;;
esac
up_for=$(( NOW - entered_us / 1000000 ))
if [ "$up_for" -lt "$STARTUP_GRACE" ]; then
  # Nothing to clear when this invocation never failed; a record from the one
  # before it is stale by construction (the invocation id moved).
  read_record && [ "$REC_INVOCATION" != "$invocation" ] && rm -f "$STATE_FILE" 2>/dev/null
  exit 0
fi

# ── the probe ───────────────────────────────────────────────────────────────
# curl without -f exits 0 for ANY HTTP answer, which is harnessHealthy's rule:
# a 401, a 404 or a 500 is a server that is up. 7 is refused, 28 a timeout,
# 52 an empty reply, 56 a reset.
probe_rc=0
probe() {
  local attempt=1 rc=0
  while :; do
    rc=0
    curl -sS -o /dev/null --max-time "$PROBE_TIMEOUT" "$PROBE_URL" >/dev/null 2>&1 || rc=$?
    [ "$rc" -eq 0 ] && return 0
    probe_rc="$rc"
    # Only a server that refused, reset, timed out or hung up on us is evidence
    # about the gateway. curl missing (127), a bad URL, a failed write… say
    # nothing about it, and must never add up to a restart.
    case "$rc" in 7|28|52|56) ;; *) return 2 ;; esac
    [ "$attempt" -ge "$PROBE_ATTEMPTS" ] && return 1
    attempt=$(( attempt + 1 ))
    sleep 0.25
  done
}
describe_rc() {
  case "$1" in
    7) printf 'connection refused' ;;
    28) printf 'no answer within %ss' "$PROBE_TIMEOUT" ;;
    52) printf 'empty reply' ;;
    56) printf 'connection reset' ;;
    *) printf 'curl exit %s' "$1" ;;
  esac
}
# What the kernel says the main process is doing: R running, S sleeping,
# D in uninterruptible I/O, T stopped, Z zombie. Diagnostics for the journal.
proc_state() {
  local stat
  stat="$(cat "/proc/$main_pid/stat" 2>/dev/null)" || { printf '?'; return 0; }
  stat="${stat##*) }"
  printf '%s' "${stat%% *}"
}

# try-restart: never STARTS a unit that went down meanwhile. --job-mode=fail: a
# stop or start already queued (the updater, the owner) wins, and this request
# is refused rather than replacing it. --no-block: the stop can take
# TimeoutStopSec and the start its whole ExecStartPre; the next run sees the unit
# activating and stands down until the new gateway is past its grace.
#
# try-restart also answers 0 for a unit that went down between the look above
# and this call, having done nothing. So the request counts only once systemd
# shows it working: a job queued on the unit, the unit stopping or starting, or
# a new invocation already. Anything else was no restart, and is not recorded
# as one.
ask_restart() {
  restart_rc=0
  systemctl --no-block --job-mode=fail try-restart "$UNIT" >/dev/null 2>&1 || restart_rc=$?
  restart_seen=0 after_state="" after_rc=0 jobs_rc=0
  if [ "$restart_rc" -eq 0 ]; then
    # A job list that could not be had is unknown, as a failed show is: never
    # "no job queued".
    jobs_after="$(unit_jobs)" || { jobs_rc=$?; jobs_after=""; }
    after="$(systemctl show -p ActiveState -p InvocationID "$UNIT" 2>/dev/null)" || after_rc=$?
    after_state="$(printf '%s\n' "$after" | sed -n 's/^ActiveState=//p' | head -n 1)"
    after_inv="$(printf '%s\n' "$after" | sed -n 's/^InvocationID=//p' | head -n 1)"
    if [ -n "$jobs_after" ]; then
      restart_seen=1
    elif [ "$after_rc" -eq 0 ]; then
      # Only an ANSWERED query is evidence: an empty id from a failed one differs
      # from every invocation without anything having restarted.
      if [ -n "$after_inv" ] && [ "$after_inv" != "$invocation" ]; then
        restart_seen=1
      else
        case "$after_state" in deactivating|activating|reloading) restart_seen=1 ;; esac
      fi
    fi
  fi
}

# ── the memory recycle (TASK-2938) ──────────────────────────────────────────
# Says MESSAGE once per KEY for this gateway invocation.
mem_say_once() {
  local key="$invocation $1" last=""
  read -r last 2>/dev/null < "$MEM_SAID_FILE" || true
  [ "$last" = "$key" ] && return 0
  printf '%s\n' "$key" 2>/dev/null > "$MEM_SAID_FILE" || true
  log "$2"
}

# Is anybody using the box? Prints "idle <seconds since the last activity, or
# ->" or "busy <why>". Cheap file and /proc reads only — never a call into the
# gateway, which would itself be activity. It FAILS CLOSED: a signal that
# cannot be read is "busy", so a store whose shape changes can only stop
# recycles, never cause one. The signals:
#   * chat and agent turns: the newest transcript write in each agent's
#     database (OpenClaw 2026.12: agents/<id>/agent/openclaw-agent.sqlite, or
#     <agentDir>/openclaw-agent.sqlite for an agent the config keeps elsewhere;
#     session_windows.transcript_updated_at in epoch ms — one row per session window, not
#     a scan of the transcript itself), and a message still queued for its
#     turn (session_pending_inputs in state 'queued'). Webchat, Telegram, the API, a
#     cron job's own turn and a heartbeat that did something all write there;
#     a heartbeat that only answered HEARTBEAT_OK is pruned and leaves no trace,
#     which is right: nobody waits on it, and with the default 30-minute
#     heartbeat it must not keep the box busy for ever. It is caught while it
#     runs and before it is due by the next signal;
#   * cron jobs and the heartbeat (a cron job too): the gateway's cron store
#     (state/openclaw.sqlite, cron_jobs.state_json) — busy while a job's
#     runningAtMs is set and when its nextRunAtMs is within CRON_LOOKAHEAD;
#   * Coding Agent runs: data/coding-agent-runs.json — busy while one is
#     running or queued, and its last activity counts like a turn's;
#   * claude / codex processes anywhere under the gateway's main process (an
#     agent backend or a coding tool the gateway started).
# The stores are clawbox's, written by clawbox: they are read with the
# privileges of the OpenClaw state directory's owner, never as root.
# The config the gateway reads: OPENCLAW_CONFIG_PATH from its unit's
# environment, else openclaw.json in the state directory.
gateway_config_path() {
  local env word
  env="$(systemctl show -p Environment --value "$UNIT" 2>/dev/null)" || return 1
  for word in $env; do
    case "$word" in OPENCLAW_CONFIG_PATH=?*) printf '%s' "${word#*=}"; return 0 ;; esac
  done
  printf '%s' "$OPENCLAW_STATE_DIR/openclaw.json"
}
box_idle() {
  local config
  config="$(gateway_config_path)" || { printf 'busy the OpenClaw config could not be located'; return 0; }
  timeout 20 python3 -I - "$OPENCLAW_STATE_DIR" "$ROOT" "$PROC_DIR" "$main_pid" \
    "$IDLE_FOR" "$CRON_LOOKAHEAD" "$config" <<'PY' 2>/dev/null || printf 'busy its activity could not be read'
import errno, json, os, pwd, re, sqlite3, sys, time, urllib.parse
state, root, proc, pid = sys.argv[1:5]
idle_for, lookahead = int(sys.argv[5]), int(sys.argv[6])
config = sys.argv[7]

def busy(why):
    print("busy " + why)
    sys.exit(0)

try:
    st = os.stat(state)
    if st.st_uid == 0:
        raise PermissionError
    if os.geteuid() == 0:
        os.setgroups([])
        os.setgid(st.st_gid)
        os.setuid(st.st_uid)
except Exception:
    busy("the OpenClaw state directory could not be read")

now = time.time() * 1000
newest = 0

def ms(value, what):
    # A time that is there but is not a number is a store this cannot read.
    if value is None:
        return None
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        busy(what + " could not be read")
    return value

def ro(path):
    c = sqlite3.connect("file:%s?mode=ro" % urllib.parse.quote(path), uri=True, timeout=5)
    # Skip an index this SQLite cannot parse: agent schema 48 has one (connect_ro in
    # openclaw-db-maintenance.py). Read-only still, and a table asked for below that
    # does not parse is missing, so its query fails: busy.
    c.execute("PRAGMA writable_schema = ON")
    return c

# Each agent's database, looked for one agent at a time: a glob skips an agent
# directory it cannot search without a word, and that agent's activity with it.
# Only "not there" passes (an agent without a database, a stray file); any
# other error is a store this cannot read.
dbs = []
try:
    agents = os.path.join(state, "agents")
    for name in sorted(os.listdir(agents)):
        if name.startswith("."):
            continue
        db = os.path.join(agents, name, "agent", "openclaw-agent.sqlite")
        try:
            os.stat(db)
        except (FileNotFoundError, NotADirectoryError):
            continue
        dbs.append(db)
except FileNotFoundError:
    pass
except Exception:
    busy("an OpenClaw agent directory could not be searched")
# And the agents the gateway's config keeps elsewhere, agents.entries.<id>.agentDir
# (the set configuredAgentDirs in src/lib/openclaw-state-store.ts reads), "~"
# being the state owner's home. No config is the default tree alone; one that is
# there and cannot be read, or has another shape, is busy.
try:
    with open(config, encoding="utf-8") as fh:
        cfg = json.load(fh)
except FileNotFoundError:
    cfg = {}
except Exception:
    busy("the OpenClaw config could not be read")
try:
    entries = cfg.get("agents", {})
    entries = entries.get("entries", {})
    if not isinstance(entries, dict):
        raise ValueError
    home = pwd.getpwuid(st.st_uid).pw_dir
    configured = []
    for aid, entry in sorted(entries.items()):
        d = entry.get("agentDir")
        if d is not None and not isinstance(d, str):
            raise ValueError
        if d and d.strip() and re.match(r"^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$", aid):
            d = d.strip()
            configured.append(home + d[1:] if d == "~" or d.startswith("~/") else d)
except Exception:
    busy("the OpenClaw config could not be read")
for d in configured:
    db = os.path.join(d, "openclaw-agent.sqlite")
    try:
        os.stat(db)
    except (FileNotFoundError, NotADirectoryError):
        continue
    except Exception:
        busy("an OpenClaw agent directory could not be searched")
    dbs.append(db)
# One database once, however many ways it is named.
seen, unique = set(), []
for db in dbs:
    real = os.path.realpath(db)
    if real not in seen:
        seen.add(real)
        unique.append(db)
dbs = unique
if not dbs:
    busy("no OpenClaw agent database to read")
try:
    for db in dbs:
        c = ro(db)
        try:
            if c.execute("SELECT COUNT(*) FROM session_pending_inputs WHERE state = 'queued'").fetchone()[0]:
                busy("a chat message is queued for its turn")
            last = c.execute("SELECT MAX(transcript_updated_at) FROM session_windows").fetchone()[0]
        finally:
            c.close()
        last = ms(last, "an OpenClaw agent database") or 0
        # Epoch milliseconds (OpenClaw 2026.12); a time in any other unit is a
        # store this cannot read.
        if 0 < last < 1e12:
            raise ValueError("transcript time not in milliseconds")
        newest = max(newest, last)
except Exception:
    busy("an OpenClaw agent database could not be read")

try:
    c = ro(os.path.join(state, "state", "openclaw.sqlite"))
    try:
        rows = c.execute("SELECT state_json FROM cron_jobs WHERE enabled = 1").fetchall()
    finally:
        c.close()
    jobs = [json.loads(raw or "{}") for (raw,) in rows]
    if not all(isinstance(j, dict) for j in jobs):
        raise ValueError
except Exception:
    busy("the OpenClaw cron store could not be read")
for j in jobs:
    if ms(j.get("runningAtMs"), "the OpenClaw cron store") is not None:
        busy("a cron job or heartbeat is running")
    due = ms(j.get("nextRunAtMs"), "the OpenClaw cron store")
    if due is not None and due <= now + lookahead * 1000:
        busy("a cron job or heartbeat is due in %d min" % max(0, (due - now) // 60000))

try:
    with open(os.path.join(root, "data", "coding-agent-runs.json"), encoding="utf-8") as fh:
        runs = json.load(fh)
except FileNotFoundError:
    runs = []
except Exception:
    busy("the Coding Agent run list could not be read")
if not isinstance(runs, list):
    busy("the Coding Agent run list could not be read")
# Every status a run record can carry (RUN_STATUSES, src/lib/coding-agent-status.ts).
# A record without one of them, or without its start time, is not one this can
# call inactive.
RUN_STATUSES = ("running", "completed", "failed", "stopped", "paused", "draft", "gave_up", "queued", "finishing")
for r in runs:
    if not isinstance(r, dict) or r.get("status") not in RUN_STATUSES \
            or ms(r.get("startedAt"), "the Coding Agent run list") is None:
        busy("the Coding Agent run list could not be read")
    if r.get("status") in ("running", "queued"):
        busy("a Coding Agent run is active")
    for key in ("startedAt", "lastActivityAt", "completedAt"):
        newest = max(newest, ms(r.get(key), "the Coding Agent run list") or 0)

def children(p):
    out = []
    for t in os.listdir("%s/%s/task" % (proc, p)):
        try:
            with open("%s/%s/task/%s/children" % (proc, p, t)) as fh:
                out += fh.read().split()
        except FileNotFoundError:
            pass  # that thread ended meanwhile; the process's others still count
    return out

try:
    todo = children(pid)
except Exception:
    busy("the gateway's processes could not be listed")
seen = set()
while todo:
    p = todo.pop()
    if p in seen:
        continue
    if len(seen) >= 5000:
        busy("the gateway's processes could not be listed")
    seen.add(p)
    try:
        with open("%s/%s/comm" % (proc, p)) as fh:
            names = [fh.read().strip()]
        with open("%s/%s/cmdline" % (proc, p), "rb") as fh:
            names += [os.path.basename(a.decode("utf-8", "replace")) for a in fh.read().split(b"\0")[:2]]
        if any(n.startswith(("claude", "codex")) for n in names):
            busy("a claude or codex process runs under the gateway")
        todo += children(p)
    except OSError as e:
        if e.errno in (errno.ENOENT, errno.ESRCH):
            continue  # ended meanwhile
        busy("the gateway's processes could not be listed")

if newest > now + 300000:
    busy("the last activity is dated in the future")
if newest and now - newest < idle_for * 1000:
    busy("the last activity was %d min ago" % ((now - newest) // 60000))
print("idle %s" % (int((now - newest) / 1000) if newest else "-"))
PY
}

# Called for a gateway that answered the probe. Silent unless the memory is
# short and the gateway is the one holding it.
memory_recycle() {
  local avail_kb rss_kb swap_kb avail_mb gw_mb last idle idle_said readings
  if [ "$up_for" -lt "$MEM_MIN_UPTIME" ]; then rm -f "$MEM_SAID_FILE" 2>/dev/null; return 0; fi
  avail_kb="$(awk '$1 == "MemAvailable:" { print $2; exit }' "$PROC_DIR/meminfo" 2>/dev/null)"
  rss_kb="$(awk '$1 == "VmRSS:" { print $2; exit }' "$PROC_DIR/$main_pid/status" 2>/dev/null)"
  swap_kb="$(awk '$1 == "VmSwap:" { print $2; exit }' "$PROC_DIR/$main_pid/status" 2>/dev/null)"
  # Unreadable is not low: no reading, no recycle.
  case "$avail_kb" in ''|*[!0-9]*) return 0 ;; esac
  case "$rss_kb" in ''|*[!0-9]*) return 0 ;; esac
  case "$swap_kb" in ''|*[!0-9]*) swap_kb=0 ;; esac
  avail_mb=$(( avail_kb / 1024 ))
  gw_mb=$(( (rss_kb + swap_kb) / 1024 ))
  if [ "$avail_mb" -ge "$MEM_AVAILABLE_MB" ] || [ "$gw_mb" -lt "$MEM_GATEWAY_MB" ]; then
    rm -f "$MEM_SAID_FILE" 2>/dev/null
    return 0
  fi
  readings="MemAvailable ${avail_mb} MB (under ${MEM_AVAILABLE_MB}), gateway PID $main_pid holds ${gw_mb} MB (RSS $(( rss_kb / 1024 )) + swap $(( swap_kb / 1024 )); at least ${MEM_GATEWAY_MB}), up ${up_for}s"

  last=""
  read -r last _ 2>/dev/null < "$MEM_RECYCLED_FILE" || true
  case "$last" in ''|*[!0-9]*) last="" ;; esac
  if [ -n "$last" ] && [ "$last" -le "$NOW" ] && [ $(( NOW - last )) -lt "$MEM_RECYCLE_WINDOW" ]; then
    mem_say_once capped "NOT recycling $UNIT for memory although $readings: it was already recycled for memory $(( NOW - last ))s ago, and at most once per ${MEM_RECYCLE_WINDOW}s"
    return 0
  fi

  idle="$(box_idle)"
  case "$idle" in
    "idle "*) ;;
    *)
      mem_say_once busy "Waiting to recycle $UNIT for memory ($readings): the box is busy — ${idle#busy }"
      return 0
      ;;
  esac
  idle="${idle#idle }"
  case "$idle" in
    ''|*[!0-9]*) idle_said="no activity on record" ;;
    *) idle_said="idle for $(( idle / 60 )) min" ;;
  esac

  # Recorded BEFORE the request, as the hang restarts are; withdrawn if no
  # restart happened (the one before it is past the window, so nothing is lost).
  if ! { printf '%s\n' "$NOW" 2>/dev/null > "$MEM_RECYCLED_FILE.new" \
         && mv -f "$MEM_RECYCLED_FILE.new" "$MEM_RECYCLED_FILE" 2>/dev/null; }; then
    rm -f "$MEM_RECYCLED_FILE.new" 2>/dev/null || true
    mem_say_once unrecorded "NOT recycling $UNIT for memory ($readings): the recycle could not be recorded in $MEM_RECYCLED_FILE, so its cap could not hold"
    return 0
  fi
  ask_restart
  if [ "$restart_seen" -eq 1 ]; then
    rm -f "$MEM_SAID_FILE" 2>/dev/null
    log "RECYCLING $UNIT to free memory: $readings, box $idle_said — asked systemd for a restart (the next memory recycle no sooner than ${MEM_RECYCLE_WINDOW}s)"
  elif [ "$restart_rc" -eq 0 ] && { [ "$after_rc" -ne 0 ] || [ "$jobs_rc" -ne 0 ]; }; then
    # Accepted, then systemctl could not say what became of it: it may well
    # have restarted, so it stays on the cap.
    log "Asked systemd to recycle $UNIT for memory ($readings) but could not confirm it: systemctl did not answer afterwards — counted against the cap all the same"
  else
    rm -f "$MEM_RECYCLED_FILE" 2>/dev/null
    log "Wanted to recycle $UNIT for memory ($readings) but no restart happened — systemd refused it, or the unit stopped meanwhile; not counted"
  fi
}

probe_verdict=0
probe || probe_verdict=$?
if [ "$probe_verdict" -eq 2 ]; then
  stand_down "probe-error-$probe_rc" "the probe itself could not run (curl exit $probe_rc), which says nothing about the gateway"
fi
# Judging again after a stand-down: said once.
if [ -f "$STANDDOWN_FILE" ]; then
  read -r was _ < "$STANDDOWN_FILE" 2>/dev/null || was=""
  rm -f "$STANDDOWN_FILE" 2>/dev/null || true
  log "Judging $UNIT again (stood down for: ${was:-unknown})"
fi
if [ "$probe_verdict" -eq 0 ]; then
  if read_record; then
    log "$UNIT answers HTTP again on port $PORT after ${REC_COUNT} failed probe(s) over $(( NOW - REC_FIRST ))s — not restarting"
  fi
  rm -f "$STATE_FILE" 2>/dev/null || true
  memory_recycle
  exit 0
fi

# A failed probe. Counted on this invocation's record; a record from another
# invocation (the gateway restarted meanwhile), or one whose last failure is too
# old to be part of the same run, starts over.
first="$NOW" count=1 capped=0
if read_record && [ "$REC_INVOCATION" = "$invocation" ] && [ $(( NOW - REC_LAST )) -le "$STALE_AFTER" ] \
   && [ "$REC_FIRST" -le "$NOW" ]; then
  first="$REC_FIRST" count=$(( REC_COUNT + 1 )) capped="$REC_CAPPED"
fi
outage=$(( NOW - first ))
why="$(describe_rc "$probe_rc"), main process $main_pid state $(proc_state)"
if [ "$updating" = "1" ] && [ "$count" -eq 1 ]; then
  log "WARN: data/config.json says an update is in progress, but its lock was last refreshed ${lock_age}s ago — a run that died; judging $UNIT anyway"
fi

if [ "$count" -lt "$FAILURES" ] || [ "$outage" -lt "$MIN_OUTAGE" ]; then
  write_record "$invocation" "$first" "$NOW" "$count" "$capped"
  log "$UNIT did not answer HTTP on port $PORT ($why) — failed probe $count, unresponsive for ${outage}s; a restart needs $FAILURES over at least ${MIN_OUTAGE}s"
  exit 0
fi

# Sustained. The cap first: restarts asked for in the last RESTART_WINDOW.
recent=0 kept=""
if [ -f "$RESTARTS_FILE" ]; then
  while read -r at _; do
    case "$at" in ''|*[!0-9]*) continue ;; esac
    [ "$at" -le "$NOW" ] || continue
    if [ $(( NOW - at )) -lt "$RESTART_WINDOW" ]; then
      recent=$(( recent + 1 ))
      kept="${kept}${at}"$'\n'
    fi
  done < "$RESTARTS_FILE"
fi
if [ "$recent" -ge "$MAX_RESTARTS" ]; then
  # Said once per run of failures, not once a minute.
  if [ "$capped" != "1" ]; then
    log "NOT restarting $UNIT although it has not answered HTTP for ${outage}s ($why): it was already restarted $recent time(s) in the last ${RESTART_WINDOW}s, the most allowed — waiting for that window to pass"
  fi
  write_record "$invocation" "$first" "$NOW" "$count" 1
  exit 0
fi

# Recorded BEFORE the request, so a restart is never asked for twice by two
# runs that both read an old count; withdrawn below if systemd refuses it.
if ! { printf '%s' "$kept" > "$RESTARTS_FILE.new" 2>/dev/null \
       && printf '%s\n' "$NOW" >> "$RESTARTS_FILE.new" 2>/dev/null \
       && mv -f "$RESTARTS_FILE.new" "$RESTARTS_FILE" 2>/dev/null; }; then
  rm -f "$RESTARTS_FILE.new" 2>/dev/null || true
  log "NOT restarting $UNIT although it has not answered HTTP for ${outage}s ($why): the restart could not be recorded in $RESTARTS_FILE, so the hourly cap could not hold"
  write_record "$invocation" "$first" "$NOW" "$count" "$capped"
  exit 0
fi

ask_restart
if [ "$restart_seen" -eq 1 ]; then
  rm -f "$STATE_FILE" 2>/dev/null || true
  log "RESTARTING $UNIT: no HTTP answer on port $PORT for ${outage}s across $count consecutive probes ($why) — asked systemd for a restart ($(( recent + 1 )) of at most $MAX_RESTARTS per ${RESTART_WINDOW}s)"
else
  printf '%s' "$kept" > "$RESTARTS_FILE.new" 2>/dev/null && mv -f "$RESTARTS_FILE.new" "$RESTARTS_FILE" 2>/dev/null \
    || rm -f "$RESTARTS_FILE.new" 2>/dev/null || true
  if [ "$restart_rc" -ne 0 ]; then
    write_record "$invocation" "$first" "$NOW" "$count" "$capped"
    log "Wanted to restart $UNIT (no HTTP answer for ${outage}s, $why) but systemd refused the request — another job for the unit, or it stopped meanwhile; trying again next run"
  elif [ "$after_rc" -ne 0 ] || [ "$jobs_rc" -ne 0 ]; then
    # Accepted, but systemctl could not then say what became of it: unknown,
    # not "nothing happened". The count is kept, so the next run either sees a
    # new invocation (and starts over) or the same silence (and asks again).
    write_record "$invocation" "$first" "$NOW" "$count" "$capped"
    log "Asked systemd to restart $UNIT (no HTTP answer for ${outage}s, $why) but could not confirm it: systemctl did not answer afterwards — not counted against the cap; the failed probes stay on record"
  else
    rm -f "$STATE_FILE" 2>/dev/null || true
    log "Wanted to restart $UNIT (no HTTP answer for ${outage}s, $why) but nothing was restarted: it is ${after_state:-unknown} with no job queued — stopped meanwhile, on purpose; not counted"
  fi
fi
exit 0
