# ClawBox 4.4.1

Previous release: v4.4.0, 28 November 2026. 73 commits.

4.4.1 adds Clawdle, a canvas you and the assistant draw on together. The
assistant asks for your decisions on a card, and you can choose which browser
the assistant uses, and which profile it opens with, Google Chrome included.
Prime Radiant can write its pages with your own Anthropic account. On the
OpenClaw edition the assistant moves to OpenClaw 2026.11.12, a one-way move:
see Before you update. Telegram messages, sign-ins on a box with several
agents, Settings → Voice and ClawBox Vault get fixes.

## Important

- **"OpenClaw update failed (abandoned)" is an old record, not a fault.** On
  the OpenClaw edition, an assistant asked to update OpenClaw could start
  OpenClaw's own updater. On a box with a lot of chat history that updater can
  get stuck and has to be stopped, and it leaves a record behind: in the
  Terminal, `openclaw update status` says "OpenClaw update failed: abandoned"
  and `openclaw doctor` lists an abandoned update. The record is all that is
  left of it. Your box is fine and runs the OpenClaw version ClawBox installed
  for it, and this update brings that version to 2026.11.12. Once it has (or
  if the box already runs 2026.11.12), the update clears the record with
  OpenClaw's own repair command. If the record cannot be cleared it stays, and
  it is still harmless.
- **OpenClaw is updated only through a ClawBox update, in Settings → System
  Update.** That update installs the OpenClaw version that was tested with
  your ClawBox release. When you ask the assistant to update OpenClaw, it now
  offers that update, which you confirm, instead of running OpenClaw's own
  updater.

## Highlights

- **Clawdle, a canvas you share with the assistant.** A new desktop app where
  you and the assistant work on one page together, live: a sketch, a diagram,
  a picture to mark up. The assistant can draw on it and show it to you in the
  chat, and Screenshot's Edit and Files' Annotate open their picture in it.
- **The assistant asks on a card.** On OpenClaw, when the assistant needs a
  decision only you can make, it asks on a card of choices instead of in a
  paragraph. On Hermes, its questions show as a card again. The desktop Chat
  app shows these cards too.
- **Choose the browser the assistant uses.** Agent Browser's settings choose
  which browser opens on the box's screen, Google Chrome included, and which
  profile it opens with, so the assistant can work in a browser you are
  already signed in to. Google Chrome can be installed from there.
- **Prime Radiant on your own Anthropic account.** Prime Radiant can write its
  pages with a Claude model, on an Anthropic API key you saved for the Coding
  Agent, billed by Anthropic instead of counted against your ClawBox AI
  allowance. Its Map can show fewer pages, stop turning and fill the window.

## New features

### Clawdle

- **Clawdle** is a new app on the desktop: one canvas that you and the
  assistant edit together, and every change shows at once in every window
  that has it open. It has a pen, a highlighter, lines, arrows, shapes, text,
  callouts, numbered steps, emoji stamps, blur and pixelate, crop and
  pictures, with one undo history for you and the assistant.
- The assistant can draw on the canvas, add pictures, including one it
  generates, and show the canvas in the chat as a card that opens it.
- Screenshot's **Edit** and Files' **Annotate** open their picture in Clawdle.
  A picture marked up there is downloaded or copied from Clawdle; it is no
  longer saved into Files' Screenshots folder from the editor. A capture
  itself can still be saved there, and the assistant can save a canvas there.
- A canvas can be downloaded as PNG or JPG, copied, sent into the chat with
  **Ask about this canvas in the chat**, or used as the idea for a new app.
  The Coding Agent's new app planner can attach a canvas, open a new one to
  sketch on, or have ClawBox AI draw a picture onto one.

### The assistant asks on a card

- On OpenClaw, when the assistant needs a decision only you can make, it asks
  on one question card: up to three questions, each with a few choices and
  the one it recommends first. It keeps these cards for real decisions and
  does not use them to ask for a go-ahead.
- On Hermes, the assistant's questions show as a card again. With the current
  Hermes Agent they did not appear, and the assistant went on without an
  answer.
- The desktop Chat app shows the assistant's question cards on both editions,
  also after a reload while the assistant waits for your answer.

### Agent Browser and Google Chrome

- Agent Browser's settings have a **Browser** section. Choose which browser
  opens on the box's screen: ClawBox's Chromium, the default, Google Chrome,
  or another Chromium build on the box. Under **Session**, choose which
  profile it opens with: ClawBox's own, a browser profile already on the box
  with its sign-ins, or a folder of your own. The assistant uses the same
  browser. A choice takes effect the next time the browser starts, or at once
  with **Restart the browser now**.
- **Install Google Chrome** installs Chrome from Google's own repository where
  Google publishes a Linux build for the box's processor; elsewhere the
  settings say so.
- ClawBox Vault's icon is pinned to the browser's toolbar. Google Chrome does
  not load extensions it is handed at start, so the settings show the three
  steps to load ClawBox Vault into it once by hand.
- Google Chrome's own default profile is listed but cannot be chosen: Chrome
  does not let the assistant control it.
- The **Google Chrome** icon is on every desktop now. On a PC's own screen, in
  the ClawBox desktop session and now in its kiosk too, it opens your own
  Chrome as a window. Everywhere else, such as a Jetson or the desktop opened
  on your laptop or phone, it is a link that opens Google in a new browser
  tab.

### Prime Radiant

- In Prime Radiant's settings, **Model that writes the pages** can be
  **Anthropic (your own account)**, with the Claude model you choose. It uses
  an Anthropic API key saved among the Coding Agent's Anthropic accounts, and
  those calls are billed by Anthropic instead of counted against your ClawBox
  AI allowance. **Automatic** stays the default.
- The **Map** has a slider for how many pages it shows, the most connected
  first, a button that starts and stops its slow turn, and a focus mode that
  gives the map the whole window (Esc leaves it). Verified pages and the page
  you picked always show. The browser remembers the slider and the turn.
- A **Memory** section in Prime Radiant's settings can keep page details, page
  text and the search index in memory, so a large wiki answers faster. Each
  switch is off by default and shows how much memory it holds.

### Memory Shard

- **Keep the index in RAM**, in Memory Shard's settings, keeps the index files
  in the system's memory so a memory search does not wait on the disk. It is
  off by default. It is refused when the index is more than half of the free
  memory, and switches itself off if the index grows past that.

### Chat

- On OpenClaw, a YouTube video the assistant embeds in a reply shows as a card
  with **Play** and **Open on YouTube** instead of a line of code, and the
  video loads only when you press Play. Another https page shows as a link,
  and an OpenClaw canvas document as a card with its title. Read aloud, an
  embed is just its title, not the code.

## Improvements

### The assistant

- On the OpenClaw edition, OpenClaw is updated to 2026.11.12. Hermes Agent
  stays at v0.23.3.

### Updates

- On a ClawBox device, an update spends about 15 seconds less enabling the
  box's services, and its log no longer lists 246 harmless warnings from the
  app build.

### ClawBox Vault

- In the box's browser, where ClawBox Vault is the password manager, Chrome's
  own "Save password?" bubble and its leaked-password warning no longer show
  beside the Vault's bar. A browser without the Vault keeps Chrome's own
  password manager.

### Security

- ClawBox refuses a change sent from another website's page, such as the page
  of another ClawBox reached through its remote access address, even while
  you are signed in. This covers the hotspot, the update branch, the External
  engine and many other settings. ClawBox's own pages work as before.

## Fixes

### Chat

- On OpenClaw, a picture, recording or video in one of the assistant's replies
  stays in the chat after the chat refreshes, after a reload and in a reopened
  chat.
- On OpenClaw, the reasoning level you chose holds after a page reload or an
  assistant restart. Before, the assistant could run with reasoning off while
  the picker showed High.
- On Hermes in organisation mode, a member of staff who reaches the chat limit
  sees the limit notice; it used to vanish at once.
- For a member of staff on an address that is not secure, the voice input
  notice asks them to get the Remote Access link from the owner, instead of
  sending them to a Settings page they do not have.

### Telegram

- On OpenClaw, a Telegram message, a photo or a voice note above all, is no
  longer lost when something else on the box wrote into the same chat just
  before it. A lost message also held up the ones after it.

### Sign-ins and providers

- On OpenClaw with more than one agent, connecting ClawBox AI, saving a
  provider's key, signing in to xAI and signing out of a provider no longer
  fail.
- When connecting ClawBox AI fails because of something on the box, the
  message says the box could not save the sign-in, instead of blaming your
  account or token, and gives a reference for support. While it connects, the
  progress rows follow what the box is doing instead of running ahead.
- On OpenClaw, a provider whose API key is kept outside OpenClaw's settings,
  for example in a key file, shows as connected, and its models are offered in
  the chat's model picker.
- A Free ClawBox AI account with no verified payment card gets a clear
  message on the box: "Free ClawBox AI needs a verified payment card in your
  ClawBox portal. Nothing is charged.", with a link to the portal. It shows
  when you connect ClawBox AI, when you link a subscription and in the chat,
  on both editions and in every language of the box, instead of a sign-in
  that never finishes or a general billing error.

### Settings

- On OpenClaw, **Settings → Voice** no longer stays on "Saving…", with every
  control disabled, for up to half a minute after a voice change on a busy
  box.
- **Settings → Local AI → External engine → Test** checks the API key too, so
  a wrong key fails the test on an engine that lists its models without one,
  such as llama.cpp's server.
- On a PC with an NVIDIA graphics card, **Settings → System** shows the GPU's
  load instead of 0%, and a temperature where it showed none. A box with no
  GPU reading leaves the GPU row out instead of showing 0%.

### ClawBox Vault

- With the Vault app open, a login saved from the browser's Vault bar or by
  the assistant shows in **Entries** right away. Before, the list said
  "0 entries" until a search, a lock or a reopen.

### Desktop and apps

- In kiosk mode, a screenshot the owner takes shows app windows as they are
  on screen, instead of drawing them as striped "Not captured" tiles.
- In monitor mode with several monitors, the sign-in screen is drawn on the
  main monitor instead of across the seam between two.
- A Terminal left idle over remote access no longer disconnects and
  reconnects every two minutes.
- On OpenClaw, when the assistant installs a Store app that cannot run on
  your box, it no longer reports the app as installed: the install fails.
- Uninstalling a Store app right after its install failed no longer fails.
- A Store app made to open in a normal browser window, outside the desktop's
  frame, opens that way, also after the box restarts.

### Prime Radiant

- When the nightly pass cannot search the wiki for a golden question, for
  example while the embedding model is down, that question is left out of the
  accuracy score instead of being counted as answered wrong.

## Before you update

- Upgrade from 4.4.0, or from 4.3.x and earlier, in **Settings → System
  Update**, or over SSH by running `sudo bash install.sh` in the ClawBox
  checkout. On the Hermes edition System Update is the only route.
- A box offers 4.4.1 once 4.4.1 reaches the branch the box follows: the branch
  set for it, else the branch it is checked out on, else `main`, the release
  channel. On `main` the update is offered by its release name, `v4.4.1`. A
  ClawBox Workstation follows its own `workstation` channel.
- Your data is preserved, and the edition lock is untouched.
- On the OpenClaw edition, OpenClaw is updated to 2026.11.12, from the
  2026.11.5 that 4.4.0 installed, and with it the assistant's data moves to the
  newer format 2026.11.12 uses. Your data is preserved. The move is one-way:
  after the update an older OpenClaw core cannot open the data any more, so the
  box cannot go back to 4.4.0 or an earlier release afterwards. A box updating
  from 4.3 moves straight from 2026.10.9 to 2026.11.12. A box on an older
  release moves straight to 2026.11.12 from the OpenClaw version it runs.
- A box updating from 4.3 or earlier also makes the changes listed under
  Before you update in RELEASE-NOTES-4.4.0.md.

## Breaking changes

- On OpenClaw, asking the assistant to update OpenClaw offers a ClawBox update
  instead of running OpenClaw's own updater (see Important).
- A screenshot or picture marked up in Clawdle is downloaded or copied from
  there; the editor no longer saves it into Files' Screenshots folder.
- 4.4.1 is on the 4.4 line: a box that closed the **What's new in 4.4** card is
  not shown it again.
