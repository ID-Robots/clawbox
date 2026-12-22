# 13 · Material Tonal

> Material 3 done properly: a tonal palette from one teal seed, pill buttons, filled text fields, navigation rail and familiar Android-like components.

## When it fits

General-purpose utilities, forms and settings, family organisers, apps that should feel instantly familiar to Android/Google users, admin CRUD tools.

Avoid for: brand-heavy or luxury products that must look unique.

## Fonts

| Family | Role | Weights used | Licence | File(s) |
|---|---|---|---|---|
| Roboto | Everything (M3 type roles) | 400, 500, 700 | SIL Open Font License 1.1 | `/fonts/app-styles/roboto/Roboto-wdth-wght.woff2` |

The box serves these files itself at `/fonts/app-styles/…` (in the repository: `public/fonts/app-styles/`), so they work offline and inside a sandboxed app; the `@font-face` rules are at the top of this style's `tokens.css`. Sources and licences: `public/fonts/app-styles/SOURCES.md`.

Font stacks: `--font-ui: "Roboto", system-ui, sans-serif`.

## Type scale

| Role | Size / line height | Weight | Tracking | Font |
|---|---|---|---|---|
| display | 57px / 1.12 | 400 | -0.25px | ui |
| h1 | 32px / 1.25 | 400 | 0 | ui |
| h2 | 22px / 1.27 | 400 | 0 | ui |
| title | 16px / 1.5 | 500 | 0.15px | ui |
| body | 16px / 1.5 | 400 | 0.5px | ui |
| small | 14px / 1.43 | 400 | 0.25px | ui |
| label | 14px / 1.43 | 500 | 0.1px | ui |

Maps to M3 roles: display-large (timer), headline-medium (greeting), title-large (card titles), title-medium, body-large, body-medium, label-large.

## Palette

| Role | Hex | Use |
|---|---|---|
| bg | `#f4fbf8` | surface |
| surface | `#eaf0ed` | surface-container (cards) |
| surface2 | `#dee5e2` | surface-container-highest (filled field, tracks) |
| surfaceLow | `#eef5f2` | surface-container-low (elevated card) |
| text | `#161d1b` | on-surface |
| muted | `#3f4946` | on-surface-variant |
| accent | `#006a61` | primary |
| onAccent | `#ffffff` | on-primary |
| primaryContainer | `#9ff2e5` | primary-container (FAB, selected) |
| onPrimaryContainer | `#00201d` | on-primary-container |
| secondaryContainer | `#cde8e2` | secondary-container (nav indicator, chips) |
| onSecondaryContainer | `#06201c` | on-secondary-container |
| tertiaryContainer | `#cde5ff` | tertiary-container (today bar, info) |
| outline | `#6f7976` | outline (field underline, checkbox) |
| success | `#006a61` | Done uses primary |
| warning | `#8a5100` | Streak (custom warm role) |
| danger | `#ba1a1a` | error |

### Contrast (WCAG 2.x, checked by script)

| Foreground | Background | Ratio | Needed | Use | Result |
|---|---|---|---|---|---|
| text `#161d1b` | bg `#f4fbf8` | 16.32:1 | 4.5:1 | body text | pass |
| text `#161d1b` | surface `#eaf0ed` | 14.84:1 | 4.5:1 | body text on cards | pass |
| muted `#3f4946` | bg `#f4fbf8` | 8.88:1 | 4.5:1 | secondary text | pass |
| muted `#3f4946` | surface `#eaf0ed` | 8.07:1 | 4.5:1 | secondary text on cards | pass |
| onAccent `#ffffff` | accent `#006a61` | 6.49:1 | 4.5:1 | primary button label | pass |
| accent `#006a61` | surface `#eaf0ed` | 5.62:1 | 3:1 | accent UI (ring, toggle, focus) | pass |
| success `#006a61` | surface `#eaf0ed` | 5.62:1 | 3:1 | success marks | pass |
| warning `#8a5100` | surface `#eaf0ed` | 5.58:1 | 3:1 | streak / warning marks | pass |
| danger `#ba1a1a` | surface `#eaf0ed` | 5.59:1 | 3:1 | danger marks | pass |
| onPrimaryContainer `#00201d` | primaryContainer `#9ff2e5` | 13.32:1 | 4.5:1 | FAB label | pass |
| onSecondaryContainer `#06201c` | secondaryContainer `#cde8e2` | 13.19:1 | 4.5:1 | chip / nav label | pass |
| muted `#3f4946` | surface2 `#dee5e2` | 7.29:1 | 4.5:1 | field label | pass |
| outline `#6f7976` | bg `#f4fbf8` | 4.28:1 | 3:1 | outline UI | pass |

4.5:1 = AA for body text; 3:1 = AA for large text and non-text UI (WCAG 1.4.11).

## Radius

- `--r-xs`: 4px
- `--r-sm`: 8px
- `--r-md`: 12px
- `--r-lg`: 16px
- `--r-xl`: 28px
- `--r-pill`: 999px

M3 shape scale: cards 12dp (filled) / 16dp, FAB 16dp, buttons and chips full/8dp, fields 4dp top corners.

## Spacing

Scale (px): 4 · 8 · 12 · 16 · 24 · 32 · 40 · 48 → `--s-1` … `--s-8`. M3 4dp grid: 16dp/24dp card padding, 12dp between cards, 56dp list items, 80dp navigation rail.

## Elevation

- `--shadow-1`: `0 1px 2px rgba(0,0,0,.3), 0 1px 3px 1px rgba(0,0,0,.15)`
- `--shadow-2`: `0 1px 2px rgba(0,0,0,.3), 0 2px 6px 2px rgba(0,0,0,.15)`
- `--shadow-3`: `0 4px 8px 3px rgba(0,0,0,.15), 0 1px 3px rgba(0,0,0,.3)`

M3 elevation levels 1–3; most surfaces separate by tone (container colours), only the FAB and elevated card cast a shadow.

## Motion

- `--dur-fast`: 100ms
- `--dur-base`: 250ms
- `--dur-slow`: 500ms
- `--ease`: cubic-bezier(.2,0,0,1)

M3 “emphasized” easing. State layers (8% hover, 12% press) fade in 100ms; switch thumb grows and slides in 250ms.

No endless animation. Everything is switched off under `prefers-reduced-motion: reduce`.

## Components

- **Buttons:** Filled (primary, 40dp, full radius), outlined (1px outline), extended FAB (56dp, 16dp radius, primary-container). Icon 18dp + label-large.
- **Inputs:** Filled text field: surface-container-highest, 4dp top corners, 1px outline underline turning 2px primary on focus, label inside.
- **Cards:** Filled cards on surface-container with 12dp radius; one elevated card (level 1). No borders except outlined variant.
- **Lists:** 56dp list items with leading checkbox (2px outline, 2dp radius, primary when checked), supporting text, trailing assist chip for the streak.
- **Charts:** Rounded bars: secondary-container, primary for the best day, tertiary-container outline for today.
- **Toggles:** M3 switch 52×32: on = primary track, white thumb with a check icon.

## Do

- Derive every colour from the tonal roles (container / on-container pairs).
- Use state layers (8% / 12%) for hover and press, not new colours.
- Keep the navigation rail on desktop and a navigation bar on phones.

## Don’t

- Don’t mix in custom shadows or gradients.
- Don’t use primary for large text blocks; use on-surface.
- Don’t invent new shapes; stay on the M3 shape scale.

## Icons

Line icons in the Lucide manner, drawn inline as SVG, stroke width 2. Lucide stands in for Material Symbols here; for a real M3 app Material Symbols (Apache 2.0) fits better.

## Performance notes (Jetson Orin Nano)

No WebGL or canvas, no `backdrop-filter`, no looping animation; shadows are static.
