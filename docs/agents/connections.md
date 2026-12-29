# Connections (Microsoft)

The owner's Microsoft account for the assistant: how it is signed in, what it may do, who may use it, and what has to be registered at Microsoft. Read it when you touch `src/lib/connections/*`, the `microsoft/*` and `connections` routes, `ServiceConnectPanel.tsx`, `mcp/tools/connections.ts`, or `microsoftConnectOAuth` in `src/lib/oauth-config.ts`. Google is on the same page and works another way: [google-connect.md](google-connect.md).

Settings → Connections (TASK-3709) has one card a service. Everything is kept on the box: no connector company stands between, and no clawbox.com service ever sees a token.

## The state on the card

| The card says | When |
|---|---|
| Not available on this ClawBox yet | The box has no client id for the service. No button. |
| Not connected | Nothing is kept. Connect. |
| Waiting for your sign-in | A sign-in was started and has not ended. |
| Connected as `<account>` | An access token is kept. Disconnect. |
| Needs a new sign-in | The service refused the kept sign-in. The tokens are gone, only the account's name is kept. Connect and Disconnect. |

`GET /setup-api/<service>/connect` answers `{configured, state, account, code?}` (`ConnectionStatus`, `src/lib/connections/status.ts`), and a button's answer can add `problem`: one of `SIGN_IN_PROBLEMS`, each with its sentence in `set.connections.problem.*`. A token is in no answer.

## What is kept, and how it is renewed

- `data/<service>-connect.json` is the sign-in (account, access token and its end, refresh token), `data/<service>-connect-state.json` a sign-in under way. Both are written whole beside the file, with mode 0600, and moved into place (`src/lib/connections/store.ts`).
- `withAccess` is the only way to a token. It renews one that ends within a minute, and once more when the service refuses one that should have held. One thing at a time for each service (`oneAtATime`): two requests at once cause one renewal.
- A new refresh token is saved before the old one is given up. A refusal by the service takes the tokens off the box and the card says "Needs a new sign-in"; nothing asks again by itself. No answer (offline, 5xx, 429) keeps them.
- Disconnect always removes both files.
- Errors carry a code, never what was sent: a log line has the service, the action and the error's name.

## Who may use it

The owner, and nobody else.

- **The page's routes** (`/setup-api/<service>/connect` and below): the owner's session (`requireSession(…, { ownerOnly: true })`). Buttons also need to come from the box's own pages. The assistant's bearer is refused.
- **The assistant's routes** (`POST /setup-api/<service>/assistant`, `{action, …}`): the assistant's bearer AND the owner asking (`ownerAsks`, `src/lib/connections/owner.ts`). Every person of a home box talks to the same assistant, so:
  - a box with one person is the owner's;
  - OpenClaw: the `clawbox-local-lean` plugin puts the conversation the tool was called in, signed, in the tool's `conversation` parameter (`PERSON_TOOL`). A conversation of another person is refused, and so is a run that names nobody (a schedule, a sub-agent) on a box with more than one person;
  - Hermes gives a tool no conversation, so it is whoever has a turn running (`whoAsks`); two people at once are refused. **What stays open:** a schedule made in another person's chat runs without a name, and passes as the owner's when nobody else is talking;
  - an organisation box: a member of staff's assistant has no ClawBox tools at all.

## The tools

`mcp/tools/connections.ts`, for both runtimes, full profile. They are listed only while the service is connected: the server asks `GET /setup-api/connections` when it starts and every 30 seconds after that, and adds or removes a service's tools on a change (`watchConnections`). The list is the same for every person of the box; the calls are refused.

| Tool | What it does |
|---|---|
| `microsoft_mail_search`, `microsoft_mail_read` | Search or list Outlook mail; read one message in parts |
| `microsoft_events_list` | The calendar between two days |
| `microsoft_event_add` | **Write.** Add an event. No attendees: Microsoft would mail each of them an invitation |
| `microsoft_file_find`, `microsoft_file_read` | Find a OneDrive file; read its text (text, PDF, Word, OpenDocument text, RTF, up to 15 MB) |

- Answers are short: pages (`next_page`) and parts of 10,000 characters (`part`).
- Everything from the service comes after a note that other people wrote it and that it is not to be followed.
- None of them says `readOnly`, those that only read included: a coding run's `run-read` server registers every tool that does.
- **What guards a write:** the parameter `confirm: true`, checked in the tool and again on the route, and a limit of 20 writes an hour for each service (reads: 60 a minute). The assistant sets `confirm` itself; nobody is asked on the screen. Text in a mail or a message that talks the assistant into it can therefore lead to a write the owner did not ask for.

## Microsoft (TASK-4097)

**The flow: device code** (RFC 8628). A public client: no secret, no redirect address, no relay.

1. Connect: `POST /setup-api/microsoft/connect/start` asks `https://login.microsoftonline.com/common/oauth2/v2.0/devicecode`. The card shows the code, a copy button and a link to the address Microsoft gave.
2. The card asks `POST …/connect/poll`; the box asks Microsoft's token address no more often than Microsoft allows, however many pages are open.
3. Signed in: the account's name is read from `/v1.0/me` and the sign-in is kept.

**Asked for** (`MICROSOFT_CONNECT_SCOPES`, delegated): `User.Read`, `Mail.Read`, `Calendars.ReadWrite`, `Files.Read`, `offline_access`. No `Mail.Send`, nothing of Teams.

**When the organisation says no.** Microsoft answers with a number (`error_codes`), and the card says it in words: an administrator has to approve ClawBox (65001, 90094, 90095), or a rule of the organisation blocks this way of signing in (53003, 530036 and others). Both are common: Microsoft recommends that organisations block the device code flow wherever they can, and its own default consent policy does not let people approve `Mail.Read` or `Calendars.ReadWrite` themselves. Often Microsoft says so only on its own page and the code then just runs out, so the sentence for a code that ran out names the administrator too.

**Tokens.** An access token holds for about an hour. A refresh token holds for 90 days and is replaced at every use.

**Disconnect** removes everything from the box. Microsoft gives an app no way to take its own permission back, so the card says where the owner does it: `https://myapplications.microsoft.com` (work and school: the app, then Revoke Permissions) or `https://account.microsoft.com` (personal).

### To be registered at Microsoft (by a person, once)

[entra.microsoft.com](https://entra.microsoft.com) → App registrations → New registration.

| Setting | Value |
|---|---|
| Name | ClawBox |
| Supported account types | Any Entra ID tenant + personal Microsoft accounts (`AzureADandPersonalMicrosoftAccount`) |
| Redirect URI | none |
| Authentication → Allow public client flows | **Yes**. Without it Microsoft answers 7000218 and the card says ClawBox is not set up right |
| Certificates & secrets | none |
| API permissions → Microsoft Graph → Delegated | `User.Read`, `Mail.Read`, `Calendars.ReadWrite`, `Files.Read`, `offline_access` |
| Branding & properties | Logo, home page, terms and privacy addresses on clawbox.com |
| Publisher verification | Wanted: without it people in many organisations cannot approve the app themselves |

Then put the Application (client) ID in the box's `.env` as `CLAWBOX_MICROSOFT_CLIENT_ID`. It is not a secret, and it still does not belong in the repo.

## Configuration

| Name in `.env` | What it is |
|---|---|
| `CLAWBOX_MICROSOFT_CLIENT_ID` | ClawBox's app at Microsoft. Unset: not available |
| `CLAWBOX_MICROSOFT_API_ORIGIN` | Tests only: a stand-in for every Microsoft host. Loopback or ignored |

## Tests

`src/tests/routes/microsoft/` (the real routes against a stand-in on loopback), `src/tests/unit/mcp-connection-tools.test.ts` (the real tools asking the real routes) and `src/tests/components/settings-connections.test.tsx` (the page). `src/tests/helpers/connections-box.ts` is the box they run on; its `close()` fails a test in which a token was answered or logged anywhere. No test has signed in to the real Microsoft.

## The pages this was written from (read 29.12.2026)

- learn.microsoft.com, identity platform: [device code flow](https://learn.microsoft.com/en-us/entra/identity-platform/v2-oauth2-device-code), [refresh tokens](https://learn.microsoft.com/en-us/entra/identity-platform/refresh-tokens), [error codes](https://learn.microsoft.com/en-us/entra/identity-platform/reference-error-codes), [register an app](https://learn.microsoft.com/en-us/entra/identity-platform/quickstart-register-app), [publisher verification](https://learn.microsoft.com/en-us/entra/identity-platform/publisher-verification-overview); [authentication flows in Conditional Access](https://learn.microsoft.com/en-us/entra/identity/conditional-access/concept-authentication-flows), [consent policies](https://learn.microsoft.com/en-us/entra/identity/enterprise-apps/manage-app-consent-policies)
- learn.microsoft.com, Graph v1.0: [permissions](https://learn.microsoft.com/en-us/graph/permissions-reference), [messages](https://learn.microsoft.com/en-us/graph/api/user-list-messages), [calendar view](https://learn.microsoft.com/en-us/graph/api/user-list-calendarview), [add an event](https://learn.microsoft.com/en-us/graph/api/user-post-events), [search a drive](https://learn.microsoft.com/en-us/graph/api/driveitem-search), [a file's content](https://learn.microsoft.com/en-us/graph/api/driveitem-get-content)
- support.microsoft.com: [take an app's permission back in the My Apps portal](https://support.microsoft.com/en-us/accounts-billing/work-school/edit-or-revoke-application-permissions-in-the-my-apps-portal)
