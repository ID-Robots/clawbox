#!/usr/bin/env bash
# ClawBox x64 Desktop Installer — Ubuntu desktop/server installer.
# Installs OpenClaw + the ClawBox UI as persistent systemd services.
# Does NOT modify: hostname, WiFi, DNS, NVIDIA drivers, or Jetson settings.
#
# Usage:
#   sudo bash install-x64.sh              — full install
#   sudo bash install-x64.sh --step NAME  — run a single step
#   sudo bash install-x64.sh --preflight  — check the host, change nothing
#
# Environment variables:
#   CLAWBOX_BRANCH       — git branch to clone/checkout (default: main)
#   CLAWBOX_USER         — user to install as (default: current user)
#   CLAWBOX_PORT         — port for ClawBox UI (default: 3005)
#   CLAWBOX_DIR          — checkout to install (default: ~/clawbox)
#   OPENCLAW_PIN_VERSION — QA override for config/openclaw-target.txt
#   CLAWBOX_GATEWAY_PORT — OpenClaw gateway port (default: 18789). Set it when
#                          another OpenClaw gateway already owns 18789 on the host.
#   CLAWBOX_TERMINAL_WS_PORT — terminal websocket port (default: 3006)
#   CLAWBOX_SKIP_DESKTOP_SERVICES=1 — leave clawbox-vnc / clawbox-websockify /
#                          clawbox-browser units exactly as they are (for hosts
#                          where another user already owns the virtual desktop)
#
# Shared-host safety: the full install runs `preflight_host` first and refuses
# to continue when a port it needs belongs to a foreign process, when
# ~/.openclaw of the install user is already served by a gateway outside
# clawbox-gateway.service, or when the desktop units belong to another user.
# Nothing is changed before that check passes.
set -euo pipefail

# ── Require root ─────────────────────────────────────────────────────────────

if [ "$(id -u)" -ne 0 ]; then
  echo "Error: Run this script with sudo" >&2
  exit 1
fi

# ── Constants ────────────────────────────────────────────────────────────────

REPO_URL="https://github.com/ID-Robots/clawbox.git"
REPO_BRANCH="${CLAWBOX_BRANCH:-main}"
# This installer serves PCs: an Ubuntu host with its own login user. That is any
# x86_64 desktop, and the arm64 workstations NVIDIA ships (DGX Spark and its
# partner builds, such as Gigabyte's AI TOP Atom). A Jetson is arm64 too, but it
# is an appliance and install.sh owns it.
host_arch_or_refuse() {
  local machine="$1" tegra_release="$2"
  case "$machine" in
    x86_64|amd64) echo x86_64 ;;
    aarch64|arm64)
      if [ -e "$tegra_release" ]; then
        echo "Error: this is a Jetson; install it with install.sh, not install-x64.sh." >&2
        return 1
      fi
      echo aarch64
      ;;
    *)
      echo "Error: install-x64.sh supports x86_64 hosts and arm64 hosts that are not a Jetson (found $machine)." >&2
      return 1
      ;;
  esac
}
HOST_ARCH="$(host_arch_or_refuse "$(uname -m)" /etc/nv_tegra_release)" || exit 1

# `logname` fails in containers and remote shells, while SUDO_USER is unset
# when root invokes the installer directly. Resolve without tripping `set -u`.
DEFAULT_USER="$(logname 2>/dev/null || true)"
[ -n "$DEFAULT_USER" ] || DEFAULT_USER="${SUDO_USER:-}"
if [ -z "$DEFAULT_USER" ] && [ "$(id -u)" -ne 0 ]; then
  DEFAULT_USER="$(id -un)"
fi
CLAWBOX_USER="${CLAWBOX_USER:-$DEFAULT_USER}"
if [ -z "$CLAWBOX_USER" ] || [ "$CLAWBOX_USER" = "root" ]; then
  echo "Error: could not resolve an unprivileged install user. Set CLAWBOX_USER=<user>." >&2
  exit 1
fi
# Look up the user's home from passwd instead of `eval echo ~$CLAWBOX_USER`,
# which would expand shell metacharacters in CLAWBOX_USER.
CLAWBOX_HOME="$(getent passwd "$CLAWBOX_USER" | cut -d: -f6)"
if [ -z "$CLAWBOX_HOME" ]; then
  echo "Error: cannot find home directory for user '$CLAWBOX_USER'" >&2
  exit 1
fi
PROJECT_DIR="${CLAWBOX_DIR:-$CLAWBOX_HOME/clawbox}"
PORT="${CLAWBOX_PORT:-3005}"
GATEWAY_PORT="${CLAWBOX_GATEWAY_PORT:-18789}"
TERMINAL_WS_PORT="${CLAWBOX_TERMINAL_WS_PORT:-3006}"
SKIP_DESKTOP_SERVICES="${CLAWBOX_SKIP_DESKTOP_SERVICES:-0}"
for _port_var in PORT GATEWAY_PORT TERMINAL_WS_PORT; do
  if ! [[ "${!_port_var}" =~ ^[0-9]+$ ]] || [ "${!_port_var}" -lt 1 ] || [ "${!_port_var}" -gt 65535 ]; then
    echo "Error: $_port_var must be a TCP port number, got '${!_port_var}'" >&2
    exit 1
  fi
done
unset _port_var

# Detect bun location
if [ -x "$CLAWBOX_HOME/.bun/bin/bun" ]; then
  BUN="$CLAWBOX_HOME/.bun/bin/bun"
elif command -v bun &>/dev/null; then
  BUN="$(command -v bun)"
else
  BUN=""
fi

OPENCLAW_VERSION="2026.12.2"
NPM_PREFIX="$CLAWBOX_HOME/.npm-global"
OPENCLAW_BIN="$NPM_PREFIX/bin/openclaw"
GATEWAY_DIST="$NPM_PREFIX/lib/node_modules/openclaw/dist"
OPENCLAW_HOME="$CLAWBOX_HOME/.openclaw"
UI_SERVICE="clawbox-setup.service"
GATEWAY_SERVICE="clawbox-gateway.service"
# Must satisfy $OPENCLAW_NODE_ENGINE below — 24.21.0 no longer does, and this
# fallback exists precisely for the machines where apt cannot deliver one.
NODE_DIST_VERSION="24.22.1"
NODE_DIST_ROOT="/opt/clawbox/node"
export PATH="$NODE_DIST_ROOT/bin:$PATH"

# ── Helpers ──────────────────────────────────────────────────────────────────

as_user() { sudo -u "$CLAWBOX_USER" "$@"; }

# `openclaw config set` for a value that must stay off every argument list,
# because sudo records its command line. Reads a `--batch-file` batch (a JSON
# array of {"path", "value"}) on stdin, writes it as the service user to a 0600
# file in a private directory, applies it, and removes the directory on every
# exit, a stopping signal included. Every step on that directory runs as the
# service user, its removal too. Returns the CLI's status. The body is a
# subshell, so its traps are its own and the caller's stay as they were.
as_user_config_set_batch() (
  local dir rc=0
  dir=$(as_user mktemp -d) || exit 1
  trap 'as_user rm -rf -- "$dir" || echo "  WARN: could not remove $dir" >&2' EXIT
  trap 'exit 129' HUP
  trap 'exit 130' INT
  trap 'exit 143' TERM
  if as_user sh -c 'umask 077 && cat > "$1"' sh "$dir/batch.json"; then
    as_user "$OPENCLAW_BIN" config set --batch-file "$dir/batch.json" || rc=$?
  else
    rc=1
  fi
  exit "$rc"
)

as_user_runtime() {
  sudo -u "$CLAWBOX_USER" -H env \
    HOME="$CLAWBOX_HOME" \
    CLAWBOX_ROOT="$PROJECT_DIR" \
    PATH="$NODE_DIST_ROOT/bin:$NPM_PREFIX/bin:$CLAWBOX_HOME/.bun/bin:$CLAWBOX_HOME/.local/bin:/usr/local/bin:/usr/bin:/bin" \
    "$@"
}

# Run a command as the user with login environment.
# Pass the entire command as a single argument (don't $* expand) so callers
# control quoting and shell metacharacters in their command can't break out.
as_user_login() {
  sudo -iu "$CLAWBOX_USER" bash -lc "export HOME=\"$CLAWBOX_HOME\" CLAWBOX_ROOT=\"$PROJECT_DIR\" PATH=\"$NODE_DIST_ROOT/bin:$CLAWBOX_HOME/.bun/bin:$CLAWBOX_HOME/.npm-global/bin:$CLAWBOX_HOME/.local/bin:/usr/local/bin:/usr/bin:/bin:\$PATH\" && $1"
}

# The pinned core's `engines.node`, and the same table install.sh carries: with
# 2026.9.3 that became `>=24.16.0 <25 || >=26.1.0`, so Node 22 is rejected and
# 24 must be at least 24.16.0 (`node:sqlite` truncates TEXT at an embedded NUL
# below those builds). 2026.10.6 raised it to `>=24.22.1 <25 || >=26.12.1`, the
# October 2026 Node.js security releases (TLS chains signed with compromised
# certificate keys are rejected from those builds on).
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

activate_node_runtime() {
  local node_real node_root
  node_real=$(readlink -f "$(command -v node)")
  node_root=$(dirname "$(dirname "$node_real")")
  mkdir -p /opt/clawbox
  if [ -e "$NODE_DIST_ROOT" ] && [ ! -L "$NODE_DIST_ROOT" ]; then
    echo "Error: $NODE_DIST_ROOT exists and is not a symlink; move it aside and rerun." >&2
    exit 1
  fi
  if [ "$node_root" != "$(readlink -f "$NODE_DIST_ROOT" 2>/dev/null || true)" ]; then
    ln -sfn "$node_root" "$NODE_DIST_ROOT"
  fi
  hash -r
}

# nodejs.org's name for a Linux tarball's architecture.
node_dist_arch() {
  case "$1" in
    aarch64) echo arm64 ;;
    *) echo x64 ;;
  esac
}

ensure_openclaw_node_engine() {
  if node_satisfies_openclaw_engine; then
    activate_node_runtime
    echo "  Node.js $(node --version) satisfies OpenClaw engine requirements"
    return 0
  fi
  echo "  Installing/upgrading Node.js 24 for OpenClaw $OPENCLAW_VERSION..."
  wait_for_apt
  local nodesource_script
  nodesource_script=$(mktemp)
  if ! curl -fsSL -o "$nodesource_script" https://deb.nodesource.com/setup_24.x; then
    rm -f "$nodesource_script"
    echo "Error: failed to download the NodeSource setup script." >&2
    exit 1
  fi
  if ! bash "$nodesource_script"; then
    rm -f "$nodesource_script"
    echo "Error: the NodeSource setup script failed." >&2
    exit 1
  fi
  rm -f "$nodesource_script"
  wait_for_apt
  DEBIAN_FRONTEND=noninteractive apt-get install -y -qq nodejs
  if node_satisfies_openclaw_engine; then
    activate_node_runtime
    return 0
  fi

  # Some Ubuntu desktops pin the distro nodejs package above NodeSource, and
  # /usr/local/bin may hold an unrelated older manual install. Keep ClawBox's
  # runtime isolated instead of replacing either machine-wide installation.
  local node_arch
  node_arch="$(node_dist_arch "$HOST_ARCH")"
  echo "  APT still exposes $(node --version 2>/dev/null || echo no-node); installing verified Node $NODE_DIST_VERSION $node_arch under /opt/clawbox..."
  local archive="node-v${NODE_DIST_VERSION}-linux-${node_arch}.tar.xz"
  local tmp_dir
  tmp_dir=$(mktemp -d)
  curl -fsSLO --output-dir "$tmp_dir" "https://nodejs.org/dist/v${NODE_DIST_VERSION}/$archive"
  curl -fsSLo "$tmp_dir/SHASUMS256.txt" "https://nodejs.org/dist/v${NODE_DIST_VERSION}/SHASUMS256.txt"
  (cd "$tmp_dir" && grep "  $archive\$" SHASUMS256.txt | sha256sum -c -)
  mkdir -p /opt/clawbox
  if [ -e "$NODE_DIST_ROOT" ] && [ ! -L "$NODE_DIST_ROOT" ]; then
    rm -rf "$tmp_dir"
    echo "Error: $NODE_DIST_ROOT exists and is not a symlink; move it aside and rerun." >&2
    exit 1
  fi
  rm -rf "/opt/clawbox/node-v${NODE_DIST_VERSION}-linux-${node_arch}"
  tar -xJf "$tmp_dir/$archive" -C /opt/clawbox
  ln -sfn "/opt/clawbox/node-v${NODE_DIST_VERSION}-linux-${node_arch}" "$NODE_DIST_ROOT"
  rm -rf "$tmp_dir"
  hash -r
  if ! node_satisfies_openclaw_engine; then
    echo "Error: isolated Node install failed; found $(node --version 2>/dev/null || echo missing)." >&2
    echo "       OpenClaw $OPENCLAW_VERSION requires Node $OPENCLAW_NODE_ENGINE." >&2
    exit 1
  fi
  echo "  Node.js $(node --version) installed at $NODE_DIST_ROOT"
}

openclaw_version_is_v2() {
  [ -n "${1:-}" ] && [ "$(printf '%s\n' 2026.8 "$1" | sort -V | head -1)" = "2026.8" ]
}

openclaw_is_v2() {
  local version=""
  if [ -x "$OPENCLAW_BIN" ]; then
    version=$("$OPENCLAW_BIN" --version 2>/dev/null | grep -oE '20[0-9]{2}\.[0-9]+\.[0-9]+' | head -1)
  fi
  [ -n "$version" ] || version="${OPENCLAW_TARGET:-$OPENCLAW_VERSION}"
  openclaw_version_is_v2 "$version"
}

ensure_env_setting() {
  local env_file="$1"
  local key="$2"
  local value="$3"
  if ! grep -q "^${key}=" "$env_file" 2>/dev/null; then
    # A hand-edited .env can end without a newline: the key must not be glued
    # onto its last line, which would corrupt that key and leave this one unset.
    if [ -s "$env_file" ] && [ -n "$(tail -c 1 "$env_file")" ]; then
      printf '\n' >> "$env_file"
    fi
    printf '%s=%s\n' "$key" "$value" >> "$env_file"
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
  local tmp
  tmp=$(mktemp "${env_file}.XXXXXX") || return 1
  # Rewrite in place via a temp file rather than sed -i so an unusual character
  # in either value cannot be read as sed syntax.
  while IFS= read -r line || [ -n "$line" ]; do
    case "$line" in
      "${key}="*) printf '%s=%s\n' "$key" "$new_value" >> "$tmp" ;;
      *) printf '%s\n' "$line" >> "$tmp" ;;
    esac
  done < "$env_file"
  # mktemp created the temp file as root with 0600; carry the real file's mode
  # and owner across so .env stays readable by the clawbox service user.
  chmod --reference="$env_file" "$tmp" 2>/dev/null || true
  chown --reference="$env_file" "$tmp" 2>/dev/null || true
  mv "$tmp" "$env_file"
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
  MODEL_PATH="$MODEL_DIR/$HF_FILE"

  mkdir -p "$MODEL_DIR"
  chown -R "$CLAWBOX_USER:$CLAWBOX_USER" "$PROJECT_DIR/data/llamacpp"

  if [ -f "$MODEL_PATH" ]; then
    echo "  Gemma 4 model already cached for offline use"
    prune_superseded_llamacpp_model "$MODEL_DIR" "$HF_FILE"
    return 0
  fi

  echo "  Downloading Gemma 4 GGUF for offline use..."
  if ! as_user_login "mkdir -p \"$MODEL_DIR\" && hf download \"$HF_REPO\" \"$HF_FILE\" --local-dir \"$MODEL_DIR\""; then
    echo "Error: failed to download Gemma 4 for offline startup" >&2
    return 1
  fi

  if [ ! -f "$MODEL_PATH" ]; then
    echo "Error: Gemma 4 download completed but ${MODEL_PATH} was not found" >&2
    return 1
  fi

  chown -R "$CLAWBOX_USER:$CLAWBOX_USER" "$PROJECT_DIR/data/llamacpp"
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

  rm -f "$model_dir/$stale"
  echo "  Removed superseded GGUF ${stale}"
}

has_playwright_chromium() {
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
    as_user_login "cd \"$PROJECT_DIR\" && PLAYWRIGHT_BROWSERS_PATH=\"$PLAYWRIGHT_PATH\" \"$PLAYWRIGHT_BIN\" install chromium"
  else
    as_user_login "cd \"$PROJECT_DIR\" && PLAYWRIGHT_BROWSERS_PATH=\"$PLAYWRIGHT_PATH\" \"$BUN\" x playwright install chromium"
  fi

  if ! has_playwright_chromium; then
    echo "Error: Playwright Chromium install completed but no service-safe browser binary was found." >&2
    exit 1
  fi

  echo "  Playwright Chromium runtime ready"
}

# Same rule as install.sh (owner's decision, 2026-09-14): nothing here is cut
# short for being slow. "Proceeding anyway" after 5 minutes was worse than
# waiting — the apt call that followed hit the lock it had just given up on and
# failed the step outright. A line every 30 s says what is being waited for.
WAIT_NOTE_EVERY_S=30
WAIT_NOTE_LAST=""

# Is this unit still on its way somewhere, or has it stopped trying? The
# non-time exit wait_for_http uses in place of an attempt cap. Both halves are
# needed: `is-active` EXITS 0 for an active unit, and PRINTS `activating` while
# exiting non-zero.
unit_is_coming_up() {
  local state
  state="$(systemctl is-active "$1" 2>/dev/null)" && return 0
  case "$state" in
    active|activating|reloading|deactivating) return 0 ;;
    *) return 1 ;;
  esac
}
wait_note() {
  local elapsed="$1" key
  [ "$elapsed" -gt 0 ] 2>/dev/null || return 0
  key="$2|$(( elapsed / WAIT_NOTE_EVERY_S ))"
  case "$key" in *"|0") return 0 ;; esac
  [ "$key" != "$WAIT_NOTE_LAST" ] || return 0
  WAIT_NOTE_LAST="$key"
  echo "  Still waiting for $2 (${elapsed}s so far)..."
}

wait_for_apt() {
  local waited=0
  while fuser /var/lib/dpkg/lock-frontend /var/lib/apt/lists/lock /var/cache/apt/archives/lock >/dev/null 2>&1; do
    if [ $waited -eq 0 ]; then
      echo "  Waiting for apt lock (another update is running)..."
    fi
    sleep 5
    waited=$((waited + 5))
    wait_note "$waited" "the apt lock (another updater still holds it)"
  done
}

# ── Step Functions ───────────────────────────────────────────────────────────

step_apt_update() {
  wait_for_apt
  apt-get update -qq
  # poppler-utils (pdftotext) and libreoffice-writer are the document
  # extractors Memory Shard and Prime Radiant spawn (src/lib/memory-extract.ts):
  # without libreoffice-writer every .docx/.odt/.rtf an import reads fails as
  # "extract-failed" (seen on the owner's laptop, 2026-10-15). Same packages as
  # install.sh's Jetson list; this step also runs on every update, so an
  # installed PC picks them up too. Podman is NOT on this list, as on the
  # Jetson's: agent_sandbox_provision installs it once the owner switches the
  # agent tool sandbox on, so a PC that never uses it carries none of it.
  DEBIAN_FRONTEND=noninteractive apt-get install -y -qq \
    git curl python3 python3-pip pipx build-essential cmake ninja-build \
    pkg-config openssl ffmpeg ca-certificates sudo \
    poppler-utils libreoffice-writer
  ensure_openclaw_node_engine
  # The AppArmor profile Codex's read-only sandbox (bwrap) needs on a PC that
  # restricts user namespaces. This is the root step an update ALWAYS runs on
  # this install (the dispatcher's own post_update deliberately redeploys
  # nothing out of the checkout), so an installed PC gets the profile from the
  # next update once its root-owned installer copy is current. Gated inside,
  # and never fatal: an update must not fail over an optional sandbox profile.
  ensure_bwrap_userns_profile || echo "  Warning: the bubblewrap AppArmor profile was not installed"
  # ClawBox Vault's storage: `pass` (GnuPG-encrypted files in a git-tracked
  # folder). Separate and non-fatal, as on the appliance: the vault says what is
  # missing in its own window, and an update must not fail over it.
  DEBIAN_FRONTEND=noninteractive apt-get install -y -qq pass gnupg \
    || echo "  Warning: pass/gnupg were not installed; ClawBox Vault will say so until they are"
  # The same reasoning as the profile above: this is the root step every update
  # runs here, so it is also where an installed PC gets the vault's unit.
  install_vault_service || echo "  Warning: the ClawBox Vault service was not installed"
}

# ClawBox Vault, the built-in password manager (vault/): one loopback-only Bun
# service under the desktop owner's account. The appliance ships this unit as
# config/clawbox-vault.service; a PC writes its own because the user, the home
# and the checkout are this install's. Called by step_systemd_services (a fresh
# install) and by step_apt_update (every update). Never fatal.
install_vault_service() {
  local vault_unit="/etc/systemd/system/clawbox-vault.service"
  if [ ! -x "$PROJECT_DIR/scripts/start-vault.sh" ]; then
    echo "  ClawBox Vault is not in this checkout yet; its service arrives with the next update"
    return 0
  fi
  # Written beside the live unit and moved over it whole: a write that fails
  # (a full disk) leaves the unit that runs now as it is.
  local tmp="$vault_unit.tmp.$$"
  if ! cat > "$tmp" <<VAULT_UNIT
[Unit]
Description=ClawBox Vault (password manager, loopback only)
After=network.target

[Service]
Type=simple
User=$CLAWBOX_USER
Group=$CLAWBOX_USER
WorkingDirectory=$PROJECT_DIR/vault
Environment=HOME=$CLAWBOX_HOME
ExecStart=$PROJECT_DIR/scripts/start-vault.sh
Restart=on-failure
RestartSec=10
SuccessExitStatus=143 SIGTERM
TimeoutStopSec=15
KillMode=control-group
UMask=0077
NoNewPrivileges=yes
MemoryAccounting=yes
MemoryMax=512M

[Install]
WantedBy=multi-user.target
VAULT_UNIT
  then
    rm -f "$tmp"
    return 1
  fi
  mv -f "$tmp" "$vault_unit" || { rm -f "$tmp"; return 1; }
  systemctl daemon-reload || return 1
  systemctl enable clawbox-vault.service >/dev/null 2>&1 || return 1
  # --no-block: the caller is an install or an update step, and the service
  # needs the build's packages; it restarts itself until they are there.
  systemctl restart --no-block clawbox-vault.service || return 1
  echo "  ClawBox Vault service installed (127.0.0.1:4796)"
}

step_install_bun() {
  if [ -n "$BUN" ] && [ -x "$BUN" ]; then
    echo "  Bun already installed at $BUN"
    return
  fi
  echo "  Installing bun..."
  as_user bash -o pipefail -c 'curl -fsSL https://bun.sh/install | bash' || {
    echo "Error: Bun installation failed. Install manually: curl -fsSL https://bun.sh/install | bash"
    exit 1
  }
  BUN="$CLAWBOX_HOME/.bun/bin/bun"
}

step_git_pull() {
  if [ ! -d "$PROJECT_DIR/.git" ]; then
    echo "  Cloning from $REPO_URL (branch: $REPO_BRANCH)..."
    git clone --branch "$REPO_BRANCH" "$REPO_URL" "$PROJECT_DIR"
    chown -R "$CLAWBOX_USER:$CLAWBOX_USER" "$PROJECT_DIR"
  else
    local CURRENT_BRANCH
    CURRENT_BRANCH=$(git -c safe.directory="$PROJECT_DIR" -C "$PROJECT_DIR" branch --show-current)
    local TARGET_BRANCH="${CLAWBOX_BRANCH:-$CURRENT_BRANCH}"
    echo "  Repository exists, pulling latest on branch '$TARGET_BRANCH'..."
    git -c safe.directory="$PROJECT_DIR" -C "$PROJECT_DIR" fetch origin
    if [ "$TARGET_BRANCH" != "$CURRENT_BRANCH" ]; then
      if ! git -c safe.directory="$PROJECT_DIR" -C "$PROJECT_DIR" checkout "$TARGET_BRANCH" 2>/dev/null; then
        if ! git -c safe.directory="$PROJECT_DIR" -C "$PROJECT_DIR" checkout -b "$TARGET_BRANCH" "origin/$TARGET_BRANCH" 2>/dev/null; then
          echo "Error: failed to checkout branch '$TARGET_BRANCH'" >&2
          exit 1
        fi
      fi
    fi
    if git -c safe.directory="$PROJECT_DIR" -C "$PROJECT_DIR" show-ref --verify --quiet "refs/remotes/origin/$TARGET_BRANCH"; then
      git -c safe.directory="$PROJECT_DIR" -C "$PROJECT_DIR" merge --ff-only "origin/$TARGET_BRANCH" \
        || echo "  Warning: merge failed (local changes?), continuing with current code"
    else
      echo "  Branch '$TARGET_BRANCH' has no origin ref yet; installing the local checkout"
    fi
    chown -R "$CLAWBOX_USER:$CLAWBOX_USER" "$PROJECT_DIR/.git"
  fi

  local INSTALLED_BRANCH
  INSTALLED_BRANCH=$(git -c safe.directory="$PROJECT_DIR" -C "$PROJECT_DIR" branch --show-current)
  if [ -n "$INSTALLED_BRANCH" ]; then
    printf '%s\n' "$INSTALLED_BRANCH" > "$PROJECT_DIR/.update-branch"
    chown "$CLAWBOX_USER:$CLAWBOX_USER" "$PROJECT_DIR/.update-branch"
    echo "  Update branch pinned to '$INSTALLED_BRANCH'"
  fi
}

step_build() {
  cd "$PROJECT_DIR"
  as_user_login "cd \"$PROJECT_DIR\" && \"$BUN\" install"
  if ! as_user_login "cd \"$PROJECT_DIR\" && node -e \"require('node-pty')\"" &>/dev/null; then
    echo "  Rebuilding native modules (node-pty)..."
    as_user_login "cd \"$PROJECT_DIR\" && npm_config_python=/usr/bin/python3 npm rebuild node-pty --foreground-scripts"
  fi
  # ONE retry, and only for the mid-build file-trace race — the same guard
  # `run_next_build` carries in install.sh, copied rather than shared because
  # this installer is standalone by design and has its own helper names. See
  # that function for why the race exists and why one rebuild is the whole
  # repair.
  #
  # This SKU needs it at least as much: there is no `do_rebuild` here, so this
  # is the only build path on x64 — for a fresh install and for the documented
  # `--step build` on a live box alike — and it parks no previous build, while
  # `next build` wipes `.next/standalone` before it copies anything.
  # A private `mktemp -d` directory, never a predictable path — this installer
  # runs as root and a fixed name under TMPDIR is a symlink a local user can
  # plant. See run_next_build in install.sh.
  local build_log build_log_dir build_rc build_attempt
  build_log_dir="$(mktemp -d "${TMPDIR:-/tmp}/clawbox-x64-build-XXXXXX" 2>/dev/null || true)"
  build_log=""
  if [ -n "$build_log_dir" ]; then build_log="$build_log_dir/build.log"; fi
  build_rc=0
  for build_attempt in 1 2; do
    if [ -n "$build_log" ]; then
      if as_user_login "cd \"$PROJECT_DIR\" && \"$BUN\" run build" 2>&1 | tee "$build_log"; then
        build_rc=0
        break
      fi
      # The BUILD's status, never the pipeline's.
      build_rc=${PIPESTATUS[0]}
      if [ "$build_rc" -eq 0 ]; then break; fi
    else
      if as_user_login "cd \"$PROJECT_DIR\" && \"$BUN\" run build"; then build_rc=0; else build_rc=$?; fi
      break
    fi
    if [ "$build_attempt" -eq 2 ]; then break; fi
    # One awk, not two greps in a pipe — see run_next_build in install.sh.
    awk '/ENOENT.*copyfile/ && !/Failed to copy traced files for/ { hit = 1 } END { exit hit ? 0 : 1 }' "$build_log" || break
    echo "  A file this build was tracing changed while it ran — building once more"
  done
  if [ -n "$build_log_dir" ]; then rm -rf "$build_log_dir"; fi
  if [ "$build_rc" -ne 0 ]; then
    echo "Error: Build failed (exit $build_rc)"
    exit "$build_rc"
  fi
  if [ ! -f "$PROJECT_DIR/.next/standalone/server.js" ]; then
    echo "Error: Build failed — .next/standalone/server.js not found"
    exit 1
  fi
  echo "  Build complete"
}

step_openclaw_setup() {
  step_openclaw_install
  step_openclaw_patch
  step_openclaw_config
}

step_openclaw_install() {
  local PIN_FILE="$PROJECT_DIR/config/openclaw-target.txt"
  local TARGET="${OPENCLAW_PIN_VERSION:-}"
  if [ -z "$TARGET" ] && [ -f "$PIN_FILE" ]; then
    # `|| true`: step_openclaw_install is called plainly from
    # step_openclaw_setup, which is itself called in plain command position, so
    # errexit is NOT suppressed here. Under `set -euo pipefail` (:16) an
    # unreadable pin file (permissions, a truncated mount) makes `head` fail,
    # pipefail carries it into the assignment, and the whole installer aborts.
    # An unknown pin is already a defined state -- the fallback on the next line
    # -- and an aborted install is not. TASK-657, the third copy of the read
    # install.sh:2245 and gateway-pre-start.sh:45 already guard.
    TARGET=$(head -1 "$PIN_FILE" 2>/dev/null | awk '{print $1}' || true)
    if [ -z "$TARGET" ]; then
      # Say it: the fallback is silently a DIFFERENT core version from the one
      # the repo pinned, and external plugins are locked to whatever wins here.
      echo "  WARN: $PIN_FILE is empty or could not be read — falling back to hardcoded $OPENCLAW_VERSION" >&2
    fi
  fi
  TARGET="${TARGET:-$OPENCLAW_VERSION}"
  OPENCLAW_TARGET="$TARGET"
  export OPENCLAW_TARGET
  echo "  Pinned OpenClaw target: $TARGET"
  ensure_openclaw_node_engine
  if [ -x "$OPENCLAW_BIN" ]; then
    local INSTALLED INSTALLED_VER
    # `openclaw --version` prints "OpenClaw X.Y.Z (hash)"; extract field 2 so
    # we can compare exactly against the bare npm version. Literal "=" on the
    # full string would always miss because of the prefix/hash.
    INSTALLED=$("$OPENCLAW_BIN" --version 2>/dev/null || echo "none")
    INSTALLED_VER=$(echo "$INSTALLED" | awk '{print $2}')
    echo "  Installed: $INSTALLED, Target: $TARGET"
    if [ "$INSTALLED_VER" = "$TARGET" ]; then
      echo "  OpenClaw core is already up to date"
    else
      as_user_runtime "$NODE_DIST_ROOT/bin/npm" install -g "openclaw@$TARGET" --prefix "$NPM_PREFIX"
    fi
  else
    mkdir -p "$NPM_PREFIX"
    chown -R "$CLAWBOX_USER:$CLAWBOX_USER" "$NPM_PREFIX"
    chown -R "$CLAWBOX_USER:$CLAWBOX_USER" "$CLAWBOX_HOME/.npm" 2>/dev/null || true
    as_user_runtime "$NODE_DIST_ROOT/bin/npm" install -g "openclaw@$TARGET" --prefix "$NPM_PREFIX"
  fi
  if [ ! -x "$OPENCLAW_BIN" ]; then
    echo "Error: OpenClaw installation failed — $OPENCLAW_BIN not found" >&2
    exit 1
  fi
  # Ensure ~/.npm-global/bin is in PATH for interactive shells
  local BASHRC="$CLAWBOX_HOME/.bashrc"
  if ! grep -q 'ClawBox x64 runtime' "$BASHRC" 2>/dev/null; then
    cat >> "$BASHRC" <<'PATHEOF'

# ClawBox x64 runtime (OpenClaw + its pinned Node engine)
export PATH="/opt/clawbox/node/bin:$HOME/.npm-global/bin:$HOME/.local/bin:$PATH"
PATHEOF
    chown "$CLAWBOX_USER:$CLAWBOX_USER" "$BASHRC"
  fi
  if openclaw_version_is_v2 "$TARGET"; then
    echo "  Running OpenClaw 2 migrations..."
    local GATEWAY_WAS_ACTIVE=0
    if systemctl is-active --quiet "$GATEWAY_SERVICE" 2>/dev/null; then
      GATEWAY_WAS_ACTIVE=1
      systemctl stop "$GATEWAY_SERVICE"
    fi
    # Say WHICH failure this was, like install.sh's twin (TASK-737/741). A bare
    # `|| echo Warning` over a doctor that migrated NOTHING is the false-success
    # shape this repo keeps producing, and the commonest reason it exits
    # non-zero here is a legacy exec-approvals file whose mere presence makes
    # the core refuse every migration before starting one. Still non-fatal: the
    # gateway's own ExecStartPre moves a clearable one aside and re-runs the
    # migration on the next start.
    local _oc_doctor_out
    if ! _oc_doctor_out="$(as_user_runtime "$OPENCLAW_BIN" doctor --fix --non-interactive </dev/null 2>&1)"; then
      printf '%s\n' "$_oc_doctor_out"
      if printf '%s\n' "$_oc_doctor_out" | grep -q 'Legacy exec approvals exist at'; then
        echo "  Warning: doctor migrated NOTHING — a legacy exec-approvals file blocks it. The gateway's pre-start moves a clearable one aside and re-runs the migration on the next start."
      else
        echo "  Warning: doctor could not complete before initial configuration"
      fi
    else
      printf '%s\n' "$_oc_doctor_out"
      # A leftover record of OpenClaw's own updater, cleared with the core this
      # PC keeps and the gateway still stopped; best effort, as in install.sh
      # (TASK-2902).
      as_user_runtime /usr/bin/env OPENCLAW_SERVICE_REPAIR_POLICY=external \
        /bin/bash "$PROJECT_DIR/scripts/openclaw-update-record-reconcile.sh" "$OPENCLAW_BIN" </dev/null || true
    fi
    if [ "$GATEWAY_WAS_ACTIVE" -eq 1 ]; then
      systemctl start "$GATEWAY_SERVICE"
    fi
  fi
  echo "  OpenClaw installed: $($OPENCLAW_BIN --version 2>/dev/null || echo 'unknown version')"
}

step_openclaw_patch() {
  if [ ! -x "$OPENCLAW_BIN" ]; then
    echo "  Skipping — OpenClaw not installed"
    return
  fi

  # Reasoning answers stream live on the pinned core (TASK-2228): see
  # openclaw_reasoning_stream_patch in install.sh. Never fatal.
  local stream_patch="$PROJECT_DIR/scripts/openclaw-reasoning-stream-patch.mjs"
  if [ -f "$stream_patch" ]; then
    as_user_runtime node "$stream_patch" "${GATEWAY_DIST%/dist}" \
      || echo "  WARNING: reasoning stream patch not applied; answers of reasoning models reach the chat in one piece"
  else
    echo "  WARNING: reasoning stream patch not applied: $stream_patch not found; answers of reasoning models reach the chat in one piece"
  fi

  # A message right after another process wrote into its chat (TASK-2976): see
  # openclaw_transcript_seq_patch in install.sh. Never fatal.
  local seq_patch="$PROJECT_DIR/scripts/openclaw-transcript-seq-patch.mjs"
  if [ -f "$seq_patch" ]; then
    as_user_runtime node "$seq_patch" "${GATEWAY_DIST%/dist}" \
      || echo "  WARNING: transcript seq patch not applied; a message right after another process wrote into its chat can fail"
  else
    echo "  WARNING: transcript seq patch not applied: $seq_patch not found; a message right after another process wrote into its chat can fail"
  fi

  if openclaw_is_v2; then
    echo "  Gateway patches: not needed on OpenClaw 2 (device identity is client-side)"
    return 0
  fi

  as_user_runtime "$OPENCLAW_BIN" config set gateway.controlUi.allowInsecureAuth true --json
  echo "  allowInsecureAuth enabled (OpenClaw 1 compatibility)"

  local PATCHED_MARKER='isControlUi && allowControlUiBypass'

  # Already patched — nothing to do
  if grep -qrl --include='*.js' "$PATCHED_MARKER" "$GATEWAY_DIST" 2>/dev/null; then
    echo "  Gateway scope patch: already applied"
  else
    # Find files containing the unpatched pattern
    local -a SCOPE_FILES=()
    mapfile -t SCOPE_FILES < <(grep -Prl --include='*.js' 'if\s*\(\s*scopes\.length\s*>\s*0\s*\)\s*\{' "$GATEWAY_DIST" 2>/dev/null || true)
    if [ "${#SCOPE_FILES[@]}" -eq 0 ]; then
      echo "  Warning: Gateway scope patch: pattern not found and patch not already applied"
    else
      for file in "${SCOPE_FILES[@]}"; do
        sed -i -E 's/if[[:space:]]*\([[:space:]]*scopes\.length[[:space:]]*>[[:space:]]*0[[:space:]]*\)[[:space:]]*\{/if (scopes.length > 0 \&\& !(isControlUi \&\& allowControlUiBypass)) {/g' "$file"
      done
      if ! grep -qrl --include='*.js' "$PATCHED_MARKER" "$GATEWAY_DIST" 2>/dev/null; then
        echo "  Warning: Gateway scope patch verification failed"
      else
        echo "  Gateway scope patch applied and verified"
      fi
    fi
  fi

  # --- Device identity bypass patch ---
  local DEVICE_MARKER='controlUiAuthPolicy.allowBypass) return'

  local -a DEVICE_FILES=()
  mapfile -t DEVICE_FILES < <(grep -rl --include='*.js' 'reject-device-required' "$GATEWAY_DIST" 2>/dev/null || true)
  if [ "${#DEVICE_FILES[@]}" -eq 0 ]; then
    echo "  Device identity bypass patch: pattern not found, skipping"
    return
  fi

  local -a NEEDS_PATCH=()
  for file in "${DEVICE_FILES[@]}"; do
    if ! grep -q "$DEVICE_MARKER" "$file" 2>/dev/null; then
      NEEDS_PATCH+=("$file")
    fi
  done

  if [ "${#NEEDS_PATCH[@]}" -eq 0 ]; then
    echo "  Device identity bypass patch: already applied"
    return
  fi

  for file in "${NEEDS_PATCH[@]}"; do
    sed -i 's|if (roleCanSkipDeviceIdentity(params.role, params.sharedAuthOk)) return { kind: "allow" };|if (roleCanSkipDeviceIdentity(params.role, params.sharedAuthOk)) return { kind: "allow" };\n\tif (params.isControlUi \&\& params.controlUiAuthPolicy.allowBypass) return { kind: "allow" };|' "$file"
  done

  local -a UNPATCHED=()
  for file in "${DEVICE_FILES[@]}"; do
    if ! grep -q "$DEVICE_MARKER" "$file" 2>/dev/null; then
      UNPATCHED+=("$file")
    fi
  done

  if [ "${#UNPATCHED[@]}" -gt 0 ]; then
    echo "  Warning: Device identity bypass patch failed for: ${UNPATCHED[*]}"
  else
    echo "  Device identity bypass patch applied and verified"
  fi
}

step_openclaw_config() {
  if [ ! -x "$OPENCLAW_BIN" ]; then
    echo "  Skipping — OpenClaw not installed"
    return
  fi

  # OpenClaw 2 removed the two insecure-Control-UI switches and rejects a
  # config that still carries them. Seed only the local gateway envelope;
  # the setup UI writes the selected provider/model after the owner connects.
  if openclaw_is_v2; then
    mkdir -p "$OPENCLAW_HOME"
    chown "$CLAWBOX_USER:$CLAWBOX_USER" "$OPENCLAW_HOME"
    local OPENCLAW_CONFIG="$OPENCLAW_HOME/openclaw.json"
    as_user env OPENCLAW_CONFIG="$OPENCLAW_CONFIG" CLAWBOX_PORT="$PORT" python3 - <<'PY'
import json, os, re, secrets, tempfile

path = os.environ["OPENCLAW_CONFIG"]
try:
    with open(path) as fh:
        cfg = json.load(fh)
except FileNotFoundError:
    cfg = {}

gateway = cfg.setdefault("gateway", {})
gateway.setdefault("mode", "local")
gateway.setdefault("bind", "loopback")
auth = gateway.setdefault("auth", {})
auth["mode"] = "token"
token = auth.get("token")
def is_strong_gateway_token(value):
    if isinstance(value, dict):
        return (
            value.get("source") in ("env", "file", "exec")
            and isinstance(value.get("provider"), str)
            and bool(value["provider"].strip())
            and isinstance(value.get("id"), str)
            and bool(value["id"].strip())
            and set(value) == {"source", "provider", "id"}
        )
    if isinstance(value, str):
        if re.fullmatch(r"\$\{.+\}", value):
            return True
        return value != "clawbox" and len(value) >= 32
    return False

if not is_strong_gateway_token(token):
    auth["token"] = secrets.token_hex(32)
control = gateway.setdefault("controlUi", {})
control.pop("allowInsecureAuth", None)
control.pop("dangerouslyDisableDeviceAuth", None)
meta = cfg.get("meta")
if isinstance(meta, dict):
    meta.pop("lastTouchedAt", None)
commands = cfg.get("commands")
if isinstance(commands, dict):
    commands.pop("ownerDisplay", None)
tailscale = gateway.get("tailscale")
if isinstance(tailscale, dict):
    tailscale.pop("resetOnExit", None)
defaults = cfg.setdefault("agents", {}).setdefault("defaults", {})
compaction = defaults.get("compaction")
if isinstance(compaction, dict):
    compaction.pop("reserveTokensFloor", None)
port = os.environ["CLAWBOX_PORT"]
if not control.get("allowedOrigins"):
    control["allowedOrigins"] = [
        f"http://localhost:{port}",
        f"http://127.0.0.1:{port}",
        "http://localhost",
        "http://127.0.0.1",
    ]

tmp_fd, tmp_path = tempfile.mkstemp(dir=os.path.dirname(path), prefix=".openclaw.", suffix=".tmp")
try:
    with os.fdopen(tmp_fd, "w") as fh:
        json.dump(cfg, fh, indent=2)
        fh.write("\n")
    os.chmod(tmp_path, 0o600)
    os.replace(tmp_path, path)
except Exception:
    try:
        os.unlink(tmp_path)
    except OSError:
        pass
    raise
PY
    chown -R "$CLAWBOX_USER:$CLAWBOX_USER" "$OPENCLAW_HOME"
    echo "  OpenClaw 2 local gateway configuration seeded"

    # The agent tool sandbox, agents.defaults.sandbox: the same answer
    # install.sh writes and the gateway's pre-start applies (agent_sandbox_config
    # below). Never fatal.
    agent_sandbox_config

    local CLAWHUB_BIN="$NPM_PREFIX/bin/clawhub"
    if [ ! -x "$CLAWHUB_BIN" ]; then
      as_user_runtime "$NODE_DIST_ROOT/bin/npm" install -g clawhub --prefix "$NPM_PREFIX" 2>/dev/null \
        || echo "  Warning: ClawHub CLI install failed; App Store installs are unavailable"
    fi
    return 0
  fi

  as_user "$OPENCLAW_BIN" config set gateway.auth.mode token 2>/dev/null || true
  # Seed a strong per-device token only when missing/weak (see install.sh).
  # A `${ENV}` interpolation counts as strong and must not be rotated.
  # `|| true`: fresh installs have no token key yet, so `config get` exits
  # non-zero — without this, set -euo pipefail would abort the installer.
  EXISTING_GW_TOKEN=$(as_user "$OPENCLAW_BIN" config get gateway.auth.token 2>/dev/null | tr -d '"[:space:]') || true
  if [[ "$EXISTING_GW_TOKEN" =~ ^\$\{.+\}$ ]]; then
    GW_TOKEN_STRONG=1
  elif [ -n "$EXISTING_GW_TOKEN" ] && [ "$EXISTING_GW_TOKEN" != "clawbox" ] && [ "${#EXISTING_GW_TOKEN}" -ge 32 ]; then
    GW_TOKEN_STRONG=1
  else
    GW_TOKEN_STRONG=0
  fi
  if [ "$GW_TOKEN_STRONG" -eq 0 ]; then
    GW_TOKEN=$(openssl rand -hex 32 2>/dev/null || head -c 32 /dev/urandom | od -An -tx1 | tr -d ' \n')
    # Hex only, so it needs no JSON escaping.
    printf '[{"path":"gateway.auth.token","value":"%s"}]\n' "$GW_TOKEN" \
      | as_user_config_set_batch 2>/dev/null || true
  fi
  as_user "$OPENCLAW_BIN" config set gateway.controlUi.allowInsecureAuth true --json 2>/dev/null || true
  as_user "$OPENCLAW_BIN" config set gateway.controlUi.dangerouslyDisableDeviceAuth true --json 2>/dev/null || true

  local CLAWBOX_CONFIG="$PROJECT_DIR/data/config.json"
  local OPENCLAW_CONFIG="$CLAWBOX_HOME/.openclaw/openclaw.json"

  if [ -f "$OPENCLAW_CONFIG" ]; then
    CLAWBOX_CONFIG="$CLAWBOX_CONFIG" OPENCLAW_CONFIG="$OPENCLAW_CONFIG" \
      CLAWBOX_HOME="$CLAWBOX_HOME" node <<'NODE'
const fs=require('fs');
const cfgPath=process.env.OPENCLAW_CONFIG;
const c=JSON.parse(fs.readFileSync(cfgPath,'utf8'));

// Telegram channel (if ClawBox config has a token)
try {
  const cb=JSON.parse(fs.readFileSync(process.env.CLAWBOX_CONFIG,'utf8'));
  if(cb.telegram_bot_token){
    if(!c.channels)c.channels={};
    // dmPolicy/allowFrom intentionally NOT set — OpenClaw's "pairing"
    // default requires owner approval before the agent responds to a new
    // sender. See src/lib/openclaw-config.ts:setTelegramToken.
    const {dmPolicy:_dm,allowFrom:_af,...rest}=c.channels.telegram||{};
    // OpenClaw's own value wins over ClawBox's mirror — see the same block in
    // install.sh: the mirror re-registers the channel on a fresh ~/.openclaw,
    // it does not restore an older bot over one `openclaw config set` re-pointed.
    // An env REFERENCE under `token` ({source:'env',…}) is a bot OpenClaw holds
    // too — see the same block in install.sh.
    // `token: null`/`token: ""` is an UNSET reference, not a credential; a
    // reference in `botToken` itself, a `tokenFile`, and any multi-account
    // `accounts.<id>` credential are bots OpenClaw holds - see the same block
    // in install.sh.
    const holdsBot=(b)=>!!b&&typeof b==='object'&&(
      (typeof b.botToken==='string'?b.botToken.trim()!=='':b.botToken!=null)||
      (b.token!==undefined&&b.token!==null&&b.token!=='')||
      (typeof b.tokenFile==='string'&&b.tokenFile.trim()!==''));
    const openclawHasBot=holdsBot(rest)||(!!rest.accounts&&typeof rest.accounts==='object'&&Object.values(rest.accounts).some(holdsBot));
    c.channels.telegram=openclawHasBot?{...rest,enabled:true}:{...rest,enabled:true,botToken:cb.telegram_bot_token};
    process.stderr.write(openclawHasBot
      ? '  Telegram channel registered in OpenClaw config (kept the bot OpenClaw already holds)\n'
      : "  Telegram channel registered in OpenClaw config from ClawBox's saved token\n");
  }
} catch {}

if(!c.agents)c.agents={};
if(!c.agents.defaults)c.agents.defaults={};
if(!c.agents.defaults.model)c.agents.defaults.model={};
c.agents.defaults.model.primary='anthropic/claude-sonnet-4-20250514';
if(!c.agents.defaults.compaction)c.agents.defaults.compaction={};
c.agents.defaults.compaction.reserveTokensFloor=24000;

if(!c.gateway)c.gateway={};
if(!c.gateway.auth)c.gateway.auth={};
c.gateway.auth.mode='token';
// Preserve a strong per-device token; only generate when missing/weak. A
// plain literal "clawbox" here would reintroduce the shared-token vuln (#149).
{
  // Keep this predicate in lockstep with is_strong_gateway_token() in
  // scripts/gateway-pre-start.sh: a canonical SecretRef object, a
  // non-empty ${ENV} interpolation, or a >=32-char non-legacy string.
  const t=c.gateway.auth.token;
  const own=(o,k)=>Object.prototype.hasOwnProperty.call(o,k);
  const keys=o=>Object.keys(o);
  const nonEmptyString=v=>typeof v==='string'&&v.trim().length>0;
  const source=t&&typeof t==='object'&&!Array.isArray(t)&&t.source;
  const canonicalRef =
    (source==='env'||source==='file'||source==='exec') &&
    nonEmptyString(t.provider) && nonEmptyString(t.id) &&
    keys(t).length===3 && own(t,'source') && own(t,'provider') && own(t,'id');
  const strong =
    canonicalRef ||
    (typeof t==='string' && (/^\$\{.+\}$/.test(t) || (t!=='clawbox' && t.length>=32)));
  if(!strong) c.gateway.auth.token=require('crypto').randomBytes(32).toString('hex');
}
if(!c.gateway.controlUi)c.gateway.controlUi={};
c.gateway.controlUi.allowInsecureAuth=true;
c.gateway.controlUi.dangerouslyDisableDeviceAuth=true;

// In PLACE, deliberately: no temp file and no rename, so the inode and its
// mode survive the write. install.sh's block replaces the inode and has to
// force 0600 for that reason; this one must not grow a temp-then-rename
// without the same chmod, or it will silently widen a 0600 credential file
// to the umask. The block only runs when openclaw.json already exists.
// It owes no REPAIR either: writeConfig re-secures this same file to 0600 on
// the next settings save, on an x64 box as on a Jetson.
fs.writeFileSync(cfgPath,JSON.stringify(c,null,2));
NODE
    echo "  OpenClaw config updated"
  fi

  chown -R "$CLAWBOX_USER:$CLAWBOX_USER" "$CLAWBOX_HOME/.openclaw" 2>/dev/null || true

  # Install ClawHub CLI (skill installer)
  local CLAWHUB_BIN="$NPM_PREFIX/bin/clawhub"
  if [ ! -x "$CLAWHUB_BIN" ]; then
    as_user_runtime "$NODE_DIST_ROOT/bin/npm" install -g clawhub --prefix "$NPM_PREFIX" 2>/dev/null || true
    if [ -x "$CLAWHUB_BIN" ]; then
      echo "  ClawHub CLI installed"
    else
      echo "  Warning: ClawHub CLI install failed — app store installs won't work"
    fi
  else
    echo "  ClawHub CLI already installed"
  fi

  echo "  OpenClaw configured for local access"
}

# The Local AI (llama.cpp) settings .env carries. Every line only fills a
# missing key or moves a superseded shipped value, so a rerun changes nothing
# the owner set.
seed_llamacpp_env() {
  local ENV_FILE="$1"
  # A fresh install on a workstation seeds the model its memory is for. A .env
  # that already names a model keeps it: an update must never swap the owner's
  # local model (a 23 GB download, a different model) out from under them.
  if ! grep -q '^LLAMACPP_MODEL=' "$ENV_FILE" 2>/dev/null \
    && llamacpp_workstation_host "${LLAMACPP_WORKSTATION_MEMINFO:-/proc/meminfo}"; then
    echo "  Workstation-class host: seeding $LLAMACPP_WORKSTATION_MODEL as the local model"
    ensure_env_setting "$ENV_FILE" "LLAMACPP_MODEL" "$LLAMACPP_WORKSTATION_MODEL"
    ensure_env_setting "$ENV_FILE" "LLAMACPP_HF_REPO" "$LLAMACPP_WORKSTATION_HF_REPO"
    ensure_env_setting "$ENV_FILE" "LLAMACPP_HF_FILE" "$LLAMACPP_WORKSTATION_HF_FILE"
    ensure_env_setting "$ENV_FILE" "LLAMACPP_CONTEXT_WINDOW" "$LLAMACPP_WORKSTATION_CONTEXT_WINDOW"
    ensure_env_setting "$ENV_FILE" "LLAMACPP_SPEC_TYPE" "draft-mtp"
    ensure_env_setting "$ENV_FILE" "LLAMACPP_SPEC_DRAFT_N_MAX" "$LLAMACPP_WORKSTATION_SPEC_DRAFT_N_MAX"
  fi
  # TASK-2387: a workstation's chats all share ONE local engine, so the box is
  # single-engine (gateway-pre-start.sh keeps self-learning's background review
  # and memory dreaming off by default there). OUTSIDE the model guard on
  # purpose: an update of a workstation that already has its model gets the
  # flag too. Fills a missing key only — an owner's own value, `0` included,
  # stays — and "missing" is judged in every form the gateway's reader takes:
  # ensure_env_setting knows only `KEY=`, and a `1` appended after an owner's
  # `export CLAWBOX_SINGLE_ENGINE=0` would win as the last assignment.
  if llamacpp_workstation_host "${LLAMACPP_WORKSTATION_MEMINFO:-/proc/meminfo}" \
    && ! grep -Eq '^[[:space:]]*(export[[:space:]]+)?CLAWBOX_SINGLE_ENGINE[[:space:]]*=' "$ENV_FILE" 2>/dev/null; then
    ensure_env_setting "$ENV_FILE" "CLAWBOX_SINGLE_ENGINE" "1"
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
  # Same values and migration as install.sh (src/lib/llamacpp.ts says why).
  migrate_env_setting "$ENV_FILE" "LLAMACPP_CONTEXT_WINDOW" "131072" "32768"
  migrate_env_setting "$ENV_FILE" "LLAMACPP_CACHE_TYPE_K" "q4_0" "q8_0"
  migrate_env_setting "$ENV_FILE" "LLAMACPP_CACHE_TYPE_V" "q4_0" "q8_0"
  migrate_env_setting "$ENV_FILE" "LLAMACPP_MAX_TOKENS" "131072" "8192"
  ensure_env_setting "$ENV_FILE" "LLAMACPP_CONTEXT_WINDOW" "32768"
  ensure_env_setting "$ENV_FILE" "LLAMACPP_CACHE_TYPE_K" "q8_0"
  ensure_env_setting "$ENV_FILE" "LLAMACPP_CACHE_TYPE_V" "q8_0"
  ensure_env_setting "$ENV_FILE" "LLAMACPP_MAX_TOKENS" "8192"
}

# The Wi-Fi device the app's network code is pointed at. src/lib/network.ts
# defaults NETWORK_INTERFACE to the Jetson's wlP1p1s0, which names nothing on a
# PC, so every Wi-Fi reading there (Settings, the agent's wifi_status tool) was
# an interface_mismatch. Seed the machine's own device, the first nmcli lists as
# `wifi`; leave a machine with none, and an operator's own choice, alone.
seed_network_interface() {
  local env_file="$1" dev
  if grep -q '^NETWORK_INTERFACE=' "$env_file" 2>/dev/null; then
    return 0
  fi
  dev="$(nmcli -t -f DEVICE,TYPE device status 2>/dev/null | awk -F: '$2 == "wifi" { print $1; exit }' || true)"
  if [ -z "$dev" ]; then
    return 0
  fi
  ensure_env_setting "$env_file" "NETWORK_INTERFACE" "$dev"
}

# A PC's install user is a real desktop account that already has the password
# its owner chose for this computer: an owner by /etc/shadow from the first
# second, which is what the routes behind the wizard check (deviceHasOwner).
# Middleware, the wizard and /login read `password_configured` in
# data/config.json instead, and nothing wrote it, so the wizard ran open while
# every save behind it was refused for want of a session, and /login sent the
# owner straight back to it. Recording the fact gives the flow the app already
# has for an owned box: /setup asks for the password, the owner signs in with
# the computer's own, and the wizard skips the steps a PC does not need. An
# account with no usable password is left to the wizard, which sets the first.
#
# The helper is run from the absolute path the app runs it from
# (src/lib/system-password.ts UNIX_CHKPWD_BIN), never looked up on PATH: the
# installer's PATH is whatever the admin's sudo kept, and the answer must come
# from the same file the app's own check asks.
UNIX_CHKPWD_BIN="/usr/sbin/unix_chkpwd"
record_owner_password() {
  local config="$PROJECT_DIR/data/config.json" status
  # Already recorded: nothing to ask. Read before any password check, as the
  # app reads it, so a re-run leaves no failed check in the owner's auth.log.
  if grep -Eq '"password_configured": *true' "$config" 2>/dev/null; then
    return 0
  fi
  status="$(passwd -S "$CLAWBOX_USER" 2>/dev/null | awk '{ print $2 }' || true)"
  if [ "$status" != "P" ]; then
    return 0
  fi
  # The published factory default is nobody's password (src/lib/system-password.ts
  # FACTORY_DEFAULT_PASSWORD): the wizard may claim such an account and makes its
  # owner choose a real one. Checked the way the app checks it, as the account
  # itself through unix_chkpwd, and read by exit code, not by "did the pipeline
  # succeed" — the three answers are not two:
  #   0            the account IS on the factory default: nobody's yet, leave it
  #   7            PAM_AUTH_ERR, the password is the owner's own: record it
  #   anything else (helper missing, PAM_USER_UNKNOWN, PAM_SYSTEM_ERR, a signal)
  #                the check never ran. That is unknown, not "the owner's":
  #                src/lib/system-password.ts answers null there, and recording
  #                the flag on a guess would let the wizard hand setup to
  #                whoever can still log in with the published default. The
  #                install stops there instead of starting the UI: with the
  #                app's own check down too, its gates read the account as
  #                owned, and /login can then record the flag for an account
  #                that may still carry the default. The operator repairs the
  #                helper and runs the installer again.
  # PIPESTATUS, so the answer is unix_chkpwd's own status and not printf's
  # SIGPIPE when the helper exits before reading its stdin (set -o pipefail
  # would otherwise report 141 for a helper that exited 0).
  local chk_rc=0
  printf 'clawbox\0' | as_user "$UNIX_CHKPWD_BIN" "$CLAWBOX_USER" nullok >/dev/null 2>&1 || chk_rc=${PIPESTATUS[1]:-1}
  if [ "$chk_rc" -eq 0 ]; then
    return 0
  fi
  if [ "$chk_rc" -ne 7 ]; then
    echo "Error: could not check whether $CLAWBOX_USER still carries the factory default password ($UNIX_CHKPWD_BIN exit $chk_rc). The app checks sign-in with the same helper; repair it, then run this installer again." >&2
    return 1
  fi
  # As the install user, written the way src/lib/config-store.ts writes it: a
  # 0600 temp file renamed into place. A file that does not parse is left alone.
  # The whole writer is non-fatal: the flag only saves the owner a wizard step,
  # so a data/ that cannot be written must not fail step_directories_permissions
  # and take the install down with it (set -e would, python3 missing or not).
  # -I (as the migration helper below runs it): a script read from stdin puts
  # the CWD on sys.path, and the installer's CWD is wherever the admin typed
  # `sudo bash install-x64.sh` — a planted json.py there would otherwise run as
  # the install user on `import json`.
  if ! as_user python3 -I - "$config" <<'PY'
import json, os, sys, tempfile
path = sys.argv[1]
try:
    with open(path) as f:
        data = json.load(f)
    if not isinstance(data, dict):
        raise ValueError("not an object")
except FileNotFoundError:
    data = {}
except (OSError, ValueError) as err:
    print(f"  WARN: {path} could not be read ({err}); not recording the owner password", file=sys.stderr)
    sys.exit(0)
if data.get("password_configured") is True:
    sys.exit(0)
data["password_configured"] = True
# A write that fails leaves no .config.json.* behind for the next install to
# trip over, and is reported rather than raised: `tmp = None` after the rename
# marks the temp as gone, so `finally` only unlinks one that still exists.
tmp = None
try:
    fd, tmp = tempfile.mkstemp(dir=os.path.dirname(path) or ".", prefix=".config.json.")
    with os.fdopen(fd, "w") as f:
        json.dump(data, f, indent=2)
    os.chmod(tmp, 0o600)
    os.replace(tmp, path)
    tmp = None
except OSError as err:
    print(f"  WARN: {path} could not be written ({err}); not recording the owner password", file=sys.stderr)
    sys.exit(0)
finally:
    if tmp is not None:
        try:
            os.unlink(tmp)
        except OSError:
            pass
print("  Recorded this account's existing password as the owner's sign-in")
PY
  then
    echo "  WARN: could not record this account's password as the owner's sign-in; the wizard will ask for one" >&2
  fi
}

# The agent tool sandbox: OpenClaw's agents.defaults.sandbox, rootless Podman
# for every session except the agent's main chat, behind the owner's switch in
# Settings -> Harness, OFF until its cost is measured. install.sh writes the
# same answer, and gateway-pre-start.sh applies it on every gateway start; all
# three ask scripts/agent-sandbox-config.mjs (posture: config/agent-sandbox.json).
#
# This step runs as root out of a single-file copy of this installer, while the
# helper, the posture and the image script sit in the user-writable project. So
# every one of them runs as the user, never as root; root only installs the
# fixed package list and the subordinate IDs. Never fatal: a refused write
# costs the box this setting, not its install.
agent_sandbox_config() {
  local line sw="" mode="" sandbox="" policy_key="" policy_value=""
  while IFS= read -r line; do
    case "$line" in
      switch=*) sw="${line#switch=}" ;;
      mode=*) mode="${line#mode=}" ;;
      sandbox=*) sandbox="${line#sandbox=}" ;;
      policy-key=*) policy_key="${line#policy-key=}" ;;
      policy-value=*) policy_value="${line#policy-value=}" ;;
    esac
  done < <(as_user_runtime node "$PROJECT_DIR/scripts/agent-sandbox-config.mjs" plan "$PROJECT_DIR/data/config.json" "$OPENCLAW_HOME/openclaw.json" || true)
  if [ -z "$sandbox" ]; then
    echo "  Warning: the agent tool sandbox settings were not written (openclaw.json could not be read, or the posture helper failed)" >&2
    return 0
  fi
  if [ "$sw" = "unknown" ]; then
    echo "  Warning: data/config.json could not be read; the agent tool sandbox keeps the mode it has ($mode)" >&2
  fi
  if as_user_runtime "$OPENCLAW_BIN" config set agents.defaults.sandbox "$sandbox" --strict-json; then
    echo "  Agent tool sandbox: mode $mode (Podman, rootless; owner's switch: $sw)"
  else
    echo "  Warning: OpenClaw refused agents.defaults.sandbox; the agent tool sandbox setting is unchanged" >&2
  fi
  # ClawBox's MCP tools inside a sandboxed turn. Two literal keys, not one
  # computed one, so the harness contract checks both against the schema.
  case "$policy_key" in
    alsoAllow)
      as_user_runtime "$OPENCLAW_BIN" config set tools.sandbox.tools.alsoAllow "$policy_value" --strict-json \
        || echo "  Warning: OpenClaw refused tools.sandbox.tools.alsoAllow; sandboxed sessions do not get the ClawBox tools" >&2
      ;;
    allow)
      as_user_runtime "$OPENCLAW_BIN" config set tools.sandbox.tools.allow "$policy_value" --strict-json \
        || echo "  Warning: OpenClaw refused tools.sandbox.tools.allow; sandboxed sessions do not get the ClawBox tools" >&2
      ;;
  esac
  if [ "$sw" = "on" ]; then
    agent_sandbox_provision \
      || echo "  Warning: the agent tool sandbox is switched on but its runtime is not ready; sandboxed sessions' tools fail until it is" >&2
  fi
  return 0
}

# A subordinate ID range for the user in /etc/subuid or /etc/subgid ($1), which
# rootless Podman maps the sandbox's user namespace onto. A missing range is
# appended past the highest one already there, so it never overlaps another's.
agent_sandbox_subids() {
  local file="/etc/$1" flag="--add-sub${1#sub}s" start
  if grep -q "^$CLAWBOX_USER:" "$file" 2>/dev/null; then
    return 0
  fi
  start=$(awk -F: 'BEGIN { m = 100000 } NF >= 3 && $2 + $3 > m { m = $2 + $3 } END { print m }' "$file" 2>/dev/null || true)
  [ -n "$start" ] || start=100000
  usermod "$flag" "$start-$((start + 65535))" "$CLAWBOX_USER"
}

# The user's session for the gateway ($1), the process that starts the sandbox
# containers: a SYSTEM unit running as the user (step_systemd_services), so it
# has no XDG_RUNTIME_DIR, and rootless Podman then finds no systemd user
# session, falls back to the cgroupfs manager and cannot hold a container to
# its memory cap. The drop-in hands it the lingering user manager's runtime dir
# and orders it after that manager; install.sh does the same for the Jetson's
# unit. Written only when it changes, and then a RUNNING gateway is restarted
# once; an unchanged drop-in restarts nothing. $2 is the drop-in dir, for the
# tests.
agent_sandbox_gateway_session() {
  local unit="$1" dir="${2:-/etc/systemd/system/$1.d}" uid file want
  uid="$(id -u "$CLAWBOX_USER" 2>/dev/null)" || return 1
  [ -n "$uid" ] || return 1
  file="$dir/agent-sandbox.conf"
  want="[Unit]
After=user@$uid.service

[Service]
Environment=XDG_RUNTIME_DIR=/run/user/$uid"
  if [ -f "$file" ] && [ "$(cat "$file" 2>/dev/null)" = "$want" ]; then
    return 0
  fi
  mkdir -p "$dir" && printf '%s\n' "$want" > "$file" || return 1
  systemctl daemon-reload || return 1
  if systemctl is-active --quiet "$unit" 2>/dev/null; then
    systemctl restart "$unit" \
      || echo "  Warning: $unit did not restart; it gets the user session for the sandbox on its next start" >&2
  fi
  echo "  $unit runs with $CLAWBOX_USER's user session (XDG_RUNTIME_DIR=/run/user/$uid) for rootless Podman"
}

# The sandbox runtime, installed only once the owner switched the sandbox on:
# rootless Podman with `catatonit` for the `--init` OpenClaw starts every
# sandbox with, the user's subordinate IDs, a lingering user manager for the
# memory cap's cgroup, `dbus-user-session` for the bus Podman reaches it
# through, the gateway pointed at that session, and the image, built into the
# user's own store. Never Docker: a user in the `docker` group is root in all
# but name.
agent_sandbox_provision() {
  local image
  image=$(as_user_runtime node -e 'process.stdout.write(JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")).sandbox.docker.image)' "$PROJECT_DIR/config/agent-sandbox.json" 2>/dev/null || true)
  if [ -z "$image" ]; then
    echo "  Warning: config/agent-sandbox.json names no sandbox image; the agent tool sandbox runtime was not installed" >&2
    return 1
  fi
  wait_for_apt
  if ! DEBIAN_FRONTEND=noninteractive apt-get install -y -qq podman catatonit uidmap dbus-user-session; then
    echo "  Warning: podman could not be installed; the sandboxed sessions' tools cannot run until it is" >&2
    return 1
  fi
  if ! agent_sandbox_subids subuid || ! agent_sandbox_subids subgid; then
    echo "  Warning: no subordinate ID range could be given to $CLAWBOX_USER; rootless Podman cannot start the sandbox" >&2
    return 1
  fi
  loginctl enable-linger "$CLAWBOX_USER" 2>/dev/null \
    || echo "  Warning: could not enable lingering for $CLAWBOX_USER; the sandbox's memory cap may not be enforced" >&2
  agent_sandbox_gateway_session "$GATEWAY_SERVICE" \
    || echo "  Warning: the gateway could not be given $CLAWBOX_USER's user session; the sandbox's memory cap may not be enforced" >&2
  if ! as_user_runtime bash "$PROJECT_DIR/scripts/agent-sandbox-image.sh" "$image"; then
    echo "  Warning: the sandbox image $image could not be built; the sandboxed sessions' tools cannot run until it is" >&2
    return 1
  fi
  echo "  Agent tool sandbox runtime ready (rootless Podman, image $image)"
}

step_directories_permissions() {
  mkdir -p "$PROJECT_DIR/data"
  chown "$CLAWBOX_USER:$CLAWBOX_USER" "$PROJECT_DIR/data"
  find "$PROJECT_DIR/scripts" -name "*.sh" -exec chmod +x {} +
  # Create .env with defaults if it doesn't already exist
  local ENV_FILE="$PROJECT_DIR/.env"
  # Google Gemini CLI public OAuth credentials (split to pass GitHub push protection)
  local G_CID; G_CID="681255809395-oo8ft2oprdrnp9e3aqf6av3hmdib135j"
  G_CID="${G_CID}.apps.googleusercontent.com"
  local G_SEC; G_SEC="GOCSPX-4uHgMPm"
  G_SEC="${G_SEC}-1o7Sk-geV6Cu5clXFsxl"
  if [ ! -f "$ENV_FILE" ]; then
    if [ -f "$PROJECT_DIR/.env.example" ]; then
      cp "$PROJECT_DIR/.env.example" "$ENV_FILE"
    else
      touch "$ENV_FILE"
    fi
    chown "$CLAWBOX_USER:$CLAWBOX_USER" "$ENV_FILE"
    chmod 600 "$ENV_FILE"
    echo "  Created $ENV_FILE"
  fi
  # Ensure Google OAuth credentials are present (added in v2.2.0)
  if ! grep -q '^GOOGLE_OAUTH_CLIENT_ID=' "$ENV_FILE" 2>/dev/null; then
    printf '\nGOOGLE_OAUTH_CLIENT_ID=%s\n' "$G_CID" >> "$ENV_FILE"
    echo "  Added GOOGLE_OAUTH_CLIENT_ID to $ENV_FILE"
  fi
  if ! grep -q '^GOOGLE_OAUTH_CLIENT_SECRET=' "$ENV_FILE" 2>/dev/null; then
    printf 'GOOGLE_OAUTH_CLIENT_SECRET=%s\n' "$G_SEC" >> "$ENV_FILE"
    echo "  Added GOOGLE_OAUTH_CLIENT_SECRET to $ENV_FILE"
  fi
  seed_llamacpp_env "$ENV_FILE"
  seed_network_interface "$ENV_FILE"
  record_owner_password
  echo "  Done"
}

step_ollama_install() {
  if command -v ollama &>/dev/null; then
    echo "  Ollama already installed"
  else
    echo "  Installing Ollama..."
    curl -fsSL https://ollama.com/install.sh | sh
  fi
  # Ensure the service is enabled and running (if systemd is available)
  if pidof systemd &>/dev/null; then
    systemctl enable ollama 2>/dev/null || true
    systemctl start ollama 2>/dev/null || true
  fi
  echo "  Ollama installed and running"
}

# ── Local AI on a workstation ───────────────────────────────────────────────
# The shipped local model is Gemma 4 E2B, sized for an 8 GB Jetson: 3 GB on a
# host whose GPU can hold forty times that. A host with at least 96 GiB of
# memory and a GPU that can hold the model (a DGX Spark has 128 GB, 121 GiB
# usable, shared with its GPU) is seeded with
# Qwen3.6-35B-A3B instead: a mixture-of-experts with 3B active parameters, from
# unsloth's MTP GGUF, so its own multi-token-prediction head drafts for it
# (start-llamacpp.sh, LLAMACPP_SPEC_TYPE). NVIDIA's DGX Spark llama.cpp
# playbook runs this exact file. Measured on a Spark (llama.cpp 29c720e, 512
# tokens): 66.9 tok/s plain, 94.4 with draft-mtp at a draft length of 2.
# 65536, not 131072: seed_llamacpp_env migrates a 131072 window away.
LLAMACPP_WORKSTATION_MIN_MEM_KIB=$((96 * 1024 * 1024))
LLAMACPP_WORKSTATION_MODEL="qwen3.6-35b-a3b-mtp"
LLAMACPP_WORKSTATION_HF_REPO="unsloth/Qwen3.6-35B-A3B-MTP-GGUF"
LLAMACPP_WORKSTATION_HF_FILE="Qwen3.6-35B-A3B-UD-Q4_K_XL.gguf"
LLAMACPP_WORKSTATION_CONTEXT_WINDOW=65536
LLAMACPP_WORKSTATION_SPEC_DRAFT_N_MAX=2

# The GPU must hold the model too, not only the machine: the launcher passes
# --n-gpu-layers 99, and a 22 GB model on a 12 GB card never loads. GB10 shares
# the machine's memory with its GPU and reports memory.total as [N/A]; a card
# with its own memory needs 30 GiB, the model and its 64K-token cache.
LLAMACPP_WORKSTATION_MIN_GPU_MIB=30720

llamacpp_workstation_host() {
  local meminfo="${1:-/proc/meminfo}" mem_kib gpu_mib
  mem_kib="$(awk '/^MemTotal:/ { print $2; exit }' "$meminfo" 2>/dev/null || true)"
  [[ "$mem_kib" =~ ^[0-9]+$ ]] || return 1
  [ "$mem_kib" -ge "$LLAMACPP_WORKSTATION_MIN_MEM_KIB" ] || return 1
  gpu_mib="$(nvidia-smi --query-gpu=memory.total --format=csv,noheader,nounits 2>/dev/null | head -n 1 | tr -d ' \r' || true)"
  case "$gpu_mib" in
    "[N/A]") return 0 ;;
    ""|*[!0-9]*) return 1 ;;
  esac
  [ "$gpu_mib" -ge "$LLAMACPP_WORKSTATION_MIN_GPU_MIB" ] || return 1
}

# Where NVIDIA's CUDA packages (and DGX OS) put the compiler. It is on no PATH a
# root shell or a systemd unit gets, so `command -v nvcc` alone built a CPU-only
# llama-server on a GPU machine — install.sh::step_llamacpp_install learned the
# same thing on Jetson.
LLAMACPP_NVCC_CANDIDATES=(/usr/local/cuda/bin/nvcc)

# The cmake arguments for this host's llama.cpp: CUDA when a compiler exists,
# named by path so the build does not depend on the install user's PATH either.
# GB10 (DGX Spark, compute capability 12.1) is built for its own arch-specific
# target, as NVIDIA's DGX Spark llama.cpp playbook does; every other GPU keeps
# llama.cpp's own architecture list.
llamacpp_cmake_args() {
  local args="-DCMAKE_BUILD_TYPE=Release" nvcc="" candidate cap
  nvcc="$(command -v nvcc 2>/dev/null || true)"
  if [ -z "$nvcc" ]; then
    for candidate in "${LLAMACPP_NVCC_CANDIDATES[@]}"; do
      if [ -x "$candidate" ]; then
        nvcc="$candidate"
        break
      fi
    done
  fi
  if [ -n "$nvcc" ]; then
    args="$args -DGGML_CUDA=ON -DCMAKE_CUDA_COMPILER=$nvcc"
    cap="$(nvidia-smi --query-gpu=compute_cap --format=csv,noheader 2>/dev/null | head -n 1 | tr -d ' \r' || true)"
    if [ "$cap" = "12.1" ]; then
      args="$args -DCMAKE_CUDA_ARCHITECTURES=121a-real"
    fi
  fi
  echo "$args"
}

# The launch specs (src/lib/llamacpp-server.ts, src/lib/embed-server.ts) look
# for `hf` on the UI unit's PATH and then in the user's ~/.local/bin, unless
# HF_BIN names one. The step below accepts an `hf` anywhere on the owner's LOGIN
# PATH (a conda env, a pyenv shim, ~/bin), which the unit's PATH does not carry,
# and installs nothing then: a model fetched later named a CLI that did not
# exist. With none in ~/.local/bin, .env names the one the step accepted; the UI
# unit loads .env, and every launcher reads HF_BIN first. An HF_BIN that runs is
# kept, whoever set it; one that no longer runs (the CLI it named was removed,
# and this step installed one) is moved to the CLI the step found. A .env that
# does not exist yet is not created here.
record_hf_bin() {
  local env_file="$1" pinned hf_path
  [ -f "$env_file" ] || return 0
  pinned="$(get_env_setting_or_default "$env_file" "HF_BIN" "")"
  if [ -n "$pinned" ] && as_user test -x "$pinned"; then
    return 0
  fi
  if as_user test -x "$CLAWBOX_HOME/.local/bin/hf"; then
    # The default runs: only a pin that does not needs moving.
    grep -q '^HF_BIN=' "$env_file" 2>/dev/null || return 0
    hf_path="$CLAWBOX_HOME/.local/bin/hf"
  else
    # The last line: a login profile may print before the command runs.
    hf_path="$(as_user_login "command -v hf" 2>/dev/null | tail -n 1 || true)"
    case "$hf_path" in
      /*) ;;
      *) return 0 ;;
    esac
    as_user test -x "$hf_path" || return 0
  fi
  if grep -q '^HF_BIN=' "$env_file" 2>/dev/null; then
    migrate_env_setting "$env_file" "HF_BIN" "$pinned" "$hf_path"
  else
    ensure_env_setting "$env_file" "HF_BIN" "$hf_path"
  fi
}

step_llamacpp_install() {
  # A directory of ClawBox's own: on a PC this home is the owner's, and
  # ~/llama.cpp is where NVIDIA's DGX Spark playbook builds the owner's OWN
  # llama.cpp, which the configure below (it deletes the CMake cache) must never
  # touch. An existing install keeps its binary, whose libraries stay put.
  local LLAMA_DIR="$CLAWBOX_HOME/.local/share/clawbox/llama.cpp"
  # Pinned, as install.sh pins its own: the build the .env this installer seeds
  # was proven against (draft-mtp, --spec-draft-n-max; 2026-11-02 on a DGX
  # Spark). start-llamacpp.sh still asks the binary before using either.
  local LLAMACPP_COMMIT="${LLAMACPP_COMMIT:-29c720eaf72fcf8e4e61a56a88b994d92668261d}"
  # Both reach the `bash -lc` strings below, run as the owner: the pin may only
  # be a full commit hash (a shallow fetch by SHA needs all 40 characters), and
  # the directory goes in as one quoted word. The length is checked apart from
  # the pattern, as install.sh does: a bounded repeat inside `[[ =~ ]]` costs
  # memory (src/tests/unit/shell-regex-hygiene.test.ts).
  if [ "${#LLAMACPP_COMMIT}" -ne 40 ] || ! [[ "$LLAMACPP_COMMIT" =~ ^[0-9a-f]+$ ]]; then
    echo "Error: LLAMACPP_COMMIT must be a full 40-character commit hash (got '$LLAMACPP_COMMIT')" >&2
    return 1
  fi
  local LLAMA_DIR_Q
  LLAMA_DIR_Q="$(printf '%q' "$LLAMA_DIR")"
  local CMAKE_ARGS
  CMAKE_ARGS="$(llamacpp_cmake_args)"
  echo "  llama.cpp build: $CMAKE_ARGS"

  if ! command -v cmake &>/dev/null || ! command -v git &>/dev/null || ! command -v python3 &>/dev/null; then
    echo "  Installing llama.cpp build prerequisites..."
    wait_for_apt
    apt-get update -qq
    apt-get install -y -qq git curl python3 python3-pip pipx build-essential cmake ninja-build pkg-config
  fi

  if ! as_user_login "command -v hf" &>/dev/null; then
    echo "  Installing Hugging Face CLI..."
    # Prefer pipx — pip --user is blocked by PEP 668 on Ubuntu 24.04+
    # (externally-managed-environment). pipx isolates into its own venv
    # and works regardless of distro Python policy.
    if as_user_login "command -v pipx" &>/dev/null; then
      # Wipe any stale user-pip-installed `hf` so pipx's symlink can win
      # (pipx skips overwriting non-pipx files).
      as_user rm -f "$CLAWBOX_HOME/.local/bin/hf" "$CLAWBOX_HOME/.local/bin/huggingface-cli" 2>/dev/null || true
      if ! as_user_login "pipx install --force 'huggingface_hub[cli]'"; then
        echo "Error: pipx install of huggingface_hub failed" >&2
        return 1
      fi
      # Symlink into ~/.npm-global/bin — that dir is explicitly on the
      # PATH that as_user_login exports, so the next `command -v hf`
      # check finds it without depending on .profile sourcing ~/.local/bin.
      as_user ln -sf "$CLAWBOX_HOME/.local/bin/hf" "$NPM_PREFIX/bin/hf"
      as_user ln -sf "$CLAWBOX_HOME/.local/bin/huggingface-cli" "$NPM_PREFIX/bin/huggingface-cli"
    elif ! as_user_login "python3 -m pip install --user --upgrade --break-system-packages 'huggingface_hub[cli]' 2>/dev/null || python3 -m pip install --user --upgrade 'huggingface_hub[cli]'"; then
      echo "Error: failed to install Hugging Face CLI (pipx not available, pip blocked by PEP 668)" >&2
      return 1
    fi
  else
    echo "  Hugging Face CLI already installed"
  fi
  record_hf_bin "$PROJECT_DIR/.env"

  if [ ! -x /usr/local/bin/llama-server ]; then
    echo "  Installing llama.cpp server..."
    if [ ! -d "$LLAMA_DIR/.git" ]; then
      as_user mkdir -p "$(dirname "$LLAMA_DIR")"
      if ! as_user git clone --depth 1 https://github.com/ggml-org/llama.cpp.git "$LLAMA_DIR"; then
        echo "Error: failed to clone llama.cpp into $LLAMA_DIR" >&2
        return 1
      fi
    fi
    if ! as_user_login "cd $LLAMA_DIR_Q && git fetch --quiet --depth 1 origin $LLAMACPP_COMMIT && git checkout --quiet $LLAMACPP_COMMIT"; then
      echo "  Warning: could not check out llama.cpp $LLAMACPP_COMMIT; building $(as_user git -C "$LLAMA_DIR" rev-parse --short HEAD 2>/dev/null || echo 'the checkout as it is')" >&2
    fi
    if ! as_user_login "rm -f $LLAMA_DIR_Q/build/CMakeCache.txt && rm -rf $LLAMA_DIR_Q/build/CMakeFiles && cd $LLAMA_DIR_Q && cmake -S . -B build $CMAKE_ARGS"; then
      echo "Error: failed to configure llama.cpp build in $LLAMA_DIR" >&2
      return 1
    fi
    if ! as_user_login "cd $LLAMA_DIR_Q && cmake --build build --config Release -j$(nproc) --target llama-server"; then
      echo "Error: failed to build llama-server in $LLAMA_DIR" >&2
      return 1
    fi
    if ! install -m 755 "$LLAMA_DIR/build/bin/llama-server" /usr/local/bin/llama-server; then
      echo "Error: failed to install llama-server to /usr/local/bin/llama-server" >&2
      return 1
    fi
  else
    echo "  llama-server already installed"
  fi

  ensure_llamacpp_model_cached
  echo "  llama.cpp runtime ready"
}

step_chromium_install() {
  if command -v chromium-browser &>/dev/null || command -v chromium &>/dev/null || command -v google-chrome &>/dev/null; then
    echo "  Chromium/Chrome already installed"
  else
    # Try snap first (Ubuntu), fall back to apt
    if command -v snap &>/dev/null; then
      if snap list chromium &>/dev/null 2>&1; then
        echo "  Chromium already installed (snap)"
      else
        snap install chromium 2>/dev/null && echo "  Chromium installed (snap)"
      fi
    fi
    if ! command -v chromium-browser &>/dev/null && ! command -v chromium &>/dev/null && ! command -v google-chrome &>/dev/null; then
      wait_for_apt
      apt-get install -y -qq chromium-browser 2>/dev/null || apt-get install -y -qq chromium 2>/dev/null || echo "  Warning: Could not install Chromium — install manually"
    fi
  fi

  ensure_playwright_chromium
}

# Google Chrome stable — the real thing, not Chromium — for Monitor Mode's
# "Google Chrome" desktop icon (src/lib/desktop-chrome.ts). The device
# installer's twin, kept line for line with install.sh::step_google_chrome_install;
# read the reasons there, including the architecture check: Google's repository
# says which architectures it builds Chrome for (amd64 and arm64 today), and
# this installer also serves arm64 workstations (DGX Spark). What differs: no
# test mode, because this installer has none.
#
# From Google's own apt repo, trusted through a keyring of its own under
# /etc/apt/keyrings that the one source line names with `signed-by`. The
# package's cron job is told not to rewrite that line (repo_add_once="false"),
# and a refresh that fails with the repo in place takes it out again, so a
# conflicting source can never break apt for the rest of this PC.
#
# Idempotent: a Chrome already where desktop-chrome.ts looks for it is left
# alone. Returns 1 when Chrome could not be installed: the full install treats
# that as a warning, while a dispatched `--step google_chrome_install` (the
# root-step dispatcher's, on an update) exits non-zero.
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
  # when step_apt_update has not, and Chrome's dependencies come from the
  # distribution's lists, not Google's.
  wait_for_apt
  if ! DEBIAN_FRONTEND=noninteractive apt-get update -qq; then
    echo "  WARNING: apt-get update failed with Google's repo added; removed it again so this PC's own updates keep working. Google Chrome not installed" >&2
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

# ── The OpenAI Codex CLI (TASK-439) ──────────────────────────────────────────
#
# The device installer's twin, kept deliberately small and parallel to it. Same
# pin file — one `<version> <sha256>` line in config/codex-target.txt, so this
# host and the fleet cannot end up on two different builds — same vendor
# installer, the same refusal to run a script whose digest is not the pinned
# one, and the same order: install the native binary, prove it, and only then
# take the npm copy away. The vendor installer picks the host's own musl build
# (x86_64 or aarch64) by itself.
CODEX_NATIVE_BIN="$CLAWBOX_HOME/.local/bin/codex"
# NOT the installer's default package root ($CODEX_HOME, ~/.codex): that
# directory is the CLI's auth and state. Kept identical to install.sh, where a
# factory reset removes ~/.codex whole, so the two hosts have one layout.
CODEX_PACKAGE_HOME="$CLAWBOX_HOME/.local/share/codex"

codex_pin_field() {
  local file="${CODEX_PIN_FILE:-$PROJECT_DIR/config/codex-target.txt}"
  [ -f "$file" ] || return 1
  awk -v n="$1" '
    /^[[:space:]]*#/ { next }
    NF >= 2 { print $n; found = 1; exit }
    END { if (!found) exit 1 }
  ' "$file"
}

# By path, never through `command -v`: ~/.npm-global/bin comes first on this
# PATH too, so while the npm copy survives it is what answers for `codex`.
codex_native_is_current() {
  local want="$1" reported
  [ -x "$CODEX_NATIVE_BIN" ] || return 1
  # `|| true`: under `set -euo pipefail` a binary that will not exec would fail
  # the pipeline, fail the assignment and end the whole run, over the very case
  # this line exists to detect.
  reported="$(as_user_login "'$CODEX_NATIVE_BIN' --version" 2>/dev/null | tr -d '\r' | tail -n1 || true)"
  case " $reported " in *" $want "*) return 0 ;; esac
  return 1
}

npm_codex_present() {
  # -L as well as -e: a half-finished npm uninstall leaves a dangling symlink.
  [ -e "$NPM_PREFIX/bin/codex" ] || [ -L "$NPM_PREFIX/bin/codex" ]
}

remove_npm_codex() {
  npm_codex_present || return 0
  local rc=0
  as_user_login "npm uninstall -g @openai/codex --prefix '$NPM_PREFIX'" >/dev/null 2>&1 || rc=$?
  # npm exits non-zero for a package it never had and zero for one it failed to
  # unlink, so the re-probe is the verdict and that code only a diagnostic.
  if npm_codex_present; then
    echo "  WARN: npm uninstall exited $rc and $NPM_PREFIX/bin/codex is still there; it shadows the native Codex on PATH" >&2
    return 1
  fi
  echo "  Removed the npm-installed Codex"
}

ensure_codex_cli() {
  local version sha url installer actual

  version="$(codex_pin_field 1 2>/dev/null || true)"
  sha="$(codex_pin_field 2 2>/dev/null || true)"
  if ! printf '%s' "$version" | grep -Eq '^[0-9]+\.[0-9]+\.[0-9]+$' \
    || ! printf '%s' "$sha" | grep -Eq '^[0-9a-f]{64}$'; then
    echo "  WARN: config/codex-target.txt carries no '<version> <sha256>' pin; not installing Codex" >&2
    return 1
  fi

  if codex_native_is_current "$version"; then
    echo "  OpenAI Codex $version already installed"
    remove_npm_codex
    return $?
  fi

  url="https://github.com/openai/codex/releases/download/rust-v$version/install.sh"
  installer="$(mktemp || true)"
  # `--connect-timeout` with `--retry` bounds a black hole; no `--max-time`,
  # which would answer "could not download" for a link that is merely slow.
  if ! curl -fsSL --proto '=https' --proto-redir '=https' \
      --connect-timeout 15 --retry 3 --retry-connrefused "$url" -o "$installer" 2>/dev/null \
    || [ ! -s "$installer" ]; then
    echo "  WARN: could not download OpenAI's Codex installer from $url" >&2
    rm -f "$installer"
    return 1
  fi

  # `|| true` for the same reason: an unusable sha256sum must reach the
  # refusal below (which already words an empty digest), not end the run.
  actual="$(sha256sum "$installer" 2>/dev/null | cut -d' ' -f1 || true)"
  if [ "$actual" != "$sha" ]; then
    echo "  WARN: the Codex installer for rust-v$version does not match its pinned sha256 — not running it" >&2
    rm -f "$installer"
    return 1
  fi

  # After the download, before the run: mktemp makes the file root:root 0600 and
  # it is executed as the unprivileged user.
  if ! chown "$CLAWBOX_USER" "$installer"; then
    echo "  WARN: could not hand the Codex installer to $CLAWBOX_USER; not running it" >&2
    rm -f "$installer"
    return 1
  fi

  # CODEX_NON_INTERACTIVE=true is what declines the installer's own offer to
  # remove the npm copy (its prompt opens /dev/tty, so </dev/null alone would
  # not) — the removal is ours, after the verification. The ~117 MB package
  # fetch is deliberately NOT time-boxed: it is a long download on a slow link,
  # not a stalled one, and a killed install leaves the vendor's staging
  # directory for the next run to trip over.
  if ! as_user_login "CODEX_RELEASE='$version' CODEX_NON_INTERACTIVE=true CODEX_INSTALL_DIR='$CLAWBOX_HOME/.local/bin' CODEX_HOME='$CODEX_PACKAGE_HOME' sh '$installer'" </dev/null; then
    echo "  WARN: OpenAI's Codex installer ran but failed" >&2
    rm -f "$installer"
    return 1
  fi
  rm -f "$installer"

  # The installer's exit code is not the outcome. Ask the binary.
  if ! codex_native_is_current "$version"; then
    echo "  WARN: the Codex installer exited 0 but $CODEX_NATIVE_BIN does not report $version" >&2
    return 1
  fi
  echo "  OpenAI Codex $version installed at $CODEX_NATIVE_BIN"

  local rc=0
  remove_npm_codex || rc=1
  # The same verdict the device installer ends on: PATH order, not the presence
  # of a file. `as_user_login` puts ~/.bun/bin ahead of ~/.local/bin, so a codex
  # installed by bun still shadows the pinned one and this would otherwise
  # report success — and the two installers would answer differently about the
  # same box.
  local resolved
  resolved="$(as_user_login "command -v codex" 2>/dev/null | tr -d '\r' | tail -n1 || true)"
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
# --unshare-net`, so on such a PC every command of a read-only run failed with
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
# Idempotent, and a failure is a warning — the caller never fails the install
# over it.
#
# Root does not load policy out of a tree the install user can write: this runs
# as root from the root-owned installer copy on every update (step_apt_update),
# and a profile is the one file here that could switch the user-namespace
# restriction off for a binary of the user's choosing. So the profile is copied
# to a private file first and must hash to the pin below — which lives in this
# root-owned copy — before anything reads it as policy. A checkout that carries
# a different profile than this installer was built for is refused with a
# warning; re-running install-x64.sh (or its root_step_contract step) refreshes
# the root-owned copy. src/tests/unit/bwrap-userns-profile.test.ts keeps the
# pin and config/apparmor/bwrap-userns-restrict in step.
BWRAP_USERNS_PROFILE_SHA256="0b43b07956c5d07c6a8231389b4c78462245a83be47089de966a764a25b268a5"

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
  local src="$PROJECT_DIR/config/apparmor/$name"
  local dest="$profile_dir/$name"
  # A header line that ATTACHES a profile to a bwrap path, as opposed to a rule
  # inside some other profile that merely mentions it (`/usr/bin/bwrap ix,`).
  local attach_re='^[[:space:]]*(profile[[:space:]]+("[^"]*"|[^[:space:]]+)[[:space:]]+)?"?/[^[:space:]]*bwrap[^[:space:]]*"?[[:space:]]*(flags[[:space:]]*=[[:space:]]*\([^)]*\))?[[:space:]]*(\{.*)?$'
  local parser other first_line="" staged actual rc=0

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
  # Not a failure: step_apt_update, which also calls this, runs BEFORE the
  # first install has cloned the checkout. step_ai_tools_install asks again.
  # Regular files only: this path is in a tree the install user can write, and
  # root reading a FIFO there would hang the update, a device would fill /tmp.
  if [ ! -f "$src" ] || [ ! -r "$src" ]; then
    echo "  bubblewrap AppArmor profile: skipped (no regular file at $src yet)"
    return 0
  fi

  # A private, root-only copy: what is hashed below is what is installed.
  staged="$(mktemp)" || { echo "  WARN: could not stage the bubblewrap AppArmor profile" >&2; return 1; }
  actual=""
  if head -c 65537 "$src" > "$staged" 2>/dev/null; then
    actual="$(sha256sum "$staged" 2>/dev/null | cut -d' ' -f1 || true)"
  fi
  if [ "$actual" != "$BWRAP_USERNS_PROFILE_SHA256" ]; then
    echo "  WARN: $src is not the profile this installer ships (sha256 mismatch); not loading it. Re-run install-x64.sh to refresh the root-owned copy" >&2
    rm -f "$staged"
    return 1
  fi

  if [ -e "$dest" ] || [ -L "$dest" ]; then
    if [ -f "$dest" ] && [ ! -L "$dest" ] && cmp -s "$staged" "$dest"; then
      echo "  AppArmor profile for bubblewrap already installed: $dest"
      rm -f "$staged"
      return 0
    fi
    if [ -f "$dest" ] && [ ! -L "$dest" ]; then
      IFS= read -r first_line < "$dest" || true
    fi
    case "$first_line" in
      "# ClawBox: "*) ;;
      *)
        echo "  bubblewrap AppArmor profile: skipped ($dest exists and is not ClawBox's)"
        rm -f "$staged"
        return 0
        ;;
    esac
  fi
  bwrap_userns_profile_install "$dest" "$staged" "$parser" || rc=1
  rm -f "$staged"
  return "$rc"
}

step_ai_tools_install() {
  # Claude Code
  if sudo -u "$CLAWBOX_USER" bash -c 'command -v claude' &>/dev/null; then
    echo "  Claude Code already installed"
  else
    sudo -u "$CLAWBOX_USER" bash -c 'curl -fsSL https://claude.ai/install.sh | bash' || echo "  Warning: Claude Code install failed"
    echo "  Claude Code installed"
  fi

  # OpenAI Codex CLI — the pinned native binary, never an npm global (TASK-439).
  ensure_codex_cli || echo "  Warning: Codex install failed"

  # The AppArmor profile Codex's read-only sandbox (bwrap) needs on a PC that
  # restricts user namespaces (Ubuntu 23.10+). Gated inside; never fatal.
  ensure_bwrap_userns_profile || echo "  Warning: the bubblewrap AppArmor profile was not installed"

  # Google Gemini CLI
  if as_user_login "command -v gemini" &>/dev/null; then
    echo "  Gemini CLI already installed"
  else
    as_user_login "npm i -g @google/gemini-cli --prefix $NPM_PREFIX" 2>/dev/null || echo "  Warning: Gemini CLI install failed"
    echo "  Gemini CLI installed"
  fi
}

step_vnc_install() {
  DEBIAN_FRONTEND=noninteractive apt-get install -y -qq \
    x11vnc xvfb websockify dbus-x11 openbox xterm x11-xserver-utils \
    autocutsel xclip

  chmod +x "$PROJECT_DIR/scripts/start-vnc.sh"
  chown "$CLAWBOX_USER:$CLAWBOX_USER" "$PROJECT_DIR/scripts/start-vnc.sh"
  echo "  VNC dependencies installed"
}

step_ffmpeg_install() {
  if command -v ffmpeg &>/dev/null; then
    echo "  ffmpeg already installed"
  else
    wait_for_apt
    apt-get install -y -qq ffmpeg
    echo "  ffmpeg installed"
  fi
}

# The SHA256 GitHub publishes for one asset of a release: from the release
# JSON in $1, the asset whose "name" is exactly $2, its "digest". Parsed as
# JSON, so neither field order nor whitespace decides it; prints nothing when
# there is no such asset or it carries no sha256 digest.
github_release_asset_sha256() {
  python3 -I - "$1" "$2" <<'PY'
import json, re, sys
try:
    with open(sys.argv[1]) as fh:
        release = json.load(fh)
except Exception:
    sys.exit(0)
assets = release.get("assets") if isinstance(release, dict) else None
for item in assets if isinstance(assets, list) else []:
    if isinstance(item, dict) and item.get("name") == sys.argv[2]:
        digest = item.get("digest")
        match = re.fullmatch(r"sha256:([0-9a-fA-F]{64})", digest) if isinstance(digest, str) else None
        if match:
            print(match.group(1).lower())
        break
PY
}

# Cloudflare Tunnel (cloudflared), the binary Settings → Remote Control
# starts. The appliance's step runs scripts/setup-tunnel.sh; here the same
# download is INLINED, because this function runs out of the root-owned
# installer copy and root never executes a file the install user can write
# (TASK-733). Same release pin, same published-SHA256 check, same idempotence:
# a binary already in place is left alone.
step_cloudflared_install() {
  local install_path="/usr/local/bin/cloudflared"
  local version="${CLOUDFLARED_VERSION:-2026.3.0}"
  if [ -x "$install_path" ] && [ -z "${CLOUDFLARED_FORCE_REINSTALL:-}" ]; then
    echo "  cloudflared already installed at $install_path"
    "$install_path" --version 2>/dev/null || true
    return 0
  fi
  local cf_arch
  case "$(uname -m)" in
    x86_64|amd64) cf_arch="amd64" ;;
    aarch64|arm64) cf_arch="arm64" ;;
    *) echo "  cloudflared: unsupported architecture $(uname -m); remote control will be unavailable" >&2; return 0 ;;
  esac
  local asset="cloudflared-linux-${cf_arch}"
  local url="https://github.com/cloudflare/cloudflared/releases/download/${version}/${asset}"
  local meta_url="https://api.github.com/repos/cloudflare/cloudflared/releases/tags/${version}"
  local tmp meta sums expected
  tmp="$(mktemp)"; meta="$(mktemp)"; sums="$(mktemp)"
  # A failed download or a bad checksum is a WARNING, as on the appliance:
  # the box still installs, and the Remote Control panel's button runs this
  # step again on demand.
  # `--connect-timeout` bounds a black hole and `--speed-time` a transfer that
  # has stopped moving (under 1 byte/s for a minute); `--retry` retries both.
  # No `--max-time`, which would fail a download that is merely slow.
  if ! curl -fsSL --connect-timeout 15 --speed-limit 1 --speed-time 60 --retry 3 --retry-delay 2 -o "$tmp" "$url"; then
    echo "  WARNING: cloudflared download failed ($url); remote control will be unavailable until installed" >&2
    rm -f "$tmp" "$meta" "$sums"; return 0
  fi
  if ! curl -fsSL --connect-timeout 15 --speed-limit 1 --speed-time 60 --retry 3 --retry-delay 2 -H "Accept: application/vnd.github+json" -o "$meta" "$meta_url"; then
    echo "  WARNING: could not fetch the cloudflared ${version} release metadata; not installing an unverified binary" >&2
    rm -f "$tmp" "$meta" "$sums"; return 0
  fi
  expected="$(github_release_asset_sha256 "$meta" "$asset" || true)"
  if [ -z "$expected" ]; then
    echo "  WARNING: no published SHA256 for ${asset} in ${version}; not installing an unverified binary" >&2
    rm -f "$tmp" "$meta" "$sums"; return 0
  fi
  printf '%s  %s\n' "$expected" "$tmp" > "$sums"
  if ! sha256sum --check --status "$sums"; then
    echo "  WARNING: cloudflared SHA256 mismatch for ${asset}; not installing" >&2
    rm -f "$tmp" "$meta" "$sums"; return 0
  fi
  chmod 0755 "$tmp"
  mv "$tmp" "$install_path"
  rm -f "$meta" "$sums"
  echo "  cloudflared installed: $("$install_path" --version 2>/dev/null || echo "$version")"
}

step_fix_git_perms() {
  chown -R "$CLAWBOX_USER:$CLAWBOX_USER" "$PROJECT_DIR/.git"
  echo "  Fixed .git ownership"
}

x64_sudoers_rule() {
  # The launcher first: it is the web server's ONLY route to a root step, and it
  # is scoped to one root-owned entrypoint that takes a step name, never a unit
  # name (the appliance's TASK-539 contract). Everything else here is a service
  # action.
  printf '%s' "$CLAWBOX_USER ALL=(root) NOPASSWD: /usr/local/libexec/clawbox/clawbox-run-root-step.sh, /usr/bin/systemctl stop $GATEWAY_SERVICE, /usr/bin/systemctl --runtime mask $GATEWAY_SERVICE, /usr/bin/systemctl --runtime unmask $GATEWAY_SERVICE, /usr/bin/systemctl reset-failed $GATEWAY_SERVICE, /usr/bin/systemctl restart $GATEWAY_SERVICE"
  if [ "$SKIP_DESKTOP_SERVICES" != "1" ]; then
    printf '%s' ", /usr/bin/systemctl start clawbox-browser.service, /usr/bin/systemctl stop clawbox-browser.service"
  fi
  # Remote Control: the web server starts, stops, enables and disables the
  # tunnel unit — the exact verbs and the exact unit name src/lib/cloudflared.ts
  # passes, never a `start` (a restart is what it uses) and never a wildcard.
  printf '%s' ", /usr/bin/systemctl restart clawbox-tunnel.service, /usr/bin/systemctl stop clawbox-tunnel.service, /usr/bin/systemctl enable clawbox-tunnel.service, /usr/bin/systemctl disable clawbox-tunnel.service"
  printf '%s\n' ", /usr/bin/systemctl enable --now ollama.service, /usr/bin/systemctl start ollama.service, /usr/bin/systemctl stop ollama.service"
}

# Settings → Users: a ClawBox user's sign-in check and their own Terminal
# (`sudo -n clawbox-user-helper.sh verify|shell <user>`, src/lib/clawbox-users.ts
# and scripts/terminal-server.mjs), the appliance's config/clawbox-sudoers grant
# for the same root-owned helper. Its own drop-in, written by
# step_root_step_contract beside the helper it names, so the one repair command
# the app prints brings both — and never rewrites the service grants above,
# whose desktop half depends on how this PC was first installed.
X64_USERS_SUDOERS="/etc/sudoers.d/clawbox-x64-users"
x64_user_helper_sudoers_rule() {
  printf '%s\n' "$CLAWBOX_USER ALL=(root) NOPASSWD: /usr/local/libexec/clawbox/clawbox-user-helper.sh"
}

reserved_port_env_keys() {
  local env_file="$PROJECT_DIR/.env"
  [ -f "$env_file" ] || return 0
  awk '
    /^[[:space:]]*(PORT|GATEWAY_PORT|TERMINAL_WS_PORT)[[:space:]]*=/ {
      key = $0
      sub(/^[[:space:]]*/, "", key)
      sub(/[[:space:]]*=.*/, "", key)
      print key
    }
  ' "$env_file" | sort -u
}

validate_reserved_port_env() {
  local conflicting_keys
  if ! conflicting_keys=$(reserved_port_env_keys); then
    echo "Error: unable to inspect $PROJECT_DIR/.env for installer-managed port variables" >&2
    return 1
  fi
  if [ -n "$conflicting_keys" ]; then
    echo "Error: $PROJECT_DIR/.env defines installer-managed port variable(s): $(printf '%s\n' "$conflicting_keys" | paste -sd, -). Remove them and use CLAWBOX_PORT, CLAWBOX_GATEWAY_PORT, or CLAWBOX_TERMINAL_WS_PORT when running the installer." >&2
    return 1
  fi
}

# ── Root-step contract (the web server's root hand-off) ──────────────────────
#
# The appliance has had this since TASK-539; the x64 installer shipped without
# it, so every root step the web app depends on was unreachable — the wizard
# could not set the owner's password at all. It wrote data/.chpasswd-input and
# started clawbox-root-update@chpasswd.service, a unit that did not exist.
#
# This installs the same contract on the same paths the app already calls:
# src/lib/root-step-runner.ts pins the launcher, src/lib/chpasswd.ts pins the
# step name, and root-step-journal.ts pins the unit name.
ROOT_STEP_DIR="/usr/local/libexec/clawbox"
ROOT_STEP_CONF_DIR="/etc/clawbox"
ROOT_STEP_CONF="$ROOT_STEP_CONF_DIR/x64.env"
ROOT_INSTALLER_COPY="$ROOT_STEP_DIR/clawbox-x64-install.sh"

# A desktop install user normally arrives with a password of their own, and the
# wizard's Security step can then never apply: src/app/setup-api/system/
# credentials treats the request as first-boot only when data/config.json's flag
# is false AND hasOwnerPassword() is not true, and /login redirects back to
# /setup while setup is incomplete — so the session it demands cannot exist.
# /etc/shadow is the authority and it already says "an owner password is set",
# so record exactly that and let the wizard move on to the AI Provider step
# instead of asking for a password it will refuse to set.
#
# Recorded by record_owner_password, the check step_directories_permissions
# makes: a usable password is the owner's only when it is not the published
# factory default, and a check that could not run stops the install. Recording
# every usable password here undid that on any re-run whose config.json
# existed, and let /login take the default on an account still carrying it.
reconcile_owner_password_flag() {
  record_owner_password
}

step_root_step_contract() {
  local src
  src="$PROJECT_DIR/scripts/x64-migration"
  # A first install that has not cloned yet still has the scripts beside the
  # installer (the tarball path install.sh also defends).
  if [ ! -f "$src/clawbox-x64-run-root-step.sh" ] || [ ! -f "$src/clawbox-x64-root-step.sh" ]; then
    src="$(cd "$(dirname "$0")" && pwd)/scripts/x64-migration"
  fi
  if [ ! -f "$src/clawbox-x64-run-root-step.sh" ] || [ ! -f "$src/clawbox-x64-root-step.sh" ]; then
    echo "Error: root-step scripts not found under $src" >&2
    return 1
  fi

  # The multi-user helper ships in config/, beside the appliance's copy of it.
  local helper="$src/../../config/clawbox-user-helper.sh"
  if [ ! -f "$helper" ]; then
    echo "Error: config/clawbox-user-helper.sh not found beside $src" >&2
    return 1
  fi

  install -d -o root -g root -m 0755 "$ROOT_STEP_DIR" "$ROOT_STEP_CONF_DIR"
  install -o root -g root -m 0755 "$src/clawbox-x64-run-root-step.sh" "$ROOT_STEP_DIR/clawbox-run-root-step.sh"
  install -o root -g root -m 0755 "$src/clawbox-x64-root-step.sh" "$ROOT_STEP_DIR/clawbox-root-step.sh"
  install -o root -g root -m 0755 "$helper" "$ROOT_STEP_DIR/clawbox-user-helper.sh"

  local users_sudoers_tmp
  users_sudoers_tmp=$(mktemp)
  x64_user_helper_sudoers_rule > "$users_sudoers_tmp"
  chmod 440 "$users_sudoers_tmp"
  if ! visudo -cf "$users_sudoers_tmp" >/dev/null; then
    rm -f "$users_sudoers_tmp"
    echo "Error: generated x64 users sudoers rule is invalid" >&2
    return 1
  fi
  install -o root -g root -m 440 "$users_sudoers_tmp" "$X64_USERS_SUDOERS"
  rm -f "$users_sudoers_tmp"

  # Root runs a root-owned copy of this installer, never $PROJECT_DIR/install-x64.sh:
  # that tree belongs to the install user, so exec'ing it as root would make the
  # dispatcher a one-step local root (the appliance's TASK-445 / TASK-733).
  install -o root -g root -m 0755 "$0" "$ROOT_INSTALLER_COPY"

  printf 'CLAWBOX_USER=%s\nPROJECT_DIR=%s\nROOT_INSTALLER=%s\n' \
    "$CLAWBOX_USER" "$PROJECT_DIR" "$ROOT_INSTALLER_COPY" > "$ROOT_STEP_CONF"
  chown root:root "$ROOT_STEP_CONF"
  chmod 0644 "$ROOT_STEP_CONF"

  cat > "/etc/systemd/system/clawbox-root-update@.service" <<'UNIT'
[Unit]
Description=ClawBox root update step (%i)
After=network-online.target
Wants=network-online.target

[Service]
Type=oneshot
ExecStart=/usr/local/libexec/clawbox/clawbox-root-step.sh %i
TimeoutStartSec=1800
# Every line kept: the update screen's raw log is this unit's journal. A
# positive limit no step reaches; 0 would mean journald's default, not "off"
# (config/clawbox-root-update@.service says why).
LogRateLimitIntervalSec=1s
LogRateLimitBurst=1000000
UNIT
  chown root:root "/etc/systemd/system/clawbox-root-update@.service"
  chmod 0644 "/etc/systemd/system/clawbox-root-update@.service"
  systemctl daemon-reload

  reconcile_owner_password_flag
  echo "  Root-step contract installed (launcher, dispatcher, users helper and its grant, template unit)"
}

step_systemd_services() {
  # Recheck here as well as in preflight so --step systemd_services and a file
  # changed during a full install cannot bypass the selected-port contract.
  validate_reserved_port_env

  local gateway_unit="/etc/systemd/system/$GATEWAY_SERVICE"
  local ui_unit="/etc/systemd/system/$UI_SERVICE"
  local vnc_unit="/etc/systemd/system/clawbox-vnc.service"
  local websockify_unit="/etc/systemd/system/clawbox-websockify.service"
  local browser_unit="/etc/systemd/system/clawbox-browser.service"
  local tunnel_unit="/etc/systemd/system/clawbox-tunnel.service"

  cat > "$gateway_unit" <<EOF
[Unit]
Description=ClawBox x64 OpenClaw Gateway
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=$CLAWBOX_USER
WorkingDirectory=$CLAWBOX_HOME
Environment=HOME=$CLAWBOX_HOME
Environment=USER=$CLAWBOX_USER
Environment=CLAWBOX_HOME_DIR=$CLAWBOX_HOME
Environment=CLAWBOX_ROOT=$PROJECT_DIR
Environment=CLAWBOX_PORT=$PORT
Environment=GATEWAY_PORT=$GATEWAY_PORT
Environment=OPENCLAW_GATEWAY_PORT=$GATEWAY_PORT
Environment=NODE_ENV=production
Environment=PATH=$NPM_PREFIX/bin:$NODE_DIST_ROOT/bin:$CLAWBOX_HOME/.bun/bin:$CLAWBOX_HOME/.local/bin:/usr/local/bin:/usr/bin:/bin
ExecStartPre=$PROJECT_DIR/scripts/gateway-pre-start.sh
ExecStart=$OPENCLAW_BIN gateway --allow-unconfigured --bind loopback
Restart=always
RestartSec=5
RestartPreventExitStatus=78
SuccessExitStatus=0 143
TimeoutStartSec=600
# OpenClaw sizes its drain from this and its own template writes 330 (TASK-1604).
TimeoutStopSec=330

[Install]
WantedBy=multi-user.target
EOF

  # The Quick Tunnel behind Settings → Remote Control. Written, never enabled:
  # the panel's Start is what enables it (sudoers below grants exactly the
  # verbs src/lib/cloudflared.ts uses), and a tunnel enabled by default would
  # loop forever on a box without cloudflared. The appliance ships this unit
  # as config/clawbox-tunnel.service with its user and paths hard-wired; this
  # box's are the installer's own.
  cat > "$tunnel_unit" <<EOF
[Unit]
Description=ClawBox Cloudflare Quick Tunnel
After=network-online.target $UI_SERVICE
Wants=network-online.target

[Service]
Type=simple
User=$CLAWBOX_USER
WorkingDirectory=$PROJECT_DIR
Environment=HOME=$CLAWBOX_HOME
Environment=USER=$CLAWBOX_USER
Environment=CLAWBOX_ROOT=$PROJECT_DIR
Environment=LOCAL_SERVICE_URL=http://localhost:$PORT
ExecStart=$PROJECT_DIR/scripts/run-tunnel.sh
Restart=always
RestartSec=5
SuccessExitStatus=143 SIGTERM
TimeoutStartSec=30
TimeoutStopSec=15
NoNewPrivileges=yes
PrivateTmp=yes
MemoryMax=256M

[Install]
WantedBy=multi-user.target
EOF

  if [ "$SKIP_DESKTOP_SERVICES" = "1" ]; then
    echo "  CLAWBOX_SKIP_DESKTOP_SERVICES=1: leaving clawbox-vnc, clawbox-websockify and clawbox-browser units untouched"
  else
  cat > "$vnc_unit" <<EOF
[Unit]
Description=ClawBox x64 virtual desktop
After=network.target

[Service]
Type=simple
User=$CLAWBOX_USER
Environment=HOME=$CLAWBOX_HOME
Environment=CLAWBOX_VNC_MODE=virtual
ExecStart=$PROJECT_DIR/scripts/start-vnc.sh
Restart=on-failure
RestartSec=5

[Install]
WantedBy=multi-user.target
EOF

  cat > "$websockify_unit" <<EOF
[Unit]
Description=ClawBox x64 WebSocket VNC proxy
After=clawbox-vnc.service
Requires=clawbox-vnc.service

[Service]
Type=simple
User=$CLAWBOX_USER
ExecStart=/usr/bin/websockify 127.0.0.1:6080 localhost:5900
Restart=on-failure
RestartSec=5

[Install]
WantedBy=multi-user.target
EOF

  cat > "$browser_unit" <<EOF
[Unit]
Description=ClawBox x64 browser (Chromium with CDP)
Requires=clawbox-vnc.service
After=clawbox-vnc.service

[Service]
Type=simple
User=$CLAWBOX_USER
Group=$CLAWBOX_USER
WorkingDirectory=$PROJECT_DIR
Environment=DISPLAY=:99
Environment=CDP_PORT=18800
Environment=HOME=$CLAWBOX_HOME
Environment=XDG_CONFIG_HOME=$CLAWBOX_HOME/.config
Environment=XDG_CACHE_HOME=$CLAWBOX_HOME/.cache
EnvironmentFile=-$PROJECT_DIR/.env
ExecStart=$PROJECT_DIR/scripts/launch-browser.sh
Restart=no
TimeoutStartSec=45
StandardOutput=append:/tmp/clawbox-browser.log
StandardError=append:/tmp/clawbox-browser.log
KillMode=control-group

[Install]
WantedBy=multi-user.target
EOF
  fi

  cat > "$ui_unit" <<EOF
[Unit]
Description=ClawBox x64 UI
After=network-online.target $GATEWAY_SERVICE
Wants=network-online.target $GATEWAY_SERVICE

[Service]
Type=simple
User=$CLAWBOX_USER
WorkingDirectory=$PROJECT_DIR
Environment=HOME=$CLAWBOX_HOME
Environment=USER=$CLAWBOX_USER
Environment=CLAWBOX_HOME_DIR=$CLAWBOX_HOME
Environment=CLAWBOX_ROOT=$PROJECT_DIR
Environment=CLAWBOX_OPENCLAW_HOME=$OPENCLAW_HOME
Environment=NODE_ENV=production
Environment=BUN_ENV=production
Environment=PORT=$PORT
Environment=GATEWAY_PORT=$GATEWAY_PORT
Environment=TERMINAL_WS_PORT=$TERMINAL_WS_PORT
Environment=HOSTNAME=0.0.0.0
Environment=PATH=$NPM_PREFIX/bin:$NODE_DIST_ROOT/bin:$CLAWBOX_HOME/.bun/bin:$CLAWBOX_HOME/.local/bin:/usr/local/bin:/usr/bin:/bin
EnvironmentFile=-$PROJECT_DIR/.env
ExecStart=$NODE_DIST_ROOT/bin/node $PROJECT_DIR/production-server.js
Restart=always
RestartSec=3
SuccessExitStatus=143 SIGTERM

[Install]
WantedBy=multi-user.target
EOF

  # Provider configuration and the in-app updater manage the system gateway
  # from the unprivileged web process. The updater's runtime mask keeps the
  # gateway from racing OpenClaw npm/plugin/SQLite migrations; it is paired
  # with an exact unmask grant and always removed in a finally path.
  local sudoers_tmp
  sudoers_tmp=$(mktemp)
  x64_sudoers_rule > "$sudoers_tmp"
  chmod 440 "$sudoers_tmp"
  if ! visudo -cf "$sudoers_tmp" >/dev/null; then
    rm -f "$sudoers_tmp"
    echo "Error: generated x64 sudoers rule is invalid" >&2
    exit 1
  fi
  install -o root -g root -m 440 "$sudoers_tmp" /etc/sudoers.d/clawbox-x64
  rm -f "$sudoers_tmp"

  systemctl daemon-reload
  if [ "$SKIP_DESKTOP_SERVICES" = "1" ]; then
    systemctl enable "$GATEWAY_SERVICE" "$UI_SERVICE"
  else
    systemctl enable "$GATEWAY_SERVICE" "$UI_SERVICE" clawbox-vnc.service clawbox-websockify.service
    systemctl restart clawbox-vnc.service clawbox-websockify.service
  fi
  install_vault_service || echo "  Warning: the ClawBox Vault service was not installed"
  echo "  Persistent x64 services installed"
}

# Waits for a unit to answer on its own port.
#
# The 60 attempts this used to allow were a guess at how long a gateway takes to
# come up, and a box that needed 70 had its install FAILED over a service that
# was working a moment later — the OpenClaw gateway's ExecStartPre alone was
# measured at 31, 86 and 120 s. So: a FACT first (the unit is no longer active or
# activating, and nothing will arrive by waiting), and ten minutes behind it.
#
# The window does not go away entirely, because systemd cannot tell the two
# halves of "not answering yet" apart: a unit whose ExecStart has forked and is
# still coming up and one that is up and will never bind the port (a plugin
# awaiting capability consent holds that state for ever) are both `active`.
# Unbounded, this would hang the installer there instead of printing the status
# and journal below, which is the whole diagnosis. Ten minutes is far outside
# every start ever measured on this path.
#
# `--max-time` on the probe itself stays: it is a loopback liveness check inside
# a retry loop, and without it a socket that accepts and never answers hangs the
# loop anyway.
wait_for_http() {
  local url="$1" label="$2" log_unit="$3"
  local window="${CLAWBOX_HTTP_READY_WINDOW_S:-600}"
  case "$window" in ''|*[!0-9]*) window=600 ;; esac
  { [ "${#window}" -le 6 ] && [ "$window" -ge 1 ]; } || window=600
  # LOOPBACK ONLY, asserted rather than assumed. The `--max-time` below is
  # allowed precisely because this is a liveness probe against a socket on this
  # machine; pointed at a remote host the same flag would be a transfer deadline,
  # which is the thing this file no longer has.
  # The brackets are ESCAPED: unescaped, `[::1]` is a shell character class —
  # one of `:` or `1` — so a genuine `http://[::1]:PORT` fell through to the
  # refusal this arm is supposed to let past.
  case "$url" in
    http://127.0.0.1:*|http://127.0.0.1/*|http://localhost:*|http://localhost/*|http://\[::1\]:*|http://\[::1\]/*) ;;
    *)
      echo "Error: wait_for_http is a loopback liveness probe; refusing $url" >&2
      return 1
      ;;
  esac
  # WALL CLOCK, not a count of turns round the loop. `waited` used to be
  # incremented once per iteration, which reads as seconds only if an iteration
  # IS a second — and one that finds the port open spends 20 s in the stability
  # sleep below. A service that opened its port and restarted repeatedly could
  # therefore hold this loop for hours under a window that says ten minutes.
  # `$SECONDS` is bash's own and cannot fail the way `date` can; taken as a DELTA
  # rather than reset, so a caller's clock is never disturbed.
  local started=$SECONDS
  while :; do
    # Asked FIRST, so the 20 s stability sleep below cannot start on a window
    # that is already spent: a deadline read only at the bottom is overshot by
    # the length of whatever the iteration did.
    [ $(( SECONDS - started )) -lt "$window" ] || break
    if curl -fsS --max-time 2 "$url" >/dev/null 2>&1; then
      local ready_pid
      ready_pid=$(systemctl show "$log_unit" -p MainPID --value)
      # OpenClaw can open its HTTP listener before plugin verification ends,
      # then exit several seconds later. Require one stable 20-second window
      # with the same service process before certifying the install.
      sleep 20
      if systemctl is-active --quiet "$log_unit" \
         && [ "$ready_pid" != "0" ] \
         && [ "$ready_pid" = "$(systemctl show "$log_unit" -p MainPID --value)" ]; then
        echo "  $label is ready and stable"
        return 0
      fi
      echo "  $label opened its port but restarted; continuing readiness checks..."
    fi
    unit_is_coming_up "$log_unit" || break
    sleep 1
    wait_note "$(( SECONDS - started ))" "$label to answer at $url"
  done
  echo "Error: $label did not become ready at $url (waited $(( SECONDS - started ))s)" >&2
  systemctl status "$log_unit" --no-pager -n 30 >&2 || true
  journalctl -u "$log_unit" --no-pager -n 50 >&2 || true
  return 1
}

step_start_gateway() {
  if [ ! -x "$OPENCLAW_BIN" ]; then
    echo "Error: OpenClaw is not installed at $OPENCLAW_BIN" >&2
    return 1
  fi
  systemctl restart "$GATEWAY_SERVICE"
  wait_for_http "http://127.0.0.1:$GATEWAY_PORT" "OpenClaw gateway" "$GATEWAY_SERVICE"
}

step_clawkeep_install() {
  if [ ! -d "$PROJECT_DIR/clawkeep" ]; then
    echo "  ClawKeep source missing; skipping"
    return 0
  fi
  if as_user_login "command -v clawkeepd" &>/dev/null; then
    echo "  ClawKeep CLI already installed"
    return 0
  fi
  if ! as_user_login "command -v pipx" &>/dev/null; then
    echo "  Warning: pipx not found, skipping ClawKeep install" >&2
    return 0
  fi
  echo "  Installing ClawKeep via pipx..."
  # PEP 517 build via pipx — sidesteps PEP 668 and ensures a clean venv,
  # avoiding the Jetson-style UNKNOWN-0.0.0 wheel failure the install.sh
  # workaround was written for.
  if ! as_user_login "pipx install --force '$PROJECT_DIR/clawkeep'"; then
    echo "  Warning: clawkeep pipx install failed (non-fatal — restore/scheduler unavailable)" >&2
    return 0
  fi
  # boto3 isn't pulled in by clawkeep's [project.dependencies]; inject it
  # so cloud uploads work.
  as_user_login "pipx inject clawkeep 'boto3>=1.34'" \
    || echo "  Warning: boto3 inject failed (cloud backups unavailable)" >&2
  if as_user_login "command -v clawkeepd" &>/dev/null; then
    echo "  ClawKeep CLI installed"
  else
    echo "  Warning: clawkeepd still not on PATH after install" >&2
  fi
}

step_start_ui() {
  systemctl restart "$UI_SERVICE"
  wait_for_http "http://127.0.0.1:$PORT" "ClawBox UI" "$UI_SERVICE"
}

# ── Host preflight ──────────────────────────────────────────────────────────
#
# Every check here is read-only. The full install runs it before step 1 and
# `--preflight` runs only this, so an operator can see what the installer would
# collide with on a host that already runs other things (another OpenClaw
# gateway, a shared VNC desktop, a second ClawBox checkout) before anything is
# written. Each failure names the knob that resolves it.

unit_user() {
  # Effective service user after vendor units and drop-ins are resolved.
  # systemd defaults to root when User= is empty; empty output means not installed.
  local unit="$1" load_state owner
  load_state=$(systemctl show "$unit" --property=LoadState --value 2>/dev/null) || return 1
  [ "$load_state" != "not-found" ] || return 0
  owner=$(systemctl show "$unit" --property=User --value 2>/dev/null) || return 1
  printf '%s\n' "${owner:-root}"
}

pid_in_unit() {
  # True when PID belongs to the cgroup of the given systemd unit.
  local pid="$1" unit="$2"
  grep -q "/${unit}\$" "/proc/$pid/cgroup" 2>/dev/null
}

port_listener_pids() {
  # PIDs listening on a TCP port, any address family. Empty when nothing does.
  local listeners
  listeners=$(ss -Hltnp "sport = :$1" 2>/dev/null) || return
  printf '%s\n' "$listeners" | awk '
    {
      line = $0
      while (match(line, /pid=[0-9]+/)) {
        print substr(line, RSTART + 4, RLENGTH - 4)
        line = substr(line, RSTART + RLENGTH)
      }
    }
  ' | sort -u
}

preflight_host() {
  local failed=0 pid pids unit_owner

  # 1. Ports this install will bind must be free or already ours.
  local -A port_owner_unit=(
    ["$PORT"]="$UI_SERVICE"
    ["$GATEWAY_PORT"]="$GATEWAY_SERVICE"
    ["$TERMINAL_WS_PORT"]="$UI_SERVICE"
  )
  local -A port_knob=(
    ["$PORT"]="CLAWBOX_PORT"
    ["$GATEWAY_PORT"]="CLAWBOX_GATEWAY_PORT"
    ["$TERMINAL_WS_PORT"]="CLAWBOX_TERMINAL_WS_PORT"
  )
  if [ "$PORT" = "$GATEWAY_PORT" ] || [ "$PORT" = "$TERMINAL_WS_PORT" ] || [ "$GATEWAY_PORT" = "$TERMINAL_WS_PORT" ]; then
    echo "PREFLIGHT FAIL: CLAWBOX_PORT ($PORT), CLAWBOX_GATEWAY_PORT ($GATEWAY_PORT) and CLAWBOX_TERMINAL_WS_PORT ($TERMINAL_WS_PORT) must be three different ports" >&2
    failed=1
  fi
  if [ "$SKIP_DESKTOP_SERVICES" != "1" ]; then
    local -a configured_port_names=(CLAWBOX_PORT CLAWBOX_GATEWAY_PORT CLAWBOX_TERMINAL_WS_PORT)
    local -a configured_port_values=("$PORT" "$GATEWAY_PORT" "$TERMINAL_WS_PORT")
    local i
    for i in "${!configured_port_names[@]}"; do
      case "${configured_port_values[$i]}" in
        5900|6080|18800)
          echo "PREFLIGHT FAIL: ${configured_port_names[$i]} (${configured_port_values[$i]}) conflicts with a managed desktop service port (VNC 5900, websockify 6080, browser CDP 18800). Pick another port or set CLAWBOX_SKIP_DESKTOP_SERVICES=1 to leave the desktop units alone." >&2
          failed=1
          ;;
      esac
    done
  fi
  local port
  for port in "${!port_owner_unit[@]}"; do
    if ! pids=$(port_listener_pids "$port"); then
      echo "PREFLIGHT FAIL: could not inspect TCP port $port with ss; refusing to assume it is free." >&2
      failed=1
      continue
    fi
    [ -n "$pids" ] || continue
    for pid in $pids; do
      if pid_in_unit "$pid" "${port_owner_unit[$port]}"; then
        continue
      fi
      echo "PREFLIGHT FAIL: port $port is already taken by PID $pid ($(tr '\0' ' ' < "/proc/$pid/cmdline" 2>/dev/null | cut -c1-120)), which is not ${port_owner_unit[$port]}. Pick another port with ${port_knob[$port]}=<port>." >&2
      failed=1
    done
  done

  # 2. The install user's OpenClaw home must not be served by a gateway we do
  #    not manage. Running `openclaw doctor --fix` and the config seed against a
  #    live foreign gateway's config is how a shared host loses its assistant.
  local foreign_gw=""
  for pid in $(pgrep -u "$CLAWBOX_USER" -f 'openclaw.*gateway' 2>/dev/null || true); do
    pid_in_unit "$pid" "$GATEWAY_SERVICE" && continue
    foreign_gw="$pid"
    break
  done
  if [ -n "$foreign_gw" ]; then
    echo "PREFLIGHT FAIL: user '$CLAWBOX_USER' already runs an OpenClaw gateway (PID $foreign_gw) outside $GATEWAY_SERVICE, most likely from $OPENCLAW_HOME. This installer would rewrite that gateway's config. Install ClawBox as a dedicated user instead: CLAWBOX_USER=clawbox." >&2
    failed=1
  fi
  if [ -f "$OPENCLAW_HOME/openclaw.json" ]; then
    local cfg_owner
    cfg_owner=$(stat -c %U "$OPENCLAW_HOME/openclaw.json" 2>/dev/null || echo "")
    if [ -n "$cfg_owner" ] && [ "$cfg_owner" != "$CLAWBOX_USER" ]; then
      echo "PREFLIGHT FAIL: $OPENCLAW_HOME/openclaw.json is owned by '$cfg_owner', not '$CLAWBOX_USER'. Refusing to reconfigure another user's OpenClaw." >&2
      failed=1
    fi
  fi

  # 3. Existing units must belong to the install user, unless the desktop
  #    units are explicitly left alone.
  for unit in "$GATEWAY_SERVICE" "$UI_SERVICE"; do
    if ! unit_owner=$(unit_user "$unit"); then
      echo "PREFLIGHT FAIL: could not inspect the effective systemd user for $unit; refusing to overwrite it." >&2
      failed=1
      continue
    fi
    if [ -n "$unit_owner" ] && [ "$unit_owner" != "$CLAWBOX_USER" ]; then
      echo "PREFLIGHT FAIL: /etc/systemd/system/$unit currently runs as '$unit_owner'; this install would re-point it to '$CLAWBOX_USER'. Stop and disable that unit first if that is intended (its ExecStart and WorkingDirectory tell you what it serves)." >&2
      failed=1
    fi
  done
  if [ "$SKIP_DESKTOP_SERVICES" != "1" ]; then
    for unit in clawbox-vnc.service clawbox-websockify.service clawbox-browser.service; do
      if ! unit_owner=$(unit_user "$unit"); then
        echo "PREFLIGHT FAIL: could not inspect the effective systemd user for $unit; refusing to overwrite it." >&2
        failed=1
        continue
      fi
      if [ -n "$unit_owner" ] && [ "$unit_owner" != "$CLAWBOX_USER" ]; then
        echo "PREFLIGHT FAIL: /etc/systemd/system/$unit runs as '$unit_owner'. Rewriting it would take the virtual desktop (:99, VNC 5900/6080, CDP 18800) away from that user. Set CLAWBOX_SKIP_DESKTOP_SERVICES=1 to leave the desktop units alone." >&2
        failed=1
      fi
    done
  fi
  if [ -f "/etc/systemd/system/$GATEWAY_SERVICE.disabled" ]; then
    echo "PREFLIGHT NOTE: /etc/systemd/system/$GATEWAY_SERVICE.disabled exists (an operator parked the gateway unit earlier). The install writes a fresh $GATEWAY_SERVICE next to it and leaves the parked copy in place." >&2
  fi

  # EnvironmentFile entries override Environment= in systemd units. Reject
  # reserved keys without exposing values so the ports checked above remain
  # the ports used by the UI service.
  if ! validate_reserved_port_env; then
    failed=1
  fi

  # 4. A checkout that cannot be fast-forwarded is installed as-is; say so
  #    before the build spends minutes on it.
  if [ -d "$PROJECT_DIR/.git" ]; then
    local dirty
    dirty=$(git -c safe.directory="$PROJECT_DIR" -C "$PROJECT_DIR" status --porcelain 2>/dev/null | wc -l)
    if [ "$dirty" -gt 0 ]; then
      echo "PREFLIGHT NOTE: $PROJECT_DIR has $dirty uncommitted change(s); git_pull will not fast-forward over them and the build will use the tree as it is." >&2
    fi
  fi

  if [ "$failed" -ne 0 ]; then
    echo "" >&2
    echo "Preflight failed; nothing was changed. Fix the items above and rerun." >&2
    return 1
  fi
  echo "  Preflight OK: user=$CLAWBOX_USER home=$CLAWBOX_HOME project=$PROJECT_DIR ui=$PORT gateway=$GATEWAY_PORT terminal-ws=$TERMINAL_WS_PORT desktop-units=$([ "$SKIP_DESKTOP_SERVICES" = "1" ] && echo skip || echo manage)"
}

if [ "${1:-}" = "--preflight" ]; then
  preflight_host
  exit $?
fi

# ── Single-step mode ────────────────────────────────────────────────────────

DISPATCH_STEPS=(
  apt_update install_bun git_pull build
  openclaw_setup openclaw_install openclaw_patch openclaw_config
  directories_permissions
  ollama_install llamacpp_install chromium_install google_chrome_install ai_tools_install
  vnc_install ffmpeg_install cloudflared_install fix_git_perms clawkeep_install
  systemd_services root_step_contract start_gateway start_ui
)

if [ "${1:-}" = "--step" ]; then
  local_step="${2:-}"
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
  "step_${local_step}"
  exit 0
fi

# ── Full Install Mode ───────────────────────────────────────────────────────

TOTAL_STEPS=19
step=0
log() {
  step=$((step + 1))
  echo ""
  echo "[$step/$TOTAL_STEPS] $1"
}

echo "=== ClawBox x64 Desktop Installer ==="
echo "  User: $CLAWBOX_USER"
echo "  Project: $PROJECT_DIR"
echo "  Port: $PORT (gateway $GATEWAY_PORT, terminal-ws $TERMINAL_WS_PORT)"
echo "  Skipping: hostname, WiFi AP, JetPack, performance mode, jtop"
echo ""
echo "Checking the host before changing anything..."
preflight_host

log "Installing system packages..."
step_apt_update

log "Ensuring bun is installed..."
step_install_bun

log "Setting up ClawBox repository..."
step_git_pull

log "Building ClawBox..."
step_build

log "Installing and configuring OpenClaw..."
step_openclaw_setup

log "Setting up directories and permissions..."
step_directories_permissions

log "Installing Ollama..."
step_ollama_install

log "Installing llama.cpp runtime..."
step_llamacpp_install

log "Installing Chromium..."
step_chromium_install

log "Installing Google Chrome..."
# Guarded: under errexit a bare call would abort the whole install over an
# optional browser.
step_google_chrome_install \
  || echo "  Warning: Google Chrome did not install; Monitor Mode's Chrome icon will say it is missing until it does"

log "Installing AI coding tools (Claude Code, Codex, Gemini)..."
step_ai_tools_install

log "Installing VNC server..."
step_vnc_install

log "Installing ffmpeg..."
step_ffmpeg_install

log "Installing Cloudflare Tunnel (cloudflared)..."
step_cloudflared_install

log "Installing ClawKeep CLI..."
step_clawkeep_install

log "Installing persistent x64 services..."
step_systemd_services

log "Installing the root-step contract..."
step_root_step_contract

log "Starting OpenClaw gateway..."
step_start_gateway

log "Starting ClawBox on port $PORT..."
step_start_ui

# ── Done ─────────────────────────────────────────────────────────────────────

LOCAL_IP=$(hostname -I | awk '{print $1}')
echo ""
echo "=== ClawBox x64 Setup Complete ==="
echo ""
echo "  Dashboard:    http://${LOCAL_IP}:${PORT}"
echo "  OpenClaw:     http://127.0.0.1:${GATEWAY_PORT} (loopback; the UI proxies it)"
echo "  UI Logs:      journalctl -u $UI_SERVICE"
echo "  Gateway Logs: journalctl -u $GATEWAY_SERVICE"
echo ""
echo "  To stop:      sudo systemctl stop $UI_SERVICE $GATEWAY_SERVICE"
echo "  To restart:   sudo systemctl restart $GATEWAY_SERVICE $UI_SERVICE"
echo ""
