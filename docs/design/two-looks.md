# Two looks: how every ClawBox app is drawn

ClawBox has two looks: **dark**, the default, and **light**. The person picks one in Settings, and every open app follows at once. This page and its kit are all you need to restyle an app.

| File | What it is |
|---|---|
| [`two-looks/tokens.css`](two-looks/tokens.css) | Every colour, size and shadow, under one set of names for both looks |
| [`two-looks/theme.js`](two-looks/theme.js) | Puts `data-theme="dark"` or `"light"` on `<html>` and keeps it right |
| [`two-looks/example.html`](two-looks/example.html) | Every part, drawn with the kit. Open it and copy the blocks you need |

## Start

1. Copy `tokens.css` and `theme.js` into the app. Do not edit them there; only the font's address may change (see Text).
2. Load them in `<head>`, in this order, before anything else that draws. No `defer`, no `async`:

   ```html
   <script src="theme.js"></script>
   <link rel="stylesheet" href="tokens.css">
   ```

3. Replace every colour in the app with a name: `color: var(--text-muted)`.
4. Delete the app's own theme code, and any rule under `prefers-color-scheme`.

- **A one-file app**: paste both files into the page, as `<script>` and `<style>`.
- **React, Next.js**: `theme.js` is a plain file in `public/` and a plain `<script>` in the head, with the app's base path in its address. Put `suppressHydrationWarning` on `<html>`, because the script changes it before React starts.
- **Tailwind**: give the names to your theme (`@theme inline { --color-raised: var(--raised); }`), and bind `dark:` to the attribute: `@custom-variant dark (&:where([data-theme="dark"], [data-theme="dark"] *));`.
- **Canvas, or a chart library that takes colour values**: read them with `getComputedStyle(document.documentElement).getPropertyValue("--chart-1")`, and read them again on `themechange`:

  ```js
  addEventListener("themechange", (event) => redraw(event.detail)); // "dark" or "light"
  ```

## How the app learns the look

`theme.js` does all of this. It is written down for an app that cannot use it.

| Who | Sends | When |
|---|---|---|
| The app | `window.parent.postMessage({ clawboxTheme: "ask" }, "*")` | once, at the start |
| ClawBox | `{ clawboxTheme: "dark" }` or `{ clawboxTheme: "light" }` | as the answer, and again at every change, also one made in another tab |

- The same for a one-file app, an app with its own server under `/apps/<id>/`, and an app on its own page (`/app/<id>`).
- The message holds the look and nothing else: no user, no setting, no key.
- An app runs in a closed frame: it cannot read ClawBox's page, and it has no `localStorage`. The message is the only way. Never ask for `allow-same-origin`.
- **Do** take the message only when `event.source === window.parent`, and only the words `dark` and `light`.
- **Do not** reload the page on a change. Somebody may be in the middle of typing.
- Outside ClawBox nobody answers. There `theme.js` uses the person's stored choice, then the system's setting. `clawboxLook.choose("light")` stores a choice, `clawboxLook.choose(null)` goes back to the system's.
- Inside ClawBox the desktop decides. Hide your own switch: `[data-in-clawbox] .look-switch { display: none; }`.

## Colours

**Dark is near-black, `#0d1117`. It is not slate and not navy.** Cards are a little lighter than the page, and what floats is lighter again. **Light is white cards on a very light grey, with orange.** It is not cream and not pale orange.

| Name | Dark | Light | For |
|---|---|---|---|
| `--ground` | `#0d1117` | `#f5f6f8` | the page |
| `--side` | `#0a0e12` | `#eceff3` | a side list, a title bar |
| `--raised` | `#181c20` | `#ffffff` | a card |
| `--raised-2` | `#1e2227` | `#ffffff` | a button; a menu, a dialog |
| `--well` | `#070a0e` | `#f5f6f8` | a field, a track, code |
| `--chosen` | `#303438` | `#e4e9f0` | the chosen row or tab |
| `--text`, `--text-2`, `--text-muted` | `#f9fafb` `#cbd3de` `#a3aebd` | `#111827` `#374151` `#56606f` | words, in three ranks; nothing fainter |
| `--line`, `--line-2`, `--line-field` | white 6%, white 12%, `#6b7280` | ink 12%, ink 20%, `#7c8798` | round a card; round a button or menu; round a field |

**Do**

- Use plain fills and 1 px lines.
- Put a shadow only under what floats: a menu, a dialog.
- Give each colour one meaning: orange acts or is on, green works, amber needs you, red is broken or deletes, blue informs.

**Do not**

- No gradients, no glow, no gloss, no glass, no coloured shadow.
- No colour written in the app (`#fff`, `bg-slate-900`). If no name fits, the part is probably wrong.
- No black or white picture that disappears in one of the looks. Test every logo in both.

## Orange

**One orange main action in a view.** It is the one thing most people came to do there. Everything else is a grey button or a quiet one.

| Use orange for | Not for |
|---|---|
| The main action | A second button, a toolbar, every row of a table |
| What is on: a switch, a tick, the thin edge of the chosen tab | The whole fill of a chosen row: that is grey |
| Progress, and the first line of a chart | A heading, an ordinary icon, decoration |
| A link, a quiet button, the focus ring | A warning: that is amber |

**Words on orange are white, in both looks.** Which orange depends on the size of the words:

| Fill | White on it | Allowed for |
|---|---|---|
| `--accent` `#c2410c` | 5.18 : 1 | words of any size. The normal main button |
| `--accent-large` `#ea580c` | 3.56 : 1 | words of **24 px and up, or 19 px and up in bold (700)**. Never smaller |
| `#f97316` (`--accent-mark` in the dark) | 2.80 : 1 | **no words at any size**. Lines, dots, progress, icons |

The desktop's own buttons still have white on `#f97316`. Do not copy that into an app.

## Text

`--font` is Inter, which ClawBox serves to every app; without it the system's font stands in. An app that also runs elsewhere takes the font file along and changes the address in `tokens.css`.

| Size | Weight | For |
|---|---|---|
| 27 px `--size-page` | 660 | the page's title, once |
| 18 px `--size-lead` | 620 | a statement, a dialog's question |
| 14 px `--size-text` | 400; buttons and headings 560 to 620 | everything else |
| 13 px `--size-label` | 550 | the name of a field, a tab |
| 12.5 px `--size-small` | 400 | help, times, table heads |

- **Do** keep lines under about 64 characters, and numbers in a column the same width (`font-variant-numeric: tabular-nums`).
- **Do not** go below 12 px, and do not write in capitals.
- On a phone a field has 16 px text. With less, the phone zooms in.

## Parts

Each one is in [`example.html`](two-looks/example.html).

**Cards.** One card is one subject: a heading, a line, then rows parted by lines. Do not put a card in a card, and do not put one small number in a card of its own.

**Buttons.** Main (orange), normal (grey), quiet (orange words, no fill). A button says what it does: "Save changes", not "OK". "Delete" is red words and asks first. The filled red button stands only in that question, never beside the main action: dark orange and red look alike.

**Tables.** Words left, numbers right, heads small and muted. The chosen row is grey with a thin orange edge. On a phone keep two or three columns and put the rest under the name. The page never scrolls sideways.

**Forms.** The name stands above the field, always; a placeholder is only an example. An error is a red edge, an icon and a sentence under the field that says how to put it right. The whole row of a tick or a switch can be pressed.

**Tabs.** Grey fill and a thin orange edge on the chosen one. Arrow keys move between them. Two to five; more is a list at the side.

**Badges.** An icon and a word, on a faint fill. Never a coloured dot alone. Keep the badge's own `--raised` ground, as the example does: straight on a chosen row its words fall under 4.5 : 1.

**Empty.** An icon, one sentence on what will be here, and the button that starts it.

**Loading.** Say what is loading. Grey bars stand where the rows will be, so nothing jumps. When you know how far it is, show a bar and the numbers. No blank page, and nothing that turns for ever.

**Error.** What happened, whether anything was lost, and a button to try again. No codes and no raw output. Keep what the person typed.

**Charts.** Take the colours in order, `--chart-1` to `--chart-6`; 6 is "the rest". More than six: group them. One set of bars has one colour. **Never colour alone**: lines also differ in dash and marker, parts carry a number or a name, and the value is written out. Grid lines are `--line-2`, words on the axes `--text-muted`. Look at it in both looks: the same names have other values in the light.

**Icons.** One family, one line weight, in the colour of the words beside them (`currentColor`): 18 to 20 px, 14 px in a badge, 30 px over an empty or an error state. ClawBox itself uses Material Symbols Rounded. A button with only an icon has an `aria-label`. No emoji as icons.

## Contrast

WCAG AA: 4.5 : 1 for words, 3 : 1 for large words and for what has to be seen without words. These are the lowest values measured over every surface the name may stand on.

| Name | Dark | Light | Needs |
|---|---|---|---|
| `--text` | 12.0 | 14.5 | 4.5 |
| `--text-2` | 8.3 | 8.5 | 4.5 |
| `--text-muted` | 5.6 | 5.2 | 4.5 |
| `--accent-text` | 6.3 | 4.6 | 4.5 |
| `--success` on its wash | 8.6 | 4.9 | 4.5 |
| `--warning` on its wash | 8.7 | 5.4 | 4.5 |
| `--danger` on its wash | 8.0 | 5.5 | 4.5 |
| `--info` on its wash | 6.4 | 4.6 | 4.5 |
| `--on-accent` on `--accent` | 5.2 | 5.2 | 4.5 |
| `--on-accent` on `--accent-large` | 3.6 | 3.6 | 3, large words only |
| `--on-danger` on `--danger-fill` | 6.2 | 6.2 | 4.5 |
| `--line-field` | 3.3 | 3.4 | 3 |
| `--focus` | 7.1 | 3.8 | 3 |
| `--accent-mark`, `--chart-1` | 5.7 | 3.3 | 3 |
| `--chart-2` to `--chart-6` | 7.1 | 3.5 | 3 |

Any other pair, for example words on a picture or on a chart colour, you measure yourself. Do not make words fainter with `opacity`.

## Focus, fingers, phone

- **Focus**: `outline: 2px solid var(--focus); outline-offset: 2px` on `:focus-visible`. Never `outline: none` without something in its place. Everything works with the keyboard alone.
- **Fingers**: what can be pressed is 44 px high on a touch screen or a narrow window. `--control` does it.
- **Phone**: at 390 px everything is in one column, nothing is cut off, and the page does not scroll sideways.
- **Motion**: short, and only when something changes. With `prefers-reduced-motion` nothing moves.

## Checklist

Tick it for each app, with the app open in ClawBox.

- [ ] `theme.js` is first in `<head>`, `tokens.css` second, both unchanged but for the font's address
- [ ] No colour of the app's own is left, and no `prefers-color-scheme`
- [ ] The app opens in the look ClawBox has, without a flash of the other
- [ ] A change in Settings reaches the open app at once, and what was typed is still there
- [ ] The app's own switch is hidden in ClawBox and works outside it
- [ ] Dark is near-black, light is white with orange; no gradient, glow or gloss
- [ ] One orange main action in every view
- [ ] White words on orange are on `--accent`, or are large on `--accent-large`
- [ ] Every logo, picture and chart reads in both looks
- [ ] Nothing is told by colour alone: badges, charts, errors
- [ ] Empty, loading and error states are there, each looked at in both looks
- [ ] The focus ring shows on everything that can be reached with Tab
- [ ] At 390 px: one column, 44 px to press, no sideways scroll
- [ ] Pictures taken of every view: both looks, 1440 and 390
