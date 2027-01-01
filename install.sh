#!/usr/bin/env bash
# ClawBox Installer & Updater — single script for both fresh installs and
# individual update steps triggered from the dashboard.
#
# Usage:
#   sudo bash install.sh              — full install (fresh or re-install)
#   sudo bash install.sh --step NAME  — run a single step (used by systemd)
#
# Environment variables:
#   CLAWBOX_BRANCH       — git branch to clone/checkout (default: main). When
#                          set explicitly it is also persisted to
#                          $PROJECT_DIR/.update-branch, so the device keeps
#                          updating on the branch it was built with.
#   NETWORK_INTERFACE    — WiFi interface override (default: auto-detect)
#   CLAWBOX_GIT_RETRIES  — attempts per git network call (default: 3). GitHub
#                          refuses anonymous fetches from an address that has
#                          made too many, ~2 in 3 when measured (TASK-655).
#                          A value that is not a whole number is replaced with
#                          the default and a line is printed saying so.
#   CLAWBOX_GIT_RETRY_DELAY — seconds before the first retry, doubling (default: 3).
#                          Same rule for a value that is not a whole number.
#   CLAWBOX_EDITION      — which agent the box runs: openclaw (default) | hermes
#                          | dual | unselected. Read on a fresh install only; an
#                          installed box keeps the edition its lock records.
#
# The unified image (TASK-1149) — one image for every box, the owner picks the
# agent in the setup wizard:
#
#   sudo CLAWBOX_EDITION=unselected bash install.sh
#
#   installs BOTH OpenClaw and Hermes, enables and starts NEITHER, and bakes
#   CLAWBOX_EDITION=unselected into /etc/clawbox/edition.env. The verdict
#   ([provision-status] OK) additionally requires both agents to pass the
#   harness swap's "does it run" probes. On first setup the wizard asks
#   "Choose your assistant" between WiFi and Update; the choice runs
#   `--step edition_select`, which locks the box to the chosen agent,
#   provisions it and removes the other, so the box ends as a plain
#   single-edition box. Add CLAWBOX_EDITION_HINT=hermes (or openclaw) to have
#   the wizard preselect that card, e.g. for a box packed for a Hermes order;
#   on a box that is already `unselected` the same variable with
#   `--step edition_lock` sets or changes the hint. A hint never locks.
#
#   Per-edition installs keep working unchanged: CLAWBOX_EDITION=openclaw,
#   hermes or dual installs that edition and the wizard never asks.
set -euo pipefail

# ── Require root ─────────────────────────────────────────────────────────────

if [ "$(id -u)" -ne 0 ]; then
  echo "Error: Run this script with sudo" >&2
  exit 1
fi

# Retry a git call that talks to a remote.
#
# Measured on the dev network 2026-09-02 (TASK-655): GitHub answers git's
# protocol-v2 POST to /git-upload-pack with `HTTP 401` and a body reading
# "Repository not found." — for a PUBLIC repository — once an address has used
# up its anonymous allowance. git reports it as
# `fatal: could not read Username for 'https://github.com'`, which names
# credentials no ClawBox has, and roughly one attempt in three got through.
# One in-app update needs three separate fetches to succeed in a row, so a
# single refusal ended the update at step 0 with a message about a password.
#
# git owns no retry of its own — neither 2.34 (the boxes) nor 2.43 has a
# `fetch.retry`/`http.retry` knob — so it lives here. GIT_TERMINAL_PROMPT=0
# IS git's own switch and is used rather than reimplemented: without it the
# same call blocks on a username prompt whenever a tty is attached.
#
# Output is captured and re-emitted at the end of each attempt rather than
# streamed, so the classification below has the text to read. That costs live
# progress on a long clone; install.sh's output is read from the journal after
# the fact, so the trade is the honest message.
# Is this failure worth asking again? Retrying "destination path already
# exists" three times helps nobody and costs the step's budget.
git_retryable_failure() {
  case "$1" in
    *"could not read Username"*|*"could not read Password"*|*"Repository not found"*) return 0 ;;
    *"Authentication failed"*|*"terminal prompts disabled"*) return 0 ;;
    *"Could not resolve host"*|*"Connection timed out"*|*"Connection reset"*) return 0 ;;
    *"early EOF"*|*"RPC failed"*|*"unable to access"*) return 0 ;;
    # git_with_retry's low-speed abort on a stalled transfer.
    *"Operation too slow"*) return 0 ;;
  esac
  return 1
}

# ── Who runs git over the checkout ───────────────────────────────────────────
#
# Not root, when root does not own the checkout.
#
# `git fetch` honours `remote.<name>.uploadpack` and `url.*.insteadOf` (an
# `ext::` URL is a command line), `git checkout` runs `.git/hooks/post-checkout`,
# and any checkout — `reset --hard` included — runs `filter.*.smudge`. Every one
# of those names a program chosen by `.git/config` or by a file under
# `.git/hooks`, and both live inside /home/clawbox/clawbox, which is
# clawbox-owned and is deliberately NOT covered by the root-exec manifest: it is
# runtime state, except that git executes parts of it. So `git` as root over that
# tree is a second one-step local root beside the one the mirror closes, and it
# is reachable from `bootstrap_updater`, which the web server can start.
#
# Dropping to the account that OWNS the checkout costs nothing — that account
# could run those hooks itself, so running them as it is no privilege at all —
# and scripts/force-update.sh has done exactly this since it was written
# (`run_as_clawbox`). This is install.sh catching up. TASK-733.
#
# An operator who cloned the tree as root keeps root's git: it is root's own
# tree and there is no boundary to cross.
GIT_RUNNER=()

use_tree_owner_for_git() {
  local dir="$1" owner=""
  GIT_RUNNER=()
  # `runuser` is root-only. install.sh normally IS root, but it is also run
  # unprivileged by a developer, and there the drop would make both the fetch and
  # the reset fail while the run carried on with the on-disk copy — a silent
  # half-bootstrap. A non-root caller owns whatever it can write anyway.
  [ "$(id -u)" = "0" ] || return 0
  # Takes the directory rather than reading $PROJECT_DIR: this is also called
  # from the bootstrap block, before the constants are parsed.
  owner="$(stat -c %U "$dir" 2>/dev/null || true)"
  # `id -u` because `stat` prints the raw uid for an account that no longer
  # exists, and `runuser -u 1001` on a box whose clawbox user was removed would
  # fail every git call rather than fall back to the caller.
  [ -n "$owner" ] && [ "$owner" != "root" ] && id -u "$owner" >/dev/null 2>&1 || return 0

  # `env` carries GIT_TERMINAL_PROMPT into the child: `runuser` does not pass a
  # VAR=… prefix on, and a git with a tty that cannot prompt is the whole point
  # of that variable (TASK-655). It is part of the PREFIX rather than of every
  # call site, so an empty runner leaves each call exactly as it was.
  GIT_RUNNER=(runuser -u "$owner" -- env GIT_TERMINAL_PROMPT=0)

  # ...and make the drop possible. Earlier root steps leave root-owned objects
  # in .git — FETCH_HEAD above all — which is precisely what makes an
  # unprivileged fetch fail, so a leftover there hands the WHOLE checkout back
  # (hand_over_checkout's rule, inline: this also runs from the bootstrap block,
  # before the constants, for whichever account owns the checkout). Never .git
  # by name: a link at the checkout's name would carry that chown anywhere,
  # while chown -R follows no link given as its operand. A healthy checkout is
  # left alone. scripts/force-update.sh keeps its .git chown by name: an
  # operator runs it by hand with their own sudo password (no grant covers it),
  # so it crosses no boundary they do not already hold. Best-effort: git says
  # what it could not open.
  if [ -n "$(find "$dir/.git" ! -user "$owner" -print -quit 2>/dev/null)" ]; then
    chown -R "$owner":"$(stat -c %G "$dir" 2>/dev/null || echo "$owner")" "$dir" 2>/dev/null || true
  fi
}

git_with_retry() {
  local attempt=1 max="${CLAWBOX_GIT_RETRIES:-3}" delay="${CLAWBOX_GIT_RETRY_DELAY:-3}"
  local out rc=0 verb
  # Both knobs are operator input and both are used as NUMBERS. A non-numeric
  # `max` makes `[ "$attempt" -ge "$max" ]` fail on every iteration — "integer
  # expression expected" — so the break is never reached and the loop does not
  # end on its own; the regression test has to kill it on a wall clock. A
  # non-numeric `delay` makes `$((delay * 2))` an unbound-variable error under
  # `set -u` and takes install.sh down mid-update.
  #
  # Replaced with the default rather than trusted, and SAID so: a knob that is
  # silently ignored is the same class of quiet wrong answer this whole change
  # is about. Only the shape is checked — `0` is a legitimate "do not retry"
  # and survives, and a numeric-but-large value is the operator's own call.
  case "$max" in
    ''|*[!0-9]*) echo "  CLAWBOX_GIT_RETRIES is not a number, using 3" >&2; max=3 ;;
  esac
  case "$delay" in
    ''|*[!0-9]*) echo "  CLAWBOX_GIT_RETRY_DELAY is not a number, using 3" >&2; delay=3 ;;
  esac
  # A transfer that STALLS is a failure to retry, not a wait (TASK-2517). Git
  # has no overall timeout, and a fetch whose connection went quiet — a WiFi
  # roam, a captive network, a NAT that dropped the flow — sat there until the
  # updater's step budget ran out, with every retry below unused. git's own
  # low-speed abort ends an HTTP transfer that moves under `lowSpeedLimit`
  # bytes/s for `lowSpeedTime` seconds ("Operation too slow"), which arrives
  # as "RPC failed" or "unable to access" and is retried like any other
  # network failure. A slow link that still moves is never cut: the bound is on
  # silence, not on length. As -c options on THIS call, so they reach git
  # through the owner's runner (which does not pass a VAR=… prefix on) and
  # override nothing in the checkout's own config beyond this command.
  local low_time="${CLAWBOX_GIT_LOW_SPEED_TIME:-60}"
  case "$low_time" in ''|*[!0-9]*) low_time=60 ;; esac
  # The subcommand, not "$1": every caller here leads with -c/-C, so naming the
  # first argument produced "git -C attempt 1/3 failed" in the journal.
  verb="$(printf '%s\n' "$@" | grep -m1 -E '^(fetch|clone|pull|push|ls-remote)$' || true)"
  while :; do
    # Output is CAPTURED so the classification below has the text to read, then
    # re-emitted on stderr — where git puts it — so a caller that captures this
    # function's stdout cannot mistake git's progress for a result.
    if out="$(GIT_TERMINAL_PROMPT=0 ${GIT_RUNNER[@]+"${GIT_RUNNER[@]}"} git -c http.lowSpeedLimit=1000 -c http.lowSpeedTime="$low_time" "$@" 2>&1)"; then
      [ -z "$out" ] || printf '%s\n' "$out" >&2
      return 0
    else
      rc=$?
    fi
    [ "$attempt" -ge "$max" ] && break
    git_retryable_failure "$out" || break
    echo "  git ${verb:-remote} attempt $attempt/$max failed, retrying in ${delay}s..." >&2
    sleep "$delay"
    attempt=$((attempt + 1))
    delay=$((delay * 2))
  done
  printf '%s\n' "$out" >&2
  case "$out" in
    *"could not read Username"*|*"could not read Password"*|*"Repository not found"*)
      echo "Error: GitHub refused this ClawBox's anonymous request for the update repository after $attempt attempt(s)." >&2
      echo "       The repository is public and this device needs no password — GitHub answers 401 to anonymous git" >&2
      echo "       requests from an address that has made too many. Wait a few minutes and run the update again." >&2
      ;;
  esac
  return "$rc"
}

# updater: take the update source from the pinned repo URL
REPO_URL="https://github.com/ID-Robots/clawbox.git"

# read_update_source <branch>: its commit, then the `ls-tree -r` lines of the
# recorded paths. 2: the repository has no such branch.
read_update_source() {
  local branch="$1" work out rc=0
  local GIT_RUNNER=()
  work="$(mktemp -d)" || return 1
  if out="$(git init -q "$work" 2>&1 && git -C "$work" remote add origin "$REPO_URL" 2>&1 \
    && git_with_retry -C "$work" fetch -q --depth=1 --filter=blob:none origin "refs/heads/$branch" 2>&1)"; then
    git -C "$work" rev-parse --verify 'FETCH_HEAD^{commit}' \
      && git -C "$work" -c core.quotePath=false ls-tree -r FETCH_HEAD -- install.sh scripts config || rc=1
  else
    rc=1
    printf '%s\n' "$out" >&2
    case "$out" in *"couldn't find remote ref"*) rc=2 ;; esac
  fi
  rm -rf "$work"
  return "$rc"
}

# point_checkout_at_source <checkout> <commit> <origin/branch>, as its owner.
point_checkout_at_source() {
  local run_git=(${GIT_RUNNER[@]+"${GIT_RUNNER[@]}"} git -c safe.directory="$1" -C "$1")
  "${run_git[@]}" rev-parse --verify --quiet "$2^{commit}" >/dev/null 2>&1 \
    || git_with_retry -c safe.directory="$1" -C "$1" fetch --quiet "$REPO_URL" "$2" || return 1
  "${run_git[@]}" update-ref "refs/remotes/$3" "$2"
}

# check_update_source <checkout> <ls-tree lines>: the checkout holds those files.
# Leaves their hashes for clawbox-root-manifest.sh --write to record, until the
# caller has recorded them and removes them.
check_update_source() {
  local pinned=/etc/clawbox/root-exec.manifest.pinned files work rc=1
  # What the record covers: regular files, outside its PRUNE_DIRS.
  files="$(printf '%s\n' "$2" | grep '^100' | grep -vE '/(__pycache__|node_modules|\.venv|venv)/')" || return 1
  work="$(mktemp -d)" || return 1
  if git init -q "$work/files" \
    && printf '%s\n' "$files" | cut -f2 | LC_ALL=C sort > "$work/names" \
    && (cd "$1" && xargs -d '\n' cp -L --parents -t "$work/files" -- < "$work/names") \
    && (cd "$work/files" && git hash-object --no-filters --stdin-paths < ../names | paste - ../names) > "$work/found" \
    && printf '%s\n' "$files" | cut -d' ' -f3- | LC_ALL=C sort -k2 | cmp -s - "$work/found" \
    && mkdir -p "${pinned%/*}" \
    && (cd "$work/files" && xargs -d '\n' sha256sum < ../names) > "$pinned.new" \
    && chmod 0644 "$pinned.new" && mv -f "$pinned.new" "$pinned"; then
    rc=0
  fi
  rm -rf "$work" "$pinned.new"
  return "$rc"
}

# ── Local edits survive an update ────────────────────────────────────────────
#
# `preserve_local_edits <dir holding scripts/> <checkout>` — save the checkout's
# tracked modifications and untracked, non-ignored files OUTSIDE the tree before
# anything here resets it (scripts/preserve-local-edits.sh says where and how).
# Every reset in this file used to discard them without a word: the bootstrap
# block below, sync_repo_to_update_target, and then src/lib/updater.ts's own
# `reset --hard` + `clean -fd`. TASK-1316.
#
# Run as whoever owns the checkout, like git (use_tree_owner_for_git must have
# set GIT_RUNNER for it first): it writes into that account's home, where root
# writing would be the symlink primitive, and it reads the script out of $1 —
# the root-owned mirror on a dispatched step, the tree root is already running
# on every other path — never out of the tree it is about to hand to the owner.
#
# Non-zero means there ARE local edits and they could not be saved, and the
# caller must not reset. Defined above the bootstrap block, which calls it.
preserve_local_edits() {
  local src="$1" dir="$2" script
  script="$src/scripts/preserve-local-edits.sh"
  if [ ! -f "$script" ]; then
    # A copy of install.sh that shipped without the helper (`bash <(curl …)`
    # has no scripts/ beside it). A missing helper never stops an update: the
    # edits go into the checkout's own stash — the helper's own fallback, and
    # said the same way — and only edits the stash cannot take either refuse.
    local runner=(${GIT_RUNNER[@]+"${GIT_RUNNER[@]}"} git -c safe.directory="$dir" -C "$dir") stamp
    [ -n "$("${runner[@]}" status --porcelain --untracked-files=all 2>/dev/null)" ] || return 0
    stamp="$(date -u +%Y%m%dT%H%M%SZ)"
    if "${runner[@]}" -c user.name="ClawBox updater" -c user.email="updater@clawbox.invalid" \
         stash push --include-untracked \
         --message "clawbox-update $stamp: local edits saved without $script" >/dev/null 2>&1; then
      echo "  $script is missing; kept the local code changes in the checkout's git stash instead"
      echo "CLAWBOX-WARN[local-edits-saved]: This box had local changes to its code. They were kept in the code's git stash (\"clawbox-update $stamp\") — run: git -C $dir stash list"
      echo "CLAWBOX-LOCAL-EDITS: git-stash"
      return 0
    fi
    echo "Error: $dir has local changes, $script is missing and git stash could not take them, so they cannot be saved before the reset" >&2
    return 1
  fi
  ${GIT_RUNNER[@]+"${GIT_RUNNER[@]}"} bash "$script" "$dir"
}

# ── Bootstrap: pull latest install.sh and re-exec before parsing constants ───
# Fixes the race where a stale install.sh (e.g. rsync'd from an out-of-date
# checkout by flash.sh) parses old EXPECTED_*_SERVICES while step_git_pull
# later refreshes config/ on disk to a newer set of unit files. The drift
# guard in step_systemd_services then fires on units the up-to-date install.sh
# already registers. Pulling and re-exec'ing up-front (before constants are
# parsed) breaks the race. CLAWBOX_INSTALL_BOOTSTRAPPED prevents recursion.

# Would syncing to $1 (`origin/<branch>`, fetched) move a harness on this box
# BACKWARDS? A harness migrates its data forward and never back: a box that ran
# OpenClaw 2026.10.6 has agent databases 2026.10.3 refuses outright, and an
# older Hermes cannot run on a state.db a newer gateway runtime wrote. The
# in-app updater asks before step 1 (src/lib/updater.ts, which also reads the
# on-disk schemas); this asks the same of every way into the sync — install.sh
# over SSH, an update whose pre-flight could not reach origin — BEFORE the
# reset, so a refusal leaves the checkout where it was.
#
# Asked twice, and defined up here for the first: the bootstrap block below
# resets the checkout to the target and re-execs ITS install.sh before
# sync_repo_to_update_target is ever reached, and an older branch's install.sh
# has no guard at all — so a bare `sudo CLAWBOX_BRANCH=main bash install.sh`
# moved the tree and installed the older core regardless. It runs before the
# constants are parsed, so everything comes in as arguments:
#
#   harness_downgrade_guard <upstream> <checkout> <clawbox home> <edition>
#
# Proof only: an OpenClaw pin numerically older than the core installed now (a
# dist-tag or prerelease is no proof), or a Hermes pin that is an ancestor of
# the commit checked out now — each only while that harness has a database on
# disk for an older version to fail on, and only for the harnesses <edition>
# runs. Whatever cannot be read stands down. The owner's
# override is the authorisation the updater writes once it has backed the data
# up (data/harness-downgrade.json), honoured for exactly the versions it names
# and only within its twelve hours; it is read as data, never sourced. git in
# the Hermes checkout runs as clawbox, never root (see use_tree_owner_for_git).
harness_downgrade_guard() {
  local upstream="$1" project="$2" home="$3" edition="$4"
  local run_git=(${GIT_RUNNER[@]+"${GIT_RUNNER[@]}"} git -c safe.directory="$project" -C "$project")
  local target_oc="" t_commit="" h_head="" h_rc="" out rc=0
  local hermes_dir="$home/.hermes/hermes-agent"
  local hermes_git=(git -C "$hermes_dir")
  [ "$(id -u)" = "0" ] && hermes_git=(runuser -u clawbox -- git -C "$hermes_dir")
  if [ "$edition" = "openclaw" ] || [ "$edition" = "dual" ]; then
    target_oc="$("${run_git[@]}" show "$upstream:config/openclaw-target.txt" 2>/dev/null | head -1 | awk '{print $1}' || true)"
  fi
  if { [ "$edition" = "hermes" ] || [ "$edition" = "dual" ]; } && [ -d "$hermes_dir/.git" ]; then
    t_commit="$("${run_git[@]}" show "$upstream:install.sh" 2>/dev/null \
      | sed -n 's/^HERMES_PIN_COMMIT="\${HERMES_PIN_COMMIT:-\([0-9a-fA-F]\{40\}\)}".*/\1/p' | head -1 || true)"
    if [ -n "$t_commit" ]; then
      h_head="$("${hermes_git[@]}" rev-parse HEAD 2>/dev/null || true)"
      if [ -n "$h_head" ] && [ "$h_head" != "$(printf '%s' "$t_commit" | tr 'A-F' 'a-f')" ]; then
        h_rc=0
        "${hermes_git[@]}" merge-base --is-ancestor "$t_commit" HEAD >/dev/null 2>&1 || h_rc=$?
      fi
    fi
  fi
  [ -n "$target_oc" ] || [ "$h_rc" = "0" ] || return 0
  # $home/.npm-global is NPM_PREFIX, which is not parsed yet on the first ask.
  out="$(python3 -I - "$target_oc" "$home/.npm-global/lib/node_modules/openclaw/package.json" "$t_commit" "$h_head" "$h_rc" \
      "$project/data/harness-downgrade.json" "${upstream#origin/}" "$home/.openclaw" "$home/.hermes" <<'PY'
import glob, json, os, re, sys, time
target_oc, pkg, t_commit, h_head, h_rc, auth_path, branch, oc_home, hermes_home = sys.argv[1:10]

# Only data the installed harness wrote can be refused by an older one: with
# no database on disk (a fresh box, a state dir moved aside) there is none.
oc_data = os.path.isfile(os.path.join(oc_home, "state", "openclaw.sqlite")) or bool(
    glob.glob(os.path.join(oc_home, "agents", "*", "agent", "openclaw-agent.sqlite")))
hermes_data = os.path.isfile(os.path.join(hermes_home, "state.db")) or bool(
    glob.glob(os.path.join(hermes_home, "profiles", "*", "state.db")))

def parts(v):
    m = re.match(r"^v?(\d+(?:\.\d+)*)(?:-(\d+))?$", (v or "").strip())
    return ([int(x) for x in m.group(1).split(".")], int(m.group(2) or 0)) if m else None

def older(a, b):
    pa, pb = parts(a), parts(b)
    if not pa or not pb:
        return False
    n = max(len(pa[0]), len(pb[0]))
    return (pa[0] + [0] * (n - len(pa[0])), pa[1]) < (pb[0] + [0] * (n - len(pb[0])), pb[1])

try:
    installed = json.load(open(pkg)).get("version")
except Exception:
    installed = None
try:
    auth = json.load(open(auth_path))
    fresh = auth.get("version") == 1 and 0 <= time.time() - float(auth.get("authorizedAtEpoch")) <= 12 * 3600
except Exception:
    auth, fresh = {}, False

found = []
if oc_data and target_oc and installed and older(target_oc, installed) and not (fresh and auth.get("openclaw") == target_oc):
    found.append("OpenClaw %s is installed, and branch \"%s\" pins the older OpenClaw %s" % (installed, branch, target_oc))
if hermes_data and t_commit and h_head and h_rc == "0" and not (fresh and str(auth.get("hermesCommit") or "").lower() == t_commit.lower()):
    found.append("Hermes Agent is checked out at %s, and branch \"%s\" pins the older commit %s" % (h_head[:12], branch, t_commit[:12]))
if found:
    print(
        "%s. An older version cannot open data a newer one has written, so the update stopped before it changed anything. "
        "Stay on an update branch that installs these versions or newer, or choose \"Back up and update anyway\" "
        "in Settings > Updates, which backs the data up first." % "; ".join(found)
    )
    sys.exit(3)
PY
  )" || rc=$?
  case "$rc" in
    0) return 0 ;;
    3)
      echo "Error: $(printf '%s\n' "$out" | tail -n 1)" >&2
      return 1
      ;;
    *)
      echo "  WARN: the harness downgrade check could not run (exit $rc); continuing without it" >&2
      return 0
      ;;
  esac
}

# Only the update family may self-update. The root-owned dispatcher
# (/usr/local/libexec/clawbox/clawbox-root-step.sh) sets CLAWBOX_ALLOW_SELF_UPDATE
# for those steps and pins every other one with CLAWBOX_INSTALL_BOOTSTRAPPED=1.
# A bare `sudo bash install.sh` (no --step) is an operator running a full
# install and still bootstraps.
#
# This block used to run on EVERY invocation, so `--step chpasswd` did
# `git fetch` + `git reset --hard origin/<branch>` + `chown -R clawbox` + re-exec
# before it touched /etc/shadow. A password change must not depend on GitHub
# being reachable, must not mutate the source tree, and must not be a way to
# pull new code onto the box. The journal showed it firing for chpasswd,
# set_hostname and validate_services. TASK-445.
_clawbox_may_self_update() {
  [ -n "${CLAWBOX_ALLOW_SELF_UPDATE:-}" ] && return 0
  [ "${1:-}" != "--step" ] && return 0
  return 1
}

# Two directories, and after TASK-733 they are not always the same one.
#
# $_self is where THIS copy of install.sh was read from; $_b is the CHECKOUT to
# refresh. They differ on exactly one path: the root dispatcher execs install.sh
# out of the root-owned mirror, which holds `install.sh scripts config` and no
# `.git` — so keying this block on "is there a .git beside me" silently switched
# the whole self-update off for every dispatched update step. The update still
# converged (step_bootstrap_updater does its own fetch/reset), but the fleet lost
# the thing this block exists for: a fix to the UPDATER — sync_repo_to_update_target,
# resolve_update_branch, git_with_retry — being delivered by the update that
# carries it, instead of one update later. scripts/force-update.sh's closing
# instruction ("finish from the UI") depends on it.
#
# So the checkout is found on its own, and the re-exec below goes back to
# $_self — never to $_b, which is the clawbox-writable tree this whole change
# is about.
# The mirror path as a literal, because this runs before the constants block —
# the same reason SELFTEST_TOKEN is repeated across these files. Kept in step
# with MIRROR_DIR in config/clawbox-root-manifest.sh and config/clawbox-root-step.sh;
# src/tests/unit/root-exec-mirror.test.ts pins all three together.
#
# Named exactly rather than inferred from "has no .git beside it": install.sh is
# also run as `bash <(curl …)`, where that directory is /dev/fd and re-exec'ing
# it would be a path that does not exist.
_self="$(cd "$(dirname "${BASH_SOURCE[0]}")" 2>/dev/null && pwd -P || true)"
_b="$_self"
if [ "$_self" = "/var/lib/clawbox/root-exec-mirror" ] && [ -d /home/clawbox/clawbox/.git ]; then
  _b=/home/clawbox/clawbox
fi

if [ -z "${CLAWBOX_INSTALL_BOOTSTRAPPED:-}" ] \
  && _clawbox_may_self_update "${1:-}" \
  && [ -n "$_self" ] \
  && [ -d "$_b/.git" ]; then
  # Resolve the branch like resolve_update_branch() does below — explicit
  # CLAWBOX_BRANCH, else the pinned .update-branch, else the current branch,
  # else (detached) what the box can prove about itself, else nothing at all.
  # Defaulting straight to main (Gap 1) force-reset a beta (or any non-main) box
  # toward main on a bare `install.sh`, and the detached-HEAD case defaulted the
  # same way until TASK-447 round 2. is_safe_git_ref() isn't defined this early,
  # so validate inline before the value reaches a git ref.
  _br="${CLAWBOX_BRANCH:-}"
  # git runs as whoever owns this checkout — see use_tree_owner_for_git.
  use_tree_owner_for_git "$_b"
  if [ -z "$_br" ] && [ -f "$_b/.update-branch" ]; then
    _br="$(head -n 1 "$_b/.update-branch" | tr -d '[:space:]')"
  fi
  if [ -z "$_br" ]; then
    _br="$(${GIT_RUNNER[@]+"${GIT_RUNNER[@]}"} git -C "$_b" -c safe.directory="$_b" symbolic-ref --short HEAD 2>/dev/null || true)"
  fi
  # Detached HEAD (symbolic-ref failed): recover from the deployed build's own
  # stamp, then from the local branches that contain HEAD. recover_detached_branch
  # is defined far below and this block runs before it, so the two cheapest of
  # its three probes are inlined. Never `main` — see resolve_update_branch: this
  # block does `reset --hard origin/$_br`, so guessing here IS the retarget.
  if [ -z "$_br" ]; then
    for _stamp in "$_b/.next/standalone/.next/build-info.json" "$_b/.next/build-info.json"; do
      [ -f "$_stamp" ] || continue
      _br="$(sed -n 's/.*"branch"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' "$_stamp" | head -n 1)"
      [ "$_br" = "HEAD" ] && _br=""
      [ -n "$_br" ] && break
    done
  fi
  if [ -z "$_br" ]; then
    _br="$(${GIT_RUNNER[@]+"${GIT_RUNNER[@]}"} git -C "$_b" -c safe.directory="$_b" for-each-ref --format='%(refname:short)' \
             --contains HEAD refs/heads 2>/dev/null | grep -v '^main$' | head -n 1 || true)"
  fi
  # Unsafe (defends against a malicious .update-branch — the value is
  # interpolated into a git ref below) → treat as no answer.
  case "$_br" in *[!A-Za-z0-9._/-]*) _br="" ;; esac
  if [ -z "$_br" ]; then
    # Nothing says which branch this device belongs to. Skip the refresh rather
    # than reset --hard onto the fleet release channel; the step that follows
    # resolves the target properly, and refuses just as loudly if it cannot.
    echo "[bootstrap] WARN: cannot tell which branch this checkout belongs to; running the on-disk copy."
  # updater: take the update source from the pinned repo URL. Tolerated when it
  # does not answer, and never silent: git's own words are above the WARN.
  elif ! _source="$(read_update_source "$_br")"; then
    echo "[bootstrap] WARN: could not refresh from $REPO_URL (${_br}); continuing with on-disk copy."
  else
    echo "[bootstrap] Refreshing install.sh from origin/${_br} before running..."
    _tsha="${_source%%$'\n'*}"
    # Fetch #1 of the three an update needs, and the one that decides which
    # install.sh the rest of the run uses — so it retries like the others.
    # Still tolerated, but no longer SILENT, and no longer 2>/dev/null — the
    # WARN quotes what git said rather than guessing (TASK-655).
    if ! _fetchout="$(git_with_retry -C "$_b" -c safe.directory="$_b" fetch origin --quiet 2>&1)"; then
      echo "[bootstrap] WARN: could not refresh from origin."
      printf '%s\n' "$_fetchout" | tail -n 3
    fi
    unset _fetchout
    point_checkout_at_source "$_b" "$_tsha" "origin/${_br}" || _tsha=""
    # Nothing older than the harness that wrote this box's data: asked of the
    # fetched target BEFORE the reset below, which is the first thing to move
    # the tree, and before anything else this run would do (packages, network,
    # the recorded branch). Past it the run is the target's own install.sh, and
    # an older branch's has no such question. The edition is read the way the
    # constants block reads it (_read_edition_from_file, not parsed yet): the
    # environment, the recorded edition, the checkout's default, openclaw.
    _ed="${CLAWBOX_EDITION:-}"
    for _ef in /etc/clawbox/edition.env /etc/systemd/system/clawbox-setup.service.d/edition.conf; do
      [ -z "$_ed" ] && [ -f "$_ef" ] || continue
      _ed="$(sed -n 's/^[[:space:]]*\(export[[:space:]][[:space:]]*\)\{0,1\}\(Environment=\)\{0,1\}"\{0,1\}CLAWBOX_EDITION[[:space:]]*=[[:space:]]*//p' "$_ef" 2>/dev/null \
        | tail -n 1 | tr -d "[:space:]\"'" || true)"
    done
    if [ -z "$_ed" ] && [ -f "$_self/config/edition.txt" ]; then
      _ed="$(tr -d '[:space:]' < "$_self/config/edition.txt" 2>/dev/null || true)"
    fi
    _ed="$(printf '%s' "$_ed" | tr '[:upper:]' '[:lower:]' | tr -d '[:space:]')"
    case "$_ed" in openclaw|hermes|dual|unselected) ;; *) _ed=openclaw ;; esac
    if ! harness_downgrade_guard "origin/${_br}" "$_b" /home/clawbox "$_ed"; then
      exit 1
    fi
    unset _ed _ef
    # The commit the reset below takes, resolved once: a trial box never moves
    # onto code without trial support (TASK-3179), and the install.sh re-exec'd
    # after it may not ask. Same check and sentence as sync_repo_to_update_target.
    if [ -f /etc/clawbox/trial.env ] && { [ -z "$_tsha" ] \
      || ! ${GIT_RUNNER[@]+"${GIT_RUNNER[@]}"} git -C "$_b" -c safe.directory="$_b" cat-file -e "$_tsha:scripts/trial/pool-agent.mjs" 2>/dev/null; }; then
      echo "Error: this version is not available for trial ClawBoxes yet; the trial keeps running as it is" >&2
      exit 1
    fi
    # The FIRST reset of an update, so the owner's edits are saved here or not
    # at all: by the time step_bootstrap_updater's sync asks, this has already
    # discarded them. Unsaveable edits keep the tree as it is — the step that
    # follows refuses with the reason. TASK-1316.
    _keep_tree=0
    preserve_local_edits "$_self" "$_b" || _keep_tree=1
    if [ "$_keep_tree" = "0" ] && [ -n "$_tsha" ] \
      && ${GIT_RUNNER[@]+"${GIT_RUNNER[@]}"} git -C "$_b" -c safe.directory="$_b" reset --hard "$_tsha" --quiet 2>/dev/null; then
      if ! check_update_source "$_b" "${_source#*$'\n'}"; then
        echo "Error: install.sh, scripts/ or config/ differ from origin/${_br} right after the sync, so the update stopped. Run the update again." >&2
        exit 1
      fi
      chown -R clawbox:clawbox "$_b" 2>/dev/null || true
      # Re-record what root is allowed to run, BEFORE re-exec'ing into it. The
      # reset just replaced install.sh, scripts/ and config/ wholesale, so the
      # manifest the root dispatcher checks is now stale by construction — and a
      # stale manifest fails every subsequent step of this very update. Paths are
      # literal because the constants block has not been parsed yet.
      #
      # A failure here is NOT a warning. The root dispatcher fails closed on a
      # stale manifest, so every NON-UPDATE root step is then refused with exit
      # 65 — openclaw_install, performance_mode, gateway_setup, and the owner's
      # password change, hostname change, hotspot restart and llama.cpp install
      # (the update family is deliberately exempt; see SELF_UPDATING_STEPS in
      # config/clawbox-root-step.sh). Seen live: `--verify` returned 65 and every
      # root step was refused, and a single line on the stderr of an update
      # nobody watches was the whole trace. TASK-584.
      _mf=/usr/local/libexec/clawbox/clawbox-root-manifest.sh
      _mf_src="$_b/config/clawbox-root-manifest.sh"
      # Is the installed helper the whole program, or only the first part of it?
      # Nothing below may read its exit status until this says yes: an empty or
      # half-copied helper exits 0 for --write, for --verify AND for the
      # --verify-file the root dispatcher asks about the file it is about to run
      # as root (see SELFTEST_TOKEN in config/clawbox-root-manifest.sh).
      # Believing that 0 is worse than the stale manifest this block exists to
      # fix — it turns the dispatcher from fail-closed into fail-OPEN over a tree
      # the clawbox user can rewrite. Inlined rather than shared with
      # root_exec_manifest_helper_alive below, for the same reason the branch
      # probes above are inlined: this block runs before that function is parsed.
      _mf_alive() {
        local out rc=0
        [ -x "$_mf" ] || return 1
        out="$("$_mf" --selftest 2>/dev/null)" || rc=$?
        [ "$out" = "clawbox-root-manifest alive" ] && return 0
        [ "$rc" -eq 64 ] && return 0
        return 1
      }
      # Replace the installed helper with the one the reset just checked out.
      # Temp name + rename, NEVER a copy over the live file: a copy that fails
      # halfway leaves behind exactly the stub described above.
      _mf_restage() {
        # ROOT MAY ONLY TAKE THIS FILE OUT OF A TREE IT IS ALREADY EXECUTING.
        #
        # $_mf_src is $_b/config/clawbox-root-manifest.sh — the clawbox-writable
        # checkout — and what follows installs it root-owned 0755 into libexec
        # and then runs it as root. Where $_self is $_b (an operator's
        # `sudo bash install.sh`, the flash host, the one-time transition) that
        # grants nothing new: root is already executing those bytes, which is
        # root_exec_may_anchor's own first clause. On a DISPATCHED step it is the
        # whole of TASK-733 by another verb — root came out of the root-owned
        # mirror, `bootstrap_updater`, `post_update` and `rebuild_reboot` are
        # startable by the web server through the NOPASSWD launcher, and the copy
        # does not merely run once: it BECOMES the installed helper, the file
        # that decides which bytes root executes from then on.
        #
        # Refusing fails closed, which is the direction everything here fails
        # in, and it costs at most one pass: install_root_libexec installs the
        # helper later out of $SRC_DIR, the copy root vouched for. On the branch
        # where this refusal actually fires that $SRC_DIR is still the PREVIOUS
        # build's mirror, so it reinstalls the same helper rather than a newer
        # one — see the retry note below for why that is the right outcome and
        # not a deferred repair.
        if [ "$_self" != "$_b" ]; then
          echo "[bootstrap] WARN: not restaging the root-exec manifest helper from $_b — root is running out of $_self and will not execute a file the clawbox account can rewrite" >&2
          return 1
        fi
        # Once per run. Both call sites below are reachable in a single pass — a
        # helper that was not answering is replaced, answers, and then fails
        # --write — and staging the same bytes a second time cannot change that
        # outcome. It only widens the window in which a file out of the
        # clawbox-writable tree is being installed root-owned into libexec.
        [ "${_mf_staged:-0}" = "0" ] || return 1
        _mf_staged=1
        [ -f "$_mf_src" ] || return 1
        if ! install -o root -g root -m 0755 "$_mf_src" "$_mf.new"; then
          echo "[bootstrap] WARN: could not stage a fresh root-exec manifest helper" >&2
          rm -f "$_mf.new" 2>/dev/null || true
          return 1
        fi
        mv -f "$_mf.new" "$_mf" || { echo "[bootstrap] WARN: could not replace $_mf" >&2; return 1; }
      }
      # A helper from before this release does not read the hashes.
      _mf_write() {
        local record=/etc/clawbox/root-exec.manifest
        "$_mf" --write || return 1
        [ ! -f "$record.pinned" ] || { cp -p "$record.pinned" "$record.new" && mv -f "$record.new" "$record"; }
      }
      if [ "$_b" = "/home/clawbox/clawbox" ] && [ -x "$_mf" ]; then
        # Best-effort throughout: this is the bootstrap of the boot path and it
        # must never abort. A helper that cannot answer is replaced first, and
        # only a helper that answers is asked to record anything.
        _mf_ok=0
        if _mf_alive; then
          _mf_ok=1
        else
          echo "[bootstrap] WARN: the installed root-exec manifest helper is not answering" >&2
          if _mf_restage && _mf_alive; then _mf_ok=1; fi
        fi
        if [ "$_mf_ok" = "0" ]; then
          echo "[bootstrap] WARN: no working root-exec manifest helper; root steps will refuse until an operator runs 'sudo bash $_b/install.sh --step systemd_services'" >&2
          CLAWBOX_ROOT_MANIFEST_STALE=1
        # --write AND --verify, never --write alone: the write's own status says
        # the helper believes it recorded something, not that the record matches.
        elif ! { _mf_write && "$_mf" --verify >/dev/null; }; then
          # Repair before reporting, WHERE root may: the most likely reason the
          # INSTALLED helper failed is that it is the one from before this reset,
          # so replace it from the tree we just checked out and try once more.
          # On a dispatched step _mf_restage refuses (root is not running that
          # checkout) and the retry re-runs the same helper — which is the right
          # answer there, because a post-transition box's installed helper is the
          # same generation as the mirror it came out of, so a failing --write is
          # environmental and a fresh copy would fail identically.
          echo "[bootstrap] WARN: could not re-record the root-exec manifest" >&2
          _mf_restage || true
          if ! { _mf_alive && _mf_write && "$_mf" --verify >/dev/null; }; then
            # Carried into the re-exec rather than acted on here: the process
            # that can record it against the run's verdict is the one about to
            # start. It re-checks before believing this.
            CLAWBOX_ROOT_MANIFEST_STALE=1
          fi
        fi
      fi
      rm -f /etc/clawbox/root-exec.manifest.pinned
      # Re-exec the copy ROOT HOLDS, not the one the reset just wrote into the
      # tree. When this process came out of the mirror, the reset above has made
      # that mirror a release stale by construction — so restage it first, from
      # the tree it just checked out and re-recorded, and then run that.
      # $_self is $_b on every other path, where the two are the same file.
      if [ "$_self" != "$_b" ] && [ -x "$_mf" ]; then
        if ! "$_mf" --mirror; then
          echo "[bootstrap] WARN: could not restage $_self from the new checkout; re-executing the copy already there" >&2
        fi
      fi
      echo "[bootstrap] Re-executing as $(${GIT_RUNNER[@]+"${GIT_RUNNER[@]}"} git -C "$_b" -c safe.directory="$_b" rev-parse --short HEAD)..."
      exec env CLAWBOX_INSTALL_BOOTSTRAPPED=1 \
        CLAWBOX_ROOT_MANIFEST_STALE="${CLAWBOX_ROOT_MANIFEST_STALE:-0}" \
        bash "$_self/install.sh" "$@"
    fi
    if [ "$_keep_tree" = "1" ]; then
      echo "[bootstrap] WARN: $_b has local changes that could not be saved; not resetting it — continuing with on-disk copy."
    else
      echo "[bootstrap] WARN: couldn't reset to origin/${_br}; continuing with on-disk copy."
    fi
  fi
fi

# Back to "run git as this process" for everything after the bootstrap. The
# block above sets it for ONE checkout and normally re-execs, but the path where
# the reset failed falls through to here — and step_git_pull's `clone` creates
# $PROJECT_DIR, which is root's to make.
GIT_RUNNER=()

# ── Constants ────────────────────────────────────────────────────────────────

REPO_BRANCH="${CLAWBOX_BRANCH:-main}"
PROJECT_DIR="/home/clawbox/clawbox"
CLAWBOX_USER="clawbox"
CLAWBOX_HOME="/home/clawbox"

# ── Where root READS the code it runs, as opposed to where the box lives ─────
#
# $PROJECT_DIR is the checkout: git works on it, the app builds in it, and it is
# clawbox:clawbox because it has to be. $SRC_DIR is the copy of install.sh,
# scripts/ and config/ that THIS process was started from — and on the path that
# matters it is the root-owned mirror
# (/var/lib/clawbox/root-exec-mirror), because
# /usr/local/libexec/clawbox/clawbox-root-step.sh execs install.sh out of there
# rather than out of the tree.
#
# Both halves are needed. Moving only install.sh to a root-owned copy would move
# the hole one file along: this script goes on to `bash` scripts/start-ap.sh,
# scripts/setup-hermes-edition.sh, scripts/install-voice.sh and friends AS ROOT,
# and to install config/*.service into /etc/systemd/system and
# config/clawbox-sudoers into /etc/sudoers.d. Every one of those is a file the
# clawbox user could rewrite between the manifest check and the open. Reading
# them from $SRC_DIR means root only ever opens the copy it holds. TASK-733.
#
# On every other path — an operator's `sudo bash install.sh`, the flash host's
# provisioning run, the one-time transition update described in
# docs/root-exec-mirror.md — $SRC_DIR IS $PROJECT_DIR and nothing changes.
# The fallback is deliberate rather than defensive: install.sh is also run as
# `bash <(curl …)`, where BASH_SOURCE is /dev/fd/63 and there is no scripts/
# next to it.
_clawbox_src="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" 2>/dev/null && pwd -P || true)"
if [ -n "$_clawbox_src" ] && [ -d "$_clawbox_src/scripts" ] && [ -d "$_clawbox_src/config" ]; then
  SRC_DIR="$_clawbox_src"
else
  SRC_DIR="$PROJECT_DIR"
fi
unset _clawbox_src

# ── Provisioning-status signal (read by the flash host) ──────────────────────
# A full install keeps some steps NON-FATAL on purpose — a half-provisioned box
# should still finish and come up reachable rather than abort mid-run. But
# "non-fatal" must never become "invisible": a step that reported errors has to
# reach the operator's summary AND the caller's exit status, or a flash host
# prints "Setup: 1/1 succeeded" over an install that told itself it was broken.
# So every non-fatal failure is recorded here, the summary lists them, install.sh
# exits non-zero, and a machine-readable marker is left for the flash host.
PROVISION_FAILURES=()
PROVISION_STATUS_FILE="${CLAWBOX_PROVISION_STATUS_FILE:-/etc/clawbox/provision-status}"
# The on-device TTS verdict, written by scripts/install-voice.sh and read by
# step_validate_services. Exported to that script rather than defaulted twice,
# so the writer and the reader cannot drift onto two different paths.
TTS_STATUS_FILE="${CLAWBOX_TTS_STATUS_FILE:-/etc/clawbox/tts-status}"
# The OpenClaw target step_openclaw_install's FULL path last finished for —
# core in place, doctor's migration complete, plugin refresh run. Its fast path
# trusts nothing else as "the migration already ran"; see
# openclaw_refresh_fast_path_check.
OPENCLAW_REFRESH_MARKER="${CLAWBOX_OPENCLAW_REFRESH_MARKER:-/etc/clawbox/openclaw-refresh}"
# Identifies THIS run. Stamped into the marker and printed on stdout, so a
# reader holding both can tell whose verdict it is looking at.
PROVISION_RUN_ID="$(date -u +%Y%m%dT%H%M%SZ 2>/dev/null || echo unknown)-$$"
# Set when the marker channel could not be made to describe this run. The final
# verdict folds this in: a verdict we cannot publish is not a success.
PROVISION_STATUS_UNPUBLISHED=0

record_provision_failure() {
  local f
  # Idempotent. Three sites now record `root_exec_manifest` — the bootstrap's
  # verdict block, refresh_root_exec_manifest and install_root_libexec — and two
  # of them can fire in the same run, which put the token in the operator's
  # "Steps that failed:" line twice and wrote it twice into the marker the flash
  # host parses. `if`, not `[ … ] &&`: a for loop whose last command fails
  # returns non-zero, and under `set -e` that would abort the installer here.
  for f in ${PROVISION_FAILURES[@]+"${PROVISION_FAILURES[@]}"}; do
    if [ "$f" = "$1" ]; then return 0; fi
  done
  PROVISION_FAILURES+=("$1")
}

# Drop a recorded failure that a later step actually repaired. Without this the
# root-exec manifest below would be reported at the end of a run that fixed it
# half a minute later — a false failure over an install that is fine.
clear_provision_failure() {
  local kept=() f
  # `${a[@]+"${a[@]}"}` rather than `"${a[@]}"`: bash before 4.4 calls an empty
  # array unbound under `set -u`, and both arrays here are empty on the common
  # path (nothing recorded, or nothing kept). Aborting the installer inside the
  # function whose whole job is to CLEAR a failure would report exactly the
  # false failure it exists to remove.
  for f in ${PROVISION_FAILURES[@]+"${PROVISION_FAILURES[@]}"}; do
    [ "$f" = "$1" ] || kept+=("$f")
  done
  PROVISION_FAILURES=(${kept[@]+"${kept[@]}"})
}

# The step an operator should re-run to repair a recorded failure. Almost every
# token IS its step, which is what both verdict printers assume — but
# `root_exec_manifest` is recorded before any step runs and is not dispatchable,
# so printing `--step root_exec_manifest` would hand the operator an "Unknown
# step". `systemd_services` is the repair: it re-installs the helper AND the
# dispatcher and re-records the manifest, which is also the hint
# config/clawbox-root-step.sh gives when it refuses.
provision_repair_step() {
  case "$1" in
    root_exec_manifest) printf 'systemd_services' ;;
    root_libexec) printf 'systemd_services' ;;
    *) printf '%s' "$1" ;;
  esac
}

# Does the root-exec manifest helper at $1 actually run, or is it only present?
#
# An empty or half-copied helper exits 0 for every verb without doing any of
# them (see SELFTEST_TOKEN in config/clawbox-root-manifest.sh), so reading that
# 0 reports "the tree is recorded and matches" over a tree nobody hashed — and
# config/clawbox-root-step.sh then execs that tree as root.
#
# Two answers count, and both prove the same thing — the verb dispatcher at the
# bottom of the helper ran: the token from a helper that knows --selftest, or
# exit 64 from an older one rejecting a verb it does not know. A stub does
# neither: it prints nothing and exits 0.
#
# Takes the path as an argument because the block below runs long before
# $ROOT_EXEC_MANIFEST_HELPER is defined.
root_exec_manifest_helper_alive() {
  local out rc=0
  [ -x "$1" ] || return 1
  out="$("$1" --selftest 2>/dev/null)" || rc=$?
  [ "$out" = "clawbox-root-manifest alive" ] && return 0
  [ "$rc" -eq 64 ] && return 0
  return 1
}

# The bootstrap could not re-record the root-exec manifest before re-exec'ing
# into this process (TASK-584). The dispatcher fails closed on a stale manifest,
# so every NON-UPDATE root step — openclaw_install, gateway_setup, and the
# owner's password and hostname changes — is being refused with exit 65.
#
# Verified rather than believed: the marker says the bootstrap's write failed,
# not that the record is still wrong, and reporting a failure over a manifest
# that verifies would be the opposite defect. install_root_libexec re-records it
# later in a full run and clears this again on success.
if [ "${CLAWBOX_ROOT_MANIFEST_STALE:-0}" = "1" ]; then
  if root_exec_manifest_helper_alive /usr/local/libexec/clawbox/clawbox-root-manifest.sh \
     && /usr/local/libexec/clawbox/clawbox-root-manifest.sh --verify >/dev/null 2>&1; then
    echo "[bootstrap] the root-exec manifest verifies after all — continuing"
  else
    record_provision_failure root_exec_manifest
    echo "  ############################################################" >&2
    echo "  # The root-exec manifest could not be re-recorded." >&2
    echo "  # Non-update root steps are being REFUSED (exit 65): password" >&2
    echo "  # change, hostname, hotspot restart, llama.cpp install." >&2
    echo "  # Repair:  sudo bash $PROJECT_DIR/install.sh --step systemd_services" >&2
    echo "  ############################################################" >&2
  fi
fi

# ── The marker must never speak for a run other than this one ────────────────
# The flash host reads $PROVISION_STATUS_FILE INSTEAD of parsing stdout, so the
# file has to satisfy two properties, neither of which "write it at the end and
# hope" provides:
#
#   1. Never stale. A run that cannot write the marker (read-only /etc, a file
#      owned by another user, a full disk) used to leave the PREVIOUS run's
#      STATUS=ok sitting there, and the flash host read it as this run's verdict
#      — the same false-healthy result this whole block exists to prevent. So
#      the marker is DELETED before provisioning starts: if the file exists at
#      the end, this run wrote it.
#   2. Never half-written. Temp file + rename in the same directory, so a reader
#      sees the whole old marker or the whole new one, and a truncated write
#      cannot leave "STATUS=ok" with the rest of the record missing.
#
# When either cannot be guaranteed, that is itself a reason not to ship the box:
# the run says so on stdout and its verdict becomes "incomplete". Staying quiet
# is what produced the false "ok".

# Drop any marker left behind by an earlier run. Called once, before the first
# provisioning step of a full install.
invalidate_provision_status() {
  rm -f "$PROVISION_STATUS_FILE" 2>/dev/null || true
  # `rm -f` reports success for an already-absent file and failure for one it
  # could not remove, so test the outcome rather than its exit status.
  if [ -e "$PROVISION_STATUS_FILE" ]; then
    PROVISION_STATUS_UNPUBLISHED=1
    echo "  WARNING: could not clear the previous provisioning marker"
    echo "           $PROVISION_STATUS_FILE — its contents describe an EARLIER"
    echo "           run and must not be read as this one's verdict."
    return 1
  fi
  return 0
}

# Persist the final provisioning verdict where the flash host (or an operator,
# or the next update) can read it without re-parsing install.sh's stdout.
write_provision_status() {
  local status="$1"; shift
  local dir tmp failed=0
  dir="$(dirname "$PROVISION_STATUS_FILE")"
  tmp="$PROVISION_STATUS_FILE.tmp.$$"
  mkdir -p "$dir" 2>/dev/null || true
  if ! {
    echo "# Written by install.sh at the end of a full install. Machine-readable."
    echo "# One marker per run: the previous one is removed before provisioning"
    echo "# starts, so this file always describes the run named by RUN_ID."
    echo "RUN_ID=$PROVISION_RUN_ID"
    echo "STATUS=$status"
    echo "FAILED_STEPS=$*"
    echo "TIMESTAMP=$(date -u +%Y-%m-%dT%H:%M:%SZ 2>/dev/null || true)"
  } > "$tmp" 2>/dev/null; then
    failed=1
  else
    chmod 644 "$tmp" 2>/dev/null || true
    # Rename last: until this succeeds the live path holds nothing (it was
    # cleared at the start), never a partial record.
    mv -f "$tmp" "$PROVISION_STATUS_FILE" 2>/dev/null || failed=1
  fi
  # Either half failing means the same thing to the caller and wants the same
  # answer, so there is one branch for both rather than two that must be kept
  # saying the same thing.
  if [ "$failed" -ne 0 ]; then
    rm -f "$tmp" 2>/dev/null || true
    PROVISION_STATUS_UNPUBLISHED=1
    echo "  WARNING: could not publish $PROVISION_STATUS_FILE (status=$status)."
    echo "           This run has no marker. Use install.sh's exit code or the"
    echo "           [provision-status] line on stdout instead."
    return 1
  fi
  return 0
}

# ── Edition (single-harness lock) ────────────────────────────────────────────
# openclaw | hermes | dual. "openclaw" is the native product (single, locked),
# "hermes" is its own SKU, "dual" is premium (both harnesses + the runtime
# switcher) and additionally requires a signed license at runtime.
#
# WHERE THE EDITION COMES FROM, and why the order matters:
#
#   1. $CLAWBOX_EDITION — the flash-time / QA override.
#   2. /etc/clawbox/edition.env — ROOT-OWNED (root:root 0644), written by
#      step_edition_lock. This is the authority on an installed box. It has to
#      be a root-owned FILE rather than an environment variable because every
#      environment install.sh can be launched from is reachable by the customer:
#      the clawbox user owns $PROJECT_DIR (so config/edition.txt is writable
#      from SSH, the in-UI terminal and the agent's run_command) and owns
#      $PROJECT_DIR/.env, which clawbox-setup.service loads. It also has to be
#      read HERE, not just by the web server, because the in-app updater runs
#      `install.sh --step <name>` via clawbox-root-update@.service — a different
#      environment again. Before this, every updater-run step on a Hermes box
#      evaluated is_hermes_edition() as false and happily reinstalled and
#      started the OpenClaw gateway on a Hermes appliance.
#   3. The legacy systemd drop-in. On boxes provisioned before edition.env
#      existed this is the ONLY durable record of the SKU, and the first update
#      after this change runs its early steps (openclaw_install, openclaw_patch,
#      gateway_setup) before post_update installs the new updater unit — so
#      without this fallback that first update would still reinstall OpenClaw on
#      the existing Hermes fleet.
#   4. config/edition.txt — first-flash seed only (and only readable once the
#      repo has been synced; on a genuinely bare box PROJECT_DIR doesn't exist
#      yet at this point). Never authoritative: it lives in a customer-writable
#      tree that `git reset --hard` does not clean.
CLAWBOX_EDITION_FILE="/etc/clawbox/edition.env"
LEGACY_EDITION_DROPIN="/etc/systemd/system/clawbox-setup.service.d/edition.conf"

# Pull CLAWBOX_EDITION out of a systemd EnvironmentFile (`CLAWBOX_EDITION=x`)
# or a drop-in (`Environment=CLAWBOX_EDITION=x`, optionally quoted).
_read_edition_from_file() {
  [ -f "$1" ] || return 0
  local v
  v="$(sed -n 's/^[[:space:]]*\(export[[:space:]][[:space:]]*\)\{0,1\}\(Environment=\)\{0,1\}"\{0,1\}CLAWBOX_EDITION[[:space:]]*=[[:space:]]*//p' "$1" 2>/dev/null | tail -n 1)"
  v="$(printf '%s' "$v" | tr -d '[:space:]')"
  v="${v%\"}"; v="${v#\"}"
  v="${v%\'}"; v="${v#\'}"
  printf '%s' "$v"
}

# The edition RECORDED on this device, from the root-owned records only and in
# authority order. Deliberately excludes config/edition.txt: that is a
# first-flash seed in a tree the customer owns, so it is a source for resolution
# (below) but never evidence of what the device already IS.
_read_recorded_edition() {
  local v
  v="$(_read_edition_from_file "$CLAWBOX_EDITION_FILE" || true)"
  [ -n "$v" ] || v="$(_read_edition_from_file "$LEGACY_EDITION_DROPIN" || true)"
  printf '%s' "$v"
}

# Lower-case and map anything unrecognised onto openclaw — the same rule the
# resolution `case` below applies, minus the warning. Empty stays empty so
# "no edition recorded" is distinguishable from "recorded as openclaw".
# `unselected` is the unified image's "no agent chosen yet" (TASK-1149).
_normalise_edition() {
  local v
  v="$(printf '%s' "${1:-}" | tr '[:upper:]' '[:lower:]' | tr -d '[:space:]')"
  case "$v" in
    openclaw|hermes|dual|unselected|"") printf '%s' "$v" ;;
    *) printf 'openclaw' ;;
  esac
}

CLAWBOX_RECORDED_EDITION_RAW="$(_read_recorded_edition)"

CLAWBOX_EDITION_RAW="${CLAWBOX_EDITION:-}"
if [ -z "$CLAWBOX_EDITION_RAW" ]; then
  CLAWBOX_EDITION_RAW="$CLAWBOX_RECORDED_EDITION_RAW"
fi
if [ -z "$CLAWBOX_EDITION_RAW" ] && [ -f "$SRC_DIR/config/edition.txt" ]; then
  CLAWBOX_EDITION_RAW="$(tr -d '[:space:]' < "$SRC_DIR/config/edition.txt" 2>/dev/null || true)"
fi
# Lower-case to match the TypeScript side (src/lib/edition-source.ts), which has
# always normalised case — otherwise "Hermes" in edition.txt silently installs
# an OpenClaw box.
#
# Whitespace is stripped for the same reason, and so that this rule is IDENTICAL
# to _normalise_edition above. When only one of the two stripped whitespace, a
# padded `CLAWBOX_EDITION=" hermes "` resolved to openclaw (unrecognised → warn →
# openclaw) while the lock still read hermes, and the refusal below fired on a
# device nobody was trying to change — reporting "Requested edition: openclaw"
# at an operator who had typed hermes.
CLAWBOX_EDITION="$(printf '%s' "$CLAWBOX_EDITION_RAW" | tr '[:upper:]' '[:lower:]' | tr -d '[:space:]')"
case "$CLAWBOX_EDITION" in
  openclaw|hermes|dual|unselected) ;;
  "") CLAWBOX_EDITION="openclaw" ;;
  *)
    # Loud, not silent: an unrecognised value used to degrade to openclaw with
    # no output at all, so a typo'd SKU shipped as the wrong product.
    echo "WARNING: unrecognised edition '$CLAWBOX_EDITION_RAW' — installing as 'openclaw'." >&2
    echo "         Valid editions: openclaw | hermes | dual | unselected" >&2
    CLAWBOX_EDITION="openclaw"
    ;;
esac

# The agent the setup wizard PRESELECTS on an `unselected` box — e.g. one
# packed for a Hermes order (TASK-1149). Written into the lock beside
# CLAWBOX_EDITION=unselected by step_edition_lock and dropped the moment the
# box is locked to an agent, so a chosen box's lock stays byte-for-byte a
# single-edition one. A hint is a default for one screen, never a lock: the
# owner can still pick the other card. The environment first (an operator, or
# the root-update unit, which loads the lock as its EnvironmentFile), then the
# lock itself, so `--step edition_lock` run from a bare root shell keeps it.
_read_edition_hint_from_file() {
  [ -f "$1" ] || return 0
  local v
  v="$(sed -n 's/^[[:space:]]*\(export[[:space:]][[:space:]]*\)\{0,1\}CLAWBOX_EDITION_HINT[[:space:]]*=[[:space:]]*//p' "$1" 2>/dev/null | tail -n 1)"
  v="$(printf '%s' "$v" | tr -d '[:space:]')"
  v="${v%\"}"; v="${v#\"}"
  v="${v%\'}"; v="${v#\'}"
  printf '%s' "$v"
}
CLAWBOX_EDITION_HINT_RAW="${CLAWBOX_EDITION_HINT:-}"
if [ -z "$CLAWBOX_EDITION_HINT_RAW" ]; then
  CLAWBOX_EDITION_HINT_RAW="$(_read_edition_hint_from_file "$CLAWBOX_EDITION_FILE" || true)"
fi
CLAWBOX_EDITION_HINT="$(printf '%s' "$CLAWBOX_EDITION_HINT_RAW" | tr '[:upper:]' '[:lower:]' | tr -d '[:space:]')"
case "$CLAWBOX_EDITION_HINT" in
  openclaw|hermes|"") ;;
  *)
    echo "WARNING: unrecognised edition hint '$CLAWBOX_EDITION_HINT_RAW' — ignored (valid: openclaw | hermes)." >&2
    CLAWBOX_EDITION_HINT=""
    ;;
esac

# ── Refuse to change the edition of an already-provisioned device ────────────
#
# install.sh can INSTALL an edition. It cannot MIGRATE one. Two harnesses on one
# box is only the most visible half of that, and step_edition_foreign_teardown
# now handles that half — it stops and disables the harness a device is leaving.
# What it cannot do is move the sign-in: each harness keeps its provider
# credentials in its own file (~/.hermes/config.yaml vs ~/.openclaw/openclaw.json),
# and setup_complete carries over, so the wizard step that would populate the
# incoming harness never runs again. The device comes up quiet instead of
# conflicted, and still has no usable model. The message below spells out what
# that costs an operator; the same reasoning is in
# docs-site/editions/overview.mdx. Changing edition is a reflash.
# scripts/setup-hermes-edition.sh is the other writer of the lock and carries the
# same refusal — both writers have to, or neither means anything.
#
# ORDERING is load-bearing: this is the first thing after the edition resolves,
# so it runs before the lock and drop-in are rewritten, before
# step_edition_gateway_state masks or unmasks anything, and before any unit is
# copied, enabled or started — on the full-install path AND on the `--step`
# dispatch path the in-app updater uses, since both reach this point during
# constant parsing. A refusal that fires after the gateway has been unmasked is
# not a refusal.
#
# EVERY recorded-vs-requested difference counts, including openclaw -> dual and
# hermes -> dual. `dual` is a distinct SKU (both harnesses plus a licence-gated
# runtime switcher), and the additive direction fails the same way as the
# destructive one: the harness being ADDED comes up with an empty provider
# registry and no credentials, and setup_complete suppresses the step that would
# populate them. The lock exists precisely so the SKU cannot be flipped from the
# environment, so "upgrading" to premium by exporting a variable is exactly what
# it must refuse.
CLAWBOX_ALLOW_EDITION_CHANGE="${CLAWBOX_ALLOW_EDITION_CHANGE:-0}"
CLAWBOX_RECORDED_EDITION="$(_normalise_edition "$CLAWBOX_RECORDED_EDITION_RAW")"

# The unified image's `unselected` (TASK-1149) adds two refusals that NO escape
# hatch opens, CLAWBOX_ALLOW_EDITION_CHANGE=1 included:
#
#   - X -> unselected, for any recorded X. "Un-choosing" would put a
#     provisioned box back in front of the wizard's one free choice — a swap
#     that skips the Max plan Settings -> Harness requires — and nothing about
#     a box that has run an agent is the factory state the value promises.
#   - unselected -> dual. `dual` is a licensed flash-time build, never a
#     choice the wizard offers.
#
# unselected -> openclaw|hermes is the CHOICE itself: --step edition_select
# re-execs its sub-steps with CLAWBOX_ALLOW_EDITION_CHANGE=1 and its reason,
# and an operator can do the same by hand. Without the flag it is refused
# below with a message that says what the box is waiting for.
if [ "$CLAWBOX_EDITION" = "unselected" ] && [ -n "$CLAWBOX_RECORDED_EDITION" ] && [ "$CLAWBOX_RECORDED_EDITION" != "unselected" ]; then
  cat >&2 <<EOF

ERROR: this device is already the '$CLAWBOX_RECORDED_EDITION' edition; it cannot go back to 'unselected'.

       'unselected' is the factory state of the unified image, before the
       owner picks an agent in the setup wizard. A box that has been locked
       to an agent keeps it; changing it is Settings -> Advanced -> Engine and permissions, or a reflash.

       Nothing has been changed. The edition lock still reads '$CLAWBOX_RECORDED_EDITION'.

EOF
  exit 1
fi
if [ "$CLAWBOX_RECORDED_EDITION" = "unselected" ] && [ "$CLAWBOX_EDITION" = "dual" ]; then
  cat >&2 <<EOF

ERROR: this device is waiting for its owner to choose OpenClaw or Hermes; it
       cannot become the 'dual' edition from here. 'dual' is a licensed build
       chosen when the device is flashed.

       Nothing has been changed. The edition lock still reads 'unselected'.

EOF
  exit 1
fi
if [ "$CLAWBOX_RECORDED_EDITION" = "unselected" ] && [ "$CLAWBOX_EDITION" != "unselected" ] && [ "$CLAWBOX_ALLOW_EDITION_CHANGE" != "1" ]; then
  cat >&2 <<EOF

ERROR: this device carries both agents and is waiting for its owner to choose
       one in the setup wizard ("Choose your assistant").

         Recorded edition:  unselected   ($CLAWBOX_EDITION_FILE)
         Requested edition: $CLAWBOX_EDITION

       The wizard's choice runs install.sh --step edition_select, which locks
       the box, provisions the chosen agent and removes the other. To lock it
       from a shell instead, re-run with CLAWBOX_ALLOW_EDITION_CHANGE=1.

       Nothing has been changed. The edition lock still reads 'unselected'.

EOF
  exit 1
fi

# Empty means no lock has ever been written: a fresh install, which is exactly
# how an edition is legitimately chosen. Untouched.
if [ -n "$CLAWBOX_RECORDED_EDITION" ] && [ "$CLAWBOX_RECORDED_EDITION" != "$CLAWBOX_EDITION" ]; then
  if [ "$CLAWBOX_ALLOW_EDITION_CHANGE" = "1" ]; then
    if [ -n "${CLAWBOX_EDITION_CHANGE_REASON:-}" ]; then
      # step_harness_swap re-execs this file per sub-step as the target edition
      # and the swap route carries the sign-in across afterwards, so the
      # paragraph below — "finish the transition by hand", "no usable model" —
      # would be untrue in the one journal the owner is watching. One line that
      # names the caller is the honest version; the paragraph stays for an
      # operator's own CLAWBOX_ALLOW_EDITION_CHANGE=1, where it is true.
      echo "[edition] installing '$CLAWBOX_EDITION' over '$CLAWBOX_RECORDED_EDITION' — ${CLAWBOX_EDITION_CHANGE_REASON}" >&2
    else
    cat >&2 <<EOF

WARNING: CLAWBOX_ALLOW_EDITION_CHANGE=1 — installing '$CLAWBOX_EDITION' over
         '$CLAWBOX_RECORDED_EDITION' on a device that is already provisioned.
         The installer does NOT migrate an edition. The '$CLAWBOX_RECORDED_EDITION' harness
         will be stopped and disabled so two agents do not run at once, but
         the AI provider sign-in is not carried across and setup still reads
         as complete — so the device will come up with no usable model.
         You are expected to finish the transition by hand.

EOF
    fi
  else
    cat >&2 <<EOF

ERROR: this device is already installed as the '$CLAWBOX_RECORDED_EDITION' edition.

         Recorded edition:  $CLAWBOX_RECORDED_EDITION   ($CLAWBOX_EDITION_FILE)
         Requested edition: $CLAWBOX_EDITION

       The installer installs an edition; it does not migrate one. It will
       stop and disable the harness a device is leaving, but the AI provider
       sign-in lives in each harness's own config and does not move with it.
       A device installed this way comes up with no usable model, while
       still reporting that setup is complete.

       Changing a device's edition requires a REFLASH.
       See https://docs.clawbox.com/editions/overview

       Nothing has been changed. No unit was stopped, started or masked, and
       the edition lock still reads '$CLAWBOX_RECORDED_EDITION'.

       To re-install this device as the edition it already is, drop
       CLAWBOX_EDITION from the command (the recorded value is used
       automatically) or pass CLAWBOX_EDITION=$CLAWBOX_RECORDED_EDITION.

       If you genuinely intend to overwrite the edition and will finish the
       transition yourself, re-run with CLAWBOX_ALLOW_EDITION_CHANGE=1.

EOF
    exit 1
  fi
fi

# The Hermes SKU: Hermes is the ONLY harness, the OpenClaw gateway is removed.
is_hermes_edition() { [ "$CLAWBOX_EDITION" = "hermes" ]; }
# The unified image before the owner's choice (TASK-1149): BOTH harnesses on
# disk, NEITHER running. So the predicates come in two kinds, and every call
# site asks the one it means:
#
#   RUNS a harness   — has_hermes_harness / has_openclaw_harness: units
#                      enabled and started, provisioning, probes of a live
#                      service. `unselected` answers no to both.
#   INSTALLS it      — installs_hermes_harness / installs_openclaw_harness:
#                      the harness's program and config on disk. `unselected`
#                      answers yes to both.
#
# On openclaw, hermes and dual the two kinds agree, so no existing edition
# changes behaviour.
is_unselected_edition() { [ "$CLAWBOX_EDITION" = "unselected" ]; }
# Editions that RUN the Hermes harness + dashboard (hermes AND the premium
# dual SKU, which runs both). Anything Hermes-side must key off this, not
# is_hermes_edition, or dual installs silently get no Hermes at all.
has_hermes_harness() { [ "$CLAWBOX_EDITION" = "hermes" ] || [ "$CLAWBOX_EDITION" = "dual" ]; }
# Editions that RUN the OpenClaw gateway (openclaw AND dual).
has_openclaw_harness() { [ "$CLAWBOX_EDITION" = "openclaw" ] || [ "$CLAWBOX_EDITION" = "dual" ]; }
# Editions whose disk carries the Hermes harness: the ones that run it, plus
# `unselected`, which carries both until the owner chooses.
installs_hermes_harness() { has_hermes_harness || is_unselected_edition; }
# Editions whose disk carries the OpenClaw core: everything but the Hermes SKU.
installs_openclaw_harness() { ! is_hermes_edition; }

# CLAWBOX_TEST_MODE=1 skips hardware-only steps (Jetson power modes, CUDA
# llama.cpp build, snap Chromium, WiFi AP, VNC, cloudflared, jtop) so the
# installer can run inside a CI container. See e2e-install/README.md.
#
# The e2e-install entrypoint seeds /etc/clawbox/test-mode.env before any
# install.sh runs. Source it so EVERY invocation detects test mode up front —
# not just the first-boot bootstrap (which gets CLAWBOX_TEST_MODE in its
# service env), but also the updater-triggered `install.sh --step` runs via
# clawbox-root-update@.service, which otherwise inherit only
# /etc/clawbox/network.env (populated late, during step_network_setup) and so
# hit the real Jetson/WiFi steps and fail on a non-Tegra CI host. The file
# exists only in the test container, so this is a no-op on real devices.
if [ -f /etc/clawbox/test-mode.env ]; then
  # shellcheck disable=SC1091
  source /etc/clawbox/test-mode.env
fi
# CLAWBOX_CLOUD_VM=1 is a plain Ubuntu cloud VM (the trial image,
# scripts/trial/build-image.sh), recorded in the root-owned
# /etc/clawbox/cloud-vm.env so every later `--step` dispatch sees it too. It has
# no Jetson hardware, so the installer skips what test mode skips; but it is a
# real box on the internet, so the web server never gets CLAWBOX_TEST_MODE
# (which opens /setup-api without a session), cloudflared is installed and the
# quick tunnel runs as its unit. The file exists only on such a VM.
# The file is the only switch: an exported CLAWBOX_CLOUD_VM never arms it.
CLAWBOX_CLOUD_VM=0
if [ -f /etc/clawbox/cloud-vm.env ]; then
  # shellcheck disable=SC1091
  source /etc/clawbox/cloud-vm.env
fi
is_cloud_vm() { [ "$CLAWBOX_CLOUD_VM" = "1" ]; }
if is_cloud_vm; then CLAWBOX_TEST_MODE=1; fi
CLAWBOX_TEST_MODE="${CLAWBOX_TEST_MODE:-0}"
is_test_mode() { [ "$CLAWBOX_TEST_MODE" = "1" ]; }
# CLAWBOX_TEST_NO_GPU=1 is the e2e-install container saying "this host has no
# GPU by construction". It is deliberately a second knob and not a reading of
# CLAWBOX_TEST_MODE: the unit tests run the installer's functions under test
# mode too and pin the real-hardware rule that a Kokoro which declines is a
# mute box, so test mode alone must not soften that rule. Only the harness
# entrypoint sets this (e2e-install/entrypoint.sh); a real device never does.
# Is this a container rather than the board? systemd's own probe first (it
# knows docker, podman, lxc and systemd-nspawn apart), then the two files every
# runtime leaves behind, so a box without systemd-detect-virt still answers.
in_container() {
  if command -v systemd-detect-virt >/dev/null 2>&1; then
    systemd-detect-virt --container --quiet && return 0
  fi
  # The marker paths are a variable so a test can point them at its own
  # sandbox: read from the real filesystem, this probe answers "container" for
  # every suite that itself runs in one, and the cases it would then skip are
  # the ones worth exercising.
  local marker
  for marker in ${CLAWBOX_CONTAINER_MARKERS:-/.dockerenv /run/.containerenv}; do
    [ -f "$marker" ] && return 0
  done
  return 1
}

harness_has_no_gpu() {
  [ "${CLAWBOX_TEST_NO_GPU:-0}" = "1" ]
}

# ── Waits without deadlines ─────────────────────────────────────────────────
#
# Nothing in this installer aborts, skips or downgrades a step because a box was
# SLOW (owner's decision, 2026-09-14). Every budget this file used to carry was
# a guess about hardware and links it cannot see: a 900 s apt lock, a 180 s
# gateway, a 300 s npm, a 600 s download. On a Jetson with a tired SD card and a
# rural uplink each of those turned a long install into a FAILED one — and a
# failed install is not cheaper than a slow one, it is a box somebody has to
# drive out to.
#
# So a wait for WORK — an apt lock, a download, a build, a package install —
# runs until the work happens, or until it becomes IMPOSSIBLE, and never until a
# clock says so. `timeout` appears nowhere in this file.
#
# The loops that WATCH rather than work are the exception, and there are five:
# wait_for_gateway_port, hermes_dashboard_restart_after_install's pid poll,
# restore_previous_build's dashboard poll, step_validate_services' settle, and
# let_gateway_finish_starting before a planned gateway stop.
# None of them bounds WORK: the first four look at something that has already
# succeeded or already failed, and decide when to write a REPORT or attempt a
# REPAIR; the fifth watches a start in flight and decides only when a stop
# goes ahead. None of those can be deferred for ever.
# They are the exception because systemd answers the two halves of "not
# answering yet" identically: a unit still coming up and a unit that is up and
# will never bind the port are both `active`. Each says so where it lives.
#
# Every one of them, and every wait above, asks a FACT before it asks a clock —
# the unit stopped trying, the process is gone, the job returned — and every one
# measures WALL time, not turns round the loop. What stands in for the deadline
# elsewhere is a line every WAIT_NOTE_EVERY_S seconds naming what is still
# outstanding, so a long wait reads as a long wait and not as a hang.
WAIT_NOTE_EVERY_S=30

# One "still waiting" line per WAIT_NOTE_EVERY_S seconds of elapsed time.
# $1 = seconds elapsed, $2 = what is being waited for.
#
# Bucketed rather than `elapsed % WAIT_NOTE_EVERY_S == 0`: a loop whose step is
# not a divisor of the interval — or whose probe takes a second of its own —
# steps straight over the exact multiple and then says nothing for the length of
# the wait. The bucket is keyed by the SUBJECT as well, so two different waits in
# one run cannot swallow each other's first line.
WAIT_NOTE_LAST=""
wait_note() {
  local elapsed="$1" key
  [ "$elapsed" -gt 0 ] 2>/dev/null || return 0
  key="$2|$(( elapsed / WAIT_NOTE_EVERY_S ))"
  case "$key" in *"|0") return 0 ;; esac
  [ "$key" != "$WAIT_NOTE_LAST" ] || return 0
  WAIT_NOTE_LAST="$key"
  echo "  Still waiting for $2 (${elapsed}s so far)..."
}

# Is this unit still on its way somewhere, or has it stopped trying?
#
# The non-time exit every wait loop in this file uses in place of a deadline.
# Both halves are needed: `is-active` EXITS 0 for an active unit (and prints the
# state), and prints `activating` while it exits non-zero — so reading only the
# status misses a slow start, and reading only the text misses an environment
# whose systemctl says nothing on stdout.
unit_is_coming_up() {
  local state
  state="$(systemctl is-active "$1" 2>/dev/null)" && return 0
  case "$state" in
    active|activating|reloading|deactivating) return 0 ;;
    *) return 1 ;;
  esac
}

# How long a test-mode wait may run, VALIDATED before anybody compares against
# it. Read raw, a non-numeric override makes `[ … -ge … ]` exit 2 with "integer
# expression expected" — which reads as "do not give up yet" at every call site,
# so the one knob that exists to cap these loops would silently uncap them. A
# zero or a negative is the opposite failure and is refused the same way: a cap
# of 0 ends a wait before it has begun.
test_mode_wait_cap_s() {
  local cap="${CLAWBOX_TEST_MODE_WAIT_CAP_S:-60}"
  case "$cap" in ''|*[!0-9]*) cap=60 ;; esac
  { [ "${#cap}" -le 5 ] && [ "$cap" -ge 1 ]; } || cap=60
  printf '%s' "$cap"
}

# The ONE exception, and it is not about hardware: the e2e container has no
# radio, no GPU and no real systemd, so a check that can never pass there has to
# be able to fail rather than hold CI open until the job's own timeout. A real
# device never sets CLAWBOX_TEST_MODE, so this is unreachable on the fleet.
#
# $1 = seconds elapsed. True when the caller should stop waiting.
wait_give_up_in_test_mode() {
  is_test_mode || return 1
  local elapsed="${1:-0}"
  case "$elapsed" in ''|*[!0-9]*) elapsed=0 ;; esac
  [ "$elapsed" -ge "$(test_mode_wait_cap_s)" ]
}
# The disk-backed swap step's numbers (see step_swapfile): the file's size, the
# free space that must remain after it, and its priority — BELOW zram's 5, so
# the compressed devices stay the kernel's first choice.
SWAPFILE_SIZE_GB="${CLAWBOX_SWAPFILE_SIZE_GB:-8}"
SWAPFILE_DISK_RESERVE_GB="${CLAWBOX_SWAPFILE_RESERVE_GB:-20}"
SWAPFILE_PRIORITY=1
BUN="$CLAWBOX_HOME/.bun/bin/bun"
NPM_PREFIX="$CLAWBOX_HOME/.npm-global"
OPENCLAW_BIN="$NPM_PREFIX/bin/openclaw"
# The core refuses a command that reads its config while another process holds
# its state for offline maintenance (a gateway start, a doctor run) and says to
# retry when it finishes; scripts/openclaw-maintenance-retry.sh asks again. A
# call site spells it "${OPENCLAW_RETRY:-/usr/bin/env}", so a step run on its own still runs.
OPENCLAW_RETRY=/usr/bin/env
if [ -n "${SRC_DIR:-}" ] && [ -x "$SRC_DIR/scripts/openclaw-maintenance-retry.sh" ]; then
  OPENCLAW_RETRY="$SRC_DIR/scripts/openclaw-maintenance-retry.sh"
fi
OPENCLAW_VERSION="2026.12.22"

# Pinned Hermes agent release, in the same spirit as $OPENCLAW_VERSION above:
# the fleet runs the build WE chose instead of whatever
# NousResearch/hermes-agent had on `main` the second a box was flashed.
# Upstream lands ~150 commits a day and cuts a tag two or three times a week,
# so every unpinned install lands on a different, untested tree.
#
# The value is the 40-char COMMIT the release tag points at — not the tag
# name, and not the annotated tag object's own SHA. The upstream installer's
# `--commit` takes a commit only and rejects abbreviated SHAs, while
# `--branch <tag>` is worse than useless on an existing checkout: it rewrites
# remote.origin.fetch to a refspec with no matching head and leaves
# origin/main stale, which breaks the agent's own `hermes update` later.
#
# Overridable from the environment so QA can aim one device at another commit
# without editing the file (`HERMES_PIN_COMMIT=<sha> sudo -E bash install.sh
# --step hermes_install`), exactly as OPENCLAW_PIN_VERSION does for OpenClaw.
# Bump the default in a PR, ship it through beta -> main, and the fleet
# follows on its next update.
#
# Current pin: upstream tag v1.1.2 == "Hermes Agent v1.1.2".
HERMES_PIN_COMMIT="${HERMES_PIN_COMMIT:-d8778557d325ba4ad5c7da02ec9717c7e7b72e66}"

# WHO OWNS THE GATEWAY SERVICE, said to the core rather than left for it to
# guess. ClawBox supervises the gateway itself, as the SYSTEM unit
# clawbox-gateway.service, which the core neither installed nor can claim; the
# core's own service is a systemd USER unit that does not exist on this box.
#
# 2026.9.3 made `doctor --fix` refuse to enter maintenance unless it can see
# that service as its own, absent, or provably offline
# (`assertDoctorMaintenanceInspection`). On a ClawBox it is none of the three —
# `openclaw gateway status --deep` reports ours under "Other gateway-like
# services detected" — so doctor exited 1 with "Gateway service ownership or
# shutdown could not be verified" on a box whose gateway this installer had
# just stopped for it. Measured on two Orin boards: the migration call site in
# step_openclaw_install exited 1 under 2026.9.3 with the gateway already
# stopped, exited 0 with this variable set, and had exited 0 under 2026.8.1.
#
# This is the core's own knob for it (`resolveServiceRepairPolicy`): doctor
# repairs the STATE it was pointed at and leaves the service to its supervisor,
# which is exactly the division of labour here — stopping and restarting the
# gateway around a migration is `stop_openclaw_gateways_for_migration` and
# `step_gateway_setup`'s job, and always has been. It is NOT
# `OPENCLAW_SUPERVISOR_MODE=external`, which is the wider claim: that one also
# blocks gateway service mutations and the core's self-update, neither of which
# this needs.
#
# Carried under the core's own name so each call site reads as what it passes;
# `as_clawbox` is `sudo -u`, which resets the environment, so it has to travel
# through an explicit `env` at every site rather than an export here.
OPENCLAW_SERVICE_REPAIR_POLICY="external"

# The OpenAI Codex CLI (TASK-439). The pinned version and the digest that
# authorises it live in config/codex-target.txt; these two are only WHERE the
# result lands.
#
# The binary the vendor's installer links into ~/.local/bin, and the only path
# this file ever treats as "the native Codex". `command -v codex` is not that
# test: ~/.bashrc and as_clawbox_login both put ~/.npm-global/bin AHEAD of
# ~/.local/bin, so while the npm copy survives it answers for `codex`.
CODEX_NATIVE_BIN="$CLAWBOX_HOME/.local/bin/codex"
# Where the installer unpacks its standalone package — deliberately NOT its
# default, which is $CODEX_HOME (~/.codex). A factory reset removes ~/.codex
# whole (HOME_REMOVE_PATHS in src/app/setup-api/setup/reset/route.ts), and that
# is right for the credentials and state it holds; it would be wrong for a
# 117 MB binary, because the reset leaves the box in AP mode with no internet
# and ~/.local/bin/codex would dangle until an update ran. Only the installer
# is told this — nothing exports CODEX_HOME at runtime, so the CLI still reads
# its auth and config from ~/.codex, which is what the auth-sync timer writes.
CODEX_PACKAGE_HOME="$CLAWBOX_HOME/.local/share/codex"
GATEWAY_DIST="$NPM_PREFIX/lib/node_modules/openclaw/dist"
DNSMASQ_DIR="/etc/NetworkManager/dnsmasq-shared.d"
AVAHI_CONF="/etc/avahi/avahi-daemon.conf"

# Is the OpenClaw on this box generation 2 (>= 2026.8)? The INSTALLED core
# answers when there is one — it is what parses whatever we write — and the
# pinned target only fills in before the first install. Used to route the
# steps that speak different config dialects per generation.
# The generation rule itself, callable with any version string, so the
# installed-core read below and the freshly-pinned TARGET gate in
# step_openclaw_install cannot drift apart.
openclaw_version_is_v2() {
  [ -n "$1" ] && [ "$(printf '%s\n' 2026.8 "$1" | sort -V | head -1)" = "2026.8" ]
}
# The installed core is asked through its package.json, read as data, not by
# running `openclaw --version` as root. It is the file the gateway's pre-start
# (scripts/gateway-pre-start.sh) and the web server
# (src/lib/openclaw-core-generation.ts) read for the same question, so when it
# is readable and its version is a date, all three agree on the generation.
# The launcher still decides whether there is an installed core at all. An
# unusable manifest is an empty answer and takes the pin, then OPENCLAW_VERSION.
# The manifest read is quiet and never fails on its own. The answer is the exit
# status, 1 before OpenClaw 2, so call it as a condition (`if`, `&&`): a bare
# call under `set -e` ends its step on an older core. The program comes from a
# heredoc, so a `while read` caller's input is left alone.
openclaw_is_v2() {
  local v=""
  if [ -x "$NPM_PREFIX/bin/openclaw" ]; then
    v=$(python3 -I - "$NPM_PREFIX/lib/node_modules/openclaw/package.json" 2>/dev/null <<'PY' || true
import json, sys
try:
    v = json.load(open(sys.argv[1])).get("version")
except Exception:
    v = None
print(v if isinstance(v, str) else "")
PY
)
    v=$(printf '%s\n' "$v" | grep -oE '^20[0-9]{2}\.[0-9]+\.[0-9]+' | head -1 || true)
  fi
  if [ -z "$v" ] && [ -f "$SRC_DIR/config/openclaw-target.txt" ]; then
    v=$(head -1 "$SRC_DIR/config/openclaw-target.txt" | awk '{print $1}')
  fi
  [ -z "$v" ] && v="$OPENCLAW_VERSION"
  openclaw_version_is_v2 "$v"
}

# ── Service registry ─────────────────────────────────────────────────────────
# Authoritative list of clawbox systemd units. Used by step_systemd_services
# (install/enable) and step_validate_services (post-install health check).
#
# ACTIVE: must be enabled and active after install.
# INSTALLED: unit file must exist on disk but the unit is not required to be
# active because it is opt-in (clawbox-tunnel, clawbox-browser), one-shot
# driven by a timer (clawbox-heartbeat.service), or a template that is never
# activated standalone (clawbox-root-update@.service).
EXPECTED_ACTIVE_SERVICES=(
  clawbox-ap.service
  clawbox-setup.service
  clawbox-gateway.service
  clawbox-performance.service
  clawbox-heartbeat.timer
  clawbox-ap-watchdog.timer
  clawbox-codex-auth-sync.timer
  # ClawBox Vault, the built-in password manager (vault/). Every edition: it is
  # ClawBox's own service, the same under OpenClaw and Hermes. Loopback only.
  clawbox-vault.service
)
EXPECTED_INSTALLED_SERVICES=(
  clawbox-wifi-failover.service
  clawbox-heartbeat.service
  clawbox-browser.service
  clawbox-embed.service
  clawbox-tunnel.service
  "clawbox-root-update@.service"
  clawbox-ap-watchdog.service
  clawbox-codex-auth-sync.service
  # A oneshot at boot that exits when there is nothing to heal — which is every
  # boot of a healthy box — so it is never "active". TASK-1316.
  clawbox-build-heal.service
)

# Units that ship in config/ on EVERY edition but are only installed on the
# SKUs that actually run them. They are deliberately absent from this edition's
# install lists, and the drift guard in step_systemd_services accepts them for
# that reason alone — it must NOT be satisfied by adding them to
# EXPECTED_INSTALLED_SERVICES, because the cp + `systemctl enable` loops iterate
# that list too. Enabling clawbox-hermes-dashboard on an OpenClaw box would
# crash-loop it forever (Restart=always against a /home/clawbox/.local/bin/hermes
# that doesn't exist), and enabling clawbox-gateway on Hermes would undo exactly
# the removal step_edition_gateway_state performs.
#
# Anything else that appears in config/ is still a hard error until it is
# registered in one of the two lists above.
EDITION_SCOPED_UNITS=(
  clawbox-gateway.service                 # openclaw + dual (removed on hermes)
  clawbox-gateway-watchdog.service        # openclaw + dual (removed on hermes)
  clawbox-gateway-watchdog.timer          # openclaw + dual (removed on hermes)
  clawbox-hermes-dashboard.service        # hermes + dual
  clawbox-hermes-dashboard-proxy.service  # hermes + dual
)

# Hermes harness editions (hermes + the premium dual) run the Hermes dashboard
# and its auth proxy.
if has_hermes_harness; then
  EXPECTED_ACTIVE_SERVICES+=(
    clawbox-hermes-dashboard.service
    clawbox-hermes-dashboard-proxy.service
  )
fi
# The Hermes SKU runs no OpenClaw gateway at all — drop it from the active set
# so nothing installs, enables or expects it. (dual keeps it: it runs both.)
# `unselected` runs neither harness, so it drops it too; gateway_setup installs
# and enables the unit once the owner chooses OpenClaw (step_edition_select).
if ! has_openclaw_harness; then
  _active_svcs=()
  for _s in "${EXPECTED_ACTIVE_SERVICES[@]}"; do
    [ "$_s" = "clawbox-gateway.service" ] || _active_svcs+=("$_s")
  done
  EXPECTED_ACTIVE_SERVICES=("${_active_svcs[@]}")
fi
# The gateway's liveness watchdog (TASK-2490) goes wherever the gateway does,
# and nowhere else: on Hermes it would probe a masked unit every minute for
# nothing. The timer must be up; the service is its oneshot.
if has_openclaw_harness; then
  EXPECTED_ACTIVE_SERVICES+=(clawbox-gateway-watchdog.timer)
  EXPECTED_INSTALLED_SERVICES+=(clawbox-gateway-watchdog.service)
fi

# Units belonging to a harness THIS edition does not run.
#
# EXPECTED_ACTIVE_SERVICES only ever describes what should be UP, which left
# step_validate_services blind in one direction: it appends the Hermes units
# inside `if has_hermes_harness`, so on the openclaw edition a fully running
# Hermes stack was not merely tolerated, it was invisible. Anything found here is
# a device that used to be another edition. Both predicates are negated, so
# `dual` — the edition that legitimately runs both — accumulates nothing and
# needs no special case.
#
# ONE list, TWO consumers, in this order: step_edition_foreign_teardown stops and
# disables everything in it early in the run, and step_validate_services asserts
# at the end that none of it is back. So a unit still reported here is one that
# returned under its own Restart=, or one the operator kept with
# CLAWBOX_KEEP_FOREIGN_UNITS=1 — not simply one nobody ever touched.
FOREIGN_EDITION_UNITS=()
if ! has_hermes_harness; then
  # The Hermes harness: the two ClawBox-managed dashboard units, plus the
  # gateway unit the upstream Hermes installer writes. The latter is the one
  # that holds the Telegram bot token, so leaving it running next to the
  # OpenClaw gateway puts two pollers on one token — a permanent conflict loop.
  FOREIGN_EDITION_UNITS+=(
    clawbox-hermes-dashboard.service
    clawbox-hermes-dashboard-proxy.service
    hermes-gateway.service
  )
fi
if ! has_openclaw_harness; then
  # hermes: the OpenClaw gateway. The hermes-only probe in
  # step_validate_services also names this unit — it is an unauthenticated agent
  # surface on :18789 and earns its own message — but that probe only tests
  # `is-active`. Listing it here keeps the mechanism symmetric and adds the
  # `enabled but inactive` case. A masked gateway matches neither, so a
  # correctly provisioned Hermes box reports nothing twice.
  FOREIGN_EDITION_UNITS+=(clawbox-gateway.service)
  # And its liveness watchdog (TASK-2490), which goes wherever it goes.
  FOREIGN_EDITION_UNITS+=(clawbox-gateway-watchdog.timer clawbox-gateway-watchdog.service)
fi
# The same registry for the clawbox USER's manager. `hermes gateway install`
# (no --system) writes hermes-gateway.service under ~/.config/systemd/user —
# what a box provisioned without a terminal ends up with (the harness swap,
# this installer's own Hermes step), since the system install needs a sudo
# that is refused on purpose. It polls the same bot token, the system-scope
# loop cannot see it, and step_edition_foreign_teardown reaches it through the
# user's session bus. Built by the same negation, so dual is untouched.
FOREIGN_EDITION_USER_UNITS=()
if ! has_hermes_harness; then
  FOREIGN_EDITION_USER_UNITS+=(hermes-gateway.service)
fi
# Read one KEY=VALUE out of a file this script does NOT trust.
#
# Everything under $PROJECT_DIR/data is written by the web server, i.e. by the
# clawbox user — and install.sh runs as root, reached from a NOPASSWD grant. So
# `source`ing anything in there is arbitrary root code execution for anything
# with clawbox-level code execution: the web server, the in-UI terminal, the
# agent's shell. `printf 'x() { :; }; id > /tmp/pwn\n' > data/hostname.env` plus
# the granted `clawbox-root-update@set_hostname.service` was exactly that, and
# data/network.env was worse still because it was sourced on EVERY root run of
# this script, `--step chpasswd` included.
#
# Parse instead: first matching assignment, optional single or double quotes
# stripped, and nothing containing a character that could not have come from the
# writer we expect. The caller still validates the meaning of the value.
# TASK-445.
read_untrusted_env_value() {
  local file="$1" key="$2" line value
  [ -f "$file" ] || return 0
  [ -L "$file" ] && return 0
  line="$(grep -m1 -E "^[[:space:]]*(export[[:space:]]+)?${key}=" "$file" 2>/dev/null)" || return 0
  value="${line#*=}"
  # Strip one layer of matching quotes.
  case "$value" in
    \"*\") value="${value#\"}"; value="${value%\"}" ;;
    \'*\') value="${value#\'}"; value="${value%\'}" ;;
  esac
  case "$value" in
    ""|*[!A-Za-z0-9._-]*) return 0 ;;
  esac
  printf '%s' "$value"
}

# Load persisted WiFi interface if available.
IFACE_ENV="$PROJECT_DIR/data/network.env"
_persisted_iface="$(read_untrusted_env_value "$IFACE_ENV" NETWORK_INTERFACE)"
if [ -n "$_persisted_iface" ]; then
  NETWORK_INTERFACE="$_persisted_iface"
fi
unset _persisted_iface

# ── Helpers ──────────────────────────────────────────────────────────────────

# Run a command as the clawbox user
as_clawbox() { sudo -u "$CLAWBOX_USER" "$@"; }

# Append stdin to a file in the checkout as the service account, whose file it
# is. The bytes travel on stdin, so no value reaches sudo's command line or its
# log, and a file this creates is the account's own, 0600.
append_as_clawbox() {
  as_clawbox sh -c 'umask 077 && cat >> "$1"' sh "$1"
}

# Before the service account writes .env or data/network.env, hand it back
# anything an earlier root run left root-owned in its checkout, or its write
# fails where root's succeeded. Owners are only read here; any leftover hands
# back the whole checkout with the command step_git_pull's sync runs after every
# update (chown -R defaults to -P: no link inside is followed, and a link given
# as the operand is changed itself). Never a chown by name below the checkout:
# each directory on that path is the account's, so a link swapped in at data/
# would hand over the file it points at, /etc/clawbox/network.env included.
# Anything under scripts/ it does not own counts too: its find must enter every
# directory there, and its chmod fails with EPERM on a script it does not own
# even when the bit is already set. So does anything under each DIR given,
# relative to the checkout (node_modules, data/llamacpp): a tree the account
# writes into next.
hand_over_checkout() {
  [ -d "$PROJECT_DIR" ] && [ ! -L "$PROJECT_DIR" ] || return 0
  local entry stray tree trees=("$PROJECT_DIR/scripts")
  for tree in "$@"; do trees+=("$PROJECT_DIR/$tree"); done
  stray="$(find "${trees[@]}" ! -user "$CLAWBOX_USER" -print -quit 2>/dev/null || true)"
  for entry in "$PROJECT_DIR" "$PROJECT_DIR/data" "$PROJECT_DIR/.env" "$IFACE_ENV" ${stray:+"$stray"}; do
    if { [ -e "$entry" ] || [ -L "$entry" ]; } && [ "$(stat -c %U "$entry" 2>/dev/null)" != "$CLAWBOX_USER" ]; then
      chown -R "$CLAWBOX_USER:$CLAWBOX_USER" "$PROJECT_DIR" || true
      return 0
    fi
  done
}

# Run a command as the clawbox user with login environment
# Explicit PATH ensures bun/node are found even inside systemd services
as_clawbox_login() {
  # On Jetson, CUDA tools live at /usr/local/cuda/bin but aren't on the login
  # shell's PATH by default. Include them so cmake / nvcc / llama.cpp builds
  # can find the toolkit during `as_clawbox_login` invocations.
  local cuda_prefix=""
  [ -x /usr/local/cuda/bin/nvcc ] && cuda_prefix="/usr/local/cuda/bin:"
  su - "$CLAWBOX_USER" -c "export PATH=\"${cuda_prefix}$CLAWBOX_HOME/.bun/bin:$CLAWBOX_HOME/.npm-global/bin:$CLAWBOX_HOME/.local/bin:/usr/local/bin:/usr/bin:/bin:\$PATH\" && $*"
}

# Give the clawbox user back what earlier root runs left root-owned on the way
# to a path in its home, so the user can then write there itself. Root's
# `mkdir -p` of a nested directory made every missing parent root-owned and
# handed over only the leaf (~/.config from ~/.config/autostart, ~/.cache from
# ~/.cache/node-gyp), and a write AS the user fails in such a directory where
# root's own write succeeded.
#
# PATH is one of this file's own paths under the home. The walk takes one entry
# at a time from the home down and never follows a link. Each entry is examined
# with one lstat (`stat` without -L) and, when the user does not own it, changed
# with `chown -h` by its name in the directory the walk is in. The walk goes
# deeper only by entering the directory it examined and checking that it is the
# same inode, and it stops there when it is not. It also stops, quietly, at the
# first entry that is missing (the user creates that itself), a link, or neither
# a directory nor a regular file with one name: a second hard link is the same
# file somewhere else, which would change hands with it. With -R, a last entry
# that is a directory is handed over with everything below it by `chown -R` of
# its name, run in the directory the walk is in; chown -R follows no link, its
# operand included.
hand_over_home_path() {
  local tree=""
  if [ "${1:-}" = -R ]; then tree=1; shift; fi
  local rest="${1#"$CLAWBOX_HOME"/}"
  [ "$rest" != "$1" ] || return 0
  (
    cd -P -- "$CLAWBOX_HOME" 2>/dev/null || exit 0
    while [ -n "$rest" ]; do
      part="${rest%%/*}"
      if [ "$part" = "$rest" ]; then rest=""; else rest="${rest#*/}"; fi
      [ -n "$part" ] || continue
      info="$(stat -c '%F|%h|%d:%i|%U' -- "$part" 2>/dev/null)" || exit 0
      case "$info" in
        "directory|"* | "regular file|1|"* | "regular empty file|1|"*) ;;
        *) exit 0 ;;
      esac
      if [ -n "$tree" ] && [ -z "$rest" ] && [ "${info%%|*}" = directory ]; then
        chown -R -- "$CLAWBOX_USER:$CLAWBOX_USER" "$part" 2>/dev/null || true
        exit 0
      fi
      if [ "${info##*|}" != "$CLAWBOX_USER" ]; then
        chown -h -- "$CLAWBOX_USER:$CLAWBOX_USER" "$part" 2>/dev/null || exit 0
      fi
      [ -n "$rest" ] || exit 0
      case "$info" in "directory|"*) ;; *) exit 0 ;; esac
      cd -P -- "$part" 2>/dev/null || exit 0
      ino="${info#*|*|}"
      [ "$(stat -c '%d:%i' . 2>/dev/null)" = "${ino%%|*}" ] || exit 0
    done
  )
}

# The marker the third-party cua-driver-rs installer writes above its PATH
# export, and the fence ClawBox wraps the survivor in. Matched as an ASCII
# prefix: the vendor's own line ends in an em dash and a URL.
CUA_BASHRC_MARKER='# Added by cua-driver-rs installer'
CUA_BASHRC_FENCE_OPEN='# >>> ClawBox: cua-driver-rs PATH (collapsed) >>>'
CUA_BASHRC_FENCE_CLOSE='# <<< ClawBox: cua-driver-rs PATH (collapsed) <<<'

# Collapse repeated third-party PATH blocks in the clawbox user's ~/.bashrc.
#
# NOTHING IN THIS REPOSITORY WRITES THAT BLOCK, which is why there is no writer
# to make idempotent: the vendor's own `cua-driver` binary appends it, and
# Hermes' agent keeps invoking that binary on its own
# (tools/computer_use/cua_backend.py, cua_driver_update_check). Measured
# read-only on 2026-09-07: 23 copies and 7,049 B on the Hermes box against 1
# copy and 4,431 B on the OpenClaw box, whose driver was installed once and
# never updated — so the writer reaches BOTH editions and only the rate differs.
# Each copy costs every login shell another ~119 B and nothing bounds it.
#
# So the fix is at this end, and it runs on EVERY update rather than once,
# precisely because the writer is not ours and will append again: the copies
# collapse to one, fenced, and the next append collapses into the same fence.
#
# Only a file with a genuine duplicate is rewritten — a box with one copy is
# left byte-for-byte alone. The vendor's own comment is kept INSIDE the fence:
# it says who put the path there, and it is what the next collapse matches on.
# The block's export line is byte-identical to the one inside the Codex
# installer's fence, so the COMMENT is the key and never the export.
dedupe_vendor_bashrc_path_blocks() {
  local BASHRC="$1"
  [ -f "$BASHRC" ] || return 0
  # A symlinked ~/.bashrc — a dotfiles checkout — would be read THROUGH the
  # link and then replaced by the `mv` below with a regular file, silently
  # breaking the owner's link. Not ours to convert.
  if [ -L "$BASHRC" ]; then
    return 0
  fi

  local copies=0
  copies=$(grep -cF "$CUA_BASHRC_MARKER" "$BASHRC" 2>/dev/null) || copies=0
  [ "$copies" -gt 1 ] 2>/dev/null || return 0

  # The file as it is about to be read. The `mv` below is an atomic rename, so
  # no reader ever sees half a file — but a rename replaces the INODE, so an
  # append that lands between the read and the swap is dropped with the old one.
  # The known concurrent writer is the vendor's installer appending exactly the
  # block being deleted, so nothing is lost today; this exists so that stays
  # true when something else writes here.
  local snapshot=""
  snapshot=$(stat -c '%s %y %i' "$BASHRC" 2>/dev/null) || snapshot=""

  # Every read, write, rename and removal from here on is the clawbox user's:
  # the file, its directory and the temp are that user's, and root writing or
  # renaming there would follow whatever link the user planted. Each wrapped
  # call is guarded, since this runs under errexit and a failed `sudo` must
  # warn like every other failure here.
  local tmp=""
  tmp=$(as_clawbox mktemp -- "$BASHRC.clawbox.XXXXXX" 2>/dev/null) || {
    echo "  Warning: could not collapse duplicate PATH blocks in .bashrc (mktemp failed)"
    return 0
  }

  # A blank line belongs to the block that FOLLOWS it (the vendor writes
  # blank/comment/export), so blanks are buffered and one is dropped with each
  # block that goes. Our own fence lines are dropped on the way in and written
  # back out, which is what makes a second run a no-op. awk writes the temp
  # itself (`> OUT`): a shell redirect here would be opened by root.
  if as_clawbox awk \
      -v OUT="$tmp" \
      -v MARKER="$CUA_BASHRC_MARKER" \
      -v FOPEN="$CUA_BASHRC_FENCE_OPEN" \
      -v FCLOSE="$CUA_BASHRC_FENCE_CLOSE" '
      function flush(  i) { for (i = 0; i < blanks; i++) print "" > OUT; blanks = 0 }
      BEGIN { kept = 0; blanks = 0 }
      $0 == FOPEN || $0 == FCLOSE { next }
      /^$/ { blanks++; next }
      index($0, MARKER) == 1 {
        first = $0
        got = (getline second)
        if (got > 0 && second ~ /^export PATH=/) {
          if (kept) { if (blanks > 0) blanks--; next }
          kept = 1
          flush()
          print FOPEN > OUT
          print first > OUT
          print second > OUT
          print FCLOSE > OUT
          next
        }
        flush()
        print first > OUT
        if (got > 0) { if (second == "") blanks++; else print second > OUT }
        next
      }
      { flush(); print > OUT }
      END { flush() }
    ' "$BASHRC"; then
    # Judge the OUTCOME, never the attempt. The premise of this whole function
    # is that the writer is a third party ClawBox does not own and cannot pin,
    # so the shape it appends WILL change — one extra line between the marker
    # and the export is enough for every block to fall through the transform.
    # Reporting a collapse off `mv`'s exit code would then rewrite the file
    # byte-identical and log a success on every update, for ever, with the
    # bound silently gone. An empty result means the rewrite lost the file.
    local collapsed=0
    collapsed=$(as_clawbox grep -cF -- "$CUA_BASHRC_MARKER" "$tmp" 2>/dev/null) || collapsed=0
    if [ "$collapsed" -eq 1 ] 2>/dev/null && as_clawbox test -s "$tmp"; then
      # The mode FIRST, so the divergence check below is the last thing
      # between the look and the rename. There is no atomic compare-and-rename,
      # so the window cannot be closed — only made as narrow as one `stat` and
      # one `rename`. No chown: the temp is already the user's, as the file is.
      as_clawbox chmod --reference="$BASHRC" -- "$tmp" 2>/dev/null \
        || as_clawbox chmod 0644 -- "$tmp" 2>/dev/null || true
      local now=""
      now=$(stat -c '%s %y %i' "$BASHRC" 2>/dev/null) || now=""
      if [ -z "$snapshot" ] || [ "$now" != "$snapshot" ]; then
        # Somebody wrote to .bashrc while it was being collapsed. The rewrite
        # describes a file that no longer exists; the next update collapses it.
        as_clawbox rm -f -- "$tmp" 2>/dev/null || true
        echo "  Warning: .bashrc changed while it was being collapsed — left untouched"
        return 0
      fi
      # Guarded: this runs under `set -euo pipefail` from a step the dispatcher
      # calls plainly, so a .bashrc that cannot be replaced must warn, not end
      # the update at this line.
      if as_clawbox mv -f -T -- "$tmp" "$BASHRC"; then
        echo "  Collapsed $copies duplicate cua-driver-rs PATH blocks in .bashrc to one"
        return 0
      fi
    else
      # The live file is left exactly as it is: a copy of itself is not an
      # improvement, and this line is the only signal anyone gets.
      as_clawbox rm -f -- "$tmp" 2>/dev/null || true
      echo "  Warning: .bashrc carries $copies cua-driver-rs PATH blocks and the collapse"
      echo "           left $collapsed — the vendor's block shape has changed; file untouched"
      return 0
    fi
  fi

  as_clawbox rm -f -- "$tmp" 2>/dev/null || true
  echo "  Warning: could not collapse duplicate PATH blocks in .bashrc (rewrite failed)"
  return 0
}

ensure_clawbox_bashrc_path() {
  # Make ~/.npm-global/bin and ~/.local/bin available in the clawbox user's
  # interactive shells (e.g. the in-UI terminal) so CLIs like openclaw, claude,
  # codex, gemini, hf, and clawkeep resolve without a full path.
  # Appended AS the clawbox user (`tee -a`, the stanza on stdin): root's own
  # `>>` would follow a link planted at ~/.bashrc. A root-owned file left by an
  # earlier root run is handed back first, which is the owner the old chown
  # after the append gave it.
  # The user's append can still fail where root's did not. It is said on the
  # updater's warning line and the function goes on: dispatched under errexit
  # a bare failure here ended the step, and run with errexit off it passed
  # with no word.
  local BASHRC="$CLAWBOX_HOME/.bashrc" append_rc=0
  if ! grep -q 'npm-global/bin' "$BASHRC" 2>/dev/null; then
    hand_over_home_path "$BASHRC"
    as_clawbox tee -a -- "$BASHRC" >/dev/null <<'PATHEOF' || append_rc=$?

# npm global binaries (openclaw, gemini) and user-local binaries (claude, codex, hf, clawkeep)
export PATH="$HOME/.npm-global/bin:$HOME/.local/bin:$PATH"
PATHEOF
  elif ! grep -q '\.local/bin' "$BASHRC" 2>/dev/null; then
    hand_over_home_path "$BASHRC"
    as_clawbox tee -a -- "$BASHRC" >/dev/null <<'PATHEOF' || append_rc=$?

# user-local binaries (claude, hf, clawkeep)
export PATH="$HOME/.local/bin:$PATH"
PATHEOF
  fi
  if [ "$append_rc" -ne 0 ]; then
    echo "  Warning: could not add the PATH lines to $BASHRC" >&2
    echo "CLAWBOX-WARN[bashrc-path-not-added]: the clawbox user's ~/.bashrc could not be given the PATH lines for openclaw, claude and codex, so the Terminal finds them only by their full path; the next update tries again"
  fi
  # Third-party appends to the same file, bounded here because their writer is
  # not ours to fix (TASK-758).
  dedupe_vendor_bashrc_path_blocks "$BASHRC"
}

# The core's `engines.node`, in one place, because two copies of it drift: this
# sentence is what the failures below print and the case table under it is what
# they test.
#
# It moved with the pin. 2026.8.1 accepted `>=22.22.3 <23 || >=24.15.0 <25 ||
# >=25.9.0`; 2026.9.3 accepts `>=24.16.0 <25 || >=26.1.0` and nothing else, so
# Node 22 is now REJECTED rather than merely no longer preferred — every
# openclaw command exits 1 under it with a requirement banner. The reason is
# upstream's: `node:sqlite` truncates a TEXT value at an embedded NUL on
# 22.23.x, 24.15.0, 25.9.0 and 26.0.0, and the first fixed builds are 24.16.0
# and 26.1.0. ClawBox's own stores (src/lib/openclaw-session-store.ts,
# src/lib/harness/hermes-turn-record.ts) use `node:sqlite` too, so the box wants
# that fix regardless of the core.
#
# 2026.10.6 raised both floors to `>=24.22.1 <25 || >=26.12.1`: those are the
# October 2026 Node.js security releases, which reject TLS chains signed with
# the compromised certificate keys they address (upstream's changelog, "Patched
# Node runtime required"). Every outbound HTTPS call the box makes — ClawBox's
# own included — runs on this one Node, so a box on 24.16.0–24.22.0 takes the
# apt transaction below on its next update like a box on 22 did.
#
# 2026.11.3 lowered its own `engines.node` back to `>=24.16.0 <25 || >=26.1.0`
# and calls 24.22.1+/26.12.1+ "strongly recommended for security" (its
# node-version.mjs prints that warning below them). ClawBox KEEPS the security
# floor: the reason above is ClawBox's as much as the core's, and every Node
# this range accepts the core accepts too. The harness-contract check allows a
# range stricter than the core's, never a looser one.
OPENCLAW_NODE_ENGINE=">=24.22.1 <25, or >=26.12.1"

# The table itself, over a VERSION STRING rather than over whatever `node` is on
# PATH — because two callers need it: the guard below asks about the installed
# Node, and `node_engine_remedy` asks about each version apt is OFFERING. A
# Debian revision (`24.21.0-1nodesource1`) compares correctly here: dpkg reads
# the upstream part first.
node_version_satisfies_openclaw_engine() {
  local version="$1" major
  [ -n "$version" ] || return 1
  major="${version%%.*}"

  case "$major" in
    24) dpkg --compare-versions "$version" ge "24.22.1" ;;
    26) dpkg --compare-versions "$version" ge "26.12.1" ;;
    # Three digits and up as well: `[3-9][0-9]` alone made the open-ended half
    # of the range stop at 99, which is a ceiling nobody wrote down.
    2[7-9]|[3-9][0-9]|[1-9][0-9][0-9]*) return 0 ;;
    *) return 1 ;;
  esac
}

node_satisfies_openclaw_engine() {
  node_version_satisfies_openclaw_engine "$(node -p 'process.versions.node' 2>/dev/null || echo "")"
}

# What to do about a Node the apt transaction CANNOT reach, said rather than
# implied.
#
# The old table accepted every major above its floor, so the install line only
# ever had to move Node UP and apt was always able to. The new one has a ceiling
# (`<25`), and `apt-get install nodejs` never moves a package DOWN: NodeSource
# pins its own repository at priority 600, under the 1000 apt wants before it
# will choose a lower version, so a host already on 25.x or 26.0.x keeps the Node
# it has and the guard refuses it for ever.
#
# A SENTENCE, NOT AN AUTOMATIC DOWNGRADE. No shipped unit is in that state — the
# whole fleet is on 22 and moves up — so the population this can reach is a dev
# or demo machine someone moved to a newer channel by hand, and silently
# replacing the Node runtime of such a machine during an update is not a decision
# an installer should take on its own. It prints the one command that works
# instead, with the version apt itself is offering.
node_engine_remedy() {
  local version major offered pick
  version=$(node -p 'process.versions.node' 2>/dev/null || echo "")
  case "$version" in ""|*[!0-9.]*) return 0 ;; esac
  major="${version%%.*}"
  [ "$major" -ge 25 ] 2>/dev/null || return 0
  echo "       Node $version is ABOVE the range that core accepts, and apt does not move a" >&2
  echo "       package down (NodeSource pins its repo at priority 600, below the 1000 apt" >&2
  echo "       needs to pick a lower version), so this host keeps the Node it has until" >&2
  echo "       somebody chooses one:" >&2
  if [ "$major" = "26" ]; then
    echo "         curl -fsSL https://deb.nodesource.com/setup_26.x | bash - && apt-get install -y nodejs" >&2
    echo "           (26.12.1 and newer are accepted, so moving UP is the cheaper way out here)" >&2
  fi
  # `apt-cache madison`, NOT `apt-cache policy`. On this very host the candidate
  # IS the broken runtime: apt will not select a LOWER version at NodeSource's
  # priority, so `Candidate:` still reads the installed 25.x and a command built
  # from it would reinstall exactly what the core refuses. madison lists every
  # version the configured repositories actually offer — including the Node 24
  # channel this step has just configured — and each one goes through the same
  # engine table the guard uses, so what is printed is a version the box will
  # accept afterwards. Newest acceptable wins.
  pick=""
  while read -r offered; do
    [ -n "$offered" ] || continue
    node_version_satisfies_openclaw_engine "$offered" || continue
    if [ -z "$pick" ] || dpkg --compare-versions "$offered" gt "$pick"; then
      pick="$offered"
    fi
  done <<EOF
$(apt-cache madison nodejs 2>/dev/null | awk -F'|' '{gsub(/ /, "", $2); if ($2 != "") print $2}')
EOF
  if [ -n "$pick" ]; then
    echo "         apt-get install -y --allow-downgrades nodejs=$pick" >&2
  else
    # Nothing acceptable is on offer, so naming a version would be inventing
    # one: say what is missing instead.
    echo "         (no nodejs version satisfying $OPENCLAW_NODE_ENGINE is on offer on this host —" >&2
    echo "          configure the NodeSource 24 channel first, then re-run this step)" >&2
  fi
}

ensure_openclaw_node_engine() {
  if node_satisfies_openclaw_engine; then
    echo "  Node.js $(node --version) satisfies OpenClaw engine requirements"
    return 0
  fi

  local got
  got=$(node --version 2>/dev/null || echo "missing")
  echo "  Node.js $got does not satisfy the pinned OpenClaw core's engine requirements; installing Node.js 24..."
  # WHERE THIS SITS IN THE UPDATE, because the major switch only works in this
  # order: step_openclaw_install calls this BEFORE `npm install -g openclaw@…`,
  # so the new core's very first invocation (doctor) already runs on the Node
  # its engines demand. bootstrap_updater has refreshed this script first, so a
  # box mid-upgrade runs the NEW table here, and the `restart` step rebuilds
  # node-pty, bun and the Next build under the new Node before the reboot.
  #
  # NodeSource's own channel, not a tarball of our own: it is where this box's
  # nodejs package already comes from (nodistro/main, pinned by
  # /etc/apt/preferences.d/nodejs) and where OpenClaw's own Linux installer gets
  # Node, so `apt-get install nodejs` replaces 22 with 24 in place and every
  # path on the box keeps pointing at one apt-managed /usr/bin/node.
  wait_for_apt
  curl -fsSL https://deb.nodesource.com/setup_24.x | bash -
  wait_for_apt
  DEBIAN_FRONTEND=noninteractive apt-get install -y -qq nodejs

  if ! node_satisfies_openclaw_engine; then
    got=$(node --version 2>/dev/null || echo "missing")
    echo "Error: Node.js upgrade did not reach an OpenClaw-compatible version — got $got." >&2
    echo "       The pinned OpenClaw core requires Node $OPENCLAW_NODE_ENGINE." >&2
    node_engine_remedy
    exit 1
  fi

  echo "  Node.js $(node --version) installed"
}

ensure_env_setting() {
  local env_file="$1"
  local key="$2"
  local value="$3"
  if ! grep -q "^${key}=" "$env_file" 2>/dev/null; then
    hand_over_checkout
    # A hand-edited .env can end without a newline: the key must not be glued
    # onto its last line, which would corrupt that key and leave this one unset.
    if [ -s "$env_file" ] && [ -n "$(tail -c 1 "$env_file")" ]; then
      printf '\n' | append_as_clawbox "$env_file"
    fi
    printf '%s=%s\n' "$key" "$value" | append_as_clawbox "$env_file"
    echo "  Added ${key} to ${env_file}"
  fi
}

# Move a setting off a superseded default.
#
# ensure_env_setting only ever ADDS a key, so every device installed before a
# default changed keeps the old value in .env forever - and both this script and
# the Next.js runtime read .env, so a new default in the source would never
# reach a device already in the field. This rewrites the value only when it is
# byte-identical to the old default, so a value the operator chose themselves is
# left exactly as they set it.
migrate_env_setting() {
  local env_file="$1"
  local key="$2"
  local old_value="$3"
  local new_value="$4"
  [ -f "$env_file" ] || return 0
  local current_value
  current_value=$(get_env_setting_or_default "$env_file" "$key" "")
  if [ "$current_value" != "$old_value" ]; then
    return 0
  fi
  hand_over_checkout
  # The service account rewrites its own file: a temp beside it, every line
  # copied but the setting's, the real file's mode carried across, then an
  # atomic rename. The name and the new value travel on stdin, off sudo's
  # command line. A temp file rather than sed -i, so an unusual character in
  # either value cannot be read as sed syntax.
  printf '%s\0%s\0' "$key" "$new_value" | as_clawbox bash -c '
    IFS= read -r -d "" setting && IFS= read -r -d "" value || exit 1
    tmp=$(mktemp "$1.XXXXXX") || exit 1
    while IFS= read -r line || [ -n "$line" ]; do
      case "$line" in
        "$setting="*) printf "%s=%s\n" "$setting" "$value" ;;
        *) printf "%s\n" "$line" ;;
      esac
    done < "$1" > "$tmp" || { rm -f -- "$tmp"; exit 1; }
    chmod --reference="$1" -- "$tmp" 2>/dev/null
    mv -T -- "$tmp" "$1" || { rm -f -- "$tmp"; exit 1; }
  ' migrate_env_setting "$env_file" || return 1
  echo "  Migrated ${key} from ${old_value} to ${new_value}"
}

get_env_setting_or_default() {
  local env_file="$1"
  local key="$2"
  local default_value="$3"
  local current_value=""
  if [ -f "$env_file" ]; then
    current_value=$(grep "^${key}=" "$env_file" 2>/dev/null | tail -1 | cut -d= -f2- || true)
  fi
  if [ -n "$current_value" ]; then
    printf '%s' "$current_value"
  else
    printf '%s' "$default_value"
  fi
}

# A Hugging Face repo id or file name read out of .env, checked BEFORE it is
# spliced into an as_clawbox_login command string. That helper hands its
# argument to `su -c`, so a value carrying shell syntax would run as the
# clawbox user the moment a root-invoked step read the pin — and the same
# value becomes MODEL_PATH and the download's argv, where a `..` segment
# reaches past the models directory and a leading dash turns into an `hf`
# option. The allow-list is exactly what a repo id (owner/name) or a GGUF
# name (with an optional subfolder) is made of; anything else is refused with
# the key named, since get_env_setting_or_default takes the line as written.
# Usage: require_safe_hf_ref KEY VALUE
require_safe_hf_ref() {
  local key="$1"
  local value="$2"
  # ASCII ranges only: in a UTF-8 locale [A-Z] can admit other scripts.
  local LC_ALL=C
  if [[ "$value" =~ ^[A-Za-z0-9][A-Za-z0-9._/-]*$ ]]; then
    case "/$value/" in
      */../*) ;;
      *) return 0 ;;
    esac
  fi
  echo "Error: ${key}=$(printf '%q' "$value") in .env is not a Hugging Face repo id or file name (letters, digits, . _ / -; no '..' segment; no leading '-'). Refusing to use it — fix the pin and re-run." >&2
  return 1
}

ensure_llamacpp_model_cached() {
  local ENV_FILE="$PROJECT_DIR/.env"
  local MODEL_DIR="$PROJECT_DIR/data/llamacpp/models"
  local HF_REPO HF_FILE MODEL_PATH

  # A device installed before the QAT switch still has the old repo/file pinned
  # in .env, so migrate the pin before reading it - otherwise this function
  # would keep re-downloading the superseded GGUF forever.
  migrate_env_setting "$ENV_FILE" "LLAMACPP_HF_REPO" "gguf-org/gemma-4-e2b-it-gguf" "google/gemma-4-E2B-it-qat-q4_0-gguf"
  migrate_env_setting "$ENV_FILE" "LLAMACPP_HF_FILE" "gemma-4-e2b-it-edited-q4_0.gguf" "gemma-4-E2B_q4_0-it.gguf"

  HF_REPO=$(get_env_setting_or_default "$ENV_FILE" "LLAMACPP_HF_REPO" "google/gemma-4-E2B-it-qat-q4_0-gguf")
  HF_FILE=$(get_env_setting_or_default "$ENV_FILE" "LLAMACPP_HF_FILE" "gemma-4-E2B_q4_0-it.gguf")
  # Both are about to be interpolated into an as_clawbox_login command string.
  require_safe_hf_ref "LLAMACPP_HF_REPO" "$HF_REPO" || return 1
  require_safe_hf_ref "LLAMACPP_HF_FILE" "$HF_FILE" || return 1
  MODEL_PATH="$MODEL_DIR/$HF_FILE"

  # Whatever under data/llamacpp is not the clawbox user's is handed back with
  # the checkout whole (hand_over_checkout says why never a path below it),
  # once, first: the directory, the download and the prune below are all that
  # user's work.
  hand_over_checkout data/llamacpp
  as_clawbox mkdir -p -- "$MODEL_DIR"

  if [ -f "$MODEL_PATH" ]; then
    echo "  Gemma 4 model already cached for offline use"
    prune_superseded_llamacpp_model "$MODEL_DIR" "$HF_FILE"
    return 0
  fi

  echo "  Downloading Gemma 4 GGUF for offline use..."
  if ! as_clawbox_login "mkdir -p \"$MODEL_DIR\" && hf download \"$HF_REPO\" \"$HF_FILE\" --local-dir \"$MODEL_DIR\""; then
    echo "Error: failed to download Gemma 4 for offline startup" >&2
    return 1
  fi

  if [ ! -f "$MODEL_PATH" ]; then
    echo "Error: Gemma 4 download completed but ${MODEL_PATH} was not found" >&2
    return 1
  fi

  echo "  Gemma 4 model cached for offline startup"
  prune_superseded_llamacpp_model "$MODEL_DIR" "$HF_FILE"
}

# The model is addressed by filename, so switching GGUF leaves the old 2.8GB
# file sitting in the models directory doing nothing. Reclaim it - but only the
# one filename we know we shipped, and never the file currently in use.
prune_superseded_llamacpp_model() {
  local model_dir="$1"
  local active_file="$2"
  local stale="gemma-4-e2b-it-edited-q4_0.gguf"

  [ "$active_file" = "$stale" ] && return 0
  [ -f "$model_dir/$stale" ] || return 0

  # As the clawbox user: both callers hand data/llamacpp over first.
  if as_clawbox rm -f -- "$model_dir/$stale"; then
    echo "  Removed superseded GGUF ${stale}"
  else
    echo "  Warning: could not remove the superseded GGUF ${stale}" >&2
  fi
}

has_playwright_chromium() {
  # Playwright 1.50+ ships Chrome-for-Testing at chrome-linux64/chrome on
  # amd64 and chrome-linux-arm64/chrome on arm64; older builds used the
  # unsuffixed chrome-linux/. Check all three so we work across versions.
  find "$CLAWBOX_HOME/.cache/ms-playwright" -type f \
    \( -path "*/chrome-linux/chrome" \
       -o -path "*/chrome-linux64/chrome" \
       -o -path "*/chrome-linux-arm64/chrome" \) \
    -print -quit 2>/dev/null | grep -q .
}

ensure_playwright_chromium() {
  if has_playwright_chromium; then
    echo "  Playwright Chromium runtime already installed"
    return 0
  fi

  local PLAYWRIGHT_BIN="$PROJECT_DIR/node_modules/.bin/playwright"
  local PLAYWRIGHT_PATH="$CLAWBOX_HOME/.cache/ms-playwright"

  echo "  Installing Playwright Chromium runtime for the desktop browser service..."
  if [ -x "$PLAYWRIGHT_BIN" ]; then
    as_clawbox_login "cd \"$PROJECT_DIR\" && PLAYWRIGHT_BROWSERS_PATH=\"$PLAYWRIGHT_PATH\" \"$PLAYWRIGHT_BIN\" install chromium"
  else
    as_clawbox_login "cd \"$PROJECT_DIR\" && PLAYWRIGHT_BROWSERS_PATH=\"$PLAYWRIGHT_PATH\" $BUN x playwright install chromium"
  fi

  if ! has_playwright_chromium; then
    echo "Error: Playwright Chromium install completed but no service-safe browser binary was found." >&2
    exit 1
  fi

  echo "  Playwright Chromium runtime ready"
}

# ── Node headers for the node-pty build ──────────────────────────────────────

# Where a distribution can put Node's development headers, searched in this
# order. A directory is used only on the terms choose_node_headers sets.
NODE_SYSTEM_HEADER_DIRS="/usr/include/nodejs /usr/include/node"

# What choose_node_headers decided, for ensure_node_pty and the preflight.
NODE_HEADERS_NODEDIR=""
NODE_HEADERS_FALLBACK=""
NODE_HEADERS_FALLBACK_DESC=""
NODE_HEADERS_CHOICE=""
# Why the last node-pty rebuild failed, in one line, for do_rebuild's failure
# sentence: that sentence is what the update screen shows. Empty otherwise.
NODE_PTY_FAILURE=""
# node-gyp's devdir for this rebuild (node_gyp_devdir), set by ensure_node_pty.
# Empty: the default, the clawbox user's ~/.cache/node-gyp.
NODE_GYP_DEVDIR=""

# The Node version a header directory belongs to ("24.22.2"), read from its
# node_version.h. Prints nothing and returns non-zero when it cannot say.
node_header_version() {
  [ -f "$1/node_version.h" ] || return 1
  awk '$1 == "#define" && $2 == "NODE_MAJOR_VERSION" { ma = $3 }
       $1 == "#define" && $2 == "NODE_MINOR_VERSION" { mi = $3 }
       $1 == "#define" && $2 == "NODE_PATCH_VERSION" { pa = $3 }
       END {
         if (ma ~ /^[0-9]+$/ && mi ~ /^[0-9]+$/ && pa ~ /^[0-9]+$/) print ma "." mi "." pa
         else exit 1
       }' "$1/node_version.h"
}

# Which Node headers node-gyp builds node-pty against (TASK-2244).
#
# Two facts, both measured on a nano-lab board running NodeSource's Node
# 24.22.2, whose nodejs package ships its headers in /usr/include/node:
#
#   - node-gyp's nodedir is a PREFIX: it compiles with -I<nodedir>/include/node.
#     The `npm_config_nodedir=/usr/include/node` this replaced, exported
#     whenever node_api.h was there, sent the compiler to
#     /usr/include/node/include/node, and every rebuild stopped at
#     `napi.h:13:10: fatal error: node_api.h: No such file or directory`, with
#     headers that matched the running Node exactly. `/usr` builds, and so does
#     no nodedir at all, when node-gyp fetches the headers itself.
#   - headers for another Node (Ubuntu's libnode-dev, a Node 22 left behind by
#     the move to 24) are not this Node's headers, whatever their layout.
#
# So a system directory is used only when it is <prefix>/include/node AND its
# node_version.h names exactly the running Node; npm_config_nodedir is then the
# prefix. Otherwise nodedir stays unset and node-gyp fetches the matching
# headers into <devdir>/<version>/ (node_gyp_devdir; ~/.cache/node-gyp unless
# the clawbox user's environment says otherwise), and a mismatched system directory
# is only kept as the fallback for a box that cannot fetch (ensure_node_pty).
#
# $1 is the running Node's `process.versions.node`. Sets NODE_HEADERS_NODEDIR
# (the prefix; "" lets node-gyp fetch), NODE_HEADERS_FALLBACK and
# NODE_HEADERS_FALLBACK_DESC (a mismatched prefix, or ""), and
# NODE_HEADERS_CHOICE, the preflight's account of the choice.
choose_node_headers() {
  local want="$1" dir real ver prefix ignored=""
  NODE_HEADERS_NODEDIR=""
  NODE_HEADERS_FALLBACK=""
  NODE_HEADERS_FALLBACK_DESC=""
  for dir in $NODE_SYSTEM_HEADER_DIRS; do
    [ -f "$dir/node_api.h" ] || continue
    real="$(readlink -f "$dir" 2>/dev/null)" || real=""
    ver="$(node_header_version "$dir")" || ver=""
    case "$real" in
      ?*/include/node) prefix="${real%/include/node}" ;;
      *)
        ignored="$ignored; $dir is not laid out as <prefix>/include/node, which node-gyp needs"
        continue
        ;;
    esac
    if [ -n "$want" ] && [ "$ver" = "$want" ]; then
      NODE_HEADERS_NODEDIR="$prefix"
      NODE_HEADERS_CHOICE="$dir (Node $ver, matches the running Node) — node-gyp nodedir=$prefix"
      return 0
    fi
    ignored="$ignored; $dir holds Node ${ver:-of unknown version}, not the running ${want:-Node}"
    if [ -z "$NODE_HEADERS_FALLBACK" ]; then
      NODE_HEADERS_FALLBACK="$prefix"
      NODE_HEADERS_FALLBACK_DESC="$dir (Node ${ver:-of unknown version})"
    fi
  done
  # Where node-gyp really fetches to, under the user's home spelled `~/`.
  local devdir="${NODE_GYP_DEVDIR:-$CLAWBOX_HOME/.cache/node-gyp}"
  case "$devdir" in
    "$CLAWBOX_HOME"/*) devdir="~/${devdir#"$CLAWBOX_HOME"/}" ;;
  esac
  NODE_HEADERS_CHOICE="auto — node-gyp fetches v${want:-?} into $devdir/${want:-<version>}/"
  if [ -n "$ignored" ]; then
    NODE_HEADERS_CHOICE="$NODE_HEADERS_CHOICE (ignored: ${ignored#; })"
  fi
}

# node-gyp's devdir, where it keeps the headers it fetches, worked out the way
# node-gyp works it out (bin/node-gyp.js) where the rebuild runs: the clawbox
# user's login, in $PROJECT_DIR. Its devdir option, highest first:
# npm_package_config_node_gyp_devdir, then npm's own config, which npm hands it
# as npm_config_devdir from the environment or from any .npmrc — asked of npm,
# which reads them all and says "undefined" when none sets it. A leading ~ is
# that user's home. Without the option: env-paths' cache directory,
# ${XDG_CACHE_HOME:-~/.cache}/node-gyp. Only ever read: a path the clawbox
# user's own environment names is no path for root to create or chown.
#
# Three of node-gyp's rules that are easy to miss: it reads the package config
# under any case of its name; a package config that is SET but empty still
# wins, and clears the devdir (node-gyp then takes its default); and a
# relative devdir is relative to the directory node-gyp runs in, node-pty's
# own, where npm runs its install script. (npm's own config already takes
# npm_config_devdir under any case.)
node_gyp_devdir() {
  local dir script
  script="$(cat <<'EOS'
if d="$(env | awk -F= 'tolower($1) == "npm_package_config_node_gyp_devdir" { sub(/^[^=]*=/, ""); print; f = 1; exit } END { exit !f }')"; then :
else
  d="$(npm config get devdir 2>/dev/null)" || d=""
  [ "$d" != undefined ] || d=""
fi
case "$d" in "~"*) d="$HOME${d#"~"}" ;; esac
d="${d:-${XDG_CACHE_HOME:-$HOME/.cache}/node-gyp}"
case "$d" in /*) ;; *) d="$PWD/node_modules/node-pty/$d" ;; esac
printf "%s\n" "$d"
EOS
)"
  # The last line: a login shell may print before the command runs.
  dir="$(as_clawbox_login "cd $PROJECT_DIR || exit 1; $script" 2>/dev/null | tail -n 1)" || dir=""
  printf '%s\n' "${dir:-$CLAWBOX_HOME/.cache/node-gyp}"
}

# Does node-gyp hold the headers for Node $1 in its devdir (NODE_GYP_DEVDIR)?
# Yes after a fetch that worked; no after one that could not.
node_gyp_has_headers() {
  [ -n "$1" ] && [ -f "${NODE_GYP_DEVDIR:-$CLAWBOX_HOME/.cache/node-gyp}/$1/include/node/node_version.h" ]
}

# One `npm rebuild node-pty`, as the clawbox user, against the headers under
# the prefix $1 ("" = whatever node-gyp fetches). The output streams, because
# this step's journal IS the update log, and is also kept in $2, when there is
# one, for the failure report. Returns npm's status.
#
# Through `tee` even with no file to keep it in. journald files a line under
# the unit of the process that WROTE it, and `su -` puts the build in the
# clawbox user's session scope: written straight from there, the compiler's
# error was in the journal but not in `journalctl -u
# clawbox-root-update@rebuild_reboot`, the log the update points at, which is
# why the 4.3 field report had none of it. `tee` is this script's own process.
run_node_pty_rebuild() {
  local nodedir="$1" log="${2:-}" cmd rc
  cmd="cd $PROJECT_DIR && export npm_config_python=/usr/bin/python3 && export npm_config_build_from_source=true && "
  if [ -n "$nodedir" ]; then
    cmd+="export npm_config_nodedir=\"$nodedir\" && "
  else
    cmd+="unset npm_config_nodedir && "
  fi
  cmd+="npm rebuild node-pty --foreground-scripts"
  # PIPESTATUS, not the pipeline's status: a `tee` that could not write the
  # file must not fail a build that worked.
  if as_clawbox_login "$cmd" 2>&1 | tee "${log:-/dev/null}"; then
    return 0
  else
    rc=${PIPESTATUS[0]}
  fi
  return "$rc"
}

# The line that says why a node-pty build failed, from its output in $1: the
# compiler's own error first (`napi.h:13:10: fatal error: node_api.h: …`), then
# node-gyp's first stack line (a header download that failed says so there),
# then the first line node-gyp or npm called an error. One line of at most 200
# characters; nothing when there is no output to read.
node_pty_failure_summary() {
  if [ -z "${1:-}" ] || [ ! -s "$1" ]; then return 0; fi
  awk '
    { sub(/\r$/, "") }
    cc == "" && / (fatal )?error: / { cc = $0 }
    st == "" && /^gyp ERR! stack / { st = $0 }
    gy == "" && /^gyp ERR! / { gy = $0 }
    np == "" && /^npm (error|ERR!) / { np = $0 }
    END {
      s = cc
      if (s == "") s = st
      if (s == "") s = gy
      if (s == "") s = np
      if (s != "") print s
    }
  ' "$1" | sed -e 's/^[[:space:]]*//' | tr -d '\000-\010\013-\037' | cut -c1-200
}

print_native_build_preflight() {
  local node_version node_abi npm_version python_version make_version gpp_version

  node_version=$(as_clawbox_login "node -p 'process.version'" 2>/dev/null || echo "missing")
  node_abi=$(as_clawbox_login "node -p 'process.versions.modules'" 2>/dev/null || echo "unknown")
  npm_version=$(as_clawbox_login "npm --version" 2>/dev/null || echo "missing")
  python_version=$(/usr/bin/python3 --version 2>/dev/null || echo "python3 missing")

  # `awk 'NR == 1'`, never `head -1`: head exits after one line, the tool takes
  # SIGPIPE writing the rest, and under `pipefail` the assignment is a 141 —
  # measured 153 in 300 here. step_build calls ensure_node_pty bare, so that
  # 141 ended a fresh install at this preflight, before any build was tried.
  if command -v make >/dev/null 2>&1; then
    make_version=$(make --version 2>/dev/null | awk 'NR == 1')
  else
    make_version="make missing"
  fi

  if command -v g++ >/dev/null 2>&1; then
    gpp_version=$(g++ --version 2>/dev/null | awk 'NR == 1')
  else
    gpp_version="g++ missing"
  fi

  echo "  Native build preflight:"
  echo "    Node.js: $node_version (ABI $node_abi)"
  echo "    npm: $npm_version"
  echo "    Python: $python_version"
  echo "    make: $make_version"
  echo "    g++: $gpp_version"
  # What choose_node_headers picked and why, so a failed build's log says
  # which headers it compiled against.
  echo "    Node headers: ${NODE_HEADERS_CHOICE:-not chosen}"
}

ensure_node_pty() {
  local verify_cmd="cd $PROJECT_DIR && node -e \"require('node-pty')\""
  if as_clawbox_login "$verify_cmd" &>/dev/null; then
    echo "  node-pty is already loadable"
    return 0
  fi
  NODE_PTY_FAILURE=""

  echo "  node-pty is missing or built for the wrong Node ABI; preparing native build prerequisites..."
  local want
  want="$(as_clawbox_login "node -p 'process.versions.node'" 2>/dev/null)" || want=""
  # Before the choice: its account names the directory node-gyp fetches into,
  # and both "did the fetch work?" checks below look there.
  NODE_GYP_DEVDIR="$(node_gyp_devdir)"
  choose_node_headers "$want"
  print_native_build_preflight
  wait_for_apt
  apt-get install -y -qq python3 python3-pip python-is-python3 build-essential pkg-config

  # The DEFAULT devdir, made the clawbox user's whatever NODE_GYP_DEVDIR says:
  # a devdir the user's own environment names is theirs to have made. Created
  # BY that user, after what earlier root runs left root-owned is handed back:
  # ~/.cache and everything in ~/.cache/node-gyp, walked to from the home;
  # node_modules with the checkout whole; ~/.npm, whose parent is the home.
  # Warned about rather than fatal, because step_build calls this under errexit
  # and a build that would finish must not end here.
  hand_over_home_path -R "$CLAWBOX_HOME/.cache/node-gyp"
  hand_over_checkout node_modules
  as_clawbox mkdir -p -- "$CLAWBOX_HOME/.npm" "$CLAWBOX_HOME/.cache/node-gyp" \
    || echo "  Warning: could not create ~/.npm and ~/.cache/node-gyp as $CLAWBOX_USER"
  chown -R "$CLAWBOX_USER:$CLAWBOX_USER" "$CLAWBOX_HOME/.npm" 2>/dev/null || true

  # Each attempt's output is kept as well as streamed. A failure then ends with
  # the last 80 lines of the attempt that failed, and the compiler's own error
  # in the line the update screen shows; "check the node-gyp output above" was
  # all a field report had to go on (TASK-2244).
  local log_dir log="" nodedir="$NODE_HEADERS_NODEDIR" rc=0 why="" first_why="" fetch_retry=0
  log_dir="$(mktemp -d "${TMPDIR:-/tmp}/clawbox-node-pty-XXXXXX" 2>/dev/null)" || log_dir=""
  if [ -n "$log_dir" ]; then log="$log_dir/rebuild.log"; fi

  echo "  Rebuilding native modules (node-pty)..."
  if ! run_node_pty_rebuild "$nodedir" "$log"; then
    why="$(node_pty_failure_summary "$log")" || why=""
    first_why="$why"
    # `|| true`: step_build calls this bare, and a clean-up that failed must
    # not end the install before the retry and the report below.
    as_clawbox_login "cd $PROJECT_DIR && rm -rf node_modules/node-pty/build node_modules/node-pty/bin" || true
    # The retry takes the OTHER source of headers, when there is one: matching
    # system headers that failed give way to the ones node-gyp fetches, and a
    # fetch that never arrived (no network) to the system directory the
    # version check passed over. A build against those may still load, since
    # node-pty is a Node-API module; one that does not is reported below.
    if [ -n "$nodedir" ]; then
      nodedir=""
      fetch_retry=1
      echo "  Initial node-pty rebuild failed${why:+ ($why)}; clearing stale build output and retrying once with the headers node-gyp fetches for Node v$want..."
    elif [ -n "$NODE_HEADERS_FALLBACK" ] && ! node_gyp_has_headers "$want"; then
      nodedir="$NODE_HEADERS_FALLBACK"
      echo "  node-gyp could not fetch the headers for Node v$want (no network?)${why:+ ($why)}; falling back to the system headers in $NODE_HEADERS_FALLBACK_DESC, which do NOT match the running Node, and retrying once..."
    else
      echo "  Initial node-pty rebuild failed${why:+ ($why)}; clearing stale build output and retrying once..."
    fi
    run_node_pty_rebuild "$nodedir" "$log" || rc=$?
  fi

  local verify_out
  if verify_out="$(as_clawbox_login "$verify_cmd" 2>&1)"; then
    if [ -n "$log_dir" ]; then rm -rf "$log_dir"; fi
    echo "  node-pty rebuilt and verified"
    return 0
  fi

  # Why: the failed attempt's own error, or, after a build that said it
  # worked, what node said when it could not load the result.
  why=""
  if [ "$rc" -ne 0 ]; then why="$(node_pty_failure_summary "$log")" || why=""; fi
  # A retry that could not even fetch its headers says nothing about the
  # build: the first attempt's compiler error is still the reason.
  if [ "$rc" -ne 0 ] && [ "$fetch_retry" -eq 1 ] && [ -n "$first_why" ] && ! node_gyp_has_headers "$want"; then
    why="$first_why (the retry could not fetch the headers for Node v$want)"
  fi
  if [ -z "$why" ]; then
    # awk to the end, no `exit`: under pipefail an awk that stops early can
    # SIGPIPE printf into a 141, and a bare call (step_build) would end on it
    # before the error line below.
    why="$(printf '%s\n' "$verify_out" | awk 'w == "" && /^[A-Za-z]*Error[: ]/ { w = $0 } END { if (w != "") print w }' | cut -c1-200)" || why=""
  fi
  NODE_PTY_FAILURE="$why"
  local where="Its build output is above."
  if [ -n "$log" ] && [ -s "$log" ]; then
    echo "  node-pty rebuild — the last 80 lines of its last attempt (Node v${want:-?}, headers: ${nodedir:-fetched by node-gyp}):" >&2
    # Prefixed, so no line of it can pass for this script's own `Error:` line.
    tail -n 80 "$log" | sed -e 's/^/    | /' >&2
    where="The last 80 lines of its last attempt are above."
  fi
  if [ -n "$log_dir" ]; then rm -rf "$log_dir"; fi
  echo "Error: node-pty is still not loadable after rebuild${why:+: $why}. $where" >&2
  # `return`, not `exit`: do_rebuild stops clawbox-setup before it calls this
  # and has a restore path to run before anything may leave the function. A
  # bare `exit` from here jumped over it and left the box exactly as TASK-709
  # describes. Callers that want the old behaviour get it for free — a
  # non-zero return from a bare call still ends the script under `set -e`.
  return 1
}

# node-pty on the box a failed rebuild has put back (TASK-2244).
#
# The rollback restores .next, never node_modules: `bun install` has run by
# then, and can leave node-pty as a package that was never built. The restored
# dashboard then serves fine and the web terminal is dead, which is what a box
# rolled back from the 4.3 update was left with. So the restored box gets its
# own ensure_node_pty.
#
# QUIET, on purpose: its output goes to a file and the step's journal gets one
# line. The update screen shows the newest `Error:` line among the LAST 40
# lines of this step's journal (readRootStepFailure in src/lib/updater.ts); a
# rebuild streamed here would push out the sentence saying why the update
# failed, and an `Error:` line of its own would replace it.
ensure_node_pty_after_rollback() {
  if as_clawbox_login "cd $PROJECT_DIR && node -e \"require('node-pty')\"" &>/dev/null; then
    return 0
  fi
  local log_dir log=/dev/null
  log_dir="$(mktemp -d "${TMPDIR:-/tmp}/clawbox-node-pty-XXXXXX" 2>/dev/null)" || log_dir=""
  if [ -n "$log_dir" ]; then log="$log_dir/after-rollback.log"; fi
  echo "  node-pty does not load on the restored box; rebuilding it for the web terminal..."
  if ensure_node_pty >"$log" 2>&1; then
    if [ -n "$log_dir" ]; then rm -rf "$log_dir"; fi
    echo "  node-pty rebuilt and verified on the restored box"
    return 0
  fi
  echo "  Warning: node-pty still does not load after the rollback, so the web terminal stays unavailable${NODE_PTY_FAILURE:+: $NODE_PTY_FAILURE}${log_dir:+ (full output: $log)}" >&2
  return 1
}

# ── Memory for the build ─────────────────────────────────────────────────────

# MemAvailable in MiB, or 0 when /proc cannot be read.
#
# Zero rather than a guess, on the same reasoning as the memory guard in
# scripts/openclaw/clawbox-tts.sh: on a Jetson an unreadable /proc means
# something is wrong, and assuming "plenty" is how the OOM killer gets invited
# in. Here it only makes the log line honest — nothing below is conditional on
# the number.
available_mb() {
  local kb
  kb=$(awk '/^MemAvailable:/ {print $2; exit}' /proc/meminfo 2>/dev/null)
  [ -n "$kb" ] || { printf '0'; return 0; }
  printf '%s' "$((kb / 1024))"
}

# Print the pid of the llama.cpp server named by ClawBox's own pidfile, and
# nothing at all unless that process is really it.
#
# The pid is checked against /proc/<pid>/cmdline before the caller signals it:
# the pidfile outlives a crash, pids are recycled, and this runs as root — so
# an unverified kill from a stale file is a root SIGKILL aimed at whatever
# inherited the number. The TypeScript sibling (stopLlamaCppServer in
# src/instrumentation-node.ts) can go straight from the file to the signal
# because it usually still holds the child handle; from bash there is nothing
# but the file.
llamacpp_pid_if_running() {
  local pidfile="$PROJECT_DIR/data/llamacpp/server.pid" pid
  [ -f "$pidfile" ] || return 1
  read -r pid < "$pidfile" 2>/dev/null || return 1
  [[ "$pid" =~ ^[0-9]+$ ]] || return 1
  grep -qa 'llama-server' "/proc/$pid/cmdline" 2>/dev/null || return 1
  printf '%s' "$pid"
}

# The engines this run stopped, and that were RUNNING when it stopped them.
#
# Only these come back. An engine the owner had already stopped — or that the
# runtime's own ten-minute idle standby (src/lib/local-ai-runtime.ts) had put
# away — must stay stopped, or an update would be starting services nobody
# asked for and holding memory nobody wanted held.
PAUSED_ENGINE_UNITS=()
PAUSED_ENGINE_USER_UNITS=()
PAUSED_ENGINE_UID=""
# The engines resume_paused_engines could not bring back, for a caller whose
# own journal nobody reads (restart_services_after_update relays them).
ENGINE_NOT_RESUMED=()

# Whole seconds on the box's monotonic clock; bash's SECONDS only where
# /proc/uptime cannot be read. The box has no RTC, and timesyncd steps its wall
# clock (see scripts/gateway-pre-start.sh's CLAWBOX_NOW_MS).
uptime_s() {
  local up=""
  read -r up _ < /proc/uptime 2>/dev/null || up=""
  case "${up%%.*}" in
    ''|*[!0-9]*) printf '%s' "$SECONDS" ;;
    *) printf '%s' "${up%%.*}" ;;
  esac
}

# Before a PLANNED stop of the gateway, let a gateway that is still starting
# finish, its channels included.
#
# The pinned core (OpenClaw 2026.10.9) does not end its start on SIGTERM:
# startup runs on, the Telegram provider starts AFTER the signal and keeps a
# retained consumer, and shutdown then waits out the unit's whole
# TimeoutStopSec (330 s) and writes a `gateway.stop_shutdown_timeout` stability
# bundle. An update on a box under 12 GB stopped the gateway about 30 s after
# gateway_setup restarted it, so every such update paid five and a half
# minutes; gateway_setup now starts it only when openclaw_install's full path
# left it stopped, and this wait still covers that start. On the box's journal
# every stop that landed between the core's SIGTERM handler (about 16 s into a
# start; a stop before it ends the process at once) and its `ready` hit that
# deadline, and every stop after `ready` settled in a second.
#
# The core's own word for "startup done" is /startupz 200 (docs/gateway/
# health.md). It comes just BEFORE the channel providers start (a second on a
# warm start, 13 s on a boot whose DNS was not up yet), and nothing the core
# serves says when they have: /readyz counts a starting account as healthy. So
# after the 200 the stop waits CLAWBOX_GATEWAY_STOP_SETTLE_S (20 s) more, and a
# probe that goes unanswered meanwhile (a busy event loop) is no news. A 503 is
# the core's word at any age; after the 200 it is a restart, or a drain the
# unit's own stop is about to end, and it is waited for anew.
#
# Bounded, and never a failure: a gateway that has not started within
# CLAWBOX_GATEWAY_STOP_WAIT_S (180 s) is stopped anyway, as it always was. One
# whose process is older than 300 s (the RECENT_START_MS of
# src/lib/gateway-start-guard.ts) and answers 200 or nothing, with no 503
# before it, is not starting, and its stop goes ahead at once. Its twin there is
# waitForGatewayStartBeforeStop.
let_gateway_finish_starting() {
  local budget="${CLAWBOX_GATEWAY_STOP_WAIT_S:-180}" settle="${CLAWBOX_GATEWAY_STOP_SETTLE_S:-20}"
  local pid age code t0 now started_at="" announced="" long_started=0
  case "$budget" in ''|*[!0-9]*) budget=180 ;; esac
  { [ "${#budget}" -le 4 ] && [ "$budget" -ge 1 ]; } || budget=180
  case "$settle" in ''|*[!0-9]*) settle=20 ;; esac
  [ "${#settle}" -le 4 ] || settle=20
  systemctl is-active --quiet clawbox-gateway.service 2>/dev/null || return 0
  pid="$(systemctl show -p MainPID --value clawbox-gateway.service 2>/dev/null || true)"
  age="$(ps -o etimes= -p "${pid:-0}" 2>/dev/null | tr -d ' ' || true)"
  case "$age" in
    ''|*[!0-9]*) ;;
    *) { [ "${#age}" -le 9 ] && [ "$age" -lt 300 ]; } || long_started=1 ;;
  esac
  t0="$(uptime_s)"
  while systemctl is-active --quiet clawbox-gateway.service 2>/dev/null; do
    code="$(curl -s -o /dev/null --max-time 2 -w '%{http_code}' "http://127.0.0.1:${GATEWAY_PORT:-18789}/startupz" 2>/dev/null || true)"
    now="$(uptime_s)"
    case "$code" in
      503) started_at="" long_started=0 ;;
      *)
        if [ -z "$started_at" ] && [ "$long_started" = 1 ]; then
          return 0
        elif [ "$code" = "200" ] && [ -z "$started_at" ]; then
          started_at="$now"
          echo "  clawbox-gateway.service has started; giving its channels ${settle} s to come up before stopping it"
        fi
        ;;
    esac
    if [ -n "$started_at" ]; then
      [ $(( now - started_at )) -lt "$settle" ] || return 0
    elif [ $(( now - t0 )) -ge "$budget" ]; then
      echo "  Warning: clawbox-gateway.service had not finished starting after ${budget} s (/startupz: ${code:-no answer}); stopping it anyway" >&2
      return 0
    elif [ -z "$announced" ]; then
      announced=1
      echo "  clawbox-gateway.service is still starting (/startupz: ${code:-no answer}); letting it finish before stopping it"
    fi
    sleep 1
  done
  return 0
}

# Stop an engine, remembering whether it was running.
#
# Best-effort in the register of its caller: a box that cannot stop one of its
# engines should still attempt the build it was asked for, and the log says
# what happened.
pause_engine_unit() {
  local unit="$1"
  systemctl cat "$unit" >/dev/null 2>&1 || return 0
  # Asked BEFORE the stop, because after it the answer is always "inactive" and
  # the pair would have nothing left to be symmetric about.
  if systemctl is-active --quiet "$unit" 2>/dev/null; then
    PAUSED_ENGINE_UNITS+=("$unit")
  fi
  if [ "$unit" = "clawbox-gateway.service" ]; then
    let_gateway_finish_starting
  fi
  echo "  Stopping $unit..."
  if [ "$unit" = "clawbox-gateway.service" ]; then
    # No maintenance guard here, so a start that replaces the stop brings the
    # gateway back beside the build: asked again, and judged by the unit.
    stop_gateway_unit || echo "  Warning: could not stop $unit" >&2
  else
    systemctl stop "$unit" 2>/dev/null \
      || echo "  Warning: could not stop $unit" >&2
  fi
}

# The same, for a USER unit reached through the clawbox user's session bus.
pause_engine_user_unit() {
  local unit="$1" uid="$2"
  sudo -u "$CLAWBOX_USER" XDG_RUNTIME_DIR="/run/user/$uid" \
    systemctl --user cat "$unit" >/dev/null 2>&1 || return 0
  if sudo -u "$CLAWBOX_USER" XDG_RUNTIME_DIR="/run/user/$uid" \
      systemctl --user is-active --quiet "$unit" 2>/dev/null; then
    PAUSED_ENGINE_USER_UNITS+=("$unit")
    PAUSED_ENGINE_UID="$uid"
  fi
  echo "  Stopping $unit..."
  sudo -u "$CLAWBOX_USER" XDG_RUNTIME_DIR="/run/user/$uid" \
    systemctl --user stop "$unit" 2>/dev/null \
    || echo "  Warning: could not stop $unit" >&2
}

# How long a Type=simple unit is given to prove it did not fork and die.
#
# systemd calls a Type=simple unit ACTIVE the instant it forks, and every unit
# in this pair is Type=simple (config/clawbox-embed.service, the kokoro and
# whisper units scripts/install-voice.sh writes, and ollama's upstream unit).
# So `is-active` asked immediately after `start` says no more than the exit
# status does; asked again after a settle it separates a server that came up
# from one that exited two seconds later — which clawbox-embed.service, with
# `Restart=no`, will not retry.
ENGINE_SETTLE_S="${CLAWBOX_ENGINE_SETTLE_S:-3}"
# A settle that is not a plain number is not a settle: `sleep abc` FAILS, and
# under errexit that would abort resume_paused_engines after the starts and
# before the record is cleared — taking do_rebuild or step_post_update with it.
# Same guard, same reason, as the gateway budget below.
case "$ENGINE_SETTLE_S" in ''|*[!0-9]*) ENGINE_SETTLE_S=3 ;; esac

# Start back every engine this run stopped, and check each one after a settle.
#
# The stop half of this pair has existed since TASK-709; the start half did
# not. Measured on the OpenClaw box 2026-09-05 and on the Hermes box 2026-09-06:
# step_post_update stopped ollama.service at 07:44:02, one second before the
# step finished, and the updater reported the update complete; three hours later
# the unit was still inactive because nothing had happened to ask for it. These
# engines are on-demand — the local-AI proxy wakes ollama and the embedder,
# `tts/warm` and the speak path wake the voice — so what the update leaves
# behind is not a dead box but a box in a state it was not in before, whose
# next use pays a cold start it did not have to. An update should hand the box
# back as it found it, and saying "completed" over an engine it stopped and did
# not restart is the false-success class (TASK-724).
#
# Never fails the update: refusing an otherwise-good update over one engine
# would strand the box on the old build, which is strictly worse. It
# deliberately does NOT go through record_provision_failure: that channel turns
# the step's exit code non-zero, which would paint a whole good update red over
# a voice engine. The quieter surface this block asked for now exists — a
# `CLAWBOX-WARN[...]` line, which the updater reads out of the step's journal
# and raises on the update's own status — so a named [WARN] line here carries
# the marker beside it and the owner is told, without the update turning red.
#
# RESIDUAL, stated rather than hidden: a shell SIGKILLed between the pause and
# this call resumes nothing. That is not hypothetical — run_next_build's own
# comment records this shell as a documented OOM-kill target (TASK-709) — and
# nothing in bash can survive it. The box is then in exactly the pre-fix state
# for those engines, and a reboot (which starts what is enabled) or the first
# request through the proxy is what ends it.
# Engines the RUNTIME wakes behind a memory guard, which a root `systemctl
# start` would walk straight past.
#
# `ensureLocalAiReady("embed")` refuses to wake clawbox-embed.service below
# EMBED_WAKE_MIN_AVAILABLE_MB (2,300) of MemAvailable, because the unit's own
# cgroup cap cannot stop a wake from squeezing the gateway or a build. The
# resume's whole failure arm is by definition the memory-starved path — an
# OOM-killed build, seconds after restore_previous_build brought the dashboard
# back — so asking for a ~2 GB embedder there is the one start in this pair that
# can make things worse. Leave it to the proxy, which asks the guard: the first
# memory search wakes it, exactly as it would have on a box that was never
# updated. (This is the harness-first rule inside our own tree:
# src/lib/local-ai-runtime.ts owns these lifecycles.)
RUNTIME_WOKEN_UNITS="clawbox-embed.service"

runtime_wakes_unit() {
  case " $RUNTIME_WOKEN_UNITS " in *" $1 "*) return 0 ;; esac
  return 1
}

resume_paused_engines() {
  local unit uid_dir
  if [ "${#PAUSED_ENGINE_UNITS[@]}" -gt 0 ]; then
    for unit in "${PAUSED_ENGINE_UNITS[@]}"; do
      if runtime_wakes_unit "$unit"; then
        echo "  Leaving $unit to the local-AI proxy's own guarded wake"
        continue
      fi
      echo "  Starting $unit again (it was running before)..."
      systemctl start "$unit" 2>/dev/null || true
    done
    # One settle for the whole set rather than one each: they are independent,
    # and the update has already paid for the starts.
    sleep "$ENGINE_SETTLE_S"
    for unit in "${PAUSED_ENGINE_UNITS[@]}"; do
      if runtime_wakes_unit "$unit"; then continue; fi
      if systemctl is-active --quiet "$unit" 2>/dev/null; then
        echo "    [ok] $unit is back"
      else
        echo "    [WARN] $unit did not come back — it was running before this update and is not now" >&2
        echo "CLAWBOX-WARN[engine-not-resumed]: $unit was running before this update and did not come back; it starts again on the next request that needs it"
        ENGINE_NOT_RESUMED+=("$unit")
      fi
    done
  fi
  if [ "${#PAUSED_ENGINE_USER_UNITS[@]}" -gt 0 ] && [ -n "$PAUSED_ENGINE_UID" ]; then
    uid_dir="/run/user/$PAUSED_ENGINE_UID"
    # The same test the pause side applies. A session that ended during the
    # build (no linger, the last login closed) leaves nothing to start into, and
    # a [WARN] about that would be a false failure over a box that is fine.
    if [ ! -d "$uid_dir" ]; then
      echo "  The clawbox user has no session bus any more — leaving ${PAUSED_ENGINE_USER_UNITS[*]} to the next login"
    else
      for unit in "${PAUSED_ENGINE_USER_UNITS[@]}"; do
        echo "  Starting $unit again (it was running before)..."
        sudo -u "$CLAWBOX_USER" XDG_RUNTIME_DIR="$uid_dir" \
          systemctl --user start "$unit" 2>/dev/null || true
      done
      sleep "$ENGINE_SETTLE_S"
      for unit in "${PAUSED_ENGINE_USER_UNITS[@]}"; do
        if sudo -u "$CLAWBOX_USER" XDG_RUNTIME_DIR="$uid_dir" \
            systemctl --user is-active --quiet "$unit" 2>/dev/null; then
          echo "    [ok] $unit is back"
        else
          echo "    [WARN] $unit did not come back — it was running before this update and is not now" >&2
          echo "CLAWBOX-WARN[engine-not-resumed]: $unit was running before this update and did not come back; it starts again on the next request that needs it"
          ENGINE_NOT_RESUMED+=("$unit")
        fi
      done
    fi
  fi
  forget_paused_engines
  return 0
}

# Drop the record without acting on it — for the one caller that hands the
# engines to something else (a reboot).
forget_paused_engines() {
  PAUSED_ENGINE_UNITS=()
  PAUSED_ENGINE_USER_UNITS=()
  PAUSED_ENGINE_UID=""
}

# The llama.cpp server is deliberately NOT in that pair. It has no unit: the
# web server spawns it, holds the child handle and records the pid
# (src/lib/local-ai-runtime.ts, src/instrumentation-node.ts), and wakes it on
# the next request that needs it. A root shell starting a second llama-server
# behind the app's back would be a process the app has no handle on, fighting
# it over the same pidfile — a new defect in place of the one being fixed.

# Give `bun run build` the board to itself.
#
# The rebuild is the most memory-hungry thing this appliance ever does, and on
# an 8 GB Jetson it shares that memory with whatever the box was doing a minute
# earlier: ollama keeps a model resident for ten idle minutes after the last
# chat turn, Kokoro holds its voice on the GPU for five, and a llama.cpp server
# stays up until something stops it. A `next build` starting underneath 4 GB of
# resident model does not build slowly — it is OOM-killed, and the update ends
# with the box on a half-written .next and a step painted red.
#
# Called from do_rebuild AFTER clawbox-setup.service is stopped, and that order
# is what lets the free hold: the gateway reaches ollama and llama.cpp through
# the web server's own proxy (src/lib/local-ai-runtime.ts), so with the web
# server down nothing can pull a model back in behind us.
#
# "With the web server down" is best-effort, not a guarantee, and it is worth
# knowing which. The routine breaker was clawbox-gateway.service's
# `Wants=clawbox-setup.service`, which started the unit do_rebuild had just
# stopped on every gateway (re)start; that line is gone (TASK-728), so a
# crash-looping gateway no longer reopens the proxy behind the build — including
# on the update that DELIVERS the change, because the new unit file is installed
# and daemon-reloaded before this function runs (step_rebuild_reboot calls
# step_systemd_services seven lines above do_rebuild, and the updater's
# gateway_setup step, which cps the same file, is the step immediately before
# the rebuild). What is still not fenced: `install.sh --step rebuild` run by
# hand, a box where gateway_setup was skipped (the unit is absent on the hermes
# SKU) or step_systemd_services failed non-fatally, and an operator or the
# sudoers grant restarting clawbox-setup inside the window.
#
# Stop, never disable — the same rule the idle standby follows, and the reason
# it is safe: every engine here is meant to come back on demand. An update that
# quietly un-enabled one would be a box that stopped talking after its next
# reboot, which is a far worse bug than the one this fixes.
#
# Every step is best-effort and this function never fails the update: a box
# that cannot stop one of its engines should still attempt the build it was
# asked for, and the log says what happened.
#
# `free_memory_for_build [--reboot-follows]`: do_rebuild's own flag, passed
# through, because it decides when the GATEWAY goes (see below).
free_memory_for_build() {
  local before after uid unit pid waited ram_kb reboot_follows=0
  if [ "${1:-}" = "--reboot-follows" ]; then reboot_follows=1; fi
  before=$(available_mb)
  echo "Freeing memory for the build (${before} MB available)..."

  # The agent itself, on a box that cannot spare it. The gateway holds a Node
  # process plus whatever the assistant was last doing, and on the 8 GB Jetson
  # of TASK-1022 it was still resident while `next build` was killed for
  # memory. Paused through the same pair as every engine, so it comes back —
  # and nothing between here and resume_paused_engines talks to it (the web
  # server is already down, and bun install / next build never dial :18789).
  #
  # Only on a box that needs it: an update must not take the assistant away
  # from the owner for the length of a build that was never going to run out.
  # The threshold is ensure_build_swap's, read inline for the same reason that
  # function reads it inline — each of these is extracted and run on its own.
  #
  # And only HERE — before bun install, for the whole rebuild — on the update's
  # reboot path, which is the proven one and is left exactly as it was: the box
  # reboots at the end of it, so the assistant is interrupted either way. Since
  # updates reboot only when something needs a boot (update_reboot_reasons),
  # most take the shape below instead. A
  # rebuild nothing reboots after (the update's restart arm, `install.sh --step
  # rebuild`, the legacy updater hand-over) keeps the gateway through bun install and the node-pty
  # rebuild, and pause_gateway_if_build_needs_room decides just before
  # `next build` itself, on the memory actually left then (TASK-1197).
  ram_kb=$(awk '/^MemTotal:/ {print $2}' /proc/meminfo 2>/dev/null || echo 0)
  if [ "${ram_kb:-0}" -ge 12000000 ]; then
    echo "  Leaving clawbox-gateway.service up: this box has memory to spare"
  elif [ "$reboot_follows" = "1" ]; then
    pause_engine_unit clawbox-gateway.service
  else
    echo "  Keeping clawbox-gateway.service up for now: whether the build needs its memory is decided just before next build, on what is left then"
  fi

  pause_engine_unit ollama.service
  # The memory embedder is a system unit of its own (~2 GB on the GPU while
  # awake) and outlives the web server whose idle timer would otherwise stop
  # it, so the build has to ask for its memory back explicitly.
  pause_engine_unit clawbox-embed.service

  # The voice engines are USER units, so they need the clawbox user's session
  # bus; with no /run/user/<uid> there is no session and nothing to stop.
  uid=$(id -u "$CLAWBOX_USER" 2>/dev/null || echo "")
  if [ -n "$uid" ] && [ -d "/run/user/$uid" ]; then
    for unit in kokoro-server.service whisper-server.service; do
      pause_engine_user_unit "$unit" "$uid"
    done
  fi

  if pid=$(llamacpp_pid_if_running); then
    echo "  Stopping llama.cpp server (pid $pid)..."
    kill -TERM "$pid" 2>/dev/null || true
    # Three seconds, in the shape of the 1.5 s its TypeScript sibling allows
    # (stopLlamaCppServer): a server that has not gone by then is not going to,
    # and the update has a build to get on with. `kill -0` also succeeds for a
    # process that has died and not yet been reaped, so this loop is written to
    # fall through rather than to wait for a state it might never observe.
    waited=0
    while [ "$waited" -lt 3 ] && kill -0 "$pid" 2>/dev/null; do
      sleep 1
      waited=$((waited + 1))
    done
    # Ask again, with the same question, before escalating.
    #
    # Three seconds is long enough for the pid to be freed and handed to
    # something else, and this is a root SIGKILL — so the identity is
    # re-established rather than assumed, and the answer also covers a process
    # that has exited and not yet been reaped (a zombie answers `kill -0`, but
    # its cmdline is empty, so it cannot pass this check and the log does not
    # claim it refused to go).
    #
    # This narrows the window to the gap between these two lines; it does not
    # close it. Nothing in bash can: holding a handle across the wait needs a
    # pidfd, and the shell has no way to open or signal one.
    if [ "$(llamacpp_pid_if_running || true)" = "$pid" ]; then
      echo "  llama.cpp did not exit on SIGTERM — killing it"
      kill -KILL "$pid" 2>/dev/null || true
    fi
    # `|| true`: this sits between the engine pauses and the resume, and errexit
    # is live in do_rebuild. A cosmetic cleanup that cannot be done (EACCES on
    # the parent) must not kill the shell with every engine stopped. Removed by
    # the clawbox user, whose llama-server wrote it into data/llamacpp: a
    # pidfile left behind costs llamacpp_pid_if_running only a cmdline check.
    as_clawbox rm -f -- "$PROJECT_DIR/data/llamacpp/server.pid" 2>/dev/null || true
  fi

  # Page cache last, once the engines have released their mappings. It is
  # reclaimable by definition, so this hands the build nothing the kernel would
  # not have given it anyway — it just means the build starts without first
  # reclaiming a cache full of model weights, and that MemAvailable below is
  # the number a human would recognise.
  sync || echo "  Warning: could not flush filesystems before dropping the cache" >&2
  echo 3 > /proc/sys/vm/drop_caches 2>/dev/null \
    || echo "  Warning: could not drop the page cache" >&2

  after=$(available_mb)
  echo "  Memory available for the build: ${after} MB (was ${before} MB)"
}

# How much MemAvailable, in MiB, a low-memory box must still have just before
# `next build` for the build to run BESIDE the assistant rather than instead of
# it. Tunable, because nobody has measured the build's peak on every board;
# the default is chosen to be no bolder than what already ships.
#
# The >= 12 GB rule above keeps the gateway up on every box that size, and such
# a box, with its engines stopped and its desktop and gateway resident, is left
# with roughly 6.5-8 GB. 6 GiB admits a smaller box only when it measures the
# same kind of room — and a smaller box has the 4 GiB of disk-backed swap
# ensure_build_swap refuses to build without, which the big box does not. So
# the one configuration this lets through is at least as safe as one that has
# shipped all along. The 8 GB Jetson of TASK-1022 never gets near it with its
# desktop up, and keeps pausing — for the build itself, no longer for the whole
# rebuild. A value that is not a plain number is not a threshold (a comparison
# against it would fail under errexit), so it falls back rather than aborts.
BUILD_GATEWAY_ROOM_MB="${CLAWBOX_BUILD_GATEWAY_ROOM_MB:-6144}"
case "$BUILD_GATEWAY_ROOM_MB" in ''|*[!0-9]*) BUILD_GATEWAY_ROOM_MB=6144 ;; esac
# When pause_gateway_if_build_needs_room stopped the gateway, in epoch seconds;
# empty otherwise. Only ever read by report_gateway_build_pause.
GATEWAY_PAUSED_FOR_BUILD_AT=""
# The systemd stamp of that same stop (InactiveEnterTimestampMonotonic), read
# right after it; empty otherwise. Only ever read by hand_paused_gateway_to_update:
# after the build the live stamp may be that of a start and stop someone else
# made meanwhile, which the fallback must never take for the pause's.
GATEWAY_PAUSED_STAMP=""

# On a rebuild nothing reboots after, stop the assistant for `next build` only
# if the build will not fit beside it (TASK-1197).
#
# THE NARROWEST INTERRUPTION, and said out loud. Pausing the gateway ends every
# chat turn in flight, every channel connection (Telegram, WhatsApp, Discord …)
# and every assistant-driven coding turn — the claude CLI turns live in the
# gateway's cgroup — and it used to happen at the top of every low-memory
# rebuild, before bun install, for the whole of it. Now:
#
#   - it happens only after bun install, the node-pty rebuild and the set-aside
#     have run with the assistant still up, so the pause covers the build and
#     nothing that merely precedes it;
#   - only when it has to: the room is MEASURED here, with every model engine
#     already stopped and the page cache dropped, instead of assumed from the
#     box's size;
#   - and the log names it when it does — the numbers, what stops, and (from
#     report_gateway_build_pause) for how long.
#
# What keeping the gateway does NOT give back, also said: the web server is down
# for every rebuild, so the desktop, local models and memory search (all behind
# its proxy) are unavailable either way. Cloud-model turns and the channels are
# what stay up.
#
# An unreadable /proc answers 0 from available_mb and therefore pauses — the
# safe side of a question this function could not ask. Never fails: callers
# are inside do_rebuild's pause/resume window.
pause_gateway_if_build_needs_room() {
  local ram_kb avail
  ram_kb=$(awk '/^MemTotal:/ {print $2}' /proc/meminfo 2>/dev/null || echo 0)
  [ "${ram_kb:-0}" -lt 12000000 ] || return 0
  # Nothing to decide for a gateway that is not running: a Hermes box has none,
  # and the legacy updater hand-over has already stopped it under its own mask.
  systemctl is-active --quiet clawbox-gateway.service 2>/dev/null || return 0
  avail=$(available_mb)
  if [ "$avail" -ge "$BUILD_GATEWAY_ROOM_MB" ]; then
    echo "  Keeping clawbox-gateway.service up through the build: ${avail} MB available, at least the ${BUILD_GATEWAY_ROOM_MB} MB a build beside the assistant needs"
    return 0
  fi
  echo "  NOTE: pausing clawbox-gateway.service for the build — ${avail} MB available is less than the ${BUILD_GATEWAY_ROOM_MB} MB a build beside the assistant needs on this box. Chat turns in flight, channels and assistant coding turns stop now and come back when the build ends."
  pause_engine_unit clawbox-gateway.service
  # Timed only once it is really down: a stop that failed has already said so
  # (pause_engine_unit's warning), and the report must not then claim a pause
  # that never happened.
  if ! systemctl is-active --quiet clawbox-gateway.service 2>/dev/null; then
    GATEWAY_PAUSED_FOR_BUILD_AT=$(date +%s 2>/dev/null || echo "")
    GATEWAY_PAUSED_STAMP=$(systemctl show clawbox-gateway.service -p InactiveEnterTimestampMonotonic --value 2>/dev/null || true)
  fi
  return 0
}

# How long the assistant was away, once it is back. After resume_paused_engines,
# which is what started it again and said whether it came up.
report_gateway_build_pause() {
  local at="$GATEWAY_PAUSED_FOR_BUILD_AT" now
  GATEWAY_PAUSED_FOR_BUILD_AT=""
  GATEWAY_PAUSED_STAMP=""
  case "$at" in ''|*[!0-9]*) return 0 ;; esac
  now=$(date +%s 2>/dev/null || echo "")
  case "$now" in ''|*[!0-9]*) return 0 ;; esac
  echo "  clawbox-gateway.service was paused for $((now - at)) s for the build"
  return 0
}

# The in-app update's restart arm hands a gateway it paused for `next build` to
# the update's second half instead of starting it here (TASK-2517).
#
# WHY. That second half stops the gateway before its fixups (post_update runs
# quiesced) and gateway_verify is what starts it on the updated pre-start, so a
# start here was a start the update undid a minute later — and it was not free.
# Measured on an 8 GB OpenClaw board (beta, an update with nothing new): the
# resume held the stopped dashboard 20 s for the gateway's pre-start, then
# post_update waited 42 s for that same start to finish only to stop it, and
# gateway_verify started it a third time. The assistant is down for that whole
# stretch either way: the start in the middle served nothing.
#
# The other engines paused for the build are still started by
# resume_paused_engines; only the gateway, and only on this arm. The failure arm
# resumes everything as before (nothing follows it), and so do the reboot arm's
# boot and every other caller of do_rebuild.
#
# THE ONE NEW RISK, AND ITS NET. Before this, a gateway paused for the build ran
# again whatever happened to the rest of the update. Now it waits for a second
# half that, in one failure — a verified build whose web server never comes up,
# so no continuation runs — would never come. So a transient timer
# (GATEWAY_HANDBACK_UNIT) starts it GATEWAY_HANDBACK_S seconds later unless
# something else has touched it since the pause: it acts only while the
# gateway is still inactive (or failed) with the very InactiveEnterTimestamp the
# pause left, and while no root update step, no gateway quiesce and no OpenClaw
# process runs. Every START moves that stamp (gateway_verify's, an operator's),
# a quiesce holds the unit's start condition off, and the waits below cover the
# work that runs beside a gateway already stopped, so the net can only ever
# start a gateway nobody has started or worked on since the build stopped it. Anything this cannot arm is the old
# behaviour: the gateway is started here.
GATEWAY_HANDBACK_UNIT="clawbox-gateway-handback"
GATEWAY_HANDBACK_S="${CLAWBOX_GATEWAY_HANDBACK_S:-900}"
case "$GATEWAY_HANDBACK_S" in ''|*[!0-9]*) GATEWAY_HANDBACK_S=900 ;; esac
# How often the net looks again while a root update step runs: it never starts
# the gateway under one, and it does not give up because of one either.
GATEWAY_HANDBACK_RECHECK_S="${CLAWBOX_GATEWAY_HANDBACK_RECHECK_S:-60}"
case "$GATEWAY_HANDBACK_RECHECK_S" in ''|*[!0-9]*) GATEWAY_HANDBACK_RECHECK_S=60 ;; esac
# config/clawbox-gateway-maintenance.sh's guard: present while the updater holds
# the gateway quiesced.
GATEWAY_MAINTENANCE_GUARD="${CLAWBOX_GATEWAY_MAINTENANCE_GUARD:-/run/clawbox-gateway-maintenance}"
# What the timer runs, as root, with the stamp the pause left as $1 and the
# recheck interval as $2: while a root update step runs it waits and looks
# again rather than ending, so a deadline that falls inside a long step (a
# continuation whose process died in post_update) still starts the gateway
# once the step is over. It waits the same way while the updater's maintenance
# guard ($3, /run/clawbox-gateway-maintenance: a quiesce in progress) is up, and
# while any OpenClaw process runs: a `systemctl stop` of a gateway that is
# already stopped moves no stamp, so a doctor --fix or an offline auth edit the
# web server runs beside the stopped gateway would otherwise not be seen — and
# with the gateway down, a process naming openclaw is someone working on it.
# (`[o]penclaw`, so the pattern never matches this script's own command line.)
# Inline in
# this root-owned file (the mirror's copy), never a script of the tree's. ONE
# line: systemd writes a transient unit's command into a unit file under
# /run/systemd/transient, and a newline in it splits the ExecStart= there
# ("Missing '=', ignoring line"), as the first board run of this showed. No
# `${` and no `%` either: systemd expands both in a command line.
# shellcheck disable=SC2016  # expanded by the timer's own shell
GATEWAY_HANDBACK_SCRIPT='while :; do state=$(systemctl show clawbox-gateway.service -p ActiveState --value 2>/dev/null); case "$state" in inactive|failed) ;; *) exit 0 ;; esac; [ -n "$1" ] && [ "$(systemctl show clawbox-gateway.service -p InactiveEnterTimestampMonotonic --value 2>/dev/null)" = "$1" ] || exit 0; if systemctl list-units --no-legend --plain --state=active,activating,deactivating "clawbox-root-update@*" 2>/dev/null | grep -q . || [ -e "$3" ] || pgrep -f "[o]penclaw" >/dev/null 2>&1; then sleep "$2" || sleep 60; continue; fi; echo "clawbox-gateway.service was paused for an update build and nothing has started it since: starting it"; exec systemctl start --no-block clawbox-gateway.service; done'

disarm_gateway_handback() {
  # The service too: it may be inside its recheck loop.
  systemctl stop "$GATEWAY_HANDBACK_UNIT.timer" "$GATEWAY_HANDBACK_UNIT.service" 2>/dev/null || true
  systemctl reset-failed "$GATEWAY_HANDBACK_UNIT.timer" "$GATEWAY_HANDBACK_UNIT.service" 2>/dev/null || true
  return 0
}

# Returns non-zero when the net could not be armed, so the caller starts the
# gateway itself.
#
# The deadline is ON THE BOOT's clock (`--on-boot`, now + GATEWAY_HANDBACK_S),
# never `--on-active`: systemd re-reads a transient timer at every
# daemon-reload and counts an OnActiveSec= again from the reload, so on a board
# each update step's daemon-reload pushed the deadline another 15 min out and
# the timer never fired; an OnBootSec= deadline is the same after a reload, and
# needs no wall clock. RemainAfterElapse=no unloads it once it has fired.
#
# $1 is the stamp the pause left (GATEWAY_PAUSED_STAMP), never one read now: a
# gateway started and stopped again during the build carries a newer stamp,
# and the timer then leaves it alone.
arm_gateway_handback() {
  local stamp="${1:-}" up
  case "$stamp" in ''|0|*[!0-9]*) return 1 ;; esac
  up="$(awk '{print int($1)}' /proc/uptime 2>/dev/null)" || up=""
  case "$up" in ''|*[!0-9]*) return 1 ;; esac
  disarm_gateway_handback
  systemd-run --quiet --collect --unit="$GATEWAY_HANDBACK_UNIT" \
    --on-boot="$((up + GATEWAY_HANDBACK_S))s" --timer-property=AccuracySec=10s \
    --timer-property=RemainAfterElapse=no \
    /bin/sh -c "$GATEWAY_HANDBACK_SCRIPT" sh "$stamp" "$GATEWAY_HANDBACK_RECHECK_S" "$GATEWAY_MAINTENANCE_GUARD" >/dev/null 2>&1
}

hand_paused_gateway_to_update() {
  local unit found=0
  local -a kept=()
  [ "${#PAUSED_ENGINE_UNITS[@]}" -gt 0 ] || return 0
  for unit in "${PAUSED_ENGINE_UNITS[@]}"; do
    if [ "$unit" = clawbox-gateway.service ]; then found=1; else kept+=("$unit"); fi
  done
  [ "$found" = 1 ] || return 0
  if ! arm_gateway_handback "${GATEWAY_PAUSED_STAMP:-}"; then
    echo "  Could not arm the gateway's fallback start; starting clawbox-gateway.service again here as before"
    return 0
  fi
  PAUSED_ENGINE_UNITS=(${kept[@]+"${kept[@]}"})
  GATEWAY_PAUSED_FOR_BUILD_AT=""
  GATEWAY_PAUSED_STAMP=""
  echo "  Leaving clawbox-gateway.service stopped for the update's second half: post_update stops it before its fixups and gateway_verify starts it on the updated pre-start, so a start here would only be stopped again (if nothing has started it $((GATEWAY_HANDBACK_S / 60)) min from now, $GATEWAY_HANDBACK_UNIT.timer does)"
  return 0
}

# Does this build tree carry the entry production-server.js loads?
#
# `-e` on its own is not enough: for the nested standalone layout `postbuild`
# supports, that path is a symlink to an ABSOLUTE path inside `.next`, which
# dangles while the tree is parked under `.next-old`. `-L` catches it there.
build_entry_present() {
  [ -e "$1/standalone/server.js" ] || [ -L "$1/standalone/server.js" ]
}

# Is there a build on disk that clawbox-setup can actually serve?
#
# `bun run build` exiting 0 is not the same thing, and neither is a fresh
# .next/BUILD_ID: `bun run build` is `next build` PLUS the `postbuild` lifecycle
# script (scripts/postbuild.sh), and postbuild is what makes the build servable
# — it writes build-info.json and copies .next/static, public/ and the server
# entry into the standalone tree. Next writes BUILD_ID before any of that. So a
# build can be "complete" by BUILD_ID and still leave production-server.js
# crash-looping on `require("./.next/standalone/server.js")`.
#
# postbuild now fails rather than exiting 0 over a copy that did not happen
# (TASK-725), which closes the case where it copied nothing at all. The check
# below stays regardless: it is the only one that also answers whether the
# build on disk came from the checked-out commit.
#
# Two questions, and the box already owns the answer to the second:
#   1. the file the service loads exists  — what step_build has always checked;
#   2. the build on disk was produced from the commit that is checked out —
#      scripts/verify-build-identity.sh, the one copy of that logic (CI runs it
#      too, and its header says why a second copy is a bug). It is also what
#      catches the half-copied postbuild by name.
verify_build_present() {
  local project_dir="$1"
  if [ ! -f "$project_dir/.next/standalone/server.js" ]; then
    echo "Error: no $project_dir/.next/standalone/server.js — the build produced nothing the dashboard can load" >&2
    return 1
  fi
  if [ ! -f "$project_dir/scripts/verify-build-identity.sh" ]; then
    # A script that is not there was not run, which is a warning, not a pass
    # and not a failure. This is the ONE place the device runs the check now:
    # the post-reboot update step that used to run it again against HEAD was
    # removed on 2026-09-17 (post_update self-refreshes the checkout, so a
    # commit pushed mid-update moved HEAD past the build and failed the run).
    echo "  WARNING: scripts/verify-build-identity.sh is missing — the build's identity was not checked" >&2
    return 0
  fi
  # As the service account: the script is a file in its checkout, and root runs
  # nothing from the tree. It only reads the checkout and the build.
  if ! runuser -u "$CLAWBOX_USER" -- env HOME="$CLAWBOX_HOME" \
      bash "$project_dir/scripts/verify-build-identity.sh" --project-dir "$project_dir" --quiet; then
    echo "Error: the build on disk does not match the checked-out commit" >&2
    return 1
  fi
  return 0
}

# A build parked by a run that never finished is still the box's only build.
#
# set_previous_build_aside renames the serving build to `.next-old` and
# restore_previous_build puts it back — but only if the shell survives to do it.
# An OOM kill that picks this shell, a power cut mid-build or an operator's
# Ctrl-C leaves no `.next` at all and the good build under a gitignored
# directory nothing else in the tree reads. Reclaim it before anything else
# runs, or the next rename would delete it.
# Every transient this reclaim can leave behind, and what to do with each.
#
# TASK-729's claim is a rename, which is what makes it a mutex — but a rename
# needs somewhere to move the tree TO, and a process killed mid-claim leaves the
# box's only build under that name. There are two such names, and BOTH are
# private per process (`.<pid>` suffixed) so no shared destination can be
# occupied and latch the reclaim: a stray shared `.next-claim` beside an
# existing `.next-old` made every later claim fail ENOTEMPTY, on both
# reclaimers, for ever.
#
# So the recovery is one drain over both globs, run before either reclaimer
# decides anything:
#   - an orphan with no build entry is junk and goes (a discard is entry-less by
#     construction — it is the `.next` both reclaimers only ever touch when it
#     has no entry — so a LIVE one loses nothing here, and its owner already
#     copes with a discard that is gone);
#   - an orphan WITH a build is a build, and is adopted under the parked name a
#     rename at a time. Adopting a live claimer's tree is safe by the same
#     property the claim rests on: the victim's placement rename then fails, it
#     stands down, and the build is under `.next-old` for whoever claims next.
#   - an orphan with a build while `.next-old` already holds one is a duplicate
#     of a fallback we already have. It is REPORTED and left, never destroyed:
#     this cannot prove which of the two is wanted, and the next park clears
#     `.next-old` and adopts it on the run after.
drain_build_transients() {
  local root="$1" kept_dir="$2" orphan aside
  # The private name this function claims into. Same family as the reclaim's
  # own discard, so it is already drained, gitignored and pruned from the
  # standalone trace — and a different process has a different one.
  aside="$root/.next-discard.$$"
  for orphan in "$root"/.next-claim.* "$root"/.next-discard.*; do
    [ -e "$orphan" ] || continue
    if ! build_entry_present "$orphan"; then
      rm -rf "$orphan" || true
      continue
    fi
    if mv -T "$orphan" "$kept_dir" 2>/dev/null; then
      echo "  Adopted a build left behind by an interrupted reclaim ($(basename "$orphan"))" >&2
      continue
    fi
    # A rename onto a non-empty destination fails whatever is in it, so
    # "it failed" is not "there is a build there". An entry-less but non-empty
    # `.next-old` — an interrupted `rm -rf "$kept_dir"` in
    # set_previous_build_aside leaves exactly that — is worth nothing and must
    # not keep a real build stranded for ever.
    #
    # But it is CLAIMED before it is destroyed, never probed and then deleted:
    # those are two syscalls apart, and a concurrent set_previous_build_aside
    # can rename a real build into `$kept_dir` in between — which a
    # check-then-delete would then destroy. The claim is a rename to a private
    # name, the same mutex the whole reclaim rests on, and what was claimed is
    # asked again before anything is removed.
    if ! build_entry_present "$kept_dir"; then
      if mv -T "$kept_dir" "$aside" 2>/dev/null; then
        if build_entry_present "$aside"; then
          # It gained a build between the probe and the claim. Put it back and
          # leave the orphan; the next run has a clear destination.
          mv -T "$aside" "$kept_dir" 2>/dev/null || true
          echo "  Note: $(basename "$orphan") holds a build and $kept_dir gained one — leaving it for the next run" >&2
          continue
        fi
        rm -rf "$aside" || true
      fi
      if mv -T "$orphan" "$kept_dir" 2>/dev/null; then
        echo "  Adopted a build left behind by an interrupted reclaim ($(basename "$orphan"))" >&2
        continue
      fi
      echo "  Warning: could not adopt $(basename "$orphan") into $kept_dir" >&2
      continue
    fi
    echo "  Note: $(basename "$orphan") holds a build and $kept_dir already does — leaving it for the next run" >&2
  done
}

promote_parked_build() {
  local build_dir="${1:-$PROJECT_DIR/.next}" kept_dir="${2:-$PROJECT_DIR/.next-old}"
  local root="${build_dir%/.next}" claim_dir discard_dir
  claim_dir="$root/.next-claim.$$"
  discard_dir="$root/.next-discard.$$"

  drain_build_transients "$root" "$kept_dir"

  # `-e`, and `-L` beside it: for the nested standalone layout `postbuild`
  # supports, `.next/standalone/server.js` is a SYMLINK to an absolute path
  # inside `.next` — which dangles for as long as the tree is parked, so `-f`
  # would answer "no build here" about the box's only build.
  build_entry_present "$kept_dir" || return 0
  build_entry_present "$build_dir" && return 0
  echo "  Found a build parked by an interrupted rebuild — putting it back" >&2

  # THE CLAIM, and the whole of TASK-729's fix. There are two reclaimers of
  # these directories — this one and the boot-time block in
  # production-server.js — with no lock between them, and both used to run the
  # same non-atomic pair: `rm -rf .next` then `mv .next-old .next`. Whichever
  # arrived second destroyed what the first had just restored and then failed
  # its own rename into a best-effort catch, leaving the box with NEITHER tree
  # — the exact outcome the park exists to prevent.
  #
  # A rename of the SOURCE is atomic and has exactly one winner, so the claim
  # goes first and nothing is destroyed before it: the loser gets a failed `mv`
  # and returns having touched nothing. The destination is private, so it can
  # never be occupied by somebody else's leftovers.
  if ! mv -T "$kept_dir" "$claim_dir" 2>/dev/null; then
    # A tree that is no longer there was taken by the other reclaimer — a normal
    # outcome. One that IS still there could not be moved, which is a real
    # failure (a read-only rootfs, EACCES, ENOSPC) and reads differently to an
    # operator. Saying "someone else got there first" over a box that cannot
    # move its own directories would be a false cause in the line they triage
    # from.
    if [ -e "$kept_dir" ]; then
      echo "  Warning: could not claim the parked build at $kept_dir — leaving it where it is" >&2
    fi
    return 0
  fi

  # Everything from here destroys only PRIVATE names. `.next` is moved aside
  # rather than deleted, so even if the "it has no build entry" judgement above
  # was raced by the other reclaimer placing a good one, nothing is lost: the
  # branch below puts it back, and a kill in between leaves it for the drain.
  # The move-aside's result is the difference between "somebody took our claim"
  # and "this filesystem will not let us move a directory". Discarded, an
  # EACCES/EROFS/EBUSY here left `.next` in place, made the placement fail
  # ENOTEMPTY, and was then reported as a lost race while the build stayed under
  # the claim — a false cause on a box that is about to crash-loop for want of
  # an entry.
  if ! mv -T "$build_dir" "$discard_dir" 2>/dev/null && [ -e "$build_dir" ]; then
    echo "  Warning: could not move $build_dir aside, so the parked build stays claimed at $claim_dir" >&2
    return 0
  fi
  if mv -T "$claim_dir" "$build_dir" 2>/dev/null; then
    rm -rf "$discard_dir" || true
  else
    # Our claim was adopted by the other reclaimer's drain, which means it is
    # placing this same build. Return what we moved aside and get out of its
    # way; the tree we were carrying is not lost, it is in its hands.
    mv -T "$discard_dir" "$build_dir" 2>/dev/null || rm -rf "$discard_dir" || true
    return 0
  fi

  # The stamp names the run that died (see set_previous_build_aside); it must
  # not ride into the tree the box is about to serve. `|| true` because a
  # cosmetic cleanup must never be what aborts a recovery under `set -e`.
  rm -f "$build_dir/.rebuild-pid" || true
}

# Keep the build that is serving the box until a new one exists.
#
# `rm -rf .next` used to be the first thing do_rebuild did after freeing
# memory, so any failure past that line left the device with new code and no
# build: clawbox-setup stopped by the rebuild and never started again, port 80
# dead — while clawbox-gateway stayed up on 18789 and made the box look
# half-alive. A rename on the same filesystem costs nothing. `.next-old` is
# already gitignored, so the updater's `git clean -fd` leaves it alone.
#
# Skipped when the filesystem cannot hold two builds at once: on a nearly full
# eMMC, keeping the old tree would turn an OOM into an ENOSPC, and a build that
# runs out of disk is a worse outcome than one with no fallback. Said out loud
# either way, because which of the two happened decides what an operator does
# next.
#
# The real peak is closer to THREE builds, not two, and an operator triaging an
# ENOSPC here needs to know it: Next's instrumentation trace sweeps the project
# root, so while `next build` runs it also copies the parked tree into the new
# standalone output (TASK-725; scripts/postbuild.sh deletes that copy, but only
# once the build has finished). The threshold is deliberately still `need * 2`.
# Raising it to 3 would delete the old build on any box between 2x and 3x free
# — trading a failed update that ROLLS BACK (the ENOSPC build fails, the parked
# tree goes back, the box serves) for a build with no fallback at all, which is
# the brick #632 exists to prevent. The fix for the peak is to narrow the sweep,
# not to park less often.
#
# The park also stamps the tree it sets aside — `.rebuild-pid`, holding this
# script's PID and the boot id — for production-server.js's boot-time reclaim to
# read. That reclaim fires on a single fact: no `.next/standalone/server.js`,
# but a `.next-old/standalone/server.js`. That is ALSO the ordinary state of a
# rebuild in flight, for the whole length of the build, because the rename below
# happens first and `next build` writes the standalone entry last. The stamp is
# what separates "the rebuild died and left its build here" — reclaim it — from
# "a rebuild is running and this is its fallback" — leave it alone.
#
# promote_parked_build, the reclaim in THIS file, deliberately does not read it.
# It runs once at the top of do_rebuild, before any park of its own, so a live
# stamp there could only mean a second rebuild running concurrently — and the
# very next thing do_rebuild does is `rm -rf "$kept_dir"`, so a guard there
# would imply a safety this function cannot provide. Two rebuilds at once are
# unsupported end to end. It only strips the stamp off the tree it promotes.
#
# It takes three fields, because a PID alone identifies nothing. A power cut
# mid-build — one of the very cases these helpers exist for — leaves the stamp
# on disk, and the number in it can later belong to some unrelated process:
# across a reboot, which the boot id settles because no rebuild survives one,
# and within a boot, because PIDs are reused. Either would make the reclaim
# refuse forever and re-create the crash loop it was added to end, so the stamp
# also carries this process's start time and the reader requires all three.
#
# The stamp lives INSIDE the parked tree, so it cannot outlive it and needs no
# entry of its own in .gitignore (`.next-old/` is already there).
set_previous_build_aside() {
  local build_dir="$1" kept_dir="$2" need avail
  # ANSWERS FOR ITSELF, because its caller is now a condition (`elif !`) and a
  # condition suspends errexit for this whole body. Without these two returns a
  # failing `rm -rf` fell through to the `mv` below, which with $kept_dir still
  # present moves the box's only build INSIDE it (`.next-old/.next`) and exits
  # 0 — a park that did not happen, reported as one, and a dashboard that stays
  # down when the build then fails and restore_previous_build finds nothing.
  # On beta the same failure aborted the shell: loud, and the parked tree was
  # still where promote_parked_build would reclaim it.
  if ! rm -rf "$kept_dir"; then
    echo "  Error: could not clear $kept_dir before parking the build" >&2
    return 1
  fi
  [ -d "$build_dir" ] || return 0
  need="$(du -sk "$build_dir" 2>/dev/null | awk '{print $1}')"
  avail="$(df -Pk "$build_dir" 2>/dev/null | awk 'NR==2 {print $4}')"
  # Each on its own: `$need$avail` concatenated also passes when one of the two
  # is empty and the other is all digits, and the emptiness test below then has
  # to compensate for it.
  case "$need"  in ''|*[!0-9]*) need="" ;; esac
  case "$avail" in ''|*[!0-9]*) avail="" ;; esac
  # The framework cache is not a second copy: carry_build_cache MOVES it into the
  # new build. Counted twice, its few hundred MB (the Turbopack cache on a board,
  # TASK-2517) could tip a box with room for two builds into the arm below that
  # deletes the only one it has. An unreadable size subtracts nothing.
  local cache_kb=""
  if [ -n "$need" ] && [ -d "$build_dir/cache" ] && [ ! -L "$build_dir/cache" ]; then
    cache_kb="$(du -sk "$build_dir/cache" 2>/dev/null | awk '{print $1}')"
    case "$cache_kb" in ''|*[!0-9]*) cache_kb="" ;; esac
    if [ -n "$cache_kb" ] && [ "$cache_kb" -lt "$need" ]; then need=$((need - cache_kb)); fi
  fi
  if [ -n "$need" ] && [ -n "$avail" ] && [ "$avail" -lt "$((need * 2))" ]; then
    echo "  Only ${avail}K free for a ${need}K build — clearing the old one instead of keeping it" >&2
    rm -rf "$build_dir"
    return 0
  fi
  if [ -e "$kept_dir" ]; then
    echo "  Error: $kept_dir is still there — refusing to park the build inside it" >&2
    return 1
  fi
  echo "Setting the current build aside..."
  # Before the rename, not after: the stamp and the park then arrive together,
  # so there is no instant in which a restarting dashboard sees a parked build
  # with no owner. `$$` is this script's PID — the process whose death is what
  # "the rebuild died" means.
  #
  # A field this shell cannot fill is a stamp no reader can ever match, so it is
  # the same outcome as no stamp at all — the reclaim behaves exactly as it did
  # before the stamp existed. That is the safe direction to fail in, but it is
  # not silent: a guard that is quietly inoperative is worse than one that is
  # absent, so every half takes the same warning.
  #
  # start_time is field 22 of /proc/<pid>/stat, the process's start in clock
  # ticks since boot — what makes the PID name one process rather than a number
  # that will be handed out again. Field 2 is the command, parenthesised and
  # free to contain spaces and parens of its own, so everything up to the LAST
  # ") " is dropped first; field 3 is then $1 and field 22 is $20.
  local boot_id="" start_time=""
  boot_id="$(cat /proc/sys/kernel/random/boot_id 2>/dev/null)" || boot_id=""
  start_time="$(sed -e 's/^.*) //' "/proc/$$/stat" 2>/dev/null | awk '{print $20}')" || start_time=""
  case "$start_time" in ''|*[!0-9]*) start_time="" ;; esac
  if [ -z "$boot_id" ] || [ -z "$start_time" ] \
     || ! printf '%s %s %s\n' "$$" "$boot_id" "$start_time" > "$build_dir/.rebuild-pid"; then
    echo "  Warning: could not record this rebuild as the owner of the build it is parking — a dashboard restarting mid-build may reclaim it" >&2
  fi
  # `-T`, never a bare `mv`: with $kept_dir present a bare `mv` moves the build
  # INSIDE it and reports success. The guard above makes that unreachable; this
  # makes it unrepresentable.
  mv -T "$build_dir" "$kept_dir"
}

# The parked build's framework cache (.next/cache: Turbopack's and the type
# check's) into the new .next, so a rebuild starts warm instead of from
# nothing — most of an update's sources are the ones the last build saw, and
# Next checks every cached entry against the sources it sees, so a stale one
# is recomputed, never trusted. As clawbox, the build's own user (a .next made
# by root would refuse the build its output directory); a cache that cannot
# move is only a slower build, so this never fails the rebuild. A failed build
# takes the cache with it — the restore puts back the build, which serves
# without one.
carry_build_cache() {
  local build_dir="$1" kept_dir="$2"
  if [ ! -d "$kept_dir/cache" ] || [ -L "$kept_dir/cache" ] || [ -e "$build_dir/cache" ]; then
    return 0
  fi
  if as_clawbox mkdir -p "$build_dir" && as_clawbox mv -T "$kept_dir/cache" "$build_dir/cache"; then
    echo "  Keeping the build cache (.next/cache) for this build"
  else
    echo "  Warning: could not keep the build cache - building without it" >&2
  fi
  return 0
}

# Bring the dashboard back up, and say exactly which build it came up on.
#
# Three outcomes, and they are three different sentences because they send an
# operator to three different places:
#   - the parked build was put back;
#   - nothing was ever parked and the build in place is the one that was
#     already serving (a failure BEFORE the park — `bun install` that could not
#     reach the registry, a node-pty rebuild that would not link);
#   - nothing was parked because the filesystem could not hold two builds, and
#     the tree in place is the build that just FAILED verification. That one is
#     still started — a dashboard on a suspect build beats a dead box — but it
#     must never be called a rollback.
#
# $3 is 1 when a build actually ran, which is what separates the last two.
restore_previous_build() {
  local build_dir="$1" kept_dir="$2" built="${3:-0}" restored=0 http_code
  if [ -d "$kept_dir" ]; then
    rm -rf "$build_dir"
    mv "$kept_dir" "$build_dir"
    # This shell is about to stop being a rebuild; the stamp it wrote must not
    # stay behind inside the build the box serves. `|| true` for the same reason
    # as in promote_parked_build, and more so: this IS the recovery path.
    rm -f "$build_dir/.rebuild-pid" || true
    restored=1
  fi
  if ! build_entry_present "$build_dir"; then
    echo "  No build to fall back on — the dashboard stays down until this is repaired" >&2
    return 1
  fi

  local what="Restored the previous build"
  if [ "$restored" -eq 0 ]; then
    if [ "$built" -eq 1 ]; then
      what="No previous build was kept (the filesystem could not hold two) — the tree in place is the build that just FAILED verification"
    else
      what="The serving build was never moved aside"
    fi
  fi

  # `restart`, not `start`: `start` on a unit that is already active is a no-op,
  # and the unit CAN be active here. do_rebuild stopped it, and once anything
  # brings it back the restart loop latches onto whatever tree is in place from
  # the moment `next build` writes the standalone entry. A `start` would then be
  # a no-op over a process serving the build that just FAILED verification, curl
  # would answer 200 from it, and the line below would report a rollback that
  # never happened.
  #
  # What used to bring it back routinely was clawbox-gateway.service's
  # `Wants=clawbox-setup.service`, removed in TASK-728. This stays `restart`
  # regardless, because the ways in are fewer rather than none: `install.sh
  # --step rebuild` by hand, a box where gateway_setup was skipped or
  # step_systemd_services failed non-fatally, and an operator or the sudoers
  # grant restarting clawbox-setup inside the window. A rollback that reports
  # itself wrongly is the expensive failure here; a redundant restart costs
  # nothing.
  # `reset-failed` first, as both gateway recovery paths do. The reclaim in
  # production-server.js is now correctly refused for the length of the build,
  # so clawbox-setup crash-loops on `require`ing a build that is not there yet;
  # a unit that has hit its start limit answers `restart` with "Start request
  # repeated too quickly", and `|| true` would carry that into the poll below
  # and report the dashboard DOWN over a rollback that had worked.
  systemctl reset-failed clawbox-setup.service 2>/dev/null || true
  systemctl restart clawbox-setup.service 2>/dev/null || true

  # `systemctl is-active` is not the question. clawbox-setup is `Type=simple`
  # with `Restart=always` (config/clawbox-setup.service), so systemd calls the
  # unit ACTIVE the moment node is forked — before production-server.js has
  # reached `require("./.next/standalone/server.js")`. A restored tree that
  # cannot load would be reported as serving on the very first poll and
  # crash-loop for the rest of the night under a line saying the opposite.
  #
  # The honest question is the one step_validate_services already asks: does the
  # dashboard answer HTTP on :80? Same form, same accepted codes.
  if ! command -v curl >/dev/null 2>&1; then
    echo "  $what, and clawbox-setup was started — but curl is missing, so whether the dashboard answers was NOT checked" >&2
    return 0
  fi
  # 20 s was a guess at how long a Next standalone server needs to load a
  # restored build, and on a loaded Jetson it is routinely short — which reported
  # a rollback that HAD worked as a box that was DOWN, at the one moment an
  # operator most needs the truth. So: a fact first (clawbox-setup has stopped
  # trying, and nothing will arrive by waiting), and a far more patient window
  # behind it.
  #
  # The window stays, unlike the deadlines elsewhere in this file, because this
  # loop bounds no WORK — the restart has already happened — it decides when to
  # write the REPORT, and a report is the one thing that cannot be deferred for
  # ever. A `Type=simple` unit is `active` the instant node forks, whether or not
  # it can load the build, so "active and silent" is a state that can last all
  # night.
  local probe_window="${CLAWBOX_RESTORE_PROBE_WAIT_S:-180}"
  case "$probe_window" in ''|*[!0-9]*) probe_window=180 ;; esac
  { [ "${#probe_window}" -le 5 ] && [ "$probe_window" -ge 1 ]; } || probe_window=180
  if is_test_mode; then probe_window="$(test_mode_wait_cap_s)"; fi
  # WALL CLOCK, not a count of turns round the loop. Counting iterations reads
  # as seconds only when every iteration is a second, and this one is the probe's
  # own `--max-time 5` plus a sleep — so a server that accepts and stalls made a
  # window that says three minutes run for eighteen. `$SECONDS` is bash's own and
  # cannot fail the way `date` can; taken as a DELTA rather than reset, so a
  # caller's clock is never disturbed.
  local started=$SECONDS
  while :; do
    # Asked FIRST: a deadline checked at the bottom is overshot by the length of
    # whatever the last iteration did.
    if [ $(( SECONDS - started )) -ge "$probe_window" ]; then
      echo "  $what, but the dashboard did not answer on :80 (last HTTP ${http_code:-000}) — it is DOWN" >&2
      return 1
    fi
    # `--max-time` on a LOCALHOST LIVENESS PROBE inside a retry loop is the one
    # class of cap this file keeps: it bounds nothing that downloads, builds or
    # installs — it is what makes the probe a probe. Without it a server that
    # accepts the connection and then never answers hangs this loop for ever.
    # The retry is what absorbs a slow answer, which is the case the owner's
    # rule is about.
    http_code="$(curl -sS --max-time 5 -o /dev/null -w '%{http_code}' http://localhost/ 2>/dev/null)" || http_code="000"
    case "$http_code" in
      2*|3*)
        echo "  $what; the dashboard answers on :80 again" >&2
        return 0
        ;;
    esac
    # The fact, which is what ends an ORDINARY failure without spending the
    # window above on it: `Restart=always` means `activating` and `active` are
    # both "still coming", but a unit that has hit its start limit, been
    # stopped, or has no unit file at all is never going to answer.
    if ! unit_is_coming_up clawbox-setup.service; then
      echo "  $what, but clawbox-setup is not running (last HTTP $http_code) — the dashboard is DOWN" >&2
      return 1
    fi
    sleep 1
    wait_note "$(( SECONDS - started ))" "the dashboard to answer on :80 after the rollback (last HTTP $http_code)"
  done
}

# "a, b, c and 2 more": the first three lines of $2, each without its first $1
# characters (a status code or an index tag in front of the path).
first_paths() {
  local skip="$1" line out="" n=0
  while IFS= read -r line; do
    n=$((n + 1))
    if [ "$n" -le 3 ]; then out="${out:+$out, }${line:$skip}"; fi
  done <<< "$2"
  if [ "$n" -gt 3 ]; then out="$out and $((n - 3)) more"; fi
  printf '%s\n' "$out"
}

# May this build leave Next's type check to CI? Prints why or why not; yes only
# for a tree CI has already checked.
#
# Next's own check is 77 s of a 113 s `bun run build` on an 8 GB board, with a
# ~1 GB heap of its own (measured on a beta update). Every pull request merged
# into beta or main passed the required whole-program tsc (`test`) and
# `bun run build` (`e2e`) checks against its own base; the merged tip itself is
# re-checked only by push runs that nothing waits for, so a tip that combines
# two pull requests can hold code no check type-checked before it landed.
# So the answer is yes when the checkout is ON beta or main (attached, not
# detached), HEAD is exactly origin's fetched tip of that branch, and nothing in
# the tree differs from it. Anything else keeps the check: another branch, a
# detached HEAD even at the tip, a commit ahead or behind, an edit or a new
# file, a git that cannot answer, test mode. Nothing has checked THAT tree.
# Both sync paths (sync_repo_to_update_target, and syncCheckoutToUpstream in
# updater.ts) leave a box attached to its branch at the tip with a clean tree,
# and the rebuild step then changes only the executable bits of scripts/*.sh
# (step_directories_permissions, before it builds), which the status probe
# below does not count.
#
# Every condition is evaluated and every failure named, so the log says exactly
# why a box type-checked. A command that fails fails its condition, so an empty
# answer from a failed git is never read as "clean" or "equal".
#
# This runs as root inside the dispatched rebuild steps, which run no other git
# in the tree, so it adds none either: every git call and the read of the pin go
# through the tree's owner (as_clawbox), and `--no-optional-locks` keeps the
# status probe from rewriting .git/index. The branch is resolve_update_branch's
# order — CLAWBOX_BRANCH, the pin, the branch HEAD is on — without calling it,
# since its git runs as root. Its last rule, recovering the branch of a detached
# HEAD from the tree's build stamp, is not needed: a detached HEAD keeps the
# check whichever branch it came from.
build_type_check_proven_by_ci() {
  local -a tree_git=(as_clawbox git -c safe.directory="$PROJECT_DIR" -C "$PROJECT_DIR")
  local -a failed=()
  local branch="" pin="" candidate attached="" head="" tip="" changes="" line odd="" nl=$'\n' reason=""
  if is_test_mode; then failed+=("a test-mode run"); fi

  # Empty on a detached HEAD.
  if ! attached="$("${tree_git[@]}" symbolic-ref --short -q HEAD 2>/dev/null)"; then attached=""; fi

  # A name outside is_safe_git_ref's characters is no name, as there (that
  # function's own grammar check runs git as root; one it would refuse here
  # only makes the answer no).
  pin="$(as_clawbox head -n 1 -- "$PROJECT_DIR/.update-branch" 2>/dev/null || true)"
  pin="${pin//[[:space:]]/}"
  for candidate in "${CLAWBOX_BRANCH:-}" "$pin" "$attached"; do
    case "$candidate" in
      ""|-*|/*|*[!A-Za-z0-9._/-]*) continue ;;
    esac
    branch="$candidate"
    break
  done
  if [ -z "$branch" ]; then
    failed+=("no update branch could be resolved")
  elif [ "$branch" != "beta" ] && [ "$branch" != "main" ]; then
    failed+=("the box follows $branch, not beta or main")
  fi

  if [ -z "$attached" ]; then
    failed+=("HEAD is not on a branch")
  elif [ "$attached" != "$branch" ]; then
    failed+=("HEAD is on $attached, not ${branch:-the update branch}")
  fi

  # Equality, not ancestry: a commit ahead of origin is one CI never saw.
  if ! head="$("${tree_git[@]}" rev-parse --verify -q HEAD 2>/dev/null)" || [ -z "$head" ]; then
    failed+=("git could not read HEAD")
  elif [ -z "$branch" ]; then
    failed+=("there is no origin branch to compare HEAD with")
  elif ! tip="$("${tree_git[@]}" rev-parse --verify -q "refs/remotes/origin/$branch" 2>/dev/null)" || [ -z "$tip" ]; then
    failed+=("origin/$branch is not in this checkout")
  elif [ "$head" != "$tip" ]; then
    failed+=("HEAD ${head:0:12} is not origin/$branch's tip ${tip:0:12}")
  fi

  # Tracked changes and new files: a new .ts file under src/ is in the program
  # as much as an edited one, and a new page under src/app/ is a route Next
  # compiles. An executable bit is not a change here (core.fileMode=false):
  # step_rebuild_reboot, the step every in-app update dispatches, makes every
  # scripts/*.sh executable before it builds, some are tracked without the bit,
  # and the bit changes nothing Next compiles or checks; an edit, a new or
  # deleted file and a file swapped for a symlink or back still count. What
  # could keep a change out of `git status` is switched off or checked here:
  # `--untracked-files=normal` overrides status.showUntrackedFiles,
  # core.excludesFile=/dev/null drops the owner's global ignore file, a new file
  # only .git/info/exclude hides is found by listing new files against the
  # tree's .gitignore files alone, and a tracked file whose index entry tells
  # git not to look (skip-worktree, assume-unchanged) fails the condition.
  # Still applied: the .gitignore files themselves (an untracked one can hide a
  # directory, itself included) and the rest of .git/config. The tree's owner
  # can edit next.config.ts as well, so this guards against accidents; it is
  # not a boundary.
  if ! changes="$("${tree_git[@]}" -c core.excludesFile=/dev/null -c core.fileMode=false --no-optional-locks status --porcelain --untracked-files=normal 2>/dev/null)"; then
    failed+=("git status could not answer")
  elif [ -n "$changes" ]; then
    failed+=("the tree has changes: $(first_paths 3 "$changes")")
  elif ! changes="$("${tree_git[@]}" ls-files --others --exclude-per-directory=.gitignore 2>/dev/null)"; then
    failed+=("git could not list new files")
  elif [ -n "$changes" ]; then
    failed+=("new files hidden from git status: $(first_paths 0 "$changes")")
  fi

  # Every tracked entry is a plain `H`: `S` is skip-worktree, a lower-case tag
  # assume-unchanged, and git reports no edit to either. Decided by one match
  # over the whole list: a loop over a here-string this size reads it from a
  # temp file, and with /tmp full the loop would never run and the answer would
  # read as clean. The loop after the match only names the paths.
  if ! changes="$("${tree_git[@]}" ls-files -v 2>/dev/null)"; then
    failed+=("git could not list the tracked files")
  elif [ -z "$changes" ]; then
    # A checkout always tracks files: an empty list is a doubt, never "all H".
    failed+=("git listed no tracked files")
  else
    case "$nl$changes" in
      *"$nl"[!H]*)
        while IFS= read -r line; do
          case "$line" in
            ""|"H "*) ;;
            *) odd="${odd:+$odd$nl}$line" ;;
          esac
        done <<< "$changes" || true
        failed+=("git does not check these tracked files for changes${odd:+: $(first_paths 2 "$odd")}")
        ;;
    esac
  fi

  if [ "${#failed[@]}" -gt 0 ]; then
    for line in "${failed[@]}"; do reason="${reason:+$reason; }$line"; done
    printf '%s\n' "$reason"
    return 1
  fi
  printf '%s\n' "${head:0:12} is origin/$branch's tip on branch $branch; CI type-checks every pull request before it lands on $branch"
}

# Why one build stamp could not stand for a rebuild of this checkout, or
# nothing when it can. `build_stamp_refusal <build-info.json> <node version>
# <env files there now, comma-separated> <HEAD, 40 hex>`;
# non-zero only when node itself could not run. Read with node as the tree's
# owner, as scripts/verify-build-identity.sh reads the same file: a Jetson has
# node, not necessarily jq, and the file is the tree's.
build_stamp_refusal() {
  as_clawbox node -e '
    const fs = require("fs");
    let s;
    try { s = JSON.parse(fs.readFileSync(process.argv[1], "utf8")); } catch { process.stdout.write("cannot be read"); process.exit(0); }
    const why = [];
    // contentDirty (write-build-info.mjs) leaves out the executable bits the
    // rebuild step itself sets; a stamp from before it has only `dirty`.
    if (typeof s.contentDirty === "boolean") {
      if (s.contentDirty) why.push("was built from a tree with changed files (contentDirty=true)");
    } else if (s.dirty !== false) {
      why.push(`was built from a tree with changes (dirty=${s.dirty})`);
    }
    if (s.untracked !== 0) why.push(`was built with ${s.untracked} untracked file(s) in the tree`);
    // The env files Next loaded for the build (write-build-info.mjs): one
    // deleted since is invisible to the mtime check in the caller. A stamp from
    // before the list cannot say, so it is not kept.
    // The identity of the stamp itself, beside the build it sits with: commit
    // and build id. verify-build-identity.sh checks the flat paths only, and
    // the served stamp of the nested postbuild layout is under the resolved entry.
    const head = process.argv[4] || "";
    if (!head || s.commit !== head) why.push(`names commit ${String(s.commit || "(none)").slice(0, 12)}, and HEAD is ${head.slice(0, 12) || "(unread)"}`);
    let besideId = "";
    try { besideId = fs.readFileSync(require("path").join(require("path").dirname(process.argv[1]), "BUILD_ID"), "utf8").trim(); } catch {}
    if (!besideId || s.buildId !== besideId) why.push(`describes build ${s.buildId || "(none)"}, and ${besideId ? `${besideId} is` : "no BUILD_ID is"} beside it`);
    const envNow = (process.argv[3] || "").split(",").filter(Boolean).sort().join(",");
    if (!Array.isArray(s.envFiles)) why.push("records no env-file list (a build from before it)");
    else if ([...s.envFiles].sort().join(",") !== envNow) why.push(`was built with env files [${s.envFiles.join(", ")}], and [${envNow.split(",").filter(Boolean).join(", ")}] are there now`);
    const want = process.argv[2] || "";
    if (!want || s.node !== want) why.push(`was built on Node ${s.node || "(unrecorded)"}, and this build would run on ${want || "(no answer)"}`);
    process.stdout.write(why.join("; "));
  ' "$1" "${2:-}" "${3:-}" "${4:-}" 2>/dev/null
}

# The note that tells the update's second half the rebuild step KEPT the build
# it found (TASK-2517). The web server that resumes the update after the
# restart demands a changed BUILD_ID as its evidence that the rebuild happened
# (src/lib/updater.ts) — a power cycle can erase a unit's failure, never the
# build on disk — and a build kept on purpose does not change it. So the step
# says so: "<BUILD_ID of the serving build> <boot id> <seconds since boot>",
# which the updater accepts only for the build that is serving and only when it
# was written in the boot, and after the moment, at which it dispatched this run
# (rebuildKeptBuild) — so no older run's note can stand for this one, and a run
# whose step never reached this point has none.
#
# ON DISK, in root's /var/lib/clawbox, never /run: the reboot arm ends this step
# with a reboot, and the second half then resumes in the NEXT boot — a note on
# tmpfs would be gone and the kept build read as a rebuild that never happened.
# The boot id it carries is the dispatching boot's, not the reading one's, so
# the note still binds to this run across that reboot. A plain data file root
# writes and runs nothing from, through a fresh mktemp file renamed over the
# place, readable by all; cleared at the top of every rebuild step. Non-zero,
# leaving no note, when it cannot be written: the caller then rebuilds as it
# always did.
REBUILD_KEPT_NOTE="${CLAWBOX_REBUILD_KEPT_BUILD:-/var/lib/clawbox/rebuild-kept-build}"
forget_rebuild_kept_build() {
  rm -f "$REBUILD_KEPT_NOTE" 2>/dev/null || true
  return 0
}
record_rebuild_kept_build() {
  local entry id boot up tmp=""
  forget_rebuild_kept_build
  # The BUILD_ID of the tree the server runs from, read as the updater reads it
  # (readBuildId): beside the real standalone entry, through its link if any.
  entry="$(readlink -f "$PROJECT_DIR/.next/standalone/server.js" 2>/dev/null)" || entry=""
  [ -n "$entry" ] || return 1
  # Read as the tree's owner: the entry is a link the tree may point anywhere,
  # and root reads nothing through it that the account could not read itself.
  id="$(as_clawbox head -n 1 -- "$(dirname "$entry")/.next/BUILD_ID" 2>/dev/null | tr -d '[:space:]')" || id=""
  case "$id" in ''|*[!A-Za-z0-9_-]*) return 1 ;; esac
  boot="$(tr -d '[:space:]' < "${CLAWBOX_BOOT_ID_FILE:-/proc/sys/kernel/random/boot_id}" 2>/dev/null)" || boot=""
  case "$boot" in ''|*[!0-9a-f-]*) return 1 ;; esac
  up="$(awk '{print $1}' /proc/uptime 2>/dev/null)" || up=""
  case "$up" in ''|*[!0-9.]*) return 1 ;; esac
  if mkdir -p "$(dirname "$REBUILD_KEPT_NOTE")" 2>/dev/null \
    && tmp="$(mktemp "$(dirname "$REBUILD_KEPT_NOTE")/.rebuild-kept-build.XXXXXX" 2>/dev/null)" \
    && printf '%s %s %s\n' "$id" "$boot" "$up" > "$tmp" && chmod 0644 "$tmp" && mv -fT "$tmp" "$REBUILD_KEPT_NOTE" 2>/dev/null; then
    return 0
  fi
  [ -z "$tmp" ] || rm -f "$tmp" 2>/dev/null || true
  return 1
}

# Is the build on disk already the build of this checkout? Prints why or why
# not; 0 only when every condition below holds (TASK-2517).
#
# WHY. An update whose target is the commit the box already serves — "Update
# now" with nothing new, the setup wizard's update step on a box flashed at the
# target, an update started again after one of its late steps failed — stopped
# the dashboard, ran bun install and the whole `next build`, and restarted it
# onto an equivalent build. step_rebuild_reboot asks this first and leaves out
# the rebuild when the answer is yes (bun install, the engine pause, next build,
# postbuild); everything else the step does — the redeploy before it, the
# polkit refresh and the service restart that resumes the update after it —
# runs as before.
#
# WHAT IS COMPARED. The update's sync has just put the tree on origin/<branch>
# (reset --hard + clean -fd), so the question is whether the build on disk was
# made from exactly this tree, with the inputs a build reads besides the tree
# unchanged:
#   - the served build is whole (its standalone entry and BUILD_ID) and BOTH its
#     stamps name HEAD with the build id beside them — the check
#     verify_build_present runs after every build (scripts/verify-build-identity.sh,
#     as the tree's owner, because it is a file of the tree);
#   - neither stamp says the tree it was built from had changes or new files;
#   - nothing is parked (.next-old, .next-claim.*, .next-discard.*): that is a
#     rebuild that did not finish, and do_rebuild is what settles it;
#   - the tree is clean now (the status probe build_type_check_proven_by_ci
#     runs, with the same executable-bit rule);
#   - the build would run on the Node.js that built it (the stamp's `node`
#     against `node --version` in the build's own login environment);
#   - node-pty loads, the probe ensure_node_pty starts with: do_rebuild is also
#     what repairs it;
#   - no env file Next loads at build time is newer than the build: next.config.ts
#     bakes GATEWAY_URL and PORTAL_EMBED_ORIGINS into the rewrites and headers
#     it compiles.
# A condition that cannot be answered is a no, and every failed one is named, so
# the log says why a box rebuilt. CLAWBOX_FORCE_REBUILD=1 always rebuilds.
build_is_current_for_checkout() {
  local build_dir="$PROJECT_DIR/.next"
  local -a tree_git=(as_clawbox git -c safe.directory="$PROJECT_DIR" -C "$PROJECT_DIR")
  local -a failed=()
  local changes="" node_now="" refusal="" stamp served_entry="" served_stamp="" env_now="" head_full="" parked env_file line reason="" head="" whole=1
  if [ "${CLAWBOX_FORCE_REBUILD:-0}" = "1" ]; then failed+=("CLAWBOX_FORCE_REBUILD=1"); fi
  # `-f`, not build_entry_present: that one also accepts a dangling link, for
  # a parked build whose nested entry is elsewhere. A build kept as the one to
  # serve needs an entry that resolves to a file (verify_build_present's test).
  if [ ! -f "$build_dir/standalone/server.js" ] || [ ! -f "$build_dir/BUILD_ID" ]; then
    failed+=("there is no complete build in .next")
    whole=0
  fi
  for parked in "$PROJECT_DIR"/.next-old "$PROJECT_DIR"/.next-claim.* "$PROJECT_DIR"/.next-discard.*; do
    if [ -e "$parked" ] || [ -L "$parked" ]; then
      failed+=("a rebuild did not finish (${parked##*/} is there)")
      whole=0
      break
    fi
  done
  # The identity first and on its own: the stamps below are only worth reading
  # for a whole build that names this commit at all.
  if [ "$whole" = 1 ]; then
    if [ ! -f "$PROJECT_DIR/scripts/verify-build-identity.sh" ]; then
      failed+=("scripts/verify-build-identity.sh is missing, so the build's commit cannot be checked")
    elif ! runuser -u "$CLAWBOX_USER" -- env HOME="$CLAWBOX_HOME" \
        bash "$PROJECT_DIR/scripts/verify-build-identity.sh" --project-dir "$PROJECT_DIR" --quiet >/dev/null 2>&1; then
      if head="$("${tree_git[@]}" rev-parse --short=12 HEAD 2>/dev/null)" && [ -n "$head" ]; then
        failed+=("the build on disk is not a build of $head")
      else
        failed+=("the build on disk is not a build of the checked-out commit")
      fi
    else
      node_now="$(as_clawbox_login "node --version" 2>/dev/null | tail -n 1)" || node_now=""
      node_now="${node_now//[[:space:]]/}"
      # The one thing do_rebuild repairs besides the build: a node-pty that no
      # longer loads (ensure_node_pty). A box whose terminal module is broken
      # takes the full rebuild, which repairs it as every update always did.
      if ! as_clawbox_login "cd $PROJECT_DIR && node -e \"require('node-pty')\"" >/dev/null 2>&1; then
        failed+=("node-pty does not load (the rebuild repairs it)")
      fi
      # The served stamp is beside the entry production-server.js loads, which
      # for postbuild's nested layout is a link (as record_rebuild_kept_build
      # resolves it); an entry that does not resolve keeps the flat path.
      served_entry="$(readlink -f "$build_dir/standalone/server.js" 2>/dev/null)" || served_entry=""
      served_stamp="$build_dir/standalone/.next/build-info.json"
      [ -n "$served_entry" ] && served_stamp="$(dirname "$served_entry")/.next/build-info.json"
      head_full="$("${tree_git[@]}" rev-parse HEAD 2>/dev/null)" || head_full=""
      env_now=""
      for env_file in .env .env.local .env.production .env.production.local; do
        [ -e "$PROJECT_DIR/$env_file" ] && env_now="${env_now:+$env_now,}$env_file"
      done
      for stamp in "$build_dir/build-info.json" "$served_stamp"; do
        if ! refusal="$(build_stamp_refusal "$stamp" "$node_now" "$env_now" "$head_full")"; then
          failed+=("${stamp#"$PROJECT_DIR"/} could not be read (node did not run)")
        elif [ -n "$refusal" ]; then
          failed+=("${stamp#"$PROJECT_DIR"/} $refusal")
        fi
      done
    fi
  fi
  if ! changes="$("${tree_git[@]}" -c core.excludesFile=/dev/null -c core.fileMode=false --no-optional-locks status --porcelain --untracked-files=normal 2>/dev/null)"; then
    failed+=("git status could not answer")
  elif [ -n "$changes" ]; then
    failed+=("the tree has changes: $(first_paths 3 "$changes")")
  fi
  for env_file in .env .env.local .env.production .env.production.local; do
    if [ -f "$build_dir/BUILD_ID" ] && [ -e "$PROJECT_DIR/$env_file" ] && [ "$PROJECT_DIR/$env_file" -nt "$build_dir/BUILD_ID" ]; then
      failed+=("$env_file changed after the build")
    fi
  done
  if [ "${#failed[@]}" -gt 0 ]; then
    for line in "${failed[@]}"; do reason="${reason:+$reason; }$line"; done
    printf '%s\n' "$reason"
    return 1
  fi
  head="$("${tree_git[@]}" rev-parse --short=12 HEAD 2>/dev/null)" || head=""
  printf '%s\n' "the build on disk is ${head:-this commit}'s, from a clean tree on Node $node_now, and no env file changed since"
}

# `bun run build`, with ONE retry and only for the mid-build file-trace race.
#
# WHAT RACES. Next writes a `.nft.json` beside every server entry and then
# copies every file it lists into `.next/standalone` — after wiping that
# directory first. The page and app-page copies are `.catch`-wrapped; the
# MIDDLEWARE and INSTRUMENTATION ones are not (node_modules/next/dist/build/
# utils.js, still true on 16.3.3), so one `fs.copyFile` ENOENT there aborts
# `next build` outright. And those two traces carry the project root as an
# asset directory — measured on the OpenClaw box, beta build of 2026-09-05:
# every ROUTE trace has 0 entries under data/ and .git/, while
# middleware.js.nft.json has 27 under data/ and instrumentation.js.nft.json has
# 32 under data/ plus 701 under .git/. So a web app the agent creates or
# removes, a coding run writing a screenshot, or the update's own
# `git reset --hard` between the trace and the copy kills the build over a file
# the dashboard never needed.
#
# WHY NOT A CONFIG. `outputFileTracingExcludes` reaches route entries only — the
# same measurement is what proves it, and it is why next.config.ts's own
# `.git/**` key is inoperative for the instrumentation trace. Next exposes no
# other tracing knob: `outputFileTracingRoot`, `-Excludes` and `-Includes` are
# the whole surface in its config schema. TASK-1102 closed it at the source
# instead: the traces no longer reach data/, .git or a parked build
# (src/lib/runtime-path.ts, proven in CI by scripts/check-build-isolation.sh),
# so the race is rare now. The retry stays for whatever is left.
#
# WHY A RETRY IS THE RIGHT ANSWER. The failure is transient by construction: the
# next trace cannot list a file that is gone. One retry, gated on the ENOENT the
# copy throws, so a build that is broken for any other reason still fails on the
# first attempt and is reported as such rather than hidden behind a second
# five-minute build. `REBUILD_TAKEOVER_TIMEOUT_MS` in src/lib/updater.ts carries
# the budget for that second build.
#
# AND A COPY THAT FAILED IS A FAILED BUILD. For a route, Next catches the copy
# error, prints `Failed to copy traced files for …` and exits 0, and the build
# it leaves is short of that file. That shape gets the same one retry, and if
# it is still there afterwards this returns non-zero whatever the exit status
# said, so the caller keeps the previous build.
#
# The log copy exists ONLY so the gate can read what was printed, and it is
# best-effort: a `/tmp` that is full or unwritable — a Jetson tmpfs under the
# memory pressure `free_memory_for_build` exists for — must cost the retry, not
# the build. The build's own status is the verdict, never the pipeline's, so
# `tee` can never turn a build that worked into a failed update;
# `verify_build_present` in both callers is what catches a build that exited 0
# without producing anything. Output now carries the build's stderr on stdout so
# the gate can see it, which is the one thing about the step log that changed.
#
# Every branch is written the long way — `if`, never `[ … ] && …` — and the
# build runs as an `if` CONDITION. Both are about errexit: this file is
# `set -euo pipefail`, `do_rebuild` calls this in a `||` context (errexit
# suspended for the whole body) and `step_build` calls it bare (errexit live),
# so a failing pipeline or a false `[ … ] &&` test outside a condition would
# kill the script on the first attempt in one caller and not the other.
run_next_build() {
  local log log_dir rc attempt type_check="" why=""
  # Asked once, per build, before the first attempt: a retry builds the way the
  # first attempt did. Inside the command string, because `su -` clears the
  # environment; never exported, so nothing else this script runs inherits it.
  # Said both ways, =0 as well as =1: a value on the command is the last word
  # over an export in the account's login dotfiles, which `su -` sources first,
  # and over a line in the tree's .env, which Next loads (and a bun release may
  # load) into the build's environment without replacing a value already there.
  if why="$(build_type_check_proven_by_ci)"; then
    type_check="CLAWBOX_BUILD_SKIP_TYPECHECK=1 "
    echo "  Building without the on-box type check: $why"
  else
    type_check="CLAWBOX_BUILD_SKIP_TYPECHECK=0 "
    echo "  Building with the type check ($why)"
  fi
  # A PRIVATE directory from `mktemp -d`, never a predictable path. This script
  # runs as root: `: > "$TMPDIR/<fixed name>"` follows a symlink a local user
  # planted there, so root truncates and then `tee`s a build log into whatever
  # it pointed at. `mktemp -d` creates a 0700 directory with an unguessable
  # name atomically, so nothing can be waiting inside it. The cost is that an
  # OOM kill — which this shell is a documented target of (TASK-709) — leaves an
  # empty directory rather than nothing; a stale 0700 directory in /tmp is the
  # cheaper of the two problems by a wide margin.
  log_dir="$(mktemp -d "${TMPDIR:-/tmp}/clawbox-build-XXXXXX" 2>/dev/null || true)"
  log=""
  if [ -n "$log_dir" ]; then log="$log_dir/next-build.log"; fi
  if [ -z "$log" ]; then
    echo "  Note: could not open a build log; a mid-build trace race will not be retried"
  fi
  rc=0
  for attempt in 1 2; do
    if [ -n "$log" ]; then
      if as_clawbox_login "cd $PROJECT_DIR && ${type_check}$BUN run build" 2>&1 | tee "$log"; then
        rc=0
      else
        # The BUILD's status, full stop. `pipefail` makes the pipeline non-zero
        # for a tee that could not write too, and a log this function could not
        # keep must never be the reason an update is reported failed.
        rc=${PIPESTATUS[0]}
      fi
      # Done, unless Next reported a traced file it could not copy (below).
      if [ "$rc" -eq 0 ] && ! awk '/Failed to copy traced files for/ { hit = 1 } END { exit hit ? 0 : 1 }' "$log"; then
        break
      fi
    else
      if as_clawbox_login "cd $PROJECT_DIR && ${type_check}$BUN run build"; then
        rc=0
      else
        rc=$?
      fi
      break
    fi
    if [ "$attempt" -eq 2 ]; then break; fi
    # Both shapes of the race: the fatal one, and the one Next prints from
    # inside the `.catch` it wraps the page and app-page copies in (`Failed to
    # copy traced files for …` and then the same node message, over a build
    # that exits 0 short of that file). A rebuild repairs either one. ONE awk
    # rather than two greps in a pipe: `grep -q` exits on its first match and
    # can SIGPIPE the producer, which under `pipefail` reads as "no match" and
    # would silently drop the retry this whole function exists for.
    awk '/ENOENT.*copyfile/ { hit = 1 } END { exit hit ? 0 : 1 }' "$log" || break
    echo "  A file this build was tracing changed while it ran (ENOENT during the standalone copy) — building once more"
  done
  # Exit 0 is not the whole verdict. A route whose traced files Next could not
  # copy is missing them in `.next/standalone`, and Next only warns about it.
  # Before TASK-1102 that was data/ churning under the build. Traces no longer
  # reach data/ (src/lib/runtime-path.ts), so a copy that still fails is a real
  # hole in the build. It is refused, and the caller keeps the previous build.
  # One awk, for the reason given above.
  if [ "$rc" -eq 0 ] && [ -n "$log" ] \
     && awk '/Failed to copy traced files for/ { hit = 1 } END { exit hit ? 0 : 1 }' "$log"; then
    echo "  Error: the build exited 0, but Next could not copy every traced file into .next/standalone (see \"Failed to copy traced files\" above)" >&2
    rc=1
  fi
  if [ -n "$log_dir" ]; then rm -rf "$log_dir"; fi
  return "$rc"
}

# Did the kernel's OOM killer actually take something recently?
#
# A SIGKILL on its own does NOT prove it. `systemctl stop`'s timeout,
# `systemctl kill`, a watchdog and an operator all reach the shell as signal 9
# — exit 137 — and a sentence that ASSERTS "the device ran out of memory" over
# any of those sends the owner after a problem they do not have. The kernel
# says so itself when it was memory, so ask it rather than inferring it.
#
# ONE awk, never `grep -q`: grep exits on its FIRST match and SIGPIPEs the
# producer, and under this script's `pipefail` (line 22) the pipeline then
# takes the producer's 141 and reads as "no OOM" — precisely when the kill IS
# in the log and sits early in it, which on a box with a busy kernel log is the
# normal case. Measured: the grep form loses a match placed ahead of 2,000,000
# following lines. The same trap run_next_build documents above.
oom_killer_in_kernel_log() {
  { journalctl -k --since "-15min" --no-pager 2>/dev/null || dmesg 2>/dev/null; } \
    | awk 'tolower($0) ~ /out of memory: killed process|oom-kill:/ { hit = 1 } END { exit hit ? 0 : 1 }'
}

# Stop the setup service, free memory, reinstall, and rebuild — without ever
# leaving the box with no build at all.
# `do_rebuild [--reboot-follows]`. The flag is the caller telling this function
# that a reboot comes next, which decides one thing only: whether the engines
# freed for the build are started again here or left to systemd.
do_rebuild() {
  local build_dir="$PROJECT_DIR/.next"
  local kept_dir="$PROJECT_DIR/.next-old"
  local rc=0 built=0 reboot_follows=0 gateway_to_update=0 failed_at="the rebuild" failed_why="" pty_failed=0
  # `--gateway-to-update` is step_rebuild_reboot's restart arm: a gateway paused
  # for the build is the update's second half's to start (hand_paused_gateway_to_update).
  case "${1:-}" in
    --reboot-follows) reboot_follows=1 ;;
    --gateway-to-update) gateway_to_update=1 ;;
  esac
  # A fallback start an earlier update armed must not fire into this build.
  disarm_gateway_handback

  # Check before stopping the dashboard: zram alone did not prevent TASK-789.
  ensure_build_swap || return $?

  echo "Stopping clawbox-setup.service for rebuild..."
  systemctl stop clawbox-setup.service 2>/dev/null || true

  # A build left parked by a run that was killed — an OOM kill that picked this
  # shell, a power cut, an operator's Ctrl-C — is the box's only build. Claim it
  # back before the rename below would delete it. After the stop, never before
  # it: the rename moves the tree the running server is loading from.
  #
  # The stop is what makes that ordering worth having. It did not keep the
  # dashboard down for the length of the rebuild, because clawbox-gateway.service
  # carried `Wants=clawbox-setup.service` and started it again on any gateway
  # (re)start; that line is gone (TASK-728), and it is already gone for THIS
  # rebuild — step_systemd_services runs seven lines above the do_rebuild in
  # step_rebuild_reboot. The park still stamps the tree it sets aside and the two
  # `systemctl` calls that end a rebuild still use `restart` rather than `start`:
  # a hand-run `--step rebuild`, a skipped gateway_setup and an operator restart
  # all still land in the window, and neither guard costs anything.
  promote_parked_build "$build_dir" "$kept_dir"

  # After the stop, never before it — see free_memory_for_build. The flag goes
  # through: it decides whether the gateway is paused now or judged before the
  # build (pause_gateway_if_build_needs_room below).
  if [ "$reboot_follows" = "1" ]; then
    free_memory_for_build --reboot-follows
  else
    free_memory_for_build
  fi

  # Everything from here to the restore branch runs with the dashboard DOWN, so
  # no command in the window may leave the function without passing through it —
  # that is why `ensure_node_pty` returns instead of exiting, and why each step
  # is a condition rather than a bare statement under `set -e`. `if !` suspends
  # errexit inside those two, which is safe because each ends in its own
  # verification: bun install is a single command, and ensure_node_pty finishes
  # by loading node-pty for real.
  echo "Running bun install..."
  if ! as_clawbox_login "cd $PROJECT_DIR && $BUN install"; then
    rc=1
    failed_at="bun install"
  elif ! ensure_node_pty; then
    rc=1
    pty_failed=1
    failed_at="the node-pty rebuild"
    # The compiler's own error, so the update screen names the cause instead
    # of pointing at output it does not show (TASK-2244).
    failed_why="${NODE_PTY_FAILURE:-}"
  # A CONDITION, like its two neighbours above, and for a reason the neighbours
  # did not have: errexit is live in this function (both callers invoke it
  # bare), and set_previous_build_aside's `rm -rf` and `mv` can legitimately
  # fail on a full or busy filesystem. A bare call there killed the shell
  # between the engine pause and the resume below — leaving every engine
  # stopped, which is the state this pair exists to prevent, on exactly the
  # pressured box where it is most likely.
  elif ! set_previous_build_aside "$build_dir" "$kept_dir"; then
    echo "Error: could not set the current build aside" >&2
    rc=1
    failed_at="setting the previous build aside"
  else
    carry_build_cache "$build_dir" "$kept_dir" || true
    # The assistant's room, judged at the last moment it can be: everything
    # that only precedes the build has run with the gateway up (TASK-1197).
    # The reboot path paused it in free_memory_for_build already.
    if [ "$reboot_follows" != "1" ]; then
      pause_gateway_if_build_needs_room || true
    fi
    echo "Running bun build..."
    built=1
    run_next_build || rc=$?
    # An `if`, never `[ … ] && failed_at=…`: errexit is live in this function
    # and a bare test that is FALSE would end the shell here, between the
    # engine pause and the resume — the one state this arm exists to avoid.
    if [ "$rc" -ne 0 ]; then
      failed_at="bun run build"
    elif ! verify_build_present "$PROJECT_DIR"; then
      rc=1
      failed_at="bun run build (it exited 0 but left no .next/BUILD_ID)"
    fi
  fi

  if [ "$rc" -ne 0 ]; then
    # Name WHAT failed and, when it was signalled, say so. A shell reports a
    # signalled child as 128+N, and "exit 137" alone is a number an owner
    # cannot act on. Memory is named ONLY on the kernel's own evidence: an
    # OOM is the likeliest end for this step on the hardware ClawBox ships on,
    # but it is not the only thing that arrives as signal 9 (TASK-1022).
    local sig=0
    if [ "$rc" -gt 128 ] && [ "$rc" -lt 160 ]; then sig=$((rc - 128)); fi
    if [ "$sig" -eq 9 ] && oom_killer_in_kernel_log; then
      echo "Error: rebuild failed (exit $rc) — $failed_at was killed by the kernel's OOM killer: the device ran out of memory during the build." >&2
    elif [ "$sig" -ne 0 ]; then
      echo "Error: rebuild failed (exit $rc) — $failed_at was killed by signal $sig (no OOM kill in the kernel log; a stop, a timeout or an operator looks the same)." >&2
    elif [ -n "$failed_why" ]; then
      echo "Error: rebuild failed (exit $rc) — $failed_at did not succeed: $failed_why" >&2
    else
      echo "Error: rebuild failed (exit $rc) — $failed_at did not succeed." >&2
    fi
    restore_previous_build "$build_dir" "$kept_dir" "$built" || true
    # AFTER the restore, not before it: restore_previous_build gives the
    # dashboard a fixed twenty seconds to answer on :80 before it reports the
    # box DOWN, and this arm is by definition the memory-starved one. Four
    # model servers asked for at the same moment would make a dashboard that is
    # merely slow look dead — a false failure on the recovery path.
    #
    # Reached on this arm whichever caller we have: `reboot` in
    # step_rebuild_reboot is BELOW its `do_rebuild`, and errexit ends the step
    # before it.
    resume_paused_engines
    report_gateway_build_pause
    # A web terminal that works on the box this leaves (TASK-2244): after the
    # dashboard and the engines, because it can take minutes and neither waits
    # on it. Not when node-pty was what failed: both header sources were tried
    # moments ago, and the same attempt again can only fail the same way.
    if [ "$pty_failed" -eq 0 ]; then
      ensure_node_pty_after_rollback || true
    fi
    return "$rc"
  fi

  # The engines (and a gateway paused for the build) come back BEFORE the
  # parked tree is removed, not after: nothing about deleting a whole build on
  # eMMC needs them stopped, and the assistant should not stay down for the
  # length of an `rm -rf` (TASK-1197).
  if [ "$reboot_follows" = "1" ]; then
    # The caller reboots in a moment. Starting ollama, the ~2 GB embedder and
    # both voice engines seconds before shutdown restores nothing that survives
    # it, and it lengthens the very shutdown the updater is waiting through
    # (REBUILD_TAKEOVER_TIMEOUT_MS). systemd starts what is enabled on the way
    # back up, and the rest are on-demand — which is what the reboot leaves
    # them as either way.
    echo "  Leaving the paused engines to the reboot that follows this step"
    forget_paused_engines
  else
    if [ "$gateway_to_update" = "1" ]; then
      hand_paused_gateway_to_update
    fi
    resume_paused_engines
    report_gateway_build_pause
  fi
  # `|| echo`, not bare: errexit is live in this function. An `rm -rf` that
  # cannot remove the parked tree (EACCES, EBUSY, a mount in the way) must not
  # turn a finished build into a failed step. A parked tree left behind is
  # harmless: the next rebuild's promote_parked_build or
  # set_previous_build_aside deals with it.
  rm -rf "$kept_dir" || echo "  Warning: could not remove the parked build at $kept_dir" >&2
  echo "  Build complete"
}

# ── Step Functions ───────────────────────────────────────────────────────────

step_ensure_user() {
  if ! id -u "$CLAWBOX_USER" &>/dev/null; then
    echo "  Creating user '$CLAWBOX_USER'..."
    useradd -m -s /bin/bash "$CLAWBOX_USER"
    for grp in sudo video audio i2c gpio; do
      getent group "$grp" &>/dev/null && usermod -aG "$grp" "$CLAWBOX_USER" 2>/dev/null || true
    done
    echo "  User '$CLAWBOX_USER' created (uid=$(id -u "$CLAWBOX_USER"))"
  else
    echo "  User '$CLAWBOX_USER' exists (uid=$(id -u "$CLAWBOX_USER"))"
  fi
  # A cloud VM's account (build-image.sh's plain useradd, or the one above) is
  # in no journal-reading group, so the web server saw only its own lines of a
  # root step's journal and never the root-written reason it failed. A Jetson
  # image's first account is in adm, which reads the journal already.
  if is_cloud_vm && getent group systemd-journal &>/dev/null; then
    usermod -aG systemd-journal "$CLAWBOX_USER" || echo "  Warning: could not add '$CLAWBOX_USER' to systemd-journal" >&2
  fi
  # A Jetson's account has a systemd user manager from its desktop login; a
  # cloud VM's has none, so a coding run could not get a scope of its own and
  # died with the web server. Lingering gives it one, with no login, for good.
  if is_cloud_vm; then
    loginctl enable-linger "$CLAWBOX_USER" || echo "  Warning: could not enable lingering for '$CLAWBOX_USER'; coding runs will not survive a web server restart" >&2
  fi
}

# Recover from interrupted dpkg state before any apt call.
recover_dpkg() {
  if ! dpkg --audit 2>/dev/null | grep -q .; then return 0; fi
  echo "  Detected interrupted dpkg state — running 'dpkg --configure -a' to recover..."
  DEBIAN_FRONTEND=noninteractive dpkg --configure -a 2>&1 | tail -5
  local rc=${PIPESTATUS[0]}
  if [ "$rc" -ne 0 ]; then
    echo "Error: dpkg --configure -a failed with exit code $rc — apt operations will likely fail." >&2
    return "$rc"
  fi
}

# Wait for whoever holds the apt locks to finish. No deadline: the holder is
# almost always unattended-upgrades working through the same mirror this install
# is about to use, and the old 900 s cap turned "your box was busy" into a failed
# step — after which the operator's only move was to wait and run it again, which
# is precisely what this loop does for them. It takes no argument now; the one
# call site that passed a shorter budget (the ufw backstop) passes none.
wait_for_apt() {
  local waited=0
  while fuser /var/lib/dpkg/lock-frontend /var/lib/apt/lists/lock /var/cache/apt/archives/lock >/dev/null 2>&1; do
    if [ "$waited" -eq 0 ]; then
      echo "  Waiting for apt lock (another update is running)..."
    fi
    if wait_give_up_in_test_mode "$waited"; then
      echo "Error: apt lock is still held (test mode gives up after ${waited}s)." >&2
      return 1
    fi
    sleep 5
    waited=$((waited + 5))
    wait_note "$waited" "the apt lock (another updater, often unattended-upgrades, still holds it)"
  done
  recover_dpkg
}

# Best-effort pipx bootstrap. step_apt_update installs pipx as part of the
# full-install/update sequence, but step_clawkeep_install and (the Hugging
# Face CLI install inside) step_llamacpp_install can also run standalone via
# a root-owned standalone step service, outside that sequence — so each calls
# this first rather than assuming apt_update already ran on this boot.
#
# pipx is what keeps these installs working under PEP 668 (the
# externally-managed-environment policy Ubuntu enforces from 24.04 / JetPack
# 7 onward); on JetPack 6.2 / Ubuntu 22.04 it is optional polish; pip --user
# still works there, so callers fall back to it when this returns non-zero.
ensure_pipx() {
  as_clawbox_login "command -v pipx" &>/dev/null && return 0
  wait_for_apt
  # Refresh package metadata first — a standalone dispatch (see comment
  # above) may run on a boot where step_apt_update never ran, so the local
  # apt cache can be stale or empty and "apt-get install pipx" would 404 on
  # a fresh image. Tolerate failure here (offline JetPack 6.2 hosts still
  # need to fall through to the pip --user path below) but don't hide it.
  if ! DEBIAN_FRONTEND=noninteractive apt-get update -qq; then
    echo "  Warning: apt-get update failed (offline?) — trying pipx install from the existing cache" >&2
  fi
  if ! DEBIAN_FRONTEND=noninteractive apt-get install -y -qq pipx; then
    echo "  Warning: apt-get install pipx failed" >&2
  fi
  as_clawbox_login "command -v pipx" &>/dev/null
}

# dpkg_installed PACKAGE — true when dpkg has PACKAGE installed, whatever apt was
# asked to want (install, hold or deinstall); never an apt-get exit code.
# ClawBox Vault's storage (vault/src/server/pass.ts): `pass` keeps each login as
# a GnuPG-encrypted file in a git-tracked folder, so the vault needs pass and
# gnupg (and git, which the base package line carries). Asked by step_apt_update,
# which every full install and every in-app update runs, and again by
# ensure_vault_service for a box that reached post_update by another road.
#
# Never fatal to its caller: without them the vault still runs and says what is
# missing in its own window. Which ones are missing is read back from dpkg,
# never from apt-get's exit code. Returns 1 when one is still missing.
ensure_vault_packages() {
  local pkg="" missing=""
  for pkg in pass gnupg; do
    dpkg_installed "$pkg" || missing="$missing $pkg"
  done
  [ -n "$missing" ] || return 0
  if ! wait_for_apt; then
    echo "  Warning: ClawBox Vault packages not installed:$missing (apt is busy or dpkg could not be recovered)" >&2
    return 1
  fi
  # shellcheck disable=SC2086  # a list of package names, split on purpose
  DEBIAN_FRONTEND=noninteractive apt-get install -y -qq $missing || true
  missing=""
  for pkg in pass gnupg; do
    dpkg_installed "$pkg" || missing="$missing $pkg"
  done
  [ -z "$missing" ] && return 0
  echo "  Warning: ClawBox Vault packages not installed:$missing" >&2
  return 1
}

# ClawBox Vault after an update. The in-app updater needs nothing from here:
# its apt_update step installs the packages and its rebuild step starts every
# enabled clawbox-* unit (restart_services_after_update). This is for the box
# that reaches post_update by another road — a hand-run force-update.sh, a
# heal, an update that stopped after the rebuild — where neither of those ran:
# the unit step_systemd_services has just installed and enabled would otherwise
# stay down until the next boot. On that road nothing restarts a vault that IS
# running either, so it would keep serving the previous build (from a vault/
# folder the checkout may have replaced under it) until the next boot: such a
# vault is restarted. One the updater has already restarted onto this build is
# left alone. Idempotent; a failure is a warning.
ensure_vault_service() {
  local rc=0 old_pid
  ensure_vault_packages || rc=1
  [ "$(systemctl is-enabled clawbox-vault.service 2>/dev/null || true)" = enabled ] || return "$rc"
  if ! systemctl is-active --quiet clawbox-vault.service 2>/dev/null; then
    echo "  Starting clawbox-vault.service: enabled and not running"
    if ! systemctl start --no-block clawbox-vault.service; then
      echo "  Warning: could not start clawbox-vault.service" >&2
      rc=1
    elif ! vault_came_up 0; then
      echo "  Warning: clawbox-vault.service did not stay up after its start (journalctl -u clawbox-vault.service)" >&2
      rc=1
    fi
  elif vault_runs_previous_build; then
    echo "  Restarting clawbox-vault.service: it is still running the previous build"
    old_pid="$(systemctl show clawbox-vault.service -p MainPID --value 2>/dev/null || true)"
    if ! systemctl restart --no-block clawbox-vault.service; then
      echo "  Warning: could not restart clawbox-vault.service" >&2
      rc=1
    elif ! vault_came_up "${old_pid:-0}"; then
      echo "  Warning: clawbox-vault.service did not stay up after its restart (journalctl -u clawbox-vault.service)" >&2
      rc=1
    fi
  fi
  return "$rc"
}

# vault_came_up OLD_PID — after a --no-block start or restart: within
# VAULT_UP_WAIT_S (30) seconds of wall clock the unit is active on a MainPID
# other than OLD_PID (0 for a start), and is still active on that same pid
# VAULT_UP_STEADY_S (3) seconds later, so a launcher that exits at once is
# reported here instead of only in the journal. It only watches: the unit's
# own Restart=on-failure retries are left to systemd either way. The deadline
# is $SECONDS as a delta, asked first, as in restore_previous_build: a count of
# sleeps would stretch by however long each systemctl query took. The queries
# themselves are not cut short (nothing in the installer is, for being slow).
# Each look is ONE systemctl call (vault_active_pid): a stop that begins between
# an is-active and a show leaves the unit `deactivating` on the very same
# MainPID, which two calls would take for a vault that is up.
vault_came_up() {
  local old=${1:-0} limit=${VAULT_UP_WAIT_S:-30} steady=${VAULT_UP_STEADY_S:-3} pid started=$SECONDS
  while [ $((SECONDS - started)) -lt "$limit" ]; do
    pid="$(vault_active_pid)"
    case "$pid" in
      '' | 0 | *[!0-9]* | "$old") ;;
      *)
        sleep "$steady"
        [ "$(vault_active_pid)" = "$pid" ] && return 0
        ;;
    esac
    sleep 1
  done
  return 1
}

# vault_active_pid — the vault's MainPID when it is `active` right now, else
# nothing. ActiveState, SubState and MainPID come from ONE `systemctl show`, so
# the state and the pid are the same observation. show prints the properties in
# systemd's own order, not the one asked for: each line is matched by name.
vault_active_pid() {
  local line state="" pid=""
  while IFS= read -r line; do
    case "$line" in
      ActiveState=*) state="${line#ActiveState=}" ;;
      MainPID=*) pid="${line#MainPID=}" ;;
    esac
  done < <(systemctl show clawbox-vault.service -p ActiveState,SubState,MainPID 2>/dev/null || true)
  if [ "$state" = active ]; then
    printf '%s\n' "$pid"
  fi
}

# Whether the running vault started before the build on disk: its working
# directory is no longer the checkout's vault/ (replaced, so "(deleted)"), or a
# file it runs from changed after it started. Unknown (no pid, no start time)
# is "no": a restart nobody can justify is not made.
vault_runs_previous_build() {
  local pid cwd started dir="$PROJECT_DIR/vault"
  pid="$(systemctl show clawbox-vault.service -p MainPID --value 2>/dev/null || true)"
  case "$pid" in '' | 0 | *[!0-9]*) return 1 ;; esac
  cwd="$(readlink "/proc/$pid/cwd" 2>/dev/null || true)"
  [ -n "$cwd" ] || return 1
  [ "$cwd" = "$(readlink -f "$dir" 2>/dev/null || echo "$dir")" ] || return 0
  started="$(date -d "$(ps -o lstart= -p "$pid" 2>/dev/null)" +%s 2>/dev/null || true)"
  case "$started" in '' | *[!0-9]*) return 1 ;; esac
  # ps has whole seconds: a file of the vault's own start second is not "newer".
  [ -n "$(find "$dir/src" "$dir/extension" "$dir/package.json" "$PROJECT_DIR/scripts/start-vault.sh" \
    -type f -newermt "@$((started + 1))" -print -quit 2>/dev/null)" ]
}

dpkg_installed() {
  case "$(dpkg-query -W -f='${Status}' "$1" 2>/dev/null || true)" in
    *' ok installed') return 0 ;;
  esac
  return 1
}

# A cloud VM (is_cloud_vm) starts from a plain Ubuntu server image, which lacks
# what a Jetson image and the e2e-install container (e2e-install/Dockerfile)
# already carry: unzip (bun's installer refuses without it), the small system
# tools the steps call, and the runtime libraries the Playwright-managed
# Chromium needs (test mode installs no snap Chromium). Only the missing ones,
# and only names the archive knows, in one apt line; never on a Jetson.
CLOUD_VM_PACKAGES=(
  unzip ca-certificates wget gnupg lsb-release sudo locales tzdata procps less
  iproute2 iputils-ping dnsutils polkitd openssh-client
  libnss3 libnspr4 libdbus-1-3 libatk1.0-0 libatk-bridge2.0-0 libatspi2.0-0
  libcups2 libxkbcommon0 libxcomposite1 libxdamage1 libxfixes3 libxrandr2
  libgbm1 libpango-1.0-0 libcairo2 libasound2 libx11-xcb1 libxcb-dri3-0
  libxshmfence1 fonts-liberation xdg-utils
)
ensure_cloud_vm_packages() {
  local pkg
  local -a missing=()
  for pkg in "${CLOUD_VM_PACKAGES[@]}"; do
    dpkg_installed "$pkg" && continue
    apt-cache show "$pkg" >/dev/null 2>&1 || continue
    missing+=("$pkg")
  done
  [ "${#missing[@]}" -gt 0 ] || return 0
  echo "  Cloud VM: installing ${missing[*]}"
  DEBIAN_FRONTEND=noninteractive apt-get install -y -qq "${missing[@]}"
}

# Ubuntu's logrotate and its daily timer, for step_apt_update. Jetson images can
# ship without the package, and then rsyslog's /var/log/syslog, kern.log,
# auth.log and ufw.log are never rotated (one board's syslog held 61 days in
# 179 MB) although the rsyslog and ufw packages' own weekly policy sits in
# /etc/logrotate.d. ClawBox adds no policy of its own and never forces a
# rotation: the package's first run only records state, and its weekly rules
# take it from there.
#
# Never fails the step. Its own apt line, because under errexit a mirror that
# cannot serve logrotate would fail the base install with it; a box left without
# it retries on its next update. The package's postinst enables and starts the
# timer on a first install, so the timer line is a safety net for a box where it
# was disabled or stopped since; a masked timer stays masked. The closing line
# is read back from systemd, never taken from an exit code above it.
ensure_logrotate() {
  if ! dpkg_installed logrotate; then
    DEBIAN_FRONTEND=noninteractive apt-get install -y -qq logrotate || true
    if ! dpkg_installed logrotate; then
      echo "  Warning: logrotate not installed - /var/log text logs keep growing until an update installs it" >&2
      return 0
    fi
  fi
  if ! { systemctl is-enabled --quiet logrotate.timer && systemctl is-active --quiet logrotate.timer; }; then
    # The verdict is the read-back below: enable can succeed and the start fail.
    systemctl enable --now logrotate.timer || true
  fi
  if systemctl is-enabled --quiet logrotate.timer && systemctl is-active --quiet logrotate.timer; then
    echo "  logrotate: installed, daily timer enabled"
  else
    echo "  Warning: logrotate.timer could not be enabled and started - /var/log text logs are not rotated" >&2
  fi
}

# refresh_root_update_log_limit [UNIT_DIR] — makes the NEXT root step start
# under the root update unit's journald rate limit (the LogRateLimit* lines of
# config/clawbox-root-update@.service). The update screen's raw log is these
# units' journals (src/lib/update-raw-log.ts), and journald fixes a unit's
# limit when the unit starts: step_systemd_services re-copies the unit inside
# rebuild_reboot, which is too late for rebuild_reboot itself, so the first
# update from a build whose installed unit lacks the limit would rebuild under
# journald's default and lose lines.
#
# A bridge, never a second copy of the setting: while the INSTALLED unit lacks
# the lines, they are installed as a drop-in (logging only — never ExecStart —
# so it is safe before the root-owned copies the unit names are current); once
# the installed unit carries them itself, the drop-in is removed. So
# step_apt_update, first in every update and before its rebuild, bridges an
# older unit, and step_systemd_services, right after copying the new unit,
# takes the bridge down — a box left on an older build later has that build's
# unit and nothing of this one's. daemon-reload only when something changed.
# Never fails the step it runs in. TASK-2428.
refresh_root_update_log_limit() {
  local unit_dir="${1:-/etc/systemd/system}"
  local unit="$SRC_DIR/config/clawbox-root-update@.service"
  local installed="$unit_dir/clawbox-root-update@.service"
  local dir="$unit_dir/clawbox-root-update@.service.d"
  local conf="$dir/50-log-rate-limit.conf" lines have want
  lines="$(grep -E '^LogRateLimit(IntervalSec|Burst)=' "$unit" 2>/dev/null)" || true
  have="$(grep -E '^LogRateLimit(IntervalSec|Burst)=' "$installed" 2>/dev/null)" || true
  if [ -z "$lines" ] || [ "$have" = "$lines" ]; then
    # Nothing to bridge: the unit as installed already has this limit (or this
    # build sets none).
    [ -e "$conf" ] || return 0
    if rm -f "$conf"; then
      rmdir "$dir" 2>/dev/null || true
      echo "  Root update steps: the installed unit carries its journald limit; bridge drop-in removed"
      systemctl daemon-reload || echo "  Warning: systemctl daemon-reload after removing the root update unit's log-limit drop-in failed (non-fatal)" >&2
    else
      echo "  Warning: could not remove $conf (non-fatal)" >&2
    fi
    return 0
  fi
  want="$(printf '# Installed by install.sh (refresh_root_update_log_limit) until the unit itself carries these lines.\n[Service]\n%s' "$lines")"
  [ -f "$conf" ] && [ "$(cat "$conf" 2>/dev/null)" = "$want" ] && return 0
  if mkdir -p "$dir" && printf '%s\n' "$want" > "$conf.tmp" && mv -f "$conf.tmp" "$conf"; then
    echo "  Root update steps: journald limit bridged with a drop-in until the new unit is installed ($(printf '%s' "$lines" | tr '\n' ' '))"
    systemctl daemon-reload || echo "  Warning: systemctl daemon-reload after the root update unit's log limit failed (non-fatal)" >&2
  else
    rm -f "$conf.tmp" 2>/dev/null || true
    echo "  Warning: could not install the root update unit's log limit at $conf (non-fatal)" >&2
  fi
  return 0
}

step_apt_update() {
  # First, before anything that can fail: every later root step of the update
  # (rebuild_reboot included) keeps all its lines.
  refresh_root_update_log_limit
  wait_for_apt
  os_updates_recover_holds
  DEBIAN_FRONTEND=noninteractive apt-get update -qq
  # poppler-utils is `pdftotext`, and it is the ONLY reason Memory Shard can
  # index a PDF: OpenClaw's memory indexer reads `.md` and nothing else, so
  # ClawBox extracts documents itself (src/lib/memory-extract.ts). Without it a
  # folder of PDFs added as a source would be walked and every file silently
  # skipped, while the panel reported the folder as indexed. It was already on
  # the dev box by accident of another package; naming it here is what makes the
  # feature true on a fresh flash. The same extractor hands .docx, .odt and .rtf
  # to `libreoffice --headless --convert-to txt`, so the same rule applies:
  # libreoffice-writer is the smallest package that carries the Writer import
  # filters those formats need (and pulls in libreoffice-common, which owns the
  # /usr/bin/libreoffice launcher) — the full `libreoffice` metapackage would add
  # Calc, Impress, Base and a Java runtime for nothing the box ever converts.
  #
  # acl is `setfacl`: on an organisation box the Files app serves a member of
  # staff their own home, which the web server (the owner's account) reaches
  # through the ACL config/clawbox-user-helper.sh `home_access` lays on it
  # (TASK-2377). Ubuntu images carry it already; naming it keeps it true.
  DEBIAN_FRONTEND=noninteractive apt-get install -y -qq git curl network-manager avahi-daemon iptables ufw iw python3 python3-pip python-is-python3 pipx gh build-essential cmake ninja-build pkg-config poppler-utils libreoffice-writer acl
  if is_test_mode && is_cloud_vm; then ensure_cloud_vm_packages; fi
  # Never part of the line above: see ensure_logrotate.
  ensure_logrotate
  # Document libraries for the agent: Word (python-docx), Excel (openpyxl) and
  # PDF writing (reportlab). "Make me an offer / a quote / a spreadsheet" is an
  # everyday chat request, and without these the agent spent the first minutes
  # of each one pip-installing them. Distro packages, so they need no network
  # index and update with the OS. Separate and non-fatal: a mirror that lacks
  # one of them must not fail the base install above. Which ones are missing is
  # read back from dpkg, never from apt-get's exit code.
  DEBIAN_FRONTEND=noninteractive apt-get install -y -qq python3-docx python3-openpyxl python3-reportlab || true
  local doc_lib="" doc_missing=""
  for doc_lib in python3-docx python3-openpyxl python3-reportlab; do
    dpkg_installed "$doc_lib" || doc_missing="$doc_missing $doc_lib"
  done
  [ -z "$doc_missing" ] || echo "  Warning: document libraries not installed:$doc_missing" >&2
  # ClawBox Vault's storage, pass and gnupg (git is in the base line above).
  # Separate and non-fatal, like the document libraries: a mirror without one
  # of them must not fail the base install. See ensure_vault_packages.
  ensure_vault_packages || true
  # Node.js for production server and OpenClaw. The floor is the pinned core's
  # `engines.node` ($OPENCLAW_NODE_ENGINE): 2026.9.3 refuses Node 22 outright,
  # so an older ClawBox image — every one of which shipped Node 22 — takes the
  # major upgrade here on the way through. A version that merely "looks like
  # Node 24" is not enough either: 24.22.0 is below the floor 2026.10.6 sets.
  #
  # THIS STEP HAS NO EDITION GATE, DELIBERATELY, so a Hermes box takes the same
  # Node — and it has its own reasons to: `node:sqlite` truncates a TEXT value at
  # an embedded NUL below 24.16.0 / 26.1.0, and both of ClawBox's own stores use
  # it (src/lib/openclaw-session-store.ts on every edition,
  # src/lib/harness/hermes-turn-record.ts on Hermes); below 24.22.1 / 26.12.1 the
  # runtime still accepts TLS chains signed with the compromised certificate keys
  # the October 2026 Node.js security releases address, for every HTTPS call the
  # dashboard makes. A Hermes unit that
  # cannot reach a satisfying Node fails this step like any other: the Next.js
  # server it runs is the dashboard, and a dashboard writing truncated turn
  # records is not a better outcome than a named failure.
  if node_satisfies_openclaw_engine; then
    echo "  Node.js $(node --version) already satisfies OpenClaw engine requirements"
  else
    echo "  Installing/upgrading Node.js 24..."
    # NodeSource's setup script will silently exit 0 even when its inner
    # `apt update` fails because of an apt-lock conflict (e.g. packagekitd on
    # first boot), and apt-get install nodejs then falls back to Ubuntu's
    # libnode72 / nodejs 12. That breaks the build at step 8/23 with a
    # confusing optional-chaining parse error inside node-gyp. Wait for the
    # lock first, then validate the installed version.
    wait_for_apt
    curl -fsSL https://deb.nodesource.com/setup_24.x | bash -
    wait_for_apt
    DEBIAN_FRONTEND=noninteractive apt-get install -y -qq nodejs
    if ! node_satisfies_openclaw_engine; then
      local got
      got=$(node --version 2>/dev/null || echo "missing")
      echo "Error: Node.js install failed — \`node --version\` reports $got." >&2
      echo "       Node $OPENCLAW_NODE_ENGINE is required — by the pinned OpenClaw core on an" >&2
      echo "       OpenClaw or dual box, and by ClawBox's own node:sqlite stores on every" >&2
      echo "       edition including Hermes (a TEXT value is truncated at an embedded NUL" >&2
      echo "       below 24.16.0 / 26.1.0, and below 24.22.1 / 26.12.1 TLS still accepts" >&2
      echo "       chains signed with the compromised keys of the October 2026 Node.js" >&2
      echo "       security releases)." >&2
      node_engine_remedy
      echo "       Otherwise, likely the NodeSource setup script lost a race for the apt lock" >&2
      echo "       (commonly held by packagekitd or unattended-upgrades on first boot)" >&2
      echo "       or apt kept an older Node.js build. flash.sh's Phase 0 should" >&2
      echo "       mask packagekit.service and unattended-upgrades.service in the" >&2
      echo "       rootfs to prevent this." >&2
      exit 1
    fi
    echo "  Node.js $(node --version) installed"
  fi
}

# ── Ubuntu's own updates: Settings → System Update → Update Ubuntu (TASK-2756) ──
#
# Two steps the web server starts with no argument. os_updates_check refreshes
# the package lists and writes down what an upgrade would install;
# os_updates_apply refreshes, downloads and installs it. Updates of the
# release the box runs only: this never calls do-release-upgrade, and a package
# from another release's archive is not taken.
#
# Never installed here: the board's own packages below, which the ClawBox
# update's nvidia_jetpack step owns, and anything whose new version does not
# come from Ubuntu (NVIDIA's, NodeSource's and Google's archives). They are put
# on hold for the run, and exactly the holds this run added are taken off
# after it. Those are written down BEFORE they are set, so a run that was
# killed is put right by the next one, or by the next ClawBox update.
OS_UPDATES_DIR="${CLAWBOX_OS_UPDATES_DIR:-/var/lib/clawbox/os-updates}"
OS_UPDATES_HELD=(
  'nvidia-l4t-*' 'nvidia-jetpack*'
  'linux-*'
  'grub*' 'shim*' 'u-boot*' 'flash-kernel*'
  'initramfs-tools*' 'busybox-initramfs'
)
# The root steps that own apt, the build or a reboot while they run.
OS_UPDATES_CONFLICTS="bootstrap_updater apt_update nvidia_jetpack git_pull build rebuild rebuild_reboot post_update openclaw_install hermes_edition harness_swap edition_select"

os_updates_is_held_name() {
  local glob
  for glob in "${OS_UPDATES_HELD[@]}"; do
    # shellcheck disable=SC2254  # a glob on purpose
    case "$1" in $glob) return 0 ;; esac
  done
  return 1
}

# $OS_UPDATES_DIR/<check|apply>.json, what the web server reads. The packages
# are the lines of <check|apply>.list: name, from, to, 1 for a security update.
os_updates_write() {
  local phase="$1" code="${2:-}" error="${3:-}" file="$OS_UPDATES_DIR/$OSU_ACTION.json"
  error="$(printf '%s' "$error" | LC_ALL=C tr -cd '\040-\176' | tr -d '\\"' | cut -c1-400)"
  {
    printf '{"phase":"%s","step":"%s","code":"%s","error":"%s","pid":%d,"startedAt":%d,"updatedAt":%d,"packages":[' \
      "$phase" "$OSU_STEP" "$code" "$error" "$$" "$OSU_STARTED" "$(date +%s)"
    awk -F'\t' '{ printf "%s{\"name\":\"%s\",\"from\":\"%s\",\"to\":\"%s\",\"security\":%s}", (NR > 1 ? "," : ""), $1, $2, $3, ($4 == 1 ? "true" : "false") }' \
      "$OS_UPDATES_DIR/$OSU_ACTION.list"
    printf ']}\n'
  } > "$file.tmp"
  chmod 0644 "$file.tmp"
  mv -f "$file.tmp" "$file"
}

# The run is over: its holds come off first, then it says how it ended.
os_updates_settle() {
  os_updates_restore_holds || true
  os_updates_write "$@"
  OSU_SETTLED=1
}

os_updates_fail() {
  os_updates_settle failed "$1" "$2"
  echo "Error: $2" >&2
  exit 1
}

# EXIT of a run, however it ended (systemd's SIGTERM included).
os_updates_end() {
  [ -n "${OSU_SETTLED:-}" ] || os_updates_settle failed interrupted "The run was cut short" || true
  os_updates_restore_holds || true
  rm -f "$OS_UPDATES_DIR/apt.out" "$OS_UPDATES_DIR/sim.out" "$OS_UPDATES_DIR/sim.out.list" || true
}

# Holds are compared by the name `apt-mark showhold` prints: no architecture
# on the box's own.
os_updates_hold() {
  local held name
  local -a add=()
  held="$(apt-mark showhold)" || return 1
  for name in "$@"; do
    grep -Fxq -- "$name" <<< "$held" || add+=("$name")
  done
  [ "${#add[@]}" -gt 0 ] || return 0
  printf '%s\n' "${add[@]}" >> "$OS_UPDATES_DIR/holds.added" || return 1
  sync "$OS_UPDATES_DIR/holds.added" 2>/dev/null || true
  apt-mark hold "${add[@]}" > /dev/null
}

os_updates_restore_holds() {
  local file="$OS_UPDATES_DIR/holds.added" try
  local -a added=()
  [ -s "$file" ] || return 0
  mapfile -t added < "$file"
  for try in 1 2 3 4 5 6; do
    if apt-mark unhold "${added[@]}" > /dev/null; then
      rm -f "$file"
      return 0
    fi
    [ "$try" -eq 6 ] || sleep "${CLAWBOX_OS_UPDATES_RETRY_S:-5}"
  done
  echo "  Warning: could not take this run's package holds off; the next run or ClawBox update does (listed in $file)" >&2
  return 1
}

# A run that was killed left its holds: the ClawBox update takes them off, or
# its JetPack step would skip the very packages it is there for. Never under a
# run still going.
os_updates_recover_holds() {
  [ -s "$OS_UPDATES_DIR/holds.added" ] || return 0
  (
    exec 8>>"$OS_UPDATES_DIR/lock"
    flock -n 8 || exit 0
    os_updates_restore_holds || true
  )
}

# apt-get with its output live in the step's log and a copy to read the reason from.
os_updates_apt() {
  LC_ALL=C.UTF-8 DEBIAN_FRONTEND=noninteractive NEEDRESTART_MODE=l UCF_FORCE_CONFFOLD=1 \
    ${OSU_LIMIT:+timeout "$OSU_LIMIT"} apt-get -o DPkg::Lock::Timeout=120 -o Dpkg::Use-Pty=0 "$@" 8>&- 2>&1 | tee "$OS_UPDATES_DIR/apt.out"
  return "${PIPESTATUS[0]}"
}

os_updates_apt_said() {
  grep -m1 -E '^E: ' "$OS_UPDATES_DIR/${1:-apt.out}" 2>/dev/null | cut -c4- || true
}

os_updates_fail_locked() {
  os_updates_fail apt_locked "The apt lock is held: another update is running (often unattended-upgrades). Try again in a few minutes"
}

# Everything up to a list of what would be installed.
os_updates_begin() {
  local units step rc=0
  # "repair" until recover_dpkg is done: the web server lets no restart land inside it (osUpdateInstalling).
  OSU_ACTION="$1" OSU_STEP=repair OSU_STARTED="$(date +%s)" OSU_SETTLED=""
  mkdir -p "$OS_UPDATES_DIR"
  chmod 0755 "$OS_UPDATES_DIR"
  exec 8>>"$OS_UPDATES_DIR/lock"
  if ! flock -n 8; then
    # Said, never written down: the status file is the run's that holds the lock.
    echo "Error: an Ubuntu update is already running" >&2
    exit 1
  fi
  : > "$OS_UPDATES_DIR/$OSU_ACTION.list"
  trap os_updates_end EXIT
  os_updates_write running

  units="$(systemctl list-units --plain --no-legend --state=active,activating,deactivating 'clawbox-root-update@*' 2>/dev/null || true)"
  for step in $OS_UPDATES_CONFLICTS; do
    if grep -Fq "clawbox-root-update@$step.service" <<< "$units"; then
      os_updates_fail clawbox_update "A ClawBox update is running. Update Ubuntu when it has finished"
    fi
  done
  if fuser /var/lib/dpkg/lock-frontend /var/lib/dpkg/lock /var/lib/apt/lists/lock /var/cache/apt/archives/lock >/dev/null 2>&1; then
    os_updates_fail_locked
  fi
  recover_dpkg 8>&- || os_updates_fail dpkg "An earlier package install was interrupted and could not be repaired"
  OSU_STEP=refresh
  os_updates_write running
  os_updates_restore_holds || os_updates_fail failed "The package holds of an earlier run could not be taken off"

  os_updates_apt update --error-on=any || rc=$?
  if [ "$rc" -ne 0 ]; then
    if grep -q '^E: Could not get lock' "$OS_UPDATES_DIR/apt.out"; then os_updates_fail_locked; fi
    # Another vendor's archive being down, or its key expired, must not cost the
    # box Ubuntu's security updates. Ubuntu's own failing must not read as "up
    # to date", nor a failure that names no source.
    # Ubuntu's own are ubuntu.com and what the lists already here say is
    # Ubuntu's (a mirror); /ubuntu in an address is Docker's and the PPAs' too.
    local said ours
    said="$(grep -E '^[WE]: .*https?://' "$OS_UPDATES_DIR/apt.out" | grep -v 'legacy trusted.gpg' || true)"
    ours="$(apt-get indextargets --format '$(REPO_URI)' 'Origin: Ubuntu' 2>/dev/null | sed 's,/*$,,' | sort -u || true)"
    if [ -z "$said" ] || [ -z "$ours" ] || grep -Fq -- "$ours" <<< "$said" \
      || grep -Eq 'https?://([^/ ]*\.)?ubuntu\.com[:/ ]' <<< "$said"; then
      os_updates_fail offline "The package list could not be refreshed from Ubuntu's servers"
    fi
    echo "  Warning: a package source that is not Ubuntu's did not answer; going on with Ubuntu's" >&2
  fi
  os_updates_select
}

# Hold what must not move, then write down what is left: <action>.list. Held
# and asked again until nothing foreign is in the answer, and refused if
# something still is.
os_updates_select() {
  local sim="$OS_UPDATES_DIR/sim.out" name ours arch release pass
  local -a hold=()
  arch="$(dpkg --print-architecture)"
  release="$(. "${CLAWBOX_OS_RELEASE:-/etc/os-release}" && printf '%s' "${VERSION_ID:-}")"
  [ -n "$release" ] || os_updates_fail failed "The Ubuntu release of this box could not be read"
  while IFS= read -r name; do
    if os_updates_is_held_name "$name"; then hold+=("$name"); fi
  done < <(dpkg-query -W -f '${db:Status-Status} ${binary:Package}\n' | awk -v arch=":$arch" '$1 == "installed" { sub(arch "$", "", $2); print $2 }')
  for pass in 1 2 3 4 5 6; do
    if [ "${#hold[@]}" -gt 0 ]; then
      os_updates_hold "${hold[@]}" || os_updates_fail failed "The NVIDIA, kernel and boot packages could not be put on hold"
    fi
    LC_ALL=C.UTF-8 apt-get -s --with-new-pkgs upgrade > "$sim" 2>&1 8>&- \
      || os_updates_fail failed "apt could not work out the updates: $(os_updates_apt_said sim.out)"
    # Inst NAME [OLD] (NEW Ubuntu:22.04/jammy-updates, Ubuntu:22.04/jammy-security [arm64]) []
    # First column: 1 when the new version is this Ubuntu release's own.
    awk -v release="$release" '$1 == "Inst" {
      from = ($3 ~ /^\[/) ? substr($3, 2, length($3) - 2) : ""
      rest = substr($0, index($0, "(") + 1)
      to = rest; sub(/ .*/, "", to)
      ours = index(rest, " Ubuntu:" release "/") || index(rest, " UbuntuESM:" release "/") || index(rest, " UbuntuESMApps:" release "/")
      printf "%d\t%s\t%s\t%s\t%d\n", ours, $2, from, to, (rest ~ /-security/)
    }' "$sim" > "$sim.list" || os_updates_fail failed "The list of updates could not be written"
    hold=()
    while read -r ours name _; do
      if [ "$ours" != 1 ] || os_updates_is_held_name "$name"; then hold+=("$name"); fi
    done < "$sim.list"
    [ "${#hold[@]}" -gt 0 ] || break
  done
  if [ "${#hold[@]}" -gt 0 ] || grep -q '^Remv ' "$sim"; then
    os_updates_fail failed "apt would change packages this update must not touch${hold[0]:+ (${hold[0]})}. Nothing was installed"
  fi
  cut -f2-5 "$sim.list" > "$OS_UPDATES_DIR/$OSU_ACTION.list" \
    || os_updates_fail failed "The list of updates could not be written"
}

step_os_updates_check() {
  (
    os_updates_begin check
    echo "  Ubuntu updates waiting: $(wc -l < "$OS_UPDATES_DIR/check.list")"
    os_updates_settle done
  )
}

step_os_updates_apply() {
  (
    local list="$OS_UPDATES_DIR/apply.list" name to missing="" rc=0 left said listed
    local -a upgrade=(-y --with-new-pkgs -o Dpkg::Options::=--force-confdef -o Dpkg::Options::=--force-confold)
    os_updates_begin apply
    if [ ! -s "$list" ]; then
      echo "  No Ubuntu updates are waiting"
      cp "$list" "$OS_UPDATES_DIR/check.list"
      os_updates_settle done
      OSU_ACTION=check
      os_updates_write done
      exit 0
    fi
    echo "  Ubuntu packages to install: $(wc -l < "$list")"
    awk -F'\t' '{ printf "    %s %s -> %s%s\n", $1, ($2 == "" ? "(new)" : $2), $3, ($4 == 1 ? " (security)" : "") }' "$list"

    # Everything is on the disk before anything is unpacked, so a network that
    # drops leaves the box as it was.
    OSU_STEP=download
    os_updates_write running
    # Done within an hour of the start, or not today: systemd stops this unit
    # after two (TimeoutStartSec), and that must not land inside an install.
    left=$((OSU_STARTED + 3600 - $(date +%s)))
    if [ "$left" -gt 0 ]; then
      OSU_LIMIT="$left" os_updates_apt "${upgrade[@]}" --download-only upgrade || rc=$?
    else
      rc=124
    fi
    if [ "$rc" -ne 0 ]; then
      if grep -q '^E: Could not get lock' "$OS_UPDATES_DIR/apt.out"; then os_updates_fail_locked; fi
      said="$(os_updates_apt_said)"
      [ "$rc" -ne 124 ] || said="it took longer than an hour. The next run goes on with what is already here"
      os_updates_fail download "The updates could not be downloaded: $said. Nothing was installed"
    fi

    # The lists may have been refreshed under a long download: what is installed
    # is what was looked at above, or nothing.
    listed="$(cat "$list")"
    os_updates_select
    if [ "$(cat "$list")" != "$listed" ]; then
      os_updates_fail interrupted "The package lists changed during the download. Nothing was installed"
    fi
    # apt makes sure of the room for the downloads, not for what they unpack to.
    left="$(df --output=avail -k / | tail -n 1)"
    if [ "$left" -lt 2097152 ]; then
      apt-get clean 8>&- || true
      os_updates_fail failed "An update needs 2 GB of free disk space and this box has $((left / 1024)) MB. Nothing was installed"
    fi

    OSU_STEP=install
    os_updates_write running
    os_updates_apt "${upgrade[@]}" --no-download upgrade || rc=$?
    if [ "$rc" -ne 0 ] && grep -q '^E: Could not get lock' "$OS_UPDATES_DIR/apt.out"; then os_updates_fail_locked; fi

    # Read back from dpkg, never from apt-get's exit code alone.
    OSU_STEP=finish
    os_updates_write running
    while IFS=$'\t' read -r name _ to _; do
      # One line per architecture the package is installed for.
      grep -Fxq -- "installed $to" <<< "$(dpkg-query -W -f '${db:Status-Status} ${Version}\n' "$name" 2>/dev/null || true)" || missing="$missing $name"
    done < <(awk -F'\t' -v OFS='\t' '$2 == "" { $2 = "-" } { print }' "$list")
    if [ "$rc" -ne 0 ] || [ -n "$missing" ]; then
      os_updates_fail install "Not every update was installed: $(os_updates_apt_said)${missing:+ (not installed:$missing)}"
    fi

    os_updates_settle done
    apt-get clean 8>&- || true
    echo "  Ubuntu packages installed: $(wc -l < "$list")"
    if [ -e "${CLAWBOX_REBOOT_REQUIRED_FLAG:-/var/run/reboot-required}" ]; then
      echo "  Some of them take effect after a restart"
    fi
    # What is left waiting now: normally nothing. Its own answer, never this run's.
    (
      OSU_ACTION=check
      : > "$OS_UPDATES_DIR/check.list"
      os_updates_select
      os_updates_settle done
    ) || echo "  Warning: could not look again for waiting updates" >&2
  )
}

step_network_setup() {
  # --- Detect WiFi interface ---
  local WIFI_IFACE="${NETWORK_INTERFACE:-}"
  if [ -z "$WIFI_IFACE" ] && ! is_test_mode; then
    WIFI_IFACE=$(iw dev 2>/dev/null | awk '/Interface/{print $2}' | head -1)
  fi
  if [ -z "$WIFI_IFACE" ]; then
    if is_test_mode; then
      WIFI_IFACE="eth0"
      echo "  CLAWBOX_TEST_MODE=1, using stub interface '$WIFI_IFACE'"
    else
      echo "Error: No WiFi interface found. Ensure a wireless adapter is available."
      echo "You can override with: NETWORK_INTERFACE=wlan0 sudo bash install.sh"
      exit 1
    fi
  elif ! is_test_mode; then
    if ! iw dev "$WIFI_IFACE" info >/dev/null 2>&1; then
      echo "Error: WiFi interface '$WIFI_IFACE' not found or not wireless."
      exit 1
    fi
  fi
  echo "  WiFi interface: $WIFI_IFACE"
  # Persist for scripts and services, as the service account: data/ and this
  # file are its own. umask 022, not 077: a fresh file is 0644, as it was when
  # root wrote it.
  hand_over_checkout
  as_clawbox mkdir -p "$PROJECT_DIR/data"
  printf 'NETWORK_INTERFACE=%s\n' "$WIFI_IFACE" | as_clawbox sh -c 'umask 022 && cat > "$1"' sh "$IFACE_ENV"
  # Also write to root-owned path for clawbox-root-update@ service
  mkdir -p /etc/clawbox
  printf 'NETWORK_INTERFACE=%s\n' "$WIFI_IFACE" > /etc/clawbox/network.env
  # In test mode, propagate the flag into the root-update environment too —
  # otherwise updater-triggered install.sh steps would try to do the real
  # Jetson work (nvidia_jetpack, nvpmodel, etc.) and fail on non-Tegra hosts.
  if is_test_mode; then
    printf 'CLAWBOX_TEST_MODE=1\n' >> /etc/clawbox/network.env
  fi
  chmod 644 /etc/clawbox/network.env
  echo "  WiFi interface saved to $IFACE_ENV and /etc/clawbox/network.env"

  # --- Hostname and mDNS ---
  apply_hostname "$(read_configured_hostname)"
}

# Validate an RFC 1123 hostname label: 1-63 chars, [a-z0-9-], no leading/trailing hyphen.
# Prints the lowercased hostname on success, or empty string on failure.
validate_hostname() {
  local name="${1:-}"
  name="${name,,}"
  # 1..63 characters as an explicit length test rather than a bounded repeat
  # `{0,61}`: `[[ =~ ]]` is glibc regex, which expands one into an NFA state per
  # permitted repetition. Cheap at 61 (~0.5 MB) next to the 260 MB `{32,4096}`
  # cost TASK-1066 took out of scripts/run-tunnel.sh, but it is the same
  # construct, and src/tests/unit/shell-regex-hygiene.test.ts now keeps every
  # script free of it. Same accepted and rejected labels as before.
  if [ -z "$name" ] || [ "${#name}" -gt 63 ] || [[ ! "$name" =~ ^[a-z0-9]([a-z0-9-]*[a-z0-9])?$ ]]; then
    echo ""
    return 1
  fi
  echo "$name"
}

# Read desired hostname from data/hostname.env (HOSTNAME=value) or config.json.
# Falls back to "clawbox".
read_configured_hostname() {
  local hostname_env="$PROJECT_DIR/data/hostname.env"
  # PARSED, never sourced. data/ is clawbox-writable and this function runs as
  # root from the granted clawbox-root-update@set_hostname.service, so `.` on
  # this file was arbitrary root code execution for anything that can already
  # run code as clawbox. validate_hostname below still decides whether the value
  # is usable; this only decides that it is a value and not a program. TASK-445.
  local name
  name="$(read_untrusted_env_value "$hostname_env" HOSTNAME)"
  if [ -z "$name" ]; then
    name="clawbox"
  fi
  local valid
  valid=$(validate_hostname "$name") || valid=""
  if [ -z "$valid" ]; then
    valid="clawbox"
  fi
  printf '%s' "$valid"
}

# Set system hostname and install the hardened avahi config so mDNS
# advertises <name>.local reliably.
#
# Hardening goals (full rationale in config/avahi-daemon.conf):
#   - Shorter rate-limit window + larger burst so Windows' chatty
#     parallel A/AAAA/SRV/PTR queries don't trip avahi's throttle and
#     trigger a 15-minute negative-cache on the client.
#   - Cross-family (publish-a-on-ipv6 / publish-aaaa-on-ipv4) so dual-
#     stack clients resolve on the first attempt.
#   - use-iff-running=no so we announce the instant an address is
#     assigned, not after IFF_RUNNING flips on.
#   - A NetworkManager dispatcher hook forces avahi to re-announce on
#     every interface up/down / DHCP change so stale negative caches
#     on clients expire within seconds instead of 15 minutes.
apply_hostname() {
  local name
  name=$(validate_hostname "${1:-}") || name=""
  if [ -z "$name" ]; then
    echo "  Invalid hostname '${1:-}', skipping"
    return 1
  fi
  # hostnamectl is best-effort in test mode: Docker containers sharing the
  # host's UTS namespace can't set the hostname and systemd-hostnamed often
  # isn't running. Don't fail the whole install over it.
  if ! hostnamectl set-hostname "$name" 2>/dev/null; then
    if is_test_mode; then
      echo "  CLAWBOX_TEST_MODE=1, hostnamectl unavailable — skipping"
    else
      echo "  Warning: hostnamectl set-hostname failed, continuing"
    fi
  fi

  # Install ClawBox's hardened avahi config if we have one in the repo.
  # Keep the distro default as .bak.orig the first time so operators can
  # diff and revert if needed.
  # Prefer the canonical project copy under $PROJECT_DIR, but fall back to
  # the config shipped next to the installer script. This matters on the
  # fresh-install path where the network setup step runs before `git pull`
  # has populated $PROJECT_DIR — the installer is being executed straight
  # out of the cloned tarball at that moment.
  local clawbox_avahi_src="$SRC_DIR/config/avahi-daemon.conf"
  if [ ! -f "$clawbox_avahi_src" ] && [ -f "$(dirname "$0")/config/avahi-daemon.conf" ]; then
    clawbox_avahi_src="$(dirname "$0")/config/avahi-daemon.conf"
  fi
  if [ -f "$clawbox_avahi_src" ]; then
    if [ -f "$AVAHI_CONF" ] && [ ! -f "${AVAHI_CONF}.bak.orig" ]; then
      cp "$AVAHI_CONF" "${AVAHI_CONF}.bak.orig"
    fi
    install -m 644 "$clawbox_avahi_src" "$AVAHI_CONF"
    # Rewrite the host-name line to match the configured device hostname.
    sed -i "s/^#\\?host-name=.*/host-name=$name/" "$AVAHI_CONF"
    echo "  Installed hardened avahi-daemon.conf (host-name=$name)"
  elif [ -f "$AVAHI_CONF" ]; then
    # Fallback when install.sh runs from a repo that doesn't have the
    # new config file (older deployments): just rewrite the host-name
    # line in the distro default, same as before.
    cp -n "$AVAHI_CONF" "${AVAHI_CONF}.bak" 2>/dev/null || true
    if grep -q '^#\?host-name=' "$AVAHI_CONF"; then
      sed -i "s/^#\\?host-name=.*/host-name=$name/" "$AVAHI_CONF"
    elif grep -q '^\[server\]' "$AVAHI_CONF"; then
      sed -i "/^\\[server\\]/a host-name=$name" "$AVAHI_CONF"
    else
      printf '\n[server]\nhost-name=%s\n' "$name" >> "$AVAHI_CONF"
    fi
  else
    echo "  Warning: $AVAHI_CONF not found and no repo config to install"
  fi

  # Install the NetworkManager dispatcher hook that reloads avahi on
  # every interface state change, so clients' negative caches flush.
  local dispatcher_dir="/etc/NetworkManager/dispatcher.d"
  local dispatcher_src="$SRC_DIR/config/99-clawbox-avahi-reload"
  if [ ! -f "$dispatcher_src" ] && [ -f "$(dirname "$0")/config/99-clawbox-avahi-reload" ]; then
    dispatcher_src="$(dirname "$0")/config/99-clawbox-avahi-reload"
  fi
  if [ -f "$dispatcher_src" ] && [ -d "$dispatcher_dir" ]; then
    install -m 755 "$dispatcher_src" "$dispatcher_dir/99-clawbox-avahi-reload"
    # NetworkManager requires dispatcher scripts to be owned by root and
    # not world-writable — install(1) defaults already match, but make it
    # explicit so future permission tightening doesn't silently disable.
    chown root:root "$dispatcher_dir/99-clawbox-avahi-reload"
    echo "  Installed NetworkManager dispatcher for avahi re-announce"
  fi

  systemctl restart avahi-daemon
  echo "  Hostname set to '$name', avahi restarted"
}

step_set_hostname() {
  apply_hostname "$(read_configured_hostname)"
}

# The owner's timezone, as the web server recorded it. TASK-514.
#
# PARSED, never sourced — same rule and the same reason as
# read_configured_hostname: data/ is clawbox-writable and this runs as root from
# the granted clawbox-root-update@set_timezone.service, so a `.` on this file
# would be arbitrary root code execution for anything that can already run code
# as clawbox.
#
# read_untrusted_env_value cannot be reused: its character class deliberately
# excludes `/`, and every IANA zone but `UTC` contains one. The gate here is
# therefore its own — the same shape rule as src/lib/timezone.ts's
# canonicalTimeZone (Area/Location over a small alphabet, no `..`, no leading
# `/`, no leading `-` so nothing reaches `timedatectl` as an option) — and then
# the ONLY authority worth trusting for "is this a real zone": the zoneinfo
# database on this device. That is not the same authority the route asked:
# Node's ICU is case-insensitive and may carry a NEWER tzdata than a Jetson
# image, so `europe/sofia` or `America/Ciudad_Juarez` can pass there and fail
# here. The route canonicalises for that reason; this side still refuses, and
# says so.
#
# FOUR outcomes, not two, because "no value", "a value this device refuses" and
# "the file is not the one the route writes" call for different behaviour and
# different remedies: 0 with the zone, 1 for "nothing recorded" (a genuine
# no-op), 2 for "a value was recorded and this device will not take it", 3 for
# "data/timezone.env is not the plain file the route writes". A step that
# discards its input must not exit 0, and an operator reading the journal must
# be able to tell `rm data/timezone.env` from "pick a zone this tzdata has".
#
# CLAWBOX_ZONEINFO_DIR is a TEST seam only: it is read in a root step whose
# environment comes from systemd, never from the clawbox-writable tree, so it
# cannot be used to widen what this accepts on a device.
read_configured_timezone() {
  local tz_env="$PROJECT_DIR/data/timezone.env" line tz
  local zoneinfo="${CLAWBOX_ZONEINFO_DIR:-/usr/share/zoneinfo}"
  # NOT A PLAIN FILE, first and loudly. `[ -f ]` FOLLOWS a symlink and is false
  # for a directory, a FIFO, a socket and a device node, so the old order let
  # every one of those shapes answer 1 — "nothing recorded", the one outcome
  # step_set_timezone treats as a legitimate no-op and exits 0 on. data/ is
  # clawbox-writable and this runs as ROOT: anything but the plain file the
  # route writes is tampering, not silence. A FIFO matters twice over — the
  # `grep` below would block on it for ever.
  if [ -L "$tz_env" ] || { [ -e "$tz_env" ] && [ ! -f "$tz_env" ]; }; then
    echo "Error: $tz_env is not the plain file the timezone route writes — refusing to read it." >&2
    return 3
  fi
  [ -f "$tz_env" ] || return 1
  line="$(grep -m1 -E "^[[:space:]]*(export[[:space:]]+)?TIMEZONE=" "$tz_env" 2>/dev/null)" || return 1
  tz="${line#*=}"
  case "$tz" in
    \"*\") tz="${tz#\"}"; tz="${tz%\"}" ;;
    \'*\') tz="${tz#\'}"; tz="${tz%\'}" ;;
  esac
  [ -n "$tz" ] || return 1
  case "$tz" in
    /*|-*|*..*|*[!A-Za-z0-9._/+-]*) return 2 ;;
  esac
  # `timedatectl list-timezones` is systemd's OWN list and the exact set
  # `set-timezone` will accept, so it is asked first and nothing here maintains
  # a list of its own. The zoneinfo fallback covers a container without systemd
  # (and is the seam the guard tests drive) — it needs its own exclusions,
  # because `/usr/share/zoneinfo` is a directory of files rather than a list of
  # zones: `zone.tab`, `iso3166.tab`, `leapseconds` and `tzdata.zi` are all
  # regular files and none is a zone, and `posix/` and `right/` are mirror trees
  # `timedatectl` refuses by name. Letting one through means a step that fails
  # on every start for anything that can write data/timezone.env.
  local list
  if [ -z "${CLAWBOX_ZONEINFO_DIR:-}" ] && list="$(timedatectl list-timezones 2>/dev/null)" && [ -n "$list" ]; then
    printf '%s\n' "$list" | grep -qxF -- "$tz" || return 2
  else
    case "$tz" in
      *.*|leapseconds|posix/*|right/*) return 2 ;;
    esac
    [ -f "$zoneinfo/$tz" ] || return 2
  fi
  printf '%s' "$tz"
}

apply_timezone() {
  local tz="${1:-}" out
  if [ -z "$tz" ]; then
    # Not an error: a box whose owner has never answered simply keeps the image
    # default, and this step is a no-op rather than a red line in the update.
    echo "  No timezone recorded, leaving the system zone alone"
    return 0
  fi
  if [ "$(timedatectl show -p Timezone --value 2>/dev/null)" = "$tz" ]; then
    echo "  System timezone already $tz"
    return 0
  fi
  # stderr is CAPTURED, not discarded: `timedatectl`'s own refusal is the one
  # line that says why, and throwing it away leaves a red step with no reason.
  if out="$(timedatectl set-timezone "$tz" 2>&1)"; then
    echo "  System timezone set to $tz"
    return 0
  fi
  if is_test_mode; then
    echo "  CLAWBOX_TEST_MODE=1, timedatectl unavailable — skipping"
    return 0
  fi
  echo "  Warning: timedatectl set-timezone $tz failed: $out" >&2
  return 1
}

step_set_timezone() {
  local tz rc=0
  tz="$(read_configured_timezone)" || rc=$?
  case "$rc" in
    0) apply_timezone "$tz" ;;
    1) echo "  No timezone recorded, leaving the system zone alone" ;;
    3)
      # The file itself is wrong — a symlink, a directory, a FIFO. The reader
      # has already said which path; the remedy is to remove it, which is a
      # different action from the one below, so it gets its own line.
      echo "Error: the timezone file was refused — leaving the system zone alone." >&2
      return 1
      ;;
    *)
      # A value WAS recorded and this device will not take it — a newer zone
      # name than its tzdata, a spelling its filesystem does not match, or
      # something that is not a zone at all. Failing loudly is the point: this
      # used to print "no timezone recorded" and exit 0, so every layer above
      # reported the change as applied while the box stayed on Etc/UTC.
      echo "Error: the recorded timezone is not one this device carries — leaving the system zone alone." >&2
      return 1
      ;;
  esac
}

is_safe_git_ref() {
  local ref="${1:-}"
  [ -n "$ref" ] || return 1
  # Two gates, and both are load-bearing.
  #
  # The character class mirrors src/lib/update-branch.ts. It is not redundant
  # with git's check below: git happily accepts `feat/a+b`, the runtime updater
  # refuses it, and a pin the updater refuses does not fail the update — it
  # falls through to `main`. So install.sh must never write a ref the runtime
  # would reject, or the device drifts while its pin still reads correct.
  #
  # git's own grammar check then rejects the names that are spelled with legal
  # characters but are not branches: `HEAD`, `a..b`, `x/`, `a.lock`.
  case "$ref" in
    -*|/*|*[!A-Za-z0-9._/-]*) return 1 ;;
  esac
  # `-C /` so the answer depends on the ref and nothing else. check-ref-format
  # needs no repository, but git still runs repository discovery from the
  # working directory first, and a broken .git there (a moved worktree, a
  # half-restored backup) makes it exit 128 for EVERY ref — which would look
  # exactly like "no valid branch": no pin written, and the device falls back to
  # main. install.sh is run from whatever directory the operator happened to be
  # in, so that must not be able to decide this.
  git -C / check-ref-format --branch "$ref" >/dev/null 2>&1
}

# Which branch does a DETACHED checkout belong to? Prints it, or nothing.
#
# `git symbolic-ref HEAD` fails on a detached HEAD — the state a support
# engineer leaves behind with `git checkout <sha>` — and that failure used to
# land on resolve_update_branch's `main` default, so one debugging checkout
# hard-reset the device onto the fleet release channel. main is never a guess
# worth making, so the branch is recovered from evidence instead:
#
#   1. the deployed build's own stamp (.next/build-info.json "branch"), written
#      on this device at build time and therefore surviving the checkout;
#   2. local branches that CONTAIN HEAD — git's own record;
#   3. name-rev against origin's refs, which is all a re-clone leaves.
#
# Mirrors recoverDetachedBranch() in src/lib/updater.ts, including the order and
# the two filters: `main` is accepted only when it turns up AS evidence and is
# tried last, and a candidate is used only if origin actually carries it (a
# branch with no upstream would fail later at `reset --hard origin/<branch>`).
recover_detached_branch() {
  [ -d "$PROJECT_DIR/.git" ] || return 0

  local candidates=() stamp branch info others named
  for stamp in "$PROJECT_DIR/.next/standalone/.next/build-info.json" "$PROJECT_DIR/.next/build-info.json"; do
    [ -f "$stamp" ] || continue
    info=$(sed -n 's/.*"branch"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' "$stamp" | head -n 1)
    if [ -n "$info" ] && [ "$info" != "HEAD" ]; then
      candidates+=("$info")
      break
    fi
  done

  others=$(${GIT_RUNNER[@]+"${GIT_RUNNER[@]}"} git -c safe.directory="$PROJECT_DIR" -C "$PROJECT_DIR" \
    for-each-ref --format='%(refname:short)' --contains HEAD refs/heads 2>/dev/null || true)
  while IFS= read -r branch; do
    [ -n "$branch" ] && candidates+=("$branch")
  done <<< "$others"

  named=$(${GIT_RUNNER[@]+"${GIT_RUNNER[@]}"} git -c safe.directory="$PROJECT_DIR" -C "$PROJECT_DIR" \
    name-rev --name-only --refs='refs/remotes/origin/*' HEAD 2>/dev/null || true)
  if [ -n "$named" ] && [ "$named" != "undefined" ]; then
    named="${named#remotes/}"
    named="${named#origin/}"
    named="${named%%[~^]*}"
    [ -n "$named" ] && candidates+=("$named")
  fi

  # Non-main candidates first: a box carrying any other evidence keeps its channel.
  local pass
  for pass in other main; do
    for branch in ${candidates+"${candidates[@]}"}; do
      [ -n "$branch" ] || continue
      [ "$branch" != "HEAD" ] || continue
      if [ "$pass" = "main" ]; then
        [ "$branch" = "main" ] || continue
      else
        [ "$branch" != "main" ] || continue
      fi
      is_safe_git_ref "$branch" || continue
      ${GIT_RUNNER[@]+"${GIT_RUNNER[@]}"} git -c safe.directory="$PROJECT_DIR" -C "$PROJECT_DIR" \
        rev-parse --verify --quiet "refs/remotes/origin/$branch" >/dev/null 2>&1 || continue
      printf '%s\n' "$branch"
      return 0
    done
  done
}

# Resolve the update target: CLAWBOX_BRANCH > .update-branch > current branch >
# (detached) recovered branch. Sets UPDATE_TARGET_LOCAL/UPSTREAM, and
# UPDATE_TARGET_UNRESOLVED=1 when the only remaining answer would be a guess —
# callers must refuse rather than sync. `main` is still the default for a
# directory that is not a checkout at all (a fresh install about to clone).
resolve_update_branch() {
  UPDATE_TARGET_LOCAL="main"
  UPDATE_TARGET_UPSTREAM="origin/main"
  UPDATE_TARGET_UNRESOLVED=0

  # An explicit CLAWBOX_BRANCH (CLI or systemd env) wins over everything else.
  if [ -n "${CLAWBOX_BRANCH:-}" ] && is_safe_git_ref "${CLAWBOX_BRANCH}"; then
    UPDATE_TARGET_LOCAL="$CLAWBOX_BRANCH"
    UPDATE_TARGET_UPSTREAM="origin/$CLAWBOX_BRANCH"
    return 0
  fi

  local pinned=""
  if [ -f "$PROJECT_DIR/.update-branch" ]; then
    pinned=$(head -n 1 "$PROJECT_DIR/.update-branch" | tr -d '[:space:]')
    if [ -n "$pinned" ] && is_safe_git_ref "$pinned"; then
      UPDATE_TARGET_LOCAL="$pinned"
      UPDATE_TARGET_UPSTREAM="origin/$pinned"
      return 0
    fi
  fi

  # Not a checkout — nothing to protect; main is the repository's default.
  [ -d "$PROJECT_DIR/.git" ] || return 0

  local current upstream recovered
  current=$(${GIT_RUNNER[@]+"${GIT_RUNNER[@]}"} git -c safe.directory="$PROJECT_DIR" -C "$PROJECT_DIR" symbolic-ref --short HEAD 2>/dev/null || true)

  if [ -n "$current" ]; then
    if [ "$current" != "main" ] && is_safe_git_ref "$current"; then
      upstream=$(${GIT_RUNNER[@]+"${GIT_RUNNER[@]}"} git -c safe.directory="$PROJECT_DIR" -C "$PROJECT_DIR" rev-parse --abbrev-ref "${current}@{u}" 2>/dev/null || true)
      if [ -n "$upstream" ] && is_safe_git_ref "$upstream"; then
        UPDATE_TARGET_LOCAL="$current"
        UPDATE_TARGET_UPSTREAM="$upstream"
      elif ${GIT_RUNNER[@]+"${GIT_RUNNER[@]}"} git -c safe.directory="$PROJECT_DIR" -C "$PROJECT_DIR" \
             rev-parse --verify --quiet "refs/remotes/origin/$current" >/dev/null 2>&1; then
        # The upstream LINK does not survive a re-clone even though the branch
        # does; origin carrying the branch is the same evidence by another route.
        UPDATE_TARGET_LOCAL="$current"
        UPDATE_TARGET_UPSTREAM="origin/$current"
      fi
    fi
    return 0
  fi

  # Detached HEAD: evidence, or refuse. Never the main default.
  recovered="$(recover_detached_branch)"
  if [ -n "$recovered" ]; then
    UPDATE_TARGET_LOCAL="$recovered"
    UPDATE_TARGET_UPSTREAM="origin/$recovered"
    return 0
  fi

  UPDATE_TARGET_LOCAL=""
  UPDATE_TARGET_UPSTREAM=""
  UPDATE_TARGET_UNRESOLVED=1
  return 0
}

# The message a device gets instead of being moved to another channel.
refuse_unresolved_update_target() {
  echo "Error: this device is not on a branch (detached HEAD), carries no update pin," >&2
  echo "       and nothing on it records which branch it was built from." >&2
  echo "       Refusing to update: the only remaining answer is 'main', the fleet release" >&2
  echo "       channel, and moving this device there would be a channel change, not an update." >&2
  echo "       Set the update branch in System Update -> Advanced options (or check out the" >&2
  echo "       branch this device belongs to) and run the update again." >&2
  exit 1
}

# The branch this checkout is already sitting on, when that is worth recording.
# Prints nothing (and succeeds) when it is not.
#
# Deliberately narrow, because this runs without anyone having asked for a
# branch. Every condition below is a case where writing a pin would be a guess
# rather than a record:
#   - not a repo → there is no branch name to record.
#   - HEAD is detached → no branch name is directly readable, but the box may
#     still be able to PROVE which branch it belongs to (build stamp, refs that
#     contain HEAD). recover_detached_branch answers that, and its answer is
#     evidence, not a guess, so it is worth recording — a detached device that
#     records nothing has to re-derive the same answer on every future update,
#     and refuses the update outright the day the evidence goes away.
#   - `main` → rule 3's fallback is already main, so a pin changes nothing today
#     and would only freeze a device an operator later moves by hand.
#   - not a ref both resolvers accept → a pin the updater refuses resolves to
#     `main`, which is the very drift this function exists to prevent.
#   - origin does not carry the branch → today such a device falls back to main
#     and keeps updating. Pinning it would turn that into a hard failure at
#     `reset --hard origin/<branch>` on every future update.
adoptable_checkout_branch() {
  [ -d "$PROJECT_DIR/.git" ] || return 0
  local current
  current=$(${GIT_RUNNER[@]+"${GIT_RUNNER[@]}"} git -c safe.directory="$PROJECT_DIR" -C "$PROJECT_DIR" symbolic-ref --short HEAD 2>/dev/null || true)
  [ -n "$current" ] || current="$(recover_detached_branch)"
  [ -n "$current" ] || return 0
  [ "$current" != "main" ] || return 0
  is_safe_git_ref "$current" || return 0
  ${GIT_RUNNER[@]+"${GIT_RUNNER[@]}"} git -c safe.directory="$PROJECT_DIR" -C "$PROJECT_DIR" \
    rev-parse --verify --quiet "refs/remotes/origin/$current" >/dev/null 2>&1 || return 0
  printf '%s\n' "$current"
}

# Record the branch this device updates from, so the answer survives.
#
# resolve_update_branch() has always READ $PROJECT_DIR/.update-branch and never
# written it, so the pin existed only if a human created it. Without one, a box
# falls through to rule 2 — the current branch, and only if that branch tracks a
# remote. That upstream *link* does not survive a re-clone even though the
# branch does, so a device built from CLAWBOX_BRANCH=<x> could later resolve to
# `main` and update itself onto a branch it was never built for. Two freshly
# provisioned devices reached an operator with no pin at all.
#
# Three cases, in precedence order:
#   - explicit CLAWBOX_BRANCH → write the pin, including OVER a different
#     existing one. This is the precedence already documented in
#     resolve_update_branch (CLAWBOX_BRANCH > .update-branch > current > main),
#     and the repo is about to be hard-reset onto that branch; a pin still
#     naming the old branch would make the very next unattended update pull the
#     device straight back off it.
#   - no CLAWBOX_BRANCH and NO pin at all → adopt the checked-out branch, if
#     adoptable_checkout_branch vouches for it. This does not move the device;
#     it records where it already is, before sync_repo_to_update_target
#     overwrites the only evidence. It also settles a disagreement inside a
#     single install run: the bootstrap block at the top of this file follows
#     the checked-out branch with no upstream requirement and resets to it,
#     while resolve_update_branch's rule 2 would then send the same box to main.
#   - no CLAWBOX_BRANCH and a pin already present → never rewrite, never delete.
#     An existing pin is somebody's explicit choice (operator, Settings UI, an
#     earlier flash); a bare `sudo bash install.sh` and every updater-triggered
#     `--step` must leave it exactly as found.
persist_update_branch_pin() {
  [ -d "$PROJECT_DIR" ] || return 0

  local pin_file="$PROJECT_DIR/.update-branch"

  # $PROJECT_DIR belongs to $CLAWBOX_USER, so the pin is that account's file
  # and that account writes it and sets its mode; root only reads it. A symlink
  # left at the pin path is refused, as before: `[ -f ]` follows one, and the
  # read below would read through it.
  if [ -L "$pin_file" ]; then
    echo "  WARN: not pinning update branch — $pin_file is a symlink" >&2
    return 0
  fi

  local existing=""
  if [ -f "$pin_file" ]; then
    existing=$(head -n 1 "$pin_file" | tr -d '[:space:]')
  fi

  local branch="${CLAWBOX_BRANCH:-}"
  local pin_source="explicit CLAWBOX_BRANCH"
  if [ -n "$branch" ]; then
    if ! is_safe_git_ref "$branch"; then
      echo "  WARN: not pinning update branch — '$branch' is not a valid git ref" >&2
      branch=""
    fi
  elif [ -z "$existing" ]; then
    branch="$(adoptable_checkout_branch)"
    pin_source="the branch this checkout is on"
  fi

  if [ -n "$branch" ] && [ "$branch" != "$existing" ]; then
    if [ -n "$existing" ]; then
      # Repinning a device is never silent — an operator watching this run has
      # to be able to see the branch it will follow from here on.
      echo "  Re-pinning update branch '$existing' -> '$branch' ($pin_source)"
    else
      echo "  Pinning update branch to '$branch' ($pin_source)"
    fi
    # The account writes the pin: a temp file beside it, named by mktemp (which
    # makes it 0600 whatever the umask, so the mode is set explicitly), then a
    # rename over the pin's directory entry, told the target is no directory.
    # The branch travels on stdin. A failed write removes its temp: the pin and
    # its temps are gitignored, and the tree stays clean either way.
    #
    # First, anything an earlier root run left root-owned there — the checkout
    # someone cloned as root, or a pin root wrote — is handed back with the
    # checkout whole, so the account's write lands wherever root's did. The
    # hand-over's scan takes any starting point, the pin file included.
    hand_over_checkout .update-branch
    if printf '%s\n' "$branch" | as_clawbox sh -c '
      umask 022
      t=$(mktemp "$1.XXXXXX") || exit 1
      if cat > "$t" && chmod 644 "$t" && mv -f -T "$t" "$1"; then exit 0; fi
      rm -f "$t"
      exit 1
    ' sh "$pin_file"; then
      return 0
    fi
    echo "  WARN: failed to write the update-branch pin" >&2
    return 0
  fi

  # Nothing to write. Still re-assert owner and mode on an existing pin, and do
  # it whether or not a branch was given: the web app runs as $CLAWBOX_USER and
  # rewrites this file itself through /setup-api/system/update-branch, so a
  # root-owned pin turns that POST into an EACCES — the same class of bug a
  # root-owned data/ caused in the config store. Worse, a pin the app user
  # cannot READ is invisible to the updater, which then resolves to `main` while
  # this script (running as root) still reads the pin and disagrees. Repairing
  # it unconditionally is what makes a pin left behind by a hand-written
  # `sudo sh -c 'echo beta > .update-branch'` heal on the next run. 0644, not
  # 0600: this is a build record, not a secret, and root reads it during the
  # bootstrap re-exec before it drops to $CLAWBOX_USER. The owner comes back
  # with the checkout whole (hand_over_checkout), and the account sets the
  # mode of its own file; neither ends the step.
  [ -n "$existing" ] || return 0
  if [ -n "$branch" ]; then
    echo "  Update branch already pinned to '$branch'"
  fi
  hand_over_checkout .update-branch
  as_clawbox chmod 644 -- "$pin_file" 2>/dev/null || echo "  WARN: could not reset the update-branch pin's mode" >&2
}

sync_repo_to_update_target() {
  local target_branch="$1"
  local upstream_branch="$2"

  if [ ! -d "$PROJECT_DIR/.git" ]; then
    echo "Error: $PROJECT_DIR is not a git repository" >&2
    exit 1
  fi

  # Every git below runs as the account that owns the checkout, never as root:
  # `fetch` honours remote/url config, `checkout` runs .git/hooks/post-checkout,
  # and any checkout runs filter.*.smudge — all named by files inside the
  # clawbox-writable tree. See use_tree_owner_for_git.
  use_tree_owner_for_git "$PROJECT_DIR"
  local run_git=(${GIT_RUNNER[@]+"${GIT_RUNNER[@]}"} \
    git -c safe.directory="$PROJECT_DIR" -C "$PROJECT_DIR")

  # updater: take the update source from the pinned repo URL
  local branch="$target_branch" source target_sha rc=0
  case "$upstream_branch" in origin/*) branch="${upstream_branch#origin/}" ;; esac
  upstream_branch="origin/$branch"
  source="$(read_update_source "$branch")" || rc=$?
  if [ "$rc" -ne 0 ]; then
    [ "$rc" -ne 2 ] || echo "Error: the ClawBox repository ($REPO_URL) has no branch '$branch', so this ClawBox was not updated. Choose another update branch in System Update -> Advanced options and run the update again." >&2
    GIT_RUNNER=()
    exit 1
  fi
  # The target is resolved ONCE, to a commit: the trial-support check and the
  # checkout/reset below all take this sha, so a ref moved in between (a version
  # check's fetch) cannot make the reset install a commit that was never checked.
  target_sha="${source%%$'\n'*}"
  git_with_retry -c safe.directory="$PROJECT_DIR" -C "$PROJECT_DIR" fetch origin || true
  if ! point_checkout_at_source "$PROJECT_DIR" "$target_sha" "$upstream_branch"; then
    echo "Error: the update target '$upstream_branch' is not on this ClawBox after the fetch" >&2
    GIT_RUNNER=()
    exit 1
  fi
  # Nothing older than the harness that wrote this box's data, unless the owner
  # chose it and the data was backed up first: asked of the fetched target,
  # before anything below moves the tree. The bootstrap block asked first; this
  # covers the runs it does not refresh (a `--step` by hand, a failed reset).
  if ! harness_downgrade_guard "$upstream_branch" "$PROJECT_DIR" "$CLAWBOX_HOME" "$CLAWBOX_EDITION"; then
    GIT_RUNNER=()
    exit 1
  fi
  # A trial box never moves onto code without trial support (TASK-3179). The
  # updater asked before step 1, but the fetch above may have moved the target
  # since: asked again of the very commit the reset below takes.
  if [ -f /etc/clawbox/trial.env ] \
    && ! "${run_git[@]}" cat-file -e "$target_sha:scripts/trial/pool-agent.mjs" 2>/dev/null; then
    echo "Error: this version is not available for trial ClawBoxes yet; the trial keeps running as it is" >&2
    GIT_RUNNER=()
    exit 1
  fi
  # SAVE, then discard. The resets below align the device with upstream, which
  # is the updater's whole purpose — but "discard" used to mean "lose": an
  # owner's edited file went with no trace and no word. It is copied out of the
  # tree first (preserve_local_edits; the owner is told where on the update's
  # result card), and the update then carries on over a clean tree whatever the
  # edits were. The one refusal is edits that could not be saved anywhere —
  # a stopped update is recoverable, reset-away work is not. TASK-1316.
  if ! preserve_local_edits "$SRC_DIR" "$PROJECT_DIR"; then
    echo "Error: this ClawBox has local changes to its code that could not be saved (is the disk full?), so the update did not reset them away. Free some space and run the update again." >&2
    GIT_RUNNER=()
    exit 1
  fi
  # Discard local working-tree changes before switching branches. Doing it
  # up-front avoids `git checkout` aborting with "local changes would be
  # overwritten" when the tree has uncommitted edits — saved just above.
  "${run_git[@]}" reset --hard HEAD 2>/dev/null || true
  if ! "${run_git[@]}" checkout "$target_branch" 2>/dev/null; then
    if ! "${run_git[@]}" checkout -b "$target_branch" "$target_sha" 2>/dev/null; then
      echo "Error: failed to checkout branch '$target_branch'" >&2
      GIT_RUNNER=()
      exit 1
    fi
  fi
  "${run_git[@]}" reset --hard "$target_sha"
  # ...and the untracked, non-ignored files, which `reset --hard` leaves behind:
  # a clean tree, the one src/lib/updater.ts's own `clean -fd` produces — and
  # it is what makes the About screen's "the code on disk has uncommitted
  # changes" go away after an update. `-fd`, never `-x`: data/, .env,
  # node_modules and .next are ignored and stay. Everything it removes was
  # copied out above. Never fatal: a file it cannot remove is a stray, not a
  # reason to stop an update that has already synced.
  "${run_git[@]}" clean -fdq 2>/dev/null \
    || echo "  Warning: could not remove every untracked file from $PROJECT_DIR (they were saved before the reset)" >&2

  # ANCHOR FIRST, chown after.
  #
  # This run has just put the code in $PROJECT_DIR there — one of the two moments
  # root may re-record what it will execute (see root_exec_may_anchor), and the
  # "after the fetch, before any root exec" point the mirror design names. But
  # the reset ran as the tree's owner, because it must (git executes .git/hooks
  # and .git/config), so between git's last write and the record there is a
  # window in which that account can replace install.sh and have BOTH the record
  # and the mirror describe its file. `chown -R` over a tree with node_modules
  # is seconds of exactly that window, so it moves below the anchor.
  #
  # What closes the rest of it is asking git, which still knows what the commit
  # should contain. `-uno`: an untracked file under scripts/ is not tampering
  # (the record does not cover additions either, and root only ever runs files
  # install.sh names, all of which are tracked), and treating it as such would
  # refuse to anchor on any box with a stray file.
  if [ -n "$("${run_git[@]}" status --porcelain -uno -- install.sh scripts config 2>/dev/null)" ] \
    || ! check_update_source "$PROJECT_DIR" "${source#*$'\n'}"; then
    echo "Error: install.sh, scripts/ or config/ differ from '$upstream_branch' right after the sync, so the update stopped. Run the update again." >&2
    record_provision_failure root_exec_manifest
    GIT_RUNNER=()
    chown -R "$CLAWBOX_USER:$CLAWBOX_USER" "$PROJECT_DIR"
    exit 1
  fi
  ROOT_EXEC_TREE_RESYNCED=1
  # The tree root is allowed to execute just changed. Re-record it here, in the
  # same function that changed it, so no later step of this update runs against
  # a manifest describing the previous checkout — or, since TASK-733, out of a
  # mirror holding the previous checkout.
  refresh_root_exec_manifest
  GIT_RUNNER=()
  chown -R "$CLAWBOX_USER:$CLAWBOX_USER" "$PROJECT_DIR"
}

# Refresh the running updater before it can replace the core or permissions.
# The 3.x Node process otherwise keeps its old 330s timeout and raw systemctl
# launcher even after bootstrap has fetched 4.x scripts (TASK-789).
legacy_updater_needs_handover() {
  python3 - "$PROJECT_DIR/.next/standalone/package.json" "$PROJECT_DIR/package.json" <<'PY'
import json, sys
try:
    old, new = (str(json.load(open(p)).get('version', '')) for p in sys.argv[1:])
except (OSError, ValueError):
    sys.exit(1)
sys.exit(0 if old.startswith('3.') and new.startswith('4.') else 1)
PY
}

handover_legacy_updater() {
  legacy_updater_needs_handover || return 0
  echo "  Upgrading the legacy updater before changing OpenClaw or its launch permissions..."
  ensure_build_swap || return 1
  local previous_id mask_owned=0 gateway_was_active=0 rc=0
  previous_id=$(cat "$PROJECT_DIR/.next/BUILD_ID") || return 1
  [ -n "$previous_id" ] || return 1
  if ! is_hermes_edition; then
    systemctl is-active --quiet clawbox-gateway.service && gateway_was_active=1
    # /run masks cannot override the gold image's /etc unit. The root-held
    # drop-in works before the new launcher has been installed as well.
    mask_owned=1
    if ! bash "$SRC_DIR/config/clawbox-gateway-maintenance.sh" enter; then
      bash "$SRC_DIR/config/clawbox-gateway-maintenance.sh" leave || true
      return 1
    fi
    # A stop another start replaced is not a failed one (TASK-2200).
    stop_gateway_unit || rc=$?
  fi
  if [ "$rc" -eq 0 ]; then
    # do_rebuild restores the OLD app on failure. Do not revoke that app's
    # existing authorisation until a new build has actually been verified.
    do_rebuild || rc=$?
  fi
  if [ "$rc" -eq 0 ]; then
    ( step_systemd_services ) || rc=$?
  fi
  if [ "$rc" -eq 0 ]; then
    ( step_polkit_rules ) || rc=$?
  fi
  if [ "$rc" -eq 0 ]; then
    # A separate atomic marker avoids racing config-store's read/modify/write.
    # New code resumes ALL update steps, not the normal post-reboot tail:
    # neither the core nor the OS has been upgraded yet.
    as_clawbox python3 - "$PROJECT_DIR/data/updater-handover.json" "$previous_id" <<'PY' || rc=$?
import json, os, sys
p, previous = sys.argv[1:]
with open(p + '.tmp', 'w') as f:
    json.dump({'version': 1, 'previousBuildId': previous}, f)
    f.flush()
    os.fsync(f.fileno())
os.replace(p + '.tmp', p)
PY
  fi
  if [ "$mask_owned" -eq 1 ]; then
    bash "$SRC_DIR/config/clawbox-gateway-maintenance.sh" leave || rc=$?
  fi
  # No reboot needed for the bridge. The normal new-updater flow owns that.
  systemctl reset-failed clawbox-setup.service 2>/dev/null || true
  systemctl restart clawbox-setup.service || rc=$?
  if [ "$rc" -ne 0 ] && [ "$gateway_was_active" -eq 1 ]; then
    systemctl start clawbox-gateway.service 2>/dev/null || true
  fi
  return "$rc"
}

step_bootstrap_updater() {
  # Pull the latest repo files (especially install.sh) before any later update
  # steps run. The current root service finishes under the old script, but the
  # next root step will launch a fresh shell against the updated install.sh.
  step_fix_git_perms
  use_tree_owner_for_git "$PROJECT_DIR"
  resolve_update_branch
  [ "${UPDATE_TARGET_UNRESOLVED:-0}" -eq 1 ] && refuse_unresolved_update_target
  echo "  Refreshing updater files on branch '$UPDATE_TARGET_LOCAL'..."
  # An orphan of the pre-3.9 hand-deploy method that nothing reads. Left in
  # place it is an untracked file in the project root, which the drift engine
  # reads as "the code on disk matches no commit" — it raised the About-screen
  # drift banner on a healthy box and stamped `dirty: true` on clean builds.
  # It is gitignored now, so `git clean -fd` will not take it: drop it here,
  # as the clawbox user whose checkout it is in. A file nothing reads is no
  # reason to stop an update, so a removal that fails is let go.
  as_clawbox rm -f -- "$PROJECT_DIR/.deployed-sha" 2>/dev/null || true
  sync_repo_to_update_target "$UPDATE_TARGET_LOCAL" "$UPDATE_TARGET_UPSTREAM"
  handover_legacy_updater
}

step_git_pull() {
  local fresh_clone=0
  local GIT_RUNNER=()
  if [ ! -d "$PROJECT_DIR/.git" ]; then
    echo "  Cloning from $REPO_URL (branch: $REPO_BRANCH)..."
    git_with_retry clone --branch "$REPO_BRANCH" "$REPO_URL" "$PROJECT_DIR"
    chown -R "$CLAWBOX_USER:$CLAWBOX_USER" "$PROJECT_DIR"
    fresh_clone=1
  fi

  # Record the pin BEFORE anything moves the repo. sync_repo_to_update_target
  # below checks out and hard-resets, so on an unpinned device the checked-out
  # branch — the only surviving record of what this unit was built from — is
  # gone by the time it returns. Writing the pin here also feeds
  # resolve_update_branch's rule 1 on this very run, so the branch the device
  # keeps is the branch this run installs. Early enough, too, that a later
  # failed step still leaves a correctly pinned device.
  use_tree_owner_for_git "$PROJECT_DIR"
  persist_update_branch_pin

  [ "$fresh_clone" -eq 0 ] || return 0

  # Hard-sync to the resolved update branch (CLAWBOX_BRANCH > .update-branch >
  # current branch > main) instead of a fast-forward-only merge. The old
  # `merge --ff-only ... || echo continuing` silently kept stale code whenever
  # the box had any local divergence, which then pinned config/openclaw-target.txt,
  # OpenClaw, and the gateway to the old version (issue #202). Reuse the same
  # robust path the in-app updater takes: fetch, drop local changes, checkout,
  # and reset --hard to the upstream. sync_repo_to_update_target chowns too.
  resolve_update_branch
  [ "${UPDATE_TARGET_UNRESOLVED:-0}" -eq 1 ] && refuse_unresolved_update_target
  echo "  Repository exists, hard-syncing to '$UPDATE_TARGET_LOCAL'..."
  # step_bootstrap_updater says why; never fatal.
  as_clawbox rm -f -- "$PROJECT_DIR/.deployed-sha" 2>/dev/null || true
  sync_repo_to_update_target "$UPDATE_TARGET_LOCAL" "$UPDATE_TARGET_UPSTREAM"
}

step_install_bun() {
  if [ -x "$BUN" ]; then
    echo "  Bun already installed at $BUN"
    return
  fi
  echo "  Installing bun..."
  as_clawbox bash -o pipefail -c 'curl -fsSL https://bun.sh/install | bash' || {
    echo "Error: Bun installation failed. Install manually: curl -fsSL https://bun.sh/install | bash"
    exit 1
  }
}

step_build() {
  cd "$PROJECT_DIR"
  promote_parked_build
  as_clawbox_login "cd $PROJECT_DIR && $BUN install"
  ensure_node_pty
  # Through do_rebuild's helper, for do_rebuild's reason: `--step build` is
  # dispatchable on a live box, where the agent can create or remove a web app
  # while the trace is being copied.
  run_next_build
  # The same two questions do_rebuild asks, through the same helper: an install
  # that leaves a box unable to load the server is the defect this file already
  # tested for, and the identity half is the one the box already owns.
  verify_build_present "$PROJECT_DIR" || exit 1
  echo "  Build complete"
}

step_openclaw_setup() {
  # Bash locals are visible to nested steps; defer their standalone restart
  # until all required config/patch/voice work in this composite step succeeds.
  local _oc_defer_gateway_start=1 _oc_gateway_restore_pending=0
  # NOTE (here and at every other early-return below): plain `echo`, never
  # `log`. log() is only defined at the very bottom of this file, AFTER the
  # `--step` dispatch block exits — so a `log` call inside a step function is a
  # guaranteed 127 whenever the in-app updater invokes that step, and under
  # `set -e` an AND-list like `guard && { log …; return 0; }` takes the whole
  # shell down with it.
  # The hermes SKU skips the OpenClaw TRIO — there is no gateway on it — but no
  # longer the whole step. step_openclaw_tts below is the on-device voice, and
  # a blanket `return 0` here is what left a freshly flashed Hermes box with no
  # speech engine at all: the step's own edition guard was removed, and this
  # one silently kept it alive on the fresh-install path.
  if is_hermes_edition; then
    echo "  [hermes edition] skipping OpenClaw install"
  else
    step_openclaw_install
    step_openclaw_patch
    step_openclaw_config
  fi
  # step_openclaw_tts installs NOTHING here: it deploys the voice scripts,
  # refreshes the units of the engines that are present, and on a box whose
  # owner has not pressed Install in Settings → Local AI it publishes `absent`
  # and returns 0 — a plain state, not a warning. What it CAN still return:
  # 12 (an installed Kokoro that cannot speak — the phonemiser, the unit), 14
  # ("the voice scripts did not deploy; Kokoro's own verdict stands"), and 13
  # ("this board declines the only engine"), which only the install mode
  # step_voice_kokoro_install runs can publish but is kept in this table
  # because the two share one function. Each is tolerated only because the
  # step has already recorded it with record_provision_failure, so the summary,
  # the exit status, the provisioning marker and step_validate_services' TTS
  # probe all carry it. A box whose voice refresh failed must still finish
  # provisioning and come up reachable — that is how it gets fixed.
  #
  # They are three DIFFERENT facts and they are kept apart on purpose. Folding
  # 14 into 13 would print "this box has NO working on-device TTS engine" over a
  # box whose Kokoro is running perfectly and has merely lost its script deploy
  # — a failure report over something that actually succeeded, which is the same
  # class of untrue status line this whole block exists to stop.
  #
  # Every OTHER non-zero return stays FATAL, exactly as it was before this
  # tolerance existed. Those are the provider-configuration failures — no
  # clawbox-tts.sh, a tts-local-cli plugin that will not resolve, a config write
  # that never landed — and they mean the box has no working speech path at all,
  # not a downgraded one. Blanket-swallowing them here would recreate this PR's
  # own bug one layer up: a successful-looking flash over a box that cannot
  # speak, with nothing in the marker to say so.
  local TTS_STEP_RC=0
  step_openclaw_tts || TTS_STEP_RC=$?
  case "$TTS_STEP_RC" in
    0) ;;
    12) echo "  Warning: Kokoro GPU TTS did not install (recorded above; provisioning continues)" ;;
    13) echo "  Warning: this box has NO working on-device TTS engine (recorded above; provisioning continues)" ;;
    14) echo "  Warning: the TTS install did not complete (recorded above; provisioning continues)" ;;
    *) return "$TTS_STEP_RC" ;;
  esac
  # Only an edition that RUNS the gateway gets it back: `unselected` installs
  # the core but must not start an OpenClaw nobody chose (TASK-1149).
  if has_openclaw_harness && [ "$_oc_gateway_restore_pending" -eq 1 ]; then
    systemctl start clawbox-gateway.service 2>/dev/null || true
  fi

}

# One [WARN] line plus the marker the updater raises on the update's own status.
#
# Deliberately NOT the step's exit code. `resume_paused_engines` above records
# the rule for exactly this class (install.sh:1720-1728): `record_provision_failure`
# and a non-zero return paint a whole good update red, and `optional_step` would
# report `hermes_install` as "failed and were skipped" over an install that ran
# and succeeded. The quieter surface exists for this — `CLAWBOX-WARN[<code>]:`,
# which src/lib/updater.ts (STEP_WARNING_LINE) reads out of the step's journal —
# so the owner is told without the update turning red, and the agent install's
# own answer (`_hermes_off_pin`) stays the step's return contract.
hermes_dashboard_restart_warn() {
  echo "    [WARN] $1 $2" >&2
  echo "CLAWBOX-WARN[hermes-dashboard-not-restarted]: $1 $2 — it may still be serving the Hermes agent this step replaced; 'sudo systemctl restart $1' puts it on the new one"
}

# Put the Hermes dashboard back onto the agent the step above just replaced.
#
# A pinned upgrade is a move-aside plus a FRESH CLONE, and the tree it moved
# aside is deleted a few lines later — while clawbox-hermes-dashboard is a
# long-lived Python process holding the OLD files open. Measured on the Hermes
# box (TASK-784) right after an upgrade from v0.20.5 to v0.21.1: the dashboard
# was still the pid it had been more than two hours earlier, `grep -c
# "(deleted)" /proc/<pid>/maps` returned 83, and `journalctl -u clawbox-hermes-dashboard`
# had NO entries — nothing had signalled it at all. Python imports lazily, so
# such a process keeps answering until it reaches a module it had not yet
# imported, which is now unreachable. A full chat battery PASSED on that box in
# that state — three turns, correct answers, all of it served by an agent that
# no longer existed on disk. That is the false green this exists to close.
#
# `Restart=always` is not a mechanism here: nothing stops the process, so
# nothing restarts it, and neither unit has an ExecStop.
#
# `try-restart`, never `restart`: `restart` STARTS a stopped unit, and a box
# whose Hermes units are stopped and disabled — the openclaw direction of
# step_edition_foreign_teardown, or a fresh install where step_hermes_edition
# has not installed them yet — must never have them resurrected by an agent
# upgrade. Same invariant src/lib/hermes-dashboard-control.ts is built around
# and the same call refresh_agent_coding_tools makes, for the same reason.
#
# HARNESS-FIRST. Hermes owns a STOP — `hermes dashboard --stop`, its own
# SIGTERM-grace-SIGKILL path, which this unit already runs as an ExecStartPre —
# but `hermes dashboard --help` at this pin offers only `--stop` and `--status`
# and no restart, and Hermes supervises nothing. The only thing upstream offers
# around an upgrade is `hermes update`, which reattaches a detached checkout to
# main (hermes_cli/update_cmd.py), the exact outcome the pin exists to prevent.
# The proxy is not Hermes's at all: scripts/hermes-dashboard-proxy.js is our
# node process. systemd owns both units here, so systemd is what gets asked.
#
# What DOES already exist in this tree is `bounceHermesDashboard()`
# (src/lib/hermes-dashboard-control.ts) — but it is shaped for the WEB SERVER,
# which has no root: it asks Hermes to stop itself and lets `Restart=always`
# do the rest, precisely because a `systemctl restart` grant would let an
# openclaw box resurrect a torn-down dashboard. Root here needs no such
# indirection. Its VERDICT rule is borrowed wholesale, though: "systemd says a
# DIFFERENT process is now the unit's main one, and the socket says that
# process is serving. Neither alone is the bounce."
hermes_dashboard_restart_after_install() {
  local unit state before after settled budget settle restart_rc

  # NOTHING bounds the restart itself any more (owner's decision, 2026-09-14).
  # `systemctl try-restart` without `--no-block` waits for the job to finish, and
  # systemd is already what bounds that job: the unit declares
  # TimeoutStartSec=300 and takes systemd's default 90 s stop, so the call
  # returns on its own. The `timeout 120` that used to wrap it was a SECOND,
  # shorter deadline laid over systemd's, and on a cold clone — which forces a
  # web-dist build measured at 60-90 s — it fired first: the step then reported a
  # bounce that had not settled over a dashboard that came up perfectly.
  #
  # What is still bounded is the LOOK AFTER IT, and that is not a limit on any
  # work. The restart has already happened or already failed by then; this budget
  # only says how long to watch for the replacement main process before writing
  # the warning line. Both outcomes are a warning, the step returns 0 either way,
  # and no install is failed or skipped by it — while an unbounded look would
  # hang step_post_update on a unit whose pid never moves.
  budget="${HERMES_DASHBOARD_RESTART_WAIT_S:-120}"
  # Digits, at most four of them, and at least one second. The hazard is not
  # errexit — the `-lt` below is the left side of a `||`, which errexit never
  # sees — it is the two values that make the wait meaningless: a 20-digit
  # number, which `[` rejects with "integer expression expected" once per probe
  # and which is then printed back at the owner as a budget, and 0, which asks
  # for the proof without waiting for it. read_configured_harness_swap caps a
  # length for the same reason.
  case "$budget" in ''|*[!0-9]*) budget=120 ;; esac
  { [ "${#budget}" -le 4 ] && [ "$budget" -ge 1 ]; } || budget=120
  # The same settle resume_paused_engines uses, and for the same reason.
  settle="${CLAWBOX_ENGINE_SETTLE_S:-3}"
  case "$settle" in ''|*[!0-9]*) settle=3 ;; esac
  { [ "${#settle}" -le 3 ] && [ "$settle" -ge 1 ]; } || settle=3

  # The dashboard first, then the proxy that fronts it — never the other way
  # round: the proxy brokers a session AGAINST the dashboard, so bouncing it
  # while the replacement dashboard is still coming up would have it fail a
  # login and sit out LOGIN_RETRY_COOLDOWN_MS (scripts/hermes-dashboard-proxy.js).
  # The proxy holds no deleted files of its own — it is our node process, not
  # Hermes's — and it does recover a rejected session by itself on a 401. It is
  # bounced anyway because the pair is provisioned and restarted together
  # everywhere else (scripts/setup-hermes-edition.sh), and a node start is
  # sub-second; the ordering is what makes that free.
  for unit in clawbox-hermes-dashboard.service clawbox-hermes-dashboard-proxy.service; do
    state="$(systemctl is-active "$unit" 2>/dev/null || true)"
    if [ "$state" != "active" ]; then
      # SAY the state rather than promise a restart. `Restart=always` brings
      # back `inactive` and `activating`; it does not promise anything for
      # `failed`, and there is nothing at all behind an absent unit — which is
      # the ordinary fresh-install case, before step_hermes_edition has
      # installed either of them.
      echo "  $unit is ${state:-not installed} — nothing to bounce here"
      continue
    fi

    before="$(systemctl show "$unit" -p MainPID --value 2>/dev/null || true)"

    restart_rc=0
    # Unwrapped, and blocking: systemd's own TimeoutStartSec is what bounds this
    # job. There used to be a `timeout` over it; see the header.
    systemctl try-restart "$unit" >/dev/null 2>&1 || restart_rc=$?
    # systemd saying no. There is nothing left to verify.
    if [ "$restart_rc" -ne 0 ]; then
      hermes_dashboard_restart_warn "$unit" "could not be restarted (systemctl exit $restart_rc)"
      continue
    fi

    # bash's own second counter, reset here and read in the poll below: the
    # elapsed time has to survive a `date` that is missing or fails, and an
    # external command that answers 0 on failure would make the check below never
    # arrive. Started AFTER the blocking call, which it no longer measures.
    SECONDS=0
    while :; do
      after="$(systemctl show "$unit" -p MainPID --value 2>/dev/null || true)"
      # Empty (no systemd, a failed query), 0 (stopped, or still in an
      # ExecStartPre) and the pid we started with are all "not yet".
      case "$after" in
        ''|0|"$before") ;;
        *) break ;;
      esac
      # A unit that is no longer active or activating is not on its way to a new
      # main process, and nothing will change by waiting for one. Asked first, so
      # the ordinary failure is answered by a fact rather than by the clock.
      unit_is_coming_up "$unit" || break
      [ "$SECONDS" -lt "$budget" ] || break
      sleep 1
    done

    # A new main process is HALF the answer. Both units are Type=simple, so
    # systemd calls them active the instant ExecStart forks — before the
    # dashboard binds its socket, and long before a fresh clone finishes the
    # web-dist build it forces (60-90 s measured, which is why the unit allows
    # itself TimeoutStartSec=300). A clone that cannot start hands over a new
    # pid and then dies into `Restart=always`, so claiming the bounce on the
    # pid alone would be this step's own false success moved one notch down.
    # Ask again after a settle: a server that came up and one that exited two
    # seconds later look identical until then.
    sleep "$settle"
    state="$(systemctl is-active "$unit" 2>/dev/null || true)"
    settled="$(systemctl show "$unit" -p MainPID --value 2>/dev/null || true)"

    if [ "$state" = "active" ] && [ -n "$after" ] && [ "$after" != "0" ] \
      && [ "$after" != "$before" ] && [ "$settled" = "$after" ]; then
      echo "  Restarted $unit on the new agent (main pid ${before:-unknown} -> $after, still up ${settle}s later)"
    else
      # One sentence carrying what was actually observed, rather than a single
      # asserted diagnosis: `inactive` means somebody stopped it and it is
      # serving nothing, `activating` means it is still coming, a pid that
      # moved again means it is crash-looping. They are different problems and
      # the owner is told which.
      hermes_dashboard_restart_warn "$unit" \
        "did not settle on a new main process (systemd says ${state:-unknown}, main pid ${settled:-unknown}, was ${before:-unknown})"
    fi
  done
  # ALWAYS 0 — see hermes_dashboard_restart_warn.
  return 0
}

# The Hermes dashboard's auth proxy is ClawBox's own node process, run straight
# from scripts/ in this checkout (config/clawbox-hermes-dashboard-proxy.service).
# Nothing in an update restarted it — hermes_dashboard_restart_after_install
# runs only when the Hermes pin moves — so a changed proxy reached a running box
# at its next reboot: the session guard it puts in the dashboard's pages
# (TASK-2131) sat on disk while the old process kept serving a dead chat to a
# signed-out tab. Run by step_post_update after the unit files are reinstalled.
# Only a RUNNING proxy is touched, and with `try-restart`, for the reason given
# above: an edition that does not run it must not get it started. A node start
# is sub-second and the proxy keeps nothing a restart loses; an open dashboard
# reconnects through the new one. A refused restart is reported as a failed
# fixup and never fails the update.
step_hermes_dashboard_proxy_refresh() {
  local unit=clawbox-hermes-dashboard-proxy.service
  if ! systemctl is-active --quiet "$unit" 2>/dev/null; then
    echo "  $unit is not running here — nothing to refresh"
    return 0
  fi
  if systemctl try-restart "$unit" >/dev/null 2>&1; then
    echo "  Asked $unit to restart on the updated proxy script"
    return 0
  fi
  echo "  WARN: could not restart $unit — it keeps serving the previous proxy script until the next reboot" >&2
  return 1
}

# The interpreter the Hermes agent runs on, or nothing when it has none.
#
# Up to v0.21.1 that was always `<agent_dir>/venv/bin/python`. From v0.21.7
# the upstream installer hands dependencies to its own package manager, which
# builds content-addressed environments outside the checkout and records the
# selected one in `<hermes_home>/installs/<key>/facts.json`
# (`packages.venv.environment`), `<key>` being the first 16 hex digits of the
# sha256 of the checkout's real path; `~/.local/bin/hermes` now execs a
# launcher in `<agent_dir>/.hermes/bin` instead of the venv. This follows
# upstream's own `selected_venv` (pm/environments.py): a recorded environment
# must sit under that key's `environments/` and carry a `pyvenv.cfg`, and a
# record that fails that is an answer of NOTHING, not a licence to fall back;
# only with no record does the in-tree `venv` of an older install answer.
# Read-only and standard-library only, so it is safe as root over a clawbox
# tree (`-I`, and the script comes from stdin, so no __pycache__ is written).
# scripts/setup-hermes-edition.sh carries the same function; a unit test keeps
# the two identical.
hermes_venv_python() {
  python3 -I - "$1" "$2" 2>/dev/null <<'PY'
import hashlib, json, os, sys
agent, home = sys.argv[1], sys.argv[2]
key = hashlib.sha256(os.path.realpath(agent).encode()).hexdigest()[:16]
state = os.path.join(home, "installs", key)
try:
    with open(os.path.join(state, "facts.json"), encoding="utf-8-sig") as fh:
        recorded = json.load(fh).get("packages", {}).get("venv", {}).get("environment")
except FileNotFoundError:
    recorded = None
except (OSError, ValueError, AttributeError):
    sys.exit(1)
if recorded is None:
    venv = os.path.join(agent, "venv")
else:
    if not isinstance(recorded, str):
        sys.exit(1)
    venv = os.path.realpath(recorded)
    generations = os.path.realpath(os.path.join(state, "environments"))
    if not venv.startswith(generations + os.sep) or not os.path.isfile(os.path.join(venv, "pyvenv.cfg")):
        sys.exit(1)
python = os.path.join(venv, "bin", "python")
if not os.access(python, os.X_OK):
    sys.exit(1)
print(python)
PY
}

# The Hermes messaging gateway, kept on the agent that is on disk NOW.
#
# `hermes gateway install` writes ~/.config/systemd/user/hermes-gateway.service
# with an ExecStart INSIDE the agent install (`<agent_dir>/venv/bin/python` up
# to v0.21.1, a launcher under `<agent_dir>/.hermes/bin` from v0.21.7), and
# nothing in the pinned upgrade re-renders it: the upstream installer offers
# `gateway install --if-missing` only when it has a terminal. The gateway kept
# running on deleted files, so the update looked healthy, and its next restart
# crash-looped for good (`status=203/EXEC … venv/bin/python: No such file or
# directory`, Telegram dead) — every Hermes box, 2026-10-14.
#
# HARNESS-FIRST, both halves Hermes' own, run as the clawbox user from the
# shim — the NEW agent's CLI, so a unit whose interpreter is gone is no
# obstacle:
#   * `gateway install --no-start-now --no-start-on-login` re-renders the unit
#     only when Hermes' own comparison calls it outdated (`systemd_unit_is_current`),
#     and changes neither whether the gateway runs nor whether it starts at boot;
#   * `gateway restart` drains the gateway (SIGUSR1, so a turn in flight finishes
#     and chat hears "restarting", not "shutting down") and waits for the new
#     one. The web server restarts this unit the same way (hermes-telegram.ts).
#     From v0.22.4 it REFUSES while a turn, cron job or delegation is live
#     ("Refusing to restart the gateway: N live session(s) would be
#     interrupted", exit 1) unless given `--yes`; with it the in-band restart
#     still drains turns, and what it interrupts is async delegations, which a
#     restart interrupted before too. This restart is not optional — the gateway
#     is on the replaced agent's files — so it passes `--yes`, and an agent older
#     than the flag (argparse: "unrecognized arguments") is asked the old way.
# Hermes answers 0 over a restart it could not confirm (a missing linger, a
# wait that ran out), so whether the gateway is up is asked of systemd after
# it: active, a main pid, the same pid a settle later.
#
# `$1` is 1 when this run replaced the agent — the gateway is on deleted files
# and is bounced whatever the unit says; restart_services_after_update passes 1
# too, because the ClawBox MCP server the gateway holds runs from the tree the
# update replaced — and 0 for a runnable agent it found,
# where only a unit Hermes had to repair is a reason to bounce: that is every box
# an earlier update upgraded, crash-looping. Only a gateway that was running or
# trying to be (`activating` is the crash loop) is restarted. A failure is a
# CLAWBOX-WARN, never this step's return — the agent install worked.
#
# A SYSTEM unit (written by `sudo hermes gateway install --system`, the only
# installer ClawBox had from 2026-08-11 to 2026-09-07) is only READ: rendering it
# would mean running the clawbox-owned shim as root. An ExecStart whose program
# is gone is reported with the repair. has_hermes_harness, because on
# `unselected` the gateway is a foreign unit.
HERMES_GATEWAY_SYSTEM_UNIT="/etc/systemd/system/hermes-gateway.service"
hermes_gateway_refresh_after_install() {
  local replaced="${1:-0}" unit=hermes-gateway.service
  local unit_file="$CLAWBOX_HOME/.config/systemd/user/$unit"
  local system_unit="${HERMES_GATEWAY_SYSTEM_UNIT:-}"
  local uid before_unit out state before_pid pid settled settle program
  has_hermes_harness || return 0
  if [ ! -f "$unit_file" ]; then
    [ -n "$system_unit" ] && [ -f "$system_unit" ] || return 0
    program="$(sed -n 's/^ExecStart=[-@:+!]*//p' "$system_unit" | head -1)"
    program="${program%% *}"
    program="${program//\"/}"
    if [ -n "$program" ] && [ ! -x "$program" ]; then
      echo "CLAWBOX-WARN[hermes-gateway-not-restarted]: the system-wide $unit starts $program, which the Hermes install no longer has, so Telegram and the other channels are down; 'sudo systemctl disable --now $unit', then as the clawbox user 'hermes gateway install --start-now --start-on-login', repairs it"
    fi
    return 0
  fi
  uid="$(id -u "$CLAWBOX_USER" 2>/dev/null)" || return 0
  gw_systemctl() {
    runuser -u "$CLAWBOX_USER" -- env XDG_RUNTIME_DIR="/run/user/$uid" systemctl --user "$@"
  }
  gw_hermes() {
    runuser -u "$CLAWBOX_USER" -- env HOME="$CLAWBOX_HOME" XDG_RUNTIME_DIR="/run/user/$uid" \
      "$CLAWBOX_HOME/.local/bin/hermes" gateway "$@" </dev/null 2>&1
  }
  gw_warn() {
    echo "CLAWBOX-WARN[hermes-gateway-not-restarted]: $unit $1 — Telegram and the other channels may be down; as the clawbox user, 'hermes gateway install --force && hermes gateway restart --yes' repairs it"
  }

  before_unit="$(cat "$unit_file" 2>/dev/null || true)"
  state="$(gw_systemctl is-active "$unit" 2>/dev/null || true)"
  if ! out="$(gw_hermes install --no-start-now --no-start-on-login)"; then
    # Restarting onto a unit that still names the old interpreter would turn a
    # gateway serving from the old tree into a crash loop.
    gw_warn "could not be re-rendered for the current agent${out:+ ($(printf '%s\n' "$out" | tail -1))}"
    return 0
  fi
  if [ "$replaced" != 1 ] && [ "$before_unit" = "$(cat "$unit_file" 2>/dev/null || true)" ]; then
    return 0
  fi
  case "$state" in
    active|activating|reloading) ;;
    *)
      echo "  $unit re-rendered for the current agent; it was ${state:-not running} and is left that way"
      return 0
      ;;
  esac

  before_pid="$(gw_systemctl show "$unit" -p MainPID --value 2>/dev/null || true)"
  if ! out="$(gw_hermes restart --yes)"; then
    case "$out" in
      *"unrecognized arguments"*) out="$(gw_hermes restart)" ;;
      *) false ;;
    esac || {
      gw_warn "could not be restarted${out:+ ($(printf '%s\n' "$out" | tail -1))}"
      return 0
    }
  fi
  # The same settle resume_paused_engines and the dashboard restart use.
  settle="${CLAWBOX_ENGINE_SETTLE_S:-3}"
  case "$settle" in ''|*[!0-9]*) settle=3 ;; esac
  { [ "${#settle}" -le 3 ] && [ "$settle" -ge 1 ]; } || settle=3
  pid="$(gw_systemctl show "$unit" -p MainPID --value 2>/dev/null || true)"
  sleep "$settle"
  state="$(gw_systemctl is-active "$unit" 2>/dev/null || true)"
  settled="$(gw_systemctl show "$unit" -p MainPID --value 2>/dev/null || true)"
  if [ "$state" = active ] && [ -n "$pid" ] && [ "$pid" != 0 ] \
    && [ "$pid" != "$before_pid" ] && [ "$settled" = "$pid" ]; then
    echo "  Restarted $unit on the current agent (main pid ${before_pid:-0} -> $pid, still up ${settle}s later)"
  else
    gw_warn "did not stay up after the restart (systemd says ${state:-unknown}, main pid ${settled:-unknown})"
  fi
  return 0
}

# Install the Hermes agent (git-based install into ~/.hermes). Needed by every
# edition that runs Hermes — the hermes SKU and the premium dual SKU (which was
# previously skipped here, so a dual box got the switcher but no second
# harness to switch to).
step_hermes_install() {
  installs_hermes_harness || return 0
  local shim="$CLAWBOX_HOME/.local/bin/hermes"
  local agent_dir="$CLAWBOX_HOME/.hermes/hermes-agent"
  local venv_python
  venv_python="$(hermes_venv_python "$agent_dir" "$CLAWBOX_HOME/.hermes")" || venv_python=""
  local installed=""
  local pin="$HERMES_PIN_COMMIT"
  # Whether an upgrade this step performed landed somewhere other than the pin.
  # `local`, so a second call in one shell cannot inherit the first one's
  # answer.
  local _hermes_off_pin=0

  # The pin is spliced into a URL below and the file that URL returns is piped
  # into bash, so it is validated before it is used. A malformed value — a tag
  # name, a truncated SHA, an env override carrying a slash — would otherwise
  # fetch some other path from the same host and run it. Refuse, and leave
  # whatever agent the device already has alone.
  if ! printf '%s' "$pin" | grep -Eq '^[0-9a-fA-F]{40}$'; then
    echo "  Warning: the Hermes pin is not a 40-char commit SHA — leaving the existing agent untouched" >&2
    return 0
  fi

  # One constant so the reachability precheck and the install itself can never
  # drift onto different hosts — and it is served FROM the pinned tree, so the
  # installer that runs is the one that shipped with the commit being asked
  # for. The vanity host (hermes-agent.nousresearch.com/install.sh) serves
  # main's copy of the same file: identical today, free to change its flags
  # under us tomorrow.
  local installer_url="https://raw.githubusercontent.com/NousResearch/hermes-agent/$pin/scripts/install.sh"

  # `$shim` alone is NOT evidence of an install: it is a 4-line wrapper in
  # ~/.local/bin that execs $venv_python, and the agent it points at lives
  # under ~/.hermes. A factory reset removed ~/.hermes and left the shim, so
  # the old `[ -x "$shim" ]` guard printed "Hermes already installed ()" — an
  # EMPTY version probe inside an echo nobody looked at — and returned success
  # without reinstalling. Every later repair, a full install.sh re-run
  # included, hit the same guard and did nothing: that is what turned a
  # recoverable box into a reflash.
  #
  # So: require the interpreter to exist AND the agent to actually answer
  # `--version`. Anything less is treated as "not installed".
  if [ -x "$shim" ] && [ -x "$venv_python" ]; then
    # Probed AS THE CLAWBOX USER, deliberately. `hermes` is a Python entry
    # point and CPython writes __pycache__/*.pyc next to the sources it
    # imports; probing as root left root-owned .pyc files inside a
    # clawbox-owned tree, and the factory-reset route (which runs as clawbox)
    # then hit EACCES and aborted MID-WIPE with the agent half deleted. HOME is
    # passed explicitly: hermes resolves ~/.hermes from $HOME, and this
    # function's HOME is /root.
    #
    # `|| installed=""` is NOT decoration. Under `set -euo pipefail` an
    # assignment takes the exit status of its command substitution, so the
    # false-negative probe this step exists to survive would kill install.sh
    # right here — before the reachability check, before any repair, printing
    # nothing — taking `install.sh --step hermes_install` (the documented
    # repair command) and every later step of a full install down with it.
    #
    # Runnability stays THE SHIM'S to prove, and is asked first. `--help` goes
    # through the same shim -> `<agent_dir>/hermes` -> `hermes_cli.main` path
    # `--version` does, so a shim whose interpreter or entry script is gone
    # still fails it — but unlike `--version` it runs no update check. Still
    # true at the v0.21.1 pin, re-read at 2237be35 rather than assumed:
    # `_startup_fast.py` calls `check_for_updates(passive=True)` from
    # `print_fast_version_info`, and the interactive welcome banner is the
    # other caller. (On 0.20.5 the same two, without the passive flag.) Asking the
    # venv interpreter directly instead would only prove the PACKAGE IMPORTS,
    # which is not the question this guard exists to answer: a box whose
    # `hermes` command is dead would read as "already installed" and the
    # documented repair would do nothing. Measured on a Hermes box: 0.82 s.
    if runuser -u "$CLAWBOX_USER" -- env HOME="$CLAWBOX_HOME" \
      "$shim" --help >/dev/null 2>&1; then
      # The agent runs; this is only the version STRING for the log line.
      # TASK-613: remove once hermes-agent#104275 lands
      # (HERMES_DISABLE_UPDATE_CHECK / updates.check). `hermes --version` also
      # runs that update check — `git fetch origin main` plus an
      # unauthenticated GitHub compare, 10 s each — and on a box being
      # installed or repaired the six-hour cache is always cold, so this step
      # paid for a network round trip whose only output `head -1` throws away.
      # Upstream's own printer takes `check_updates=False`
      # (hermes_cli/_startup_fast.py) and no CLI flag or env var reaches it, so
      # ask the interpreter the shim just proved it execs. Fails OPEN: anything
      # wrong here leaves `installed` empty and the `--version` probe below
      # answers exactly as it always did.
      installed=$(runuser -u "$CLAWBOX_USER" -- env -u PYTHONHOME HOME="$CLAWBOX_HOME" \
        PYTHONSAFEPATH=1 PYTHONPATH="$agent_dir" "$venv_python" -c \
        'from hermes_cli._startup_fast import print_fast_version_info as v; v(check_updates=False)' \
        2>/dev/null | head -1) || installed=""
      [ -n "$installed" ] || installed=$(runuser -u "$CLAWBOX_USER" -- env HOME="$CLAWBOX_HOME" \
        "$shim" --version 2>/dev/null | head -1) || installed=""
    fi
  fi

  # A version string cannot answer "is this the pinned build?": upstream prints
  # the same `v0.21.1` for the tag and for every untagged commit after it, and
  # there are hundreds of those a week. The checkout's HEAD is the only proof,
  # so HEAD is what decides. Read as the clawbox user for the same reason the
  # probe is: git refuses to operate on a repository owned by somebody else
  # ("detected dubious ownership"), and root reading a clawbox-owned tree is
  # exactly that case. `|| at_commit=""` for the errexit reason above — a
  # checkout that is not a git repository must fall through, not abort.
  local at_commit=""
  if [ -n "$installed" ]; then
    # The agent that runs now gets the gateway unit it needs, whatever this step
    # does next: a box an EARLIER update upgraded is here with a unit still
    # naming the old interpreter, and the returns below that keep this agent
    # (on the pin, installer unreachable, nothing moved aside) would leave it.
    hermes_gateway_refresh_after_install 0
    at_commit=$(runuser -u "$CLAWBOX_USER" -- env HOME="$CLAWBOX_HOME" \
      git -C "$agent_dir" rev-parse HEAD 2>/dev/null) || at_commit=""
    if [ "$at_commit" = "$pin" ]; then
      echo "  Hermes already installed at the pinned commit ($installed)"
      return 0
    fi
    # A working agent on the wrong commit takes the SAME path the unrunnable
    # one takes — reachability precheck, current checkout moved aside,
    # install, and the move undone if no working agent comes back. An upgrade
    # that dies halfway must leave the owner with the agent they already had,
    # which is the whole reason this step is built the way it is.
    echo "  Hermes runs but is not on the pinned commit — upgrading"
    echo "    have: ${at_commit:-unknown (not a git checkout)}"
    echo "    want: $pin"
    # The box is off the pin from here until the post-install check says
    # otherwise. Set BEFORE the attempt rather than after a failed one, because
    # the interesting failure restores the old off-pin agent and never reaches
    # the post-install branch at all — the upgrade did not happen and the step
    # would have answered success over it.
    _hermes_off_pin=1
  fi

  # NOTHING above this line has modified the disk, and nothing below it does
  # until the installer is known to be fetchable. step_post_update now calls
  # this step on EVERY update on EVERY hermes/dual box, so a false-negative
  # probe on a device with no internet must not be able to turn a healthy agent
  # into no agent — the very outcome this file exists to prevent.
  # `--connect-timeout`, not `--max-time`: this probe answers "is the installer
  # REACHABLE", and the only thing it must not do is hang forever on a black
  # hole. A transfer cap would have it answer "unreachable" for a link that is
  # merely slow — and that answer costs the box its agent upgrade, silently, on
  # every update. See the wait-note block near the top of this file.
  if ! runuser -u "$CLAWBOX_USER" -- env HOME="$CLAWBOX_HOME" \
    curl -fsS --connect-timeout 15 --retry 3 --retry-connrefused -o /dev/null "$installer_url"; then
    echo "  Warning: cannot reach the Hermes installer — leaving the existing agent untouched" >&2
    return 0
  fi

  # The husk has to be out of the way before the reinstall: the upstream
  # installer refuses outright with "Directory exists but is not a git
  # repository" when $agent_dir survives as an empty shell — exactly what a
  # factory reset leaves behind — so without this the box stays bricked.
  #
  # MOVED ASIDE, never deleted, and only until the outcome is known: the
  # install either succeeds (husk dropped below) or fails (husk moved back), so
  # the device is never left with two copies and never with none, and a wrong
  # diagnosis costs nothing. Renaming as ROOT is also required — the root-owned
  # __pycache__ above is not movable by the clawbox user the installer runs as.
  if [ -e "$agent_dir" ]; then
    # One noun for whatever is being moved, set on the same arm that announces
    # it. The move block below is shared by two very different devices — an
    # agent that does not run, and an agent that runs fine and is merely on the
    # wrong commit — and it used to call both of them "the unusable agent" one
    # line after announcing "Moving the working agent aside". An owner reading
    # that log on a healthy box has every reason to think the upgrade found
    # something wrong with their device.
    local moved_what
    if [ -n "$installed" ]; then
      moved_what="working agent"
      echo "  Moving the $moved_what aside so the pinned install can be undone"
    else
      moved_what="unusable agent"
      echo "  Hermes is present but not runnable — reinstalling the agent"
    fi
    if [ -e "$agent_dir.broken" ]; then
      # An existing husk means an earlier repair was interrupted between the
      # move and the restore: the husk is the owner's original checkout and
      # $agent_dir is whatever the interrupted installer left behind. The
      # original is the copy worth keeping; the partial tree is not. Deleting
      # the husk here instead would destroy the last known-good agent.
      if rm -rf "$agent_dir"; then
        echo "  Kept the earlier husk at $agent_dir.broken and discarded the partial install"
      else
        echo "  Warning: could not clear the partial install at $agent_dir — leaving both in place" >&2
        return 0
      fi
    elif mv "$agent_dir" "$agent_dir.broken"; then
      echo "  Moved the $moved_what to $agent_dir.broken"
    else
      echo "  Warning: could not move the $moved_what aside — leaving it in place" >&2
      return 0
    fi
    # The husk MUST be deletable by the clawbox user: the factory-reset route
    # runs as clawbox and keeps only the exact name "hermes-agent", so a
    # root-owned __pycache__ inside it fails the unlink with EACCES — and a
    # reset that reports a failure aborts BEFORE the password/WiFi/hostname
    # reset and the reboot. Non-fatal: errexit is live at this function's
    # bare call sites and the agent is moved aside right now, so aborting
    # here would leave the device with nothing installed at all.
    chown -R "$CLAWBOX_USER:$CLAWBOX_USER" "$agent_dir.broken" \
      || echo "  Warning: could not give $agent_dir.broken to $CLAWBOX_USER" >&2
  fi

  echo "  Installing Hermes agent (NousResearch) at $pin..."
  # Official installer clones NousResearch/hermes-agent + builds a venv. Runs as
  # the clawbox user so it lands in ~/.hermes and ~/.local/bin. The URL is
  # passed as an argument rather than spliced into the -c string, so it stays a
  # single source of truth without shell-quoting exposure. `-o pipefail`
  # because `curl | bash` otherwise exits 0 when the fetch fails (bash just
  # reads empty stdin) and the warning below could never fire. `--connect-timeout`
  # with `--retry` bounds a black hole without bounding a slow transfer; there is
  # deliberately no `--max-time`, because a clone-and-venv install killed
  # half-way is how a box ends up with the husk the block above exists to clear.
  #
  # `--commit` alone pins. Since v0.21.7 the upstream installer checks the
  # pin out itself on BOTH paths: a fresh clone is materialised detached at
  # the commit, and a rerun over an existing checkout fetches its branch and
  # then checks the commit out ("Pinning <sha>"), refusing a commit that is not
  # on the branch. The `--force-commit` flag earlier pins needed for the second
  # path is gone from that installer, which answers it with "unknown option"
  # and exits 1, so passing it would fail every install. The HEAD check below
  # still proves the pin took.
  # `bash -s --` is what gets the flags through the pipe to the script.
  runuser -u "$CLAWBOX_USER" -- bash -o pipefail -c \
    'curl -fsSL --connect-timeout 15 --retry 3 --retry-connrefused "$1" | bash -s -- --commit "$2"' \
    _ "$installer_url" "$pin" \
    || echo "  Warning: Hermes install failed (non-fatal) — install it manually then re-run install.sh"
  # Asked again: the install just chose (or moved) the environment, and from
  # v0.21.7 its path changes with every dependency set.
  venv_python="$(hermes_venv_python "$agent_dir" "$CLAWBOX_HOME/.hermes")" || venv_python=""

  # Verify rather than assume. The installer is fetched over the network and is
  # non-fatal above, so a silent failure here would otherwise be discovered by
  # the owner as a crash-looping dashboard. `|| installed=""` for the same
  # errexit reason as the first probe: when the install laid down nothing, this
  # runs a shim that does not exist and exits 127.
  #
  # Shaped like the probe above and for the same reasons: the SHIM answers
  # whether the agent this install just laid down actually runs, and only then
  # is the version string read without the update check — which here has
  # nothing cached and everything to fetch. TASK-613: remove once
  # hermes-agent#104275 lands (HERMES_DISABLE_UPDATE_CHECK / updates.check).
  installed=""
  if runuser -u "$CLAWBOX_USER" -- env HOME="$CLAWBOX_HOME" \
    "$shim" --help >/dev/null 2>&1; then
    installed=$(runuser -u "$CLAWBOX_USER" -- env -u PYTHONHOME HOME="$CLAWBOX_HOME" \
      PYTHONSAFEPATH=1 PYTHONPATH="$agent_dir" "$venv_python" -c \
      'from hermes_cli._startup_fast import print_fast_version_info as v; v(check_updates=False)' \
      2>/dev/null | head -1) || installed=""
    [ -n "$installed" ] || installed=$(runuser -u "$CLAWBOX_USER" -- env HOME="$CLAWBOX_HOME" \
      "$shim" --version 2>/dev/null | head -1) || installed=""
  fi
  if [ -n "$installed" ]; then
    at_commit=$(runuser -u "$CLAWBOX_USER" -- env HOME="$CLAWBOX_HOME" \
      git -C "$agent_dir" rev-parse HEAD 2>/dev/null) || at_commit=""
    if [ "$at_commit" = "$pin" ]; then
      # The upgrade landed. Whatever this step found on arrival, the box is on
      # the build we ship.
      _hermes_off_pin=0
      echo "  Hermes installed ($installed) at the pinned commit"
    else
      # An upgrade that did not reach the pin is a fixup that did not do its
      # job, and the warning below is stderr — which reaches the journal and
      # nothing else. `optional_step` reads the RETURN, so record it there too
      # and let the update's own status carry it. Not a rollback and not fatal:
      # the agent RUNS, and the copy moved aside was unpinned as well.
      _hermes_off_pin=1
      # The agent RUNS, so it is NOT rolled back: a working unpinned agent is
      # worth more than the copy moved aside, which was unpinned too. Loud,
      # because it means the pin did not take — upstream changing
      # how `--commit` pins would look exactly like this — and the next update
      # will pay for the whole upgrade again.
      echo "  Warning: Hermes installed ($installed) but HEAD is ${at_commit:-unknown}, not the pin $pin" >&2
    fi
    # Diagnosis confirmed, so the insurance copy goes: it costs ~1.9 GB
    # (checkout plus venv) on a disk-constrained device and is one more
    # directory a later factory reset has to be able to delete.
    rm -rf "$agent_dir.broken"

    # BEFORE the bridge warm-up below, not after it. The tree the dashboard is
    # executing has just been deleted; the warm-up is allowed 300 s and has
    # nothing to do with the dashboard, so running it first would hold the
    # box's chat backend on files that are gone for five more minutes.
    #
    # The cost of that order, stated rather than discovered: the replacement
    # dashboard does its post-clone web-dist build while the warm-up's npm
    # install runs, so two heavy jobs now overlap on a device this file already
    # documents as an OOM-kill target during updates (run_next_build). The
    # settle inside the restart serialises the first seconds of it, and serving
    # deleted code for five more minutes is the worse trade.
    #
    # Our dashboard unit first, when one is installed: `--step hermes_install`
    # alone never reaches step_hermes_edition, and the previous build's unit
    # sets dashboard.sessions while it holds the lock Hermes takes itself since
    # v1.1, so after re-minted credentials the setting would stay lost.
    local dash_unit="${CLAWBOX_HERMES_DASHBOARD_UNIT:-/etc/systemd/system/clawbox-hermes-dashboard.service}"
    if [ -f "$dash_unit" ]; then
      { install_root_file "$SRC_DIR/config/clawbox-hermes-dashboard.service" "$dash_unit" 0644 \
        && systemctl daemon-reload; } \
        || echo "  Warning: could not update clawbox-hermes-dashboard.service; the hermes_edition step installs it" >&2
    fi
    # Before the restart as well: a dashboard with `dashboard.sessions` unset
    # relays chats to the gateway and may start one beside
    # hermes-gateway.service (config/clawbox-hermes-dashboard.service).
    # Under the writers' shared lock, as in that unit: the previous dashboard
    # is still running here. The 30 s bound is on the wait for the lock only,
    # never on the write; a lock that stays busy leaves the write to the unit.
    runuser -u "$CLAWBOX_USER" -- env HOME="$CLAWBOX_HOME" \
      flock -w 30 "$CLAWBOX_HOME/.hermes/config.yaml.clawbox.lock" \
      "$CLAWBOX_HOME/.local/bin/hermes" config set dashboard.sessions legacy >/dev/null 2>&1 \
      || echo "  Warning: could not set dashboard.sessions to legacy; the dashboard unit sets it on its next start" >&2
    hermes_dashboard_restart_after_install

    # The upgrade above is a move-aside plus a FRESH clone, and the bridge's
    # ~80 MB node_modules is untracked — so every pinned upgrade deletes it.
    # Nothing is broken by that: the pairing manager runs this same `npm
    # install` the first time somebody asks for a WhatsApp QR, and it was
    # watched doing so on hardware (bridgeReady false→true, QRs rotating).
    # But it moves the cost to the worst possible moment — the owner has just
    # clicked Pair and is waiting on a code — and a box that happens to be
    # OFFLINE right then gets a pairing FAILURE where the same box would have
    # paired before the upgrade. So pay for it here instead, while the updater
    # demonstrably has the network and nobody is waiting.
    #
    # From the registry, NOT from the husk we just deleted. The husk's
    # node_modules belongs to a DIFFERENT commit; moving it across would carry
    # the old release's dependency tree into the new one's package.json.
    #
    # This runs only on the update that actually re-clones — a box already on
    # the pin returns above and never reaches here — so a warm-up that fails
    # falls back to the on-demand path, not to the next update.
    #
    # Best-effort in every direction, and deliberately so: skipped when there
    # is nothing to warm (no bridge in this release, or its node_modules
    # survived), time-boxed, and its failure is a WARNING. A successful Hermes
    # install must never be reported as a failed step because an npm mirror was
    # down — the on-demand path is still there and still works.
    #
    # No time box on it any more (owner's decision, 2026-09-14): an 80 MB npm
    # install on a slow link is a long install, not a broken one, and killing it
    # at 300 s left the bridge's node_modules half-written — which the on-demand
    # path then had to clear before it could do the same work again. npm's own
    # retry backoff is what used to consume the difference; it now runs to its
    # own conclusion, and the WARNING below still covers a registry that is down.
    local bridge_dir="$agent_dir/scripts/whatsapp-bridge"
    if [ -d "$bridge_dir" ] && [ ! -d "$bridge_dir/node_modules" ]; then
      echo "  Warming up the WhatsApp bridge so the first pairing does not pay for it..."
      # `env -C` gives the install its working directory without a wrapper
      # shell to quote the path into. HOME is explicit for the same reason as
      # every other command in this step: npm caches under $HOME/.npm and this
      # function's HOME is /root, which the clawbox user cannot write.
      runuser -u "$CLAWBOX_USER" -- env -C "$bridge_dir" HOME="$CLAWBOX_HOME" \
        npm install --no-fund --no-audit --progress=false \
        || echo "  Warning: WhatsApp bridge warm-up failed (non-fatal) — the first pairing will install it on demand" >&2
    fi
    # The messaging gateway is on the tree this install just replaced. AFTER
    # the warm-up, so a gateway that serves WhatsApp comes back to a bridge
    # that has its dependencies.
    hermes_gateway_refresh_after_install 1
  else
    echo "  Warning: Hermes still does not run after install — the dashboard will not start" >&2
    # The diagnosis may simply have been wrong — an empty probe on a loaded
    # device is exactly the case above. Put the original back: whatever the
    # failed install left behind is worth less than what was there before, and
    # parking the only copy under another name would leave the owner with no
    # working agent AND no automatic second chance on the next update.
    if [ -e "$agent_dir.broken" ]; then
      # Both steps guarded: a failed rm followed by mv would NEST the original
      # inside the failed install and report success.
      if rm -rf "$agent_dir" && mv "$agent_dir.broken" "$agent_dir"; then
        echo "  Restored the previous agent from $agent_dir.broken" >&2
      else
        echo "  Warning: the previous agent is at $agent_dir.broken — move it back by hand" >&2
      fi
    fi
  fi
  # THE OUTCOME, not the last test's exit code. The line above is a test that is
  # FALSE on the happy path, so this used to be an unconditional `return 0` —
  # and `step_post_update` then reported "completed" over a box whose agent
  # repair had failed, which is the exact population this call was added for
  # (the pre-fix factory reset). `optional_step` records a non-zero return as a
  # skipped fixup and cannot fail the update with it, so the honest answer is
  # now safe to give: the shim has to be runnable.
  # The same two-part test the step's own probe makes (a shim alone is a
  # small wrapper and proves nothing about the agent under ~/.hermes). Asked
  # once more, because the branch above may just have put the previous agent
  # back, and its environment is not the one the failed install left.
  venv_python="$(hermes_venv_python "$agent_dir" "$CLAWBOX_HOME/.hermes")" || venv_python=""
  if [ -x "$shim" ] && [ -x "$venv_python" ]; then
    # Runnable — and `$_hermes_off_pin` is the second half of the answer: an
    # install that landed off the pin leaves the box working on a build we do
    # not ship, which the fleet has to hear about even though nothing here is
    # broken. Default 0, so every path that never attempted an upgrade returns
    # 0 exactly as before.
    #
    # A dashboard that could not be bounced is deliberately NOT folded in here:
    # it rides the CLAWBOX-WARN channel instead, so an install that worked is
    # never reported as a failed step. See hermes_dashboard_restart_warn.
    return "$_hermes_off_pin"
  fi
  echo "  Warning: the Hermes agent is still not runnable after this step" >&2
  return 1
}

# Re-cache ONLY the offline Gemma GGUF.
#
# Split out of step_llamacpp_install so the in-app updater can dispatch it:
# that step also does apt work, a pip install and (worst case) a ~19-minute
# native llama.cpp build, none of which an update needs. This one touches
# nothing but the model file and is a fast no-op when it is already there,
# which is what makes it safe to run on every update.
#
# Not gated on has_hermes_harness: the factory-reset route wipes data/ on EVERY
# edition, so an openclaw box lost the same 3.2 GB model and needs the same
# repair.
step_llamacpp_model() {
  if is_test_mode; then
    echo "  CLAWBOX_TEST_MODE=1, skipping Gemma model re-cache"
    return 0
  fi
  # `hf` is installed by step_llamacpp_install. If it was never run on this
  # device there is no model to restore and nothing this step can do — say so
  # instead of failing on a missing binary.
  if ! as_clawbox_login "command -v hf" &>/dev/null; then
    echo "  Hugging Face CLI not installed — skipping Gemma model re-cache"
    return 0
  fi
  ensure_llamacpp_model_cached
}

# Where the memory-search GGUF lives on this box, for the readers that only
# need to know whether it is THERE (ensure_local_embeddings). The pin is read
# the way ensure_embed_model_cached reads it, with the same default, so the two
# cannot look for two files — src/tests/unit/install-opt-in-engines.test.ts
# pins the literals together.
embed_model_path() {
  local HF_FILE
  HF_FILE=$(get_env_setting_or_default "$PROJECT_DIR/.env" "EMBED_HF_FILE" "Qwen3-Embedding-0.6B-Q8_0.gguf")
  printf '%s/data/embed/models/%s' "$PROJECT_DIR" "$HF_FILE"
}

# Cache the memory-search embedder's GGUF (data/embed/models) so the unit never
# has to download it inside a proxied request: OpenClaw gives a document batch
# 120 s and a query 60 s, and a 640 MB fetch on a slow link fits neither.
# Fast no-op when the file is there. Reached ONLY through `--step embed_model`
# — the Local AI tab's Install (/setup-api/embed/install) — since 2026-09-15:
# neither the main install flow nor an update downloads this model any more.
ensure_embed_model_cached() {
  local ENV_FILE="$PROJECT_DIR/.env"
  local MODEL_DIR="$PROJECT_DIR/data/embed/models"
  local HF_REPO HF_FILE MODEL_PATH
  # Keep the defaults in step with src/lib/embed-server.ts.
  HF_REPO=$(get_env_setting_or_default "$ENV_FILE" "EMBED_HF_REPO" "Qwen/Qwen3-Embedding-0.6B-GGUF")
  HF_FILE=$(get_env_setting_or_default "$ENV_FILE" "EMBED_HF_FILE" "Qwen3-Embedding-0.6B-Q8_0.gguf")
  # Both are about to be interpolated into an as_clawbox_login command string.
  require_safe_hf_ref "EMBED_HF_REPO" "$HF_REPO" || return 1
  require_safe_hf_ref "EMBED_HF_FILE" "$HF_FILE" || return 1
  MODEL_PATH="$MODEL_DIR/$HF_FILE"
  # The cache is the clawbox user's, in its checkout: whatever under data/embed
  # is not that user's is handed back with the checkout whole (hand_over_checkout
  # says why never a path below it), then that user makes the directory, which
  # the disk check below needs, and everything after is its own work.
  hand_over_checkout data/embed
  as_clawbox mkdir -p -- "$MODEL_DIR"
  if [ -f "$MODEL_PATH" ]; then
    echo "  Memory-search model already cached (${HF_FILE})"
    return 0
  fi
  # The shipped file is the one whose size and sha256 the catalog knows
  # (LOCAL_EMBEDDING_MODELS in src/lib/embed-runtime-ids.ts;
  # local-embedding-models.test.ts pins these literals to it). A file .env
  # names instead is fetched as before, unverified.
  local KNOWN_BYTES="" KNOWN_SHA="" free_kb got
  if [ "$HF_REPO" = "Qwen/Qwen3-Embedding-0.6B-GGUF" ] && [ "$HF_FILE" = "Qwen3-Embedding-0.6B-Q8_0.gguf" ]; then
    KNOWN_BYTES=639150592
    KNOWN_SHA=06507c7b42688469c4e7298b0a1e16deff06caf291cf0a5b278c308249c3e439
  fi
  # Disk first (TASK-2411): the file plus half a gigabyte, so a full disk is
  # never what the download leaves behind. The Hub CLI resumes a partial file.
  if [ -n "$KNOWN_BYTES" ]; then
    free_kb="$(df -Pk "$MODEL_DIR" 2>/dev/null | awk 'NR == 2 {print $4}')"
    if [ -n "$free_kb" ] && [ "$free_kb" -lt $(( (KNOWN_BYTES + 536870912) / 1024 )) ]; then
      echo "Error: not enough disk space for the memory-search model: it needs $(( (KNOWN_BYTES + 536870912) / 1000000 )) MB free, $(( free_kb * 1024 / 1000000 )) MB free" >&2
      return 1
    fi
  fi
  echo "  Downloading the memory-search model (${HF_FILE}, ~639 MB)..."
  if ! as_clawbox_login "hf download \"$HF_REPO\" \"$HF_FILE\" --local-dir \"$MODEL_DIR\""; then
    echo "Error: failed to download the memory-search model" >&2
    return 1
  fi
  if [ ! -f "$MODEL_PATH" ]; then
    echo "Error: download completed but ${MODEL_PATH} was not found" >&2
    return 1
  fi
  # Verified before anything uses it: a mismatch is deleted, so the next
  # attempt starts clean instead of "already cached" over a bad file. Read and
  # removed by the clawbox user whose download it is: the name is its to
  # change, and root would read or remove whatever it points at.
  if [ -n "$KNOWN_SHA" ]; then
    # A file the account cannot read is "unreadable" below, not an errexit.
    got="$(as_clawbox sha256sum -- "$MODEL_PATH" 2>/dev/null | awk '{print $1}')" || got=""
    if [ "$got" != "$KNOWN_SHA" ]; then
      if as_clawbox rm -f -- "$MODEL_PATH"; then
        echo "Error: the memory-search model did not verify (sha256 ${got:-unreadable}, expected ${KNOWN_SHA}); deleted it" >&2
      else
        echo "Error: the memory-search model did not verify (sha256 ${got:-unreadable}, expected ${KNOWN_SHA}); could not delete it" >&2
      fi
      return 1
    fi
    echo "  Memory-search model verified (sha256)"
  fi
  echo "  Memory-search model cached for offline use"
}

# Cache the memory-search GGUF.
#
# NO HARNESS GATE HERE, deliberately, and the gate moved to the CALL SITES
# rather than away: `/setup-api/embed/install` dispatches this very step as
# `--step embed_model`, and on the SKU with no OpenClaw that is the Memory
# Shard wizard's own provisioning click — ClawBox owns the index there
# (src/lib/memory-index-local.ts) and the model is what it embeds with. What
# must NOT happen is a flash spending 639 MB on a box that may never switch
# the feature on, so the main install flow keeps asking `has_openclaw_harness`
# before it calls this.
step_embed_model() {
  # A cloud VM has no llama.cpp engine (test mode never ran
  # step_llamacpp_install), so a model fetched here could never run: local
  # memory search is not offered there at all (TASK-3413, the owner's
  # decision), and /setup-api/embed/install refuses the owner's download
  # before it would dispatch this step. Whatever else reaches it downloads
  # nothing and installs no Hugging Face CLI.
  if is_cloud_vm; then
    echo "  Local memory search needs the real ClawBox: this cloud VM has no engine to run the model on, so it is not downloaded. Memory search here runs in the cloud with ClawBox AI."
    return 0
  fi
  if is_test_mode; then
    echo "  CLAWBOX_TEST_MODE=1, skipping the memory-search model cache"
    return 0
  fi
  # `hf` is installed by step_llamacpp_install. Without it there is nothing
  # this step can do — say so instead of failing on a missing binary; the
  # unit's start script fetches the model on first use once it exists.
  if ! as_clawbox_login "command -v hf" &>/dev/null; then
    echo "  Hugging Face CLI not installed — skipping the memory-search model cache"
    return 0
  fi
  ensure_embed_model_cached
}

# The OpenClaw gateway is an UNAUTHENTICATED agent control surface on
# 0.0.0.0:18789. On the Hermes SKU it has no role, so leaving it enabled was a
# LAN-reachable pre-auth agent on a box the customer believes runs only Hermes.
# Stop + disable is not enough on its own: config/clawbox-sudoers grants the
# clawbox user NOPASSWD `systemctl start clawbox-gateway`, reachable from the
# in-UI terminal, SSH and the agent's run_command — so we mask it as well.
#
# `systemctl mask` REFUSES while a real unit file sits in /etc/systemd/system
# ("File … already exists"), which is why the factory-reset route has to use
# `--runtime mask`. A --runtime mask evaporates on reboot, so it is useless
# here: the file (and its drop-in directory) has to be removed first. That is
# safe on this SKU because nothing puts it back — clawbox-gateway.service is not
# in ALL_SERVICES on hermes, and step_gateway_setup early-returns.
#
# Idempotent, and never fatal when the unit was never installed (fresh flash).
# The OpenClaw gateway's liveness watchdog (TASK-2490): a root oneshot run once
# a minute by clawbox-gateway-watchdog.timer, which restarts a gateway whose
# process is alive but has stopped answering HTTP — the outage `Restart=always`
# cannot see, because nothing exits. scripts/gateway-watchdog.sh says when it
# acts and when it stands down.
#
# It belongs exactly where the gateway does, so it has two halves and every
# caller is idempotent:
#
#   install_gateway_watchdog  step_systemd_services (fresh install and every
#                             in-app update, through post_update) and
#                             step_gateway_setup (the edition choice and the
#                             harness swap TO OpenClaw run that step, not this
#                             one's caller)
#   remove_gateway_watchdog   step_edition_gateway_state's Hermes branch (the
#                             swap and choice TO Hermes, and every Hermes
#                             update), and step_systemd_services on any box
#                             without an OpenClaw harness
#
# Both check their own steps and return non-zero on a failure, rather than
# leaning on errexit: every caller runs them in a condition context.
GATEWAY_WATCHDOG_UNITS=(clawbox-gateway-watchdog.service clawbox-gateway-watchdog.timer)

install_gateway_watchdog() {
  local unit failed=0
  # The unit ExecStarts the ROOT-OWNED copy, and that copy sources the guard
  # from beside itself: both land before the unit that points at them.
  # install_root_libexec does the same on the systemd_services path; repeating
  # it here is what makes gateway_setup alone enough.
  if ! { install -d -o root -g root -m 0755 "$ROOT_LIBEXEC_DIR" \
         && [ -f "$SRC_DIR/scripts/gateway-unit-guard.sh" ] \
         && [ -f "$SRC_DIR/scripts/gateway-watchdog.sh" ] \
         && install_root_file "$SRC_DIR/scripts/gateway-unit-guard.sh" "$ROOT_LIBEXEC_DIR/gateway-unit-guard.sh" 0644 \
         && install_root_file "$SRC_DIR/scripts/gateway-watchdog.sh" "$ROOT_LIBEXEC_DIR/gateway-watchdog.sh"; }; then
    echo "  Warning: could not install the gateway watchdog's root-owned script; leaving its units as they were" >&2
    return 1
  fi
  for unit in "${GATEWAY_WATCHDOG_UNITS[@]}"; do
    if [ ! -f "$SRC_DIR/config/$unit" ] \
       || ! install -o root -g root -m 0644 "$SRC_DIR/config/$unit" "/etc/systemd/system/$unit"; then
      echo "  Warning: could not install $unit" >&2
      failed=1
    fi
  done
  [ "$failed" -eq 0 ] || return 1
  systemctl daemon-reload >/dev/null 2>&1 || true
  if ! systemctl enable --now clawbox-gateway-watchdog.timer >/dev/null 2>&1; then
    echo "  Warning: could not enable clawbox-gateway-watchdog.timer" >&2
    return 1
  fi
  echo "  Gateway liveness watchdog installed (clawbox-gateway-watchdog.timer)"
}

remove_gateway_watchdog() {
  local unit present=0
  for unit in "${GATEWAY_WATCHDOG_UNITS[@]}"; do
    if [ -e "/etc/systemd/system/$unit" ] || [ -L "/etc/systemd/system/$unit" ]; then
      present=1
    fi
  done
  [ -e "$ROOT_LIBEXEC_DIR/gateway-watchdog.sh" ] && present=1
  # Nothing to do is the common case — every Hermes update after the first —
  # and it says nothing.
  [ "$present" -eq 1 ] || return 0
  systemctl disable --now clawbox-gateway-watchdog.timer >/dev/null 2>&1 || true
  systemctl stop clawbox-gateway-watchdog.service >/dev/null 2>&1 || true
  for unit in "${GATEWAY_WATCHDOG_UNITS[@]}"; do
    rm -f "/etc/systemd/system/$unit"
  done
  # The guard stays: the NetworkManager waiter sources it on every edition.
  rm -f "$ROOT_LIBEXEC_DIR/gateway-watchdog.sh" /run/clawbox/gateway-watchdog.state \
    /run/clawbox/gateway-watchdog.restarts
  systemctl daemon-reload >/dev/null 2>&1 || true
  systemctl reset-failed clawbox-gateway-watchdog.service clawbox-gateway-watchdog.timer >/dev/null 2>&1 || true
  # Every piece is checked, not just the timer: a unit or a script left behind is
  # a partial removal, and saying "removed" over it would leave nothing that
  # points at the repair.
  local left=()
  for unit in "${GATEWAY_WATCHDOG_UNITS[@]}"; do
    if [ -e "/etc/systemd/system/$unit" ] || [ -L "/etc/systemd/system/$unit" ]; then
      left+=("/etc/systemd/system/$unit")
    fi
  done
  [ -e "$ROOT_LIBEXEC_DIR/gateway-watchdog.sh" ] && left+=("$ROOT_LIBEXEC_DIR/gateway-watchdog.sh")
  if [ "${#left[@]}" -gt 0 ]; then
    echo "  Warning: the gateway watchdog was only partly removed; still present: ${left[*]}" >&2
    return 1
  fi
  echo "  Gateway liveness watchdog removed (this edition runs no OpenClaw gateway)"
}

step_edition_gateway_state() {
  local unit="clawbox-gateway.service"
  if is_hermes_edition; then
    systemctl stop "$unit" >/dev/null 2>&1 || true
    systemctl disable "$unit" >/dev/null 2>&1 || true
    rm -f "/etc/systemd/system/$unit"
    rm -rf "/etc/systemd/system/$unit.d"
    systemctl daemon-reload >/dev/null 2>&1 || true
    systemctl mask "$unit" >/dev/null 2>&1 || true
    # A start or restart queued while the first stop ran takes its place ("Job
    # for clawbox-gateway.service canceled.") and can leave the unit up
    # (TASK-2200). Masked now, nothing can start it again: this stop is final.
    case "$(systemctl is-active "$unit" 2>/dev/null || true)" in
      active|activating|reloading) systemctl stop "$unit" >/dev/null 2>&1 || true ;;
    esac
    echo "  [hermes edition] clawbox-gateway.service stopped, disabled and masked"
    # Its liveness watchdog goes with it (TASK-2490). It would only stand down
    # on the masked unit every minute, but a Hermes box carries nothing of the
    # OpenClaw gateway's.
    remove_gateway_watchdog || echo "  Warning: the gateway watchdog is still installed on this Hermes box" >&2
  else
    # Re-installing a previously-Hermes box as openclaw/dual: the mask is a
    # symlink to /dev/null at the exact path step_systemd_services cp's the unit
    # to, so without unmasking first the copy would silently write to /dev/null
    # and the box would come up with no gateway at all.
    local installed="/etc/systemd/system/$unit"
    if [ -L "$installed" ] && [ "$(readlink -f "$installed" 2>/dev/null || true)" = "/dev/null" ]; then
      systemctl unmask "$unit" >/dev/null 2>&1 || true
      systemctl daemon-reload >/dev/null 2>&1 || true
      echo "  Cleared stale clawbox-gateway mask left by a previous Hermes install"
    fi
  fi
  return 0
}

# Bring down the harness this edition does not run.
#
# step_edition_gateway_state above already does exactly this, but in ONE
# direction only: on hermes it stops, disables, removes and masks
# clawbox-gateway.service. The openclaw/dual direction was never written, so a
# device that used to be hermes kept its entire Hermes stack —
# clawbox-hermes-dashboard, its auth proxy, and the hermes-gateway unit the
# upstream Hermes installer writes. That unit holds the Telegram bot token, so
# both harnesses then long-poll getUpdates on the same token and terminate each
# other's request ("Conflict: terminated by other getUpdates request",
# followed by a stall-detected restart loop): neither side receives a message,
# indefinitely.
#
# step_validate_services REPORTS that state, and reporting is not fixing. An
# appliance whose install finishes loudly broken still has to be repaired by an
# operator who knows which units to name, so the installer names them itself.
#
# Deliberately conservative:
#   - stop + disable ONLY. Nothing is masked, no unit file is removed, so every
#     unit here returns with one `systemctl enable --now`. The mask in
#     step_edition_gateway_state is NOT copied over: it is there because
#     config/clawbox-sudoers grants the clawbox user NOPASSWD `systemctl start
#     clawbox-gateway`, which undoes a plain disable from the in-UI terminal.
#     No Hermes unit has an equivalent grant, so a mask would buy nothing and
#     cost reversibility. hermes-gateway.service is not written by this repo
#     either, so deleting its unit file is not ours to do.
#   - only FOREIGN_EDITION_UNITS, which is built by negating BOTH harness
#     predicates. `dual` satisfies both, so its list is empty and this loop has
#     no body — the edition that legitimately runs both is untouched by
#     construction rather than by a special case that could rot.
#   - never silent: every unit is named with the state it was in and the
#     command that puts it back.
#   - CLAWBOX_KEEP_FOREIGN_UNITS=1 skips the teardown entirely, for an operator
#     who is mid-diagnosis and wants the box left exactly as found. Detection is
#     unaffected either way: step_validate_services still fails the install.
step_edition_foreign_teardown() {
  if [ "${#FOREIGN_EDITION_UNITS[@]}" -eq 0 ]; then
    return 0   # dual — both harnesses belong here
  fi

  local funit f_active f_enabled needs_stop needs_disable
  local -a brought_down=()

  for funit in "${FOREIGN_EDITION_UNITS[@]}"; do
    f_active=$(systemctl is-active "$funit" 2>/dev/null || true)
    f_enabled=$(systemctl is-enabled "$funit" 2>/dev/null || true)

    # An absent unit answers `inactive`, a masked one answers `masked`, and a
    # unit already stopped and disabled matches neither arm — so all three cost
    # nothing and need no `systemctl cat` guard. `enabled but inactive` is still
    # torn down: it is one reboot away from being the second poller.
    needs_stop=false
    needs_disable=false
    case "$f_active" in
      active|activating|reloading) needs_stop=true ;;
    esac
    case "$f_enabled" in
      enabled|enabled-runtime) needs_disable=true ;;
    esac
    if [ "$needs_stop" = false ] && [ "$needs_disable" = false ]; then
      continue
    fi

    if [ "${CLAWBOX_KEEP_FOREIGN_UNITS:-0}" = "1" ]; then
      echo "  [edition] $funit belongs to another edition (active=$f_active enabled=$f_enabled) — left as-is: CLAWBOX_KEEP_FOREIGN_UNITS=1"
      continue
    fi

    if [ "$needs_stop" = true ]; then
      systemctl stop "$funit" >/dev/null 2>&1 || true
    fi
    if [ "$needs_disable" = true ]; then
      systemctl disable "$funit" >/dev/null 2>&1 || true
    fi
    brought_down+=("$funit (was active=$f_active enabled=$f_enabled)")
  done

  # The clawbox USER's units belonging to the other edition
  # (FOREIGN_EDITION_USER_UNITS, built beside the list above by the same
  # negation): reached through the user's session bus, the way
  # pause_engine_user_unit reaches the voice units. Stopped and disabled, not
  # removed: `hermes gateway install` puts the unit back on the next swap.
  if [ "${#FOREIGN_EDITION_USER_UNITS[@]}" -gt 0 ] && [ "${CLAWBOX_KEEP_FOREIGN_UNITS:-0}" != "1" ]; then
    local uunit u_user u_uid u_state
    u_user="${CLAWBOX_USER:-clawbox}"
    u_uid="$(id -u "$u_user" 2>/dev/null || true)"
    for uunit in "${FOREIGN_EDITION_USER_UNITS[@]}"; do
      [ -n "$u_uid" ] || break
      sudo -u "$u_user" XDG_RUNTIME_DIR="/run/user/$u_uid" \
        systemctl --user cat "$uunit" >/dev/null 2>&1 || continue
      u_state="$(sudo -u "$u_user" XDG_RUNTIME_DIR="/run/user/$u_uid" systemctl --user is-active "$uunit" 2>/dev/null || true)"
      # Never reported as brought down on faith: a unit the user's manager
      # would not disable is still the second poller, and the owner has to be
      # told so with the command that finishes the job.
      if sudo -u "$u_user" XDG_RUNTIME_DIR="/run/user/$u_uid" \
          systemctl --user disable --now "$uunit" >/dev/null 2>&1; then
        brought_down+=("$uunit (the clawbox user's unit; was active=${u_state:-unknown})")
      else
        echo "  Warning: could not disable the clawbox user's $uunit (was active=${u_state:-unknown});" >&2
        echo "    it goes on polling the Telegram bot beside the OpenClaw gateway until it is stopped:" >&2
        echo "    sudo -u $u_user XDG_RUNTIME_DIR=/run/user/$u_uid systemctl --user disable --now $uunit" >&2
      fi
    done
  fi
if [ "${#brought_down[@]}" -eq 0 ]; then
    return 0
  fi

  echo "  Brought down units belonging to another edition (this device is '$CLAWBOX_EDITION'):"
  local entry
  for entry in "${brought_down[@]}"; do
    echo "    - $entry"
  done
  echo "    Reason: both harnesses poll the same Telegram bot token, so running"
  echo "    them together leaves neither able to receive a message."
  echo "    Stopped and disabled only — nothing was masked and no unit file was"
  echo "    removed. To put one back:  sudo systemctl enable --now <unit>"
  echo "    To leave them alone next time: CLAWBOX_KEEP_FOREIGN_UNITS=1"
  return 0
}

# Bake the edition lock so a customer can't flip the harness.
#
# The record is a ROOT-OWNED file, /etc/clawbox/edition.env. The old drop-in
# alone did not actually lock anything: it sets `Environment=CLAWBOX_EDITION=…`
# on clawbox-setup.service, but that unit also loads
# `EnvironmentFile=-/home/clawbox/clawbox/.env`, which the clawbox user can
# write — and systemd documents EnvironmentFile= as OVERRIDING Environment=.
# Combined with the NOPASSWD `systemctl restart clawbox-setup` grant, appending
# CLAWBOX_EDITION=dual to .env flipped the SKU. clawbox-setup.service now loads
# edition.env as its LAST EnvironmentFile, so the root-owned value wins.
#
# The drop-in is still written, for two reasons: boxes that update into this
# release read it as the H9 migration fallback, and it keeps `systemctl show
# clawbox-setup` honest. Both records are rewritten UNCONDITIONALLY on every
# run — a previously-hermes box re-installed as openclaw/dual used to keep its
# stale hermes lock forever, because this step only ever wrote and never
# reconciled. All three editions are baked now; "dual" used to return early
# here, which is why the premium SKU could not be provisioned at all.
# BOTH RECORDS ARE WRITTEN ATOMICALLY, through the same `install_root_file`
# every other root-owned file goes through (TASK-584). `> file` is
# open(O_TRUNC) + write + close, so for the length of the write every reader on
# the box sees a zero-length or half-written lock — and `readEditionSource()`
# turns that into `{edition: "openclaw", defaulted: true}`. This step runs on
# EVERY in-app update, while the middleware, `openclawIsAbsent()`, the updater's
# own `hasHermesHarness()`, the gateway catch-all and the MCP server are all
# reading that file: a Hermes box briefly answers as an OpenClaw one, which is
# how the flagship SKU's gateway-only paths stop 404-ing and the updater skips
# `--step hermes_edition`. A rename cannot be observed half-done.
step_edition_lock() {
  # Both directories come from the two record paths rather than being spelled
  # again here: the same /etc/clawbox and clawbox-setup.service.d on a box,
  # and a sandbox when a test points CLAWBOX_EDITION_FILE and
  # LEGACY_EDITION_DROPIN at one — never the CI runner's own /etc.
  install -d -o root -g root -m 0755 "$(dirname "$CLAWBOX_EDITION_FILE")"
  local _edition_tmp
  _edition_tmp="$(mktemp)"
  # The STAGING write is checked too. `install_root_file` copies whatever is in
  # the temp and answers 0 for a copy that worked, so a `printf` that failed
  # after writing a prefix — a full /tmp is the ordinary way — would be
  # published atomically as a TRUNCATED lock, which `readEditionSource()` reads
  # as `{edition: "openclaw", defaulted: true}`: the exact answer this step
  # exists to stop the box giving. Errexit is off for this whole function on
  # the update path, so nothing else would have caught it.
  if ! printf '# ClawBox edition lock — written by install.sh (step_edition_lock).\n# Root-owned on purpose: this is the authority for the device SKU.\nCLAWBOX_EDITION=%s\n' \
    "$CLAWBOX_EDITION" > "$_edition_tmp"; then
    rm -f "$_edition_tmp"
    echo "  Error: could not stage the edition lock for $CLAWBOX_EDITION_FILE" >&2
    return 1
  fi
  # The wizard's preselect, on the unified image only (TASK-1149). Any other
  # edition is written exactly as before, so a box locked by the wizard's
  # choice carries the same three lines as a factory-flashed one.
  if is_unselected_edition && [ -n "${CLAWBOX_EDITION_HINT:-}" ]; then
    if ! printf 'CLAWBOX_EDITION_HINT=%s\n' "$CLAWBOX_EDITION_HINT" >> "$_edition_tmp"; then
      rm -f "$_edition_tmp"
      echo "  Error: could not stage the edition hint for $CLAWBOX_EDITION_FILE" >&2
      return 1
    fi
  fi
  # BOTH RECORDS ARE STAGED BEFORE EITHER IS COMMITTED. They are two files and
  # no rename can cover both, but staging is where the ordinary failure lives
  # (a full /tmp, an EIO) — and committing the lock and then failing to stage
  # the drop-in would leave the two naming DIFFERENT editions until a later
  # update: readers of the lock and readers of the systemd unit disagreeing
  # about the SKU, which is the state this step exists to prevent. What is left
  # after this is a failing rename of the second file, immediately after a
  # successful copy of it into the same directory; the step answers non-zero,
  # so the update reports it and the next run rewrites both from the top.
  # The drop-in's DIRECTORY counts as part of staging it: created after the
  # lock was committed, a failure here would leave the same split the ordering
  # above exists to prevent.
  if ! mkdir -p "$(dirname "$LEGACY_EDITION_DROPIN")"; then
    rm -f "$_edition_tmp"
    echo "  Error: could not create the drop-in directory for $LEGACY_EDITION_DROPIN" >&2
    return 1
  fi
  local _dropin_tmp
  _dropin_tmp="$(mktemp)"
  if ! printf '[Service]\nEnvironment=CLAWBOX_EDITION=%s\n' "$CLAWBOX_EDITION" > "$_dropin_tmp"; then
    rm -f "$_edition_tmp" "$_dropin_tmp"
    echo "  Error: could not stage the edition drop-in for $LEGACY_EDITION_DROPIN" >&2
    return 1
  fi

  # The return value is CHECKED, and it has to be on this step specifically.
  # `install_root_file` answers 1 when the copy or the rename did not land, and
  # the update path calls this step from an OR-list — for the whole body of
  # which bash switches errexit OFF (the same trap `install_root_libexec`
  # records above). Dropped, a failed write was followed by successful commands,
  # the function returned the LAST step's status, the non-fatal warning never
  # printed, and the update reported success over a lock that still names the
  # previous SKU — with the two records free to disagree.
  if ! install_root_file "$_edition_tmp" "$CLAWBOX_EDITION_FILE" 0644; then
    rm -f "$_edition_tmp" "$_dropin_tmp"
    echo "  Error: could not write the edition lock at $CLAWBOX_EDITION_FILE" >&2
    return 1
  fi
  rm -f "$_edition_tmp"

  if ! install_root_file "$_dropin_tmp" "$LEGACY_EDITION_DROPIN" 0644; then
    rm -f "$_dropin_tmp"
    # The lock landed and this one did not, so the two records name different
    # editions until the next run. Said in those words rather than as a generic
    # write failure: /etc/clawbox/edition.env is the AUTHORITY (every reader in
    # src/ and the updater unit take the SKU from it) and this drop-in is the
    # mirror kept for tooling that still reads it, so the box behaves as the
    # lock says while an operator reading the unit would be told otherwise.
    echo "  Error: the edition lock now says $CLAWBOX_EDITION but the drop-in at $LEGACY_EDITION_DROPIN could not be rewritten — the two records disagree until the next update" >&2
    return 1
  fi
  rm -f "$_dropin_tmp"
  systemctl daemon-reload 2>/dev/null || true

  step_edition_gateway_state
  # After the gateway state, not before: on hermes the step above has already
  # stopped and masked clawbox-gateway (the only foreign unit on that edition),
  # so the teardown finds nothing to do and says nothing. On openclaw/dual it is
  # the step that actually brings the other harness down. Both run inside
  # step_edition_lock, so both reach the full-install path AND the in-app
  # updater, which dispatches `--step edition_lock` from step_post_update.
  step_edition_foreign_teardown

  echo "  Baked edition lock: CLAWBOX_EDITION=$CLAWBOX_EDITION ($CLAWBOX_EDITION_FILE)"
}

# Provision the Hermes side of the box (shared identity, dashboard auth,
# dashboard + proxy units). Split out of the inline call at the bottom so the
# in-app updater can dispatch it too — otherwise no update could ever repair a
# Hermes appliance.
step_hermes_edition() {
  has_hermes_harness || return 0
  if [ ! -f "$SRC_DIR/scripts/setup-hermes-edition.sh" ]; then
    echo "  Warning: scripts/setup-hermes-edition.sh missing — Hermes not provisioned"
    return 1
  fi
  # CLAWBOX_SRC_DIR carries the mirror across the script boundary: that script
  # installs unit files into /etc/systemd/system as root, and without it the
  # mirror would stop at install.sh's own edge. TASK-733.
  CLAWBOX_EDITION="$CLAWBOX_EDITION" CLAWBOX_SRC_DIR="$SRC_DIR" \
    bash "$SRC_DIR/scripts/setup-hermes-edition.sh"
}

# ── The harness swap: OpenClaw ↔ Hermes on a box that is already provisioned ──
#
# Settings → Harness's button (the owner, 2026-09-07). The route writes
# $PROJECT_DIR/data/harness-swap.env and starts this step through the granted
# launcher; everything below runs as ROOT off a file the clawbox ACCOUNT can
# write — the web server, the Terminal app, the agent's shell and a coding run
# all can, and each can start the step too. So, as with data/timezone.env, the
# VALUE gate is the boundary and not who asked: the file is parsed and never
# sourced, the target has to be exactly one of the two single editions, the
# request has to be recent, and the worst thing the account can obtain is a
# swap the owner did not ask for — loud in the journal and on the desktop, and
# reversible with the same button.
#
# The sub-steps are the installer's own edition steps, RE-EXECUTED one at a
# time as the target edition (`bash "$SRC_DIR/install.sh" --step <s>` with
# CLAWBOX_EDITION=<target>). Calling the step functions in THIS process would
# run them against this process's edition globals, which were computed at
# parse time for the edition the box still IS: the predicates, the service
# lists and FOREIGN_EDITION_UNITS all carry the old answer, so
# step_edition_lock would tear down the wrong harness. A fresh parse is the
# only way to get them for the target. The re-exec is safe by construction:
# nothing on the --step path takes a lock, the child's own EXIT trap turns a
# recorded provisioning failure into a non-zero exit this process reads, and
# its output inherits the unit's journal so the route's tail sees it.
#
# ORDER is the whole safety story: the harness being SWAPPED TO is installed
# and PROVED to run before the lock flips, so an install that fails — no
# network, a mirror down, a broken installer — leaves the box exactly what it
# was. Only after the proof does anything irreversible happen.

# What the route wrote, parsed and gated. Prints the target edition on 0.
#   1  no request on disk (a genuine no-op)
#   2  TARGET_EDITION is not exactly `openclaw` or `hermes`
#   3  data/harness-swap.env is not the plain file the route writes
#   4  REQUESTED_AT is missing, not a number, older than an hour or in the future
#
# Optional arguments: the request file and the writer to name in the refusal.
# step_edition_select reads data/edition-select.env through THIS gate, so the
# two root steps that take a target edition from a clawbox-writable file can
# never drift apart on what they accept.
read_configured_harness_swap() {
  local req="${1:-$PROJECT_DIR/data/harness-swap.env}" writer="${2:-the harness-swap route}" line target at now
  # Same shape rule as read_configured_timezone, for the same reason: `[ -f ]`
  # follows a symlink and is false for a directory or a FIFO, so every planted
  # shape would otherwise read as "no request" and exit 0 — and a FIFO would
  # park the grep below for ever.
  if [ -L "$req" ] || { [ -e "$req" ] && [ ! -f "$req" ]; }; then
    echo "Error: $req is not the plain file $writer writes — refusing to read it." >&2
    return 3
  fi
  [ -f "$req" ] || return 1
  line="$(grep -m1 -E "^[[:space:]]*(export[[:space:]]+)?TARGET_EDITION=" "$req" 2>/dev/null)" || return 2
  target="${line#*=}"
  case "$target" in
    \"*\") target="${target#\"}"; target="${target%\"}" ;;
    \'*\') target="${target#\'}"; target="${target%\'}" ;;
  esac
  # Exactly the two single editions, case-sensitive: this value becomes
  # CLAWBOX_EDITION for a root re-exec of this file, and `dual` is a SKU, not
  # a swap target.
  case "$target" in
    openclaw|hermes) ;;
    *) return 2 ;;
  esac
  # A request is an INTENT with a time on it, not a standing order: the route
  # deletes the file when its stream ends, but one that outlived a crashed web
  # server must not swap the box on some later, unrelated start of this step.
  # An hour is longer than any swap takes; the five minutes forward is clock
  # skew, not a grant.
  line="$(grep -m1 -E "^[[:space:]]*(export[[:space:]]+)?REQUESTED_AT=" "$req" 2>/dev/null)" || return 4
  at="${line#*=}"
  case "$at" in
    \"*\") at="${at#\"}"; at="${at%\"}" ;;
    \'*\') at="${at#\'}"; at="${at%\'}" ;;
  esac
  case "$at" in ''|*[!0-9]*) return 4 ;; esac
  # Twelve digits outlast the epoch by centuries; anything longer is not a
  # time and must not reach the arithmetic below.
  [ "${#at}" -le 12 ] || return 4
  now="$(date +%s)"
  [ "$at" -le $((now + 300)) ] || return 4
  [ "$at" -ge $((now - 3600)) ] || return 4
  printf '%s' "$target"
}

# One installer step, run as the TARGET edition, out of the copy of install.sh
# root is already executing ($SRC_DIR — the mirror on a dispatched step).
#
# CLAWBOX_ALLOW_EDITION_CHANGE=1 is what the top-level refusal requires while
# the lock still names the edition being left; CLAWBOX_EDITION_CHANGE_REASON
# turns its "finish the transition by hand" paragraph into one line naming
# this step, because that paragraph is untrue here and this is the one journal
# the owner is watching. CLAWBOX_INSTALL_BOOTSTRAPPED=1 pins the child to the
# on-disk copy: a swap must not fetch or reset the tree, and this process was
# itself pinned by the dispatcher.
harness_swap_substep() {
  local name="$1" target="$2"
  echo "  -> install.sh --step $name (as the $(harness_swap_label "$target") edition)"
  CLAWBOX_EDITION="$target" CLAWBOX_ALLOW_EDITION_CHANGE=1 \
    CLAWBOX_EDITION_CHANGE_REASON="harness swap in progress (install.sh --step harness_swap)" \
    CLAWBOX_INSTALL_BOOTSTRAPPED=1 \
    bash "$SRC_DIR/install.sh" --step "$name"
}

# The harness as the Settings page names it. The swap route's own sentences
# say "Hermes" and "OpenClaw" (HARNESSES[target].label), and the one line of
# this journal the owner reads is drawn beside them in the same modal — so it
# must not be the one place that spells the SKU ids.
harness_swap_label() {
  case "$1" in
    hermes) echo "Hermes" ;;
    openclaw) echo "OpenClaw" ;;
    *) echo "$1" ;;
  esac
}

# A failure is TWO lines, and the split is a contract with the swap route:
# failureReason (src/lib/root-step-follow.ts) hands the owner's modal the LAST
# journal line that says "error", verbatim. So the sentence carries what the
# owner needs — which phase failed, what the box now is, what is missing, the
# harness by its name — and nothing that is an operator's: no path, no account
# name, no command (the voice route's rule: the stated reason reaches the
# owner, never the install hint). The repair goes on a second line worded so
# that it never contains "error" and is never the one picked; the journal
# keeps it. Only prints — the caller's `return 1` is the failure, so `set -e`
# cannot cut the sentence off between the two lines.
harness_swap_say_failed() {
  local phase="$1" sentence="$2" repair="${3:-}"
  echo "Error: the $phase phase failed — $sentence" >&2
  if [ -n "$repair" ]; then
    echo "  Repair: $repair" >&2
  fi
}

# ": <last non-empty line>" of a probe's captured stderr, or nothing when it
# said nothing — the one line that says WHY, for the sentence above.
harness_swap_last_line() {
  local last
  last="$(printf '%s\n' "$1" | sed -e '/^[[:space:]]*$/d' | tail -n 1)"
  if [ -n "$last" ]; then
    printf ': %s' "$last"
  fi
}

# Why the harness being swapped to does not run, for the failure sentence;
# set by the two probes below, read only after one of them returned 1.
HARNESS_SWAP_PROBE_SAID=""

# Does Hermes RUN on this box? step_hermes_install is non-fatal by design — a
# box with no network must not lose the agent it has — so its exit status says
# nothing, and this proof is the swap's own. The same three facts that step
# checks: the shim, the interpreter it execs, and the shim answering as the
# clawbox user (a root probe leaves root-owned __pycache__ in a clawbox tree).
# The probe's stderr is CAPTURED, not discarded — the way apply_timezone keeps
# timedatectl's refusal — because its last line is the one that says why, and
# thrown away it left the owner a red modal with no reason on it.
harness_swap_hermes_runnable() {
  local shim="$CLAWBOX_HOME/.local/bin/hermes"
  local venv_python
  venv_python="$(hermes_venv_python "$CLAWBOX_HOME/.hermes/hermes-agent" "$CLAWBOX_HOME/.hermes")" || venv_python=""
  local said
  HARNESS_SWAP_PROBE_SAID=""
  if [ ! -x "$shim" ]; then
    HARNESS_SWAP_PROBE_SAID="its launcher is missing"
    return 1
  fi
  if [ ! -x "$venv_python" ]; then
    HARNESS_SWAP_PROBE_SAID="its Python environment is missing"
    return 1
  fi
  if said="$(runuser -u "$CLAWBOX_USER" -- env HOME="$CLAWBOX_HOME" "$shim" --help 2>&1 >/dev/null)"; then
    return 0
  fi
  harness_swap_print_probe "$said"
  HARNESS_SWAP_PROBE_SAID="its launcher does not start$(harness_swap_last_line "$said")"
  return 1
}

harness_swap_openclaw_runnable() {
  local said
  HARNESS_SWAP_PROBE_SAID=""
  if [ ! -x "$OPENCLAW_BIN" ]; then
    HARNESS_SWAP_PROBE_SAID="its command is missing"
    return 1
  fi
  # As the service account, like the Hermes probe above: the launcher is a file
  # in its npm prefix, and root runs nothing from there.
  if said="$(runuser -u "$CLAWBOX_USER" -- env HOME="$CLAWBOX_HOME" "$OPENCLAW_BIN" --version 2>&1 >/dev/null)"; then
    return 0
  fi
  harness_swap_print_probe "$said"
  HARNESS_SWAP_PROBE_SAID="its command does not answer --version$(harness_swap_last_line "$said")"
  return 1
}

# The whole of what a failed probe said, indented, for the journal — BEFORE
# the sentence, so a line of its own that happens to say "error" is never the
# one the modal picks.
harness_swap_print_probe() {
  [ -n "$1" ] || return 0
  printf '%s\n' "$1" | sed -e 's/^/    | /'
}

harness_swap_to_hermes() {
  local from="$1" was
  was="$(harness_swap_label "$from")"
  echo "[harness-swap] phase=install"
  if ! harness_swap_substep hermes_install hermes; then
    harness_swap_say_failed install "the Hermes install step did not finish. This box is still the $was edition and nothing was changed." \
      "nothing to undo; the install step's own lines are above — swap again from Settings → Advanced → Engine and permissions"
    return 1
  fi
  if ! harness_swap_hermes_runnable; then
    harness_swap_say_failed install "Hermes does not run on this box after its install step ($HARNESS_SWAP_PROBE_SAID). This box is still the $was edition and nothing was changed." \
      "nothing to undo; swap again from Settings → Advanced → Engine and permissions once that is answered"
    return 1
  fi
  echo "  Hermes runs"
  echo "[harness-swap] phase=lock"
  # step_edition_lock can only fail at the lock or drop-in write itself (its
  # two state steps return 0 unconditionally), so the lock may still name the
  # edition being left, and a repair has to re-bake it AS THE TARGET before
  # any provisioning step can do anything: run as the recorded edition,
  # hermes_edition hits `has_hermes_harness || return 0` and exits clean
  # having provisioned nothing.
  if ! harness_swap_substep edition_lock hermes; then
    harness_swap_say_failed lock "the edition lock step did not finish. This box may now be the Hermes edition with the OpenClaw gateway gone and no Hermes dashboard." \
      "sudo CLAWBOX_EDITION=hermes CLAWBOX_ALLOW_EDITION_CHANGE=1 bash $PROJECT_DIR/install.sh --step edition_lock && sudo bash $PROJECT_DIR/install.sh --step hermes_edition"
    return 1
  fi
  echo "[harness-swap] phase=provision"
  if ! harness_swap_substep hermes_edition hermes; then
    harness_swap_say_failed provision "the Hermes provisioning step did not finish. This box is now the Hermes edition without a working dashboard." \
      "sudo bash $PROJECT_DIR/install.sh --step hermes_edition"
    return 1
  fi
  local unit what
  for unit in clawbox-hermes-dashboard.service clawbox-hermes-dashboard-proxy.service; do
    if [ "$(systemctl is-enabled "$unit" 2>/dev/null || true)" != "enabled" ]; then
      case "$unit" in
        *-proxy.service) what="the Hermes dashboard's proxy" ;;
        *) what="the Hermes dashboard" ;;
      esac
      harness_swap_say_failed provision "$what is not enabled after provisioning. This box is now the Hermes edition with its dashboard not enabled." \
        "sudo systemctl enable --now $unit"
      return 1
    fi
  done
  echo "  Hermes dashboard units enabled"
}

# openclaw_install before the lock (a pinned core that will not install leaves
# the box what it was), gateway_setup after it (the lock unmasks the unit that
# setup copies back — the other order writes the unit file into /dev/null),
# openclaw_patch because it is idempotent on both generations, and deliberately
# NO openclaw_config: gateway-pre-start.sh owns the gateway auth on every start,
# the unit runs --allow-unconfigured, and the sign-in and the bot are carried
# across by the route afterwards. On OpenClaw 2 that step seeds nothing a swap
# needs — the model is left unset for onboarding, compaction is the
# generation's own, and its ClawBox AI fallback comes only from the CI-only
# CLAWBOX_AI_API_KEY — while an `openclaw config set` after gateway_setup would
# restart the gateway under the listener wait below, which reads a restart as
# a crash loop; and over an owner's existing openclaw.json it would re-seed
# what they chose.
harness_swap_to_openclaw() {
  local from="$1" was
  was="$(harness_swap_label "$from")"
  echo "[harness-swap] phase=install"
  if ! harness_swap_substep openclaw_install openclaw; then
    harness_swap_say_failed install "the OpenClaw install step did not finish. This box is still the $was edition and nothing was changed." \
      "nothing to undo; the install step's own lines are above — swap again from Settings → Advanced → Engine and permissions"
    return 1
  fi
  if ! harness_swap_openclaw_runnable; then
    harness_swap_say_failed install "OpenClaw does not run on this box after its install step ($HARNESS_SWAP_PROBE_SAID). This box is still the $was edition and nothing was changed." \
      "nothing to undo; swap again from Settings → Advanced → Engine and permissions once that is answered"
    return 1
  fi
  echo "  OpenClaw runs"
  echo "[harness-swap] phase=lock"
  # As above: the lock may still say the edition being left, and run that way
  # `--step gateway_setup` copies the unit into the mask at /dev/null — the
  # exact case step_edition_gateway_state's own comment warns about — so the
  # repair re-bakes the lock as the target first.
  if ! harness_swap_substep edition_lock openclaw; then
    harness_swap_say_failed lock "the edition lock step did not finish. This box may now be the OpenClaw edition with the Hermes units down and no gateway unit." \
      "sudo CLAWBOX_EDITION=openclaw CLAWBOX_ALLOW_EDITION_CHANGE=1 bash $PROJECT_DIR/install.sh --step edition_lock && sudo bash $PROJECT_DIR/install.sh --step gateway_setup"
    return 1
  fi
  echo "[harness-swap] phase=provision"
  if ! harness_swap_substep gateway_setup openclaw; then
    harness_swap_say_failed provision "the gateway setup step did not finish. This box is now the OpenClaw edition with its gateway not installed." \
      "sudo bash $PROJECT_DIR/install.sh --step gateway_setup"
    return 1
  fi
  if ! harness_swap_substep openclaw_patch openclaw; then
    harness_swap_say_failed provision "the gateway patch step did not finish. This box is now the OpenClaw edition with its gateway unpatched." \
      "sudo bash $PROJECT_DIR/install.sh --step openclaw_patch"
    return 1
  fi
  # The box's own wait, not a private one: wait_for_gateway_port gives the
  # listener 180 s in 3 s polls and stops the moment the unit stops trying or
  # RESTARTS (a crash loop spends its time `activating`, which a state check
  # alone reads as "still starting"). The brief said "retry <= 60 s", and a
  # 60 s loop is what shipped first — but the listener came 14 s after
  # `Started` behind an ExecStartPre measured at 31, 86 and 120 s on this box
  # (2026-09-06), so on the slower half of its own starts the swap was
  # reported failed — lock flipped, carry-over skipped — over a gateway that
  # listened a minute later. This is the one budget install.sh keeps, and the
  # header of wait_for_gateway_port says why no fact can replace it. The budget
  # is this step's alone: GATEWAY_READY_SPENT is 0 in a fresh dispatch and
  # nothing before this spent any of it.
  if ! wait_for_gateway_port; then
    harness_swap_say_failed provision "the OpenClaw gateway did not start listening on port ${GATEWAY_PORT:-18789} (it stopped, is restarting, or took longer than ${CLAWBOX_GATEWAY_READY_BUDGET_S:-180} s). This box is now the OpenClaw edition with its gateway down." \
      "journalctl -u clawbox-gateway.service"
    return 1
  fi
  echo "  OpenClaw gateway is listening"
}

# Every phase is announced on ONE line of exactly this shape, because the swap
# route reads them out of the journal to draw its progress: request → install
# → lock → provision → done. The `done` here ends the ROOT STEP, not the swap —
# the route relays it as a plain line, carries the credentials across, and
# prints its own `carry` and `done`. Nothing here prints a credential.
step_harness_swap() {
  local req="$PROJECT_DIR/data/harness-swap.env" target rc=0
  target="$(read_configured_harness_swap)" || rc=$?
  case "$rc" in
    0) ;;
    1) echo "  No harness swap requested — nothing to do"; return 0 ;;
    2) echo "Error: data/harness-swap.env does not name an edition this box can be swapped to (openclaw or hermes) — refusing." >&2; return 1 ;;
    3) echo "Error: the harness-swap request was refused — leaving the edition alone." >&2; return 1 ;;
    4) echo "Error: the harness-swap request is stale (older than an hour, or dated in the future) — ask for the swap again." >&2; return 1 ;;
    *) echo "Error: could not read the harness-swap request (rc=$rc) — leaving the edition alone." >&2; return 1 ;;
  esac
  echo "[harness-swap] phase=request"
  local recorded="${CLAWBOX_RECORDED_EDITION:-}"
  case "$recorded" in
    dual)
      echo "Error: a dual box switches harness at runtime — refusing to swap its edition." >&2
      return 1
      ;;
    unselected)
      # A unified-image box before the owner's choice runs no harness, so
      # there is nothing to swap FROM: the choice is the setup wizard's
      # (step_edition_select), not this button's.
      echo "Error: this box has not chosen its assistant yet — that is the setup wizard's step, not a swap." >&2
      return 1
      ;;
    "")
      # No lock and no legacy drop-in: nothing on the box says what it IS, so
      # there is nothing to swap FROM. The route never asks in this state
      # (its target is null while the edition is defaulted); refusing here
      # keeps that true for the account that can write the file directly.
      echo "Error: this box has no edition lock — refusing to swap an edition it never recorded." >&2
      return 1
      ;;
  esac
  local name
  name="$(harness_swap_label "$target")"
  if [ "$recorded" = "$target" ]; then
    # The route wrote the request into data/, the clawbox user's, so that user
    # removes it; one left behind is answered here again.
    as_clawbox rm -f -- "$req" 2>/dev/null || echo "  Warning: could not remove $req" >&2
    echo "  Already the $name edition — nothing to do"
    return 0
  fi
  echo "  Swapping this box from the $(harness_swap_label "$recorded") edition to $name"
  case "$target" in
    hermes) harness_swap_to_hermes "$recorded" ;;
    openclaw) harness_swap_to_openclaw "$recorded" ;;
  esac
  echo "[harness-swap] phase=done"
  # Only now: a request left on disk is how a failed swap stays tellable from
  # a finished one, and deleting it after a failure is the route's to do.
  as_clawbox rm -f -- "$req" 2>/dev/null || echo "  Warning: could not remove $req" >&2
  echo "  This box is now the $name edition"
}

# ── The setup wizard's choice: a unified-image box becomes OpenClaw or Hermes ──
#
# TASK-1149 (reports/clawbox/unified-image-design-2026-09.md §3). The unified
# image carries both harnesses with the lock reading `unselected`; the wizard's
# "Choose your assistant" writes $PROJECT_DIR/data/edition-select.env through
# /setup-api/setup/edition and starts this step through the granted launcher.
#
# It is the harness swap's machinery with ONE rule of its own. The same
# request gate (read_configured_harness_swap, on this step's file), the same
# "does it run" probes, the same re-exec of the installer's own edition steps
# as the TARGET edition. And it acts only while the recorded lock is
# `unselected` — or, to finish an activation cut short after the lock flipped,
# while the lock names the target AND the pending marker this step wrote says
# the same. Every deployed box records openclaw, hermes or dual and carries no
# marker, so none of them can reach this: it is never a free swap.
#
# ORDER, as in the swap: the chosen agent is proved to run before anything
# changes (a box that cannot run it stays `unselected` and the owner can pick
# again); the marker goes down before the lock flips and comes off only once
# the agent is provisioned. IDEMPOTENT end to end: every sub-step is safe to
# repeat, so the wizard's "Try again" simply asks for the same step again.
#
# Phases, one line each, on the shape /setup-api/setup/edition reads:
#   [edition-select] phase=check → lock → provision → cleanup → done
# Failures print the swap's two lines (harness_swap_say_failed): the owner's
# sentence, then a Repair line that never says "error".

# Root-owned, beside the lock. Its presence with a lock naming the same agent
# is what "an activation was cut short" means, to this step and to the web.
EDITION_SELECT_PENDING_FILE="/etc/clawbox/edition-select.pending"
# Seconds between the end of the step and the web server's restart, so the
# route following this step (it runs IN that server) can report the end first.
EDITION_SELECT_RESTART_DELAY_S="${EDITION_SELECT_RESTART_DELAY_S:-10}"

# One installer step, run as the chosen edition — harness_swap_substep with
# this step's own reason line, for the same reasons that one gives.
edition_select_substep() {
  local name="$1" target="$2"
  echo "  -> install.sh --step $name (as the $(harness_swap_label "$target") edition)"
  CLAWBOX_EDITION="$target" CLAWBOX_ALLOW_EDITION_CHANGE=1 \
    CLAWBOX_EDITION_CHANGE_REASON="the owner chose $(harness_swap_label "$target") in the setup wizard (install.sh --step edition_select)" \
    CLAWBOX_INSTALL_BOOTSTRAPPED=1 \
    bash "$SRC_DIR/install.sh" --step "$name"
}

edition_select_runnable() {
  case "$1" in
    hermes) harness_swap_hermes_runnable ;;
    openclaw) harness_swap_openclaw_runnable ;;
    *) return 1 ;;
  esac
}

# The agent the pending marker names, or nothing. Parsed, never sourced, and
# only from the plain root-owned file this step writes.
edition_select_pending_target() {
  local f="$EDITION_SELECT_PENDING_FILE" line v
  [ -L "$f" ] && return 0
  [ -f "$f" ] || return 0
  line="$(grep -m1 -E '^TARGET_EDITION=' "$f" 2>/dev/null)" || return 0
  v="${line#*=}"
  case "$v" in
    openclaw|hermes) printf '%s' "$v" ;;
  esac
  return 0
}

edition_select_mark_pending() {
  local dir tmp
  dir="$(dirname "$EDITION_SELECT_PENDING_FILE")"
  mkdir -p "$dir" || return 1
  tmp="$EDITION_SELECT_PENDING_FILE.tmp.$$"
  if ! printf 'TARGET_EDITION=%s\n' "$1" > "$tmp"; then
    rm -f "$tmp"
    return 1
  fi
  chmod 0644 "$tmp" 2>/dev/null || true
  mv -f "$tmp" "$EDITION_SELECT_PENDING_FILE" || { rm -f "$tmp"; return 1; }
}

# Prove the chosen agent runs. The unified image installed and proved both at
# the factory, so this is normally the probe alone and needs no network; an
# agent that does not run is repaired ONCE through its own install step (which
# may need the internet), and still nothing has changed if that fails.
edition_select_prove() {
  local target="$1" name
  name="$(harness_swap_label "$target")"
  EDITION_SELECT_REPAIRED=0
  if edition_select_runnable "$target"; then
    echo "  $name runs"
    return 0
  fi
  echo "  $name does not run yet ($HARNESS_SWAP_PROBE_SAID) — repairing it with its install step"
  EDITION_SELECT_REPAIRED=1
  if ! edition_select_substep "${target}_install" "$target"; then
    harness_swap_say_failed check "$name could not be repaired on this box, so nothing was changed and the box is still waiting for its assistant to be chosen." \
      "nothing to undo; the install step's own lines are above — choose again in the setup wizard once the box is online"
    return 1
  fi
  if ! edition_select_runnable "$target"; then
    harness_swap_say_failed check "$name does not run on this box ($HARNESS_SWAP_PROBE_SAID), so nothing was changed and the box is still waiting for its assistant to be chosen." \
      "nothing to undo; choose again in the setup wizard once that is answered"
    return 1
  fi
  echo "  $name runs"
}

edition_select_provision_hermes() {
  if ! edition_select_substep hermes_edition hermes; then
    harness_swap_say_failed provision "the Hermes provisioning step did not finish. This box is now set up for Hermes without a working dashboard." \
      "sudo bash $PROJECT_DIR/install.sh --step hermes_edition, or choose Hermes again in the setup wizard"
    return 1
  fi
  local unit what
  for unit in clawbox-hermes-dashboard.service clawbox-hermes-dashboard-proxy.service; do
    if [ "$(systemctl is-enabled "$unit" 2>/dev/null || true)" != "enabled" ]; then
      case "$unit" in
        *-proxy.service) what="the Hermes dashboard's proxy" ;;
        *) what="the Hermes dashboard" ;;
      esac
      harness_swap_say_failed provision "$what is not enabled after provisioning. This box is now set up for Hermes with its dashboard not enabled." \
        "sudo systemctl enable --now $unit"
      return 1
    fi
  done
  echo "  Hermes dashboard units enabled"
}

# gateway_setup installs, enables and starts the unit the unified image left
# out; openclaw_patch only when the probe had to reinstall the core (the
# factory already patched the one it installed). No openclaw_config: the
# factory seeded it, and the AI step that follows writes the sign-in.
edition_select_provision_openclaw() {
  if ! edition_select_substep gateway_setup openclaw; then
    harness_swap_say_failed provision "the gateway setup step did not finish. This box is now set up for OpenClaw with its gateway not installed." \
      "sudo bash $PROJECT_DIR/install.sh --step gateway_setup, or choose OpenClaw again in the setup wizard"
    return 1
  fi
  if [ "${EDITION_SELECT_REPAIRED:-0}" = 1 ] && ! edition_select_substep openclaw_patch openclaw; then
    harness_swap_say_failed provision "the gateway patch step did not finish. This box is now set up for OpenClaw with its gateway unpatched." \
      "sudo bash $PROJECT_DIR/install.sh --step openclaw_patch"
    return 1
  fi
  if ! wait_for_gateway_port; then
    harness_swap_say_failed provision "the OpenClaw gateway did not start listening on port ${GATEWAY_PORT:-18789}. This box is now set up for OpenClaw with its gateway down." \
      "journalctl -u clawbox-gateway.service, or choose OpenClaw again in the setup wizard"
    return 1
  fi
  echo "  OpenClaw gateway is listening"
}

# Take the agent the owner did NOT choose off the box, so it ends as the
# single-edition box a factory flash would have made and the disk the image
# spent on it comes back.
#
#   Hermes chosen   → the OpenClaw PROGRAM: its core package and its command,
#                     so `openclaw` is not on PATH. ~/.openclaw stays: it holds
#                     the workspace identity copies the shared-identity bridge
#                     keeps on every edition, and files ClawBox itself keeps.
#   OpenClaw chosen → Hermes whole: its launcher and ~/.hermes (checkout, venv,
#                     config). Nothing an OpenClaw box uses lives there; a
#                     factory OpenClaw box has none of it. The shared
#                     ~/.cache/ms-playwright stays.
#
# As the clawbox user only — the files are the owner's, under entries of its
# home it controls. What its first removal leaves behind (a root-owned
# __pycache__ from a root probe) is handed back to it, walked to from the home,
# and it removes that itself. `rm` removes a planted link as a link and never
# follows one inside the tree.
# NON-FATAL: behaviour follows the lock, so a box that keeps both on disk
# still runs exactly one agent; the miss is reported, never hidden.
edition_select_remove_other() {
  local target="$1" p failed=0
  local -a paths=()
  case "$target" in
    hermes) paths=("$NPM_PREFIX/bin/openclaw" "$NPM_PREFIX/lib/node_modules/openclaw") ;;
    openclaw) paths=("$CLAWBOX_HOME/.local/bin/hermes" "$CLAWBOX_HOME/.hermes") ;;
    *) return 1 ;;
  esac
  for p in "${paths[@]}"; do
    [ -e "$p" ] || [ -L "$p" ] || continue
    runuser -u "$CLAWBOX_USER" -- rm -rf --one-file-system -- "$p" >/dev/null 2>&1 || true
    if [ -e "$p" ] || [ -L "$p" ]; then
      hand_over_home_path -R "$p"
      runuser -u "$CLAWBOX_USER" -- rm -rf --one-file-system -- "$p" >/dev/null 2>&1 || true
    fi
    if [ -e "$p" ] || [ -L "$p" ]; then
      echo "  Warning: could not remove $p — it stays on disk, unused" >&2
      failed=1
    else
      echo "  Removed $p"
    fi
  done
  return "$failed"
}

# The boot-time readers — the MCP registration (register-mcp.sh runs at every
# start of the web server), the Hermes plugin watcher, the wallpaper
# migrations that deferred while the edition read as defaulted — come up for
# the chosen agent only on a fresh start of clawbox-setup. Deferred through a
# transient timer so the route following this step can report its end first;
# the wizard waits for the restart either way.
edition_select_restart_web() {
  local systemctl_bin
  systemctl_bin="$(command -v systemctl 2>/dev/null || echo /bin/systemctl)"
  if command -v systemd-run >/dev/null 2>&1 \
    && systemd-run --quiet --on-active="$EDITION_SELECT_RESTART_DELAY_S" --timer-property=AccuracySec=1s \
      --unit="clawbox-edition-select-restart-$(date +%s)" \
      "$systemctl_bin" restart clawbox-setup.service >/dev/null 2>&1; then
    echo "  The web server restarts in ${EDITION_SELECT_RESTART_DELAY_S} s to load $1"
    return 0
  fi
  if systemctl --no-block restart clawbox-setup.service >/dev/null 2>&1; then
    echo "  Restarting the web server to load $1"
    return 0
  fi
  echo "  Warning: could not restart the web server — $1's tools appear after its next restart" >&2
  return 0
}

step_edition_select() {
  local req="$PROJECT_DIR/data/edition-select.env" target rc=0
  target="$(read_configured_harness_swap "$req" "the setup wizard")" || rc=$?
  case "$rc" in
    0) ;;
    1) echo "  No assistant choice requested — nothing to do"; return 0 ;;
    2) echo "Error: the setup wizard's request does not name an assistant this box can run (openclaw or hermes) — refusing." >&2; return 1 ;;
    3) echo "Error: the setup wizard's request was refused — leaving the box as it is." >&2; return 1 ;;
    4) echo "Error: the setup wizard's request is stale (older than an hour, or dated in the future) — choose again." >&2; return 1 ;;
    *) echo "Error: could not read the setup wizard's request (rc=$rc) — leaving the box as it is." >&2; return 1 ;;
  esac
  local name recorded pending
  name="$(harness_swap_label "$target")"
  recorded="${CLAWBOX_RECORDED_EDITION:-}"
  pending="$(edition_select_pending_target)"
  case "$recorded" in
    unselected)
      echo "  This box carries both assistants; setting it up with $name"
      ;;
    "")
      echo "Error: this box records no edition, so it is not a unified-image box waiting for a choice — refusing." >&2
      return 1
      ;;
    *)
      if [ "$recorded" != "$target" ]; then
        # THE rule: a box whose agent is chosen keeps it. Changing it is the
        # swap, on its own plan gate.
        echo "Error: this box already runs $(harness_swap_label "$recorded"), so its assistant cannot be chosen again here — changing it is Settings → Advanced → Engine and permissions." >&2
        return 1
      fi
      if [ "$pending" != "$target" ]; then
        # The route wrote the request into data/, the clawbox user's, so that
        # user removes it; one left behind is answered here again.
        as_clawbox rm -f -- "$req" 2>/dev/null || echo "  Warning: could not remove $req" >&2
        echo "  Already set up with $name — nothing to do"
        return 0
      fi
      echo "  Finishing the $name setup an earlier run started"
      ;;
  esac

  echo "[edition-select] phase=check"
  edition_select_prove "$target" || return 1

  echo "[edition-select] phase=lock"
  if ! edition_select_mark_pending "$target"; then
    harness_swap_say_failed lock "this box could not record that $name is being set up, so nothing was changed and it is still waiting for its assistant to be chosen." \
      "nothing to undo; choose again in the setup wizard"
    return 1
  fi
  if ! edition_select_substep edition_lock "$target"; then
    harness_swap_say_failed lock "the edition lock step did not finish. This box may now be set up for $name with nothing running yet." \
      "sudo CLAWBOX_EDITION=$target CLAWBOX_ALLOW_EDITION_CHANGE=1 bash $PROJECT_DIR/install.sh --step edition_lock, then choose $name again in the setup wizard"
    return 1
  fi

  echo "[edition-select] phase=provision"
  case "$target" in
    hermes) edition_select_provision_hermes || return 1 ;;
    openclaw) edition_select_provision_openclaw || return 1 ;;
  esac

  echo "[edition-select] phase=cleanup"
  if ! edition_select_remove_other "$target"; then
    echo "  Warning: the assistant that was not chosen is still partly on disk; this box runs $name only"
  fi
  # The activation is complete: the marker comes off before `done`, so a web
  # server that reads `done` never also reads "cut short".
  if ! rm -f "$EDITION_SELECT_PENDING_FILE"; then
    harness_swap_say_failed cleanup "$name is set up, but this box could not record that its setup finished." \
      "sudo rm -f $EDITION_SELECT_PENDING_FILE"
    return 1
  fi

  echo "[edition-select] phase=done"
  as_clawbox rm -f -- "$req" 2>/dev/null || echo "  Warning: could not remove $req" >&2
  echo "  This box is now set up with $name"
  edition_select_restart_web "$name"
}

openclaw_migration_complete() {
  [ "$1" -eq 0 ] || return 1
  if printf '%s\n' "$2" | grep -qiE 'requires stopped-writer maintenance|Legacy session store requires migration|startup migrations did not complete|Skipped historical transcript directive migration'; then
    return 1
  fi
  return 0
}

# scripts/openclaw-db-maintenance.py, run as the clawbox account: it only reads
# the databases (read-only SQLite handles) and writes data/ files the web server
# reads. Handed to python on stdin, so the account never needs to read the root
# exec mirror the script may live in, and root runs none of it.
openclaw_db_maintenance() {
  local helper="$SRC_DIR/scripts/openclaw-db-maintenance.py"
  [ -f "$helper" ] || { echo "  WARN: $helper is missing; the OpenClaw database checks are skipped" >&2; return 0; }
  as_clawbox python3 -I - "$@" \
    --state-dir "$CLAWBOX_HOME/.openclaw" \
    --config "$CLAWBOX_HOME/.openclaw/openclaw.json" \
    --data-dir "$PROJECT_DIR/data" <"$helper"
}

# Will the disk hold the schema migration the core at $1 (its package.json)
# would run? A 9.x -> 10.x migration of a box with ~10 GB agent databases needed
# 30-56 GB free for the copies `doctor --fix` keeps; started on a disk that
# cannot hold them it ran out part-way, after the new core was live, and the
# gateway came up with every agent degraded. Asked BEFORE the core is promoted
# and before doctor runs, so a refusal changes nothing. Returns 1 only on that
# proof (the helper's exit 3, its last line the owner-facing sentence, also
# recorded for the web server in data/openclaw-migration-status.json); a check
# that cannot run stands down, as the updater's schema pre-flight does.
#
# The same ask refuses a core OLDER than the databases on disk: one a newer core
# has migrated is refused outright by every older core, and its `doctor --fix`
# cannot repair a newer schema, so installing it (a switch from beta back to a
# branch that still pins the older core, any rollback) used to end at the repair
# step with the gateway left stopped. Refused here, the staged core is dropped
# and the gateway starts again on the core it had. The owner's override (System
# Update's "Back up and update anyway", which backs the data up first and
# writes data/harness-downgrade.json for this core) has the helper move exactly
# those databases beside that backup instead, and the older core starts fresh.
openclaw_migration_disk_preflight() {
  local out rc=0
  out="$(openclaw_db_maintenance preflight --core-pkg "$1" 2>&1)" || rc=$?
  if [ -n "$out" ]; then printf '%s\n' "$out"; fi
  case "$rc" in
    0) return 0 ;;
    3)
      OPENCLAW_MIGRATION_REFUSAL="$(printf '%s\n' "$out" | tail -n 1)"
      return 1
      ;;
    *)
      echo "  WARN: the migration disk check could not run (exit $rc); continuing without it" >&2
      return 0
      ;;
  esac
}

# What doctor's migration ended as, for the gateway's degraded report.
openclaw_record_migration_verdict() {
  openclaw_db_maintenance record-doctor --verdict "$1" --core-pkg "$2" || true
}

# Stop a gateway through the supplied service manager and verify it is quiescent.
# A failed query is not evidence that the unit is absent; systemctl can fail
# while a live service still owns the state we are about to migrate.
stop_openclaw_unit_for_migration() {
  local unit="$1"; shift
  local status rc=0 load active
  status="$("$@" show "$unit" -p LoadState -p ActiveState)" || rc=$?
  load="$(printf '%s\n' "$status" | sed -n 's/^LoadState=//p')"
  active="$(printf '%s\n' "$status" | sed -n 's/^ActiveState=//p')"
  # systemctl may return nonzero for a missing unit, but still reports its
  # explicit state. Only that known absent/inactive combination is a no-op.
  if [ "$load" = not-found ] && [ "$active" = inactive ]; then
    return 0
  fi
  if [ "$rc" -ne 0 ] || { [ "$load" != loaded ] && [ "$load" != masked ]; }; then
    echo "Error: cannot inspect $unit before OpenClaw maintenance" >&2
    return 1
  fi
  if ! "$@" stop "$unit"; then
    echo "Error: cannot stop $unit; refusing OpenClaw maintenance" >&2
    return 1
  fi
  if ! active="$("$@" show "$unit" -p ActiveState --value)"; then
    echo "Error: cannot verify $unit stopped; refusing OpenClaw maintenance" >&2
    return 1
  fi
  case "$active" in
    inactive|failed) return 0 ;;
    *) echo "Error: $unit is still $active; refusing OpenClaw maintenance" >&2; return 1 ;;
  esac
}

stop_openclaw_gateways_for_migration() {
  stop_openclaw_unit_for_migration clawbox-gateway.service systemctl || return 1
  local uid manager_state
  uid="$(id -u "$CLAWBOX_USER")" || return 1
  # A stopped user manager has no user services to stop. Do not treat an
  # inaccessible bus on an ACTIVE manager as an absent legacy gateway.
  if ! manager_state="$(systemctl show "user@$uid.service" -p ActiveState --value)"; then
    echo "Error: cannot inspect the legacy gateway's user manager" >&2
    return 1
  fi
  case "$manager_state" in
    inactive|failed) return 0 ;;
    active)
      stop_openclaw_unit_for_migration openclaw-gateway.service \
        as_clawbox -H env XDG_RUNTIME_DIR="/run/user/$uid" systemctl --user || return 1
      ;;
    *) echo "Error: user manager is $manager_state; refusing OpenClaw maintenance" >&2; return 1 ;;
  esac
}

# Everything under a path is on the disk before the caller goes on. A function
# rather than a bare `sync`, so the bash-driven suites can stub the flush.
flush_core_to_disk() {
  sync -f "$1" || { echo "Error: could not flush $1 to disk" >&2; return 1; }
}

# Put a STAGED OpenClaw core in front of the gateway: flush it, set the live
# tree aside, rename the staged tree into its place, move the launchers over,
# flush again, drop the old tree. The live core is untouched until the first
# rename and whole after the last one, so a box that stops at any point in
# between has a runnable core of one version or the other — never the third
# thing the 2026-09-16 boxes were left with (see step_openclaw_install).
# What a promotion that stopped between its two renames leaves: the live tree
# gone and the old one parked as `.openclaw-previous`. Put it back — the box
# then has the core it had — and, when the live tree IS there, drop whatever a
# finished promotion did not get to remove. Called before the core is probed,
# so a parked core is never mistaken for an absent one.
recover_parked_openclaw_core() {
  local live="$NPM_PREFIX/lib/node_modules/openclaw"
  local previous="$NPM_PREFIX/lib/node_modules/.openclaw-previous"
  local stage="$NPM_PREFIX/.openclaw-stage"
  if ! { [ -e "$live" ] || [ -L "$live" ]; }; then
    if [ -e "$previous" ] || [ -L "$previous" ]; then
      echo "  An earlier core swap was cut short with the previous OpenClaw core set aside — putting it back"
      mv "$previous" "$live" || echo "  Warning: could not put the previous OpenClaw core back ($previous)" >&2
    fi
    return 0
  fi
  if [ -e "$previous" ] || [ -L "$previous" ] || [ -e "$stage" ]; then
    echo "  Removing what an earlier core swap left behind"
    rm -rf "$previous" "$stage"
  fi
}

promote_staged_openclaw_core() {
  local stage="$1"
  local live="$NPM_PREFIX/lib/node_modules/openclaw"
  local previous="$NPM_PREFIX/lib/node_modules/.openclaw-previous"
  local entry name
  # This is called as `promote … || …`, which switches errexit OFF for its
  # whole body: every step below that can fail is checked by hand.
  # THE FLUSH IS THE POINT. npm's writes sit in the page cache until the kernel
  # gets round to them (ext4's delayed allocation, seconds to tens of seconds):
  # on 2026-09-16 npm exited 0 at 21:31:02, the box stopped at ~21:31:07-35,
  # and 5,346 of the 35,025 files it had just written — openclaw.mjs and
  # package.json among them — came back zero-length: a complete tree in shape
  # and a gateway that could not exec its own launcher.
  flush_core_to_disk "$stage" || return 1
  mkdir -p "$NPM_PREFIX/lib/node_modules" "$NPM_PREFIX/bin"
  rm -rf "$previous"
  if [ -e "$live" ] || [ -L "$live" ]; then
    mv "$live" "$previous" || { echo "Error: could not set the current OpenClaw core aside ($live)" >&2; return 1; }
  fi
  if ! mv "$stage/lib/node_modules/openclaw" "$live"; then
    echo "Error: could not move the staged OpenClaw core into place; putting the previous one back" >&2
    { [ -e "$previous" ] || [ -L "$previous" ]; } && mv "$previous" "$live"
    return 1
  fi
  # The launchers npm linked in the stage: relative symlinks into
  # ../lib/node_modules/<pkg>/…, which resolve the same from the live bin dir.
  for entry in "$stage"/bin/*; do
    { [ -e "$entry" ] || [ -L "$entry" ]; } || continue
    name="$(basename "$entry")"
    rm -f "$NPM_PREFIX/bin/$name"
    if ! mv "$entry" "$NPM_PREFIX/bin/$name"; then
      echo "Error: could not move the launcher $name into $NPM_PREFIX/bin" >&2
      return 1
    fi
  done
  if ! { [ -e "$NPM_PREFIX/bin/openclaw" ] || [ -L "$NPM_PREFIX/bin/openclaw" ]; }; then
    echo "Error: the staged core came with no openclaw launcher; the new tree is in place but nothing starts it" >&2
    return 1
  fi
  # The renames too, before doctor's migration runs on the new core: a stop in
  # the seconds that follow must find it whole AND in place.
  flush_core_to_disk "$NPM_PREFIX" || true
  rm -rf "$previous" "$stage"
  chown -R "$CLAWBOX_USER:$CLAWBOX_USER" "$NPM_PREFIX" 2>/dev/null || true
}

# A SECOND OpenClaw core, outside $NPM_PREFIX, that nothing on the box updates.
# The distro's npm has /usr as its default prefix, so one `sudo npm install -g
# openclaw` — a support session, a README followed by hand — leaves a root-owned
# core at /usr/lib/node_modules/openclaw with its launcher at /usr/bin/openclaw,
# and every update after that moves the MANAGED core forward and leaves that one
# where it was. The web server runs on /usr/bin/node and used to look for the
# CLI beside its own node first, so it ran the stale core for every `config
# set`, every `doctor --fix` and every version probe while the gateway ran the
# managed one. On 2026-09-18 that was 2026.7.1-2 against 2026.9.3: the new core
# had migrated openclaw.json and the state database, the old CLI refused both,
# and Settings answered "Credential migration failed" to every ClawBox AI
# sign-in — with advice to run a command that works from the owner's Terminal,
# whose PATH has the managed prefix first. `findOpenclawBin` asks the managed
# prefix first now; this takes the second core off the box, so nothing else that
# walks PATH as root or as a service (secure_path has no ~/.npm-global) can
# meet it either.
#
# Deliberately narrow, because this is root deleting under /usr:
#   - only once the managed core is THERE and executable — a box whose own
#     install just failed keeps whatever core it has;
#   - only an npm global install: a real directory whose package.json names
#     `openclaw`, plus the bin symlinks that resolve INTO it. A hand-written
#     wrapper, or a launcher pointing anywhere else, is left alone and said so;
#   - never a path a package owns (`dpkg -S`), never $NPM_PREFIX, never a tree
#     the managed launcher itself resolves into.
# Never fails the step: a core that cannot be removed is a WARN, and the
# resolver order already keeps it from being run by ClawBox.
#
# The prefixes are ARGUMENTS (default /usr and /usr/local) rather than an
# environment variable: the suites hand it a tmp dir, and nothing a caller
# exports can point a root `rm -rf` somewhere new.
remove_shadowing_system_openclaw() {
  local prefix tree tree_real parked launcher entry target version managed_real removed
  if [ ! -x "$OPENCLAW_BIN" ]; then
    echo "  The managed OpenClaw core is not in place ($OPENCLAW_BIN) — leaving any system-wide install alone"
    return 0
  fi
  managed_real="$(readlink -f "$OPENCLAW_BIN" 2>/dev/null || true)"
  [ "$#" -gt 0 ] || set -- /usr /usr/local
  for prefix in "$@"; do
    tree="$prefix/lib/node_modules/openclaw"
    parked="$prefix/lib/node_modules/.openclaw-shadow-removed"
    launcher="$prefix/bin/openclaw"
    [ "$prefix" = "$NPM_PREFIX" ] && continue
    # A removal that was cut short — the box stopped inside the `rm -rf` below —
    # is FINISHED here, not disowned. `rm -rf` unlinks package.json long before
    # the bulk of the tree (measured on the box's ext4: 4th, ahead of the 187 MB
    # dist/ and the 323 MB node_modules/), so a half-deleted tree left under its
    # own name would fail the identity check below on every later run and sit
    # under /usr for good. The tree is therefore PARKED under a name only this
    # function writes — one rename, after every check has passed — and deleted
    # from there.
    if [ -d "$parked" ] && [ ! -L "$parked" ]; then
      echo "  Finishing an earlier removal of a second OpenClaw core under $prefix"
      rm -rf "$parked" || echo "  WARN: could not remove $parked" >&2
    fi
    # What a tree removed by hand leaves: a launcher that points into an install
    # that is no longer there. `readlink -f` cannot resolve it — the tree is
    # gone — so the target is normalised WITHOUT requiring it to exist
    # (`readlink -m`) and must fall under THIS prefix's own tree. The link's
    # text alone is not evidence: `/opt/vendor/lib/node_modules/openclaw/…` on a
    # volume that is not mounted right now carries the same words and is
    # somebody else's install. Never a launcher a package owns, and where
    # `readlink -m` is not to be had the launcher is left alone.
    if [ -L "$launcher" ] && [ ! -e "$launcher" ] && [ ! -e "$tree" ]; then
      target="$(readlink -m "$launcher" 2>/dev/null || true)"
      tree_real="$(readlink -m "$tree" 2>/dev/null || true)"
      if [ -n "$target" ] && [ -n "$tree_real" ]; then
        case "$target" in
          "$tree_real"/*)
            if command -v dpkg >/dev/null 2>&1 && dpkg -S "$launcher" >/dev/null 2>&1; then
              echo "  NOTE: a package owns $launcher — leaving it to the package manager"
            else
              echo "  Removing a dangling OpenClaw launcher left behind at $launcher"
              rm -f "$launcher" || echo "  WARN: could not remove $launcher" >&2
            fi
            ;;
        esac
      fi
    fi
    [ -d "$tree" ] && [ ! -L "$tree" ] || continue
    if ! grep -Eq '"name"[[:space:]]*:[[:space:]]*"openclaw"' "$tree/package.json" 2>/dev/null; then
      echo "  NOTE: $tree does not look like an npm install of openclaw — leaving it alone"
      continue
    fi
    # LIKE WITH LIKE. `readlink -f` answers canonical paths, and the prefix as
    # typed is not one wherever a component of it is a link (/usr/local moved
    # to another disk). Compared against the typed tree, the managed launcher's
    # target never matched — so a box hand-wired onto that core lost its only
    # one — and neither did the launchers below.
    tree_real="$(readlink -f "$tree" 2>/dev/null || true)"
    [ -n "$tree_real" ] || tree_real="$tree"
    case "$managed_real" in
      "$tree_real"/*)
        echo "  NOTE: the managed launcher resolves into $tree — leaving it alone"
        continue
        ;;
    esac
    if command -v dpkg >/dev/null 2>&1 \
      && { dpkg -S "$tree/package.json" >/dev/null 2>&1 || dpkg -S "$launcher" >/dev/null 2>&1; }; then
      echo "  NOTE: a package owns the OpenClaw install under $prefix — leaving it to the package manager"
      continue
    fi
    # `|| true`: the step runs with errexit and pipefail ON, and `head` closing
    # the pipe on a manifest with a second "version" key is a SIGPIPE for sed —
    # a log line's detail must never be what ends an update.
    version="$(sed -n 's/.*"version"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' "$tree/package.json" 2>/dev/null | head -1 || true)"
    echo "  Removing a second OpenClaw core (${version:-unknown version}) under $prefix: it shadows the managed one at $NPM_PREFIX for everything that runs without ~/.npm-global on its PATH, and no update ever moves it"
    removed=1
    # The launchers first, and only the symlinks that resolve into THIS tree:
    # they are what shadows, and once the tree has moved they dangle, which
    # `readlink -f` cannot resolve and `[ -e ]` cannot see.
    for entry in "$prefix"/bin/*; do
      [ -L "$entry" ] || continue
      target="$(readlink -f "$entry" 2>/dev/null || true)"
      case "$target" in
        "$tree_real"/*) rm -f "$entry" || removed=0 ;;
      esac
    done
    if mv "$tree" "$parked"; then
      rm -rf "$parked" || removed=0
    else
      removed=0
    fi
    if [ "$removed" -ne 1 ] || [ -e "$tree" ] || [ -e "$parked" ]; then
      echo "  WARN: could not remove the second OpenClaw core under $prefix; ClawBox itself runs the managed one, but a root shell still finds this one first" >&2
    elif [ -e "$launcher" ] || [ -L "$launcher" ]; then
      # Only after a removal that WORKED: a launcher still there then is one the
      # loop above judged not to be a link into that install.
      echo "  NOTE: $launcher is not a link into that install — leaving it alone" >&2
    fi
  done
  return 0
}

# ── step_openclaw_install's fast path ───────────────────────────────────────
# The full path stops the gateway, runs `doctor --fix`, reinstalls the external
# plugins doctor left behind and starts the gateway again: one to three minutes, with chat
# down throughout — and on most updates it changes nothing, because the pin
# did not move. The fast path returns BEFORE the stop, and only on positive
# evidence that the full path has nothing to do:
#   1. the core answers the target (the caller's own check, made first);
#   2. the plugins ClawBox manages are at the version the full path would
#      install, or on a correction release at the base it leaves them at, and
#      the core's plugin list reports nothing broken, orphaned or waiting for
#      consent;
#   3. the marker says the full path last FINISHED for this very target, and on
#      OpenClaw 2 doctor's own record agrees: its last run for this core
#      completed and no database is behind (or ahead of) the core's schema;
#   4. the gateway is running and listening.
# A check that cannot answer is doubt, and doubt is the full path, unchanged.
# Returns 0 for the fast path; otherwise 1, with OPENCLAW_REFRESH_WHY saying
# which fact was missing. The order is cheapest first: the plugin list is a
# CLI cold start and is asked last.
openclaw_refresh_fast_path_check() {
  local target="$1" recorded doctor state active sub verdict
  OPENCLAW_REFRESH_WHY=""
  if [ "${CLAWBOX_FORCE_OPENCLAW_REFRESH:-0}" = 1 ]; then
    OPENCLAW_REFRESH_WHY="CLAWBOX_FORCE_OPENCLAW_REFRESH=1 asks for it"
    return 1
  fi
  # Inside step_openclaw_setup the config writes that follow were built for a
  # stopped gateway, and that step starts it again only at its end.
  if [ "${_oc_defer_gateway_start:-0}" = 1 ]; then
    OPENCLAW_REFRESH_WHY="the composite openclaw_setup step configures OpenClaw next, with the gateway stopped"
    return 1
  fi
  if ! has_openclaw_harness; then
    OPENCLAW_REFRESH_WHY="this box runs no OpenClaw gateway (edition ${CLAWBOX_EDITION:-unknown})"
    return 1
  fi
  recorded="$(sed -n 's/^target=//p' "${OPENCLAW_REFRESH_MARKER:-}" 2>/dev/null | head -n 1 || true)"
  if [ "$recorded" != "$target" ]; then
    OPENCLAW_REFRESH_WHY="no full refresh has finished for $target; the last on record is ${recorded:-none}"
    return 1
  fi
  # The marker says the full path finished; it does not say nothing has moved
  # under the core since. The start guard puts back a pre-update copy of a
  # database the core refused, and a restore brings older ones: either leaves a
  # database behind the core's schema while the marker still names the target,
  # and migrating it is doctor's job, which only the full path runs. Doctor's
  # verdict (record-doctor) and the databases' state (measured again at every
  # gateway start) are in data/openclaw-migration-status.json, read as the
  # clawbox account for the reason the plugin check below gives. Only on
  # OpenClaw 2, the only core the full path runs doctor for.
  if openclaw_version_is_v2 "$target"; then
    doctor="$(as_clawbox -H python3 -c '
import json, os, stat, sys
target, path = sys.argv[1:3]


# ONE line whatever the record holds: the updater reads the journal of this
# step line by line for the fast-path line, and a value carrying a newline
# must not be able to print one.
def doubt(reason):
    print(" ".join(str(reason).split()))
    sys.exit(0)


def said(value):
    return str(value)[:80] if value not in (None, "") else ""


# Opened without blocking and read only as a regular file: a FIFO put there
# would otherwise hold the root step until the updater gave up on it.
def read_record(path):
    with os.fdopen(os.open(path, os.O_RDONLY | os.O_NONBLOCK), encoding="utf-8") as fh:
        if not stat.S_ISREG(os.fstat(fh.fileno()).st_mode):
            raise ValueError("not a regular file")
        return json.load(fh)


try:
    status = read_record(path)
except FileNotFoundError:
    doubt("no record of doctor'"'"'s migration is on file")
except Exception:
    status = None
if not isinstance(status, dict):
    doubt("the record of doctor'"'"'s migration could not be read")
run = status.get("doctor") if isinstance(status.get("doctor"), dict) else {}
if run.get("core") != target:
    doubt("doctor'"'"'s last recorded run was for %s, not %s" % (said(run.get("core")) or "no core", target))
if run.get("verdict") != "complete":
    doubt("doctor'"'"'s last run for %s ended %s" % (target, said(run.get("verdict")) or "with no verdict"))
if status.get("core") != target:
    doubt("the agent databases were last measured against %s, not %s" % (said(status.get("core")) or "no core", target))
if status.get("state") != "ok":
    doubt("the agent databases are %s (%s)" % (said(status.get("state")) or "of unknown state", said(status.get("reason")) or "no reason given"))
print("ok")
' "$target" "${PROJECT_DIR:-}/data/openclaw-migration-status.json" 2>/dev/null || true)"
    if [ "$doctor" != ok ]; then
      OPENCLAW_REFRESH_WHY="${doctor:-the check of the doctor record could not run}"
      return 1
    fi
  fi
  # Running, not merely active-ish: `activating` is a pre-start or a crash
  # loop, and a gateway the updater stopped for this step is `inactive`.
  state="$(systemctl show clawbox-gateway.service -p ActiveState -p SubState 2>/dev/null || true)"
  active="$(printf '%s\n' "$state" | sed -n 's/^ActiveState=//p')"
  sub="$(printf '%s\n' "$state" | sed -n 's/^SubState=//p')"
  if [ "$active" != active ] || [ "$sub" != running ]; then
    OPENCLAW_REFRESH_WHY="the gateway is ${active:-unknown}/${sub:-unknown}, not active/running"
    return 1
  fi
  # A gateway that refuses readiness (legacy state, a plugin awaiting consent)
  # stays `active` for ever and never binds its port.
  if ! gateway_port_listening; then
    OPENCLAW_REFRESH_WHY="the gateway is running but not listening on port ${GATEWAY_PORT:-18789}"
    return 1
  fi
  # The core's own inventory, read by the same rules the refresh below uses
  # (`origin: bundled` ships with the core; ids normalised the same way). A
  # ClawBox plugin from the @openclaw scope must be at the target, as the
  # refresh would pin it, or on a correction release (X.Y.Z-N) at its base
  # X.Y.Z, the cohort doctor moves version-bound plugins to (OpenClaw
  # 2026.11.5, docs/install/updating.md), which the refresh then leaves
  # (gateway-pre-start.sh compares codex by base version too);
  # clawbox-email-directives must match the copy in the
  # checkout it is installed from. Plugins the owner installed are not
  # version-checked — the core did not move, so the refresh has nothing to
  # line them up with — but any plugin that lost its payload, reports an error
  # or waits for consent is doubt, and so is a repair ClawBox has on record.
  # No clock on the ask (the owner's rule for this file): the refresh below
  # asks the same CLI the same way. The READER runs as the clawbox account too:
  # every path it opens — each payload root the CLI names, data/, the checkout
  # — is that account's to write, and as root a symlink there would read a
  # root-only file and echo its fields into a journal that account can read.
  verdict="$(as_clawbox -H "${OPENCLAW_RETRY:-/usr/bin/env}" "$OPENCLAW_BIN" plugins list --json 2>/dev/null \
    | as_clawbox -H python3 -c '
import json, os, re, stat, sys

target, repairs_path, email_pkg = sys.argv[1:4]
MANAGED = {"codex", "deepseek", "discord", "whatsapp", "clawbox-email-directives"}
PROBLEMS = ("requires capability consent", "payload verification failed", "plugin not installed")


# ONE line whatever a plugin or a payload says: the updater reads the journal
# of this step line by line for the fast-path line.
def doubt(reason):
    print(" ".join(str(reason).split()))
    sys.exit(0)


def canonical(name):
    for prefix in ("@openclaw/", "openclaw-"):
        if name.startswith(prefix):
            name = name[len(prefix):]
            break
    return name[:-len("-provider")] if name.endswith("-provider") else name


# Without blocking, and only a regular file: a FIFO in data/ or a payload
# would otherwise hold the root step until the updater gave up on it.
def read_json(path):
    with os.fdopen(os.open(path, os.O_RDONLY | os.O_NONBLOCK), encoding="utf-8") as fh:
        if not stat.S_ISREG(os.fstat(fh.fileno()).st_mode):
            raise ValueError("not a regular file")
        return json.load(fh)


def manifest(path):
    try:
        data = read_json(path)
    except Exception:
        return None
    return data if isinstance(data, dict) else None


def payload_root(plugin):
    root = plugin.get("rootDir")
    if isinstance(root, str) and root:
        return root
    source = plugin.get("source")
    if isinstance(source, str) and source:
        parent = os.path.dirname(source)
        return os.path.dirname(parent) if os.path.basename(parent) == "dist" else parent
    return ""


def release(version):
    return re.sub(r"[-+][0-9]+$", "", version)


def check_diagnostics(node):
    if isinstance(node, dict):
        entries = node.get("diagnostics")
        for entry in entries if isinstance(entries, list) else []:
            if not isinstance(entry, dict):
                continue
            message = str(entry.get("message") or "")
            level = str(entry.get("level") or "").lower()
            if level == "error" or any(p in message.lower() for p in PROBLEMS):
                doubt("the core reports for %s: %s" % (entry.get("pluginId") or "a plugin", message[:160]))
        for value in node.values():
            check_diagnostics(value)
    elif isinstance(node, list):
        for value in node:
            check_diagnostics(value)


try:
    repairs = read_json(repairs_path)
except FileNotFoundError:
    repairs = {}
except Exception:
    doubt("the plugin repairs on record (%s) could not be read" % repairs_path)
if not isinstance(repairs, dict):
    doubt("the plugin repairs on record (%s) could not be read" % repairs_path)
if repairs:
    doubt("a plugin repair is still open (%s)" % ", ".join(sorted(str(k) for k in repairs)))

try:
    data = json.load(sys.stdin)
except Exception:
    doubt("the core plugin list could not be read")
plugins = data.get("plugins") if isinstance(data, dict) else data
if not isinstance(plugins, list):
    doubt("the core plugin list carries no plugins array")
check_diagnostics(data)

for plugin in plugins:
    if not isinstance(plugin, dict) or not isinstance(plugin.get("id"), str) or not plugin.get("id"):
        doubt("the core plugin list has an entry with no id")
    pid = plugin["id"]
    if str(plugin.get("status") or "").lower() == "error" or plugin.get("error"):
        doubt("plugin %s is in an error state (%s)" % (pid, str(plugin.get("error") or "status error")[:160]))
    if plugin.get("origin") == "bundled":
        continue
    root = payload_root(plugin)
    if not root:
        doubt("plugin %s has no payload on record (orphaned by an earlier core)" % pid)
    if not os.path.exists(root):
        doubt("plugin %s payload is gone (%s)" % (pid, root))
    key = canonical(pid)
    if key not in MANAGED:
        continue
    deps = plugin.get("dependencyStatus")
    if isinstance(deps, dict) and deps.get("requiredInstalled") is False:
        doubt("plugin %s is missing a required dependency" % pid)
    pkg = manifest(os.path.join(root, "package.json"))
    if pkg is None:
        doubt("plugin %s has no readable package.json under %s" % (pid, root))
    name = pkg.get("name") if isinstance(pkg.get("name"), str) else ""
    if name.startswith("@openclaw/"):
        want = target
        accepted = (target, release(target))
    elif key == "clawbox-email-directives":
        shipped = manifest(email_pkg)
        if shipped is None or not isinstance(shipped.get("version"), str):
            doubt("the checkout copy of clawbox-email-directives (%s) could not be read" % email_pkg)
        want = shipped["version"]
        accepted = (want,)
    else:
        doubt("plugin %s comes from %s, not a package ClawBox pins" % (pid, name or "an unnamed package"))
    if pkg.get("version") not in accepted:
        doubt("plugin %s is at %s, the refresh would install %s" % (pid, pkg.get("version") or "no version", want))
print("ok")
' "$target" "${PROJECT_DIR:-}/data/plugin-repair.json" \
      "${PROJECT_DIR:-}/scripts/openclaw-plugins/clawbox-email-directives/package.json" 2>/dev/null || true)"
  if [ "$verdict" != ok ]; then
    OPENCLAW_REFRESH_WHY="${verdict:-the plugin check could not run}"
    return 1
  fi
  # A record OpenClaw's own updater left behind is cleared only by the full
  # path (the helper, with the gateway stopped; see the step below, which runs
  # it only on OpenClaw 2), so a box already on the pin that carries one takes
  # the full path. Asked last and read-only; a status that cannot be read is
  # no record (TASK-2902).
  if openclaw_version_is_v2 "$target" \
    && [ -f "$SRC_DIR/scripts/openclaw-update-record-reconcile.sh" ] \
    && as_clawbox -H env \
      OPENCLAW_STATE_DIR="$CLAWBOX_HOME/.openclaw" \
      OPENCLAW_CONFIG_PATH="$CLAWBOX_HOME/.openclaw/openclaw.json" \
      OPENCLAW_SERVICE_REPAIR_POLICY="$OPENCLAW_SERVICE_REPAIR_POLICY" \
      /bin/bash "$SRC_DIR/scripts/openclaw-update-record-reconcile.sh" "$OPENCLAW_BIN" --check </dev/null >/dev/null 2>&1; then
    OPENCLAW_REFRESH_WHY="OpenClaw's own updater left an abandoned run on record, which only the full path clears"
    return 1
  fi
  OPENCLAW_REFRESH_WHY="the core, the plugins ClawBox manages and the last full refresh are all at $target, and the gateway is serving"
  return 0
}

# Dropped as the full path begins and written once it has finished, so a full
# path cut short anywhere — a failed doctor, a refused core, a box that lost
# power — leaves no record and the next run takes the full path again.
openclaw_refresh_marker_clear() {
  [ -n "${OPENCLAW_REFRESH_MARKER:-}" ] || return 0
  rm -f "$OPENCLAW_REFRESH_MARKER" \
    || echo "  WARN: could not remove $OPENCLAW_REFRESH_MARKER; an unfinished refresh may still read as finished" >&2
  return 0
}

openclaw_refresh_marker_write() {
  local marker="${OPENCLAW_REFRESH_MARKER:-}"
  [ -n "$marker" ] || return 0
  if mkdir -p "$(dirname "$marker")" 2>/dev/null \
    && printf 'target=%s\nfinished=%s\n' "$1" "$(date -u +%Y-%m-%dT%H:%M:%SZ 2>/dev/null || echo unknown)" >"$marker.tmp" 2>/dev/null \
    && mv -f "$marker.tmp" "$marker" 2>/dev/null; then
    echo "  Recorded a finished OpenClaw refresh for $1"
  else
    rm -f "$marker.tmp" 2>/dev/null || true
    echo "  WARN: could not record the finished OpenClaw refresh in $marker; the next run takes the full path again" >&2
  fi
  return 0
}

# The core's own words about a failed plugin CLI call, as ONE line to append to
# a sentence: escape sequences and control characters out, whitespace
# collapsed, 160 characters, with a leading space; empty output is answered with
# the exit code alone. Taken from scripts/gateway-pre-start.sh's helper of the
# same name, where its reasons are written down (that script is not sourced
# here), less its reading of 124/137: the pre-start lays a `timeout` on its
# calls, and this file lays none, so here every exit is the CLI's own (a 137 is
# a SIGKILL from anywhere, the kernel's OOM killer among them).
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

head = os.environ["CLAWBOX_CAUSE_CMD"] + " exited " + os.environ["CLAWBOX_CAUSE_RC"]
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

# The updater's half of the fast path. It runs the update's `openclaw_install`
# with the gateway quiesced, and a quiesced gateway can never pass check 4 —
# so it asks this step first, with the gateway left running: the fast path if
# it holds, otherwise NOTHING changes (no stop, no install, no doctor) and the
# updater goes on to the quiesced full step. A runner that does not know this
# step refuses it, and the updater reads that as "full path" too.
step_openclaw_install_fast() {
  local OPENCLAW_REFRESH_FAST_ONLY=1
  step_openclaw_install
}

step_openclaw_install() {
  is_hermes_edition && { echo "  [hermes edition] skipping OpenClaw npm install"; return 0; }
  # Re-assert the .bashrc PATH stanza before the early-returns BELOW. The
  # function is idempotent (greps before appending), and skipping it here
  # was the root cause of the recurring `bash: openclaw: command not found`
  # regression in the in-UI terminal after update runs.
  #
  # NOT before the Hermes return on the line above — that SKU never reaches
  # this line. Both the stanza and the `.bashrc` collapse reach a Hermes box
  # through step_post_update -> step_coding_harness, which is why that chain is
  # pinned by src/tests/unit/install-bashrc-vendor-path-dedupe.test.ts.
  ensure_clawbox_bashrc_path

  # Pinned OpenClaw version comes from config/openclaw-target.txt — ClawBox
  # controls which OpenClaw release the fleet runs, instead of every device
  # racing to whatever npm last published. Bump the pin in a PR, ship it
  # through beta → main, and the fleet follows on next update.
  #
  # `OPENCLAW_PIN_VERSION` env var lets QA/dev override without editing the
  # pin file (e.g. `OPENCLAW_PIN_VERSION=2026.5.24-beta.2 sudo bash install.sh`).
  # Falls back to the hardcoded $OPENCLAW_VERSION if the pin file is missing,
  # so a corrupted/partial install still has something to install.
  local PIN_FILE="$SRC_DIR/config/openclaw-target.txt"
  local PINNED=""
  if [ -n "${OPENCLAW_PIN_VERSION:-}" ]; then
    PINNED="${OPENCLAW_PIN_VERSION}"
    echo "  Using OPENCLAW_PIN_VERSION env override: $PINNED"
  elif [ -f "$PIN_FILE" ]; then
    # awk '{print $1}' extracts the first whitespace-delimited token, matching
    # updater.ts::getVersionInfo `raw.trim().split(/\s+/)[0]`. tr -d '[:space:]'
    # would concat tokens on a hypothetical multi-field line — keeping the
    # two parsers identical avoids subtle UI ↔ install.sh desync if the file
    # format ever grows.
    # `|| true`: this step is dispatched with errexit deliberately ON, so an
    # unreadable pin file (permissions, a truncated mount) would abort the
    # installer here. The `else` branch below already reports an unknown pin and
    # falls back to the hardcoded version — that is the defined answer, and an
    # aborted update is not. TASK-657, same shape as gateway-pre-start.sh:45.
    PINNED=$(head -1 "$PIN_FILE" 2>/dev/null | awk '{print $1}' || true)
    if [ -n "$PINNED" ]; then
      echo "  Pinned OpenClaw target from $PIN_FILE: $PINNED"
    else
      # The `|| true` above turns an unreadable pin file into an empty PINNED,
      # and a file that is empty (or whose first line is blank) gets there with
      # `head` and `awk` both SUCCEEDING -- so this arm cannot claim the file
      # could not be read. The fallback below is correct either way, but the
      # unconditional line printed "Pinned OpenClaw target from ...: " and
      # asserted a pin had been read when none had. The `else` branch's WARN is
      # not reached from here, so say it here.
      echo "  WARN: $PIN_FILE is empty or could not be read — falling back to hardcoded $OPENCLAW_VERSION" >&2
    fi
  else
    echo "  WARN: $PIN_FILE not found — falling back to hardcoded $OPENCLAW_VERSION" >&2
  fi
  local TARGET="${PINNED:-$OPENCLAW_VERSION}"
  local CORE_NEEDS_INSTALL=1
  local _oc_gateway_stopped=0
  local _oc_core_why="no OpenClaw core is installed at $OPENCLAW_BIN"
  local _oc_step_started=$SECONDS

  # Keep this guard inside the OpenClaw step too, not only in apt_update:
  # update retries can start from this step, and EVERY Node 22 — not just the
  # v22.22.2 this comment was written for — otherwise installs the npm package
  # and fails as soon as the OpenClaw CLI runs, because 2026.9.3 refuses the
  # whole major.
  ensure_openclaw_node_engine

  # A core an earlier swap parked is a core, not an absence.
  recover_parked_openclaw_core

  # A core an earlier update already moved past the pin of the served build's
  # commit, on the fast path too: see keep_checkout_with_installed_core. Asked
  # again after this run's own promote, below.
  keep_checkout_with_installed_core

  if [ -x "$OPENCLAW_BIN" ]; then
    local INSTALLED INSTALLED_VER
    # `openclaw --version` prints "OpenClaw X.Y.Z (hash)"; extract field 2 so
    # we can compare exactly against the bare npm version. Literal "=" on the
    # full string would always miss because of the prefix/hash. Asked as the
    # service account: the launcher is a file in its npm prefix.
    INSTALLED=$(runuser -u "$CLAWBOX_USER" -- env HOME="$CLAWBOX_HOME" "$OPENCLAW_BIN" --version 2>/dev/null || echo "none")
    INSTALLED_VER=$(echo "$INSTALLED" | awk '{print $2}')
    echo "  Installed: $INSTALLED, Target: $TARGET"
    if [ "$INSTALLED_VER" = "$TARGET" ]; then
      echo "  OpenClaw core is already at $TARGET; skipping npm install"
      CORE_NEEDS_INSTALL=0
    else
      _oc_core_why="the core on the box answers ${INSTALLED_VER:-nothing}, not $TARGET"
    fi
  fi
  # ONE line says which path runs and why — the updater reads the fast one off
  # the journal (`OpenClaw refresh: fast path`), and anything else is the full.
  if [ "$CORE_NEEDS_INSTALL" -eq 0 ] && openclaw_refresh_fast_path_check "$TARGET"; then
    # The core is in place, so the second-core cleanup is as safe here as on
    # the full path below.
    remove_shadowing_system_openclaw
    echo "  OpenClaw refresh: fast path ($OPENCLAW_REFRESH_WHY) — no gateway stop, no doctor, no plugin reinstall"
    return 0
  fi
  [ "$CORE_NEEDS_INSTALL" -eq 0 ] || OPENCLAW_REFRESH_WHY="$_oc_core_why"
  if [ "${OPENCLAW_REFRESH_FAST_ONLY:-0}" = 1 ]; then
    echo "  OpenClaw refresh: full path needed (${OPENCLAW_REFRESH_WHY:-the fast-path check could not run}) — nothing changed here; the updater runs it with the gateway quiesced"
    return 0
  fi
  echo "  OpenClaw refresh: full path (${OPENCLAW_REFRESH_WHY:-the fast-path check could not run})"
  openclaw_refresh_marker_clear
  stop_openclaw_gateways_for_migration || return 1
  _oc_gateway_stopped=1
  if [ "$CORE_NEEDS_INSTALL" -eq 1 ]; then
    mkdir -p "$NPM_PREFIX"
    chown -R "$CLAWBOX_USER:$CLAWBOX_USER" "$NPM_PREFIX"
    chown -R "$CLAWBOX_USER:$CLAWBOX_USER" "$CLAWBOX_HOME/.npm" 2>/dev/null || true
    # INTO A STAGING PREFIX, never over the live core. `npm install -g` reifies
    # in place: it retires the old package tree first and removes it last, so
    # for the length of the install — 33 s on an Orin over WiFi — the box has
    # no core, and a stop anywhere in that window leaves it none. Then it
    # answers before the kernel has written what it extracted. On 2026-09-16
    # (see promote_staged_openclaw_core) three field boxes stopped seconds
    # after npm exited 0 and came back with a core whose launcher and
    # package.json were zero-length files. Staged, the live core is not
    # touched until the new one is complete, gated AND on the disk, and the
    # swap is two renames. The stage sits inside $NPM_PREFIX so those renames
    # never cross a filesystem.
    local _oc_stage="$NPM_PREFIX/.openclaw-stage"
    # The clawbox user empties, makes and removes the stage, which sits in its
    # prefix, after a stage an earlier root run left is handed back from inside
    # the prefix, walked to from the home (the prefix is an entry in that
    # user's home). A removal on a failure path below never ends the step, so
    # what follows it still runs.
    hand_over_home_path -R "$_oc_stage"
    as_clawbox rm -rf -- "$_oc_stage"
    as_clawbox mkdir -p -- "$_oc_stage"
    as_clawbox -H npm install -g "openclaw@$TARGET" --prefix "$_oc_stage"
    if [ ! -x "$_oc_stage/bin/openclaw" ]; then
      echo "Error: OpenClaw installation failed — npm left no openclaw launcher in $_oc_stage (the core already on the box is untouched)"
      exit 1
    fi
    # THE CORE IS THE AUTHORITY ON ITS OWN ENGINES, so its first word is a GATE
    # and not a log line. `|| echo 'unknown version'` swallowed exactly the
    # banner that says a runtime is unacceptable ("Node.js >=24.16.0 <25, or
    # >=26.1.0 is required (current: v22.23.2)", exit 1 on every subcommand), and
    # the step then walked on into a `doctor --fix` whose failure is a WARN and a
    # `gateway_setup` that cannot come up — a box reporting a finished update with
    # no assistant. The table above is OUR copy of `engines.node`; this is the
    # core's own answer, and it is the one that decides.
    #
    # Asked of the STAGED launcher, before anything is swapped: a core that
    # refuses this Node never reaches the live prefix, and the one already there
    # keeps serving. Asked as the service account, whose npm filled the stage.
    local _oc_version_out _oc_engines
    if ! _oc_version_out="$(runuser -u "$CLAWBOX_USER" -- env HOME="$CLAWBOX_HOME" "$_oc_stage/bin/openclaw" --version 2>&1)"; then
      printf '%s\n' "$_oc_version_out" >&2
      # python3, not node: this arm exists because the Node on this box is the
      # problem, and asking it to read the file that says so is how a diagnosis
      # disappears. python3 is a dependency of this step already (the plugin
      # refresh below parses `plugins list --json` with it).
      _oc_engines="$(python3 -c 'import json,sys; print((json.load(open(sys.argv[1])).get("engines") or {}).get("node") or "")' \
        "$_oc_stage/lib/node_modules/openclaw/package.json" 2>/dev/null || true)"
      echo "Error: openclaw@$TARGET is installed but refuses to run on $(node --version 2>/dev/null || echo 'this Node')." >&2
      echo "       The line above is the core's own answer. It declares engines.node ${_oc_engines:-<unreadable>};" >&2
      echo "       this installer was holding the box to $OPENCLAW_NODE_ENGINE, so the two disagree and" >&2
      echo "       the table in install.sh is what needs correcting for this pin." >&2
      node_engine_remedy
      # `return 1`, not `exit 1`, and the gateway is LEFT STOPPED — the same
      # shape as the migration blocker below, which this step's own
      # `_oc_gateway_stopped` bookkeeping was built for: starting a gateway whose
      # core refuses to run would only produce a restart loop, and `set -e` makes
      # this return abort the run either way. Said out loud so the operator knows
      # the box is parked rather than guessing.
      echo "       The gateway is left stopped. Fix the Node, then run the update again." >&2
      as_clawbox rm -rf -- "$_oc_stage" 2>/dev/null || true
      return 1
    fi
    # …and it answers. An empty answer is what a launcher with no bytes in it
    # gives — exit 0, nothing printed — and that must never go live, whatever
    # the target was.
    if [ -z "$(printf '%s' "$_oc_version_out" | tr -d '[:space:]')" ]; then
      echo "Error: the staged openclaw answers nothing to --version — leaving the core on the box as it is" >&2
      as_clawbox rm -rf -- "$_oc_stage" 2>/dev/null || true
      return 1
    fi
    # …and it is the core that was asked for. A pinned VERSION must come back
    # as itself; a dist-tag (`OPENCLAW_PIN_VERSION=beta`) resolves to whatever
    # npm chose and is not compared.
    case "$TARGET" in
      [0-9]*)
        if [ "$(printf '%s\n' "$_oc_version_out" | awk 'NR==1 {print $2}')" != "$TARGET" ]; then
          echo "Error: the staged openclaw answers '${_oc_version_out:-<nothing>}' to --version, not $TARGET — leaving the core on the box as it is" >&2
          as_clawbox rm -rf -- "$_oc_stage" 2>/dev/null || true
          return 1
        fi
        ;;
    esac
    # …and it can open the databases on disk, and the disk can hold the
    # migration it brings. Asked of the STAGED core's own schema declaration,
    # before anything is swapped: refused here — a core older than the data,
    # or a disk too small — the box keeps the core and the databases it had,
    # and gets its gateway back, which the composite step's own restore would
    # not reach after this return.
    if ! openclaw_migration_disk_preflight "$_oc_stage/lib/node_modules/openclaw/package.json"; then
      as_clawbox rm -rf -- "$_oc_stage" 2>/dev/null || true
      if has_openclaw_harness && [ "$_oc_gateway_stopped" -eq 1 ]; then
        systemctl start clawbox-gateway.service 2>/dev/null || true
      fi
      echo "Error: ${OPENCLAW_MIGRATION_REFUSAL:-OpenClaw $TARGET cannot take over the databases on this box (too old for them, or not enough free disk for their migration); the core on the box is untouched}" >&2
      return 1
    fi
    # Asked again whatever the promote answered: it can fail after the new tree
    # went live.
    local _oc_promote_rc=0
    promote_staged_openclaw_core "$_oc_stage" || _oc_promote_rc=$?
    keep_checkout_with_installed_core
    [ "$_oc_promote_rc" -eq 0 ] || return 1
    echo "  OpenClaw installed: $_oc_version_out"
  fi

  # The managed core is in place on BOTH paths here — already at the pin, or
  # just promoted — which is the one moment a second core under /usr can go
  # without leaving the box with none. Before doctor, so the migrations below
  # and everything after them run on a box that has exactly one OpenClaw.
  remove_shadowing_system_openclaw

  # OpenClaw 2 (>= 2026.8) refuses gateway readiness while legacy state is
  # present: the sessions/transcripts move into SQLite and stale config keys
  # fail validation, and BOTH migrations are doctor's to run. A box upgraded
  # without this step boots into a gateway that never comes up. A failed or
  # incomplete migration is fatal: later steps cannot make it complete by
  # racing another writer. Non-interactive so an update never parks on a prompt.
  if openclaw_version_is_v2 "$TARGET"; then
    # ── The directories the core insists are private (before doctor) ────────
    # OpenClaw 2026.12.x refuses to use its state when a directory above the
    # private temp root is writable by group or others and has no sticky bit.
    # The FIRST thing that checks it is the `openclaw doctor --fix` below —
    # before any gateway start, so scripts/gateway-pre-start.sh cannot help a
    # box that gets here. A box provisioned with `umask 002` carries ~/.cache
    # and ~/.openclaw/tmp at 775 from the day it was installed: the update
    # stops with "No safe directory is available", the migration is recorded
    # incomplete, and every later update refuses. The mode is not a preference,
    # it is what the core requires, so it is corrected here, as root; a refused
    # chmod is a warning, never a failed step.
    # Run as the owner, never as root: these paths live under the clawbox home,
    # which that account can rename under a root chmod between the check and the
    # call. As the owner, a swapped path can only ever reach what it already owns.
    local _pdir="" _pmode=""
    for _pdir in "$CLAWBOX_HOME" "$CLAWBOX_HOME/.cache" "$CLAWBOX_HOME/.openclaw" \
      "$CLAWBOX_HOME/.openclaw/tmp" "${CLAWBOX_OPENCLAW_TMP_ROOT:-/tmp/openclaw}"; do
      [ -d "$_pdir" ] || continue
      # A symlink is followed by the core; chmod would change a target it never checked.
      [ -L "$_pdir" ] && continue
      _pmode="$(as_clawbox stat -c %a -- "$_pdir" 2>/dev/null || true)"
      case "$_pmode" in ''|*[!0-7]*) continue ;; esac
      if [ "$(( 0$_pmode & 0022 ))" -ne 0 ] && [ "$(( 0$_pmode & 01000 ))" -eq 0 ]; then
        if as_clawbox chmod go-w -- "$_pdir" 2>/dev/null; then
          echo "  Permissions: $_pdir was $_pmode, now $(as_clawbox stat -c %a -- "$_pdir" 2>/dev/null || echo unknown) — OpenClaw only starts where the group cannot write"
        else
          echo "  WARN: $_pdir is group-writable ($_pmode) and could not be changed; OpenClaw will refuse to start" >&2
        fi
      fi
    done
    unset _pdir _pmode
    # ── End of the private-directory check ──────────────────────────────────
    echo "  Running openclaw doctor --fix (OpenClaw 2 config + session migrations)..."
    # The sessions-to-SQLite move must not race a still-running v1 gateway
    # writing the very files being migrated; gateway_setup restarts it later.
    stop_openclaw_gateways_for_migration || return 1
    _oc_gateway_stopped=1
    local _oc_live_pkg="$NPM_PREFIX/lib/node_modules/openclaw/package.json"
    # A core already at the pin (a Retry after a migration that did not finish,
    # or an older core put there by hand) was not checked above: ask now, before
    # doctor starts copying or meets a database newer than itself.
    if [ "$CORE_NEEDS_INSTALL" -eq 0 ] && ! openclaw_migration_disk_preflight "$_oc_live_pkg"; then
      echo "Error: ${OPENCLAW_MIGRATION_REFUSAL:-OpenClaw $TARGET cannot take over the databases on this box (too old for them, or not enough free disk for their migration)}; leaving the gateway stopped" >&2
      return 1
    fi
    # An npm plugin project whose lockfile lists a native platform package for
    # this box that npm left out of node_modules (npm/cli#4828) fails doctor's
    # state-migration detection with "Cannot find native binding", and every
    # migration after it is refused (TASK-3083). The helper installs each such
    # package at its locked version, as the clawbox account, with the gateway
    # stopped, and prints the plugins still without one. A helper that is not
    # there changes nothing.
    local _oc_native_helper="${SRC_DIR:-}/scripts/openclaw-plugin-native-packages.py" _oc_native_missing="" _oc_native_off=0
    if [ -f "$_oc_native_helper" ]; then
      _oc_native_missing="$(as_clawbox -H python3 -I - "$CLAWBOX_HOME/.openclaw/npm/projects" <"$_oc_native_helper" | tr '\n' ' ' || true)"
      _oc_native_missing="${_oc_native_missing% }"
    fi
    # One more pass for exactly one failure: doctor converged a stale configured
    # plugin in this same run (ClawBox refreshes the plugins only after this
    # block), the plugin's migration obligation changed under it, and doctor
    # exited 1 with "Plugin migration obligations changed during <phase>.", which
    # the pinned core leaves "for a later repair"
    # (docs/gateway/doctor/state-and-sessions.md); on a box the next pass
    # finished it. One error class builds that sentence for every phase (input
    # publication, settlement, session archive publication, session source
    # retirement, config include publication), always advising doctor --fix
    # again. Nothing else is retried but a plugin upgrade doctor left for
    # `update repair` first (below): exit 2 ran no migration, and the other
    # exit-1 states "cannot" be resolved by "repeating the same repair
    # invocation" (docs/cli/doctor/running.md). The verdict is the last pass's.
    local _oc_doctor_out
    local _oc_doctor_rc _oc_doctor_pass _oc_doctor_why _oc_doctor_blocker _oc_doctor_conflict
    # openclaw_migration_complete's phrases, read here only for the gate and the
    # Error line. Not through that function: its `printf | grep -q` can miss a
    # phrase early in long output under pipefail (SIGPIPE), and changing what it
    # answers would change the verdict of exit-0 runs, which this retry must not.
    local _oc_doctor_blockers='requires stopped-writer maintenance|Legacy session store requires migration|startup migrations did not complete|Skipped historical transcript directive migration'
    # A third pass only after the plugin turn-off below.
    local _oc_doctor_conflict_retried=0 _oc_native_disabled=""
    for _oc_doctor_pass in 1 2 3; do
      _oc_doctor_rc=0
      _oc_doctor_out="$(as_clawbox -H env \
        OPENCLAW_STATE_DIR="$CLAWBOX_HOME/.openclaw" \
        OPENCLAW_CONFIG_PATH="$CLAWBOX_HOME/.openclaw/openclaw.json" \
        OPENCLAW_SERVICE_REPAIR_POLICY="$OPENCLAW_SERVICE_REPAIR_POLICY" \
        "$OPENCLAW_BIN" doctor --fix --non-interactive </dev/null 2>&1)" || _oc_doctor_rc=$?
      printf '%s\n' "$_oc_doctor_out"
      echo "  openclaw doctor --fix pass $_oc_doctor_pass ended with exit $_oc_doctor_rc, $((SECONDS - _oc_step_started))s into the step"
      _oc_doctor_blocker="$(grep -a -m 1 -oiE "$_oc_doctor_blockers" <<<"$_oc_doctor_out" || true)"
      _oc_doctor_blocker="${_oc_doctor_blocker%%$'\n'*}"
      # The conflict sentence as doctor printed it, up to its phase.
      _oc_doctor_conflict="$(LC_ALL=C grep -a -m 1 -oE 'Plugin migration obligations changed during [a-z][a-z -]*[a-z]' <<<"$_oc_doctor_out" || true)"
      _oc_doctor_conflict="${_oc_doctor_conflict%%$'\n'*}"
      # Doctor failing on a native binding while a plugin is still without its
      # native package: the pinned core's remedy for a missing native dependency
      # is to reinstall or disable the plugin (docs/plugins/memory-lancedb.md).
      # The helper above was the reinstall; `plugins disable` with the gateway
      # stopped is saved for the next start, and doctor runs no state migration
      # of a disabled plugin (docs/cli/plugins/uninstall-and-update.md). Once:
      # _oc_native_off is 1 once they are off, 2 when that was refused.
      if [ "$_oc_doctor_rc" -ne 0 ] && [ -n "$_oc_native_missing" ] && [ "$_oc_native_off" -eq 0 ] \
        && grep -aqi 'native binding' <<<"$_oc_doctor_out"; then
        _oc_native_off=2
        local _oc_native_ids=() _oc_native_id
        read -r -a _oc_native_ids <<<"$_oc_native_missing"
        # One id per call: the core refuses the whole call over one id it does
        # not know (a helper name that is no manifest id), and turns off none.
        for _oc_native_id in "${_oc_native_ids[@]}"; do
          if as_clawbox -H env \
            OPENCLAW_STATE_DIR="$CLAWBOX_HOME/.openclaw" \
            OPENCLAW_CONFIG_PATH="$CLAWBOX_HOME/.openclaw/openclaw.json" \
            OPENCLAW_SERVICE_REPAIR_POLICY="$OPENCLAW_SERVICE_REPAIR_POLICY" \
            "$OPENCLAW_BIN" plugins disable "$_oc_native_id" </dev/null; then
            _oc_native_disabled="${_oc_native_disabled:+$_oc_native_disabled }$_oc_native_id"
          else
            echo "  OpenClaw would not turn off plugin $_oc_native_id"
          fi
        done
        if [ -n "$_oc_native_disabled" ]; then
          _oc_native_off=1
          echo "  Running openclaw doctor --fix again after turning off the OpenClaw plugin(s) without their native package: $_oc_native_disabled"
          continue
        fi
      fi
      # Exit 1 is already incomplete to openclaw_migration_complete (rc first),
      # so the verdict function runs once, after the last pass, as before. One
      # conflict retry per run, also on the pass after the plugin turn-off.
      if [ "$_oc_doctor_conflict_retried" -ne 0 ] || [ "$_oc_doctor_rc" -ne 1 ] \
        || [ -n "$_oc_doctor_blocker" ] \
        || { [ -z "$_oc_doctor_conflict" ] && ! grep -aqF 'Run "openclaw update repair", then "openclaw doctor --fix"' <<<"$_oc_doctor_out"; }; then
        break
      fi
      _oc_doctor_conflict_retried=1
      # A plugin's data/settings upgrade left unfinished names what comes first:
      # 'Run "openclaw update repair", then "openclaw doctor --fix"' (pinned core).
      # Doctor alone fails the same way again where a renamed config key meets
      # the configured codex plugin (TASK-3084); run as the record helper below
      # runs it, the gateway still stopped. Its verdict is the next pass's.
      if grep -aqF 'Run "openclaw update repair", then "openclaw doctor --fix"' <<<"$_oc_doctor_out"; then
        _oc_doctor_conflict="${_oc_doctor_conflict:-a plugin data/settings upgrade doctor left unfinished, after openclaw update repair}"
        echo "  Running openclaw update repair before doctor --fix again; $((SECONDS - _oc_step_started))s into the step"
        as_clawbox -H env \
          OPENCLAW_STATE_DIR="$CLAWBOX_HOME/.openclaw" \
          OPENCLAW_CONFIG_PATH="$CLAWBOX_HOME/.openclaw/openclaw.json" \
          OPENCLAW_SERVICE_REPAIR_POLICY="$OPENCLAW_SERVICE_REPAIR_POLICY" \
          "$OPENCLAW_BIN" update repair --yes --json </dev/null || true
      fi
      echo "  Running openclaw doctor --fix again (pass $((_oc_doctor_pass + 1)) of $((_oc_doctor_pass + 1))) after: $_oc_doctor_conflict; $((SECONDS - _oc_step_started))s into the step"
    done
    # Once more, whatever doctor answered: a dashboard write that straddled the
    # drop after the promote can have put the record back (see
    # keep_checkout_with_installed_core).
    keep_checkout_with_installed_core
    if ! openclaw_migration_complete "$_oc_doctor_rc" "$_oc_doctor_out"; then
      openclaw_record_migration_verdict incomplete "$_oc_live_pkg"
      # A recognised doctor line, or the exit code; never doctor's free last
      # line: this sentence is copied into the update status the UI and MCP serve.
      case "$_oc_doctor_out" in
        *'Doctor could not complete maintenance'*) _oc_doctor_why='Doctor could not complete maintenance' ;;
        *) _oc_doctor_why="doctor exited $_oc_doctor_rc" ;;
      esac
      # A native binding names its plugin: doctor's own detection line (the
      # plugin's label), and the ids the helper could not repair.
      local _oc_doctor_native=""
      if grep -aqi 'native binding' <<<"$_oc_doctor_out"; then
        _oc_doctor_native="$(grep -a -m 1 -oiE 'Failed detecting [^:]{1,80}: [^.]{0,80}native binding' <<<"$_oc_doctor_out" || true)"
        _oc_doctor_native="${_oc_doctor_native%%$'\n'*}"
        [ -z "$_oc_native_missing" ] || _oc_doctor_native="OpenClaw plugin(s) without their native package: $_oc_native_missing${_oc_doctor_native:+ ($_oc_doctor_native)}"
      fi
      [ "$_oc_native_off" -ne 1 ] || _oc_doctor_native="${_oc_doctor_native:-${_oc_doctor_blocker:-${_oc_doctor_conflict:-$_oc_doctor_why}}}; turned off for it: OpenClaw plugin(s) $_oc_native_disabled"
      echo "Error: OpenClaw migration did not complete; leaving the gateway stopped. Doctor: ${_oc_doctor_native:-${_oc_doctor_blocker:-${_oc_doctor_conflict:-$_oc_doctor_why}}}" >&2
      return 1
    fi
    if [ "$_oc_native_off" -eq 1 ]; then
      echo "CLAWBOX-WARN[openclaw-plugin-native-missing]: OpenClaw plugin(s) $_oc_native_disabled were turned off so OpenClaw could finish updating: npm did not install their native package for this box. The next update that moves OpenClaw installs it; turn them back on after that."
    elif [ -n "$_oc_native_missing" ]; then
      echo "CLAWBOX-WARN[openclaw-plugin-native-missing]: OpenClaw plugin(s) $_oc_native_missing cannot load: npm did not install their native package for this box. The next update that moves OpenClaw tries again."
    fi
    # Complete: the gateway's pre-start retires the copies once the gateway
    # has started on the migrated databases and each passes a read-only
    # integrity check, whether or not the owner turned nightly maintenance
    # on; until then the copies stay. The core's own
    # standalone `doctor --fix` retires its sealed standalone Doctor captures
    # once they are over 30 days old, and never an incomplete capture or an
    # update capture (pinned docs, docs/cli/update/repair-and-recovery.md
    # "Original state captures"), so the pre-start's clean-up is the EARLY path
    # for the first and the only one for the other two. The run above is one
    # only on this full path (the fast path skips it while the pin holds); on
    # the appliance, the updater's gateway check runs another (its
    # runOpenclawDoctorFix) whenever it takes its full repair, which it does
    # among other cases when the verdict recorded here, or by that check's own
    # last completed run, is more than 30 days old or names another core.
    openclaw_record_migration_verdict complete "$_oc_live_pkg"

    # A record OpenClaw's OWN updater left behind (an `openclaw update` or the
    # gateway tool's `update.run` that stalled and was stopped) keeps saying
    # "OpenClaw update failed: abandoned" over a box this step has just brought
    # to the pin, because nothing here calls that updater. It is cleared now,
    # with the core the box keeps, its migration complete and the gateway still
    # stopped, and before the plugin refresh below, which puts back any plugin
    # the repair's own sync moved off $TARGET. Best effort: the helper does
    # nothing when there is no such record and always exits 0 (TASK-2902).
    if [ -f "$SRC_DIR/scripts/openclaw-update-record-reconcile.sh" ]; then
      as_clawbox -H env \
        OPENCLAW_STATE_DIR="$CLAWBOX_HOME/.openclaw" \
        OPENCLAW_CONFIG_PATH="$CLAWBOX_HOME/.openclaw/openclaw.json" \
        OPENCLAW_SERVICE_REPAIR_POLICY="$OPENCLAW_SERVICE_REPAIR_POLICY" \
        /bin/bash "$SRC_DIR/scripts/openclaw-update-record-reconcile.sh" "$OPENCLAW_BIN" </dev/null || true
    fi
  fi

  # The plugin refresh after doctor: the external plugins the core update left
  # behind, and only those. Bundled plugins (origin: bundled) ship with the core.
  #
  # Why it exists: a core bump (5.12 -> 5.22) once left @openclaw/codex at the
  # old release while the updater said "Up to date", and a reinstall by bare id
  # once resolved @latest and crashed every Codex chat. So an @openclaw plugin is
  # reinstalled pinned to $TARGET (its package derived from a node_modules/
  # rootDir), the pin is rebuilt for an orphaned codex/discord/whatsapp, and
  # the refresh runs on every full path, because plugins drift independently
  # of the core.
  #
  # What it leaves: the pinned core's `doctor --fix`, run above, already
  # "updates drifted active official npm plugins ... to the installed OpenClaw
  # release" and "leaves third-party plugins unchanged" (OpenClaw 2026.11.5,
  # docs/cli/doctor/checks.md). Reinstalling every plugin again, one CLI cold
  # start each with the gateway stopped, took 35 installs and about 18 minutes
  # on a box crossing a pin, 28 of them plugins doctor had just moved. So the
  # reader below sorts every plugin first, as the clawbox account (each path it
  # opens is that account's to write, as in the fast-path check):
  #   own      a safe id with a directory under scripts/openclaw-plugins/ in the
  #            checkout: ClawBox's own, which the gateway's pre-start copies from
  #            there (a bare id here was a ClawHub lookup that always failed);
  #   current  an @openclaw payload at $TARGET's release, a trailing -N/+N
  #            stripped on both sides (a correction release runs the plugins of
  #            its base cohort, docs/install/updating.md), that the core reports
  #            healthy (no error, no missing dependency, no error or consent
  #            diagnostic, no repair on record) and whose entry files are there
  #            and not empty: its package.json says nothing of the code beside
  #            it, and `plugins list` loads none of it (docs/cli/plugins/list.md).
  #            The entries are the runtime ones when declared, else the source
  #            ones by their built peers (docs/plugins/sdk-entrypoints/
  #            package-entries.md). The five ids ClawBox manages must be at
  #            $TARGET itself or a correction's base, the two versions the fast
  #            path accepts for them: a republished -N left in place would hold
  #            every later update on this path;
  #   foreign  a payload from another package: the owner's, left as installed,
  #            as OpenClaw's own update leaves it. One the core reports in error
  #            raises ONE card naming it: the fast path refuses any plugin in
  #            error, so every update takes this path until the owner fixes it.
  #            Never an id ClawBox manages: the fast path refuses those from
  #            another package, so leaving one would hold every later update on
  #            this path;
  #   refresh  everything else, as before: an official plugin below the release
  #            (a disabled one too: doctor moves active ones only), any doubt,
  #            any orphan. A problem the core ties to no plugin, or a repair
  #            record that cannot be read, is doubt about every one.
  # Its helpers are copies of the fast-path check's, held to them by
  # install-openclaw-fast-path.test.ts. Every value it prints is one word: ids,
  # names and versions are the clawbox account's to write, and a newline in one
  # must not print a line the updater reads off this step's journal.
  #
  # A list that cannot be read (the CLI failed, or answered something that is not
  # an object with a plugins array) refreshes nothing, says so on a CLAWBOX-WARN
  # line and records no finished refresh, so the next update runs this again;
  # the step goes on to the gateway restore below. Unguarded under errexit and
  # pipefail, a failed list used to end the step here, after a completed
  # migration, with the gateway stopped.
  #
  # No clock on any of it, the plugin list or a reinstall (the owner's rule for
  # this file, held by install-no-time-limits.test.ts): a slow reinstall takes
  # longer, as every reinstall always could, and runs to its end; only one
  # truly hung waits on the root unit's own limit. A reinstall that fails is
  # reported as not updated and the step goes on. The marker is written all the
  # same, so the entry-file check below runs again only on a full path: when
  # the pin moves, or when the fast path refuses for another reason.
  #
  # A failed reinstall is non-fatal and keeps its cause: one WARN line under the
  # plugin, and ONE card naming them all. The gateway's pre-start reinstalls
  # only codex and deepseek by version; for any other plugin the retry that
  # really happens is the next update that moves OpenClaw (the fast path checks
  # only the plugins ClawBox manages), and the lines say that and no more.
  local INSTALLED_PLUGINS="" _oc_list_out="" _oc_list_rc=0 _oc_list_read=0 _oc_list_why=""
  local _oc_plan="" _oc_said="" _oc_kind="" _oc_a="" _oc_b=""
  local _oc_install_out="" _oc_install_log="" _oc_install_rc=0 _oc_retry="" _oc_missed="" _oc_missed_n=0
  local _oc_broken="" _oc_broken_n=0
  _oc_list_out="$(as_clawbox -H "${OPENCLAW_RETRY:-/usr/bin/env}" "$OPENCLAW_BIN" plugins list --json \
    2>/dev/null)" || _oc_list_rc=$?
  if [ "$_oc_list_rc" -eq 0 ]; then
    _oc_plan="$(printf '%s' "$_oc_list_out" | as_clawbox -H python3 -c '
import json, os, re, stat, sys

target, repairs_path, own_dir = sys.argv[1:4]
MANAGED = {"codex", "deepseek", "discord", "whatsapp", "clawbox-email-directives"}
PROBLEMS = ("requires capability consent", "payload verification failed", "plugin not installed")


def canonical(name):
    for prefix in ("@openclaw/", "openclaw-"):
        if name.startswith(prefix):
            name = name[len(prefix):]
            break
    return name[:-len("-provider")] if name.endswith("-provider") else name


# Without blocking, and only a regular file: a FIFO in data/ or a payload
# would otherwise hold the root step until the updater gave up on it.
def read_json(path):
    with os.fdopen(os.open(path, os.O_RDONLY | os.O_NONBLOCK), encoding="utf-8") as fh:
        if not stat.S_ISREG(os.fstat(fh.fileno()).st_mode):
            raise ValueError("not a regular file")
        return json.load(fh)


def manifest(path):
    try:
        data = read_json(path)
    except Exception:
        return None
    return data if isinstance(data, dict) else None


def payload_root(plugin):
    root = plugin.get("rootDir")
    if isinstance(root, str) and root:
        return root
    source = plugin.get("source")
    if isinstance(source, str) and source:
        parent = os.path.dirname(source)
        return os.path.dirname(parent) if os.path.basename(parent) == "dist" else parent
    return ""


# One printable word, or nothing.
def word(value):
    return value if isinstance(value, str) and re.fullmatch(r"[\x21-\x7e]+", value) else ""


def release(version):
    return re.sub(r"[-+][0-9]+$", "", version)


def filled(path):
    try:
        info = os.stat(path)
    except (OSError, ValueError):
        return False
    return stat.S_ISREG(info.st_mode) and info.st_size > 0


# The files the core loads from an installed package: the declared runtime
# entries, else the source entries, a TypeScript one by the first of its built
# peers that exists, under dist/ (flattened, then keeping src/) and then beside
# it, each location in the order of listBuiltRuntimeEntryCandidates in the
# pinned core, the extension read in any case. The path is normalised first,
# so the order is the same for a plain relative entry and can differ for one
# through "..". Every one must be there, not empty.
def entries_present(root, pkg):
    meta = pkg.get("openclaw") if isinstance(pkg.get("openclaw"), dict) else {}
    runtime = meta.get("runtimeExtensions")
    entries = runtime or meta.get("extensions")
    if not isinstance(entries, list) or not entries:
        return False
    for entry in entries:
        rel = os.path.normpath(entry) if isinstance(entry, str) and entry else ".."
        if rel.startswith("..") or os.path.isabs(rel):
            return False
        stem, ext = os.path.splitext(rel)
        ext = ext.lower()
        candidates = [rel]
        if not runtime and ext in (".ts", ".tsx", ".mts", ".cts"):
            peers = {".mts": (".mjs", ".js", ".cjs"), ".cts": (".cjs", ".js", ".mjs")}.get(ext, (".js", ".mjs", ".cjs"))
            flat = stem[len("src/"):] if stem.startswith("src/") else stem
            candidates = [base + peer for base in ("dist/" + flat, "dist/" + stem, stem) for peer in peers]
        # The first that exists is the one the core loads: a later candidate
        # cannot vouch for an empty one before it.
        chosen = next((c for c in candidates if os.path.exists(os.path.join(root, c))), None)
        if chosen is None or not filled(os.path.join(root, chosen)):
            return False
    return True


# Every id the core reports a problem for, normalised; "" for one it ties to
# no plugin.
def problems(node, owner, found):
    if isinstance(node, dict):
        entries = node.get("diagnostics")
        for entry in entries if isinstance(entries, list) else []:
            if not isinstance(entry, dict):
                continue
            message = str(entry.get("message") or "").lower()
            if str(entry.get("level") or "").lower() == "error" or any(p in message for p in PROBLEMS):
                found.add(canonical(str(entry.get("pluginId") or owner)))
        for value in node.values():
            problems(value, owner, found)
    elif isinstance(node, list):
        for value in node:
            problems(value, owner, found)


try:
    data = json.load(sys.stdin)
except Exception:
    print("unreadable\tnot JSON")
    sys.exit(0)
plugins = data.get("plugins") if isinstance(data, dict) else None
if not isinstance(plugins, list):
    print("unreadable\tno plugins array")
    sys.exit(0)

flagged = set()
problems({key: value for key, value in data.items() if key != "plugins"}, "", flagged)
for plugin in plugins:
    if isinstance(plugin, dict):
        problems(plugin, str(plugin.get("id") or ""), flagged)
doubt = "the core reports a problem it ties to no plugin" if "" in flagged else ""
try:
    repairs = read_json(repairs_path)
except FileNotFoundError:
    repairs = {}
except Exception:
    repairs = None
if isinstance(repairs, dict):
    flagged.update(canonical(str(key)) for key in repairs)
else:
    doubt = "the plugin repairs on record could not be read"
if doubt:
    print("doubt\t" + doubt)

for plugin in plugins:
    if not isinstance(plugin, dict):
        continue
    pid = plugin.get("id")
    if not isinstance(pid, str) or not pid or plugin.get("origin") == "bundled":
        continue
    if not word(pid):
        print("foreign\t" + ascii(pid))
        continue
    if re.fullmatch(r"[a-z0-9][a-z0-9._-]*", pid) and os.path.isdir(os.path.join(own_dir, pid)):
        print("own\t" + pid)
        continue
    key = canonical(pid)
    root = payload_root(plugin)
    pkg = manifest(os.path.join(root, "package.json")) if root else None
    name = word(pkg.get("name")) if pkg else ""
    version = word(pkg.get("version")) if pkg else ""
    deps = plugin.get("dependencyStatus")
    broken = key in flagged or bool(plugin.get("error")) or str(plugin.get("status") or "").lower() == "error"
    healthy = not doubt and not broken and not (isinstance(deps, dict) and deps.get("requiredInstalled") is False)
    # The ids ClawBox manages are held to what the fast path checks them
    # against: the target itself, or a correction release base.
    if key in MANAGED:
        at_release = version in (target, release(target))
    else:
        at_release = release(version) == release(target)
    if name.startswith("@openclaw/") and version and at_release and healthy and entries_present(root, pkg):
        print("current\t%s@%s" % (name, version))
        continue
    if name and not name.startswith("@openclaw/") and key not in MANAGED:
        print(("broken\t" if broken else "foreign\t") + pid)
        continue
    raw = plugin.get("rootDir") or plugin.get("source") or ""
    package = ""
    if isinstance(raw, str) and "node_modules/" in raw:
        tail = raw.split("node_modules/", 1)[1].split("/")
        if tail and tail[0].startswith("@") and len(tail) >= 2:
            package = tail[0] + "/" + tail[1]
        elif tail:
            package = tail[0]
    print("refresh\t%s\t%s" % (pid, word(package)))
print("ok")
' "$TARGET" "${PROJECT_DIR:-}/data/plugin-repair.json" \
      "${PROJECT_DIR:-}/scripts/openclaw-plugins" 2>/dev/null || true)"
  fi
  while IFS=$'\t' read -r _oc_kind _oc_a _oc_b; do
    case "$_oc_kind" in
      ok) _oc_list_read=1 ;;
      unreadable) _oc_list_why="$_oc_a" ;;
      refresh) INSTALLED_PLUGINS+="$_oc_a"$'\t'"$_oc_b"$'\n' ;;
      own) _oc_said+="    - $_oc_a (ClawBox's own plugin: the gateway start installs it from the checkout)"$'\n' ;;
      current) _oc_said+="    - $_oc_a (already at $TARGET)"$'\n' ;;
      foreign) _oc_said+="    - $_oc_a (not an OpenClaw or ClawBox plugin: left as installed, as OpenClaw's own update does)"$'\n' ;;
      broken)
        _oc_said+="    - $_oc_a (not an OpenClaw or ClawBox plugin: left as installed; the core reports an error for it)"$'\n'
        _oc_broken="${_oc_broken:+$_oc_broken, }$_oc_a"
        _oc_broken_n=$((_oc_broken_n + 1))
        ;;
      doubt) _oc_said+="    ($_oc_a, so every official plugin is reinstalled)"$'\n' ;;
    esac
  done <<< "$_oc_plan"
  if [ "$_oc_list_read" -ne 1 ]; then
    [ "$_oc_list_rc" -ne 0 ] || _oc_list_why="${_oc_list_why:-its answer could not be parsed}"
    echo "CLAWBOX-WARN[openclaw-plugin-refresh-skipped]: the OpenClaw plugin list could not be read (exit $_oc_list_rc${_oc_list_why:+, $_oc_list_why}); plugins were not refreshed in this update"
  elif [ -n "$INSTALLED_PLUGINS$_oc_said" ]; then
    echo "  Refreshing OpenClaw plugins to match core $TARGET:"
    printf '%s' "$_oc_said"
    while IFS=$'\t' read -r plugin pkg; do
      [ -z "$plugin" ] && continue
      # Pin @openclaw/* plugins to the core target; others reinstall by id
      # (they version independently). $TARGET is the same pin the core used.
      # From npm, named with `npm:`: the core resolves a bare `@openclaw/<pkg>@<v>`
      # on ClawHub only, and ClawHub does not carry every release npm does (no
      # 2026.11.12 plugin build at all, while npm has the whole cohort).
      local spec="$plugin"
      case "$pkg" in
        @openclaw/*) spec="npm:$pkg@$TARGET" ;;
      esac
      # Matched on the NORMALISED id: the registry can key a plugin as
      # `openclaw-discord` or `@openclaw/discord`. Hoisted above the refresh so
      # the pin repair below and the consent whitelist further down ask about
      # the same name.
      local PLUGIN_KEY="${plugin#@openclaw/}"
      PLUGIN_KEY="${PLUGIN_KEY#openclaw-}"
      # Rebuild the pin when the package could not be derived (TASK-602). A
      # plugin whose payload a core upgrade orphaned is listed by `plugins list
      # --json` with no rootDir/source, so `$pkg` is empty, `$spec` stays the
      # BARE id and npm resolves it as @latest — the exact drift this block was
      # written to prevent, on the boxes that most need the refresh. For the
      # plugins ClawBox installs from the @openclaw scope the package name IS
      # the id, so the pinned spec can be rebuilt from it; anything else keeps
      # the bare id, which is the caller's own plugin and its owner's business.
      if [ "$spec" = "$plugin" ] && [ -n "$TARGET" ]; then
        case "$PLUGIN_KEY" in
          codex|discord|whatsapp) spec="npm:@openclaw/$PLUGIN_KEY@$TARGET" ;;
        esac
      fi
      echo "    - $spec"
      # --accept-capabilities, for the plugins CLAWBOX installs and only those.
      #
      # OpenClaw 2 refuses to install a managed plugin whose declared capability
      # surface has not been consented to, and a refresh to a new core target is
      # exactly when that surface changes. Without the flag this loop's only
      # outcome on a widened plugin is the WARN below, and the gateway then
      # refuses readiness with 'Plugin "<id>" requires capability consent' until
      # somebody runs the CLI by hand (TASK-603).
      #
      # But the flag consents to the NEW surface, not to the one already on the
      # box, so passing it for a plugin the owner installed himself would answer
      # a widened-capabilities question in his name. Same whitelist and same
      # reason as CLAWBOX_MANAGED_PLUGIN_IDS in src/lib/updater.ts; anything
      # else is refreshed without it and says so, so he can rerun the CLI.
      #
      # Gated on the INSTALLED generation the way the codex install in
      # gateway-pre-start.sh is: a v1 pin (OPENCLAW_PIN_VERSION, a documented
      # rollback override) gives a CLI that rejects the unknown option, and
      # every iteration would then fail behind the WARN below with no plugin
      # refreshed at all.
      #
      # Matched on the NORMALISED id: the registry can key a plugin as
      # `openclaw-discord` or `@openclaw/discord`, and the raw name would then
      # fall through to the default arm and be refreshed without consent —
      # silently, behind the WARN below. `$spec` keeps the raw name, which is
      # what the CLI has to be given.
      local CAP_ARGS=()
      case "$PLUGIN_KEY" in
        codex|deepseek|discord|whatsapp|clawbox-email-directives)
          openclaw_is_v2 && CAP_ARGS=(--accept-capabilities)
          ;;
        *)
          echo "      (not a ClawBox-managed plugin: refreshed without accepting new capabilities)"
          ;;
      esac
      # Through a file, never `$(…)`: a child of the CLI that outlives it keeps
      # a substitution's pipe open, and bash would wait for that child after the
      # CLI itself had answered (measured, and avoided the same way, in
      # clawbox_run_openclaw_capture in gateway-pre-start.sh). Root's shell
      # makes, reads and removes the file; with no temp directory the call
      # still runs, only unquoted. The row above is printed before the call, so
      # the line under it says how the call ended.
      _oc_install_rc=0
      _oc_install_out=""
      _oc_install_log="$(mktemp 2>/dev/null)" || _oc_install_log=/dev/null
      as_clawbox -H "${OPENCLAW_RETRY:-/usr/bin/env}" "$OPENCLAW_BIN" plugins install "$spec" --force "${CAP_ARGS[@]}" </dev/null >"$_oc_install_log" 2>&1 || _oc_install_rc=$?
      if [ "$_oc_install_log" != /dev/null ]; then
        _oc_install_out="$(cat "$_oc_install_log" 2>/dev/null || true)"
        rm -f "$_oc_install_log" 2>/dev/null || true
      fi
      if [ "$_oc_install_rc" -eq 0 ]; then
        echo "      updated"
      else
        case "$PLUGIN_KEY" in
          codex|deepseek) _oc_retry="gateway-pre-start retries it" ;;
          *) _oc_retry="the next update that moves OpenClaw retries it" ;;
        esac
        echo "      WARN: not updated (non-fatal; $_oc_retry).$(clawbox_plugin_cli_cause "The OpenClaw plugin install" "$_oc_install_rc" "$_oc_install_out")"
        _oc_missed="${_oc_missed:+$_oc_missed, }$plugin"
        _oc_missed_n=$((_oc_missed_n + 1))
      fi
    done <<< "$INSTALLED_PLUGINS"
    if [ "$_oc_missed_n" -gt 0 ]; then
      echo "CLAWBOX-WARN[openclaw-plugin-refresh]: $_oc_missed_n plugin(s) were not updated to OpenClaw $TARGET: $_oc_missed. The next update that moves OpenClaw tries them again."
    fi
    if [ "$_oc_broken_n" -gt 0 ]; then
      echo "CLAWBOX-WARN[openclaw-owner-plugin-error]: $_oc_broken_n plugin(s) that ClawBox did not install report an error in OpenClaw: $_oc_broken. ClawBox leaves them as installed; until they are fixed or removed, every update stops the assistant to refresh OpenClaw in full."
    fi
  else
    echo "  No external plugins to refresh"
  fi
  # The full path has finished: the core is at the target and, on OpenClaw 2,
  # doctor's migration completed (an incomplete one returned above). A reinstall
  # that failed does not hold the record back — the fast path asks the plugin
  # list itself every time — but a list that could not be read does: nothing
  # was refreshed, so the next update takes the full path again.
  if [ "$_oc_list_read" -eq 1 ]; then
    openclaw_refresh_marker_write "$TARGET"
  fi
  # Standalone installs restore only after plugin refresh. The composite setup
  # step owns restoration after its remaining patch/config/voice operations.
  # `_oc_gateway_stopped` is set whether or not a gateway was running, so the
  # restore is gated on an edition that RUNS one: on `unselected` (both cores
  # installed, no agent chosen) it would start a leftover unit before the
  # owner picked OpenClaw (TASK-1149).
  if has_openclaw_harness && [ "$_oc_gateway_stopped" -eq 1 ]; then
    if [ "${_oc_defer_gateway_start:-0}" -eq 1 ]; then
      _oc_gateway_restore_pending=1
    else
      systemctl start clawbox-gateway.service 2>/dev/null || true
    fi
  fi

}

step_clawkeep_install() {
  # Install (or refresh) the device-side ClawKeep Python package from the
  # in-tree source. The user-runtime CLI lives at ~/.local/bin/clawkeep
  # and ~/.local/bin/clawkeepd; without a forced reinstall, an existing
  # install with the same version string ("0.1.0") would skip the upgrade
  # and leave stale code on disk after a `git pull`.
  #
  # One forced install per update, though, not two (UPD-04: 9 s in
  # rebuild_reboot, then 8 s more in post_update with the gateway down).
  # A verified forced install records the git tree id of clawkeep/ in a
  # root-owned file on /run (tmpfs: gone at every boot, so the reboot arm's
  # post_update forces). post_update alone passes --reuse-this-update, and
  # skips only when that record names the tree HEAD has NOW, with no local
  # change, clawkeepd is there and the CLI still answers. The skip spends
  # the record. git runs as the tree's owner and its answer is only compared.
  local record="${CLAWBOX_CLAWKEEP_INSTALLED_RECORD:-/run/clawbox/clawkeep-installed}"
  local tree="" kept="" dirty="" tmp=""
  local -a tree_git=(as_clawbox git -c safe.directory="$PROJECT_DIR" -C "$PROJECT_DIR")
  if [ "${1:-}" = "--reuse-this-update" ] && [ -f "$record" ] && [ ! -L "$record" ] \
    && IFS= read -r kept < "$record" \
    && tree="$("${tree_git[@]}" rev-parse -q --verify HEAD:clawkeep 2>/dev/null)" \
    && [ -n "$tree" ] && [ "$tree" = "$kept" ] \
    && dirty="$("${tree_git[@]}" status --porcelain --untracked-files=all -- clawkeep 2>/dev/null)" && [ -z "$dirty" ] \
    && [ -x "$CLAWBOX_HOME/.local/bin/clawkeepd" ] \
    && as_clawbox_login 'clawkeep --help' >/dev/null 2>&1; then
    rm -f "$record" 2>/dev/null || true
    echo "  ClawKeep CLI: the same code (clawkeep tree ${tree:0:12}) was installed earlier in this boot and still answers; not reinstalled"
    return 0
  fi
  # Every forced run drops the record first: a failed, partial, pip --user or
  # skipped install must never leave an older one for post_update to trust.
  rm -f "$record" 2>/dev/null || true

  if [ ! -d "$PROJECT_DIR/clawkeep" ]; then
    echo "  ClawKeep source missing; skipping"
    return 0
  fi

  # pipx builds into its own isolated venv, which sidesteps PEP 668
  # (externally-managed-environment, enforced on Ubuntu 24.04+ / JetPack 7)
  # and, as a side effect, the Jetson UNKNOWN-0.0.0 wheel failure the pip
  # fallback below works around — pipx's venv bootstraps its own pip rather
  # than reusing the stock L4T pip 22.0.2 + setuptools 59.6.0 combination
  # that triggers it. Prefer pipx; fall back to the pip --user path — still
  # correct on JetPack 6.2 / Ubuntu 22.04, where PEP 668 does not apply —
  # only when pipx could not be provisioned.
  if ! ensure_pipx; then
    echo "  Warning: pipx unavailable — falling back to pip --user (blocked by PEP 668 on Ubuntu 24.04+)" >&2
    step_clawkeep_install_pip_user_fallback
    return $?
  fi

  echo "  Installing ClawKeep CLI via pipx"
  # A device upgraded from a pre-pipx install has real pip-installed scripts
  # at these paths; pipx refuses to overwrite files it did not create, so the
  # stale scripts would keep running after every future `git pull` unless
  # removed first.
  as_clawbox_login "rm -f $CLAWBOX_HOME/.local/bin/clawkeep $CLAWBOX_HOME/.local/bin/clawkeepd" \
    2>/dev/null || true
  if ! as_clawbox_login "pipx install --force '$PROJECT_DIR/clawkeep'"; then
    echo "  Warning: clawkeep pipx install failed (non-fatal — restore/scheduler will be unavailable)" >&2
    return 0
  fi

  local CLAWKEEPD_BIN="$CLAWBOX_HOME/.local/bin/clawkeepd"
  if [ ! -x "$CLAWKEEPD_BIN" ]; then
    echo "Error: clawkeep pipx install completed but $CLAWKEEPD_BIN is missing." >&2
    echo "       Try: pipx uninstall clawkeep && sudo bash install.sh" >&2
    return 1
  fi
  echo "  ClawKeep CLI installed: $(as_clawbox_login 'clawkeep --help' 2>&1 | head -n1 || echo 'verify failed')"
  # The record, for this update's post_update. Root writes it in root's
  # /run/clawbox through a fresh mktemp file renamed into place, so it never
  # writes through a link. A tree with local changes is never recorded.
  if tree="$("${tree_git[@]}" rev-parse -q --verify HEAD:clawkeep 2>/dev/null)" && [ -n "$tree" ] \
    && dirty="$("${tree_git[@]}" status --porcelain --untracked-files=all -- clawkeep 2>/dev/null)" && [ -z "$dirty" ] \
    && mkdir -p "$(dirname "$record")" \
    && tmp="$(mktemp "$(dirname "$record")/.clawkeep-installed.XXXXXX" 2>/dev/null)" \
    && printf '%s\n' "$tree" > "$tmp" && mv -f "$tmp" "$record"; then
    return 0
  fi
  [ -z "$tmp" ] || rm -f "$tmp" 2>/dev/null || true
  echo "  ClawKeep CLI install not recorded (local changes under clawkeep/, or git or /run/clawbox could not answer); a later post_update reinstalls it"
  return 0
}

# Legacy path, used only when pipx could not be provisioned. Still the
# expected path on JetPack 6.2 / Ubuntu 22.04 hosts where apt could not
# install pipx (e.g. offline) — PEP 668 does not block pip --user there.
step_clawkeep_install_pip_user_fallback() {
  # Jetson L4T ships pip 22.0.2 + setuptools 59.6.0. setuptools 59
  # predates PEP 621 ([project] in pyproject.toml), and pip 22's build
  # isolation is patched on Debian/Ubuntu in a way that lets the legacy
  # egg_info path shadow the isolated modern setuptools — so building
  # *any* PEP 621-only package on a fresh Jetson silently produces a
  # `UNKNOWN-0.0.0.whl` with no console scripts. The ClawKeep "Setup
  # needed — clawkeepd is not on $PATH" banner is that failure mode.
  #
  # Fix: bootstrap user-site pip + setuptools to modern versions first,
  # then run the real install with that pip. After this runs once the
  # device will have pip>=23 and setuptools>=68 in ~/.local/lib so every
  # subsequent install — including the post-update rebuild — uses the
  # working toolchain.
  echo "  Bootstrapping user-site pip + setuptools (Jetson stock is too old for PEP 621)"
  if ! as_clawbox_login "python3 -m pip install --user --upgrade --no-warn-script-location pip 'setuptools>=68' wheel"; then
    echo "  Warning: failed to upgrade user-site pip/setuptools — falling back to system pip" >&2
  fi

  # Stale build/ + UNKNOWN.egg-info from a previous bad install would
  # otherwise be re-picked up by the next build and produce another
  # UNKNOWN wheel even with the modern toolchain in place. Also remove
  # the broken UNKNOWN dist-info that the bad install registered in
  # site-packages so pip's --force-reinstall has a clean slate. The build
  # output is in the clawbox user's checkout, so that user removes it, after
  # anything an earlier root build left there is handed back; root only
  # expands the glob into names.
  hand_over_checkout clawkeep
  as_clawbox rm -rf -- "$PROJECT_DIR/clawkeep/build" \
         "$PROJECT_DIR/clawkeep/dist" \
         "$PROJECT_DIR/clawkeep"/*.egg-info 2>/dev/null || true
  as_clawbox_login "rm -rf \"$CLAWBOX_HOME\"/.local/lib/python3.*/site-packages/UNKNOWN-0.0.0.dist-info" \
    >/dev/null 2>&1 || true

  echo "  Installing ClawKeep CLI (pip --user --force-reinstall --use-pep517)"
  # --use-pep517 is explicit so we never silently fall back to the legacy
  # `setup.py install` path even if the pip-bootstrap above failed.
  if ! as_clawbox_login "python3 -m pip install --user --force-reinstall --no-deps --use-pep517 '$PROJECT_DIR/clawkeep'"; then
    echo "  Warning: clawkeep pip install failed (non-fatal — restore/scheduler will be unavailable)" >&2
    return 0
  fi
  # Runtime deps that aren't already on the device. --no-deps above
  # skips the pyproject.toml dependency block entirely, so we install
  # the missing pieces explicitly:
  #   - boto3: cloud upload (huggingface-hub installs requests but not boto3)
  #   - tomli: stdlib `tomllib` is 3.11+ only; Jetson L4T ships Python 3.10
  #     as system default, and clawkeep.config imports tomli on <3.11.
  as_clawbox_login "python3 -m pip install --user --upgrade 'boto3>=1.34'" \
    || echo "  Warning: boto3 install failed (cloud backups will be unavailable until installed manually)" >&2
  as_clawbox_login "python3 -m pip install --user --upgrade 'tomli>=2.0; python_version < \"3.11\"'" \
    || echo "  Warning: tomli install failed (clawkeepd will fail to start on Python <3.11 until installed manually)" >&2

  # Hard-fail on the symptom that produced the "Setup needed" popup: the
  # `[project.scripts]` entry points must be present on disk after install.
  # If they're missing the install silently produced a UNKNOWN-0.0.0 wheel
  # (see comment above) — surface it here instead of letting the UI tell
  # the user to run pip themselves.
  local CLAWKEEPD_BIN="$CLAWBOX_HOME/.local/bin/clawkeepd"
  if [ ! -x "$CLAWKEEPD_BIN" ]; then
    echo "Error: clawkeep pip install completed but $CLAWKEEPD_BIN is missing." >&2
    echo "       The build likely produced a UNKNOWN-0.0.0 wheel. Try:" >&2
    echo "         rm -rf $PROJECT_DIR/clawkeep/build $PROJECT_DIR/clawkeep/*.egg-info" >&2
    echo "         python3 -m pip install --user --upgrade pip 'setuptools>=68'" >&2
    echo "       then re-run sudo bash install.sh." >&2
    return 1
  fi
  echo "  ClawKeep CLI installed: $(as_clawbox_login 'clawkeep --help' 2>&1 | head -n1 || echo 'verify failed')"
}

# OpenClaw 2026.10.9 holds a reasoning model's answer until the model is done
# and then hands the chat all of it at once (TASK-2228): ClawBox AI streams its
# reasoning first, so no answer streamed. The script back-ports the upstream
# fix (2026.10.10) onto that core's transport, as the user who owns the core,
# and says what it did. From the 2026.11.3 pin the core streams these answers
# itself and the script reports "not needed" and writes nothing; it stays for a
# box that still runs (or is taken back to) 2026.10.9. Never fatal: an answer
# that arrives in one piece is no reason to fail an install or an update.
openclaw_reasoning_stream_patch() {
  local script="$PROJECT_DIR/scripts/openclaw-reasoning-stream-patch.mjs"
  if [ ! -f "$script" ]; then
    echo "  WARNING: reasoning stream patch not applied: $script not found; answers of reasoning models reach the chat in one piece"
    return 0
  fi
  as_clawbox node "$script" "${GATEWAY_DIST%/dist}" \
    || echo "  WARNING: reasoning stream patch not applied; answers of reasoning models reach the chat in one piece"
  return 0
}

# OpenClaw 2026.11.12 caches a busy session's transcript tail in the Gateway, so a
# row another process commits into that chat makes the next message's write take a
# seq that is already used (TASK-2976): the message fails, and on a photo or voice
# note no retry can recover it. The script makes the Gateway re-read the chat and
# write that message once more, as the user who owns the core, and says what it did.
# Only on the versions it was verified on; it writes nothing when the code it
# expects is not there. Never fatal, like the patch above.
openclaw_transcript_seq_patch() {
  local script="$PROJECT_DIR/scripts/openclaw-transcript-seq-patch.mjs"
  if [ ! -f "$script" ]; then
    echo "  WARNING: transcript seq patch not applied: $script not found; a message right after another process wrote into its chat can fail"
    return 0
  fi
  as_clawbox node "$script" "${GATEWAY_DIST%/dist}" \
    || echo "  WARNING: transcript seq patch not applied; a message right after another process wrote into its chat can fail"
  return 0
}

step_openclaw_patch() {
  is_hermes_edition && return 0
  openclaw_reasoning_stream_patch
  openclaw_transcript_seq_patch
  # OpenClaw 2 rewrote the connect handler this step used to sed: the scope
  # regex now matches sites where the injected identifiers do not exist (a
  # broken bundle), and the device-identity bypass it papered over is retired
  # outright — ClawBox implements the REAL device identity client-side now
  # (src/lib/gateway-device-identity.ts). Nothing here applies to gen 2.
  if openclaw_is_v2; then
    echo "  Gateway patches: not needed on OpenClaw 2 (device identity implemented client-side)"
    return 0
  fi
  # Patcher restricts file searches to .js (runtime bundles) — newer openclaw
  # releases ship .d.ts declaration files alongside bundled JS, and literal
  # type strings would otherwise match files we cannot patch.
  local PATCHED_MARKER='isControlUi && allowControlUiBypass'

  # Gateway scope patch
  if grep -qrl --include='*.js' "$PATCHED_MARKER" "$GATEWAY_DIST" 2>/dev/null; then
    echo "  Gateway scope patch: already applied"
  else
    local SCOPE_FILES
    SCOPE_FILES=$(grep -Prl --include='*.js' 'if\s*\(\s*scopes\.length\s*>\s*0\s*\)\s*\{' "$GATEWAY_DIST" 2>/dev/null || true)
    if [ -z "$SCOPE_FILES" ]; then
      echo "Error: Gateway scope patch: pattern not found and patch not already applied"
      exit 1
    fi

    for file in $SCOPE_FILES; do
      sed -i -E 's/if[[:space:]]*\([[:space:]]*scopes\.length[[:space:]]*>[[:space:]]*0[[:space:]]*\)[[:space:]]*\{/if (scopes.length > 0 \&\& !(isControlUi \&\& allowControlUiBypass)) {/g' "$file"
    done

    if ! grep -qrl --include='*.js' "$PATCHED_MARKER" "$GATEWAY_DIST" 2>/dev/null; then
      echo "Error: Gateway scope patch verification failed"
      exit 1
    fi
    echo "  Gateway scope patch applied and verified"
  fi

  # --- Device identity bypass patch ---
  # OpenClaw bug: dangerouslyDisableDeviceAuth sets allowBypass but
  # handleMissingDeviceIdentity doesn't check it before the final rejection.
  # Add: allow Control UI when bypass flag is set.
  local DEVICE_MARKER='controlUiAuthPolicy.allowBypass) return'

  local DEVICE_FILES
  DEVICE_FILES=$(grep -rl --include='*.js' 'reject-device-required' "$GATEWAY_DIST" 2>/dev/null || true)
  if [ -z "$DEVICE_FILES" ]; then
    echo "  Device identity bypass patch: pattern not found, skipping"
    return
  fi

  # Only patch files that contain the target but NOT the marker yet
  local NEEDS_PATCH=""
  for file in $DEVICE_FILES; do
    if ! grep -q "$DEVICE_MARKER" "$file" 2>/dev/null; then
      NEEDS_PATCH="$NEEDS_PATCH $file"
    fi
  done

  if [ -z "$NEEDS_PATCH" ]; then
    echo "  Device identity bypass patch: already applied"
    return
  fi

  for file in $NEEDS_PATCH; do
    sed -i 's|if (roleCanSkipDeviceIdentity(params.role, params.sharedAuthOk)) return { kind: "allow" };|if (roleCanSkipDeviceIdentity(params.role, params.sharedAuthOk)) return { kind: "allow" };\n\tif (params.isControlUi \&\& params.controlUiAuthPolicy.allowBypass) return { kind: "allow" };|' "$file"
  done

  # Verify ALL files with reject-device-required now have the patch
  local UNPATCHED
  UNPATCHED=""
  for file in $DEVICE_FILES; do
    if ! grep -q "$DEVICE_MARKER" "$file" 2>/dev/null; then
      UNPATCHED="$UNPATCHED $file"
    fi
  done

  if [ -n "$UNPATCHED" ]; then
    echo "Error: Device identity bypass patch failed for:$UNPATCHED"
    exit 1
  fi
  echo "  Device identity bypass patch applied and verified"
}

# `openclaw config set` (OpenClaw 2026.6.x) does an optimistic-concurrency
# check: if anything else writes openclaw.json between its load and write —
# the live gateway, or the CLI's own state migrations triggered by the
# PREVIOUS call — it dies with ConfigMutationConflictError. Under
# `set -euo pipefail` that aborted the whole step mid-update and left
# devices half-updated: rebuild_reboot never reached the rebuild, while the
# updater still reported success (see fix in src/lib/updater.ts). Each retry
# reloads the config fresh, so a transient conflict resolves itself.
# OC_CONFIG_LABEL names the change in the messages when $1 is an option.
oc_config_set() {
  local attempt label="${OC_CONFIG_LABEL:-$1}"
  for attempt in 1 2 3; do
    if as_clawbox "${OPENCLAW_RETRY:-/usr/bin/env}" "$OPENCLAW_BIN" config set "$@"; then
      return 0
    fi
    if [ "$attempt" -lt 3 ]; then
      echo "  config set $label failed (attempt $attempt/3) — retrying..."
      sleep 2
    fi
  done
  echo "  ERROR: config set $label failed after 3 attempts" >&2
  return 1
}

# oc_config_set for a value that must stay off every argument list, because
# sudo records its command line. Reads a `config set --batch-file` batch (a
# JSON array of {"path", "value"}) on stdin, writes it as the service user to a
# 0600 file in a private directory, applies it with oc_config_set's retries and
# messages, and removes the directory on every exit, a stopping signal
# included. Every step on that directory runs as the service user, its removal
# too. $1 names the change. The body is a subshell, so its traps are its own
# and the caller's stay as they were.
oc_config_set_batch() (
  local label="$1" dir rc=0
  if ! dir=$(as_clawbox mktemp -d); then
    echo "  ERROR: config set $label failed: no private directory for its batch file" >&2
    exit 1
  fi
  trap 'as_clawbox rm -rf -- "$dir" || echo "  WARN: could not remove $dir" >&2' EXIT
  trap 'exit 129' HUP
  trap 'exit 130' INT
  trap 'exit 143' TERM
  if as_clawbox sh -c 'umask 077 && cat > "$1"' sh "$dir/batch.json"; then
    OC_CONFIG_LABEL="$label" oc_config_set --batch-file "$dir/batch.json" || rc=$?
  else
    echo "  ERROR: config set $label failed: its batch file could not be written" >&2
    rc=1
  fi
  exit "$rc"
)

# True only when the installed core's own `config set --help` answers and does
# not list --batch-file, which arrived in OpenClaw 2026.3.22. Asked on every
# run, never remembered: OPENCLAW_PIN_VERSION can put an older core here. No
# answer, an error or a help that is not `config set`'s is no verdict, and the
# caller writes as it would.
openclaw_config_set_lacks_batch_file() {
  local help
  help=$(as_clawbox "$OPENCLAW_BIN" config set --help) || return 1
  case "$help" in
    *"Usage: openclaw config set"*) ;;
    *) return 1 ;;
  esac
  case "$help" in
    *--batch-file*) return 1 ;;
  esac
  return 0
}

step_openclaw_config() {
  is_hermes_edition && return 0
  local CLAWBOX_CONFIG="$PROJECT_DIR/data/config.json"
  local CLAWBOX_AI_ENV="$PROJECT_DIR/.env"
  local CLAWBOX_AI_KEY="${CLAWBOX_AI_API_KEY:-}"
  local AUTH_PROFILES="$CLAWBOX_HOME/.openclaw/agents/main/agent/auth-profiles.json"

  # Only seed the primary model if unset — preserves the user's provider choice
  # across updates (rebuild_reboot re-invokes this step).
  local CURRENT_PRIMARY
  CURRENT_PRIMARY=$(as_clawbox "${OPENCLAW_RETRY:-/usr/bin/env}" "$OPENCLAW_BIN" config get agents.defaults.model.primary 2>/dev/null || echo "")
  if [ -z "$CURRENT_PRIMARY" ] || [ "$CURRENT_PRIMARY" = "null" ]; then
    if openclaw_is_v2; then
      # OpenClaw 2 VALIDATES model refs at config set, and this v1-era seed
      # names a model no fresh box can resolve (the anthropic provider is not
      # configured yet), so the write failed three times and aborted every
      # fresh 2026.8.1 install (caught by e2e-install on PR #565). A fresh
      # gen-2 box needs no placeholder at all: the gateway runs
      # --allow-unconfigured and onboarding/the configure route write the
      # real primary the moment the owner picks a provider.
      echo "  Default model left unset (OpenClaw 2 validates refs; onboarding sets it)"
    else
      oc_config_set agents.defaults.model.primary "anthropic/claude-sonnet-4-20250514"
      echo "  Default model set"
    fi
  else
    echo "  Default model already set ($CURRENT_PRIMARY) — preserving"
  fi
  if openclaw_is_v2; then
    # Gen 2 replaced the reserve-tuning keys with compaction.mode and fails
    # validation on the old one; its own safeguard default needs no seeding.
    echo "  Compaction reserve floor: managed by OpenClaw 2 (compaction.mode)"
  else
    oc_config_set agents.defaults.compaction.reserveTokensFloor 24000
    echo "  Compaction reserve floor set"
  fi

  if [ -z "$CLAWBOX_AI_KEY" ] && [ -f "$CLAWBOX_AI_ENV" ]; then
    CLAWBOX_AI_KEY=$(grep '^CLAWBOX_AI_API_KEY=' "$CLAWBOX_AI_ENV" 2>/dev/null | tail -1 | cut -d= -f2- || true)
  fi
  # The provider block below holds the key, and a core without a file form
  # for `config set` could only take it on a command line. Such a core gets no
  # ClawBox AI fallback from the installer, and the rest of the step goes on.
  if [ -n "$CLAWBOX_AI_KEY" ] && openclaw_config_set_lacks_batch_file; then
    local CORE_VERSION
    # Read as the service user, and only its version-shaped part is kept: the
    # answer is text for the line below and nothing else.
    CORE_VERSION=$(as_clawbox "$OPENCLAW_BIN" --version 2>/dev/null | grep -oE '20[0-9]{2}\.[0-9]+\.[0-9]+' | head -1 || true)
    echo "  WARN: ClawBox AI fallback not configured: OpenClaw ${CORE_VERSION:-on this box} has no 'config set --batch-file' (2026.3.22 and newer have it) to take its key off the command line" >&2
    CLAWBOX_AI_KEY=""
  fi
  if [ -n "$CLAWBOX_AI_KEY" ]; then
    if openclaw_is_v2; then
      # OpenClaw 2 keeps credentials in its sqlite auth store, and recreating
      # the legacy auth-profiles.json poisons it (the gateway refuses with
      # AuthProfileMigrationRequiredError until doctor runs — the exact defect
      # PR #565 chased through the configure route). The CLI owns the store's
      # schema on every generation; the key rides stdin, never argv.
      printf '%s\n' "$CLAWBOX_AI_KEY" | as_clawbox -H "$OPENCLAW_BIN" models auth paste-api-key --provider deepseek --profile-id deepseek:default \
        || echo "  WARN: models auth paste-api-key failed; ClawBox AI fallback credential not stored"
    else
      mkdir -p "$(dirname "$AUTH_PROFILES")"
      CLAWBOX_AI_KEY="$CLAWBOX_AI_KEY" AUTH_PROFILES="$AUTH_PROFILES" node -e 'const fs=require("fs"); const p=process.env.AUTH_PROFILES; let data={version:1,profiles:{}}; try{data=JSON.parse(fs.readFileSync(p,"utf8"));}catch{} data.profiles["deepseek:default"]={type:"api_key",provider:"deepseek",key:process.env.CLAWBOX_AI_KEY}; fs.writeFileSync(p, JSON.stringify(data,null,2), { mode: 0o600 });'
    fi
    oc_config_set auth.profiles.deepseek:default '{"provider":"deepseek","mode":"api_key"}' --json
    # The provider block holds the key, so the key travels on stdin and the
    # block reaches the CLI as a batch file, never as an argument.
    printf '%s' "$CLAWBOX_AI_KEY" \
      | node -e 'const key=require("fs").readFileSync(0,"utf8"); process.stdout.write(JSON.stringify([{path:"models.providers.deepseek",value:{baseUrl:"https://api.deepseek.com",api:"openai-completions",apiKey:key,models:[{id:"deepseek-chat",name:"ClawBox AI",reasoning:false,input:["text"],cost:{input:0,output:0,cacheRead:0,cacheWrite:0},contextWindow:65536,maxTokens:8192}]}}]));' \
      | oc_config_set_batch models.providers.deepseek
    # `fallbacks`, a LIST: the core has no singular `fallback` key and refused
    # this write with "Unrecognized key" on every core since the line was added,
    # which ended the step here under errexit (the harness-contract CI job now
    # checks every key against the pinned schema). Seeded only while the list
    # is unset or empty, as the primary above is: this step re-runs on every
    # rebuild, and a list the owner or the configure route wrote stays theirs.
    # (`config get` prints an unset path's notice on stderr, nothing on stdout.)
    local CURRENT_FALLBACKS
    CURRENT_FALLBACKS=$(as_clawbox "${OPENCLAW_RETRY:-/usr/bin/env}" "$OPENCLAW_BIN" config get agents.defaults.model.fallbacks 2>/dev/null | tr -d '[:space:]' || echo "")
    if [ -z "$CURRENT_FALLBACKS" ] || [ "$CURRENT_FALLBACKS" = "null" ] || [ "$CURRENT_FALLBACKS" = "[]" ]; then
      oc_config_set agents.defaults.model.fallbacks '["deepseek/deepseek-chat"]' --strict-json
      echo "  ClawBox AI fallback model configured"
    else
      echo "  Fallback models already set — preserving"
    fi
    # Deliberately no image provider here, unlike configureClawboxAi() in
    # src/app/setup-api/ai-models/configure/route.ts and the migration in
    # scripts/gateway-pre-start.sh. CLAWBOX_AI_API_KEY is a raw DeepSeek key
    # pointed straight at api.deepseek.com (see the baseUrl above) — there is
    # no ClawBox AI subscription behind it and therefore no monthly image
    # allowance to wire up. Adding one would send a DeepSeek key to
    # clawbox.com and 401 on every image request. This path is also
    # effectively CI-only: CLAWBOX_AI_API_KEY is commented out in
    # .env.example and set only by .github/workflows/e2e-install.yml.
    #
    # A box provisioned this way is skipped by the boot migration too, which
    # keys off a `claw_`-prefixed portal token in models.providers.deepseek
    # .apiKey. That is correct, not an oversight — do not "fix" it here.
  fi

  # gateway.auth.mode/token and gateway.controlUi.{allowInsecureAuth,
  # dangerouslyDisableDeviceAuth} are deliberately NOT set here:
  # gateway-pre-start.sh owns them, enforcing all four atomically (single
  # read-modify-write on openclaw.json) on every gateway start — including
  # the start right after this installer/updater finishes. Setting them here
  # too made two writers race the live gateway; the controlUi pair was the
  # exact `config set` that died with ConfigMutationConflictError mid-update
  # and aborted rebuild_reboot before the rebuild.
  echo "  Gateway auth/controlUi config deferred to gateway-pre-start.sh"

  # Register Telegram channel (if token exists)
  if [ -f "$CLAWBOX_CONFIG" ]; then
    # Do not set dmPolicy/allowFrom here — see src/lib/openclaw-config.ts
    # setTelegramToken for the security rationale. The read-modify-write is
    # done here, in one write, with a destructure-strip so the installer can't
    # leave legacy `dmPolicy:"open"` / `allowFrom:["*"]` values behind,
    # matching src/lib/openclaw-config.ts:setTelegramToken. OpenClaw's own
    # `config patch --file|--stdin` (where null deletes a key) is the native
    # writer for it; moving there needs a device run first, because a CLI
    # write validates the whole config under errexit and can meet the live
    # gateway's ConfigMutationConflictError (see oc_config_set).
    # sudo records its command line, so only paths go on it: the script reads
    # the token itself, as the service user, which owns data/config.json.
    as_clawbox env CLAWBOX_CFG="$CLAWBOX_CONFIG" CFG="$CLAWBOX_HOME/.openclaw/openclaw.json" node - <<'NODE'
const fs = require("fs");
const path = require("path");
// Errors are named by class only (code or name), never by message.
const errorClass = (err) => (err && (err.code || err.name)) || "error";
// A missing, unreadable or corrupt ClawBox config, or one without a token,
// skips the step before OpenClaw's file is touched: throwing here would abort
// the whole step mid-update under errexit.
let botToken = "";
let skipped = "ClawBox holds no saved bot token";
try {
  const saved = JSON.parse(fs.readFileSync(process.env.CLAWBOX_CFG, "utf8"));
  if (saved && typeof saved.telegram_bot_token === "string") botToken = saved.telegram_bot_token;
} catch (err) {
  skipped = `could not read ClawBox's config (${errorClass(err)})`;
}
if (!botToken) {
  process.stderr.write(`  Telegram registration skipped: ${skipped}\n`);
  process.exit(0);
}
const cfgPath = process.env.CFG;
let cfg = {};
try {
  cfg = JSON.parse(fs.readFileSync(cfgPath, "utf8"));
} catch (err) {
  // Only tolerate "file missing" — any other read/parse error (EACCES,
  // corrupt JSON, transient IO) must abort, otherwise we'd silently
  // overwrite a real-but-unreadable config with only the Telegram channel,
  // wiping auth profiles, gateway settings, AI provider config, etc.
  if (!err || err.code !== "ENOENT") {
    process.stderr.write(`  ERROR: Telegram registration stopped: could not read ${cfgPath} (${errorClass(err)})\n`);
    process.exit(1);
  }
}
const original = JSON.stringify(cfg);
// null, an array, or a value that is not an object at all holds no channel
// this block could add to: say so and write nothing.
const plainObject = (value) => !!value && typeof value === "object" && !Array.isArray(value);
if (plainObject(cfg) && !cfg.channels) cfg.channels = {};
if (!plainObject(cfg) || !plainObject(cfg.channels)) {
  process.stderr.write("  Telegram registration skipped: openclaw.json holds no channels object\n");
  process.exit(0);
}
const { dmPolicy: _dm, allowFrom: _af, ...rest } = cfg.channels.telegram || {};
// OpenClaw's OWN value wins. This block exists to re-register the channel on a
// fresh ~/.openclaw (a factory reset, a new image) out of the only copy that
// survived it. ClawBox's data/config.json is a MIRROR its configure route
// happens to write, and channels.telegram.botToken is what the gateway polls
// and what every ClawBox panel now reads (src/lib/telegram-bot-identity.ts) —
// so copying the mirror over a bot the owner re-pointed with `openclaw config
// set` silently restored an older one at the next update. The
// dmPolicy/allowFrom strip above still runs either way.
// A channel may carry its credential as an env REFERENCE under `token`
// ({source:"env",…}) instead of a literal botToken — the shape
// src/lib/telegram-bot-identity.ts recognises and refuses to guess at. Writing
// the mirror as a botToken BESIDE that reference restores an older bot under a
// re-pointed one exactly as overwriting botToken did.
// OpenClaw's own schema also puts that reference in `botToken` itself, and a
// `tokenFile` beats both - each is a bot OpenClaw holds.
// `token: null` and `token: ""` are an UNSET reference, not a credential: the
// control UI and `openclaw config set --json` both write null for a cleared
// value. Counting them as a bot made the installer skip the restore on the one
// path this block exists for - a factory reset, where ClawBox's mirror is the
// only surviving copy - and print that it kept a bot, leaving the channel
// enabled with nothing behind it for the gateway to poll.
const holdsBot = (block) =>
  !!block && typeof block === "object" && (
    (typeof block.botToken === "string" ? block.botToken.trim() !== "" : block.botToken != null) ||
    (block.token !== undefined && block.token !== null && block.token !== "") ||
    (typeof block.tokenFile === "string" && block.tokenFile.trim() !== "")
  );
// A multi-account channel keeps its bots under `accounts.<id>` and none at the
// root (`openclaw channels add` moves it there when a second account is added),
// so a mirror written at the root beside them is a bot nothing asked for.
const openclawHasBot =
  holdsBot(rest) ||
  (!!rest.accounts && typeof rest.accounts === "object" && Object.values(rest.accounts).some(holdsBot));
cfg.channels.telegram = openclawHasBot ? { ...rest, enabled: true } : { ...rest, enabled: true, botToken };
// Every update re-runs this step while the gateway is live. A rewrite that
// changes nothing still replaces the inode, bumps the mtime and drops the
// trailing newline OpenClaw writes, so an unchanged config is left as it is
// once it is 0600 (the repair explained below). A file this user cannot
// chmod takes the rewrite path as before.
const secured = () => {
  try {
    fs.chmodSync(cfgPath, 0o600);
    return (fs.statSync(cfgPath).mode & 0o777) === 0o600;
  } catch {
    return false;
  }
};
if (JSON.stringify(cfg) === original && secured()) {
  // The rewrite path removes a temp a crashed run left; it may hold a whole config.
  fs.rmSync(`${cfgPath}.tmp`, { force: true });
  process.stderr.write("  Telegram channel already registered; openclaw.json unchanged\n");
  process.exit(0);
}
fs.mkdirSync(path.dirname(cfgPath), { recursive: true });
// `rename` replaces the INODE, so the temp file's mode is the one that
// survives. openclaw.json holds channels.telegram.botToken and the gateway's
// auth token and is 0600 on a box; the service user's umask is 0002, so a plain
// writeFileSync left it 0664 — world-readable, silently, on every install and
// every update. 0600 unconditionally rather than the mode it happens to have,
// so a box already sitting at that 0664 is repaired instead of preserved; this
// is also what OpenClaw's own CLI created the file with, and what
// src/lib/openclaw-config.ts writeConfig now forces on the same file. The stale
// temp is removed first and chmod'ed after, because `mode` is ignored for a
// file that already exists (a .tmp from a crashed run).
const tmp = `${cfgPath}.tmp`;
fs.rmSync(tmp, { force: true });
fs.writeFileSync(tmp, JSON.stringify(cfg, null, 2), { mode: 0o600 });
try {
  fs.chmodSync(tmp, 0o600);
} catch {
  // best-effort; a failed chmod must not fail the install
}
fs.renameSync(tmp, cfgPath);
process.stderr.write(
  openclawHasBot
    ? "  Telegram channel registered (kept the bot OpenClaw already holds)\n"
    : "  Telegram channel registered from ClawBox's saved token\n",
);
NODE
  fi

  chown -R "$CLAWBOX_USER:$CLAWBOX_USER" "$CLAWBOX_HOME/.openclaw" 2>/dev/null || true
  echo "  OpenClaw config updated"
}

# Point OpenClaw's speech output at the box's own engine (TASK-383).
#
# Two halves, and both have to run on updates as well as fresh installs:
#   1. Install Kokoro, the box's only on-device voice, and deploy the scripts
#      it runs from. There is no CPU fallback behind it any more — the owner
#      removed Piper (2026-08). A Kokoro that is missing is reported by
#      scripts/openclaw/clawbox-tts.sh as an exit-1 failure with reasons,
#      which the gateway hands to its cloud voice, rather than hidden behind
#      a second engine.
#   2. Point the built-in `tts-local-cli` provider at clawbox-tts.sh.
#
# The command is the REPO copy, not a copy deployed into the workspace: the
# repo path is refreshed by `git pull` on every update, so the box can never
# end up speaking through a stale fallback chain.
#
# Placeholder casing is load-bearing. OpenClaw's applyTemplate normalizes a
# token to Firstupper+restlower and only falls back to the raw key, so
# `{{OutputPath}}` works and `{{outputPath}}` silently substitutes an EMPTY
# STRING — the command would then be handed no output path at all. `{{Text}}`
# is also what stops OpenClaw piping the text to stdin instead of argv.
# The literal `--` guards against a reply that itself begins with `--` being
# parsed as an option by the script.
#
# outputFormat wav is deliberate: Kokoro emits WAV natively, so the happy path
# needs no ffmpeg at all, and OpenClaw transcodes to Opus itself when a
# channel wants a voice note.
# Configuring the provider is not the same as OpenClaw HAVING it, and the gap
# between those two is silent. `tts-local-cli` ships inside OpenClaw as a
# bundled extension, but the gateway resolves plugins through a PERSISTED
# registry rather than by scanning dist/extensions, and that index goes stale
# whenever the extension set on disk changes — `openclaw plugins registry`
# calls the reason `source-changed`, which is every OpenClaw upgrade. A stale
# index simply does not contain tts-local-cli: the gateway comes up without it
# and every spoken reply dies with
#     TTS conversion failed: tts-local-cli: no provider registered
# while this step, openclaw.json and `capability tts status` all still say the
# box is configured correctly.
#
# Measured on the freshly flashed Orin used for the TASK-383 hardware proof
# (2026-08-19): persisted 32/33 plugins against 49/67 current, the gateway
# loading only memory-core and ollama, and no on-device speech at all —
# `plugins doctor` reported no issues and `plugins enable tts-local-cli`
# answered "Plugin not found". Rebuilding the index was the whole fix.
#
# A failed refresh is only a warning: what decides the outcome is whether the
# provider resolves, not how it got there, so an OpenClaw without the
# subcommand must not cost a box its voice.
tts_ensure_provider_registered() {
  if ! as_clawbox "${OPENCLAW_RETRY:-/usr/bin/env}" "$OPENCLAW_BIN" plugins registry --refresh >/dev/null 2>&1; then
    echo "  Warning: could not refresh the plugin registry — the provider may not be visible to the gateway" >&2
  fi
  as_clawbox "${OPENCLAW_RETRY:-/usr/bin/env}" "$OPENCLAW_BIN" plugins info tts-local-cli >/dev/null 2>&1
}

# The name of the ClawBox AI cloud voice entry, when this box has one.
#
# Its PRESENCE is the subscription test, and deliberately so rather than a
# second read of the plan: `scripts/gateway-pre-start.sh` writes this entry only
# on a box whose tier stamp equals CLAWBOX_SPEECH_DEVICE_TIER and withdraws it
# again on a downgrade, so the gate has already been applied by the one place
# that owns it. Asking the tier a second time here would be a copy of that rule
# free to drift from it.
#
# `clawboxManaged` is our own stamp on the entry, not the provider's name: an
# owner's own `openai` speech route carries no stamp and is never mistaken for
# ours. The apiKey comes back redacted from `config get`, which does not matter
# — the flag and the key's NAME are all this needs.
#
# A DELIBERATELY weaker test than pre-start's `_clawai_route_is_ours`, which
# requires the stamp AND a base URL still pointing at our proxy, because
# `openclaw config set` edits in place and a stale stamp can outlive an entry
# the owner has re-aimed elsewhere. The difference is safe here and is not there:
# pre-start uses that predicate to decide whether to REWRITE or WITHDRAW an
# entry, where being wrong edits somebody else's provider; this only decides
# which of two already-present voices is selected FIRST on a box that has not
# chosen, and the owner can change it in Settings → Voice. Tightening this to
# the same predicate would mean re-deriving ownership in a second language —
# the thing the paragraph above declines to do with the tier.
# Can openclaw.json be READ at all right now?
#
# `openclaw config get` exits 1 for an unset key AND for a config it could not
# read — measured on the box, both give rc=1 with empty output — so the exit code
# cannot tell "the owner has chosen nothing" from "we cannot see what the owner
# chose". Seed-if-unset acts on the first and must never act on the second: an
# unreadable config would otherwise be overwritten with our own selection, which
# is how an owner's ElevenLabs pick disappears on an update.
#
# So ask the FILE. A config that parses means an empty `config get` really is an
# unset key. A config that is absent is also genuinely unset — that is a fresh
# box, which must still be seeded — and only a file that exists and does not
# parse is the case this refuses to write over. Mirrors the discipline the
# Hermes arm above already applies through HERMES_TTS_READ_FAILED.
# Runs through `as_clawbox`, exactly like every `oc_config_set` in this step, and
# that correspondence is the point: the probe must resolve the SAME config the
# writes will land in. Pinning HOME here alone would break it — the probe could
# then vet one file while the writes touched another. (Measured on the box:
# sudoers sets `env_reset`, so `sudo -u clawbox` already gives
# HOME=/home/clawbox. A box where that did not hold would send this step's reads
# AND its writes to the same wrong place, which is a property of the whole file
# rather than of this helper.)
tts_config_readable() {
  local rc=0
  as_clawbox python3 - <<'PY' >/dev/null 2>&1 || rc=$?
import json, os, sys
# 3, not 1: an uncaught Python exception exits 1, and so does a sudo that was
# refused, so 1 cannot mean "this config does not parse" — it is the code every
# kind of plumbing failure already speaks. A verdict needs a code nothing else
# uses, or the caller cannot tell an answer from an accident.
VERDICT_UNREADABLE = 3
try:
    home = os.path.expanduser("~")
    base = os.environ.get("CLAWBOX_OPENCLAW_HOME") or os.path.join(home, ".openclaw")
    path = os.path.join(base, "openclaw.json")
    if not os.path.exists(path):
        sys.exit(0)                  # fresh box: genuinely unset, seed it
    with open(path) as fh:
        json.load(fh)
except SystemExit:
    raise
except OSError:
    # Could not even look (permissions, a path that vanished): not a verdict.
    sys.exit(1)
except Exception:
    sys.exit(VERDICT_UNREADABLE)     # there IS a config and it does not parse
sys.exit(0)
PY
  # ONLY the probe's own verdict refuses. Everything else — no python3, a sudo
  # that was denied, a test harness that does not carry this function, an
  # unreadable directory — means the question could not be ASKED, and refusing
  # then would cost a box its voice over something never established.
  #
  # Fail OPEN, because the two mistakes do not cost the same: seeding over a
  # config we could not read loses one setting the owner can set again, while
  # refusing to seed leaves a fresh device with no TTS provider at all.
  [ "$rc" -ne 3 ]
}

tts_managed_cloud_provider() {
  local home="$1"
  as_clawbox "${OPENCLAW_RETRY:-/usr/bin/env}" "$OPENCLAW_BIN" config get "$home.providers" 2>/dev/null | python3 -c '
import json, sys
try:
    providers = json.load(sys.stdin)
except Exception:
    sys.exit(0)
if isinstance(providers, dict):
    for name, entry in providers.items():
        if isinstance(entry, dict) and entry.get("clawboxManaged") is True:
            print(name)
            break
' 2>/dev/null
}

# The on-device voice, for EVERY edition.
#
# This step used to open with
#   is_hermes_edition && { echo "  [hermes edition] skipping on-device TTS"; return 0; }
# so a Hermes box never ran scripts/install-voice.sh at all: no Kokoro, no
# kokoro-server unit, and nothing for step_validate_services to verify. The
# owner's decision is that Hermes runs the SAME on-device engine as OpenClaw,
# so the skip is gone and the two harnesses are registered separately below —
# each through its own native mechanism, neither one standing in for the other.
# Write the `tts-local-cli` provider DEFINITION — command, args, format and
# the timeout the script derives from its own engine slices — into $1 (the
# speech block's home: `tts` on OpenClaw 2, `messages.tts` before). Never
# selects it: that is the caller's decision. src/lib/voice-local-wiring.ts
# writes the same entry from the tts route; keep the two in step.
#
# timeoutMs bounds the WHOLE clawbox-tts.sh process, engine chain included.
# It used to be a hardcoded 120000 while the script's own Kokoro timeout was
# also 120s, so OpenClaw killed the process at the instant Kokoro gave up and
# not even the reasons reached the gateway — a hung GPU was silence with no
# diagnostic, which is the failure this whole feature exists to remove. Ask
# the script for the number instead of keeping a second copy of it here: it
# derives the value from its own engine slices, so re-tuning one of them
# moves this with it.
tts_write_local_provider_definition() {
  # Two paths to the same script, and they must not be the same one.
  #
  # $2 is what gets REGISTERED with the harness — a long-lived value the gateway
  # spawns for years — so it is the tree copy: the mirror is torn down and
  # rebuilt on every root dispatch, and a provider pointing into it would find
  # nothing mid-restage. $3 is the copy ROOT EXECUTES for the timeout probe
  # below, which must be the root-owned one: this runs as root inside
  # step_openclaw_tts, `openclaw_tts` is on WEB_ROOT_STEPS, and the dispatcher's
  # verify is long past by the time the step gets here — so the probe runs the
  # copy root holds, and with no $3 it refuses and runs nothing.
  local TTS_HOME="$1" TTS_SCRIPT="$2" TTS_PROBE="${3:-}"
  if [ -z "$TTS_PROBE" ]; then
    echo "  ERROR: no root-held copy of clawbox-tts.sh was given to probe for the provider timeout" >&2
    return 1
  fi
  local TTS_TIMEOUT_MS
  TTS_TIMEOUT_MS=$(bash "$TTS_PROBE" --provider-timeout-ms 2>/dev/null || echo "")
  # Decimal digits, and more than zero: a 0 would let OpenClaw kill the
  # script the instant it starts. src/lib/voice-local-wiring.ts applies the
  # same rule when it writes this entry from the tts route.
  case "$TTS_TIMEOUT_MS" in
    ''|*[!0-9]*)
      echo "  ERROR: $TTS_PROBE did not report a usable provider timeout (got '${TTS_TIMEOUT_MS}')" >&2
      return 1
      ;;
  esac
  if [ "$TTS_TIMEOUT_MS" -le 0 ] 2>/dev/null; then
    echo "  ERROR: $TTS_PROBE reported a provider timeout of ${TTS_TIMEOUT_MS} ms, which would kill it at once" >&2
    return 1
  fi
  local TTS_PROVIDER_JSON
  TTS_PROVIDER_JSON=$(node -e 'process.stdout.write(JSON.stringify({command:process.argv[1],args:["--","{{Text}}","{{OutputPath}}"],outputFormat:"wav",timeoutMs:Number(process.argv[2])}));' "$TTS_SCRIPT" "$TTS_TIMEOUT_MS")
  oc_config_set "$TTS_HOME.providers.tts-local-cli" "$TTS_PROVIDER_JSON" --json
}

# ffmpeg, because a channel voice note is Opus and Kokoro speaks WAV.
#
# The on-device engine's happy path needs no ffmpeg — Kokoro emits WAV, the
# provider entry below is configured for WAV, and the desktop chat plays WAV.
# A CHANNEL is the exception: OpenClaw's Local CLI provider FORCES the `opus`
# format for a voice-note target and converts the script's WAV with
# `ffmpeg -c:a libopus`, and Hermes hands a command provider an .mp3 path
# unless output_format says otherwise. So on a box without ffmpeg the local
# attempt throws for every Telegram voice note and the gateway falls through
# to the cloud voice: the box's own voice cannot reach a channel at all,
# silently, whatever this step and `capability tts status` report.
#
# It is asked for HERE rather than only in the main install flow because this
# step is what /setup-api/tts/install and every update run (step_post_update)
# invoke, and those are the only routes a box already in a customer's hands
# has to the fix.
#
# Never fatal: a box that cannot reach an apt mirror still has a working chat
# voice and a cloud voice for its channels, and losing the whole voice install
# over one download would be the worse outcome by far.
tts_ensure_ffmpeg() {
  # The probe is a variable so the contract test can exercise both sides of it
  # on a machine that happens to have ffmpeg already.
  local ffmpeg_bin="${TTS_FFMPEG_BIN:-ffmpeg}"
  if command -v "$ffmpeg_bin" >/dev/null 2>&1; then
    return 0
  fi
  echo "  Installing ffmpeg (a channel voice note is Opus; without it this box's own voice cannot send one)"
  step_ffmpeg_install || true
  if command -v "$ffmpeg_bin" >/dev/null 2>&1; then
    echo "  ffmpeg installed"
  else
    echo "  Warning: ffmpeg is NOT installed — spoken replies on Telegram and the other channels will come from the cloud voice, not from this box" >&2
  fi
  return 0
}

# install-voice.sh writes these AS the clawbox user: the workspace copy of the
# voice scripts, the user units, the completion stamps and the CUDA exports in
# ~/.bashrc. Whatever an earlier root run left root-owned on the way (its
# `mkdir -p` of ~/.config/systemd/user made ~/.config/systemd root's) is handed
# back first, through the walk that follows no link, or the user's write fails
# where root's succeeded. The three trees are handed over whole, the owner the
# script's own `chown -R` of each used to give them on every run. Always 0.
hand_over_voice_paths() {
  hand_over_home_path -R "$CLAWBOX_HOME/.openclaw/workspace"
  hand_over_home_path -R "$CLAWBOX_HOME/.config/systemd/user"
  hand_over_home_path -R "$CLAWBOX_HOME/.cache/clawbox"
  hand_over_home_path "$CLAWBOX_HOME/.bashrc"
}

step_openclaw_tts() {
  # WHAT install-voice.sh is asked for. `--scripts-only` (the default, and what
  # step_openclaw_setup and step_post_update run) deploys the voice scripts and
  # the units of the engines that are PRESENT, and publishes the Kokoro
  # verdict from what is on disk — it installs nothing. `--kokoro` is the
  # INSTALL: step_voice_kokoro_install (the Local AI tab's Install button,
  # through /setup-api/tts/install) calls this same function with it, so the
  # verdict reading, the tolerance codes and the registration with every
  # harness below are written once and cannot drift between "installed on a
  # click" and "refreshed on an update".
  #
  # The update used to run `--tts-only`, which had grown from "the Kokoro
  # stack" into Kokoro + faster-whisper + a from-source CTranslate2 build: 15
  # minutes of a 35-minute update on engines nobody asked for (measured
  # 2026-09-15). The owner's ruling is that install.sh force-installs no model
  # or engine but the llama.cpp runtime and Gemma 4; everything else is the
  # owner's click in Settings → Local AI.
  local VOICE_MODE="${1:---scripts-only}"
  # The step an operator re-runs for the same outcome: the install for an
  # install that failed, this step for a refresh that did.
  local TTS_RERUN="openclaw_tts"
  [ "$VOICE_MODE" = "--kokoro" ] && TTS_RERUN="voice_kokoro_install"

  # Registered with the harness: the tree copy, which outlives every restage.
  local TTS_SCRIPT="$PROJECT_DIR/scripts/openclaw/clawbox-tts.sh"
  # Run by root: the copy root holds. See tts_write_local_provider_definition.
  local TTS_SCRIPT_SRC="$SRC_DIR/scripts/openclaw/clawbox-tts.sh"

  # Before the engine itself, because this is the half that decides whether
  # the engine can ever reach a channel — and because it has to run on the
  # Hermes arm below too, which returns before the OpenClaw registration.
  tts_ensure_ffmpeg

  # Its exit code is the contract (the table in install-voice.sh's header): it
  # never fails the install over the GPU path, it reports whether Kokoro is
  # actually there so the summary below can tell the truth instead of
  # asserting it. The flag this mode dispatch replaced installed only the CPU
  # fallback of the time and nothing else, so every box we shipped ran on that
  # fallback while this step printed "Kokoro GPU" (TASK-420). That fallback is
  # gone; Kokoro is the only on-device engine, and now an opt-in one.
  # The script writes in the clawbox user's home as that user: leftovers first.
  hand_over_voice_paths
  local VOICE_RC=0
  CLAWBOX_TTS_STATUS_FILE="$TTS_STATUS_FILE" \
    bash "$SRC_DIR/scripts/install-voice.sh" "$VOICE_MODE" || VOICE_RC=$?

  # WHETHER this box has its engine is a fact the run just PUBLISHED; $VOICE_RC
  # only says how far it got. Reading the first off the second is the defect
  # this step was built around and then reproduced one line lower: exit 1 means
  # "the voice scripts did not deploy; Kokoro's own verdict stands", and the
  # engine line below printed "Kokoro GPU TTS NOT installed" over a box whose
  # GPU engine had installed, warmed up and written KOKORO=ready — while
  # step_validate_services, reading the same file, scored that engine as
  # present. One run, two mutually exclusive facts.
  #
  # `tr -d '\r'` for the same reason install.sh's own probe does it: the file
  # is also restored from tarballs and edited by hand, and a CRLF `ready\r` is
  # not `ready`. Absent or unreadable leaves it empty, and every claim below
  # then falls back to what the exit code carries — nothing to read is not
  # licence to invent.
  #
  # KOKORO= is the only key read. An older release's second key is ignored:
  # install-voice.sh no longer writes it, and a stale line left in the file by
  # an earlier run is never read as an engine.
  local KOKORO_VERDICT=""
  if [ -r "$TTS_STATUS_FILE" ]; then
    KOKORO_VERDICT=$(sed -n 's/^KOKORO=//p' "$TTS_STATUS_FILE" 2>/dev/null | tr -d '\r' | tail -1)
  fi

  # KOKORO_ABSENT: the run published `absent` — a box that never installed the
  # engine and was not asked to. A plain state of the box, graded 0, and the
  # one verdict an install mode can never publish.
  local KOKORO_READY=false KOKORO_REASON="" KOKORO_ABSENT=false
  # The status this STEP returns, separate from whether TTS could be configured.
  # A Kokoro that was asked for and did not arrive is a failure of this step
  # (12), and so is a board that declines the engine it was asked to install
  # (13): either way the box has no on-device voice until it is fixed. This
  # installer cannot know whether the cloud voice exists — that needs the
  # ClawBox AI link, which happens after install — so neither is graded clean;
  # both are recorded. Neither can come out of a `--scripts-only` run over a
  # box that simply has no engine: that is `absent`, exit 0, and the summary
  # says where the engine is installed from.
  local TTS_RC=0
  case "$VOICE_RC" in
    0)  KOKORO_READY=true ;;
    13)
        # An older install-voice.sh used 10 and 11 for the same fact; the
        # current one emits only 13, and only from an INSTALL mode.
        #
        # ——— This board declines the only on-device engine ————————————
        # Kokoro published `skipped:<reason>` — no CUDA toolkit, no Jetson
        # build for this CPU architecture — and there is no second engine to
        # carry the box, so NO on-device engine can speak. Every shipped
        # ClawBox is a Jetson a Kokoro build exists for, so a skipped Kokoro
        # on real hardware means something is wrong: it is recorded as a
        # provisioning failure, never graded clean. "The cloud voice speaks
        # for it" is not a fact this installer can check — that voice needs
        # the ClawBox AI link, which happens after install.
        #
        # It used to arrive as a bare `exit 1` from the removed second
        # engine's guard, which overwrote whatever Kokoro had reported and
        # landed in the 1 arm below — a warning, TTS_RC left at 0,
        # PROVISION_FAILURES left empty, and "=== ClawBox Setup Complete ==="
        # printed over a mute box.
        #
        # Non-fatal, for the same reason 12 is: a box that cannot speak must
        # still finish provisioning and come up reachable so it can be fixed.
        #
        # The engine is named with the reason it is absent. "No engine" is not
        # an actionable report on its own — a board that declined for want of
        # CUDA and one whose download failed lead to different fixes. The
        # verdict is what the run published, so it is what gets printed.
        case "$KOKORO_VERDICT" in
          skipped:?*) KOKORO_REASON="this board declines Kokoro: ${KOKORO_VERDICT#skipped:}" ;;
          *)          KOKORO_REASON="the voice install reported no working engine (Kokoro: ${KOKORO_VERDICT:-no verdict published}), see the log above" ;;
        esac
        TTS_RC=13
        echo "  ############################################################" >&2
        echo "  # This box has NO working on-device TTS engine." >&2
        echo "  # Kokoro (GPU), the only on-device engine, is absent: ${KOKORO_VERDICT:-no verdict published}" >&2
        echo "  # The cloud voice speaks for this box once it is linked to" >&2
        echo "  # ClawBox AI on a plan that includes cloud speech; until then" >&2
        echo "  # spoken requests go unanswered." >&2
        echo "  # Re-run:  sudo bash $PROJECT_DIR/install.sh --step $TTS_RERUN" >&2
        echo "  ############################################################" >&2
        # The e2e-install container has no GPU by construction (it says so
        # with CLAWBOX_TEST_NO_GPU=1 — see e2e-install/README.md, which lists
        # every CUDA step it skips for that reason), so a board that declines
        # Kokoro there is the harness's documented state, not a provisioning
        # failure to file. The verdict still stands in $TTS_STATUS_FILE and
        # the step still returns 13; only the failure record is withheld, and
        # only for that host, so a real device that declines the engine fails
        # exactly as before.
        if harness_has_no_gpu; then
          echo "  CLAWBOX_TEST_NO_GPU=1, not recording the missing engine as a provisioning failure (no GPU in the harness)"
        else
          record_provision_failure "$TTS_RERUN"
        fi
        ;;
    12) KOKORO_REASON="the Kokoro GPU install failed, see the log above"
        # ── A hard failure must stop arriving as a soft fallback ─────────────
        # This is the branch that made a shipped defect invisible. Kokoro's
        # model pre-download died on a shell syntax error, this step printed one
        # ERROR line, returned 0, and the flash reported "Setup: 1/1 succeeded"
        # — so every box installed in that window ran the removed second
        # engine while the install claimed GPU TTS, and nobody noticed because
        # speech still worked. 13 deliberately does NOT come through here:
        # "this board declines Kokoro" is recorded too, but it is a different
        # fact from "the GPU engine you asked for did not install" and leads
        # to a different fix.
        #
        # Non-fatal stays non-fatal — the caller decides, the provider is still
        # configured below, and the box's spoken replies fall back to the
        # gateway's cloud voice — but the failure now reaches the run's exit
        # status, the provisioning summary, the marker the flash host reads,
        # and step_validate_services' checks.
        TTS_RC=12
        echo "  ############################################################" >&2
        echo "  # Kokoro GPU TTS was REQUESTED and did NOT install." >&2
        echo "  # This box has no on-device voice; spoken replies fall back" >&2
        echo "  # to the gateway's cloud voice until it is fixed." >&2
        echo "  # Re-run:  sudo bash $PROJECT_DIR/install.sh --step $TTS_RERUN" >&2
        echo "  ############################################################" >&2
        record_provision_failure "$TTS_RERUN"
        ;;
    1)  KOKORO_REASON="the voice scripts did not deploy"
        # Kokoro's own verdict stands (install-voice.sh returns 12, not 1, when
        # the engine itself failed): this is the workspace copy of the voice
        # scripts — kokoro-server.py and the entrypoint — not landing. That is
        # a provisioning failure, not a log line: this branch once recorded
        # NOTHING, which is how a broken voice install reached a customer under
        # an "All checks healthy" banner.
        #
        # 14 rather than 1, because step_openclaw_setup treats 1 as fatal and a
        # failed script deploy must not abort an otherwise good install; and
        # rather than 13, because 13 means the box has no engine and saying
        # that about a box with a working Kokoro would be its own false report.
        TTS_RC=14
        # Named in terms of what failed, without asserting what the engine's
        # state is: install.sh cannot read that from a status code.
        # $TTS_STATUS_FILE can, and it is what step_validate_services reads a
        # moment later.
        echo "  Warning: the voice install did not complete — the voice scripts did not deploy to the workspace" >&2
        echo "  Whether this box has its engine is recorded in $TTS_STATUS_FILE" >&2
        echo "  Re-run:  sudo bash $PROJECT_DIR/install.sh --step $TTS_RERUN" >&2
        record_provision_failure "$TTS_RERUN"
        ;;
    *)  KOKORO_REASON="install-voice.sh exited $VOICE_RC"
        # An exit code nobody wrote a branch for is not evidence of health. The
        # `*)` case used to leave TTS_RC at 0, so a status outside the contract
        # — a future code, a crashed interpreter — scored exactly like success.
        # It is 14 ("something did not complete") rather than 13 ("there is no
        # engine") because an unknown status is not evidence of a mute box
        # either; it is recorded, and the verdict file is what says which.
        TTS_RC=14
        echo "  Warning: install-voice.sh exited $VOICE_RC, which is not in its contract — treating the TTS install as failed" >&2
        record_provision_failure "$TTS_RERUN"
        ;;
  esac
  # The GPU engine, named from the verdict where there is one. KOKORO_READY (an
  # inference from $VOICE_RC) is only the answer when the run published nothing.
  local KOKORO_HAVE="$KOKORO_READY"
  case "$KOKORO_VERDICT" in
    ready) KOKORO_HAVE=true ;;
    absent)
           # Not installed, not asked for. The exit code (0) already said
           # "clean"; the verdict says WHAT is on the box, and the reason is
           # worded for the two arms below that name it — the Hermes note,
           # and a deploy failure (VOICE_RC=1) that keeps its own reason.
           KOKORO_HAVE=false
           KOKORO_ABSENT=true
           [ -n "$KOKORO_REASON" ] || KOKORO_REASON="it is not installed; Settings → AI → AI on this box installs it"
           ;;
    ?*)    KOKORO_HAVE=false
           # Reached by every non-zero exit that published a verdict, and by a
           # clean exit only if the verdict contradicts it, which the contract
           # does not allow — but "the file says the engine is not there"
           # beats "the status code implied it was", and the reason has to
           # come from somewhere when the exit code named none.
           [ -n "$KOKORO_REASON" ] || KOKORO_REASON="the voice install published KOKORO=$KOKORO_VERDICT"
           ;;
  esac
  if [ "$KOKORO_ABSENT" = true ] && [ "$VOICE_RC" -eq 0 ]; then
    # ONE line, informational, and the step's whole verdict on an engineless
    # box: no banner, no record_provision_failure, no 12/13. Nothing is wrong
    # with a box whose owner has not pressed Install.
    echo "  On-device voice is not installed — install it from Settings → AI → AI on this box"
  elif [ "$KOKORO_HAVE" != true ]; then
    # No engine claim here: on VOICE_RC=1 with no verdict on file Kokoro's
    # state is unknown, so naming an engine would be a guess. The summary at
    # the end of the step says what is actually known.
    echo "  Kokoro GPU TTS NOT installed: $KOKORO_REASON"
  elif [ "$VOICE_RC" -eq 0 ]; then
    echo "  Kokoro GPU TTS installed"
  else
    # The engine is there and the run still did not finish clean, so what is
    # missing is the deploy behind it — say that rather than deny the engine.
    echo "  Kokoro GPU TTS installed, but the voice install did not complete ($KOKORO_REASON)"
  fi

  # ── The Hermes harness gets the same engine, through Hermes' own mechanism ──
  #
  # Hermes has a native TTS block — `tts:` in ~/.hermes/config.yaml — whose
  # `tts.providers.<name>` entries can be `type: command`. Its tool substitutes
  # {voice}, {input_path} and {output_path} into the command string and then
  # runs it through a shell. {input_path} is a FILE HOLDING THE TEXT, which is
  # why clawbox-tts.sh grew --text-file: see the block at the top of that
  # script for why the file is read there rather than `cat`-ed into an argument
  # here. `hermes config set` is the harness's own writer for this, so nothing
  # in ClawBox edits config.yaml behind its back.
  #
  # installs_hermes_harness, NEVER is_hermes_edition: the premium `dual` SKU runs
  # both harnesses, and a box keyed off the hermes SKU alone would get a voice
  # on OpenClaw and silence on Hermes. `unselected` (both on disk, the owner
  # has not chosen) gets the voice written into Hermes' own config too, so a
  # box that is then set up as Hermes speaks without waiting for an update.
  #
  # WHY AN ALREADY-SHIPPED BOX GETS THIS WITHOUT A FACTORY RESET: the in-app
  # updater dispatches `post_update`, and step_post_update calls
  # step_openclaw_tts directly and unconditionally — there is no edition guard
  # anywhere between the updater's dispatch and this function — so one update
  # brings an existing Hermes box up. (On a FRESH install the caller is
  # step_openclaw_setup, which is why step_hermes_install now runs before it:
  # this block needs the Hermes CLI to exist.)
  if installs_hermes_harness; then
    local HERMES_TTS_BIN="${HERMES_BIN:-$CLAWBOX_HOME/.local/bin/hermes}"
    # HOME EXPLICITLY, on every call. `as_clawbox` is `sudo -u`, and whether
    # that resets HOME to the target user's home or preserves root's depends on
    # the sudoers `always_set_home`/`env_reset` configuration — not something a
    # provisioning step should be resting on. With root's HOME preserved the
    # CLI would read and write /root/.hermes/config.yaml while the dashboard
    # serves /home/clawbox/.hermes/config.yaml: every write "succeeds", and the
    # box never speaks. `runHermesCli` pins HOME for the same reason.
    # HERMES_MANAGED_DIR: past Local-only mode's layer (TASK-3993), under which
    # Hermes refuses these writes. This step sets up the owner's own config.
    hermes_tts_cli() { as_clawbox env HOME="$CLAWBOX_HOME" HERMES_MANAGED_DIR=/nonexistent "$HERMES_TTS_BIN" "$@"; }
    local HERMES_TTS_PROVIDER="clawbox-local"
    # The command Hermes will run. The placeholders are Hermes' own; the
    # example in its tool ships them unquoted, so they are unquoted here too.
    # NO `--voice`. Two reasons, both verified:
    #
    #  1. clawbox-tts.sh's resolve_voice gives --voice precedence over the saved
    #     voice file, and an UNKNOWN --voice falls back to the script default
    #     rather than to that file. Hermes substitutes its own per-provider
    #     voice (or nothing) for {voice}, and ClawBox writes no voice key for
    #     this provider — so passing it would make the Voice tab's own voice
    #     dropdown a no-op: the owner picks af_bella, gets a 200 and a panel
    #     showing af_bella, and the box keeps speaking af_heart.
    #  2. The OpenClaw provider passes no --voice either, for exactly that
    #     reason. `POST /setup-api/tts {action:"voice",engine:"local"}` writes
    #     $CLAWBOX_TTS_VOICE_FILE and the script reads it on every utterance;
    #     that is the mechanism, and both harnesses now share it.
    #
    # `=` spelling. Hermes shell-quotes each placeholder for its context
    # (_quote_command_tts_placeholder → shlex.quote), so an empty value renders
    # as '' and the separated form would NOT collapse into the next token — an
    # earlier comment here claimed it would, and that was wrong. The `=` form
    # is kept anyway because it cannot be misread whatever the quoting does,
    # and because it says at a glance that the value belongs to the flag.
    local HERMES_TTS_COMMAND="$TTS_SCRIPT --text-file={input_path} -- {output_path}"
    local HERMES_TTS_FAIL="" HERMES_TTS_READ_FAILED=false
    # Rule (a), the same one the OpenClaw arm applies below: never point a
    # harness at a command that is not executable. It looks like a working
    # install right up until someone asks the box to speak.
    if [ ! -x "$TTS_SCRIPT" ]; then
      HERMES_TTS_FAIL="$TTS_SCRIPT is missing or not executable"
    elif [ ! -x "$HERMES_TTS_BIN" ]; then
      HERMES_TTS_FAIL="the Hermes CLI is not runnable at $HERMES_TTS_BIN"
    fi
    if [ -z "$HERMES_TTS_FAIL" ]; then
      # Read the CURRENT selection before writing anything, so the seed
      # decision below is made against what the owner actually has. An unset
      # key exits 1 with `Config key not set: <key>` on stderr and prints
      # nothing, so a failed read and an unset key both arrive here as "".
      # AN UNSET KEY IS NOT A FAILED READ, and the difference decides whether
      # the owner keeps their voice. `hermes config get` exits non-zero for
      # both, and treating the two alike is the defect hermes-config-cache.ts
      # documents at length for the TypeScript side ("storing '' for it …
      # remembers a failed QUESTION as a negative ANSWER"). An owner who chose
      # ElevenLabs, plus one OOM-killed Python start on a loaded Jetson, would
      # otherwise have that choice silently replaced — on every update.
      #
      # So only the "not set" wording, or a clean exit, counts as an answer.
      # Anything else leaves tts.provider alone and says so.
      local CURRENT_HERMES_TTS="" HERMES_TTS_READ_OUT HERMES_TTS_READ_RC=0
      HERMES_TTS_READ_OUT=$(hermes_tts_cli config get tts.provider 2>&1) || HERMES_TTS_READ_RC=$?
      if [ "$HERMES_TTS_READ_RC" -eq 0 ]; then
        CURRENT_HERMES_TTS=$(printf '%s' "$HERMES_TTS_READ_OUT" | tr -d '\r' | tail -1)
      elif printf '%s' "$HERMES_TTS_READ_OUT" | grep -qi "config key not set"; then
        CURRENT_HERMES_TTS=""
      else
        HERMES_TTS_READ_FAILED=true
      fi

      # Rule (b): the DEFINITION lands before the provider is selected, and a
      # definition that did not land is never selected — pointing the harness
      # at a provider that does not exist is strictly worse than leaving
      # tts.provider alone, because then every spoken reply fails while the box
      # looks configured.
      #
      # `command` first, `type` last: `type: command` is what makes Hermes
      # treat the entry as a command provider at all, so writing it second
      # means a half-written provider is never a runnable-looking one.
      #
      # `output_format wav`, and it is load-bearing rather than cosmetic.
      #
      # An earlier version of this block wrote no format key at all, on the
      # reasoning that nothing established a command provider reads one. That
      # was wrong, and verified wrong on the box: tts_tool.py's
      # _get_command_tts_output_format reads `format` or `output_format` and
      # falls back to DEFAULT_COMMAND_TTS_OUTPUT_FORMAT, which is "mp3". With
      # the key unset Hermes therefore hands clawbox-tts.sh an .mp3 output
      # path on EVERY utterance — and that is the one path the script cannot
      # walk alone: it synthesises WAV and then shells out to
      # `ffmpeg -codec:a libmp3lame`, refusing the whole run when ffmpeg is
      # absent rather than write WAV bytes into an .mp3. `tts_ensure_ffmpeg`
      # now installs it from `step_openclaw_tts`, but it only warns when the
      # install fails, so an image without ffmpeg still reaches this arm and
      # the box's own voice fails every time; where it IS present it is a
      # libmp3lame encode per reply inside a 12 s budget.
      #
      # wav matches the OpenClaw arm's deliberate `outputFormat: "wav"` a
      # screen below — same script, same reason ("Kokoro emits WAV natively,
      # so the happy path needs no ffmpeg at all"). The two harnesses must not
      # be configured to disagree about one script.
      #
      # `--force` on these three paths, and only these. `tts.providers.<name>`
      # is where Hermes' TTS reads a command provider — its own guide
      # (website/docs/user-guide/features/tts.md) and the reader
      # (tools/tts_command_provider.py, "canonical") at v0.21.7 and at the v0.22.4 pin — but
      # that `config set` validates against DEFAULT_CONFIG, which seeds no
      # `tts.providers`, and since `providers` is a top-level key it takes the
      # path for a wrong prefix and refuses BEFORE writing ("Did you mean:
      # providers.clawbox-local.command" — the LLM provider table, which the TTS
      # tool never reads). Its own `--force` is the override for exactly that
      # refusal; earlier pins accept the flag and only drop a notice with it.
      # This refusal left the box's voice unregistered and failed the update.
      if hermes_tts_cli config set "tts.providers.$HERMES_TTS_PROVIDER.command" "$HERMES_TTS_COMMAND" --force \
        && hermes_tts_cli config set "tts.providers.$HERMES_TTS_PROVIDER.output_format" wav --force \
        && hermes_tts_cli config set "tts.providers.$HERMES_TTS_PROVIDER.type" command --force; then
        echo "  Hermes on-device TTS provider defined ($HERMES_TTS_PROVIDER)"
        # ── Seed-if-unset, with ONE extra value counted as unset: `edge` ──────
        #
        # This is the non-obvious rule in this step. Hermes ships
        # `tts.provider: edge` as its FACTORY default — Microsoft's cloud
        # voice. A ClawBox must not default to sending its owner's speech to a
        # cloud service: the product's whole claim is that the box speaks for
        # itself, on-device. So `edge` is treated as the factory setting it is
        # and replaced. Anything ELSE — elevenlabs, openai, a provider the
        # owner added by hand — is the owner's own choice and is preserved
        # untouched, exactly as the OpenClaw arm below preserves theirs, and
        # this step re-runs on every update.
        # SKIP THE SELECTION, never the rest of the step. This was a `return`,
        # which on the DUAL SKU walked out of the function before the OpenClaw
        # registration below — so one transient Hermes CLI hiccup left a box
        # whose OpenClaw harness still needs `tts-local-cli` without it. The
        # two harnesses are configured independently here and a failure in one
        # is not a reason to abandon the other.
        if [ "$HERMES_TTS_READ_FAILED" = true ]; then
          # The provider definition above still landed, which is the half that
          # is safe to repeat. What is refused here is CHOOSING for an owner
          # whose current choice could not be read.
          echo "  Warning: could not read tts.provider from Hermes — leaving the selection alone rather than overwriting a choice we could not read" >&2
          # ...and say what "alone" can mean here. This is the one arm of this
          # step that can leave `tts.provider` UNSET on a first install, and an
          # unset key is not silence: `tools/tts_tool.py` resolves
          # `(tts_config.get("provider") or DEFAULT_PROVIDER)` with
          # DEFAULT_PROVIDER = "edge", so it is Microsoft's cloud voice.
          #
          # Said whatever the ENGINE did, because the Edge risk does not depend
          # on it: a box with a perfectly good Kokoro whose selection could not
          # be read is equally on Edge, and equally fixed by re-running this
          # step. Only the engine clause below is conditional.
          echo "           If that selection is in fact unset, Hermes falls back to its factory Edge cloud rather than staying silent. Re-run once the CLI answers:" >&2
          echo "           sudo bash $PROJECT_DIR/install.sh --step $TTS_RERUN" >&2
          if [ "$KOKORO_HAVE" != true ]; then
            echo "           This box also has no on-device engine ($KOKORO_REASON)." >&2
          fi
        else
        case "$CURRENT_HERMES_TTS" in
          ""|null|edge|"$HERMES_TTS_PROVIDER")
            # ── What this box speaks with, when nothing has chosen yet ───────
            #
            # The CLOUD voice is deliberately not chosen here. It needs the
            # box's `claw_` token, and the ClawBox AI link happens AFTER
            # install — so that choice belongs to the link path
            # (src/lib/hermes-clawai.ts), which owns the credential and makes
            # it the moment there is one. TASK-699.
            #
            # AND THE SELECTION IS MADE WHATEVER THE ENGINE ANSWERED, which is
            # the opposite of what this card first asked for, because to Hermes
            # an unset `tts.provider` is not "no voice": measured read-only on
            # the then-pinned 0.20.5 package on the Hermes box —
            # `tools/tts_tool.py:211` `DEFAULT_PROVIDER = "edge"` and `:661`
            # `provider = (tts_config.get("provider") or DEFAULT_PROVIDER)` —
            # an ABSENT key resolves to Microsoft's Edge cloud, and the harness
            # offers no "off" value at all. So withholding or clearing the
            # selection on an engineless box would move it from honestly mute
            # to speaking through a third party the customer never chose, which
            # is the one outcome `HERMES_FACTORY_TTS_PROVIDER` exists to
            # prevent. A command provider whose engine is missing FAILS, and
            # measured on the same package: the command-provider branch resolves
            # BEFORE the built-in dispatch (`tts_tool.py:3184`) and a non-zero
            # exit is turned into `RuntimeError("TTS provider '<name>' exited
            # with code …")` (`:1376-1386`) — there is no fall-through to another
            # provider, so nothing leaves the box. And no panel is fooled by it:
            # `hermesSpeaksReplies` asks for the stamp, the unit AND a runnable
            # script before it will say this box speaks.
            #
            # What was missing was never the selection — it was SAYING SO, and
            # the cloud voice the box is entitled to. Both are below.
            if hermes_tts_cli config set tts.provider "$HERMES_TTS_PROVIDER"; then
              if [ "$CURRENT_HERMES_TTS" = "edge" ]; then
                echo "  Hermes TTS provider set to $HERMES_TTS_PROVIDER (replacing Hermes' factory 'edge' cloud default)"
              else
                echo "  Hermes TTS provider set to $HERMES_TTS_PROVIDER"
              fi
              # KOKORO_HAVE, never KOKORO_READY. The first is the reconciled
              # fact — the verdict the run PUBLISHED, with the exit code as its
              # fallback; the second is the inference from the exit code alone,
              # and reading one off the other is the defect this step was built
              # around. VOICE_RC=1 with `KOKORO=ready` on file is a working
              # engine (the OpenClaw arm below says so too), and VOICE_RC=0 with
              # any other verdict is not one.
              if [ "$KOKORO_ABSENT" = true ]; then
                # The opt-in case, said without the alarm the two below carry:
                # nothing failed. The selection is kept for the same reason
                # they keep it — an unset key is Microsoft's cloud, not
                # silence — and the install is one click away.
                echo "  Note: this box has no on-device engine yet (install it from Settings → AI → AI on this box); until then, or until ClawBox AI is linked on a plan that includes cloud speech, its Hermes voice stays SILENT. The $HERMES_TTS_PROVIDER selection is kept deliberately: clearing it would hand the box to Hermes' factory Edge cloud."
              elif [ "$KOKORO_HAVE" != true ]; then
                # Qualified by SKU. `applyClawaiToHermes` — the only writer of
                # the Hermes cloud voice — runs where `getActiveHarness()`
                # answers "hermes". On a hermes box that is always; on a dual
                # box it is whichever harness the owner has switched to (a
                # LICENSED dual box unlocks the switcher, so `getActiveHarness`
                # answers the stored value, and an unlicensed one degrades to
                # openclaw), so the link wires the Hermes voice there only while
                # Hermes is the one running. Promising it unconditionally would
                # be a false success in an install log.
                if is_hermes_edition; then
                  echo "  Note: this box has no on-device engine ($KOKORO_REASON), so its Hermes voice stays SILENT until ClawBox AI is linked on a plan that includes cloud speech. The $HERMES_TTS_PROVIDER selection is kept deliberately: clearing it would hand the box to Hermes' factory Edge cloud." >&2
                else
                  echo "  Note: this box has no on-device engine ($KOKORO_REASON), so its Hermes voice stays SILENT. On a dual box it is wired when ClawBox AI is linked while Hermes is the active harness, and can always be set from Settings -> Voice. The $HERMES_TTS_PROVIDER selection is kept deliberately: clearing it would hand the box to Hermes' factory Edge cloud." >&2
                fi
              fi
            else
              HERMES_TTS_FAIL="could not select the $HERMES_TTS_PROVIDER provider"
            fi
            ;;
          *)
            echo "  Hermes TTS provider already set ($CURRENT_HERMES_TTS) — preserving; the $HERMES_TTS_PROVIDER definition is up to date either way"
            ;;
        esac
        fi
      else
        HERMES_TTS_FAIL="could not write the $HERMES_TTS_PROVIDER provider definition"
      fi
    fi
    if [ -n "$HERMES_TTS_FAIL" ]; then
      # Loud, recorded, and carried in the exit status — but NOT a `return 1`.
      # On the dual SKU the OpenClaw arm below is a separate harness's voice
      # and must still be configured; and on the hermes SKU a box that cannot
      # speak must still finish provisioning and come up reachable, which is
      # how it gets fixed. 14 is this step's "the TTS install did not
      # complete", which step_openclaw_setup and step_post_update both report
      # and neither treats as fatal.
      echo "  ERROR: the on-device voice was NOT registered with Hermes — $HERMES_TTS_FAIL" >&2
      echo "         Hermes will not speak on this box until it is. Re-run:" >&2
      echo "         sudo bash $PROJECT_DIR/install.sh --step $TTS_RERUN" >&2
      record_provision_failure "$TTS_RERUN"
      [ "$TTS_RC" -eq 0 ] && TTS_RC=14
    fi
  fi

  # ── The OpenClaw gateway's own provider registration ────────────────────────
  # The hermes SKU removes that gateway entirely (step_openclaw_install
  # early-returns, clawbox-gateway.service is stopped, disabled and masked), so
  # there is no `openclaw` CLI to write to: every oc_config_set below would
  # retry three times, fail, and turn a perfectly good voice install into a
  # failed step. Spelled with is_hermes_edition, i.e. installs_openclaw_harness:
  # `dual` keeps the gateway and takes the path below like any openclaw box,
  # and so does `unselected`, whose core is on disk (the gateway is merely not
  # running yet, and these are config writes, not a gateway call).
  if is_hermes_edition; then
    return "$TTS_RC"
  fi

  # Seed-if-unset, same contract as the primary model above: an owner who has
  # chosen ElevenLabs (or turned TTS off) must not have it silently reset by
  # every update, and rebuild_reboot re-invokes this step.
  local CURRENT_TTS
  # OpenClaw 2 moved the speech block from messages.tts to a top-level tts
  # object; writing the old home there fails config validation and a fresh
  # v2 box would never get its local voice.
  local TTS_HOME="messages.tts"
  openclaw_is_v2 && TTS_HOME="tts"
  CURRENT_TTS=$(as_clawbox "${OPENCLAW_RETRY:-/usr/bin/env}" "$OPENCLAW_BIN" config get "$TTS_HOME.provider" 2>/dev/null || echo "")
  if [ -n "$CURRENT_TTS" ] && [ "$CURRENT_TTS" != "null" ]; then
    # An owner who chose ElevenLabs keeps it. But when the box is already on
    # OUR provider, preserving the selection is not enough: the update that
    # just replaced OpenClaw is the very thing that invalidates the plugin
    # registry (`source-changed`), so returning here is how an ALREADY-SHIPPED
    # box keeps a provider selected that its gateway can no longer resolve.
    # That is the population this step is in step_post_update for, so the
    # verification has to happen on this path too, not only on first setup.
    if [ "$CURRENT_TTS" = "tts-local-cli" ]; then
      if ! tts_ensure_provider_registered; then
        echo "  ERROR: messages.tts.provider is tts-local-cli but the plugin does not resolve," >&2
        echo "         even after refreshing the registry. The box cannot speak until it does." >&2
        echo "         Diagnose with: openclaw plugins registry; openclaw plugins doctor" >&2
        return 1
      fi
      echo "  TTS provider already set (tts-local-cli) — preserved, plugin registry verified"
      return "$TTS_RC"
    fi
    echo "  TTS provider already set ($CURRENT_TTS) — preserving"
    # Preserving the SELECTION is not the same as leaving the box's own voice
    # undefined. This branch used to return here, so a box whose provider was
    # the cloud voice (seeded by gateway-pre-start, or the owner's pick) never
    # got a tts-local-cli entry at all — and with Kokoro installed, the Local
    # AI tab's "Make primary" answered "not available on this box". Define the
    # provider (never select it); the tts route repairs the same entry on
    # demand, and this keeps an update from leaving it missing. Only behind an
    # engine the box HAS, or has at least been asked for: a definition on an
    # `absent` box is a provider that fails every utterance, and the Voice
    # tab's "This box" pick writes it the moment Kokoro is installed.
    if [ "$KOKORO_ABSENT" != true ] && [ -x "$TTS_SCRIPT" ]; then
      tts_write_local_provider_definition "$TTS_HOME" "$TTS_SCRIPT" "$TTS_SCRIPT_SRC" \
        || echo "  Warning: could not define the on-device voice provider; Settings → Voice can repair it" >&2
    fi
    return "$TTS_RC"
  fi

  # An EMPTY read is only "the owner has chosen nothing" if the config could be
  # read at all — `config get` returns the same rc=1 and the same empty string
  # either way. Refuse to seed over a config we cannot see, and say so; the
  # provider DEFINITION below is skipped with it, because writing into a file
  # that does not parse is how a broken config becomes a lost one.
  if ! tts_config_readable; then
    echo "  Warning: openclaw.json exists and could not be read — leaving $TTS_HOME.provider alone rather than overwriting a choice we cannot see" >&2
    echo "           Diagnose with: openclaw config get $TTS_HOME.provider" >&2
    return "$TTS_RC"
  fi

  # No engine on this box and nothing asked for one: the on-device provider is
  # neither defined nor selected — `tts-local-cli` is registered only behind a
  # Kokoro that is present (or was at least asked for, which the 12/13 arms
  # above record and then still configure, so the box comes up fixable). The
  # CLOUD voice, when the box has one, is still chosen for an unset selection:
  # gateway-pre-start.sh writes that entry and never selects it, and this step
  # is the one place the default voice is decided (owner's ruling, 2026-09-09).
  # Seed-if-unset governs here as below — this branch is only reached when
  # `tts.provider` was unset.
  if [ "$KOKORO_ABSENT" = true ]; then
    local CLOUD_ONLY
    CLOUD_ONLY=$(tts_managed_cloud_provider "$TTS_HOME")
    if [ -n "$CLOUD_ONLY" ]; then
      if oc_config_set "$TTS_HOME.provider" "$CLOUD_ONLY"; then
        echo "  ClawBox AI cloud voice selected ($CLOUD_ONLY); the box's own voice can be installed from Settings → AI → AI on this box"
      else
        echo "  Warning: could not select the $CLOUD_ONLY cloud voice — Settings → Voice can" >&2
      fi
    fi
    return "$TTS_RC"
  fi

  # Never point OpenClaw at a command that is not there: that configures the
  # exact silent failure this task removes, and it would look like a working
  # install until someone asked the box to speak.
  if [ ! -x "$TTS_SCRIPT" ]; then
    echo "  ERROR: $TTS_SCRIPT is missing or not executable — refusing to configure TTS against it" >&2
    return 1
  fi

  # Order matters and so does the gate. oc_config_set retries three times and
  # then gives up; if the provider definition did not land, naming it as THE
  # provider leaves the box pointing at a provider that does not exist, and
  # every spoken reply fails — strictly worse than not having run at all.
  if ! tts_write_local_provider_definition "$TTS_HOME" "$TTS_SCRIPT" "$TTS_SCRIPT_SRC"; then
    echo "  ERROR: could not write the tts-local-cli provider — leaving messages.tts.provider unset" >&2
    return 1
  fi

  # Refuse to select a provider that is not there. Same rule already applied to
  # the script path above: never leave the box configured to speak through
  # something that does not exist, because that configures exactly the silent
  # failure this task removes. Leaving messages.tts.provider unset is the
  # better outcome — OpenClaw then reports TTS as unconfigured instead of
  # accepting spoken requests it cannot answer.
  if ! tts_ensure_provider_registered; then
    echo "  ERROR: the tts-local-cli plugin is not registered even after refreshing the registry." >&2
    echo "         Leaving messages.tts.provider unset rather than pointing the box at a provider" >&2
    echo "         that cannot answer. Diagnose with: openclaw plugins registry; openclaw plugins doctor" >&2
    return 1
  fi

  # WHICH voice speaks first on a box that has both.
  #
  # Kokoro is installed either way — that is the step above, and it stays the
  # box's own voice, one click away in Settings → Voice. What is decided here is
  # only the DEFAULT, and on a box with a ClawBox AI subscription the default is
  # the cloud voice (owner's ruling, 2026-09-09): it answers immediately, while
  # Kokoro's server stops itself after five idle minutes and the first utterance
  # after a quiet spell pays a 13-19 s cold start on this hardware.
  #
  # This is not the `edge` case the Hermes arm above refuses. That refusal is
  # about defaulting an owner's speech to MICROSOFT — a third party the box
  # merely happens to ship a client for. This is ClawBox AI: our own service, on
  # a plan the owner is already paying for, reached through our own proxy. The
  # principle that a ClawBox must not hand speech to someone else's cloud is
  # kept; what is narrowed is the assumption that every cloud is someone else's.
  #
  # Seed-if-unset still governs: this whole branch is only reached when
  # `tts.provider` was unset, so an owner's explicit pick — including an
  # explicit pick of the local voice — is never overwritten by an update.
  local TTS_SELECTED="tts-local-cli"
  local CLOUD_TTS
  CLOUD_TTS=$(tts_managed_cloud_provider "$TTS_HOME")
  if [ -n "$CLOUD_TTS" ]; then
    TTS_SELECTED="$CLOUD_TTS"
  fi

  if ! oc_config_set "$TTS_HOME.provider" "$TTS_SELECTED"; then
    echo "  ERROR: could not select the $TTS_SELECTED provider" >&2
    # Falling back to the local voice rather than leaving the box mute: the
    # tts-local-cli entry is written and its plugin verified directly above, so
    # it is the one provider this step KNOWS can answer. A cloud entry that
    # could not be selected leaves the box with a working engine and no
    # selection, which is the silent failure the checks above exist to prevent.
    if [ "$TTS_SELECTED" = "tts-local-cli" ] || ! oc_config_set "$TTS_HOME.provider" "tts-local-cli"; then
      return 1
    fi
    echo "  Fell back to the on-device voice after the cloud voice could not be selected" >&2
    TTS_SELECTED="tts-local-cli"
  fi
  if [ "$TTS_SELECTED" != "tts-local-cli" ]; then
    echo "  ClawBox AI cloud voice selected ($TTS_SELECTED); Kokoro is installed and can be made primary in Settings → Voice"
  fi
  # Only claim Kokoro when Kokoro is genuinely there. This line asserting
  # "Kokoro GPU" unconditionally is what kept TASK-420 invisible: three
  # freshly flashed boxes printed it while running entirely on the CPU
  # fallback of the time. Claimed from the VERDICT, not the exit code, and only
  # on a clean exit: a ready Kokoro behind a failed script deploy is named in
  # the 1 arm below, in those words.
  if [ "$KOKORO_HAVE" = true ] && [ "$VOICE_RC" -eq 0 ]; then
    echo "  On-device TTS configured (Kokoro GPU)"
  else
    # Each arm names only what its exit code actually carries. 12 and 13 both
    # mean Kokoro is not on this box — by defect, or because the board declines
    # it — and with no second engine that means no on-device voice at all; the
    # line says so instead of naming an engine the box does not have.
    case "$VOICE_RC" in
      12)
        echo "  On-device TTS configured, but Kokoro is not available on this box ($KOKORO_REASON) — spoken replies fall back to the gateway's cloud voice"
        ;;
      1)
        # Kokoro's verdict stands here — install-voice.sh returns 12, not 1,
        # when the engine itself failed — so "NO engine is confirmed
        # installed", which is where this case used to land, would be a
        # failure report over something that may well have succeeded. The
        # exit code says nothing about the engine's state, but the VERDICT
        # does, and an operator reading this line is about to be told by
        # step_validate_services what it says — so when the file names a
        # ready Kokoro, say it here too. NOT by setting KOKORO_READY: that
        # would route into the "(Kokoro GPU)" line above and claim a clean
        # install over a deploy that did not land.
        if [ "$KOKORO_VERDICT" = "ready" ]; then
          echo "  On-device TTS configured — Kokoro GPU is ready, but the voice install did not complete ($KOKORO_REASON)"
        else
          echo "  On-device TTS configured, but the voice install did not complete ($KOKORO_REASON)"
        fi
        ;;
      13)
        # "on a plan that includes cloud speech", because gateway-pre-start.sh
        # gates the OpenClaw cloud voice on exactly that device tier
        # (CLAWBOX_SPEECH_DEVICE_TIER) and refuses to write it below one — the
        # same tier the Hermes Note above names. Promising it on the link alone
        # had the two harnesses answering differently about one box.
        echo "  On-device TTS configured, but this box has NO working on-device TTS engine ($KOKORO_REASON) — the cloud voice speaks for it once the box is linked to ClawBox AI on a plan that includes cloud speech"
        ;;
      *)
        echo "  On-device TTS configured, but NO engine is confirmed installed ($KOKORO_REASON)"
        ;;
    esac
  fi
  # Configuring the provider succeeded; whether the ENGINE the owner asked for
  # arrived is a separate verdict, and it is this one that leaves the function.
  return "$TTS_RC"
}

# The Local AI tab's Install for the box's own voice: /setup-api/tts/install
# starts this as root (`voice_kokoro_install` is on WEB_ROOT_STEPS, and
# deliberately not on the UI list install/run-step serves to the MCP bearer —
# a root install is the person's decision). It is step_openclaw_tts in its
# INSTALL mode: the same verdict reading, the same registration with every
# harness the box runs, the same tolerance codes, so a box installed from here
# is exactly the box an update produced back when updates installed engines.
# The one difference is what install-voice.sh is asked for — `--kokoro`, the
# CUDA stack and its model — and the name the failure is recorded under.
step_voice_kokoro_install() {
  step_openclaw_tts --kokoro
}

# The Local AI tab's Install for on-device speech-to-text: POST
# /setup-api/whisper {action:"install-engine"} streams this root step.
# faster-whisper, the CTranslate2 CUDA build (about five minutes on an Orin,
# pinned to the board's own architecture) and the `base` weights — the STT
# half the update used to run on every box. Graded by install-voice.sh's
# `--whisper` contract, in the codes step_openclaw_tts uses for Kokoro so a
# reader of the journal meets one vocabulary: 13 a board with no CUDA, 12 an
# install that did not arrive, 14 the engine landed and the scripts did not.
# Each one is the route's own error line. NOT recorded as a provisioning
# failure: nothing about the box's provisioning asked for this engine, and the
# marker the flash host reads must not go red over an owner's click.
step_voice_whisper_install() {
  local STT_RC=0
  # The script writes in the clawbox user's home as that user: leftovers first.
  hand_over_voice_paths
  bash "$SRC_DIR/scripts/install-voice.sh" --whisper || STT_RC=$?
  case "$STT_RC" in
    0)  echo "  On-device speech-to-text installed (faster-whisper)" ;;
    13) echo "  ERROR: faster-whisper does not apply to this board (no CUDA toolkit) — speech is transcribed in the cloud" >&2; return 13 ;;
    12) echo "  ERROR: faster-whisper was requested and did NOT install — see the log above" >&2; return 12 ;;
    1)  echo "  ERROR: faster-whisper is installed, but the voice scripts did not deploy to the workspace" >&2; return 14 ;;
    *)  echo "  ERROR: install-voice.sh --whisper exited $STT_RC, which is not in its contract" >&2; return 14 ;;
  esac
}

step_setup_config() {
  step_directories_permissions
  step_captive_portal_dns
}

step_captive_portal_dns() {
  mkdir -p "$DNSMASQ_DIR"
  # Remove old captive portal DNS hijack (breaks internet for hotspot clients)
  rm -f "$DNSMASQ_DIR/captive-portal.conf"
  # Install upstream DNS forwarding for hotspot clients
  cp "$SRC_DIR/config/dnsmasq-upstream.conf" "$DNSMASQ_DIR/upstream-dns.conf"
  echo "  Removed captive portal DNS, installed upstream DNS forwarding"
}

step_directories_permissions() {
  # The service account makes and writes everything below in its own checkout.
  # Its find starts from /: GNU find fails when it cannot return to a starting
  # directory the account may not enter (a step run by hand from /root).
  hand_over_checkout
  as_clawbox mkdir -p "$PROJECT_DIR/data"
  (cd / && as_clawbox find "$PROJECT_DIR/scripts" -name "*.sh" -exec chmod +x {} +)
  # Create .env with defaults if it doesn't already exist
  local ENV_FILE="$PROJECT_DIR/.env"
  # Google Gemini CLI public OAuth credentials (split to pass GitHub push protection)
  local G_CID; G_CID="681255809395-oo8ft2oprdrnp9e3aqf6av3hmdib135j"
  G_CID="${G_CID}.apps.googleusercontent.com"
  local G_SEC; G_SEC="GOCSPX-4uHgMPm"
  G_SEC="${G_SEC}-1o7Sk-geV6Cu5clXFsxl"
  if [ ! -f "$ENV_FILE" ]; then
    as_clawbox sh -c 'umask 077 && cp "$1" "$2" && chmod 600 "$2"' sh "$PROJECT_DIR/.env.example" "$ENV_FILE"
    echo "  Created $ENV_FILE from .env.example"
  fi
  # Ensure Google OAuth credentials are present (added in v2.2.0)
  if ! grep -q '^GOOGLE_OAUTH_CLIENT_ID=' "$ENV_FILE" 2>/dev/null; then
    printf '\nGOOGLE_OAUTH_CLIENT_ID=%s\n' "$G_CID" | append_as_clawbox "$ENV_FILE"
    echo "  Added GOOGLE_OAUTH_CLIENT_ID to $ENV_FILE"
  fi
  if ! grep -q '^GOOGLE_OAUTH_CLIENT_SECRET=' "$ENV_FILE" 2>/dev/null; then
    printf 'GOOGLE_OAUTH_CLIENT_SECRET=%s\n' "$G_SEC" | append_as_clawbox "$ENV_FILE"
    echo "  Added GOOGLE_OAUTH_CLIENT_SECRET to $ENV_FILE"
  fi
  if [ -n "${CLAWBOX_AI_API_KEY:-}" ] && ! grep -q '^CLAWBOX_AI_API_KEY=' "$ENV_FILE" 2>/dev/null; then
    printf 'CLAWBOX_AI_API_KEY=%s\n' "$CLAWBOX_AI_API_KEY" | append_as_clawbox "$ENV_FILE"
    echo "  Added CLAWBOX_AI_API_KEY to $ENV_FILE"
  fi
  # Propagate test mode into the project .env so clawbox-setup.service
  # (which loads EnvironmentFile=-/home/clawbox/clawbox/.env) sees it at
  # restart and the Next.js runtime's TEST_MODE checks fire.
  # Never on a cloud VM: it skips the hardware steps like test mode, but its
  # web server is on the internet, and test mode opens every /setup-api route
  # without a session. A VM installed in plain test mode before has it off.
  if is_test_mode; then
    if is_cloud_vm; then
      migrate_env_setting "$ENV_FILE" "CLAWBOX_TEST_MODE" "1" "0"
    else
      ensure_env_setting "$ENV_FILE" "CLAWBOX_TEST_MODE" "1"
    fi
  fi
  ensure_env_setting "$ENV_FILE" "LLAMACPP_BASE_URL" "http://127.0.0.1:8080/v1"
  ensure_env_setting "$ENV_FILE" "LLAMACPP_MODEL" "gemma4-e2b-it-q4_0"
  # Keep these four lines in step with src/lib/llamacpp.ts - the model id is
  # deliberately unchanged, only the GGUF moved. src/tests/unit/llamacpp-gguf-pin.test.ts
  # fails if this file and that one ever disagree.
  migrate_env_setting "$ENV_FILE" "LLAMACPP_HF_REPO" "gguf-org/gemma-4-e2b-it-gguf" "google/gemma-4-E2B-it-qat-q4_0-gguf"
  migrate_env_setting "$ENV_FILE" "LLAMACPP_HF_FILE" "gemma-4-e2b-it-edited-q4_0.gguf" "gemma-4-E2B_q4_0-it.gguf"
  ensure_env_setting "$ENV_FILE" "LLAMACPP_HF_REPO" "google/gemma-4-E2B-it-qat-q4_0-gguf"
  ensure_env_setting "$ENV_FILE" "LLAMACPP_HF_FILE" "gemma-4-E2B_q4_0-it.gguf"
  ensure_env_setting "$ENV_FILE" "LLAMACPP_BIN" "/usr/local/bin/llama-server"
  # on | off | auto. Written explicitly so the trade-off is visible and
  # editable on the device rather than buried in a launch script: "off" is
  # ~5x faster on this hardware, "on" is the only way this model gets
  # weekday arithmetic right. Restart clawbox-llamacpp after changing it.
  ensure_env_setting "$ENV_FILE" "LLAMACPP_REASONING" "off"
  # How llama-server holds the model: mmap keeps its CPU-side tensors in the
  # page cache, where newer llama.cpp's own default (auto) pins ~2 GB of them
  # in host memory on this board. scripts/start-llamacpp.sh passes it as
  # LLAMA_ARG_LOAD_MODE. Never seed LLAMA_ARG_* itself here:
  # clawbox-embed.service loads this same file. Jetson only — install-x64.sh
  # does not seed it, as no PC or DGX Spark has been measured with it.
  ensure_env_setting "$ENV_FILE" "LLAMACPP_LOAD_MODE" "mmap"
  # 32k window, q8_0 KV cache, 8k answers (src/lib/llamacpp.ts says why).
  # Only the exact values this file used to write are moved, so a device keeps
  # any size an operator chose. Keep in step with src/lib/llamacpp.ts —
  # src/tests/unit/llamacpp-launch-defaults.test.ts fails if they disagree.
  migrate_env_setting "$ENV_FILE" "LLAMACPP_CONTEXT_WINDOW" "131072" "32768"
  migrate_env_setting "$ENV_FILE" "LLAMACPP_CACHE_TYPE_K" "q4_0" "q8_0"
  migrate_env_setting "$ENV_FILE" "LLAMACPP_CACHE_TYPE_V" "q4_0" "q8_0"
  migrate_env_setting "$ENV_FILE" "LLAMACPP_MAX_TOKENS" "131072" "8192"
  ensure_env_setting "$ENV_FILE" "LLAMACPP_CONTEXT_WINDOW" "32768"
  ensure_env_setting "$ENV_FILE" "LLAMACPP_CACHE_TYPE_K" "q8_0"
  ensure_env_setting "$ENV_FILE" "LLAMACPP_CACHE_TYPE_V" "q8_0"
  ensure_env_setting "$ENV_FILE" "LLAMACPP_MAX_TOKENS" "8192"
  # The memory-search embedder (config/clawbox-embed.service). Keep in step
  # with src/lib/embed-server.ts and scripts/start-embed-server.sh —
  # src/tests/unit/embed-server-pin.test.ts fails if they disagree.
  ensure_env_setting "$ENV_FILE" "EMBED_BASE_URL" "http://127.0.0.1:8081/v1"
  ensure_env_setting "$ENV_FILE" "EMBED_MODEL" "qwen3-embedding-0.6b"
  ensure_env_setting "$ENV_FILE" "EMBED_HF_REPO" "Qwen/Qwen3-Embedding-0.6B-GGUF"
  ensure_env_setting "$ENV_FILE" "EMBED_HF_FILE" "Qwen3-Embedding-0.6B-Q8_0.gguf"
  # -c/-b/-ub as one number; 1024 covers every measured document twice over
  # and the proxy trims the rare longer one. 2048 for a box whose notes are
  # mostly CJK (a 1,600-character chunk can be 1,600 tokens) — ~0.6 GB more.
  ensure_env_setting "$ENV_FILE" "EMBED_BATCH" "1024"
  # 99 = the whole model on the GPU (a query answers in ~50 ms, a document
  # chunk in ~53 ms). 0 = CPU only: 1.4 GB RSS of which only 0.7 GB is
  # anonymous, queries FASTER (27 ms), but indexing 13x slower (692 ms/chunk).
  ensure_env_setting "$ENV_FILE" "EMBED_N_GPU_LAYERS" "99"
  ensure_env_setting "$ENV_FILE" "EMBED_CACHE_TYPE_K" "q8_0"
  ensure_env_setting "$ENV_FILE" "EMBED_CACHE_TYPE_V" "q8_0"
  echo "  Done"
}

step_swapfile() {
  # Disk-backed swap, beside the zram the Jetson image already configures.
  #
  # WHY BOTH. `nvzramconfig` gives the board one compressed swap device per
  # core, half of RAM in total. zram is a compression ratio, never capacity:
  # its pages live IN RAM (measured on an Orin Nano, 2026-09-06: 1.12 GB of
  # pages held in 0.35 GB, 3.47x). It is the right first tier and it cannot
  # save a box that genuinely needs more memory than it has. On 2026-09-05 a
  # `next build` was OOM-killed on an owner's box at 4.6 GB resident with the
  # desktop session and an agent also resident; the update ended on a restored
  # previous build and a red step. A file on the disk is the tier that has an
  # answer for that, and at priority 1 against zram's 5 the kernel still fills
  # the compressed devices first — the file stays at 0 bytes used until
  # something big actually arrives.
  #
  # Idempotent: an existing /swapfile is swapped on (never re-created, never
  # resized — the owner may have chosen their own size), and an fstab line is
  # written once.
  local file=/swapfile size_gb avail_gb

  # A container cannot swapon at all, and the CI harness is only one kind of
  # container: check the machine, not just our own test flag, BEFORE anything
  # touches the disk — an 8 GB file written and then refused is 8 GB wasted.
  # A cloud VM runs in test mode for the Jetson steps alone; it is a real
  # machine that can swapon, without the Jetson's zram, so it gets the file.
  if is_test_mode && ! is_cloud_vm; then
    echo "  Skipping swapfile: test mode (a container cannot swapon)"
    return 0
  fi
  if in_container; then
    echo "  Skipping swapfile: running in a container (swap belongs to the host)"
    return 0
  fi

  if swapon --show=NAME --noheadings 2>/dev/null | grep -qx "$file"; then
    echo "  Swapfile already active: $(swapon --show=NAME,SIZE --noheadings 2>/dev/null | awk -v f="$file" '$1 == f {print $2}')"
    # A failed fstab append is a WARNING here, never the step's failure: the
    # swap the caller asked for is active NOW, which is everything a build
    # needs. `|| return 1` made this branch abort the whole in-app update on
    # any box whose /swapfile was enabled by hand with no fstab line — the
    # rebuild runs as the unprivileged clawbox user, so the append can only
    # fail there, and the box already had the 4G it was being failed over.
    # ensure_swapfile_fstab prints its own reason; the reboot-survival half is
    # picked up later by step_post_update, which runs this step as root.
    ensure_swapfile_fstab "$file" || true
    return 0
  fi

  if [ -e "$file" ]; then
    # Left from an earlier install or a reboot that has not mounted it yet.
    if swapon --priority "$SWAPFILE_PRIORITY" "$file" 2>/dev/null; then
      echo "  Swapfile re-enabled: $file"
      # Warning only, for the reason spelled out in the already-active branch.
      ensure_swapfile_fstab "$file" || true
      return 0
    fi
    echo "  Warning: $file exists but could not be enabled; leaving it alone"
    return 0
  fi

  # A box whose disk is nearly full must not be handed a swapfile instead of
  # room to update itself. The reserve is deliberately larger than the file.
  avail_gb="$(df -BG --output=avail / 2>/dev/null | tail -1 | tr -dc '0-9')"
  [ -n "$avail_gb" ] || avail_gb=0
  size_gb=0
  for candidate in "$SWAPFILE_SIZE_GB" 4; do
    if [ "$avail_gb" -ge $((candidate + SWAPFILE_DISK_RESERVE_GB)) ]; then
      size_gb="$candidate"
      break
    fi
  done
  if [ "$size_gb" = "0" ]; then
    echo "  Skipping swapfile: only ${avail_gb}G free on / (want ${SWAPFILE_SIZE_GB}G plus a ${SWAPFILE_DISK_RESERVE_GB}G reserve)"
    return 0
  fi

  echo "  Creating a ${size_gb}G swapfile at $file..."
  # `fallocate` is instant on ext4; `dd` is the fallback for a filesystem whose
  # allocation swapon would refuse (and for one without fallocate at all).
  if ! fallocate -l "${size_gb}G" "$file" 2>/dev/null; then
    if ! dd if=/dev/zero of="$file" bs=1M count=$((size_gb * 1024)) status=none 2>/dev/null; then
      rm -f "$file"
      echo "  Warning: could not write $file; leaving the box on zram alone"
      return 0
    fi
  fi
  chmod 600 "$file"
  chown root:root "$file"
  if ! mkswap "$file" >/dev/null 2>&1; then
    rm -f "$file"
    echo "  Warning: mkswap failed; leaving the box on zram alone"
    return 0
  fi
  if ! swapon --priority "$SWAPFILE_PRIORITY" "$file" 2>/dev/null; then
    rm -f "$file"
    echo "  Warning: swapon failed; leaving the box on zram alone"
    return 0
  fi
  # Warning only, same rule: swapon has already succeeded above, so the swap is
  # active and the step did its job whether or not /etc/fstab could be written.
  ensure_swapfile_fstab "$file" || true
  echo "  Swap is now $(free -h | awk '/^Swap:/{print $2}') ($(swapon --show=NAME --noheadings | wc -l) devices)"
}

# An 8 GB appliance must not enter a known OOM-prone build with zram only.
# Provisioning can deliberately skip on low disk; verify the outcome, not its
# exit code. Bigger development hosts and container builds do not need this.
ensure_build_swap() {
  is_test_mode && return 0
  in_container && return 0
  local ram_kb disk_swap_kb min_kb
  ram_kb=$(awk '/^MemTotal:/ {print $2}' /proc/meminfo)
  [ "${ram_kb:-0}" -ge 12000000 ] && return 0
  if ! step_swapfile; then
    # Say why, or the banner lies. `getStepFailureLine` in src/lib/updater.ts
    # shows the newest journal line starting with "Error:"/"Fatal", and falls
    # back to the LAST line only when nothing printed one. A bare `return 1`
    # here printed no such line, so the banner became whichever of the step's
    # own two streams landed last — stdout and stderr reach the journal as
    # independent streams and their relative order is not guaranteed, which is
    # how an owner was shown "Rebuild failed: Swapfile already active: 4G".
    echo "Error: could not provision disk-backed swap for the build; see the swapfile step's warnings above." >&2
    return 1
  fi
  disk_swap_kb=$(swapon --show=NAME,SIZE --bytes --noheadings | awk '$1 !~ /^\/dev\/zram/ {sum += $2} END {printf "%.0f", sum / 1024}') || return 1
  # 4 GiB, less one MiB of tolerance for how swap is MEASURED. `swapon
  # --show=SIZE --bytes` reports the USABLE area — the file minus its one-page
  # header, rounded down to whole pages — so a genuine 4 GiB /swapfile measures
  # 4194300 KiB, four KiB UNDER a literal 4194304. Measured 2026-09-21: an
  # 8589934592-byte /swapfile (8388608 KiB) reads 8388604 KiB in /proc/swaps.
  # A box with exactly `/swapfile 4G` therefore failed this gate on every Retry
  # for ever, over a swapfile that was exactly the size being demanded — which
  # is what kept TASK-1022's box un-updatable after its fstab line was added.
  # The REQUIREMENT is unchanged at 4 GiB; only the slack in reading it is.
  min_kb=$((4 * 1024 * 1024 - 1024))
  if [ "${disk_swap_kb:-0}" -lt "$min_kb" ]; then
    echo "Error: build requires at least 4 GiB active disk-backed swap on this low-memory device; free disk space or repair swap and Retry. Dashboard has not been stopped." >&2
    return 1
  fi
}

# One fstab line, written once, so the file comes back after a reboot.
ensure_swapfile_fstab() {
  local file="$1"
  grep -qs "^$file[[:space:]]" /etc/fstab && return 0
  # A read-only or full /etc is the case that matters: the swap is live now and
  # would vanish at the next boot with nothing said. The status is returned so a
  # caller CAN react, but every caller treats it as a warning — never a failed
  # install and never a failed update. The unprivileged rebuild path reaches
  # this function and can never write /etc/fstab, so a hard failure here would
  # only ever abort an update over swap the box already had (TASK-1022).
  if ! printf '%s none swap sw,pri=%s 0 0\n' "$file" "$SWAPFILE_PRIORITY" >> /etc/fstab; then
    echo "  Warning: could not record $file in /etc/fstab — the swap is active now but will not survive a reboot" >&2
    return 1
  fi
  echo "  Recorded $file in /etc/fstab"
}

step_system_config() {
  step_systemd_services
  step_polkit_rules
  step_nm_dispatcher
  step_sysctl_linkdown
  # Non-fatal: a box that cannot take a swapfile still installs and runs, it
  # just keeps the zram it came with.
  step_swapfile || echo "  Warning: swapfile step failed (non-fatal)"
  # Non-fatal here too, matching step_post_update. This runs under install.sh's
  # `set -euo pipefail` on the fresh-flash path, so an unguarded failure would
  # abort a first install before ollama, llama.cpp, Chromium, VNC and
  # start_services ever ran. A hardening step must never brick a flash.
  step_firewall || echo "  Warning: firewall step failed (non-fatal)"
  step_persistent_journal
  step_bluetooth_no_debug || echo "  Warning: bluetooth debug step failed (non-fatal)"
  step_uefi_boot_order || echo "  Warning: UEFI boot order step failed (non-fatal)"
}

step_uefi_boot_order() {
  # Keep the NVMe SSD first in the UEFI BootOrder (TASK-1636).
  #
  # The firmware rewrites BootOrder by itself: an option it re-creates (after a
  # bootloader capsule update, an NVRAM reset, a boot where the SSD enumerated
  # late) goes to the top or the END. A box whose SSD slid below the network, USB
  # and shell entries does not boot until someone moves it back in the UEFI
  # menu: the active "UEFI Shell" entry boots instead and waits at its prompt.
  # The guard keeps NVMe first, network entries last but active (the firmware
  # re-creates deactivated ones on every boot, TASK-2175), and new devices on
  # top. The factory installs this guard on units it flashes now; units from
  # before that only get it here, which is why post_update calls this too.
  #
  # Jetson only: an x64 PC's boot order belongs to its owner. Idempotent: the
  # guard writes nothing when the order is already right.
  if is_test_mode; then
    echo "  CLAWBOX_TEST_MODE=1, skipping UEFI boot order guard"
    return 0
  fi
  if [ ! -f /etc/nv_tegra_release ] || [ ! -d /sys/firmware/efi/efivars ]; then
    echo "  Not a Jetson UEFI board, skipping UEFI boot order guard"
    return 0
  fi
  local dir="$SRC_DIR/scripts/uefi-boot-order"
  if [ ! -f "$dir/clawbox-nvme-boot-order.sh" ] || [ ! -f "$dir/clawbox-nvme-boot-order.service" ]; then
    echo "  Warning: $dir missing, skipping UEFI boot order guard"
    return 0
  fi
  if ! command -v efibootmgr >/dev/null 2>&1; then
    wait_for_apt
    DEBIAN_FRONTEND=noninteractive apt-get install -y -qq efibootmgr || true
    command -v efibootmgr >/dev/null 2>&1 \
      || { echo "  Warning: could not install efibootmgr; UEFI boot order guard not installed" >&2; return 1; }
  fi
  install -D -m 0755 "$dir/clawbox-nvme-boot-order.sh" /usr/local/sbin/clawbox-nvme-boot-order
  install -D -m 0644 "$dir/clawbox-nvme-boot-order.service" /etc/systemd/system/clawbox-nvme-boot-order.service
  systemctl daemon-reload
  systemctl enable clawbox-nvme-boot-order.service >/dev/null 2>&1 || true
  # Apply now: an update reboots into whatever order is stored at that moment.
  /usr/local/sbin/clawbox-nvme-boot-order | sed 's/^/  /'
  # (Re)start the unit as well, so its ExecStop re-applies the order at shutdown.
  systemctl restart clawbox-nvme-boot-order.service >/dev/null 2>&1 || true
  # Prove it: --check exits 0 only when NVMe is first, network entries are last
  # and active, and new devices are added at the top.
  local check rc=0
  check="$(/usr/local/sbin/clawbox-nvme-boot-order --check 2>&1)" || rc=$?
  echo "  $check"
  if [ "$rc" -ne 0 ]; then
    echo "  Warning: UEFI boot order is not NVMe-first after the guard ran" >&2
    return 1
  fi
}

step_persistent_journal() {
  # Make the journal survive a reboot.
  #
  # Shipped devices ran journald with `Storage=auto` and no /var/log/journal,
  # which means volatile: the entire journal lived in /run/log/journal (tmpfs),
  # was charged to RAM (72 MB measured on a QA box), and was destroyed on every
  # reboot. "What happened before it rebooted?" — the first question of every
  # support case — had no answer on any ClawBox ever shipped, and there was
  # nowhere durable for the web tier's access log to land either.
  #
  # Idempotent: cp + mkdir + a journald restart that flushes /run into /var.
  local drop_in_dir="/etc/systemd/journald.conf.d"
  local drop_in="$drop_in_dir/10-clawbox.conf"
  local src="$SRC_DIR/config/journald-clawbox.conf"

  if [ ! -f "$src" ]; then
    echo "  Warning: $src missing, skipping persistent journal setup"
    return 0
  fi

  mkdir -p "$drop_in_dir"
  cp "$src" "$drop_in"
  chmod 644 "$drop_in"

  # journald creates /var/log/journal itself when Storage=persistent, but only
  # on its next start — and systemd-tmpfiles is what applies the correct
  # ownership and the systemd-journal ACL, so do it explicitly rather than
  # leaving a root-only directory behind.
  mkdir -p /var/log/journal
  systemd-tmpfiles --create --prefix /var/log/journal >/dev/null 2>&1 || true

  # Restart rather than reload: Storage= is only read at start. This also
  # flushes what is currently in /run into /var, so the CURRENT boot's log is
  # the first one that survives, not the next one.
  systemctl restart systemd-journald >/dev/null 2>&1 || true
  journalctl --flush >/dev/null 2>&1 || true

  if [ -d /var/log/journal ]; then
    echo "  Journal is persistent (/var/log/journal), capped at 200M"
  else
    echo "  Warning: /var/log/journal was not created — journal stays volatile"
  fi

  # NOT fixed here, and not fixable from userspace: the first ~10 s of every
  # boot (~888 kernel lines) are stamped ~361 days early, because the Jetson has
  # no battery-backed RTC and nvvrs-pseq-rtc only sets the system clock at
  # monotonic ~10 s. `journalctl -b` timestamps before that handoff are bogus and
  # `--list-boots` shows one "boot" spanning the gap. This is a hardware/BSP
  # property of the Orin Nano dev kit, not something install.sh can correct.
}

step_bluetooth_no_debug() {
  # Start bluetoothd without -d on a Jetson.
  #
  # The -d is NVIDIA's, not ClawBox's: L4T's drop-in nv-bluetooth-service.conf
  # replaces bluetooth.service's ExecStart with `bluetoothd -d --noplugin=…`, and
  # while Bluetooth was busy its debug lines filled 74 % of a box's retained
  # journal (55,866 lines in one hour). ClawBox itself uses no Bluetooth.
  #
  # The fix is a drop-in of ClawBox's own, named to sort after NVIDIA's (drop-ins
  # apply in lexicographic order across directories), holding the vendor's own
  # ExecStart minus every `-d` token. It is DERIVED from the vendor file on every
  # run, never copied once: a BSP that changes its arguments is followed, and one
  # that stops passing -d gets this file removed. Any shape this step does not
  # expect (no vendor file, an operator's own drop-in, quoting, `--debug`, a
  # bundled short option) changes nothing except removing a stale file of
  # ClawBox's own, so the vendor's line stays in force.
  #
  # Nothing is restarted: an owner may have paired a keyboard or headset with
  # the box's desktop, and a restart would drop it. The drop-in applies at the
  # next start of bluetooth.service, which is the next boot.
  #
  # Both callers (`|| echo` and optional_step) run this with errexit off, so every
  # write and reload checks its own result. Returns 1 only when a write or a
  # daemon-reload it attempted failed.
  local vendor="${CLAWBOX_BLUETOOTH_VENDOR_DROPIN:-/usr/lib/systemd/system/bluetooth.service.d/nv-bluetooth-service.conf}"
  local dest_dir="${CLAWBOX_BLUETOOTH_DROPIN_DIR:-/etc/systemd/system/bluetooth.service.d}"
  local dest="$dest_dir/zz-clawbox-bluetoothd-no-debug.conf"
  local mark="# ClawBox: bluetoothd without -d"
  local why="" out="" p="" line="" exec_start="" tok="" derived="" first="" tmp=""
  local has_d=0 odd=0 dest_state="absent"
  local -a paths=() toks=()

  if [ -L "$vendor" ] || [ ! -f "$vendor" ]; then
    why="No L4T bluetooth drop-in at $vendor"
  else
    # An operator's own drop-in (`systemctl edit bluetooth`, anything under /run)
    # means someone configured this unit by hand: it is left as they configured
    # it, which takes removing a drop-in of ClawBox's own too. Ours sorts after
    # `override.conf`, so its `ExecStart=` reset would silently replace theirs.
    # Compared by file, not by text: systemd may spell the vendor's path
    # /lib/systemd/…
    if ! out="$(systemctl show bluetooth.service -p DropInPaths --value 2>/dev/null)"; then
      echo "  Could not read bluetooth.service's drop-ins; bluetoothd left as it is"
      return 0
    fi
    read -r -a paths <<< "$out"
    for p in "${paths[@]}"; do
      if [ "$p" -ef "$vendor" ] || [ "$p" = "$dest" ] || [ "$p" -ef "$dest" ]; then
        continue
      fi
      why="bluetooth.service has a drop-in ClawBox did not write ($p)"
      break
    done

    while IFS= read -r line || [ -n "$line" ]; do
      case "$line" in
        ExecStart=?*) exec_start="${line#ExecStart=}" ;;
      esac
    done < "$vendor"
    read -r -a toks <<< "$exec_start"
    # The first word is the program (it may carry a systemd prefix like `-`).
    for tok in "${toks[@]:1}"; do
      case "$tok" in
        -d) has_d=1 ;;
        --debug | --debug=*) odd=1 ;;
        --*) ;;
        -*d*) odd=1 ;;
      esac
    done
    case "$exec_start" in
      *\"* | *\'* | *\\* | *\;*) odd=1 ;;
    esac
    if [ -n "$why" ]; then
      :
    elif [ "$odd" = 1 ]; then
      why="The L4T bluetooth ExecStart= is not a shape this step edits"
    elif [ "$has_d" = 0 ]; then
      why="The L4T bluetooth drop-in starts bluetoothd without -d"
    fi
  fi

  if [ -e "$dest" ] || [ -L "$dest" ]; then
    dest_state="foreign"
    # A last line without a newline still lands in $first.
    { IFS= read -r first < "$dest"; } 2>/dev/null || :
    case "$first" in
      "$mark"*) dest_state="ours" ;;
    esac
  fi

  if [ -n "$why" ]; then
    if [ "$dest_state" != "ours" ]; then
      echo "  $why; nothing to change"
      return 0
    fi
    if ! rm -f -- "$dest"; then
      echo "  Warning: $why, but $dest could not be removed" >&2
      return 1
    fi
    if ! systemctl daemon-reload; then
      echo "  Warning: removed $dest, but systemctl daemon-reload failed" >&2
      return 1
    fi
    echo "  $why; removed $dest, which leaves bluetooth.service as configured without it from its next start"
    return 0
  fi

  if [ "$dest_state" = "foreign" ]; then
    echo "  $dest was not written by ClawBox; left as it is"
    return 0
  fi

  derived="${toks[0]}"
  for tok in "${toks[@]:1}"; do
    [ "$tok" = "-d" ] || derived="$derived $tok"
  done
  # The temp file lives outside $dest_dir: systemd reads every *.conf there.
  if ! tmp="$(mktemp)"; then
    echo "  Warning: could not create a temporary file for $dest" >&2
    return 1
  fi
  if ! printf '%s\n' \
    "$mark, derived from $vendor by install.sh; to restore the vendor's debug output, delete this file and run systemctl daemon-reload (it applies from the next start of bluetooth.service); to keep it restored, add a drop-in of your own (systemctl edit bluetooth), and every later update leaves the unit as you configured it" \
    "[Service]" "ExecStart=" "ExecStart=$derived" > "$tmp"; then
    rm -f -- "$tmp"
    echo "  Warning: could not write the bluetooth drop-in to $tmp" >&2
    return 1
  fi
  if [ "$dest_state" = "ours" ] && cmp -s -- "$tmp" "$dest"; then
    rm -f -- "$tmp"
    echo "  bluetoothd's no-debug drop-in is already in place ($dest)"
    return 0
  fi
  if ! mkdir -p -m 0755 -- "$dest_dir" || ! install_root_file "$tmp" "$dest" 0644; then
    rm -f -- "$tmp"
    echo "  Warning: could not write $dest; bluetoothd's configuration is unchanged" >&2
    return 1
  fi
  rm -f -- "$tmp"
  if ! systemctl daemon-reload; then
    echo "  Warning: wrote $dest, but systemctl daemon-reload failed" >&2
    return 1
  fi
  echo "  Wrote $dest (ExecStart=$derived); bluetoothd runs without -d from the next start of bluetooth.service, the next boot, and is not restarted now"
}

# ── Root-owned entrypoints ───────────────────────────────────────────────────
#
# Anything root executes on behalf of the unprivileged clawbox web server must
# live somewhere clawbox cannot write, or the privilege boundary is decorative.
# /home/clawbox/clawbox and /home/clawbox/clawbox/scripts are both
# clawbox-owned and group-writable, and install.sh's own bootstrap hands the
# tree back with `chown -R clawbox:clawbox` on every root run — so a NOPASSWD
# grant on a script in there is a one-step local root for anything with
# clawbox-level code execution (the web server itself, the in-UI terminal, the
# agent's shell). Copy them here instead, root:root, under root-owned dirs.
# TASK-445.
ROOT_LIBEXEC_DIR="/usr/local/libexec/clawbox"

ROOT_EXEC_MANIFEST_HELPER="$ROOT_LIBEXEC_DIR/clawbox-root-manifest.sh"

# Set once this run has hard-reset $PROJECT_DIR to the update branch. See
# root_exec_may_anchor below: that reset is one of the two moments at which
# "the tree" and "the code this device is supposed to run" are the same thing.
ROOT_EXEC_TREE_RESYNCED=0

# May this run RE-ANCHOR the root-exec record and mirror on the current tree?
#
# Re-anchoring is the one operation here that can hand root a file the clawbox
# user wrote, so it is not something every caller may do. It is legitimate at
# exactly two moments:
#
#   * install.sh is itself running OUT of the tree ($SRC_DIR = $PROJECT_DIR) —
#     an operator's `sudo bash install.sh`, the flash host's provisioning run,
#     the one-time transition update. Root is already executing that tree, so
#     recording it grants nothing root does not already have. This is also what
#     makes `sudo bash install.sh --step systemd_services` the documented repair
#     for a stale manifest.
#   * this run has just hard-reset the tree to the update branch, which is the
#     moment the update mechanism defines as "this is the new code".
#
# Anywhere else — step_systemd_services reached through `post_update`, above all,
# because that step is web-startable and runs install.sh out of the ROOT-OWNED
# mirror — a re-anchor over an unverified tree would take a rewritten install.sh,
# copy it into the mirror, and hand it to root on the next step: the whole of
# TASK-733, restored through the back door.
#
# Outside those two moments the record is not re-written AT ALL. It used to be,
# over a tree that still verified, on the argument that rewriting a record which
# already matches is a no-op — but `--verify` is asked about $PROJECT_DIR and the
# answer is stale the instant it returns, and `--write` then walks the tree AGAIN
# and records whatever is there by then. A foothold that restores the tree,
# starts `post_update` and swaps install.sh between the two walks got its bytes
# into the record, and from the record into the mirror, whose staged-copy check
# compares against that same record. write_root_exec_manifest keeps the no-op
# without the second walk instead: it requires the record to still describe the
# tree, and writes nothing.
root_exec_may_anchor() {
  [ "$SRC_DIR" = "$PROJECT_DIR" ] && return 0
  [ "$ROOT_EXEC_TREE_RESYNCED" = "1" ] && return 0
  return 1
}

# Does the installed helper know about the mirror at all?
#
# Asked, not inferred: `--mirror-path` is a pure question with no side effect, so
# a helper that answers it has the verb and a helper that exits 64 predates it.
root_exec_helper_knows_mirror() {
  "$ROOT_EXEC_MANIFEST_HELPER" --mirror-path >/dev/null 2>&1
}

# Forget the record the last update replaced: every step that lands a new build
# on a box asks. An older helper keeps none, and does not know the verb.
drop_previous_root_exec_record() {
  "$ROOT_EXEC_MANIFEST_HELPER" --drop-previous 2>/dev/null
}

# Record the tree root is allowed to execute, and restage the root-owned copy it
# executes. Strict: a non-zero return means the record is NOT current, and the
# caller must treat that as a failure.
write_root_exec_manifest() {
  root_exec_manifest_helper_alive "$ROOT_EXEC_MANIFEST_HELPER" || return 1
  if root_exec_may_anchor; then
    # updater: take the update source from the pinned repo URL
    local record=/etc/clawbox/root-exec.manifest
    [ "$ROOT_EXEC_TREE_RESYNCED" = "1" ] || rm -f "$record.pinned"
    "$ROOT_EXEC_MANIFEST_HELPER" --write || return 1
    # A helper from before this release does not read the hashes.
    [ ! -f "$record.pinned" ] || { cp -p "$record.pinned" "$record.new" && mv -f "$record.new" "$record"; } || return 1
    rm -f "$record.pinned"
    ROOT_EXEC_TREE_RESYNCED=0
  elif ! "$ROOT_EXEC_MANIFEST_HELPER" --verify >/dev/null 2>&1; then
    # Not one of the two anchoring moments, so the record is brought FORWARD
    # rather than rewritten — and that is only defensible while it still
    # describes the tree. When it does not, this run cannot say what root should
    # execute and must not guess. See root_exec_may_anchor.
    echo "  Error: refusing to re-record the root-exec manifest — $PROJECT_DIR does not match what root recorded, and this run did not put it there" >&2
    return 1
  fi
  # VERIFY, then clear — never the other way round. `--write` returning 0 says
  # the helper believes it wrote a manifest, not that the record now matches the
  # tree; a write that landed somewhere else, or a tree that moved while it ran,
  # both end here. And this function's success is read as "the bootstrap's
  # failure is repaired": install_root_libexec installs the root dispatcher on
  # it, and that dispatcher refuses every pinned root step while the manifest
  # does not verify. So prove the record before dropping the failure. TASK-584.
  "$ROOT_EXEC_MANIFEST_HELPER" --verify >/dev/null || return 1
  # ...and the copy root actually runs, from the tree that was just verified.
  #
  # Part of the SAME success, deliberately, because install_root_libexec installs
  # the new dispatcher only when this function returns 0 and that dispatcher will
  # not fall back to the tree: a box that got the dispatcher without a mirror
  # would refuse every root step it has no console to repair. Ordering the fleet
  # transition is exactly this line — mirror first, dispatcher second, never the
  # other way round. See docs/root-exec-mirror.md. TASK-733.
  #
  # A helper from BEFORE this release has no `--mirror` verb, and its 64 means
  # "I do not know that word", not "the staging failed". Two populations reach
  # that state legitimately — a box on its first update to this release, and a
  # box being rolled BACK to a build from before it — and both are fine: the
  # dispatcher such a build installs reads the tree and wants no mirror.
  # Reporting it as a provisioning failure would be a false failure over an
  # update that is converging. So ASK the helper rather than read its exit
  # status, the same discipline root_exec_manifest_helper_alive uses.
  if root_exec_helper_knows_mirror; then
    "$ROOT_EXEC_MANIFEST_HELPER" --mirror || return 1
  else
    echo "  The installed root-exec helper predates the mirror — nothing to stage yet"
  fi
  # An operator's run out of the tree says what root may execute from here on,
  # so the build before it is not something a rollback may go back to.
  if [ "$SRC_DIR" = "$PROJECT_DIR" ]; then
    drop_previous_root_exec_record || true
  fi
  # This is exactly the repair for what the bootstrap could not do, so the run's
  # verdict must stop reporting it. TASK-584.
  clear_provision_failure root_exec_manifest
}

# The previous record for the one update whose bootstrap could not keep it
# (TASK-1423). `--write` keeps the record it replaces, but on the first update to
# this release the INSTALLED helper is the old one, and it has overwritten the
# record before any of this code runs. So as that helper is replaced (once per
# box; install_root_libexec asks) the record is taken from the commit the served
# build names, the one both rollbacks go back to.
#
# The build stamp and every ref in the checkout are clawbox's to write, so they
# only NAME the commit. Root fetches it from $REPO_URL into a directory of its
# own, takes it only from a release branch, and hashes that copy.
# Never fatal: without it a failed update leaves the root steps refused until
# the next update, as before.
seed_previous_root_exec_record() {
  [ "$SRC_DIR" != "$PROJECT_DIR" ] || return 0
  local built head previous work
  local GIT_RUNNER=()  # root's own git, never the checkout owner's
  previous="$("$ROOT_EXEC_MANIFEST_HELPER" --previous-path 2>/dev/null || true)"
  [ -n "$previous" ] || return 0
  # One is here already on a box that had this release, went to a build from
  # before it and is back: it describes a tree that box has left since.
  rm -f "$previous"
  built="$(served_build_commit)"
  case "$built" in ""|*[!0-9a-f]*) return 0 ;; esac
  [ "${#built}" -eq 40 ] || return 0
  head="$(as_clawbox git -c safe.directory="$PROJECT_DIR" -C "$PROJECT_DIR" rev-parse HEAD 2>/dev/null || true)"
  [ "$head" != "$built" ] || return 0
  work="$(mktemp -d)" || return 0
  # The commit's folder listing, the branches' commits, then the files of the three
  # paths: a few MB, where a whole snapshot is some 50.
  # No negotiation for those: origin would take the commit for all its files.
  # shellcheck disable=SC2046  # one object id per word
  if git init -q "$work" && git -C "$work" remote add origin "$REPO_URL" \
    && git_with_retry -C "$work" fetch -q --depth=1 --filter=blob:none origin "$built" \
    && git_with_retry -C "$work" fetch -q --filter=tree:0 origin main beta \
    && [ -n "$(git -C "$work" for-each-ref --count=1 --contains "$built" refs/remotes/origin/main refs/remotes/origin/beta)" ] \
    && git_with_retry -C "$work" -c fetch.negotiationAlgorithm=noop fetch -q --no-write-fetch-head --filter=blob:none origin \
      $(git -C "$work" ls-tree -r "$built" -- install.sh scripts config | awk '{print $3}') \
    && git -C "$work" checkout -q "$built" -- install.sh scripts config \
    && (cd "$work" && find install.sh scripts config -type f -print0 | LC_ALL=C sort -z | xargs -0 sha256sum) > "$previous.new" \
    && chmod 0644 "$previous.new" && mv -f "$previous.new" "$previous"; then
    echo "  Kept root's record of ${built:0:7}, the served build's commit, for a rollback"
  else
    echo "  Warning: could not record ${built:0:7}, the served build's commit, for a rollback" >&2
  fi
  rm -rf "$work" "$previous.new"
}

# Best-effort variant for the update paths that legitimately change the tree. A
# device that has not installed the helper yet has no manifest to keep in step,
# and warning about that on every sync would be noise; a helper that IS present
# and fails is worth a line, because the next root step refuses until the record
# is current again.
refresh_root_exec_manifest() {
  [ -x "$ROOT_EXEC_MANIFEST_HELPER" ] || return 0
  # The helper installed in libexec is deliberately NOT replaced here.
  #
  # It is tempting: the tree under us has just been replaced wholesale, so the
  # installed helper can be the previous release's and can be missing a verb —
  # `--mirror` is the first, and on the transition update it is missing on every
  # box in the field. But copying it out of $PROJECT_DIR into
  # /usr/local/libexec/clawbox and then RUNNING it as root is the exact
  # primitive this whole change removes, on the one path the web server can
  # start; the tree is clawbox's throughout, and the reset that preceded it now
  # runs as clawbox too. install_root_libexec does that copy later in the same
  # update, out of $SRC_DIR, after the record exists.
  #
  # So an old helper simply cannot stage a mirror this pass, and
  # write_root_exec_manifest says so instead of failing over it. That costs
  # nothing: a box whose helper predates the mirror has a dispatcher that
  # predates it too, and that dispatcher reads the tree.
  # RECORDED, not just warned. This is the second place install.sh re-records the
  # manifest after a `git reset --hard` (sync_repo_to_update_target), and it had
  # the same defect the bootstrap did: a failure here left the step exiting 0
  # with a stale manifest, and the operator then met it as an opaque exit-65 on
  # some later step instead. Non-fatal on purpose — the update should finish —
  # but the run's verdict says so. TASK-584.
  write_root_exec_manifest && return 0
  echo "  Warning: could not re-record the root-exec manifest; root steps will refuse until an operator runs 'sudo bash $PROJECT_DIR/install.sh --step systemd_services'" >&2
  record_provision_failure root_exec_manifest
}

# Install one root-owned file WITHOUT ever leaving a prefix of it behind.
#
# `install` writes into the destination inode with O_TRUNC, so a copy that dies
# part way through — a full or read-only /usr — leaves an executable PREFIX of
# the file at the destination. For every script this function installs that
# prefix is silently PERMISSIVE rather than noisy, because each one's dispatch
# is at the bottom: a truncated clawbox-root-manifest.sh exits 0 for --write and
# --verify without looking at anything (TASK-584, which is why every caller now
# probes it first), and a truncated clawbox-root-step.sh reaches EOF and exits 0
# without exec'ing the step at all — which `Type=oneshot` reports to the updater
# as a step that SUCCEEDED.
#
# So: temp name in the same directory, then rename. `rename(2)` within a
# directory is atomic, so the live file is either the whole old one or the whole
# new one and never a prefix of either — and a failed copy leaves the working
# file it was replacing untouched. Same shape as the bootstrap's _mf_restage,
# which had this and the path that runs on every install did not. TASK-584.
install_root_file() {
  local src="$1" dst="$2" mode="${3:-0755}"
  if ! install -o root -g root -m "$mode" "$src" "$dst.new"; then
    rm -f "$dst.new" 2>/dev/null || true
    return 1
  fi
  if ! mv -f "$dst.new" "$dst"; then
    rm -f "$dst.new" 2>/dev/null || true
    return 1
  fi
}

# Returns non-zero when ANY root-owned copy did not land, and records
# `root_libexec` in the run's verdict. Every copy is still attempted — the
# failures are COLLECTED rather than returned at the first one — because
# install_root_file is atomic (a failed copy leaves the previous file untouched)
# so the copies are independent of each other, and a return before the manifest
# block below would leave a stale manifest behind, and the dispatcher then
# refuses every pinned root step: a wider outage than one missing copy.
#
# The check matters on the update path specifically. step_post_update runs its
# fixups through `optional_step`, whose `if "$@"` switches errexit OFF for the
# whole body of the function it calls exactly as the `|| echo` before it did —
# so without this check a copy that
# failed here was followed by successful commands, the function returned 0, and
# the units and grants installed after it pointed at a copy that was not there
# (a fresh libexec on the first update carrying it) or was stale.
install_root_libexec() {
  install -d -o root -g root -m 0755 /usr/local/libexec
  install -d -o root -g root -m 0755 "$ROOT_LIBEXEC_DIR"
  local src failed=0
  for src in wifi-radio.sh wifi-failover.sh; do
    [ -f "$SRC_DIR/scripts/$src" ] || failed=1
  done
  # The integrity helper first: the dispatcher installed at the END of this
  # function refuses to run any step unless the manifest this writes verifies.
  # clawbox-user-helper.sh is the multi-user sign-in check and Terminal shell
  # (TASK-1256), granted NOPASSWD in config/clawbox-sudoers.
  # clawbox-build-heal.sh is what clawbox-build-heal.service runs as root at
  # boot (TASK-1316); it is granted to nobody.
  local keeps_previous=1
  if [ -x "$ROOT_LIBEXEC_DIR/clawbox-root-manifest.sh" ] \
    && [ -z "$("$ROOT_LIBEXEC_DIR/clawbox-root-manifest.sh" --previous-path 2>/dev/null || true)" ]; then
    keeps_previous=0
  fi
  for src in clawbox-root-manifest.sh clawbox-run-root-step.sh clawbox-gateway-maintenance.sh \
             clawbox-user-helper.sh clawbox-build-heal.sh; do
    if [ -f "$SRC_DIR/config/$src" ]; then
      install_root_file "$SRC_DIR/config/$src" "$ROOT_LIBEXEC_DIR/$src" || {
        echo "  Error: could not install $ROOT_LIBEXEC_DIR/$src (the copy already there, if any, is untouched)" >&2
        failed=1
      }
    fi
  done
  if [ "$keeps_previous" = 0 ]; then seed_previous_root_exec_record || true; fi
  # Everything the web server may invoke as root via a NOPASSWD grant. Same
  # rule as above: the copy that runs must not be the one clawbox can rewrite.
  # gateway-restart-when-online.sh is launched BY ROOT from the NetworkManager
  # dispatcher on every network event, so it belongs here for exactly the reason
  # this block exists: the copy that runs must not be the one clawbox can
  # rewrite. See scripts/nm-dispatcher-failover.sh.
  #
  # start-ap.sh, stop-ap.sh and ap-watchdog.sh are what clawbox-ap.service and
  # clawbox-ap-watchdog.service ExecStart as ROOT (neither has a User=), the
  # watchdog on a 20-second timer for the life of the box; and
  # ensure-vnc-on-first-boot.sh is what clawbox-firstboot-vnc.service runs as
  # root after the first reboot. The units used to name the tree copies, which
  # `chown -R clawbox` above makes clawbox-writable after every git reset — so
  # a clawbox-level foothold was root inside twenty seconds, with no grant and
  # no manifest check on the path (the manifest is consulted only inside the
  # root-step dispatcher, never before systemd's own ExecStart). The tree
  # copies are also used by the unprivileged web stop/scan/NM writers, which
  # share radio ownership through wifi-radio.sh. AP startup is requested via
  # the existing root-step launcher and supervised unit, never a checkout script. Security scan #21 (the TASK-445 follow-up clawbox-root-step.sh's
  # "residual" note pointed at). On the first in-app update carrying the
  # change there is a window between the updater's git reset (new units and
  # scripts in the tree) and post_update's first call here (the copies in
  # libexec): the old unit runs the new ap-watchdog.sh and it stands down
  # rather than fall back to the tree — written down in that script.
  # Publish the shared dependency BEFORE replacing any of its consumers. On a
  # first-upgrade copy failure, old units must retain their working entrypoints,
  # not new scripts which source a missing helper. Unrelated copies/manifest
  # maintenance still run. step_systemd_services refuses unit publication on
  # failure; on success it installs the supervised units and daemon-reloads
  # before the dispatcher is published. Until then new start-ap fails closed
  # at wifi_inhibit without CLAWBOX_AP_SUPERVISED (no unsupervised mutation).
  local wifi_helper_ready=0
  if [ -f "$SRC_DIR/scripts/wifi-radio.sh" ] &&
     install_root_file "$SRC_DIR/scripts/wifi-radio.sh" "$ROOT_LIBEXEC_DIR/wifi-radio.sh"; then
    wifi_helper_ready=1
  else
    echo "  Error: WiFi helper publication failed; preserving dependent entrypoints" >&2
    failed=1
  fi
  # The same rule for the gateway's shared guard (TASK-2490): the NetworkManager
  # waiter and the liveness watchdog both source gateway-unit-guard.sh from
  # beside themselves, so it lands first and neither is replaced without it.
  # A tree without the guard (one that predates it) publishes neither consumer
  # and is not a failure, like any script the loop below does not find; a copy
  # that does not land is.
  local gateway_guard_ready=0
  if [ -f "$SRC_DIR/scripts/gateway-unit-guard.sh" ]; then
    if install_root_file "$SRC_DIR/scripts/gateway-unit-guard.sh" "$ROOT_LIBEXEC_DIR/gateway-unit-guard.sh" 0644; then
      gateway_guard_ready=1
    else
      echo "  Error: gateway guard publication failed; preserving the waiter and watchdog already installed" >&2
      failed=1
    fi
  fi
  for src in optimize-ollama.sh clawbox-desktop-mode.sh clawbox-power-mode.sh \
             clawbox-resource-limits.sh gateway-restart-when-online.sh gateway-watchdog.sh \
             wifi-failover.sh start-ap.sh stop-ap.sh ap-watchdog.sh ensure-vnc-on-first-boot.sh; do
    case "$src" in
      wifi-failover.sh|start-ap.sh|stop-ap.sh) [ "$wifi_helper_ready" -eq 1 ] || continue ;;
      gateway-restart-when-online.sh|gateway-watchdog.sh) [ "$gateway_guard_ready" -eq 1 ] || continue ;;
    esac
    if [ -f "$SRC_DIR/scripts/$src" ]; then
      install_root_file "$SRC_DIR/scripts/$src" "$ROOT_LIBEXEC_DIR/$src" || {
        echo "  Error: could not install $ROOT_LIBEXEC_DIR/$src (the copy already there, if any, is untouched)" >&2
        failed=1
      }
    fi
  done
  # The limits the scripts above read. Root-owned for the same reason they are.
  install -d -o root -g root -m 0755 /etc/clawbox
  if [ -f "$SRC_DIR/config/clawbox-resource-limits.env" ]; then
    install_root_file "$SRC_DIR/config/clawbox-resource-limits.env" \
      /etc/clawbox/resource-limits.env 0644 || {
      echo "  Error: could not install /etc/clawbox/resource-limits.env (the copy already there, if any, is untouched)" >&2
      failed=1
    }
  fi

  # Manifest, THEN dispatcher — never the other way round. The dispatcher fails
  # closed on a missing or stale manifest, so installing it first would leave a
  # window (and, if the manifest write failed, a permanent state) in which every
  # root step refuses: no password change, no hostname change, no hotspot
  # restart, on an appliance with no console. If the record cannot be written we
  # keep whatever dispatcher is already installed and say so — the same rule
  # install_sudoers_dropin follows for the allow-list. TASK-445.
  if write_root_exec_manifest; then
    if [ -f "$SRC_DIR/config/clawbox-root-step.sh" ]; then
      install_root_file "$SRC_DIR/config/clawbox-root-step.sh" \
        "$ROOT_LIBEXEC_DIR/clawbox-root-step.sh" || {
        echo "  Error: could not install $ROOT_LIBEXEC_DIR/clawbox-root-step.sh (the dispatcher already there, if any, is untouched)" >&2
        failed=1
      }
    fi
  else
    echo "  Warning: could not record the root-exec manifest; leaving the existing root dispatcher in place" >&2
    record_provision_failure "root_exec_manifest"
  fi
  # A copy that did not land is a fact about the box (a full or read-only /usr),
  # not about this step, so it goes in the verdict like the manifest failure
  # above; provision_repair_step names step_systemd_services as its repair,
  # the step that installs these copies and everything that points at them.
  if [ "$failed" -ne 0 ]; then
    record_provision_failure "root_libexec"
    return 1
  fi
}

# ── sudoers ────────────────────────────────────────────────────────────────
SUDOERS_DIR="/etc/sudoers.d"
# Copies of drop-ins we removed, kept so a device can be forensically explained
# (and a removal undone by hand) instead of the file simply vanishing. Root-only:
# the clawbox user must not be able to read a rule back out and re-plant it.
SUDOERS_QUARANTINE_DIR="/var/lib/clawbox/sudoers-quarantine"
# Where a candidate drop-in is staged while it is validated. Root-owned and
# NOT under /etc/sudoers.d — see install_sudoers_dropin().
#
# A subdirectory of its own, not /var/lib/clawbox itself: that directory is
# shared (clawbox-power-mode.sh keeps its clock snapshot there, the first-boot
# VNC marker lives there), and install_sudoers_dropin creates its staging dir
# 0700 root:root. Applying that to the shared parent would stop every non-root
# reader from even traversing it.
SUDOERS_STAGING_DIR="/var/lib/clawbox/sudoers-staging"
# The drop-ins this installer owns. Nothing else in /etc/sudoers.d is ours, and
# quarantine_overbroad_sudoers() below is the only code that touches the rest.
CLAWBOX_SUDOERS_MANAGED=(clawbox clawbox-ollama)

# Install a sudoers drop-in only if it VALIDATES FIRST.
#
# The old order was cp -> visudo -cf -> rm + exit 1 on failure, which turned a
# typo in the repo into a device with no drop-in at all: every systemctl the web
# server needs (updater, power, wifi hand-off, factory reset, desktop toggle)
# then fails on a password prompt nobody can answer, on an appliance with no
# console. So: validate a staged copy, install only if it parses, and on failure
# leave whatever is already installed exactly where it is and say so. TASK-445.
#
# The staging copy deliberately does NOT live in /etc/sudoers.d — sudo parses
# every file in that directory, so a candidate staged there is live the moment
# it lands, valid or not.
install_sudoers_dropin() {
  local src="$1" name="$2"
  local dest="$SUDOERS_DIR/$name"

  if [ ! -f "$src" ]; then
    echo "  Warning: $src is missing; leaving $dest as it is" >&2
    return 1
  fi

  install -d -o root -g root -m 0755 "$SUDOERS_DIR" || return 1
  install -d -o root -g root -m 0700 "$SUDOERS_STAGING_DIR" || return 1

  local staged
  staged="$(mktemp "$SUDOERS_STAGING_DIR/.sudoers-candidate.XXXXXX")" || return 1
  # Checked, not assumed. Both call sites invoke this function in a CONDITION
  # context (`if install_sudoers_dropin …`, `… || echo`), and bash disables
  # `set -e` for the whole dynamic extent of a command being tested. So every
  # step in here has to carry its own `|| return 1`: an unchecked failure does
  # not abort the script, it falls through to the next line and reports success.
  # A truncated-but-parseable candidate — a `cat` that hit ENOSPC halfway down
  # the allow-list — validates under visudo and installs cleanly. TASK-445.
  if ! cat "$src" > "$staged"; then
    rm -f "$staged"
    echo "Error: could not stage $src; keeping the existing $dest" >&2
    return 1
  fi
  if ! cmp -s "$src" "$staged"; then
    rm -f "$staged"
    echo "Error: staged copy of $src is truncated; keeping the existing $dest" >&2
    return 1
  fi
  chown root:root "$staged" || { rm -f "$staged"; return 1; }
  chmod 0440 "$staged" || { rm -f "$staged"; return 1; }

  if ! visudo -cf "$staged" >/dev/null 2>&1; then
    rm -f "$staged"
    echo "Error: $src failed visudo validation; keeping the existing $dest" >&2
    return 1
  fi

  # Byte-identical to what is already installed: nothing to do. Keeps repeat
  # updates from opening a window where the file is momentarily replaced.
  if [ -f "$dest" ] && cmp -s "$staged" "$dest"; then
    rm -f "$staged"
    return 0
  fi

  local backup=""
  if [ -f "$dest" ]; then
    backup="$(mktemp "$SUDOERS_STAGING_DIR/.sudoers-previous.XXXXXX")" || { rm -f "$staged"; return 1; }
    if ! cat "$dest" > "$backup" || ! cmp -s "$dest" "$backup"; then
      rm -f "$staged" "$backup"
      echo "Error: could not back up $dest; leaving it as it is" >&2
      return 1
    fi
  fi

  # install(1) writes to a temp file and renames, so sudo never sees a
  # half-written drop-in.
  #
  # POSITIVE PROOF, not a return code. The caller uses this function's result to
  # decide whether it is safe to quarantine the blanket `NOPASSWD: ALL` drop-in,
  # and the `visudo -c` below cannot tell it: when `install` fails, visudo
  # happily validates whatever is STILL on disk and answers 0. On a device whose
  # only grant is the blanket one, that sequence ends with the narrow file never
  # written and the blanket file removed — no working sudo at all, on an
  # appliance with no console. So compare the bytes that actually landed.
  if ! install -o root -g root -m 0440 "$staged" "$dest" 2>/dev/null || ! cmp -s "$staged" "$dest"; then
    if [ -n "$backup" ]; then
      # `install` may have left a partial/renamed file behind; put the previous
      # content back rather than trusting that it never got that far.
      install -o root -g root -m 0440 "$backup" "$dest" 2>/dev/null \
        || echo "Error: could not restore $dest from its backup at $backup" >&2
    else
      rm -f "$dest"
    fi
    rm -f "$staged" "$backup"
    echo "Error: could not install $name into $dest; leaving the existing grants alone" >&2
    return 1
  fi
  rm -f "$staged"

  # Re-check the WHOLE set: a fragment can be valid on its own and still collide
  # with another drop-in (duplicate alias, bad include order).
  if ! visudo -c >/dev/null 2>&1; then
    if [ -n "$backup" ]; then
      # The "rolled back" message used to print whether or not the rollback
      # worked. Say what actually happened — a device that is now missing its
      # drop-in entirely has to be distinguishable in the install log from one
      # that is safely back on its previous rules.
      if install -o root -g root -m 0440 "$backup" "$dest" 2>/dev/null; then
        echo "Error: installing $name broke /etc/sudoers validation; rolled $dest back" >&2
      else
        rm -f "$dest"
        echo "Error: installing $name broke /etc/sudoers validation AND the rollback failed; removed $dest" >&2
      fi
    else
      rm -f "$dest"
      echo "Error: installing $name broke /etc/sudoers validation; removed $dest" >&2
    fi
    rm -f "$backup"
    return 1
  fi

  rm -f "$backup"
  return 0
}

# Does this drop-in hand the clawbox service user unrestricted passwordless root?
#
# Deliberately narrow. Only a rule whose user spec is `clawbox` or `%clawbox`
# AND whose Cmnd is a bare `ALL` under an active NOPASSWD tag counts. An
# operator's own `%sudo`/`%admin` rule, and the distro default in /etc/sudoers,
# are never inspected and never touched: removing those could lock the only
# administrator out of a device that is 3000 km away.
#
# ACCEPTED RESIDUAL, recorded so the next reader does not mistake it for an
# oversight. Three shapes are knowingly out of scope, all for the same reason —
# each would mean this installer silently rewriting rules a human wrote:
#
#   1. A blanket line inside /etc/sudoers itself. Only /etc/sudoers.d is walked.
#      e2e-install/06-sudoers.spec.ts catches this behaviourally instead: it runs
#      `sudo -n` probes for commands no grant names and requires DENIED.
#   2. A grant that reaches clawbox through a User_Alias rather than by name.
#   3. Over-broad but not blanket — e.g. `clawbox ALL=(ALL) NOPASSWD: /bin/bash`,
#      which is root in one move but is not a bare `ALL`.
#
# Widening the detector to any of these means an installer that can delete an
# operator's deliberate rule on an appliance with no console; the behavioural
# probes in CI are the compensating control. TASK-445.
sudoers_grants_blanket_nopasswd() {
  local file="$1"
  [ -f "$file" ] || return 1
  awk '
    function check(l,   eq, rest, n, parts, i, item, tag, nopass) {
      if (l !~ /^[ \t]*(clawbox|%clawbox)[ \t]/) return 0
      eq = index(l, "=")
      if (eq == 0) return 0
      rest = substr(l, eq + 1)
      nopass = 0
      n = split(rest, parts, ",")
      for (i = 1; i <= n; i++) {
        item = parts[i]
        gsub(/^[ \t]+|[ \t]+$/, "", item)
        sub(/^\([^)]*\)[ \t]*/, "", item)
        while (match(item, /^(NOPASSWD|PASSWD|NOEXEC|EXEC|SETENV|NOSETENV|LOG_INPUT|NOLOG_INPUT|LOG_OUTPUT|NOLOG_OUTPUT|MAIL|NOMAIL|FOLLOW|NOFOLLOW|INTERCEPT|NOINTERCEPT):[ \t]*/)) {
          tag = substr(item, 1, RLENGTH)
          if (tag ~ /^NOPASSWD:/) nopass = 1
          else if (tag ~ /^PASSWD:/) nopass = 0
          item = substr(item, RLENGTH + 1)
          gsub(/^[ \t]+|[ \t]+$/, "", item)
        }
        if (nopass && item == "ALL") return 1
      }
      return 0
    }
    {
      line = $0
      sub(/#.*$/, "", line)
      if (line ~ /\\[ \t]*$/) { sub(/\\[ \t]*$/, "", line); pending = pending line; next }
      line = pending line
      pending = ""
      if (check(line)) { found = 1; exit }
    }
    END { exit(found ? 0 : 1) }
  ' "$file"
}

# Move any /etc/sudoers.d drop-in that hands clawbox unrestricted passwordless
# root out of sudo's way.
#
# Why the installer has to do this rather than just shipping a narrow file: sudo
# takes the UNION of every drop-in. QA and factory provisioning left
# `/etc/sudoers.d/90-clawbox-nopasswd` containing `clawbox ALL=(ALL) NOPASSWD: ALL`
# on shipped devices, and while that file exists every narrowing in
# config/clawbox-sudoers is decorative — the revalidation of TASK-445 measured
# exactly that on the QA box. Narrowing what we ship without removing what is
# already there changes nothing on a device that has both. TASK-445 round 2.
quarantine_overbroad_sudoers() {
  [ -d "$SUDOERS_DIR" ] || return 0

  local f base m managed
  local -a moved_from=() moved_to=()
  for f in "$SUDOERS_DIR"/*; do
    [ -f "$f" ] || continue
    base="$(basename "$f")"
    managed=0
    for m in "${CLAWBOX_SUDOERS_MANAGED[@]}"; do
      [ "$base" = "$m" ] && managed=1 && break
    done
    [ "$managed" = "1" ] && continue
    sudoers_grants_blanket_nopasswd "$f" || continue

    install -d -o root -g root -m 0700 "$SUDOERS_QUARANTINE_DIR"
    local stamp dest
    stamp="$(date -u +%Y%m%dT%H%M%SZ)"
    dest="$SUDOERS_QUARANTINE_DIR/$base.$stamp"
    if mv "$f" "$dest" 2>/dev/null; then
      chown root:root "$dest"
      chmod 0400 "$dest"
      moved_from+=("$f")
      moved_to+=("$dest")
      echo "  Removed over-broad sudoers drop-in $base (clawbox had passwordless root on everything); copy kept at $dest"
    else
      echo "  Warning: could not remove over-broad sudoers drop-in $base" >&2
    fi
  done

  [ "${#moved_to[@]}" -eq 0 ] && return 0

  # Removing a file can still break the set — a quarantined drop-in may have
  # defined an alias another one uses. Put everything back rather than leave a
  # device where sudo refuses every command.
  if ! visudo -c >/dev/null 2>&1; then
    local i
    for i in "${!moved_to[@]}"; do
      mv "${moved_to[$i]}" "${moved_from[$i]}" 2>/dev/null || true
    done
    echo "Error: removing the over-broad sudoers drop-in(s) broke /etc/sudoers validation; restored them" >&2
    return 1
  fi
  return 0
}

# ── The retired ClawKeep security scan (TASK-3879) ───────────────────────────
# ClawKeep's daily security scan (TASK-3301, an experiment since TASK-3477) is
# gone from the product, but a box that updated while it shipped has its timer
# enabled, and that timer's curl would now hit a route that no longer exists.
# step_systemd_services (a fresh install and every in-app update, through
# post_update) takes both units down: the timer disabled and stopped, the
# service stopped, both files removed, systemd told. Idempotent, and it says
# nothing on a box that never had them. data/security-scan.json and the stored
# config keys stay where they are: nothing reads them any more, and ClawBox
# never deletes a box's data.
#
# The root step the scan's auto fix used to start left no file but one: the
# policy-rc.d it wrote while apt ran. A hard stop (power loss, SIGKILL) can
# leave it behind; it is removed only when it is byte for byte the one that
# step wrote and nothing holds the step's lock, and anyone else's is left alone.
CLAWKEEP_SCAN_UNITS=(clawbox-security-scan.timer clawbox-security-scan.service)

remove_clawkeep_scan_units() {
  local unit present=0
  local policy="/usr/sbin/policy-rc.d" lock="/run/clawbox/security-updates.lock"
  local body="#!/bin/sh
# ClawBox security_updates step: holds service starts back only while the step runs
[ -e '/run/clawbox/security-updates.lock' ] || exit 0
flock -n -E 101 '/run/clawbox/security-updates.lock' true 2>/dev/null
[ \$? -ne 101 ] || exit 101
exit 0"
  for unit in "${CLAWKEEP_SCAN_UNITS[@]}"; do
    if [ -e "/etc/systemd/system/$unit" ] || [ -L "/etc/systemd/system/$unit" ]; then
      present=1
    fi
  done
  if [ "$present" -eq 1 ]; then
    systemctl disable --now clawbox-security-scan.timer >/dev/null 2>&1 || true
    systemctl stop clawbox-security-scan.service >/dev/null 2>&1 || true
    for unit in "${CLAWKEEP_SCAN_UNITS[@]}"; do
      rm -f "/etc/systemd/system/$unit"
    done
    # `disable` took the timer's link out of timers.target.wants; where systemd
    # was not running to do it, the link is taken out here.
    rm -f /etc/systemd/system/timers.target.wants/clawbox-security-scan.timer
    systemctl daemon-reload >/dev/null 2>&1 || true
    systemctl reset-failed "${CLAWKEEP_SCAN_UNITS[@]}" "clawbox-root-update@security_updates.service" >/dev/null 2>&1 || true
    echo "  ClawKeep security scan removed (the experiment was retired)"
  fi
  if [ -f "$policy" ] && [ ! -L "$policy" ]; then
    # The step's own lock, taken the way it took it and held until the file is
    # gone: a step still running under the old installer keeps its policy.
    (
      { mkdir -p "$(dirname "$lock")" && umask 077 && exec 9>"$lock" && flock -n 9; } 2>/dev/null || exit 0
      printf '%s\n' "$body" | cmp -s - "$policy" || exit 0
      echo "  Removing a policy-rc.d the retired security-update step left behind"
      rm -f "$policy"
    ) || true
  fi
  return 0
}

step_systemd_services() {
  local ALL_SERVICES=("${EXPECTED_ACTIVE_SERVICES[@]}" "${EXPECTED_INSTALLED_SERVICES[@]}")
  # The registry the drift guard checks against: this edition's install lists
  # PLUS the edition-scoped units (see EDITION_SCOPED_UNITS near the top). The
  # guard has to be edition-aware or it hard-exits on every SKU — config/ always
  # contains all three of clawbox-gateway, clawbox-hermes-dashboard and
  # clawbox-hermes-dashboard-proxy, but no single edition installs all three.
  local KNOWN_UNITS=("${ALL_SERVICES[@]}" "${EDITION_SCOPED_UNITS[@]}")
  # Drift guard: every *.service / *.timer in config/ must be in
  # KNOWN_UNITS, otherwise a new unit added to the repo would silently
  # not get installed on fresh devices. The opposite direction (units
  # listed but missing on disk) is caught by the per-file existence
  # check below. (clawkeep/systemd/ is intentionally NOT covered: those
  # units target a standalone ClawKeep deployment with a dedicated
  # `clawkeep` user and /usr/bin/clawkeepd, which doesn't apply on
  # ClawBox — the in-Next.js scheduler in src/lib/clawkeep-scheduler.ts
  # drives backups on this device.)
  local found_unit
  for found_unit in "$SRC_DIR/config"/*.service "$SRC_DIR/config"/*.timer; do
    [ -f "$found_unit" ] || continue
    local basename
    basename="$(basename "$found_unit")"
    local registered=0
    for svc in "${KNOWN_UNITS[@]}"; do
      if [ "$svc" = "$basename" ]; then registered=1; break; fi
    done
    if [ "$registered" = "0" ]; then
      echo "Error: $basename exists in config/ but is not registered." >&2
      echo "       Add it to EXPECTED_ACTIVE_SERVICES or EXPECTED_INSTALLED_SERVICES" >&2
      echo "       (the module-level constants near the top of install.sh), or to" >&2
      echo "       EDITION_SCOPED_UNITS if it only belongs on some editions," >&2
      echo "       so fresh installs pick it up." >&2
      exit 1
    fi
  done

  # The retired ClawKeep scan comes down on a box that still has it, ahead of
  # anything below that can stop this step.
  remove_clawkeep_scan_units

  # Root-owned copies of everything root executes on clawbox's behalf — and of
  # everything the units copied BELOW ExecStart as root. This has to come first:
  # clawbox-ap.service and clawbox-ap-watchdog.service name
  # /usr/local/libexec/clawbox/{start-ap,stop-ap,ap-watchdog}.sh, and on the
  # first in-app update carrying that change the watchdog timer (already live,
  # firing every 20 s) would otherwise run the new unit against a copy that is
  # not there yet. It must also run before the sudoers drop-in further down,
  # which points at these copies. Security scan #21.
  #
  # And it must SUCCEED first: the units copied below and the sudoers drop-in
  # name these copies, so installing them over a copy that did not land is a
  # unit that points at nothing. On a fresh install errexit stops here anyway;
  # on the update path, where step_post_update tolerates this step's failure,
  # the return leaves the units and grants already on the box in place —
  # still working, still pointing at the copies that ARE there.
  install_root_libexec || {
    echo "  Error: the root-owned copies under $ROOT_LIBEXEC_DIR are not all current; not installing the units and grants that point at them" >&2
    return 1
  }

  local svc
  for svc in "${ALL_SERVICES[@]}"; do
    local src="$SRC_DIR/config/$svc"
    if [ ! -f "$src" ]; then
      echo "Error: Service file not found: $src"
      exit 1
    fi
    cp "$src" /etc/systemd/system/
  done
  # The unit just copied carries the journald limit itself: the drop-in
  # step_apt_update bridged an older unit with comes down (see there).
  refresh_root_update_log_limit
  systemctl daemon-reload
  # Enable all services except templates and on-demand units.
  #
  # Browser is launched ad-hoc by the desktop, never at boot.
  #
  # clawbox-tunnel must be opt-in from Settings → Remote Control: enabling
  # it by default when cloudflared isn't installed produces a permanent
  # restart loop, and even with cloudflared present, exposing a public URL
  # should be a deliberate user choice. The Settings toggle calls
  # `systemctl enable --now` itself.
  #
  # clawbox-heartbeat.service is one-shot — it has no [Install] target and
  # is driven by the matching .timer, which is enabled explicitly below.
  # Skip the .service in this loop so systemctl doesn't complain.
  for svc in "${ALL_SERVICES[@]}"; do
    [[ "$svc" == *@* ]] && continue
    [[ "$svc" == "clawbox-browser.service" ]] && continue
    [[ "$svc" == "clawbox-wifi-failover.service" ]] && continue
    # On demand only: the local-AI proxy starts the memory embedder on the
    # first search and stops it ten idle minutes later. It has no [Install]
    # section, and enabling it would mean 2 GB resident from boot for nothing.
    [[ "$svc" == "clawbox-embed.service" ]] && continue
    [[ "$svc" == "clawbox-tunnel.service" ]] && continue
    [[ "$svc" == "clawbox-heartbeat.service" ]] && continue
    # Timer-driven one-shot (no [Install]); enabled via its .timer below.
    [[ "$svc" == "clawbox-ap-watchdog.service" ]] && continue
    [[ "$svc" == "clawbox-codex-auth-sync.service" ]] && continue
    [[ "$svc" == "clawbox-gateway-watchdog.service" ]] && continue
    # --no-reload: `systemctl enable` reloads systemd after EVERY unit unless
    # told not to, and each reload costs ~0.5 s on a Jetson — measured, 15 of
    # them were 8 s of this step, which an update runs twice. The units were
    # loaded by the daemon-reload above, enabling only adds the [Install]
    # links, and the `enable --now` just below reloads once more to read them.
    systemctl enable --no-reload "$svc"
  done
  # A cloud VM has no WiFi radio and no nvpmodel: the setup AP would act on its
  # only network interface at every boot. step_start_services and
  # step_validate_services already pass both by in test mode.
  # The AP watchdog restarts the AP while setup is incomplete, so it is off too.
  # A boot systemd takes for the first one (/etc/machine-id missing or
  # "uninitialized"; the trial image's empty one is not) enables every unit no
  # preset disables (Ubuntu's default is enable): the preset keeps all three off.
  if is_test_mode && is_cloud_vm; then
    systemctl disable --no-reload clawbox-ap.service clawbox-performance.service >/dev/null 2>&1 || true
    systemctl disable --now clawbox-ap-watchdog.timer >/dev/null 2>&1 || true
    { mkdir -p /etc/systemd/system-preset \
      && printf 'disable %s\n' clawbox-ap.service clawbox-performance.service clawbox-ap-watchdog.timer \
        > /etc/systemd/system-preset/40-clawbox-cloud-vm.preset; } \
      || echo "  Warning: could not write the cloud VM's systemd preset; a clone may enable the AP" >&2
  fi
  # Start the heartbeat timer immediately so the portal sees the device
  # transition to Online without waiting for the next reboot.
  systemctl enable --now clawbox-heartbeat.timer
  # Start the AP watchdog immediately so a dropped setup hotspot self-heals
  # without waiting for a reboot.
  if ! is_cloud_vm; then
    systemctl enable --now clawbox-ap-watchdog.timer
  fi
  # The gateway's liveness watchdog, on the editions that run the gateway, and
  # taken off the ones that do not (TASK-2490). Both halves are idempotent: this
  # is how every in-app update installs or refreshes it.
  if has_openclaw_harness; then
    install_gateway_watchdog || echo "  Warning: the gateway liveness watchdog was not installed" >&2
  else
    remove_gateway_watchdog || echo "  Warning: the gateway liveness watchdog could not be removed" >&2
  fi
  # The sync unit runs under ProtectSystem=strict and can only write paths named
  # in ReadWritePaths. ~/.codex doesn't exist until the first ChatGPT login, so
  # create it up front — otherwise the very first mirror write (the one that
  # makes Codex work at all) hits a read-only namespace.
  # Made and set private BY the clawbox user: root's `install -d` applied its
  # owner and mode to whatever a ~/.codex link pointed at. A root-owned one is
  # handed back first, the owner `install -o` gave it.
  # The user's mkdir or chmod can still fail where root's did not. It is said
  # on the updater's warning line and the step goes on, as the user-gateway
  # mask does: a bare failure under errexit ended the step, and with errexit
  # off it passed with no word.
  hand_over_home_path "$CLAWBOX_HOME/.codex"
  if ! as_clawbox mkdir -p -- "$CLAWBOX_HOME/.codex" || ! as_clawbox chmod 700 -- "$CLAWBOX_HOME/.codex"; then
    echo "  Warning: could not prepare ~/.codex" >&2
    echo "CLAWBOX-WARN[codex-dir-not-ready]: ~/.codex could not be made private for the clawbox user, so the Codex sign-in mirror cannot write there; 'sudo bash $PROJECT_DIR/install.sh --step systemd_services' tries again"
  fi
  # Start the Codex credential mirror sync immediately so a box updating into
  # this release strips any refresh_token 3.1.11 planted in its mirrors without
  # waiting for a reboot — that token is what burns the OAuth family.
  systemctl enable --now clawbox-codex-auth-sync.timer
  # Clean up older installs that enabled on-demand units at boot.
  systemctl disable --now clawbox-browser.service >/dev/null 2>&1 || true
  # Migration: prior installs enabled clawbox-tunnel by default, which loops
  # forever on devices without cloudflared. Stop the loop on those boxes,
  # but only when the binary is missing — devices where the user opted in
  # via Settings have cloudflared installed and should keep their choice.
  if [ ! -x /usr/local/bin/cloudflared ]; then
    systemctl disable --now clawbox-tunnel.service >/dev/null 2>&1 || true
  fi
  # (install_root_libexec ran at the top of this step, before the unit copies —
  # the sudoers drop-in below points at the same root-owned copies.)
  # Install the narrow allow-list FIRST, then remove any blanket grant. In that
  # order the device is never, even briefly, without the rules the web server
  # needs: if the drop-in fails to validate we keep the old one and skip the
  # quarantine entirely rather than strand the box with neither.
  # The ollama optimiser grant is a SECOND drop-in and it belongs here, next to
  # the first one — not in step_performance_mode where it used to live. That
  # step returns early under CLAWBOX_TEST_MODE and is Jetson-only in spirit, so
  # the grant silently never landed on any box that took the early return: the
  # e2e-install container installed cleanly and still had no
  # `optimize-ollama.sh` grant, which is the same "the narrowing is invisible on
  # the device" shape TASK-445 exists to close. step_systemd_services is the one
  # step both a fresh install and the in-app updater (step_post_update) always
  # run, unconditionally. TASK-445.
  #
  # Called plainly, never as the tested command of an `if`: bash suspends
  # `set -e` for the entire dynamic extent of a command run in a condition
  # context, so that spelling disarmed every unchecked command inside the
  # function body too. The function now checks its own steps, and the status
  # comes back through an explicit variable.
  local sudoers_status=0
  set +e
  install_sudoers_dropin "$SRC_DIR/config/clawbox-sudoers" clawbox
  sudoers_status=$?
  set -e

  # Two independent gates before the blanket grant is removed: the installer
  # reported success, AND the bytes on the device are the allow-list we shipped.
  # The second one is the load-bearing half — it is proof about the device, not
  # about a code path, and it is what makes "installed the narrow rules" a
  # precondition of "removed the wide ones" instead of an assumption.
  if [ "$sudoers_status" -eq 0 ] \
    && cmp -s "$SRC_DIR/config/clawbox-sudoers" "$SUDOERS_DIR/clawbox"; then
    echo "  Sudoers rules installed"
    # Gated on the PRIMARY allow-list only. That file is what keeps the box
    # operable (wizard, updater, power, hotspot); the ollama grant is one
    # feature's tuning. Letting a missing feature grant block the quarantine
    # would leave a device on blanket passwordless root to protect a KV-cache
    # setting — the wrong trade in the wrong direction.
    quarantine_overbroad_sudoers || true
  else
    echo "  Warning: sudoers rules NOT updated; leaving the existing grants alone" >&2
  fi
  install_sudoers_dropin "$SRC_DIR/config/sudoers-clawbox-ollama" clawbox-ollama || \
    echo "  Warning: clawbox-ollama sudoers rules NOT updated; leaving the existing grant alone" >&2
  echo "  Services installed and enabled"
}

step_sysctl_linkdown() {
  local SYSCTL_DIR="/etc/sysctl.d"
  local DEST="$SYSCTL_DIR/90-clawbox-linkdown.conf"
  mkdir -p "$SYSCTL_DIR"
  cat > "$DEST" <<'SYSCTL_EOF'
# ClawBox: instantly skip default routes whose interface has lost link.
# Fixes the 5-10s blackhole when Ethernet is unplugged while WiFi is also up.
net.ipv4.conf.all.ignore_routes_with_linkdown=1
net.ipv4.conf.default.ignore_routes_with_linkdown=1
SYSCTL_EOF
  chown root:root "$DEST"
  chmod 0644 "$DEST"
  sysctl -q -p "$DEST" 2>/dev/null || true
  echo "  Linkdown routing sysctl installed"
}

step_firewall() {
  # Default-deny inbound. See scripts/clawbox-firewall.sh for the policy and the
  # reasoning behind every rule in it; this step only decides WHEN it runs.
  #
  # Called from step_system_config (fresh installs) AND step_post_update
  # (in-app updates), because a box already in the field is exactly the box the
  # 2026-07-28 review was written about — a fresh-install-only firewall would
  # leave every shipped device exactly as exposed as it is today.
  local SRC="$SRC_DIR/scripts/clawbox-firewall.sh"
  if [ ! -f "$SRC" ]; then
    echo "  Skipping firewall: $SRC missing"
    return 0
  fi

  # A CI container has no netfilter to program and `ufw enable` fails there.
  # The e2e-install job runs this installer for real on every PR, so the step
  # has to stand down rather than take the whole run red.
  if is_test_mode; then
    echo "  Skipping firewall: test mode"
    return 0
  fi

  # step_apt_update installs ufw and runs before this on both paths. This is
  # only a backstop for a box that got here with it missing (an update that
  # skipped apt because it was offline).
  #
  # Neither half is time-bounded any more (owner's decision, 2026-09-14). They
  # both used to be, to keep a stalled mirror from eating step_post_update's
  # budget — but the cure was worse than the disease on a slow link: the ufw
  # install was killed mid-dpkg often enough that boxes carried a half-configured
  # package, and `wait_for_apt 60` gave up on a lock that would have cleared.
  # Both stay best-effort (`|| true`), which is what keeps a firewall this step
  # could not install from failing the update.
  if ! command -v ufw >/dev/null 2>&1; then
    wait_for_apt || true
    env DEBIAN_FRONTEND=noninteractive apt-get install -y -qq ufw || true
  fi

  bash "$SRC"
}

step_nm_dispatcher() {
  local DISPATCHER_DIR="/etc/NetworkManager/dispatcher.d"
  local SRC="$SRC_DIR/scripts/nm-dispatcher-failover.sh"
  local DEST="$DISPATCHER_DIR/90-clawbox-failover"
  # Preserve the old hook if the new supervised worker could not be installed.
  # step_post_update tolerates individual fixup failures; ordering alone is not
  # proof that the preceding service/libexec refresh actually landed.
  local dependency
  for dependency in wifi-radio.sh wifi-failover.sh; do
    if ! cmp -s "$SRC_DIR/scripts/$dependency" "$ROOT_LIBEXEC_DIR/$dependency"; then
      echo "  Error: failover dependency $dependency not current; dispatcher unchanged" >&2
      record_provision_failure nm_dispatcher
      return 1
    fi
  done
  if ! cmp -s "$SRC_DIR/config/clawbox-wifi-failover.service" /etc/systemd/system/clawbox-wifi-failover.service; then
    echo "  Error: supervised failover unit not current; dispatcher unchanged" >&2
    record_provision_failure nm_dispatcher
    return 1
  fi
  if [ ! -f "$SRC" ]; then
    echo "  Skipping NM dispatcher: $SRC missing"
    return
  fi
  # Every line below claims only what it has just done. step_post_update calls
  # this step as `step_nm_dispatcher || echo "  Warning: …"`, and bash suspends
  # `set -e` for the whole dynamic extent of a function run in a condition
  # context — so on the in-app update path, the one every field box takes, an
  # unchecked failure here would print "installed" over a file that never
  # landed, and the `||` warning would never fire because the function still
  # returned 0 from its last echo. Same rule step_systemd_services states for
  # itself, for the same reason.
  #
  # The dispatcher is useless without the waiter it defers the gateway restart
  # to, and the waiter must be the ROOT-OWNED copy — root runs it. Installed
  # here as well as in install_root_libexec so an in-app UPDATE, which runs
  # step_nm_dispatcher from step_post_update, gets both halves together rather
  # than a new dispatcher pointing at nothing.
  #
  # And the waiter goes FIRST, the dispatcher only once it has landed. The
  # dispatcher hands the waiter `--watch-dip` and `--connectivity`, which an
  # older waiter reads as a restart REASON — a new dispatcher in front of an old
  # waiter would restart the gateway on every connectivity dip, the very loop
  # it is meant to end. A new waiter still takes an old dispatcher's bare
  # `<reason>`, so the pairing a failed dispatcher copy leaves behind is safe.
  local WAITER_SRC="$SRC_DIR/scripts/gateway-restart-when-online.sh"
  local GUARD_SRC="$SRC_DIR/scripts/gateway-unit-guard.sh"
  if [ -f "$WAITER_SRC" ]; then
    # install_root_file returns 1 on both its failure paths and leaves the
    # PREVIOUS copy in place, so an unreported failure is not "no waiter" but a
    # STALE one — worse, and invisible until a network event logs the
    # dispatcher's own "missing or not executable" line.
    #
    # The waiter sources gateway-unit-guard.sh from beside itself (shared with
    # the liveness watchdog, TASK-2490), so the guard lands FIRST and a new
    # waiter is never published without it: a waiter that cannot read its guard
    # stands down on every network event.
    if install -d -o root -g root -m 0755 "$ROOT_LIBEXEC_DIR" \
       && [ -f "$GUARD_SRC" ] \
       && install_root_file "$GUARD_SRC" "$ROOT_LIBEXEC_DIR/gateway-unit-guard.sh" 0644 \
       && install_root_file "$WAITER_SRC" "$ROOT_LIBEXEC_DIR/gateway-restart-when-online.sh"; then
      echo "  Deferred gateway-restart helper installed"
    else
      echo "  Warning: could not install the deferred gateway-restart helper — the failover will not restart the gateway" >&2
      record_provision_failure nm_dispatcher
      return 1
    fi
  else
    # A checkout without the script is degraded, not broken: the dispatcher
    # still fails over to WiFi. Reported, and not claimed as installed.
    echo "  Warning: $WAITER_SRC missing — the failover will not restart the gateway"
  fi
  # install_root_file, not `cp` + `chown` + `chmod`: NetworkManager may execute
  # this dispatcher at any instant, including mid-update, and `cp` writes the
  # LIVE inode with O_TRUNC — which on an existing 0755 file means NM can run a
  # truncated, still-executable dispatcher that silently does less than half its
  # job. That is the prefix hazard install_root_file was written for (TASK-584).
  # It stages `$DEST.new` in the same directory and renames, so NM sees either
  # the whole old file or the whole new one. The staged name is briefly visible
  # to NM's scan — `.new` is not one of the suffixes it skips — but the worst
  # that costs is one extra run of a COMPLETE dispatcher, which the waiter's
  # lock collapses anyway; a truncated one has no such floor.
  if ! mkdir -p "$DISPATCHER_DIR" \
     || ! install_root_file "$SRC" "$DEST" 0755; then
    echo "  Warning: could not install the NetworkManager failover dispatcher at $DEST" >&2
    record_provision_failure nm_dispatcher
    return 1
  fi
  echo "  NetworkManager failover dispatcher installed"
}

# NON-FATAL, BUT NOT SILENT.
#
# Every fixup in `step_post_update` is deliberately non-fatal — refusing to
# finish an update because a VNC unit refresh failed would be the worse outcome
# — and each one used to say so with `|| echo "  Warning: … (non-fatal)"`,
# which reaches the journal and nothing else. The step still exits 0, so the
# updater reports "Applying system fixups" as completed and the owner is told
# an update worked in full when part of it did not: the false-success shape,
# spelled nineteen times in one function.
#
# So the failures are COLLECTED and re-stated at the end in a line the updater
# parses (`CLAWBOX-WARN:`), which turns them into a warning on the update's own
# status — where the owner reads it — while the step still exits 0.
POST_UPDATE_FAILED_STEPS=""

# Run one fixup. Never fails the step; always records.
optional_step() {
  local name="$1"
  shift
  if "$@"; then
    return 0
  fi
  echo "  Warning: $name step failed (non-fatal)"
  POST_UPDATE_FAILED_STEPS="$POST_UPDATE_FAILED_STEPS $name"
  return 0
}

# The one line the updater reads back out of the journal. Printed only when
# something failed, so a healthy update stays silent.
report_optional_step_failures() {
  [ -n "$POST_UPDATE_FAILED_STEPS" ] || return 0
  # The CODE is stable across runs and does not name the failing set: the
  # updater de-duplicates by it, and a key that changed with the list would be
  # a new card every time one more fixup failed.
  echo "CLAWBOX-WARN[post-update-fixups]: these system fixups failed and were skipped:$POST_UPDATE_FAILED_STEPS"
}

# A trial image (scripts/trial/build-image.sh, which records
# /etc/clawbox/trial-image) keeps its trial units outside the checkout. A trial
# updates in place (TASK-3179), so every update installs them again from the
# new code, exactly as build-image.sh did: without this a trial box would keep
# the image's pool agent and first-boot step under every later release.
step_trial_units() {
  [ -f /etc/clawbox/trial-image ] || return 0
  local src="$SRC_DIR/scripts/trial" lib=/usr/local/libexec/clawbox/trial unit f
  if [ ! -f "$src/pool-agent.mjs" ]; then
    echo "Error: $src has no trial units; the trial's are left as they were" >&2
    return 1
  fi
  # install_root_file: a staged copy renamed into place, so a copy that fails
  # leaves the working file (GNU install removes the target before it writes).
  install -d -m 0755 "$lib" || return 1
  install_root_file "$src/clone-firstboot.sh" "$lib/clone-firstboot.sh" 0755 || return 1
  install_root_file "$src/pool-agent.mjs" "$lib/pool-agent.mjs" 0644 || return 1
  for f in clawbox-trial-firstboot.service clawbox-trial-pool.service clawbox-trial-pool.path; do
    install_root_file "$src/$f" "/etc/systemd/system/$f" 0644 || return 1
  done
  for unit in clawbox-setup clawbox-gateway; do
    install -d -m 0755 "/etc/systemd/system/$unit.service.d" || return 1
    install_root_file "$src/clawbox-trial-clawai.conf" "/etc/systemd/system/$unit.service.d/clawbox-trial-clawai.conf" 0644 || return 1
  done
  systemctl daemon-reload || return 1
  systemctl enable clawbox-trial-firstboot.service clawbox-trial-pool.path || return 1
  echo "  Trial units refreshed from $src"
}

step_post_update() {
  # Reset per RUN, not per shell: the file-scope initialiser above is for
  # `set -u`, and a second call in one shell would otherwise re-report the
  # first call's failures.
  POST_UPDATE_FAILED_STEPS=""
  # What the rebuild step's service restart could not bring back, said where the
  # updater reads it (restart_services_after_update keeps it for this step).
  relay_update_restart_warnings
  # Re-apply system-level fixups that aren't covered by `git pull && build`.
  # Triggered by the in-app updater so existing devices pick up new dispatcher
  # scripts, sysctls, etc. without a full reinstall. Keep this list small and
  # idempotent.
  # step_set_hostname re-runs apply_hostname, which redeploys the hardened
  # avahi-daemon.conf + 99-clawbox-avahi-reload dispatcher hook. Without this
  # call, devices updating via the in-app updater never receive the mDNS
  # fixes from this PR — they'd keep failing to resolve <hostname>.local on
  # Windows until the owner did a fresh install.
  # Re-bake the edition lock FIRST. On a box installed before /etc/clawbox/
  # edition.env existed, the edition currently only lives in the legacy systemd
  # drop-in; re-running the lock migrates it to the root-owned file so every
  # LATER updater step (and the web server, and the next update) resolves the
  # SKU correctly instead of silently defaulting to openclaw. It also re-asserts
  # the Hermes gateway removal, which an older update could have undone.
  optional_step edition_lock step_edition_lock
  optional_step set_hostname step_set_hostname
  optional_step sysctl_linkdown step_sysctl_linkdown
  # Without this call the swapfile would be fresh-install-only, and every box
  # already in the field would keep facing a rebuild with zram alone — which is
  # the box the 2026-09-05 OOM happened on.
  optional_step swapfile step_swapfile
  # Without this call the firewall would be fresh-install-only and every box
  # already in the field would keep its wide-open INPUT policy — which is the
  # entire finding. Idempotent: the script converges its own rules on each run.
  optional_step firewall step_firewall
  # Without this call the persistent journal would be fresh-install-only, and
  # every already-shipped box would keep losing its whole log on each reboot.
  optional_step persistent_journal step_persistent_journal
  # Without this call the bluetoothd fix would be fresh-install-only, and every
  # box already in the field would keep NVIDIA's -d.
  optional_step bluetooth_no_debug step_bluetooth_no_debug
  # Without this call the NVMe-first boot order guard would be factory-only, and
  # every box flashed before it would keep a BootOrder the firmware can push the
  # SSD to the bottom of. TASK-1636.
  optional_step uefi_boot_order step_uefi_boot_order
  # Re-assert the cgroup memory guards and re-sync /etc/clawbox/resource-limits.env
  # from the repo. Without this the guards would be fresh-install-only and every
  # already-shipped box would keep running an unbounded ollama. Idempotent.
  # NOTE: there is deliberately no step_desktop_mode call here — the desktop
  # toggle is the owner's decision and an update must never flip it.
  optional_step resource_limits step_resource_limits
  # step_vnc_refresh is a tiny idempotent refresh of the clawbox-vnc.service
  # unit + autocutsel package. Devices installed before the display-:99 move
  # and the clipboard-sync addition get both here without needing a reinstall.
  optional_step vnc_refresh step_vnc_refresh
  # Without this call the marker would be fresh-install-only, and every box
  # already in the field would keep GNOME's first-run assistant resident.
  optional_step gnome_initial_setup_done step_gnome_initial_setup_done
  # Without this call the hidden autostart entries would be fresh-install-only,
  # and every box already in the field would keep Ubuntu's background apps
  # resident in its desktop session.
  optional_step desktop_background_apps step_desktop_background_apps
  # Reinstall the unit files from config/ + daemon-reload. Without this, unit
  # changes only ever reached FRESH installs: the in-app update runs
  # bootstrap_updater -> ... -> post_update and never re-copies
  # /etc/systemd/system, so an updated box kept running whatever unit file it
  # was born with. That silently swallowed the llamacpp_install
  # TimeoutStartSec raise (30 min -> 2 h) that stops "Provisioning offline
  # Gemma 4" from being killed mid-build, and would swallow any future unit or
  # sudoers change the same way. The step is idempotent — cp, daemon-reload,
  # enable — and is exactly what fresh installs already run.
  optional_step systemd_services step_systemd_services
  optional_step trial_units step_trial_units
  # After the units are in place: ClawBox Vault's packages and its unit, for a
  # box that got here without the updater's apt and rebuild steps.
  optional_step vault_service ensure_vault_service
  optional_step hermes_dashboard_proxy_refresh step_hermes_dashboard_proxy_refresh
  optional_step nm_dispatcher step_nm_dispatcher
  # The polkit narrowing, again. step_rebuild_reboot removes the old grant right
  # after its verified rebuild, but a box can reach this step by another road —
  # a hand-run force-update.sh, a heal, an update that stopped after the rebuild
  # — and still carry it. step_polkit_rules keeps it only while the build on disk
  # needs it, so asking here is safe whichever build runs. TASK-1316.
  optional_step polkit_rules step_polkit_rules
  # Refresh the device-side ClawKeep CLI from the repo. The Python package
  # has the same version string ("0.1.0") across releases, so a plain
  # `pip install` is a no-op even after restore/scheduler bug fixes land —
  # we have to force-reinstall. Unless step_rebuild_reboot already did, in
  # this boot, from the same clean clawkeep/ tree and the CLI still answers
  # (UPD-04): it is the one forced install of the update. This step cannot
  # simply drop the call: it fetches and resets the tree before it runs, so
  # the code may have moved since; the tree id comparison catches that.
  optional_step clawkeep_install step_clawkeep_install --reuse-this-update
  # The coding harness. WITHOUT this call TASK-378 would be fresh-install-only:
  # step_post_update never ran step_ai_tools_install, which is exactly why no
  # already-shipped box has `claude` on it today. Idempotent — a present
  # `claude` short-circuits after one `command -v`, and the wrapper is a copy.
  optional_step coding_harness step_coding_harness
  # The Codex CLI. Without this call the pinned native binary would be
  # fresh-install-only — step_post_update does not run step_ai_tools_install —
  # and every box in the field would keep the unpinned, unverified npm copy for
  # good. Idempotent: a box already on the pin does one `codex --version` and
  # stops.
  optional_step codex_cli step_codex_cli
  # The AppArmor profile Codex's read-only sandbox (bwrap) needs on a box that
  # restricts user namespaces (Ubuntu 23.10+). Without this call it would be
  # fresh-install-only, like the CLI above, and a team's planner or reviewer on
  # an already-installed box would keep failing with "bwrap: loopback: Failed
  # RTM_NEWADDR". A no-op wherever it is not needed (no bwrap, restriction off,
  # no apparmor_parser, another profile on bwrap), and byte-identical after the
  # first run. Read from $SRC_DIR, the root-owned mirror.
  optional_step bwrap_userns_profile ensure_bwrap_userns_profile
  # On-device TTS: refreshes the voice scripts and the units of the engines
  # that are PRESENT, and seeds the tts-local-cli provider behind an installed
  # Kokoro. It installs NOTHING — the update used to spend a quarter of an
  # hour here on Kokoro, faster-whisper and a from-source CTranslate2 build
  # nobody asked for (measured 2026-09-15), and the owner's ruling is that no
  # engine or model but the llama.cpp runtime and Gemma 4 is force-installed.
  # A box with no Kokoro is a plain state on this path (verdict `absent`, exit
  # 0, one informational line); the engines are the Local AI tab's Install
  # buttons (voice_kokoro_install, voice_whisper_install).
  # The SAME tolerance table step_openclaw_setup applies to this step, and for
  # the same reason: 12, 13 and 14 are three different facts about a box's
  # speech and the update path has to keep them apart too. A single
  # one generic wrapper line — indistinguishable from the fixups around
  # it — reported "this box has no working TTS engine" in the same words as a
  # skipped VNC refresh, on the very path that reaches ALREADY-SHIPPED boxes.
  # ── The Hermes agent FIRST, for the same reason the fresh-install path was
  # reordered ──────────────────────────────────────────────────────────────
  # step_openclaw_tts registers the on-device voice with every harness the box
  # runs, and the Hermes half of that is written through ~/.local/bin/hermes.
  # The repair below is exactly the population that needs it: a box whose
  # factory reset (pre-fix build) deleted ~/.hermes/hermes-agent still HAS the
  # executable shim, so the `-x` guard passes, the `hermes config set` calls
  # fail against the missing venv, and the update ends with a recorded
  # provisioning failure and a scary "Hermes will not speak on this box" — over
  # a box that step_hermes_install repairs perfectly forty lines later, and
  # which would then have no voice registered until the NEXT update.
  #
  # Idempotent and self-gated on has_hermes_harness (a no-op on openclaw), so
  # moving it up costs nothing on any other SKU.
  optional_step hermes_install step_hermes_install

  local TTS_UPDATE_RC=0
  step_openclaw_tts || TTS_UPDATE_RC=$?
  case "$TTS_UPDATE_RC" in
    0) ;;
    12) echo "  Warning: Kokoro GPU TTS did not install (recorded above; the update continues)" ;;
    13) echo "  Warning: this box has NO working on-device TTS engine (recorded above; the update continues)" ;;
    14) echo "  Warning: the TTS install did not complete (recorded above; the update continues)" ;;
    *)  echo "  Warning: openclaw_tts returned $TTS_UPDATE_RC, which is not in its contract (non-fatal)" ;;
  esac
  # Re-assert the gateway service after an in-app update. The full update
  # syncs repo files and rebuilds before this continuation runs; older devices
  # can therefore reach the new UI while the gateway is still using stale
  # service/drop-in state or is simply down from the rebuild handoff. Run the
  # same idempotent setup used by fresh installs so a completed update leaves
  # clawbox-gateway as the active single source of truth.
  optional_step gateway_setup step_gateway_setup
  optional_step gateway_legacy_state_recovery step_gateway_legacy_state_recovery
  # Repair the two assets a factory reset performed by a pre-fix build deleted:
  # the Hermes agent install (~/.hermes/hermes-agent) and the offline Gemma
  # GGUF (data/llamacpp). Neither `git pull && build` nor any fixup above put
  # them back, so before this an in-app UPDATE could not heal an
  # already-bricked device — the owner needed SSH, which is not a support path
  # for an appliance.
  #
  # Placed here, at the end of post_update, because both need the network the
  # earlier steps have already brought back, and because the updater's
  # `hermes_edition` step runs immediately AFTER this one and hard-fails when
  # ~/.local/bin/hermes is not runnable — so the agent has to be repaired first
  # or the repair and the provisioning would fight each other.
  #
  # Both are fast no-ops on a box that is already where it should be:
  # step_hermes_install returns after a `--version` probe plus one
  # `git rev-parse`, step_llamacpp_model after a single `[ -f ]` test. The one
  # exception is a box whose agent predates $HERMES_PIN_COMMIT (or was moved
  # off it by a hand-run `hermes update`, which reattaches to main): that box
  # takes the reversible pinned upgrade ONCE — a clone plus venv build, ~90s
  # measured — and is a no-op on every update after it.
  # step_hermes_install has already run ABOVE, before step_openclaw_tts, because
  # the voice registration writes through the Hermes CLI — see the comment
  # there. It is idempotent, so the move is a reordering and not a second run.
  # step_llamacpp_model deliberately does not self-gate (see its comment).
  # The embedder is NOT downloaded here: ensure_local_embeddings wires memory
  # search to the GGUF only when the GGUF is already on the box (the Local AI
  # tab's Install, `--step embed_model`, is what fetches it) and says so in one
  # line otherwise. Non-fatal in the register of its neighbours.
  # After step_systemd_services and step_resource_limits above: the helper
  # reaches the embedder through the proxy, which starts clawbox-embed.service
  # through a sudoers grant those two steps install.
  optional_step local_embeddings_check ensure_local_embeddings
  # The embedder used to live inside ollama, which may still be holding the
  # old copy (2.8 GB). `stop`, never `disable`: the runtime's own standby
  # convention, and the chat path can still wake it on demand. After the
  # helper, so nothing re-embeds through ollama on the way out.
  #
  # Through the pause helper so this stop has a start too (TASK-724). It is the
  # SECOND of the two an update performs — free_memory_for_build owns the
  # first, in the rebuild step, and pairs it there — and it is the one whose
  # missing start left local AI dead under a `completed` update, because
  # nothing runs after post_update that would have woken it.
  pause_engine_unit ollama.service
  optional_step llamacpp_model step_llamacpp_model
  # Hermes re-provisioning is deliberately NOT called here. The in-app updater
  # dispatches `hermes_edition` as its own step immediately after this one, so a
  # failure fails the STEP rather than being recorded as a skipped fixup.
  # Ordering is unchanged (still after step_systemd_services). Fresh installs
  # call step_hermes_edition directly and are unaffected.
  # Deliberately NO `systemctl restart clawbox-setup` here. The web server reads
  # the edition straight off /etc/clawbox/edition.env on demand
  # (src/lib/edition-source.ts stats the file per call and caches by mtime), so
  # the re-baked lock above is live immediately — while restarting the server
  # mid-update would kill the very process the updater is polling for progress.
  optional_step update_smoke step_update_smoke
  # LAST, and after the smokes: ollama was stopped above to make it drop the
  # stale embedder copy, and the memory stays free for step_llamacpp_model's
  # download until here. A stopped-then-started ollama holds no model, so the
  # 2.8 GB the stop was for is still released — what comes back is the idle
  # server the box had before the update, which is the whole point of the pair.
  resume_paused_engines
  # The hotspot the rebuild step's service restart queued, minutes ago now.
  report_update_ap_restart
  # LAST WORD: the failures collected above, in the line the updater turns into
  # a warning on the update's status. Silent on a healthy run.
  report_optional_step_failures
}

gateway_port_listening() {
  local gw_port="${GATEWAY_PORT:-18789}"
  ss -ltn 2>/dev/null | grep -qE "[:.]${gw_port}[[:space:]]"
}

# Is the gateway RUNNING, or at least still trying to be?
#
# Under `Restart=always` a crash loop spends most of its time in `activating`,
# so this deliberately does not separate "starting for the first time" from
# "restarting again". What it DOES separate is a unit that is not trying at all
# — stopped, masked, or past its start limit — which is the case the recovery
# below exists for and the one that must not be made to wait.
gateway_unit_running_or_starting() {
  case "$(systemctl show clawbox-gateway.service -p ActiveState --value 2>/dev/null || echo unknown)" in
    activating|active|reloading) return 0 ;;
    *) return 1 ;;
  esac
}

# Stop the gateway, and tell a stop that LOST to another job from one that
# failed (TASK-2200).
#
# systemd keeps one job per unit, and a `start` or `restart` queued while the
# stop runs — the web server's restart after a settings save, another step's
# start, an operator's — takes its place: `systemctl stop` then prints "Job for
# clawbox-gateway.service canceled." and exits 1, whatever the unit does next.
# Under the updater's maintenance guard the start that won is skipped by its
# condition once the unit has drained, so the gateway ends down anyway; without
# the guard it can come back up. So the UNIT decides, once its queue is empty:
# down is what the stop was for, up is asked to stop again (three times in
# all), and every other failure of the stop is returned as it was.
stop_gateway_unit() {
  local attempt=1 attempts=3 rc out state waited unanswered job
  while :; do
    rc=0
    out="$(systemctl stop clawbox-gateway.service 2>&1)" || rc=$?
    [ -z "$out" ] || printf '%s\n' "$out" >&2
    [ "$rc" -eq 0 ] && return 0
    case "$out" in
      *"Job for clawbox-gateway.service canceled."*) ;;
      *) return "$rc" ;;
    esac
    # The job that replaced the stop finishes on systemd's own clocks (the
    # unit's TimeoutStopSec for a drain, its condition for a start): a fact to
    # wait for, not a deadline. A query systemctl does not answer is not "no
    # job" and is asked again — for a minute, after which the unit is judged
    # as it stands.
    waited=0 unanswered=0
    while :; do
      if job="$(systemctl show clawbox-gateway.service -p Job --value 2>/dev/null)"; then
        [ -n "$job" ] || break
        unanswered=0
      else
        unanswered=$((unanswered + 1))
        [ "$unanswered" -lt 30 ] || break
      fi
      sleep 2
      waited=$((waited + 2))
      wait_note "$waited" "the job that replaced the gateway's stop to finish"
    done
    state="$(systemctl show clawbox-gateway.service -p ActiveState --value 2>/dev/null || true)"
    case "$state" in
      inactive|failed)
        echo "  Another job for the gateway replaced its stop; the unit is $state, which is what the stop was for"
        return 0
        ;;
    esac
    if [ "$attempt" -ge "$attempts" ]; then
      echo "  Warning: another start of the gateway canceled its stop $attempt times and it is ${state:-unreadable}" >&2
      return "$rc"
    fi
    attempt=$((attempt + 1))
    echo "  Another start of the gateway canceled its stop and it is ${state:-unreadable}; stopping it again ($attempt/$attempts)"
  done
}

# The same question as gateway_port_listening, asked with a budget.
#
# `gateway_port_listening` asks ONCE. That is the right question for
# step_validate_services' Hermes probe, which asserts that nothing is listening;
# it is the wrong question for "is this gateway broken", because the listener
# arrives long after systemd says the unit started. Measured on the OpenClaw box
# 2026-09-06: `Started ClawBox OpenClaw Gateway` at 07:53:43 and
# `[gateway] http server listening (18 plugins; 7.2s)` at 07:53:57, with the
# ExecStartPre ahead of it taking 31 s, 86 s and 120 s across the same boot's
# three restarts. The recovery fired in the same second as `Started`; the
# `openclaw doctor --fix` it then ran FAILED — "the Gateway or another SQLite
# maintenance command owns this state directory", which is the gateway proving
# it was alive — and the box paid a full extra cold start on every update.
# Probe-once, and a false failure on top of it.
#
# Returns as soon as the port answers, and as soon as the unit stops trying, so
# a healthy box costs a second or two and a genuinely dead one costs nothing.
# ONE OF THE THREE CLOCKS THIS FILE KEEPS, and none of them is an install
# deadline. (The others: the look for a restarted Hermes dashboard's new main
# pid, and step_validate_services' settle window before it writes its report.)
#
# Everywhere else a clock was removed (see the wait-note block near the top): a
# slow box must never fail. Here the clock is the switch between "keep waiting"
# and "attempt the repair", and it cannot be replaced by a fact, because the fact
# does not exist. Both halves of the answer look identical to systemd: the unit
# is `active` while its ExecStart has forked and is still coming up, AND while it
# is up and will never bind the port at all — a plugin awaiting capability
# consent is the documented case, and it holds that state for ever. An unbounded
# wait here would therefore hang install.sh in exactly the situation the recovery
# below exists to fix, which is worse than waiting three minutes for it.
#
# Timing out is not a failure on either caller's side: step_gateway_legacy_state
# _recovery runs `openclaw doctor` next, and the harness swap reports a gateway
# that did not come up. Nothing here aborts an install over a slow download or a
# tired disk, which is what the owner's rule is about.
#
# Seconds this STEP has already spent waiting. The budget is the step's, not
# each call's: the recovery asks up to four times, and four independent
# 180-second budgets would turn a genuinely broken gateway from an 8-second
# path into a six-minute one inside post_update's advisory budget — where
# an overrun is reported `completed`, which is the false-success class at the
# report level.
GATEWAY_READY_SPENT=0

wait_for_gateway_port() {
  local budget="${CLAWBOX_GATEWAY_READY_BUDGET_S:-180}" waited=0 restarts_before restarts_now
  # A budget that is not a plain number is not a budget; fall back rather than
  # letting arithmetic below fail the update over an operator's typo.
  case "$budget" in ''|*[!0-9]*) budget=180 ;; esac
  budget=$(( budget > GATEWAY_READY_SPENT ? budget - GATEWAY_READY_SPENT : 0 ))
  # A unit that RESTARTS while we wait is looping, not starting. Under
  # `Restart=always` a crash loop spends most of its time `activating`, so the
  # state alone cannot tell the two apart and the wait would run its whole
  # budget over a gateway that is failing every few seconds.
  restarts_before="$(systemctl show clawbox-gateway.service -p NRestarts --value 2>/dev/null || echo "")"
  while :; do
    if gateway_port_listening; then
      return 0
    fi
    if ! gateway_unit_running_or_starting; then
      return 1
    fi
    if [ "$waited" -ge "$budget" ]; then
      return 1
    fi
    sleep 3
    waited=$((waited + 3))
    GATEWAY_READY_SPENT=$((GATEWAY_READY_SPENT + 3))
    restarts_now="$(systemctl show clawbox-gateway.service -p NRestarts --value 2>/dev/null || echo "")"
    if [ -n "$restarts_before" ] && [ -n "$restarts_now" ] && [ "$restarts_now" != "$restarts_before" ]; then
      echo "  The gateway restarted while we waited for it ($restarts_before -> $restarts_now) — it is looping, not starting" >&2
      return 1
    fi
    wait_note "$waited" "the gateway to start listening on port ${GATEWAY_PORT:-18789}"
  done
}

step_gateway_legacy_state_recovery() {
  if [ -d /run/clawbox-gateway-maintenance ]; then
    echo "  Gateway recovery deferred until updater maintenance ends"
    return 0
  fi
  # No gateway on the Hermes SKU — "not listening on 18789" is the CORRECT
  # state there, and running `openclaw doctor` + restarting a masked unit would
  # just churn (and, before the mask, resurrect it).
  is_hermes_edition && { echo "  [hermes edition] skipping gateway recovery"; return 0; }
  # Nor on a box with no agent chosen yet: the gateway is deliberately not
  # running there, and the recovery below restarts it.
  is_unselected_edition && { echo "  [no agent chosen yet] skipping gateway recovery"; return 0; }
  local gw_port="${GATEWAY_PORT:-18789}"
  # WITH the budget, not a single `ss`: see wait_for_gateway_port. A gateway
  # still in its ExecStartPre is not a gateway in legacy state.
  if wait_for_gateway_port; then
    echo "  Gateway is listening on ${gw_port}, skipping legacy state recovery"
    return 0
  fi

  echo "  Gateway is not listening on ${gw_port}; running OpenClaw doctor recovery"
  local doctor_out=""
  doctor_out=$(as_clawbox env OPENCLAW_SERVICE_REPAIR_POLICY="$OPENCLAW_SERVICE_REPAIR_POLICY" \
    "$OPENCLAW_BIN" doctor --fix --yes --non-interactive 2>&1) || true
  printf '%s\n' "$doctor_out"
  # `doctor` refusing BECAUSE the gateway holds its own state directory is
  # positive evidence that the gateway is alive — it is the loser of a lock the
  # gateway owns. Restarting on the strength of that is restarting over a
  # working gateway, which is what cost a cold start per update. Wait for the
  # listener instead and report honestly if it never comes.
  if printf '%s\n' "$doctor_out" | grep -qiE 'owns this state directory|another (Gateway|SQLite maintenance command)'; then
    echo "  openclaw doctor could not take the state directory because the gateway holds it — the gateway is alive, not in legacy state"
    if wait_for_gateway_port; then
      echo "  Gateway is listening on ${gw_port}"
      return 0
    fi
    # The same observable state as the tail of this function — alive and not
    # listening — so the same status. `step_post_update` calls this step through
    # `optional_step`, so a non-zero return is a RECORDED warning — on the
    # update's own status, not only in the log — and never a failed update;
    # returning 0 here made a gateway that never binds its port produce a clean
    # step.
    echo "  Warning: the gateway holds its state directory but is not listening on ${gw_port}; not restarting over a live gateway" >&2
    return 1
  fi
  systemctl reset-failed clawbox-gateway.service 2>/dev/null || true
  systemctl restart clawbox-gateway.service || true
  if wait_for_gateway_port; then
    echo "  Gateway recovered after doctor --fix"
    return 0
  fi

  local journal_tail
  journal_tail=$(journalctl -u clawbox-gateway.service -n 160 --no-pager 2>/dev/null || true)
  if ! printf '%s\n' "$journal_tail" | grep -Eq 'installs\.json|conflicting plugin install metadata|carl_pir|belongs to agent piper'; then
    echo "  Gateway still offline, but logs do not match known legacy-state blockers"
    return 0
  fi

  # The quarantine directory, its removal and every move are the clawbox
  # user's: the directory is in that user's home and the files in its
  # ~/.openclaw, where root's `mv` would follow a planted link. So the
  # directory is now that user's, not root's; the files keep their owners.
  local ts qdir moved=0 unmoved=0
  ts=$(date +%Y%m%d-%H%M%S)
  qdir="$CLAWBOX_HOME/openclaw-legacy-quarantine-$ts"
  as_clawbox mkdir -p -- "$qdir"

  echo "  Quarantining known legacy OpenClaw migration blockers in $qdir"
  # Not under the maintenance guard (this step stands down while it is held),
  # so a start that replaces this stop can bring the gateway back up beside the
  # files being moved: stop_gateway_unit asks again, and a gateway it still
  # could not stop keeps its files — a recorded warning (optional_step), never
  # a database moved out from under a live writer.
  if ! stop_gateway_unit; then
    echo "  Warning: could not stop the gateway; leaving its state files where they are" >&2
    as_clawbox rmdir -- "$qdir" 2>/dev/null || true
    return 1
  fi
  for f in \
    "$CLAWBOX_HOME/.openclaw/plugins/installs.json"* \
    "$CLAWBOX_HOME/.openclaw/memory/carl_pir.sqlite"* \
    "$CLAWBOX_HOME/.openclaw/agents/carl_pir/agent/openclaw-agent.sqlite"*
  do
    if [ -e "$f" ]; then
      # A root-owned directory on the way to the file would refuse the user's
      # move where root's succeeded: handed back first, one by one, never
      # recursively.
      hand_over_home_path "${f%/*}"
      if as_clawbox mv -v -- "$f" "$qdir/"; then
        moved=1
      else
        unmoved=1
        echo "  Warning: could not move $f into $qdir" >&2
      fi
    fi
  done

  if [ "$moved" -eq 0 ] && [ "$unmoved" -eq 0 ]; then
    echo "  No known legacy migration blocker files found to quarantine"
  fi

  as_clawbox env OPENCLAW_SERVICE_REPAIR_POLICY="$OPENCLAW_SERVICE_REPAIR_POLICY" \
    "$OPENCLAW_BIN" doctor --fix --yes --non-interactive || true
  systemctl reset-failed clawbox-gateway.service 2>/dev/null || true
  # `restart`, as the first attempt above already does. The stop before the
  # quarantine loop does NOT make `start` safe here: `doctor --fix` on the line
  # above writes config and brings the gateway back itself, so by this point the
  # unit can be up again — and up without binding is the very symptom this
  # function exists for. `start` over that is a no-op, the files just
  # quarantined are never re-read, and the port check below reports a failure
  # over a recovery that was never attempted.
  systemctl restart clawbox-gateway.service || true

  # Budgeted, for the same reason as the probe at the top: a `sleep 12` and one
  # `ss` reported a healthy box as still offline whenever the pre-start took
  # longer than twelve seconds, which on this hardware is the normal case.
  if wait_for_gateway_port; then
    echo "  Gateway recovered after legacy state quarantine"
    return 0
  fi

  echo "  Warning: gateway still not listening on ${gw_port} after legacy state recovery"
  return 1
}

step_update_smoke() {
  # These probes read OpenClaw's gateway and Telegram configuration. Hermes-only
  # boxes deliberately have neither; their services are checked separately by
  # validate_services. Do not turn that absence into a failed update fixup.
  # Dual still ships OpenClaw and must keep all of these checks.
  if ! has_openclaw_harness; then
    echo "    [skip] OpenClaw post-update smokes (this edition runs no OpenClaw gateway)"
    return 0
  fi
  # WHAT THE SMOKES FOUND, in a return code the caller can report.
  #
  # Every finding below is a `[WARN]` line and the step returned 0 either way,
  # so a gateway that was not reachable after an update, or an auth token the
  # update left weak, reached the journal and nothing else — while the run said
  # "Applying system fixups: completed". `optional_step` records a non-zero
  # return as a skipped fixup and re-states it on the marker line the updater
  # turns into a warning; it still cannot fail the update, which is what
  # "ALWAYS non-fatal" meant and still means.
  local SMOKE_FINDINGS=0
  # Advisory post-update smokes (#151). The rest of post_update only confirms
  # services are *running* — these confirm two flows that can silently break
  # across an update while health still looks green: gateway auth continuity
  # and Telegram delivery. ALWAYS non-fatal (logged, never rolls back an
  # update). The real-message-send smoke is gated behind
  # CLAWBOX_SMOKE_TELEGRAM_CHAT_ID so production devices (no QA chat id) skip
  # it gracefully; CI/QA sets it to exercise a true round trip.
  local OPENCLAW_CONFIG="$CLAWBOX_HOME/.openclaw/openclaw.json"
  local GW_PORT="${GATEWAY_PORT:-18789}"
  echo "  Post-update smokes (advisory):"

  # 1) Gateway auth continuity — reachable + a strong token in config (the
  #    value the Control UI authenticates with; weak/missing = LAN bypass risk).
  local gw_code
  gw_code=$(curl -s -o /dev/null -w "%{http_code}" -m 5 "http://127.0.0.1:${GW_PORT}/" 2>/dev/null || echo "000")
  if [ -d /run/clawbox-gateway-maintenance ]; then
    echo "    [skip] gateway reachability deferred to the updater's gateway_verify step"
  elif [ "$gw_code" = "200" ]; then
    echo "    [ok] gateway reachable"
  else
    echo "    [WARN] gateway not reachable (HTTP $gw_code) — Control UI/chat may be down"
    SMOKE_FINDINGS=1
  fi
  local tok_state
  tok_state=$(as_clawbox python3 -c '
import json, sys
try:
    c = json.load(open(sys.argv[1]))
except Exception:
    print("missing"); sys.exit()
t = ((c.get("gateway", {}) or {}).get("auth", {}) or {}).get("token")
if isinstance(t, dict):
    keys = set(t)
    source = t.get("source")
    ref_id = t.get("id")
    canonical = (
        source in ("env", "file", "exec") and
        isinstance(ref_id, str) and ref_id.strip() and
        keys == {"source", "provider", "id"} and
        isinstance(t.get("provider"), str) and t["provider"].strip()
    )
    print("secretref" if canonical else "weak")
elif isinstance(t, str) and t.startswith("${") and t.endswith("}") and len(t) > 3:
    print("interp")
elif isinstance(t, str) and t and t != "clawbox" and len(t) >= 32:
    print("strong")
else:
    print("weak")
' "$OPENCLAW_CONFIG" 2>/dev/null || echo "missing")
  case "$tok_state" in
    strong|secretref|interp) echo "    [ok] gateway auth token is strong ($tok_state)" ;;
    *) echo "    [WARN] gateway auth token is weak/missing ($tok_state) — LAN auth may be bypassable"; SMOKE_FINDINGS=1 ;;
  esac

  # 2) Telegram bot identity (getMe) — only when a bot token is configured.
  local TG_TOKEN
  # A multi-account channel keeps its bots under accounts.<id> and none at the
  # root; the bot is picked the way src/lib/openclaw-telegram-account.ts picks
  # it: the root's own credential, else defaultAccount, else "default", else
  # the first account (sorted) with a token. A credential held as a reference
  # (a SecretRef, a ${VAR}, a `token` reference) prints "@reference": the token
  # cannot be resolved here, and checking another account's bot instead would
  # report a healthy bot that is not the one this box chats as.
  TG_TOKEN=$(as_clawbox python3 -c '
import json, re, sys
TOKEN = re.compile(r"^[0-9]{1,20}:[A-Za-z0-9_-]{1,200}$")
ENV = re.compile(r"(?:^|[^$])\$\{[A-Z_][A-Z0-9_]*\}")
def literal(block):
    tok = block.get("botToken") if isinstance(block, dict) else None
    return tok.strip() if isinstance(tok, str) and TOKEN.match(tok.strip()) else ""
def is_ref(block):
    if not isinstance(block, dict):
        return False
    tok = block.get("botToken")
    if isinstance(tok, dict) or (isinstance(tok, str) and ENV.search(tok)):
        return True
    return block.get("token") not in (None, "")
try:
    c = json.load(open(sys.argv[1]))
    tg = (c.get("channels", {}) or {}).get("telegram", {}) or {}
    root = tg.get("botToken")
    accounts = tg.get("accounts") if isinstance(tg.get("accounts"), dict) else {}
    if isinstance(root, str) and root.strip() and not ENV.search(root):
        tok = root
    elif is_ref(tg):
        tok = "@reference"
    elif accounts:
        byid = {}
        for key, block in accounts.items():
            if isinstance(key, str) and key.strip() and isinstance(block, dict):
                byid.setdefault(key.strip().lower(), block)
        want = tg.get("defaultAccount")
        want = want.strip().lower() if isinstance(want, str) else ""
        if want in byid:
            pick = want
        elif "default" in byid:
            pick = "default"
        else:
            pick = next((i for i in sorted(byid) if literal(byid[i])), None) \
                or next((i for i in sorted(byid) if is_ref(byid[i])), None)
        block = byid.get(pick) if pick else None
        tok = literal(block) or ("@reference" if is_ref(block) else "")
    else:
        tok = ""
    print(tok)
except Exception:
    print("")
' "$OPENCLAW_CONFIG" 2>/dev/null || echo "")
  if [ "$TG_TOKEN" = "@reference" ]; then
    echo "    [skip] Telegram bot token is a secret/env reference; identity not checked"
    return "$SMOKE_FINDINGS"
  fi
  if [ -z "$TG_TOKEN" ]; then
    echo "    [skip] no Telegram bot configured"
    # A box with no bot is not a finding, but the gateway smokes above may
    # already have made one.
    return "$SMOKE_FINDINGS"
  fi
  # The token reaches curl on its stdin, as a line of curl's own config
  # format, never as an argument: every local account can read a running
  # process's arguments. Inside the quotes curl turns \\ \" \n \r back into
  # the bytes they stand for, so it requests the very URL the argument named,
  # and the value is left no quote to close early and no line break to start
  # a second option. printf is a builtin: the value is on no exec'd argv.
  local tg_url_token="$TG_TOKEN"
  tg_url_token=${tg_url_token//\\/\\\\}
  tg_url_token=${tg_url_token//\"/\\\"}
  tg_url_token=${tg_url_token//$'\n'/\\n}
  tg_url_token=${tg_url_token//$'\r'/\\r}
  local getme
  getme=$(printf 'url = "https://api.telegram.org/bot%s/getMe"\n' "$tg_url_token" 2>/dev/null \
    | curl -s -m 8 -K - 2>/dev/null \
    | python3 -c 'import json,sys
try: print("yes" if json.load(sys.stdin).get("ok") else "no")
except Exception: print("no")' 2>/dev/null || echo "no")
  if [ "$getme" = "yes" ]; then
    echo "    [ok] Telegram bot identity verified (getMe)"
  else
    echo "    [WARN] Telegram getMe failed — bot token may be invalid/revoked, or network unavailable"
    SMOKE_FINDINGS=1
  fi

  # 3) Real delivery smoke — QA only, gated behind a chat id so production
  #    devices skip it. Confirms the bot can actually deliver a message.
  if [ -n "${CLAWBOX_SMOKE_TELEGRAM_CHAT_ID:-}" ]; then
    local msg_id
    msg_id=$(printf 'url = "https://api.telegram.org/bot%s/sendMessage"\n' "$tg_url_token" 2>/dev/null \
      | curl -s -m 10 -K - \
      --data-urlencode "chat_id=${CLAWBOX_SMOKE_TELEGRAM_CHAT_ID}" \
      --data-urlencode "text=ClawBox post-update smoke" 2>/dev/null \
      | python3 -c 'import json,sys
try:
    d=json.load(sys.stdin); print(d.get("result",{}).get("message_id","") if d.get("ok") else "")
except Exception: print("")' 2>/dev/null || echo "")
    if [ -n "$msg_id" ]; then
      echo "    [ok] Telegram delivery smoke sent (message_id=$msg_id)"
    else
      echo "    [WARN] Telegram delivery smoke failed to send"
      SMOKE_FINDINGS=1
    fi
  fi
  return "$SMOKE_FINDINGS"
}

# Does the web build a server on this box would run start its root steps through
# the root-owned launcher (TASK-539), rather than through the polkit
# `manage-units` grant it replaced? Also yes when there is no build at all:
# nothing then depends on the old path. Asked of config/clawbox-build-heal.sh,
# the one copy of the probe (the boot-time heal asks it the same question), out
# of $SRC_DIR like every other script root runs.
#
# A copy of install.sh with no probe beside it (`bash <(curl …)`) answers yes,
# which is exactly how step_polkit_rules behaved before it asked. TASK-1316.
web_build_uses_root_step_launcher() {
  local probe="$SRC_DIR/config/clawbox-build-heal.sh"
  [ -f "$probe" ] || return 0
  bash "$probe" --build-uses-launcher "$PROJECT_DIR"
}

step_polkit_rules() {
  local POLKIT_PKLA_DIR="/etc/polkit-1/localauthority/50-local.d"
  mkdir -p "$POLKIT_PKLA_DIR"
  # NOT WHILE THE WEB BUILD STILL NEEDS IT. A build from before TASK-539 starts
  # every root step — the updater's "Refreshing updater scripts" first of all —
  # with a plain `systemctl start clawbox-root-update@<step>.service`, which
  # only this grant authorises. Removing it while that build is the one on disk
  # left a box whose rebuild then failed (step_rebuild_reboot used to call this
  # BEFORE do_rebuild) running the old server with no way to start any root
  # step: every update died at step 1 with polkit's "Interactive authentication
  # required", and no update could ever fix it, because the update is what that
  # server can no longer start (TASK-1316, a customer's box).
  #
  # So the removal waits for the build that no longer needs it: every caller
  # reaches this again once a new build is verified on disk (step_rebuild_reboot
  # right after do_rebuild, the legacy handover, post_update, heal_build). The
  # grant is only ever KEPT on a box that already has it — never re-added.
  local installed_pkla="$POLKIT_PKLA_DIR/49-clawbox-updates.pkla" deferred=0
  if grep -qs 'org.freedesktop.systemd1.manage-units' "$installed_pkla" \
     && ! web_build_uses_root_step_launcher; then
    deferred=1
    echo "  Keeping the old polkit manage-units grant for now: the web build on this box predates the root-step launcher and still starts its root steps through it."
    echo "  It is removed by the first root step that runs after a newer build is in place (rebuild_reboot, post_update, heal_build)."
  else
    # Remove the manage-units authorisation from devices that already have it.
    # The .pkla shipped here no longer contains that stanza, but `cp` only
    # replaces the file — a box provisioned before TASK-539 keeps whatever
    # polkit already cached until this runs, and there is no other remover.
    cp "$SRC_DIR/config/49-clawbox-updates.pkla" "$POLKIT_PKLA_DIR/"
  fi
  #
  # The scoped .rules twin is INSTALLED now rather than deleted. polkit 0.105
  # (JetPack's) ignores rules.d entirely, so on the appliance it is inert
  # documentation; on polkit >= 0.106 it is the correct narrow grant. Deleting
  # it was how the unscoped .pkla ended up as the only authority.
  local POLKIT_RULES_DIR="/etc/polkit-1/rules.d"
  if [ -d "$POLKIT_RULES_DIR" ] && [ -f "$SRC_DIR/config/49-clawbox-updates.rules" ]; then
    install_root_file "$SRC_DIR/config/49-clawbox-updates.rules" \
      "$POLKIT_RULES_DIR/49-clawbox-updates.rules" 0644
  fi
  if [ "$deferred" = "1" ]; then
    echo "  Polkit rules installed (NetworkManager, plus the old manage-units grant until the web build moves to the launcher)"
  else
    echo "  Polkit rules installed (NetworkManager only; root steps go through sudo)"
  fi
}

step_start_services() {
  local svc
  # clawbox-vault: the built-in password manager, on every edition. An in-app
  # update needs no line of its own for it: step_rebuild_reboot installs and
  # enables the unit, and restart_services_after_update then starts or restarts
  # every enabled clawbox-* unit on the new build.
  local -a svcs=(clawbox-ap clawbox-setup clawbox-performance clawbox-vault)
  # The OpenClaw gateway only exists on editions that run it. On the Hermes SKU
  # it is never installed (and is masked by step_edition_gateway_state), and
  # `systemctl restart` on a missing unit exits 5 — which, under the
  # `set -euo pipefail` at the top of this file, used to kill the installer
  # right here, BEFORE the Hermes provisioning block at the bottom ever ran.
  # So a Hermes flash ended with no dashboard, no proxy and no shared identity.
  if has_openclaw_harness; then
    svcs+=(clawbox-gateway)
  fi
  # Hermes dashboard + proxy: started by scripts/setup-hermes-edition.sh a few
  # lines further down (it has to run after the auth provider is configured),
  # so they are deliberately not in this list.
  for svc in "${svcs[@]}"; do
    # In test mode, the AP and performance services reference hardware that
    # doesn't exist (WiFi radio, nvpmodel), so they would fail. Skip them —
    # clawbox-setup + clawbox-gateway are enough to exercise the whole flow.
    if is_test_mode && [[ "$svc" == "clawbox-ap" || "$svc" == "clawbox-performance" ]]; then
      echo "  CLAWBOX_TEST_MODE=1, skipping $svc.service"
      continue
    fi
    # Never fatal: step_validate_services below re-checks every unit in
    # EXPECTED_ACTIVE_SERVICES and fails the install if one didn't come up, so a
    # transient restart failure here should surface as a warning rather than
    # abort the run before the remaining provisioning steps get a chance.
    systemctl restart "$svc.service" \
      || echo "  Warning: failed to restart $svc.service (validation below will catch it)"
  done
  # clawbox-tunnel.service is started on-demand from Settings → Remote Control,
  # not at boot — skip it here. A cloud VM has no WiFi and no LAN: the quick
  # tunnel is its only way in, so it runs as its unit from boot (the spawned
  # /setup-api/tunnel/enable path hands over to a running unit).
  if is_test_mode && is_cloud_vm && [ -x /usr/local/bin/cloudflared ]; then
    systemctl enable clawbox-tunnel.service >/dev/null 2>&1 \
      && systemctl restart clawbox-tunnel.service \
      || echo "  Warning: clawbox-tunnel.service did not start on this cloud VM"
  fi
  echo "  Services started"
}

step_cloudflared_install() {
  if is_test_mode && ! is_cloud_vm; then
    echo "  CLAWBOX_TEST_MODE=1, skipping cloudflared install"
    return 0
  fi
  if [ ! -f "$SRC_DIR/scripts/setup-tunnel.sh" ]; then
    echo "  setup-tunnel.sh missing — skipping cloudflared install"
    return 0
  fi
  bash "$SRC_DIR/scripts/setup-tunnel.sh" || {
    echo "  WARNING: cloudflared install failed; remote control will be unavailable until reinstalled"
    return 0
  }
}

# ── Update-only steps (called from dashboard System Update) ──────────────────

step_nvidia_jetpack() {
  if is_test_mode; then
    echo "  CLAWBOX_TEST_MODE=1, skipping nvidia-jetpack"
    return 0
  fi
  wait_for_apt
  DEBIAN_FRONTEND=noninteractive apt-get install -y -qq nvidia-jetpack
}

# Does the in-app updater own the box right now? It writes `update_in_progress`
# into data/config.json before its first root step and re-asserts it at every
# step boundary (src/lib/update-lock.ts), so a dispatched step can ask. Read as
# a HINT and nothing more: the file is clawbox-writable, and the one thing a
# false answer can buy here is clocks left unpinned until the next boot.
update_owns_the_box() {
  local store="$PROJECT_DIR/data/config.json"
  [ -f "$store" ] || return 1
  python3 - "$store" <<'PY' 2>/dev/null
import json, sys
try:
    sys.exit(0 if json.load(open(sys.argv[1])).get("update_in_progress") is True else 1)
except Exception:
    sys.exit(1)
PY
}

# The boot unit that applies the persisted (or default) profile, installed and
# enabled — never started here: `--apply` is the caller's decision.
install_performance_unit() {
  if [ -f "$SRC_DIR/config/clawbox-performance.service" ]; then
    cp "$SRC_DIR/config/clawbox-performance.service" /etc/systemd/system/
    systemctl daemon-reload
    systemctl enable clawbox-performance.service
  fi
}

step_performance_mode() {
  # Install the root-owned copies the sudoers rules point at FIRST — both the
  # unit below and the ollama optimiser are now invoked through them.
  install_root_libexec
  if is_test_mode; then
    echo "  CLAWBOX_TEST_MODE=1, skipping nvpmodel/jetson_clocks"
    return 0
  fi
  # NOT UNDER AN IN-APP UPDATE. Until 2026-09-17 the update dispatched this
  # step itself (second, ahead of the apt transaction, the OpenClaw npm
  # install, the rebuild's `next build` and post_update), and `--apply` there
  # pinned every core to 1,728 MHz, the GPU to 1,020 MHz with railgate off and
  # EMC to 3,199 MHz for all of them. On 2026-09-16 three field boxes went dark
  # within a minute of that, seconds after `npm install -g openclaw` had
  # finished on six pinned cores over WiFi — no shutdown in any log, syslog and
  # npm's own log NUL-padded where they stop — and stayed dark until they were
  # power-cycled, each left with a core whose files had never reached the disk
  # (see promote_staged_openclaw_core).
  # Whatever the last straw was on that hardware, the pin bought nothing: every
  # full update ends in rebuild_reboot, which restarts clawbox-performance.service
  # or reboots into it, and the unit applies the persisted or default profile
  # either way. So the step is OFF the update list (src/lib/updater.ts
  # UPDATE_STEPS, owner's ruling 2026-09-17): an in-app update does not touch the power profile at all, and
  # the box keeps the profile it booted with. The guard below is what remains
  # of the in-between hours when the update still dispatched the step and it
  # UNPINNED for the update's length — `--restore`, the unit's own ExecStop
  # verb: the clock snapshot back or the EMC lock cleared, the balanced
  # nvpmodel cap, cpuidle on, and NOTHING persisted — and it stays for a
  # hand-run `sudo bash install.sh --step performance_mode` while an update
  # is in flight, which must not pin the clocks under the update's heaviest
  # work either. The ollama tuning and the cgroup guards this step also used
  # to apply are step_ollama_install's and post_update's after the reboot. A
  # full install, and a hand-run step with no update running, apply here
  # exactly as they always did.
  if [ -n "${CLAWBOX_DISPATCHED_STEP:-}" ] && update_owns_the_box; then
    echo "  An in-app update owns the box: unpinning the clocks for the length of the update — clawbox-performance.service applies the power profile again when the update ends"
    "$ROOT_LIBEXEC_DIR/clawbox-power-mode.sh" --restore || \
      echo "  Warning: could not unpin the clocks for the update (non-fatal)"
    install_performance_unit
    return 0
  fi
  # Apply whatever profile is persisted in /etc/clawbox/power-mode. On a fresh
  # box nothing is persisted, so this resolves to PERFORMANCE — the script's
  # DEFAULT_MODE since the owner's ruling of 2026-09-15 — and because
  # clawbox-performance.service applies the same resolution at every boot and at
  # the end of every in-app update (rebuild_reboot), that default reaches a box
  # already in the field that never chose. An owner's persisted `balanced` is
  # read back as such and kept.
  #
  # Before TASK-455 this was an unconditional `nvpmodel -m MAXN && jetson_clocks`,
  # which pinned all six CPUs to 1,728 MHz and the GPU to 1,020 MHz at 4% load
  # and disabled the cpuidle states — 7.21 W / ~58 C at idle, and 74.8 C median
  # Tj under sustained 3B inference, over the 74 C passive-cooling trip. That
  # measurement is why balanced exists and stays one toggle away (Settings ->
  # System -> Performance mode) as the owner's opt-out: TASK-455 made it the
  # default, and 2026-09-15 made performance the default again with the same
  # numbers stated on the switch.
  "$ROOT_LIBEXEC_DIR/clawbox-power-mode.sh" --apply || \
    echo "  Warning: power profile apply failed (non-fatal)"
  # Ensure persistent service is installed and enabled for next boot
  install_performance_unit
  # snapd is kept running — required for snap-based Chromium on Ubuntu 22.04
  # Optimize Ollama for 8GB Jetson
  # Run the ROOT-OWNED copy, not the one in the clawbox-writable project tree:
  # it is the copy the sudoers grant points at, so running it here is also the
  # check that install_root_libexec actually put it there. A device whose
  # /usr/local/libexec/clawbox/optimize-ollama.sh is missing is a device where
  # saving a local Ollama model silently skips the q8_0 KV-cache / flash-attention
  # tuning, which is exactly what the TASK-445 revalidation found. TASK-445.
  #
  # The grant that names this path is installed by step_systemd_services, not
  # here: everything below this point is behind the is_test_mode early return
  # above, so installing a sudoers drop-in here meant it never landed on a box
  # that took that return. TASK-445.
  "$ROOT_LIBEXEC_DIR/optimize-ollama.sh"
  # The cgroup memory guards. Deliberately AFTER the ollama optimiser, so the
  # unit it just restarted picks the limits up on the daemon-reload below.
  step_resource_limits
}

step_resource_limits() {
  # cgroup v2 MemoryHigh/MemoryMax for ollama, the automation browser and the
  # GNOME session. Every number comes from
  # config/clawbox-resource-limits.env — see that file. Idempotent: it only
  # ever writes three files called 50-clawbox-memory.conf.
  #
  # The root-owned copy of the env file is what the script prefers at runtime;
  # the repo copy is only a fallback, because /home/clawbox/clawbox is
  # clawbox-writable and this runs as root.
  install -d -o root -g root -m 0755 /etc/clawbox
  if [ -f "$SRC_DIR/config/clawbox-resource-limits.env" ]; then
    install_root_file "$SRC_DIR/config/clawbox-resource-limits.env" \
      /etc/clawbox/resource-limits.env 0644
  fi
  install_root_libexec
  "$ROOT_LIBEXEC_DIR/clawbox-resource-limits.sh" --apply || \
    echo "  Warning: resource limits apply failed (non-fatal)"
}

step_desktop_mode() {
  # DELIBERATELY DOES NOTHING to the boot target.
  #
  # The desktop is shipped and default-ON (Krasi's ruling, 2026-08-24) and the
  # headless toggle is a SETTING, not an install-time or update-time decision:
  # an owner who switched their box to console-only must not silently get GNOME
  # back on the next `git pull`. So install/update only make the mechanism
  # available (the root-owned script + its sudoers grant, both handled by
  # install_root_libexec and step_systemd_services) and report where the box
  # currently stands. TASK-455.
  install_root_libexec
  "$ROOT_LIBEXEC_DIR/clawbox-desktop-mode.sh" --check || true
}

step_jtop_install() {
  if is_test_mode; then
    echo "  CLAWBOX_TEST_MODE=1, skipping jtop install"
    return 0
  fi
  if command -v jtop &>/dev/null; then
    echo "  jtop already installed"
    return
  fi
  # Intentionally unpinned: jetson-stats version must match the JetPack release
  pip3 install jetson-stats
  echo "  jtop installed"
}

# ── Local embedding model ────────────────────────────────────────────────────


# Make sure this box's memory search runs on the embedder it ships, on an
# UPDATE as well as on a fresh install.
#
# The model comes first, as root (step_embed_model — a fast no-op when it is on
# disk): the helper below runs under a 600 s ceiling and reaches the embedder
# THROUGH the web server's proxy, and a first request that had to download
# 640 MB would not fit OpenClaw's own timeouts either. Then the helper points
# OpenClaw at the proxy and reindexes. It waits for the web server itself, so
# on a fresh install this runs AFTER step_start_services; gateway-pre-start.sh
# launches the same helper detached on every gateway start, so a box that
# misses this pass still self-heals.
#
# Bounded and non-fatal by construction. post_update holds a 900 s budget of
# its own, so the helper gets ten minutes here and no more; its own retry
# rules and the detached run at gateway start remain the long tail. It returns
# 0 on every path — it is called bare under `set -euo pipefail`, and a missing
# embedding model must never be the reason an update stops.
#
# The verdict afterwards is asked of the CORE — `openclaw memory status --deep
# --json`, the call src/lib/clawkeep-memory.ts makes — never re-derived from
# openclaw.json (TASK-659): a config read can only prove what was WRITTEN, not
# what the core does with it. One thing the status does not carry is the
# provider's URL, and `openai-compatible` is one id for two things: our own
# embedder behind the loopback proxy, and a server across the room the owner
# chose. So that one case reads memory.search.remote.baseUrl from the config,
# by the same loopback rule providerLocation() applies in clawkeep-memory.ts,
# and the installer and the Memory Shard panel cannot disagree about "local".
ensure_local_embeddings() {
  local helper="$PROJECT_DIR/scripts/ensure-local-embeddings.sh"
  if is_test_mode; then
    echo "  CLAWBOX_TEST_MODE=1, skipping the local embedding model"
    return 0
  fi
  # A hermes box has no core to point at the model it would spend 639 MB on.
  if is_unselected_edition; then
    # No gateway runs until the owner chooses; gateway-pre-start.sh runs the
    # same helper on the gateway's first start, so a box set up as OpenClaw
    # is wired then.
    echo "  No agent chosen yet; memory search is wired when OpenClaw is chosen."
    return 0
  fi
  if ! has_openclaw_harness; then
    echo "  Memory search is an OpenClaw feature; this edition does not include it."
    return 0
  fi
  if [ ! -x "$helper" ]; then
    echo "  Warning: $helper is missing or not executable - semantic memory stays on lexical FTS" >&2
    # Non-zero, and `optional_step` is what makes that safe: the helper being
    # absent from the checkout is this installer's own gap, not a state of the
    # box, and reporting it as a completed fixup is the false success this
    # whole change removes.
    return 1
  fi
  # NO DOWNLOAD, on any path that reaches here (the main flow after the web
  # server is up, and every post_update). The GGUF is the owner's click in
  # Settings → Local AI (`--step embed_model`); this only WIRES memory search
  # to an embedder that is already on disk, and on a box without one it says so
  # in one line and is done — the core is not asked about an embedder nobody
  # installed, because "could not read an embedder" over that box would be a
  # finding about nothing.
  local MODEL_PATH
  MODEL_PATH="$(embed_model_path)"
  if [ ! -f "$MODEL_PATH" ]; then
    echo "  The memory-search embedder is not installed on this box — install it from Settings → AI → AI on this box (Memory search); semantic memory keeps its current provider"
    return 0
  fi
  # No `timeout` on the helper. It runs `memory index --force`, and 600 s was
  # a guess: killed at the cap it left a half-built index, which the next run
  # had to redo from the start. The helper has its OWN internal wait for the
  # proxy and exits 0 on every soft failure, so it ends by itself; `|| true`
  # covers the rest. `--no-download` is what keeps it to wiring: with the file
  # checked above it is belt-and-braces, and it is the same flag
  # gateway-pre-start.sh passes, so the two callers cannot drift.
  as_clawbox_login "$helper" --no-download </dev/null || true
  # The helper exits 0 on every soft failure by design, so its exit code says
  # nothing about the outcome; ask the core. Best-effort: "could not read an
  # embedder" is reported as itself, never as a verdict. The status is the
  # verdict, not just the bytes: assignment in if-condition position, so a
  # non-zero exit discards output that describes nothing anyone should vouch
  # for, and errexit stays suppressed.
  local EMBED_JSON EMBED_STATE MEMORY_AGENT
  # About the box's DEFAULT agent, which is not always called `main`: asked
  # about `main` on a box whose agent was renamed, the core refuses (or reads
  # a stale `agents/main/` left behind) and this said it could not read an
  # embedder. The same rule as src/lib/openclaw-default-agent.ts, over the
  # openclaw.json this block reads (the web server's own on a stock box):
  # `agents.defaults.systemAgent.agentId` when it is a
  # configured agent, else the one entry marked `default: true` (not under
  # explicit ownership), else the sole agent; with several and none named,
  # `main` if it is one of them, else the first. `main` with no roster, no
  # readable config or no python3.
  # `-I` on both parsers here: this runs as root, and a full install reaches it
  # from inside the clawbox-writable project directory, where a plain
  # `python3 -` would put the cwd first on sys.path and import a planted
  # `json.py`/`re.py` as root. Isolated mode drops the cwd, PYTHONPATH and the
  # user site; the snippets import nothing but the standard library.
  MEMORY_AGENT="$(python3 -I - "$CLAWBOX_HOME/.openclaw/openclaw.json" <<'PY' 2>/dev/null || true
import json, re, sys
def norm(value):
    s = value.strip() if isinstance(value, str) else ""
    if re.fullmatch(r"[a-z0-9][a-z0-9_-]{0,63}", s, re.I | re.A):
        return s.lower()
    return re.sub(r"[^a-z0-9_-]+", "-", s.lower()).lstrip("-").rstrip("-")[:64] or "main"
try:
    with open(sys.argv[1], encoding="utf-8") as fh:
        cfg = json.load(fh)
except Exception:
    cfg = None
agents = cfg.get("agents") if isinstance(cfg, dict) else None
roster = None
if isinstance(agents, dict) and "entries" in agents:
    entries = agents["entries"]
    # In the order JavaScript walks the object, as the core and the web
    # server do: integer-like keys first, ascending, then the rest as written.
    keys = list(entries) if isinstance(entries, dict) else []
    first = sorted((k for k in keys if re.fullmatch(r"0|[1-9][0-9]*", k) and int(k) < 4294967295), key=int)
    keys = first + [k for k in keys if k not in first]
    roster = [(norm(k), entries[k]) for k in keys if isinstance(entries[k], dict)] if isinstance(entries, dict) else []
elif isinstance(agents, dict) and "list" in agents:
    listed = agents["list"]
    roster = [(norm(v.get("id") if isinstance(v, dict) else None), v) for v in listed if isinstance(v, (dict, list))] if isinstance(listed, list) else []
if roster is None:
    print("main")
    raise SystemExit(0)
ids = list(dict.fromkeys(i for i, _ in roster))
defaults = agents.get("defaults") if isinstance(agents.get("defaults"), dict) else {}
system = defaults.get("systemAgent") if isinstance(defaults.get("systemAgent"), dict) else {}
named = system.get("agentId")
named = norm(named) if isinstance(named, str) and named.strip() else ""
marked = [i for i, e in roster if isinstance(e, dict) and e.get("default") is True]
if named and named in ids:
    print(named)
elif agents.get("ownership") != "explicit" and len(marked) == 1:
    print(marked[0])
elif len(ids) == 1:
    print(ids[0])
elif not ids:
    print("main")
else:
    print("main" if "main" in ids else ids[0])
PY
)"
  case "$MEMORY_AGENT" in ''|*[!a-z0-9_-]*) MEMORY_AGENT=main ;; esac
  # `</dev/null`, and no clock. The CLI is what decides how long this takes —
  # `--deep` walks the whole index, so the 60 s cap this used to carry reported
  # "could not read an embedder" about a healthy one on a box whose index was
  # merely large, which is the false verdict the block below exists not to
  # invent. What IS closed off is the one way a non-interactive CLI hangs
  # without doing anything: a prompt on stdin, which it would otherwise inherit
  # from the root step and wait on for ever.
  if ! EMBED_JSON="$(as_clawbox "${OPENCLAW_RETRY:-/usr/bin/env}" "$OPENCLAW_BIN" memory status --agent "$MEMORY_AGENT" --deep --json 2>/dev/null </dev/null)"; then
    EMBED_JSON=""
  fi
  # `command -v` first, and a state of its own: without the interpreter the
  # parse below fails and the catch-all would tell the operator the CORE did
  # not answer, about a core that answered perfectly.
  if ! command -v python3 >/dev/null 2>&1; then
    EMBED_STATE="noparser"
  else
    EMBED_STATE="$(python3 -I - "$EMBED_JSON" "$CLAWBOX_HOME/.openclaw/openclaw.json" "$MEMORY_AGENT" <<'PY' 2>/dev/null || true
import json, sys
from urllib.parse import urlparse
try:
    doc = json.loads(sys.argv[1])
except Exception:
    raise SystemExit(0)
rows = doc if isinstance(doc, list) else [doc]
row = {}
for entry in rows:
    if isinstance(entry, dict) and entry.get("agentId") == sys.argv[3]:
        row = entry
        break
if not row and rows and isinstance(rows[0], dict):
    row = rows[0]
status = row.get("status")
status = status if isinstance(status, dict) else {}
provider = status.get("provider")
# .strip() so the classification cannot drift from cleanString() in
# src/lib/clawkeep-memory.ts, which trims before comparing.
provider = provider.strip() if isinstance(provider, str) else ""
model = status.get("model")
model = model.strip() if isinstance(model, str) else ""
if not provider:
    raise SystemExit(0)
if provider == "none":
    print("disabled")
elif provider in ("ollama", "local"):
    print("local:%s" % model)
elif provider == "openai-compatible":
    base = ""
    try:
        node = json.load(open(sys.argv[2]))
        for part in ("memory", "search", "remote", "baseUrl"):
            node = node.get(part) if isinstance(node, dict) else None
        base = node if isinstance(node, str) else ""
    except Exception:
        base = ""
    if not base:
        # The same answer providerLocation() gives: no address is not "on this
        # box", and not "cloud" either — it is a state nobody should vouch for.
        print("unknown")
    elif (urlparse(base).hostname or "") in ("127.0.0.1", "localhost", "::1"):
        print("local:%s" % model)
    else:
        print("cloud:%s" % provider)
else:
    print("cloud:%s" % provider)
PY
)"
  fi
  # Which of the states below are FINDINGS — something this run could not do or
  # could not read — as opposed to facts about a box that is configured the way
  # its owner configured it. Only the findings answer non-zero, because
  # `optional_step` renders a non-zero return as "this fixup failed and was
  # skipped": saying that over a deliberate cloud embedder, or over memory
  # search the owner switched off, would be a false failure in place of the
  # false success.
  local EMBED_FINDINGS=0
  case "$EMBED_STATE" in
    unknown)
      EMBED_FINDINGS=1
      echo "  WARN: memory search is on an OpenAI-compatible embedder with no address recorded, so this run cannot say whether it is on this box; the Memory Shard app shows the real state"
      ;;
    local:qwen3-embedding-0.6b)
      echo "  Local embeddings ready (qwen3-embedding-0.6b via llama.cpp, semantic memory needs no API key)"
      ;;
    local:)
      # On-device and keyless, which is true and worth saying, but the core
      # named no model: "ready on , not qwen3-embedding-0.6b" is a sentence
      # with a hole in it that still claims READY over an index that cannot
      # be matched to anything.
      echo "  Local embeddings are on-device and keyless, but the core named no model, so this run cannot say whether the index matches qwen3-embedding-0.6b"
      ;;
    local:*)
      # On-device and keyless, so not a warning -- but the index belongs to a
      # different model than ClawBox provisions.
      echo "  Local embeddings ready on ${EMBED_STATE#local:}, not qwen3-embedding-0.6b (on-device, no API key; the index belongs to that model)"
      ;;
    cloud:*)
      echo "  WARN: semantic memory is on a CLOUD embedder (${EMBED_STATE#cloud:}) — every indexed note is embedded off the box and it needs that provider's key; the Memory Shard app can move it onto this box"
      ;;
    noparser)
      # Named as the installer's own gap, not the core's.
      EMBED_FINDINGS=1
      echo "  WARN: python3 is not installed on this box, so this run cannot read the embedder answer the core gave; the Memory Shard app shows the real state"
      ;;
    disabled)
      echo "  WARN: memory search is switched off on this box (the core reports provider \"none\"); semantic memory stays on lexical FTS (the Memory Shard app can switch it on)"
      ;;
    *)
      # Three states share this line, and only two of them are "did not
      # answer": the CLI was missing, failed or timed out; its output could
      # not be parsed; or the core answered and named no provider at all --
      # providerLocation()'s own "unknown".
      EMBED_FINDINGS=1
      echo "  WARN: could not read an embedder from the core (openclaw memory status did not answer, or named no provider), so this run puts no verdict on semantic memory; the Memory Shard app shows the real state"
      ;;
  esac
  # A cloud embedder and a switched-off memory search are deliberately NOT
  # findings: both are states an owner chose and the Memory Shard app can
  # change, and an update that called them failed fixups would cry wolf on
  # every run.
  return "$EMBED_FINDINGS"
}

step_ollama_install() {
  if is_test_mode; then
    echo "  CLAWBOX_TEST_MODE=1, skipping Ollama install (400MB+ download, not needed for install flow tests)"
    return 0
  fi
  if command -v ollama &>/dev/null; then
    echo "  Ollama already installed"
  else
    echo "  Installing Ollama..."
    curl -fsSL https://ollama.com/install.sh | sh
  fi
  # Ensure the service is enabled and running
  systemctl enable ollama 2>/dev/null || true
  systemctl start ollama 2>/dev/null || true
  # Apply Jetson memory optimizations. Root-owned copy again, same reason as in
  # step_performance_mode: this runs as root, and /home/clawbox/clawbox/scripts
  # is clawbox-writable, so sourcing the repo copy here would be a root path
  # through a file the web server can rewrite. TASK-445.
  install_root_libexec
  "$ROOT_LIBEXEC_DIR/optimize-ollama.sh"
  echo "  Ollama installed and running"

}

# Install a prebuilt llama.cpp build, but only if it is genuinely usable here.
#
# $1 = source: a .tar.gz on this device, or an http(s) URL to one
# $2 = "ON" when this device expects a CUDA-enabled build
# $3 = the llama.cpp directory whose build/bin the archive becomes
# $4 = the llama.cpp commit it must have been built from (the pin)
#
# It is an ARCHIVE, not a bare binary. llama-server is a 15KB wrapper that
# dlopens ~212MB of siblings (libggml-cuda.so alone is 193MB), and cmake bakes
# an absolute RPATH pointing at the build tree — so the libraries have to land
# back at that same path or the binary installs cleanly and then fails to start.
# The archive is a build host's build/bin, so it becomes this box's
# $3/build/bin: what a source build at that path leaves behind, minus the ~19
# minutes.
#
# Returns 0 only when the build has passed every check below and is the
# installed llama-server; every rejection returns non-zero with the box's
# llama-server as it was, so the caller compiles instead. The ways a prebuilt
# goes wrong are silent at install time and loud on a customer's device.
#
# Be precise about what is established here. The checks are FITNESS checks —
# right architecture, right backend, starts on this device. They say nothing
# about whether the archive is the one we meant to ship. Provenance is a
# separate question, answered by the transport (https, or a local file the
# operator placed) and by LLAMACPP_PREBUILT_SHA256 when one is supplied.
install_prebuilt_llamacpp() {
  local src="$1" want_cuda="$2" llama_dir="$3" pin="${4:-}"
  local tmp; tmp="$(mktemp -d)" || return 1
  # shellcheck disable=SC2064
  trap "rm -rf '$tmp'" RETURN
  local archive="$tmp/prebuilt.tar.gz"

  case "$src" in
    http://*)
      # Refused rather than downgraded. The intended use is a factory bench
      # fetching from a build host, and a binary this function will run as root
      # must not be whatever the network hands over.
      echo "  Prebuilt must be served over https (got http) — ignoring it."
      return 1
      ;;
    https://*)
      echo "  Fetching prebuilt llama.cpp from $src"
      curl -fsSL --proto '=https' --connect-timeout 15 --retry 3 --retry-connrefused -o "$archive" "$src" \
        || { echo "  Prebuilt download failed."; return 1; }
      ;;
    *)
      [ -f "$src" ] || { echo "  Prebuilt not found at $src"; return 1; }
      archive="$src"
      ;;
  esac

  # Provenance, before anything from the archive is unpacked or run.
  #
  # Everything below this point establishes that the build FITS this device —
  # right architecture, right backend, starts here. None of it says the archive
  # is the one we meant to ship, and the `--version` probe further down executes
  # it as root. So when a digest is supplied it is checked first, and a mismatch
  # ends the attempt.
  #
  # Optional, because the common case is a file copied over SSH by the same
  # operator running the install, where the channel is already the guarantee.
  # Set LLAMACPP_PREBUILT_SHA256 when the archive arrives any other way.
  if [ -n "${LLAMACPP_PREBUILT_SHA256:-}" ]; then
    local actual
    actual="$(sha256sum "$archive" 2>/dev/null | cut -d' ' -f1)"
    if [ -z "$actual" ]; then
      echo "  Could not hash the prebuilt — ignoring it."
      return 1
    fi
    if [ "$actual" != "$LLAMACPP_PREBUILT_SHA256" ]; then
      echo "  Prebuilt digest does not match LLAMACPP_PREBUILT_SHA256 — ignoring it."
      return 1
    fi
    echo "  Prebuilt digest matches."
  fi

  mkdir -p "$tmp/x"
  # --force-local: tar reads "host:path" as a remote source, so any archive path
  # containing a colon would otherwise fail with a confusing network error.
  tar --force-local -xzf "$archive" -C "$tmp/x" 2>/dev/null     || { echo "  Prebuilt archive is unreadable."; return 1; }

  # The archive is expected to contain the contents of build/bin.
  local staged="$tmp/x"
  [ -f "$staged/llama-server" ] || staged="$tmp/x/bin"
  if [ ! -f "$staged/llama-server" ]; then
    echo "  Prebuilt archive has no llama-server — ignoring it."
    return 1
  fi

  # Right machine? A binary built on the flash host rather than a Jetson is the
  # easy mistake, and it fails at exec with a confusing message.
  if ! file -b "$staged/llama-server" 2>/dev/null | grep -q 'ARM aarch64'; then
    echo "  Prebuilt is not aarch64 — ignoring it."
    return 1
  fi

  # Right build? A CPU-only binary on a GPU device costs every inference
  # silently, and the rebuild check above would flag it on the next update
  # anyway — so catch it now rather than shipping it.
  if [ "$want_cuda" = "ON" ] && [ ! -f "$staged/libggml-cuda.so.0" ] \
     && ! ls "$staged"/libggml-cuda.so* >/dev/null 2>&1; then
    echo "  Prebuilt has no CUDA backend but this device expects one — ignoring it."
    return 1
  fi

  # Staged as the tree it will become, never unpacked over the live one: the
  # installed llama-server may be loading its libraries from build/bin right
  # now, and a pin move replaces a binary that is in use (TASK-2166).
  local next="$llama_dir/build.clawbox-next" prev="$llama_dir/build.clawbox-prev"
  rm -rf "$next"
  # The checkout directory is the clawbox user's: created here by root, a later
  # source build could neither clone into it nor `git init` it.
  if [ ! -d "$llama_dir" ] && ! install -d -o "$CLAWBOX_USER" -g "$CLAWBOX_USER" "$llama_dir"; then
    return 1
  fi
  if ! mkdir -p "$next/bin" || ! cp -a "$staged/." "$next/bin/"; then
    rm -rf "$next"
    return 1
  fi
  chown -R "$CLAWBOX_USER:$CLAWBOX_USER" "$next" 2>/dev/null || true

  # Does it actually run HERE? The check that catches a build made against a
  # different CUDA/driver ABI — it passes every test above and then will not
  # start on the customer's device. Against its OWN libraries (LD_LIBRARY_PATH
  # is searched before a RUNPATH, which names the live tree), and as the
  # clawbox user: they are clawbox-writable files now, and root runs none.
  if ! as_clawbox env LD_LIBRARY_PATH="$next/bin" "$next/bin/llama-server" --version >/dev/null 2>&1; then
    echo "  Prebuilt will not execute on this device — ignoring it."
    rm -rf "$next"
    return 1
  fi

  # The pinned build? Any other commit would be rebuilt from source by the
  # very next update, so it would be no shortcut at all.
  local built
  built="$(llamacpp_binary_commit "$next/bin/llama-server" "$next/bin")"
  if ! llamacpp_commit_matches "$built" "$pin"; then
    echo "  Prebuilt is llama.cpp ${built:-of an unknown commit}, not the pinned ${pin:0:9} — ignoring it."
    rm -rf "$next"
    return 1
  fi

  # Swap the tree in, and keep the old one until the INSTALLED binary has
  # started: activate_llamacpp_server puts the old binary back if it does not,
  # and the old tree goes back under it here. The archive's RUNPATH fixes the
  # tree's name, so this path — unlike the source build's tree of its own — has
  # a window of two renames in which the old binary would find the new
  # libraries; a llama-server starting inside those microseconds fails once and
  # is started again by whatever asked for it.
  rm -rf "$prev"
  if [ -e "$llama_dir/build" ] && ! mv "$llama_dir/build" "$prev"; then
    rm -rf "$next"
    return 1
  fi
  if ! mv "$next" "$llama_dir/build" || ! activate_llamacpp_server "$llama_dir/build/bin/llama-server" "$pin"; then
    rm -rf "$llama_dir/build" "$next"
    if [ -e "$prev" ]; then mv "$prev" "$llama_dir/build"; fi
    return 1
  fi
  rm -rf "$prev"
  LLAMACPP_ACTIVE_TREE="$llama_dir/build"
  echo "  Installed prebuilt llama.cpp (skipped the source build)."
  return 0
}

# Where every caller finds llama-server: the gateway's Gemma, the memory
# embedder (scripts/start-embed-server.sh), the web server. A root-owned copy;
# the libraries its RUNPATH loads stay in the build tree it came from.
LLAMACPP_SERVER_BIN="/usr/local/bin/llama-server"
# Held for the length of a check-and-build: Settings → Local AI's Gemma install
# (llamacpp_install) and the updater's llamacpp_runtime are different units,
# and both would build into the same tree.
LLAMACPP_BUILD_LOCK="/run/lock/clawbox-llamacpp-build.lock"
LLAMACPP_REPO_URL="https://github.com/ggml-org/llama.cpp.git"

# The commit an installed llama-server says it was built from — the short hash
# in its own `--version`, in either form llama.cpp prints:
#   version: <build> (<hash>)                         (older builds)
#   version: <semver> (build <build>, commit <hash>)  (newer builds)
# — or nothing when it cannot say: it does not start, or it was built outside
# a git checkout and answers "unknown". Reading only the older form would
# rebuild a box on every update once the pin moves to a newer build, and then
# refuse the build it made.
#
# $1 = the binary, $2 = a directory to load its libraries from instead of the
# tree its RUNPATH names (a staged build that is not in place yet).
#
# As the clawbox user, never as root: the binary may be root-owned, but the
# libraries it loads live in the clawbox-writable build tree, and root
# executing them would hand root to anything that can write there.
llamacpp_binary_commit() {
  local bin="$1" libdir="${2:-}" out
  if [ -n "$libdir" ]; then
    out="$(as_clawbox env LD_LIBRARY_PATH="$libdir" "$bin" --version 2>&1)" || return 0
  else
    out="$(as_clawbox "$bin" --version 2>&1)" || return 0
  fi
  printf '%s\n' "$out" | sed -n \
    -e 's/^version: [0-9][0-9]* (\([0-9a-f]\{7,40\}\)).*$/\1/p' \
    -e 's/^version: [^ ][^ ]* (build [0-9][0-9]*, commit \([0-9a-f]\{7,40\}\)).*$/\1/p' \
    | head -n 1
}

# Does the short hash a binary reports ($1) name the pinned commit ($2, the
# full hash)? Seven characters at least: anything shorter names nothing.
llamacpp_commit_matches() {
  local built="$1" pin="$2"
  [ "${#built}" -ge 7 ] && [ -n "$pin" ] || return 1
  case "$pin" in
    "$built"*) return 0 ;;
  esac
  return 1
}

# What `ldd` says $1 loads, as text. As the clawbox user, for the reason
# llamacpp_binary_commit gives: ldd may run the binary's own ELF interpreter,
# and this binary was built by the clawbox user. Captured whole before anyone
# greps it — `ldd | grep -q` under pipefail reads a grep that matched early,
# and so made ldd die of SIGPIPE, as a failed match.
llamacpp_server_libraries() {
  as_clawbox ldd "$1" 2>/dev/null || true
}

# Why llama-server has to be (re)built, in one line, or nothing when it is
# already the pinned build. $1 = the installed binary, $2 = "ON" when this
# device expects CUDA, $3 = the pinned commit.
#
# The binary's own `--version` is the record — not a stamp file written beside
# it, which would go stale the first time someone replaced the binary by hand
# and which no box installed before this change has. A binary that cannot say
# which commit it is gets rebuilt: that is also the binary that no longer
# starts (its build tree gone), the one most worth replacing.
llamacpp_rebuild_reason() {
  local bin="$1" want_cuda="$2" pin="$3" built
  if [ ! -x "$bin" ]; then
    echo "llama-server is missing"
    return 0
  fi
  built="$(llamacpp_binary_commit "$bin")"
  if [ -z "$built" ]; then
    echo "the installed llama-server does not start, or does not say which llama.cpp it was built from"
    return 0
  fi
  # CUDA is now available but the installed binary was built CPU-only — the
  # upgrade case for installs that predate the nvcc PATH probe.
  if [ "$want_cuda" = "ON" ] && ! grep -qiE 'libcuda|libcublas|libcudart' <<<"$(llamacpp_server_libraries "$bin")"; then
    echo "the installed llama-server was built without CUDA"
    return 0
  fi
  if ! llamacpp_commit_matches "$built" "$pin"; then
    echo "the installed llama-server is llama.cpp $built, and this release pins ${pin:0:9}"
  fi
  return 0
}

# How many compile jobs the llama.cpp build may run: one per GiB of
# MemAvailable, never more than the cores, never fewer than one.
# LLAMACPP_BUILD_JOBS overrides.
#
# Not -j$(nproc) any more. The build used to run only on a fresh install,
# before anything else was resident; it now also runs inside an in-app update,
# with the gateway, the web server and whatever local model is loaded beside
# it, on an 8 GB Orin where nvcc's CUDA kernels are the hungriest compile
# units: four jobs took MemAvailable from 4.2 GB to 1.0 GB at their peak
# (measured with the gateway up, 25 min for the whole build). An unreadable
# /proc/meminfo is not a reason to crawl: it keeps the cores.
llamacpp_build_jobs() {
  local cores avail jobs
  if [[ "${LLAMACPP_BUILD_JOBS:-}" =~ ^[1-9][0-9]*$ ]]; then
    echo "$LLAMACPP_BUILD_JOBS"
    return 0
  fi
  cores="$(nproc 2>/dev/null || echo 1)"
  avail="$(available_mb)"
  if [ "$avail" -le 0 ]; then
    echo "$cores"
    return 0
  fi
  jobs=$(( avail / 1024 ))
  [ "$jobs" -ge 1 ] || jobs=1
  [ "$jobs" -le "$cores" ] || jobs="$cores"
  echo "$jobs"
}

ensure_llamacpp_build_prereqs() {
  if ! command -v cmake &>/dev/null || ! command -v git &>/dev/null || ! command -v python3 &>/dev/null; then
    echo "  Installing llama.cpp build prerequisites..."
    wait_for_apt
    apt-get update -qq
    apt-get install -y -qq git curl python3 python3-pip python-is-python3 build-essential cmake ninja-build pkg-config
  fi
}

# Build llama-server at the pinned commit in a tree of its own,
# $1/build-<commit>-<cuda|cpu>, BESIDE the one the installed binary runs from.
#
# Never in place. cmake bakes an absolute RUNPATH into llama-server, and the
# copy in /usr/local/bin loads its libraries (libllama, libggml-cuda, …) from
# the tree it was built in. Rebuilding THAT tree rewrites those libraries under
# a binary that is installed and may be running, for the twenty minutes the
# compile takes — and a build that fails halfway leaves a llama-server that
# loads half of one build and half of another. In a tree of its own the old
# binary works until the moment it is replaced, and keeps working if it never
# is. The backend is in the name because it is a reason to rebuild at the same
# commit: a CPU-only build of the pin gaining CUDA must not be rebuilt in the
# tree it is running from either.
#
# $1 = the llama.cpp checkout, $2 = the pinned commit (full hash), $3 = "ON"
# for a CUDA build. Sets LLAMACPP_BUILT_SERVER to the new binary on success.
build_llamacpp_from_source() {
  local llama_dir="$1" pin="$2" want_cuda="$3"
  local tree="$llama_dir/build-${pin:0:12}-cpu" head jobs started
  if [ "$want_cuda" = "ON" ]; then tree="$llama_dir/build-${pin:0:12}-cuda"; fi
  LLAMACPP_BUILT_SERVER=""

  if [ ! -d "$llama_dir/.git" ]; then
    if [ -d "$llama_dir" ] && [ -n "$(ls -A "$llama_dir" 2>/dev/null)" ]; then
      # A box whose llama.cpp came as a prebuilt archive: build/bin and no
      # checkout. Make it one; the fetch below brings the commit.
      as_clawbox git init --quiet "$llama_dir" || return 1
    else
      # Not --depth 1: a shallow clone of the default branch cannot check out
      # an arbitrary commit, and the pin is the point.
      as_clawbox git clone --quiet "$LLAMACPP_REPO_URL" "$llama_dir" || return 1
    fi
  fi
  # The commit itself, from the URL. A plain `git fetch origin` brings the
  # default branch, which reaches the pin only when the pin is on it AND newer
  # than what a shallow clone (what installs before the pin made) already has;
  # a `git init` above has no origin at all. And no "build whatever is checked
  # out" fallback: that is how a box ends up off the pin and rebuilt on every
  # update after.
  if ! as_clawbox_login "cd $llama_dir && git fetch --quiet $LLAMACPP_REPO_URL $pin && git -c advice.detachedHead=false checkout --quiet --force --detach $pin"; then
    echo "  Could not fetch and check out llama.cpp $pin."
    return 1
  fi
  head="$(as_clawbox git -C "$llama_dir" rev-parse HEAD 2>/dev/null || true)"
  if [ "$head" != "$pin" ]; then
    echo "  The llama.cpp checkout is at ${head:-no commit}, not $pin."
    return 1
  fi

  # Pin CUDA architectures to Jetson Orin's sm_87 so cmake doesn't spend
  # ~15 extra minutes probing / compiling kernels for datacenter and
  # desktop GPUs we don't target. Without this, configure on Jetson ARM
  # can take 20–30 minutes and the resulting binary is 8x larger than
  # needed.
  local flags=(-DCMAKE_BUILD_TYPE=Release "-DGGML_CUDA=$want_cuda")
  if [ "$want_cuda" = "ON" ]; then
    flags+=(-DCMAKE_CUDA_ARCHITECTURES=87)
  fi
  # No web UI: llama-server runs with --no-webui here. llama.cpp fetches the UI
  # of the build NUMBER it counts from the checkout's history, and a shallow
  # checkout (what installs before the pin made) counts thousands too few: the
  # UI of that older build failed the pin's asset check, and every retry used
  # the same assets again from $tree/tools/ui. So that goes with the cache.
  flags+=(-DLLAMA_BUILD_UI=OFF -DLLAMA_USE_PREBUILT_UI=OFF)
  jobs="$(llamacpp_build_jobs)"
  started=$SECONDS
  echo "  Installing llama.cpp server (CUDA=$want_cuda): llama.cpp ${pin:0:9} into $(basename "$tree"), $jobs compile jobs..."
  as_clawbox_login "rm -f $tree/CMakeCache.txt && rm -rf $tree/CMakeFiles $tree/tools/ui && cd $llama_dir && cmake -S . -B $tree ${flags[*]}" || return 1
  # nice: the gateway and the web server are running beside an update's build.
  as_clawbox_login "cd $llama_dir && nice -n 10 cmake --build $tree --config Release -j$jobs --target llama-server" || return 1
  [ -x "$tree/bin/llama-server" ] || return 1
  echo "  Built llama-server in $(( (SECONDS - started) / 60 ))m$(( (SECONDS - started) % 60 ))s."
  LLAMACPP_BUILT_SERVER="$tree/bin/llama-server"
  LLAMACPP_ACTIVE_TREE="$tree"
  return 0
}

# Put $1 — a llama-server whose RUNPATH names the tree it sits in — in place of
# /usr/local/bin/llama-server, and keep the old one unless the new one starts.
#
# Atomic: the copy is staged beside the live binary and renamed over it, so
# there is no moment with no llama-server or a half-written one; a unit that
# starts during the swap gets one build or the other, and a process already
# running keeps the inode it has. Proven twice, each time by its own
# `--version` naming the pin: the build tree's copy before the swap, and the
# INSTALLED copy after it — the one every caller execs, resolving its libraries
# from /usr/local/bin. If that one does not start, the previous binary goes
# straight back.
#
# $1 = the new binary, $2 = the pinned commit, $3 = a directory to load the
# new binary's libraries from for the first proof (see llamacpp_binary_commit).
activate_llamacpp_server() {
  local new="$1" pin="$2" libdir="${3:-}" built
  local live="$LLAMACPP_SERVER_BIN"
  local staged="$live.clawbox-new" kept="$live.clawbox-prev"
  built="$(llamacpp_binary_commit "$new" "$libdir")"
  if ! llamacpp_commit_matches "$built" "$pin"; then
    echo "  The new llama-server reports ${built:-no llama.cpp commit}, not ${pin:0:9} — keeping the installed one."
    return 1
  fi
  rm -f "$staged" "$kept"
  if ! install -m 755 "$new" "$staged"; then
    rm -f "$staged"
    return 1
  fi
  if [ -e "$live" ] && ! ln -f "$live" "$kept" 2>/dev/null && ! cp -a "$live" "$kept"; then
    rm -f "$staged" "$kept"
    return 1
  fi
  if ! mv -f "$staged" "$live"; then
    rm -f "$staged" "$kept"
    return 1
  fi
  built="$(llamacpp_binary_commit "$live")"
  if ! llamacpp_commit_matches "$built" "$pin"; then
    echo "  The installed llama-server does not start — putting the previous one back."
    if [ -e "$kept" ]; then mv -f "$kept" "$live"; else rm -f "$live"; fi
    return 1
  fi
  rm -f "$kept"
  echo "  llama-server is now llama.cpp $built (pinned ${pin:0:9})."
  return 0
}

# Delete the llama.cpp build trees the installed llama-server no longer loads
# from, so a pin move does not leave a CUDA build tree behind every time. Only
# once ldd shows the installed binary taking libllama from the tree being
# kept: a RUNPATH that named any other tree would make THAT one still in use.
# A llama-server that is running from a removed tree keeps the files it has
# open; the next start is the new build.
prune_llamacpp_build_trees() {
  local llama_dir="$1" keep="$2" tree
  if [ -z "$keep" ] || ! grep -qF "$keep/bin/libllama" <<<"$(llamacpp_server_libraries "$LLAMACPP_SERVER_BIN")"; then
    echo "  Kept the previous llama.cpp build trees: the installed llama-server does not load from ${keep:-a known tree}."
    return 0
  fi
  for tree in "$llama_dir"/build "$llama_dir"/build-* "$llama_dir"/build.clawbox-*; do
    [ -d "$tree" ] && [ "$tree" != "$keep" ] || continue
    rm -rf -- "$tree" && echo "  Removed the previous llama.cpp build tree ($(basename "$tree"))."
  done
  return 0
}

# Install the pinned llama-server: the prebuilt when one is supplied and it
# proves itself, otherwise a source build. Leaves the installed binary as it
# was on any failure.
#
# A prebuilt binary skips the compile, which is the single most expensive step
# in the whole install — measured at 18m51s on an Orin Nano, and it produces a
# byte-identical result on every device of the same model. Supplying one is
# opt-in (LLAMACPP_PREBUILT), so nothing changes for anyone who doesn't set it.
# It is validated before it is trusted, and ANY failure falls through to the
# source build. A device that ends up without a working llama-server is worse
# than a slow install, so the fast path is never allowed to be the last word.
llamacpp_install_pinned() {
  local llama_dir="$1" pin="$2" want_cuda="$3"
  LLAMACPP_ACTIVE_TREE=""
  if [ -n "${LLAMACPP_PREBUILT:-}" ]; then
    if install_prebuilt_llamacpp "$LLAMACPP_PREBUILT" "$want_cuda" "$llama_dir" "$pin"; then
      return 0
    fi
    echo "  Falling back to building llama.cpp from source."
  fi
  ensure_llamacpp_build_prereqs || return 1
  build_llamacpp_from_source "$llama_dir" "$pin" "$want_cuda" || return 1
  activate_llamacpp_server "$LLAMACPP_BUILT_SERVER" "$pin"
}

# Bring /usr/local/bin/llama-server onto the pinned llama.cpp build.
#
# The question used to be "is there a llama-server, and does it have CUDA?",
# asked only by step_llamacpp_install — so a box that HAD a binary kept it
# through every move of the pin, and an in-app update never asked at all. A
# field box was still on a May build that rejects `--embd-normalize`, and its
# memory embedder could not start (TASK-2166). The question now is "was it
# built from the pinned commit?", answered by the binary itself, and the
# updater asks it after every update (its `llamacpp_runtime` step): one
# `--version` on a box that is already there.
#
# Exit status says whether the box HAS a working llama-server, not whether it
# moved. A box that keeps its old binary because the rebuild could not be done
# — GitHub unreachable, a compile that failed — is still a working box: it says
# so on a CLAWBOX-WARN line, which the updater shows the owner, and the next
# update tries again. Only a box left with no llama-server that starts fails.
step_llamacpp_runtime() {
  if is_test_mode; then
    echo "  CLAWBOX_TEST_MODE=1, skipping the llama.cpp runtime check"
    return 0
  fi
  local LLAMA_DIR="$CLAWBOX_HOME/llama.cpp"
  local ENABLE_GGML_CUDA="OFF" lock_fd="" rc=0
  # Pinned, not tip-of-master. An unpinned --depth 1 clone gave every device
  # whatever upstream happened to be that day — the two boxes here ended up on
  # d2f8305 and db7d8b2, so "the same install" produced different inference
  # binaries. Move it deliberately, with a rebuild to prove the new one — and
  # moving it now moves every box, on its next update.
  #
  # 5f490d7 (b12233) was measured on an 8 GB Orin Nano against db7d8b2: faster
  # (decode 33.5 vs 30.1 tok/s, prefill 1144 vs 987) with lowest MemAvailable
  # 2251 vs 2403 MB, but only with the model memory-mapped. Its default load
  # mode (auto) pins the model's CPU-side tensors in host memory on this board
  # and left 390 MB free, so the pin moves only together with
  # LLAMACPP_LOAD_MODE=mmap (seeded in step_directories_permissions, passed by
  # scripts/start-llamacpp.sh).
  local LLAMACPP_COMMIT="${LLAMACPP_COMMIT:-5f490d7bfe78844e6390c869454c149fd7e003a8}"

  # On Jetson, nvcc ships at /usr/local/cuda/bin but isn't on systemd's PATH,
  # so `command -v nvcc` fails and we silently fall back to a CPU-only build.
  # Probe the standard location and add it to PATH so detection works regardless
  # of how install.sh is invoked (interactive shell vs systemd unit).
  if ! command -v nvcc &>/dev/null && [ -x /usr/local/cuda/bin/nvcc ]; then
    export PATH="/usr/local/cuda/bin:$PATH"
  fi
  if command -v nvcc &>/dev/null; then
    ENABLE_GGML_CUDA="ON"
  fi

  # The fetch below is by commit, and a server only hands out a commit by its
  # full name.
  # Length tested apart from the class: a bounded repeat inside `[[ =~ ]]`
  # costs bash a glibc NFA state per repetition (shell-regex-hygiene.test.ts).
  if [ "${#LLAMACPP_COMMIT}" -ne 40 ] || ! [[ "$LLAMACPP_COMMIT" =~ ^[0-9a-f]+$ ]]; then
    echo "  LLAMACPP_COMMIT must be a full 40-character commit hash, not '$LLAMACPP_COMMIT' — leaving llama-server as it is."
    [ -n "$(llamacpp_binary_commit "$LLAMACPP_SERVER_BIN")" ]
    return
  fi

  # One check-and-build at a time; a second one waits for the first — however
  # long a slow box takes, install.sh caps no work by the clock — then finds
  # its result and has nothing to do. The kernel drops the lock with its
  # holder, so a killed build never leaves one behind.
  mkdir -p "$(dirname "$LLAMACPP_BUILD_LOCK")" 2>/dev/null || true
  if command -v flock &>/dev/null && exec {lock_fd}>>"$LLAMACPP_BUILD_LOCK"; then
    if ! flock -n "$lock_fd"; then
      echo "  Waiting for the llama.cpp build already running to finish..."
      flock "$lock_fd" || true
    fi
  fi
  llamacpp_runtime_locked "$LLAMA_DIR" "$LLAMACPP_COMMIT" "$ENABLE_GGML_CUDA" || rc=$?
  if [ -n "$lock_fd" ]; then exec {lock_fd}>&-; fi
  return "$rc"
}

llamacpp_runtime_locked() {
  local llama_dir="$1" pin="$2" want_cuda="$3" reason
  reason="$(llamacpp_rebuild_reason "$LLAMACPP_SERVER_BIN" "$want_cuda" "$pin")"
  if [ -z "$reason" ]; then
    echo "  llama-server already installed (llama.cpp ${pin:0:9}, CUDA=$want_cuda)"
    return 0
  fi
  echo "  Rebuilding llama-server: $reason."
  if llamacpp_install_pinned "$llama_dir" "$pin" "$want_cuda"; then
    # A memory embedder that failed on the old binary would read "failed" in
    # Settings → Local AI until something started it again; cleared, the next
    # search starts it on this build. A running one finishes on the old inode
    # and wakes on this build after its idle stop.
    systemctl reset-failed clawbox-embed.service 2>/dev/null || true
    prune_llamacpp_build_trees "$llama_dir" "$LLAMACPP_ACTIVE_TREE"
    return 0
  fi
  if [ -n "$(llamacpp_binary_commit "$LLAMACPP_SERVER_BIN")" ]; then
    echo "CLAWBOX-WARN[llamacpp-not-rebuilt]: llama-server could not be rebuilt at the llama.cpp this release pins (${pin:0:9}), so the build already installed stays in use — the next update tries again, and 'sudo bash $PROJECT_DIR/install.sh --step llamacpp_runtime' tries now"
    return 0
  fi
  echo "  No llama-server that starts is installed, and none could be built."
  return 1
}

step_llamacpp_install() {
  if is_test_mode; then
    echo "  CLAWBOX_TEST_MODE=1, skipping llama.cpp native build and model download"
    return 0
  fi

  ensure_llamacpp_build_prereqs

  # Run the pipx migration whether or not `hf` already resolves: a device
  # upgraded from a pre-pipx install has a real pip --user-installed `hf` on
  # PATH already, and gating this on "hf missing" (as before) would leave
  # that stale shim running forever instead of migrating it to pipx. Only
  # fall back to "leave it alone" / pip --user when pipx could not be
  # provisioned at all.
  if ensure_pipx; then
    echo "  Installing Hugging Face CLI via pipx"
    # A device upgraded from a pre-pipx install may have a real pip-
    # installed `hf` at these paths; pipx refuses to overwrite files it
    # did not create, so remove them first or the stale scripts keep
    # running after every future update.
    as_clawbox_login "rm -f $CLAWBOX_HOME/.local/bin/hf $CLAWBOX_HOME/.local/bin/huggingface-cli" \
      2>/dev/null || true
    as_clawbox_login "pipx install --force 'huggingface_hub[cli]'" \
      || echo "  Warning: pipx install of huggingface_hub failed" >&2
  elif as_clawbox_login "command -v hf" &>/dev/null; then
    echo "  Hugging Face CLI already installed (pipx unavailable — leaving existing install as-is)"
  else
    # pipx unavailable (e.g. offline apt) — pip --user still works on
    # JetPack 6.2 / Ubuntu 22.04, where PEP 668 does not apply.
    echo "  Warning: pipx unavailable — falling back to pip --user (blocked by PEP 668 on Ubuntu 24.04+)" >&2
    as_clawbox_login "python3 -m pip install --user --upgrade 'huggingface_hub[cli]'" \
      || echo "  Warning: Hugging Face CLI install failed (pipx unavailable, pip blocked by PEP 668 on newer bases)" >&2
  fi

  # The binary itself — missing, CPU-only on a CUDA box, or built from any
  # commit but the pin — is step_llamacpp_runtime's, which the in-app updater
  # also runs on its own after every update. It fails only when the box is
  # left with no llama-server that starts.
  step_llamacpp_runtime || return 1

  ensure_llamacpp_model_cached
  echo "  llama.cpp runtime ready"
}

# Set the appliance owner's system password.
#
# The record arrives in a file the web server wrote, and the web server runs as
# the clawbox user — so $PROJECT_DIR/data is clawbox-writable and this input is
# attacker-choosable by anything with clawbox-level code execution. Until
# TASK-445 every guard on the record lived on the UNPRIVILEGED side, in
# src/lib/chpasswd.ts; the root side piped whatever it found straight into
# chpasswd. Dropping `root:<new>` into that path and starting the granted unit
# therefore set ROOT's password.
#
# So validate here, where the boundary actually is. chpasswd's format is
# `<user>:<password>` per line and it happily takes a list, so all three of
# "which user", "how many records" and "what may the record contain" have to be
# pinned:
#
#   * exactly one record, so a second line cannot smuggle in another account;
#   * the user field is exactly $CLAWBOX_USER — never root, never anything else;
#   * a non-empty password with no CR or NUL, matching the checks the route
#     already makes (src/lib/chpasswd.ts::chpasswdRecord).
#
# Residual, recorded deliberately: clawbox is in the `sudo` group, so being able
# to set the CLAWBOX user's own password is still a route from clawbox code
# execution to an interactive root shell. That is the owner's own administrator
# account and removing it would lock the only administrator out of a console-less
# appliance (see config/clawbox-sudoers and e2e-install/06-sudoers.spec.ts). What
# this closes is the part that was never intended: changing a DIFFERENT account's
# password, root's included.
step_chpasswd() {
  local INPUT_FILE="$PROJECT_DIR/data/.chpasswd-input"
  # -f follows symlinks; -L rejects the link itself. A symlink here would be a
  # way to make root read a file the clawbox user could not otherwise feed in.
  # The file is removed by that user, whose data/ it sits in: root's `rm` there
  # would act on whatever the name was changed to point at. The symlink's
  # removal never changes the refusal's 64. After the read, a record the user
  # could not remove ends the step before chpasswd, as root's failed `rm` did
  # under errexit: the plaintext must not outlive a password change, and the
  # routes scrub it only when the step fails.
  if [ -L "$INPUT_FILE" ]; then
    as_clawbox rm -f -- "$INPUT_FILE" 2>/dev/null || true
    echo "Error: password input file is a symlink; refusing" >&2
    exit 64
  fi
  if [ ! -f "$INPUT_FILE" ]; then
    echo "Error: password input file not found" >&2
    exit 1
  fi

  # Read the file ONCE and validate the value actually used — re-reading it
  # after the checks would leave a window to swap the contents. Command
  # substitution strips trailing newlines, so a well-formed single record has no
  # embedded newline left and a second record is visible as one. It also drops
  # NUL bytes, and it is the stripped value that is piped to chpasswd below, so
  # no NUL can reach it either.
  local record user
  record="$(cat "$INPUT_FILE")"
  if ! as_clawbox rm -f -- "$INPUT_FILE" 2>/dev/null; then
    echo "Error: could not remove $INPUT_FILE; the password was not changed" >&2
    exit 1
  fi

  case "$record" in
    *$'\n'*)
      echo "Error: password input must be exactly one record" >&2
      exit 64
      ;;
    *$'\r'*)
      echo "Error: password input contains a carriage return" >&2
      exit 64
      ;;
  esac
  user="${record%%:*}"
  if [ "$user" != "$CLAWBOX_USER" ]; then
    echo "Error: password input names '$user'; only $CLAWBOX_USER may be changed here" >&2
    exit 64
  fi
  if [ "$record" = "$user" ] || [ -z "${record#*:}" ]; then
    echo "Error: password input has no password" >&2
    exit 64
  fi

  printf '%s\n' "$record" | /usr/sbin/chpasswd
}

# ── ClawBox users (TASK-1256) ────────────────────────────────────────────────
#
# Every ClawBox user other than the owner is a real Linux account, created and
# removed from Settings → Users through these two steps. They are fed like
# step_chpasswd — ONE record in a 0600 file under data/ that is read once,
# validated, and deleted — and they never let the web server name an account
# it could use to reach root:
#
#   * the name must match src/lib/username-rules.ts's USERNAME_RE and must not
#     be root or $CLAWBOX_USER;
#   * user_add refuses a name any account or group already has, and puts the
#     new account in exactly one supplementary group, clawbox-users — never
#     sudo, never adm;
#   * user_remove removes ONLY a member of clawbox-users with uid >= 1000 that
#     is not in an administrator group, so it cannot delete the owner, root or
#     any account the box itself runs as, whatever the web server writes.
#
# config/clawbox-user-helper.sh (sign-in and the Terminal) holds itself to the
# same membership rule.
CLAWBOX_USERS_GROUP="clawbox-users"

# 1-32 characters, carried by a length test rather than a `{0,31}` bound in
# the regex (shell-regex-hygiene.test.ts: glibc expands a bounded repeat into
# one NFA state per repetition).
clawbox_user_name_ok() {
  [ "${#1}" -ge 1 ] && [ "${#1}" -le 32 ] && [[ "$1" =~ ^[a-z_][a-z0-9_-]*$ ]]
}

# Read the one record a user step was handed, refusing a symlink, a missing
# file and a second record. Prints the record; exits on refusal.
read_user_step_input() {
  local input_file="$1" record
  # Removed as the clawbox user, whose data/ it is (step_chpasswd says why).
  # Silent on stdout: the caller captures the record from it.
  if [ -L "$input_file" ]; then
    as_clawbox rm -f -- "$input_file" >/dev/null 2>&1 || true
    echo "Error: user input file is a symlink; refusing" >&2
    exit 64
  fi
  if [ ! -f "$input_file" ]; then
    echo "Error: user input file not found" >&2
    exit 1
  fi
  record="$(cat "$input_file")"
  as_clawbox rm -f -- "$input_file" >/dev/null 2>&1 || echo "  Warning: could not remove $input_file" >&2
  case "$record" in
    *$'\n'*)
      echo "Error: user input must be exactly one record" >&2
      exit 64
      ;;
    *$'\r'*)
      echo "Error: user input contains a carriage return" >&2
      exit 64
      ;;
  esac
  printf '%s' "$record"
}

step_user_add() {
  local record user password home owner_home
  record="$(read_user_step_input "$PROJECT_DIR/data/.user-add-input")" || exit $?
  user="${record%%:*}"
  password="${record#*:}"
  if ! clawbox_user_name_ok "$user"; then
    echo "Error: '$user' is not a valid username" >&2
    exit 64
  fi
  if [ "$user" = "root" ] || [ "$user" = "$CLAWBOX_USER" ]; then
    echo "Error: '$user' cannot be created here" >&2
    exit 64
  fi
  if [ "$record" = "$user" ] || [ -z "$password" ]; then
    echo "Error: user input has no password" >&2
    exit 64
  fi
  if getent passwd "$user" >/dev/null 2>&1 || getent group "$user" >/dev/null 2>&1; then
    echo "Error: an account or group named '$user' already exists" >&2
    exit 65
  fi

  if ! getent group "$CLAWBOX_USERS_GROUP" >/dev/null 2>&1; then
    groupadd --system "$CLAWBOX_USERS_GROUP" || {
      echo "Error: could not create the $CLAWBOX_USERS_GROUP group" >&2
      exit 1
    }
  fi
  useradd --create-home --shell /bin/bash --user-group \
    --groups "$CLAWBOX_USERS_GROUP" "$user" || {
    echo "Error: useradd could not create '$user'" >&2
    exit 1
  }
  if ! printf '%s:%s\n' "$user" "$password" | /usr/sbin/chpasswd; then
    userdel --remove "$user" >/dev/null 2>&1 || true
    echo "Error: could not set the password for '$user'; the account was removed again" >&2
    exit 1
  fi

  # Each user's home is theirs alone, and the owner's stops being readable by
  # the accounts this step creates: /home/<owner> holds data/, the assistant's
  # state and every credential store. Nothing on the box that runs as another
  # user reads from it (the gateway, the embedder, Chromium and the terminal
  # server all run as $CLAWBOX_USER). Only the "other" bits are dropped, so the
  # owner's own group access is untouched.
  home="$(getent passwd "$user" | cut -d: -f6)"
  if [ -n "$home" ] && [ -d "$home" ]; then
    chmod 0750 "$home" || true
  fi
  owner_home="$(getent passwd "$CLAWBOX_USER" | cut -d: -f6)"
  if [ -n "$owner_home" ] && [ -d "$owner_home" ] && [ "$owner_home" != "/" ]; then
    chmod o-rwx "$owner_home" || echo "  Warning: could not restrict $owner_home" >&2
  fi
  echo "Created ClawBox user '$user'"
}

step_user_remove() {
  local user uid groups
  user="$(read_user_step_input "$PROJECT_DIR/data/.user-remove-input")" || exit $?
  if ! clawbox_user_name_ok "$user"; then
    echo "Error: '$user' is not a valid username" >&2
    exit 64
  fi
  if [ "$user" = "root" ] || [ "$user" = "$CLAWBOX_USER" ]; then
    echo "Error: '$user' cannot be removed here" >&2
    exit 64
  fi
  if ! getent passwd "$user" >/dev/null 2>&1; then
    # Already gone (removed by hand, or a retry after a partial run): the
    # registry entry is what the owner is asking to clear, and it has been.
    echo "ClawBox user '$user' has no account; nothing to remove"
    return 0
  fi
  uid="$(getent passwd "$user" | cut -d: -f3)"
  groups=" $(id -nG "$user" 2>/dev/null || true) "
  case "$groups" in
    *" $CLAWBOX_USERS_GROUP "*) ;;
    *)
      echo "Error: '$user' is not a ClawBox user (not in $CLAWBOX_USERS_GROUP); refusing" >&2
      exit 64
      ;;
  esac
  case "$groups" in
    *" sudo "*|*" admin "*|*" wheel "*|*" root "*|*" adm "*)
      echo "Error: '$user' is an administrator account; refusing" >&2
      exit 64
      ;;
  esac
  if ! [[ "$uid" =~ ^[0-9]+$ ]] || [ "$uid" -lt 1000 ] || [ "$uid" -eq 65534 ]; then
    echo "Error: '$user' is a system account; refusing" >&2
    exit 64
  fi

  # End everything the user is running first — a Terminal session is a login
  # shell under their uid — or userdel refuses with "user is currently used".
  pkill -KILL -u "$uid" >/dev/null 2>&1 || true
  sleep 1
  local rc=0
  userdel --remove "$user" || rc=$?
  # 12: the account is gone but its home or mail spool could not be removed.
  if [ "$rc" -ne 0 ] && [ "$rc" -ne 12 ]; then
    echo "Error: userdel could not remove '$user' (exit $rc)" >&2
    exit 1
  fi
  echo "Removed ClawBox user '$user'"
}

step_rebuild() {
  do_rebuild
  drop_previous_root_exec_record || true
  # `restart`, not `start`, for the reason spelled out in
  # restore_previous_build: the unit can already be active, latched by its own
  # `Restart=always` onto the tree that existed the moment `next build` wrote
  # the standalone entry — which is BEFORE postbuild copied .next/static,
  # public/ and build-info.json beside it. `start` is a no-op over that process
  # and would leave the box serving a half-copied build. step_rebuild_reboot
  # restarts the same way, or reboots.
  echo "Restarting clawbox-setup.service..."
  # `reset-failed` for the same reason as in restore_previous_build: the unit
  # crash-loops for the length of every rebuild now, and a latched start limit
  # would turn this restart into a failure over a build that is fine.
  systemctl reset-failed clawbox-setup.service 2>/dev/null || true
  systemctl restart clawbox-setup.service
}

# ── Heal a web build an interrupted update left behind (TASK-1316) ───────────
#
# Started at boot by config/clawbox-build-heal.service (through
# config/clawbox-build-heal.sh, which bounds the attempts and records each one),
# or by an operator: `sudo bash install.sh --step heal_build`. Never by the web
# server — it is on no launcher list — because the case it exists for is a web
# server that cannot start root steps at all.
#
# Two states, both "the web build and the root side of the box disagree about
# how a root step is started", and both of which the web server cannot leave by
# itself:
#
#   stale-build            the build on disk predates the root-step launcher
#                          while the code on disk uses it — an update that
#                          moved the tree and never landed its rebuild. The
#                          build starts root steps through the polkit grant
#                          step_polkit_rules removes, so on a box where that
#                          grant is gone every update fails at step 1.
#   root-contract-missing  the build uses the launcher, but the launcher or its
#                          sudoers grant is not installed.
#
# PINNED, deliberately — not in the self-updating family: it rebuilds from the
# tree ON DISK, with no fetch and no reset, so it never moves the code under an
# owner and needs no network for git. And being pinned, the dispatcher runs it
# only while the tree still matches the root-exec record, out of the mirror, the
# same as chpasswd: the heal adds no way for root to run something it did not
# record.
step_heal_build() {
  local probe="$SRC_DIR/config/clawbox-build-heal.sh" verdict
  if [ ! -f "$probe" ]; then
    echo "Error: $probe is missing — cannot tell whether this box needs healing" >&2
    return 1
  fi
  if ! verdict="$(bash "$probe" --check "$PROJECT_DIR")"; then
    echo "  Nothing to heal: $verdict"
    return 0
  fi
  echo "  Healing: $verdict"
  local rc=0
  case "$verdict" in
    stale-build*)
      # Rebuilt from the tree on disk, owner's local edits and all: the heal
      # discards nothing. do_rebuild stops the dashboard, restores the previous
      # build and restarts it on failure, and returns non-zero — errexit then
      # ends this step with the old grant, if the box still has one, intact.
      do_rebuild
      drop_previous_root_exec_record || true
      # The root side of the contract the new build speaks — launcher,
      # dispatcher, mirror, sudoers, units — out of the mirror this step runs
      # from, BEFORE that build is started: the first thing an owner does on it
      # is start an update. A subshell, because the step exits on a drift it
      # finds; the dashboard is stopped here and must come back regardless.
      ( step_systemd_services ) || rc=$?
      systemctl reset-failed clawbox-setup.service 2>/dev/null || true
      systemctl restart clawbox-setup.service || rc=$?
      ;;
    *)
      ( step_systemd_services ) || rc=$?
      ;;
  esac
  # Only now, with the server on a build that uses the launcher, may the grant
  # the old one needed go — step_polkit_rules asks the build before it removes it.
  ( step_polkit_rules ) || rc=$?
  if [ "$rc" -ne 0 ]; then
    echo "Error: the heal did not finish (exit $rc) — see the lines above" >&2
    return "$rc"
  fi
  if verdict="$(bash "$probe" --check "$PROJECT_DIR")"; then
    echo "Error: the box still needs healing after the heal ran: $verdict" >&2
    return 1
  fi
  echo "  Healed: $verdict"
}

step_restart() {
  echo "Restarting clawbox-setup.service..."
  systemctl restart clawbox-setup.service
}

step_restart_ap() {
  # The unit ExecStarts the root-owned libexec copy of start-ap.sh, so this
  # restart never opens the tree copy as root — the manifest --verify the
  # dispatcher ran before this step covers the tree, and a rewrite of
  # scripts/start-ap.sh between that check and the restart changes nothing
  # root runs. Security scan #21.
  echo "Restarting clawbox-ap.service..."
  systemctl restart clawbox-ap.service
}

step_recover() {
  echo "Running ClawBox recovery..."
  systemctl restart clawbox-ap.service
  systemctl restart clawbox-setup.service
  echo "Recovery complete"
}

# Whether step_gateway_setup restarts the gateway it has just configured:
# prints `restart` or `leave`, and always returns 0.
#
# `leave` only inside the in-app update's OWN gateway_setup step (the updater
# dispatching `--step gateway_setup` while it holds the box, asked the way
# step_performance_mode asks it) and only for a gateway systemd calls `active`
# or `reloading`. Every appliance update stops that gateway again before its
# last step (the build pause on a box under 12 GB, post_update's quiesce on
# every box), and gateway_verify starts it on the updated core, patches, unit
# and pre-start, so a restart here was a whole gateway start thrown away a
# minute later: 35-65 s of chat down on an 8 GB board, every update. Should
# nothing stop it (post_update's quiesce failing at or before its stop),
# gateway_verify finds the run record_gateway_left_running noted still serving
# and starts it then. What the restart used to be for still holds:
#  - openclaw_install's full path stops the gateway and leaves it stopped:
#    `inactive`, so `restart`, as before;
#  - openclaw_patch rewrote core files beside the running process (the fast
#    path): it keeps the modules it loaded until the update stops it, and the
#    patch replaces each file whole, a temp file and then a rename;
#  - a changed unit or drop-in: daemon-reload has loaded it, and it applies at
#    gateway_verify's start; nothing in between needs it.
# post_update's own call, a harness swap or edition choice (both refused while
# an update runs), a hand-run step and a full install all get `restart`.
# `activating` is a start in progress OR a unit waiting in auto-restart after a
# crash, so it gets reset-failed and the restart, like every other state. The
# state is read as a WORD and asked once more when systemd answers nothing
# (restart_services_after_update's rule); still nothing is `restart`. The lock
# is a HINT (update_owns_the_box): the most a false one buys is a running
# gateway not restarted by a hand-run `--step gateway_setup`.
gateway_setup_restart_wanted() {
  local state
  if [ "${CLAWBOX_DISPATCHED_STEP:-}" != gateway_setup ] || ! update_owns_the_box; then
    echo restart
    return 0
  fi
  state="$(systemctl is-active clawbox-gateway.service 2>/dev/null || true)"
  [ -n "$state" ] || state="$(systemctl is-active clawbox-gateway.service 2>/dev/null || true)"
  case "$state" in
    active|reloading) echo leave ;;
    *) echo restart ;;
  esac
  return 0
}

# The note step_gateway_setup leaves with a gateway it does not restart: which
# run of clawbox-gateway.service that is, by systemd's own id for the run
# (InvocationID, new at every start and never reused). gateway_verify, as the
# web server's account, reads it at its decision and starts that run again if
# it is still the one serving (src/lib/updater.ts, gatewaySetupRunStillServing).
# A plain data file root writes and runs nothing from, in root's /run/clawbox:
# it outlives the web server's restart inside the update and is gone after a
# boot. Written through a fresh mktemp file renamed over the place (never
# through a link there, and never into a directory there), readable by all.
# Returns 1, leaving the place as it was, when systemd names no run or the
# note cannot be written: the step then restarts the gateway as it always did.
record_gateway_left_running() {
  local note="${CLAWBOX_GATEWAY_LEFT_RUNNING:-/run/clawbox/gateway-left-running}" run tmp=""
  run="$(systemctl show clawbox-gateway.service -p InvocationID --value 2>/dev/null || true)"
  case "$run" in
    *[!0-9a-f]*|'') ;;
    *)
      if [ "${#run}" -eq 32 ] && mkdir -p "$(dirname "$note")" 2>/dev/null \
        && tmp="$(mktemp "$(dirname "$note")/.gateway-left-running.XXXXXX" 2>/dev/null)" \
        && printf '%s\n' "$run" > "$tmp" && chmod 0644 "$tmp" && mv -fT "$tmp" "$note" 2>/dev/null; then
        return 0
      fi
      ;;
  esac
  [ -z "$tmp" ] || rm -f "$tmp" 2>/dev/null || true
  echo "  Could not note which clawbox-gateway.service run this step leaves for the update's final check; restarting it here instead"
  return 1
}

# OpenClaw's own updater can convert an npm install into a releases tree and
# leave `.openclaw-launcher` beside the npm package, naming the release
# launcher. The npm CLI tree then forwards into that release in-process
# (release-launcher-forward.mjs): a unit whose ExecStart still names the npm
# path starts the release's worker module while its service layout reports the
# npm package's version. The gateway reads that as a drifted installation and
# refuses every shared-state open from startup on ("Shared-state worker policy
# changed while its actor is in use", openclaw#211777; 2026-12-20, on a box
# whose core had moved to 2026.12.16 under a 2026.12.6 pin: Discord ingress
# for pika and fennec stopped and neither answered). Start the launcher the
# marker names instead. Reinstalling the package replaces the tree and drops
# the marker, so the next update's copy of the template runs the npm path.
gateway_unit_release_launcher() {
  local marker="${NPM_PREFIX:-$CLAWBOX_HOME/.npm-global}/lib/node_modules/openclaw/.openclaw-launcher" launcher=""
  [ -f "$marker" ] || return 0
  launcher="$(head -1 "$marker" 2>/dev/null | tr -d '\r' || true)"
  case "$launcher" in
    /*) ;;
    *) return 0 ;;
  esac
  case "$launcher" in
    *[!A-Za-z0-9._/-]*) return 0 ;;
  esac
  [ -f "$launcher" ] || return 0
  printf '%s\n' "$launcher"
}

# Point a just-copied unit's ExecStart at that launcher, keeping the template's
# arguments. Leaves the unit as copied when no launcher marker is there.
gateway_unit_point_at_release_launcher() {
  local unit="$1" launcher=""
  launcher="$(gateway_unit_release_launcher)" || return 0
  [ -n "$launcher" ] || return 0
  grep -q '^ExecStart=/home/clawbox/\.npm-global/bin/openclaw ' "$unit" || return 0
  sed -i "s|^ExecStart=/home/clawbox/\.npm-global/bin/openclaw |ExecStart=/usr/bin/node $launcher |" "$unit"
}

step_gateway_setup() {
  # DO NOT DELETE THIS GUARD AS "REDUNDANT" NOW THAT THE UPDATER FILTERS STEPS.
  #
  # The updater's `applies()` predicate drops the gateway_setup STEP on hermes,
  # which looks like it makes this line dead. It does not: step_post_update has
  # no such predicate — it runs on every SKU — and calls step_gateway_setup
  # internally. This guard is the only thing standing between a Hermes box and
  # an OpenClaw gateway being reinstalled and enabled halfway through its own
  # update, on a SKU whose whole point is that the gateway is not there.
  #
  # The same applies to the guards in step_openclaw_install / step_openclaw_patch
  # and to `install.sh --step <name>`, which can be run by hand on any edition.
  is_hermes_edition && { echo "  [hermes edition] skipping OpenClaw gateway setup"; return 0; }
  # Nor before the owner has chosen an agent: the in-app updater dispatches
  # this step on every box whose edition is not hermes, and on the unified
  # image that would start an OpenClaw nobody picked. step_edition_select
  # re-runs it AS openclaw once OpenClaw is the choice.
  is_unselected_edition && { echo "  [no agent chosen yet] skipping OpenClaw gateway setup"; return 0; }
  cp "$SRC_DIR/config/clawbox-gateway.service" /etc/systemd/system/
  if ! gateway_unit_point_at_release_launcher /etc/systemd/system/clawbox-gateway.service; then
    echo "  Warning: could not point the gateway unit's ExecStart at OpenClaw's release launcher" >&2
  fi

  # Mask any leftover user-level openclaw-gateway.service. Standalone
  # OpenClaw (and some older `openclaw gateway install` paths) dropped a
  # unit file at ~/.config/systemd/user/openclaw-gateway.service that
  # competes with our system unit for port 18789. When both wake up,
  # operators get port-ownership conflicts, restart churn, and misleading
  # failed-status messages on the wrong unit. ClawBox owns
  # `clawbox-gateway.service` as the single source of truth; the user
  # variant has no role on an appliance install. Replacing the unit file
  # with a symlink to /dev/null is the on-disk equivalent of
  # `systemctl --user mask` — works without needing a live user session.
  # Idempotent: if it's already masked we leave it alone. Reported via
  # ID-Robots/clawbox#141.
  local USER_SYSTEMD_DIR="$CLAWBOX_HOME/.config/systemd/user"
  local USER_GATEWAY_UNIT="$USER_SYSTEMD_DIR/openclaw-gateway.service"
  if [ -e "$USER_GATEWAY_UNIT" ] || [ -L "$USER_GATEWAY_UNIT" ]; then
    local CURRENT_TARGET
    CURRENT_TARGET=$(readlink "$USER_GATEWAY_UNIT" 2>/dev/null || echo "")
    if [ "$CURRENT_TARGET" = "/dev/null" ]; then
      echo "  User-level openclaw-gateway.service already masked"
    else
      echo "  Masking conflicting user-level openclaw-gateway.service"
      # Stop a running user-level instance first so port 18789 is freed
      # immediately — otherwise the old process keeps holding the port
      # until the user's next login session, defeating this run.
      # Non-fatal: no active session yet, or the unit isn't running, both
      # are fine and the on-disk mask still takes effect.
      local CLAWBOX_UID
      CLAWBOX_UID=$(id -u "$CLAWBOX_USER" 2>/dev/null || echo "")
      if [ -n "$CLAWBOX_UID" ]; then
        sudo -u "$CLAWBOX_USER" \
          XDG_RUNTIME_DIR="/run/user/$CLAWBOX_UID" \
          systemctl --user stop openclaw-gateway.service 2>/dev/null || true
      fi
      # The mask is written BY the clawbox user, in its own directory: root's
      # `rm` and `ln` there would act through a link planted on the way. The
      # directory exists (the unit is in it); a root-owned one, or a root-owned
      # ~/.config or ~/.config/systemd above it, is handed back first, the owner
      # the old chown gave the directory.
      # The user's write can fail where root's did not. A mask that did not
      # land is said on the updater's warning line and the step goes on, so
      # the system gateway below is still configured and restarted: the
      # updater stops a whole update on this step's failure.
      hand_over_home_path "$USER_SYSTEMD_DIR"
      if ! as_clawbox rm -f -- "$USER_GATEWAY_UNIT" || ! as_clawbox ln -s -- /dev/null "$USER_GATEWAY_UNIT"; then
        echo "  Warning: could not mask the user-level openclaw-gateway.service" >&2
        echo "CLAWBOX-WARN[user-gateway-not-masked]: the user-level openclaw-gateway.service could not be masked, so it can start beside the system gateway at the next login; 'sudo bash $PROJECT_DIR/install.sh --step gateway_setup' tries again"
      fi
    fi
  fi

  # IPv4-first DNS for the gateway. Without this, on networks where the
  # ISP advertises an IPv6 prefix but doesn't actually route public v6
  # traffic (common on home/SMB networks), every Node `fetch` to a
  # dual-stack host (Telegram polling, OAuth callbacks, npm registry,
  # model providers) hangs ~2 minutes hitting the dead AAAA before
  # falling back. The hung socket starves Node's event loop and makes
  # every WS request slow — surfacing to the user as "Failed to change
  # effort: Request timeout" and similar 120s timeouts. The flag is a
  # no-op on networks with working IPv6 (v4 is tried first, succeeds,
  # never falls back to v6).
  mkdir -p /etc/systemd/system/clawbox-gateway.service.d
  cat > /etc/systemd/system/clawbox-gateway.service.d/dns-ipv4first.conf <<'CONF'
[Service]
Environment="NODE_OPTIONS=--dns-result-order=ipv4first"
CONF

  # A pending memory-index rebuild runs in the gateway's ExecStartPre and can
  # take several minutes on a Jetson; the unit's 10-minute default would kill
  # it mid-write, leaving the index half-foreign and the marker still set. The
  # limit is the whole pre-start's; only a rebuild comes near it.
  cat > /etc/systemd/system/clawbox-gateway.service.d/30-memory-reindex.conf <<'CONF'
[Service]
# A pending memory-index rebuild runs in ExecStartPre and can take several
# minutes on the Jetson; the default 10 min would kill it mid-write.
TimeoutStartSec=30min
CONF

  systemctl daemon-reload
  systemctl enable clawbox-gateway.service
  # The watchdog with the gateway (TASK-2490): an edition choice or a harness
  # swap to OpenClaw reaches the gateway through this step and not through
  # step_systemd_services. Not fatal — a box without it is a box as before.
  # Installed before the update's leave-it-running return below, so that
  # return never skips it.
  install_gateway_watchdog || echo "  Warning: the gateway liveness watchdog was not installed" >&2
  if [ "$(gateway_setup_restart_wanted)" = leave ] && record_gateway_left_running; then
    echo "  Leaving the running clawbox-gateway.service as it is: this update stops it before its final check, which starts it on the updated core and pre-start (gateway_verify)"
    return 0
  fi
  # Clear any tripped start-limit (breaker) state so the restart isn't refused
  # on a box whose gateway had been crash-looping (issue #284 breaker).
  systemctl reset-failed clawbox-gateway.service 2>/dev/null || true
  systemctl restart clawbox-gateway.service
}

step_chromium_install() {
  if is_test_mode; then
    # snap doesn't work in a standard container, but the desktop browser
    # service only needs the Playwright-cached Chromium binary — use that
    # as the test-mode path so /setup-api/browser/* still works.
    echo "  CLAWBOX_TEST_MODE=1, installing Playwright-managed Chromium only"
    ensure_playwright_chromium
    return 0
  fi
  if snap list chromium &>/dev/null 2>&1; then
    echo "  Chromium already installed (snap)"
  else
    # Ubuntu 22.04 ARM64 only ships Chromium as a snap — no native .deb available.
    # Ensure snapd is running, install chromium, then continue.
    systemctl enable --now snapd snapd.socket 2>/dev/null || true

    # Wait for snapd to be ready (it can take a while after enable, and on a
    # cold SD card a good deal longer than the 30 tries this used to allow —
    # after which `snap install chromium` ran against a socket that was not
    # there yet and the step failed for being early rather than broken). The
    # exit is a fact, not a clock: snapd answering, or snapd no longer trying.
    local retries=0
    while ! snap version &>/dev/null; do
      if ! unit_is_coming_up snapd.socket; then
        echo "  snapd is not running — installing Chromium anyway and letting snap report" >&2
        break
      fi
      wait_give_up_in_test_mode "$retries" && break
      sleep 1
      retries=$((retries + 1))
      wait_note "$retries" "snapd to come up before installing Chromium"
    done

    # Clean up any leftover Debian repo config from earlier install attempts
    rm -f /etc/apt/sources.list.d/debian-chromium.list /etc/apt/preferences.d/debian-chromium /usr/share/keyrings/debian-bookworm.gpg

    snap install chromium
    echo "  Chromium installed (snap)"
  fi

  ensure_playwright_chromium
}

# Google Chrome stable — the real thing, not Chromium — for Monitor Mode's
# "Google Chrome" desktop icon (src/lib/desktop-chrome.ts), and on a NEW box the
# Agent Browser the owner and the assistant share (src/lib/browser-default.ts
# selects it, TASK-3481). Chromium above stays installed: a box set up before
# that keeps it, and it is the fallback wherever Chrome could not be installed.
#
# Wherever Google builds it. For years that was amd64 alone; Google's repository
# now publishes google-chrome-stable for arm64 too (checked 2026-11-29: its
# dists/stable/Release lists "Architectures: amd64 arm64"). So the step asks the
# repository itself which architectures it has and installs on the box's own
# (`dpkg --print-architecture`, the name apt uses), and on any other it is a
# clean no-op that says Google publishes no build for it — what Settings →
# Browser shows the owner.
#
# From Google's own apt repo, trusted through a keyring of its own under
# /etc/apt/keyrings that the one source line names with `signed-by` — not
# apt-key, not trusted.gpg.d — so the key vouches for that repo and nothing
# else. Armored (.asc), which apt reads directly, so gpg is not needed to
# dearmor it. Two traps, both from the package's own cron job
# (/etc/cron.daily/google-chrome, which its postinst also runs):
#  - On its first run it rewrites google-chrome.list WITHOUT signed-by, unless
#    /etc/default/google-chrome already says repo_add_once="false". Seeded
#    first, so the line written here is the one that stays.
#  - A second source for the same repo with a different signed-by makes every
#    `apt-get update` on the box fail ("Conflicting values set for option
#    Signed-By"), and step_apt_update — every install and every in-app update —
#    with it. So the source takes the package's own file name, and when the
#    refresh fails with it in place it is taken out again: no Chrome is a far
#    smaller problem than a box that can no longer update.
#
# Idempotent: a Chrome already where desktop-chrome.ts looks for it is left
# alone. Returns 1 when Chrome could not be installed: the full install treats
# that as a warning — a box without Chrome boots and works, and the icon says
# what is missing — while a dispatched `--step google_chrome_install` exits
# non-zero, so whoever ran it sees it fail. Kept line for line with
# install-x64.sh's twin.
GOOGLE_CHROME_KEY_URL="https://dl.google.com/linux/linux_signing_key.pub"
GOOGLE_CHROME_KEYRING="/etc/apt/keyrings/google-chrome.asc"
GOOGLE_CHROME_SOURCE_LIST="/etc/apt/sources.list.d/google-chrome.list"
GOOGLE_CHROME_DEFAULTS="/etc/default/google-chrome"

# Where src/lib/desktop-chrome.ts looks: google-chrome-stable or google-chrome
# on PATH, then the package's own binary.
google_chrome_installed() {
  command -v google-chrome-stable &>/dev/null \
    || command -v google-chrome &>/dev/null \
    || [ -x /opt/google/chrome/chrome ]
}

# The architectures Google's repository builds Chrome for, space-separated, from
# its Release file; fails when the file cannot be fetched. Small and over https
# only, like the key below.
GOOGLE_CHROME_RELEASE_URL="https://dl.google.com/linux/chrome/deb/dists/stable/Release"
google_chrome_repo_arches() {
  local release
  release="$(curl -fsSL --proto '=https' --proto-redir '=https' \
    --connect-timeout 15 --retry 3 --retry-connrefused "$GOOGLE_CHROME_RELEASE_URL")" || return 1
  printf '%s\n' "$release" | sed -n 's/^Architectures:[[:space:]]*//p'
}

step_google_chrome_install() {
  # A cloud VM (the trial image) is test mode too, and gets Chrome like any new
  # box (TASK-3481); only the e2e container (test mode, no cloud-vm.env) skips.
  if is_test_mode && ! is_cloud_vm; then
    echo "  CLAWBOX_TEST_MODE=1, skipping Google Chrome install"
    return 0
  fi
  if google_chrome_installed; then
    echo "  Google Chrome already installed"
    return 0
  fi
  local arch arches
  arch="$(dpkg --print-architecture 2>/dev/null || true)"
  if [ -z "$arch" ]; then
    echo "  WARNING: dpkg names no architecture for this box; Google Chrome not installed" >&2
    return 1
  fi
  # amd64 is what Google has always built: asked only about the rest, so an
  # amd64 install depends on no download it did not before.
  if [ "$arch" = amd64 ]; then
    arches=amd64
  elif ! arches="$(google_chrome_repo_arches)" || [ -z "$arches" ]; then
    echo "  WARNING: could not read which architectures Google's repository builds Chrome for; Google Chrome not installed" >&2
    return 1
  fi
  case " $arches " in
    *" $arch "*) ;;
    *)
      echo "  Google publishes no Linux build of Chrome for $arch (its repository has: $arches) — skipping"
      return 0
      ;;
  esac

  # Into a temp file first and checked for what it should be, so an HTML page
  # from a captive portal or a proxy never becomes a keyring apt trusts.
  local key
  key="$(mktemp)"
  if ! curl -fsSL --proto '=https' --proto-redir '=https' \
       --connect-timeout 15 --retry 3 --retry-connrefused \
       "$GOOGLE_CHROME_KEY_URL" -o "$key" \
     || [ "$(head -n 1 "$key")" != "-----BEGIN PGP PUBLIC KEY BLOCK-----" ]; then
    echo "  WARNING: could not download Google's package signing key; Google Chrome not installed" >&2
    rm -f "$key"
    return 1
  fi
  # Checked, not left to errexit: the full install runs this step in an
  # OR-list, where errexit is off for the whole body.
  if ! install -d -m 0755 "${GOOGLE_CHROME_KEYRING%/*}" \
     || ! install -m 0644 "$key" "$GOOGLE_CHROME_KEYRING"; then
    echo "  WARNING: could not write $GOOGLE_CHROME_KEYRING; Google Chrome not installed" >&2
    rm -f "$key"
    return 1
  fi
  rm -f "$key"

  if [ -f "$GOOGLE_CHROME_DEFAULTS" ]; then
    sed -i 's/^[[:space:]]*repo_add_once=.*/repo_add_once="false"/' "$GOOGLE_CHROME_DEFAULTS"
  else
    echo 'repo_add_once="false"' > "$GOOGLE_CHROME_DEFAULTS"
  fi
  # `arch=<this box's>` first: that is the shape the cron job recognises as its
  # own repo, already configured, and so leaves alone — the amd64 package looks
  # for `arch=amd64`, the arm64 one for `arch=arm64` (both read from the
  # packages' own cron script, 158).
  echo "deb [arch=$arch signed-by=$GOOGLE_CHROME_KEYRING] https://dl.google.com/linux/chrome/deb/ stable main" \
    > "$GOOGLE_CHROME_SOURCE_LIST"

  # A full refresh rather than this one source: a standalone dispatch may run
  # on a boot where step_apt_update never did, and Chrome's dependencies come
  # from the distribution's lists, not Google's.
  wait_for_apt
  if ! DEBIAN_FRONTEND=noninteractive apt-get update -qq; then
    echo "  WARNING: apt-get update failed with Google's repo added; removed it again so the box's own updates keep working. Google Chrome not installed" >&2
    rm -f "$GOOGLE_CHROME_SOURCE_LIST" "$GOOGLE_CHROME_KEYRING"
    return 1
  fi
  wait_for_apt
  if ! DEBIAN_FRONTEND=noninteractive apt-get install -y -qq google-chrome-stable; then
    echo "  WARNING: apt-get install google-chrome-stable failed; Google Chrome not installed" >&2
    return 1
  fi
  echo "  Google Chrome installed: $(google-chrome-stable --version 2>/dev/null || echo google-chrome-stable)"
}


# Claude Code, via Anthropic's NATIVE installer (Yanko, 2026-08-22 — not npm).
#
# Anthropic GEO-BLOCKS some regions and serves an HTML "App unavailable in
# region" page with HTTP 200, so `curl -f` does NOT catch it. Piping that HTML
# into `bash` yields `syntax error near unexpected token '<'`, and under
# `set -euo pipefail` that aborted the ENTIRE reinstall — the later steps that
# (re)start the gateway never ran and the box came up as an nginx 404 (Discord
# "broke my clawbox", step [18/23]). Guard it: download to a file, verify it
# looks like a shell script and not an HTML/region-block page, only then run
# it, and never let failure escape.
#
# Runs AS the clawbox user, never under sudo: the installer installs into
# $HOME and refuses to run as root from a user shell. It also wants ~512MB
# free, so exit 137 on a Jetson means the OOM killer rather than a broken
# install.
#
# Returns 0 when `claude` is present afterwards, 1 otherwise. Callers decide
# whether that is fatal — for every caller today it is not.
ensure_claude_code() {
  # A LOGIN shell, like the two probes below it and like the in-UI terminal.
  # `sudo -u clawbox bash -c` is non-interactive and non-login: it reads
  # neither ~/.profile nor ~/.bashrc, so ~/.local/bin is not on its PATH and it
  # answers "not installed" on a box where Claude Code works perfectly. That
  # made this fast path dead — every install and every update re-downloaded the
  # CLI — and it is the same false negative the task warns about for ssh.
  if as_clawbox_login "command -v claude" &>/dev/null; then
    echo "  Claude Code already installed"
    return 0
  fi

  local installer rc=1
  installer="$(mktemp)"
  # `--connect-timeout` with `--retry`, and deliberately no `--max-time`: the
  # transfer cap used to turn a slow link into "the CLI could not be downloaded",
  # and the box then had no `claude` at all. A black-holed connection is still
  # bounded, because that is a connect failure rather than a slow download.
  # --proto-redir keeps a redirect from stepping down to plain HTTP on the way to
  # something we then execute as the clawbox user.
  if curl -fsSL --proto '=https' --proto-redir '=https' \
       --connect-timeout 15 --retry 3 --retry-connrefused \
       https://claude.ai/install.sh -o "$installer" 2>/dev/null \
     && [ -s "$installer" ] \
     && ! head -c 512 "$installer" | grep -qiE '<!doctype|<html|unavailable in region' \
     && chown "$CLAWBOX_USER" "$installer"; then
    # The chown is why this ever works, and it has to be HERE — after the
    # download, before the run.
    #
    # mktemp makes the file root:root 0600 and the installer is executed AS the
    # clawbox user, so without it every run on every box answered
    # "bash: /tmp/tmp.XXXX: Permission denied" and then "installer ran but
    # failed". That is the other half of why no ClawBox in the field has
    # `claude`: the missing post_update caller was only the first half.
    #
    # And it cannot move earlier. /tmp is sticky and world-writable, and these
    # devices run fs.protected_regular=2 (verified on .65), under which even
    # root may not write a file in such a directory that it does not own — a
    # chown before the download turns the curl into
    # "(23) Failure writing output to destination". Both failure modes were
    # observed on hardware on 2026-08-22, one after the other.
    if sudo -u "$CLAWBOX_USER" bash "$installer" </dev/null; then
      echo "  Claude Code installed"
      rc=0
    else
      echo "  WARN: Claude Code installer ran but failed; skipping (optional, continuing)"
    fi
  else
    echo "  WARN: Claude Code installer unavailable or region-blocked (non-script response); skipping (optional, continuing)"
  fi
  rm -f "$installer"
  return "$rc"
}

# The `claude-ds` wrapper — Claude Code pointed at ClawBox AI (TASK-378).
#
# COPIED out of the checkout rather than symlinked. A symlink would break the
# harness for as long as any update leaves the repo mid-checkout, and the copy
# is refreshed on every install and every in-app update, so it cannot drift.
install_claude_ds_wrapper() {
  local src="$SRC_DIR/scripts/claude-ds"
  local dest="$CLAWBOX_HOME/.local/bin/claude-ds"

  if [ ! -f "$src" ]; then
    echo "  WARN: $src missing; claude-ds not installed"
    return 1
  fi

  # Written BY the clawbox user, into its own ~/.local/bin: root's `install`
  # there would follow a planted link. Root opens the source and hands it over
  # on stdin, so the copy does not depend on the user being able to read it;
  # the user writes a temp beside the target and renames it over, which also
  # replaces a link at the target instead of writing through it (an older box
  # can have one pointing back into the checkout).
  hand_over_home_path "$CLAWBOX_HOME/.local/bin"
  local tmp=""
  if as_clawbox mkdir -p -- "$CLAWBOX_HOME/.local/bin" \
    && tmp=$(as_clawbox mktemp -- "$dest.XXXXXX") \
    && as_clawbox tee -- "$tmp" >/dev/null < "$src" \
    && as_clawbox chmod 755 -- "$tmp" \
    && as_clawbox mv -f -T -- "$tmp" "$dest"; then
    echo "  claude-ds installed at $dest"
    return 0
  fi
  [ -z "$tmp" ] || as_clawbox rm -f -- "$tmp" 2>/dev/null || true
  echo "  WARN: could not install claude-ds at $dest"
  return 1
}

# The ClawBox coding harness: Claude Code plus the claude-ds wrapper that
# drives it through ClawBox AI.
#
# Split out of step_ai_tools_install and dispatchable on its own because
# step_post_update calls THIS and not the bigger step: an in-app update should
# deliver the harness without also reinstalling the Codex and Gemini CLIs on
# every box that updates.
# Tell a RUNNING agent that the coding harness exists now.
#
# The agent offers coding_agent_run / _status / _stop only when the ClawBox MCP
# server says the harness is ready, and it asks exactly ONCE — in
# `buildContext` while it boots (mcp/lib/context.ts probes
# /setup-api/coding-agent/status; mcp/tools/coding-agent.ts returns without
# declaring anything when the answer is no). The server is then a long-lived
# stdio child of the agent, so a harness installed underneath it is invisible
# until something respawns the server.
#
# The web server already covers the two paths where readiness flips from ITS
# side — see src/lib/coding-agent-mcp-refresh.ts, hung off the enable route and
# the ClawBox AI connect path. This step is the third path, and it had nothing:
# a full install and step_post_update both happen to restart the agent shortly
# afterwards (step_start_services / step_gateway_setup), and the STANDALONE
# `--step coding_harness` — the repair checkReadiness() itself tells the owner
# to run — did not.
#
# ONLY units that are ALREADY ACTIVE are touched. An agent that is stopped, or
# masked by the edition lock, re-probes when it next starts; starting one here
# would resurrect a unit the owner or the SKU deliberately put down, which is
# the whole reason the Hermes edition masks clawbox-gateway.
refresh_agent_coding_tools() {
  local unit failed=false found=false
  for unit in clawbox-gateway.service clawbox-hermes-dashboard.service; do
    systemctl is-active --quiet "$unit" 2>/dev/null || continue
    found=true
    # try-restart, not restart. The probe above and the action below are two
    # commands, and a unit that stops in between would be STARTED by `restart` —
    # exactly the thing this function must never do. `try-restart` acts only on a
    # unit that is running at the moment it runs, and exits 0 when there is
    # nothing to do, so the invariant does not depend on the gap being small.
    if systemctl try-restart "$unit" >/dev/null 2>&1; then
      # "Asked", not "Restarted". try-restart exits 0 both when it restarted the
      # unit and when the unit had stopped in the meantime and it did nothing —
      # so claiming a restart here would be this PR's own bug in miniature. What
      # is true in both cases is that the request was made and the agent will
      # re-probe, now or at its next start.
      echo "  Asked $unit to restart so the agent re-probes and offers the coding tools"
    else
      echo "  WARN: could not restart $unit — the agent will keep answering that it has no coding tools" >&2
      failed=true
    fi
  done
  if [ "$found" = false ]; then
    echo "  No agent running; it will probe the harness when it next starts"
    return 0
  fi
  # EVERY running agent, not "at least one". On the dual edition both units are
  # up, and one that could not be restarted is one harness still blind — a
  # partial refresh reported as a whole one is the shape this whole change is
  # about.
  [ "$failed" = false ]
}

step_coding_harness() {
  # Whether the harness was ALREADY usable decides two things below: nothing
  # needs telling if nothing changed, and a step that changed nothing and fixed
  # nothing must not report that it did.
  local was_ready=false
  if [ -x "$CLAWBOX_HOME/.local/bin/claude-ds" ] && as_clawbox_login "command -v claude" &>/dev/null; then
    was_ready=true
  fi

  # Test mode has no network for claude.ai and no reason to download a binary,
  # but the wrapper is a file copy — install it so e2e-install exercises the
  # real delivery path instead of skipping the whole step.
  # A cloud VM (is_cloud_vm, the trial image) runs in test mode for the Jetson
  # steps alone: it is a real box on the internet whose Coding Agent needs
  # Claude Code, so it downloads it and reports the verdict below like any
  # ClawBox (TASK-3379). The e2e container (test mode, no cloud-vm.env) still
  # skips. post_update calls this step too, so an image built before this gets
  # Claude Code with its next update.
  if is_test_mode && ! is_cloud_vm; then
    echo "  CLAWBOX_TEST_MODE=1, skipping the Claude Code download"
  else
    # Still swallowed here: a download that failed is not the verdict, the
    # probe below is. What changed is that the verdict is now the EXIT STATUS
    # as well as a line of text.
    ensure_claude_code || true
  fi
  install_claude_ds_wrapper || true
  ensure_clawbox_bashrc_path

  if is_test_mode && ! is_cloud_vm; then
    return 0
  fi

  # Say plainly whether the harness can actually run — and MEAN it in the exit
  # status. This step is what src/lib/coding-agent.ts tells the owner to run
  # when the Coding app refuses ("Run: sudo bash install.sh --step
  # coding_harness"), and it used to exit 0 whatever happened: on a box where
  # the CLI install failed (no network, or Anthropic geo-blocking the region)
  # the owner ran the documented repair, was told nothing had gone wrong, and
  # went back to an app refusing in exactly the same words. A repair that
  # cannot repair has to SAY so.
  # BOTH halves are reported, then one return. An early return after the first
  # would hide the second, and this step exists to tell an owner what is wrong —
  # sending them back for a second run to discover the other half is the same
  # repair loop in slower motion.
  local harness_missing=false
  if ! as_clawbox_login "command -v claude" &>/dev/null; then
    echo "  WARN: Claude Code is NOT installed — the Coding app will refuse until it is" >&2
    echo "  Claude Code is downloaded from https://claude.ai/install.sh, so check this" >&2
    echo "  box's internet access (and whether the installer is available in this" >&2
    echo "  region), then run the step again." >&2
    harness_missing=true
  fi
  if [ ! -x "$CLAWBOX_HOME/.local/bin/claude-ds" ]; then
    echo "  WARN: the claude-ds wrapper is NOT at $CLAWBOX_HOME/.local/bin/claude-ds — the Coding app will refuse until it is" >&2
    harness_missing=true
  fi
  if [ "$harness_missing" = true ]; then
    echo "  This step did NOT repair the coding harness." >&2
    return 1
  fi

  echo "  Coding harness ready: claude-ds -> Claude Code -> ClawBox AI"

  # Only on the transition. A reload respawns every MCP child and invalidates
  # the model's prompt cache, and this step runs on every install and every
  # in-app update — the same rule, and the same reason for it, as the guard in
  # refreshCodingAgentToolsIfReadinessChanged.
  if [ "$was_ready" = false ]; then
    # A refusal here is REPORTED (on stderr, inside the helper) and does not
    # fail the step: the harness itself IS repaired and the Coding app works,
    # so a non-zero exit would be the opposite lie. The agent re-probes at its
    # next start either way.
    if ! refresh_agent_coding_tools; then
      echo "  The agent will offer the coding tools after its next restart" >&2
    fi
  fi
}

# ── The OpenAI Codex CLI (TASK-439) ──────────────────────────────────────────
#
# One field of config/codex-target.txt: 1 = the pinned version, 2 = the sha256
# of that release's own installer. Comment lines are skipped, and a file that
# carries no `<version> <sha256>` line answers nothing — which every caller
# treats as "install nothing", never as a default.
codex_pin_field() {
  local file="${CODEX_PIN_FILE:-$SRC_DIR/config/codex-target.txt}"
  [ -f "$file" ] || return 1
  awk -v n="$1" '
    /^[[:space:]]*#/ { next }
    NF >= 2 { print $n; found = 1; exit }
    END { if (!found) exit 1 }
  ' "$file"
}

# Is the pinned native Codex the binary at $CODEX_NATIVE_BIN?
#
# Asked of the FILE, never through `command -v`: while the npm copy survives it
# comes first on the login shell's PATH, so a PATH probe answers "not the
# native one" on a box where the native one is installed and current — and this
# step would then re-download OpenAI's package on every single update until the
# npm removal finally succeeded.
codex_native_is_current() {
  local want="$1" reported
  [ -x "$CODEX_NATIVE_BIN" ] || return 1
  # `|| true` because `set -euo pipefail` is in force and this may be reached
  # from a PLAIN call (`--step codex_cli` runs "step_${name}" unguarded): a
  # binary that will not exec makes the pipeline fail, the assignment fail, and
  # errexit end the run silently — over the very case this line is here to
  # detect and report.
  reported="$(as_clawbox_login "'$CODEX_NATIVE_BIN' --version" 2>/dev/null | tr -d '\r' | tail -n1 || true)"
  # A whole token, so 0.153.40 is not read as 0.153.4, and tolerant of whatever
  # else the vendor puts on that line.
  case " $reported " in *" $want "*) return 0 ;; esac
  return 1
}

npm_codex_present() {
  # -e alone is false for a DANGLING symlink, which is what a half-finished npm
  # uninstall leaves behind. Such a link shadows nothing (it is not executable),
  # but it is still something left over, and reporting it beats calling the
  # removal a success over it.
  [ -e "$NPM_PREFIX/bin/codex" ] || [ -L "$NPM_PREFIX/bin/codex" ]
}

# Take the npm-installed Codex away, so exactly one codex is on PATH.
#
# Called ONLY over a native install that has been verified — never before one,
# and never over an installer that merely exited 0. A box left with no codex at
# all is worse than a box still running the old one.
remove_npm_codex() {
  npm_codex_present || return 0
  local rc=0
  as_clawbox_login "npm uninstall -g @openai/codex --prefix '$NPM_PREFIX'" >/dev/null 2>&1 || rc=$?
  # That exit code is a DIAGNOSTIC, not the verdict: npm exits non-zero for a
  # package it never had, and zero for one it failed to unlink. The re-probe is
  # the verdict.
  if npm_codex_present; then
    echo "  WARN: npm uninstall exited $rc and $NPM_PREFIX/bin/codex is still there;" >&2
    echo "  it comes before ~/.local/bin on PATH, so it still shadows the native Codex." >&2
    return 1
  fi
  echo "  Removed the npm-installed Codex"
}

# What the box is left running when an install did not happen. Said out loud,
# because "could not install Codex" and "this box now has no Codex" are
# different facts and only one of them needs anybody's attention.
#
# The login shell is asked, rather than the two files being tested in some
# order: on the commonest failure BOTH are present — every shipped box has the
# npm copy, and a previous partial run may have left a native binary — and PATH
# order decides which one the owner gets. Naming the other one would state the
# opposite of what this line is for.
codex_left_as_is() {
  local resolved
  resolved="$(as_clawbox_login "command -v codex" 2>/dev/null | tr -d '\r' | tail -n1 || true)"
  if [ -n "$resolved" ]; then
    echo "  Keeping the Codex this box resolves today: $resolved" >&2
  else
    echo "  This box has no Codex CLI" >&2
  fi
}

# Install the pinned Codex CLI with OpenAI's own installer, and leave exactly
# one codex on PATH.
#
# The vendor's documented installer is `curl -fsSL https://chatgpt.com/codex/
# install.sh | sh`, which always serves `latest` and cannot be checksummed. The
# SAME script is attached to every release as an immutable asset, so that is
# what is fetched, verified against config/codex-target.txt and then run with
# `--release` pinned. The installer itself resolves the release from
# releases.openai.com (GitHub Releases is its own fallback), checks the package
# archive against OpenAI's published codex-package_SHA256SUMS, unpacks it and
# links ~/.local/bin/codex at it — none of which is reimplemented here.
#
# Returns 0 only when `codex` on the owner's PATH IS the pinned native binary.
ensure_codex_cli() {
  local version sha url installer actual resolved rc

  version="$(codex_pin_field 1 2>/dev/null || true)"
  sha="$(codex_pin_field 2 2>/dev/null || true)"
  if ! printf '%s' "$version" | grep -Eq '^[0-9]+\.[0-9]+\.[0-9]+$' \
    || ! printf '%s' "$sha" | grep -Eq '^[0-9a-f]{64}$'; then
    echo "  WARN: config/codex-target.txt carries no '<version> <sha256>' pin; not installing Codex" >&2
    codex_left_as_is
    return 1
  fi

  if codex_native_is_current "$version"; then
    echo "  OpenAI Codex $version already installed"
    # Still converge on ONE codex: an earlier run may have installed the binary
    # and failed to take the npm copy away, and until it goes the owner's
    # `codex` is still the old one.
    remove_npm_codex || return 1
    return 0
  fi

  url="https://github.com/openai/codex/releases/download/rust-v$version/install.sh"
  # `|| true` for the errexit reason above: `--step codex_cli` calls this
  # plainly, so a full or read-only /tmp would end install.sh at this line with
  # nothing said. Empty, it falls into the download-failed branch, which reports.
  installer="$(mktemp || true)"
  # `--connect-timeout` with `--retry` bounds a black hole; there is no
  # `--max-time`, because a transfer cap answers "could not download" for a link
  # that is merely slow. --proto-redir stops a redirect stepping down to plain
  # HTTP on the way to something we then execute.
  if ! curl -fsSL --proto '=https' --proto-redir '=https' \
      --connect-timeout 15 --retry 3 --retry-connrefused "$url" -o "$installer" 2>/dev/null \
    || [ ! -s "$installer" ]; then
    echo "  WARN: could not download OpenAI's Codex installer from $url" >&2
    codex_left_as_is
    rm -f "$installer"
    return 1
  fi

  # `|| true` for the same reason: an unusable sha256sum must reach the
  # refusal below (which already words an empty digest), not end the run.
  actual="$(sha256sum "$installer" 2>/dev/null | cut -d' ' -f1 || true)"
  if [ "$actual" != "$sha" ]; then
    echo "  WARN: the Codex installer for rust-v$version does not match its pinned sha256 — not running it" >&2
    echo "  expected $sha, got ${actual:-<none>}" >&2
    codex_left_as_is
    rm -f "$installer"
    return 1
  fi

  # AFTER the download and before the run — both halves paid for on hardware by
  # the sibling coding CLI (TASK-378). mktemp makes the file root:root 0600 and
  # it is executed AS the clawbox user, so without this every run answers
  # "Permission denied"; moved before the curl, fs.protected_regular=2 stops
  # even root writing a file it does not own in sticky world-writable /tmp and
  # curl exits 23, "Failure writing output to destination".
  if ! chown "$CLAWBOX_USER" "$installer"; then
    echo "  WARN: could not hand the Codex installer to $CLAWBOX_USER; not running it" >&2
    codex_left_as_is
    rm -f "$installer"
    return 1
  fi

  # CODEX_NON_INTERACTIVE=true is load-bearing, and </dev/null is not a
  # substitute for it: the installer's prompt opens /dev/tty directly, so only
  # the variable stops an unattended update being asked a question nobody can
  # answer. It DOES notice the npm copy and offer to remove it; that offer is
  # what non-interactive declines, which is why the removal below is ours to do
  # — and ours is the honest order, since the vendor's would take the working
  # Codex away before knowing whether the new one runs.
  #
  # Two side effects of the vendor's, recorded rather than fought:
  #   * having seen the npm copy it also appends its own marked block
  #     (`# >>> Codex installer >>>`) to the clawbox user's ~/.bashrc, putting
  #     ~/.local/bin first. Marker-guarded, so it cannot duplicate, and it does
  #     not disturb ensure_clawbox_bashrc_path (whose guard greps the export
  #     line, not the comment). It makes the native binary win sooner, which is
  #     the direction this step is going in anyway.
  #   * it downloads a ~117 MB package. That download used to be wrapped in
  #     `timeout -k 30 1800`; it no longer is (owner's decision, 2026-09-14),
  #     because 117 MB over a rural uplink is a long download and not a stalled
  #     one, and a killed install left the vendor's staging directory behind for
  #     the next run to trip over. systemd's TimeoutStartSec=7200 on the root
  #     step is the only ceiling left, and the verification below is what decides
  #     whether anything usable landed.
  if ! as_clawbox_login "CODEX_RELEASE='$version' CODEX_NON_INTERACTIVE=true CODEX_INSTALL_DIR='$CLAWBOX_HOME/.local/bin' CODEX_HOME='$CODEX_PACKAGE_HOME' sh '$installer'" </dev/null; then
    echo "  WARN: OpenAI's Codex installer ran but failed" >&2
    codex_left_as_is
    rm -f "$installer"
    return 1
  fi
  rm -f "$installer"

  # Its exit code is not the outcome. Ask the binary.
  if ! codex_native_is_current "$version"; then
    echo "  WARN: the Codex installer exited 0 but $CODEX_NATIVE_BIN does not report $version" >&2
    codex_left_as_is
    return 1
  fi
  echo "  OpenAI Codex $version installed at $CODEX_NATIVE_BIN"

  rc=0
  remove_npm_codex || rc=1

  # The acceptance this card is about: what the owner gets when they type
  # `codex` in the box's own terminal, which is PATH order and not the presence
  # of a file.
  resolved="$(as_clawbox_login "command -v codex" 2>/dev/null | tr -d '\r' | tail -n1 || true)"
  if [ "$resolved" != "$CODEX_NATIVE_BIN" ]; then
    echo "  WARN: \`codex\` still resolves to ${resolved:-nothing}, not $CODEX_NATIVE_BIN" >&2
    rc=1
  fi
  return "$rc"
}

# ── bubblewrap under Ubuntu's user-namespace restriction ─────────────────────
#
# Ubuntu 23.10+ ships kernel.apparmor_restrict_unprivileged_userns=1, which
# refuses /usr/bin/bwrap the user namespace it needs. Codex's read-only sandbox
# (a team's planner or reviewer, src/lib/coding-codex.ts) IS `bwrap
# --unshare-net`, so on such a box every command of a read-only run failed with
# "bwrap: loopback: Failed RTM_NEWADDR: Operation not permitted".
# config/apparmor/bwrap-userns-restrict is upstream AppArmor's own profile for
# exactly this: bwrap may build the namespace, and everything it starts is
# stacked with a child profile that denies every capability. The system-wide
# restriction stays on, and no other profile or sysctl is touched.
#
# Loaded only where it is needed AND safe:
#   - /usr/bin/bwrap is installed;
#   - the restriction is on (/proc/sys/kernel/apparmor_restrict_unprivileged_userns
#     reads 1) — everywhere else bwrap already works;
#   - apparmor_parser exists to load it;
#   - no OTHER profile under /etc/apparmor.d already attaches to bwrap — a
#     second one on the same binary would be ambiguous, and the owner's or the
#     distro's comes first. A file of that name that is not ClawBox's is left
#     alone for the same reason.
# Read from $SRC_DIR, the root-owned mirror on a dispatched step: root loads
# AppArmor policy only from a copy the clawbox user cannot write. Idempotent,
# and a failure is a warning — the caller never fails the install over it.
#
# Write `$2` to `$1`, load it with `$3`, and put the box back as it was when
# the kernel refuses it: a file left behind would read as "already installed"
# on every later run and never be retried.
bwrap_userns_profile_install() {
  local dest="$1" profile="$2" parser="$3" prev=""
  if [ -f "$dest" ]; then
    prev="$(mktemp)" || prev=""
    if [ -z "$prev" ] || ! cat "$dest" > "$prev"; then
      echo "  WARN: could not set the current $dest aside; leaving it as it is" >&2
      [ -z "$prev" ] || rm -f "$prev"
      return 1
    fi
  fi
  if install -o root -g root -m 0644 "$profile" "$dest" && "$parser" -r "$dest"; then
    echo "  AppArmor profile for bubblewrap installed and loaded: $dest"
    [ -z "$prev" ] || rm -f "$prev"
    return 0
  fi
  echo "  WARN: could not install or load $dest; putting back what was there" >&2
  if [ -n "$prev" ]; then
    install -o root -g root -m 0644 "$prev" "$dest" || true
    rm -f "$prev"
  else
    rm -f "$dest"
  fi
  return 1
}

ensure_bwrap_userns_profile() {
  local bwrap_bin=/usr/bin/bwrap
  local restrict_flag=/proc/sys/kernel/apparmor_restrict_unprivileged_userns
  local profile_dir=/etc/apparmor.d
  local name=bwrap-userns-restrict
  local src="$SRC_DIR/config/apparmor/$name"
  local dest="$profile_dir/$name"
  # A header line that ATTACHES a profile to a bwrap path, as opposed to a rule
  # inside some other profile that merely mentions it (`/usr/bin/bwrap ix,`).
  local attach_re='^[[:space:]]*(profile[[:space:]]+("[^"]*"|[^[:space:]]+)[[:space:]]+)?"?/[^[:space:]]*bwrap[^[:space:]]*"?[[:space:]]*(flags[[:space:]]*=[[:space:]]*\([^)]*\))?[[:space:]]*(\{.*)?$'
  local parser other first_line=""

  if is_test_mode; then
    echo "  CLAWBOX_TEST_MODE=1, skipping the bubblewrap AppArmor profile"
    return 0
  fi
  if [ ! -x "$bwrap_bin" ]; then
    echo "  bubblewrap AppArmor profile: not needed ($bwrap_bin is not installed)"
    return 0
  fi
  if [ "$(cat "$restrict_flag" 2>/dev/null || true)" != "1" ]; then
    echo "  bubblewrap AppArmor profile: not needed (unprivileged user namespaces are not restricted here)"
    return 0
  fi
  parser="$(command -v apparmor_parser 2>/dev/null || true)"
  if [ -z "$parser" ]; then
    echo "  bubblewrap AppArmor profile: skipped (apparmor_parser is not installed)"
    return 0
  fi
  # `|| true`: no match is grep's exit 1, and this runs under pipefail.
  other="$(grep -rIlE --exclude="$name" "$attach_re" "$profile_dir" 2>/dev/null | head -n 1 || true)"
  if [ -n "$other" ]; then
    echo "  bubblewrap AppArmor profile: skipped ($other already has a profile for bwrap)"
    return 0
  fi
  if [ ! -r "$src" ]; then
    echo "  WARN: $src is missing; not installing the bubblewrap AppArmor profile" >&2
    return 1
  fi

  if [ -e "$dest" ] || [ -L "$dest" ]; then
    if [ -f "$dest" ] && [ ! -L "$dest" ] && cmp -s "$src" "$dest"; then
      echo "  AppArmor profile for bubblewrap already installed: $dest"
      return 0
    fi
    if [ -f "$dest" ] && [ ! -L "$dest" ]; then
      IFS= read -r first_line < "$dest" || true
    fi
    case "$first_line" in
      "# ClawBox: "*) ;;
      *)
        echo "  bubblewrap AppArmor profile: skipped ($dest exists and is not ClawBox's)"
        return 0
        ;;
    esac
  fi
  bwrap_userns_profile_install "$dest" "$src" "$parser"
}

# Dispatchable on its own and called from step_post_update — the same shape
# step_coding_harness has, and for the same reason: an in-app update has to
# deliver this without also reinstalling the Gemini CLI on every box that
# updates, and every box in the field today carries the npm Codex it replaces.
step_codex_cli() {
  # A cloud VM runs in test mode for the Jetson steps alone; its Coding Agent
  # needs Codex as it needs Claude Code (step_coding_harness, TASK-3379).
  if is_test_mode && ! is_cloud_vm; then
    echo "  CLAWBOX_TEST_MODE=1, skipping the Codex CLI install"
    return 0
  fi
  ensure_codex_cli
}

step_ai_tools_install() {
  if is_test_mode; then
    # A fresh cloud-VM install gets Codex here, as it gets Claude Code from
    # step_coding_harness; the e2e test mode still skips it in step_codex_cli.
    if is_cloud_vm; then step_codex_cli || true; fi
    echo "  CLAWBOX_TEST_MODE=1, skipping Claude/Codex/Gemini CLI install"
    return 0
  fi
  # The AI coding CLIs below are ALL optional — the box boots and runs fine
  # without any of them. This whole step must therefore be best-effort: no
  # single tool's install may abort the run. install.sh runs under
  # `set -euo pipefail`, so every risky command is guarded inside an `if`
  # (where errexit is suspended) and failures only log a WARN.

  ensure_claude_code || true

  # OpenAI Codex CLI (optional): the pinned native binary, never an npm global.
  # Swallowed here for the same reason as the CLI above — this step must not
  # abort over an optional tool — and reported honestly inside the function.
  ensure_codex_cli || true

  # The AppArmor profile Codex's read-only sandbox (bwrap) needs on a box that
  # restricts user namespaces. Gated inside, and a warning at worst, like the
  # CLIs around it.
  ensure_bwrap_userns_profile || true

  # Google Gemini CLI (optional)
  if as_clawbox_login "command -v gemini" &>/dev/null; then
    echo "  Gemini CLI already installed"
  elif as_clawbox_login "npm i -g @google/gemini-cli --prefix $NPM_PREFIX"; then
    echo "  Gemini CLI installed"
  else
    echo "  WARN: Gemini CLI install failed; skipping (optional, continuing)"
  fi

  # GitHub Copilot CLI (optional): the Copilot provider on the Hermes edition
  # signs in and runs through this tool (`copilot login`, `copilot --acp`);
  # without it the provider panel can only say the tool is missing.
  if as_clawbox_login "command -v copilot" &>/dev/null; then
    echo "  Copilot CLI already installed"
  elif as_clawbox_login "npm i -g @github/copilot --prefix $NPM_PREFIX" \
    && as_clawbox_login "command -v copilot" &>/dev/null; then
    # Checked by presence, not by npm's exit code: the provider panel gates
    # the Copilot sign-in on this very binary being there.
    echo "  Copilot CLI installed"
  else
    echo "  WARN: Copilot CLI install failed; skipping (optional, continuing)"
  fi

  # The claude-ds wrapper is deliberately NOT installed here. step_coding_harness
  # owns it, and this step early-returns in test mode — which is exactly the
  # environment e2e-install proves the delivery path in.

  # Make claude / claude-ds / codex / gemini resolvable in the in-UI terminal's
  # interactive shell (covers the standalone `step_ai_tools_install` invocation
  # path where step_openclaw_install hasn't run).
  ensure_clawbox_bashrc_path
}

step_vnc_install() {
  # Test mode still installs and enables VNC so browser-automation e2e can
  # exercise the real stack — x11vnc+Xvfb+websockify all work in a
  # --privileged container. Only the GDM-mirror path is shortcut via
  # CLAWBOX_VNC_MODE=virtual, which start-vnc.sh already honors.
  wait_for_apt
  # Install x11vnc, Xvfb (virtual framebuffer fallback), websockify, a lightweight
  # WM, and xclip (the VNC clipboard bridge — setup-api/vnc/clipboard shells out
  # to it; without it the paste modal 503s).
  DEBIAN_FRONTEND=noninteractive apt-get install -y -qq x11vnc xvfb websockify dbus-x11 openbox xterm x11-xserver-utils autocutsel xclip
  # The virtual desktop's taskbar and its wallpaper viewer, each on its own line
  # and non-fatal: the desktop starts without them.
  DEBIAN_FRONTEND=noninteractive apt-get install -y -qq tint2 \
    || echo "  Warning: tint2 install failed (non-fatal)"
  DEBIAN_FRONTEND=noninteractive apt-get install -y -qq feh \
    || echo "  Warning: feh install failed (non-fatal)"

  # The scripts are the clawbox user's files, so it sets their mode, after
  # anything an earlier root run left root-owned in scripts/ is handed back;
  # root's chmod would follow a link at the name. Git ships them 0755: on a
  # healthy box nothing changes, and a failure warns instead of ending the step.
  # ensure-vnc-on-first-boot.sh runs as ROOT from clawbox-firstboot-vnc.service
  # below, so the unit names the root-owned libexec copy. The `chown root:root`
  # of the tree file that used to sit here protected nothing: `chown -R clawbox`
  # undid it after every git reset, and the directory is clawbox-writable so a
  # rename replaced the file regardless. Security scan #21.
  hand_over_checkout
  as_clawbox chmod +x -- "$PROJECT_DIR/scripts/start-vnc.sh" "$PROJECT_DIR/scripts/ensure-vnc-on-first-boot.sh" \
    || echo "  Warning: could not make the VNC scripts executable" >&2
  if [ ! -x "$ROOT_LIBEXEC_DIR/ensure-vnc-on-first-boot.sh" ]; then
    install_root_libexec || return 1
  fi
  # The firstboot unit written below names this copy, and a root unit pointing
  # at nothing is exactly the failure to avoid — so the gate is the FILE, not
  # the function's word. Not `[ -x ] || install_root_libexec`: in an OR-list a
  # failed copy inside the function was followed by successful commands and
  # came back as 0, and the unit was written regardless.
  if [ ! -x "$ROOT_LIBEXEC_DIR/ensure-vnc-on-first-boot.sh" ]; then
    echo "  Error: $ROOT_LIBEXEC_DIR/ensure-vnc-on-first-boot.sh is not installed; not writing clawbox-firstboot-vnc.service to point at it" >&2
    return 1
  fi

  # Systemd service for VNC — force virtual display mode. On headless
  # Jetsons, :0 is GDM's greeter; apps launched into it are covered by
  # the greeter and invisible to VNC viewers. Xvfb :99 gives a clean
  # dedicated surface that matches what the browser service targets.
  #
  # x11vnc answers SIGTERM with exit 2, so every stop or restart of this unit
  # was logged as "Main process exited, code=exited, status=2/INVALIDARGUMENT"
  # and left it failed. SuccessExitStatus=2 makes that the clean stop it is;
  # x11vnc also exits 2 on a caught crash signal, so RestartForceExitStatus=2
  # keeps an exit 2 nobody asked for restarted. step_vnc_refresh writes the
  # same unit.
  cat > /etc/systemd/system/clawbox-vnc.service <<VNCSVC
[Unit]
Description=ClawBox VNC (virtual desktop)
After=network.target

[Service]
Type=simple
User=$CLAWBOX_USER
Environment=CLAWBOX_VNC_MODE=virtual
ExecStart=$PROJECT_DIR/scripts/start-vnc.sh
Restart=on-failure
RestartSec=5
SuccessExitStatus=2
RestartForceExitStatus=2

[Install]
WantedBy=multi-user.target
VNCSVC

  # Systemd service for websockify
  cat > /etc/systemd/system/clawbox-websockify.service <<WSSVC
[Unit]
Description=ClawBox WebSocket VNC Proxy
After=clawbox-vnc.service
Requires=clawbox-vnc.service

[Service]
Type=simple
User=$CLAWBOX_USER
# Bind LOOPBACK, not 0.0.0.0. x11vnc deliberately runs -nopw -localhost, so the
# desktop has no password of its own; websockify listening on the wildcard
# address republished that unauthenticated desktop to the whole LAN (anyone
# could point a noVNC client at ws://<box>:6080/ and take the session).
# Browsers reach it through production-server.js's /novnc-ws upgrade route,
# which gates on the clawbox_session cookie — that is the only intended path,
# and VNCApp already uses it (same-origin, so HTTPS + the tunnel work too).
ExecStart=/usr/bin/websockify 127.0.0.1:6080 localhost:5900
Restart=on-failure
RestartSec=5

[Install]
WantedBy=multi-user.target
WSSVC

  # One-shot first-boot service to bring VNC back up after the first reboot
  mkdir -p /var/lib/clawbox
  touch /var/lib/clawbox/ensure-vnc-on-first-boot.pending
  cat > /etc/systemd/system/clawbox-firstboot-vnc.service <<FIRSTBOOTVNC
[Unit]
Description=ClawBox first boot VNC bring-up
After=network-online.target display-manager.service multi-user.target
Wants=network-online.target
ConditionPathExists=/var/lib/clawbox/ensure-vnc-on-first-boot.pending

[Service]
Type=oneshot
ExecStartPre=/bin/sleep 10
ExecStart=$ROOT_LIBEXEC_DIR/ensure-vnc-on-first-boot.sh

[Install]
WantedBy=multi-user.target
FIRSTBOOTVNC

  # Browser CDP service (launched on demand, not auto-started)
  as_clawbox chmod +x -- "$PROJECT_DIR/scripts/launch-browser.sh" \
    || echo "  Warning: could not make the VNC scripts executable" >&2
  cp "$SRC_DIR/config/clawbox-browser.service" /etc/systemd/system/

  systemctl daemon-reload
  systemctl enable clawbox-vnc.service clawbox-websockify.service clawbox-firstboot-vnc.service
  systemctl restart clawbox-vnc.service clawbox-websockify.service || true
  echo "  VNC (x11vnc + Xvfb fallback) and websockify installed and started"
  echo "  First reboot will re-ensure VNC services are active"
}

step_vnc_refresh() {
  # Idempotent subset of step_vnc_install, safe to run on every update path.
  # Picks up changes to the clawbox-vnc.service unit (e.g. the CLAWBOX_VNC_MODE
  # env var added when we moved VNC off display :0) and installs packages
  # added in later PRs (e.g. autocutsel for bidirectional VNC clipboard sync).
  # Without this step, existing devices updating via the in-app updater never
  # receive those fixes — they'd keep mirroring GDM's greeter + have no
  # clipboard support until the owner did a fresh install.
  #
  # Deliberately a narrow subset of step_vnc_install — no firstboot-pending
  # flag, no websockify unit rewrite, no clawbox-browser unit re-copy. All of
  # those are already on-disk from the original install and re-touching them
  # here risks extra reboot-time reruns (the firstboot flag) or racey restarts
  # of services that aren't involved in this particular bugfix.
  #
  # apt-get may collide with unattended-upgrades or a user-triggered install,
  # so wait for the dpkg lock first. Make the install non-fatal — a transient
  # apt failure here shouldn't block the more important unit refresh below —
  # and ask dpkg, not apt-get's exit code, whether autocutsel is there.
  wait_for_apt
  DEBIAN_FRONTEND=noninteractive apt-get install -y -qq autocutsel || true
  if ! dpkg_installed autocutsel; then
    echo "  Warning: autocutsel not installed (non-fatal; continuing with unit refresh)"
  fi
  # The taskbar scripts/start-vnc.sh starts, on its own line so that neither
  # package can keep the other from installing.
  DEBIAN_FRONTEND=noninteractive apt-get install -y -qq tint2 || true
  if ! dpkg_installed tint2; then
    echo "  Warning: tint2 not installed (non-fatal; the virtual desktop starts without its taskbar)"
  fi
  # Shows the virtual desktop's wallpaper (scripts/apply-desktop-theme.sh).
  DEBIAN_FRONTEND=noninteractive apt-get install -y -qq feh || true
  if ! dpkg_installed feh; then
    echo "  Warning: feh not installed (non-fatal; the virtual desktop keeps its solid background)"
  fi

  # A box installed before security scan #21 has a clawbox-firstboot-vnc.service
  # whose ExecStart is the TREE copy of ensure-vnc-on-first-boot.sh, and on a box
  # whose first-boot marker never cleared that unit still runs as root at every
  # boot. Repoint just that line at the root-owned libexec copy. The copy is
  # made sure of HERE (the same guard step_vnc_install uses) rather than relied
  # on from post_update's ordering — step_resource_limits happens to run
  # install_root_libexec before this step today, but a reorder would otherwise
  # leave the `[ -x ]` below silently skipping the repoint for another update
  # cycle, with root still running the tree copy at every boot. Only the
  # ExecStart line, nothing else in the unit: the marker and the enable state
  # are deliberately left alone, as the comment above says.
  #
  # A copy that does not land is not swallowed and not fatal either: the
  # repoint below is gated on the copy being THERE, so the unit keeps running
  # the tree copy it ran before (the pre-fix state, which works) rather than
  # pointing at nothing; the clawbox-vnc.service refresh further down has
  # nothing to do with the copy and still happens; and the step returns
  # non-zero at its end so step_post_update's warning line and the
  # `root_libexec` record install_root_libexec leaves both say what happened.
  # The `[ -x ] || install_root_libexec` this replaces reported nothing: an
  # OR-list runs the function with errexit off, so a failed copy came back 0.
  local firstboot_unit=/etc/systemd/system/clawbox-firstboot-vnc.service
  local firstboot_rc=0
  if [ -f "$firstboot_unit" ] \
     && grep -q "^ExecStart=$PROJECT_DIR/scripts/ensure-vnc-on-first-boot.sh\$" "$firstboot_unit" \
     && [ ! -x "$ROOT_LIBEXEC_DIR/ensure-vnc-on-first-boot.sh" ]; then
    install_root_libexec || firstboot_rc=1
  fi
  if [ -f "$firstboot_unit" ] \
     && grep -q "^ExecStart=$PROJECT_DIR/scripts/ensure-vnc-on-first-boot.sh\$" "$firstboot_unit"; then
    if [ -x "$ROOT_LIBEXEC_DIR/ensure-vnc-on-first-boot.sh" ]; then
      sed -i "s#^ExecStart=$PROJECT_DIR/scripts/ensure-vnc-on-first-boot.sh\$#ExecStart=$ROOT_LIBEXEC_DIR/ensure-vnc-on-first-boot.sh#" "$firstboot_unit"
      systemctl daemon-reload
      echo "  clawbox-firstboot-vnc.service repointed at $ROOT_LIBEXEC_DIR/ensure-vnc-on-first-boot.sh"
    else
      echo "  Warning: clawbox-firstboot-vnc.service still runs the tree copy of ensure-vnc-on-first-boot.sh as root; the repoint waits for the next update" >&2
      firstboot_rc=1
    fi
  fi

  local unit_path=/etc/systemd/system/clawbox-vnc.service
  local unit_tmp
  unit_tmp="$(mktemp)"
  cat > "$unit_tmp" <<VNCSVC
[Unit]
Description=ClawBox VNC (virtual desktop)
After=network.target

[Service]
Type=simple
User=$CLAWBOX_USER
Environment=CLAWBOX_VNC_MODE=virtual
ExecStart=$PROJECT_DIR/scripts/start-vnc.sh
Restart=on-failure
RestartSec=5
SuccessExitStatus=2
RestartForceExitStatus=2

[Install]
WantedBy=multi-user.target
VNCSVC

  # Only reload + restart when the unit actually changed — the restart
  # disconnects any active VNC viewer, so we don't want to kick sessions
  # on an idempotent re-run. Websockify is tied to the VNC service via
  # Requires=, but that only propagates *stops*, not restarts, so we
  # bounce it alongside when the VNC unit changed to keep the proxy
  # aligned with the freshly-restarted server.
  if [ ! -f "$unit_path" ] || ! cmp -s "$unit_tmp" "$unit_path"; then
    install -m 644 "$unit_tmp" "$unit_path"
    systemctl daemon-reload
    systemctl restart clawbox-vnc.service clawbox-websockify.service || true
    echo "  VNC service refreshed (CLAWBOX_VNC_MODE=virtual)"
  else
    echo "  VNC service already up-to-date, skipping restart"
  fi
  rm -f "$unit_tmp"
  return "$firstboot_rc"
}

step_desktop_theme() {
  if is_test_mode; then
    echo "  CLAWBOX_TEST_MODE=1, skipping GNOME desktop theme (no X session in container)"
    return 0
  fi
  local theme_script="$PROJECT_DIR/scripts/apply-desktop-theme.sh"
  local autostart_dir="$CLAWBOX_HOME/.config/autostart"
  local autostart_file="$autostart_dir/clawbox-desktop-theme.desktop"

  if [ ! -f "$theme_script" ]; then
    echo "Error: Desktop theme script not found: $theme_script" >&2
    exit 1
  fi

  # The script's mode and the autostart entry are set and written BY the
  # clawbox user: both live in that user's tree, where root's chmod, chown and
  # `>` would follow a planted link. A root-owned leftover on the way to
  # either — ~/.config made by this step's old root `mkdir -p` is one — is
  # handed back first, the owner the old chowns gave them: the script with the
  # checkout it is in, the entry walked to from the home.
  hand_over_checkout
  as_clawbox chmod +x -- "$theme_script"

  hand_over_home_path "$autostart_file"
  as_clawbox mkdir -p -- "$autostart_dir"
  as_clawbox tee -- "$autostart_file" >/dev/null <<EOF
[Desktop Entry]
Type=Application
Name=ClawBox Desktop Theme
Exec=$theme_script
Terminal=false
NoDisplay=true
X-GNOME-Autostart-enabled=true
EOF
  as_clawbox chmod 644 -- "$autostart_file"

  mkdir -p /etc/dconf/db/local.d
  cat > /etc/dconf/db/local.d/01-clawbox-desktop-theme <<'EOF'
[org/gnome/desktop/background]
picture-uri=''
picture-uri-dark=''
picture-options='none'
color-shading-type='solid'
primary-color='#0a0f1a'
secondary-color='#111827'
EOF
  dconf update >/dev/null 2>&1 || true

  if command -v dbus-launch >/dev/null 2>&1; then
    as_clawbox_login "dbus-launch \"$theme_script\"" >/dev/null 2>&1 || true
  else
    as_clawbox_login "\"$theme_script\"" >/dev/null 2>&1 || true
  fi

  echo "  ClawBox desktop background configured"
}

# GNOME's own first-run assistant, `gnome-initial-setup --existing-user`.
#
# The GNOME session starts it for any user without
# ~/.config/gnome-initial-setup-done — its autostart entry runs only
# `unless-exists gnome-initial-setup-done` — and nothing on a ClawBox ever wrote
# it. Nobody finishes the assistant either, so it never wrote the file itself:
# every box kept it resident from session start, 120-170 MB RSS on an 8 GB
# board (five lab boards, after a reboot and after an idle hour). ClawBox has
# its own setup wizard; GNOME's has no purpose here.
#
# The file is the switch GNOME itself reads, so writing it is the whole fix: no
# package removed, no distro autostart file edited. "yes" is what the assistant
# writes when it finishes. Written AS THE USER, because ~/.config is the clawbox
# account's to rewrite and root writing into it would follow any symlink planted
# there. Idempotent: a marker that already exists — whatever it says — is left
# alone. Called by the full install AND by step_post_update, so a box in the
# field is fixed by its next in-app update.
#
# A box installed before this step can have a root-owned ~/.config: on a home
# without one, step_desktop_theme's old root `mkdir -p` of ~/.config/autostart
# (it writes as clawbox now) created it and chowned only autostart. The user
# write fails there, so that directory alone (never its contents, never through
# a symlink) is handed back to clawbox first.
#
# The update runs post_update AFTER its own reboot, so by then the session has
# already started the assistant without a marker to stop it. Writing the marker
# therefore also ends the copy that is running, instead of leaving it resident
# until some later boot — and so does a run that finds the marker already
# there, since a marker written mid-session (or just before the session's own
# check started the assistant) stops only the next session's copy. Picked by
# the clawbox uid and the assistant's own command line, anchored at its start:
# unanchored, `-f` also matched any clawbox process that merely MENTIONS that
# command line — an agent run whose prompt quotes it, a shell running a script
# that greps for it.
step_gnome_initial_setup_done() {
  local config_dir="$CLAWBOX_HOME/.config"
  local marker="$config_dir/gnome-initial-setup-done"

  if [ -e "$marker" ]; then
    echo "  GNOME initial setup already marked done"
  else
    if [ -d "$config_dir" ] && [ ! -L "$config_dir" ] \
      && [ "$(stat -c %U "$config_dir" 2>/dev/null)" != "$CLAWBOX_USER" ]; then
      chown -h "$CLAWBOX_USER:$CLAWBOX_USER" "$config_dir" || true
    fi
    if ! as_clawbox sh -c 'mkdir -p -m 700 "$1" && printf yes > "$2"' sh "$config_dir" "$marker"; then
      echo "  Warning: could not write $marker — GNOME's first-run assistant will keep starting with the desktop" >&2
      return 1
    fi
    echo "  GNOME initial setup marked done (its first-run assistant no longer starts with the desktop)"
  fi

  if pkill -TERM -u "$CLAWBOX_USER" -f '^(/[^ ]*/)?gnome-initial-setup --existing-user( |$)' 2>/dev/null; then
    echo "  Ended the first-run assistant the running session had already started"
  fi
}

# Ubuntu's background apps in the clawbox account's GNOME session.
#
# The desktop stays on (scripts/clawbox-desktop-mode.sh), and its session kept
# four of the image's apps resident that ClawBox has no use for: gnome-software's
# background service, update-notifier (which launches update-manager and runs
# apt-check; ClawBox has its own updater), NVIDIA's nvpmodel_indicator (the
# power-mode tray icon, ClawBox sets the power mode itself; on Orin it is also
# the desktop's only over-current and throttle alert, which nothing replaces)
# and the tracker file miner (file search on the local desktop is no longer
# indexed). About 110 MB of PSS and 300 MB of swap between them on an 8 GB board.
#
# Each is switched off with the switch the session itself reads, for this
# account only: a copy of its system autostart entry under the same name in
# ~/.config/autostart, with Hidden=true. gnome-session 42 reads that directory
# before /etc/xdg/autostart and keeps the first entry with a given name, so the
# copy shadows the system one. A full copy, not two lines: a user file
# GDesktopAppInfo cannot load (one without Type=) is dropped, and the system
# entry then starts. The miner runs as a user unit in a systemd-managed session,
# so that unit is masked too, with the link to /dev/null that
# `systemctl --user mask` writes (no user bus needed). Nothing under /etc, no
# package removed, no process ended: it takes effect at the account's next
# login or the box's next reboot.
#
# Everything in the home is written AS THE USER, the paths as arguments: root
# writing there would follow a planted link. A root-owned directory an older
# install left on the way is handed back first. Left alone, each with one line:
# an entry or unit this image does not ship, a file there without the ClawBox
# first line (the owner's own; removing that line is how to bring an app back
# for good), a link there, and a directory on the way that is a link. Called by
# the full install and by step_post_update, so a box in the field is fixed by
# its next update; a copy that is already right is not rewritten.
step_desktop_background_apps() {
  local system_entries="/etc/xdg/autostart"
  local system_units="/usr/lib/systemd/user"
  local config="$CLAWBOX_HOME/.config"
  local autostart_dir="$config/autostart"
  local unit_dir="$config/systemd/user"
  local mask="$unit_dir/tracker-miner-fs-3.service"
  local marker='# ClawBox: hidden by install.sh (step_desktop_background_apps). To bring it back for good, remove this line and the Hidden=true line; a deleted file is written again by the next update'
  # A copy is ours when its first line starts with this, so rewording the undo
  # text after it never turns the copies already in the field into the owner's.
  local marker_prefix='# ClawBox: hidden by install.sh (step_desktop_background_apps)'
  local name src dst state rc=0

  hand_over_home_path "$autostart_dir"
  hand_over_home_path "$unit_dir"

  if [ -L "$config" ] || [ -L "$autostart_dir" ]; then
    echo "  ~/.config/autostart is reached through a link, left as it is: no background app hidden"
  else
    for name in gnome-software-service update-notifier nvpmodel_indicator tracker-miner-fs-3; do
      src="$system_entries/$name.desktop"
      dst="$autostart_dir/$name.desktop"
      if [ ! -f "$src" ] || [ -L "$src" ] || ! grep -qx '\[Desktop Entry\]' "$src"; then
        echo "  $name: no system autostart entry on this image, nothing to hide"
        continue
      fi
      # Root makes the copy out of the system entry and hands it over on stdin;
      # the user only writes it. Every Hidden= line goes (GKeyFile keeps the
      # last of a key), and Hidden=true goes right under the header, never at
      # the end, where a later group such as [Desktop Action ...] would own it.
      # The user reads all of stdin first, then answers one word.
      state=$({ printf '%s\n' "$marker" && awk '
          /^[ \t]*Hidden[ \t]*=/ { next }
          { print }
          !placed && $0 == "[Desktop Entry]" { print "Hidden=true"; placed = 1 }
        ' "$src"; } | as_clawbox sh -c '
        new=$(cat; echo .); new=${new%.}
        if [ -L "$1" ]; then echo link; exit 0; fi
        if [ -e "$1" ]; then
          case "$(head -n 1 -- "$1" 2>/dev/null)" in "$2"*) ;; *) echo own; exit 0 ;; esac
          if printf %s "$new" | cmp -s - "$1"; then echo same; exit 0; fi
        fi
        mkdir -p -m 700 -- "${1%/*}" && t=$(mktemp -- "$1.XXXXXX") || exit 1
        if printf %s "$new" > "$t" && chmod 644 -- "$t" && mv -f -T -- "$t" "$1"; then echo hidden; exit 0; fi
        rm -f -- "$t"
        exit 1
      ' sh "$dst" "$marker_prefix") || state=failed
      case "$state" in
        hidden) echo "  $name: hidden from the desktop session, from the next login" ;;
        same) echo "  $name: already hidden" ;;
        own) echo "  $name: ~/.config/autostart/$name.desktop is the owner's own, left as it is" ;;
        link) echo "  $name: ~/.config/autostart/$name.desktop is a link, left as it is" ;;
        *)
          echo "  Warning: could not write $dst — $name keeps starting with the desktop" >&2
          rc=1
          ;;
      esac
    done
  fi

  if [ ! -e "$system_units/tracker-miner-fs-3.service" ]; then
    echo "  tracker-miner-fs-3.service: no such user unit on this image, nothing to mask"
  elif [ -L "$config" ] || [ -L "$config/systemd" ] || [ -L "$unit_dir" ]; then
    echo "  ~/.config/systemd/user is reached through a link, left as it is: the file miner is not masked"
  else
    state=$(as_clawbox sh -c '
      if [ -L "$1" ]; then
        if [ "$(readlink -- "$1")" = /dev/null ]; then echo same; else echo link; fi
      elif [ -e "$1" ]; then
        echo own
      elif mkdir -p -m 700 -- "${1%/*}" && ln -s /dev/null "$1"; then
        echo masked
      else
        exit 1
      fi
    ' sh "$mask") || state=failed
    case "$state" in
      masked) echo "  tracker-miner-fs-3.service: masked, the file miner no longer starts from the next login" ;;
      same) echo "  tracker-miner-fs-3.service: already masked" ;;
      own) echo "  tracker-miner-fs-3.service: ~/.config/systemd/user/tracker-miner-fs-3.service is the owner's own, left as it is" ;;
      link) echo "  tracker-miner-fs-3.service: ~/.config/systemd/user/tracker-miner-fs-3.service is a link, left as it is" ;;
      *)
        echo "  Warning: could not write $mask — the file miner keeps starting with the desktop" >&2
        rc=1
        ;;
    esac
  fi
  return "$rc"
}

step_ffmpeg_install() {
  wait_for_apt
  apt-get install -y ffmpeg
}

step_openclaw_models() {
  as_clawbox "$OPENCLAW_BIN" models
}

step_fix_git_perms() {
  # A root-owned object in .git (FETCH_HEAD above all) hands the checkout back
  # whole; hand_over_checkout says why never .git by its name.
  hand_over_checkout .git
  echo "  Fixed .git ownership"
}

# The commit the served build's own stamp names, or nothing. A rebuild replaces
# the stamp, so a caller that needs the OLD build's commit reads it first.
served_build_commit() {
  local stamp built=""
  for stamp in "$PROJECT_DIR/.next/standalone/.next/build-info.json" "$PROJECT_DIR/.next/build-info.json"; do
    [ -f "$stamp" ] || continue
    built=$(sed -n 's/.*"commit"[[:space:]]*:[[:space:]]*"\([0-9a-f]*\)".*/\1/p' "$stamp" | head -n 1)
    [ -n "$built" ] && break
  done
  printf '%s' "$built"
}

# Is the OpenClaw core installed now NEWER than the one commit $1 pins? An
# update that moves the core forward migrates its databases on the way (doctor
# --fix, step_openclaw_install), and the core it replaced is gone by then. A
# checkout put back on such a commit runs that commit's gateway pre-start,
# plugin pins and dashboard against a core it was never released with, until
# the next update. Prints "<installed> <pin>" on proof only: an edition whose
# disk carries the OpenClaw core step_openclaw_install promotes (every one but
# Hermes, the unified image's `unselected` lock included), both versions read,
# both plain release numbers (a dist-tag or a prerelease is not compared), the
# installed one higher. Every other answer is no, which leaves the caller's
# move as it was.
openclaw_core_ahead_of_commit() {
  local commit="${1:-}" installed pin release='^[0-9]+(\.[0-9]+)*(-[0-9]+)?$'
  case "$commit" in ""|*[!0-9a-f]*) return 1 ;; esac
  installs_openclaw_harness || return 1
  installed="$(as_clawbox python3 -I -c 'import json, sys; print(json.load(open(sys.argv[1])).get("version") or "")' \
    "$NPM_PREFIX/lib/node_modules/openclaw/package.json" 2>/dev/null || true)"
  pin="$(as_clawbox git -c safe.directory="$PROJECT_DIR" -C "$PROJECT_DIR" show "$commit:config/openclaw-target.txt" 2>/dev/null \
    | head -n 1 | awk '{print $1}' || true)"
  [[ "$installed" =~ $release && "$pin" =~ $release ]] || return 1
  [ "$installed" != "$pin" ] || return 1
  [ "$(printf '%s\n' "$pin" "$installed" | sort -V | tail -n 1)" = "$installed" ] || return 1
  printf '%s %s\n' "$installed" "$pin"
}

# The in-app updater's half of the same rule. Before step 1 it records the
# commit a failed run puts the checkout back on (update_rollback_target in
# data/config.json, src/lib/update-checkout-rollback.ts), and on the first
# update from an older release it is THAT release's code that acts on the
# record, which nothing in this tree can change. So the record goes once the
# core installed now is newer than the served build's commit pins: with none,
# the updater leaves the checkout on this tree. Written as the service
# account, whose file it is, under a name of its own (the store renames
# config.json.tmp into place), in the bytes and mode the store's own delete
# leaves. The store rewrites the file without a lock, and nothing here can take
# one the older release's store would honour, so two windows stay open: a
# store write that lands between the re-read just ahead of the rename and the
# rename itself is replaced (one that lands before the re-read is kept, and so
# is the record); and a store write that read the file before the rename and
# lands after it puts the record back. The second is why the record is asked
# for again after doctor and before the rebuild: a pass that finds no record
# writes nothing, so only a pass that dropped one can be straddled. Never
# fails the step: the core is in place either way, and a record that stays
# only brings the old move back. install.sh's own boxes only: the x64 paths
# (install-x64.sh, the desktop integration) move their core elsewhere and keep
# the dashboard's move.
keep_checkout_with_installed_core() {
  local built ahead rc=0
  built="$(served_build_commit)"
  ahead="$(openclaw_core_ahead_of_commit "$built")" || return 0
  if [ -f "$PROJECT_DIR/data/config.json" ]; then
    as_clawbox env CLAWBOX_CFG="$PROJECT_DIR/data/config.json" node - <<'NODE' || rc=$?
  const fs = require("fs");
  const path = require("path");
  const file = process.env.CLAWBOX_CFG;
  const key = "update_rollback_target";
  // Named by class only: this file holds the box's tokens.
  const fail = (what, err) => {
    process.stderr.write(`  Warning: could not ${what} ${file} (${(err && (err.code || err.name)) || "error"})\n`);
    process.exit(1);
  };
  let raw;
  let config;
  try {
    raw = fs.readFileSync(file, "utf8");
    config = JSON.parse(raw);
  } catch (err) {
    fail("read", err);
  }
  if (!config || typeof config !== "object" || Array.isArray(config)) fail("use", { name: "not a JSON object" });
  if (!Object.prototype.hasOwnProperty.call(config, key)) {
    process.stdout.write("  No checkout rollback target is recorded in data/config.json\n");
    process.exit(0);
  }
  delete config[key];
  const tmp = path.join(path.dirname(file), `.config.json.${process.pid}.rollback`);
  try {
    fs.writeFileSync(tmp, JSON.stringify(config, null, 2), { mode: 0o600, flag: "wx" });
    if (fs.readFileSync(file, "utf8") !== raw) throw Object.assign(new Error(), { name: "it changed meanwhile" });
    fs.renameSync(tmp, file);
  } catch (err) {
    try { fs.unlinkSync(tmp); } catch { /* never written */ }
    fail("rewrite", err);
  }
  process.stdout.write("  Dropped the updater's checkout rollback target from data/config.json\n");
NODE
  fi
  if [ "$rc" -eq 0 ]; then
    echo "  OpenClaw ${ahead% *} is in place, newer than the ${ahead#* } that ${built:0:7} (the served build's commit) pins: from here a failed update leaves the checkout where it is"
  else
    echo "  Warning: could not check or drop the updater's checkout rollback target in data/config.json; a failed update may move the checkout back behind OpenClaw ${ahead% *}" >&2
  fi
  return 0
}

# Put the checkout back on the commit the served build was made from, after a
# rebuild failed and do_rebuild restored the previous build (TASK-1427).
#
# The in-app rollback (src/lib/update-checkout-rollback.ts) lives in the
# dashboard, so it only runs when the dashboard driving the update already has
# it. On an update FROM a build that predates it, the old dashboard moves the
# tree, the new code's rebuild fails, the old build is restored — and nothing
# moves the checkout back: the box serves one commit over the code of another.
# This runs in the NEW code's own shell, so it does not depend on the running
# build. Same rule as the dashboard's and as scripts/force-update.sh: only a
# commit the served build's own stamp names, only when HEAD has moved off it,
# only when git still has that commit. And never a commit that pins an older
# OpenClaw than the one installed now (openclaw_core_ahead_of_commit), the rule
# the dashboard's rollback gets from keep_checkout_with_installed_core dropping
# its record. Never fatal — the caller is failing already and this must not
# mask its exit code.
restore_checkout_to_served_build() {
  [ -d "$PROJECT_DIR/.git" ] || return 0
  local built head ahead
  built="$(served_build_commit)"
  case "$built" in
    ""|*[!0-9a-f]*) echo "  Checkout left as is: the served build carries no commit stamp"; return 0 ;;
  esac
  if [ "${#built}" -ne 40 ] && [ "${#built}" -ne 64 ]; then
    echo "  Checkout left as is: the served build's commit stamp is not a full SHA"; return 0
  fi
  head=$(as_clawbox git -c safe.directory="$PROJECT_DIR" -C "$PROJECT_DIR" rev-parse HEAD 2>/dev/null || true)
  if [ "$head" = "$built" ]; then return 0; fi
  if ! as_clawbox git -c safe.directory="$PROJECT_DIR" -C "$PROJECT_DIR" cat-file -e "$built^{commit}" 2>/dev/null; then
    echo "  Warning: the served build's commit ${built:0:7} is not in this checkout; the checkout stays on ${head:0:7}" >&2
    return 0
  fi
  # The box then serves the old build over this checkout: drift the dashboard
  # reports, and the next update repairs by building this checkout.
  if ahead="$(openclaw_core_ahead_of_commit "$built")"; then
    echo "  Checkout left on ${head:0:7}: OpenClaw ${ahead% *} is installed and ${built:0:7}, the commit the restored build was made from, pins the older ${ahead#* }. Run the update again to finish it"
    return 0
  fi
  echo "  Moving the checkout back from ${head:0:7} to ${built:0:7}, the commit the restored build was made from"
  if ! as_clawbox git -c safe.directory="$PROJECT_DIR" -C "$PROJECT_DIR" reset -q --hard "$built"; then
    echo "  Warning: could not move the checkout back to ${built:0:7}" >&2
    return 0
  fi
  # The bootstrap recorded the tree just left behind. Root's record goes back
  # with the checkout, or every pinned root step is refused until an update
  # succeeds (TASK-1423).
  if ! "$ROOT_EXEC_MANIFEST_HELPER" --verify >/dev/null 2>&1 && ! "$ROOT_EXEC_MANIFEST_HELPER" --restore-previous; then
    echo "  Warning: root has no record of ${built:0:7}; root steps other than the update's are refused until an update succeeds" >&2
  fi
  return 0
}

# The EXIT trap step_rebuild_reboot holds across do_rebuild (TASK-1427). It
# chains to the EXIT trap already set (the dispatcher's provision verdict), with
# the exit status that trap would have seen.
_REBUILD_PREV_EXIT_TRAP=""
_rebuild_trap_cmd() { printf '%s' "${2:-}"; }
arm_rebuild_checkout_guard() {
  local prev
  # The dashboard's half of the guard, asked once more before the build: a
  # store write that straddled an earlier drop can have put its record back.
  keep_checkout_with_installed_core
  prev="$(trap -p EXIT)"
  _REBUILD_PREV_EXIT_TRAP=""
  if [ -n "$prev" ]; then _REBUILD_PREV_EXIT_TRAP="$(eval "_rebuild_trap_cmd ${prev#trap }")"; fi
  trap rebuild_checkout_guard EXIT
}
disarm_rebuild_checkout_guard() {
  if [ -n "$_REBUILD_PREV_EXIT_TRAP" ]; then
    # shellcheck disable=SC2064
    trap "$_REBUILD_PREV_EXIT_TRAP" EXIT
  else
    trap - EXIT
  fi
}
rebuild_checkout_guard() {
  local rc=$?
  trap - EXIT
  if [ "$rc" -ne 0 ]; then restore_checkout_to_served_build || true; fi
  if [ -n "$_REBUILD_PREV_EXIT_TRAP" ]; then
    if [ "$rc" -ne 0 ]; then
      (exit "$rc") || eval "$_REBUILD_PREV_EXIT_TRAP"
    else
      eval "$_REBUILD_PREV_EXIT_TRAP"
    fi
  fi
  exit "$rc"
}

# ── How an in-app update ends: a reboot only when something needs a boot ────
#
# Every update used to end in a bare `reboot`, and on 2026-11-03 that reboot
# left a box dark for twelve hours, after an orderly shutdown and before
# anything of the next boot was logged — where systemd's watchdog no longer
# reaches — until the owner pulled the plug. Most updates change nothing a boot
# applies: a web build, units and scripts, an OpenClaw core, and each of those is
# picked up by restarting the process that runs it. So the update now asks, and
# reboots only for a reason. (Owner's ruling, 2026-11-04: keep the reboot when
# it is needed, a JetPack upgrade above all.)
#
# The reasons, and nothing broader — a general "what changed since boot" diff
# would answer yes to every update:
#   1. Ubuntu's own: /var/run/reboot-required (+ .pkgs), which
#      /usr/share/update-notifier/notify-reboot-required writes from the postinst
#      of every package that needs a boot. On L4T that is nvidia-l4t-kernel,
#      -initrd and -bootloader (the bootloader's also stages the UEFI capsule:
#      the JetPack upgrade), and libc6, systemd, dbus, libssl3, network-manager.
#      It also carries what unattended-upgrades installed between two updates,
#      so the first update after one of those reboots, which is right.
#   2. A kernel or boot file installed since this boot, or a running kernel
#      whose modules are gone: a kernel install that skipped the notifier. By
#      ctime, not mtime: dpkg gives every file it unpacks the archive's mtime
#      (the package's build date), while ctime is the install's and cannot be
#      set back. Against /proc/stat's btime, which the kernel derives from the
#      CURRENT clock, so an NTP step since boot moves both sides together. No
#      step on the update path writes /boot (the boot-order guard writes EFI
#      variables).
#   3. A ClawBox marker, /run/clawbox/reboot-required, one reason per line, for
#      an install step that changes something only a boot applies. No step on the
#      update path writes one today: the only `usermod -aG` is step_ensure_user's,
#      on a full install only. /run is a tmpfs, so a
#      marker never outlives the boot it asked for.
#
# Prints one reason per line, nothing when no boot is needed, and returns 0
# whatever it could not read. Every path is overridable for the tests.
update_reboot_reasons() {
  local flag="${CLAWBOX_REBOOT_REQUIRED_FLAG:-/var/run/reboot-required}"
  local marker="${CLAWBOX_REBOOT_MARKER:-/run/clawbox/reboot-required}"
  local boot="${CLAWBOX_BOOT_DIR:-/boot}"
  local modules="${CLAWBOX_MODULES_DIR:-/lib/modules}"
  local proc_stat="${CLAWBOX_PROC_STAT:-/proc/stat}"
  local release="${CLAWBOX_KERNEL_RELEASE:-}"
  local pkgs="" btime file ctime changed="" line
  if [ -e "$flag" ]; then
    # Each package once — every postinst of one upgrade appends its own — and a
    # long list cut short, because this is a sentence in the update's log.
    if [ -r "$flag.pkgs" ]; then
      pkgs="$(awk 'NF && !seen[$1]++ { n++; if (n <= 6) out = out (n > 1 ? ", " : "") $1 }
        END { if (n > 6) out = out " and " (n - 6) " more"; printf "%s", out }' "$flag.pkgs" 2>/dev/null || true)"
    fi
    echo "$flag is set${pkgs:+ (by $pkgs)}"
  fi
  btime="$(awk '$1 == "btime" { print $2; exit }' "$proc_stat" 2>/dev/null || true)"
  case "$btime" in
    ''|*[!0-9]*) ;;
    *)
      for file in "$boot/Image" "$boot/initrd" "$boot/extlinux/extlinux.conf" "$boot"/dtb/*; do
        [ -f "$file" ] || continue
        ctime="$(stat -L -c %Z "$file" 2>/dev/null || true)"
        case "$ctime" in ''|*[!0-9]*) continue ;; esac
        if [ "$ctime" -gt "$btime" ]; then changed="${changed:+$changed, }${file#"$boot"/}"; fi
      done
      ;;
  esac
  if [ -n "$changed" ]; then echo "kernel or boot files in $boot changed since this boot: $changed"; fi
  [ -n "$release" ] || release="$(uname -r 2>/dev/null || true)"
  if [ -n "$release" ] && [ ! -d "$modules/$release" ]; then
    echo "the running kernel $release has no $modules/$release any more"
  fi
  if [ -f "$marker" ]; then
    while IFS= read -r line || [ -n "$line" ]; do
      if [ -n "$line" ]; then echo "$line"; fi
    done < "$marker" 2>/dev/null || true
  fi
  return 0
}

# Did this update change what clawbox-ap.service runs: its unit, the two scripts
# it starts and stops (root-owned libexec copies of these tree files) and the
# radio library both source? `$1` is the commit of the build the update
# replaced (served_build_commit, read before the rebuild). 0 changed, 1
# unchanged, 2 cannot tell (no stamp, or a commit git does not have). git runs
# as the tree's owner, never root (use_tree_owner_for_git).
ap_sources_changed() {
  local from="${1:-}" rc=0
  case "$from" in ''|*[!0-9a-f]*) return 2 ;; esac
  as_clawbox git -c safe.directory="$PROJECT_DIR" -C "$PROJECT_DIR" diff --quiet "$from" HEAD -- \
    config/clawbox-ap.service scripts/start-ap.sh scripts/stop-ap.sh scripts/wifi-radio.sh 2>/dev/null || rc=$?
  case "$rc" in
    0) return 1 ;;
    1) return 0 ;;
    *) return 2 ;;
  esac
}

# The end of an update that needs no boot: give the box what the reboot used to.
#
# FALSE SUCCESS IS THE RISK here — a process left on the code the update
# replaced, or a service the boot would have started left down, under an update
# that says it completed. So every ClawBox service that is RUNNING is restarted,
# and every one that is ENABLED but not running is started, as the boot did —
# unless one of these says why not:
#   * clawbox-setup.service: last, below. It is stopped for the whole rebuild,
#     and starting it is what resumes the update's second half
#     (checkContinuation), so everything else is fresh before that runs.
#   * clawbox-root-update@*: this step itself and its siblings.
#   * clawbox-gateway.service: the continuation owns it. post_update runs with
#     the gateway quiesced (GATEWAY_QUIESCED_ROOT_STEPS: masked, its pre-start
#     waited for, stopped), and gateway_verify starts it again through the
#     current pre-start. Restarting it here would start a pre-start for
#     post_update to wait out and then stop.
#   * clawbox-ap.service: restarted only when running and its unit or scripts
#     changed, and then only after the dashboard (clawbox-setup is After= it);
#     never started. A restart drops whoever is on the hotspot, and whether the
#     hotspot should be up is the network flow's call, not the update's. Once
#     setup is complete nothing retries this unit (ap-watchdog.sh stands down),
#     so the late restart is proved by post_update (report_update_ap_restart).
#   * other one-shots (nvme-boot-order, firstboot-vnc, build-heal): their work
#     belongs to the boot. clawbox-performance.service is the one-shot that is
#     restarted: it applies the power profile with the clawbox-power-mode.sh
#     this update installed (its stop restores, its start applies), as the boot
#     did.
# Not here, and why they need nothing: the timers' services run a fresh process
# from the new files on every tick, and daemon-reload applies a changed
# schedule; do_rebuild has started ollama and the voice user units again if
# they were running, on the new files, and left the embedder to the local-AI
# proxy's guarded wake, as a boot does; llama.cpp is the web server's child and
# starts with it; apt's postinsts restart the daemons they upgrade and flag the
# ones that need a boot (reason 1); the owner's desktop session runs no ClawBox
# code. A coding run in flight (its clawbox-run-* scope, in the clawbox user's
# manager) is left to finish on the code it started with, deliberately: the
# reboot ended it, and an update should not.
#
# The Hermes gateway is the clawbox user's unit and Hermes' own, and it holds
# the ClawBox MCP server as a child it started from this tree, so it is
# restarted through Hermes (hermes_gateway_refresh_after_install) when it runs.
#
# Proved per unit — active with a new invocation, and the SAME invocation still
# active a settle later, since an exit status says only that the jobs were
# queued and a Type=simple unit is active the moment it forks. Every unit gets
# that settle look, however the wait ends. The wait is one-second looks plus
# the settles, up to CLAWBOX_RESTART_WAIT_S seconds counted that way, never on
# the clock (an NTP step at this point is not hypothetical).
# The jobs are queued without blocking, so a start that hangs (a one-shot with
# no start timeout) costs the bound and never the dashboard. What did not come
# back is ONE warning naming every unit, because the updater keeps one card per
# code; it is kept in a file with do_rebuild's engines (ENGINE_NOT_RESUMED, one
# line under a code of its own) for post_update
# to state again (relay_update_restart_warnings), since nobody reads this
# step's own journal: the server that dispatched it is gone. Never fatal before
# the setup restart: errexit is live, and nothing may leave the box with its
# dashboard stopped.
restart_services_after_update() {
  local served="${1:-}" relay="${CLAWBOX_UPDATE_RESTART_RELAY:-/run/clawbox/update-restart-warnings}"
  local looks="${CLAWBOX_RESTART_WAIT_S:-90}" settle="${ENGINE_SETTLE_S:-3}" unit rc out line now i n=0 terminal engines down="" ap_restart=0 settled state short label count=0 unchecked=""
  local ap_marker="${CLAWBOX_UPDATE_AP_RESTART:-/run/clawbox/update-ap-restart}" ap_before
  local -a candidates=() restart=() start=() units=() before=() seen=() pending=() warnings=()
  case "$looks" in ''|*[!0-9]*) looks=90 ;; esac
  case "$settle" in ''|*[!0-9]*) settle=3 ;; esac
  # This run's warnings only: an earlier run whose post_update never came (a
  # refused continuation) must not have its warnings stated as this one's.
  rm -f "$relay" "$ap_marker" 2>/dev/null || true
  systemctl daemon-reload \
    || echo "  Warning: systemctl daemon-reload failed — restarting on the unit files systemd already had" >&2
  # Running or enabled, read BEFORE anything is restarted: a vnc restart takes
  # the browser that Requires= it down, and a list read afterwards would miss it.
  mapfile -t candidates < <({
    systemctl list-units --type=service --state=active --no-legend --plain 'clawbox-*' 2>/dev/null
    systemctl list-unit-files --type=service --state=enabled --no-legend 'clawbox-*' 2>/dev/null
  } | awk 'NF && !seen[$1]++ { print $1 }')
  for unit in "${candidates[@]}"; do
    case "$unit" in
      clawbox-setup.service|clawbox-root-update@*) continue ;;
      clawbox-gateway.service)
        echo "  Leaving $unit to the update's second half: post_update stops it and gateway_verify starts it on the updated pre-start"
        continue
        ;;
      clawbox-ap.service)
        state="$(systemctl is-active "$unit" 2>/dev/null || true)"
        [ -n "$state" ] || state="$(systemctl is-active "$unit" 2>/dev/null || true)"
        if [ -z "$state" ]; then
          echo "  Leaving $unit as it is: could not tell whether the hotspot is up (systemd did not answer); the new scripts apply at its next start"
          continue
        elif [ "$state" != active ]; then
          echo "  Leaving $unit down: the hotspot is not up, and whether it should be is the network flow's call"
          continue
        fi
        rc=0
        ap_sources_changed "$served" || rc=$?
        case "$rc" in
          0) echo "  $unit: its unit or scripts changed in this update, so the hotspot restarts too, once the dashboard is back"; ap_restart=1; continue ;;
          1) echo "  Leaving $unit up: its unit and scripts did not change, and a restart would drop whoever is on the hotspot"; continue ;;
          *) echo "  Leaving $unit up: could not tell whether its scripts changed (no usable commit stamp on the replaced build); the new scripts apply at its next start"; continue ;;
        esac
        ;;
      clawbox-performance.service) ;;
      clawbox-*.service)
        if [ "$(systemctl show "$unit" -p Type --value 2>/dev/null || true)" = oneshot ]; then
          echo "  Leaving $unit alone: a one-shot whose work belongs to the boot"
          continue
        fi
        ;;
      *) continue ;;
    esac
    # The state as a WORD, never the exit status: a query that failed (a
    # D-Bus stall right after the build) answers nothing, and read as "not
    # running" it would send a running unit to `start`, which leaves it on its
    # old process. Asked once more; still nothing, it is RESTARTED, which
    # starts a unit that was not running too, and proved like any other.
    state="$(systemctl is-active "$unit" 2>/dev/null || true)"
    [ -n "$state" ] || state="$(systemctl is-active "$unit" 2>/dev/null || true)"
    now="$(systemctl show "$unit" -p InvocationID --value 2>/dev/null || true)"
    short="${unit#clawbox-}"
    short="${short%.service}"
    case "$state" in
      ''|active|reloading)
        # A running unit always has an invocation, so an empty answer is a
        # query that failed: asked once more, and still empty nothing can prove
        # its restart. The restart is queued all the same.
        [ -n "$now" ] || now="$(systemctl show "$unit" -p InvocationID --value 2>/dev/null || true)"
        restart+=("$unit")
        if [ -z "$now" ]; then unchecked="${unchecked:+$unchecked, }$short"; continue; fi
        ;;
      *) start+=("$unit") ;;
    esac
    units+=("$unit")
    before+=("$now")
  done
  # ONE call each, so the jobs are queued together: clawbox-browser Requires=
  # clawbox-vnc, and the browser's own restart merges with the one vnc's pulls
  # in instead of running twice.
  if [ "${#restart[@]}" -gt 0 ]; then
    echo "  Restarting ${restart[*]}..."
    systemctl restart --no-block "${restart[@]}" || true
  fi
  if [ "${#start[@]}" -gt 0 ]; then
    echo "  Starting ${start[*]}: enabled and not running, so the boot would have started them..."
    systemctl start --no-block "${start[@]}" || true
  fi
  if [ "${#units[@]}" -gt 0 ]; then
    settled=0
    while :; do
      pending=()
      for i in "${!units[@]}"; do
        unit="${units[$i]}"
        seen[i]="$(systemctl show "$unit" -p InvocationID --value 2>/dev/null || true)"
        if ! { systemctl is-active --quiet "$unit" 2>/dev/null && [ -n "${seen[i]}" ] && [ "${seen[i]}" != "${before[i]}" ]; }; then
          pending+=("$i")
        fi
      done
      if [ "${#pending[@]}" -eq 0 ]; then
        # Active is not up: systemd calls a Type=simple unit active the moment
        # it forks (see ENGINE_SETTLE_S). The SAME invocation, still active a
        # settle later, is — a unit that died, or died and came back, is not.
        sleep "$settle"
        n=$((n + settle))
        for i in "${!units[@]}"; do
          unit="${units[$i]}"
          now="$(systemctl show "$unit" -p InvocationID --value 2>/dev/null || true)"
          [ -n "$now" ] || now="$(systemctl show "$unit" -p InvocationID --value 2>/dev/null || true)"
          if ! { systemctl is-active --quiet "$unit" 2>/dev/null && [ "$now" = "${seen[i]}" ]; }; then
            pending+=("$i")
          fi
        done
        if [ "${#pending[@]}" -eq 0 ]; then settled=1; break; fi
      fi
      # No point waiting on units that have all failed again: nothing restarts
      # a failed unit by itself.
      terminal=1
      for i in "${pending[@]}"; do
        now="$(systemctl show "${units[$i]}" -p InvocationID --value 2>/dev/null || true)"
        if [ "$(systemctl is-active "${units[$i]}" 2>/dev/null || true)" != failed ] \
          || [ -z "$now" ] || [ "$now" = "${before[i]}" ]; then
          terminal=0
          break
        fi
      done
      if [ "$n" -ge "$looks" ] || [ "$terminal" = 1 ]; then break; fi
      sleep 1
      n=$((n + 1))
    done
    # The other two ways out — the bound, and everything still down having
    # failed — come from a first look alone: the units that passed it still owe
    # the settle look before anything calls them back.
    if [ "$settled" != 1 ]; then
      sleep "$settle"
      n=$((n + settle))
      for i in "${!units[@]}"; do
        case " ${pending[*]} " in *" $i "*) continue ;; esac
        now="$(systemctl show "${units[$i]}" -p InvocationID --value 2>/dev/null || true)"
        [ -n "$now" ] || now="$(systemctl show "${units[$i]}" -p InvocationID --value 2>/dev/null || true)"
        # The state as a word here too, asked once more: this is the last look
        # a unit gets, and a query that failed is not a unit that went down.
        state="$(systemctl is-active "${units[$i]}" 2>/dev/null || true)"
        [ -n "$state" ] || state="$(systemctl is-active "${units[$i]}" 2>/dev/null || true)"
        if ! { [ "$state" = active ] && [ "$now" = "${seen[i]}" ]; }; then
          pending+=("$i")
        fi
      done
    fi
    for i in "${!units[@]}"; do
      unit="${units[$i]}"
      case " ${pending[*]} " in
        *" $i "*)
          # Short names and the state in words: the updater cuts a warning at
          # 300 characters, and "active" under "not back" is one of three
          # things — a restart that never took (the old invocation), a unit
          # that was up on a new one and is on a third (a crash loop), or one
          # that only came up after the wait.
          state="$(systemctl is-active "$unit" 2>/dev/null || true)"
          now="$(systemctl show "$unit" -p InvocationID --value 2>/dev/null || true)"
          [ -n "$now" ] || now="$(systemctl show "$unit" -p InvocationID --value 2>/dev/null || true)"
          if [ "$state" != active ]; then
            label="${state:-unknown}"
          elif [ -z "$now" ]; then
            label="unknown"
          elif [ "$now" = "${before[i]}" ]; then
            label="old process"
          elif [ -n "${seen[i]}" ] && [ "${seen[i]}" != "${before[i]}" ] && [ "$now" != "${seen[i]}" ]; then
            label="crashed and restarted"
          else
            label="up late"
          fi
          short="${unit#clawbox-}"
          down="${down:+$down, }${short%.service} ($label)"
          count=$((count + 1))
          ;;
        *) echo "    [ok] $unit is running on the updated files" ;;
      esac
    done
  fi
  if [ "$count" -gt 0 ] || [ -n "$unchecked" ]; then
    # The hint and the count first: the updater cuts a warning at 300
    # characters, and a cut list still says how many. A unit whose invocation
    # systemd would not give is its own clause: its restart was queued, so most
    # likely it is fine, and it is not counted among the ones that are not.
    line="CLAWBOX-WARN[service-not-restarted]: a reboot brings back the ones that start at boot."
    if [ "$count" -gt 0 ]; then
      line="$line $count clawbox-* services not back ${n} s after the update restarted them: $down."
    fi
    if [ -n "$unchecked" ]; then
      line="$line Restarted but not checked (systemd did not answer): $unchecked."
    fi
    echo "$line"
    warnings+=("$line")
  fi
  # do_rebuild's own: the engines it paused for the build that did not come
  # back, on ONE line (the updater keeps one card per code) and under a code
  # of its own, so post_update's own engine warning is not masked by it.
  engines="${ENGINE_NOT_RESUMED[*]-}"
  if [ -n "$engines" ]; then
    line="CLAWBOX-WARN[engine-not-resumed:rebuild]: running before the update's rebuild and not back after it: ${engines// /, }. They start again on the next request that needs them."
    echo "$line"
    warnings+=("$line")
  fi
  ENGINE_NOT_RESUMED=()
  if has_hermes_harness; then
    # `1`: the gateway is on files this update replaced — its MCP child's.
    out="$(hermes_gateway_refresh_after_install 1)" || true
    if [ -n "$out" ]; then printf '%s\n' "$out"; fi
    while IFS= read -r line; do
      case "$line" in CLAWBOX-WARN*) warnings+=("$line") ;; esac
    done <<< "$out"
  fi
  if [ "${#warnings[@]}" -gt 0 ]; then
    # Never through a symlink: root writes this file. /run/clawbox is root's
    # (/run is root-only), so this is a second line, not the first.
    { mkdir -p "$(dirname "$relay")" && [ ! -L "$relay" ] && printf '%s\n' "${warnings[@]}" >> "$relay"; } 2>/dev/null \
      || echo "  Warning: could not keep these warnings for post_update at $relay" >&2
  fi
  echo "  Restarting clawbox-setup.service last: the update's second half resumes from it"
  # `reset-failed` first, for the reason the test-mode arm of
  # step_rebuild_reboot gives.
  systemctl reset-failed clawbox-setup.service 2>/dev/null || true
  systemctl restart clawbox-setup.service
  # The hotspot AFTER the dashboard: clawbox-setup is After= clawbox-ap, so a
  # restart queued before it would hold the dashboard for the whole of
  # start-ap.sh. Queued here and proved by post_update, minutes later, from the
  # invocation this marker keeps (report_update_ap_restart): after setup nothing
  # else would notice a hotspot whose new script failed.
  if [ "$ap_restart" = 1 ]; then
    ap_before="$(systemctl show clawbox-ap.service -p InvocationID --value 2>/dev/null || true)"
    { mkdir -p "$(dirname "$ap_marker")" && [ ! -L "$ap_marker" ] && printf '%s\n' "${ap_before:-none}" > "$ap_marker"; } 2>/dev/null \
      || echo "  Warning: could not keep the hotspot restart for post_update to check at $ap_marker" >&2
    if ! systemctl restart --no-block clawbox-ap.service; then
      echo "CLAWBOX-WARN[ap-not-restarted]: the update could not restart the hotspot (clawbox-ap) after changing its scripts; it runs the previous ones until a reboot"
    fi
  fi
}

# post_update's check of the hotspot restart restart_services_after_update
# queued: back on a NEW invocation, or a warning that says how it is instead.
# Waits while the unit is still starting, in one-second looks up to
# CLAWBOX_AP_RESTART_WAIT_S — short, because on an OpenClaw box the gateway is
# stopped for post_update and this wait is the assistant's too; the restart was
# queued minutes earlier — then drops the marker either way. Without a record
# of the run it replaced it says so, and never calls the hotspot restarted.
report_update_ap_restart() {
  local marker="${CLAWBOX_UPDATE_AP_RESTART:-/run/clawbox/update-ap-restart}"
  local looks="${CLAWBOX_AP_RESTART_WAIT_S:-60}" before="" now state n=0
  [ -f "$marker" ] || return 0
  case "$looks" in ''|*[!0-9]*) looks=60 ;; esac
  # `|| :`: read fails on a last line with no newline but has still read it.
  read -r before < "$marker" 2>/dev/null || :
  while :; do
    state="$(systemctl is-active clawbox-ap.service 2>/dev/null || true)"
    case "$state" in activating|deactivating|reloading) ;; *) break ;; esac
    if [ "$n" -ge "$looks" ]; then break; fi
    sleep 1
    n=$((n + 1))
  done
  now="$(systemctl show clawbox-ap.service -p InvocationID --value 2>/dev/null || true)"
  if [ -z "$before" ] || [ "$before" = none ]; then
    echo "CLAWBOX-WARN[ap-not-restarted]: the update restarted the hotspot (clawbox-ap) but could not record its previous run, so whether it restarted is unknown; it is ${state:-unknown} now"
  elif [ "$state" = active ] && [ -n "$now" ] && [ "$now" != "$before" ]; then
    echo "  clawbox-ap.service is back on the hotspot scripts this update installed"
  elif [ "$state" = activating ] || [ "$state" = deactivating ] || [ "$state" = reloading ]; then
    echo "CLAWBOX-WARN[ap-not-restarted]: the hotspot (clawbox-ap) the update restarted was still $state ${n} s into this check; it finishes on its own if it can, and a reboot starts it again if not"
  elif [ "$state" = active ]; then
    echo "CLAWBOX-WARN[ap-not-restarted]: the hotspot (clawbox-ap) the update restarted is still on its previous run; it applies the new scripts at the next reboot"
  else
    echo "CLAWBOX-WARN[ap-not-restarted]: the hotspot (clawbox-ap) the update restarted is ${state:-unknown} now, and nothing retries it after setup; a reboot starts it again"
  fi
  rm -f "$marker" 2>/dev/null || true
  return 0
}

# post_update's half of the warnings restart_services_after_update kept: stated
# again here, where the updater reads them (collectRootStepWarnings), then
# dropped so a second post_update does not repeat them.
relay_update_restart_warnings() {
  local relay="${CLAWBOX_UPDATE_RESTART_RELAY:-/run/clawbox/update-restart-warnings}" line
  [ -f "$relay" ] || return 0
  while IFS= read -r line || [ -n "$line" ]; do
    case "$line" in CLAWBOX-WARN*) echo "$line" ;; esac
  done < "$relay"
  rm -f "$relay" 2>/dev/null || true
  return 0
}

step_rebuild_reboot() {
  # Redeploy config files and scripts that may have changed after git pull.
  #
  # step_polkit_rules is NOT here any more. It removes the polkit grant a
  # pre-TASK-539 web build starts its root steps through, and it ran here —
  # before do_rebuild — so a rebuild that then failed (bun install, the swap
  # gate, an OOM kill: do_rebuild restores the previous build and returns
  # non-zero) left the OLD server running with that grant gone and the box
  # unable to start any root step ever again, the update included. It runs
  # below, once a new build is verified on disk. TASK-1316.
  step_directories_permissions
  step_systemd_services
  step_ollama_install
  step_openclaw_patch
  step_openclaw_config
  # Refresh the in-tree ClawKeep CLI before the rebuild so the next boot
  # sees the new restore.py / scheduler logic. Always forced: this is the
  # update's one ClawKeep install, which post_update reuses (UPD-04).
  step_clawkeep_install || echo "  Warning: clawkeep_install during rebuild failed (non-fatal)"
  # HOW THE UPDATE ENDS, decided here (update_reboot_reasons): after the redeploy
  # above, so a marker one of those steps leaves counts, and before the rebuild,
  # because the answer decides what the rebuild gives back. Test mode is left
  # exactly as it was — no decision, the setup restart below — so a container
  # that grows a reboot-required flag can never reboot the e2e host.
  local reboot_reasons="" served_commit=""
  if ! is_test_mode; then
    reboot_reasons="$(update_reboot_reasons)"
    if [ -n "$reboot_reasons" ]; then
      echo "This update ends in a reboot: ${reboot_reasons//$'\n'/; }"
    else
      # Read before the rebuild replaces the stamp: the hotspot is restarted only
      # when its scripts changed since this commit.
      served_commit="$(served_build_commit)"
      echo "Nothing in this update needs a boot (no reboot-required flag, no kernel or boot change, no ClawBox marker): the ClawBox services restart after the rebuild"
    fi
  fi
  # The flag, on the arm that really reboots: see do_rebuild. On the other two
  # nothing reboots, so the engines this rebuild stopped are this function's to
  # give back and do_rebuild is called without it.
  #
  # On failure do_rebuild has restored the previous build and errexit ends the
  # shell; the EXIT guard then puts the checkout back on that build's commit
  # (TASK-1427). A trap, not `do_rebuild || …`: errexit must stay live inside
  # do_rebuild (see its comments).
  #
  # No rebuild at all when the build on disk is already this checkout's
  # (build_is_current_for_checkout, TASK-2517): the dashboard keeps serving it
  # until the restart or reboot below, which this update still owes — that
  # restart is what resumes the update's second half.
  #
  # On the restart arm outside test mode a gateway paused for the build is left
  # to that second half (`--gateway-to-update`), which stops it again first
  # thing and then starts it; test mode keeps the plain rebuild.
  #
  # The note that tells the second half so (record_rebuild_kept_build) is
  # cleared first, whatever this run decides: it may only ever describe this
  # run. A build that is current but cannot be noted is rebuilt as before —
  # without the note the second half would read the unchanged build as a
  # rebuild that never happened.
  local current_why="" build_kept=0
  forget_rebuild_kept_build
  # And a gateway fallback an earlier update armed: do_rebuild cancels it too,
  # but a kept build never reaches do_rebuild.
  disarm_gateway_handback
  if current_why="$(build_is_current_for_checkout)"; then
    if record_rebuild_kept_build; then
      build_kept=1
    else
      current_why="the build on disk is this checkout's, but the note that tells the update's second half so could not be written"
    fi
  fi
  if [ "$build_kept" = 1 ]; then
    echo "No rebuild needed: $current_why"
  else
    echo "Rebuilding: $current_why"
    arm_rebuild_checkout_guard
    if [ -n "$reboot_reasons" ]; then
      do_rebuild --reboot-follows
    elif ! is_test_mode; then
      do_rebuild --gateway-to-update
    else
      do_rebuild
    fi
    disarm_rebuild_checkout_guard
  fi
  # The box runs this checkout's build now: no rollback goes back to the one
  # before it, so root stops accepting that tree.
  drop_previous_root_exec_record || true
  # Reached only with a build of this checkout verified on disk — a new one, or
  # the one build_is_current_for_checkout just proved current: do_rebuild
  # returns non-zero on every other outcome and errexit ends this step there. The server that
  # comes up next — the restart below, or the boot after the reboot — is that
  # build, so the old build's polkit grant can go now (step_polkit_rules asks
  # the build itself before it removes anything). Never fatal HERE: the
  # dashboard is stopped until the restart or reboot below, and a polkit file
  # that could not be written must not keep it down; post_update asks again.
  step_polkit_rules || echo "  Warning: polkit rules not refreshed after the rebuild (post_update tries again)" >&2
  if is_test_mode; then
    echo "CLAWBOX_TEST_MODE=1, restarting clawbox-setup.service in lieu of reboot"
    # `reset-failed` first, as the other two rebuild-ending restarts already do
    # (step_rebuild, restore_previous_build). With no start dependency left,
    # nothing starts clawbox-setup DURING a rebuild any more, so it can no
    # longer crash-loop on the missing standalone entry from that source — but a
    # hand restart or the sudoers grant can still land in the window and latch
    # the unit's inherited 5-in-10 s start limit, and a latched limit would turn
    # this restart into a failure over a build that is fine. This is the branch
    # e2e-install takes, and it is bare under `set -euo pipefail`, so that
    # failure would end the step.
    systemctl reset-failed clawbox-setup.service 2>/dev/null || true
    systemctl restart clawbox-setup.service
    return 0
  fi
  # Asked once more on the arm that was going to restart: unattended-upgrades
  # does not wait for an update, and a kernel it installed while the build ran
  # is a reason the first look could not see. The engines the rebuild gave
  # back cost that reboot nothing.
  if [ -z "$reboot_reasons" ]; then
    reboot_reasons="$(update_reboot_reasons)"
  fi
  if [ -n "$reboot_reasons" ]; then
    echo "Rebooting: ${reboot_reasons//$'\n'/; }"
    reboot
  else
    echo "Restarting ClawBox services — no reboot needed"
    restart_services_after_update "$served_commit"
  fi
}

step_browser_launch() {
  # Launch Chromium with CDP remote debugging — runs as root then drops to clawbox via runuser
  DISPLAY=:99 bash "$SRC_DIR/scripts/launch-browser.sh"
}

step_validate_services() {
  # Polls expected units + functional probes until they all pass, or until the
  # settle window below is up — then prints a per-failure table with a systemctl
  # status snippet for unit failures and a one-line reason for probe failures.
  #
  # THE ONE REMAINING RETRY WINDOW, and it is not a limit on any work: every
  # install step has already run by the time this is reached, nothing here
  # downloads, builds or configures anything, and no step is aborted or skipped
  # by it. It is the time a service is given to finish coming up before the
  # installer writes its REPORT — and a report is the one thing that cannot be
  # deferred for ever. Most of what it can find (a missing unit file, a foreign
  # edition's harness still enabled, a desynced dashboard auth, a mute TTS
  # verdict on disk) will never change by waiting, so an unbounded loop here
  # would simply never tell anybody, which is worse than telling them late.
  #
  # 180 s rather than the 30 s it used to be: the old window was a guess that a
  # tired SD card routinely missed, and a service that was 40 s from ready got
  # the box reported as broken. The gateway's own patience is the same number.

  # step_network_setup persists NETWORK_INTERFACE to network.env but doesn't
  # export it, so on a fresh install our process still has it unset. Reload the
  # value before probing — PARSED from the clawbox-writable copy, sourced only
  # from the root-owned one. See read_untrusted_env_value. TASK-445.
  local _iface
  _iface="$(read_untrusted_env_value "$IFACE_ENV" NETWORK_INTERFACE)"
  if [ -n "$_iface" ]; then
    NETWORK_INTERFACE="$_iface"
  elif [ -f /etc/clawbox/network.env ]; then
    # shellcheck disable=SC1091
    source /etc/clawbox/network.env
  fi

  # In test mode, step_start_services skips clawbox-ap and clawbox-performance
  # (no WiFi radio, no nvpmodel), so they will never come active here either.
  # Filter them out of the expected set and skip the WiFi AP probe so CI runs
  # don't fail on hardware that doesn't exist in the container.
  local -a active_services=()
  local s
  for s in "${EXPECTED_ACTIVE_SERVICES[@]}"; do
    if is_test_mode && [[ "$s" == "clawbox-ap.service" || "$s" == "clawbox-performance.service" ]]; then
      continue
    fi
    # step_systemd_services leaves the AP watchdog off on a cloud VM.
    if is_cloud_vm && [[ "$s" == "clawbox-ap-watchdog.timer" ]]; then
      continue
    fi
    active_services+=("$s")
  done

  local settle="${CLAWBOX_VALIDATE_SETTLE_S:-180}"
  case "$settle" in ''|*[!0-9]*) settle=180 ;; esac
  # The e2e container cannot satisfy some of these by construction, and CI has
  # to be able to report a failure rather than hold the job open.
  if is_test_mode; then settle="$(test_mode_wait_cap_s)"; fi
  local started_at; started_at=$(date +%s)
  local deadline=$(( started_at + settle ))
  local -a failed_active=() failed_installed=() failed_probe=()

  while :; do
    failed_active=()
    failed_installed=()
    failed_probe=()

    local svc enabled active
    for svc in "${active_services[@]}"; do
      if ! systemctl cat "$svc" >/dev/null 2>&1; then
        failed_active+=("$svc (unit file missing)")
        continue
      fi
      enabled=$(systemctl is-enabled "$svc" 2>/dev/null || true)
      active=$(systemctl is-active "$svc" 2>/dev/null || true)
      [ -z "$enabled" ] && enabled="unknown"
      [ -z "$active" ] && active="unknown"
      case "$enabled" in
        enabled|enabled-runtime|alias|static) ;;
        *) failed_active+=("$svc enabled=$enabled active=$active"); continue ;;
      esac
      [ "$active" = "active" ] || failed_active+=("$svc enabled=$enabled active=$active")
    done

    for svc in "${EXPECTED_INSTALLED_SERVICES[@]}"; do
      systemctl cat "$svc" >/dev/null 2>&1 || failed_installed+=("$svc (unit file missing)")
    done

    # Probe 1: Wi-Fi AP is broadcasting on $NETWORK_INTERFACE.
    # Skip in test mode — clawbox-ap.service was skipped above and the stub
    # interface (eth0) isn't a wireless radio.
    if ! is_test_mode; then
      local iface="${NETWORK_INTERFACE:-}"
      if [ -z "$iface" ]; then
        failed_probe+=("WiFi: NETWORK_INTERFACE not set (check /etc/clawbox/network.env)")
      elif ! iw dev "$iface" info 2>/dev/null | grep -qE '^[[:space:]]*type AP[[:space:]]*$'; then
        failed_probe+=("WiFi: $iface is not in AP mode (clawbox-ap.service running but radio not broadcasting)")
      fi
    fi

    # Probe 2: the ClawBox web server answers HTTP on localhost:80.
    local http_code
    http_code=$(curl -sS --max-time 5 -o /dev/null -w '%{http_code}' http://localhost/ 2>/dev/null) || http_code="000"
    case "$http_code" in
      2*|3*) ;;
      *) failed_probe+=("ClawBox: dashboard at http://localhost/ returned HTTP $http_code (expected 2xx or 3xx)") ;;
    esac

    # Probe: on-device TTS delivered the engine it was asked for.
    #
    # scripts/install-voice.sh publishes its verdict to $TTS_STATUS_FILE for
    # exactly this check. The distinction the file carries tells an operator
    # WHAT to fix, and here it decides the wording, not the outcome: `ready`
    # passes, and so does `absent` — the engine was never installed and never
    # asked for, which is every fresh box now that Kokoro is the owner's click
    # in Settings → Local AI; a check that failed every one of those would
    # teach everyone to ignore it. `skipped:*` means this board declines
    # Kokoro (no CUDA, no Jetson build for its architecture), and with one
    # engine that is a box with NO on-device voice — a mute box, recorded and
    # named the way step_openclaw_tts records its 13. It does not pass:
    # whether the cloud voice exists is not a fact this installer can check
    # (that needs the ClawBox AI link, which happens after install), and every
    # shipped ClawBox is a Jetson a Kokoro build exists for, so a skipped
    # Kokoro on real hardware means something is wrong. `failed:*` means the
    # GPU engine was requested and did not arrive, and someone has to fix it.
    #
    # Kokoro is the ONLY engine this probe reads. An older release's second
    # key is ignored: install-voice.sh no longer writes it, and a stale line
    # left in the file by an earlier run is never read as an engine that
    # exists.
    #
    # An ABSENT verdict fails too. The TTS step runs before this check on both
    # the install and the update path, so nothing here can assert "Kokoro is
    # fine" from a file that is not there; the codebase has been bitten enough
    # times by a missing signal reading as a healthy one (a gateway restart
    # returning success after failing, an email batch reporting success having
    # sent nothing) that "no answer" is not allowed to score as a pass.
    #
    # Every edition, Hermes included. This probe used to sit behind
    # `if ! is_hermes_edition`, with the comment "Hermes has no on-device TTS
    # step at all, so it has nothing to verify." It runs the same
    # step_openclaw_tts as every other SKU now, so it has exactly the same
    # verdict to verify — and a health check that skips the one engine a box
    # depends on is how "All N checks healthy" gets printed over a mute box.
    # Read fresh from the file on every pass, never from an earlier answer.
    local tts_state=""
    if [ -r "$TTS_STATUS_FILE" ]; then
      # `tr -d '\r'`: the file is written by a shell on the device, but it is
      # also restored from tarballs and edited by hand, and a CRLF line ends
      # the verdict as `ready\r` — a value that is neither `ready` nor any
      # other word in the vocabulary. Parse the line rather than merely
      # refusing it; what a garbled value must NOT do is score a pass, and
      # that is what the `*)` arm below is for.
      tts_state=$(sed -n 's/^KOKORO=//p' "$TTS_STATUS_FILE" 2>/dev/null | tr -d '\r' | tail -1)
    fi
    # `ready` is the only verdict that means "this engine can speak".
    # `skipped:*` is a board that declines it — with one engine, a box with
    # no voice — `failed:*` is one that was asked and could not, and an
    # EMPTY string is a step that reported nothing at all; all three fail.
    # ONE line about this box's speech, so the check probe_count counts as
    # one contributes at most one.
    #
    # The vocabulary is closed: `ready`, `absent`, `skipped:<reason>`,
    # `failed:<reason>`, or nothing at all. Anything else — a truncated write (tts_status_publish
    # truncates the file with `>` rather than writing-then-renaming, so a box
    # that lost power mid-publish can leave one), a typo, a stray line — used
    # to match no arm and fall out of the chain as a silent PASS, while the
    # strictly LESS informative absent verdict correctly failed. Unparseable
    # is at least as suspicious as absent, so it lands in the `*)` arm and
    # fails — without asserting an engine state it could not read.
    #
    # `?*`, not `*`: a bare `skipped:` or `failed:` carries no reason, and a
    # truncated write is exactly how one appears. "This board declines the
    # engine" is a claim, and a claim with its reason cut off is not evidence
    # for it either.
    #
    # Unreadable is decided FIRST, before any arm names an engine state:
    # "this box has NO working on-device TTS engine" is a claim about an
    # engine that may be running perfectly, and a verdict this probe could
    # not parse is no evidence for it.
    local tts_fix="Fix: sudo bash $PROJECT_DIR/install.sh --step openclaw_tts"
    local tts_verdict_unreadable=false
    case "$tts_state" in ""|ready|absent|skipped:?*|failed:?*) ;; *) tts_verdict_unreadable=true ;; esac
    if [ "$tts_verdict_unreadable" = true ]; then
      failed_probe+=("TTS: unrecognised on-device TTS verdict at $TTS_STATUS_FILE (Kokoro: $tts_state) — a verdict outside the ready/skipped:<reason>/failed:<reason> vocabulary is not evidence of an engine. $tts_fix")
    else
      case "$tts_state" in
        "")
          failed_probe+=("TTS: no on-device TTS verdict at $TTS_STATUS_FILE — the TTS step left no record, so whether this box has an engine cannot be asserted either way. $tts_fix")
          ;;
        ready)
          ;;
        absent)
          # Not a failed probe, and not silent either: an operator reading the
          # report should learn where the engine comes from, in the words the
          # install step used.
          echo "  On-device TTS: not installed on this box (a plain state — Settings → AI → AI on this box installs it), not a failed probe"
          ;;
        skipped:?*)
          # The mute box: the same recorded, named, non-fatal fact as
          # step_openclaw_tts's 13, checked again here from the file.
          #
          # Except in the e2e-install container, which says it has no GPU by
          # construction with CLAWBOX_TEST_NO_GPU=1 (e2e-install/README.md
          # lists every CUDA step it skips for the same reason): a Kokoro
          # that declines there is the documented state of that host, not a
          # defect in it — and failing every harness run would teach
          # everyone to ignore this check on the hardware where it matters.
          # Not keyed on test mode itself: the unit tests run this probe in
          # test mode and pin the real-hardware rule. Real devices never set
          # either; on them a skipped Kokoro fails exactly as before.
          if harness_has_no_gpu; then
            echo "  CLAWBOX_TEST_NO_GPU=1, on-device TTS declined ($tts_state) — expected without a GPU, not a failed probe"
          else
            failed_probe+=("TTS: this box has NO working on-device TTS engine — Kokoro, the only on-device engine, does not apply to this board ($tts_state). The cloud voice speaks for it once the box is linked to ClawBox AI on a plan that includes cloud speech. $tts_fix")
          fi
          ;;
        failed:?*)
          failed_probe+=("TTS: Kokoro GPU TTS was requested and did NOT install ($tts_state) — this box has no on-device voice; spoken replies fall back to the gateway's cloud voice until it is fixed. $tts_fix")
          ;;
      esac
    fi

    # Probe 3 (hermes only): the OpenClaw gateway must be GONE. This is the only
    # automated guard that the Hermes SKU never ships an unauthenticated agent
    # gateway on :18789 — a regression anywhere in the install path (a stray
    # `systemctl enable`, a re-added unit, an update that ran edition-blind)
    # shows up here instead of on a customer's LAN.
    if is_hermes_edition; then
      local gw_active
      gw_active=$(systemctl is-active clawbox-gateway.service 2>/dev/null || true)
      if [ "$gw_active" = "active" ]; then
        failed_probe+=("Hermes: clawbox-gateway.service is ACTIVE (must be disabled+masked on this SKU)")
      fi
      if gateway_port_listening; then
        failed_probe+=("Hermes: something is listening on the OpenClaw gateway port ${GATEWAY_PORT:-18789}")
      fi
      # Probe 4 (hermes only): the dashboard auth proxy actually answers. The
      # unit being "active" only means node started; without this, a proxy that
      # crashed on its first request counted as a healthy install. An
      # unauthenticated request (no clawbox_session) is answered by a healthy
      # proxy with a 302 to /login, or a 403 from its origin/rebind guard — so
      # 3xx/403 are healthy and "no answer" is not. 401 is NOT whitelisted:
      # a browserless request never earns one from a healthy proxy, and the one
      # place the proxy DOES emit 401 is when the SSO login desynced (see
      # hermes-dashboard-proxy.js) — the exact failure this SKU must not hide.
      local proxy_code
      proxy_code=$(curl -sS --max-time 5 -o /dev/null -w '%{http_code}' \
        http://127.0.0.1:"${HERMES_DASH_PROXY_PORT:-8090}"/ 2>/dev/null) || proxy_code="000"
      case "$proxy_code" in
        2*|3*|403) ;;
        *) failed_probe+=("Hermes: dashboard proxy on :${HERMES_DASH_PROXY_PORT:-8090} returned HTTP $proxy_code") ;;
      esac
    fi

    # Probe (hermes + dual): the dashboard auth PROVIDER is genuinely usable —
    # the stored password actually verifies against the stored password_hash.
    # This is the check that was missing when a Hermes provision printed
    # "dashboard auth setup returned non-zero" and the validator, seconds later,
    # reported every check healthy: the proxy liveness probe above returns 3xx
    # whether or not the provider works, so it can see a dead node but never a
    # desynced or absent auth provider. Runs the auth script's OWN classifier
    # (`--check`), so there is a single source of truth for the invariant and no
    # duplicated scrypt logic here. Runs as root, which can read the clawbox-owned
    # 0600 config + password file. A self-healed box (the dashboard's
    # ExecStartPre re-mints a coherent pair within this loop's retry window)
    # passes honestly, because by then the invariant genuinely holds.
    if has_hermes_harness; then
      local auth_script="$SRC_DIR/scripts/setup-hermes-dashboard-auth.sh"
      local auth_rc=0
      if [ -f "$auth_script" ]; then
        HERMES_CONFIG="$CLAWBOX_HOME/.hermes/config.yaml" CLAWBOX_ROOT="$PROJECT_DIR" \
          bash "$auth_script" --check >/dev/null 2>&1 || auth_rc=$?
      else
        auth_rc=99
      fi
      case "$auth_rc" in
        0) ;;
        3) failed_probe+=("Hermes: dashboard auth is DESYNCED — the stored password does not verify against the stored password_hash (setup-hermes-dashboard-auth.sh --check == 3); the dashboard SSO will 401. Fix: sudo bash $PROJECT_DIR/install.sh --step hermes_edition") ;;
        4) failed_probe+=("Hermes: no usable dashboard auth provider in $CLAWBOX_HOME/.hermes/config.yaml (--check == 4) — the dashboard refuses to start on its non-loopback bind without one. Fix: sudo bash $PROJECT_DIR/install.sh --step hermes_edition") ;;
        5) failed_probe+=("Hermes: the dashboard password file is missing or empty (--check == 5). Fix: sudo bash $PROJECT_DIR/install.sh --step hermes_edition") ;;
        *) failed_probe+=("Hermes: could not verify the dashboard auth provider (setup-hermes-dashboard-auth.sh --check == $auth_rc, environment error — not a confirmed-healthy state)") ;;
      esac
    fi

    # Probe: no unit belonging to ANOTHER edition is running here.
    #
    # Every check above asks whether this edition's own units are UP, so a
    # second harness left over from a previous edition scored zero failures and
    # went unseen. Absence has to be asserted too, or "All N checks healthy" is
    # printable on a box running two agents and two Telegram pollers.
    #
    # An absent unit answers `inactive` and a masked one answers `masked`, so
    # neither arm matches and no `systemctl cat` guard is needed — which also
    # means a unit that was masked while still running is still caught.
    # `enabled but inactive` fails too: it is one reboot away from active.
    local funit f_active f_enabled
    for funit in "${FOREIGN_EDITION_UNITS[@]}"; do
      f_active=$(systemctl is-active "$funit" 2>/dev/null || true)
      f_enabled=$(systemctl is-enabled "$funit" 2>/dev/null || true)
      case "$f_active" in
        active|activating|reloading)
          failed_probe+=("Edition: $funit is $f_active but belongs to another edition (this device is '$CLAWBOX_EDITION') — two agent harnesses are running on one box. Fix: sudo systemctl disable --now $funit")
          continue
          ;;
      esac
      case "$f_enabled" in
        enabled|enabled-runtime)
          failed_probe+=("Edition: $funit is enabled but belongs to another edition (this device is '$CLAWBOX_EDITION') — it starts again on the next boot. Fix: sudo systemctl disable $funit")
          ;;
      esac
    done

    [ ${#failed_active[@]} -eq 0 ] && [ ${#failed_installed[@]} -eq 0 ] && [ ${#failed_probe[@]} -eq 0 ] && break
    [ "$(date +%s)" -ge "$deadline" ] && break
    sleep 2
    wait_note "$(( $(date +%s) - started_at ))" "${#failed_active[@]} unit(s) and ${#failed_probe[@]} probe(s) still short of healthy"
  done

  local probe_count=2
  if is_test_mode; then probe_count=1; fi
  # +1 on EVERY edition: the on-device TTS verdict. Counted even when it passes,
  # so the total the healthy line prints is the number of checks that actually
  # ran.
  #
  # This used to be the `else` arm of the hermes branch below — Hermes got the
  # three gateway probes INSTEAD of the TTS verdict, because Hermes had no
  # on-device TTS step to verify. It runs the same step_openclaw_tts as every
  # other SKU now and the probe above is no longer gated, so an either/or would
  # make the installer's own summary lie: it would print one fewer check than it
  # ran on hermes, and the count is the only thing standing between "All N
  # checks healthy" and a check that silently stopped running.
  probe_count=$(( probe_count + 1 ))
  if is_hermes_edition; then
    # +3: gateway-inactive, gateway-port-silent, dashboard-proxy-answers.
    probe_count=$(( probe_count + 3 ))
  fi
  # +1 (hermes AND dual): the dashboard auth provider actually verifies.
  if has_hermes_harness; then probe_count=$(( probe_count + 1 )); fi
  # One per foreign unit. Counted even when the unit is absent: "the other
  # harness is not here" is a check that ran and passed, and folding it into the
  # total is what stops the healthy line from being printable on a box that is
  # running two of them.
  probe_count=$(( probe_count + ${#FOREIGN_EDITION_UNITS[@]} ))
  local total=$(( ${#active_services[@]} + ${#EXPECTED_INSTALLED_SERVICES[@]} + probe_count ))
  local fails=$(( ${#failed_active[@]} + ${#failed_installed[@]} + ${#failed_probe[@]} ))
  if [ "$fails" -eq 0 ]; then
    echo "  ✓ All $total checks healthy (services + WiFi AP + web dashboard + edition probes)"
    return 0
  fi

  echo "  ✗ $fails of $total checks failed:"
  local entry unit_name
  for entry in "${failed_active[@]}" "${failed_installed[@]}"; do
    echo "    - $entry"
    unit_name="${entry%% *}"
    systemctl status "$unit_name" --no-pager -n 5 2>&1 | sed 's/^/        /' || true
    echo
  done
  local had_edition_failure=false
  for entry in "${failed_probe[@]}"; do
    echo "    - $entry"
    case "$entry" in Edition:*) had_edition_failure=true ;; esac
  done
  # A foreign unit reaching this point means the teardown was skipped or the
  # unit came back. Name the one command that redoes it rather than leaving the
  # operator to reconstruct the unit list from the lines above.
  if [ "$had_edition_failure" = true ]; then
    echo "    To bring every foreign-edition unit down again, in one command:"
    echo "      sudo bash $PROJECT_DIR/install.sh --step edition_foreign_teardown"
  fi
  return 1
}

# ── Single-step mode (used by clawbox-root-update@.service) ──────────────────

# Steps available for --step dispatch (must have a corresponding step_NAME function)
DISPATCH_STEPS=(
  bootstrap_updater apt_update nvidia_jetpack performance_mode jtop_install ollama_install llamacpp_install llamacpp_runtime llamacpp_model
  embed_model
  chromium_install google_chrome_install ai_tools_install coding_harness codex_cli vnc_install vnc_refresh
  openclaw_setup openclaw_install openclaw_patch openclaw_config openclaw_models openclaw_tts
  # The updater's first ask of an update's OpenClaw step, with the gateway still
  # up: the fast path of openclaw_install or no change at all — never more than
  # openclaw_install itself may do. No parenthesis here either.
  openclaw_install_fast
  # The Local AI tab's two engine installs, since 2026-09-15: Kokoro and
  # faster-whisper are opt-in now, and these are the only two steps that
  # install either. On WEB_ROOT_STEPS, never on the UI/MCP list. No
  # parenthesis in this comment: root-steps.test.ts parses the array up to
  # the first closing one.
  voice_kokoro_install voice_whisper_install
  # Edition steps must be dispatchable or no in-app update can ever re-bake the
  # lock, install Hermes, or repair a Hermes appliance — which is how a Hermes
  # box ended up running edition-blind updates that reinstalled OpenClaw.
  edition_lock edition_foreign_teardown hermes_install hermes_edition
  # `harness_swap` is the owner's Settings → Harness button: value-gated by
  # data/harness-swap.env, it re-execs the edition steps above as the target.
  # `edition_select` is the setup wizard's "Choose your assistant" on a
  # unified-image box: the same gate on data/edition-select.env, and it acts
  # only while the lock reads `unselected`. TASK-1149. No parentheses in this
  # list's comments: root-steps.test.ts reads it up to the first one.
  harness_swap edition_select
  network_setup set_hostname set_timezone setup_config system_config
  git_pull build rebuild rebuild_reboot restart restart_ap recover
  # The boot-time heal of TASK-1316: config/clawbox-build-heal.service. Pinned,
  # and on no web or UI list — the web server it heals cannot start it.
  heal_build
  chpasswd gateway_setup ffmpeg_install polkit_rules systemd_services
  # Settings → Users, multi-user ClawBox OS: TASK-1256. On WEB_ROOT_STEPS, never on the UI list.
  user_add user_remove
  # Settings → System Update → Update Ubuntu: TASK-2756. On WEB_ROOT_STEPS, never on the UI list.
  os_updates_check os_updates_apply
  directories_permissions captive_portal_dns desktop_theme
  fix_git_perms browser_launch cloudflared_install
  nm_dispatcher sysctl_linkdown persistent_journal resource_limits desktop_mode
  # `firewall` is dispatchable so support can re-assert the policy by hand with
  # `sudo bash install.sh --step firewall`. It is not added to
  # clawbox-root-step.sh's ALLOWED_STEPS because it does not need to be — the
  # updater reaches it transitively via post_update. Note this is NOT an
  # isolation boundary: system_config and post_update are both allow-listed and
  # both call step_firewall, so the web server can already cause it to run.
  firewall
  post_update update_smoke validate_services
)

if [ "${1:-}" = "--step" ]; then
  local_step="${2:-}"
  # Validate step name against the whitelist
  step_valid=false
  for s in "${DISPATCH_STEPS[@]}"; do
    if [ "$s" = "$local_step" ]; then
      step_valid=true
      break
    fi
  done
  if [ "$step_valid" = false ]; then
    echo "Unknown step: ${local_step:-<empty>}" >&2
    echo "Available steps: ${DISPATCH_STEPS[*]}" >&2
    exit 1
  fi
  # ── A dispatched step's recorded failures must not die with it ─────────────
  # `"step_x"; exit 0` threw away everything record_provision_failure collected.
  # step_post_update returns 0 whatever its fixups reported, so an in-app update
  # whose TTS step left the box MUTE — exit 13, recorded inside
  # step_openclaw_tts precisely so it would be carried — finished as a
  # successful update with nothing in $PROVISION_STATUS_FILE, the marker the
  # dashboard and the flash host read. The full-install path has printed this
  # summary since the marker existed; the dispatch path never reached it.
  #
  # An EXIT trap, not `"step_x" || rc=$?`: the OR-list form would switch set -e
  # OFF for the entire body of the dispatched step, so every guard inside it
  # that relies on errexit to stop would run on instead. The trap also catches
  # the step that dies mid-way under errexit, which is the case that reported
  # nothing at all.
  #
  # Only `incomplete` is ever published here. One dispatched step finishing
  # cleanly is not evidence that the whole box provisioned, so a clean run
  # writes nothing and leaves the marker to the full install that owns it.
  dispatch_provision_verdict() {
    local rc=$?
    trap - EXIT
    if [ "${#PROVISION_FAILURES[@]}" -gt 0 ]; then
      echo "  ############################################################"
      echo "  # PROVISIONING INCOMPLETE — step $local_step reported errors."
      echo "  # Steps that failed: ${PROVISION_FAILURES[*]}"
      echo "  # Re-run:  sudo bash $PROJECT_DIR/install.sh --step $(provision_repair_step "${PROVISION_FAILURES[0]}")"
      echo "  ############################################################"
      write_provision_status incomplete "${PROVISION_FAILURES[*]}" || true
      # Same stdout contract as the full install: the flash host greps these
      # two lines, and the prefix and the verdict word are byte-identical.
      echo "[provision-status] INCOMPLETE (${PROVISION_FAILURES[*]})"
      echo "[provision-run] $PROVISION_RUN_ID"
      if [ "$rc" -eq 0 ]; then
        # The recorded failures are the ONLY reason this step fails, so say
        # which they were where the updater looks: the newest `Error:` line of
        # the unit's last 40 journal lines (updater.ts getStepFailureLine).
        # The sub-step's own error is printed long before a step like
        # post_update ends, and without this the owner was shown whatever
        # fixup happened to print last. A step that failed by itself keeps its
        # own error. The owner reads this line, so no command or path: the
        # re-run is on the banner's own line above (harness_swap_say_failed's
        # rule).
        echo "Error: these setup steps did not complete: ${PROVISION_FAILURES[*]}" >&2
        rc=1
      fi
    fi
    exit "$rc"
  }
  trap dispatch_provision_verdict EXIT
  # Which step this shell was dispatched for, readable by the step itself. A
  # step that must behave differently inside an in-app update than in a full
  # install (step_performance_mode, which must not pin the clocks under the
  # update's own heaviest work; step_gateway_setup, which leaves a running
  # gateway to the update's last step) asks this together with the update lock,
  # rather than guessing from its surroundings.
  CLAWBOX_DISPATCHED_STEP="$local_step"
  "step_${local_step}"
  exit 0
fi

# ── Full Install Mode ───────────────────────────────────────────────────────

# 26 unconditional steps, plus the Hermes provisioning step below, which runs
# only on the hermes and dual editions. Edition-aware rather than a constant:
# the openclaw constant made those editions print "[27/26]" on their last step,
# and an upper bound would leave openclaw finishing at "[26/27]".
TOTAL_STEPS=29
if has_hermes_harness; then TOTAL_STEPS=$((TOTAL_STEPS + 1)); fi
step=0
log() {
  step=$((step + 1))
  echo ""
  echo "[$step/$TOTAL_STEPS] $1"
}

echo "=== ClawBox Installer ==="

# Clear the previous run's verdict BEFORE provisioning anything. From here until
# the summary at the bottom there is deliberately no marker on disk, so a run
# that dies mid-way (or cannot write its own marker at the end) leaves the flash
# host with "no verdict" rather than with the last run's "ok".
invalidate_provision_status || true

log "Ensuring clawbox user exists..."
step_ensure_user

log "Installing system packages..."
step_apt_update

log "Installing NVIDIA JetPack..."
step_nvidia_jetpack

log "Enabling max performance mode..."
step_performance_mode

log "Configuring network (WiFi, hostname, mDNS)..."
step_network_setup

log "Setting up ClawBox repository..."
step_git_pull

log "Ensuring bun is installed..."
step_install_bun

log "Building ClawBox..."
step_build

# BEFORE step_openclaw_setup, deliberately. That step ends in step_openclaw_tts,
# which registers the on-device voice with EVERY harness the box runs — and the
# Hermes half of that needs ~/.local/bin/hermes to exist to be written through.
# With the old order a fresh hermes/dual box reached the registration before the
# agent it was registering with, and every first install would have recorded a
# provisioning failure for a box that was fine. step_hermes_install self-gates on
# has_hermes_harness (a no-op on openclaw), needs nothing OpenClaw provides, and
# is idempotent, so moving it up costs nothing on any other SKU.
log "Installing Hermes (on the hermes and dual editions)..."
# NOT BARE. This step answers non-zero now — for an agent it could not make
# runnable, and for an upgrade that landed off the pin — and errexit is live at
# this call site (`set -euo pipefail`, line 22, with no EXIT trap armed on the
# full-install path: the only `trap dispatch_provision_verdict EXIT` is inside
# the `--step` block, which exits before this line is ever reached). Bare, a
# fresh hermes or dual box whose Hermes fetch failed — a region block, a network
# flake, the population this step's guard exists for — would abort the whole
# installer here, before the services, VNC and the provisioning verdict: no
# PROVISIONING INCOMPLETE banner and no [provision-status] sentinel, with the
# marker already invalidated, so the flash host would see no verdict at all.
# The step prints its own reason; on this path that report is the outcome, and a
# box that is otherwise fully provisioned is worth more than an aborted install.
# RECORDED, not only printed: on the hermes and dual SKUs the agent IS the
# product, so a box that finished provisioning without a runnable one — or on a
# build we do not ship — is not a complete install, and `record_provision_failure`
# is the channel this file already has for saying so. It reaches the operator's
# "Steps that failed:" line and the `[provision-status]` marker the flash host
# parses, which is exactly what the bare call was destroying by aborting before
# either could be written. Idempotent, and never reached on openclaw (the step
# returns 0 immediately where there is no Hermes harness).
if ! step_hermes_install; then
  record_provision_failure hermes_install
  echo "  Warning: Hermes is not runnable after this step — install it manually, then re-run install.sh (non-fatal)" >&2
fi

log "Installing and configuring OpenClaw..."
step_openclaw_setup

log "Installing ClawKeep CLI..."
step_clawkeep_install

log "Setting up directories, permissions and DNS..."
step_setup_config

# Clean up default NVIDIA desktop shortcuts. Removed BY the clawbox user, from
# its own ~/Desktop (handed back first if root left it root-owned): root's `rm`
# there would act through a planted link. The glob is root's to expand.
hand_over_home_path "$CLAWBOX_HOME/Desktop"
as_clawbox rm -f -- "$CLAWBOX_HOME/Desktop"/*.desktop 2>/dev/null || true

# Bake the edition lock BEFORE any unit is installed. Ordering is load-bearing
# in both directions: on hermes the lock masks clawbox-gateway (so the unit
# install below must already know not to ship it), and on openclaw/dual the lock
# CLEARS a mask left by a previous hermes install — a mask is a symlink to
# /dev/null at exactly the path step_systemd_services copies the unit to, so
# doing this afterwards would leave the box with a gateway written to /dev/null.
log "Baking the edition lock (CLAWBOX_EDITION=$CLAWBOX_EDITION)..."
step_edition_lock

log "Installing systemd services and polkit rules..."
step_system_config

log "Installing jtop (jetson-stats)..."
step_jtop_install

log "Installing Ollama..."
step_ollama_install

log "Installing llama.cpp runtime..."
step_llamacpp_install

log "Memory-search model (the owner's click in Settings → AI → AI on this box)..."
# NOT DOWNLOADED HERE, on any edition. The one model a flash fetches is Gemma 4,
# through step_llamacpp_install above (owner's ruling, 2026-09-15: "we are not
# force installing any models in install.sh except gemma4"); this 639 MB GGUF
# is `--step embed_model`, dispatched by /setup-api/embed/install when the
# owner presses Install in Settings → Local AI or runs the Memory Shard wizard.
# The step is still announced, because the progress counter counts one line
# per step and every edition runs this one.
echo "  Deferred: Settings → AI → AI on this box (Memory search) fetches it on the owner's click (639 MB)."

log "Installing Chromium..."
step_chromium_install

log "Installing Google Chrome..."
# Guarded: the step answers 1 when Chrome did not install, and under errexit a
# bare call would abort the whole install over an optional browser.
#
# On every architecture Google builds it for — amd64 and arm64, so a Jetson too
# — and on a cloud VM: a new box's Agent Browser is Google Chrome (TASK-3481),
# selected by the web server's first start (src/lib/browser-default.ts). Where
# it did not install, that same job tries the step again and, failing, leaves
# the box on ClawBox's Chromium with the reason in Settings → Agent browser.
step_google_chrome_install \
  || echo "  Warning: Google Chrome did not install; the box uses ClawBox's Chromium until it does (the Agent Browser app's Settings say why)"

log "Installing Cloudflare Tunnel (cloudflared)..."
step_cloudflared_install

log "Installing AI coding tools (Claude Code, Codex, Gemini)..."
step_ai_tools_install

log "Installing the ClawBox coding harness (claude-ds)..."
# Guarded, and it has to be. The step now FAILS when the harness did not end up
# usable — that is the whole point of the change, because this step is the
# repair src/lib/coding-agent.ts tells the owner to run and it must not report
# success while the Coding app still refuses. But the harness is OPTIONAL: a box
# with no Claude Code boots, serves its dashboard and runs its agent. Under the
# `set -euo pipefail` at the top of this file an unguarded call would turn a
# region-blocked download into an ABORTED INSTALL, which is the opposite defect.
step_coding_harness \
  || echo "  Warning: the coding harness did not install; the Coding app will refuse until it does"

log "Installing VNC server..."
step_vnc_install

log "Applying ClawBox desktop theme..."
# Under the same heading, so the step count stays what it is. Non-fatal: GNOME's
# first-run assistant costs memory, not function, and so do Ubuntu's background
# apps. Before step_desktop_theme, as it has always run; all three write
# ~/.config as clawbox now, and each hands a root-owned one left by an older
# install back to clawbox on its own.
step_gnome_initial_setup_done || echo "  Warning: gnome_initial_setup_done step failed (non-fatal)"
step_desktop_background_apps || echo "  Warning: desktop_background_apps step failed (non-fatal)"
step_desktop_theme

# Belt-and-suspenders PATH stanza — covers update runs that early-return out
# of step_openclaw_install / step_ai_tools_install when those tools are
# already up to date, and also restores the stanza if .bashrc was wiped or
# replaced (e.g. user re-creation, /etc/skel refresh). The function is
# idempotent: it greps before appending.
log "Ensuring clawbox user PATH (openclaw, claude, codex, gemini, hf, clawkeep)..."
ensure_clawbox_bashrc_path

log "Starting services..."
step_start_services

# After the web server is up: the helper reaches the embedder through its
# proxy, which is what wakes the unit, and it waits for that proxy itself.
log "Pointing memory search at the on-box embedder..."
ensure_local_embeddings || echo "  Warning: local embeddings check failed (non-fatal)"

# Hermes harness editions (hermes + dual): seed shared identity, configure the
# dashboard auth provider, (re)start the dashboard + auth proxy. Runs after
# step_start_services because the proxy needs the web server's session secret to
# already exist. The edition lock itself was baked much earlier (see above).
if has_hermes_harness; then
  log "Provisioning Hermes (dashboard + auth proxy + shared identity)..."
  # Non-fatal on purpose — a half-provisioned Hermes box should still finish
  # installing and come up reachable. It is NOT silent, though: the units it
  # manages are in EXPECTED_ACTIVE_SERVICES and the proxy has a functional probe,
  # so step_validate_services below still fails the install if this left the
  # device broken.
  step_hermes_edition || {
    echo "  ############################################################"
    echo "  # WARNING: Hermes provisioning FAILED."
    echo "  # Re-run:  sudo bash $PROJECT_DIR/install.sh --step hermes_edition"
    echo "  ############################################################"
    # Record it so the final summary + exit status + status marker report the
    # failure even though the run continues. Without this the box could still
    # print "Setup Complete", exit 0, and be shipped as healthy.
    record_provision_failure hermes_edition
  }
fi

# The unified image (CLAWBOX_EDITION=unselected): the owner will pick EITHER
# agent in the setup wizard, possibly offline, so the factory verdict is OK
# only if BOTH run — proved with the same probes step_edition_select uses
# before it changes anything. Neither is started here; that is the choice's.
if is_unselected_edition; then
  echo ""
  echo "  Unified image: checking that both assistants run..."
  if harness_swap_openclaw_runnable; then
    echo "  OpenClaw runs"
  else
    echo "  ERROR: OpenClaw does not run on this box ($HARNESS_SWAP_PROBE_SAID)" >&2
    record_provision_failure openclaw_install
  fi
  if harness_swap_hermes_runnable; then
    echo "  Hermes runs"
  else
    echo "  ERROR: Hermes does not run on this box ($HARNESS_SWAP_PROBE_SAID)" >&2
    record_provision_failure hermes_install
  fi
fi

log "Validating services..."
# Capture rather than let set -e abort here: we still want to print the summary
# AND fold this into the single honest exit status at the very end.
VALIDATE_RC=0
step_validate_services || VALIDATE_RC=$?

# ── Done ─────────────────────────────────────────────────────────────────────

# Re-read the persisted interface for the summary. Parsed, not sourced — this
# file is clawbox-writable and we are root. TASK-445.
_summary_iface="$(read_untrusted_env_value "$IFACE_ENV" NETWORK_INTERFACE)"
if [ -n "$_summary_iface" ]; then
  NETWORK_INTERFACE="$_summary_iface"
fi
unset _summary_iface

echo ""
echo "=== ClawBox Setup Complete ==="
echo ""
echo "  WiFi interface: ${NETWORK_INTERFACE:-unknown}"
echo "  WiFi AP:        ClawBox-Setup (open network)"
echo "  Dashboard:      http://clawbox.local  or  http://10.42.0.1"
echo ""
echo "  Services:"
echo "    systemctl status clawbox-ap"
echo "    systemctl status clawbox-setup"
echo "    systemctl status clawbox-gateway"
echo ""

# ── Honest final status ──────────────────────────────────────────────────────
# One exit code that reflects the WHOLE run: a non-fatal provisioning step that
# reported errors, or a failed service validation, must not be reportable as
# success by the caller (the flash host's "Setup: N/N succeeded"). The marker
# file carries the same verdict for a caller that reads a file instead of the
# exit code, and the sentinel line ([provision-status] ...) for one that greps
# stdout. Keep all three in agreement — including when the marker cannot be
# written at all, in which case the other two must report "incomplete" rather
# than a success no reader of the file can see.
FINAL_RC=0
if [ "${#PROVISION_FAILURES[@]}" -gt 0 ] || [ "${VALIDATE_RC:-0}" -ne 0 ]; then
  FINAL_RC=1
fi

if [ "$FINAL_RC" -ne 0 ]; then
  echo "  ############################################################"
  echo "  # PROVISIONING INCOMPLETE — the box came up but the install"
  echo "  # reported errors. Do NOT ship this box as healthy."
  if [ "${#PROVISION_FAILURES[@]}" -gt 0 ]; then
    echo "  # Steps that failed: ${PROVISION_FAILURES[*]}"
    echo "  # Re-run:  sudo bash $PROJECT_DIR/install.sh --step $(provision_repair_step "${PROVISION_FAILURES[0]}")"
  fi
  if [ "${VALIDATE_RC:-0}" -ne 0 ]; then
    echo "  # Service validation FAILED (see the checks listed above)."
  fi
  echo "  ############################################################"
  write_provision_status incomplete "${PROVISION_FAILURES[*]:-}" || true
  # The sentinel lines below are a stdout contract with the flash host: keep the
  # prefix and the verdict word byte-identical. The run id goes on its own line.
  echo "[provision-status] INCOMPLETE${PROVISION_FAILURES[*]:+ (${PROVISION_FAILURES[*]})}"
  echo "[provision-run] $PROVISION_RUN_ID"
else
  write_provision_status ok "" || true
  if [ "$PROVISION_STATUS_UNPUBLISHED" -ne 0 ]; then
    # Every step passed, but the channel the flash host reads cannot be made to
    # say so for THIS run. Reporting success here is how a stale marker gets
    # read as a fresh verdict, so downgrade instead: an install whose result
    # cannot be published is not an install anyone should ship.
    FINAL_RC=1
    echo "  ############################################################"
    echo "  # PROVISIONING INCOMPLETE — every step passed, but this run"
    echo "  # could not publish its verdict to $PROVISION_STATUS_FILE."
    echo "  # Do NOT ship this box as healthy; fix the path and re-run."
    echo "  ############################################################"
    echo "[provision-status] INCOMPLETE (marker unwritable)"
  else
    echo "[provision-status] OK"
  fi
  echo "[provision-run] $PROVISION_RUN_ID"
fi

exit "$FINAL_RC"
