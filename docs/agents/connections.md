# Connections (Microsoft and Slack)

The owner's Microsoft and Slack accounts for the assistant: how each is signed in, what it may do, who may use it, the clawbox.com relay's contract, and what has to be registered at Microsoft and at Slack. Read it when you touch `src/lib/connections/*`, the `microsoft/*`, `slack/*` and `connections` routes, `ServiceConnectPanel.tsx`, `mcp/tools/connections.ts`, or `microsoftConnectOAuth` and `slackConnectOAuth` in `src/lib/oauth-config.ts`. Google's card is behind a flag that is off by default (`CLAWBOX_GOOGLE_CONNECT_ENABLED`) and works another way: [google-connect.md](google-connect.md).

Settings → Connections (TASK-3709) has one card a service: Microsoft and Slack on every box, Google only where its flag or an account asks for it. Everything is kept on the box: no connector company stands between, and no clawbox.com service ever sees a token.

## The state on the card

| The card says | When |
|---|---|
| Not available on this ClawBox yet | The service is switched off on this box (`off`, see [Configuration](#configuration)). No button. |
| Not connected | Nothing is kept. Connect. |
| Waiting for your sign-in | A sign-in was started and has not ended. |
| Connected as `<account>` | An access token is kept. Disconnect. |
| Needs a new sign-in | The service refused the kept sign-in. The tokens are gone, only the account's name is kept. Connect and Disconnect. |

`GET /setup-api/<service>/connect` answers `{configured, state, account, code?}` (`ConnectionStatus`, `src/lib/connections/status.ts`), and a button's answer can add `problem`: one of `SIGN_IN_PROBLEMS`, each with its sentence in `set.connections.problem.*`. A token is in no answer.

## What is kept, and how it is renewed

- `data/<service>-connect.json` is the sign-in (account, access token and its end, refresh token), `data/<service>-connect-state.json` a sign-in under way. Both are written whole beside the file, with mode 0600, and moved into place (`src/lib/connections/store.ts`).
- `withAccess` is the only way to a token. It renews one that ends within a minute, and once more when the service refuses one that should have held. One thing at a time for each service (`oneAtATime`): two requests at once cause one renewal.
- A new refresh token is saved before the old one is given up. A refusal by the service takes the tokens off the box and the card says "Needs a new sign-in"; nothing asks again by itself. No answer (offline, 5xx, 429) keeps them.
- Disconnect always removes both files. The card sends the account it showed: when another one is connected by then, nothing is removed (409) and the card shows that one. Cancel sends none. Slack is asked to end the permission too; Microsoft gives an app no way to ask.
- Errors carry a code, never what was sent: a log line has the service, the action and the error's name. A service writes its own error names and could put anything there, so a name is passed on only when it is one of the documented ones (`details.ts`).
- No answer to the assistant holds a token that was used for it, in the data either: `answerAssistant` takes them out of the whole answer (`withoutTokens`), also when a service repeats one in a link or a text. The account's name is cleaned the same way before it is kept.

## Who may use it

The owner, and nobody else.

- **The page's routes** (`/setup-api/<service>/connect` and below): the owner's session (`requireSession(…, { ownerOnly: true })`). Buttons also need to come from the box's own pages. The assistant's bearer is refused.
- **The assistant's routes** (`POST /setup-api/<service>/assistant`, `{action, …}`): the assistant's bearer AND the owner asking (`ownerAsks`, `src/lib/connections/owner.ts`). Every person of a home box talks to the same assistant, so:
  - somebody in a channel (Telegram, Discord, …) whom OpenClaw does not know as the owner (`commands.ownerAllowFrom`: the first contact approved, or whoever the owner adds) is refused on every box: the plugin names such a turn `guest`, and so one in a channel whose sender it is not told. OpenClaw names the sender only on its dispatcher's call, not on the call to the MCP tool itself, so the plugin keeps it per run (`requesterOf`). **What stays open:** a schedule or a sub-agent such a guest starts names nobody, and on Hermes no tool learns who asks, so on a box with one person both pass;
  - else a box with one person is the owner's;
  - OpenClaw: the `clawbox-local-lean` plugin puts the conversation the tool was called in, signed, in the tool's `conversation` parameter (`PERSON_TOOL`). A conversation of another person is refused, and so is a run that names nobody (a schedule, a sub-agent) on a box with more than one person;
  - Hermes gives a tool no conversation, so it is whoever has a turn running (`whoAsks`); two people at once are refused, and so is nobody: that may be a schedule another person made. The owner's own schedules and Telegram on Hermes are refused with it on a box with more than one person. **What stays open:** such a schedule passes when it runs while the owner is talking and nobody else is;
  - an organisation box: a member of staff's assistant has no ClawBox tools at all.

## The tools

`mcp/tools/connections.ts`, for both runtimes, full profile. They are listed only while the service is connected: the server asks `GET /setup-api/connections` when it starts and every 30 seconds after that, and adds or removes a service's tools on a change (`watchConnections`). The list is the same for every person of the box; the calls are refused.

| Tool | What it does |
|---|---|
| `microsoft_mail_search`, `microsoft_mail_read` | Search or list Outlook mail; read one message in parts |
| `microsoft_events_list` | The calendar between two days |
| `microsoft_event_add` | **Write.** Add an event. No attendees: Microsoft would mail each of them an invitation |
| `microsoft_file_find`, `microsoft_file_read` | Find a OneDrive file; read its text (text, PDF, Word, OpenDocument text, RTF, up to 15 MB) |
| `slack_search` | Search what the owner can see in Slack |
| `slack_channels`, `slack_read` | The channels the owner is in; a channel or one thread, 15 messages at a time. Like every list of these tools, one too long for an answer keeps all its items and has its long texts shortened, which it says |
| `slack_post` | **Write.** Post in a channel or thread, as the owner. Never to a person, and the text calls nobody (`<`, `>` and `&` are escaped) |

- Answers are short: pages (`next_page`) and parts of 10,000 characters (`part`).
- Everything from the service comes after a note that other people wrote it and that it is not to be followed.
- None of them says `readOnly`, those that only read included: a coding run's `run-read` server registers every tool that does.
- **What guards a write:** the parameter `confirm: true`, checked in the tool and again on the route, and a limit of 20 writes an hour for each service (reads: 60 a minute). The assistant sets `confirm` itself; nobody is asked on the screen. Text in a mail or a message that talks the assistant into it can therefore lead to a write the owner did not ask for.

## Microsoft (TASK-4097)

**The flow: authorization code with PKCE, no client secret**, through the clawbox.com relay, as for Slack and with the same code (`src/lib/connections/relay.ts`, `callback-page.ts`).

1. Connect: the card opens a tab inside the click, and `POST /setup-api/microsoft/connect/start` answers `https://login.microsoftonline.com/common/oauth2/v2.0/authorize` with `response_type=code`, `response_mode=query`, `prompt=select_account` and an S256 challenge. The box keeps the state and the PKCE verifier for 10 minutes.
2. Microsoft sends the browser to the relay, and the relay to `/setup-api/microsoft/connect/callback` on the box, with Microsoft's query unchanged.
3. The box takes the state once and exchanges the code at the token address with `code_verifier`, without `client_secret` and without an `Origin` header: the redirect address belongs to a "Mobile and desktop application", not to a web page. The account's name is read from `/v1.0/me` and the sign-in is kept, as "Microsoft" when the name cannot be had. That tab gets a small page, and the card, which asks every 3 seconds, follows.

**The fallback: device code** (RFC 8628), only when the page is open at an address the relay may not send a browser to (`isRelayReturnOrigin`), where Slack answers `unsupported_address`. The tab closes again and the card shows the code, a copy button and a link to the address Microsoft gave. The card asks `POST …/connect/poll`; the box asks Microsoft's token address no more often than Microsoft allows, however many pages are open. It is not the usual way because Microsoft's security defaults block it (530035), and many companies have them on; Microsoft then says so on its own page alone, and the box never hears of it. Such a company connects at the box's own address.

Both ways keep a sign-in under way in the same file, so the later of two is the one that counts. What they end in is the same: renewal, tools and Disconnect do not know which one it was.

**Asked for** (`MICROSOFT_CONNECT_SCOPES`, delegated): `User.Read`, `Mail.Read`, `Calendars.ReadWrite`, `Files.Read`, `offline_access`. No `Mail.Send`, nothing of Teams.

**When the organisation says no.** Microsoft answers with a number, in `error_codes` at the token address and as `AADSTS<number>` in the `error_description` of the callback's query, and it is said in words: an administrator has to approve ClawBox (65001, 90094, 90095), or a rule of the organisation blocks this way of signing in (53003, 530035 and others). Only the numbers and the name in `error` are read; the description is neither shown nor logged. The first is common: Microsoft's default consent policy does not let people approve `Mail.Read` or `Calendars.ReadWrite` themselves. Often Microsoft says so only on its own page and sends nobody back: the card then goes on waiting until the 10 minutes or the code run out, and after the approval the owner presses Connect again.

**Tokens.** An access token holds for about an hour. A refresh token holds for 90 days and is replaced at every use.

**Disconnect** removes everything from the box. Microsoft gives an app no way to take its own permission back, so the card says where the owner does it: `https://myapplications.microsoft.com` (work and school: the app, then Revoke Permissions) or `https://account.microsoft.com` (personal).

### The app at Microsoft (registered by a person, once)

[entra.microsoft.com](https://entra.microsoft.com) → App registrations → New registration.

| Setting | Value |
|---|---|
| Name | ClawBox |
| Supported account types | Any Entra ID tenant + personal Microsoft accounts (`AzureADandPersonalMicrosoftAccount`) |
| Authentication → Add a platform → **Mobile and desktop applications** → custom redirect URI | exactly `https://clawbox.com/oauth/microsoft/callback`. Not under "Web" (Microsoft would want a secret) and not under "Single-page application" (it would want an `Origin` header at the exchange) |
| Authentication → Allow public client flows | **Yes**, for the fallback. Without it Microsoft answers 7000218 to a device code and the card says ClawBox is not set up right |
| Certificates & secrets | none |
| API permissions → Microsoft Graph → Delegated | `User.Read`, `Mail.Read`, `Calendars.ReadWrite`, `Files.Read`, `offline_access` |
| Branding & properties | Logo, home page, terms and privacy addresses on clawbox.com |
| Publisher verification | Wanted: without it people in many organisations cannot approve the app themselves |

Its Application (client) ID is built in (`MICROSOFT_CONNECT_DEFAULT_CLIENT_ID` in `src/lib/oauth-config.ts`), so every box has it with the normal update. It is the public id of a public client, not a secret.

### The clawbox.com relay for Microsoft (contract; built separately)

`GET https://clawbox.com/oauth/microsoft/callback?code=<code>&state=<state>[&session_state=…]` or `?error=<error>&error_description=<text>&state=<state>`

The relay is not in this repo, and neither is the redirect address in the app at Microsoft: both have to be there before this flow works. Its rules are those of [Slack's relay](#the-clawboxcom-relay-contract-built-separately), word for word, with one difference, the fixed path: `302 Location: <origin>/setup-api/microsoft/connect/callback?<the request's query, byte for byte>`. Microsoft's codes are long (over a thousand characters), so the relay must not cut the query. It never shows or logs `error_description` either.

## Slack (TASK-4098)

**The flow: OAuth v2 with PKCE, a user token, no client secret.** The way back to the box is the clawbox.com relay, as for Google, because Slack needs one fixed https address.

1. Connect: the card opens a tab inside the click, and `POST /setup-api/slack/connect/start` answers Slack's address. The box keeps the state and the PKCE verifier for 10 minutes. It refuses to start (`unsupported_address`) from an address the relay may not send a browser to: `isRelayReturnOrigin`, the same rule as for Google.
2. Slack sends the browser to the relay, and the relay to `/setup-api/slack/connect/callback` on the box, with Slack's query unchanged.
3. The box takes the state once, exchanges the code at `oauth.v2.access` with `code_verifier` and without `client_secret`, asks `auth.test` for the account's name, keeps the sign-in, and answers a small page for that tab. The card asks every 3 seconds and follows.

**Asked for** (`SLACK_CONNECT_SCOPES`, all `user_scope`, no bot):

| Scope | For |
|---|---|
| `search:read` | `slack_search` |
| `channels:read`, `groups:read` | `slack_channels`: public and private channels. `slack_post`: that it is a channel |
| `channels:history`, `groups:history` | `slack_read` |
| `users:read` | Names in `slack_read`: Slack's messages hold only ids |
| `chat:write` | `slack_post` |

Nothing reads or writes direct messages, a group's included: its id looks like a channel's, so `slack_post` asks `conversations.info` first and posts only where Slack says it is neither. The search finds them, because Slack's search does, and gives their link.

**Tokens.** With token rotation off a user token does not end by itself and comes without a refresh token. With it on, both the first answer and a renewal carry `expires_in` and a `refresh_token`: the box renews with the client id alone, and such a refresh token ends after 30 days, after which the card says "Needs a new sign-in".

**Limits.** Until Slack lists the app in its Marketplace, `conversations.history` and `conversations.replies` answer an app like this once a minute with at most 15 messages. That is the page size. A 429 is passed on with Slack's own number of seconds; nothing waits or tries again by itself.

**Disconnect** calls `auth.revoke` and removes everything from the box, whatever Slack answers. When Slack did not confirm, the card says how to remove ClawBox there. The same with token rotation on: there `auth.revoke` ends the access token alone. Slack's docs say that revoking a token without rotation usually ends the whole authorization, so the same account connected on another ClawBox may have to sign in again; the card says that too.

### Before Slack can list the app

`search:read` and `search.messages` are Slack's older search. Slack's Marketplace guidelines name `search:read` among the scopes that keep an app out, and the Marketplace is the only way out of the limit of one request a minute. So the listing needs the newer search: the scopes `search:read.public` and `search:read.private` with the method `assistant.search.context`. That method is only for Marketplace and internal apps, so it cannot be used before. What changes then is `SLACK_CONNECT_SCOPES`, the `search` action in `slack-actions.ts`, and one new sign-in for each owner.

### The clawbox.com relay (contract; built separately)

One stateless address. It never sees a token or a PKCE verifier, and it stores nothing.

`GET https://clawbox.com/oauth/slack/callback?code=<code>&state=<state>` or `?error=<error>&state=<state>`

1. **Read `state`:** `v1.<b64>.<nonce>`: exactly three parts between dots, the first `v1`; `<b64>` is base64url without padding of the origin the owner's browser has the box open at; `<nonce>` is 43 base64url characters. Anything else: refuse.
2. **Check the origin** by the rule of the Google relay, word for word ([google-connect.md](google-connect.md), "Validate the origin"): it is its own serialized origin, http or https, and its host is a private, loopback, link-local or 100.64/10 address, `localhost`, or `<label>.local`. No public name, `*.ts.net` and `*.clawbox.tech` included.
3. **Redirect:** `302 Location: <origin>/setup-api/slack/connect/callback?<the request's query, byte for byte>`. The path is fixed by the relay, never taken from the state. Headers: `Cache-Control: no-store`, `Referrer-Policy: no-referrer`.
4. **Refuse** with 400 and a short page ("This sign-in cannot be returned to your ClawBox. Open Settings on your ClawBox and try again."), `Cache-Control: no-store`. It never repeats `code` or `state`.
5. **Log** at most the origin's host and the outcome, never the query: it holds the code.

The code is of no use without the verifier, which never leaves the box.

### The app at Slack (registered by a person, once)

[api.slack.com/apps](https://api.slack.com/apps) → Create New App → From scratch.

| Setting | Value |
|---|---|
| App name | ClawBox |
| OAuth & Permissions → Redirect URLs | exactly `https://clawbox.com/oauth/slack/callback` |
| OAuth & Permissions → PKCE | **On.** It cannot be turned off again without Slack's support |
| OAuth & Permissions → User Token Scopes | `search:read`, `channels:read`, `groups:read`, `channels:history`, `groups:history`, `users:read`, `chat:write` |
| OAuth & Permissions → Bot Token Scopes | none |
| OAuth & Permissions → Token rotation | Off. On works too: a sign-in that is not used for 30 days then ends |
| Manage Distribution | Public distribution on, so that workspaces other than the app's own can connect |
| Event Subscriptions, Interactivity, Slash Commands | off |

Its Client ID is built in (`SLACK_CONNECT_DEFAULT_CLIENT_ID` in `src/lib/oauth-config.ts`), as for Microsoft. The client secret is not used and belongs neither in the repo nor on a box.

A workspace can require that an administrator approves apps. Slack then shows the request on its own page and does not send the owner back, so the card goes on waiting for 10 minutes; after the approval the owner presses Connect again.

## Configuration

A box needs none of these. An `.env` is read when the web server starts.

| Name in `.env` | What it is |
|---|---|
| `CLAWBOX_MICROSOFT_CLIENT_ID` | Another app at Microsoft. Unset or empty: the built-in id. `off`: Microsoft is not available on this box |
| `CLAWBOX_MICROSOFT_REDIRECT_URI` | Another relay, https only. Usual: `https://clawbox.com/oauth/microsoft/callback` |
| `CLAWBOX_MICROSOFT_API_ORIGIN` | Tests only: a stand-in for every Microsoft host the box asks; the sign-in page stays Microsoft's. Loopback or ignored |
| `CLAWBOX_SLACK_CLIENT_ID` | Another app at Slack. Unset or empty: the built-in id. `off`: Slack is not available on this box |
| `CLAWBOX_SLACK_REDIRECT_URI` | Another relay, https only. Usual: `https://clawbox.com/oauth/slack/callback` |
| `CLAWBOX_SLACK_API_ORIGIN` | Tests only: a stand-in for Slack's API. Loopback or ignored |

## Tests

`src/tests/unit/connect-client-ids.test.ts` (which id a box uses), `src/tests/routes/microsoft/` and `src/tests/routes/slack/` (the real routes against a stand-in on loopback), `src/tests/unit/mcp-connection-tools.test.ts` (the real tools asking the real routes) and `src/tests/components/settings-connections.test.tsx` (the page). `src/tests/helpers/connections-box.ts` is the box they run on; its `close()` fails a test in which a token was answered or logged anywhere. No test has signed in to the real Microsoft or the real Slack.

## The pages this was written from (read 29. and 30.12.2026)

- learn.microsoft.com, identity platform: [authorization code flow](https://learn.microsoft.com/en-us/entra/identity-platform/v2-oauth2-auth-code-flow), [redirect addresses](https://learn.microsoft.com/en-us/entra/identity-platform/reply-url), [device code flow](https://learn.microsoft.com/en-us/entra/identity-platform/v2-oauth2-device-code), [refresh tokens](https://learn.microsoft.com/en-us/entra/identity-platform/refresh-tokens), [error codes](https://learn.microsoft.com/en-us/entra/identity-platform/reference-error-codes), [register an app](https://learn.microsoft.com/en-us/entra/identity-platform/quickstart-register-app), [publisher verification](https://learn.microsoft.com/en-us/entra/identity-platform/publisher-verification-overview); [security defaults](https://learn.microsoft.com/en-us/entra/fundamentals/security-defaults) ("Block device code flow"), [authentication flows in Conditional Access](https://learn.microsoft.com/en-us/entra/identity/conditional-access/concept-authentication-flows), [consent policies](https://learn.microsoft.com/en-us/entra/identity/enterprise-apps/manage-app-consent-policies)
- learn.microsoft.com, Graph v1.0: [permissions](https://learn.microsoft.com/en-us/graph/permissions-reference), [messages](https://learn.microsoft.com/en-us/graph/api/user-list-messages), [calendar view](https://learn.microsoft.com/en-us/graph/api/user-list-calendarview), [add an event](https://learn.microsoft.com/en-us/graph/api/user-post-events), [search a drive](https://learn.microsoft.com/en-us/graph/api/driveitem-search), [a file's content](https://learn.microsoft.com/en-us/graph/api/driveitem-get-content); the names of errors: [OneDrive](https://learn.microsoft.com/en-us/onedrive/developer/rest-api/concepts/errors), [Exchange](https://learn.microsoft.com/en-us/exchange/client-developer/web-service-reference/responsecode)
- support.microsoft.com: [take an app's permission back in the My Apps portal](https://support.microsoft.com/en-us/accounts-billing/work-school/edit-or-revoke-application-permissions-in-the-my-apps-portal)
- docs.slack.dev: [PKCE](https://docs.slack.dev/authentication/using-pkce), [token rotation](https://docs.slack.dev/authentication/using-token-rotation), [installing with OAuth](https://docs.slack.dev/authentication/installing-with-oauth), [rate limits](https://docs.slack.dev/apis/web-api/rate-limits), [Real-time Search API](https://docs.slack.dev/apis/web-api/real-time-search-api), [distribution](https://docs.slack.dev/app-management/distribution), the Marketplace guidelines, and the method pages of `oauth.v2.access`, `auth.test`, `auth.revoke`, `search.messages`, `users.conversations`, `conversations.history`, `conversations.replies`, `users.info` and `chat.postMessage`
- slack.com help: "Remove apps and custom integrations from your workspace"
