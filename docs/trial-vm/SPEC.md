# Trial ClawBox on a cloud VM: box ⇄ portal contract (epic TASK-3116)

Goal: a visitor goes from the first homepage request to their own ClawBox OS
desktop, logged in, in under 30 seconds. A VM install takes 20+ minutes, so the
box must already exist: the portal keeps a warm POOL of ready trial VMs and a
trial CLAIMS one. Everything slow happens at pool time, never at claim time.

Budget (system time, user typing excluded where possible):

| Step | Budget |
|---|---|
| Homepage → trial page interactive | < 2 s |
| Trial form submit (account + card saved) → claim assigned | < 3 s |
| Claim delivered to box (long-poll) → box applied + ack | < 3 s |
| Browser redirect → login link → desktop rendered | < 5 s |

> Section 0 was decided by the owner AFTER the team goals were written: where a goal says "SetupIntent" or "nothing charged", section 0 wins (7-day trial subscription that converts on day 8).

## 0. Owner decisions (Yanko 05.12, binding)

- **Day 8 = paid cloud plan.** The trial is a Stripe subscription on a cloud
  ClawBox price (`TRIAL_CLOUD_PRICE_ID`, env; dev = a Stripe TEST price) with
  `trial_period_days=7`: card saved at start, first charge on day 8 unless the
  user cancels. The trial page states it plainly next to the button ("7 days
  free, then <price from Stripe>/month, cancel any time in the portal"); the
  amount is read from the Stripe price, never hard-coded. Portal: cancel
  button. Cancel, failed payment or subscription end → offer ClawKeep backup,
  stop the VM, delete it after a grace period. While paid, the VM stays the
  user's box (it leaves the trial pool for good). Ordering the hardware box
  stays the main call to action inside the trial.
- **ClawBox AI on a trial = Pro tier with a usage cap** (`TRIAL_AI_TIER`,
  `TRIAL_AI_CAP`, env), granted for the trial period. Cap = EUR 5 of usage per
  trial (Yanko 05.12); at the cap AI pauses with an upgrade/order prompt.
- **Cloud plan price = EUR 29/month** (Yanko 05.12), set on the Stripe price
  (dev: a TEST price of EUR 29/month); the code still reads it from Stripe.
- **Named `.clawbox.tech` links on dev too.** When the portal has box-tunnel
  config (the existing `getBoxTunnelConfig()` env), a pool VM gets its named
  tunnel AT POOL TIME: the ready-ping answer carries `boxTunnel
  {hostname, token}` exactly like the device heartbeat does, the box switches
  to it before it reports `ready` with that hostname, and the claim redirect
  uses `https://<handle>.clawbox.tech`. The hostname never changes after a
  claim. Without that config (or on any provisioning error) the quick tunnel
  is used, as before. Dev and prod share the clawbox.tech zone: on dev
  (`IS_DEV_ENV`) every handle the portal allocates MUST start with `dev-`
  (still one label), so a dev box can never take or overwrite a prod name.

## 1. Pool VM (box side, clawbox repo)

A pool VM is booted from a pre-built snapshot ("trial base image") of a box that
ran the normal installer on Ubuntu 22.04 ARM64 (cloud mode, no GPU, no WiFi AP),
edition locked to OpenClaw and first setup already completed with a random,
discarded owner password. ClawBox AI is NOT configured in the image.

Cloud-init writes `/etc/clawbox/trial.env` (root-owned, 0600):

```
CLAWBOX_TRIAL_PORTAL=https://dev.clawbox.com
CLAWBOX_TRIAL_VM_ID=<opaque id from the portal>
CLAWBOX_TRIAL_SECRET=<32+ random bytes, base64url>
```

No `trial.env` → every trial feature is inert (physical boxes are unchanged).

First boot of a clone MUST regenerate every per-machine secret the snapshot
carried (machine-id, SSH host keys, the box's device id, session/JWT/gateway
secrets, any token in data/). Two trial VMs must never share one.

Pool agent (systemd service, starts after the setup service is healthy):
1. Start the box's own tunnel service (`clawbox-tunnel.service`, the path
   `/setup-api/portal/start` uses) and wait for its URL.
2. `POST {portal}/api/portal/trial-pool/ready` with
   `{vmId, tunnelUrl, version, sha}`. Repeat every 60 s as a health ping
   (`state: "ready" | "claimed"`), also after claim.
3. Long-poll `GET {portal}/api/portal/trial-pool/claim?vmId=…` (server holds
   up to 25 s; 204 = nothing yet, loop). 200 returns the claim payload below.
4. Apply the claim (section 2), then `POST {portal}/api/portal/trial-pool/claim-ack`
   with `{vmId, claimId, ok, error?, timings: {receivedMs, appliedMs}}`.

All three calls: `Authorization: Bearer <CLAWBOX_TRIAL_SECRET>`, JSON, HTTPS.

Claim payload:

```json
{
  "claimId": "clm_…",
  "owner": { "email": "…", "name": "…", "locale": "en" },
  "clawaiToken": "claw_…",
  "clawaiTier": "trial tier id",
  "loginToken": "<32+ random bytes, base64url>",
  "loginTokenExpiresAt": "ISO-8601",
  "journeyId": "…"
}
```

## 2. Claim apply on the box (< 3 s, before the ack)

- Record the owner (name, email, locale) where the box keeps it.
- Store `sha256(loginToken)` + expiry + journeyId. Never the token itself.
- Hand `clawaiToken` to the same code path the ClawBox AI device-code poll
  uses, but the gateway restart/warm-up runs in the BACKGROUND: the ack and the
  desktop never wait for it (chat may show "connecting" for a few seconds).
- Do not reboot, do not restart the web server.

## 3. Single-use login link (box)

`GET {tunnelUrl}/trial-login?t=<loginToken>` (public route, only when
`trial.env` exists):
- sha256 match, unused, not expired → mark used, mint the normal OWNER session
  cookie, 302 to `/` (the desktop). Report `desktopAt` to
  `POST {portal}/api/portal/trial-pool/journey` `{vmId, journeyId, event:"desktop"}`
  from the desktop's first render (best effort).
- Anything else → 302 to `/login` with no detail. Constant-time compare.
- The owner sets a real password later from Settings (prompt in the desktop).

## 4. Portal side (clawbox-website)

- Hetzner Cloud API (env `HCLOUD_TOKEN`, `TRIAL_HCLOUD_IMAGE` = snapshot id,
  `TRIAL_SERVER_TYPE=cax21`, `TRIAL_LOCATIONS=fsn1,nbg1,hel1`,
  `TRIAL_FIREWALL_ID` (no inbound at all; the box is reached only through its
  tunnel), `TRIAL_POOL_SIZE=2`, `TRIAL_MAX_VMS=10`, `TRIAL_SSH_KEY` name).
  Server labels `clawbox-trial=1`, `env=dev`, `vm=<vmId>`.
- Redis pool records: vmId, hetznerId, secret hash, state
  (`creating|booting|ready|claiming|claimed|expiring|expired|error`), tunnelUrl,
  version, lastPingAt, owner userId, claimId, trial start/end, timings.
- Claim = atomic pick of one `ready` VM with a recent ping; then refill in the
  background (`after()`/`waitUntil`); dev has NO crons, so refill also runs on
  every claim, every ready ping and from the admin button.
- Expiry after 7 days: notify, offer ClawKeep backup to the account, stop, then
  delete. Hard caps: `TRIAL_MAX_VMS`, one active trial per account, per card
  fingerprint and per IP per day.
- Trial page: one screen, email + Stripe Payment Element (Link / wallets for
  one tap) starting the 7-day trial subscription of section 0 (nothing charged today); account created
  from that email (password set later); then claim, wait on the ack (SSE or
  short poll), redirect to `{tunnelUrl}/trial-login?t=…`.
- Event `trial_started` exactly once per trial, server-side, when the card is
  saved and a VM is claimed; feeds the existing analytics plumbing.
- Journey timings: first homepage hit (journey id cookie) → CTA click → form
  submit → card saved → claim assigned → box ack → desktop. Stored per trial,
  shown in admin.
- Admin "Cloud VMs" tab: every VM from Redis AND from Hetzner (label
  `clawbox-trial=1`, plus unlabelled servers flagged), with controls.
