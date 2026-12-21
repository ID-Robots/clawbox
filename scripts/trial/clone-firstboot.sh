#!/usr/bin/env bash
# ClawBox trial image (TASK-3117): every clone of the image gets its own
# identity before any ClawBox service starts.
#
# Installed root-owned by scripts/trial/build-image.sh as
# /usr/local/libexec/clawbox/trial/clone-firstboot.sh and run by
# clawbox-trial-firstboot.service at every boot of a trial image. It acts only
# when this machine is not the one the per-machine secrets were made for: the
# machine id and the cloud instance id are recorded after each regeneration,
# and a clone differs in both (the image's /etc/machine-id is empty, and the
# cloud gives every server its own instance id).
#
#   clone-firstboot.sh          at boot: regenerate when this is another machine
#   clone-firstboot.sh --wipe   build-image.sh's snapshot cleanup: remove them
#
# Regenerated: /etc/machine-id (when the cloud says this is a new instance but
# the id is still the recorded one), the SSH host keys (when missing or still
# the recorded machine's), and ClawBox's own secrets, which their owners mint
# again on the next start: the session secret, the MCP / local-AI / internal
# tokens, the device id, the tunnel records, the gateway user relay's device
# key, the OpenClaw gateway token (gateway-pre-start.sh mints a new one),
# OpenClaw's device identity together with the shared state database it is
# bound to (the gateway bootstraps both again on its next start), the
# ClawBox Vault's key (the vault initialises a new store on its next start),
# OpenClaw's config-journal fingerprint key, the box browser's profile and
# the Next.js / Chrome for Testing / Google Chrome install ids. The browser
# the image selected (~/.cache/clawbox/browser.env) is kept.
set -euo pipefail

CLAWBOX_USER=clawbox
CLAWBOX_HOME=/home/clawbox
PROJECT_DIR="$CLAWBOX_HOME/clawbox"
IDENTITY_FILE=/var/lib/clawbox/trial-clone-identity
INSTANCE_ID_FILE=/var/lib/cloud/data/instance-id
SSH_KEY_PUB=/etc/ssh/ssh_host_ed25519_key.pub

log() { echo "[trial-firstboot] $*"; }

# As the account that owns the tree: a root rm or rewrite under a directory
# clawbox can write would follow any link put there.
as_clawbox() { runuser -u "$CLAWBOX_USER" -- "$@"; }

machine_id() { tr -d '[:space:]' < /etc/machine-id 2>/dev/null || true; }
instance_id() { tr -d '[:space:]' < "$INSTANCE_ID_FILE" 2>/dev/null || true; }
ssh_fingerprint() { ssh-keygen -lf "$SSH_KEY_PUB" 2>/dev/null | awk '{print $2}' || true; }

# Every removal is required: one that fails fails the cleanup (the caller
# records no identity and the next boot tries again; build-image.sh stops).
# rm -f / rm -rf succeed for what is already gone, so a retry passes.
wipe_clawbox_secrets() {
  id -u "$CLAWBOX_USER" >/dev/null 2>&1 || return 0
  local data="$PROJECT_DIR/data"
  if [ -d "$data" ]; then
    as_clawbox rm -f -- \
      "$data/.session-secret" \
      "$data/.mcp-token" \
      "$data/.mcp-run-token" \
      "$data"/.mcp-run-token.* \
      "$data/.local-ai-token" \
      "$data/internal-token.env" \
      "$data/.gateway-user-relay-device.json" \
      "$data/.chpasswd-input" \
      "$data/cloudflared/device-id" \
      "$data/cloudflared/tunnel.url" \
      "$data/cloudflared/named-tunnel" \
      "$data/cloudflared/named-refused" \
      "$data/tunnel-url.txt" \
      "$data/tunnel.pid" \
      "$data/tunnel-state.json" \
      "$data/clawai-connect-state.json" || { log "ERROR: per-machine data was not removed"; return 1; }
  fi
  # The vault holds no owner data yet; its GnuPG key is per machine.
  as_clawbox rm -rf -- "$CLAWBOX_HOME/.clawbox-vault" || { log "ERROR: per-machine data was not removed"; return 1; }
  # OpenClaw's device identity (its private key), device tokens and native
  # socket secret live in client/credentials.sqlite, whose migration receipt is
  # bound to the shared state database (state/openclaw.sqlite). The two go
  # together, or the gateway refuses to start ("Local credentials are
  # missing", maintenance_required) and doctor --fix cannot rebind them on
  # SQLite. With both gone the gateway's next start bootstraps a fresh shared
  # database and binds a new credential store with a new identity to it
  # (proved on OpenClaw 2026.12.2). The image's shared database holds no owner
  # data (its plugin index is rebuilt from the manifests). Doctor's update
  # captures of the image's state go too: they belong to the removed pair.
  as_clawbox rm -f -- \
    "$CLAWBOX_HOME/.openclaw/client/credentials.sqlite" \
    "$CLAWBOX_HOME/.openclaw/client/credentials.sqlite-journal" \
    "$CLAWBOX_HOME/.openclaw/client/credentials.sqlite-wal" \
    "$CLAWBOX_HOME/.openclaw/client/credentials.sqlite-shm" \
    "$CLAWBOX_HOME/.openclaw/state/openclaw.sqlite" \
    "$CLAWBOX_HOME/.openclaw/state/openclaw.sqlite-journal" \
    "$CLAWBOX_HOME/.openclaw/state/openclaw.sqlite-wal" \
    "$CLAWBOX_HOME/.openclaw/state/openclaw.sqlite-shm" \
    "$CLAWBOX_HOME/.openclaw/state/openclaw.sqlite.seal" || { log "ERROR: per-machine data was not removed"; return 1; }
  as_clawbox rm -rf -- "$CLAWBOX_HOME/.openclaw.update-captures" || { log "ERROR: per-machine data was not removed"; return 1; }
  # Per-install ids and keys their owners mint again when missing: OpenClaw's
  # config-journal HMAC key, the box browser's profile (launch-browser.sh makes
  # a new one; it holds no owner data yet), Next.js' anonymous telemetry id and
  # the crash-report client ids of Chrome for Testing and of Google Chrome, the
  # image's browser (TASK-3481), each in its own default config directory.
  as_clawbox rm -f -- "$CLAWBOX_HOME/.openclaw/config-journal-fingerprint.key" \
    "$CLAWBOX_HOME/.config/nextjs-nodejs/config.json" || { log "ERROR: per-machine data was not removed"; return 1; }
  as_clawbox rm -rf -- "$CLAWBOX_HOME/.config/clawbox-browser" \
    "$CLAWBOX_HOME/.cache/clawbox-browser" \
    "$CLAWBOX_HOME/.config/google-chrome-for-testing" \
    "$CLAWBOX_HOME/.config/google-chrome" || { log "ERROR: per-machine data was not removed"; return 1; }
  # The gateway token: gateway-pre-start.sh mints a strong one when it is
  # absent. Out of OpenClaw's own copies of the file too (.bak*, .last-good),
  # so no restore can bring the image's token back. Required: a token left
  # behind fails the cleanup (the caller records no identity, and the next
  # boot tries again; build-image.sh stops).
  as_clawbox python3 - "$CLAWBOX_HOME/.openclaw" <<'PY' || { log "ERROR: the gateway token was not removed"; return 1; }
import glob, json, os, sys, tempfile
home = sys.argv[1]
paths = [os.path.join(home, "openclaw.json")] + sorted(glob.glob(os.path.join(home, "openclaw.json.bak*"))) \
    + [os.path.join(home, "openclaw.json.last-good")]
left = []
for path in paths:
    if os.path.islink(path):
        # Not followed, and not taken as clean: a link here is not the image's.
        left.append(path)
        continue
    if not os.path.isfile(path):
        continue
    text = None
    try:
        with open(path) as f:
            text = f.read()
        cfg = json.loads(text)
    except (OSError, ValueError):
        # Unreadable, or not JSON: taken as clean only when it cannot hold a token.
        if text is None or "token" in text:
            left.append(path)
        continue
    auth = (cfg.get("gateway") or {}).get("auth") if isinstance(cfg, dict) else None
    if not isinstance(auth, dict) or "token" not in auth:
        continue
    del auth["token"]
    mode = os.stat(path).st_mode & 0o777
    fd, tmp = tempfile.mkstemp(dir=home, prefix=".openclaw.json.")
    with os.fdopen(fd, "w") as f:
        json.dump(cfg, f, indent=2)
        f.write("\n")
    os.chmod(tmp, mode)
    os.replace(tmp, path)
if left:
    sys.exit("could not clean %d file(s)" % len(left))
PY
}

if [ "${1:-}" = "--wipe" ]; then
  wipe_clawbox_secrets || exit 1
  rm -f "$IDENTITY_FILE"
  log "per-machine secrets removed for the snapshot"
  exit 0
fi

mid=$(machine_id)
iid=$(instance_id)
recorded_mid="" recorded_iid="" recorded_ssh=""
if [ -f "$IDENTITY_FILE" ]; then
  read -r recorded_mid recorded_iid recorded_ssh < "$IDENTITY_FILE" || true
fi
if [ -n "$recorded_mid" ] && [ "$mid" = "$recorded_mid" ] && [ "${iid:-none}" = "$recorded_iid" ]; then
  exit 0
fi

log "a new machine: giving it its own identity"
# The image's /etc/machine-id is empty, so systemd gave this boot a new one. A
# clone of an image that was booted again after its cleanup carries that boot's
# id instead; the cloud's instance id is what tells the clone apart then.
if [ -n "$mid" ] && [ "$mid" = "$recorded_mid" ] && [ -n "$iid" ] && [ "$iid" != "$recorded_iid" ]; then
  if rm -f /etc/machine-id && systemd-machine-id-setup >/dev/null; then
    mid=$(machine_id)
    log "new machine id"
  else
    log "WARN: the machine id could not be replaced"
  fi
fi
if [ -d /var/lib/dbus ]; then ln -sf /etc/machine-id /var/lib/dbus/machine-id || true; fi

# cloud-init gives a new instance its own SSH host keys when it runs first; the
# ones left are regenerated only when missing or still the recorded machine's.
current_ssh=$(ssh_fingerprint)
if [ -z "$current_ssh" ] || [ "$current_ssh" = "$recorded_ssh" ]; then
  rm -f /etc/ssh/ssh_host_*
  if ssh-keygen -A >/dev/null; then log "new SSH host keys"; else log "WARN: ssh-keygen -A failed"; fi
  current_ssh=$(ssh_fingerprint)
fi

# A random seed the image still carried (one booted again after its cleanup)
# is every clone's: this machine saves its own from the kernel's pool now.
if [ -e /var/lib/systemd/random-seed ]; then
  rm -f /var/lib/systemd/random-seed
  seed_tool=/usr/lib/systemd/systemd-random-seed
  [ -x "$seed_tool" ] || seed_tool=/lib/systemd/systemd-random-seed
  if [ -x "$seed_tool" ] && "$seed_tool" save; then log "new random seed"; else log "WARN: the random seed was not saved again"; fi
fi

if ! wipe_clawbox_secrets; then
  # Not recorded: this machine is not done, and its next boot cleans again.
  # Nothing else waits on this unit's success (ordering only).
  log "the ClawBox cleanup failed; this machine's identity is not recorded"
  exit 1
fi
log "ClawBox secrets removed; their owners mint new ones on start"

install -d -m 0755 "$(dirname "$IDENTITY_FILE")"
printf '%s %s %s\n' "${mid:-none}" "${iid:-none}" "${current_ssh:-none}" > "$IDENTITY_FILE.tmp"
chmod 0644 "$IDENTITY_FILE.tmp"
mv -f "$IDENTITY_FILE.tmp" "$IDENTITY_FILE"
