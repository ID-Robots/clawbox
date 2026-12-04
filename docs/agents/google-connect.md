# Connect Google (Calendar + Drive)

The owner's Google Calendar and Drive for the agent through ClawBox's own Google client, and the clawbox.com relay contract. Read it when you touch `src/lib/google-connect.ts`, the `google/connect/*` routes, `GoogleConnectPanel.tsx`, `googleConnectOAuth` in `src/lib/oauth-config.ts`, `connectGogSkill`/`disconnectGogSkill` in `src/lib/openclaw-config.ts`, or the google-workspace block of `scripts/register-mcp.sh`.

"Connect Google" (TASK-1731) gives the agent the owner's Google Calendar and the Drive files it creates or the owner opens with it, through ClawBox's own Google OAuth client, so the owner never creates a Google Cloud project. The owner's own client stays an option (gog's `default` client, or Hermes' own google-workspace setup) and is never touched.

- **Scopes, and nothing else:** `https://www.googleapis.com/auth/calendar.readonly`, `https://www.googleapis.com/auth/calendar.events`, `https://www.googleapis.com/auth/drive.file`. No Gmail scope anywhere (`GOOGLE_CONNECT_SCOPES`).
- **Tokens stay on the box.** The code is exchanged by the box, straight with Google; the relay only ever sees the authorization code, which is useless without the PKCE verifier the box keeps.
- **Configuration, never the repo:** `CLAWBOX_GOOGLE_CLIENT_ID` and `CLAWBOX_GOOGLE_CLIENT_SECRET` in the box's `.env` (the file `clawbox-setup.service` loads, where install.sh and the portal put provisioned values). Without both the card is hidden and `start` answers 404 `not_configured`. `CLAWBOX_GOOGLE_REDIRECT_URI` overrides the relay (https only); `CLAWBOX_GOOGLE_API_ORIGIN` points the token, revoke and API hosts at a stand-in, for on-device tests only, and only on loopback (anything else is ignored: the client secret goes nowhere but Google).

## The flow

1. **Settings → Channels → "Google Calendar & Drive" → Connect Google.** The card opens a tab inside the click and `POST /setup-api/google/connect/start` (owner, same-origin) answers Google's consent URL. The box stores `data/google-connect-state.json` (0600): the PKCE verifier (S256), the state, the client id, the redirect URI, the time. A new start replaces an older one. On OpenClaw the `gog` binary is fetched meanwhile when missing.
2. **Google → relay → box.** Google redirects to the relay with `code` (or `error`) and `state`; the relay redirects the browser to `<origin>/setup-api/google/connect/callback` with Google's query unchanged.
3. **`GET /setup-api/google/connect/callback`** (the owner's session cookie is `SameSite=Lax`, so it rides along on the relay's top-level redirect). The state must equal the stored one (constant-time); it is single use and expires after 10 minutes (`GOOGLE_CONNECT_STATE_TTL_MS`). The box exchanges the code at `oauth2.googleapis.com/token` with the client secret and the verifier, keeps the granted scopes of ours (Google's consent screen lets the owner untick some; none granted = refused and revoked; `calendar.events` alone says nothing about the account, so it is refused too, 400 `scope_too_narrow`), reads the account's email (Drive `about.user.emailAddress`, else the primary calendar's id), hands the grant to the runtime(s) (on Hermes it counts only once `register-mcp.sh` and a running gateway took it up; otherwise it is undone, 502 `apply_failed`) and answers a small page for that tab (it closes itself on success). The card polls `GET /setup-api/google/connect` every 3 s while the sign-in is pending.
4. **Disconnect** (`POST /setup-api/google/connect/disconnect`, owner, same-origin): revoke at `oauth2.googleapis.com/revoke`, then remove the grant from every runtime and put the config back. Google's 400 `invalid_token` (the token is already revoked or expired) counts as done (`revoked: false`); no answer, a 5xx or any other refusal removes nothing and answers 502 `revoke_failed`, so the record — the only copy ClawBox can revoke with — is still there for the retry. On Hermes the record goes only once `register-mcp.sh` and a running gateway took the change up; otherwise 502 `apply_failed`, and Disconnect again finishes it. Start, callback and disconnect run one at a time, so a disconnect waits for a callback that is already exchanging its code.

`data/google-connect.json` (0600) is the record of a connect: email, scopes, client id, refresh token (so a disconnect can revoke even when gog is gone), and what each runtime half changed. One account at a time: `start` answers 409 `already_connected` while one is connected.

## Runtimes

- **OpenClaw: the bundled `gog` skill** (`skills/gog/SKILL.md` in the openclaw package; `requires.bins: ["gog"]`). OpenClaw's only install recipe for gog is Homebrew, so the box fetches the pinned gogcli release (`GOG_VERSION`, sha256 per arch in `GOG_SHA256`, github.com/openclaw/gogcli) into `~/.local/bin/gog` when no `gog` is on the box; OpenClaw appends `~/.local/bin` to the gateway's PATH. gog's OWN commands write its files, so they are exactly what gog expects:
  - first `gog auth list`: an account the owner already has in gog under a client of their own is theirs — the connect is refused (409 `own_account`) and the new grant revoked;
  - `gog auth keyring file` — only while the backend is "auto", which reaches for a desktop keyring the gateway's runs cannot open (gog's SKILL.md says the same for gateway hosts); a backend the owner named is kept. Disconnect sets "auto" back once the keyring holds no other account;
  - `gog --client clawbox auth credentials -` — ClawBox's client under the named client `clawbox` (`~/.local/share/gogcli/credentials-clawbox.json` + the secret in the keyring), so an owner's own client stays `default`;
  - `gog --client clawbox --force auth import --email <email> --refresh-token-stdin --services calendar,drive` — the refresh token into gog's file keyring (`~/.local/share/gogcli/keyring/`) and `account_clients[<email>] = clawbox` in `~/.config/gogcli/config.json`. No scopes are recorded on the token, so gog does not refuse a command whose full scope (e.g. `calendar`) is wider than the grant; Google answers for what was granted.
  - `openclaw.json`: `skills.entries.gog.enabled: true` and `skills.entries.gog.env.GOG_ACCOUNT` (only when unset). The keyring password must be in the environment of the process that runs gog (the agent's exec, a child of the gateway), and OpenClaw blocks `GOG_KEYRING_PASSWORD` as a `skills.entries.gog.env` override ("Blocked skill env overrides for gog": a secret the skill does not declare). So a NEW password goes to the config's `env.vars`, the gateway's own environment; a change there restarts the gateway. A password the box already has — in `env.vars` or in the gateway's `~/.openclaw/.env`, where gog's SKILL.md sends an owner — is reused, because it opens what is already in the keyring. What was added is recorded and taken back on disconnect; while other gog accounts remain, the password and the switch stay.
  - Disconnect: `gog --client clawbox auth remove <email>` and `gog --client clawbox auth credentials remove`. With no `gog` left to ask, the password and the switch are kept (the owner's accounts may need them).
  - gog runs with PATH, HOME, LANG and GOG_KEYRING_PASSWORD only; secrets reach it on stdin, never in argv.
- **Hermes: the bundled google-workspace skill** (`required_credential_files`: `google_token.json`, `google_client_secret.json` under HERMES_HOME). Hermes has no command that imports them, so they are written in the shapes its own `setup.py` leaves (google-auth's authorized-user JSON with the granted scopes; a `web` client-secrets file, never over the owner's own). `register-mcp.sh` keeps google-workspace in `skills.disabled` (it is a distractor for mailbox requests) unless the record says the Hermes half was done AND the token file holds a refresh token of the record's client. A Hermes token made with the owner's own client blocks `start` and, if it appeared meanwhile, the callback (409 `own_client`). The skill calls Google through its Python client or `gws`; Gmail calls fail on this grant.
- Which halves run is the edition (`harnessesHere()`); dual does both.

## The clawbox.com relay (contract; built in a separate run)

One stateless endpoint. It never sees a token, a client secret or a PKCE verifier, and it stores nothing.

`GET https://clawbox.com/oauth/google/callback?state=<state>&code=<code>[&scope=…&authuser=…&prompt=…]` or `?state=<state>&error=<error>`

1. **Parse `state`:** `v1.<b64>.<nonce>` — exactly three dot-separated parts, first `v1`; `<b64>` is base64url (no padding) of the UTF-8 origin the owner's browser used for the box; `<nonce>` is 43 base64url characters (32 random bytes). Anything else: answer 400 (below).
2. **Validate the origin** (the box applies the same rule before it starts, `isRelayReturnOrigin`): it must parse as a URL whose serialized `origin` equals the decoded string (scheme + host + optional port, no path, no userinfo), scheme `http` or `https`, and host one of:
   - an IPv4 literal in 10/8, 172.16/12, 192.168/16, 127/8, 169.254/16 or 100.64/10 (Tailscale); an IPv6 literal `::1`, fc00::/7 or fe80::/10;
   - `localhost`; `<label>.local`;
   - where `<label>` is `[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?`. Nothing else — no public name, `*.ts.net` and `*.clawbox.tech` included: the client id is public and the client secret is on every box, so whoever starts a sign-in picks the return address, and a name anyone can put a server behind would hand them the code of an owner they talked into approving. An owner who reaches the box remotely connects Google once from its local address.
3. **Redirect:** `302 Location: <origin>/setup-api/google/connect/callback?<the request's query string, byte for byte>`. The path is fixed by the relay, never taken from the state. Headers: `Cache-Control: no-store`, `Referrer-Policy: no-referrer`.
4. **Refusal:** 400 with a short HTML page ("This sign-in cannot be returned to your ClawBox. Open Settings on your ClawBox and try again."), `Cache-Control: no-store`; it never echoes `code` or `state`.
5. **Logging:** never log the query string (it carries the code); log at most the decoded origin's host and the outcome.

Expiry and replay are the box's: the stored state is single use and lives 10 minutes, Google's code is short-lived and single use, and the exchange needs the verifier and the secret only the box holds.

## The Google OAuth client (to be created by ClawBox, not by a run)

- **Type:** OAuth client ID, application type **Web application**, named e.g. "ClawBox".
- **Authorized redirect URIs:** exactly `https://clawbox.com/oauth/google/callback`. **Authorized JavaScript origins:** none.
- **Consent screen (Google Auth Platform → Branding/Audience/Data access):** user type **External**; app name "ClawBox", support email, logo; app home page, privacy policy and terms on clawbox.com; **authorized domain** `clawbox.com`; scopes `.../auth/calendar.readonly` (sensitive), `.../auth/calendar.events` (sensitive), `.../auth/drive.file` (non-sensitive). No Gmail, no restricted scope, so no CASA security assessment — sensitive-scope verification only (justification + demo video of the Connect button and the agent using Calendar/Drive).
- **Publishing status:** "In production" after verification. While "Testing", only listed test users can connect and their refresh tokens expire after 7 days.
- **APIs to enable** in the project: Google Calendar API, Google Drive API.
- Then put the client id and secret into each box's `.env` (`CLAWBOX_GOOGLE_CLIENT_ID`, `CLAWBOX_GOOGLE_CLIENT_SECRET`) through the provisioning path; the card appears on the next start of `clawbox-setup`.

## Tests

`src/tests/routes/google/connect.test.ts` (the routes against a stand-in Google and a fake `gog` that logs its argv and keeps its accounts, the callback built the way the relay sends it — to the state's origin, fixed path, Google's parameters re-encoded rather than kept byte for byte, the real `openclaw.json` writes of `connectGogSkill`/`disconnectGogSkill`, the pinned-release digest check, and the real `register-mcp.sh` for the Hermes half) and `src/tests/components/google-connect-panel.test.tsx`.
