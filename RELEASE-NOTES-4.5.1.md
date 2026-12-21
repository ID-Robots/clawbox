# ClawBox 4.5.1

Previous release: v4.5.0, 16 December 2026. 6 commits.

4.5.1 is a fix release. After an install or update, the box's ClawBox code
now matches the release exactly, so a system image made from the box, or
anything else that checks the code for local changes, no longer finds
changes the box never made. Nothing else changes: OpenClaw stays on 2026.12.6
and Hermes Agent on v1.0.0. 4.5.1 is on the 4.5 line, so once you have closed
the **What's new in 4.5** card the desktop does not show it again.

## Highlights

The first three highlights arrived in 4.5.0 and are listed here for boxes
updating from 4.4.x.

- **ClawBox on your phone.** On a phone, apps open full screen. Swipe in from
  the edge to go back, swipe up from the bottom to go home, and swipe up and
  hold for Recents, one card per open app. Held upright, the home screen shows
  your apps on pages you swipe through, and you can drag an icon to any free
  spot.
  ![ClawBox on your phone](https://docs.clawbox.com/whats-new/4.5.0/phone.webm) ![](https://docs.clawbox.com/whats-new/4.5.0/phone.webp)
- **One Claude sign-in for the whole box.** On OpenClaw, a Claude sign-in for
  the chat in Settings → Providers → Anthropic accounts now serves the Coding Agent
  too. The chat and the Coding Agent use the same account, with no second
  sign-in and no Connect Anthropic step.
  ![One Claude sign-in](https://docs.clawbox.com/whats-new/4.5.0/one-claude-sign-in.webp)
- **Make me an app.** Ask the assistant for an app and it makes a real one on
  the desktop. For a bigger app it starts a Coding Agent run and tells you
  its run id. Scripts, commands and questions still get a plain answer.
  ![Make me an app](https://docs.clawbox.com/whats-new/4.5.0/make-an-app.webm) ![](https://docs.clawbox.com/whats-new/4.5.0/make-an-app.webp)
- **A clean checkout after every update.** After an install or update the
  box's ClawBox code matches the release exactly, so a system image made
  from the box no longer stops on local changes.

## Fixes

### Updates

- After an install or update, `git status` in the box's ClawBox checkout is
  empty again. The installer makes every shell script in `scripts/`
  executable, and 19 of them were recorded without that bit. The release now
  records them as executable too, so they no longer show as changed files
  after every install or update since 4.5.0.

## Before you update

- Upgrade from 4.5.0, or from 4.4.2 and earlier, in **Settings → System
  Update**, or over SSH by running `sudo bash install.sh` in the ClawBox
  checkout. On the Hermes edition System Update is the only route.
- A box offers 4.5.1 once 4.5.1 reaches the branch the box follows: the branch
  set for it, else the branch it is checked out on, else `main`, the release
  channel. On `main` the update is offered by its release name, `v4.5.1`. A
  ClawBox Workstation follows its own `workstation` channel.
- Your data is preserved, and the edition lock is untouched.
- 4.5.1 moves neither OpenClaw nor Hermes Agent: a box on 4.5.0 keeps
  OpenClaw 2026.12.6 or Hermes Agent v1.0.0.
- A box updating from 4.4.2 or earlier also makes the changes listed under
  Before you update in RELEASE-NOTES-4.5.0.md, among them the one-way moves
  to OpenClaw 2026.12.6 and Hermes Agent v1.0.0, and those of the releases
  before it that it skips.

## Breaking changes

- None.
