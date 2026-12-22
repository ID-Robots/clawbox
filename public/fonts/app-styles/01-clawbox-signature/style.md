# 01 · ClawBox Signature

> Our own desktop look: calm dark slate, one confident orange, crisp product UI that sits naturally on the ClawBox desktop.

## When it fits

Default for anything the agent builds for the box itself: dashboards, device tools, settings panels, monitors, utilities, admin screens. Safe choice when the user gives no style hint.

## Fonts

| Family | Role | Weights used | Licence | File(s) |
|---|---|---|---|---|
| Manrope | UI, headings, body | 400, 500, 600, 700, 800 | SIL Open Font License 1.1 | `/fonts/app-styles/manrope/Manrope-wght.woff2` |
| JetBrains Mono | Timer and numeric readouts | 500, 600 | SIL Open Font License 1.1 | `/fonts/app-styles/jetbrainsmono/JetBrainsMono-wght.woff2` |

The box serves these files itself at `/fonts/app-styles/…` (in the repository: `public/fonts/app-styles/`), so they work offline and inside a sandboxed app; the `@font-face` rules are at the top of this style's `tokens.css`. Sources and licences: `public/fonts/app-styles/SOURCES.md`.

Font stacks: `--font-ui: "Manrope", system-ui, sans-serif`; `--font-num: "JetBrains Mono", ui-monospace, monospace`.

## Type scale

| Role | Size / line height | Weight | Tracking | Font |
|---|---|---|---|---|
| display | 64px / 1 | 600 | -0.02em | num |
| h1 | 28px / 1.2 | 700 | -0.02em | ui |
| h2 | 15px / 1.3 | 700 | 0 | ui |
| body | 15px / 1.45 | 500 | 0 | ui |
| small | 13px / 1.4 | 500 | 0 | ui |
| label | 11px / 1.2 | 700 | 0.08em | ui |
| stat | 28px / 1 | 600 | -0.02em | num |

## Palette

| Role | Hex | Use |
|---|---|---|
| bg | `#0f141b` | App background (desktop slate) |
| surface | `#171e27` | Cards, rail |
| surface2 | `#1f2834` | Inputs, hover, chart tracks |
| line | `#2a3542` | Hairline borders and dividers |
| text | `#e9eef4` | Primary text |
| muted | `#97a3b2` | Secondary text, labels, axis |
| accent | `#ff7a1a` | ClawBox orange: primary button, ring, active states |
| onAccent | `#1b0f05` | Text and icons on orange |
| success | `#3fcf8e` | Done habits, success toast |
| warning | `#f6b544` | Streak flame |
| danger | `#ff6363` | Destructive actions, errors |
| accent-soft | `rgba(255,122,26,.14)` | decorative / lines (not used for text) |
| accent-glow | `rgba(255,122,26,.35)` | decorative / lines (not used for text) |

### Contrast (WCAG 2.x, checked by script)

| Foreground | Background | Ratio | Needed | Use | Result |
|---|---|---|---|---|---|
| text `#e9eef4` | bg `#0f141b` | 15.84:1 | 4.5:1 | body text | pass |
| text `#e9eef4` | surface `#171e27` | 14.38:1 | 4.5:1 | body text on cards | pass |
| muted `#97a3b2` | bg `#0f141b` | 7.21:1 | 4.5:1 | secondary text | pass |
| muted `#97a3b2` | surface `#171e27` | 6.55:1 | 4.5:1 | secondary text on cards | pass |
| onAccent `#1b0f05` | accent `#ff7a1a` | 7.21:1 | 4.5:1 | primary button label | pass |
| accent `#ff7a1a` | surface `#171e27` | 6.43:1 | 3:1 | accent UI (ring, toggle, focus) | pass |
| success `#3fcf8e` | surface `#171e27` | 8.41:1 | 3:1 | success marks | pass |
| warning `#f6b544` | surface `#171e27` | 9.28:1 | 3:1 | streak / warning marks | pass |
| danger `#ff6363` | surface `#171e27` | 5.77:1 | 3:1 | danger marks | pass |
| accent `#ff7a1a` | bg `#0f141b` | 7.09:1 | 3:1 | accent text on page (stats, links) | pass |
| muted `#97a3b2` | surface2 `#1f2834` | 5.81:1 | 4.5:1 | placeholder in input | pass |

4.5:1 = AA for body text; 3:1 = AA for large text and non-text UI (WCAG 1.4.11).

## Radius

- `--r-sm`: 8px
- `--r-md`: 12px
- `--r-lg`: 18px
- `--r-pill`: 999px

Cards 18px, controls 12px, checkboxes 8px, pills only for chips and the toggle.

## Spacing

Scale (px): 4 · 8 · 12 · 16 · 20 · 24 · 32 · 48 → `--s-1` … `--s-8`. Cards use 24px padding and 20px gaps; rows are 56–60px. Medium density: a desktop dashboard should fit 1440×900 without scrolling.

## Elevation

- `--shadow-1`: `0 1px 0 rgba(255,255,255,.04) inset, 0 1px 2px rgba(0,0,0,.4)`
- `--shadow-2`: `0 12px 32px -12px rgba(0,0,0,.6)`
- `--shadow-glow`: `0 8px 24px -8px rgba(255,122,26,.55)`

Depth comes from surface steps (bg → surface → surface2) plus a 1px inner highlight. Only the primary button gets the orange glow.

## Motion

- `--dur-fast`: 120ms
- `--dur-base`: 200ms
- `--dur-slow`: 400ms
- `--ease`: cubic-bezier(.2,.7,.2,1)

Buttons and rows react in 120ms (colour, 1px lift). Checkbox fill and toggle knob 200ms. Timer ring eases each second over 400ms. Toast slides up 12px over 200ms.

No endless animation. Everything is switched off under `prefers-reduced-motion: reduce`.

## Components

- **Buttons:** Primary: orange fill, dark label, 44px high, radius 12px, glow shadow. Secondary: surface2 fill with 1px line border, text colour. Icon left, 8px gap. One primary per card.
- **Inputs:** 44px high, surface2 fill, 1px line border, radius 12px; focus = 2px orange ring with 3px offset glow. Placeholder in muted.
- **Cards:** Surface fill, 1px line border, radius 18px, padding 24px. Card title 15px bold + muted meta on the right.
- **Lists:** Rows 58px, divided by 1px line. Checkbox 22px radius 7px; checked = orange fill + dark tick; done row name gets muted + line-through.
- **Charts:** CSS bars, radius 6px top, surface2 track. Today in orange, best day labelled; values in JetBrains Mono.
- **Toggles:** 44×26 pill; off = surface2 with line border, on = orange with dark knob.

## Do

- Keep orange for the one thing to press or the one number that matters.
- Use JetBrains Mono for every number that changes (timer, totals, streaks) so it never jitters.
- Lay out in cards on the slate background with 20px gaps, like the ClawBox desktop.

## Don’t

- Don’t use orange for body text or large fills (backgrounds, whole cards).
- Don’t add gradients or glass: the brand look is flat slate surfaces.
- Don’t go lighter than #0f141b for the page or the desktop seam shows.

## Icons

Line icons in the Lucide manner, drawn inline as SVG, stroke width 2.

## Performance notes (Jetson Orin Nano)

No WebGL or canvas, no `backdrop-filter`, no looping animation; shadows are static.
