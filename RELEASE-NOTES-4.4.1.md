# ClawBox 4.4.1

Previous release: v4.4.0, 28 November 2026.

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

## Before you update

- On the OpenClaw edition, OpenClaw is updated to 2026.11.12, from the
  2026.11.5 that 4.4.0 installed, and with it the assistant's data moves to the
  newer format 2026.11.12 uses. Your data is preserved. The move is one-way:
  after the update an older OpenClaw core cannot open the data any more, so the
  box cannot go back to 4.4.0 or an earlier release afterwards. A box updating
  from 4.3 or earlier moves straight from 2026.10.9 to 2026.11.12.
