# TASK-3907: the new look in classic colours, flat

A demo, not a product change. All data is invented.

- Open `/holiday-demo` on a server started with `CLAWBOX_HOLIDAY_DEMO=1`. It opens on New and Dark.
- Bar: `Today | New`, `Dark | Light`, `Desktop | Phone`. The last choice is kept in the browser, also on a phone.
- "Today" is the shipped desktop, untouched. Its apps are copies in `src/components/holiday-demo/today/`.
- Everything of the new look hangs on `<html data-desk-colours="classic">`. Without it nothing here applies.

## Colours

Kit: `src/components/kit/classic.css`. Shell: `src/components/desk/styles/classic/style.css`. Rest of the page and chat: `colours.css` beside it.

| What | Token | Dark | Light |
|---|---|---|---|
| Ground | `--k-solid` | #131c2b | #f5f6f8 |
| Side | `--k-side` | #0f1725 | #eceff3 |
| Surface | `--k-plate` | #1b2536 | #ffffff |
| Menus, dialogs | `--k-pop` | #1f2a3c | #ffffff |
| Key / under the pointer | `--k-key`, `--k-key-over` | #2a374a / #344359 | #ffffff / #eef1f5 |
| Ink 1 / 2 / 3 | `--k-ink`, `-2`, `-3` | #f9fafb / #cbd3de / #a3aebd | #111827 / #374151 / #56606f |
| Main action | `--k-main` | #f97316 | #f97316 |
| Words on it | `--k-main-ink` | #111827 | #111827 |
| Links | `--k-blue` | #ffa25e | #b93c07 |
| Chosen row | `--k-chosen`, `-edge` | #2c3a4f, thin orange line | #e4e9f0, thin orange line |
| Works / needs you / failed | `--k-good`, `--k-warn`, `--k-bad` | #34e0cb / #fbc34d / #fca5a5 | #0b6f66 / #855000 / #b31b1b |

Plain fills and 1 px lines. No gradient, no light on an edge, no coloured glow. One soft neutral shadow, only under what floats.

## Icons

The look draws none of its own: the desktop, launcher, taskbar and phone show the shipped icons, on the shipped tile colours and corners. A thin line round a tile keeps the dark ones visible on a dark picture. An app without a picture in the Store has its own colour as it is, and a white or black letter, whichever reads.

## Kept from the version before

The layout, menus and functions; no gem beside a state; the crab leaves while the chat is docked and comes back; the remembered choice; open windows, the terminal and the map follow a change at once.

## Gone

The Wallpaper choice and the Calm pictures, the redrawn icon family, the earth tones, the recolouring of Tailwind's palette.

## Not in the look

- Login, the setup wizard and the subscribe page.
- The Vault on a real box: its page belongs to its own service (`vault/src/ui`). The colours are laid over it only in the demo.
- Marks of other makers, the colours a person draws with, terminal schemes with a name, films in "What's new".
- Jewel: its files are there and `?look=jewel` still opens it.
- `src/components/holiday-demo/today/` must not go into a product branch.
