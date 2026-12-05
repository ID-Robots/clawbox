# Trial ClawBox on a cloud VM (TASK-3117, epic TASK-3116)

A prospective owner gets a ClawBox that runs on a cloud VM. The VMs are clones of one base image, kept in a pool by the portal; a claim hands one to its new owner, who lands on the desktop already signed in. Read it when you touch `scripts/trial/`, `/etc/clawbox/cloud-vm.env` handling in `install.sh`, `/trial-login` or the `trial/*` routes.

Everything here is inert on a physical box: the installer's cloud-VM switch needs `/etc/clawbox/cloud-vm.env`, the trial units are installed only by `scripts/trial/build-image.sh`, and the box side of a claim needs `/etc/clawbox/trial.env`.

## Installing on a cloud VM (`install.sh`)

`/etc/clawbox/cloud-vm.env` (`CLAWBOX_CLOUD_VM=1`, root-owned, sourced beside `test-mode.env` at the top of every run, so every dispatched `--step` sees it) marks a plain Ubuntu cloud VM (`is_cloud_vm`). The file is the only switch: an exported `CLAWBOX_CLOUD_VM` is reset to `0` before it is read. The installer then runs with `CLAWBOX_TEST_MODE=1` for itself — the Jetson hardware steps (JetPack, nvpmodel, the CUDA llama.cpp build, the snap Chromium, jtop) are skipped as in the e2e container — with four differences:

- `ensure_cloud_vm_packages` (from `step_apt_update`) installs what a plain Ubuntu server image lacks and a Jetson image carries: `unzip` (bun's installer), small system tools and the Playwright Chromium runtime libraries (`CLOUD_VM_PACKAGES`, the e2e Dockerfile's list); only the missing ones, only names the archive knows.
- The web server never gets `CLAWBOX_TEST_MODE`: it opens every `/setup-api` route without a session (`src/proxy.ts`, `src/lib/route-auth.ts`). A `.env` left with it by an earlier plain test-mode install is set to `0`.
- `step_cloudflared_install` installs cloudflared, and `step_start_services` enables and starts `clawbox-tunnel.service`: the quick tunnel is the VM's only way in (no WiFi, no LAN). `/setup-api/tunnel/enable` hands over to a running unit, so the spawned cloudflared is never used.
- `clawbox-ap.service` and `clawbox-performance.service` are disabled: no radio, no nvpmodel, and the AP must never act on the VM's only network interface.

## The base image (`scripts/trial/build-image.sh`)

On a fresh Ubuntu 22.04 VM (ARM64 is the target; never on a Jetson, never on a VM that has `trial.env`):

```bash
curl -fsSLO https://raw.githubusercontent.com/ID-Robots/clawbox/<branch>/scripts/trial/build-image.sh
sudo bash build-image.sh --branch <branch>
```

It writes `cloud-vm.env` (`NETWORK_INTERFACE=wlan0`, a name no VM device has), clones the branch as `clawbox` and runs `install.sh` with `CLAWBOX_EDITION=openclaw`, sets a random password nobody keeps (`chpasswd`), marks first setup complete in `data/config.json` (`setup_complete`, `password_configured`; the web server stopped while it is edited) with every ClawBox AI key removed, installs the trial units from the root-owned mirror into `/usr/local/libexec/clawbox/trial/` and `/etc/systemd/system/`, records `/etc/clawbox/trial-image` (branch, commit, time), then cleans the VM for its snapshot: stops every `clawbox-*` unit, removes the per-machine secrets (`clone-firstboot.sh --wipe`), the SSH host keys, root's and clawbox's `authorized_keys` (`--keep-ssh-keys` keeps them), cloud-init's state, the machine id (left empty, so systemd makes a new one on the clone's first boot), the journal and apt caches, and powers off (`--no-poweroff` does not). Snapshot the powered-off VM; do not start it again first.

## A clone's first boot (`clawbox-trial-firstboot.service`)

`scripts/trial/clone-firstboot.sh`, root, at every boot of a trial image (`ConditionPathExists=/etc/clawbox/trial-image`), ordered before ssh and every ClawBox unit. It acts only when the machine is not the one recorded in `/var/lib/clawbox/trial-clone-identity` (machine id, cloud-init instance id, SSH host key fingerprint): it gives the machine a new machine id when the cloud says it is a new instance but the id is still the recorded one, new SSH host keys when they are missing or still the recorded machine's (cloud-init normally made new ones already), and removes ClawBox's per-machine secrets as the `clawbox` account — `data/.session-secret`, `.mcp-token`, `.local-ai-token`, `internal-token.env`, `.gateway-user-relay-device.json`, `cloudflared/device-id` and the tunnel records, `~/.clawbox-vault`, the OpenClaw CLI's device identity (`~/.openclaw/client/credentials.sqlite`: its private key and device tokens; the CLI reaches the gateway with the gateway token and makes a new identity when it needs one) and `gateway.auth.token` in `~/.openclaw/openclaw.json` and in OpenClaw's own copies of it (`.bak*`, `.last-good`, so no restore brings the image's token back) — which their owners mint again on start (`production-server.js`, `gateway-pre-start.sh`, the vault's store init, the relay; the device id follows the new machine id).
