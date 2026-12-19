#!/usr/bin/env bash
# vm-ci.sh — the `nano-ci` verbs the on-device suite uses, for a ClawBox cloud
# VM reached over plain SSH instead of a nano-lab board (TASK-3414):
#   NANO_CI=scripts/nano-tests/vm-ci.sh bash scripts/nano-tests/run.sh <name>
# Verbs, with nano-ci's exit codes:
#   ssh <name> <cmd...>     run as clawbox         sudo <name> <cmd...>   run as root (bash -c)
#   scp <name> <src> <dst>  copy to the VM         health <name>          gateway+setup active and / answers
#   rebuild <name> <branch> [sha]  force-update + post_update (detached on the VM); exit 0, 3 or 4 as nano-ci
#   ip <name>               the VM's address       reserve|recycle|release|cleanup: no-ops (the VM is made and deleted by its caller)
#
# Nothing about a VM is written here; it all comes from the environment:
#   VM_CI_KEY          the SSH private key that root and clawbox accept (required)
#   NANO_IP            the VM's address (run.sh hands it to every test), else
#   VM_CI_STATE        a folder of <name>.host files ("<id> <address>"), one per standing VM
#   VM_CI_KNOWN_HOSTS  a known_hosts file: the VM's first host key is kept and a
#                      changed one refused (unset: host keys are not checked)
#   VM_CI_REPO_URL     the repository `rebuild` reads the branch's head from
#                      (default: the public ClawBox repository)
#   VM_CI_REBUILD_WAIT_S / VM_CI_POLL_S  how long `rebuild` waits for the VM
#                      (default 2700 s) and how often it asks (default 30 s)
# What it prints can hold the address (an ssh error names it): the workflow
# masks it and passes everything through scripts/public-hygiene.mjs.
set -uo pipefail
KEY=${VM_CI_KEY:-}
ST=${VM_CI_STATE:-}
REPO_URL=${VM_CI_REPO_URL:-https://github.com/ID-Robots/clawbox.git}
WAIT_S=${VM_CI_REBUILD_WAIT_S:-2700}
POLL_S=${VM_CI_POLL_S:-30}
if [ -n "${VM_CI_KNOWN_HOSTS:-}" ]; then
  HOSTKEYS=(-o "UserKnownHostsFile=$VM_CI_KNOWN_HOSTS" -o StrictHostKeyChecking=accept-new)
else
  HOSTKEYS=(-o UserKnownHostsFile=/dev/null -o StrictHostKeyChecking=no)
fi
SSHO=(-F /dev/null -i "$KEY" -o IdentitiesOnly=yes -o BatchMode=yes "${HOSTKEYS[@]}" -o LogLevel=ERROR -o ConnectTimeout=15 -o ServerAliveInterval=30)
ip_of() {
  [[ $1 =~ ^[A-Za-z0-9._-]+$ ]] || { echo "vm-ci: bad name" >&2; exit 2; }
  if [ -n "${NANO_IP:-}" ]; then printf '%s\n' "$NANO_IP"
  elif [ -n "$ST" ]; then awk '{print $2}' "$ST/$1.host" 2>/dev/null
  fi
}
need() {
  ip=$(ip_of "$1")
  [ -n "$ip" ] || { echo "vm-ci: no address for $1: set NANO_IP, or VM_CI_STATE to a folder with $1.host" >&2; exit 2; }
  [[ $ip =~ ^[A-Za-z0-9.:_-]+$ && $ip != -* ]] || { echo "vm-ci: the address of $1 is not an address" >&2; exit 2; }
  [ -n "$KEY" ] || { echo "vm-ci: VM_CI_KEY is not set (the SSH key the VM accepts)" >&2; exit 2; }
}
# The caller's command line is the VM shell's to expand, as `nano-ci ssh` hands it on.
# shellcheck disable=SC2029
bssh() { local s=$1; shift; need "$s"; ssh "${SSHO[@]}" "clawbox@$ip" "$@"; }
# shellcheck disable=SC2029
rssh() { local s=$1; shift; need "$s"; ssh "${SSHO[@]}" "root@$ip" "$@"; }
case "${1:-}" in
  ip) need "$2"; echo "$ip";;
  ssh) s=$2; shift 2; bssh "$s" "$@";;
  sudo) s=$2; shift 2; rssh "$s" "bash -c $(printf %q "$*")";;
  scp) need "$2"; scp "${SSHO[@]}" "$3" "clawbox@$ip:$4";;
  health)
    need "$2"
    # shellcheck disable=SC2016  # expanded on the VM
    st=$(bssh "$2" 'echo "gw=$(systemctl is-active clawbox-gateway) setup=$(systemctl is-active clawbox-setup) sha=$(cd ~/clawbox && git rev-parse --short HEAD)"' 2>/dev/null); echo "$st"
    echo "$st" | grep -q "gw=active setup=active" && curl -sf -m 10 -o /dev/null "http://$ip/" ;;
  rebuild)
    s=$2; br=$3; want=${4:-}
    [[ $br =~ ^[A-Za-z0-9._/-]+$ ]] || { echo "rebuild: bad branch" >&2; exit 2; }
    [ -n "$want" ] || want=$(bssh "$s" 'cat /tmp/nano-ci-want-sha 2>/dev/null' 2>/dev/null | tr -d '[:space:]')
    [ -z "$want" ] || { [ "${#want}" -eq 40 ] && [[ $want =~ ^[0-9a-f]+$ ]]; } || { echo "rebuild: sha must be 40 hex" >&2; exit 2; }
    head_now() { bssh "$s" 'git -C /home/clawbox/clawbox rev-parse HEAD' 2>/dev/null | tail -n 1 | tr -d '[:space:]'; }
    rssh "$s" "rm -f /tmp/rebuild-box.out /tmp/rebuild-box.done; cat > /tmp/rebuild-box.sh <<INNER
cd /home/clawbox/clawbox || exit 9
echo \"=== BEFORE \\\$(git -C /home/clawbox/clawbox rev-parse HEAD)\"
env CLAWBOX_BRANCH=$br bash scripts/force-update.sh; rc=\\\$?; echo \"force-update rc=\\\$rc\"; [ \\\$rc -eq 0 ] || exit \\\$rc
bash /home/clawbox/clawbox/install.sh --step post_update; rc=\\\$?; echo \"post_update rc=\\\$rc\"; [ \\\$rc -eq 0 ] || exit \\\$rc
echo \"=== DONE \\\$(date -Is)\"
INNER
setsid nohup bash -c 'bash /tmp/rebuild-box.sh; echo \$? > /tmp/rebuild-box.done' > /tmp/rebuild-box.out 2>&1 < /dev/null &"
    deadline=$(( $(date +%s) + WAIT_S )); rc=1
    while [ "$(date +%s)" -lt "$deadline" ]; do
      sleep "$POLL_S"
      d=$(rssh "$s" 'cat /tmp/rebuild-box.done 2>/dev/null' 2>/dev/null | tr -d '[:space:]')
      [ -n "$d" ] && { rc=$d; break; }
    done
    rssh "$s" 'grep -E "^(===|force-update rc|post_update rc)" /tmp/rebuild-box.out | tail -8' 2>/dev/null | sed 's/^/[nano-ci] /'
    [ -n "$want" ] || exit "$rc"
    h=$(head_now)
    # Only a rebuild that finished with 0 says anything about the commit.
    if [ "$rc" = 0 ] && [ "$h" = "$want" ]; then echo "[nano-ci] board runs the commit under test ${want:0:12}"; exit 0; fi
    remote=$(git ls-remote "$REPO_URL" "refs/heads/$br" 2>/dev/null | cut -f1)
    if [ "$rc" = 0 ] && [ -n "$h" ] && [ "$h" = "$remote" ] && [ "$remote" != "$want" ]; then echo "[nano-ci] $br moved on to ${remote:0:12}; board is on the new head"; exit 4; fi
    echo "[nano-ci] board at ${h:-?} (rc=$rc), wanted $want"; exit 3;;
  reserve|recycle|release|cleanup) exit 0;;
  *) sed -n '2,9p' "$0"; exit 2;;
esac
