# What contacts in the chat apps may use — agent notes

What somebody who writes to the assistant from Telegram, Discord or WhatsApp may have it do, on both harnesses. Read it when you touch `config/contact-tools.json`, `contact-tools*.ts`, the `clawbox-staff-guard` plugins' contact rules or an approval. (TASK-4226. Their separate conversations, TASK-4149, and past chats on Hermes, TASK-4152, are in [channels.md](channels.md).)

## What a contact can use

A **contact** is anybody who writes from a chat app and is not the owner. Their assistant answers them and keeps exactly the tools of `config/contact-tools.json`:

| | OpenClaw | Hermes |
| --- | --- | --- |
| The web | `web_search`, `web_fetch`, `x_search` | `web_search`, `web_extract`, `x_search` |
| Pictures, video, music, speech | `image_generate`, `video_generate`, `music_generate`, `tts` | `image_generate`, `video_generate`, `text_to_speech` |
| The conversation | `ask_user`, `progress_card` | `clarify`, `todo_list` |

It is an **allow list**, so a tool a new core adds is off until somebody puts it there. Off with it: the shell, processes and code, reading, writing, editing and searching files, PDF and picture files of the box, the browser and the desktop, memory and past chats, helpers and other sessions, automations, coding runs, `message` / `send_message`, skills, and **every MCP tool**, ClawBox's own and the owner's servers alike: no name says whether one reads files. On OpenClaw the entry of a contact who is not allowed more holds a copy of the table (`{}` is one the owner allowed), and a list that differs counts as set by hand: a change of `openclaw.allow` has to bring the old list with it and rewrite the entries that still have that.

The owner, the desktop chat, the CLI and the box's own schedules keep everything.

## Who the owner is

- **OpenClaw**: `commands.ownerAllowFrom`, the core's own record. The core writes it for the first contact approved (`pairing approve --owner`); ClawBox passes `--owner` only when nobody is on record and nobody else may be the owner: no other approved sender, nobody else on an `allowFrom` or `groupAllowFrom` list (a group's, a topic's and a second account's too, `"*"` and access groups included), no open `dmPolicy` or `groupPolicy` at any level, no Discord server, no app ClawBox does not connect, no phone linked to WhatsApp. A Telegram group that is only named does not count: the core lets nobody in by that.
- **Hermes** keeps no such record. ClawBox writes one, `data/hermes-contacts.json`: the contact approved first (`approved_at` in the pairing stores of every app and profile). It is written once and then kept, so taking the owner's approval back makes nobody else the owner. It names nobody while that is in doubt: two approved at the same moment, anybody let in with no time (an `…_ALLOWED_USERS` list, also for e-mail, a role, a channel, `config.yaml`), or a phone linked to WhatsApp, whose owner may be another person than the first approved. A list that is there and cannot be read names nobody either; the check every minute tries again.
- **WhatsApp**, both: the phone the box is linked to, in its chat with itself.
- **Nobody on record** (an old approval, a Discord bot, a doubt on Hermes): everybody in the chat apps is a contact, the owner too, until they allow themselves. That is done on the desktop, which no rule here ever judges.

## How the owner allows more

Settings → Telegram, Discord or WhatsApp → **Commands and files**, under the people that app lets in: one switch per person, off. It is there once somebody other than the owner is. The change needs no restart: taking it back counts from the next tool call, allowing it from the contact's next message (on OpenClaw an answer already under way stays limited). `GET`/`POST /setup-api/settings/contact-tools` is the owner's session only, never the assistant's MCP bearer, and every change is in the audit log (`contact_tools`).

By hand, which ClawBox then leaves alone and shows as "Set by hand in the settings file":

- OpenClaw: a `tools.toolsBySender` entry of another shape than ClawBox's two (`{"allow": [the table]}` and `{}`), under `channel:<app>:<id>`, `id:<id>`, `e164:<number>` (never somebody on Telegram or Discord, whose ids are digits too) or `"*"`. Never write `"*"` from ClawBox: it also matches a turn with no sender, the box's own work among them. An automation has no sender, so one made by a contact with such an entry gets the table, not the entry. An entry under `username:` or `name:` cannot be matched to an id here, so that person gets ClawBox's entry as well, and the core takes the id's first.
- Hermes: `data/hermes-contacts.json`, `{"owner": {"channel": "<app>", "id": "<id>"}, "allowed": [{"channel": "<app>", "id": "<id>"}]}`. Also the only way for an app ClawBox does not connect (Signal, e-mail through Hermes), and for somebody approved only in a profile of Hermes: Settings lists the people of the home ClawBox runs. A slip in the JSON holds everybody and is not written over, until the owner uses a switch in Settings. An id may be a bare number: it is read digit by digit, never as a JavaScript number.

## Where it is enforced

- **OpenClaw**: the core, by `tools.toolsBySender`. `openclaw-config.ts` writes an entry in the same write that comes BEFORE an approval (if it cannot be written, nobody is approved), with a Discord save, and for everybody else in the minute check. The core refuses the call, hands the limit to helpers and keeps local files out of the reply. `scripts/openclaw-plugins/clawbox-staff-guard/contact-tools.mjs` holds who has no entry (approved in a terminal, a member of a group or a Discord server, an app open to all) to the same table, and what an entry cannot say.
- **Hermes** has tool settings per app, none per sender. The whole rule is ClawBox's plugin `clawbox_staff_guard` (`contact_tools.py`) in Hermes' hooks: `pre_tool_call`, `transform_llm_output`, `pre_gateway_dispatch`. Without the plugin nothing is enforced on Hermes, so `register-mcp.sh` says in the log when it could not be installed.
- On both, the model still SEES the other tools and each call is refused.

## What an update does

`src/lib/contact-tools.ts` runs a minute after the web server starts and every minute after:

- OpenClaw: an entry for every contact without one; entries that are there, whatever they say, are not touched. Until then the plugin, which the gateway loads at its own start, holds them.
- Hermes: the owner is recorded; the messaging gateway is restarted once when the installed plugin is not the one it was last restarted for, or an older ClawBox was on the box in between, because an update that leaves the Hermes version alone restarts only the web server. One with no service, started by hand (`hermes gateway run`) or by `hermes chat`, is restarted too, by `hermes gateway restart --detach --yes`, and then runs in the background. Until that restart a contact still has the tools, and the notice waits for it.
- One notice on the desktop, in the box's language, that leads to the chat app's page. It waits until the OWNER's desktop is open (another person's does not use it up) and is not repeated. A box with nobody to limit at its first check never gets it.

## The ways around that were checked

"Core" was run against the pinned OpenClaw or Hermes itself, "test" is in `contact-tools-openclaw.test.ts` / `contact-tools-hermes.test.ts`, "read" is from the core's code.

| Way around | OpenClaw | Hermes |
| --- | --- | --- |
| The tool-search dispatcher (`tool_call`) | held, also the inner call, which names no sender (test) | held, also several calls in one and broken JSON (core) |
| A helper or another session | no tool to start one; a child keeps its starter's limit (read) | no tool to start one; a child runs in the turn's context (read) |
| An automation | no tool to make one; one made before the update is its maker's, found in the core's store (test); made in the shell it is the box's own, see below | the same, by the job's `origin` (test) |
| A coding run, and MCP tools that list, read or search files | all MCP tools are off; a foreign server's tool with a known name does not pass (test) | all MCP tools are off (core) |
| A file as the source of a picture or a video | only a web address passes (test) | the same, and no path to write speech to (test) |
| A file's path written into the reply | the core reads only what the assistant made; the plugin for who has no entry (core, test) | taken out before Hermes looks for files, also beside an `EMAIL:` line (core) |
| Commands typed in the chat | those that run, write or configure are the core's owner-only ones, `/bash` is off (read) | only `/new`, `/stop` and their like; the rest reach the assistant as words (core) |
| `@file:`, `@folder:`, `@diff`, `@url:` in a message | the core has none | plain words (core) |
| Writing in a group, or a turn two people wrote | held by the sender; nobody named is held (core, test) | the same (test) |
| Another app or account with the same number | the id counts only with its app (test) | the same (test) |
| The rule's own record | only the owner's session writes it, and the file tools are off | the same |

Not covered:

- **OpenClaw**: a reminder a contact had put into the shared MAIN conversation before the update (TASK-4149) is text in that conversation by now and runs as the box's own.
- **Both**: an automation a contact had the assistant make in the SHELL before the update (`openclaw cron add`) is stored like one made on the box, with no word of who asked, and keeps commands and files. On Hermes so does one with no `origin`. So does anything else a command left behind. Look through the automations once, and delete what is not yours.
- **Hermes**: a messaging gateway that does not restart, or is still finishing a turn, keeps the old guard, and contacts the tools. The log says so, the notice waits, and it is tried again every 30 minutes; the limit counts within a minute of the old process's end. One started by hand is a background process of ClawBox's web server after its restart, and ends when that is restarted; `hermes gateway install` makes it a service.
- **Hermes**: a guard somebody takes off `plugins.enabled`, or puts on `plugins.disabled`, limits nobody. ClawBox leaves that choice, writes it to the log and sends no notice; `hermes plugins enable clawbox_staff_guard` puts the limit back within a minute.
- **Both**: `/update`, the code under an e-mail draft and a Coding Agent decision's buttons are answered by ClawBox for everybody on the approved Telegram list, as before. None of them gives a shell or a file.
- **Both**: a box whose first and only approved contact is not its owner has them on record as the owner. Settings has no switch for the owner; the records above are where it is changed.
- An allowed contact is trusted with everything the owner's assistant can do on the box. There is no "files but no commands".
