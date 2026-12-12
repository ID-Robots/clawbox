# ClawBox 4.5.0

Previous release: v4.4.2, 5 December 2026. 281 commits.

4.5.0 makes ClawBox at home on a phone: apps open full screen, a swipe goes
back, Recents switches between open apps, and the home screen has pages of
its own. On OpenClaw, one Claude sign-in now serves both the chat and the
Coding Agent. Ask the assistant for an app and it makes a real one on the
desktop, or starts the Coding Agent for a bigger one. ClawKeep checks the box
once a day and fixes only what you allow. On the OpenClaw edition the
assistant moves to OpenClaw 2026.12.6, and on the Hermes edition to Hermes
Agent v1.0.0. Both moves are one-way: see Before you update. After the update
the desktop shows a **What's new in 4.5** card.

## Highlights

- **ClawBox on your phone.** On a phone, apps open full screen. Swipe in from
  the edge to go back, swipe up from the bottom to go home, and swipe up and
  hold for Recents, one card per open app. Held upright, the home screen shows
  your apps on pages you swipe through, and you can drag an icon to any free
  spot.
- **One Claude sign-in for the whole box.** On OpenClaw, a Claude sign-in for
  the chat in Settings → AI Models → Anthropic now serves the Coding Agent
  too. The chat and the Coding Agent use the same account, with no second
  sign-in and no Connect Anthropic step.
- **Make me an app.** Ask the assistant for an app and it makes a real one on
  the desktop. For a bigger app it starts a Coding Agent run and tells you
  its run id. Scripts, commands and questions still get a plain answer.
- **A daily security check in ClawKeep.** Once a day ClawKeep looks for
  security updates, open ports, a missing firewall and, on OpenClaw, an
  assistant that is stuck, and shows what it found on a Security scan card.
  It fixes things only when you switch on Enable auto fixes.

## New features

### ClawBox on your phone

- On a screen narrower than a tablet, apps open full screen, without a title
  bar. A wider screen looks as before.
- Swipe in from the left or right edge to go **Back**. Swipe up on the handle
  at the bottom to go **Home**, or swipe up and hold to open **Recents**: one
  card per open app, newest first. Tap a card to switch to it, or swipe it up
  to close it. Every gesture also has a button in the bottom bar.
- Long-press an icon and drag it to any free spot, or onto another icon to
  swap the two. The phone keeps its own arrangement, in that browser, and
  leaves the desktop's as it is. **Reset positions** clears it.
- Held upright, the home screen shows every app on pages you swipe through,
  with dots above the bar to jump to a page. There is no launcher button
  there. If you closed the chat, the next visit opens on the home screen;
  open the chat again to make it come first.
- In the chat box the microphone is a plain outline, and **Send** turns
  orange only when there is something to send.
- **Home** and **Recents** keep an unsaved edit in Files: the draft, the
  folder and the scroll position come back. A Delete you had not confirmed
  is cancelled, and a playing preview pauses, while Files is out of sight.
  Turning the phone sideways still reloads open windows.

### One Claude sign-in for the whole box

- On OpenClaw, signing in with Claude for the chat in **Settings → AI Models →
  Anthropic** adds the account to the box's list of Anthropic accounts, puts
  the chat on it and connects Anthropic for the Coding Agent. **Connect
  Anthropic** in the Coding Agent's settings is no longer needed.
- When the account is already on the list, the same place offers **Use … for
  the chat**, with no new sign-in. A chat on another provider never moves to
  Claude by itself.
- The newest sign-in goes to the top of the list and becomes the account in
  use. A Claude model the box does not know is refused before anything is
  saved, and the sign-in is kept so you can choose again.
- The list's **Last swap** line shows how a swap ended, including one still
  waiting for the assistant to restart.
- A box that signed in for the chat before 4.5.0 keeps that sign-in as it
  is. Sign in once more, for the chat or on the accounts card, to put the
  account on the list.
- On Hermes nothing changes: the chat's Claude sign-in stays Hermes's own,
  and the Coding Agent's list needs a sign-in of its own.

### Make me an app

- Ask the assistant for an app and it makes one on the desktop with
  ClawBox's app tools, instead of a folder of scripts in its own workspace.
- A bigger app starts a Coding Agent run, and the assistant tells you its
  run id. Scripts, commands and questions still get a plain answer.
- On both editions. A vague request can still take another route to an app
  on the desktop. With the Coding Agent switched off, the assistant may build
  a bigger app on the desktop instead. On Hermes, while the chat runs on the
  box's own model, the assistant does not get this rule.

### Security scan in ClawKeep

- ClawKeep has a **Security scan** card. Once a day, at a time that varies,
  it checks for pending updates and how many are security updates, which
  ports listen and which the network can reach, and whether a firewall is
  on. On OpenClaw it also checks whether the assistant's gateway is stuck.
  **Scan now** runs it at once. The checks only read and report.
- A scan also clears the box account's files older than 7 days from the
  Trash, the thumbnail cache and the top of the temporary folder, and says
  how much space it freed.
- **Enable auto fixes**, off until you switch it on, lets a scan install
  security updates only, never the graphics, kernel or boot packages, and
  repair a stuck OpenClaw gateway. Without it, **Repair now** runs the same
  repair when you choose to.
- **Explain the findings with AI**, off until you switch it on, sends the
  findings to one AI for a short risk summary and advice. The card says
  which AI reads them and what is sent. It never runs commands.
- A scan never changes firewall rules, ports or services, never reboots the
  box, and does not touch ClawKeep backups. On Hermes the card says that
  repair is not available there.

## Improvements

### The assistant

- On the OpenClaw edition, OpenClaw is updated to 2026.12.6. On the Hermes
  edition, Hermes Agent is updated to v1.0.0.
- On OpenClaw, the assistant's gateway grows in memory more slowly, and it
  closes tool connections of chats left idle for 15 minutes. An old chat can
  still use ClawBox's tools.
- On OpenClaw, when memory runs short and nobody has used the box for 30
  minutes, the box restarts the assistant's gateway by itself, at most once
  every 12 hours. It never does so during a chat reply, a scheduled job that
  runs or is about to, or a coding run.

### Chat

- When the assistant's answer holds a shell command, the chat shows it on a
  card with **Copy**, **Open in Terminal** and **Run**. Open in Terminal types
  the command into a new Terminal without running it; there is no Run for a
  `sudo` command.
- Addresses written without `https://`, such as `example.com/help`, are links
  in the chat and the Coding Agent. File names and email addresses stay
  plain text.
- While the chat runs on the box's own model, it says that this model works
  with a short set of tools and no skills, and that a cloud model has the
  full set. The full-page chat says so too.

### Coding Agent

- **Coding teams at once** (1 to 4, 1 unless you change it) and **Teams per
  project** in the Coding Agent's settings let several teams work at the
  same time. With several teams per project, a second team on a git project
  works in a copy of the project on a branch of its own. On battery, one
  team works at a time.
- **+ New app** has an optional **Stack** field, such as Vue or plain JS.
  Left empty, the planner chooses as before.
- Each copy of a project a team or run works in gets its own `node_modules`,
  so an install there no longer rewrites the project's own lock file.

### Store

- On OpenClaw, the Store lists plugins as well as skills, with a filter for
  each, and shows how often each was downloaded. Plugins install and
  uninstall from the Store. **Show all** adds items nobody has checked, and
  says so.

### Desktop and apps

- The Screenshot app captures app windows and the PDF viewer outside kiosk
  mode, instead of showing them as tiles or leaving them blank.
- The Google Chrome icon is shown only where it opens Chrome on the box's own
  screen, not where it only opened Google in a new tab.
- A new or empty Prime Radiant wiki starts with six pages about ClawBox and
  getting help. A page you delete does not come back.
- **Settings → About** has a **Star ClawBox on GitHub** link, and so does the
  last screen of setup.
- While an update installs, its What's new panel can play a short clip of a
  highlight when the release notes carry one, and shows a still picture when
  the browser asks for less motion.

### Updates and backups

- On OpenClaw, after an update has checked that the assistant runs on the
  updated data, the copies the update kept for a rollback are removed, so
  they no longer fill the disk or every ClawKeep backup.
- ClawKeep backups leave those copies out. When the backup account is full,
  ClawKeep first removes old unlocked snapshots beyond the number you keep,
  then tries again, and says how many it removed.

## Fixes

### Security

- An app on the desktop answers only requests that carry the owner's
  sign-in. Before, anyone who could reach the box could call an app's own
  API without signing in. Apps open with a short-lived pass in their
  address, and an app whose pass ran out opens again by itself.
- An app's pass no longer reaches another site, a downloaded file or the
  page's visible text, and app pictures and styles that failed to load with
  a 401 load again.

### Coding Agent

- A coding team task is no longer rejected because a read-only search in a
  folder with square brackets in its name, such as `[locale]`, was refused.
- Coding runs in a project with many earlier runs no longer all fail before
  their first turn with `spawn E2BIG`.

### Updates and Local AI

- **Back up and switch anyway** to a branch with an older OpenClaw finishes,
  with the assistant running, instead of leaving it stopped.
- The box's own chat model server no longer fails to rebuild on every update
  with `llamacpp-not-rebuilt`.

### Other fixes

- On Hermes, an email skill you turned on stays on after a restart.
- On OpenClaw with ClawBox AI, OpenClaw's own usage page no longer shows a
  false "DeepSeek — HTTP 401" row. ClawBox AI usage is in **Settings →
  Providers**.
- In **Settings → Harness**, the OpenClaw and Hermes tiles sit one above the
  other at every window width, so their badges and buttons no longer spill.

## Before you update

- Upgrade from 4.4.2, or from 4.4.1 and earlier, in **Settings → System
  Update**, or over SSH by running `sudo bash install.sh` in the ClawBox
  checkout. On the Hermes edition System Update is the only route.
- A box offers 4.5.0 once 4.5.0 reaches the branch the box follows: the branch
  set for it, else the branch it is checked out on, else `main`, the release
  channel. On `main` the update is offered by its release name, `v4.5.0`. A
  ClawBox Workstation follows its own `workstation` channel.
- Your data is preserved, and the edition lock is untouched.
- On the OpenClaw edition, OpenClaw is updated to 2026.12.6, from the
  2026.12.2 that 4.4.2 installed, and with it the assistant's data moves to
  the newer format 2026.12.6 uses. Your data is preserved. The move is
  one-way: after the update an older OpenClaw core cannot open the data any
  more, so the box cannot go back to 4.4.2 or an earlier release afterwards.
  A box updating from 4.4.1 moves straight from 2026.11.12 to 2026.12.6, and
  one updating from 4.4.0 straight from 2026.11.5. A box on an older release
  moves straight to 2026.12.6 from the OpenClaw version it runs.
- On the Hermes edition, Hermes Agent is updated from v0.23.6 to v1.0.0, and
  its data moves to the format v1.0.0 uses. Your chats and automations carry
  on. This move is one-way too: a switch back to a release with an older
  Hermes Agent is refused, and nothing changes.
- After the update Hermes asks "Help improve Hermes?" once more. The Hermes
  dashboard says on every page that Hermes is retiring it; you can close
  that notice. Hermes's commands include /loop and /resume, and
  /heartbeat is gone. An automation due while the update runs fails that
  once; the next runs go ahead.
- If you later switch the box to a branch with an older OpenClaw or Hermes
  Agent, System Update refuses it. On OpenClaw, **Back up and switch anyway**
  goes ahead, and whatever the older version cannot open is set aside in
  that backup.
- A box updating from 4.4.1 or earlier also makes the changes listed under
  Before you update in RELEASE-NOTES-4.4.2.md, and from 4.4.0 or earlier
  those in RELEASE-NOTES-4.4.1.md, and from 4.3 or earlier those in
  RELEASE-NOTES-4.4.0.md.

## Breaking changes

- An app that builds its own `/apps/<id>/` addresses at run time, out of
  pieces, is refused with a 401. Use relative addresses, or the app's base
  path from its build, instead.
- On OpenClaw, the Store sorts by **Popular** (most downloaded) or **Name**.
  The rating sort and the stars are gone.
- A dismissal of the 4.4 card is kept but no longer hides anything, and a tab
  still showing the 4.4 card cannot dismiss the 4.5 one.
