# TASK-3907: the new look, flat and warm

A demo, not a product change. No push, no pull request, no merge. All data is invented.

- Open: `http://127.0.0.1:4397/holiday-demo` (user unit `holiday-flat`). It opens on New, Dark, Current wallpaper.
- Bar: `Today | New`, `Dark | Light`, `Wallpaper: Current | Calm`, `Desktop | Phone`.
- "Today" is the shipped desktop, untouched. Its apps are copies in `src/components/holiday-demo/today/`.
- Everything of the new look hangs on `<html data-desk-colours="classic">`. Without it nothing here applies.

## Tokens

Kit tokens: `src/components/kit/classic.css`. Rest of the page and chat: `src/components/desk/styles/classic/colours.css`.

| What | Token | Dark | Light |
|---|---|---|---|
| Ground | `--k-solid`, `--ground`, `--chat-ground` | #1a1918 | #f7f5ef |
| Side | `--k-side` | #151413 | #efece4 |
| Surface | `--k-plate` | #211f1e | #ffffff |
| Raised, menus | `--k-raise`, `--k-pop` | #2a2826 | #ffffff |
| Key / under the pointer | `--k-key`, `--k-key-over` | #2a2826 / #353230 | #ffffff / #f1eee6 |
| Hairline | `--k-line` | rgba(236,230,218,.10) | rgba(45,40,30,.12) |
| Ink 1 / 2 / 3 | `--k-ink`, `-2`, `-3` | #f5f3ec / #c4c0b5 / #9d998f | #1b1a18 / #4d4a43 / #69655b |
| Orange: main action, what is on, focus | `--k-main`, `--k-on`, `--k-focus` | #e8692c | #c2500f |
| Main action under the pointer | `--k-main-over` | #f07a40 | #ad460b |
| Words on orange | `--k-main-ink` | #1a0f07 | #ffffff |
| Chosen row | `--k-chosen` | #2f2c2a | #e3dfd4 |
| Works (words / mark) | `--k-good`, `-deep` | #a5bd88 / #86a268 | #4a6330 / #6b8749 |
| Needs you (words / mark) | `--k-warn`, `-deep` | #d9b06a / #c9983f | #7d5410 / #b07a17 |
| Failed (words / mark) | `--k-bad`, `-deep` | #e59a8a / #cf5b48 | #a43424 / #c2452f |
| Key that deletes | `--k-ruby` | #ad3f2f | #a43424 |
| Corners: small / key / card / dialog | `--k-r-in`, `--k-r`, `--k-r-plate`, `--k-r-dialog` | 6 / 8 / 12 / 16 px | same |
| Shadow | `--k-pop-shadow` | one soft black one, floating things only | one soft warm one, floating things only |

The third ink in dark is #9d998f, not the #98948a of the brief: one step lighter, so small words keep 4.5 on a raised card.

Colours that come from code read `var(--q-<meaning>, <today's value>)`; the `--q-*` names exist only in the new look.

Icon tiles (`src/lib/quiet-look.ts`, `src/components/desk/styles/classic/tile.tsx`): graphite #45413d, brick #934434, clay #b55320, ochre #936a20, olive #6d6a38, moss #4e6a43, teal #2f605f, ink #24211f, sand #cfc1a3, paper #ece7db. Signs are #fbf6ea, on sand and paper #2b2620. Each sign has at least 4.5 on its tile.

What each colour became in the interface: blue, sky, slate, indigo → grey. Purple, violet, pink, fuchsia → sand. Emerald, teal, cyan → the muted green of "works". Yellow → amber. Rose → red. Tiles of installed apps go by hue: blue → graphite, purple → olive, pink → brick.

## Icons, old and new

One tile, one colour, one line 3 units thick on a 56 grid. Same shape on the desktop, launcher and taskbar. Old and new side by side: `flat-evidence/icons-old-new.png`.

| App | Old | New |
|---|---|---|
| Settings | steel gradient, filled gear | graphite, gear in line |
| Chat (the crab) | dark blue tile, shaded crab | clay orange, flat cream crab |
| Terminal | navy, window with a prompt | ink, `>_` |
| Coding Agent | bright blue, robot head | olive, `</>` |
| Files | bright orange, filled folder | ochre, folder in line |
| ClawKeep | emerald, shield with a lock | moss, shield with a tick |
| Memory Shard | violet, gem | brick, a shard |
| Prime Radiant | royal blue, wire figure with a light | deep teal, hexagon with a triangle |
| System Update | sky blue, arrow | deep teal, arrow into a tray |
| Vault | red orange, dots and a claw | sand, key |
| Store | bright green, shop front | ochre, bag |
| Agent Browser | white, blue globe | moss, globe in line |
| Web apps | green gradient, mark | moss, compass |
| Remote Desktop | magenta | graphite, screen |
| Screenshot | pink red, screen | brick, frame |
| Live activity | cyan, pulse | deep teal, pulse in line |
| Clawdle | indigo, shapes | sand, pencil |
| Setup | yellow | graphite, checklist |
| Skills (Hermes) | violet | brick, puzzle piece in line |
| OpenClaw | dark red tile | their own mark on a neutral tile |
| Hermes | violet tile | their own mark on a neutral tile |
| Google Chrome | white tile | their own mark on a neutral tile |
| New app | orange glass | clear tile, hairline, plus |

Installed Store apps: a picture of their own stays as it is, on the same tile shape (Plant Watch, Pantry List). An app without a picture gets the earth colour for its own hue (graphite where that is grey, blue or not a hex colour) and the shared puzzle piece. Hermes skills get one earth colour each, by category, or by name where there is none.

File icons: folders sand, all other files one warm grey, told apart by the sign.

## The two later requests

- **No gem.** `Gem.tsx` is gone. Home and Updates say the state in words, starting on the same left edge as "At a glance". A small flat dot stands beside the heading only for "needs you" and "failed"; busy shows the normal small progress sign. Pictures of all states: `flat-evidence/final/states/`.
- **The crab and a docked chat.** Docked left or right: the crab goes. Undocked or closed: it comes back. A reload with the chat docked does not flash it. `mascotHidden` always wins and docking never writes it. Pictures: `flat-evidence/crab/`.

## What stayed old

- The colours of login, the setup wizard and the subscribe page were not worked on. They are outside this demo.
- The Vault on a real box: its page belongs to its own service (`vault/src/ui`). The new colours are laid over it only in the demo. Its layout is the old one.
- Marks of AI providers and other makers. The flag in the language picker.
- The colours a person draws with in Screenshot and Clawdle.
- Terminal colour schemes with a name (Solarized and so on). Only "ClawBox dark" and "ClawBox light" follow the look.
- The ground of the map in Prime Radiant and of the terminal is dark in light too, as before.
- The pixel crab on the desktop and in the chat, and the current wallpaper.
- Films in "What's new", recorded in the old look.
- Jewel: its files are there and `?look=jewel` still opens it. It is only out of the bar and the defaults.

## Checks

Scripts and pictures are in the run's evidence folder, `flat-evidence/`. Scripts take `BASE=http://127.0.0.1:4397`.

| Check | Result |
|---|---|
| c1 pictures: 8 screens, dark and light, 1440 and 390 px | `final/`; the phone has no launcher button, its home screen is the launcher |
| c2 and c3, `tools/scan.mjs`: 46 pages of the desktop, apps, menus and phone, plus 28 chat views | 0 cold colours, 0 gradients, 0 glows, 0 inset highlights, 0 cold pixels |
| Contrast and overflow, `tools/walk.mjs`: 106 desktop views, 18 phone views in Bulgarian | lowest 4.71, nothing cut off |
| Chat contrast, `tools/chat.mjs`: all 91 scenes, both themes | words 4.5 or better once they have faded in; the small "waiting" ring is a sign and has 3.4 dark, 3.9 light |
| Contrast of the desktop itself, `tools/shell-contrast.mjs`: taskbar, launcher, menus, tray, power, notices, Uninstall, phone bar and recents, both themes, both sizes | 34 views, all 4.5 or better. It found the initial of the signed-in person on the light taskbar at 2.98; that is fixed |
| Home and Updates, 4 states, both themes, both sizes | 32 of 32 |
| Demo bar and what it remembers | all pass; on a phone, `tools/keep-phone.mjs`: opens dark, Light stays after a new visit to the bare address |
| Crab and docked chat, on the page | all pass |
| Today / New pressed with Files, the terminal and the map open, `tools/live.mjs` | the open window matches a freshly opened one, both ways |
| c4 `new-look-first.test.tsx` | 12 of 12 |
| "Today" against 28 pictures from before the work | 5 phone pictures identical; the rest differ only where things move (crab, meters, spinners, cursor, countdowns) or by up to 7 single points at an edge |
| Tests of the touched files: 116 files | 1,931 pass, 14 fail; the same 14 fail without this work (they look for "Appearance" in Settings, now "Look and language") |
| After the review fixes: tests of the files they touched | 178 of 178 |
| Type check | 163 errors, all in test files, as many as before the work |
| Lint of the touched files | same findings as before the work |

c3 allows a ring of 1 or 2 px in one plain colour: that is how the kit draws its hairlines.

## Choices made

- "Calm" works only with New; Today and Jewel keep their own picture.
- The bar's last choice is kept in the browser (`clawbox.holidayDemo.dress`), so light stays light.
- The crab rule is only for the new look. The crab also waits until the box has said how the desktop was left, so on a box that answers late it comes late.
- Two apps may share a tile colour (Files and Store, for one). The sign tells them apart.

## Not checked

- A real box, its speed, a real phone, Safari, Firefox, a screen reader.
- The type sizes and words of other languages than English and Bulgarian in the new look.
- The colours inside installed apps, other than their tile.
- The map in Prime Radiant and the terminal's text were looked at, not scanned: they are painted on a canvas.
- Deep dialogs of the Store, Prime Radiant and the Coding Agent that open only after several steps.

## Found, not in scope

- 14 tests look for a Settings page "Appearance" that is now called "Look and language".
- The chat scene `markdown` logs "Maximum update depth exceeded", in Today and Jewel too.
- 163 type errors in test files, from before.
- `src/components/holiday-demo/today/` (4.2 MB of copies) must not go into a product branch.

## Where it is

- Branch `clawbox/run-ozlhfu93`, on top of 5524a2649. Served build: the code of e3bd1caf6. Later commits change only this report.
- Evidence: `~/clawbox/data/coding-agent-artifacts/run-ozlhfu93/flat-evidence/`. Writing to `~/scratch/holiday/flat-evidence` was refused.
- Build again and serve: `flat-evidence/tools/build-serve.sh`; `serve` after it only restarts. The server runs from its own copy.
