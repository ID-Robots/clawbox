# 20 · Sunset Dark

> The last warm light of the day: plum-brown darkness, amber and coral glow, characterful grotesque type — cosy, never cold.

## When it fits

Evening and lifestyle apps, music and podcasts, cooking and home, personal finance for individuals, travel journals, social and community apps.

Avoid for: bright daylight use, clinical or enterprise tools.

## Fonts

| Family | Role | Weights used | Licence | File(s) |
|---|---|---|---|---|
| Bricolage Grotesque | Everything (opsz + wdth axes: condensed bold for numbers, normal for text) | 400, 500, 600, 700, 800 | SIL Open Font License 1.1 | `/fonts/app-styles/bricolagegrotesque/BricolageGrotesque-opsz-wdth-wght.woff2` |

The box serves these files itself at `/fonts/app-styles/…` (in the repository: `public/fonts/app-styles/`), so they work offline and inside a sandboxed app; the `@font-face` rules are at the top of this style's `tokens.css`. Sources and licences: `public/fonts/app-styles/SOURCES.md`.

Font stacks: `--font-ui: "Bricolage Grotesque", system-ui, sans-serif`.

## Type scale

| Role | Size / line height | Weight | Tracking | Font |
|---|---|---|---|---|
| display | 92px / .95 | 700 | -0.03em | ui |
| h1 | 52px / 1 | 700 | -0.035em | ui |
| h2 | 18px / 1.2 | 600 | -0.01em | ui |
| body | 16px / 1.45 | 400 | 0 | ui |
| small | 14px / 1.4 | 400 | 0 | ui |
| num | 40px / 1 | 700 | -0.03em | ui |

Big numbers use font-stretch: 80% (condensed) at weight 700; headlines use the display optical size automatically.

## Palette

| Role | Hex | Use |
|---|---|---|
| bg | `#1b1115` | Plum-brown night |
| surface | `#26181e` | Cards |
| surface2 | `#341f27` | Tracks, input, tiles |
| text | `#fbede4` | Warm white |
| muted | `#c8a9a6` | Secondary text |
| accent | `#ffae52` | Amber: primary action, ring start |
| coral | `#ff7657` | Coral: gradient middle, best day |
| plum | `#b34a7d` | Dusk plum: gradient end |
| onAccent | `#2a1307` | Text on amber |
| success | `#f4c26b` | Done (golden) |
| warning | `#ff9a5c` | Streak flame |
| danger | `#ff6b6b` | Errors |
| line | `rgba(251,237,228,.09)` | decorative / lines (not used for text) |
| sunset | `linear-gradient(120deg,#ffae52,#ff7657 50%,#b34a7d)` | decorative / lines (not used for text) |

### Contrast (WCAG 2.x, checked by script)

| Foreground | Background | Ratio | Needed | Use | Result |
|---|---|---|---|---|---|
| text `#fbede4` | bg `#1b1115` | 16.12:1 | 4.5:1 | body text | pass |
| text `#fbede4` | surface `#26181e` | 14.89:1 | 4.5:1 | body text on cards | pass |
| muted `#c8a9a6` | bg `#1b1115` | 8.51:1 | 4.5:1 | secondary text | pass |
| muted `#c8a9a6` | surface `#26181e` | 7.86:1 | 4.5:1 | secondary text on cards | pass |
| onAccent `#2a1307` | accent `#ffae52` | 9.57:1 | 4.5:1 | primary button label | pass |
| accent `#ffae52` | surface `#26181e` | 9.28:1 | 3:1 | accent UI (ring, toggle, focus) | pass |
| success `#f4c26b` | surface `#26181e` | 10.37:1 | 3:1 | success marks | pass |
| warning `#ff9a5c` | surface `#26181e` | 8.14:1 | 3:1 | streak / warning marks | pass |
| danger `#ff6b6b` | surface `#26181e` | 6.14:1 | 3:1 | danger marks | pass |
| onAccent `#2a1307` | coral `#ff7657` | 6.68:1 | 4.5:1 | text on coral | pass |
| muted `#c8a9a6` | surface2 `#341f27` | 7.06:1 | 4.5:1 | placeholder / tiles | pass |
| accent `#ffae52` | surface `#26181e` | 9.28:1 | 4.5:1 | amber small text | pass |

4.5:1 = AA for body text; 3:1 = AA for large text and non-text UI (WCAG 1.4.11).

## Radius

- `--r-sm`: 12px
- `--r-md`: 18px
- `--r-lg`: 26px
- `--r-pill`: 999px

Soft 26px cards, 18px tiles, pill controls.

## Spacing

Scale (px): 4 · 8 · 12 · 16 · 24 · 32 · 40 · 56 → `--s-1` … `--s-8`. 28px card padding, 20px gaps; habits get a row of five equal tiles.

## Elevation

- `--shadow-1`: `0 1px 0 rgba(255,255,255,.04) inset`
- `--shadow-2`: `0 24px 60px -24px rgba(0,0,0,.8)`
- `--shadow-glow`: `0 10px 30px -8px rgba(255,140,80,.55)`

Warm static glow on the primary button and the hero; cards are flat with an inner top highlight.

## Motion

- `--dur-fast`: 140ms
- `--dur-base`: 240ms
- `--dur-slow`: 600ms
- `--ease`: cubic-bezier(.22,.8,.3,1)

Warm and smooth: 240ms fills, tiles lift 2px on hover, ring 600ms ease.

No endless animation. Everything is switched off under `prefers-reduced-motion: reduce`.

## Components

- **Buttons:** Pill 52px. Primary: amber fill, dark brown label, warm glow. Secondary: surface2 fill, warm white label.
- **Inputs:** Pill, surface2, no border; focus = amber ring.
- **Cards:** Surface fill, 26px radius. The hero card carries the sunset gradient as a low glow from below.
- **Lists:** Habits as five tiles: check circle top-left, condensed streak number bottom-right; done tiles get a golden outline.
- **Charts:** Horizontal bars with the sunset gradient on the best day, others surface2; values right in condensed numerals.
- **Toggles:** 54×30 pill; on = sunset gradient track.

## Do

- Use the sunset gradient once (hero glow + ring) and amber for actions.
- Set numbers condensed and bold for warmth and character.
- Keep surfaces warm-tinted; no neutral greys.

## Don’t

- Don’t use cool blues or pure black.
- Don’t stack several gradients in one view.
- Don’t put muted text on the brightest glow.

## Icons

Line icons in the Lucide manner, drawn inline as SVG, stroke width 2.

## Performance notes (Jetson Orin Nano)

No WebGL or canvas, no `backdrop-filter`, no looping animation; shadows are static.
