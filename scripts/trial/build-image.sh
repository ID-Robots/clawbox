#!/usr/bin/env bash
# Turn a fresh Ubuntu 22.04 cloud VM into the ClawBox trial base image
# (TASK-3117, epic TASK-3116).
#
#   curl -fsSLO https://raw.githubusercontent.com/ID-Robots/clawbox/<branch>/scripts/trial/build-image.sh
#   sudo bash build-image.sh --branch <branch>
#
# It:
#   1. installs ClawBox from <branch> as a cloud VM (install.sh with
#      /etc/clawbox/cloud-vm.env), the edition locked to OpenClaw;
#   2. completes first setup with a random password nobody keeps, Google
#      Chrome selected as the box's browser;
#   3. leaves ClawBox AI unset;
#   4. installs the trial units (the clone first-boot step, the pool agent,
#      the drop-in that points ClawBox AI at the trial's portal);
#   5. cleans the VM for a snapshot (the assistant's workspace left fresh, so
#      a clone's first chat is its introduction) and powers it off.
# Snapshot the powered-off VM; do not start it again before the snapshot.
#
# Options:
#   --branch <name>    the ClawBox branch to install (required)
#   --repo <url>       the repository (default: the public ClawBox repository)
#   --keep-ssh-keys    keep root's and clawbox's authorized_keys in the image
#                      (default: removed, so no builder's key reaches a trial VM)
#   --no-poweroff      clean up but leave the VM running
set -euo pipefail

REPO_URL="https://github.com/ID-Robots/clawbox.git"
BRANCH=""
KEEP_SSH_KEYS=0
POWEROFF=1
CLAWBOX_USER=clawbox
CLAWBOX_HOME=/home/clawbox
PROJECT_DIR="$CLAWBOX_HOME/clawbox"
TRIAL_LIBEXEC=/usr/local/libexec/clawbox/trial
ROOT_EXEC_MIRROR=/var/lib/clawbox/root-exec-mirror
# Sorts ahead of the distribution's 90-systemd.preset: the first match wins.
CLONE_PRESET=/etc/systemd/system-preset/40-clawbox-trial-image.preset

say() { echo "[build-image] $*"; }
die() { echo "[build-image] Error: $*" >&2; exit 1; }
usage() { sed -n '2,24p' "$0" | sed 's/^# \{0,1\}//'; }
as_clawbox() { runuser -u "$CLAWBOX_USER" -- "$@"; }
# Every clone's first update runs `git fetch origin` in this checkout. A cut
# history without a shallow marker (a clone from a mirror of a shallow
# checkout) failed every one of them ("pack has 2 unresolved deltas"), so the
# image is not made unless the history is whole and origin answers clawbox.
verify_checkout() {
  local url
  [ "$(as_clawbox git -C "$PROJECT_DIR" rev-parse --is-shallow-repository)" = false ] \
    || die "the checkout is shallow: build from a full clone"
  as_clawbox git -C "$PROJECT_DIR" fsck --connectivity-only --no-progress >/dev/null \
    || die "git fsck --connectivity-only failed: the checkout's history is cut (a clone of a shallow checkout?); build from a full clone"
  url=$(as_clawbox git -C "$PROJECT_DIR" remote get-url origin) || die "the checkout has no origin"
  as_clawbox git -C "$PROJECT_DIR" fetch origin --quiet \
    || die "git fetch origin ($url) failed as $CLAWBOX_USER: every clone's update would fail the same way"
  say "The checkout's history is whole and git fetch origin ($url) works"
}
# The owner's first chat on a clone is the assistant's introduction (TASK-3480):
# what to call it, its vibe, the owner's name. gateway-pre-start.sh seeds that
# ritual (config/clawbox-bootstrap.md) only into a workspace that holds none of
# what a first turn creates, and keeps it on a trial VM although setup is
# complete. The build's own gateway starts may have seeded it, retired it or
# left OpenClaw's templates there: all of that goes, so the clone's first
# gateway start seeds it afresh. Nobody has chatted on the build VM, so none of
# it is anyone's. The rest of the workspace (skills, scripts, CLAWBOX.md) stays.
fresh_first_chat_workspace() {
  local ws="$CLAWBOX_HOME/.openclaw/workspace"
  [ -d "$ws" ] || return 0
  as_clawbox rm -rf -- "$ws/BOOTSTRAP.md" "$ws/USER.md" "$ws/IDENTITY.md" "$ws/SOUL.md" \
    "$ws/AGENTS.md" "$ws/MEMORY.md" "$ws/memory" "$ws/.clawbox-retired" \
    || die "could not empty the workspace for the first chat ($ws)"
  say "The workspace is fresh: the first chat on a clone asks the owner's questions"
}

# A trial's Coding Agent runs Claude Code through claude-ds, and the quick
# tunnel is the VM's only way in: an image made without one of them starts
# every clone broken (an image without Claude Code had a Coding Agent that could
# not start). Checked before step 5, so nothing is wiped and nothing powers off.
verify_tools() {
  local -a missing=()
  runuser -l "$CLAWBOX_USER" -c 'command -v claude' >/dev/null 2>&1 \
    || missing+=("claude (not found by $CLAWBOX_USER's login shell)")
  [ -x "$CLAWBOX_HOME/.local/bin/claude-ds" ] || missing+=("$CLAWBOX_HOME/.local/bin/claude-ds")
  [ -x /usr/local/bin/cloudflared ] || missing+=("/usr/local/bin/cloudflared")
  [ "${#missing[@]}" -eq 0 ] \
    || die "missing: ${missing[*]}. Not cleaned and not powered off: do not snapshot this VM; fix the install (sudo bash $PROJECT_DIR/install.sh --step coding_harness, or --step cloudflared_install) and run this script again"
  say "Claude Code, claude-ds and cloudflared are installed"
}

# A boot systemd takes for the first one enables every unit no preset disables
# (Ubuntu ships no "disable *"). The image's empty /etc/machine-id does not make
# one (machine-id(5): only a missing or "uninitialized" one does), but a clone
# whose machine id is lost on the way, or an image cleaned to "uninitialized",
# would bring back every unit the image leaves off. One "disable" line for each
# unit file that is disabled here keeps them all off then; a first boot only
# enables (preset-all in enable-only mode), so nothing that is on goes off.
write_clone_preset() {
  install -d -m 0755 "$(dirname "$CLONE_PRESET")"
  systemctl list-unit-files --state=disabled --no-legend \
    | awk '$2 == "disabled" { print "disable " $1 }' > "$CLONE_PRESET.tmp" \
    || die "could not list the disabled unit files. Not cleaned and not powered off: do not snapshot this VM"
  chmod 0644 "$CLONE_PRESET.tmp"
  mv -f "$CLONE_PRESET.tmp" "$CLONE_PRESET"
  say "$(wc -l < "$CLONE_PRESET") unit file(s) off in the image stay off on a clone ($CLONE_PRESET)"
}

# Google Chrome as the trial's browser (TASK-3481), the pick a new box's web
# server makes itself (src/lib/browser-default.ts) — made here, not left to the
# image's own short web-server run, which may or may not have got to it before
# the stop: the launch env file names Chrome, and BROWSER_DEFAULT is the record
# data/config.json keeps under browser_default_choice, so no clone decides
# again. No Chrome (install.sh's step only warned) is loud, never fatal: the
# record says why, and every clone stays on ClawBox's Chromium with that reason
# in Settings → Agent browser. Run with the web server stopped.
GOOGLE_CHROME=/opt/google/chrome/chrome
BROWSER_ENV="$CLAWBOX_HOME/.cache/clawbox/browser.env"
BROWSER_DEFAULT=""
select_google_chrome() {
  local version reason executable=""
  version=$(as_clawbox "$GOOGLE_CHROME" --version 2>/dev/null || true)
  case "$version" in
    *"for Testing"*) reason="the trial image has no Google Chrome, only Chrome for Testing" ;;
    "Google Chrome "[0-9]*)
      if as_clawbox python3 - "$BROWSER_ENV" "$GOOGLE_CHROME" <<'PY'
import os, re, sys, tempfile
path, chrome = sys.argv[1], sys.argv[2]
try:
    with open(path) as f:
        lines = f.read().splitlines()
except FileNotFoundError:
    lines = []
key = re.compile(r"^\s*(?:export\s+)?CLAWBOX_BROWSER_EXECUTABLE=")
lines = [line for line in lines if not key.match(line)]
lines.append("CLAWBOX_BROWSER_EXECUTABLE='%s'" % chrome)
os.makedirs(os.path.dirname(path), exist_ok=True)
fd, tmp = tempfile.mkstemp(dir=os.path.dirname(path), prefix=".browser.env.")
with os.fdopen(fd, "w") as f:
    f.write("\n".join(lines) + "\n")
os.chmod(tmp, 0o600)
os.replace(tmp, path)
PY
      then
        BROWSER_DEFAULT="{\"outcome\": \"selected\", \"executable\": \"$GOOGLE_CHROME\"}"
        say "Google Chrome is the browser: $version"
        return 0
      fi
      reason="the trial image could not select Google Chrome"
      # Chrome is here: Settings keeps this reason once it is installed.
      executable="$GOOGLE_CHROME"
      ;;
    *) reason="Google Chrome was not installed when this trial image was built" ;;
  esac
  BROWSER_DEFAULT="{\"outcome\": \"failed\", \"reason\": \"$reason.\"${executable:+, \"executable\": \"$executable\"}}"
  say "WARN: ************************************************************"
  say "WARN: $reason: every clone stays on ClawBox's Chromium."
  say "WARN: Rebuild the image once install.sh's google_chrome_install step works."
  say "WARN: ************************************************************"
}

while [ $# -gt 0 ]; do
  case "$1" in
    --branch) [ $# -ge 2 ] || die "--branch needs a value"; BRANCH="$2"; shift 2 ;;
    --repo) [ $# -ge 2 ] || die "--repo needs a value"; REPO_URL="$2"; shift 2 ;;
    --keep-ssh-keys) KEEP_SSH_KEYS=1; shift ;;
    --no-poweroff) POWEROFF=0; shift ;;
    -h|--help) usage; exit 0 ;;
    *) die "unknown option: $1 (see --help)" ;;
  esac
done

[ "$(id -u)" -eq 0 ] || die "run it as root (sudo bash $0 --branch <branch>)"
[ -n "$BRANCH" ] || die "--branch is required"
case "$BRANCH" in -*|*..*|*[!A-Za-z0-9._/-]*) die "not a branch name: $BRANCH" ;; esac
[ ! -f /etc/nv_tegra_release ] || die "this is a Jetson; the trial image is built on a cloud VM"
[ ! -f /etc/clawbox/trial.env ] || die "this VM already is a trial VM (/etc/clawbox/trial.env); build on a fresh one"
# shellcheck disable=SC1091
. /etc/os-release
[ "${ID:-}" = ubuntu ] || die "Ubuntu is required (found ${ID:-unknown})"
[ "${VERSION_ID:-}" = "22.04" ] || say "WARN: built and tested on Ubuntu 22.04, this is ${VERSION_ID:-unknown}"

say "1/5 Installing ClawBox from '$BRANCH' as a cloud VM"
export DEBIAN_FRONTEND=noninteractive
apt-get update -qq
apt-get install -y -qq git curl ca-certificates
install -d -m 0755 /etc/clawbox
# NETWORK_INTERFACE names no device on a VM: the WiFi and setup-AP code has no
# radio to act on, and must never act on the VM's only network interface.
printf 'CLAWBOX_CLOUD_VM=1\nNETWORK_INTERFACE=wlan0\n' > /etc/clawbox/cloud-vm.env.tmp
chmod 0644 /etc/clawbox/cloud-vm.env.tmp
mv -f /etc/clawbox/cloud-vm.env.tmp /etc/clawbox/cloud-vm.env
id -u "$CLAWBOX_USER" >/dev/null 2>&1 || useradd -m -s /bin/bash "$CLAWBOX_USER"
if [ ! -d "$PROJECT_DIR/.git" ]; then
  as_clawbox git clone --branch "$BRANCH" "$REPO_URL" "$PROJECT_DIR"
fi
# install.sh hard-syncs the checkout to origin/<branch> and re-execs that copy.
(cd "$PROJECT_DIR" && CLAWBOX_BRANCH="$BRANCH" CLAWBOX_EDITION=openclaw bash install.sh)
grep -qx 'CLAWBOX_EDITION=openclaw' /etc/clawbox/edition.env || die "the edition lock does not say openclaw"
COMMIT=$(as_clawbox git -C "$PROJECT_DIR" rev-parse HEAD)

say "2/5 Completing first setup with a random password nobody keeps"
PASSWORD=$(head -c 48 /dev/urandom | base64 | tr -dc 'A-Za-z0-9' | head -c 32)
[ "${#PASSWORD}" -ge 24 ] || die "could not make a random password"
printf '%s:%s\n' "$CLAWBOX_USER" "$PASSWORD" | chpasswd
unset PASSWORD
# The web server keeps data/config.json in memory: stopped while it is edited.
systemctl stop clawbox-setup.service
select_google_chrome
say "3/5 ClawBox AI stays unset"
as_clawbox python3 - "$PROJECT_DIR/data/config.json" "$PROJECT_DIR/src/lib/whats-new.ts" "$BROWSER_DEFAULT" <<'PY'
import datetime, json, os, re, sys, tempfile
path = sys.argv[1]
try:
    with open(path) as f:
        cfg = json.load(f)
except FileNotFoundError:
    cfg = {}
now = datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%S.000Z")
# No setup_completed_at: the image's day is not the day of the clone somebody gets (Settings -> About shows it).
cfg.update(setup_complete=True, password_configured=True, password_configured_at=now)
# A trial is not asked to update (it still can, from Settings -> System Update):
# no weekly update notice; and the What's new card is not shown over its first desktop.
m = re.search(r'WHATS_NEW_RELEASE = "([^"]+)"', open(sys.argv[2]).read())
if not m:
    sys.exit("WHATS_NEW_RELEASE not found in " + sys.argv[2])
cfg.update(update_weekly_check=False, whats_new_dismissed=m.group(1))
# The browser decided above (select_google_chrome): no clone's web server decides again.
cfg["browser_default_choice"] = dict(json.loads(sys.argv[3]), at=now)
for key in ("setup_progress_step", "clawai_token", "clawai_tier", "clawai_plan_tier", "subscription_link_token", "setup_completed_at"):
    cfg.pop(key, None)
os.makedirs(os.path.dirname(path), exist_ok=True)
fd, tmp = tempfile.mkstemp(dir=os.path.dirname(path), prefix=".config.json.")
with os.fdopen(fd, "w") as f:
    json.dump(cfg, f, indent=2)
os.chmod(tmp, 0o600)
os.replace(tmp, path)
PY
as_clawbox rm -f -- "$PROJECT_DIR/data/clawai-connect-state.json"
# install.sh pinned the build branch as the update channel: the image follows
# the release channel instead, never a feature branch.
printf 'main\n' | as_clawbox sh -c 'cat > "$1.tmp" && mv -f "$1.tmp" "$1"' sh "$PROJECT_DIR/.update-branch"

say "4/5 Installing the trial units"
# From the root-owned mirror install.sh staged, the copy root may run.
src="$ROOT_EXEC_MIRROR"
[ -f "$src/scripts/trial/clone-firstboot.sh" ] || src="$PROJECT_DIR"
install -d -m 0755 "$TRIAL_LIBEXEC"
install -o root -g root -m 0755 "$src/scripts/trial/clone-firstboot.sh" "$TRIAL_LIBEXEC/clone-firstboot.sh"
install -o root -g root -m 0644 "$src/scripts/trial/clawbox-trial-firstboot.service" /etc/systemd/system/clawbox-trial-firstboot.service
install -o root -g root -m 0644 "$src/scripts/trial/pool-agent.mjs" "$TRIAL_LIBEXEC/pool-agent.mjs"
install -o root -g root -m 0644 "$src/scripts/trial/clawbox-trial-pool.service" /etc/systemd/system/clawbox-trial-pool.service
install -o root -g root -m 0644 "$src/scripts/trial/clawbox-trial-pool.path" /etc/systemd/system/clawbox-trial-pool.path
for unit in clawbox-setup clawbox-gateway; do
  install -d -m 0755 "/etc/systemd/system/$unit.service.d"
  install -o root -g root -m 0644 "$src/scripts/trial/clawbox-trial-clawai.conf" "/etc/systemd/system/$unit.service.d/clawbox-trial-clawai.conf"
done
printf 'TRIAL_IMAGE_BRANCH=%s\nTRIAL_IMAGE_COMMIT=%s\nTRIAL_IMAGE_BUILT_AT=%s\n' \
  "$BRANCH" "$COMMIT" "$(date -u +%Y-%m-%dT%H:%M:%SZ)" > /etc/clawbox/trial-image
chmod 0644 /etc/clawbox/trial-image
systemctl daemon-reload
systemctl enable clawbox-trial-firstboot.service clawbox-trial-pool.path

verify_checkout
verify_tools

say "5/5 Cleaning the VM for its snapshot"
write_clone_preset
# Timers first, so nothing starts a unit again while the secrets go.
systemctl stop 'clawbox-*.timer' >/dev/null 2>&1 || true
systemctl stop 'clawbox-*.service' >/dev/null 2>&1 || true
"$TRIAL_LIBEXEC/clone-firstboot.sh" --wipe
fresh_first_chat_workspace
rm -f /etc/ssh/ssh_host_*
if [ "$KEEP_SSH_KEYS" -eq 0 ]; then
  rm -f /root/.ssh/authorized_keys
  as_clawbox rm -f -- "$CLAWBOX_HOME/.ssh/authorized_keys" || true
fi
if command -v cloud-init >/dev/null 2>&1; then cloud-init clean --logs >/dev/null 2>&1 || true; fi
: > /etc/machine-id
# systemd-random-seed saves a new seed when it is stopped, which the poweroff
# would do after this cleanup: stopped now (its save goes with the file), so
# the image carries no seed for every clone to start from.
systemctl stop systemd-random-seed.service >/dev/null 2>&1 || true
rm -f /var/lib/dbus/machine-id /var/lib/systemd/random-seed
journalctl --rotate >/dev/null 2>&1 || true
journalctl --vacuum-time=1s >/dev/null 2>&1 || true
apt-get clean
rm -f /root/.bash_history
as_clawbox rm -f -- "$CLAWBOX_HOME/.bash_history" || true
sync
say "Done: ClawBox $COMMIT ($BRANCH), OpenClaw, first setup complete, ClawBox AI unset."
case "$BROWSER_DEFAULT" in
  *'"selected"'*) say "Google Chrome is the trial's browser." ;;
  *) say "WARN: NO Google Chrome in this image: every clone runs on ClawBox's Chromium (see the warning above)." ;;
esac
if [ "$POWEROFF" -eq 1 ]; then
  say "Powering off. Snapshot this VM now; do not start it again before the snapshot."
  systemctl poweroff
else
  say "Power the VM off (do not reboot it) and snapshot it."
fi
