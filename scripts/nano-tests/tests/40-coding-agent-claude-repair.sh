#!/usr/bin/env bash
# timeout: 900
# covers: src/lib/coding-harness-repair.ts src/app/setup-api/coding-agent/claude-install/*
#
# A box with no `claude` executable installs it again by itself (TASK-3412).
# An old trial image had the claude-ds wrapper but no `claude`, install.sh's
# `ensure_claude_code || true` was never retried, and the Coding Agent just
# failed. Here every `claude` on the PATH the box's runs get is MOVED aside
# (never deleted); the Coding Agent status must then say it is installing the
# coding tool, in plain words, and within a few minutes report `claude`
# installed again, and `claude --version` must answer. Whatever happens, every
# original goes back on the way out unless the repair put a `claude` there.
#
# Needs the real board: Anthropic's installer, the web server's own account
# and the login PATH. Skips, saying why, where `claude` is already missing,
# lives in a folder the clawbox account cannot write, or the installer cannot
# be downloaded from the board.
# shellcheck source=scripts/nano-tests/lib.sh
source "$(dirname "${BASH_SOURCE[0]}")/../lib.sh"

# The runner PATH of src/lib/coding-agent.ts `runnerPath()`, in its order.
# shellcheck disable=SC2016  # expanded on the board
RUNNER_PATH='$HOME/.bun/bin:$HOME/.npm-global/bin:$HOME/.local/bin:/usr/local/bin:/usr/bin:/bin:/snap/bin'
ASIDE_SUFFIX=".nano-ci-hidden-$(printf '%s' "$NANO_RUN_ID" | tr -c 'A-Za-z0-9._-' '-')"

board_api GET /setup-api/coding-agent/status
if [ "$API_STATUS" != 200 ]; then
  not_ok "coding-agent status did not answer: $(api_error)"
  finish
fi
note "before: $(api_json -c '.readiness | {claudeInstalled, wrapperInstalled, claudeRepair}')"
if [ "$(api_json '.readiness.claudeInstalled')" != true ]; then
  skip "claude is already missing on this board (readiness.claudeInstalled is not true): nothing to hide"
  finish
fi

# Every `claude` on the runner PATH, one per line; "ROOT <path>" for one the
# clawbox account cannot move.
# shellcheck disable=SC2016  # expanded on the board
FOUND=$(board '
  IFS=: read -r -a dirs <<< "$(eval echo "$1")"
  for d in "${dirs[@]}"; do
    f="$d/claude"
    [ -e "$f" ] || [ -L "$f" ] || continue
    if [ -w "$d" ]; then echo "$f"; else echo "ROOT $f"; fi
  done
' "$RUNNER_PATH")
note "claude on the runner PATH: $(printf '%s' "$FOUND" | tr '\n' ' ')"
if [ -z "$FOUND" ]; then
  skip "no claude on the runner PATH although the status says it is installed"
  finish
fi
if printf '%s\n' "$FOUND" | grep -q '^ROOT '; then
  skip "a claude on the runner PATH is in a folder the clawbox account cannot write: the test only moves what the box's own account owns"
  finish
fi

# The download, as the box will make it: refused or unreachable means the
# repair cannot work here, which is the lab's network and not this change.
# shellcheck disable=SC2016  # expanded on the board
REACH=$(board '
  f=$(mktemp)
  if ! curl -fsSL --proto "=https" --proto-redir "=https" --connect-timeout 15 --max-time 60 "$1" -o "$f" 2>/dev/null; then
    echo unreachable
  elif [ ! -s "$f" ] || head -c 512 "$f" | grep -qiE "<!doctype|<html|unavailable in region"; then
    echo refused
  else
    echo ok
  fi
  rm -f "$f"
' "https://claude.ai/install.sh")
if [ "$REACH" != ok ]; then
  skip "Anthropic's installer cannot be downloaded from this board ($REACH): the repair cannot run here"
  finish
fi
ok "Anthropic's installer downloads from this board"

# On EVERY exit: an original goes back where the repair did not put a claude.
# Where it did, an aside that is only a symlink (the native installer's
# layout; the version it points to is not touched) is dropped, and any other
# file is moved back over the repaired one — never deleted.
# shellcheck disable=SC2317,SC2329  # run by the EXIT trap
restore_claude() {
  # shellcheck disable=SC2016  # expanded on the board
  board '
    suffix=$1; shift
    for orig in "$@"; do
      aside="$orig$suffix"
      [ -e "$aside" ] || [ -L "$aside" ] || continue
      if [ -e "$orig" ] || [ -L "$orig" ]; then
        if [ -L "$aside" ]; then rm -f -- "$aside"; echo "dropped the link $aside: the repair put $orig back"
        else mv -f -- "$aside" "$orig"; echo "moved the original $orig back over the repaired one"; fi
      else
        mv -- "$aside" "$orig" && echo "put the original $orig back"
      fi
    done
  ' "$ASIDE_SUFFIX" "${HIDDEN[@]}" | while IFS= read -r line; do note "$line"; done
}
mapfile -t HIDDEN < <(printf '%s\n' "$FOUND")
trap restore_claude EXIT

# shellcheck disable=SC2016  # expanded on the board
MOVED=$(board '
  suffix=$1; shift
  for orig in "$@"; do mv -- "$orig" "$orig$suffix" || { echo "FAIL $orig"; continue; }; echo "moved $orig"; done
' "$ASIDE_SUFFIX" "${HIDDEN[@]}")
note "$MOVED"
if printf '%s\n' "$MOVED" | grep -q '^FAIL '; then
  not_ok "could not move claude aside: $MOVED"
  finish
fi
# shellcheck disable=SC2016  # expanded on the board
if [ -n "$(board 'export PATH; PATH=$(eval echo "$1"); hash -r; command -v claude' "$RUNNER_PATH" 2>/dev/null)" ]; then
  not_ok "claude is still found on the runner PATH after moving it aside"
  finish
fi
ok "claude moved aside: the box has none on its runner PATH"

board_api GET /setup-api/coding-agent/status
note "hidden: $(api_json -c '.readiness | {claudeInstalled, claudeRepair, problems}' | head -c 600)"
STATE=$(api_json '.readiness.claudeRepair.state // empty')
if [ "$STATE" = failed ]; then
  # An earlier failure on this board still inside its backoff: the owner's
  # Retry skips the wait.
  note "an earlier attempt failed ($(api_json '.readiness.claudeRepair.reason')); pressing Retry as the owner"
  board_owner_api POST /setup-api/coding-agent/claude-install
  STATE=$(api_json '.readiness.claudeRepair.state // empty')
fi
if [ "$(api_json '.readiness.claudeInstalled')" = true ]; then
  ok "claude was back before the first read could see it missing"
elif [ "$STATE" = installing ]; then
  ok "the status says the box is installing the coding tool (readiness.claudeRepair.state = installing)"
  if api_json '.readiness.problems[]' | grep -q 'Installing the coding tool'; then
    ok "and says so in plain words: $(api_json '.readiness.problems[0]' | head -c 200)"
  else
    not_ok "no 'Installing the coding tool' sentence in problems: $(api_json -c '.readiness.problems' | head -c 300)"
  fi
  if api_json '.readiness.problems[]' | grep -q 'sudo bash install.sh'; then
    not_ok "problems still send the owner to sudo bash install.sh"
  fi
else
  not_ok "the status does not say it is installing claude: $(api_json -c '.readiness | {claudeInstalled, claudeRepair}' | head -c 300)"
  finish
fi

# Up to twelve minutes. The box allows 5 for the download and 10 for the
# installer, but the suite caps a test at 900 s (selftest.sh), and the setup
# above and the restore on exit need the rest: an attempt slower than this is
# reported as a failure although the box would still be within its limits.
deadline=$(( $(date +%s) + 720 ))
started=$(date +%s)
BACK=false
while [ "$(date +%s)" -lt "$deadline" ]; do
  API_MAX_TIME=20 board_api GET /setup-api/coding-agent/status
  if [ "$(api_json '.readiness.claudeInstalled')" = true ]; then BACK=true; break; fi
  STATE=$(api_json '.readiness.claudeRepair.state // empty')
  if [ "$STATE" = failed ]; then
    not_ok "the install failed: $(api_json -c '.readiness.claudeRepair') — $(api_json '.readiness.problems[0]' | head -c 300)"
    finish
  fi
  sleep 10
done
if [ "$BACK" != true ]; then
  not_ok "claude was not installed again within 12 minutes: $(api_json -c '.readiness | {claudeInstalled, claudeRepair}' | head -c 300)"
  finish
fi
ok "the status reports claude installed again after $(( $(date +%s) - started )) s"
if [ -n "$(api_json '.readiness.claudeRepair // empty')" ]; then
  not_ok "claudeRepair is still reported once claude is back: $(api_json -c '.readiness.claudeRepair')"
fi

# shellcheck disable=SC2016  # expanded on the board
VERSION=$(board 'export PATH; PATH=$(eval echo "$1"); claude --version </dev/null 2>&1; echo "rc=$?"' "$RUNNER_PATH")
note "claude --version: $(printf '%s' "$VERSION" | tr '\n' ' ' | head -c 200)"
if printf '%s\n' "$VERSION" | grep -q '^rc=0$'; then
  ok "claude --version answers: $(printf '%s\n' "$VERSION" | head -n1 | head -c 100)"
else
  not_ok "claude --version failed: $(printf '%s' "$VERSION" | tr '\n' ' ' | head -c 300)"
fi

finish
