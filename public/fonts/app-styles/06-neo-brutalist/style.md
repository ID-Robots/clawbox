# 06 · Neo-Brutalist

> Loud and honest: thick black outlines, flat bright blocks, hard offset shadows and extra-wide black type, built to be clicked.

## When it fits

Indie tools, creator and maker apps, landing-style dashboards, games, hackathon demos, to-do and side-project trackers for a young or design-savvy audience.

Avoid for: conservative business, finance, health or calm long-session tools.

## Fonts

| Family | Role | Weights used | Licence | File(s) |
|---|---|---|---|---|
| Archivo | Everything; width 125 + weight 900 for headlines, width 100 for text | 500, 600, 700, 800, 900 (wdth 100–125) | SIL Open Font License 1.1 | `/fonts/app-styles/archivo/Archivo-wdth-wght.woff2` |

The box serves these files itself at `/fonts/app-styles/…` (in the repository: `public/fonts/app-styles/`), so they work offline and inside a sandboxed app; the `@font-face` rules are at the top of this style's `tokens.css`. Sources and licences: `public/fonts/app-styles/SOURCES.md`.

Font stacks: `--font-ui: "Archivo", "Arial Black", sans-serif`.

## Type scale

| Role | Size / line height | Weight | Tracking | Font |
|---|---|---|---|---|
| display | 84px / .9 | 900 | -0.02em | ui |
| h1 | 56px / .95 | 900 | -0.02em | ui |
| h2 | 20px / 1 | 900 | 0 | ui |
| body | 16px / 1.4 | 600 | 0 | ui |
| small | 14px / 1.35 | 500 | 0 | ui |
| label | 12px / 1 | 800 | 0.06em | ui |

Headlines and numbers use font-stretch: 125% (Archivo’s width axis) in weight 900, uppercase. Body stays at normal width so it still reads.

## Palette

| Role | Hex | Use |
|---|---|---|
| bg | `#f3eee2` | Off-white page |
| surface | `#ffffff` | Plain blocks |
| yellow | `#ffd43b` | Timer block |
| blue | `#8fb4ff` | Chart block |
| pink | `#ff9ccf` | Habits header, best bar |
| green | `#5fe08f` | Add block, done boxes |
| text | `#111111` | Ink: text, borders, shadows |
| muted | `#4a4741` | Secondary text |
| accent | `#ff5b36` | Primary button fill |
| onAccent | `#111111` | Label on primary (black on red-orange) |
| success | `#1f8a4c` | Done text state |
| warning | `#c05a00` | Streak |
| danger | `#d62828` | Errors |

### Contrast (WCAG 2.x, checked by script)

| Foreground | Background | Ratio | Needed | Use | Result |
|---|---|---|---|---|---|
| text `#111111` | bg `#f3eee2` | 16.31:1 | 4.5:1 | body text | pass |
| text `#111111` | surface `#ffffff` | 18.88:1 | 4.5:1 | body text on cards | pass |
| muted `#4a4741` | bg `#f3eee2` | 7.99:1 | 4.5:1 | secondary text | pass |
| muted `#4a4741` | surface `#ffffff` | 9.26:1 | 4.5:1 | secondary text on cards | pass |
| onAccent `#111111` | accent `#ff5b36` | 6.12:1 | 4.5:1 | primary button label | pass |
| accent `#ff5b36` | surface `#ffffff` | 3.09:1 | 3:1 | accent UI (ring, toggle, focus) | pass |
| success `#1f8a4c` | surface `#ffffff` | 4.38:1 | 3:1 | success marks | pass |
| warning `#c05a00` | surface `#ffffff` | 4.46:1 | 3:1 | streak / warning marks | pass |
| danger `#d62828` | surface `#ffffff` | 5.01:1 | 3:1 | danger marks | pass |
| text `#111111` | yellow `#ffd43b` | 13.25:1 | 4.5:1 | text on yellow | pass |
| text `#111111` | blue `#8fb4ff` | 9.12:1 | 4.5:1 | text on blue | pass |
| text `#111111` | pink `#ff9ccf` | 9.81:1 | 4.5:1 | text on pink | pass |
| text `#111111` | green `#5fe08f` | 11.28:1 | 4.5:1 | text on green | pass |
| muted `#4a4741` | yellow `#ffd43b` | 6.49:1 | 4.5:1 | muted on yellow | pass |
| muted `#4a4741` | green `#5fe08f` | 5.53:1 | 4.5:1 | muted on green | pass |

4.5:1 = AA for body text; 3:1 = AA for large text and non-text UI (WCAG 1.4.11).

## Radius

- `--r-sm`: 6px
- `--r-md`: 10px
- `--r-lg`: 14px
- `--r-pill`: 999px

Slightly rounded rectangles keep it friendly; borders are always 3px solid ink.

## Spacing

Scale (px): 4 · 8 · 12 · 16 · 20 · 24 · 32 · 48 → `--s-1` … `--s-8`. Chunky but tight: 24px block padding, 24px gaps (the 6px shadow needs room), rows 56px.

## Elevation

- `--shadow-1`: `4px 4px 0 #111111`
- `--shadow-2`: `6px 6px 0 #111111`
- `--shadow-3`: `8px 8px 0 #111111`

Hard offset shadows only, never blurred. Blocks 6px, controls 4px; hover lifts to 8px, press drops to 0.

## Motion

- `--dur-fast`: 90ms
- `--dur-base`: 140ms
- `--dur-slow`: 300ms
- `--ease`: cubic-bezier(.3,1.6,.6,1)

Snappy physical feedback: buttons translate(-2px,-2px) on hover and slam to (4px,4px) with no shadow on press; checkbox tick pops with a slight overshoot.

No endless animation. Everything is switched off under `prefers-reduced-motion: reduce`.

## Components

- **Buttons:** Primary: red-orange fill, 3px ink border, 4px offset shadow, uppercase 800 label. Secondary: white fill, same border/shadow.
- **Inputs:** 52px, white, 3px ink border, inset feel (no shadow); focus = yellow fill.
- **Cards:** Flat colour blocks (yellow, white, blue, green), 3px border, 14px radius, 6px hard shadow. Header bars in a second colour separated by a 3px rule.
- **Lists:** Rows separated by 3px ink rules; 28px square checkboxes, green + black tick when done; streak as a black tag with white number.
- **Charts:** Outlined bars (3px ink) with white fill, the best day pink; numbers in wide black.
- **Toggles:** 60×32 track with 3px border; knob is a black square-ish block; on = green.

## Do

- Outline everything that can be clicked in 3px ink and give it a hard shadow.
- Use one flat bright colour per block, max four colours on screen.
- Set headlines and numbers wide and black, uppercase.

## Don’t

- Don’t blur shadows or use gradients.
- Don’t use thin weights or grey borders: it reads as broken.
- Don’t put muted text on the blue or pink blocks below its checked contrast.

## Icons

Line icons in the Lucide manner, drawn inline as SVG, stroke width 2.75.

## Performance notes (Jetson Orin Nano)

No WebGL or canvas, no `backdrop-filter`, no looping animation; shadows are static.
