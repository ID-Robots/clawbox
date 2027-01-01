# ClawBox 4.6.0

Previous release: v4.5.1, 16 December 2026. 2436 commits.

4.6.0 gives ClawBox a new look, dark or light, and Settings in a new order
with a search. You can call your assistant from the chat and talk, install a
ready assistant for one kind of work, and pair your phone by scanning a code.
Larger coding runs are now checked by a separate checker before they count as
finished. On the OpenClaw edition the assistant moves to OpenClaw 2026.12.22,
and on the Hermes edition to Hermes Agent v1.1.2. Both moves are one-way: see
Before you update. After the update the desktop shows a **What's new in 4.6**
card.

## Highlights

- **A new look, dark or light.** ClawBox has a new look on every box:
  Anthropomorphic is near-black and the default, Open Air is light. Choose in
  Settings → Look and language, and the desktop, the apps and the chat follow
  at once. Settings is sorted by what you want to do and has a search, and
  Health says in plain words how the box is doing.
  ![A new look, dark or light](https://docs.clawbox.com/whats-new/4.6.0/look.mp4) ![](https://docs.clawbox.com/whats-new/4.6.0/look.webp)
- **Call your assistant.** Press the call button beside the microphone in the
  chat and talk. The assistant answers out loud and can work on the box during
  the call, on OpenClaw and on Hermes. Two switches, both off at first, let the
  assistant call you and let you start a call by saying Hey Mycroft.
  ![Call your assistant](https://docs.clawbox.com/whats-new/4.6.0/call.mp4) ![](https://docs.clawbox.com/whats-new/4.6.0/call.webp)
- **Read along while it talks.** In a live call, what the assistant says appears
  in the chat while it says it, with the part it is at highlighted. So you can
  read along, or look back at a name or a time. Afterwards the Call ended card
  keeps the transcript. Live calls need OpenClaw with a ChatGPT sign-in, or a
  ClawBox AI account that offers them.
  ![Read along while it talks](https://docs.clawbox.com/whats-new/4.6.0/live-words.mp4) ![](https://docs.clawbox.com/whats-new/4.6.0/live-words.webp)
- **Ready assistants, one click to install.** Agent roles in the store are
  ready assistants for one kind of work: customer support, inbox triage,
  research, bookkeeping help, meeting notes and ten more. Install one and chat
  with it in its own tab. Your own assistant stays as it is.
  ![Ready assistants, one click to install](https://docs.clawbox.com/whats-new/4.6.0/roles.mp4) ![](https://docs.clawbox.com/whats-new/4.6.0/roles.webp)
- **Your phone, paired with a scan.** Scan a code in Settings → From anywhere
  and ClawBox opens on your phone, signed in as you. The phone stays signed in
  while you use it, and can tell you when the Coding Agent needs you or has
  finished. You can take it off the list at any time.
  ![Your phone, paired with a scan](https://docs.clawbox.com/whats-new/4.6.0/phone.mp4) ![](https://docs.clawbox.com/whats-new/4.6.0/phone.webp)
- **A desktop of your own.** Live wallpaper puts a slowly moving scene behind
  the icons: one of ten, or one your AI makes from your description. It is off
  until you choose one in Settings → Look and language. Right-click an icon and
  choose Change icon, and ClawBox AI draws a new one from your description.
  Restore original icon brings the old one back.
  ![A desktop of your own](https://docs.clawbox.com/whats-new/4.6.0/desktop.mp4) ![](https://docs.clawbox.com/whats-new/4.6.0/desktop.webp)
- **Coding runs that check their own work.** After a larger coding run, a
  separate checker goes through what you asked for and sends back what fails.
  The Coding Agent opens on what runs now, a project is one conversation with
  an overview, and when a run is stuck the assistant helps first and asks you
  last.
  ![Coding runs that check their own work](https://docs.clawbox.com/whats-new/4.6.0/coding-agent.mp4) ![](https://docs.clawbox.com/whats-new/4.6.0/coding-agent.webp)

## New features

### A new look

- **Settings → Look and language → Theme** has **Anthropomorphic** (dark, the
  default) and **Open Air** (light). Each person on the box keeps their own
  choice, and the sign-in page and ClawBox Vault follow it.
- Settings opens on **Home**, which says what needs you and what to do about
  it. The pages have new names: **Providers** is now **AI**, **System Update**
  is **Updates**, **Remote Control** is **From anywhere**, **Channels** is
  **Chat apps and email**, and **Users** is **People**.
- A warning on **Home** or **Health** has a **Fix** button that sends it, with
  its figures, to the assistant.
- **Live wallpaper** puts a slowly moving scene behind the icons: one of
  ten, or one your AI makes from your description. It is off until you choose
  one.
- **Change icon**, in an icon's right-click menu, has ClawBox AI draw a new icon
  from your description. **Restore original icon** brings the old one back.

### Calls

- On OpenClaw with a ChatGPT sign-in the call is live: you can interrupt it by
  talking, and what the assistant says appears in the chat while it says it.
  The same goes, on Hermes too, for a ClawBox AI account that offers live calls.
  Otherwise it is a simple call through the box's own voice input and spoken
  replies, which is a little slower.
- A call needs a page where the browser allows the microphone: the box's Remote
  Access address, or the box's own screen with a USB microphone.
- Every user of the box can call, in their own chat. A user's live call runs on
  the box's own ChatGPT or ClawBox AI sign-in. Staff on an organisation box have
  no calls.
- Say "close the call" to hang up. Afterwards a **Call ended** card in the chat
  has the length and the transcript.
- Press **Pause** in a call, or say "pause", and carry on with **Continue**.
  Nothing is said or heard meanwhile, and work you asked for goes on. A call
  pauses by itself after 5 minutes without a word from you; **Settings → Voice →
  Calls** changes that. A pause of 30 minutes ends the call. With **Wake phrase**
  on, the browser still listens for the phrase, which also continues the call.
- **Louder** in a call raises the assistant's voice, for when it is too quiet
  with the volume all the way up. One tap turns it on or off, and the browser
  remembers it for the next calls.
- **Share screen** in a call lets the assistant look at a screen, a window or a
  tab when you ask about it. **Stop** is there for as long as you share. Each
  look is one picture for the model your box uses for pictures, and the box does
  not keep it. The button needs the box's Remote Access address or the box's own
  screen, and most phone browsers cannot share a screen.
- **Let the assistant call you** and **Wake phrase** are in **Settings → Voice →
  Calls**. You choose what the assistant may call about, how often, and the
  quiet hours. A ring reaches the ClawBox pages you have open, not a locked
  phone. The wake phrase is heard in the browser, and nothing is sent anywhere
  before the call starts.

### Agent roles

- 15 roles are in the **Store** on OpenClaw and in **Skills** on Hermes. Each says
  what it still needs on your box. Its first task waits in the message box
  until you press Send.
- Uninstalling a role first moves the files it made for you to
  **Documents → Agent roles** in Files.

### Your phone and signing in

- A pairing code works once, for 5 minutes, and needs Remote Access on. A paired
  phone has to be paired again after 30 days without use, or 180 days after the
  pairing. **Revoke** ends its session.
- Notifications tell you when the Coding Agent needs a decision and when a run
  or a team ends. On iPhone and iPad they need the Home Screen app and iOS 16.4
  or later.
- **Two-factor sign-in** for the owner, in **Settings → Your password**, asks for
  a code from an authenticator app after the password. It is off until you turn
  it on, and comes with ten recovery codes.
- On touch screens 768 to 1200 pixels wide, the desktop has a tablet layout.

### See and decide

- **Approvals** is a new app with everything an agent waits for your yes on:
  commands and emails, with **Approve** and **Reject**.
- **Live activity** is a new app that shows what the box is busy with, with
  **Stop** where a job can be stopped.
- **Settings → AI → What it costs** shows what each agent used today and this
  month, by model, and can hold an agent to a daily or monthly limit in dollars
  on your own API keys. ClawBox AI credits are not measured per agent.

### Things the assistant can do

- **3D models.** Ask for a part, and the assistant builds it with Sculta, saves
  STL, STEP and GLB files in **Documents → 3D-Models** and shows a picture.
- **Arrange the desktop.** Ask it to open, move, close or snap windows, dock the
  chat, move icons, send the crab left or right, or work the Prime Radiant
  window.
- **Present a drawing.** **Present** in Clawdle shows only the drawing, over the
  whole desktop. The assistant can switch it on too, and point at a part while
  it explains.
- **Apps in a style.** Every app it builds comes out in one of 20 ClawBox app
  styles. Name one, or let it choose.
- **Your own skills.** **My skills**, in the **Store** on OpenClaw and in
  **Skills** on Hermes, shows the owner the skills made on the box and can upload
  one to the ClawBox Store. You see every file first. A password, key or token
  the check recognises stops the upload, and what looks private needs your yes.
  The check cannot recognise everything, so read the files before you upload.
- **Connect Microsoft and Slack.** In **Settings → Connections** you sign in,
  and the assistant can read your Outlook mail and OneDrive files, read your
  calendar and add events, and search, read and post in Slack as you. It cannot
  send mail. The sign-ins stay on the box. For a company Microsoft account,
  connect while the box is open at its local address: at the Remote Access
  address the card gives a code to type, which many companies block. On Hermes,
  a contact you approved in a chat app can reach these accounts too, so approve
  only people you trust.

## Improvements

### The assistant

- On the OpenClaw edition, OpenClaw is updated to 2026.12.22. On the Hermes
  edition, Hermes Agent is updated to v1.1.2.
- **Claude Opus 5.6** can be picked and is the default for a new Anthropic
  connection. A model you already chose stays.
- When the chat's model has spent its limit, another connected provider answers,
  and the chat says which limit was spent and when it resets. The box warns you
  once when a Claude account reaches 85% of a weekly limit.
- **Use only the AI on this box** works on Hermes too, and on OpenClaw it now
  keeps speech and pictures on the box as well. A scheduled job pinned to a
  cloud model still runs there on OpenClaw.
- On Hermes, voice notes sent to the box are transcribed by the engine you chose
  in ClawBox, and the assistant can click, type and scroll in the browser and
  start a backup.

### Chat

- A chat that loses its connection keeps trying by itself, with one calm line by
  the message box. A message on its way is sent again once, not twice.
- A message you write while a question card is open is answered at once.
- A chat tab can open in a window of its own, and the chat docks on the left as
  well as on the right.
- A suggestion in an empty chat is sent with one press, and each new chat offers
  others.
- On a phone, Back, Home and the open-apps button work in the chat.
- On a phone held upright, the home screen has a dock with Chat, Settings, Files
  and Store (Hermes Skills on Hermes). Hold an app's icon and choose **Add to
  dock** to put another one in, or hold one in the dock and choose **Remove from
  dock**. It holds four apps, and each user has their own.
- On a phone held upright, the update screen shows the progress and What's new
  together, without scrolling. Tap the clip to see it full screen.

### Coding Agent

- What waits on a person is one question with buttons, in the app, on the
  desktop and in Telegram, and closes by itself when it no longer matters. The
  owner can choose other users who may answer.
- A run that failed its checks can be accepted as it is. **What your assistant
  solved** shows where work got stuck and what helped.
- Every run and team has a plain title, and each finished run keeps its proof:
  what was checked, what changed, and screenshots where there is a page.
- A message your assistant sends to a run stands under the assistant's name, with
  its model and effort when they are known. Before, it looked like yours.
- The terminal view of a working Claude run looks like Claude Code: each step with
  a short result, file changes in colour and the to-do list. It is there to
  watch, not to type in.
- A working OpenAI run has a terminal view too, in the look of Codex: its commands,
  file changes in colour, the plan and a status line. This one is also only to
  watch.
- A **Pull requests** tab lists the open pull requests of your projects on
  GitHub, and one press opens one there. It needs the GitHub sign-in on the box.
- When every slot is busy, new runs and teams wait in line, without a limit.
- On OpenClaw, runs on OpenAI can use the ChatGPT sign-in from Settings → AI.
- Each run that opens a web page has its own clean browser, without your
  sign-ins, while the box has memory for it.
- **Remote machines** let runs work on your own computers over SSH, or on Amazon
  EC2 with a monthly budget. This is off until you turn it on.
- **Create app** is a simpler window with one text field.
- The box's own model hands a task that is too big for it to a cloud run.
- Eleven skills for coding runs are behind an experimental switch in **Settings →
  Updates → Advanced options**, off by default.

### Prime Radiant

- The nightly pass settles more by itself, asks the assistant next and people
  last. One page with a problem no longer holds back the night's other changes.
- The assistant can close a false alarm under its own name, and you can open it
  again.

### Desktop and apps

- The launcher's search finds apps, files and documents.
- The Agent Browser lists its open tabs, and the Remote Desktop has a taskbar.
- Files opens in list view and remembers your choice.
- The crab stands still most of the time.
- Apps you write can use the box's own model, each with a key you can revoke.
- **Settings → Help and about** says since when the box has been running and has
  a diagnostics download.

### Users

- The owner can make a user an **Admin** on OpenClaw. An admin's assistant can
  change the box's OpenClaw settings, so give this only to people you trust with
  them.

### Chat apps

- On OpenClaw, once more than one contact can write to your assistant, each of
  them gets a conversation of their own, and the assistant can no longer look
  up your other chats for them. The assistant's memory is still shared, so
  approve only people you trust.
- On Hermes, once more than one contact is approved, the assistant no longer
  searches past chats for anyone who writes from a chat app. The desktop chat
  keeps the search.

### Updates

- **Settings → Updates** can install Ubuntu's waiting updates on a ClawBox. NVIDIA,
  kernel and boot packages are left as they are.
- The weekly update message gathers the highlights of every release you skipped.

## Fixes

- After an update that failed, password changes and other system steps work
  again without a successful update first.
- An OpenClaw older than the one on the box is no longer offered as an update.
- An owner's own Discord allowlist is kept when the box restarts.
- Installing ClawBox on a new PC works again: the installer no longer stops while
  it builds the local AI.
- A ChatGPT, Claude or Google sign-in is no longer undone by another part of the
  box restarting the assistant in the middle of it.
- The first chat on a new box no longer hangs on its first message.
- The chat of a new box no longer fills with error lines before an AI is
  connected.
- The language you pick in the first setup is kept, and the date on the sign-in
  page is in the box's language.
- On a phone, the two-factor status in Settings is readable again.
- On OpenClaw, Telegram voice notes are transcribed by the ClawBox cloud again.
- Coding runs keep their secrets hidden in logs after the web server restarts.
- A coding run that gave up and is resumed keeps an old secret hidden, also when
  you have replaced it since.
- A new coding run that continues an older one keeps the older run's secrets
  hidden too, also when you have replaced them since.
- A coding run no longer ends while a job it started is still working. When a job
  was cut off, the run's page says so.
- When a coding team stops or continues after a restart, work a helper had not
  saved yet is kept. Before, its folder could be deleted.
- Coding Agent settings: every saved "Allow next time" rule is listed, and
  removing one keeps the others.
- On a PC with a very new Linux (systemd 258 or newer), a coding run gets your
  words exactly as you wrote them, also when they hold a `$NAME`.
- A coding run moves on to the next Claude account when a subscription has ended
  or is unpaid.
- On OpenClaw, the box no longer starts a full memory rebuild by itself while the
  memory search engine does not answer. Such a rebuild could only fail, and could
  break off an app install.
- An Android app downloaded from Files keeps its .apk name.
- **Settings → Health** shows the disk also when one mounted drive does not
  answer.
- A user who is not the owner no longer gets a second desktop inside the Vault
  window.

## Before you update

- Upgrade from 4.5.1, or from 4.5.0 and earlier, in **Settings → System
  Update**, or over SSH by running `sudo bash install.sh` in the ClawBox
  checkout. On the Hermes edition System Update is the only route.
- A box offers 4.6.0 once 4.6.0 reaches the branch the box follows: the branch
  set for it, else the branch it is checked out on, else `main`, the release
  channel. On `main` the update is offered by its release name, `v4.6.0`. A
  ClawBox Workstation follows its own `workstation` channel.
- Your data is preserved, and the edition lock is untouched.
- On the OpenClaw edition, OpenClaw is updated from 2026.12.6 to 2026.12.22, and
  with it the assistant's data moves to a newer format. The move is one-way:
  an older OpenClaw cannot open the data any more. If you later switch to a
  branch with an older OpenClaw, **Settings → Updates** refuses it. **Back up
  and switch anyway** goes ahead, and whatever the older version cannot open is
  set aside in that backup.
- On the Hermes edition, Hermes Agent is updated from v1.0.0 to v1.1.2. This is
  one-way too: a switch back to a release with an older Hermes Agent is refused
  the same way, and **Back up and switch anyway** is offered there as well.
- On OpenClaw, if more than one contact can write to your assistant, your own
  chats in Telegram and other chat apps no longer continue the desktop
  conversation. A box with one contact stays as it was.
- If you never touched the **Agent Browser** switch, the update turns it on. If
  you turned it off, it stays off. The update does not change which browser the
  box uses.
- OpenClaw can now summarise long idle chats and review recurring automations by
  itself. Both use your model, and so its limits or credits.
- A box updating from 4.5.0 or earlier also makes the changes listed under Before
  you update in RELEASE-NOTES-4.5.1.md, and from 4.4.2 or earlier those in
  RELEASE-NOTES-4.5.0.md.

## Not available yet

- Connecting Google in **Settings → Connections** is not offered in 4.6.0.
- A skill somebody uploaded from **My skills** cannot be installed on another
  ClawBox from the Store yet.

## Breaking changes

- On OpenClaw, Dreaming is gone, because OpenClaw removed it. Long chats on the
  box's own model are summarised by that model, and another one can no longer be
  chosen for it.
- On Hermes, skills from ClawHub and skills.sh are no longer listed, because
  Hermes Agent does not install from them any more. If you added your own Groq
  or OpenAI key for voice notes and the box has no speech engine, set
  `stt.provider` in Hermes to keep using it.
- The experimental daily security scan in ClawKeep is removed. **Repair now**
  stays.
- A coding run in its own browser starts signed out. A test that needs a sign-in
  has to sign in by itself.
- A dismissal of the 4.5 card is kept but no longer hides anything, and a tab
  still showing the 4.5 card cannot dismiss the 4.6 one.
