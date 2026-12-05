# ClawBox 4.4.2

Previous release: v4.4.1, 3 December 2026. 15 commits.

4.4.2 records the screen, with a switch for the microphone, and a Permanent
public link to an app keeps its address when the box restarts. An update no
longer stops when an OpenClaw plugin you added is missing a part it needs on
your box, and on OpenClaw it waits for the assistant's running work before it
stops the assistant. Each chat shows only the coding runs started from it, and
finished cards fold to one line. Whisper speech-to-text installs on the GPU again. On
the OpenClaw edition the assistant moves to OpenClaw 2026.12.2, a one-way
move: see Before you update. Hermes Agent moves to v0.23.6.

## Important

- **Whisper installed since 10 November may be running on the processor.**
  On a ClawBox device, Whisper speech-to-text installed from 10 November 2026
  on was built without the graphics chip, so it transcribes more slowly, while
  Settings shows it as installed. 4.4.2 fixes new installs, but the update
  does not reinstall a Whisper that is already there. To move it onto the
  GPU, open **Settings → Local AI**, uninstall the speech-to-text engine from
  its menu, then install it again.

## Highlights

- **Record the screen.** The Screenshot app has a Record button, with a
  Microphone switch that is off until you turn it on. A timer and Stop stay on
  the desktop while it records, and recordings are saved in Files, in a
  Recordings folder.
- **Public links that keep their address.** A Permanent public link to an app
  keeps the same address when the box restarts, as long as Remote Access is
  on. Without Remote Access the address still changes, and the link dialog says so.
- **Updates get past a broken plugin.** An update no longer stops with the
  assistant down when an OpenClaw plugin you added is missing a part it needs
  on your box. The update puts the part back, or turns the plugin off and
  tells you which.
- **Each chat shows its own coding runs.** A chat shows only the coding runs
  and teams started from it. A finished run card folds to one line, and the
  arrow opens it again. An answered question card folds to one line too.

## New features

### Screen recording

- The Screenshot app has a **Record** button beside **Full screen** and
  **Region**. It asks the browser which screen, window or tab to share and
  records it as a video of at most 1080p and 30 frames a second.
- A **Microphone** switch, off by default and remembered, adds the
  microphone to the recording. With it off, the video has no sound at all.
  The microphone is used only while the recording runs.
- While it records, the desktop shows a timer and **Stop**, also with the
  Screenshot app closed or minimised. A recording that reaches its length or
  size limit, or ends because sharing stopped, keeps what was recorded.
- Recordings are saved in a **Recordings** folder in Files. The app lists the
  latest ones, to play, download or delete.
- Recording needs a secure (https) connection: record on the box's own screen,
  or open the box through its Remote Access address. Elsewhere the app says
  why it cannot record and what to do.

### Public links

- A **Permanent** public link to an app keeps the same address when the box
  or its tunnel restarts, as long as Remote Access is on. The link dialog and
  the app icon's menu say so. Without Remote Access, the address still
  changes when the box restarts, as before. Temporary links are unchanged.
  The box's access log leaves out the link's access key.

### Chat and coding runs

- Each chat shows only the coding runs and coding teams started from it,
  each chat tab its own. Before, every chat showed the cards of every run on
  the box. A run started in the Coding Agent app or by a scheduled job shows
  in the Coding Agent app, not in a chat.
- A finished, failed or refused run card folds to one line with its status,
  its time, its pull request and the reason. The arrow opens the whole card
  again. A failed run card leaves the chat once a newer run in that chat
  takes the task up again.
- An answered question card folds to one line, "✓ Answered: …", as soon as
  you answer, on both editions.

### Updates wait for running work

- On OpenClaw, an update that has to stop the assistant first waits for the
  work the assistant is still doing, such as a chat reply or a coding run, up
  to 15 minutes each time it stops it. The update screen says "Waiting for N
  agent runs…" with the time left, and **Update anyway** stops waiting. Then
  OpenClaw gets up to 5 minutes to wind down cleanly before it is stopped.
- When you start an update while the assistant is busy, **System Update**
  offers **Wait until done** beside Cancel and **Update anyway**: the box
  checks again every 15 seconds and starts the update by itself once the work
  is done.
- If the wait runs out, the update goes on and leaves a notice that it did.

## Improvements

### The assistant

- On the OpenClaw edition, OpenClaw is updated to 2026.12.2. On the Hermes
  edition, Hermes Agent is updated to v0.23.6.

### Chat

- The chat checks on coding runs less often while nothing changes, and not at
  all while its browser tab is hidden. On Hermes, the chat also re-reads the
  conversation less often while it stands still.

## Fixes

### Updates

- On OpenClaw, an update no longer ends with the assistant stopped because
  an OpenClaw plugin you added is missing a part it needs on your box. The
  update installs the missing part first. If OpenClaw still cannot finish,
  the update turns that plugin off, finishes, and names the plugin: turn it
  back on after the next update that moves OpenClaw.
- On OpenClaw, an update that moves OpenClaw to a newer version no longer
  fails when OpenClaw asks for its own repair step first, as it can with the
  Codex plugin set up. The update runs that repair and carries on.
- A box on which OpenClaw's own updater had already installed OpenClaw
  2026.12.2 can take ClawBox updates again. Before, every update stopped
  because it would not move OpenClaw back to an older version.
- On a PC that runs ClawBox with the x64 desktop integration package, an
  update applies ClawBox's own fixes to OpenClaw, among them 4.4.1's fix for
  lost Telegram messages, and restarts the assistant so they take effect. A
  PC that already has the package gets this once the package is built and
  installed again.

### Speech to text

- On a ClawBox device, installing Whisper speech-to-text builds it for the
  GPU again, so it transcribes on the graphics chip instead of the
  processor. A Whisper installed since 10 November needs a reinstall (see
  Important).

### Sign-ins and providers

- On OpenClaw, when you have both an OpenAI API key and a ChatGPT sign-in,
  the OpenAI row in **Settings → Providers** says which one the chat uses,
  when the box can tell: "Connected · using API key" or "Connected · using
  ChatGPT sign-in". Before, it only said "Connected".

### Coding Agent

- When a coding team's planner turns a plan into one ordinary run, that run
  uses the account, model and effort set for **Workers** in **Models per team
  role**, instead of the provider's default model.

### Desktop and apps

- **X** closes a window snapped to one side of the screen on the first click.
  Before, the first click un-snapped the window, and beside the docked chat
  it could end up partly behind the chat. **Minimize** keeps a snapped window
  snapped.
- A public link is no longer given an address that leads nowhere when the
  box could not open the link's tunnel at start.

## Before you update

- Upgrade from 4.4.1, or from 4.4.0 and earlier, in **Settings → System
  Update**, or over SSH by running `sudo bash install.sh` in the ClawBox
  checkout. On the Hermes edition System Update is the only route.
- A box offers 4.4.2 once 4.4.2 reaches the branch the box follows: the branch
  set for it, else the branch it is checked out on, else `main`, the release
  channel. On `main` the update is offered by its release name, `v4.4.2`. A
  ClawBox Workstation follows its own `workstation` channel.
- Your data is preserved, and the edition lock is untouched.
- On the OpenClaw edition, OpenClaw is updated to 2026.12.2, from the
  2026.11.12 that 4.4.1 installed, and with it the assistant's data moves to
  the newer format 2026.12.2 uses. Your data is preserved. The move is
  one-way: after the update an older OpenClaw core cannot open the data any
  more, so the box cannot go back to 4.4.1 or an earlier release afterwards.
  A box updating from 4.4.0 moves straight from 2026.11.5 to 2026.12.2, and
  one updating from 4.3 straight from 2026.10.9. A box on an older release
  moves straight to 2026.12.2 from the OpenClaw version it runs.
- A box updating from 4.4.0 or earlier also makes the changes listed under
  Before you update in RELEASE-NOTES-4.4.1.md, and from 4.3 or earlier those
  in RELEASE-NOTES-4.4.0.md.

## Breaking changes

- A chat shows only the coding runs started from it. A run started in the
  Coding Agent app or by a scheduled job no longer shows in any chat; follow
  it in the Coding Agent app.
- An update can turn off an OpenClaw plugin that cannot load on your box, so
  that OpenClaw can finish updating. It names the plugin.
- 4.4.2 is on the 4.4 line: a box that closed the **What's new in 4.4** card is
  not shown it again.
