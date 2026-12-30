#!/usr/bin/env bash
# Make semantic memory run on the box instead of in the cloud.
#
# OpenClaw's memory search defaults to OpenAI embeddings, which need an
# OPENAI_API_KEY most boxes don't have (ChatGPT-OAuth / DeepSeek users). On
# those boxes semantic recall is dead ("Semantic memory search is still offline
# ... missing OpenAI provider auth/API-key access") and, worse, on a box that
# DOES have a key every indexed note is shipped to a third party to be embedded
# — the exact opposite of what the product claims.
#
# The embedder is Qwen3-Embedding-0.6B on ClawBox's own llama.cpp, run as
# clawbox-embed.service and reached THROUGH the web server's local-AI proxy
# (src/lib/local-ai-proxy.ts): the proxy is what wakes the unit on the first
# request and puts it to sleep ten idle minutes later, so OpenClaw is pointed at
# the proxy, never at the server's own port. It used to be the same model inside
# ollama — 2.8 GB resident whenever the agent was in use, for a batch size the
# traffic never reached. This script is the single implementation of "have the
# model, point memory.search at the proxy, reindex": install.sh calls it
# directly (after the web server is up), gateway-pre-start.sh launches it
# detached on every gateway start — BOTH with --no-download, since 2026-09-15:
# the 639 MB GGUF is the owner's click in Settings → Local AI (install.sh's
# `--step embed_model`), and neither an update nor a gateway start may spend it
# on a box whose owner never asked. Run by hand with no flag, it still fetches.
#
# OpenClaw 2 (2026.8+) moved the choice from agents.defaults.memorySearch.* to
# memory.search.* and its CLI refuses the retired path outright ("moved to
# memory.search. Run openclaw doctor --fix"). The key names follow the installed
# core, decided below.
#
# Everything here is best-effort. A failure must leave the box on lexical FTS,
# never half-configured, and never block the gateway.
set -euo pipefail

# --no-download: WIRE an embedder that is already on disk, never fetch one.
# Everything after the model check is unchanged — the proxy probe, the one
# merged config write, the reindex — so a box that HAS the GGUF is pointed at
# it exactly as before; a box without it hears one line and is left as it is.
NO_DOWNLOAD=0
# --check-only: change nothing, take no lock; exit 0 only when openclaw.json
# already carries this box's own local embedder settings (the read-back this
# script makes before its own reindex). gateway-pre-start.sh asks it before it
# rebuilds a pending index, so the two cannot disagree on what "local" is.
CHECK_ONLY=0
case "${1:-}" in
  "") ;;
  --no-download) NO_DOWNLOAD=1 ;;
  --check-only) CHECK_ONLY=1 ;;
  *) echo "usage: $0 [--no-download | --check-only]" >&2; exit 2 ;;
esac

OPENCLAW_BIN="${OPENCLAW_BIN:-/home/clawbox/.npm-global/bin/openclaw}"
# The core refuses a config read while a gateway start or a doctor run holds its
# state for offline maintenance, and says to retry when it finishes. This
# script is launched from the gateway's own pre-start, i.e. exactly as a gateway
# starts; openclaw-maintenance-retry.sh beside it asks again.
OPENCLAW_RETRY="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/openclaw-maintenance-retry.sh"
[ -x "$OPENCLAW_RETRY" ] || OPENCLAW_RETRY=/usr/bin/env
OPENCLAW_CONFIG="${OPENCLAW_CONFIG:-/home/clawbox/.openclaw/openclaw.json}"
# --- the CLI must write the file this script reads --------------------------
# `openclaw config set` and `openclaw memory index` do not read OPENCLAW_CONFIG
# above; they find their tree from the environment: OPENCLAW_CONFIG_PATH and
# OPENCLAW_STATE_DIR when set, otherwise `$OPENCLAW_HOME/.openclaw` — OpenClaw
# reads OPENCLAW_HOME as the ACCOUNT home — otherwise `$HOME/.openclaw`.
# ClawBox uses the same name for the .openclaw directory itself, and the
# updater once exported it into the pre-start that launches this script: the
# CLI then wrote every key, and "reindexed" an empty workspace, under
# ~/.openclaw/.openclaw/ while this script read the real file and logged
# success, and the box was left half-switched with a clean log (2026-09-04).
# Pinning both to the file every read below is made of means a write can only
# land where the read-back at the end will find it.
OPENCLAW_STATE_DIR="$(dirname "$OPENCLAW_CONFIG")"
export OPENCLAW_CONFIG_PATH="$OPENCLAW_CONFIG"
export OPENCLAW_STATE_DIR
unset OPENCLAW_HOME
# The alias llama-server answers to and the `model` OpenClaw sends. Keep in
# step with src/lib/embed-server.ts and scripts/start-embed-server.sh.
EMBED_MODEL="${EMBED_MODEL:-qwen3-embedding-0.6b}"
EMBED_PROVIDER="openai-compatible"
EMBED_MODEL_DIR="${EMBED_MODEL_DIR:-/home/clawbox/clawbox/data/embed/models}"
EMBED_HF_REPO="${EMBED_HF_REPO:-Qwen/Qwen3-Embedding-0.6B-GGUF}"
EMBED_HF_FILE="${EMBED_HF_FILE:-Qwen3-Embedding-0.6B-Q8_0.gguf}"
# Where the Hugging Face CLI is, when HF_BIN does not say. PATH first: pipx's
# ~/.local/bin is only one of the places `hf` lands — apt, an active venv, a
# pyenv shim and /usr/local/bin all put it elsewhere — and a home path that
# holds nothing made the `-x` check below log "not installed" for a CLI this
# shell could run. The home fallback stays for the appliance, whose PATH at
# gateway start is systemd's bare default: nothing to find, and the WARN still
# names the path to install into. An explicit HF_BIN wins over both.
HF_BIN="${HF_BIN:-$(command -v hf 2>/dev/null || true)}"
HF_BIN="${HF_BIN:-${HOME:-/home/clawbox}/.local/bin/hf}"
LOCAL_AI_TOKEN_FILE="${LOCAL_AI_TOKEN_FILE:-/home/clawbox/clawbox/data/.local-ai-token}"
EMBED_STATE_FILE="${EMBED_STATE_FILE:-/home/clawbox/clawbox/data/local-embeddings.state}"
# WHICH model the unit serves (TASK-2411): the owner's pick in
# data/config.json, through the same catalog the unit's start script reads
# (scripts/embed-model-select.sh). This script must name exactly that model:
# naming the 0.6B over a box set to the 4B would "repair" memory.search.model
# at every gateway start and throw the index away each time. The default slot
# (the 0.6B) keeps the EMBED_* values above.
EMBED_SHA256=""
EMBED_BYTES=""
EMBED_SELECT_LIB="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/embed-model-select.sh"
if [ -f "$EMBED_SELECT_LIB" ]; then
  # shellcheck source=scripts/embed-model-select.sh
  . "$EMBED_SELECT_LIB"
  embed_apply_selection "${CLAWBOX_CONFIG_JSON:-$(dirname "$EMBED_STATE_FILE")/config.json}"
fi
FLOCK_BIN="${FLOCK_BIN:-flock}"
# Don't retry a failed ~640MB download on every gateway restart.
EMBED_RETRY_SECONDS="${EMBED_RETRY_SECONDS:-21600}"
# The gateway and the web server start in parallel at boot; the proxy may not
# be listening yet when this runs. How long to keep asking before giving up
# for this run (the next gateway start asks again).
#
# install.sh has had every one of its deadlines removed (owner's decision,
# 2026-09-14) and this one deliberately stays, because it is not the same kind
# of thing. This script runs DETACHED from every gateway start and holds an
# exclusive flock for its whole life: waiting for ever here does not make a slow
# box succeed, it keeps every later gateway start out of the lock permanently.
# Nothing is lost by giving up — the download is already on disk, the next
# gateway start asks again, and install.sh's own call is one of many. That is a
# retry schedule, not a box failed for being slow.
EMBED_PROXY_WAIT_SECONDS="${EMBED_PROXY_WAIT_SECONDS:-120}"

# Where OpenClaw reaches the embedder: the proxy's mount, the same derivation
# src/lib/local-ai-proxy-url.ts makes (CLAWBOX_LOCAL_AI_PROXY_BASE_URL, else
# 127.0.0.1 on the web server's port).
_port="${CLAWBOX_PORT:-${PORT:-80}}"
[[ "$_port" =~ ^[0-9]+$ ]] || _port=80
if [ -n "${CLAWBOX_LOCAL_AI_PROXY_BASE_URL:-}" ]; then
  PROXY_ROOT="${CLAWBOX_LOCAL_AI_PROXY_BASE_URL%/}"
elif [ "$_port" = "80" ]; then
  PROXY_ROOT="http://127.0.0.1"
else
  PROXY_ROOT="http://127.0.0.1:$_port"
fi
EMBED_PROXY_URL="${EMBED_PROXY_URL:-$PROXY_ROOT/setup-api/local-ai/embed/v1}"

log() { echo "  [local-embeddings] $*"; }

# --- which generation of OpenClaw will parse what we write? ------------------
# gateway-pre-start.sh asks the binary and exports CLAWBOX_OPENCLAW_V2 before
# launching this, so the two cannot disagree. install.sh calls this directly and
# exports nothing: then read the installed core's own package.json, the one
# next to the binary (/home/clawbox/.npm-global/lib/node_modules/openclaw) —
# never `openclaw --version`, which costs ~10s on a Jetson. No core at all (a
# Hermes box) keeps the legacy names, where the write fails soft as before.
if [ -z "${CLAWBOX_OPENCLAW_V2:-}" ]; then
  CLAWBOX_OPENCLAW_V2=0
  OPENCLAW_PKG="$(dirname "$OPENCLAW_BIN")/../lib/node_modules/openclaw/package.json"
  INSTALLED_VERSION="$(python3 -c 'import json, sys; print(json.load(open(sys.argv[1])).get("version") or "")' "$OPENCLAW_PKG" 2>/dev/null || true)"
  # Shape-checked, the same way scripts/gateway-pre-start.sh grades this exact
  # file: a version that is not a date says nothing about the generation. The
  # bare `sort -V` below reads a non-date as NEWER than 2026.8 -- `next` and
  # `dev` both grade v2 -- so a dev build, a fork or a vendor rebuild picked
  # memory.search on a core that may be v1. Anchored to the whole string because
  # this is a version FIELD, and a suffix is kept by the extraction
  # (2026.8.1-rc.2 -> 2026.8.1), so only a genuinely undatable core falls out.
  # Falling out is the safe direction here: it lands on the same legacy names a
  # box with no core at all already takes, and that write fails soft. TASK-657.
  INSTALLED_VERSION="$(printf '%s' "$INSTALLED_VERSION" | grep -oE '^20[0-9]{2}\.[0-9]+\.[0-9]+' || true)"
  if [ -n "$INSTALLED_VERSION" ] && [ "$(printf '%s\n' 2026.8 "$INSTALLED_VERSION" | sort -V | head -1)" = "2026.8" ]; then
    CLAWBOX_OPENCLAW_V2=1
  fi
fi
if [ "$CLAWBOX_OPENCLAW_V2" = "1" ]; then
  MEMORY_SEARCH_KEY="memory.search"
else
  MEMORY_SEARCH_KEY="agents.defaults.memorySearch"
fi

# --- read the current choice -------------------------------------------------
# Read straight from openclaw.json rather than `openclaw config get`: this runs
# before/around the gateway and a CLI round-trip costs ~10s on a Jetson.
read_path() {
  python3 -I - "$OPENCLAW_CONFIG" "$1" <<'PY' 2>/dev/null || true
import json, sys
try:
    node = json.load(open(sys.argv[1]))
except Exception:
    print("")
    sys.exit(0)
for part in sys.argv[2].split("."):
    node = node.get(part) if isinstance(node, dict) else None
print(node if isinstance(node, str) else "")
PY
}
read_cfg() { read_path "$MEMORY_SEARCH_KEY.$1"; }
# What the CLI wrote is not taken on its exit code: the file is read back. A
# CLI that answered 0 after writing another tree (see the pin at the top) or
# a value it normalised into something else is the failure this script exists
# to make visible, not one it may report as done.
settings_landed() {
  [ "$(read_cfg provider)" = "$EMBED_PROVIDER" ] \
    && [ "$(read_cfg model)" = "$EMBED_MODEL" ] \
    && [ "$(read_cfg remote.baseUrl)" = "$EMBED_PROXY_URL" ] \
    && [ "$(read_cfg remote.apiKey)" = "$TOKEN" ] \
    && [ "$(read_cfg queryInputType)" = "query" ] \
    && [ "$(read_cfg documentInputType)" = "document" ]
}
# A file that cannot be read answers "" for every key, so it is never local.
# OpenClaw hands embedding to `fallback` when the primary fails, and at
# pre-start this box's embedder may not be up yet: any fallback but "none"
# (OpenClaw's default) could re-embed the notes elsewhere, so it is not local.
if [ "$CHECK_ONLY" = "1" ]; then
  TOKEN="$(cat "$LOCAL_AI_TOKEN_FILE" 2>/dev/null || true)"
  FALLBACK="$(read_cfg fallback | tr '[:upper:]' '[:lower:]')"
  if [ "${#TOKEN}" -ge 16 ] && settings_landed && { [ -z "$FALLBACK" ] || [ "$FALLBACK" = "none" ]; }; then exit 0; fi
  exit 1
fi

# Is a base URL this box's own loopback? `openai-compatible` is one provider id
# for two very different things: our embedder behind the local proxy, and a
# server across the room the owner chose. Only the host tells them apart.
is_loopback_url() {
  python3 - "$1" <<'PY' 2>/dev/null
import sys
from urllib.parse import urlparse
host = urlparse(sys.argv[1]).hostname or ""
sys.exit(0 if host in ("127.0.0.1", "localhost", "::1") else 1)
PY
}

# The other generation's home. Read for ONE decision, the guard just below.
if [ "$CLAWBOX_OPENCLAW_V2" = "1" ]; then
  OTHER_SEARCH_KEY="agents.defaults.memorySearch"
else
  OTHER_SEARCH_KEY="memory.search"
fi

PROVIDER="$(read_cfg provider)"
# A remote provider the owner chose is left alone wherever it is recorded. On a
# box upgraded to OpenClaw 2 whose config `doctor --fix` has not migrated yet,
# that choice still sits in agents.defaults.memorySearch while memory.search is
# empty; reading only the live home saw "unset", overwrote it, and the later
# migration then had nothing left to carry forward. The rule belongs HERE,
# where it decides whether to WRITE; install.sh's post-run check asks the core
# what it resolved (`openclaw memory status --json`, TASK-659). Everything
# AFTER this guard (the "already configured" test and the writes) stays on the
# live home, so a legacy value on a v2 box is migrated, not mistaken for done.
#
# `ollama` is ours from before the move and is migrated. `openai-compatible`
# is ours only at the loopback proxy: the same id at any other host is a
# server the owner set up, and a failed run of THIS script must never turn
# into a reason to take it over (that is also why a failed reindex below never
# changes the provider back).
RECORDED_PROVIDER="$PROVIDER"
RECORDED_IN="$MEMORY_SEARCH_KEY"
if [ -z "$RECORDED_PROVIDER" ]; then
  RECORDED_PROVIDER="$(read_path "$OTHER_SEARCH_KEY.provider")"
  RECORDED_IN="$OTHER_SEARCH_KEY"
fi
case "$RECORDED_PROVIDER" in
  ""|auto|ollama) ;;
  "$EMBED_PROVIDER")
    RECORDED_BASE="$(read_path "$RECORDED_IN.remote.baseUrl")"
    if [ -n "$RECORDED_BASE" ] && [ "$RECORDED_BASE" != "$EMBED_PROXY_URL" ] && ! is_loopback_url "$RECORDED_BASE"; then
      log "$RECORDED_IN.provider is \"$RECORDED_PROVIDER\" at $RECORDED_BASE — a deliberate choice, leaving it alone"
      exit 0
    fi
    ;;
  *)
    log "$RECORDED_IN.provider is \"$RECORDED_PROVIDER\" — a deliberate choice, leaving it alone"
    exit 0
    ;;
esac

# --- one run at a time -------------------------------------------------------
# Two gateway restarts in quick succession must not start two downloads. flock
# is an advisory lock the kernel drops when this process exits, so it stays
# valid for exactly as long as its owner runs — a download that takes an hour
# on a slow link still holds it, and a killed run never leaves it behind.
#
# No lock, no run: proceeding unserialised would let two starts download,
# configure and reindex at once, which is the failure this exists to prevent.
# Doing nothing is always the safe outcome here — the next boot tries again.
mkdir -p "$(dirname "$EMBED_STATE_FILE")" 2>/dev/null || true
LOCK_FILE="${EMBED_STATE_FILE}.lock"
if ! command -v "$FLOCK_BIN" >/dev/null 2>&1; then
  log "WARN: $FLOCK_BIN is not available, cannot serialise runs — doing nothing"
  exit 0
fi
if ! : >>"$LOCK_FILE" 2>/dev/null; then
  log "WARN: cannot open $LOCK_FILE — doing nothing"
  exit 0
fi
exec 9>>"$LOCK_FILE"
if ! "$FLOCK_BIN" -n 9; then
  log "another run is already working on this — skipping"
  exit 0
fi

state_get() {
  [ -f "$EMBED_STATE_FILE" ] || { echo 0; return; }
  local v
  v="$(sed -n "s/^$1=//p" "$EMBED_STATE_FILE" | head -1)"
  case "$v" in ''|*[!0-9]*) echo 0 ;; *) echo "$v" ;; esac
}
# The state file carries the download backoff and whether a reindex is still
# owed. Only a DOWNLOAD failure earns the backoff: a proxy that is not up yet
# or a reindex that did not finish are transient, and the next gateway start
# is the right time to try them again.
state_write() {
  # temp + rename: a run killed mid-write must never leave a truncated state
  # file, because a lost reindex_pending marker means a permanently
  # fail-closed index.
  local tmp="${EMBED_STATE_FILE}.tmp.$$"
  printf 'last_attempt=%s\nfailures=%s\nreindex_pending=%s\n' \
    "$1" "$2" "${3:-$(state_get reindex_pending)}" > "$tmp"
  mv -f "$tmp" "$EMBED_STATE_FILE"
}
state_set_reindex_pending() {
  state_write "$(state_get last_attempt)" "$(state_get failures)" "$1"
}

# --- is the model there? -----------------------------------------------------
MODEL_PATH="$EMBED_MODEL_DIR/$EMBED_HF_FILE"
if [ ! -f "$MODEL_PATH" ]; then
  # Before the backoff is even read: nothing is attempted, so nothing is
  # recorded, and a later run by hand starts with a clean slate.
  if [ "$NO_DOWNLOAD" = "1" ]; then
    log "$EMBED_HF_FILE is not on this box and this run may not fetch it — install it from Settings → AI → AI on this box (Memory search); memory search stays as it is"
    exit 0
  fi
  NOW="$(date +%s)"
  LAST="$(state_get last_attempt)"
  FAILURES="$(state_get failures)"
  if [ "$LAST" -gt 0 ] && [ "$((NOW - LAST))" -lt "$EMBED_RETRY_SECONDS" ]; then
    log "$EMBED_HF_FILE is missing; last download attempt was $((NOW - LAST))s ago, waiting out the retry window"
    exit 0
  fi
  if [ ! -x "$HF_BIN" ]; then
    log "WARN: $HF_BIN is not installed, cannot fetch $EMBED_HF_FILE (non-fatal; lexical FTS remains)"
    exit 0
  fi
  state_write "$NOW" "$FAILURES"
  log "downloading $EMBED_HF_REPO/$EMBED_HF_FILE (local embeddings, no API key needed) — this can take a few minutes"
  mkdir -p "$EMBED_MODEL_DIR" 2>/dev/null || true
  # Disk checked first, a partial file resumed by the CLI, and a file the
  # catalog knows hashed before it is trusted (embed-model-select.sh).
  FETCH_WHY=""
  if declare -F embed_fetch_verified >/dev/null; then
    FETCH_WHY="$(embed_fetch_verified "$HF_BIN" "$EMBED_HF_REPO" "$EMBED_HF_FILE" "$EMBED_MODEL_DIR" "$EMBED_BYTES" "$EMBED_SHA256")" || FETCH_WHY="${FETCH_WHY:-download failed}"
  elif ! "$HF_BIN" download "$EMBED_HF_REPO" "$EMBED_HF_FILE" --local-dir "$EMBED_MODEL_DIR" >/dev/null 2>&1; then
    FETCH_WHY="download failed"
  fi
  if [ -n "$FETCH_WHY" ]; then
    state_write "$NOW" "$((FAILURES + 1))"
    log "WARN: could not download $EMBED_HF_FILE (attempt $((FAILURES + 1)): $FETCH_WHY); semantic memory stays on lexical FTS"
    exit 0
  fi
  state_write "$NOW" 0
  if [ ! -f "$MODEL_PATH" ]; then
    log "WARN: $EMBED_HF_FILE still absent after a successful download; leaving memory search untouched"
    exit 0
  fi
  log "downloaded $EMBED_HF_FILE"
fi

# --- is the embedder reachable through the proxy? ----------------------------
# Through the PROXY, not the server's port: the proxy is what OpenClaw will
# call, a request to it starts the unit, and a 200 here proves the whole path
# (web server up, token accepted, unit started, model loaded). --max-time
# covers a cold 4 s load with room for a slow first start; the outer loop
# covers a web server that is still booting alongside the gateway.
TOKEN="$(cat "$LOCAL_AI_TOKEN_FILE" 2>/dev/null || true)"
if [ "${#TOKEN}" -lt 16 ]; then
  log "no local-AI token at $LOCAL_AI_TOKEN_FILE yet (the web server writes it at first start) — trying again on the next gateway start"
  exit 0
fi
# The bearer reaches curl on its stdin, as a line of curl's own config format,
# never as an argument: every local account can read a running process's
# arguments. Inside the quotes curl turns \\ \" \n \r back into the bytes they
# stand for, so it sends the very header the argument named, and the value is
# left no quote to close early and no line break to start a second option.
TOKEN_CFG=${TOKEN//\\/\\\\}
TOKEN_CFG=${TOKEN_CFG//\"/\\\"}
TOKEN_CFG=${TOKEN_CFG//$'\n'/\\n}
TOKEN_CFG=${TOKEN_CFG//$'\r'/\\r}
embed_ready() {
  printf 'header = "Authorization: Bearer %s"\n' "$TOKEN_CFG" 2>/dev/null | curl -fsS --max-time 200 -K - "$EMBED_PROXY_URL/models" >/dev/null 2>&1
}
# The budget is wall-clock, not a count of naps: one probe can itself hold the
# line for its whole --max-time when the proxy accepts and then stalls, so
# adding up the sleeps let a 120 s promise run for the better part of an hour
# — with the flock held throughout, which kept every later gateway start out.
deadline=$(( $(date +%s) + EMBED_PROXY_WAIT_SECONDS ))
until embed_ready; do
  if [ "$(date +%s)" -ge "$deadline" ]; then
    log "the embedder did not answer through $EMBED_PROXY_URL within ${EMBED_PROXY_WAIT_SECONDS}s — semantic memory stays as it is; trying again on the next gateway start"
    exit 0
  fi
  sleep 5
done

# --- point memory search at it -----------------------------------------------
CURRENT_MODEL="$(read_cfg model)"
CURRENT_BASE="$(read_cfg remote.baseUrl)"
CURRENT_KEY="$(read_cfg remote.apiKey)"
CURRENT_QUERY_TYPE="$(read_cfg queryInputType)"
CURRENT_DOC_TYPE="$(read_cfg documentInputType)"
# Two questions, not one. Anything different means a write; only the fields
# OpenClaw folds into the index identity — provider, model, base URL, the
# input-type labels — mean a reindex. The token is not one of them: it is
# minted by the web server and wiped with a factory reset, so a restored
# config can carry a stale one, and a stale bearer is a 401 OpenClaw never
# retries. Re-writing it here, at every gateway start, is the repair — and a
# full reindex for it would be an hour of GPU time for nothing.
NEEDS_WRITE=0
NEEDS_REINDEX=0
[ "$CURRENT_MODEL" = "$EMBED_MODEL" ] || NEEDS_REINDEX=1
[ "$CURRENT_BASE" = "$EMBED_PROXY_URL" ] || NEEDS_REINDEX=1
[ "$CURRENT_QUERY_TYPE" = "query" ] || NEEDS_REINDEX=1
[ "$CURRENT_DOC_TYPE" = "document" ] || NEEDS_REINDEX=1
[ "$PROVIDER" = "$EMBED_PROVIDER" ] || NEEDS_REINDEX=1
[ "$NEEDS_REINDEX" -eq 0 ] || NEEDS_WRITE=1
[ "$CURRENT_KEY" = "$TOKEN" ] || NEEDS_WRITE=1

# ONE write, never a sequence. The keys used to go in one `config set` each,
# provider last, so a failure midway left the old provider in charge. What it
# could not survive was a KILL midway: the third write (the bearer, under
# `remote`) makes the gateway restart itself, and during an update that
# restart is a `systemctl stop` that ends every process in the unit's cgroup —
# this one included, between the bearer and the input types. The box was then
# on `ollama` pointed at an OpenAI-shaped proxy: a 405 on every embed and an
# index marked dirty (2026-09-04). A single merged write is all-or-nothing, so
# there is no "midway" left to be killed in. `--merge` keeps what the object
# already carries (extraPaths); the value is built by python so the bearer
# reaches the CLI byte-for-byte.
embed_settings_json() {
  python3 - "$EMBED_MODEL" "$EMBED_PROXY_URL" "$TOKEN" "$EMBED_PROVIDER" <<'PY'
import json, sys
model, base_url, token, provider = sys.argv[1:5]
print(json.dumps({
    "model": model,
    "remote": {"baseUrl": base_url, "apiKey": token},
    "queryInputType": "query",
    "documentInputType": "document",
    "provider": provider,
}))
PY
}
# The core's own readiness contract (docs/gateway/health.md, OpenClaw 2026.10.3):
# /startupz answers 200 once startup has settled, 503 until then.
GATEWAY_START_WAIT_S="${CLAWBOX_GATEWAY_START_WAIT_S:-180}"
startupz_code() {
  curl -s -o /dev/null -m 2 -w '%{http_code}' "http://127.0.0.1:${GATEWAY_PORT:-18789}/startupz" 2>/dev/null || true
}
wait_for_gateway_started() {
  local waited=0
  while [ "$waited" -lt "$GATEWAY_START_WAIT_S" ]; do
    [ "$(startupz_code)" = "200" ] && return 0
    sleep 2
    waited=$((waited + 2))
  done
  return 1
}
# Whether the gateway unit is running anything: the gateway itself, or its
# ExecStartPre (the appliance's system unit, or the owner's user unit on an x64
# bridge). The pre-start counts: a CLI write takes seconds, so one started late
# in it is still writing when ExecStart begins. The places looked in are the
# ones gatewayCgroupDirs() in src/lib/gateway-start-guard.ts reads;
# GATEWAY_CGROUP_DIRS replaces them.
gateway_unit_running() {
  local dir pid uid manager
  uid="$(id -u)"
  manager="/sys/fs/cgroup/user.slice/user-$uid.slice/user@$uid.service"
  for dir in ${GATEWAY_CGROUP_DIRS:-/sys/fs/cgroup/system.slice/clawbox-gateway.service $manager/app.slice/openclaw-gateway.service $manager/openclaw-gateway.service}; do
    [ -r "$dir/cgroup.procs" ] || continue
    while read -r pid; do
      [ -n "$pid" ] && [ -d "/proc/$pid" ] && return 0
    done < "$dir/cgroup.procs"
  done
  return 1
}
write_cfg() {
  local payload
  payload="$(embed_settings_json)" || return 1
  [ -n "$payload" ] || return 1
  "$OPENCLAW_RETRY" "$OPENCLAW_BIN" config set "$MEMORY_SEARCH_KEY" "$payload" --strict-json --merge >/dev/null 2>&1
}

if [ "$NEEDS_WRITE" -eq 0 ]; then
  if [ "$(state_get reindex_pending)" != "1" ]; then
    log "memory search already runs on local embeddings ($EMBED_MODEL via llama.cpp) — nothing to do"
    exit 0
  fi
  # Config is right but the reindex it needs never completed, so memory search
  # is still fail-closed. Rolling the config back would only move the box to a
  # provider it has no key for; retrying the reindex is the recoverable half.
  log "memory search is on local embeddings but its reindex never completed — retrying it"
else
  # Recorded BEFORE the write, not after: between switching the backend and
  # recording that a reindex is owed there must be no window where a killed
  # run leaves a configured provider and an index nobody rebuilds. The marker
  # is deliberately kept if the write then fails — a later attempt finishes
  # the job, and a stale marker only costs one extra reindex.
  if [ "$NEEDS_REINDEX" -eq 1 ]; then
    state_set_reindex_pending 1
  fi
  # `queryInputType`/`documentInputType` are what make OpenClaw label each
  # request; the proxy restores the model's query instruction from that label
  # (src/lib/embed-query-instruction.ts). Without them every query would be
  # embedded bare and recall would quietly degrade.
  # A config write inside a gateway's startup admission makes OpenClaw refuse
  # readiness ("migration inputs changed during startup", exit 78) and stay
  # down. Launched by the gateway's own pre-start, this runs WHILE that gateway
  # starts; launched by install.sh, it runs just after one was restarted, or
  # while its unit's pre-start still runs. Either way the write waits for the
  # core's own /startupz to say started; a start that does not finish in time
  # is left alone and tried again later. A gateway unit running nothing at all
  # (an update holding it stopped) writes at once.
  if { [ "${CLAWBOX_AFTER_GATEWAY_START:-0}" = "1" ] \
       || { gateway_unit_running && [ "$(startupz_code)" != "200" ]; }; } \
     && ! wait_for_gateway_started; then
    log "WARN: the gateway did not finish starting within ${GATEWAY_START_WAIT_S}s — the embedding settings are not written under a starting gateway; trying again on the next gateway start"
    exit 0
  fi
  if ! write_cfg; then
    log "WARN: could not write the local embedding settings (non-fatal; provider unchanged, memory search stays as it is)"
    exit 0
  fi
  if ! settings_landed; then
    log "WARN: the settings write did not land in $OPENCLAW_CONFIG — memory search stays as it is; trying again on the next gateway start"
    exit 0
  fi
  log "memory search -> local embeddings ($EMBED_MODEL via llama.cpp at $EMBED_PROXY_URL, no API key needed)"
fi

# --- and reindex, or it stays fail-closed ------------------------------------
# Changing the embedding provider changes the index identity — OpenClaw keeps
# the provider id and the base URL in it — and it treats the old index as
# somebody else's: vector search returns nothing until a full reindex runs.
# Switching the provider without this is how you get a box that looks
# configured and returns nothing.
if [ "$(state_get reindex_pending)" != "1" ]; then
  log "the index is already built for this embedder — no reindex needed"
  exit 0
fi
if "$OPENCLAW_RETRY" "$OPENCLAW_BIN" memory index --force >/dev/null 2>&1; then
  state_set_reindex_pending 0
  log "forced a full memory reindex for the new embedding provider"
else
  log "WARN: forced reindex failed — memory search stays fail-closed until it succeeds; retrying on the next run"
fi
