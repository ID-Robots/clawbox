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

It writes `cloud-vm.env` (`NETWORK_INTERFACE=wlan0`, a name no VM device has), clones the branch as `clawbox` and runs `install.sh` with `CLAWBOX_EDITION=openclaw`, sets a random password nobody keeps (`chpasswd`), marks first setup complete in `data/config.json` (`setup_complete`, `password_configured`; the web server stopped while it is edited) with every ClawBox AI key removed, installs the trial units (the first-boot step, the pool agent and its path unit) from the root-owned mirror into `/usr/local/libexec/clawbox/trial/` and `/etc/systemd/system/`, records `/etc/clawbox/trial-image` (branch, commit, time), then cleans the VM for its snapshot: stops every `clawbox-*` unit, removes the per-machine secrets (`clone-firstboot.sh --wipe`), the SSH host keys, root's and clawbox's `authorized_keys` (`--keep-ssh-keys` keeps them), cloud-init's state, the machine id (left empty, so systemd makes a new one on the clone's first boot), the journal and apt caches, and powers off (`--no-poweroff` does not). Snapshot the powered-off VM; do not start it again first.

## A clone's first boot (`clawbox-trial-firstboot.service`)

`scripts/trial/clone-firstboot.sh`, root, at every boot of a trial image (`ConditionPathExists=/etc/clawbox/trial-image`), ordered before ssh and every ClawBox unit. It acts only when the machine is not the one recorded in `/var/lib/clawbox/trial-clone-identity` (machine id, cloud-init instance id, SSH host key fingerprint): it gives the machine a new machine id when the cloud says it is a new instance but the id is still the recorded one, new SSH host keys when they are missing or still the recorded machine's (cloud-init normally made new ones already), and removes ClawBox's per-machine secrets as the `clawbox` account — `data/.session-secret`, `.mcp-token`, `.local-ai-token`, `internal-token.env`, `.gateway-user-relay-device.json`, `cloudflared/device-id` and the tunnel records, `~/.clawbox-vault`, the OpenClaw CLI's device identity (`~/.openclaw/client/credentials.sqlite`: its private key and device tokens; the CLI reaches the gateway with the gateway token and makes a new identity when it needs one) and `gateway.auth.token` in `~/.openclaw/openclaw.json` and in OpenClaw's own copies of it (`.bak*`, `.last-good`, so no restore brings the image's token back) — which their owners mint again on start (`production-server.js`, `gateway-pre-start.sh`, the vault's store init, the relay; the device id follows the new machine id).

## The pool agent (`scripts/trial/pool-agent.mjs`)

`clawbox-trial-pool.path` (`PathExists=/etc/clawbox/trial.env`) starts `clawbox-trial-pool.service` once the portal has given the VM its `trial.env` — root `0600`, read by the unit's `EnvironmentFile=` — so a clone without one runs nothing. The service runs the root-owned copy (`/usr/bin/node /usr/local/libexec/clawbox/trial/pool-agent.mjs`), root so the bearer never reaches the `clawbox` account (which the Terminal app and the agent run as), sandboxed (`ProtectSystem=strict`, `ProtectHome=read-only`, writes only `/run/clawbox-trial` and `/var/lib/clawbox`), and stays `active (exited)` after a claim.

`trial.env`: `CLAWBOX_TRIAL_SECRET` (the bearer), `CLAWBOX_TRIAL_VM_ID`, `CLAWBOX_TRIAL_PORTAL_URL` (https, default `https://clawbox.com`).

The life of a pool VM (`runAgent`):

1. **Tunnel up** — `data/cloudflared/tunnel.url` (`run-tunnel.sh`'s record; refused when any part of its path is a link (`realpath`), opened `O_NOFOLLOW | O_NONBLOCK`, a regular file of at most 512 bytes, and nothing but a `https://<label>.trycloudflare.com` or `.clawbox.tech` origin is ever used) answers `GET /login` through the tunnel.
2. **Ready** — `POST <portal>/api/trial/pool/ready` `{vmId, tunnelUrl, version}` every 60 s (a moved tunnel URL is sent on the next ping), until a claim arrives.
3. **Claim** — after the first ready the portal hears, `POST <portal>/api/trial/pool/claim` `{vmId, waitSeconds: 25}`, held up to 25 s: `204` is no claim (asked again at once, never more than once a second), `200` is `{claimId, journeyId, loginToken, loginTokenExpiresAt, owner?: {name, email}, clawaiToken?, clawaiTier?}` (bare or as `{claim}`). A claim with a bad or expired field is acked `{ok: false, error: "invalid_claim"}` and the VM stays in the pool.
4. **Apply** — the ready pings stop, and from here the claim is settled even if the unit is being stopped (each call keeps its own timeout; `TimeoutStopSec=180`); the claim (plus `portalUrl`) is written root-owned to `/run/clawbox-trial/claim.json` (`root:clawbox`, dir `0750`, file `0640`), and `POST http://127.0.0.1/setup-api/trial/apply` `{claimId}` applies it (one retry on a network error or 5xx).
5. **Ack** — `/var/lib/clawbox/trial-claimed` is written first (so no restart takes a second claim; a write that fails is logged, never fatal), then `POST <portal>/api/trial/pool/ack` `{vmId, claimId, journeyId, ok, error, appliedMs, tunnelUrl, clawai}` (`clawai` is the apply's `started`/`busy`/`none`/`failed`, or `null`), retried with backoff up to 8 times; then the claim file goes and the marker records the ack. The agent exits at once on every later boot.

Every portal call carries `Authorization: Bearer <secret>`; nothing else does. Errors back off exponentially with jitter (1 s → 60 s; up to 5 min on a 401/403). Logs carry status codes and error names, never a body, the bearer or a token, and ids shortened to eight characters. The paths are the `PORTAL` constant. Tests: `src/tests/unit/trial-pool-agent.test.ts`.

## Applying a claim (`POST /setup-api/trial/apply`, `src/lib/trial.ts`)

The pool agent's hand-over, public (the agent holds no cookie) only on a box with `trial.env` (`TRIAL_PUBLIC_PATHS` in `src/proxy.ts`, one stat for those paths alone); everywhere else it answers as any unknown path did before it. The request carries no authority. On a box without `trial.env` (`isTrialBox`, a stat — the web server cannot read the file) every method answers as before the route existed: GET through the `[...gateway]` catch-all, any other method Next's bare `405`. Then `403 loopback_only` unless `x-clawbox-peer` (written by `scripts/proxy-peer.js`) is this box's loopback and no `CF-Connecting-IP` says the tunnel brought it; then the claim is only what `readTrialClaimFile` trusts — a regular file, not a link, owned by root and writable by nobody else, in a directory owned by root and writable by nobody else (`untrusted_claim`, `invalid_claim`, `no_claim` otherwise; `claim_mismatch` when the body names another claim). `parseTrialClaim` checks every field again and cuts a login link that would live over a day to one.

`applyTrialClaim` (one lock for every copy of the module, `Symbol.for("clawbox.trial.lock")`) writes the `trial` record once — `claimId`, `journeyId`, `claimedAt`, `loginTokenSha256` (never the token), `loginTokenExpiresAt`, `owner {name, email}`, `portalUrl` — and `trial_password_pending: true`. The same claim again answers `already: true` and does nothing; any other claim is `409 already_claimed`. A `clawaiToken` starts ClawBox AI as the device-code poll does after its token arrives: the provider sign-in task (`startProviderSignInTask`, `ask: {trialClaim}`) whose save is the poll's own — Hermes' `applyClawaiToHermes`, else the configure route with `{scope: "primary", provider: "clawai", authMode: "subscription", clawaiTier}` — so the gateway restart and its wait run in that background task, never in the request. No reboot, no web server restart. The answer is `{ok, claimId, already, clawai: "started"|"busy"|"none"|"failed", appliedMs}`. Tests: `src/tests/unit/trial.test.ts`, `src/tests/routes/trial/apply.test.ts`.
